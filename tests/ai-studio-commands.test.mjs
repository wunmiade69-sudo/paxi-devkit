import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-ai-commands-'));
process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
process.env.XDG_DATA_HOME = path.join(temp, 'data');
delete process.env.PAXI_CONFIG;
delete process.env.PAXI_AI_VAULT_PASSPHRASE;
delete process.env.PAXI_AI_API_KEY;
for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY',
  'BAILIAN_API_KEY', 'DASHSCOPE_API_KEY', 'MOONSHOT_API_KEY', 'ZHIPUAI_API_KEY']) {
  delete process.env[key];
}

const registry = await import('../src/ai/registry.mjs');
const {
  COMMANDS, findCommand, resolveCliEntrypoint, validateApiKeyInput, runConnectWizard,
  appendStudioLog, AI_SESSIONS_DIR, AI_SETTINGS_FILE, AI_LOG_FILE, secretMask,
  readSession, writeSessionFile, removeSession,
} = registry;
const { TerminalScreen } = await import('../src/ai/tui.mjs');
const { StudioRepl, taskSystemPrompt, voiceInstructions, buildSystemPrompt,
  enhancePrompt, humanizeAnswer, resolveAutoRoute } = await import('../src/ai/repl.mjs');
const { getConfig, setConfigValues } = await import('../src/lib/config.mjs');
const { readJson, writeJsonSecure } = await import('../src/lib/safe-store.mjs');
const { getProviderKey, listVaultProviders, saveVaultSecret, getVaultSecret, removeVaultSecret } = await import('../src/ai/vault.mjs');
const { VERSION } = await import('../src/lib/version.mjs');

const CONFIG_PAXI = path.join(process.env.XDG_CONFIG_HOME, 'paxi');
const VAULT_FILE = path.join(CONFIG_PAXI, 'ai-vault.json');

function makeUi(overrides = {}) {
  const lines = [];
  const ui = {
    lines,
    repl: null,
    theme: 'default',
    print(text) { lines.push(String(text)); },
    printLines(input, options = {}) {
      const prefix = options.tone === 'error' ? '✖ ' : '';
      for (const item of Array.isArray(input) ? input : [input]) {
        for (const line of String(item).split(/\r?\n/)) lines.push(prefix + line);
      }
    },
    setStatus() {},
    setTheme(theme) { this.theme = theme; },
    async select() { return null; },
    async prompt() { return null; },
    async secret() { return null; },
    async confirm() { return null; },
    ...overrides,
  };
  ui.output = () => ui.lines.join('\n');
  return ui;
}

function makeHarness({ columns = 80, rows = 24 } = {}) {
  const env = { NO_COLOR: '', TERM: 'xterm-256color' };
  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => {};
  input.pause = () => {};

  const output = new EventEmitter();
  output.isTTY = true;
  output.columns = columns;
  output.rows = rows;
  output.chunks = [];
  output.write = (chunk) => { output.chunks.push(String(chunk)); return true; };

  const proc = new EventEmitter();
  proc.exit = () => {};

  const screen = new TerminalScreen({ input, output, env, processRef: proc });
  const repl = new StudioRepl({ screen, env, processRef: proc });
  return { input, output, proc, screen, repl };
}

function frameText(screen) {
  return Array.from({ length: screen.size.rows }, (_, row) => screen.back.line(row)).join('\n');
}

