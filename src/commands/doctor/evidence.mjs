// Evidence commands: API contracts, traces, regression drafts, correlation and database labs.
import { inspectOpenApiContract, runApiSmokeTests, generateApiSmokePlan, writeGeneratedApiPlan, writeApiSmokeReport } from '../../doctor/api-contract.mjs';
import { createTraceId, validateTraceId, inspectTraceLog } from '../../doctor/trace-context.mjs';
import { inspectOtelSpans } from '../../doctor/otel-spans.mjs';
import { draftRegressionSuite } from '../../doctor/regression-draft.mjs';
import { analyzeCrossLayerEvidence } from '../../doctor/cross-layer-correlation.mjs';
import { scanDatabaseMigrations } from '../../doctor/database-migrations.mjs';
import { runDisposableSqliteMigrationLab } from '../../doctor/database-lab.mjs';
import { runDisposableServiceMigrationLab } from '../../doctor/database-service-lab.mjs';
import { printJson, parseCsv } from './shared.mjs';

export async function doctorApiCommand(args = []) {
  const [action, ...rest] = args;
  if (!['spec', 'test', 'generate-tests'].includes(action)) throw new Error('Usage: paxi doctor api spec --file <openapi.json> [--json] | generate-tests --file <openapi.json> [--base-url <url>] [--output <plan.json>] [--max-cases 25] | test --file <api-tests.json> --confirm [--allow-remote] [--trace-id <32-hex>] [--save-report <file>] [--timeout 8] [--json]');
  let filePath = null; let json = false; let confirm = false; let allowRemote = false; let timeoutMs = 8000;
  let baseUrl = null; let outputPath = null; let maxCases = 25; let planName = null; let traceId = null; let saveReportPath = null;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') json = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--allow-remote') allowRemote = true;
    else if (arg === '--trace-id' && rest[index + 1] && !rest[index + 1].startsWith('--')) traceId = validateTraceId(rest[++index]);
    else if (arg === '--save-report' && rest[index + 1] && !rest[index + 1].startsWith('--')) saveReportPath = rest[++index];
    else if (arg === '--file' && rest[index + 1] && !rest[index + 1].startsWith('--')) filePath = rest[++index];
    else if (arg === '--base-url' && rest[index + 1] && !rest[index + 1].startsWith('--')) baseUrl = rest[++index];
    else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
    else if (arg === '--max-cases' && /^\d+$/.test(rest[index + 1] || '')) maxCases = Number(rest[++index]);
    else if (arg === '--name' && rest[index + 1] && !rest[index + 1].startsWith('--')) planName = rest[++index];
    else if (arg === '--timeout' && /^\d+$/.test(rest[index + 1] || '')) timeoutMs = Number(rest[++index]) * 1000;
    else throw new Error('Usage: paxi doctor api spec --file <openapi.json> [--json] | test --file <api-tests.json> --confirm [--allow-remote] [--timeout 8] [--json]');
  }
  if (!filePath) throw new Error('API Doctor requires --file.');
  let report;
  if (action === 'generate-tests') {
    if (confirm || allowRemote || timeoutMs !== 8000 || json || traceId || saveReportPath) throw new Error('--confirm, --allow-remote, --timeout, --trace-id and --save-report are only valid with `doctor api test`.');
    const plan = await generateApiSmokePlan({ filePath, baseUrl, maxCases, name: planName });
    const written = await writeGeneratedApiPlan({ outputPath: outputPath || 'paxi-api-smoke.generated.json', plan });
    console.log(`Generated ${plan.cases.length} read-only API smoke case(s): ${written.path}`);
    console.log(`Skipped dynamic routes: ${plan.generationSummary.skipped.templatedPaths} · mutating/unsupported methods: ${plan.generationSummary.skipped.unsupportedMethods} · deprecated operations: ${plan.generationSummary.skipped.deprecatedOperations}`);
    console.log('Review the generated plan and target before running `doctor api test --file <plan> --confirm`. The generator never sends requests.');
    return { ...plan, output: written };
  }
  if (action === 'spec') {
    if (confirm || allowRemote || timeoutMs !== 8000 || baseUrl || outputPath || maxCases !== 25 || planName || traceId || saveReportPath) throw new Error('--confirm, --allow-remote, --trace-id and --save-report are only valid with `doctor api test`; generation options are only valid with `doctor api generate-tests`.');
    report = await inspectOpenApiContract({ filePath });
    if (json) printJson(report);
    else {
      console.log(`OpenAPI contract: ${report.valid ? 'STRUCTURE VALID' : 'ISSUES FOUND'} · ${report.api.title || 'untitled API'}`);
      console.log(`Paths: ${report.summary.paths} · Operations: ${report.summary.operations} · Errors: ${report.summary.errors} · Warnings: ${report.summary.warnings} · Review: ${report.summary.review}`);
      for (const item of report.findings) console.log(`  [${item.severity.toUpperCase()}] ${item.code} · ${item.path} — ${item.message}`);
      console.log('Read-only JSON specification inspection; this does not call the live API or prove runtime conformance.');
    }
    if (!report.valid) process.exitCode = 1;
    return report;
  }
  if (baseUrl || outputPath || maxCases !== 25 || planName) throw new Error('--base-url, --output, --max-cases and --name are only valid with `doctor api generate-tests`.');
  if (timeoutMs < 500 || timeoutMs > 30000) throw new Error('--timeout must be 1–30 seconds for API smoke tests.' );
  report = await runApiSmokeTests({ filePath, allowRemote, confirm, timeoutMs, traceId });
  if (saveReportPath) report.savedReport = await writeApiSmokeReport({ outputPath: saveReportPath, report });
  if (json) printJson(report);
  else {
    console.log(`API smoke tests: ${report.summary.passed}/${report.summary.total} passed · ${report.summary.failed} failed · ${report.scope}`);
    console.log(`Target: ${report.target}`);
    for (const item of report.results) {
      console.log(`  [${item.status.toUpperCase()}] ${item.id} · ${item.method} ${item.path} · HTTP ${item.statusCode ?? 'no response'} · ${item.durationMs} ms`);
      for (const issue of item.issues) console.log(`    ${issue.code}: ${issue.message}`);
    }
    console.log('Only GET/HEAD requests are supported. Response bodies are not retained; JSON assertions are bounded and evaluated in memory.');
    if (report.traceContext?.enabled) console.log(`W3C trace ID: ${report.traceContext.traceId} (pass the same --trace-id to the website lab).`);
    if (report.savedReport) console.log(`Saved API evidence report: ${report.savedReport.path}`);
  }
  if (report.summary.failed) process.exitCode = 1;
  return report;
}

