// Every Docker operation is scoped to an explicit daemon and one random run.
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const cleanupProgram = String.raw`
import os, signal, sys, time, shutil, uuid
root, run = sys.argv[1:]
try:
    if str(uuid.UUID(run)) != run: raise ValueError()
except ValueError:
    raise SystemExit('invalid run identity')
if root != '/tmp/opendot-electron-' + run:
    raise SystemExit('invalid run directory')
# A single per-run gate serializes launcher publication/spawn with cleanup.
# A cleanup that wins first atomically moves the entire root away while holding
# the gate; a delayed launcher can then neither acquire it nor spawn.
if not os.path.exists(root):
    raise SystemExit(0)
gate = os.path.join(root, 'startup-gate')
deadline = time.monotonic() + 5
while True:
    try:
        os.mkdir(gate, 0o700)
        break
    except FileNotFoundError:
        raise SystemExit(0)
    except FileExistsError:
        if time.monotonic() >= deadline:
            raise SystemExit('startup gate busy; retained')
        time.sleep(.025)
leader = os.path.join(root, 'leader')
if not os.path.exists(leader):
    try:
        moved = root + '.removing'
        if os.path.lexists(moved):
            raise SystemExit('cleanup destination exists; retained')
        os.rename(root, moved)
        shutil.rmtree(moved)
    finally:
        if os.path.isdir(gate): os.rmdir(gate)
    raise SystemExit(0)
# The supervisor releases the gate only after publishing its identity and
# spawning the fixture. No later launcher may start while cleanup holds it.
try:
    with open(leader, encoding='ascii') as f:
        fields = f.read().split()
    if len(fields) != 2 or not all(x.isdigit() for x in fields):
        raise SystemExit('invalid leader receipt; retained')
    pid, start = map(int, fields)
    if pid <= 1:
        raise SystemExit('invalid leader pid; retained')
    def stat(p):
        try:
            value = open('/proc/%d/stat' % p, encoding='ascii').read()
            rest = value[value.rfind(')') + 2:].split()
            return rest[0], int(rest[2]), int(rest[19]) # state, pgrp, starttime
        except (FileNotFoundError, ProcessLookupError):
            return None
    def members():
        out = []
        for name in os.listdir('/proc'):
            if not name.isdigit(): continue
            s = stat(int(name))
            if s and s[1] == pid and s[0] != 'Z': out.append(int(name))
        return out
    s = stat(pid)
    if s and s[0] == 'Z': s = None
    def marker_matches():
        try:
            return ('opendot-electron-' + run).encode() in open('/proc/%d/cmdline' % pid, 'rb').read().split(b'\0')
        except FileNotFoundError:
            return False
    if s and (s[1] != pid or s[2] != start or not marker_matches()):
        raise SystemExit('leader identity changed; retained')
    if s:
        try:
            fd = os.pidfd_open(pid)
            # Recheck after opening: pidfd prevents signalling a reused pid.
            s = stat(pid)
            if not s or s[1] != pid or s[2] != start or not marker_matches():
                raise SystemExit('leader identity changed; retained')
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                current = stat(pid)
                if not current or current[0] == 'Z': break
                time.sleep(.05)
            s = stat(pid)
            if s and s[0] != 'Z':
                if s[1] != pid or s[2] != start or not marker_matches():
                    raise SystemExit('leader identity changed; retained')
                os.killpg(pid, signal.SIGKILL)
            os.close(fd)
        except ProcessLookupError:
            pass
        except (AttributeError, OSError) as e:
            raise SystemExit('cannot safely signal fixture: %s; retained' % e)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and members(): time.sleep(.05)
    if members():
        raise SystemExit('fixture group still alive; retained')
    shutil.rmtree(root)
finally:
    if os.path.isdir(gate): os.rmdir(gate)
`;

