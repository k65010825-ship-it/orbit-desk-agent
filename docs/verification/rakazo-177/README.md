# #177 G1: independent acceptance baseline

Baseline source: OpenDot `2467d08e575db56c4d25679dcb4a5a85c2a813db`; upstream reference: Rakazo `572755b4179c88f0303a3026023331b1c3ed5f87`. This is an acceptance plan and fixture baseline, not a claim that the epic or any visual port has passed. #171 must supply its actual captured reference states and provenance before comparisons can be scored. Record each candidate's exact commit and the combined integration SHA; results at another SHA do not transfer.

## Evidence matrix

For each applicable cell capture both products at the same viewport, theme, state and comparable text/data length. Record reference and candidate SHA, screenshot paths/digests, setup, geometry, interactions, differences and outcome. Screenshots alone cannot pass behavior. Desktop widths 1280, 1440, 1920; phone widths 320, 360, 390, 430; include a tablet, light and dark. Use actual dimensions/heights and device scale in each run record.

| Surface | Required states and behavior | Current status |
| --- | --- | --- |
| Desktop Web / Electron | list, private chat, Group, Child, Computer, settings, empty, error; rail and composer geometry; navigation and keyboard | pending reference and candidate comparison; Electron separate |
| Mobile Web / PWA | same applicable states; list/chat back, keyboard, safe area, draft, attachment, sheet | pending reference and candidate comparison; simulated viewport is not a device |
| Product behavior | account switch clears prior cache; history deep link; draft, offline recovery, deduplicated send, Stop, revoke and approvals | pending candidate-specific real API/DB runs |
| Physical device | iOS and Android, PWA keyboard, safe area, background/recovery | not run; no device evidence |
| Node contract / journey | actual Pi loop with loopback model, strict request and tool sequence; create Dot/Group/Child and grants through product entry | existing fixture suite is partial; #176 integration pending |
| Computer replay | browser against synthetic site; independently read effect/artifact; disconnect, lost ACK, recovery, changed target, revoke and Stop | pending #174/#175 contracts and actual commits |
| Model / Live Flow | authorized fixed model and budget, repeated runs including failures; isolated site and real approval/takeover APIs | not run; no spend authorized; no production effects |
| Memory / observations | on/off and subtask privacy; native attempt association with redacted data | existing fixture suite is partial; live exporter and combination pending |
| Routine / artifact | duplicate wake and safe structured result | pending #176 actual commit |

Existing `web/tests/e2e/conversation-shell.spec.ts` exercises real isolated HTTP/SQLite and screenshots, geometry, navigation and simulated keyboard at 1440 and 390; `product-session-continuity.spec.ts` exercises browser/real product API with a simulated provider. They are useful starting points, not proof of the full matrix above. Existing `scripts/evaluation` is the source of fixture case identities and gates. Its report identifies the snapshot and declared fixture digest; it does not establish real model, device, Langfuse export, or cost.

## Reproduction and report

Install the three lockfile dependencies locally (`npm ci` at root, `web`, and `container/agent-runner`). The runner archives committed HEAD, builds that source and uses private temporary HOME and scratch. It excludes uncommitted changes. Its host variant does not enforce a network sandbox; see `scripts/evaluation/README.md` for the Docker option and its limits.

```sh
node scripts/evaluation/run-isolated-regression.mjs /absolute/new-fixture-report.json
node scripts/evaluation/rakazo/report.mjs /absolute/new-fixture-report.json FULL_40_CHARACTER_SOURCE_SHA /absolute/new-fixture-report.html
node --test scripts/evaluation/rakazo/report.test.mjs
```

The renderer refuses stale revision, malformed report or an existing output file and escapes report data. Keep raw reports/screenshots in a private location, review them for secrets before sharing; no automatic upload occurs. Record OS, Node, browser, commands, exit codes, all failures and skips alongside each run. A missing required assertion is failure; a non-required skip is visible and never a pass. An HTML report does not certify overall acceptance. For actual Langfuse links use the existing product mapping of committed message to unique native task/attempt and trace; absent or ambiguous identity is unavailable, and collector acceptance is not proof of visibility. Do not export memory contents, screenshots or credentials.

## Integration contract

When #171 lands, pin its reference manifest SHA and paths and compare matching states. For #172–#176, test each delivered commit and then the exact combined SHA. For each defect record setup, commit, deterministic steps, observed and expected results and privacy-reviewed evidence; send to the owning implementation line. Do not alter capability defaults or claim pending/unsupported features are supported. G2/G3 remain open until their specific dependencies and evidence exist.
