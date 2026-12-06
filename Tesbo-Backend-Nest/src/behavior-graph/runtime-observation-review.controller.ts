import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req } from "@nestjs/common";
import type { AuthenticatedRequest } from "../common/request.types";
import type { ReviewPrincipal } from "../common/human-review-principal";
import { RuntimeObservationNativeReader } from "./runtime-observation-native-reader";

/** Read-only human review transport. It does not expand external MCP consent,
 * write a ledger, execute a target action, or approve an observation.
 */
@Controller("/api/projects/:projectId/agents/zyra/changes/runtime-candidates")
export class RuntimeObservationReviewController {
  constructor(private readonly reader:RuntimeObservationNativeReader) {}
  private principal(request:AuthenticatedRequest):ReviewPrincipal {
    return {kind:request.apiToken||request.oauthAccess?"api_token":"human_session"};
  }

  @Get()
  search(@Req() request:AuthenticatedRequest,@Param("projectId") projectId:string,@Query() query:unknown) {
    return this.reader.searchForHuman(projectId,request.userId,this.principal(request),query);
  }

  @Post("retained-history")
  @HttpCode(200)
  retainedHistory(@Req() request:AuthenticatedRequest,@Param("projectId") projectId:string,@Body() body:unknown) {
    const principal=this.principal(request);
    if(principal.kind!=="human_session") return this.reader.reviewRetainedHistoryForHuman(projectId,request.userId,principal,undefined);
    if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).join(",")!=="incoming") {
      throw new BadRequestException({error:"Supply an exact incoming candidate reference"});
    }
    return this.reader.reviewRetainedHistoryForHuman(projectId,request.userId,principal,(body as Record<string,unknown>).incoming);
  }

  @Post("review")
  @HttpCode(200)
  review(@Req() request:AuthenticatedRequest,@Param("projectId") projectId:string,@Body() body:unknown) {
    const principal=this.principal(request);
    // Let the native reader refuse machine principals before considering the selection.
    if(principal.kind!=="human_session") return this.reader.reviewForHuman(projectId,request.userId,principal,undefined,undefined);
    if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).sort().join(",")!=="history,incoming") {
      throw new BadRequestException({error:"Supply incoming and history exact candidate references"});
    }
    const selected=body as Record<string,unknown>;
    return this.reader.reviewForHuman(projectId,request.userId,principal,selected.incoming,selected.history);
  }
}
