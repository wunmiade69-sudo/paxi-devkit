// Android commands: journeys, vision analysis and safe exploration wrappers.
import { proposeAndroidSelectors, writeAndroidJourneyFromSelector } from '../../doctor/android-selector-proposals.mjs';
import { writeJourneyDraft } from '../../doctor/journey-draft.mjs';
import { runAndroidJourney, journeyExample, loadJourneyFile } from '../../doctor/android-journey.mjs';
import { analyzeScreenshot } from '../../doctor/vision.mjs';
import { runAndroidSafeExploration } from '../../doctor/android-explore.mjs';
import { printJson } from './shared.mjs';

export async function doctorJourneyCommand(args = []) {
  const [action, ...rest] = args;
  if (action === 'selectors') {
    let hierarchyPath = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === '--json') json = true;
      else if (rest[index] === '--hierarchy' && rest[index + 1] && !rest[index + 1].startsWith('--')) hierarchyPath = rest[++index];
      else throw new Error('Usage: paxi doctor journey selectors --hierarchy <uiautomator.xml> [--json]');
    }
    if (!hierarchyPath) throw new Error('Selector proposals require --hierarchy <uiautomator.xml>.');
    const report = await proposeAndroidSelectors({ hierarchyPath });
    if (json) printJson(report);
    else {
      console.log(`Android selector proposals: ${report.proposals.length} resource-ID candidate(s)`);
      for (const item of report.proposals) console.log(`  #${item.index} [${item.confidence}] ${item.selector.resourceId} · ${item.rationale}`);
      console.log(`Nodes without stable resource IDs: ${report.hierarchy.nodesWithoutResourceId}. No visible labels or content descriptions were retained.`);
      console.log('Review the target screen and selector before generating a journey.');
    }
    return report;
  }
  if (action === 'from-hierarchy') {
    let hierarchyPath = null; let packageId = null; let candidateIndex = null; let outputPath = null; let confirm = false; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--confirm') confirm = true;
      else if (arg === '--json') json = true;
      else if (arg === '--hierarchy' && rest[index + 1] && !rest[index + 1].startsWith('--')) hierarchyPath = rest[++index];
      else if (arg === '--package' && rest[index + 1] && !rest[index + 1].startsWith('--')) packageId = rest[++index];
      else if (arg === '--candidate' && /^\d+$/.test(rest[index + 1] || '')) candidateIndex = Number(rest[++index]);
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputPath = rest[++index];
      else throw new Error('Usage: paxi doctor journey from-hierarchy --hierarchy <uiautomator.xml> --package <application.id> --candidate <number> --output <journey.json> --confirm [--json]');
    }
    const report = await writeAndroidJourneyFromSelector({ hierarchyPath, packageId, candidateIndex, outputPath, confirm });
    if (json) printJson(report);
    else console.log(`✓ Selector-based Android journey draft written to ${report.output}. Review the target state and add defect-specific setup/actions before running.`);
    return report;
  }
  if (action === 'draft') {
    let goal = null; let output = 'paxi-journey-draft.json'; let name = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--json') json = true;
      else if (arg === '--goal' && rest[index + 1] && !rest[index + 1].startsWith('--')) goal = rest[++index];
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) output = rest[++index];
      else if (arg === '--name' && rest[index + 1] && !rest[index + 1].startsWith('--')) name = rest[++index];
      else throw new Error('Usage: paxi doctor journey draft --goal "tap Settings, then verify About is visible" [--name <name>] [--output <journey.json>] [--json]');
    }
    if (!goal) throw new Error('Journey draft requires a plain-language --goal.');
    const report = await writeJourneyDraft(goal, output, { name });
    if (json) printJson(report);
    else {
      console.log(`✓ Journey draft created: ${report.outputPath}`);
      console.log(`Steps: ${report.journey.steps.length} · unresolved instructions: ${report.unresolvedInstructions.length}`);
      console.log('Review every exact text selector and action before running. This draft does not execute anything.');
      for (const assumption of report.assumptions) console.log(`  ! ${assumption}`);
    }
    return report;
  }
  if (action === 'example') {
    if (rest.length) throw new Error('Usage: paxi doctor journey example');
    printJson(journeyExample());
    return journeyExample();
  }
  if (action === 'validate') {
    const file = rest.find((item) => !item.startsWith('--'));
    const json = rest.includes('--json');
    if (!file || rest.some((item) => item.startsWith('--') && item !== '--json')) throw new Error('Usage: paxi doctor journey validate <journey.json> [--json]');
    const journey = await loadJourneyFile(file);
    const report = { valid: true, name: journey.name, steps: journey.steps.length, actions: journey.steps.reduce((acc, step) => { acc[step.type] = (acc[step.type] || 0) + 1; return acc; }, {}) };
    if (json) printJson(report);
    else console.log(`✓ Journey '${report.name}' is valid (${report.steps} steps).`);
    return report;
  }
  if (action === 'run') {
    let filePath = null; let packageId = null; let deviceId = null; let launch = false; let outputDir = null; let json = false; let timeoutMs = 10 * 60 * 1000;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--json') json = true;
      else if (arg === '--launch') launch = true;
      else if (arg === '--file' && rest[index + 1] && !rest[index + 1].startsWith('--')) filePath = rest[++index];
      else if (arg === '--package' && rest[index + 1] && !rest[index + 1].startsWith('--')) packageId = rest[++index];
      else if (arg === '--device' && rest[index + 1] && !rest[index + 1].startsWith('--')) deviceId = rest[++index];
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputDir = rest[++index];
      else if (arg === '--timeout' && rest[index + 1] && /^\d+$/.test(rest[index + 1])) timeoutMs = Number(rest[++index]) * 1000;
      else throw new Error('Usage: paxi doctor journey run --file <journey.json> --package <application.id> [--device <serial>] [--launch] [--output <dir>] [--timeout <seconds>] [--json]');
    }
    if (!filePath || !packageId) throw new Error('Journey run requires both --file <journey.json> and --package <application.id>.');
    const report = await runAndroidJourney({ filePath, packageId, deviceId, launch, outputDir, timeoutMs });
    if (json) printJson(report);
    else {
      console.log(`PAXI Android journey: ${report.journey.name}`);
      console.log(`Run: ${report.runId} · ${report.executionKind}`);
      console.log(`Steps: ${report.summary.executed}/${report.summary.steps} · Passed: ${report.summary.passed} · Failed: ${report.summary.failed}`);
      console.log(`Assertions: ${report.summary.assertions} · Issues: ${report.summary.issues}`);
      console.log(`Journey result: ${report.journeyPassClaim ? 'PASSED (scripted assertions only)' : report.status.toUpperCase()}`);
      console.log(`Evidence: ${report.reportDirectory}`);
      console.log(`Report: ${report.reportPath}`);
      console.log('No device-wide pass or certification is implied. Review screenshots before sharing.');
    }
    return report;
  }
  throw new Error('Usage: paxi doctor journey <example|draft|validate|run|selectors --hierarchy <xml>|from-hierarchy --hierarchy <xml> ...>');
}

