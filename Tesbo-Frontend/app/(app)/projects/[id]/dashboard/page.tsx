"use client";

import { computeExecuted } from "@/lib/executionMetrics";
import { planRunAccess } from "@/lib/workspaceRoles";
import { ReviewWork } from "@/components/project/ReviewWork";
import { Milestones } from "@/components/roadmap/Milestones";
import { useRouter } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  IconFileText,
  IconFolders,
  IconClipboardCheck,
  IconPlayerPlay,
  IconBug,
  IconRosetteDiscountCheck,
  IconGauge,
  IconCircleHalf2,
  IconTrendingUp,
  IconTrendingDown,
  IconActivity,
} from "@tabler/icons-react";
import {
  ApiError,
  getRequestAuthorityGeneration,
  isRequestAuthorityCurrent,
  listCycles,
  listActivity,
  getProjectDashboardSummary,
  type ProjectDashboardSummary,
  type TestRunListItem,
  type ActivityLogItem,
} from "@/lib/api";
import { Button, Card, PageLoader, StatusChip, type StatusChipProps } from "@/components/ui";
import { PageHeader, StandardPageLayout, Breadcrumbs } from "@/components/workflows";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import { OwnerAvatar } from "@/components/testplans/PlanCard";
import { getPageCache, invalidatePageCache, setPageCache } from "@/lib/pageDataCache";
import { formatRelative } from "@/lib/date";

interface DashboardData {
  summary: ProjectDashboardSummary;
  runs: TestRunListItem[];
  activities: ActivityLogItem[];
}

// Only admit data that can support the Home cards and suggested actions. Each panel
// is independent: an unusable fulfilled response is not an empty result.
function dashboardRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function dashboardCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function dashboardRate(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100;
}
function dashboardText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function dashboardDate(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function dashboardNullableText(value: unknown): boolean {
  return value === null || typeof value === "string";
}
function validDashboardSummary(value: unknown): boolean {
  if (!dashboardRecord(value)) return false;
  const { testCases, passRate, executionProgress, openBugs, coverage } = value;
  if (!dashboardRecord(testCases) || !dashboardRecord(passRate) ||
      !dashboardRecord(executionProgress) || !dashboardRecord(openBugs) ||
      !dashboardRecord(coverage) || !dashboardRecord(openBugs.bySeverity)) return false;
  const severity = openBugs.bySeverity;
  const counts = [severity.Critical, severity.High, severity.Medium, severity.Low, openBugs.noSeverity ?? 0];
  return dashboardCount(testCases.total) && dashboardCount(testCases.addedThisWeek) &&
    (passRate.value === null || dashboardRate(passRate.value)) &&
    (passRate.deltaThisWeek === null || (typeof passRate.deltaThisWeek === "number" && Number.isSafeInteger(passRate.deltaThisWeek) &&
      passRate.deltaThisWeek >= -100 && passRate.deltaThisWeek <= 100)) &&
    dashboardRate(executionProgress.value) &&
    dashboardCount(openBugs.total) && counts.every(dashboardCount) &&
    counts.reduce((sum, count) => sum + count, 0) <= openBugs.total &&
    dashboardCount(coverage.totalRequirements) &&
    (coverage.totalRequirements === 0 ? coverage.pct === null : dashboardRate(coverage.pct)) &&
    [value.plans, value.suites, value.activeRuns].every(dashboardCount);
}
function validDashboardRuns(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const row of value) {
    if (!dashboardRecord(row) || !dashboardText(row.id) || seen.has(row.id) ||
        !dashboardText(row.name) || !dashboardText(row.status) || !dashboardDate(row.createdAt) ||
        !dashboardCount(row.totalCases)) return false;
    const counts = [row.passed, row.failed, row.blocked, row.skipped, row.untested];
    if (!counts.every(dashboardCount) || counts.reduce((sum, count) => sum + count, 0) > row.totalCases) return false;
    if (row.closedAt != null && !dashboardDate(row.closedAt)) return false;
    if (row.closeStatus != null && row.closeStatus !== "completed" && row.closeStatus !== "incomplete") return false;
    seen.add(row.id);
  }
  return true;
}
function validDashboardActivity(value: unknown): boolean {
  if (!dashboardRecord(value) || !Array.isArray(value.list) ||
      !dashboardCount(value.total) || value.total < value.list.length) return false;
  const seen = new Set<string>();
  for (const row of value.list) {
    if (!dashboardRecord(row) || !dashboardText(row.id) || seen.has(row.id) ||
        !dashboardText(row.action) || !dashboardText(row.entityType) || !dashboardDate(row.createdAt) ||
        ![row.actorId, row.actorName, row.actorEmail, row.entityName].every(dashboardNullableText) ||
        ![null, "user", "agent"].includes(row.actorKind as string | null)) return false;
    seen.add(row.id);
  }
  return true;
}