export async function doctorTraceCommand(args = []) {
  const [action, ...rest] = args;
  if (action === 'spans') {
    let spansPath = null; let traceId = null; let outputPath = null; let slowDatabaseMs = 500; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--json') json = true;
      else if (arg === '--spans' && rest[index + 1] && !rest[index + 1].startsWith('--')) spansPath = rest[++index];
      else if (arg === '--trace-id' && rest[index + 1] && !rest[index + 1].startsWith('--')) traceId = validateTraceId(rest[++index]);
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
      else if (arg === '--slow-database-ms' && /^\d+$/.test(rest[index + 1] || '')) slowDatabaseMs = Number(rest[++index]);
      else throw new Error('Usage: paxi doctor trace spans --spans <otel-export.json> [--trace-id <32-hex>] [--slow-database-ms 500] [--output <span-report.json>] [--json]');
    }
    const report = await inspectOtelSpans({ filePath: spansPath, traceId, slowDatabaseMs });
    if (outputPath) {
      const fs = await import('node:fs/promises'); const path = await import('node:path');
      const absolute = path.resolve(outputPath); const parent = await fs.lstat(path.dirname(absolute)).catch(() => null);
      if (!parent?.isDirectory() || parent.isSymbolicLink()) throw new Error('Span report output directory must already exist and must not be a symlink.');
      const existing = await fs.lstat(absolute).catch(() => null); if (existing) throw new Error('Span report output already exists. Choose a new path; reports are never overwritten.');
      await fs.writeFile(absolute, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); report.output = absolute;
    }
    if (json) printJson(report);
    else { console.log(`OpenTelemetry import: ${report.summary.spans} span(s) · ${report.summary.errors} error(s) · ${report.summary.databaseSpans} database span(s) · ${report.summary.slowDatabaseSpans} slow database span(s).`); if (report.output) console.log(`Saved: ${report.output}`); console.log('Read-only local OTLP JSON import. Span ancestry creates investigation leads, not a proven root cause.'); }
    return report;
  }
  if (action === 'create') {
    if (rest.some((item) => item !== '--json')) throw new Error('Usage: paxi doctor trace create [--json]');
    const traceId = createTraceId();
    const report = { traceId, standard: 'W3C Trace Context 1.0', usage: 'Pass this same value to `doctor api test --trace-id`, `doctor lab run --trace-id`, and `doctor trace inspect --trace-id` for a shared trace context.' };
    if (rest.includes('--json')) printJson(report);
    else { console.log(`PAXI trace ID: ${traceId}`); console.log(report.usage); }
    return report;
  }
  if (action === 'inspect') {
    let logPath = null; let traceId = null; let outputPath = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--json') json = true;
      else if (arg === '--log' && rest[index + 1] && !rest[index + 1].startsWith('--')) logPath = rest[++index];
      else if (arg === '--trace-id' && rest[index + 1] && !rest[index + 1].startsWith('--')) traceId = validateTraceId(rest[++index]);
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
      else throw new Error('Usage: paxi doctor trace inspect --log <backend.log> --trace-id <32-hex> [--output <trace-report.json>] [--json]');
    }
    const report = await inspectTraceLog({ filePath: logPath, traceId });
    if (outputPath) {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      const absolute = path.resolve(outputPath);
      const parent = await fs.lstat(path.dirname(absolute)).catch(() => null);
      if (!parent?.isDirectory() || parent.isSymbolicLink()) throw new Error('Trace report output directory must already exist and must not be a symlink.');
      const existing = await fs.lstat(absolute).catch(() => null);
      if (existing) throw new Error('Trace report output already exists. Choose a new path; reports are never overwritten.');
      await fs.writeFile(absolute, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      report.output = absolute;
    }
    if (json) printJson(report);
    else {
      console.log(`Trace log inspection: ${report.summary.matches} matching line(s), ${report.summary.matchesReturned} returned.`);
      console.log(`Trace ID: ${report.traceId} · File: ${report.file}`);
      for (const item of report.matches) console.log(`  L${item.lineNumber} [${item.level}]${item.service ? ` ${item.service}` : ''} ${item.message}`);
      console.log('Read-only local log scan. Excerpts are redacted best-effort; inspect before sharing.');
      if (report.output) console.log(`Saved: ${report.output}`);
    }
    return report;
  }
  throw new Error('Usage: paxi doctor trace <create|inspect|spans> [options]');
}

