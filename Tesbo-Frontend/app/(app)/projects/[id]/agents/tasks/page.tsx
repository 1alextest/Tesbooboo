"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconEye, IconPencil, IconSparkles } from "@tabler/icons-react";
import {
  createZyraTask,
  getZyraAgent,
  listKnowledgeDocuments,
  type KnowledgeDocument,
  type ZyraAgentState,
  type ZyraTask,
  zyraTaskTicketKeys,
} from "@/lib/api";
import { Button, Field, FieldError, FieldHint, FieldLabel, Input, Modal, PageLoader, Select, StatusChip, Textarea } from "@/components/ui";
import { PageHeader, StandardPageLayout, Breadcrumbs } from "@/components/workflows";
import TaskQuickViewPanel, { JIRA_BADGE_CLASS, latestFailureDetail, normalizeTaskStatus as normalizeStatus, taskStatusLabel, taskStatusTone as tone } from "@/components/agents/TaskQuickViewPanel";
import ReviewBoard from "@/components/agents/ReviewBoard";
import ManagedDocumentProposalList from "@/components/agents/ManagedDocumentProposalList";
import { markdownToPlainText, renderMarkdown } from "@/lib/markdown";
import { summarizeZyraTaskOutput } from "@/lib/zyra-task-output-summary";
import { isKnowledgeOwnerOrManager } from "@/lib/knowledge-permissions";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import { getPageCache, setPageCache } from "@/lib/pageDataCache";

interface AgentsTasksPageData {
  state: ZyraAgentState;
  // null means the read was unavailable, not an empty eligible document set.
  knowledgeItems: KnowledgeDocument[] | null;
}

// The unpaginated list endpoint returns the number of rows in this response (currently
// bounded by the server), not a count of every document in the project. An invalid
// projection is unavailable, not a confirmed empty eligible set.
function admitTaskKnowledge(kb: Awaited<ReturnType<typeof listKnowledgeDocuments>> | null, projectId: string): KnowledgeDocument[] | null {
  if (!kb || !Array.isArray(kb.list) || !Number.isSafeInteger(kb.total) || kb.total !== kb.list.length) return null;
  const knownTypes: Record<KnowledgeDocument["documentType"], true> = {
    general: true, requirement_note: true, test_data_note: true, api_note: true,
    release_note: true, ai_memory: true, user_manual: true, policy: true, architecture: true,
  };
  const ids = new Set<string>();
  for (const item of kb.list) {
    if (!item || typeof item.id !== "string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.id) ||
        ids.has(item.id.toLowerCase()) || typeof item.projectId !== "string" ||
        item.projectId.toLowerCase() !== projectId.toLowerCase() || item.isDeleted !== false ||
        typeof item.documentType !== "string" ||
        !Object.prototype.hasOwnProperty.call(knownTypes, item.documentType) ||
        typeof item.title !== "string" || !item.title.trim() ||
        !(item.contentText === null || typeof item.contentText === "string") ||
        !(item.contentHtml === null || typeof item.contentHtml === "string")) return null;
    ids.add(item.id.toLowerCase());
  }
  // Preserve the existing governed-document exposure hold.
  return kb.list.filter(item => item.documentType !== "user_manual" && item.documentType !== "policy");
}

const columns = [
  { key: "todo", label: "To Do", dot: "var(--muted-soft)" },
  { key: "in_progress", label: "In Progress", dot: "var(--warning)" },
  { key: "in_review", label: "In Review", dot: "var(--accent-light)" },
  { key: "failed", label: "Failed", dot: "var(--error)" },
  { key: "done", label: "Done", dot: "var(--success)" },
] as const;

type TaskView = "tasks" | "kanban" | "review" | "documents";

const PLAIN_TEXT_BLOCK_TAGS = new Set([
  "P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6",
  "BLOCKQUOTE", "PRE", "TABLE", "TR",
]);

