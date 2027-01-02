/**
 * PAXI AI Studio command registry.
 *
 * Single source of truth for all slash commands. Every command is defined here
 * as data (name, aliases, description, args, requiresTTY, destructive, handler).
 * The `/` palette, `/help`, CLI `--help`, and non-TTY `paxi ai <command>` subcommands
 * are all generated from this registry so TUI and CLI never drift.
 */

import { PROVIDERS, AI_ROLES } from './providers.mjs';
import { getConfig, setConfigValues } from '../lib/config.mjs';
import { getProviderKey, saveProviderKey, removeProviderKey, listVaultProviders,
  vaultExists, providerEnvironmentNames, unlockVault,
  saveVaultSecret, getVaultSecret, removeVaultSecret } from './vault.mjs';
import { getProviderBaseUrl, saveProviderEndpoint, saveAiRoute, discoverModels,
  resolveConfiguredRoute, unlockProviderKeyForRequest, validateProviderEndpoint } from './studio.mjs';
import { requestModel, modelListEndpoint } from './transport.mjs';
import { getModelCatalog, listInstalledModels } from './models.mjs';
import { redactSensitiveText } from '../lib/redact.mjs';
import { readJson, writeJsonSecure, updateJsonSecure, removeFile } from '../lib/safe-store.mjs';
import { AI_VAULT_FILE, CONFIG_DIR } from '../lib/paths.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fsSync from 'node:fs';
import { runProcess, commandExists, sanitizedEnvironment } from '../lib/process.mjs';
import { VERSION } from '../lib/version.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { stylize } from './tui.mjs';
import { detectAllProviders, readyCount, detectProvider, redactProviderResult } from './provider-discovery.mjs';
import { findConfigPaxi, loadConfigPaxi, validateConfigPaxi, redactConfig, AI_CONFIG_PAXI_ENV, stripComments, expandEnvsDeep, readStdinUntilEOF } from './config-paxi.mjs';

/* ------------------------------------------------------------------ */
/* Paths for AI Studio state (sessions, plugins, MCP, settings, logs) */
/* ------------------------------------------------------------------ */

function dataDir() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'paxi');
}
export const AI_SESSIONS_DIR = path.join(dataDir(), 'sessions');
export const AI_PLUGINS_DIR = path.join(dataDir(), 'plugins');
export const AI_MCP_FILE = path.join(CONFIG_DIR, 'ai-mcp.json');
export const AI_SETTINGS_FILE = path.join(CONFIG_DIR, 'ai-settings.json');
export const AI_HISTORY_FILE = path.join(dataDir(), 'history.json');
export const AI_LAST_SESSION_FILE = path.join(dataDir(), 'last-session.json');
export const AI_LOG_FILE = path.join(dataDir(), 'ai-studio.log');

export function secretMask(value) {
  if (!value) return 'not saved';
  const key = String(value);
  return key.length < 8 ? 'saved' : `${key.slice(0, 3)}${'•'.repeat(Math.min(8, Math.max(4, key.length - 7)))}${key.slice(-4)}`;
}

export function redactObject(value) {
  const text = JSON.stringify(value);
  const { text: redacted } = redactSensitiveText(text);
  try { return JSON.parse(redacted); } catch { return { redacted: '[REDACTED]' }; }
}

/* ------------------------------------------------------------------ */
/* CLI entrypoint resolution, child process wrappers and shared helpers */
/* ------------------------------------------------------------------ */

const PAXI_PACKAGE_NAME = '@paxi-devkit/devkit';

function defaultIsFile(candidate) {
  try { return fsSync.statSync(candidate).isFile(); } catch { return false; }
}

/**
 * Resolve the PAXI CLI entrypoint without hardcoding a cwd or machine path.
 * 1. Prefer a valid process.argv[1] that actually points at a PAXI CLI file.
 * 2. Resolve the installed package's package.json via createRequire and read its bin mapping.
 * 3. Walk upward from this module to the package root (local repo / linked layouts).
 * Throws a clean error listing attempted locations when none can be validated.
 */
