"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconShare2 } from "@tabler/icons-react";
import {
  ApiError,
  getRequestAuthorityGeneration,
  isRequestAuthorityCurrent,
  deleteBug,
  getJiraStatus,
  getLinearStatus,
  getProjectBug,
  listTestRuns,
  type BugItem,
} from "@/lib/api";
import { Button, CopyButton, Modal, PageLoader } from "@/components/ui";
import { Breadcrumbs } from "@/components/workflows";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import { BugStatusBadge } from "@/components/bugs/BugBadges";
import BugDiscussion from "@/components/bugs/BugDiscussion";
import BugDetailsBody from "@/components/bugs/BugDetailsBody";
import EditBugModal from "@/components/bugs/EditBugModal";

/*
 * Full-page view of one bug — the "Open full page" target of the Bug Details side panel on the
 * bugs screen, as the execute page is for the Test Run panel. Same fields (BugDetailsBody) and the
 * same Edit / Delete actions as the panel. Edit happens in place (EditBugModal layout="page"),
 * like the execute page, rather than in a dialog; Delete returns to the bugs list.
 */
export default function BugDetailPage() {
  const params = useParams();
  const { currentUser } = useAppData();
  const projectId = params.id as string;
  const bugId = params.bugId as string;
  const actorId = currentUser?.userId;
  // Route and actor own the details and pending actions; a profile refresh of the same actor does not.
  return <BugDetail key={JSON.stringify([projectId, bugId, actorId])} projectId={projectId} bugId={bugId} actorId={actorId} />;
}