export async function doctorRegressionCommand(args = []) {
  const [action, ...rest] = args;
  if (action !== 'draft') throw new Error('Usage: paxi doctor regression draft --evidence <correlation.json> [--targets api,website,android|all] [--plan <reviewed-api-plan.json>] [--android-output <journey.json>] [--output <regression-draft.json>] [--json]');
  let planPath = null; let evidencePath = null; let outputPath = 'paxi-regression.generated.json'; let androidOutputPath = null; let targets = ['api']; let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') json = true;
    else if (arg === '--plan' && rest[index + 1] && !rest[index + 1].startsWith('--')) planPath = rest[++index];
    else if (arg === '--evidence' && rest[index + 1] && !rest[index + 1].startsWith('--')) evidencePath = rest[++index];
    else if (arg === '--targets' && rest[index + 1] && !rest[index + 1].startsWith('--')) targets = parseCsv(rest[++index], '--targets');
    else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
    else if (arg === '--android-output' && rest[index + 1] && !rest[index + 1].startsWith('--')) androidOutputPath = rest[++index];
    else throw new Error('Usage: paxi doctor regression draft --evidence <correlation.json> [--targets api,website,android|all] [--plan <reviewed-api-plan.json>] [--android-output <journey.json>] [--output <regression-draft.json>] [--json]');
  }
  const report = await draftRegressionSuite({ planPath, evidencePath, outputPath, androidOutputPath, targets });
  if (json) printJson(report);
  else {
    console.log(`Regression draft targets: ${report.targets.join(', ')}`);
    console.log(`API cases: ${report.api?.count || 0} · Website routes: ${report.website?.count || 0} · Android starter: ${report.android?.readyToRun ? 'created (manual assertion required)' : 'not matched'}`);
    for (const route of (report.website?.routes || []).slice(0, 10)) console.log(`  ${route.origin}${route.path} · suggested checks: ${route.suggestedChecks.join(', ') || 'manual review'} · feature assertion required`);
    if (report.output) console.log(`Saved: ${report.output.path}`);
    if (report.androidOutput) console.log(`Android journey starter: ${report.androidOutput.path}`);
    console.log('Draft only. Review expected behavior and selectors before running. Website runs are viewport simulations; Android journeys need feature-specific assertions.');
  }
  return report;
}

