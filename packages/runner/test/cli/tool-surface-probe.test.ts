/**
 * The probe carries the adapter's tool-surface audit (t1974, AT1-AT6).
 *
 * `buildProbeReport` already asks the adapter for its CLI preflight and its MCP
 * discovery. This ticket adds a third question, `auditToolSurface?()`, and the
 * claim under test is the one `engine/types.ts` writes down: absence is never
 * `closed`. An adapter without the method, or one whose call throws, is
 * reported as `{ supported: false }` — "unknown" — and never as a closed
 * surface, which would be a false security claim.
 *
 * Stub adapters and real temporary directories for the workspace; no CLI is
 * spawned.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildProbeReport, reportProbe, type ResolvedRunnerPaths } from '../../src/cli/run.ts';
import type { ProbeReport } from '../../src/controller/control-plane-client.ts';
import type { ControlPlaneClient } from '../../src/controller/control-plane-client.ts';
import type { EngineAdapter, ToolSurfaceAudit } from '../../src/engine/types.ts';

const CLOSED_AUDIT: ToolSurfaceAudit = {
  engine: 'claude-code',
  closed: true,
  mechanism: 'every session is started with an explicit MCP config and strict mode',
  closedBy: ['--strict-mcp-config'],
  outside: [],
  notClosed: ['skills', 'plugins'],
  reason: null,
};

const OPEN_AUDIT: ToolSurfaceAudit = {
  engine: 'claude-code',
  closed: false,
  mechanism: 'a user-level server list is merged in',
  closedBy: [],
  outside: [{ name: 'github' }, { name: 'slack' }],
  notClosed: ['skills'],
  reason: 'two servers sit outside the list',
};

/** A stub adapter with the three probe questions, each overridable. */
function stubAdapter(overrides: Record<string, unknown> = {}): EngineAdapter {
  return {
    engineName: 'stub',
    verifyCli: async () => ({ available: true, version: '1.0.0', authenticated: true }),
    ...overrides,
  } as unknown as EngineAdapter;
}

function withWorkspace<T>(run: (repo: string, worktrees: string) => Promise<T>): Promise<T> {
  const base = mkdtempSync(path.join(tmpdir(), 'cartografo-t1974-'));
  return run(base, path.join(base, 'worktrees')).finally(() => {
    rmSync(base, { recursive: true, force: true });
  });
}

/** Captures what the code writes on stderr while `run` is going. */
async function captureStderr<T>(run: () => Promise<T>): Promise<{ value: T; written: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let written = '';
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await run(), written };
  } finally {
    process.stderr.write = original;
  }
}

test('t1974 AT1 — an adapter with no auditToolSurface is reported as exactly {supported: false}', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const report = await buildProbeReport(stubAdapter(), 'stub', repo, worktrees);
    assert.deepEqual(report.tool_surface, { supported: false });
  });
});

test('t1974 AT2 — the audit is mapped field by field, outside reduced to names, and copied', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const closedBy = ['--strict-mcp-config'];
    const notClosed = ['skills', 'plugins'];
    const adapter = stubAdapter({
      auditToolSurface: async () => ({ ...CLOSED_AUDIT, closedBy, notClosed }),
    });
    const report = await buildProbeReport(adapter, 'stub', repo, worktrees);
    assert.deepEqual(report.tool_surface, {
      supported: true,
      closed: true,
      mechanism: CLOSED_AUDIT.mechanism,
      closed_by: ['--strict-mcp-config'],
      outside: [],
      not_closed: ['skills', 'plugins'],
      reason: null,
    });

    // The report is a fresh copy: the adapter's arrays are not shared with it.
    closedBy.push('--other');
    notClosed.length = 0;
    assert.deepEqual(
      (report.tool_surface as { closed_by: string[] }).closed_by,
      ['--strict-mcp-config'],
    );
    assert.deepEqual(
      (report.tool_surface as { not_closed: string[] }).not_closed,
      ['skills', 'plugins'],
    );

    const open = stubAdapter({
      auditToolSurface: async () => ({
        ...OPEN_AUDIT,
        outside: [{ name: 'github', extra: 'engine-only' }, { name: 'slack' }],
      }),
    });
    const openReport = await buildProbeReport(open, 'stub', repo, worktrees);
    assert.deepEqual(openReport.tool_surface, {
      supported: true,
      closed: false,
      mechanism: OPEN_AUDIT.mechanism,
      closed_by: [],
      outside: [{ name: 'github' }, { name: 'slack' }],
      not_closed: ['skills'],
      reason: 'two servers sit outside the list',
    });
  });
});

