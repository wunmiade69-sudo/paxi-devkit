// Project intelligence commands: profile, inspect, diagnose, test and fix-draft wrappers.
import { getDoctorProfile, setDoctorPreference, setDoctorLearningMode, resetDoctorProfile, PROFILE_OPTIONS } from '../../doctor/profile.mjs';
import { learnProjectConventions, forgetLearnedProject, clearLearnedProjects } from '../../doctor/learning.mjs';
import { inspectProject, summarizeFindings } from '../../doctor/project-inspect.mjs';
import { diagnoseProject } from '../../doctor/diagnosis.mjs';
import { detectProjectTestCommand, runProjectTests } from '../../doctor/project-test-executor.mjs';
import { generateFixDraft } from '../../doctor/fix-draft.mjs';
import { printJson } from './shared.mjs';

export async function doctorProfileCommand(args = []) {
  const [action, ...rest] = args;
  if (!action || action === 'show') {
    if (rest.length) throw new Error('Usage: paxi doctor profile [show|set <key> <value>|learn [--project <dir>]|forget [--project <dir>]|clear-learning --confirm|learning <explicit|off>|reset --confirm]');
    const profile = await getDoctorProfile();
    console.log('PAXI Doctor developer profile');
    console.log(`Learning mode: ${profile.learningMode} (preferences are stored locally)`);
    for (const [key, value] of Object.entries(profile.preferences)) console.log(`  ${key}: ${Array.isArray(value) ? value.join(', ') || '(not set)' : value}`);
    console.log(`Learned project profiles: ${profile.learnedProjects?.length || 0} (stored locally; source code is not stored).`);
    console.log('Learning occurs only when you explicitly run `paxi doctor profile learn --project <dir>`.');
    return profile;
  }
  if (action === 'set') {
    if (rest.length < 2) throw new Error(`Usage: paxi doctor profile set <${Object.keys(PROFILE_OPTIONS).join('|')}> <value>`);
    const [key, ...valueParts] = rest;
    const profile = await setDoctorPreference(key, valueParts.join(' '));
    console.log(`✓ Saved local Doctor preference: ${key}.`);
    return profile;
  }
  if (action === 'learn') {
    let projectPath = process.cwd();
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectPath = rest[++index];
      else throw new Error('Usage: paxi doctor profile learn [--project <directory>]');
    }
    const learned = await learnProjectConventions(projectPath);
    console.log(`✓ Learned project conventions for ${learned.projectName} from ${learned.conventions.sampleFiles} source files. No source code was saved.`);
    return learned;
  }
  if (action === 'forget') {
    let projectPath = process.cwd();
    if (rest.length === 2 && rest[0] === '--project' && rest[1]) projectPath = rest[1];
    else if (rest.length) throw new Error('Usage: paxi doctor profile forget [--project <directory>]');
    const removed = await forgetLearnedProject(projectPath);
    console.log(removed ? '✓ Learned project profile removed.' : 'No learned profile was found for this project.');
    return { removed };
  }
  if (action === 'clear-learning') {
    if (rest.length !== 1 || rest[0] !== '--confirm') throw new Error('Clear all learned project profiles with: paxi doctor profile clear-learning --confirm');
    await clearLearnedProjects();
    console.log('✓ All learned project profiles cleared.');
    return { cleared: true };
  }
  if (action === 'learning') {
    if (rest.length !== 1) throw new Error('Usage: paxi doctor profile learning <explicit|off>');
    const profile = await setDoctorLearningMode(rest[0]);
    console.log(`✓ Doctor profile learning mode set to ${rest[0]}.`);
    return profile;
  }
  if (action === 'reset') {
    if (rest.length !== 1 || rest[0] !== '--confirm') throw new Error('Resetting the Doctor profile requires: paxi doctor profile reset --confirm');
    const profile = await resetDoctorProfile();
    console.log('✓ Developer preferences reset to defaults.');
    return profile;
  }
  throw new Error('Usage: paxi doctor profile [show|set <key> <value>|learn [--project <dir>]|forget [--project <dir>]|clear-learning --confirm|learning <explicit|off>|reset --confirm]');
}