function dockerArgs(context, ...args) {
  return ['--context', context, ...args];
}
function dockerSync(context, args, options = {}) {
  const { timeout = 10000, ...rest } = options;
  return execFileSync('docker', dockerArgs(context, ...args), {
    ...rest,
    timeout,
    killSignal: 'SIGKILL',
  });
}
function createIdentity() {
  const id = randomUUID();
  const root = `/tmp/opendot-electron-${id}`;
  return {
    id,
    root,
    receipt: `${root}/receipt.json`,
    recovery: `${root}/recover`,
  };
}
function createRun({
  identity = createIdentity(),
  dockerTimeoutMs = 10000,
  testStartupPause = '',
  context,
  container,
  repo,
  testHoldBeforeReceipt = false,
  testIgnoreTerm = false,
}) {
  if (!context || !container || !repo || !require('node:path').isAbsolute(repo))
    throw Error(
      'Explicit Docker context, container and absolute repo required',
    );
  const { id, root, receipt, recovery } = identity;
  dockerSync(context, ['exec', container, 'mkdir', '-m', '700', root], {
    timeout: dockerTimeoutMs,
  });
  let child;
  try {
    child = spawn(
      'docker',
      dockerArgs(
        context,
        'exec',
        '-i',
        '-w',
        repo,
        '-e',
        `TMPDIR=${root}`,
        '-e',
        `OPENDOT_ELECTRON_RUN_DIR=${root}`,
        '-e',
        `OPENDOT_ELECTRON_RECEIPT=${receipt}`,
        '-e',
        `OPENDOT_ELECTRON_RECOVER=${recovery}`,
        '-e',
        `OPENDOT_ELECTRON_TEST_HOLD_BEFORE_RECEIPT=${testHoldBeforeReceipt ? '1' : '0'}`,
        '-e',
        `OPENDOT_ELECTRON_TEST_IGNORE_TERM=${testIgnoreTerm ? '1' : '0'}`,
        '-e',
        `OPENDOT_ELECTRON_TEST_STARTUP_PAUSE=${testStartupPause}`,
        container,
        'setsid',
        '-w',
        'node',
        'scripts/electron-diagnostic/supervision.cjs',
        '--container-supervisor',
        `opendot-electron-${id}`,
      ),
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    cleanupRun({ context, container, id, root });
    throw error;
  }
  return { id, root, receipt, recovery, child };
}
function cleanupRun({ context, container, id, root }) {
  dockerSync(
    context,
    ['exec', container, 'python3', '-c', cleanupProgram, root, id],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    },
  );
}
module.exports = {
  createIdentity,
  createRun,
  cleanupRun,
  dockerArgs,
  dockerSync,
};

if (process.argv[2] === '--cleanup') {
  const [, , , context, container, id] = process.argv;
  if (!context || !container || !id)
    throw Error('Expected context, container and run UUID');
  cleanupRun({ context, container, id, root: `/tmp/opendot-electron-${id}` });
}

// Executed only inside the disposable Linux container as a new process-group
// leader. It publishes its identity before creating any process or fixture data.
if (process.argv[2] === '--container-supervisor') {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.env.OPENDOT_ELECTRON_RUN_DIR;
  const marker = process.argv[3];
  if (!root || !marker || path.basename(root) !== marker)
    throw Error('invalid run');
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (Number(fields[2]) !== process.pid)
    throw Error('fixture group not isolated');
  const gate = path.join(root, 'startup-gate');
  // Install signal watchers before publishing a leader. The full handlers are
  // installed below before the event loop can dispatch any pending signal.
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => {});
  const pause = process.env.OPENDOT_ELECTRON_TEST_STARTUP_PAUSE;
  const delay = () =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  if (pause === 'before') {
    fs.writeFileSync(path.join(root, 'test-before-gate'), 'held');
    delay();
  }
  // Atomic mkdir is shared with cleanup. Failure means no fixture is started.
  fs.mkdirSync(gate, { mode: 0o700 });
  let child;
  try {
    if (pause === 'locked') {
      fs.writeFileSync(path.join(root, 'test-gate-locked'), 'held');
      delay();
    }
    fs.writeFileSync(
      path.join(root, 'leader.tmp'),
      `${process.pid} ${fields[19]}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(path.join(root, 'leader.tmp'), path.join(root, 'leader'));
    child = spawn(
      process.execPath,
      [
        'scripts/run-node-cli.mjs',
        'tsx',
        'scripts/electron-diagnostic/fixture.ts',
      ],
      { stdio: 'inherit' },
    );
  } finally {
    fs.rmdirSync(gate);
  }
  let ending = false;
  let timer;
  function groupMembers() {
    return fs
      .readdirSync('/proc')
      .filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid)
      .filter((n) => {
        try {
          const value = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
          const f = value.slice(value.lastIndexOf(')') + 2).split(' ');
          return f[0] !== 'Z' && Number(f[2]) === process.pid;
        } catch {
          return false;
        }
      });
  }
  function endGroup(code) {
    if (ending) return;
    ending = true;
    if (!groupMembers().length) process.exit(code);
    // Include the supervisor, whose handler ignores the second signal; children
    // cannot escape by outliving a failed receipt or readiness handshake.
    process.kill(-process.pid, 'SIGTERM');
    const poll = setInterval(() => {
      if (!groupMembers().length) {
        clearInterval(poll);
        clearTimeout(timer);
        process.exit(code);
      }
    }, 50);
    timer = setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 3000);
  }
  process.on('SIGTERM', () => {
    if (!ending) {
      child.kill('SIGTERM');
      timer ??= setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 8000);
    }
  });
  process.on('SIGINT', () => {
    if (!ending) {
      child.kill('SIGINT');
      timer ??= setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 8000);
    }
  });
  child.on('error', () => endGroup(1));
  child.on('exit', (code) => endGroup(code ?? 1));
}
