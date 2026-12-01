const D = require('better-sqlite3');
const path = process.argv[2],
  d = new D(path);
d.pragma('foreign_keys = ON');
const t = '2026-01-01T00:00:00.000Z',
  h = 'a'.repeat(64);
d.transaction(() => {
  d.prepare(
    'INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)',
  ).run('fixture-owner', 'fixture-owner', 'synthetic', t, t);
  d.prepare(
    'INSERT INTO registered_groups(jid,name,folder,added_at,created_by) VALUES (?,?,?,?,?)',
  ).run(
    'web:fixture-owner',
    'Synthetic workspace',
    'fixture-owner',
    t,
    'fixture-owner',
  );
  d.prepare(
    'INSERT INTO agents(id,group_folder,chat_jid,name,prompt,created_by,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(
    'fixture-session',
    'fixture-owner',
    'web:fixture-owner',
    'Synthetic session',
    '',
    'fixture-owner',
    t,
  );
  d.prepare(
    'INSERT INTO product_session_runtimes(session_id,owner_user_id,workspace_jid,group_folder,runtime_kind,state,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(
    'fixture-session',
    'fixture-owner',
    'web:fixture-owner',
    'fixture-owner',
    'pi-durable',
    'ready',
    t,
  );
  d.prepare(
    'INSERT INTO product_session_inputs(id,session_id,request_id,payload,payload_digest,state,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(
    'fixture-input',
    'fixture-session',
    'fixture-input-request',
    '{}',
    h,
    'admitted',
    t,
  );
  d.prepare(
    'INSERT INTO agent_profiles(id,owner_user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
  ).run('fixture-profile', 'fixture-owner', 'Synthetic profile', t, t);
  const has = !!d
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_threads'",
    )
    .get();
  if (has) {
    d.prepare(
      'INSERT INTO collaboration_threads(thread_id,root_session_id,parent_session_id,owner_user_id,workspace_jid,profile_id,depth,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      'fixture-session',
      'fixture-session',
      null,
      'fixture-owner',
      'web:fixture-owner',
      'fixture-profile',
      0,
      'ready',
      t,
    );
    d.prepare(
      'INSERT INTO collaboration_tree_controls(root_session_id,state) VALUES (?,?)',
    ).run('fixture-session', 'active');
    d.prepare(
      'INSERT INTO collaboration_budgets(root_session_id) VALUES (?)',
    ).run('fixture-session');
    d.prepare(
      'INSERT INTO collaboration_spawns(id,parent_thread_id,source_input_id,source_native_tool_task_id,source_generation_task_id,source_call_id,request_id,request_digest,context_mode,context_digest,grant_digest,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      'fixture-intent',
      'fixture-session',
      'fixture-input',
      '1',
      '2',
      'call',
      'fixture-request',
      h,
      'none',
      h,
      h,
      'reserved',
      t,
      t,
    );
  }
})();
console.log(
  'foreignKeyViolations',
  d.pragma('foreign_key_check').length,
  'intent',
  !!d
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_spawns'",
    )
    .get(),
);
d.close();
