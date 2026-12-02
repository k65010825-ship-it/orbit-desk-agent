/**
 * Unified tool side-effect risk classification, destructive command gating,
 * and sensitive-argument redaction for audit telemetry.
 */

export type ToolRiskTier =
  | 'T0_READ'
  | 'T1_LOCAL_MUTATE'
  | 'T2_EXTERNAL_EFFECT'
  | 'T3_DESTRUCTIVE';

export const RISK_TIER_RANK: Record<ToolRiskTier, number> = {
  T0_READ: 0,
  T1_LOCAL_MUTATE: 1,
  T2_EXTERNAL_EFFECT: 2,
  T3_DESTRUCTIVE: 3,
};

export interface ToolRiskClassification {
  tier: ToolRiskTier;
  reason: string;
  matchedRule?: string;
}

export interface SideEffectEvaluation {
  allowed: boolean;
  tier: ToolRiskTier;
  reason: string;
  matchedRule?: string;
  blockMessage?: string;
}

const T0_READ_TOOLS = new Set([
  'read',
  'grep',
  'find',
  'ls',
  'read_workspace_file',
  'read_tool_output',
  'read_effective_skill',
  'read_personal_memory',
  'read_home_file',
  'list_personal_devices',
  'read_device_file',
  'read_group_context',
  'workspace_memory_search',
  'workspace_memory_get',
  'list_agents',
  'wait_agent',
  'get_subagent_result',
  'get_channel_context',
  'list_tasks',
  'list_task_runs',
  'feishu_get_chat',
  'feishu_list_members',
  'feishu_get_user',
  'feishu_get_history',
  'discord_get_history',
  'discord_get_channel_info',
  'discord_get_server_info',
  'agent_profile_list',
  'agent_profile_get',
  'agent_profile_draft_get',
  'agent_capability_catalog',
  'smart_home_list_devices',
  'smart_home_resolve_device',
  'list_windows',
  'observe_window',
  'read_page',
  'WebSearch',
  'WebFetch',
]);

const T1_LOCAL_MUTATE_TOOLS = new Set([
  'write',
  'edit',
  'write_home_file',
  'workspace_memory_remember',
  'workspace_memory_update',
  'workspace_memory_forget',
  'agent_profile_prepare',
  'agent_profile_discard',
  'steer_subagent',
]);

const T2_EXTERNAL_EFFECT_TOOLS = new Set([
  'send_message',
  'send_image',
  'send_file',
  'feishu_send_card',
  'feishu_add_reaction',
  'feishu_remove_reaction',
  'feishu_edit_message',
  'feishu_recall_message',
  'feishu_api_request',
  'schedule_task',
  'pause_task',
  'resume_task',
  'cancel_task',
  'update_task',
  'run_task_now',
  'stop_task_run',
  'restore_task',
  'register_group',
  'agent_profile_publish',
  'install_skill',
  'uninstall_skill',
  'ask_group_dot',
  'create_approved_artifact',
  'spawn_agent',
  'Agent',
  'followup_task',
  'computer_task',
  'computer_task_start',
  'request_human_takeover',
  'open_application',
  'act_on_window',
  'capture_window',
]);

