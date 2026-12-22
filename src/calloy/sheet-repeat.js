/**
 * sheet-repeat.js — the repeat-rule fieldset for the create/edit sheet (v3 rules).
 *
 * Supports Daily, Weekly, Monthly (day-of-month or nth weekday), and Yearly (month + day or
 * nth weekday), plus a collapsible Advanced section for Week starts on (wkst) and Extra dates
 * (RDATE). Complex imported multi-value selectors survive unrelated edits untouched.
 */
import { clear, el } from './dom.js';
import { isValidCivilDate } from './dates.js';
import { CANONICAL_WEEKDAYS } from './rule.js';

/** Weekday chips, Sunday first as the form has always shown them. Values are rule tokens. */
const WEEKDAYS = [
  { value: 'SU', label: 'Sun' },
  { value: 'MO', label: 'Mon' },
  { value: 'TU', label: 'Tue' },
  { value: 'WE', label: 'Wed' },
  { value: 'TH', label: 'Thu' },
  { value: 'FR', label: 'Fri' },
  { value: 'SA', label: 'Sat' },
];

const WEEK_STARTS = [
  { value: 'MO', label: 'Monday' },
  { value: 'TU', label: 'Tuesday' },
  { value: 'WE', label: 'Wednesday' },
  { value: 'TH', label: 'Thursday' },
  { value: 'FR', label: 'Friday' },
  { value: 'SA', label: 'Saturday' },
  { value: 'SU', label: 'Sunday' },
];

const MONTHS = [
  { value: '1', label: 'January' },
  { value: '2', label: 'February' },
  { value: '3', label: 'March' },
  { value: '4', label: 'April' },
  { value: '5', label: 'May' },
  { value: '6', label: 'June' },
  { value: '7', label: 'July' },
  { value: '8', label: 'August' },
  { value: '9', label: 'September' },
  { value: '10', label: 'October' },
  { value: '11', label: 'November' },
  { value: '12', label: 'December' },
];

const ORDINALS = [
  { value: '1', label: 'First' },
  { value: '2', label: 'Second' },
  { value: '3', label: 'Third' },
  { value: '4', label: 'Fourth' },
  { value: '-1', label: 'Last' },
];

const RE_ORDINAL_DAY = /^([+-]?\d{1,2})(SU|MO|TU|WE|TH|FR|SA)$/;

function endModeOf(rec) {
  if (!rec) return 'never';
  if (rec.count !== undefined) return 'count';
  if (rec.until === undefined) return 'never';
  return isValidCivilDate(rec.until) ? 'date' : 'instant';
}

function readNumberText(text) {
  const s = String(text ?? '').trim();
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s;
}

function textInput(value, attrs = {}) {
  const node = el('input', { type: 'text', ...attrs });
  node.value = value ?? '';
  return node;
}

function dateInput(value, attrs = {}) {
  const node = el('input', { type: 'date', ...attrs });
  node.value = value ?? '';
  return node;
}

function checkboxInput(checked, attrs = {}) {
  const node = el('input', { type: 'checkbox', ...attrs });
  node.checked = Boolean(checked);
  return node;
}

function selectInput(options, value, attrs = {}) {
  const node = el('select', attrs);
  for (const opt of options) {
    const o = el('option', { value: opt.value, text: opt.label });
    if (opt.value === value) o.selected = true;
    node.appendChild(o);
  }
  node.value = value ?? '';
  return node;
}

function anchorDateOf(draft) {
  const raw = draft.kind === 'task' ? draft.dueDate : String(draft.start ?? '').slice(0, 10);
  return isValidCivilDate(raw) ? raw : '2027-01-01';
}

