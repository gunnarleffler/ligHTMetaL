/**
 * doc.js — the only module that knows the `CALloy` v3 wire format (spec §3,
 * docs/timezone-migration-plan.md §4).
 *
 * Pure: no DOM. `normalize` is total — it returns a canonical document or throws CalendarError,
 * and it never mutates its input. `serialize` is byte-stable (spec §3.6, scenario A-30).
 *
 * v2 in one paragraph: a timed event's `start`/`end` and a timed task's `due` are UTC instants
 * (`YYYY-MM-DDTHH:MM:00Z`) with the item's IANA `zone`; all-day events and date-only tasks are
 * floating civil dates. A recurring timed item also stores its local schedule — the anchor
 * `recurrence.localStart`/`localEnd` (events) or `recurrence.localDue` (tasks) — which is
 * authoritative: the top-level instant is derived from it. Skip keys, override keys and completion
 * keys stay civil values in the item zone. Override bounds are instants (timed) or dates (all-day).
 *
 * v3 keeps all of that and changes only the repeat rule: it holds RRULE parts, checked by rule.js
 * against the series' real first start. See normalizeRecurrence.
 */
import { CalendarError } from './error.js';
import { FORMAT, FORMAT_VERSION, SUPPORTED_VERSIONS } from './version.js';
import { isPaletteKey, NEUTRAL_KEY } from './palette.js';
import {
  isValidCivilDate,
  isValidCivilDateTime,
  isValidInstant,
  hasLiteralOffset,
  dayOrdinal,
  resolveZone,
  deviceZone,
  instantToCivil,
  parseInstant,
  formatInstant,
  utcToCivil,
  civilSpanToInstants,
  shiftCivil,
} from './dates.js';
import { ANCHOR_KEYS, placementZone } from './project.js';
import { checkRule, compileRule, RULE_KEYS } from './rule.js';

export const LIMITS = Object.freeze({
  maxSerializedBytes: 50 * 1024 * 1024,
  maxItems: 25_000,
  maxCategories: 40,
  maxOccurrencesInView: 800,
  maxExpansionCandidates: 5000,
  expansionLookaheadDays: 7,
  agendaHorizonDays: 30,
  maxExdatesPerItem: 500,
  maxRdatesPerItem: 500,
  maxOverridesPerItem: 500,
});

export function resolveLimit(value, fallback) {
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

const DEFAULT_SETTINGS = Object.freeze({
  timezone: null, // resolved + written at creation (spec §3.2)
  firstDayOfWeek: 0,
  defaultView: 'month',
  dayStartHour: 0, // full day by default (spec §3.2): the grid scrolls through all 24 hours
  dayEndHour: 24,
  slotMinutes: 15,
  termStart: null,
  termEnd: null,
  hideCompleted: false,
  zoneDisplay: 'document',
  locale: null,
});

const VIEWS = ['month', 'week', 'day', 'agenda'];
const SLOT_MINUTES = [5, 10, 15, 20, 30, 60];
/** A `…:SS` suffix is accepted on input and dropped — the planner stores minute precision. */
const RE_SECONDS_SUFFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

const TOP_KEYS = ['format', 'version', 'uid', 'updatedAt', 'settings', 'categories', 'events', 'tasks'];
const SETTINGS_KEYS = [
  'timezone', 'firstDayOfWeek', 'defaultView', 'dayStartHour', 'dayEndHour', 'slotMinutes',
  'termStart', 'termEnd', 'hideCompleted', 'zoneDisplay', 'locale',
];
const CATEGORY_KEYS = ['id', 'name', 'color', 'order'];
const EVENT_KEYS = ['id', 'title', 'description', 'location', 'url', 'status', 'transp', 'reminders', 'categoryId', 'color', 'start', 'end', 'zone', 'allDay', 'recurrence', 'rdates', 'exdates', 'overrides'];
const TASK_KEYS = ['id', 'title', 'description', 'location', 'url', 'reminders', 'categoryId', 'color', 'due', 'zone', 'done', 'doneAt', 'recurrence', 'rdates', 'exdates', 'overrides', 'completions'];
const RECURRENCE_KEYS = [...RULE_KEYS, ...ANCHOR_KEYS];
export const OVERRIDE_KEYS = ['title', 'description', 'categoryId', 'color', 'start', 'end', 'allDay', 'due'];
/** The override keys each kind may carry; the other kind's span keys are dropped and reported. */
const OVERRIDE_KEYS_BY_KIND = Object.freeze({
  event: ['title', 'description', 'categoryId', 'color', 'start', 'end', 'allDay'],
  task: ['title', 'description', 'categoryId', 'color', 'due'],
});
/**
 * Instant input grammar (plan §4.3): UTC, `Z`-suffixed, with seconds and an optional fraction.
 * Anything below the minute is truncated and reported (*the seconds rule*); the stored form is
 * always `…:00Z`.
 */
const RE_INSTANT_INPUT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
/** A civil datetime, or a datetime with a literal offset — the shapes an instant must not have. */
const RE_NOT_UTC_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2})?$/;

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(deepClone);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = deepClone(v);
  return out;
}

