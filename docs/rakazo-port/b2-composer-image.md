# B2 Composer image control

Pending images have a visible remove action with a 44×44 hit target and an accessible name that identifies the image. The action is keyboard operable and does not send a message. It applies to both shell variants and leaves attachment staging and chat state ownership unchanged.

The product regression uses a disposable HTTP/SQLite server, local synthetic image and fixture inference. It covers desktop keyboard and mobile Chromium touch emulation, both shell variants, and verifies no automatic API submission or model request. Physical devices and upstream matched-state screenshots remain pending. This is an incremental B2 accessibility fix; message, Composer and detail visual acceptance remains open.
