/**
 * PAXI AI Studio REPL - full-screen interactive shell.
 *
 * Opencode-inspired clean minimal TUI:
 *  - Centered "Goke" branding on welcome screen
 *  - Compact header bar (Goke · PAXI AI Studio vX | MODE · Model · variant)
 *  - Spacious scrollable main pane with inline activity summaries
 *  - Bottom input box with colored vertical accent bar
 *  - Status line below input (progress/interrupt + tokens)
 *  - Modal overlays: / palette, /help, confirm, secret, select, trace (Ctrl+O)
 *  - Responsive narrow layout for Termux/proot (< 60 cols stacks vertically)
 *
 * StudioRepl ties together TerminalScreen, KeyReader, LineEditor and the
 * command registry into a modal full-screen TUI.
 *
 * LineUi provides the non-TTY adapter for `paxi ai studio --no-tui`.
 */

import { TerminalScreen, LineEditor, ANSI, stylize, terminalSize, colorsEnabled,
  shouldUseTui, contentWidth, fitText, padText, boxRow, boxBorder, boxContent,
  wrapText } from './tui.mjs';
import { COMMANDS, findCommand, getCommandNames, parseFlags, secretMask,
  getShellMode, setShellMode, isSessionDirty, setSessionDirty, MODE_PLAN, MODE_BUILD,
  PROVIDERS, AI_SETTINGS_FILE, readLastSession, writeLastSession, listSessions,
  readSession, writeSessionFile, removeSession, appendHistory } from './registry.mjs';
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

  setStatus(text, tone = 'info') { this.statusText = String(text ?? ''); this.statusTone = tone; }

  setTheme(theme) { this.theme = theme; }

  clearPane() { this.screen.clear(); this.repl.scrollOffset = 0; this.repl.followMode = true; }

  printLines(lines, options = {}) {
    const source = Array.isArray(lines) ? lines : [lines];
    const tone = options.tone || 'info';
    const prefix = tone === 'error' ? stylize.red('✖ ') : tone === 'warning' ? stylize.yellow('! ') : tone === 'success' ? stylize.green('✓ ') : stylize.dim('· ');
    for (const item of source) {
      const text = typeof item === 'object' ? JSON.stringify(item) : String(item);
      for (const line of text.split(/\r?\n/)) this.repl.addPaneLine(prefix + line, tone);
    }
    this.repl.requestRender();
  }

  print(text) { this.printLines([text]); }

  async prompt(options = {}) { return this.repl.runPrompt(options); }
  async confirm(options = {}) { return this.repl.runConfirm(options); }
  async secret(label) { return this.repl.runSecret(label); }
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
    const answer = await askLine(this.input, this.output, `${options.confirmLabel || 'Confirm'}? [y/N]: `, false);
    return /^y(es)?$/i.test(String(answer || '').trim());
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
        try { const checked = validate(value); if (checked === false || (checked && checked.ok === false)) return resolve(null); if (checked && checked.value !== undefined) value = checked.value; } catch { return resolve(null); }
      }
      resolve(value || null);
    }).catch(() => { rl.close(); resolve(null); });
  });
}

function readOneLine(input, output, label, validate = null) {
  return new Promise((resolve, reject) => {
    if (label) output.write(label);
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx !== -1) {
        input.removeListener('data', onData);
        const line = buffer.slice(0, newlineIdx).trim();
        let value = line;
        if (validate) {
          try { const checked = validate(value); if (checked === false || (checked && checked.ok === false)) return resolve(null); if (checked && checked.value !== undefined) value = checked.value; } catch { return resolve(null); }
        }
        resolve(value || null);
      }
    };
    const onEnd = () => {
      input.removeListener('data', onData);
      const value = buffer.trim();
      if (validate) {
        try { const checked = validate(value); if (checked === false || (checked && checked.ok === false)) return resolve(null); if (checked && checked.value !== undefined) value = checked.value; } catch { return resolve(null); }
      }
      resolve(value || null);
    };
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
        if (char === '\r' || char === '\n') { cleanup(); resolve(value || null); return; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    input.on('data', onData);
  });
}

/* ------------------------------------------------------------------ */
/* Activity summary formatting                                        */
/* ------------------------------------------------------------------ */

const ACTIVITY_ORDER = [
  { key: 'thoughts', singular: 'thought', plural: 'thoughts', emoji: '◇' },
  { key: 'reads', singular: 'read', plural: 'reads', emoji: '↳' },
  { key: 'writes', singular: 'write', plural: 'writes', emoji: '✎' },
  { key: 'tools', singular: 'tool', plural: 'tools', emoji: '🔧' },
  { key: 'commands', singular: 'command', plural: 'commands', emoji: '$' },
  { key: 'errors', singular: 'error', plural: 'errors', emoji: '✖' },
];

function formatActivity(activity, maxCols) {
  const parts = [];
  for (const { key, singular, plural } of ACTIVITY_ORDER) {
    const count = activity[key];
    if (count > 0) parts.push(`${count} ${count === 1 ? singular : plural}`);
  }
  if (!parts.length) return '';
  return `+ ${parts.join(', ')}`;
}

/* ------------------------------------------------------------------ */
/* StudioRepl                                                         */
/* ------------------------------------------------------------------ */

export class StudioRepl {
  constructor({ screen, env = process.env, processRef = process, cwd = process.cwd() } = {}) {
    this.screen = screen;
    this.env = env;
    this.processRef = processRef;
    this.cwd = cwd;
    this.ui = new TuiUi(screen, this);
    this.editor = new LineEditor();
    this.pane = []; // { text, tone, type }
    this.scrollOffset = 0;
    this.followMode = true;
    this.newLines = 0;
    this.inputText = '';
    this.cursor = 0;
    this.mode = 'input';
    this.exitRequested = false;
    this.exitCode = 0;
    this.activeSession = null;
    this.renderScheduled = false;
    this._boundRender = () => this.requestRender();

    // Overlay state
    this.palette = null;
    this.help = null;
    this.pendingPrompt = null;
    this.pendingConfirm = null;
    this.pendingSecret = null;
    this.pendingSelect = null;

    // Completion state
    this.completion = null;

    // History
    this.history = [];
    this.historyIndex = -1;

    // Activity tracking for current turn
    this.activity = { thoughts: 0, reads: 0, writes: 0, tools: 0, commands: 0, errors: 0 };
    this.trace = [];
    this.traceVisible = false;
    this.streaming = false;
    this.cachedSettings = null;
    this.lastRender = '';
  }

