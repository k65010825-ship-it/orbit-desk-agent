# Mobile PWA acceptance plan (#173)

Baseline: OpenDot `2467d08e575db56c4d25679dcb4a5a85c2a813db`; Rakazo reference `572755b4179c88f0303a3026023331b1c3ed5f87`. The mobile reference is React Native; browser emulation does not establish native behavior. This is a test design, not a record of passing results.

## C1: navigation and list

Use isolated HTTP/SQLite fixture with two accounts, distinct Dots, groups, and authorized child threads. For each 320, 360, 390, 430 and 768 CSS-pixel viewport and light/dark theme: capture list and active conversation; verify no horizontal overflow and all navigation controls reachable. Scroll list, select direct/group and child, return using visible back and browser history; verify scroll position and selection, deep-link refresh, and no duplicate entries or model requests. Switch account and revoke group/child access while list is visible; inaccessible records must disappear or be rejected by the real API. At 768 verify the chosen layout fits the actual available width, including an open secondary panel.

## C2: composer, keyboard and drafts

Use real composer instances for direct/group/child. Simulate visualViewport resize and offset on focus, keyboard hide, orientation changes and dynamic browser chrome; compare composer and last message bounding boxes against the visible viewport, check 44px controls, safe-area and mention picker above composer. Exercise long Chinese IME composition with Enter during composition, multiline cap, long paste, attachment preview, and explicit send. Distinguish browser synthetic composition from system IME.

Type different drafts in two conversations, accounts and server origins; navigate, reload, simulate background/restore and account switch. Verify exact text restored only to the matching scope, no automatic send, and storage failure leaves a usable composer. Exercise failed or ambiguous send and retry against real isolated API, preserving the original request/message identity and confirming one delivered effect; reconnect and refresh must not replay. Test Stop and permission revocation while a run is active against the product runtime, not a mocked UI state.

## C3: secondary surfaces and Computer

Verify Settings, Memory, MCP, approval, members and available Computer surfaces through visible controls, focus trap, close/back, accessible labels and scrolling; pending/unsupported features must remain unavailable. Test observe/view/control as distinct server-authorized capabilities; viewing grants no control. With a versioned frame and viewport, validate touch coordinate mapping, revoke access and reconnect without replaying input. Capture screenshots only where actual capability is present; do not simulate successful device execution.

## Evidence and limits

For each slice record source SHA, commands, fixture versus real HTTP/runtime, viewport, theme, captures, failures and skipped cases. Compare OpenDot with actual same-state upstream captures when available. iPhone Safari and installed PWA, and Android Chrome and installed PWA remain **pending** without physical devices: system keyboard/IME, safe area, file picker, long press, background restoration, navigation and reconnect require manual verification. Real models and device control remain separately pending unless explicitly authorized and available.

## Shared layout integration needed from #172

Keep AppLayout the sole owner of route, auth and WebSocket lifecycle. Provide an opt-in mobile list slot with authorized rows and existing select/search/create actions; retain its mounted scroll container when showing a conversation, and expose a visible back action preserving router history and deep links. Keep one timeline and composer on an active conversation, hide global bottom navigation there, and use available-width breakpoints for optional split view. The slot must receive already authorized data, with stable conversation kind and ID, unknown unread represented as unknown, and no inferred capability or execution state. No separate list subscription or duplicate socket should be introduced.