export async function doctorInspectCommand(args = []) {
  let projectPath = process.cwd();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') json = true;
    else if (arg === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) projectPath = args[++index];
    else throw new Error('Usage: paxi doctor inspect [--project <directory>] [--json]');
  }
  const report = await inspectProject(projectPath);
  if (json) return printJson(report);
  console.log(`PAXI Doctor project inspection: ${report.project.name}`);
  console.log(`Root: ${report.project.root}`);
  console.log(`Primary existing DevKit detector: ${report.project.primaryFramework} (${report.project.detectionConfidence} confidence)`);
  console.log(`Technologies: ${report.technologies.languages.join(', ') || 'not identified'}`);
  console.log(`Frameworks: ${report.technologies.frameworks.join(', ') || 'none identified'}`);
  console.log(`Project types: ${report.technologies.categories.join(', ') || 'not determined'}`);
  console.log(`Files inspected: ${report.inventory.filesInspected}${report.inventory.truncated ? ' (scan limit reached)' : ''}`);
  const counts = summarizeFindings(report.findings);
  console.log(`Findings: ${report.findings.length} (${counts.warning || 0} warning, ${counts.info || 0} recommendation)`);
  for (const finding of report.findings) {
    console.log(`\n[${finding.severity.toUpperCase()}] ${finding.message}`);
    console.log(`  Recommendation: ${finding.recommendation}`);
  }
  console.log('\nRead-only inspection: no project scripts were executed and no source files were changed.');
  return report;
}


export async function doctorDiagnoseCommand(args = []) {
  let projectPath = process.cwd();
  let logPath = null;
  let useAi = false;
  let allowRemote = false;
  let includeProfile = true;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--ai') useAi = true;
    else if (arg === '--allow-remote') allowRemote = true;
    else if (arg === '--no-profile') includeProfile = false;
    else if (arg === '--json') json = true;
    else if (arg === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) projectPath = args[++index];
    else if (arg === '--log' && args[index + 1] && !args[index + 1].startsWith('--')) logPath = args[++index];
    else throw new Error('Usage: paxi doctor diagnose [--project <dir>] [--log <sanitized-build.log>] [--ai] [--allow-remote] [--no-profile] [--json]');
  }
  const report = await diagnoseProject({ projectPath, logPath });
  if (useAi) {
    const context = {
      project: report.project,
      summary: report.summary,
      evidence: report.evidence,
      findings: report.findings,
      testPlan: report.testPlan ? { id: report.testPlan.id, preview: report.testPlan.preview } : null,
      limitations: report.limitations
    };
    const { aiAsk } = await import('../ai.mjs');
    const result = await aiAsk(
      `Diagnose this PAXI Doctor evidence report. Give the most likely causes ranked by confidence, cite the evidence codes/snippets, separate confirmed observations from hypotheses, and list the smallest safe verification steps before suggesting any code change. Do not claim tests or builds were executed.\n\n${JSON.stringify(context, null, 2)}`,
      { role: 'auto', task: 'diagnose build, test and compiler failures from evidence', allowRemote, includeProfile, projectPath, print: false }
    );
    report.aiAnalysis = { ...result.routeSelection, answer: result.answer };
  }
  if (json) printJson(report);
  else {
    console.log(`PAXI Doctor diagnosis: ${report.project.name}`);
    console.log(`Project: ${report.project.languages.join(', ') || 'technology not identified'} · ${report.project.frameworks.join(', ') || 'no framework marker'}`);
    console.log(`Findings: ${report.summary.findings} · Errors: ${report.summary.errors} · Warnings: ${report.summary.warnings} · Confidence: ${report.summary.confidence}`);
    if (report.evidence.logProvided) console.log(`Evidence log: ${report.evidence.logFileName} (${report.evidence.logBytes} bytes)${report.evidence.secretsRedacted ? ' · possible secrets redacted' : ''}`);
    if (report.testPlan) console.log(`Suggested tests: ${report.testPlan.preview}`);
    for (const finding of report.findings) {
      console.log(`\n[${finding.severity.toUpperCase()} · ${finding.confidence}] ${finding.code}: ${finding.title}`);
      if (finding.evidence) console.log(`  Evidence: ${finding.evidence}`);
      console.log(`  Next: ${finding.recommendation}`);
    }
    if (report.aiAnalysis) {
      console.log(`\nAI route: ${report.aiAnalysis.provider} / ${report.aiAnalysis.model} (${report.aiAnalysis.role})`);
      console.log(report.aiAnalysis.answer);
    }
    console.log('\nNo build/test command or source modification was performed by diagnose. Use `paxi doctor test --confirm` to run the detected test command.');
  }
  return report;
}