function uuid() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  if (c && typeof c.getRandomValues === 'function') {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

let idCounter = 0;
function shortId(prefix) {
  idCounter += 1;
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}${idCounter.toString(36)}`;
}


function repair(issues, message, extra = {}) {
  issues.push({ level: 'repaired', code: 'repaired', message, ...extra });
}

function notice(issues, code, message, extra = {}) {
  issues.push({ level: 'notice', code, message, ...extra });
}

// ---------------------------------------------------------------------------------------------
// Field coercion
// ---------------------------------------------------------------------------------------------

function coerceTitle(raw, issues, itemId) {
  let t = typeof raw === 'string' ? raw.trim() : '';
  if (t === '') {
    t = '(untitled)';
    repair(issues, 'An item had no title; it is now “(untitled)”.', { itemId });
  } else if (t.length > 200) {
    t = `${t.slice(0, 199)}…`;
    repair(issues, 'A title was longer than 200 characters and was shortened.', { itemId });
  }
  return t;
}

function coerceDescription(raw, issues, itemId) {
  let d = typeof raw === 'string' ? raw : '';
  if (d.length > 4000) {
    d = d.slice(0, 4000);
    repair(issues, 'A description was longer than 4000 characters and was shortened.', { itemId });
  }
  return d;
}

function coerceColor(raw, issues, itemId) {
  if (raw === null || raw === undefined) return null;
  if (isPaletteKey(raw)) return raw;
  repair(issues, `A color “${raw}” is not in the palette; the category color is used instead.`, { itemId });
  return null;
}

function coerceCategoryId(raw) {
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** Civil datetime: reject literal offsets, truncate seconds, validate shape (spec §3.4). */
function coerceCivilDateTime(value, issues, path, itemId) {
  if (typeof value !== 'string') {
    throw new CalendarError('INVALID_DOCUMENT', `Missing or invalid datetime at ${path}.`, { path, itemId });
  }
  if (hasLiteralOffset(value)) {
    throw new CalendarError(
      'INVALID_DOCUMENT',
      `The datetime at ${path} carries a UTC offset; civil datetimes must be wall-clock with no offset.`,
      { path, itemId, value },
    );
  }
  if (RE_SECONDS_SUFFIX.test(value)) {
    value = value.slice(0, 16);
    repair(issues, 'Seconds were dropped from a time; the planner stores minute precision.', { path, itemId });
  }
  if (!isValidCivilDateTime(value)) {
    throw new CalendarError('INVALID_DOCUMENT', `“${value}” at ${path} is not a valid civil datetime.`, { path, itemId, value });
  }
  return value;
}

function coerceCivilDate(value, issues, path, itemId) {
  if (!isValidCivilDate(value)) {
    throw new CalendarError('INVALID_DOCUMENT', `Missing or invalid date at ${path}.`, { path, itemId, value });
  }
  return value;
}

/**
 * Read a value that should be a stored instant (plan §4.3 instant grammar).
 * @returns {{ ok: true, value: string, truncated: boolean } | { ok: false, reason: 'civil'|'invalid' }}
 *  `civil` — a civil datetime or a datetime with a non-`Z` offset, the shapes an instant must not
 *  have; `invalid` — anything else that is not an instant.
 */
function readInstant(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'invalid' };
  const m = RE_INSTANT_INPUT.exec(value);
  if (!m) return { ok: false, reason: RE_NOT_UTC_DATETIME.test(value) ? 'civil' : 'invalid' };
  if (!isValidCivilDateTime(m[1])) return { ok: false, reason: 'invalid' };
  const truncated = m[2] !== '00' || (m[3] !== undefined && /[1-9]/.test(m[3]));
  return { ok: true, value: `${m[1]}:00Z`, truncated };
}

const SECONDS_DROPPED = 'Seconds were dropped from a time; the planner stores minute precision.';

/** A required instant: civil and offset shapes are fatal, seconds are truncated and reported. */
function coerceInstant(value, issues, path, itemId) {
  const r = readInstant(value);
  if (!r.ok) {
    if (r.reason === 'civil') {
      throw new CalendarError('INVALID_DOCUMENT', `The time at ${path} must be a UTC instant ending in Z (found “${value}”).`, { path, itemId, value });
    }
    throw new CalendarError('INVALID_DOCUMENT', `Missing or invalid instant at ${path}.`, { path, itemId, value });
  }
  if (r.truncated) repair(issues, SECONDS_DROPPED, { path, itemId });
  return r.value;
}

/** Does the raw item hold any instant — its own schedule or any override bound (plan T-9)? */
function rawNeedsZone(raw, kind) {
  if (kind === 'event' ? raw.allDay !== true : readInstant(raw.due).ok) return true;
  const overrides = raw.overrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return false;
  return Object.values(overrides).some((patch) => patch && typeof patch === 'object'
    && (kind === 'event' ? ['start', 'end'] : ['due']).some((k) => readInstant(patch[k]).ok));
}

/**
 * An item's `zone` (plan §4.3, T-9, T-10). Required on an item with any instant: missing → the
 * planner's zone (verbatim), reported. A stored name this runtime rejects is kept verbatim and
 * flagged — never rewritten by a read. On a floating item the zone is optional and kept as is, so
 * toggling all-day off later restores it.
 */
function normalizeItemZone(raw, required, issues, itemId, ctx) {
  if (typeof raw === 'string' && raw.length > 0) {
    if (required) {
      const r = resolveZone(raw, null);
      if (r.source === 'device') {
        notice(issues, 'tz_unknown', `Unknown time zone “${raw}” on an item; its stored times are kept exactly.`, { itemId });
      } else if (r.source === 'alias') {
        notice(issues, 'tz_alias', `Time zone “${raw}” was read as ${r.zone}.`, { itemId });
      }
    }
    return raw;
  }
  const present = raw !== undefined && raw !== null;
  if (required) {
    repair(issues, present
      ? 'An item’s time zone was not a zone name; the planner’s zone was used.'
      : 'A timed item had no time zone; the planner’s zone was used.', { itemId });
    return ctx.timezone;
  }
  if (present) repair(issues, 'An item’s time zone was not a zone name; it was dropped.', { itemId });
  return undefined;
}

/** One anchor value: a civil datetime (seconds truncated and reported), or null when unusable. */
function readAnchorValue(value, issues, path, itemId) {
  if (typeof value !== 'string') return null;
  if (RE_SECONDS_SUFFIX.test(value) && isValidCivilDateTime(value.slice(0, 16))) {
    repair(issues, SECONDS_DROPPED, { path, itemId });
    return value.slice(0, 16);
  }
  return isValidCivilDateTime(value) ? value : null;
}

/** The anchor rule.js reads, from a civil `YYYY-MM-DDTHH:MM`. */
function civilAnchor(civil) {
  return { date: civil.slice(0, 10), time: civil.slice(11, 16) };
}

/** Anchor keys this item does not use (a floating series, the other kind's key) are dropped. */
function reportForeignAnchors(rawRec, allowed, issues, itemId) {
  for (const k of ANCHOR_KEYS) {
    if (!allowed.includes(k) && rawRec[k] !== undefined) {
      repair(issues, `A repeat rule carried “${k}”, which this item does not use; it was dropped.`, { itemId });
    }
  }
}

/**
 * A recurring timed item's top-level instants must be what its anchor says (plan §4.3 "Series
 * instants"). A mismatch — another tz database, or a hand edit — is fixed in memory and reported as
 * a notice, not a repair, so loading never commits (I-4); the next commit writes the new value.
 * When the zone does not resolve, the stored instants are what the fixed offset is read from, so
 * they are left alone.
 */
function reconcileSeriesInstants(out, kind, issues, ctx) {
  const placed = placementZone(out, kind, ctx.calendarZone);
  if (placed.status !== 'ok' && placed.status !== 'alias') return;
  const r = out.recurrence;
  let changed = false;
  if (kind === 'event') {
    const span = civilSpanToInstants(r.localStart, r.localEnd, placed.zone);
    const start = formatInstant(span.startMs);
    const end = formatInstant(span.endMs);
    changed = start !== out.start || end !== out.end;
    out.start = start;
    out.end = end;
  } else {
    const span = civilSpanToInstants(r.localDue, r.localDue, placed.zone);
    const due = formatInstant(span.startMs);
    changed = due !== out.due;
    out.due = due;
  }
  if (changed) {
    notice(issues, 'stale_series_instants', 'A repeating item’s stored time did not match its local schedule; it is shown from the schedule.', { itemId: out.id });
  }
}

const invalidOverrideField = (key) => `An occurrence exception had an invalid “${key}”; that field was dropped.`;

/**
 * An override's free-text fields carry the base item's limits (spec §3.4 rules table, applied to
 * override patches by the §3.4 overrides row: allowed fields "pass the same type/grammar/range
 * checks as base items … during normalize()"): `title` is a non-empty string of at most 200
 * characters after trim; `description` is plain text of at most 4000 characters. A value that is
 * not a string — or a title that trims to empty — cannot be honoured and is dropped (the repair
 * here makes the loss visible); an over-long value is truncated and reported, exactly like the
 * item's own coercion. Returns the storable string, or `null` for "drop it".
 */
function coerceOverrideText(key, raw, issues, itemId) {
  if (typeof raw !== 'string') {
    repair(issues, invalidOverrideField(key), { itemId });
    return null;
  }
  if (key === 'title') {
    let t = raw.trim();
    if (t === '') {
      repair(issues, invalidOverrideField(key), { itemId });
      return null;
    }
    if (t.length > 200) {
      t = `${t.slice(0, 199)}…`;
      repair(issues, 'An occurrence exception had a title longer than 200 characters; it was shortened.', { itemId });
    }
    return t;
  }
  let d = raw;
  if (d.length > 4000) {
    d = d.slice(0, 4000);
    repair(issues, 'An occurrence exception had a description longer than 4000 characters; it was shortened.', { itemId });
  }
  return d;
}

/**
 * Is one free-standing field of an occurrence-exception patch storable (A-78b)? `color` must be a
 * palette key, or null for "the series' color" (the sheet writes that). Free text (`title`,
 * `description`) goes through coerceOverrideText; the schedule (`start`/`end`/`allDay`, or a
 * task's `due`) goes through the kind's span normalizer instead.
 */
function overrideFieldIsValid(key, value) {
  if (key === 'color') return value === null || isPaletteKey(value);
  return true;
}

/**
 * An event override's `start`/`end` in the shape the occurrence renders in (plan §4.3, §7.2): civil
 * dates when it is all-day, UTC instants when it is timed. An all-day bound given as a civil
 * datetime or an instant keeps only its date in the item zone, and that is reported; a timed bound
 * that is not an instant is dropped and reported. When both are present they must be in order — a
 * timed end after its start, an all-day (inclusive) end on or after it — and a pair out of order is
 * dropped together. A patch that gives only an end is checked against the occurrence's own
 * generated start (resolved in the item zone, the gap rule) and the one offending field is dropped
 * and reported, never kept silently nor replaced with an invented value.
 *
 * `itemCtx` is `{ itemId, zone, generatedStartMs(key) }`. Returns `{ fields, dropped }`.
 */
function coerceOverrideBounds(patch, allDay, key, issues, path, itemCtx) {
  const { itemId } = itemCtx;
  const fields = {};
  let dropped = 0;
  for (const k of ['start', 'end']) {
    if (!(k in patch)) continue;
    const raw = patch[k];
    let value;
    if (!allDay) {
      const r = readInstant(raw);
      if (r.ok) {
        if (r.truncated) repair(issues, SECONDS_DROPPED, { path: `${path}.${k}`, itemId });
        value = r.value;
      }
    } else if (isValidCivilDate(raw)) {
      value = raw;
    } else if (typeof raw === 'string' && (raw.length === 16 || RE_SECONDS_SUFFIX.test(raw))
      && isValidCivilDateTime(raw.slice(0, 16))) {
      // `...THH:MM:SS` is a datetime truncated to its date exactly like a 16-char one (§3.4).
      value = raw.slice(0, 10);
      repair(issues, `An all-day occurrence exception had a time on its “${k}”; only the date was kept.`, { itemId });
    } else if (readInstant(raw).ok && itemCtx.zone) {
      value = utcToCivil(parseInstant(readInstant(raw).value), itemCtx.zone).slice(0, 10);
      repair(issues, `An all-day occurrence exception had a time on its “${k}”; only the date was kept.`, { itemId });
    }
    if (value === undefined) {
      dropped += 1;
      repair(issues, invalidOverrideField(k), { itemId });
    } else {
      fields[k] = value;
    }
  }
  const before = (a, b) => (allDay ? a < b : parseInstant(a) <= parseInstant(b));
  if (fields.start !== undefined && fields.end !== undefined && before(fields.end, fields.start)) {
    delete fields.start;
    delete fields.end;
    dropped += 1;
    repair(issues, allDay
      ? 'An occurrence exception ended before it started; its start and end were dropped.'
      : 'An occurrence exception ended at or before it started; its start and end were dropped.', { itemId });
  }
  // A one-sided bound: the other side is the occurrence's own. A start-only patch derives its end
  // from the series' duration or day count (always after the new start), so only an end-only patch
  // can invert the occurrence.
  if (fields.end !== undefined && fields.start === undefined) {
    let inverted;
    if (allDay) {
      inverted = fields.end < String(key).slice(0, 10);
    } else {
      const ownStartMs = itemCtx.generatedStartMs(key);
      inverted = ownStartMs !== null && parseInstant(fields.end) <= ownStartMs;
    }
    if (inverted) {
      delete fields.end;
      dropped += 1;
      repair(issues, allDay
        ? 'An occurrence exception ended before the occurrence it changes; its “end” was dropped.'
        : 'An occurrence exception ended at or before the start of the occurrence it changes; its “end” was dropped.', { itemId });
    }
  }
  return { fields, dropped };
}

/**
 * The interdependent `allDay`/`start`/`end` of one event occurrence-exception patch (A-78b). The
 * bounds are coerced for the mode the occurrence will render in — the patch's own `allDay` when it
 * is a boolean, else the series'. A patch that switches the mode must carry both bounds in the new
 * shape: a timed occurrence cannot become all-day without dates (nor the reverse without
 * instants), and none is invented. Such a switch is dropped and reported, and the bounds are then
 * read as if the patch had never carried it, so they are kept wherever the series' own mode allows.
 *
 * Returns `{ fields, dropped }` — the surviving `start`/`end`/`allDay`; every repair goes to `issues`.
 */
function normalizeOverrideSpan(patch, itemAllDay, key, issues, path, itemCtx) {
  const { itemId } = itemCtx;
  let dropped = 0;
  if ('allDay' in patch && typeof patch.allDay !== 'boolean') {
    dropped += 1;
    repair(issues, invalidOverrideField('allDay'), { itemId });
  }
  const effAllDay = typeof patch.allDay === 'boolean' ? patch.allDay : itemAllDay;
  // Repairs are collected per attempt so an abandoned switch reports only what was really kept.
  let attempt = [];
  let bounds = coerceOverrideBounds(patch, effAllDay, key, attempt, path, itemCtx);
  const switchDropped = effAllDay !== itemAllDay
    && (bounds.fields.start === undefined || bounds.fields.end === undefined);
  if (switchDropped) {
    attempt = [];
    bounds = coerceOverrideBounds(patch, itemAllDay, key, attempt, path, itemCtx);
  }
  issues.push(...attempt);
  const fields = bounds.fields;
  dropped += bounds.dropped;
  if (switchDropped) {
    dropped += 1;
    repair(issues, effAllDay
      ? 'An occurrence exception made a timed occurrence all-day without giving its dates; that change was dropped.'
      : 'An occurrence exception made an all-day occurrence timed without giving its times; that change was dropped.', { itemId });
  } else if (typeof patch.allDay === 'boolean') {
    fields.allDay = patch.allDay;
  }
  return { fields, dropped };
}

/**
 * A task occurrence changes only its `due` (plan §4.3): a civil date makes that occurrence
 * date-only, an instant makes it due at that moment (in the task's zone). `start`, `end` and
 * `allDay` are event fields; on a task they are dropped and reported, never silently kept nor
 * turned into an invented bound.
 */
function normalizeTaskOverrideSpan(patch, issues, path, itemId) {
  let dropped = 0;
  const fields = {};
  for (const k of ['start', 'end', 'allDay']) {
    if (k in patch) {
      dropped += 1;
      repair(issues, invalidOverrideField(k), { itemId });
    }
  }
  if ('due' in patch) {
    const raw = patch.due;
    const r = readInstant(raw);
    if (isValidCivilDate(raw)) {
      fields.due = raw;
    } else if (r.ok) {
      if (r.truncated) repair(issues, SECONDS_DROPPED, { path: `${path}.due`, itemId });
      fields.due = r.value;
    } else {
      dropped += 1;
      repair(issues, invalidOverrideField('due'), { itemId });
    }
  }
  return { fields, dropped };
}

/**
 * An item's `exdates` (spec §3.4 rules table, §7.4, A-75a): a skip key is the generated civil
 * start — a bare date for an all-day series or a task, otherwise a civil datetime coerced exactly
 * like the item's own (§3.4) — seconds truncated, a literal offset rejected rather than quietly
 * turned into a skip key. Malformed entries are dropped and reported, never silently wiped. Returns
 * the de-duplicated, sorted list (uncapped — §3.5 limits are non-destructive), or `null` when the
 * field is not an array.
 */
function normalizeExdates(raw, issues, itemId, path) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    let v = null;
    if (x.length === 10 && isValidCivilDate(x)) {
      v = x;
    } else {
      try {
        v = coerceCivilDateTime(x, issues, path, itemId);
      } catch {
        repair(issues, `A skipped occurrence “${x}” is not a valid date and was dropped.`, { itemId, value: x });
      }
    }
    if (v !== null && !seen.has(v)) seen.add(v);
  }
  const out = [...seen].sort();
  // §3.5: hitting a limit is non-destructive. Every valid skip is kept — dropping one would
  // resurrect the occurrence it skipped and change what the calendar shows — and the notice
  // reports the overage instead.
  if (out.length > LIMITS.maxExdatesPerItem) {
    notice(issues, 'limit_exceeded', `This item has more than ${LIMITS.maxExdatesPerItem} skipped occurrences; all of them are kept.`, { itemId });
  }
  return out;
}

/**
 * An item's `rdates`: explicit extra recurrence dates/datetimes (civil in the item zone).
 * Deduplicated and sorted; returns null when absent or empty so items without extra dates stay
 * compact and byte-identical.
 */
function normalizeRdates(raw, issues, itemId, path) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    let v = null;
    if (x.length === 10 && isValidCivilDate(x)) {
      v = x;
    } else {
      try {
        v = coerceCivilDateTime(x, issues, path, itemId);
      } catch {
        repair(issues, `An extra recurrence date “${x}” is not a valid date and was dropped.`, { itemId, value: x });
      }
    }
    if (v !== null && !seen.has(v)) seen.add(v);
  }
  const out = [...seen].sort();
  if (out.length > LIMITS.maxRdatesPerItem) {
    notice(issues, 'limit_exceeded', `This item has more than ${LIMITS.maxRdatesPerItem} extra recurrence dates; all of them are kept.`, { itemId });
  }
  return out.length > 0 ? out : null;
}

/**
 * An item's `overrides` (spec §3.4 rules table, §7.4, A-78): each patch is validated field by
 * field, and an entry left with nothing usable is dropped and reported, so `buildModel()` can
 * never crash on a normalized document. `spanOf(patch, key, issues, path)` coerces the
 * interdependent schedule fields in the item's own mode and returns `{ fields, dropped }`. Returns
 * the cleaned map, or `null` when the field is not a plain object. `kind` decides which schedule
 * keys a patch may carry: `start`/`end`/`allDay` on an event, `due` on a task.
 */
function normalizeOverrides(raw, issues, itemId, path, spanOf, kind = 'event') {
  // The keys the kind's span normalizer reads (and reports) itself.
  const spanKeys = kind === 'task' ? ['start', 'end', 'allDay', 'due'] : ['start', 'end', 'allDay'];
  const allowed = OVERRIDE_KEYS_BY_KIND[kind];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const keys = Object.keys(raw).sort();
  // §3.5: every override is validated and kept even past the per-item cap — dropping one would
  // change what the calendar shows. The notice below reports the overage instead.
  for (const key of keys) {
    const patch = raw[key];
    // An array is an object too, and none of its keys is a field: without this it vanished unreported.
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      repair(issues, 'An occurrence exception was not a set of changes; it was dropped.', { itemId });
      continue;
    }
    const span = spanOf(patch, key, issues, `${path}.${key}`);
    const clean = {};
    let dropped = span.dropped;
    for (const k of OVERRIDE_KEYS) {
      if (k in span.fields) {
        clean[k] = span.fields[k];
      } else if (spanKeys.includes(k)) {
        // Read by spanOf: kept above when valid, already reported when not.
      } else if (k in patch && !allowed.includes(k)) {
        // The other kind's schedule key (`due` on an event) is not a change this item can make.
        dropped += 1;
        repair(issues, invalidOverrideField(k), { itemId });
      } else if (k in patch) {
        if (k === 'title' || k === 'description') {
          const text = coerceOverrideText(k, patch[k], issues, itemId);
          if (text === null) dropped += 1;
          else clean[k] = text;
        } else if (overrideFieldIsValid(k, patch[k])) {
          clean[k] = patch[k];
        } else {
          dropped += 1;
          repair(issues, invalidOverrideField(k), { itemId });
        }
      }
    }
    // §7.4 lists the allowed override keys and rules the rest out; a patch key outside that list
    // is data the component never honours, so it is dropped — and, like every other drop here,
    // reported rather than vanishing silently (M10).
    for (const k of Object.keys(patch)) {
      if (!OVERRIDE_KEYS.includes(k)) {
        dropped += 1;
        repair(issues, `An occurrence exception had a field that is not an allowed change (“${k}”); it was dropped.`, { itemId });
      }
    }
    // An entry whose every field failed validation carries nothing worth keeping; dropping it
    // beats storing a patch that throws when a view reads it (A-78b).
    if (Object.keys(clean).length > 0) {
      out[key] = clean;
    } else if (dropped > 0) {
      repair(issues, `An occurrence exception had no usable change; it was dropped.`, { itemId });
    }
  }
  if (keys.length > LIMITS.maxOverridesPerItem) {
    notice(issues, 'limit_exceeded', `This item has more than ${LIMITS.maxOverridesPerItem} customized occurrences; all of them are kept.`, { itemId });
  }
  return out;
}

/**
 * One occurrence-exception patch through exactly the rules normalize() applies to it (the event or
 * task span normalizer plus normalizeOverrides' field checks), for a write path that must refuse a
 * patch rather than store one the next normalize() would quietly drop or rewrite (mutate.js
 * applyOverride). `item` is a normalized stored item — its `zone`, `allDay` and anchor are what the
 * patch is checked against; `calendarZone` stands in for a zone it does not have.
 * @returns {{ patch: object|null, problems: string[] }} the patch as normalize() would keep it (null
 *  when nothing survives), and every repair normalize() would have reported for it.
 */
export function checkOverridePatch(item, kind, key, patch, calendarZone) {
  const issues = [];
  const itemCtx = overrideContext(item, kind, { calendarZone });
  const spanOf = kind === 'task'
    ? (p, k, sub, subPath) => normalizeTaskOverrideSpan(p, sub, subPath, item.id)
    : (p, k, sub, subPath) => normalizeOverrideSpan(p, item.allDay === true, k, sub, subPath, itemCtx);
  const out = normalizeOverrides({ [key]: patch }, issues, item.id, `${kind === 'task' ? 'tasks' : 'events'}[].overrides`, spanOf, kind);
  return {
    patch: out?.[key] ?? null,
    problems: issues.filter((i) => i.level === 'repaired').map((i) => i.message),
  };
}

// ---------------------------------------------------------------------------------------------
// Recurrence
// ---------------------------------------------------------------------------------------------

/**
 * A repeat rule (spec §7.1). rule.js checks it against the series' real first start: `anchor` is
 * `{ date, time }`, with `time: null` for all-day events and date-only tasks. `zone` is the item's
 * placement zone; only an exact UTC `until` reads it.
 *
 * The anchor keys (`localStart`, `localEnd`, `localDue`) are not rule parts. The item normalizers
 * read and repair them first, so they are set aside here. Any fatal problem is refused, including a
 * UTC cutoff that falls before the first start in this zone. Nothing is clamped or repaired: the
 * rule is stored in canonical form, `count` and `until` exactly as written, and a rule with
 * neither never ends.
 */
function normalizeRecurrence(raw, anchor, zone, path, itemId) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CalendarError('INVALID_DOCUMENT', `The recurrence at ${path} must be an object.`, { path, itemId });
  }
  const parts = {};
  for (const [key, value] of Object.entries(raw)) if (!ANCHOR_KEYS.includes(key)) parts[key] = value;
  const { rule, problems } = checkRule(parts, anchor);
  const fatal = problems.filter((p) => p.fatal);
  if (rule) fatal.push(...compileRule(rule, anchor, zone).problems.filter((p) => p.fatal));
  if (fatal.length > 0) {
    const [first] = fatal;
    throw new CalendarError('INVALID_DOCUMENT', `The repeat rule at ${path} can’t be used: ${first.message}`, {
      path: first.field ? `${path}.${first.field}` : path,
      itemId,
      problems: fatal.map(({ code, field }) => ({ code, field })),
    });
  }
  return rule;
}

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

function normalizeEvent(raw, issues, ctx) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CalendarError('INVALID_DOCUMENT', 'Every event must be an object.', { path: 'events' });
  }
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : shortId('e');
  if (id !== raw.id) repair(issues, 'An event had no id; one was generated.', { itemId: id });

  const allDay = raw.allDay === true;
  const out = {
    id,
    title: coerceTitle(raw.title, issues, id),
    description: coerceDescription(raw.description, issues, id),
    categoryId: coerceCategoryId(raw.categoryId),
    color: coerceColor(raw.color, issues, id),
    start: undefined,
    end: undefined,
    zone: undefined,
    allDay,
    recurrence: null,
    exdates: [],
    overrides: {},
  };

  // Order (plan §4.3): zone, the item's own times, the anchor, the rule (based on the anchor's local
  // date), the series' instants against the anchor, then overrides — they need the zone.
  out.zone = normalizeItemZone(raw.zone, rawNeedsZone(raw, 'event'), issues, id, ctx);
  const rawRec = raw.recurrence && typeof raw.recurrence === 'object' && !Array.isArray(raw.recurrence)
    ? raw.recurrence : null;

  if (allDay) {
    out.start = coerceCivilDate(raw.start, issues, 'events[].start', id);
    let end = raw.end;
    if (!isValidCivilDate(end) || dayOrdinal(end) < dayOrdinal(out.start)) {
      if (end !== undefined && end !== null) {
        repair(issues, 'An all-day event ended before it started; its end was set to its start.', { itemId: id });
      }
      end = out.start;
    }
    out.end = end;
    if (rawRec) reportForeignAnchors(rawRec, [], issues, id);
    out.recurrence = normalizeRecurrence(raw.recurrence, { date: out.start, time: null }, null, 'events[].recurrence', id);
  } else {
    out.start = coerceInstant(raw.start, issues, 'events[].start', id);
    const startMs = parseInstant(out.start);
    const r = readInstant(raw.end);
    let end = null;
    if (r.ok) {
      if (r.truncated) repair(issues, SECONDS_DROPPED, { path: 'events[].end', itemId: id });
      if (parseInstant(r.value) > startMs) end = r.value;
      else repair(issues, 'An event ended at or before it started; it is now 60 minutes long.', { itemId: id });
    } else if (r.reason === 'civil') {
      throw new CalendarError('INVALID_DOCUMENT', `The time at events[].end must be a UTC instant ending in Z (found “${raw.end}”).`, { path: 'events[].end', itemId: id, value: raw.end });
    } else if (raw.end !== undefined && raw.end !== null) {
      repair(issues, 'An event’s end was not a valid time; it is now 60 minutes long.', { itemId: id });
    }
    out.end = end ?? formatInstant(startMs + 3600000);

    if (rawRec) {
      reportForeignAnchors(rawRec, ['localStart', 'localEnd'], issues, id);
      const anchor = normalizeEventAnchor(rawRec, out, issues, ctx);
      // The zone placement would give the finished series: a fixed offset needs the anchor.
      const zone = placementZone({ ...out, recurrence: anchor }, 'event', ctx.calendarZone).zone;
      out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(anchor.localStart), zone, 'events[].recurrence', id);
      out.recurrence.localStart = anchor.localStart;
      out.recurrence.localEnd = anchor.localEnd;
      reconcileSeriesInstants(out, 'event', issues, ctx);
    } else {
      // Not an object (or absent): refused or null before the anchor is read.
      out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(out.start.slice(0, 16)), null, 'events[].recurrence', id);
    }
  }

  const rdates = normalizeRdates(raw.rdates, issues, id, 'events[].rdates');
  if (rdates !== null) out.rdates = rdates;
  else delete out.rdates;
  const exdates = normalizeExdates(raw.exdates, issues, id, 'events[].exdates');
  if (exdates !== null) out.exdates = exdates;

  const itemCtx = overrideContext(out, 'event', ctx);
  const overrides = normalizeOverrides(raw.overrides, issues, id, 'events[].overrides',
    (patch, key, subIssues, subPath) => normalizeOverrideSpan(patch, out.allDay, key, subIssues, subPath, itemCtx), 'event');
  if (overrides !== null) out.overrides = overrides;

  normalizeItemMetadata(raw, out, 'event', issues, id);

  if (out.zone === undefined) delete out.zone;

  // Unknown item-level keys are preserved verbatim (spec §3.4, §3.6).
  for (const key of Object.keys(raw)) {
    if (!EVENT_KEYS.includes(key)) out[key] = deepClone(raw[key]);
  }

  return out;
}

/**
 * The local anchor of a timed event series (plan T-3, §4.3). A missing anchor is projected from the
 * stored instants in the item zone; a missing end keeps the stored duration; an end at or before
 * the start becomes start + 60 minutes. Every such fill is reported.
 */
function normalizeEventAnchor(rawRec, out, issues, ctx) {
  const id = out.id;
  const path = 'events[].recurrence';
  const durationMin = Math.round((parseInstant(out.end) - parseInstant(out.start)) / 60000);
  let localStart = readAnchorValue(rawRec.localStart, issues, `${path}.localStart`, id);
  let localEnd = readAnchorValue(rawRec.localEnd, issues, `${path}.localEnd`, id);
  if (!localStart) {
    const zone = placementZone({ zone: out.zone }, 'event', ctx.calendarZone).zone;
    localStart = utcToCivil(parseInstant(out.start), zone);
    localEnd = shiftCivil(localStart, durationMin);
    repair(issues, 'A repeating event had no local start time; it was read from its stored times.', { itemId: id });
  } else if (!localEnd) {
    localEnd = shiftCivil(localStart, durationMin);
    repair(issues, 'A repeating event had no local end time; its stored length was used.', { itemId: id });
  }
  if (localEnd <= localStart) {
    localEnd = shiftCivil(localStart, 60);
    repair(issues, 'A repeating event ended at or before it started; it is now 60 minutes long.', { itemId: id });
  }
  return { localStart, localEnd };
}

/**
 * What the override normalizers need to know about the item: its id, the zone its instants are
 * read in, and — for the end-only gap rule — the instant an occurrence key's generated start
 * resolves to (null when it cannot be known).
 */
function overrideContext(out, kind, ctx) {
  const placed = placementZone(out, kind, ctx.calendarZone);
  const anchorTime = kind === 'event' && out.recurrence?.localStart ? out.recurrence.localStart.slice(11, 16) : null;
  return {
    itemId: out.id,
    zone: placed.zone,
    generatedStartMs(key) {
      const k = String(key);
      const civil = k.length >= 16 ? k.slice(0, 16) : anchorTime ? `${k.slice(0, 10)}T${anchorTime}` : null;
      if (!civil || !isValidCivilDateTime(civil)) return null;
      try {
        return civilSpanToInstants(civil, civil, placed.zone).startMs;
      } catch {
        return null;
      }
    },
  };
}

function normalizeTask(raw, issues, ctx) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CalendarError('INVALID_DOCUMENT', 'Every task must be an object.', { path: 'tasks' });
  }
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : shortId('t');
  if (id !== raw.id) repair(issues, 'A task had no id; one was generated.', { itemId: id });

  // `due` is a civil date (date-only, floating) or a UTC instant (timed) — plan T-2.
  let due;
  const r = readInstant(raw.due);
  if (isValidCivilDate(raw.due)) {
    due = raw.due;
  } else if (r.ok) {
    if (r.truncated) repair(issues, SECONDS_DROPPED, { path: 'tasks[].due', itemId: id });
    due = r.value;
  } else if (r.reason === 'civil') {
    throw new CalendarError('INVALID_DOCUMENT', `The due time at tasks[].due must be a date or a UTC instant ending in Z (found “${raw.due}”).`, { path: 'tasks[].due', itemId: id, value: raw.due });
  } else {
    due = ctx.todayDate;
    repair(issues, 'A task had no valid due date; today was used.', { itemId: id });
  }
  const timed = due.length > 10;

  const out = {
    id,
    title: coerceTitle(raw.title, issues, id),
    description: coerceDescription(raw.description, issues, id),
    categoryId: coerceCategoryId(raw.categoryId),
    color: coerceColor(raw.color, issues, id),
    due,
    zone: normalizeItemZone(raw.zone, rawNeedsZone(raw, 'task'), issues, id, ctx),
    done: raw.done === true,
    doneAt: null,
    recurrence: null,
    completions: {},
  };

  if (isValidInstant(raw.doneAt)) out.doneAt = raw.doneAt;

  const rawRec = raw.recurrence && typeof raw.recurrence === 'object' && !Array.isArray(raw.recurrence)
    ? raw.recurrence : null;
  if (rawRec && timed) {
    reportForeignAnchors(rawRec, ['localDue'], issues, id);
    let localDue = readAnchorValue(rawRec.localDue, issues, 'tasks[].recurrence.localDue', id);
    if (!localDue) {
      const zone = placementZone({ zone: out.zone }, 'task', ctx.calendarZone).zone;
      localDue = utcToCivil(parseInstant(due), zone);
      repair(issues, 'A repeating task had no local due time; it was read from its stored time.', { itemId: id });
    }
    const zone = placementZone({ zone: out.zone, due, recurrence: { localDue } }, 'task', ctx.calendarZone).zone;
    out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(localDue), zone, 'tasks[].recurrence', id);
    out.recurrence.localDue = localDue;
    reconcileSeriesInstants(out, 'task', issues, ctx);
  } else {
    if (rawRec) reportForeignAnchors(rawRec, [], issues, id);
    // A date-only series has no time. A timed task gets here only without a rule object.
    const anchor = timed ? civilAnchor(due.slice(0, 16)) : { date: due, time: null };
    out.recurrence = normalizeRecurrence(raw.recurrence, anchor, null, 'tasks[].recurrence', id);
  }

  // Tasks carry the same occurrence exceptions events do (spec §3.4 rules table, §7.4, A-78):
  // skip keys and override keys are the civil start the rule generates — a plain date for a task,
  // and a task patch changes `due`, not `start`/`end`. A malformed field is dropped and reported
  // here, where the repair is visible; copied through unchecked it would crash buildModel() with a
  // bare TypeError (spec §8.4). The fields are written only when the task has them, so a task
  // without exceptions serializes exactly as before.
  if (raw.rdates !== undefined) {
    const rdates = normalizeRdates(raw.rdates, issues, id, 'tasks[].rdates');
    if (rdates !== null) out.rdates = rdates;
    else delete out.rdates;
  }
  if (raw.exdates !== undefined) {
    const exdates = normalizeExdates(raw.exdates, issues, id, 'tasks[].exdates');
    if (exdates === null) {
      repair(issues, 'A task’s skipped occurrences were not a list; they were dropped.', { itemId: id });
      out.exdates = [];
    } else {
      out.exdates = exdates;
    }
  }
  if (raw.overrides !== undefined) {
    const overrides = normalizeOverrides(raw.overrides, issues, id, 'tasks[].overrides',
      (patch, key, subIssues, subPath) => normalizeTaskOverrideSpan(patch, subIssues, subPath, id), 'task');
    if (overrides === null) {
      repair(issues, 'A task’s customized occurrences were not a set of changes; they were dropped.', { itemId: id });
      out.overrides = {};
    } else {
      out.overrides = overrides;
    }
  }

  if (raw.completions && typeof raw.completions === 'object' && !Array.isArray(raw.completions)) {
    for (const [k, v] of Object.entries(raw.completions)) {
      if (isValidCivilDate(k) && isValidInstant(v)) out.completions[k] = v;
    }
  }

  normalizeItemMetadata(raw, out, 'task', issues, id);

  if (out.zone === undefined) delete out.zone;

  // Unknown item-level keys are preserved verbatim (spec §3.4, §3.6).
  for (const key of Object.keys(raw)) {
    if (!TASK_KEYS.includes(key)) out[key] = deepClone(raw[key]);
  }

  return out;
}

const VALID_EVENT_STATUSES = new Set(['confirmed', 'tentative', 'cancelled']);
const VALID_EVENT_TRANSP = new Set(['opaque', 'transparent']);
const RE_SAFE_URL = /^(https?:\/\/|mailto:)/i;

function normalizeItemMetadata(raw, out, kind, issues, id) {
  if (typeof raw.location === 'string' && raw.location.trim()) {
    out.location = raw.location.trim().slice(0, 500);
  }
  if (typeof raw.url === 'string' && raw.url.trim()) {
    const u = raw.url.trim().slice(0, 2000);
    if (RE_SAFE_URL.test(u)) out.url = u;
    else repair(issues, 'An item URL used an unsupported scheme and was cleared.', { itemId: id });
  }
  if (kind === 'event') {
    if (typeof raw.status === 'string' && VALID_EVENT_STATUSES.has(raw.status.trim().toLowerCase())) {
      out.status = raw.status.trim().toLowerCase();
    }
    if (typeof raw.transp === 'string' && VALID_EVENT_TRANSP.has(raw.transp.trim().toLowerCase())) {
      out.transp = raw.transp.trim().toLowerCase();
    }
  }
  if (Array.isArray(raw.reminders)) {
    const seen = new Set();
    const list = [];
    for (const r of raw.reminders) {
      const mins = typeof r === 'number' ? r : (r && typeof r === 'object' ? r.minutes : NaN);
      if (Number.isInteger(mins) && mins >= 0 && mins <= 40320 && !seen.has(mins)) {
        seen.add(mins);
        list.push({ minutes: mins });
        if (list.length >= 20) break;
      }
    }
    list.sort((a, b) => a.minutes - b.minutes);
    if (list.length > 0) out.reminders = list;
  }
}

// ---------------------------------------------------------------------------------------------
// Settings and categories
// ---------------------------------------------------------------------------------------------

function normalizeSettings(raw, issues, ctx) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_SETTINGS };

  // timezone — the creating device's zone, resolved once and written (spec §3.2). A stored value
  // that this runtime rejects is kept verbatim (A-71) and resolved at use time; only report it.
  if (typeof s.timezone === 'string' && s.timezone.length > 0) {
    const r = resolveZone(s.timezone, ctx.zone);
    out.timezone = s.timezone;
    if (r.source === 'device') {
      notice(issues, 'tz_unknown', `Unknown time zone “${s.timezone}”; showing your device's time.`, {});
    } else if (r.source === 'alias') {
      notice(issues, 'tz_alias', `Time zone “${s.timezone}” was read as ${r.zone}.`, {});
    }
  } else {
    const r = resolveZone(ctx.zone, deviceZone());
    out.timezone = r.zone;
    if (s.timezone !== undefined) repair(issues, 'The planner had no time zone; your device’s zone was written.', {});
  }

  out.firstDayOfWeek = Number.isInteger(s.firstDayOfWeek) && s.firstDayOfWeek >= 0 && s.firstDayOfWeek <= 6
    ? s.firstDayOfWeek : DEFAULT_SETTINGS.firstDayOfWeek;

  out.defaultView = VIEWS.includes(s.defaultView) ? s.defaultView : DEFAULT_SETTINGS.defaultView;

  const start = Number.isInteger(s.dayStartHour) && s.dayStartHour >= 0 && s.dayStartHour <= 23 ? s.dayStartHour : DEFAULT_SETTINGS.dayStartHour;
  const end = Number.isInteger(s.dayEndHour) && s.dayEndHour >= 1 && s.dayEndHour <= 24 ? s.dayEndHour : DEFAULT_SETTINGS.dayEndHour;
  if (end <= start) {
    out.dayStartHour = DEFAULT_SETTINGS.dayStartHour;
    out.dayEndHour = DEFAULT_SETTINGS.dayEndHour;
    repair(issues, 'The day’s end hour was before its start; the defaults were restored.', {});
  } else {
    out.dayStartHour = start;
    out.dayEndHour = end;
  }

  out.slotMinutes = SLOT_MINUTES.includes(s.slotMinutes) ? s.slotMinutes : DEFAULT_SETTINGS.slotMinutes;
  out.termStart = isValidCivilDate(s.termStart) ? s.termStart : null;
  out.termEnd = isValidCivilDate(s.termEnd) ? s.termEnd : null;
  out.hideCompleted = s.hideCompleted === true;
  out.zoneDisplay = s.zoneDisplay === 'device' ? 'device' : 'document';
  // A locale the runtime cannot construct throws RangeError the first time a view formats a date,
  // so it is rejected here, where the repair can be reported (A-78a).
  if (typeof s.locale === 'string' && s.locale.length > 0) {
    try {
      new Intl.DateTimeFormat(s.locale);
      out.locale = s.locale;
    } catch {
      out.locale = null;
      repair(issues, `The locale “${s.locale}” is not a language tag this runtime accepts; the default is used.`, {});
    }
  } else {
    out.locale = null;
  }

  // Unknown settings keys are preserved verbatim (spec §3.4 rules table, §3.6): a newer host may
  // store fields this build does not know, and load → save must not destroy them. orderDocument()
  // appends unknown keys alphabetically, so serialization stays byte-stable.
  for (const k of Object.keys(s)) {
    if (!SETTINGS_KEYS.includes(k)) out[k] = deepClone(s[k]);
  }

  return out;
}

