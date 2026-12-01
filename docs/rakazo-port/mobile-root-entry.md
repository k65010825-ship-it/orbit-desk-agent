# Mobile root entry

For an authenticated opt-in build at widths below the shared 768px breakpoint, visiting `/` now resolves to `/inbox`. Desktop and legacy builds keep their existing default destination. This decision is made only on the root route: resizing an already open inbox does not navigate, and direct Group/chat links keep their existing behavior. No task or message is created by entry.

The HTTP/SQLite product fixture checks 390px, 768px and 1024px, viewport changes, Group deep links and zero automatic submissions or model requests in both shell variants. This slice depends on #193. The PWA manifest uses `./` as its start URL, resolving to the root route within the deployment scope. In the opt-in mobile shell, login returns to an existing protected deep link when present and otherwise opens the inbox. The explicit `/chat` route and opt-in route-restore behavior remain separate. Physical devices, actual models and upstream same-state comparison remain pending.
