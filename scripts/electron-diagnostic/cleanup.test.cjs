const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync, spawn } = require('node:child_process');
const { createRun, cleanupRun, dockerArgs } = require('./supervision.cjs');
const context = process.env.OPENDOT_ELECTRON_TEST_CONTEXT;
const container = process.env.OPENDOT_ELECTRON_TEST_CONTAINER;
const repo = process.env.OPENDOT_ELECTRON_TEST_REPO;
const enabled = Boolean(context && container && repo);
function docker(...args) {
  return execFileSync(
    'docker',
    dockerArgs(context, 'exec', container, ...args),
    {
      encoding: 'utf8',
      timeout: 15000,
      killSignal: 'SIGKILL',
    },
  );
}
function exists(file) {
  return (
    spawnSync(
      'docker',
      dockerArgs(context, 'exec', container, 'test', '-e', file),
      { timeout: 15000, killSignal: 'SIGKILL' },
    ).status === 0
  );
}
async function until(check, label) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error(`Timed out waiting for ${label}`);
}
function launch(options = {}) {
  const run = createRun({ context, container, repo, ...options });
  run.child.stdout.resume();
  run.child.stderr.resume();
  run.child.on('error', () => {});
  return run;
}
function clean(run) {
  cleanupRun({ context, container, id: run.id, root: run.root });
  assert.equal(exists(run.root), false, 'run data must be removed');
}

test(
  'startup publication and cleanup are serialized in both orders',
  { skip: !enabled, timeout: 180000 },
  async () => {
    for (const phase of ['before', 'locked']) {
      const run = launch({
        testStartupPause: phase,
        testHoldBeforeReceipt: true,
      });
      try {
        await until(
          () =>
            exists(
              `${run.root}/${phase === 'before' ? 'test-before-gate' : 'test-gate-locked'}`,
            ),
          `startup ${phase}`,
        );
        clean(run);
        await until(
          () => run.child.exitCode !== null || run.child.signalCode !== null,
          `launcher exit ${phase}`,
        );
        assert.equal(exists(run.root), false);
      } finally {
        if (exists(run.root)) clean(run);
      }
    }
  },
);

test(
  'real product fixtures: readiness timeout cleans only the owning run',
  { skip: !enabled, timeout: 180000 },
  async () => {
    const other = launch({ testHoldBeforeReceipt: true });
    const target = launch({
      testHoldBeforeReceipt: true,
      testIgnoreTerm: true,
    });
    try {
      await until(
        () => exists(`${other.root}/before-receipt`),
        'other fixture',
      );
      await until(
        () => exists(`${target.root}/before-receipt`),
        'target fixture',
      );
      assert.equal(exists(target.receipt), false);
      const [leader] = docker('cat', `${target.root}/leader`).trim().split(' ');
      // A stopped supervisor cannot handle TERM; cleanup must fence its group.
      docker('sh', '-c', 'kill -STOP "$1"', 'sh', leader);
      clean(target);
      assert.equal(
        exists(`${other.root}/before-receipt`),
        true,
        'unrelated run remains',
      );
      const remaining = docker(
        'python3',
        '-c',
        `import os,sys
p=int(sys.argv[1]); alive=[]
for n in os.listdir('/proc'):
 if not n.isdigit(): continue
 try:
  t=open('/proc/'+n+'/stat').read(); f=t[t.rfind(')')+2:].split()
  if int(f[2])==p and f[0]!='Z': alive.append(n)
 except (FileNotFoundError, ProcessLookupError): pass
print(len(alive))`,
        leader,
      ).trim();
      assert.equal(remaining, '0', 'fixture process group has exited');
    } finally {
      if (exists(target.root)) clean(target);
      if (exists(other.root)) clean(other);
    }
  },
);

test(
  'real product fixture: corrupt and missing credential receipt still clean process and data',
  { skip: !enabled, timeout: 180000 },
  async () => {
    for (const fault of ['corrupt', 'missing']) {
      const run = launch();
      try {
        await until(() => exists(run.receipt), 'fixture receipt');
        if (fault === 'corrupt') {
          docker('sh', '-c', 'printf "{" > "$1"', 'sh', run.receipt);
          assert.throws(
            () => JSON.parse(docker('cat', run.receipt)),
            SyntaxError,
          );
        } else {
          docker('rm', '--', run.receipt);
          assert.throws(() => docker('cat', run.receipt));
        }
      } finally {
        clean(run);
      }
    }
  },
);

test(
  'identity mismatch fails closed and preserves the live fixture for verified cleanup',
  { skip: !enabled, timeout: 180000 },
  async () => {
    const run = launch({ testHoldBeforeReceipt: true });
    let original;
    try {
      await until(() => exists(`${run.root}/before-receipt`), 'held fixture');
      original = docker('cat', `${run.root}/leader`);
      const [pid] = original.trim().split(' ');
      docker(
        'sh',
        '-c',
        'printf "%s 0\\n" "$2" > "$1"',
        'sh',
        `${run.root}/leader`,
        pid,
      );
      assert.throws(() =>
        cleanupRun({ context, container, id: run.id, root: run.root }),
      );
      assert.equal(exists(`${run.root}/before-receipt`), true);
      docker(
        'sh',
        '-c',
        'printf "%s" "$2" > "$1"',
        'sh',
        `${run.root}/leader`,
        original,
      );
      original = undefined;
    } finally {
      if (original)
        docker(
          'sh',
          '-c',
          'printf "%s" "$2" > "$1"',
          'sh',
          `${run.root}/leader`,
          original,
        );
      if (exists(run.root)) clean(run);
    }
  },
);

