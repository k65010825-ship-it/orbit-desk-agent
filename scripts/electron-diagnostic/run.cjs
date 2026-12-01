const { createRequire } = require('node:module');
const os = require('node:os');
const {
  createIdentity,
  createRun,
  cleanupRun,
  dockerArgs,
  dockerSync,
} = require('./supervision.cjs');
const runtime = process.env.OPENDOT_ELECTRON_RUNTIME;
if (!runtime || !require('node:path').isAbsolute(runtime))
  throw Error('Set absolute OPENDOT_ELECTRON_RUNTIME');
const runtimeRequire = createRequire(
  require('node:path').join(runtime, 'package.json'),
);
const { _electron: electron } = runtimeRequire('playwright');
if (
  runtimeRequire('electron/package.json').version !== '39.8.10' ||
  runtimeRequire('playwright/package.json').version !== '1.62.1'
)
  throw Error(
    'Install Electron 39.8.10 and Playwright 1.62.1 in the isolated runtime',
  );
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { strict: assert } = require('node:assert');
const context = process.env.OPENDOT_ELECTRON_DOCKER_CONTEXT,
  container = process.env.OPENDOT_ELECTRON_CONTAINER,
  repo = process.env.OPENDOT_ELECTRON_REPO,
  output = process.env.OPENDOT_ELECTRON_OUTPUT;
if (
  !context ||
  !container ||
  !repo ||
  !output ||
  !path.isAbsolute(repo) ||
  !path.isAbsolute(output)
)
  throw Error(
    'Set explicit Docker context, container, absolute container repo and absolute output',
  );
const dockerTimeoutMs = Number(
  process.env.OPENDOT_ELECTRON_DOCKER_TIMEOUT_MS ?? 10000,
);
if (
  !Number.isInteger(dockerTimeoutMs) ||
  dockerTimeoutMs < 100 ||
  dockerTimeoutMs > 30000
)
  throw Error('Docker timeout must be between 100 and 30000 ms');
const startupTimeoutMs = Number(
  process.env.OPENDOT_ELECTRON_READINESS_TIMEOUT_MS ?? 120000,
);
if (
  !Number.isInteger(startupTimeoutMs) ||
  startupTimeoutMs < 100 ||
  startupTimeoutMs > 120000
)
  throw Error('Readiness timeout must be between 100 and 120000 ms');
const distSource =
  process.env.OPENDOT_ELECTRON_DIST_SOURCE ??
  path.posix.join(repo, 'electron/dist');
if (!path.posix.isAbsolute(distSource))
  throw Error('Container dist source must be absolute');
