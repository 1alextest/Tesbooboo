import { RuntimeObservationReviewController } from "./runtime-observation-review.controller";
import type { RuntimeObservationNativeReader } from "./runtime-observation-native-reader";
describe("runtime candidate human review transport",()=>{
  const fixture=()=>{
    const searchForHuman=jest.fn().mockResolvedValue({status:"candidate_only"});
    const reviewForHuman=jest.fn().mockResolvedValue({status:"candidate_only"});
    const reviewRetainedHistoryForHuman=jest.fn().mockResolvedValue({status:"candidate_only"});
    return {searchForHuman,reviewForHuman,reviewRetainedHistoryForHuman,controller:new RuntimeObservationReviewController({searchForHuman,reviewForHuman,reviewRetainedHistoryForHuman} as unknown as RuntimeObservationNativeReader)};
  };
  it("forwards only the current project and actual session identity to the native reader",async()=>{
    const f=fixture(), q={subjectId:"submit"};
    await f.controller.search({userId:"user"} as never,"project",q);
    expect(f.searchForHuman).toHaveBeenCalledWith("project","user",{kind:"human_session"},q);
    await f.controller.review({userId:"user"} as never,"project",{incoming:"one",history:["two"]});
    expect(f.reviewForHuman).toHaveBeenCalledWith("project","user",{kind:"human_session"},"one",["two"]);
    await f.controller.retainedHistory({userId:"user"} as never,"project",{incoming:"one"});
    expect(f.reviewRetainedHistoryForHuman).toHaveBeenCalledWith("project","user",{kind:"human_session"},"one");
  });
  it("does not reinterpret token issuer or OAuth identity as a human reviewer",async()=>{
    const f=fixture();
    for(const credential of [{apiToken:{}},{oauthAccess:{}}]){
      const request={userId:"issuer",...credential} as never;
      await f.controller.search(request,"project",{subjectId:"submit"});
      await f.controller.review(request,"project",{incoming:"one",history:["two"]});
      await f.controller.retainedHistory(request,"project",{incoming:"one"});
    }
    expect(f.searchForHuman.mock.calls.every(c=>c[2].kind==="api_token")).toBe(true);
    expect(f.reviewForHuman.mock.calls.every(c=>c[2].kind==="api_token"&&c[3]===undefined&&c[4]===undefined)).toBe(true);
    expect(f.reviewRetainedHistoryForHuman.mock.calls.every(c=>c[2].kind==="api_token"&&c[3]===undefined)).toBe(true);
  });
  it("rejects extra request authority claims instead of forwarding them",()=>{
    const f=fixture();
    expect(()=>f.controller.review({userId:"user"} as never,"project",{incoming:"one",history:[],approved:true})).toThrow();
    expect(f.reviewForHuman).not.toHaveBeenCalled();
  });
});
