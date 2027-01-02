import type { SourceConceptObservation } from "./implementation-observation-graph";
import { CurrentCacheGraphHistory, type PersistedGraphObservation } from "./current-cache-graph.history";
import { ProjectSourceBindingReader } from "./project-source-binding";

/**
 * Internal authenticated user-triggered vertical slice:
 * approved project binding -> immutable Git blobs -> native cached requirements
 * and canonical cases -> one versioned history/receipt transaction.
 *
 * No arbitrary MCP paths, automatic worker identity, new approval system or
 * notification send. A source change is not a failed test.
 */
export class ProjectSourceGraphCoordinator {
  constructor(
    private readonly bindings: ProjectSourceBindingReader,
    private readonly history: CurrentCacheGraphHistory
  ) {}

  async captureForUser(
    userId: string | null | undefined,
    projectId: string,
    proposedConcepts: readonly SourceConceptObservation[] = [],
    apiTokenId?: string
  ): Promise<PersistedGraphObservation> {
    // Keep the supported UUID case aliases consistent through source verification
    // and native projection; the existing membership and UUID checks still apply.
    const canonicalProjectId = projectId.toLowerCase();
    // Admission to protected source access is distinct from the durable history fence.
    const verified = apiTokenId === undefined
      ? await this.bindings.verifyForUser(userId, canonicalProjectId, proposedConcepts)
      : await this.bindings.verifyForUser(userId, canonicalProjectId, proposedConcepts, apiTokenId);
    return apiTokenId === undefined
      ? this.history.captureVerifiedImplementationForUser(userId, canonicalProjectId, verified)
      : this.history.captureVerifiedImplementationForUser(userId, canonicalProjectId, verified, apiTokenId);
  }
}