let run = createIdentity();
// The identity is printed before any filesystem or Docker resource action and
// is persisted before the first Docker call, even if the host is later killed.
console.error(
  `Fixture cleanup identity: context=${context} container=${container} run=${run.id}`,
);
fs.mkdirSync(output, { recursive: true });
const identityFd = fs.openSync(
  path.join(output, `run-${run.id}.json`),
  'wx',
  0o600,
);
try {
  fs.writeFileSync(
    identityFd,
    JSON.stringify({ context, container, id: run.id, root: run.root }),
  );
  fs.fsyncSync(identityFd);
} finally {
  fs.closeSync(identityFd);
}
const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'opendot-electron-diagnostic-'),
);
fs.mkdirSync(path.join(root, 'app/dist'), { recursive: true });
fs.mkdirSync(path.join(root, 'user-data-on'), { recursive: true });
let cfg, targetPort, fixture;
const sandboxDisabled = process.env.OPENDOT_ELECTRON_NO_SANDBOX === '1';
const children = new Set();
const tunnel = net.createServer((socket) => {
  const code = `const s=require('net').connect(${targetPort},'127.0.0.1');process.stdin.pipe(s);s.pipe(process.stdout);s.on('error',()=>process.exit(1));process.stdin.on('end',()=>{s.destroy();process.exit(0)});`;
  const child = spawn(
    'docker',
    dockerArgs(
      context,
      'exec',
      '-i',
      '-e',
      `TMPDIR=${run.root}`,
      container,
      'node',
      '-e',
      code,
    ),
    {
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  children.add(child);
  child.on('exit', () => {
    children.delete(child);
    socket.destroy();
  });
  socket.on('error', () => child.kill());
  socket.on('close', () => child.kill());
  socket.pipe(child.stdin);
  child.stdout.pipe(socket);
});
(async () => {
  let app;
  const results = {
    scope:
      'macOS Electron BrowserWindow; local HTTP/SQLite and Node Durable; synthetic provider',
    sandboxDisabled,
    checks: [],
    errors: [],
    unexpectedHttp: [],
    screenshots: [],
  };
  try {
    for (const name of ['main.cjs', 'preload.cjs'])
      dockerSync(
        context,
        [
          'cp',
          `${container}:${distSource}/${name}`,
          path.join(root, 'app/dist', name),
        ],
        { timeout: dockerTimeoutMs },
      );
    fs.writeFileSync(
      path.join(root, 'app/dist/bootstrap.cjs'),
      "const {app}=require('electron');const path=require('node:path');const d=process.env.OPENDOT_E2E_USER_DATA;if(!d)throw Error('isolated appData required');app.setPath('appData',d);app.setPath('userData',path.join(d,'Miniclaw'));require('./main.cjs');\n",
    );
    await new Promise((resolve, reject) => {
      const started = createRun({
        context,
        container,
        repo,
        identity: run,
        dockerTimeoutMs,
      });
      fixture = started.child;
      fixture.stderr.resume();
      let log = '';
      const timer = setTimeout(
        () => reject(Error('fixture readiness timeout')),
        startupTimeoutMs,
      );
      fixture.stdout.on('data', (d) => {
        log += d;
        if (log.includes('ISOLATED_FIXTURE_READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      fixture.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      fixture.on('exit', (code) => {
        clearTimeout(timer);
        if (!log.includes('ISOLATED_FIXTURE_READY'))
          reject(Error(`fixture exited ${code}`));
      });
    });
    cfg = JSON.parse(
      dockerSync(context, ['exec', container, 'cat', run.receipt], {
        encoding: 'utf8',
        timeout: dockerTimeoutMs,
      }),
    );
    targetPort = Number(new URL(cfg.origin).port);
    await new Promise((resolve, reject) => {
      tunnel.once('error', reject);
      tunnel.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${tunnel.address().port}`;
    app = await electron.launch({
      executablePath: runtimeRequire('electron'),
      args: [
        path.join(root, 'app/dist/bootstrap.cjs'),
        `--server-url=${origin}`,
        `--user-data-dir=${path.join(root, 'user-data-on')}`,
        ...(sandboxDisabled ? ['--disable-gpu', '--no-sandbox'] : []),
      ],
      env: {
        ...process.env,
        OPENDOT_E2E_USER_DATA: path.join(root, 'user-data-on'),
      },
      timeout: 30000,
    });
    app
      .process()
      .stderr?.on('data', (chunk) =>
        fs.appendFileSync(path.join(output, 'electron-stderr.log'), chunk),
      );
    const userData = await app.evaluate(({ app }) => app.getPath('userData'));
    assert.equal(userData, path.join(root, 'user-data-on', 'Miniclaw'));
    results.checks.push('isolated Electron userData confirmed');
    const page = await app.firstWindow({ timeout: 30000 });
    page.on('pageerror', (e) =>
      results.errors.push({ text: e.message, location: '' }),
    );
    page.on('console', (msg) => {
      if (msg.type() === 'error')
        results.errors.push({
          text: msg.text().slice(0, 300),
          location: (() => {
            try {
              return new URL(msg.location().url).pathname.replaceAll(
                cfg.sessionId,
                ':session',
              );
            } catch {
              return '';
            }
          })(),
        });
    });
    page.on('response', (r) => {
      const url = new URL(r.url());
      if (
        url.origin === origin &&
        url.pathname.startsWith('/api/') &&
        r.status() >= 400 &&
        !(url.pathname === '/api/auth/me' && r.status() === 401)
      )
        results.unexpectedHttp.push(
          `${r.status()} ${url.pathname.replaceAll(cfg.sessionId, ':session')}`,
        );
    });
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (
        u.origin === origin ||
        u.protocol === 'data:' ||
        u.protocol === 'blob:'
      )
        await route.continue();
      else await route.abort();
    });
    await page.goto(`${origin}/login`);
    const desktop = await page.evaluate(async () => ({
      bridge: typeof window.miniclawDesktop,
      config: await window.miniclawDesktop.getConfig(),
      node: typeof window.require,
    }));
    assert.equal(desktop.bridge, 'object');
    assert.equal(desktop.config.serverUrl, origin);
    assert.equal(desktop.config.rendererUrl, origin);
    assert.equal(desktop.node, 'undefined');
    results.checks.push(
      'real preload bridge maps to isolated local server; node integration absent',
    );
    await page.getByPlaceholder('请输入用户名').fill(cfg.credentials.username);
    await page.getByPlaceholder('请输入密码').fill(cfg.credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByPlaceholder('输入消息...').waitFor({ timeout: 30000 });
    results.checks.push('synthetic account login reached desktop conversation');
    await page.goto(
      `${origin}/chat/${cfg.folder}?agent=${encodeURIComponent(cfg.sessionId)}`,
    );
    const input = page.getByPlaceholder('输入消息...');
    await input.waitFor({ timeout: 30000 });
    await input.fill('Electron local synthetic recovery request');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByText('Miniclaw · 正在恢复').waitFor({ timeout: 60000 });
    results.checks.push('controlled local provider failure displayed recovery');
    await page.reload();
    await page.getByText('Miniclaw · 正在恢复').waitFor({ timeout: 30000 });
    dockerSync(context, ['exec', container, 'touch', run.recovery], {
      timeout: dockerTimeoutMs,
    });
    await page
      .getByText('Electron synthetic recovery complete')
      .waitFor({ timeout: 90000 });
    await page.reload();
    await page
      .getByText('Electron synthetic recovery complete')
      .waitFor({ timeout: 30000 });
    results.checks.push(
      'synthetic reply completed after provider recovery and survived reload',
    );
    await page.getByRole('button', { name: '消息菜单' }).last().click();
    await page.getByRole('button', { name: '消息详情' }).click();
    await page.getByRole('dialog', { name: '消息详情' }).waitFor();
    results.checks.push('message details opened in actual Electron renderer');
    await page.keyboard.press('Escape');
    for (const [width, height, theme] of [
      [1440, 900, 'light'],
      [1024, 768, 'dark'],
    ]) {
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setBounds({
            width: size.width,
            height: size.height,
          }),
        { width, height },
      );
      await page.evaluate(
        (t) => localStorage.setItem('miniclaw-theme', t),
        theme,
      );
      await page.reload();
      await page
        .getByText('Electron synthetic recovery complete')
        .waitFor({ timeout: 30000 });
      const dims = await page.evaluate(() => {
        const d = document
          .querySelector('[data-composer-dock]')
          .getBoundingClientRect();
        return {
          innerWidth,
          innerHeight,
          bottom: d.bottom,
          left: d.left,
          right: d.right,
        };
      });
      assert(
        dims.bottom <= dims.innerHeight + 1 &&
          dims.left >= 0 &&
          dims.right <= dims.innerWidth + 1,
        JSON.stringify(dims),
      );
      const file = path.join(output, `electron-${width}-${theme}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      results.screenshots.push(file);
      results.checks.push(
        `actual window ${width} ${theme}: composer within renderer viewport`,
      );
    }
    const unexpectedErrors = results.errors.filter(
      (e) => !(e.location.endsWith('/api/auth/me') && e.text.includes('401')),
    );
    assert.deepEqual(results.unexpectedHttp, []);
    assert.deepEqual(unexpectedErrors, []);
    fs.writeFileSync(
      path.join(output, 'result.json'),
      JSON.stringify(results, null, 2),
    );
    console.log(JSON.stringify(results));
  } catch (error) {
    results.failure = String((error && error.stack) || error);
    fs.writeFileSync(
      path.join(output, 'result.json'),
      JSON.stringify(results, null, 2),
    );
    console.log(JSON.stringify(results));
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    for (const child of children) child.kill();
    tunnel.close();
    if (run) {
      try {
        cleanupRun({ context, container, id: run.id, root: run.root });
      } catch (error) {
        results.cleanupError = `Fixture cleanup failed; retained ${run.root}: ${error.message}`;
        console.error(results.cleanupError);
        process.exitCode = 1;
      }
    }
    if (fixture && fixture.exitCode === null && fixture.signalCode === null) {
      const exited = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 5000);
        fixture.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited) {
        const clientError =
          'Docker exec client did not exit after scoped cleanup';
        results.cleanupError = results.cleanupError
          ? `${results.cleanupError}; ${clientError}`
          : clientError;
        console.error(clientError);
        process.exitCode = 1;
        fixture.stdout.destroy();
        fixture.stderr.destroy();
        fixture.kill();
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.writeFileSync(
      path.join(output, 'result.json'),
      JSON.stringify(results, null, 2),
    );
  }
})();
