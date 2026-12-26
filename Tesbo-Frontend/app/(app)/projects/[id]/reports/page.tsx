"use client";

import { useRouter } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { IconChevronDown, IconDownload } from "@tabler/icons-react";
import {
  getRequestAuthorityGeneration,
  isRequestAuthorityCurrent,
  subscribeRequestAuthority,
  getExecutionReport,
  getRequirementMatrix,
  getRepositorySummary,
  getReportsOverview,
  getReportsInsights,
  getReportsTrends,
  getReportsExportUrl,
  listPlans,
  listTestRuns,
  listSuites,
  listBugs,
  listCustomTags,
  type ExecutionReportRow,
  type RequirementMatrixRow,
  type RepositorySummary,
  type ReportsOverview,
  type ReportsInsights,
  type ReportsTrends,
  type SuiteNode,
  type CustomTag,
} from "@/lib/api";
import { computePassRate } from "@/lib/executionMetrics";
import { useTopBarSlots } from "@/components/TopBarSlots";
import { PageLoader } from "@/components/ui";
import { Breadcrumbs } from "@/components/workflows";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import { ReportsNav, type ReportView } from "@/components/reports/ReportsNav";
import { OverviewTab } from "@/components/reports/OverviewTab";
import { ExecutionReportTab } from "@/components/reports/ExecutionReportTab";
import { TraceabilityTab } from "@/components/reports/TraceabilityTab";
import { RepositoryTab } from "@/components/reports/RepositoryTab";
import { AIInsightsTab } from "@/components/reports/AIInsightsTab";
import { TrendsTab } from "@/components/reports/TrendsTab";
import { getPageCache, setPageCache } from "@/lib/pageDataCache";

// Two of these four caches are eager, unconditional-on-mount fetches — what the header stat chips
// and nav badge render every visit, regardless of which tab is open. The other (execFilters) is
// deferred: nothing outside the Execution Report tab reads plans/suites, so a visit that never opens
// that tab never pays for them. All are cached separately, under distinct suffixes of the same page
// key, per the dashboard reference pattern in app/(app)/projects/[id]/dashboard/page.tsx.
interface ReportsOverviewData {
  scope: string;
  overview: ReportsOverview | null;
  insights: ReportsInsights | null;
}

/** Eager: feeds the always-visible header chips (Runs count, Open bugs) regardless of active tab. */
interface ReportsHeaderStatsData {
  scope: string;
  userId: string;
  authority: number;
  runs: { id: string; name: string }[] | null;
  openBugCount: number | null;
}

type HeaderReadStatus = "loading" | "available" | "unavailable";
interface ReportsHeaderRead extends ReportsHeaderStatsData {
  key: string;
  runsStatus: HeaderReadStatus;
  bugsStatus: HeaderReadStatus;
}

function readScopedReportsCache<T extends { scope: string }>(key: string, scope: string, authority: number): T | undefined {
  const existing = getPageCache<T>(key);
  return existing?.scope === scope && isRequestAuthorityCurrent(authority) ? existing : undefined;
}

function readHeaderCache(key: string, scope: string, userId: string, authority: number): ReportsHeaderStatsData {
  const existing = readScopedReportsCache<ReportsHeaderStatsData>(key, scope, authority);
  return existing?.userId === userId && existing.authority === authority
    ? existing
    : { scope, userId, authority, runs: null, openBugCount: null };
}

// A successful transport is not proof of an authoritative empty list. Reject malformed
// or duplicate identities before counting; preserve the existing Open/Reopened scope.
function validHeaderList(rows: unknown, field: "name" | "status") {
  if (!Array.isArray(rows)) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        typeof row.id !== "string" || !row.id.trim() ||
        typeof row[field] !== "string" || (field === "status" && !row[field].trim())) return false;
    // Database row ids are UUIDs; canonicalize only UUID spellings for identity
    // comparison. Preserve the emitted id (including case) in the run filter.
    const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)
      ? row.id.toLowerCase()
      : row.id;
    if (seen.has(identity)) return false;
    seen.add(identity);
  }
  return true;
}

