import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  memberCases,
  groupCases,
  parentCases,
  offlineVersion,
} from './offline-cases.mjs';

/** Report actual test outcomes; absence never becomes a zero or pass. */
export function offlineReport(
  expected,
  memberDir,
  groupDir,
  parentDir,
  smokePath,
) {
  if (!/^[a-f0-9]{40}$/.test(expected || ''))
    throw Error('full expected SHA required');
  const parse = (dir) =>
    JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const member = parse(memberDir),
    group = parse(groupDir);
  const trusted = (index) =>
    index.integrity === true ||
    (index.integrity === undefined && index.status === 'passed');
  if (
    !trusted(member) ||
    !trusted(group) ||
    member.sourceHead !== expected ||
    group.sourceHead !== expected ||
    member.providerKind !== 'synthetic' ||
    group.providerKind !== 'synthetic'
  )
    throw Error('evidence SHA or provider mismatch');
  const hash = (file) =>
    createHash('sha256').update(readFileSync(file)).digest('hex');
  const evidence = (dir, artifact) => {
    if (!artifact) return null;
    if (
      typeof artifact.path !== 'string' ||
      artifact.path.includes('/') ||
      artifact.path.includes('..')
    )
      throw Error('invalid proof path');
    const file = join(dir, artifact.path);
    if (hash(file) !== artifact.sha256) throw Error('proof hash mismatch');
    const proof = JSON.parse(readFileSync(file, 'utf8'));
    const nativeTasks = [
      ...(proof.inputs ?? []).flatMap((i) =>
        i.native_answer?.task_id ? [i.native_answer.task_id] : [],
      ),
      ...(proof.nativeAnswers ?? []).map((a) => a.task_id),
      ...(proof.memberDispatches ?? []).map((a) => a.native_task_id),
    ].filter(Boolean);
    const nativeSubmissions = [
      ...(proof.inputs ?? []).flatMap((i) =>
        i.product?.submission_id ? [i.product.submission_id] : [],
      ),
      ...(proof.productInputs ?? []).map((i) => i.submission_id),
    ].filter(Boolean);
    const modelAttempts = Array.isArray(proof.model_dispatches)
      ? proof.model_dispatches.length
      : proof.discussionRuns?.length
        ? proof.discussionRuns.reduce((n, run) => n + run.model_attempts, 0)
        : null;
    return {
      path: artifact.path,
      sha256: artifact.sha256,
      runId: proof.run?.id ?? null,
      modelAttempts,
      nativeTasks,
      nativeSubmissions,
    };
  };
  const cases = [
    ...memberCases.map(([title], i) => ({
      caseId: 'member-' + String(i + 1).padStart(2, '0'),
      title,
      source: 'member',
    })),
    ...groupCases.map((title, i) => ({
      caseId: 'group-' + String(i + 1).padStart(2, '0'),
      title,
      source: 'controls',
    })),
  ];
  if (new Set(cases.map((c) => c.title)).size !== 22)
    throw Error('offline manifest is not 22 distinct cases');
  const results = cases.flatMap((item) => {
    const index = item.source === 'member' ? member : group;
    const dir = item.source === 'member' ? memberDir : groupDir;
    const records = item.source === 'member' ? index.records : index.results;
    const found = records.filter((r) => r.title === item.title);
    if (found.length !== 1) throw Error('missing or duplicate test result');
    const row = found[0];
    const refs =
      item.source === 'member'
        ? [row.artifact].filter(Boolean)
        : (row.proofs ?? [])
            .map((name) => index.artifacts.find((a) => a.path === name))
            .filter(Boolean);
    if (
      item.source === 'controls' &&
      row.status === 'passed' &&
      refs.length !== (row.proofs ?? []).length
    )
      throw Error('missing proof');
    const proofs = refs.map((ref) => evidence(dir, ref));
    const groupResult = {
      ...item,
      baseline: 'existingGroup',
      status:
        row.status === 'passed'
          ? 'pass'
          : row.status === 'failed'
            ? 'fail'
            : 'unmeasured',
      testArtifact: {
        path: join(dir, 'vitest.json'),
        sha256: hash(join(dir, 'vitest.json')),
      },
      proofs,
      nativeEvidence: proofs.some(
        (p) => p.nativeTasks.length || p.nativeSubmissions.length,
      )
        ? 'observed'
        : 'unmeasured',
      reason: proofs.some(
        (p) => p.nativeTasks.length || p.nativeSubmissions.length,
      )
        ? 'Synthetic runtime assertion and retained native proof'
        : 'Synthetic runtime assertion; native IDs not retained',
      metrics: {
        modelAttempts:
          proofs.find((p) => p.modelAttempts !== null)?.modelAttempts ?? null,
        tokens: null,
        wallMs: null,
      },
    };
    return [
      {
        ...item,
        baseline: 'singleDot',
        status: 'unmeasured',
        reason: 'No matching single-Dot execution',
        metrics: { modelAttempts: null, tokens: null, wallMs: null },
      },
      groupResult,
      {
        ...item,
        baseline: 'parentChild',
        status: 'unmeasured',
        reason: 'No matching Parent–Child execution',
        metrics: { modelAttempts: null, tokens: null, wallMs: null },
      },
    ];
  });
  const unmeasured = (item, baseline, reason) => ({
    ...item,
    baseline,
    status: 'unmeasured',
    reason,
    metrics: { modelAttempts: null, tokens: null, wallMs: null },
  });
  const parent = parentDir ? parse(parentDir) : null;
  if (
    parent &&
    (parent.sourceHead !== expected ||
      parent.providerKind !== 'synthetic' ||
      !trusted(parent))
  )
    throw Error('Parent–Child evidence mismatch');
  for (let i = 0; i < parentCases.length; i++) {
    const [, title] = parentCases[i],
      item = {
        caseId: 'parent-' + String(i + 1).padStart(2, '0'),
        title,
        source: 'parent',
      };
    results.push(
      unmeasured(item, 'singleDot', 'No matching single-Dot execution'),
      unmeasured(item, 'existingGroup', 'No matching Group execution'),
    );
    if (!parent) {
      results.push(
        unmeasured(item, 'parentChild', 'No Parent–Child evidence submitted'),
      );
      continue;
    }
    const matches = parent.results.filter((r) => r.title === title);
    if (matches.length !== 1)
      throw Error('missing or duplicate Parent–Child result');
    const row = matches[0],
      refs = (row.proofs ?? [])
        .map((name) => parent.artifacts.find((a) => a.path === name))
        .filter(Boolean);
    if (row.status === 'passed' && refs.length !== (row.proofs ?? []).length)
      throw Error('missing Parent–Child proof');
    const proofs = refs.map((ref) => evidence(parentDir, ref));
    results.push({
      ...item,
      baseline: 'parentChild',
      status:
        row.status === 'passed'
          ? 'pass'
          : row.status === 'failed'
            ? 'fail'
            : 'unmeasured',
      reason: proofs.length
        ? 'Synthetic runtime assertion and retained native proof'
        : 'Native proof not retained',
      testArtifact: {
        path: join(parentDir, 'vitest.json'),
        sha256: hash(join(parentDir, 'vitest.json')),
      },
      proofs,
      nativeEvidence: proofs.some(
        (p) => p.nativeTasks.length || p.nativeSubmissions.length,
      )
        ? 'observed'
        : 'unmeasured',
      metrics: { modelAttempts: null, tokens: null, wallMs: null },
    });
  }
  const smoke = smokePath ? JSON.parse(readFileSync(smokePath, 'utf8')) : null;
  if (
    smoke &&
    (smoke.sourceHead !== expected || smoke.providerKind !== 'synthetic')
  )
    throw Error('scripted oracle evidence mismatch');
  for (const caseId of ['research-1', 'research-2', 'research-3']) {
    const item = {
      caseId,
      title: 'Scripted fixed-data answer oracle',
      source: 'scripted-oracle',
    };
    for (const baseline of ['singleDot', 'existingGroup', 'parentChild']) {
      const rows =
        smoke?.cases.filter(
          (c) => c.caseId === caseId && c.baseline === baseline,
        ) ?? [];
      if (rows.length > 1) throw Error('duplicate scripted oracle result');
      if (!rows.length) {
        results.push(
          unmeasured(item, baseline, 'No matching scripted oracle execution'),
        );
        continue;
      }
      const row = rows[0];
      const nativeVerified =
        baseline === 'singleDot'
          ? !!(
              row.native?.input_id &&
              row.native?.submission_id &&
              row.native?.task_id &&
              row.native?.answer_entry_id
            )
          : !!(
              row.native?.runId &&
              row.native?.inputs?.length &&
              row.native.inputs.every(
                (input) =>
                  input.input_id &&
                  input.submission_id &&
                  input.task_id &&
                  input.answer_entry_id,
              )
            );
      results.push({
        ...item,
        baseline,
        status:
          nativeVerified &&
          row.execution === 'completed' &&
          row.status === 'pass'
            ? 'pass'
            : nativeVerified &&
                row.execution === 'completed' &&
                row.status === 'fail'
              ? 'fail'
              : 'unmeasured',
        reason:
          'Scripted synthetic answer tests execution and projection, not model reasoning',
        nativeEvidence: nativeVerified ? 'observed' : 'unmeasured',
        native: row.native ?? null,
        testArtifact: { path: smokePath, sha256: hash(smokePath) },
        metrics: {
          modelAttempts: row.modelAttempts ?? null,
          tokens: null,
          wallMs: row.wallMs ?? null,
        },
      });
    }
  }
  return {
    version: offlineVersion,
    manifestSha256: createHash('sha256')
      .update(JSON.stringify({ memberCases, groupCases, parentCases }))
      .digest('hex'),
    sourceHead: expected,
    providerKind: 'synthetic',
    limitations:
      'Fixed control cases are architecture-specific, not matched quality comparisons. Scripted answers do not measure model reasoning. Unexecuted baselines and missing metrics remain unmeasured.',
    results,
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [expected, memberDir, groupDir, output, parentDir, smokePath] =
    process.argv.slice(2);
  if (!expected || !memberDir || !groupDir || !output)
    throw Error(
      'usage: node offline-report.mjs EXPECTED_SHA MEMBER_DIR GROUP_DIR OUTPUT [PARENT_DIR] [SMOKE_FILE]',
    );
  writeFileSync(
    output,
    JSON.stringify(
      offlineReport(expected, memberDir, groupDir, parentDir, smokePath),
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
}
