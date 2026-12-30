import { IconArrowRight, IconListCheck } from "@tabler/icons-react";
import Link from "next/link";
import type { ProjectDashboardSummary, TestRunListItem } from "@/lib/api";

interface Review {
  href: string;
  action: string;
  reason: string;
}

type Inputs = {
  summary: ProjectDashboardSummary;
  runs: TestRunListItem[] | null;
};

function runReview(run: TestRunListItem): Review | null {
  if (run.totalCases === 0 || run.status !== "In Progress" || run.closedAt || run.closeStatus) return null;
  const status = run.failed > 0 ? "Failed" : run.blocked > 0 ? "Blocked" : run.untested > 0 ? "Pending" : null;
  if (!status) return null;
  return {
    href: `cycles/${encodeURIComponent(run.id)}?result=${status}`,
    action: `${status === "Pending" ? "Continue" : "Review"} ${run.name}`,
    reason: `${run.failed} failed · ${run.blocked} blocked · ${run.untested} pending`,
  };
}

// Only add human-readable context where the visible run summaries would otherwise match.
function distinguishRunReviews(choices: { run: TestRunListItem; review: Review }[]) {
  const groups = new Map<string, typeof choices>();
  for (const choice of choices) {
    const key = JSON.stringify([choice.review.action.replace(/\s+/g, " ").trim(), choice.review.reason]);
    const group = groups.get(key) ?? [];
    group.push(choice);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const byContext = new Map<string, typeof choices>();
    for (const choice of group) {
      const { environment, buildVersion, releaseName } = choice.run;
      const context = [
        ["Environment", environment], ["Build", buildVersion], ["Release", releaseName],
      ].flatMap(([label, value]) => typeof value === "string" && value.trim()
        ? [`${label}: ${value.replace(/\s+/g, " ").trim()}`]
        : []).join(" · ");
      const matching = byContext.get(context) ?? [];
      matching.push(choice);
      byContext.set(context, matching);
    }
    for (const [context, matching] of byContext) {
      const stableMatching = [...matching].sort((a, b) => a.run.id < b.run.id ? -1 : a.run.id > b.run.id ? 1 : 0);
      stableMatching.forEach(({ review }, index) => {
        // Prefix the neutral ordinal before metadata, so even user-entered delimiter text
        // cannot masquerade as an ordinal. It is a choice label, not a claimed business identity.
        const parts = matching.length > 1 ? [`Matching summary ${index + 1} of ${matching.length}`] : [];
        if (context) parts.push(context);
        if (parts.length) review.reason += ` · ${parts.join(" · ")}`;
      });
    }
  }
}

// The link's accessible name flattens both visible text blocks. A saved run title
// can contain another run's result or metadata text, so even distinct groups can
// produce the same final name. Label only those remaining collisions, preserving
// every pre-existing distinct name.
function distinguishReviewNames(reviews: Review[]) {
  const name = (review: Review) => `${review.action} ${review.reason}`
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC").replace(/\s+/g, " ").trim();
  const groups = new Map<string, Review[]>();
  for (const review of reviews) {
    const key = name(review);
    const group = groups.get(key) ?? [];
    group.push(review);
    groups.set(key, group);
  }
  const used = new Set(groups.keys());
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let ordinal = 0;
    const stableGroup = [...group].sort((a, b) => a.href < b.href ? -1 : a.href > b.href ? 1 : 0);
    for (const review of stableGroup) {
      const reason = review.reason;
      // Check every reserved name so user-entered text imitating a choice label
      // cannot cause a second collision. These are labels, not run identities.
      do {
        review.reason = `${reason} · Review choice ${++ordinal}`;
      } while (used.has(name(review)));
      used.add(name(review));
    }
  }
}

