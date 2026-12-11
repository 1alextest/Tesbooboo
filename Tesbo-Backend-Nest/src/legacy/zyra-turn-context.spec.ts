import { ZyraTurnTraceRecorder, type ZyraOnStage } from "./zyra-turn-trace";
import { LegacyService } from "./legacy.service";
import type { DatabaseService } from "../database/database.service";
import type { EmailService } from "../auth/email.service";
import type { PasswordService } from "../auth/password.service";
import type { AppConfigService } from "../config/app-config.service";
import type { StorageService } from "../storage/storage.service";
import type { RagIngestionService } from "../rag/rag-ingestion.service";
import type { RagRetrievalService } from "../rag/rag-retrieval.service";
import type { IntegrationSyncService } from "../integration-sync/integration-sync.service";
import type { ApiTokenService } from "../auth/api-token.service";
import type { PlanLimitsService } from "../plan-limits/plan-limits.service";
import type { CustomFieldsService } from "../custom-fields/custom-fields.service";
import type { CustomTagsService } from "../custom-tags/custom-tags.service";
import { RequestCacheService } from "../request-cache/request-cache.service";
import { ProjectLookupService } from "../request-cache/project-lookup.service";
import type { KbExtractionRunnerService } from "./kb-extraction-runner.service";
import { SuitesCacheService } from "../cache/suites-cache.service";
import { TestcasesListCacheService } from "../cache/testcases-list-cache.service";
import { ProjectOverviewCacheService } from "../cache/project-overview-cache.service";
import type Redis from "ioredis";

process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

/*
 * Carrying a chat turn's sources into the next turn (ZyraTurnContextRefs).
 *
 * The defect: every lookup a Zyra chat turn makes is keyed on that turn's own message text. A user
 * asks about the hotel-booking ticket, Zyra identifies it and offers to generate test cases; the user
 * replies "yes". "yes" resolves no ticket, so the ticket is absent from the generation prompt, and
 * sanitizeZyraSourceRefs — correctly — drops every draft's citation of a label this turn was never
 * shown. The drafts render "No specific source cited".
 *
 * The fix merges the previous turn's resolved sources (re-fetched by reference, project-scoped) into
 * the current turn's, so the citation index contains the ticket again. The sanitizer is untouched.
 */
function makeLegacy(query: jest.Mock = jest.fn(() => Promise.resolve({ rows: [] })), retrieval: Partial<RagRetrievalService> = {}): LegacyService {
  const db = { query } as unknown as DatabaseService;
  const requestCache = new RequestCacheService({} as unknown as AppConfigService);
  const suitesCache = new SuitesCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  const testcasesListCache = new TestcasesListCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  const projectOverviewCache = new ProjectOverviewCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  return new LegacyService(
    db,
    {} as unknown as EmailService,
    {} as unknown as PasswordService,
    {} as unknown as AppConfigService,
    {} as unknown as StorageService,
    {} as unknown as RagIngestionService,
    retrieval as RagRetrievalService,
    {} as unknown as IntegrationSyncService,
    {} as unknown as ApiTokenService,
    {} as unknown as PlanLimitsService,
    requestCache,
    new ProjectLookupService(db, requestCache),
    {} as unknown as KbExtractionRunnerService,
    suitesCache,
    testcasesListCache,
    projectOverviewCache,
    {} as unknown as CustomFieldsService,
    {} as unknown as CustomTagsService
  );
}

type KnowledgeItem = { title: string; content: string; citation?: { sourceType: "document" | "file"; sourceId: string; versionId?: string } };
type Bug = { id: string; title: string; description: string; status: string; priority: string };
type Confidence = "none" | "weak" | "strong";
type Sources = {
  jiraIssueKeys: string[];
  jira: Array<{ key: string; summary: string; description: string }>;
  knowledge: KnowledgeItem[];
  knowledgeConfidence: Confidence;
  bugs: Bug[];
};
type Refs = {
  jiraIssueKeys: string[];
  jiraKeys: string[];
  knowledge: Array<{ sourceType: "document" | "file"; sourceId: string }>;
  knowledgeConfidence: Confidence;
  bugIds: string[];
};
type SourceRef = { type: string; id: string; title: string };

