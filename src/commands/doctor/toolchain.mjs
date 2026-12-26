// Toolchain commands: C/C++ preflight, Codex MCP bridge and reviewed patch workflow.
import { cppToolchainReport, runConfirmedCMakeBuild } from '../../doctor/cpp-toolchain.mjs';
import { runProcess, commandExists } from '../../lib/process.mjs';
import { reviewPatch, applyReviewedPatch } from '../../doctor/patch-workflow.mjs';
import { doctorFixDraftCommand } from './project.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printJson } from './shared.mjs';

export async function doctorCppCommand(args = []) {
  let projectPath = process.cwd();
  let json = false;
  let build = false;
  let confirm = false;
  let buildDir = null;
  let timeoutMs = 15 * 60 * 1000;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--build') build = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) projectPath = args[++index];
    else if (arg === '--build-dir' && args[index + 1] && !args[index + 1].startsWith('--')) buildDir = args[++index];
    else if (arg === '--timeout' && args[index + 1] && /^\d+$/.test(args[index + 1])) timeoutMs = Number(args[++index]) * 1000;
    else throw new Error('Usage: paxi doctor cpp [--project <dir>] [--json] [--build --confirm] [--build-dir <dir>] [--timeout <seconds>]');
  }
  if (timeoutMs < 1000 || timeoutMs > 60 * 60 * 1000) throw new Error('--timeout must be 1–3600 seconds.');
  const preflight = await cppToolchainReport(projectPath);
  let report = preflight;
  if (build) {
    if (!confirm) throw new Error('CMake configuration runs project-controlled code. Review the CMake files, then pass --build --confirm.');
    report = { ...preflight, buildResult: await runConfirmedCMakeBuild({ projectPath, buildDir, confirm, timeoutMs }) };
  } else if (confirm || buildDir) {
    throw new Error('--confirm and --build-dir are only valid with --build.');
  }
  if (json) printJson(report);
  else {
    console.log('PAXI Doctor C/C++ toolchain report');
    console.log(`Project: ${report.projectRoot}`);
    console.log(`Compiler: ${report.compilerAvailable ? 'available' : 'not found'}`);
    console.log(`Build definition: ${report.buildDefinitionAvailable ? 'detected' : 'not detected'}`);
    for (const tool of report.tools) console.log(`  ${tool.id}: ${tool.available ? tool.version : tool.skipped ? 'not applicable' : 'not found'}`);
    for (const warning of report.warnings) console.log(`  ! ${warning}`);
    if (report.buildResult) console.log(`CMake build: ${report.buildResult.succeeded ? 'SUCCEEDED' : 'FAILED'} (${report.buildResult.buildDirectory})`);
    else console.log('Preflight only: no compilation or project build script was executed.');
  }
  return report;
}

export async function doctorCodexCommand(args = []) {
  const action = args[0] || 'help';
  if (args.length > 1 || !['help', 'setup', 'status'].includes(action)) throw new Error('Usage: paxi doctor codex [setup|status]');
  if (!(await commandExists('codex'))) {
    const message = 'Codex CLI was not found on PATH. Install/sign in to Codex first, then run `paxi doctor codex setup`.';
    console.log(message);
    return { available: false, message };
  }
  if (action === 'help') {
    const instructions = ['PAXI exposes a small read-only MCP toolset to Codex.', 'Setup: paxi doctor codex setup', 'Manual: codex mcp add paxi-doctor -- paxi mcp', 'Verify: codex mcp list'];
    console.log(instructions.join('\n'));
    return { available: true, instructions };
  }
  if (action === 'status') {
    const result = await runProcess('codex', ['mcp', 'list'], { capture: true, tee: false, timeoutMs: 15000, maxOutputBytes: 64 * 1024 });
    console.log(result.stdout || result.stderr || `codex mcp list exited ${result.code}`);
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
  let launcher = 'paxi';
  let launcherArgs = ['mcp'];
  if (!(await commandExists('paxi'))) {
    launcher = process.execPath;
    launcherArgs = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../bin/paxi.mjs'), 'mcp'];
  }
  const result = await runProcess('codex', ['mcp', 'add', 'paxi-doctor', '--', launcher, ...launcherArgs], { capture: true, tee: false, timeoutMs: 30000, maxOutputBytes: 64 * 1024 });
  if (result.code !== 0) throw new Error(`${result.stderr || result.stdout || 'Codex MCP registration failed.'}\nIf paxi-doctor is already configured, inspect it with: codex mcp get paxi-doctor`);
  console.log(result.stdout || '✓ PAXI Doctor MCP server registered with Codex. Run `codex mcp list` to verify.');
  return { configured: true, code: result.code, stdout: result.stdout };
}


export async function doctorPatchCommand(args = []) {
  if (args[0] === 'draft') return doctorFixDraftCommand(args.slice(1));
  const [action, patchFile, ...rest] = args;
  if (!['review', 'apply'].includes(action) || !patchFile) throw new Error('Usage: paxi doctor patch <draft|review|apply> <file.patch> [options]');
  let projectPath = process.cwd(); let confirm = false; let runTests = false; let json = false; let timeoutMs = 15 * 60 * 1000;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--confirm') confirm = true;
    else if (arg === '--run-tests') runTests = true;
    else if (arg === '--json') json = true;
    else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectPath = rest[++index];
    else if (arg === '--timeout' && rest[index + 1] && /^\d+$/.test(rest[index + 1])) timeoutMs = Number(rest[++index]) * 1000;
    else throw new Error('Usage: paxi doctor patch <review|apply> <file.patch> [--project <dir>] [--confirm] [--run-tests] [--json]');
  }
  if (timeoutMs < 1000 || timeoutMs > 60 * 60 * 1000) throw new Error('--timeout must be 1–3600 seconds.');
  if (action === 'review' && (confirm || runTests)) throw new Error('--confirm and --run-tests are only valid with patch apply.');
  const report = action === 'review'
    ? await reviewPatch({ projectPath, patchFile })
    : await applyReviewedPatch({ projectPath, patchFile, confirm, runTests, timeoutMs });
  if (json) printJson(report);
  else {
    console.log(`Patch ${action}: ${report.patchFile}`);
    console.log(`Project: ${report.projectRoot}`);
    console.log(action === 'review' ? '✓ Patch passes git apply --check. No files changed.' : '✓ Patch applied as an uncommitted Git change.');
    if (report.diffStat) console.log(report.diffStat);
    if (report.tests) console.log(`Tests: ${report.tests.executed ? report.tests.passed ? 'PASSED' : 'FAILED' : 'NOT RUN'}${report.tests.note ? ` — ${report.tests.note}` : ''}`);
    console.log(report.nextStep || report.note);
  }
  return report;
}


