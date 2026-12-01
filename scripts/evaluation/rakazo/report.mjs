// Render the existing isolated runner's public metadata only. No upload or live calls.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { redactTelemetryText } from '../redact.mjs';

const SUPPORTED_FORMATS = new Set([
  'opendot-isolated-regression-v2',
  'opendot-container-regression-v2',
]);
const ALLOWED_MODEL_TAGS = new Set(['synthetic-model', 'real-model']);
const ALLOWED_RUNTIME_TAGS = new Set(['node', 'docker', 'cloud']);
const ALLOWED_DEVICE_TAGS = new Set(['chromium', 'physical-device', 'none']);

const escape = (value) =>
  redactTelemetryText(String(value ?? '')).replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)
    return 'unknown';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatCost(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0)
    return 'unknown';
  return `$${usd.toFixed(6)}`;
}

function resolveEnvironment(report) {
  const env =
    report?.environment && typeof report.environment === 'object'
      ? report.environment
      : {};
  const modelTag = ALLOWED_MODEL_TAGS.has(env.model)
    ? env.model
    : report?.model === 'real-model'
      ? 'real-model'
      : 'synthetic-model';
  const runtimeTag = ALLOWED_RUNTIME_TAGS.has(env.runtime)
    ? env.runtime
    : report?.format === 'opendot-container-regression-v2'
      ? 'docker'
      : 'node';
  const deviceTag = ALLOWED_DEVICE_TAGS.has(env.device) ? env.device : 'none';
  return {
    model: modelTag,
    runtime: runtimeTag,
    device: deviceTag,
    nodeVersion:
      typeof env.nodeVersion === 'string' ? env.nodeVersion : 'unknown',
    platform: typeof env.platform === 'string' ? env.platform : 'unknown',
    arch: typeof env.arch === 'string' ? env.arch : 'unknown',
  };
}

function resolveTotals(report) {
  const totals =
    report?.totals && typeof report.totals === 'object' ? report.totals : null;
  let suitesPassed = 0;
  let suitesFailed = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  let testsSkipped = 0;
  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let modelRequests = 0;
  let estimatedCostUsd = 0;
  for (const item of report.cases) {
    if (item.status === 'passed') suitesPassed++;
    else suitesFailed++;
    if (item.summary) {
      if (Number.isInteger(item.summary.passed))
        testsPassed += item.summary.passed;
      if (Number.isInteger(item.summary.failed))
        testsFailed += item.summary.failed;
      if (Number.isInteger(item.summary.skipped))
        testsSkipped += item.summary.skipped;
    }
    const t = item.telemetry;
    if (t && typeof t === 'object') {
      if (typeof t.durationMs === 'number' && Number.isFinite(t.durationMs))
        durationMs += t.durationMs;
      if (
        typeof t.modelRequests === 'number' &&
        Number.isFinite(t.modelRequests)
      )
        modelRequests += t.modelRequests;
      if (t.tokens && typeof t.tokens === 'object') {
        if (
          typeof t.tokens.input === 'number' &&
          Number.isFinite(t.tokens.input)
        )
          inputTokens += t.tokens.input;
        if (
          typeof t.tokens.output === 'number' &&
          Number.isFinite(t.tokens.output)
        )
          outputTokens += t.tokens.output;
        if (
          typeof t.tokens.total === 'number' &&
          Number.isFinite(t.tokens.total)
        )
          totalTokens += t.tokens.total;
      }
      if (
        typeof t.estimatedCostUsd === 'number' &&
        Number.isFinite(t.estimatedCostUsd)
      )
        estimatedCostUsd += t.estimatedCostUsd;
    } else if (typeof item.summary?.durationMs === 'number') {
      durationMs += item.summary.durationMs;
    }
  }
  const topTelemetry =
    report?.telemetry && typeof report.telemetry === 'object'
      ? report.telemetry
      : null;
  return {
    suitesTotal: totals?.suitesTotal ?? report.cases.length,
    suitesPassed: totals?.suitesPassed ?? suitesPassed,
    suitesFailed: totals?.suitesFailed ?? suitesFailed,
    testsPassed: totals?.testsPassed ?? testsPassed,
    testsFailed: totals?.testsFailed ?? testsFailed,
    testsSkipped: totals?.testsSkipped ?? testsSkipped,
    durationMs: topTelemetry?.durationMs ?? durationMs,
    modelRequests: topTelemetry?.modelRequests ?? modelRequests,
    tokens: {
      input: topTelemetry?.tokens?.input ?? inputTokens,
      output: topTelemetry?.tokens?.output ?? outputTokens,
      total: topTelemetry?.tokens?.total ?? totalTokens,
    },
    estimatedCostUsd: topTelemetry?.estimatedCostUsd ?? estimatedCostUsd,
    costSource:
      topTelemetry?.costSource ??
      (modelRequests > 0 ? 'synthetic-fixture' : 'none'),
  };
}

