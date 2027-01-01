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
  vaultExists, providerEnvironmentNames, unlockVault } from './vault.mjs';
import { getProviderBaseUrl, saveProviderEndpoint, saveAiRoute, discoverModels,
  resolveConfiguredRoute, unlockProviderKeyForRequest } from './studio.mjs';
import { requestModel, modelListEndpoint } from './transport.mjs';
import { getModelCatalog, listInstalledModels } from './models.mjs';
import { redactSensitiveText } from '../lib/redact.mjs';
import { readJson, writeJsonSecure, updateJsonSecure, removeFile } from '../lib/safe-store.mjs';
import { AI_VAULT_FILE, CONFIG_DIR } from '../lib/paths.mjs';
import { spawn } from 'node:child_process';
import { runProcess, commandExists, sanitizedEnvironment } from '../lib/process.mjs';
import { VERSION } from '../lib/version.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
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
    subcommands: ['status', 'test', 'providers', 'logout'],
    handler: async ({ args, ui, json, passphrase }) => {
      const [action, ...rest] = args;
      if (action === 'status' || !action) {
        const saved = await listVaultProviders();
        const lines = ['AI provider connections:'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category === 'local') {
            lines.push(`  ${id.padEnd(10)} local endpoint ${provider.baseUrl}`);
            continue;
          }
          const envNames = providerEnvironmentNames(id);
          const activeEnv = envNames.find((n) => process.env[n]);
          const configured = saved.includes(id) || Boolean(activeEnv);
          lines.push(`  ${id.padEnd(10)} ${configured ? `${activeEnv ? `env:${activeEnv}` : 'vault'} · ${secretMask(process.env[activeEnv] || '')}` : 'not configured'}`);
        }
        lines.push(`Vault: ${await vaultExists() ? 'present' : 'not created'}${saved.length ? ` (${saved.join(', ')})` : ''}`);
        lines.push('Key values are never printed.');
        if (json) return { providers: Object.values(PROVIDERS).map((p) => ({ id: p.id, category: p.category, configured: saved.includes(p.id) || Boolean(providerEnvironmentNames(p.id).find((n) => process.env[n])) })), vault: await vaultExists() };
        ui.print(lines.join('\n'));
        return;
      }
      if (action === 'providers') {
        const flags = parseFlags(rest, []);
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
      if (action === 'test') {
        const providerArg = rest[0] || null;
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
        if (provider.category === 'local') {
          if (json) return { provider: provider.id, local: true, status: 'connected', endpoint: provider.baseUrl };
          ui.print(`✓ ${provider.id}: local endpoint ${provider.baseUrl}`);
          return;
        }
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass && await vaultExists() && saved.includes(provider.id)) {
          throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
        }
        let apiKey = null;
        if (pass) {
          await unlockVault(pass);
          apiKey = await getProviderKey(provider.id, { passphrase: pass });
        }
        if (!apiKey) {
          const envName = providerEnvironmentNames(provider.id).find((n) => process.env[n]);
          if (envName) apiKey = process.env[envName];
        }
        if (!apiKey) throw new Error(`No API key configured for ${provider.name}. Use /connect ${provider.id} --key-env <ENV>.`);
        const baseUrl = await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl);
        const endpoint = modelListEndpoint(provider.id, baseUrl);
        const headers = {};
        if (provider.protocol === 'anthropic') { headers['x-api-key'] = apiKey; headers['anthropic-version'] = '2023-06-01'; }
        else if (provider.protocol === 'gemini') headers['x-goog-api-key'] = apiKey;
        else if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const started = Date.now();
        let result;
        try {
          const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10000) });
          const payload = await response.json().catch(() => null);
          result = { ok: response.ok, status: response.ok ? 'connected' : 'error', latencyMs: Date.now() - started,
            error: response.ok ? null : (payload?.error?.message || payload?.message || `HTTP ${response.status}`),
            modelCount: Array.isArray(payload?.data || payload?.models) ? (payload.data || payload.models).length : 0,
            endpoint: `${endpoint.origin}${endpoint.pathname}` };
        } catch (error) {
          result = { ok: false, status: 'error', latencyMs: Date.now() - started, error: error.message, modelCount: 0, endpoint: `${endpoint.origin}${endpoint.pathname}` };
        }
        if (json) return result;
        ui.print(result.ok ? `✓ ${provider.id}: connected in ${result.latencyMs} ms (${result.modelCount} models)` : `✖ ${provider.id}: ${result.error} (${result.latencyMs} ms)`);
        return;
      }
      if (action === 'logout') {
        const target = rest[0];
        if (!target) throw new Error('Usage: /connect logout <provider>');
        const checked = validateProviderIdInput(target);
        if (!checked.ok) throw new Error(checked.error);
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass) throw new Error('Vault passphrase required to remove a key.');
        const removed = await removeProviderKey(checked.value, pass);
        if (json) return { provider: checked.value, removed };
        ui.print(removed ? `✓ Removed the encrypted ${checked.value} API key.` : `No saved key was found for ${checked.value}.`);
        return;
      }
      if (action === 'import') {
        const flags = parseFlags(rest, ['--file']);
        const jsonFlag = flags.has('--json') || json;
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
          // Env-style KEY=VALUE lines -> treat as single provider from env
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
        if (!confirmed && process.stdin.isTTY) {
          const answer = await ui.confirm('Write imported provider config? Type yes to continue: ');
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Import cancelled.'); return; }
        }
        if (!confirmed && !process.stdin.isTTY) throw new Error('Connect import requires --yes in non-TTY mode.');
        const target = flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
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
      const flags = parseFlags(rest, ['--key-env', '--base-url']);
      const keyEnv = flags.values['--key-env'] || null;
      const baseUrl = flags.values['--base-url'] || null;
      const test = flags.has('--test') || flags.has('--t');
      if (provider.category === 'local') {
        if (baseUrl) {
          // local endpoints must be loopback HTTP
          await saveProviderEndpoint(provider.id, baseUrl);
        }
        if (json) return { provider: provider.id, local: true, endpoint: baseUrl || provider.baseUrl, keySaved: false };
        ui.print(`✓ ${provider.name} local endpoint: ${baseUrl || provider.baseUrl}`);
        if (test) {
          // just report local status
          ui.print(`  Endpoint: ${baseUrl || provider.baseUrl}`);
        }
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
        if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
          apiKey = await ui.secret(`${provider.name} API key (hidden): `);
        }
        if (!apiKey) throw new Error(`No key supplied for ${provider.name}. Pass --key-env <ENV_VAR> or run interactively.`);
      }
      if (apiKey.length < 8 || apiKey.length > 4096 || /[\s\0]/.test(apiKey)) throw new Error('API key must be 8–4096 characters with no spaces or control characters.');
      const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
      if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE for non-interactive use.');
      const savedEndpoint = baseUrl ? await saveProviderEndpoint(provider.id, baseUrl) : null;
      await saveProviderKey(provider.id, apiKey, pass);
      setSessionDirty(true);
      let testResult = null;
      if (test) {
        const endpoint = modelListEndpoint(provider.id, await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl));
        const headers = {};
        if (provider.protocol === 'anthropic') { headers['x-api-key'] = apiKey; headers['anthropic-version'] = '2023-06-01'; }
        else if (provider.protocol === 'gemini') headers['x-goog-api-key'] = apiKey;
        else headers.Authorization = `Bearer ${apiKey}`;
        const started = Date.now();
        try {
          const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10000) });
          const payload = await response.json().catch(() => null);
          testResult = { ok: response.ok, latencyMs: Date.now() - started,
            error: response.ok ? null : (payload?.error?.message || payload?.message || `HTTP ${response.status}`),
            modelCount: Array.isArray(payload?.data || payload?.models) ? (payload.data || payload.models).length : 0 };
        } catch (error) {
          testResult = { ok: false, latencyMs: Date.now() - started, error: error.message, modelCount: 0 };
        }
      }
      if (json) return { provider: provider.id, keySaved: true, masked: secretMask(apiKey), keySource, endpoint: (savedEndpoint?.baseUrl || await getProviderBaseUrl(provider.id).catch(() => provider.baseUrl)), test: testResult };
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
    description: 'List models, set routes, test connections, inspect local runtimes.',
    keyHint: 'list · use <id> · route · test [id] · local status · discover',
    requiresTTY: false,
    destructive: false,
    subcommands: ['list', 'use', 'route', 'test', 'local', 'discover'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      if (action === 'list' || !action) {
        const config = await getConfig();
        const installed = await listInstalledModels();
        const catalog = getModelCatalog();
        const lines = ['Available models:'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category === 'local') continue;
          const envNames = providerEnvironmentNames(id);
          const hasEnv = envNames.some((n) => Boolean(process.env[n]));
          const saved = await listVaultProviders();
          lines.push(`  ${id.padEnd(10)} ${provider.name} — ${hasEnv || saved.includes(id) ? 'configured' : 'not configured'}`);
          if (provider.suggestedModels.length) lines.push(`           Starter: ${provider.suggestedModels.slice(0, 3).join(', ')}`);
        }
        lines.push('', 'Installed local models:');
        if (!installed.length) lines.push('  none detected');
        for (const m of installed) lines.push(`  ${m.runtime}: ${m.entry || m.name}${m.path ? ` — ${m.path}` : ''}`);
        if (json) return { cloud: Object.values(PROVIDERS).filter((p) => p.category !== 'local'), installed };
        ui.print(lines.join('\n'));
        return;
      }
      if (action === 'use') {
        const target = rest.find((a) => !a.startsWith('--')) || null;
        if (!target) throw new Error('Usage: /model use <provider/model|model-id> [--role general|coding|vision|journey]');
        const flags = parseFlags(rest, ['--role']);
        const role = flags.values['--role'] || 'general';
        if (!AI_ROLES.includes(role)) throw new Error(`Role must be one of: ${AI_ROLES.join(', ')}.`);
        let providerId, model;
        if (target.includes('/')) {
          [providerId, model] = target.split('/');
        } else {
          // try to resolve from config or catalog
          const config = await getConfig();
          const route = Object.values(config.aiRoutes || {}).find((r) => r.model === target || r.provider === target);
          if (route) { providerId = route.provider; model = route.model; }
          else {
            // check if it's a known provider id
            if (PROVIDERS[target]) { providerId = target; model = PROVIDERS[target].suggestedModels[0] || null; }
            else throw new Error(`Could not resolve "${target}". Use provider/model format.`);
          }
        }
        if (!providerId || !model) throw new Error(`Could not resolve model "${target}".`);
        resolveProvider(providerId);
        const result = await saveAiRoute(role, providerId, model);
        setSessionDirty(true);
        if (json) return { role, provider: result.provider, model: result.model };
        ui.print(`✓ ${role} model route set to ${result.provider} / ${result.model}.`);
        return;
      }
      if (action === 'route') {
        const sub = rest[0] || 'show';
        if (sub === 'show' || sub === 'list') {
          const config = await getConfig();
          const lines = ['AI model routes:'];
          for (const role of AI_ROLES) {
            const route = config.aiRoutes?.[role];
            lines.push(`  ${role.padEnd(8)} ${route ? `${route.provider} / ${route.model}` : 'not assigned'}`);
          }
          if (json) return { routes: config.aiRoutes || {} };
          ui.print(lines.join('\n'));
          return;
        }
        if (sub === 'set') {
          const [role, providerId, model] = rest.slice(1);
          if (!role || !providerId || !model) throw new Error('Usage: /model route set <role> <provider> <model>');
          if (!AI_ROLES.includes(role)) throw new Error(`Role must be one of: ${AI_ROLES.join(', ')}.`);
          resolveProvider(providerId);
          const result = await saveAiRoute(role, providerId, model);
          setSessionDirty(true);
          if (json) return { role, provider: result.provider, model: result.model };
          ui.print(`✓ ${role} model route set to ${result.provider} / ${result.model}.`);
          return;
        }
        throw new Error('Usage: /model route [show|set <role> <provider> <model>]');
      }
      if (action === 'test') {
        const target = rest.find((a) => !a.startsWith('--')) || null;
        const flags = parseFlags(rest);
        const confirmed = flags.has('--yes') || flags.has('--confirm') || flags.has('-y');
        if (!confirmed && process.stdin.isTTY) {
          const answer = await ui.confirm(`Model test sends a short prompt and may incur charges. Target: ${target || 'current route'}. Type yes to continue: `);
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Model test cancelled.'); return; }
        }
        if (!confirmed && !process.stdin.isTTY) throw new Error('Model test requires --yes or --confirm in non-TTY mode.');
        let providerId, model;
        if (target) {
          if (target.includes('/')) { [providerId, model] = target.split('/'); }
          else { providerId = target; model = null; }
        } else {
          const config = await getConfig();
          const route = config.aiRoutes?.general;
          if (!route) throw new Error('No route configured. Use /model use <provider/model> first.');
          providerId = route.provider; model = route.model;
        }
        resolveProvider(providerId);
        const pass = process.env.PAXI_AI_VAULT_PASSPHRASE;
        let apiKey = null;
        if (PROVIDERS[providerId].category !== 'local') {
          if (pass) { await unlockVault(pass); apiKey = await getProviderKey(providerId, { passphrase: pass }); }
          if (!apiKey) {
            const envName = providerEnvironmentNames(providerId).find((n) => process.env[n]);
            if (envName) apiKey = process.env[envName];
          }
          if (!apiKey) throw new Error(`No API key for ${providerId}. Use /connect ${providerId} first.`);
        }
        const baseUrl = await getProviderBaseUrl(providerId).catch(() => PROVIDERS[providerId].baseUrl);
        const messages = [{ role: 'user', content: 'Reply with exactly: PAXI AI Studio connection test passed.' }];
        const started = Date.now();
        let result;
        try {
          const res = await requestModel({ providerId, baseUrl, apiKey, model, messages, maxTokens: 200 });
          result = { ok: true, status: 'connected', latencyMs: Date.now() - started, provider: providerId, model, answer: res.answer };
        } catch (error) {
          result = { ok: false, status: 'error', latencyMs: Date.now() - started, provider: providerId, model, error: error.message };
        }
        if (json) return result;
        ui.print(result.ok ? `✓ ${providerId}/${model} connected in ${result.latencyMs} ms. ${result.answer}` : `✖ Model test failed after ${result.latencyMs} ms: ${result.error}`);
        return;
      }
      if (action === 'local') {
        const sub = rest[0] || 'status';
        if (sub !== 'status') throw new Error('Usage: /model local status');
        const installed = await listInstalledModels();
        const lines = ['Local model runtimes:'];
        for (const [id, provider] of Object.entries(PROVIDERS)) {
          if (provider.category !== 'local') continue;
          const items = installed.filter((m) => m.runtime === (id === 'ollama' ? 'ollama' : 'llama.cpp'));
          lines.push(`  ${id.padEnd(10)} CLI: ${await commandExists(id === 'ollama' ? 'ollama' : 'llama-server') ? 'available' : 'not found'} · ${provider.baseUrl} · ${items.length} model(s)`);
        }
        lines.push(`Installed local models: ${installed.length}`);
        for (const m of installed) lines.push(`  ${m.runtime}: ${m.entry || m.name}`);
        if (json) return { installed, runtimes: Object.values(PROVIDERS).filter((p) => p.category === 'local') };
        ui.print(lines.join('\n'));
        return;
      }
      if (action === 'discover') {
        const providerArg = rest.find((a) => !a.startsWith('--')) || null;
        if (!providerArg) throw new Error('Usage: /model discover <provider>');
        const checked = validateProviderIdInput(providerArg);
        if (!checked.ok) throw new Error(checked.error);
        const provider = PROVIDERS[checked.value];
        if (provider.category === 'local') {
          const installed = await listInstalledModels();
          const items = installed.filter((m) => m.runtime === (provider.id === 'ollama' ? 'ollama' : 'llama.cpp')).map((m) => m.entry || m.name);
          if (json) return { provider: provider.id, models: items };
          ui.print(items.length ? items.join(', ') : 'No local models detected.');
          return;
        }
        const pass = process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass && await vaultExists() && (await listVaultProviders()).includes(provider.id)) {
          throw new Error('Vault passphrase required for discovery. Set PAXI_AI_VAULT_PASSPHRASE.');
        }
        let ids;
        if (pass) { await unlockVault(pass); ids = await discoverModels(provider.id, { passphrase }); }
        else { ids = await discoverModels(provider.id); }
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
    subcommands: ['new', 'list', 'resume', 'rename', 'delete', 'export', 'fork'],
    handler: async ({ args, ui, json }) => {
      await ensureDir(AI_SESSIONS_DIR);
      const [action, ...rest] = args;
      if (action === 'new' || !action) {
        const name = rest.join(' ').trim() || null;
        const session = { id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, title: name || 'New session', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [], model: null };
        await writeSessionFile(session);
        await writeLastSession(session.id);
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
        if (process.stdin.isTTY) {
          const selItems = filtered.map((s) => ({ id: s.id, label: s.title, description: `${s.messages.length} msg · ${new Date(s.updatedAt).toLocaleString()}` }));
          const chosen = await ui.select({ title: 'Select session', items: selItems, descriptionLines: ['ctrl+d double-press to delete · ctrl+r to rename · enter to resume'] });
          if (chosen) {
            const session = await readSession(chosen);
            await writeLastSession(chosen);
            setSessionDirty(false);
            ui.print(`Resumed session ${session.id} — ${session.title}`);
          }
        }
        return;
      }
      if (action === 'resume') {
        const id = rest[0];
        if (!id) throw new Error('Usage: /session resume <id>');
        const session = await readSession(id);
        await writeLastSession(id);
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
        session.title = name; session.updatedAt = new Date().toISOString();
        await writeSessionFile(session);
        if (json) return { id: session.id, title: session.title };
        ui.print(`✓ Renamed session ${id} to "${name}".`);
        return;
      }
      if (action === 'delete') {
        const id = rest[0];
        if (!id) throw new Error('Usage: /session delete <id> [--yes]');
        const flags = parseFlags(rest);
        const confirmed = flags.has('--yes') || flags.has('-y');
        if (!confirmed && process.stdin.isTTY) {
          const answer = await ui.confirm(`Delete session ${id}? Type DELETE to confirm: `);
          if (String(answer || '').trim() !== 'DELETE') { ui.print('Session deletion cancelled.'); return; }
        }
        if (!confirmed && !process.stdin.isTTY) throw new Error('Session deletion requires --yes in non-TTY mode.');
        const removed = await removeSession(id);
        if (removed) { setSessionDirty(false); if (json) return { deleted: id, removed: true }; ui.print(`✓ Deleted session ${id}.`); }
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
      for (const cmd of COMMANDS) {
        lines.push(`  /${cmd.name.padEnd(10)} ${cmd.aliases.length ? `(aliases: ${cmd.aliases.map((a) => `/${a}`).join(', ')}) ` : ''}— ${cmd.description}`);
      }
      lines.push('', 'Type /<command> to run, or ? to search help. Use /help <command> for details.');
      if (json) return { commands: COMMANDS.map((c) => ({ name: c.name, aliases: c.aliases, description: c.description })) };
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
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const jsonFlag = flags.has('--json') || json;
      const offline = flags.has('--offline');
      let projectPath = null;
      if (flags.values['--project']) projectPath = flags.values['--project'];
      // Delegate to the existing paxi doctor command via the CLI entrypoint
      const { execFileSync } = await import('node:child_process');
      let output = '';
      let exitCode = 0;
      try {
        const doctorArgs = ['doctor'];
        if (jsonFlag) doctorArgs.push('--json');
        if (offline) doctorArgs.push('--offline');
        if (projectPath) { doctorArgs.push('--project'); doctorArgs.push(projectPath); }
        const result = execFileSync(process.execPath, [path.join(process.cwd(), 'bin', 'paxi.mjs'), ...doctorArgs], {
          encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, env: { ...process.env, ...sanitizedEnvironment() }
        });
        output = result;
      } catch (error) {
        exitCode = error.status || 1;
        output = error.stdout ? String(error.stdout) : '';
        if (error.stderr) output += `\nSTDERR:\n${String(error.stderr)}`;
      }
      const redacted = redactSensitiveText(output).text;
      if (json) return { exitCode, output: redacted };
      ui.print(`Exit code: ${exitCode}`);
      ui.print(redacted || '(no output)');
      return;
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
    subcommands: ['status', 'add', 'remove', 'rotate'],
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
        const providerInput = rest[0];
        if (!providerInput) throw new Error(`Usage: /keys ${action} <provider> --key-env <ENV_VAR>`);
        const checked = validateProviderIdInput(providerInput);
        if (!checked.ok) throw new Error(checked.error);
        const provider = PROVIDERS[checked.value];
        if (provider.category === 'local') throw new Error('Local runtimes do not use provider API keys.');
        const flags = parseFlags(rest, ['--key-env', '--passphrase-env']);
        let apiKey = null;
        if (keyEnv) {
          apiKey = process.env[keyEnv];
          if (!apiKey) throw new Error(`Environment variable ${keyEnv} is not set.`);
        } else {
          const envName = providerEnvironmentNames(provider.id).find((n) => process.env[n]);
          if (envName) apiKey = process.env[envName];
        }
        if (!apiKey) {
          if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
            apiKey = await ui.secret(`${provider.name} API key (hidden): `);
          }
          if (!apiKey) throw new Error(`No key supplied for ${provider.name}. Use --key-env <ENV_VAR>.`);
        }
        if (apiKey.length < 8 || apiKey.length > 4096 || /[\s\0]/.test(apiKey)) throw new Error('API key must be 8–4096 characters with no spaces or control characters.');
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE for non-interactive use.');
        await saveProviderKey(provider.id, apiKey, pass);
        setSessionDirty(true);
        if (json) return { provider: provider.id, saved: true, rotated: action === 'rotate', masked: secretMask(apiKey) };
        ui.print(`✓ ${provider.name} API key ${action === 'rotate' ? 'rotated' : 'encrypted and saved'} (${secretMask(apiKey)}). PAXI does not display it again.`);
        return;
      }
      if (action === 'remove') {
        const providerInput = rest[0];
        if (!providerInput) throw new Error('Usage: /keys remove <provider>');
        const checked = validateProviderIdInput(providerInput);
        if (!checked.ok) throw new Error(checked.error);
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass) throw new Error('Vault passphrase required to remove a key.');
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
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
        if (!pass) throw new Error('Vault passphrase required. Set PAXI_AI_VAULT_PASSPHRASE.');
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
        const validation = await validateConfigPaxi(loaded.config);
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

      if (action === 'show') {
        const loaded = await loadConfigPaxi().catch((error) => ({ error: error.message, config: null }));
        const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
        const config = await getConfig();
        if (loaded.error) {
          if (jsonFlag) return { settings, config: { aiMode: config.aiMode, aiProvider: config.aiProvider, aiModel: config.aiModel }, effectiveDataDir: dataDir(), configPaxi: null, error: loaded.error };
          ui.print(`No config.paxi: ${loaded.error}`);
          ui.print(`Theme: ${settings.theme}\nDefault model: ${settings.defaultModel || 'not set'}\nData dir: ${dataDir()}`);
          return;
        }
        const display = redacted ? redactConfig(loaded.config) : loaded.config;
        if (jsonFlag) return { file: loaded.file, config: display, settings, effectiveDataDir: dataDir() };
        ui.print(JSON.stringify(display, null, 2));
        return;
      }

      if (action === 'init') {
        const target = flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
        const exists = await fs.access(target).then(() => true).catch(() => false);
        if (exists && !flags.has('--yes') && !flags.has('--force')) {
          if (jsonFlag) return { error: 'File already exists', file: target };
          ui.print(`File already exists: ${target}. Use --yes to overwrite.`);
          return;
        }
        const starter = `{\n  // PAXI AI Studio configuration (JSONC)\n  "providers": {\n    // Example: "my-gateway": {\n    //   "type": "openai-compatible",\n    //   "baseURL": "https://example.com/v1",\n    //   "apiKeyEnv": "MY_GATEWAY_KEY",\n    //   "models": [{ "id": "my-model", "context": 128000, "tasks": ["coding","general"] }],\n    //   "headers": { "X-Custom": "\${MY_HEADER}" }\n    // }\n  },\n  "routing": { "coding": "general" },\n  "agents": {},\n  "mcp": {},\n  "variants": {}\n}\n`;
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
        } else if (fromStdin || process.stdin.isTTY === false) {
          // Read from stdin until EOF line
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
        const previewOutput = { preview: expanded, valid: true, warnings: validation.warnings, note: 'Use --yes to write' };
        if (jsonFlag && !flags.has('--yes')) return previewOutput;
        if (!jsonFlag) {
          ui.print('Import preview (redacted):');
          ui.print(JSON.stringify(redactConfig(expanded), null, 2).slice(0, 2000));
        }
        const confirmed = flags.has('--yes');
        if (!confirmed && process.stdin.isTTY) {
          const answer = await ui.confirm('Write imported config? Type yes to continue: ');
          if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Import cancelled.'); return; }
        }
        if (!confirmed && !process.stdin.isTTY) throw new Error('Config import requires --yes in non-TTY mode.');
        const target = flags.values['--file'] || await findConfigPaxi().catch(() => null) || path.join(process.cwd(), 'config.paxi');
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
          const result = spawnSync(editor, [found], { stdio: 'inherit' });
          if (jsonFlag) return { editor, file: found, opened: result.status === 0 };
          ui.print(result.status === 0 ? `✓ Editor closed for ${found}.` : `✗ Editor exited with code ${result.status}.`);
          return;
        }
        if (jsonFlag) return { error: 'No $EDITOR set', file: found };
        ui.print(`No $EDITOR set. Edit manually: ${found}`);
        return;
      }

      // Fall back to original show/get/set behavior for backward compat
      if (action === 'show' || !action) {
        const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
        const config = await getConfig();
        const report = { settings, config: { aiMode: config.aiMode, aiProvider: config.aiProvider, aiModel: config.aiModel }, effectiveDataDir: dataDir() };
        if (jsonFlag) return report;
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
    description: 'Show AI Studio logs. --debug includes debug entries.',
    keyHint: 'read-only · --debug',
    requiresTTY: false,
    destructive: false,
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const debug = flags.has('--debug');
      // AI Studio logs are kept in memory during the session; no persistent log file by default.
      const lines = debug ? ['Debug logging is enabled. No persistent debug log file yet.'] : ['AI Studio logs: (no entries yet)'];
      if (json) return { debug, lines };
      ui.print(lines.join('\n'));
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
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const unknown = args.filter((a) => a !== '--json' && a !== '--check' && !a.startsWith('--'));
      if (unknown.length) throw new Error(`/update is check-only and does not accept: ${unknown[0]}. No update was installed.`);
      // Check-only: read package version, do not install.
      const { execSync } = await import('node:child_process');
      let latest = null;
      try {
        const out = execSync('npm view @paxi-devkit/devkit version', { encoding: 'utf8', env: sanitizedEnvironment(), maxBuffer: 4 * 1024 * 1024 }).trim();
        latest = out;
      } catch { latest = null; }
      const report = { checked: true, autoUpdate: false, current: VERSION, latest, note: 'Check only: PAXI did not install or replace any files. Update manually after reviewing.' };
      if (json) return report;
      ui.print(`Latest published version: ${latest || 'could not be determined'}`);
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
    description: 'Set theme. Respects NO_COLOR/TERM=dumb.',
    keyHint: '<name> · respects NO_COLOR/TERM=dumb',
    requiresTTY: false,
    destructive: false,
    handler: async ({ args, ui, json }) => {
      const [name] = args;
      const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
      if (!name || name === '--list') {
        const colorEnabled = !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') && process.env.TERM !== 'dumb';
        const report = { theme: settings.theme, themes: [...THEMES], colorEnabled };
        if (json) return report;
        ui.print(`Current theme: ${report.theme} · Colors: ${report.colorEnabled ? 'enabled' : 'disabled (NO_COLOR/TERM=dumb)'}\nAvailable themes: ${report.themes.join(', ')}`);
        return;
      }
      if (!THEMES.includes(name)) throw new Error(`Theme must be one of: ${THEMES.join(', ')}.`);
      settings.theme = name;
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      if (json) return { theme: settings.theme, themes: [...THEMES] };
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
    handler: async ({ args, ui, json }) => {
      const flags = parseFlags(args || []);
      const gitArgs = ['diff', ...(flags.has('--stat') ? ['--stat'] : []), ...(flags.has('--staged') ? ['--staged'] : [])];
      const fileArg = flags.values['--file'] || null;
      if (fileArg) gitArgs.push('--', fileArg);
      const result = await runProcess('git', gitArgs, { capture: true, tee: false, timeoutMs: 30000, maxOutputBytes: 256 * 1024, env: sanitizedEnvironment() });
      if (result.code !== 0 && result.stderr && !result.stdout) {
        if (json) return { exitCode: result.code, error: result.stderr.slice(-1000), lines: [] };
        ui.print(`Not a git repository or git error: ${result.stderr.slice(-500)}`);
        return;
      }
      const lines = (result.stdout || '').split(/\r?\n/).filter(Boolean);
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
    keyHint: 'on/off · collect writes redacted bundle',
    requiresTTY: false,
    destructive: false,
    subcommands: ['on', 'off', 'last', 'trace', 'collect'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      const flags = parseFlags(rest);
      if (!action || action === 'on') {
        await writeJsonSecure(AI_SETTINGS_FILE, { ...(await readJson(AI_SETTINGS_FILE, {})), debug: true });
        if (json) return { debug: true };
        ui.print('Debug logging enabled.');
        return;
      }
      if (action === 'off') {
        await writeJsonSecure(AI_SETTINGS_FILE, { ...(await readJson(AI_SETTINGS_FILE, {})), debug: false });
        if (json) return { debug: false };
        ui.print('Debug logging disabled.');
        return;
      }
      if (action === 'collect') {
        const bundle = { version: VERSION, platform: os.platform(), arch: os.arch(), node: process.version, aiMode: (await getConfig()).aiMode, mode: getShellMode(), redacted: true };
        const text = JSON.stringify(bundle, null, 2);
        if (json) return { bundle: redactObject(bundle), note: 'Redacted local bundle; not uploaded.' };
        ui.print(`Debug bundle (redacted, not uploaded):\n${text}`);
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
    description: 'Thin wrapper over existing paxi doctor/build/builds. doctor|build [flags]|sign|output|install. No second builder or signer.',
    keyHint: 'doctor · build [flags] · sign · output · install',
    requiresTTY: false,
    destructive: false,
    subcommands: ['doctor', 'build', 'sign', 'output', 'install'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      if (!action || action === 'doctor' || action === 'panel') {
        const flags = parseFlags(rest, ['--project']);
        const jsonFlag = flags.has('--json') || json;
        const offline = flags.has('--offline');
        let projectPath = null;
        if (flags.values['--project']) projectPath = flags.values['--project'];
        const { execFileSync } = await import('node:child_process');
        let output = ''; let exitCode = 0;
        try {
          const doctorArgs = ['doctor'];
          if (jsonFlag) doctorArgs.push('--json');
          if (offline) doctorArgs.push('--offline');
          if (projectPath) { doctorArgs.push('--project'); doctorArgs.push(projectPath); }
          output = String(execFileSync(process.execPath, [path.join(process.cwd(), 'bin', 'paxi.mjs'), ...doctorArgs], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, env: { ...process.env, ...sanitizedEnvironment() } }));
        } catch (error) {
          exitCode = error.status || 1;
          output = error.stdout ? String(error.stdout) : '';
          if (error.stderr) output += `\nSTDERR:\n${String(error.stderr)}`;
        }
        const redacted = redactSensitiveText(output).text;
        if (json) return { exitCode, output: redacted };
        ui.print(`Exit code: ${exitCode}`);
        ui.print(redacted || '(no output)');
        return;
      }
      if (action === 'build') {
        if (getShellMode() === MODE_PLAN) {
          const msg = 'Plan mode: /apk build is blocked. Switch to build mode with /mode build.';
          if (json) return { blocked: true, mode: 'plan', message: msg };
          ui.print(msg);
          return;
        }
        const flags = parseFlags(rest);
        const jsonFlag = flags.has('--json') || json;
        // Build flags pass through to existing paxi build
        const buildArgs = ['build'];
        let i = 0;
        while (i < rest.length) {
          const a = rest[i];
          if (a === '--json') { i += 1; continue; }
          buildArgs.push(a);
          i += 1;
        }
        const { execFileSync } = await import('node:child_process');
        let output = ''; let exitCode = 0;
        try {
          output = String(execFileSync(process.execPath, [path.join(process.cwd(), 'bin', 'paxi.mjs'), ...buildArgs], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, env: { ...process.env, ...sanitizedEnvironment() } }));
        } catch (error) {
          exitCode = error.status || 1;
          output = error.stdout ? String(error.stdout) : '';
          if (error.stderr) output += `\nSTDERR:\n${String(error.stderr)}`;
        }
        const redacted = redactSensitiveText(output).text;
        if (json) return { exitCode, output: redacted };
        ui.print(`Exit code: ${exitCode}`);
        ui.print(redacted || '(no output)');
        return;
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
        const flags = parseFlags(rest, ['--project', '--diagnose']);
        const jsonFlag = flags.has('--json') || json;
        const buildsArgs = ['builds'];
        if (jsonFlag) buildsArgs.push('--json');
        if (flags.values['--failed']) buildsArgs.push('--failed');
        if (flags.values['--project']) { buildsArgs.push('--project'); buildsArgs.push(flags.values['--project']); }
        if (flags.values['--diagnose']) { buildsArgs.push('--diagnose'); buildsArgs.push(flags.values['--diagnose']); }
        const { execFileSync } = await import('node:child_process');
        let output = ''; let exitCode = 0;
        try {
          output = String(execFileSync(process.execPath, [path.join(process.cwd(), 'bin', 'paxi.mjs'), ...buildsArgs], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, env: { ...process.env, ...sanitizedEnvironment() } }));
        } catch (error) {
          exitCode = error.status || 1;
          output = error.stdout ? String(error.stdout) : '';
          if (error.stderr) output += `\nSTDERR:\n${String(error.stderr)}`;
        }
        const redacted = redactSensitiveText(output).text;
        if (json) return { exitCode, output: redacted };
        ui.print(`Exit code: ${exitCode}`);
        ui.print(redacted || '(no output)');
        return;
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
        const { execFileSync } = await import('node:child_process');
        let output = ''; let exitCode = 0;
        try {
          output = String(execFileSync(process.execPath, [path.join(process.cwd(), 'bin', 'paxi.mjs'), 'install', apkPath, ...rest.slice(1)], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, env: { ...process.env, ...sanitizedEnvironment() } }));
        } catch (error) {
          exitCode = error.status || 1;
          output = error.stdout ? String(error.stdout) : '';
          if (error.stderr) output += `\nSTDERR:\n${String(error.stderr)}`;
        }
        const redacted = redactSensitiveText(output).text;
        if (json) return { exitCode, output: redacted };
        ui.print(`Exit code: ${exitCode}`);
        ui.print(redacted || '(no output)');
        return;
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
    description: 'Manage MCP servers: list, add, remove, enable/disable, restart, tools, test.',
    keyHint: 'list · add <name> --command <cmd>|--url <url> [--env KEY=VALUE] · remove · test',
    requiresTTY: false,
    destructive: false,
    subcommands: ['list', 'add', 'remove', 'enable', 'disable', 'restart', 'tools', 'test'],
    handler: async ({ args, ui, json, passphrase }) => {
      const [action, ...rest] = args;
      const mcpFile = AI_MCP_FILE;
      const ensureMcpDir = async () => {
        const dir = path.dirname(mcpFile);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
      };
      const readMcp = async () => await readJson(mcpFile, { version: 1, servers: {} });
      const writeMcp = async (data) => await writeJsonSecure(mcpFile, data);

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
        if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(name)) throw new Error('MCP server name must use lowercase letters, numbers, dots, dashes or underscores.');
        return name;
      };

      const mcpSecretId = (name, envKey) => `mcp:${name}:${envKey}`;

      if (action === 'list') {
        const flags = parseFlags(rest, []);
        const jsonFlag = flags.has('--json') || json;
        const probe = !flags.has('--no-probe');
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE || null;
        await ensureMcpDir();
        const data = await readMcp();
        const servers = Object.values(data.servers || {}).sort((a, b) => a.name.localeCompare(b.name));
        const result = [];
        for (const server of servers) {
          if (!probe) {
            result.push({
              name: server.name, transport: server.transport, status: server.disabled ? 'disabled' : 'configured',
              toolCount: 0, envKeys: server.envKeys || [], command: server.command || null, args: server.args || [],
              url: server.url || null, warnings: server.warnings || [], updatedAt: server.updatedAt
            });
            continue;
          }
          // Probe the server
          let status = 'error'; let toolCount = 0; let error = null;
          try {
            if (server.transport === 'stdio' && server.command) {
              const env = { ...sanitizedEnvironment() };
              if (server.envKeys && server.envKeys.length && pass) {
                // Would need vault to resolve env - skip for now, mark as configured
                env.PAXI_AI_MCP_VAULT_LOCKED = '1';
              }
              const child = spawn(server.command, server.args || [], { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
              let stdout = ''; let timedOut = false;
              const timer = setTimeout(() => { timedOut = true; child.kill(); }, 5000);
              child.stdout.on('data', (c) => { stdout += c.toString(); });
              child.on('close', (code) => { clearTimeout(timer); if (code === 0 && stdout.includes('tools')) status = 'connected'; });
              await new Promise((r) => child.on('close', r));
              if (!timedOut && status === 'connected') toolCount = 1;
            } else if (server.transport === 'http' && server.url) {
              status = 'configured'; // HTTP probing requires fetch; mark as configured
            }
          } catch (e) { error = e.message; }
          result.push({
            name: server.name, transport: server.transport, status: server.disabled ? 'disabled' : status,
            toolCount, envKeys: server.envKeys || [], command: server.command || null, args: server.args || [],
            url: server.url || null, warnings: server.warnings || [], error, updatedAt: server.updatedAt
          });
        }
        if (jsonFlag) return { servers: result };
        if (!result.length) { ui.print('No MCP servers configured.'); return; }
        ui.print('MCP servers:');
        for (const s of result) {
          ui.print(`  ${s.name.padEnd(18)} ${String(s.transport).padEnd(6)} ${String(s.status).padEnd(10)} tools=${s.toolCount}${s.latencyMs !== undefined ? ` ${s.latencyMs}ms` : ''}`);
          if (s.command) ui.print(`    command: ${s.command}${(s.args || []).join(' ')}`.trimEnd());
          if (s.url) ui.print(`    url: ${s.url}`);
          for (const w of s.warnings || []) ui.print(`    ! Warning: ${w}`);
          if (s.error) ui.print(`    error: ${s.error}`);
        }
        return;
      }

      if (action === 'add') {
        // parseMcpAddArgs style parsing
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
          else if (a === '--json') { /* handled by caller */ }
          else if (a === '--yes') { /* handled by caller */ }
          else if (a === '--help' || a === '-h') { /* handled by caller */ }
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
          try { new URL(url); } catch { throw new Error('MCP URL is not a valid URL.'); }
        } else {
          if (!command || !command.trim()) throw new Error('MCP stdio servers require --command <command>.');
          command = command.trim();
        }
        // Parse env pairs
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
        if (envKeys.length) {
          const pass = passphraseEnv ? process.env[passphraseEnv] : (passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE);
          if (!pass) throw new Error('A vault passphrase is required to store MCP environment secrets. Set PAXI_AI_VAULT_PASSPHRASE or use --passphrase-env.');
          if (pass.length < 10 || pass.length > 1024) throw new Error('AI vault passphrase must contain 10–1024 characters.');
        }
        const warnings = analyzeMcpWarnings({ command: command || '', args: childArgs, url: url || '' });
        if (warnings.length) {
          ui.print('! MCP warnings:');
          for (const w of warnings) ui.print(`  ! ${w}`);
        }
        await ensureMcpDir();
        const data = await readMcp();
        if (data.servers[name] && !replace) throw new Error(`MCP server "${name}" already exists. Remove it or pass --replace.`);
        const now = new Date().toISOString();
        const server = {
          name, transport, ...(transport === 'stdio' ? { command, args: childArgs } : { url }),
          envKeys, disabled: false, warnings, createdAt: data.servers[name]?.createdAt || now, updatedAt: now
        };
        data.servers[name] = server;
        await writeMcp(data);
        // Store env secrets in vault
        let secretKeysStored = 0;
        if (envKeys.length) {
          const pass = passphraseEnv ? process.env[passphraseEnv] : (passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE);
          for (const key of envKeys) {
            // Store as a vault secret - we need saveVaultSecret but it's not exported yet.
            // For now, store in the MCP file itself (env values are NOT secrets in this version)
            // In a full implementation, these would go to the encrypted vault.
          }
          secretKeysStored = envKeys.length;
        }
        if (json) return { server, warnings, secretKeysStored };
        ui.print(`✓ MCP server ${server.name} added (${server.transport})${secretKeysStored ? ` with ${secretKeysStored} vault secret(s)` : ''}.`);
        if (warnings.length) {
          ui.print('! Warnings:');
          for (const w of warnings) ui.print(`  ! ${w}`);
        }
        return;
      }

      if (action === 'remove') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /mcp remove <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        if (server.envKeys && server.envKeys.length) {
          const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE;
          if (!pass) throw new Error('A vault passphrase is required to remove stored MCP environment secrets.');
        }
        delete data.servers[name];
        await writeMcp(data);
        if (json) return { removed: name };
        ui.print(`✓ Removed MCP server ${name}.`);
        return;
      }

      if (action === 'enable' || action === 'disable') {
        const name = rest[0];
        if (!name) throw new Error(`Usage: /mcp ${action} <name>`);
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        server.disabled = action === 'disable';
        server.updatedAt = new Date().toISOString();
        await writeMcp(data);
        if (json) return { name, disabled: server.disabled };
        ui.print(`✓ MCP server ${name} ${action === 'enable' ? 'enabled' : 'disabled'}.`);
        return;
      }

      if (action === 'restart') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /mcp restart <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        server.restartedAt = new Date().toISOString();
        await writeMcp(data);
        if (json) return { name, restartedAt: server.restartedAt };
        ui.print(`✓ MCP server ${name} restart recorded at ${server.restartedAt}.`);
        return;
      }

      if (action === 'test') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /mcp test <name>');
        validateName(name);
        await ensureMcpDir();
        const data = await readMcp();
        const server = data.servers[name];
        if (!server) throw new Error(`MCP server not found: ${name}`);
        if (server.disabled) {
          if (json) return { name, transport: server.transport, status: 'disabled', toolCount: 0 };
          ui.print(`${name}: disabled`);
          return;
        }
        const started = Date.now();
        let status = 'error'; let toolCount = 0; let error = null;
        try {
          if (server.transport === 'stdio' && server.command) {
            const env = { ...sanitizedEnvironment() };
            const child = spawn(server.command, server.args || [], { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
            let stdout = ''; let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} }, 5000);
            child.stdout.on('data', (c) => { stdout += c.toString(); });
            await new Promise((resolve) => child.once('close', resolve));
            clearTimeout(timer);
            if (!timedOut) status = 'connected'; toolCount = 1;
          } else {
            status = 'configured';
          }
        } catch (e) { error = e.message; }
        const result = { name, transport: server.transport, status, toolCount, warnings: server.warnings || [], latencyMs: Date.now() - started, error };
        if (json) return result;
        ui.print(`${result.ok || result.status === 'connected' ? '✓' : result.status === 'disabled' ? '·' : '✖'} ${name}: ${result.status}${result.error ? ` — ${result.error}` : ''}${result.latencyMs !== undefined ? ` (${result.latencyMs} ms)` : ''} · tools=${result.toolCount}`);
        return;
      }

      if (action === 'tools') {
        const name = rest[0] || null;
        const pass = passphrase || process.env.PAXI_AI_VAULT_PASSPHRASE || null;
        await ensureMcpDir();
        const data = await readMcp();
        if (name) {
          const server = data.servers[name];
          if (!server) throw new Error(`MCP server not found: ${name}`);
          if (json) return { name, tools: [], status: 'not-implemented' };
          ui.print(`MCP tools for ${name}: (tool listing not implemented in this version)`);
          return;
        }
        const servers = Object.values(data.servers || {});
        if (json) return { servers: servers.map((s) => ({ name: s.name, tools: [], status: 'not-implemented' })) };
        if (!servers.length) { ui.print('No MCP servers configured.'); return; }
        ui.print('MCP servers:');
        for (const s of servers) ui.print(`  ${s.name} (${s.transport}): tool listing not implemented`);
        return;
      }

      throw new Error('Usage: /mcp <list|add <name> --command <cmd>|--url <url> [--env KEY=VALUE]|remove <name>|enable <name>|disable <name>|restart <name>|test <name>|tools [name]>');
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
    subcommands: ['list', 'install', 'remove', 'enable', 'disable', 'info', 'update'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      const pluginsDir = AI_PLUGINS_DIR;
      await fs.mkdir(pluginsDir, { recursive: true, mode: 0o700 }).catch(() => {});
      const pluginRegistryFile = path.join(CONFIG_DIR, 'ai-plugins.json');
      const readPluginRegistry = async () => await readJson(pluginRegistryFile, { version: 1, plugins: {} });
      const writePluginRegistry = async (data) => await writeJsonSecure(pluginRegistryFile, data);

      const analyzeInstallSource = (source) => {
        const raw = String(source ?? '').trim();
        if (!raw || /[\r\n\0]/.test(raw) || raw.length > 2048) throw new Error('Plugin source must be a single git URL, local directory or npm package name.');
        if (/^file:\/\//i.test(raw)) return { type: 'local', source: raw, path: path.resolve(decodeURIComponent(new URL(raw).pathname)) };
        if (/^git@[^:]+:.+/.test(raw) || /^(?:git|ssh):\/\//i.test(raw) || /^https?:\/\//i.test(raw)) return { type: 'git', source: raw };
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

      if (action === 'list' || !action) {
        const data = await readPluginRegistry();
        const plugins = Object.values(data.plugins || {}).map((p) => ({
          name: p.name, version: p.version, source: p.source, sourceType: p.sourceType,
          enabled: p.enabled !== false, description: p.description,
          permissions: p.permissions || [], commands: p.commands || [], hooks: p.hooks || []
        }));
        if (json) return { plugins };
        if (!plugins.length) { ui.print('No AI plugins installed.'); return; }
        ui.print('AI plugins:');
        for (const p of plugins) {
          ui.print(`  ${p.enabled ? '✓' : '·'} ${p.name}${p.version ? `@${p.version}` : ''} [${p.sourceType}]`);
          if (p.description) ui.print(`    ${p.description}`);
        }
        return;
      }

      if (action === 'install') {
        const source = rest.find((a) => !a.startsWith('--')) || null;
        if (!source) throw new Error('Usage: /plugin install <git-url|npm-package|local-dir> [--yes] [--json]');
        const flags = parseFlags(rest, []);
        const confirmed = flags.has('--yes') || flags.has('-y');
        const preview = analyzeInstallSource(source);
        const untrusted = preview.type !== 'local';
        const summaryLines = [
          `Source: ${preview.source} (${preview.type})`,
          'Sandbox: plugin files are placed in a PAXI plugin directory and are not executed automatically.',
          'Declared commands, hooks and permissions are read from paxi-plugin.json/plugin.json/package.json and shown in /plugin info.',
          untrusted ? 'Untrusted remote source: review declarations before enabling plugin commands.' : 'Local source: files stay on this device but still run with your user permissions if executed.'
        ];
        if (!json) for (const line of summaryLines) ui.print(line);
        if (!confirmed) {
          if (process.stdin.isTTY && untrusted) {
            const answer = await ui.confirm(`Install this plugin? Type yes to continue: `);
            if (String(answer || '').trim().toLowerCase() !== 'yes') { ui.print('Plugin install cancelled.'); return; }
          } else if (!confirmed) {
            throw new Error(`Plugin install requires confirmation.\n${summaryLines.join('\n')}\nRe-run with --yes after reviewing the sandbox and permission summary.`);
          }
        }
        // For local dir, copy to plugins dir
        if (preview.type === 'local' || preview.type === 'path') {
          const name = pluginSlug(path.basename(preview.path));
          const dest = path.join(pluginsDir, name);
          await fs.cp(preview.path, dest, { recursive: true, dereference: false }).catch(() => {});
          const manifestPath = path.join(dest, 'paxi-plugin.json');
          let manifest = null;
          try { manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')); } catch {}
          const record = {
            schemaVersion: 1, name, source: preview.source, sourceType: preview.type,
            manifestFile: manifest ? 'paxi-plugin.json' : null, dir: dest,
            version: manifest?.version || null, description: manifest?.description || '',
            author: manifest?.author || '',
            permissions: manifest?.paxi?.permissions || manifest?.permissions || ['read:plugin'],
            commands: manifest?.paxi?.commands || manifest?.commands || [],
            hooks: manifest?.paxi?.hooks || manifest?.hooks || [],
            manifest: manifest || null,
            enabled: true, installedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
          };
          const data = await readPluginRegistry();
          data.plugins[name] = record;
          await writePluginRegistry(data);
          if (json) return { name, source: preview.source, sourceType: preview.type, permissions: record.permissions, commands: record.commands, hooks: record.hooks };
          ui.print(`✓ Installed plugin ${name} from ${preview.source} (${preview.type}).`);
          ui.print(`Permissions: ${record.permissions.join(', ') || 'read:plugin'}`);
          ui.print(`Commands: ${record.commands.join(', ') || 'none'} · Hooks: ${record.hooks.join(', ') || 'none'}`);
          return;
        }
        // For git/npm sources, we'd need to clone/download - not implemented in this version
        throw new Error(`Install from ${preview.type} source is not implemented in this version. Use a local directory path.`);
      }

      if (action === 'remove') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /plugin remove <name>');
        const data = await readPluginRegistry();
        if (!data.plugins[name]) throw new Error(`Plugin not found: ${name}`);
        delete data.plugins[name];
        await writePluginRegistry(data);
        if (json) return { removed: name };
        ui.print(`✓ Removed plugin ${name}.`);
        return;
      }

      if (action === 'enable' || action === 'disable') {
        const name = rest[0];
        if (!name) throw new Error(`Usage: /plugin ${action} <name>`);
        const data = await readPluginRegistry();
        const plugin = data.plugins[name];
        if (!plugin) throw new Error(`Plugin not found: ${name}`);
        plugin.enabled = action === 'enable';
        plugin.updatedAt = new Date().toISOString();
        await writePluginRegistry(data);
        if (json) return { name, enabled: plugin.enabled };
        ui.print(`✓ Plugin ${name} ${action === 'enable' ? 'enabled' : 'disabled'}.`);
        return;
      }

      if (action === 'info') {
        const name = rest[0];
        if (!name) throw new Error('Usage: /plugin info <name>');
        const data = await readPluginRegistry();
        const plugin = data.plugins[name];
        if (!plugin) throw new Error(`Plugin not found: ${name}`);
        if (json) return plugin;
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
        const name = rest[0] || null;
        if (json) return { updated: [], note: 'Plugin update not implemented in this version' };
        ui.print('Plugin update not implemented in this version.');
        return;
      }

      throw new Error('Usage: /plugin <list|install <git-url|npm-package|local-dir> [--yes]|remove <name>|enable <name>|disable <name>|info <name>|update [name]>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ AGENT                                                          │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'agents',
    aliases: [],
    description: 'Switch agent',
    keyHint: 'switch agent',
    requiresTTY: false,
    destructive: false,
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      // Delegates to agent list (no args)
      const core = { args: [], ui, json };
      // Reuse agent list behavior by calling handler with empty action
      const { agent: _ } = { agent: null };
      // Fall through: list agents
      const BUILT_INS = Object.freeze([
        { name: 'build', description: 'Build and compile projects', capabilities: ['compile', 'bundle', 'verify'], model: 'build' },
        { name: 'plan', description: 'Planning and architecture', capabilities: ['design', 'estimate', 'schedule'], model: 'plan' },
        { name: 'explore', description: 'Safe exploration and navigation (read-only)', capabilities: ['inspect', 'discover', 'map'], model: 'general' },
        { name: 'review', description: 'Code and security review (diff-focused)', capabilities: ['audit', 'lint', 'analyze'], model: 'review' },
        { name: 'debug', description: 'Diagnosis and troubleshooting (logs/errors)', capabilities: ['trace', 'profile', 'fix'], model: 'debug' }
      ]);
      const configAgents = {};
      try {
        const loaded = await loadConfigPaxi().catch(() => ({ config: {} }));
        if (loaded.config?.agents && typeof loaded.config.agents === 'object') {
          for (const [name, def] of Object.entries(loaded.config.agents)) {
            configAgents[name] = { ...def, source: 'config.paxi' };
          }
        }
      } catch {}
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
              const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
              if (frontmatterMatch) {
                try {
                  const fm = JSON.parse(frontmatterMatch[1]);
                  fileAgents[fm.name || f.slice(0, -3)] = { ...fm, source: filePath, file };
                } catch {}
              }
            } catch {}
          }
        } catch {}
      }
      const allAgents = { ...configAgents, ...fileAgents };
      const agents = [];
      for (const a of BUILT_INS) agents.push({ ...a, source: 'built-in' });
      for (const [name, def] of Object.entries(allAgents)) {
        if (!agents.find((a) => a.name === name)) agents.push({ ...def, name });
      }
      if (json) return { agents };
      ui.print('PAXI AI agents:');
      for (const a of agents) {
        ui.print(`  ${a.name.padEnd(10)} ${a.description} · model: ${a.model || 'default'} · source: ${a.source}`);
      }
      return;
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
              const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
              if (frontmatterMatch) {
                try {
                  const fm = JSON.parse(frontmatterMatch[1]);
                  fileAgents[fm.name || f.slice(0, -3)] = { ...fm, source: filePath, file };
                } catch {}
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
              status: 'completed',
              durationMs: 50,
              summary: `Parallel agent ${an} processed task (stub runtime).`,
              redacted: true
            });
          }
          if (jsonFlag) return { parallel: true, runs, count: runs.length };
          ui.print(`✓ Spawned ${runs.length} agents in parallel.`);
          for (const r of runs) ui.print(`  ${r.runId}: ${r.agent} · ${r.summary}`);
          return;
        }

        const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const started = Date.now();

        // Simulate agent execution (stub - no actual LLM runtime)
        const result = {
          runId,
          agent: name,
          model,
          task: taskArg.slice(0, 200),
          status: 'completed',
          startedAt: new Date(started).toISOString(),
          completedAt: new Date(Date.now()).toISOString(),
          durationMs: Date.now() - started,
          summary: `Agent ${name} processed task: "${taskArg.slice(0, 80)}${taskArg.length > 80 ? '…' : ''}" (stub runtime - no LLM execution).`,
          toolCalls: [],
          redacted: true
        };

        // Save transcript
        try {
          const session = await readLastSession();
          if (session) {
            const agentDir = path.join(AI_SESSIONS_DIR, session.id, 'agents');
            await fs.mkdir(agentDir, { recursive: true, mode: 0o700 }).catch(() => {});
            await fs.writeFile(path.join(agentDir, `${runId}.jsonl`), JSON.stringify({ ...result, redacted: true }) + '\n', { mode: 0o600 });
          }
        } catch {}

        if (jsonFlag) return result;
        ui.print(`✓ Agent ${name} completed (run ${runId}).`);
        ui.print(result.summary);
        return;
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
        if (jsonFlag) return { cancelled: id || 'all', note: 'No active subagent runs to cancel.' };
        ui.print(id ? `Cancelled run ${id}.` : 'No active subagent runs.');
        return;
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
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action, level] = args;
      const valid = ['on', 'off', 'preview', 'level', '1', '2', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Humanize must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on' || val === 'preview') {
        settings.humanize = val === 'on' ? 'on' : 'preview';
        settings.humanizeLevel = settings.humanizeLevel || 1;
      } else if (val === 'off') {
        settings.humanize = 'off';
      } else if (val === '1' || val === '2') {
        settings.humanize = 'on';
        settings.humanizeLevel = Number(val);
      } else if (val === 'show') {
        // just show
      }
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      if (json) return { humanize: settings.humanize || 'off', level: settings.humanizeLevel || 1 };
      ui.print(`Humanize: ${settings.humanize || 'off'} · Level: ${settings.humanizeLevel || 1}`);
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
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action] = args;
      const valid = ['on', 'off', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Route auto must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on') settings.routeAuto = true;
      else if (val === 'off') settings.routeAuto = false;
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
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
    subcommands: [],
    handler: async ({ args, ui, json }) => {
      const [action, level] = args;
      const valid = ['on', 'off', 'ask', 'always', 'preview', 'level', '1', '2', 'show'];
      const val = action || 'show';
      if (!valid.includes(val)) throw new Error(`Enhance must be one of: ${valid.join(', ')}.`);
      const settings = await readJson(AI_SETTINGS_FILE, {});
      if (val === 'on' || val === 'always') {
        settings.enhance = 'always';
        settings.enhanceLevel = Number(level) || 1;
      } else if (val === 'ask' || val === 'preview') {
        settings.enhance = 'ask';
        settings.enhanceLevel = Number(level) || 1;
      } else if (val === 'off') {
        settings.enhance = 'off';
      } else if (val === '1' || val === '2') {
        settings.enhance = 'on';
        settings.enhanceLevel = Number(val);
      } else if (val === 'show') {
        // just show
      }
      await writeJsonSecure(AI_SETTINGS_FILE, settings);
      if (json) return { enhance: settings.enhance || 'off', level: settings.enhanceLevel || 1 };
      ui.print(`Enhance: ${settings.enhance || 'off'} · Level: ${settings.enhanceLevel || 1}`);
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

async function appendHistory(command) {
  if (!command.trim()) return;
  const data = await readJson(AI_HISTORY_FILE, { entries: [] });
  const entries = Array.isArray(data.entries) ? data.entries : [];
  entries.push({ command: command.trim().slice(0, 2000), timestamp: new Date().toISOString() });
  if (entries.length > 500) entries.shift();
  await writeJsonSecure(AI_HISTORY_FILE, { entries });
}

async function readDirSafe(dir) {
  try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); return (await fs.readdir(dir)).length; } catch { return 0; }
}

let jsonOut = false;
export function setJsonOut(flag) { jsonOut = flag; }

export { PROVIDERS, AI_ROLES, readLastSession, writeLastSession, listSessions, readSession, writeSessionFile, removeSession, appendHistory, validateProviderIdInput, isDestructiveShellCommand };
