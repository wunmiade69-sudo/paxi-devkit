import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'bin', 'paxi.mjs');

function runPaxi(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30000 });
  return { code: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

test('paxi build --help prints focused usage instead of failing', () => {
  const { code, out } = runPaxi('build', '--help');
  assert.equal(code, 0);
  assert.match(out, /Usage: paxi build \[options\]/);
  assert.match(out, /--platform android\|ios\|windows/);
});

test('paxi build --debug --help is accepted mid-parse', () => {
  const { code, out } = runPaxi('build', '--debug', '-h');
  assert.equal(code, 0);
  assert.match(out, /Usage: paxi build \[options\]/);
});

test('paxi doctor subcommands accept --help with doctor usage', () => {
  const { code, out } = runPaxi('doctor', 'inspect', '--help');
  assert.equal(code, 0);
  assert.match(out, /Usage: paxi doctor/);
  assert.match(out, /Subcommands:/);
});

test('paxi <command> --help works for delegated commands', () => {
  for (const [command, expected] of [['git', /Usage: paxi git/], ['plugin', /Usage: paxi plugin/], ['test', /Usage: paxi test/], ['config', /Usage: paxi config/]]) {
    const { code, out } = runPaxi(command, '--help');
    assert.equal(code, 0, `paxi ${command} --help should exit 0`);
    assert.match(out, expected);
  }
});

test('doctor journey run rejects copy-pasted visual flags with usage, not a ReferenceError', () => {
  const { code, out } = runPaxi('doctor', 'journey', 'run', '--file', 'x.json', '--package', 'com.y', '--baseline-dir', 'z');
  assert.notEqual(code, 0);
  assert.match(out, /Usage: paxi doctor journey run/);
  assert.doesNotMatch(out, /is not defined/);
});

test('unknown commands still fail with guidance', () => {
  const { code, out } = runPaxi('definitely-not-a-command');
  assert.notEqual(code, 0);
  assert.match(out, /Unknown command/);
});