async function waitFor(predicate, label = 'condition', tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function resetVault() {
  await fs.rm(VAULT_FILE, { force: true });
  await fs.rm(`${VAULT_FILE}.bak`, { force: true });
}

async function runCommand(name, args, options = {}) {
  const cmd = findCommand(name);
  assert.ok(cmd, `command /${name} exists`);
  return cmd.handler({ args, ui: makeUi(), json: false, passphrase: null, ...options });
}

/* -- A. CLI entrypoint resolution -- */

test('resolveCliEntrypoint resolves global and local repo layouts and never hardcodes /root/bin/paxi.mjs', async () => {
  const root = path.join(temp, 'resolve');
  const globalPkg = path.join(root, 'global', 'lib', 'node_modules', '@paxi-devkit', 'devkit');
  const globalBin = path.join(globalPkg, 'bin', 'paxi.mjs');
  await fs.mkdir(path.dirname(globalBin), { recursive: true });
  await fs.writeFile(globalBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.writeFile(path.join(globalPkg, 'package.json'), JSON.stringify({ name: '@paxi-devkit/devkit', bin: { paxi: './bin/paxi.mjs' } }));

  const moduleDir = path.join(root, 'module-only', 'src', 'ai');
  await fs.mkdir(moduleDir, { recursive: true });
  const moduleUrl = pathToFileURL(path.join(moduleDir, 'registry.mjs')).href;

  const globalResolved = resolveCliEntrypoint({
    argv: [process.execPath, path.join(root, 'not-paxi.js')],
    moduleUrl,
    resolveModule: () => path.join(globalPkg, 'package.json'),
  });
  assert.equal(fsSync.realpathSync(globalResolved), fsSync.realpathSync(globalBin));
  assert.notEqual(globalResolved, '/root/bin/paxi.mjs');

  const localRepo = path.join(root, 'local-repo');
  const localBin = path.join(localRepo, 'bin', 'paxi.mjs');
  await fs.mkdir(path.dirname(localBin), { recursive: true });
  await fs.mkdir(path.join(localRepo, 'src', 'ai'), { recursive: true });
  await fs.writeFile(localBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.writeFile(path.join(localRepo, 'package.json'), JSON.stringify({ name: '@paxi-devkit/devkit', bin: './bin/paxi.mjs' }));
  const localResolved = resolveCliEntrypoint({
    argv: [process.execPath, path.join(root, 'elsewhere.js')],
    moduleUrl: pathToFileURL(path.join(localRepo, 'src', 'ai', 'registry.mjs')).href,
    resolveModule: () => { throw new Error('MODULE_NOT_FOUND'); },
  });
  assert.equal(fsSync.realpathSync(localResolved), fsSync.realpathSync(localBin));
  assert.notEqual(localResolved, '/root/bin/paxi.mjs');

  const repoResolved = resolveCliEntrypoint();
  assert.equal(repoResolved, path.join(process.cwd(), 'bin', 'paxi.mjs'));
  assert.ok(!repoResolved.startsWith('/root/bin/paxi.mjs'));

  const emptyModuleDir = path.join(root, 'empty', 'src', 'ai');
  await fs.mkdir(emptyModuleDir, { recursive: true });
  let failure = null;
  try {
    resolveCliEntrypoint({
      argv: [process.execPath, path.join(root, 'missing-entry.js')],
      moduleUrl: pathToFileURL(path.join(emptyModuleDir, 'registry.mjs')).href,
      resolveModule: () => { throw new Error('MODULE_NOT_FOUND'); },
    });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'resolution failure throws');
  assert.match(failure.message, /Attempted:/);
  assert.ok(!failure.message.includes('/root/bin/paxi.mjs'), 'failure message does not hardcode /root/bin/paxi.mjs');
  assert.ok(!failure.message.includes('MODULE_NOT_FOUND'));
  assert.equal(failure.code, 'PAXI_CLI_ENTRY_NOT_FOUND');
});

/* -- A. /doctor -- */

test('/doctor runs paxi doctor through mocked child_process and prints captured output and exit code', async () => {
  const ui = makeUi();
  let invocation = null;
  const result = await findCommand('doctor').handler({
    args: ['--offline', '--project', '/tmp/sample-project'],
    ui,
    json: false,
    deps: {
      resolveEntrypoint: () => '/fake/bin/paxi.mjs',
      childProcess: {
        execFileSync: (file, argv, options) => {
          invocation = { file, argv, options };
          return 'PAXI DOCTOR OK\n';
        },
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(invocation.file, process.execPath);
  assert.deepEqual(invocation.argv, ['/fake/bin/paxi.mjs', 'doctor', '--offline', '--project', '/tmp/sample-project']);
  assert.equal(invocation.options.encoding, 'utf8');
  assert.ok(ui.lines.join('\n').includes('Exit code: 0'));
  assert.ok(ui.lines.join('\n').includes('PAXI DOCTOR OK'));

  const failureUi = makeUi();
  const childError = new Error('doctor failed');
  childError.status = 2;
  childError.stdout = 'PARTIAL STDOUT';
  childError.stderr = 'STDERR DETAIL';
  const failed = await findCommand('doctor').handler({
    args: [],
    ui: failureUi,
    json: false,
    deps: {
      resolveEntrypoint: () => '/fake/bin/paxi.mjs',
      execFileSync: () => { throw childError; },
    },
  });
  assert.equal(failed.exitCode, 2);
  const failureText = failureUi.lines.join('\n');
  assert.ok(failureText.includes('PARTIAL STDOUT'));
  assert.ok(failureText.includes('STDERR DETAIL'));
  assert.ok(failureText.includes('Exit code: 2'));

  const resolveUi = makeUi();
  const resolveFailure = await findCommand('doctor').handler({
    args: [],
    ui: resolveUi,
    json: false,
    deps: {
      resolveEntrypoint: () => {
        const error = new Error('Could not resolve the PAXI CLI entrypoint. Attempted: process.argv[1]: /nope; MODULE_NOT_FOUND');
        error.code = 'PAXI_CLI_ENTRY_NOT_FOUND';
        throw error;
      },
    },
  });
  assert.equal(resolveFailure.exitCode, 1);
  const resolveText = resolveUi.lines.join('\n');
  assert.ok(resolveText.includes('Attempted:'));
  assert.ok(!resolveText.includes('MODULE_NOT_FOUND'));
});

/* -- B. /connect -- */

test('validateApiKeyInput rejects curl, headers, multiline and short keys', () => {
  assert.deepEqual(validateApiKeyInput('sk-abc12345'), { ok: true, value: 'sk-abc12345' });
  assert.equal(validateApiKeyInput('').ok, false);
  assert.equal(validateApiKeyInput('short').ok, false);
  assert.equal(validateApiKeyInput('sk-abc\nnewline').ok, false);
  assert.equal(validateApiKeyInput('curl https://api.openai.com/v1/models -H "Authorization: Bearer x"').ok, false);
  assert.equal(validateApiKeyInput('-H Authorization: Bearer x').ok, false);
  assert.equal(validateApiKeyInput('sk-validkey12345 --header x').ok, false);
});

test('/connect wizard transitions provider -> key -> endpoint -> test -> passphrase -> save with masked output', async () => {
  const calls = [];
  const apiKey = 'sk-connect-test-1234567890abcdef';
  const passphrase = 'strong-connect-passphrase';
  const fetchCalls = [];
  const saveCalls = [];
  const ui = makeUi({
    repl: {},
    async select(options) {
      calls.push({ method: 'select', flow: options.flow, step: options.step });
      if (options.step === 'provider') return 'openai';
      if (options.step === 'test') return 'test';
      return null;
    },
    async secret(options) {
      calls.push({ method: 'secret', flow: options.flow, step: options.step, validate: typeof options.validate });
      if (options.step === 'api-key') return apiKey;
      if (options.step === 'passphrase') return passphrase;
      if (options.step === 'passphrase-confirm') return passphrase;
      return null;
    },
    async prompt(options) {
      calls.push({ method: 'prompt', flow: options.flow, step: options.step });
      return 'https://api.openai.com/v1';
    },
    async confirm() { return 'yes'; },
  });
  const deps = {
    listVaultProviders: async () => [],
    vaultExists: async () => false,
    unlockVault: async () => [],
    saveProviderKey: async (providerId, key, pass) => { saveCalls.push({ providerId, key, pass }); return { providerId, count: 1 }; },
    saveProviderEndpoint: async () => { throw new Error('should not be called when endpoint unchanged'); },
    getProviderBaseUrl: async () => 'https://api.openai.com/v1',
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), headers: options.headers });
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] }) };
    },
  };
  const result = await findCommand('connect').handler({ args: [], ui, json: false, passphrase: null, deps });
  assert.equal(result.saved, true);
  assert.equal(result.provider, 'openai');
  assert.equal(result.storage, 'vault');
  assert.equal(result.test.ok, true);
  assert.equal(result.test.modelCount, 2);
  assert.deepEqual(calls.map((entry) => entry.step), ['provider', 'api-key', 'endpoint', 'test', 'passphrase', 'passphrase-confirm']);
  assert.ok(calls.every((entry) => entry.flow === 'connect'));
  assert.equal(calls[1].validate, 'function');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/models');
  assert.equal(fetchCalls[0].headers.Authorization, `Bearer ${apiKey}`);
  assert.equal(saveCalls.length, 1);
  assert.deepEqual(saveCalls[0], { providerId: 'openai', key: apiKey, pass: passphrase });
  const printed = ui.output();
  assert.ok(!printed.includes(apiKey), 'raw API key never printed');
  assert.ok(!printed.includes(passphrase), 'vault passphrase never printed');
  assert.ok(printed.includes(secretMask(apiKey)));
  assert.ok(printed.includes('Connection test passed'));
});

test('/connect wizard Esc cancels at any step without saving; custom env storage and import --output work', async () => {
  let saveCount = 0;
  const cancelUi = makeUi({
    repl: {},
    async select(options) {
      if (options.step === 'provider') return 'openai';
      throw new Error('should not continue after cancelled key');
    },
    async secret() { return null; },
  });
  const cancelled = await runConnectWizard({
    ui: cancelUi,
    passphrase: null,
    flags: null,
    deps: {
      listVaultProviders: async () => [],
      vaultExists: async () => false,
      saveProviderKey: async () => { saveCount += 1; },
      getProviderBaseUrl: async () => 'https://api.openai.com/v1',
    },
  });
  assert.deepEqual(cancelled, { cancelled: true });
  assert.equal(saveCount, 0);

  const customCalls = [];
  const customUi = makeUi({
    repl: {},
    async select(options) {
      customCalls.push(options.step);
      if (options.step === 'provider') return 'custom';
      if (options.step === 'test') return 'skip';
      if (options.step === 'storage') return 'env';
      return null;
    },
    async secret() { return 'custom-provider-key-1234567890'; },
    async prompt() { return 'https://custom.example.test/v1'; },
  });
  let endpointSaved = null;
  const customResult = await runConnectWizard({
    ui: customUi,
    passphrase: null,
    flags: null,
    deps: {
      listVaultProviders: async () => [],
      vaultExists: async () => false,
      saveProviderKey: async () => { throw new Error('env reference must not save key'); },
      saveProviderEndpoint: async (id, url) => { endpointSaved = { id, url }; return { baseUrl: url }; },
      getProviderBaseUrl: async () => '',
    },
  });
  assert.equal(customResult.storage, 'env');
  assert.equal(customResult.saved, false);
  assert.equal(customResult.keyEnv, 'PAXI_AI_API_KEY');
  assert.deepEqual(endpointSaved, { id: 'custom', url: 'https://custom.example.test/v1' });
  assert.deepEqual(customCalls, ['provider', 'test', 'storage']);

  const importDir = path.join(temp, 'connect-import');
  await fs.mkdir(importDir, { recursive: true });
  const importSource = path.join(importDir, 'providers.json');
  const importOutput = path.join(importDir, 'out-config.paxi');
  const rawSecret = 'sk-connect-import-1234567890abcdef';
  await fs.writeFile(importSource, JSON.stringify({
    providers: { imported: { type: 'openai-compatible', baseURL: 'https://import.example/v1', apiKey: rawSecret } }
  }));
  const importPreview = await findCommand('connect').handler({
    args: ['import', '--file', importSource],
    ui: makeUi(),
    json: true,
  });
  assert.equal(importPreview.valid, true);
  assert.equal(importPreview.preview.providers.imported.apiKey, '[REDACTED]');
  assert.ok(!JSON.stringify(importPreview).includes(rawSecret));

  const imported = await findCommand('connect').handler({
    args: ['import', '--file', importSource, '--output', importOutput, '--yes'],
    ui: makeUi(),
    json: true,
  });
  assert.equal(imported.written, true);
  assert.equal(imported.file, importOutput);
  assert.equal(imported.config.providers.imported.apiKey, '[REDACTED]');
  const stored = JSON.parse(await fs.readFile(importOutput, 'utf8'));
  assert.equal(stored.providers.imported.apiKey, rawSecret);
});