type Statics = {
  emitZyraContextSteps: (onStage: ZyraOnStage, capabilities: { knowledgeBase: boolean }, gathered: {
    knowledge: KnowledgeItem[]; jira: []; existingTestcases: []; bugs: []
  }) => void;
  dedupeZyraKnowledgeItems: (items: KnowledgeItem[]) => KnowledgeItem[];
  zyraScopeRetrievedKnowledge: (namedTickets: KnowledgeItem[], retrieved: KnowledgeItem[]) => KnowledgeItem[];
  zyraSelectTurnKnowledge: (resolved: KnowledgeItem[], fallback: KnowledgeItem[]) => { knowledge: KnowledgeItem[]; usedRecencyFallback: boolean };
  mergeZyraTurnSources: (own: Sources, carried: Sources, carryFocus?: boolean) => Sources;
  normalizeZyraContextRefs: (raw: unknown) => Refs | null;
  zyraContextRefsFor: (sources: Sources) => Refs;
  sanitizeZyraSourceRefs: (rawRefs: unknown, knownRefs: Map<string, SourceRef>) => SourceRef[];
};
type Internals = {
  zyraSourceRefIndex: (input: { knowledge: KnowledgeItem[]; jira: Sources["jira"]; existingTestcases: Array<{ externalId: string; title: string }>; bugs?: Bug[] }) => Map<string, SourceRef>;
  zyraResolveContextRefs: (projectId: string, refs: Refs | null, kbEnabled: boolean) => Promise<Sources>;
  zyraPriorTurnContextRefs: (projectId: string, sessionId: string) => Promise<Refs | null>;
  zyraGenerationContext: (projectId: string, message: string, jiraIssueKeys: string[], capabilities: { knowledgeBase: boolean }, refs: Refs) => Promise<Pick<Sources, "knowledge" | "knowledgeConfidence" | "jira" | "bugs">>;
  knowledgeSnapshot: () => Promise<KnowledgeItem[]>;
  knowledgeFolderSnapshot: () => Promise<KnowledgeItem[]>;
  knowledgeTicketSnapshot: () => Promise<KnowledgeItem[]>;
  knowledgeTicketCatalogue: () => Promise<KnowledgeItem[]>;
  existingTestcaseSnapshot: () => Promise<unknown[]>;
  projectSuiteSummaries: () => Promise<unknown[]>;
  relevantJiraSnapshot: () => Promise<Sources["jira"]>;
  bugsSnapshot: () => Promise<Bug[]>;
  zyraProjectCapabilities: () => Promise<{ knowledgeBase: boolean }>;
  zyraTicketScope: (projectId: string, message: string, plan: { requestedCount: number; testcaseRange: string }, confidence: Confidence) => Promise<unknown>;
  zyraDynamicTaskPrompt: (input: Record<string, unknown>) => string;
};

const statics = () => LegacyService as unknown as Statics;
const internals = (svc: LegacyService) => svc as unknown as Internals;

const none = (): Sources => ({ jiraIssueKeys: [], jira: [], knowledge: [], knowledgeConfidence: "none", bugs: [] });
const ticket = (key: string, summary = `${key} summary`) => ({ key, summary, description: "" });
const doc = (id: string, title = `Doc ${id}`): KnowledgeItem => ({ title, content: "...", citation: { sourceType: "document", sourceId: id } });
const bug = (id: string): Bug => ({ id, title: `Bug ${id}`, description: "", status: "Open", priority: "" });