/** Deferred: read only by the Execution Report tab's Group-by filter. */
interface ReportsExecFiltersData {
  scope: string;
  plans: { id: string; name: string }[];
  suites: SuiteNode[];
  tags: CustomTag[];
}

/*
 * Named per view because the export is per view — the file says which report it is, and the menu
 * says which one it is about to hand over. Same six ids as ReportsNav.
 */
const MATRIX_PAGE_SIZE = 50; // test cases per page of the Traceability tab

const REPORT_VIEW_LABELS: Record<ReportView, string> = {
  overview: "Overview",
  execution: "Execution Report",
  matrix: "Traceability Matrix",
  repository: "Repository",
  insights: "AI Insights",
  trends: "Trends",
};

function executionReportParams(filterBy: string, filterValue: string) {
  const params: { filterBy?: string; filterValue?: string } = {};
  if (filterBy !== "overall") params.filterBy = filterBy;
  if (filterValue) params.filterValue = filterValue;
  return params;
}

function validExecutionRows(rows: ExecutionReportRow[]) {
  if (!Array.isArray(rows)) return false;
  const ids = new Set<string>();
  const statuses = ["Passed", "Failed", "Blocked", "Skipped", "Untested", "Retest"] as const;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        typeof row.groupId !== "string" || !row.groupId.length ||
        typeof row.groupName !== "string" || ids.has(row.groupId) ||
        !Number.isSafeInteger(row.total) || row.total < 0) return false;
    let sum = 0;
    for (const status of statuses) {
      const count = row[status];
      if (!Number.isSafeInteger(count) || count < 0) return false;
      sum += count;
    }
    if (sum !== row.total) return false;
    ids.add(row.groupId);
  }
  return true;
}

export default function ReportsPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.id as string;
  const { currentUser: auth, workspace } = useAppData();
  const authority = useSyncExternalStore(subscribeRequestAuthority, getRequestAuthorityGeneration, getRequestAuthorityGeneration);
  const [activeView, setActiveView] = useState<ReportView>("overview");
  useEffect(() => {
    if (!auth) router.replace("/login");
  }, [router, auth]);

  if (!auth) return <PageLoader variant="content" />;
  if (!auth.userId || !isRequestAuthorityCurrent(authority))
    return <p role="status">Checking your current access…</p>;
  // Preserve the person's chosen report, but retire data, scoped selections and export
  // controls together on a project, actor, workspace or authority change.
  const scope = JSON.stringify([projectId, auth.userId, workspace?.id, authority]);
  return <ReportsContent key={scope} projectId={projectId} authority={authority} cacheScope={scope}
    activeView={activeView} setActiveView={setActiveView} />;
}

