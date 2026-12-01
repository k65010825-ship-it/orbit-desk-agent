# Desktop B1: opt-in sidebar search

The `VITE_RAKAZO_SHELL=true` build adds a local sidebar search over the already-authorized Dot profiles, group list, and eight recent workspace rows. The full existing conversation picker remains reachable through “浏览全部 Dot 和对话”. Search is transient and clears when the account changes. It does not fetch, create a session, change permission or persist a preference. Unsetting the flag restores the existing shell after a rebuild.

The shared placement contract remains `ShellSlots<T>` (`navigation`, `conversation`, `composer`, nullable `context`); `SHELL_DESKTOP_MEDIA_QUERY` is 768px. AppLayout continues to own the existing socket and the route owns its composer. This slice does not create a second lifecycle or state source. The mobile implementation must consume the shared regions rather than mounting another AppLayout.

This is an incremental B1 slice, not a claim of Rakazo visual parity. Upstream authenticated screenshots and direct same-state comparison remain pending in the reference matrix. The separate message/composer, Child, Computer and Electron acceptance slices remain pending.

Tablet widths 768–1100px now use the same collapse/expand behavior as the shared desktop breakpoint, with accessible browse and create actions in the collapsed rail. The `tablet-shell.spec.ts` product fixture covers 768px and 1024px, both rail states, navigation and Composer bounds without model calls. The collapse correction also applies to the legacy shell.