describe("Zyra turn context carry-over", () => {
  it("keeps duplicate titles distinct by typed native ID in live and saved traces, without copying source bodies", () => {
    const first = "4fc62be4-57d2-4777-9502-34de8a727f12";
    const second = "e75aa502-c4d9-4ef2-b3eb-d9adb4fb9097";
    const versionId = "57b40a11-77d1-4552-9f35-f68144db1902";
    const title = "Session policy";
    const exact = { ...doc(first, title), citation: { sourceType: "document" as const, sourceId: first, versionId } };
    const file = { title, content: "Attachment", citation: { sourceType: "file" as const, sourceId: first } };
    const knowledge = statics().dedupeZyraKnowledgeItems([
      exact, doc(second, title), exact, file, { title: "Folder heading", content: "" }, doc("invalid", "Bad ref")
    ]);
    const stage = jest.fn();
    const recorder = new ZyraTurnTraceRecorder(stage);
    const gathered: Parameters<Statics["emitZyraContextSteps"]>[2] = { knowledge, jira: [], existingTestcases: [], bugs: [] };
    statics().emitZyraContextSteps(recorder.onStage, { knowledgeBase: true }, gathered);
    const meta = { items: [
      { title, sourceType: "document", sourceId: first, versionId },
      { title, sourceType: "document", sourceId: second },
      { title, sourceType: "file", sourceId: first },
      { title: "Folder heading" }, { title: "Bad ref" }
    ], count: 5 };
    expect(stage).toHaveBeenCalledWith("context:knowledge", meta, undefined);
    expect(recorder.finish().steps[0].meta).toEqual(meta);
    statics().emitZyraContextSteps(stage, { knowledgeBase: false }, gathered);
    expect(stage).toHaveBeenCalledWith("context:knowledge", { skipped: true, reason: expect.any(String) });
    const malformed = [
      { ...exact, citation: { ...exact.citation, versionId: "broken" } },
      { ...file, citation: { ...file.citation, versionId } }
    ];
    statics().emitZyraContextSteps(stage, { knowledgeBase: true }, { ...gathered, knowledge: malformed });
    expect(stage).toHaveBeenCalledWith("context:knowledge", { items: [{ title }, { title }], count: 2 });
  });

  describe("regression: a follow-up keeps the ticket the previous turn identified", () => {
    const hotelTicket = ticket("HBP-4", "Hotel Details & Room Selection");

    it("without carry-over, a draft citing the ticket loses its citation (the reported defect)", () => {
      // What a "yes" turn resolved on its own before the fix: nothing.
      const own = none();
      const index = internals(makeLegacy()).zyraSourceRefIndex({ knowledge: own.knowledge, jira: own.jira, existingTestcases: [], bugs: own.bugs });
      expect(statics().sanitizeZyraSourceRefs(["HBP-4"], index)).toEqual([]);
    });

    it("with the previous turn's sources merged in, the same citation resolves to the ticket", () => {
      const merged = statics().mergeZyraTurnSources(none(), { ...none(), jira: [hotelTicket] });
      const index = internals(makeLegacy()).zyraSourceRefIndex({ knowledge: merged.knowledge, jira: merged.jira, existingTestcases: [], bugs: merged.bugs });
      expect(statics().sanitizeZyraSourceRefs(["HBP-4"], index)).toEqual([
        { type: "jira_ticket", id: "HBP-4", title: "Hotel Details & Room Selection" }
      ]);
    });

    it("still drops a label neither turn resolved — carry-over never widens citations beyond real sources", () => {
      const merged = statics().mergeZyraTurnSources(none(), { ...none(), jira: [hotelTicket] });
      const index = internals(makeLegacy()).zyraSourceRefIndex({ knowledge: merged.knowledge, jira: merged.jira, existingTestcases: [] });
      expect(statics().sanitizeZyraSourceRefs(["HBP-99"], index)).toEqual([]);
    });
  });

  describe("zyraScopeRetrievedKnowledge", () => {
    it("keeps named tickets and ordinary supporting documents but rejects sibling ticket search hits", () => {
      const named = doc("named", "ABC-1: Leave approval");
      const sibling = doc("sibling", "ABC-2: Payroll export");
      const support = doc("support", "General leave policy");
      const second = doc("second", "OTHER-9: Related named ticket");
      expect(statics().zyraScopeRetrievedKnowledge([named, second], [sibling, support, named, second]))
        .toEqual([support, named, second]);
    });

    it("preserves relevance results when the request resolves no explicit ticket", () => {
      const retrieved = [doc("one", "ABC-1: Leave"), doc("two", "ABC-2: Payroll")];
      expect(statics().zyraScopeRetrievedKnowledge([], retrieved)).toEqual(retrieved);
    });
  });

  describe("zyraSelectTurnKnowledge", () => {
    it("does not duplicate a named document or add an unrelated recency document", () => {
      const named = doc("named", "ABC-1: Leave policy");
      const unrelated = doc("other", "ABC-2: Payroll export");
      expect(statics().zyraSelectTurnKnowledge([named], [named, unrelated])).toEqual({
        knowledge: [named], usedRecencyFallback: false
      });
    });

    it("preserves multiple resolved documents and their order instead of widening a carried or broad scope", () => {
      const resolved = [doc("two"), doc("one")];
      expect(statics().zyraSelectTurnKnowledge(resolved, [doc("one"), doc("extra")])).toEqual({
        knowledge: resolved, usedRecencyFallback: false
      });
    });

    it("uses a deduplicated recency fallback only when nothing resolved", () => {
      const recent = doc("recent");
      expect(statics().zyraSelectTurnKnowledge([], [recent, recent])).toEqual({
        knowledge: [recent], usedRecencyFallback: true
      });
      expect(statics().zyraSelectTurnKnowledge([], [])).toEqual({ knowledge: [], usedRecencyFallback: false });
    });
  });

  describe("mergeZyraTurnSources", () => {
    it("returns exactly the turn's own sources when nothing is carried", () => {
      const own: Sources = {
        jiraIssueKeys: ["ABC-1"],
        jira: [ticket("ABC-1")],
        knowledge: [doc("d1"), doc("d1")], // own duplicates are left exactly as gathered
        knowledgeConfidence: "weak",
        bugs: [bug("b1")]
      };
      expect(statics().mergeZyraTurnSources(own, none())).toEqual(own);
    });

    it("keeps the message's own tickets first and never displaces them", () => {
      const own = { ...none(), jira: [ticket("NEW-1"), ticket("NEW-2")] };
      const carried = { ...none(), jira: [ticket("OLD-1"), ticket("NEW-1")] };
      expect(statics().mergeZyraTurnSources(own, carried).jira.map((t) => t.key)).toEqual(["NEW-1", "NEW-2", "OLD-1"]);
    });

    it("fills only the remaining room up to 8, so older subjects age out as new ones arrive", () => {
      const own = { ...none(), jira: Array.from({ length: 6 }, (_, i) => ticket(`NEW-${i}`)) };
      const carried = { ...none(), jira: Array.from({ length: 5 }, (_, i) => ticket(`OLD-${i}`)) };
      const keys = statics().mergeZyraTurnSources(own, carried).jira.map((t) => t.key);
      expect(keys).toHaveLength(8);
      expect(keys.slice(0, 6)).toEqual(own.jira.map((t) => t.key));
      expect(keys.slice(6)).toEqual(["OLD-0", "OLD-1"]);
    });

    it("carries explicitly referenced keys, so a follow-up still links the drafted testcase to the ticket", () => {
      const merged = statics().mergeZyraTurnSources(none(), { ...none(), jiraIssueKeys: ["HBP-4"], jira: [ticket("HBP-4")] });
      expect(merged.jiraIssueKeys).toEqual(["HBP-4"]);
    });

    it("a key typed in THIS message leads the explicit list", () => {
      const merged = statics().mergeZyraTurnSources({ ...none(), jiraIssueKeys: ["NEW-7"] }, { ...none(), jiraIssueKeys: ["HBP-4"] });
      expect(merged.jiraIssueKeys).toEqual(["NEW-7", "HBP-4"]);
    });

    it("ranks carried knowledge ahead of the follow-up's own weaker matches and takes its confidence", () => {
      const own = { ...none(), knowledge: [doc("noise")], knowledgeConfidence: "weak" as const };
      const carried = { ...none(), knowledge: [doc("spec")], knowledgeConfidence: "strong" as const };
      const merged = statics().mergeZyraTurnSources(own, carried);
      expect(merged.knowledge.map((k) => k.citation?.sourceId)).toEqual(["spec", "noise"]);
      expect(merged.knowledgeConfidence).toBe("strong");
    });

    it("keeps its own knowledge first, and its own confidence, when the carried set is not stronger", () => {
      const own = { ...none(), knowledge: [doc("fresh")], knowledgeConfidence: "strong" as const };
      const carried = { ...none(), knowledge: [doc("older")], knowledgeConfidence: "weak" as const };
      const merged = statics().mergeZyraTurnSources(own, carried);
      expect(merged.knowledge.map((k) => k.citation?.sourceId)).toEqual(["fresh", "older"]);
      expect(merged.knowledgeConfidence).toBe("strong");
    });

    it("does not raise confidence when every carried document was already found by this turn", () => {
      const own = { ...none(), knowledge: [doc("d1")], knowledgeConfidence: "weak" as const };
      const carried = { ...none(), knowledge: [doc("d1")], knowledgeConfidence: "strong" as const };
      const merged = statics().mergeZyraTurnSources(own, carried);
      expect(merged.knowledge).toHaveLength(1);
      expect(merged.knowledgeConfidence).toBe("weak");
    });

    const versionA = "dc3c23ee-5382-4607-ae07-eb535b6fadac";
    const versionB = "279af77b-a73c-492f-87c9-3aaff2437374";
    it.each([
      { ownVersion: versionA, competingVersion: versionB, scenario: "review A over review B" },
      { ownVersion: versionB, competingVersion: versionA, scenario: "review B over review A" },
      { ownVersion: undefined, competingVersion: versionA, scenario: "a current-only read over a reviewed snapshot" },
      { ownVersion: versionA, competingVersion: undefined, scenario: "a reviewed snapshot over a current-only read" }
    ])("keeps the selected passage and its trace reference together for $scenario", ({ ownVersion, competingVersion }) => {
      const sourceId = "4fc62be4-57d2-4777-9502-34de8a727f12";
      const title = "Booking policy";
      const reading = (content: string, versionId?: string): KnowledgeItem => ({
        title, content,
        citation: { sourceType: "document", sourceId, ...(versionId ? { versionId } : {}) }
      });
      const selected = reading("The selected lookup returned four seats.", ownVersion);
      const alternate = reading("The other same-turn lookup returned eight seats.", competingVersion);
      const carried = reading("The carried lookup returned twelve seats.", competingVersion);

      const ownKnowledge = statics().dedupeZyraKnowledgeItems([selected, alternate]);
      expect(ownKnowledge).toStrictEqual([selected]);
      const merged = statics().mergeZyraTurnSources(
        { ...none(), knowledge: ownKnowledge, knowledgeConfidence: "weak" },
        { ...none(), knowledge: [carried], knowledgeConfidence: "strong" }
      );
      const { knowledge } = statics().zyraSelectTurnKnowledge(merged.knowledge, []);
      expect(knowledge).toStrictEqual([selected]);
      expect(merged.knowledgeConfidence).toBe("weak");

      const stage = jest.fn();
      const recorder = new ZyraTurnTraceRecorder(stage);
      statics().emitZyraContextSteps(recorder.onStage, { knowledgeBase: true }, { knowledge, jira: [], existingTestcases: [], bugs: [] });
      const meta = { items: [{ title, ...selected.citation }], count: 1 };
      expect(stage).toHaveBeenCalledWith("context:knowledge", meta, undefined);
      expect(recorder.finish().steps[0].meta).toStrictEqual(meta);
    });

    it("dedupes carried bugs against the turn's own", () => {
      const merged = statics().mergeZyraTurnSources({ ...none(), bugs: [bug("b1")] }, { ...none(), bugs: [bug("b1"), bug("b2")] });
      expect(merged.bugs.map((b) => b.id)).toEqual(["b1", "b2"]);
    });
  });

  describe("zyraContextRefsFor / normalizeZyraContextRefs", () => {
    it("round-trips a turn's sources by reference only", () => {
      const refs = statics().zyraContextRefsFor({
        jiraIssueKeys: ["HBP-4"],
        jira: [ticket("HBP-4"), ticket("HBP-9")],
        knowledge: [doc("d1"), { title: "Folder marker", content: "" }],
        knowledgeConfidence: "strong",
        bugs: [bug("b1")]
      });
      expect(refs).toEqual({
        jiraIssueKeys: ["HBP-4"],
        jiraKeys: ["HBP-4", "HBP-9"],
        knowledge: [{ sourceType: "document", sourceId: "d1" }],
        knowledgeConfidence: "strong",
        bugIds: ["b1"]
      });
      expect(statics().normalizeZyraContextRefs(JSON.parse(JSON.stringify(refs)))).toEqual(refs);
    });

    it("counts distinct typed carry references before the source limit and preserves first-seen order", () => {
      const first = { sourceType: "document" as const, sourceId: "shared" };
      const second = { sourceType: "file" as const, sourceId: "shared" };
      const third = { sourceType: "document" as const, sourceId: "next" };
      const history = {
        knowledge: [...Array.from({ length: 8 }, () => first), second, third,
          { ...first, sourceId: " shared " }, { sourceType: "unsupported", sourceId: "ignored" }],
        knowledgeConfidence: "strong"
      };
      const original = JSON.stringify(history);
      expect(statics().normalizeZyraContextRefs(history)?.knowledge).toEqual([first, second, third]);
      expect(JSON.stringify(history)).toBe(original);
      const distinct = Array.from({ length: 9 }, (_, i) => ({ sourceType: "document", sourceId: String(i) }));
      expect(statics().normalizeZyraContextRefs({ knowledge: distinct })?.knowledge).toEqual(distinct.slice(0, 8));
    });

    it("preserves historical version refs while deduplicating the current carry selection", () => {
      const a = { ...doc("d1"), citation: { sourceType: "document" as const, sourceId: "d1", versionId: "old-version" } };
      const b = { ...a, citation: { ...a.citation, versionId: "later-version" } };
      const stored = statics().zyraContextRefsFor({ ...none(), knowledge: [a, b, doc("d2")] });
      expect(stored.knowledge).toEqual([a.citation, b.citation, doc("d2").citation]);
      expect(statics().normalizeZyraContextRefs(stored)?.knowledge).toEqual([
        { sourceType: "document", sourceId: "d1" }, { sourceType: "document", sourceId: "d2" }
      ]);
    });

    it("treats a missing or malformed row as nothing to carry", () => {
      expect(statics().normalizeZyraContextRefs(null)).toBeNull();
      expect(statics().normalizeZyraContextRefs("HBP-4")).toBeNull();
      expect(statics().normalizeZyraContextRefs(["HBP-4"])).toBeNull();
    });

    it("drops invalid entries, unknown confidence values and anything beyond the 8-per-source cap", () => {
      const refs = statics().normalizeZyraContextRefs({
        jiraIssueKeys: "HBP-4",
        jiraKeys: ["A-1", "", null, "A-1", ...Array.from({ length: 10 }, (_, i) => `B-${i}`)],
        knowledge: [{ sourceType: "document", sourceId: "d1" }, { sourceType: "email", sourceId: "x" }, { sourceType: "file" }],
        knowledgeConfidence: "certain",
        bugIds: [42]
      });
      expect(refs).toEqual({
        jiraIssueKeys: [],
        jiraKeys: ["A-1", "B-0", "B-1", "B-2", "B-3", "B-4", "B-5", "B-6"],
        knowledge: [{ sourceType: "document", sourceId: "d1" }],
        knowledgeConfidence: "none",
        bugIds: ["42"]
      });
    });
  });

  describe("zyraResolveContextRefs", () => {
    const refs: Refs = {
      jiraIssueKeys: ["HBP-4"],
      jiraKeys: ["HBP-4"],
      knowledge: [{ sourceType: "document", sourceId: "d1" }],
      knowledgeConfidence: "strong",
      bugIds: ["b1"]
    };

    function fakeDb() {
      return jest.fn((sql: string) => {
        if (sql.includes("FROM jira_tickets")) return Promise.resolve({ rows: [{ jira_issue_key: "HBP-4", summary: "Hotel Details", description: "d", status: "Open" }] });
        if (sql.includes("FROM knowledge_documents")) return Promise.resolve({ rows: [{ id: "d1", title: "Room spec", content_text: "rooms" }] });
        if (sql.includes("FROM bugs")) return Promise.resolve({ rows: [{ id: "b1", title: "Room price wrong", description: "", status: "Open", priority: "P1" }] });
        return Promise.resolve({ rows: [] });
      });
    }

    it("re-fetches every carried source scoped to the current project", async () => {
      const query = fakeDb();
      const sources = await internals(makeLegacy(query)).zyraResolveContextRefs("project-A", refs, true);
      expect(sources.jira.map((t) => t.key)).toEqual(["HBP-4"]);
      expect(sources.knowledge).toEqual([{ title: "Room spec", content: "rooms", citation: { sourceType: "document", sourceId: "d1" } }]);
      expect(sources.bugs.map((b) => b.id)).toEqual(["b1"]);
      expect(sources.knowledgeConfidence).toBe("strong");
      // A stored ref can never pull in another project's row: every lookup is bound to the caller's project.
      for (const [sql, params] of query.mock.calls as unknown as Array<[string, unknown[]]>) {
        expect(sql).toMatch(/project_id = \$1/);
        expect(params[0]).toBe("project-A");
      }
    });

    it("re-fetches distinct typed references once even when a direct carry input contains duplicates", async () => {
      const document = { sourceType: "document" as const, sourceId: "shared" };
      const file = { sourceType: "file" as const, sourceId: "shared" };
      const query = jest.fn((sql: string) => {
        if (sql.includes("FROM knowledge_documents")) return Promise.resolve({ rows: [
          { id: "shared", title: "Same title", content_text: "document body", source_version_id: "current-version" }
        ] });
        if (sql.includes("FROM knowledge_files")) return Promise.resolve({ rows: [
          { id: "shared", original_file_name: "Same title", extracted_text: "file body" }
        ] });
        return Promise.resolve({ rows: [] });
      });
      const carried = await internals(makeLegacy(query)).zyraResolveContextRefs("project-A", {
        ...refs, jiraKeys: [], bugIds: [], knowledge: [file, document, file, document, { ...document, sourceId: "unavailable" }]
      }, true);
      expect(carried.knowledge).toEqual([
        { title: "Same title", content: "file body", citation: file },
        { title: "Same title", content: "document body", citation: { ...document, versionId: "current-version" } }
      ]);
      expect(query).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM knowledge_documents"), ["project-A", ["shared", "unavailable"]]);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM knowledge_files"), ["project-A", ["shared"]]);
    });

    it("skips knowledge and bugs when knowledge-base access is off, but still carries the ticket", async () => {
      const query = fakeDb();
      const sources = await internals(makeLegacy(query)).zyraResolveContextRefs("project-A", refs, false);
      expect(sources.jira.map((t) => t.key)).toEqual(["HBP-4"]);
      expect(sources.knowledge).toEqual([]);
      expect(sources.bugs).toEqual([]);
      expect(sources.knowledgeConfidence).toBe("none");
      const sqls = (query.mock.calls as unknown as Array<[string]>).map(([sql]) => sql);
      expect(sqls.some((sql) => sql.includes("knowledge_documents") || sql.includes("FROM bugs"))).toBe(false);
    });

    it("drops a ref that no longer resolves and does not claim its confidence", async () => {
      const sources = await internals(makeLegacy()).zyraResolveContextRefs("project-A", { ...refs, jiraKeys: [], bugIds: [] }, true);
      expect(sources.knowledge).toEqual([]);
      expect(sources.knowledgeConfidence).toBe("none");
    });

    it("carries nothing, and queries nothing, when there is no previous turn", async () => {
      const query = fakeDb();
      expect(await internals(makeLegacy(query)).zyraResolveContextRefs("project-A", null, true)).toEqual(none());
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe("zyraPriorTurnContextRefs", () => {
    it("reads the latest assistant turn that recorded refs, in this session and project only", async () => {
      const query = jest.fn(() => Promise.resolve({ rows: [{ context_refs: { jiraKeys: ["HBP-4"] } }] }));
      const refs = await internals(makeLegacy(query)).zyraPriorTurnContextRefs("project-A", "session-1");
      expect(refs?.jiraKeys).toEqual(["HBP-4"]);
      const [sql, params] = (query.mock.calls as unknown as Array<[string, unknown[]]>)[0];
      expect(sql).toMatch(/role = 'assistant' AND context_refs IS NOT NULL/);
      expect(sql).toMatch(/ORDER BY created_at DESC/);
      expect(params).toEqual(["session-1", "project-A"]);
    });

    it("fails open — an unreadable row carries nothing instead of failing the turn", async () => {
      const query = jest.fn(() => Promise.reject(new Error("column context_refs does not exist")));
      await expect(internals(makeLegacy(query)).zyraPriorTurnContextRefs("project-A", "session-1")).resolves.toBeNull();
    });
  });

  describe("explicitly broadening a previously focused conversation", () => {
    const refs: Refs = {
      jiraIssueKeys: ["HBP-4"], jiraKeys: [], bugIds: [], knowledgeConfidence: "strong",
      knowledge: [{ sourceType: "document", sourceId: "focus" }, { sourceType: "document", sourceId: "removed" }]
    };
    const broad = "Generate test cases for every ticket";
    const currentVersion = "93d5e33e-50d1-4ee2-9dc4-d662456a2663";

    function gather(confidence: Confidence = "none", kbEnabled = true) {
      // Re-resolve one changed document; the other previous source is no longer available.
      const query = jest.fn((sql: string) => Promise.resolve({ rows: sql.includes("id::text = ANY")
        ? [{ id: "focus", title: "Current calibration", content_text: "The new threshold is twenty-six.", source_version_id: currentVersion }]
        : sql.includes("count(*)") ? [{ count: "3" }] : [] }));
      const retrieveWithDiagnostics = jest.fn().mockResolvedValue({
        items: confidence === "strong" ? [doc("current", "Current named topic")] : [],
        semanticSearchRan: confidence === "strong", reason: "controlled retrieval", topScore: confidence === "strong" ? 0.95 : null, confidence
      });
      const target = internals(makeLegacy(query, { retrieveWithDiagnostics }));
      for (const method of ["knowledgeSnapshot", "knowledgeFolderSnapshot", "knowledgeTicketSnapshot", "existingTestcaseSnapshot", "projectSuiteSummaries", "relevantJiraSnapshot", "bugsSnapshot"] as const) {
        jest.spyOn(target, method).mockResolvedValue([]);
      }
      jest.spyOn(target, "knowledgeTicketCatalogue").mockResolvedValue([doc("ticket-1"), doc("ticket-2"), doc("ticket-3")]);
      jest.spyOn(target, "zyraProjectCapabilities").mockResolvedValue({ knowledgeBase: kbEnabled });
      return { target, query, retrieveWithDiagnostics };
    }

    it.each(["none", "weak"] as const)("uses the current %s relevance for broad scope and generation guidance after a source changes or disappears", async (confidence) => {
      const { target, query } = gather(confidence);
      const context = await target.zyraGenerationContext("project-A", broad, [], { knowledgeBase: true }, refs);
      expect(context.knowledgeConfidence).toBe(confidence);
      expect(context.knowledge.map((item) => item.citation?.sourceId)).toEqual(["ticket-1", "ticket-2", "ticket-3", "focus"]);
      expect(context.knowledge.at(-1)?.citation?.versionId).toBe(currentVersion);
      expect(context.knowledge.at(-1)?.content).toBe("The new threshold is twenty-six.");
      await expect(target.zyraTicketScope("project-A", broad, { requestedCount: 50, testcaseRange: "30-50" }, context.knowledgeConfidence))
        .resolves.toEqual({ ticketKeys: null, ticketCount: 3, perTicket: 50 });
      expect(query.mock.calls.filter(([sql]) => sql.includes("count(*)"))).toHaveLength(1);
      const prompt = target.zyraDynamicTaskPrompt({ story: broad, requestedCount: 50, knowledge: context.knowledge, knowledgeConfidence: context.knowledgeConfidence });
      expect(prompt).toContain(confidence === "weak" ? "only a loose match for this request" : "were not matched to this request by search");
      expect(refs.knowledgeConfidence).toBe("strong");
      expect(refs.knowledge).toHaveLength(2);
    });

    it.each(["Proceed.", "Yes, generate them", "Generate all tickets in the 'Calibration' folder", "Generate every test for HBP-4"])("keeps conversational focus for %s", async (message) => {
      const { target } = gather();
      const context = await target.zyraGenerationContext("project-A", message, [], { knowledgeBase: true }, refs);
      expect(context.knowledgeConfidence).toBe("strong");
      expect(context.knowledge[0].citation?.sourceId).toBe("focus");
    });

    it("retains a strong current search match and its existing scoped generation behavior", async () => {
      const { target, query } = gather("strong");
      const context = await target.zyraGenerationContext("project-A", broad, [], { knowledgeBase: true }, refs);
      expect(context.knowledgeConfidence).toBe("strong");
      expect(context.knowledge[0].citation?.sourceId).toBe("current");
      await expect(target.zyraTicketScope("project-A", broad, { requestedCount: 50, testcaseRange: "30-50" }, context.knowledgeConfidence)).resolves.toBeNull();
      expect(query.mock.calls.some(([sql]) => sql.includes("count(*)"))).toBe(false);
    });

    it("does not reuse the former explicit ticket as the broadened target or remove its available citation", () => {
      const carried = { ...none(), jiraIssueKeys: ["HBP-4"], jira: [ticket("HBP-4")], knowledge: [doc("focus")], knowledgeConfidence: "strong" as const };
      const merged = statics().mergeZyraTurnSources(none(), carried, false);
      expect(merged.jiraIssueKeys).toEqual([]);
      expect(merged.jira).toEqual(carried.jira);
      expect(merged.knowledge).toEqual(carried.knowledge);
      expect(merged.knowledgeConfidence).toBe("none");
      expect(statics().mergeZyraTurnSources(none(), carried).jiraIssueKeys).toEqual(["HBP-4"]);
    });

    it("keeps knowledge access disabled during a broad request without any knowledge read or ticket count", async () => {
      const { target, query, retrieveWithDiagnostics } = gather("none", false);
      const context = await target.zyraGenerationContext("project-A", broad, [], { knowledgeBase: false }, refs);
      expect(context.knowledge).toEqual([]);
      expect(context.knowledgeConfidence).toBe("none");
      expect(retrieveWithDiagnostics).not.toHaveBeenCalled();
      expect(target.knowledgeSnapshot).not.toHaveBeenCalled();
      expect(target.knowledgeTicketCatalogue).not.toHaveBeenCalled();
      await expect(target.zyraTicketScope("project-A", broad, { requestedCount: 50, testcaseRange: "30-50" }, context.knowledgeConfidence)).resolves.toBeNull();
      expect(query).not.toHaveBeenCalled();
    });
  });
});
