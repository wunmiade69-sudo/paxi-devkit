/**
 * PAXI AI Studio REPL - full-screen interactive shell.
 *
 * StudioRepl ties together TerminalScreen, KeyReader, LineEditor and the
 * command registry into a modal full-screen TUI:
 *
 *   - Input mode: typing commands/messages with full keybindings
 *   - Palette mode: / opens fuzzy command palette
 *   - Help mode: ? opens searchable help overlay
 *   - Prompt/confirm overlays for secrets and confirmations
 *
 * LineUi provides the non-TTY adapter for `paxi ai studio --no-tui`.
 */

import { TerminalScreen, LineEditor, ANSI, stylize, terminalSize, colorsEnabled, shouldUseTui } from './tui.mjs';
import { COMMANDS, findCommand, getCommandNames, parseFlags, secretMask, getShellMode, setShellMode, isSessionDirty, setSessionDirty, MODE_PLAN, MODE_BUILD, PROVIDERS, AI_HISTORY_FILE, AI_SETTINGS_FILE, readLastSession, writeLastSession, listSessions, readSession, writeSessionFile, removeSession, appendHistory } from './registry.mjs';
import { readJson, writeJsonSecure } from '../lib/safe-store.mjs';
import { VERSION } from '../lib/version.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface as createReadlineInterface } from 'node:readline/promises';

/* ------------------------------------------------------------------ */
/* UI adapter contract                                                */
/* ------------------------------------------------------------------ */

