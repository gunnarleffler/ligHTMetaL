/**
 * index.js — the public entry point (spec §8).
 *
 * Exports: createCalendar(host, options) -> CalendarInstance · SUPPORTED_VERSIONS · PALETTE ·
 * CalendarError · serialize. Phase B renders Month, Week, Day and Agenda; the sheet is Phase C.
 */
import { CalendarError } from './error.js';
import { FORMAT, SUPPORTED_VERSIONS, FORMAT_VERSION } from './version.js';
import { PALETTE } from './palette.js';
import {
  parseDocument,
  normalize,
  serialize,
  emptyDocument,
  LIMITS,
  resolveLimit,
} from './doc.js';
import { orphanedOverrideCount, findOverride } from './recurrence.js';
import { projectItem, isTaskItem } from './project.js';
import { buildModel, viewRange } from './model.js';
import { planMonth, planTimeGrid, planAgenda } from './plan.js';
import { renderMonth } from './view-month.js';
import { renderTimeGrid } from './view-timegrid.js';
import { renderAgenda, agendaRefusalText } from './view-agenda.js';
import { createShell, createNarrowController } from './render.js';
import { createSidebar } from './sidebar.js';
import { createSheet } from './sheet.js';
import { createGridKeyboard, addMonthsClamped } from './grid.js';
import { clear, el } from './dom.js';
import {
  applyDraft,
  saveOccurrence,
  seriesDraftFromOccurrence,
  removeOverride,
  skipOccurrence,
  removeItem,
  toggleTaskDone,
  draftFromItem,
  validateDraft,
  validateCategory,
  addCategory,
  updateCategory,
  removeCategory,
  documentTooLarge,
  nextId,
  nowIso,
  MESSAGES,
} from './mutate.js';
import { monthTitle, dateLong, dateShort, time } from './format.js';
import {
  deviceZone,
  resolveZone,
  todayInZone,
  zoneLabel,
  supportsIntlZone,
  instantToCivil,
  civilDateFromOrdinal,
  dayOrdinal,
  addDays,
  shiftCivil,
} from './dates.js';
import { parseICS, serializeICS, importInto } from './ics.js';
import { createIcsDialog, icsAddedLabel } from './ics-dialog.js';

const VIEWS = ['month', 'week', 'day', 'agenda'];
const NARROW_DEFAULT_VIEW = 'agenda'; // spec §5.6

// How many SETTLED texts the host may rightly hold are remembered (see trimHostTexts).
const HOST_TEXTS_KEPT = 10;

