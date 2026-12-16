import { LegacyService } from "../legacy.service";
import type { DatabaseService } from "../../database/database.service";
import type { EmailService } from "../../auth/email.service";
import type { PasswordService } from "../../auth/password.service";
import type { AppConfigService } from "../../config/app-config.service";
import type { StorageService } from "../../storage/storage.service";
import type { RagIngestionService } from "../../rag/rag-ingestion.service";
import type { RagRetrievalService } from "../../rag/rag-retrieval.service";
import type { IntegrationSyncService } from "../../integration-sync/integration-sync.service";
import type { ApiTokenService } from "../../auth/api-token.service";
import type { PlanLimitsService } from "../../plan-limits/plan-limits.service";
import type { CustomFieldsService } from "../../custom-fields/custom-fields.service";
import type { CustomTagsService } from "../../custom-tags/custom-tags.service";
import { RequestCacheService } from "../../request-cache/request-cache.service";
import { ProjectLookupService } from "../../request-cache/project-lookup.service";
import type { KbExtractionRunnerService } from "../kb-extraction-runner.service";
import { SuitesCacheService } from "../../cache/suites-cache.service";
import { TestcasesListCacheService } from "../../cache/testcases-list-cache.service";
import { ProjectOverviewCacheService } from "../../cache/project-overview-cache.service";
import type Redis from "ioredis";


export function makeLegacy(db: DatabaseService, collaborators: {
  email?: EmailService; password?: PasswordService; config?: AppConfigService; storage?: StorageService; planLimits?: PlanLimitsService; requestCache?: RequestCacheService; apiTokens?: ApiTokenService;
} = {}): LegacyService {
  const requestCache = collaborators.requestCache ?? new RequestCacheService({} as unknown as AppConfigService);
  const suitesCache = new SuitesCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  const testcasesListCache = new TestcasesListCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  const projectOverviewCache = new ProjectOverviewCacheService({} as unknown as Redis, {} as unknown as AppConfigService);
  return new LegacyService(
    db,
    collaborators.email ?? {} as unknown as EmailService,
    collaborators.password ?? {} as unknown as PasswordService,
    collaborators.config ?? {} as unknown as AppConfigService,
    collaborators.storage ?? {} as unknown as StorageService,
    {} as unknown as RagIngestionService,
    {} as unknown as RagRetrievalService,
    {} as unknown as IntegrationSyncService,
    collaborators.apiTokens ?? {} as unknown as ApiTokenService,
    collaborators.planLimits ?? {} as unknown as PlanLimitsService,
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
