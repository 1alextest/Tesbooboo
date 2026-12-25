// A wording match is a reading aid. Only the reviewer can establish whether
// actor, conditions, polarity and outcome survived the revision.
type Criterion = { key: string; text: string; normative: boolean };

function words(text: string): Set<string> {
  const stop = new Set(["that", "this", "when", "then", "must", "should", "shall", "with", "from", "into", "only", "each", "have", "will", "they", "their"]);
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 4 && !stop.has(word)));
}

export function alternativeCriteria(prior: Criterion, submitted: Criterion[]): Criterion[] {
  const alternatives = submitted.filter(item => item.key !== prior.key);
  const exact = alternatives.filter(item => item.text === prior.text);
  if (exact.length) return exact;

  const terms = words(prior.text);
  const ranked = alternatives.map(item => {
    const other = words(item.text);
    const common = [...other].filter(term => terms.has(term)).length;
    return { item, score: common < 2 ? 0 : common / (terms.size + other.size - common) };
  }).filter(match => match.score >= 0.4);
  return ranked.sort((a, b) => b.score - a.score).slice(0, 3).map(match => match.item);
}
