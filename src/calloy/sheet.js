/**
 * sheet.js — the create / edit / category sheet (spec §6.2, §6.3, §7.6).
 *
 * One sheet at a time. It owns the *form* and the focus trap; it owns no editing rules. `Save` reads
 * the fields into a draft and hands it to `handlers.onSave`, which runs `mutate.js` and returns
 * `{ ok, errors, warnings }`. Nothing is written until that returns ok, so a rejected save leaves
 * the document untouched and the sheet open with the message next to the field.
 *
 * Plain DOM only: no framework, no `innerHTML`. The date fields are native `type=date` inputs;
 * the time fields are text inputs with a custom slot-grid listbox (§6.3) — both keep `.value` as
 * the stored civil string, which neither converts through the device zone nor hands back a Date
 * (§6.2).
 */
import { el, clear } from './dom.js';
import { createRepeatSection } from './sheet-repeat.js';
import { PALETTE } from './palette.js';
import { addDays, civilToInstant, civilSpanToInstants, dayOrdinal, instantToCivil, isValidCivilDate, isValidCivilDateTime, isValidTime, isValidZone, shiftCivil, timeToMinutes, utcToCivil, zoneLabel } from './dates.js';
import { dateWithWeekday, duration, minutesBetween, time as formatTime, timeRange } from './format.js';

let sheetCounter = 0;

const KINDS = [
  { value: 'event', label: 'Event' },
  { value: 'task', label: 'Task' },
];
// The draft keys only one kind carries; a kind switch drops the other kind's set (§6.1).
const EVENT_ONLY = ['allDay', 'start', 'end'];
const TASK_ONLY = ['dueDate', 'dueTime', 'done'];

/**
 * §10.7 A-49: the two command options at the end of the category select. They are commands, not
 * values — picking one opens a sub-form inside this same sheet (§11.4#21) and the select is put
 * back to the item's real selection — so they never reach a draft as a category id.
 */
const NEW_CATEGORY = 'ntcal-new-category';
const MANAGE_CATEGORIES = 'ntcal-manage-categories';

/**
 * §6.3 / A-79: validation `field` ids name *draft* keys, and the form splits some of them — a
 * timed `start` is two inputs. Each id maps to its real inputs here, date first, so a suggestion
 * fills them and a failed save focuses one. Ids not listed name a field key directly (`title`).
 */
const FIELD_INPUTS = {
  start: ['startDate', 'startTime'],
  end: ['endDate', 'endTime'],
  // Plan §6.1: a timed draft whose zone this runtime cannot resolve gets its error on field
  // `zone` — the link that opens the picker is the focus target for it.
  zone: ['zoneLink'],
  newCategory: ['newName'],
};

const COLOR_OPTIONS = [
  // The empty value — "Default": an item falls back to its category's color, a category gets
  // none. The swatch grid renders it as a hollow, dashed ring (shape, never color alone).
  { value: '', label: 'Default' },
  ...PALETTE.map((p) => ({ value: p.key, label: p.key[0].toUpperCase() + p.key.slice(1) })),
];

// ---- Time-zone chooser (plan §6.6) ----------------------------------------------------------
//
// One chooser serves every entry point: the item sheet's in-page picker and the calendar-zone
// sheet. It is the same APG combobox pattern the time picker uses —
// focus stays in the search field, `aria-activedescendant` tracks the active row, arrows and
// Home/End move it, Enter picks — with two rules of its own: consumed keys carry
// `__ntcalZoneKey` so the sheet's dialog-level handlers ignore them, and the "Current" row
// always shows the working zone, even when the runtime's list does not contain it.

/** The IANA zone ids this runtime knows — `[]` when `Intl.supportedValuesOf` is missing. */
export function supportedZoneIds() {
  try {
    return typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    return [];
  }
}

const zoneLabelCache = new Map();

/** The short live abbreviation for a zone ('EST'), or '' when Intl cannot resolve it here. */
function zoneShortLabel(zone) {
  if (!zoneLabelCache.has(zone)) {
    let label = '';
    try {
      label = zoneLabel(Date.now(), zone) || '';
    } catch {
      label = ''; // an unknown or unsupported zone simply has no abbreviation
    }
    zoneLabelCache.set(zone, label);
  }
  return zoneLabelCache.get(zone);
}

/** Case- and separator-insensitive substring match: "new york" finds "America/New_York". */
function zoneMatches(zone, query) {
  const q = String(query ?? '').trim().toLowerCase().replace(/[\/_\s-]+/g, ' ');
  if (!q) return true;
  const hay = `${zone} ${zoneShortLabel(zone)}`.toLowerCase().replace(/[\/_\s-]+/g, ' ');
  return hay.includes(q);
}

/** An element's id from either world: the `.id` property (set by assignment) or the attribute. */
function nodeId(node) {
  return node?.id || (typeof node?.getAttribute === 'function' ? node.getAttribute('id') : '') || '';
}

/**
 * Build the chooser UI. `current` is the working zone, `onPick(zone)` fires on every choice
 * (click, Enter), `onEscape` — when the caller owns a popup — closes it instead of clearing
 * the search. With no `Intl.supportedValuesOf` the list hides and the search field degrades
 * to plan §6.6's fallback: a plain text input, accepted on Enter only when `isValidZone`
 * agrees with it.
 */
