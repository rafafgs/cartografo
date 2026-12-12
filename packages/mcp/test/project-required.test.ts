/**
 * The MCP server cannot be told about the wrong project by omission (t1961,
 * AT8 and AT9).
 *
 * An absent `project_id` means project 1 on the control plane. A model that
 * calls `cartografo_list_input_requests` for a job of project 5 and forgets the
 * argument reads project 1 silently, which is the bug the runner had. So on an
 * installation that holds several projects the server refuses the omission and
 * says which projects there are; on one project nothing changes.
 */

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import test from 'node:test';

import { bootCore } from '@cartografo/test-support';

import { api, handshake, startMcp } from './support.ts';

interface ListedTool {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

interface Project {
  id: number;
  name: string;
}

/** The tools whose published schema declares `project_id`. */
async function toolsWithProject(mcp: ReturnType<typeof startMcp>): Promise<ListedTool[]> {
  const listed = await mcp.request('tools/list');
  const tools = (listed.result as { tools: ListedTool[] }).tools;
  const scoped = tools.filter((tool) => tool.inputSchema.properties?.project_id !== undefined);
  assert.ok(scoped.length >= 10, 'the catalogue has project-scoped tools to check');
  return scoped;
}

async function projectsOf(cp: { url: string; token: string }): Promise<Project[]> {
  const { body } = await api<{ projects: Project[] }>(cp, 'GET', '/v1/projects');
  return body.projects;
}

test('t1961 AT8 — with two projects, a tool called without project_id is refused and names them', async (t) => {
  const cp = await bootCore(t);
  const created = await api<{ id: number }>(cp, 'POST', '/v1/projects', { name: 'second' });
  assert.equal(created.status, 201);
  const projects = await projectsOf(cp);
  assert.equal(projects.length, 2);

  const mcp = startMcp(t, { url: cp.url, token: cp.token });
  await handshake(mcp);

  for (const tool of await toolsWithProject(mcp)) {
    const refused = await mcp.call(tool.name, {});
    assert.equal(refused.isError, true, `${tool.name} has to refuse an omitted project_id`);
    for (const project of projects) {
      assert.ok(
        refused.text.includes(`${String(project.id)} (${project.name})`),
        `${tool.name}: the refusal names project ${String(project.id)} (${project.name}):\n${refused.text}`,
      );
    }
    assert.ok(refused.text.includes('project_id'), `${tool.name}: it says which argument to pass`);
  }

  // Passing it makes the same call go through the tool's own path. Some answer
  // their own refusal for a missing argument, which is not the one under test.
  for (const tool of await toolsWithProject(mcp)) {
    const answered = await mcp.call(tool.name, { project_id: 1 });
    assert.equal(
      answered.text.includes('holds more than one project'),
      false,
      `${tool.name} with project_id is not refused for the omission`,
    );
  }

  // The tools that need nothing else do succeed once the project is named.
  for (const name of ['cartografo_status', 'cartografo_list_jobs', 'cartografo_list_graphs']) {
    const answered = await mcp.call(name, { project_id: 2 });
    assert.equal(answered.isError, false, `${name} with project_id: ${answered.text}`);
  }
});

test('t1961 AT9 — with one project, an omitted project_id behaves as it always did', async (t) => {
  const cp = await bootCore(t);
  assert.equal((await projectsOf(cp)).length, 1);

  const mcp = startMcp(t, { url: cp.url, token: cp.token });
  await handshake(mcp);

  for (const tool of await toolsWithProject(mcp)) {
    const omitted = await mcp.call(tool.name, {});
    const named = await mcp.call(tool.name, { project_id: 1 });
    assert.equal(
      omitted.text.includes('holds more than one project'),
      false,
      `${tool.name}: one project, nothing to refuse`,
    );
    assert.equal(omitted.isError, named.isError, `${tool.name}: same verdict as with project_id: 1`);
  }

  const omitted = await mcp.call('cartografo_list_jobs', {});
  const named = await mcp.call('cartografo_list_jobs', { project_id: 1 });
  assert.equal(omitted.text, named.text);
});

/** A proxy to the control plane that fails the projects read and records the rest. */
async function proxyFailingProjects(
  t: { after: (fn: () => void | Promise<void>) => void },
  target: { url: string; token: string },
): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    const route = request.url ?? '';
    seen.push(`${request.method ?? 'GET'} ${route}`);
    if (route.split('?')[0] === '/v1/projects') {
      response.statusCode = 500;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ error: 'boom', message: 'the projects read failed' }));
      return;
    }
    void fetch(`${target.url}${route}`, {
      method: request.method,
      headers: { authorization: `Bearer ${target.token}` },
    }).then(async (answer) => {
      response.statusCode = answer.status;
      response.setHeader('content-type', 'application/json');
      response.end(await answer.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { url: `http://127.0.0.1:${String(address.port)}`, seen };
}

test('t1961 AT9 — a failed projects read is the tool\'s usual failure, and nothing else is called', async (t) => {
  const cp = await bootCore(t);
  const proxy = await proxyFailingProjects(t, cp);

  const mcp = startMcp(t, { url: proxy.url, token: cp.token });
  await handshake(mcp);

  const failed = await mcp.call('cartografo_list_jobs', {});
  assert.equal(failed.isError, true);
  assert.ok(failed.text.includes('500'), `the usual failure line names the status:\n${failed.text}`);
  assert.deepEqual(
    proxy.seen.map((entry) => entry.split('?')[0]),
    ['GET /v1/projects'],
    'the original call did not proceed',
  );
});
