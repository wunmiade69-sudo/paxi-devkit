/**
 * PAXI AI Studio REPL - full-screen interactive shell.
 *
 * Architecture:
 *  - TerminalScreen owns alternate-screen lifecycle and a cell buffer with diff rendering.
 *  - StudioRepl maintains an explicit view stack (prompt / page / help / trace) and a single
 *    active modal (prompt / confirm / secret / select). Only the top view is rendered.
 *  - The slash palette is derived from the current input (visible only while input starts
 *    with "/" and has no whitespace), so deleting "/" hides it immediately with no residue.
 *  - Commands open a bounded page view that replaces the main pane; Esc pops back.
 *  - Welcome screen renders only centered branding/status and "Type / for commands".
 *  - LineUi / LineRepl provide the non-TTY adapter for `paxi ai studio --no-tui`.
 */

import { TerminalScreen, LineEditor, ANSI, stylize, stripAnsi, visibleWidth,
  shouldUseTui, fitText, padText, boxBorder } from './tui.mjs';
import { COMMANDS, findCommand, getCommandNames, parseFlags, secretMask,
  getShellMode, setShellMode, isSessionDirty, setSessionDirty, MODE_PLAN, MODE_BUILD,
  PROVIDERS, AI_SETTINGS_FILE, readLastSession, writeLastSession, listSessions,
  readSession, writeSessionFile, removeSession, appendHistory, appendStudioLog } from './registry.mjs';
import { readJson, writeJsonSecure } from '../lib/safe-store.mjs';
import { VERSION } from '../lib/version.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface as createReadlineInterface } from 'node:readline/promises';

/* ------------------------------------------------------------------ */
/* UI adapter contract                                                */
/* ------------------------------------------------------------------ */

export class TuiUi {
  constructor(screen, repl) {
    this.screen = screen;
    this.repl = repl;
    this.headerLines = [];
    this.statusText = '';
    this.statusTone = 'info';
    this.theme = 'default';
  }

  setHeader(lines) { this.headerLines = Array.isArray(lines) ? lines : [String(lines)]; }

  setStatus(text, tone = 'info') {
    this.statusText = String(text ?? '');
    this.statusTone = tone;
    this.repl.statusText = this.statusText;
    this.repl.statusTone = this.statusTone;
    this.repl.requestRender();
  }

  setTheme(theme) { this.theme = theme; }

  clearPane() {
    this.repl.clearPane();
    if (this.repl.commandPage) this.repl.commandPage.lines = [];
    this.repl.requestRender();
  }

  printLines(lines, options = {}) {
    const source = Array.isArray(lines) ? lines : [lines];
    const tone = options.tone || 'info';
    const prefix = tone === 'error' ? '✖ ' : tone === 'warning' ? '! ' : tone === 'success' ? '✓ ' : '· ';
    for (const item of source) {
      const text = typeof item === 'object' ? JSON.stringify(item) : String(item);
      for (const line of text.split(/\r?\n/)) {
        this.repl.appendOutput(prefix + line, tone, options.type || 'content');
      }
    }
    this.repl.requestRender();
  }

  print(text) { this.printLines([text]); }

  async prompt(options = {}) { return this.repl.runPrompt(options); }
  async confirm(options = {}) { return this.repl.runConfirm(options); }
  async secret(labelOrOptions) { return this.repl.runSecret(labelOrOptions); }
  async select(options = {}) { return this.repl.runSelect(options); }

  setWorking(active) {
    if (active) this.setStatus(active, 'info');
    else this.setStatus('', 'info');
  }
}

export class LineUi {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.isTty = Boolean(input?.isTTY && output?.isTTY);
    this.headerLines = [];
    this.theme = 'default';
    this.statusText = '';
  }
  setHeader(lines) { this.headerLines = Array.isArray(lines) ? lines : [String(lines)]; }
  setTheme(theme) { this.theme = theme; }
  setMode(mode) { /* no-op in line mode */ }
  clearPane() { /* no-op */ }
  setWorking() { /* no-op */ }
  setStatus(text, tone = 'info') {
    this.statusText = String(text ?? '');
    if (!this.statusText) return;
    const prefix = tone === 'error' ? '✖ ' : tone === 'warning' ? '! ' : tone === 'success' ? '✓ ' : tone === 'info' ? '· ' : '';
    this.output.write(`${prefix}${this.statusText}\n`);
  }
  printLines(lines, options = {}) {
    const source = Array.isArray(lines) ? lines : [lines];
    const tone = options.tone || 'info';
    const prefix = tone === 'error' ? '✖ ' : tone === 'warning' ? '! ' : tone === 'success' ? '✓ ' : tone === 'info' ? '· ' : '';
    for (const item of source) {
      const text = typeof item === 'object' ? JSON.stringify(item) : String(item);
      for (const line of text.split(/\r?\n/)) this.output.write(`${prefix}${line}\n`);
    }
  }
  print(text) { this.printLines([text]); }
  async prompt(options = {}) {
    const { label = '> ', secret = false, validate } = options;
    return askLine(this.input, this.output, label, secret, validate);
  }
  async confirm(options = {}) {
    const label = typeof options === 'string'
      ? options
      : `${options.confirmLabel || options.title || 'Confirm'}? [y/N]: `;
    const answer = await askLine(this.input, this.output, label, false);
    return answer ?? null;
  }
  async secret(label) { return askLine(this.input, this.output, label, true); }
  async select(options = {}) {
    const items = options.items || [];
    if (!items.length) return null;
    this.output.write(`${options.title || ''}\n`);
    items.forEach((item, index) => this.output.write(`${index + 1}. ${item.label}${item.description ? ` — ${item.description}` : ''}\n`));
    const raw = await askLine(this.input, this.output, 'Select a number (blank to cancel): ', false);
    if (raw === null || raw === '') return null;
    const index = Number(raw) - 1;
    return Number.isInteger(index) && index >= 0 && index < items.length ? items[index].id : null;
  }
}

function askLine(input, output, label, secret = false, validate = null) {
  if (secret && input.isTTY && typeof input.setRawMode === 'function') {
    return askSecretRaw(input, output, label, validate);
  }
  if (!input.isTTY) {
    return readOneLine(input, output, label, validate);
  }
  return new Promise((resolve) => {
    const rl = createReadlineInterface({ input, output });
    rl.question(label).then((answer) => {
      rl.close();
      let value = String(answer || '').trim();
      if (validate) {
        try {
          const checked = validate(value);
          if (checked === false || (checked && checked.ok === false)) return resolve(null);
          if (checked && checked.value !== undefined) value = checked.value;
        } catch { return resolve(null); }
      }
      resolve(value || null);
    }).catch(() => { rl.close(); resolve(null); });
  });
}

function readOneLine(input, output, label, validate = null) {
  return new Promise((resolve) => {
    if (label) output.write(label);
    let buffer = '';
    const finish = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      const line = buffer.split(/\r?\n/)[0].trim();
      let value = line;
      if (validate) {
        try {
          const checked = validate(value);
          if (checked === false || (checked && checked.ok === false)) return resolve(null);
          if (checked && checked.value !== undefined) value = checked.value;
        } catch { return resolve(null); }
      }
      resolve(value || null);
    };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('\n')) finish();
    };
    const onEnd = () => finish();
    input.on('data', onData);
    input.once('end', onEnd);
    input.resume();
  });
}

function askSecretRaw(input, output, label, validate = null) {
  output.write(label);
  input.setRawMode(true);
  input.resume();
  let value = '';
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      output.write('\n');
    };
    const onData = (buffer) => {
      for (const char of buffer.toString('utf8')) {
        if (char === '\u0003') { cleanup(); reject(new Error('Cancelled.')); return; }
        if (char === '\r' || char === '\n') {
          cleanup();
          let out = value;
          if (validate) {
            try {
              const checked = validate(out);
              if (checked === false || (checked && checked.ok === false)) return resolve(null);
              if (checked && checked.value !== undefined) out = checked.value;
            } catch { return resolve(null); }
          }
          resolve(out || null);
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    input.on('data', onData);
  });
}

/* ------------------------------------------------------------------ */
/* Activity / command helpers                                         */
/* ------------------------------------------------------------------ */

const ACTIVITY_ORDER = [
  { key: 'thoughts', singular: 'thought', plural: 'thoughts' },
  { key: 'reads', singular: 'read', plural: 'reads' },
  { key: 'writes', singular: 'write', plural: 'writes' },
  { key: 'tools', singular: 'tool', plural: 'tools' },
  { key: 'commands', singular: 'command', plural: 'commands' },
  { key: 'errors', singular: 'error', plural: 'errors' },
];

function formatActivity(activity) {
  const parts = [];
  for (const { key, singular, plural } of ACTIVITY_ORDER) {
    const count = activity[key];
    if (count > 0) parts.push(`${count} ${count === 1 ? singular : plural}`);
  }
  if (!parts.length) return '';
  return `+ ${parts.join(', ')}`;
}

function toneStyle(tone) {
  if (tone === 'error') return { fg: 'red' };
  if (tone === 'warning') return { fg: 'yellow' };
  if (tone === 'success') return { fg: 'green' };
  if (tone === 'dim') return { dim: true };
  return null;
}

function filterCommands(query) {
  const q = String(query || '').trim().toLowerCase();
  const ordered = [...COMMANDS];
  if (!q) return ordered;
  const matches = ordered.filter((cmd) => {
    const haystack = `${cmd.name} ${(cmd.aliases || []).join(' ')} ${cmd.description || ''} ${cmd.keyHint || ''}`.toLowerCase();
    return haystack.includes(q);
  });
  const exact = matches.find((cmd) => cmd.name === q || (cmd.aliases || []).includes(q));
  if (exact) return [exact, ...matches.filter((cmd) => cmd !== exact)];
  return matches;
}

function sanitizeInputText(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ').replace(/\t/g, ' ').replace(/\x1b/g, '');
}

/* ------------------------------------------------------------------ */
/* AI feature wiring: task, style, humanize, enhance, route           */
/* These are persisted by /task, /style, /humanize, /enhance, /route  */
/* and are now actually applied on every AI chat request.             */
/* ------------------------------------------------------------------ */

function taskSystemPrompt(taskProfile) {
  const prompts = {
    auto: null,
    chat: null,
    off: null,
    coding: 'You are an expert programming assistant. Write clean, well-documented, production-ready code. Explain trade-offs and keep solutions simple and correct.',
    thinking: 'You are a careful reasoning assistant. Think step by step, show your work, and be thorough and precise.',
    letter: 'You are a writing assistant specialized in letters. Help compose clear, appropriate, well-structured letters.',
    cv: 'You are a CV/resume assistant. Help write or improve resumes, CVs, and cover letters. Be concise and impact-focused.',
    email: 'You are an email writing assistant. Help write clear, professional, well-structured emails.',
    'image-prompt': 'You are an image-prompt engineering assistant. Write detailed, vivid prompts for image generation models.',
    docs: 'You are a technical documentation assistant. Write clear, well-structured, accurate documentation with examples.',
  };
  return prompts[String(taskProfile || 'auto')] || null;
}