export function resolveCliEntrypoint(options = {}) {
  const {
    argv = process.argv,
    moduleUrl = import.meta.url,
    resolveModule = null,
    isFile = defaultIsFile,
    realpath = (value) => { try { return fsSync.realpathSync(value); } catch { return value; } },
  } = options || {};
  const attempted = [];
  const addAttempt = (source, value) => {
    const label = value ? String(value) : '(not resolved)';
    if (!attempted.some((entry) => entry.path === label)) attempted.push({ source, path: label });
  };

  const packageBinFromJson = (packageJsonPath) => {
    let pkg;
    try { pkg = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8')); } catch { return null; }
    if (pkg?.name && pkg.name !== PAXI_PACKAGE_NAME) return null;
    let bin = pkg?.bin;
    if (bin && typeof bin === 'object') bin = bin.paxi || Object.values(bin)[0];
    if (typeof bin !== 'string' || !bin.trim() || /[\r\n\0]/.test(bin)) return null;
    return path.resolve(path.dirname(packageJsonPath), bin);
  };

  const looksLikePaxiCli = (candidate) => {
    const base = path.basename(candidate).toLowerCase();
    if (/^paxi(?:\.(?:mjs|cjs|js))?$/.test(base)) return true;
    return /(?:^|[\\/])bin[\\/]paxi(?:\.(?:mjs|cjs|js))?$/i.test(candidate);
  };

  // 1. Prefer process.argv[1] when it is a real PAXI CLI entrypoint (including npm bin symlinks).
  const argv1 = Array.isArray(argv) ? argv[1] : null;
  if (argv1) {
    const resolvedArgv = path.resolve(String(argv1));
    const realArgv = realpath(resolvedArgv);
    if ((looksLikePaxiCli(realArgv) || looksLikePaxiCli(resolvedArgv)) && isFile(realArgv)) {
      return realArgv;
    }
    addAttempt('process.argv[1]', argv1);
  }

  // 2. Resolve @paxi-devkit/devkit/package.json through Node module resolution.
  let requireForModule;
  try {
    requireForModule = createRequire(moduleUrl);
  } catch (error) {
    addAttempt('createRequire(moduleUrl)', null);
  }
  const resolve = typeof resolveModule === 'function'
    ? resolveModule
    : (specifier) => requireForModule.resolve(specifier);

  let resolvedPackageJson = null;
  try {
    resolvedPackageJson = resolve(`${PAXI_PACKAGE_NAME}/package.json`);
  } catch {
    addAttempt(`resolve ${PAXI_PACKAGE_NAME}/package.json`, null);
  }
  if (resolvedPackageJson) {
    const candidate = packageBinFromJson(resolvedPackageJson);
    if (candidate) {
      const realCandidate = realpath(candidate);
      if (isFile(realCandidate)) return realCandidate;
      addAttempt(`bin from ${resolvedPackageJson}`, realCandidate);
    } else {
      addAttempt(`bin from ${resolvedPackageJson}`, null);
    }
  }

  // 3. Walk up from the module directory looking for the package root.
  let directory;
  try { directory = path.dirname(fileURLToPath(moduleUrl)); }
  catch { directory = null; }
  let walked = false;
  while (directory) {
    walked = true;
    const packageJsonPath = path.join(directory, 'package.json');
    if (isFile(packageJsonPath)) {
      let pkg = null;
      try { pkg = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8')); } catch {}
      if (pkg?.name === PAXI_PACKAGE_NAME) {
        const candidate = packageBinFromJson(packageJsonPath);
        if (candidate) {
          const realCandidate = realpath(candidate);
          if (isFile(realCandidate)) return realCandidate;
          addAttempt(`package root ${packageJsonPath}`, realCandidate);
        } else {
          addAttempt(`package root ${packageJsonPath}`, null);
        }
        break;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (!walked) addAttempt('package root walk', null);

  const detail = attempted.length
    ? attempted.map((entry) => `${entry.source}: ${entry.path}`).join('; ')
    : 'no candidates';
  const error = new Error(`Could not resolve the PAXI CLI entrypoint. Attempted: ${detail}`);
  error.code = 'PAXI_CLI_ENTRY_NOT_FOUND';
  error.attempted = attempted;
  throw error;
}

function getChildProcess() {
  return createRequire(import.meta.url)('node:child_process');
}

function normalizeChildResult(value) {
  if (value && typeof value === 'object') {
    return {
      stdout: value.stdout == null ? '' : String(value.stdout),
      stderr: value.stderr == null ? '' : String(value.stderr),
      status: Number.isInteger(value.status) ? value.status : (value.status == null ? 0 : Number(value.status)),
    };
  }
  return { stdout: value == null ? '' : String(value), stderr: '', status: 0 };
}

/** Run the existing PAXI CLI as a child process and capture stdout/stderr/exit code. */
function runPaxiCli(args, { timeoutMs = 120000, maxBuffer = 50 * 1024 * 1024, deps = {} } = {}) {
  const entrypoint = typeof deps.resolveEntrypoint === 'function'
    ? deps.resolveEntrypoint()
    : resolveCliEntrypoint();
  const cp = deps.childProcess || getChildProcess();
  const execFileSync = typeof deps.execFileSync === 'function' ? deps.execFileSync : cp?.execFileSync;
  if (typeof execFileSync !== 'function') {
    return { entrypoint, stdout: '', stderr: 'child_process.execFileSync is unavailable.', status: 1, error: 'child_process.execFileSync is unavailable.' };
  }
  const env = { ...sanitizedEnvironment() };
  try {
    const raw = execFileSync(process.execPath, [entrypoint, ...args], {
      encoding: 'utf8', maxBuffer, timeout: timeoutMs, env,
    });
    return { entrypoint, ...normalizeChildResult(raw), error: null };
  } catch (error) {
    const normalized = normalizeChildResult(error && typeof error === 'object' ? error : {});
    let status = normalized.status;
    if (Number.isInteger(error?.status)) status = error.status;
    else if (Number.isInteger(error?.code)) status = error.code;
    if (!status || status === 0) status = 1;
    return {
      entrypoint,
      stdout: normalized.stdout,
      stderr: normalized.stderr,
      status,
      error: error?.message || String(error),
    };
  }
}

function canPrompt(ui, json = false) {
  if (json) return false;
  return Boolean(ui?.repl) || Boolean(process.stdin?.isTTY);
}

async function refreshUiSettings(ui) {
  let settings = {};
  try { settings = await readJson(AI_SETTINGS_FILE, {}); } catch {}
  if (ui?.repl) {
    ui.repl.cachedSettings = settings;
    ui.setTheme?.(settings.theme || 'default');
    ui.repl.requestRender?.();
  } else {
    ui?.setTheme?.(settings.theme || 'default');
  }
  return settings;
}

async function getApiKeyForProvider(providerId, { ui = null, passphrase = null, json = false } = {}) {
  const provider = PROVIDERS[providerId];
  if (!provider) throw new Error(`Unknown AI provider "${providerId}".`);
  if (provider.category === 'local') return null;
  for (const envName of providerEnvironmentNames(providerId)) {
    if (process.env[envName]) return process.env[envName];
  }
  if (process.env.PAXI_AI_API_KEY) return process.env.PAXI_AI_API_KEY;
  if (!(await vaultExists().catch(() => false))) return null;
  const saved = await listVaultProviders().catch(() => []);
  if (!saved.includes(providerId)) return null;
  let pass = resolvePassphraseValue(passphrase, null);
  if (!pass && canPrompt(ui, json)) {
    pass = await ui.secret({
      title: 'Unlock AI vault',
      description: `Enter the PAXI AI vault passphrase to unlock ${provider.name} (hidden).`,
      validate: validateVaultPassphrase,
      flow: 'vault',
      step: 'unlock',
    });
  }
  if (!pass) return null;
  if (!validateVaultPassphrase(pass).ok) return null;
  await unlockVault(pass);
  return getProviderKey(providerId, { passphrase: pass });
}

function capturedCliText(result) {
  let output = result.stdout || '';
  if (result.stderr) {
    if (output && !output.endsWith('\n')) output += '\n';
    output += `STDERR:\n${result.stderr}`;
  }
  return redactSensitiveText(output).text;
}

function cliFailureHint(error, result = null) {
  const lines = [];
  if (error) {
    const detail = result?.stderr ? redactSensitiveText(result.stderr).text.trim() : '';
    lines.push(detail || redactSensitiveText(error.message || String(error)).text);
  }
  if (result?.entrypoint) lines.push(`Entrypoint: ${result.entrypoint}`);
  return lines;
}

/** Append a redacted line to the local AI Studio log file. Never stores secrets. */
export async function appendStudioLog(level, message, meta = null) {
  try {
    const safeMessage = redactSensitiveText(String(message ?? '')).text.replace(/[\r\n]+/g, ' ');
    const safeMeta = meta ? redactSensitiveText(JSON.stringify(meta)).text : null;
    const line = `${new Date().toISOString()} ${String(level || 'info').toUpperCase()} ${safeMessage}${safeMeta ? ` ${safeMeta}` : ''}\n`;
    const dir = path.dirname(AI_LOG_FILE);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    await fs.appendFile(AI_LOG_FILE, line, { mode: 0o600 }).catch(() => {});
  } catch {}
}

async function readStudioLogs(limit = 500) {
  try {
    const text = await fs.readFile(AI_LOG_FILE, 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit);
  } catch { return []; }
}

export function validateApiKeyInput(value) {
  const raw = String(value ?? '');
  if (!raw) return { ok: false, error: 'Enter an API key.' };
  if (/[\r\n]/.test(raw)) return { ok: false, error: 'API key must be a single line.' };
  if (/\bcurl\b|(?:^|\s)-H(?:\s|$)|--header/i.test(raw)) {
    return { ok: false, error: 'Paste only the API key, not a curl command or headers.' };
  }
  if (raw.length < 8 || raw.length > 4096 || /[\s\0]/.test(raw)) {
    return { ok: false, error: 'API key must be 8–4096 characters with no spaces or control characters.' };
  }
  return { ok: true, value: raw };
}

function validateVaultPassphrase(value) {
  const raw = String(value ?? '');
  if (raw.length < 10 || raw.length > 1024) {
    return { ok: false, error: 'AI vault passphrase must contain 10–1024 characters.' };
  }
  return { ok: true, value: raw };
}

function resolvePassphraseValue(passphrase, flags = null) {
  const envName = flags?.values?.['--passphrase-env'] || null;
  if (envName) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new Error('Invalid --passphrase-env variable name.');
    const value = process.env[envName];
    if (!value) throw new Error(`Environment variable ${envName} is not set.`);
    return value;
  }
  return passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE || null;
}

function isInteractiveUi(ui, json = false) {
  if (json) return false;
  return Boolean(ui?.repl) || (Boolean(process.stdin?.isTTY) && typeof ui?.select === 'function');
}

function validateProviderBaseUrlValue(providerId, value, { allowBlank = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    if (allowBlank) return { ok: true, value: '' };
    return { ok: false, error: 'Enter a base URL.' };
  }
  try {
    const parsed = validateProviderEndpoint(providerId, raw);
    return { ok: true, value: parsed.toString().replace(/\/$/, '') };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function testProviderConnection({ provider, apiKey, baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  if (!provider) throw new Error('Unknown provider.');
  let effectiveBaseUrl = baseUrl;
  if (!effectiveBaseUrl) effectiveBaseUrl = await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl);
  if (provider.category === 'local') {
    const localEndpoint = modelListEndpoint(provider.id, effectiveBaseUrl || provider.baseUrl);
    const started = Date.now();
    try {
      const response = await fetchImpl(localEndpoint, { signal: AbortSignal.timeout(timeoutMs) });
      const payload = await response.json().catch(() => null);
      const rows = payload?.data || payload?.models || [];
      const rawError = response.ok ? null : (payload?.error?.message || payload?.message || `HTTP ${response.status}`);
      return {
        ok: Boolean(response.ok),
        status: response.ok ? 'connected' : 'error',
        local: true,
        latencyMs: Date.now() - started,
        modelCount: Array.isArray(rows) ? rows.length : 0,
        error: rawError ? redactSensitiveText(String(rawError)).text.slice(0, 500) : null,
        endpoint: `${localEndpoint.origin}${localEndpoint.pathname}`,
      };
    } catch (error) {
      return {
        ok: false, status: 'error', local: true, latencyMs: Date.now() - started, modelCount: 0,
        error: redactSensitiveText(error?.message || String(error)).text.slice(0, 500),
        endpoint: `${localEndpoint.origin}${localEndpoint.pathname}`,
      };
    }
  }
  const endpoint = modelListEndpoint(provider.id, effectiveBaseUrl || provider.baseUrl);
  const headers = {};
  if (provider.protocol === 'anthropic') { headers['x-api-key'] = apiKey; headers['anthropic-version'] = '2023-06-01'; }
  else if (provider.protocol === 'gemini') { headers['x-goog-api-key'] = apiKey; }
  else if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const started = Date.now();
  try {
    const response = await fetchImpl(endpoint, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const payload = await response.json().catch(() => null);
    const rows = payload?.data || payload?.models || [];
    const rawError = response.ok ? null : (payload?.error?.message || payload?.message || `HTTP ${response.status}`);
    return {
      ok: Boolean(response.ok),
      status: response.ok ? 'connected' : 'error',
      latencyMs: Date.now() - started,
      modelCount: Array.isArray(rows) ? rows.length : 0,
      error: rawError ? redactSensitiveText(String(rawError)).text.slice(0, 500) : null,
      endpoint: `${endpoint.origin}${endpoint.pathname}`,
    };
  } catch (error) {
    return {
      ok: false, status: 'error', latencyMs: Date.now() - started, modelCount: 0,
      error: redactSensitiveText(error?.message || String(error)).text.slice(0, 500),
      endpoint: `${endpoint.origin}${endpoint.pathname}`,
    };
  }
}

async function updateModelSettings(providerId, model, { role = 'general', ui = null } = {}) {
  if (role !== 'general') return;
  try {
    const settings = await readJson(AI_SETTINGS_FILE, {});
    settings.defaultModel = model;
    settings.defaultProvider = providerId;
    if (!settings.variant) settings.variant = 'default';
    await writeJsonSecure(AI_SETTINGS_FILE, settings);
    if (ui?.repl) {
      ui.repl.cachedSettings = settings;
      ui.repl.requestRender?.();
    } else {
      await refreshUiSettings(ui);
    }
  } catch {}
}

async function applyActiveSessionToUi(ui, session) {
  if (!ui?.repl || !session) return;
  ui.repl.activeSession = session;
  ui.repl.requestRender?.();
}

function parseAgentFrontmatter(content) {
  const match = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw) return {};
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  const parseScalar = (value) => {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed.slice(1, -1).split(',').map((v) => v.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    }
    if (/^(true|false)$/i.test(trimmed)) return /^true$/i.test(trimmed);
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    return trimmed.replace(/^['"]|['"]$/g, '');
  };
  const result = {};
  let currentListKey = null;
  let currentParent = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indentMatch = /^(\s+)(.*)$/.exec(line);
    if (indentMatch) {
      const nested = indentMatch[2];
      const listMatch = nested.match(/^-\s+(.*)$/);
      if (listMatch && currentListKey) {
        if (!Array.isArray(result[currentListKey])) result[currentListKey] = [];
        result[currentListKey].push(parseScalar(listMatch[1]));
        continue;
      }
      const nestedKv = nested.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (nestedKv && currentParent) {
        if (!result[currentParent] || typeof result[currentParent] !== 'object' || Array.isArray(result[currentParent])) result[currentParent] = {};
        result[currentParent][nestedKv[1]] = parseScalar(nestedKv[2]);
        currentListKey = null;
        continue;
      }
      const nestedList = nested.match(/^-\s+(.*)$/);
      if (nestedList && currentParent) {
        if (!Array.isArray(result[currentParent])) result[currentParent] = [];
        result[currentParent].push(parseScalar(nestedList[1]));
      }
      continue;
    }
    const listMatch = line.match(/^-\s+(.*)$/);
    if (listMatch && currentListKey) {
      if (!Array.isArray(result[currentListKey])) result[currentListKey] = [];
      result[currentListKey].push(parseScalar(listMatch[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    currentParent = null;
    const key = kv[1];
    const rawValue = kv[2].trim();
    if (!rawValue) {
      currentListKey = key;
      result[key] = [];
      if (key === 'tools') { currentParent = 'tools'; result.tools = {}; }
      continue;
    }
    currentListKey = null;
    result[key] = parseScalar(rawValue);
  }
  return result;
}

/**
 * Interactive /connect wizard. Each visual step is a distinct modal state and
 * Esc (null) cancels the whole flow before any key or endpoint is saved.
 */
export async function runConnectWizard({ ui, passphrase = null, flags = null, deps = {} }) {
  const vault = {
    listVaultProviders: deps.listVaultProviders || listVaultProviders,
    vaultExists: deps.vaultExists || vaultExists,
    unlockVault: deps.unlockVault || unlockVault,
    getProviderKey: deps.getProviderKey || getProviderKey,
    saveProviderKey: deps.saveProviderKey || saveProviderKey,
    saveProviderEndpoint: deps.saveProviderEndpoint || saveProviderEndpoint,
    getProviderBaseUrl: deps.getProviderBaseUrl || getProviderBaseUrl,
    fetch: deps.fetch || globalThis.fetch,
    providerEnvironmentNames: deps.providerEnvironmentNames || providerEnvironmentNames,
  };
  const saved = await vault.listVaultProviders().catch(() => []);
  const page = ui?.repl?.commandPage || null;
  const initialLineCount = page?.lines?.length ?? 0;
  const cancel = () => {
    if (page && page.lines.length > initialLineCount) page.lines.length = initialLineCount;
    return { cancelled: true };
  };

  const providerItems = Object.values(PROVIDERS).map((provider) => {
    const envNames = vault.providerEnvironmentNames(provider.id);
    const activeEnv = envNames.find((name) => process.env[name]);
    const configured = provider.category === 'local' || saved.includes(provider.id) || Boolean(activeEnv);
    const source = provider.category === 'local'
      ? 'local'
      : activeEnv ? `env:${activeEnv}` : saved.includes(provider.id) ? 'vault' : 'not configured';
    return {
      id: provider.id,
      label: `${provider.name} (${provider.id})`,
      description: `${provider.category} · ${provider.region} · ${source}${configured ? '' : ''}`,
      searchText: `${provider.id} ${provider.name} ${provider.region} ${provider.category} ${source}`,
    };
  });

  const providerId = await ui.select({
    title: 'Connect a provider',
    description: 'Choose a provider. Type to filter the list.',
    descriptionLines: ['Esc cancels without saving.'],
    items: providerItems,
    filterable: true,
    flow: 'connect',
    step: 'provider',
  });
  if (!providerId) return cancel();
  const provider = PROVIDERS[providerId];
  if (!provider) throw new Error(`Unknown provider "${providerId}".`);

  let apiKey = null;
  if (provider.category !== 'local') {
    apiKey = await ui.secret({
      title: `${provider.name} API key`,
      description: 'Paste or type a single-line API key. Input is masked with * and never displayed.',
      validate: validateApiKeyInput,
      flow: 'connect',
      step: 'api-key',
    });
    if (!apiKey) return cancel();
    const validated = validateApiKeyInput(apiKey);
    if (!validated.ok) throw new Error(validated.error);
    apiKey = validated.value;
  }

  const currentBaseUrl = await vault.getProviderBaseUrl(provider.id).catch(() => provider.baseUrl || '');
  const requiresEndpoint = provider.id === 'custom' || provider.category === 'custom';
  const endpointValue = await ui.prompt({
    title: 'Base URL / region (optional)',
    description: `Press Enter to keep ${currentBaseUrl || '(required endpoint)'}. Esc cancels without saving.`,
    initialValue: currentBaseUrl || '',
    allowEmpty: !requiresEndpoint,
    validate: (value) => validateProviderBaseUrlValue(provider.id, value, { allowBlank: !requiresEndpoint }),
    flow: 'connect',
    step: 'endpoint',
  });
  if (endpointValue === null || endpointValue === undefined) return cancel();
  const endpointInput = String(endpointValue || '').trim();
  const effectiveBaseUrl = endpointInput || currentBaseUrl || provider.baseUrl;
  if (requiresEndpoint && !effectiveBaseUrl) throw new Error('Custom provider requires an HTTPS base URL.');
  if (effectiveBaseUrl) {
    const checkedEndpoint = validateProviderBaseUrlValue(provider.id, effectiveBaseUrl, { allowBlank: false });
    if (!checkedEndpoint.ok) throw new Error(checkedEndpoint.error);
  }

  const testChoice = await ui.select({
    title: 'Test connection',
    description: `Explicitly test ${provider.name} before saving?`,
    items: [
      { id: 'test', label: 'Test connection now', description: effectiveBaseUrl },
      { id: 'skip', label: 'Skip test and save' },
    ],
    descriptionLines: ['Esc cancels without saving.'],
    flow: 'connect',
    step: 'test',
  });
  if (!testChoice) return cancel();
  let testResult = null;
  if (testChoice === 'test') {
    testResult = await testProviderConnection({
      provider,
      apiKey,
      baseUrl: effectiveBaseUrl,
      fetchImpl: vault.fetch,
    });
  }

  let storage = 'vault';
  if (provider.id === 'custom' || provider.category === 'custom') {
    const choice = await ui.select({
      title: 'Save custom provider key',
      description: 'Choose where PAXI should store or reference the API key.',
      items: [
        { id: 'vault', label: 'Encrypted vault', description: 'Encrypt the key at rest with your vault passphrase' },
        { id: 'env', label: 'Environment reference', description: 'Do not write the key; use PAXI_AI_API_KEY from the environment' },
      ],
      descriptionLines: ['Esc cancels without saving.'],
      flow: 'connect',
      step: 'storage',
    });
    if (!choice) return cancel();
    storage = choice;
  }

  const endpointChanged = endpointInput && endpointInput !== currentBaseUrl;

  if (provider.category === 'local') {
    try {
      if (endpointChanged) await vault.saveProviderEndpoint(provider.id, effectiveBaseUrl);
    } catch (error) {
      const message = redactSensitiveText(error?.message || String(error)).text;
      ui.printLines([`✖ Could not save local endpoint: ${message}`], { tone: 'error' });
      return { saved: false, provider: provider.id, error: message, test: testResult };
    }
    const lines = [`✓ ${provider.name} local endpoint configured: ${effectiveBaseUrl}`];
    if (testResult) {
      lines.push(testResult.ok
        ? `  ✓ Local endpoint ready (${testResult.latencyMs} ms).`
        : `  ✖ Local connection test failed: ${testResult.error}`);
    }
    ui.print(lines.join('\n'));
    return { provider: provider.id, saved: true, local: true, storage: 'local', endpoint: effectiveBaseUrl, test: testResult };
  }

  if (storage === 'env') {
    try {
      if (endpointChanged) await vault.saveProviderEndpoint(provider.id, effectiveBaseUrl);
    } catch (error) {
      const message = redactSensitiveText(error?.message || String(error)).text;
      ui.printLines([`✖ Could not save custom endpoint: ${message}`], { tone: 'error' });
      return { saved: false, storage: 'env', provider: provider.id, error: message, test: testResult };
    }
    const envName = providerEnvironmentNames(provider.id)[0] || 'PAXI_AI_API_KEY';
    const lines = [
      `✓ Custom provider configured with environment reference ${envName}. No API key was written to disk.`,
      `  Export ${envName} in your shell before making requests. Key (${secretMask(apiKey)}) will not be shown again.`,
    ];
    if (endpointChanged) lines.push(`  Endpoint: ${effectiveBaseUrl}`);
    if (testResult) {
      lines.push(testResult.ok
        ? `  ✓ Connection test passed in ${testResult.latencyMs} ms (${testResult.modelCount} models).`
        : `  ✖ Connection test failed: ${testResult.error}`);
    }
    ui.print(lines.join('\n'));
    return {
      provider: provider.id, saved: false, storage: 'env', keyEnv: envName,
      endpoint: effectiveBaseUrl, masked: secretMask(apiKey), test: testResult,
    };
  }

  // Resolve or prompt for the vault passphrase at the save step.
  let vaultPassphrase = resolvePassphraseValue(passphrase, flags);
  if (!vaultPassphrase) {
    const interactive = isInteractiveUi(ui, false);
    if (!interactive) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
    const vaultPresent = await vault.vaultExists().catch(() => false);
    if (vaultPresent) {
      vaultPassphrase = await ui.secret({
        title: 'Unlock AI vault',
        description: 'Enter your PAXI AI vault passphrase (hidden).',
        validate: validateVaultPassphrase,
        flow: 'connect',
        step: 'passphrase',
      });
    } else {
      vaultPassphrase = await ui.secret({
        title: 'Create AI vault passphrase',
        description: 'Create a passphrase (10+ characters, hidden) to encrypt saved keys.',
        validate: validateVaultPassphrase,
        flow: 'connect',
        step: 'passphrase',
      });
      if (vaultPassphrase === null || vaultPassphrase === undefined) return cancel();
      const confirmed = await ui.secret({
        title: 'Confirm AI vault passphrase',
        description: 'Re-enter the vault passphrase (hidden).',
        validate: validateVaultPassphrase,
        flow: 'connect',
        step: 'passphrase-confirm',
      });
      if (confirmed === null || confirmed === undefined) return cancel();
      if (confirmed !== vaultPassphrase) throw new Error('Passphrases did not match. No key was saved.');
    }
    if (vaultPassphrase === null || vaultPassphrase === undefined) return cancel();
  }
  const passCheck = validateVaultPassphrase(vaultPassphrase);
  if (!passCheck.ok) throw new Error(passCheck.error);

  try {
    if (provider.category !== 'local') {
      if (await vault.vaultExists().catch(() => false)) {
        await vault.unlockVault(vaultPassphrase);
      }
      await vault.saveProviderKey(provider.id, apiKey, vaultPassphrase);
    }
    if (endpointChanged || (provider.id === 'custom' && storage === 'vault')) {
      await vault.saveProviderEndpoint(provider.id, effectiveBaseUrl);
    }
  } catch (error) {
    const message = redactSensitiveText(error?.message || String(error)).text;
    ui.printLines([`✖ Could not save ${provider.name}: ${message}`], { tone: 'error' });
    return { saved: false, provider: provider.id, error: message, test: testResult };
  }

  const lines = [];
  lines.push(`✓ ${provider.name} API key encrypted and saved (${secretMask(apiKey)}). PAXI does not display it again.`);
  if (endpointChanged) lines.push(`  Endpoint: ${effectiveBaseUrl}`);
  if (testResult) {
    lines.push(testResult.ok
      ? `  ✓ Connection test passed in ${testResult.latencyMs} ms (${testResult.modelCount} models).`
      : `  ✖ Connection test failed: ${testResult.error} (${testResult.latencyMs} ms)`);
  }
  ui.print(lines.join('\n'));
  setSessionDirty(true);
  return {
    provider: provider.id, saved: provider.category !== 'local', storage, keySaved: provider.category !== 'local',
    masked: provider.category === 'local' ? null : secretMask(apiKey), endpoint: effectiveBaseUrl, test: testResult,
  };
}

async function collectModelPickerItems({ deps = {} } = {}) {
  const listInstalled = typeof deps.listInstalledModels === 'function' ? deps.listInstalledModels : listInstalledModels;
  const saved = await listVaultProviders().catch(() => []);
  const config = await getConfig();
  const installed = await listInstalled().catch(() => []);
  const loaded = await loadConfigPaxi().catch(() => ({ config: {} }));
  const paxiProviders = loaded.config?.providers && typeof loaded.config.providers === 'object' ? loaded.config.providers : {};
  const routes = config.aiRoutes || {};
  const current = routes.general ? `${routes.general.provider}/${routes.general.model}` : null;
  const items = [];
  const seen = new Set();
  const addItem = (providerId, model, source, category = 'cloud') => {
    const modelId = String(model || '').trim().split(/\s+/)[0];
    if (!providerId || !modelId) return;
    const id = `${providerId}/${modelId}`;
    if (seen.has(id)) return;
    seen.add(id);
    const provider = PROVIDERS[providerId];
    const marker = id === current ? 'current · ' : '';
    items.push({
      id,
      label: `${provider?.name || providerId} · ${modelId}`,
      description: `${marker}${category} · ${source}`,
      searchText: `${id} ${provider?.name || ''} ${modelId} ${category} ${source} ${marker}`,
    });
  };

  for (const provider of Object.values(PROVIDERS)) {
    if (provider.category === 'local') continue;
    const envNames = providerEnvironmentNames(provider.id);
    const activeEnv = envNames.find((name) => process.env[name]);
    const profile = paxiProviders[provider.id];
    const configured = saved.includes(provider.id)
      || Boolean(activeEnv)
      || Boolean(config.aiProviderProfiles?.[provider.id]?.baseUrl)
      || Boolean(profile);
    if (!configured) continue;
    const source = activeEnv ? `env:${activeEnv}` : saved.includes(provider.id) ? 'vault' : 'config';
    let models = [];
    if (Array.isArray(profile?.models)) {
      models = profile.models.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter(Boolean);
    }
    if (!models.length) models = provider.suggestedModels || [];
    for (const model of models) addItem(provider.id, model, source, provider.category === 'custom' ? 'custom' : 'cloud');
  }

  const localProviders = Object.values(PROVIDERS).filter((provider) => provider.category === 'local');
  for (const provider of localProviders) {
    const runtime = provider.id === 'ollama' ? 'ollama' : 'llama.cpp';
    const matches = installed.filter((entry) => entry.runtime === runtime || (runtime === 'llama.cpp' && entry.runtime === 'llamacpp'));
    for (const entry of matches) {
      addItem(provider.id, entry.name || entry.entry, 'local installed', 'local');
    }
    for (const model of provider.suggestedModels || []) addItem(provider.id, model, activeRuntimeLabel(provider.id, installed), 'local');
  }
  return items;
}

function activeRuntimeLabel(providerId, installed) {
  const runtime = providerId === 'ollama' ? 'ollama' : 'llama.cpp';
  return installed.some((entry) => entry.runtime === runtime) ? 'local runtime' : 'local starter';
}

async function assignModelRoute({ role = 'general', providerId, model, ui = null, deps = {} }) {
  resolveProvider(providerId);
  const save = typeof deps.saveAiRoute === 'function' ? deps.saveAiRoute : saveAiRoute;
  const result = await save(role, providerId, model);
  await updateModelSettings(providerId, model, { role, ui });
  setSessionDirty(true);
  return result;
}

async function runModelPicker({ ui, deps = {} }) {
  const items = await collectModelPickerItems({ deps });
  if (!items.length) {
    ui.print('No configured provider models or local models found. Run /connect <provider> first or install a local model.');
    return { selected: null, reason: 'no-models' };
  }
  const selected = await ui.select({
    title: 'Select a model',
    description: 'Configured provider models and local models. Type to filter.',
    descriptionLines: ['Enter assigns the general route and updates the status bar · Esc cancels without changes.'],
    items,
    filterable: true,
    flow: 'model',
    step: 'picker',
  });
  if (!selected) return { cancelled: true };
  const slash = selected.indexOf('/');
  const providerId = selected.slice(0, slash);
  const model = selected.slice(slash + 1);
  if (!PROVIDERS[providerId] || !model) throw new Error(`Invalid model selection "${selected}".`);
  const result = await assignModelRoute({ role: 'general', providerId, model, ui, deps });
  ui.print(`✓ General model route set to ${result.provider} / ${result.model}.`);
  return { role: 'general', provider: result.provider, model: result.model };
}

function mcpSecretIdFor(name, envKey) {
  return `mcp:${name}:${envKey}`;
}

async function resolveMcpServerEnv(server, { passphrase = null } = {}) {
  const env = { ...sanitizedEnvironment() };
  const missing = [];
  for (const key of server.envKeys || []) {
    if (process.env[key]) { env[key] = process.env[key]; continue; }
    if (!passphrase) { missing.push(key); continue; }
    const secret = await getVaultSecret(mcpSecretIdFor(server.name, key), { passphrase }).catch(() => null);
    if (secret === null || secret === undefined) missing.push(key);
    else env[key] = secret;
  }
  return { env, missing };
}

function extractMcpTools(result) {
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  return tools
    .map((tool) => ({
      name: String(tool?.name || tool?.id || '').slice(0, 120),
      description: tool?.description ? redactSensitiveText(String(tool.description)).text.slice(0, 240) : '',
    }))
    .filter((tool) => tool.name);
}

function parseJsonRpcPayload(text) {
  const messages = [];
  const trimmed = String(text || '').trim();
  if (!trimmed) return messages;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) messages.push(...parsed);
    else messages.push(parsed);
    return messages;
  } catch {}
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try { messages.push(JSON.parse(line)); } catch {}
  }
  return messages;
}

function parseSseJsonRpc(text) {
  const messages = [];
  for (const event of String(text || '').split(/\r?\n\r?\n/)) {
    const dataLines = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    if (!dataLines.length) continue;
    const data = dataLines.join('\n');
    try {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {}
  }
  return messages;
}

async function probeMcpHttp(server, { timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  const post = async (payload) => {
    const response = await fetchImpl(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = (await response.text()).slice(0, 256 * 1024);
    const contentType = String(response.headers?.get?.('content-type') || '');
    const messages = contentType.includes('text/event-stream') ? parseSseJsonRpc(text) : parseJsonRpcPayload(text);
    return { response, messages };
  };
  const init = await post({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'paxi', version: VERSION } },
  });
  if (!init.response.ok) {
    const detail = init.messages.find((m) => m?.error?.message)?.error?.message || init.messages.find((m) => m?.error)?.error || `HTTP ${init.response.status}`;
    throw new Error(redactSensitiveText(String(detail)).text.slice(0, 300));
  }
  try {
    await fetchImpl(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {}
  const listed = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  if (!listed.response.ok) {
    const detail = listed.messages.find((m) => m?.error?.message)?.error?.message || `HTTP ${listed.response.status}`;
    throw new Error(redactSensitiveText(String(detail)).text.slice(0, 300));
  }
  const resultMessage = listed.messages.find((m) => m?.id === 2) || listed.messages.find((m) => m?.result);
  if (resultMessage?.error) throw new Error(redactSensitiveText(String(resultMessage.error.message || JSON.stringify(resultMessage.error))).text.slice(0, 300));
  return extractMcpTools(resultMessage?.result);
}

async function probeMcpStdio(server, { env, timeoutMs = 5000 } = {}) {
  return await new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let initError = null;
    const timer = setTimeout(() => {
      finish(new Error(`MCP server did not respond within ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref?.();
    const finish = (error, tools = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin?.end(); } catch {}
      try { child?.kill('SIGTERM'); } catch {}
      if (error && !tools) reject(error);
      else resolve(tools || []);
    };
    try {
      child = spawn(server.command, server.args || [], {
        env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
      });
    } catch (error) {
      finish(error);
      return;
    }
    child.stdin?.on?.('error', () => {});
    const send = (payload) => {
      try { child.stdin.write(JSON.stringify(payload) + '\n'); } catch (error) { initError = error; }
    };
    child.on('error', (error) => finish(new Error(`Could not start MCP server: ${error.message}`)));
    child.on('exit', (code, signal) => {
      if (settled) return;
      const detail = stderrBuffer.trim() ? `: ${redactSensitiveText(stderrBuffer.trim()).text.slice(0, 300)}` : '';
      finish(new Error(`MCP server exited before completing the handshake (code=${code ?? 'null'} signal=${signal ?? 'none'})${detail}`));
    });
    child.stderr.on('data', (chunk) => { stderrBuffer = (stderrBuffer + chunk.toString()).slice(-4096); });
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim().startsWith('{')) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) {
            initError = message.error;
            send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
            continue;
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (message.id === 2) {
          if (message.error) {
            finish(new Error(redactSensitiveText(String(message.error.message || JSON.stringify(message.error))).text.slice(0, 300)));
            return;
          }
          finish(null, extractMcpTools(message.result));
          return;
        }
      }
    });
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'paxi', version: VERSION } },
    });
  });
}

async function probeMcpServer(server, { passphrase = null, timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  const started = Date.now();
  if (server.disabled) {
    return { status: 'disabled', tools: [], toolCount: 0, latencyMs: 0, error: null };
  }
  if (server.transport === 'stdio') {
    if (!server.command) return { status: 'error', tools: [], toolCount: 0, latencyMs: 0, error: 'Missing stdio command.' };
    const { env, missing } = await resolveMcpServerEnv(server, { passphrase });
    if (missing.length) {
      return {
        status: 'locked', tools: [], toolCount: 0, latencyMs: Date.now() - started,
        error: `Vault passphrase required to unlock MCP environment secret(s): ${missing.join(', ')}`,
      };
    }
    try {
      const tools = await probeMcpStdio(server, { env, timeoutMs });
      return { status: 'connected', tools, toolCount: tools.length, latencyMs: Date.now() - started, error: null };
    } catch (error) {
      return { status: 'error', tools: [], toolCount: 0, latencyMs: Date.now() - started, error: redactSensitiveText(error?.message || String(error)).text.slice(0, 500) };
    }
  }
  if (server.transport === 'http') {
    if (!server.url) return { status: 'error', tools: [], toolCount: 0, latencyMs: 0, error: 'Missing HTTP endpoint URL.' };
    try {
      const tools = await probeMcpHttp(server, { timeoutMs, fetchImpl });
      return { status: 'connected', tools, toolCount: tools.length, latencyMs: Date.now() - started, error: null };
    } catch (error) {
      return { status: 'error', tools: [], toolCount: 0, latencyMs: Date.now() - started, error: redactSensitiveText(error?.message || String(error)).text.slice(0, 500) };
    }
  }
  return { status: 'error', tools: [], toolCount: 0, latencyMs: 0, error: `Unsupported MCP transport: ${server.transport}` };
}

/* ------------------------------------------------------------------ */
/* Command registry                                                   */
/* ------------------------------------------------------------------ */

export const MODE_PLAN = 'plan';
export const MODE_BUILD = 'build';

// Shell mode is session-scoped; stored in memory only (not persisted to disk).
let shellMode = MODE_BUILD;
let sessionDirty = false;

export function getShellMode() { return shellMode; }
export function setShellMode(mode) { shellMode = mode === MODE_PLAN ? MODE_PLAN : MODE_BUILD; }
export function isSessionDirty() { return sessionDirty; }
export function setSessionDirty(dirty) { sessionDirty = Boolean(dirty); }

const THEMES = Object.freeze(['default', 'dark', 'light', 'ocean', 'mono']);

function providerIds(includeLocal = true) {
  return Object.values(PROVIDERS)
    .filter((p) => includeLocal || p.category !== 'local')
    .map((p) => p.id);
}

function resolveProvider(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  const provider = PROVIDERS[text];
  if (!provider) throw new Error(`Unknown AI provider "${text}". Supported: ${providerIds().join(', ')} (or local).`);
  return provider;
}

function validateProviderIdInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'Enter a provider ID (e.g. google).' };
  if (/[\r\n\0]/.test(text) || /curl|wget|-H|--header|https?:\/\//i.test(text)) {
    return { ok: false, error: 'Enter a provider ID only (e.g. google), not a curl command.' };
  }
  const id = text.toLowerCase();
  if (!PROVIDERS[id]) return { ok: false, error: `Unknown AI provider "${id}". Supported: ${providerIds().join(', ')} (or local).` };
  return { ok: true, value: id };
}

function isDestructiveShellCommand(command) {
  const patterns = [
    /(^|[;&|]\s*)(?:sudo\s+)?rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force)/i,
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\b/i,
    /\bmkfs(?:\.\w+)?\b/i,
    /\bdd\s+if=/i,
    /\b(?:shutdown|reboot|halt|poweroff)\b/i,
    /\b(?:kill|pkill|killall)\s+-9\b/i,
    /\bchmod\s+-R\s+(?:777|000)\b/i,
    /\bchown\s+-R\b/i,
    />\s*\/dev\/(?:sd|nvme|mmcblk)/i,
    /(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/i,
    /:\s*\(\s*\)\s*\{/,
    /\b(?:mv|cp)\s+[^\n]*\s+\/(?:\s|$)/i,
    /\bfind\s+\/[^\n]*-delete\b/i,
    /\b(?:npm|pnpm|yarn)\s+publish\b/i
  ];
  return patterns.some((p) => p.test(command));
}

/* ------------------------------------------------------------------ */
/* Command definitions                                                */
/* ------------------------------------------------------------------ */

export const COMMANDS = Object.freeze([

  // ┌──────────────────────────────────────────────────────────────┐
  // │ CONNECT                                                        │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'connect',
    aliases: ['auth'],
    description: 'Connect a provider: wizard, masked key/OAuth, base URL, test, save to vault.',
    keyHint: 'provider · masked key · test connection',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['status', 'test', 'providers', 'logout', 'import'],
    handler: async ({ args = [], ui, json = false, passphrase = null, deps = {} }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest, ['--key-env', '--base-url', '--passphrase-env', '--file', '--output']);
      const jsonFlag = flags.has('--json') || json;

      const printStatus = async () => {
        const saved = await listVaultProviders();
        const lines = ['AI provider connections:'];
        const providers = [];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category === 'local') {
            lines.push(`  ${id.padEnd(10)} local endpoint ${provider.baseUrl}`);
            providers.push({ id, category: provider.category, configured: true });
            continue;
          }
          const envNames = providerEnvironmentNames(id);
          const activeEnv = envNames.find((n) => process.env[n]);
          const configured = saved.includes(id) || Boolean(activeEnv);
          lines.push(`  ${id.padEnd(10)} ${configured ? `${activeEnv ? `env:${activeEnv}` : 'vault'} · ${secretMask(process.env[activeEnv] || '')}` : 'not configured'}`);
          providers.push({ id, category: provider.category, configured });
        }
        const vaultPresent = await vaultExists();
        lines.push(`Vault: ${vaultPresent ? 'present' : 'not created'}${saved.length ? ` (${saved.join(', ')})` : ''}`);
        lines.push('Key values are never printed.');
        if (jsonFlag) return { providers, vault: vaultPresent };
        ui.print(lines.join('\n'));
        return;
      };

      if (!action) {
        if (isInteractiveUi(ui, json)) return runConnectWizard({ ui, passphrase, flags, deps });
        return printStatus();
      }
      if (action === 'status') return printStatus();

      if (action === 'providers') {
        const noProbe = flags.has('--no-probe') || process.env.PAXI_NO_PROBE === '1';
        const configPaxi = (await loadConfigPaxi().catch(() => ({ config: {} }))).config;
        const results = await detectAllProviders({ probe: !noProbe, noProbe, configPaxi });
        const ready = readyCount(results);
        if (jsonFlag) return { providers: results.map(redactProviderResult), ready, total: results.length };
        const lines = ['PAXI AI providers:'];
        for (const p of results) {
          const statusColor = p.status === 'ready' ? '✓' : p.status === 'missing key' ? '!' : p.status === 'unreachable' ? '✖' : '·';
          lines.push(`  ${statusColor} ${p.id.padEnd(14)} [${p.category}] source=${p.source} status=${p.status}`);
          if (p.baseUrl) lines.push(`            baseURL: ${p.baseUrl}`);
          if (p.suggestedModels.length) lines.push(`            models: ${p.suggestedModels.slice(0, 3).join(', ')}${p.suggestedModels.length > 3 ? '…' : ''}`);
          if (p.action && p.action !== 'configured') lines.push(`            action: /connect ${p.id}`);
        }
        lines.push(`\n${ready} of ${results.length} provider(s) ready. Detection is informational; run /connect <provider> to enable.`);
        ui.print(lines.join('\n'));
        return;
      }

      if (action === 'test') {
        const providerArg = rest.find((a) => !a.startsWith('-')) || null;
        let target = providerArg;
        if (!target) {
          const config = await getConfig();
          const route = config.aiRoutes?.general || config.aiRoutes?.[Object.keys(config.aiRoutes || {})[0]];
          target = route?.provider || null;
        }
        if (!target) throw new Error('No configured provider to test. Run /connect <provider> first.');
        const checked = validateProviderIdInput(target);
        if (!checked.ok) throw new Error(checked.error);
        const provider = PROVIDERS[checked.value];
        let apiKey = null;
        if (provider.category !== 'local') {
          const envName = providerEnvironmentNames(provider.id).find((n) => process.env[n]);
          if (envName) apiKey = process.env[envName];
          if (!apiKey) {
            const saved = await listVaultProviders();
            if (saved.includes(provider.id)) {
              let pass = resolvePassphraseValue(passphrase, flags);
              if (!pass && isInteractiveUi(ui, json)) {
                pass = await ui.secret({
                  title: 'Unlock AI vault',
                  description: `Enter the PAXI AI vault passphrase to test ${provider.name} (hidden).`,
                  validate: validateVaultPassphrase,
                  flow: 'connect',
                  step: 'passphrase',
                });
              }
              if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
              if (!(await vaultExists())) throw new Error('No encrypted AI key vault exists yet. Add a key first.');
              await unlockVault(pass);
              apiKey = await getProviderKey(provider.id, { passphrase: pass });
            }
          }
          if (!apiKey) throw new Error(`No API key configured for ${provider.name}. Use /connect ${provider.id} --key-env <ENV>.`);
        }
        const baseUrl = await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl);
        const result = await testProviderConnection({ provider, apiKey, baseUrl, fetchImpl: deps.fetch || globalThis.fetch });
        if (jsonFlag) return result;
        ui.print(result.ok
          ? `✓ ${provider.id}: connected in ${result.latencyMs} ms (${result.modelCount} models)`
          : `✖ ${provider.id}: ${result.error} (${result.latencyMs} ms)`);
        return;
      }

      if (action === 'logout') {
        const target = rest.find((a) => !a.startsWith('-'));
        if (!target) throw new Error('Usage: /connect logout <provider>');
        const checked = validateProviderIdInput(target);
        if (!checked.ok) throw new Error(checked.error);
        if (!(await vaultExists())) {
          if (jsonFlag) return { provider: checked.value, removed: false };
          ui.print(`No saved key was found for ${checked.value}.`);
          return;
        }
        let pass = resolvePassphraseValue(passphrase, flags);
        if (!pass && isInteractiveUi(ui, json)) {
          pass = await ui.secret({
            title: 'Unlock AI vault',
            description: 'Enter the PAXI AI vault passphrase to remove a key (hidden).',
            validate: validateVaultPassphrase,
            flow: 'connect',
            step: 'passphrase',
          });
        }
        if (!pass) throw new Error('Vault passphrase required to remove a key.');
        const removed = await removeProviderKey(checked.value, pass);
        if (jsonFlag) return { provider: checked.value, removed };
        ui.print(removed ? `✓ Removed the encrypted ${checked.value} API key.` : `No saved key was found for ${checked.value}.`);
        return;
      }

      if (action === 'import') {
        const file = flags.values['--file'] || null;
        const fromStdin = flags.has('--from-stdin');
        let text = '';
        if (file) {
          text = await fs.readFile(file, 'utf8');
        } else if (fromStdin || !process.stdin.isTTY) {
          text = await readStdinUntilEOF(process.stdin);
        } else {
          throw new Error('Usage: /connect import --file <path> | --from-stdin');
        }
        text = text.replace(/\r/g, '');
        if (/\0/.test(text)) throw new Error('Refusing to import config with NUL/binary bytes.');
        if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('Import exceeds 256KB limit.');
        let parsed;
        try {
          const stripped = stripComments(text);
          parsed = JSON.parse(stripped);
        } catch {
          parsed = { providers: { import: { type: 'openai-compatible', baseURL: 'https://api.example.com/v1', apiKeyEnv: 'IMPORTED_KEY' } } };
          for (const line of text.split(/\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq === -1) continue;
            const key = trimmed.slice(0, eq);
            const value = trimmed.slice(eq + 1);
            parsed.env = parsed.env || {};
            parsed.env[key] = value;
          }
        }
        const expanded = expandEnvsDeep(parsed);
        const validation = await validateConfigPaxi(expanded);
        if (!validation.valid) {
          if (jsonFlag) return { valid: false, errors: validation.errors };
          ui.print('✗ Import validation failed:');
          for (const e of validation.errors) ui.print(`  · ${e}`);
          return;
        }
        const previewOutput = { preview: redactConfig(expanded), valid: true, warnings: validation.warnings, note: 'Use --yes to write' };
        if (jsonFlag && !flags.has('--yes')) return previewOutput;
        if (!jsonFlag) {
          ui.print('Import preview (redacted):');
          ui.print(JSON.stringify(previewOutput.preview, null, 2).slice(0, 2000));
        }
        const confirmed = flags.has('--yes');
        if (!confirmed && (process.stdin.isTTY || ui?.repl)) {
          const answer = await ui.confirm({ title: 'Write imported provider config', message: 'Type yes to continue:', flow: 'config', step: 'import-confirm' });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Import cancelled.'); return; }
        }
        if (!confirmed && !process.stdin.isTTY && !ui?.repl) throw new Error('Connect import requires --yes in non-TTY mode.');
        const target = flags.values['--output'] || flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(() => {});
        const existing = await loadConfigPaxi(target).catch(() => ({ config: { providers: {} } }));
        existing.config.providers = { ...(existing.config.providers || {}), ...(expanded.providers || {}) };
        await fs.writeFile(target, JSON.stringify(existing.config, null, 2), { mode: 0o600 });
        if (jsonFlag) return { file: target, written: true, config: redactConfig(existing.config) };
        ui.print(`✓ Wrote provider config to ${target} (0600).`);
        return;
      }

      // connect <provider> [--key-env ENV] [--base-url URL] [--test]
      const providerInput = action;
      const checked = validateProviderIdInput(providerInput);
      if (!checked.ok) throw new Error(checked.error);
      const provider = PROVIDERS[checked.value];
      const keyEnv = flags.values['--key-env'] || null;
      const baseUrl = flags.values['--base-url'] || null;
      const test = flags.has('--test') || flags.has('--t');
      if (provider.category === 'local') {
        if (baseUrl) await saveProviderEndpoint(provider.id, baseUrl);
        if (jsonFlag) return { provider: provider.id, local: true, endpoint: baseUrl || provider.baseUrl, keySaved: false };
        ui.print(`✓ ${provider.name} local endpoint: ${baseUrl || provider.baseUrl}`);
        if (test) ui.print(`  Endpoint: ${baseUrl || provider.baseUrl}`);
        return;
      }
      if (provider.id === 'custom' && !baseUrl) throw new Error('Custom provider requires --base-url <https-url>.');
      if (baseUrl) await saveProviderEndpoint(provider.id, baseUrl);
      let apiKey = null;
      let keySource = 'none';
      if (keyEnv) {
        apiKey = process.env[keyEnv];
        if (!apiKey) throw new Error(`Environment variable ${keyEnv} is not set.`);
        keySource = `env:${keyEnv}`;
      } else {
        const envName = providerEnvironmentNames(provider.id).find((n) => process.env[n]);
        if (envName) { apiKey = process.env[envName]; keySource = `env:${envName}`; }
      }
      if (!apiKey) {
        if (isInteractiveUi(ui, json)) {
          apiKey = await ui.secret({
            title: `${provider.name} API key`,
            description: 'Paste or type a single-line API key (hidden, masked with *).',
            validate: validateApiKeyInput,
            flow: 'connect',
            step: 'api-key',
          });
        }
        if (!apiKey) throw new Error(`No key supplied for ${provider.name}. Pass --key-env <ENV_VAR> or run interactively.`);
      }
      const keyCheck = validateApiKeyInput(apiKey);
      if (!keyCheck.ok) throw new Error(keyCheck.error);
      apiKey = keyCheck.value;
      let pass = resolvePassphraseValue(passphrase, flags);
      if (!pass && isInteractiveUi(ui, json)) {
        const vaultPresent = await vaultExists().catch(() => false);
        pass = await ui.secret({
          title: vaultPresent ? 'Unlock AI vault' : 'Create AI vault passphrase',
          description: vaultPresent ? 'Enter your PAXI AI vault passphrase (hidden).' : 'Create a passphrase (10+ characters, hidden).',
          validate: validateVaultPassphrase,
          flow: 'connect',
          step: 'passphrase',
        });
        if (!pass) { ui.print('Connection cancelled. Nothing was saved.'); return { cancelled: true }; }
      }
      if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE for non-interactive use.');
      const savedEndpoint = baseUrl ? await saveProviderEndpoint(provider.id, baseUrl) : null;
      await saveProviderKey(provider.id, apiKey, pass);
      setSessionDirty(true);
      let testResult = null;
      if (test) {
        const endpointBase = savedEndpoint?.baseUrl || await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl);
        testResult = await testProviderConnection({ provider, apiKey, baseUrl: endpointBase, fetchImpl: deps.fetch || globalThis.fetch });
      }
      if (jsonFlag) return { provider: provider.id, keySaved: true, masked: secretMask(apiKey), keySource, endpoint: (savedEndpoint?.baseUrl || await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl)), test: testResult };
      ui.print(`✓ ${provider.name} API key encrypted and saved (${secretMask(apiKey)}). PAXI does not display it again.`);
      if (savedEndpoint) ui.print(`  Endpoint: ${savedEndpoint.baseUrl}`);
      if (testResult) {
        ui.print(testResult.ok ? `  ✓ Connection test passed in ${testResult.latencyMs} ms (${testResult.modelCount} models)` : `  ✖ Connection test failed: ${testResult.error}`);
      }
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ PROVIDERS                                                      │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'providers',
    aliases: [],
    description: 'List all providers with detection status (env/vault/config/local).',
    keyHint: 'list · --detect · --no-probe · --json',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || [], []);
      const jsonFlag = flags.has('--json') || json;
      const noProbe = flags.has('--no-probe') || process.env.PAXI_NO_PROBE === '1';
      const configPaxi = (await loadConfigPaxi().catch(() => ({ config: {} }))).config;
      const results = await detectAllProviders({ probe: !noProbe, noProbe, configPaxi });
      const ready = readyCount(results);
      if (jsonFlag) return { providers: results.map(redactProviderResult), ready, total: results.length };
      const lines = ['PAXI AI providers:'];
      for (const p of results) {
        const statusColor = p.status === 'ready' ? '✓' : p.status === 'missing key' ? '!' : p.status === 'unreachable' ? '✖' : '·';
        lines.push(`  ${statusColor} ${p.id.padEnd(14)} [${p.category}] source=${p.source} status=${p.status}`);
        if (p.baseUrl) lines.push(`            baseURL: ${p.baseUrl}`);
        if (p.suggestedModels.length) lines.push(`            models: ${p.suggestedModels.slice(0, 3).join(', ')}${p.suggestedModels.length > 3 ? '…' : ''}`);
        if (p.action && p.action !== 'configured') lines.push(`            action: /connect ${p.id}`);
      }
      lines.push(`\n${ready} of ${results.length} provider(s) ready. Detection is informational; run /connect <provider> to enable.`);
      ui.print(lines.join('\n'));
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ MODEL                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'model',
    aliases: ['models'],
    description: 'List models, pick an active route interactively, test connections, inspect local runtimes.',
    keyHint: 'picker · list · use <id> · route · test [id] · local status · discover',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['list', 'use', 'route', 'test', 'local', 'discover'],
    handler: async ({ args = [], ui, json = false, passphrase = null, deps = {} }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest, ['--role']);
      const jsonFlag = flags.has('--json') || json;
      const listModels = async () => {
        const installed = await (deps.listInstalledModels || listInstalledModels)().catch(() => []);
        const saved = await listVaultProviders().catch(() => []);
        const config = await getConfig();
        const lines = ['Available models:'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category === 'local') continue;
          const envNames = providerEnvironmentNames(id);
          const hasEnv = envNames.some((n) => Boolean(process.env[n]));
          const configured = hasEnv || saved.includes(id) || Boolean(config.aiProviderProfiles?.[id]?.baseUrl);
          lines.push(`  ${id.padEnd(10)} ${provider.name} — ${configured ? 'configured' : 'not configured'}`);
          if (provider.suggestedModels.length) lines.push(`           Starter: ${provider.suggestedModels.slice(0, 3).join(', ')}`);
        }
        lines.push('', 'Installed local models:');
        if (!installed.length) lines.push('  none detected');
        for (const m of installed) lines.push(`  ${m.runtime}: ${m.entry || m.name}${m.path ? ` — ${m.path}` : ''}`);
        if (jsonFlag) return { cloud: Object.values(PROVIDERS).filter((p) => p.category !== 'local'), installed };
        ui.print(lines.join('\n'));
      };

      if (!action) {
        if (canPrompt(ui, json)) return runModelPicker({ ui, deps });
        return listModels();
      }
      if (action === 'list') return listModels();
      if (action === 'use') {
        const pos = positionalArgs(rest, ['--role']);
        const target = pos[0] || null;
        if (!target) throw new Error('Usage: /model use <provider/model|model-id> [--role general|coding|vision|journey]');
        const role = flags.values['--role'] || 'general';
        if (!AI_ROLES.includes(role)) throw new Error(`Role must be one of: ${AI_ROLES.join(', ')}.`);
        let providerId, model;
        if (target.includes('/')) {
          const slash = target.indexOf('/');
          providerId = target.slice(0, slash);
          model = target.slice(slash + 1);
        } else {
          const config = await getConfig();
          const route = Object.values(config.aiRoutes || {}).find((r) => r.model === target || r.provider === target);
          if (route) { providerId = route.provider; model = route.model; }
          else if (PROVIDERS[target]) { providerId = target; model = PROVIDERS[target].suggestedModels[0] || null; }
          else throw new Error(`Could not resolve "${target}". Use provider/model format.`);
        }
        if (!providerId || !model) throw new Error(`Could not resolve model "${target}".`);
        const result = await assignModelRoute({ role, providerId, model, ui, deps });
        if (json) return { role, provider: result.provider, model: result.model };
        ui.print(`✓ ${role} model route set to ${result.provider} / ${result.model}.`);
        return;
      }
      if (action === 'route') {
        const sub = rest[0] || 'show';
        if (sub === 'show' || sub === 'list') {
          const config = await getConfig();
          if (json) return { routes: config.aiRoutes || {} };
          const lines = ['AI model routes:'];
          for (const role of AI_ROLES) {
            const route = config.aiRoutes?.[role];
            lines.push(`  ${role.padEnd(8)} ${route ? `${route.provider} / ${route.model}` : 'not assigned'}`);
          }
          ui.print(lines.join('\n'));
          return;
        }
        if (sub === 'set') {
          const [role, providerId, model] = rest.slice(1);
          if (!role || !providerId || !model) throw new Error('Usage: /model route set <role> <provider> <model>');
          if (!AI_ROLES.includes(role)) throw new Error(`Role must be one of: ${AI_ROLES.join(', ')}.`);
          const result = await assignModelRoute({ role, providerId, model, ui, deps });
          if (json) return { role, provider: result.provider, model: result.model };
          ui.print(`✓ ${role} model route set to ${result.provider} / ${result.model}.`);
          return;
        }
        throw new Error('Usage: /model route [show|set <role> <provider> <model>]');
      }
      if (action === 'test') {
        const target = positionalArgs(rest, [])[0] || null;
        const confirmed = flags.has('--yes') || flags.has('--confirm') || flags.has('-y');
        if (!confirmed && canPrompt(ui, json)) {
          const answer = await ui.confirm({
            title: 'Model test',
            message: `Model test sends a short prompt and may incur charges. Target: ${target || 'current route'}. Type yes to continue: `,
            flow: 'model',
            step: 'test-confirm',
          });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Model test cancelled.'); return { cancelled: true }; }
        }
        if (!confirmed && !canPrompt(ui, json)) throw new Error('Model test requires --yes or --confirm in non-TTY mode.');
        let providerId, model;
        if (target) {
          if (target.includes('/')) {
            const slash = target.indexOf('/');
            providerId = target.slice(0, slash);
            model = target.slice(slash + 1);
          } else {
            providerId = target;
            model = PROVIDERS[providerId]?.suggestedModels?.[0] || null;
          }
        } else {
          const config = await getConfig();
          const route = config.aiRoutes?.general;
          if (!route) throw new Error('No route configured. Use /model use <provider/model> first.');
          providerId = route.provider; model = route.model;
        }
        const provider = resolveProvider(providerId);
        if (!model && provider.suggestedModels?.length) model = provider.suggestedModels[0];
        if (!model) throw new Error(`No model specified for ${providerId}. Use /model test <provider/model>.`);
        let apiKey = null;
        if (provider.category !== 'local') {
          apiKey = await getApiKeyForProvider(providerId, { ui, passphrase, json });
          if (!apiKey) throw new Error(`No API key for ${providerId}. Use /connect ${providerId} first.`);
        }
        const getBase = typeof deps.getProviderBaseUrl === 'function' ? deps.getProviderBaseUrl : getProviderBaseUrl;
        const baseUrl = await getBase(providerId).catch(() => provider.baseUrl);
        const messages = [{ role: 'user', content: 'Reply with exactly: PAXI AI Studio connection test passed.' }];
        const started = Date.now();
        let result;
        try {
          const request = typeof deps.requestModel === 'function' ? deps.requestModel : requestModel;
          const res = await request({ providerId, baseUrl, apiKey, model, messages, maxTokens: 200 });
          result = { ok: true, status: 'connected', latencyMs: Date.now() - started, provider: providerId, model, answer: res.answer };
        } catch (error) {
          result = { ok: false, status: 'error', latencyMs: Date.now() - started, provider: providerId, model, error: redactSensitiveText(error?.message || String(error)).text };
        }
        if (json) return result;
        ui.print(result.ok ? `✓ ${providerId}/${model} connected in ${result.latencyMs} ms. ${result.answer}` : `✖ Model test failed after ${result.latencyMs} ms: ${result.error}`);
        return;
      }
      if (action === 'local') {
        const sub = rest[0] || 'status';
        if (sub !== 'status') throw new Error('Usage: /model local status');
        const installed = await (deps.listInstalledModels || listInstalledModels)().catch(() => []);
        const lines = ['Local model runtimes:'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category !== 'local') continue;
          const runtimeName = id === 'ollama' ? 'ollama' : 'llama-server';
          const runtimeLabel = id === 'ollama' ? 'ollama' : 'llama.cpp';
          const items = installed.filter((m) => m.runtime === runtimeLabel || (runtimeLabel === 'llama.cpp' && m.runtime === 'llamacpp'));
          lines.push(`  ${id.padEnd(10)} CLI: ${await commandExists(runtimeName) ? 'available' : 'not found'} · ${provider.baseUrl} · ${items.length} model(s)`);
        }
        lines.push(`Installed local models: ${installed.length}`);
        for (const m of installed) lines.push(`  ${m.runtime}: ${m.entry || m.name}`);
        if (json) return { installed, runtimes: Object.values(PROVIDERS).filter((p) => p.category === 'local') };
        ui.print(lines.join('\n'));
        return;
      }
      if (action === 'discover') {
        const providerArg = positionalArgs(rest, [])[0] || null;
        if (!providerArg) throw new Error('Usage: /model discover <provider>');
        const checked = validateProviderIdInput(providerArg);
        if (!checked.ok) throw new Error(checked.error);
        const provider = PROVIDERS[checked.value];
        if (provider.category === 'local') {
          const installed = await (deps.listInstalledModels || listInstalledModels)().catch(() => []);
          const runtime = provider.id === 'ollama' ? 'ollama' : 'llama.cpp';
          const items = installed
            .filter((m) => m.runtime === runtime || (runtime === 'llama.cpp' && m.runtime === 'llamacpp'))
            .map((m) => String(m.name || m.entry || '').split(/\s+/)[0])
            .filter(Boolean);
          if (json) return { provider: provider.id, models: items };
          ui.print(items.length ? items.join(', ') : 'No local models detected.');
          return;
        }
        let pass = resolvePassphraseValue(passphrase, null);
        const envKeyAvailable = providerEnvironmentNames(provider.id).some((name) => Boolean(process.env[name])) || Boolean(process.env.PAXI_AI_API_KEY);
        if (!pass && !envKeyAvailable && await vaultExists() && (await listVaultProviders()).includes(provider.id)) {
          if (canPrompt(ui, json)) {
            pass = await ui.secret({
              title: 'Unlock AI vault',
              description: `Enter the PAXI AI vault passphrase to discover ${provider.name} models (hidden).`,
              validate: validateVaultPassphrase,
              flow: 'model',
              step: 'discover-passphrase',
            });
            if (!pass) return { cancelled: true };
          }
          if (!pass) throw new Error('Vault passphrase required for discovery. Set PAXI_AI_VAULT_PASSPHRASE.');
          if (!validateVaultPassphrase(pass).ok) throw new Error('AI vault passphrase must contain 10–1024 characters.');
          await unlockVault(pass);
        }
        const discover = typeof deps.discoverModels === 'function' ? deps.discoverModels : discoverModels;
        const ids = await discover(provider.id, pass ? { passphrase: pass } : {});
        if (json) return { provider: provider.id, models: ids };
        ui.print(ids.length ? ids.join(', ') : 'No models returned.');
        return;
      }
      throw new Error('Usage: /model [list|use <id>|route|test [id]|local status|discover <provider>]');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ SESSION                                                        │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'session',
    aliases: ['sessions'],
    description: 'Manage AI sessions: new, list, resume, rename, delete, export, fork.',
    keyHint: 'new [name] · list · resume <id> · rename <id> <name> · delete <id> · export <id> · fork <id>',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['new', 'list', 'resume', 'rename', 'delete', 'export', 'fork'],
    handler: async ({ args, ui, json }) => {
      await ensureDir(AI_SESSIONS_DIR);
      const [action, ...rest] = args;
      if (action === 'new' || !action) {
        const name = rest.join(' ').trim() || null;
        const session = { id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, title: name || 'New session', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [], model: null };
        await writeSessionFile(session);
        await writeLastSession(session.id);
        await applyActiveSessionToUi(ui, session);
        setSessionDirty(false);
        if (json) return session;
        ui.print(`✓ Created session ${session.id} — ${session.title}`);
        return;
      }
      if (action === 'list') {
        const sessions = await listSessions();
        if (json) return { sessions };
        const query = rest.join(' ').toLowerCase();
        let filtered = sessions;
        if (query) filtered = sessions.filter((s) => s.title.toLowerCase().includes(query) || s.id.includes(query));
        if (!filtered.length) { ui.print(query ? `No sessions match "${query}".` : 'No saved sessions.'); return; }
        // Group by date
        const today = new Date().toDateString();
        const groups = {};
        for (const s of filtered) {
          const d = new Date(s.updatedAt).toDateString();
          const key = d === today ? 'Today' : d;
          if (!groups[key]) groups[key] = [];
          groups[key].push(s);
        }
        const lines = ['Search sessions (esc to close)'];
        for (const [date, items] of Object.entries(groups)) {
          lines.push(stylize.bold(date));
          for (const s of items) {
            lines.push(`  ${s.id.padEnd(26)} ${s.title} · ${s.messages.length} msg`);
          }
          lines.push('');
        }
        ui.print(lines.join('\n'));
        if (!isInteractiveUi(ui, false)) return;
        const selItems = filtered.map((s) => ({
          id: s.id,
          label: s.title,
          description: `${s.messages.length} msg · ${new Date(s.updatedAt).toLocaleString()}`,
          searchText: `${s.id} ${s.title}`,
        }));
        let deletePending = null;
        let renameState = null;
        const chosen = await ui.select({
          title: 'Select session',
          description: 'Select a session to load. Type to filter.',
          descriptionLines: ['ctrl+d double-press to delete · ctrl+r to rename · enter to resume'],
          items: selItems,
          filterable: true,
          flow: 'session',
          step: 'list',
          onKey: async (event, modal, repl) => {
            if (event.type !== 'key') return false;
            const { name, char } = event;
            const visible = repl.filteredSelectItems(modal);
            const selectedId = visible[modal.selected || 0]?.id || null;
            if (renameState) {
              if (name === 'escape') {
                renameState = null;
                modal.notice = 'Rename cancelled.';
                modal.error = '';
                repl.requestRender();
                return true;
              }
              if (name === 'enter') {
                const nextTitle = renameState.value.trim();
                if (!nextTitle) {
                  modal.error = 'Session title cannot be empty.';
                  repl.requestRender();
                  return true;
                }
                const session = await readSession(renameState.id);
                if (!session) {
                  modal.error = `Session not found: ${renameState.id}`;
                  renameState = null;
                  repl.requestRender();
                  return true;
                }
                session.title = nextTitle;
                session.updatedAt = new Date().toISOString();
                await writeSessionFile(session);
                const item = modal.items.find((it) => it.id === renameState.id);
                if (item) item.label = nextTitle;
                if (ui.repl?.activeSession?.id === session.id) {
                  ui.repl.activeSession = session;
                  await writeLastSession(session.id);
                  ui.repl.requestRender?.();
                }
                modal.notice = `Renamed session to "${nextTitle}".`;
                modal.error = '';
                renameState = null;
                repl.requestRender();
                return true;
              }
              if (name === 'backspace' || name === 'delete') {
                renameState.value = renameState.value.slice(0, -1);
                modal.notice = `Rename: ${renameState.value}▌`;
                repl.requestRender();
                return true;
              }
              if (name === 'char' && char) {
                renameState.value += String(char).replace(/[\r\n\x1b]/g, '');
                modal.notice = `Rename: ${renameState.value}▌`;
                repl.requestRender();
                return true;
              }
              return true;
            }
            if (name === 'ctrl+r') {
              if (!selectedId) return true;
              const existing = await readSession(selectedId).catch(() => null);
              if (!existing) {
                modal.error = `Session not found: ${selectedId}`;
                repl.requestRender();
                return true;
              }
              renameState = { id: selectedId, value: existing.title || '' };
              deletePending = null;
              modal.notice = `Rename: ${renameState.value}▌`;
              modal.error = '';
              repl.requestRender();
              return true;
            }
            if (name === 'ctrl+d') {
              if (!selectedId) return true;
              if (deletePending === selectedId) {
                deletePending = null;
                await removeSession(selectedId);
                modal.items = modal.items.filter((it) => it.id !== selectedId);
                const remaining = repl.filteredSelectItems(modal);
                modal.selected = Math.min(modal.selected || 0, Math.max(0, remaining.length - 1));
                if (ui.repl?.activeSession?.id === selectedId) {
                  ui.repl.activeSession = null;
                  ui.repl.requestRender?.();
                }
                modal.notice = `Deleted session ${selectedId}.`;
                modal.error = '';
                if (!modal.items.length) {
                  repl.finishModal(modal, null);
                  return true;
                }
                repl.requestRender();
                return true;
              }
              deletePending = selectedId;
              const item = modal.items.find((it) => it.id === selectedId);
              modal.notice = `Press Ctrl+D again to delete "${item?.label || selectedId}".`;
              modal.error = '';
              repl.requestRender();
              return true;
            }
            if (deletePending) deletePending = null;
            return false;
          },
        });
        if (chosen) {
          const session = await readSession(chosen);
          if (!session) { ui.print(`Session not found: ${chosen}`); return; }
          await writeLastSession(chosen);
          setSessionDirty(false);
          await applyActiveSessionToUi(ui, session);
          ui.print(`Resumed session ${session.id} — ${session.title}`);
          for (const m of session.messages.slice(-10)) {
            const role = m.role === 'user' ? 'You' : m.role === 'assistant' ? 'AI' : 'system';
            ui.print(`  ${role}: ${String(m.content).slice(0, 120)}${String(m.content).length > 120 ? '…' : ''}`);
          }
        }
        return;
      }
      if (action === 'resume') {
        const id = rest[0];
        if (!id) throw new Error('Usage: /session resume <id>');
        const session = await readSession(id);
        if (!session) throw new Error(`Session not found: ${id}`);
        await writeLastSession(id);
        await applyActiveSessionToUi(ui, session);
        setSessionDirty(false);
        if (json) return session;
        ui.print(`Resumed session ${session.id} — ${session.title}`);
        for (const m of session.messages.slice(-10)) {
          const role = m.role === 'user' ? 'You' : m.role === 'assistant' ? 'AI' : 'system';
          ui.print(`  ${role}: ${String(m.content).slice(0, 120)}${String(m.content).length > 120 ? '…' : ''}`);
        }
        return;
      }
      if (action === 'rename') {
        const [id, ...nameParts] = rest;
        const name = nameParts.join(' ').trim();
        if (!id || !name) throw new Error('Usage: /session rename <id> <name>');
        const session = await readSession(id);
        if (!session) throw new Error(`Session not found: ${id}`);
        session.title = name; session.updatedAt = new Date().toISOString();
        await writeSessionFile(session);
        if (ui?.repl?.activeSession?.id === session.id) {
          ui.repl.activeSession = session;
          ui.repl.requestRender?.();
        }
        if (json) return { id: session.id, title: session.title };
        ui.print(`✓ Renamed session ${id} to "${name}".`);
        return;
      }
      if (action === 'delete') {
        const id = rest[0];
        if (!id) throw new Error('Usage: /session delete <id> [--yes]');
        const flags = parseFlags(rest, []);
        const confirmed = flags.has('--yes') || flags.has('-y');
        if (!confirmed && isInteractiveUi(ui, json)) {
          const answer = await ui.confirm({
            title: 'Delete session',
            message: `Delete session ${id}? Type DELETE to confirm: `,
            flow: 'session',
            step: 'delete-confirm',
          });
          if (String(answer || '').trim() !== 'DELETE') { ui.print('Session deletion cancelled.'); return { cancelled: true }; }
        }
        if (!confirmed && !isInteractiveUi(ui, json)) throw new Error('Session deletion requires --yes in non-TTY mode.');
        const removed = await removeSession(id);
        if (removed) {
          setSessionDirty(false);
          if (ui?.repl?.activeSession?.id === id) {
            ui.repl.activeSession = null;
            ui.repl.requestRender?.();
          }
          if (json) return { deleted: id, removed: true };
          ui.print(`✓ Deleted session ${id}.`);
        }
        else { if (json) return { deleted: id, removed: false }; ui.print(`Session not found: ${id}`); }
        return;
      }
      if (action === 'export') {
        const id = rest[0];
        if (!id) throw new Error('Usage: /session export <id> [--format json|md] [--output <file>]');
        const flags = parseFlags(rest, ['--format', '--output']);
        const format = flags.values['--format'] || 'json';
        const outputFile = flags.values['--output'] || null;
        if (!['json', 'md'].includes(format)) throw new Error('--format must be json or md.');
        const session = await readSession(id);
        if (!session) throw new Error(`Session not found: ${id}`);
        let text;
        if (format === 'json') text = JSON.stringify(session, null, 2);
        else {
          text = `# Session ${session.id}: ${session.title}\n\nUpdated: ${session.updatedAt}\n\n`;
          for (const m of session.messages) {
            text += `## ${m.role === 'user' ? 'You' : m.role === 'assistant' ? 'AI' : m.role}\n\n${m.content}\n\n`;
          }
        }
        if (outputFile) {
          await fs.writeFile(outputFile, text, { mode: 0o600 });
          if (json) return { id, format, output: outputFile };
          ui.print(`✓ Exported session ${id} as ${format} to ${outputFile}.`);
          return;
        }
        if (json) return { id, format, content: text };
        ui.print(text);
        return;
      }
      if (action === 'fork') {
        const id = rest[0];
        const name = rest.slice(1).join(' ').trim() || null;
        if (!id) throw new Error('Usage: /session fork <id> [name]');
        const session = await readSession(id);
        if (!session) throw new Error(`Session not found: ${id}`);
        const fork = { ...session, id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, title: name || `${session.title} (fork)`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [...session.messages] };
        await writeSessionFile(fork);
        setSessionDirty(false);
        if (json) return fork;
        ui.print(`✓ Forked session ${id} → ${fork.id} (${fork.title}).`);
        return;
      }
      throw new Error('Usage: /session <new [name]|list|resume <id>|rename <id> <name>|delete <id> [--yes]|export <id> [--format json|md]|fork <id> [name]>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ EXIT                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'exit',
    aliases: ['quit', 'q'],
    description: 'Exit AI Studio cleanly. Confirms only if the session is dirty.',
    keyHint: 'confirm if dirty · exit 0',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      if (isSessionDirty() && process.stdin.isTTY && !parseFlags(args || []).has('--yes')) {
        const answer = await ui.confirm('Exit with unsaved session changes? Type yes to confirm: ');
        if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Exit cancelled.'); return { exit: false }; }
      }
      if (json) return { exit: true, code: 0 };
      ui.print('Goodbye.');
      return { exit: true, code: 0 };
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ HELP                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'help',
    aliases: [],
    description: 'Show slash-command help. Use /help <command> for details.',
    keyHint: '? opens searchable help overlay',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const [name] = args;
      if (name) {
        const cmd = findCommand(name);
        if (!cmd) throw new Error(`Unknown command: /${name}. Type /help for commands.`);
        const lines = [`/${cmd.name}${cmd.aliases.length ? ` (aliases: ${cmd.aliases.map((a) => `/${a}`).join(', ')})` : ''}`, cmd.description, '', 'Usage:', `  /${cmd.name} ${cmd.subcommands ? cmd.subcommands.join(' | ') : '<args>'}`];
        if (json) return { command: cmd.name, aliases: cmd.aliases, description: cmd.description };
        ui.print(lines.join('\n'));
        return;
      }
      const lines = ['PAXI AI Studio commands:'];
      const groups = { ai: [], dev: [], system: [] };
      for (const cmd of COMMANDS) {
        const surface = cmd.surface || 'system';
        groups[surface].push(cmd);
      }
      const groupLabels = { ai: 'AI skills', dev: 'Dev wrappers', system: 'System' };
      const groupOrder = ['ai', 'dev', 'system'];
      for (const group of groupOrder) {
        const cmds = groups[group];
        if (!cmds.length) continue;
        lines.push('', `${groupLabels[group]}:`);
        for (const cmd of cmds) {
          const tag = cmd.requiresAI ? ' [AI required]' : '';
          lines.push(`  /${cmd.name.padEnd(10)} ${cmd.aliases.length ? `(aliases: ${cmd.aliases.map((a) => `/${a}`).join(', ')}) ` : ''}— ${cmd.description}${tag}`);
        }
      }
      lines.push('', 'Type /<command> to run, or ? to search help. Use /help <command> for details.');
      if (json) return { commands: COMMANDS.map((c) => ({ name: c.name, surface: c.surface, requiresAI: c.requiresAI, status: c.status, description: c.description })) };
      ui.print(lines.join('\n'));
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ STATUS                                                         │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'status',
    aliases: [],
    description: 'Show current mode, route, session, MCP/plugin counts, local runtime, token usage.',
    keyHint: 'read-only · allowed in plan mode',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const explain = flags.has('--explain');
      const config = await getConfig();
      const saved = await listVaultProviders();
      const installed = await listInstalledModels();
      const activeRoute = config.aiRoutes?.general;
      const mcp = await readJson(AI_MCP_FILE, { servers: {} });
      const plugins = await readDirSafe(AI_PLUGINS_DIR);
      const configPaxi = (await loadConfigPaxi().catch(() => ({ config: {} }))).config;
      const providerResults = await detectAllProviders({ probe: false, configPaxi });
      const ready = readyCount(providerResults);
      const report = {
        version: VERSION,
        aiMode: config.aiMode,
        mode: getShellMode(),
        activeRoute: activeRoute ? `${activeRoute.provider} / ${activeRoute.model}` : 'not configured',
        activeProvider: activeRoute?.provider || null,
        activeModel: activeRoute?.model || null,
        sessions: { count: (await listSessions()).length },
        mcp: { count: Object.keys(mcp.servers || {}).length, enabled: Object.values(mcp.servers || {}).filter((s) => !s.disabled).length },
        plugins: { count: typeof plugins === 'number' ? plugins : (plugins?.length || 0) },
        localModels: installed.length,
        providers: { ready, total: providerResults.length, bySource: {} },
        terminal: { TERM: process.env.TERM || null, NO_COLOR: Object.prototype.hasOwnProperty(process.env, 'NO_COLOR') ? process.env.NO_COLOR : null },
        platform: { os: os.platform(), arch: os.arch(), node: process.version }
      };
      for (const p of providerResults) {
        report.providers.bySource[p.source] = (report.providers.bySource[p.source] || 0) + 1;
      }
      if (json) {
        if (explain) report.configPaths = { aiSettingsFile: AI_SETTINGS_FILE, configPaxiFile: await findConfigPaxi().catch(() => null), envSources: { PAXI_CONFIG: process.env.PAXI_CONFIG || null, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || null, XDG_DATA_HOME: process.env.XDG_DATA_HOME || null } };
        return report;
      }
      const lines = [
        `PAXI AI Studio ${VERSION}`,
        `  AI mode: ${report.aiMode} · Shell mode: ${report.mode}`,
        `  Active route: ${report.activeRoute}`,
        `  Providers: ${ready} of ${report.providers.total} ready (${Object.entries(report.providers.bySource).map(([s, c]) => `${s}:${c}`).join(', ') || 'none detected'})`,
        `  Sessions: ${report.sessions.count} · MCP servers: ${report.mcp.count} · Plugins: ${report.plugins.count}`,
        `  Local models: ${report.localModels}`,
        `  Terminal: TERM=${report.terminal.TERM || '(unset)'} NO_COLOR=${report.terminal.NO_COLOR || '(unset)'}`
      ];
      ui.print(lines.join('\n'));
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ DOCTOR                                                         │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'doctor',
    aliases: [],
    description: 'Run the existing paxi doctor and display captured output in the scrollable pane. Read-only; allowed in plan mode.',
    keyHint: 'read-only · wraps paxi doctor',
    requiresTTY: false,
    destructive: false,
    surface: 'dev',
    requiresAI: false,
    status: 'stable',
    subcommands: [],
    handler: async ({ args = [], ui, json = false, deps = {} }) => {
      const flags = parseFlags(args, ['--project']);
      const jsonFlag = flags.has('--json') || json;
      const offline = flags.has('--offline');
      const projectPath = flags.values['--project'] || null;
      const doctorArgs = ['doctor'];
      if (jsonFlag) doctorArgs.push('--json');
      if (offline) doctorArgs.push('--offline');
      if (projectPath) doctorArgs.push('--project', projectPath);
      let result;
      try {
        result = runPaxiCli(doctorArgs, { deps });
      } catch (error) {
        const message = redactSensitiveText(error?.message || String(error)).text.replace(/MODULE_NOT_FOUND/g, 'module resolution failed');
        if (json) return { exitCode: 1, output: message, error: message };
        ui.print('Exit code: 1');
        ui.print(message);
        return { exitCode: 1, output: message, error: message };
      }
      const output = capturedCliText(result);
      if (json) return { exitCode: result.status, output, entrypoint: result.entrypoint };
      ui.print(`Exit code: ${result.status}`);
      ui.print(output || '(no output)');
      if (result.error && result.status !== 0) {
        const detail = redactSensitiveText(result.error).text;
        if (!output.includes(detail)) ui.print(detail);
      }
      return { exitCode: result.status, output };
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ KEYS                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'keys',
    aliases: ['key'],
    description: 'Masked provider key management: status, add, remove, rotate.',
    keyHint: 'status · add <provider> --key-env ENV · remove <provider> · rotate',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['status', 'add', 'remove', 'rotate', 'import'],
    handler: async ({ args, ui, json, passphrase }) => {
      const [action, ...rest] = args;
      if (action === 'status' || !action) {
        const saved = await listVaultProviders();
        const lines = ['AI provider key status (values are masked and never printed):'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category === 'local') continue;
          const envNames = providerEnvironmentNames(id);
          const activeEnv = envNames.find((n) => process.env[n]);
          const configured = saved.includes(id) || Boolean(activeEnv);
          lines.push(`  ${id.padEnd(10)} ${configured ? `${activeEnv ? `env:${activeEnv}` : 'vault'} · ${secretMask(process.env[activeEnv] || '')}` : 'not configured'}`);
        }
        lines.push(`Encrypted vault: ${await vaultExists() ? 'present' : 'not created'}${saved.length ? ` (${saved.join(', ')})` : ''}`);
        if (json) return { keys: Object.values(PROVIDERS).filter((p) => p.category !== 'local').map((p) => ({ id: p.id, configured: saved.includes(p.id) || Boolean(providerEnvironmentNames(p.id).find((n) => process.env[n])) })), vault: await vaultExists() };
        ui.print(lines.join('\n'));
        return;
      }
      if (action === 'add' || action === 'rotate') {
        const providerInput = positionalArgs(rest, ['--key-env', '--passphrase-env'])[0];
        if (!providerInput) throw new Error(`Usage: /keys ${action} <provider> --key-env <ENV_VAR>`);
        const checked = validateProviderIdInput(providerInput);
        if (!checked.ok) throw new Error(checked.error);
        const provider = PROVIDERS[checked.value];
        if (provider.category === 'local') throw new Error('Local runtimes do not use provider API keys.');
        const flags = parseFlags(rest, ['--key-env', '--passphrase-env']);
        const keyEnv = flags.values['--key-env'] || null;
        let apiKey = null;
        if (keyEnv) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw new Error('Invalid --key-env variable name.');
          apiKey = process.env[keyEnv];
          if (!apiKey) throw new Error(`Environment variable ${keyEnv} is not set.`);
        } else {
          const envName = providerEnvironmentNames(provider.id).find((n) => process.env[n]);
          if (envName) apiKey = process.env[envName];
        }
        if (!apiKey) {
          if (isInteractiveUi(ui, json)) {
            apiKey = await ui.secret({
              title: `${provider.name} API key`,
              description: 'Paste or type a single-line API key (hidden, masked with *).',
              validate: validateApiKeyInput,
              flow: 'keys',
              step: 'api-key',
            });
          }
          if (!apiKey) throw new Error(`No key supplied for ${provider.name}. Use --key-env <ENV_VAR>.`);
        }
        const keyCheck = validateApiKeyInput(apiKey);
        if (!keyCheck.ok) throw new Error(keyCheck.error);
        apiKey = keyCheck.value;
        let pass = resolvePassphraseValue(passphrase, flags);
        if (!pass && isInteractiveUi(ui, json)) {
          const vaultPresent = await vaultExists().catch(() => false);
          pass = await ui.secret({
            title: vaultPresent ? 'Unlock AI vault' : 'Create AI vault passphrase',
            description: vaultPresent ? 'Enter your PAXI AI vault passphrase (hidden).' : 'Create a passphrase (10+ characters, hidden) to encrypt saved keys.',
            validate: validateVaultPassphrase,
            flow: 'keys',
            step: 'passphrase',
          });
        }
        if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
        const passCheck = validateVaultPassphrase(pass);
        if (!passCheck.ok) throw new Error(passCheck.error);
        await saveProviderKey(provider.id, apiKey, pass);
        setSessionDirty(true);
        if (json) return { provider: provider.id, saved: true, rotated: action === 'rotate', masked: secretMask(apiKey) };
        ui.print(`✓ ${provider.name} API key ${action === 'rotate' ? 'rotated' : 'encrypted and saved'} (${secretMask(apiKey)}). PAXI does not display it again.`);
        return;
      }
      if (action === 'remove') {
        const providerInput = positionalArgs(rest, ['--passphrase-env'])[0];
        if (!providerInput) throw new Error('Usage: /keys remove <provider>');
        const checked = validateProviderIdInput(providerInput);
        if (!checked.ok) throw new Error(checked.error);
        const flags = parseFlags(rest, ['--passphrase-env']);
        let pass = resolvePassphraseValue(passphrase, flags);
        if (!pass && isInteractiveUi(ui, json)) {
          pass = await ui.secret({
            title: 'Unlock AI vault',
            description: `Enter your PAXI AI vault passphrase to remove ${checked.value} (hidden).`,
            validate: validateVaultPassphrase,
            flow: 'keys',
            step: 'unlock',
          });
        }
        if (!pass) throw new Error('Vault passphrase required to remove a key.');
        const passCheck = validateVaultPassphrase(pass);
        if (!passCheck.ok) throw new Error(passCheck.error);
        const removed = await removeProviderKey(checked.value, pass);
        if (json) return { provider: checked.value, removed };
        ui.print(removed ? `✓ Removed the encrypted ${checked.value} API key.` : `No saved key was found for ${checked.value}.`);
        return;
      }
      if (action === 'import') {
        const flags = parseFlags(rest, ['--env-file']);
        const jsonFlag = flags.has('--json') || json;
        const file = flags.values['--env-file'] || null;
        const fromStdin = flags.has('--from-stdin');
        let text = '';
        if (file) {
          text = await fs.readFile(file, 'utf8');
        } else if (fromStdin || !process.stdin.isTTY) {
          text = await readStdinUntilEOF(process.stdin);
        } else {
          throw new Error('Usage: /keys import --env-file <path> | --from-stdin');
        }
        text = text.replace(/\r/g, '');
        if (/\0/.test(text)) throw new Error('Refusing to import env file with NUL/binary bytes.');
        if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('Env file exceeds 256KB limit.');
        const pass = resolvePassphraseValue(passphrase, flags);
        if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE.');
        const passCheck = validateVaultPassphrase(pass);
        if (!passCheck.ok) throw new Error(passCheck.error);
        const imported = [];
        for (const line of text.split(/\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq === -1) continue;
          const key = trimmed.slice(0, eq);
          const value = trimmed.slice(eq + 1);
          // Detect provider from env var name
          let providerId = null;
          for (const [pid, p] of Object.entries(PROVIDERS)) {
            const envNames = providerEnvironmentNames(pid);
            if (envNames.includes(key)) { providerId = pid; break; }
          }
          if (!providerId) {
            continue;
          }
          if (!PROVIDERS[providerId]) continue;
          if (!value || value.length < 8 || value.length > 4096 || /[\s\0]/.test(value)) continue;
          await saveProviderKey(providerId, value, pass);
          imported.push({ provider: providerId, keyEnv: key, masked: secretMask(value) });
        }
        if (jsonFlag) return { imported, count: imported.length };
        ui.print(`✓ Imported ${imported.length} key(s) into vault.`);
        for (const k of imported) ui.print(`  ${k.provider}: ${k.masked} (from ${k.keyEnv})`);
        return;
      }
      throw new Error('Usage: /keys <status|add <provider> --key-env <ENV>|remove <provider>|rotate <provider> --key-env <ENV>|import --env-file <path>|--from-stdin>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ CONFIG / SETTINGS                                              │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'config',
    aliases: ['settings'],
    description: 'Manage AI Studio settings and config.paxi: show|get|set|init|path|reload|validate|import|edit.',
    keyHint: 'show · get <key> · set <key> <value> · init · path · reload · validate · import [--file <path>|--from-stdin]',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    subcommands: ['show', 'get', 'set', 'init', 'path', 'reload', 'validate', 'import', 'edit'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest, ['--file', '--format', '--output']);
      const jsonFlag = flags.has('--json') || json;
      const redacted = flags.has('--redacted');

      if (action === 'path') {
        const found = await findConfigPaxi().catch(() => null);
        if (jsonFlag) return { configPaxiFile: found, env: process.env[AI_CONFIG_PAXI_ENV] || null };
        ui.print(found || 'No config.paxi found.');
        return;
      }

      if (action === 'reload') {
        const loaded = await loadConfigPaxi().catch((error) => ({ error: error.message, config: null }));
        if (jsonFlag) return { file: loaded.file, config: loaded.config ? redactConfig(loaded.config) : null, error: loaded.error };
        if (loaded.error) { ui.print(`Reload failed: ${loaded.error}`); return; }
        await refreshUiSettings(ui);
        ui.print(`✓ Reloaded config.paxi from ${loaded.file || '(defaults)'}`);
        return;
      }

      if (action === 'validate') {
        const loaded = await loadConfigPaxi().catch((error) => ({ error: error.message, config: null }));
        if (loaded.error) {
          if (jsonFlag) return { valid: false, errors: [loaded.error], warnings: [] };
          ui.print(`✗ Invalid config: ${loaded.error}`);
          return;
        }
        const validation = await validateConfigPaxi(loaded.config || {});
        if (jsonFlag) return { valid: validation.valid, errors: validation.errors, warnings: validation.warnings, file: loaded.file };
        if (validation.valid) {
          ui.print(`✓ config.paxi is valid${loaded.file ? ` (${loaded.file})` : ''}.`);
        } else {
          ui.print(`✗ config.paxi has ${validation.errors.length} error(s):`);
          for (const e of validation.errors) ui.print(`  · ${e}`);
        }
        for (const w of validation.warnings) ui.print(`  ! ${w}`);
        return;
      }

      if (action === 'init') {
        const target = flags.values['--output'] || flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
        const exists = await fs.access(target).then(() => true).catch(() => false);
        if (exists && !flags.has('--yes') && !flags.has('--force')) {
          if (jsonFlag) return { error: 'File already exists', file: target };
          ui.print(`File already exists: ${target}. Use --yes to overwrite.`);
          return;
        }
        const starter = `{\n  // PAXI AI Studio configuration (JSONC)\n  "providers": {\n    // Example: "my-gateway": {\n    //   "type": "openai-compatible",\n    //   "baseURL": "https://example.com/v1",\n    //   "apiKeyEnv": "MY_GATEWAY_KEY",\n    //   "models": [{ "id": "my-model", "context": 128000, "tasks": ["coding","general"] }],\n    //   "headers": { "X-Custom": "\${MY_HEADER}" }\n    // }\n  },\n  "routing": { "coding": "general" },\n  "agents": {},\n  "mcp": {},\n  "variants": {}\n}\n`;
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(() => {});
        await fs.writeFile(target, starter, { mode: 0o600 });
        if (jsonFlag) return { file: target, created: true };
        ui.print(`✓ Created starter config.paxi at ${target}.`);
        return;
      }

      if (action === 'import') {
        const file = flags.values['--file'] || null;
        const fromStdin = flags.has('--from-stdin');
        let text = '';
        if (file) {
          text = await fs.readFile(file, 'utf8');
        } else if (fromStdin || !isInteractiveUi(ui, jsonFlag)) {
          // Read from stdin until a standalone EOF line (or stream end).
          text = await readStdinUntilEOF(process.stdin);
        } else {
          throw new Error('Usage: /config import --file <path> | --from-stdin');
        }
        // Sanitize: strip CR, reject NUL/binary, cap 256KB
        text = text.replace(/\r/g, '');
        if (/\0/.test(text)) throw new Error('Refusing to import config with NUL/binary bytes.');
        if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('Config import exceeds 256KB limit.');
        // Try JSONC first, then env-style lines
        let parsed;
        try {
          const stripped = stripComments(text);
          parsed = JSON.parse(stripped);
        } catch {
          // Env-style KEY=VALUE lines
          parsed = { providers: {}, routing: {}, agents: {}, mcp: {}, variants: {}, env: {} };
          for (const line of text.split(/\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq === -1) continue;
            const key = trimmed.slice(0, eq);
            const value = trimmed.slice(eq + 1);
            parsed.env[key] = value;
          }
        }
        const expanded = expandEnvsDeep(parsed);
        const validation = await validateConfigPaxi(expanded);
        if (!validation.valid) {
          if (jsonFlag) return { valid: false, errors: validation.errors, warnings: validation.warnings };
          ui.print('✗ Import validation failed:');
          for (const e of validation.errors) ui.print(`  · ${e}`);
          return;
        }
        // Preview diff
        const previewOutput = { preview: redactConfig(expanded), valid: true, warnings: validation.warnings, note: 'Use --yes to write' };
        if (jsonFlag && !flags.has('--yes')) return previewOutput;
        if (!jsonFlag) {
          ui.print('Import preview (redacted):');
          ui.print(JSON.stringify(redactConfig(expanded), null, 2).slice(0, 2000));
        }
        const confirmed = flags.has('--yes');
        if (!confirmed && isInteractiveUi(ui, jsonFlag)) {
          const answer = await ui.confirm({ title: 'Write imported config', message: 'Write imported config? Type yes to continue: ', flow: 'config', step: 'import-confirm' });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Import cancelled.'); return { cancelled: true }; }
        }
        if (!confirmed && !isInteractiveUi(ui, jsonFlag)) throw new Error('Config import requires --yes in non-TTY mode.');
        const target = flags.values['--output'] || flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(() => {});
        await fs.writeFile(target, JSON.stringify(expanded, null, 2), { mode: 0o600 });
        if (jsonFlag) return { file: target, written: true, config: redactConfig(expanded) };
        ui.print(`✓ Wrote config.paxi to ${target} (0600).`);
        return;
      }

      if (action === 'edit') {
        const editor = process.env.EDITOR || process.env.VISUAL || null;
        const found = await findConfigPaxi().catch(() => null);
        if (!found) {
          if (jsonFlag) return { error: 'No config.paxi found. Run /config init first.' };
          ui.print('No config.paxi found. Run /config init first.');
          return;
        }
        if (editor) {
          const { spawnSync } = await import('node:child_process');
          const screen = ui?.repl?.screen;
          const suspended = Boolean(screen?.active && typeof screen.restore === 'function' && typeof screen.start === 'function');
          if (suspended) {
            try { screen.restore(); } catch {}
            try { process.stdin.setRawMode?.(false); } catch {}
          }
          let result;
          try {
            result = spawnSync(editor, [found], { stdio: 'inherit' });
          } finally {
            if (suspended) {
              try { screen.start(); } catch {}
              ui?.repl?.requestRender?.();
            }
          }
          const spawnError = result?.error?.message || null;
          if (jsonFlag) return { editor, file: found, opened: result.status === 0, error: spawnError };
          if (spawnError) ui.print(`✗ Could not launch editor ${editor}: ${redactSensitiveText(spawnError).text}`);
          else ui.print(result.status === 0 ? `✓ Editor closed for ${found}.` : `✗ Editor exited with code ${result.status}.`);
          return;
        }
        if (jsonFlag) return { error: 'No $EDITOR set', file: found };
        ui.print(`No $EDITOR set. Edit manually: ${found}`);
        return;
      }

      if (action === 'show' || !action) {
        const loaded = await loadConfigPaxi().catch((error) => ({ error: error.message, config: null }));
        const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
        const config = await getConfig();
        const report = {
          file: loaded.file || null,
          configPaxi: loaded.config ? redactConfig(loaded.config) : null,
          settings: redactConfig(settings),
          config: { aiMode: config.aiMode, aiProvider: config.aiProvider, aiModel: config.aiModel, activeRoute: config.aiRoutes?.general || null },
          effectiveDataDir: dataDir(),
          ...(loaded.error && !loaded.file ? { error: loaded.error } : {})
        };
        if (jsonFlag) return report;
        if (loaded.config && !loaded.error) {
          ui.print(`config.paxi: ${loaded.file}\n${JSON.stringify(report.configPaxi, null, 2)}`);
        } else if (loaded.error && loaded.file) {
          ui.print(`config.paxi error: ${loaded.error}`);
        }
        ui.print(`Theme: ${settings.theme}\nDefault model: ${settings.defaultModel || 'not set'}\nData dir: ${report.effectiveDataDir}\nTelemetry: ${settings.telemetry ? 'enabled' : 'disabled'}\nDebug: ${settings.debug ? 'enabled' : 'disabled'}\nAI mode: ${config.aiMode} · Provider: ${config.aiProvider} · Model: ${config.aiModel}`);
        return;
      }
      if (action === 'get') {
        const key = rest[0];
        if (!key) throw new Error('Usage: /config get <key>');
        const settings = await readJson(AI_SETTINGS_FILE, {});
        const aliases = { 'ui.theme': 'theme', 'default-model': 'defaultModel', 'data-dir': 'dataDir' };
        const normalized = aliases[key] || key;
        if (normalized === 'dataDir') { if (jsonFlag) return { key: 'dataDir', value: dataDir() }; ui.print(`dataDir: ${dataDir()}`); return; }
        if (!Object.prototype.hasOwnProperty.call(settings, normalized)) throw new Error(`Unknown setting "${key}".`);
        if (jsonFlag) return { key: normalized, value: settings[normalized] };
        ui.print(`${normalized}: ${settings[normalized] ?? ''}`);
        return;
      }
      if (action === 'set') {
        const [key, ...valueParts] = rest;
        if (!key || !valueParts.length) throw new Error('Usage: /config set <theme|defaultModel|dataDir|telemetry|debug> <value>');
        const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
        let result;
        if (key === 'theme') {
          if (!THEMES.includes(valueParts[0])) throw new Error(`Theme must be one of: ${THEMES.join(', ')}.`);
          settings.theme = valueParts[0]; result = { key: 'theme', value: settings.theme };
        } else if (key === 'defaultModel') { settings.defaultModel = valueParts.join(' '); result = { key: 'defaultModel', value: settings.defaultModel }; }
        else if (key === 'dataDir') { settings.dataDir = path.resolve(valueParts.join(' ')); result = { key: 'dataDir', value: settings.dataDir }; }
        else if (key === 'telemetry') { settings.telemetry = valueParts.join(' ').toLowerCase() === 'true'; result = { key: 'telemetry', value: settings.telemetry }; }
        else if (key === 'debug') { settings.debug = valueParts.join(' ').toLowerCase() === 'true'; result = { key: 'debug', value: settings.debug }; }
        else throw new Error(`Unknown setting "${key}". Allowed: theme, defaultModel, dataDir, telemetry, debug.`);
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
        if (jsonFlag) return result;
        ui.print(`✓ ${result.key} set to ${result.value === null || result.value === undefined ? '(unset)' : result.value}.`);
        return;
      }
      throw new Error('Usage: /config <show|get <key>|set <key> <value>|init|path|reload|validate|import [--file <path>|--from-stdin] [--yes]|edit>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ HISTORY                                                        │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'history',
    aliases: [],
    description: 'Show command history with optional search query.',
    keyHint: 'read-only · [query]',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const entries = await readHistory();
      const query = args.join(' ').toLowerCase();
      const matched = query ? entries.filter((e) => e.command.toLowerCase().includes(query)) : entries;
      if (json) return { entries: matched };
      if (!matched.length) { ui.print(query ? `No history matches "${query}".` : 'No command history yet.'); return; }
      ui.print('Command history:' + (query ? ` (matching "${query}")` : ''));
      for (const e of matched.slice(-50).reverse()) ui.print(`  ${e.timestamp ? `${e.timestamp}  ` : ''}${e.command}`);
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ CLEAR                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'clear',
    aliases: [],
    description: 'Clear the main pane.',
    keyHint: 'Ctrl+L also clears pane',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui }) => { ui.clearPane(); }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ CONTEXT / COMPACT                                              │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'context',
    aliases: [],
    description: 'Show session context window and token usage.',
    keyHint: 'read-only · token usage',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const last = await readLastSession();
      if (!last) { if (json) return { session: null, tokensUsed: 0, contextWindow: null, percent: 0 }; ui.print('No active session.'); return; }
      const bytes = last.messages.reduce((sum, m) => sum + Buffer.byteLength(String(m.content || ''), 'utf8'), 0);
      const tokensUsed = Math.max(last.messages.length ? 1 : 0, Math.ceil(bytes / 4));
      const contextWindow = 128000;
      const percent = Math.min(100, Math.round((tokensUsed / contextWindow) * 100));
      const report = { session: { id: last.id, title: last.title, messageCount: last.messages.length }, tokensUsed, contextWindow, percent, model: last.model };
      if (json) return report;
      ui.print(`Context: ${tokensUsed}/${contextWindow} tokens (${percent}%)\nSession: ${last.id} (${last.title}) · ${last.messages.length} messages`);
      return;
    }
  },
  {
    name: 'compact',
    aliases: [],
    description: 'Compact the active session transcript. --dry-run previews; confirm before sending summaries to a provider.',
    keyHint: 'confirm before compacting',
    requiresTTY: false,
    destructive: true,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const dryRun = flags.has('--dry-run');
      const confirmed = flags.has('--yes') || flags.has('--confirm');
      const session = await readLastSession();
      if (!session) throw new Error('No active session to compact. Start or resume a session first.');
      if (session.messages.length <= 6) {
        if (json) return { session: session.id, compacted: false, before: session.messages.length, after: session.messages.length, message: 'Session already compact; no messages removed.' };
        ui.print('Session already compact; no messages removed.');
        return;
      }
      const removed = session.messages.slice(0, session.messages.length - 4);
      if (dryRun) {
        const preview = { session: session.id, before: session.messages.length, after: 4, removed: removed.length, preview: removed.map((m) => ({ role: m.role, preview: String(m.content).slice(0, 160) })) };
        if (json) return preview;
        ui.print(`Dry-run: would compact ${removed.length} messages, keeping last 4.`);
        return;
      }
      if (!confirmed && process.stdin.isTTY) {
        const answer = await ui.confirm(`Compact ${removed.length} older messages into a summary? Type yes to continue: `);
        if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Compact cancelled.'); return; }
      }
      if (!confirmed && !process.stdin.isTTY) throw new Error('Compact requires --yes or --confirm in non-TTY mode.');
      const summary = {
        role: 'system',
        content: `Compacted conversation summary: ${removed.length} earlier messages were removed. Prior user topics: ${removed.filter((m) => m.role === 'user').slice(-5).map((m) => String(m.content).replace(/\s+/g, ' ').slice(0, 160)).join(' | ')}`,
        timestamp: new Date().toISOString()
      };
      session.messages = [summary, ...session.messages.slice(-4)];
      session.updatedAt = new Date().toISOString();
      await writeSessionFile(session);
      setSessionDirty(true);
      const report = { session: session.id, compacted: true, before: session.messages.length + removed.length, after: session.messages.length, removed: removed.length };
      if (json) return report;
      ui.print(`✓ Compacted session ${session.id}: removed ${removed.length} messages.`);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ SHELL                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'shell',
    aliases: [],
    description: 'Run a shell command with captured output. Destructive commands require confirmation. Rejected in non-TTY; use paxi ai shell instead.',
    keyHint: '!cmd · destructive confirm · plan mode blocks writes',
    requiresTTY: true,
    destructive: true,
    surface: 'dev',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const command = args.join(' ').trim();
      if (!command) throw new Error('Usage: /shell <command> or !<command>');
      if (/[\r\n]/.test(command)) throw new Error('Shell command must be a single line.');
      if (isDestructiveShellCommand(command)) {
        const confirmed = process.stdin.isTTY ? await ui.confirm(`Run destructive shell command?\n${command}\nType yes to continue: `) : false;
        if (!confirmed) { ui.print('Shell command cancelled.'); return; }
      }
      const result = await runProcess(command, [], { capture: true, tee: false, timeoutMs: 30000, maxOutputBytes: 256 * 1024, env: sanitizedEnvironment() });
      const safeOutput = redactSensitiveText(`${result.stdout || ''}${result.stderr ? '\n' + result.stderr : ''}`).text;
      if (json) return { exitCode: result.code, output: safeOutput };
      ui.print(`Exit code: ${result.code}`);
      ui.print(safeOutput || '(no output)');
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ LOGS                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'logs',
    aliases: [],
    description: 'Show persisted, redacted AI Studio logs. --debug includes debug entries, --clear clears the log.',
    keyHint: 'read-only · --debug · --lines N · --clear',
    requiresTTY: false,
    destructive: false,
    surface: 'dev',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || [], ['--lines']);
      const debug = flags.has('--debug');
      if (flags.has('--clear')) {
        await removeFile(AI_LOG_FILE).catch(() => {});
        if (json) return { cleared: true, logFile: AI_LOG_FILE };
        ui.print(`✓ Cleared AI Studio log ${AI_LOG_FILE}.`);
        return;
      }
      const limit = Math.min(2000, Math.max(1, Number(flags.values['--lines']) || 200));
      let lines = await readStudioLogs(limit);
      if (!debug) lines = lines.filter((line) => !/\sDEBUG\s/.test(line));
      const report = { logFile: AI_LOG_FILE, lines, count: lines.length, debug };
      if (json) return report;
      if (!lines.length) {
        ui.print(`AI Studio logs: no entries yet (${AI_LOG_FILE}).`);
        return;
      }
      ui.print(`AI Studio logs (${lines.length}${debug ? ', debug' : ''}):\n${lines.join('\n')}`);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ UPDATE                                                         │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'update',
    aliases: [],
    description: 'Check for updates only. Never auto-installs.',
    keyHint: 'check only · --json',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const unknown = args.filter((a) => a !== '--json' && a !== '--check');
      if (unknown.length) throw new Error(`/update is check-only and does not accept: ${unknown[0]}. No update was installed.`);
      // Check-only: query the registry version without installing or replacing files.
      let latest = null;
      let checkError = null;
      try {
        const result = await runProcess('npm', ['view', '@paxi-devkit/devkit', 'version'], {
          capture: true, tee: false, timeoutMs: 15000, maxOutputBytes: 64 * 1024, env: sanitizedEnvironment()
        });
        if (result.code === 0) {
          const candidate = String(result.stdout || '').trim().split(/\s+/).filter(Boolean).pop();
          if (candidate && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(candidate)) latest = candidate;
        } else {
          checkError = redactSensitiveText(result.stderr || result.error || `npm exited with code ${result.code}`).text.slice(0, 300);
        }
      } catch (error) {
        checkError = redactSensitiveText(error?.message || String(error)).text.slice(0, 300);
      }
      const updateAvailable = Boolean(latest && latest !== VERSION);
      const report = {
        checked: true, autoUpdate: false, current: VERSION, latest,
        updateAvailable,
        checkError: checkError || null,
        note: 'Check only: PAXI did not install or replace any files. Update manually after reviewing.'
      };
      if (json) return report;
      ui.print(`Current version: ${VERSION}`);
      ui.print(`Latest published version: ${latest || 'could not be determined'}${updateAvailable ? ' (update available)' : latest ? ' (up to date)' : ''}`);
      if (checkError) ui.print(`Check failed: ${checkError}`);
      ui.print(report.note);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ THEME                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'theme',
    aliases: [],
    description: 'Show, list or set the AI Studio theme. Applies immediately and respects NO_COLOR/TERM=dumb.',
    keyHint: '[name|--list] · respects NO_COLOR/TERM=dumb',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const [name] = args;
      const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
      const colorEnabled = !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') && String(process.env.TERM || '').toLowerCase() !== 'dumb';
      if (!name || name === '--list' || name === 'show') {
        const report = { theme: settings.theme || 'default', themes: [...THEMES], colorEnabled };
        if (json) return report;
        ui.print(`Current theme: ${report.theme} · Colors: ${report.colorEnabled ? 'enabled' : 'disabled (NO_COLOR/TERM=dumb)'}\nAvailable themes: ${report.themes.join(', ')}`);
        return;
      }
      if (!THEMES.includes(name)) throw new Error(`Theme must be one of: ${THEMES.join(', ')}.`);
      settings.theme = name;
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      ui.setTheme?.(name);
      await refreshUiSettings(ui);
      if (json) return { theme: settings.theme, themes: [...THEMES], colorEnabled, applied: true };
      ui.print(`✓ Theme set to ${settings.theme}.`);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ FEEDBACK / BUG                                                 │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'feedback',
    aliases: ['bug'],
    description: 'Issue template with version/doctor info (no secrets).',
    keyHint: 'no secrets · version + doctor info',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const config = await getConfig();
      const template = {
        title: '[AI Studio] <short summary>',
        labels: ['ai-studio', 'bug'],
        body: [
          '### PAXI AI Studio feedback',
          '',
          `- PAXI version: ${VERSION}`,
          `- Platform: ${os.platform()} ${os.release()} (${os.arch()})`,
          `- Node: ${process.version}`,
          `- AI mode: ${config.aiMode}`,
          `- Shell mode: ${getShellMode()}`,
          '',
          '### What happened?',
          '',
          '<!-- Describe the issue. Do not paste API keys, vault passphrases or secrets. -->',
          '',
          '### Steps to reproduce',
          '',
          '1. ',
          '2. ',
          '',
          '### Expected behavior',
          '',
          '',
          '### Diagnostic summary',
          '',
          '```json',
          JSON.stringify({ version: VERSION, aiMode: config.aiMode, mode: getShellMode(), platform: os.platform(), arch: os.arch(), node: process.version }, null, 2),
          '```'
        ].join('\n'),
        repository: 'https://github.com/wunmiade69-sudo/paxi-devkit/issues/new'
      };
      if (json) return template;
      ui.print(template.body);
      ui.print(`\nOpen an issue: ${template.repository}`);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ MODE                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'mode',
    aliases: [],
    description: 'Show or switch shell mode: plan (read-only) or build (allows edits).',
    keyHint: 'plan · build · default build',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    subcommands: ['show', 'plan', 'build'],
    handler: async ({ args, ui, json }) => {
      const [action] = args;
      if (!action || action === 'show') {
        const report = { mode: getShellMode(), plan: 'read-only shortcuts allowed; /apk build|sign blocked', build: '/apk build|sign allowed when explicitly invoked by the user' };
        if (json) return report;
        ui.print(`Shell mode: ${getShellMode()}\nplan — read-only shortcuts (/doctor, /apk doctor, /status, /diff) allowed; /apk build and /apk sign blocked.\nbuild — /apk build and /apk sign allowed when explicitly invoked.\nSwitch with /mode plan or /mode build.`);
        return;
      }
      if (action === 'plan' || action === 'build') {
        setShellMode(action);
        if (json) return { mode: getShellMode() };
        ui.print(`✓ Shell mode set to ${getShellMode()}.`);
        return;
      }
      throw new Error('Usage: /mode [show|plan|build]');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ DIFF                                                           │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'diff',
    aliases: [],
    description: 'Capture git diff output. Read-only. --stat, --staged, --file.',
    keyHint: 'read-only · --stat · --staged · --file',
    requiresTTY: false,
    destructive: false,
    surface: 'dev',
    requiresAI: false,
    status: 'stable',
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || [], ['--file']);
      const gitArgs = ['diff', ...(flags.has('--stat') ? ['--stat'] : []), ...(flags.has('--staged') ? ['--staged'] : [])];
      const fileArg = flags.values['--file'] || null;
      if (fileArg && fileArg !== true) {
        if (/[\r\n\0]/.test(String(fileArg))) throw new Error('--file must be a single file path.');
        gitArgs.push('--', String(fileArg));
      }
      const result = await runProcess('git', gitArgs, { capture: true, tee: false, timeoutMs: 30000, maxOutputBytes: 256 * 1024, env: sanitizedEnvironment() });
      if (result.code !== 0 && result.stderr && !result.stdout) {
        const errorText = redactSensitiveText(String(result.stderr)).text;
        if (json) return { exitCode: result.code, error: errorText.slice(-1000), lines: [] };
        ui.print(`Not a git repository or git error: ${errorText.slice(-500)}`);
        return;
      }
      const safeOutput = redactSensitiveText(String(result.stdout || '')).text;
      const lines = safeOutput.split(/\r?\n/).filter(Boolean);
      if (json) return { exitCode: result.code, lines, truncated: false };
      if (!lines.length) { ui.print('(no diff)'); return; }
      ui.print(lines.join('\n'));
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ DEBUG                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'debug',
    aliases: [],
    description: 'Debug on/off, last, trace, collect. Collects a redacted local bundle; never uploads.',
    keyHint: 'on/off · last · trace · collect writes redacted bundle',
    requiresTTY: false,
    destructive: false,
    surface: 'system',
    requiresAI: false,
    status: 'stable',
    subcommands: ['on', 'off', 'last', 'trace', 'collect'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest);
      const traceSteps = Array.isArray(ui?.repl?.trace) ? ui.repl.trace : [];
      if (!action || action === 'on' || action === 'off') {
        const debug = action !== 'off';
        const settings = { ...(await readJson(AI_SETTINGS_FILE, {})), debug };
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        if (ui?.repl) ui.repl.cachedSettings = settings;
        await refreshUiSettings(ui);
        if (json) return { debug };
        ui.print(debug ? 'Debug logging enabled.' : 'Debug logging disabled.');
        return;
      }
      if (action === 'last') {
        const failed = [...traceSteps].reverse().find((step) => step.status === 'failed' || step.error);
        const last = failed || traceSteps[traceSteps.length - 1] || null;
        const logs = (await readStudioLogs(200)).filter((line) => !/\sDEBUG\s/.test(line));
        const lastError = failed?.error || failed?.result || (last?.status === 'failed' ? last.error : null) || null;
        if (json) {
          return {
            found: Boolean(last),
            step: last ? redactObject(last) : null,
            error: lastError ? redactSensitiveText(String(lastError)).text : null,
            lastLog: logs[logs.length - 1] || null
          };
        }
        if (!last) {
          ui.print(traceSteps.length ? 'No failed steps recorded in this session.' : 'No trace steps recorded yet. Run a command first.');
          if (logs.length) ui.print(`Last log: ${logs[logs.length - 1]}`);
          return;
        }
        ui.print(`Last ${failed ? 'failed' : 'trace'} step: ${last.kind || ''} ${last.name || ''} [${last.status || 'unknown'}]${last.durationMs !== undefined ? ` ${last.durationMs}ms` : ''}`);
        if (last.error) ui.print(`Error: ${redactSensitiveText(String(last.error)).text}`);
        if (last.result) ui.print(`Result: ${redactSensitiveText(String(last.result)).text}`);
        if (logs.length) ui.print(`Last log: ${logs[logs.length - 1]}`);
        return;
      }
      if (action === 'trace') {
        if (json) return { steps: redactObject(traceSteps) };
        if (!traceSteps.length) { ui.print('No trace steps recorded in this session yet.'); return; }
        ui.print(`Trace steps (${traceSteps.length}):`);
        for (const step of traceSteps) {
          const dur = step.durationMs !== undefined ? ` ${step.durationMs}ms` : '';
          ui.print(`  ${String(step.kind || '').padEnd(8)} ${String(step.name || '').padEnd(16)} ${String(step.status || '').padEnd(8)}${dur}${step.error ? ` · ${redactSensitiveText(String(step.error)).text}` : ''}${step.result ? ` · ${redactSensitiveText(String(step.result)).text}` : ''}`);
        }
        return;
      }
      if (action === 'collect') {
        const config = await getConfig();
        const logs = (await readStudioLogs(200)).map((line) => redactSensitiveText(line).text);
        const trace = traceSteps.map((step) => ({
          kind: step.kind, name: step.name, status: step.status, durationMs: step.durationMs,
          error: step.error ? redactSensitiveText(String(step.error)).text : undefined,
          result: step.result ? redactSensitiveText(String(step.result)).text : undefined,
        }));
        const bundle = {
          version: VERSION, platform: os.platform(), arch: os.arch(), node: process.version,
          aiMode: config.aiMode, mode: getShellMode(),
          activeRoute: config.aiRoutes?.general || null,
          activeSession: ui?.repl?.activeSession ? { id: ui.repl.activeSession.id, title: ui.repl.activeSession.title, messages: ui.repl.activeSession.messages?.length || 0 } : null,
          trace, logs, redacted: true, generatedAt: new Date().toISOString(),
        };
        const safeBundle = redactObject(bundle);
        const safeText = redactSensitiveText(JSON.stringify(safeBundle, null, 2)).text;
        const safeJson = (() => { try { return JSON.parse(safeText); } catch { return { redacted: true }; } })();
        const bundleFile = path.join(dataDir(), 'ai-debug-bundle.json');
        try {
          await fs.mkdir(path.dirname(bundleFile), { recursive: true, mode: 0o700 }).catch(() => {});
          await fs.writeFile(bundleFile, safeText, { mode: 0o600 });
        } catch (error) {
          if (json) return { bundle: safeJson, file: null, note: 'Redacted local bundle; not uploaded.', writeError: error?.message || String(error) };
          ui.print(`Debug bundle (redacted, not uploaded):\n${safeText}`);
          return;
        }
        if (json) return { bundle: safeJson, file: bundleFile, note: 'Redacted local bundle written to disk; not uploaded.' };
        ui.print(`Debug bundle (redacted, not uploaded): ${bundleFile}`);
        ui.print(`Trace steps: ${trace.length} · Log lines: ${logs.length}`);
        return;
      }
      throw new Error('Usage: /debug [on|off|last|trace|collect]');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ APK / BUILD-APK                                                │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'apk',
    aliases: ['build-apk'],
    description: 'Thin wrapper over existing paxi doctor/build/builds/install. doctor|build [flags]|sign|output|install. No second builder or signer.',
    keyHint: 'doctor · build [flags] · sign · output · install',
    requiresTTY: false,
    destructive: false,
    surface: 'dev',
    requiresAI: false,
    status: 'stable',
    subcommands: ['doctor', 'build', 'sign', 'output', 'install'],
    handler: async ({ args = [], ui, json = false, deps = {} }) => {
      const [action, ...rest] = args;
      const runWrapped = (wrapperArgs) => {
        try {
          return runPaxiCli(wrapperArgs, { deps });
        } catch (error) {
          const message = redactSensitiveText(error?.message || String(error)).text.replace(/MODULE_NOT_FOUND/g, 'module resolution failed');
          return { entrypoint: null, stdout: '', stderr: message, status: 1, error: message };
        }
      };
      const printWrapped = (result, jsonFlag) => {
        const output = capturedCliText(result);
        if (jsonFlag) return { exitCode: result.status, output, entrypoint: result.entrypoint };
        ui.print(`Exit code: ${result.status}`);
        ui.print(output || '(no output)');
        if (result.error && result.status !== 0) {
          const detail = redactSensitiveText(result.error).text;
          if (!output.includes(detail)) ui.print(detail);
        }
        return { exitCode: result.status, output };
      };

      if (!action || action === 'doctor' || action === 'panel') {
        const flags = parseFlags(rest, ['--project']);
        const jsonFlag = flags.has('--json') || json;
        const offline = flags.has('--offline');
        const projectPath = flags.values['--project'] || null;
        const doctorArgs = ['doctor'];
        if (jsonFlag) doctorArgs.push('--json');
        if (offline) doctorArgs.push('--offline');
        if (projectPath) doctorArgs.push('--project', projectPath);
        return printWrapped(runWrapped(doctorArgs), json);
      }
      if (action === 'build') {
        if (getShellMode() === MODE_PLAN) {
          const msg = 'Plan mode: /apk build is blocked. Switch to build mode with /mode build.';
          if (json) return { blocked: true, mode: 'plan', message: msg };
          ui.print(msg);
          return;
        }
        const flags = parseFlags(rest, []);
        const jsonFlag = flags.has('--json') || json;
        const buildArgs = ['build', ...rest];
        return printWrapped(runWrapped(buildArgs), json);
      }
      if (action === 'sign') {
        if (getShellMode() === MODE_PLAN) {
          const msg = 'Plan mode: /apk sign is blocked. Switch to build mode with /mode build.';
          if (json) return { blocked: true, mode: 'plan', message: msg };
          ui.print(msg);
          return;
        }
        const guidance = {
          supported: false,
          message: 'PAXI has no standalone APK signing command. Signing is configured in the existing Gradle/Xcode project.',
          existingFlow: 'Configure signing locally, then run `paxi build --release` (existing release guard and apksigner/aapt2 or bundletool verification). PAXI does not print keystore passwords or signing secrets.',
          verify: 'Inspect an existing artifact with `paxi verify <artifact> [--strict]`.'
        };
        if (json) return guidance;
        ui.print(guidance.message);
        ui.print(guidance.existingFlow);
        ui.print(guidance.verify);
        return;
      }
      if (action === 'output') {
        const flags = parseFlags(rest, ['--project', '--diagnose', '--failed']);
        const jsonFlag = flags.has('--json') || json;
        const buildsArgs = ['builds'];
        if (jsonFlag) buildsArgs.push('--json');
        if (flags.has('--failed')) buildsArgs.push('--failed');
        if (flags.values['--project']) buildsArgs.push('--project', flags.values['--project']);
        if (flags.values['--diagnose']) buildsArgs.push('--diagnose', flags.values['--diagnose']);
        return printWrapped(runWrapped(buildsArgs), json);
      }
      if (action === 'install') {
        if (getShellMode() === MODE_PLAN) {
          const msg = 'Plan mode: /apk install is blocked. Switch to build mode with /mode build.';
          if (json) return { blocked: true, mode: 'plan', message: msg };
          ui.print(msg);
          return;
        }
        const [apkPath] = rest;
        if (!apkPath) throw new Error('Usage: /apk install <app.apk> [--device id] [--strict]');
        return printWrapped(runWrapped(['install', apkPath, ...rest.slice(1)]), json);
      }
      throw new Error('Usage: /apk [doctor|build [existing paxi build flags...]|sign|output|install <app.apk>]');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ MCP                                                            │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'mcp',
    aliases: [],
    description: 'Manage MCP servers: list, add, import, remove, enable/disable, restart, tools, test.',
    keyHint: 'list · add <name> --command <cmd>|--url <url> [--env KEY=VALUE] · import · remove · tools · test',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['list', 'add', 'import', 'remove', 'enable', 'disable', 'restart', 'tools', 'test'],
    handler: async ({ args = [], ui, json = false, passphrase = null, deps = {} }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest, ['--passphrase-env', '--file', '--command', '--url', '--env', '--args', '--name']);
      const jsonFlag = flags.has('--json') || json;
      const mcpFile = deps.mcpFile || AI_MCP_FILE;
      const ensureMcpDir = async () => {
        const dir = path.dirname(mcpFile);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
      };
      const readMcp = async () => {
        const data = await readJson(mcpFile, { version: 1, servers: {} });
        return { version: 1, servers: data?.servers && typeof data.servers === 'object' ? data.servers : {} };
      };
      const writeMcp = async (data) => await writeJsonSecure(mcpFile, data);
      const resolvePass = () => resolvePassphraseValue(passphrase, parseFlags(rest, ['--passphrase-env']));
      const doProbe = async (server) => {
        const pass = (() => { try { return resolvePass(); } catch { return null; } })();
        if (typeof deps.probeMcpServer === 'function') return await deps.probeMcpServer(server, { passphrase: pass });
        return await probeMcpServer(server, { passphrase: pass, fetchImpl: deps.fetch || globalThis.fetch });
      };

      const analyzeMcpWarnings = ({ command = '', args = [], url = '' } = {}) => {
        const warnings = [];
        const commandText = String(command || '');
        const allText = [commandText, ...args.map(String)].join(' ');
        if (/[;&|`$><\r\n]/.test(commandText) || /\$\(/.test(commandText)) {
          warnings.push('Command contains shell metacharacters; PAXI launches MCP servers with shell:false, so these characters are passed literally and may be a command-injection attempt.');
        }
        const base = commandText.split(/[\\/]/).pop()?.toLowerCase() || '';
        if (['sh', 'bash', 'zsh', 'dash', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh'].includes(base) || args.some((arg) => /^-[cC]$/.test(String(arg)))) {
          warnings.push('MCP server invokes a shell interpreter with command arguments, which can execute arbitrary shell commands and bypass the direct-exec sandbox.');
        }
        if (args.some((arg) => /(^|[\\/])\.\.([\\/]|$)/.test(String(arg)))) {
          warnings.push('Arguments reference parent-directory paths and may expose files outside the project or workspace.');
        }
        if (args.some((arg) => /^(--?(?:root|fs-root|allow-all|allow-write|dangerously-allow|full-access)(?:=|$))/i.test(String(arg))) || /(^|[\s=])\/(?:\s|$)/.test(allText)) {
          warnings.push('Arguments appear to request broad filesystem access (such as root "/" or an allow-all flag). Review the server permissions.');
        }
        if (url && /^(?:https?:\/\/)?(?:0\.0\.0\.0|\[::\])/i.test(url)) warnings.push('MCP URL binds or targets a wildcard address; confirm the endpoint is intended.');
        return [...new Set(warnings)];
      };

      const validateName = (name) => {
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(String(name || ''))) throw new Error('MCP server name must use lowercase letters, numbers, dots, dashes or underscores.');
        return String(name);
      };

      if (!action || action === 'list') {
        const probe = !flags.has('--no-probe');
        await ensureMcpDir();
        const data = await readMcp();
        const servers = Object.values(data.servers || {}).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        const result = [];
        for (const server of servers) {
          let probeResult = { status: server.disabled ? 'disabled' : 'configured', tools: [], toolCount: 0, latencyMs: 0, error: null };
          if (probe && !server.disabled) {
            probeResult = await doProbe(server);
          } else if (server.disabled) {
            probeResult = { status: 'disabled', tools: [], toolCount: 0, latencyMs: 0, error: null };
          }
          result.push({
            name: server.name, transport: server.transport, status: probeResult.status,
            toolCount: probeResult.toolCount ?? (probeResult.tools?.length || 0),
            tools: probeResult.tools || [],
            latencyMs: probeResult.latencyMs,
            error: probeResult.error || null,
            envKeys: server.envKeys || [], command: server.command || null, args: server.args || [],
            url: server.url || null, warnings: server.warnings || [], updatedAt: server.updatedAt,
          });
        }
        if (jsonFlag) return { servers: result };
        if (!result.length) { ui.print('No MCP servers configured.'); return; }
        ui.print('MCP servers:');
        for (const s of result) {
          ui.print(`  ${s.name.padEnd(18)} ${String(s.transport).padEnd(6)} ${String(s.status).padEnd(10)} tools=${s.toolCount}${s.latencyMs !== undefined ? ` ${s.latencyMs}ms` : ''}`);
          if (s.command) ui.print(`    command: ${s.command}${(s.args || []).length ? ` ${s.args.join(' ')}` : ''}`);
          if (s.url) ui.print(`    url: ${s.url}`);
          if ((s.envKeys || []).length) ui.print(`    env keys: ${s.envKeys.join(', ')} (values stored encrypted)`);
          for (const w of s.warnings || []) ui.print(`    ! Warning: ${w}`);
          if (s.error) ui.print(`    error: ${s.error}`);
        }
        return;
      }

      if (action === 'add') {
        let name = null; let command = null; let url = null; let replace = false;
        const childArgs = []; const env = []; let passphraseEnv = null;
        const known = new Set(['--command', '--url', '--env', '--args', '--replace', '--json', '--passphrase-env', '--yes', '--help', '-h', '--name']);
        for (let i = 0; i < rest.length; i += 1) {
          const a = rest[i];
          if (a === '--command' || a.startsWith('--command=')) {
            command = a.startsWith('--command=') ? a.slice('--command='.length) : rest[++i];
          } else if (a === '--url' || a.startsWith('--url=')) {
            url = a.startsWith('--url=') ? a.slice('--url='.length) : rest[++i];
          } else if (a === '--env' || a.startsWith('--env=')) {
            const value = a.startsWith('--env=') ? a.slice('--env='.length) : rest[++i];
            env.push(value);
          } else if (a === '--passphrase-env' || a.startsWith('--passphrase-env=')) {
            passphraseEnv = a.startsWith('--passphrase-env=') ? a.slice('--passphrase-env='.length) : rest[++i];
          } else if (a === '--args') {
            while (i + 1 < rest.length && !known.has(rest[i + 1])) { childArgs.push(rest[++i]); }
          } else if (a.startsWith('--args=')) {
            childArgs.push(a.slice('--args='.length));
          } else if (a === '--replace') { replace = true; }
          else if (a === '--json' || a === '--yes' || a === '--help' || a === '-h') { /* handled by caller */ }
          else if (a === '--name' || a.startsWith('--name=')) {
            name = a.startsWith('--name=') ? a.slice('--name='.length) : rest[++i];
          } else if (a.startsWith('-')) {
            throw new Error(`Unknown MCP option: ${a}`);
          } else if (!name) { name = a; }
          else { childArgs.push(a); }
        }
        if (!name) throw new Error('Usage: /mcp add <name> --command <cmd> [--args ...] | --url <endpoint> [--env KEY=VALUE] [--json]');
        validateName(name);
        const transport = url ? 'http' : 'stdio';
        if (transport === 'http') {
          if (command) throw new Error('Specify either --url or --command for an MCP server, not both.');
          let parsedUrl;
          try { parsedUrl = new URL(url); } catch { throw new Error('MCP URL is not a valid URL.'); }
          if (!['https:', 'http:'].includes(parsedUrl.protocol)) throw new Error('MCP URL must use http or https.');
        } else {
          if (!command || !command.trim()) throw new Error('MCP stdio servers require --command <command>.');
          command = command.trim();
        }
        const envPairs = {};
        for (const item of env) {
          const idx = item.indexOf('=');
          if (idx <= 0) throw new Error('MCP --env values must use KEY=VALUE format.');
          const key = item.slice(0, idx);
          const value = item.slice(idx + 1);
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid MCP environment variable name: ${key}`);
          if (!value || /[\r\n\0]/.test(value)) throw new Error(`MCP environment variable ${key} needs a single-line non-empty value.`);
          envPairs[key] = value;
        }
        const envKeys = Object.keys(envPairs).sort();
        let pass = null;
        if (envKeys.length) {
          pass = passphraseEnv ? process.env[passphraseEnv] : resolvePassphraseValue(passphrase, flags);
          if (!pass) throw new Error('A vault passphrase is required to store MCP environment secrets. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
          const passCheck = validateVaultPassphrase(pass);
          if (!passCheck.ok) throw new Error(passCheck.error);
        }
        const warnings = analyzeMcpWarnings({ command: command || '', args: childArgs, url: url || '' });
        await ensureMcpDir();
        const data = await readMcp();
        const existing = data.servers[name] || null;
        if (existing && !replace) throw new Error(`MCP server "${name}" already exists. Remove it or pass --replace.`);
        const now = new Date().toISOString();
        const server = {
          name, transport, ...(transport === 'stdio' ? { command, args: childArgs } : { url }),
          envKeys, disabled: false, warnings, createdAt: existing?.createdAt || now, updatedAt: now,
        };
        let secretKeysStored = 0;
        if (envKeys.length) {
          const storedNow = [];
          try {
            for (const key of envKeys) {
              await saveVaultSecret(mcpSecretIdFor(name, key), envPairs[key], pass);
              storedNow.push(key);
            }
          } catch (error) {
            for (const key of storedNow) await removeVaultSecret(mcpSecretIdFor(name, key), pass).catch(() => {});
            throw new Error(`Could not store MCP environment secrets: ${redactSensitiveText(error?.message || String(error)).text}`);
          }
          secretKeysStored = storedNow.length;
          if (existing?.envKeys?.length) {
            for (const oldKey of existing.envKeys) {
              if (!envKeys.includes(oldKey)) await removeVaultSecret(mcpSecretIdFor(name, oldKey), pass).catch(() => {});
            }
          }
        } else if (existing?.envKeys?.length) {
          const cleanPass = (() => { try { return resolvePassphraseValue(passphrase, flags); } catch { return null; } })();
          if (cleanPass) {
            for (const oldKey of existing.envKeys) await removeVaultSecret(mcpSecretIdFor(name, oldKey), cleanPass).catch(() => {});
          }
        }
        data.servers[name] = server;
        await writeMcp(data);
        if (jsonFlag) return { server, warnings, secretKeysStored };
        ui.print(`✓ MCP server ${server.name} added (${server.transport})${secretKeysStored ? ` with ${secretKeysStored} vault secret(s)` : ''}.`);
        if (warnings.length) {
          ui.print('! Warnings:');
          for (const w of warnings) ui.print(`  ! ${w}`);
        }
        return;
      }

      if (action === 'import') {
        const file = flags.values['--file'] || null;
        const replace = flags.has('--replace');
        const confirmedFlag = flags.has('--yes') || flags.has('-y');
        const input = deps.stdin || process.stdin;
        let text = '';
        if (file) {
          text = await fs.readFile(file, 'utf8');
        } else if (flags.has('--stdin') || flags.has('--from-stdin') || !isInteractiveUi(ui, jsonFlag)) {
          text = await readStdinUntilEOF(input);
        } else {
          throw new Error('Usage: /mcp import --file <path> | --from-stdin [--yes] [--replace]');
        }
        text = text.replace(/\r/g, '');
        if (/\0/.test(text)) throw new Error('Refusing to import MCP config with NUL/binary bytes.');
        if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('MCP import exceeds 256KB limit.');
        let parsed;
        try {
          parsed = JSON.parse(stripComments(text));
        } catch (error) {
          throw new Error(`MCP import expects JSON (comments allowed): ${error?.message || String(error)}`);
        }
        let sourceServers = parsed?.mcpServers || parsed?.servers;
        if (Array.isArray(sourceServers)) {
          sourceServers = Object.fromEntries(sourceServers.map((entry) => [entry?.name, entry]));
        }
        if (!sourceServers || typeof sourceServers !== 'object') {
          throw new Error('MCP import JSON must contain an "mcpServers" or "servers" object.');
        }
        const plans = [];
        for (const [rawName, def] of Object.entries(sourceServers)) {
          if (!def || typeof def !== 'object' || Array.isArray(def)) throw new Error(`MCP import entry "${rawName}" must be an object.`);
          const name = validateName(def.name || rawName);
          const isHttp = Boolean(def.url || def.serverUrl);
          const command = def.command ? String(def.command).trim() : null;
          const url = isHttp ? String(def.url || def.serverUrl) : null;
          if (isHttp && command) throw new Error(`MCP import entry "${name}" must specify either command or url, not both.`);
          if (!isHttp && !command) throw new Error(`MCP import entry "${name}" requires a command or url.`);
          if (isHttp) {
            let parsedUrl;
            try { parsedUrl = new URL(url); } catch { throw new Error(`MCP import entry "${name}" has an invalid URL.`); }
            if (!['https:', 'http:'].includes(parsedUrl.protocol)) throw new Error(`MCP import entry "${name}" URL must use http or https.`);
          }
          const childArgs = Array.isArray(def.args) ? def.args.map(String) : (typeof def.args === 'string' ? [def.args] : []);
          const envPairs = {};
          if (def.env !== undefined) {
            if (!def.env || typeof def.env !== 'object' || Array.isArray(def.env)) throw new Error(`MCP import entry "${name}" env must be an object.`);
            for (const [envKey, rawValue] of Object.entries(def.env)) {
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) throw new Error(`MCP import entry "${name}" has invalid env variable name ${envKey}.`);
              const value = String(rawValue ?? '');
              if (!value || /[\r\n\0]/.test(value)) throw new Error(`MCP import entry "${name}" env variable ${envKey} needs a single-line non-empty value.`);
              envPairs[envKey] = value;
            }
          }
          const envKeys = Object.keys(envPairs).sort();
          const warnings = analyzeMcpWarnings({ command: command || '', args: childArgs, url: url || '' });
          plans.push({
            name, transport: isHttp ? 'http' : 'stdio',
            ...(isHttp ? { url } : { command, args: childArgs }),
            envPairs, envKeys, warnings, disabled: def.disabled === true || def.enabled === false,
          });
        }
        if (!plans.length) throw new Error('MCP import contained no servers.');
        await ensureMcpDir();
        const data = await readMcp();
        for (const plan of plans) {
          if (data.servers[plan.name] && !replace) throw new Error(`MCP server "${plan.name}" already exists. Pass --replace to update it.`);
        }
        const needsCleanup = plans.some((plan) => !plan.envKeys.length && (data.servers[plan.name]?.envKeys?.length || 0) > 0);
        const needsPass = plans.some((plan) => plan.envKeys.length) || needsCleanup;
        let pass = null;
        if (needsPass) {
          pass = resolvePassphraseValue(passphrase, flags);
          if (!pass) throw new Error('A vault passphrase is required to import MCP environment secrets. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
          const passCheck = validateVaultPassphrase(pass);
          if (!passCheck.ok) throw new Error(passCheck.error);
        }
        const summary = plans.map((plan) => `${plan.name} (${plan.transport})${plan.envKeys.length ? ` · env keys: ${plan.envKeys.join(', ')}` : ''}${plan.warnings.length ? ` · ${plan.warnings.length} warning(s)` : ''}`);
        if (jsonFlag && !confirmedFlag && isInteractiveUi(ui, jsonFlag)) {
          // JSON interactive preview still requires confirmation.
        }
        if (!jsonFlag) {
          ui.print(`MCP import preview (${plans.length} server(s)):\n${summary.map((line) => `  ${line}`).join('\n')}`);
          for (const plan of plans) for (const warning of plan.warnings) ui.print(`  ! ${plan.name}: ${warning}`);
        }
        let confirmed = confirmedFlag;
        if (!confirmed && isInteractiveUi(ui, jsonFlag)) {
          const answer = await ui.confirm({
            title: 'Import MCP servers',
            message: `Import ${plans.length} MCP server(s)? Type yes to continue: `,
            flow: 'mcp',
            step: 'import-confirm',
          });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('MCP import cancelled.'); return { cancelled: true }; }
          confirmed = true;
        }
        if (!confirmed && !isInteractiveUi(ui, jsonFlag)) throw new Error('MCP import requires --yes in non-TTY mode.');
        const now = new Date().toISOString();
        const imported = [];
        for (const plan of plans) {
          const existing = data.servers[plan.name] || null;
          if (plan.envKeys.length) {
            const storedNow = [];
            try {
              for (const key of plan.envKeys) {
                await saveVaultSecret(mcpSecretIdFor(plan.name, key), plan.envPairs[key], pass);
                storedNow.push(key);
              }
            } catch (error) {
              for (const key of storedNow) await removeVaultSecret(mcpSecretIdFor(plan.name, key), pass).catch(() => {});
              throw new Error(`Could not store MCP environment secrets for ${plan.name}: ${redactSensitiveText(error?.message || String(error)).text}`);
            }
            if (existing?.envKeys?.length) {
              for (const oldKey of existing.envKeys) {
                if (!plan.envKeys.includes(oldKey)) await removeVaultSecret(mcpSecretIdFor(plan.name, oldKey), pass).catch(() => {});
              }
            }
          } else if (existing?.envKeys?.length) {
            for (const oldKey of existing.envKeys) {
              await removeVaultSecret(mcpSecretIdFor(plan.name, oldKey), pass).catch(() => {});
            }
          }
          const server = {
            name: plan.name, transport: plan.transport,
            ...(plan.transport === 'stdio' ? { command: plan.command, args: plan.args || [] } : { url: plan.url }),
            envKeys: plan.envKeys, disabled: plan.disabled, warnings: plan.warnings,
            createdAt: existing?.createdAt || now, updatedAt: now,
          };
          data.servers[plan.name] = server;
          imported.push({ name: server.name, transport: server.transport, envKeys: server.envKeys, warnings: server.warnings });
        }
        await writeMcp(data);
        if (jsonFlag) return { imported, count: imported.length, replaced: replace };
        ui.print(`✓ Imported ${imported.length} MCP server(s).`);
        for (const item of imported) ui.print(`  ${item.name} (${item.transport})${item.envKeys.length ? ` · ${item.envKeys.length} vault secret(s)` : ''}`);
        return;
      }

      if (action === 'remove') {
        const name = positionalArgs(rest, ['--passphrase-env'])[0];
        if (!name) throw new Error('Usage: /mcp remove <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        if (server.envKeys && server.envKeys.length) {
          let pass = (() => { try { return resolvePass(); } catch { return null; } })();
          if (!pass && isInteractiveUi(ui, jsonFlag)) {
            pass = await ui.secret({
              title: 'Unlock AI vault',
              description: `Enter your PAXI AI vault passphrase to remove stored secrets for ${name} (hidden).`,
              validate: validateVaultPassphrase,
              flow: 'mcp',
              step: 'unlock',
            });
            if (!pass) { ui.print('MCP server removal cancelled.'); return { cancelled: true }; }
          }
          if (!pass) {
            if (await vaultExists().catch(() => false)) throw new Error('A vault passphrase is required to remove stored MCP environment secrets.');
          }
          if (pass) {
            const passCheck = validateVaultPassphrase(pass);
            if (!passCheck.ok) throw new Error(passCheck.error);
            for (const key of server.envKeys) await removeVaultSecret(mcpSecretIdFor(name, key), pass);
          }
        }
        delete data.servers[name];
        await writeMcp(data);
        if (jsonFlag) return { removed: name };
        ui.print(`✓ Removed MCP server ${name}.`);
        return;
      }

      if (action === 'enable' || action === 'disable') {
        const name = positionalArgs(rest, [])[0];
        if (!name) throw new Error(`Usage: /mcp ${action} <name>`);
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        server.disabled = action === 'disable';
        server.updatedAt = new Date().toISOString();
        await writeMcp(data);
        if (jsonFlag) return { name, disabled: server.disabled };
        ui.print(`✓ MCP server ${name} ${action === 'enable' ? 'enabled' : 'disabled'}.`);
        return;
      }

      if (action === 'restart') {
        const name = positionalArgs(rest, ['--passphrase-env'])[0];
        if (!name) throw new Error('Usage: /mcp restart <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        const probeResult = await doProbe(server);
        server.restartedAt = new Date().toISOString();
        server.lastStatus = probeResult.status;
        server.updatedAt = server.restartedAt;
        await writeMcp(data);
        if (jsonFlag) return { name, restartedAt: server.restartedAt, status: probeResult.status, toolCount: probeResult.toolCount, latencyMs: probeResult.latencyMs, error: probeResult.error };
        ui.print(`✓ MCP server ${name} restart recorded at ${server.restartedAt} · status=${probeResult.status} · tools=${probeResult.toolCount ?? 0}${probeResult.error ? ` — ${probeResult.error}` : ''}`);
        return;
      }

      if (action === 'test') {
        const name = positionalArgs(rest, ['--passphrase-env'])[0];
        if (!name) throw new Error('Usage: /mcp test <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        if (server.disabled) {
          if (jsonFlag) return { name, transport: server.transport, status: 'disabled', toolCount: 0, tools: [], error: null };
          ui.print(`${name}: disabled`);
          return;
        }
        const probeResult = await doProbe(server);
        const result = { name, transport: server.transport, ...probeResult, warnings: server.warnings || [] };
        if (jsonFlag) return result;
        const icon = result.status === 'connected' ? '✓' : '✖';
        ui.print(`${icon} ${name}: ${result.status}${result.error ? ` — ${result.error}` : ''}${result.latencyMs !== undefined ? ` (${result.latencyMs} ms)` : ''} · tools=${result.toolCount ?? 0}`);
        if (result.tools?.length) {
          for (const tool of result.tools) ui.print(`  · ${tool.name}${tool.description ? ` — ${tool.description}` : ''}`);
        }
        return;
      }

      if (action === 'tools') {
        const name = positionalArgs(rest, ['--passphrase-env'])[0] || null;
        await ensureMcpDir();
        const data = await readMcp();
        if (name) {
          validateName(name);
          const server = data.servers[name];
          if (!server) throw new Error(`MCP server not found: ${name}`);
          const probeResult = await doProbe(server);
          const payload = { name, status: probeResult.status, tools: probeResult.tools || [], error: probeResult.error || null };
          if (jsonFlag) return payload;
          if (probeResult.status === 'error' || probeResult.status === 'locked') {
            ui.print(`✖ ${name}: ${probeResult.status} — ${probeResult.error}`);
            return payload;
          }
          if (probeResult.status === 'disabled') { ui.print(`${name}: disabled`); return payload; }
          ui.print(`MCP tools for ${name} (${payload.tools.length}):`);
          if (!payload.tools.length) ui.print('  (none reported)');
          for (const tool of payload.tools) ui.print(`  · ${tool.name}${tool.description ? ` — ${tool.description}` : ''}`);
          return payload;
        }
        const servers = Object.values(data.servers || {}).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        const results = [];
        for (const server of servers) {
          const probeResult = await doProbe(server);
          results.push({ name: server.name, status: probeResult.status, tools: probeResult.tools || [], error: probeResult.error || null });
        }
        if (jsonFlag) return { servers: results };
        if (!results.length) { ui.print('No MCP servers configured.'); return; }
        ui.print('MCP tools:');
        for (const result of results) {
          ui.print(`  ${result.name} [${result.status}]${result.error ? ` — ${result.error}` : ''}`);
          for (const tool of result.tools) ui.print(`    · ${tool.name}${tool.description ? ` — ${tool.description}` : ''}`);
        }
        return;
      }

      throw new Error('Usage: /mcp <list|add <name> --command <cmd>|--url <url> [--env KEY=VALUE]|import [--file <path>|--from-stdin] [--yes]|remove <name>|enable <name>|disable <name>|restart <name>|test <name>|tools [name]>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ PLUGIN                                                         │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'plugin',
    aliases: ['plugins'],
    description: 'Manage AI plugins: list, install, remove, enable/disable, info, update.',
    keyHint: 'list · install <git-url|npm-package|local-dir> [--yes] · remove · info · update',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['list', 'install', 'remove', 'enable', 'disable', 'info', 'update'],
    handler: async ({ args = [], ui, json = false }) => {
      const [action, ...rest] = args;
      const jsonFlag = parseFlags(rest, []).has('--json') || json;
      const pluginsDir = AI_PLUGINS_DIR;
      await fs.mkdir(pluginsDir, { recursive: true, mode: 0o700 }).catch(() => {});
      const pluginRegistryFile = path.join(CONFIG_DIR, 'ai-plugins.json');
      const readPluginRegistry = async () => {
        const data = await readJson(pluginRegistryFile, { version: 1, plugins: {} });
        return { version: 1, plugins: data?.plugins && typeof data.plugins === 'object' ? data.plugins : {} };
      };
      const writePluginRegistry = async (data) => await writeJsonSecure(pluginRegistryFile, data);

      const analyzeInstallSource = (source) => {
        const raw = String(source ?? '').trim();
        if (!raw || /[\r\n\0]/.test(raw) || raw.length > 2048) throw new Error('Plugin source must be a single git URL, local directory or npm package name.');
        if (/^file:\/\//i.test(raw)) {
          let filePath;
          try { filePath = path.resolve(decodeURIComponent(new URL(raw).pathname)); } catch { throw new Error('Invalid file:// plugin source.'); }
          return { type: 'local', source: raw, path: filePath };
        }
        if (/^git@[^:]+:.+/.test(raw) || /^(?:git|ssh):\/\//i.test(raw) || /^https?:\/\/.*\.git(?:#.*)?$/i.test(raw)) return { type: 'git', source: raw };
        if (/^https?:\/\//i.test(raw)) return { type: 'git', source: raw };
        if (/^\.{0,2}[\\/]/.test(raw) || /^[A-Za-z]:[\\/]/.test(raw)) return { type: 'local', source: raw, path: path.resolve(raw) };
        if (/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[^\s/]+)?$/i.test(raw)) return { type: 'npm', source: raw };
        return { type: 'path', source: raw, path: path.resolve(raw) };
      };

      const pluginSlug = (value) => {
        const raw = String(value ?? '').trim().toLowerCase();
        const slug = raw.replace(/^@/, '').replace(/[\\/]+/g, '-').replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(slug)) throw new Error(`Invalid plugin name "${value}".`);
        return slug;
      };

      const normalizeList = (value) => {
        if (!Array.isArray(value)) return [];
        return value.map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') return String(item.name || item.id || item.command || '').trim();
          return '';
        }).filter(Boolean);
      };

      const readManifest = async (dir) => {
        for (const file of ['paxi-plugin.json', 'plugin.json', 'package.json']) {
          try {
            const parsed = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { manifest: parsed, manifestFile: file };
          } catch {}
        }
        return { manifest: null, manifestFile: null };
      };

      const stageSource = async (preview) => {
        if (preview.type === 'local' || preview.type === 'path') {
          const sourcePath = path.resolve(preview.path);
          if (sourcePath === path.resolve(pluginsDir)) throw new Error('Refusing to install the plugin directory into itself.');
          const stat = await fs.stat(sourcePath).catch(() => null);
          if (!stat?.isDirectory()) throw new Error(`Local plugin path not found or not a directory: ${sourcePath}`);
          return { dir: sourcePath, cleanup: async () => {} };
        }
        const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paxi-plugin-'));
        const cleanup = async () => { await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {}); };
        if (preview.type === 'git') {
          const dest = path.join(tempRoot, 'repo');
          const result = await runProcess('git', ['clone', '--depth', '1', preview.source, dest], {
            capture: true, tee: false, timeoutMs: 60000, maxOutputBytes: 512 * 1024, env: sanitizedEnvironment(),
          });
          if (result.code !== 0) {
            await cleanup();
            const detail = redactSensitiveText(result.stderr || result.stdout || result.error || `git exited with code ${result.code}`).text.trim().slice(0, 500);
            throw new Error(`Plugin git clone failed: ${detail}`);
          }
          return { dir: dest, cleanup };
        }
        if (preview.type === 'npm') {
          const pack = await runProcess('npm', ['pack', preview.source, '--pack-destination', tempRoot, '--ignore-scripts'], {
            capture: true, tee: false, timeoutMs: 60000, maxOutputBytes: 512 * 1024, env: sanitizedEnvironment(),
          });
          if (pack.code !== 0) {
            await cleanup();
            const detail = redactSensitiveText(pack.stderr || pack.stdout || pack.error || `npm exited with code ${pack.code}`).text.trim().slice(0, 500);
            throw new Error(`Plugin npm pack failed: ${detail}`);
          }
          const files = await fs.readdir(tempRoot).catch(() => []);
          const tarball = files.find((file) => file.endsWith('.tgz'));
          if (!tarball) {
            await cleanup();
            throw new Error('npm pack did not produce a plugin tarball.');
          }
          const extractDir = path.join(tempRoot, 'extract');
          await fs.mkdir(extractDir, { recursive: true, mode: 0o700 });
          const extract = await runProcess('tar', ['-xzf', path.join(tempRoot, tarball), '-C', extractDir], {
            capture: true, tee: false, timeoutMs: 30000, maxOutputBytes: 256 * 1024, env: sanitizedEnvironment(),
          });
          if (extract.code !== 0) {
            await cleanup();
            const detail = redactSensitiveText(extract.stderr || extract.output || extract.error || `tar exited with code ${extract.code}`).text.trim().slice(0, 500);
            throw new Error(`Plugin archive extraction failed: ${detail}`);
          }
          const packageDir = path.join(extractDir, 'package');
          const stat = await fs.stat(packageDir).catch(() => null);
          if (!stat?.isDirectory()) {
            await cleanup();
            throw new Error('npm plugin archive did not contain a package directory.');
          }
          return { dir: packageDir, cleanup };
        }
        await cleanup();
        throw new Error(`Unsupported plugin source type: ${preview.type}`);
      };

      const installStaged = async (stage, preview, existing = null) => {
        const { manifest, manifestFile } = await readManifest(stage.dir);
        const rawName = manifest?.paxi?.name || manifest?.name || existing?.name || (preview.type === 'npm' ? preview.source.replace(/@(?:[^/]+)$/u, '') : path.basename(stage.dir));
        const name = existing?.name || pluginSlug(rawName);
        const dest = path.join(pluginsDir, name);
        const sourceResolved = path.resolve(stage.dir);
        const destResolved = path.resolve(dest);
        if (sourceResolved !== destResolved) {
          await fs.rm(dest, { recursive: true, force: true });
          await fs.mkdir(dest, { recursive: true, mode: 0o700 });
          await fs.cp(sourceResolved, dest, { recursive: true, dereference: false });
        }
        const now = new Date().toISOString();
        const permissionsRaw = manifest?.paxi?.permissions ?? manifest?.permissions;
        const permissions = Array.isArray(permissionsRaw)
          ? normalizeList(permissionsRaw)
          : permissionsRaw && typeof permissionsRaw === 'object'
            ? Object.keys(permissionsRaw).filter((key) => permissionsRaw[key])
            : ['read:plugin'];
        const record = {
          schemaVersion: 1,
          name,
          source: preview.source,
          resolvedSource: (preview.type === 'local' || preview.type === 'path') ? path.resolve(preview.path) : preview.source,
          sourceType: preview.type,
          manifestFile,
          dir: dest,
          version: manifest?.paxi?.version || manifest?.version || existing?.version || null,
          description: manifest?.paxi?.description || manifest?.description || existing?.description || '',
          author: manifest?.author && typeof manifest.author === 'object'
            ? (manifest.author.name || '')
            : (manifest?.paxi?.author || manifest?.author || ''),
          permissions: permissions.length ? permissions : ['read:plugin'],
          commands: normalizeList(manifest?.paxi?.commands ?? manifest?.commands),
          hooks: normalizeList(manifest?.paxi?.hooks ?? manifest?.hooks),
          manifest: manifest || null,
          enabled: existing ? existing.enabled !== false : true,
          installedAt: existing?.installedAt || now,
          updatedAt: now,
        };
        const data = await readPluginRegistry();
        data.plugins[name] = record;
        await writePluginRegistry(data);
        return record;
      };

      if (action === 'list' || !action) {
        const data = await readPluginRegistry();
        const plugins = Object.values(data.plugins || {}).map((p) => ({
          name: p.name, version: p.version, source: p.source, sourceType: p.sourceType,
          enabled: p.enabled !== false, description: p.description,
          permissions: p.permissions || [], commands: p.commands || [], hooks: p.hooks || []
        }));
        if (jsonFlag) return { plugins };
        if (!plugins.length) { ui.print('No AI plugins installed.'); return; }
        ui.print('AI plugins:');
        for (const p of plugins) {
          ui.print(`  ${p.enabled ? '✓' : '·'} ${p.name}${p.version ? `@${p.version}` : ''} [${p.sourceType}]`);
          if (p.description) ui.print(`    ${p.description}`);
        }
        return;
      }

      if (action === 'install') {
        const flags = parseFlags(rest, []);
        const positional = positionalArgs(rest, []);
        const source = positional[0] || null;
        if (!source) throw new Error('Usage: /plugin install <git-url|npm-package|local-dir> [--yes] [--json]');
        const confirmedFlag = flags.has('--yes') || flags.has('-y');
        const preview = analyzeInstallSource(source);
        const untrusted = preview.type !== 'local' && preview.type !== 'path';
        const summaryLines = [
          `Source: ${preview.source} (${preview.type})`,
          'Sandbox: plugin files are placed in a PAXI plugin directory and are not executed automatically.',
          'Declared commands, hooks and permissions are read from paxi-plugin.json/plugin.json/package.json and shown in /plugin info.',
          untrusted ? 'Untrusted remote source: review declarations before enabling plugin commands.' : 'Local source: files stay on this device but still run with your user permissions if executed.'
        ];
        if (!jsonFlag) for (const line of summaryLines) ui.print(line);
        let confirmed = confirmedFlag;
        if (!confirmed && isInteractiveUi(ui, jsonFlag)) {
          const answer = await ui.confirm({
            title: 'Install plugin',
            message: `Install this plugin? Type yes to continue: `,
            flow: 'plugin',
            step: 'install-confirm',
          });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Plugin install cancelled.'); return { cancelled: true }; }
          confirmed = true;
        }
        if (!confirmed && !isInteractiveUi(ui, jsonFlag)) {
          throw new Error(`Plugin install requires confirmation.\n${summaryLines.join('\n')}\nRe-run with --yes after reviewing the sandbox and permission summary.`);
        }
        const stage = await stageSource(preview);
        let record;
        try {
          record = await installStaged(stage, preview);
        } finally {
          await stage.cleanup();
        }
        if (jsonFlag) return { name: record.name, source: record.source, sourceType: record.sourceType, version: record.version, permissions: record.permissions, commands: record.commands, hooks: record.hooks };
        ui.print(`✓ Installed plugin ${record.name}${record.version ? `@${record.version}` : ''} from ${record.source} (${record.sourceType}).`);
        ui.print(`Permissions: ${record.permissions.join(', ') || 'read:plugin'}`);
        ui.print(`Commands: ${record.commands.join(', ') || 'none'} · Hooks: ${record.hooks.join(', ') || 'none'}`);
        return;
      }

      if (action === 'remove') {
        const name = positionalArgs(rest, [])[0];
        if (!name) throw new Error('Usage: /plugin remove <name>');
        const data = await readPluginRegistry();
        const plugin = data.plugins[name];
        if (!plugin) throw new Error(`Plugin not found: ${name}`);
        if (plugin.dir) {
          const resolvedDir = path.resolve(plugin.dir);
          const resolvedRoot = path.resolve(pluginsDir);
          if (resolvedDir.startsWith(resolvedRoot + path.sep)) {
            await fs.rm(resolvedDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        delete data.plugins[name];
        await writePluginRegistry(data);
        if (jsonFlag) return { removed: name };
        ui.print(`✓ Removed plugin ${name}.`);
        return;
      }

      if (action === 'enable' || action === 'disable') {
        const name = positionalArgs(rest, [])[0];
        if (!name) throw new Error(`Usage: /plugin ${action} <name>`);
        const data = await readPluginRegistry();
        const plugin = data.plugins[name];
        if (!plugin) throw new Error(`Plugin not found: ${name}`);
        plugin.enabled = action === 'enable';
        plugin.updatedAt = new Date().toISOString();
        await writePluginRegistry(data);
        if (jsonFlag) return { name, enabled: plugin.enabled };
        ui.print(`✓ Plugin ${name} ${action === 'enable' ? 'enabled' : 'disabled'}.`);
        return;
      }

      if (action === 'info') {
        const name = positionalArgs(rest, [])[0];
        if (!name) throw new Error('Usage: /plugin info <name>');
        const data = await readPluginRegistry();
        const plugin = data.plugins[name];
        if (!plugin) throw new Error(`Plugin not found: ${name}`);
        if (jsonFlag) return plugin;
        ui.print(`Plugin: ${plugin.name}${plugin.version ? `@${plugin.version}` : ''} (${plugin.enabled ? 'enabled' : 'disabled'})`);
        ui.print(`Source: ${plugin.source} [${plugin.sourceType}]`);
        ui.print(`Description: ${plugin.description || '(none)'}`);
        ui.print(`Manifest: ${plugin.manifestFile || '(missing)'}`);
        ui.print(`Commands: ${plugin.commands?.length ? plugin.commands.join(', ') : 'none'}`);
        ui.print(`Hooks: ${plugin.hooks?.length ? plugin.hooks.join(', ') : 'none'}`);
        ui.print(`Permissions: ${plugin.permissions?.length ? plugin.permissions.join(', ') : 'read:plugin'}`);
        ui.print(`Directory: ${plugin.dir || '(none)'}`);
        return;
      }

      if (action === 'update') {
        const flags = parseFlags(rest, []);
        const confirmedFlag = flags.has('--yes') || flags.has('-y');
        const positional = positionalArgs(rest, []);
        const name = positional[0] || null;
        const data = await readPluginRegistry();
        let targets;
        if (name) {
          if (!data.plugins[name]) throw new Error(`Plugin not found: ${name}`);
          targets = [data.plugins[name]];
        } else {
          targets = Object.values(data.plugins || {});
        }
        if (!targets.length) {
          if (jsonFlag) return { updated: [], failed: [] };
          ui.print('No plugins installed to update.');
          return { updated: [], failed: [] };
        }
        let confirmed = confirmedFlag;
        if (!confirmed && isInteractiveUi(ui, jsonFlag)) {
          const answer = await ui.confirm({
            title: 'Update plugins',
            message: `Re-fetch ${targets.length} plugin(s) from their configured source? Type yes to continue: `,
            flow: 'plugin',
            step: 'update-confirm',
          });
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Plugin update cancelled.'); return { cancelled: true }; }
          confirmed = true;
        }
        if (!confirmed && !isInteractiveUi(ui, jsonFlag)) throw new Error('Plugin update requires --yes in non-TTY mode.');
        const updated = [];
        const failed = [];
        for (const plugin of targets) {
          try {
            const localSource = plugin.resolvedSource || plugin.source;
            const preview = (plugin.sourceType === 'git' || plugin.sourceType === 'npm')
              ? analyzeInstallSource(plugin.source)
              : { type: plugin.sourceType === 'path' ? 'path' : 'local', source: plugin.source, path: path.resolve(String(localSource).replace(/^file:\/\//i, '')) };
            const stage = await stageSource(preview);
            try {
              const record = await installStaged(stage, preview, plugin);
              updated.push({ name: record.name, version: record.version, sourceType: record.sourceType, updatedAt: record.updatedAt });
            } finally {
              await stage.cleanup();
            }
          } catch (error) {
            const message = redactSensitiveText(error?.message || String(error)).text;
            failed.push({ name: plugin.name, error: message });
          }
        }
        if (jsonFlag) return { updated, failed };
        if (!updated.length && failed.length) {
          for (const f of failed) ui.print(`✖ Failed to update ${f.name}: ${f.error}`);
          return { updated, failed };
        }
        ui.print(`✓ Updated ${updated.length} plugin(s).`);
        for (const u of updated) ui.print(`  ${u.name}${u.version ? `@${u.version}` : ''}`);
        for (const f of failed) ui.print(`  ✖ ${f.name}: ${f.error}`);
        return { updated, failed };
      }

      throw new Error('Usage: /plugin <list|install <git-url|npm-package|local-dir> [--yes]|remove <name>|enable <name>|disable <name>|info <name>|update [name] [--yes]>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ AGENT                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'agent',
    aliases: ['agents'],
    description: 'Manage agents / subagents',
    keyHint: 'list · use <name> · info <name> · spawn <name> [--parallel a,b,c]',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['list', 'use', 'info', 'spawn', 'create', 'reload', 'active', 'cancel'],
    handler: async ({ args, ui, json, passphrase }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest, ['--parallel', '--timeout', '--task', '--file', '--model']);
      const jsonFlag = flags.has('--json') || json;

      // Built-in agents
      const BUILT_INS = Object.freeze([
        { name: 'build', description: 'Build and compile projects', capabilities: ['compile', 'bundle', 'verify'], model: 'build' },
        { name: 'plan', description: 'Planning and architecture', capabilities: ['design', 'estimate', 'schedule'], model: 'plan' },
        { name: 'explore', description: 'Safe exploration and navigation (read-only)', capabilities: ['inspect', 'discover', 'map'], model: 'general' },
        { name: 'review', description: 'Code and security review (diff-focused)', capabilities: ['audit', 'lint', 'analyze'], model: 'review' },
        { name: 'debug', description: 'Diagnosis and troubleshooting (logs/errors)', capabilities: ['trace', 'profile', 'fix'], model: 'debug' }
      ]);

      // Load agents from config.paxi
      const configAgents = {};
      try {
        const loaded = await loadConfigPaxi().catch(() => ({ config: {} }));
        if (loaded.config?.agents && typeof loaded.config.agents === 'object') {
          for (const [name, def] of Object.entries(loaded.config.agents)) {
            configAgents[name] = { ...def, source: 'config.paxi' };
          }
        }
      } catch {}

      // Load agents from markdown files
      const fileAgents = {};
      const agentDirs = [
        path.join(process.env.PAXI_HOME || path.join(os.homedir(), '.local', 'share', 'paxi'), 'agents'),
        path.join(process.cwd(), '.paxi', 'agents')
      ];
      for (const dir of agentDirs) {
        try {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
          const files = await fs.readdir(dir).catch(() => []);
          for (const f of files) {
            if (!f.endsWith('.md')) continue;
            const filePath = path.join(dir, f);
            try {
              const content = await fs.readFile(filePath, 'utf8');
              const fm = parseAgentFrontmatter(content);
              if (fm && typeof fm === 'object') {
                fileAgents[fm.name || f.slice(0, -3)] = { ...fm, source: filePath, file: f };
              }
            } catch {}
          }
        } catch {}
      }

      const allAgents = { ...configAgents, ...fileAgents };

      const resolveAgent = (name) => {
        if (BUILT_INS.find((a) => a.name === name)) return { ...BUILT_INS.find((a) => a.name === name), source: 'built-in' };
        if (allAgents[name]) return allAgents[name];
        return null;
      };

      const isDestructiveCapability = (cap) => /^(shell|write|apk|build|install|delete|remove)$/i.test(cap);

      if (action === 'list' || !action) {
        const agents = [];
        for (const a of BUILT_INS) agents.push({ ...a, source: 'built-in' });
        for (const [name, def] of Object.entries(allAgents)) {
          if (!agents.find((a) => a.name === name)) agents.push({ ...def, name });
        }
        if (jsonFlag) return { agents };
        ui.print('PAXI AI agents:');
        for (const a of agents) {
          ui.print(`  ${a.name.padEnd(10)} ${a.description} · model: ${a.model || 'default'} · tools: ${(a.tools?.allow || a.capabilities || []).join(', ')} · source: ${a.source}`);
        }
        return;
      }

      if (action === 'use') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /agent use <name>');
        const agent = resolveAgent(name);
        if (!agent) throw new Error(`Unknown agent "${name}".`);
        const settings = await readJson(AI_SETTINGS_FILE, {});
        settings.activeAgent = name;
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
        if (jsonFlag) return { agent, active: name };
        ui.print(`✓ Active agent: ${name} (${agent.description})`);
        return;
      }

      if (action === 'info') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /agent info <name>');
        const agent = resolveAgent(name);
        if (!agent) throw new Error(`Unknown agent "${name}".`);
        const info = {
          name: agent.name,
          description: agent.description || '(none)',
          model: agent.model || 'default',
          mode: agent.mode || 'subagent',
          tools: agent.tools || { allow: [], deny: [] },
          capabilities: agent.capabilities || [],
          maxTurns: agent.maxTurns || 10,
          timeoutMs: agent.timeoutMs || 120000,
          allowNested: agent.allowNested || false,
          source: agent.source || 'built-in'
        };
        if (jsonFlag) return info;
        ui.print(`Agent: ${info.name}`);
        ui.print(`Description: ${info.description}`);
        ui.print(`Model: ${info.model} · Mode: ${info.mode}`);
        ui.print(`Tools allow: ${info.tools.allow.join(', ') || '(none)'} · deny: ${info.tools.deny.join(', ') || '(none)'}`);
        ui.print(`Max turns: ${info.maxTurns} · Timeout: ${info.timeoutMs}ms · Nested: ${info.allowNested}`);
        ui.print(`Source: ${info.source}`);
        return;
      }

      if (action === 'spawn') {
        const name = rest.find((a) => !a.startsWith('--'));
        if (!name) throw new Error('Usage: /agent spawn <name> <task> [--timeout ms] [--model <model>] [--parallel a,b,c]');
        const agent = resolveAgent(name);
        if (!agent) throw new Error(`Unknown agent "${name}".`);
        const parallel = flags.values['--parallel'];
        const taskArg = flags.values['--task'] || rest.find((a, i) => i > 0 && !a.startsWith('--')) || '';
        if (!taskArg.trim()) throw new Error('Provide a task for the agent.');
        const timeoutMs = Number(flags.values['--timeout'] || agent.timeoutMs || 120000);
        const model = flags.values['--model'] || agent.model || 'default';

        // Plan mode restrictions
        if (getShellMode() === MODE_PLAN) {
          const caps = agent.capabilities || [];
          const deniedCaps = caps.filter((c) => isDestructiveCapability(c));
          const toolsDeny = agent.tools?.deny || [];
          const toolsAllow = agent.tools?.allow || [];
          const writeShellAllowed = toolsAllow.some((t) => /^(shell|write)$/i.test(t)) && !toolsDeny.some((t) => /^(shell|write)$/i.test(t));
          if (deniedCaps.length > 0 || writeShellAllowed) {
            const msg = `Plan mode: agent "${name}" requests restricted capabilities (${[...deniedCaps, ...toolsAllow.filter((t) => /^(shell|write)$/i.test(t))].join(', ')}). Spawn blocked.`;
            if (jsonFlag) return { blocked: true, mode: 'plan', agent: name, reason: msg };
            ui.print(msg);
            return;
          }
        }

        const unavailableMessage = (agentName) => `Agent runtime is not configured: no LLM execution backend is attached to /agent spawn. Agent "${agentName}" was not run. Configure a model route and use the main chat, or run the task manually.`;
        if (parallel) {
          const agentNames = parallel.split(',').map((s) => s.trim()).filter(Boolean);
          if (agentNames.length > 3) throw new Error('Parallel spawn capped at 3 agents.');
          const runs = [];
          for (const an of agentNames) {
            const a = resolveAgent(an);
            if (!a) throw new Error(`Unknown agent "${an}" in parallel spawn.`);
            const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            runs.push({
              runId,
              agent: an,
              model: a.model || 'default',
              task: `Parallel: ${taskArg.slice(0, 100)}`,
              status: 'unavailable',
              configured: false,
              summary: unavailableMessage(an),
              redacted: true
            });
          }
          if (jsonFlag) return { parallel: true, configured: false, runs, count: runs.length, message: 'Agent runtime is not configured.' };
          ui.print('Agent runtime is not configured. No agents were run.');
          for (const r of runs) ui.print(`  ${r.runId}: ${r.agent} · ${r.summary}`);
          return { parallel: true, configured: false, runs, count: runs.length };
        }

        const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const result = {
          runId,
          agent: name,
          model,
          task: taskArg.slice(0, 200),
          status: 'unavailable',
          configured: false,
          startedAt: new Date().toISOString(),
          completedAt: null,
          durationMs: 0,
          summary: unavailableMessage(name),
          toolCalls: [],
          redacted: true
        };

        if (jsonFlag) return result;
        ui.print(`Agent runtime is not configured (agent: ${name}, run: ${runId}).`);
        ui.print(result.summary);
        return result;
      }

      if (action === 'create') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /agent create <name>');
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(name)) throw new Error('Invalid agent name.');
        const target = path.join(process.cwd(), '.paxi', 'agents', `${name}.md`);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).catch(() => {});
        const exists = await fs.access(target).then(() => true).catch(() => false);
        if (exists && !flags.has('--yes')) {
          if (jsonFlag) return { error: 'Agent file already exists', file: target };
          ui.print(`Agent file already exists: ${target}. Use --yes to overwrite.`);
          return;
        }
        const template = `---
name: ${name}
description: Custom agent for ${name}
mode: subagent
model: coding
tools:
  allow: [read, grep, diff]
  deny: [shell, write, apk]
maxTurns: 6
timeoutMs: 120000
allowNested: false
---

# ${name} Agent

You are a helpful assistant specialized in ${name}. Follow the tool policy and never request vault secrets or API keys.
`;
        await fs.writeFile(target, template, { mode: 0o600 });
        if (jsonFlag) return { file: target, created: true };
        ui.print(`✓ Created agent file at ${target}.`);
        return;
      }

      if (action === 'reload') {
        if (jsonFlag) return { reloaded: true, source: 'config.paxi + markdown files' };
        ui.print('✓ Agent registry reloaded.');
        return;
      }

      if (action === 'active') {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        const active = settings.activeAgent || '(none)';
        if (jsonFlag) return { active };
        ui.print(`Active agent: ${active}`);
        return;
      }

      if (action === 'cancel') {
        const id = rest[0];
        const note = 'No active subagent runs to cancel.';
        if (jsonFlag) return { cancelled: null, target: id || 'all', note };
        ui.print(note);
        return { cancelled: null, target: id || 'all', note };
      }

      throw new Error('Usage: /agent <list|use <name>|info <name>|spawn <name> <task>|create <name>|reload|active|cancel [id|all]>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ TASK / STYLE / HUMANIZE / PROFILE / ROUTE                      │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'task',
    aliases: [],
    description: 'Set task profile: auto, coding, thinking, letter, cv, email, image-prompt, docs, chat, off.',
    keyHint: 'task profile selection',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action] = args;
      const valid = ['auto', 'coding', 'thinking', 'letter', 'cv', 'email', 'image-prompt', 'docs', 'chat', 'off'];
      if (!action || action === 'show') {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        const current = settings.taskProfile || 'auto';
        if (json) return { task: current, valid };
        ui.print(`Task profile: ${current}\nValid: ${valid.join(', ')}`);
        return;
      }
      if (!valid.includes(action)) throw new Error(`Task must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      settings.taskProfile = action;
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      await refreshUiSettings(ui);
      if (json) return { task: action };
      ui.print(`✓ Task profile set to ${action}.`);
      return;
    }
  },
  {
    name: 'style',
    aliases: [],
    description: 'Set voice profile: natural, concise, formal, casual, technical.',
    keyHint: 'voice profile selection',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action] = args;
      const valid = ['natural', 'concise', 'formal', 'casual', 'technical'];
      if (!action || action === 'show') {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        const current = settings.voiceProfile || 'natural';
        if (json) return { style: current, valid };
        ui.print(`Voice profile: ${current}\nValid: ${valid.join(', ')}`);
        return;
      }
      if (!valid.includes(action)) throw new Error(`Style must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      settings.voiceProfile = action;
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      await refreshUiSettings(ui);
      if (json) return { style: action };
      ui.print(`✓ Voice profile set to ${action}.`);
      return;
    }
  },
  {
    name: 'humanize',
    aliases: [],
    description: 'Humanize output: on|off|preview|level 1|2. Level 1 deterministic only; level 2 optional rewrite with diff and change guard.',
    keyHint: 'humanize output post-processing',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['on', 'off', 'preview', 'level', 'show'],
    handler: async ({ args, ui, json }) => {
      const [action, level] = args;
      const valid = ['on', 'off', 'preview', 'level', '1', '2', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Humanize must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on' || val === 'preview') {
        settings.humanize = val;
        settings.humanizeLevel = Number(settings.humanizeLevel) || 1;
      } else if (val === 'off') {
        settings.humanize = 'off';
      } else if (val === '1' || val === '2') {
        settings.humanize = 'on';
        settings.humanizeLevel = Number(val);
      } else if (val === 'level') {
        if (!['1', '2'].includes(String(level))) throw new Error('Usage: /humanize level 1|2');
        settings.humanize = 'on';
        settings.humanizeLevel = Number(level);
      }
      if (val !== 'show') {
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
      }
      const report = { humanize: settings.humanize || 'off', level: Number(settings.humanizeLevel) || 1 };
      if (json) return report;
      ui.print(`Humanize: ${report.humanize} · Level: ${report.level}`);
      return;
    }
  },
  {
    name: 'profile',
    aliases: [],
    description: 'Show or use task/style/profile combinations: profile [list|show|use <task> <style>|reset].',
    keyHint: 'combined task+style profile',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['list', 'show', 'use', 'reset'],
    handler: async ({ args, ui, json }) => {
      const [action, task, style] = args;
      if (action === 'list' || !action) {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        if (json) return { task: settings.taskProfile || 'auto', style: settings.voiceProfile || 'natural', humanize: settings.humanize || 'off' };
        ui.print(`Task: ${settings.taskProfile || 'auto'} · Style: ${settings.voiceProfile || 'natural'} · Humanize: ${settings.humanize || 'off'}`);
        return;
      }
      if (action === 'show') {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        if (json) return { task: settings.taskProfile || 'auto', style: settings.voiceProfile || 'natural', humanize: settings.humanize || 'off', level: settings.humanizeLevel || 1 };
        ui.print(`Task profile: ${settings.taskProfile || 'auto'}`);
        ui.print(`Voice profile: ${settings.voiceProfile || 'natural'}`);
        ui.print(`Humanize: ${settings.humanize || 'off'} (level ${settings.humanizeLevel || 1})`);
        return;
      }
      if (action === 'use') {
        if (!task || !style) throw new Error('Usage: /profile use <task> <style>');
        const validTasks = ['auto', 'coding', 'thinking', 'letter', 'cv', 'email', 'image-prompt', 'docs', 'chat', 'off'];
        const validStyles = ['natural', 'concise', 'formal', 'casual', 'technical'];
        if (!validTasks.includes(task)) throw new Error(`Task must be one of: ${validTasks.join(', ')}.`);
        if (!validStyles.includes(style)) throw new Error(`Style must be one of: ${validStyles.join(', ')}.`);
        const settings = await readJson(AI_SETTINGS_FILE, {});
        settings.taskProfile = task;
        settings.voiceProfile = style;
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
        if (json) return { task, style };
        ui.print(`✓ Profile set: task=${task}, style=${style}.`);
        return;
      }
      if (action === 'reset') {
        const settings = await readJson(AI_SETTINGS_FILE, {});
        settings.taskProfile = 'auto';
        settings.voiceProfile = 'natural';
        settings.humanize = 'off';
        settings.humanizeLevel = 1;
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
        if (json) return { reset: true };
        ui.print('✓ Profile reset to defaults.');
        return;
      }
      throw new Error('Usage: /profile [list|show|use <task> <style>|reset]');
    }
  },
  {
    name: 'route',
    aliases: [],
    description: 'Route auto mode: route auto [on|off|show].',
    keyHint: 'automatic task-based routing',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action] = args;
      const valid = ['on', 'off', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Route auto must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on') settings.routeAuto = true;
      else if (val === 'off') settings.routeAuto = false;
      if (val !== 'show') { await writeJsonSecure(AI_SETTINGS_FILE, settings); await refreshUiSettings(ui); }
      if (json) return { routeAuto: settings.routeAuto === true };
      ui.print(`Route auto: ${settings.routeAuto === true ? 'on' : 'off'}`);
      return;
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ ENHANCE                                                        │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'enhance',
    aliases: [],
    description: 'Prompt enhancer: enhance on|off|ask|always|preview|level 1|2|show. Default ask shows original vs enhanced preview.',
    keyHint: 'model-aware prompt enhancement',
    requiresTTY: false,
    destructive: false,
    surface: 'ai',
    requiresAI: true,
    status: 'stable',
    subcommands: ['on', 'off', 'ask', 'always', 'preview', 'level', 'show'],
    handler: async ({ args, ui, json }) => {
      const [action, level] = args;
      const valid = ['on', 'off', 'ask', 'always', 'preview', 'level', '1', '2', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Enhance must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on' || val === 'always') {
        if (level !== undefined && !['1', '2'].includes(String(level))) throw new Error('Enhance level must be 1 or 2.');
        settings.enhance = 'always';
        settings.enhanceLevel = Number(level) || Number(settings.enhanceLevel) || 1;
      } else if (val === 'ask' || val === 'preview') {
        settings.enhance = 'ask';
        settings.enhanceLevel = Number(level) || Number(settings.enhanceLevel) || 1;
      } else if (val === 'off') {
        settings.enhance = 'off';
      } else if (val === '1' || val === '2') {
        settings.enhance = 'on';
        settings.enhanceLevel = Number(val);
      } else if (val === 'level') {
        if (!['1', '2'].includes(String(level))) throw new Error('Usage: /enhance level 1|2');
        settings.enhance = 'on';
        settings.enhanceLevel = Number(level);
      }
      if (val !== 'show') {
        await writeJsonSecure(AI_SETTINGS_FILE, settings);
        await refreshUiSettings(ui);
      }
      const report = { enhance: settings.enhance || 'off', level: Number(settings.enhanceLevel) || 1 };
      if (json) return report;
      ui.print(`Enhance: ${report.enhance} · Level: ${report.level}`);
      return;
    }
  }

]);

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

export function findCommand(name) {
  const key = String(name ?? '').toLowerCase();
  for (const cmd of COMMANDS) {
    if (cmd.name === key) return cmd;
    if (cmd.aliases.includes(key)) return cmd;
  }
  return null;
}

export function getCommandNames() {
  return COMMANDS.map((c) => c.name);
}

export function parseFlags(args, valueFlags = []) {
  const flags = new Set(); const values = {};
  const valueSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) { values[a.slice(0, eq)] = a.slice(eq + 1); flags.add(a.slice(0, eq)); }
      else if (valueSet.has(a) && i + 1 < args.length && !args[i + 1].startsWith('-')) { values[a] = args[++i]; flags.add(a); }
      else { flags.add(a); values[a] = true; }
    } else if (a.startsWith('-') && a.length === 2) {
      flags.add(a); values[a] = true;
    }
  }
  return { flags, values, has: (n) => flags.has(n) };
}

function positionalArgs(args, valueFlags = []) {
  const valueSet = new Set(valueFlags);
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i] ?? '');
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      if (a.includes('=')) continue;
      if (valueSet.has(a)) i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length === 2) continue;
    out.push(a);
  }
  return out;
}

function ensureDir(dir) { return fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {}); }

async function writeSessionFile(session) {
  await ensureDir(AI_SESSIONS_DIR);
  const file = path.join(AI_SESSIONS_DIR, `${session.id}.json`);
  await writeJsonSecure(file, { ...session, updatedAt: new Date().toISOString() });
}

async function readSession(id) {
  const file = path.join(AI_SESSIONS_DIR, `${id}.json`);
  return readJson(file, null);
}

async function removeSession(id) {
  const file = path.join(AI_SESSIONS_DIR, `${id}.json`);
  const exists = await fs.access(file).then(() => true).catch(() => false);
  if (!exists) return false;
  await removeFile(file);
  return true;
}

async function listSessions() {
  await ensureDir(AI_SESSIONS_DIR);
  const files = await fs.readdir(AI_SESSIONS_DIR).catch(() => []);
  const sessions = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try { sessions.push(await readJson(path.join(AI_SESSIONS_DIR, f), null)); } catch {}
  }
  return sessions.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
}

async function writeLastSession(id) {
  await ensureDir(path.dirname(AI_LAST_SESSION_FILE));
  await writeJsonSecure(AI_LAST_SESSION_FILE, { lastSessionId: id, updatedAt: new Date().toISOString() });
}

async function readLastSession() {
  const data = await readJson(AI_LAST_SESSION_FILE, null);
  if (!data?.lastSessionId) return null;
  return readSession(data.lastSessionId).catch(() => null);
}

async function readHistory() {
  const data = await readJson(AI_HISTORY_FILE, { entries: [] });
  return Array.isArray(data.entries) ? data.entries : [];
}

function redactCommandForHistory(command) {
  let safe = redactSensitiveText(String(command ?? '')).text.trim();
  const maskValue = (value) => {
    const eq = value.indexOf('=');
    return eq > 0 ? `${value.slice(0, eq + 1)}[REDACTED]` : '[REDACTED]';
  };
  safe = safe.replace(/(--(?:env|api-key|apikey|key|token|secret|password|passphrase|header)\s+)([^\s]+)/gi, (_, flag, value) => `${flag}${maskValue(value)}`);
  safe = safe.replace(/(--(?:env|api-key|apikey|key|token|secret|password|passphrase|header)=)([^\s]+)/gi, (_, flag, value) => `${flag}${maskValue(value)}`);
  return safe;
}

async function appendHistory(command) {
  const safe = redactCommandForHistory(command);
  if (!safe) return;
  const data = await readJson(AI_HISTORY_FILE, { entries: [] });
  const entries = Array.isArray(data.entries) ? data.entries : [];
  entries.push({ command: safe.slice(0, 2000), timestamp: new Date().toISOString() });
  if (entries.length > 500) entries.shift();
  await writeJsonSecure(AI_HISTORY_FILE, { entries });
}

async function readDirSafe(dir) {
  try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); return (await fs.readdir(dir)).length; } catch { return 0; }
}

let jsonOut = false;
export function setJsonOut(flag) { jsonOut = flag; }

export { PROVIDERS, AI_ROLES, readLastSession, writeLastSession, listSessions, readSession, writeSessionFile, removeSession, appendHistory, validateProviderIdInput, isDestructiveShellCommand };
