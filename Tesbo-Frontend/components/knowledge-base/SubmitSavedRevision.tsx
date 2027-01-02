"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui";
import { ApiError, submitKnowledgeDocument } from "@/lib/api";
import { DocumentVersionLink } from "./DocumentVersionLink";

export function SubmitSavedRevision({ projectId, documentId, revision, disabled }: {
  projectId: string;
  documentId: string;
  revision: string;
  disabled: boolean;
}) {
  const key = useRef<string | null>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<{ id: string; versionNumber: number } | null>(null);

  async function submit() {
    if (disabled || pending.current || receipt) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      key.current ??= crypto.randomUUID();
      const version = await submitKnowledgeDocument(projectId, documentId, {
        expectedRevision: revision, submissionKey: key.current,
      });
      if (!version || typeof version.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(version.id) ||
        !Number.isSafeInteger(version.versionNumber) || version.versionNumber < 1 ||
        version.documentId !== documentId || version.snapshotKind !== "submitted" ||
        version.snapshotMetadata?.expectedRevision !== revision || version.snapshotMetadata.projectId !== projectId) {
        throw new Error("Unconfirmed revision");
      }
      setReceipt(version);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409 ? "The saved document changed. Reload it before submitting."
        : cause instanceof ApiError && [401, 403, 404].includes(cause.status) ? "You can no longer submit this document."
        : "Submission could not be confirmed. Retry to check the same submission.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <div className="my-4 space-y-2">
    {receipt ? <DocumentVersionLink projectId={projectId} documentId={documentId} versionId={receipt.id}
      label={`Permalink to version ${receipt.versionNumber}`} />
      : <Button size="sm" variant="secondary" onClick={submit} disabled={disabled || busy}>
        {busy ? "Submitting…" : "Submit saved revision for review"}
      </Button>}
    {error && <p role="alert" className="text-sm">{error}</p>}
  </div>;
}
