# FR-124 practice • Finding review sources

A reviewer changing Skills panel dismissal needs both the manual and the focus policy. In this fixture, the current search also returned a notification-panel instruction and missed the policy. Dense retrieval with the acceptance criterion followed by reranking found the policy in third place, behind the notification instruction. Selecting the Skills subject put both relevant passages first.

**Decision.** Keep this as an offline FR-124/T-461 comparison. A subject can help reviewers narrow results. Incomplete tagging can hide governing material, and a high relevance score can still point to the wrong business process. The evidence does not support automatic linking, approval, a completeness claim or enabling model processing of governed content.

## Design and evidence

The fixture author supplied eight changes and later six new validation changes. Each change has a manual, a policy, and a plausible unrelated passage. Another agent checked applicability, cross-query overlap and controls before seeing scores. These are agent judgments, with no human adjudication. The two libraries stay separate. Queries compete against all 24 or 18 passages, including the other changes' sources. The rankers receive text only. Published cases are now practice material.

The existing [cross-artifact helper](../cross-artifact-calibration.cjs) validates the synthetic inventory and binds returned passages to exact revision v1. Related guidance may be insufficient to prove behavior. For example the investigation manual describes another timed interval but only the policy explicitly preserves accumulated time. This exercise measures retrieval. It cannot establish coverage, policy effectivity, saved reviewer time, operating costs or product conformance.

The current arm mirrors the review_source English PostgreSQL predicate and weighting from LegacyService.searchKnowledgeBase on development c33fced, with synthetic titles from the first five words, stable ID ties, and an already eligible corpus below 50. It runs in memory using PGlite. Expanded search uses the union of title and acceptance-criterion lexemes. Dense retrieval ranks cosine similarity of mean-pooled embeddings. The cross-encoder independently scores each query and passage. All contextual methods use the same title and criterion. The script precomputes pair scores for repeatability and restricts reranking to each method's six candidates. Direct scoring sees all passages. This setup cannot estimate deployed latency.

Each cell below gives **relevant passages found / changes with both sources / unrelated results on positive queries / unrelated results on controls** at depth three. Set A has 16 targets, eight changes and two distant controls. Set B has 12 targets, six changes and four controls. The complete rankings at depths two and three, missed families and candidate pools are in the replay output.

| Method | A | B |
| --- | --- | --- |
| Current title search | 6 / 0 / 4 / 0 | 3 / 0 / 1 / 0 |
| Expanded lexical | 12 / 4 / 12 / 3 | 9 / 3 / 9 / 9 |
| Dense title | 12 / 4 / 12 / 6 | 12 / 6 / 6 / 12 |
| Dense with criterion | 15 / 7 / 9 / 6 | 12 / 6 / 6 / 12 |
| Expanded then reranked | 14 / 6 / 10 / 3 | 11 / 5 / 7 / 9 |
| Dense then reranked | 16 / 8 / 8 / 6 | 12 / 6 / 6 / 12 |
| Direct cross-encoder | 15 / 7 / 9 / 6 | 12 / 6 / 6 / 12 |
| Dense then reranked, positive best logit required | 16 / 8 / 8 / 0 | 12 / 6 / 6 / 6 |

The expanded top six omitted the reopened-bug policy in A and one target in B. Dense top six retained all 28. Reranking still has a cost at depth two. Contextual dense retrieval found 18/28 and reranking found 15/28. The experimental best-logit cutoff of zero was added after A and fixed before B. It suppressed both distant controls in B but returned three wrong suggestions each for invoice imports and marketing approvals. A score above zero has no calibrated probability interpretation.

## Exploratory subject check

A separate agent received shuffled passage IDs and text with a small subject vocabulary. The evaluator supplied simulated reviewer selections after seeing results. This is a favorable exploratory condition. Subject labels are local to this exercise. The six original controls select subjects absent from their libraries, so zero matches there are expected.

| Scope before ranking | A | B |
| --- | --- | --- |
| Matching subject in stable ID order | 15 / 7 / 4 / 0 | 11 / 5 / 3 / 0 |
| Matching subject then dense and rerank | 16 / 8 / 3 / 0 | 12 / 6 / 2 / 0 |
| Remove all manual tags and require equality | 8 / 0 / 2 / 0 | 6 / 0 / 2 / 0 |
| Include unclassified passages and require a positive best logit | 16 / 8 / 8 / 0 | 12 / 6 / 6 / 6 |

With complete labels, subject-aware ranking recovered both targets at depth two for every change. Two extra same-subject controls asked about alphabetical Skills sorting and screenshot size limits. Subject filtering alone yielded two and three irrelevant passages respectively. The logit rule withheld both lists. The missing-tag trial deliberately drops every user_manual label, including decoys. Restoring unknowns admits wrong-subject suggestions again. The next product qualification needs independent human relevance judgments, incomplete and incorrect labels, unknown scope, stale revisions, authority checks and measured reviewer effort.

## Replay

Use a disposable environment from this directory. Tested with Node 24.24.0 and Python 3.12.16. The two pinned ONNX exports and tokenizers are checked by SHA-256 before inference. Only synthetic text is used. No Tesbo database, live API, credentials or hosted inference is involved.

```bash
work=$(mktemp -d)
python -m venv "$work/venv"
source "$work/venv/bin/activate"
python -m pip install numpy==2.3.5 tokenizers==0.23.3 onnxruntime==1.32.0
npm install --prefix "$work" @electric-sql/pglite@0.3.14
fetch_model() {
  base="https://huggingface.co/Xenova/$2/resolve/$3"
  curl -fsSL "$base/tokenizer.json" -o "$work/$1-tokenizer.json"
  curl -fsSL "$base/onnx/model_quantized.onnx" -o "$work/$1-model_quantized.onnx"
}
fetch_model 0 all-MiniLM-L6-v2 751bff37182d3f1213fa05d7196b954e230abad9
fetch_model 1 ms-marco-MiniLM-L-6-v2 a09144355adeed5f58c8ed011d209bf8ee5a1fec
NODE_PATH="$work/node_modules" node evaluate.cjs "$work" > "$work/a.json"
NODE_PATH="$work/node_modules" node evaluate.cjs "$work" validation > "$work/b.json"
sha256sum "$work/a.json" "$work/b.json"
```

Two runs per library produced byte-identical outputs on this CPU. Compare rankings on other platforms if model arithmetic differs.

| Output | SHA-256 |
| --- | --- |
| A | `712180d584263efe5a52bc288123d8e5b2008b0ae1d9a5cdd6f15f9594884a1c` |
| B | `625d8bce0573c796300c69d8d77896f4c4c8e472d2e19b1349bd41d4f90aeb21` |
