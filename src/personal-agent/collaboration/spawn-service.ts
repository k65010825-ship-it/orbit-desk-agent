import fs from 'node:fs';
import path from 'node:path';
import { STORE_DIR } from '../../config.js';
import {
  assignWorkspaceAgentProfile,
  createAgent,
  getAgentProfileForUser,
  getRegisteredGroup,
  setRegisteredGroup,
} from '../../db.js';
import { selectNewProductRuntime } from '../product-model.js';
import { authorizePrivateCollaboration } from './policy.js';
import {
  advanceCollaborationChild,
  provisionCollaborationChild,
} from './store.js';

/** Provision only host records. Starting the Pi root and submitting the frozen
 * input are separately reconciled effects, and are not implied by this receipt. */
export function provisionReservedChild(input: {
  spawnId: string;
  rootSessionId: string;
  ownerId: string;
}) {
  if (process.env.COLLABORATION_THREADS_V1 !== 'true')
    throw new Error('Collaboration is disabled');
  authorizePrivateCollaboration(input.rootSessionId, input.ownerId);
  let createdDirectory: string | undefined;
  try {
    return provisionCollaborationChild({
      ...input,
      now: new Date().toISOString(),
      createRecords(binding) {
        authorizePrivateCollaboration(input.rootSessionId, input.ownerId);
        if (!getAgentProfileForUser(binding.profileId, input.ownerId))
          throw new Error('Child profile unavailable');
        if (getRegisteredGroup(binding.workspaceJid))
          throw new Error('Child workspace identity unavailable');
        const root = path.join(STORE_DIR, 'collaboration-workspaces');
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const rootStat = fs.lstatSync(root);
        if (
          !rootStat.isDirectory() ||
          rootStat.isSymbolicLink() ||
          (rootStat.mode & 0o077) !== 0 ||
          (process.getuid && rootStat.uid !== process.getuid())
        )
          throw new Error('Child workspace root unavailable');
        const directory = path.join(root, binding.sessionId);
        try {
          fs.mkdirSync(directory, { mode: 0o700 });
          createdDirectory = directory;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const stat = fs.lstatSync(directory);
          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (stat.mode & 0o077) !== 0 ||
            (process.getuid && stat.uid !== process.getuid()) ||
            fs.readdirSync(directory).length
          )
            throw new Error(
              'Child workspace is not an empty private directory',
            );
        }
        const now = new Date().toISOString();
        const folder = `collaboration-${binding.sessionId}`;
        setRegisteredGroup(binding.workspaceJid, {
          name: 'Child workspace',
          folder,
          added_at: now,
          executionMode: 'host',
          customCwd: directory,
          created_by: input.ownerId,
          conversation_source: 'manual',
        });
        assignWorkspaceAgentProfile(folder, binding.profileId);
        const selection = selectNewProductRuntime(
          binding.workspaceJid,
          'node-durable',
        );
        if (selection.kind !== 'pi-durable' || selection.cloud)
          throw new Error('Child requires Node Durable');
        createAgent(
          {
            id: binding.sessionId,
            group_folder: folder,
            chat_jid: binding.workspaceJid,
            name: 'Child',
            prompt: '',
            status: 'idle',
            kind: 'conversation',
            created_by: input.ownerId,
            created_at: now,
            completed_at: null,
            result_summary: null,
            last_im_jid: null,
            spawned_from_jid: null,
            source_kind: 'manual',
          },
          selection,
        );
      },
    });
  } catch (error) {
    // Only remove the empty directory this attempt created. A retained directory
    // is reconciled on retry and is never treated as proof of Pi submission.
    if (createdDirectory) {
      try {
        fs.rmdirSync(createdDirectory);
      } catch {
        /* Retain for inspection. */
      }
    }
    throw error;
  }
}

/** Open or recover the child's native Pi root. This never submits the task;
 * failure retains the bound identity and is retried against the same storage. */
export async function initializeReservedChild(input: {
  spawnId: string;
  rootSessionId: string;
  ownerId: string;
}) {
  const result = provisionReservedChild(input);
  const sessionId = result.child_thread_id;
  if (!sessionId) throw new Error('Child session binding unavailable');
  const { getProductRuntimeService } = await import('../product-runtime.js');
  await getProductRuntimeService().reconcile(sessionId);
  authorizePrivateCollaboration(input.rootSessionId, input.ownerId);
  advanceCollaborationChild(sessionId, input.ownerId, 'ready');
  return { ...result, child_session_id: sessionId };
}