export function createCalendar(host, options = {}) {
  if (!host || host.nodeType !== 1) {
    throw new CalendarError('HOST_REQUIRED', 'A calendar needs an HTML element to render into.');
  }

  const deviceZ = options.zone || deviceZone();
  // §8.1 `locale`: the option, else the document's `settings.locale`, else the device's. Only the
  // NORMALIZED document is consulted (A-78): normalize() has already rejected a tag Intl cannot
  // construct, and a string seed has no `.settings` to read before it is parsed. The option and the
  // device value are checked the same way, so no candidate can throw RangeError while formatting.
  const hostLocale = usableLocale(options.locale);
  const deviceLocale = usableLocale(typeof navigator !== 'undefined' ? navigator.language : null);
  const issues = [];
  // Read-only is fixed for the instance's lifetime (§8.1): browsing and the sheet stay available,
  // every write path is closed, and `onCommit` never fires.
  const readOnly = options.readOnly === true;
  // §8.1 `monthOverflow` (§5.3): the Month `+n more` button expands the day in place ('expand', the
  // default) or navigates to Day view on that date ('day'). Any other value is the default.
  const monthOverflow = options.monthOverflow === 'day' ? 'day' : 'expand';
  // §8.1 `maxStack` (§5.4 CAP): how many overlapping timed columns a Week/Day cluster paints before
  // it collapses into `+n more`. Only a whole number >= 1 is a usable cap; anything else leaves
  // plan.js on the documented default (4).
  const maxStack = Number.isInteger(options.maxStack) && options.maxStack >= 1 ? options.maxStack : undefined;
  const maxSerializedBytes = resolveLimit(options.maxSerializedBytes, LIMITS.maxSerializedBytes);
  const maxItems = resolveLimit(options.maxItems, LIMITS.maxItems);
  const limitOpts = { maxSerializedBytes, maxItems };

  // --- seed document (spec §8.1): a string is parsed, an object is cloned, null starts empty ---
  let doc;
  if (typeof options.data === 'string') {
    doc = normalize(parseDocument(options.data), issues, { zone: deviceZ, ...limitOpts });
  } else if (options.data && typeof options.data === 'object') {
    doc = normalize(options.data, issues, { zone: deviceZ, ...limitOpts });
  } else {
    doc = emptyDocument({ zone: deviceZ });
  }

  let zone = resolveZone(doc.settings.timezone, deviceZ).zone;
  const pickLocale = () => hostLocale || doc.settings.locale || deviceLocale || 'en-US';
  let locale = pickLocale();
  let narrow = typeof host.clientWidth === 'number' && host.clientWidth > 0 && host.clientWidth < (options.narrowBreakpoint ?? 760);
  let view = VIEWS.includes(options.view)
    ? options.view
    : (narrow && !options.view ? NARROW_DEFAULT_VIEW : doc.settings.defaultView);
  let anchorDate = options.date || todayInZone(zone);
  let expandedDays = new Set();
  let expandedClusters = new Set();
  let hoursLocked = true;
  let agendaFilter = options.agendaFilter === 'all' ? 'all' : 'tasks';
  const hiddenCategoryIds = new Set();
  // §5.5/A-33: the Agenda is ONE fixed window of LIMITS.agendaHorizonDays days starting at the
  // anchor, and paging slides the whole window. `agendaState` remembers a page that was REFUSED
  // because its destination window would exceed LIMITS.maxOccurrencesInView: the window stays put
  // and the Refine hint names the refused direction until the anchor or the view changes.
  let agendaState = null; // { anchor, dir: -1 | 1 }
  let zoneDisplay = doc.settings.zoneDisplay;
  let destroyed = false;
  let baseline = serialize(doc);
  let dirty = false;
  let lastModel = null;
  // §8.1 `onNavigate`: the view + range last painted, and how many host-driven calls are running.
  let navKey = null;
  let navQuiet = 0;

  /**
   * A-41 / §7.4: keep the `orphan_overrides` notice in this component's single long-lived `issues`
   * array current with the document. Same shape as doc.js's `document_size` handling: the notice is
   * replaced in place (re-appending would put a fresh duplicate in getIssues() on every commit) and
   * removed when no item has orphaned overrides anymore. Lives here rather than in doc.js because
   * doc.js must not import recurrence.js (recurrence.js imports LIMITS from doc.js — a cycle).
   */
  function refreshOrphanNotice() {
    // Recurrence reads civil projections and their placement zones; keys stay civil.
    const fallback = resolveZone(doc.settings?.timezone, deviceZ).zone;
    let count = 0;
    for (const [items, kind] of [[doc.events, 'event'], [doc.tasks, 'task']]) {
      for (const item of items ?? []) {
        const p = projectItem(item, kind, fallback);
        count += orphanedOverrideCount(p.item, kind, { zone: p.zone });
      }
    }
    const idx = issues.findIndex((i) => i.code === 'orphan_overrides');
    if (count > 0) {
      if (idx === -1) {
        issues.push({
          level: 'notice',
          code: 'orphan_overrides',
          message: 'Some customized occurrences no longer match their repeating rule; they are kept in the document but not shown.',
          count,
        });
      } else {
        issues[idx].count = count;
      }
    } else if (idx !== -1) {
      issues.splice(idx, 1);
    }
  }
  refreshOrphanNotice();
  let statusState = 'idle'; // 'idle' | 'saving' | 'saved' | 'error' | 'conflict'
  // §6.6: bumped by every NEW status event (a commit, a host state change, a one-shot stamp) so
  // the shell's live region re-announces a second event that lands the same words as the first
  // (two imports, both "Added 1 item(s) — Undo"), while an unchanged state repainted on every
  // render still touches the DOM not at all. See stampStatus() and paintStatus().
  let statusEpoch = 0;
  let commitQueued = false;
  let commitGeneration = 0;
  // The newest document text due to the host, and what became of it: { text, sent, running, failed,
  // conflicted, taken }. `sent` is false when a conflict held the text back; `conflicted` marks a text
  // a conflict refused or held, and `taken` is then the last text the host fetched through getData();
  // `running` while onCommit's promise is unsettled, and `saidSaved` once the host has reported it
  // saved meanwhile. Null until
  // the loaded document is first committed. Each text is a COMPLETE document, so only the newest
  // save decides whether the calendar is saved.
  let save = null;
  let inFlight = 0; // onCommit calls not settled yet, superseded ones and a replaced document's included
  const runningTexts = new Map(); // text → how many of those calls carry it
  let errorTrace = null; // an 'error' report that may be about an older save: see traceError()
  let lastReportedStatus = null;
  // Fingerprint of the load-time repair set last surfaced through options.onStatus (M3): the notice
  // goes out once per DISTINCT set, not once per load or render. Same in-place dedupe idea as the
  // document_size / orphan_overrides notices — `issues` lives for the component's lifetime and
  // normalize() appends to it, so re-reporting blindly would duplicate forever.
  let lastReportedRepairs = null;
  // The texts the host may rightly hold (A-53), oldest first: its seed — as it gave it, and as our
  // canonical form — then each text it was given, by onCommit or by our getData(). A save can be
  // pending, fail, or land late, so older texts stay until the host is seen past them. A conflict
  // means options.getData() is none of these: the host holds something the document on screen was
  // not built from.
  let hostKnown = knownHostTexts(options.data, baseline);
  let hostSeen = null; // the entry the host was last seen to hold
  let conflict = false;
  let undo = null; // { doc, text, label, timer } — single-level history (§6.2)
  let sheet = null;
  let keyboard = null;
  let pendingDelete = null; // { key, timer } — the two-step delete in the grid (§6.2)
  // The roving-tabindex focus: one date (and, in the time grid, one slot) at a time (§6.4).
  let focusState = { date: anchorDate, minute: (doc.settings.dayStartHour ?? 8) * 60 };

  const tzSupported = supportsIntlZone();
  if (!tzSupported) {
    zoneDisplay = 'device';
    issues.push({ level: 'notice', code: 'tz_unsupported', message: 'Time zones are not supported in this browser; times are shown as your device’s local time.' });
  }

  function displayZone() {
    return zoneDisplay === 'device' ? deviceZ : zone;
  }

  /**
   * The single stop for a blocked write: the status line says why, so a click or keystroke is
   * never silently swallowed (§8.1).
   */
  const readOnlyBlocked = () => {
    stampStatus('This calendar is read-only.');
    return true;
  };

  const callbacks = {
    onNotice: (message) => stampStatus(message),
    onDayNumber: (date) => {
      if (view === 'month') { view = 'day'; anchorDate = date; render(); }
    },
    onOpenOccurrence: (itemId, key) => {
      openItem(itemId, key);
    },
    onCreate: (date, allDay, startTime) => {
      openSheetAt({ kind: 'new', date, allDay, startTime });
    },
    onMore: (date) => {
      // §5.3: with `monthOverflow: 'day'` the Month `+n more` navigates to Day view on that date.
      if (monthOverflow === 'day') { view = 'day'; anchorDate = date; render(); return; }
      expandedDays = new Set(expandedDays);
      if (expandedDays.has(date)) expandedDays.delete(date); else expandedDays.add(date);
      render();
    },
    onMoreAllDay: (date, count) => {
      expandedDays = new Set(expandedDays);
      if (expandedDays.has(date)) expandedDays.delete(date); else expandedDays.add(date);
      render();
      stampStatus(expandedDays.has(date) ? `Showing all all-day items on ${dateLong(date, locale)}.` : `${count} all-day items hidden on ${dateLong(date, locale)}.`);
    },
    onExpandCluster: (clusterKey, hiddenCount) => {
      expandedClusters = new Set(expandedClusters);
      if (expandedClusters.has(clusterKey)) expandedClusters.delete(clusterKey); else expandedClusters.add(clusterKey);
      render();
      stampStatus(
        expandedClusters.has(clusterKey)
          ? `Showing all ${hiddenCount + 1} overlapping items.`
          : `${hiddenCount} overlapping items hidden.`,
      );
    },
    onAgendaShift: (dir) => { shiftAgendaRange(dir); },
    onAgendaFilter: (next) => {
      if ((next === 'all' || next === 'tasks') && next !== agendaFilter) {
        agendaFilter = next;
        render();
      }
    },
    onToggleDone: (itemId, key) => {
      toggleDone(itemId, key);
    },
    today: () => {
      anchorDate = todayInZone(zone);
      shell.revealDate(anchorDate);
      agendaState = null;
      render();
    },
    toggleHoursLock: () => {
      if (view !== 'day' && view !== 'week') return;
      hoursLocked = !hoursLocked;
      render();
    },
    prev: () => { step(-1); },
    next: () => { step(1); },
    dayPrev: () => { goDay(-1); },
    dayNext: () => { goDay(1); },
    setView: (v) => {
      if (!VIEWS.includes(v)) return;
      if (v !== view) agendaState = null; // §5.5: a refused Agenda page does not outlive the view
      view = v;
      render();
    },
    toggleHideCompleted: () => {
      // The setting lives in the document, so in read-only mode the toolbar control is disabled too.
      if (readOnly) return readOnlyBlocked();
      commit({ ...doc, settings: { ...doc.settings, hideCompleted: !doc.settings.hideCompleted } });
    },
    toggleZoneDisplay: () => {
      // Review #6 (§3.2, §8.2): zoneDisplay is a STORED setting, not a view-local toggle — the chip
      // goes through the same commit path as every other setting, so onCommit fires and the mode
      // survives a reload. Read-only keeps the guard (§6.2): no commit, no mutation, an announcement.
      if (readOnly) return readOnlyBlocked();
      const next = zoneDisplay === 'document' ? 'device' : 'document';
      commit({ ...doc, settings: { ...doc.settings, zoneDisplay: next } });
    },
    onNarrowChange: (isNarrow) => {
      narrow = isNarrow;
      render();
    },
    // Plan §6.5/§6.6: the toolbar's calendar zone link opens the SAME reusable zone picker an
    // item's zone link opens — in calendar mode. openSheetAt owns the read-only guard for it.
    openZonePicker: () => openSheetAt({ kind: 'zone' }),
    // Toolbar "ICS" button (render.js owns no guard): opens the import/export dialog below.
    openIcs: () => icsDialog.open(),
    nowLineOptions: options.nowLine,
  };

  const sidebar = createSidebar({
    onPickDate(date) {
      anchorDate = date;
      focusState = { ...focusState, date };
      agendaState = null;
      render();
    },
    onToggleCategory(id) {
      if (!hiddenCategoryIds.delete(id)) hiddenCategoryIds.add(id);
      agendaState = null;
      render();
    },
    onNewEvent: readOnly ? undefined : () => openSheetAt({ kind: 'new', date: anchorDate }),
  }, { today: todayInZone(displayZone()), firstDayOfWeek: doc.settings.firstDayOfWeek });
  const shell = createShell(host, { ...callbacks, sidebar });
  const narrowController = createNarrowController(host, callbacks.onNarrowChange, {
    breakpoint: options.narrowBreakpoint,
    ResizeObserver: options.ResizeObserver,
    onSidebarFit: (fit) => shell.setSidebarFit(fit),
    // §6.2.1: the editor's 600px breakpoint rides the SAME observer, independent of the 760px
    // view breakpoint. It is measured on the component root — the element sheet.remeasure()
    // measures — and only triggers: the sheet re-measures and moves its action row itself,
    // without a rebuild, so the draft, focus and any armed prompt survive. Never a render():
    // the editor crossing alone changes nothing in the views. `sheet` is assigned just below;
    // a notification before that (or after destroy) has no open editor to move.
    editorTarget: shell.root,
    onEditorChange: () => {
      if (!destroyed && sheet) sheet.remeasure();
    },
  });
  narrow = narrowController.isNarrow();
  shell.setNarrow(narrow);
  shell.setSidebarFit(narrowController.isSidebarFit());

  // ---- Day-view touch swipe: previous / next day ------------------------------------------------
  //
  // A DELIBERATE horizontal swipe in Day view pages one day: left → next day, right → previous.
  // It rides the exact same navigation path as the accessible day arrows (goDay → dayPrev /
  // dayNext), so title, range and onNavigate behave identically to pressing the buttons.
  // Rules:
  //   * Touch-only — these are touchstart/touchend/touchcancel listeners; mouse and keyboard
  //     events never reach them.
  //   * Deliberate horizontal travel — the swipe must cover SWIPE_MIN_DX horizontally, be at
  //     least SWIPE_AXIS_RATIO times more horizontal than vertical, and finish within
  //     SWIPE_MAX_MS. Anything else (vertical scroll, tap, slow drag, pinch) is left to the
  //     browser: preventDefault() is NEVER called on move, so the grid's native vertical
  //     scrolling is untouched (the CSS touch-action side belongs to the scroll work).
  //   * Day view only — Month/Week/Agenda have their own paging and ignore the gesture.
  //   * The toolbar and the sheet live OUTSIDE the view container, so controls and sheet
  //     interactions never see these listeners; a click landing right after a consumed swipe is
  //     swallowed so an item under the finger does not open.
  // The listeners sit on the stable view container (render() swaps its content, not itself) and
  // are removed by detachSwipe() on destroy() and on a failed first render.
  const SWIPE_MIN_DX = 48; // px of horizontal travel that makes a swipe deliberate
  const SWIPE_AXIS_RATIO = 1.5; // horizontal travel must dominate vertical travel this much
  const SWIPE_MAX_MS = 800; // slower than this is a drag, not a swipe
  const SWIPE_CLICK_GUARD_MS = 500; // window in which a trailing click is swallowed
  let swipeTrack = null; // { id, x0, y0, t0 } — the single touch being tracked, else null
  let swipeConsumedAt = 0; // timestamp of the last consumed swipe (click-guard window)

  /** Move the Day anchor one civil day — the day arrows' and the swipe's shared path. */
  function goDay(delta) {
    anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + delta);
    render();
  }

  function onTouchStart(ev) {
    if (view !== 'day') return;
    const touches = ev.touches;
    // Exactly one finger: a second touch means pinch/zoom or a scroll takeover — no swipe.
    if (!touches || touches.length !== 1) { swipeTrack = null; return; }
    const t = touches[0];
    swipeTrack = { id: t.identifier ?? 0, x0: t.clientX, y0: t.clientY, t0: Date.now() };
  }

  function onTouchCancel() {
    swipeTrack = null;
  }

  function onTouchEnd(ev) {
    const track = swipeTrack;
    swipeTrack = null;
    if (!track || view !== 'day') return;
    const list = ev.changedTouches;
    if (!list) return;
    let t = null;
    for (let i = 0; i < list.length; i++) {
      if ((list[i].identifier ?? 0) === track.id) { t = list[i]; break; }
    }
    if (!t) return;
    if (Date.now() - track.t0 > SWIPE_MAX_MS) return; // a slow drag is a drag
    const dx = t.clientX - track.x0;
    const dy = t.clientY - track.y0;
    if (Math.abs(dx) < SWIPE_MIN_DX) return; // not deliberate enough
    if (Math.abs(dx) < SWIPE_AXIS_RATIO * Math.abs(dy)) return; // mostly vertical: leave it be
    swipeConsumedAt = Date.now();
    if (dx < 0) goDay(1); // swipe left → next day
    else goDay(-1); // swipe right → previous day
  }

  /** Swallow the click that would otherwise open the item under the finger after a swipe. */
  function onSwipedClick(ev) {
    if (Date.now() - swipeConsumedAt > SWIPE_CLICK_GUARD_MS) return;
    swipeConsumedAt = 0;
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
  }

  const swipeTarget = shell.viewContainer || shell.view;

  function attachSwipe() {
    swipeTarget.addEventListener('touchstart', onTouchStart);
    swipeTarget.addEventListener('touchend', onTouchEnd);
    swipeTarget.addEventListener('touchcancel', onTouchCancel);
    swipeTarget.addEventListener('click', onSwipedClick, true); // capture: ahead of item handlers
  }

  function detachSwipe() {
    swipeTarget.removeEventListener('touchstart', onTouchStart);
    swipeTarget.removeEventListener('touchend', onTouchEnd);
    swipeTarget.removeEventListener('touchcancel', onTouchCancel);
    swipeTarget.removeEventListener('click', onSwipedClick, true);
    swipeTrack = null;
    swipeConsumedAt = 0;
  }

  attachSwipe();

  // The sheet lives in its own layer inside the component root, so it inherits the host's tokens
  // and is removed by shell.destroy() without a second teardown path.
  const sheetLayer = el('div', { class: 'ntcal-sheet-layer' });
  shell.root.appendChild(sheetLayer);
  sheet = createSheet(sheetLayer, {
    onSave: sheetAction(handleSheetSave),
    onDelete: sheetAction(handleSheetDelete),
    onRevert: sheetAction(handleSheetRevert),
    // §10.7/A-50: the Manage-categories delete confirm states how many items will be left
    // uncategorized. The sheet has no document, so the host supplies the count.
    categoryUsage: (id) => [...(doc.events ?? []), ...(doc.tasks ?? [])]
      .filter((item) => item.categoryId === id).length,
    // §6.2/§6.4: when the element that opened the sheet is gone, focus lands on the roving cell.
    fallbackFocus: () => keyboard?.focusCell(focusState.date),
  });

  const icsDialog = createIcsDialog({
    root: shell.root,
    readOnly,
    limitOpts,
    getDoc: () => doc,
    getZone: () => zone,
    isDestroyed: () => destroyed,
    onCommitDoc: (nextDoc, opts) => commit(nextDoc, opts),
    onReadOnlyBlocked: readOnlyBlocked,
    onStatus: stampStatus,
  });

  /**
   * §5.5/A-33: slide the Agenda's fixed window by one horizon. `Load earlier`/`Load later`, the
   * toolbar ‹ ›, PageUp/PageDown and an arrow key stepping off the first/last day all come through
   * here, so they share one window and one cap check. A destination window that would carry more
   * than LIMITS.maxOccurrencesInView occurrences is refused: the current window stays, nothing is
   * truncated, and the Refine hint and the status line name the refused direction. `focusDate`
   * (default: the new window's first day) is where the roving focus lands. Returns whether the
   * window moved.
   */
  function shiftAgendaRange(dir, focusDate) {
    if (view !== 'agenda') return false;
    const sign = dir < 0 ? -1 : 1;
    const offset = sign * LIMITS.agendaHorizonDays;
    const base = currentRange();
    const start = addDays(base.start, offset);
    const endExclusive = addDays(base.endExclusive, offset);
    const probe = buildModel(doc, { start, endExclusive }, { zone, zoneDisplay, deviceZone: deviceZ, hiddenCategoryIds });
    if (probe.notices.some((n) => n.code === 'limit_exceeded')) {
      agendaState = { anchor: anchorDate, dir: sign };
      render();
      stampStatus(agendaRefusalText(sign));
      return false;
    }
    anchorDate = start;
    focusState = { ...focusState, date: focusDate ?? start };
    agendaState = null;
    render();
    return true;
  }

  function step(delta) {
    if (view === 'agenda') { shiftAgendaRange(delta); return; }
    agendaState = null;
    if (view === 'month') {
      anchorDate = addMonthsClamped(anchorDate, delta);
    } else if (view === 'week') {
      anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + 7 * delta);
    } else {
      anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + delta);
    }
    render();
  }

  /**
   * Apply an accepted mutation and fire `onCommit` once per frame (spec §8.3).
   * The baseline is set optimistically; if the host's promise rejects the local edits stay put and
   * the status line offers Retry. Two mutations in the same tick coalesce into one `onCommit`.
   * `dirty` is left alone: a clean calendar stays clean until onCommit returns a promise (§8.3), and
   * an edit made on top of a pending or failed save does not make that save good.
   *
   * Every committed document goes through normalize() first (§11.1#1, A-30): mutate.js builds
   * documents by spreading, and what we hand the host must already be the canonical text, so a
   * load → save cycle of it changes nothing. It runs synchronously, before the baseline is set; a
   * document normalize() rejects throws here and nothing is applied. `opts.issues` receives its
   * repairs — the settings path reports them (§8.2 getIssues); for the other mutations they are this
   * component's own canonicalisation, so they go to a scratch list rather than appearing as repairs
   * of the user's data.
   */
  function commit(nextDoc, opts = {}) {
    const previous = doc;
    const next = normalize(nextDoc, opts.issues ?? [], { zone: deviceZ, ...limitOpts });
    doc = next;
    if (doc.settings.timezone !== previous.settings.timezone) zone = resolveZone(doc.settings.timezone, deviceZ).zone;
    // Review #6: the document is the single source of truth for zoneDisplay — every commit re-syncs
    // (the chip's own toggle is a commit, and undo/redo restore the committed mode with it).
    zoneDisplay = doc.settings.zoneDisplay;
    locale = pickLocale();
    refreshOrphanNotice();
    baseline = serialize(doc);
    if (conflict) dirty = true; // onCommit is suppressed, so this edit is going nowhere yet
    // Review #8 (§6.2/§6.6): a host-reported 'saving'/'saved' from the PREVIOUS save is stale the
    // moment a new commit starts — reset it so this commit's own state (Undo, unsaved) is shown.
    if (statusState === 'saving' || statusState === 'saved') statusState = 'idle';
    // Every commit is a new event for the status region, even when it lands the same words as
    // the previous one: bump the epoch so the confirmation (and its Undo button) is re-announced.
    statusEpoch += 1;
    if (opts.undo) rememberUndo(previous, opts.undo);
    // Undo reverts the MOST RECENT commit only: an unlabelled commit (a settings change, a task
    // toggle) that happened after a destructive one would otherwise be silently reverted too when
    // Undo restored the older snapshot — the user asked for one thing and lost another.
    else clearUndo();
    scheduleCommit();
    render();
  }

  function rememberUndo(previousDoc, label) {
    clearUndo();
    undo = {
      doc: previousDoc,
      label,
      timer: setTimeout(() => { undo = null; if (!destroyed) render(); }, 8000),
    };
    if (undo.timer && typeof undo.timer.unref === 'function') undo.timer.unref();
  }

  function clearUndo() {
    if (undo?.timer) clearTimeout(undo.timer);
    undo = null;
  }

  function doUndo() {
    if (!undo) return;
    const snapshot = undo.doc;
    clearUndo();
    commit(snapshot);
    stampStatus('Undone');
  }

  function scheduleCommit() {
    if (commitQueued) return;
    commitQueued = true;
    const generation = commitGeneration;
    Promise.resolve().then(() => {
      if (generation !== commitGeneration) return;
      commitQueued = false;
      flushCommit();
    });
  }

  function flushCommit() {
    if (destroyed || readOnly) return;
    const text = baseline;
    if (save && save.text === text && !save.failed) return;
    if (!conflict) {
      const hostText = readHostText();
      // Without getData there is nothing to check: a text a conflict refused stays refused until the
      // conflict is resolved our way (see onStatus), and anything else goes out.
      if (hostText === null ? !save?.conflicted : recognizeHostText(hostText)) {
        fireCommit(text);
        return;
      }
    }
    // A conflict suppresses onCommit until the host resolves it (§2.5.3, A-53): the text is held.
    const taken = save?.conflicted ? save.taken : null;
    save = { text, sent: false, running: false, failed: true, conflicted: true, taken };
    dirty = true;
    if (!conflict) setConflict();
  }

  /**
   * Is `text` one the host may rightly hold — one it was given, or the very document on screen? With
   * no save in flight the host cannot fall back to anything older than what it holds now, so older
   * texts are forgotten: if one returns later, someone put it there. A text recognized by value is
   * remembered as the host spells it, so the JSON comparison runs once per re-formatting rather than
   * on every save.
   */
  function recognizeHostText(text) {
    let at = hostKnown.lastIndexOf(text);
    if (at < 0) {
      at = hostKnown.findLastIndex((known) => sameText(known, text));
      if (at >= 0) hostKnown[at] = text;
      else if (sameText(text, baseline)) at = hostKnown.push(text) - 1;
      else return false;
    }
    if (inFlight === 0) hostKnown = hostKnown.slice(at);
    hostSeen = text;
    return true;
  }

  /** The host was given `text` and may store it. */
  function rememberHostText(text) {
    if (typeof options.getData !== 'function' || hostKnown.at(-1) === text) return;
    hostKnown = [...hostKnown.filter((known) => known !== text), text];
    trimHostTexts();
  }

  /**
   * While saves keep failing nothing prunes `hostKnown`, and each entry is a whole document, so the
   * SETTLED ones are capped at HOST_TEXTS_KEPT, oldest dropped first. Never counted or dropped: the
   * text the host was last seen to hold, and the text of every save still pending, since any of those
   * may yet land. (A pending save's text is held by its own promise anyway.) Forgetting a settled one
   * the host turns out to hold after all — a failed save whose write landed, or an older landed save
   * a lagging getData() still shows past the cap — costs a needless conflict, never an overwrite.
   */
  function trimHostTexts() {
    const settledTexts = hostKnown.filter((known) => known !== hostSeen && !runningTexts.has(known));
    const excess = settledTexts.length - HOST_TEXTS_KEPT;
    if (excess <= 0) return;
    const dropped = new Set(settledTexts.slice(0, excess));
    hostKnown = hostKnown.filter((known) => !dropped.has(known));
  }

  function setConflict() {
    conflict = true;
    statusState = 'conflict';
    statusEpoch += 1; // a fresh conflict is a new event even if the words repeat
    if (!destroyed) paintStatus();
  }

  /**
   * The host's stored text, or null when there is no `getData` or it throws. Every caller treats a
   * non-string as "the host is not available", so a thrown error is folded into that same result.
   */
  function readHostText() {
    if (typeof options.getData !== 'function') return null;
    try {
      const text = options.getData();
      return typeof text === 'string' ? text : null;
    } catch { return null; }
  }

  /**
   * A-53's *Copy my data*: the LOCAL document, which is what Reload would discard (the host still
   * has its own text). "Copied" waits for the clipboard to confirm, and the conflict's actions stay
   * on offer, since copying does not resolve it.
   */
  async function copyMyData() {
    let message = 'Copied';
    try {
      await navigator.clipboard.writeText(serialize(doc));
    } catch { // no clipboard in this context, or permission denied
      message = 'Could not copy — the clipboard is not available. Your edits are still in this calendar.';
    }
    if (!destroyed) stampStatus(message, conflict ? conflictActions() : null);
  }

  function conflictActions() {
    return [
      { label: 'Copy my data', onClick: copyMyData },
      { label: 'Reload', onClick: reloadFromHost },
    ];
  }

  /** A-53's *Reload*: take the host's text as the document, discarding local edits. */
  function reloadFromHost() {
    const text = readHostText();
    if (text === null) { setConflict(); return; }
    try {
      instance.setDocument(text);
    } catch (error) {
      reportError(error);
      stampStatus(error?.message ?? 'That text could not be loaded.');
    }
  }

  /**
   * §8.1 `onError`: every CalendarError the component catches internally goes to the host. A host
   * handler that throws never escapes back into the click or key handler that caught the error.
   */
  function reportError(error) {
    if (!(error instanceof CalendarError)) return;
    try { options.onError?.(error); } catch { /* a host handler must not break the component */ }
  }

  /**
   * M3 / A-21: repairs normalize() found while LOADING a document alter the host's data, so the
   * host must be told (§8.1 `onStatus` mirrors §6.6's `repaired` state) and the repaired document
   * must be persisted (§8.3): without a commit, a repair that assigns a fresh id — a duplicate
   * item id — is re-randomised on every reload and the document never settles. Called only when
   * the load actually repaired something, so a clean load stays commit-free (zero onCommit calls).
   *
   * @param {Array} repairs — the `repaired`-level issues normalize() appended during this load.
   */
  function reportLoadRepairs(repairs) {
    if (!repairs || repairs.length === 0) return;
    const fingerprint = repairs
      .map((i) => `${i.level}|${i.code}|${i.message}|${i.itemId ?? ''}|${i.path ?? ''}`)
      .join(';');
    if (fingerprint !== lastReportedRepairs) {
      lastReportedRepairs = fingerprint;
      if (options.onStatus) {
        try {
          options.onStatus({ state: 'repaired', count: repairs.length, issues: repairs.map((i) => ({ ...i })) });
        } catch { /* a host handler must not break the load */ }
      }
    }
    // Persist the repair through the ordinary coalescing path: one onCommit, and isDirty() is
    // false because `baseline` already equals the repaired text (the optimistic baseline, §8.3).
    if (!readOnly) scheduleCommit();
  }

  /**
   * Hand one document to the host. Saves may overlap, and ORDERING THEM IS THE HOST'S JOB.
   *
   * A commit goes out at once even while an earlier onCommit promise is pending. Queueing it here
   * would leave the newest edits nowhere but in this tab, and for good behind a save that never
   * settles. A timeout on that queue would not make it safe: it cannot cancel the earlier write,
   * which may still land last.
   *
   * onCommit is called in edit order, so a host that writes over a network can number the calls and
   * must see to it that an older write never replaces a newer one. Only the store can guarantee that,
   * by refusing a stale sequence number or revision in the same atomic step as the write. Sending one
   * save at a time, always the newest text, narrows the race but does not close it: a request whose
   * answer was lost can still land late. Without such a store the last write to ARRIVE wins.
   * overwroteNewest() can report that afterwards, if `getData` reads the store; it prevents nothing.
   */
  function fireCommit(text) {
    if (!options.onCommit) return;
    const mine = { text, sent: true, running: true, failed: false, conflicted: false, taken: null };
    save = mine;
    inFlight += 1;
    runningTexts.set(text, (runningTexts.get(text) ?? 0) + 1);
    rememberHostText(text);
    // The last failure is history once a new attempt is under way; this one reports for itself.
    if (statusState === 'error') {
      statusState = 'idle';
      paintStatus();
    }
    let result;
    try {
      // §8.3: the argument is a single object { doc, issues } — `doc` is the complete canonical
      // text (not a diff), and `issues` is a SNAPSHOT of the current issue list (same contents,
      // fresh array), so a host can persist warnings alongside the document without being able
      // to mutate the component's state through the payload.
      result = options.onCommit({ doc: text, issues: [...issues] });
    } catch {
      settleCommit(mine, false);
      return;
    }
    if (result && typeof result.then === 'function') {
      if (save === mine) {
        dirty = true;
        if (!destroyed) paintStatus();
      }
      result.then(() => settleCommit(mine, true), () => settleCommit(mine, false));
    } else {
      settleCommit(mine, true);
    }
  }

  /**
   * The host answered one onCommit: it returned, threw, or its promise settled. Saves may overlap
   * and settle in any order, so an answer about anything but the newest save changes nothing — with
   * one exception, overwroteNewest().
   */
  function settleCommit(mine, ok) {
    mine.running = false;
    inFlight -= 1;
    const left = runningTexts.get(mine.text) - 1;
    if (left > 0) runningTexts.set(mine.text, left);
    else runningTexts.delete(mine.text);
    if (errorTrace) errorTrace[save === mine ? 'newestSettled' : 'olderSettled'] = true;
    const before = { dirty, statusState };
    if (save === mine ? !ok : ok && overwroteNewest(mine)) {
      save.failed = true;
      dirty = true;
      // A host may report the 409 and reject as well: the conflict is the more specific answer.
      if (!conflict && statusState !== 'error') {
        statusState = 'error';
        statusEpoch += 1; // a fresh failure is a new event even if the words repeat
      }
    } else if (save === mine && !mine.failed && mine.text === baseline) {
      // `mine.failed` here means the host reported the refusal through onStatus and then resolved.
      dirty = false;
      if (mine.saidSaved && statusState !== 'saved') { // the host's "saved", now confirmed
        statusState = 'saved';
        statusEpoch += 1;
      }
    }
    if (destroyed) return;
    if (inFlight === 0) {
      const hostText = readHostText();
      if (hostText !== null) recognizeHostText(hostText);
      else if (save === mine && !dirty) hostKnown = [baseline]; // nothing to read: take its word
    }
    trimHostTexts();
    // Only a change is painted, so a one-shot line ("Essay completed") outlives an uneventful save.
    if (dirty !== before.dirty || statusState !== before.statusState) paintStatus();
  }

  /**
   * An older save that lands after the newest one can leave the host holding the older text, with
   * the newest edits gone from it. Only a host that offers `getData` can show us that.
   */
  function overwroteNewest(mine) {
    if (destroyed || !save || !save.sent || save.running || save.failed) return false;
    const hostText = readHostText();
    return hostText !== null && sameText(hostText, mine.text) && !sameText(hostText, save.text);
  }

  /**
   * The host reported 'error' while a save older than the newest is still running. Reports name no
   * save, so it counts against the newest at once: that can cost a needless Retry, whereas dropping
   * it could hide lost edits. But a host reports a failure and settles that save's promise in one
   * task. If by the end of this task an older save has settled and the newest has not, the failure
   * was the older one's; the newest text supersedes it, and the report is withdrawn.
   */
  function traceError() {
    if (errorTrace) return; // a second report in the same task
    const before = { save, failed: save?.failed, dirty, conflict, statusState };
    const trace = { olderSettled: false, newestSettled: false };
    trace.timer = setTimeout(() => {
      errorTrace = null;
      if (!trace.olderSettled || trace.newestSettled || save !== before.save || statusState !== 'error') return;
      if (save) save.failed = before.failed;
      ({ dirty, conflict, statusState } = before);
      statusEpoch += 1;
      paintStatus();
    }, 0);
    errorTrace = trace;
  }

  /**
   * The host reported 'saved'. Returns the status to show, or null to leave things as they are. The
   * report names no save either, and here it is believing it wrongly that would hide lost edits.
   */
  function reportedSaved(olderRunning) {
    if (save?.running) {
      if (olderRunning && save.failed) return null; // an older save's line must not cover the newest's failure
      if (!olderRunning) save.failed = false;
      // Its promise has the last word: until it resolves, "Saved" would be a promise of our own.
      save.saidSaved = true;
      return 'saving';
    }
    if (save?.failed) {
      // The newest text is known not to be stored. Is this report about it?
      const hostText = save.sent ? null : readHostText();
      let stored;
      if (hostText !== null) {
        if (!recognizeHostText(hostText)) { // the host holds something else, whatever it saved
          if (!conflict) setConflict();
          return null;
        }
        stored = sameText(hostText, baseline);
      } else {
        // An older save may be what landed, unless the host announced a new attempt since the failure.
        if (olderRunning && statusState !== 'saving') return null;
        // It can only have saved a text it was given: by onCommit, or through our getData() while the
        // conflict held the edits. With neither, nothing says the conflict went our way.
        const kept = save.sent ? save.text : save.taken;
        if (!kept) {
          if (!conflict) setConflict();
          return null;
        }
        if (kept !== baseline) save = { text: kept, sent: true, running: false, failed: false, conflicted: false, taken: null };
        stored = kept === baseline;
      }
      if (!stored) { // it kept an earlier version of ours: the conflict is over, the edits since can go
        scheduleCommit();
        return 'idle';
      }
      markStored();
    } else if (save?.text === baseline) dirty = false;
    else if (commitQueued) return 'idle'; // about an earlier text: the newest is not even handed over yet
    return 'saved';
  }

  function markStored() {
    save = { text: baseline, sent: true, running: false, failed: false, conflicted: false, taken: null };
    dirty = false;
  }

  /** Retry goes through the same conflict check as any save: the note may have changed since. */
  function retryCommit() {
    if (save) save.failed = true;
    flushCommit();
  }

  // --- editing: the sheet and the mutations behind it ----------------------------------------

  /**
   * A sheet action whose mutation refuses (a per-item limit, an id that is gone, a document
   * normalize() rejects) answers with a message in the sheet, which stays open; the error goes to
   * the host's `onError` and never escapes into the click handler (§8.1). commit() normalizes
   * before it changes any state, so a refused action leaves the document untouched.
   */
  function sheetAction(handler) {
    return (...args) => {
      try {
        return handler(...args);
      } catch (error) {
        if (!(error instanceof CalendarError)) throw error;
        reportError(error);
        return { ok: false, errors: [{ field: null, message: error.message }], warnings: [] };
      }
    };
  }

  /**
   * An occurrence key is `${itemId}@${civilStart}`; exceptions are stored under the civil start.
   * The date is the part AFTER THE LAST `@`, never the first: item ids may themselves contain `@`
   * (a document may carry any non-empty id), so splitting on the first `@` took the rest of the id
   * as the date. grid.js already keys on the last `@`; the helpers must agree with it.
   */
  function civilStartOf(key) {
    const at = String(key ?? '').lastIndexOf('@');
    return at === -1 ? String(key ?? '') : String(key).slice(at + 1);
  }

  /** The item id an occurrence key belongs to — everything before its LAST `@` (review HIGH-1c). */
  function itemIdOf(key) {
    const at = String(key ?? '').lastIndexOf('@');
    return at === -1 ? null : String(key).slice(0, at);
  }

  function openSheetAt(target = {}) {
    guard();
    // Covers both creation affordances — the view's click and the keyboard's `n` (§8.1) — the
    // "New category" path, which arrives as kind:'category' with no id, and the calendar-zone
    // link (kind:'zone'), each of which would otherwise open a writable-looking sheet in a
    // read-only calendar. Viewing an existing item stays available: the sheet renders without
    // its mutating controls.
    const creating = target.kind === 'new' || target.kind === 'zone' || (target.kind === 'category' && !target.id);
    if (readOnly && creating) return readOnlyBlocked();
    if (sheet.isOpen()) sheet.closeNow();
    // Focus invariant (§6.4): the sheet restores focus to the item it was opened from. A function
    // is resolved when the sheet closes, so a save that re-rendered the view still finds the item.
    // The opener's day cell is captured now: a multi-day chip's key repeats on every covered day,
    // and only the date says which one the user opened (§5.3).
    const originDate = target.date
      ?? (typeof document !== 'undefined' && document.activeElement
        ? ownerValue(document.activeElement, 'ntcalDate') : null);
    const returnFocus = target.returnFocus
      ?? (target.key ? () => refocusKey(target.key, originDate) : null);
    // The same date rides along on the spec: the SAVE paths refocus by key/id after a commit
    // (lines marked "focusOccurrence(spec…") and need the day the sheet was opened from too.
    const spec = sheetSpec({ ...target, returnFocus, originDate });
    if (!spec) return;
    sheet.open(spec);
  }

  /**
   * The user opened an existing item from a view: a click on a chip, band, block or agenda row, or
   * Enter on it (§6.1). §8.1 `onOpenItem` sees it first, and a `true` return suppresses the built-in
   * sheet so the host can deep-link instead (A-48). Host-driven `openSheet()` does not come here.
   */
  function openItem(itemId, key) {
    if (typeof options.onOpenItem === 'function') {
      let suppressed = false;
      try {
        suppressed = options.onOpenItem(itemRef(itemId, key)) === true;
      } catch { /* a throwing host handler does not suppress the sheet */ }
      if (suppressed) return;
    }
    openSheetAt({ kind: 'occurrence', id: itemId, key });
  }

  /** A-48's ref: `{ itemId, occurrenceKey, date, allDay, kind }` for the occurrence the user opened. */
  function itemRef(itemId, key) {
    const occ = lastModel?.occurrences.find((o) => o.key === key);
    return {
      itemId,
      occurrenceKey: key,
      date: occ?.start?.date ?? civilStartOf(key).slice(0, 10),
      allDay: Boolean(occ?.allDay),
      kind: occ?.kind ?? ((doc.tasks ?? []).some((t) => t.id === itemId) ? 'task' : 'event'),
    };
  }

  /**
   * Refocus an occurrence by key after a close; fall back to its day cell if it was deleted.
   * A multi-day event paints one chip per covered day under the SAME occurrence key (§5.3), so a
   * bare key is ambiguous: with `date`, the chip inside THAT day's cell wins, and the user lands
   * back on the day they were on rather than the first day the key appears on.
   */
  function refocusKey(key, date) {
    if (date) {
      const cell = findByDataset(shell.view, 'ntcalDate', date);
      const scoped = cell ? findByDataset(cell, 'occKey', key) : null;
      if (scoped && typeof scoped.focus === 'function') { scoped.focus({ preventScroll: true }); return; }
    }
    const node = findByDataset(shell.view, 'occKey', key);
    if (node && typeof node.focus === 'function') { node.focus({ preventScroll: true }); return; }
    const at = key.lastIndexOf('@');
    const keyDate = at >= 0 ? key.slice(at + 1, at + 11) : null;
    const cell = keyDate ? findByDataset(shell.view, 'ntcalDate', keyDate) : null;
    if (cell && typeof cell.focus === 'function') cell.focus();
  }

  function sheetSpec(target) {
    const base = {
      categories: doc.categories,
      settings: doc.settings,
      // timezone-migration-plan §6.1: every date and time in the draft is a civil value in
      // `draft.zone`, the item's own zone. `zone` repeats it for the sheet's readouts; the display
      // zone is what the views show, for the "Shows as …" helper text when the two differ (T-13).
      zone: displayZone(),
      displayZone: displayZone(),
      locale,
      readOnly,
      returnFocus: target.returnFocus ?? null,
      // The day cell the sheet was opened from (openSheetAt): a multi-day event's chips share one
      // occurrence key and one item id across every covered day (§5.3), so post-save focus needs
      // this date to land back on the day the user came from.
      originDate: target.originDate ?? null,
    };

    if (target.kind === 'category') {
      const existing = target.id ? doc.categories.find((c) => c.id === target.id) : null;
      return {
        ...base,
        mode: 'category',
        draft: existing ? { ...existing } : { id: null, name: '', color: null },
      };
    }

    // Plan §6.5/§6.6: the calendar zone link's sheet is the reusable picker alone, seeded on the
    // stored zone; its Save commits `settings.timezone` (handleSheetSave's 'zone' branch).
    if (target.kind === 'zone') {
      return { ...base, mode: 'zone', draft: { zone: doc.settings.timezone ?? null } };
    }

    if (target.kind === 'new') {
      const date = target.date || anchorDate;
      const allDay = target.allDay !== false;
      const kind = target.itemKind === 'task' ? 'task' : 'event';
      // Plan T-7: a new item is in the DISPLAY zone — `date`/`startTime` are display-zone civil
      // values (the plan the user clicked on is laid out in it), so the form shows exactly the slot
      // that was clicked and stores it in that zone. A host may name another zone (§8.2 openSheet).
      const itemZone = typeof target.zone === 'string' && target.zone ? target.zone : displayZone();
      const startTime = target.startTime || `${String(doc.settings.dayStartHour).padStart(2, '0')}:00`;
      const start = allDay ? date : `${date}T${startTime}`;
      const end = allDay ? date : shiftCivil(start, 60);
      const draft = kind === 'task'
        ? { kind, id: null, title: '', description: '', categoryId: null, color: null, dueDate: date, dueTime: null, done: false, recurrence: null, zone: itemZone }
        : { kind, id: null, title: '', description: '', categoryId: null, color: null, allDay, start, end, recurrence: null, zone: itemZone };
      return { ...base, zone: itemZone, mode: 'create', draft, scope: 'series' };
    }

    // §8.2 documents the occurrence target as `id|key`: either names the item. A key-only open
    // (`{kind:'occurrence', key}`) resolves the id from the key — looking up `target.id` alone
    // opened NOTHING for that documented shape (review HIGH-1c).
    const id = target.id ?? (target.kind === 'occurrence' ? itemIdOf(target.key) : null);
    const item = id
      ? (doc.events ?? []).find((e) => e.id === id) ?? (doc.tasks ?? []).find((t) => t.id === id) ?? null
      : null;
    if (!item) return null;
    const isTask = isTaskItem(item);
    const isRepeating = Boolean(item.recurrence || (Array.isArray(item.rdates) && item.rdates.length > 0));
    // One occurrence of a series: the draft shows THAT occurrence — its own date, and its override
    // if it has one (§7.4, A-39). Read from the document, not the last rendered model, so a key
    // outside the visible range still opens with its override.
    const civilStart = target.kind === 'occurrence' && isRepeating && target.key
      ? civilStartOf(target.key) : null;
    // Shape-tolerant lookup (A-75a): an override key left in the other shape by an `allDay`
    // flip still belongs to this occurrence, so the sheet must show it (and offer Revert).
    // Tasks have no `allDay`, so their keys stay exact (findOverride enforces that itself).
    const overrides = civilStart ? findOverride(item, isTask ? 'task' : 'event', civilStart) ?? null : null;
    // Plan §6.1 (replacing review #7's display-zone boundary): the form shows the item in ITS OWN
    // zone — the zone the picker shows and the zone an edit is stored in. The views may show it
    // converted; the sheet's helper text bridges the two (T-13).
    const draft = draftFromItem(item, { kind: isTask ? 'task' : 'event', overrides, civilStart, zone: displayZone() });
    return {
      ...base,
      zone: draft.zone,
      mode: 'edit',
      itemId: item.id,
      occurrenceKey: target.kind === 'occurrence' ? target.key : null,
      overridden: Boolean(overrides),
      // The scope choice is only meaningful against a *specific* occurrence: a key-less open of a
      // recurring item edits the series itself, so its scope starts at 'series' and the sheet's
      // chooser (and Delete label) never claim an occurrence that is not identified (§6.2).
      scope: target.kind === 'occurrence' && isRepeating && target.key ? 'occurrence' : 'series',
      draft,
    };
  }

  function handleSheetSave(draft, spec) {
    const now = Date.now();
    if (spec.mode === 'category') return saveCategory(draft, spec);
    // Plan §6.5: the calendar-zone sheet commits the DISPLAY zone and nothing else — no item
    // edits ride along, so every stored instant keeps the zone its civil values were computed in;
    // render() re-resolves the display zone on the settings commit instead. Backstop (same rule
    // as an item's zone save): a zone this runtime cannot resolve stays a FIELD error and the
    // sheet remains open.
    if (spec.mode === 'zone') {
      const zone = typeof draft.zone === 'string' ? draft.zone.trim() : '';
      const resolved = zone ? resolveZone(zone, null) : null;
      if (!resolved || resolved.source === 'device') {
        return { ok: false, errors: [{ field: 'zone', message: MESSAGES.zoneRequired }], warnings: [] };
      }
      if (resolved.zone === doc.settings.timezone) return { ok: true }; // nothing moved: no commit
      commit({ ...doc, settings: { ...doc.settings, timezone: resolved.zone } });
      return { ok: true };
    }
    // The zone a draft or item without one is read in — the same fallback sheetSpec built the
    // draft with, so an unchanged value round-trips exactly (plan I-5).
    const fallbackZone = displayZone();

    // §10.7 A-49 / §11.4#21: a "New category…" staged inside the item sheet is coalesced with the
    // item save into ONE document transform — so ONE onCommit — and every other edited field of
    // the item survives, because this is the same save. The category is created in a local `base`
    // document only: if the item save below is rejected, `doc` is never touched and the sheet
    // reopens the sub-form with the message.
    let base = doc;
    let itemDraft = draft;
    if (draft.newCategory) {
      const nameErrors = validateCategory(doc, { name: draft.newCategory.name });
      if (nameErrors.length) {
        return { ok: false, errors: nameErrors.map((message) => ({ field: 'newCategory', message })), warnings: [] };
      }
      try {
        const id = nextId('c', (doc.categories ?? []).map((c) => c.id));
        base = addCategory(doc, { id, name: String(draft.newCategory.name).trim(), color: draft.newCategory.color ?? null }, { now });
        itemDraft = { ...draft, categoryId: id };
        delete itemDraft.newCategory;
      } catch (e) {
        reportError(e);
        return { ok: false, errors: [{ field: 'newCategory', message: e?.message ?? 'Could not add that category.' }], warnings: [] };
      }
    }

    if (spec.scope === 'occurrence' && spec.occurrenceKey) {
      // §4.4: what the form opened with — re-derived from the document exactly as sheetSpec built
      // it — so an occurrence time the rule generated inside a DST gap (shown with the sheet's
      // "Shifted forward" note) is not rejected as hand-entered when the user left it alone.
      const series = (doc.events ?? []).find((e) => e.id === spec.itemId)
        ?? (doc.tasks ?? []).find((t) => t.id === spec.itemId);
      const occKind = series && isTaskItem(series) ? 'task' : 'event';
      const occStart = civilStartOf(spec.occurrenceKey);
      const seriesRepeats = Boolean(series?.recurrence || (Array.isArray(series?.rdates) && series.rdates.length > 0));
      const original = seriesRepeats
        ? draftFromItem(series, { kind: occKind, civilStart: occStart, overrides: findOverride(series, occKind, occStart) ?? null, zone: fallbackZone })
        : null;
      const { errors, warnings } = validateDraft(itemDraft, {
        zone: fallbackZone, locale, termEnd: doc.settings.termEnd, doc, original, ...limitOpts,
      });
      if (errors.length) return { ok: false, errors, warnings };
      // The form shows the occurrence in the series' zone (plan §6.1, §6.3); saveOccurrence stores
      // only what differs from the series there (§7.4 allowed keys), so an unmodified Save adds no
      // override and a title edit does not freeze the occurrence's time, duration, description,
      // category or color.
      let next;
      try {
        next = saveOccurrence(base, spec.itemId, civilStartOf(spec.occurrenceKey), itemDraft, { now, zone: fallbackZone });
      } catch (error) {
        // Plan §6.1 / T-10: a changed time on a series whose zone does not resolve here is a FIELD
        // error on `zone`, exactly as applyDraft reports it for an "All occurrences" save — not a
        // host-level onError with no field (which sheetAction would make of the throw).
        if (error instanceof CalendarError && error.code === 'INVALID_ZONE') {
          return { ok: false, errors: [{ field: 'zone', message: MESSAGES.zoneRequired }], warnings };
        }
        throw error;
      }
      if (next === doc) {
        // Nothing about the occurrence changed: no commit, no onCommit, no "Saved — Undo".
        surfaceWarnings(warnings);
        focusOccurrence(spec.occurrenceKey, spec.originDate);
        return { ok: true };
      }
      commit(next, { undo: 'Saved' });
      // A save that succeeds may still carry warnings (e.g. repeat past the term end). The
      // sheet is closing, so the status region is the only place left to surface them (§6.6).
      surfaceWarnings(warnings);
      focusOccurrence(spec.occurrenceKey, spec.originDate);
      return { ok: true };
    }

    // Review HIGH-2 and its follow-up: a series-level save from a sheet opened on ONE occurrence
    // must not inherit that occurrence's date or override values. The form was built from the
    // clicked occurrence (`draftFromItem` with `civilStart`/`overrides`), so the draft is re-derived
    // from the BASE item, carrying only the fields the user actually edited (`spec.changed` — the
    // sheet's own per-key dirty comparison), and a time / all-day / duration edit is applied
    // base-relative instead of copying the clicked date into the series start (mutate.js
    // seriesDraftFromOccurrence). The form and the series share the item zone, so the date field
    // the user saw is the series' own civil date (plan §6.3).
    if (spec.occurrenceKey) {
      const baseItem = (doc.events ?? []).find((e) => e.id === spec.itemId)
        ?? (doc.tasks ?? []).find((t) => t.id === spec.itemId);
      if (baseItem) {
        const kind = isTaskItem(baseItem) ? 'task' : 'event';
        const baseRepeats = Boolean(baseItem.recurrence || (Array.isArray(baseItem.rdates) && baseItem.rdates.length > 0));
        const civilStart = baseRepeats ? civilStartOf(spec.occurrenceKey) : null;
        const shown = civilStart
          ? draftFromItem(baseItem, { kind, civilStart, overrides: findOverride(baseItem, kind, civilStart) ?? null, zone: fallbackZone })
          : null;
        const dateOf = (d) => String((kind === 'task' ? d?.dueDate : d?.start) ?? '').slice(0, 10);
        const rebased = seriesDraftFromOccurrence(baseItem, civilStart, itemDraft, {
          changed: spec.changed,
          dateMoved: Boolean(shown) && dateOf(itemDraft) !== dateOf(shown),
          zone: fallbackZone,
        });
        if (rebased.errors.length) return { ok: false, errors: rebased.errors, warnings: [] };
        itemDraft = rebased.draft;
      }
    }

    const result = applyDraft(base, itemDraft, { zone: fallbackZone, locale, termEnd: doc.settings.termEnd, now, ...limitOpts });
    if (result.errors.length) return { ok: false, errors: result.errors, warnings: result.warnings };
    commit(result.doc, { undo: 'Saved' });
    const notes = [];
    if (result.moved) {
      notes.push(`${result.moved} customized occurrence${result.moved === 1 ? '' : 's'} moved with the rest.`);
    }
    if (result.rewalled) {
      notes.push(`${result.rewalled} customized occurrence${result.rewalled === 1 ? '' : 's'} kept ${result.rewalled === 1 ? 'its' : 'their'} local time${result.rewalled === 1 ? '' : 's'}.`);
    }
    for (const w of result.warnings ?? []) if (w?.message) notes.push(w.message);
    if (notes.length) stampStatus(notes.join(' '));
    focusItem(result.item.id, spec.originDate);
    return { ok: true };
  }

  /** §6.6: warnings on an accepted save go to the status region — the sheet is already closed. */
  function surfaceWarnings(warnings) {
    const lines = (warnings ?? []).map((w) => w?.message).filter(Boolean);
    if (lines.length) stampStatus(lines.join(' '));
  }

  function handleSheetDelete(spec, scope) {
    const now = Date.now();
    if (spec.mode === 'category') {
      // The sheet refuses to build a writable category form when read-only (§6.2); this is the
      // backstop at the mutation layer — a read-only calendar never deletes a category (A-50).
      if (readOnly) { stampStatus('This calendar is read-only.'); return { ok: false, errors: [], warnings: [] }; }
      commit(removeCategory(doc, spec.draft.id, { now }), { undo: 'Category deleted' });
      return { ok: true };
    }
    if (scope === 'occurrence' && !spec.occurrenceKey) {
      // Review HIGH-1: "this occurrence" with NO occurrence identified must never fall through to
      // removeItem and destroy the whole series. The sheet cannot produce this state — its scope
      // chooser only appears on a sheet opened with an occurrence key — so this is the
      // mutation-layer backstop, and it refuses rather than guesses.
      return { ok: false, errors: [{ field: null, message: 'No single occurrence is identified — reopen the item from the occurrence you mean.' }], warnings: [] };
    }
    if (scope === 'occurrence' && spec.occurrenceKey) {
      commit(skipOccurrence(doc, spec.itemId, civilStartOf(spec.occurrenceKey), { now }), { undo: 'Deleted' });
      return { ok: true };
    }
    const kind = (doc.tasks ?? []).some((t) => t.id === spec.itemId) ? 'task' : 'event';
    commit(removeItem(doc, kind, spec.itemId, { now }), { undo: 'Deleted' });
    return { ok: true };
  }

  function handleSheetRevert(spec) {
    const next = removeOverride(doc, spec.itemId, civilStartOf(spec.occurrenceKey), { now: Date.now() });
    commit(next, { undo: 'Reverted' });
    return { ok: true };
  }

  function saveCategory(draft, spec) {
    // Backstop at the mutation layer: a read-only calendar never creates, renames or recolours
    // (§6.2). The sheet's own gating is the first line; this is the second.
    if (readOnly) { stampStatus('This calendar is read-only.'); return { ok: false, errors: [], warnings: [] }; }
    const errors = validateCategory(doc, { name: draft.name, id: draft.id });
    if (errors.length) return { ok: false, errors: errors.map((message) => ({ field: 'name', message })) };
    const now = Date.now();
    const prevIds = draft.id ? null : new Set((doc.categories ?? []).map((c) => c.id));
    const next = draft.id
      ? updateCategory(doc, draft.id, { name: String(draft.name).trim(), color: draft.color }, { now })
      : addCategory(doc, { name: String(draft.name).trim(), color: draft.color }, { now });
    commit(next, { undo: 'Saved' });
    if (!draft.id) {
      // Hand the created category back so the sheet's manage list can grow a row keyed on its
      // real id (Rename/Delete/categoryUsage all key on it). Additive: ok stays the contract.
      const created = (next.categories ?? []).find((c) => !prevIds.has(c.id));
      return { ok: true, category: created ? { ...created } : null };
    }
    return { ok: true };
  }

  function toggleDone(itemId, key) {
    // Covers every toggle path — the Agenda and Week/Day checkboxes and the keyboard's Space (§8.1).
    if (readOnly) return readOnlyBlocked();
    const occ = lastModel?.occurrences.find((o) => o.key === key);
    // Plan §6.3: a recurring task's completion is recorded under the occurrence KEY's civil date —
    // never the displayed date, which differs for a converted (foreign-zone) or moved occurrence.
    const dueDate = civilStartOf(key).slice(0, 10);
    try {
      commit(toggleTaskDone(doc, itemId, dueDate, { now: Date.now() }));
      // A-34 (§10.5): the announcement is title-qualified — “Problem set 4 completed” / “Problem
      // set 4 not done” — not a generic “Marked done”. The PRE-toggle state gives the direction;
      // the title comes from the occurrence, or the stored task when the model is not at hand.
      const title = String(occ?.title ?? (doc.tasks ?? []).find((t) => t.id === itemId)?.title ?? '').trim() || 'Task';
      stampStatus(occ?.done ? `${title} not done` : `${title} completed`);
    } catch (e) {
      reportError(e);
      stampStatus(e?.message ?? 'Could not update that task.');
    }
  }

  /**
   * Post-save/post-toggle focus targets. A multi-day event paints one chip per covered day under
   * the SAME occurrence key and item id (§5.3), so a key/id-only lookup lands on an arbitrary day
   * of the span: with the sheet's `originDate` the search is scoped to that day's cell first, and
   * only falls back to the whole view when the day is gone (the item moved away, or was deleted).
   */
  function focusOccurrence(key, date) {
    const cell = date ? findByDataset(shell.view, 'ntcalDate', date) : null;
    const node = (cell && findByDataset(cell, 'occKey', key))
      // Still visible somewhere else (the span moved within the range): the FIRST instance in
      // document order, not an arbitrary day of the span.
      ?? findByDataset(shell.view, 'occKey', key);
    if (node && typeof node.focus === 'function') { node.focus(); return; }
    // Nothing visible: the occurrence moved out of the range — the key's civil day cell is the
    // appropriate day to leave focus on (the same fallback refocusKey uses after a delete).
    const at = key.lastIndexOf('@');
    const day = (at >= 0 ? key.slice(at + 1, at + 11) : null) ?? date;
    const dayCell = day ? findByDataset(shell.view, 'ntcalDate', day) : null;
    if (dayCell && typeof dayCell.focus === 'function') dayCell.focus();
  }

  function focusItem(id, date) {
    const cell = date ? findByDataset(shell.view, 'ntcalDate', date) : null;
    const node = (cell && (findByDataset(cell, 'itemId', id)
      ?? findByDatasetPrefix(cell, 'occKey', `${id}@`)))
      // Still visible somewhere else: the FIRST instance in document order.
      ?? findByDataset(shell.view, 'itemId', id)
      ?? findByDatasetPrefix(shell.view, 'occKey', `${id}@`);
    if (node && typeof node.focus === 'function') { node.focus(); return; }
    // Nothing visible: the item moved out of the range — the day the sheet was opened from is the
    // appropriate day to leave focus on.
    const dayCell = date ? findByDataset(shell.view, 'ntcalDate', date) : null;
    if (dayCell && typeof dayCell.focus === 'function') dayCell.focus();
  }

  function titleFor(range) {
    if (view === 'month') return monthTitle(anchorDate, locale);
    if (view === 'day') return dateLong(anchorDate, locale);
    const last = addDays(range.endExclusive, -1);
    const startYear = range.start.slice(0, 4);
    const endYear = last.slice(0, 4);
    const tail = startYear === endYear ? `, ${startYear}` : `, ${startYear} – ${endYear}`;
    return `${dateShort(range.start, locale)} – ${dateShort(last, locale)}${tail}`;
  }

  /**
   * The two-step delete (§6.2). The first Delete arms a confirmation in the status region; the
   * second within 4 s removes the item. Nothing is written on the first press, so a stray key
   * cannot destroy a term's schedule.
   */
  function requestDelete(itemId, key) {
    if (readOnly) return readOnlyBlocked();
    const now = Date.now();
    if (pendingDelete && pendingDelete.key === key && now - pendingDelete.at < 4000) {
      clearTimeout(pendingDelete.timer);
      pendingDelete = null;
      deleteOccurrence(itemId, key);
      return;
    }
    if (pendingDelete) clearTimeout(pendingDelete.timer);
    const title = titleOfKey(key) ?? 'this item';
    const timer = setTimeout(() => { pendingDelete = null; }, 4000);
    if (typeof timer?.unref === 'function') timer.unref();
    pendingDelete = { key, at: now, timer };
    stampStatus(`Press Delete again to remove “${title}”.`);
  }

  function titleOfKey(key) {
    const occ = lastModel?.occurrences.find((o) => o.key === key);
    return occ?.title ?? null;
  }

  /** Remove the item, or just this occurrence when the key belongs to a series (§7.4). */
  function deleteOccurrence(itemId, key) {
    const occ = lastModel?.occurrences.find((o) => o.key === key);
    const date = occ?.start?.date ?? civilStartOf(key).slice(0, 10);
    try {
      if (occ?.recurring) {
        commit(skipOccurrence(doc, itemId, civilStartOf(key), { now: Date.now() }), { undo: 'Deleted' });
      } else {
        const kind = occ?.kind === 'task' ? 'task' : 'event';
        commit(removeItem(doc, kind, itemId, { now: Date.now() }), { undo: 'Deleted' });
      }
      stampStatus(occ?.recurring ? 'Occurrence deleted' : 'Deleted');
      // Focus invariant: deleting moves focus to the cell that held the item.
      focusState = { ...focusState, date };
      render();
      keyboard?.focusCell(date);
    } catch (error) {
      reportError(error);
      stampStatus(error?.message ?? 'Could not delete that item.');
    }
  }

  function cancelExpansion() {
    if (expandedDays.size || expandedClusters.size) {
      expandedDays = new Set();
      expandedClusters = new Set();
      render();
      stampStatus('Collapsed');
      return true;
    }
    return false;
  }

  /** Attach the keyboard model to the freshly rendered view (§6.4). */
  function gridHours() {
    const { dayStartHour, dayEndHour } = doc.settings;
    if (!hoursLocked) return { dayStartHour: 0, dayEndHour: 24 };
    return dayStartHour !== 0 || dayEndHour !== 24
      ? { dayStartHour, dayEndHour } : { dayStartHour: 7, dayEndHour: 22 };
  }

  function attachKeyboard(root, range) {
    if (keyboard) { keyboard.detach(); keyboard = null; }
    if (!root) return;
    // Keep the roving focus inside the visible range so it always has a target cell.
    if (focusState.date < range.start || focusState.date >= range.endExclusive) {
      focusState = { ...focusState, date: view === 'month' ? anchorDate : range.start };
    }
    const isTimeGrid = view === 'day' || view === 'week';
    const { dayStartHour, dayEndHour } = isTimeGrid ? gridHours() : { dayStartHour: 0, dayEndHour: 24 };
    const minMinute = dayStartHour * 60;
    const maxMinute = dayEndHour * 60 - doc.settings.slotMinutes;
    if (isTimeGrid) focusState = { ...focusState, minute: Math.max(minMinute, Math.min(maxMinute, focusState.minute)) };
    keyboard = createGridKeyboard({
      root,
      getState: () => focusState,
      setState: (next) => { focusState = next; },
      getContext: () => ({
        view,
        firstDayOfWeek: doc.settings.firstDayOfWeek,
        today: todayInZone(zone),
        slotMinutes: doc.settings.slotMinutes,
        minMinute,
        maxMinute,
      }),
      isBlocked: () => sheet.isOpen(),
      actions: {
        setView: (next) => callbacks.setView(next),
        page: (dir) => step(dir),
        navigateTo: (date, minute) => {
          // §5.5/A-33: in Agenda an arrow key stepping off the first/last day pages the window
          // exactly like Load earlier/later — same slide, same cap check — and lands on that day.
          // Any other jump (`t` → today) re-anchors the window at the target, like Today does.
          if (view === 'agenda' && date !== todayInZone(zone)) {
            const range = currentRange();
            const dir = date === addDays(range.start, -1) ? -1 : date === range.endExclusive ? 1 : 0;
            if (dir !== 0) {
              if (shiftAgendaRange(dir, date)) keyboard?.focusCell(date);
              return;
            }
          }
          focusState = { ...focusState, date, minute: minute ?? focusState.minute };
          anchorDate = date;
          render();
          keyboard?.focusCell(date, minute);
        },
        create: (date, allDay, startTime) => openSheetAt({ kind: 'new', date, allDay, startTime }),
        open: (itemId, key) => openItem(itemId, key),
        toggleDone: (itemId, key) => toggleDone(itemId, key),
        remove: (itemId, key) => requestDelete(itemId, key),
        escape: () => {
          if (sheet.isOpen()) { sheet.closeNow(); return; }
          cancelExpansion();
        },
      },
    });
  }

  function render() {
    if (destroyed) return;
    // Keyboard users keep their place across a re-render (§6.4): remember whether focus was inside
    // the view and on which item, so the new DOM can put it back after the swap. Focus elsewhere
    // (toolbar, sheet) is left alone.
    const activeBefore = typeof document !== 'undefined' ? document.activeElement : null;
    const focusWasInView = Boolean(activeBefore && isInside(activeBefore, shell.view));
    const focusKeyBefore = focusWasInView ? ownerValue(activeBefore, 'occKey') : null;
    const focusDateBefore = focusWasInView ? ownerValue(activeBefore, 'ntcalDate') : null;
    // A Week/Day completion circle is its own focus target, beside the button carrying the key.
    const focusCheckBefore = focusWasInView ? ownerValue(activeBefore, 'occCheck') : null;
    shell.setViewActive(view);
    shell.setNarrow(narrow);
    shell.setDayArrows(narrow && view === 'week');
    shell.setHoursLock(view === 'day' || view === 'week', hoursLocked);
    shell.setHideCompleted(doc.settings.hideCompleted, readOnly);

    const label = zoneLabel(Date.now(), zone);
    const chip = zoneDisplay === 'device' && zone !== deviceZ
      ? `Showing ${zoneLabel(Date.now(), deviceZ)} (planner: ${label})`
      : `${label}`;
    shell.setZoneChip(chip, `${doc.settings.timezone} (${zone})`);
    shell.setZonePickHint(`Calendar time zone: ${doc.settings.timezone}`);

    const range = currentRange();
    shell.setTitle(titleFor(range));
    sidebar.setContext({
      date: anchorDate,
      today: todayInZone(displayZone()),
      weekRange: view === 'week' ? { start: range.start, end: addDays(range.endExclusive, -1) } : null,
      categories: doc.categories,
      hiddenCategoryIds: [...hiddenCategoryIds],
      firstDayOfWeek: doc.settings.firstDayOfWeek,
      locale,
      view,
    });

    // The model is built for exactly the view's range; nothing is widened here. Expansion itself
    // reaches back for an item still running from before the range and picks up an override moved
    // in from any distance (§7.3, A-76), so no fixed lookahead is needed to avoid edge drops.
    const modelRange = { start: range.start, endExclusive: range.endExclusive };
    const model = buildModel(doc, modelRange, {
      zone,
      zoneDisplay,
      deviceZone: deviceZ,
      hiddenCategoryIds,
    });
    lastModel = model;

    // §4.5: a calendar zone that differs from the device's is not a notice. The gear menu's zone chip
    // names the zone the times render in, and its Calendar zone link changes it.
    const notices = [];
    if (!tzSupported) notices.push('Time zones are not supported in this browser; times are shown as your device’s local time.');
    for (const n of model.notices) notices.push(`⚠ ${n.message}`);
    if (doc.settings.hideCompleted) notices.push('Hide completed is on — completed items are hidden from the Agenda.');
    shell.setNotice(notices);

    shell.nowLine.detach();
    let viewRoot = null;

    if (view === 'month') {
      const rows = Math.round((dayOrdinal(range.endExclusive) - dayOrdinal(range.start)) / 7);
      const measured = typeof shell.view.clientHeight === 'number' && shell.view.clientHeight > 0
        ? Math.floor(shell.view.clientHeight / rows) : 0;
      const plan = planMonth(model, range, {
        rows,
        cellHeight: measured > 0 ? Math.max(96, measured) : 160,
        termStart: doc.settings.termStart,
        termEnd: doc.settings.termEnd,
        expandedDays,
      });
      viewRoot = renderMonth(shell.view, { plan, locale, titleId: shell.titleId, callbacks, monthOverflow });
    } else if (view === 'agenda') {
      // §6.4: the agenda's Hide completed removes completed occurrences for the day — never the
      // series, and never from Month/Week/Day, which keep showing the ✓.
      const tasksOnly = agendaFilter === 'tasks';
      let extraOverdue = [];
      if (tasksOnly && doc.tasks.length > 0) {
        const overdueEnd = range.start <= model.todayDate ? range.start : addDays(model.todayDate, 1);
        const overdueStart = addDays(model.todayDate, -365);
        if (overdueStart < overdueEnd) {
          const overdueModel = buildModel(
            { ...doc, events: [] },
            { start: overdueStart, endExclusive: overdueEnd },
            { zone, zoneDisplay, deviceZone: deviceZ, hiddenCategoryIds },
          );
          extraOverdue = overdueModel.occurrences.filter((o) => o.kind === 'task' && o.overdue === true && !o.done);
        }
      }
      const plan = planAgenda(model, range, {
        hideCompleted: doc.settings.hideCompleted,
        tasksOnly,
        extraOverdue,
      });
      // §5.5/A-33: two separate Refine hints. `capped` — THIS window is over the cap and the model
      // shows its first LIMITS.maxOccurrencesInView (a window reached without paging — a fresh
      // mount, Today, setView/focusDate — or one an edit pushed over). `refusedDir` — a page was
      // refused; it holds until the anchor moves or the view changes (both drop agendaState).
      viewRoot = renderAgenda(shell.view, {
        model,
        plan,
        range,
        locale,
        callbacks,
        readOnly,
        filter: agendaFilter,
        capped: model.notices.some((n) => n.code === 'limit_exceeded'),
        refusedDir: agendaState?.anchor === anchorDate ? agendaState.dir : null,
      });
    } else {
      const plan = planTimeGrid(model, range, {
        ...gridHours(),
        slotMinutes: doc.settings.slotMinutes,
        maxStack,
        expandedClusters,
        expandedDays,
      });
      const handle = renderTimeGrid(shell.view, {
        model,
        plan,
        range,
        locale,
        settings: doc.settings,
        titleId: shell.titleId,
        callbacks,
        readOnly,
        locked: hoursLocked,
        selectedDate: anchorDate,
      });
      viewRoot = handle.root;
      const z = displayZone();
      shell.nowLine.attach(() => handle.setNow(instantToCivil(Date.now(), z)));
    }

    attachKeyboard(viewRoot, range);

    if (focusWasInView) {
      const check = focusCheckBefore ? findByDataset(shell.view, 'occCheck', focusCheckBefore) : null;
      if (check) check.focus({ preventScroll: true });
      else if (focusKeyBefore) refocusKey(focusKeyBefore, focusDateBefore);
      else if (focusDateBefore) {
        const cell = findByDataset(shell.view, 'ntcalDate', focusDateBefore);
        if (cell && typeof cell.focus === 'function') cell.focus({ preventScroll: true });
      }
    }

    paintStatus();

    // §8.1 `onNavigate`: a view or range the user moved to (toolbar, day number, keyboard, a Day-mode
    // `+n more`, a resize into or out of narrow) is reported once, after it is painted so the host can
    // read getView(). The first paint is not a change, and host-driven navigation is quiet (§8.2:
    // setView "does NOT fire onNavigate for range-change").
    const nextNavKey = `${view}|${range.start}|${range.endExclusive}`;
    if (nextNavKey !== navKey) {
      const firstPaint = navKey === null;
      navKey = nextNavKey;
      if (!firstPaint && navQuiet === 0) notifyNavigate({ intent: 'range-change' });
    }
  }

  function notifyNavigate(intent) {
    if (typeof options.onNavigate !== 'function') return;
    try { options.onNavigate(intent); } catch { /* host handler must not break render */ }
  }

  /** Run a host API call whose navigation must not echo back through onNavigate (§8.2). */
  function quietly(fn) {
    navQuiet += 1;
    try { return fn(); } finally { navQuiet -= 1; }
  }

  /**
   * §6.6: a ONE-SHOT status event (a confirmation, a refusal, an error). Stamps a fresh epoch so
   * the live region re-announces even when the words match the previous event — two "Copied"s or
   * two "Added 1 item(s) — Undo"s are two events, not one repaint. Ordinary repaints go through
   * paintStatus() with the epoch untouched and stay DOM-free while the state is unchanged.
   */
  function stampStatus(text, action) {
    statusEpoch += 1;
    shell.setStatus(text, action, statusEpoch);
  }

  /** The status line and its host mirror (§6.6); cheap enough to repaint without re-rendering. */
  function paintStatus() {
    // The current epoch is passed through: a repaint of unchanged state is a no-op in the shell,
    // while a paint after an epoch bump (commit, host state, conflict, error) re-renders.
    if (statusState === 'conflict') {
      shell.setStatus('This note changed. Open it again before saving.', conflictActions(), statusEpoch);
    } else if (statusState === 'error') {
      shell.setStatus('Not saved — try again', { label: 'Retry', onClick: retryCommit }, statusEpoch);
    } else if (undo && undo.label) {
      // Review #8 (§6.2): the 8-second Undo window outranks the host's 'saving'/'saved' indicator.
      // A destructive commit's only undo must stay reachable even after the host reports the save
      // finished; 'conflict' and 'error' still win because they block writing until resolved.
      shell.setStatus(`${undo.label} — Undo`, { label: 'Undo', onClick: doUndo }, statusEpoch);
    } else if (statusState === 'saving') {
      shell.setStatus('Saving…', null, statusEpoch);
    } else if (statusState === 'saved') {
      shell.setStatus(`Saved ${time(instantToCivil(Date.now(), displayZone()).time, locale)}`, null, statusEpoch);
    } else {
      shell.setStatus(dirty ? 'Unsaved changes' : doc.settings.hideCompleted ? 'Hiding completed items' : '', null, statusEpoch);
    }
    if (options.onStatus && statusState !== lastReportedStatus) {
      lastReportedStatus = statusState;
      try { options.onStatus({ state: statusState, view }); } catch { /* host handler must not break render */ }
    }
  }

  function guard() {
    if (destroyed) throw new CalendarError('DESTROYED', 'This calendar has been destroyed.');
  }

  /** §8.2 setDocument: same parse rules as `data`; the view and focused day are kept. */
  function replaceDocument(data) {
    // A pending Undo belongs to the PREVIOUS document: pressing it after a setDocument()/Reload
    // would commit the old snapshot wholesale and erase the document just loaded (§8.2).
    clearUndo();
    // Review #10 (spec §8.2: issues come "from the last normalize"). Normalize into a scratch list
    // and swap only on success: a REJECTED load leaves the previous repair set untouched instead
    // of adding the phantom repairs of a document that never loaded, and an accepted load REPLACES
    // the previous repairs instead of accumulating stale ones for items that no longer exist.
    const repairs = [];
    const next = data === null ? emptyDocument({ zone: deviceZ })
      : typeof data === 'string'
        ? normalize(parseDocument(data), repairs, { zone: deviceZ, ...limitOpts })
        : normalize(data, repairs, { zone: deviceZ, ...limitOpts });
    // A queued save belongs to the document being replaced, not the newly loaded one.
    commitGeneration += 1;
    commitQueued = false;
    issues.length = 0;
    issues.push(...repairs);
    doc = next;
    hiddenCategoryIds.clear();
    refreshOrphanNotice();
    zone = resolveZone(doc.settings.timezone, deviceZ).zone;
    // Review #6 (§8.2): a loaded document's STORED zoneDisplay is adopted, no chip click needed.
    zoneDisplay = doc.settings.zoneDisplay;
    locale = pickLocale();
    baseline = serialize(doc);
    hostKnown = knownHostTexts(data, baseline);
    hostSeen = null;
    dirty = false;
    conflict = false;
    statusState = 'idle';
    save = null; // saves of the previous document may still be in flight; they no longer count
    if (!VIEWS.includes(view)) view = doc.settings.defaultView;
    focusState = { ...focusState, date: anchorDate };
    render();
    reportLoadRepairs(repairs.filter((i) => i.level === 'repaired'));
  }

  const instance = {
    setDocument(data) {
      guard();
      quietly(() => replaceDocument(data));
    },
    getData() {
      guard();
      const text = serialize(doc);
      // The host may store what it takes here — that is how it resolves a conflict in our favour.
      rememberHostText(text);
      if (save?.conflicted) save.taken = text;
      return text;
    },
    getView() {
      guard();
      const range = currentRange();
      return { view, date: anchorDate, range: { start: range.start, endExclusive: range.endExclusive }, dayCount: range.dayCount };
    },
    setView(nextView, date) {
      guard();
      if (!VIEWS.includes(nextView)) throw new CalendarError('INVALID_DATE', `Unknown view “${nextView}”.`, { view: nextView });
      // Review #9: validate BEFORE mutating. render() throws INVALID_DATE for a non-civil date,
      // and assigning anchorDate/view first left the instance permanently unusable — every
      // getView()/getOccurrences()/toolbar step then threw for the poisoned anchor.
      if (date) dayOrdinal(date);
      quietly(() => {
        view = nextView;
        if (date) anchorDate = date;
        agendaState = null; // §5.5/A-33: a host-driven view change starts from the plain horizon
        focusState = { ...focusState, date: anchorDate };
        render();
      });
    },
    focusDate(date) {
      guard();
      if (date) dayOrdinal(date); // review #9: validate before mutating, same as setView
      quietly(() => { anchorDate = date; agendaState = null; focusState = { ...focusState, date }; render(); });
    },
    /** Test/SSR seam for narrow mode when there is no live ResizeObserver. */
    measureNarrow() { guard(); return narrowController.measure(); },
    getOccurrences(range) {
      guard();
      const r = range || currentRange();
      const model = buildModel(doc, r, { zone, zoneDisplay, deviceZone: deviceZ });
      return model.occurrences;
    },
    getSettings() { guard(); return { ...doc.settings }; },
    setSetting(key, value) {
      guard();
      // §8.2 readOnly / §6.2: the public API cannot write when the component is read-only —
      // no normalize, no mutation of the document, no commit (so no onCommit).
      if (readOnly) return;
      // commit() normalizes (and re-resolves the zone when `timezone` changed); a repaired value
      // here is the host's input, so its repair is reported through getIssues().
      // Host-driven, so a range this moves (e.g. `firstDayOfWeek`) is not echoed through onNavigate.
      quietly(() => commit({ ...doc, settings: { ...doc.settings, [key]: value } }, { issues }));
    },
    // §8.3: `getIssues()` returns a SNAPSHOT — a fresh array with the same contents as the
    // component's internal issue list — so a host can read the warnings without being able to
    // mutate component state through the public API. onCommit receives the same snapshot shape.
    getIssues() { return [...issues]; },
    /**
     * Host-reported status (§6.6): 'saving' and 'saved' are set here, and 'conflict' when a save
     * returns 409. Any other state clears a standing conflict, except a 'saved' that `getData`
     * contradicts or that may be about an older save.
     *
     * The report also moves isDirty(): 'error' and 'conflict' mean the newest text is not stored, and
     * 'saved' that it is — unless its onCommit promise is still running, which then decides. Reports
     * name no save, so with several running they are read the safe way round: see traceError() and
     * reportedSaved(). To resolve a conflict in favour of the local document, store what getData()
     * returns and report 'saved'; edits made meanwhile are then committed as usual. 'idle' releases
     * edits a conflict held back only when `getData` shows the note is ours again; without
     * `getData` the conflict stands until setDocument() or such a 'saved'.
     */
    onStatus(state) {
      guard();
      const next = typeof state === 'string' ? state : state?.state;
      if (!next) return;
      const olderRunning = inFlight > (save?.running ? 1 : 0);
      const shown = next === 'saved' ? reportedSaved(olderRunning) : next;
      if (shown === null) return;
      const checkHost = save?.conflicted && !['conflict', 'error', 'saving', 'saved'].includes(next);
      const hostText = checkHost ? readHostText() : null;
      // 'idle' and the like are no evidence the note is ours again. Without getData to check,
      // or when getData still shows a foreign document on a non-idle status, edits a conflict
      // refused keep their conflict, with Copy my data on offer; only setDocument() or a 'saved'
      // for a text the host took (reportedSaved) settles it.
      if (checkHost && (hostText === null || (next !== 'idle' && !sameText(hostText, baseline)))) {
        if (!conflict) setConflict();
        return;
      }
      if (next === 'error' && olderRunning) traceError();
      conflict = next === 'conflict';
      statusState = shown;
      if (save) { // else nothing was committed since the load, so nothing of ours can be unsaved
        if (next === 'error' || next === 'conflict') {
          save.failed = true;
          if (next === 'conflict') save.conflicted = true;
          dirty = true;
        } else if (next === 'saving') {
          if (save.running && !olderRunning) save.failed = false; // the host is trying again itself
        } else if (checkHost) { // getData is readable here (matches baseline, or next === 'idle')
          if (sameText(hostText, baseline)) markStored();
          else scheduleCommit(); // next === 'idle': flushCommit sends only if the note is ours again
        }
      }
      statusEpoch += 1; // a host-reported state is a new event, even when the words repeat
      paintStatus();
    },
    /** Alias for onStatus('conflict'); §2.3's host obligation. */
    notifyConflict() { this.onStatus('conflict'); },
    isDirty() { return dirty; },
    limits: LIMITS,
    isNarrow() { guard(); return narrow; },
    openSheet(target) { openSheetAt(target); },
    /**
     * Opens the ICS import/export dialog (the toolbar "ICS" button). Read-only calendars open it
     * too — export and preview stay available; no commit control is offered.
     */
    openIcsDialog() { guard(); icsDialog.open(); },
    /**
     * Host/test seam mirroring the dialog without a file picker: parse `text`, plan the ADDITIVE
     * import, and — only with `commit: true`, a non-empty plan and not read-only — apply it
     * through the ordinary commit path (onCommit fires, Undo is offered). Returns the importInto
     * plan plus a `committed` flag (true only when the document actually changed) and, when a
     * commit was requested but refused, a `refusal` reason ('read-only'); or null when the text
     * cannot be parsed. The planner document is never replaced wholesale; duplicates are skipped,
     * never silently doubled. Parser issues are reported on the plan, not folded into the
     * component's canonical getIssues()/onCommit issue list.
     */
    importIcs(text, opts = {}) {
      guard();
      let parsed;
      try {
        parsed = parseICS(text, { defaultZone: doc.settings.timezone });
      } catch {
        return null;
      }
      const plan = importInto(doc, parsed, limitOpts);
      const total = plan.added.events.length + plan.added.tasks.length + plan.added.categories.length
        + (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
      const result = { ...plan, committed: false };
      if (opts.commit && total) {
        if (readOnly) {
          result.refusal = 'read-only';
          return result;
        }
        // Same status line as the dialog's confirm path: the result message doubles as the undo
        // label, so the Undo button survives the confirmation.
        commit(plan.doc, { undo: icsAddedLabel(plan) });
        result.committed = true;
      }
      return result;
    },
    /** Serializes the current document; returns { text, warnings } without touching the UI. */
    exportIcs() { guard(); return serializeICS(doc, {}); },
    closeSheet(force = false) {
      guard();
      if (!sheet.isOpen()) return;
      if (sheet.isDirty() && !force) {
        throw new CalendarError('SHEET_DIRTY', 'The sheet has unsaved changes. Pass force=true to discard them.');
      }
      sheet.closeNow();
    },
    destroy() {
      guard();
      destroyed = true;
      if (sheet.isOpen()) sheet.closeNow();
      icsDialog.destroy(); // unhooks key handler and clears any pending blob revoke timer
      if (keyboard) { keyboard.detach(); keyboard = null; }
      if (pendingDelete) { clearTimeout(pendingDelete.timer); pendingDelete = null; }
      if (errorTrace) { clearTimeout(errorTrace.timer); errorTrace = null; }
      clearUndo();
      detachSwipe();
      narrowController.disconnect();
      shell.destroy();
    },
  };

  /** The visible range for the current view and anchor date. */
  function currentRange() {
    return viewRange(view, anchorDate, doc.settings, { narrow });
  }

  if (!tzSupported && options.onStatus) {
    try { options.onStatus({ state: 'notice', code: 'tz_unsupported' }); } catch { /* ignore */ }
  }

  try {
    render();
  } catch (err) {
    // Review #9: a mount whose first render fails (e.g. an invalid `date` option) must not leak —
    // tear down the shell's DOM and the narrow controller's observer before throwing, so the host
    // is not left with orphan nodes and a live ResizeObserver.
    detachSwipe();
    narrowController.disconnect();
    shell.destroy();
    throw err;
  }
  // M3: repairs the seed document needed are surfaced and persisted just like a setDocument load.
  reportLoadRepairs(issues.filter((i) => i.level === 'repaired'));
  return instance;
}

