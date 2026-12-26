// A block position is stable only inside one immutable KB snapshot. Titles can repeat.
type Inline = { type?: string; text?: string; marks?: { type?: string; attrs?: { href?: string } }[] };
type Block = { type?: string; attrs?: { level?: number }; content?: Inline[] };
type Criterion = { index: number; title: string; sources: { run: string; job: string }[] };

function text(block: Block) {
  return Array.isArray(block?.content)
    ? block.content.map(part => typeof part?.text === "string" ? part.text : "").join("").trim() : "";
}

// Preserve saved hard-break word boundaries in human-facing projections.
// Keep section recognition and citation parsing separate.
function displayText(block: Block) {
  if (!Array.isArray(block?.content)) return "";
  let result = "";
  let pendingBreak = false;
  for (const part of block.content) {
    if (part?.type === "hardBreak") {
      pendingBreak = true;
      continue;
    }
    const value = typeof part?.text === "string" ? part.text : "";
    if (!value) continue;
    if (pendingBreak && result && !/\s$/u.test(result) && !/^\s/u.test(value)) result += " ";
    pendingBreak = false;
    result += value;
  }
  return result.trim();
}

// Expose explicit saved GitHub Actions references, never arbitrary HTML or guessed URLs.
// A paired job is a source cited by the author, not a native execution or a verified verdict.
function source(block: Block, label: string) {
  if (block?.type !== "paragraph" || !Array.isArray(block.content)) return;
  // Non-text inline nodes interrupt the literal citation, even if their text projection is empty.
  // Accept the historical untyped text representation, but never concatenate through a node.
  if (block.content.some(part => !part || (part.type !== undefined && part.type !== "text") || typeof part.text !== "string")) return;
  const prefix = label + " · ";
  const displayed = text(block);
  if (!displayed.startsWith(prefix)) return;
  const href = displayed.slice(prefix.length);
  if (!href) return;
  let before = "", linked = "", after = "";
  for (const part of block.content) {
    const value = typeof part?.text === "string" ? part.text : "";
    if (!value) continue;
    const links = Array.isArray(part.marks)
      ? part.marks.filter(mark => mark?.type === "link") : [];
    if (links.length) {
      if (links.length !== 1 || links[0].attrs?.href !== href || after) return;
      linked += value;
    } else if (linked) {
      after += value;
    } else {
      before += value;
    }
  }
  // The displayed URL must itself be the complete contiguous hyperlink, not merely
  // coexist with a matching link mark elsewhere in the paragraph.
  if (before.trimStart() !== prefix || linked !== href || after.trim()) return;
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
        current = { index, title: displayText(block), sources: [] };
        criteria.push(current);
      }
    } else if (section === "next project action" && block?.type === "paragraph" && !nextAction) {
      const action = displayText(block);
      // Ignore paragraphs containing only whitespace/default-ignorable formatting.
      // Keep the original text of meaningful actions, including multilingual joiners.
      if (/[^\s\p{Default_Ignorable_Code_Point}]/u.test(action)) nextAction = action;
    } else if (current) {
      const candidate = source(block, "Test run");
      if (candidate && /^https:\/\/github\.com\/[\w-]+\/(?!\.{1,2}\/)[\w.-]+\/actions\/runs\/[1-9]\d*$/.test(candidate)) {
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
