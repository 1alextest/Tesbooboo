"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { IconLock } from "@tabler/icons-react";
import {
  getWorkspaceActivitySummary,
  listWorkspaceActivity,
  listWorkspaceMembers,
  type ActivitySummary,
  type WorkspaceActivityLogItem,
} from "@/lib/api";
import { EmptyStateBlock, PageLoader, Select } from "@/components/ui";
import { PageHeader, StandardPageLayout, Breadcrumbs } from "@/components/workflows";
import {
  ActivityFeed,
  ActivityFilters,
  ActivitySummaryPanel,
  groupByDate,
  sinceFor,
} from "@/components/activity/activityShared";
import { useAppData } from "@/components/app/AppDataProvider";

const TYPE_FILTERS = [
  { value: "", label: "All types" },
  { value: "project", label: "Projects" },
  { value: "project_member,workspace_member", label: "Team members" },
  { value: "invitation", label: "Invitations" },
  { value: "testcase", label: "Test cases" },
  { value: "suite", label: "Suites" },
  { value: "plan", label: "Test plans" },
  { value: "cycle", label: "Test runs" },
  { value: "bug", label: "Bugs" },
  { value: "knowledge_folder,knowledge_document,knowledge_file", label: "Knowledge base" },
] as const;

function normalizeRole(role: string | undefined): "owner" | "manager" | "qa_engineer" {
  const n = (role ?? "").trim().toLowerCase().replace(/-/g, "_").replace(/ /g, "_");
  if (n === "owner") return "owner";
  if (n === "manager" || n === "admin" || n === "test_manager") return "manager";
  return "qa_engineer";
}

const PAGE_SIZE = 30;

export default function WorkspaceActivityPage() {
  const router = useRouter();
  const { currentUser, workspace, projects } = useAppData();

  const [checkingAccess, setCheckingAccess] = useState(true);
  const [allowed, setAllowed] = useState(false);

  const [members, setMembers] = useState<{ userId: string; name: string; email: string }[]>([]);
  const [summary, setSummary] = useState<ActivitySummary | null>(null);
  const [activities, setActivities] = useState<WorkspaceActivityLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<"initial" | "more" | null>(null);
  const requestVersion = useRef(0);
  const [offset, setOffset] = useState(0);

  const [typeFilter, setTypeFilter] = useState("");
  const [actorFilter, setActorFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [search, setSearch] = useState("");
  const [searchInput, setSearchInput] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchActivities = useCallback(
    async (reset: boolean, currentOffset: number) => {
      const version = ++requestVersion.current;
      setLoadError(null);
      if (reset) setLoading(true);
      else setLoadingMore(true);
      try {
        const res = await listWorkspaceActivity({
          limit: PAGE_SIZE,
          offset: currentOffset,
          entityType: typeFilter || undefined,
          actorId: actorFilter || undefined,
          projectId: projectFilter || undefined,
          search: search || undefined,
          since: sinceFor(dateFilter),
        });
        if (version !== requestVersion.current) return;
        setActivities((prev) => (reset ? res.list : [...prev, ...res.list]));
        setTotal(res.total);
        setOffset(currentOffset + res.list.length);
      } catch {
        if (version === requestVersion.current) setLoadError(reset ? "initial" : "more");
      } finally {
        if (version === requestVersion.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [typeFilter, actorFilter, projectFilter, search, dateFilter]
  );

  useEffect(() => {
    if (!currentUser) {
      router.replace("/login");
      return;
    }
    // workspace/projects are already resolved by AppDataProvider by the time this page mounts — only
    // the owner-only member list and activity summary still need their own fetch here.
    const isOwner = normalizeRole(workspace?.role) === "owner";
    setAllowed(isOwner);
    if (isOwner) {
      listWorkspaceMembers()
        .then((list) => setMembers(list))
        .catch(() => setMembers([]));
      getWorkspaceActivitySummary()
        .then((s) => setSummary(s))
        .catch(() => setSummary(null));
    }
    setCheckingAccess(false);
  }, [router, currentUser, workspace]);

  useEffect(() => {
    if (!allowed) return;
    fetchActivities(true, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, typeFilter, actorFilter, projectFilter, search, dateFilter]);

  const hasMore = activities.length < total;
  const hasFilters = Boolean(typeFilter || actorFilter || projectFilter || dateFilter || search);
  const clearFilters = () => {
    setTypeFilter(""); setActorFilter(""); setProjectFilter(""); setDateFilter(""); setSearchInput(""); setSearch("");
  };
  const groups = useMemo(() => groupByDate(activities), [activities]);

  const breadcrumb = (
    <Breadcrumbs
      items={[
        { label: workspace?.name || "Workspace", href: "/dashboard" },
        { label: "Activity" },
      ]}
    />
  );

  if (checkingAccess) {
    return <PageLoader variant="screen" />;
  }

  if (!allowed) {
    return (
      <StandardPageLayout
        header={<PageHeader title="Activity" subtitle="Workspace-wide activity across every project" breadcrumb={breadcrumb} />}
      >
        <EmptyStateBlock
          title="Owner access required"
          description="Only the workspace owner can view the workspace-wide activity feed. Ask your workspace owner if you need visibility into this."
          icon={<IconLock size={28} stroke={1.5} />}
        />
      </StandardPageLayout>
    );
  }

  return (
    <StandardPageLayout
      header={
        <PageHeader
          title="Activity"
          subtitle="A full audit log of every project, membership, and invitation change across the workspace — who did what and when."
          breadcrumb={breadcrumb}
        />
      }
    >
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_280px]">
        <div className="min-w-0 space-y-6">
          <ActivityFilters typeOptions={TYPE_FILTERS} {...{ typeFilter, setTypeFilter, actorFilter, setActorFilter, members, dateFilter, setDateFilter, searchInput, setSearchInput }}
            projectControl={(
              <div className="w-[150px]">
                <Select value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
                  <option value="">All projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          />
          <ActivityFeed {...{ loading, loadError, groups, hasFilters, hasMore, loadingMore, clearFilters }}
            onRetry={() => fetchActivities(true, 0)} onLoadMore={() => fetchActivities(false, offset)}
            emptyDescription="Actions like creating projects, adding team members, and sending invitations will appear here."
          />
        </div>

        <div className="lg:sticky lg:top-6">
          <ActivitySummaryPanel summary={summary} />
        </div>
      </div>
    </StandardPageLayout>
  );
}
