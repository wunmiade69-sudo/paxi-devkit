import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-ai-repl-'));
process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
process.env.XDG_DATA_HOME = path.join(temp, 'data');

const cli = path.join(process.cwd(), 'bin', 'paxi.mjs');

function spawnCli(args, input = '', envOverrides = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...envOverrides },
    timeout: 30000,
  });
}

// Clean up known env vars that could interfere
for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY',
  'BAILIAN_API_KEY', 'DASHSCOPE_API_KEY', 'MOONSHOT_API_KEY', 'ZHIPUAI_API_KEY',
  'PAXI_AI_API_KEY', 'PAXI_AI_VAULT_PASSPHRASE']) {
  delete process.env[k];
}

test('paxi ai status --json returns valid JSON with mode build by default', () => {
  const result = spawnCli(['ai', 'status', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.mode, 'build');
  assert.equal(data.aiMode, 'off');
  assert.equal(data.activeRoute, 'not configured');
});

test('paxi ai mode show --json returns build mode', () => {
  const result = spawnCli(['ai', 'mode', 'show', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.mode, 'build');
});

test('paxi ai mode plan --json sets plan mode', () => {
  const result = spawnCli(['ai', 'mode', 'plan', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.mode, 'plan');
});

test('paxi ai connect providers --json lists providers', () => {
  const result = spawnCli(['ai', 'connect', 'providers', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.providers));
  assert.ok(data.providers.some((p) => p.id === 'openai'));
  assert.ok(data.providers.some((p) => p.id === 'ollama'));
});

test('paxi ai connect rejects curl command with exact error', () => {
  const result = spawnCli(['ai', 'connect', "curl https://api.openai.com/v1 -H 'Authorization: Bearer x'"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Enter a provider ID only \(e\.g\. google\), not a curl command\./);
});

test('paxi ai connect rejects URL in provider ID', () => {
  const result = spawnCli(['ai', 'connect', 'https://api.openai.com/v1']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Enter a provider ID only/);
});

test('paxi ai connect --key-env missing env var gives clear error', () => {
  const result = spawnCli(['ai', 'connect', 'openai', '--key-env', 'NONEXISTENT_KEY_12345']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Environment variable NONEXISTENT_KEY_12345 is not set/);
});

test('paxi ai keys status --json returns key status', () => {
  const result = spawnCli(['ai', 'keys', 'status', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.keys));
  assert.ok(data.vault !== undefined);
});

test('paxi ai model list --json returns model list', () => {
  const result = spawnCli(['ai', 'model', 'list', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.cloud));
  assert.ok(Array.isArray(data.installed));
});

test('paxi ai model test without --yes in non-TTY fails', () => {
  const result = spawnCli(['ai', 'model', 'test', 'openai/gpt-4']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--yes or --confirm/);
});

test('paxi ai model test --yes without route gives clear error', () => {
  const result = spawnCli(['ai', 'model', 'test', '--yes']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No route configured/);
});

test('paxi ai model local status --json returns local runtimes', () => {
  const result = spawnCli(['ai', 'model', 'local', 'status', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.installed));
});

test('paxi ai model route show --json returns routes', () => {
  const result = spawnCli(['ai', 'model', 'route', 'show', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.routes);
});

test('paxi ai doctor --json --offline returns doctor output', () => {
  const result = spawnCli(['ai', 'doctor', '--json', '--offline']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.exitCode !== undefined);
  assert.ok(typeof data.output === 'string');
});

test('paxi ai apk sign --json returns guidance', () => {
  const result = spawnCli(['ai', 'apk', 'sign', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.supported, false);
  assert.match(data.message, /no standalone APK signing command/);
});

test('paxi ai apk output --json delegates to paxi builds', () => {
  const result = spawnCli(['ai', 'apk', 'output', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.exitCode !== undefined);
});

test('paxi ai update --check --json is check-only', () => {
  const result = spawnCli(['ai', 'update', '--check', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.checked, true);
  assert.equal(data.autoUpdate, false);
});

test('paxi ai theme --json returns theme info', () => {
  const result = spawnCli(['ai', 'theme', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.themes));
  assert.ok(data.theme);
});

test('paxi ai feedback --json returns issue template', () => {
  const result = spawnCli(['ai', 'feedback', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.title);
  assert.ok(data.body);
  assert.ok(data.repository);
});

test('paxi ai diff --json returns diff output', () => {
  const result = spawnCli(['ai', 'diff', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.exitCode !== undefined);
  assert.ok(Array.isArray(data.lines));
});

test('paxi ai shell rejected in non-TTY', () => {
  const result = spawnCli(['ai', 'shell', 'echo hello']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires an interactive terminal/);
});

test('paxi ai session new creates a session', () => {
  const result = spawnCli(['ai', 'session', 'new', 'test-session']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Created session/);
});

test('paxi ai session list --json returns sessions', () => {
  const result = spawnCli(['ai', 'session', 'list', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.sessions));
  assert.ok(data.sessions.length >= 1);
});

test('paxi ai connect status --json', () => {
  const result = spawnCli(['ai', 'connect', 'status', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.providers));
  assert.ok(data.vault !== undefined);
});

test('paxi ai context --json returns context info', () => {
  const result = spawnCli(['ai', 'context', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.session !== undefined);
});

test('paxi ai compact --dry-run --json returns preview', () => {
  const result = spawnCli(['ai', 'compact', '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.session);
  assert.ok(data.before !== undefined);
});

test('paxi ai config show --json returns config', () => {
  const result = spawnCli(['ai', 'config', 'show', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(data.settings);
  assert.ok(data.effectiveDataDir);
});

test('paxi ai help --json returns command list', () => {
  const result = spawnCli(['ai', 'help', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.ok(Array.isArray(data.commands));
  assert.ok(data.commands.length > 10);
});

test('paxi ai --help shows new subcommands', () => {
  const result = spawnCli(['ai', '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ai connect/);
  assert.match(result.stdout, /ai model/);
  assert.match(result.stdout, /ai session/);
  assert.match(result.stdout, /ai apk/);
  assert.match(result.stdout, /ai mode/);
});

test('studio --no-tui line mode with /status', () => {
  const result = spawnCli(['ai', 'studio', '--no-tui'], '/status\n0\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PAXI AI STUDIO/);
  assert.match(result.stdout, /AI mode:/);
});

test('no secrets leaked in JSON output', () => {
  const result = spawnCli(['ai', 'keys', 'status', '--json'], '', { TEST_SECRET_KEY: 'sk-very-secret-key-value-12345' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes('sk-very-secret-key-value-12345'), false);
});

test.after(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});
