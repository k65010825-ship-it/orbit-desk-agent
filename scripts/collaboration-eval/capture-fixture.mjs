// Vitest preload: retain only identifiers and states from isolated synthetic
// fixture databases before their normal cleanup. Never retain message payloads.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const original = fs.rmSync;
fs.rmSync = function (target, ...args) {
  if (
    typeof target === 'string' &&
    path.dirname(target) === '/tmp' &&
    (path.basename(target).startsWith('miniclaw-bot-handoff-fault-') ||
      path.basename(target).startsWith('collaboration-http-')) &&
    process.env.COLLAB_EVAL_PROOF_DIR &&
    process.env.COLLAB_EVAL_PROOF_ID
  ) {
    const output = path.join(
      process.env.COLLAB_EVAL_PROOF_DIR,
      process.env.COLLAB_EVAL_PROOF_ID + '-native.json',
    );
    try {
      const db = new Database(path.join(target, 'data/db/messages.db'), {
        readonly: true,
      });
      const query = (table, sql) =>
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table)
          ? db.prepare(sql).all()
          : [];
      const proof = {
        sourceHead: process.env.COLLAB_EVAL_HEAD,
        productInputs: query(
          'product_session_inputs',
          'SELECT id,session_id,request_id,submission_id,state FROM product_session_inputs',
        ),
        nativeAnswers: query(
          'product_input_task_sources',
          'SELECT input_id,session_id,task_id,answer_entry_id,result_digest FROM product_input_task_sources',
        ),
        memberDispatches: query(
          'bot_group_member_model_requests',
          'SELECT id,lease_id,run_id,session_id,ordinal,native_task_id,native_attempt FROM bot_group_member_model_requests',
        ),
        discussionTurns: query(
          'bot_group_discussion_turns',
          'SELECT id,run_id,session_id,input_id,request_id,state FROM bot_group_discussion_turns',
        ),
        discussionRuns: query(
          'bot_group_discussions',
          'SELECT id,model_attempts FROM bot_group_discussions',
        ),
        threads: query(
          'collaboration_threads',
          'SELECT thread_id,root_session_id,parent_session_id,owner_user_id,status FROM collaboration_threads',
        ),
      };
      db.close();
      fs.writeFileSync(output, JSON.stringify(proof, null, 2) + '\n', {
        mode: 0o600,
      });
    } catch {
      fs.writeFileSync(
        output,
        JSON.stringify({
          sourceHead: process.env.COLLAB_EVAL_HEAD,
          capture: 'unavailable',
        }) + '\n',
        { mode: 0o600 },
      );
    }
  }
  return original.call(this, target, ...args);
};
