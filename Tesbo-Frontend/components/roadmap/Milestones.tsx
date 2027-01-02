"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useAppData } from "@/components/app/AppDataProvider";
import { api, getRequestAuthorityGeneration, isRequestAuthorityCurrent, subscribeRequestAuthority } from "@/lib/api";


type Milestone = { nextAction: string; label: string; title: string; documentId: string; versionId: string; versionNumber: number };

// The list endpoint returns one current pinned version per document. Both IDs are
// UUID database keys and each revision belongs to exactly one document; an
// incomplete or contradictory response cannot establish a reliable choice.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function validateMilestones(result: unknown, projectId: string): Milestone[] {
  if (!isObject(result) || result.projectId !== projectId || !Array.isArray(result.milestones))
    throw new Error("Unexpected milestone collection");

  const documents = new Set<string>();
  const versions = new Set<string>();
  return result.milestones.map((item: unknown) => {
    if (!isObject(item) || typeof item.documentId !== "string" || !uuid.test(item.documentId) ||
        typeof item.versionId !== "string" || !uuid.test(item.versionId) ||
        typeof item.versionNumber !== "number" || !Number.isSafeInteger(item.versionNumber) || item.versionNumber < 1 ||
        typeof item.label !== "string" || !item.label.trim() ||
        typeof item.title !== "string" || typeof item.nextAction !== "string")
      throw new Error("Unexpected milestone");
    const document = item.documentId.toLowerCase();
    const version = item.versionId.toLowerCase();
    if (documents.has(document) || versions.has(version)) throw new Error("Ambiguous milestone");
    documents.add(document);
    versions.add(version);
    return { documentId: item.documentId, versionId: item.versionId, versionNumber: item.versionNumber,
      label: item.label, title: item.title, nextAction: item.nextAction };
  });
}

export function Milestones({ projectId, home = false }: { projectId: string; home?: boolean }) {
  const { currentUser, workspace } = useAppData();
  const authority = useSyncExternalStore(subscribeRequestAuthority, getRequestAuthorityGeneration, getRequestAuthorityGeneration);
  if (!currentUser?.userId || !isRequestAuthorityCurrent(authority))
    return <p role="status">Checking your current access…</p>;
  // Like saved revision details, retire rendered links even when a session change fails without navigation.
  return <MilestoneList key={JSON.stringify([projectId, currentUser.userId, workspace?.id, authority])}
    projectId={projectId} home={home} authority={authority} />;
}

function MilestoneList({ projectId, home, authority }: { projectId: string; home: boolean; authority: number }) {
  const [items, setItems] = useState<Milestone[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const kb = `/projects/${projectId}/knowledge-base`;
  useEffect(() => {
    if (!isRequestAuthorityCurrent(authority)) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && isRequestAuthorityCurrent(authority);
    api<unknown>(`/api/projects/${projectId}/roadmap`, { signal: controller.signal })
      .then(result => {
        if (!isCurrent()) return;
        const milestones = validateMilestones(result, projectId);
        if (isCurrent()) setItems(milestones);
      }).catch(() => { if (isCurrent()) setFailed(true); });
    return () => controller.abort();
  }, [projectId, authority, attempt]);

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
  // Compare visually equivalent choices without changing saved or displayed text.
  const comparisonKey = (value: string) => normalize(value.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFC"));
  const countNames = (names: string[]) => {
    const counts = new Map<string, number>();
    for (const name of names) {
      const key = comparisonKey(name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const baseNames = items.map(item =>
    normalize(`${item.nextAction ? "View action details" : "Open plan"} · ${item.label} · Version ${item.versionNumber}`));
  const baseCounts = countNames(baseNames);
  const names = items.map((item, index) => {
    const base = baseNames[index];
    if (baseCounts.get(comparisonKey(base)) === 1) return base;
    return [base, normalize(item.title) !== normalize(item.label) ? `Title: ${normalize(item.title)}` : "",
      normalize(item.nextAction) ? `Next project action: ${normalize(item.nextAction)}` : ""]
      .filter(Boolean).join(" · ");
  });
  const nameCounts = countNames(names);
  // A flattened name can collide even when the saved fields differ, including
  // when an author uses our literal separator or field-label words. Matching
  // summary must refer to the actual fields, never merely matching speech text.
  const summariesByName = new Map<string, Set<string>>();
  for (const [index, item] of items.entries()) {
    const summary = JSON.stringify([item.label, item.title, item.versionNumber, item.nextAction]);
    const key = comparisonKey(names[index]);
    const summaries = summariesByName.get(key) ?? new Set<string>();
    summaries.add(summary);
    summariesByName.set(key, summaries);
  }
  // A saved title or action may itself contain the generated choice wording.
  // Reserve every raw accessible name (including the short form) and each final choice.
  const reservedNames = new Set([...baseNames, ...names].map(comparisonKey));
  const seen = new Map<string, number>();
  return <ul className="space-y-3">{items.map((item, index) => {
    const name = names[index];
    const key = comparisonKey(name);
    const count = nameCounts.get(key) ?? 1;
    const position = (seen.get(key) ?? 0) + 1;
    seen.set(key, position);
    // Matching wording is reserved for equal saved fields; otherwise a neutral
    // choice marker distinguishes links. List order denotes neither priority nor identity.
    const choiceLabel = summariesByName.get(key)?.size === 1 ? "Matching summary" : "Choice";
    const choice = count > 1 ? `${choiceLabel} ${position} of ${count}` : "";
    let accessibleName = name;
    if (choice) {
      const suffixName = `${name} · ${choice}`;
      // The fallback's generated prefix cannot be a raw name (all start with an
      // action), and (choice, name) uniquely identifies this position in its group.
      accessibleName = reservedNames.has(comparisonKey(suffixName)) ? `${choice} · ${name}` : suffixName;
      reservedNames.add(comparisonKey(accessibleName));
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