function htmlToPlainText(html: string): string {
  // Parsed with DOMParser instead of a chain of tag-stripping regular expressions: a tag strip runs
  // once and can leave a tag behind when the input is crafted (or when `&lt;script&gt;` is decoded
  // after stripping), and the entity decoding was hand-rolled. The parser produces real text nodes,
  // decodes entities correctly, and script/style contents are dropped rather than copied.
  if (typeof DOMParser === "undefined") return html;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.tagName === "SCRIPT" || element.tagName === "STYLE") return;
    if (element.tagName === "BR") {
      out += "\n";
      return;
    }
    const block = PLAIN_TEXT_BLOCK_TAGS.has(element.tagName);
    if (block && out && !out.endsWith("\n")) out += "\n";
    element.childNodes.forEach(walk);
    if (block && out && !out.endsWith("\n")) out += "\n";
  };
  walk(body);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * `contentText` is the plain-text render kept in sync by the editor and by integration sync, but a
 * handful of paths (a brand-new blank document, an older row from before contentText existed) can
 * leave it null while contentHtml still holds the real content. Falling back to it means selecting
 * a document never silently yields empty Context just because that one column is unset.
 */
function resolveDocumentText(item: KnowledgeDocument): string {
  if (item.contentText?.trim()) return item.contentText;
  if (item.contentHtml?.trim()) return htmlToPlainText(item.contentHtml);
  return "";
}

/**
 * Knowledge Base documents mirror Jira/Linear tickets as flattened markdown (see
 * IntegrationSyncDocumentBuilder), so an "Acceptance Criteria" section arrives as a plain line
 * inside the text rather than its own field. Splits that section out so a selected doc's
 * acceptance criteria land in a dedicated field instead of getting mixed into Context.
 */