function runStatusTone(status: string): StatusChipProps["tone"] {
  switch (status) {
    case "Planning":
      return "warning";
    case "In Progress":
      return "info";
    case "Completed":
      return "success";
    default:
      return "neutral";
  }
}

const ENTITY_LABEL: Record<string, string> = {
  testcase: "a test case",
  suite: "a suite",
  plan: "a test plan",
  cycle: "a test run",
  bug: "a bug",
  knowledge_folder: "a folder",
  knowledge_document: "a knowledge document",
  knowledge_file: "a file",
  execution: "an execution",
  zyra_chat: "a Zyra chat",
};

// Keeps this feed honest: only ever summarizes real actor/action/entity fields from the
// activity log, never invents narrative detail (e.g. pass-rate deltas) the log doesn't carry.
function describeActivity(item: ActivityLogItem): string {
  const actor = item.actorKind === "agent" ? item.actorName || "Zyra" : item.actorName || item.actorEmail || "System";
  const action = item.action;
  const verb = action.includes("delet")
    ? "deleted"
    : action.includes("creat") || action.startsWith("zyra_") && action.includes("creat")
      ? "created"
      : action.includes("updat")
        ? "updated"
        : action.includes("mov")
          ? "moved"
          : action.includes("approv")
            ? "approved"
            : action.includes("reject")
              ? "rejected"
              : action.replace(/_/g, " ");
  const entityLabel = ENTITY_LABEL[item.entityType] || item.entityType.replace(/_/g, " ");
  return `${actor} ${verb} ${entityLabel}${item.entityName ? `: ${item.entityName}` : ""}`;
}

function activityDotColor(item: ActivityLogItem): string {
  if (item.actorKind === "agent") return "var(--ai-primary)";
  if (item.action.includes("delet") || item.action.includes("reject")) return "var(--error)";
  if (item.action.includes("creat") || item.action.includes("approv")) return "var(--success)";
  if (item.action.includes("updat") || item.action.includes("mov")) return "var(--info)";
  return "var(--muted-soft)";
}

function ActivityRow({ item }: { item: ActivityLogItem }) {
  return (
    <div className="flex items-start gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3 last:border-b-0">
      <span
        className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
        style={{ background: activityDotColor(item) }}
      />
      <div className="min-w-0 flex-1">
        <p className="text-[12px] leading-[1.5] text-[var(--muted)]">{describeActivity(item)}</p>
        <div className="mt-1 flex items-center gap-1.5">
          <OwnerAvatar
            name={item.actorKind === "agent" ? item.actorName || "Zyra" : item.actorName || item.actorEmail || "System"}
            seed={item.actorKind === "agent" ? undefined : item.actorId}
          />
          <span className="font-mono text-[11px] text-[var(--muted-soft)]">{formatRelative(item.createdAt)}</span>
        </div>
      </div>
    </div>
  );
}

/* ───── stat card ───── */

function StatCard({
  href,
  icon,
  iconBg,
  iconColor,
  badge,
  value,
  label,
  bar,
}: {
  href: string;
  icon: ReactNode;
  iconBg: string;
  iconColor: string;
  badge?: ReactNode;
  value: ReactNode;
  label: string;
  bar?: ReactNode;
}) {
  return (
    <Link href={href} className="group">
      <Card className="flex flex-col p-4 transition-colors hover:border-[var(--border-strong)]">
        <div className="mb-3 flex items-center justify-between">
          <div className="inline-flex w-fit rounded-[8px] p-2" style={{ background: iconBg }}>
            <span style={{ color: iconColor }}>{icon}</span>
          </div>
          {badge}
        </div>
        <p className="text-[28px] font-semibold leading-none tracking-[-0.02em] text-[var(--foreground)]">{value}</p>
        <p className="mt-1.5 text-[13px] text-[var(--muted)]">{label}</p>
        {bar}
      </Card>
    </Link>
  );
}