function normalizeCategories(raw, issues) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  // §3.5: every category is kept even past the cap; the notice below reports the overage instead
  // of dropping data (a dropped category silently recategorises its items).
  for (const c of raw) {
    if (c === null || typeof c !== 'object') continue;
    let id = typeof c.id === 'string' && c.id.length > 0 ? c.id : shortId('c');
    if (seenIds.has(id)) {
      id = shortId('c');
      repair(issues, 'A category id was duplicated; one was re-generated.', {});
    }
    seenIds.add(id);
    let name = typeof c.name === 'string' ? c.name.trim() : '';
    if (name === '') {
      name = 'Untitled category';
      repair(issues, 'A category had no name.', {});
    }
    const color = isPaletteKey(c.color) ? c.color : NEUTRAL_KEY;
    if (c.color !== undefined && color !== c.color) repair(issues, 'A category color was not in the palette.', {});
    const order = Number.isInteger(c.order) && c.order >= 0 ? c.order : out.length;
    const cat = { id, name, color, order };
    // Unknown category keys are preserved verbatim (spec §3.4 rules table, §3.6 forward
    // compatibility), appended alphabetically by orderDocument().
    for (const k of Object.keys(c)) {
      if (!CATEGORY_KEYS.includes(k)) cat[k] = deepClone(c[k]);
    }
    out.push(cat);
  }
  if (Array.isArray(raw) && raw.length > LIMITS.maxCategories) {
    notice(issues, 'limit_exceeded', `This planner has more than ${LIMITS.maxCategories} categories; all of them are kept.`, {});
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

export function parseDocument(text) {
  if (typeof text !== 'string') {
    throw new CalendarError('INVALID_DOCUMENT', 'The planner document must be a JSON string.', {});
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new CalendarError('INVALID_DOCUMENT', `This note is not valid JSON: ${e.message}`, {});
  }
  return value;
}

/**
 * Total: returns a canonical document or throws CalendarError. Never mutates `input`.
 * @param {object} input
 * @param {Array} [issues] collector for repaired/notice entries (spec §8.2 getIssues)
 * @param {{ zone?: string, now?: number }} [context]
 */
export function normalize(input, issues = [], context = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new CalendarError('INVALID_DOCUMENT', 'The planner document must be a JSON object.', {});
  }
  const zone = context.zone || deviceZone();
  const now = typeof context.now === 'number' ? context.now : Date.now();
  const ctx = { zone };

  const doc = deepClone(input);

  if (doc.format !== FORMAT) {
    throw new CalendarError(
      'INVALID_DOCUMENT',
      `This is not a ${FORMAT} document: the required "format" key is missing or invalid (found ${JSON.stringify(doc.format ?? null)}).`,
      { path: 'format', value: doc.format },
    );
  }
  const version = doc.version === undefined ? 0 : doc.version;
  if (!Number.isInteger(version) || version < SUPPORTED_VERSIONS.min || version > SUPPORTED_VERSIONS.max) {
    throw new CalendarError(
      'UNSUPPORTED_VERSION',
      `This planner is version ${version}; this build reads versions ${SUPPORTED_VERSIONS.min}–${SUPPORTED_VERSIONS.max}.`,
      { version },
    );
  }

  const out = { ...doc, version };
  delete out.uid;
  delete out.updatedAt;
  delete out.settings;
  delete out.categories;
  delete out.events;
  delete out.tasks;

  const uid = typeof doc.uid === 'string' && doc.uid.length > 0 ? doc.uid : uuid();
  if (uid !== doc.uid) repair(issues, 'The planner had no id; one was generated.', {});

  out.format = FORMAT;
  out.version = version;
  out.uid = uid;
  if (isValidInstant(doc.updatedAt)) out.updatedAt = doc.updatedAt;

  out.settings = normalizeSettings(doc.settings, issues, ctx);
  out.categories = normalizeCategories(doc.categories, issues);
  // Item context (plan §4.3): the planner's zone as stored (a timed item with no zone gets it
  // verbatim), the zone it resolves to here (stand-in placement while normalizing), and today in it.
  ctx.timezone = out.settings.timezone;
  ctx.calendarZone = resolveZone(out.settings.timezone, zone).zone;
  ctx.todayDate = instantToCivil(now, ctx.calendarZone).date;

  const rawEvents = Array.isArray(doc.events) ? doc.events : [];
  const rawTasks = Array.isArray(doc.tasks) ? doc.tasks : [];
  const maxItems = resolveLimit(context.maxItems, LIMITS.maxItems);
  const maxSerializedBytes = resolveLimit(context.maxSerializedBytes, LIMITS.maxSerializedBytes);
  if (rawEvents.length + rawTasks.length > maxItems) {
    notice(issues, 'limit_exceeded', `This planner has more than ${maxItems} items; consider splitting it.`, {
      count: rawEvents.length + rawTasks.length,
      limit: maxItems,
    });
  }

  out.events = rawEvents.map((e) => normalizeEvent(e, issues, ctx));
  out.tasks = rawTasks.map((t) => normalizeTask(t, issues, ctx));

  // ids must be unique across events and tasks (spec §3.4, scenario A-21)
  const used = new Set();
  for (const [list, prefix] of [[out.events, 'e'], [out.tasks, 't']]) {
    for (const item of list) {
      if (used.has(item.id)) {
        const fresh = shortId(prefix);
        repair(issues, `Duplicate id “${item.id}” was replaced.`, { itemId: item.id });
        item.id = fresh;
      }
      used.add(item.id);
    }
  }

  // §3.5 soft cap: warn once the canonical text reaches 80 % of the byte budget. `issues` is the
  // CALLER's long-lived array on the component's settings path (index.js declares one and passes it
  // to every normalize()), so the notice is replaced in place rather than appended — appending put
  // a fresh duplicate in getIssues() on every setSetting().
  // §3.5 counts UTF-8 bytes, not UTF-16 code units: a CJK document is ~3 bytes per character.
  const bytes = new TextEncoder().encode(serialize(out)).length;
  const sizeNotice = issues.findIndex((i) => i.code === 'document_size');
  if (bytes >= maxSerializedBytes * 0.8) {
    if (sizeNotice === -1) {
      notice(issues, 'document_size', 'This planner is using more than 80% of its size limit; consider splitting it.', {
        bytes, limit: maxSerializedBytes,
      });
    } else {
      issues[sizeNotice].bytes = bytes;
    }
  } else if (sizeNotice !== -1) {
    issues.splice(sizeNotice, 1);
  }

  return out;
}

