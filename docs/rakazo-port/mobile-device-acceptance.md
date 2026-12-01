# Mobile real-device and secondary-surface acceptance (#173 C3)

Status: **pending**. Browser emulation is useful for geometry and keyboard
regressions, but it does not establish native keyboard, OS safe-area, PWA or
device-control behavior. Do not mark a row passed without a physical device,
application build/commit, OS/browser version, viewport/orientation, observed
result and evidence captured without credentials or private content.

| Platform / mode       | System keyboard and IME | Safe areas and rotation | File selection and long press | Background, return and reconnect |
| --------------------- | ----------------------- | ----------------------- | ----------------------------- | -------------------------------- |
| iPhone Safari         | pending                 | pending                 | pending                       | pending                          |
| iPhone installed PWA  | pending                 | pending                 | pending                       | pending                          |
| Android Chrome        | pending                 | pending                 | pending                       | pending                          |
| Android installed PWA | pending                 | pending                 | pending                       | pending                          |

For each row:

1. At a narrow portrait width and in landscape, open a direct and a Group
   conversation. Verify a single timeline and Composer, visible Stop and
   approval controls, and no persistent navigation over the input. Enter long
   Chinese text with the system IME, confirm candidates and Enter without an
   unintended submission, paste long text, add an attachment, and verify send
   and the final message stay visible as the keyboard opens and closes.
2. Open an existing settings, Memory, MCP, member or approval secondary surface
   from an obvious button. Check long text can scroll; focused inputs, close,
   confirm and deny remain reachable above the keyboard and safe areas. Close
   by the visible control and system/back navigation; verify focus and
   conversation state return correctly. Test light and dark themes.
3. Select a file and an image using the OS picker; exercise long press and an
   equivalent visible menu. Background and restore the app, then leave and
   reopen it: the correct account/server/conversation draft remains and nothing
   is submitted automatically. Verify returning to the list retains position.
4. Disconnect while a send or approval result is uncertain, reconnect, and use
   the existing explicit retry. Record original request/call identity and
   server-side receipt/effect count. A reconnect must not replay a touch or
   submission. Test Stop and revocation against real authorized fixtures.
5. For Computer, first establish an actually supported and authorized target,
   versioned frame and view/control grants. Verify observe/view/control remain
   distinct, viewing does not acquire control, and touch coordinates map to the
   frame version. If these product surfaces or a device are unavailable, record
   **pending**; do not replace them with fixture actions or imply a grant.

The current C3 fixture exercises the existing context bottom sheet with long
content, focus restoration and a synthetic visualViewport keyboard at
320/360/390/430/768 CSS pixels in light and dark themes. It is presentation
evidence only: it does not exercise an actual Computer, provider, permission,
physical keyboard, PWA installation or OS file picker. Upstream Rakazo
same-state screenshots remain pending; no fidelity claim follows from it.
