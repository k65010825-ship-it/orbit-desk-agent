# ComputerTask E2: admission and image consent design

Status: proposal and pure fixture only. No HTTP endpoint, persisted consent,
ComputerTask Session, admission, execution, image access or state machine is
implemented. In #174 D1 (PR #181), `supported` in a read projection describes
an existing operation path; it is neither an execution binding nor a grant.

A future owner-authenticated request must bind the E1 task digest, including its
frozen model/connection revision, target and deadline, to an explicit image-use
purpose. The fixture envelope demonstrates matching a response to that exact
request and owner, including expiration and explicit denial. A match is not proof
of authentication, consent persistence, authority, uniqueness or image support.
A server must use authoritative time and an atomic, durable, idempotent receipt
for the original request and decision; a duplicate with different content must
conflict. Revoke or expiry must invalidate later use. Existing device/MCP grant,
consent and exact-call approval remain authoritative; no new table or fixture
can replace them. The existing `allow_images:false` grant is immutable and must
never be upgraded; image access needs a separately authorized image-capable grant.

## Proposed state boundaries

- `awaiting_image_consent`: no image request or model dispatch. Denial ends the
  attempt; retries must preserve the original request identity and decision.
- `awaiting_binding`: even with a consent receipt, no execution until #174
  supplies an authoritative resource/session/target/grant binding and the
  connection revision source and actual model image support are verified.
- `ready_for_admission_check`: an internal candidate, not execution authority.
  Atomically recheck owner, source/input, binding, consent, grant, epoch, deadline,
  budgets, model and connection before accepting a real independent Session.
- `stopped`, `revoked`, `expired`, `failed`, `uncertain`: terminal or blocked
  outcomes with no automatic re-dispatch. Durable transition and effect receipts
  must be designed with existing stores, not inferred from a viewer or UI.

These labels are design language, not implemented persistent states or a release
claim. Every later action and image return needs live authority and existing
approval/receipt checks. Screenshots remain authorized data, never instructions;
no raw images, secrets or login state in traces or group results. Observation or
business evidence must independently verify outcomes. Pending integration tests
must cover concurrent admissions, replay, stop/revoke in flight, restart, and
late results against real HTTP and native ledgers. Actual model image consumption,
real Mac, Docker and Cloud remain separately pending.

## Connection revision prerequisite

The provider file is currently written by both V5 CRUD and legacy V3 helpers
(`writeStoredStateV4` and `writeStoredState` in `runtime-config.ts`); secrets
and configuration can change under an existing provider ID. `updatedAt` is a
wall-clock timestamp and is not a non-reusable version. Neither a caller-supplied
revision, a display projection, nor the E1 configuration fingerprint provides
the required authority. E1/E2 do not create this source.

Before enabling admission, one authoritative version service must cover every
provider configuration and secret mutation, deletion/recreation, legacy
migration, restore and multi-process writer. It must assign a non-reused opaque
revision atomically with the effective connection update, fail closed on an
unversioned or externally replaced file, and revalidate under the same
serialization boundary as request dispatch. Recovery after crash or restore
must never silently resurrect a previously used revision. It must not expose
credentials or a reusable hash of them. Changes to unrelated UI metadata may
conservatively invalidate a task. A partial change to V5 CRUD alone is not
sufficient.

Required integration evidence includes same-ID secret/config changes (including
within one millisecond), legacy paths, concurrent writers, crash between writes,
backup restore, deletion/recreation, and a change racing actual dispatch. These
are pending; callers cannot satisfy this gate merely by supplying a revision.
