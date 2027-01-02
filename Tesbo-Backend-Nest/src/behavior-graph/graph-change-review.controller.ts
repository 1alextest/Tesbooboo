import { BadRequestException, Body, Controller, Get, HttpCode, InternalServerErrorException, Param, Post, Query, Req } from "@nestjs/common";
import type { AuthenticatedRequest } from "../common/request.types";
import { CurrentCacheGraphHistory } from "./current-cache-graph.history";
import { ProjectSourceGraphCoordinator } from "./project-source-graph.coordinator";
import { GraphChangeReviewDelivery } from "./graph-change-review.delivery";
import { ProjectSourceBindingManagement } from "./project-source-binding.management";
import { GraphReviewRunLinks } from "./graph-review-run-links";
import { explainQaConsequenceReceipt, MalformedQaConsequenceReceiptError } from "./qa-consequence-preview";

/**
 * Native Zyra project review surface over the existing graph_history ledger.
 * Human members and project-scoped API tokens use their existing auth guards.
 * No request-provided source manifest, repo location, approval or test result.
 */
@Controller("/api/projects/:projectId/agents/zyra/changes")
export class GraphChangeReviewController {
  constructor(
    private readonly history: CurrentCacheGraphHistory,
    private readonly coordinator: ProjectSourceGraphCoordinator,
    private readonly delivery: GraphChangeReviewDelivery,
    private readonly sourceManagement: ProjectSourceBindingManagement,
    private readonly runLinks: GraphReviewRunLinks
  ) {}

  @Get("source-binding")
  getSourceBinding(@Req() request: AuthenticatedRequest, @Param("projectId") projectId: string) {
    return this.sourceManagement.getForOwner(request.userId, projectId);
  }

  @Post("source-binding")
  @HttpCode(200)
  setSourceBinding(
    @Req() request: AuthenticatedRequest, @Param("projectId") projectId: string, @Body() body: unknown
  ) {
    return this.sourceManagement.setForOwner(request.userId, projectId, body);
  }

  @Get()
  async list(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Query("limit") rawLimit?: unknown,
    @Query("beforeId") beforeId?: unknown
  ) {
    const limit = rawLimit === undefined ? 25 : typeof rawLimit === "string" ? Number(rawLimit) : NaN;
    // Query parsers can return arrays/objects. Keep malformed limits invalid
    // without coercing them, and retain the history service's auth-first guard.
    return { entries: await this.history.listForUser(request.userId, projectId, limit, beforeId, request.apiToken?.tokenId) };
  }

  /**
   * An evidence-bounded explanation of an existing native QA receipt.
   * Authorization is enforced by the single-statement history reader; the
   * client cannot supply its own graph/Policy or promote AI interpretations.
   */
  @Get(":historyId/analysis")
  async analyzeReceipt(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("historyId") historyId: string
  ) {
    const { receipt, captureBasis } = await this.history.readReceiptWithCaptureBasisForUser(
      request.userId, projectId, historyId, request.apiToken?.tokenId);
    try {
      return { ...explainQaConsequenceReceipt(receipt), captureBasis };
    } catch (cause) {
      if (cause instanceof MalformedQaConsequenceReceiptError) {
        // Keep the existing server-error status; this is malformed stored data,
        // not a client input error, lost access or a confirmed empty observation.
        throw new InternalServerErrorException({ error: "Recorded QA review receipt is incomplete or malformed; impact explanation unavailable." });
      }
      throw cause;
    }
  }

  @Get(":historyId/runs")
  listLinkedRuns(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("historyId") historyId: string,
    @Query("verifyEvidenceBytes") verifyEvidenceBytes?: unknown
  ) {
    // Opt-in and strict: availability checks plus bounded admission-digest reads cost
    // storage I/O. Only the literal "true" turns them on.
    if (verifyEvidenceBytes !== undefined && verifyEvidenceBytes !== "true" && verifyEvidenceBytes !== "false") {
      throw new BadRequestException({ error: "verifyEvidenceBytes must be true or false" });
    }
    return this.runLinks.listForUser(request.userId, projectId, historyId, {
      verifyEvidenceBytes: verifyEvidenceBytes === "true",
      ...(request.apiToken ? { apiTokenId: request.apiToken.tokenId } : {})
    });
  }

  @Post(":historyId/runs/:cycleId/link")
  @HttpCode(200)
  linkRunCases(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("historyId") historyId: string,
    @Param("cycleId") cycleId: string,
    @Body() body: unknown
  ) {
    return this.runLinks.linkForUser(request.userId, projectId, historyId, cycleId, body, request.apiToken?.tokenId);
  }

  @Post(":historyId/notify")
  @HttpCode(200)
  retryNotification(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("historyId") historyId: string
  ) {
    return this.delivery.deliverForUser(request.userId, projectId, historyId, request.apiToken?.tokenId);
  }

  @Post("capture")
  @HttpCode(200)
  async capture(@Req() request: AuthenticatedRequest, @Param("projectId") projectId: string, @Body() body?: Record<string, unknown>) {
    if (body && (typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0)) {
      throw new BadRequestException({ error: "Capture accepts no client source manifest or result assertions" });
    }
    // No client-proposed semantics. This operation observes configured source
    // bytes and persists one native/implementation graph revision if changed.
    const observation = request.apiToken
      ? await this.coordinator.captureForUser(request.userId, projectId, [], request.apiToken.tokenId)
      : await this.coordinator.captureForUser(request.userId, projectId);
    const delivery = observation.reviewReceipt
      // The capture has already committed under its own authorization fence.
      // Complete that committed effect without initiating a new human retry.
      ? await this.delivery.recoverCommittedForSystem(projectId, observation.id)
      : null;
    return { ...observation, delivery };
  }
}
