### Independent second consumer — repeated stage history

**Question.** Could a second contributor implement a different read-only diagnostic view using the documented input alone? The table below records the original first pass. A later informed review found incompatible interpretations and amended the experimental contract. This agent had the task brief, the other contributor’s written v1 input contract and the current [native type](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/legacy/zyra-turn-trace.ts#L19). The brief asked for a variation. The agent selected a chronological retry history that shows observed attempts of retried stages and their recorded intervals. The first contributor’s implementation and fixtures were unseen through the first successful run and hash. Stage references apply within the input turn. Times represent recorded intervals between stage boundaries.

| Observation | Result |
| --- | --- |
| Original run | The frozen `node verify.mjs` on Node 24.22.3. All 18 assertions passed. |
| Independent result | The view showed both observed attempts, including equal intervals, attributed statuses, zero elapsed, an open attempt with unknown elapsed and a separately supplied second attempt with no invented prior details. It refused contradictory time ordering, duplicate stage/attempt, malformed input and an unsupported trace version. |
| Data scope | The output uses stage label, attempt, status, observed interval and turn outcome. Fixture metadata contained a sentinel excluded from every rendered row. Actual native stage labels are treated as display data. JSON output would still require appropriate native presentation, access checks and safe encoding if exposed in a product. |
| Reopening and omission | The consumer left the original serialized source unchanged. The test could read its first status with ordinary JSON alone, or call the renderer again to reproduce the output. This verifies the local payload round trip for the same retained bytes. Tesbo installation, removal, access checks, storage and a reopened browser view are separate unexecuted checks. |
| Change surface | New ESM function with one exported entry point, zero package dependencies, zero Tesbo code changes. Cases used Node’s standard assertion library. No UI registration, configurable enablement or core release was attempted. |
| Assistance and timing | Task brief + one written contract + native type; zero clarification questions or implementation assistance before freeze. From reading the contract at 06:56:32 UTC to first verified digest at 06:57:26 UTC on 8 December 2026: 54 seconds of agent wall time. This observation does not estimate human effort or savings versus core development. |
| Frozen identities | `retry-history.mjs`: `2b6b7ac66d342480310492ea3afc832af4f31631d3712333a24216410137a642`. `verify.mjs`: `ac7b979fbb381bb4ab5fad80666881629f575a0d530af3f28e3ee989b31f6fe2`. |

**Initial disposition.** A second renderer consumed native v1 input. The adverse cases below subsequently exposed a shared validation requirement. A shared registry, UI discovery system, new data owner or publicly maintained API would require evidence of a distinct user/maintainer need. Permissioned access, retained readability under actual removal and operation-level timing would require additional proofs at their existing owners.

**Cross-contributor run after freezing both original digests.** The trace author supplied 15 inputs, including six completed traces produced by the native recorder using controlled clocks. Input digest `87e8477013901506966204fb2fe517a5c53e392c8028a82a358b7147185a3059`. The original cross-check ran `node check-shared.mjs /path/to/native-samples.json`. The frozen function consumed all 15. On the retry scenario it returned the supplied generating attempts 1 (1,700 ms) and 2 (1,600 ms), both marked OK by the native recorder. Five other completed traces returned an empty retry list. Two valid partial/empty cases also produced empty lists, indicating no retry rows in the supplied observations. Seven absent, incompatible or inconsistent cases returned unavailable. The two input code digests were unchanged. This cross-run verifies compatibility with controlled native output, including newly supplied IDs and timings. It did not reproduce a user's retry.

**Incremental behavior over the present UI.** The [current trace component](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Frontend/app/%28app%29/projects/%5Bid%5D/agents/zyra/page.tsx#L824) already displays retry attempt numbers and outcome. The independent consumer filters the supplied trace to retried stages and preserves recorded millisecond intervals. It does not establish demand for another renderer. A terminal outcome or a blank retry list cannot establish logging completeness or absence of an unobserved retry.

#### Informed QA follow-up and corrected contract

The frozen repeat view accepted all seven additional inputs in the following test. The frozen ranking view refused six and returned partial for the last. These mutations challenge what a whole native recorder snapshot can mean. They supply no evidence of malformed production records.

| Constructed input | Corrected result from both experimental readers |
| --- | --- |
| Running turn with a finish timestamp, or terminal turn without one | Unavailable in each case |
| Terminal turn ending with an active open step | Unavailable |
| Closed step without an end timestamp, or active step already ended | Unavailable in each case |
| Whole snapshot with the middle occurrence of a repeated stage removed | Unavailable |
| Running turn with observed steps all closed | Unavailable |

The corrected [whole-trace reader](../trace-record.mjs) applies the recorder's boundary, outcome and occurrence rules before either view filters. A missing first occurrence had passed the original variation test. For a whole trace this is now refused; a supported filtered excerpt would need an explicit format, its own identity and its own validation. An empty running snapshot is valid and partial. A terminal empty snapshot can be read, provides no ranking and shows zero recorded repeat rows. The valid six completed comparison outcomes still matched the native fixtures. Corrected behavior came from informed joint review after the blind exercise.

[Native recorder](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/legacy/zyra-turn-trace.ts#L149) numbers openings of each stage in a recorder. Its status can be OK on both openings. The exercise generated 25 openings of one stage and observed all 25. A later stage metadata update preserved attempt 25. The configured item cap retained 20 of 25 metadata items and their original count. The inspected native writer stores the serialized snapshot. The native resume path starts another recorder. In the test, a new recorder's first resuming stage was occurrence 1 even with resume attempt 3 in its metadata. An evidence citation must identify the actual captured snapshot and stage occurrence to support historical comparisons. Persisting an updated trace on a resumed message can replace earlier bytes. [Native resume writer](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/legacy/legacy.service.ts#L19812)

Reproduce from the repository root using Node 24. The first line generates the matched native samples. The last script also accepts an optional final directory containing the frozen original pair of consumers to reproduce the original counterexamples.

```sh
trial=docs/qa-orchestration/reviews/t462-qualification
node --experimental-transform-types "$trial/telemetry/run.mjs" . /tmp/t462-native-samples.json
node "$trial/variation/verify.mjs"
node "$trial/variation/check-shared.mjs" /tmp/t462-native-samples.json
node --experimental-transform-types "$trial/variation/challenge.mjs" .
```
