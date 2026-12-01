export type CollaborationToolName =
  | 'spawn_agent'
  | 'send_message'
  | 'followup_task'
  | 'list_agents'
  | 'computer_task'
  | 'computer_task_start'
  | 'wait_agent';

/** expected must be a constant selected by the host tool registration. */
export function assertCollaborationToolName(
  actual: string,
  expected: CollaborationToolName,
): void {
  if (
    ![
      'spawn_agent',
      'send_message',
      'followup_task',
      'list_agents',
      'computer_task',
      'computer_task_start',
      'wait_agent',
    ].includes(expected) ||
    actual !== expected
  )
    throw new Error('Collaboration native tool name changed');
}
