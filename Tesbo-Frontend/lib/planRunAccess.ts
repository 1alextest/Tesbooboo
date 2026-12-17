// GET /api/projects/:id exposes the project membership as callerRole.
// Mirror the recognized project roles in LegacyService.parseRole. QA engineers author
// plans and runs (TES-TC-456), including when their workspace role differs.
// These flags only control UI affordances. The API checks membership and write locks.
export function planRunAccess(callerRole: unknown) {
  const role = typeof callerRole === "string" ? callerRole.trim().toLowerCase().replace(/[-\s]+/g, "_") : "";
  const member = ["owner", "manager", "admin", "test_manager", "qa_engineer", "qa", "tester", "member"].includes(role);
  return { canCreate: member, canManage: member };
}
