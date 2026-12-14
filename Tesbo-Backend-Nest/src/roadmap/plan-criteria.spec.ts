import { readPlan } from "./plan-criteria";

const heading = (level: number, ...parts: string[]) => ({
  type: "heading", attrs: { level }, content: parts.map(text => ({ type: "text", text }))
});

describe("Roadmap criteria in a saved implementation plan", () => {
  it("keeps duplicate names distinct and ignores checklist items and later sections", () => {
    expect(readPlan({ type: "doc", content: [
      heading(3, "Earlier"), heading(2, "Acceptance ", "criteria"), heading(3, "Check"),
      { type: "paragraph" }, heading(3, "Check"), heading(2), heading(3, "Later")
    ] }).criteria).toEqual([{ index: 2, title: "Check", sources: [] }, { index: 4, title: "Check", sources: [] }]);
  });

  it("does not infer criteria from broken content, plain text or nested headings", () => {
    expect(readPlan(null).criteria).toEqual([]);
    expect(readPlan({ type: "doc", content: [
      null, heading(2, "Acceptance criteria"), heading(3, "  "),
      { type: "paragraph", content: [heading(3, "Nested")] }, { type: "text", text: "Criterion" }
    ] }).criteria).toEqual([]);
  });
});

it("keeps the saved next action and only pairs marked links from the same criterion and run", () => {
  const run = "https://github.com/team/project/actions/runs/123";
  const job = run + "/job/456";
  const marked = (label: string, href: string) => ({ type: "paragraph", content: [
    { text: label + " · " }, { text: href, marks: [{ type: "link", attrs: { href } }] }
  ] });
  const plan = readPlan({ type: "doc", content: [
    heading(2, "Next project action"), { type: "paragraph", content: [{ text: "Review the saved plan." }] },
    heading(2, "Acceptance criteria"), heading(3, "Recovery"),
    marked("Test run", run), marked("Evidence", job), marked("Test run", run),
    heading(3, "Recovery"), marked("Evidence", job),
    marked("Test run", run), marked("Evidence", job.replace("123", "124")),
    marked("Test run", run), marked("Evidence", job + "?redirect=elsewhere"),
    marked("Test run", "javascript:void(0)"), marked("Evidence", job)
  ] });
  expect(plan.nextAction).toBe("Review the saved plan.");
  expect(plan.criteria.map(item => item.sources)).toEqual([[{ run, job }], []]);
});