function parseMonthlyYearlySeed(rec, anchorDate) {
  const anchorMonth = String(Number(anchorDate.slice(5, 7)));
  const anchorDay = String(Number(anchorDate.slice(8, 10)));
  const month = Array.isArray(rec?.byMonth) && rec.byMonth.length > 0 ? String(rec.byMonth[0]) : anchorMonth;
  const firstByDay = Array.isArray(rec?.byDay) && rec.byDay.length > 0 ? rec.byDay[0] : null;
  const ordMatch = firstByDay ? RE_ORDINAL_DAY.exec(firstByDay) : null;
  const isNth = Boolean(ordMatch) && !rec?.byMonthDay;
  const monthDay = Array.isArray(rec?.byMonthDay) && rec.byMonthDay.length > 0 ? String(rec.byMonthDay[0]) : anchorDay;
  const nthPos = ordMatch && ORDINALS.some((o) => o.value === String(Number(ordMatch[1])))
    ? String(Number(ordMatch[1]))
    : '1';
  const nthDay = ordMatch ? ordMatch[2] : 'MO';
  // Complex rules (multiple months/days, combined byMonthDay+byDay, plain weekday in monthly/yearly,
  // or non-standard ordinal like 5MO/-2FR) stay intact unless the user edits these controls.
  const complex = Boolean(rec && (rec.freq === 'monthly' || rec.freq === 'yearly') && (
    (rec.freq === 'yearly' && (!Array.isArray(rec.byMonth) || rec.byMonth.length === 0))
    || (Array.isArray(rec.byMonth) && rec.byMonth.length > 1)
    || (Array.isArray(rec.byMonthDay) && rec.byMonthDay.length > 1)
    || (Array.isArray(rec.byDay) && rec.byDay.length > 1)
    || (rec.byMonthDay && rec.byDay)
    || (firstByDay && !ordMatch)
    || (ordMatch && !ORDINALS.some((o) => o.value === String(Number(ordMatch[1]))))
  ));
  return { month, mode: isNth ? 'nth' : 'day', monthDay, nthPos, nthDay, complex };
}

/**
 * Build the repeat-rule `<fieldset>` and return its controller.
 * @param {{ draft: object, field: (label: string, control: HTMLElement, cls?: string) => HTMLElement, onChange?: () => void }} ctx
 */