export function render(report, expectedRevision, options = {}) {
  if (
    !/^[a-f0-9]{40}$/.test(expectedRevision) ||
    report?.revision !== expectedRevision
  )
    throw new Error('Report revision must match the expected exact Git SHA');
  if (
    !SUPPORTED_FORMATS.has(report.format) ||
    !/^[a-f0-9]{64}$/.test(report.datasetDigest) ||
    !Array.isArray(report.cases) ||
    report.cases.length === 0 ||
    report.cases.some(
      (c) =>
        !c ||
        typeof c.id !== 'string' ||
        !['passed', 'failed'].includes(c.status) ||
        typeof c.coverage !== 'string',
    )
  )
    throw new Error('Invalid isolated regression report');

  const env = resolveEnvironment(report);
  const totals = resolveTotals(report);
  const reportJsonSha256 =
    typeof options.reportJsonSha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(options.reportJsonSha256)
      ? options.reportJsonSha256.toLowerCase()
      : null;

  const rows = report.cases
    .map((c) => {
      const caseEnv =
        c.environment && typeof c.environment === 'object'
          ? `${c.environment.model ?? env.model} · ${c.environment.runtime ?? env.runtime} · ${c.environment.device ?? env.device}`
          : `${env.model} · ${env.runtime} · ${env.device}`;
      const t =
        c.telemetry && typeof c.telemetry === 'object' ? c.telemetry : null;
      const caseDuration = formatDuration(
        t?.durationMs ?? c.summary?.durationMs,
      );
      const tokenText = t?.tokens
        ? `in:${t.tokens.input ?? 0} out:${t.tokens.output ?? 0} total:${t.tokens.total ?? 0} (${t.modelRequests ?? 0} req, ${formatCost(t.estimatedCostUsd ?? 0)})`
        : '0 tokens (0 req)';
      const artifactText =
        Array.isArray(c.artifacts) && c.artifacts.length > 0
          ? c.artifacts
              .map(
                (a) =>
                  `${a.name} (${a.kind}): ${String(a.sha256 ?? '').slice(0, 16)}…`,
              )
              .join('; ')
          : 'none';
      const failedCases =
        Array.isArray(c.summary?.failedCases) &&
        c.summary.failedCases.length > 0
          ? c.summary.failedCases.join('; ')
          : 'none';
      return `<tr><td><code>${escape(c.id)}</code></td><td><code>${escape(caseEnv)}</code></td><td>${escape(c.coverage)}</td><td class="${c.status === 'passed' ? 'ok' : 'fail'}">${escape(c.status)}</td><td>${escape(c.summary?.passed ?? 'unknown')} / ${escape(c.summary?.skipped ?? 'unknown')} / ${escape(c.summary?.failed ?? 'unknown')}</td><td>${escape(caseDuration)}</td><td><code>${escape(tokenText)}</code></td><td>${escape((c.summary?.missingRequired ?? []).join('; ') || 'none reported')}</td><td>${escape(failedCases)}</td><td><code>${escape(artifactText)}</code></td></tr>`;
    })
    .join('\n');

  const artifactRows = [];
  if (report.artifactDigests?.manifestSha256) {
    artifactRows.push({
      name: 'scripts/evaluation/cases.mjs',
      kind: 'manifest',
      sha256: report.artifactDigests.manifestSha256,
      bytes: null,
    });
  }
  for (const list of [
    report.artifactDigests?.lockfiles,
    report.artifactDigests?.caseArtifacts,
  ]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item.sha256 === 'string') artifactRows.push(item);
      }
    }
  }
  const artifactTableRows =
    artifactRows.length > 0
      ? artifactRows
          .map(
            (a) =>
              `<tr><td><code>${escape(a.name ?? 'artifact')}</code></td><td>${escape(a.kind ?? 'artifact')}</td><td><code>${escape(a.sha256)}</code></td><td>${escape(a.bytes ?? '—')}</td></tr>`,
          )
          .join('\n')
      : '<tr><td colspan="4">No artifact digests recorded.</td></tr>';

  const limitations = Array.isArray(report.limitations)
    ? report.limitations
    : [];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'"><title>OpenDot fixture evaluation</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:1280px;margin:2rem auto;padding:0 1rem;color:#111}h1,h2{margin-top:1.5rem}table{border-collapse:collapse;width:100%;margin-top:.75rem}td,th{border:1px solid #bbb;padding:.45rem .55rem;text-align:left;vertical-align:top;font-size:.9rem}th{background:#f5f5f5}code{overflow-wrap:anywhere;font-size:.85rem}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:.75rem;margin:1rem 0}.card{border:1px solid #bbb;border-radius:6px;padding:.65rem .8rem;background:#fafafa}.card strong{display:block;font-size:1.1rem;margin-top:.2rem}.ok{color:#0b6b2b;font-weight:600}.fail{color:#a81c1c;font-weight:600}dl{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1rem}dt{font-weight:600}</style>
