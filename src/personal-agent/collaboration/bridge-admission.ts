import { randomUUID } from 'node:crypto';
import { targetGrant } from '../../bot-groups/discussion-store.js';
import { botGroupReadContext } from '../../bot-groups/store.js';
import { activeGoalExecution, getPersonalGoal } from '../goal-store.js';
import {
  insertBridgeBinding,
  listBridgeBindingIds,
  readBridgeBinding,
  revokeBridgeBinding,
  type BridgeBinding,
} from './bridge-store.js';

interface Database {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: number };
  };
}
/** These callbacks are host-wired to D's authority and native receipt verifier.
 * They are not supplied by the model or by a request body. */
export interface BridgeAuthority {
  assertPrivate(input: {
    sessionId: string;
    ownerId: string;
    rootSessionId: string;
    epoch: number;
    readOnly: boolean;
  }): { runtime: { workspace_jid: string } };
  committedReceipt(input: {
    sessionId: string;
    ownerId: string;
    rootSessionId: string;
    epoch: number;
    requestId: string;
  }): Promise<unknown>;
}
export function collaborationBridgeAdmission(
  db: Database,
  authority: BridgeAuthority,
) {
  function checkTree(binding: BridgeBinding) {
    if (binding.child_session_id === binding.root_session_id)
      throw Error('Bridge requires a child');
    const root = authority.assertPrivate({
      sessionId: binding.root_session_id,
      ownerId: binding.owner_user_id,
      rootSessionId: binding.root_session_id,
      epoch: binding.epoch,
      readOnly: true,
    });
    authority.assertPrivate({
      sessionId: binding.child_session_id,
      ownerId: binding.owner_user_id,
      rootSessionId: binding.root_session_id,
      epoch: binding.epoch,
      readOnly: true,
    });
    if (!root.runtime.workspace_jid) throw Error('Root workspace unavailable');
    return root.runtime.workspace_jid;
  }
  function checkGroup(binding: BridgeBinding) {
    const context = botGroupReadContext(
      binding.owner_user_id,
      binding.target_id,
    );
    if (
      context.group.owner_user_id !== binding.owner_user_id ||
      context.group.state !== 'active' ||
      context.member.role !== 'owner'
    )
      throw Error('Group authority changed');
    const grant = targetGrant(
      binding.owner_user_id,
      binding.target_id,
      binding.target_profile_id!,
    );
    if (
      grant.id !== binding.grant_id ||
      grant.member_id !== binding.target_member_id ||
      grant.runtime_kind !== 'node-durable'
    )
      throw Error('Group grant changed');
  }
  function checkGoal(binding: BridgeBinding, rootWorkspace: string) {
    const goal = getPersonalGoal(binding.owner_user_id, binding.target_id);
    const run =
      binding.goal_session_id && activeGoalExecution(binding.goal_session_id);
    if (
      !goal ||
      goal.workspace_jid !== rootWorkspace ||
      !run ||
      goal.session_id !== binding.goal_session_id ||
      run.goal_id !== goal.id ||
      run.owner_user_id !== binding.owner_user_id ||
      run.run_id !== binding.goal_run_id ||
      run.lease_owner !== binding.goal_lease_owner ||
      run.lease_token !== binding.goal_lease_token
    )
      throw Error('Goal authority changed');
  }
  function check(binding: BridgeBinding) {
    if (
      ![
        binding.id,
        binding.owner_user_id,
        binding.root_session_id,
        binding.child_session_id,
        binding.target_id,
      ].every((v) => typeof v === 'string' && v.length > 0) ||
      !Number.isSafeInteger(binding.epoch) ||
      binding.epoch < 0
    )
      throw Error('Invalid bridge binding');
    if (
      binding.kind === 'group' &&
      ![
        binding.target_member_id,
        binding.target_profile_id,
        binding.grant_id,
      ].every((v) => typeof v === 'string' && v.length > 0)
    )
      throw Error('Invalid Group binding');
    if (
      binding.kind === 'goal' &&
      (![
        binding.goal_run_id,
        binding.goal_session_id,
        binding.goal_lease_owner,
      ].every((v) => typeof v === 'string' && v.length > 0) ||
        !Number.isSafeInteger(binding.goal_lease_token) ||
        binding.goal_lease_token! < 0)
    )
      throw Error('Invalid Goal binding');
    const rootWorkspace = checkTree(binding);
    if (binding.kind === 'group') checkGroup(binding);
    else checkGoal(binding, rootWorkspace);
  }
  function load(id: string, ownerId: string) {
    const binding = readBridgeBinding(db, id, ownerId);
    if (!binding) throw Error('Bridge binding unavailable');
    check(binding);
    return binding;
  }
  function bind(input: Omit<BridgeBinding, 'id' | 'state' | 'created_at'>) {
    const binding: BridgeBinding = {
      ...input,
      id: randomUUID(),
      state: 'active',
      created_at: new Date().toISOString(),
    };
    check(binding);
    insertBridgeBinding(db, binding);
    return binding.id;
  }
  // The owner and epoch come from authenticated Host authority; the current
  // member/grant identity is derived here, never accepted from agent text.
  function bindGroup(input: {
    ownerId: string;
    rootSessionId: string;
    childSessionId: string;
    epoch: number;
    groupId: string;
    profileId: string;
  }) {
    const grant = targetGrant(input.ownerId, input.groupId, input.profileId);
    return bind({
      kind: 'group',
      owner_user_id: input.ownerId,
      root_session_id: input.rootSessionId,
      child_session_id: input.childSessionId,
      epoch: input.epoch,
      target_id: input.groupId,
      target_member_id: grant.member_id,
      target_profile_id: input.profileId,
      grant_id: grant.id,
      goal_run_id: null,
      goal_session_id: null,
      goal_lease_owner: null,
      goal_lease_token: null,
    });
  }
  function bindGoal(input: {
    ownerId: string;
    rootSessionId: string;
    childSessionId: string;
    epoch: number;
    goalId: string;
  }) {
    const goal = getPersonalGoal(input.ownerId, input.goalId);
    const run = goal?.session_id && activeGoalExecution(goal.session_id);
    if (!goal || !run) throw Error('Goal execution unavailable');
    return bind({
      kind: 'goal',
      owner_user_id: input.ownerId,
      root_session_id: input.rootSessionId,
      child_session_id: input.childSessionId,
      epoch: input.epoch,
      target_id: goal.id,
      target_member_id: null,
      target_profile_id: null,
      grant_id: null,
      goal_run_id: run.run_id,
      goal_session_id: goal.session_id,
      goal_lease_owner: run.lease_owner,
      goal_lease_token: run.lease_token,
    });
  }
  function list(rootSessionId: string, ownerId: string) {
    return listBridgeBindingIds(db, rootSessionId, ownerId).flatMap(
      ({ id }) => {
        try {
          return [load(id, ownerId)];
        } catch {
          return [];
        }
      },
    );
  }
  async function committedGoalReceipt(
    id: string,
    ownerId: string,
    requestId: string,
  ) {
    const binding = load(id, ownerId);
    if (binding.kind !== 'goal') throw Error('Not a Goal binding');
    const receipt = await authority.committedReceipt({
      sessionId: binding.child_session_id,
      ownerId,
      rootSessionId: binding.root_session_id,
      epoch: binding.epoch,
      requestId,
    });
    // Revocation, Goal lease loss and tree Stop can occur during native IO.
    load(id, ownerId);
    return receipt;
  }
  return {
    bind,
    bindGroup,
    bindGoal,
    list,
    load,
    revoke: (id: string, ownerId: string, rootSessionId?: string) => {
      const binding = readBridgeBinding(db, id, ownerId);
      if (
        !binding ||
        (rootSessionId !== undefined &&
          binding.root_session_id !== rootSessionId)
      )
        return false;
      return revokeBridgeBinding(db, id, ownerId);
    },
    committedGoalReceipt,
  };
}