export function buildZoneChooser({ current = null, onPick = null, onEscape = null, idPrefix, searchLabel = 'Search time zones' } = {}) {
  const ids = supportedZoneIds();
  const listId = `${idPrefix}-list`;
  const st = { current: current ?? '', active: -1 };

  const currentRow = el('p', { class: 'ntcal-zone-current', role: 'status' });
  const search = el('input', {
    class: 'ntcal-input ntcal-zone-search',
    type: 'text',
    role: 'combobox',
    'aria-label': searchLabel,
    'aria-expanded': 'true',
    'aria-controls': listId,
    'aria-autocomplete': 'list',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: ids.length ? 'Search time zones…' : 'Type an IANA zone, e.g. Europe/Berlin',
  });
  const list = el('ul', { class: 'ntcal-zone-list', id: listId, role: 'listbox', 'aria-label': 'Time zones' });

  const options = () => [...list.children].filter((n) => n.nodeType === 1 && n.classList.contains('ntcal-zone-opt'));

  function renderCurrent() {
    clear(currentRow);
    const label = st.current ? zoneShortLabel(st.current) : '';
    currentRow.append(
      el('span', { text: 'Current: ' }),
      el('strong', { text: st.current || '—' }),
      ...(label ? [el('span', { class: 'ntcal-zone-current-label', text: label })] : []),
    );
  }

  function render() {
    const rendered = ids.filter((z) => zoneMatches(z, search.value ?? ''));
    const matchAt = rendered.indexOf(st.current);
    st.active = matchAt >= 0 ? matchAt : (rendered.length ? 0 : -1);
    clear(list);
    rendered.forEach((z, i) => {
      const label = zoneShortLabel(z);
      const kids = [el('span', { class: 'ntcal-zone-opt-name', text: z.replaceAll('_', ' ') })];
      if (label) kids.push(el('span', { class: 'ntcal-zone-opt-label', text: label }));
      list.append(el('li', {
        class: z === st.current ? 'ntcal-zone-opt is-current' : 'ntcal-zone-opt',
        id: `${listId}-o${i}`,
        role: 'option',
        'aria-selected': z === st.current ? 'true' : 'false',
        dataset: { zone: z },
      }, kids));
    });
    if (!rendered.length) {
      list.append(el('li', { class: 'ntcal-zone-empty', 'aria-hidden': 'true', text: 'No matching time zone' }));
    }
    syncActive();
  }

  function syncActive() {
    const items = options();
    items.forEach((n, i) => n.classList.toggle('is-active', i === st.active));
    const active = items[st.active];
    if (active) {
      search.setAttribute('aria-activedescendant', nodeId(active));
      // The list's own scrollTop only — the time picker's guard, verbatim: `scrollIntoView()`
      // would slide every scrollable ancestor (the sheet body, the page) out from under the
      // chooser. No layout in the fake DOM (offsetTop is not a number): the guard skips.
      if (typeof list.scrollTop === 'number' && typeof active.offsetTop === 'number'
        && typeof active.offsetHeight === 'number' && typeof list.clientHeight === 'number' && list.clientHeight) {
        const top = active.offsetTop;
        const bottom = top + active.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      }
    } else if (typeof search.removeAttribute === 'function') {
      search.removeAttribute('aria-activedescendant');
    }
  }

  function pick(zone) {
    if (!zone) return;
    st.current = zone;
    renderCurrent();
    render();
    if (onPick) onPick(zone);
  }

  function consume(event) {
    event.__ntcalZoneKey = true;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  function onKeydown(event) {
    const items = options();
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      if (!items.length) return;
      consume(event);
      const step = key === 'ArrowDown' ? 1 : -1;
      st.active = key === 'Home' ? 0
        : key === 'End' ? items.length - 1
          : (st.active + step + items.length) % items.length;
      syncActive();
    } else if (key === 'Enter') {
      consume(event);
      if (!ids.length) {
        // The fallback path: the typed value IS the choice, accepted only when it resolves.
        const typed = String(search.value ?? '').trim();
        if (isValidZone(typed)) pick(typed);
        return;
      }
      const zone = items[st.active]?.dataset?.zone ?? items[0]?.dataset?.zone;
      if (zone) pick(zone);
    } else if (key === 'Escape') {
      consume(event);
      if (onEscape) onEscape();
      else if (String(search.value ?? '') !== '') { search.value = ''; render(); }
    }
  }

  search.addEventListener('input', render);
  search.addEventListener('keydown', onKeydown);
  // Choosing happens on click, not press — the time list's rule: a pressed option must not
  // fight the touch scroll that starts on the same row.
  list.addEventListener('click', (event) => {
    for (let n = event.target; n && n !== list; n = n.parentNode) {
      if (n.nodeType === 1 && n.dataset?.zone) { pick(n.dataset.zone); return; }
    }
  });

  if (!ids.length) list.hidden = true;
  renderCurrent();
  render();

  const root = el('div', { class: 'ntcal-zone-chooser' }, [currentRow, search, list]);
  return {
    root,
    search,
    list,
    render,
    pick,
    getValue: () => st.current,
    setValue: (zone) => { st.current = zone ?? ''; renderCurrent(); render(); },
    focus: () => { if (typeof search.focus === 'function') search.focus(); },
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** A text input whose `.value` is the stored civil string, never a `Date`. */
function textInput(value, attrs = {}) {
  const node = el('input', { type: 'text', ...attrs });
  node.value = value ?? '';
  return node;
}

// Date inputs are native `type=date` (§6.3); time inputs are the custom combobox picker below —
// `.value` is still the stored civil string in both cases, never a `Date`. The sheet has no
// <form> element (every button is type="button" and Save runs from onClick), so the browser's own
// constraint validation never gates a submit; if a form is ever introduced it will need
// `novalidate`, or the browser's validation UI would block submit and bypass the error messages,
// aria-invalid marks and focus behaviour below.

/** A native `type=date` input whose `.value` is the stored `YYYY-MM-DD` civil string. */
function dateInput(value, attrs = {}) {
  const node = el('input', { type: 'date', ...attrs });
  node.value = value ?? '';
  return node;
}

/**
 * What a time field's text normalizes to: `''` when the text is not a time, else the exact civil
 * `HH:MM`. "9:30" pads to "09:30", "09:30:45" drops the seconds, "24:00" or garbage reads as no
 * time at all — the contract the native `input[type=time]` kept: a cleared or half-typed field
 * is `""`, so the sheet reports a missing value rather than a malformed one, and a stored value
 * (on-grid or not) is never snapped, rounded or rewritten.
 */
function normalizeTimeText(value) {
  const s = String(value ?? '').trim();
  if (s === '') return '';
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (!m) return '';
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return '';
  return `${pad2(h)}:${pad2(min)}`;
}

/** True when `value` is exactly `HH:MM` and a whole multiple of `slotMinutes` — on the slot grid. */
function wholeSlotTime(value, slotMinutes) {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false;
  const minutes = timeToMinutes(value);
  return Number.isFinite(minutes) && minutes % slotMinutes === 0;
}

/** Every slot time of a day, `slotMinutes` apart, as exact civil `HH:MM` strings. */
function slotTimeOptions(slotMinutes) {
  const out = [];
  for (let m = 0; m < 1440; m += slotMinutes) {
    const value = `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
    out.push({ value, label: value });
  }
  return out;
}

function selectInput(options, value, attrs = {}) {
  const node = el('select', attrs, options.map((o) => el('option', { value: o.value, text: o.label })));
  node.value = value ?? '';
  return node;
}

function checkboxInput(checked, attrs = {}) {
  const node = el('input', { type: 'checkbox', ...attrs });
  node.checked = Boolean(checked);
  return node;
}

function textareaInput(value, attrs = {}) {
  const node = el('textarea', { rows: 4, ...attrs });
  node.value = value ?? '';
  return node;
}

/**
 * A labelled field row. `control` is the input; `id` ties the label to it. Callers inside a sheet
 * go through its `field()`, which scopes the id to that sheet instance (§6.2).
 */
function fieldRow(labelText, control, id) {
  control.id = id;
  return el('div', { class: 'ntcal-field' }, [
    el('label', { class: 'ntcal-field-label', for: id, text: labelText }),
    control,
  ]);
}

/**
 * The canonical form of a draft for the dirty check (§6.2): strings trimmed (mutate.js trims title
 * and description on save, so surrounding whitespace is not a change), an empty string is `null`
 * (an empty time field means "no time"), and keys sorted so their order can never matter.
 */
function normalizeDraft(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (Array.isArray(value)) return value.map(normalizeDraft);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = normalizeDraft(value[key]);
    return out;
  }
  return value ?? null;
}

/**
 * The event times for a task's due date/time (§6.1 kind switch). `prev` is what the event fields
 * held when the user left them: if the due values are still the ones derived from it, it comes
 * back exactly; otherwise the event starts at the due date (and time) and keeps `prev`'s length,
 * or one hour / one day when there is none to keep.
 */
function eventTimesFromDue(dueDate, dueTime, prev) {
  if (prev && prev.dueDate === dueDate && prev.dueTime === dueTime) {
    return { allDay: prev.allDay, start: prev.start, end: prev.end };
  }
  if (dueTime) {
    const start = `${dueDate}T${dueTime}`;
    const kept = prev && !prev.allDay && isValidCivilDateTime(prev.start) && isValidCivilDateTime(prev.end)
      ? minutesBetween(prev.start, prev.end) : 0;
    return { allDay: false, start, end: isValidCivilDateTime(start) ? shiftCivil(start, kept > 0 ? kept : 60) : start };
  }
  const days = prev?.allDay && isValidCivilDate(prev.start) && isValidCivilDate(prev.end)
    ? dayOrdinal(prev.end) - dayOrdinal(prev.start) : 0;
  return { allDay: true, start: dueDate, end: days > 0 && isValidCivilDate(dueDate) ? addDays(dueDate, days) : dueDate };
}

const NATIVE_CONTROLS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']);
// Non-native controls (a `role="button"` swatch, say) cannot take `disabled`; they get
// `aria-disabled` alone.
const CONTROL_ROLES = new Set(['button', 'checkbox', 'radio', 'switch', 'option', 'menuitem', 'slider', 'spinbutton']);

/**
 * Create the sheet controller. `mount` is the component's layer element; the sheet renders into it
 * and keeps it hidden while closed.
 *
 * handlers: `onSave(draft, spec)` → `{ok, errors, warnings}` · `onDelete(spec, scope)` ·
 * `onRevert(spec)` · `onClose()` · `categoryUsage(id)` → how many items still carry that
 * category, for A-50's two-step delete confirm · `fallbackFocus()` — where focus goes on close
 * when neither `spec.returnFocus` nor the element that opened the sheet can take it (the grid's
 * roving cell).
 */
export function createSheet(mount, handlers = {}) {
  sheetCounter += 1;
  const instance = sheetCounter;
  // §6.2 instance-scoped ids: every id this sheet renders ends in its own number, so two calendars
  // on one page never share one. Callers pass a stable base name; the suffix is applied only here.
  const scopedId = (base) => `${base}-${instance}`;
  const field = (labelText, control, base) => fieldRow(labelText, control, scopedId(base));
  const titleId = scopedId('ntcal-sheet-title');

  // §6.2.1: the color field is an accessible grid of circular swatches, not a <select> — but the
  // grid lives in a popover that only a press on the color trigger opens (screenshot feedback: a
  // permanently displayed grid wastes vertical space). The trigger shows the current dot + name;
  // the popover holds the radiogroup of native radios — visually hidden but focusable — so
  // arrow-key navigation and a single Tab stop come from the platform, exactly like the scope
  // chooser and the kind radios. Each option is a dot filled from the palette tokens (grid.css
  // `[data-color] { --c }`), so the palette is never duplicated here; "Default" is a hollow dashed
  // ring. Selection reads as a heavy ring (:checked) and focus as an outline (:focus-visible) —
  // never by color alone. Nothing opens the popover on focus or on arrows: only an explicit press
  // (click / tap / Enter / Space on the trigger) does, and Escape, an outside press, Tab or a
  // tapped swatch closes it again, focus back on the trigger.
  const swatchStates = new Map(); // color group node -> its popover state
  let openSwatchGroup = null; // the one group whose popover is showing, or null

  const swatchRadios = (group) => (group
    ? descendants(group).filter((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'radio')
    : []);
  /** The checked swatch's value ('' for Default) — the readDraft side of a color group. */
  const swatchValue = (group) => {
    const checked = swatchRadios(group).find((n) => n.checked);
    return checked ? checked.value : '';
  };
  /** Paint the trigger with the group's current value: its dot and its name. */
  const syncSwatchTrigger = (st) => {
    const value = swatchValue(st.group);
    const opt = st.options.find((o) => o.value === value) ?? st.options[0];
    if (value) {
      st.dot.setAttribute('data-color', value);
      st.dot.classList.remove('ntcal-swatch-dot--default');
    } else {
      st.dot.removeAttribute('data-color');
      st.dot.classList.add('ntcal-swatch-dot--default');
    }
    st.valueName.textContent = opt?.label ?? '';
  };
  const setSwatchValue = (group, value) => {
    for (const n of swatchRadios(group)) n.checked = n.value === (value ?? '');
    const st = swatchStates.get(group);
    if (st) syncSwatchTrigger(st);
  };
  const buildSwatches = (options, value, base) => {
    const name = scopedId(`${base}-radios`);
    const group = el('div', { class: 'ntcal-sheet-swatches', role: 'radiogroup' });
    for (const o of options) {
      const radio = el('input', { type: 'radio', class: 'ntcal-swatch-radio', name, value: o.value });
      // The fake DOM does not reflect the value attribute onto `.value`; set both so the same
      // read path works in a browser and in the tests.
      radio.value = o.value;
      radio.checked = (value ?? '') === o.value;
      const dot = el('span', { class: 'ntcal-swatch-dot', 'aria-hidden': 'true' });
      if (o.value) dot.setAttribute('data-color', o.value);
      else dot.classList.add('ntcal-swatch-dot--default');
      group.append(el('label', { class: 'ntcal-swatch-opt' }, [
        radio,
        dot,
        el('span', { class: 'ntcal-swatch-name', text: o.label }),
      ]));
    }
    return group;
  };
  /**
   * The color field row: label, then the trigger button, then the (initially hidden) popover
   * wrapping the radiogroup. A <label for> can only name a labelable element, so both the group
   * and the trigger are named through `aria-labelledby` — the trigger also names itself with its
   * visible value ("Color" + "Amber"), which stays in sync as the selection changes.
   */
  const swatchField = (labelText, group, base) => {
    const id = scopedId(base);
    const labelId = `${id}-label`;
    const valueId = `${id}-value`;
    group.id = id;
    group.setAttribute('aria-labelledby', labelId);
    const dot = el('span', { class: 'ntcal-swatch-dot ntcal-color-trigger-dot' });
    const valueName = el('span', { class: 'ntcal-color-trigger-name', id: valueId });
    // `aria-expanded: false` must be a string — el() skips literal `false` values.
    const trigger = el('button', {
      type: 'button',
      class: 'ntcal-color-trigger',
      'aria-haspopup': 'true',
      'aria-expanded': 'false',
      'aria-controls': id,
      'aria-labelledby': `${labelId} ${valueId}`,
    }, [dot, valueName]);
    const wrap = el('div', { class: 'ntcal-sheet-swatch-pop', hidden: true });
    wrap.hidden = true; // the attribute alone is not reflected as a property in the fake DOM
    wrap.append(group);
    const st = {
      group, trigger, wrap, dot, valueName,
      options: COLOR_OPTIONS, outside: null, scrolled: null, pointer: false,
    };
    swatchStates.set(group, st);
    syncSwatchTrigger(st);
    trigger.addEventListener('click', () => {
      if (trigger.disabled) return;
      if (openSwatchGroup === group) closeSwatchPop(st, true);
      else openSwatchPop(st);
    });
    // A real press (click/tap) on a swatch marks the next `change` as a decision: it closes.
    // Keyboard arrows select live without closing, so the choice stays browsable.
    group.addEventListener('click', () => { st.pointer = true; });
    group.addEventListener('change', () => {
      syncSwatchTrigger(st);
      if (st.pointer) closeSwatchPop(st, true);
    });
    group.addEventListener('keydown', (event) => onSwatchKeyDown(event, st));
    return el('div', { class: 'ntcal-field ntcal-sheet-color' }, [
      el('label', { class: 'ntcal-field-label', id: labelId, text: labelText }),
      trigger,
      wrap,
    ]);
  };

  function openSwatchPop(st) {
    if (openSwatchGroup && openSwatchGroup !== st.group) {
      closeSwatchPop(swatchStates.get(openSwatchGroup), false); // one popover at a time
    }
    openSwatchGroup = st.group;
    st.pointer = false;
    st.wrap.hidden = false;
    st.trigger.setAttribute('aria-expanded', 'true');
    positionSwatchPop(st);
    // Land on the current choice so the native arrow-key navigation works straight away. A radio
    // never raises a soft keyboard, so this is safe on touch too.
    const radios = swatchRadios(st.group);
    const checked = radios.find((n) => n.checked) ?? radios[0];
    if (checked && typeof checked.focus === 'function') checked.focus();
    wireSwatchDismiss(st);
  }

  function closeSwatchPop(st, restoreFocus) {
    if (!st) return;
    st.wrap.hidden = true;
    st.trigger.setAttribute('aria-expanded', 'false');
    unwireSwatchDismiss(st);
    if (openSwatchGroup === st.group) openSwatchGroup = null;
    st.pointer = false;
    // Focus may be inside the popover we just hid (Escape, Enter, a tapped swatch) — it goes back
    // to the trigger. An outside press moves focus by itself, so it never steals focus here.
    if (restoreFocus && typeof st.trigger.focus === 'function') st.trigger.focus();
  }

  /** Tear every popover down: a rebuild or a close must not leave a document listener behind. */
  function resetSwatchPoppers() {
    for (const st of [...swatchStates.values()]) closeSwatchPop(st, false);
    swatchStates.clear();
  }

  /**
   * Placement mirrors the time picker (§6.3): fixed under the trigger from computed geometry
   * (the one inline style §9.5 allows), flipped above when it does not fit below, clamped into
   * the viewport. The width follows the trigger but never goes below 240px — the swatch grid
   * wraps inside it — and never exceeds the viewport.
   */
  function positionSwatchPop(st) {
    const wrap = st.wrap;
    if (!wrap || typeof st.trigger.getBoundingClientRect !== 'function') return;
    const r = st.trigger.getBoundingClientRect();
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 768;
    const width = Math.min(Math.max(Math.round(r.width), 240), Math.max(200, vw - 16));
    wrap.style.width = `${width}px`;
    const wr = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
    const h = wr && wr.height ? Math.round(wr.height) : 0;
    let top = Math.round(r.bottom) + 4;
    if (h && top + h > vh - 8) {
      const above = Math.round(r.top) - 4 - h;
      top = above >= 8 ? above : Math.max(8, vh - 8 - h);
    }
    wrap.style.top = `${Math.max(8, top)}px`;
    wrap.style.left = `${Math.min(Math.max(8, Math.round(r.left)), Math.max(8, vw - width - 8))}px`;
  }

  /**
   * An outside press closes the popover; a scroll re-places it (it is fixed-position, so instead
   * of stranding it, every scroll — capture — simply re-runs the placement). Same contract as the
   * time list (§6.3), same fake-DOM guards.
   */
  function wireSwatchDismiss(st) {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    st.outside = (event) => {
      if (event.target === st.trigger || (st.wrap && isInside(event.target, st.wrap))) return;
      closeSwatchPop(st, false);
    };
    document.addEventListener('pointerdown', st.outside, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      st.scrolled = () => positionSwatchPop(st);
      window.addEventListener('scroll', st.scrolled, true);
    }
  }

  function unwireSwatchDismiss(st) {
    if (st.outside && typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', st.outside, true);
    }
    if (st.scrolled && typeof window !== 'undefined'
      && typeof window.removeEventListener === 'function') {
      window.removeEventListener('scroll', st.scrolled, true);
    }
    st.outside = null;
    st.scrolled = null;
  }

  function onSwatchKeyDown(event, st) {
    // Closed, the group owns no keys at all — focus and arrows pass through, and the sheet's own
    // Escape (close, dirty check) stays in charge.
    if (openSwatchGroup !== st.group) return;
    if (event.key === 'Escape') {
      closeSwatchPop(st, true);
      consumeSwatchKey(event);
      return;
    }
    if (event.key === 'Enter') {
      closeSwatchPop(st, true); // the choice is already live; Enter never submits from here
      consumeSwatchKey(event);
      return;
    }
    if (event.key === 'Tab') {
      closeSwatchPop(st, true); // focus lands on the trigger; the next Tab carries on
      consumeSwatchKey(event);
      return;
    }
    // Everything else — arrows, Space, letters — stays native: the radios move and select live.
  }

  /** The `__ntcalSwatchKey` marker: what the fake DOM honours when stopPropagation is missing. */
  function consumeSwatchKey(event) {
    event.__ntcalSwatchKey = true;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  mount.hidden = true;
  mount.classList.add('ntcal-sheet-layer');

  let state = null;
  let dialog = null;
  let titleEl = null;
  let bodyEl = null;
  let errorsEl = null;
  let footerEl = null;
  let headerEl = null; // the title's row — in compact (§6.2) the action row moves inside it: the top bar
  let deleteSlot = null; // §6.2 compact: Delete lives in the scrollable body, in this slot
  let layoutCompact = false; // §6.2: container width below EDITOR_BREAKPOINT — full-screen editor
  let lastStart = null; // §6.2.1: the start civil string the end is currently aligned to
  let scrollLock = null; // §6.2.1: background-scroll lock held while the sheet is open
  let keepButton = null;
  let fields = null;
  let kindRadios = null; // { event, task } in create mode; null otherwise (§6.1)
  let kindStash = {}; // what each kind's own fields held when the user switched away from it
  let openedFrom = null; // the element focused when open() ran — the §6.2 focus-return target
  let baseline = ''; // normalized readDraft() captured right after build (§6.2 dirty tracking)
  let prompt = null; // null | 'discard' | 'delete'
  // §10.7 A-49 / §11.4#21: the category sub-forms. `page` is the sheet's own page — 'item' is the
  // item form, the others are sub-forms layered inside this one sheet instance, never a nested
  // dialog. `pendingNewCategory` survives every page switch: the item's pending edit must never be
  // lost on the way to a sub-form and back.
  let page = 'item'; // 'item' | 'newcat' | 'manage' | 'catedit' | 'zone'
  // Plan §6.1/§6.6: the WORKING item zone — seeded from `spec.draft.zone` at open() (so it
  // survives an in-sheet kind switch, which rebuilds the body but not the draft) and moved by the
  // zone picker. The civil date/time fields never move when it changes (O-4): buildItem
  // recomputes the instants from it on save.
  let draftZone = null;
  let pendingNewCategory = null; // { name, color } staged for creation with the item save (A-49)
  let manageCats = null; // working copy of the category list while managing
  let editingCat = null; // id of the category the manage edit panel holds
  let managingAdd = false; // the manage edit panel is creating a NEW category (no target id)
  let confirmingCat = null; // id whose Delete armed its two-step confirm (A-50)
  let categorySelection = ''; // the item's real category selection, kept while a sub-form is open
  // §6.2.2 quick create: a NEW item's sheet opens minimal — Title, the Event | Task chooser and
  // the schedule — and "More Details" reveals the rest (category, color, zone, repeat, done,
  // description). The flag is per-open (open() resets it) and survives kind switches, because
  // collapsing never rebuilds the body — the detail fields are built once and only hidden.
  // quickWrap/quickToggle name the live nodes of the CURRENT build (null otherwise), so a failed
  // save can reveal the wrapper holding the offending field before focusing it (focusField).
  let quickExpanded = false;
  let quickWrap = null;
  let quickToggle = null;

  // --- building the form ---------------------------------------------------------------------

  // §6.2: the editor's own breakpoint — the CONTAINER's width, not the viewport's, and not the
  // view's `.ntcal--narrow` class (760px, §5.6). Below it the sheet is a full-screen compact
  // editor; at or above it, a centred popover with the action row as the dialog's last element.
  const EDITOR_BREAKPOINT = 600;

  function build() {
    const spec = state;
    const readOnly = Boolean(spec.readOnly);
    // §6.1: a sheet for a *new* item lets the user choose Event or Task; an existing item keeps
    // its kind, so editing shows no chooser. The calendar-zone sheet (§6.6) has no draft to shape.
    const creating = spec.mode !== 'category' && spec.mode !== 'zone' && !spec.draft.id;

    bodyEl = el('div', { class: 'ntcal-sheet-body' });
    buildBody();

    const errors = el('div', { class: 'ntcal-sheet-errors', role: 'alert' });
    const footer = el('div', { class: 'ntcal-sheet-footer' });

    titleEl = el('h3', { class: 'ntcal-sheet-title', id: titleId, text: sheetTitle(spec) });
    // §6.2 responsive shell: the sheet measures its own container (the component root) and lays
    // itself out — wide: a centred popover whose Delete / Cancel / Save row is the LAST element;
    // compact (container below EDITOR_BREAKPOINT): a full-screen editor whose action row is the
    // TOP bar under the title, with Delete moved into the scrollable body. Tab order follows DOM
    // order, so the placement is a real DOM move, decided once at build and re-decided only by
    // remeasure() → applyLayout() — never by a form rebuild, so a resize loses no edit.
    layoutCompact = isCompactLayout();
    headerEl = el('div', { class: 'ntcal-sheet-header' }, [titleEl]);
    deleteSlot = el('div', { class: 'ntcal-sheet-delete-slot' });
    bodyEl.append(deleteSlot);
    const parts = [headerEl];
    // Compact: the action row is the top bar — it lives INSIDE the header, under the title, the
    // same home applyLayout() gives it on a resize. Wide: the dialog's last element.
    if (layoutCompact) headerEl.append(footer);
    if (creating) parts.push(buildKindChooser());
    parts.push(bodyEl, errors);
    if (!layoutCompact) parts.push(footer);
    // §6.5: `tabindex="-1"` makes the dialog itself focusable — the fallback stop for open() and
    // for a focus trap that would otherwise have nowhere to land inside the sheet.
    dialog = el('div', {
      class: layoutCompact ? 'ntcal-sheet ntcal-sheet--compact' : 'ntcal-sheet',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      tabindex: '-1',
      dataset: { mode: spec.mode ?? 'edit' },
    }, parts);
    if (!creating) kindRadios = null;

    errorsEl = errors;
    footerEl = footer;

    const backdrop = el('div', { class: 'ntcal-sheet-backdrop', 'aria-hidden': 'true' });

    clear(mount);
    mount.append(backdrop, dialog);
    mount.classList.toggle('ntcal-sheet-layer--compact', layoutCompact);
    mount.hidden = false;

    wireKeys();
    refreshFooter();
    refreshErrors();
    if (readOnly) lockReadOnly(dialog);
  }

  /**
   * §6.2: the sheet measures its own container — the nearest `.ntcal` root above the layer — and
   * flips to the compact layout below EDITOR_BREAKPOINT. Measured, not classed: the editor
   * breakpoint is independent of `.ntcal--narrow` (the 760px view breakpoint), so a 700px-wide
   * root carrying the narrow class still gets the wide sheet. An unmeasured host (clientWidth 0
   * — detached, or a bare layer outside any root) stays wide, the §5.6 convention.
   */
  function isCompactLayout() {
    for (let node = mount; node; node = node.parentNode) {
      if (node.classList?.contains?.('ntcal')) {
        const width = typeof node.clientWidth === 'number' ? node.clientWidth : 0;
        return width > 0 && width < EDITOR_BREAKPOINT;
      }
    }
    return false;
  }

  /**
   * Move the action row between its two homes — inside the header (compact: the top bar under
   * the title) and as the dialog's last child (wide) — WITHOUT touching the form. The draft,
   * baseline, staged category, sub-form page and armed prompt are state, not DOM: they survive
   * the move untouched. buildFooter() re-places the buttons (Delete into the body slot in
   * compact); a focused footer/slot button is re-placed on the new primary control, because
   * moving or destroying a focused node blurs it in a real DOM.
   */
  function applyLayout(compact) {
    if (!dialog) return;
    layoutCompact = compact;
    dialog.classList.toggle('ntcal-sheet--compact', compact);
    mount.classList.toggle('ntcal-sheet-layer--compact', compact);
    if (compact) lockBackground();
    else unlockBackground();
    const hadFocus = activeElement();
    const rowHadFocus = Boolean(hadFocus && hadFocus.nodeType === 1)
      && (isInside(hadFocus, footerEl) || Boolean(deleteSlot && isInside(hadFocus, deleteSlot)));
    footerEl.parentNode?.removeChild(footerEl);
    if (compact) headerEl.appendChild(footerEl);
    else dialog.appendChild(footerEl);
    buildFooter();
    if (rowHadFocus) {
      const btns = descendants(footerEl).filter((n) => n.tagName === 'BUTTON');
      // `keepButton` is the escape hatch of a confirm step and carries neither the save nor the
      // cancel class — without it the fallback would land on the first field instead.
      const primary = btns.find((n) => n.classList.contains('ntcal-sheet-save'))
        ?? keepButton
        ?? btns.find((n) => n.classList.contains('ntcal-sheet-cancel'));
      focusNode(primary ?? dialog);
    }
  }

  /**
   * The Event | Task chooser (§6.1). Native radios — one Tab stop, arrows move the choice — in a
   * `radiogroup` named by its visible label. The group `name` is instance-scoped like every id, so
   * two calendars' choosers never join into one radio group.
   */
  function buildKindChooser() {
    const labelId = scopedId('ntcal-sheet-kind-label');
    const name = scopedId('ntcal-sheet-kind');
    const current = currentKind();
    kindRadios = {};
    const options = KINDS.map(({ value, label }) => {
      const radio = el('input', { type: 'radio', class: 'ntcal-radio', name, value });
      radio.checked = value === current;
      radio.addEventListener('change', () => { if (radio.checked) setKind(value); });
      kindRadios[value] = radio;
      return el('label', { class: 'ntcal-sheet-kind-option' }, [radio, label]);
    });
    return el('div', { class: 'ntcal-sheet-kind', role: 'radiogroup', 'aria-labelledby': labelId }, [
      el('span', { class: 'ntcal-sheet-kind-label', id: labelId, text: 'Type' }),
      ...options,
    ]);
  }

  /**
   * The This occurrence | All occurrences chooser (§6.2 scope choice). Native radios in a
   * `radiogroup` — one Tab stop, arrows move the choice. The group name "Apply to" lives on
   * `aria-label` only: the two segment captions are the visible context, so no label row is
   * drawn (owner decision). Only an existing recurring item's sheet gets one: the choice rides
   * along as `state.scope` into onSave/onDelete, so both Save and Delete honour it. "This and
   * following" is deliberately absent (owner decision — out of scope).
   */
  function buildScopeChooser() {
    const name = scopedId('ntcal-sheet-scope');
    const options = [
      { value: 'occurrence', label: 'This occurrence' },
      { value: 'series', label: 'All occurrences' },
    ].map(({ value, label }) => {
      const radio = el('input', { type: 'radio', class: 'ntcal-radio', name, value });
      radio.checked = (state.scope ?? 'series') === value;
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        state.scope = value;
        // §6.2.1: under "This occurrence" the series-level repeat controls hide (values kept,
        // never cleared) and the note says they will not apply. refreshRepeatVisibility also
        // rebuilds the footer, which keeps focus alive and re-labels Delete for the new scope.
        refreshRepeatVisibility();
      });
      return el('label', { class: 'ntcal-sheet-scope-option' }, [radio, label]);
    });
    return el('div', { class: 'ntcal-sheet-scope', role: 'radiogroup', 'aria-label': 'Apply to' }, [
      // The segments live in their own wrapper so the compact control can centre them as a group
      // (sheet.css: `display: contents` in the wide popover — the wrapper's box vanishes and the
      // layout is exactly as before; a centred, wrapping flex row in compact). The radios stay
      // descendants of the radiogroup either way.
      el('div', { class: 'ntcal-sheet-scope-options' }, options),
    ]);
  }

  function currentKind() {
    return state?.draft?.kind === 'task' ? 'task' : 'event';
  }

  /**
   * Switch a new item between Event and Task (§6.1). The draft is re-shaped from what the form
   * holds *now* — title, description, category, colour and repeat carry over as typed — and the
   * body is rebuilt in place, so the chooser (and the focus on it) survives. Leaving an event, its
   * start becomes the due date and time (no time when all-day); coming back restores the event
   * fields as they were, or re-anchors them on a due date/time the user changed.
   */
  function setKind(next) {
    if (!state || state.readOnly || !kindRadios || currentKind() === next) return;
    const current = readDraft();
    const draft = { ...current, kind: next };
    if (next === 'task') {
      const [date, time = ''] = String(current.start ?? '').split('T');
      const dueTime = current.allDay ? '' : time;
      kindStash.event = { allDay: current.allDay, start: current.start, end: current.end, dueDate: date, dueTime };
      for (const key of EVENT_ONLY) delete draft[key];
      Object.assign(draft, { dueDate: date, dueTime: dueTime || null, done: kindStash.task?.done ?? false });
    } else {
      const dueDate = current.dueDate ?? '';
      const dueTime = current.dueTime ?? '';
      kindStash.task = { done: current.done ?? false };
      for (const key of TASK_ONLY) delete draft[key];
      Object.assign(draft, eventTimesFromDue(dueDate, dueTime, kindStash.event));
    }
    state.draft = draft;
    // Messages about the other kind's fields no longer point at anything on screen.
    state.errors = [];
    state.warnings = [];
    buildBody();
    titleEl.textContent = sheetTitle(state);
    for (const [value, radio] of Object.entries(kindRadios)) radio.checked = value === next;
    refreshErrors();
  }

  /** (Re)build the fields for the current draft into the body; the dialog around it stays. */
  function buildBody() {
    const spec = state;
    const kind = currentKind();
    const isCategory = spec.mode === 'category';
    const body = bodyEl;
    // §3.4 slotMinutes drives the time picker's slot grid (§6.3). The sheet spec carries the
    // document's settings object (index.js sheetSpec); an absent or unusable value falls back to
    // the 15-minute default, so the sheet never offers a broken increment.
    const configuredSlot = spec.settings?.slotMinutes;
    const slotMinutes = Number.isInteger(configuredSlot) && configuredSlot > 0 ? configuredSlot : 15;

    resetTimePickers(); // the old fields — and any list one of them had open — are about to go
    resetSwatchPoppers(); // …and any color popover one of the old fields had open
    quickWrap = null; // the old build's quick-create nodes are about to go with it
    quickToggle = null;
    fields = {};
    lastStart = null; // §6.2.1: re-seeded per build (the event branch, once its fields exist)
    clear(body);
    // A rebuild always lands on the item page: any sub-form belonged to the old build (§11.4#21).
    page = 'item';
    editingCat = null;
    confirmingCat = null;

    if (isCategory) {
      fields.name = textInput(spec.draft.name ?? '', { class: 'ntcal-input', 'aria-label': 'Category name' });
      fields.color = buildSwatches(COLOR_OPTIONS, spec.draft.color ?? '', 'ntcal-sheet-catcolor');
      // §6.2.1: the same responsive shell for categories — name and color side by side.
      const catPair = el('div', { class: 'ntcal-sheet-pair' });
      catPair.append(
        field('Name', fields.name, 'ntcal-sheet-name'),
        swatchField('Color', fields.color, 'ntcal-sheet-catcolor'),
      );
      body.append(catPair);
    } else if (spec.mode === 'zone') {
      // Plan §6.6: the calendar's DISPLAY zone as its own sheet — the host opens it with
      // `mode: 'zone'` (the toolbar wiring lives in index.js/render.js, the controller's side).
      // The picker is the whole body; Save commits `{ zone }` through the normal save path,
      // with the usual dirty tracking and Cancel-to-abandon.
      const chooser = buildZoneChooser({
        current: currentZone(),
        idPrefix: scopedId('ntcal-sheet-zonepage'),
        searchLabel: 'Search calendar time zones',
        // A live selection the Save commits: the Current row moves at once, the dialog stays
        // open so Cancel can still abandon the choice.
        onPick: (zone) => { draftZone = zone; },
      });
      fields.zoneChooser = chooser;
      body.append(el('div', { class: 'ntcal-sheet-zonepage' }, [
        el('h4', { class: 'ntcal-sheet-heading', text: 'Calendar time zone' }),
        el('p', {
          class: 'ntcal-sheet-zone-hint',
          text: 'Items keep their own time zones — this is the zone the calendar displays them in.',
        }),
        chooser.root,
      ]));
    } else {
      fields.title = textInput(spec.draft.title ?? '', {
        class: 'ntcal-input', 'aria-label': 'Title', autocomplete: 'off',
      });
      // §6.2.1: two lines initially, vertically expandable.
      fields.description = textareaInput(spec.draft.description ?? '', {
        class: 'ntcal-input ntcal-sheet-textarea', 'aria-label': 'Description', rows: 2,
      });
      fields.category = selectInput([], spec.draft.categoryId ?? '', { class: 'ntcal-input ntcal-sheet-category' });
      fields.color = buildSwatches(COLOR_OPTIONS, spec.draft.color ?? '', 'ntcal-sheet-itemcolor');

      // §4.4 (review #16): the model resolves a DST gap/fold start silently when it renders, but
      // the sheet has to *say so* — "Sheet notes Shifted forward …". The note rides under the
      // time fields it explains and tracks them live (refreshDstNote).
      fields.dstNote = el('p', { class: 'ntcal-sheet-dst-note', role: 'status' });
      fields.dstNote.hidden = true;

      // The item form lives in its own wrapper: the category sub-forms (§10.7 A-49) hide it —
      // they never unbuild it — so every edited field survives the trip (§11.4#21).
      fields.itemWrap = el('div', { class: 'ntcal-sheet-item' });
      const main = fields.itemWrap;
      // §6.2.2 quick create: on a NEW item the detail fields are built exactly as they are on an
      // edit sheet, then appended to this wrapper instead of `main` — never rebuilt, never
      // reordered — so expanding or collapsing loses nothing and the save path never sees the
      // toggle. `into` is the one indirection: details to the wrapper, everything else to main.
      const creating = !spec.draft.id;
      const detailsId = scopedId('ntcal-sheet-details');
      const detailsWrap = creating ? el('div', { class: 'ntcal-sheet-details', id: detailsId }) : null;
      const into = detailsWrap ? (node) => detailsWrap.append(node) : (node) => main.append(node);
      // The scope choice (§6.2): only a sheet opened on ONE occurrence of a recurring item
      // carries one. A one-off has no occurrences to scope over, and a key-less open identifies
      // the SERIES, not an occurrence — offering "This occurrence" there would promise one
      // occurrence and then act on the whole series (review HIGH-1), so it is absent. The row
      // sits at the top of the form (appended before the Title row; the fake DOM has no
      // `prepend`) and is hidden while Repeats is switched off inside the sheet
      // (refreshRepeatVisibility tracks the frequency live, the same way the interval/until rows
      // do).
      const draftRepeats = (d) => Boolean(d?.recurrence || (Array.isArray(d?.rdates) && d.rdates.length > 0));
      let scopeRow = null;
      if (spec.draft.id && draftRepeats(spec.draft) && spec.occurrenceKey) {
        scopeRow = el('div', { class: 'ntcal-field' });
        // §6.2.1: while "This occurrence" is chosen the series-level repeat controls hide and
        // this note states why — the settings they hold apply to every occurrence, not this one.
        const scopeNote = el('p', {
          class: 'ntcal-sheet-scope-note',
          text: 'Repeat settings do not apply to this single occurrence.',
        });
        scopeRow.append(buildScopeChooser(), scopeNote);
        fields.scopeRow = scopeRow;
        fields.repeatScopeNote = scopeNote;
      }
      if (scopeRow) main.append(scopeRow);
      // §6.2.1 field order: scope, title, category/color, schedule, recurrence, then description
      // (appended last, after the repeat section, below).
      main.append(field('Title', fields.title, 'ntcal-sheet-title-input'));
      // Category and color side by side (§6.2.1). The category select wears a faint tint of the
      // selected category's own color, refreshed on every change (refreshCategoryTint).
      const pair = el('div', { class: 'ntcal-sheet-pair' });
      pair.append(
        field('Category', fields.category, 'ntcal-sheet-category'),
        swatchField('Color', fields.color, 'ntcal-sheet-itemcolor'),
      );
      into(pair);
      body.append(main);

      if (kind === 'task') {
        fields.dueDate = dateInput(spec.draft.dueDate ?? '', {
          class: 'ntcal-input', 'aria-label': 'Due date',
        });
        fields.dueTime = timePickerField(spec.draft.dueTime ?? '', {
          class: 'ntcal-input', 'aria-label': 'Due time',
        }, 'due', slotMinutes);
        // §6.2.1: the schedule block — a section heading, the date/time pair on one responsive
        // grid where space permits. A task has no end: no duration readout.
        const schedule = el('div', { class: 'ntcal-sheet-schedule' });
        schedule.append(
          el('h4', { class: 'ntcal-sheet-heading', text: 'Schedule' }),
          field('Due date', fields.dueDate, 'ntcal-sheet-due-date'),
          field('Due time', fields.dueTime, 'ntcal-sheet-due-time'),
          fields.dstNote,
        );
        main.append(schedule);
        // Plan §6.1/T-12: a timed task's own zone lives under its schedule, like an event's.
        into(buildZoneRow());
        // A recurring task tracks completion per occurrence (§7.5), so the checkbox is meaningless
        // while Repeats is on: the row is rendered and hidden/shown with the repeat frequency
        // (refreshRepeatVisibility), rather than built once and never updated again.
        fields.done = checkboxInput(spec.draft.done === true, { class: 'ntcal-checkbox', 'aria-label': 'Done' });
        fields.doneRow = field('Done', fields.done, 'ntcal-sheet-done');
        into(fields.doneRow);
      } else {
        fields.allDay = checkboxInput(spec.draft.allDay === true, { class: 'ntcal-checkbox', 'aria-label': 'All day' });
        fields.startDate = dateInput(spec.draft.start?.slice(0, 10) ?? '', {
          class: 'ntcal-input', 'aria-label': 'Start date',
        });
        fields.startTime = timePickerField(spec.draft.allDay ? '' : spec.draft.start?.slice(11, 16) ?? '', {
          class: 'ntcal-input', 'aria-label': 'Start time',
        }, 'start', slotMinutes);
        fields.endDate = dateInput(spec.draft.end?.slice(0, 10) ?? '', {
          class: 'ntcal-input', 'aria-label': 'End date',
        });
        fields.endTime = timePickerField(spec.draft.allDay ? '' : spec.draft.end?.slice(11, 16) ?? '', {
          class: 'ntcal-input', 'aria-label': 'End time',
        }, 'end', slotMinutes);
        // §6.2.1: the schedule block — All day alongside the section heading; the date/time
        // fields share one responsive grid (pairs on a row where space permits); the calculated
        // duration and the document timezone read out live below.
        fields.durationNote = el('p', { class: 'ntcal-sheet-duration', role: 'status' });
        fields.durationNote.hidden = true;
        const schedule = el('div', { class: 'ntcal-sheet-schedule' });
        const scheduleHead = el('div', { class: 'ntcal-sheet-schedule-head' });
        scheduleHead.append(
          el('h4', { class: 'ntcal-sheet-heading', text: 'Schedule' }),
          field('All day', fields.allDay, 'ntcal-sheet-all-day'),
        );
        schedule.append(
          scheduleHead,
          field('Start date', fields.startDate, 'ntcal-sheet-start-date'),
          field('Start time', fields.startTime, 'ntcal-sheet-start-time'),
          field('End date', fields.endDate, 'ntcal-sheet-end-date'),
          field('End time', fields.endTime, 'ntcal-sheet-end-time'),
          fields.dstNote,
          fields.durationNote,
        );
        main.append(schedule);
        // Plan §6.1/T-12: the item's own zone, as a link under the schedule. An all-day event
        // has no times and no zone: refreshTimeVisibility hides the row with the time fields.
        into(buildZoneRow());
        // An all-day event has no times (§6.1): the two time rows follow the checkbox, live and
        // at build time.
        fields.allDay.addEventListener('change', refreshTimeVisibility);
        refreshTimeVisibility();
        // §6.2.1 duration preservation: the end moves by the same amount as the start, so the
        // duration survives every start edit — including after a manual end edit. The readout
        // tracks all four fields and the all-day switch.
        lastStart = combineStart();
        for (const input of [fields.startDate, fields.startTime]) {
          input.addEventListener('change', onScheduleStartChange);
        }
        for (const input of [fields.endDate, fields.endTime]) {
          input.addEventListener('change', refreshDurationNote);
        }
        refreshDurationNote();
      }

      // §4.4: the note tracks the time fields live — retyping a start that DST moved (or moving
      // away from one) updates it without a rebuild, the same way refreshTimeVisibility does.
      for (const input of [fields.startDate, fields.startTime, fields.dueDate, fields.dueTime]) {
        if (input) input.addEventListener('change', refreshDstNote);
      }
      refreshDstNote();

      // Plan §6.1: the zone helper projects the wall clock into the display zone — it tracks
      // the schedule fields exactly like the DST note does.
      for (const input of [fields.startDate, fields.startTime, fields.dueDate, fields.dueTime]) {
        if (input) input.addEventListener('change', refreshZoneHelper);
      }
      // The zone sub-form (§6.6), built once per body and hidden like the category sub-forms:
      // it lives beside itemWrap in the body, so showPage('zone') can swap the pages.
      body.append(buildZoneSection());

      // §6.2.2: the "More Details" toggle goes between the schedule and the wrapper holding the
      // rest — the minimal create form reads Title → Schedule → More Details, Save/Cancel in the
      // footer. It is a real button with aria-expanded/aria-controls; Enter on it never submits
      // the sheet (the dialog's key handler skips BUTTON), and a collapsed wrapper keeps its
      // fields out of the Tab ring (focusables skips hidden subtrees).
      if (detailsWrap) {
        detailsWrap.hidden = !quickExpanded; // collapsing hides; the fields are never rebuilt
        quickToggle = el('button', {
          class: 'ntcal-btn ntcal-sheet-more',
          type: 'button',
          'aria-expanded': quickExpanded ? 'true' : 'false',
          'aria-controls': detailsId,
          text: quickExpanded ? 'Fewer details' : 'More Details',
        });
        quickToggle.addEventListener('click', () => {
          quickExpanded = detailsWrap.hidden;
          detailsWrap.hidden = !quickExpanded;
          quickToggle.setAttribute('aria-expanded', quickExpanded ? 'true' : 'false');
          quickToggle.textContent = quickExpanded ? 'Fewer details' : 'More Details';
        });
        main.append(quickToggle, detailsWrap);
        quickWrap = detailsWrap;
      }

      into(buildRepeatSection());
      // §6.2.1: the description comes last — after recurrence, two lines, vertically expandable.
      into(field('Description', fields.description, 'ntcal-sheet-description'));

      // Event / task metadata: Location & URL on main form; Status, Availability, passive
      // Reminders, and read-only Organizer/Attendees inside a collapsible Advanced section.
      fields.location = textInput(spec.draft.location ?? '', {
        class: 'ntcal-input', 'aria-label': 'Location', placeholder: 'Room, address, or link',
      });
      fields.url = textInput(spec.draft.url ?? '', {
        class: 'ntcal-input', 'aria-label': 'URL', placeholder: 'https://...',
        spellcheck: 'false', autocomplete: 'off',
      });
      into(field('Location', fields.location, 'ntcal-sheet-location'));
      into(field('URL', fields.url, 'ntcal-sheet-url'));

      const metaItems = [];
      if (spec.draft.kind !== 'task') {
        fields.status = selectInput(
          [
            { value: '', label: 'Confirmed' },
            { value: 'tentative', label: 'Tentative' },
            { value: 'cancelled', label: 'Cancelled' },
          ],
          spec.draft.status === 'confirmed' ? '' : (spec.draft.status ?? ''),
          { class: 'ntcal-input', 'aria-label': 'Status' },
        );
        fields.transp = selectInput(
          [
            { value: '', label: 'Busy' },
            { value: 'transparent', label: 'Free' },
          ],
          spec.draft.transp === 'opaque' ? '' : (spec.draft.transp ?? ''),
          { class: 'ntcal-input', 'aria-label': 'Availability' },
        );
        metaItems.push(
          field('Status', fields.status, 'ntcal-sheet-status'),
          field('Availability', fields.transp, 'ntcal-sheet-transp'),
        );
      }

      // Passive reminders (VALARM metadata; never executed by CALloy)
      let reminders = Array.isArray(spec.draft.reminders)
        ? spec.draft.reminders.map((r) => r.minutes).filter((m) => Number.isInteger(m) && m >= 0)
        : [];
      const remInput = textInput('', {
        class: 'ntcal-input', 'aria-label': 'Reminder minutes before', inputmode: 'numeric', placeholder: 'Minutes before (e.g. 10)',
      });
      const remList = el('ul', { class: 'ntcal-sheet-rdate-list ntcal-sheet-reminder-list' });
      const formatMins = (m) => (m === 0 ? 'At start' : m % 1440 === 0 ? `${m / 1440}d before` : m % 60 === 0 ? `${m / 60}h before` : `${m}m before`);
      const renderReminders = () => {
        clear(remList);
        remList.hidden = reminders.length === 0;
        for (const m of reminders) {
          const rmBtn = el('button', {
            type: 'button',
            class: 'ntcal-btn ntcal-sheet-rdate-remove ntcal-sheet-reminder-remove',
            text: '×',
            'aria-label': `Remove reminder ${formatMins(m)}`,
            onClick: () => {
              reminders = reminders.filter((x) => x !== m);
              renderReminders();
            },
          });
          remList.appendChild(el('li', { class: 'ntcal-sheet-rdate-item' }, [
            el('span', { text: formatMins(m) }),
            rmBtn,
          ]));
        }
      };
      const remAddBtn = el('button', {
        type: 'button',
        class: 'ntcal-btn ntcal-sheet-reminder-add',
        text: 'Add reminder',
        onClick: () => {
          const raw = remInput.value.trim();
          const m = /^\d+$/.test(raw) ? Number(raw) : NaN;
          if (!Number.isInteger(m) || m < 0 || m > 40320) return;
          if (!reminders.includes(m)) {
            reminders = [...reminders, m].sort((a, b) => a - b);
            renderReminders();
          }
          remInput.value = '';
        },
      });
      renderReminders();
      fields.readReminders = () => reminders.map((minutes) => ({ minutes }));
      metaItems.push(el('div', { class: 'ntcal-field ntcal-sheet-reminders', role: 'group', 'aria-label': 'Reminders' }, [
        el('span', { class: 'ntcal-field-label', text: 'Reminders' }),
        el('div', { class: 'ntcal-sheet-rdate-controls' }, [remInput, remAddBtn]),
        remList,
      ]));

      // Read-only Organizer & Attendees summary when imported from ICS
      const icsOrg = spec.draft.ics?.organizer;
      const icsAtt = Array.isArray(spec.draft.ics?.attendees) ? spec.draft.ics.attendees : [];
      if (icsOrg?.email) {
        const who = icsOrg.name ? `${icsOrg.name} <${icsOrg.email}>` : icsOrg.email;
        metaItems.push(el('div', { class: 'ntcal-field ntcal-sheet-readonly-meta' }, [
          el('span', { class: 'ntcal-field-label', text: 'Organizer' }),
          el('p', { class: 'ntcal-sheet-meta-text', text: who }),
        ]));
      }
      if (icsAtt.length > 0) {
        metaItems.push(el('div', { class: 'ntcal-field ntcal-sheet-readonly-meta' }, [
          el('span', { class: 'ntcal-field-label', text: `Attendees (${icsAtt.length})` }),
          el('ul', { class: 'ntcal-sheet-attendee-list' }, icsAtt.map((a) => {
            const label = a.name ? `${a.name} <${a.email}>` : a.email;
            const ps = a.partstat ? ` (${a.partstat.toLowerCase()})` : '';
            return el('li', { text: `${label}${ps}` });
          })),
        ]));
      }

      let metaOpen = Boolean(
        (spec.draft.status && spec.draft.status !== 'confirmed')
        || (spec.draft.transp && spec.draft.transp !== 'opaque')
        || reminders.length > 0
        || icsOrg?.email
        || icsAtt.length > 0,
      );
      const metaBody = el('div', { class: 'ntcal-sheet-advanced-body ntcal-sheet-meta-body' }, metaItems);
      metaBody.hidden = !metaOpen;
      const metaToggle = el('button', {
        type: 'button',
        class: 'ntcal-sheet-advanced-toggle ntcal-sheet-meta-toggle',
        text: 'Advanced',
        'aria-expanded': String(metaOpen),
        onClick: () => {
          metaOpen = !metaOpen;
          metaBody.hidden = !metaOpen;
          metaToggle.setAttribute('aria-expanded', String(metaOpen));
        },
      });
      into(el('div', { class: 'ntcal-sheet-advanced ntcal-sheet-meta' }, [metaToggle, metaBody]));

      // §10.7 A-49 entry points 1 and 2, on a writable sheet only: "New category…" and
      // "Manage categories…" — sub-forms inside this one sheet instance (§11.4#21), built hidden.
      if (!spec.readOnly) {
        body.append(buildNewCategorySection());
        body.append(buildManageSection());
        fields.newcatSection.hidden = true;
        fields.manageSection.hidden = true;
        fields.catEditPanel.hidden = true;
      }
      categorySelection = spec.draft.categoryId ?? '';
      refreshCategoryOptions();
      refreshCategoryTint(); // after the selection is seeded — the tint reads `categorySelection`
      fields.category.addEventListener('change', onCategoryChange);
    }
  }

  /**
   * §6.2 read-only: disable every control that could write — not just hide Save/Delete — so
   * browsing an item can neither edit the form nor reach the Discard prompt. Close is the one
   * control left live. Native controls get the `disabled` property *and* attribute; every locked
   * control also gets `aria-disabled="true"`, which is all a non-native control can take.
   */
  function lockReadOnly(root) {
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child.nodeType !== 1) continue;
        const native = NATIVE_CONTROLS.has(child.tagName);
        const control = native || CONTROL_ROLES.has(child.getAttribute('role'));
        if (control && !child.classList.contains('ntcal-sheet-cancel')) {
          if (native) {
            child.disabled = true;
            child.setAttribute('disabled', '');
          }
          child.setAttribute('aria-disabled', 'true');
        }
        walk(child);
      }
    };
    walk(root);
  }

  function sheetTitle(spec) {
    if (spec.mode === 'zone') return 'Calendar time zone';
    if (spec.mode === 'category') return spec.draft.id ? 'Edit category' : 'New category';
    const kind = spec.draft.kind === 'task' ? 'task' : 'event';
    return spec.draft.id ? `Edit ${kind}` : `New ${kind}`;
  }

  function buildRepeatSection() {
    fields.repeat = createRepeatSection({
      draft: state.draft,
      field,
      onChange: refreshRepeatVisibility,
    });
    refreshRepeatVisibility();
    return fields.repeat.element;
  }

  function refreshRepeatVisibility() {
    if (!fields?.repeat) return;
    const show = fields.repeat.isRepeating();
    const occurrenceOnly = show && Boolean(fields.scopeRow) && !fields.scopeRow.hidden
      && effectiveScope() === 'occurrence';
    fields.repeat.sync({ occurrenceOnly });
    if (fields.repeatScopeNote) fields.repeatScopeNote.hidden = !occurrenceOnly;
    // Completion is per occurrence while a task repeats (§7.5): Done appears only while Repeats
    // is off — the opposite of the interval/until rows.
    if (fields.doneRow) fields.doneRow.hidden = show;
    // The scope choice only means something while the item repeats (§6.2 scope choice). The
    // Delete button and its confirm name the scope they will act on, so the footer is rebuilt in
    // step with the live choice (refreshFooter no-ops before the footer exists — mid-build).
    if (fields.scopeRow) {
      fields.scopeRow.hidden = !show;
      refreshFooter();
    }
  }

  // --- §6.3 custom time picker: an editable combobox on every device -------------------------------
  //
  // Every time field — event start/end, task due — is a text input that opens a listbox of the
  // slot grid (`slotMinutes`, §3.4), the grid the calendar snaps creation to, plus the field's
  // own value when it is off that grid. The native `input[type=time]` and the coarse-pointer
  // `<select>` fallback it needed on iOS are gone: every device gets the same editable
  // suggestions, the end field's options carry the duration they would produce (and a "next day"
  // marker past the start — the cross-midnight span the end-date pair expresses), and a stored
  // off-grid time (18:37 on a 15-minute grid) is never snapped, rounded or lost: it stays in the
  // input, reads back exactly, and is offered as its own "current" option while the list is open.
  //
  // The control in the field row stays a native `<input>` (type="text"), so everything that
  // walks native controls keeps working untouched: readDraft()/the dirty check read `.value` as
  // the civil string, inputsFor()/focusField() focus it on a failed save, applySuggestion()
  // writes into it, refreshInvalid() marks it, lockReadOnly() disables it, and the Tab trap never
  // sees the popup — its options are not focusable (the active option is tracked with
  // aria-activedescendant, focus stays on the input). The list is built on demand inside the
  // field row, fixed-positioned under the input from computed geometry (the one inline style
  // §9.5 allows), and dies with the row: a rebuild or close tears it down (resetTimePickers),
  // and the all-day switch hides it with the row it lives in.
  //
  // Keyboard (APG combobox): ArrowDown/ArrowUp open or step the active option, Home/End jump to
  // the first/last, Enter selects it, Escape closes and reverts to the value the field held when
  // the list opened. While the list is open, Enter and Escape are consumed here — the
  // `__ntcalTimeKey` marker (the sheet's own `__ntcalSheetKey` pattern, since the fake DOM does
  // not honour stopPropagation) keeps the sheet's Enter-submits/Escape-closes from also firing.
  // Tab closes through the blur path and lets the sheet's focus trap carry on. Typing filters
  // the options; on touch, tapping the field opens the list and tapping an option chooses it.

  const TIME_LIST_LABELS = { start: 'Start time', end: 'End time', due: 'Due time' };
  const timePickers = new Map(); // input node -> its live picker state (reset on every build)
  let openTimeInput = null; // the one input whose listbox is showing, or null

  /** The picker state for `input`, created on first touch. */
  function timePickerState(input, kind, slotMinutes) {
    let st = timePickers.get(input);
    if (!st) {
      st = { input, kind, slotMinutes, wrap: null, list: null, options: [], rendered: [], active: -1, revert: '', outside: null, scrolled: null, typing: false };
      timePickers.set(input, st);
    }
    return st;
  }

  /**
   * Build one time field: a text input carrying the combobox ARIA, wired to open, filter,
   * choose, revert and normalize. `kind` picks the list's label and, for `'end'`, the duration
   * notes on its options. The returned node is the input — the node the rest of the sheet knows.
   */
  function timePickerField(value, attrs, kind, slotMinutes) {
    const node = el('input', {
      type: 'text',
      role: 'combobox',
      'aria-expanded': 'false',
      'aria-haspopup': 'listbox',
      'aria-autocomplete': 'list',
      autocomplete: 'off',
      // The picker is the field's own input control, so the soft keyboard stays out of the way:
      // `inputmode="none"` (Baseline widely available; modern iOS Safari included) suppresses the
      // virtual keyboard on tap/focus while leaving physical keyboards — and every keydown path
      // below — completely untouched. The popup's "Type a time…" button is the deliberate way
      // back to typing an off-grid value; it lifts the attribute and restores it on blur.
      inputmode: 'none',
      ...attrs,
      class: [attrs.class, 'ntcal-time-input'].filter(Boolean).join(' '),
    });
    node.value = normalizeTimeText(value);
    timePickerState(node, kind, slotMinutes);
    node.addEventListener('keydown', (event) => onTimeKeyDown(node, event));
    node.addEventListener('input', () => { if (openTimeInput === node) renderTimeList(node, true); });
    node.addEventListener('click', () => { if (!node.disabled) openTimeList(node); });
    // Blur commits the typed text to the exact civil string (the native field's old
    // sanitisation) but never closes the list by itself: a tap on an option must survive the
    // focus change the tap causes. Outside presses, scrolls, Tab and Escape close it.
    // While the "Type a time…" button has the field in typing mode the quiet attribute is
    // deliberately lifted, so blur puts it back — the next tap opens the picker, not a keyboard.
    node.addEventListener('blur', () => {
      const st = timePickers.get(node);
      normalizeTimeValue(node);
      if (st?.typing && typeof node.setAttribute === 'function') {
        st.typing = false;
        node.setAttribute('inputmode', 'none');
      }
    });
    // Attached before the sheet's own change handlers (duration preservation, the readouts),
    // so they always see the normalized value, never raw typed text.
    node.addEventListener('change', () => { normalizeTimeValue(node); });
    return node;
  }

  function normalizeTimeValue(node) {
    const next = normalizeTimeText(node.value);
    if (node.value !== next) node.value = next;
  }

  /**
   * The list's options: the field's own value first when it is off the slot grid — so a stored
   * 18:37 is always reachable and never lost — then every slot time of the day. On the end
   * field each option carries the duration it would produce from the current start; the ones
   * that fall before the start are marked "next day" with the across-midnight duration.
   */
  function buildTimeOptions(st) {
    const current = normalizeTimeText(st.input.value);
    const startMin = st.kind === 'end' ? startMinutesNow() : null;
    const opts = [];
    if (current && !wholeSlotTime(current, st.slotMinutes)) opts.push({ value: current, note: 'current' });
    for (const o of slotTimeOptions(st.slotMinutes)) {
      opts.push({ value: o.value, note: startMin === null ? '' : endNoteFor(o.value, startMin) });
    }
    return opts;
  }

  /** The current start's minutes-of-day, or null when there is no usable timed start. */
  function startMinutesNow() {
    const start = combineStart();
    if (!start || !start.includes('T')) return null;
    const m = timeToMinutes(start.slice(11, 16));
    return Number.isFinite(m) ? m : null;
  }

  /** The end field's per-option note: the duration from the start, or "next day" past it. */
  function endNoteFor(value, startMin) {
    const min = timeToMinutes(value);
    if (!Number.isFinite(min)) return '';
    if (min > startMin) return duration(min - startMin);
    if (min < startMin) return `next day · ${duration(1440 - startMin + min)}`;
    return '';
  }

  /** An element's id from either world: the `.id` property (set by assignment) or the attribute. */
  function idOf(node) {
    return node?.id || (typeof node?.getAttribute === 'function' ? node.getAttribute('id') : '') || '';
  }

  function buildTimeList(st) {
    const list = el('ul', {
      class: 'ntcal-time-list',
      id: `${idOf(st.input)}-list`,
      role: 'listbox',
      'aria-label': `${TIME_LIST_LABELS[st.kind] ?? 'Time'} options`,
    });
    // Choosing on click, not on press: a pressed option must not fight the touch scroll that
    // starts on the same row, and the list never hides between press and release.
    list.addEventListener('click', (event) => {
      const opt = timeOptionUnder(list, event.target);
      if (opt) chooseTimeOption(st.input, opt.dataset.value);
    });
    // The deliberate off-grid edit mechanism. The field itself is `inputmode="none"` (no soft
    // keyboard on tap), so typing a value the slot grid cannot express — a stored 18:37, say —
    // goes through here: the button lifts the attribute and focuses the field, and blur puts the
    // attribute back. `tabindex="-1"` keeps it out of the sheet's Tab ring (the list closes on
    // Tab anyway); it stays a real button for touch and screen-reader access.
    const typeBtn = el('button', {
      class: 'ntcal-time-typebtn',
      type: 'button',
      tabindex: '-1',
      text: 'Type a time…',
    });
    // pointerdown runs before the field's blur, so the typing flag is up before the restore-on-blur
    // path can put `inputmode="none"` straight back.
    typeBtn.addEventListener('pointerdown', () => {
      const s = timePickers.get(st.input);
      if (!s || s.input.disabled) return;
      s.typing = true;
      if (typeof s.input.removeAttribute === 'function') s.input.removeAttribute('inputmode');
    });
    typeBtn.addEventListener('click', () => enterTimeTypeMode(st.input));
    // The popup wrapper carries the listbox and the type button as one fixed-position unit; the
    // button lives beside the list, never inside it (a listbox holds options, nothing else).
    const wrap = el('div', { class: 'ntcal-time-pop' }, [list, typeBtn]);
    wrap.hidden = true;
    // The popup lives in the field row: it hides with the row (all day), dies with the body
    // (rebuild) and with the dialog (close) — no orphan can outlive its field.
    st.input.parentNode.append(wrap);
    st.wrap = wrap;
    return list;
  }

  /**
   * Leave the quiet picker and let the soft keyboard in: close the list, drop `inputmode="none"`
   * (if it is still there) and focus the field so typing can produce an off-grid value. The blur
   * handler restores the attribute once the user moves on.
   */
  function enterTimeTypeMode(node) {
    const st = timePickers.get(node);
    if (!st || node.disabled) return;
    if (openTimeInput === node) closeTimeList(node);
    st.typing = true;
    if (typeof node.removeAttribute === 'function') node.removeAttribute('inputmode');
    if (typeof node.focus === 'function') node.focus();
    if (typeof node.select === 'function') node.select();
  }

  /** The option row an event landed on, or null (the list also holds an "empty" row). */
  function timeOptionUnder(list, target) {
    for (let n = target; n && n !== list; n = n.parentNode) {
      if (n.nodeType === 1 && n.classList?.contains?.('ntcal-time-opt')) return n;
    }
    return null;
  }

  /**
   * (Re)fill the list from the current options and sync the active row. Opening shows the WHOLE
   * grid (the stored value is highlighted, not filtered to); `filter` — set only by a typed
   * `input` event — narrows the list to options matching the text.
   */
  function renderTimeList(node, filter = false) {
    const st = timePickers.get(node);
    if (!st?.list) return;
    const q = filter ? String(node.value ?? '').trim().toLowerCase() : '';
    clear(st.list);
    st.rendered = st.options.filter((o) => !q
      || o.value.includes(q)
      || String(o.note ?? '').toLowerCase().includes(q));
    const matchAt = st.rendered.findIndex((o) => o.value === normalizeTimeText(node.value));
    st.active = matchAt >= 0 ? matchAt : (st.rendered.length ? 0 : -1);
    st.rendered.forEach((o, i) => {
      const kids = [el('span', { class: 'ntcal-time-opt-value', text: o.value })];
      if (o.note) kids.push(el('span', { class: 'ntcal-time-opt-note', text: o.note }));
      st.list.append(el('li', {
        class: 'ntcal-time-opt',
        id: `${idOf(st.list)}-o${i}`,
        role: 'option',
        'aria-selected': 'false',
        dataset: { value: o.value },
      }, kids));
    });
    if (!st.rendered.length) {
      st.list.append(el('li', { class: 'ntcal-time-empty', 'aria-hidden': 'true', text: 'No matching time' }));
    }
    syncTimeActive(node);
  }

  function syncTimeActive(node) {
    const st = timePickers.get(node);
    if (!st?.list) return;
    const items = [...st.list.children].filter((n) => n.nodeType === 1 && n.classList.contains('ntcal-time-opt'));
    items.forEach((n, i) => {
      const on = i === st.active;
      n.classList.toggle('is-active', on);
      n.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const active = items[st.active];
    if (active) {
      node.setAttribute('aria-activedescendant', idOf(active));
      scrollActiveIntoView(st.list, active);
    } else if (typeof node.removeAttribute === 'function') {
      node.removeAttribute('aria-activedescendant');
    }
  }

  /**
   * Scroll the active row into the list's visible band — by moving the LIST's scrollTop only.
   * `Element.scrollIntoView()` would also scroll every scrollable ancestor (the sheet body, the
   * page), sliding the field out from under the fixed popup; a direct scrollTop adjustment touches
   * nothing else, so opening or arrowing never disturbs the sheet behind it. No layout in the
   * fake DOM (offsetTop is not a number): the guard skips, and the value never changes either way.
   */
  function scrollActiveIntoView(list, active) {
    if (typeof list.scrollTop !== 'number' || typeof active.offsetTop !== 'number'
      || typeof active.offsetHeight !== 'number') return;
    const viewTop = list.scrollTop;
    const viewH = typeof list.clientHeight === 'number' ? list.clientHeight : 0;
    if (!viewH) return;
    const rowTop = active.offsetTop;
    const rowBottom = rowTop + active.offsetHeight;
    if (rowTop < viewTop) list.scrollTop = rowTop;
    else if (rowBottom > viewTop + viewH) list.scrollTop = rowBottom - viewH;
  }

  function openTimeList(node) {
    if (node.disabled || openTimeInput === node) return;
    if (openTimeInput) closeTimeList(openTimeInput);
    const st = timePickers.get(node);
    if (!st) return;
    st.revert = normalizeTimeText(node.value);
    st.options = buildTimeOptions(st);
    if (!st.list) st.list = buildTimeList(st);
    // Tapping the field is the quiet path: if a previous "Type a time…" left the soft keyboard
    // enabled, put it back to sleep before the list opens.
    if (st.typing && typeof node.setAttribute === 'function') {
      st.typing = false;
      node.setAttribute('inputmode', 'none');
    }
    st.wrap.hidden = false;
    node.setAttribute('aria-expanded', 'true');
    node.setAttribute('aria-controls', idOf(st.list));
    renderTimeList(node);
    positionTimeList(node);
    // Re-sync AFTER placement: the height cap (and the width) only exist once positioned, so
    // this is the pass that scrolls the active row into the list's real visible band.
    syncTimeActive(node);
    openTimeInput = node;
    wireTimeDismiss(node, st);
    replanAfterSheetIn(node);
  }

  /**
   * The sheet's 120ms entry animation transforms its dialog — and a transformed ancestor becomes
   * the containing block of a `position: fixed` descendant, misplacing the list if it was opened
   * while the animation still runs. One `animationend` re-places the list once the transform is
   * gone. No animation (reduced motion, or the fake DOM): the listener simply never fires and the
   * first placement was already correct.
   */
  function replanAfterSheetIn(node) {
    const host = typeof node.closest === 'function' ? node.closest('.ntcal-sheet') : null;
    if (!host || typeof host.addEventListener !== 'function' || typeof host.removeEventListener !== 'function') return;
    const once = () => {
      host.removeEventListener('animationend', once);
      if (openTimeInput === node) positionTimeList(node);
    };
    host.addEventListener('animationend', once);
  }

  function closeTimeList(node) {
    const st = timePickers.get(node);
    if (!st) return;
    if (st.wrap) st.wrap.hidden = true;
    node.setAttribute('aria-expanded', 'false');
    if (typeof node.removeAttribute === 'function') node.removeAttribute('aria-activedescendant');
    unwireTimeDismiss(st);
    if (openTimeInput === node) openTimeInput = null;
  }

  /** About two touch-friendly rows, with the rest available by scrolling. */
  const TIME_LIST_MAX_HEIGHT = 116;

  /**
   * Place the fixed-position list under its field, flipped above when it would not fit below,
   * clamped into the viewport. Computed geometry only — the one inline style §9.5 allows.
   * Environments without layout (the fake DOM) skip it and the list simply stays unpositioned.
   */
  function positionTimeList(node) {
    const st = timePickers.get(node);
    const wrap = st?.wrap;
    const list = st?.list;
    if (!wrap || !list || typeof node.getBoundingClientRect !== 'function') return;
    const r = node.getBoundingClientRect();
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 768;
    // Width: never narrower than the field, but wide enough for the widest row's value +
    // nowrap duration note (measured shrink-to-fit against the viewport, from left:8 so a
    // stale left cannot under-measure), clamped to the viewport. The temporary assignments
    // never paint — placement finishes in the same synchronous turn.
    const maxW = Math.max(200, vw - 16);
    let natural = 0;
    if (typeof wrap.offsetWidth === 'number' && wrap.style && typeof wrap.style === 'object') {
      const prev = { width: wrap.style.width, left: wrap.style.left };
      wrap.style.left = '8px';
      wrap.style.width = 'auto';
      natural = wrap.offsetWidth || 0;
      wrap.style.width = prev.width;
      wrap.style.left = prev.left;
    }
    const width = Math.min(Math.max(Math.round(r.width), natural, 200), maxW);
    wrap.style.width = `${width}px`;
    // The scroll cap lands on the list itself so the type button always stays visible under it.
    list.style.maxHeight = `${Math.max(0, Math.min(TIME_LIST_MAX_HEIGHT, vh - 24))}px`;
    const wr = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
    const h = wr && wr.height ? Math.round(wr.height) : 0;
    let top = Math.round(r.bottom) + 4;
    if (h && top + h > vh - 8) {
      const above = Math.round(r.top) - 4 - h;
      top = above >= 8 ? above : Math.max(8, vh - 8 - h);
    }
    wrap.style.top = `${Math.max(8, top)}px`;
    wrap.style.left = `${Math.min(Math.max(8, Math.round(r.left)), Math.max(8, vw - width - 8))}px`;
  }

  /**
   * An outside press closes the list. A scroll does NOT close it: the list is fixed-positioned,
   * so instead of stranding it, every scroll (capture — including the list's own scrollbar and
   * the focus-induced scroll of the sheet body that lands right after opening) simply re-runs
   * the placement and the list follows its field.
   */
  function wireTimeDismiss(node, st) {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    st.outside = (event) => {
      if (event.target === node || (st.wrap && isInside(event.target, st.wrap))) return;
      closeTimeList(node);
    };
    document.addEventListener('pointerdown', st.outside, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      st.scrolled = () => { positionTimeList(node); };
      window.addEventListener('scroll', st.scrolled, true);
    }
  }

  function unwireTimeDismiss(st) {
    if (st.outside && typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', st.outside, true);
    }
    if (st.scrolled && typeof window !== 'undefined'
      && typeof window.removeEventListener === 'function') {
      window.removeEventListener('scroll', st.scrolled, true);
    }
    st.outside = null;
    st.scrolled = null;
  }

  function chooseTimeOption(node, value) {
    node.value = value;
    closeTimeList(node);
    // A programmatic write never fires `change`; the sheet's listeners (duration preservation,
    // the readouts, the DST note) hear it as if the user had typed it.
    if (typeof Event === 'function') node.dispatchEvent(new Event('change', { bubbles: true }));
    else node.dispatchEvent({ type: 'change', bubbles: true });
    if (typeof node.focus === 'function') node.focus();
  }

  function onTimeKeyDown(node, event) {
    const st = timePickers.get(node);
    if (!st || node.disabled) return;
    const open = openTimeInput === node;
    const key = event.key;
    if (key === 'Escape') {
      if (!open) return; // the sheet's own Escape (close, dirty check) owns it
      node.value = st.revert; // a revert changes nothing — no change event, no dirty drift
      closeTimeList(node);
      consumeTimeKey(event);
      return;
    }
    if (key === 'Enter') {
      if (!open) {
        normalizeTimeValue(node); // a closed field still commits typed text before the sheet saves
        return; // Enter bubbles: the sheet submits, as it always has
      }
      const opt = st.rendered[st.active];
      if (opt) chooseTimeOption(node, opt.value);
      else closeTimeList(node);
      consumeTimeKey(event); // never reaches the sheet's Enter-submits
      return;
    }
    if (key === 'Tab') {
      if (open) closeTimeList(node); // the sheet's focus trap carries on; blur commits the text
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (!open) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        openTimeList(node);
        return;
      }
      const n = st.rendered.length;
      if (!n) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      st.active = key === 'ArrowDown' ? (st.active + 1) % n : (st.active - 1 + n) % n;
      syncTimeActive(node);
      return;
    }
    if ((key === 'Home' || key === 'End') && open && st.rendered.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      st.active = key === 'Home' ? 0 : st.rendered.length - 1;
      syncTimeActive(node);
    }
  }

  /**
   * Mark a key the picker consumed so the sheet's own keydown (Enter submits, Escape closes)
   * ignores it. stopPropagation is what a real browser relies on; the marker is what the fake
   * DOM does — the sheet's `__ntcalSheetKey` pattern, one more time.
   */
  function consumeTimeKey(event) {
    event.__ntcalTimeKey = true;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  /** Tear every picker down: a rebuild or a close must not leave a list or a document listener behind. */
  function resetTimePickers() {
    if (openTimeInput) closeTimeList(openTimeInput);
    timePickers.clear();
  }

  /** §6.1/§6.3: an all-day event has no times — hide *and* disable the two time inputs. */
  function refreshTimeVisibility() {
    if (!fields?.allDay) return;
    const on = fields.allDay.checked === true;
    for (const input of [fields.startTime, fields.endTime]) {
      if (!input) continue;
      if (on && openTimeInput === input) closeTimeList(input); // its row is about to hide
      input.parentNode.hidden = on;
      input.disabled = on;
      if (on) input.setAttribute('disabled', '');
      else if (typeof input.removeAttribute === 'function') input.removeAttribute('disabled');
    }
    // §4.4: an all-day event has no time to be ambiguous about — the DST note follows the switch.
    refreshDstNote();
    // §6.2.1: the duration readout follows the switch too (whole days, not hours).
    refreshDurationNote();
    // Plan §6.1/T-12: an all-day event has no times, so it has no item zone either — the link
    // row and its helper follow the switch, live.
    if (fields.zoneRow) fields.zoneRow.hidden = on;
    refreshZoneHelper();
  }

  // --- §6.2.1: duration preservation and the schedule readout -----------------------------------

  /** The start as one civil string (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`), or null when unusable. */
  function combineStart() {
    const date = fields.startDate?.value ?? '';
    if (!isValidCivilDate(date)) return null;
    if (fields.allDay?.checked === true) return date;
    const time = fields.startTime?.value ?? '';
    return time ? `${date}T${time}` : date;
  }

  function combineEnd() {
    const date = fields.endDate?.value ?? '';
    if (!isValidCivilDate(date)) return null;
    if (fields.allDay?.checked === true) return date;
    const time = fields.endTime?.value ?? '';
    return time ? `${date}T${time}` : date;
  }

  /**
   * §6.2.1: "When the start date or time changes, move the end by the same amount to preserve
   * duration, including after a manual end edit." The end is shifted by the start's delta, so
   * the duration is whatever the fields currently hold — a manual end edit redefines it, and the
   * next start change preserves the new one. Civil arithmetic only (dates.js): no Date is stored,
   * no zone conversion happens here.
   *
   * Incomplete input is never fabricated (Pantera review, read-only round):
   * - a cleared or half-typed start neither shifts the end nor stays an anchor — the delta is
   *   re-seeded on every change, so a later start edit can never be measured against a start the
   *   user already cleared (a stale anchor would fabricate a delta across the gap);
   * - an incomplete end (empty time, invalid date) is left exactly as the user left it — no
   *   '00:00' stand-in is written back into a field they emptied.
   */
  function preserveDuration() {
    const next = combineStart();
    const prev = lastStart;
    lastStart = next; // always re-seed: an incomplete start must not anchor a later delta
    if (fields.allDay?.checked === true) {
      // An all-day event spans whole days: shift the end date by the same days, time untouched.
      if (!next || !prev) return;
      const delta = dayOrdinal(next.slice(0, 10)) - dayOrdinal(prev.slice(0, 10));
      if (delta !== 0 && isValidCivilDate(fields.endDate?.value ?? '')) {
        fields.endDate.value = addDays(fields.endDate.value, delta);
      }
      return;
    }
    // Preservation needs two complete starts; across a cleared one there is no "same amount".
    if (!next || !next.includes('T') || !prev || !prev.includes('T') || next === prev) return;
    const delta = minutesBetween(prev, next); // both carry 'T' and a validated date (guards above)
    if (delta === 0) return;
    // Never fabricate an end the user has not completed: an empty or invalid end time stops the
    // shift entirely, date included — half-shifting an incomplete end invents data either way.
    const endTime = fields.endTime?.value ?? '';
    if (!isValidCivilDate(fields.endDate?.value ?? '') || !isValidTime(endTime)) return;
    const shifted = shiftCivil(`${fields.endDate.value}T${endTime}`, delta);
    fields.endDate.value = shifted.slice(0, 10);
    fields.endTime.value = shifted.slice(11, 16);
  }

  function onScheduleStartChange() {
    preserveDuration();
    refreshDurationNote();
  }

  // ---- Item time zone (plan §6.1/§6.6) -----------------------------------------------------

  /** The zone the form's civil values are read in: the picker's working copy, else the draft's. */
  function currentZone() {
    return draftZone ?? state?.draft?.zone ?? null;
  }

  /** The zone the calendar displays times in — the item page never edits it. */
  function displayZone() {
    return state?.displayZone ?? state?.settings?.timezone ?? null;
  }

  /**
   * T-13: when the item's zone differs from the calendar's, say so and project the wall clock
   * into the display zone — the item keeps its civil times, only the instants move with the
   * zone (plan O-4). Hidden whenever the zones agree, the item is all-day, or the values do
   * not resolve yet; an unresolvable zone is a validation matter (mutate's `zone` field), not
   * a note.
   */
  function refreshZoneHelper() {
    const helper = fields?.zoneHelper;
    if (!helper) return;
    const zone = currentZone();
    const shown = displayZone();
    const hide = () => { helper.hidden = true; helper.textContent = ''; };
    if (!zone || !shown || zone === shown) return hide();
    try {
      if (currentKind() === 'task') {
        const date = fields.dueDate?.value ?? '';
        const time = fields.dueTime?.value ?? '';
        if (!isValidCivilDate(date) || !isValidTime(time)) return hide();
        const { epochMs } = civilToInstant(date, time, zone);
        const civ = utcToCivil(epochMs, shown);
        helper.textContent = `Shows as ${dateWithWeekday(civ.slice(0, 10))} · ${formatTime(civ.slice(11, 16))} in ${shown}`;
        helper.hidden = false;
        return;
      }
      if (fields.allDay?.checked === true) return hide();
      const start = combineStart();
      const end = combineEnd();
      if (!start?.includes('T') || !end?.includes('T')) return hide();
      const { startMs, endMs } = civilSpanToInstants(start, end, zone);
      const a = utcToCivil(startMs, shown);
      const b = utcToCivil(endMs, shown);
      helper.textContent = `Shows as ${dateWithWeekday(a.slice(0, 10))} · ${formatTime(a.slice(11, 16))} – ${formatTime(b.slice(11, 16))} in ${shown}`;
      helper.hidden = false;
    } catch {
      hide();
    }
  }

  /** The zone link's label + helper, kept in step with the working zone and the schedule. */
  function refreshZoneRow() {
    if (!fields?.zoneLink) return;
    clear(fields.zoneLink);
    fields.zoneLink.append(
      el('span', { class: 'ntcal-sheet-zone-name', text: currentZone() || 'Choose a time zone…' }),
    );
    refreshZoneHelper();
  }

  /** T-12: the item's own zone, as a link under the schedule — timed events and timed tasks. */
  function buildZoneRow() {
    const linkId = scopedId('ntcal-sheet-zone-link');
    const labelId = `${linkId}-label`;
    fields.zoneLink = el('button', {
      type: 'button',
      class: 'ntcal-btn ntcal-sheet-zone-link',
      id: linkId,
      'aria-labelledby': labelId,
      onClick: openZonePage,
    });
    fields.zoneHelper = el('p', { class: 'ntcal-sheet-zone-helper', role: 'status' });
    fields.zoneHelper.hidden = true;
    fields.zoneRow = el('div', { class: 'ntcal-field ntcal-sheet-zone-field' }, [
      el('span', { class: 'ntcal-field-label', id: labelId, text: 'Time zone' }),
      fields.zoneLink,
      fields.zoneHelper,
    ]);
    refreshZoneRow();
    return fields.zoneRow;
  }

  /** The zone sub-form (plan §6.6): a page inside this sheet, never a nested dialog (§11.4#21). */
  function buildZoneSection() {
    const chooser = buildZoneChooser({
      current: currentZone(),
      idPrefix: scopedId('ntcal-sheet-zone'),
      searchLabel: 'Search time zones',
      // Picking IS the decision on the item page (unlike the calendar-zone sheet, whose Save
      // commits): the wall clock never moves — only the zone the civil times are read in.
      onPick: (zone) => {
        draftZone = zone;
        refreshZoneRow();
        closeZonePage();
      },
    });
    fields.zoneChooser = chooser;
    fields.zoneSection = el('div', { class: 'ntcal-sheet-zonepage' }, [
      el('h4', { class: 'ntcal-sheet-heading', text: 'Time zone' }),
      el('p', { class: 'ntcal-sheet-zone-hint', text: 'The item keeps its wall clock; its times are read in the zone you pick.' }),
      chooser.root,
      el('div', { class: 'ntcal-sheet-subactions' }, [
        el('button', { type: 'button', class: 'ntcal-btn', text: 'Back', onClick: closeZonePage }),
      ]),
    ]);
    fields.zoneSection.hidden = true;
    return fields.zoneSection;
  }

  function openZonePage() {
    if (!state || state.readOnly || !fields.zoneSection) return;
    // Re-seed the working copy on every open: a dismissed page must not keep a half-typed
    // search or a choice that Back abandoned.
    fields.zoneChooser.setValue(currentZone());
    fields.zoneChooser.search.value = '';
    fields.zoneChooser.render();
    showPage('zone');
    fields.zoneChooser.focus();
  }

  function closeZonePage() {
    if (!state) return;
    showPage('item');
    if (fields.zoneLink && !fields.zoneLink.disabled) focusNode(fields.zoneLink);
  }

  /** The calculated duration and the item's zone (§6.2.1, plan §6.1), live under the schedule. */
  function refreshDurationNote() {
    const note = fields?.durationNote;
    if (!note) return;
    const zone = currentZone() ?? state?.settings?.timezone ?? '';
    const suffix = zone ? ` · ${zone}` : '';
    const hide = () => { note.hidden = true; note.textContent = ''; };
    if (fields.allDay?.checked === true) {
      const start = fields.startDate?.value ?? '';
      const end = fields.endDate?.value ?? '';
      if (!isValidCivilDate(start) || !isValidCivilDate(end)) return hide();
      const days = dayOrdinal(end) - dayOrdinal(start) + 1; // an all-day end date is inclusive
      note.textContent = days > 1 ? `${days} days${suffix}` : `All day${suffix}`;
      note.hidden = false;
      return;
    }
    const start = combineStart();
    const end = combineEnd();
    if (!start || !end || !start.includes('T') || !end.includes('T')) return hide();
    const minutes = minutesBetween(start, end);
    if (minutes < 0) return hide(); // end ≤ start is §6.3's message, not a readout
    note.textContent = `${duration(minutes)}${suffix}`;
    note.hidden = false;
  }

  /**
   * §4.4 gap/fold, the sheet half (review #16): the civil start on screen does not exist (gap —
   * or an unreachable date) or exists twice (fold) in the document zone. The model resolves those
   * silently when it renders; the sheet states it, because the rendered time and the field value
   * differ. A hand-entered time is the other §4.4 story — rejected inline on save, never shifted —
   * so the note describes an existing item's start only (`mode === 'edit'`).
   */
  function refreshDstNote() {
    const note = fields?.dstNote;
    if (!note) return;
    const msg = dstNoteForForm();
    // §10.5 (spec line 1103): a role="status" notice is unhidden *before* its content is
    // inserted, and is only mutated when the notice actually changes — never re-written unchanged.
    if (msg) {
      note.hidden = false;
      if (note.textContent !== msg) note.textContent = msg;
    } else if (!note.hidden || note.textContent !== '') {
      note.textContent = '';
      note.hidden = true;
    }
  }

  function dstNoteForForm() {
    if (state.mode !== 'edit') return null;
    // Plan §6.1: the gap lives in the ITEM's zone — the one the form's civil values are read
    // in (mutate.js validates against the same zone). The document zone is only the fallback
    // for a draft that carries none.
    const zone = currentZone() ?? state.settings?.timezone;
    if (!zone) return null;
    if (currentKind() === 'task') {
      const date = fields.dueDate?.value ?? '';
      const time = fields.dueTime?.value ?? '';
      return time && isValidCivilDate(date) ? dstNotice(zone, date, time) : null;
    }
    if (fields.allDay?.checked === true) return null;
    const date = fields.startDate?.value ?? '';
    const time = fields.startTime?.value ?? '';
    return time && isValidCivilDate(date) ? dstNotice(zone, date, time) : null;
  }

  function dstNotice(zone, date, time) {
    let conv;
    try {
      conv = civilToInstant(date, time, zone);
    } catch {
      return null; // an unusable zone or value is a validation matter (§7.4), not a DST note
    }
    if (conv.disambiguation === 'gap' || conv.disambiguation === 'unreachable') {
      // Mirrors model.js: the shift moves the start forward by the gap length (A-3).
      const resolved = instantToCivil(conv.epochMs, zone);
      const delta = minutesBetween(`${date}T${time}`, `${resolved.date}T${resolved.time}`);
      return `Shifted forward ${duration(delta)} — this hour does not exist that day.`;
    }
    if (conv.disambiguation === 'fold') {
      return `${formatTime(time, state.locale)} occurs twice that day; showing the first.`;
    }
    return null;
  }

  // --- category sub-forms (§10.7 A-49, §11.4#21) -----------------------------------------------

  /** The list the selects and the manage page render from: the working copy while managing. */
  function categoryList() {
    return manageCats ?? state?.categories ?? [];
  }

  /**
   * (Re)fill the item form's category select. The two command options (§10.7 A-49) ride at the
   * end, on a writable sheet only; a staged "New category…" replaces the plain command with
   * "<name> (new)" so the save knows what to create. The selection is preserved across the refill
   * — the sub-forms never disturb the item's real choice.
   */
  function refreshCategoryOptions() {
    const select = fields?.category;
    if (!select || !state) return;
    // Never read the selection back from `select.value` here: at build time this <select> still
    // has no <option> children, and a browser ignores `select.value = 'c_x'` until an option with
    // that value exists — it stays ''. Reading it would make `wanted` '' and silently reset every
    // item to "No category" on open, stripping the category on the next save. `categorySelection`
    // is the item's real selection and survives the rebuild (fake-dom.js does not model this, so
    // only the browser smoke check sees it).
    const options = [
      { value: '', label: 'No category' },
      ...categoryList().map((c) => ({ value: c.id, label: c.name })),
    ];
    if (!state.readOnly) {
      options.push(pendingNewCategory
        ? { value: NEW_CATEGORY, label: `${pendingNewCategory.name || 'New category'} (new)` }
        : { value: NEW_CATEGORY, label: 'New category…' });
      options.push({ value: MANAGE_CATEGORIES, label: 'Manage categories…' });
    }
    clear(select);
    for (const o of options) select.appendChild(el('option', { value: o.value, text: o.label }));
    const wanted = pendingNewCategory ? NEW_CATEGORY : categorySelection;
    if (options.some((o) => o.value === wanted)) select.value = wanted;
    else { select.value = ''; categorySelection = ''; }
  }

  /**
   * The command options are commands: put the selection back to the item's real category, then
   * open the sub-form — inside this sheet, never a second dialog (§11.4#21).
   */
  function onCategoryChange() {
    if (!state) return;
    const value = fields.category.value;
    if (value === NEW_CATEGORY || value === MANAGE_CATEGORIES) {
      fields.category.value = categorySelection || '';
      if (value === NEW_CATEGORY) openNewCategoryPage();
      else openManagePage();
      return;
    }
    pendingNewCategory = null;
    categorySelection = value;
    refreshCategoryOptions();
    refreshCategoryTint();
  }

  /**
   * §6.2.1: the category select wears a faint tint of the *selected category's* own color — the
   * tint follows the category, never the item's color override (a custom swatch must not imply the
   * category changed), and falls back to the neutral surface when the category has no color.
   * grid.css's `[data-color] { --c }` supplies the color; sheet.css mixes it into the surface.
   */
  function refreshCategoryTint() {
    const select = fields?.category;
    if (!select) return;
    const cat = categoryList().find((c) => c.id === categorySelection);
    const color = cat?.color ?? '';
    if (color) select.setAttribute('data-color', color);
    else if (typeof select.removeAttribute === 'function') select.removeAttribute('data-color');
  }

  function buildNewCategorySection() {
    fields.newName = textInput(pendingNewCategory?.name ?? '', {
      class: 'ntcal-input', 'aria-label': 'New category name', autocomplete: 'off',
    });
    fields.newColor = buildSwatches(COLOR_OPTIONS, pendingNewCategory?.color ?? '', 'ntcal-sheet-newcatcolor');
    fields.newcatSection = el('div', { class: 'ntcal-sheet-newcat' }, [
      el('h4', { class: 'ntcal-sheet-subhead', text: 'New category' }),
      field('Name', fields.newName, 'ntcal-sheet-newcat-name'),
      swatchField('Color', fields.newColor, 'ntcal-sheet-newcatcolor'),
      el('div', { class: 'ntcal-sheet-subactions' }, [
        el('button', { type: 'button', class: 'ntcal-btn ntcal-btn--primary ntcal-sheet-newcat-add', text: 'Add category', onClick: confirmNewCategory }),
        el('button', { type: 'button', class: 'ntcal-btn', text: 'Back', onClick: cancelNewCategoryPage }),
      ]),
    ]);
    return fields.newcatSection;
  }

  function buildManageSection() {
    fields.manageList = el('ul', { class: 'ntcal-sheet-catlist', 'aria-label': 'Categories' });
    // The edit panel reuses the category sheet's own field name (`name`), so a validation error
    // from the host focuses and marks the right input through the existing machinery.
    fields.name = textInput('', { class: 'ntcal-input', 'aria-label': 'Category name' });
    fields.manageColor = buildSwatches(COLOR_OPTIONS, '', 'ntcal-sheet-managecolor');
    fields.catEditPanel = el('div', { class: 'ntcal-sheet-catedit' }, [
      field('Name', fields.name, 'ntcal-sheet-manage-name'),
      swatchField('Color', fields.manageColor, 'ntcal-sheet-managecolor'),
      el('div', { class: 'ntcal-sheet-subactions' }, [
        el('button', { type: 'button', class: 'ntcal-btn ntcal-btn--primary ntcal-sheet-manage-save', text: 'Save category', onClick: saveManagedCategory }),
        el('button', { type: 'button', class: 'ntcal-btn', text: 'Back', onClick: cancelManageEdit }),
      ]),
    ]);
    // Add lives on the manage list page (hidden while the edit panel is open — the panel carries
    // its own Save/Back), and reuses the panel itself with no target id: Save creates.
    fields.manageAddRow = el('div', { class: 'ntcal-sheet-subactions ntcal-sheet-manage-addrow' }, [
      el('button', {
        type: 'button', class: 'ntcal-btn ntcal-sheet-manage-add',
        onClick: openManageAdd,
      }, [
        // The + is decoration only (aria-hidden): the accessible name stays the button's text.
        el('span', { class: 'ntcal-sheet-manage-add-icon', 'aria-hidden': 'true', text: '+' }),
        'New category…',
      ]),
    ]);
    // The manager's own Done: its accessible name distinguishes it from the outer sheet's
    // Cancel/Close (the visible text stays "Done", which the name contains), and it sits in a
    // row of its own at the bottom left of the manage content (sheet.css manage-actions).
    fields.manageDone = el('button', {
      type: 'button', class: 'ntcal-btn ntcal-sheet-manage-done', text: 'Done',
      'aria-label': 'Done — close manage categories',
      onClick: closeManagePage,
    });
    fields.manageActions = el('div', { class: 'ntcal-sheet-manage-actions' }, [fields.manageDone]);
    fields.manageSection = el('div', { class: 'ntcal-sheet-manage' }, [
      el('h4', { class: 'ntcal-sheet-subhead', text: 'Manage categories' }),
      fields.manageList,
      fields.manageAddRow,
      fields.catEditPanel,
      fields.manageActions,
    ]);
    return fields.manageSection;
  }

  function renderManageList() {
    const list = fields?.manageList;
    if (!list) return;
    clear(list);
    for (const c of categoryList()) {
      const row = el('li', { class: 'ntcal-sheet-catrow', dataset: { catId: c.id } });
      if (confirmingCat === c.id) {
        // A-50: deleting is two-step, and the confirm names the category *and* states how many
        // items it leaves behind. `categoryUsage` comes from the host (index.js), which owns the
        // document; items keep their old categoryId and render as uncategorized, so they are not
        // modified — only counted.
        const affected = handlers.categoryUsage?.(c.id) ?? 0;
        const note = affected === 0
          ? 'No items use this category.'
          : affected === 1
            ? '1 item will have no category.'
            : `${affected} items will have no category.`;
        row.append(
          el('span', { class: 'ntcal-sheet-catname', text: `Delete "${c.name}"? ${note}` }),
          el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-cat-confirm', text: 'Confirm delete', onClick: () => deleteManagedCategory(c.id) }),
          el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-cat-keep', text: 'Keep', onClick: () => { confirmingCat = null; renderManageList(); focusNode(fields.manageDone); } }),
        );
      } else {
        // The colour shows as a decorative dot BEFORE the name (aria-hidden), tinted through the
        // palette tokens — `data-color` on the dot feeds `--c` from grid.css, so no raw colour
        // value is ever inlined. An unknown/absent colour renders the same hollow neutral dot.
        // The colour word is not lost to assistive tech: it rides along as visually hidden text.
        const colorKey = PALETTE.some((p) => p.key === c.color) ? c.color : null;
        row.append(
          el('span', {
            class: 'ntcal-sheet-catdot', 'aria-hidden': 'true',
            ...(colorKey ? { dataset: { color: colorKey } } : {}),
          }),
          el('span', { class: 'ntcal-sheet-catname' }, [
            c.name,
            el('span', { class: 'ntcal-sheet-vh', text: colorKey ? ` (${colorKey})` : '' }),
          ]),
          el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-cat-rename', text: 'Rename', onClick: () => openManageEdit(c.id) }),
          el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-cat-delete', text: 'Delete', onClick: () => {
            confirmingCat = c.id;
            renderManageList();
            focusNode(descendants(list).find((n) => n.classList.contains('ntcal-sheet-cat-confirm')) ?? null);
          } }),
        );
      }
      list.appendChild(row);
    }
  }

  /** Switch the visible page. The item's fields stay in the DOM — hidden — so nothing typed is lost. */
  function showPage(next) {
    page = next;
    if (!fields) return;
    fields.itemWrap.hidden = next !== 'item';
    if (fields.newcatSection) fields.newcatSection.hidden = next !== 'newcat';
    if (fields.manageSection) fields.manageSection.hidden = next !== 'manage' && next !== 'catedit';
    if (fields.manageList) fields.manageList.hidden = next !== 'manage';
    if (fields.manageAddRow) fields.manageAddRow.hidden = next === 'catedit';
    if (fields.catEditPanel) fields.catEditPanel.hidden = next !== 'catedit';
    if (fields.zoneSection) fields.zoneSection.hidden = next !== 'zone';
    refreshCategoryOptions();
    refreshFooter();
  }

  function openNewCategoryPage() {
    if (!state || state.readOnly) return;
    fields.newName.value = pendingNewCategory?.name ?? '';
    setSwatchValue(fields.newColor, pendingNewCategory?.color ?? '');
    showPage('newcat');
    focusNode(fields.newName);
  }

  /** Stage the new category; it rides with the save (readDraft → `newCategory`), one commit (A-49). */
  function confirmNewCategory() {
    if (!state || state.readOnly) return;
    pendingNewCategory = { name: fields.newName.value.trim(), color: swatchValue(fields.newColor) || null };
    showPage('item');
    focusNode(fields.category);
  }

  function cancelNewCategoryPage() {
    if (!state || state.readOnly) return;
    showPage('item');
    focusNode(fields.category);
  }

  function openManagePage() {
    if (!state || state.readOnly) return;
    if (!manageCats) manageCats = (state.categories ?? []).map((c) => ({ ...c }));
    editingCat = null;
    managingAdd = false;
    confirmingCat = null;
    renderManageList();
    showPage('manage');
    focusNode(descendants(fields.manageSection).find((n) => n.tagName === 'BUTTON' && n !== fields.manageDone) ?? fields.manageDone);
  }

  function closeManagePage() {
    if (!state || state.readOnly) return;
    editingCat = null;
    managingAdd = false;
    confirmingCat = null;
    showPage('item');
    focusNode(fields.category);
  }

  function openManageEdit(id) {
    if (!state || state.readOnly) return;
    const cat = categoryList().find((c) => c.id === id);
    if (!cat) return;
    editingCat = id;
    managingAdd = false;
    confirmingCat = null;
    renderManageList();
    fields.name.value = cat.name;
    setSwatchValue(fields.manageColor, cat.color ?? '');
    showPage('catedit');
    focusNode(fields.name);
  }

  /**
   * The manage list's add: the same edit panel, but blank and with no target id — Save creates
   * through the host's category path, committing exactly once like Rename/Delete do.
   */
  function openManageAdd() {
    if (!state || state.readOnly) return;
    managingAdd = true;
    editingCat = null;
    confirmingCat = null;
    renderManageList();
    fields.name.value = '';
    setSwatchValue(fields.manageColor, '');
    showPage('catedit');
    focusNode(fields.name);
  }

  function cancelManageEdit() {
    if (!state || state.readOnly) return;
    editingCat = null;
    managingAdd = false;
    showPage('manage');
    focusNode(fields.manageDone);
  }

  /** Rename/recolour/create through the host's category path — the same handler the category sheet uses. */
  function saveManagedCategory() {
    if (!state || state.readOnly || (!editingCat && !managingAdd)) return;
    const draft = { id: editingCat ?? null, name: fields.name.value.trim(), color: swatchValue(fields.manageColor) || null };
    const result = handlers.onSave ? handlers.onSave(draft, { mode: 'category', draft }) : { ok: true };
    if (result && result.ok === false) {
      state.errors = result.errors ?? [];
      state.warnings = [];
      refreshErrors();
      focusField('name');
      return;
    }
    state.errors = [];
    state.warnings = [];
    refreshErrors();
    const cat = editingCat ? categoryList().find((c) => c.id === editingCat) : null;
    if (cat) {
      cat.name = draft.name;
      cat.color = draft.color;
    } else if (managingAdd && result && result.category) {
      // The host hands back the created category so the list row, the item select and the
      // usage counts all key on its real id.
      manageCats = [...categoryList(), { ...result.category }];
    }
    managingAdd = false;
    editingCat = null;
    renderManageList();
    showPage('manage');
    focusNode(fields.manageDone);
  }

  /** A-50: the host's removeCategory keeps every item's old categoryId; the list and select follow. */
  function deleteManagedCategory(id) {
    if (!state || state.readOnly) return;
    const result = handlers.onDelete ? handlers.onDelete({ mode: 'category', draft: { id } }, 'series') : { ok: true };
    if (result && result.ok === false) {
      state.errors = result.errors ?? [];
      refreshErrors();
      confirmingCat = null;
      renderManageList();
      focusNode(fields.manageDone);
      return;
    }
    manageCats = categoryList().filter((c) => c.id !== id);
    if (categorySelection === id) categorySelection = '';
    confirmingCat = null;
    renderManageList();
    refreshCategoryOptions();
    focusNode(fields.manageDone);
  }

  // --- reading the form ----------------------------------------------------------------------

  function readRecurrence() {
    return fields.repeat ? fields.repeat.read() : null;
  }

  function readDraft() {
    const draft = { ...state.draft };

    if (state.mode === 'category') {
      draft.name = fields.name.value.trim();
      draft.color = swatchValue(fields.color) || null;
      return draft;
    }

    if (state.mode === 'zone') {
      // The calendar-zone sheet has no item fields: its whole draft is the zone (plan §6.6).
      return { zone: currentZone() ?? null };
    }

    draft.title = fields.title.value;
    draft.description = fields.description.value;
    const loc = fields.location ? fields.location.value.trim() : '';
    if (loc || state.draft?.location) draft.location = loc;
    else delete draft.location;
    const urlVal = fields.url ? fields.url.value.trim() : '';
    if (urlVal || state.draft?.url) draft.url = urlVal;
    else delete draft.url;
    if (fields.status) {
      const st = fields.status.value;
      if (st || state.draft?.status) draft.status = st;
      else delete draft.status;
    }
    if (fields.transp) {
      const tr = fields.transp.value;
      if (tr || state.draft?.transp) draft.transp = tr;
      else delete draft.transp;
    }
    if (fields.readReminders) {
      const rems = fields.readReminders();
      if (rems.length > 0 || (Array.isArray(state.draft?.reminders) && state.draft.reminders.length > 0)) {
        draft.reminders = rems;
      } else {
        delete draft.reminders;
      }
    }
    // §10.7 A-49: a staged "New category…" rides with the save as `newCategory`; the host creates
    // it and resolves the id, so creation and assignment coalesce into ONE commit. The key is
    // absent — not null — whenever nothing is staged, so the dirty check sees no phantom change.
    const catValue = fields.category.value;
    if (catValue === NEW_CATEGORY && pendingNewCategory) {
      draft.newCategory = { ...pendingNewCategory };
      draft.categoryId = null;
    } else {
      delete draft.newCategory;
      draft.categoryId = catValue === MANAGE_CATEGORIES ? (categorySelection || null) : (catValue || null);
    }
    draft.color = swatchValue(fields.color) || null;
    // Plan §6.1: the form's civil values are read in the ITEM's zone; the picker's working copy
    // is what gets stored. Unchanged, this is the draft's own zone — no phantom diff. A draft
    // that never had one and whose picker was untouched grows no `zone: null` key either.
    const zone = currentZone();
    if (zone) draft.zone = zone;

    // Native date/time inputs: `.value` is the civil string; trim first, then slice defensively
    // (date 10, time 5 — a `HH:MM:SS` value reads back 8 chars). A cleared input reads as '' and
    // stays ''.
    if (draft.kind === 'task') {
      draft.dueDate = fields.dueDate.value.trim().slice(0, 10);
      draft.dueTime = fields.dueTime.value.trim().slice(0, 5) || null;
      // A hidden (recurring) task has no sheet-level completion (§7.5): leave the draft's own
      // value alone, exactly as when the checkbox was not rendered at all.
      if (fields.done && !fields.doneRow?.hidden) draft.done = fields.done.checked;
    } else {
      draft.allDay = fields.allDay.checked;
      const sd = fields.startDate.value.trim().slice(0, 10);
      const ed = fields.endDate.value.trim().slice(0, 10);
      draft.start = draft.allDay ? sd : `${sd}T${fields.startTime.value.trim().slice(0, 5)}`;
      draft.end = draft.allDay ? ed : `${ed}T${fields.endTime.value.trim().slice(0, 5)}`;
    }

    draft.recurrence = readRecurrence();
    const rdates = fields.repeat?.readRdates?.() ?? [];
    if (rdates.length > 0 || (Array.isArray(state.draft?.rdates) && state.draft.rdates.length > 0)) {
      draft.rdates = rdates;
    } else {
      delete draft.rdates;
    }
    return draft;
  }

  /** The normalized form state; both sides of the dirty check go through readDraft() (§6.2). */
  function snapshot() {
    try {
      return JSON.stringify(normalizeDraft(readDraft()));
    } catch {
      return '';
    }
  }

  // A read-only sheet has nothing to save, so it has nothing to lose: never prompt to discard.
  function isDirty() {
    if (!state || state.readOnly) return false;
    return snapshot() !== baseline;
  }

  // --- footer + errors -----------------------------------------------------------------------

  /**
   * Rebuild the footer, keeping focus alive across the rebuild (§6.2). The button the user just
   * activated (Delete arming the confirm step, Keep backing out, a failed Confirm delete) is
   * removed by `clear()` below; without this, focus would drop to the page, and Escape and the
   * Tab trap would go silent. When that happens, focus moves to the new primary control (Save,
   * else Cancel) or the first focusable control in the sheet — the same place `requestClose()`
   * and Keep-editing send it.
   */
  function refreshFooter() {
    const footer = footerEl;
    if (!footer) return;
    const hadFocus = activeElement();
    // In compact (§6.2) Delete lives in the body slot, not the footer — a focus on it counts
    // here too, so arming the confirm step moves focus to Keep instead of dropping it.
    const focusWasHere = Boolean(hadFocus && hadFocus.nodeType === 1)
      && (isInside(hadFocus, footer) || Boolean(deleteSlot && isInside(hadFocus, deleteSlot)));
    buildFooter();
    if (focusWasHere && !isInside(hadFocus, footer)) {
      const btns = descendants(footer).filter((n) => n.tagName === 'BUTTON');
      // `keepButton` is the safe escape hatch of a confirm step ("Keep" / "Keep editing") and has
      // neither the save nor the cancel class, so without it the fallback would land on
      // focusables()[0] — the Title input — when Delete swaps the footer.
      const primary = btns.find((n) => n.classList.contains('ntcal-sheet-save'))
        ?? keepButton
        ?? btns.find((n) => n.classList.contains('ntcal-sheet-cancel'));
      focusNode(primary ?? focusables()[0] ?? null);
    }
  }

  function buildFooter() {
    const footer = footerEl;
    keepButton = null;
    clear(footer);
    // §6.2: the body's Delete slot exists only in compact, only on the item page of an existing
    // editable item, and only while no prompt owns the action row (the confirm/discard step
    // replaces the whole bar, the slot included). clear() first: the slot never holds two Deletes.
    if (deleteSlot) {
      deleteSlot.hidden = !layoutCompact || prompt !== null || Boolean(state.readOnly)
        || page !== 'item' || !state.draft.id;
      clear(deleteSlot);
    }

    if (prompt === 'discard') {
      keepButton = el('button', {
        type: 'button', class: 'ntcal-btn ntcal-sheet-keep', text: 'Keep editing',
        onClick: () => { prompt = null; refreshFooter(); focusFirst(); },
      });
      footer.append(
        el('span', { class: 'ntcal-sheet-prompt', text: 'Discard changes?' }),
        el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-discard', text: 'Discard', onClick: closeNow }),
        keepButton,
      );
      return;
    }

    if (prompt === 'delete') {
      keepButton = el('button', {
        type: 'button', class: 'ntcal-btn ntcal-sheet-keep', text: 'Keep',
        onClick: () => { prompt = null; refreshFooter(); },
      });
      // The confirm names the scope it will act on (§7.4): the two-step delete never leaves the
      // user guessing whether one occurrence or the whole series is about to go. It reads the
      // *effective* scope, so a chooser hidden by Repeats-off never promises an occurrence delete
      // that doDelete() will not perform.
      const scope = effectiveScope();
      const confirmText = state.mode === 'category' ? 'Confirm delete?'
        : scope === 'occurrence' ? 'Confirm delete this occurrence?'
        : (state.draft?.recurrence || state.draft?.rdates?.length > 0) ? 'Confirm delete all occurrences?'
        : 'Confirm delete?';
      footer.append(
        el('span', { class: 'ntcal-sheet-prompt', text: confirmText }),
        el('button', { type: 'button', class: 'ntcal-btn ntcal-sheet-delete-confirm', text: 'Confirm delete', onClick: doDelete }),
        keepButton,
      );
      return;
    }

    const readOnly = Boolean(state.readOnly);
    // Delete / Revert / Save act on the *item*; while a category sub-form is open they would act
    // on something the user is not looking at, so the footer narrows to Cancel there.
    if (!readOnly && page === 'item' && state.draft.id) {
      const scope = effectiveScope();
      const label = state.mode === 'category' ? 'Delete category'
        : scope === 'occurrence' ? 'Delete this occurrence'
        : ((state.draft.recurrence || state.draft.rdates?.length > 0) ? 'Delete every occurrence' : 'Delete');
      const deleteBtn = el('button', {
        type: 'button', class: 'ntcal-btn ntcal-sheet-delete', text: label,
        onClick: () => { prompt = 'delete'; refreshFooter(); },
      });
      // §6.2 compact: Delete leaves the top bar for the scrollable body — a muted destructive
      // action under the form. Wide: it leads the footer row. Never both: one button, one home.
      if (layoutCompact && deleteSlot) deleteSlot.append(deleteBtn);
      else footer.append(deleteBtn);
    }
    if (state.overridden && !readOnly && page === 'item') {
      footer.append(el('button', {
        type: 'button', class: 'ntcal-btn ntcal-sheet-revert', text: 'Revert this occurrence',
        onClick: doRevert,
      }));
    }
    footer.append(el('button', {
      type: 'button', class: 'ntcal-btn ntcal-sheet-cancel', text: readOnly ? 'Close' : 'Cancel',
      onClick: requestClose,
    }));
    if (!readOnly && page === 'item') {
      footer.append(el('button', {
        type: 'button', class: 'ntcal-btn ntcal-btn--primary ntcal-sheet-save', text: 'Save',
        onClick: save,
      }));
    }
  }

  function refreshErrors() {
    const box = errorsEl;
    if (!box) return;
    clear(box);
    for (const e of state.errors ?? []) {
      const node = el('p', { class: 'ntcal-error', text: e.message, dataset: { field: e.field ?? '' } });
      box.append(node);
      if (e.suggest) {
        // A suggestion may name its own label; the DST gap fixes are times.
        const label = e.suggest.label ?? 'Use the suggested time';
        box.append(el('button', {
          type: 'button', class: 'ntcal-btn ntcal-sheet-suggest', text: label,
          onClick: () => acceptSuggestion(e),
        }));
      }
    }
    for (const w of state.warnings ?? []) {
      box.append(el('p', { class: 'ntcal-warning', text: w.message, dataset: { field: w.field ?? '' } }));
      if (w.suggest) {
        box.append(el('button', {
          type: 'button', class: 'ntcal-btn ntcal-sheet-suggest', text: w.suggest.label ?? 'Use the suggested time',
          onClick: () => acceptSuggestion(w),
        }));
      }
    }
    refreshInvalid();
  }

  /**
   * §6.3: the offending input carries `aria-invalid="true"`; once its error is gone (a fixed
   * field, an accepted suggestion, a kind switch) the mark flips to "false". Recomputed from
   * `state.errors` on every redraw of the error region, so the attribute can never drift from
   * the messages on screen.
   */
  function refreshInvalid() {
    if (!dialog) return;
    const bad = new Set();
    for (const e of state?.errors ?? []) {
      for (const node of inputsFor(e.field)) bad.add(node);
    }
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child.nodeType !== 1) continue;
        if (child.tagName === 'INPUT' || child.tagName === 'SELECT' || child.tagName === 'TEXTAREA') {
          if (bad.has(child)) child.setAttribute('aria-invalid', 'true');
          else if (child.getAttribute('aria-invalid') === 'true') child.setAttribute('aria-invalid', 'false');
        }
        walk(child);
      }
    };
    walk(dialog);
  }

  /** The sheet's real inputs for a validation `field` id, in focus order (§6.3, A-79). */
  function inputsFor(name) {
    if (!fields || !name) return [];
    const repeatInputs = fields.repeat?.inputsFor(name);
    if (repeatInputs) return repeatInputs;
    const keys = FIELD_INPUTS[name] ?? [name];
    return keys
      .map((key) => fields[key])
      .filter((node) => node && node.nodeType === 1 && NATIVE_CONTROLS.has(node.tagName));
  }

  /** Focus the first input behind a validation `field` id; false when none can take focus. */
  /**
   * §6.2.2: a validation error must never point at an invisible control. When the target sits
   * inside the collapsed "More Details" wrapper of a create sheet, reveal it first — the toggle
   * flips with it, exactly as a click would — so the focus ring and the aria-invalid mark land
   * on something the user can see.
   */
  function revealQuickDetails(node) {
    if (quickWrap && quickWrap.hidden && isInside(node, quickWrap)) {
      quickExpanded = true;
      quickWrap.hidden = false;
      quickToggle?.setAttribute('aria-expanded', 'true');
      if (quickToggle) quickToggle.textContent = 'Fewer details';
    }
  }

  function focusField(name) {
    const candidates = inputsFor(name);
    // Reveal FIRST: `focusable` skips hidden subtrees, so a candidate inside the collapsed
    // wrapper would be filtered out before it ever got the chance to be shown.
    for (const node of candidates) revealQuickDetails(node);
    const target = candidates.find(focusable);
    if (target) focusNode(target);
    return Boolean(target);
  }

  /**
   * Write a one-click `suggest` payload into the inputs it names (§6.3). A combined
   * `YYYY-MM-DDTHH:MM` for `start`/`end` splits at the `T`: the date half fills the date input and,
   * on a timed event, the time half fills the time input. On an all-day event the value is a bare
   * date, so the (unused) time input is left as it is. `also` lists further `{ field, value }`
   * pairs the same click writes — a DST-gap start carries its end along, so the span survives.
   */
  function applySuggestion({ field: name, value, also }) {
    for (const extra of Array.isArray(also) ? also : []) applySuggestion(extra);
    const text = String(value ?? '').trim();
    if (name === 'start' || name === 'end') {
      const [date, time = ''] = text.split('T');
      if (fields[`${name}Date`]) fields[`${name}Date`].value = date;
      const timeInput = fields[`${name}Time`];
      if (timeInput && time && !fields.allDay?.checked) timeInput.value = time.slice(0, 5);
      return;
    }
    const [input] = inputsFor(name);
    if (input) input.value = text;
  }

  /**
   * One-click accept (§6.3, A-79): fill the real inputs, drop the message that offered the value
   * and redraw the region — it cannot linger once its cause is fixed — then save, as the click
   * accepts the value the rejected save was waiting on. Focus goes to the filled input first, since
   * the clicked button has just been removed.
   */
  function acceptSuggestion(item) {
    if (!state || state.readOnly) return;
    applySuggestion(item.suggest);
    state.errors = (state.errors ?? []).filter((x) => x !== item);
    state.warnings = (state.warnings ?? []).filter((x) => x !== item);
    refreshErrors();
    focusField(item.suggest.field);
    save();
  }

  // --- actions -------------------------------------------------------------------------------

  /**
   * The scope Save/Delete actually act under (§6.2 scope choice): the choice means something only
   * while the item repeats — with no chooser on the sheet (a new item, a category) or with Repeats
   * switched off inside the sheet, the action is item-level and any stored choice is ignored.
   * `fields.scopeRow.hidden` is the live truth: refreshRepeatVisibility tracks the frequency.
   */
  function effectiveScope() {
    if (!fields?.scopeRow || fields.scopeRow.hidden) return 'series';
    return state.scope ?? 'series';
  }

  /**
   * The draft keys whose normalized value differs from the baseline captured when the sheet
   * opened — the dirty check's own comparison, per key. The host needs them for a series-level
   * save from an occurrence sheet: only the fields the user actually edited may cross over the
   * base item; the clicked occurrence's own date and override values must never (review HIGH-2).
   */
  function changedFields(draft) {
    let before = {};
    try { before = JSON.parse(baseline || '{}') ?? {}; } catch { before = {}; }
    const now = normalizeDraft(draft);
    const keys = new Set([...Object.keys(before), ...Object.keys(now)]);
    const changed = [];
    for (const key of keys) {
      if (JSON.stringify(before[key] ?? null) !== JSON.stringify(now[key] ?? null)) changed.push(key);
    }
    return changed;
  }

  // Every submit path — the Save button, Enter in a field (onKeyDown), a suggestion button — lands
  // here, and a read-only sheet returns before a draft is even built.
  function save() {
    if (state.readOnly) return;
    const draft = readDraft();
    // The scope choice rides along on the spec as `scope`; the host's save applies it — "All
    // occurrences" edits the series, "This occurrence" only that occurrence (§6.2).
    const result = handlers.onSave
      ? handlers.onSave(draft, { ...state, scope: effectiveScope(), changed: changedFields(draft) })
      : { ok: true };
    if (result && result.ok) {
      closeNow();
      return;
    }
    state.errors = result?.errors ?? [];
    state.warnings = result?.warnings ?? [];
    // A rejected new-category name belongs on the sub-form that collected it (§11.4#21): bring
    // that page back before the focus walk, so the message and the caret meet.
    if (state.errors.some((e) => e.field === 'newCategory')) openNewCategoryPage();
    refreshErrors();
    // §6.3: focus the first invalid field, through the field map — `start` is the date input of a
    // split pair, `recurrence.until` the Until input — never a combined control that is not there.
    // A field whose row is hidden (Repeat with `freq` off) cannot take focus; when no error can
    // be placed, land on the first visible control rather than dropping focus on the page.
    let placed = false;
    for (const e of state.errors) if (focusField(e.field)) { placed = true; break; }
    if (!placed) focusFirst();
  }

  function doDelete() {
    if (state.readOnly) return;
    const result = handlers.onDelete ? handlers.onDelete(state, effectiveScope()) : { ok: true };
    if (result && result.ok === false) {
      state.errors = result.errors ?? [];
      refreshErrors();
      prompt = null;
      refreshFooter();
      return;
    }
    closeNow();
  }

  function doRevert() {
    if (state.readOnly) return;
    const result = handlers.onRevert ? handlers.onRevert(state) : { ok: true };
    if (result && result.ok === false) {
      state.errors = result.errors ?? [];
      refreshErrors();
      return;
    }
    closeNow();
  }

  function requestClose() {
    if (isDirty()) {
      prompt = 'discard';
      refreshFooter();
      focusNode(keepButton);
      return;
    }
    closeNow();
  }

  // §6.2.1: prevent background calendar scrolling while the editor is open. The page body is
  // what scrolls under the fixed editor; the previous value is restored on close, so a host
  // that manages its own overflow is not clobbered.
  function lockBackground() {
    if (scrollLock || typeof document === 'undefined' || !document.body?.style) return;
    scrollLock = { body: document.body, prev: document.body.style.overflow ?? '' };
    document.body.style.overflow = 'hidden';
  }

  function unlockBackground() {
    if (!scrollLock) return;
    if (scrollLock.body.style) scrollLock.body.style.overflow = scrollLock.prev;
    scrollLock = null;
  }

  function closeNow() {
    const hadFocus = state?.returnFocus ?? null;
    const origin = openedFrom;
    unwireKeys();
    resetTimePickers(); // unwire the open pickers' document/window listeners before teardown
    resetSwatchPoppers();
    // Restore focus only if it is in the sheet being torn down, or already lost. A save that
    // focused the changed item (§6.2 commit model), or a host that moved focus itself, wins.
    const restore = !focusSettledOutside();
    unlockBackground();
    clear(mount);
    mount.hidden = true;
    dialog = null;
    titleEl = null;
    bodyEl = null;
    errorsEl = null;
    footerEl = null;
    headerEl = null;
    deleteSlot = null;
    keepButton = null;
    fields = null;
    kindRadios = null;
    openedFrom = null;
    state = null;
    prompt = null;
    handlers.onClose?.();
    if (restore) returnFocusTo(hadFocus, origin);
  }

  /**
   * §6.2 "focus returns to the originating element". `returnFocus` may be a node or a function; a
   * function is resolved *now* so the host can look the item up again after a save re-rendered
   * the view (the old node would be detached). Failing that, the element focused when the sheet
   * opened (a day cell, for a create) — if it is still on the page — and failing *that*, the
   * host's fallback (the grid's roving cell).
   */
  function returnFocusTo(target, origin) {
    if (typeof target === 'function') target();
    else if (attached(target)) focusNode(target);
    if (focusSettledOutside()) return;
    if (attached(origin)) { focusNode(origin); return; }
    handlers.fallbackFocus?.();
  }

  /** True when focus sits on a live element that is not part of this sheet. */
  function focusSettledOutside() {
    const active = activeElement();
    if (!active || active.nodeType !== 1 || isPageRoot(active)) return false;
    return !isInside(active, mount) && attached(active);
  }

  /** Still in the same tree as the sheet's layer — i.e. on the page, not left behind by a render. */
  function attached(node) {
    return Boolean(node && node.nodeType === 1 && typeof node.focus === 'function' && rootOf(node) === rootOf(mount));
  }

  // --- keyboard ------------------------------------------------------------------------------

  /**
   * The key listener lives while the sheet is open, on the mount root *and* on the document: a
   * click on the backdrop, a label, or a disabled control drops focus to the page (body), and a
   * keydown from there never bubbles through the dialog. Bound to the document (when it supports
   * listeners — the fake DOM does not), Escape and the Tab trap keep working from anywhere; the
   * marker keeps one keypress handled once when both listeners see the same event.
   */
  let keyHandler = null;

  function wireKeys() {
    if (keyHandler) return;
    keyHandler = (event) => {
      if (event.__ntcalSheetKey) return;
      event.__ntcalSheetKey = true;
      onKeyDown(event);
    };
    mount.addEventListener('keydown', keyHandler);
    if (typeof document !== 'undefined'
      && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', keyHandler);
    }
  }

  function unwireKeys() {
    if (!keyHandler) return;
    mount.removeEventListener('keydown', keyHandler);
    if (typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', keyHandler);
    }
    keyHandler = null;
  }

  function onKeyDown(event) {
    if (event.__ntcalTimeKey) return; // the open time picker consumed this key (§6.3)
    if (event.__ntcalSwatchKey) return; // the open color popover consumed this key (§6.2.1)
    if (event.__ntcalZoneKey) return; // the zone picker consumed this key (plan §6.6)

    if (event.key === 'Escape') {
      event.preventDefault();
      // §11.4#21: Escape pops the top sub-form first — the sheet is a stack of sub-forms inside
      // one instance, and the item draft underneath is never lost on the way out.
      if (page === 'newcat') { cancelNewCategoryPage(); return; }
      if (page === 'catedit') { cancelManageEdit(); return; }
      if (page === 'manage') { closeManagePage(); return; }
      requestClose();
      return;
    }
    if (event.key === 'Enter') {
      // Only a keypress that started inside the dialog submits — the listener now also sees keys
      // pressed on the page behind the modal, where Enter must never reach save().
      if (!dialog || !isInside(event.target, dialog)) return;
      const tag = event.target?.tagName;
      if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return;
      event.preventDefault();
      if (page === 'newcat') { confirmNewCategory(); return; }
      if (page === 'catedit') { saveManagedCategory(); return; }
      save();
      return;
    }
    if (event.key === 'Tab') {
      // §6.2 focus trap: the sheet owns Tab outright, so focus never leaves the dialog — not even
      // from a node that is off the ring (the dialog itself, a label, a control disabled while it
      // had focus), which used to be handed back to the browser's default Tab.
      event.preventDefault();
      const next = tabTarget(event.target, Boolean(event.shiftKey));
      if (next) focusNode(next);
    }
  }

  /** The next (or previous) stop on the ring from `from`, wrapping at both ends. */
  function tabTarget(from, backward) {
    const ring = focusables();
    if (!ring.length) return null;
    const index = ring.indexOf(from);
    const step = (i) => ring[(i + ring.length) % ring.length];
    if (index !== -1) return step(index + (backward ? -1 : 1));
    // Off the ring: move from where `from` sits in document order.
    const order = descendants(dialog);
    const at = order.indexOf(from);
    if (at === -1) return backward ? ring[ring.length - 1] : ring[0];
    let after = ring.findIndex((node) => order.indexOf(node) > at);
    if (after === -1) after = ring.length;
    return backward ? step(after - 1) : step(after);
  }

  // A real browser cannot focus a control hidden with `hidden` (the Repeat section hides its
  // interval/until inputs that way — the whole `.ntcal-field` row, not the input itself) or a
  // disabled one, and Tab already called `preventDefault()`, so listing such a control would
  // dead-end the ring. Skip those subtrees entirely — and check *ancestors* too, so an error on a
  // field whose row is hidden cannot focus an input the user cannot see.
  function focusable(child) {
    if (hiddenInSheet(child)) return false;
    return child.disabled !== true && child.getAttribute('disabled') === null;
  }

  /** True when the node or any ancestor up to (and including) the dialog is hidden from the user. */
  function hiddenInSheet(node) {
    for (let n = node; n; n = n.parentNode) {
      if (n.hidden === true || n.getAttribute?.('hidden') !== null) return true;
      if (n.style?.display === 'none') return true;
      if (n === dialog) return false;
    }
    // Reached the top of the tree without passing through the dialog: not on screen.
    return true;
  }

  function focusables() {
    const out = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child.nodeType !== 1 || !focusable(child)) continue;
        const tag = child.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') out.push(child);
        else walk(child);
      }
    };
    walk(dialog);
    // A radio group is one Tab stop, its checked radio — as in the browser (§6.1 kind chooser).
    const isRadio = (n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'radio';
    const checkedGroups = new Set(out.filter((n) => isRadio(n) && n.checked).map((n) => n.getAttribute('name')));
    return out.filter((n) => !isRadio(n) || n.checked || !checkedGroups.has(n.getAttribute('name')));
  }

  // A browser ignores focus() on a disabled control, so in a read-only sheet focus would stay
  // outside the dialog, where Escape never reaches onKeyDown. Fall back to the first control that
  // can take focus (Close) — and failing that, to the dialog itself (tabindex="-1", §6.5), so the
  // sheet always holds focus while it is open.
  function focusFirst() {
    const preferred = fields?.title ?? fields?.name;
    const target = preferred && focusable(preferred) ? preferred : focusables()[0];
    focusNode(target ?? dialog);
  }

  return {
    open(spec) {
      // Captured before the build moves focus into the dialog: the element that opened the sheet
      // (a day cell for a create — the host passes no `returnFocus` there) gets it back on close.
      const active = activeElement();
      openedFrom = active && !isInside(active, mount) ? active : null;
      state = {
        ...spec,
        scope: spec.scope ?? (spec.occurrenceKey && (spec.draft?.recurrence || spec.draft?.rdates?.length > 0) ? 'occurrence' : 'series'),
        errors: [],
        warnings: [],
      };
      prompt = null;
      kindStash = {};
      // §10.7 A-49: every open starts on the item page, with no staged category and no manage
      // working copy — the sheet never carries one draft's category state into the next. The zone
      // picker's working copy follows the same rule: seeded from THIS spec's draft, never the last
      // sheet's choice.
      page = 'item';
      draftZone = spec.draft?.zone ?? null;
      pendingNewCategory = null;
      manageCats = null;
      editingCat = null;
      confirmingCat = null;
      categorySelection = '';
      // §6.2.2: every open starts the quick-create collapse from scratch — an expansion chosen
      // for one sheet is never carried into the next.
      quickExpanded = false;
      build();
      // Only lock page body scrolling in compact full-screen mode (position: fixed). In wide mode
      // the sheet is positioned inside the calendar card, so locking body overflow traps the user
      // when the calendar is embedded in a scrollable page.
      if (layoutCompact) lockBackground();
      // After the build, through the same readDraft() the dirty check uses — never the raw
      // pre-build draft, whose key order, default interval and seconds the form does not echo.
      baseline = snapshot();
      // §6.2 mobile focus: the form takes focus only when the intent is to type — a NEW item
      // (A-10 "title focused"), or a new category, whose Name is typed immediately. Opening an
      // EXISTING item (a chip, band, block or agenda row) must not summon the on-screen keyboard
      // before the user has decided to edit, and must not cover the footer buttons: focus the
      // dialog itself instead (tabindex="-1", §6.5) — Escape and the Tab trap are bound to the
      // dialog and the document, so they keep working from there. The create test is the one the
      // Event/Task chooser uses in build(): a draft with no `id`. A read-only sheet keeps
      // focusFirst()'s existing fallback — its inputs are disabled, so focus lands on the first
      // live control (Close), or the dialog.
      if (state.readOnly || !state.draft?.id) focusFirst();
      else focusNode(dialog);
    },
    close: requestClose,
    closeNow,
    isOpen: () => state !== null,
    /**
     * §6.2 resize contract — the sheet's half. Re-measures the container and flips the layout
     * only when the 600px editor breakpoint is crossed; the form is never rebuilt, so the draft,
     * baseline, staged category, sub-form page and armed prompt all survive. The host owns the
     * observer (a ResizeObserver on the component root) and calls this; safe any time the sheet
     * is open. Returns whether the sheet is in the compact layout.
     */
    remeasure() {
      if (!dialog) return layoutCompact;
      const compact = isCompactLayout();
      if (compact !== layoutCompact) applyLayout(compact);
      return compact;
    },
    isDirty: () => (state ? isDirty() : false),
    getDraft: () => (state ? readDraft() : null),
  };
}

// --- small helpers ---------------------------------------------------------------------------

function focusNode(node) {
  if (node && typeof node.focus === 'function') node.focus();
}

function activeElement() {
  return typeof document !== 'undefined' ? document.activeElement ?? null : null;
}

/** `body`/`html` hold focus when nothing does; neither is a place focus was put. */
function isPageRoot(node) {
  if (typeof document === 'undefined') return false;
  return node === document.body || node === document.documentElement;
}

function isInside(node, ancestor) {
  for (let n = node; n; n = n.parentNode) if (n === ancestor) return true;
  return false;
}

function rootOf(node) {
  let n = node;
  while (n.parentNode) n = n.parentNode;
  return n;
}

/** Every element under `root`, in document order. */
function descendants(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (child.nodeType !== 1) continue;
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}
