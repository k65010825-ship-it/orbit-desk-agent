# Mobile inbox presentation slice

OpenDot baseline: `2467d08e575db56c4d25679dcb4a5a85c2a813db`.
Rakazo reference: `572755b4179c88f0303a3026023331b1c3ed5f87`,
`apps/mobile/app/index.tsx`; the native implementation is not copied.
The new component consumes already-authorized rows using the #171
ConversationRow contract and delegates selection and creation to its caller.
It does not fetch, subscribe, infer permissions, or change routes.

This is a **presentation component only**, not a completed C1 product flow.
#172 must mount it in the navigation slot behind the new-shell flag, supply
current authorized direct/group rows and existing search/create/navigation
actions, keep the list mounted while showing a conversation, and clear or
replace rows on account change and revocation. The caller owns deep links,
history, loading, error and lifetime. The existing AppLayout remains the only
owner of the WebSocket and routing lifecycle. Child views are reached from
their parent, not displayed as persistent inbox rows. No desktop or legacy
shell is switched on by this slice.

`mobile-baseline/390-chat-light.png` and `390-chat-dark.png` capture the
unchanged ChatView harness at 390×844, emulated Chromium, OpenDot baseline
above. The harness uses synthetic store data and API responses, not a real
model, account, or iOS/Android keyboard. They are not upstream screenshots
or after images. Upstream matching state, full product integration and
physical iPhone Safari/PWA and Android Chrome/PWA remain pending.

Local component verification: from `web/`, `npx playwright test
tests/e2e/mobile-inbox.spec.ts --workers=1` exercises five widths and both
themes, list search, back with retained scroll, row updates, failure/retry,
unknown unread and child omission. Its row-removal simulation is not an ACL
test. Product-level permission, history, reconnect and model-call assertions
remain mandatory after the slot is connected; see `mobile-acceptance-plan.md`.

`390-inbox-fixture-light.png` and `390-inbox-fixture-dark.png` show the
standalone component harness after this slice. They do not show a wired product
route, and cannot establish upstream visual fidelity.