export async function doctorTestCommand(args = []) {
  let projectPath = process.cwd();
  let confirm = false;
  let timeoutMs = 15 * 60 * 1000;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--confirm') confirm = true;
    else if (arg === '--json') json = true;
    else if (arg === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) projectPath = args[++index];
    else if (arg === '--timeout' && args[index + 1] && /^\d+$/.test(args[index + 1])) timeoutMs = Number(args[++index]) * 1000;
    else throw new Error('Usage: paxi doctor test [--project <dir>] [--confirm] [--timeout <seconds>] [--json]');
  }
  if (timeoutMs < 1000 || timeoutMs > 60 * 60 * 1000) throw new Error('--timeout must be 1–3600 seconds.');
  if (!confirm) {
    const plan = await detectProjectTestCommand(projectPath);
    const report = { executed: false, status: plan ? plan.available === false ? 'tool-missing' : 'planned-not-executed' : 'not-available', plan, note: 'No project code was executed. Running a detected test command requires --confirm because test scripts are project-controlled code.' };
    if (json) printJson(report);
    else console.log(`${report.status}: ${plan ? `${plan.command} ${plan.args.join(' ')} — ${plan.reason}` : 'No supported conventional test command detected.'}\nRun with --confirm only after reviewing the command.`);
    return report;
  }
  const report = await runProjectTests({ projectPath, confirm, timeoutMs });
  if (json) printJson(report);
  else {
    console.log(`PAXI Doctor test run: ${report.status.toUpperCase()}`);
    if (report.plan) console.log(`Command: ${report.plan.command} ${report.plan.args.join(' ')}`);
    if (report.durationMs !== undefined) console.log(`Duration: ${(report.durationMs / 1000).toFixed(1)} seconds`);
    if (report.output?.stdout) console.log(report.output.stdout.slice(-12000));
    if (report.output?.stderr) console.error(report.output.stderr.slice(-12000));
    if (report.note) console.log(report.note);
  }
  if (report.executed && !report.passed) process.exitCode = report.status === 'timed-out' ? 16 : 13;
  return report;
}

export async function doctorFixDraftCommand(args = []) {
  let projectPath = process.cwd();
  let description = null;
  let files = [];
  let allowRemote = false;
  let includeProfile = false;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--allow-remote') allowRemote = true;
    else if (arg === '--no-profile') includeProfile = false;
    else if (arg === '--with-profile') includeProfile = true;
    else if (arg === '--json') json = true;
    else if (arg === '--project' && args[index + 1] && !args[index + 1].startsWith('--')) projectPath = args[++index];
    else if (arg === '--description' && args[index + 1] && !args[index + 1].startsWith('--')) description = args[++index];
    else if (arg === '--files' && args[index + 1] && !args[index + 1].startsWith('--')) files = args[++index].split(',').map((item) => item.trim()).filter(Boolean);
    else throw new Error('Usage: paxi doctor patch draft --description "..." --files src/file.js,src/other.ts [--project <dir>] [--allow-remote] [--with-profile] [--json]');
  }
  if (!description || !files.length) throw new Error('Patch drafting requires --description and 1–8 exact paths in --files.');
  const report = await generateFixDraft({ projectPath, description, files, allowRemote, includeProfile });
  if (json) printJson(report);
  else {
    console.log('PAXI Doctor generated a patch draft.');
    console.log(`AI route: ${report.provider} / ${report.model} (${report.routeSelection.role})`);
    console.log(`Files: ${report.selectedFiles.map((item) => item.path).join(', ')}`);
    console.log(`Patch: ${report.patchFile}`);
    console.log(report.diffStat);
    console.log(report.note);
    for (const next of report.nextSteps) console.log(`  ${next}`);
  }
  return report;
}


