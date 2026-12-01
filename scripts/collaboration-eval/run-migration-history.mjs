// Build real historical schemas from committed source, seed isolated synthetic
// records, then upgrade with the current source. No production data is read.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const [expected, outputArg] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(expected || '') || !outputArg)
  throw Error(
    'usage: node run-migration-history.mjs EXPECTED_SHA EMPTY_OUTPUT_DIR',
  );
const repo = process.cwd(),
  output = resolve(outputArg);
const rel = relative(repo, output);
if (!rel || !(rel === '..' || rel.startsWith('../') || isAbsolute(rel)))
  throw Error('output must be outside checkout');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (
  git('rev-parse', 'HEAD') !== expected ||
  git('status', '--porcelain', '--untracked-files=normal')
)
  throw Error('source mismatch');
mkdirSync(output, { recursive: true, mode: 0o700 });
if (readdirSync(output).length) throw Error('output directory must be empty');
const histories = [
  ['main', '5429fcab471f1a898e4314091067da5eae7ec078', 109],
  ['a', '17d096661da42436d5285050ab0d499b47080e21', 110],
  ['b', 'b05a71c5a9111d112bbbd0024dce9aecc77fb69c', 111],
  ['d', '7e7bac5dda40f34fa698ef5cea5b2f293440e17c', 116],
];
const tsx = join(repo, 'node_modules/tsx/dist/cli.mjs');
const sha = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw Error('fixture command failed: ' + command);
  return result;
};
function snapshot(file, withIntent) {
  const db = new Database(file, { readonly: true });
  try {
    const one = (sql) => db.prepare(sql).get();
    return {
      version: one("SELECT value FROM router_state WHERE key='schema_version'")
        ?.value,
      owner: !!one(
        "SELECT 1 FROM users WHERE id='fixture-owner' AND username='fixture-owner'",
      ),
      session: !!one(
        "SELECT 1 FROM agents WHERE id='fixture-session' AND created_by='fixture-owner'",
      ),
      input: !!one(
        "SELECT 1 FROM product_session_inputs WHERE id='fixture-input' AND request_id='fixture-input-request'",
      ),
      intent: withIntent
        ? !!one(
            "SELECT 1 FROM collaboration_spawns WHERE id='fixture-intent' AND state='reserved'",
          )
        : null,
      bridge: !!one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_bridge_bindings'",
      ),
      cancelIntents: !!one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_goal_cancel_intents'",
      ),
      uiCursors: !!one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_read_cursors'",
      ),
      foreignKeyViolations: db.pragma('foreign_key_check').length,
    };
  } finally {
    db.close();
  }
}
const report = {
  sourceHead: expected,
  scope: 'isolated synthetic history; no production data',
  histories: [],
  passed: false,
};
try {
  for (const [name, sourceHead, version] of histories) {
    const root = join(output, name),
      source = join(root, 'source'),
      runtime = join(root, 'runtime');
    mkdirSync(source, { recursive: true });
    mkdirSync(runtime, { recursive: true });
    const archive = spawnSync('git', ['archive', sourceHead], {
      cwd: repo,
      maxBuffer: 100 * 1024 * 1024,
    });
    if (archive.status !== 0) throw Error('historical archive unavailable');
    const extract = spawnSync('tar', ['-xf', '-', '-C', source], {
      input: archive.stdout,
    });
    if (extract.status !== 0) throw Error('historical extraction failed');
    symlinkSync(
      join(repo, 'node_modules'),
      join(source, 'node_modules'),
      'dir',
    );
    const oldDbModule = join(source, 'src/db.ts'),
      currentDbModule = join(repo, 'src/db.ts');
    const init = (module) =>
      run(
        process.execPath,
        [
          tsx,
          '-e',
          `import(${JSON.stringify(module)}).then(x=>{x.initDatabase();x.closeDatabase()}).catch(()=>process.exit(1))`,
        ],
        {
          cwd: runtime,
          env: {
            ...process.env,
            MINICLAW_MIGRATION_BACKUP_DIR: join(
              runtime,
              'data/db/migration-backups',
            ),
          },
        },
      );
    init(oldDbModule);
    const dbFile = join(runtime, 'data/db/messages.db');
    run(process.execPath, [
      join(repo, 'scripts/collaboration-eval/seed-history.cjs'),
      dbFile,
    ]);
    const before = snapshot(dbFile, version !== 109),
      beforeSha256 = sha(dbFile);
    if (
      before.version !== String(version) ||
      !before.owner ||
      !before.session ||
      !before.input ||
      (version !== 109 && !before.intent) ||
      before.bridge ||
      before.foreignKeyViolations
    )
      throw Error('historical seed invalid');
    init(currentDbModule);
    const after = snapshot(dbFile, version !== 109);
    const backups = readdirSync(
      join(runtime, 'data/db/migration-backups'),
    ).filter((x) => x.startsWith(`messages-v${version}-to-v117-`));
    if (backups.length !== 1) throw Error('backup missing or ambiguous');
    const backupPath = join(runtime, 'data/db/migration-backups', backups[0]),
      backup = snapshot(backupPath, version !== 109);
    const preserved = (x) =>
      x.owner &&
      x.session &&
      x.input &&
      (version === 109 || x.intent) &&
      !x.foreignKeyViolations;
    if (
      after.version !== '117' ||
      !after.bridge ||
      !after.cancelIntents ||
      !after.uiCursors ||
      !preserved(after) ||
      backup.version !== String(version) ||
      backup.bridge ||
      !preserved(backup)
    )
      throw Error('upgrade or backup mismatch');
    // A future version must be rejected and leave its original logical data.
    const futureRoot = join(root, 'future'),
      futureDb = join(futureRoot, 'data/db/messages.db');
    mkdirSync(join(futureRoot, 'data/db'), { recursive: true });
    const writable = new Database(dbFile);
    writable.prepare('VACUUM INTO ?').run(futureDb);
    writable.close();
    const future = new Database(futureDb);
    future
      .prepare("UPDATE router_state SET value='118' WHERE key='schema_version'")
      .run();
    future.close();
    const rejected = spawnSync(
      process.execPath,
      [
        tsx,
        '-e',
        `import(${JSON.stringify(currentDbModule)}).then(x=>{x.initDatabase();x.closeDatabase()}).catch(()=>process.exit(1))`,
      ],
      {
        cwd: futureRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          MINICLAW_MIGRATION_BACKUP_DIR: join(
            futureRoot,
            'data/db/migration-backups',
          ),
        },
      },
    );
    const unchanged = snapshot(futureDb, version !== 109);
    if (
      rejected.status === 0 ||
      unchanged.version !== '118' ||
      !preserved(unchanged)
    )
      throw Error('future-version downgrade guard failed');
    report.histories.push({
      name,
      historicalSourceHead: sourceHead,
      version,
      beforeSha256,
      backupSha256: sha(backupPath),
      afterSha256: sha(dbFile),
      before,
      after,
      backup,
      downgradeRejected: true,
    });
  }
  report.passed = true;
} finally {
  writeFileSync(
    join(output, 'index.json'),
    JSON.stringify(report, null, 2) + '\n',
    { mode: 0o600 },
  );
}
