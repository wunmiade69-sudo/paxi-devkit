// Quality commands: pixel visual regression and bounded runtime health probes.
import { comparePngFiles } from '../../doctor/visual-regression.mjs';
import { probeRuntimeEndpoint } from '../../doctor/runtime-probe.mjs';
import { printJson } from './shared.mjs';

export async function doctorVisualCommand(args = []) {
  const [action, ...rest] = args;
  if (action !== 'compare' || rest.length < 2) throw new Error('Usage: paxi doctor visual compare <baseline.png> <current.png> [--pixel-threshold 16] [--max-changed-percent 0.5] [--json]');
  let pixelThreshold = 16; let maxChangedPercent = 0.5; let json = false;
  for (let index = 2; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') json = true;
    else if (arg === '--pixel-threshold' && rest[index + 1] && /^\d+(?:\.\d+)?$/.test(rest[index + 1])) pixelThreshold = Number(rest[++index]);
    else if (arg === '--max-changed-percent' && rest[index + 1] && /^\d+(?:\.\d+)?$/.test(rest[index + 1])) maxChangedPercent = Number(rest[++index]);
    else throw new Error('Usage: paxi doctor visual compare <baseline.png> <current.png> [--pixel-threshold 16] [--max-changed-percent 0.5] [--json]');
  }
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index].startsWith('--')) { if (['--pixel-threshold','--max-changed-percent'].includes(rest[index])) index += 1; continue; }
    positional.push(rest[index]);
  }
  if (positional.length !== 2) throw new Error('Exactly two PNG paths are required: baseline and current screenshot.');
  const report = await comparePngFiles(positional[0], positional[1], { pixelThreshold, maxChangedPercent });
  if (json) printJson(report);
  else if (!report.comparable) console.log(`Visual comparison unavailable: ${report.reason}`);
  else {
    console.log(`Visual comparison ${report.passed ? 'PASSED' : 'REGRESSION'}: ${report.changedPercent}% changed pixels · ${report.changedPixels}/${report.totalPixels} · MAE ${report.meanAbsoluteError}`);
    if (!report.passed) process.exitCode = 1;
  }
  return report;
}

export async function doctorRuntimeCommand(args = []) {
  const [action, ...rest] = args;
  if (action !== 'probe') throw new Error('Usage: paxi doctor runtime probe --url <http://127.0.0.1:port/health> [--allow-remote] [--method GET|HEAD] [--timeout 8] [--json]');
  let url = null; let allowRemote = false; let method = 'GET'; let timeoutMs = 8000; let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--allow-remote') allowRemote = true;
    else if (arg === '--json') json = true;
    else if (arg === '--url' && rest[index + 1] && !rest[index + 1].startsWith('--')) url = rest[++index];
    else if (arg === '--method' && ['GET','HEAD'].includes(rest[index + 1])) method = rest[++index];
    else if (arg === '--timeout' && /^\d+$/.test(rest[index + 1] || '')) timeoutMs = Number(rest[++index]) * 1000;
    else throw new Error('Usage: paxi doctor runtime probe --url <http://127.0.0.1:port/health> [--allow-remote] [--method GET|HEAD] [--timeout 8] [--json]');
  }
  if (!url) throw new Error('Runtime probe requires --url.');
  const report = await probeRuntimeEndpoint({ url, allowRemote, method, timeoutMs });
  if (json) printJson(report);
  else {
    console.log(`Runtime probe: ${report.healthy ? 'HEALTHY' : 'UNHEALTHY'} · HTTP ${report.statusCode ?? 'no response'} · ${report.durationMs} ms`);
    console.log(`Target: ${report.target} (${report.scope})`);
    if (report.applicationHealth) console.log(`Application: ${report.applicationHealth}`);
    for (const dependency of report.dependencies || []) console.log(`  ${dependency.name}: ${dependency.status}`);
    if (report.failure) console.log(`Failure: ${report.failure}`);
    console.log('This is a bounded GET/HEAD health probe, not distributed tracing or a complete backend audit.');
  }
  if (!report.healthy) process.exitCode = 1;
  return report;
}

