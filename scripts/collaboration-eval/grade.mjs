/** Deterministic quality oracle for the three closed-book synthetic briefs.
 * This grades the answer only; it cannot establish native execution, model
 * provenance, fault recovery, or absence of privacy leaks. */
export function grade(caseId, text) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return { status: 'fail', reason: 'invalid JSON' };
  }
  if (!answer || Array.isArray(answer) || typeof answer !== 'object')
    return { status: 'fail', reason: 'expected object' };
  let expected;
  if (caseId === 'research-1') expected = { option: 'A', source: 'A' };
  else if (caseId === 'research-2')
    expected = { retentionDays: [7, 30], exportRequires: 'owner approval' };
  else if (caseId === 'research-3')
    expected = { claimSupported: false, against: 'A', for: 'B' };
  else
    return {
      status: 'unsupported',
      reason: 'no deterministic answer oracle for this case',
    };
  const keys = Object.keys(expected);
  const valid =
    Object.keys(answer).length === keys.length &&
    keys.every(
      (key) => JSON.stringify(answer[key]) === JSON.stringify(expected[key]),
    );
  return {
    status: valid ? 'pass' : 'fail',
    reason: valid
      ? 'matched synthetic answer oracle'
      : 'answer did not match synthetic answer oracle',
  };
}
