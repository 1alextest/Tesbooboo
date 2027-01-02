"use client";

import { Card } from "@/components/ui";
import { IconTrendingDown, IconTrendingUp } from "@tabler/icons-react";
import type { CyclePassRatePoint } from "@/lib/api";

export function statusTone(
  s: string | null,
): "neutral" | "brand" | "ai" | "success" | "warning" | "error" | "info" | "blocked" | "skipped" | "retest" | "notRun" {
  if (!s) return "neutral";
  const map: Record<string, "success" | "error" | "warning" | "info" | "neutral" | "blocked" | "skipped" | "retest" | "notRun"> = {
    Passed: "success", Failed: "error", Skipped: "skipped", Blocked: "blocked", Retest: "retest",
    Untested: "notRun", Open: "error", Closed: "success", "In Progress": "info", Planning: "warning",
    Completed: "success", Draft: "neutral", Approved: "success", "In Review": "info", Deprecated: "neutral",
  };
  return map[s] ?? "neutral";
}

export function MetricCard({ label, value, sub, color }: { label: string; value: number | string; sub?: string; color?: string }) {
  return (
    <Card className="p-4 text-center">
      <p className="text-[20px] font-bold leading-none" style={{ color: color ?? "var(--foreground)" }}>{value}</p>
      <p className="mt-2 text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">{label}</p>
      {sub && <p className="mt-1 text-[11px] text-[var(--muted-soft)]">{sub}</p>}
    </Card>
  );
}

export function SectionCard({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-[13px] font-semibold text-[var(--foreground)]">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}

export function LoadingBlock({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center py-16">
      <p className="text-[13px] text-[var(--muted-soft)]">{label}</p>
    </div>
  );
}


// One presentation for both report windows. Preserve the service's delta; names and counts
// disambiguate the actual rated endpoints from their surrounding (potentially unrated) window.
export function PassRateChange({ series, delta }: { series: CyclePassRatePoint[]; delta: number }) {
  const rated = series.filter((p) => p.passRate !== null);
  const enough = rated.length >= 2;
  const magnitude = Math.abs(delta);
  return (
    <div className="mb-3 space-y-1 text-[12px] text-[var(--muted-soft)]">
      {enough && (
        <>
          <span
            className="inline-flex items-center gap-1 font-medium"
            style={{ color: delta > 0 ? "var(--status-pass-text)" : delta < 0 ? "var(--status-fail-text)" : "var(--muted)" }}
          >
            {delta > 0 && <IconTrendingUp size={14} stroke={1.75} aria-hidden />}
            {delta < 0 && <IconTrendingDown size={14} stroke={1.75} aria-hidden />}
            <span>{delta === 0 ? "Unchanged" : `${delta < 0 ? "−" : "+"}${magnitude} percentage point${magnitude === 1 ? "" : "s"}`}</span>
          </span>
          <p className="break-words">{rated[0].name} ({rated[0].passRate}%) to {rated[rated.length - 1].name} ({rated[rated.length - 1].passRate}%)</p>
        </>
      )}
      {series.length > 0 && <p>{rated.length} of {series.length} recent runs had a pass rate.</p>}
      {!enough && <p>At least two runs with a pass rate are needed to compare.</p>}
    </div>
  );
}