/** Depth-first search over `root`'s subtree, returning the first node `visit` accepts. */
function walk(root, visit) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (visit(node)) return node;
    // Pushed in REVERSE so the first child pops first: pre-order, i.e. document order. Pushing in
    // source order made this a last-first walk, so "first element with data-X" silently returned
    // the LAST match — a multi-day event's fallback focus landed on its final day (§6.4).
    const children = node?.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return null;
}

/** First element whose `data-<name>` equals `value`. */
function findByDataset(root, name, value) {
  return walk(root, (node) => node?.dataset?.[name] === value);
}

/** Nearest ancestor-or-self carrying a dataset field. */
function ownerValue(node, name) {
  let n = node;
  while (n) {
    if (n.dataset && n.dataset[name] !== undefined) return n.dataset[name];
    n = n.parentNode;
  }
  return null;
}

function isInside(node, ancestor) {
  let n = node;
  while (n) {
    if (n === ancestor) return true;
    n = n.parentNode;
  }
  return false;
}

/** `tag` when Intl can format with it, else null — the same acceptance test normalize() applies. */
function usableLocale(tag) {
  if (typeof tag !== 'string' || tag.length === 0) return null;
  try {
    new Intl.DateTimeFormat(tag);
    return tag;
  } catch {
    return null;
  }
}