test(
  'host harness finally cleans the real fixture when receipt read or readiness fails',
  { skip: !enabled, timeout: 180000 },
  async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'opendot-electron-cleanup-test-'),
    );
    const realDocker = execFileSync('which', ['docker'], {
      encoding: 'utf8',
    }).trim();
    try {
      const runtime = path.join(tmp, 'runtime');
      fs.mkdirSync(path.join(runtime, 'node_modules/playwright'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(runtime, 'node_modules/electron'), {
        recursive: true,
      });
      fs.writeFileSync(path.join(runtime, 'package.json'), '{}');
      fs.writeFileSync(
        path.join(runtime, 'node_modules/playwright/package.json'),
        '{"version":"1.62.1","main":"index.js"}',
      );
      fs.writeFileSync(
        path.join(runtime, 'node_modules/playwright/index.js'),
        'module.exports={_electron:{launch(){throw Error("unexpected Electron launch")}}};',
      );
      fs.writeFileSync(
        path.join(runtime, 'node_modules/electron/package.json'),
        '{"version":"39.8.10"}',
      );
      const fixtureDist = docker(
        'mktemp',
        '-d',
        '/tmp/opendot-electron-test-dist-XXXXXXXX',
      ).trim();
      assert.match(
        fixtureDist,
        /^\/tmp\/opendot-electron-test-dist-[A-Za-z0-9]+$/,
      );
      // Test-only bundles live outside the checkout; product build outputs are never changed.
      docker(
        'sh',
        '-c',
        ': > "$1/main.cjs"; : > "$1/preload.cjs"',
        'sh',
        fixtureDist,
      );
      const before = docker(
        'node',
        '-e',
        `const fs=require('fs'),p=require('path'),c=require('crypto'); console.log(JSON.stringify(['main.cjs','preload.cjs'].map(n=>{const f=p.join(process.argv[1],n);return fs.existsSync(f)?c.createHash('sha256').update(fs.readFileSync(f)).digest('hex'):null})))`,
        `${repo}/electron/dist`,
      );
      try {
        const shim = path.join(tmp, 'docker');
        fs.writeFileSync(
          shim,
          `#!${process.execPath}\nconst {spawnSync}=require('node:child_process');let a=process.argv.slice(2);const mode=process.env.OPENDOT_TEST_DOCKER_FAULT;const shouldHang=(mode==='hang-cp'&&a.includes('cp'))||(mode==='hang-mkdir'&&a.includes('mkdir'))||(mode==='hang-cat'&&a.includes('cat'))||(mode==='hang-touch'&&a.includes('touch'));if(shouldHang)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);if(mode==='host-kill-cp'&&a.includes('cp')){require('node:fs').writeFileSync(process.env.OPENDOT_TEST_SHIM_MARKER,String(process.pid));Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000)}if(mode==='cleanup-failure'&&a.includes('python3')&&a.includes('-c'))process.exit(13);if(mode==='timeout')a=a.map(x=>x==='OPENDOT_ELECTRON_TEST_HOLD_BEFORE_RECEIPT=0'?'OPENDOT_ELECTRON_TEST_HOLD_BEFORE_RECEIPT=1':x);if(a.includes('cat')&&a.at(-1)?.match(/^\\/tmp\\/opendot-electron-[0-9a-f-]+\\/receipt\\.json$/)){if(mode==='corrupt'){process.stdout.write('{');process.exit(0)}if(mode==='missing')process.exit(7)}const r=spawnSync(${JSON.stringify(realDocker)},a,{stdio:'inherit'});process.exit(r.status??1);\n`,
          { mode: 0o755 },
        );
        for (const fault of [
          'corrupt',
          'missing',
          'timeout',
          'cleanup-failure',
          'hang-cp',
          'hang-mkdir',
          'hang-cat',
        ]) {
          const output = path.join(tmp, `output-${fault}`);
          const result = spawnSync(
            process.execPath,
            [path.join(__dirname, 'run.cjs')],
            {
              encoding: 'utf8',
              timeout: 100000,
              env: {
                ...process.env,
                PATH: `${tmp}:${process.env.PATH}`,
                OPENDOT_TEST_DOCKER_FAULT: fault,
                OPENDOT_ELECTRON_RUNTIME: runtime,
                OPENDOT_ELECTRON_DOCKER_CONTEXT: context,
                OPENDOT_ELECTRON_CONTAINER: container,
                OPENDOT_ELECTRON_REPO: repo,
                OPENDOT_ELECTRON_OUTPUT: output,
                OPENDOT_ELECTRON_DIST_SOURCE: fixtureDist,
                OPENDOT_ELECTRON_READINESS_TIMEOUT_MS: '10000',
                OPENDOT_ELECTRON_DOCKER_TIMEOUT_MS: fault.startsWith('hang-')
                  ? '1500'
                  : '10000',
              },
            },
          );
          assert.equal(result.status, 1, `expected failure for ${fault}`);
          const match = result.stderr.match(
            /Fixture cleanup identity: context=\S+ container=\S+ run=([0-9a-f-]{36})/,
          );
          assert.ok(match, `missing run identity for ${fault}`);
          const runRoot = `/tmp/opendot-electron-${match[1]}`;
          const identityPath = path.join(output, `run-${match[1]}.json`);
          const identity = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
          assert.equal(identity.id, match[1]);
          assert.equal(identity.root, runRoot);
          assert.equal(fs.statSync(identityPath).mode & 0o777, 0o600);
          try {
            const outcome = JSON.parse(
              fs.readFileSync(path.join(output, 'result.json'), 'utf8'),
            );
            assert.ok(outcome.failure, `failure result missing for ${fault}`);
            if (fault === 'cleanup-failure') {
              assert.match(outcome.cleanupError, /Fixture cleanup failed/);
              assert.equal(
                exists(runRoot),
                true,
                'failed cleanup retains the run',
              );
            } else {
              assert.equal(
                exists(runRoot),
                false,
                `${fault} left fixture data`,
              );
            }
          } finally {
            if (exists(runRoot))
              cleanupRun({ context, container, id: match[1], root: runRoot });
          }
        }
        // The common wrapper bounds touch as well as cp, mkdir and cat.
        const started = Date.now();
        const touch = spawnSync(
          process.execPath,
          [
            '-e',
            `try { require(${JSON.stringify(path.join(__dirname, 'supervision.cjs'))}).dockerSync(${JSON.stringify(context)}, ['exec', ${JSON.stringify(container)}, 'touch', '/tmp/never-created'], {timeout: 1000}) } catch (e) { if (e.code === 'ETIMEDOUT') process.exit(12); throw e }`,
          ],
          {
            encoding: 'utf8',
            timeout: 10000,
            killSignal: 'SIGKILL',
            env: {
              ...process.env,
              PATH: `${tmp}:${process.env.PATH}`,
              OPENDOT_TEST_DOCKER_FAULT: 'hang-touch',
            },
          },
        );
        assert.equal(touch.status, 12);
        assert.ok(Date.now() - started < 8000, 'touch timeout is bounded');

        // Kill the host while a Docker call is stalled; identity predates the call.
        const killOutput = path.join(tmp, 'output-host-killed');
        const marker = path.join(tmp, 'shim-pid');
        const killed = spawn(
          process.execPath,
          [path.join(__dirname, 'run.cjs')],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              PATH: `${tmp}:${process.env.PATH}`,
              OPENDOT_TEST_DOCKER_FAULT: 'host-kill-cp',
              OPENDOT_TEST_SHIM_MARKER: marker,
              OPENDOT_ELECTRON_RUNTIME: runtime,
              OPENDOT_ELECTRON_DOCKER_CONTEXT: context,
              OPENDOT_ELECTRON_CONTAINER: container,
              OPENDOT_ELECTRON_REPO: repo,
              OPENDOT_ELECTRON_OUTPUT: killOutput,
              OPENDOT_ELECTRON_DIST_SOURCE: fixtureDist,
            },
          },
        );
        let killedStderr = '';
        killed.stderr.on('data', (chunk) => {
          killedStderr += chunk;
        });
        killed.stdout.resume();
        const killedExit = new Promise((resolve) =>
          killed.once('exit', resolve),
        );
        let shimPid;
        try {
          await until(() => fs.existsSync(marker), 'stalled Docker cp');
          shimPid = Number(fs.readFileSync(marker, 'utf8'));
          const match = killedStderr.match(
            /Fixture cleanup identity: context=\S+ container=\S+ run=([0-9a-f-]{36})/,
          );
          assert.ok(match, 'identity must print before Docker cp');
          const identityFile = path.join(killOutput, `run-${match[1]}.json`);
          assert.equal(
            JSON.parse(fs.readFileSync(identityFile, 'utf8')).id,
            match[1],
          );
          killed.kill('SIGKILL');
          await killedExit;
          assert.equal(fs.existsSync(identityFile), true);
        } finally {
          if (killed.exitCode === null && killed.signalCode === null)
            killed.kill('SIGKILL');
          if (shimPid) {
            try {
              process.kill(shimPid, 'SIGKILL');
            } catch {}
          }
        }

        const after = docker(
          'node',
          '-e',
          `const fs=require('fs'),p=require('path'),c=require('crypto'); console.log(JSON.stringify(['main.cjs','preload.cjs'].map(n=>{const f=p.join(process.argv[1],n);return fs.existsSync(f)?c.createHash('sha256').update(fs.readFileSync(f)).digest('hex'):null})))`,
          `${repo}/electron/dist`,
        );
        assert.equal(
          after,
          before,
          'checkout Electron bundles must be unchanged',
        );
      } finally {
        docker('rm', '-rf', '--', fixtureDist);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
