"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useParams as useNextParams } from "next/navigation";
import { api, ApiError, getRequestAuthorityGeneration, isRequestAuthorityCurrent } from "@/lib/api";
import { routeResolveKey, takePrefetched } from "@/lib/projectPrefetch";
import { findRetestRouteIntent, retestRouteHint, updateRetestRouteHint } from "@/lib/nativeRetestIntent";
import { PageLoader } from "@/components/ui";

/*
 * Readable URLs: /projects/LOH/bugs/LOH-BUG-1 instead of /projects/<uuid>/bugs/<uuid>.
 *
 * The whole API stays addressed by uuid. This provider sits in the projects/[id] layout, resolves
 * whatever the URL carries (a readable key or, for links minted before this existed, a uuid) through
 * GET /api/route-resolve, and hands the pages the uuids through the useParams() exported below — a
 * drop-in for next/navigation's, so a page's `params.id` / `params.bugId` still read as uuids and none
 * of its fetches changed.
 *
 * Once resolved, the address bar is rewritten to the canonical readable form, so a uuid link (every
 * in-app link is still built from uuids) lands on a readable URL without a reload.
 */

// Route param -> route-resolve query name. executionId / planId / documentId stay uuids.
const PARAM_TO_QUERY: Record<string, string> = {
  id: "project",
  bugId: "bug",
  cycleId: "cycle",
  taskId: "task",
  tcId: "testcase",
};

type Resolved = {
  projectId: string;
  projectKey?: string;
  bugId?: string;
  bugRef?: string;
  testcaseId?: string;
  testcaseRef?: string;
  cycleId?: string;
  cycleRef?: string;
  taskId?: string;
  taskRef?: string;
};

type Params = Record<string, string | string[] | undefined>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Module-level so navigating between pages of one project never re-resolves a ref it already knows.
const resolvedCache = new Map<string, Resolved>();

function cacheKeyFor(refs: Record<string, string>, userId: string | undefined, authority: number): string {
  // Normalize only route spellings, never the authority identity.
  return JSON.stringify([userId, authority, JSON.stringify(Object.entries(refs).sort(([a], [b]) => a.localeCompare(b))).toLowerCase()]);
}

function identityFor(refs: Record<string, string>): Resolved | undefined {
  if (!Object.values(refs).every((v) => UUID_RE.test(v))) return undefined;
  return {
    projectId: refs.project,
    bugId: refs.bug,
    cycleId: refs.cycle,
    taskId: refs.task,
    testcaseId: refs.testcase,
  };
}

const RouteParamsContext = createContext<Params | null>(null);

/** Drop-in for next/navigation's useParams: inside a project, ids come back as uuids. */
export function useParams<T extends Params = Params>(): T {
  const raw = useNextParams();
  const resolved = useContext(RouteParamsContext);
  return (resolved ?? raw) as T;
}

