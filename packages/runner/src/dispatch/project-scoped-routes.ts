/**
 * The control-plane routes that read ONE project's partition, as data (t1961).
 *
 * A read that names no project reads the DEFAULT one (`declaredProject` in the
 * core), so a call built without its project is not an error on the server — it
 * is an answer from the wrong project. That is how a session of project 2 was
 * handed project 1's answered questions: the dispatch's one client carried no
 * project, scoping was `withProject(...)` applied call by call by hand, and
 * nothing failed when somebody forgot one.
 *
 * This module is the other half of that hand-applied habit: a closed list of the
 * routes where forgetting is wrong, and the check the dispatch's client runs
 * against it before any I/O. The list cannot drift silently — a test derives it
 * again from a live control plane's `/openapi.json` and compares both ways
 * (`test/dispatch/project-scoped-routes.test.ts`).
 *
 * Nothing here touches the database or the network (D1, D11).
 */

/**
 * Every `GET` of the control plane that answers `404 unknown_project` to a
 * project nothing owns — the ones that call `requireProject`, and `GET /intake`,
 * which writes the same refusal itself.
 *
 * Written as OpenAPI paths, without the `/v1` prefix, so the test that derives
 * the same list from `/openapi.json` compares like with like.
 */
export const PROJECT_SCOPED_READS: readonly string[] = Object.freeze([
  'GET /artifacts/{id}',
  'GET /artifacts/{id}/content',
  'GET /classes',
  'GET /events/stream',
  'GET /examples',
  'GET /executions',
  'GET /executions/{id}',
  'GET /executions/{id}/events',
  'GET /executions/{id}/metrics-by-version',
  'GET /graph-versions/{id}',
  'GET /graphs',
  'GET /graphs/{id}',
  'GET /graphs/{id}/versions',
  'GET /hook-secrets',
  'GET /input-requests',
  'GET /input-requests/{id}/precedents',
  'GET /intake',
  'GET /jobs',
  'GET /jobs/{id}',
  'GET /jobs/{id}/artifacts',
  'GET /jobs/{id}/context',
  'GET /jobs/{id}/conversation',
  'GET /jobs/{id}/events',
  'GET /jobs/{id}/external-calls',
  'GET /proposals',
  'GET /proposals/{id}',
  'GET /sessions',
  'GET /sessions/{id}/artifact-settlements',
  'GET /sessions/{id}/artifacts',
  'GET /sessions/{id}/events',
  'GET /sessions/{id}/log',
  'GET /sessions/{id}/transcript',
  'GET /skills',
  'GET /skills/{id}',
  'GET /webhooks',
]);

/**
 * The one write the runner makes whose project is read from the BODY.
 *
 * `POST /v1/jobs` takes `project_id` in its envelope, where a `GET` takes it on
 * the query string. The other writes reach their partition through the id of
 * something already read in it.
 */
export const PROJECT_SCOPED_BODY_WRITES: readonly string[] = Object.freeze(['POST /jobs']);

/** The wire name of the scope, on a query string and in a body. */
const PROJECT_FIELD = 'project_id';

/** A documented path as a matcher: `{id}` is one segment, nothing else is free. */
function matcherOf(documented: string): { method: string; pattern: RegExp } {
  const space = documented.indexOf(' ');
  const method = documented.slice(0, space);
  const path = documented.slice(space + 1);
  const source = path
    .split(/(\{[^}]+\})/)
    .map((part) => (part.startsWith('{') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return { method, pattern: new RegExp(`^${source}$`) };
}

const READ_MATCHERS = PROJECT_SCOPED_READS.map(matcherOf);
const BODY_WRITE_MATCHERS = PROJECT_SCOPED_BODY_WRITES.map(matcherOf);

/** The path of a concrete route, without its `/v1` prefix and its query string. */
function pathOf(route: string): string {
  const withoutQuery = route.split('?')[0] ?? route;
  return withoutQuery.replace(/^\/v1(?=\/|$)/, '');
}

/**
 * Whether a concrete call is a read of one project's partition.
 *
 * @param method The HTTP verb, in any case.
 * @param route The route as the client builds it (`/v1/...?...`).
 * @returns `true` when the method and the path match an entry of
 *   {@link PROJECT_SCOPED_READS}. The query string is ignored.
 */
export function isProjectScopedRead(method: string, route: string): boolean {
  const verb = method.toUpperCase();
  const path = pathOf(route);
  return READ_MATCHERS.some((entry) => entry.method === verb && entry.pattern.test(path));
}

/**
 * Whether a concrete call is a write whose project is read from the body.
 *
 * @param method The HTTP verb, in any case.
 * @param route The route as the client builds it.
 * @returns `true` for an entry of {@link PROJECT_SCOPED_BODY_WRITES}.
 */
export function isProjectScopedBodyWrite(method: string, route: string): boolean {
  const verb = method.toUpperCase();
  const path = pathOf(route);
  return BODY_WRITE_MATCHERS.some((entry) => entry.method === verb && entry.pattern.test(path));
}

/**
 * A call that reads or writes one project's partition without naming that
 * project, or naming a different one.
 *
 * An ordinary `Error`: it is a bug in the wiring of the caller, not a state of
 * the work, so it adds no `job.blocked` code. It reaches the dispatch's existing
 * handler for a failure before the session opens.
 */
export class UnscopedControlPlaneCallError extends Error {
  readonly method: string;
  readonly route: string;
  readonly projectId: number;

  constructor(method: string, route: string, projectId: number, found: string) {
    super(
      `refusing ${method} ${route}: this dispatch works project ${String(projectId)} and the ` +
        `route reads one project's partition, so the call has to carry ` +
        `${PROJECT_FIELD}=${String(projectId)}${found === '' ? '' : ` (it carries ${found})`}`,
    );
    this.name = 'UnscopedControlPlaneCallError';
    this.method = method;
    this.route = route;
    this.projectId = projectId;
  }
}

/**
 * Throws when a call on a project's dispatch would reach another partition.
 *
 * Runs before any I/O. A wrong project is as bad as none: it reads somebody
 * else's rows just the same.
 *
 * @param projectId The project this dispatch works.
 * @param method The HTTP verb.
 * @param route The route as built, with its query string.
 * @param body The request body, when there is one.
 * @throws {UnscopedControlPlaneCallError} When the call is project-scoped and
 *   does not carry `projectId`.
 */
export function assertProjectScoped(
  projectId: number,
  method: string,
  route: string,
  body?: unknown,
): void {
  if (isProjectScopedRead(method, route)) {
    const query = route.includes('?') ? route.slice(route.indexOf('?') + 1) : '';
    const values = new URLSearchParams(query).getAll(PROJECT_FIELD);
    const expected = String(projectId);
    if (values.length === 1 && values[0] === expected) return;
    throw new UnscopedControlPlaneCallError(
      method,
      route,
      projectId,
      values.length === 0 ? '' : `${PROJECT_FIELD}=${values.join(',')}`,
    );
  }

  if (isProjectScopedBodyWrite(method, route)) {
    const declared =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)[PROJECT_FIELD]
        : undefined;
    if (declared === projectId) return;
    throw new UnscopedControlPlaneCallError(
      method,
      route,
      projectId,
      declared === undefined ? '' : `${PROJECT_FIELD}=${JSON.stringify(declared)} in the body`,
    );
  }
}
