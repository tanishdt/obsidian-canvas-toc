'use strict';

const { Plugin, PluginSettingTab, Setting, Platform, TFile, resolveSubpath, setIcon, Notice } = require('obsidian');

const DEFAULT_SETTINGS = {
  enabled: true,
  minItems: 1,
  includeHeadings: true,
  includePlainCards: true,
  includeAttachments: true,
  maxLevel: 6,
  order: 'rows',
  panelWidth: 280,
  rightOffset: 14,
  closeDelay: 250,
};

const POLL_MS = 250;
const SAME_ZOOM_DELTA = 0.01; // Obsidian rounds near-zero zoom deltas.

function viewportOf(canvas, target = false) {
  return target
    ? { x: canvas.tx, y: canvas.ty, zoom: canvas.tZoom }
    : { x: canvas.x, y: canvas.y, zoom: canvas.zoom };
}

function isViewportValid(viewport) {
  return [viewport.x, viewport.y, viewport.zoom].every(Number.isFinite);
}
const REFRESH_EVERY = 4; // re-read canvas content every 4th poll (about once a second)

/** Strip markdown syntax so labels read cleanly in the sidebar. */
function cleanText(text) {
  return String(text)
    .replace(/!?\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1') // wikilinks and embeds
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // markdown links and images
    .replace(/<[^>]+>/g, '') // html tags
    .replace(/(\*+|==|~~|`)/g, '') // emphasis, highlight, strike, code
    .replace(/\s+/g, ' ')
    .trim();
}

/** Read ATX headings and the first plain line out of a text card. */
function parseCardText(text) {
  const headings = [];
  let firstLine = '';
  let startsWithHeading = false;
  let fence = null;
  const lines = String(text || '').split('\n');
  let start = 0;

  // Skip frontmatter if someone pasted a whole note into a card.
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) start = end + 1;
  }

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    const h = line.match(/^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
    if (h) {
      const label = cleanText(h[2]);
      if (label) {
        if (!firstLine && !headings.length) startsWithHeading = true;
        headings.push({ text: label, level: h[1].length, line: i });
      }
      continue;
    }
    if (!firstLine) {
      firstLine = cleanText(line.replace(/^\s*(?:>\s*)*(?:\[![^\]]*\][+-]?\s*)?(?:[-*+]\s+(?:\[.\]\s+)?|\d+[.)]\s+)?/, ''));
    }
  }
  return { headings, firstLine, startsWithHeading };
}

/** Match any visible TOC entry by case-insensitive, diacritic-insensitive words. */
function searchTokens(query) {
  return normalizeSearch(query).split(/\s+/).filter(Boolean);
}
function normalizeSearch(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}
function matchesSearch(label, tokens) {
  const text = normalizeSearch(label);
  return tokens.every(token => text.includes(token));
}

const area = (n) => n.width * n.height;

/** The smallest group that holds the centre of a node, or null. */
function parentGroup(node, groups) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  let best = null;
  for (const g of groups) {
    if (g.id === node.id) continue;
    if (node.type === 'group' && area(g) <= area(node)) continue;
    if (cx < g.x || cx > g.x + g.width || cy < g.y || cy > g.y + g.height) continue;
    if (!best || area(g) < area(best)) best = g;
  }
  return best;
}

/**
 * Sort nodes the way a person reads them. Cards that roughly line up are
 * treated as one row (or column), so a few pixels of misalignment do not
 * scramble the order.
 */
function readingOrder(nodes, order) {
  const [major, majorSize, minor] = order === 'columns' ? ['x', 'width', 'y'] : ['y', 'height', 'x'];
  const sorted = [...nodes].sort((a, b) => a[major] - b[major] || a[minor] - b[minor]);
  const bands = [];
  let band = null;
  for (const n of sorted) {
    if (band && n[major] < band.limit) {
      band.items.push(n);
    } else {
      band = { limit: n[major] + n[majorSize] / 2, items: [n] };
      bands.push(band);
    }
  }
  return bands.flatMap((b) => b.items.sort((a, c) => a[minor] - c[minor]));
}

/** Nest headings under a card entry, closing gaps left by skipped levels. */
function pushHeadings(out, node, headings, depth) {
  const stack = [];
  const occurrences = new Map();
  for (const h of headings) {
    const count = (occurrences.get(h.text) || 0) + 1;
    occurrences.set(h.text, count);
    while (stack.length && stack[stack.length - 1] >= h.level) stack.pop();
    out.push({
      key: `heading:${JSON.stringify([node.id, h.text, count])}`,
      nodeId: node.id,
      kind: 'heading',
      text: h.text,
      depth: depth + stack.length,
      line: h.line,
    });
    stack.push(h.level);
  }
}

function describeCard(node, settings, readFile) {
  const max = settings.maxLevel;

  if (node.type === 'text') {
    const parsed = parseCardText(node.text);
    if (!parsed.headings.length && !settings.includePlainCards) return null;
    let title;
    let titleLine = null;
    let rest = parsed.headings;
    if (parsed.startsWithHeading) {
      title = rest[0].text;
      titleLine = rest[0].line;
      rest = rest.slice(1);
    } else {
      title = parsed.firstLine || (parsed.headings[0] && parsed.headings[0].text);
    }
    if (!title) return null;
    return { title, titleLine, headings: rest.filter((h) => h.level <= max) };
  }

  if (node.type === 'file') {
    const info = readFile(node.file, node.subpath);
    const isNote = info.isNote;
    if (!isNote && !settings.includeAttachments) return null;
    if (isNote && !info.headings.length && !settings.includePlainCards) return null;
    const title = node.subpath ? `${info.name} > ${node.subpath.replace(/^#\^?/, '')}` : info.name;
    let headings = info.headings.filter((h) => h.level <= max);
    // A note's opening heading often just repeats its file name.
    if (headings.length && headings[0].text.toLowerCase() === info.name.toLowerCase()) {
      headings = headings.slice(1);
    }
    return { title, titleLine: null, headings };
  }

  if (node.type === 'link') {
    if (!settings.includeAttachments) return null;
    const title = String(node.url || '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
    return title ? { title, titleLine: null, headings: [] } : null;
  }

  return null;
}

/** Turn canvas data into the flat, indented list shown in the sidebar. */
function buildOutline(data, settings, readFile) {
  const nodes = (data && data.nodes) || [];
  const groups = nodes.filter((n) => n.type === 'group');
  const children = new Map();
  for (const n of nodes) {
    const parent = parentGroup(n, groups);
    const key = parent ? parent.id : null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(n);
  }

  const out = [];
  const visit = (parentId, depth) => {
    for (const node of readingOrder(children.get(parentId) || [], settings.order)) {
      if (node.type === 'group') {
        const label = cleanText(node.label || '');
        const at = out.length;
        if (label) out.push({ key: node.id, nodeId: node.id, kind: 'group', text: label, depth });
        visit(node.id, label ? depth + 1 : depth);
        // Drop a labelled group only if it is hidden by filters and has nothing to show.
        if (label && out.length === at + 1 && children.has(node.id)) out.pop();
        continue;
      }
      const card = describeCard(node, settings, readFile);
      if (!card) continue;
      out.push({ key: node.id, nodeId: node.id, kind: 'card', text: card.title, depth, line: card.titleLine });
      if (settings.includeHeadings) pushHeadings(out, node, card.headings, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

/** Convert automatic indentation into parent IDs, independent of Canvas geometry. */
function outlineRecords(items) {
  const stack = [];
  return items.map(({ key, depth }) => {
    stack.length = depth;
    const record = { key, parent: stack[depth - 1] ?? null };
    stack.push(key);
    return record;
  });
}

function belongsUnder(parents, key, ancestor) {
  const seen = new Set();
  while (key !== null && key !== undefined && !seen.has(key)) {
    if (key === ancestor) return true;
    seen.add(key);
    key = parents.get(key);
  }
  return false;
}

function applyOutlineOrder(items, saved) {
  if (!Array.isArray(saved)) return items;
  const entries = new Map(items.map((item) => [item.key, item]));
  const automatic = outlineRecords(items);
  const parents = new Map(automatic.map(({ key, parent }) => [key, parent]));
  const order = new Set();
  for (const record of saved) {
    if (record && entries.has(record.key) && (record.parent === null || entries.has(record.parent))) {
      parents.set(record.key, null);
    }
  }
  for (const record of saved) {
    if (!record || !entries.has(record.key) || order.has(record.key)) continue;
    const { key, parent } = record;
    order.add(key);
    if ((parent === null || entries.has(parent)) && !belongsUnder(parents, parent, key)) {
      parents.set(key, parent);
    }
  }
  for (const { key } of automatic) order.add(key);
  const children = new Map();
  for (const key of order) {
    const parent = parents.get(key);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(key);
  }
  const result = [];
  const stack = (children.get(null) || []).slice().reverse().map((key) => [key, 0]);
  while (stack.length) {
    const [key, depth] = stack.pop();
    result.push({ ...entries.get(key), depth });
    const nested = children.get(key) || [];
    for (let i = nested.length - 1; i >= 0; i--) stack.push([nested[i], depth + 1]);
  }
  return result;
}

// Visibility is separate from custom ordering, and never writes Canvas data.
function visibleOutline(items, hidden, editing = false) {
  if (!hidden.size) return items;
  const visible = [];
  const ancestors = [];
  for (const item of items) {
    const inherited = item.kind === 'heading' && hidden.has(item.nodeId);
    const suppressed = inherited || hidden.has(item.key);
    if (editing) {
      visible.push(suppressed ? { ...item, suppressed, inherited } : item);
      continue;
    }
    ancestors.length = item.depth;
    const depth = item.depth ? ancestors[item.depth - 1] : 0;
    if (!suppressed) visible.push(depth === item.depth ? item : { ...item, depth });
    ancestors.push(depth + (suppressed ? 0 : 1));
  }
  return visible;
}

/**
 * Branches are derived from the ordered, visible outline, not Canvas geometry.
 * A fold hides only contiguous descendants, never the parent or its siblings.
 * Nested folds are remembered while their ancestor is closed.
 */
function foldedOutline(items, collapsed = new Set()) {
  const branches = new Set();
  const hidden = new Set();
  const representative = new Map();
  let foldedAt = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (items[i + 1]?.depth > item.depth) branches.add(item.key);
    if (foldedAt !== -1 && item.depth <= items[foldedAt].depth) foldedAt = -1;
    if (foldedAt !== -1) {
      hidden.add(i);
      representative.set(i, foldedAt);
    } else if (branches.has(item.key) && collapsed.has(item.key)) {
      foldedAt = i;
    }
  }
  return { branches, hidden, representative };
}

function moveOutlineEntry(records, key, target, mode) {
  const parents = new Map(records.map((r) => [r.key, r.parent]));
  if (!parents.has(key) || !parents.has(target) ||
      !['before', 'inside', 'after'].includes(mode) || belongsUnder(parents, target, key)) return null;
  const parent = mode === 'inside' ? target : parents.get(target);
  const next = records.filter((r) => r.key !== key);
  let index = next.findIndex((r) => r.key === target);
  if (mode === 'after') index++;
  if (mode === 'inside') index = next.length;
  next.splice(index, 0, { key, parent });
  return next;
}

/** The node the viewport is looking at: a card under the centre, else the nearest one. */
function nodeAt(nodes, x, y, listed) {
  let best = null;
  let bestScore = null;
  for (const n of nodes) {
    if (!listed.has(n.id)) continue;
    const dx = Math.max(n.x - x, 0, x - (n.x + n.width));
    const dy = Math.max(n.y - y, 0, y - (n.y + n.height));
    // Order of preference: card under centre, group under centre, nearest node.
    const inside = dx === 0 && dy === 0;
    const score = inside ? [n.type === 'group' ? 1 : 0, area(n)] : [2, dx * dx + dy * dy];
    if (!bestScore || score[0] < bestScore[0] || (score[0] === bestScore[0] && score[1] < bestScore[1])) {
      best = n;
      bestScore = score;
    }
  }
  return best;
}

class CanvasTocController {
  constructor(plugin, view) {
    this.plugin = plugin;
    this.view = view;
    this.items = [];
    this.nodes = [];
    this.signature = null;
    this.activeIdx = -1;
    this.open = false;
    this.searchOpen = false;
    this.searchPath = null;
    this.collapsePath = null;
    this.collapsed = new Set();
    this.folded = foldedOutline([]);
    this.editPath = null;
    this.draft = null;
    this.draftHidden = null;
    this.hiddenCount = 0;
    this.selected = null;
    this.dragKey = null;
    this.closeTimer = null;
    this.jumpTimers = [];
    this.glide = null;
    this.hold = null;
    this.ticks = 0;

    this.onOutside = (e) => {
      if (this.open && !this.root.contains(e.target)) this.setOpen(false);
    };

    this.build();
    this.attach();
    this.applyStyle();
    this.update();
  }

  build() {
    this.root = createDiv({ cls: 'ctoc is-empty' });
    this.rail = this.root.createDiv({ cls: 'ctoc-rail' });
    this.panel = this.root.createDiv({ cls: 'ctoc-panel' });
    this.toolbar = this.panel.createDiv({ cls: 'ctoc-toolbar' });
    this.header = this.toolbar.createDiv({ cls: 'ctoc-header' });
    this.header.createSpan({ text: 'Contents' });
    const headerActions = this.header.createDiv({ cls: 'ctoc-header-actions' });
    this.collapseButton = headerActions.createEl('button', { cls: 'ctoc-collapse-icon' });
    this.collapseButton.type = 'button';
    this.collapseButton.title = 'Collapse all headings';
    this.collapseButton.setAttribute('aria-label', this.collapseButton.title);
    this.protectButtonKeys(this.collapseButton);
    setIcon(this.collapseButton, 'chevrons-down-up');
    this.collapseButton.addEventListener('click', event => {
      event.stopPropagation();
      this.toggleAllBranches();
    });

    this.searchButton = headerActions.createEl('button', { cls: 'ctoc-search-icon' });
    this.searchButton.type = 'button';
    this.searchButton.setAttribute('aria-label', 'Search contents');
    this.searchButton.setAttribute('aria-expanded', 'false');
    this.searchButton.title = 'Search contents';
    setIcon(this.searchButton, 'search');
    this.searchButton.addEventListener('click', () => this.setSearchOpen(!this.searchOpen, true));

    this.pencil = headerActions.createEl('button', { cls: 'ctoc-edit-icon' });
    this.pencil.setAttribute('type', 'button');
    this.pencil.setAttribute('aria-label', 'Edit outline');
    this.pencil.title = 'Edit outline';
    setIcon(this.pencil, 'pencil');
    this.pencil.addEventListener('click', () => this.startEditing());

    this.searchBox = this.toolbar.createDiv({ cls: 'ctoc-search' });
    this.searchBox.hidden = true;
    this.searchInput = this.searchBox.createEl('input', { cls: 'ctoc-search-input' });
    this.searchInput.type = 'search';
    this.searchInput.placeholder = 'Find in contents…';
    this.searchInput.setAttribute('aria-label', 'Find in contents');
    this.searchInput.setAttribute('autocomplete', 'off');
    this.searchInput.addEventListener('input', () => this.applySearchFilter(true));
    this.searchInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.setSearchOpen(false, true);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const first = [...this.list.children].find(row => row.dataset.idx !== undefined && !row.hidden);
        first?.click();
      }
    });
    // Avoid Canvas hotkeys while editing the query.
    this.searchInput.addEventListener('keyup', e => e.stopPropagation());
    this.searchStatus = this.searchBox.createDiv({ cls: 'ctoc-search-status' });
    this.searchStatus.setAttribute('role', 'status');
    this.searchStatus.hidden = true;

    this.editor = this.toolbar.createDiv({ cls: 'ctoc-editor' });
    const actions = this.editor.createDiv({ cls: 'ctoc-actions' });
    this.editButton(actions, 'Done', () => this.finishEditing(true));
    this.editButton(actions, 'Cancel', () => this.finishEditing(false));
    this.editButton(actions, 'Reset to automatic', () => {
      this.draft = null;
      this.update();
    });
    this.editor.createDiv({ cls: 'ctoc-instructions', text: 'Use the eye to jump to a card. Use eye-off to hide an entry. Drag to reorder or nest.' });
    const move = this.editor.createDiv({ cls: 'ctoc-actions ctoc-move-actions' });
    this.moveButtons = [
      ['↑', 'Move up', 'up'], ['↓', 'Move down', 'down'],
      ['→', 'Nest under previous entry', 'nest'], ['←', 'Move out one level', 'out'],
    ].map(([label, name, direction]) =>
      this.editButton(move, label, () => this.moveSelected(direction), name));

    this.list = this.panel.createDiv({ cls: 'ctoc-list' });
    this.list.addEventListener('dragstart', (e) => {
      const row = this.eventRow(e);
      const item = row && this.items[Number(row.dataset.idx)];
      if (!this.editPath || !item || !e.dataTransfer || e.target.closest?.('.ctoc-row-actions')) { e.preventDefault(); return; }
      e.stopPropagation();
      this.dragKey = this.selected = item.key;
      this.paintSelection();
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.text);
    });
    this.list.addEventListener('dragover', (e) => {
      if (!this.dragKey) return;
      const row = this.eventRow(e);
      const drop = this.dropTarget(e, row);
      this.clearDropCue();
      if (!drop || !this.previewMove(this.dragKey, drop.key, drop.mode)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      row.dataset.ctocDrop = drop.mode;
    });
    this.list.addEventListener('drop', (e) => {
      if (!this.dragKey) return;
      const drop = this.dropTarget(e, this.eventRow(e));
      const key = this.dragKey;
      e.preventDefault();
      e.stopPropagation();
      this.endDrag();
      if (drop) this.applyMove(key, drop.key, drop.mode);
    });
    this.list.addEventListener('dragend', () => this.endDrag());
    this.list.addEventListener('pointerdown', (e) => {
      const grip = e.target.closest?.('.ctoc-grip');
      const row = grip && this.eventRow(e);
      const item = row && this.items[Number(row.dataset.idx)];
      if (!this.editPath || !item || e.pointerType === 'mouse' || !e.isPrimary) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      this.touchPointer = e.pointerId;
      this.dragKey = this.selected = item.key;
      this.paintSelection();
    });
    const touchRow = (e) => {
      const row = this.doc.elementFromPoint(e.clientX, e.clientY)?.closest('.ctoc-item');
      return row && this.list.contains(row) ? row : null;
    };
    this.list.addEventListener('pointermove', (e) => {
      if (!this.dragKey || e.pointerId !== this.touchPointer) return;
      e.preventDefault();
      const bounds = this.panel.getBoundingClientRect();
      const top = this.toolbar.getBoundingClientRect().bottom;
      if (e.clientY > bounds.bottom - 24) this.panel.scrollTop += 12;
      else if (e.clientY < top + 24) this.panel.scrollTop -= 12;
      const row = touchRow(e);
      const drop = this.dropTarget(e, row);
      this.clearDropCue();
      if (drop && this.previewMove(this.dragKey, drop.key, drop.mode)) row.dataset.ctocDrop = drop.mode;
    });
    this.list.addEventListener('pointerup', (e) => {
      if (!this.dragKey || e.pointerId !== this.touchPointer) return;
      e.preventDefault();
      const key = this.dragKey;
      const drop = this.dropTarget(e, touchRow(e));
      this.endDrag();
      if (drop) this.applyMove(key, drop.key, drop.mode);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      this.list.addEventListener(type, (e) => {
        if (e.pointerId === this.touchPointer) this.endDrag();
      });
    }
    this.list.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget || !this.list.contains(e.relatedTarget)) this.clearDropCue();
    });

    const enter = () => {
      clearTimeout(this.closeTimer);
      if (!Platform.isMobile) this.setOpen(true);
    };
    const leave = () => {
      if (Platform.isMobile || this.searchOpen) return;
      clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(() => this.setOpen(false), this.plugin.settings.closeDelay);
    };
    for (const el of [this.rail, this.panel]) {
      el.addEventListener('mouseenter', enter);
      el.addEventListener('mouseleave', leave);
      // Keep the canvas from panning, zooming or deselecting underneath the TOC.
      for (const type of ['wheel', 'pointerdown', 'mousedown', 'touchstart', 'touchmove', 'dblclick', 'contextmenu']) {
        el.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
      }
    }

    this.rail.addEventListener('click', (e) => {
      e.stopPropagation();
      if (Platform.isMobile && !this.open) {
        this.setOpen(true);
        return;
      }
      const tick = e.target.closest('.ctoc-tick');
      if (tick && !this.editPath) this.jump(Number(tick.dataset.idx));
    });

    this.panel.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest('.ctoc-item');
      if (!item) return;
      if (this.editPath) {
        this.selected = this.items[Number(item.dataset.idx)]?.key ?? null;
        this.paintSelection();
        return;
      }
      this.jump(Number(item.dataset.idx));
      if (Platform.isMobile) this.setOpen(false);
    });
  }

  protectButtonKeys(button) {
    button.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
    });
  }

  editButton(parent, text, callback, label = text) {
    const button = parent.createEl('button', { text });
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      callback();
    });
    return button;
  }

  canvasPath() {
    return this.view.file?.path || this.view.getState?.()?.file || null;
  }

  startEditing() {
    const path = this.canvasPath();
    if (!path || this.editPath) return;
    clearTimeout(this.closeTimer);
    this.setSearchOpen(false);
    this.editPath = path;
    this.draft = this.plugin.getOutline(path) ?? null;
    this.draftHidden = new Set(this.plugin.getHiddenEntries(path));
    this.selected = null;
    this.setOpen(true);
    this.update();
    this.editor.querySelector('button')?.focus();
  }

  async finishEditing(save) {
    const path = this.editPath;
    if (!path || this.saving || path !== this.canvasPath()) return;
    this.saving = true;
    try {
      if (save) await this.plugin.setOutline(path, this.draft, this.draftHidden);
      this.editPath = this.draft = this.draftHidden = this.selected = null;
      this.endDrag();
      this.signature = null;
      this.update();
      this.pencil.focus();
    } catch (error) {
      console.error('Could not save Canvas TOC order', error);
      new Notice('Could not save the Canvas TOC changes. Try Done again.');
    } finally {
      this.saving = false;
    }
  }

  eventRow(e) {
    return e.target.closest?.('.ctoc-item') || null;
  }

  dropTarget(e, row) {
    if (!row) return null;
    const key = this.items[Number(row.dataset.idx)]?.key;
    if (!key) return null;
    const rect = row.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    return { key, mode: y < 0.27 ? 'before' : y > 0.73 ? 'after' : 'inside' };
  }

  clearDropCue() {
    this.list.querySelector('[data-ctoc-drop]')?.removeAttribute('data-ctoc-drop');
  }

  endDrag() {
    this.dragKey = null;
    this.touchPointer = null;
    this.clearDropCue();
  }

  previewMove(key, target, mode) {
    if (this.saving) return null;
    return moveOutlineEntry(outlineRecords(this.items), key, target, mode);
  }

  applyMove(key, target, mode) {
    const next = this.previewMove(key, target, mode);
    if (!next) return;
    const visible = new Set(next.map((r) => r.key));
    const hidden = (this.draft || []).filter((r) => r && !visible.has(r.key));
    this.draft = [...next, ...hidden];
    this.selected = key;
    this.update();
    this.paintSelection();
    this.keepSelectedVisible();
  }

  keepSelectedVisible() {
    const row = [...this.list.children].find(el => el.dataset.key === this.selected);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const top = this.toolbar.getBoundingClientRect().bottom;
    const bottom = this.panel.getBoundingClientRect().bottom - 8;
    if (bottom < top || (rect.top < top && rect.bottom > bottom)) return;
    if (rect.top < top) this.panel.scrollTop -= top - rect.top;
    else if (rect.bottom > bottom) this.panel.scrollTop += rect.bottom - bottom;
  }

  moveTargets() {
    const records = outlineRecords(this.items);
    const record = records.find((r) => r.key === this.selected);
    if (!record) return {};
    const siblings = records.filter((r) => r.parent === record.parent);
    const at = siblings.indexOf(record);
    return { previous: siblings[at - 1]?.key, next: siblings[at + 1]?.key, parent: record.parent };
  }

  moveSelected(direction) {
    const { previous, next, parent } = this.moveTargets();
    const [target, mode] = ({
      up: [previous, 'before'], down: [next, 'after'],
      nest: [previous, 'inside'], out: [parent, 'after'],
    })[direction];
    if (target) this.applyMove(this.selected, target, mode);
  }

  toggleVisibility(key) {
    if (!this.editPath || !this.draftHidden || this.saving) return;
    const item = this.items.find((entry) => entry.key === key);
    if (!item || (item.inherited && !this.draftHidden.has(item.key))) return;
    if (this.draftHidden.has(item.key)) this.draftHidden.delete(item.key);
    else this.draftHidden.add(item.key);
    this.update();
  }

  paintSelection() {
    for (const row of this.list.children) {
      const selected = this.editPath && this.selected === this.items[Number(row.dataset.idx)]?.key;
      row.classList.toggle('is-selected', Boolean(selected));
      row.querySelector('.ctoc-row-select')?.setAttribute('aria-pressed', String(Boolean(selected)));
    }
    const { previous, next, parent } = this.moveTargets();
    [previous, next, previous, parent].forEach((target, i) => {
      this.moveButtons[i].disabled = !target;
    });
  }

  attach() {
    this.host = this.view.contentEl;
    this.host.classList.add('ctoc-host');
    this.host.appendChild(this.root);
    this.doc = this.host.ownerDocument;
    this.doc.addEventListener('pointerdown', this.onOutside, true);
  }

  detach() {
    this.doc.removeEventListener('pointerdown', this.onOutside, true);
  }

  ensureAttached() {
    const moved = this.root.parentElement !== this.view.contentEl || this.doc !== this.view.contentEl.ownerDocument;
    if (moved) {
      this.detach();
      this.attach();
    }
  }

  applyStyle() {
    this.root.style.setProperty('--ctoc-panel-width', `${this.plugin.settings.panelWidth}px`);
    this.root.style.setProperty('--ctoc-right', `${this.plugin.settings.rightOffset}px`);
  }

  setSearchOpen(value, focus = false) {
    if (value && (this.editPath || !this.canvasPath())) return;
    clearTimeout(this.closeTimer);
    this.searchOpen = value;
    this.searchPath = value ? this.canvasPath() : null;
    this.searchBox.hidden = !value;
    this.searchButton.setAttribute('aria-expanded', String(value));
    if (!value) this.searchInput.value = '';
    this.applySearchFilter();
    if (value) {
      this.setOpen(true);
      if (focus) this.searchInput.focus({ preventScroll: true });
    } else if (focus) {
      this.searchButton.focus({ preventScroll: true });
    }
  }

  toggleBranch(key) {
    if (this.editPath || !this.folded.branches.has(key)) return;
    if (this.collapsed.has(key)) this.collapsed.delete(key);
    else this.collapsed.add(key);
    this.applySearchFilter();
  }

  toggleAllBranches() {
    if (this.editPath || !this.folded.branches.size) return;
    const allClosed = [...this.folded.branches].every(key => this.collapsed.has(key));
    // One click collapses every branch, the next opens every branch, including
    // subheadings whose parents were previously closed.
    this.collapsed = allClosed ? new Set() : new Set(this.folded.branches);
    this.applySearchFilter();
  }

  updateDisclosure(button, icon, label, expanded) {
    if (button.dataset.icon !== icon) {
      setIcon(button, icon);
      button.dataset.icon = icon;
    }
    button.title = label;
    button.setAttribute('aria-label', label);
    if (expanded !== undefined) button.setAttribute('aria-expanded', String(expanded));
  }

  applySearchFilter(resetScroll = false) {
    const tokens = this.searchOpen ? searchTokens(this.searchInput.value) : [];
    this.folded = foldedOutline(this.items, this.editPath ? new Set() : this.collapsed);
    const { branches, hidden } = this.folded;
    const allClosed = branches.size > 0 && [...branches].every(key => this.collapsed.has(key));
    this.collapseButton.hidden = Boolean(this.editPath) || !this.canvasPath();
    this.collapseButton.disabled = !branches.size;
    this.updateDisclosure(this.collapseButton, allClosed ? 'chevrons-up-down' : 'chevrons-down-up',
      allClosed ? 'Expand all headings' : 'Collapse all headings');

    // A query temporarily finds descendants inside folded branches. Clearing
    // search restores the fold state; permanent hide/edit settings never change.
    let count = 0;
    for (const row of this.list.children) {
      if (row.dataset.idx === undefined) continue;
      const idx = Number(row.dataset.idx);
      const entry = this.items[idx];
      row.hidden = tokens.length ? !matchesSearch(entry?.text, tokens) : hidden.has(idx);
      if (!row.hidden) count++;
      const toggle = row.querySelector('.ctoc-branch-toggle');
      if (toggle) {
        const expanded = !this.collapsed.has(entry.key);
        this.updateDisclosure(toggle, expanded ? 'chevron-down' : 'chevron-right',
          (expanded ? 'Collapse ' : 'Expand ') + entry.text, expanded);
      }
    }
    // The rail remains aligned with the base folded outline even while searching.
    // Keep original item indices on both rows and ticks for navigation.
    for (const tick of this.rail.children) {
      if (tick.dataset.idx !== undefined) tick.hidden = hidden.has(Number(tick.dataset.idx));
    }
    if (this.items.length) {
      const hostH = this.view.contentEl?.clientHeight || 600;
      const n = Math.max(1, this.items.length - hidden.size);
      this.root.style.setProperty('--ctoc-tick-h', `${Math.max(4, Math.min(12, Math.floor((hostH * 0.6) / n)))}px`);
    }
    this.searchStatus.hidden = !tokens.length;
    const message = count ? `${count} match${count === 1 ? '' : 'es'}` : 'No matching contents';
    if (tokens.length && this.searchStatus.textContent !== message) this.searchStatus.textContent = message;
    this.paintActive();
    if (resetScroll) this.panel.scrollTop = 0;
  }

  setOpen(value) {
    if (!value && this.editPath) return;
    if (!value && this.searchOpen) this.setSearchOpen(false);
    this.open = value;
    this.root.classList.toggle('is-open', value);
    if (value) this.keepActiveVisible();
  }

  update() {
    const canvas = this.view.canvas;
    if (!canvas || typeof canvas.getData !== 'function' || this.dragKey) return;
    const path = this.canvasPath();
    if (this.collapsePath !== path) {
      this.collapsePath = path;
      this.collapsed.clear();
    }
    if (this.searchOpen && this.searchPath !== path) this.setSearchOpen(false);
    if (this.editPath && this.editPath !== path) {
      this.editPath = this.draft = this.draftHidden = this.selected = null;
    }
    const data = canvas.getData();
    this.nodes = (data && data.nodes) || [];
    const automatic = buildOutline(data, this.plugin.settings, (path, subpath) => this.plugin.readFile(path, subpath));
    const ordered = applyOutlineOrder(automatic, this.editPath ? this.draft : this.plugin.getOutline(path));
    const hidden = this.editPath ? this.draftHidden : new Set(this.plugin.getHiddenEntries(path));
    const shown = visibleOutline(ordered, hidden);
    this.hiddenCount = ordered.length - shown.length;
    const items = this.editPath ? visibleOutline(ordered, hidden, true) : shown;
    const sig = JSON.stringify(items) + '|' + this.plugin.settings.minItems + '|' + path
      + '|' + this.hiddenCount + '|' + Boolean(this.editPath) + '|' + JSON.stringify([...hidden]);
    if (sig !== this.signature) {
      const activeKey = this.items[this.activeIdx] && this.items[this.activeIdx].key;
      this.signature = sig;
      this.items = items;
      this.activeIdx = items.findIndex((i) => i.key === activeKey);
      this.render();
    }
    this.updateActive();
  }

  render() {
    const scrollTop = this.panel.scrollTop;
    const focused = this.doc.activeElement;
    const focusRow = this.list.contains(focused) ? focused.closest('.ctoc-item') : null;
    const focusKey = focusRow?.dataset.key;
    const focusAction = focused?.dataset?.ctocAction;
    const n = this.items.length;
    const visible = Boolean(this.editPath) || this.hiddenCount > 0 || (n > 0 && n >= this.plugin.settings.minItems);
    this.root.classList.toggle('is-empty', !visible);
    this.root.classList.toggle('is-editing', Boolean(this.editPath));
    this.editor.hidden = !this.editPath;
    this.pencil.hidden = Boolean(this.editPath) || !this.canvasPath();
    this.searchButton.hidden = this.pencil.hidden;
    this.collapseButton.hidden = this.pencil.hidden;
    this.folded = foldedOutline(this.items, this.editPath ? new Set() : this.collapsed);
    // Drop stale/non-parent keys after normal outline changes (not edit mode).
    if (!this.editPath) for (const key of this.collapsed) {
      if (!this.folded.branches.has(key)) this.collapsed.delete(key);
    }
    this.rail.empty();
    this.list.empty();
    if (!visible) return;
    if (!n && this.hiddenCount > 0) {
      const reopen = this.rail.createEl('button', { cls: 'ctoc-hidden-reopen' });
      reopen.type = 'button';
      reopen.setAttribute('aria-label', 'Open TOC with hidden entries');
      reopen.title = 'Open TOC with hidden entries';
      setIcon(reopen, 'list');
      reopen.addEventListener('click', (event) => { event.stopPropagation(); this.setOpen(true); });
      this.list.createDiv({ cls: 'ctoc-hidden-hint', text: 'All entries are hidden. Click the pencil to show them again.' });
      this.applySearchFilter();
      return;
    }

    const hostH = this.view.contentEl.clientHeight || 600;
    const tickH = Math.max(4, Math.min(12, Math.floor((hostH * 0.6) / n)));
    this.root.style.setProperty('--ctoc-tick-h', `${tickH}px`);

    this.items.forEach((item, i) => {
      const tick = this.rail.createDiv({ cls: `ctoc-tick ctoc-d-${Math.min(item.depth, 3)}` });
      tick.dataset.idx = String(i);

      const row = this.list.createDiv({ cls: `ctoc-item is-${item.kind}` });
      row.dataset.idx = String(i);
      row.dataset.key = item.key;
      row.style.setProperty('--ctoc-depth', String(Math.min(item.depth, 6)));
      row.draggable = Boolean(this.editPath);
      if (this.editPath) {
        row.classList.add('ctoc-edit-row');
        row.createSpan({ cls: 'ctoc-grip', text: '⠿' }).setAttribute('aria-hidden', 'true');
        const label = row.createEl('button', { cls: 'ctoc-row-select', text: item.text });
        label.type = 'button';
        label.title = item.text;
        label.dataset.ctocAction = 'select';
        if (item.suppressed) {
          row.classList.add('ctoc-item-suppressed');
          label.createSpan({ cls: 'ctoc-hidden-badge', text: item.inherited ? 'Card hidden' : 'Hidden' });
        }
        const controls = row.createDiv({ cls: 'ctoc-row-actions' });
        this.rowAction(controls, 'eye', 'Go to ' + item.text, 'jump', () => this.jump(i, true));
        const explicit = this.draftHidden.has(item.key);
        const inheritedOnly = item.inherited && !explicit;
        const visibility = this.rowAction(controls, explicit ? 'undo-2' : 'eye-off',
          inheritedOnly ? 'Show the card to restore ' + item.text : (explicit ? 'Show in TOC: ' : 'Hide from TOC: ') + item.text,
          'toggle', () => this.toggleVisibility(item.key));
        visibility.disabled = Boolean(inheritedOnly);
      } else {
        row.classList.add('ctoc-browse-row');
        if (this.folded.branches.has(item.key)) {
          const toggle = row.createEl('button', { cls: 'ctoc-branch-toggle' });
          toggle.type = 'button';
          toggle.dataset.ctocAction = 'disclosure';
          this.protectButtonKeys(toggle);
          toggle.addEventListener('click', event => {
            event.stopPropagation();
            this.toggleBranch(item.key);
          });
          // Native buttons independently support Enter/Space, without zooming
          // the card when the user is only changing its disclosure state.
        } else {
          row.createSpan({ cls: 'ctoc-branch-spacer' }).setAttribute('aria-hidden', 'true');
        }
        const label = row.createEl('button', { cls: 'ctoc-row-link', text: item.text });
        label.type = 'button';
        label.title = item.text;
        label.dataset.ctocAction = 'navigate';
        this.protectButtonKeys(label);
      }
    });
    this.applySearchFilter();
    this.paintActive();
    this.paintSelection();
    this.panel.scrollTop = scrollTop;
    if (focusKey && focusAction) {
      const row = [...this.list.children].find(el => el.dataset.key === focusKey);
      const button = [...(row?.querySelectorAll('button') || [])].find(el => el.dataset.ctocAction === focusAction);
      button?.focus({ preventScroll: true });
    }
  }

  rowAction(parent, icon, label, action, callback) {
    const button = this.editButton(parent, '', callback, label);
    button.classList.add('ctoc-row-action');
    button.dataset.ctocAction = action;
    button.addEventListener('dragstart', (event) => { event.preventDefault(); event.stopPropagation(); });
    setIcon(button, icon);
    return button;
  }

  /** Called on a timer while the canvas is on screen. */
  tick() {
    this.ticks += 1;
    if (this.ticks % REFRESH_EVERY === 0) this.update();
    else this.updateActive();
  }

  updateActive() {
    const canvas = this.view.canvas;
    if (!canvas || !this.items.length) return;
    const { x, y } = canvas;
    if (typeof x !== 'number' || typeof y !== 'number') return;

    // After a click, keep the clicked entry lit until the user moves away.
    if (this.hold) {
      if (Date.now() < this.hold.until) return;
      if (this.hold.x === undefined) {
        this.hold.x = x;
        this.hold.y = y;
        return;
      }
      if (Math.abs(this.hold.x - x) < 2 && Math.abs(this.hold.y - y) < 2) return;
      this.hold = null;
    }

    const node = nodeAt(this.nodes, x, y, new Set(this.items.map((i) => i.nodeId)));
    const idx = node ? this.items.findIndex((i) => i.nodeId === node.id) : -1;
    if (idx !== this.activeIdx) {
      this.activeIdx = idx;
      this.paintActive();
      this.keepActiveVisible();
    }
  }

  activeDisplayIndex(container) {
    const original = container.children[this.activeIdx];
    if (original && !original.hidden) return this.activeIdx;
    return this.folded.representative.get(this.activeIdx) ?? this.activeIdx;
  }

  paintActive() {
    for (const container of [this.rail, this.list]) {
      container.querySelectorAll('.is-active').forEach((el) => el.classList.remove('is-active'));
      const el = container.children[this.activeDisplayIndex(container)];
      if (el && !el.hidden) el.classList.add('is-active');
    }
  }

  keepActiveVisible() {
    if (this.editPath) return;
    for (const [box, container] of [[this.rail, this.rail], [this.panel, this.list]]) {
      if (box === this.panel && this.searchOpen) continue;
      const el = container.children[this.activeDisplayIndex(container)];
      if (!el || el.hidden) continue;
      const boxRect = box.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const top = box === this.panel ? this.toolbar.getBoundingClientRect().bottom : boxRect.top + 8;
      if (rect.top < top) box.scrollTop -= top - rect.top;
      else if (rect.bottom > boxRect.bottom - 8) box.scrollTop += rect.bottom - boxRect.bottom + 8;
    }
  }

  step(delta) {
    const n = this.items.length;
    if (!n) return;
    const active = this.folded.representative.get(this.activeIdx) ?? this.activeIdx;
    const from = active < 0 ? (delta > 0 ? -1 : 0) : active;
    for (let offset = 1; offset <= n; offset++) {
      const idx = (from + delta * offset + n * 2) % n;
      if (!this.folded.hidden.has(idx)) {
        this.jump(idx);
        return;
      }
    }
  }

  jump(idx, fromEditor = false) {
    if (this.editPath && !fromEditor) return;
    const item = this.items[idx];
    const canvas = this.view.canvas;
    if (!item || !canvas) return;
    const node = canvas.nodes && canvas.nodes.get(item.nodeId);
    if (!node) return;

    this.activeIdx = idx;
    this.hold = { until: Date.now() + 900 };
    this.paintActive();
    this.keepActiveVisible();
    this.clearJumpTimers();
    this.stopGlide();

    const start = viewportOf(canvas);
    const pad = Math.max(40, Math.max(node.width, node.height) * 0.08);
    const bbox = {
      minX: node.x - pad,
      minY: node.y - pad,
      maxX: node.x + node.width + pad,
      maxY: node.y + node.height + pad,
    };
    if (typeof canvas.zoomToBbox === 'function') {
      canvas.zoomToBbox(bbox);
    } else if (typeof canvas.zoomToSelection === 'function') {
      canvas.selectOnly(node);
      canvas.zoomToSelection();
    }

    this.glideAtSameZoom(canvas, start, viewportOf(canvas, true));
    if (typeof item.line === 'number') this.scrollCard(node, item);
  }

  /** Canvas snaps when the fitted zoom is unchanged. Ease that pan ourselves. */
  glideAtSameZoom(canvas, start, end) {
    const win = this.doc.defaultView;
    const wrapper = canvas.wrapperEl;
    if (!win || !wrapper || typeof canvas.setViewport !== 'function' ||
        !isViewportValid(start) || !isViewportValid(end) ||
        Math.abs(start.zoom - end.zoom) >= SAME_ZOOM_DELTA ||
        win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    const distance = Math.hypot(end.x - start.x, end.y - start.y) * Math.pow(2, start.zoom);
    if (distance < 1) return;
    const duration = Math.min(540, 320 + distance * 0.09);
    const begun = win.performance.now();
    const file = this.view.file;
    let last = start;
    let frame = null;
    const events = ['pointerdown', 'wheel', 'touchstart'];
    const options = { capture: true, passive: true };
    const stop = () => {
      if (frame !== null) win.cancelAnimationFrame(frame);
      for (const type of events) wrapper.removeEventListener(type, stop, options);
      if (this.glide === stop) this.glide = null;
    };

    // The native fit calculates the target synchronously. Restore the starting
    // target before Canvas renders its first frame so it cannot snap ahead.
    canvas.tx = start.x;
    canvas.ty = start.y;
    canvas.tZoom = start.zoom;
    for (const type of events) wrapper.addEventListener(type, stop, options);
    this.glide = stop;

    const animate = (now) => {
      const target = viewportOf(canvas, true);
      if (this.view.canvas !== canvas || this.view.file !== file ||
          target.x !== last.x || target.y !== last.y || target.zoom !== last.zoom) {
        stop();
        return;
      }
      const progress = Math.max(0, Math.min(1, (now - begun) / duration));
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
      const mix = (a, b) => a + (b - a) * eased;
      last = progress === 1 ? end : {
        x: mix(start.x, end.x), y: mix(start.y, end.y), zoom: mix(start.zoom, end.zoom),
      };
      canvas.setViewport(last.x, last.y, last.zoom);
      if (progress < 1) frame = win.requestAnimationFrame(animate);
      else stop();
    };
    frame = win.requestAnimationFrame(animate);
  }

  stopGlide() {
    if (this.glide) this.glide();
  }

  /** Scroll inside a card to a heading. Cards render lazily, so retry briefly. */
  scrollCard(node, item) {
    let done = false;
    const attempt = () => {
      if (done) return;
      const el = node.nodeEl || node.containerEl;
      const target =
        el &&
        Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6')).find(
          (h) => cleanText(h.getAttribute('data-heading') || h.textContent) === item.text
        );
      const scroller = target && target.closest('.markdown-preview-view');
      if (scroller && scroller.offsetHeight) {
        const box = scroller.getBoundingClientRect();
        const scale = box.height / scroller.offsetHeight || 1;
        scroller.scrollTop += (target.getBoundingClientRect().top - box.top) / scale - 8;
        done = true;
        return;
      }
      // The heading is not in the DOM yet: ask the preview to scroll by line.
      const preview = node.child && node.child.previewMode;
      if (preview && typeof preview.applyScroll === 'function') {
        try {
          preview.applyScroll(item.line);
        } catch (e) {
          /* card not ready yet */
        }
      }
    };
    this.jumpTimers = [100, 450, 900].map((ms) => setTimeout(attempt, ms));
  }

  clearJumpTimers() {
    this.jumpTimers.forEach(clearTimeout);
    this.jumpTimers = [];
  }

  destroy() {
    clearTimeout(this.closeTimer);
    this.clearJumpTimers();
    this.stopGlide();
    this.detach();
    this.host.classList.remove('ctoc-host');
    this.root.remove();
  }
}

class CanvasTocPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.controllers = new Map();

    this.addSettingTab(new CanvasTocSettingTab(this.app, this));

    this.addCommand({
      id: 'toggle',
      name: 'Toggle canvas table of contents',
      callback: async () => {
        this.settings.enabled = !this.settings.enabled;
        await this.saveSettings();
        this.sync();
      },
    });
    for (const [id, name, delta] of [
      ['next-item', 'Go to next item', 1],
      ['previous-item', 'Go to previous item', -1],
    ]) {
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          const leaf = this.app.workspace.activeLeaf;
          const controller = leaf && this.controllers.get(leaf.view);
          if (!controller) return false;
          if (!checking) controller.step(delta);
          return true;
        },
      });
    }

    const sync = () => this.sync();
    this.registerEvent(this.app.workspace.on('layout-change', sync));
    this.registerEvent(this.app.workspace.on('file-open', sync));
    this.registerEvent(this.app.workspace.on('active-leaf-change', sync));
    this.registerInterval(
      window.setInterval(() => {
        for (const c of this.controllers.values()) {
          if (c.view.contentEl.offsetParent !== null) c.tick();
        }
      }, POLL_MS)
    );
    this.app.workspace.onLayoutReady(sync);
  }

  /** Headings and display name for a file card. */
  readFile(path, subpath) {
    const file = this.app.vault.getAbstractFileByPath(path);
    const fallback = String(path || '').split('/').pop().replace(/\.md$/, '');
    if (!(file instanceof TFile)) return { name: fallback, isNote: false, headings: [] };
    if (file.extension !== 'md') return { name: file.name, isNote: false, headings: [] };

    const cache = this.app.metadataCache.getFileCache(file);
    let headings = (cache && cache.headings) || [];
    let offset = 0;
    if (subpath && cache) {
      // A card can embed one section of a note: list only what is inside it.
      const found = resolveSubpath(cache, subpath);
      if (found && found.type === 'heading') {
        offset = found.start.line;
        const end = found.end ? found.end.line : Infinity;
        headings = headings.filter((h) => h.position.start.line > offset && h.position.start.line < end);
      } else {
        headings = [];
      }
    }
    return {
      name: file.basename,
      isNote: true,
      headings: headings
        .map((h) => ({ text: cleanText(h.heading), level: h.level, line: h.position.start.line - offset }))
        .filter((h) => h.text),
    };
  }

  sync() {
    const live = new Set();
    if (this.settings.enabled) {
      for (const leaf of this.app.workspace.getLeavesOfType('canvas')) {
        const view = leaf.view;
        if (!view || !view.canvas) continue; // deferred tab, picked up once loaded
        live.add(view);
        const c = this.controllers.get(view);
        if (!c) {
          this.controllers.set(view, new CanvasTocController(this, view));
        } else {
          c.ensureAttached();
          c.update();
        }
      }
    }
    for (const [view, c] of this.controllers) {
      if (!live.has(view)) {
        c.destroy();
        this.controllers.delete(view);
      }
    }
  }

  refreshAll() {
    for (const c of this.controllers.values()) {
      c.applyStyle();
      c.signature = null;
      c.update();
    }
  }

  onunload() {
    for (const c of this.controllers.values()) c.destroy();
    this.controllers.clear();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    const stored = this.settings.customOutlines;
    this.settings.customOutlines = Object.assign(Object.create(null),
      stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {});
    const hidden = this.settings.hiddenEntries;
    this.settings.hiddenEntries = Object.assign(Object.create(null),
      hidden && typeof hidden === 'object' && !Array.isArray(hidden) ? hidden : {});
    this.saveQueue = Promise.resolve();
  }

  getOutline(path) {
    if (!path) return null;
    const outline = this.settings.customOutlines[path];
    return Array.isArray(outline) ? outline : null;
  }

  getHiddenEntries(path) {
    const hidden = path && this.settings.hiddenEntries?.[path];
    return Array.isArray(hidden) ? hidden.filter((key) => typeof key === 'string') : [];
  }

  async setOutline(path, outline, hidden) {
    const work = async () => {
      const outlines = Object.assign(Object.create(null), this.settings.customOutlines);
      if (outline) outlines[path] = outline;
      else delete outlines[path];
      const visibility = Object.assign(Object.create(null), this.settings.hiddenEntries);
      if (hidden?.size) visibility[path] = [...hidden];
      else if (hidden) delete visibility[path];
      await this.saveData({ ...this.settings, customOutlines: outlines, hiddenEntries: visibility });
      this.settings.customOutlines = outlines;
      this.settings.hiddenEntries = visibility;
    };
    const result = this.saveQueue.then(work);
    this.saveQueue = result.catch(() => {});
    return result;
  }

  async saveSettings() {
    const result = this.saveQueue.then(() => this.saveData(this.settings));
    this.saveQueue = result.catch(() => {});
    return result;
  }
}

class CanvasTocSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    const set = async (key, value) => {
      s[key] = value;
      await this.plugin.saveSettings();
      if (key === 'enabled') this.plugin.sync();
      else this.plugin.refreshAll();
    };
    const toggle = (key, name, desc) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) => t.setValue(s[key]).onChange((v) => set(key, v)));
    const slider = (key, name, desc, min, max, step) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addSlider((sl) => sl.setLimits(min, max, step).setValue(s[key]).setDynamicTooltip().onChange((v) => set(key, v)));

    toggle('enabled', 'Enable table of contents', 'Show the rail on every canvas.');
    new Setting(containerEl)
      .setName('Order')
      .setDesc('How cards are sorted, based on where they sit on the canvas.')
      .addDropdown((d) =>
        d
          .addOption('rows', 'Row by row (left to right, then down)')
          .addOption('columns', 'Column by column (top to bottom, then right)')
          .setValue(s.order)
          .onChange((v) => set('order', v))
      );
    toggle('includeHeadings', 'Show headings inside cards', 'List the headings of text cards and note cards.');
    toggle('includePlainCards', 'Show cards without headings', 'Use the first line, or the note name, as the label.');
    toggle('includeAttachments', 'Show attachments and web links', 'Images, PDFs, other files and link cards.');
    slider('maxLevel', 'Deepest heading level', 'Headings deeper than this are left out.', 1, 6, 1);
    slider('minItems', 'Minimum entries', 'Hide the rail on canvases with fewer entries than this.', 1, 10, 1);
    slider('panelWidth', 'Sidebar width', 'Width of the hover sidebar in pixels.', 180, 460, 10);
    slider('rightOffset', 'Distance from right edge', 'Move the rail left if it overlaps something.', 0, 60, 1);
    slider('closeDelay', 'Close delay', 'How long the sidebar stays open after the pointer leaves, in milliseconds.', 0, 1000, 50);
  }
}

module.exports = CanvasTocPlugin;