function BugDetail({ projectId, bugId, actorId }: { projectId: string; bugId: string; actorId: string | undefined }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { project } = useProjectData();
  const projectName = String(project.name || "");

  const [bug, setBug] = useState<BugItem | null>(null);
  const [readIssue, setReadIssue] = useState<"missing" | "denied" | "unavailable" | null>(null);
  const requestGeneration = useRef(0);
  // ?edit=1 is how the Bug Details panel's Edit opens this page straight into the edit form.
  const [editing, setEditing] = useState(searchParams.get("edit") === "1");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  /* Same gates the bugs list passes to Edit Bug. */
  const [jiraConnected, setJiraConnected] = useState(false);
  const [linearConnected, setLinearConnected] = useState(false);
  const [hasTestRuns, setHasTestRuns] = useState(false);

  const load = useCallback(() => {
    const generation = ++requestGeneration.current;
    const authority = getRequestAuthorityGeneration();
    const isCurrent = () => generation === requestGeneration.current && isRequestAuthorityCurrent(authority);
    // Publish only from the external request's settlement callbacks, never in the effect body.
    return getProjectBug(projectId, bugId).then((b) => {
      if (!isCurrent()) return;
      // The endpoint selects b.* and returns projectId; do not offer actions on a mismatched row.
      const responseProjectId = (b as BugItem & { projectId?: unknown })?.projectId;
      if (typeof responseProjectId !== "string" || responseProjectId.toLowerCase() !== projectId.toLowerCase()
        || (typeof b.id !== "string" || (b.id.toLowerCase() !== bugId.toLowerCase() && b.externalId !== bugId))) {
        setBug(null);
        setReadIssue("unavailable");
        return;
      }
      setBug(b);
      setReadIssue(null);
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      setBug(null);
      if (error instanceof ApiError && error.status === 401) {
        router.replace("/login");
      } else if (error instanceof ApiError && error.status === 403) {
        setReadIssue("denied");
      } else if (error instanceof ApiError && error.status === 404) {
        setReadIssue("missing");
      } else {
        // A failed read is not proof of deletion. Retry the same exact subject.
        setReadIssue("unavailable");
      }
    });
  }, [projectId, bugId, router]);

  useEffect(() => {
    if (!actorId) {
      router.replace("/login");
      return;
    }
    void load();
    return () => { requestGeneration.current += 1; };
  }, [actorId, router, load]);

  useEffect(() => {
    if (!actorId) return;
    getJiraStatus(projectId).then((s) => setJiraConnected(s.connected)).catch(() => setJiraConnected(false));
    getLinearStatus(projectId).then((s) => setLinearConnected(s.connected)).catch(() => setLinearConnected(false));
    listTestRuns(projectId).then((runs) => setHasTestRuns(runs.length > 0)).catch(() => setHasTestRuns(false));
  }, [projectId, actorId]);

  async function handleDelete() {
    if (!bug || deleting) return;
    setDeleting(true);
    try {
      await deleteBug(bug.id);
      router.push(`/projects/${projectId}/bugs`);
    } catch {
      setDeleting(false);
    }
  }

  const breadcrumbs = (
    <header className="border-b border-[var(--border)] bg-[var(--surface)] px-6 py-3">
      <Breadcrumbs
        items={[
          { label: "Projects", href: "/projects" },
          { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
          { label: "Bugs", href: `/projects/${projectId}/bugs` },
          { label: bug ? bug.externalId : "Bug" },
        ]}
      />
    </header>
  );

  if (readIssue) {
    return (
      <div className="min-h-screen bg-[var(--background)]">
        {breadcrumbs}
        <main className="w-full px-6 py-8">
          <p role="alert" className="text-sm text-[var(--muted)]">
            {readIssue === "missing" ? "This bug could not be found. It may have been deleted."
              : readIssue === "denied" ? "This bug is not available to you."
              : "This bug could not be loaded. Retry or return to Bugs."}
          </p>
          {readIssue === "unavailable" && (
            <Button variant="secondary" className="mt-3 mr-3" onClick={() => { setReadIssue(null); void load(); }}>Retry bug</Button>
          )}
          <Link
            href={`/projects/${projectId}/bugs`}
            className="mt-3 inline-block text-[12.5px] font-medium hover:underline"
            style={{ color: "var(--accent-light)" }}
          >
            Back to Bugs
          </Link>
        </main>
      </div>
    );
  }

  if (!bug) {
    return <PageLoader variant="screen" />;
  }

  return (
    <div className="min-h-screen bg-[var(--background)]">
      {breadcrumbs}

      <main className="w-full px-6 py-8">
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            {/* Always the bug's own unique id, not the linked tracker key (that still shows in
                the details body's Jira/Linear link). */}
            <p className="mb-1 font-mono text-xs text-[var(--muted-soft)]">{bug.externalId}</p>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="break-words text-xl font-bold text-[var(--foreground)]">{bug.title}</h1>
              <BugStatusBadge status={bug.status} />
            </div>
          </div>
          {/* While editing, the form below owns the actions (Save Changes / Cancel), as on the
              Test Run execute page. */}
          {!editing && (
            <div className="flex shrink-0 items-center gap-2">
              <CopyButton
                value={`${typeof window !== "undefined" ? window.location.origin : ""}/projects/${projectId}/bugs/${bug.externalId}`}
                icon={IconShare2}
                label="Share"
                copiedLabel="Link copied"
                size="md"
              />
              <Button variant="primary" onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => setConfirmingDelete(true)}
                className="!bg-transparent !text-[var(--error-foreground)] hover:!bg-[var(--error)]/10 hover:!opacity-100"
              >
                Delete Bug
              </Button>
            </div>
          )}
        </div>

        {editing ? (
          <EditBugModal
            key={bug.id}
            layout="page"
            projectId={projectId}
            bug={bug}
            jiraConnected={jiraConnected}
            linearConnected={linearConnected}
            hasTestRuns={hasTestRuns}
            onClose={() => {
              setEditing(false);
              // Drop ?edit=1 so a refresh shows the bug rather than reopening the form.
              if (searchParams.get("edit")) router.replace(`/projects/${projectId}/bugs/${bugId}`, { scroll: false });
            }}
            onChanged={load}
          />
        ) : (
          <section
            aria-label="Bug details"
            className="space-y-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5"
          >
            <BugDetailsBody bug={bug} projectId={projectId} onAttachmentDeleted={load} />
            {/* Comments and Activity as tabs, Comments first — the same as the side panel. */}
            <BugDiscussion key={bug.id} projectId={projectId} bugId={bug.id} refreshKey={`${bug.updatedAt}|${bug.attachments.length}`} />
          </section>
        )}
      </main>

      <Modal open={confirmingDelete} onClose={() => setConfirmingDelete(false)} title="Delete Bug">
        <p className="text-sm text-[var(--muted)] mb-6">
          Are you sure you want to delete this bug? This action cannot be
          undone.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setConfirmingDelete(false)}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={handleDelete} disabled={deleting}>
            {deleting ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