function reorder(obj, keys) {
  const out = {};
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) out[k] = obj[k];
  }
  const extra = Object.keys(obj).filter((k) => !keys.includes(k) && obj[k] !== undefined).sort();
  for (const k of extra) out[k] = obj[k];
  return out;
}

/** Rebuild a document with keys in the documented order, unknown keys appended alphabetically. */
function orderDocument(doc) {
  const out = reorder(doc, TOP_KEYS);
  out.settings = reorder(doc.settings ?? {}, SETTINGS_KEYS);
  out.categories = (doc.categories ?? []).map((c) => reorder(c, CATEGORY_KEYS));
  out.events = (doc.events ?? []).map((e) => {
    const ev = reorder(e, EVENT_KEYS);
    ev.recurrence = e.recurrence ? reorder(e.recurrence, RECURRENCE_KEYS) : null;
    if (Array.isArray(e.rdates) && e.rdates.length > 0) ev.rdates = [...e.rdates];
    else delete ev.rdates;
    ev.exdates = [...(e.exdates ?? [])];
    const overrides = {};
    for (const k of Object.keys(e.overrides ?? {}).sort()) {
      overrides[k] = reorder(e.overrides[k], OVERRIDE_KEYS);
    }
    ev.overrides = overrides;
    return ev;
  });
  out.tasks = (doc.tasks ?? []).map((t) => {
    const task = reorder(t, TASK_KEYS);
    task.recurrence = t.recurrence ? reorder(t.recurrence, RECURRENCE_KEYS) : null;
    if (Array.isArray(t.rdates) && t.rdates.length > 0) task.rdates = [...t.rdates];
    else delete task.rdates;
    // Occurrence exceptions are ordered like an event's — skip keys as stored, patch keys sorted,
    // patch fields in the documented order — but only when the task carries them, so a task
    // without exceptions serializes exactly as before.
    if (t.exdates !== undefined) task.exdates = [...t.exdates];
    if (t.overrides !== undefined) {
      const overrides = {};
      for (const k of Object.keys(t.overrides).sort()) {
        overrides[k] = reorder(t.overrides[k], OVERRIDE_KEYS);
      }
      task.overrides = overrides;
    }
    const completions = {};
    for (const k of Object.keys(t.completions ?? {}).sort()) completions[k] = t.completions[k];
    task.completions = completions;
    return task;
  });
  return out;
}

/** Byte-stable canonical text (spec §3.6): 2-space indent, LF, ordered keys, one trailing newline. */
export function serialize(doc) {
  return `${JSON.stringify(orderDocument(doc), null, 2)}\n`;
}

/** Non-throwing report: `{ ok, issues }`. Fatal problems come back as an `error` issue. */
export function validate(input, context = {}) {
  const issues = [];
  try {
    normalize(input, issues, context);
  } catch (e) {
    if (e instanceof CalendarError) {
      issues.push({ level: 'error', code: e.code, message: e.message, ...e.details });
    } else {
      throw e;
    }
  }
  return { ok: !issues.some((i) => i.level === 'error'), issues };
}

/** An empty, valid document with defaults filled (spec §8.1: `data: null`). */
export function emptyDocument(context = {}) {
  return normalize({ format: FORMAT, version: FORMAT_VERSION }, [], context);
}