// Preserve the runs list order within each group. Never use last activity as proof of assignment.
function reviewQueue({ summary, runs }: Inputs): Review[] {
  const urgent: Review[] = [];
  const pending: Review[] = [];
  const choices = (runs ?? []).flatMap(run => {
    const review = runReview(run);
    return review ? [{ run, review }] : [];
  });
  distinguishRunReviews(choices);
  for (const { run, review } of choices) {
    (run.failed || run.blocked ? urgent : pending).push(review);
  }
  const { total, bySeverity } = summary.openBugs;
  if (total > 0) {
    const bugs = {
      href: "bugs?status=open",
      action: `Review open and reopened bugs (${total})`,
      reason: `${bySeverity.Critical} critical · ${bySeverity.High} high · ${total - bySeverity.Critical - bySeverity.High} other`,
    };
    if (bySeverity.Critical || bySeverity.High) urgent.unshift(bugs);
    else urgent.push(bugs);
  }
  const { totalRequirements, pct } = summary.coverage;
  if (totalRequirements > 0 && pct !== null && pct < 100) {
    urgent.push({
      href: "requirements?coverage=uncovered",
      action: "Review requirements without cases",
      reason: `${pct}% of ${totalRequirements} requirements have linked cases`,
    });
  }
  const reviews = urgent.concat(pending);
  distinguishReviewNames(reviews);
  return reviews;
}

export function ReviewWork({ projectId, summary, runs, refreshing }: Inputs & { projectId: string; refreshing: boolean }) {
  const base = `/projects/${projectId}`;
  const [first, ...others] = refreshing ? [] : reviewQueue({ summary, runs });
  const item = ({ href, action, reason }: Review) => (
    <Link key={href} href={`${base}/${href}`} prefetch={false}
      className={`flex items-center justify-between gap-3 rounded-lg border p-3 [overflow-wrap:anywhere] transition-colors hover:border-[var(--accent-light)] focus-visible:outline-2 ${href === first?.href ? "border-[var(--accent-light)] bg-[var(--brand-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}>
      <span className="min-w-0">
        <span className="block text-base font-semibold">{action}</span>
        <span className="mt-1 block text-[13px] text-[var(--muted)]">{reason}</span>
      </span>
      <IconArrowRight aria-hidden className="shrink-0 text-[var(--accent-light)]" size={20} />
    </Link>
  );
  return <nav aria-label="QA actions" className="flex min-w-0 flex-col gap-2 p-4">
    <h3 className="flex items-center gap-2 font-semibold"><IconListCheck aria-hidden size={17} />Suggested review</h3>
    {refreshing ? <span role="status">Checking current work…</span> : <>
      {runs === null && <span role="status">Run results unavailable. <Link className="underline" href={`${base}/cycles`}>Check runs</Link></span>}
      {first ? item(first) : runs !== null && <Link className="underline" href={`${base}/${summary.testCases.total ? "testcases" : "requirements"}`}>
        {summary.testCases.total ? "Check cases before a run" : "Review requirements"}
      </Link>}
      {others.length > 0 && <details>
        <summary className="cursor-pointer py-1 font-medium">More to review ({others.length})</summary>
        <div className="mt-2 max-h-72 space-y-2 overflow-y-auto">{others.map(item)}</div>
      </details>}
    </>}
    <details className="text-[13px]">
      <summary className="cursor-pointer py-1 font-medium">Investigation and agent tools</summary>
      <div className="flex flex-wrap gap-x-4 gap-y-2 py-2 underline underline-offset-4">
        <Link href={`${base}/agents/zyra/changes`}>Investigate change impact</Link>
        <Link href={`${base}/agents/tasks`}>Review agent tasks</Link>
      </div>
    </details>
    <details className="text-xs text-[var(--muted)]">
      <summary className="cursor-pointer py-1">Why this order?</summary>
      <p>Critical and high severity bugs come first, followed by failed or blocked runs, other open bugs, missing case links and pending tests. Within a run, review failures before blockers. Pending includes retests. Confirm scope and evidence before a release decision.</p>
    </details>
  </nav>;
}
