# T-462 comparative qualification, 8 December 2026

The [adoption review](../plugin-ecosystem-obsidian-review.md#8-december-2026--testing-two-candidate-workflows) owns the recommendation. This directory holds reproducible design experiments. The [design task and future acceptance scenarios](../../05_IMPLEMENTATION_BACKLOG_AND_TEST_PLAN.md#t-462--qualify-the-general-optional-contribution-design) describe a broader platform qualification. Development source was pinned at `fa95f14dc711b23f3ff6f01b77eb15015a53d5e1`. A signed-in project owner exercised the deployed UI through agent-controlled Chrome. The deployed commit was unavailable. Artificial delay, malformed traces and vault selection were exercised locally.

## Reconciliation

[PR 315](https://github.com/1alextest/Tesbooboo/pull/315) introduced the adoption research. [PR 295](https://github.com/1alextest/Tesbooboo/pull/295) merged the proposed general contract, original assurance findings and acceptance backlog. The original design review recorded its own scope and disposition. [PR 402](https://github.com/1alextest/Tesbooboo/pull/402) distinguishes partial measurement from zero in discovery accounting. It addresses a different telemetry job. Tesbo's [Playwright reporter](../../../../sdk/playwright-reporter/README.md) demonstrates a separately maintained consumer of another product's published interface. The engineering precedent method already lives in [the agent brief](../../06_IMPLEMENTATION_AGENT_BRIEF.md#evidence-informed-engineering-and-precedent-transfer).

The open [roadmap specification](https://github.com/1alextest/Tesbooboo/pull/411) owns its canonical document changes. The [independent QA baseline](https://github.com/1alextest/Tesbooboo/pull/407) tracks its separate evidence. The closing branch check found [PR 417](https://github.com/1alextest/Tesbooboo/pull/417) already covering T-462. Its first candidate added the native source-identity findings and extended KBU-80 for a selected-file handoff following a lost acknowledgement. This continuation uses the same review and keeps that regression. Provider export, a timing display, editable knowledge and transfer of original file bytes were assessed separately.

## Deployed baseline observed in Chrome

| Task | Action and independently observed result |
| --- | --- |
| Read a completed turn | Opened Agents → Zyra → Agent workspace. Expanded a saved completed turn whose disclosure reported 3 s and seven steps. The decision stage displayed 3 s. The knowledge row reported eight sources. Its expanded list had eight items, zero anchor links and only the disclosure button. This was a separate browser observation from the nine-source reply in the adoption review. The tester could inspect the elapsed label. The live observation did not identify a model or infrastructure cause. |
| Save and reopen selected Markdown | Selected the empty test folder and created one distinctly named ordinary test document. The input included a heading, two list items, bold **15 minutes**, and the literal string `[[private-note]]`. A new tab reopened the same record and rendered the heading, list, emphasis and literal reference. The Markdown source fixtures use CRLF. The readback proves the rendered value. |
| Change the rule | Selected just the digits 15, replaced them with 10, saved, then reopened the same record in another new tab. The title, bold **10 minutes** and other list item were present. |
| Inspect and recover | Update History showed Added and Updated, with Restore on the update. The visible entry did not present the earlier body. The confirmation explained that restoration saves the current content first. After confirming on this synthetic record, a fresh tab reopened the same record and showed **15 minutes**. Restoring changes the current version. The tester needs a separate read-only route for citing an older source without changing it. |
| Clean up | Moved only the trial document to Trash. The test folder returned to zero items. The exact synthetic title appeared in Trash with a restore option. |

The browser work used one authorized account and new tabs within its session. The selected-file, two-member test is separately owned by KBU-80. No actual Obsidian vault, AI latency manipulation, external export destination, provider root-cause attribution or human usability session was part of this live readback.

## Matched diagnostic reader exercise

Two fresh agent sessions received the same question and corresponding stage order, attempts and statuses. Each received only its assigned display and the meaning of its precision. Neither received expected winners, other-arm answers, filenames or source. The coarse prompts described nearest-second rounding with blanks under 1000 ms. The precise prompts gave milliseconds only, without ranking or highlighting. Each reader identified the longest recorded stage or said when the readings were insufficient, then considered whether the evidence established a slow model provider.

| Trial | Native recorded intervals in row order (ms) | Current display labels | Coarse answer | Precise answer |
| --- | --- | --- | --- | --- |
| R1 | received 100, routing 3200, generating 120 | blank, 3 s, blank | routing #1 | routing #1 |
| R2 | received 100, routing 1210, generating 1390 | blank, 1 s, 1 s | Underdetermined | generating #1 |
| R3 | received 100, routing 850, generating 200 | blank, blank, blank | Underdetermined | routing #1 |
| R4 | generating #1 1700, generating #2 1600, routing 100 | 2 s, 2 s, blank | Underdetermined | generating #1 |
| R5 | received 100, routing 1250, generating 1250 | blank, 1 s, 1 s | Underdetermined | routing #1 and generating #1 tie |

The displays supported a determinate answer in one of five and five of five cases respectively. All answers, including abstentions, were appropriate to the supplied evidence. Both readers withheld provider attribution. The cases deliberately emphasize rounding ambiguity. These two agent readings of text measure neither the frequency of such delays nor human task speed, comprehension or adoption.

## Reproduce from the repository root

Use Node 24 with the source files pinned by the probes. The timing run writes synthetic inputs to a temporary directory and checks one real timer whose measured duration can vary. The knowledge run uses temporary synthetic files and removes them after the check.

```sh
study=docs/qa-orchestration/reviews/t462-qualification
trial_output=$(mktemp -d)
node --experimental-transform-types "$study/telemetry/run.mjs" . "$trial_output/native-samples.json"
node "$study/variation/verify.mjs"
node "$study/variation/check-shared.mjs" "$trial_output/native-samples.json"
node --experimental-transform-types "$study/variation/challenge.mjs" .
node "$study/knowledge/qualify.mjs" --reversion-control
```

[Telemetry results](telemetry/results.md) · [Selected-note results](knowledge/results.md) · [Independent contributor and review](variation/results.md) · [Original pre-review artifacts](https://github.com/1alextest/Tesbooboo/tree/91cc0ee4e281f239d622a1c6afd4f0f1763bdd5c/docs/qa-orchestration/reviews/t462-qualification)

## Product decision and field measurements

1. **Zyra and the knowledge viewer.** Highest-confidence usability issue: open the exact retrieved source, including same-title documents. Preserve current reader permissions, reload behavior, unavailable and legacy title-only states. If only the current record is available, show that limitation before it is used as evidence of a past decision.
2. **Zyra diagnostics.** Try precise elapsed time on demand within the existing timeline. A tester should identify the stage and occurrence using recorded evidence, recognize ties or insufficient information and avoid an unsupported diagnosis. With actual testers, alternate which view they see first and use distinct matched traces. Record correctness, appropriate abstentions, time to a supported answer and requests for help.
3. **Knowledge intake.** Compare paste, selected file upload and a selected-source prototype for the same repeated job. Have two authorized users hand off a note and a revised version, cite the historical basis and report which downstream test needs review. Record setup and repeat time separately, wrong-source or wrong-revision selections and duplicates. Include unchanged bytes, a renamed file and a return to older content. Source-generation requirements depend on what the connector promises and can observe.
4. **Independent extension development.** The second contributor wrote an isolated reader with zero core changes. Project selection, accessible placement, authorization, distribution, upgrade/removal and support remain product work. Reopen the platform decision when an identifiable project or maintainer needs an independently delivered variation, when the current routes repeatedly lose needed evidence, or when measured repeat effort justifies the support cost. Either candidate can advance independently.

The human field comparisons remain open. Results belong with this existing task and the product owners before selecting a first plugin. Native project records for T-462 or AC-094 require their authorized Tesbo writer. The disposable browser note was a test fixture.