  /* -- pane -- */
  addPaneLine(text, tone = 'info', type = 'content') {
    this.pane.push({ text, tone, type });
    if (this.pane.length > 10000) this.pane = this.pane.slice(-5000);
    if (this.followMode) this.scrollOffset = 0;
    else this.newLines += 1;
  }

  clearPane() { this.pane = []; this.scrollOffset = 0; this.newLines = 0; this.followMode = true; }

  printLines(lines, options = {}) {
    const tone = options.tone || 'info';
    const type = options.type || 'content';
    for (const line of Array.isArray(lines) ? lines : [lines]) {
      for (const part of String(line).split(/\r?\n/)) this.addPaneLine(part, tone, type);
    }
    this.requestRender();
  }

  print(text) { this.printLines([text]); }

  activityActivity(kind, detail = '') {
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    this.addPaneLine(`${stylize.dim(detail)}`, 'info', 'activity');
    this.addPaneLine(formatActivitySummary(kind), 'dim', 'activity-summary');
  }

  requestRender() {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    setTimeout(() => {
      this.renderScheduled = false;
      try { this.render(); } catch (err) {
        this.screen.restore();
        throw err;
      }
    }, 0);
  }

  render() {
    const { columns, rows } = this.screen.size;
    const narrow = columns < 60;
    this.screen.clear();

    const cw = contentWidth(columns);

    // ── Header ──
    this.renderHeader(columns, narrow);

    // ── Main pane ──
    const headerRows = 1;
    const statusRows = 2; // input box (2-3 rows) + status line
    const bodyRows = rows - headerRows - statusRows - 1;

    // Welcome screen: centered Goke branding when pane is empty
    if (this.pane.length === 0 && !this.activeSession && this.scrollOffset === 0) {
      const welcomeRows = Math.floor(bodyRows / 2);
      const welcomeStart = headerRows + welcomeRows - 2;
      const gokeText = stylize.bold('Goke');
      const gokeLen = gokeText.replace(/\x1b\[[0-9;]*m/g, '').length;
      const gokePad = Math.max(0, Math.floor((columns - gokeLen) / 2));
      this.screen.write(welcomeStart, ' '.repeat(gokePad) + gokeText, { bold: true });

      const subText = stylize.dim(`PAXI AI Studio v${VERSION} · Type / for commands`);
      const subLen = subText.replace(/\x1b\[[0-9;]*m/g, '').length;
      const subPad = Math.max(0, Math.floor((columns - subLen) / 2));
      this.screen.write(welcomeStart + 1, ' '.repeat(subPad) + subText, {});

      // Fill remaining body rows with empty lines
      for (let i = welcomeStart + 2; i < headerRows + bodyRows; i += 1) {
        this.screen.write(i, '', {});
      }
    } else {
      const visible = this.pane.slice(this.scrollOffset, this.scrollOffset + bodyRows);
      for (let i = 0; i < bodyRows; i += 1) {
        const line = visible[i];
        const row = headerRows + i;
        if (!line) { this.screen.write(row, '', {}); continue; }
        const attr = {};
        if (line.tone === 'error') attr.color = ANSI.red;
        else if (line.tone === 'warning') attr.color = ANSI.yellow;
        else if (line.tone === 'success') attr.color = ANSI.green;
        else if (line.tone === 'dim') attr.dim = true;
        else if (line.type === 'activity-summary') attr.dim = true;
        this.screen.write(row, fitText(line.text, cw), attr);
      }
    }

    // New-lines indicator when scrolled up
    if (!this.followMode && this.newLines > 0 && bodyRows > 0) {
      const hintRow = headerRows + bodyRows - 1;
      this.screen.write(hintRow, stylize.dim(`↓ ${this.newLines} new lines — Ctrl+End to follow`).slice(0, cw), {});
    }

    // ── Input box ──
    const inputBoxTop = rows - 3;
    const inputBoxContent = rows - 2;
    const inputBoxBottom = rows - 1;

    // Input box top border
    this.screen.write(inputBoxTop, stylize.dim(boxBorder(columns, 'thin')).slice(0, cw), {});

    // Input box content with accent bar
    const prompt = this.mode === 'input' ? '> ' : (this.mode === 'palette' ? '/ ' : (this.mode === 'help' ? '? ' : '› '));
    const display = this.mode === 'input' || this.mode === 'palette' || this.mode === 'help' ? this.inputText : '';
    const accent = this.mode === 'input' ? ANSI.blue : this.mode === 'palette' ? ANSI.cyan : ANSI.gray;
    const accentBar = stylize.color(accent)(ANSI.boxV);
    const inputInner = `${prompt}${display}`;
    const availableInner = Math.max(0, columns - 4);
    const trimmedInput = fitText(inputInner, availableInner);
    const accentText = `${accentBar} ${trimmedInput}`;
    this.screen.write(inputBoxContent, fitText(accentText, columns - 2), { bold: this.mode === 'input' });

    // Input box bottom border
    this.screen.write(inputBoxBottom, stylize.dim(boxBorder(columns, 'thin')).slice(0, cw), {});

    // Cursor position
    const cursorCol = 2 + Math.min(prompt.length + this.cursor, columns - 4);
    this.screen.writeRaw(`\x1b[${inputBoxContent + 1};${Math.min(cursorCol + 1, columns)}H`);

    // ── Status line ──
    this.renderStatusLine(columns, rows - 1, narrow);

    // ── Overlays ──
    if (this.mode === 'palette' && this.palette) {
      this.renderPalette(columns, rows);
    }
    if (this.mode === 'help' && this.help) {
      this.renderHelp(columns, rows);
    }
    if (this.pendingPrompt || this.pendingConfirm || this.pendingSecret || this.pendingSelect) {
      this.renderOverlay(columns, rows);
    }
    if (this.traceVisible) {
      this.renderTrace(columns, rows);
    }

    this.screen.render();
  }

  renderHeader(columns, narrow) {
    const st = this.cachedSettings || {};
    const mode = getShellMode();
    const modeText = mode === MODE_PLAN ? 'Plan' : 'Build';
    const activeAgent = st.activeAgent || '';
    const modelText = st.defaultModel ? fitText(st.defaultModel, 24) : 'no model';
    const variantText = st.variant || 'default';

    // Left: Goke · PAXI AI Studio vX
    const left = stylize.bold('Goke') + stylize.dim(` · PAXI AI Studio v${VERSION}`);
    // Right: mode · agent · model · variant
    const rightParts = [modeText];
    if (activeAgent) rightParts.push(activeAgent);
    rightParts.push(modelText);
    rightParts.push(variantText);
    const right = rightParts.join(' · ');

    const leftLen = left.replace(/\x1b\[[0-9;]*m/g, '').length;
    const rightLen = right.replace(/\x1b\[[0-9;]*m/g, '').length;
    const gap = Math.max(0, columns - leftLen - rightLen - 2);
    const line = `${left}${' '.repeat(gap)}${right}`;
    this.screen.write(0, fitText(line, columns), { bold: true });

    // Subtitle line (only on welcome / empty)
    if (this.pane.length === 0 && !this.activeSession) {
      const subtitle = stylize.dim(`Type / for commands · /help for reference`);
      this.screen.write(1, fitText(padText(subtitle, Math.floor(columns / 2), 'center'), columns), {});
    }
  }

  renderStatusLine(columns, row, narrow) {
    const st = this.cachedSettings || {};
    const mode = getShellMode();
    const modeText = mode === MODE_PLAN ? 'Plan' : 'Build';
    const modelText = st.defaultModel ? fitText(st.defaultModel, 20) : 'no model';
    const variantText = st.variant || 'default';

    // Left: progress / interrupt
    let leftText = '';
    if (this.streaming) {
      const blocks = '███░░░';
      leftText = stylize.color(ANSI.yellow)(`${blocks} streaming`);
    } else {
      leftText = stylize.dim('esc interrupt');
    }

    // Right: tokens
    const bytes = this.pane.reduce((sum, l) => sum + Buffer.byteLength(l.text, 'utf8'), 0);
    const tokens = Math.max(1, Math.ceil(bytes / 4));
    const contextWindow = 128000;
    const pct = Math.min(100, Math.round((tokens / contextWindow) * 100));
    const rightText = `${tokens.toLocaleString()} (${pct}%)`;

    const leftLen = leftText.replace(/\x1b\[[0-9;]*m/g, '').length;
    const rightLen = rightText.length;
    const gap = Math.max(0, columns - leftLen - rightLen - 2);
    const line = `${leftText}${' '.repeat(gap)}${rightText}`;
    this.screen.write(row, fitText(line, columns), { dim: !this.streaming });
  }

  /* -- palette rendering -- */
  renderPalette(columns, rows) {
    const p = this.palette;
    const narrow = columns < 60;
    const startRow = 2;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor((rows - startRow - 4) / rowsPerItem));
    const filtered = p.filtered;
    const selected = Math.max(0, Math.min(p.selected, filtered.length - 1));
    let viewStart = 0;
    if (selected >= viewStart + available) viewStart = selected - available + 1;
    if (selected < viewStart) viewStart = selected;

    // Title
    const title = stylize.bold('Commands') + stylize.dim(' — type to filter, Enter to run, Esc to close');
    this.screen.write(startRow, fitText(title, columns), { bold: true });

    const cw = contentWidth(columns);
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) { this.screen.write(startRow + 1 + i, '', {}); continue; }
      const isSel = idx === selected;
      const prefix = isSel ? stylize.bold('▸ ') : '  ';
      const name = stylize.bold(`/${item.name}`);
      const alias = item.aliases.length ? stylize.dim(` (${item.aliases.map((a) => `/${a}`).join(', ')})`) : '';
      const desc = item.description;

      if (narrow) {
        const line = `${prefix}${name}${alias}`;
        this.screen.write(startRow + 1 + i * 2, fitText(line, cw), { bold: isSel });
        const descLine = `    ${stylize.dim(desc)}`;
        this.screen.write(startRow + 2 + i * 2, fitText(descLine, cw), {});
        continue;
      }
      // Two-column
      const nameCol = `${prefix}${name}${alias}`;
      const nameWidth = Math.min(cw / 2 - 2, 26);
      const paddedName = nameCol.length > nameWidth ? nameCol.slice(0, nameWidth - 1) + '…' : nameCol.padEnd(nameWidth);
      const descCol = stylize.dim(fitText(desc, cw - nameWidth - 2));
      const line = `${paddedName}  ${descCol}`;
      this.screen.write(startRow + 1 + i, fitText(line, cw), { bold: isSel });
    }

    // Footer hints
    const hints = stylize.dim('↑/↓ navigate · Enter select · Esc close');
    this.screen.write(rows - 1, fitText(hints, columns), {});
  }

  renderHelp(columns, rows) {
    const h = this.help;
    const narrow = columns < 60;
    const startRow = 2;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor((rows - startRow - 4) / rowsPerItem));
    const filtered = h.filtered;
    const selected = Math.max(0, Math.min(h.selected, filtered.length - 1));
    let viewStart = 0;
    if (selected >= viewStart + available) viewStart = selected - available + 1;
    if (selected < viewStart) viewStart = selected;

    const title = stylize.bold(`Help — "${h.query}"`) + stylize.dim(' — Enter to run, Esc to close');
    this.screen.write(startRow, fitText(title, columns), { bold: true });

    const cw = contentWidth(columns);
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) { this.screen.write(startRow + 1 + i, '', {}); continue; }
      const isSel = idx === selected;
      const prefix = isSel ? stylize.bold('▸ ') : '  ';
      const name = stylize.bold(`/${item.name}`);
      const desc = item.description;

      if (narrow) {
        this.screen.write(startRow + 1 + i * 2, fitText(`${prefix}${name}`, cw), { bold: isSel });
        this.screen.write(startRow + 2 + i * 2, fitText(`    ${stylize.dim(desc)}`, cw), {});
        continue;
      }
      const nameWidth = Math.min(cw / 2 - 2, 26);
      const paddedName = name.length > nameWidth ? name.slice(0, nameWidth - 1) + '…' : name.padEnd(nameWidth);
      const line = `${prefix}${paddedName}  ${stylize.dim(fitText(desc, cw - nameWidth - 2))}`;
      this.screen.write(startRow + 1 + i, fitText(line, cw), { bold: isSel });
    }

