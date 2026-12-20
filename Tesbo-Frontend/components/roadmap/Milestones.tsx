"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, getRequestAuthorityGeneration, isRequestAuthorityCurrent } from "@/lib/api";


type Milestone = { nextAction: string; label: string; title: string; documentId: string; versionId: string; versionNumber: number };

export function Milestones({ projectId, home = false }: { projectId: string; home?: boolean }) {
  return <MilestoneList key={projectId} projectId={projectId} home={home} />;
}

function MilestoneList({ projectId, home }: { projectId: string; home: boolean }) {
  const [items, setItems] = useState<Milestone[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const kb = `/projects/${projectId}/knowledge-base`;
  useEffect(() => {
    const generation = getRequestAuthorityGeneration();
    const controller = new AbortController();
    api<{ projectId: string; milestones: Milestone[] }>(`/api/projects/${projectId}/roadmap`, { signal: controller.signal })
      .then(result => {
        if (!isRequestAuthorityCurrent(generation) || result.projectId !== projectId) throw new Error("Unexpected project");
        if (!controller.signal.aborted) setItems(result.milestones);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, attempt]);

  if (failed) return <div role="alert">Couldn’t load milestones. <button className="underline" onClick={() => {
    setFailed(false);
    setAttempt(n => n + 1);
  }}>Retry</button></div>;
  if (items === null) return <p role="status">Loading milestones…</p>;
  if (!items.length) return <p>No milestones yet. Submit an Implementation Plan in the Knowledge Base.
    A project owner or manager can add its saved revision here.</p>;

  // A project can have several independent plans. Never imply that API order is priority.
  const single = items.length === 1;
  if (home && !single) return <p>{items.length} milestones · Choose a saved plan to review its next action and evidence.</p>;

  // The same label and revision number can belong to unrelated plans.
  // Use only human-visible summary text to distinguish their accessible names.
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const countNames = (names: string[]) => {
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return counts;
  };
  const baseNames = items.map(item =>
    normalize(`${item.nextAction ? "View action details" : "Open plan"} · ${item.label} · Version ${item.versionNumber}`));
  const baseCounts = countNames(baseNames);
  const names = items.map((item, index) => {
    const base = baseNames[index];
    if (baseCounts.get(base) === 1) return base;
    return [base, normalize(item.title) !== normalize(item.label) ? normalize(item.title) : "", normalize(item.nextAction)]
      .filter(Boolean).join(" · ");
  });
  const nameCounts = countNames(names);
  // A saved title or action may itself contain the generated choice wording.
  // Reserve every raw accessible name (including the short form) and each final choice.
  const reservedNames = new Set([...baseNames, ...names]);
  const seen = new Map<string, number>();
  return <ul className="space-y-3">{items.map((item, index) => {
    const name = names[index];
    const count = nameCounts.get(name) ?? 1;
    const position = (seen.get(name) ?? 0) + 1;
    seen.set(name, position);
    // Only when all shown summary fields match, label the otherwise indistinguishable
    // choices in list order. This denotes neither priority nor duplicate document identity.
    const choice = count > 1 ? `Matching summary ${position} of ${count}` : "";
    let accessibleName = name;
    if (choice) {
      const suffixName = `${name} · ${choice}`;
      // The fallback's generated prefix cannot be a raw name (all start with an
      // action), and (choice, name) uniquely identifies this position in its group.
      accessibleName = reservedNames.has(suffixName) ? `${choice} · ${name}` : suffixName;
      reservedNames.add(accessibleName);
    }
    return <li key={item.documentId}>
      <Link aria-label={accessibleName} href={`${kb}/documents/${item.documentId}/versions/${item.versionId}`}
        className="group block rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4 [overflow-wrap:anywhere] hover:border-[var(--accent-light)] focus-visible:outline-2">
        <div className="flex flex-wrap items-baseline justify-between gap-1">
          <strong className="text-base">{item.label}</strong>
          <span className="text-xs text-[var(--muted)]">{item.title !== item.label && `${item.title} · `}Version {item.versionNumber}</span>
        </div>
        {item.nextAction && <div className="mt-3 text-sm">
          <strong className="block">Next project action</strong>
          <span className="whitespace-pre-wrap">{item.nextAction}</span>
        </div>}
        {choice && <span className="mt-2 block text-xs text-[var(--muted)]">{choice}</span>}
        {home && item.nextAction && <span className="mt-2 block text-xs text-[var(--muted)]">Saved with the plan. Check later activity before acting.</span>}
        <span className="mt-2 block text-sm font-medium underline underline-offset-4">{item.nextAction ? "View action details" : "Open plan"} →</span>
      </Link>
    </li>;
  })}</ul>;
}
