// Exact fixed synthetic test identities for the offline v1 evidence set.
export const offlineVersion = 'collaboration-offline-controls-v1';
export const memberCases = [
  [
    'lost submit ACK and duplicate user commands reconcile one original native input without another inference',
    'lost-ack',
  ],
  [
    'the default-off gate admits no work; cross-group recipients stay asleep and live removal fences an already running member',
    'live-removal-and-default-off',
  ],
  [
    'two freshly selected Dots exchange native inputs while the sender is unfinished; corrections steer at a safe boundary',
    'unfinished-sender-reply-and-correction',
  ],
  [
    'restart reconciles the original member inputs and native submissions, charging retries without duplicate public replies',
    'restart-original-inputs',
  ],
  [
    'a crash after the product Stop fence joins the real native checkpoint on restart with the feature disabled',
    'restart-stop-gray-off',
  ],
];
export const groupCases = [
  'native runs enforce pass, structured decisions, hard turn/model limits and revocation during a held speaker',
  'SIGKILL during a participant turn recovers the same pending native input and never duplicates its Group reply',
  'a replayed Stop for an old run cannot cancel a newer run in the same persistent session',
  'a user message during a live run joins the same discussion and the coordinator reads it before deciding',
  'a coordinator finish frozen before an interjection cannot close the run or publish a stale conclusion',
  'a speaker may hand the next turn to an eligible peer without the coordinator',
  'a final answer before queued peer consumption stays provisional until the actual reply input finishes',
  'a Group Dot cannot adopt its own private native transcript or inherit private Memory tools from that workspace',
  'member model budget denial is an explicit waiting-user outcome, fences both owners, and dispatches no extra inference',
  'retryable upstream errors consume each native attempt and end with no fabricated answer or replacement input',
  'an expired peer question retains its original deadline and terminates both real native owners',
  'a native A-B question cycle is bounded at four causal hops even when a newer user control is the last input',
  'the same Group Dot Session gains explicitly granted tools on a later Run and drops them after restart',
  'stopping one active member fences only its lease and preserves the other native execution',
  'a stopped reviewer sends a causal cancellation notice only to its dependent, without inventing a peer answer or waking the idle observer',
  'a cancelled-dependency control admission rolls back if its approval revocation cannot be persisted',
  'a cancelled question deadline cannot expire the surviving recipient control continuation',
];
export const parentCases = [
  [
    'tests/collaboration-spawn-product-http.test.ts',
    'native root spawns two independent restricted child sessions',
  ],
  [
    'tests/collaboration-delivery-product-http.test.ts',
    'native child messages are durably placed while the idle parent remains idle',
  ],
  [
    'tests/collaboration-delivery-recovery-http.test.ts',
    'twenty host crashes reconcile original native message and final receipts without duplicate work',
  ],
  [
    'tests/collaboration-followup-product-http.test.ts',
    'native parent followup resumes the same completed child session',
  ],
  [
    'tests/collaboration-passive-followup-http.test.ts',
    'idle passive message and followup arrive in order in the same child turn',
  ],
  [
    'tests/collaboration-stop-product-http.test.ts',
    'child stop fences one native child and tree stop cascades',
  ],
  [
    'tests/collaboration-user-followup-http.test.ts',
    'explicit user followup resumes one child with an idempotent request',
  ],
  [
    'tests/collaboration-wait-final-http.test.ts',
    'wait agent returns without holding the parent and exactly one final wakes it',
  ],
  [
    'tests/collaboration-consumption-retry-http.test.ts',
    'failed generation does not pin peer consumption before a later successful generation',
  ],
  [
    'tests/collaboration-expired-followup-http.test.ts',
    'expired frozen followup absent in Pi is never submitted after restart',
  ],
  [
    'tests/collaboration-expired-intent-http.test.ts',
    'expired frozen passive intent absent in Pi never makes a first native submission',
  ],
  [
    'tests/collaboration-idle-passive-restart-http.test.ts',
    'passive write after restart does not wake a completed child and reaches user followup',
  ],
  [
    'tests/collaboration-seat-retry-http.test.ts',
    'peer followup waits for live capacity then resumes automatically',
  ],
  [
    'tests/collaboration-three-children-http.test.ts',
    'three children use distinct native roots and deliver without waking an idle parent',
  ],
];
