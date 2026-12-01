# Scoped composer drafts (#173 C2)

Direct main, Agent, Group and Child drafts are scoped by server identity,
authenticated account, conversation kind and stable conversation identity.
Text is saved exactly as typed. Attachments are not persisted. Group drafts
retain only mention IDs explicitly selected in the existing picker; ordinary
@ text never creates mention metadata. Existing server membership and
permission checks remain authoritative.

For a normal production Web origin, server identity is its origin and app base.
For the Vite development server it includes the sanitized actual API proxy target
and normalized app base; credentials, query and fragment are excluded. Electron persistence is
**unavailable** for now: renderer and server URLs can differ and the effective
proxy mapping is not authoritative in the renderer. When identity is
unavailable the editor remains usable, warns that the draft is not persisted,
and never reads another server's draft.

Before dispatching a persisted draft, the UI attempts to save a pending marker.
When storage is unavailable the operation may still be sent; a visible warning
explains that an old draft may reappear. Because no marker can be guaranteed
when storage rejects all writes, every restored local draft is identified to the
user for checking before another send. A failure retains the draft and uses the
existing request-ID mechanism for an explicit retry. A confirmed success clears
the matching in-memory snapshot even if storage cleanup fails, without clearing
newer edits. If cleanup fails, any available marker and a
visible warning survive reload; the user can check the result and explicitly
retry or clear the saved draft. Recovered or another tab's unresolved marker
requires explicit review before retry. No operation is automatically replayed.
Unrelated Group settings retries never touch the message draft journal. This
presentation journal does not prove server idempotency or replace the
authoritative receipt.

The existing single visualViewport/keyboard observer and dock are retained.
Standalone Chromium component tests exercise viewport geometry, Chinese
composition events, reload, account/conversation switches, storage failure,
cleanup failure, pending recovery and delayed success. Synthetic events do not
establish native iOS/Android keyboard behavior.

Real HTTP/SQLite retry with an ambiguous response, actual
account-switch/revocation integration, keyboard/safe-area behavior on physical
devices and full product-shell integration remain pending. Stored draft text
and pending markers are local browser storage, not an encrypted vault.
