# ComputerTask native-source proof

The existing Pi Durable native tool verifier can now verify the exact
`computer_task` tool name as well as its active ToolTask, conversation,
call ID, checkpoint arguments, generation and submission source. A real Pi
Durable fixture uses its in-process faux model to exercise this proof and rejects
changed arguments, a changed call ID, and a mismatched tool name.

`verifyNativeComputerTaskSource` is a host-only preflight that uses that proof,
re-resolves the existing Product input receipt, rejects a Child as a root, and
checks the private owner, runtime identity and collaboration epoch before and
after the asynchronous proof. It is not registered in the product yet. Its
native test exercises actual Pi Durable with a faux model, while policy, Child,
epoch and Product input lookups in that test are mocked; those mocks do not
establish actual ACL or HTTP integration.

This does not register a tool, create a task, admit a Session, validate a
Computer binding, grant image access or dispatch an effect. A later host caller
must invoke verification from the active native callback, bind the verified
source to the existing Product input receipt, reauthorize the private root and
Child edge, and repeat the necessary checks before each effect. Input from HTTP
or model arguments cannot assert its own native provenance. Existing capability
and recovery gates remain unchanged. No real model, device, Cloud or Computer
Task admission was exercised by this fixture.


A separate host-only `prepareOwnedComputerConversation` primitive creates a real
Pi conversation owned by the currently executing ToolTask. It atomically records
its native conversation ID and a digest of the server-supplied proposal, Product
Session, connection and explicit model/tool configuration in a task-scoped Pi
document. Exact retries find the same owned conversation; changed scope, owner,
model or tool configuration is rejected. The scope digest also includes a
server-derived version of the live registry snapshot, including complete
extension/tool definitions, schemas and process-scoped implementation identities.
A registry publication or definition change invalidates it; a fresh process
gets a new epoch and cannot recover the old scope merely from matching names.
Unsupported mutable or accessor definitions fail closed. An exported registry
check is required at every future effect boundary. Runtime identity does not
prove the semantics of mutable external state captured by a closure; the future
caller must separately bind and revalidate all such authority/configuration.
It checks the caller's live authority
before and after the native commit and requires an active abort signal. A real
Pi test with two synthetic providers confirms isolated context, idempotent
creation, recovery of the same owned conversation after adapter reopen within one process,
configuration fencing and cascading native abort. It also rejects same-name
schema/implementation/extension changes and a fresh module epoch. A fresh
module epoch is a controlled simulation, not a process-kill test. Recovery uses
a permissive fixture authorization callback; the registry epoch and real
connection revisions fail closed after a real process restart.

This primitive is not connected to Product admission or dispatch. The caller
must establish the original native source, current consent and revocation,
connection identity and session/device authority; propagate a failed recheck;
and revalidate at every future model or device effect. It creates neither an
execution lease nor an image or device grant, sends no input by itself, and
does not authorize a task-owned conversation to use a Product Session's device
transport. It does not establish provider image support or real-device effects.
