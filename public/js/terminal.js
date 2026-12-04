// Terminal dans le navigateur (console de la machine) : émulateur VT100 / xterm, sans bibliothèque.
// Gère le texte et ses couleurs (16, 256, 24 bits), le gras, l'italique, le souligné, l'inversion, les déplacements du
// curseur, l'effacement, les zones de défilement, l'écran alternatif (nano, htop, vim…), les caractères de tracé de
// cadres, les touches (flèches, fonctions, Ctrl, Alt), le collage (avec « bracketed paste ») et l'historique au-dessus de
// l'écran. Les données arrivent par write() ; ce qui est tapé part par onInput, la taille par onResize.
import { PALETTE, color256 } from './ansi.js';

const DEFAULT_FG = '#f1f3f9';
const DEFAULT_BG = '#08090b';
const SCROLLBACK = 3000;
// jeu de caractères « DEC Special Graphics » (ESC ( 0) : cadres des interfaces en mode texte
const DEC_GRAPHICS = { j: '┘', k: '┐', l: '┌', m: '└', n: '┼', q: '─', t: '├', u: '┤', v: '┴', w: '┬', x: '│', a: '▒', '`': '◆', f: '°', g: '±', '~': '·', o: '⎺', s: '⎽', y: '≤', z: '≥', '{': 'π', '|': '≠', '}': '£' };
const NONE = Object.freeze({});
const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

function colorOf(c, bold) {
  if (c === null || c === undefined) return null;
  if (typeof c === 'string') return c;
  return color256(bold && c < 8 ? c + 8 : c);
}

export class Terminal {
  constructor(el, { onInput = () => {}, onResize = () => {} } = {}) {
    this.el = el;
    this.onInput = onInput;
    this.onResize = onResize;
    el.classList.add('term');
    el.innerHTML = '<div class="term-viewport" tabindex="-1"><div class="term-scrollback"></div><div class="term-screen"></div></div><textarea class="term-input" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Console"></textarea><span class="term-measure">WWWWWWWWWW</span>';
    this.viewport = el.querySelector('.term-viewport');
    this.sbEl = el.querySelector('.term-scrollback');
    this.screenEl = el.querySelector('.term-screen');
    this.input = el.querySelector('.term-input');
    this.measure = el.querySelector('.term-measure');
    this.cols = 80;
    this.rows = 24;
    this.decoder = new TextDecoder('utf-8');
    this.reset();
    this.wire();
    this.fit();
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(this.viewport);
  }

  // ---- État ---------------------------------------------------------------------------------------------
  reset() {
    this.attr = NONE;
    this.main = this.blankScreen();
    this.alt = null;
    this.lines = this.main;
    this.x = 0;
    this.y = 0;
    this.wrapPending = false;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.saved = null;
    this.modes = { appCursor: false, autowrap: true, cursor: true, bracketedPaste: false, insert: false };
    this.graphics = false;
    this.state = 0;
    this.params = '';
    this.str = '';
    this.lastChar = ' ';
    this.dirty = new Set(this.lines.map((_, i) => i));
    this.sbEl.textContent = '';
    this.schedule();
  }

  blankLine(attr = this.eraseAttr()) {
    return Array.from({ length: this.cols }, () => [' ', attr]);
  }
  blankScreen() {
    return Array.from({ length: this.rows }, () => this.blankLine(NONE));
  }
  // effacement : avec la couleur de fond en cours (comme xterm)
  eraseAttr() {
    return this.attr.bg !== undefined && this.attr.bg !== null ? { bg: this.attr.bg } : NONE;
  }
  mark(y) {
    this.dirty.add(y);
    this.schedule();
  }
  markAll() {
    for (let i = 0; i < this.rows; i++) this.dirty.add(i);
    this.schedule();
  }

  // ---- Données reçues --------------------------------------------------------------------------------------
  write(data) {
    const text = typeof data === 'string' ? data : this.decoder.decode(data, { stream: true });
    for (const ch of text) this.feed(ch);
    this.schedule();
  }

