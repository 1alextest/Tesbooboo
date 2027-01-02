import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject,
  NotFoundException, Param, ParseUUIDPipe, Post, Req
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { AuthenticatedRequest } from "../common/request.types";
import { DatabaseService } from "../database/database.service";
import { NATIVE_SEMANTIC_PROJECT_AUTHORITY } from "../legacy/legacy.module";
import { readPlan } from "./plan-criteria";

const planPath = "plans/:documentId/versions/:versionId";
const plans = `
  FROM knowledge_document_versions v
  JOIN knowledge_documents d ON d.id = v.document_id
  JOIN projects p ON p.id = d.project_id AND p.organization_id = d.organization_id
  LEFT JOIN roadmap_milestones m ON m.document_id = d.id
  WHERE d.project_id = $1 AND NOT d.is_deleted AND v.snapshot_kind = 'submitted'
    AND v.snapshot_metadata->>'documentType' = 'general'
    AND v.snapshot_metadata->>'projectId' = d.project_id::text`;

// Re-join the live owners on every read. A withdrawn file must not retain a download or a result.
const evidence = `
  FROM attachments a
  JOIN executions e ON e.id = a.entity_id AND e.deleted_at IS NULL
  JOIN cycle_items ci ON ci.id = e.cycle_item_id AND ci.deleted_at IS NULL
  JOIN cycles c ON c.id = ci.cycle_id AND c.deleted_at IS NULL
  WHERE a.entity_type = 'execution' AND a.deleted_at IS NULL
    AND a.project_id = $1 AND c.project_id = $1`;

type Access = { canPin: boolean; canLink: boolean };
type Plan = { version_number: number; content_json: unknown; label: string | null; pinned: string | null };

@Controller("/api/projects/:projectId/roadmap")
export class RoadmapController {
  constructor(
    private readonly db: DatabaseService,
    @Inject(NATIVE_SEMANTIC_PROJECT_AUTHORITY) private readonly authority: {
      requireCurrentProjectAuthority(client: PoolClient, projectId: string, userId?: string | null): Promise<{ caller_role: string }>;
    }
  ) {}

  private scoped<T>(req: AuthenticatedRequest, projectId: string,
    work: (client: PoolClient, access: Access) => Promise<T>) {
    if (req.apiToken || req.oauthAccess) throw new ForbiddenException();
    return this.db.transaction(async client => {
      const { caller_role: role } = await this.authority.requireCurrentProjectAuthority(client, projectId, req.userId);
      const canPin = role === "owner" || role === "manager";
      return work(client, { canPin, canLink: canPin || role === "qa_engineer" });
    });
  }

  private async plan(client: PoolClient, projectId: string, documentId: string, versionId: string): Promise<Plan> {
    const result = await client.query(`SELECT v.version_number, v.content_json, m.label, m.version_id AS pinned
      ${plans} AND d.id = $2 AND v.id = $3 FOR SHARE OF d, v`, [projectId, documentId, versionId]);
    if (!result.rows[0]) throw new NotFoundException({ error: "Submitted plan unavailable" });
    return result.rows[0];
  }

  @Get()
  list(@Req() req: AuthenticatedRequest, @Param("projectId", ParseUUIDPipe) projectId: string) {
    return this.scoped(req, projectId, async client => {
      const { rows } = await client.query(`SELECT m.label, d.id AS "documentId", v.id AS "versionId",
        v.title, v.content_json, v.version_number AS "versionNumber" ${plans} AND m.version_id = v.id
        ORDER BY m.pinned_at DESC, d.id`, [projectId]);
      return { projectId, milestones: rows.map(({ content_json, ...item }) => ({
        ...item, nextAction: readPlan(content_json).nextAction
      })) };
    });
  }