/**
 * The texts a host holds right after it seeds us with `data` (A-53): the seed as it gave it — a
 * string verbatim, an object as JSON, no document as a blank note or JSON null — and our canonical
 * serialization of it.
 */
function knownHostTexts(data, canonical) {
  const texts = [canonical];
  if (data === null || data === undefined) {
    texts.push('', 'null');
  } else if (typeof data === 'string') {
    texts.push(data);
  } else if (typeof data === 'object') {
    try { texts.push(JSON.stringify(data)); } catch { /* not JSON-shaped: the canonical text stands alone */ }
  }
  return texts;
}

/**
 * Are two stored texts the same note? Hosts keep RAW text (§2.3 seeds with `JSON.parse(textarea.value)`
 * and the textarea is what `getData()` reads), and that text need not be byte-identical to our
 * canonical form — compact JSON, a pre-repair document. So the same JSON value in any formatting is
 * the same note; only a different value means it changed.
 */
function sameText(a, b) {
  if (a.trim() === b.trim()) return true;
  try { return sameJson(JSON.parse(a), JSON.parse(b)); } catch { return false; }
}

/** Deep equality of two parsed JSON values; object key order is not significant, array order is. */
function sameJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
}

/** First element whose `data-<name>` starts with `prefix`. */
function findByDatasetPrefix(root, name, prefix) {
  return walk(root, (node) => {
    const value = node?.dataset?.[name];
    return typeof value === 'string' && value.startsWith(prefix);
  });
}

export { CalendarError, SUPPORTED_VERSIONS, PALETTE, LIMITS, serialize, normalize, parseDocument, FORMAT, FORMAT_VERSION };
export default createCalendar;