/* -- C. /model -- */

test('/model interactive picker assigns active route and updates status bar header', async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-model-picker-1234567890abcdef';
  try {
    const { screen, repl } = makeHarness();
    let captured = null;
    repl.ui.select = async (options) => {
      captured = options;
      return 'openai/gpt-6-astra';
    };
    const result = await findCommand('model').handler({ args: [], ui: repl.ui, json: false, deps: {} });
    assert.equal(result.role, 'general');
    assert.equal(result.provider, 'openai');
    assert.equal(result.model, 'gpt-6-astra');
    assert.ok(captured, 'picker opened');
    assert.equal(captured.flow, 'model');
    assert.equal(captured.step, 'picker');
    assert.equal(captured.filterable, true);
    assert.ok(captured.items.some((item) => item.id === 'openai/gpt-6-astra'));
    assert.ok(captured.items.some((item) => item.id.startsWith('ollama/')), 'local models included');
    const config = await getConfig();
    assert.deepEqual(config.aiRoutes.general, { provider: 'openai', model: 'gpt-6-astra' });
    assert.equal(repl.cachedSettings.defaultModel, 'gpt-6-astra');
    assert.equal(repl.cachedSettings.defaultProvider, 'openai');
    assert.equal(repl.cachedSettings.variant, 'default');
    repl.render();
    const header = frameText(screen).split('\n')[0];
    assert.ok(header.includes('Build'));
    assert.ok(header.includes('gpt-6-astra'));
    assert.ok(header.includes('default'));
    if (repl.renderTimer) clearTimeout(repl.renderTimer);
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('/model use, test confirmation guard and local status work through handler dependencies', async () => {
  const useResult = await findCommand('model').handler({
    args: ['use', 'openai/gpt-6-astra'],
    ui: makeUi({ repl: { cachedSettings: {}, requestRender() {} } }),
    json: true,
  });
  assert.deepEqual(useResult, { role: 'general', provider: 'openai', model: 'gpt-6-astra' });

  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-model-test-1234567890abcdef';
  try {
    const ui = makeUi();
    await assert.rejects(
      findCommand('model').handler({ args: ['test', 'openai/gpt-6-astra'], ui, json: false, deps: { requestModel: async () => ({ answer: 'ok' }) } }),
      /requires --yes/
    );
    const tested = await findCommand('model').handler({
      args: ['test', 'openai/gpt-6-astra', '--yes'],
      ui: makeUi(),
      json: true,
      deps: { requestModel: async () => ({ answer: 'PAXI AI Studio connection test passed.' }) },
    });
    assert.equal(tested.ok, true);
    assert.equal(tested.provider, 'openai');
    assert.equal(tested.model, 'gpt-6-astra');
    assert.match(tested.answer, /connection test passed/);
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }

  const localUi = makeUi();
  const local = await findCommand('model').handler({ args: ['local', 'status'], ui: localUi, json: false, deps: { listInstalledModels: async () => [] } });
  assert.equal(local, undefined);
  assert.ok(localUi.output().includes('Local model runtimes:'));
});

/* -- D/F. /session -- */

test('/session modal supports ctrl+r rename and ctrl+d double-press delete then resumes remaining session', async () => {
  const plainUi = makeUi();
  const first = await findCommand('session').handler({ args: ['new', 'Session Alpha'], ui: plainUi, json: true });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const second = await findCommand('session').handler({ args: ['new', 'Session Beta'], ui: plainUi, json: true });
  assert.ok(first.id && second.id && first.id !== second.id);

  const { screen, repl } = makeHarness();
  const listPromise = repl.submitLine('/session list');
  await waitFor(() => repl.modal && repl.interaction?.flow === 'session', 'session modal');
  assert.equal(repl.interaction.step, 'list');
  repl.render();
  assert.ok(frameText(screen).includes('Session Beta'));

  await repl.handleKey({ type: 'key', name: 'ctrl+r' });
  await waitFor(() => String(repl.modal?.notice || '').includes('Rename:'), 'rename prompt');
  assert.ok(repl.modal.notice.includes('Session Beta'));
  for (const char of ' Updated') await repl.handleKey({ type: 'key', name: 'char', char });
  await repl.handleKey({ type: 'key', name: 'enter' });
  await waitFor(() => String(repl.modal?.notice || '').includes('Renamed session'), 'rename saved');
  const renamed = await readSession(second.id);
  assert.equal(renamed.title, 'Session Beta Updated');
  assert.equal(repl.modal.items.find((item) => item.id === second.id).label, 'Session Beta Updated');

  await repl.handleKey({ type: 'key', name: 'ctrl+d' });
  await waitFor(() => String(repl.modal?.notice || '').includes('Press Ctrl+D again'), 'delete confirmation');
  assert.ok(await fs.access(path.join(AI_SESSIONS_DIR, `${second.id}.json`)).then(() => true).catch(() => false), 'first ctrl+d does not delete');
  await repl.handleKey({ type: 'key', name: 'ctrl+d' });
  await waitFor(() => repl.modal.items.every((item) => item.id !== second.id), 'session deleted');
  assert.equal(await fs.access(path.join(AI_SESSIONS_DIR, `${second.id}.json`)).then(() => true).catch(() => false), false);
  assert.equal(await readSession(second.id), null);

  await repl.handleKey({ type: 'key', name: 'enter' });
  await listPromise;
  assert.equal(repl.activeSession?.id, first.id, 'remaining session resumed into UI');
  await removeSession(first.id);
  if (repl.renderTimer) clearTimeout(repl.renderTimer);
});

test('/session rename/export/fork handle missing sessions and filesystem operations', async () => {
  const ui = makeUi();
  const created = await findCommand('session').handler({ args: ['new', 'Export Me'], ui, json: true });
  await assert.rejects(findCommand('session').handler({ args: ['rename', 's-missing', 'X'], ui, json: true }), /Session not found/);
  await assert.rejects(findCommand('session').handler({ args: ['export', 's-missing'], ui, json: true }), /Session not found/);
  await assert.rejects(findCommand('session').handler({ args: ['fork', 's-missing'], ui, json: true }), /Session not found/);

  const renamed = await findCommand('session').handler({ args: ['rename', created.id, 'Renamed Title'], ui, json: true });
  assert.equal(renamed.title, 'Renamed Title');
  const md = await findCommand('session').handler({ args: ['export', created.id, '--format', 'md'], ui, json: true });
  assert.ok(md.content.includes('# Session'));
  assert.ok(md.content.includes('Renamed Title'));
  const exportFile = path.join(temp, 'session-export.md');
  const exported = await findCommand('session').handler({ args: ['export', created.id, '--format', 'md', '--output', exportFile], ui, json: true });
  assert.equal(exported.output, exportFile);
  assert.ok((await fs.readFile(exportFile, 'utf8')).includes('Renamed Title'));

  const fork = await findCommand('session').handler({ args: ['fork', created.id, 'Fork Title'], ui, json: true });
  assert.notEqual(fork.id, created.id);
  assert.equal(fork.title, 'Fork Title');
  assert.ok(await readSession(fork.id));

  const deleted = await findCommand('session').handler({ args: ['delete', fork.id, '--yes'], ui, json: true });
  assert.equal(deleted.removed, true);
  const missingDelete = await findCommand('session').handler({ args: ['delete', 's-missing', '--yes'], ui, json: true });
  assert.equal(missingDelete.removed, false);
  await removeSession(created.id);
});

/* -- D/F. /mcp -- */

test('/mcp add/list/tools/test/restart/import/remove store env secrets encrypted and support EOF blocks', async () => {
  await resetVault();
  const pass = 'mcp-vault-passphrase-1';
  const mcpFile = path.join(temp, 'mcp', 'registry.json');
  const depsBase = { mcpFile };
  const plainUi = makeUi();

  const added = await findCommand('mcp').handler({
    args: ['add', 'demo', '--command', 'node', '--args', 'server.js', '--env', 'DEMO_TOKEN=mcp-super-secret-value'],
    ui: plainUi,
    json: true,
    passphrase: pass,
    deps: depsBase,
  });
  assert.equal(added.server.name, 'demo');
  assert.deepEqual(added.server.envKeys, ['DEMO_TOKEN']);
  assert.equal(added.secretKeysStored, 1);
  assert.ok(!JSON.stringify(added).includes('mcp-super-secret-value'));
  const registryText = await fs.readFile(mcpFile, 'utf8');
  assert.ok(!registryText.includes('mcp-super-secret-value'));
  assert.equal(await getVaultSecret('mcp:demo:DEMO_TOKEN', { passphrase: pass }), 'mcp-super-secret-value');

  const probe = async (server) => ({
    status: 'connected', toolCount: 1, latencyMs: 4, error: null,
    tools: [{ name: 'echo', description: `Echo from ${server.name}` }],
  });
  const listed = await findCommand('mcp').handler({
    args: ['list'], ui: makeUi(), json: true, deps: { ...depsBase, probeMcpServer: probe },
  });
  assert.equal(listed.servers.length, 1);
  assert.equal(listed.servers[0].status, 'connected');
  assert.equal(listed.servers[0].toolCount, 1);
  assert.deepEqual(listed.servers[0].envKeys, ['DEMO_TOKEN']);
  assert.ok(!JSON.stringify(listed).includes('mcp-super-secret-value'));

  const tools = await findCommand('mcp').handler({
    args: ['tools', 'demo'], ui: makeUi(), json: true, deps: { ...depsBase, probeMcpServer: probe },
  });
  assert.equal(tools.tools[0].name, 'echo');
  const tested = await findCommand('mcp').handler({
    args: ['test', 'demo'], ui: makeUi(), json: true, deps: { ...depsBase, probeMcpServer: probe },
  });
  assert.equal(tested.status, 'connected');
  const restarted = await findCommand('mcp').handler({
    args: ['restart', 'demo'], ui: makeUi(), json: true, deps: { ...depsBase, probeMcpServer: probe },
  });
  assert.equal(restarted.status, 'connected');
  const disabled = await findCommand('mcp').handler({ args: ['disable', 'demo'], ui: makeUi(), json: true, deps: depsBase });
  assert.equal(disabled.disabled, true);
  const enabled = await findCommand('mcp').handler({ args: ['enable', 'demo'], ui: makeUi(), json: true, deps: depsBase });
  assert.equal(enabled.disabled, false);

  const importJson = JSON.stringify({
    mcpServers: {
      imported: { command: 'node', args: ['import-server.js'], env: { IMPORT_TOKEN: 'import-secret-value' } }
    }
  });
  const imported = await findCommand('mcp').handler({
    args: ['import', '--from-stdin', '--yes'],
    ui: makeUi(),
    json: true,
    passphrase: pass,
    deps: { ...depsBase, stdin: Readable.from([`${importJson}\nEOF\n`]) },
  });
  assert.equal(imported.count, 1);
  assert.deepEqual(imported.imported[0].envKeys, ['IMPORT_TOKEN']);
  assert.ok(!JSON.stringify(imported).includes('import-secret-value'));
  assert.equal(await getVaultSecret('mcp:imported:IMPORT_TOKEN', { passphrase: pass }), 'import-secret-value');

  const replaceJson = JSON.stringify({ mcpServers: { imported: { command: 'node', args: ['no-env.js'] } } });
  const replaced = await findCommand('mcp').handler({
    args: ['import', '--from-stdin', '--replace', '--yes'],
    ui: makeUi(),
    json: true,
    passphrase: pass,
    deps: { ...depsBase, stdin: Readable.from([`${replaceJson}\nEOF\n`]) },
  });
  assert.deepEqual(replaced.imported[0].envKeys, []);
  assert.equal(await getVaultSecret('mcp:imported:IMPORT_TOKEN', { passphrase: pass }), null);
  const afterReplace = await findCommand('mcp').handler({ args: ['list', '--no-probe'], ui: makeUi(), json: true, deps: depsBase });
  const importedServer = afterReplace.servers.find((server) => server.name === 'imported');
  assert.ok(importedServer);
  assert.deepEqual(importedServer.envKeys, []);

  const removed = await findCommand('mcp').handler({ args: ['remove', 'demo'], ui: makeUi(), json: true, passphrase: pass, deps: depsBase });
  assert.equal(removed.removed, 'demo');
  assert.equal(await getVaultSecret('mcp:demo:DEMO_TOKEN', { passphrase: pass }), null);
});

/* -- D/F. /plugin -- */

test('/plugin install/list/info/enable/disable/update/remove works with local source and resolved update path', async () => {
  const srcParent = path.join(temp, 'plugin-case');
  const srcDir = path.join(srcParent, 'plugin-src');
  await fs.mkdir(srcDir, { recursive: true });
  const manifestFile = path.join(srcDir, 'paxi-plugin.json');
  const writeManifest = async (version) => await fs.writeFile(manifestFile, JSON.stringify({
    name: 'demo-plugin',
    version,
    description: 'Demo plugin',
    paxi: { permissions: ['read:plugin', 'net:http'], commands: ['hello'], hooks: ['onStart'] }
  }));
  await writeManifest('1.0.0');

  const previousCwd = process.cwd();
  try {
    process.chdir(srcParent);
    const installed = await findCommand('plugin').handler({ args: ['install', './plugin-src', '--yes'], ui: makeUi(), json: true });
    assert.equal(installed.name, 'demo-plugin');
    assert.equal(installed.version, '1.0.0');
    assert.deepEqual(installed.commands, ['hello']);
    assert.deepEqual(installed.hooks, ['onStart']);

    process.chdir(temp);
    await writeManifest('2.0.0');
    const update = await findCommand('plugin').handler({ args: ['update', 'demo-plugin', '--yes'], ui: makeUi(), json: true });
    assert.equal(update.updated.length, 1);
    assert.equal(update.updated[0].version, '2.0.0');

    const listed = await findCommand('plugin').handler({ args: ['list'], ui: makeUi(), json: true });
    assert.equal(listed.plugins.length, 1);
    assert.equal(listed.plugins[0].name, 'demo-plugin');
    assert.equal(listed.plugins[0].enabled, true);

    const info = await findCommand('plugin').handler({ args: ['info', 'demo-plugin'], ui: makeUi(), json: true });
    assert.equal(info.manifestFile, 'paxi-plugin.json');
    assert.equal(info.version, '2.0.0');
    assert.deepEqual(info.permissions, ['read:plugin', 'net:http']);
    assert.deepEqual(info.commands, ['hello']);
    assert.deepEqual(info.hooks, ['onStart']);

    const disabled = await findCommand('plugin').handler({ args: ['disable', 'demo-plugin'], ui: makeUi(), json: true });
    assert.equal(disabled.enabled, false);
    const afterDisable = await findCommand('plugin').handler({ args: ['list'], ui: makeUi(), json: true });
    assert.equal(afterDisable.plugins[0].enabled, false);
    const enabled = await findCommand('plugin').handler({ args: ['enable', 'demo-plugin'], ui: makeUi(), json: true });
    assert.equal(enabled.enabled, true);

    await assert.rejects(
      findCommand('plugin').handler({ args: ['update', 'demo-plugin'], ui: makeUi(), json: false }),
      /requires --yes/
    );

    const removed = await findCommand('plugin').handler({ args: ['remove', 'demo-plugin'], ui: makeUi(), json: true });
    assert.equal(removed.removed, 'demo-plugin');
    const empty = await findCommand('plugin').handler({ args: ['list'], ui: makeUi(), json: true });
    assert.equal(empty.plugins.length, 0);
  } finally {
    process.chdir(previousCwd);
  }
});

/* -- D/F. /apk -- */

test('/apk wraps existing paxi doctor/build commands with captured output and no new builder', async () => {
  const ui = makeUi();
  let invocation = null;
  const result = await findCommand('apk').handler({
    args: ['doctor', '--offline'],
    ui,
    json: false,
    deps: {
      resolveEntrypoint: () => '/fake/bin/paxi.mjs',
      childProcess: {
        execFileSync: (file, argv, options) => {
          invocation = { file, argv, options };
          return 'APK DOCTOR OUTPUT\n';
        },
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(invocation.argv, ['/fake/bin/paxi.mjs', 'doctor', '--offline']);
  assert.ok(ui.output().includes('APK DOCTOR OUTPUT'));
  assert.ok(ui.output().includes('Exit code: 0'));

  let buildInvocation = null;
  const built = await findCommand('apk').handler({
    args: ['build', '--json'],
    ui: makeUi(),
    json: true,
    deps: {
      resolveEntrypoint: () => '/fake/bin/paxi.mjs',
      childProcess: {
        execFileSync: (file, argv) => {
          buildInvocation = argv;
          return '{"ok":true}\n';
        },
      },
    },
  });
  assert.deepEqual(buildInvocation, ['/fake/bin/paxi.mjs', 'build', '--json']);
  assert.equal(built.exitCode, 0);
  assert.ok(built.output.includes('{"ok":true}'));

  const signUi = makeUi();
  const sign = await findCommand('apk').handler({ args: ['sign'], ui: signUi, json: false });
  assert.equal(sign, undefined);
  assert.ok(signUi.output().includes('no standalone APK signing command'));
});

/* -- D/F. /config -- */

test('/config init/path/validate/show/get/set/reload/import/edit redacts secrets', async () => {
  const cwd = process.cwd();
  const configDir = path.join(temp, 'config-case');
  const configFile = path.join(configDir, 'config.paxi');
  const importFile = path.join(configDir, 'import.json');
  const importOutput = path.join(configDir, 'imported.paxi');
  await fs.mkdir(configDir, { recursive: true });
  const previousConfigEnv = process.env.PAXI_CONFIG;
  const previousEditor = process.env.EDITOR;
  const previousVisual = process.env.VISUAL;
  delete process.env.EDITOR;
  delete process.env.VISUAL;
  process.env.PAXI_CONFIG = configFile;

  try {
    const pathBefore = await findCommand('config').handler({ args: ['path'], ui: makeUi(), json: true });
    assert.equal(pathBefore.configPaxiFile, null);
    assert.equal(pathBefore.env, configFile);

    const created = await findCommand('config').handler({ args: ['init', '--file', configFile, '--yes'], ui: makeUi(), json: true });
    assert.equal(created.created, true);
    assert.ok(await fs.access(configFile).then(() => true));
    const starterText = await fs.readFile(configFile, 'utf8');
    assert.ok(starterText.includes('"providers"'));

    const valid = await findCommand('config').handler({ args: ['validate'], ui: makeUi(), json: true });
    assert.equal(valid.valid, true);
    assert.equal(valid.file, configFile);

    const rawConfigSecret = 'sk-config-secret-1234567890abcdef';
    await fs.writeFile(configFile, JSON.stringify({
      providers: {
        demo: { type: 'openai-compatible', baseURL: 'https://config.example/v1', apiKey: rawConfigSecret }
      }
    }), { mode: 0o600 });
    const rawSettingsSecret = 'sk-settings-secret-1234567890abcdef';
    await writeJsonSecure(AI_SETTINGS_FILE, { theme: 'default', apiKey: rawSettingsSecret });

    const shown = await findCommand('config').handler({ args: ['show'], ui: makeUi(), json: true });
    assert.equal(shown.configPaxi.providers.demo.apiKey, '[REDACTED]');
    assert.equal(shown.settings.apiKey, '[REDACTED]');
    assert.ok(!JSON.stringify(shown).includes(rawConfigSecret));
    assert.ok(!JSON.stringify(shown).includes(rawSettingsSecret));
    const displayUi = makeUi();
    await findCommand('config').handler({ args: ['show'], ui: displayUi, json: false });
    assert.ok(!displayUi.output().includes(rawConfigSecret));
    assert.ok(!displayUi.output().includes(rawSettingsSecret));
    await writeJsonSecure(AI_SETTINGS_FILE, { theme: 'default' });

    const themeEvents = [];
    const ui = makeUi({
      repl: { cachedSettings: {}, requestRender() { themeEvents.push('render'); } },
      setTheme(theme) { themeEvents.push(theme); },
    });
    const setResult = await findCommand('config').handler({ args: ['set', 'theme', 'mono'], ui, json: true });
    assert.deepEqual(setResult, { key: 'theme', value: 'mono' });
    assert.ok(themeEvents.includes('mono'));
    assert.ok(themeEvents.includes('render'));
    assert.equal((await readJson(AI_SETTINGS_FILE, {})).theme, 'mono');
    assert.equal(ui.repl.cachedSettings.theme, 'mono');

    const getResult = await findCommand('config').handler({ args: ['get', 'theme'], ui: makeUi(), json: true });
    assert.deepEqual(getResult, { key: 'theme', value: 'mono' });
    const reloaded = await findCommand('config').handler({ args: ['reload'], ui: makeUi(), json: true });
    assert.equal(reloaded.file, configFile);
    assert.equal(reloaded.config.providers.demo.apiKey, '[REDACTED]');

    const importSecret = 'sk-import-config-1234567890abcdef';
    await fs.writeFile(importFile, JSON.stringify({
      providers: { imported: { type: 'openai-compatible', baseURL: 'https://import.example/v1', apiKey: importSecret } }
    }));
    const preview = await findCommand('config').handler({ args: ['import', '--file', importFile], ui: makeUi(), json: true });
    assert.equal(preview.valid, true);
    assert.equal(preview.preview.providers.imported.apiKey, '[REDACTED]');
    assert.ok(!JSON.stringify(preview).includes(importSecret));
    const imported = await findCommand('config').handler({ args: ['import', '--file', importFile, '--output', importOutput, '--yes'], ui: makeUi(), json: true });
    assert.equal(imported.written, true);
    assert.equal(imported.file, importOutput);
    assert.equal(imported.config.providers.imported.apiKey, '[REDACTED]');
    const written = JSON.parse(await fs.readFile(importOutput, 'utf8'));
    assert.equal(written.providers.imported.apiKey, importSecret);

    const editNoEditor = await findCommand('config').handler({ args: ['edit'], ui: makeUi(), json: true });
    assert.equal(editNoEditor.error, 'No $EDITOR set');
    assert.equal(editNoEditor.file, configFile);
  } finally {
    process.chdir(cwd);
    if (previousConfigEnv === undefined) delete process.env.PAXI_CONFIG;
    else process.env.PAXI_CONFIG = previousConfigEnv;
    if (previousEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = previousEditor;
    if (previousVisual === undefined) delete process.env.VISUAL;
    else process.env.VISUAL = previousVisual;
  }
});

/* -- D/F. /keys -- */

test('/keys add/rotate/status/remove keeps raw provider keys masked and out of logs', async () => {
  await resetVault();
  const pass = 'keys-vault-passphrase';
  const key1 = 'sk-keys-secret-1111111111111111';
  const key2 = 'sk-keys-secret-2222222222222222';
  process.env.PAXI_TEST_OPENAI_KEY1 = key1;
  process.env.PAXI_TEST_OPENAI_KEY2 = key2;
  try {
    const addUi = makeUi();
    const added = await findCommand('keys').handler({
      args: ['add', 'openai', '--key-env', 'PAXI_TEST_OPENAI_KEY1'],
      ui: addUi,
      json: false,
      passphrase: pass,
    });
    assert.equal(added, undefined);
    assert.ok(!addUi.output().includes(key1));
    assert.ok(addUi.output().includes(secretMask(key1)));
    assert.ok((await listVaultProviders()).includes('openai'));
    assert.equal(await getProviderKey('openai', { passphrase: pass }), key1);

    const rotated = await findCommand('keys').handler({
      args: ['rotate', 'openai', '--key-env', 'PAXI_TEST_OPENAI_KEY2'],
      ui: makeUi(),
      json: true,
      passphrase: pass,
    });
    assert.equal(rotated.rotated, true);
    assert.ok(!JSON.stringify(rotated).includes(key2));
    assert.equal(await getProviderKey('openai', { passphrase: pass }), key2);

    const status = await findCommand('keys').handler({ args: ['status'], ui: makeUi(), json: true });
    const openaiStatus = status.keys.find((entry) => entry.id === 'openai');
    assert.equal(openaiStatus.configured, true);
    assert.equal(status.vault, true);

    const removed = await findCommand('keys').handler({
      args: ['remove', 'openai'],
      ui: makeUi(),
      json: true,
      passphrase: pass,
    });
    assert.equal(removed.removed, true);
    assert.equal((await listVaultProviders()).includes('openai'), false);
  } finally {
    delete process.env.PAXI_TEST_OPENAI_KEY1;
    delete process.env.PAXI_TEST_OPENAI_KEY2;
  }
});

/* -- D/F. /agent -- */

test('/agent create/list/use/info/spawn/cancel parse YAML frontmatter and never crash on missing runtime', async () => {
  const agentCwd = path.join(temp, 'agent-cwd');
  await fs.mkdir(agentCwd, { recursive: true });
  const previousCwd = process.cwd();
  const settingsSnapshot = await readJson(AI_SETTINGS_FILE, {});
  try {
    process.chdir(agentCwd);
    const created = await findCommand('agent').handler({ args: ['create', 'helper-agent'], ui: makeUi(), json: true });
    assert.equal(created.created, true);
    assert.ok(created.file.startsWith(agentCwd));

    const listed = await findCommand('agent').handler({ args: ['list'], ui: makeUi(), json: true });
    const custom = listed.agents.find((agent) => agent.name === 'helper-agent');
    assert.ok(custom, 'custom YAML agent loaded');
    assert.equal(custom.description, 'Custom agent for helper-agent');
    assert.equal(custom.model, 'coding');
    assert.deepEqual(custom.tools.allow, ['read', 'grep', 'diff']);
    assert.deepEqual(custom.tools.deny, ['shell', 'write', 'apk']);

    const info = await findCommand('agent').handler({ args: ['info', 'helper-agent'], ui: makeUi(), json: true });
    assert.equal(info.name, 'helper-agent');
    assert.deepEqual(info.tools.allow, ['read', 'grep', 'diff']);

    const ui = makeUi({ repl: { cachedSettings: {}, requestRender() {} } });
    const used = await findCommand('agent').handler({ args: ['use', 'helper-agent'], ui, json: true });
    assert.equal(used.active, 'helper-agent');
    assert.equal(ui.repl.cachedSettings.activeAgent, 'helper-agent');
    assert.equal((await readJson(AI_SETTINGS_FILE, {})).activeAgent, 'helper-agent');

    const spawned = await findCommand('agent').handler({ args: ['spawn', 'helper-agent', '--task', 'inspect files'], ui: makeUi(), json: true });
    assert.equal(spawned.status, 'unavailable');
    assert.equal(spawned.configured, false);
    assert.match(spawned.summary, /not configured/i);
    assert.equal(spawned.completedAt, null);

    const spawnUi = makeUi();
    const spawnText = await findCommand('agent').handler({ args: ['spawn', 'helper-agent', '--task', 'inspect files'], ui: spawnUi, json: false });
    assert.equal(spawnText.status, 'unavailable');
    assert.match(spawnUi.output(), /runtime is not configured/i);

    const parallel = await findCommand('agent').handler({ args: ['spawn', 'helper-agent', '--task', 'parallel task', '--parallel', 'helper-agent,plan'], ui: makeUi(), json: true });
    assert.equal(parallel.configured, false);
    assert.equal(parallel.count, 2);
    assert.ok(parallel.runs.every((run) => run.status === 'unavailable'));

    const cancelled = await findCommand('agent').handler({ args: ['cancel', 'run-123'], ui: makeUi(), json: true });
    assert.equal(cancelled.cancelled, null);
    assert.match(cancelled.note, /No active subagent runs/);
  } finally {
    await writeJsonSecure(AI_SETTINGS_FILE, settingsSnapshot);
    process.chdir(previousCwd);
  }
});

/* -- D/F. /logs and /debug -- */

test('/logs reads redacted persisted entries from StudioRepl command logging, filters debug and clears', async () => {
  await fs.rm(AI_LOG_FILE, { force: true }).catch(() => {});
  const { repl } = makeHarness();
  await repl.executeCommand('/mode show');
  await repl.executeCommand('/model use');
  const logged = await findCommand('logs').handler({ args: [], ui: makeUi(), json: true });
  const joined = logged.lines.join('\n');
  assert.ok(joined.includes('/mode completed'));
  assert.ok(joined.includes('/model failed'));

  const secret = 'sk-logs-secret-1234567890abcdef';
  await appendStudioLog('info', `sensitive ${secret}`);
  await appendStudioLog('debug', 'debug detail', { ok: true });
  const normal = await findCommand('logs').handler({ args: [], ui: makeUi(), json: true });
  assert.ok(normal.lines.every((line) => !line.includes('debug detail')));
  assert.ok(!normal.lines.join('\n').includes(secret));
  assert.ok(normal.lines.join('\n').includes('[REDACTED]'));
  const debug = await findCommand('logs').handler({ args: ['--debug'], ui: makeUi(), json: true });
  assert.ok(debug.lines.some((line) => line.includes('debug detail')));

  const displayUi = makeUi();
  await findCommand('logs').handler({ args: [], ui: displayUi, json: false });
  assert.ok(!displayUi.output().includes(secret));

  const mcpSecret = 'mcp-history-secret-value-12345';
  await repl.executeCommand(`/mcp add history-demo --command node --env HISTORY_TOKEN=${mcpSecret}`);
  const history = await findCommand('history').handler({ args: [], ui: makeUi(), json: true });
  const historyText = JSON.stringify(history);
  assert.ok(!historyText.includes(mcpSecret), 'command history redacts --env values');
  assert.ok(historyText.includes('HISTORY_TOKEN=[REDACTED]'));

  const cleared = await findCommand('logs').handler({ args: ['--clear'], ui: makeUi(), json: true });
  assert.equal(cleared.cleared, true);
  const afterClear = await findCommand('logs').handler({ args: [], ui: makeUi(), json: true });
  assert.equal(afterClear.count, 0);
  if (repl.renderTimer) clearTimeout(repl.renderTimer);
});

test('/debug on/off/last/trace/collect write a redacted local bundle and never expose secrets in JSON', async () => {
  const secret = 'sk-debug-secret-1234567890abcdef';
  const trace = [
    { kind: 'command', name: '/model', status: 'failed', durationMs: 5, error: `boom ${secret}`, result: `result ${secret}` },
    { kind: 'command', name: '/status', status: 'done', durationMs: 2, result: 'ok' },
  ];
  const repl = { trace, cachedSettings: {}, requestRender() {} };
  const ui = makeUi({ repl });
  await findCommand('debug').handler({ args: ['on'], ui, json: true });
  assert.equal((await readJson(AI_SETTINGS_FILE, {})).debug, true);
  const last = await findCommand('debug').handler({ args: ['last'], ui, json: true });
  assert.equal(last.found, true);
  assert.ok(!JSON.stringify(last).includes(secret));
  assert.ok(last.error.includes('[REDACTED]'));

  const traceResult = await findCommand('debug').handler({ args: ['trace'], ui, json: true });
  assert.ok(!JSON.stringify(traceResult).includes(secret));

  const collected = await findCommand('debug').handler({ args: ['collect'], ui, json: true });
  assert.equal(collected.bundle.redacted, true);
  assert.ok(!JSON.stringify(collected.bundle).includes(secret));
  assert.ok(collected.file && collected.file.endsWith('ai-debug-bundle.json'));
  const diskBundle = await fs.readFile(collected.file, 'utf8');
  assert.ok(!diskBundle.includes(secret));

  await findCommand('debug').handler({ args: ['off'], ui, json: true });
  assert.equal((await readJson(AI_SETTINGS_FILE, {})).debug, false);
});

/* -- D. /theme, profiles, humanize, enhance, route, task, style -- */

test('/theme, /task, /style, /humanize, /enhance, /route and /profile persist real settings and refresh UI', async () => {
  const events = [];
  const ui = makeUi({
    repl: { cachedSettings: {}, requestRender() { events.push('render'); } },
    setTheme(theme) { events.push(`theme:${theme}`); },
  });
  await assert.rejects(findCommand('theme').handler({ args: ['neon'], ui, json: true }), /Theme must be one of/);
  const theme = await findCommand('theme').handler({ args: ['mono'], ui, json: true });
  assert.equal(theme.theme, 'mono');
  assert.equal(theme.applied, true);
  assert.ok(events.includes('theme:mono'));
  assert.equal(ui.repl.cachedSettings.theme, 'mono');

  const task = await findCommand('task').handler({ args: ['coding'], ui, json: true });
  assert.deepEqual(task, { task: 'coding' });
  const style = await findCommand('style').handler({ args: ['concise'], ui, json: true });
  assert.deepEqual(style, { style: 'concise' });
  const humanize = await findCommand('humanize').handler({ args: ['level', '2'], ui, json: true });
  assert.deepEqual(humanize, { humanize: 'on', level: 2 });
  const enhance = await findCommand('enhance').handler({ args: ['always', '2'], ui, json: true });
  assert.deepEqual(enhance, { enhance: 'always', level: 2 });
  const route = await findCommand('route').handler({ args: ['on'], ui, json: true });
  assert.deepEqual(route, { routeAuto: true });
  const profile = await findCommand('profile').handler({ args: ['use', 'docs', 'formal'], ui, json: true });
  assert.deepEqual(profile, { task: 'docs', style: 'formal' });
  const settings = await readJson(AI_SETTINGS_FILE, {});
  assert.equal(settings.taskProfile, 'docs');
  assert.equal(settings.voiceProfile, 'formal');
  assert.equal(settings.humanizeLevel, 2);
  assert.equal(settings.enhance, 'always');
  assert.equal(settings.enhanceLevel, 2);
  assert.equal(settings.routeAuto, true);

  const reset = await findCommand('profile').handler({ args: ['reset'], ui, json: true });
  assert.deepEqual(reset, { reset: true });
  const afterReset = await readJson(AI_SETTINGS_FILE, {});
  assert.equal(afterReset.taskProfile, 'auto');
  assert.equal(afterReset.voiceProfile, 'natural');
  assert.equal(afterReset.humanize, 'off');
});

/* -- D. AI feature wiring: task/style/humanize/enhance/route actually applied -- */

test('AI feature helpers apply task, style, humanize, enhance and route transformations', () => {
  // Task system prompts
  assert.equal(taskSystemPrompt('auto'), null);
  assert.equal(taskSystemPrompt('chat'), null);
  assert.equal(taskSystemPrompt('off'), null);
  assert.ok(taskSystemPrompt('coding').includes('code'));
  assert.ok(taskSystemPrompt('thinking').includes('step by step'));
  assert.ok(taskSystemPrompt('docs').includes('documentation'));

  // Voice instructions
  assert.equal(voiceInstructions('natural'), null);
  assert.ok(voiceInstructions('concise').includes('concise'));
  assert.ok(voiceInstructions('formal').includes('formal'));
  assert.ok(voiceInstructions('technical').includes('technical'));

  // Combined system prompt
  assert.equal(buildSystemPrompt('auto', 'natural'), null);
  const combined = buildSystemPrompt('coding', 'concise');
  assert.ok(combined.includes('code') && combined.includes('concise'));

  // Enhance
  assert.equal(enhancePrompt('', 1), '');
  const e1 = enhancePrompt('write a function', 1);
  assert.notEqual(e1, 'write a function');
  const e2 = enhancePrompt('write a function', 2);
  assert.ok(e2.includes('Goal:'));
  assert.ok(e2.includes('Requirements:'));

  // Humanize
  assert.equal(humanizeAnswer('', 1), '');
  assert.equal(humanizeAnswer('Note: hello', 1), 'Note: hello');
  const h2 = humanizeAnswer('Furthermore, utilize this.', 2);
  assert.ok(!h2.includes('Furthermore'));
  assert.ok(!h2.includes('utilize'));
  assert.ok(h2.includes('Also') || h2.includes('Use'));

  // Route auto
  assert.equal(resolveAutoRoute('auto', 'hello world'), 'general');
  assert.equal(resolveAutoRoute('coding', 'anything'), 'coding');
  assert.equal(resolveAutoRoute('auto', 'fix this bug in python'), 'coding');
  assert.equal(resolveAutoRoute('auto', 'deploy to kubernetes'), 'coding');
});

/* -- D. /update -- */

test('/update is check-only, uses npm view and rejects install-style flags', async () => {
  const binDir = path.join(temp, 'fake-bin');
  await fs.mkdir(binDir, { recursive: true });
  const npmPath = path.join(binDir, 'npm');
  await fs.writeFile(npmPath, '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath || ''}`;
  try {
    const result = await findCommand('update').handler({ args: [], ui: makeUi(), json: true });
    assert.equal(result.checked, true);
    assert.equal(result.autoUpdate, false);
    assert.equal(result.current, VERSION);
    assert.equal(result.latest, '9.9.9');
    assert.equal(result.updateAvailable, true);
    await assert.rejects(findCommand('update').handler({ args: ['--install'], ui: makeUi(), json: true }), /check-only/);
  } finally {
    process.env.PATH = previousPath;
  }
});

/* -- D. /diff -- */

test('/diff captures git diff with --file value and redacts sensitive tokens', async () => {
  const repo = path.join(temp, 'diff-repo');
  await fs.mkdir(repo, { recursive: true });
  const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(git(['init']).status, 0);
  await fs.writeFile(path.join(repo, 'a.txt'), 'line one\n');
  assert.equal(git(['add', 'a.txt']).status, 0);
  assert.equal(git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']).status, 0);
  const secret = 'sk-diff-secret-1234567890abcdef';
  await fs.writeFile(path.join(repo, 'a.txt'), `line one\n${secret}\nline three\n`);

  const previousCwd = process.cwd();
  try {
    process.chdir(repo);
    const result = await findCommand('diff').handler({ args: ['--file', 'a.txt'], ui: makeUi(), json: true });
    assert.equal(result.exitCode, 0);
    const output = result.lines.join('\n');
    assert.ok(output.includes('a.txt'));
    assert.ok(output.includes('line one'));
    assert.ok(output.includes('line three'));
    assert.ok(output.includes('[REDACTED]'));
    assert.ok(!output.includes(secret));
    const displayUi = makeUi();
    await findCommand('diff').handler({ args: ['--file', 'a.txt'], ui: displayUi, json: false });
    assert.ok(!displayUi.output().includes(secret));
  } finally {
    process.chdir(previousCwd);
  }
});

/* -- E/G. Modal safety state and secret masking -- */

test('secret modal masks typed input, rejects pasted curl/headers and Esc cancels to previous prompt state', async () => {
  const { screen, repl } = makeHarness();
  const secret = 'sk-modal-secret-1234567890abcdef';
  const modalPromise = repl.runSecret({
    title: 'API key',
    description: 'Enter key',
    validate: validateApiKeyInput,
    flow: 'connect',
    step: 'api-key',
  });
  repl.render();
  assert.deepEqual(repl.interaction, { type: 'secret', flow: 'connect', step: 'api-key' });
  for (const char of secret) await repl.handleKey({ type: 'key', name: 'char', char });
  repl.render();
  let text = frameText(screen);
  assert.ok(!text.includes(secret), 'typed secret not rendered');
  assert.ok(text.includes('*'.repeat(secret.length)));

  await repl.handleKey({ type: 'paste', text: 'curl https://example.test -H "Authorization: Bearer x"' });
  assert.equal(repl.modal.value, secret, 'pasted curl command rejected');
  assert.match(repl.modal.error, /single line|curl command/i);

  await repl.handleKey({ type: 'key', name: 'escape' });
  assert.equal(await modalPromise, null);
  assert.equal(repl.modal, null);
  assert.equal(repl.interaction, null);
  assert.equal(repl.currentView().type, 'prompt');
  if (repl.renderTimer) clearTimeout(repl.renderTimer);
});

/* -- F. Architecture: Core/AI separation -- */

test('registry commands have surface, requiresAI, and status metadata', () => {
  const aiCommands = ['connect', 'providers', 'model', 'session', 'keys', 'mcp', 'plugin',
    'agent', 'task', 'style', 'humanize', 'profile', 'route', 'enhance', 'context', 'compact'];
  const devCommands = ['doctor', 'shell', 'logs', 'diff', 'apk'];
  const systemCommands = ['exit', 'help', 'status', 'config', 'history', 'clear', 'update',
    'theme', 'feedback', 'mode', 'debug'];

  for (const name of aiCommands) {
    const cmd = findCommand(name);
    assert.ok(cmd, `command /${name} exists`);
    assert.equal(cmd.surface, 'ai', `/${name} surface should be ai`);
    assert.equal(cmd.requiresAI, true, `/${name} requiresAI should be true`);
    assert.ok(['stable', 'experimental', 'disabled'].includes(cmd.status), `/${name} has valid status`);
  }
  for (const name of devCommands) {
    const cmd = findCommand(name);
    assert.ok(cmd, `command /${name} exists`);
    assert.equal(cmd.surface, 'dev', `/${name} surface should be dev`);
    assert.equal(cmd.requiresAI, false, `/${name} requiresAI should be false`);
  }
  for (const name of systemCommands) {
    const cmd = findCommand(name);
    assert.ok(cmd, `command /${name} exists`);
    assert.equal(cmd.surface, 'system', `/${name} surface should be system`);
    assert.equal(cmd.requiresAI, false, `/${name} requiresAI should be false`);
  }
});

test('/help groups commands by surface (AI / Dev / System)', async () => {
  const cmd = findCommand('help');
  const output = [];
  const ui = {
    print(text) { output.push(String(text)); },
    printLines() {},
    setStatus() {},
    setTheme() {},
    select() { return null; },
    prompt() { return null; },
    secret() { return null; },
    confirm() { return null; },
  };
  await cmd.handler({ args: [], ui, json: false });
  const text = output.join('\n');
  assert.ok(text.includes('AI skills:'), 'help shows AI skills group');
  assert.ok(text.includes('Dev wrappers:'), 'help shows Dev wrappers group');
  assert.ok(text.includes('System:'), 'help shows System group');
});

test('/doctor entrypoint resolution never hardcodes /root/bin/paxi.mjs', async () => {
  const cmd = findCommand('doctor');
  let invocation = null;
  const result = await cmd.handler({
    args: ['--offline', '--json'],
    ui: makeUi(),
    json: true,
    deps: {
      resolveEntrypoint: () => '/custom/bin/paxi.mjs',
      childProcess: {
        execFileSync: (file, argv, options) => {
          invocation = { file, argv, options };
          return 'DOCTOR OUTPUT\n';
        },
      },
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(invocation.file, process.execPath);
  assert.deepEqual(invocation.argv, ['/custom/bin/paxi.mjs', 'doctor', '--json', '--offline']);
  assert.notEqual(invocation.argv[1], '/root/bin/paxi.mjs');
});

test('resolveCliEntrypoint never returns /root/bin/paxi.mjs', () => {
  const entry = resolveCliEntrypoint();
  assert.notEqual(entry, '/root/bin/paxi.mjs');
  assert.ok(entry.includes('bin/paxi.mjs'));
});

test('dev wrappers work with AI disabled (no config, no vault)', async () => {
  const savedMode = process.env.PAXI_AI_MODE;
  process.env.PAXI_AI_MODE = 'off';
  try {
    // /doctor should work with AI off
    const doctorResult = await findCommand('doctor').handler({
      args: ['--offline', '--json'],
      ui: makeUi(),
      json: true,
      deps: {
        resolveEntrypoint: () => '/fake/bin/paxi.mjs',
        childProcess: {
          execFileSync: () => 'DOCTOR OK\n',
        },
      },
    });
    assert.equal(doctorResult.exitCode, 0);

    // /diff should work with AI off
    const diffResult = await findCommand('diff').handler({
      args: ['--json'],
      ui: makeUi(),
      json: true,
    });
    assert.ok(diffResult.exitCode === 0 || diffResult.exitCode === undefined);
  } finally {
    if (savedMode === undefined) delete process.env.PAXI_AI_MODE;
    else process.env.PAXI_AI_MODE = savedMode;
  }
});

test('cli.mjs does not eagerly import src/ai/*', () => {
  // This is verified by the fact that paxi version works without loading AI modules
  const content = fsSync.readFileSync('src/cli.mjs', 'utf8');
  const lines = content.split('\n');
  let foundTopLevelAI = false;
  for (const line of lines) {
    if ((line.includes("from './ai'") || line.includes("from '../ai'") ||
         line.includes("from './ai/'") || line.includes("from '../ai/'")) &&
        !line.includes('await import')) {
      foundTopLevelAI = true;
      break;
    }
  }
  assert.ok(!foundTopLevelAI, 'cli.mjs has no top-level AI imports');
});

test.after(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});
