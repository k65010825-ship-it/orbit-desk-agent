# Mobile attachment controls (#173)

Baseline main: `f06cc12`. In the existing ChatView fixture at 390×844,
the attachment menu's “添加图片” and “上传文件” targets measured 28 CSS px
high before this change and 44 px after. The menu toggle now reports its
expanded state; image/file clear and file removal targets also meet 44 px,
and the action row can wrap on narrow screens.

`before-light.png`, `before-dark.png`, `after-light.png` and
`after-dark.png` show the same synthetic ChatView fixture in Chromium
emulation. The before screenshots use the unmodified baseline MessageInput,
and the after screenshots use this change. No real account, model, native
file picker, physical device or external service is represented.

The standalone Playwright test stages a synthetic image and a synthetic file;
its file upload response is a fixture. It checks 320/360/390/430/768 px,
light/dark, touch-target geometry, menu state, removal, synthetic keyboard
viewport and zero automatic message submission. The additional
`mobile-attachment-http.spec.ts` is a real isolated HTTP/SQLite/workspace
test covering upload, removal, server-rejected oversized upload, visible
error feedback and a successful retry. The file and workspace are synthetic;
the application server and SQLite are real and isolated.
Physical Safari/Chrome and installed PWA file pickers and system keyboards
remain pending.