function voiceInstructions(voiceProfile) {
  const instructions = {
    natural: null,
    concise: 'Be concise. Get straight to the point. Avoid unnecessary verbosity.',
    formal: 'Use a formal, professional tone.',
    casual: 'Use a casual, friendly tone.',
    technical: 'Use precise technical language and detail.',
  };
  return instructions[String(voiceProfile || 'natural')] || null;
}

function buildSystemPrompt(taskProfile, voiceProfile) {
  const parts = [];
  const task = taskSystemPrompt(taskProfile);
  const voice = voiceInstructions(voiceProfile);
  if (task) parts.push(task);
  if (voice) parts.push(voice);
  return parts.length ? parts.join(' ') : null;
}

function enhancePrompt(text, level) {
  const t = String(text || '').trim();
  if (!t) return t;
  let enhanced = t;
  if (!/^(please|can you|could you|write|create|explain|summarize|analyze|generate|draft|help)\b/i.test(t)) {
    enhanced = `Please ${t.charAt(0).toLowerCase() + t.slice(1)}`;
  }
  if (level >= 2) {
    return `Goal: ${enhanced}\n\nRequirements: Be clear, accurate, and complete. Provide reasoning and examples where helpful.\n\nOutput: A direct, well-structured answer.`;
  }
  return `${enhanced}.\n\nPlease provide a clear and complete answer.`;
}

function humanizeAnswer(text, level) {
  let t = String(text || '');
  const soften = [
    [/It is important to note/g, 'Note'],
    [/Furthermore,?/g, 'Also'],
    [/Moreover,?/g, 'Plus'],
    [/However,?/g, 'But'],
    [/Therefore,?/g, 'So'],
    [/In conclusion,?/g, 'So'],
  ];
  for (const [re, rep] of soften) t = t.replace(re, rep);
  if (level >= 2) {
    t = t.replace(/It is(?: hereby| thus)? (?:notified|communicated)/g, 'You are being told');
    t = t.replace(/Pursuant to/g, 'Under');
    t = t.replace(/[Uu]tilize/g, 'Use');
    t = t.replace(/Commence/g, 'Start');
    t = t.replace(/Terminate/g, 'End');
  }
  return t;
}

function resolveAutoRoute(taskProfile, text) {
  const t = String(text || '').toLowerCase();
  if (String(taskProfile || 'auto') === 'coding') return 'coding';
  const codeRe = /\b(code|program|function|bug|fix|script|api|github|repository|deploy|build|compile|debug|javascript|typescript|python|java|rust|go\b|golang|c\+\+|html|css|sql|docker|kubernetes|linux|git\b)\b/;
  if (codeRe.test(t)) return 'coding';
  return 'general';
}

export {
  taskSystemPrompt,
  voiceInstructions,
  buildSystemPrompt,
  enhancePrompt,
  humanizeAnswer,
  resolveAutoRoute,
};

/* ------------------------------------------------------------------ */
/* StudioRepl                                                         */
/* ------------------------------------------------------------------ */

const RENDER_INTERVAL_MS = 16;

export class StudioRepl {
  constructor({ screen, env = process.env, processRef = process, cwd = process.cwd() } = {}) {
    this.screen = screen;
    this.env = env;
    this.processRef = processRef;
    this.cwd = cwd;
    this.ui = new TuiUi(screen, this);
    this.editor = new LineEditor();
    this.pane = [];
    this.scrollOffset = 0;
    this.followMode = true;
    this.newLines = 0;

    this.inputText = '';
    this.cursor = 0;
    this.paletteSelected = 0;

    this.viewStack = [{ type: 'prompt' }];
    this.modal = null;
    this.commandPage = null;

    this.exitRequested = false;
    this.exitCode = 0;
    this._resolveRun = null;
    this.renderScheduled = false;
    this.renderTimer = null;
    this.lastRenderError = null;
    this.lastKeyError = null;

    this.activeSession = null;
    this.statusText = '';
    this.statusTone = 'info';
    this.cachedSettings = null;

    this.completion = null;
    this.activity = { thoughts: 0, reads: 0, writes: 0, tools: 0, commands: 0, errors: 0 };
    this.trace = [];
    this.streaming = false;

    if (this.screen) {
      this.screen.onResize = () => {
        this.requestRender();
      };
    }
  }

  /* -- output routing -- */
  addPaneLine(text, tone = 'info', type = 'content') {
    this.pane.push({ text: stripAnsi(String(text ?? '')).replace(/\t/g, '  '), tone, type });
    if (this.pane.length > 10000) this.pane = this.pane.slice(-5000);
    if (this.followMode) this.scrollOffset = 0;
    else this.newLines += 1;
  }

  printLines(lines, options = {}) {
    const tone = options.tone || 'info';
    const type = options.type || 'content';
    for (const line of Array.isArray(lines) ? lines : [lines]) {
      for (const part of String(line).split(/\r?\n/)) this.addPaneLine(part, tone, type);
    }
    this.requestRender();
  }

  print(text) { this.printLines([text]); }

  appendOutput(text, tone = 'info', type = 'content') {
    if (this.commandPage) {
      this.commandPage.lines.push({ text: stripAnsi(String(text ?? '')).replace(/\t/g, '  '), tone, type });
      return;
    }
    this.addPaneLine(text, tone, type);
  }

  clearPane() {
    this.pane = [];
    this.scrollOffset = 0;
    this.newLines = 0;
    this.followMode = true;
  }

  /* -- views -- */
  currentView() {
    return this.viewStack[this.viewStack.length - 1];
  }

  pushView(view) {
    this.viewStack.push(view);
    this.requestRender();
    return view;
  }

  popView() {
    if (this.viewStack.length <= 1) return false;
    const popped = this.viewStack.pop();
    if (popped === this.commandPage) this.commandPage = null;
    this.requestRender();
    return true;
  }

  computePalette() {
    const view = this.currentView();
    if (this.modal || view.type !== 'prompt') return null;
    const text = this.inputText;
    if (!text.startsWith('/') || /\s/.test(text)) return null;
    const query = text.slice(1).toLowerCase();
    const filtered = filterCommands(query);
    const selected = Math.max(0, Math.min(this.paletteSelected, Math.max(0, filtered.length - 1)));
    return { items: COMMANDS, filtered, query, selected };
  }

  helpFiltered(view) {
    return filterCommands(view.query || '');
  }

  get mode() {
    if (this.modal) return this.modal.type;
    const view = this.currentView();
    if (view.type === 'prompt') return this.computePalette() ? 'palette' : 'input';
    return view.type;
  }

  get interaction() {
    if (!this.modal) return null;
    return { type: this.modal.type, flow: this.modal.flow || null, step: this.modal.step || null };
  }

