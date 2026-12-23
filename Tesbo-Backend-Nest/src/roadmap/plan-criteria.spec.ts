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

it("only exposes a citation when the displayed URL itself is linked in full", () => {
  const run = "https://github.com/team/project/actions/runs/123";
  const job = run + "/job/456";
  const mark = (href: string) => [{ type: "link", attrs: { href } }];
  const paragraph = (content: object[]) => ({ type: "paragraph", content });
  const correct = (label: string, href: string) => paragraph([
    { text: label + " · " }, { text: href, marks: mark(href) },
  ]);
  const badLabel = (label: string, href: string) => paragraph([
    { text: label + " · ", marks: mark(href) }, { text: href },
  ]);
  const badWhole = (label: string, href: string) => paragraph([
    { text: label + " · " + href, marks: mark(href) },
  ]);
  const badPartial = (label: string, href: string) => paragraph([
    { text: label + " · " + href.slice(0, -1) }, { text: href.slice(-1), marks: mark(href) },
  ]);
  const split = (label: string, href: string) => paragraph([
    { text: label + " · " },
    { text: href.slice(0, -1), marks: mark(href) },
    { text: href.slice(-1), marks: [...mark(href), { type: "bold" }] },
  ]);
  const plan = (runBlock: object, jobBlock: object) =>
    readPlan({ type: "doc", content: [
      heading(2, "Acceptance criteria"), heading(3, "Verify recovery"), runBlock, jobBlock,
    ] }).criteria[0].sources;

  expect(plan(correct("Test run", run), correct("Evidence", job))).toEqual([{ run, job }]);
  for (const malformed of [badLabel, badWhole, badPartial]) {
    expect(plan(malformed("Test run", run), correct("Evidence", job))).toEqual([]);
    expect(plan(correct("Test run", run), malformed("Evidence", job))).toEqual([]);
  }
  expect(plan(split("Test run", run), split("Evidence", job))).toEqual([{ run, job }]);
});


it("selects the first meaningful next action without changing saved Unicode text or crossing sections", () => {
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  for (const invisible of [" ", "\u00a0", "\ufeff", "\u200b", "\u2060", "\u200c", "\u200d", " \u200b\u2060 ", "\ufe0f"]) {
    const empty = { type: "doc", content: [heading(2, "Next project action"), paragraph(invisible)] };
    expect(readPlan(empty).nextAction).toBe("");
    expect(readPlan({ type: "doc", content: [...empty.content, paragraph("Review scope")] }).nextAction).toBe("Review scope");
    expect(readPlan({ type: "doc", content: [...empty.content, heading(2, "Other section"), paragraph("Not an action")] }).nextAction).toBe("");
  }
  for (const action of ["می\u200cروم", "👩\u200d💻", "Review\u200b scope", "e\u0301", "確認", "!"]) {
    const doc = { type: "doc", content: [
      heading(2, "Next project action"), paragraph("\u200b"), paragraph(action), paragraph("Later")
    ] };
    const saved = JSON.stringify(doc);
    expect(readPlan(doc).nextAction).toBe(action);
    expect(JSON.stringify(doc)).toBe(saved);
  }
});

it("preserves saved hard-break word boundaries in action and criterion summaries without moving evidence", () => {
  const part = (text: string) => ({ type: "text", text });
  const br = { type: "hardBreak" };
  const run = "https://github.com/team/project/actions/runs/123";
  const job = run + "/job/456";
  const citation = (label: string, href: string) => ({ type: "paragraph", content: [
    part(label + " · "), { text: href, marks: [{ type: "link", attrs: { href } }] },
  ] });
  const samples: [object[], string][] = [
    [[part("Review scope")], "Review scope"],
    [[part("Re"), part("view scope")], "Review scope"],
    [[part("Review"), br, part("scope")], "Review scope"],
    [[part("Review"), br, br, part("scope")], "Review scope"],
    [[part("Do not"), br, part("approve")], "Do not approve"],
    [[part("確認"), br, part("scope")], "確認 scope"],
    [[part("Review"), br], "Review"],
    [[part("Review "), br, part("scope")], "Review scope"],
    [[br, part("Review")], "Review"],
    [[part("Review"), br, part(""), br, part("scope")], "Review scope"],
  ];
  for (const [content, expected] of samples) {
    const doc = { type: "doc", content: [
      heading(2, "Next project action"), { type: "paragraph", content },
      heading(2, "Acceptance criteria"), { type: "heading", attrs: { level: 3 }, content },
      citation("Test run", run), citation("Evidence", job), heading(3, "Neighbor"),
    ] };
    const saved = JSON.stringify(doc);
    expect(readPlan(doc)).toEqual({
      criteria: [{ index: 3, title: expected, sources: [{ run, job }] },
        { index: 6, title: "Neighbor", sources: [] }],
      nextAction: expected,
    });
    expect(JSON.stringify(doc)).toBe(saved);
  }
  const empty = { type: "doc", content: [
    heading(2, "Next project action"), { type: "paragraph", content: [br, br] },
    { type: "paragraph", content: [part("Review scope")] },
    heading(2, "Acceptance criteria"), { type: "heading", attrs: { level: 3 }, content: [br] },
    heading(3, "Neighbor"), citation("Test run", run), citation("Evidence", job),
  ] };
  expect(readPlan(empty)).toEqual({ criteria: [{ index: 5, title: "Neighbor", sources: [{ run, job }] }], nextAction: "Review scope" });
});

it("does not manufacture a contiguous Actions citation from non-text nodes or dot segments", () => {
  const run = "https://github.com/team/project/actions/runs/123";
  const job = run + "/job/456";
  const citation = (label: string, href: string, interruption?: object) => ({
    type: "paragraph", content: [
      { type: "text", text: label + " · " },
      { type: "text", text: href.slice(0, 20), marks: [{ type: "link", attrs: { href } }] },
      ...(interruption ? [interruption] : []),
      { type: "text", text: href.slice(20), marks: [{ type: "link", attrs: { href } }] },
    ],
  });
  const check = (runBlock: object, jobBlock: object, expected: object[]) => {
    const doc = { type: "doc", content: [
      heading(2, "Acceptance criteria"), heading(3, "Verify recovery"), runBlock, jobBlock,
    ] };
    const saved = JSON.stringify(doc);
    expect(readPlan(doc).criteria[0].sources).toEqual(expected);
    expect(JSON.stringify(doc)).toBe(saved);
  };
  check(citation("Test run", run), citation("Evidence", job), [{ run, job }]);
  for (const type of ["hardBreak", "image", "mention", "emoji"]) {
    check(citation("Test run", run, { type }), citation("Evidence", job), []);
    check(citation("Test run", run), citation("Evidence", job, { type }), []);
  }
  for (const name of [".", "..", "repo.name", "repo-name", "repo_name"]) {
    const candidate = run.replace("/project/", "/" + name + "/");
    const pairedJob = candidate + "/job/456";
    check(citation("Test run", candidate), citation("Evidence", pairedJob),
      name === "." || name === ".." ? [] : [{ run: candidate, job: pairedJob }]);
  }
});
