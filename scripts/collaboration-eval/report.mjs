import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases, version, baselines, metrics } from './cases.mjs';

export function report(input, evidenceRoot) {
  if (!/^[0-9a-f]{40}$/.test(input.revision || ''))
    throw Error('revision must be a full Git SHA');
  if (!['synthetic', 'real-model'].includes(input.providerKind))
    throw Error('invalid provider kind');
  if (typeof input.environment !== 'string' || !input.environment.trim())
    throw Error('environment required');
  const root = realpathSync(evidenceRoot);
  const entries = new Map();
  for (const item of input.results || []) {
    if (
      !cases.some(([id]) => id === item.caseId) ||
      !baselines.includes(item.baseline)
    )
      throw Error('unknown case or baseline');
    const key = item.caseId + '/' + item.baseline;
    if (entries.has(key)) throw Error('duplicate result ' + key);
    if (
      !['pass', 'fail', 'unsupported', 'not-applicable', 'unmeasured'].includes(
        item.status,
      )
    )
      throw Error('invalid status ' + key);
    if (typeof item.reason !== 'string' || !item.reason.trim())
      throw Error('reason required ' + key);
    const artifacts = (item.artifacts || []).map((name) => {
      if (typeof name !== 'string' || isAbsolute(name))
        throw Error('artifact must be relative');
      const target = realpathSync(resolve(root, name));
      const rel = relative(root, target);
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel))
        throw Error('artifact outside evidence root');
      const artifact = JSON.parse(readFileSync(target, 'utf8'));
      if (artifact.sourceHead !== input.revision)
        throw Error('artifact revision mismatch ' + key);
      if (
        ['pass', 'fail'].includes(item.status) &&
        (artifact.caseId !== item.caseId ||
          artifact.baseline !== item.baseline ||
          artifact.status !== item.status ||
          artifact.nativeSource !== item.nativeSource)
      )
        throw Error('artifact observation mismatch ' + key);
      return {
        path: name,
        sha256: createHash('sha256').update(readFileSync(target)).digest('hex'),
      };
    });
    if (
      ['pass', 'fail'].includes(item.status) &&
      (!artifacts.length ||
        typeof item.nativeSource !== 'string' ||
        !item.nativeSource.trim())
    )
      throw Error('observed result requires artifact and native source ' + key);
    if (
      !['pass', 'fail'].includes(item.status) &&
      Object.values(item.metrics || {}).some(
        (value) => typeof value === 'number',
      )
    )
      throw Error('unobserved result cannot have numeric metrics ' + key);
    const observations = {};
    for (const metric of metrics) {
      const value = item.metrics?.[metric];
      if (value === undefined || value === null)
        observations[metric] = { status: 'unmeasured' };
      else if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0
      )
        observations[metric] = { status: 'observed', value };
      else if (
        typeof value === 'object' &&
        ['unsupported', 'not-applicable', 'unmeasured'].includes(
          value.status,
        ) &&
        typeof value.reason === 'string' &&
        value.reason.trim()
      )
        observations[metric] = value;
      else throw Error('invalid metric ' + key + '/' + metric);
    }
    const [, scenario, prompt] = cases.find(([id]) => id === item.caseId);
    entries.set(key, {
      ...item,
      scenario,
      prompt,
      artifacts,
      metrics: observations,
    });
  }
  return {
    version,
    manifestSha256: createHash('sha256')
      .update(JSON.stringify({ version, cases, baselines, metrics }))
      .digest('hex'),
    revision: input.revision,
    environment: input.environment,
    providerKind: input.providerKind,
    results: cases.flatMap(([caseId, scenario, prompt]) =>
      baselines.map(
        (baseline) =>
          entries.get(caseId + '/' + baseline) || {
            caseId,
            scenario,
            prompt,
            baseline,
            status: 'unmeasured',
            reason: 'No evidence submitted',
            artifacts: [],
            metrics: Object.fromEntries(
              metrics.map((metric) => [metric, { status: 'unmeasured' }]),
            ),
          },
      ),
    ),
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [inputPath, evidenceRoot, outputPath] = process.argv.slice(2);
  if (!inputPath || !evidenceRoot || !outputPath)
    throw Error('usage: node report.mjs INPUT.json EVIDENCE_ROOT OUTPUT.json');
  writeFileSync(
    outputPath,
    JSON.stringify(
      report(JSON.parse(readFileSync(inputPath, 'utf8')), evidenceRoot),
      null,
      2,
    ) + '\n',
  );
}