export function createRepeatSection({ draft, field, onChange }) {
  const rec = draft.recurrence ?? null;
  const freqVal = rec?.freq ?? '';
  const intervalVal = rec?.interval ?? 1;
  const daysSet = new Set(rec?.byDay ?? []);
  const endMode = endModeOf(rec);
  const timed = draft.kind === 'task' ? Boolean(draft.dueTime) : draft.allDay !== true;
  const seed = parseMonthlyYearlySeed(rec, anchorDateOf(draft));
  let preserveComplex = seed.complex;
  let rdates = Array.isArray(draft.rdates) ? [...draft.rdates] : [];

  const freq = selectInput(
    [
      { value: '', label: 'Does not repeat' },
      { value: 'daily', label: 'Every day' },
      { value: 'weekly', label: 'Every week' },
      { value: 'monthly', label: 'Every month' },
      { value: 'yearly', label: 'Every year' },
    ],
    freqVal,
    { class: 'ntcal-input', 'aria-label': 'Repeat' },
  );
  const interval = textInput(String(intervalVal), {
    class: 'ntcal-input', 'aria-label': 'Repeat interval', inputmode: 'numeric',
  });
  const days = WEEKDAYS.map((d) => checkboxInput(daysSet.has(d.value), {
    class: 'ntcal-checkbox', 'aria-label': d.label, dataset: { day: d.value },
  }));

  // Monthly / Yearly selectors
  const byMonth = selectInput(MONTHS, seed.month, { class: 'ntcal-input', 'aria-label': 'Repeat month' });
  const patternMode = selectInput(
    [
      { value: 'day', label: 'On day of month' },
      { value: 'nth', label: 'On the Nth weekday' },
    ],
    seed.mode,
    { class: 'ntcal-input', 'aria-label': 'Repeat pattern' },
  );
  const byMonthDay = textInput(seed.monthDay, {
    class: 'ntcal-input', 'aria-label': 'Day of month', inputmode: 'numeric', placeholder: '1–31 or -1 for last',
  });
  const nthPos = selectInput(ORDINALS, seed.nthPos, { class: 'ntcal-input', 'aria-label': 'Weekday position' });
  const nthDay = selectInput(WEEK_STARTS, seed.nthDay, { class: 'ntcal-input', 'aria-label': 'Weekday' });
  const nthRow = el('div', { class: 'ntcal-sheet-nth' }, [nthPos, nthDay]);

  const markEdited = () => { preserveComplex = false; onChange?.(); };
  byMonth.addEventListener('change', markEdited);
  patternMode.addEventListener('change', markEdited);
  byMonthDay.addEventListener('input', () => { preserveComplex = false; });
  nthPos.addEventListener('change', markEdited);
  nthDay.addEventListener('change', markEdited);

  const wkst = selectInput(WEEK_STARTS, rec?.wkst ?? 'MO', {
    class: 'ntcal-input', 'aria-label': 'Week starts on',
  });
  const endOptions = [
    { value: 'never', label: 'Never' },
    { value: 'date', label: 'On a date' },
    { value: 'count', label: 'After a number of occurrences' },
  ];
  if (timed || endMode === 'instant') endOptions.push({ value: 'instant', label: 'At an exact time (UTC)' });
  const ends = selectInput(endOptions, endMode, { class: 'ntcal-input', 'aria-label': 'Repeat ends' });
  const until = dateInput(endMode === 'date' ? rec.until : '', {
    class: 'ntcal-input', 'aria-label': 'Repeat until',
  });
  const untilInstant = textInput(endMode === 'instant' ? rec.until : '', {
    class: 'ntcal-input', 'aria-label': 'Repeat until (UTC)', placeholder: 'YYYY-MM-DDTHH:MM:SSZ',
    spellcheck: 'false', autocomplete: 'off',
  });
  const count = textInput(endMode === 'count' ? String(rec.count) : '', {
    class: 'ntcal-input', 'aria-label': 'Number of occurrences', inputmode: 'numeric',
  });

  const daysRow = el('div', { class: 'ntcal-sheet-days', role: 'group', 'aria-label': 'Repeat on' },
    WEEKDAYS.map((d, i) => el('label', { class: 'ntcal-sheet-day' }, [days[i], d.label])));
  const daysHint = el('p', { class: 'ntcal-sheet-zone-hint', text: 'Leave the days clear to repeat every day.' });

  // Extra dates (RDATE) editor inside Advanced
  const rdateInput = dateInput('', { class: 'ntcal-input', 'aria-label': 'Extra recurrence date' });
  const rdateList = el('ul', { class: 'ntcal-sheet-rdate-list' });
  const renderRdates = () => {
    clear(rdateList);
    rdateList.hidden = rdates.length === 0;
    for (const d of rdates) {
      const rmBtn = el('button', {
        type: 'button',
        class: 'ntcal-btn ntcal-sheet-rdate-remove',
        text: '×',
        'aria-label': `Remove extra date ${d}`,
        onClick: () => {
          rdates = rdates.filter((x) => x !== d);
          renderRdates();
          onChange?.();
        },
      });
      rdateList.appendChild(el('li', { class: 'ntcal-sheet-rdate-item' }, [
        el('span', { text: d }),
        rmBtn,
      ]));
    }
  };
  const rdateAddBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-sheet-rdate-add',
    text: 'Add date',
    onClick: () => {
      const val = rdateInput.value.trim();
      if (!isValidCivilDate(val)) return;
      if (!rdates.includes(val)) {
        rdates = [...rdates, val].sort();
        renderRdates();
        onChange?.();
      }
      rdateInput.value = '';
    },
  });
  const rdateControls = el('div', { class: 'ntcal-sheet-rdate-controls' }, [rdateInput, rdateAddBtn]);
  const rdateField = el('div', { class: 'ntcal-field ntcal-sheet-rdates' }, [
    el('span', { class: 'ntcal-field-label', text: 'Extra dates' }),
    rdateControls,
    rdateList,
  ]);
  renderRdates();

  const wkstField = field('Week starts on', wkst, 'ntcal-sheet-wkst');
  let advancedOpen = Boolean((rec?.wkst && rec.wkst !== 'MO') || rdates.length > 0);
  const advancedBody = el('div', { class: 'ntcal-sheet-advanced-body' }, [wkstField, rdateField]);
  const advancedToggle = el('button', {
    type: 'button',
    class: 'ntcal-sheet-advanced-toggle',
    text: 'Advanced',
    'aria-expanded': String(advancedOpen),
    onClick: () => {
      advancedOpen = !advancedOpen;
      advancedBody.hidden = !advancedOpen;
      advancedToggle.setAttribute('aria-expanded', String(advancedOpen));
    },
  });
  advancedBody.hidden = !advancedOpen;
  const advanced = el('div', { class: 'ntcal-sheet-advanced' }, [advancedToggle, advancedBody]);

  const monthField = field('Month', byMonth, 'ntcal-sheet-bymonth');
  const patternField = field('Pattern', patternMode, 'ntcal-sheet-pattern');
  const monthDayField = field('Day of month', byMonthDay, 'ntcal-sheet-bymonthday');
  const nthField = el('div', { class: 'ntcal-field ntcal-sheet-nthday', role: 'group', 'aria-label': 'On the' }, [
    el('span', { class: 'ntcal-field-label', text: 'On the' }),
    nthRow,
  ]);

  const element = el('fieldset', { class: 'ntcal-sheet-repeat' }, [
    el('legend', { text: 'Repeat' }),
    field('Repeats', freq, 'ntcal-sheet-freq'),
    field('Every', interval, 'ntcal-sheet-interval'),
    daysRow,
    daysHint,
    monthField,
    patternField,
    monthDayField,
    nthField,
    field('Ends', ends, 'ntcal-sheet-ends'),
    field('Until', until, 'ntcal-sheet-until'),
    field('Until (UTC)', untilInstant, 'ntcal-sheet-until-utc'),
    field('Occurrences', count, 'ntcal-sheet-count'),
    advanced,
  ]);

  const notify = () => {
    if (freq.value !== (rec?.freq ?? '')) preserveComplex = false;
    onChange?.();
  };
  freq.addEventListener('change', notify);
  ends.addEventListener('change', () => onChange?.());

  function isRepeating() {
    return freq.value !== '' || rdates.length > 0;
  }

  function sync({ occurrenceOnly = false } = {}) {
    const f = freq.value;
    const rule = f !== '' && !occurrenceOnly;
    const e = ends.value;
    const isDailyWeekly = f === 'daily' || f === 'weekly';
    const isMonthlyYearly = f === 'monthly' || f === 'yearly';
    const isNth = patternMode.value === 'nth';

    element.hidden = occurrenceOnly;
    interval.parentNode.hidden = !rule;
    daysRow.hidden = !rule || !isDailyWeekly;
    daysRow.setAttribute('aria-label', f === 'daily' ? 'Only on' : 'Repeat on');
    daysHint.hidden = !rule || f !== 'daily';

    monthField.hidden = !rule || f !== 'yearly';
    patternField.hidden = !rule || !isMonthlyYearly;
    monthDayField.hidden = !rule || !isMonthlyYearly || isNth;
    nthField.hidden = !rule || !isMonthlyYearly || !isNth;

    wkstField.hidden = !rule || f !== 'weekly';
    advanced.hidden = occurrenceOnly || (!rule && rdates.length === 0);
    advancedBody.hidden = !advancedOpen;
    advancedToggle.setAttribute('aria-expanded', String(advancedOpen));
    ends.parentNode.hidden = !rule;
    until.parentNode.hidden = !rule || e !== 'date';
    untilInstant.parentNode.hidden = !rule || e !== 'instant';
    count.parentNode.hidden = !rule || e !== 'count';
  }

  function read() {
    const f = freq.value;
    if (!f) return null;
    const out = { freq: f, interval: readNumberText(interval.value) };
    if (f === 'daily' || f === 'weekly') {
      const picked = new Set(WEEKDAYS.filter((d, i) => days[i].checked).map((d) => d.value));
      if (f === 'weekly' || picked.size > 0) out.byDay = CANONICAL_WEEKDAYS.filter((t) => picked.has(t));
    } else if (preserveComplex && rec && rec.freq === f) {
      if (rec.byMonth) out.byMonth = [...rec.byMonth];
      if (rec.byMonthDay) out.byMonthDay = [...rec.byMonthDay];
      if (rec.byDay) out.byDay = [...rec.byDay];
    } else {
      if (f === 'yearly') out.byMonth = [Number(byMonth.value)];
      if (patternMode.value === 'nth') {
        out.byDay = [`${nthPos.value}${nthDay.value}`];
      } else {
        out.byMonthDay = [readNumberText(byMonthDay.value)];
      }
    }
    if (wkst.value !== 'MO') out.wkst = wkst.value;
    const e = ends.value;
    if (e === 'count') out.count = readNumberText(count.value);
    else if (e === 'date') out.until = until.value.trim();
    else if (e === 'instant') out.until = untilInstant.value.trim();
    return out;
  }

  function readRdates() {
    return [...rdates];
  }

  function inputsFor(name) {
    if (name === 'recurrence' || name === 'recurrence.freq' || name === 'freq') return [freq];
    if (name === 'recurrence.interval' || name === 'interval') return [interval];
    if (name === 'recurrence.byMonth' || name === 'byMonth') return [byMonth];
    if (name === 'recurrence.byMonthDay' || name === 'byMonthDay') return [byMonthDay];
    if (name === 'recurrence.byDay' || name === 'byDay') {
      return (freq.value === 'monthly' || freq.value === 'yearly') ? [nthPos, nthDay] : [...days];
    }
    if (name === 'recurrence.wkst' || name === 'wkst') {
      advancedOpen = true;
      advanced.hidden = false;
      advancedBody.hidden = false;
      advancedToggle.setAttribute('aria-expanded', 'true');
      return [wkst];
    }
    if (name === 'rdates') {
      advancedOpen = true;
      advanced.hidden = false;
      advancedBody.hidden = false;
      advancedToggle.setAttribute('aria-expanded', 'true');
      return [rdateInput];
    }
    if (name === 'recurrence.count' || name === 'count') return [count];
    if (name === 'recurrence.until' || name === 'until') return [ends.value === 'instant' ? untilInstant : until];
    return null;
  }

  return { element, isRepeating, sync, read, readRdates, inputsFor };
}
