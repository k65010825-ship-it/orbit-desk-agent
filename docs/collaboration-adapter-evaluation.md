# Collaboration adapter and evaluation gates

Node collaboration is disabled by default. The opt-in flag admits only the
existing experimental private Node path; it is not release approval. The
implemented private Node operations are advertised as opt-in, with recovery and
release approval still pending their respective evidence gates. Coding and
Cloud remain unsupported for every operation, regardless of flags. Group and
Goal bridges remain unsupported. Host mapping routes and authority checks are available under the opt-in private
Node path, but neither bridge is wired to cross-context execution or Goal
settlement.

A Group bridge needs a durable, owner-approved mapping from an exact child
thread to an exact active Group member, including group, member revision,
profile, workspace and grant identity. Recheck the thread owner, tree epoch,
group membership, current execution grant and member authority at every effect.
A private thread message is not a group message; no automatic broadcast is
allowed. Group question/reply still goes through member-inbox-v1 with its
existing lease, provenance, TTL, ACL and cancellation checks. Do not infer the
mapping from a matching profile or allow model text to choose authority.

A Goal bridge is an explicit association to an existing private tree for
read-only native completion evidence and cancellation. It does not spawn or
wake children. The existing Goal scheduler owns its run budget and approval
checks; child model and tool effects remain governed by the tree's own budgets
and grants. Existing child usage is not retrospectively charged to a Goal.
Goal approval never transfers to a child. The association freezes the current
Goal run and lease and is rechecked with the tree epoch on every receipt read.
Goal cancellation atomically records the cancelled Goal and its tree Stop
intent, then fences and stops the associated tree through the existing Stop
service. Pending or uncertain stops remain visible and retryable and never claim
an already dispatched effect was undone. A native child receipt is readable
proof, not automatic Goal completion: existing Goal settlement continues to
verify its own lease, snapshot and acceptance criteria.

The D integration must expose owner-authorized edge/tree lookup, live ACL and
cancel epoch checks at effects, and committed native source/answer evidence.
Until that integration and fault tests exist, these are requirements and the
bridges are not enabled.

## Evidence reporting

The versioned public synthetic scenario manifest is
`scripts/collaboration-eval/cases.mjs`: 22 cases across the requested scenario
families. `report.mjs` expands every case across single Dot, existing Group,
and Parent–Child. It records a full revision, environment, provider class,
native source and hashes of locally retained evidence files. Missing results
and metrics stay unmeasured, not zero. Results without an observed native
source and artifact cannot be recorded as pass or fail. The report is a
structured evidence index, not an execution harness or independent proof that
an assertion is correct; review each source and artifact. Keep private prompts,
credentials and unredacted user data out of artifacts.

Run `node scripts/collaboration-eval/report.mjs INPUT.json EVIDENCE_ROOT OUTPUT.json`.
Input requires `revision` (40-character SHA), `environment`, `providerKind`
(`synthetic` or `real-model`) and optional `results`. Each result names
`caseId`, `baseline`, `status`, `reason`, optional `nativeSource`,
`artifacts` (relative paths) and `metrics`. Numeric metrics are observations;
use an object containing `status` and `reason` for unsupported,
not-applicable or unmeasured metrics. Generate separate reports per SHA,
environment and provider class. A scenario that does not apply to a baseline
must explicitly explain why. Native source identifiers must refer to actual
observed execution, not a mock asserted to be native.

Gate 0 requires schema migration, rollback/backup, ACL and feature flag
evidence. Gate 1 requires the native Node closed loop, faults, isolation and
full regression. Gate 2 requires desktop and phone UI with actual navigation.
Gate 3 separates Node, Cloud Worker typecheck, local workerd plus Host
Authority, deployed Cloud, Coding and provider evidence. Gate 4 requires
executed comparisons and per-case attribution, not merely a manifest or report
generator. Old-SHA results, synthetic providers and a browser fixture do not
prove the new SHA or real-model behavior. No performance or cost improvement is
claimed without comparable measured results.

