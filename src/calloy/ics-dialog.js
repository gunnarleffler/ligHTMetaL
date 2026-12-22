/**
 * ics-dialog.js — the ICS import / export modal dialog controller.
 *
 * Extracted from index.js so the dialog's DOM, focus trap, FileReader generation guard,
 * preview signature check, and download fallback live in one self-contained module.
 */
import { clear, el } from './dom.js';
import { todayInZone } from './dates.js';
import { parseICS, serializeICS, importInto } from './ics.js';

let icsDialogSeq = 0;

const ICS_FOCUSABLE = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'A']);

function collectFocusable(root, out) {
  if (ICS_FOCUSABLE.has(root.tagName) && !root.disabled
    && root.getAttribute('hidden') === null && root.getAttribute('type') !== 'hidden') out.push(root);
  for (const child of root.children ?? []) collectFocusable(child, out);
  return out;
}

/** "Added 2 items and 1 category from the ICS file" — never "Added 0 items" for cats-only. */
export function icsAddedLabel(plan) {
  const items = plan.added.events.length + plan.added.tasks.length;
  const cats = plan.added.categories.length;
  const upd = (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
  const addParts = [];
  if (items) addParts.push(`${items} item${items === 1 ? '' : 's'}`);
  if (cats) addParts.push(`${cats} categor${cats === 1 ? 'y' : 'ies'}`);
  if (addParts.length && upd) {
    return `Added ${addParts.join(' and ')} and updated ${upd} item${upd === 1 ? '' : 's'} from the ICS file`;
  }
  if (upd) return `Updated ${upd} item${upd === 1 ? '' : 's'} from the ICS file`;
  return `Added ${addParts.join(' and ')} from the ICS file`;
}

/**
 * The identity of a plan: which items would be added, which skipped, and under which new
 * categories. Two plans with the same signature commit exactly what the preview showed.
 */
function icsPlanSignature(plan) {
  const byId = new Map();
  for (const kind of ['events', 'tasks', 'categories']) {
    for (const item of plan.doc?.[kind] ?? []) byId.set(item.id, item);
  }
  const describeItem = (id) => {
    const item = byId.get(id);
    if (!item) return `?|${id}`;
    return `${String(item.title ?? '').trim().toLowerCase()}|${item.start ?? item.due ?? ''}`;
  };
  return JSON.stringify([
    plan.added.events.map(describeItem).sort(),
    plan.added.tasks.map(describeItem).sort(),
    (plan.updated?.events ?? []).map(describeItem).sort(),
    (plan.updated?.tasks ?? []).map(describeItem).sort(),
    [...plan.added.categories].map((id) => {
      const c = byId.get(id);
      return c ? String(c.name ?? '') : `?|${id}`;
    }).sort(),
    plan.skipped.map((s) => `${s.title ?? ''}|${s.reason ?? ''}`).sort(),
  ]);
}

/**
 * Create the ICS import/export dialog controller for one calendar instance.
 * @param {object} ctx
 * @param {HTMLElement} ctx.root calendar root element (.ntcal)
 * @param {boolean} ctx.readOnly
 * @param {object} ctx.limitOpts `{ maxSerializedBytes, maxItems }`
 * @param {() => object} ctx.getDoc
 * @param {() => string} ctx.getZone
 * @param {() => boolean} ctx.isDestroyed
 * @param {(doc: object, opts: object) => void} ctx.onCommitDoc
 * @param {() => void} ctx.onReadOnlyBlocked
 * @param {(message: string) => void} ctx.onStatus
 */
export function createIcsDialog(ctx) {
  const {
    root,
    readOnly,
    limitOpts,
    getDoc,
    getZone,
    isDestroyed,
    onCommitDoc,
    onReadOnlyBlocked,
    onStatus,
  } = ctx;

  let layer = null;
  let dialogEl = null;
  let nodes = null; // built once, on first open; removed with root on destroy
  let open = false;
  let returnFocus = null;
  let keyHandler = null;
  let revokeTimer = null;
  let parsed = null; // parseICS output awaiting preview/commit
  let plan = null; // importInto output for the shown preview
  let readSeq = 0; // FileReader generations: only the newest selection's read may land

  function status(message) {
    if (nodes) nodes.statusEl.textContent = message;
  }

  function build() {
    const titleId = `ntcal-ics-title-${++icsDialogSeq}`;
    const layerEl = el('div', { class: 'ntcal-ics-layer', hidden: true });
    const backdrop = el('div', { class: 'ntcal-ics-backdrop', onClick: () => close() });
    const dialog = el('div', {
      class: 'ntcal-ics-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
    });
    const heading = el('h2', { class: 'ntcal-ics-title', id: titleId, text: 'Import / export .ics' });
    const closeBtn = el('button', {
      type: 'button', class: 'ntcal-ics-close', text: '×', 'aria-label': 'Close',
      onClick: () => close(),
    });
    const header = el('div', { class: 'ntcal-ics-header' }, [heading, closeBtn]);

    // Export.
    const exportWarnings = el('ul', { class: 'ntcal-ics-warnings', hidden: true });
    const exportBtn = el('button', {
      type: 'button', class: 'ntcal-btn ntcal-ics-export', text: 'Download .ics',
      onClick: () => runExport(),
    });
    const exportFallback = el('textarea', {
      class: 'ntcal-ics-fallback', rows: '8', readonly: 'readonly', hidden: true,
      'aria-label': 'ICS export text',
    });
    const exportSection = el('div', { class: 'ntcal-ics-section' }, [
      el('h3', { class: 'ntcal-ics-heading', text: 'Export' }),
      el('p', {
        class: 'ntcal-ics-note',
        text: 'Downloads the whole calendar as an .ics file. Anything the format cannot carry '
          + '(task completion state, planner-specific fields, non-IANA time zones) is listed as a '
          + 'warning — never dropped silently.',
      }),
      exportWarnings,
      exportBtn,
      exportFallback,
    ]);

    // Import.
    const fileInput = el('input', {
      type: 'file', class: 'ntcal-ics-file', accept: '.ics,text/calendar',
      'aria-label': 'Choose an .ics file to import',
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      fileInput.value = '';
      resetPreview();
      if (typeof FileReader !== 'function') {
        status('This environment cannot read files — use the host API importIcs(text) instead.');
        return;
      }
      const seq = ++readSeq;
      const reader = new FileReader();
      reader.onload = () => {
        if (seq !== readSeq) return;
        applyText(String(reader.result ?? ''), file.name);
      };
      reader.onerror = () => {
        if (seq !== readSeq) return;
        status('The file could not be read.');
      };
      status(`Reading “${file.name}”…`);
      try { reader.readAsText(file, 'utf-8'); } catch { reader.onerror(); }
    });
    const fileLabel = el('label', { class: 'ntcal-ics-filelabel', text: 'ICS file ' });
    fileLabel.appendChild(fileInput);
    const previewSummary = el('p', { class: 'ntcal-ics-summary' });
    const previewList = el('ul', { class: 'ntcal-ics-issues' });
    const preview = el('div', { class: 'ntcal-ics-preview', hidden: true }, [previewSummary, previewList]);
    const commitBtn = el('button', {
      type: 'button', class: 'ntcal-btn ntcal-btn--primary ntcal-ics-commit', text: 'Add to calendar',
      hidden: true, onClick: () => commitImport(),
    });
    const readOnlyNote = el('p', {
      class: 'ntcal-ics-note ntcal-ics-readonly', hidden: true,
      text: 'This calendar is read-only: you can preview an import and export the calendar, but nothing can be added.',
    });
    const importSection = el('div', { class: 'ntcal-ics-section' }, [
      el('h3', { class: 'ntcal-ics-heading', text: 'Import' }),
      el('p', {
        class: 'ntcal-ics-note',
        text: 'Adds events and tasks from an .ics file. Import is additive: nothing already in the '
          + 'calendar is replaced or removed, duplicates are skipped and listed, and every skip, '
          + 'new category and parser issue is shown in the preview before anything is committed.',
      }),
      fileLabel,
      preview,
      commitBtn,
      readOnlyNote,
    ]);

    const statusEl = el('p', { class: 'ntcal-ics-status', role: 'status', 'aria-live': 'polite' });
    dialog.append(header, exportSection, importSection, statusEl);
    layerEl.append(backdrop, dialog);
    root.appendChild(layerEl);

    layer = layerEl;
    dialogEl = dialog;
    nodes = {
      closeBtn, exportWarnings, exportFallback,
      preview, previewSummary, previewList, commitBtn, readOnlyNote, statusEl,
    };
  }

  function resetPreview() {
    parsed = null;
    plan = null;
    if (!nodes) return;
    nodes.preview.setAttribute('hidden', '');
    nodes.commitBtn.setAttribute('hidden', '');
    nodes.previewSummary.textContent = '';
    clear(nodes.previewList);
    nodes.readOnlyNote.setAttribute('hidden', '');
  }

  function applyText(text, label = '') {
    if (isDestroyed()) return;
    const doc = getDoc();
    let nextParsed;
    try {
      nextParsed = parseICS(text, { defaultZone: doc.settings.timezone });
    } catch (err) {
      status(`The file could not be parsed: ${(err && err.message) || err}`);
      return;
    }
    let nextPlan;
    try {
      nextPlan = importInto(doc, nextParsed, limitOpts);
    } catch (err) {
      status(`The file could not be compared with this calendar: ${(err && err.message) || err}`);
      return;
    }
    parsed = nextParsed;
    plan = nextPlan;
    renderPreview(label);
  }

  function renderPreview(label) {
    if (!nodes || !plan) return;
    nodes.preview.removeAttribute('hidden');
    clear(nodes.previewList);
    const addedEvents = plan.added.events.length;
    const addedTasks = plan.added.tasks.length;
    const addedCats = plan.added.categories.length;
    const updatedItems = (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
    const total = addedEvents + addedTasks + addedCats + updatedItems;
    const parts = [];
    if (addedEvents) parts.push(`${addedEvents} event${addedEvents === 1 ? '' : 's'}`);
    if (addedTasks) parts.push(`${addedTasks} task${addedTasks === 1 ? '' : 's'}`);
    if (addedCats) parts.push(`${addedCats} categor${addedCats === 1 ? 'y' : 'ies'}`);
    const clauses = [];
    if (parts.length) clauses.push(`adds ${parts.join(', ')}`);
    if (updatedItems) clauses.push(`updates ${updatedItems} item${updatedItems === 1 ? '' : 's'}`);
    const who = label ? ` of “${label}”` : '';
    const limitBlocked = plan.issues.some((i) => i.code === 'limit_exceeded' || i.code === 'document_size');
    nodes.previewSummary.textContent = clauses.length
      ? `Preview${who}: ${clauses.join('; ')}.${updatedItems ? '' : ' Nothing is replaced or removed.'}`
      : limitBlocked
        ? `Preview${who}: nothing could be added — the planner is at one of its limits (see below).`
        : `Preview${who}: nothing to add — every item is already in this calendar.`;
    for (const s of plan.skipped) {
      nodes.previewList.append(el('li', { text: `Skipped (already present): ${s.title} — ${s.reason}` }));
    }
    for (const issue of plan.issues) {
      nodes.previewList.append(el('li', {
        class: issue.level === 'issue' ? 'ntcal-ics-issue ntcal-ics-issue--warn' : 'ntcal-ics-issue',
        text: issue.message,
      }));
    }
    if (readOnly) {
      nodes.readOnlyNote.removeAttribute('hidden');
      nodes.commitBtn.setAttribute('hidden', '');
    } else {
      nodes.readOnlyNote.setAttribute('hidden', '');
      if (total > 0) nodes.commitBtn.removeAttribute('hidden');
      else nodes.commitBtn.setAttribute('hidden', '');
    }
    status(clauses.length ? `Preview ready: ${clauses.join('; ')}.` : 'Preview: nothing to add.');
  }

  function commitImport() {
    if (isDestroyed() || !open) return;
    if (readOnly) { onReadOnlyBlocked(); return; }
    if (!parsed) return;
    const nextPlan = importInto(getDoc(), parsed, limitOpts);
    if (plan && icsPlanSignature(plan) !== icsPlanSignature(nextPlan)) {
      plan = nextPlan;
      renderPreview('');
      status('The calendar changed since the preview — review the updated plan, then confirm again.');
      return;
    }
    const total = nextPlan.added.events.length + nextPlan.added.tasks.length + nextPlan.added.categories.length
      + (nextPlan.updated?.events?.length ?? 0) + (nextPlan.updated?.tasks?.length ?? 0);
    if (!total) {
      plan = nextPlan;
      renderPreview('');
      const limitBlocked = nextPlan.issues.some((i) => i.code === 'limit_exceeded' || i.code === 'document_size');
      status(limitBlocked
        ? 'Nothing was imported — the planner is at one of its limits; the reason is listed above.'
        : 'Nothing to add — every item is already in this calendar.');
      return;
    }
    close();
    onCommitDoc(nextPlan.doc, { undo: icsAddedLabel(nextPlan) });
  }

  function download(text) {
    try {
      if (typeof document === 'undefined' || typeof Blob !== 'function'
        || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
      const blob = new Blob([text], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = el('a', { href: url, download: `calendar-${todayInZone(getZone())}.ics` });
      const body = document.body ?? root;
      body.appendChild(anchor);
      anchor.click();
      if (anchor.parentNode) anchor.parentNode.removeChild(anchor);
      revokeTimer = setTimeout(() => {
        revokeTimer = null;
        try { URL.revokeObjectURL(url); } catch { /* nothing to do */ }
      }, 30_000);
      if (typeof revokeTimer.unref === 'function') revokeTimer.unref();
      return true;
    } catch {
      return false;
    }
  }

  function runExport() {
    if (isDestroyed() || !nodes) return;
    let result;
    try {
      result = serializeICS(getDoc(), {});
    } catch (err) {
      status(`The calendar could not be exported: ${(err && err.message) || err}`);
      return;
    }
    const { text, warnings } = result;
    clear(nodes.exportWarnings);
    if (warnings.length) {
      for (const w of warnings) nodes.exportWarnings.append(el('li', { text: w }));
      nodes.exportWarnings.removeAttribute('hidden');
    } else {
      nodes.exportWarnings.setAttribute('hidden', '');
    }
    if (download(text)) {
      nodes.exportFallback.setAttribute('hidden', '');
      nodes.exportFallback.value = '';
      status(warnings.length
        ? `Download started. ${warnings.length} warning${warnings.length === 1 ? '' : 's'} — data the ICS format cannot carry is listed above.`
        : 'Download started.');
    } else {
      nodes.exportFallback.value = text;
      nodes.exportFallback.removeAttribute('hidden');
      if (typeof nodes.exportFallback.select === 'function') nodes.exportFallback.select();
      else nodes.exportFallback.focus();
      status('The file could not be downloaded here — the full .ics text is below; copy it manually.');
    }
  }

  function openDialog() {
    if (isDestroyed() || open) return;
    if (!nodes) build();
    open = true;
    returnFocus = typeof document !== 'undefined' ? document.activeElement : null;
    layer.removeAttribute('hidden');
    keyHandler = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
        return;
      }
      if (ev.key !== 'Tab') return;
      const focusables = collectFocusable(dialogEl, []);
      if (!focusables.length) return;
      ev.preventDefault();
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const idx = focusables.indexOf(active);
      if (ev.shiftKey) focusables[(idx <= 0 ? focusables.length : idx) - 1].focus();
      else focusables[(idx + 1) % focusables.length].focus();
    };
    root.addEventListener('keydown', keyHandler);
    nodes.closeBtn.focus();
    onStatus('ICS import/export dialog opened.');
  }

  function close() {
    if (!open) return;
    open = false;
    readSeq++;
    layer.setAttribute('hidden', '');
    if (keyHandler) { root.removeEventListener('keydown', keyHandler); keyHandler = null; }
    resetPreview();
    const target = returnFocus;
    returnFocus = null;
    if (!isDestroyed() && target && typeof target.focus === 'function') target.focus();
  }

  function destroy() {
    if (open) close();
    if (revokeTimer) { clearTimeout(revokeTimer); revokeTimer = null; }
  }

  return { open: openDialog, close, destroy };
}
