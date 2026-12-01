# OrbitDesk brand and repository compatibility

The canonical OrbitDesk repository is `k65010825-ship-it/OrbitDesk`, authored by
**Jocelyn**, with the static interactive showcase hosted at
<https://orbitdesk-amber.vercel.app/>. It builds upon upstream `helsome/OpenDot`
(`Miniclaw`) while preserving existing runtime, persistence, packaging, and
deployment identifiers so existing workspaces and local setups remain fully
compatible.

| Surface                        | Current behavior                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project / app                  | **OrbitDesk** (`Jocelyn`); user-customized site names remain supported                                                                                      |
| Dot names                      | Actual stored Profile name (e.g., `小轨`); personal/legacy names are preserved and default fallback is `OrbitDesk`                                          |
| Package metadata               | OrbitDesk descriptions, author (`Jocelyn`), and canonical `k65010825-ship-it/OrbitDesk` repository/homepage/bugs URLs                                       |
| npm package names/versions     | Unchanged (`miniclaw`, `miniclaw-web`, `miniclaw-desktop`, `miniclaw-agent-runner`, `@miniclaw/cloud-agent`, `@miniclaw/smart-home-mcp`)                   |
| Dependencies/scripts/lockfiles | Unchanged; metadata and presentation updates do not require lockfile resolution                                                                             |
| Desktop                        | `productName: OrbitDesk`, `appId: cc.miniclaw.desktop`, narrow IPC bridge, and existing `Miniclaw` user-data directory retained                             |
| Runtime / data                 | SQLite tables, migrations, cookies, storage keys, `MINICLAW_*` / `OPENDOT_*` env vars, `opendot_computer_*` / `opendot-home-*` and memory keys retained     |
| Cloudflare                     | Existing worker/binding/class/namespace/DO identities retained (`opendot-cloud-agent-staging` etc.); no deployment or resource rename                       |
| Docker                         | Existing `helsome/miniclaw-agent:latest` default image/tag references retained (override via `MINICLAW_CONTAINER_IMAGE` / `CONTAINER_IMAGE`)                |
| Diagnostic API                 | Legacy `Miniclaw版本` JSON key retained; UI presents it as `OrbitDesk版本`                                                                                  |
| Visual assets / CSS tokens     | Existing `assets/miniclaw-icon.svg`, generated PNG/ICO/ICNS exports, and `web/src/styles/product.css` tokens retained until Phase 2 visual rebrand          |

The About page (`web/src/components/settings/AboutSection.tsx`) and bug-report
flow (`src/routes/bug-report.ts` and `web/src/components/common/BugReportDialog.tsx`)
target `k65010825-ship-it/OrbitDesk`, credit **Jocelyn**, link the live showcase
<https://orbitdesk-amber.vercel.app/>, and acknowledge upstream inspirations
(`OpenDot`, `Happy`, `OpenClaw`, and `Pi Runtime`).

Historical desktop/mobile visual acceptance snapshots recorded during the prior
OpenDot baseline:

<p><img src="frontend-redesign/opendot-metadata/desktop-light-about.png" alt="Historical About baseline, desktop light" width="640" /></p>
<p><img src="frontend-redesign/opendot-metadata/desktop-dark-about.png" alt="Historical About baseline, desktop dark" width="640" /></p>
<p><img src="frontend-redesign/opendot-metadata/mobile-light-about.png" alt="Historical About baseline, mobile light" width="260" /> <img src="frontend-redesign/opendot-metadata/mobile-dark-about.png" alt="Historical About baseline, mobile dark" width="260" /></p>

Keep the preserved internal identifiers (`miniclaw`, `MINICLAW_*`, `OPENDOT_*`,
`opendot_*`) stable until a separately planned and migrated major release
explicitly renames runtime schemas, Docker registries, and local storage keys.
