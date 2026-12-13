// The block position is stable only inside one immutable KB snapshot. Titles can repeat.
type Block = { type?: string; attrs?: { level?: number }; content?: { text?: string }[] };

export function planCriteria(json: unknown) {
  const doc = json as { type?: string; content?: Block[] } | null;
  const criteria: { index: number; title: string }[] = [];
  if (doc?.type !== "doc" || !Array.isArray(doc.content)) return criteria;
  let inSection = false;
  doc.content.forEach((block, index) => {
    if (block?.type !== "heading") return;
    const title = Array.isArray(block.content)
      ? block.content.map(part => typeof part?.text === "string" ? part.text : "").join("").trim() : "";
    const level = block.attrs?.level;
    if (level === 1 || level === 2) inSection = level === 2 && /^acceptance criteria$/i.test(title);
    if (inSection && level === 3 && title) criteria.push({ index, title });
  });
  return criteria;
}
