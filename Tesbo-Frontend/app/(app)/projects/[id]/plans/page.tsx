"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { planRunAccess } from "@/lib/workspaceRoles";
import { useCallback, useEffect, useMemo, useRef, useState, useId } from "react";
import {
  ApiError,
  getRequestAuthorityGeneration,
  isRequestAuthorityCurrent,
  listPlans,
  createPlan,
  deletePlan,
  type PlanListItem,
} from "@/lib/api";
import { computePassRate } from "@/lib/executionMetrics";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import {
  Button,
  Input,
  Field,
  FieldLabel,
  Card,
  EmptyStateBlock,
  PageLoader,
  ListPagination,
  useListPagination,
} from "@/components/ui";
import { PageHeader, ListWorkspaceLayout, Breadcrumbs } from "@/components/workflows";
import { PlanCard, planStatus, type PlanStatus } from "@/components/testplans/PlanCard";
import { readStoredValue, writeStoredValue } from "@/lib/storage";
import { getPageCache, invalidatePageCache, setPageCache } from "@/lib/pageDataCache";
import {
  IconArrowsSort,
  IconChevronDown,
  IconClipboardList,
  IconFilter,
  IconLayoutGrid,
  IconList,
  IconSearch,
  IconX,
} from "@tabler/icons-react";

interface PlansData {
  plans: PlanListItem[];
  authority: number;
  actorId: string;
}
type MutationRecovery = { kind: "create"; recheckedAuthority: number | null } | { kind: "delete"; id: string; name: string; refusal?: { message: string; authority: number } };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// UUID text is case-insensitive, but preserve the verified receipt and link verbatim.
const canonicalPlanId = (id: string) => id.toLowerCase();

function requireCreatedPlan(value: unknown, projectId: string, name: string): string {
  const receipt = value as { id?: unknown; projectId?: unknown; name?: unknown } | null;
  if (!receipt || typeof receipt.id !== "string" || !UUID_RE.test(receipt.id) ||
      receipt.projectId !== projectId || receipt.name !== name) {
    throw new Error("Plan creation receipt could not be verified");
  }
  return receipt.id;
}

function cachedPlans(key: string, actorId: string | undefined): PlansData | undefined {
  const cached = getPageCache<PlansData>(key);
  return actorId && cached?.actorId === actorId && isRequestAuthorityCurrent(cached.authority) ? cached : undefined;
}

type StatusFilter = "all" | PlanStatus;
// Exact same option set as the Projects list's sort menu (app/(app)/projects/page.tsx).
type SortBy = "updated" | "created" | "name_asc" | "name_desc";

const VIEW_STORAGE_KEY = "tesbo_plans_view";
const SORT_OPTIONS: Array<{ value: SortBy; label: string }> = [
  { value: "updated", label: "Last updated" },
  { value: "created", label: "Newest created" },
  { value: "name_asc", label: "Name (A–Z)" },
  { value: "name_desc", label: "Name (Z–A)" },
];

