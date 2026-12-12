import { api, getProject, listProjectMembers, getRequestAuthorityGeneration, isRequestAuthorityCurrent } from "./api";

/**
 * Starts the project-scoped requests while AppDataProvider is still waiting on the session check,
 * instead of after it. On a hard load of /projects/<ref>/..., the chain used to be strictly
 * sequential: session + workspace + project list -> route-resolve -> project + members. The
 * second and third stages do not depend on the first one's *result*, only on its permission to
 * render, so they can run alongside it.
 *
 * Nothing here widens access. The calls are the same GETs the providers would have made, with the
 * same cookie, and the API authorizes each one. The session gate in AppDataProvider is untouched:
 * nothing protected renders until authMe() succeeds. If the session is invalid these requests
 * simply fail, nobody consumes them, and the login redirect proceeds as before.
 *
 * Each entry is take-once and expires after TTL_MS, so a later mount (another visit to the same
 * project, a refetch) always makes a real request rather than reading a stale result.
 */
const TTL_MS = 15_000;

type Entry = { at: number; promise: Promise<unknown>; authority: number; generation: number };
const store = new Map<string, Entry>();
let prefetchGeneration = 0;

function isCurrentPrefetch(authority: number, generation: number): boolean {
  return generation === prefetchGeneration && isRequestAuthorityCurrent(authority);
}

function isCurrentEntry(entry: Entry): boolean {
  return isCurrentPrefetch(entry.authority, entry.generation) && Date.now() - entry.at <= TTL_MS;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ResolvedProject = { projectId: string; projectKey?: string };

export const routeResolveKey = (ref: string) => `route-resolve:${ref.toLowerCase()}`;
export const projectKey = (projectId: string) => `project:${projectId}`;
export const membersKey = (projectId: string) => `members:${projectId}`;

function put(key: string, promise: Promise<unknown>, authority: number, generation: number) {
  // The prefetch is speculative: when nothing ever consumes it (invalid session, user navigated
  // away) a rejection must not surface as an unhandled one.
  promise.catch(() => undefined);
  if (isCurrentPrefetch(authority, generation)) {
    store.set(key, { at: Date.now(), promise, authority, generation });
  }
}

/** Returns the prefetched promise for `key` once, or undefined if absent or expired. */
export function takePrefetched<T>(key: string): Promise<T> | undefined {
  const entry = store.get(key);
  store.delete(key);
  if (!entry || !isCurrentEntry(entry)) return undefined;
  return entry.promise as Promise<T>;
}

export function clearProjectPrefetch(): void {
  prefetchGeneration += 1;
  store.clear();
}

/** Called once on a hard load. No-op for any URL that is not inside a project. */
export function prefetchProjectForPath(pathname: string): void {
  const authority = getRequestAuthorityGeneration();
  const generation = prefetchGeneration;
  if (!isCurrentPrefetch(authority, generation)) return;
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  if (!match) return;
  let ref: string;
  try {
    ref = decodeURIComponent(match[1]);
  } catch {
    return;
  }

  // Same query RouteParamsProvider sends for a bare project URL; deeper URLs (a bug, a cycle) send
  // extra params, miss this entry, and make their own call. The project chain below still gains.
  // A uuid needs no lookup (RouteParamsProvider renders it immediately), so start the project
  // requests right away instead of behind the resolve.
  const immediateProjectId = UUID_RE.test(ref) ? ref : null;
  if (immediateProjectId) {
    put(projectKey(immediateProjectId), getProject(immediateProjectId), authority, generation);
    put(membersKey(immediateProjectId), listProjectMembers(immediateProjectId), authority, generation);
  }

  const resolve = api<ResolvedProject>(`/api/route-resolve?${new URLSearchParams({ project: ref }).toString()}`);
  put(routeResolveKey(ref), resolve, authority, generation);

  void resolve
    .then(({ projectId }) => {
      // Clearing the store or crossing an authority transition also revokes this
      // deferred producer. Do not dispatch dependent reads under a different scope.
      if (!isCurrentPrefetch(authority, generation)) return;
      // This invocation already started these reads. Their take-once entries may have been
      // consumed while the resolver was pending; that is not a reason to start them again.
      if (immediateProjectId && immediateProjectId.toLowerCase() === projectId.toLowerCase()) return;
      const existing = store.get(projectKey(projectId));
      if (existing && isCurrentEntry(existing)) return;
      put(projectKey(projectId), getProject(projectId), authority, generation);
      put(membersKey(projectId), listProjectMembers(projectId), authority, generation);
    })
    .catch(() => undefined);
}
