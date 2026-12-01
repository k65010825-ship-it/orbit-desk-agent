# ComputerTask E1: intent contract (issue #175)

Status: **fixture only; no task admission or execution**. This slice adds a strict,
versioned intent and a deterministic digest for comparing the entire intent on
resume. It neither creates a Session nor grants access, validates a live grant,
probes a model, persists data, executes a tool, or provides a takeover lease.
There is no user-facing capability enabled by this contract.

## Decision and evidence on main `2467d08e575db56c4d25679dcb4a5a85c2a813db`

`product-runtime-store.ts` makes the Product Session provider and configuration
fingerprint immutable. `product-model.ts` resolves the configured model and
checks its fingerprint at model construction and again when resolving credentials;
configuration declares image input but does not prove the service consumed an
image. The fingerprint covers model, API, endpoint, output limit, image flag and
workspace/profile identity, but not a separate connection revision or every
parameter. Provider configuration exposes `updatedAt`, including on secret
updates, but this timestamp is not a monotonic, non-reusable connection revision;
it cannot safely detect all same-ID changes. E1 requires an opaque
`connection_revision` in its intent and compares it on resume, but the current
product has no verified authoritative revision source wired to this contract.
Admission and resume must remain disabled until a source detects every relevant
configuration and credential change, including same-ID replacement, without
exposing credentials. There is no established safe in-place role switch with a frozen
checkpoint in this product path. A future implementation must use an independent,
authorized ComputerTask Session and bind it to the original input and native
source; E1 does not claim that Session exists or that collaboration recovery is
released. Existing Node collaboration recovery/release remains pending, and
Coding/Cloud/Group/Goal bridges remain unsupported.

`computer-session-provision.ts` grants a session-scoped device capability with
`allow_images: false`. Device image access and exact-call approval continue through
the existing consent, device and MCP paths; this contract cannot upgrade that
grant. Image input needs separate explicit consent and actual model consumption
evidence. Screenshots are authorized attachments, never system instructions;
raw images, login state and secrets must not be sent to tracing or group chat.
The context schema is a serialization boundary only: callers must select and
redact authorized material before constructing it.

## Integration gates

The future #174 facade must supply an authoritative computer identity, target
scope and binding, and validate owner, session, grant/version, expiry and epoch.
The future task admission must freeze an independently selected provider, model,
connection revision and parameters, and verify real image support. On every
resume and effect, it must revalidate live authority and original identity;
a digest match alone grants nothing. Existing native receipts/approvals must be
reconciled before retrying any action. Ambiguous dispatched effects stay uncertain.
View, control and agent execution need distinct permissions and fenced leases;
closing a viewer or reconnecting must not resume input automatically. Verified
results require independent observation or business evidence. These mechanisms,
HTTP integration, synthetic-model lifecycle tests, UI and real vision service
are pending E2–E4, not represented by the fixture.

No Rakazo source code is copied in this slice. Product semantics were informed by
`docs/computer-runtime.md` at Rakazo `572755b4179c88f0303a3026023331b1c3ed5f87`.
