// Observability and website commands: OTel packs/validation, accessibility and semantic journeys.
import { validateOtlpHttpExporter } from '../../doctor/otel-export-check.mjs';
import { listObservabilityPacks, getObservabilityPack, writeObservabilityPack } from '../../doctor/observability-packs.mjs';
import { runWebsiteAccessibilityAudit } from '../../doctor/website-accessibility.mjs';
import { loadWebsiteJourney, runWebsiteJourney, runWebsiteJourneyMatrix, websiteJourneyExample } from '../../doctor/website-journey.mjs';
import { validateTraceId } from '../../doctor/trace-context.mjs';
import path from 'node:path';
import { printJson, parseCsv } from './shared.mjs';

export async function doctorObserveCommand(args = []) {
  const [action, ...rest] = args;
  if (action === 'validate') {
    let endpoint = null; let confirm = false; let allowRemote = false; let json = false; let timeoutMs = 5000; let serviceName = 'paxi-doctor-probe'; let authorizationEnv = null;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--confirm') confirm = true;
      else if (arg === '--allow-remote') allowRemote = true;
      else if (arg === '--json') json = true;
      else if (arg === '--endpoint' && rest[index + 1] && !rest[index + 1].startsWith('--')) endpoint = rest[++index];
      else if (arg === '--service' && rest[index + 1] && !rest[index + 1].startsWith('--')) serviceName = rest[++index];
      else if (arg === '--auth-env' && rest[index + 1] && !rest[index + 1].startsWith('--')) authorizationEnv = rest[++index];
      else if (arg === '--timeout' && /^\d+$/.test(rest[index + 1] || '')) timeoutMs = Number(rest[++index]) * 1000;
      else throw new Error('Usage: paxi doctor observe validate --endpoint http://127.0.0.1:4318/v1/traces --confirm [--allow-remote] [--service <name>] [--auth-env PAXI_OTEL_AUTHORIZATION] [--timeout 5] [--json]');
    }
    if (!endpoint) throw new Error('OTLP validation requires --endpoint.');
    const report = await validateOtlpHttpExporter({ endpoint, confirm, allowRemote, serviceName, timeoutMs, authorizationEnv });
    if (json) printJson(report);
    else {
      console.log(`OTLP exporter validation: ${report.status.toUpperCase()} · HTTP ${report.httpStatus ?? 'no response'} · ${report.durationMs} ms`);
      console.log(`Target: ${report.target} (${report.scope}) · synthetic trace ${report.traceId} · auth configured: ${Boolean(report.authConfigured)}`);
      console.log('A 2xx response proves endpoint acceptance only, not persistence or queryability in the trace backend.');
    }
    if (!report.acceptedByCollector) process.exitCode = 1;
    return report;
  }
  if (action === 'packs' || (action === 'pack' && rest[0] === 'list')) {
    const packs = listObservabilityPacks();
    printJson({ packs, note: 'Templates only; selecting or listing packs does not alter the project.' });
    return packs;
  }
  if (action === 'pack') {
    const [subAction, id, ...options] = rest;
    if (subAction === 'show') {
      const pack = getObservabilityPack(id);
      printJson(pack);
      return pack;
    }
    if (subAction !== 'install' || !id) throw new Error('Usage: paxi doctor observe packs | pack show <id> | pack install <id> --project <dir> --confirm [--output <relative-dir>] [--json]');
    let projectPath = process.cwd(); let outputPath = null; let confirm = false; let json = false;
    for (let index = 0; index < options.length; index += 1) {
      const arg = options[index];
      if (arg === '--confirm') confirm = true;
      else if (arg === '--json') json = true;
      else if (arg === '--project' && options[index + 1] && !options[index + 1].startsWith('--')) projectPath = options[++index];
      else if (arg === '--output' && options[index + 1] && !options[index + 1].startsWith('--')) outputPath = options[++index];
      else throw new Error('Usage: paxi doctor observe pack install <id> --project <dir> --confirm [--output <relative-dir>] [--json]');
    }
    const report = await writeObservabilityPack({ id, projectPath, outputPath, confirm });
    if (json) printJson(report);
    else {
      console.log(`✓ Wrote ${report.pack.title} observability templates to ${report.directory}`);
      for (const file of report.files) console.log(`  ${path.basename(file)}`);
      console.log('No source code, dependency manifest or lockfile was modified. Review and integrate the pack manually.');
    }
    return report;
  }
  throw new Error('Usage: paxi doctor observe packs | pack show <id> | pack install <id> --project <dir> --confirm');
}