The synthetic runtime probe can be run on a clean, committed checkout with
\`node scripts/collaboration-eval/build-and-run.mjs EXPECTED_SHA /absolute/path/evidence.json\`.
It builds the backend and agent runner, fingerprints the emitted code and
lockfiles, and checks the same SHA and fingerprint before execution. Set
\`COLLAB_EVAL_CASES\` to comma-separated case IDs for a smaller probe; omit it
to submit all 22 prompts to fresh single-Dot sessions and Group relay runs.
The fixture's scripted responses only measure execution provenance, model
request count and elapsed time. They do not implement the scenario-specific
faults, assess answers, exercise member-inbox or establish a comparable
benchmark; all task outcomes remain unmeasured. Parent–Child and real-model
runs require separate drivers and evidence. Runtime failure is recorded as a
failed execution probe, not as an evaluated scenario result.

The internal bridge admission service stores immutable child-to-Group-member
or child-to-Goal-run bindings and rechecks both authorities on use; it does not
send Group messages or settle Goals. The host schema registers its binding tables through the integrated migration. The caller must provide D’s trusted
private-tree authority and committed-native-receipt verifier, never callbacks
from model or HTTP input. Goal budget, approvals, cancellation, and settlement
still require integration with the existing runtime and scheduler.

The first three v2 research briefs have a deterministic JSON answer oracle in
`grade.mjs`. `run-real-single.ts` runs those briefs in isolated single-Dot
Node sessions through a real-provider observer and checks committed source and
answer digests before grading. It requires an externally managed private model
configuration, a clean checkout and a build receipt for the same SHA. It stores
hashes, verdicts and provider-reported token usage, not model text or secrets.
An unavailable provider or missing native proof remains unmeasured. The other
case/baseline combinations need their own scenario-specific drivers and oracles.
`run-real-group.ts` uses the same three briefs with a three-member relay and
checks each observed provider request against a frozen Group input and each
completed turn against a Product/native source before grading the final public
answer. Protocol failures and provider failures remain visible. It is a small
quality probe, not a complete Group comparison or a long-task benchmark.
The real-provider drivers stop after an upstream HTTP 429. Subsequent Product
Runtime retries within that same case receive a locally generated 429 to prevent
additional provider calls; reports separately count upstream calls and suppressed
retries. Unrun cases remain unmeasured.

For synthetic Group regression evidence, `run-member-faults.mjs` runs five
member-inbox checks and `run-group-controls.mjs` runs seventeen additional
control checks. Both require a matching clean SHA and build receipt and use one
Vitest worker. Results are exact test assertions, not the 22 benchmark case
outcomes; the latter remain unmeasured until their own drivers execute.
`diagnose-provider.ts` performs one direct real-provider request without Product
Runtime retries and saves only status, whether an answer exists and whitelisted
rate-limit metadata. Run it only in an authorized provider window.

The versioned `collaboration-offline-controls-v1` manifest fixes 22 actual
Group control tests. `offline-report.mjs` requires matching SHA and proof hashes
and lists every case for single Dot, Group and Parent–Child; unexecuted
baselines and unavailable metrics remain unmeasured. Three scripted answer
oracles exercise synthetic transport and projection only, not model reasoning.

The offline report also enumerates fourteen distinct Parent–Child native control
assertions and three scripted fixed-data answer checks. Each case lists the
three baselines separately; an architecture-specific assertion is not counted
as a result for another baseline. The 20 crash iterations in the recovery test
exercise one lost-ACK checkpoint and are not 20 different crash phases.
Reserved and provisioned stages have database/Host replay coverage; submitted
has a crash checkpoint; consumed has proof and failed-generation rebinding;
final/message has repeated lost-ACK crashes; the waiting subscription has a
separate pre-FINAL crash/restart check. Real model quality and cross-baseline
cost comparison are deferred at the user's request.
