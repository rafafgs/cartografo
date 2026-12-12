/**
 * Acceptance tests for the dispatch client's project guard (t1961, AT4).
 *
 * A client built for project N refuses, before any I/O, a call to a route that
 * reads one project's partition without carrying `project_id=N`. A wrong project
 * is as bad as none. A client built with no project behaves as it always did.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createDispatchControlPlaneClient } from '../../src/dispatch/control-plane-client.ts';
import {
  PROJECT_SCOPED_READS,
  UnscopedControlPlaneCallError,
} from '../../src/dispatch/project-scoped-routes.ts';

function recordingFetch(): { doFetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const doFetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { doFetch, urls };
}

function clientFor(projectId: number | undefined) {
  const { doFetch, urls } = recordingFetch();
  const call = createDispatchControlPlaneClient({
    urlBase: 'http://control-plane.test',
    ...(projectId === undefined ? {} : { projectId }),
    doFetch,
  });
  return { call, urls };
}

const isUnscoped = (error: unknown): boolean => error instanceof UnscopedControlPlaneCallError;

test('t1961 AT4 — an unscoped answered read is refused before any fetch, naming method, route and project', async () => {
  const { call, urls } = clientFor(2);
  await assert.rejects(call('/v1/input-requests?status=answered', 'GET'), (error: unknown) => {
    assert.ok(isUnscoped(error));
    const message = (error as Error).message;
    assert.ok(message.includes('GET'), message);
    assert.ok(message.includes('/v1/input-requests?status=answered'), message);
    assert.ok(message.includes('project_id=2'), message);
    return true;
  });
  assert.deepEqual(urls, [], 'no request went out');

  await call('/v1/input-requests?status=answered&project_id=2', 'GET');
  assert.equal(urls.length, 1);
});

test('t1961 AT4 — a wrong project is refused as well', async () => {
  const { call, urls } = clientFor(2);
  await assert.rejects(call('/v1/input-requests?project_id=1', 'GET'), isUnscoped);
  await assert.rejects(call('/v1/jobs/3?project_id=3', 'GET'), isUnscoped);
  assert.deepEqual(urls, []);
});

test('t1961 AT4 — every entry of the table is refused unscoped and passes scoped', async () => {
  assert.ok(PROJECT_SCOPED_READS.length > 0);
  for (const entry of PROJECT_SCOPED_READS) {
    const [method, path] = entry.split(' ') as [string, string];
    const route = `/v1${path.replace(/\{[^}]+\}/g, '5')}`;
    const { call, urls } = clientFor(2);
    await assert.rejects(call(route, method), isUnscoped, `${entry} should refuse ${route}`);
    assert.deepEqual(urls, []);
    await call(`${route}?project_id=2`, method);
    assert.equal(urls.length, 1, `${entry} should pass with the project`);
  }
});

test('t1961 AT4 — a route outside the table passes unscoped, and so does another verb on a table path', async () => {
  const { call, urls } = clientFor(2);
  await call('/v1/runners', 'GET');
  await call('/v1/projects', 'GET');
  await call('/v1/input-requests', 'POST', { question: 'q' });
  await call('/v1/jobs/5/transitions', 'POST', { node: 'a' });
  assert.equal(urls.length, 4);
});

test('t1961 AT4 — POST /v1/jobs needs the dispatch project in its body', async () => {
  const { call, urls } = clientFor(2);
  await assert.rejects(call('/v1/jobs', 'POST', { title: 'child' }), isUnscoped);
  await assert.rejects(call('/v1/jobs', 'POST', { title: 'child', project_id: 1 }), isUnscoped);
  assert.deepEqual(urls, []);
  await call('/v1/jobs', 'POST', { title: 'child', project_id: 2 });
  assert.equal(urls.length, 1);
});

test('t1961 AT4 — a client with no project passes everything, as before', async () => {
  const { call, urls } = clientFor(undefined);
  await call('/v1/input-requests?status=answered', 'GET');
  await call('/v1/jobs/3', 'GET');
  await call('/v1/jobs', 'POST', { title: 'child' });
  assert.equal(urls.length, 3);
});

test('t1961 AT4 — the same call gives the same verdict twice', async () => {
  const { call, urls } = clientFor(2);
  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(call('/v1/input-requests?status=answered', 'GET'), isUnscoped);
    await call('/v1/input-requests?status=answered&project_id=2', 'GET');
  }
  assert.equal(urls.length, 2);
});
