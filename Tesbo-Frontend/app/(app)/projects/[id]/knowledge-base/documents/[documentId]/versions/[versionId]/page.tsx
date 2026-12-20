"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { VersionContent, versionFields, type VersionField } from "@/components/knowledge-base/GovernedVersionContent";
import { PlanReferences } from "@/components/roadmap/PlanReferences";
import { ApiError, getKnowledgeDocumentVersion, type KnowledgeDocumentVersionDetail } from "@/lib/api";
import { formatDateTime } from "@/lib/date";
import { useParams } from "@/lib/routeParams";

type Selection = { id: string; documentId: string; versionId: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function DocumentVersionPage() {
  const { id, documentId, versionId } = useParams<Selection>();
  if (![id, documentId, versionId].every(value => uuid.test(value))) {
    return <p className="p-6" role="alert">This revision link is invalid.</p>;
  }
  return <SavedRevision key={`${id}/${documentId}/${versionId}`}
    id={id.toLowerCase()} documentId={documentId.toLowerCase()} versionId={versionId.toLowerCase()} />;
}

function SavedRevision({ id, documentId, versionId }: Selection) {
  const [version, setVersion] = useState<KnowledgeDocumentVersionDetail | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const detail = await getKnowledgeDocumentVersion(id, documentId, versionId, controller.signal);
        if (detail.id !== versionId || detail.documentId !== documentId ||
          (detail.snapshotMetadata?.projectId != null && detail.snapshotMetadata.projectId !== id)) {
          throw new Error("Revision identity mismatch");
        }
        if (!controller.signal.aborted) setVersion(detail);
      } catch (cause) {
        if (controller.signal.aborted) return;
        const unavailable = cause instanceof ApiError && [403, 404].includes(cause.status);
        setError(unavailable ? "This revision is unavailable or you no longer have access."
          : "Unable to verify this saved revision. Try again.");
      }
    }
    void load();
    return () => controller.abort();
  }, [id, documentId, versionId, attempt]);

  return <div className="mx-auto w-full max-w-4xl space-y-4 p-6">
    <Link href={`/projects/${id}/knowledge-base/documents/${documentId}`}
      className="text-sm text-[var(--accent-light)] underline">Open current document</Link>
    {error ? <div role="alert"><p>{error}</p>
      <button type="button" className="mt-2 underline" onClick={() => { setError(""); setAttempt(n => n + 1); }}>Retry</button>
    </div> : version ? <section aria-label="Saved revision" className="space-y-4">
      <h1 className="text-xl font-semibold">{version.title}</h1>
      <p className="text-sm text-[var(--muted)]">Version {version.versionNumber} · {version.snapshotKind ?? "Saved"} · {formatDateTime(version.createdAt)} · Read-only</p>
      {version.snapshotKind === "submitted" && version.snapshotMetadata?.documentType === "general" &&
        <PlanReferences projectId={id} documentId={documentId} versionId={versionId} versionNumber={version.versionNumber} />}
      {version.snapshotMetadata?.documentType === "general"
        ? <GeneralVersionContent detail={version} />
        : <VersionContent detail={version} />}
    </section> : <p role="status">Loading saved revision…</p>}
  </div>;
}


// General read-only revisions are primarily for reading the saved document.
// Use the same authoritative field projection without making its other stored
// representations, source details or markup executable. Governed types and
// unknown historical document types keep the complete default presentation.
function GeneralVersionContent({ detail }: { detail: KnowledgeDocumentVersionDetail }) {
  const fields = versionFields(detail);
  const text = fields.find(field => field.key === "text")!;
  const hasText = Boolean(text.value?.trim());
  const fieldSection = (field: VersionField) => <section key={field.key} data-version-field={field.key} data-skill-field={field.key}>
    <h4 className="mb-1 text-xs font-semibold">{field.label}</h4>
    {field.value !== null && <pre className="whitespace-pre-wrap break-words">{field.value}</pre>}
  </section>;

  return <div className="space-y-4">
    {fieldSection(text)}
    {!hasText && <p className="text-sm text-[var(--muted)]">This revision has no readable plain text. Inspect the stored representations below.</p>}
    <details open={hasText ? undefined : true} className="rounded-lg border border-[var(--border)] p-3">
      <summary className="cursor-pointer text-sm font-medium">Stored representations and source details</summary>
      <div className="mt-3 space-y-3">
        {fields.filter(field => !["title", "text"].includes(field.key)).map(fieldSection)}
      </div>
    </details>
  </div>;
}
