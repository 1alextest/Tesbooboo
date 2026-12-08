# T-462 Telemetry comparison

**Decision.** Evaluate an optional precision display inside Zyra's existing turn trace as the first design alternative. The frozen native trace already supplies the required inputs. Another data collector, an external exporter and a plugin runtime would each need an additional use case. This exercise establishes a difference in what the displayed labels can distinguish. Human investigation speed, adoption, production latency and release independence remain unmeasured.

## Existing workflow and evidence

On a finished reply, Tesbo can reopen the turn's chronological trace. It displays stage, attempt, outcome and, for closed stages lasting at least one second, duration rounded to whole seconds. The native version-1 recorder opens and closes a stage at the next boundary or turn completion. The interval measures elapsed time between reported boundaries. Identifying a provider, process or device responsible for a delay would require evidence tracing that specific operation. A legacy message can have a null trace. Stage history and opt-in Langfuse instrumentation have distinct owners. [Native recorder](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/src/legacy/zyra-turn-trace.ts) · [Existing finished trace and duration labels](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Frontend/app/%28app%29/projects/%5Bid%5D/agents/zyra/page.tsx#L812-L880) · [V128 historical nulls](https://github.com/1alextest/Tesbooboo/blob/fa95f14dc711b23f3ff6f01b77eb15015a53d5e1/Tesbo-Backend-Nest/migrations/V128_zyra_chat_trace_and_claims.sql)

## Executed comparison

Node v24.22.3 loaded the exact TypeScript recorder from the pinned commit. The harness checked both source Git blob identities and the UI's threshold, rounding and order against its implementation. For six deterministic timelines it compared a model of those display rules with a proposed read-only renderer, using identical recorder output in both arms. Only an isolated recorder ran. React, database writes, live SSE, Langfuse and provider calls did not participate.

| Timeline | Existing closed-row duration labels in chronological order | Precise interval answer |
| --- | --- | --- |
| Clear delay (100, 3200, 120 ms) | blank, 3 s, blank | routing, attempt 1, 3200 ms |
| Subsecond (100, 850, 200 ms) | blank, blank, blank | routing, attempt 1, 850 ms |
| Rounded collision (100, 1210, 1390 ms) | blank, 1 s, 1 s | generating, attempt 1, 1390 ms |
| True tie (100, 1250, 1250 ms) | blank, 1 s, 1 s | routing and generating, both 1250 ms |
| Repeated generating stage (1700, 1600, 100 ms) | 2 s, 2 s, blank | generating, attempt 1, 1700 ms |
| Zero (0, 0, 0 ms) | blank, blank, blank | all three tie at the clock's recorded 0 ms resolution |

All six matched the independently specified fixture outcomes. A three-way control used the same stage order, row labels, statuses and total of 2700 ms. The two final recorded intervals were 1390/1210, 1210/1390, and 1300/1300 ms. The correct answers were routing, generating and both. The current display model could not distinguish those fixtures, while both the raw timestamps and the proposed presentation could. This result isolates presentation precision from the value of instrumentation. Nine additional controls exercised legacy nulls, an open snapshot, empty steps, an unsupported version, an invalid timestamp, overlap, reversed order, duplicate attempt identity and a missing close. Each returned the expected partial or unavailable state and withheld a final ranking. No raw metadata appeared in the complete outputs. One separate real 80 ms timer inside the isolated recorder produced the observed interval recorded in the JSON receipt. This checks the recorder against wall time without invoking the full chat pipeline.

## Reproduction

From a checkout containing the pinned source files, run the following with Node 24. The first argument is the repository root and the optional second argument is a destination for synthetic native input fixtures.

```sh
node --experimental-transform-types /path/to/telemetry/run.mjs /path/to/Tesbooboo /tmp/t462-native-samples.json
```

[Run the comparison](run.mjs) · [Candidate read-only renderer](rank-stage-intervals.mjs) · [Recorded results](observed.json)

For participant testing, use identical trace histories and access for each condition, vary which view is presented first, and ask the tester to cite the longest recorded stage and attempt or explain why it cannot be determined. Include the clear case, an interrupted turn and a precision collision. Record correctness, time from opening the disclosure to submitting an answer and any requests for help. An application performance diagnosis should receive credit only if evidence beyond these stage boundaries supports it.

An [informed lifecycle challenge](../variation/results.md#informed-qa-follow-up-and-corrected-contract) found one additional malformed input for which the frozen ranking renderer reported partial. The running turn contained recorded steps and no active last step. The corrected renderer now uses the shared validation of a whole native snapshot. In isolation, a running turn with *zero* observed steps is legitimate and returns partial. A finished turn with zero observed steps offers no ranking. Rank completion describes the supplied trace. Preserving a historical answer requires authorized access to the same captured version. Stage boundaries alone cannot establish which service consumed the interval or whether every relevant event was recorded.