function ThinBar({ children }: { children: ReactNode }) {
  return (
    <div className="mt-2 flex h-[3px] gap-[1px] overflow-hidden rounded-full bg-[var(--surface-secondary)]">
      {children}
    </div>
  );
}

/* ═══════════════════ MAIN PAGE ═══════════════════ */

export default function ProjectDashboardPage() {
  const params = useParams();
  const projectId = params.id as string;
  return <ProjectDashboard key={projectId} projectId={projectId} />;
}

function ProjectDashboard({ projectId }: { projectId: string }) {
  const router = useRouter();
  const { currentUser } = useAppData();
  const { project } = useProjectData();

  const { canCreate } = planRunAccess(project.callerRole);
  const [reviewRuns, setReviewRuns] = useState<TestRunListItem[] | null | undefined>();
  const cacheKey = `dashboard:${projectId}`;
  const cached = getPageCache<DashboardData>(cacheKey);

  const [summary, setSummary] = useState<ProjectDashboardSummary | null>(cached?.summary ?? null);
  const [unavailable, setUnavailable] = useState({ runs: false, activity: false });
  const [runs, setRuns] = useState<TestRunListItem[]>(cached?.runs ?? []);
  const [activities, setActivities] = useState<ActivityLogItem[]>(cached?.activities ?? []);
  // Only the true first visit to this project's dashboard has no cache to seed from — every
  // later visit renders the last-known data immediately while the effect below revalidates
  // it in the background, instead of blocking behind the spinner on every single click.
  const [loading, setLoading] = useState(!cached);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [retryGeneration, setRetryGeneration] = useState(0);

  useEffect(() => {
    // Reset for the new projectId — otherwise navigating from one project's dashboard straight
    // to another's (the whole project card is a single Link) reuses this same mounted page
    // instance, and stale project/summary from the previous project would render underneath —
    // or, if the previous project's request settles after this one starts, its state updates
    // would clobber state that belongs to the new project. `cancelled` guards against that race.
    // Wrapped in an async IIFE (rather than setState calls direct in the effect body) so the
    // cache-hit seeding below doesn't trip react-hooks/set-state-in-effect.
    let cancelled = false;
    const authority = getRequestAuthorityGeneration();
    (async () => {
      const key = `dashboard:${projectId}`;
      const existing = getPageCache<DashboardData>(key);
      if (existing) {
        setSummary(existing.summary);
        setRuns(existing.runs);
        setActivities(existing.activities);
        setLoading(false);
      } else {
        setLoading(true);
        setSummary(null);
      }
      if (!currentUser) {
        router.replace("/login");
        return;
      }
      try {
        // Only the summary gates the page. Recent runs and recent activity are side panels: when one
        // fails (the activity feed timing out was a 500 that bounced users off the project) the
        // dashboard still renders with that panel marked unavailable instead of redirecting away.
        const [summaryRes, cyclesRes, activityRes] = await Promise.allSettled([
          getProjectDashboardSummary(projectId),
          listCycles(projectId),
          listActivity(projectId, { limit: 10 }),
        ]);
        if (cancelled || !isRequestAuthorityCurrent(authority)) return;
        if (summaryRes.status === "rejected") throw summaryRes.reason;
        if (!validDashboardSummary(summaryRes.value)) throw new Error("Unusable project summary");
        const verifiedRuns = cyclesRes.status === "fulfilled" && validDashboardRuns(cyclesRes.value)
          ? cyclesRes.value : null;
        const verifiedActivity = activityRes.status === "fulfilled" && validDashboardActivity(activityRes.value)
          ? activityRes.value.list : null;
        const next: DashboardData = {
          summary: summaryRes.value,
          runs: verifiedRuns?.slice(0, 4) ?? [],
          activities: verifiedActivity ?? [],
        };
        // Do not resurrect an earlier complete cache after a later degraded read.
        if (verifiedRuns !== null && verifiedActivity !== null) setPageCache(key, next);
        else invalidatePageCache(key);
        setReviewRuns(verifiedRuns);
        setUnavailable({ runs: verifiedRuns === null, activity: verifiedActivity === null });
        setSummaryFailed(false);
        setSummary(next.summary);
        setRuns(next.runs);
        setActivities(next.activities);
      } catch (cause) {
        if (cancelled || !isRequestAuthorityCurrent(authority)) return;
        // Do not present cached counts or review actions as current after a failed summary read.
        invalidatePageCache(key);
        setSummary(null);
        setRuns([]);
        setReviewRuns(undefined);
        setActivities([]);
        // Keep the existing navigation away from invalid, denied or missing projects.
        if (cause instanceof ApiError && cause.status < 500 && ![408, 429].includes(cause.status)) {
          router.replace("/projects");
        } else {
          setSummaryFailed(true);
        }
      } finally {
        if (!cancelled && isRequestAuthorityCurrent(authority)) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, router, currentUser, retryGeneration]);

  if (summaryFailed && !loading) {
    const name = String(project.name ?? "");
    return (
      <StandardPageLayout header={<PageHeader title={name} breadcrumb={<Breadcrumbs items={[
        { label: "Projects", href: "/projects" }, { label: name || "Project" },
      ]} />} />}>
        <Card className="space-y-3 p-5">
          <div role="alert">
            <h2 className="text-base font-semibold">Project overview unavailable</h2>
            <p className="mt-1 text-sm text-[var(--muted)]">
              We couldn’t load the current project summary. Counts and suggested review are not available.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => {
              setLoading(true);
              setSummaryFailed(false);
              setRetryGeneration(generation => generation + 1);
            }}>Retry overview</Button>
            <Link className="text-sm underline" href={`/projects/${projectId}/roadmap`}>View roadmap</Link>
          </div>
        </Card>
      </StandardPageLayout>
    );
  }

  if (loading || !summary) {
    return <PageLoader variant="content" label="Loading project…" />;
  }

  const name = (project.name as string) ?? "";
  const description = (project.description as string) ?? "";

  const bySeverity = summary.openBugs.bySeverity;
  const openBugsTotal = summary.openBugs.total;
  const severityPct = (n: number) => (openBugsTotal > 0 ? (n / openBugsTotal) * 100 : 0);

  const SEVERITY_ROWS: { label: string; count: number; text: string; bg: string; bar: string }[] = [
    { label: "Critical", count: bySeverity.Critical, text: "var(--error-foreground)", bg: "var(--error-soft)", bar: "var(--error)" },
    { label: "High", count: bySeverity.High, text: "var(--warning-foreground)", bg: "var(--warning-soft)", bar: "var(--warning)" },
    { label: "Medium", count: bySeverity.Medium, text: "var(--muted)", bg: "var(--surface-secondary)", bar: "var(--muted-soft)" },
    { label: "Low", count: bySeverity.Low, text: "var(--success-foreground)", bg: "var(--success-soft)", bar: "var(--success)" },
  ];
  // Open bugs with no severity selected (V130). Shown in the bar and the breakdown so the rows
  // still add up to the total, but never as the stat card's badge — that names the worst severity.
  const noSeverity = summary.openBugs.noSeverity ?? 0;
  const BREAKDOWN_ROWS =
    noSeverity > 0
      ? [
          ...SEVERITY_ROWS,
          { label: "Not selected", count: noSeverity, text: "var(--muted-soft)", bg: "var(--surface-secondary)", bar: "var(--ink-200)" },
        ]
      : SEVERITY_ROWS;
  // The "Open bugs" stat card's badge used to only ever show Critical's count — so a project with,
  // say, 5 High bugs and 0 Critical showed no count badge at all, even though a non-zero count
  // existed. Falls through in severity order to the first non-zero row instead.
  const agentActivity = activities.filter(item => item.actorKind === "agent");
  const topSeverityRow = SEVERITY_ROWS.find((row) => row.count > 0);

  return (
    <StandardPageLayout
      header={
        <PageHeader
          title={name}
          subtitle={description || undefined}
          breadcrumb={
            <Breadcrumbs
              items={[
                { label: "Projects", href: "/projects" },
                { label: name || "Project" },
              ]}
            />
          }
          actions={canCreate && (
            <>
              <Link
                href={`/projects/${projectId}/cycles?create=1`}
                className="inline-flex h-9 items-center gap-2 rounded-[6px] border border-[var(--ink-200)] px-4 text-[13px] font-medium text-[var(--ink-600)] transition-colors hover:bg-[var(--ink-100)]"
              >
                <IconPlayerPlay size={15} stroke={1.75} />
                New run
              </Link>
              <Link
                href={`/projects/${projectId}/plans?create=1`}
                className="inline-flex h-9 items-center gap-2 rounded-[6px] bg-[var(--denim)] px-4 text-[13px] font-medium text-white shadow-sm transition-colors hover:bg-[var(--denim-400)]"
              >
                New test plan
              </Link>
            </>
          )}
        />
      }
    >
      <section aria-label="Continue testing" className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] text-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-[var(--border-subtle)] px-4 py-3">
          <h2 className="text-lg font-semibold tracking-tight">Continue testing</h2>
          <Link className="py-1 font-medium text-[var(--accent-light)] hover:underline" href={`/projects/${projectId}/roadmap`}>View roadmap</Link>
        </div>
        <div className="grid lg:grid-cols-2">
          <ReviewWork projectId={projectId} summary={summary} runs={reviewRuns ?? null} refreshing={reviewRuns === undefined} />
          <div className="min-w-0 border-t border-[var(--border-subtle)] p-4 lg:border-l lg:border-t-0">
            <h3 className="mb-2 flex items-center gap-2 font-semibold"><IconClipboardCheck aria-hidden size={17} />Saved plan</h3>
            <Milestones projectId={projectId} home />
          </div>
        </div>
      </section>
      {/* Primary stats */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
        <StatCard
          href={`/projects/${projectId}/testcases`}
          icon={<IconFileText size={18} stroke={1.75} />}
          iconBg="var(--brand-soft)"
          iconColor="var(--brand-primary)"
          badge={
            summary.testCases.addedThisWeek > 0 ? (
              <StatusChip tone="success">+{summary.testCases.addedThisWeek} this week</StatusChip>
            ) : undefined
          }
          value={summary.testCases.total}
          label="Test cases"
        />

        <StatCard
          href={`/projects/${projectId}/reports`}
          icon={<IconRosetteDiscountCheck size={18} stroke={1.75} />}
          iconBg="var(--success-soft)"
          iconColor="var(--success-foreground)"
          badge={
            summary.passRate.deltaThisWeek !== null ? (
              <StatusChip tone={summary.passRate.deltaThisWeek >= 0 ? "success" : "error"}>
                <span className="inline-flex items-center gap-1">
                  {summary.passRate.deltaThisWeek >= 0 ? (
                    <IconTrendingUp size={11} stroke={1.75} />
                  ) : (
                    <IconTrendingDown size={11} stroke={1.75} />
                  )}
                  {summary.passRate.deltaThisWeek >= 0 ? "+" : ""}
                  {summary.passRate.deltaThisWeek}% this week
                </span>
              </StatusChip>
            ) : undefined
          }
          value={
            summary.passRate.value !== null ? (
              <>
                {summary.passRate.value}
                <span className="text-[16px] font-medium text-[var(--muted)]">%</span>
              </>
            ) : (
              "—"
            )
          }
          label="Pass rate"
          bar={
            summary.passRate.value !== null ? (
              <ThinBar>
                <div className="h-full rounded-full" style={{ width: `${summary.passRate.value}%`, background: "var(--success)" }} />
              </ThinBar>
            ) : undefined
          }
        />

        {/*
          * A distinct metric from Pass rate above: this is how much of the project's execution
          * history has a result at all (Passed+Failed+Blocked+Skipped / total), while Pass rate is
          * how much of what was actually run came back green. Basecamp report: the two used to be
          * conflated on the Test Run and Test Plan pages, so they get their own tile here too.
          */}
        <StatCard
          href={`/projects/${projectId}/cycles`}
          icon={<IconGauge size={18} stroke={1.75} />}
          iconBg="var(--info-soft)"
          iconColor="var(--info-foreground)"
          value={
            <>
              {summary.executionProgress.value}
              <span className="text-[16px] font-medium text-[var(--muted)]">%</span>
            </>
          }
          label="Execution progress"
          bar={
            <ThinBar>
              <div className="h-full rounded-full" style={{ width: `${summary.executionProgress.value}%`, background: "var(--info)" }} />
            </ThinBar>
          }
        />

        <StatCard
          href={`/projects/${projectId}/bugs`}
          icon={<IconBug size={18} stroke={1.75} />}
          iconBg="var(--error-soft)"
          iconColor="var(--error-foreground)"
          badge={
            topSeverityRow ? (
              <StatusChip
                tone={
                  topSeverityRow.label === "Critical" ? "error" : topSeverityRow.label === "High" ? "warning" : "neutral"
                }
              >
                {topSeverityRow.count} {topSeverityRow.label.toLowerCase()}
              </StatusChip>
            ) : undefined
          }
          value={openBugsTotal}
          label="Open bugs"
          bar={
            openBugsTotal > 0 ? (
              <ThinBar>
                {BREAKDOWN_ROWS.filter((r) => r.count > 0).map((r) => (
                  <div
                    key={r.label}
                    className="h-full"
                    title={`${r.count} ${r.label}`}
                    style={{ width: `${severityPct(r.count)}%`, background: r.bar }}
                  />
                ))}
              </ThinBar>
            ) : undefined
          }
        />

        <StatCard
          href={`/projects/${projectId}/requirements`}
          icon={<IconCircleHalf2 size={18} stroke={1.75} />}
          iconBg="var(--info-soft)"
          iconColor="var(--info-foreground)"
          badge={
            summary.coverage.totalRequirements > 0 ? (
              <StatusChip tone="neutral">of {summary.coverage.totalRequirements} reqs</StatusChip>
            ) : undefined
          }
          value={
            summary.coverage.pct !== null ? (
              <>
                {summary.coverage.pct}
                <span className="text-[16px] font-medium text-[var(--muted)]">%</span>
              </>
            ) : (
              "—"
            )
          }
          label={summary.coverage.totalRequirements > 0 ? "Test coverage · requirements with cases" : "Test coverage — no requirements linked"}
          bar={
            summary.coverage.pct !== null ? (
              <ThinBar>
                <div className="h-full rounded-full" style={{ width: `${summary.coverage.pct}%`, background: "var(--info)" }} />
              </ThinBar>
            ) : undefined
          }
        />
      </div>

      {/* Secondary stats */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          href={`/projects/${projectId}/plans`}
          icon={<IconClipboardCheck size={18} stroke={1.75} />}
          iconBg="var(--brand-soft)"
          iconColor="var(--brand-primary)"
          value={summary.plans}
          label="Test plans"
        />

        <StatCard
          href={`/projects/${projectId}/testcases`}
          icon={<IconFolders size={18} stroke={1.75} />}
          iconBg="var(--success-soft)"
          iconColor="var(--success-foreground)"
          value={summary.suites}
          label="Suites"
        />

        <StatCard
          href={`/projects/${projectId}/cycles`}
          icon={<IconPlayerPlay size={18} stroke={1.75} />}
          iconBg="var(--warning-soft)"
          iconColor="var(--warning-foreground)"
          badge={summary.activeRuns > 0 ? <StatusChip tone="warning">running</StatusChip> : undefined}
          value={summary.activeRuns}
          label="Active runs"
        />
      </div>

      {/* Two-column: runs+bugs | activity */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_356px]">
        {/* Left column */}
        <div className="flex flex-col gap-4">
          {/* Recent runs panel */}
          <Card className="overflow-hidden p-0">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <IconPlayerPlay size={15} stroke={1.75} className="text-[var(--muted)]" />
                <span className="text-[14px] font-medium text-[var(--foreground)]">Recent test runs</span>
              </div>
              <Link href={`/projects/${projectId}/cycles`} className="text-[12px] font-medium text-[var(--accent-light)] hover:underline">
                View all
              </Link>
            </div>
            {unavailable.runs ? <div role="status" className="p-4 text-sm">Recent runs unavailable. <Link className="underline" href={`/projects/${projectId}/cycles`}>Check runs</Link></div> : runs.length === 0 ? (
              <div className="space-y-2 px-4 py-5 text-sm">
                <div className="font-medium">No test runs yet.</div>
                <div className="text-[var(--muted)]">
                  {summary.testCases.total ? "Review the cases you want to include in the first run." : "Start with a requirement and define the expected result for your first case."}
                </div>
                <Link className="inline-block font-medium text-[var(--accent-light)] hover:underline"
                  href={`/projects/${projectId}/${summary.testCases.total ? "testcases" : "requirements"}`}>
                  {summary.testCases.total ? "Browse test cases" : "Browse requirements"} →
                </Link>
              </div>
            ) : (
              runs.map((run) => {
                const executed = computeExecuted(run);
                const pending = Math.max(0, run.totalCases - executed);
                const outcomes = [
                  { label: "passed", count: run.passed, color: "var(--status-pass-dot)" },
                  { label: "failed", count: run.failed, color: "var(--status-fail-dot)" },
                  { label: "blocked", count: run.blocked, color: "var(--status-blocked-dot)" },
                  { label: "skipped", count: run.skipped, color: "var(--status-skipped-dot)" },
                  { label: "pending", count: pending, color: "var(--border)" },
                ];
                return (
                  <Link
                    key={run.id}
                    href={`/projects/${projectId}/cycles/${run.id}`}
                    className="block border-b border-[var(--border-subtle)] px-4 py-3.5 last:border-b-0 transition-colors hover:bg-[var(--surface-secondary)]/40"
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span title={run.name} className="min-w-0 truncate text-[13px] font-medium text-[var(--foreground)]">{run.name}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <StatusChip tone={runStatusTone(run.status)}>{run.status}</StatusChip>
                        <span className="font-mono text-[11px] text-[var(--muted-soft)]">{formatRelative(run.createdAt)}</span>
                      </div>
                    </div>
                    {run.totalCases > 0 && (
                      <div aria-hidden="true" className="flex h-2 gap-px overflow-hidden rounded-full">
                        {outcomes.map(({ label, count, color }) => count > 0 && (
                          <span key={label} style={{ flex: count, background: color }} />
                        ))}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
                      {outcomes.map(({ label, count, color }) => count > 0 && (
                        <span key={label} className="inline-flex items-center gap-1.5">
                          <span aria-hidden="true" className="size-2 rounded-full" style={{ background: color }} />
                          {count} {label}
                        </span>
                      ))}
                      <span className="ml-auto text-[var(--muted)]">{executed}/{run.totalCases} executed</span>
                    </div>
                  </Link>
                );
              })
            )}
          </Card>

          {/* Bug severity breakdown panel */}
          <Card className="p-4">
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <IconBug size={15} stroke={1.75} className="text-[var(--muted)]" />
                <span className="text-[14px] font-medium text-[var(--foreground)]">Bug severity breakdown</span>
              </div>
              <span className="text-[12px] text-[var(--muted)]">{openBugsTotal} open</span>
            </div>
            {openBugsTotal === 0 ? (
              <p className="text-[13px] text-[var(--muted-soft)]">No open bugs right now.</p>
            ) : (
              <div className="space-y-0.5">
                {BREAKDOWN_ROWS.map((row) => (
                  <Link key={row.label} prefetch={false}
                    href={`/projects/${projectId}/bugs?status=open&severity=${row.label === "Not selected" ? "unset" : row.label}`}
                    aria-label={`Review open and reopened bugs · ${row.label} (${row.count})`}
                    className="group flex min-h-10 items-center gap-3 rounded-lg px-2 hover:bg-[var(--surface-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-light)]">
                    <span
                      className="min-w-[92px] shrink-0 whitespace-nowrap rounded-[4px] px-2 py-0.5 text-center text-[11px] font-medium"
                      style={{ background: row.bg, color: row.text }}
                    >
                      {row.label}
                    </span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-secondary)]">
                      <div className="h-full rounded-full" style={{ width: `${severityPct(row.count)}%`, background: row.bar }} />
                    </div>
                    <span className="min-w-[18px] shrink-0 text-right text-[12px] font-semibold text-[var(--foreground)]">{row.count}</span>
                    <span aria-hidden="true" className="text-[var(--accent-light)] group-hover:underline">→</span>
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Right column: activity feed */}
        <Card className="flex max-h-[640px] flex-col overflow-hidden p-0">
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3.5">
            <div className="flex items-center gap-2">
              <IconActivity size={15} stroke={1.75} className="text-[var(--muted)]" />
              <span className="text-[14px] font-medium text-[var(--foreground)]">Recent activity</span>
            </div>
            <StatusChip tone="neutral">{unavailable.activity ? "—" : activities.length}</StatusChip>
          </div>
          <div className="flex-1 overflow-y-auto">
            {unavailable.activity ? <div role="status" className="p-4 text-sm">Recent activity unavailable. <Link className="underline" href={`/projects/${projectId}/activity`}>Check activity stream</Link></div> : activities.length === 0 ? (
              <div className="px-4 py-10 text-center text-[13px] text-[var(--muted-soft)]">No activity yet.</div>
            ) : (
              <>
                {agentActivity.length > 0 && (
                  <details className="border-b border-[var(--border-subtle)]">
                    <summary className="cursor-pointer px-4 py-3 text-sm font-medium">Agent activity ({agentActivity.length})</summary>
                    {agentActivity.map(item => <ActivityRow key={item.id} item={item} />)}
                  </details>
                )}
                {activities.filter(item => item.actorKind !== "agent").map(item => <ActivityRow key={item.id} item={item} />)}
              </>
            )}
          </div>
        </Card>
      </div>
    </StandardPageLayout>
  );
}
