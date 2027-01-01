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
import { runProcess, commandExists, sanitizedEnvironment } from '../lib/process.mjs';
import { VERSION } from '../lib/version.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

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
        const lines = ['PAXI AI providers:'];
        for (const provider of Object.values(PROVIDERS)) {
          lines.push(`  ${provider.id.padEnd(10)} ${provider.name} — ${provider.region} [${provider.category}]`);
          if (provider.suggestedModels.length) lines.push(`           Starter models: ${provider.suggestedModels.join(', ')}`);
        }
        if (json) return { providers: Object.values(PROVIDERS) };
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
        if (!sessions.length) { ui.print('No saved sessions.'); return; }
        const lines = ['Saved sessions:'];
        for (const s of sessions) lines.push(`  ${s.id.padEnd(26)} ${s.title} · ${s.messages.length} msg · ${new Date(s.updatedAt).toLocaleString()}`);
        ui.print(lines.join('\n'));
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
      const config = await getConfig();
      const saved = await listVaultProviders();
      const installed = await listInstalledModels();
      const activeRoute = config.aiRoutes?.general;
      const mcp = await readJson(AI_MCP_FILE, { servers: {} });
      const plugins = await readDirSafe(AI_PLUGINS_DIR);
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
        terminal: { TERM: process.env.TERM || null, NO_COLOR: Object.prototype.hasOwnProperty(process.env, 'NO_COLOR') ? process.env.NO_COLOR : null },
        platform: { os: os.platform(), arch: os.arch(), node: process.version }
      };
      if (json) return report;
      const lines = [
        `PAXI AI Studio ${VERSION}`,
        `  AI mode: ${report.aiMode} · Shell mode: ${report.mode}`,
        `  Active route: ${report.activeRoute}`,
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
      throw new Error('Usage: /keys <status|add <provider> --key-env <ENV>|remove <provider>|rotate <provider> --key-env <ENV>>');
    }
  },

  // ┌──────────────────────────────────────────────────────────────┐
  // │ CONFIG / SETTINGS                                              │
  // └──────────────────────────────────────────────────────────────┘
  {
    name: 'config',
    aliases: ['settings'],
    description: 'Interactive editor or direct show/get/set for theme, defaultModel, dataDir, telemetry, debug.',
    keyHint: 'show · get <key> · set <key> <value>',
    requiresTTY: false,
    destructive: false,
    subcommands: ['show', 'get', 'set'],
    handler: async ({ args, ui, json }) => {
      const [action, ...rest] = args;
      if (action === 'show' || !action) {
        const settings = await readJson(AI_SETTINGS_FILE, { theme: 'default', defaultModel: null, dataDir: null, telemetry: false, debug: false });
        const config = await getConfig();
        const report = { settings, config: { aiMode: config.aiMode, aiProvider: config.aiProvider, aiModel: config.aiModel }, effectiveDataDir: dataDir() };
        if (json) return report;
        ui.print(`Theme: ${settings.theme}\nDefault model: ${settings.defaultModel || 'not set'}\nData dir: ${report.effectiveDataDir}\nTelemetry: ${settings.telemetry ? 'enabled' : 'disabled'}\nDebug: ${settings.debug ? 'enabled' : 'disabled'}\nAI mode: ${config.aiMode} · Provider: ${config.aiProvider} · Model: ${config.aiModel}`);
        return;
      }
      if (action === 'get') {
        const key = rest[0];
        if (!key) throw new Error('Usage: /config get <key>');
        const settings = await readJson(AI_SETTINGS_FILE, {});
        const aliases = { 'ui.theme': 'theme', 'default-model': 'defaultModel', 'data-dir': 'dataDir' };
        const normalized = aliases[key] || key;
        if (normalized === 'dataDir') { if (json) return { key: 'dataDir', value: dataDir() }; ui.print(`dataDir: ${dataDir()}`); return; }
        if (!Object.prototype.hasOwnProperty.call(settings, normalized)) throw new Error(`Unknown setting "${key}".`);
        if (json) return { key: normalized, value: settings[normalized] };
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
        if (json) return result;
        ui.print(`✓ ${result.key} set to ${result.value === null || result.value === undefined ? '(unset)' : result.value}.`);
        return;
      }
      throw new Error('Usage: /config <show|get <key>|set <key> <value>>');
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