export async function doctorCorrelateCommand(args = []) {
  const reportPaths = [];
  let json = false;
  let outputPath = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--report' && args[index + 1] && !args[index + 1].startsWith('--')) reportPaths.push(args[++index]);
    else if (arg === '--output' && args[index + 1] && !args[index + 1].startsWith('--')) outputPath = args[++index];
    else throw new Error('Usage: paxi doctor correlate --report <evidence.json> [--report <evidence.json> ...] [--output <correlation.json>] [--json]');
  }
  const report = await analyzeCrossLayerEvidence({ reportPaths });
  if (outputPath) {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const absolute = path.resolve(outputPath);
    const parent = await fs.lstat(path.dirname(absolute)).catch(() => null);
    if (!parent?.isDirectory() || parent.isSymbolicLink()) throw new Error('Correlation output directory must already exist and must not be a symlink.');
    await fs.writeFile(absolute, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    report.output = absolute;
  }
  if (json) printJson(report);
  else {
    console.log(`PAXI cross-layer evidence: ${report.summary.reports} report(s) · ${report.summary.layers.join(', ')}`);
    console.log(`Events: ${report.summary.events} · high: ${report.summary.high} · medium: ${report.summary.medium} · low: ${report.summary.low}`);
    console.log(`Candidate correlations: ${report.summary.correlations} · ranked root-cause hypotheses: ${(report.rootCauseCandidates || []).length}`);
    for (const hypothesis of (report.rootCauseCandidates || []).slice(0, 8)) console.log(`  [${hypothesis.confidence.toUpperCase()} #${hypothesis.rank}] ${hypothesis.candidate} — ${hypothesis.interpretation}`);
    for (const item of report.correlations) console.log(`  [${item.confidence.toUpperCase()}] ${item.code}${item.route ? ` · ${item.route}` : ''} — ${item.interpretation}`);
    for (const item of (report.investigationCases || []).slice(0, 8)) console.log(`  [${item.confidence}] ${item.id} · ${item.layers.join(' / ')} · ${item.failedEventCount} failed event(s) · ${item.missingEvidence.length} evidence gap(s)`);
    if (!report.correlations.length) console.log('No direct cross-layer matches were established by the supplied metadata. Review the extracted events and collect matching service/request identifiers where available.');
    console.log('Correlation is an investigation aid, not proof of causation. Route-only cases are weak groupings. Browser viewport runs remain simulated; Android evidence retains its actual device type.');
    if (report.output) console.log(`Saved: ${report.output}`);
  }
  return report;
}

