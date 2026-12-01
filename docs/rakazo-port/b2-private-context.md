# B2 private context and Composer

In the opt-in desktop shell at widths of at least 1101px, opening the private-chat context panel reserves its existing 320px width within the conversation. This keeps the Composer and its send control outside the panel instead of allowing the panel to cover them. The panel retains its existing state, contents, close control and permissions. The legacy layout and the mobile Sheet remain unchanged. This slice addresses private-chat context only; other global secondary surfaces are not claimed as covered.

The HTTP/SQLite product fixture checks 1280×800, 1440×900 and 1920×1080: open/close, Composer bounds, send-control hit testing and zero automatic submissions/model calls. Existing conversation-shell tests cover both variants. Upstream matching-state screenshots, physical devices, actual models and Electron remain pending.

`b2-context-before/` captures OpenDot `aa1db735be1ccb302376bca127306264ad27ca53`; `b2-context-after/` captures this change. Both use the same synthetic fixture and viewports in light/dark Chromium, although fixture IDs and generated avatar colors vary. These are OpenDot screenshots, not an upstream visual comparison. `playwright.b2-context-before.config.ts` reproduces the baseline capture on that baseline build.
