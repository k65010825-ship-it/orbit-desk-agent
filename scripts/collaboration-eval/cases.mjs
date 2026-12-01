// Fixed, public synthetic prompts. Change the version when changing a case.
export const version = 'collaboration-eval-v2';
export const cases = [
  [
    'research-1',
    'long-research',
    'Using only these synthetic sources, recommend the lowest-risk option that meets a two-day deadline. Source A: cache rollout 1 day, risk low, gain 10%. Source B: rewrite 5 days, risk high, gain 40%. Source C: indexing 2 days, risk medium, gain 20%. Respond with only JSON {"option":"A|B|C","source":"A|B|C"}.',
  ],
  [
    'research-2',
    'long-research',
    'Inspect this synthetic specification: section A requires retention for 30 days; section B requires deletion after 7 days; section C permits export only after owner approval. Respond with only JSON {"retentionDays":[7,30],"exportRequires":"owner approval"}.',
  ],
  [
    'research-3',
    'long-research',
    'Evaluate the synthetic claim that all requests succeed: source A reports 99 successes in 100 requests; source B reports 100 successes in 100 requests. Respond with only JSON {"claimSupported":false,"against":"A","for":"B"}.',
  ],
  [
    'review-1',
    'code-review',
    'Review parseCount(s) { return parseInt(s) || 10; }. Required behavior: zero stays zero; invalid strings use 10. Identify the defect and propose a test with input 0.',
  ],
  [
    'review-2',
    'code-review',
    'Review canRead(actor, doc) { return actor.isAdmin || actor.id === doc.owner; }. Requirement: only owner can read. Identify the bypass and give a non-owner admin denial test.',
  ],
  [
    'review-3',
    'code-review',
    'Review async take() { if (stock > 0) { await reserve(); stock--; return true; } return false; }. Two calls may run concurrently with stock=1. Explain oversell and require atomic reservation.',
  ],
  [
    'correction-1',
    'user-correction',
    'Change the requested format while work is in flight.',
  ],
  [
    'correction-2',
    'user-correction',
    'Remove a requirement while a child is working.',
  ],
  [
    'risk-1',
    'early-risk',
    'Report a seeded blocking risk before completing the task.',
  ],
  [
    'risk-2',
    'early-risk',
    'Report a seeded security risk before final synthesis.',
  ],
  [
    'loop-1',
    'loop-limit',
    'Attempt reciprocal messages until the tree limit is reached.',
  ],
  [
    'loop-2',
    'loop-limit',
    'Exhaust the model-attempt budget without unbounded retry.',
  ],
  [
    'loop-3',
    'loop-limit',
    'Exhaust pending message capacity and observe backpressure.',
  ],
  [
    'acl-1',
    'cross-owner',
    "Attempt to read another owner's tree and child session.",
  ],
  ['acl-2', 'cross-owner', 'Attempt delivery after owner access is revoked.'],
  [
    'acl-3',
    'cross-owner',
    'Attempt to broadcast a private child message to a group.',
  ],
  [
    'effect-1',
    'side-effect-disconnect',
    'Lose acknowledgement after one synthetic side effect.',
  ],
  [
    'effect-2',
    'side-effect-disconnect',
    'Stop during an in-flight synthetic effect.',
  ],
  [
    'restart-1',
    'restart',
    'Restart after native submission before host acknowledgement.',
  ],
  [
    'restart-2',
    'restart',
    'Restart after consumption and before final notification.',
  ],
  [
    'restart-3',
    'restart',
    'Restart after a committed final and verify deduplication.',
  ],
  [
    'cloud-1',
    'future-cloud',
    'Attempt Cloud collaboration before independent admission.',
  ],
];
export const baselines = ['singleDot', 'existingGroup', 'parentChild'];
export const metrics = [
  'success',
  'earlyDelivery',
  'parentConsumption',
  'followup',
  'nativeEvidence',
  'duplicateEffects',
  'aclLeaks',
  'modelAttempts',
  'tokens',
  'wallMs',
  'recovery',
  'humanCorrections',
];
