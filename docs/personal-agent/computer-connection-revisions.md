# Computer model connection revision: process-scoped precursor

This change introduces a server-generated opaque revision for future ComputerTask
work; it does **not** admit or dispatch a task. A provider V5 write rotates the
revision for all providers, including after configuration, secret, enablement,
default, or deletion updates. Rotation is conservative and happens even for
unrelated metadata. The token contains no provider ID, secret, or secret hash.
Legacy V3 writes invalidate the observation; a subsequent V5 migration can
establish a new observation. Unknown provider and disabled provider fail closed.

An observation exists only in the writing process, after a successful V5 write
and a matching read of the encrypted provider file and its key. Each read
rechecks the file and key identity and bytes. An external replacement, restore,
key change, read failure, or process restart makes the revision unavailable.
No attempt is made to reconstruct a prior revision from a restored file. A
trusted subsequent provider write creates a new revision, never the old one.
The key and config bytes are only held in private process memory for equality,
not returned, logged, or converted into public fingerprints. This relies on a
trusted local filesystem; a complete VM snapshot that also restores process
memory cannot be detected and is explicitly unsupported.

Writers compare the exact read snapshot under an exclusive cross-process write
fence; stale or concurrent attempts fail with a retryable conflict rather than
silently overwriting a successful update. Unique staging names avoid collisions.
If a process dies while holding the directory lock, subsequent writes fail
closed until an operator verifies no writer remains and removes that lock.
First-time encryption keys are published atomically. One key snapshot encrypts
the entire write and the revision is recorded only if the current key still
matches it. An observer that sees a file from another process fails closed. This is still not an atomic check-and-
dispatch lock: until future integration serializes provider mutations with
native task/lease and dispatch and rechecks immediately inside that boundary,
ComputerTask admission and execution remain disabled. A revision alone is not
a grant, image consent, model support proof, or device binding. The existing
Product Session config fingerprint and old image-disabled grants are unchanged.