  @Get(planPath)
  detail(@Req() req: AuthenticatedRequest, @Param("projectId", ParseUUIDPipe) projectId: string,
    @Param("documentId", ParseUUIDPipe) documentId: string, @Param("versionId", ParseUUIDPipe) versionId: string) {
    return this.scoped(req, projectId, async (client, access) => {
      const plan = await this.plan(client, projectId, documentId, versionId);
      const { rows } = await client.query(`SELECT l.block_index, target.*
        FROM roadmap_criterion_evidence l
        LEFT JOIN LATERAL (
          SELECT c.id AS "runId", c.name, e.id AS "executionId", e.status,
            a.id AS "attachmentId", a.file_name AS "fileName"
          ${evidence} AND e.id = l.execution_id AND a.id = l.attachment_id
        ) target ON true WHERE l.version_id = $2 ORDER BY l.linked_at, l.attachment_id`, [projectId, versionId]);
      const { nextAction, criteria } = readPlan(plan.content_json);
      return { projectId, documentId, versionId, nextAction, ...access, pinned: plan.pinned, label: plan.label,
        criteria: criteria.map(item => ({
          ...item, links: rows.filter(row => row.block_index === item.index)
        })) };
    });
  }

  @Post(planPath + "/pin")
  pin(@Req() req: AuthenticatedRequest, @Param("projectId", ParseUUIDPipe) projectId: string,
    @Param("documentId", ParseUUIDPipe) documentId: string, @Param("versionId", ParseUUIDPipe) versionId: string,
    @Body() body: { label: string; expectedVersionId: string | null }) {
    return this.scoped(req, projectId, async (client, access) => {
      if (!access.canPin) throw new ForbiddenException();
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (!label || label.length > 160) throw new BadRequestException({ error: "Enter a milestone name of up to 160 characters." });
      const plan = await this.plan(client, projectId, documentId, versionId);
      if (!readPlan(plan.content_json).criteria.length) throw new BadRequestException({ error: "Add acceptance criteria before pinning." });
      if (body.expectedVersionId !== plan.pinned) throw new ConflictException();
      const changed = await client.query(`INSERT INTO roadmap_milestones(document_id, version_id, label, pinned_by)
        VALUES ($1, $2, $3, $4) ON CONFLICT (document_id) DO UPDATE
        SET version_id = EXCLUDED.version_id, label = EXCLUDED.label, pinned_by = EXCLUDED.pinned_by, pinned_at = now()
        WHERE roadmap_milestones.version_id = $5
          AND (SELECT version_number FROM knowledge_document_versions WHERE id = $5) < $6`,
        [documentId, versionId, label, req.userId, plan.pinned, plan.version_number]);
      if (!changed.rowCount) throw new ConflictException({ error: "Review the current milestone and choose a newer submission." });
      return { projectId, documentId, versionId };
    });
  }

  @Post(planPath + "/criteria/:index/evidence")
  link(@Req() req: AuthenticatedRequest, @Param("projectId", ParseUUIDPipe) projectId: string,
    @Param("documentId", ParseUUIDPipe) documentId: string, @Param("versionId", ParseUUIDPipe) versionId: string,
    @Param("index") index: string, @Body("runId", ParseUUIDPipe) runId: string,
    @Body("executionId", ParseUUIDPipe) executionId: string, @Body("attachmentId", ParseUUIDPipe) attachmentId: string) {
    return this.scoped(req, projectId, async (client, access) => {
      if (!access.canLink) throw new ForbiddenException();
      const plan = await this.plan(client, projectId, documentId, versionId);
      if (!readPlan(plan.content_json).criteria.some(item => String(item.index) === index)) throw new NotFoundException();
      const target = await client.query(`SELECT a.id ${evidence} AND c.id = $2 AND e.id = $3 AND a.id = $4
        FOR SHARE OF c, ci, e, a`, [projectId, runId, executionId, attachmentId]);
      if (!target.rowCount) throw new NotFoundException({ error: "That file is unavailable for this execution." });
      await client.query(`INSERT INTO roadmap_criterion_evidence(version_id, block_index, execution_id, attachment_id, linked_by)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [versionId, index, executionId, attachmentId, req.userId]);
      return { projectId, documentId, versionId, index, runId, executionId, attachmentId };
    });
  }
}
