"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useParams } from "@/lib/routeParams";

type Milestone = { nextAction: string; label: string; title: string; documentId: string; versionId: string; versionNumber: number };

export default function RoadmapPage() {
  const { id } = useParams<{ id: string }>();
  return <Roadmap key={id} projectId={id} />;
}

function Roadmap({ projectId }: { projectId: string }) {
  const [items, setItems] = useState<Milestone[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const kb = `/projects/${projectId}/knowledge-base`;
  useEffect(() => {
    const controller = new AbortController();
    api<{ projectId: string; milestones: Milestone[] }>(`/api/projects/${projectId}/roadmap`, { signal: controller.signal })
      .then(result => {
        if (result.projectId !== projectId) throw new Error("Unexpected project");
        if (!controller.signal.aborted) setItems(result.milestones);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, attempt]);

  return <main className="mx-auto max-w-4xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Roadmap</h1>
    <p>Choose a milestone to open its saved plan and check the evidence for each acceptance criterion.</p>
    {failed ? <div role="alert">Couldn’t load milestones. <button className="underline" onClick={() => {
      setFailed(false); setAttempt(n => n + 1);
    }}>Retry</button></div> : items === null ? <p role="status">Loading milestones…</p> :
      items.length === 0 ? <p>No milestones yet. Submit an Implementation Plan in the Knowledge Base.
        A project owner or manager can add its saved revision here.</p> :
      <ul className="space-y-3">{items.map(item => <li key={item.documentId}>
        <Link href={`${kb}/documents/${item.documentId}/versions/${item.versionId}`}
          className="block break-words rounded-lg border border-[var(--border)] p-4 hover:border-[var(--accent-light)]">
          <strong className="block text-lg">{item.label}</strong>
          <span>{item.title} · Version {item.versionNumber}</span>
          {item.nextAction && <span className="mt-3 block text-sm">
            <strong className="block">Next project action</strong>{item.nextAction}
          </span>}
          <span className="mt-2 block text-sm underline">{item.nextAction ? "View action details" : "Open plan"} →</span>
        </Link>
      </li>)}</ul>}
    <Link href={kb} className="inline-block underline">Open Knowledge Base</Link>
  </main>;
}
