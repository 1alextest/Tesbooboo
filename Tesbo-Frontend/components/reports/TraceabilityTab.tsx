"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { IconSearch } from "@tabler/icons-react";
import { StatusChip, PriorityBadge, type Priority } from "@/components/ui";
import type { RequirementMatrixRow } from "@/lib/api";
import { formatDate } from "@/lib/date";
import { statusTone, LoadingBlock } from "./shared";

const MATRIX_COLUMNS = [
  { key: "tcId", label: "Test Case ID", defaultWidth: 110, minWidth: 80 },
  { key: "title", label: "Title", defaultWidth: 260, minWidth: 140 },
  // Wide enough for a chip, not just "P2": rows can carry "Medium" and the table is fixed-layout, so a
  // chip wider than its column spills into the neighbouring cell instead of growing it.
  { key: "priority", label: "Priority", defaultWidth: 110, minWidth: 90 },
  { key: "tcStatus", label: "Status", defaultWidth: 120, minWidth: 100 },
  { key: "suite", label: "Suite", defaultWidth: 120, minWidth: 70 },
  { key: "run", label: "Run", defaultWidth: 150, minWidth: 90 },
  { key: "runStatus", label: "Result", defaultWidth: 90, minWidth: 70 },
  { key: "executedAt", label: "Executed", defaultWidth: 100, minWidth: 80 },
  { key: "bug", label: "Bug", defaultWidth: 170, minWidth: 80 },
] as const;

