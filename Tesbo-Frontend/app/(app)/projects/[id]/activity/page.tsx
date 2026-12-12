"use client";

import { useRouter } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import {
  getActivitySummary,
  listActivity,
  type ActivitySummary,
  type ActivityLogItem,
} from "@/lib/api";
import { PageHeader, StandardPageLayout, Breadcrumbs } from "@/components/workflows";
import {
  ActivityFeed,
  ActivityFilters,
  ActivitySummaryPanel,
  groupByDate,
  sinceFor,
} from "@/components/activity/activityShared";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
import { getPageCache, setPageCache } from "@/lib/pageDataCache";

interface ActivityPageData {
  summary: ActivitySummary | null;
  activities: ActivityLogItem[];
  total: number;
  offset: number;
}

const TYPE_FILTERS = [
  { value: "", label: "All types" },
  { value: "testcase", label: "Test cases" },
  { value: "suite", label: "Suites" },
  { value: "plan", label: "Test plans" },
  { value: "cycle", label: "Test runs" },
  { value: "bug", label: "Bugs" },
  { value: "knowledge_folder,knowledge_document,knowledge_file", label: "Knowledge base" },
  { value: "custom_field_definition", label: "Custom fields" },
] as const;

const PAGE_SIZE = 30;

export default function ActivityPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.id as string;
  const { currentUser } = useAppData();
  const { project, projectMembers: members } = useProjectData();

  const cacheKey = `activity:${projectId}`;
  const cached = getPageCache<ActivityPageData>(cacheKey);

  const [summary, setSummary] = useState<ActivitySummary | null>(cached?.summary ?? null);
  const [activities, setActivities] = useState<ActivityLogItem[]>(cached?.activities ?? []);
  const [total, setTotal] = useState(cached?.total ?? 0);
  // Only the true first visit to this project's activity feed has no cache to seed from — every
  // later visit renders the last-known default (unfiltered) view immediately while the effects
  // below revalidate it in the background, instead of blocking behind a spinner on every click.
  const [loading, setLoading] = useState(!cached);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<"initial" | "more" | null>(null);
  const requestVersion = useRef(0);
  const resetPending = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [offset, setOffset] = useState(cached?.offset ?? 0);

  const [typeFilter, setTypeFilter] = useState("");
  const [actorFilter, setActorFilter] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [search, setSearch] = useState("");
  const [searchInput, setSearchInput] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchActivities = useCallback(
    // `silent` is set only by the cache-hit path below: state was already seeded from cache and
    // `loading` is already false, so this revalidation fetch must not flip it back to true and
    // re-show the spinner over data the user can already see.
    async (reset: boolean, currentOffset: number, options?: { silent?: boolean }) => {
      // A page offset is only valid after the replacement first page has settled.
      if (!reset && resetPending.current) return;
      if (reset) {
        resetPending.current = true;
        setRefreshing(true);
      }
      const version = ++requestVersion.current;
      setLoadError(null);
      if (reset) {
        if (!options?.silent) setLoading(true);
      } else {
        setLoadingMore(true);
      }
      try {
        const res = await listActivity(projectId, {
          limit: PAGE_SIZE,
          offset: currentOffset,
          entityType: typeFilter || undefined,
          actorId: actorFilter || undefined,
          search: search || undefined,
          since: sinceFor(dateFilter),
        });
        if (version !== requestVersion.current) return;
        setActivities((prev) => (reset ? res.list : [...prev, ...res.list]));
        setTotal(res.total);
        setOffset(currentOffset + res.list.length);
        // Only the default (unfiltered, first-page) view is cached — a filtered search or a
        // "load more" page must never overwrite what a bare revisit to this page should show.
        if (reset && currentOffset === 0 && !typeFilter && !actorFilter && !search && !dateFilter) {
          const existing = getPageCache<ActivityPageData>(cacheKey);
          setPageCache<ActivityPageData>(cacheKey, {
            summary: existing?.summary ?? null,
            activities: res.list,
            total: res.total,
            offset: res.list.length,
          });
        }
      } catch {
        if (version === requestVersion.current) setLoadError(reset ? "initial" : "more");
      } finally {
        if (version === requestVersion.current) {
          resetPending.current = false;
          setRefreshing(false);
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [projectId, typeFilter, actorFilter, search, dateFilter, cacheKey]
  );

  useEffect(() => {
    if (!currentUser) {
      router.replace("/login");
      return;
    }
    getActivitySummary(projectId)
      .then((s) => {
        setSummary(s);
        // The summary isn't filter-dependent, so it can always be merged into whatever
        // activities/total/offset the other effect below has already cached.
        const existing = getPageCache<ActivityPageData>(cacheKey);
        setPageCache<ActivityPageData>(cacheKey, {
          summary: s,
          activities: existing?.activities ?? [],
          total: existing?.total ?? 0,
          offset: existing?.offset ?? 0,
        });
      })
      .catch(() => setSummary(null));
  }, [projectId, router, currentUser, cacheKey]);

  useEffect(() => {
    // A cache hit only applies to the default (unfiltered) view — the same view seeded into
    // state above — so a filter change always falls through to the normal fetch-and-spin path.
    const isDefaultView = !typeFilter && !actorFilter && !search && !dateFilter;
    if (isDefaultView) {
      const existing = getPageCache<ActivityPageData>(cacheKey);
      if (existing) {
        setSummary(existing.summary);
        setActivities(existing.activities);
        setTotal(existing.total);
        setOffset(existing.offset);
        setLoading(false);
        fetchActivities(true, 0, { silent: true });
        return;
      }
    }
    fetchActivities(true, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, typeFilter, actorFilter, search, dateFilter]);

  const hasMore = activities.length < total;
  const hasFilters = Boolean(typeFilter || actorFilter || dateFilter || search);
  const clearFilters = () => {
    setTypeFilter(""); setActorFilter(""); setDateFilter(""); setSearchInput(""); setSearch("");
  };
  const groups = useMemo(() => groupByDate(activities), [activities]);
  const projectName = (project.name as string) ?? "";

  const breadcrumb = (
    <Breadcrumbs
      items={[
        { label: "Projects", href: "/projects" },
        { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
        { label: "Activity" },
      ]}
    />
  );

  return (
    <StandardPageLayout
      header={
        <PageHeader
          title="Activity"
          subtitle="A full audit log of all actions taken across this project — who did what and when."
          breadcrumb={breadcrumb}
        />
      }
    >
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_280px]">
        <div className="min-w-0 space-y-6">
          <ActivityFilters typeOptions={TYPE_FILTERS} {...{ typeFilter, setTypeFilter, actorFilter, setActorFilter, members, dateFilter, setDateFilter, searchInput, setSearchInput }}
          />
          <ActivityFeed {...{ loading, loadError, groups, hasFilters, hasMore, loadingMore, clearFilters }} refreshing={refreshing}
            onRetry={() => fetchActivities(true, 0)} onLoadMore={() => fetchActivities(false, offset)}
            emptyDescription="Actions like creating test cases, updating suites, and Zyra AI actions will appear here."
          />
        </div>

        <div className="lg:sticky lg:top-6">
          <ActivitySummaryPanel summary={summary} />
        </div>
      </div>
    </StandardPageLayout>
  );
}