  filteredSelectItems(modal) {
    const items = modal?.items || [];
    if (!modal?.filterable) return items;
    const q = String(modal.query || '').trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const haystack = `${item.id || ''} ${item.label || ''} ${item.description || ''} ${item.searchText || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  }

  get palette() {
    return this.computePalette();
  }

  setInput(text) {
    this.inputText = String(text ?? '');
    this.cursor = this.inputText.length;
    this.paletteSelected = 0;
    this.requestRender();
  }

  openPalette() {
    if (!this.inputText.startsWith('/')) this.setInput('/');
    else this.requestRender();
  }

  filterPalette() {
    this.requestRender();
  }

  filterHelp() {
    const view = this.currentView();
    if (view.type !== 'help') return;
    const raw = this.inputText.startsWith('?') ? this.inputText.slice(1) : this.inputText;
    view.query = raw;
    view.selected = 0;
    this.requestRender();
  }

  cancelOverlay() {
    if (this.modal) return this.cancelModal();
    if (this.currentView().type !== 'prompt') return this.popView();
    if (this.inputText) { this.clearInput(); return true; }
    return false;
  }

  openHelp(query = '') {
    const top = this.currentView();
    if (top.type === 'help') {
      top.query = String(query || '');
      top.selected = 0;
      this.requestRender();
      return;
    }
    this.pushView({ type: 'help', query: String(query || ''), selected: 0, items: COMMANDS });
  }

  toggleMode() {
    const next = getShellMode() === MODE_PLAN ? MODE_BUILD : MODE_PLAN;
    setShellMode(next);
    this.ui.setStatus(`Switched to ${next === MODE_PLAN ? 'Plan' : 'Build'} mode.`, 'info');
    this.requestRender();
  }

  /* -- rendering lifecycle -- */
  requestRender() {
    if (this.exitRequested) return;
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderScheduled = false;
      try {
        this.render();
      } catch (err) {
        this.handleRenderFailure(err);
      }
    }, RENDER_INTERVAL_MS);
  }

  handleRenderFailure(err) {
    this.lastRenderError = err;
    try { this.screen.restore(); } catch {}
    this.ui.statusText = `Render error: ${err?.message || err}`;
    this.ui.statusTone = 'error';
    this.requestExit(1);
  }

  render() {
    try {
      this.renderFrame();
    } catch (err) {
      this.handleRenderFailure(err);
    }
  }

  layoutForSize() {
    const columns = Math.max(1, Math.floor(this.screen.size.columns) || 1);
    const rows = Math.max(1, Math.floor(this.screen.size.rows) || 1);
    let bodyTop = 1;
    let bodyBottom = Math.max(0, rows - 1);
    let inputRow = -1;
    let inputTop = -1;
    let inputBottom = -1;
    let statusRow = -1;
    if (rows >= 8) {
      inputTop = rows - 4;
      inputRow = rows - 3;
      inputBottom = rows - 2;
      statusRow = rows - 1;
      bodyTop = 1;
      bodyBottom = rows - 5;
    } else if (rows >= 4) {
      inputRow = rows - 2;
      statusRow = rows - 1;
      bodyTop = 1;
      bodyBottom = rows - 3;
    } else if (rows >= 2) {
      inputRow = rows - 1;
      bodyTop = 1;
      bodyBottom = rows - 2;
    } else {
      bodyTop = 1;
      bodyBottom = 0;
    }
    const bodyRows = Math.max(0, bodyBottom - bodyTop + 1);
    const margin = columns >= 40 ? 2 : columns >= 20 ? 1 : 0;
    return {
      columns, rows, bodyTop, bodyBottom, bodyRows,
      inputTop, inputRow, inputBottom, statusRow, margin,
      bodyWidth: Math.max(1, columns - margin * 2),
    };
  }

  currentLayout() {
    try { this.screen.refreshSize?.(); } catch {}
    return this.layoutForSize();
  }

  renderFrame() {
    try { this.screen.refreshSize?.(); } catch {}
    const layout = this.layoutForSize();
    this.screen.clear();

    if (layout.rows >= 1) this.renderHeader(layout);

    const modal = this.modal;
    const view = this.currentView();
    let inputSpec = null;
    let statusSpec = null;

    if (modal) {
      this.renderModal(modal, layout);
      inputSpec = this.modalInputSpec(modal);
      statusSpec = this.modalStatusSpec(modal, layout);
    } else if (view.type === 'page') {
      this.renderPageView(view, layout);
      inputSpec = { editable: false, prompt: '› ', display: 'Esc back', accent: 'gray', promptStyle: { dim: true }, valueStyle: { dim: true } };
      statusSpec = {
        left: '↑/↓ scroll · PgUp/PgDn page · Esc back',
        right: this.pageIndicator(view, layout),
        style: { dim: true },
      };
    } else if (view.type === 'help') {
      this.renderHelpView(view, layout);
      inputSpec = { editable: true, prompt: '? ', value: view.query || '', cursor: [...(view.query || '')].length, accent: 'cyan', promptStyle: { dim: true } };
      statusSpec = {
        left: 'type to filter · ↑/↓ navigate · Enter insert · Esc back',
        right: `${this.helpFiltered(view).length} command(s)`,
        style: { dim: true },
      };
    } else if (view.type === 'trace') {
      this.renderTraceView(view, layout);
      inputSpec = { editable: false, prompt: '› ', display: 'Trace — Esc back', accent: 'gray', promptStyle: { dim: true }, valueStyle: { dim: true } };
      statusSpec = {
        left: '↑/↓ navigate · Esc back',
        right: `${this.trace.length} step(s)`,
        style: { dim: true },
      };
    } else {
      const palette = this.computePalette();
      if (palette) {
        this.renderPalette(layout, palette);
      } else if (this.pane.length === 0 && !this.activeSession) {
        this.renderWelcome(layout);
      } else {
        this.renderTranscript(layout);
      }
      inputSpec = {
        editable: true,
        prompt: '> ',
        value: this.inputText,
        cursor: this.cursor,
        accent: palette ? 'cyan' : 'blue',
        promptStyle: { dim: true },
      };
      if (palette) {
        statusSpec = {
          left: '↑/↓ navigate · Tab complete · Enter run · Esc close',
          right: `${palette.filtered.length} command(s)`,
          style: { dim: true },
        };
      } else {
        statusSpec = this.promptStatusSpec(layout);
      }
    }

    const cursorCol = this.renderInputRow(layout, inputSpec);
    this.renderStatusLine(layout, statusSpec);
    const cursor = cursorCol !== null && layout.inputRow >= 0
      ? { row: layout.inputRow, col: cursorCol, visible: true }
      : null;
    this.screen.present(cursor);
  }

  renderHeader(layout) {
    const total = layout.columns;
    if (total <= 0 || layout.rows <= 0) return;
    const st = this.cachedSettings || {};
    const modeText = getShellMode() === MODE_PLAN ? 'Plan' : 'Build';
    const rightParts = [modeText];
    if (st.activeAgent) rightParts.push(String(st.activeAgent));
    rightParts.push(st.defaultModel ? fitText(st.defaultModel, 24) : 'no model');
    rightParts.push(st.variant || 'default');
    const rightFull = rightParts.join(' · ');
    const leftFull = `Goke · PAXI AI Studio v${VERSION}`;

    if (total <= 6) {
      this.screen.put(0, 0, fitText('Goke', total), { bold: true }, total);
      return;
    }

    let left = leftFull;
    let right = rightFull;
    let leftW = visibleWidth(left);
    let rightW = visibleWidth(right);
    if (leftW + 1 + rightW > total) {
      const maxRight = Math.max(0, Math.min(rightW, Math.floor((total - 1) / 2)));
      right = maxRight > 0 ? fitText(right, maxRight) : '';
      rightW = visibleWidth(right);
      const maxLeft = Math.max(0, total - rightW - (rightW > 0 ? 1 : 0));
      left = fitText(left, maxLeft);
      leftW = visibleWidth(left);
    }

    if (left.startsWith('Goke')) {
      const gokeW = Math.min(4, leftW);
      if (gokeW > 0) this.screen.put(0, 0, left.slice(0, gokeW), { bold: true }, gokeW);
      if (left.length > 4 && leftW > 4) this.screen.put(0, 4, left.slice(4), { dim: true }, leftW - 4);
    } else if (leftW > 0) {
      this.screen.put(0, 0, left, { bold: true }, leftW);
    }

    if (rightW > 0 && leftW + rightW <= total) {
      const rx = total - rightW;
      this.screen.put(0, rx, right, { dim: true }, rightW);
    }
  }

  renderInputRow(layout, spec) {
    if (layout.inputRow < 0 || layout.inputRow >= layout.rows) return null;
    const columns = layout.columns;
    const row = layout.inputRow;
    if (layout.inputTop >= 0 && layout.inputTop < layout.rows) {
      this.screen.put(layout.inputTop, 0, fitText(boxBorder(columns, 'top'), columns), { dim: true }, columns);
    }
    if (layout.inputBottom >= 0 && layout.inputBottom < layout.rows) {
      this.screen.put(layout.inputBottom, 0, fitText(boxBorder(columns, 'bottom'), columns), { dim: true }, columns);
    }
    const accent = spec?.accent || 'blue';
    this.screen.put(row, 0, '│', { fg: accent, bold: true }, 1);
    if (columns > 1) this.screen.put(row, 1, ' ', null, 1);
    if (columns > 1) this.screen.put(row, columns - 1, '│', { fg: accent, bold: true }, 1);

    const prompt = spec?.prompt || '> ';
    const promptW = visibleWidth(prompt);
    this.screen.put(row, 2, prompt, spec?.promptStyle || { dim: true }, Math.max(0, columns - 2));
    const valueStart = 2 + promptW;
    const maxVal = Math.max(0, columns - valueStart - 2);
    const raw = String(spec?.value ?? spec?.display ?? '');
    const chars = [...raw];
    const editable = Boolean(spec?.editable);
    const cursorIdx = editable ? Math.max(0, Math.min(chars.length, Math.floor(spec?.cursor ?? chars.length))) : 0;
    let start = 0;
    if (editable && maxVal > 0 && cursorIdx >= maxVal) start = cursorIdx - maxVal + 1;
    const shown = editable
      ? chars.slice(start, start + maxVal).join('')
      : fitText(raw, maxVal);
    if (maxVal > 0) this.screen.put(row, valueStart, shown, spec?.valueStyle || null, maxVal);
    if (!editable || columns <= 0) return null;
    return Math.max(0, Math.min(Math.max(0, columns - 2), valueStart + (cursorIdx - start)));
  }

  renderStatusLine(layout, spec) {
    if (!spec || layout.statusRow < 0 || layout.statusRow >= layout.rows) return;
    const total = layout.columns;
    const row = layout.statusRow;
    let left = stripAnsi(spec.left || '');
    let right = stripAnsi(spec.right || '');
    let lw = visibleWidth(left);
    let rw = visibleWidth(right);
    if (lw + rw + 2 > total) {
      const maxRight = Math.max(0, Math.min(rw, Math.floor((total - 1) / 2)));
      right = maxRight > 0 ? fitText(right, maxRight) : '';
      rw = visibleWidth(right);
      const maxLeft = Math.max(0, total - rw - (rw > 0 ? 1 : 0));
      left = fitText(left, maxLeft);
      lw = visibleWidth(left);
    }
    if (lw > 0) this.screen.put(row, 0, left, spec.style || null, lw);
    if (rw > 0 && lw + rw <= total) {
      this.screen.put(row, total - rw, right, spec.style || null, rw);
    }
  }

  promptStatusSpec() {
    const stdoutStyle = this.statusText
      ? (this.statusTone === 'error' ? { fg: 'red' } : this.statusTone === 'warning' ? { fg: 'yellow' } : this.statusTone === 'success' ? { fg: 'green' } : null)
      : null;
    let left;
    if (this.statusText) left = this.statusText;
    else if (this.streaming) left = '███░░░ streaming';
    else left = 'esc interrupt';
    const bytes = this.pane.reduce((sum, line) => sum + Buffer.byteLength(line.text, 'utf8'), 0);
    const tokens = Math.max(1, Math.ceil(bytes / 4));
    const contextWindow = 128000;
    const pct = Math.min(100, Math.round((tokens / contextWindow) * 100));
    return {
      left,
      right: `${tokens.toLocaleString()} (${pct}%)`,
      style: stdoutStyle || (this.streaming ? { fg: 'yellow' } : { dim: true }),
    };
  }

  /* -- view renderers -- */
  writeBodyLine(layout, row, text, style = null) {
    if (row < layout.bodyTop || row > layout.bodyBottom) return;
    this.screen.put(row, layout.margin, fitText(text, layout.bodyWidth), style, layout.bodyWidth);
  }

  renderWelcome(layout) {
    if (layout.bodyRows <= 0) return;
    const st = this.cachedSettings || {};
    const modeText = getShellMode() === MODE_PLAN ? 'Plan' : 'Build';
    const modelText = st.defaultModel ? fitText(st.defaultModel, 24) : 'no model';
    const lines = [
      { text: 'Goke', style: { bold: true } },
      { text: `PAXI AI Studio v${VERSION} · ${modeText} · ${modelText}`, style: { dim: true } },
      { text: '', style: null },
      { text: 'Type / for commands', style: { dim: true } },
    ];
    let visible = lines;
    if (layout.bodyRows < visible.length) {
      visible = visible.filter((line) => line.text !== '');
      if (layout.bodyRows < visible.length) visible = visible.slice(0, layout.bodyRows);
    }
    const start = layout.bodyTop + Math.max(0, Math.floor((layout.bodyRows - visible.length) / 2));
    const width = layout.bodyWidth;
    visible.forEach((line, index) => {
      const row = start + index;
      if (row < layout.bodyTop || row > layout.bodyBottom) return;
      const text = fitText(line.text, width);
      const pad = Math.max(0, Math.floor((width - visibleWidth(text)) / 2));
      this.screen.put(row, layout.margin + pad, text, line.style, Math.max(0, width - pad));
    });
  }

  renderTranscript(layout) {
    const rows = layout.bodyRows;
    if (rows <= 0) return;
    const total = this.pane.length;
    if (this.followMode) this.scrollOffset = 0;
    const offset = Math.max(0, Math.min(this.scrollOffset, Math.max(0, total - 1)));
    const end = Math.max(0, total - offset);
    const start = Math.max(0, end - rows);
    const visible = this.pane.slice(start, end);
    for (let i = 0; i < rows; i += 1) {
      const line = visible[i];
      if (!line) continue;
      const style = toneStyle(line.tone) || (line.type === 'activity-summary' ? { dim: true } : null);
      this.writeBodyLine(layout, layout.bodyTop + i, line.text, style);
    }
    if (!this.followMode && this.newLines > 0 && rows > 0) {
      const hint = `↓ ${this.newLines} new lines — Ctrl+End to follow`;
      this.writeBodyLine(layout, layout.bodyBottom, hint, { dim: true });
    }
  }

  renderPalette(layout, palette) {
    if (layout.bodyRows <= 0) return;
    const title = palette.query ? `Commands — ${palette.query}` : 'Commands';
    this.writeBodyLine(layout, layout.bodyTop, title, { bold: true });
    const contentRows = layout.bodyRows - 1;
    if (contentRows <= 0) return;
    const width = layout.bodyWidth;
    const filtered = palette.filtered;
    if (!filtered.length) {
      this.writeBodyLine(layout, layout.bodyTop + 1, 'No matching commands', { dim: true });
      return;
    }
    const narrow = layout.columns < 60 && contentRows >= 4;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor(contentRows / rowsPerItem));
    const selected = palette.selected;
    let viewStart = 0;
    if (selected >= available) viewStart = selected - available + 1;

    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) break;
      const isSelected = idx === selected;
      const row = layout.bodyTop + 1 + i * rowsPerItem;
      if (row > layout.bodyBottom) break;
      const x = layout.margin;
      if (isSelected) this.screen.fill(row, x, ' ', width, { inverse: true });
      const style = isSelected ? { inverse: true, bold: true } : null;
      const descStyle = isSelected ? { inverse: true } : { dim: true };
      const name = `/${item.name}`;
      const alias = item.aliases?.length ? ` (${item.aliases.map((a) => `/${a}`).join(', ')})` : '';
      if (rowsPerItem === 2) {
        const marker = isSelected ? '▸ ' : '  ';
        this.screen.put(row, x, fitText(`${marker}${name}${alias}`, width), style, width);
        const descRow = row + 1;
        if (descRow <= layout.bodyBottom) {
          if (isSelected) this.screen.fill(descRow, x, ' ', width, { inverse: true });
          this.screen.put(descRow, x, fitText(`  ${item.description || ''}`, width), descStyle, width);
        }
      } else {
        const prefix = isSelected ? '▸ ' : '  ';
        const nameW = Math.max(2, Math.min(Math.floor(width / 2), 30));
        this.screen.put(row, x, prefix, style, 2);
        this.screen.put(row, x + 2, fitText(`${name}${alias}`, Math.max(0, nameW - 2)), style, Math.max(0, nameW - 2));
        const descX = x + nameW + 2;
        const descMax = Math.max(0, layout.columns - layout.margin - descX);
        if (descMax > 0) this.screen.put(row, descX, fitText(item.description || '', descMax), descStyle, descMax);
      }
    }
  }

  renderHelpView(view, layout) {
    if (layout.bodyRows <= 0) return;
    const filtered = this.helpFiltered(view);
    view.selected = Math.max(0, Math.min(view.selected || 0, Math.max(0, filtered.length - 1)));
    const title = view.query ? `Help — "${view.query}"` : 'Help';
    this.writeBodyLine(layout, layout.bodyTop, title, { bold: true });
    const contentRows = layout.bodyRows - 1;
    if (contentRows <= 0) return;
    if (!filtered.length) {
      this.writeBodyLine(layout, layout.bodyTop + 1, 'No matching commands — Esc to go back', { dim: true });
      return;
    }
    const width = layout.bodyWidth;
    const narrow = layout.columns < 60 && contentRows >= 4;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor(contentRows / rowsPerItem));
    const selected = view.selected;
    let viewStart = 0;
    if (selected >= available) viewStart = selected - available + 1;
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) break;
      const isSelected = idx === selected;
      const row = layout.bodyTop + 1 + i * rowsPerItem;
      if (row > layout.bodyBottom) break;
      const x = layout.margin;
      if (isSelected) this.screen.fill(row, x, ' ', width, { inverse: true });
      const style = isSelected ? { inverse: true, bold: true } : null;
      const descStyle = isSelected ? { inverse: true } : { dim: true };
      const marker = isSelected ? '▸ ' : '  ';
      const name = `/${item.name}`;
      const alias = item.aliases?.length ? ` (${item.aliases.map((a) => `/${a}`).join(', ')})` : '';
      if (rowsPerItem === 2) {
        this.screen.put(row, x, fitText(`${marker}${name}${alias}`, width), style, width);
        const descRow = row + 1;
        if (descRow <= layout.bodyBottom) {
          if (isSelected) this.screen.fill(descRow, x, ' ', width, { inverse: true });
          this.screen.put(descRow, x, fitText(`  ${item.description || ''}`, width), descStyle, width);
        }
      } else {
        const nameW = Math.max(2, Math.min(Math.floor(width / 2), 30));
        this.screen.put(row, x, marker, style, 2);
        this.screen.put(row, x + 2, fitText(name, Math.max(0, nameW - 2)), style, Math.max(0, nameW - 2));
        const descX = x + nameW + 2;
        const descMax = Math.max(0, layout.columns - layout.margin - descX);
        if (descMax > 0) this.screen.put(row, descX, fitText(item.description || '', descMax), descStyle, descMax);
      }
    }
  }

  renderTraceView(view, layout) {
    if (layout.bodyRows <= 0) return;
    this.writeBodyLine(layout, layout.bodyTop, 'Trace', { bold: true });
    const contentRows = layout.bodyRows - 1;
    if (contentRows <= 0) return;
    if (!this.trace.length) {
      this.writeBodyLine(layout, layout.bodyTop + 1, 'No activity recorded yet — Esc to go back', { dim: true });
      return;
    }
    view.selected = Math.max(0, Math.min(view.selected || 0, this.trace.length - 1));
    const width = layout.bodyWidth;
    const narrow = layout.columns < 60 && contentRows >= 4;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor(contentRows / rowsPerItem));
    const selected = view.selected;
    let viewStart = 0;
    if (selected >= available) viewStart = selected - available + 1;
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const step = this.trace[idx];
      if (!step) break;
      const row = layout.bodyTop + 1 + i * rowsPerItem;
      if (row > layout.bodyBottom) break;
      const x = layout.margin;
      const isSelected = idx === selected;
      if (isSelected) this.screen.fill(row, x, ' ', width, { inverse: true });
      const baseStyle = isSelected ? { inverse: true } : null;
      const statusColor = step.status === 'done' ? 'green' : step.status === 'failed' ? 'red' : 'yellow';
      const dur = step.durationMs !== undefined ? ` ${step.durationMs}ms` : '';
      const text = `  ${step.kind || ''} ${step.name || '—'} ${step.status || ''}${dur}${step.error ? ` · ${step.error}` : ''}`;
      this.screen.put(row, x, fitText(text, width), baseStyle, width);
      if (narrow && step.error && row + 1 <= layout.bodyBottom) {
        const descRow = row + 1;
        if (isSelected) this.screen.fill(descRow, x, ' ', width, { inverse: true });
        this.screen.put(descRow, x, fitText(`    ↳ ${step.error}`, width), isSelected ? { inverse: true } : { fg: 'red' }, width);
      }
      if (isSelected && !narrow) {
        // Re-tint the selected row's status word using a simple overlay is not needed; selection bar is enough.
        void statusColor;
      }
    }
  }

  renderPageView(view, layout) {
    if (layout.bodyRows <= 0) return;
    const title = view.title || 'Output';
    const running = view.running ? ' · running…' : '';
    this.writeBodyLine(layout, layout.bodyTop, `${title}${running}`, { bold: true });
    const contentRows = layout.bodyRows - 1;
    if (contentRows <= 0) return;
    const total = view.lines.length;
    const maxTop = Math.max(0, total - contentRows);
    if (view.follow) view.scrollTop = maxTop;
    view.scrollTop = Math.max(0, Math.min(view.scrollTop || 0, maxTop));
    if (total === 0) {
      this.writeBodyLine(layout, layout.bodyTop + 1, view.running ? 'Running…' : '(no output)', { dim: true });
      return;
    }
    const start = view.scrollTop;
    for (let i = 0; i < contentRows; i += 1) {
      const line = view.lines[start + i];
      if (!line) continue;
      const style = toneStyle(line.tone);
      this.writeBodyLine(layout, layout.bodyTop + 1 + i, line.text, style);
    }
  }

  pageIndicator(view, layout) {
    const total = view.lines.length;
    if (!total) return '';
    const contentRows = Math.max(1, layout.bodyRows - 1);
    const start = Math.max(0, Math.min(view.scrollTop || 0, Math.max(0, total - contentRows)));
    const end = Math.min(total, start + contentRows);
    return `${start + 1}–${end}/${total}`;
  }

  renderModal(modal, layout) {
    if (layout.bodyRows <= 0) return;
    const width = layout.bodyWidth;
    let row = layout.bodyTop;
    const write = (text, style = null) => {
      if (row > layout.bodyBottom) return;
      this.screen.put(row, layout.margin, fitText(text, width), style, width);
      row += 1;
    };
    if (modal.type === 'select') {
      write(modal.title || 'Select', { bold: true });
      if (modal.description) {
        for (const line of String(modal.description).split(/\r?\n/)) write(line, null);
      }
      for (const line of modal.descriptionLines || []) write(line, { dim: true });
      if (modal.filterable) {
        const query = String(modal.query || '');
        write(`Filter: ${query || '(type to filter)'}`, query ? { fg: 'cyan' } : { dim: true });
      }
      if (modal.notice) write(String(modal.notice), { fg: 'yellow' });
      if (modal.error) write(String(modal.error), { fg: 'red' });
      if (row <= layout.bodyBottom) row += 1;
      const items = this.filteredSelectItems(modal);
      const available = Math.max(0, layout.bodyBottom - row + 1);
      if (!items.length) {
        write(modal.emptyText || 'No options', { dim: true });
        return;
      }
      const selected = Math.max(0, Math.min(modal.selected || 0, items.length - 1));
      modal.selected = selected;
      let start = 0;
      if (selected >= available) start = selected - available + 1;
      for (let i = 0; i < available; i += 1) {
        const idx = start + i;
        const item = items[idx];
        if (!item) break;
        const r = row + i;
        const isSelected = idx === selected;
        if (isSelected) this.screen.fill(r, layout.margin, ' ', width, { inverse: true });
        const label = `${modal.filterable ? '' : `${idx + 1}. `}${item.label || item.id || ''}${item.description ? ` — ${item.description}` : ''}`;
        this.screen.put(r, layout.margin, fitText(label, width), isSelected ? { inverse: true, bold: true } : null, width);
      }
      return;
    }

    if (modal.title) write(modal.title, { bold: true });
    if (modal.type === 'confirm' && modal.message) {
      for (const line of String(modal.message).split(/\r?\n/)) write(line, null);
    }
    if (modal.description) {
      for (const line of String(modal.description).split(/\r?\n/)) write(line, null);
    }
    if (modal.error) write(modal.error, { fg: 'red' });
  }

  modalInputSpec(modal) {
    if (modal.type === 'select') {
      const items = this.filteredSelectItems(modal);
      const count = items.length;
      const total = (modal.items || []).length;
      const current = count ? `${Math.min(count, (modal.selected || 0) + 1)}/${count}${total !== count ? ` (of ${total})` : ''}` : (total ? 'no matches' : 'no options');
      return { editable: false, prompt: '› ', display: current, accent: 'cyan', promptStyle: { dim: true }, valueStyle: { dim: true } };
    }
    if (modal.type === 'secret') {
      const masked = '*'.repeat([...String(modal.value || '')].length);
      return { editable: true, prompt: '> ', value: masked, cursor: modal.cursor || 0, accent: 'magenta', promptStyle: { dim: true } };
    }
    return {
      editable: true,
      prompt: '> ',
      value: modal.value || '',
      cursor: modal.cursor || 0,
      accent: modal.type === 'confirm' ? 'yellow' : 'blue',
      promptStyle: { dim: true },
    };
  }

  modalStatusSpec(modal, layout) {
    if (modal.type === 'select') {
      const items = this.filteredSelectItems(modal);
      const count = items.length;
      const current = count ? `${Math.min(count, (modal.selected || 0) + 1)}/${count}` : '';
      const hint = modal.filterable
        ? '↑/↓ navigate · type to filter · Enter select · Esc cancel'
        : '↑/↓ navigate · Enter select · 1–9 quick pick · Esc cancel';
      return { left: hint, right: current, style: { dim: true } };
    }
    if (modal.type === 'confirm') return { left: 'Type the requested confirmation and press Enter · Esc cancel', right: '', style: { dim: true } };
    if (modal.type === 'secret') return { left: 'Enter submit · Esc cancel (input hidden)', right: '', style: { dim: true } };
    return { left: 'Enter submit · Esc cancel', right: '', style: { dim: true } };
  }

  /* -- modal API -- */
  runPrompt(options = {}) {
    return new Promise((resolve) => {
      if (this.modal) { resolve(null); return; }
      const initial = String(options.initialValue || '');
      this.modal = {
        type: 'prompt',
        title: options.title || '',
        description: options.description || '',
        label: options.label || '> ',
        value: initial,
        cursor: initial.length,
        validate: options.validate,
        allowEmpty: Boolean(options.allowEmpty),
        flow: options.flow || null,
        step: options.step || null,
        error: '',
        resolve,
      };
      this.requestRender();
    });
  }

  runConfirm(options = {}) {
    const isString = typeof options === 'string';
    const message = isString ? options : String(options.message || options.title || 'Confirm');
    const title = isString ? 'Confirm' : String(options.title || 'Confirm');
    const description = isString ? '' : String(options.description || '');
    const flow = isString ? null : options.flow || null;
    const step = isString ? null : options.step || null;
    return new Promise((resolve) => {
      if (this.modal) { resolve(null); return; }
      this.modal = { type: 'confirm', title, message, description, value: '', cursor: 0, error: '', flow, step, resolve };
      this.requestRender();
    });
  }

  runSecret(labelOrOptions = {}) {
    const options = typeof labelOrOptions === 'string' ? { description: labelOrOptions } : labelOrOptions;
    const initial = String(options.initialValue || '');
    return new Promise((resolve) => {
      if (this.modal) { resolve(null); return; }
      this.modal = {
        type: 'secret',
        title: options.title || 'Enter secret',
        description: String(options.description || ''),
        value: initial,
        cursor: initial.length,
        validate: options.validate,
        error: '',
        flow: options.flow || null,
        step: options.step || null,
        resolve,
      };
      this.requestRender();
    });
  }

  runSelect(options = {}) {
    return new Promise((resolve) => {
      if (this.modal) { resolve(null); return; }
      this.modal = {
        type: 'select',
        title: options.title || 'Select',
        description: options.description || '',
        descriptionLines: options.descriptionLines || [],
        items: Array.isArray(options.items) ? options.items : [],
        selected: 0,
        filterable: Boolean(options.filterable),
        query: '',
        notice: '',
        emptyText: options.emptyText || 'No options',
        onKey: typeof options.onKey === 'function' ? options.onKey : null,
        flow: options.flow || null,
        step: options.step || null,
        resolve,
      };
      this.requestRender();
    });
  }

  finishModal(modal, value) {
    if (this.modal !== modal) return;
    this.modal = null;
    this.requestRender();
    try { modal.resolve?.(value); } catch {}
  }

  cancelModal() {
    if (!this.modal) return false;
    this.finishModal(this.modal, null);
    return true;
  }

  editTextTarget(owner, event) {
    const { name, char } = event;
    const value = owner.value || '';
    const cursor = Math.max(0, Math.min(owner.cursor || 0, value.length));
    if (name === 'char' && char) {
      const insert = sanitizeInputText(char);
      owner.value = value.slice(0, cursor) + insert + value.slice(cursor);
      owner.cursor = cursor + insert.length;
      return true;
    }
    if (name === 'backspace') {
      if (cursor <= 0) return true;
      owner.value = value.slice(0, cursor - 1) + value.slice(cursor);
      owner.cursor = cursor - 1;
      return true;
    }
    if (name === 'delete') {
      owner.value = value.slice(0, cursor) + value.slice(cursor + 1);
      owner.cursor = cursor;
      return true;
    }
    if (name === 'arrow-left') { owner.cursor = Math.max(0, cursor - 1); return true; }
    if (name === 'arrow-right') { owner.cursor = Math.min(value.length, cursor + 1); return true; }
    if (name === 'home' || name === 'ctrl-a') { owner.cursor = 0; return true; }
    if (name === 'end' || name === 'ctrl-e') { owner.cursor = value.length; return true; }
    if (name === 'ctrl-u') { owner.value = value.slice(cursor); owner.cursor = 0; return true; }
    if (name === 'ctrl-k') { owner.value = value.slice(0, cursor); return true; }
    if (name === 'ctrl-w') {
      const before = value.slice(0, cursor).replace(/\s+$/, '');
      const lastSpace = before.lastIndexOf(' ');
      const start = lastSpace === -1 ? 0 : lastSpace + 1;
      owner.value = value.slice(0, start) + value.slice(cursor);
      owner.cursor = start;
      return true;
    }
    return false;
  }

  async handleModalKey(event) {
    const modal = this.modal;
    if (!modal) return;
    if (modal.type === 'select') {
      if (typeof modal.onKey === 'function') {
        try {
          const handled = await modal.onKey(event, modal, this);
          if (handled) return;
        } catch (err) {
          modal.error = err?.message || String(err);
          this.requestRender();
          return;
        }
      }
      if (event.type === 'paste') {
        if (modal.filterable) {
          modal.query = (modal.query || '') + sanitizeInputText(event.text || '');
          modal.selected = 0;
          this.requestRender();
        }
        return;
      }
      if (event.type !== 'key') return;
      const { name, char } = event;
      if (modal.filterable && name === 'char' && char) {
        modal.query = (modal.query || '') + sanitizeInputText(char);
        modal.selected = 0;
        this.requestRender();
        return;
      }
      if (modal.filterable && (name === 'backspace' || name === 'delete')) {
        const chars = [...(modal.query || '')];
        if (chars.length) chars.pop();
        modal.query = chars.join('');
        modal.selected = 0;
        this.requestRender();
        return;
      }
      if (modal.filterable && name === 'ctrl-u') {
        modal.query = '';
        modal.selected = 0;
        this.requestRender();
        return;
      }
      const items = this.filteredSelectItems(modal);
      if (name === 'arrow-up') { modal.selected = Math.max(0, (modal.selected || 0) - 1); this.requestRender(); return; }
      if (name === 'arrow-down') { modal.selected = Math.min(Math.max(0, items.length - 1), (modal.selected || 0) + 1); this.requestRender(); return; }
      if (name === 'pageup') { modal.selected = Math.max(0, (modal.selected || 0) - 8); this.requestRender(); return; }
      if (name === 'pagedown') { modal.selected = Math.min(Math.max(0, items.length - 1), (modal.selected || 0) + 8); this.requestRender(); return; }
      if (name === 'home') { modal.selected = 0; this.requestRender(); return; }
      if (name === 'end') { modal.selected = Math.max(0, items.length - 1); this.requestRender(); return; }
      if (name === 'enter') {
        const item = items[modal.selected || 0];
        this.finishModal(modal, item ? item.id : null);
        return;
      }
      if (name === 'escape') { this.finishModal(modal, null); return; }
      if (!modal.filterable && name === 'char' && char) {
        const n = Number(char);
        if (Number.isInteger(n) && n >= 1 && n <= items.length) {
          this.finishModal(modal, items[n - 1].id);
        }
      }
      return;
    }

    if (event.type === 'paste') {
      const rawPaste = String(event.text || '');
      if (modal.type === 'secret' && (/[\r\n]/.test(rawPaste) || /\bcurl\b|(?:^|\s)-H(?:\s|$)|--header/i.test(rawPaste))) {
        modal.error = 'Secret input must be a single line and must not contain a curl command or headers.';
        this.requestRender();
        return;
      }
      const insert = sanitizeInputText(rawPaste);
      const cursor = Math.max(0, Math.min(modal.cursor || 0, (modal.value || '').length));
      modal.value = (modal.value || '').slice(0, cursor) + insert + (modal.value || '').slice(cursor);
      modal.cursor = cursor + insert.length;
      modal.error = '';
      this.requestRender();
      return;
    }
    if (event.type !== 'key') return;
    if (event.name === 'escape') { this.finishModal(modal, null); return; }
    if (event.name === 'enter') {
      const value = modal.value || '';
      if ((modal.type === 'prompt' || modal.type === 'secret') && typeof modal.validate === 'function') {
        try {
          const checked = modal.validate(value);
          if (checked === false || (checked && checked.ok === false)) {
            modal.error = checked?.error || 'Invalid value.';
            this.requestRender();
            return;
          }
          const finalValue = checked && checked.value !== undefined ? checked.value : value;
          if (modal.type === 'secret') { this.finishModal(modal, finalValue || null); return; }
          this.finishModal(modal, finalValue || (modal.allowEmpty ? '' : null));
          return;
        } catch (err) {
          modal.error = err?.message || 'Invalid value.';
          this.requestRender();
          return;
        }
      }
      if (modal.type === 'confirm') { this.finishModal(modal, value.trim()); return; }
      if (modal.type === 'secret') { this.finishModal(modal, value || null); return; }
      this.finishModal(modal, value || (modal.allowEmpty ? '' : null));
      return;
    }
    if (this.editTextTarget(modal, event)) {
      modal.error = '';
      this.requestRender();
    }
  }

  /* -- key handling -- */
  async handleKey(event) {
    if (!event || this.exitRequested) return;
    if (event.type === 'key' && event.name === 'ctrl-c') {
      if (this.modal) { this.cancelModal(); return; }
      if (this.currentView().type !== 'prompt') { this.popView(); return; }
      if (this.computePalette()) { this.clearInput(); return; }
      if (this.inputText) { this.clearInput(); this.ui.setStatus('Input cancelled.', 'info'); return; }
      this.requestExit(0);
      return;
    }
    if (event.type === 'key' && event.name === 'escape') {
      if (this.modal) { this.cancelModal(); return; }
      if (this.currentView().type !== 'prompt') { this.popView(); return; }
      if (this.computePalette()) { this.clearInput(); return; }
      if (this.inputText) { this.clearInput(); return; }
      this.ui.setStatus('Press Ctrl+C again or /exit to leave AI Studio.', 'info');
      return;
    }
    if (this.modal) { await this.handleModalKey(event); return; }
    const view = this.currentView();
    if (view.type === 'page') { this.handlePageKey(event, view); return; }
    if (view.type === 'help') { this.handleHelpKey(event, view); return; }
    if (view.type === 'trace') { this.handleTraceKey(event, view); return; }
    if (this.computePalette()) { this.handlePaletteKey(event); return; }
    this.handleInputKey(event);
  }

  handlePaletteKey(event) {
    if (event.type === 'paste') { this.insertText(event.text); return; }
    if (event.type !== 'key') return;
    const { name, char } = event;
    const palette = this.computePalette();
    if (!palette) { this.handleInputKey(event); return; }
    const filtered = palette.filtered;
    const maxSel = Math.max(0, filtered.length - 1);
    if (name === 'arrow-up') { this.paletteSelected = Math.max(0, palette.selected - 1); this.requestRender(); return; }
    if (name === 'arrow-down') { this.paletteSelected = Math.min(maxSel, palette.selected + 1); this.requestRender(); return; }
    if (name === 'pageup') { this.paletteSelected = Math.max(0, palette.selected - 8); this.requestRender(); return; }
    if (name === 'pagedown') { this.paletteSelected = Math.min(maxSel, palette.selected + 8); this.requestRender(); return; }
    if (name === 'tab') {
      const selected = filtered[palette.selected];
      if (selected) {
        this.inputText = `/${selected.name} `;
        this.cursor = this.inputText.length;
        this.paletteSelected = 0;
        this.requestRender();
      }
      return;
    }
    if (name === 'enter') {
      const selected = filtered[palette.selected];
      const line = selected ? `/${selected.name}` : this.inputText.trim();
      this.inputText = '';
      this.cursor = 0;
      this.paletteSelected = 0;
      if (line) {
        this.editor.historyPush(line);
        this.submitLine(line);
      }
      this.requestRender();
      return;
    }
    if (name === 'backspace' || name === 'delete' || name === 'arrow-left' || name === 'arrow-right'
      || name === 'home' || name === 'end' || name === 'ctrl-a' || name === 'ctrl-e'
      || name === 'ctrl-u' || name === 'ctrl-k' || name === 'ctrl-w'
      || (name === 'char' && char)) {
      this.editInputKey(event);
      return;
    }
  }

  editInputKey(event) {
    const { name, char } = event;
    const value = this.inputText;
    const cursor = Math.max(0, Math.min(this.cursor, value.length));
    let changed = false;
    if (name === 'char' && char) {
      const insert = sanitizeInputText(char);
      this.inputText = value.slice(0, cursor) + insert + value.slice(cursor);
      this.cursor = cursor + insert.length;
      changed = true;
    } else if (name === 'backspace') {
      if (cursor > 0) {
        this.inputText = value.slice(0, cursor - 1) + value.slice(cursor);
        this.cursor = cursor - 1;
        changed = true;
      }
    } else if (name === 'delete') {
      if (cursor < value.length) {
        this.inputText = value.slice(0, cursor) + value.slice(cursor + 1);
        changed = true;
      }
    } else if (name === 'arrow-left') {
      this.cursor = Math.max(0, cursor - 1);
    } else if (name === 'arrow-right') {
      this.cursor = Math.min(value.length, cursor + 1);
    } else if (name === 'home' || name === 'ctrl-a') {
      this.cursor = 0;
    } else if (name === 'end' || name === 'ctrl-e') {
      this.cursor = value.length;
    } else if (name === 'ctrl-u') {
      this.inputText = value.slice(cursor);
      this.cursor = 0;
      changed = true;
    } else if (name === 'ctrl-k') {
      this.inputText = value.slice(0, cursor);
      changed = true;
    } else if (name === 'ctrl-w') {
      const before = value.slice(0, cursor).replace(/\s+$/, '');
      const lastSpace = before.lastIndexOf(' ');
      const start = lastSpace === -1 ? 0 : lastSpace + 1;
      this.inputText = value.slice(0, start) + value.slice(cursor);
      this.cursor = start;
      changed = true;
    }
    if (changed) this.paletteSelected = 0;
    this.requestRender();
  }

  insertText(text) {
    const insert = sanitizeInputText(text);
    if (!insert) return;
    const cursor = Math.max(0, Math.min(this.cursor, this.inputText.length));
    this.inputText = this.inputText.slice(0, cursor) + insert + this.inputText.slice(cursor);
    this.cursor = cursor + insert.length;
    this.paletteSelected = 0;
    this.requestRender();
  }

  clearInput() {
    this.inputText = '';
    this.cursor = 0;
    this.paletteSelected = 0;
    this.requestRender();
  }

  handleInputKey(event) {
    if (event.type === 'paste') { this.insertText(event.text); return; }
    if (event.type !== 'key') return;
    const { name, char } = event;
    if (name === 'arrow-up') { this.historyNavigate(-1); return; }
    if (name === 'arrow-down') { this.historyNavigate(1); return; }
    if (name === 'ctrl-l') { this.clearPane(); this.ui.setStatus('Main pane cleared.', 'info'); return; }
    if (name === 'ctrl-r') { this.ui.setStatus('History search: use ↑↓.', 'info'); return; }
    if (name === 'ctrl-o') { this.pushView({ type: 'trace', selected: Math.max(0, this.trace.length - 1) }); return; }
    if (name === 'ctrl-end') { this.followMode = true; this.scrollOffset = 0; this.newLines = 0; this.requestRender(); return; }
    if (name === 'ctrl-d') return;
    if (name === 'pageup') { this.followMode = false; this.scrollOffset = Math.min(this.pane.length, this.scrollOffset + 10); this.requestRender(); return; }
    if (name === 'pagedown') {
      this.scrollOffset = Math.max(0, this.scrollOffset - 10);
      if (this.scrollOffset === 0) { this.followMode = true; this.newLines = 0; }
      this.requestRender();
      return;
    }
    if (name === 'tab') {
      if (this.inputText.startsWith('/')) this.completeCommand();
      else this.completeWord();
      return;
    }
    if (name === 'shift-tab') { this.toggleMode(); return; }
    if (name === 'enter') {
      const line = this.inputText.trim();
      this.inputText = '';
      this.cursor = 0;
      this.paletteSelected = 0;
      this.completion = null;
      if (line) {
        this.editor.historyPush(line);
        this.statusText = '';
        this.ui.statusText = '';
        this.submitLine(line);
      }
      this.requestRender();
      return;
    }
    if (name === 'backspace' || name === 'delete' || name === 'arrow-left' || name === 'arrow-right'
      || name === 'home' || name === 'end' || name === 'ctrl-a' || name === 'ctrl-e'
      || name === 'ctrl-u' || name === 'ctrl-k' || name === 'ctrl-w'
      || (name === 'char' && char)) {
      this.editInputKey(event);
    }
  }

  handlePageKey(event, view) {
    if (event.type !== 'key') return;
    const layout = this.currentLayout();
    const contentRows = Math.max(1, layout.bodyRows - 1);
    const maxTop = Math.max(0, view.lines.length - contentRows);
    const { name } = event;
    if (name === 'ctrl-o') { this.pushView({ type: 'trace', selected: Math.max(0, this.trace.length - 1) }); return; }
    if (name === 'arrow-up') { view.follow = false; view.scrollTop = Math.max(0, (view.scrollTop || 0) - 1); this.requestRender(); return; }
    if (name === 'arrow-down') {
      view.scrollTop = Math.min(maxTop, (view.scrollTop || 0) + 1);
      if (view.scrollTop >= maxTop) view.follow = true;
      this.requestRender();
      return;
    }
    if (name === 'pageup') { view.follow = false; view.scrollTop = Math.max(0, (view.scrollTop || 0) - contentRows); this.requestRender(); return; }
    if (name === 'pagedown') {
      view.scrollTop = Math.min(maxTop, (view.scrollTop || 0) + contentRows);
      if (view.scrollTop >= maxTop) view.follow = true;
      this.requestRender();
      return;
    }
    if (name === 'home') { view.follow = false; view.scrollTop = 0; this.requestRender(); return; }
    if (name === 'end' || name === 'ctrl-end') { view.follow = true; view.scrollTop = maxTop; this.requestRender(); }
  }

  handleHelpKey(event, view) {
    const filtered = this.helpFiltered(view);
    const maxSel = Math.max(0, filtered.length - 1);
    if (event.type === 'paste') {
      view.query = (view.query || '') + sanitizeInputText(event.text || '');
      view.selected = 0;
      this.requestRender();
      return;
    }
    if (event.type !== 'key') return;
    const { name, char } = event;
    if (name === 'arrow-up') { view.selected = Math.max(0, (view.selected || 0) - 1); this.requestRender(); return; }
    if (name === 'arrow-down') { view.selected = Math.min(maxSel, (view.selected || 0) + 1); this.requestRender(); return; }
    if (name === 'pageup') { view.selected = Math.max(0, (view.selected || 0) - 10); this.requestRender(); return; }
    if (name === 'pagedown') { view.selected = Math.min(maxSel, (view.selected || 0) + 10); this.requestRender(); return; }
    if (name === 'home') { view.selected = 0; this.requestRender(); return; }
    if (name === 'end') { view.selected = maxSel; this.requestRender(); return; }
    if (name === 'enter' || name === 'tab') {
      const selected = filtered[view.selected || 0];
      if (selected) {
        this.inputText = `/${selected.name} `;
        this.cursor = this.inputText.length;
        this.paletteSelected = 0;
        this.popView();
      }
      return;
    }
    if (name === 'backspace') {
      const chars = [...(view.query || '')];
      chars.pop();
      view.query = chars.join('');
      view.selected = 0;
      this.requestRender();
      return;
    }
    if (name === 'char' && char) {
      view.query = (view.query || '') + sanitizeInputText(char);
      view.selected = 0;
      this.requestRender();
    }
  }

  handleTraceKey(event, view) {
    if (event.type !== 'key') return;
    const maxSel = Math.max(0, this.trace.length - 1);
    const { name } = event;
    if (name === 'arrow-up') { view.selected = Math.max(0, (view.selected || 0) - 1); this.requestRender(); return; }
    if (name === 'arrow-down') { view.selected = Math.min(maxSel, (view.selected || 0) + 1); this.requestRender(); return; }
    if (name === 'pageup') { view.selected = Math.max(0, (view.selected || 0) - 8); this.requestRender(); return; }
    if (name === 'pagedown') { view.selected = Math.min(maxSel, (view.selected || 0) + 8); this.requestRender(); return; }
    if (name === 'home') { view.selected = 0; this.requestRender(); return; }
    if (name === 'end') { view.selected = maxSel; this.requestRender(); }
  }

  /* -- history / completion -- */
  historyNavigate(direction) {
    if (this.editor.history.length === 0) return;
    if (direction < 0) {
      const prev = this.editor.historyPrev();
      if (prev !== null && prev !== undefined) { this.inputText = prev; this.cursor = this.inputText.length; }
    } else {
      const next = this.editor.historyNext();
      if (next !== null && next !== undefined) { this.inputText = next; this.cursor = this.inputText.length; }
    }
    this.paletteSelected = 0;
    this.requestRender();
  }

  completeCommand() {
    const text = this.inputText;
    const match = /^\/([a-zA-Z0-9_-]*)(\s.*)?$/.exec(text);
    if (!match) return;
    const partial = match[1].toLowerCase();
    const rest = match[2] || '';
    const names = getCommandNames();
    const candidates = names.filter((n) => n.startsWith(partial));
    if (candidates.length === 1) {
      this.inputText = `/${candidates[0]}${rest ? ' ' + rest.trim() : ' '}`;
      this.cursor = this.inputText.length;
    } else if (candidates.length > 1) {
      this.completion = { candidates, prefix: partial, selected: 0 };
    }
    this.requestRender();
  }

  completeWord() {
    const words = this.inputText.split(/\s+/);
    const last = words[words.length - 1];
    const cursorAt = this.inputText.length - last.length;
    const providers = Object.keys(this.getProviders());
    const matches = providers.filter((p) => p.startsWith(last));
    if (matches.length === 1 && last) {
      this.inputText = this.inputText.slice(0, cursorAt) + matches[0] + (this.inputText.slice(cursorAt + last.length) ? ' ' : '');
      this.cursor = cursorAt + matches[0].length + 1;
    }
    this.requestRender();
  }

  getProviders() {
    return Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v]));
  }

  /* -- activity tracking -- */
  activityReset() {
    this.activity = { thoughts: 0, reads: 0, writes: 0, tools: 0, commands: 0, errors: 0 };
    this.trace = [];
    this.streaming = false;
  }

  activityRecord(kind, { name, status = 'running', durationMs, args, result, error } = {}) {
    const step = {
      kind, name, status, durationMs,
      args: args ? String(args).slice(0, 200) : undefined,
      result: result ? String(result).slice(0, 200) : undefined,
      error: error ? String(error).slice(0, 200) : undefined,
      ts: Date.now(),
    };
    this.trace.push(step);
    if (Object.prototype.hasOwnProperty.call(this.activity, kind === 'thought' ? 'thoughts' : `${kind}s`)) {
      const key = kind === 'thought' ? 'thoughts' : `${kind}s`;
      this.activity[key] = (this.activity[key] || 0) + 1;
    }
    if (status === 'failed') this.activity.errors += 1;
    this.requestRender();
    return step;
  }

  activityComplete(kind, name, { result, error } = {}) {
    for (let i = this.trace.length - 1; i >= 0; i -= 1) {
      if (this.trace[i].kind === kind && this.trace[i].name === name && this.trace[i].status === 'running') {
        this.trace[i].status = error ? 'failed' : 'done';
        this.trace[i].result = result ? String(result).slice(0, 200) : undefined;
        this.trace[i].error = error ? String(error).slice(0, 200) : undefined;
        if (error) this.activity.errors += 1;
        break;
      }
    }
    this.requestRender();
  }

  activitySummary() {
    return formatActivity(this.activity);
  }

  /* -- submission / commands -- */
  async submitLine(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return;
    if (trimmed === '?') { this.openHelp(''); return; }
    if (trimmed.startsWith('?')) { this.openHelp(trimmed.slice(1)); return; }
    if (trimmed.startsWith('!')) {
      await this.executeCommand(`/shell ${trimmed.slice(1)}`);
      return;
    }
    if (trimmed.startsWith('/')) {
      const match = /^\/([a-zA-Z0-9_-]+)(\s.*)?$/.exec(trimmed);
      if (match && match[1].toLowerCase() === 'help') {
        this.openHelp((match[2] || '').trim());
        return;
      }
      await this.executeCommand(trimmed);
      return;
    }
    await this.handleChat(trimmed);
  }

  async executeCommand(raw) {
    const match = /^\/([a-zA-Z0-9_-]+)(\s.*)?$/.exec(raw);
    if (!match) {
      this.ui.setStatus('Unknown command. Type /help for commands.', 'error');
      return;
    }
    const name = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const args = rest ? rest.split(/\s+/) : [];
    const cmd = findCommand(name);
    if (!cmd) {
      this.ui.setStatus(`Unknown command "/${name}". Type /help for commands.`, 'error');
      return;
    }

    if ((cmd.destructive || cmd.name === 'apk' || cmd.name === 'build-apk') && getShellMode() === MODE_PLAN) {
      if (cmd.name === 'apk' || cmd.name === 'build-apk') {
        const action = args[0] || '';
        if (action === 'build' || action === 'sign' || action === 'install') {
          this.ui.setStatus(`Plan mode: /apk ${action} is blocked. Switch to build mode with /mode build.`, 'warning');
          return;
        }
      }
      if (cmd.destructive) {
        this.ui.setStatus(`Plan mode: /${cmd.name} is blocked. Switch to build mode with /mode build.`, 'warning');
        return;
      }
    }

    const page = {
      type: 'page',
      title: `/${cmd.name}${rest ? ` ${fitText(rest, 60)}` : ''}`,
      lines: [],
      scrollTop: 0,
      follow: true,
      running: true,
    };
    this.pushView(page);
    this.commandPage = page;
    this.statusText = '';
    this.ui.statusText = '';
    const startedAt = Date.now();
    await appendHistory(raw).catch(() => {});

    try {
      const result = await cmd.handler({ args, ui: this.ui, json: false, passphrase: process.env.PAXI_AI_VAULT_PASSPHRASE });
      const durationMs = Date.now() - startedAt;
      await appendStudioLog(this.cachedSettings?.debug ? 'debug' : 'info', `/${cmd.name} completed`, { status: 'ok', durationMs });
      if (result && result.exit === true) {
        page.running = false;
        if (this.commandPage === page) this.commandPage = null;
        this.requestExit(result.code ?? 0);
        return;
      }
      if (result && result.exit === false) {
        this.ui.setStatus('Exit cancelled.', 'info');
      } else {
        setSessionDirty(true);
      }
    } catch (error) {
      const message = error?.message || String(error);
      await appendStudioLog('error', `/${cmd.name} failed: ${message}`, { durationMs: Date.now() - startedAt });
      page.lines.push({ text: `✖ ${message}`, tone: 'error', type: 'content' });
      this.ui.setStatus(message, 'error');
    } finally {
      if (this.commandPage === page) this.commandPage = null;
      page.running = false;
      if (page.lines.length === 0 && this.currentView() === page) {
        this.popView();
      } else {
        this.requestRender();
      }
    }
  }

  async handleChat(text) {
    try {
      const config = await import('../lib/config.mjs').then((m) => m.getConfig());
      if (config.aiMode === 'off') {
        this.ui.print('AI is disabled. Use /connect, /model to configure, or /help for commands.');
        return;
      }
      const { resolveConfiguredRoute, unlockProviderKeyForRequest } = await import('./studio.mjs');
      const { requestModel } = await import('./transport.mjs');

      const st = this.cachedSettings || {};

      // Resolve role: routeAuto picks the best route (coding/general/etc.).
      let role = 'general';
      if (st.routeAuto === true) {
        role = resolveAutoRoute(st.taskProfile || 'auto', text);
      }
      const route = await resolveConfiguredRoute(role);
      let apiKey = null;
      if (!route.local) apiKey = await unlockProviderKeyForRequest(route.providerId);
      if (!route.local && !apiKey) {
        this.ui.print(`No API key for ${route.providerId}. Use /connect ${route.providerId} first.`);
        return;
      }

      this.activityReset();
      this.streaming = true;
      this.requestRender();

      // Build system message from task profile + voice style.
      const systemPrompt = buildSystemPrompt(st.taskProfile || 'auto', st.voiceProfile || 'natural');
      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

      // Enhance the user prompt before sending (on / always / ask / preview).
      let userText = text;
      const enhance = String(st.enhance || 'off');
      if (enhance === 'on' || enhance === 'always') {
        userText = enhancePrompt(text, Number(st.enhanceLevel) || 1);
      } else if (enhance === 'ask') {
        const enhanced = enhancePrompt(text, Number(st.enhanceLevel) || 1);
        if (enhanced !== text) {
          this.streaming = false;
          const answer = await this.ui.confirm({
            title: 'Enhance prompt?',
            message: `Original: ${text}\nEnhanced: ${enhanced}\nUse enhanced prompt? Type yes to confirm:`,
            flow: 'enhance',
            step: 'confirm',
          });
          this.streaming = true;
          this.requestRender();
          if (String(answer || '').trim().toLowerCase() === 'yes') userText = enhanced;
        }
      } else if (enhance === 'preview') {
        const enhanced = enhancePrompt(text, Number(st.enhanceLevel) || 1);
        if (enhanced !== text) this.ui.print(`[enhance preview] ${enhanced}`);
        userText = enhanced;
      }

      messages.push({ role: 'user', content: userText });

      const result = await requestModel({ providerId: route.providerId, baseUrl: route.baseUrl, apiKey, model: route.model, messages, maxTokens: 1800 });
      this.streaming = false;

      // Humanize the answer after receiving it.
      let answer = result.answer;
      if (String(st.humanize || 'off') === 'on') {
        answer = humanizeAnswer(answer, Number(st.humanizeLevel) || 1);
      }

      // Display user message and AI response in the pane for a seamless chat transcript.
      this.addPaneLine(`You: ${text}`, 'info', 'chat-user');
      this.addPaneLine(`PAXI (${route.providerId}/${route.model}): ${answer}`, 'success', 'chat-ai');
      this.requestRender();

      // Persist the exchange to the active session so chat history survives restarts.
      await this.saveChatToSession(text, answer, route);

      setSessionDirty(true);
    } catch (error) {
      this.streaming = false;
      this.ui.setStatus(error?.message || String(error), 'error');
    } finally {
      this.streaming = false;
      this.requestRender();
    }
  }

  /* -- session persistence for chat -- */

  async saveChatToSession(userText, aiAnswer, route) {
    try {
      let session = this.activeSession;
      if (!session) {
        session = {
          id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          title: 'New session',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messages: [],
          model: route.model,
        };
        await writeSessionFile(session);
        await writeLastSession(session.id);
        this.activeSession = session;
        setSessionDirty(false);
      }
      const now = new Date().toISOString();
      session.messages.push({ role: 'user', content: userText, createdAt: now });
      session.messages.push({ role: 'assistant', content: aiAnswer, createdAt: now, provider: route.providerId, model: route.model });
      session.updatedAt = now;
      session.model = route.model;
      await writeSessionFile(session);
      await writeLastSession(session.id);
    } catch (error) {
      // Session persistence should never break the chat flow.
      this.ui.setStatus(`Session save failed: ${error?.message || String(error)}`, 'warning');
    }
  }

  /* -- lifecycle -- */
  async init({ continueLast = false, sessionId = null } = {}) {
    void sessionId;
    if (continueLast) {
      const last = await readLastSession();
      if (last) {
        this.activeSession = last;
        setSessionDirty(false);
        this.ui.setStatus(`Resumed session ${last.id} — ${last.title}`, 'info');
      } else {
        this.ui.setStatus('No previous session to continue.', 'warning');
      }
    }
    await this.loadCachedSettings();
    this.requestRender();
  }

  async loadCachedSettings() {
    try { this.cachedSettings = await readJson(AI_SETTINGS_FILE, {}); } catch { this.cachedSettings = {}; }
  }

  requestExit(code = 0) {
    if (this.exitRequested) return;
    this.exitRequested = true;
    this.exitCode = code;
    if (this.renderTimer) { clearTimeout(this.renderTimer); this.renderTimer = null; }
    const resolve = this._resolveRun;
    this._resolveRun = null;
    try { resolve?.(); } catch {}
  }

  async run() {
    try {
      this.screen.start();
      try { this.render(); } catch (err) { this.handleRenderFailure(err); }
      await new Promise((resolve) => {
        if (this.exitRequested) { resolve(); return; }
        this._resolveRun = resolve;
        this.screen._onKey = (event) => {
          this.handleKey(event).catch((err) => {
            this.lastKeyError = err;
            this.ui.setStatus(err?.message || String(err), 'error');
          });
        };
        this.screen._onPaste = (event) => {
          this.handleKey(event).catch((err) => {
            this.lastKeyError = err;
            this.ui.setStatus(err?.message || String(err), 'error');
          });
        };
        this.screen._onEnd = () => this.requestExit(0);
      });
    } finally {
      this._resolveRun = null;
      if (this.renderTimer) { clearTimeout(this.renderTimer); this.renderTimer = null; }
      this.renderScheduled = false;
      this.screen.restore();
    }
    return this.exitCode;
  }
}

/* ------------------------------------------------------------------ */
/* runReplStudio - entrypoint                                         */
/* ------------------------------------------------------------------ */

export async function runReplStudio({ input, output, env, processRef, continueLast = false, sessionId = null, cwd = process.cwd(), forceTui = false, noTui = false } = {}) {
  const useTui = forceTui || shouldUseTui({ noTui, input, output, env });
  if (!useTui) {
    return runLineStudio({ input, output, env, processRef, continueLast, sessionId, cwd });
  }
  const screen = new TerminalScreen({ input, output, env, processRef });
  const repl = new StudioRepl({ screen, env, processRef, cwd });
  await repl.init({ continueLast, sessionId });
  const code = await repl.run();
  return code;
}

/* ------------------------------------------------------------------ */
/* Line mode (non-TTY)                                                */
/* ------------------------------------------------------------------ */

export class LineRepl {
  constructor({ ui, env = process.env, processRef = process, cwd = process.cwd() } = {}) {
    this.ui = ui;
    this.env = env;
    this.processRef = processRef;
    this.cwd = cwd;
    this.exitRequested = false;
    this.exitCode = 0;
    this.activeSession = null;
  }

  async init({ continueLast = false, sessionId = null } = {}) {
    void sessionId;
    if (continueLast) {
      const last = await readLastSession();
      if (last) {
        this.activeSession = last;
        setSessionDirty(false);
        this.ui.setStatus(`Resumed session ${last.id} — ${last.title}`, 'info');
      }
    }
  }

  async run() {
    while (!this.exitRequested) {
      this.printMenu();
      try {
        const raw = await askLine(this.ui.input || process.stdin, this.ui.output || process.stdout, 'Select an action: ', false);
        if (raw === null) break;
        if (raw === '') continue;
        if (['q', 'exit', 'quit'].includes(raw.toLowerCase())) break;
        if (/^[/!?]/.test(raw)) {
          await this.dispatch(raw);
          if (this.exitRequested) break;
          continue;
        }
        const num = Number(raw);
        const found = LINE_ACTIONS.find((a) => a.shortcut === String(num) || a.shortcut === raw);
        if (!found) { this.ui.print(`Unknown selection "${raw}". Choose 1–12 or 0 to exit.`); continue; }
        if (found.id === 'exit') break;
        await this.executeLineAction(found.id);
      } catch (error) {
        this.ui.print(`AI Studio: ${error.message}`);
      }
    }
    this.ui.print('Goodbye.');
    return 0;
  }

  printMenu() {
    const lines = [
      '',
      stylize.bold('PAXI AI STUDIO'),
      '1. Browse US and China providers',
      '2. Add encrypted provider API key',
      '3. Discover available provider models',
      '4. Assign a model to a task',
      '5. Browse/download local models',
      '6. Show configured model routes',
      '7. Check local model runtime',
      '8. Check key configuration',
      '9. Remove a provider key',
      '10. Configure a provider endpoint/region',
      '11. List installed local models',
      '12. Test a configured model route',
      '0. Exit AI Studio',
      '',
    ];
    for (const line of lines) this.ui.output.write(line + '\n');
  }

  async dispatch(raw) {
    const trimmed = raw.trim();
    if (trimmed === '?') { this.ui.print('Type /help for commands.'); return; }
    if (trimmed.startsWith('?')) { this.ui.print('Use /help <command> for details.'); return; }
    if (trimmed.startsWith('!')) { this.ui.print('Shell commands disabled in line mode. Use paxi ai shell <command>.'); return; }
    if (trimmed.startsWith('/')) await this.executeCommand(trimmed);
    else this.ui.print('Type a command starting with /, or choose a menu number.');
  }

  async executeCommand(raw) {
    const match = /^\/([a-zA-Z0-9_-]+)(\s.*)?$/.exec(raw);
    if (!match) { this.ui.print('Unknown command.'); return; }
    const name = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const args = rest ? rest.split(/\s+/) : [];
    const cmd = findCommand(name);
    if (!cmd) { this.ui.print(`Unknown command "/${name}".`); return; }
    if (cmd.requiresTTY && !this.ui.isTty) { this.ui.print(`/${name} requires an interactive terminal.`); return; }
    const startedAt = Date.now();
    await appendHistory(raw).catch(() => {});
    try {
      const result = await cmd.handler({ args, ui: this.ui, json: false, passphrase: process.env.PAXI_AI_VAULT_PASSPHRASE });
      await appendStudioLog('info', `/${cmd.name} completed`, { status: 'ok', durationMs: Date.now() - startedAt });
      if (result && result.exit === true) { this.exitRequested = true; this.exitCode = result.code ?? 0; return; }
      setSessionDirty(true);
    } catch (error) {
      await appendStudioLog('error', `/${cmd.name} failed: ${error.message}`, { durationMs: Date.now() - startedAt });
      this.ui.print(`Error: ${error.message}`);
    }
  }

  async executeLineAction(id) {
    const map = {
      '1': () => this.executeCommand('/connect providers'),
      '2': () => { this.ui.print('Use /connect <provider> --key-env ENV to add a key.'); },
      '3': () => { this.ui.print('Use /model discover <provider>.'); },
      '4': () => { this.ui.print('Use /model use <provider/model> [--role role].'); },
      '5': () => this.executeCommand('/model list'),
      '6': () => this.executeCommand('/model route show'),
      '7': () => this.executeCommand('/model local status'),
      '8': () => this.executeCommand('/keys status'),
      '9': () => { this.ui.print('Use /keys remove <provider>.'); },
      '10': () => { this.ui.print('Use /connect <provider> --base-url URL.'); },
      '11': () => this.executeCommand('/model list'),
      '12': () => { this.ui.print('Use /model test [id] --yes.'); },
    };
    const action = map[id];
    if (action) await action();
  }
}

const LINE_ACTIONS = Object.freeze([
  { id: 'providers', shortcut: '1', label: 'Browse providers' },
  { id: 'add-key', shortcut: '2', label: 'Add encrypted key' },
  { id: 'discover', shortcut: '3', label: 'Discover models' },
  { id: 'route', shortcut: '4', label: 'Assign model' },
  { id: 'catalog', shortcut: '5', label: 'Local models catalog' },
  { id: 'routes', shortcut: '6', label: 'Show routes' },
  { id: 'local-status', shortcut: '7', label: 'Local runtime' },
  { id: 'key-status', shortcut: '8', label: 'Key status' },
  { id: 'remove-key', shortcut: '9', label: 'Remove key' },
  { id: 'endpoint', shortcut: '10', label: 'Configure endpoint' },
  { id: 'installed', shortcut: '11', label: 'Installed models' },
  { id: 'test-route', shortcut: '12', label: 'Test route' },
  { id: 'exit', shortcut: '0', label: 'Exit AI Studio' },
]);

export function createLineUi({ input = process.stdin, output = process.stdout } = {}) {
  return new LineUi({ input, output });
}

export async function runLineStudio({ input, output, env, processRef, continueLast = false, sessionId = null, cwd = process.cwd() } = {}) {
  const ui = new LineUi({ input, output });
  const repl = new LineRepl({ ui, env, processRef, cwd });
  await repl.init({ continueLast, sessionId });
  return repl.run();
}