export async function doctorDatabaseCommand(args = []) {
  const [action, ...rest] = args;
  if (!['scan','lab'].includes(action)) throw new Error('Usage: paxi doctor database scan|lab [--engine sqlite|postgres|mysql|mariadb|sqlserver] [--project <dir>] [--migrations <relative-dir>] [--seed-sql <relative-file>] [--confirm] [--json]');
  let projectPath = process.cwd(); let migrationsPath = null; let seedSqlPath = null; let confirm = false; let json = false; let engine = 'sqlite';
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') json = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectPath = rest[++index];
    else if (arg === '--migrations' && rest[index + 1] && !rest[index + 1].startsWith('--')) migrationsPath = rest[++index];
    else if (arg === '--seed-sql' && rest[index + 1] && !rest[index + 1].startsWith('--')) seedSqlPath = rest[++index];
    else if (arg === '--engine' && ['sqlite','postgres','mysql','mariadb','sqlserver'].includes(rest[index + 1])) engine = rest[++index];
    else throw new Error('Usage: paxi doctor database scan|lab [--engine sqlite|postgres|mysql|mariadb|sqlserver] [--project <dir>] [--migrations <relative-dir>] [--seed-sql <relative-file>] [--confirm] [--json]');
  }
  if (action === 'scan') {
    if (confirm || migrationsPath || seedSqlPath || engine !== 'sqlite') throw new Error('--engine, --confirm, --migrations and --seed-sql are only valid with database lab.');
    const report = await scanDatabaseMigrations(projectPath);
    if (json) printJson(report);
    else {
      console.log(`Database migration review: ${report.project}`);
      console.log(`SQL files: ${report.inventory.migrationFiles} · Findings: ${report.summary.findings} · Critical: ${report.summary.critical} · High: ${report.summary.high} · Warnings: ${report.summary.warning} · Review: ${report.summary.review}`);
      for (const item of report.findings) console.log(`  [${item.severity.toUpperCase()}] ${item.code} · ${item.file}:${item.line} — ${item.message}\n    ${item.recommendation}`);
      console.log('Read-only static SQL review; no database connection or migration execution occurs.');
    }
    if (report.summary.critical || report.summary.high) process.exitCode = 1;
    return report;
  }
  if (!confirm) throw new Error('Database Lab executes project migrations in a disposable database. Review the target and pass --confirm.');
  const report = engine === 'sqlite'
    ? await runDisposableSqliteMigrationLab({ projectPath, migrationsPath, seedSqlPath, confirm })
    : await runDisposableServiceMigrationLab({ engine, projectPath, migrationsPath, seedSqlPath, confirm });
  if (json) printJson(report);
  else if (engine === 'sqlite') {
    console.log(`Disposable SQLite migration lab: ${report.status?.toUpperCase() || 'UNKNOWN'} · ${report.summary?.passed ?? 0}/${report.summary?.total ?? 0} migration(s) passed`);
    if (report.before && report.after) console.log(`Schema objects: ${report.before.objects.length} → ${report.after.objects.length} · changed: ${report.schemaChanged}`);
    for (const item of report.results || []) console.log(`  [${item.status.toUpperCase()}] ${item.name}${item.message ? ` — ${item.message}` : ''}`);
  } else {
    console.log(`Disposable ${engine} migration lab: ${report.status?.toUpperCase() || 'UNKNOWN'} · ${report.summary?.passed ?? 0}/${report.summary?.total ?? 0} step(s) passed · cleanup ${report.cleanupComplete ? 'complete' : 'requires attention'}`);
    if (report.migrationReplayPassed !== undefined) console.log(`Migration replay: ${report.migrationReplayPassed ? 'passed' : 'failed'} · schema comparison: ${report.schemaComparison?.status || 'unavailable'} (${report.schemaComparison?.method || 'no comparison'})`);
    if (report.database?.generatedName) console.log(`Generated disposable database: ${report.database.generatedName}`);
    for (const item of report.results || []) console.log(`  [${item.status.toUpperCase()}] ${item.name}${item.message ? ` — ${item.message}` : ''}`);
  }
  if (!json) console.log(engine === 'sqlite' ? 'Only SQLite-compatible SQL was executed in an in-memory database.' : 'A random database and restricted test user/login were created on the explicitly configured loopback server and cleanup was attempted.');
  if (!report.passed) process.exitCode = 1;
  return report;
}

