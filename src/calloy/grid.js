/**
 * grid.js — the keyboard and focus model for the calendar grid (spec §6.4, §6.5).
 *
 * Deliberate addition to the §1.2 file layout: the spec lists `grid.js` but gives no module
 * boundary, so this file owns *navigation* only. It never mutates the document, never renders and
 * never touches a sheet; it turns a key event plus a focus state into either a new focus state or
 * an action name that `index.js` executes. That keeps the roving-tabindex rules testable without a
 * DOM and keeps the document rules in one place.
 *
 * Two rules from §6.4 are load-bearing and easy to get wrong:
 *
 *   1. **Roving tabindex.** Exactly one cell is tabbable at a time. Arrows move *inside* the grid;
 *      Tab enters and leaves it. So the cells are `tabindex="-1"` and only the focused one is `0`.
 *   2. **No single-key shortcuts.** Typing letters does nothing, so a screen-reader user or a
 *      dictation tool cannot fire an action by accident. The only letters claimed are `t` (today)
 *      and `1`–`4` (view switching), and even those are ignored while a sheet is open.
 */
import { dayOrdinal, civilDateFromOrdinal, dow, minutesToClock } from './dates.js';

/**
 * `1`–`4` switch views; anything else is ignored (spec §6.4). The order matches `VIEWS` in
 * index.js and the toolbar's button order in render.js — three places, because §6.4 pins the digit
 * mapping and §5.5 pins the button order as separate requirements. Change one, check all three.
 */
const VIEW_KEYS = { 1: 'month', 2: 'week', 3: 'day', 4: 'agenda' };

/** Keys the grid claims. Everything else is ignored, including all other letters. */
const NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Home', 'End', 'PageUp', 'PageDown', 't', 'T',
  '1', '2', '3', '4',
  'Enter', ' ', 'Spacebar', 'Delete', 'Backspace', 'Escape',
]);

/** First and last day of the week row containing `date`, for `firstDayOfWeek` (0=Sun). */
export function weekRowBounds(date, firstDayOfWeek = 1) {
  const offset = ((dow(date) - firstDayOfWeek) % 7 + 7) % 7;
  const first = civilDateFromOrdinal(dayOrdinal(date) - offset);
  return { first, last: civilDateFromOrdinal(dayOrdinal(first) + 6) };
}

