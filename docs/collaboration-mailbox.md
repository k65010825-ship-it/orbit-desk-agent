# Private thread mailbox

`COLLABORATION_THREADS_V1=true` opts authorized Node Pi Durable private
sessions into parent–child collaboration. The flag is off by default. Cloud,
Coding, Group, Goal, Handoff and IM adapters are not enabled by this flag.
The host checks current owner, workspace, private origin, tree edge and epoch
at admission and again at native effect boundaries.

`send_message`, `followup_task`, `list_agents` and `wait_agent` derive
the sender, native input, generation and ToolTask from the active Pi call.
A tool receipt reports durable admission; it is not proof of delivery or
consumption. Peer text is untrusted data, carries its source in native entry
metadata and grants no permissions. A child has its own Product Session, Pi
root and private workspace. It does not inherit private memory, MCP or devices.

Messages are processed in durable sequence. Passive native writes can enter an
idle conversation without starting a model, or wait for a busy conversation's
safe boundary. A followup starts or queues a turn in the same child Session.
The child must hold a tree live seat; its completion is bound to the exact
Product Input, and an older completion cannot release a newer turn's seat.
A completed child reacquires capacity before another turn. Capacity exhaustion
remains pending and is retried after a seat is released.

Each child turn reserves room for its FINAL. The host admits one FINAL per
committed input, with its native answer entry and full-result digest; text over
4 KiB is a deterministic UTF-8 excerpt. `wait_agent` registers a bounded,
one-final subscription and returns without occupying a ToolTask while children
work. A placed FINAL wakes the subscribed parent at most once using a stable
native request ID. Without a subscription, an idle parent's FINAL is passive.

The host freezes a delivery intent before crossing into Pi. Native acceptance,
entry placement, generation context evidence and completion are distinct.
An ACK alone is not consumption. On restart the original request ID is
reconciled against Pi; an expired request absent from Pi is not submitted for
the first time. Earlier legacy frozen batches whose members expire are retained
with explicit expired/cancelled states and deadline events; their remaining
content is not silently reissued. A later explicit request can retry the work.

Payloads are limited to 4 KiB, with tree and participant mailbox byte limits,
rate limits, deadlines, bounded wake count, model and tool budgets, and a tree
wall deadline. Existing message rows count toward byte limits. Capacity and
ACL are checked again before model/tool effects. Stop freezes the tree epoch
before attempting native cancellation; child Stop does not stop its parent.
Uncertain effects remain evidence, not an assertion that an external effect
was rolled back. The stop-only path remains available if the feature is later
disabled.

These contracts do not by themselves prove deployment or physical-device
behavior. Node synthetic fixtures and fault-injection results must be reported
separately from any real-provider or browser acceptance.