// Same dropdown interaction as the Projects list's sort control (click to open, pick directly)
// instead of a single button that silently cycled through options one click at a time.
function PlanSortMenu({ sortBy, onSortChange }: { sortBy: SortBy; onSortChange: (v: SortBy) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const currentLabel = SORT_OPTIONS.find((o) => o.value === sortBy)?.label ?? "Last updated";

  useEffect(() => {
    if (!isOpen) return;
    function handleOutsideClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setIsOpen(false);
    }
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [isOpen]);

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        className="flex h-8 cursor-pointer items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13px] text-[var(--muted)] transition-colors hover:border-[var(--brand-primary)]"
      >
        <IconArrowsSort size={14} stroke={1.75} className="text-[var(--muted-soft)]" />
        Sort: {currentLabel}
        <IconChevronDown size={13} stroke={1.75} className="text-[var(--muted-soft)]" />
      </button>
      {isOpen && (
        <div className="absolute left-0 top-full z-40 mt-1 w-44 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-[var(--shadow-elevated)]">
          {SORT_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => {
                onSortChange(option.value);
                setIsOpen(false);
              }}
              className={`flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[13px] transition-colors hover:bg-[var(--surface-secondary)] ${
                option.value === sortBy ? "text-[var(--brand-primary)]" : "text-[var(--foreground)]"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function overallPassRate(plans: PlanListItem[]): number | null {
  const passed = plans.reduce((sum, p) => sum + p.passed, 0);
  const failed = plans.reduce((sum, p) => sum + p.failed, 0);
  const blocked = plans.reduce((sum, p) => sum + p.blocked, 0);
  return computePassRate({ passed, failed, blocked });
}

export default function PlansPage() {
  const params = useParams();
  const { currentUser } = useAppData();
  const projectId = params.id as string;
  const actorId = currentUser?.userId;
  // Keep unfinished work with its owning actor and project, not a refreshed profile object.
  return <PlansWorkspace key={JSON.stringify([projectId, actorId])} projectId={projectId} actorId={actorId} />;
}

function PlansWorkspace({ projectId, actorId }: { projectId: string; actorId: string | undefined }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { project, projectMembers } = useProjectData();
  const projectName = String(project.name || "");
  const { canCreate, canManage: canManagePlans } = planRunAccess(project.callerRole);
  const ownerNames = useMemo(
    () => Object.fromEntries(projectMembers.map((m) => [m.userId, m.name || m.email || "Unknown user"])),
    [projectMembers]
  );
  const cacheKey = `plans:${projectId}`;
  const cached = cachedPlans(cacheKey, actorId);

  const [plans, setPlans] = useState<PlanListItem[]>(cached?.plans ?? []);
  // Only the true first visit to this project's plans list has no cache to seed from — every
  // later visit renders the last-known data immediately while the effect below revalidates it
  // in the background, instead of blocking behind the spinner on every single click.
  const [loading, setLoading] = useState(!cached || cached.plans.length === 0);
  const [plansFailed, setPlansFailed] = useState(false);
  const [scopeUnconfirmed, setScopeUnconfirmed] = useState(false);
  const [refreshing, setRefreshing] = useState(Boolean(cached));
  const requestGeneration = useRef(0);
  const mounted = useRef(true);
  const viewAuthority = useRef(getRequestAuthorityGeneration());
  // The synchronous lock prevents a second event before React commits disabled controls.
  const mutationLocked = useRef(false);
  const mutationRecovery = useRef<MutationRecovery | null>(null);
  const [recovery, setRecovery] = useState<MutationRecovery | null>(null);
  const [deleting, setDeleting] = useState(false);
  const createPlanId = useId();
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newRelease, setNewRelease] = useState("");

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [statusFilterOpen, setStatusFilterOpen] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>("updated");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");

  useEffect(() => {
    const saved = readStoredValue(VIEW_STORAGE_KEY);
    if (saved === "grid" || saved === "list") setViewMode(saved);
  }, []);

  function handleViewModeChange(next: "grid" | "list") {
    setViewMode(next);
    writeStoredValue(VIEW_STORAGE_KEY, next);
  }

  useEffect(() => {
    if (canCreate && searchParams.get("create") === "1") {
      setShowCreate(true);
    }
  }, [canCreate, searchParams]);

  const load = useCallback(async () => {
    const request = ++requestGeneration.current;
    const authority = getRequestAuthorityGeneration();
    const isLatest = () => request === requestGeneration.current;
    const isCurrent = () => isLatest() && isRequestAuthorityCurrent(authority);
    setRefreshing(true);
    let redirecting = false;
    try {
      if (!isRequestAuthorityCurrent(viewAuthority.current)) {
        invalidatePageCache(cacheKey);
        setPlans([]);
        setScopeUnconfirmed(true);
        setDeleteError(null);
      }
      // A session/workspace transition in progress cannot establish the current list.
      if (!actorId || !isRequestAuthorityCurrent(authority)) return null;
      // This is an authoritative recheck, not a shared pre-mutation in-flight read.
      const plansData = await listPlans(projectId, new AbortController().signal);
      if (!isCurrent()) return null;
      // A missing/malformed list is not evidence that this project has no plans.
      if (!Array.isArray(plansData) || plansData.some(row => !row || typeof row.id !== "string" || !UUID_RE.test(row.id) ||
          (row as PlanListItem & { projectId?: string }).projectId !== projectId ||
          typeof row.name !== "string" || (row.description !== null && typeof row.description !== "string") ||
          ![row.caseCount, row.runCount, row.passed, row.failed, row.blocked, row.skipped].every(count => Number.isSafeInteger(count) && count >= 0) ||
          (row.targetRelease !== null && typeof row.targetRelease !== "string") ||
          (row.ownerId !== null && (typeof row.ownerId !== "string" || !UUID_RE.test(row.ownerId))) ||
          typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) ||
          (row.runCount === 0
            ? row.lastRunAt !== null || [row.passed, row.failed, row.blocked, row.skipped].some(count => count !== 0)
            : typeof row.lastRunAt !== "string" || !Number.isFinite(Date.parse(row.lastRunAt)))) ||
          new Set(plansData.map(row => canonicalPlanId(row.id))).size !== plansData.length) throw new Error("Plan list unavailable");
      const verifiedPlans = plansData.map(row => ({ ...row, description: row.description ?? "" }));
      setPageCache(cacheKey, { plans: verifiedPlans, actorId, authority });
      viewAuthority.current = authority;
      setPlans(verifiedPlans);
      // Settled deletion feedback described the preceding verified inventory. A new
      // authoritative read retires it; reconcileMutation may publish a fresh receipt
      // for the currently pending deletion after this read completes.
      setDeleteError(null);
      setPlansFailed(false);
      setScopeUnconfirmed(false);
      return { plans: verifiedPlans, authority, request };
    } catch (error) {
      if (!isCurrent()) return null;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        // Do not keep rendering cached plans after the authoritative read denies access.
        redirecting = true;
        invalidatePageCache(cacheKey);
        setPlans([]);
        setDeleteError(null);
        setLoading(true);
        router.replace(error.status === 401 ? "/login" : "/projects");
      } else {
        setPlansFailed(true);
      }
      return null;
    } finally {
      // An obsolete local request must never unlock or overwrite its successor. But an
      // authority change alone can leave this very page mounted (e.g. a refused workspace
      // switch). In that case retire the old data and settle the UI without publishing
      // either response or cached rows under an unconfirmed context.
      if (isLatest()) {
        if (!isRequestAuthorityCurrent(authority)) {
          invalidatePageCache(cacheKey);
          setPlans([]);
          setPlansFailed(true);
          setScopeUnconfirmed(true);
          setDeleteError(null);
        }
        if (!redirecting) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    }
  }, [actorId, cacheKey, projectId, router]);

  useEffect(() => {
    mounted.current = true;
    const existing = cachedPlans(cacheKey, actorId);
    setPlans(existing?.plans ?? []);
    setLoading(!existing || existing.plans.length === 0);
    setPlansFailed(false);
    if (!actorId) {
      router.replace("/login");
      return;
    }
    void load();
    return () => { mounted.current = false; requestGeneration.current += 1; };
  }, [actorId, cacheKey, router, load]);

  function retireMutationScope() {
    if (!mounted.current) return;
    requestGeneration.current += 1;
    invalidatePageCache(cacheKey);
    setPlans([]);
    setPlansFailed(true);
    setScopeUnconfirmed(true);
    setDeleteError(null);
    setRefreshing(false);
    setLoading(false);
  }

  function beginMutation(): number | null {
    if (!actorId || mutationLocked.current || scopeUnconfirmed) return null;
    const authority = viewAuthority.current;
    if (!isRequestAuthorityCurrent(authority)) {
      retireMutationScope();
      return null;
    }
    mutationLocked.current = true;
    return authority;
  }

  function requireRecovery(next: MutationRecovery) {
    requestGeneration.current += 1;
    setRefreshing(false);
    mutationRecovery.current = next;
    setRecovery(next);
    // Do not allow an old SPA cache to hide a write whose outcome is still unknown.
    invalidatePageCache(cacheKey);
  }

  function clearRecovery() {
    mutationRecovery.current = null;
    mutationLocked.current = false;
    setRecovery(null);
  }

  async function reconcileMutation() {
    const pending = mutationRecovery.current;
    const fresh = await load();
    if (!mounted.current || !fresh || mutationRecovery.current !== pending) return;
    // Bind the review receipt to the read that actually supplied the inventory.
    if (fresh.request !== requestGeneration.current || fresh.authority !== viewAuthority.current) return;
    if (!isRequestAuthorityCurrent(fresh.authority)) {
      retireMutationScope();
      return;
    }
    if (pending?.kind === "create") {
      // A collection read cannot identify an unacknowledged creation by its mutable title.
      // Leave the draft locked until the person has examined the authoritative list.
      const rechecked: MutationRecovery = { kind: "create", recheckedAuthority: fresh.authority };
      mutationRecovery.current = rechecked;
      setRecovery(rechecked);
    } else if (pending?.kind === "delete") {
      const remaining = fresh.plans.find(plan => canonicalPlanId(plan.id) === canonicalPlanId(pending.id));
      const refusal = pending.refusal && isRequestAuthorityCurrent(pending.refusal.authority)
        ? `${pending.refusal.message} ` : "";
      setDeleteError(remaining
        ? `${refusal}“${remaining.name}” is still in the refreshed list. Review it before deciding whether to delete again.`
        : null);
      clearRecovery();
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!canCreate || !newName.trim()) return;
    const authority = beginMutation();
    if (authority === null) return;
    setCreating(true);
    setCreateError(null);
    let unlock = false;
    try {
      const name = newName.trim();
      const p = await createPlan(projectId, {
        name,
        description: newDesc.trim() || undefined,
        targetRelease: newRelease.trim() || undefined,
      });
      if (!mounted.current) return;
      if (!isRequestAuthorityCurrent(authority)) {
        retireMutationScope();
        requireRecovery({ kind: "create", recheckedAuthority: null });
        return;
      }
      const id = requireCreatedPlan(p, projectId, name);
      if (plans.some(plan => canonicalPlanId(plan.id) === canonicalPlanId(id))) throw new Error("Plan creation receipt refers to an existing plan");
      // Retire any earlier list read and cache before navigating to the acknowledged identity.
      requestGeneration.current += 1;
      invalidatePageCache(cacheKey);
      router.push(`/projects/${projectId}/plans/${id}`);
      router.refresh();
    } catch (err) {
      if (!mounted.current) return;
      if (!isRequestAuthorityCurrent(authority)) {
        retireMutationScope();
        requireRecovery({ kind: "create", recheckedAuthority: null });
      } else if (err instanceof ApiError && [400, 422].includes(err.status)) {
        // The server explicitly rejected validation; preserve the draft and allow correction.
        setCreateError(err.message);
        unlock = true;
      } else {
        requireRecovery({ kind: "create", recheckedAuthority: null });
      }
    } finally {
      if (mounted.current) {
        if (unlock) mutationLocked.current = false;
        setCreating(false);
      }
    }
  }

  async function handleDelete(plan: PlanListItem) {
    if (!canManagePlans || plansFailed || refreshing ||
        !plans.some(row => canonicalPlanId(row.id) === canonicalPlanId(plan.id)) || mutationLocked.current) return;
    if (!confirm(`Delete "${plan.name}"? Associated runs will not be deleted but will be unlinked.`)) return;
    const authority = beginMutation();
    if (authority === null) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deletePlan(plan.id);
      if (!mounted.current) return;
      if (!isRequestAuthorityCurrent(authority)) {
        retireMutationScope();
        requireRecovery({ kind: "delete", id: plan.id, name: plan.name });
        return;
      }
      requireRecovery({ kind: "delete", id: plan.id, name: plan.name });
      // Do not restore an old snapshot or infer a deletion from transport acknowledgement.
      await reconcileMutation();
    } catch (err) {
      if (!mounted.current) return;
      if (!isRequestAuthorityCurrent(authority)) {
        retireMutationScope();
        requireRecovery({ kind: "delete", id: plan.id, name: plan.name });
      } else if (err instanceof ApiError && [400, 422].includes(err.status)) {
        setDeleteError(err.message);
        mutationLocked.current = false;
      } else {
        const refusal = err instanceof ApiError && err.status === 403
          ? { message: err.message, authority } : undefined;
        requireRecovery({ kind: "delete", id: plan.id, name: plan.name, refusal });
        await reconcileMutation();
      }
    } finally {
      if (mounted.current) setDeleting(false);
    }
  }

  function confirmMutationRecovery(): boolean {
    const pending = mutationRecovery.current;
    if (pending?.kind !== "create" || pending.recheckedAuthority === null) return false;
    if (pending.recheckedAuthority !== viewAuthority.current || !isRequestAuthorityCurrent(pending.recheckedAuthority)) {
      retireMutationScope();
      requireRecovery({ kind: "create", recheckedAuthority: null });
      return false;
    }
    clearRecovery();
    return true;
  }

  const filteredPlans = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = plans.filter((plan) => {
      const matchesSearch =
        !query ||
        plan.name.toLowerCase().includes(query) ||
        plan.description.toLowerCase().includes(query);
      const matchesStatus = statusFilter === "all" || planStatus(plan) === statusFilter;
      return matchesSearch && matchesStatus;
    });
    const sorted = [...filtered];
    // Same four options, same tie-break logic as Projects' sortProjects() —
    // lastRunAt is this list's equivalent of a project's lastActivityAt.
    switch (sortBy) {
      case "name_asc":
        sorted.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case "name_desc":
        sorted.sort((a, b) => b.name.localeCompare(a.name));
        break;
      case "created":
        sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        break;
      case "updated":
      default:
        sorted.sort((a, b) => {
          const aTime = new Date(a.lastRunAt ?? a.createdAt).getTime();
          const bTime = new Date(b.lastRunAt ?? b.createdAt).getTime();
          return bTime - aTime;
        });
        break;
    }
    return sorted;
  }, [plans, searchQuery, statusFilter, sortBy]);

  const pagination = useListPagination(filteredPlans, `${searchQuery}|${statusFilter}|${sortBy}`);

  const hasActiveFilters = Boolean(searchQuery.trim() || statusFilter !== "all");
  const canReviewCreation = recovery?.kind === "create" && recovery.recheckedAuthority !== null &&
    !refreshing && !plansFailed && !scopeUnconfirmed;

  function clearFilters() {
    setSearchQuery("");
    setStatusFilter("all");
  }

  const activeCount = plans.filter((p) => planStatus(p) === "active").length;
  const draftCount = plans.filter((p) => planStatus(p) === "draft").length;
  const passRate = overallPassRate(plans);

  if (loading) {
    return <PageLoader variant="content" label="Loading plans…" />;
  }

  return (
    <ListWorkspaceLayout
      header={
        <PageHeader
          title="Test plans"
          subtitle="Organise test runs and track overall testing progress."
          breadcrumb={
            <Breadcrumbs
              items={[
                { label: "Projects", href: "/projects" },
                { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
                { label: "Test plans" },
              ]}
            />
          }
          actions={
            canCreate && !showCreate ? (
              <Button variant="primary" disabled={creating || deleting || Boolean(recovery)} onClick={() => setShowCreate(true)}>
                New test plan
              </Button>
            ) : undefined
          }
        />
      }
    >
      {recovery && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--error)]/20 bg-[var(--error-soft)] p-3 text-sm text-[var(--error-foreground)]">
          {recovery.kind === "create" ? (
            <div className="flex-1 space-y-1">
              <p>Couldn’t confirm whether the test plan was created. {canReviewCreation
                ? "Review the refreshed list. Open the intended plan if it was saved. A matching title or a missing result does not confirm the outcome. Only try again if you’ve verified it wasn’t saved; creating again may create a duplicate."
                : "Refresh test plans before trying again. Your draft is retained."}</p>
              {canReviewCreation && (
                <p>
                  Showing {pagination.pageItems.length} of {plans.length} refreshed plans.
                  {hasActiveFilters && " Search or status filters are active. Clear filters to inspect the full inventory."}
                  {pagination.totalPages > 1 && ` Page ${pagination.page} of ${pagination.totalPages} in this view. Use the plan list’s Previous and Next buttons to review other pages.`}
                </p>
              )}
            </div>
          ) : <p className="flex-1">{recovery.refusal && isRequestAuthorityCurrent(recovery.refusal.authority) ? `${recovery.refusal.message} ` : ""}Checking whether “{recovery.name}” was deleted. Refresh the list before making another change.</p>}
          {canReviewCreation ? (
            <>
              {hasActiveFilters && (
                <Button variant="secondary" type="button" onClick={clearFilters}>Clear filters to review all plans</Button>
              )}
              <Button variant="secondary" type="button" disabled={hasActiveFilters}
                onClick={() => { if (!hasActiveFilters) confirmMutationRecovery(); }}>I’ve checked; continue editing</Button>
            </>
          ) : <Button variant="secondary" type="button" disabled={refreshing || creating || deleting} onClick={() => void reconcileMutation()}>Refresh to check changes</Button>}
        </div>
      )}
      {/* Create form */}
      {deleteError && (
        <p role="alert" className="mb-3 rounded-lg border border-[var(--error)]/20 bg-[var(--error-soft)] p-3 text-sm text-[var(--error-foreground)]">
          {deleteError}
        </p>
      )}
      {canCreate && showCreate && (
        <Card className="p-5">
          <form onSubmit={handleCreate}>
            <h2 className="text-sm font-semibold text-[var(--foreground)] mb-4">Create Test Plan</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor={`${createPlanId}-name`}>Plan Name <span aria-hidden="true">*</span></FieldLabel>
                <Input
                  id={`${createPlanId}-name`}
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Sprint 12 Regression"
                  required
                  autoFocus
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${createPlanId}-description`}>Description</FieldLabel>
                <Input
                  id={`${createPlanId}-description`}
                  type="text"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Optional description"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${createPlanId}-release`}>Target Release</FieldLabel>
                <Input
                  id={`${createPlanId}-release`}
                  type="text"
                  value={newRelease}
                  onChange={(e) => setNewRelease(e.target.value)}
                  placeholder="e.g. v2.1.0"
                />
              </Field>
            </div>
            {createError && (
              <p role="alert" className="mt-3 rounded-lg border border-[var(--error)]/30 bg-[var(--error)]/10 px-3 py-2 text-sm text-[var(--error-foreground)]">
                {createError}
              </p>
            )}
            <div className="flex items-center gap-3 mt-4">
              <Button type="submit" disabled={creating || deleting || Boolean(recovery) || scopeUnconfirmed || !newName.trim()}>
                {creating ? "Creating..." : "Create Test Plan"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={creating || deleting || (Boolean(recovery) && !canReviewCreation)}
                onClick={() => { if (mutationRecovery.current && !confirmMutationRecovery()) return; setShowCreate(false); setNewName(""); setNewDesc(""); setNewRelease(""); setCreateError(null); }}
              >
                {recovery?.kind === "create" ? "Discard draft" : "Cancel"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {refreshing && !plansFailed && (
        <p role="status" className="text-sm text-[var(--muted)]">Refreshing previously loaded test plans…</p>
      )}
      {plansFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--error)]/20 bg-[var(--error-soft)] p-3 text-sm text-[var(--error-foreground)]">
          <p className="flex-1">
            Couldn’t load test plans. {scopeUnconfirmed && "Workspace access may have changed. Retry before using the plan list or creating a plan. "}
            {plans.length > 0 && "Showing previously loaded plans. "}
            {plans.length > 0 && canManagePlans && "Refresh before deleting a plan. "}
            {refreshing && "Refreshing…"}
          </p>
          <Button variant="secondary" onClick={() => void (recovery ? reconcileMutation() : load())} disabled={refreshing || creating || deleting}>
            Retry test plans
          </Button>
        </div>
      )}
      {plans.length === 0 ? (!plansFailed && (
        <EmptyStateBlock
          title="No test plans yet"
          description={
            canCreate
              ? "Create your first test plan to organize test runs and track progress."
              : "No test plans have been created for this project yet."
          }
          icon={<IconClipboardList size={48} stroke={1.25} className="text-[var(--ink-300)]" />}
          action={
            canCreate && !showCreate ? (
              <Button variant="primary" disabled={creating || deleting || Boolean(recovery)} onClick={() => setShowCreate(true)}>
                Create Test Plan
              </Button>
            ) : undefined
          }
          className="border border-dashed border-[var(--border)]"
        />
      )) : (
        <>
          {/* Stats row */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--foreground)]">{plans.length}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Total</div>
            </div>
            <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--status-pass-text)]">{activeCount}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Active</div>
            </div>
            <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
              <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--muted)]">{draftCount}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Draft</div>
            </div>
            <div className="flex-1" />
            <div className="flex items-center gap-2 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--status-pass-dot)" }} />
              <div>
                <div className="text-[13px] font-semibold leading-tight text-[var(--foreground)]">{passRate !== null ? `${passRate}%` : "—"}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Overall pass rate</div>
              </div>
            </div>
          </div>

          {/* Toolbar */}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <label className="flex h-[30px] min-w-[200px] max-w-[280px] flex-1 items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--muted-soft)] transition-colors focus-within:border-[var(--brand-primary)]">
              <IconSearch size={13} stroke={1.75} className="shrink-0" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search plans..."
                className="min-w-0 flex-1 bg-transparent text-[var(--foreground)] outline-none focus-visible:outline-none placeholder:text-[var(--muted-soft)]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="shrink-0 cursor-pointer rounded-full p-0.5 text-[var(--muted-soft)] transition-colors hover:bg-[var(--surface-secondary)] hover:text-[var(--foreground)]"
                >
                  <IconX size={12} stroke={2} />
                </button>
              )}
            </label>
            <button
              type="button"
              onClick={() => setStatusFilterOpen((v) => !v)}
              className="flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[6px] border px-3 text-[12px] font-medium transition-colors"
              style={
                statusFilter !== "all"
                  ? { borderColor: "var(--brand-primary)", color: "var(--accent-light)", background: "var(--brand-soft)" }
                  : { borderColor: "var(--border)", color: "var(--muted)", background: "var(--surface)" }
              }
            >
              <IconFilter size={13} stroke={1.75} />
              Status
              {statusFilter !== "all" && (
                <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[var(--brand-primary)] text-[9px] font-semibold text-white">1</span>
              )}
            </button>
            <PlanSortMenu sortBy={sortBy} onSortChange={setSortBy} />
            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="flex h-[30px] shrink-0 items-center rounded-[6px] border border-[var(--border)] px-3 text-[12px] font-medium text-[var(--muted)] hover:bg-[var(--surface-secondary)]"
              >
                Clear all
              </button>
            )}
            <div className="flex-1" />
            <div className="flex items-center gap-0.5 rounded-[6px] bg-[var(--surface-secondary)] p-[3px]">
              <button
                type="button"
                onClick={() => handleViewModeChange("grid")}
                aria-label="Grid view"
                aria-pressed={viewMode === "grid"}
                className="flex h-[26px] w-7 cursor-pointer items-center justify-center rounded-[4px] transition-colors"
                style={{ background: viewMode === "grid" ? "var(--surface)" : "transparent", color: viewMode === "grid" ? "var(--brand-primary)" : "var(--muted-soft)" }}
              >
                <IconLayoutGrid size={15} stroke={1.75} />
              </button>
              <button
                type="button"
                onClick={() => handleViewModeChange("list")}
                aria-label="List view"
                aria-pressed={viewMode === "list"}
                className="flex h-[26px] w-7 cursor-pointer items-center justify-center rounded-[4px] transition-colors"
                style={{ background: viewMode === "list" ? "var(--surface)" : "transparent", color: viewMode === "list" ? "var(--brand-primary)" : "var(--muted-soft)" }}
              >
                <IconList size={15} stroke={1.75} />
              </button>
            </div>
          </div>

          {/* Status filter chips */}
          {statusFilterOpen && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {(["all", "active", "draft"] as StatusFilter[]).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setStatusFilter(option)}
                  className="cursor-pointer rounded-full border px-3 py-[3px] text-[11.5px] font-medium capitalize transition-colors"
                  style={
                    statusFilter === option
                      ? { borderColor: "var(--brand-primary)", color: "var(--accent-light)", background: "var(--brand-soft)" }
                      : { borderColor: "var(--border)", color: "var(--muted)" }
                  }
                >
                  {option}
                </button>
              ))}
            </div>
          )}

          {/* Plan cards */}
          {filteredPlans.length === 0 ? (
            <div className="mt-6 flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border)] py-14 text-center">
              <p className="text-[14px] font-medium text-[var(--foreground)]">No test plans found</p>
              <p className="text-[13px] text-[var(--muted-soft)]">Try adjusting your search or filters.</p>
              <button
                type="button"
                onClick={clearFilters}
                className="flex cursor-pointer items-center gap-1 text-[12px] font-medium text-[var(--accent-light)] hover:underline"
              >
                <IconX size={12} stroke={2} />
                Clear filters
              </button>
            </div>
          ) : (
            <div
              className={
                viewMode === "grid"
                  ? "mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2"
                  : "mt-4 flex flex-col gap-3"
              }
            >
              {pagination.pageItems.map((plan) => (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  projectId={projectId}
                  ownerName={plan.ownerId ? ownerNames[plan.ownerId] ?? null : null}
                  canManage={canManagePlans && !plansFailed && !refreshing && !creating && !deleting && !recovery}
                  onDelete={handleDelete}
                />
              ))}
            </div>
          )}

          <ListPagination
            testId="plans-pagination"
            noun="plans"
            page={pagination.page}
            pageSize={pagination.pageSize}
            totalPages={pagination.totalPages}
            totalItems={pagination.totalItems}
            onPageChange={pagination.setPage}
            onPageSizeChange={pagination.setPageSize}
          />
        </>
      )}
    </ListWorkspaceLayout>
  );
}
