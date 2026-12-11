import Link from "next/link";

export function DocumentVersionLink({ projectId, documentId, versionId, label }: {
  projectId: string;
  documentId: string;
  versionId: string;
  label: string;
}) {
  const path = [projectId, "knowledge-base", "documents", documentId, "versions", versionId]
    .map(encodeURIComponent).join("/");
  return <Link href={`/projects/${path}`} prefetch={false}
    className="text-xs font-medium text-[var(--accent-light)] underline">{label}</Link>;
}