export async function doctorVisionCommand(args = []) {
  const [action, imagePath, ...rest] = args;
  if (action !== 'analyze' || !imagePath) throw new Error('Usage: paxi doctor vision analyze <screenshot.png|jpg|webp> [--allow-remote] [--with-profile] [--project <dir>] [--json]');
  let allowRemote = false; let includeProfile = false; let projectPath = process.cwd(); let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--allow-remote') allowRemote = true;
    else if (arg === '--with-profile') includeProfile = true;
    else if (arg === '--json') json = true;
    else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectPath = rest[++index];
    else throw new Error('Usage: paxi doctor vision analyze <screenshot> [--allow-remote] [--with-profile] [--project <dir>] [--json]');
  }
  const report = await analyzeScreenshot(imagePath, { allowRemote, includeProfile, projectPath });
  if (json) printJson(report);
  else {
    console.log(`PAXI Doctor Vision (${report.providerMode}) · ${report.image.format.toUpperCase()} ${report.image.width || '?'}x${report.image.height || '?'}`);
    console.log(report.analysis);
    for (const limitation of report.limitations) console.log(`
! ${limitation}`);
  }
  return report;
}

export async function doctorExploreCommand(args = []) {
  let packageId = null; let deviceId = null; let launch = false; let confirm = false; let outputDir = null; let maxActions = 5; let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--launch') launch = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--json') json = true;
    else if (arg === '--package' && args[index + 1] && !args[index + 1].startsWith('--')) packageId = args[++index];
    else if (arg === '--device' && args[index + 1] && !args[index + 1].startsWith('--')) deviceId = args[++index];
    else if (arg === '--output' && args[index + 1] && !args[index + 1].startsWith('--')) outputDir = args[++index];
    else if (arg === '--max-actions' && args[index + 1] && /^\d+$/.test(args[index + 1])) maxActions = Number(args[++index]);
    else throw new Error('Usage: paxi doctor explore --package <application.id> --confirm [--launch] [--device <serial>] [--max-actions 1-8] [--output <dir>] [--json]');
  }
  if (!packageId) throw new Error('Android exploration requires --package <application.id>.');
  const report = await runAndroidSafeExploration({ packageId, deviceId, launch, confirm, maxActions, outputDir });
  if (json) printJson(report);
  else {
    console.log(`PAXI safe Android exploration: ${report.runId} · ${report.executionKind}`);
    console.log(`Navigation candidates: ${report.summary.navigationCandidates} · Screenshots: ${report.summary.screensCaptured} · New navigation states: ${report.summary.changedScreens}`);
    console.log(`Evidence: ${report.reportDirectory}`);
    console.log('Only allowlisted navigation controls were tapped. No app-wide pass or coverage claim is made.');
  }
  return report;
}

