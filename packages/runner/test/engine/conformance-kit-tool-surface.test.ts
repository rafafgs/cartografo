/**
 * The kit's C12 helper: `requireClosedToolSurface` (t1973, AT1–AT9).
 *
 * C12 is what makes `EngineAdapter.auditToolSurface?()` mandatory for any
 * adapter that wants to be certified. The helper judges a static claim (the
 * audit) against what the fake engine recorded (argv and environment); nothing
 * here spawns a process.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { requireClosedToolSurface, runConformanceKit } from '../../src/engine/conformance-kit.ts';
import type {
  EngineAdapter,
  ToolSurfaceAudit,
} from '../../src/engine/types.ts';

const NO_RECORD = { argv: [] as string[], env: {} as Record<string, string> };

function audit(overrides: Record<string, unknown> = {}): ToolSurfaceAudit {
  return {
    engine: 'stub',
    closed: true,
    mechanism: 'the stub closes its surface with a flag',
    closedBy: ['--close-it'],
    outside: [],
    notClosed: ['skills'],
    reason: null,
    ...overrides,
  } as ToolSurfaceAudit;
}

function stub(answer: () => Promise<ToolSurfaceAudit> | ToolSurfaceAudit): EngineAdapter {
  return {
    engineName: 'stub',
    async startSession() {
      throw new Error('not used');
    },
    async getStatus() {
      throw new Error('not used');
    },
    async cancel() {},
    capabilities() {
      throw new Error('not used');
    },
    async verifyCli() {
      throw new Error('not used');
    },
    auditToolSurface: async () => answer(),
  } as unknown as EngineAdapter;
}

const withFlag = { argv: ['--print', '--close-it'], env: {} };

test('AT1 — an adapter with no auditToolSurface is not certified', async () => {
  const adapter = { engineName: 'stub' } as unknown as EngineAdapter;
  await assert.rejects(
    () => requireClosedToolSurface(adapter, withFlag),
    (error: Error) => {
      assert.match(error.message, /^C12:/);
      assert.match(error.message, /not implemented/);
      assert.match(error.message, /absen/);
      assert.match(error.message, /not a closed surface/);
      return true;
    },
  );
});

test('AT2 — closed: true with the flag never on the argv is refused, naming entry and engine', async () => {
  await assert.rejects(
    () => requireClosedToolSurface(stub(() => audit()), NO_RECORD),
    (error: Error) => {
      assert.match(error.message, /^C12:/);
      assert.match(error.message, /--close-it/);
      assert.match(error.message, /stub/);
      return true;
    },
  );
});

test('AT3 — an empty closedBy needs a stated noModelSession', async () => {
  const shellLike = stub(() => audit({ closedBy: [] }));
  await requireClosedToolSurface(shellLike, NO_RECORD, {
    noModelSession: 'runs a declared command, no model',
  });
  for (const options of [undefined, {}, { noModelSession: '   ' }, { noModelSession: '' }]) {
    await assert.rejects(
      () => requireClosedToolSurface(shellLike, NO_RECORD, options),
      (error: Error) => {
        assert.match(error.message, /^C12:/);
        assert.match(error.message, /closedBy/);
        assert.match(error.message, /empty/);
        return true;
      },
    );
  }
});

test('AT4 — the two evidence channels: argv element and environment key', async () => {
  const one = (entry: string) => stub(() => audit({ closedBy: [entry] }));

  await requireClosedToolSurface(one('--strict-mcp-config'), {
    argv: ['x', '--strict-mcp-config'],
    env: {},
  });
  await requireClosedToolSurface(one('--flag'), { argv: ['--flag=value'], env: {} });
  await requireClosedToolSurface(one('COPILOT_HOME'), {
    argv: [],
    env: { COPILOT_HOME: '/tmp/x' },
  });

  await assert.rejects(
    () =>
      requireClosedToolSurface(one('--strict-mcp-config'), {
        argv: ['--strict-mcp-config-extra'],
        env: {},
      }),
    /^Error: C12:/,
  );
  await assert.rejects(
    () =>
      requireClosedToolSurface(one('COPILOT_HOME'), {
        argv: [],
        env: { SOMETHING: 'COPILOT_HOME' },
      }),
    /^Error: C12:/,
  );
});

test('AT5 — each violation of the audit shape is named by its field', async () => {
  const table: Array<[string, Record<string, unknown>, RegExp]> = [
    ['engine differs', { engine: 'other' }, /engine/],
    ['closed false with a reason', { closed: false, reason: 'open on purpose' }, /closed/],
    ['closed not a boolean', { closed: 'yes' }, /closed/],
    ['blank mechanism', { mechanism: '  ' }, /mechanism/],
    ['closedBy not an array', { closedBy: '--close-it' }, /closedBy/],
    ['blank closedBy entry', { closedBy: ['--close-it', ' '] }, /closedBy/],
    ['non-empty outside', { outside: [{ name: 'x' }] }, /outside/],
    ['notClosed not an array', { notClosed: 'skills' }, /notClosed/],
    ['reason while closed', { reason: 'because' }, /reason/],
  ];
  for (const [label, overrides, field] of table) {
    await assert.rejects(
      () => requireClosedToolSurface(stub(() => audit(overrides)), withFlag),
      (error: Error) => {
        assert.match(error.message, /^C12:/, label);
        assert.match(error.message, field, label);
        return true;
      },
      label,
    );
  }
  await requireClosedToolSurface(stub(() => audit({ notClosed: [] })), withFlag);
});

test('AT6 — a rejecting audit is a C12 failure carrying its own message', async () => {
  const adapter = stub(() => Promise.reject(new Error('audit down')));
  await assert.rejects(
    () => requireClosedToolSurface(adapter, withFlag),
    (error: Error) => {
      assert.match(error.message, /^C12:/);
      assert.match(error.message, /audit down/);
      return true;
    },
  );
});

test('AT7 — noModelSession does not waive the evidence of a listed flag', async () => {
  const adapter = stub(() => audit());
  const options = { noModelSession: 'no model here' };
  await requireClosedToolSurface(adapter, withFlag, options);
  await assert.rejects(() => requireClosedToolSurface(adapter, NO_RECORD, options), /^Error: C12:/);
});

test('AT8 — repetition: the same inputs give the same outcome', async () => {
  const passing = stub(() => audit());
  const failing = stub(() => audit({ closed: false, reason: 'open' }));
  for (let i = 0; i < 2; i += 1) {
    await requireClosedToolSurface(passing, withFlag);
    await assert.rejects(() => requireClosedToolSurface(failing, withFlag), /^Error: C12:/);
  }
  // A duplicated entry is judged entry by entry and is not an error.
  await requireClosedToolSurface(
    stub(() => audit({ closedBy: ['--close-it', '--close-it'] })),
    withFlag,
  );
});

test('AT9 — skip.C12 is refused before anything is registered', () => {
  let made = 0;
  assert.throws(
    () =>
      runConformanceKit(
        () => {
          made += 1;
          return stub(() => audit());
        },
        '/nonexistent/fake-engine.mjs',
        { skip: { C12: 'reason' } },
      ),
    (error: Error) => {
      assert.match(error.message, /C12/);
      assert.match(error.message, /mandatory/);
      return true;
    },
  );
  assert.equal(made, 0);
});
