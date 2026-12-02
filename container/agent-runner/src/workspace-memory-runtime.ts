export interface WorkspaceMemoryPreToolHookInput {
  hook_event_name?: string;
  agent_id?: string;
  tool_name?: string;
}

export type WorkspaceMemoryHookResult =
  | {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse';
        permissionDecision: 'deny';
        permissionDecisionReason: string;
      };
    }
  | Record<string, never>;

export type WorkspaceMemoryHookCallback = (
  input: unknown,
  toolUseID?: string,
  options?: unknown,
) => Promise<WorkspaceMemoryHookResult>;

const WRITE_TOOLS = new Set([
  'mcp__miniclaw__workspace_memory_remember',
  'mcp__miniclaw__workspace_memory_update',
  'mcp__miniclaw__workspace_memory_forget',
]);
const OWNER_PROFILE_TOOLS = new Set([
  'mcp__miniclaw__miniclaw_owner_profile',
]);

/** Sub-agents inherit the MCP server, so enforce read-only access in a hook. */
export function createWorkspaceMemoryWriteGuard(): WorkspaceMemoryHookCallback {
  return async (input) => {
    const preTool = input as WorkspaceMemoryPreToolHookInput;
    if (
      preTool.hook_event_name === 'PreToolUse' &&
      preTool.agent_id &&
      preTool.tool_name &&
      (WRITE_TOOLS.has(preTool.tool_name) ||
        OWNER_PROFILE_TOOLS.has(preTool.tool_name))
    ) {
      const ownerProfile = OWNER_PROFILE_TOOLS.has(preTool.tool_name);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: ownerProfile
            ? 'Owner Profile is private to the actual owner’s top-level Miniclaw turn and is unavailable to sub-agents.'
            : 'Sub-agents have read-only Workspace Memory access. Return proposed learnings to the top-level session.',
        },
      };
    }
    return {};
  };
}
