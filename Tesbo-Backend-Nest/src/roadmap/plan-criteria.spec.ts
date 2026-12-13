import { planCriteria } from "./plan-criteria";

const heading = (level: number, ...parts: string[]) => ({
  type: "heading", attrs: { level }, content: parts.map(text => ({ type: "text", text }))
});

describe("Roadmap criteria in a saved implementation plan", () => {
  it("keeps duplicate names distinct and ignores checklist items and later sections", () => {
    expect(planCriteria({ type: "doc", content: [
      heading(3, "Earlier"), heading(2, "Acceptance ", "criteria"), heading(3, "Check"),
      { type: "paragraph" }, heading(3, "Check"), heading(2), heading(3, "Later")
    ] })).toEqual([{ index: 2, title: "Check" }, { index: 4, title: "Check" }]);
  });

  it("does not infer criteria from broken content, plain text or nested headings", () => {
    expect(planCriteria(null)).toEqual([]);
    expect(planCriteria({ type: "doc", content: [
      null, heading(2, "Acceptance criteria"), heading(3, "  "),
      { type: "paragraph", content: [heading(3, "Nested")] }, { type: "text", text: "Criterion" }
    ] })).toEqual([]);
  });
});
