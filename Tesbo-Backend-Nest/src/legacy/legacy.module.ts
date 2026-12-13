import { RoadmapController } from "../roadmap/roadmap.controller";
import { forwardRef, Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../storage/storage.module";
import { RagModule } from "../rag/rag.module";
import { IntegrationSyncModule } from "../integration-sync/integration-sync.module";
import { PlanLimitsModule } from "../plan-limits/plan-limits.module";
import { CustomFieldsModule } from "../custom-fields/custom-fields.module";
import { CustomTagsModule } from "../custom-tags/custom-tags.module";
import { WelcomeEmailModule } from "../welcome-email/welcome-email.module";
import { LegacyController } from "./legacy.controller";
import { LegacyService } from "./legacy.service";
import { SignupController } from "./signup.controller";
import { SignupService } from "./signup.service";
import { ZyraProgressService } from "./zyra-progress.service";
import { KbExtractionRunnerService } from "./kb-extraction-runner.service";
import { PlanRunWriteLockGuard } from "./plan-run-write-lock.guard";

// The native review readers need only the current project authority fence,
// not the wider legacy service surface. The existing owner binds the method.
export const NATIVE_SEMANTIC_PROJECT_AUTHORITY = Symbol("NATIVE_SEMANTIC_PROJECT_AUTHORITY");

@Module({
  imports: [
    AuthModule,
    StorageModule,
    RagModule,
    IntegrationSyncModule,
    PlanLimitsModule,
    WelcomeEmailModule,
    forwardRef(() => CustomFieldsModule),
    forwardRef(() => CustomTagsModule)
  ],
  controllers: [LegacyController, SignupController, RoadmapController],
  providers: [
    LegacyService, SignupService, ZyraProgressService, KbExtractionRunnerService, PlanRunWriteLockGuard,
    {
      provide: NATIVE_SEMANTIC_PROJECT_AUTHORITY,
      inject: [LegacyService],
      useFactory: (legacy: LegacyService) => ({
        requireCurrentProjectAuthority: legacy.requireCurrentProjectAuthority.bind(legacy)
      })
    }
  ],
  exports: [LegacyService, NATIVE_SEMANTIC_PROJECT_AUTHORITY]
})
export class LegacyModule {}
