/**
 * Derives, from a live control plane, the `GET` routes that read ONE project's
 * partition (t1961).
 *
 * The control plane generates `/openapi.json` from its own route registrations
 * (`packages/core/src/server.ts`), so the list of routes is never maintained by
 * hand. A route is "guarded" when it answers `404 unknown_project` to a
 * `project_id` no project owns, which is what `requireProject` does and the
 * only observable behaviour that matters to a caller.
 *
 * Not a `*.test.ts`: it is the helper two suites share (the table's drift test
 * and the sweep of other callers). It speaks HTTP only, like every other
 * consumer of the API (D1, D11).
 */

import { bootCore } from '@cartografo/test-support';

/** A project id no installation of these tests ever owns. */
export const NO_SUCH_PROJECT = 987_654;

/** The slice of `node:test`'s context the probe uses. */
interface TestHook {
  after: (fn: () => void | Promise<void>) => void;
}

/** What {@link probeGuardedReads} found. */
export interface GuardedRoutes {
  /** Every documented `GET`, as `GET /jobs/{id}`. */
  allGets: string[];
  /** The ones that answered `404 unknown_project`. */
  guarded: string[];
}

interface OpenApi {
  paths: Record<string, Record<string, unknown>>;
}

/**
 * Boots a control plane, reads its `/openapi.json` and probes every `GET`.
 *
 * Every `{param}` is filled with `1`: the handlers resolve the project before
 * they look anything up, so the id never has to exist, only to be well-formed.
 *
 * @param t Test context, for the teardown of the control plane.
 * @returns Every documented `GET` and the project-scoped subset.
 */
export async function probeGuardedReads(t: TestHook): Promise<GuardedRoutes> {
  const { url, token } = await bootCore(t);
  const document = (await (await fetch(`${url}/openapi.json`)).json()) as OpenApi;

  const allGets: string[] = [];
  const guarded: string[] = [];
  for (const [documented, verbs] of Object.entries(document.paths)) {
    if (verbs.get === undefined) continue;
    // The document is served off `/v1` (`servers`), so the paths carry no prefix.
    const route = documented.replace(/^\/v1(?=\/)/, '');
    allGets.push(`GET ${route}`);

    const concrete = route.replace(/\{[^}]+\}/g, '1');
    const response = await fetch(`${url}/v1${concrete}?project_id=${String(NO_SUCH_PROJECT)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await response.text();
    if (response.status !== 404) continue;
    let code: unknown;
    try {
      code = (JSON.parse(text) as { error?: unknown }).error;
    } catch {
      code = undefined;
    }
    if (code === 'unknown_project') guarded.push(`GET ${route}`);
  }

  return { allGets: allGets.sort(), guarded: guarded.sort() };
}
