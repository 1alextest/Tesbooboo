// A block position is stable only inside one immutable KB snapshot. Titles can repeat.
type Inline = { text?: string; marks?: { type?: string; attrs?: { href?: string } }[] };
type Block = { type?: string; attrs?: { level?: number }; content?: Inline[] };
type Criterion = { index: number; title: string; sources: { run: string; job: string }[] };

function text(block: Block) {
  return Array.isArray(block?.content)
    ? block.content.map(part => typeof part?.text === "string" ? part.text : "").join("").trim() : "";
}

// Expose explicit saved GitHub Actions references, never arbitrary HTML or guessed URLs.
// A paired job is a source cited by the author, not a native execution or a verified verdict.
function source(block: Block, label: string) {
  if (block?.type !== "paragraph" || !Array.isArray(block.content)) return;
  const links = block.content.flatMap(part => Array.isArray(part?.marks)
    ? part.marks.filter(mark => mark?.type === "link").map(mark => mark.attrs?.href) : []);
  const href = links[0];
  if (links.length !== 1 || typeof href !== "string" || text(block) !== label + " · " + href) return;
  return href;
}

export function readPlan(json: unknown) {
  const doc = json as { type?: string; content?: Block[] } | null;
  const criteria: Criterion[] = [];
  let nextAction = "";
  if (doc?.type !== "doc" || !Array.isArray(doc.content)) return { criteria, nextAction };
  let section = "";
  let current: Criterion | undefined;
  let run: string | undefined;
  for (const [index, block] of doc.content.entries()) {
    if (block?.type === "heading") {
      const title = text(block);
      const level = block.attrs?.level;
      if (level === 1 || level === 2) section = level === 2 ? title.toLowerCase() : "";
      current = undefined;
      run = undefined;
      if (section === "acceptance criteria" && level === 3 && title) {
        current = { index, title, sources: [] };
        criteria.push(current);
      }
    } else if (section === "next project action" && block?.type === "paragraph" && !nextAction) {
      nextAction = text(block);
    } else if (current) {
      const candidate = source(block, "Test run");
      if (candidate && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*$/.test(candidate)) {
        run = candidate;
        continue;
      }
      const job = source(block, "Evidence");
      if (run && job?.startsWith(run + "/job/") && /^[1-9]\d*$/.test(job.slice(run.length + 5))) {
        current.sources.push({ run, job });
      }
      run = undefined;
    }
  }
  return { criteria, nextAction };
}