  feed(ch) {
    const code = ch.codePointAt(0);
    switch (this.state) {
      case 0: // texte
        if (code === 0x1b) {
          this.state = 1;
          return;
        }
        if (code < 0x20 || code === 0x7f) return this.control(code);
        return this.print(ch);
      case 1: // après ESC
        return this.escape(ch);
      case 2: // CSI : paramètres puis lettre finale
        if (code >= 0x40 && code <= 0x7e) {
          this.state = 0;
          return this.csi(ch, this.params);
        }
        if (code === 0x1b) {
          this.state = 1;
          return undefined;
        }
        if (code < 0x20) return this.control(code);
        this.params += ch;
        return undefined;
      case 3: // OSC (titre…) jusqu'à BEL ou ESC \
        if (code === 0x07) this.state = 0;
        else if (code === 0x1b) this.state = 6;
        return undefined;
      case 4: // désignation d'un jeu de caractères (ESC ( X)
        if (this.designating === '(') this.graphics = ch === '0';
        this.state = 0;
        return undefined;
      case 5: // DCS / APC / PM : ignorés jusqu'à ESC \
        if (code === 0x1b) this.state = 6;
        return undefined;
      case 6: // fin d'une chaîne (ESC \)
        this.state = 0;
        return undefined;
      default:
        this.state = 0;
        return undefined;
    }
  }