// The UI adapter is what command handlers use to print, prompt, confirm,
// and request secrets. Two implementations: TuiUi (full screen) and LineUi (line mode).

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

  clearPane() { this.screen.clear(); this.repl.scrollOffset = 0; }

  printLines(lines, options = {}) {
    const source = Array.isArray(lines) ? lines : [lines];
    const tone = options.tone || 'info';
    const prefix = tone === 'error' ? stylize.red('✖ ') : tone === 'warning' ? stylize.yellow('! ') : tone === 'success' ? stylize.green('✓ ') : tone === 'info' ? stylize.dim('· ') : '';
    for (const item of source) {
      const text = typeof item === 'object' ? JSON.stringify(item) : String(item);
      for (const line of text.split(/\r?\n/)) this.repl.addPaneLine(prefix + line);
    }
    this.repl.requestRender();
  }

  print(text) { this.printLines([text]); }

  async prompt(options = {}) {
    return this.repl.runPrompt(options);
  }

  async confirm(options = {}) {
    return this.repl.runConfirm(options);
  }

  async secret(label) {
    return this.repl.runSecret(label);
  }

  async select(options = {}) {
    return this.repl.runSelect(options);
  }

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

  async secret(label) {
    return askLine(this.input, this.output, label, true);
  }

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
  // Non-TTY stdin: read a single line from the stream directly.
  // readline.question() blocks until EOF on piped stdin, so we handle it manually.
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
    this.pane = []; // scrollable pane lines: [{ text, tone }]
    this.scrollOffset = 0;
    this.inputText = '';
    this.cursor = 0;
    this.mode = 'input'; // input | palette | help | prompt | confirm | secret | select
    this.exitRequested = false;
    this.exitCode = 0;
    this.activeSession = null;
    this.renderScheduled = false;
    this._boundRender = () => this.requestRender();

    // Overlay state
    this.palette = null; // { items, filtered, selected, query }
    this.help = null;    // { query, filtered, selected }
    this.pendingPrompt = null;
    this.pendingConfirm = null;
    this.pendingSecret = null;
    this.pendingSelect = null;

    // Completion state
    this.completion = null; // { candidates, selected, prefix, start, end }

    // History
    this.history = [];
    this.historyIndex = -1;

    // Activity tracking for current turn
    this.activity = { thoughts: 0, reads: 0, writes: 0, tools: 0, commands: 0, errors: 0 };
    this.trace = []; // { kind, name, status, durationMs, args, result, error }
    this.traceVisible = false;
    this.streaming = false;
    this.cachedSettings = null;

    // Last render output (for diff)
    this.lastRender = '';
  }

  /* -- pane -- */
  addPaneLine(text, tone = 'info') {
    this.pane.push({ text, tone });
    // Trim to reasonable size
    if (this.pane.length > 10000) this.pane = this.pane.slice(-5000);
  }

  clearPane() { this.pane = []; this.scrollOffset = 0; }

  printLines(lines, options = {}) {
    const tone = options.tone || 'info';
    for (const line of Array.isArray(lines) ? lines : [lines]) {
      for (const part of String(line).split(/\r?\n/)) this.addPaneLine(part, tone);
    }
    this.requestRender();
  }

  requestRender() {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    setTimeout(() => { this.renderScheduled = false; this.render(); }, 0);
  }

  render() {
    const { columns, rows } = this.screen.size;
    this.screen.clear();
    const headerRows = 2;
    const footerRows = 2;
    const bodyRows = rows - headerRows - footerRows - 1; // -1 for input line

    // Header
    this.screen.write(0, stylize.bold(`PAXI AI STUDIO  v${VERSION}`), { bold: true, color: stylize.blue('') && undefined });
    // Build header line 2: status bar badges
    const mode = getShellMode();
    let agentBadge = '';
    let modelBadge = '';
    let variantBadge = '';
    const st = this.cachedSettings || {};
    const activeAgent = st.activeAgent || '(none)';
    if (activeAgent !== '(none)') agentBadge = ` · ${activeAgent}`;
    if (st.defaultModel) modelBadge = ` · ${st.defaultModel.slice(0, 20)}${st.defaultModel.length > 20 ? '…' : ''}`;
    if (st.variant) variantBadge = ` · ${st.variant}`;
    this.screen.write(1, `Status: AI ${this.env.PAXI_AI_MODE || 'off'} · MODE: ${mode}${agentBadge}${modelBadge}${variantBadge} · Session ${this.activeSession?.id || 'none'} · Theme ${this.ui.theme}`, { color: stylize.gray('') && undefined });

    // Body: pane
    const visible = this.pane.slice(this.scrollOffset, this.scrollOffset + bodyRows);
    for (let i = 0; i < bodyRows; i += 1) {
      const line = visible[i];
      const attr = {};
      if (line) {
        this.screen.write(headerRows + i, line.text, { tone: line.tone });
      } else {
        this.screen.write(headerRows + i, '', {});
      }
    }

    // Status / footer line
    const statusLine = this.statusText();
    const actSummary = this.activitySummary();
    const actLine = actSummary ? stylize.dim(actSummary) : '';
    this.screen.write(rows - 2, statusLine + (actLine ? `  ${actLine}` : ''), { bold: true });

    // Key hints
    const hints = this.mode === 'input' ? ' / commands · ? help · ↑↓ history · Tab complete · Ctrl+C cancel · Ctrl+L clear · Esc never exits' : ' Esc close · ↑↓ navigate · Enter select';
    this.screen.write(rows - 1, stylize.dim(hints), { color: stylize.gray('') && undefined });

    // Input line
    const inputPrompt = this.mode === 'input' ? 'paxi › ' : (this.mode === 'palette' ? 'palette › ' : (this.mode === 'help' ? 'help › ' : '› '));
    const display = this.mode === 'input' || this.mode === 'palette' || this.mode === 'help' ? this.inputText : '';
    const cursorPos = this.mode === 'input' ? this.cursor : display.length;
    const inputLine = inputPrompt + display;
    this.screen.write(rows - 1, '', {}); // ensure footer cleared
    // Overwrite bottom line with input
    this.screen.write(rows - 1, inputLine + stylize.dim(' '), {});

    // Cursor position (approximate ANSI)
    this.screen.writeRaw(`\x1b[${rows};${Math.min(cursorPos + inputPrompt.length + 1, columns)}H`);

    // Palette overlay
    if (this.mode === 'palette' && this.palette) {
      this.renderPalette(columns, rows);
    }

    // Help overlay
    if (this.mode === 'help' && this.help) {
      this.renderHelp(columns, rows);
    }

    // Prompt/confirm/secret/select overlays
    if (this.pendingPrompt || this.pendingConfirm || this.pendingSecret || this.pendingSelect) {
      this.renderOverlay(columns, rows);
    }

    // Trace overlay (Ctrl+O)
    if (this.traceVisible) {
      this.renderTrace(columns, rows);
    }

    this.screen.render();
  }

  statusText() {
    const tone = this.ui.statusTone || 'info';
    const prefix = tone === 'error' ? stylize.red('✖ ') : tone === 'warning' ? stylize.yellow('! ') : tone === 'success' ? stylize.green('✓ ') : stylize.dim('· ');
    return prefix + this.ui.statusText;
  }

  /* -- palette rendering -- */
  renderPalette(columns, rows) {
    const p = this.palette;
    const startRow = 2;
    const narrow = columns < 72;
    const rowsPerItem = narrow ? 2 : 1;
    const available = Math.max(1, Math.floor((rows - startRow - 4) / rowsPerItem));
    const filtered = p.filtered;
    const selected = Math.max(0, Math.min(p.selected, filtered.length - 1));
    // Scroll the palette view
    let viewStart = 0;
    if (selected >= viewStart + available) viewStart = selected - available + 1;
    if (selected < viewStart) viewStart = selected;

    // Title
    this.screen.write(startRow, stylize.bold('Command palette — type to filter, Enter to run, Esc to close'), { bold: true });
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) { this.screen.write(startRow + 1 + i, '', {}); continue; }
      const isSel = idx === selected;
      const prefix = isSel ? stylize.bold('▸ ') : '  ';
      const name = stylize.bold(`/${item.name}`);
      const alias = item.aliases.length ? stylize.dim(` (${item.aliases.map((a) => `/${a}`).join(', ')})`) : '';
      const desc = item.description;

      let line;
      if (narrow) {
        // Stack description underneath the command
        line = `${prefix}${name}${alias}`;
        const descLine = `    ${stylize.dim(desc)}`;
        this.screen.write(startRow + 1 + i * 2, line, { bold: isSel });
        this.screen.write(startRow + 2 + i * 2, descLine, {});
        continue;
      }
      // Two-column: name left, description right
      const nameCol = `${prefix}${name}${alias}`;
      const nameWidth = Math.min(columns / 2 - 2, 26);
      const paddedName = nameCol.length > nameWidth ? nameCol.slice(0, nameWidth - 1) + '…' : nameCol.padEnd(nameWidth);
      const descCol = stylize.dim(desc);
      line = `${paddedName}  ${descCol}`;
      if (line.length > columns - 2) line = line.slice(0, columns - 5) + '…';
      this.screen.write(startRow + 1 + i, line, { bold: isSel });
    }
  }

  renderHelp(columns, rows) {
    const h = this.help;
    const startRow = 2;
    const available = rows - startRow - 4;
    const filtered = h.filtered;
    const selected = Math.max(0, Math.min(h.selected, filtered.length - 1));
    let viewStart = 0;
    if (selected >= viewStart + available) viewStart = selected - available + 1;
    if (selected < viewStart) viewStart = selected;

    this.screen.write(startRow, stylize.bold(`Help search "${h.query}" — Enter to run, Esc to close`), { bold: true });
    for (let i = 0; i < available; i += 1) {
      const idx = viewStart + i;
      const item = filtered[idx];
      if (!item) { this.screen.write(startRow + 1 + i, '', {}); continue; }
      const isSel = idx === selected;
      const prefix = isSel ? stylize.bold('▸ ') : '  ';
      const line = `${prefix}/${item.name} — ${item.description}`;
      this.screen.write(startRow + 1 + i, line, { bold: isSel });
    }
  }

  renderOverlay(columns, rows) {
    const startRow = Math.floor(rows / 2) - 3;
    const title = this.pendingPrompt ? this.pendingPrompt.title : this.pendingConfirm ? this.pendingConfirm.title : this.pendingSecret ? 'Enter secret (hidden):' : this.pendingSelect ? this.pendingSelect.title : '';
    const desc = this.pendingPrompt ? this.pendingPrompt.description : this.pendingConfirm ? this.pendingConfirm.description : this.pendingSecret ? this.pendingSecret.label : this.pendingSelect ? this.pendingSelect.description : '';
    this.screen.write(startRow, stylize.bold(title), { bold: true });
    if (desc) this.screen.write(startRow + 1, stylize.dim(desc), {});
    const inputRow = startRow + 2;
    const display = this.pendingSecret ? '•'.repeat(this.inputText.length) : this.inputText;
    this.screen.write(inputRow, `> ${display}`, {});
    this.screen.writeRaw(`\x1b[${inputRow + 1};${Math.min(3 + display.length, columns - 1)}H`);
  }

  renderTrace(columns, rows) {
    const startRow = 2;
    const available = rows - startRow - 4;
    this.screen.write(startRow, stylize.bold('Trace — ↑/↓ navigate, Enter expand, Esc close'), { bold: true });
    const steps = this.trace;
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
      if (line.length > columns - 2) line = line.slice(0, columns - 5) + '…';
      this.screen.write(startRow + 1 + i, line, {});
    }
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
        // Second ctrl-c or no input: exit
        this.exitRequested = true;
        this.exitCode = 0;
        return;
      }
      // In overlays: cancel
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
      // Empty input + no overlay: Esc does nothing (never exits)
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

    // Input mode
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

    // Navigation / editing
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
    if (name === 'ctrl-d') { /* ignored when input non-empty; ignored when empty */ return; }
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
    // j/k in input mode never steal characters (they're not bound in input mode)
  }

  insertText(text) {
    this.inputText = this.inputText.slice(0, this.cursor) + text + this.inputText.slice(this.cursor);
    this.cursor += text.length;
    // In palette/help mode, typing filters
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
    // Mark the last matching trace step as completed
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
    const a = this.activity;
    const parts = [];
    const push = (label, count, singular, plural) => {
      if (count > 0) parts.push(`${count} ${count === 1 ? singular : plural}`);
    };
    push('thoughts', a.thoughts, 'thought', 'thoughts');
    push('reads', a.reads, 'read', 'reads');
    push('writes', a.writes, 'write', 'writes');
    push('tools', a.tools, 'tool', 'tools');
    push('commands', a.commands, 'command', 'commands');
    push('errors', a.errors, 'error', 'errors');
    return parts.length ? `+ ${parts.join(', ')}` : '';
  }

  /* -- completion -- */
  completeCommand() {
    const text = this.inputText;
    // /command or /command args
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
    // Simple word completion: providers, models, session ids
    const words = this.inputText.split(/\s+/);
    const last = words[words.length - 1];
    const cursorAt = this.inputText.length - last.length;
    // Try providers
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
    // Put agent-related commands at the front of the palette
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
        // Auto-submit? No, wait for user to press enter again or type args.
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
      // y/n quick select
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

    // ? on empty input opens help; ?query searches
    if (trimmed === '?') { this.openHelp(); return; }
    if (trimmed.startsWith('?') && trimmed.length > 1) {
      this.openHelp();
      this.inputText = '?' + trimmed.slice(1);
      this.cursor = this.inputText.length;
      this.filterHelp();
      return;
    }

    // !cmd maps to /shell
    if (trimmed.startsWith('!')) {
      this.inputText = `/shell ${trimmed.slice(1)}`;
      this.cursor = this.inputText.length;
      await this.executeCommand(this.inputText);
      return;
    }

    // /command
    if (trimmed.startsWith('/')) {
      await this.executeCommand(trimmed);
      return;
    }

    // Plain text: treat as chat / message to AI
    await this.handleChat(trimmed);
  }

  async executeCommand(raw) {
    const match = /^\/([a-zA-Z0-9_-]+)(\s.*)?$/.exec(raw);
    if (!match) { this.ui.setStatus(`Unknown command. Type /help for commands.`, 'error'); this.requestRender(); return; }
    const name = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const args = rest ? rest.split(/\s+/) : [];
    const cmd = findCommand(name);
    if (!cmd) { this.ui.setStatus(`Unknown command "/${name}". Type /help for commands.`, 'error'); this.requestRender(); return; }

    // Plan mode guard for destructive / write commands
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
        // exit cancelled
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
    // Plain text: try to route to AI if configured, otherwise echo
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
      const result = await requestModel({ providerId: route.providerId, baseUrl: route.baseUrl, apiKey, model: route.model, messages: [{ role: 'user', content: text }], maxTokens: 1800 });
      this.ui.print(`PAXI (${route.providerId}/${route.model}):`);
      this.ui.print(result.answer);
      setSessionDirty(true);
    } catch (error) {
      this.ui.setStatus(error.message, 'error');
    }
    this.requestRender();
  }

  /* -- lifecycle -- */
  async init({ continueLast = false, sessionId = null } = {}) {
    if (sessionId) {
      const { readSession } = await import('./registry.mjs');
      // readSession is not exported; use local
    }
    if (continueLast) {
      const last = await readLastSession();
      if (last) { this.activeSession = last; setSessionDirty(false); this.ui.setStatus(`Resumed session ${last.id} — ${last.title}`, 'info'); }
      else this.ui.setStatus('No previous session to continue.', 'warning');
    }
    this.ui.print(`PAXI AI Studio v${VERSION} — Type /help for commands, /connect to add a provider, or start typing to chat.`);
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
        this.screen.render();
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

export async function runReplStudio({ input, output, env, processRef, continueLast = false, sessionId = null, cwd = process.cwd() } = {}) {
  if (!shouldUseTui({ noTui: false, input, output, env })) {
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
        if (raw === null) break; // EOF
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
    // Legacy menu actions mapped to commands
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
      '11': () => this.executeCommand('/model installed'),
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

async function runLineStudio({ input, output, env, processRef, continueLast = false, sessionId = null, cwd = process.cwd() } = {}) {
  const ui = new LineUi({ input, output });
  const repl = new LineRepl({ ui, env, processRef, cwd });
  await repl.init({ continueLast, sessionId });
  return repl.run();
}

/* ------------------------------------------------------------------ */
/* createLineUi - factory                                             */
/* ------------------------------------------------------------------ */

export function createLineUi({ input = process.stdin, output = process.stdout } = {}) {
  return new LineUi({ input, output });
}