function ReportsContent({ projectId, authority, cacheScope, activeView, setActiveView }: {
  projectId: string; authority: number; cacheScope: string; activeView: ReportView;
  setActiveView: (view: ReportView) => void;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const scopeCurrent = useCallback(() => mounted.current && isRequestAuthorityCurrent(authority), [authority]);

  const { startEl: topBarStartEl, endEl: topBarEndEl, setFilled: setTopBarFilled } = useTopBarSlots();
  useEffect(() => {
    setTopBarFilled(true);
    return () => setTopBarFilled(false);
  }, [setTopBarFilled]);

  const { currentUser: auth } = useAppData();
  const { project, projectMembers: members } = useProjectData();
  const projectName = String(project.name || "");

  // Header-stat lists (Runs count, Open bugs) — eager, feeds the chips visible on every tab.
  const headerStatsCacheKey = `reports:${projectId}:headerStats`;
  const headerUserId = auth?.userId ?? "";
  const headerAuthority = authority;
  const [headerRetry, setHeaderRetry] = useState(0);
  const headerReadKey = JSON.stringify([cacheScope, headerRetry]);
  const [headerRead, setHeaderRead] = useState<ReportsHeaderRead | null>(null);
  // On a project, user or retry change, never render the previous read as current.
  const currentHeaderRead: ReportsHeaderRead = headerRead?.key === headerReadKey && isRequestAuthorityCurrent(headerAuthority)
    ? headerRead
    : { ...readHeaderCache(headerStatsCacheKey, cacheScope, headerUserId, headerAuthority), key: headerReadKey,
        runsStatus: "loading", bugsStatus: "loading" };
  const { runs, openBugCount, runsStatus, bugsStatus } = currentHeaderRead;

  // Execution Report's own filter-option lists — deferred to that tab's first visit (see the effect
  // below). Seeded from a same-session cache hit if one already exists, so a user who visited
  // Execution earlier this session and comes back doesn't wait again.
  const execFiltersCacheKey = `reports:${projectId}:execFilters`;
  const cachedExecFilters = readScopedReportsCache<ReportsExecFiltersData>(execFiltersCacheKey, cacheScope, authority);
  const [plans, setPlans] = useState<{ id: string; name: string }[]>(cachedExecFilters?.plans ?? []);
  const [suites, setSuites] = useState<SuiteNode[]>(cachedExecFilters?.suites ?? []);
  const [tags, setTags] = useState<CustomTag[]>(cachedExecFilters?.tags ?? []);
  // Tracks "have we ever successfully populated plans/suites this mount" (cache-seeded counts),
  // separately from `execFiltersLoading` ("is a fetch for them in flight right now") — the Execution
  // tab's dropdown uses the loading flag to show a placeholder instead of vanishing while empty.
  const [execFiltersLoaded, setExecFiltersLoaded] = useState(!!cachedExecFilters);
  const [execFiltersLoading, setExecFiltersLoading] = useState(false);

  // Overview + AI Insights are cheap aggregate queries — load eagerly so the header
  // stat chips and the nav's flaky-count badge are available regardless of active tab.
  const overviewCacheKey = `reports:${projectId}`;
  const cachedOverview = readScopedReportsCache<ReportsOverviewData>(overviewCacheKey, cacheScope, authority);
  const [overview, setOverview] = useState<ReportsOverview | null>(cachedOverview?.overview ?? null);
  const [overviewLoading, setOverviewLoading] = useState(!cachedOverview);
  const [insights, setInsights] = useState<ReportsInsights | null>(cachedOverview?.insights ?? null);
  const [insightsLoading, setInsightsLoading] = useState(!cachedOverview);

  // Execution Report state
  const [execFilterBy, setExecFilterBy] = useState("overall");
  const [execFilterValue, setExecFilterValue] = useState("");
  const [execRows, setExecRows] = useState<ExecutionReportRow[]>([]);
  const [execError, setExecError] = useState(false);
  const [execRetry, setExecRetry] = useState(0);
  const execReadKey = JSON.stringify([projectId, execFilterBy, execFilterValue, execRetry]);
  const [execSettledKey, setExecSettledKey] = useState<string | null>(null);
  const execLoading = execSettledKey !== execReadKey;
  const [execView, setExecView] = useState<"chart" | "table">("chart");

  // Traceability state
  const [matrixRows, setMatrixRows] = useState<RequirementMatrixRow[]>([]);
  const [matrixLoading, setMatrixLoading] = useState(true);
  const [matrixError, setMatrixError] = useState(false);
  const [matrixRetry, setMatrixRetry] = useState(0);
  const [matrixSearch, setMatrixSearch] = useState("");
  const [matrixTotal, setMatrixTotal] = useState(0);
  const [matrixOffset, setMatrixOffset] = useState(0);
  const matrixReadKey = JSON.stringify([projectId, matrixSearch.trim(), matrixOffset, matrixRetry]);
  const [matrixSettledKey, setMatrixSettledKey] = useState<string | null>(null);

  // Repository state
  const [repoSummary, setRepoSummary] = useState<RepositorySummary | null>(null);
  const [repoLoading, setRepoLoading] = useState(false);

  // Trends state
  const [trends, setTrends] = useState<ReportsTrends | null>(null);
  const [trendsLoading, setTrendsLoading] = useState(false);

  // Fetch independently: one unavailable source must not erase a verified sibling or turn
  // failed/malformed results into zero. Abort and fence retired reads, including cache effects.
  useEffect(() => {
    if (!headerUserId || !scopeCurrent()) return;
    let cancelled = false;
    const controller = new AbortController();
    let observed: ReportsHeaderRead = {
      ...readHeaderCache(headerStatsCacheKey, cacheScope, headerUserId, headerAuthority), key: headerReadKey,
      runsStatus: "loading", bugsStatus: "loading",
    };
    setHeaderRead(observed);
    const publish = (change: Partial<ReportsHeaderRead>) => {
      if (cancelled || !scopeCurrent()) return;
      observed = { ...observed, ...change };
      setHeaderRead(observed);
      // Only previously verified values or null (unavailable) can be cached. A failed
      // lane clears its old value immediately; it cannot reappear unlabelled on revisit.
      setPageCache(headerStatsCacheKey, {
        scope: cacheScope, userId: headerUserId, authority: headerAuthority, runs: observed.runs, openBugCount: observed.openBugCount,
      } satisfies ReportsHeaderStatsData);
    };
    void listTestRuns(projectId, controller.signal).then((result) => {
      if (!validHeaderList(result, "name")) throw new Error("Run inventory unavailable");
      publish({ runs: result.map((run) => ({ id: run.id, name: run.name })), runsStatus: "available" });
    }).catch(() => publish({ runs: null, runsStatus: "unavailable" }));
    void listBugs(projectId, undefined, controller.signal).then((result) => {
      if (!validHeaderList(result, "status")) throw new Error("Bug inventory unavailable");
      publish({ openBugCount: result.filter((bug) => bug.status === "Open" || bug.status === "Reopened").length,
        bugsStatus: "available" });
    }).catch(() => publish({ openBugCount: null, bugsStatus: "unavailable" }));
    return () => { cancelled = true; controller.abort(); };
  }, [headerUserId, projectId, headerStatsCacheKey, headerReadKey, headerAuthority, cacheScope, scopeCurrent]);

  // Deferred: plans/suites are read only by the Execution Report tab's Group-by filter, so they're
  // fetched on that tab's first visit rather than on every Reports mount — matching the existing lazy
  // pattern already used below for matrix/repository/trends. `execFiltersLoaded` gates against
  // re-fetching on every subsequent switch back to this tab within the same mount (same as those
  // three), and against re-fetching at all when a same-session cache hit already seeded the state.
  useEffect(() => {
    if (!auth || activeView !== "execution" || execFiltersLoaded || execFiltersLoading || !scopeCurrent()) return;
    setExecFiltersLoading(true);
    Promise.all([listPlans(projectId), listSuites(projectId), listCustomTags(projectId).catch(() => [])])
      .then(([pl, su, tg]) => {
        if (!scopeCurrent()) return;
        const next: ReportsExecFiltersData = {
          scope: cacheScope,
          plans: Array.isArray(pl) ? pl.map((p) => ({ id: p.id, name: p.name })) : [],
          suites: su,
          tags: tg,
        };
        setPageCache(execFiltersCacheKey, next);
        setPlans(next.plans);
        setSuites(next.suites);
        setTags(next.tags);
        setExecFiltersLoaded(true);
      })
      .catch(() => {})
      .finally(() => { if (scopeCurrent()) setExecFiltersLoading(false); });
  }, [auth, activeView, projectId, execFiltersCacheKey, execFiltersLoaded, execFiltersLoading, cacheScope, scopeCurrent]);

  useEffect(() => {
    if (!auth || !scopeCurrent()) return;
    let cancelled = false;
    const current = () => !cancelled && scopeCurrent();
    const key = `reports:${projectId}`;
    const existing = readScopedReportsCache<ReportsOverviewData>(key, cacheScope, authority);
    if (existing) {
      setOverview(existing.overview);
      setInsights(existing.insights);
      setOverviewLoading(false);
      setInsightsLoading(false);
    } else {
      setOverviewLoading(true);
      setInsightsLoading(true);
    }
    const publish = (change: Partial<ReportsOverviewData>) => {
      if (!current()) return;
      const previous = readScopedReportsCache<ReportsOverviewData>(key, cacheScope, authority) ??
        { scope: cacheScope, overview: null, insights: null };
      setPageCache(key, { ...previous, ...change, scope: cacheScope });
    };
    getReportsOverview(projectId)
      .then((res) => {
        if (!current()) return;
        setOverview(res);
        publish({ overview: res });
      })
      .catch(() => { if (current()) { setOverview(null); publish({ overview: null }); } })
      .finally(() => { if (current()) setOverviewLoading(false); });
    getReportsInsights(projectId)
      .then((res) => {
        if (!current()) return;
        setInsights(res);
        publish({ insights: res });
      })
      .catch(() => { if (current()) { setInsights(null); publish({ insights: null }); } })
      .finally(() => { if (current()) setInsightsLoading(false); });
    return () => { cancelled = true; };
  }, [auth, projectId, authority, cacheScope, scopeCurrent]);

  useEffect(() => {
    if (!auth || activeView !== "execution" || !scopeCurrent()) return;
    let cancelled = false;
    setExecSettledKey(null);
    setExecError(false);
    getExecutionReport(projectId, executionReportParams(execFilterBy, execFilterValue))
      .then((res) => {
        if (cancelled || !scopeCurrent()) return;
        if (!res || res.filterBy !== execFilterBy ||
            res.filterValue !== (execFilterValue || null) || !validExecutionRows(res.rows)) {
          throw new Error("Execution report response is invalid or does not match the selected scope");
        }
        setExecRows(res.rows);
        setExecSettledKey(execReadKey);
      })
      .catch(() => {
        if (cancelled || !scopeCurrent()) return;
        setExecRows([]);
        setExecError(true);
        setExecSettledKey(execReadKey);
      });
    return () => { cancelled = true; };
  }, [auth, activeView, projectId, execFilterBy, execFilterValue, execReadKey, scopeCurrent]);

  // The matrix is paged by test case and searched on the server: a large project has one row per
  // case-per-run (hundreds of thousands), which cannot be sent or rendered whole. The timer debounces
  // typing; `cancelled` drops a slow response that a newer page or search has already replaced.
  useEffect(() => {
    if (!auth || activeView !== "matrix" || !scopeCurrent()) return;
    let cancelled = false;
    setMatrixLoading(true);
    setMatrixError(false);
    const timer = setTimeout(() => {
      if (cancelled || !scopeCurrent()) return;
      getRequirementMatrix(projectId, { limit: MATRIX_PAGE_SIZE, offset: matrixOffset, search: matrixSearch.trim() })
        .then((res) => {
          if (cancelled || !scopeCurrent()) return;
          // This response is a page of distinct cases, not a count of joined execution/bug rows.
          // Do not publish ambiguous evidence or convert an unavailable receipt into an empty result.
          if (!res || !Array.isArray(res.rows) || !Number.isSafeInteger(res.total) || res.total < 0 ||
              !("limit" in res) || res.limit !== MATRIX_PAGE_SIZE ||
              !("offset" in res) || res.offset !== matrixOffset) {
            throw new Error("Invalid traceability page");
          }
          const cases = new Map<string, string>();
          const executions = new Map<string, string>();
          const runs = new Map<string, string>();
          const bugs = new Map<string, string>();
          for (const row of res.rows) {
            if (!row || typeof row !== "object" ||
                [row.testcaseId, row.externalId, row.testcaseTitle, row.priority, row.testcaseStatus]
                  .some((value) => typeof value !== "string") ||
                [row.suiteName, row.runId, row.runName, row.runStatus, row.executionId,
                  row.executionStatus, row.executedAt, row.bugId, row.bugTitle, row.bugStatus, row.bugUrl]
                  .some((value) => value !== null && typeof value !== "string") ||
                !row.testcaseId.trim() ||
                [row.runId, row.executionId, row.bugId].some((id) => id !== null && !id.trim())) {
              throw new Error("Invalid traceability row");
            }
            // A missing joined entity cannot carry any of its own attributes.
            // A present entity may still have nullable attributes; no live run is required.
            if ((row.runId === null && [row.runName, row.runStatus].some((v) => v !== null)) ||
                (row.executionId === null && [row.executionStatus, row.executedAt].some((v) => v !== null)) ||
                (row.bugId === null && [row.bugTitle, row.bugStatus, row.bugUrl].some((v) => v !== null))) {
              throw new Error("Contradictory absent traceability entity");
            }
            // These attributes describe the current case in the producer's single rows query.
            // Title can fall back to a historical snapshot; do not impose a new title policy here.
            const caseMetadata = JSON.stringify([row.externalId, row.priority, row.testcaseStatus, row.suiteName]);
            if (cases.has(row.testcaseId) && cases.get(row.testcaseId) !== caseMetadata) {
              throw new Error("Conflicting traceability case metadata");
            }
            cases.set(row.testcaseId, caseMetadata);
            if (row.executionId !== null) {
              const association = JSON.stringify([row.testcaseId, row.runId, row.executionStatus, row.executedAt]);
              if (executions.has(row.executionId) && executions.get(row.executionId) !== association) {
                throw new Error("Conflicting traceability execution metadata");
              }
              executions.set(row.executionId, association);
            }
            // Run and bug attributes come from the same producer query; links may span rows.
            if (row.runId !== null) {
              const metadata = JSON.stringify([row.runName, row.runStatus]);
              if (runs.has(row.runId) && runs.get(row.runId) !== metadata) {
                throw new Error("Conflicting traceability run metadata");
              }
              runs.set(row.runId, metadata);
            }
            if (row.bugId !== null) {
              const metadata = JSON.stringify([row.bugTitle, row.bugStatus, row.bugUrl]);
              if (bugs.has(row.bugId) && bugs.get(row.bugId) !== metadata) {
                throw new Error("Conflicting traceability bug metadata");
              }
              bugs.set(row.bugId, metadata);
            }
          }
          if (cases.size !== Math.min(MATRIX_PAGE_SIZE, Math.max(0, res.total - matrixOffset))) {
            throw new Error("Incomplete traceability page");
          }
          if (matrixOffset > 0 && matrixOffset >= res.total) {
            setMatrixOffset(0);
            return;
          }
          setMatrixRows(res.rows);
          setMatrixTotal(res.total);
          setMatrixSettledKey(matrixReadKey);
        })
        .catch(() => {
          if (cancelled || !scopeCurrent()) return;
          setMatrixRows([]);
          setMatrixTotal(0);
          setMatrixError(true);
          setMatrixSettledKey(matrixReadKey);
        })
        .finally(() => {
          if (!cancelled && scopeCurrent()) setMatrixLoading(false);
        });
    }, matrixSearch ? 300 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [auth, activeView, projectId, matrixOffset, matrixSearch, matrixReadKey, scopeCurrent]);

  useEffect(() => {
    if (auth && activeView === "repository" && !repoSummary && !repoLoading && scopeCurrent()) {
      setRepoLoading(true);
      getRepositorySummary(projectId)
        .then((res) => { if (scopeCurrent()) setRepoSummary(res); })
        .catch(() => { if (scopeCurrent()) setRepoSummary(null); })
        .finally(() => { if (scopeCurrent()) setRepoLoading(false); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, activeView, projectId, scopeCurrent]);

  useEffect(() => {
    if (auth && activeView === "trends" && !trends && !trendsLoading && scopeCurrent()) {
      setTrendsLoading(true);
      getReportsTrends(projectId)
        .then((res) => { if (scopeCurrent()) setTrends(res); })
        .catch(() => { if (scopeCurrent()) setTrends(null); })
        .finally(() => { if (scopeCurrent()) setTrendsLoading(false); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, activeView, projectId, scopeCurrent]);

  const headerStats = useMemo(() => {
    // Summed from each cycle's raw Passed/Failed/Blocked counts rather than re-deriving from the
    // already-rounded per-cycle passRate — reconstructing "passed" as round(passRate% * executed)
    // and re-dividing compounds rounding error across every run in the trend.
    let passRate: number | null = null;
    if (overview) {
      const totals = overview.passRateTrend.reduce(
        (acc, p) => ({ passed: acc.passed + p.passed, failed: acc.failed + p.failed, blocked: acc.blocked + p.blocked }),
        { passed: 0, failed: 0, blocked: 0 }
      );
      passRate = computePassRate(totals);
    }
    let coverage: number | null = null;
    let executionBasis = "Execution data unavailable";
    if (insights) {
      const totalCases = insights.coverageBySuite.reduce((sum, c) => sum + c.total, 0);
      const totalCovered = insights.coverageBySuite.reduce((sum, c) => sum + c.covered, 0);
      coverage = totalCases > 0 ? Math.round((totalCovered / totalCases) * 100) : null;
      executionBasis = totalCases ? `${totalCovered} of ${totalCases} cases with results other than Untested` : "No test cases";
    }
    return { passRate, coverage, executionBasis };
  }, [overview, insights]);

  /*
   * Export menu state. Declared here, above the `if (!auth)` return below — a hook underneath an
   * early return changes React's hook count between renders and takes the whole page down with
   * "Application error: a client-side exception has occurred" (Basecamp 10217475765, which was
   * exactly that mistake on the plan detail screen).
   */
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!exportMenuOpen) return;
    function onClickOutside(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) setExportMenuOpen(false);
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [exportMenuOpen]);

  // The Execution Report is the one view with a filter, so it is the one view whose export carries
  // filter params; everywhere else they would be ignored by the endpoint anyway.
  const exportParams =
    activeView === "execution" ? executionReportParams(execFilterBy, execFilterValue) : undefined;

  if (!auth) {
    return <PageLoader variant="content" />;
  }

  return (
    <main className="tc-fullbleed flex flex-col pb-4 pr-4 pt-4" style={{ height: "calc(100vh - 3.5rem)" }}>
      <div className="flex min-h-0 flex-1 flex-col">
        {topBarStartEl &&
          createPortal(
            <Breadcrumbs
              items={[
                { label: "Projects", href: "/projects" },
                { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
                { label: "Reports" },
              ]}
            />,
            topBarStartEl
          )}
        {topBarEndEl &&
          createPortal(
            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                data-testid="reports-export"
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                onClick={() => setExportMenuOpen((v) => !v)}
                className="flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-transparent px-3.5 text-[12px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-secondary)]"
              >
                <IconDownload size={13} stroke={1.75} />
                Export
                <IconChevronDown size={12} stroke={1.75} className="text-[var(--muted-soft)]" />
              </button>
              {exportMenuOpen && (
                <div
                  role="menu"
                  data-testid="reports-export-menu"
                  className="absolute right-0 top-full z-30 mt-1 w-64 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-[var(--shadow-elevated)]"
                >
                  <p className="px-4 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">
                    {REPORT_VIEW_LABELS[activeView]}
                  </p>
                  <a
                    href={getReportsExportUrl(projectId, activeView, "csv", exportParams)}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="reports-export-csv"
                    onClick={() => setExportMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                  >
                    <IconDownload size={14} stroke={1.75} className="text-[var(--muted-soft)]" />
                    Export as CSV
                  </a>
                  <a
                    href={getReportsExportUrl(projectId, activeView, "xlsx", exportParams)}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="reports-export-xlsx"
                    onClick={() => setExportMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                  >
                    <IconDownload size={14} stroke={1.75} className="text-[var(--muted-soft)]" />
                    Export as Excel
                  </a>
                </div>
              )}
            </div>,
            topBarEndEl
          )}

        {/* Title + summary stat chips */}
        <div className="mb-3 flex shrink-0 flex-wrap items-start justify-between gap-4 pl-4">
          <div>
            <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.02em] text-[var(--foreground)]">Reports &amp; Insights</h1>
            <p className="mt-[3px] text-[13px] text-[var(--muted-soft)]">
              Execution analytics, traceability, and AI-powered intelligence{projectName ? ` · ${projectName}` : ""}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight" style={{ color: headerStats.passRate === null ? "var(--muted-soft)" : "var(--status-pass-text)" }}>
                {headerStats.passRate === null ? "—" : `${headerStats.passRate}%`}
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Pass rate</div>
            </div>
            <div data-testid="reports-runs-headline" className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--foreground)]">{runs?.length ?? "—"}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Runs</div>
              {runsStatus !== "available" && <div role="status" className="text-xs text-[var(--muted)]">
                {runsStatus === "unavailable" ? "Unavailable" : runs === null ? "Loading…" : "Last checked · Updating…"}
              </div>}
            </div>
            <div data-testid="reports-open-bugs-headline" className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight" style={{ color: openBugCount !== null && openBugCount > 0 ? "var(--status-fail-text)" : "var(--foreground)" }}>
                {openBugCount ?? "—"}
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Open bugs</div>
              {bugsStatus !== "available" && <div role="status" className="text-xs text-[var(--muted)]">
                {bugsStatus === "unavailable" ? "Unavailable" : openBugCount === null ? "Loading…" : "Last checked · Updating…"}
              </div>}
            </div>
            {(runsStatus === "unavailable" || bugsStatus === "unavailable") && (
              <button type="button" onClick={() => setHeaderRetry((value) => value + 1)}
                className="text-xs font-medium underline text-[var(--foreground)]">
                Retry counts
              </button>
            )}
            <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight" style={{ color: headerStats.coverage === null ? "var(--muted-soft)" : "var(--info-foreground)" }}>
                {headerStats.coverage === null ? "—" : `${headerStats.coverage}%`}
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Execution coverage</div>
              <div className="text-xs text-[var(--muted)]">{insightsLoading && !insights ? "Loading…" : headerStats.executionBasis}</div>
            </div>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden rounded-r-xl border border-l-0 border-[var(--border)] bg-[var(--surface)]">
          <ReportsNav
            activeView={activeView}
            onViewChange={(v) => {
              if (v === "execution" && activeView !== v) setExecRetry((n) => n + 1);
              setActiveView(v);
            }}
            flakyCount={insights?.flakyTests.length ?? 0}
            csvHref={getReportsExportUrl(projectId, activeView, "csv", exportParams)}
            xlsxHref={getReportsExportUrl(projectId, activeView, "xlsx", exportParams)}
          />

          <div className="min-w-0 flex-1 overflow-y-auto p-5">
            {activeView === "overview" && <OverviewTab overview={overview} loading={overviewLoading} />}
            {activeView === "execution" && (
              <ExecutionReportTab
                rows={execRows}
                loading={execLoading}
                error={execError}
                onRetry={() => setExecRetry((n) => n + 1)}
                filterBy={execFilterBy}
                filterValue={execFilterValue}
                onFilterByChange={(v) => {
                  setExecFilterBy(v);
                  setExecFilterValue("");
                  setExecRetry((n) => n + 1);
                }}
                onFilterValueChange={(v) => {
                  setExecFilterValue(v);
                  setExecRetry((n) => n + 1);
                }}
                view={execView}
                onViewChange={setExecView}
                plans={plans}
                runs={runsStatus === "available" ? runs ?? [] : []}
                runsStatus={runsStatus}
                suites={suites}
                members={members}
                tags={tags}
                filtersLoading={execFiltersLoading}
              />
            )}
            {activeView === "matrix" && <TraceabilityTab
              projectId={projectId}
              rows={matrixRows}
              loading={matrixLoading || matrixSettledKey !== matrixReadKey}
              error={matrixError}
              onRetry={() => setMatrixRetry((n) => n + 1)}
              search={matrixSearch}
              onSearchChange={(v) => {
                setMatrixSearch(v);
                setMatrixOffset(0);
              }}
              total={matrixTotal}
              offset={matrixOffset}
              pageSize={MATRIX_PAGE_SIZE}
              onOffsetChange={setMatrixOffset}
            />}
            {activeView === "repository" && <RepositoryTab summary={repoSummary} loading={repoLoading} />}
            {activeView === "insights" && <AIInsightsTab projectId={projectId} insights={insights} loading={insightsLoading} />}
            {activeView === "trends" && <TrendsTab trends={trends} loading={trendsLoading} />}
          </div>
        </div>
      </div>
    </main>
  );
}