test('t1974 AT3 — a throwing or rejecting audit is {supported: false}, logged, and never fatal', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const cases: Array<[string, () => Promise<ToolSurfaceAudit>]> = [
      [
        'sync throw',
        () => {
          throw new Error('audit exploded synchronously');
        },
      ],
      ['rejection', () => Promise.reject(new Error('audit rejected later'))],
    ];
    for (const [label, auditToolSurface] of cases) {
      const adapter = stubAdapter({ engineName: 'stub-engine', auditToolSurface });
      const { value: report, written } = await captureStderr(() =>
        buildProbeReport(adapter, 'stub-engine', repo, worktrees),
      );
      assert.deepEqual(report.tool_surface, { supported: false }, label);
      assert.equal(report.cli.available, true, `${label}: the cli half is still built`);
      assert.deepEqual(report.mcp, { supported: false }, `${label}: the mcp half is still built`);
      assert.equal(report.workspace.working_dir, repo, `${label}: the workspace half is still built`);

      const lines = written.split('\n').filter((line) => line.includes('tool-surface'));
      assert.equal(lines.length, 1, `${label}: exactly one stderr line, got ${JSON.stringify(written)}`);
      assert.ok(lines[0]?.includes('"stub-engine"'), `${label}: names the engine`);
      assert.ok(
        lines[0]?.includes(label === 'rejection' ? 'audit rejected later' : 'audit exploded synchronously'),
        `${label}: names the cause`,
      );
    }
  });
});

test('t1974 AT4 — mcp and tool_surface fail independently of each other', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const discovery = { servers: [{ name: 'one' }], origin: 'cli' as const, resolvedAt: '2026-12-12T00:00:00.000Z' };

    const badDiscovery = stubAdapter({
      discoverMcpServers: async () => Promise.reject(new Error('discovery down')),
      auditToolSurface: async () => CLOSED_AUDIT,
    });
    const first = await captureStderr(() => buildProbeReport(badDiscovery, 'stub', repo, worktrees));
    assert.deepEqual(first.value.mcp, { supported: false });
    assert.equal((first.value.tool_surface as { closed: boolean }).closed, true);

    const badAudit = stubAdapter({
      discoverMcpServers: async () => discovery,
      auditToolSurface: async () => Promise.reject(new Error('audit down')),
    });
    const second = await captureStderr(() => buildProbeReport(badAudit, 'stub', repo, worktrees));
    assert.deepEqual(second.value.tool_surface, { supported: false });
    assert.deepEqual(second.value.mcp, {
      supported: true,
      servers: [{ name: 'one' }],
      origin: 'cli',
      resolved_at: '2026-12-12T00:00:00.000Z',
    });
  });
});

/** Options and paths `reportProbe` needs, with the rest left out. */
function runnerContext(repo: string, worktrees: string): {
  options: Parameters<typeof reportProbe>[1];
  resolved: ResolvedRunnerPaths;
} {
  return {
    options: { runnerId: 'runner-t1974' } as unknown as Parameters<typeof reportProbe>[1],
    resolved: { engine: 'stub', repoRoot: repo, worktreesRoot: worktrees } as unknown as ResolvedRunnerPaths,
  };
}

test('t1974 AT5 — reportProbe posts a report with exactly cli, mcp, workspace and tool_surface', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const posted: ProbeReport[] = [];
    const client = {
      reportProbe: async (_runnerId: string, report: ProbeReport) => {
        posted.push(report);
        return { runner_id: 'runner-t1974', reported_at: 'now', ...report };
      },
    } as unknown as ControlPlaneClient;
    const adapter = stubAdapter({ auditToolSurface: async () => CLOSED_AUDIT });
    const { options, resolved } = runnerContext(repo, worktrees);

    await reportProbe(client, options, resolved, adapter);

    assert.equal(posted.length, 1);
    assert.deepEqual(Object.keys(posted[0] ?? {}).sort(), ['cli', 'mcp', 'session_environment', 'tool_surface', 'workspace']);
    assert.deepEqual(posted[0]?.tool_surface, {
      supported: true,
      closed: true,
      mechanism: CLOSED_AUDIT.mechanism,
      closed_by: ['--strict-mcp-config'],
      outside: [],
      not_closed: ['skills', 'plugins'],
      reason: null,
    });
  });
});

test('t1974 AT6 — a refused post does not throw, is logged, and still returns the built report', async () => {
  await withWorkspace(async (repo, worktrees) => {
    const client = {
      reportProbe: async () => {
        throw new Error('400 invalid_body: tool_surface.closed has to be a boolean');
      },
    } as unknown as ControlPlaneClient;
    const adapter = stubAdapter({ auditToolSurface: async () => CLOSED_AUDIT });
    const { options, resolved } = runnerContext(repo, worktrees);

    const { value, written } = await captureStderr(() => reportProbe(client, options, resolved, adapter));

    assert.ok(written.includes('could not report the probe'), written);
    assert.notEqual(value, null);
    assert.equal((value?.tool_surface as { closed: boolean }).closed, true);
  });
});