    const hints = stylize.dim('↑/↓ navigate · Enter select · Esc close');
    this.screen.write(rows - 1, fitText(hints, columns), {});
  }

  renderOverlay(columns, rows) {
    const narrow = columns < 60;
    const startRow = Math.floor(rows / 2) - 2;
    const title = this.pendingPrompt ? this.pendingPrompt.title : this.pendingConfirm ? this.pendingConfirm.title : this.pendingSecret ? 'Enter value' : this.pendingSelect ? this.pendingSelect.title : '';
    const desc = this.pendingPrompt ? this.pendingPrompt.description : this.pendingConfirm ? this.pendingConfirm.description : this.pendingSecret ? this.pendingSecret.label : this.pendingSelect ? this.pendingSelect.description : '';

    // Title
    if (title) this.screen.write(startRow, stylize.bold(title), { bold: true });
    if (desc) this.screen.write(startRow + 1, stylize.dim(desc), {});

    // Input row
    const inputRow = startRow + (desc ? 2 : 1);
    const display = this.pendingSecret ? '•'.repeat(this.inputText.length) : this.inputText;
    const prompt = this.pendingSecret ? '> ' : '> ';
    this.screen.write(inputRow, `${prompt}${fitText(display, columns - 4)}`, {});
    this.screen.writeRaw(`\x1b[${inputRow + 1};${Math.min(3 + display.length, columns - 1)}H`);

    // Footer hint
    const hints = this.pendingConfirm ? stylize.dim('y = confirm · n = cancel · Esc = cancel') : stylize.dim('Enter = submit · Esc = cancel');
    this.screen.write(rows - 1, fitText(hints, columns), {});
  }

  renderTrace(columns, rows) {
    const narrow = columns < 60;
    const startRow = 2;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor((rows - startRow - 4) / rowsPerItem));
    this.screen.write(startRow, stylize.bold('Trace — ↑/↓ navigate · Esc close'), { bold: true });
    const steps = this.trace;
    const cw = contentWidth(columns);
    for (let i = 0; i < available; i += 1) {
      const idx = i;
      const step = steps[idx];
      if (!step) { this.screen.write(startRow + 1 + i, '', {}); continue; }
      const statusColor = step.status === 'done' ? stylize.green : step.status === 'failed' ? stylize.red : stylize.yellow;
      const kindLabel = stylize.dim(step.kind);
      const nameLabel = stylize.bold(step.name || '—');
      const statusLabel = statusColor(step.status);
      const dur = step.durationMs !== undefined ? ` ${step.durationMs}ms` : '';
      let line = `  ${kindLabel} ${nameLabel} ${statusLabel}${dur}`;
      if (step.error) line += ` · ${stylize.red(step.error.slice(0, 60))}`;
      if (narrow) {
        this.screen.write(startRow + 1 + i * 2, fitText(line, cw), {});
        if (step.error) this.screen.write(startRow + 2 + i * 2, fitText(stylize.dim(`  ↳ ${step.error}`), cw), {});
      } else {
        this.screen.write(startRow + 1 + i, fitText(line, cw), {});
      }
    }
    const hints = stylize.dim('↑/↓ navigate · Esc close');
    this.screen.write(rows - 1, fitText(hints, columns), {});
  }

  /* -- activity formatting -- */
  activitySummary() {
    return formatActivity(this.activity, 80);
  }

  /* -- input handling -- */
  async handleKey(event) {
    // Ctrl+C handling
    if (event.type === 'key' && event.name === 'ctrl-c') {
      if (this.traceVisible) { this.traceVisible = false; this.requestRender(); return; }
      if (this.mode === 'input' && this.inputText) {
        this.inputText = ''; this.cursor = 0;
        this.ui.setStatus('Input cancelled.', 'info');
        this.requestRender();
        return;
      }
      if (this.mode === 'input') {
        this.exitRequested = true;
        this.exitCode = 0;
        return;
      }
      if (this.mode === 'palette') { this.mode = 'input'; this.palette = null; this.requestRender(); return; }
      if (this.mode === 'help') { this.mode = 'input'; this.help = null; this.requestRender(); return; }
      if (this.pendingPrompt || this.pendingConfirm || this.pendingSecret || this.pendingSelect) {
        this.cancelOverlay();
        return;
      }
      this.mode = 'input';
      this.requestRender();
      return;
    }

    // Esc handling
    if (event.type === 'key' && event.name === 'escape') {
      if (this.traceVisible) { this.traceVisible = false; this.requestRender(); return; }
      if (this.mode === 'palette') { this.mode = 'input'; this.palette = null; this.requestRender(); return; }
      if (this.mode === 'help') { this.mode = 'input'; this.help = null; this.requestRender(); return; }
      if (this.pendingPrompt || this.pendingConfirm || this.pendingSecret || this.pendingSelect) {
        this.cancelOverlay();
        return;
      }
      if (this.inputText) { this.inputText = ''; this.cursor = 0; this.requestRender(); return; }
      this.ui.setStatus('Press Ctrl+C twice or /exit to leave AI Studio.', 'info');
      this.requestRender();
      return;
    }

    // Route by mode
    if (this.mode === 'palette') return this.handlePaletteKey(event);
    if (this.mode === 'help') return this.handleHelpKey(event);
    if (this.pendingPrompt) return this.handlePromptKey(event);
    if (this.pendingConfirm) return this.handleConfirmKey(event);
    if (this.pendingSecret) return this.handleSecretKey(event);
    if (this.pendingSelect) return this.handleSelectKey(event);

    return this.handleInputKey(event);
  }

  /* -- input mode keys -- */
  handleInputKey(event) {
    if (event.type === 'paste') {
      this.insertText(event.text);
      return;
    }
    if (event.type !== 'key') return;
    const { name, char } = event;

    if (name === 'arrow-up') { this.historyNavigate(-1); return; }
    if (name === 'arrow-down') { this.historyNavigate(1); return; }
    if (name === 'arrow-left') { this.cursor = Math.max(0, this.cursor - 1); this.requestRender(); return; }
    if (name === 'arrow-right') { this.cursor = Math.min(this.inputText.length, this.cursor + 1); this.requestRender(); return; }
    if (name === 'home') { this.cursor = 0; this.requestRender(); return; }
    if (name === 'end') { this.cursor = this.inputText.length; this.requestRender(); return; }
    if (name === 'backspace') { this.inputText = this.inputText.slice(0, Math.max(0, this.cursor - 1)) + this.inputText.slice(this.cursor); this.cursor = Math.max(0, this.cursor - 1); this.requestRender(); return; }
    if (name === 'delete') { this.inputText = this.inputText.slice(0, this.cursor) + this.inputText.slice(this.cursor + 1); this.requestRender(); return; }
    if (name === 'ctrl-a') { this.cursor = 0; this.requestRender(); return; }
    if (name === 'ctrl-e') { this.cursor = this.inputText.length; this.requestRender(); return; }
    if (name === 'ctrl-u') { this.inputText = this.inputText.slice(this.cursor); this.cursor = 0; this.requestRender(); return; }
    if (name === 'ctrl-k') { this.inputText = this.inputText.slice(0, this.cursor); this.requestRender(); return; }
    if (name === 'ctrl-w') {
      const before = this.inputText.slice(0, this.cursor);
      const trimmed = before.replace(/\s+$/, '');
      const lastSpace = trimmed.lastIndexOf(' ');
      this.inputText = (lastSpace === -1 ? '' : trimmed.slice(0, lastSpace + 1)) + this.inputText.slice(this.cursor);
      this.cursor = lastSpace === -1 ? 0 : lastSpace + 1;
      this.requestRender();
      return;
    }
    if (name === 'ctrl-l') { this.clearPane(); this.ui.setStatus('Main pane cleared.', 'info'); this.requestRender(); return; }
    if (name === 'ctrl-r') { this.ui.setStatus('History search: use ↑↓.', 'info'); this.requestRender(); return; }
    if (name === 'ctrl-o') { this.traceVisible = !this.traceVisible; this.requestRender(); return; }
    if (name === 'ctrl-end') { this.followMode = true; this.scrollOffset = 0; this.newLines = 0; this.requestRender(); return; }
    if (name === 'ctrl-d') { return; }
    if (name === 'pageup') { this.scrollOffset = Math.max(0, this.scrollOffset - 10); this.followMode = false; this.requestRender(); return; }
    if (name === 'pagedown') { this.scrollOffset = Math.min(this.pane.length, this.scrollOffset + 10); if (this.scrollOffset >= this.pane.length) { this.followMode = true; this.scrollOffset = 0; this.newLines = 0; } this.requestRender(); return; }
    if (name === 'tab') {
      if (this.inputText.startsWith('/')) this.completeCommand();
      else this.completeWord();
      return;
    }
    if (name === 'shift-tab') { this.toggleMode(); return; }
    if (name === 'enter') {
      const line = this.inputText.trim();
      this.inputText = ''; this.cursor = 0;
      this.completion = null;
      if (line) {
        this.editor.historyPush(line);
        this.historyIndex = this.editor.history.length;
        this.submitLine(line);
      }
      this.requestRender();
      return;
    }
    if (name === 'char' && char) {
      this.insertText(char);
      return;
    }
  }

  insertText(text) {
    this.inputText = this.inputText.slice(0, this.cursor) + text + this.inputText.slice(this.cursor);
    this.cursor += text.length;
    if (this.mode === 'palette' && this.palette) this.filterPalette();
    if (this.mode === 'help' && this.help) this.filterHelp();
    this.requestRender();
  }

  setInput(text) { this.inputText = text; this.cursor = text.length; this.requestRender(); }
  clearInput() { this.inputText = ''; this.cursor = 0; this.requestRender(); }

  /* -- history -- */
  historyNavigate(direction) {
    if (this.editor.history.length === 0) return;
    if (direction < 0) {
      const prev = this.editor.historyPrev();
      if (prev !== null && prev !== undefined) { this.inputText = prev; this.cursor = this.inputText.length; }
    } else {
      const next = this.editor.historyNext();
      if (next !== null && next !== undefined) { this.inputText = next; this.cursor = this.inputText.length; }
    }
    this.requestRender();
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
      ts: Date.now()
    };
    this.trace.push(step);
    switch (kind) {
      case 'thought': this.activity.thoughts += 1; break;
      case 'read': this.activity.reads += 1; break;
      case 'write': this.activity.writes += 1; break;
      case 'tool': this.activity.tools += 1; break;
      case 'command': this.activity.commands += 1; break;
      case 'error': this.activity.errors += 1; break;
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
    return formatActivity(this.activity, 80);
  }

  /* -- completion -- */
  completeCommand() {
    const text = this.inputText;
    const match = /^\/([a-zA-Z0-9_-]*)(\s.*)?$/.exec(text);
    if (!match) return;
    const partial = match[1];
    const rest = match[2] || '';
    const names = getCommandNames();
    const candidates = names.filter((n) => n.startsWith(partial));
    if (candidates.length === 1) {
      this.inputText = `/${candidates[0]}${rest ? ' ' + rest.trim() : ''}`;
      this.cursor = this.inputText.length;
    } else if (candidates.length > 1) {
      this.completion = { candidates, prefix: partial, start: 1, end: 1 + partial.length, selected: 0 };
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

  /* -- palette -- */
  openPalette() {
    this.mode = 'palette';
    const ordered = [...COMMANDS].sort((a, b) => {
      const aIsAgent = a.name === 'agents' || a.name === 'agent';
      const bIsAgent = b.name === 'agents' || b.name === 'agent';
      if (aIsAgent && !bIsAgent) return -1;
      if (!aIsAgent && bIsAgent) return 1;
      return 0;
    });
    this.palette = { items: ordered, filtered: [...ordered], selected: 0, query: '' };
    this.inputText = '/';
    this.cursor = 1;
    this.requestRender();
  }

  filterPalette() {
    const query = this.inputText.slice(1).toLowerCase();
    const p = this.palette;
    p.query = query;
    p.filtered = p.items.filter((cmd) => {
      const haystack = (cmd.name + ' ' + cmd.aliases.join(' ') + ' ' + cmd.description + ' ' + cmd.keyHint).toLowerCase();
      return !query || haystack.includes(query);
    });
    p.selected = Math.min(p.selected, p.filtered.length - 1);
    this.requestRender();
  }

  handlePaletteKey(event) {
    if (event.type === 'paste') { this.insertText(event.text); return; }
    if (event.type !== 'key') return;
    const { name, char } = event;
    if (name === 'arrow-up') { this.palette.selected = Math.max(0, this.palette.selected - 1); this.requestRender(); return; }
    if (name === 'arrow-down') { this.palette.selected = Math.min(this.palette.filtered.length - 1, this.palette.selected + 1); this.requestRender(); return; }
    if (name === 'pageup') { this.palette.selected = Math.max(0, this.palette.selected - 10); this.requestRender(); return; }
    if (name === 'pagedown') { this.palette.selected = Math.min(this.palette.filtered.length - 1, this.palette.selected + 10); this.requestRender(); return; }
    if (name === 'home') { this.palette.selected = 0; this.requestRender(); return; }
    if (name === 'end') { this.palette.selected = this.palette.filtered.length - 1; this.requestRender(); return; }
    if (name === 'enter') {
      const selected = this.palette.filtered[this.palette.selected];
      if (selected) {
        this.inputText = `/${selected.name} `;
        this.cursor = this.inputText.length;
        this.mode = 'input';
        this.palette = null;
        this.requestRender();
      } else {
        this.mode = 'input';
        this.palette = null;
        this.requestRender();
      }
      return;
    }
    if (name === 'escape') { this.mode = 'input'; this.palette = null; this.requestRender(); return; }
    if (name === 'tab') {
      const selected = this.palette.filtered[this.palette.selected];
      if (selected) {
        this.inputText = `/${selected.name} `;
        this.cursor = this.inputText.length;
        this.mode = 'input';
        this.palette = null;
      }
      this.requestRender();
      return;
    }
    if (name === 'backspace') {
      if (this.inputText.length > 1) { this.inputText = this.inputText.slice(0, -1); this.cursor = this.inputText.length; this.filterPalette(); }
      return;
    }
    if (name === 'delete') return;
    if (name === 'char' && char) { this.insertText(char); return; }
  }

  /* -- help -- */
  openHelp() {
    this.mode = 'help';
    this.help = { query: '', filtered: [...COMMANDS], selected: 0 };
    this.inputText = '?';
    this.cursor = 1;
    this.requestRender();
  }

  filterHelp() {
    const query = this.inputText.slice(1).toLowerCase();
    const h = this.help;
    h.query = query;
    h.filtered = h.items.filter((cmd) => {
      const haystack = (cmd.name + ' ' + cmd.aliases.join(' ') + ' ' + cmd.description).toLowerCase();
      return !query || haystack.includes(query);
    });
    h.selected = Math.min(h.selected, h.filtered.length - 1);
    this.requestRender();
  }

  handleHelpKey(event) {
    if (event.type === 'paste') { this.insertText(event.text); return; }
    if (event.type !== 'key') return;
    const { name, char } = event;
    if (name === 'arrow-up') { this.help.selected = Math.max(0, this.help.selected - 1); this.requestRender(); return; }
    if (name === 'arrow-down') { this.help.selected = Math.min(this.help.filtered.length - 1, this.help.selected + 1); this.requestRender(); return; }
    if (name === 'pageup') { this.help.selected = Math.max(0, this.help.selected - 10); this.requestRender(); return; }
    if (name === 'pagedown') { this.help.selected = Math.min(this.help.filtered.length - 1, this.help.selected + 10); this.requestRender(); return; }
    if (name === 'home') { this.help.selected = 0; this.requestRender(); return; }
    if (name === 'end') { this.help.selected = this.help.filtered.length - 1; this.requestRender(); return; }
    if (name === 'enter') {
      const selected = this.help.filtered[this.help.selected];
      if (selected) {
        this.inputText = `/${selected.name} `;
        this.cursor = this.inputText.length;
        this.mode = 'input';
        this.help = null;
      } else {
        this.mode = 'input';
        this.help = null;
      }
      this.requestRender();
      return;
    }
    if (name === 'escape') { this.mode = 'input'; this.help = null; this.requestRender(); return; }
    if (name === 'tab') {
      const selected = this.help.filtered[this.help.selected];
      if (selected) { this.inputText = `/${selected.name} `; this.cursor = this.inputText.length; this.mode = 'input'; this.help = null; }
      this.requestRender();
      return;
    }
    if (name === 'backspace') {
      if (this.inputText.length > 1) { this.inputText = this.inputText.slice(0, -1); this.cursor = this.inputText.length; this.filterHelp(); }
      return;
    }
    if (name === 'char' && char) { this.insertText(char); return; }
  }

  /* -- overlays -- */
  cancelOverlay() {
    this.pendingPrompt = null;
    this.pendingConfirm = null;
    this.pendingSecret = null;
    this.pendingSelect = null;
    this.inputText = '';
    this.cursor = 0;
    this.mode = 'input';
    this.ui.setStatus('Cancelled.', 'info');
    this.requestRender();
  }

  async runPrompt(options = {}) {
    return new Promise((resolve) => {
      this.pendingPrompt = { title: options.title || '', description: options.description || '', label: options.label || '>', initialValue: options.initialValue || '', validate: options.validate };
      this.inputText = options.initialValue || '';
      this.cursor = this.inputText.length;
      this.mode = 'prompt';
      this.promptResolve = resolve;
      this.requestRender();
    });
  }

  async runConfirm(options = {}) {
    return new Promise((resolve) => {
      this.pendingConfirm = { title: options.title || 'Confirm', description: options.description || '', confirmLabel: options.confirmLabel || 'Confirm', cancelLabel: options.cancelLabel || 'Cancel' };
      this.inputText = '';
      this.cursor = 0;
      this.mode = 'confirm';
      this.confirmResolve = resolve;
      this.requestRender();
    });
  }

  async runSecret(label) {
    return new Promise((resolve) => {
      this.pendingSecret = { label };
      this.inputText = '';
      this.cursor = 0;
      this.mode = 'secret';
      this.secretResolve = resolve;
      this.requestRender();
    });
  }

  async runSelect(options = {}) {
    return new Promise((resolve) => {
      this.pendingSelect = { title: options.title || 'Select', description: options.description || '', items: options.items || [] };
      this.inputText = '';
      this.cursor = 0;
      this.mode = 'select';
      this.selectResolve = resolve;
      this.requestRender();
    });
  }

  handlePromptKey(event) {
    if (event.type === 'paste') { this.insertText(event.text); return; }
    if (event.type !== 'key') return;
    if (event.name === 'enter') { const resolve = this.promptResolve; this.promptResolve = null; this.pendingPrompt = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(this.inputText); return; }
    if (event.name === 'escape') { const resolve = this.promptResolve; this.promptResolve = null; this.pendingPrompt = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(null); return; }
    if (event.name === 'backspace') { this.inputText = this.inputText.slice(0, Math.max(0, this.cursor - 1)) + this.inputText.slice(this.cursor); this.cursor = Math.max(0, this.cursor - 1); this.requestRender(); return; }
    if (event.name === 'delete') { this.inputText = this.inputText.slice(0, this.cursor) + this.inputText.slice(this.cursor + 1); this.requestRender(); return; }
    if (event.name === 'char' && event.char) { this.insertText(event.char); return; }
  }

  handleConfirmKey(event) {
    if (event.type !== 'key') return;
    if (event.name === 'enter') { const resolve = this.confirmResolve; this.confirmResolve = null; this.pendingConfirm = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(true); return; }
    if (event.name === 'escape') { const resolve = this.confirmResolve; this.confirmResolve = null; this.pendingConfirm = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(false); return; }
    if (event.name === 'char' && event.char) {
      if (event.char.toLowerCase() === 'y') { const resolve = this.confirmResolve; this.confirmResolve = null; this.pendingConfirm = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(true); return; }
      if (event.char.toLowerCase() === 'n') { const resolve = this.confirmResolve; this.confirmResolve = null; this.pendingConfirm = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(false); return; }
    }
  }

  handleSecretKey(event) {
    if (event.type !== 'key') return;
    if (event.name === 'enter') { const resolve = this.secretResolve; this.secretResolve = null; this.pendingSecret = null; const value = this.inputText; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(value); return; }
    if (event.name === 'escape') { const resolve = this.secretResolve; this.secretResolve = null; this.pendingSecret = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(null); return; }
    if (event.name === 'backspace') { this.inputText = this.inputText.slice(0, Math.max(0, this.cursor - 1)) + this.inputText.slice(this.cursor); this.cursor = Math.max(0, this.cursor - 1); this.requestRender(); return; }
    if (event.name === 'delete') { this.inputText = this.inputText.slice(0, this.cursor) + this.inputText.slice(this.cursor + 1); this.requestRender(); return; }
    if (event.name === 'char' && event.char) { this.inputText = this.inputText.slice(0, this.cursor) + event.char + this.inputText.slice(this.cursor); this.cursor += 1; this.requestRender(); return; }
  }

  handleSelectKey(event) {
    if (event.type !== 'key') return;
    if (event.name === 'enter') { const resolve = this.selectResolve; this.selectResolve = null; this.pendingSelect = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(null); return; }
    if (event.name === 'escape') { const resolve = this.selectResolve; this.selectResolve = null; this.pendingSelect = null; this.inputText = ''; this.cursor = 0; this.mode = 'input'; this.requestRender(); resolve(null); return; }
    if (event.name === 'char' && event.char) {
      const n = Number(event.char);
      if (Number.isInteger(n) && n >= 1 && n <= this.pendingSelect.items.length) {
        const resolve = this.selectResolve;
        this.selectResolve = null;
        const item = this.pendingSelect.items[n - 1];
        this.pendingSelect = null;
        this.inputText = '';
        this.cursor = 0;
        this.mode = 'input';
        this.requestRender();
        resolve(item.id);
      }
    }
  }

  /* -- line submission -- */
  async submitLine(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;

    if (trimmed === '?') { this.openHelp(); return; }
    if (trimmed.startsWith('?') && trimmed.length > 1) {
      this.openHelp();
      this.inputText = '?' + trimmed.slice(1);
      this.cursor = this.inputText.length;
      this.filterHelp();
      return;
    }

    if (trimmed.startsWith('!')) {
      this.inputText = `/shell ${trimmed.slice(1)}`;
      this.cursor = this.inputText.length;
      await this.executeCommand(this.inputText);
      return;
    }

    if (trimmed.startsWith('/')) {
      await this.executeCommand(trimmed);
      return;
    }

    await this.handleChat(trimmed);
  }

  async executeCommand(raw) {
    const match = /^\/([a-zA-Z0-9_-]+)(\s.*)?$/.exec(raw);
    if (!match) { this.ui.setStatus('Unknown command. Type /help for commands.', 'error'); this.requestRender(); return; }
    const name = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const args = rest ? rest.split(/\s+/) : [];
    const cmd = findCommand(name);
    if (!cmd) { this.ui.setStatus(`Unknown command "/${name}". Type /help for commands.`, 'error'); this.requestRender(); return; }

    if ((cmd.destructive || cmd.name === 'apk' || cmd.name === 'build-apk') && getShellMode() === MODE_PLAN) {
      if (cmd.name === 'apk' || cmd.name === 'build-apk') {
        const action = args[0] || '';
        if (action === 'build' || action === 'sign' || action === 'install') {
          this.ui.setStatus(`Plan mode: /apk ${action} is blocked. Switch to build mode with /mode build.`, 'warning');
          this.requestRender();
          return;
        }
      }
      if (cmd.destructive) {
        this.ui.setStatus(`Plan mode: /${cmd.name} is blocked. Switch to build mode with /mode build.`, 'warning');
        this.requestRender();
        return;
      }
    }

    try {
      const result = await cmd.handler({ args, ui: this.ui, json: false, passphrase: process.env.PAXI_AI_VAULT_PASSPHRASE });
      if (result && result.exit === true) {
        this.exitRequested = true;
        this.exitCode = result.code ?? 0;
        return;
      }
      if (result && result.exit === false) {
        this.ui.setStatus('Exit cancelled.', 'info');
        this.requestRender();
        return;
      }
      setSessionDirty(true);
    } catch (error) {
      this.ui.setStatus(error.message, 'error');
    }
    this.requestRender();
  }

  async handleChat(text) {
    try {
      const config = await import('../lib/config.mjs').then((m) => m.getConfig());
      if (config.aiMode === 'off') {
        this.ui.print('AI is disabled. Use /connect, /model to configure, or /help for commands.');
        return;
      }
      const { resolveConfiguredRoute } = await import('./studio.mjs');
      const { unlockProviderKeyForRequest } = await import('./studio.mjs');
      const { requestModel } = await import('./transport.mjs');
      const { redactSensitiveText } = await import('../lib/redact.mjs');
      const route = await resolveConfiguredRoute('general');
      let apiKey = null;
      if (!route.local) apiKey = await unlockProviderKeyForRequest(route.providerId);
      if (!route.local && !apiKey) {
        this.ui.print(`No API key for ${route.providerId}. Use /connect ${route.providerId} first.`);
        return;
      }
      this.activityReset();
      this.streaming = true;
      this.requestRender();
      const result = await requestModel({ providerId: route.providerId, baseUrl: route.baseUrl, apiKey, model: route.model, messages: [{ role: 'user', content: text }], maxTokens: 1800 });
      this.streaming = false;
      this.ui.print(`PAXI (${route.providerId}/${route.model}):`);
      this.ui.print(result.answer);
      setSessionDirty(true);
    } catch (error) {
      this.streaming = false;
      this.ui.setStatus(error.message, 'error');
    }
    this.requestRender();
  }

  /* -- lifecycle -- */
  async init({ continueLast = false, sessionId = null } = {}) {
    if (sessionId) {
    }
    if (continueLast) {
      const last = await readLastSession();
      if (last) { this.activeSession = last; setSessionDirty(false); this.ui.setStatus(`Resumed session ${last.id} — ${last.title}`, 'info'); }
      else this.ui.setStatus('No previous session to continue.', 'warning');
    }
    this.loadCachedSettings();
    this.requestRender();
  }

  async loadCachedSettings() {
    try { this.cachedSettings = await readJson(AI_SETTINGS_FILE, {}); } catch { this.cachedSettings = {}; }
  }

  async run() {
    this.screen.start();
    try {
      while (!this.exitRequested) {
        await new Promise((resolve) => {
          this.screen._onKey = (event) => {
            this.handleKey(event).then(resolve).catch(resolve);
          };
          this.screen._onPaste = (event) => {
            this.handleKey(event).then(resolve).catch(resolve);
          };
        });
        try { this.screen.render(); } catch (err) {
          // Render failures must not leave the terminal in alternate screen mode.
          // Restore immediately, then re-throw so the caller can decide.
          this.screen.restore();
          throw err;
        }
      }
    } finally {
      this.screen.restore();
    }
    return this.exitCode;
  }
}

/* ------------------------------------------------------------------ */
/* runReplStudio - entrypoint                                         */
/* ------------------------------------------------------------------ */

export async function runReplStudio({ input, output, env, processRef, continueLast = false, sessionId = null, cwd = process.cwd(), forceTui = false } = {}) {
  const useTui = forceTui || shouldUseTui({ noTui: false, input, output, env });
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
    if (continueLast) {
      const last = await readLastSession();
      if (last) { this.activeSession = last; setSessionDirty(false); this.ui.setStatus(`Resumed session ${last.id} — ${last.title}`, 'info'); }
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
      ''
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
    try {
      const result = await cmd.handler({ args, ui: this.ui, json: false, passphrase: process.env.PAXI_AI_VAULT_PASSPHRASE });
      if (result && result.exit === true) { this.exitRequested = true; this.exitCode = result.code ?? 0; return; }
      setSessionDirty(true);
    } catch (error) {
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
      '12': () => { this.ui.print('Use /model test [id] --yes.'); }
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
  { id: 'exit', shortcut: '0', label: 'Exit AI Studio' }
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
