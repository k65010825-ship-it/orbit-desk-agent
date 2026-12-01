# ComputerTask intent receipt: storage-only slice

This module is an isolated SQLite primitive and is not connected to the product
runtime or HTTP. It creates no Session, consent, grant, native task, device
command or executable state. It stores one immutable, bounded E1 intent per
parent/request, returns the original receipt on exact retry, rejects changed
intent and wrong owner, and records an irreversible idempotent stop. Expired
requests are rejected before reservation or retry. The `awaiting_consent` state
is not evidence of user consent or authority. A stopped receipt cannot reopen.

The caller must authenticate the owner and validate the native active task,
source input, root/parent/Child ACL, epoch, target and authorized context before
using this primitive. Its checks do not prove any of those facts. Future product
admission must atomically bind the separately provisioned Product Session, the
server-derived #174 resource/grant snapshot, a real durable consent receipt and
an authoritative connection revision; it must revalidate native lease, online
connection, exact approval, ledger and current authority before effects. A stop
receipt alone does not fence a live native task or in-flight device operation.
Recovery must reconcile existing receipts; uncertain external effects are not
replayed. The process-scoped connection revision work in #194 remains a
prerequisite and does not itself serialize check and dispatch. Until integration
and real HTTP lifecycle tests exist, execution and resume are unsupported.


The authenticated Product HTTP stop route is limited to an owned, private root
Session and its exact pending intent. It returns `scope: pending_intent`, not a
claim that native work or a device has stopped. It records the same durable,
idempotent terminal fence. No endpoint creates an intent yet, and no executable
ComputerTask exists. Before execution is integrated, the product Stop path must
fence and abort native work and reconcile device receipts; this route must not be
used as a substitute for those operations.