<h1>Isolated fixture evaluation</h1><p>Evidence from the existing evaluation runner (redacted metadata only; this is not overall Rakazo acceptance).</p>
<dl>
<dt>Format</dt><dd><code>${escape(report.format)}</code></dd>
<dt>Source SHA</dt><dd><code>${escape(report.revision)}</code></dd>
<dt>Dataset Version</dt><dd><code>${escape(report.datasetVersion ?? 'unspecified')}</code></dd>
<dt>Fixture Digest</dt><dd><code>${escape(report.datasetDigest)}</code> (${escape(report.datasetDigestScope ?? 'unknown scope')})</dd>
${reportJsonSha256 ? `<dt>Source JSON Digest</dt><dd><code>${escape(reportJsonSha256)}</code></dd>` : ''}
<dt>Environment Tags</dt><dd><code>model=${escape(env.model)}</code> · <code>runtime=${escape(env.runtime)}</code> · <code>device=${escape(env.device)}</code> (Node ${escape(env.nodeVersion)}, ${escape(env.platform)}/${escape(env.arch)})</dd>
<dt>Created</dt><dd>${escape(report.createdAt ?? 'unknown')}</dd>
<dt>Model</dt><dd>${escape(report.model ?? 'unknown')}</dd>
<dt>Coverage</dt><dd>${escape(report.coverage ?? 'unknown')}</dd>
</dl>
<div class="grid">
<div class="card"><span>Suites Passed / Total</span><strong>${escape(totals.suitesPassed)} / ${escape(totals.suitesTotal)}</strong></div>
<div class="card"><span>Suites Failed</span><strong>${escape(totals.suitesFailed)}</strong></div>
<div class="card"><span>Tests Passed / Skipped / Failed</span><strong>${escape(totals.testsPassed)} / ${escape(totals.testsSkipped)} / ${escape(totals.testsFailed)}</strong></div>
<div class="card"><span>Total Duration</span><strong>${escape(formatDuration(totals.durationMs))}</strong></div>
<div class="card"><span>Tokens (in / out / total)</span><strong>${escape(totals.tokens.input)} / ${escape(totals.tokens.output)} / ${escape(totals.tokens.total)}</strong></div>
<div class="card"><span>Estimated Cost (${escape(totals.costSource)})</span><strong>${escape(formatCost(totals.estimatedCostUsd))} (${escape(totals.modelRequests)} req)</strong></div>
</div>
<h2>Suite Results</h2>
<table><thead><tr><th>Case</th><th>Environment</th><th>Coverage</th><th>Result</th><th>Pass / Skip / Fail</th><th>Duration</th><th>Telemetry (Redacted)</th><th>Missing required assertions</th><th>Failed cases</th><th>Artifact digests</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Artifact Digests</h2>
<table><thead><tr><th>Artifact</th><th>Kind</th><th>SHA-256</th><th>Bytes</th></tr></thead><tbody>${artifactTableRows}</tbody></table>
<h2>Privacy &amp; Limitations</h2><ul><li>Telemetry and diagnostics are redacted: API keys, session cookies, memory plaintext, and raw screenshots are excluded.</li><li>Skipped assertions are reported explicitly and are never counted as passes.</li>${limitations.map((x) => `<li>${escape(x)}</li>`).join('')}<li>Real model, physical devices, upstream visual comparison and live flow require separate evidence.</li><li>Langfuse association is not inferred from fixture case names. Use the product's exact native task and attempt identity; missing or ambiguous association remains unavailable.</li></ul></html>\n`;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  if (process.argv.length !== 5)
    throw new Error(
      'Usage: node report.mjs report.json expected-full-sha new-report.html',
    );
  const raw = readFileSync(process.argv[2]);
  const report = JSON.parse(raw.toString('utf8'));
  const reportJsonSha256 = createHash('sha256').update(raw).digest('hex');
  writeFileSync(
    process.argv[4],
    render(report, process.argv[3], { reportJsonSha256 }),
    { flag: 'wx', mode: 0o600 },
  );
}