export async function doctorWebsiteCommand(args = []) {
  const [area, action, ...rest] = args;
  if (area === 'accessibility') {
    let url = null; let projectRoot = process.cwd(); let profiles = ['standard']; let browserEngine = 'chromium'; let allowRemote = false; let confirm = false; let outputPath = null; let json = false; let timeoutMs = 15000;
    for (let index = 0; index < rest.length; index += 1) {
      const values = rest; const arg = values[index];
      if (arg === '--confirm') confirm = true;
      else if (arg === '--allow-remote') allowRemote = true;
      else if (arg === '--json') json = true;
      else if (arg === '--url' && values[index + 1] && !values[index + 1].startsWith('--')) url = values[++index];
      else if (arg === '--project' && values[index + 1] && !values[index + 1].startsWith('--')) projectRoot = values[++index];
      else if (arg === '--profiles' && values[index + 1] && !values[index + 1].startsWith('--')) profiles = parseCsv(values[++index], '--profiles');
      else if (arg === '--browser' && ['chromium','firefox','webkit'].includes(values[index + 1])) browserEngine = values[++index];
      else if (arg === '--output' && values[index + 1] && !values[index + 1].startsWith('--')) outputPath = values[++index];
      else if (arg === '--timeout' && /^\d+$/.test(values[index + 1] || '')) timeoutMs = Number(values[++index]) * 1000;
      else throw new Error('Usage: paxi doctor website accessibility --url <http://localhost:port> --confirm [--profiles compact,standard,tablet] [--browser chromium|firefox|webkit] [--allow-remote] [--output report.json] [--json]');
    }
    if (!url) throw new Error('Website accessibility audit requires --url.');
    const report = await runWebsiteAccessibilityAudit({ url, projectRoot, profiles, browserEngine, allowRemote, confirm, timeoutMs, outputPath });
    if (json) printJson(report); else {
      console.log(`Website accessibility: ${report.status.toUpperCase()} · ${report.summary.violations} violation(s) · ${report.summary.incomplete} incomplete check(s) · ${report.summary.needsReview} case(s) need review · ${report.summary.total} viewport case(s)`);
      if (report.summary.blockedRequests || report.summary.runtimeErrors || report.summary.httpErrors) console.log(`Evidence: ${report.summary.blockedRequests} blocked request(s) · ${report.summary.runtimeErrors} runtime error(s) · ${report.summary.httpErrors} HTTP error(s)`);
    }
    if (['failed','review'].includes(report.status)) process.exitCode = 1;
    return report;
  }
  if (area !== 'journey') throw new Error('Usage: paxi doctor website journey <example|validate|run|matrix> ... | accessibility --url <url> --confirm ...');
  if (action === 'example') {
    let outputPath = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === '--json') json = true;
      else if (rest[index] === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
      else throw new Error('Usage: paxi doctor website journey example [--output <journey.json>] [--json]');
    }
    const example = websiteJourneyExample();
    if (outputPath) {
      const fs = await import('node:fs/promises');
      await fs.writeFile(path.resolve(outputPath), `${JSON.stringify(example, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
    if (json) printJson({ journey: example, output: outputPath ? path.resolve(outputPath) : null });
    else if (outputPath) console.log(`✓ Example website journey written to ${path.resolve(outputPath)}. Review selectors, mocks and use a dedicated test account.`);
    else printJson(example);
    return example;
  }
  if (action === 'validate') {
    let filePath = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === '--json') json = true;
      else if (rest[index] === '--file' && rest[index + 1] && !rest[index + 1].startsWith('--')) filePath = rest[++index];
      else if (!rest[index].startsWith('--') && !filePath) filePath = rest[index];
      else throw new Error('Usage: paxi doctor website journey validate --file <journey.json> [--json]');
    }
    if (!filePath) throw new Error('Website journey validation requires --file <journey.json>.');
    const journey = await loadWebsiteJourney(filePath);
    const report = { valid: true, name: journey.name, steps: journey.steps.length, mocks: journey.mocks.length, actions: journey.steps.reduce((acc, step) => { acc[step.type] = (acc[step.type] || 0) + 1; return acc; }, {}) };
    if (json) printJson(report); else console.log(`✓ Website journey '${journey.name}' is valid (${journey.steps.length} steps, ${journey.mocks.length} static response mock(s)).`);
    return report;
  }
  if (action === 'run' || action === 'matrix') {
    let filePath = null; let url = null; let projectRoot = process.cwd(); let browserEngine = 'chromium'; let browsers = ['chromium','firefox','webkit']; let outputDir = null; let traceId = null; let storageStatePath = null; let saveStorageStatePath = null; let allowedApiOrigins = []; let confirm = false; let allowRemote = false; let json = false; let timeoutMs = 10000;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--confirm') confirm = true;
      else if (arg === '--allow-remote') allowRemote = true;
      else if (arg === '--json') json = true;
      else if (arg === '--file' && rest[index + 1] && !rest[index + 1].startsWith('--')) filePath = rest[++index];
      else if (arg === '--url' && rest[index + 1] && !rest[index + 1].startsWith('--')) url = rest[++index];
      else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectRoot = rest[++index];
      else if (arg === '--browser' && ['chromium', 'firefox', 'webkit'].includes(rest[index + 1])) browserEngine = rest[++index];
      else if (arg === '--browsers' && rest[index + 1] && !rest[index + 1].startsWith('--')) browsers = parseCsv(rest[++index], '--browsers');
      else if (arg === '--storage-state' && rest[index + 1] && !rest[index + 1].startsWith('--')) storageStatePath = rest[++index];
      else if (arg === '--save-storage-state' && rest[index + 1] && !rest[index + 1].startsWith('--')) saveStorageStatePath = rest[++index];
      else if (arg === '--allow-api-origin' && rest[index + 1] && !rest[index + 1].startsWith('--')) allowedApiOrigins.push(rest[++index]);
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputDir = rest[++index];
      else if (arg === '--trace-id' && rest[index + 1] && !rest[index + 1].startsWith('--')) traceId = validateTraceId(rest[++index]);
      else if (arg === '--timeout' && /^\d+$/.test(rest[index + 1] || '')) timeoutMs = Number(rest[++index]) * 1000;
      else throw new Error('Usage: paxi doctor website journey run|matrix --file <journey.json> --url <http://localhost:port> --confirm [--browser chromium|firefox|webkit] [--browsers chromium,firefox,webkit] [--storage-state <private-file>] [--save-storage-state <new-private-file>] [--allow-api-origin <https-origin>] [--allow-remote] [--json]');
    }
    if (!filePath || !url) throw new Error(`Website journey ${action} requires both --file and --url.`);
    if (action === 'matrix' && saveStorageStatePath) throw new Error('--save-storage-state is only supported for a single browser journey run.');
    const report = action === 'matrix'
      ? await runWebsiteJourneyMatrix({ filePath, url, browsers, projectRoot, outputDir, traceId, storageStatePath, allowedApiOrigins, confirm, allowRemote })
      : await runWebsiteJourney({ filePath, url, projectRoot, browserEngine, outputDir, timeoutMs, traceId, storageStatePath, saveStorageStatePath, allowedApiOrigins, confirm, allowRemote });
    if (json) printJson(report);
    else if (action === 'matrix') {
      console.log(`PAXI website browser matrix: ${report.status} · ${report.summary.passed}/${report.summary.requested} passed · ${report.summary.unavailable} unavailable`);
      for (const item of report.results) console.log(`  [${item.status.toUpperCase()}] ${item.engine}${item.error ? ` — ${item.error}` : ''}`);
      console.log('Browser engine results are separate simulations, not physical Android/iOS certification.');
    } else {
      console.log(`PAXI website journey: ${report.name}`);
      console.log(`Runner: ${report.runner} · ${report.executionKind}`);
      console.log(`Steps: ${report.summary.executed}/${report.summary.total} · Passed: ${report.summary.passed} · Failed: ${report.summary.failed} · Assertions: ${report.summary.assertions}`);
      console.log(`Result: ${report.journeyPassClaim ? 'PASSED (scripted assertions only)' : report.status.toUpperCase()}`);
      console.log(`Evidence: ${report.reportDirectory}`);
      if (report.traceContext.enabled) console.log(`W3C trace ID: ${report.traceContext.traceId}`);
      console.log(`Session state used: ${report.sessionStateUsed ? 'yes (external private file)' : 'no'} · saved: ${report.sessionStateExportStatus}`);
      console.log('Browser simulation only; this is not physical Android/iOS browser certification.');
    }
    const failed = action === 'matrix' ? report.status !== 'passed' : !report.journeyPassClaim;
    if (failed) process.exitCode = 1;
    return report;
  }
  throw new Error('Usage: paxi doctor website journey <example|validate|run|matrix> ...');
}

