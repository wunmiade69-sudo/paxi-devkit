/**
 * PAXI AI Studio - config.paxi loader.
 *
 * File search precedence:
 *   $PAXI_CONFIG -> $XDG_CONFIG_HOME/paxi/config.paxi -> ~/.config/paxi/config.paxi -> ./config.paxi
 *
 * Merge order: defaults < user config < project config < env.
 *
 * Format: JSONC (comments allowed). Supports ${ENV_VAR} and {env:ENV_VAR} expansion.
 * Secrets should be referenced via apiKeyEnv rather than raw keys. Raw keys require 0600 perms.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { redactSensitiveText } from '../lib/redact.mjs';

const ENV_EXPAND_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_COLON_RE = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export const CONFIG_PAXI_ENV = 'PAXI_CONFIG';
export const AI_CONFIG_PAXI_ENV = CONFIG_PAXI_ENV;
export const AI_CONFIG_PAXI_FILE = null; // resolved dynamically by findConfigPaxi()

function configPaxiCandidates() {
  const candidates = [];
  if (process.env[CONFIG_PAXI_ENV]) candidates.push(process.env[CONFIG_PAXI_ENV]);
  if (process.env.XDG_CONFIG_HOME) candidates.push(path.join(process.env.XDG_CONFIG_HOME, 'paxi', 'config.paxi'));
  candidates.push(path.join(os.homedir(), '.config', 'paxi', 'config.paxi'));
  candidates.push(path.join(process.cwd(), 'config.paxi'));
  return candidates;
}

export async function findConfigPaxi() {
  for (const candidate of configPaxiCandidates()) {
    try {
      const info = await fs.lstat(candidate);
      if (info.isFile() && !info.isSymbolicLink()) return candidate;
    } catch {}
  }
  return null;
}

function stripComments(text) {
  // Remove line comments //... and block comments /*...*/ while preserving strings
  let result = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') {
      // Copy string literal
      result += ch;
      i += 1;
      while (i < len) {
        const c = text[i];
        result += c;
        if (c === '\\') { result += text[i + 1] || ''; i += 2; continue; }
        if (c === '"') break;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    result += ch;
    i += 1;
  }
  return result;
}

function expandEnvs(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(ENV_EXPAND_RE, (_match, name) => process.env[name] ?? '')
    .replace(ENV_COLON_RE, (_match, name) => process.env[name] ?? '');
}

function expandEnvsDeep(value) {
  if (Array.isArray(value)) return value.map((v) => expandEnvsDeep(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandEnvsDeep(v);
    return out;
  }
  return expandEnvs(value);
}

export async function loadConfigPaxi(file = null) {
  const target = file || await findConfigPaxi();
  if (!target) return { file: null, config: { providers: {}, routing: {}, agents: {}, mcp: {}, variants: {} } };
  const info = await fs.lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Refusing to read non-regular or symbolic-link config: ${target}`);
  }
  const mode = info.mode & 0o777;
  const text = await fs.readFile(target, 'utf8');
  const stripped = stripComments(text);
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    // Provide line-numbered error
    const message = error.message;
    const match = message.match(/position (\d+)/);
    let lineHint = '';
    if (match) {
      const pos = Number(match[1]);
      const before = stripped.slice(0, pos);
      const line = (before.match(/\n/g) || []).length + 1;
      const col = pos - (before.lastIndexOf('\n') + 1);
      lineHint = ` at line ${line}, column ${col}`;
    }
    throw new Error(`Invalid JSONC in ${target}:${lineHint} ${message}`);
  }
  const config = expandEnvsDeep(parsed);
  return { file: target, config, mode };
}

export async function validateConfigPaxi(config) {
  const errors = [];
  const warnings = [];
  const providers = config.providers || {};
  for (const [id, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object') {
      errors.push(`providers.${id}: must be an object`);
      continue;
    }
    if (p.type && !['openai-compatible', 'anthropic-compatible', 'gemini-compatible', 'custom'].includes(p.type)) {
      warnings.push(`providers.${type}: unknown type "${p.type}"`);
    }
    if (p.baseURL) {
      try { new URL(p.baseURL); } catch { errors.push(`providers.${id}.baseURL: invalid URL`); }
    }
    if (p.apiKey && p.apiKeyEnv) {
      warnings.push(`providers.${id}: both apiKey and apiKeyEnv set; apiKeyEnv takes precedence`);
    }
    if (p.apiKey) {
      warnings.push(`providers.${id}: raw apiKey present in config; ensure file permissions are 0600`);
    }
    if (p.headers && typeof p.headers !== 'object') {
      errors.push(`providers.${id}.headers: must be an object`);
    }
    if (p.models && !Array.isArray(p.models)) {
      errors.push(`providers.${id}.models: must be an array`);
    }
  }
  const routing = config.routing || {};
  if (routing && typeof routing !== 'object') {
    errors.push('routing: must be an object');
  }
  const agents = config.agents || {};
  if (agents && typeof agents !== 'object') {
    errors.push('agents: must be an object');
  }
  return { errors, warnings, valid: errors.length === 0 };
}

export function redactConfig(config) {
  const text = JSON.stringify(config);
  const { text: redacted } = redactSensitiveText(text);
  try { return JSON.parse(redacted); } catch { return { redacted: '[REDACTED]' }; }
}

/**
 * Read stdin until a line containing exactly 'EOF'. Pipe-friendly.
 */
export async function readStdinUntilEOF(input = process.stdin) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let eofFound = false;
    input.setEncoding('utf8');
    input.resume();
    input.on('data', (chunk) => {
      if (eofFound) return;
      buffer += chunk;
      // Check if EOF line has arrived
      const eofIdx = buffer.indexOf('\nEOF\n');
      const eofIdx2 = buffer.indexOf('\nEOF\r\n');
      const eofIdx3 = buffer.startsWith('EOF\n') ? 0 : -1;
      const eofIdx4 = buffer.startsWith('EOF\r\n') ? 0 : -1;
      const idx = Math.max(eofIdx, eofIdx2, eofIdx3, eofIdx4);
      if (idx !== -1) {
        eofFound = true;
        let content;
        if (idx === 0) {
          content = '';
        } else {
          // content is everything before the \nEOF\n (or \nEOF\r\n)
          const prefixLen = idx === 0 ? 0 : idx;
          content = buffer.slice(0, prefixLen);
          // Remove trailing newline before EOF
          if (content.endsWith('\n')) content = content.slice(0, -1);
          if (content.endsWith('\r')) content = content.slice(0, -1);
        }
        input.pause();
        input.removeAllListeners('data');
        resolve(content);
        return;
      }
    });
    input.on('end', () => {
      if (!eofFound) resolve(buffer);
    });
    input.on('error', reject);
  });
}

export { stripComments, expandEnvsDeep };