function splitAcceptanceCriteria(text: string): { body: string; acceptanceCriteria: string } {
  const lines = text.split("\n");
  const markerIndex = lines.findIndex((line) => {
    const normalized = line.trim().replace(/^#+\s*/, "").replace(/:$/, "").trim().toLowerCase();
    return normalized === "acceptance criteria";
  });
  if (markerIndex === -1) return { body: text, acceptanceCriteria: "" };

  let endIndex = lines.length;
  for (let i = markerIndex + 1; i < lines.length; i++) {
    if (/^#+\s/.test(lines[i].trim())) {
      endIndex = i;
      break;
    }
  }

  const acceptanceCriteria = lines.slice(markerIndex + 1, endIndex).join("\n").trim();
  if (!acceptanceCriteria) return { body: text, acceptanceCriteria: "" };

  const body = [...lines.slice(0, markerIndex), ...lines.slice(endIndex)].join("\n").trim();
  return { body, acceptanceCriteria };
}

/** Display typed proposal operations and actual Draft receipts distinctly from generated test cases. */
function TaskOutputCount({ task }: { task: ZyraTask }) {
  const summary = summarizeZyraTaskOutput(task);
  return <span className="block text-sm text-[var(--foreground)]">
    <span className="block">{summary.primary}</span>
    {summary.secondary && <span className="block text-xs text-[var(--muted)]">{summary.secondary}</span>}
  </span>;
}

export default function ZyraTasksPage() {
  const params = useParams();
  const { currentUser } = useAppData();
  // Keep pending responses and local state scoped to the selected project and session.
  return <ScopedZyraTasksPage key={`${currentUser?.userId ?? "anonymous"}:${params.id}`} projectId={params.id as string} />;
}

function ScopedZyraTasksPage({ projectId }: { projectId: string }) {
  const router = useRouter();
  const { currentUser } = useAppData();
  const { project, projectMembers } = useProjectData();
  const projectName = String(project.name || "");
  const canApproveDocuments = projectMembers.length === 0
    ? null
    : isKnowledgeOwnerOrManager(projectMembers.find((member) => member.userId === currentUser?.userId)?.role);
  const cacheKey = `agents-tasks:${projectId}`;
  const cached = getPageCache<AgentsTasksPageData>(cacheKey);
  const [state, setState] = useState<ZyraAgentState | null>(cached?.state ?? null);
  const [knowledgeItems, setKnowledgeItems] = useState<KnowledgeDocument[]>(cached?.knowledgeItems ?? []);
  const [knowledgeReadState, setKnowledgeReadState] = useState<"loading" | "available" | "unavailable">(
    cached ? (cached.knowledgeItems === null ? "unavailable" : "available") : "loading",
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const loadGenerationRef = useRef(0);
  // A mutation acknowledgement supersedes task reads already in flight, not the independent KB read.
  const taskReadRevisionRef = useRef(0);
  const activeRef = useRef(false);
  const pendingAgentReadRef = useRef<number | null>(null);
  const fullAgentReadRef = useRef<AbortController | null>(null);
  const taskSnapshotRef = useRef<ZyraAgentState | null>(cached?.state ?? null);
  const knowledgeSnapshotRef = useRef<KnowledgeDocument[] | null>(cached?.knowledgeItems ?? null);
  const [story, setStory] = useState("");
  const [context, setContext] = useState("");
  // Context is prone to holding a large Jira/Linear-synced Markdown dump (see
  // handleSelectKnowledgeItem below), so it defaults to a rendered preview instead of raw
  // source; this toggles that field into its raw, editable textarea and back.
  const [contextEditing, setContextEditing] = useState(false);
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [draftMax, setDraftMax] = useState("");
  const invalidDraftMax = draftMax !== "" && (!Number.isInteger(Number(draftMax)) || Number(draftMax) < 1 || Number(draftMax) > 50);
  const [selectedKnowledgeItemIds, setSelectedKnowledgeItemIds] = useState<string[]>([]);
  // Copied draft text remains editable after chip removal; track its source identity.
  const copiedKnowledgeItemIdsRef = useRef(new Set<string>());
  // Only the true first visit to this project's task board has no cache to seed from — every
  // later visit renders the last-known data immediately while the effect below revalidates it
  // in the background, instead of blocking behind the spinner on every single click.
  const [loading, setLoading] = useState(!cached);
  const [working, setWorking] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeView, setActiveView] = useState<TaskView>("tasks");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [quickViewTask, setQuickViewTask] = useState<ZyraTask | null>(null);
  // Guards the poll loop below against piling up requests if one tick is still in flight
  // (a slow response, or the tab waking from sleep) when the next interval fires.
  const pollInFlightRef = useRef(false);

  function handleTaskUpdated(updated: ZyraTask) {
    if (!activeRef.current) return;
    const prev = taskSnapshotRef.current;
    if (!prev || !prev.tasks.some((task) => task.id === updated.id)) return;
    taskReadRevisionRef.current += 1;
    const next = { ...prev, tasks: prev.tasks.map((task) => (task.id === updated.id ? updated : task)) };
    taskSnapshotRef.current = next;
    setState(next);
    setPageCache(cacheKey, { state: next, knowledgeItems: knowledgeSnapshotRef.current });
    // An acknowledged action must not reopen a dismissed panel or switch its selected task.
    setQuickViewTask((selected) => (selected?.id === updated.id ? updated : selected));
  }

  const loadData = useCallback(async () => {
    if (!activeRef.current) return;
    const generation = ++loadGenerationRef.current;
    const taskReadRevision = taskReadRevisionRef.current;
    pendingAgentReadRef.current = generation;
    // A full revalidation must not join an older in-flight poll for the same URL.
    const controller = new AbortController();
    fullAgentReadRef.current?.abort();
    fullAgentReadRef.current = controller;
    setKnowledgeReadState("loading");
    try {
      const agentState = await getZyraAgent(projectId, controller.signal);
      if (!activeRef.current || generation !== loadGenerationRef.current) return;
      pendingAgentReadRef.current = null;
      if (taskReadRevision === taskReadRevisionRef.current) {
        taskSnapshotRef.current = agentState;
        setState(agentState);
        setQuickViewTask((selected) => (selected ? agentState.tasks.find((task) => task.id === selected.id) || selected : selected));
        setLoadFailed(false);
        // Publish the accepted task read independently of the optional knowledge request.
        setPageCache(`agents-tasks:${projectId}`, { state: agentState, knowledgeItems: knowledgeSnapshotRef.current });
      }
      // The board is usable now; optional knowledge readiness belongs to the create form.
      setLoading(false);
      // The knowledge read also belongs to this revalidation; do not join a request
      // from an interrupted or superseded board load via GET deduplication.
      const kb = await listKnowledgeDocuments(projectId, undefined, controller.signal).catch(() => null);
      if (!activeRef.current || generation !== loadGenerationRef.current) return;
      // Governed manuals/policies are under an exposure hold. Selecting one here copies its full
      // text into the task context sent to the model, so do not offer them until an owner accepts
      // an exposure policy.
      const items = admitTaskKnowledge(kb, projectId);
      knowledgeSnapshotRef.current = items;
      setKnowledgeItems(items ?? []);
      setKnowledgeReadState(items === null ? "unavailable" : "available");
      setError(null);
      // The knowledge request may have outlived a newer task poll.
      if (taskSnapshotRef.current) {
        setPageCache(`agents-tasks:${projectId}`, { state: taskSnapshotRef.current, knowledgeItems: items });
      }
    } catch {
      if (!activeRef.current || generation !== loadGenerationRef.current) return;
      setLoadFailed(true);
      knowledgeSnapshotRef.current = null;
      setKnowledgeReadState("unavailable");
      if (taskSnapshotRef.current) {
        setPageCache(`agents-tasks:${projectId}`, { state: taskSnapshotRef.current, knowledgeItems: null });
      }
    } finally {
      if (fullAgentReadRef.current === controller) fullAgentReadRef.current = null;
      if (activeRef.current && generation === loadGenerationRef.current) {
        if (pendingAgentReadRef.current === generation) pendingAgentReadRef.current = null;
        setLoading(false);
      }
    }
  }, [projectId]);

  function retryLoad() {
    if (!state) setLoading(true);
    void loadData();
  }

  useEffect(() => {
    const key = `agents-tasks:${projectId}`;
    const existing = getPageCache<AgentsTasksPageData>(key);
    activeRef.current = true;
    taskSnapshotRef.current = existing?.state ?? null;
    knowledgeSnapshotRef.current = existing?.knowledgeItems ?? null;
    setLoadFailed(false);
    if (existing) {
      setState(existing.state);
      setKnowledgeItems(existing.knowledgeItems ?? []);
      setKnowledgeReadState(existing.knowledgeItems === null ? "unavailable" : "available");
      setLoading(false);
    } else {
      setState(null);
      setKnowledgeItems([]);
      setKnowledgeReadState("loading");
      setLoading(true);
    }
    if (!currentUser) router.replace("/login");
    else void loadData();
    return () => {
      activeRef.current = false;
      loadGenerationRef.current += 1;
      pendingAgentReadRef.current = null;
      fullAgentReadRef.current?.abort();
      fullAgentReadRef.current = null;
    };
  }, [loadData, router, projectId, currentUser]);

  // Refreshes just the task list (cheaper than loadData, which also re-pulls knowledge-base
  // data). Zyra picks up and finishes tasks asynchronously server-side, so without this the board
  // only ever reflected that after a manual reload.
  const refreshTasks = useCallback(async () => {
    if (!activeRef.current || pollInFlightRef.current || pendingAgentReadRef.current !== null) return;
    const generation = loadGenerationRef.current;
    const taskReadRevision = taskReadRevisionRef.current;
    pollInFlightRef.current = true;
    try {
      const agentState = await getZyraAgent(projectId);
      if (!activeRef.current || generation !== loadGenerationRef.current || taskReadRevision !== taskReadRevisionRef.current) return;
      const prev = taskSnapshotRef.current;
      const next = prev ? { ...prev, tasks: agentState.tasks, testcasesCreated: agentState.testcasesCreated, tokenUsage: agentState.tokenUsage, agent: agentState.agent } : agentState;
      taskSnapshotRef.current = next;
      setState(next);
      setLoadFailed(false);
      setPageCache(`agents-tasks:${projectId}`, { state: next, knowledgeItems: knowledgeSnapshotRef.current });
      setQuickViewTask((prev) => (prev ? agentState.tasks.find((t) => t.id === prev.id) || prev : prev));
    } catch {
      // A missed poll tick isn't worth surfacing as an error — the row itself is the source of
      // truth, and the next tick usually succeeds.
    } finally {
      pollInFlightRef.current = false;
    }
  }, [projectId]);

  const hasActiveTask = (state?.tasks || []).some((task) => ["todo", "in_progress"].includes(normalizeStatus(task.taskStatus)));

  useEffect(() => {
    if (!hasActiveTask) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshTasks();
    }, 5000);
    return () => clearInterval(timer);
  }, [hasActiveTask, refreshTasks]);

  const tasksByColumn = useMemo(() => {
    const grouped = new Map<string, ZyraTask[]>();
    for (const column of columns) grouped.set(column.key, []);
    for (const task of state?.tasks || []) {
      const key = normalizeStatus(task.taskStatus);
      grouped.set(key, [...(grouped.get(key) || []), task]);
    }
    return grouped;
  }, [state]);

  async function handleCreateTask(event: React.FormEvent) {
    event.preventDefault();
    if (invalidDraftMax || working) return;
    setWorking(true);
    setMessage(null);
    setError(null);
    try {
      await createZyraTask(projectId, {
        story,
        context,
        acceptanceCriteria,
        knowledgeItemIds: selectedKnowledgeItemIds,
        ...(draftMax === "" ? {} : { count: Number(draftMax) }),
      });
      setStory("");
      setContext("");
      setContextEditing(false);
      setAcceptanceCriteria("");
      setDraftMax("");
      setSelectedKnowledgeItemIds([]);
      copiedKnowledgeItemIdsRef.current.clear();
      setCreateOpen(false);
      setMessage("Task created in Todo. Zyra will pick it up and move it to In Progress.");
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to allocate task.");
    } finally {
      setWorking(false);
    }
  }

  function handleSelectKnowledgeItem(id: string) {
    if (knowledgeReadState !== "available" || !id || selectedKnowledgeItemIds.includes(id)) return;
    const item = knowledgeItems.find((candidate) => candidate.id === id);
    if (!item) return;
    setSelectedKnowledgeItemIds((prev) => prev.includes(id) ? prev : [...prev, id]);
    // Re-selecting a removed chip must not duplicate or overwrite user-edited draft text.
    if (copiedKnowledgeItemIdsRef.current.has(id)) return;
    copiedKnowledgeItemIdsRef.current.add(id);

    setStory((prev) => {
      if (!prev.trim()) return item.title;
      if (prev.split(/\n\s*\n/).some((paragraph) => paragraph.trim() === item.title)) return prev;
      return `${prev.trim()}\n\n${item.title}`;
    });

    const { body, acceptanceCriteria: extractedCriteria } = splitAcceptanceCriteria(resolveDocumentText(item));

    setContext((prev) => {
      if (!body.trim()) return prev;
      const block = `${item.title}\n${body}`;
      if (!prev.trim()) return block;
      return `${prev.trim()}\n\n${block}`;
    });

    if (extractedCriteria) {
      setAcceptanceCriteria((prev) => {
        const block = `${item.title}\n${extractedCriteria}`;
        if (!prev.trim()) return block;
        return `${prev.trim()}\n\n${block}`;
      });
    }
  }

  const tasksBreadcrumb = (
    <Breadcrumbs
      items={[
        { label: "Projects", href: "/projects" },
        { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
        { label: "Agents", href: `/projects/${projectId}/agents` },
        { label: "Tasks" },
      ]}
    />
  );

  if (loading || !state) {
    return (
      <StandardPageLayout header={<PageHeader title="Agent tasks" breadcrumb={tasksBreadcrumb} />}>
        {!loading && loadFailed ? (
          <div className="space-y-3">
            <p role="alert">Unable to load agent tasks.</p>
            <Button type="button" variant="secondary" onClick={retryLoad}>Retry loading tasks</Button>
          </div>
        ) : <PageLoader label="Loading tasks…" />}
      </StandardPageLayout>
    );
  }

  const tasks = state.tasks || [];

  return (
    <StandardPageLayout
      header={
        <PageHeader
          breadcrumb={tasksBreadcrumb}
          title={
            <>
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px]"
                style={{ background: "linear-gradient(135deg, var(--brand-primary), var(--accent-light))" }}
              >
                <IconSparkles size={15} stroke={1.75} className="text-white" />
              </span>
              Zyra
            </>
          }
          subtitle="Track every task on the Kanban board, then open a card to review generated testcases, feedback, sources, and activity."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setCreateOpen(true)} disabled={!state.agent.active}>Create task</Button>
              <Link href={`/projects/${projectId}/agents/zyra`} className="rounded-xl border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--foreground)] hover:bg-[var(--surface-secondary)]">Chat</Link>
              <Link href={`/projects/${projectId}/agents/zyra/settings`} className="rounded-xl border border-[var(--border)] px-4 py-2 text-sm font-medium text-[var(--foreground)] hover:bg-[var(--surface-secondary)]">Settings</Link>
            </div>
          }
        />
      }
    >
      {loadFailed && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-sm">
          <p role="alert">Unable to refresh agent tasks. Showing last loaded tasks.</p>
          <Button type="button" variant="secondary" onClick={retryLoad} disabled={knowledgeReadState === "loading"}>Retry loading tasks</Button>
        </div>
      )}
      {message && <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-secondary)] px-3 py-2 text-sm">{message}</p>}
      {error && <p className="rounded-lg border border-[var(--error)]/40 bg-[var(--error-soft)] px-3 py-2 text-sm text-[var(--error-foreground)]">{error}</p>}

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)]">
        <div className="flex gap-1" role="tablist" aria-label="Zyra task views">
          {[
            { key: "tasks" as const, label: "Task window" },
            { key: "kanban" as const, label: "Kanban board" },
            { key: "review" as const, label: "Review Board" },
            { key: "documents" as const, label: "Document proposals" },
          ].map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={activeView === tab.key}
              onClick={() => setActiveView(tab.key)}
              className={`border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                activeView === tab.key
                  ? "border-[var(--brand-primary)] text-[var(--accent-light)]"
                  : "border-transparent text-[var(--muted)] hover:text-[var(--foreground)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5 pb-2.5">
          <span
            className="h-[7px] w-[7px] rounded-full"
            style={{ background: state.agent.active ? "var(--success)" : "var(--muted-soft)" }}
          />
          <span
            className="text-xs font-medium"
            style={{ color: state.agent.active ? "var(--success-foreground)" : "var(--muted-soft)" }}
          >
            {state.agent.active ? "Active" : "Inactive"}
          </span>
        </div>
      </div>

      {activeView === "tasks" ? (
        <section className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)]">
          <div className="grid grid-cols-[minmax(240px,1fr)_140px_180px_150px_120px] gap-3 border-b border-[var(--border)] bg-[var(--surface-secondary)] px-4 py-3 text-xs font-semibold uppercase text-[var(--muted)] max-lg:hidden">
            <span>Task</span>
            <span>Status</span>
            <span>Jira</span>
            <span>Output</span>
            <span>Tokens</span>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {tasks.map((task) => (
              <button
                type="button"
                key={task.id}
                onClick={() => setQuickViewTask(task)}
                className="grid w-full gap-3 px-4 py-4 text-left transition-colors hover:bg-[var(--surface-secondary)] lg:grid-cols-[minmax(240px,1fr)_140px_180px_150px_120px] lg:items-center"
              >
                <div className="min-w-0">
                  <h2 className="line-clamp-2 text-sm font-semibold text-[var(--foreground)]">{task.userStory}</h2>
                  {normalizeStatus(task.taskStatus) === "failed" ? (
                    <p className="mt-1 line-clamp-2 text-xs text-[var(--error-foreground)]">{latestFailureDetail(task.activities)}</p>
                  ) : (
                    task.context?.trim() && <p className="mt-1 line-clamp-2 text-xs text-[var(--muted)]">{markdownToPlainText(task.context)}</p>
                  )}
                </div>
                <div><StatusChip tone={tone(task.taskStatus)}>{taskStatusLabel(task.taskStatus)}</StatusChip></div>
                <div className="flex flex-wrap gap-1.5">
                  {zyraTaskTicketKeys(task).slice(0, 2).map((key) => (
                    <span key={key} className={JIRA_BADGE_CLASS}>{key}</span>
                  ))}
                  {zyraTaskTicketKeys(task).length === 0 && <span className="text-xs text-[var(--muted)]">No tickets</span>}
                  {zyraTaskTicketKeys(task).length > 2 && <span className="text-xs text-[var(--muted)]">+{zyraTaskTicketKeys(task).length - 2}</span>}
                </div>
                <TaskOutputCount task={task} />
                <span className="font-mono text-sm text-[var(--muted)]">{task.tokenUsage.total}</span>
              </button>
            ))}
            {tasks.length === 0 && <div className="p-8 text-center text-sm text-[var(--muted)]">No tasks in queue</div>}
          </div>
        </section>
      ) : activeView === "review" ? (
        <ReviewBoard projectId={projectId} />
      ) : activeView === "documents" ? (
        <ManagedDocumentProposalList key={projectId} projectId={projectId} canApprove={canApproveDocuments} members={projectMembers} />
      ) : (
        <div className="grid gap-4 xl:grid-cols-5">
          {columns.map((column) => {
            const columnTasks = tasksByColumn.get(column.key) || [];
            const isDone = column.key === "done";
            return (
              <section key={column.key} className="min-w-0 rounded-xl border border-[var(--border)] bg-[var(--surface-secondary)] p-3">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ background: column.dot }} />
                    <h2 className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--foreground)]">{column.label}</h2>
                  </div>
                  <span className="rounded-full bg-[var(--surface)] px-2 py-0.5 text-xs text-[var(--muted)]">{columnTasks.length}</span>
                </div>
                <div className="space-y-3">
                  {columnTasks.map((task) => (
                    <button
                      type="button"
                      key={task.id}
                      onClick={() => setQuickViewTask(task)}
                      className={`block w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-left transition-[opacity,border-color] hover:border-[var(--brand-primary)] ${isDone ? "opacity-75 hover:opacity-100" : ""}`}
                    >
                      <StatusChip tone={tone(task.taskStatus)}>{taskStatusLabel(task.taskStatus)}</StatusChip>
                      <h3 className="mt-2 line-clamp-3 text-sm font-semibold text-[var(--foreground)]">{task.userStory}</h3>
                      {normalizeStatus(task.taskStatus) === "failed" && (
                        <p className="mt-1 line-clamp-2 text-xs text-[var(--error-foreground)]">{latestFailureDetail(task.activities)}</p>
                      )}
                      {task.context?.trim() && <p className="mt-1 line-clamp-2 text-xs text-[var(--muted)]">{markdownToPlainText(task.context)}</p>}
                      {zyraTaskTicketKeys(task).length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {zyraTaskTicketKeys(task).slice(0, 3).map((key) => (
                            <span key={key} className={JIRA_BADGE_CLASS}>{key}</span>
                          ))}
                          {zyraTaskTicketKeys(task).length > 3 && (
                            <span className="rounded-full bg-[var(--surface-secondary)] px-2 py-0.5 text-[11px] font-medium text-[var(--muted)]">
                              +{zyraTaskTicketKeys(task).length - 3}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="mt-2 text-xs text-[var(--muted)]"><TaskOutputCount task={task} /><span className="block mt-1">{task.tokenUsage.total} tokens</span></div>
                    </button>
                  ))}
                  {columnTasks.length === 0 && <div className="rounded-lg border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--muted)]">No tasks</div>}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {quickViewTask && (
        <TaskQuickViewPanel
          task={quickViewTask}
          projectId={projectId}
          onClose={() => setQuickViewTask(null)}
          onTaskUpdated={handleTaskUpdated}
        />
      )}

      <Modal open={createOpen} onClose={() => !working && setCreateOpen(false)} title="Create Zyra task" className="max-w-3xl">
        <form onSubmit={handleCreateTask} className="space-y-4">
          <div className="grid gap-3 lg:grid-cols-2">
            <Field>
              <FieldLabel>Story</FieldLabel>
              <Textarea value={story} onChange={(event) => setStory(event.target.value)} rows={5} placeholder="As a user, I want..." />
            </Field>
            <Field>
              <div className="flex items-center justify-between">
                <FieldLabel>Context</FieldLabel>
                {context.trim() && (
                  <button
                    type="button"
                    onClick={() => setContextEditing((prev) => !prev)}
                    className="flex items-center gap-1 text-xs text-[var(--muted)] hover:text-[var(--foreground)]"
                  >
                    {contextEditing ? <IconEye size={14} stroke={1.75} /> : <IconPencil size={14} stroke={1.75} />}
                    {contextEditing ? "Preview" : "Edit"}
                  </button>
                )}
              </div>
              {contextEditing || !context.trim() ? (
                <Textarea value={context} onChange={(event) => setContext(event.target.value)} rows={5} placeholder="Business rules, edge cases, acceptance notes..." />
              ) : (
                <div
                  className="zyra-prose zyra-prose-compact break-words max-h-40 overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--surface-secondary)] p-2 text-[12px] text-[var(--muted)]"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(context) }}
                />
              )}
            </Field>
          </div>
          <Field>
            <FieldLabel>Acceptance Criteria</FieldLabel>
            <Textarea
              value={acceptanceCriteria}
              onChange={(event) => setAcceptanceCriteria(event.target.value)}
              rows={4}
              placeholder="Given ..., when ..., then ..."
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="zyra-task-draft-max">Maximum drafts (optional)</FieldLabel>
            <Input id="zyra-task-draft-max" type="number" min={1} max={50} step={1} value={draftMax}
              onChange={(event) => setDraftMax(event.target.value)} aria-invalid={invalidDraftMax}
              aria-describedby={invalidDraftMax ? "zyra-task-draft-max-error" : "zyra-task-draft-max-hint"}
              placeholder="Use project setting" />
            {invalidDraftMax
              ? <FieldError id="zyra-task-draft-max-error">Enter a whole number from 1 to 50.</FieldError>
              : <FieldHint id="zyra-task-draft-max-hint">Leave blank to use the project range ({state.settings.testcaseRange}). A maximum applies to this task, including feedback.</FieldHint>}
          </Field>
          <Field>
              <FieldLabel>Knowledge Base docs and notes</FieldLabel>
              {knowledgeReadState === "loading" ? (
                <p role="status" className="text-sm text-[var(--muted)]">Loading Knowledge Base docs and notes…</p>
              ) : knowledgeReadState === "unavailable" ? (
                <div className="space-y-2">
                  <p role="alert" className="text-sm">Unable to load Knowledge Base docs and notes.</p>
                  <Button type="button" variant="secondary" onClick={retryLoad}>Retry knowledge read</Button>
                </div>
              ) : knowledgeItems.length === 0 ? (
                <p className="text-sm text-[var(--muted)]">No eligible Knowledge Base docs or notes.</p>
              ) : (
                <Select
                  value=""
                  onChange={(event) => handleSelectKnowledgeItem(event.target.value)}
                >
                  <option value="">Select knowledge...</option>
                  {knowledgeItems.map((item) => (
                    <option key={item.id} value={item.id}>{item.title} - {item.documentType}</option>
                  ))}
                </Select>
              )}
              {selectedKnowledgeItemIds.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {selectedKnowledgeItemIds.map((itemId) => {
                    const item = knowledgeItems.find((candidate) => candidate.id === itemId);
                    return (
                      <button type="button" key={itemId} onClick={() => setSelectedKnowledgeItemIds((prev) => prev.filter((id) => id !== itemId))} className="rounded-full border border-[var(--border)] px-2 py-1 text-xs text-[var(--muted)]">
                        {item?.title || "Knowledge item"} x
                      </button>
                    );
                  })}
                </div>
              )}
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={working}>Cancel</Button>
            <Button type="submit" disabled={working || !state.agent.active || !story.trim() || invalidDraftMax}>{working ? "Creating..." : "Create task"}</Button>
          </div>
        </form>
      </Modal>
    </StandardPageLayout>
  );
}
