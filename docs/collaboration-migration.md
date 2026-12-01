# Collaboration metadata migration

Collaboration tables are additive; no historical Product Session is adopted or
forked by migration. The database initializer backs up an older database before
upgrading and refuses to open a newer schema. Restore the pre-upgrade backup
after stopping the service to roll back; do not open a newer database with an
older binary.

The host initializes and binds the thread, spawn, budget, mailbox, receipt,
user-control and turn tables on the same SQLite connection, then unbinds them
on close. Immutable identities, owner and lineage checks, unique request IDs,
and foreign keys constrain host state. The host SQLite transaction cannot be
atomic with Pi storage: frozen intents, stable request IDs and reconciliation
bridge that boundary. A successful native ACK is not a consumption receipt.

Tree and child model/tool budgets are charged before dispatch; failures proven
not to have reached a provider may cancel an attempt charge. FINAL capacity is
reserved per child input. Stop fences an epoch before native cancellation and
retains uncertain effects for reconciliation. Neither schema creation nor a
read-only projection starts a model. The feature remains default-off and only
supports the explicitly authorized Node private runtime.

The D integration uses schema v116. The final integration migration must also
register independently developed E/F schemas and upgrade existing v116
databases with a backup; its version is owned by the integrator.

A development-only intermediate build could freeze a user followup together
with passive peer messages. Recovery of that unpublished mixed-batch snapshot
is unsupported. Current code waits for passive delivery and freezes only an
empty peer batch. The previously released v109 schema has no collaboration
user-followup table, so its upgrade cannot contain this snapshot.
