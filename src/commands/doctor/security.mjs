// Security command wrapper: scans, SBOM, licenses and advanced tool adapters.
import { scanProjectSecurity, runNpmDependencyAudit } from '../../doctor/security-scan.mjs';
import { listNativeSecurityScanners, runNativeVulnerabilityScan, generateProjectSbom } from '../../doctor/security-adapters.mjs';
import { validateSbomFile, evaluateSbomLicensePolicy } from '../../doctor/sbom-policy.mjs';
import { validateSbomAgainstSchema } from '../../doctor/sbom-schema.mjs';
import { doctorAdvancedSecurityCommand } from '../../doctor/security-advanced.mjs';
import { commandExists } from '../../lib/process.mjs';
import { printJson } from './shared.mjs';

export async function doctorSecurityCommand(args = []) {
  const [action] = args;
  if (['advanced-tools', 'secrets', 'sast', 'trivy', 'contracts', 'apk', 'web', 'api-authz'].includes(action)) return doctorAdvancedSecurityCommand(args);
  const [, ...rest] = args;
  if (!['scan','npm-audit','tools','audit','sbom','sbom-validate','sbom-schema','licenses'].includes(action)) throw new Error('Usage: paxi doctor security scan|npm-audit|tools|audit|sbom|sbom-validate|sbom-schema|licenses [options]');
  let projectPath = process.cwd(); let json = false; let online = false; let confirm = false; let scanner = 'osv-scanner'; let outputPath = null; let format = 'cyclonedx-json'; let overwrite = false; let filePath = null; let sbomPath = null; let policyPath = null; let schemaPath = null; let schemaSha256 = null; let pythonCommand = null; let licenseListPath = null; let exceptionListPath = null; let licenseListSha256 = null; let exceptionListSha256 = null;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') json = true;
    else if (arg === '--online') online = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--overwrite') overwrite = true;
    else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectPath = rest[++index];
    else if (arg === '--scanner' && rest[index + 1] && !rest[index + 1].startsWith('--')) scanner = rest[++index];
    else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
    else if (arg === '--format' && rest[index + 1] && !rest[index + 1].startsWith('--')) format = rest[++index];
    else if (arg === '--file' && rest[index + 1] && !rest[index + 1].startsWith('--')) filePath = rest[++index];
    else if (arg === '--sbom' && rest[index + 1] && !rest[index + 1].startsWith('--')) sbomPath = rest[++index];
    else if (arg === '--policy' && rest[index + 1] && !rest[index + 1].startsWith('--')) policyPath = rest[++index];
    else if (arg === '--schema' && rest[index + 1] && !rest[index + 1].startsWith('--')) schemaPath = rest[++index];
    else if (arg === '--schema-sha256' && rest[index + 1] && !rest[index + 1].startsWith('--')) schemaSha256 = rest[++index];
    else if (arg === '--python' && ['python','python3'].includes(rest[index + 1])) pythonCommand = rest[++index];
    else if (arg === '--license-list' && rest[index + 1] && !rest[index + 1].startsWith('--')) licenseListPath = rest[++index];
    else if (arg === '--exception-list' && rest[index + 1] && !rest[index + 1].startsWith('--')) exceptionListPath = rest[++index];
    else if (arg === '--license-list-sha256' && rest[index + 1] && !rest[index + 1].startsWith('--')) licenseListSha256 = rest[++index];
    else if (arg === '--exception-list-sha256' && rest[index + 1] && !rest[index + 1].startsWith('--')) exceptionListSha256 = rest[++index];
    else throw new Error('Usage: paxi doctor security scan|npm-audit|tools|audit|sbom|sbom-validate|sbom-schema|licenses [options]');
  }
  if (action === 'tools') {
    if (online || confirm || overwrite || outputPath || filePath || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256 || format !== 'cyclonedx-json' || scanner !== 'osv-scanner') throw new Error('security tools only accepts --json.')
    const scanners = await listNativeSecurityScanners();
    const report = { scanners, sbom: { id: 'syft', available: await commandExists('syft'), formats: ['cyclonedx-json', 'spdx-json'] }, note: 'Tool presence only; a missing scanner is not a clean security result.' };
    if (json) printJson(report); else { for (const item of scanners) console.log(`${item.available ? '[AVAILABLE]' : '[MISSING]'} ${item.id} — ${item.description}`); console.log(`${await commandExists('syft') ? '[AVAILABLE]' : '[MISSING]'} syft — SBOM generation`); }
    return report;
  }
  if (action === 'npm-audit') {
    if (scanner !== 'osv-scanner' || outputPath || overwrite || format !== 'cyclonedx-json' || filePath || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256) throw new Error('Only --project, --online, --confirm and --json apply to npm-audit.');
    const report = await runNpmDependencyAudit({ projectPath, online, confirm });
    if (json) printJson(report);
    else console.log(`npm audit: ${report.summary.total} vulnerabilities (${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.moderate} moderate, ${report.summary.low} low).`);
    return report;
  }
  if (action === 'audit') {
    if (outputPath || overwrite || format !== 'cyclonedx-json' || filePath || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256) throw new Error('--output/--format are only valid with sbom.');
    const report = await runNativeVulnerabilityScan({ scanner, projectPath, online, confirm });
    if (json) printJson(report);
    else {
      console.log(`Native security scan: ${report.scanner} · ${report.status}`);
      console.log(`Advisory records: ${report.summary?.advisoryRecords ?? 'not parsed'} · packages: ${report.summary?.packagesScanned ?? 'unknown'} · exit: ${report.exitCode ?? 'not run'}`);
      for (const item of (report.advisories || []).slice(0, 30)) console.log(`  ${item.id} · ${item.package || 'package unknown'} · ${item.severity} — ${item.summary || ''}`);
      if (!report.complete) console.log(report.note || 'Scanner output was incomplete or not machine-readable; this is not a clean scan result.');
    }
    if (report.advisories?.length || (report.exitCode !== undefined && report.exitCode !== 0)) process.exitCode = 1;
    else if (!report.complete) process.exitCode = 2;
    return report;
  }
  if (action === 'sbom') {
    if (online || filePath || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256 || scanner !== 'osv-scanner') throw new Error('Syft SBOM generation accepts --project, --format, --output, --confirm, --overwrite and --json only.');
    if (!outputPath) throw new Error('SBOM generation requires --output <file>.');
    const report = await generateProjectSbom({ projectPath, outputPath, format, confirm, overwrite });
    if (json) printJson(report); else console.log(`SBOM: ${report.status}${report.outputPath ? ` · ${report.outputPath}` : ''} · components ${report.summary?.components ?? 'unknown'}`);
    if (!report.complete && report.status === 'tool-missing') process.exitCode = 2;
    return report;
  }
  if (action === 'sbom-validate') {
    if (!filePath || online || confirm || outputPath || overwrite || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256 || scanner !== 'osv-scanner' || format !== 'cyclonedx-json') throw new Error('Usage: paxi doctor security sbom-validate --file <sbom.json> [--json]');
    const report = await validateSbomFile({ filePath });
    if (json) printJson(report); else console.log(`SBOM validation: ${report.status} · ${report.format} · ${report.summary.components} component(s) · ${report.summary.errors} error(s) · ${report.summary.warnings} warning(s)`);
    if (report.summary.errors) process.exitCode = 1;
    return report;
  }
  if (action === 'sbom-schema') {
    if (!filePath || !schemaPath || online || confirm || outputPath || overwrite || sbomPath || policyPath || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256 || scanner !== 'osv-scanner' || format !== 'cyclonedx-json') throw new Error('Usage: paxi doctor security sbom-schema --file <sbom.json> --schema <official-local-schema.json> [--schema-sha256 <64-hex>] [--python python3] [--json]');
    const report = await validateSbomAgainstSchema({ filePath, schemaPath, schemaSha256, python: pythonCommand });
    if (json) printJson(report); else console.log(`SBOM JSON Schema validation: ${String(report.status).toUpperCase()}${report.valid === false ? ` · ${report.message || report.errors?.length || 'validation failed'}` : ''}`);
    if (report.status === 'invalid' || report.status === 'error') process.exitCode = 1;
    else if (report.status === 'tool-missing') process.exitCode = 2;
    return report;
  }
  if (action === 'licenses') {
    if (!sbomPath || !policyPath || online || confirm || outputPath || overwrite || filePath || schemaPath || schemaSha256 || pythonCommand || scanner !== 'osv-scanner' || format !== 'cyclonedx-json') throw new Error('Usage: paxi doctor security licenses --sbom <sbom.json> --policy <license-policy.json> [--license-list <licenses.json> --exception-list <exceptions.json>] [--license-list-sha256 <sha256> --exception-list-sha256 <sha256>] [--json]');
    const report = await evaluateSbomLicensePolicy({ sbomPath, policyPath, licenseListPath, exceptionListPath, licenseListSha256, exceptionListSha256 });
    if (json) printJson(report); else console.log(`SBOM license policy: ${report.status} · ${report.summary.allowed} allowed · ${report.summary.denied} denied · ${report.summary.warnings} review/unknown · ${report.summary.excepted} component exception(s)`);
    if (!report.passed) process.exitCode = 1;
    return report;
  }
  if (online || confirm || overwrite || outputPath || filePath || sbomPath || policyPath || schemaPath || schemaSha256 || pythonCommand || licenseListPath || exceptionListPath || licenseListSha256 || exceptionListSha256 || format !== 'cyclonedx-json' || scanner !== 'osv-scanner') throw new Error('--online and --confirm are only valid with security audit; SBOM options are only valid with sbom/sbom-validate/sbom-schema/licenses.');
  const report = await scanProjectSecurity(projectPath);
  if (json) printJson(report);
  else {
    console.log(`PAXI Doctor security scan: ${report.project.name}`);
    console.log(`Files: ${report.inventory.filesScanned} · Findings: ${report.summary.findings} · Critical: ${report.summary.critical} · High: ${report.summary.high} · Medium: ${report.summary.medium}`);
    console.log(`Dependency manifests: ${report.dependencies.ecosystems.map((item) => `${item.ecosystem} (${item.estimatedDirectDependencies} estimated direct, ${item.lockfilePresent ? 'lockfile present' : 'no lockfile detected'})`).join('; ') || 'none detected'}`);
    for (const item of report.findings) console.log(`  [${item.severity.toUpperCase()}] ${item.code} · ${item.file}${item.line ? `:${item.line}` : ''} — ${item.message}`);
    console.log('Read-only heuristic scan; no advisory database was queried and this is not a formal security audit.');
  }
  return report;
}

