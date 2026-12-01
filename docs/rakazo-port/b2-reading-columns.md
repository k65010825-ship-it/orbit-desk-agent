# B2 reading columns

The opt-in shell aligns the default private reading column and desktop Group reading column with the existing 800px Composer maximum. Compact display mode keeps its existing full-width behavior. No messages, attachments, identity, state, approvals or submission handlers change. The legacy shell keeps its previous width rules.

`b2-reading-before/` was captured from OpenDot `49989be4062ab8decc5decbee629c6dde07f88f3`; `b2-reading-after/` was captured with this change. Both use the same disposable HTTP/SQLite fixture, one synthetic Group message, empty private chat, 1280×800 / 1440×900 / 1920×1080 and light/dark Chromium. Fixture IDs and generated avatar colors differ between runs. These are OpenDot screenshots, not authenticated Rakazo pages or proof of upstream pixel parity. See `b2-component-map.md` for source declarations and outstanding upstream captures.

`playwright.b2-before.config.ts` captures baseline screenshots on the baseline build. `playwright.b2-geometry.config.ts` checks both desktop columns against Composer bounds, Group message containment, reachable details, viewport containment and zero automatic API submissions/model requests. Theme and viewport screenshots are retained in the after directory. Real model, physical device, Electron and full B2 acceptance remain pending.