const DESTRUCTIVE_BASH_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'rm_rf_dangerous',
    pattern:
      /(?:^|[;&|(\s])rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive|-[a-zA-Z]*r[a-zA-Z]*)\s+(?:\/(?:\s|$|\*|;|&&|\|\|)|~(?:\/|\s|$)|\$HOME|\.\.(?:\/|\s|$)|\*)/i,
  },
  {
    rule: 'git_force_push',
    pattern: /(?:^|[;&|(\s])git\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/i,
  },
  {
    rule: 'git_hard_reset_or_clean',
    pattern: /(?:^|[;&|(\s])git\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*d)/i,
  },
  {
    rule: 'pipe_to_shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/i,
  },
  {
    rule: 'disk_or_system_wipe',
    pattern:
      /(?:^|[;&|(\s])(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b|format\s+[a-z]:)/i,
  },
  {
    rule: 'chmod_root_777',
    pattern: /(?:^|[;&|(\s])chmod\s+(?:-R|--recursive)\s+777\s+\/(?:\s|$|;|&&|\|\|)/i,
  },
  {
    rule: 'fork_bomb',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    rule: 'windows_recursive_delete',
    pattern:
      /\b(?:Remove-Item\b[^\n]*-Recurse[^\n]*-Force|rd\s+\/s\s+\/q|del\s+\/f\s+\/s\s+\/q)\s+(?:[a-z]:\\(?:\s|$|\*)|\\(?:\s|$)|~|\.\.)/i,
  },
];

const EXTERNAL_BASH_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  {
    rule: 'remote_push_or_publish',
    pattern:
      /(?:^|[;&|(\s])(?:git\s+push\b|npm\s+publish\b|pnpm\s+publish\b|docker\s+push\b|kubectl\s+(?:apply|delete|patch|replace)\b)/i,
  },
];

const SENSITIVE_KEY_PATTERN =
  /password|passwd|passcode|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key/i;

function normalizeKnownToolName(toolName: string): string {
  const trimmed = toolName.trim();
  if (trimmed.startsWith('mcp__miniclaw__')) {
    return trimmed.slice('mcp__miniclaw__'.length);
  }
  if (trimmed.startsWith('mcp__smart-home__')) {
    return trimmed.slice('mcp__smart-home__'.length);
  }
  return trimmed;
}

/**
 * Classify a tool invocation into T0–T3 side-effect tiers.
 * Unknown tools (including arbitrary third-party MCP tools) fail closed to
 * `T2_EXTERNAL_EFFECT`.
 */
export function classifyToolRisk(
  toolName: string,
  args: unknown,
): ToolRiskClassification {
  const normalized = normalizeKnownToolName(toolName);

  if (normalized === 'bash' || normalized === 'Bash') {
    const command =
      args &&
      typeof args === 'object' &&
      !Array.isArray(args) &&
      typeof (args as { command?: unknown }).command === 'string'
        ? (args as { command: string }).command
        : '';
    for (const entry of DESTRUCTIVE_BASH_RULES) {
      if (entry.pattern.test(command)) {
        return {
          tier: 'T3_DESTRUCTIVE',
          reason: `destructive_bash:${entry.rule}`,
          matchedRule: entry.rule,
        };
      }
    }
    for (const entry of EXTERNAL_BASH_RULES) {
      if (entry.pattern.test(command)) {
        return {
          tier: 'T2_EXTERNAL_EFFECT',
          reason: `external_bash:${entry.rule}`,
          matchedRule: entry.rule,
        };
      }
    }
    return { tier: 'T1_LOCAL_MUTATE', reason: 'bash_local_execution' };
  }

  if (normalized === 'miniclaw_owner_profile') {
    const action =
      args &&
      typeof args === 'object' &&
      !Array.isArray(args) &&
      typeof (args as { action?: unknown }).action === 'string'
        ? (args as { action: string }).action
        : 'get';
    return action === 'get'
      ? { tier: 'T0_READ', reason: 'owner_profile_read' }
      : { tier: 'T1_LOCAL_MUTATE', reason: 'owner_profile_mutate' };
  }

  if (T0_READ_TOOLS.has(normalized)) {
    return { tier: 'T0_READ', reason: 'known_read_tool' };
  }
  if (T1_LOCAL_MUTATE_TOOLS.has(normalized)) {
    return { tier: 'T1_LOCAL_MUTATE', reason: 'known_local_mutate_tool' };
  }
  if (T2_EXTERNAL_EFFECT_TOOLS.has(normalized)) {
    return { tier: 'T2_EXTERNAL_EFFECT', reason: 'known_external_effect_tool' };
  }

  return {
    tier: 'T2_EXTERNAL_EFFECT',
    reason: 'unknown_tool_default_external',
  };
}

/**
 * Evaluate whether a classified tool call is permitted under current session
 * side-effect limits and destructive-tool policy.
 */
export function evaluateSideEffectPolicy(input: {
  toolName: string;
  args: unknown;
  maxAllowedTier: ToolRiskTier;
  allowDestructive?: boolean;
}): SideEffectEvaluation {
  const classified = classifyToolRisk(input.toolName, input.args);

  if (classified.tier === 'T3_DESTRUCTIVE' && input.allowDestructive !== true) {
    return {
      allowed: false,
      ...classified,
      blockMessage: `[SIDE_EFFECT_BLOCKED:T3_DESTRUCTIVE] Command matched destructive safety rule "${classified.matchedRule ?? 'destructive'}". Ask the user for explicit confirmation before running destructive operations, or set ORBITDESK_ALLOW_DESTRUCTIVE_TOOLS=true.`,
    };
  }

  if (RISK_TIER_RANK[classified.tier] > RISK_TIER_RANK[input.maxAllowedTier]) {
    return {
      allowed: false,
      ...classified,
      blockMessage: `[SIDE_EFFECT_BLOCKED:${classified.tier}] Tool "${input.toolName}" requires tier ${classified.tier}, exceeding current session policy ceiling ${input.maxAllowedTier}.`,
    };
  }

  return {
    allowed: true,
    ...classified,
  };
}

function redactRecursive(
  value: unknown,
  depth: number,
  seen: Set<object>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 4) return '[Truncated]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 20).map((item) => redactRecursive(item, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = '[REDACTED]';
      } else {
        result[key] = redactRecursive(entry, depth + 1, seen);
      }
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

/** Produce a bounded, credential-redacted summary of tool arguments for audit logs. */
export function redactSensitiveArgs(args: unknown): unknown {
  return redactRecursive(args, 0, new Set());
}
