/**
 * PAXI AI Studio - Provider auto-discovery.
 *
 * Detects AI providers from multiple sources without making external network calls:
 *  * Environment variables (OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY/GEMINI_API_KEY, etc.)
 *  * Encrypted vault entries
 *  * config.paxi entries
 *  * Local runtimes: short-timeout loopback probe (<=300ms) on known ports
 *
 * Detection is informational only; no provider is auto-enabled until the user
 * explicitly runs /connect <provider>.
 */

import { PROVIDERS } from './providers.mjs';
import { providerEnvironmentNames, getProviderKey, vaultExists, listVaultProviders, unlockVault } from './vault.mjs';
import { getConfig } from '../lib/config.mjs';
import { commandExists } from '../lib/process.mjs';
import { readJson } from '../lib/safe-store.mjs';
import { AI_CONFIG_PAXI_FILE } from './config-paxi.mjs';
import { redactSensitiveText } from '../lib/redact.mjs';

const PROBE_TIMEOUT_MS = 300;

// Known local runtime probes: { providerId, port, path, match }
const LOCAL_PROBES = [
  { providerId: 'ollama', port: 11434, path: '/api/tags', match: /models/ },
  { providerId: 'lmstudio', port: 1234, path: '/v1/models', match: /data/ },
  { providerId: 'llamacpp', port: 8080, path: '/v1/models', match: /data/ }
];

function envConfigured(providerId) {
  const envNames = providerEnvironmentNames(providerId);
  return envNames.some((name) => Boolean(process.env[name]));
}

function vaultConfigured(providerId) {
  try {
    const saved = listVaultProviders();
    return saved.includes(providerId);
  } catch { return false; }
}

function configConfigured(providerId, configPaxi) {
  if (!configPaxi?.providers) return false;
  return Boolean(configPaxi.providers[providerId]);
}

async function probeLocalRuntime(probe) {
  const { port, path, match } = probe;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    clearTimeout(timer);
    if (!response.ok) return { reachable: false, status: `HTTP ${response.status}` };
    const text = await response.text().catch(() => '');
    const matched = match.test(text);
    return { reachable: matched, status: matched ? 'ready' : 'unexpected response' };
  } catch (error) {
    clearTimeout(timer);
    return { reachable: false, status: error.name === 'AbortError' ? 'timeout' : 'unreachable' };
  }
}

export function detectSource(providerId, configPaxi) {
  if (envConfigured(providerId)) return 'env';
  if (vaultConfigured(providerId)) return 'vault';
  if (configConfigured(providerId, configPaxi)) return 'config';
  return null;
}

export function isLocalProvider(providerId) {
  return PROVIDERS[providerId]?.category === 'local';
}

export async function detectProvider(providerId, { probe = true, configPaxi } = {}) {
  const provider = PROVIDERS[providerId];
  if (!provider) throw new Error(`Unknown provider "${providerId}".`);

  const source = detectSource(providerId, configPaxi) || 'built-in';

  let status, models = [], baseUrl = null;

  if (provider.category === 'local') {
    if (!probe) {
      status = 'not probed';
    } else {
      const probeInfo = LOCAL_PROBES.find((p) => p.providerId === providerId);
      if (probeInfo) {
        const result = await probeLocalRuntime(probeInfo);
        status = result.reachable ? 'ready' : 'unreachable';
      } else {
        status = 'no probe';
      }
    }
    baseUrl = provider.baseUrl;
  } else {
    if (source === 'env' || source === 'vault' || source === 'config') {
      status = 'ready';
    } else {
      status = 'missing key';
    }
    baseUrl = provider.baseUrl || null;
  }

  return {
    id: providerId,
    name: provider.name,
    region: provider.region,
    category: provider.category,
    protocol: provider.protocol,
    source,
    status,
    baseUrl,
    models,
    envVars: providerEnvironmentNames(providerId),
    suggestedModels: provider.suggestedModels || [],
    action: status === 'ready' ? 'configured' : status === 'missing key' ? 'add key' : status === 'unreachable' ? 'check endpoint' : 'configure'
  };
}

export async function detectAllProviders({ probe = true, noProbe = false, configPaxi } = {}) {
  const doProbe = probe && !noProbe && !process.env.PAXI_NO_PROBE;
  const providers = Object.keys(PROVIDERS);
  const results = [];
  for (const id of providers) {
    try {
      results.push(await detectProvider(id, { probe: doProbe, configPaxi }));
    } catch (error) {
      results.push({
        id, name: id, category: 'unknown', protocol: 'unknown',
        source: 'built-in', status: 'error', baseUrl: null, models: [],
        envVars: [], suggestedModels: [], action: 'configure',
        error: error.message
      });
    }
  }
  return results;
}

export function readyCount(results) {
  return results.filter((r) => r.status === 'ready').length;
}

export function redactProviderResult(result) {
  // Never leak keys; mask any env var values that might appear
  const safe = { ...result };
  if (safe.envVars) safe.envVars = safe.envVars.map((v) => `${v}=****`);
  return safe;
}
