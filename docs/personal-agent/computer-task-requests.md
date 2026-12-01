# ComputerTask: native owner requests

An optional **request-only** path is enabled by both existing private
collaboration opt-in and `MINICLAW_COMPUTER_TASK_REQUESTS=true`. It is off by
default, does not change device or image grants, and is unavailable to normal
Child, Group, Goal, Cloud, channel and handoff Sessions. A private root model
can call `computer_task` with a bounded goal. The host verifies the actual active
Pi ToolTask, call and full source-input identity, confirms its current Product
input belongs to the owner and has not been cancelled, and persists one inert
request. The tool returns `awaiting_owner` with `execution: not_started`.

The request itself is not a ComputerTask Session, model selection, image consent,
device authorization or evidence of an effect. It contains no screenshot or
model context snapshot. Conservative sensitive-text screening rejects some
credential-like goals; it is not a general redaction guarantee. At most three
live requests per root are retained for up to 15 minutes. Exact native retries
return the same row; conflicts fail. Cancelled inputs, failed inputs and stopped
or changed tree epochs are excluded from the owner projection. Lists are
read-only, owner scoped, and never create work. Pending requests can be stopped
idempotently even when the root runtime is blocked. Before a native lease this
is a pending-request fence only. Once a verified native lease exists, Stop also
attempts to abort its exact parent generation. `nativeAbort: requested` records
the native abort request, `already_terminal` records a terminal native task,
and `uncertain` makes no claim that abort succeeded. There is no device effect
in this slice.

Authenticated endpoints under `/api/groups/:jid/sessions/:sessionId` are
`GET /computer-task-requests` and
`POST /computer-task-requests/:requestId/stop` with `{ "userIntent": "stop" }`.
They expose only safe request metadata to the owner and reject a Child as root.
`POST /computer-task-requests/:requestId/model` accepts only `{ "profileId":
"..." }` for an active owner-owned Agent profile with an explicit model
configuration. The server freezes the profile, model identity, non-secret
configuration digest, and process-scoped connection revision while the request
is live. It requires a vision declaration but reports image support as
`unverified`; it never calls the provider. Identical selections are idempotent;
a different profile, changed connection, stopped request, or invalid source
fails closed. The receipt does not authorize images or execution, and a future
independent Session must revalidate it and bind its own Session fingerprint.
A request stores the native generation ID from the verified ToolTask source.
Stop can target a later generation consuming the same input, so pending or
applied abort controls conservatively fence model selection while the source
input remains unsettled; a matching original generation remains fenced after
settlement. A rejected control stops fencing. This can temporarily hide an
unrelated in-flight request after an earlier abort. Requests created before the
generation mapping existed are hidden and cannot be upgraded by guessing an ID;
owner Stop remains available. Request and control admission use the product DB
transaction boundary. This fence is not native task cancellation or device Stop.

`GET /computer-task-requests/:requestId/model` returns the selected profile,
provider and model for a live owner request (or null before selection). It is a
historical projection with `connectionStatus: not_checked`; it neither exposes
the connection revision nor verifies the current provider or image capability.
For an existing active, image-enabled Computer MCP grant for the parent Session,
`GET /computer-task-requests/:requestId/image-consent?deviceConsentId=...`
shows a proposal containing the task goal, frozen profile/provider/model,
Computer, purpose, expiry and digest. `POST` to that path with
`{ "deviceConsentId": "...", "digest": "...", "decision": "allow" | "deny" }`
records the authenticated owner's decision exactly once. The digest is rebuilt
from the verified request, frozen connection and current server-derived Computer
binding inside the request transaction. Different scope, opposite decision,
revocation, changed provider, expired request/grant and source Stop fail closed.
The owner may retry the same decision. `POST` to the image-consent path's
`/revoke` suffix with `{ "userIntent": "revoke_image_consent" }` records a
separate immutable, terminal revocation, including when the request is stopped,
expired or its runtime is blocked. Concurrent or later allow decisions cannot
cross that fence, including when revocation arrives before any decision. It
does not revoke the device grant or claim to stop native or device execution.
Every future image-dispatch path must verify the decision and absence of this
revocation at its effect boundary. The grant must already permit images;
this route never upgrades a previous grant. The decision authorizes no device
command or task Session, sends no image and does not prove model image support.
The proposal is not the final E1 task contract: before any later admission or
image dispatch, the independent task must bind the exact approved proposal and
revalidate the owner decision, E1 contract, its own Session/device grant,
connection, native lease and all existing exact-call approvals. A denied or
mismatched decision cannot be reinterpreted as approval.

After an allow decision, `POST /computer-task-requests/:requestId/session` with
`{ "userIntent": "create_task_session", "deviceConsentId": "...", "digest":
"..." }` atomically creates one isolated Product Session and binds a private workspace path
for the exact approved scope. No workspace directory is created in this step;
real resource admission must securely create and validate it after rechecking
the native lease and authority. The selected provider is frozen, and the Session
gets a new fingerprint derived from its own workspace and selected profile;
the parent Session fingerprint is untouched. Exact retries return the same
binding. The new runtime is blocked with no initialized Pi conversation and
cannot receive generic messages or issue device commands. It has not yet
acquired a native lease, a Session-scoped device grant, a task budget, or an E1
contract. Revoked image consent, changed authority or a stopped/expired source
prevents creation and retry. Future admission must revalidate all of these and
use the existing native Pi and device approval paths before changing that state.

Once a blocked task Session and an allow decision exist, the owner may explicitly
`POST /computer-task-requests/:requestId/start` with `{ "userIntent": "start",
"deviceConsentId": "...", "digest": "..." }`. This freezes a start receipt and
uses the existing Product input path to ask the parent to call
`computer_task_start`. A model-issued tool call without that owner receipt and
its exact native-consumed Product input is rejected. The real ToolTask creates
one Pi-owned conversation via the task document, records the actual ToolTask,
generation, child conversation, registry version and source identity, and
holds the native call until completion, Stop, revocation or expiry. A process
restart marks an active or paused lease and execution `uncertain` before the
HTTP server starts; it does not replay the lease or claim any effect stopped.
A failed native abort is reported as uncertain. Revoking image consent fences
the lease and attempts the same native abort without changing the existing
device grant.

During execution, human `view` leases remain strictly read-only and never pause
or grant control. Acquiring human `control` on the Computer resource or calling
`POST /computer-task-requests/:requestId/takeover` (or the child vision model
calling `request_human_takeover` for login, MFA, CAPTCHA, or manual steps
without secrets in chat, DB, or Langfuse) pauses execution into
`awaiting_human_takeover`, cancels pending `act_on_window` approvals, and
fences Agent input. Closing the viewer, refreshing the browser, or device
disconnect never auto-resumes execution. `POST /computer-task-requests/:requestId/resume`
requires explicit owner action, revalidates the frozen model connection
(failing to `needs_configuration` if changed while paused without switching
providers), live image consent, and device readiness, revokes human control to
bump the fencing epoch, and requires a fresh post-takeover `observe_window`
before any subsequent `act_on_window`, never replaying already dispatched or
uncertain actions.

The process-scoped revision becomes unavailable after restart until a trusted
provider write. It is not a dispatch lock and does not serialize model calls
with provider changes. No UI currently approves the request or creates an
executable Session. Image support proof, explicit image consent, separate
ComputerTask Session binding, authoritative device scope, serialized connection
checks, exact-call approval, native Stop/revoke and uncertain-effect recovery
remain pending. Do not treat this request or a successful tool call as completed
work. The real Product HTTP tests use a local synthetic model; no real provider,
Mac, Docker Computer or Cloud acceptance is claimed.