function decode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export function RouteParamsProvider({ children, userId }: { children: React.ReactNode; userId: string | undefined }) {
  const raw = useNextParams() as Params;

  const refs = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [param, query] of Object.entries(PARAM_TO_QUERY)) {
      const v = raw[param];
      if (typeof v === "string" && v) out[query] = decode(v);
    }
    return out;
  }, [raw]);
  const authority = getRequestAuthorityGeneration();
  const key = cacheKeyFor(refs, userId, authority);

  const [, setTick] = useState(0);
  const [failure, setFailure] = useState<{ key: string; userId?: string; message: string; recovery?: Resolved } | null>(null);

  const cached = userId && isRequestAuthorityCurrent(authority) ? resolvedCache.get(key) : undefined;
  // A uuid-only URL needs no lookup to render, so it never waits on the network; the lookup still
  // runs below to learn the readable form.
  const effective = cached ?? identityFor(refs) ?? (failure?.key === key && failure.userId === userId ? failure.recovery : undefined);

  useEffect(() => {
    if (cached || !refs.project || !userId || !isRequestAuthorityCurrent(authority)) return;
    let cancelled = false;
    // Only a bare-project URL matches what the AppDataProvider prefetch asked for; anything with a
    // bug/cycle/task/testcase ref has a different query and always makes its own request.
    const prefetched = Object.keys(refs).length === 1 ? takePrefetched<Resolved>(routeResolveKey(refs.project)) : undefined;
    (prefetched ?? api<Resolved>(`/api/route-resolve?${new URLSearchParams(refs).toString()}`))
      .then((res) => {
        // A cancelled consumer or superseded authority must not publish any aliases.
        if (cancelled || !isRequestAuthorityCurrent(authority)) return;
        for (const entryKey of resolvedCache.keys()) {
          const [entryUser, entryAuthority] = JSON.parse(entryKey);
          if (entryUser !== userId || entryAuthority !== authority) resolvedCache.delete(entryKey);
        }
        resolvedCache.set(key, res);
        // Seed the canonical spelling too, so the rewritten URL resolves synchronously.
        const canonical: Record<string, string> = { project: res.projectKey ?? res.projectId };
        if (res.bugId) canonical.bug = res.bugRef ?? res.bugId;
        if (res.cycleId) canonical.cycle = res.cycleRef ?? res.cycleId;
        if (res.taskId) canonical.task = res.taskRef ?? res.taskId;
        if (res.testcaseId) canonical.testcase = res.testcaseRef ?? res.testcaseId;
        resolvedCache.set(cacheKeyFor(canonical, userId, authority), res);
        // The sidebar links to /projects/<KEY>/<section>, so the bare project must resolve instantly too.
        resolvedCache.set(cacheKeyFor({ project: canonical.project }, userId, authority), { projectId: res.projectId, projectKey: res.projectKey });
        if (!cancelled) setTick((n) => n + 1);
      })
      .catch((err) => {
        if (cancelled || !isRequestAuthorityCurrent(authority)) return;
        let recovery: Resolved | undefined;
        // A pending request may predate source deletion and have no server receipt yet. Like a
        // UUID URL, its scoped hint only mounts the page; every data/recovery request still goes
        // through the server's current access checks. Never put this hint in the resolved cache.
        if (err instanceof ApiError && err.status === 404 && userId && refs.cycle && retestRouteHint(window.location.pathname)) {
          try {
            const intent = findRetestRouteIntent(window.localStorage, userId, refs.project, refs.cycle);
            if (intent) recovery = { projectId: intent.projectId, cycleId: intent.sourceCycleId };
          } catch { /* Unavailable browser storage keeps the ordinary resolver error. */ }
        }
        setFailure({ key, userId, message: err instanceof Error ? err.message : "Not found", recovery });
      });
    return () => {
      cancelled = true;
    };
  }, [cached, key, refs, userId, authority]);

  // Rewrite the address bar to the readable form. replaceState rather than router.replace: nothing
  // should re-render or re-fetch, only the visible URL changes.
  useEffect(() => {
    if (!cached || !isRequestAuthorityCurrent(authority) || typeof window === "undefined") return;
    const swaps: [string, string | undefined][] = [
      [refs.project, cached.projectKey],
      [refs.bug, cached.bugRef],
      [refs.cycle, cached.cycleRef],
      [refs.task, cached.taskRef],
      [refs.testcase, cached.testcaseRef],
    ];
    const segments = window.location.pathname.split("/");
    let changed = false;
    const next = segments.map((seg) => {
      for (const [from, to] of swaps) {
        if (from && to && decode(seg).toLowerCase() === from.toLowerCase() && seg !== encodeURIComponent(to)) {
          changed = true;
          return encodeURIComponent(to);
        }
      }
      return seg;
    });
    if (changed) {
      if (userId && cached.cycleId && retestRouteHint(window.location.pathname)) {
        try {
          updateRetestRouteHint(window.localStorage, { userId, projectId: cached.projectId, sourceCycleId: cached.cycleId }, {
            projectRef: cached.projectKey ?? cached.projectId, cycleRef: cached.cycleRef ?? cached.cycleId,
          });
        } catch {
          // The hint's durable value is unknown after a failed write/readback. A UUID URL can
          // still mount recovery after source deletion without matching a readable hint.
          const recoveryPath = `/projects/${encodeURIComponent(cached.projectId)}/cycles/${encodeURIComponent(cached.cycleId)}`;
          if (window.location.pathname !== recoveryPath) {
            window.history.replaceState(window.history.state, "", `${recoveryPath}${window.location.search}${window.location.hash}`);
          }
          return;
        }
      }
      window.history.replaceState(window.history.state, "", `${next.join("/")}${window.location.search}${window.location.hash}`);
    }
  }, [cached, refs, userId, authority]);

  const value = useMemo<Params | null>(() => {
    if (!effective) return null;
    const out: Params = { ...raw };
    out.id = effective.projectId;
    if (effective.bugId) out.bugId = effective.bugId;
    if (effective.cycleId) out.cycleId = effective.cycleId;
    if (effective.taskId) out.taskId = effective.taskId;
    if (effective.testcaseId) out.tcId = effective.testcaseId;
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(effective), raw]);

  if (!value) {
    if (failure?.key === key && failure.userId === userId) {
      return (
        <div className="p-8 text-center" role="alert">
          <h1 className="text-lg font-semibold">Page not found</h1>
          <p className="mt-2 text-sm text-[var(--text-muted)]">
            {failure.message}. The link may be mistyped, or you may not have access to it.
          </p>
        </div>
      );
    }
    return <PageLoader />;
  }
  return <RouteParamsContext.Provider value={value}>{children}</RouteParamsContext.Provider>;
}
