// Device Lab command wrapper: browser viewport runs, Android snapshots, history and presets.
import { DEVICE_PROFILES, DEVICE_CONDITIONS, listLabPresets, saveLabPreset, deleteLabPreset, buildLabPlan } from '../../doctor/device-lab.mjs';
import { runAndroidDeviceLab, listAndroidDevices } from '../../doctor/android-lab.mjs';
import { compareLabRuns, listLabRuns } from '../../doctor/lab-history.mjs';
import { runWebsiteDeviceLab } from '../../doctor/website-lab.mjs';
import { validateTraceId } from '../../doctor/trace-context.mjs';
import { printJson, parseCsv } from './shared.mjs';

export async function doctorLabCommand(args = []) {
  const [action, ...rest] = args;
  if (action === 'android-devices') {
    const devices = await listAndroidDevices();
    printJson(devices);
    return devices;
  }
  if (action === 'android') {
    let packageId = null; let deviceId = null; let launch = false; let conditions = []; let outputDir = null; let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--launch') launch = true;
      else if (arg === '--json') json = true;
      else if (arg === '--package' && rest[index + 1] && !rest[index + 1].startsWith('--')) packageId = rest[++index];
      else if (arg === '--device' && rest[index + 1] && !rest[index + 1].startsWith('--')) deviceId = rest[++index];
      else if (arg === '--conditions' && rest[index + 1] && !rest[index + 1].startsWith('--')) conditions = parseCsv(rest[++index], '--conditions');
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputDir = rest[++index];
      else throw new Error('Usage: paxi doctor lab android [--package <application.id>] [--device <serial>] [--launch] [--conditions font,landscape,dark,keyboard,zoom,offline] [--output <dir>] [--json]');
    }
    const report = await runAndroidDeviceLab({ packageId, deviceId, launch, conditions, outputDir });
    if (json) printJson(report);
    else {
      console.log(`Android Device Lab: ${report.device.model} (${report.device.type})`);
      console.log(`Android ${report.device.androidRelease} · API ${report.device.sdk} · ${report.device.resolution ? `${report.device.resolution.width}x${report.device.resolution.height}` : 'unknown resolution'}`);
      console.log(`Detected viewport profile: ${report.device.detectedProfile.id} (${report.device.detectedProfile.confidence})`);
      console.log(`Screenshot: ${report.evidence.screenshot.path}`);
      console.log(`Sanitized UI hierarchy: ${report.evidence.hierarchy.captured ? report.evidence.hierarchy.path : report.evidence.hierarchy.reason}`);
      console.log(`Report: ${report.reportPath}`);
      console.log('Real device/emulator snapshot captured. Selected conditions are observed, not changed automatically.');
    }
    return report;
  }
  if (action === 'history') {
    const history = await listLabRuns();
    printJson(history);
    return history;
  }
  if (action === 'compare') {
    const ids = rest.filter((value) => !value.startsWith('--'));
    const json = rest.includes('--json');
    if (ids.length !== 2 || rest.some((value) => value.startsWith('--') && value !== '--json')) throw new Error('Usage: paxi doctor lab compare <before-run-id> <after-run-id> [--json]');
    const comparison = await compareLabRuns(ids[0], ids[1]);
    if (json) printJson(comparison);
    else {
      if (!comparison.comparable) console.log(`Runs cannot be compared: ${comparison.reason}`);
      else if (['browser-viewport-results', 'browser-semantic-journey-results'].includes(comparison.comparisonKind)) {
        console.log(`${comparison.comparisonKind === 'browser-semantic-journey-results' ? 'Website journey' : 'Device Lab'} comparison: ${ids[0]} → ${ids[1]}`);
        console.log(`Improved: ${comparison.summary.improvedCases} · Regressed: ${comparison.summary.regressedCases} · Changed cases: ${comparison.summary.changedCases}`);
        if (comparison.summary.visualComparisons !== undefined) console.log(`Pixel comparisons: ${comparison.summary.visualComparisons} · Visual regressions: ${comparison.summary.visualRegressions}`);
        for (const item of comparison.cases) console.log(`  ${item.id}: ${item.beforeStatus || '—'} → ${item.afterStatus || '—'} (+${item.introducedIssues?.join(',') || 'none'} / -${item.resolvedIssues?.join(',') || 'none'})${item.visualComparison?.comparable ? ` · ${item.visualComparison.changedPercent}% pixels changed` : ''}`);
      } else {
        console.log(`Android snapshot comparison: ${ids[0]} → ${ids[1]}`);
        console.log(`Changed fields: ${comparison.changes.length}`);
        for (const item of comparison.changes) console.log(`  ${item.field}: ${JSON.stringify(item.before)} → ${JSON.stringify(item.after)}`);
      }
      console.log(comparison.limitation || '');
    }
    return comparison;
  }
  if (action === 'run') {
    let url = null; let projectRoot = process.cwd(); let profiles = ['standard']; let conditions = []; let outputDir = null; let baselineDir = null; let updateBaseline = false; let confirm = false; let json = false; let timeoutMs = 15000; let visualPixelThreshold = 16; let visualMaxChangedPercent = 0.5; let traceId = null; let routes = [];
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--json') json = true;
      else if (arg === '--update-baseline') updateBaseline = true;
      else if (arg === '--confirm') confirm = true;
      else if (arg === '--trace-id' && rest[index + 1] && !rest[index + 1].startsWith('--')) traceId = validateTraceId(rest[++index]);
      else if (arg === '--route' && rest[index + 1] && !rest[index + 1].startsWith('--')) routes.push(rest[++index]);
      else if (arg === '--url' && rest[index + 1] && !rest[index + 1].startsWith('--')) url = rest[++index];
      else if (arg === '--project' && rest[index + 1] && !rest[index + 1].startsWith('--')) projectRoot = rest[++index];
      else if (arg === '--profiles' && rest[index + 1] && !rest[index + 1].startsWith('--')) profiles = parseCsv(rest[++index], '--profiles');
      else if (arg === '--conditions' && rest[index + 1] && !rest[index + 1].startsWith('--')) conditions = parseCsv(rest[++index], '--conditions');
      else if (arg === '--output' && rest[index + 1] && !rest[index + 1].startsWith('--')) outputDir = rest[++index];
      else if (arg === '--baseline-dir' && rest[index + 1] && !rest[index + 1].startsWith('--')) baselineDir = rest[++index];
      else if (arg === '--pixel-threshold' && /^\d+(?:\.\d+)?$/.test(rest[index + 1] || '')) visualPixelThreshold = Number(rest[++index]);
      else if (arg === '--max-changed-percent' && /^\d+(?:\.\d+)?$/.test(rest[index + 1] || '')) visualMaxChangedPercent = Number(rest[++index]);
      else if (arg === '--timeout' && rest[index + 1] && /^\d+$/.test(rest[index + 1])) timeoutMs = Number(rest[++index]) * 1000;
      else throw new Error('Usage: paxi doctor lab run --url <http://localhost:port> [--project <dir>] [--profiles compact,standard] [--conditions font,landscape,dark,keyboard,zoom,offline] [--baseline-dir <dir>] [--update-baseline --confirm] [--pixel-threshold 16] [--max-changed-percent 0.5] [--trace-id <32-hex>] [--route <same-origin-path> ...] [--output <dir>] [--timeout <seconds>] [--json]');
    }
    if (!url) throw new Error('Device Lab browser run requires --url. Start your site yourself, then pass its local or public URL.');
    if (confirm && !updateBaseline) throw new Error('--confirm is only valid together with --update-baseline.');
    const report = await runWebsiteDeviceLab({ url, projectRoot, profiles, conditions, outputDir, baselineDir, updateBaseline, confirmBaselineUpdate: confirm, visualPixelThreshold, visualMaxChangedPercent, timeoutMs, traceId, routes });
    if (json) printJson(report);
    else {
      console.log(`Device Lab browser run: ${report.runId}`);
      console.log(`Target: ${report.targetUrl}`);
      console.log(`Simulated cases: ${report.summary.total} | Passed: ${report.summary.passed} | Review: ${report.summary.review} | Failed: ${report.summary.failed}`);
      console.log(`Evidence: ${report.reportDirectory}`);
      if (report.traceContext?.enabled) console.log(`W3C trace ID: ${report.traceContext.traceId} · ${report.traceContext.scope}`);
      if (report.visualBaseline) console.log(`Visual baseline: ${report.visualBaseline.updated ? 'updated' : `compared (max ${report.visualBaseline.maxChangedPercent}% changed pixels)`} · ${report.visualBaseline.directory}`);
      console.log('This is browser viewport simulation, not a physical-device test.');
    }
    return report;
  }
  if (action === 'profiles') {
    printJson(DEVICE_PROFILES);
    return DEVICE_PROFILES;
  }
  if (action === 'conditions') {
    printJson(DEVICE_CONDITIONS);
    return DEVICE_CONDITIONS;
  }
  if (action === 'presets') {
    const presets = await listLabPresets();
    printJson(presets);
    return presets;
  }
  if (action === 'show') {
    if (rest.length !== 1) throw new Error('Usage: paxi doctor lab show <preset-name>');
    const presets = await listLabPresets();
    const preset = presets.find((item) => item.name.toLowerCase() === rest[0].toLowerCase());
    if (!preset) throw new Error(`Device Lab preset not found: ${rest[0]}`);
    printJson(preset);
    return preset;
  }
  if (action === 'delete') {
    if (rest.length !== 2 || rest[1] !== '--confirm') throw new Error('Usage: paxi doctor lab delete <preset-name> --confirm');
    const deleted = await deleteLabPreset(rest[0]);
    if (!deleted) throw new Error(`Device Lab preset not found: ${rest[0]}`);
    console.log(`✓ Deleted Device Lab preset '${rest[0]}'.`);
    return { deleted: true, name: rest[0] };
  }
  if (action === 'plan') {
    let profiles = ['standard'];
    let conditions = [];
    let saveName = null;
    let presetName = null;
    let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--profiles' && rest[index + 1] && !rest[index + 1].startsWith('--')) profiles = parseCsv(rest[++index], '--profiles');
      else if (arg === '--conditions' && rest[index + 1] && !rest[index + 1].startsWith('--')) conditions = parseCsv(rest[++index], '--conditions');
      else if (arg === '--save' && rest[index + 1] && !rest[index + 1].startsWith('--')) saveName = rest[++index];
      else if (arg === '--preset' && rest[index + 1] && !rest[index + 1].startsWith('--')) presetName = rest[++index];
      else if (arg === '--json') json = true;
      else throw new Error('Usage: paxi doctor lab plan [--profiles compact,standard] [--conditions font,landscape] [--preset <name>] [--save <name>] [--json]');
    }
    if (presetName) {
      const presets = await listLabPresets();
      const preset = presets.find((item) => item.name.toLowerCase() === presetName.toLowerCase());
      if (!preset) throw new Error(`Device Lab preset not found: ${presetName}`);
      profiles = preset.profiles;
      conditions = preset.conditions;
    }
    const plan = buildLabPlan({ profiles, conditions, presetName });
    if (saveName) {
      await saveLabPreset({ name: saveName, profiles, conditions });
      plan.savedAs = saveName;
    }
    if (json) printJson(plan);
    else {
      console.log(`Device Lab plan${plan.savedAs ? ` saved as '${plan.savedAs}'` : ''}`);
      console.log(`Profiles: ${plan.profiles.map((item) => `${item.id} (${item.label})`).join(', ')}`);
      console.log(`Conditions: ${plan.conditions.map((item) => `${item.id} (${item.description})`).join(', ') || 'default conditions only'}`);
      console.log(`Planned cases: ${plan.plannedCases}`);
      console.log('Status: PLANNED — not executed; no pass/fail result or device evidence has been created.');
      console.log(plan.note);
    }
    return plan;
  }
  throw new Error('Usage: paxi doctor lab <profiles|conditions|plan|presets|show|delete|run|android|android-devices|history|compare>');
}