function useResizableColumns(columns: readonly { key: string; defaultWidth: number; minWidth: number }[]) {
  const [widths, setWidths] = useState<Record<string, number>>(() => {
    const w: Record<string, number> = {};
    columns.forEach((c) => { w[c.key] = c.defaultWidth; });
    return w;
  });
  const onMouseDown = useCallback(
    (key: string, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const minW = columns.find((c) => c.key === key)?.minWidth ?? 50;
      const startX = e.clientX;
      const startW = widths[key];
      const onMouseMove = (ev: MouseEvent) => {
        const diff = ev.clientX - startX;
        setWidths((prev) => ({ ...prev, [key]: Math.max(minW, startW + diff) }));
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [widths, columns]
  );
  return { widths, onMouseDown };
}

// Use the existing human-first recognition pattern: compare visible names,
// preserve exact target identities internally, and label only collisions.
function traceabilityLabels(rows: RequirementMatrixRow[]) {
  const visibleName = (label: string) => label.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC").replace(/\s+/g, " ").trim();
  type Target = { key: string; label: string; context: string };
  const targets = new Map<string, Target>();
  const add = (kind: "Run" | "Bug", id: string, title: string | null, status: string | null) => {
    const key = `${kind}:${id}`;
    if (targets.has(key)) return;
    targets.set(key, {
      key,
      label: title && visibleName(title) ? title : `Open ${kind.toLowerCase()}`,
      context: `${kind}${status && visibleName(status) ? `: ${status}` : ""}`,
    });
  };
  for (const row of rows) {
    if (row.runId) add("Run", row.runId, row.runName, row.runStatus);
    if (row.bugId && row.bugTitle && row.bugUrl) add("Bug", row.bugId, row.bugTitle, row.bugStatus);
  }
  const groupByName = () => {
    const groups = new Map<string, Target[]>();
    for (const target of targets.values()) {
      const name = visibleName(target.label);
      const group = groups.get(name) ?? [];
      group.push(target);
      groups.set(name, group);
    }
    return groups;
  };
  // A repeated reference to one target is not a new choice. Use genuine
  // entity context first, not per-execution timestamps or raw identifiers.
  for (const group of groupByName().values()) {
    if (group.length > 1) for (const target of group) target.label += ` · ${target.context}`;
  }
  const groups = groupByName();
  const used = new Set(groups.keys());
  let hasChoices = false;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    hasChoices = true;
    let ordinal = 0;
    for (const target of [...group].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
      const base = target.label;
      do {
        target.label = `${base} · Page choice ${++ordinal}`;
      } while (used.has(visibleName(target.label)));
      used.add(visibleName(target.label));
    }
  }
  return { labels: new Map([...targets].map(([key, target]) => [key, target.label])), hasChoices };
}

export function TraceabilityTab({
  projectId,
  rows,
  loading,
  error,
  onRetry,
  search,
  onSearchChange,
  total,
  offset,
  pageSize,
  onOffsetChange,
}: {
  projectId: string;
  rows: RequirementMatrixRow[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  search: string;
  onSearchChange: (v: string) => void;
  /** Test cases matching the search across all pages; `rows` holds only the current page's. */
  total: number;
  offset: number;
  pageSize: number;
  onOffsetChange: (v: number) => void;
}) {
  const { widths, onMouseDown } = useResizableColumns(MATRIX_COLUMNS);

  // Search is applied by the server (so it covers every page), so the rows arrive already filtered.
  const filteredRows = rows;
  const { labels, hasChoices } = useMemo(() => traceabilityLabels(filteredRows), [filteredRows]);

  const groupedRows = useMemo(() => {
    const groups: { testcaseId: string; externalId: string; testcaseTitle: string; priority: string; testcaseStatus: string; suiteName: string | null; runs: RequirementMatrixRow[] }[] = [];
    const map = new Map<string, (typeof groups)[number]>();
    for (const row of filteredRows) {
      let group = map.get(row.testcaseId);
      if (!group) {
        group = { testcaseId: row.testcaseId, externalId: row.externalId, testcaseTitle: row.testcaseTitle, priority: row.priority, testcaseStatus: row.testcaseStatus, suiteName: row.suiteName, runs: [] };
        map.set(row.testcaseId, group);
        groups.push(group);
      }
      group.runs.push(row);
    }
    return groups;
  }, [filteredRows]);

  return (
    <div className="fade-in">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="mb-0.5 text-[15px] font-semibold text-[var(--foreground)]">Traceability Matrix</div>
          <p className="text-[12px] text-[var(--muted)]">Test cases, runs and linked bugs. Requirement links are not shown in this matrix.</p>
          {!loading && !error && hasChoices && <p className="mt-1 text-[12px] text-[var(--muted)]">Page choices distinguish matching entries on this page, not permanent record identifiers.</p>}
          <Link href={`/projects/${encodeURIComponent(projectId)}/requirements`} className="text-[12px] text-[var(--accent-light)] underline underline-offset-2">View requirements</Link>
        </div>
        <label className="flex h-[30px] w-64 items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--muted-soft)] focus-within:border-[var(--brand-primary)]">
          <IconSearch size={13} stroke={1.75} className="shrink-0" />
          <input
            type="text"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label="Search traceability by case, run or bug"
            placeholder="Search by ID, title, run, bug…"
            className="min-w-0 flex-1 bg-transparent text-[var(--foreground)] outline-none focus-visible:outline-none placeholder:text-[var(--muted-soft)]"
          />
        </label>
      </div>

      {loading ? (
        <LoadingBlock label="Loading matrix…" />
      ) : error ? (
        <div role="alert" className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 text-[13px] text-[var(--foreground)]">
          <p>Could not load traceability. The current matches are unavailable.</p>
          <button type="button" onClick={onRetry} className="mt-3 rounded-[6px] border border-[var(--border)] px-3 py-1.5 font-medium hover:bg-[var(--surface-secondary)]">Retry</button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]">
          <div className="overflow-x-auto">
            <table className="border-collapse" style={{ minWidth: "100%", tableLayout: "fixed", width: Object.values(widths).reduce((a, b) => a + b, 0) }}>
              <colgroup>
                {MATRIX_COLUMNS.map((col) => <col key={col.key} style={{ width: widths[col.key] }} />)}
              </colgroup>
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[10px] uppercase tracking-wider text-[var(--muted-soft)]">
                  {MATRIX_COLUMNS.map((col) => (
                    <th key={col.key} className="relative select-none px-3 py-2.5 font-medium" style={{ width: widths[col.key] }}>
                      <span>{col.label}</span>
                      <span
                        onMouseDown={(e) => onMouseDown(col.key, e)}
                        className="absolute right-0 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-[var(--brand-soft)]"
                        style={{ touchAction: "none" }}
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groupedRows.length === 0 ? (
                  <tr><td colSpan={9} className="px-3 py-8 text-center text-[13px] text-[var(--muted-soft)]">{search.trim() ? "No matching cases found." : "No test cases yet."}</td></tr>
                ) : (
                  groupedRows.map((group) => {
                    const rowCount = group.runs.length;
                    return group.runs.map((row, ri) => (
                      <tr key={`${row.testcaseId}-${row.runId}-${row.bugId}-${ri}`} className={`hover:bg-[var(--surface-secondary)] ${ri < rowCount - 1 ? "" : "border-b border-[var(--border)]"}`}>
                        {ri === 0 && (
                          <>
                            <td rowSpan={rowCount} className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 align-top font-mono text-[11px] text-[var(--muted)]">
                              <Link className="break-words text-[var(--accent-light)] underline underline-offset-2" prefetch={false} href={`/projects/${encodeURIComponent(projectId)}/testcases?testcaseId=${encodeURIComponent(group.testcaseId)}`} aria-label={`Open current test case ${group.externalId || group.testcaseTitle}`}>{group.externalId || "Open case"}</Link>
                            </td>
                            <td rowSpan={rowCount} className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 align-top text-[13px] text-[var(--foreground)]">
                              <span className="whitespace-normal break-words">{group.testcaseTitle}</span>
                            </td>
                            <td rowSpan={rowCount} className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 align-top">
                              {group.priority ? <PriorityBadge priority={group.priority as Priority} /> : <span className="text-[var(--muted-soft)]">—</span>}
                            </td>
                            <td rowSpan={rowCount} className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 align-top">
                              <StatusChip tone={statusTone(group.testcaseStatus)}>{group.testcaseStatus || "—"}</StatusChip>
                            </td>
                            <td rowSpan={rowCount} className="border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 align-top text-[12px] text-[var(--muted)]">
                              <span className="whitespace-normal break-words">{group.suiteName || "—"}</span>
                            </td>
                          </>
                        )}
                        <td className={`px-3 py-2 text-[13px] text-[var(--muted)] ${ri > 0 ? "border-t border-dashed border-[var(--border-subtle)]" : ""}`}>
                          {row.runId ? (
                            <Link className="whitespace-normal break-words text-[var(--accent-light)] underline underline-offset-2" prefetch={false} href={`/projects/${encodeURIComponent(projectId)}/cycles/${encodeURIComponent(row.runId)}`}>{labels.get(`Run:${row.runId}`) ?? (row.runName || "Open run")}</Link>
                          ) : <span className="whitespace-normal break-words">{row.runName || "—"}</span>}
                        </td>
                        <td className={`px-3 py-2 ${ri > 0 ? "border-t border-dashed border-[var(--border-subtle)]" : ""}`}>
                          <StatusChip tone={statusTone(row.executionStatus)}>{row.executionStatus || "—"}</StatusChip>
                        </td>
                        <td className={`whitespace-nowrap px-3 py-2 text-[11px] text-[var(--muted-soft)] ${ri > 0 ? "border-t border-dashed border-[var(--border-subtle)]" : ""}`}>
                          {row.executedAt ? formatDate(row.executedAt) : "—"}
                        </td>
                        <td className={`px-3 py-2 text-[13px] ${ri > 0 ? "border-t border-dashed border-[var(--border-subtle)]" : ""}`}>
                          {row.bugTitle ? (
                            row.bugUrl ? (
                              <a href={row.bugUrl} target="_blank" rel="noreferrer" className="break-words text-[12px] text-[var(--accent-light)] hover:underline">{labels.get(`Bug:${row.bugId}`) ?? row.bugTitle}</a>
                            ) : (
                              <span className="break-words text-[12px] text-[var(--muted)]">{row.bugTitle}</span>
                            )
                          ) : (
                            <span className="text-[12px] text-[var(--muted-soft)]">—</span>
                          )}
                        </td>
                      </tr>
                    ));
                  })
                )}
              </tbody>
            </table>
          </div>
          {groupedRows.length > 0 && (
            <div className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-2.5 text-[11px] text-[var(--muted-soft)]">
              <span>
                Test cases {offset + 1}–{offset + groupedRows.length} of {total} ({filteredRows.length} row{filteredRows.length !== 1 ? "s" : ""} on this page)
              </span>
              <span className="flex gap-2">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => onOffsetChange(Math.max(0, offset - pageSize))}
                  className="rounded-[6px] border border-[var(--border)] px-2.5 py-1 disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={offset + pageSize >= total}
                  onClick={() => onOffsetChange(offset + pageSize)}
                  className="rounded-[6px] border border-[var(--border)] px-2.5 py-1 disabled:opacity-40"
                >
                  Next
                </button>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
