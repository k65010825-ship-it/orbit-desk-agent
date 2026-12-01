# B2 approval context and Composer

The opt-in desktop shell reserves the existing 320px global context panel width beside the shell body. The Group Composer and send control stay reachable while a real pending approval is displayed. This changes placement only: approval identity, permission, decision and runtime state remain owned by the existing backend. Mobile Sheet and legacy layout are unchanged. This slice builds on #207's private context fix.

The product test uses actual HTTP/SQLite and Node Durable Handoff with a local synthetic model. At 1280×800, 1440×900 and 1920×1080, light/dark Chromium, it checks the pending approval and its button remain visible, Composer bounds and send-control hit testing, and no new submissions or model requests after opening. It does not approve or reject. The private context geometry regression also passes.

`b2-approval-context-before/` captures the #207 source `d9efff26f23a5d6d7dcc98b4596d76a43eaf86bb`; `b2-approval-context-after/` captures this change. Both use isolated equivalent synthetic fixtures; IDs and generated avatar colors may differ. These are OpenDot screenshots, not authenticated upstream comparisons. Physical devices, real model/Cloud, approval-decision execution and complete B2/B3 acceptance remain pending.