/** `2027-01-31` + 1 month -> `2027-02-28`: clamp to the last day rather than overflowing. */
export function addMonthsClamped(date, delta) {
  const y = +date.slice(0, 4);
  const m = +date.slice(5, 7) - 1 + delta;
  const day = +date.slice(8, 10);
  const year = y + Math.floor(m / 12);
  const month = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const dd = Math.min(day, last);
  const pad = (n) => String(n).padStart(2, '0');
  return `${year}-${pad(month + 1)}-${pad(dd)}`;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const shift = (date, days) => civilDateFromOrdinal(dayOrdinal(date) + days);

/**
 * Turn a key event into a focus change or an action.
 *
 * @param {{date:string, minute:number}} state  current focus (minute only used by week/day)
 * @param {{key:string, altKey?:boolean}} event  the key event
 * @param {{view:string, firstDayOfWeek?:number, today:string, slotMinutes?:number,
 *          minMinute?:number, maxMinute?:number}} ctx
 * @returns {null | {type:'focus', date:string, minute:number} | {type:'action', action:string, view?:string}}
 */
export function navigate(state, event, ctx) {
  const key = event.key;
  const alt = Boolean(event.altKey);
  const view = ctx.view;
  const date = state.date;
  const minute = state.minute ?? 0;
  const slot = ctx.slotMinutes ?? 60;
  const lo = ctx.minMinute ?? 0;
  const hi = ctx.maxMinute ?? 1440;

  const focus = (nextDate, nextMinute = minute) => ({ type: 'focus', date: nextDate, minute: nextMinute });
  const action = (name, extra = {}) => ({ type: 'action', action: name, ...extra });

  if (VIEW_KEYS[key]) return action('view', { view: VIEW_KEYS[key] });
  if (key === 't' || key === 'T') return focus(ctx.today);

  switch (key) {
    // Left/Right step one day in every view; only month/week promote it to a page with Alt.
    case 'ArrowLeft':
      if (alt && (view === 'month' || view === 'week')) return action('page', { dir: -1 });
      return focus(shift(date, -1));
    case 'ArrowRight':
      if (alt && (view === 'month' || view === 'week')) return action('page', { dir: 1 });
      return focus(shift(date, 1));
    case 'ArrowUp':
      if (view === 'month') return focus(shift(date, -7));
      if (view === 'week' || view === 'day') return focus(date, clamp(minute - slot, lo, hi));
      if (view === 'agenda') return focus(shift(date, -1));
      return null;
    case 'ArrowDown':
      if (view === 'month') return focus(shift(date, 7));
      if (view === 'week' || view === 'day') return focus(date, clamp(minute + slot, lo, hi));
      if (view === 'agenda') return focus(shift(date, 1));
      return null;
    // Week/day share the month's week-row bounds: the week-anchor rule (A-37) lives in one place.
    case 'Home': {
      if (view === 'agenda') return focus(date);
      return focus(weekRowBounds(date, ctx.firstDayOfWeek).first);
    }
    case 'End': {
      if (view === 'agenda') return focus(date);
      return focus(weekRowBounds(date, ctx.firstDayOfWeek).last);
    }
    case 'PageUp':
      if (view === 'month') return focus(addMonthsClamped(date, -1));
      if (view === 'week' || view === 'day') return focus(shift(date, -7));
      return action('page', { dir: -1 });
    case 'PageDown':
      if (view === 'month') return focus(addMonthsClamped(date, 1));
      if (view === 'week' || view === 'day') return focus(shift(date, 7));
      return action('page', { dir: 1 });
    default:
      return null;
  }
}

/**
 * Attach the keydown listener to a rendered view root and keep the roving tabindex in sync.
 *
 * The binder owns no document state. `getState`/`setState` carry the focus, `actions` execute the
 * document operations, and `isBlocked` reports "a sheet is open" so the grid goes quiet (§6.4).
 *
 * @returns {{detach:()=>void, sync:()=>void, focusCell:(date:string, minute?:number)=>boolean}}
 */
export function createGridKeyboard(options) {
  const {
    root,
    getState,
    setState,
    getContext,
    actions = {},
    isBlocked = () => false,
  } = options;

  /** Document-order walk (depth first, children left to right). */
  const walk = (node, visit) => {
    visit(node);
    for (const child of node?.children ?? []) walk(child, visit);
  };

  /**
   * The focus target for a date. A time grid has two elements per date — the all-day strip cell and
   * the scrolling day column — and the column is the one that owns the roving tabindex, so the
   * *last* match in document order wins.
   */
  const cellFor = (date) => {
    let found = null;
    walk(root, (node) => {
      if (node?.dataset && node.dataset.ntcalDate === date) found = node;
    });
    return found;
  };

  /** Exactly one tabbable cell: the focused date. Cells outside the view are left alone. */
  function sync() {
    const { date } = getState();
    const target = cellFor(date);
    walk(root, (node) => {
      if (node?.dataset && typeof node.dataset.ntcalDate === 'string') {
        node.setAttribute('tabindex', node === target ? '0' : '-1');
      }
    });
  }

  function focusCell(date, minute) {
    const cell = cellFor(date);
    if (!cell) return false;
    setState({ date, minute: minute ?? getState().minute ?? 0 });
    sync();
    if (typeof cell.focus === 'function') cell.focus();
    return true;
  }

  /** Nearest ancestor carrying a dataset field; stops at the grid root. */
  const ownerOf = (node, name) => {
    let n = node;
    while (n && n !== root) {
      if (n.dataset && n.dataset[name] !== undefined) return n;
      n = n.parentNode;
    }
    return null;
  };

  /** Tags that own their own native activation; Enter/Space on them is never the grid's to take. */
  const FORM_CONTROL_TAGS = new Set(['BUTTON', 'INPUT', 'A', 'TEXTAREA', 'SELECT']);
  const isFormControl = (node) => node?.nodeType === 1 && FORM_CONTROL_TAGS.has(node.tagName);

  function onKeyDown(event) {
    if (isBlocked()) return;
    if (!event || !NAV_KEYS.has(event.key)) return;
    // Never hijack a browser/OS shortcut (Ctrl/Cmd+1..4, Ctrl/Cmd+T, …). The grid claims Alt for
    // paging on purpose (§6.4), so altKey alone is not a reason to bail out.
    if (event.ctrlKey || event.metaKey) return;

    const target = event.target;
    const item = ownerOf(target, 'occKey');
    const targetKey = item?.dataset?.occKey;
    // A secondary control nested inside an item row (the Agenda `⋯` button, a checkbox, a link)
    // keeps its own native Enter/Space activation; the grid must not preventDefault nor fire an
    // action for it. The occurrence owner element itself is still the grid's to handle.
    if (item && target !== item && isFormControl(target)) return;

    // Month chips carry only the occurrence key; the item id is the part before the last '@'.
    const targetItemId = item?.dataset?.itemId
      ?? (targetKey ? targetKey.slice(0, targetKey.lastIndexOf('@')) : undefined);
    // The date under the event, if any: it is both the creation target and, for arrow keys, the
    // origin the move is relative to (in a real browser the keydown target; else tracked focus).
    const underTarget = ownerOf(target, 'ntcalDate')?.dataset?.ntcalDate;
    const state = getState();
    const ctx = getContext();
    const origin = underTarget ?? state.date;

    // Enter / Space / Delete act on the focused *item* when one has focus, else on the cell.
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      if (targetKey) {
        event.preventDefault?.();
        if (event.key === 'Enter') actions.open?.(targetItemId, targetKey);
        // Space toggles completion only for a task; on an event it is a deliberate no-op. The
        // default is still prevented so the page does not scroll (§6.4, A-80).
        else if (item?.dataset?.kind === 'task') actions.toggleDone?.(targetItemId, targetKey);
        return;
      }
      // A plain button (day number, +n more) keeps its native Enter/Space activation.
      if (target?.tagName === 'BUTTON' || target?.tagName === 'INPUT') return;
      if (event.key === 'Enter') {
        event.preventDefault?.();
        actions.create?.(origin, ctx.view === 'month', ctx.view === 'month' ? undefined : minutesToClock(state.minute ?? 0));
      }
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (targetKey) {
        event.preventDefault?.();
        actions.remove?.(targetItemId, targetKey);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault?.();
      actions.escape?.();
      return;
    }

    const next = navigate({ date: origin, minute: state.minute }, event, ctx);
    if (!next) return;
    event.preventDefault?.();
    if (next.type === 'action') {
      if (next.action === 'view') actions.setView?.(next.view);
      else if (next.action === 'page') actions.page?.(next.dir);
      return;
    }

    // A focus move. If the target date is in the current DOM, move focus without a re-render;
    // otherwise the date is outside the range and the view must navigate there.
    if (!focusCell(next.date, next.minute)) {
      actions.navigateTo?.(next.date, next.minute);
    }
  }

  root.addEventListener('keydown', onKeyDown);
  sync();

  return {
    detach() { root.removeEventListener('keydown', onKeyDown); },
    sync,
    focusCell,
  };
}