  control(code) {
    if (code === 0x0d) {
      this.x = 0;
      this.wrapPending = false;
    } else if (code === 0x0a || code === 0x0b || code === 0x0c) this.lineFeed();
    else if (code === 0x08) {
      if (this.x > 0) this.x--;
      this.wrapPending = false;
      this.mark(this.y);
    } else if (code === 0x09) {
      this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8);
      this.mark(this.y);
    }
    // BEL, SO, SI… : ignorés
  }

  print(ch) {
    // accent combinant : ajouté au caractère précédent
    if (/\p{M}/u.test(ch)) {
      const cell = this.lines[this.y][Math.max(0, this.x - (this.wrapPending ? 0 : 1))];
      if (cell) cell[0] += ch;
      return this.mark(this.y);
    }
    if (this.graphics && DEC_GRAPHICS[ch]) ch = DEC_GRAPHICS[ch];
    if (this.wrapPending) {
      if (this.modes.autowrap) {
        this.x = 0;
        this.lineFeed();
      }
      this.wrapPending = false;
    }
    const row = this.lines[this.y];
    if (this.modes.insert) {
      row.splice(this.x, 0, [ch, this.attr]);
      row.length = this.cols;
    } else row[this.x] = [ch, this.attr];
    this.lastChar = ch;
    if (this.x >= this.cols - 1) this.wrapPending = true;
    else this.x++;
    this.mark(this.y);
    return undefined;
  }

  lineFeed() {
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.rows - 1) this.y++;
    this.mark(this.y);
  }
  reverseIndex() {
    if (this.y === this.top) this.scrollDown(1);
    else if (this.y > 0) this.y--;
    this.mark(this.y);
  }
  scrollUp(n) {
    for (let i = 0; i < n; i++) {
      const [gone] = this.lines.splice(this.top, 1);
      // ce qui sort par le haut de l'écran principal va dans l'historique
      if (this.top === 0 && this.lines === this.main) this.pushScrollback(gone);
      this.lines.splice(this.bottom, 0, this.blankLine());
    }
    for (let i = this.top; i <= this.bottom; i++) this.dirty.add(i);
    this.schedule();
  }
  scrollDown(n) {
    for (let i = 0; i < n; i++) {
      this.lines.splice(this.bottom, 1);
      this.lines.splice(this.top, 0, this.blankLine());
    }
    for (let i = this.top; i <= this.bottom; i++) this.dirty.add(i);
    this.schedule();
  }
  pushScrollback(line) {
    const div = document.createElement('div');
    div.className = 'term-row';
    div.innerHTML = this.rowHTML(line, -1);
    this.sbEl.appendChild(div);
    while (this.sbEl.childElementCount > SCROLLBACK) this.sbEl.firstElementChild.remove();
  }

  escape(ch) {
    this.state = 0;
    switch (ch) {
      case '[':
        this.state = 2;
        this.params = '';
        break;
      case ']':
        this.state = 3;
        break;
      case 'P':
      case 'X':
      case '^':
      case '_':
        this.state = 5;
        break;
      case '(':
      case ')':
      case '*':
      case '+':
      case '#':
        this.designating = ch;
        this.state = 4;
        break;
      case '7':
        this.saveCursor();
        break;
      case '8':
        this.restoreCursor();
        break;
      case 'D':
        this.lineFeed();
        break;
      case 'E':
        this.x = 0;
        this.lineFeed();
        break;
      case 'M':
        this.reverseIndex();
        break;
      case 'c':
        this.reset();
        break;
      default:
        // ESC = / ESC > (pavé numérique) et le reste : ignorés
        break;
    }
  }

  saveCursor() {
    this.saved = { x: this.x, y: this.y, attr: this.attr, graphics: this.graphics };
  }
  restoreCursor() {
    if (!this.saved) return;
    Object.assign(this, { x: Math.min(this.saved.x, this.cols - 1), y: Math.min(this.saved.y, this.rows - 1), attr: this.saved.attr, graphics: this.saved.graphics });
    this.wrapPending = false;
    this.mark(this.y);
  }

  eraseCells(y, from, to) {
    const row = this.lines[y];
    const attr = this.eraseAttr();
    for (let i = Math.max(0, from); i < Math.min(this.cols, to); i++) row[i] = [' ', attr];
    this.mark(y);
  }

  setAltScreen(on, saveCursor) {
    if (on && !this.alt) {
      if (saveCursor) this.saveCursor();
      this.alt = this.blankScreen();
      this.lines = this.alt;
    } else if (!on && this.alt) {
      this.alt = null;
      this.lines = this.main;
      if (saveCursor) this.restoreCursor();
    }
    this.markAll();
  }

  csi(final, raw) {
    const priv = /^[?>=!]/.test(raw) ? raw[0] : '';
    const body = (priv ? raw.slice(1) : raw).replace(/[ -/]+$/, '');
    const inter = (raw.match(/[ -/]+$/) || [''])[0];
    const p = body.split(/[;:]/).map((v) => (v === '' ? null : Number(v)));
    const n = (i = 0, d = 1) => (p[i] === null || p[i] === undefined || Number.isNaN(p[i]) || p[i] === 0 ? d : p[i]);
    const clampX = (v) => Math.max(0, Math.min(this.cols - 1, v));
    const clampY = (v) => Math.max(0, Math.min(this.rows - 1, v));
    if (inter) {
      if (final === 'p' && inter === '!') this.reset(); // réinitialisation douce
      return; // style du curseur (CSI … q) et autres : ignorés
    }
    this.wrapPending = false;
    const y0 = this.y;
    switch (final) {
      case '@': {
        const row = this.lines[this.y];
        row.splice(this.x, 0, ...Array.from({ length: n() }, () => [' ', this.eraseAttr()]));
        row.length = this.cols;
        this.mark(this.y);
        break;
      }
      case 'A':
        this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - n());
        break;
      case 'B':
        this.y = Math.min(this.y <= this.bottom ? this.bottom : this.rows - 1, this.y + n());
        break;
      case 'C':
      case 'a':
        this.x = clampX(this.x + n());
        break;
      case 'D':
        this.x = clampX(this.x - n());
        break;
      case 'E':
        this.y = clampY(this.y + n());
        this.x = 0;
        break;
      case 'F':
        this.y = clampY(this.y - n());
        this.x = 0;
        break;
      case 'G':
      case '`':
        this.x = clampX(n() - 1);
        break;
      case 'H':
      case 'f':
        this.y = clampY(n(0) - 1);
        this.x = clampX(n(1) - 1);
        break;
      case 'J': {
        const mode = p[0] || 0;
        if (mode === 0) {
          this.eraseCells(this.y, this.x, this.cols);
          for (let i = this.y + 1; i < this.rows; i++) this.eraseCells(i, 0, this.cols);
        } else if (mode === 1) {
          this.eraseCells(this.y, 0, this.x + 1);
          for (let i = 0; i < this.y; i++) this.eraseCells(i, 0, this.cols);
        } else if (mode === 2) {
          for (let i = 0; i < this.rows; i++) this.eraseCells(i, 0, this.cols);
        } else if (mode === 3) this.sbEl.textContent = '';
        break;
      }
      case 'K': {
        const mode = p[0] || 0;
        if (mode === 0) this.eraseCells(this.y, this.x, this.cols);
        else if (mode === 1) this.eraseCells(this.y, 0, this.x + 1);
        else this.eraseCells(this.y, 0, this.cols);
        break;
      }
      case 'L':
        if (this.y >= this.top && this.y <= this.bottom) {
          for (let i = 0; i < n(); i++) {
            this.lines.splice(this.bottom, 1);
            this.lines.splice(this.y, 0, this.blankLine());
          }
          for (let i = this.y; i <= this.bottom; i++) this.dirty.add(i);
        }
        break;
      case 'M':
        if (this.y >= this.top && this.y <= this.bottom) {
          for (let i = 0; i < n(); i++) {
            this.lines.splice(this.y, 1);
            this.lines.splice(this.bottom, 0, this.blankLine());
          }
          for (let i = this.y; i <= this.bottom; i++) this.dirty.add(i);
        }
        break;
      case 'P': {
        const row = this.lines[this.y];
        row.splice(this.x, n());
        while (row.length < this.cols) row.push([' ', this.eraseAttr()]);
        this.mark(this.y);
        break;
      }
      case 'S':
        if (!priv) this.scrollUp(n());
        break;
      case 'T':
        if (!priv && p.length <= 1) this.scrollDown(n());
        break;
      case 'X':
        this.eraseCells(this.y, this.x, this.x + n());
        break;
      case 'b':
        for (let i = 0; i < n(); i++) this.print(this.lastChar);
        break;
      case 'c':
        if (priv === '>') this.onInput('\x1b[>0;10;0c');
        else if (!priv) this.onInput('\x1b[?1;2c');
        break;
      case 'd':
        this.y = clampY(n() - 1);
        break;
      case 'e':
        this.y = clampY(this.y + n());
        break;
      case 'h':
      case 'l':
        this.setModes(priv, p, final === 'h');
        break;
      case 'm':
        if (!priv) this.sgr(p);
        break;
      case 'n':
        if (p[0] === 5) this.onInput('\x1b[0n');
        else if (p[0] === 6) this.onInput(`\x1b[${this.y + 1};${this.x + 1}R`);
        break;
      case 'r':
        if (!priv) {
          const top = n(0) - 1;
          const bottom = (p[1] ? p[1] : this.rows) - 1;
          if (top < bottom && bottom < this.rows) {
            this.top = top;
            this.bottom = bottom;
          }
          this.x = 0;
          this.y = 0;
        }
        break;
      case 's':
        if (!priv) this.saveCursor();
        break;
      case 'u':
        if (!priv) this.restoreCursor();
        break;
      default:
        break; // fenêtre (t), souris… : ignorés
    }
    this.mark(y0);
    this.mark(this.y);
  }

  setModes(priv, p, on) {
    for (const m of p) {
      if (priv === '?') {
        if (m === 1) this.modes.appCursor = on;
        else if (m === 7) this.modes.autowrap = on;
        else if (m === 25) this.modes.cursor = on;
        else if (m === 47 || m === 1047) this.setAltScreen(on, false);
        else if (m === 1049) this.setAltScreen(on, true);
        else if (m === 2004) this.modes.bracketedPaste = on;
      } else if (m === 4) this.modes.insert = on;
    }
    this.mark(this.y);
  }

  sgr(p) {
    if (!p.length) p = [0];
    const a = { ...this.attr };
    for (let i = 0; i < p.length; i++) {
      const v = p[i] ?? 0;
      if (v === 0) {
        for (const k of Object.keys(a)) delete a[k];
      } else if (v === 1) a.bold = true;
      else if (v === 2) a.faint = true;
      else if (v === 3) a.italic = true;
      else if (v === 4) a.underline = true;
      else if (v === 7) a.inverse = true;
      else if (v === 8) a.hidden = true;
      else if (v === 9) a.strike = true;
      else if (v === 21 || v === 22) {
        delete a.bold;
        delete a.faint;
      } else if (v === 23) delete a.italic;
      else if (v === 24) delete a.underline;
      else if (v === 27) delete a.inverse;
      else if (v === 28) delete a.hidden;
      else if (v === 29) delete a.strike;
      else if (v >= 30 && v <= 37) a.fg = v - 30;
      else if (v === 39) delete a.fg;
      else if (v >= 40 && v <= 47) a.bg = v - 40;
      else if (v === 49) delete a.bg;
      else if (v >= 90 && v <= 97) a.fg = v - 90 + 8;
      else if (v >= 100 && v <= 107) a.bg = v - 100 + 8;
      else if (v === 38 || v === 48) {
        const key = v === 38 ? 'fg' : 'bg';
        if (p[i + 1] === 5) {
          a[key] = p[i + 2] ?? 0;
          i += 2;
        } else if (p[i + 1] === 2) {
          // 38;2;r;g;b (ou 38:2::r:g:b, avec un espace de couleur vide)
          const rgb = p.slice(i + 2, i + 6).filter((x) => x !== null);
          const [r, g, b] = rgb.length >= 3 ? rgb.slice(-3) : [0, 0, 0];
          a[key] = `rgb(${r},${g},${b})`;
          i += p[i + 2] === null ? 5 : 4;
        }
      }
    }
    this.attr = Object.keys(a).length ? a : NONE;
  }

  // ---- Affichage ----------------------------------------------------------------------------------------------
  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.render();
    });
  }

  style(attr) {
    if (attr === NONE) return '';
    let fg = colorOf(attr.fg, attr.bold);
    let bg = colorOf(attr.bg, false);
    if (attr.inverse) [fg, bg] = [bg || DEFAULT_BG, fg || DEFAULT_FG];
    const css = [];
    if (fg) css.push(`color:${fg}`);
    if (bg) css.push(`background:${bg}`);
    if (attr.bold) css.push('font-weight:700');
    if (attr.faint) css.push('opacity:.6');
    if (attr.italic) css.push('font-style:italic');
    const deco = [attr.underline && 'underline', attr.strike && 'line-through'].filter(Boolean);
    if (deco.length) css.push(`text-decoration:${deco.join(' ')}`);
    if (attr.hidden) css.push('color:transparent');
    return css.join(';');
  }

  rowHTML(row, cursorX) {
    let out = '';
    let run = '';
    let runAttr = null;
    const flush = () => {
      if (!run) return;
      const st = this.style(runAttr);
      out += st ? `<span style="${st}">${esc(run)}</span>` : esc(run);
      run = '';
    };
    for (let i = 0; i < row.length; i++) {
      const [ch, attr] = row[i];
      if (i === cursorX) {
        flush();
        const st = this.style(attr);
        out += `<span class="term-cursor"${st ? ` style="${st}"` : ''}>${esc(ch)}</span>`;
        runAttr = null;
        continue;
      }
      if (attr !== runAttr) {
        flush();
        runAttr = attr;
      }
      run += ch;
    }
    flush();
    return out;
  }

  render() {
    // une ligne par rangée de l'écran
    while (this.screenEl.childElementCount < this.rows) {
      const div = document.createElement('div');
      div.className = 'term-row';
      this.screenEl.appendChild(div);
    }
    while (this.screenEl.childElementCount > this.rows) this.screenEl.lastElementChild.remove();
    if (this.cursorRow !== undefined && this.cursorRow !== this.y) this.dirty.add(this.cursorRow);
    this.dirty.add(this.y);
    for (const y of this.dirty) {
      const div = this.screenEl.children[y];
      if (!div || !this.lines[y]) continue;
      const cx = this.modes.cursor && y === this.y ? Math.min(this.x, this.cols - 1) : -1;
      div.innerHTML = this.rowHTML(this.lines[y], cx);
    }
    this.cursorRow = this.y;
    this.dirty.clear();
    // reste en bas tant que l'utilisateur ne remonte pas dans l'historique
    if (this.stick) this.viewport.scrollTop = this.viewport.scrollHeight;
  }

  // ---- Taille ---------------------------------------------------------------------------------------------------
  fit() {
    const rect = this.measure.getBoundingClientRect();
    const cw = rect.width / 10;
    const ch = rect.height;
    if (!cw || !ch) return;
    const style = getComputedStyle(this.viewport);
    const w = this.viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const h = this.viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const cols = Math.max(20, Math.floor(w / cw));
    const rows = Math.max(5, Math.floor(h / ch));
    if (cols === this.cols && rows === this.rows) return;
    this.resize(cols, rows);
    this.onResize(cols, rows);
  }

  resize(cols, rows) {
    const adjust = (lines, keepCursor) => {
      for (const row of lines) {
        if (row.length > cols) row.length = cols;
        while (row.length < cols) row.push([' ', NONE]);
      }
      // moins de lignes : celles du haut partent dans l'historique (le curseur reste visible)
      while (lines.length > rows) {
        if (keepCursor && this.y >= rows) {
          const [gone] = lines.splice(0, 1);
          if (lines === this.main) this.pushScrollback(gone);
          this.y--;
        } else lines.pop();
      }
      while (lines.length < rows) lines.push(Array.from({ length: cols }, () => [' ', NONE]));
    };
    this.cols = cols;
    this.rows = rows;
    adjust(this.main, this.lines === this.main);
    if (this.alt) adjust(this.alt, true);
    this.x = Math.min(this.x, cols - 1);
    this.y = Math.min(this.y, rows - 1);
    this.top = 0;
    this.bottom = rows - 1;
    this.wrapPending = false;
    this.markAll();
  }

  // ---- Clavier, collage, sélection ---------------------------------------------------------------------------
  wire() {
    const send = (s) => this.onInput(s);
    this.stick = true;
    this.viewport.addEventListener('scroll', () => {
      const v = this.viewport;
      this.stick = v.scrollHeight - v.scrollTop - v.clientHeight < 8;
    });
    const key = (e) => {
      const mod = (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
      const csiMod = (c, letter) => (mod ? `\x1b[1;${mod + 1}${letter}` : c);
      const arrows = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' };
      if (arrows[e.key]) return csiMod(this.modes.appCursor ? `\x1bO${arrows[e.key]}` : `\x1b[${arrows[e.key]}`, arrows[e.key]);
      const tilde = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 };
      if (tilde[e.key]) return mod ? `\x1b[${tilde[e.key]};${mod + 1}~` : `\x1b[${tilde[e.key]}~`;
      const ss3 = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' };
      if (ss3[e.key]) return mod ? `\x1b[1;${mod + 1}${ss3[e.key]}` : `\x1bO${ss3[e.key]}`;
      if (e.key === 'Home') return csiMod(this.modes.appCursor ? '\x1bOH' : '\x1b[H', 'H');
      if (e.key === 'End') return csiMod(this.modes.appCursor ? '\x1bOF' : '\x1b[F', 'F');
      if (e.key === 'Enter') return e.altKey ? '\x1b\r' : '\r';
      if (e.key === 'Backspace') return e.ctrlKey ? '\x08' : e.altKey ? '\x1b\x7f' : '\x7f';
      if (e.key === 'Tab') return e.shiftKey ? '\x1b[Z' : '\t';
      if (e.key === 'Escape') return '\x1b';
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1) {
        const c = e.key.toLowerCase();
        if (c >= 'a' && c <= 'z') return String.fromCharCode(c.charCodeAt(0) - 96);
        const map = { ' ': '\x00', '@': '\x00', '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', _: '\x1f', '/': '\x1f' };
        if (map[e.key] !== undefined) return map[e.key];
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1) return `\x1b${e.key}`;
      return null;
    };
    const onKey = (e, fromViewport) => {
      if (e.isComposing) return;
      // Maj + Page haut / bas : faire défiler l'historique
      if (e.shiftKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
        this.viewport.scrollTop += (e.key === 'PageUp' ? -1 : 1) * this.viewport.clientHeight * 0.9;
        e.preventDefault();
        return;
      }
      // copier : Ctrl+Maj+C, ou Ctrl+C quand du texte est sélectionné ; coller : Ctrl+V, Ctrl+Maj+V
      const selected = String(window.getSelection?.() || '');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && (e.shiftKey || e.metaKey || selected)) return;
      if (e.metaKey) return;
      // après une sélection à la souris, le clavier revient au terminal (le texte tapé arrive dans le champ caché)
      if (fromViewport) this.focus();
      if (e.ctrlKey && (e.key === 'v' || e.key === 'V')) return;
      const seq = key(e);
      if (seq === null) return;
      e.preventDefault();
      this.stick = true;
      this.viewport.scrollTop = this.viewport.scrollHeight;
      send(seq);
    };
    this.input.addEventListener('keydown', (e) => onKey(e, false));
    this.viewport.addEventListener('keydown', (e) => onKey(e, true));
    // texte tapé (y compris les accents et la saisie sur téléphone)
    this.input.addEventListener('input', () => {
      const v = this.input.value;
      this.input.value = '';
      if (v) {
        this.stick = true;
        send(v.replace(/\n/g, '\r'));
      }
    });
    this.el.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = (e.clipboardData?.getData('text/plain') || '').replace(/\r?\n/g, '\r');
      if (text) send(this.modes.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text);
    });
    // un clic place le clavier dans le terminal (sans empêcher de sélectionner du texte)
    this.el.addEventListener('mouseup', () => {
      if (!String(window.getSelection?.() || '')) this.focus();
    });
    this.input.addEventListener('focus', () => this.el.classList.add('focused'));
    this.input.addEventListener('blur', () => this.el.classList.remove('focused'));
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  clear() {
    this.reset();
  }

  dispose() {
    this.ro?.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
  }
}
