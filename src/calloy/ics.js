// ics.js — a standalone ICS (RFC 5545) importer/exporter for planner documents.
//
// This is deliberately independent of sheet/render/index: it only depends on the pure data
// modules (dates.js, error.js, doc.js's LIMITS, and project.js/recurrence.js so an exported
// occurrence exception is placed exactly where the planner renders it), so it can be unit-tested
// and wired in later without touching the UI modules.
// Nothing here mutates a document: `parseICS` produces raw v2-shaped items plus exceptions,
// `serializeICS` produces text plus warnings, and `importInto` adds items to a *clone* of the
// given document (never editing or removing what is already there).
//
// Supported subset (aimed at practical Google Calendar exports):
//   - VEVENT and VTODO with UID, SUMMARY, DESCRIPTION, DTSTART/DTEND or DUE, DURATION.
//   - All-day events (VALUE=DATE; Google's exclusive DTEND becomes the inclusive v2 end)
//     and timed events with TZID (IANA zones), UTC (Z) times, or floating times (reported).
//   - Recurrence: RRULE FREQ=DAILY|WEEKLY with INTERVAL (1..2147483647), BYDAY (plain day
//     letters, daily or weekly), WKST, and COUNT or UNTIL or neither — an open-ended series is
//     stored as-is. UNTIL is strict: a plain date stays a civil date; a UTC date-time keeps its
//     exact seconds (never floored into a date). Each rule is validated with the shared core
//     (rule.js checkRule + compileRule) against the item's real anchor and zone; a rule the
//     planner cannot hold is reported and the item kept as a one-off. BYSETPOS, ordinals (2MO),
//     MONTHLY/YEARLY, RDATE, unknown or duplicated RRULE parts and multiple RRULE lines are NOT
//     supported — reported, never silently ignored.
//   - EXDATE -> v2 `exdates` (local civil keys, timed or date-only).
//   - RECURRENCE-ID components: STATUS:CANCELLED -> an exdate skip; otherwise a v2 override
//     patch attached at import time (only to series imported by the same call).
//   - VTODO STATUS:COMPLETED / COMPLETED -> v2 `done`/`doneAt` (a repeating task's series-level
//     completion is reported: the planner tracks completions per occurrence).
//
// Known limitations (all reported, never faked):
//   - VTIMEZONE blocks are ignored; a TZID that is not an IANA zone falls back to the offset
//     of its STANDARD block when present, else to `options.defaultZone` (default 'UTC').
//   - LOCATION, ATTENDEE/ORGANIZER, GEO, ATTACH, URL, TRANSP, PRIORITY, alarms (VALARM) and
//     other X- properties are not imported; they are listed in `issues`.
//   - ICS CATEGORIES maps to planner categories by *name* in both directions (one category per
//     item; extras reported, an unresolvable export id warned about). Item `color` and
//     per-occurrence `completions` have no ICS representation: the exporter warns, the
//     importer leaves them empty.
//   - Imported items keep their original UID in an opaque `ics.uid` field, so exports write
//     that UID back out for the master and its exception components. Matching stays same-batch:
//     exceptions (RECURRENCE-ID components) attach only to series imported by the same call;
//     orphaned exceptions are reported. The signature-based duplicate policy is unchanged.
//   - The planner's own limits bound an import the same way they bound a sheet save (mutate.js):
//     once the document holds LIMITS.maxItems items or its canonical text would pass
//     LIMITS.maxSerializedBytes, the import STOPS adding — the rest of the file is reported as not
//     imported, and nothing already in the planner is ever trimmed. An already-oversized planner
//     still loads and keeps every item (§3.5 "warn, never drop"), but no import adds to it, just
//     as the sheet refuses a save there.

import { CalendarError } from './error.js';
import { LIMITS, resolveLimit, serialize } from './doc.js';
import { projectItem } from './project.js';
import { occurrenceSpan } from './recurrence.js';
import {
  addDays, civilSpanToInstants, civilToInstant, dayOrdinal, fixedOffsetZone,
  formatInstant, instantToCivil, isValidCivilDate, isValidCivilDateTime, isValidInstant, isValidTime,
  isValidZone, naiveCivilMs, parseInstant, shiftCivil,
} from './dates.js';
import { CANONICAL_WEEKDAYS, checkRule, compileRule, ruleSignature } from './rule.js';

const PRODID = '-//planner calendar//ics.js//EN';

/** ICS property names with a known meaning that this subset deliberately does not carry over. */
const UNSUPPORTED_REPORTED = new Set([
  'GEO', 'ATTACH', 'RESOURCES', 'CONTACT',
  'PRIORITY', 'REQUEST-STATUS', 'FREEBUSY', 'COMMENT', 'EXRULE',
  'RELATED-TO', 'ACCESSCLASS',
]);

// ---------------------------------------------------------------- line handling

/** Split into lines and unfold RFC 5545 continuations (a line starting with space/tab). */
function unfold(text) {
  const out = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) out[out.length - 1] += line.slice(1);
    else out.push(line);
  }
  return out;
}

/**
 * Split one content line into { name, params, value }. Params are quoted-value aware
 * (`KEY;X-A="a;b":v`); param names are upper-cased, values kept verbatim.
 * Returns null for a blank line.
 */
function splitLine(line) {
  let inQuotes = false;
  let nameEnd = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) { nameEnd = i; break; }
  }
  const head = nameEnd === -1 ? line : line.slice(0, nameEnd);
  const value = nameEnd === -1 ? '' : line.slice(nameEnd + 1);
  const parts = [];
  let cur = '';
  inQuotes = false;
  for (const ch of head) {
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch === ';' && !inQuotes) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  const name = (parts[0] || '').trim().toUpperCase();
  const params = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim();
  }
  return { name, params, value };
}

// ---------------------------------------------------------------- text escaping

/**
 * Undo escapeText in a SINGLE pass. Replacing `\n` before `\\` (the obvious order) misreads an
 * escaped backslash followed by `n`: the ICS text `C:\\new` is the literal `C:\new`, not `C:`
 * plus a newline plus `ew`. Unknown escapes are left verbatim, as before.
 */
function unescapeText(v) {
  return String(v).replace(/\\(.)/g, (m, c) => {
    if (c === 'n' || c === 'N') return '\n';
    if (c === '\\' || c === ',' || c === ';') return c;
    return m;
  });
}

function escapeText(v) {
  return String(v)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** UTF-8 octet length of one code point (lone surrogates encode as 3-octet U+FFFD, WHATWG). */
function codePointOctets(cp) {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/**
 * Fold a content line so that no physical line exceeds 75 OCTETS, RFC 5545 §3.1. Counting UTF-16
 * units (the old behaviour) both busts the octet limit on non-ASCII text and can cut between the
 * two halves of a surrogate pair, which UTF-8 encoding then replaces with U+FFFD. Iterating by
 * code point and measuring octets fixes both; a continuation's leading space counts against its
 * 75-octet budget.
 */
function foldLine(line) {
  const out = [];
  let current = '';
  let octets = 0;
  for (let i = 0; i < line.length;) {
    const cp = line.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const chOctets = codePointOctets(cp);
    if (current !== '' && octets + chOctets > 75) {
      out.push(current);
      current = ' ';
      octets = 1;
    }
    current += ch;
    octets += chOctets;
    i += ch.length;
  }
  if (current !== '') out.push(current);
  return out.join('\r\n');
}

// ---------------------------------------------------------------- ICS values

const RE_ICS_DATE = /^(\d{4})(\d{2})(\d{2})$/;
const RE_ICS_DATETIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z?$/;

/**
 * Parse an ICS DATE or DATE-TIME value.
 * @returns {{ kind: 'date'|'datetime', date: string, time: string|null, utc: boolean }|null}
 */
function parseICSDateValue(raw, paramDate) {
  if (typeof raw !== 'string') return null;
  const dm = RE_ICS_DATE.exec(raw);
  if (dm) {
    if (paramDate === 'DATE-TIME') return null;
    const date = `${dm[1]}-${dm[2]}-${dm[3]}`;
    // The digit shape is not enough: 20270230 is not a date. Rejecting here routes the value
    // into the existing ics_bad_* / ics_missing_* reports instead of downstream repairs.
    if (!isValidCivilDate(date)) return null;
    return { kind: 'date', date, time: null, utc: false };
  }
  const dtm = RE_ICS_DATETIME.exec(raw);
  if (dtm) {
    const date = `${dtm[1]}-${dtm[2]}-${dtm[3]}`;
    const time = `${dtm[4]}:${dtm[5]}`;
    if (!isValidCivilDate(date) || !isValidTime(time)) return null;
    return { kind: 'datetime', date, time, utc: raw.endsWith('Z') };
  }
  return null;
}

function toICSDate(dateStr) {
  return dateStr.replace(/-/g, '');
}

function formatICSInstant(epochMs) {
  const d = new Date(Math.floor(epochMs / 60000) * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}00Z`;
}

function toStoredInstant(epochMs) {
  return formatInstant(epochMs); // 'YYYY-MM-DDTHH:MM:SSZ', the planner's stored shape
}

// ---------------------------------------------------------------- zones

function offsetLabel(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * Resolve a TZID to a planner zone. IANA names pass through; otherwise the component's
 * VTIMEZONE STANDARD offset is used as a fixed-offset zone when available; else `fallback`
 * (a note is pushed in both fallback cases).
 */
function resolveZoneFromTZID(tzid, vtimezoneOffsets, fallback, notes) {
  if (tzid) {
    if (isValidZone(tzid)) return tzid;
    const off = vtimezoneOffsets.get(String(tzid).toUpperCase());
    if (off !== undefined) {
      notes.push(`TZID “${tzid}” is not an IANA zone; its VTIMEZONE offset (${offsetLabel(off)}) was used as a fixed zone.`);
      return fixedOffsetZone(off);
    }
    notes.push(`TZID “${tzid}” is unknown and carries no VTIMEZONE offset; “${fallback}” was used instead.`);
    return fallback;
  }
  return fallback;
}

/** Collect VTIMEZONE STANDARD offsets so unknown TZIDs can still resolve to a fixed offset. */
function collectVTimezones(components) {
  const offsets = new Map();
  for (const comp of components.filter((c) => c.name === 'VTIMEZONE')) {
    let tzid = null;
    for (const p of flatten(comp)) if (p.name === 'TZID' && p.value) tzid = String(p.value).toUpperCase();
    // STANDARD/DAYLIGHT are nested components; their offsets sit inside the nested props.
    for (const p of comp.props) {
      if (p.name !== '__component__' || p.value.name !== 'STANDARD' || !tzid || offsets.has(tzid)) continue;
      let fromSeen = false;
      for (const sp of flatten(p.value)) {
        if (sp.name === 'TZOFFSETFROM') fromSeen = true;
        else if (sp.name === 'TZOFFSETTO' && fromSeen) {
          const m = /^([+-])(\d{2})(\d{2})$/.exec(String(sp.value));
          if (m) offsets.set(tzid, (Number(m[2]) * 60 + Number(m[3])) * (m[1] === '-' ? -1 : 1));
          break;
        }
      }
    }
  }
  return offsets;
}

// ---------------------------------------------------------------- RRULE

const RE_STRICT_INT = /^\d+$/; // COUNT/INTERVAL are plain digits: no sign, decimal point or exponent
const RE_SIGNED_INT = /^[+-]?\d+$/; // BYMONTHDAY allows negative offsets such as -1 (last day of month)
const RE_UNTIL_DATE = /^(\d{4})(\d{2})(\d{2})$/;
const RE_UNTIL_UTC = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/** Map RFC 5545 RRULE part names to rule.js camelCase keys; unknown names pass through to checkRule. */
const WIRE_RULE_KEY = Object.freeze({
  FREQ: 'freq', INTERVAL: 'interval', BYDAY: 'byDay', WKST: 'wkst', COUNT: 'count', UNTIL: 'until',
  BYMONTHDAY: 'byMonthDay', BYMONTH: 'byMonth', BYSETPOS: 'bySetPos', BYYEARDAY: 'byYearDay',
  BYWEEKNO: 'byWeekNo', BYHOUR: 'byHour', BYMINUTE: 'byMinute', BYSECOND: 'bySecond',
});

/**
 * Wire-syntax parse of one RRULE value into rule.js parts. Enforces wire grammar only (key=value
 * splitting, duplicate keys, strict unsigned integer tokens, compact RFC UNTIL formatting); all
 * semantic checks (supported frequencies/parts, weekday tokens, integer range, COUNT+UNTIL) live
 * in rule.js checkRule().
 * @returns {{ ok: true, parts: object } | { ok: false, reason: string }}
 */
function parseRRule(value) {
  const fail = (reason) => ({ ok: false, reason });
  const seen = new Set();
  const parts = {};
  for (const chunk of String(value).split(';')) {
    const eq = chunk.indexOf('=');
    if (eq <= 0) return fail(`malformed RRULE part "${chunk}"`);
    const key = chunk.slice(0, eq).trim().toUpperCase();
    if (!key) return fail(`malformed RRULE part "${chunk}"`);
    if (seen.has(key)) return fail(`duplicate RRULE part ${key}`);
    seen.add(key);
    const raw = chunk.slice(eq + 1).trim();
    if (key === 'FREQ') {
      parts.freq = raw.toLowerCase();
    } else if (key === 'INTERVAL' || key === 'COUNT') {
      if (!RE_STRICT_INT.test(raw)) return fail(`${key}="${raw}" is not a plain positive integer`);
      parts[WIRE_RULE_KEY[key]] = Number(raw);
    } else if (key === 'BYMONTH') {
      const months = [];
      for (const token of raw.split(',')) {
        const t = token.trim();
        if (!RE_STRICT_INT.test(t)) return fail(`BYMONTH="${raw}" contains non-integer token "${t}"`);
        months.push(Number(t));
      }
      parts.byMonth = months;
    } else if (key === 'BYMONTHDAY') {
      const days = [];
      for (const token of raw.split(',')) {
        const t = token.trim();
        if (!RE_SIGNED_INT.test(t)) return fail(`BYMONTHDAY="${raw}" contains non-integer token "${t}"`);
        days.push(Number(t));
      }
      parts.byMonthDay = days;
    } else if (key === 'BYDAY') {
      const days = [];
      for (const token of raw.split(',')) {
        const t = token.trim();
        if (t === '') return fail('empty BYDAY token');
        days.push(t);
      }
      parts.byDay = days;
    } else if (key === 'WKST') {
      parts.wkst = raw.toUpperCase();
    } else if (key === 'UNTIL') {
      const dm = RE_UNTIL_DATE.exec(raw);
      const um = RE_UNTIL_UTC.exec(raw);
      if (dm) {
        parts.until = `${dm[1]}-${dm[2]}-${dm[3]}`;
      } else if (um) {
        parts.until = `${um[1]}-${um[2]}-${um[3]}T${um[4]}:${um[5]}:${um[6]}Z`;
      } else if (/\d{8}T/.test(raw) || /[+-]\d{2}/.test(raw) || /Z$/i.test(raw)) {
        return fail(`UNTIL="${raw}" is a local date-time; only UTC (…Z) cutoffs or plain dates are supported`);
      } else {
        return fail(`malformed UNTIL "${raw}"`);
      }
    } else {
      parts[WIRE_RULE_KEY[key] ?? key] = raw;
    }
  }
  return { ok: true, parts };
}

/**
 * RFC 5545 §3.3.6 dur-value: `[+-]P` then either `nW`, or `[nD][T[nH][nM][nS]]` with at least
 * one component (a bare `P` or `PT` is malformed). The lookaheads enforce "at least one".
 */
const RE_DURATION = /^([+-])?P(?:(\d+)W|(?=\d|T\d)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/;

/**
 * Parse a DURATION value into its NOMINAL part (whole days; a week is 7 days) and its EXACT part
 * (hours/minutes/seconds in ms). RFC 5545 §3.3.6: a day is a calendar day — across a DST change
 * `P1D` keeps the wall-clock time — while H/M/S are exact elapsed time. Returns null when the
 * value does not match the grammar.
 * @returns {{ sign: 1|-1, days: number, ms: number }|null}
 */
function parseDuration(value) {
  const m = RE_DURATION.exec(String(value).trim().toUpperCase());
  if (!m) return null;
  return {
    sign: m[1] === '-' ? -1 : 1,
    days: Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0),
    ms: ((Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0)) * 60 + Number(m[6] ?? 0)) * 1000,
  };
}

/** `startMs` plus a parsed duration: nominal days in `zone`'s wall clock, then exact time. */
function addDuration(startMs, dur, zone) {
  let ms = startMs;
  if (dur.days !== 0) {
    const c = instantToCivil(startMs, zone);
    ms = civilToInstant(addDays(c.date, dur.sign * dur.days), c.time, zone).epochMs;
  }
  return ms + dur.sign * dur.ms;
}

/**
 * The inclusive v2 end date for an all-day item from its DURATION (only whole days are valid
 * against a DATE DTSTART). Returns null when the duration cannot describe an all-day span.
 */
function allDayEndFromDuration(startDate, dur) {
  if (!dur || dur.sign < 0 || dur.ms !== 0 || dur.days < 1) return null;
  return addDays(startDate, dur.days - 1);
}

// ---------------------------------------------------------------- components

/**
 * Collect components: [{ name, props: [{name, params, value} | nested placeholder] }]. An END
 * whose name does not close the open component is reported and does NOT pop — one malformed line
 * cannot then mis-nest or swallow the rest of the calendar.
 */
function collectComponents(lines, note) {
  const roots = [];
  const stack = [];
  const current = () => stack[stack.length - 1];
  for (const line of lines) {
    if (line.trim() === '') continue;
    const parsed = splitLine(line);
    if (!parsed || !parsed.name) continue;
    if (parsed.name === 'BEGIN') {
      const comp = { name: String(parsed.value).trim().toUpperCase(), props: [] };
      if (stack.length === 0) roots.push(comp);
      else current().props.push({ name: '__component__', value: comp });
      stack.push(comp);
    } else if (parsed.name === 'END') {
      const expected = String(parsed.value).trim().toUpperCase();
      const top = current();
      if (top && top.name === expected) stack.pop();
      else note('ics_bad_end', `END:${expected} does not close an open component${top ? ` (${top.name} is open)` : ' (nothing is open)'}; the line was ignored.`);
    } else if (stack.length > 0) {
      current().props.push(parsed);
    }
  }
  return roots;
}

function flatten(comp) {
  return comp.props.filter((p) => p.name !== '__component__');
}

function children(comp, name) {
  return comp.props.filter((p) => p.name === '__component__' && p.value.name === name).map((p) => p.value);
}

/**
 * Every component nested anywhere under `comp` (not counting `comp` itself), in document order.
 * Iterative on purpose: a malicious file of nested BEGIN lines must not be able to overflow the
 * stack — parseICS promises to throw only on a non-string or on text without a VCALENDAR.
 */
function allComponents(comp) {
  const out = [];
  const stack = [];
  for (let i = comp.props.length - 1; i >= 0; i -= 1) {
    const p = comp.props[i];
    if (p.name === '__component__') stack.push(p.value);
  }
  while (stack.length > 0) {
    const c = stack.pop();
    out.push(c);
    for (let i = c.props.length - 1; i >= 0; i -= 1) {
      const p = c.props[i];
      if (p.name === '__component__') stack.push(p.value);
    }
  }
  return out;
}

function prop(props, name) {
  return props.find((p) => p.name === name) ?? null;
}

function propAll(props, name) {
  return props.filter((p) => p.name === name);
}

// ---------------------------------------------------------------- public: parseICS

/**
 * Parse ICS text into planner-shaped pieces. Throws only on a non-string input or text
 * without a VCALENDAR; malformed content is reported in `issues`, never thrown.
 *
 * @param {string} text ICS content.
 * @param {{ defaultZone?: string }} [options] `defaultZone` is used for floating times and
 *   unknown TZIDs (default 'UTC').
 * @returns {{
 *   events: object[], tasks: object[], exceptions: object[],
 *   categoriesUsed: string[], issues: { level: string, code: string, message: string }[]
 * }}
 *   `events`/`tasks` are raw v2 items carrying a helper `uid` and (for categories) a
 *   helper `categoryNames: string[]` — both consumed by {@link importInto}; pass them
 *   through doc `normalize` only after that.
 */
export function parseICS(text, options = {}) {
  if (typeof text !== 'string') {
    throw new CalendarError('INVALID_DOCUMENT', 'ICS import expects a string of ICS content.');
  }
  const defaultZone = options.defaultZone ?? 'UTC';
  if (!isValidZone(defaultZone)) {
    throw new CalendarError('INVALID_ZONE', `Unknown default time zone “${defaultZone}”.`, { zone: defaultZone });
  }
  const issues = [];
  const note = (code, message) => issues.push({ level: 'issue', code, message });
  const notice = (code, message) => issues.push({ level: 'notice', code, message });
  const components = collectComponents(unfold(text), note);
  const cal = components.find((c) => c.name === 'VCALENDAR');
  if (!cal) {
    throw new CalendarError('INVALID_DOCUMENT', 'No VCALENDAR component found — is this an ICS file?');
  }

  const nested = allComponents(cal);
  const vtimezoneOffsets = collectVTimezones(nested);
  const events = [];
  const tasks = [];
  const exceptions = [];
  const categoriesUsed = [];
  let alarmsSeen = 0;

  // Nested components count too: a RECURRENCE-ID exception is a VEVENT/VTODO nested inside
  // its series component, and parents come before their children in `allComponents`, so a
  // series is always seen before the exceptions that reference it.
  const ctxBase = { events, tasks, exceptions, categoriesUsed, note, notice, defaultZone, vtimezoneOffsets, onAlarm: () => { alarmsSeen += 1; } };
  for (const comp of nested) {
    if (comp.name === 'VEVENT') parseComponent(comp, 'event', ctxBase);
    else if (comp.name === 'VTODO') parseComponent(comp, 'task', ctxBase);
  }
  // Child → parent map, so the unsupported loop can tell a VTIMEZONE part from a stray one.
  const parentOf = new Map();
  for (const c of nested) {
    for (const p of c.props) {
      if (p.name === '__component__') parentOf.set(p.value, c);
    }
  }
  for (const comp of nested) {
    if (comp.name === 'VJOURNAL') notice('ics_unsupported_component', 'VJOURNAL components are not imported (the planner has no journal).');
    else if (comp.name === 'VTODO' || comp.name === 'VEVENT' || comp.name === 'VALARM') { /* handled above */ }
    else if (comp.name !== 'VTIMEZONE') {
      // STANDARD/DAYLIGHT belong to a VTIMEZONE, whose offsets the parser already uses.
      // Reporting them separately is noise; a stray copy outside a VTIMEZONE still counts.
      if ((comp.name === 'STANDARD' || comp.name === 'DAYLIGHT') && parentOf.get(comp)?.name === 'VTIMEZONE') continue;
      notice('ics_unsupported_component', `${comp.name} components are not imported.`);
    }
  }
  if (alarmsSeen > 0) {
    notice('ics_unsupported_alarm', `${alarmsSeen} reminder alarm${alarmsSeen === 1 ? '' : 's'} (VALARM) skipped — the planner has no reminders.`);
  }
  return { events, tasks, exceptions, categoriesUsed, issues };
}

function parseComponent(comp, kind, ctx) {
  const { note, notice, defaultZone, vtimezoneOffsets } = ctx;
  const props = flatten(comp);
  const isEvent = kind === 'event';
  const label = isEvent ? 'event' : 'task';

  const uidProp = prop(props, 'UID');
  // UID values are RFC 5545 TEXT: decode escapes so an exported, escaped (and folded) UID comes
  // back as the same semantic string. A plain UID holds no backslashes, so unescapeText leaves
  // it exactly as it was.
  const uid = uidProp ? unescapeText(String(uidProp.value)).trim() : '';
  const summaryProp = prop(props, 'SUMMARY');
  const summary = summaryProp ? unescapeText(String(summaryProp.value)) : '';
  if (!uid) {
    note('ics_missing_uid', `${label === 'event' ? 'An' : 'A'} ${label} without UID${summary ? ` (“${summary}”)` : ''} was skipped.`);
    return;
  }
  const ident = summary ? `“${summary}”` : uid;

  const status = String(prop(props, 'STATUS')?.value ?? 'CONFIRMED').trim().toUpperCase();
  const recIdProp = prop(props, 'RECURRENCE-ID');
  if (status === 'CANCELLED' && !recIdProp) {
    notice('ics_cancelled', `Cancelled ${label} ${ident} skipped.`);
    return;
  }
  for (const p of props) {
    if (UNSUPPORTED_REPORTED.has(p.name)) {
      notice('ics_unsupported_property', `${p.name} on ${label} ${ident} is not imported (it has no counterpart in the planner's data model).`);
    }
  }

  // Categories (by name; the importer matches them to planner category ids). Split on
  // UNESCAPED commas only, then unescape each value — a plain split(',') shreds a category name
  // that legitimately contains an escaped comma ("Work\\, Home" is one name, not two).
  const catProp = prop(props, 'CATEGORIES');
  const categoryNames = [];
  if (catProp) {
    const raw = String(catProp.value);
    const chunks = [];
    let cur = '';
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === '\\' && i + 1 < raw.length) { cur += raw[i] + raw[i + 1]; i += 1; continue; }
      if (raw[i] === ',') { chunks.push(cur); cur = ''; continue; }
      cur += raw[i];
    }
    chunks.push(cur);
    for (const chunk of chunks) {
      const name = unescapeText(chunk.trim());
      if (name && !categoryNames.includes(name)) categoryNames.push(name);
    }
    if (categoryNames.length > 0) ctx.categoriesUsed.push(...categoryNames);
  }

  // Mirror doc.js's coerceTitle so the imported item is already in normalized shape: a title
  // repaired downstream would differ from the dedup signature, and a re-import would duplicate.
  let title = summary.trim();
  if (title === '') {
    title = '(untitled)';
    notice('ics_untitled', `${label} ${ident}: no SUMMARY; the item is titled “(untitled)”.`);
  } else if (title.length > 200) {
    title = `${title.slice(0, 199)}…`;
    notice('ics_title_truncated', `${label} ${ident}: the title was longer than 200 characters and was shortened.`);
  }
  const item = { title, uid };
  const descProp = prop(props, 'DESCRIPTION');
  if (descProp) item.description = unescapeText(String(descProp.value));
  const locProp = prop(props, 'LOCATION');
  if (locProp) {
    const loc = unescapeText(String(locProp.value)).trim().slice(0, 500);
    if (loc) item.location = loc;
  }
  const urlProp = prop(props, 'URL');
  if (urlProp) {
    const u = String(urlProp.value).trim().slice(0, 2000);
    if (/^(https?:\/\/|mailto:)/i.test(u)) item.url = u;
  }
  if (isEvent && !recIdProp) {
    if (status === 'TENTATIVE') item.status = 'tentative';
    const transp = String(prop(props, 'TRANSP')?.value ?? '').trim().toUpperCase();
    if (transp === 'TRANSPARENT') item.transp = 'transparent';
  }
  const alarmReminders = [];
  const alarmSeen = new Set();
  for (const alarm of children(comp, 'VALARM')) {
    const mins = parseValarmMinutes(alarm);
    if (mins === null) {
      if (ctx.onAlarm) ctx.onAlarm();
    } else if (!alarmSeen.has(mins)) {
      alarmSeen.add(mins);
      alarmReminders.push({ minutes: mins });
    }
  }
  if (alarmReminders.length > 0) {
    alarmReminders.sort((a, b) => a.minutes - b.minutes);
    item.reminders = alarmReminders.slice(0, 20);
  }
  const orgProp = prop(props, 'ORGANIZER');
  const organizer = orgProp ? parsePerson(orgProp, false) : null;
  const attendees = propAll(props, 'ATTENDEE').map((p) => parsePerson(p, true)).filter(Boolean);
  if (organizer || attendees.length > 0) {
    item.ics = {
      ...(organizer ? { organizer } : {}),
      ...(attendees.length > 0 ? { attendees } : {}),
    };
  }
  if (categoryNames.length > 0) item.categoryNames = categoryNames;

  // ---- per-occurrence component (RECURRENCE-ID): override patch or cancellation skip
  if (recIdProp) {
    parseOverrideComponent(comp, { kind, ident, uid, recIdProp, tzid: prop(props, 'TZID')?.value ?? null, item, ctx, status, props });
    return;
  }

  // ---- RRULE
  let rule = null;
  const rruleProps = propAll(props, 'RRULE');
  if (rruleProps.length > 1) {
    // Refuse the recurrence rather than arbitrarily pick a first: the item survives as a one-off.
    note('ics_multiple_rrule', `${label} ${ident} carries ${rruleProps.length} RRULEs; the recurrence was not imported and the item was kept as a one-off.`);
  } else if (rruleProps.length === 1) {
    const parsed = parseRRule(rruleProps[0].value);
    if (parsed.ok) rule = parsed.parts;
    else note('ics_unsupported_rrule', `${label} ${ident}: RRULE not imported (${parsed.reason}).`);
  }

  const ctxProps = { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice, label, isEvent, item, status };
  if (isEvent) buildEvent(comp, ctxProps);
  else buildTask(comp, ctxProps);
  if (!ctxProps.skip) (isEvent ? ctx.events : ctx.tasks).push(item);

  // ---- EXDATE (series-level skips) & RDATE (explicit extra recurrence dates)
  const collectDateList = (propName, field, badCode) => {
    for (const p of propAll(props, propName)) {
      const propTzid = p.params?.TZID ?? null;
      const zone = item.zone ?? defaultZone;
      let srcZone = zone;
      if (propTzid) {
        const tzNotes = [];
        srcZone = resolveZoneFromTZID(propTzid, vtimezoneOffsets, zone, tzNotes);
        for (const msg of tzNotes) notice('ics_tz_fallback', `${label} ${ident}: ${propName} ${msg}`);
      }
      for (const raw of String(p.value).split(',')) {
        const v = raw.trim();
        if (!v) continue;
        const ev = parseICSDateValue(v, p.params?.['VALUE']);
        if (!ev) {
          notice(badCode, `${label} ${ident}: ${propName} “${v}” is malformed and was skipped.`);
          continue;
        }
        if (ev.kind === 'date') {
          pushUnique(item, field, ev.date);
          continue;
        }
        if (ev.utc) {
          const civil = instantToCivil(Date.parse(`${ev.date}T${ev.time}:00Z`), zone);
          pushUnique(item, field, `${civil.date}T${civil.time}`);
        } else if (propTzid && srcZone !== zone) {
          const ms = civilToInstant(ev.date, ev.time, srcZone).epochMs;
          const civil = instantToCivil(ms, zone);
          pushUnique(item, field, `${civil.date}T${civil.time}`);
        } else {
          pushUnique(item, field, `${ev.date}T${ev.time}`);
        }
      }
    }
  };
  collectDateList('EXDATE', 'exdates', 'ics_bad_exdate');
  collectDateList('RDATE', 'rdates', 'ics_bad_rdate');
}

function pushUnique(item, field, value) {
  item[field] = item[field] ?? [];
  if (!item[field].includes(value)) item[field].push(value);
}

function quoteParam(value) {
  const s = String(value ?? '').replace(/[\r\n"]/g, '');
  return /[;:,]/.test(s) ? `"${s}"` : s;
}

function parseValarmMinutes(alarmComp) {
  const trig = prop(flatten(alarmComp), 'TRIGGER');
  if (!trig) return null;
  const val = String(trig.value).trim().toUpperCase();
  if (val === 'PT0S' || val === '-PT0S' || val === 'PT0M' || val === '-PT0M') return 0;
  const m = /^-P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(val);
  if (!m) return null;
  const mins = (Number(m[1] || 0) * 7 * 1440)
    + (Number(m[2] || 0) * 1440)
    + (Number(m[3] || 0) * 60)
    + Number(m[4] || 0)
    + Math.round(Number(m[5] || 0) / 60);
  return mins >= 0 && mins <= 40320 ? mins : null;
}

function parsePerson(p, isAttendee) {
  const rawVal = String(p.value ?? '').trim();
  if (!rawVal) return null;
  const email = rawVal.replace(/^mailto:/i, '').trim();
  if (!email) return null;
  const out = { email };
  const cn = p.params?.CN ? unescapeText(String(p.params.CN)).trim() : '';
  if (cn) out.name = cn;
  if (isAttendee && p.params?.PARTSTAT) {
    const ps = String(p.params.PARTSTAT).trim().toUpperCase();
    if (ps) out.partstat = ps;
  }
  return out;
}

function parseOverrideComponent(comp, a) {
  const { kind, ident, uid, recIdProp, item, ctx, status, props } = a;
  const { note, notice, defaultZone, vtimezoneOffsets } = ctx;
  const isEvent = kind === 'event';
  const rv = parseICSDateValue(recIdProp.value, recIdProp.params?.['VALUE']);
  if (!rv) {
    note('ics_bad_recurrence_id', `${kind} ${ident}: RECURRENCE-ID “${recIdProp.value}” is malformed; the exception was skipped.`);
    return;
  }
  const key = rv.kind === 'date' ? rv.date : `${rv.date}T${rv.time}`;
  // What importInto needs to align an exception with its series: a UTC-form RECURRENCE-ID must
  // be re-keyed to the series zone's wall clock (planner occurrence keys are zone-civil), and a
  // floating wall clock must be resolved in the series zone rather than defaultZone.
  const keyUtc = rv.utc === true;
  const keyMs = keyUtc ? Date.parse(`${rv.date}T${rv.time}:00Z`) : null;
  let floatingStart = null;
  if (status === 'CANCELLED') {
    ctx.exceptions.push({ uid, kind, key, allDay: rv.kind === 'date', cancelled: true, keyUtc, keyMs });
    return;
  }
  const zoneNotes = [];
  const patch = {};
  const dtstartProp = prop(props, 'DTSTART');
  const dtendProp = prop(props, 'DTEND');

  if (isEvent) {
    const startProp = dtstartProp ?? recIdProp;
    // RECURRENCE-ID gives the original occurrence's key (the v2 override key); the exception's
    // own DTSTART carries the shifted time — falling back to the key when DTSTART is absent
    // or malformed (an exception that only re-states the original occurrence).
    const startParsed = dtstartProp ? parseICSDateValue(dtstartProp.value, dtstartProp.params?.['VALUE']) : null;
    if (dtstartProp && !startParsed) {
      note('ics_bad_dtstart', `${ident}: malformed DTSTART on the exception; the RECURRENCE-ID occurrence time was kept.`);
    }
    const start = startParsed ?? rv;
    const allDay = rv.kind === 'date' || startProp.params?.['VALUE'] === 'DATE';
    if (allDay) {
      patch.allDay = true;
      patch.start = start.date;
      const dtend = dtendProp ? parseICSDateValue(dtendProp.value, dtendProp.params?.['VALUE']) : null;
      const durProp = dtendProp ? null : prop(props, 'DURATION');
      const durEnd = durProp ? allDayEndFromDuration(start.date, parseDuration(durProp.value)) : null;
      if (durProp && !durEnd) {
        notice('ics_bad_duration', `${ident}: DURATION “${durProp.value}” on the exception is not a whole number of days; one day was assumed.`);
      }
      patch.end = dtend ? addDays(dtend.date, -1) : durEnd ?? start.date;
      // An inverted span would be dropped by doc.js; keep the occurrence one day long instead.
      if (patch.end < patch.start) patch.end = patch.start;
    } else {
      const tzid = startProp.params?.TZID ?? recIdProp.params?.TZID ?? a.tzid;
      const z = start.utc ? 'UTC' : resolveZoneFromTZID(tzid, vtimezoneOffsets, defaultZone, zoneNotes);
      const startMs = start.utc
        ? Date.parse(`${start.date}T${start.time}:00Z`)
        : civilToInstant(start.date, start.time, z).epochMs;
      if (!start.utc && !tzid) {
        // Floating wall clock: remember it so importInto can resolve the patch in the SERIES'
        // zone — the defaultZone above is only a fallback for orphaned exceptions.
        floatingStart = { date: start.date, time: start.time };
      }
      let endMs;
      if (dtendProp) {
        const dtend = parseICSDateValue(dtendProp.value, dtendProp.params?.['VALUE']);
        if (!dtend || dtend.kind !== 'datetime') {
          notice('ics_bad_dtend', `${ident}: malformed DTEND on the exception ignored.`);
        } else if (dtend.utc) endMs = Date.parse(`${dtend.date}T${dtend.time}:00Z`);
        else {
          const ez = resolveZoneFromTZID(dtendProp.params?.TZID ?? startProp.params?.TZID ?? a.tzid, vtimezoneOffsets, z, zoneNotes);
          endMs = civilToInstant(dtend.date, dtend.time, ez).epochMs;
        }
      }
      if (endMs === undefined) {
        const durProp = prop(props, 'DURATION');
        const dur = durProp ? parseDuration(durProp.value) : null;
        endMs = dur ? addDuration(startMs, dur, z) : startMs + 60 * 60000;
        if (!dur) {
          if (durProp) notice('ics_bad_duration', `${ident}: DURATION “${durProp.value}” on the exception is malformed; a 1-hour default was assumed.`);
          else notice('ics_no_end', `${ident}: the exception has no DTEND or DURATION; a 1-hour default was assumed.`);
        }
      }
      patch.start = toStoredInstant(startMs);
      patch.end = toStoredInstant(endMs);
      // No zone in the patch: OVERRIDE_KEYS_BY_KIND has no zone for either kind, and the
      // instants above already carry the exception's own zone resolution.
    }
  } else {
    const dueProp = prop(props, 'DUE') ?? dtstartProp ?? recIdProp;
    const due = parseICSDateValue(dueProp.value, dueProp.params?.['VALUE']);
    if (!due) {
      note('ics_bad_due', `${ident}: malformed due value on the exception ignored.`);
    } else if (due.kind === 'date') {
      patch.due = due.date;
    } else {
      const tzid = dueProp.params?.TZID ?? a.tzid;
      const z = due.utc ? 'UTC' : resolveZoneFromTZID(tzid, vtimezoneOffsets, defaultZone, zoneNotes);
      patch.due = toStoredInstant(due.utc ? Date.parse(`${due.date}T${due.time}:00Z`) : civilToInstant(due.date, due.time, z).epochMs);
      if (!due.utc && !tzid) floatingStart = { date: due.date, time: due.time };
    }
  }
  // The exception component restates the whole VEVENT/VTODO — carry its SUMMARY and DESCRIPTION
  // into the patch (both are valid override keys). Dropping them would silently lose a renamed
  // occurrence's new title on import; serializeOverride already writes patch.title back out.
  const sumProp = prop(props, 'SUMMARY');
  if (sumProp) patch.title = unescapeText(String(sumProp.value));
  const descProp = prop(props, 'DESCRIPTION');
  if (descProp) patch.description = unescapeText(String(descProp.value));
  for (const n of zoneNotes) notice('ics_tzid_fallback', n);
  ctx.exceptions.push({ uid, kind, key, allDay: rv.kind === 'date', cancelled: false, patch, keyUtc, keyMs, floatingStart });
}

function buildEvent(comp, a) {
  const { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice, item } = a;
  const dtstartProp = prop(props, 'DTSTART');
  const dtstart = dtstartProp ? parseICSDateValue(dtstartProp.value, dtstartProp.params?.['VALUE']) : null;
  if (!dtstart) {
    note('ics_missing_dtstart', `event ${ident} has no usable DTSTART and was skipped.`);
    a.skip = true;
    return;
  }
  const allDay = dtstart.kind === 'date' || dtstartProp.params?.['VALUE'] === 'DATE';

  if (allDay) {
    item.allDay = true;
    item.start = dtstart.date;
    const dtendProp = prop(props, 'DTEND');
    let end = dtstart.date;
    if (dtendProp) {
      const dtend = parseICSDateValue(dtendProp.value, dtendProp.params?.['VALUE']);
      if (!dtend) notice('ics_bad_dtend', `${ident}: malformed DTEND ignored.`);
      else {
        if (dtend.kind === 'datetime') notice('ics_mixed_allday', `${ident}: DTEND is a date-time on an all-day DTSTART; its time was dropped.`);
        end = addDays(dtend.date, -1); // Google's exclusive end -> the inclusive v2 end
      }
    } else {
      // No DTEND: an all-day DURATION is whole days (P1D = the start day only, P3D = three days).
      const durProp = prop(props, 'DURATION');
      if (durProp) {
        const durEnd = allDayEndFromDuration(dtstart.date, parseDuration(durProp.value));
        if (durEnd) end = durEnd;
        else notice('ics_bad_duration', `${ident}: DURATION “${durProp.value}” is not a whole number of days for an all-day event; one day was assumed.`);
      }
    }
    if (end < item.start) {
      // Mirror doc.js's repair (an all-day event cannot end before it starts) so the stored item
      // is already normalized — a downstream repair would break re-import dedup.
      notice('ics_bad_span', `${ident}: DTEND is not after DTSTART; the all-day event's end was set to its start.`);
      end = item.start;
    }
    item.end = end;
    if (rule) {
      // The all-day anchor is a civil date with no time: checkRule refuses an instant UNTIL here.
      applyImportedRule(item, rule, { date: item.start, time: null }, null, {}, { ident, note, notice });
    }
    return;
  }

  // timed
  let zone;
  if (dtstart.utc) zone = 'UTC';
  else if (dtstartProp.params?.TZID) zone = resolveZoneFromTZID(dtstartProp.params.TZID, vtimezoneOffsets, defaultZone, a.zoneNotes = []);
  else {
    zone = defaultZone;
    notice('ics_floating_time', `${ident}: DTSTART has no timezone; “${defaultZone}” assumed.`);
  }
  item.zone = zone;
  const startMs = dtstart.utc ? Date.parse(`${dtstart.date}T${dtstart.time}:00Z`) : civilToInstant(dtstart.date, dtstart.time, zone).epochMs;
  item.start = toStoredInstant(startMs);

  let endMs;
  const dtendProp = prop(props, 'DTEND');
  if (dtendProp) {
    const dtend = parseICSDateValue(dtendProp.value, dtendProp.params?.['VALUE']);
    if (!dtend || dtend.kind !== 'datetime') notice('ics_bad_dtend', `${ident}: malformed DTEND ignored.`);
    else if (dtend.utc) endMs = Date.parse(`${dtend.date}T${dtend.time}:00Z`);
    else {
      const ez = resolveZoneFromTZID(dtendProp.params?.TZID ?? dtstartProp.params?.TZID ?? null, vtimezoneOffsets, zone, a.zoneNotes);
      if (ez !== zone) notice('ics_mixed_zones', `${ident}: DTEND is in “${ez}” while DTSTART is in “${zone}”; both are kept as instants.`);
      endMs = civilToInstant(dtend.date, dtend.time, ez).epochMs;
    }
  }
  if (endMs === undefined) {
    const durProp = prop(props, 'DURATION');
    const dur = durProp ? parseDuration(durProp.value) : null;
    if (dur) endMs = addDuration(startMs, dur, zone);
    else {
      endMs = startMs + 60 * 60000;
      if (durProp) notice('ics_bad_duration', `${ident}: DURATION “${durProp.value}” is malformed; a 1-hour default was assumed.`);
      else notice('ics_no_end', `${ident}: no DTEND or DURATION; a 1-hour default was assumed.`);
    }
  }
  // Compare at the stored minute precision: a sub-minute span (DURATION:PT30S) floors to zero
  // length, which doc.js would repair downstream and so break re-import dedup.
  if (Math.floor(endMs / 60000) <= Math.floor(startMs / 60000)) {
    // Mirror doc.js's repair (a span of at least 60 minutes) so the stored item is already
    // normalized — a downstream repair would break re-import dedup.
    notice('ics_bad_span', `${ident}: DTEND is not after DTSTART; the event was given a 60-minute span.`);
    endMs = startMs + 60 * 60000;
  }
  item.end = toStoredInstant(endMs);

  if (rule) {
    const s = instantToCivil(startMs, zone);
    const e = instantToCivil(endMs, zone);
    applyImportedRule(item, rule, { date: s.date, time: s.time }, zone,
      { localStart: `${s.date}T${s.time}`, localEnd: `${e.date}T${e.time}` }, { ident, note, notice });
  }
  for (const n of a.zoneNotes ?? []) notice('ics_tzid_fallback', n);
}

function buildTask(comp, a) {
  const { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice, item, status } = a;
  if (status === 'COMPLETED') {
    item.done = true;
    const completedProp = prop(props, 'COMPLETED');
    if (completedProp) {
      const cv = parseICSDateValue(completedProp.value, completedProp.params?.['VALUE']);
      if (cv && cv.kind === 'datetime') {
        item.doneAt = cv.utc
          ? toStoredInstant(Date.parse(`${cv.date}T${cv.time}:00Z`))
          : toStoredInstant(civilToInstant(cv.date, cv.time, defaultZone).epochMs);
      } else {
        notice('ics_bad_completed', `${ident}: malformed COMPLETED; the completion timestamp was not stored.`);
      }
    } else {
      notice('ics_no_completed', `${ident}: marked COMPLETED without a COMPLETED timestamp.`);
    }
    if (rule) {
      // The planner tracks a repeating task's completion PER OCCURRENCE (completions[day]) and
      // never trusts the series-level `done` field for repeating tasks — without this report the
      // completion would vanish silently.
      notice('ics_recurring_completion', `${ident}: a repeating task's completion is per-occurrence in the planner; ICS has a single series-level COMPLETED, so no occurrence is marked done (done/doneAt are kept on the item).`);
    }
  }
  const percent = prop(props, 'PERCENT');
  if (percent) notice('ics_percent', `${ident}: PERCENT=${percent.value} ignored — the planner has no percent-complete.`);
  const dueOnly = prop(props, 'DUE');
  const startOnly = prop(props, 'DTSTART');
  if (dueOnly && startOnly) {
    notice('ics_task_start', `${ident}: VTODO has both DTSTART and DUE; the planner stores only a due date.`);
  } else if (startOnly && !dueOnly) {
    notice('ics_task_due_from_start', `${ident}: VTODO has DTSTART but no DUE; the planner stores only a due date, so the start was used as the due.`);
  }

  const dueProp = dueOnly ?? startOnly;
  if (!dueProp) {
    notice('ics_task_no_due', `${ident}: no DUE or DTSTART; doc normalize will place it on today.`);
    if (rule) {
      note('ics_recurring_no_due', `${ident}: a recurring task without a due date cannot anchor its rule; the rule was dropped.`);
      return;
    }
    return;
  }
  const due = parseICSDateValue(dueProp.value, dueProp.params?.['VALUE']);
  if (!due) {
    note('ics_bad_due', `${ident}: malformed ${dueProp.name} “${dueProp.value}” ignored.`);
    return;
  }
  if (due.kind === 'date') {
    item.due = due.date;
    if (rule) {
      // A date-only due is a civil anchor with no time: checkRule refuses an instant UNTIL here.
      applyImportedRule(item, rule, { date: item.due, time: null }, null, {}, { ident, note, notice });
    }
    return;
  }
  let zone;
  if (due.utc) zone = 'UTC';
  else if (dueProp.params?.TZID) zone = resolveZoneFromTZID(dueProp.params.TZID, vtimezoneOffsets, defaultZone, a.zoneNotes = []);
  else {
    zone = defaultZone;
    notice('ics_floating_time', `${ident}: due time has no timezone; “${defaultZone}” assumed.`);
  }
  const dueMs = due.utc ? Date.parse(`${due.date}T${due.time}:00Z`) : civilToInstant(due.date, due.time, zone).epochMs;
  item.zone = zone;
  item.due = toStoredInstant(dueMs);
  if (rule) {
    const dc = instantToCivil(dueMs, zone);
    applyImportedRule(item, rule, { date: dc.date, time: dc.time }, zone,
      { localDue: `${dc.date}T${dc.time}` }, { ident, note, notice });
  }
  for (const n of a.zoneNotes ?? []) notice('ics_tzid_fallback', n);
}

/**
 * Validate one imported RRULE against the item's REAL anchor and zone with the shared core
 * (rule.js checkRule + compileRule), then store the canonical rule. On success item.recurrence
 * gets the canonical v3 rule plus the caller's anchor keys (localStart/localEnd/localDue). On any
 * fatal problem — including an UNTIL before the item's actual first start, which only compileRule
 * can see with the zone — the rule is refused (ics_unsupported_rrule) and the item stays a one-off.
 * The rest of the imported document is never affected. Shared non-fatal notes (anchor_mismatch,
 * no_repeats) are reported as notices; the rule is kept. A date-only UNTIL on a timed series keeps
 * its civil date, as before.
 * @param {object} item the item being built; its recurrence is set here or left unset
 * @param {object} wireParts strict wire parts from parseRRule (no anchor keys)
 * @param {{ date: string, time: (string|null) }} anchor the item's real local anchor
 * @param {?string} zone the item's effective zone (null for civil anchors)
 * @param {object} anchorKeys anchor keys to store alongside the rule ({} for civil anchors)
 */
function applyImportedRule(item, wireParts, anchor, zone, anchorKeys, { ident, note, notice }) {
  const title = item.title || ident;
  const refuse = (message) => {
    note('ics_unsupported_rrule', `${title}: RRULE not imported (${message}); the item was kept as a one-off.`);
    delete item.recurrence;
  };
  let checked;
  try {
    checked = checkRule(wireParts, anchor);
  } catch (e) {
    // The anchor comes from the parsed item, so this cannot happen — but an import never throws.
    refuse(e instanceof CalendarError ? e.message : String(e));
    return;
  }
  const fatal = checked.problems.find((p) => p.fatal);
  if (fatal || checked.rule === null) {
    refuse(fatal ? fatal.message : 'the rule could not be checked');
    return;
  }
  for (const p of checked.problems) {
    if (!p.fatal) notice(`ics_${p.code}`, `${title}: ${p.message}`);
  }
  let compiled;
  try {
    compiled = compileRule(checked.rule, anchor, zone);
  } catch (e) {
    refuse(e instanceof CalendarError ? e.message : String(e));
    return;
  }
  const zoneFatal = compiled.problems.find((p) => p.fatal);
  if (zoneFatal) {
    refuse(zoneFatal.message);
    return;
  }
  if (anchor.time !== null && typeof checked.rule.until === 'string' && checked.rule.until.length === 10) {
    notice('ics_bad_until', `${title}: UNTIL is date-only on a timed series; it was kept as the civil end date ${checked.rule.until}.`);
  }
  item.recurrence = { ...checked.rule, ...anchorKeys };
}

// ---------------------------------------------------------------- public: serializeICS

/**
 * Serialize a planner document to ICS text. Pure: the document is not modified.
 *
 * @param {object} doc a (normally normalized) planner document with `events`, `tasks` and
 *   `settings`.
 * @param {{ now?: number }} [options] `now` for DTSTAMP (default Date.now()).
 * @returns {{ text: string, warnings: string[] }}
 */
export function serializeICS(doc, options = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.events) || !Array.isArray(doc.tasks)) {
    throw new CalendarError('INVALID_DOCUMENT', 'ICS export needs a planner document with `events` and `tasks` arrays.');
  }
  const now = options.now ?? Date.now();
  const stamp = formatICSInstant(now);
  const warnings = [];
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  const tz = doc.settings?.timezone;
  if (tz && isValidZone(tz)) lines.push(`X-WR-TIMEZONE:${tz}`);
  else if (tz) warnings.push(`settings.timezone “${tz}” is not an IANA zone; X-WR-TIMEZONE omitted.`);

  const categories = Array.isArray(doc.categories) ? doc.categories : [];
  // The zone a zone-less timed item's generated occurrences are read in (as the planner does).
  const calendarZone = tz && isValidZone(tz) ? tz : 'UTC';
  const orderedEvents = [...doc.events].sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const orderedTasks = [...doc.tasks].sort((a, b) => String(a.due ?? '').localeCompare(String(b.due ?? '')));
  const uids = assignExportUids(orderedEvents, orderedTasks, warnings);
  const ctx = { stamp, warnings, categories, calendarZone, uids };
  for (const item of orderedEvents) lines.push(...serializeItem(item, 'event', ctx));
  for (const item of orderedTasks) lines.push(...serializeItem(item, 'task', ctx));
  lines.push('END:VCALENDAR');
  return { text: lines.map(foldLine).join('\r\n') + '\r\n', warnings };
}

function exportZone(item, warnings, label) {
  const zone = item.zone;
  if (zone && isValidZone(zone) && !/^[+-]\d{2}:\d{2}$/.test(zone)) return zone;
  if (zone) warnings.push(`${label} “${item.title}”: zone “${zone}” is not an IANA name; its times exported as UTC.`);
  else warnings.push(`${label} “${item.title}”: no zone stored; its times exported as UTC.`);
  return null; // -> UTC
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A v2 local key (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`) as an ICS date or date-time value.
 * The timed form always gains `:00` seconds — the stored keys carry none.
 */
function icsLocalValue(key) {
  return DATE_ONLY.test(key) ? toICSDate(key) : `${toICSDate(key.slice(0, 10))}T${key.slice(11, 16).replace(':', '')}00`;
}

function dueLine(value, zone) {
  if (DATE_ONLY.test(value)) return `DUE;VALUE=DATE:${toICSDate(value)}`;
  if (zone) {
    const d = instantToCivil(parseInstant(value), zone);
    return `DUE;TZID=${zone}:${toICSDate(d.date)}T${d.time.replace(':', '')}00`;
  }
  return `DUE:${formatICSInstant(parseInstant(value))}`;
}

function startEndLines(item, start, end, zone) {
  const lines = [];
  const allDay = DATE_ONLY.test(start) || DATE_ONLY.test(end);
  if (allDay) {
    const s = DATE_ONLY.test(start) ? start : start.slice(0, 10);
    const e = DATE_ONLY.test(end) ? end : end.slice(0, 10);
    lines.push(`DTSTART;VALUE=DATE:${toICSDate(s)}`);
    lines.push(`DTEND;VALUE=DATE:${toICSDate(addDays(e, 1))}`); // Google's exclusive end
    return lines;
  }
  if (zone) {
    const s = instantToCivil(parseInstant(start), zone);
    const e = instantToCivil(parseInstant(end), zone);
    lines.push(`DTSTART;TZID=${zone}:${toICSDate(s.date)}T${s.time.replace(':', '')}00`);
    lines.push(`DTEND;TZID=${zone}:${toICSDate(e.date)}T${e.time.replace(':', '')}00`);
  } else {
    lines.push(`DTSTART:${formatICSInstant(parseInstant(start))}`);
    lines.push(`DTEND:${formatICSInstant(parseInstant(end))}`);
  }
  return lines;
}

/**
 * The UID a planner item exports. Imported items carry their original semantic ICS UID in the
 * opaque `ics.uid` envelope (doc.js keeps unknown item keys verbatim); a malformed envelope
 * (non-object, non-string, or blank uid) safely falls back to the internal id. The call site
 * TEXT-escapes the result, so any content stays on one (folded) line.
 */
function exportUid(item) {
  const env = item.ics;
  if (env && typeof env === 'object' && !Array.isArray(env) && typeof env.uid === 'string') {
    const uid = env.uid.trim();
    if (uid) return uid;
  }
  return item.id;
}

/** The UID line for one item: its document-wide assignment, or its own export UID. */
function uidLine(item, uids) {
  const uid = uids?.has(item.id) ? uids.get(item.id) : exportUid(item);
  return `UID:${escapeText(uid)}`;
}

/**
 * Resolve the UID every item exports, once per document, in export order (events by start,
 * then tasks by due — the order serializeICS writes them in, stable for equal keys).
 *
 * Two stored items can carry the same original UID (a changed re-import adds a second item
 * rather than updating the first). Exporting both under one UID would let a receiving calendar
 * merge them. The first claimant keeps the original; a collision falls back to the item's
 * internal id, uniquified with a numeric suffix if that is taken too. Master and its override
 * components all read the same assignment, and every collision is reported.
 */
function assignExportUids(orderedEvents, orderedTasks, warnings) {
  const uids = new Map();
  const used = new Set();
  const assign = (item, label) => {
    const candidate = exportUid(item);
    // TEXT normalizes CRLF/CR to LF. Compare emitted values so distinct native strings
    // cannot become the same UID in the receiving calendar.
    const encoded = escapeText(candidate);
    if (!used.has(encoded)) {
      used.add(encoded);
      uids.set(item.id, candidate);
      return;
    }
    let fallback = String(item.id);
    let n = 2;
    while (used.has(escapeText(fallback))) {
      fallback = `${item.id}_${n}`;
      n += 1;
    }
    used.add(escapeText(fallback));
    uids.set(item.id, fallback);
    warnings.push(`${label} “${item.title}”: its ICS UID “${candidate}” is already exported by another item; it exports as “${fallback}” so the two are not merged.`);
  };
  for (const item of orderedEvents) assign(item, 'event');
  for (const item of orderedTasks) assign(item, 'task');
  return uids;
}

const byWeekdayOrder = (a, b) => CANONICAL_WEEKDAYS.indexOf(a) - CANONICAL_WEEKDAYS.indexOf(b);
const RE_STORED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * A UTC instant as a compact ICS date-time with its seconds intact — the form an exact UNTIL
 * cutoff needs. formatICSInstant floors to the minute and keeps serving DTSTART/DTSTAMP; a cutoff
 * must never pass through it. Returns null when the instant is not a real value or falls outside
 * the four-digit years an ICS UTC date-time can carry.
 */
function formatUntilUTC(epochMs) {
  if (!Number.isFinite(epochMs) || Math.abs(epochMs) > 8.64e15) return null;
  const d = new Date(epochMs);
  const year = d.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

/**
 * The UNTIL wire value for one stored cutoff, or null when it cannot be represented (warned).
 * An exact stored instant ('YYYY-MM-DDTHH:MM:SSZ') exports as that exact compact UTC string —
 * seconds included, never floored, and never fed to a civil-date API. A civil date exports as a
 * DATE for an all-day event or a date-only task. On timed items it becomes the last real second
 * of that day in the effective placement zone. A fresh projection leaves the caller's document
 * unchanged.
 */
function exportUntilValue(item, kind, until, { warnings, calendarZone }) {
  const label = kind === 'event' ? 'event' : 'task';
  if (typeof until === 'string' && RE_STORED_INSTANT.test(until)) {
    const exact = formatUntilUTC(parseInstant(until));
    if (exact === null) {
      warnings.push(`${label} “${item.title}”: RRULE UNTIL ${until} falls outside the four-digit years an ICS UTC date-time can carry; it was not exported.`);
    }
    return exact;
  }
  if (typeof until !== 'string' || !DATE_ONLY.test(until)) {
    warnings.push(`${label} “${item.title}”: RRULE UNTIL ${JSON.stringify(until ?? null)} has a shape this exporter cannot represent; it was not exported.`);
    return null;
  }
  const civilAnchor = kind === 'event'
    ? item.allDay === true || DATE_ONLY.test(String(item.start))
    : DATE_ONLY.test(String(item.due));
  if (!civilAnchor) {
    let zone;
    try {
      zone = projectItem({ ...item }, kind, calendarZone).zone;
    } catch {
      // An unplaceable raw item still exports: fall back to its own zone, else the calendar zone.
      zone = typeof item.zone === 'string' && isValidZone(item.zone) ? item.zone : calendarZone;
    }
    // The true end of the civil day: the NEXT civil day's 00:00 minus one second. Resolving
    // 23:59 directly is wrong twice over — inside a late-night DST gap it shifts onto the next
    // day (Nuuk 2027-03-27 would admit an extra Mar 28 00:30 occurrence), and inside a fold it
    // lands on the earlier pass, ending the day an hour short. The final year has no next civil
    // day (addDays would leave four digits), so it keeps the last-minute form, later fold.
    // A wholly skipped end date (Apia 2011-12-30) remains a fidelity gap: a scalar UTC cutoff
    // cannot distinguish its gap-shifted native start from the following day's start.
    const wire = until === '9999-12-31'
      ? formatUntilUTC(civilToInstant(until, '23:59', zone, 'later').epochMs + 59_000)
      : formatUntilUTC(civilToInstant(addDays(until, 1), '00:00', zone).epochMs - 1000);
    if (wire === null) {
      warnings.push(`${label} “${item.title}”: the civil cutoff ${until} 23:59:59 in ${String(zone)} falls outside the four-digit years an ICS UTC date-time can carry; UNTIL was not exported.`);
      return null;
    }
    return wire;
  }
  return toICSDate(until);
}

function serializeItem(item, kind, ctx) {
  const { stamp, warnings, categories, uids } = ctx;
  const isEvent = kind === 'event';
  const label = isEvent ? 'event' : 'task';
  const lines = [`BEGIN:${isEvent ? 'VEVENT' : 'VTODO'}`, uidLine(item, uids), `DTSTAMP:${stamp}`];
  if (item.title) lines.push(`SUMMARY:${escapeText(item.title)}`);
  if (item.description) lines.push(`DESCRIPTION:${escapeText(item.description)}`);
  if (item.location) lines.push(`LOCATION:${escapeText(item.location)}`);
  if (item.url) lines.push(`URL:${item.url}`);
  if (isEvent && item.status) lines.push(`STATUS:${String(item.status).toUpperCase()}`);
  if (isEvent && item.transp) lines.push(`TRANSP:${String(item.transp).toUpperCase()}`);
  if (item.ics?.organizer?.email) {
    const o = item.ics.organizer;
    const cn = o.name ? `;CN=${quoteParam(o.name)}` : '';
    lines.push(`ORGANIZER${cn}:mailto:${o.email}`);
  }
  if (Array.isArray(item.ics?.attendees)) {
    for (const att of item.ics.attendees) {
      if (!att?.email) continue;
      const cn = att.name ? `;CN=${quoteParam(att.name)}` : '';
      const ps = att.partstat ? `;PARTSTAT=${att.partstat}` : '';
      lines.push(`ATTENDEE${cn}${ps}:mailto:${att.email}`);
    }
  }
  // Categories: the planner stores one category id, ICS carries names. Resolve through the
  // document's categories — an unresolvable id is warned about, never silently dropped.
  if (item.categoryId) {
    const cat = (categories ?? []).find((c) => c && c.id === item.categoryId);
    if (cat) lines.push(`CATEGORIES:${escapeText(String(cat.name ?? ''))}`);
    else warnings.push(`${label} “${item.title}”: category “${item.categoryId}” was not found in the document; it was not exported.`);
  }

  if (isEvent) {
    lines.push(...startEndLines(item, item.start, item.end, exportZone(item, warnings, label)));
  } else {
    const zone = exportZone(item, warnings, label);
    if (item.due) lines.push(dueLine(item.due, zone));
    if (item.done === true) {
      lines.push('STATUS:COMPLETED');
      const doneAt = item.doneAt && isValidInstant(item.doneAt) ? item.doneAt : null;
      lines.push(`COMPLETED:${doneAt ? formatICSInstant(parseInstant(doneAt)) : stamp}`);
    }
  }

  const rec = item.recurrence;
  if (rec && rec.freq) {
    const FREQ_EXPORT = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' };
    const freq = FREQ_EXPORT[rec.freq] ?? null;
    if (!freq) {
      warnings.push(`${label} “${item.title}”: RRULE FREQ=${String(rec.freq)} has no ICS form in this subset; the rule was not exported.`);
    } else {
      const rrule = [`FREQ=${freq}`];
      if (Number.isInteger(rec.interval) && rec.interval > 1) rrule.push(`INTERVAL=${rec.interval}`);
      // MO is the RFC default and stays off the wire; any other stored week start must be written.
      if (typeof rec.wkst === 'string' && CANONICAL_WEEKDAYS.includes(rec.wkst) && rec.wkst !== 'MO') {
        rrule.push(`WKST=${rec.wkst}`);
      }
      if (Array.isArray(rec.byMonth) && rec.byMonth.length > 0) {
        const months = rec.byMonth.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12);
        if (months.length > 0) rrule.push(`BYMONTH=${months.join(',')}`);
      }
      if (Array.isArray(rec.byMonthDay) && rec.byMonthDay.length > 0) {
        const mdays = rec.byMonthDay.filter((d) => Number.isInteger(d) && d !== 0 && d >= -31 && d <= 31);
        if (mdays.length > 0) rrule.push(`BYMONTHDAY=${mdays.join(',')}`);
      }
      if (Array.isArray(rec.byDay) && rec.byDay.length > 0) {
        const RE_EXPORT_BYDAY = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/;
        const days = rec.byDay.filter((d) => typeof d === 'string' && RE_EXPORT_BYDAY.test(d));
        if (days.length > 0) {
          const plainOnly = days.every((d) => CANONICAL_WEEKDAYS.includes(d));
          rrule.push(`BYDAY=${(plainOnly ? days.sort(byWeekdayOrder) : days).join(',')}`);
        }
      }
      // COUNT stays COUNT: never enumerated, never converted into an UNTIL.
      if (rec.count !== undefined && rec.count !== null) {
        if (Number.isInteger(rec.count) && rec.count >= 1) rrule.push(`COUNT=${rec.count}`);
        else warnings.push(`${label} “${item.title}”: RRULE COUNT=${JSON.stringify(rec.count)} has no ICS form; it was not exported.`);
      }
      if (rec.until !== undefined && rec.until !== null) {
        const until = exportUntilValue(item, kind, rec.until, ctx);
        if (until) rrule.push(`UNTIL=${until}`);
      }
      lines.push(`RRULE:${rrule.join(';')}`);
    }
  }

  const isFixedOffset = Boolean(item.zone && /^[+-]\d{2}:\d{2}$/.test(item.zone) && isValidZone(item.zone));
  const zone = item.zone && isValidZone(item.zone) && !isFixedOffset ? item.zone : null;
  const emitDateList = (propName, list) => {
    for (const key of Array.isArray(list) ? list : []) {
      if (DATE_ONLY.test(key)) lines.push(`${propName};VALUE=DATE:${toICSDate(key)}`);
      else if (zone) lines.push(`${propName};TZID=${zone}:${icsLocalValue(key)}`);
      else if (isFixedOffset) {
        const ms = civilToInstant(key.slice(0, 10), key.slice(11, 16), item.zone).epochMs;
        lines.push(`${propName}:${formatICSInstant(ms)}`);
      } else {
        warnings.push(`${label} “${item.title}”: ${propName} “${key}” has no zone; exported as a floating date-time.`);
        lines.push(`${propName}:${icsLocalValue(key)}`);
      }
    }
  };
  emitDateList('RDATE', item.rdates);
  emitDateList('EXDATE', item.exdates);
  if (Array.isArray(item.reminders)) {
    for (const r of item.reminders) {
      if (!Number.isInteger(r?.minutes) || r.minutes < 0) continue;
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:-PT${r.minutes}M`, 'DESCRIPTION:Reminder', 'END:VALARM');
    }
  }

  const overrides = item.overrides;
  if (overrides && typeof overrides === 'object' && Object.keys(overrides).length > 0) {
    // One projection per item, on a throwaway copy: projectItem memoizes per object, and the
    // caller's document may be raw (mutable) input rather than a normalized one.
    const projection = projectItem({ ...item }, kind, ctx.calendarZone);
    for (const [key, patch] of Object.entries(overrides)) {
      lines.push(...serializeOverride(item, kind, key, patch, { stamp, zone, warnings, projection, uids }));
    }
  }
  if (item.color) warnings.push(`${label} “${item.title}”: color “${item.color}” has no ICS representation and was not exported.`);
  if (item.completions && Object.keys(item.completions).length > 0) {
    warnings.push(`task “${item.title}”: per-occurrence completions have no ICS representation and were not exported.`);
  }
  lines.push(`END:${isEvent ? 'VEVENT' : 'VTODO'}`);
  return lines;
}

/**
 * Where the occurrence an override targets actually renders — the computation model.js makes:
 * recurrence.js `occurrenceSpan` on the item's civil projection (patch applied, A-78 fallback to
 * the generated span for a patch it cannot use), then the patch's own stored instants as pins,
 * else the civil span resolved in the item's zone. A patch that changes only the title or
 * description has no bounds of its own: its occurrence is the one GENERATED at `key`, never the
 * series' first occurrence (exporting `patch.start ?? item.start` put every renamed occurrence on
 * the series start date, and a re-import then moved it there).
 * @returns {{ allDay: true, start: string, endInclusive: string } | { allDay: false, startMs: number, endMs: number }}
 */
function occurrenceBounds(projection, kind, key) {
  const civil = projection.item;
  const k = String(key);
  let generated;
  if (kind === 'task' || civil.allDay === true) generated = k.slice(0, 10);
  // A date-only key on a timed series (left by an allDay flip) day-matches the generated start.
  else generated = k.length > 10 ? k.slice(0, 16) : `${k}T${String(civil.start).slice(11, 16)}`;
  const projected = civil.overrides?.[key];
  const patch = projected && typeof projected === 'object' ? projected : {};
  const span = occurrenceSpan(civil, kind, generated, patch);
  if (span.allDay) return { allDay: true, start: span.startDate, endInclusive: addDays(span.endDate, -1) };

  const has = (field) => Object.prototype.hasOwnProperty.call(patch, field);
  const fromOverride = span.fromOverride === true;
  const pins = fromOverride ? (projection.patchPins.get(projected) ?? {}) : {};
  const startPin = fromOverride && has(kind === 'task' ? 'dueDate' : 'start') ? pins.start : undefined;
  const endPin = kind === 'event' && fromOverride && has('end') ? pins.end : undefined;
  const startCivil = `${span.startDate}T${span.startTime}`;
  const endCivil = `${span.endDate}T${span.endTime}`;
  let startMs;
  let endMs;
  if (startPin !== undefined) {
    startMs = startPin;
    endMs = kind === 'task' ? startPin
      : endPin ?? civilToInstant(span.endDate, span.endTime, projection.zone).epochMs;
  } else {
    const conv = civilSpanToInstants(startCivil, kind === 'task' ? startCivil : endCivil, projection.zone);
    startMs = conv.startMs;
    endMs = endPin ?? conv.endMs;
  }
  if (endMs < startMs) endMs = startMs;
  return { allDay: false, startMs, endMs };
}

function serializeOverride(item, kind, key, patch, ctx) {
  const { stamp, zone, warnings, projection, uids } = ctx;
  const isEvent = kind === 'event';
  let bounds;
  try {
    bounds = occurrenceBounds(projection, kind, key);
  } catch {
    // Only an item whose own schedule is unreadable gets here (a normalized one never does).
    warnings.push(`override ${key} of “${item.title}” could not be placed on the calendar; it was not exported.`);
    return [];
  }
  const lines = [`BEGIN:${isEvent ? 'VEVENT' : 'VTODO'}`, uidLine(item, uids), `DTSTAMP:${stamp}`];
  if (DATE_ONLY.test(key)) lines.push(`RECURRENCE-ID;VALUE=DATE:${toICSDate(key)}`);
  else if (zone) lines.push(`RECURRENCE-ID;TZID=${zone}:${icsLocalValue(key)}`);
  else {
    warnings.push(`override ${key} of “${item.title}” has no zone; its RECURRENCE-ID exported floating.`);
    lines.push(`RECURRENCE-ID:${icsLocalValue(key)}`);
  }
  if (patch.title !== undefined) lines.push(`SUMMARY:${escapeText(patch.title)}`);
  else if (item.title) lines.push(`SUMMARY:${escapeText(item.title)}`);
  if (patch.description !== undefined) lines.push(`DESCRIPTION:${escapeText(patch.description)}`);
  else if (item.description) lines.push(`DESCRIPTION:${escapeText(item.description)}`);
  if (isEvent) {
    lines.push(...(bounds.allDay
      ? startEndLines(item, bounds.start, bounds.endInclusive, zone)
      : startEndLines(item, toStoredInstant(bounds.startMs), toStoredInstant(bounds.endMs), zone)));
  } else {
    lines.push(bounds.allDay ? dueLine(bounds.start, zone) : dueLine(toStoredInstant(bounds.startMs), zone));
  }
  lines.push(`END:${isEvent ? 'VEVENT' : 'VTODO'}`);
  return lines;
}

// ---------------------------------------------------------------- public: importInto

function makeId(prefix, seed, taken) {
  const slug = String(seed).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'item';
  let id = `${prefix}_${slug}`;
  let n = 2;
  while (taken.has(id)) {
    id = `${prefix}_${slug}_${n}`;
    n += 1;
  }
  taken.add(id);
  return id;
}

const PALETTE_ORDER = ['pine', 'indigo', 'rose', 'amber', 'teal', 'plum', 'moss', 'slate'];

/** UTF-8 octet length of a string — the unit §3.5 (and mutate.js's documentTooLarge) counts in. */
function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}

/**
 * A conservative serialized-size estimate for one item about to be added: its own pretty-printed
 * text plus slack for the array indentation serialize() adds and any extra keys reorder() keeps.
 * The exact size check after the item loops catches anything the slack misses.
 */
function estimateItemBytes(item) {
  return utf8Bytes(JSON.stringify(item, null, 2)) + 128;
}

/**
 * The recurrence part of a duplicate signature: the shared ruleSignature of the item's PROJECTED
 * rule against its actual anchor and effective placement zone — 'none' for a one-off. Two rules
 * that generate the same starts sign the same whatever their spelling: a count, a civil date and
 * an exact UTC instant that end on the same occurrence collapse to one end, and BYDAY/interval/
 * WKST phase is compared as generated. Nothing stored is rewritten, and no rank or date comparison
 * happens here — the shared signature owns that. A fresh {...item} is projected on every call so
 * a raw, mutable recurrence object can never reuse a stale memoized projection. An invalid raw
 * rule propagates the compiler's error rather than signing as 'none' (which would fake a
 * duplicate); normalized documents never hit that.
 */
function recurrenceSig(item, kind, settingsZone) {
  const rec = item.recurrence;
  const rdates = Array.isArray(item.rdates) && item.rdates.length > 0 ? `;rdates=${[...item.rdates].sort().join(',')}` : '';
  if (rec === null || rec === undefined) return `none${rdates}`;
  const p = projectItem({ ...item }, kind, settingsZone);
  // The same anchor recurrence.js compiles against (seriesAnchor is private, so mirrored here).
  const anchor = kind === 'task'
    ? { date: p.item.dueDate, time: p.item.dueTime ?? null }
    : p.item.allDay
      ? { date: p.item.start, time: null }
      : { date: String(p.item.start).slice(0, 10), time: String(p.item.start).slice(11, 16) };
  return `${ruleSignature(p.item.recurrence, anchor, p.zone)}${rdates}`;
}

function eventSig(item, settingsTz) {
  return [
    String(item.title ?? '').trim().toLowerCase(),
    item.allDay === true ? 'allday' : 'timed',
    String(item.start ?? ''),
    String(item.end ?? ''),
    item.allDay === true ? '' : (item.zone ?? settingsTz ?? ''),
    recurrenceSig(item, 'event', settingsTz),
  ].join('|');
}

function taskSig(item, settingsTz) {
  return [
    String(item.title ?? '').trim().toLowerCase(),
    item.done === true ? 'done' : 'open',
    String(item.due ?? ''),
    item.zone ?? settingsTz ?? '',
    recurrenceSig(item, 'task', settingsTz),
  ].join('|');
}

/**
 * Drop the parts of an imported exception that merely restate its occurrence. RFC 5545 makes an
 * exception component carry DTSTART (and exporters repeat SUMMARY), so an occurrence that was
 * only renamed — including the planner's own title-only override after an export — arrives with
 * bounds equal to the generated occurrence and the series' title or description. Stored as-is,
 * those pin the occurrence: a later change to the series' time or title would no longer reach it,
 * and an export → import round trip would not give back the override it started from. Only exact
 * matches against what the series generates at `key` are dropped; anything else is kept.
 */
function dropRestatedFields(item, kind, key, patch) {
  if (typeof patch.title === 'string' && patch.title.trim() === item.title) delete patch.title;
  if (typeof patch.description === 'string' && patch.description === (item.description ?? '')) delete patch.description;
  const rec = item.recurrence;
  if (!rec) return;
  try {
    if (kind === 'task') {
      if (patch.due === undefined) return;
      const generated = DATE_ONLY.test(item.due) ? key
        : isValidCivilDateTime(rec.localDue) && item.zone
          ? toStoredInstant(civilToInstant(key, rec.localDue.slice(11, 16), item.zone).epochMs) : null;
      if (DATE_ONLY.test(key) && patch.due === generated) delete patch.due;
      return;
    }
    if (item.allDay === true) {
      if (patch.allDay === true && DATE_ONLY.test(key) && patch.start === key
        && patch.end === addDays(key, dayOrdinal(item.end) - dayOrdinal(item.start))) {
        delete patch.allDay;
        delete patch.start;
        delete patch.end;
      }
      return;
    }
    if (patch.allDay !== undefined || patch.start === undefined || patch.end === undefined) return;
    if (!isValidCivilDateTime(key) || !item.zone
      || !isValidCivilDateTime(rec.localStart) || !isValidCivilDateTime(rec.localEnd)) return;
    // The generated occurrence keeps the series' wall-clock duration (recurrence.js) and resolves
    // through the same civil-span conversion model.js uses.
    const minutes = Math.round((naiveCivilMs(rec.localEnd) - naiveCivilMs(rec.localStart)) / 60000);
    const conv = civilSpanToInstants(key, shiftCivil(key, minutes), item.zone);
    if (patch.start === toStoredInstant(conv.startMs) && patch.end === toStoredInstant(conv.endMs)) {
      delete patch.start;
      delete patch.end;
    }
  } catch {
    // A key that cannot be placed keeps every bound it came with.
  }
}

/**
 * Add parsed ICS items to a *clone* of `doc` — existing items are never edited or removed,
 * and an item already present (same schedule by the semantic signature above) is skipped,
 * not duplicated. Imported items keep their original UID in an opaque `ics.uid` field
 * (serializeICS writes it back out), but RECURRENCE-ID exceptions can only attach to series
 * imported by this same call; orphaned exceptions are reported.
 *
 * @param {object} doc the current document (not modified).
 * @param {ReturnType<typeof parseICS>} parsed output of {@link parseICS}.
 * @returns {{
 *   doc: object,
 *   added: { events: string[], tasks: string[], categories: string[] },
 *   skipped: { title: string, reason: string }[],
 *   issues: { level: string, code: string, message: string }[]
 * }}
 *   The returned doc is raw v2-shaped input (ids assigned); pass it through doc `normalize`
 *   to validate and repair it.
 */
export function importInto(doc, parsed, options = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.events) || !Array.isArray(doc.tasks)) {
    throw new CalendarError('INVALID_DOCUMENT', 'importInto needs a planner document with `events` and `tasks` arrays.');
  }
  const issues = [...(parsed.issues ?? [])];
  const notice = (code, message) => issues.push({ level: 'notice', code, message });
  const note = (code, message) => issues.push({ level: 'issue', code, message });

  const out = structuredClone(doc);
  out.events = [...(doc.events ?? [])];
  out.tasks = [...(doc.tasks ?? [])];
  out.categories = [...(doc.categories ?? [])];

  const taken = new Set([
    ...out.events.map((e) => e.id),
    ...out.tasks.map((t) => t.id),
    ...out.categories.map((c) => c.id),
  ]);
  const settingsTz = out.settings?.timezone ?? 'UTC';
  const added = { events: [], tasks: [], categories: [] };
  const updated = { events: [], tasks: [] };
  const skipped = [];
  const uidToId = new Map();
  const existingEventByUid = new Map();
  out.events.forEach((e, idx) => { if (e.ics?.uid) existingEventByUid.set(e.ics.uid, idx); });
  const existingTaskByUid = new Map();
  out.tasks.forEach((t, idx) => { if (t.ics?.uid) existingTaskByUid.set(t.ics.uid, idx); });

  // ---- planner limits (adversarial-review fix): an import may not push the document past the
  // same two limits the sheet save path refuses at (mutate.js: full planner, oversized document).
  // The import stops adding where a sheet save would be refused; existing items are never trimmed,
  // so an already-oversized planner keeps every item it has (it simply receives nothing new).
  const maxItems = resolveLimit(options.maxItems, LIMITS.maxItems);
  const maxSerializedBytes = resolveLimit(options.maxSerializedBytes, LIMITS.maxSerializedBytes);
  let itemRoom = maxItems - (doc.events.length + doc.tasks.length);
  let byteRoom;
  try {
    byteRoom = maxSerializedBytes - utf8Bytes(serialize(doc));
  } catch {
    // An input serialize() cannot order: fall back to the per-item estimate alone.
    byteRoom = maxSerializedBytes;
  }
  let limitHit = null; // 'items' | 'size' once the import must stop adding
  let blockedItems = 0; // non-duplicate items from the file that the limits kept out
  let blockedCats = 0; // categories from the file that the limits kept out

  // ---- categories, matched by name (blocked together with the items they would colour)
  // Categories are budgeted like items: one that does not fit is BLOCKED and reported, never
  // pushed through — the review found categories alone could carry plan.doc past the byte cap.
  const catByName = new Map(out.categories.map((c) => [String(c.name).toLowerCase(), c.id]));
  let order = out.categories.length;
  const catsAllowed = itemRoom > 0 && byteRoom > 0;
  for (const name of parsed.categoriesUsed ?? []) {
    const lower = name.toLowerCase();
    if (catByName.has(lower)) continue;
    if (!catsAllowed) {
      // A full or oversized planner blocks categories too — and says so (the review found this
      // silent: blockedCats was counted but surfaced in no message).
      blockedCats += 1;
      limitHit = limitHit ?? (itemRoom <= 0 ? 'items' : 'size');
      continue;
    }
    const id = makeId('c_ics', name, taken);
    const color = PALETTE_ORDER.find((c) => !out.categories.some((existing) => existing.color === c)) ?? 'slate';
    const cat = { id, name, color, order: order++ };
    const cost = estimateItemBytes(cat);
    if (byteRoom - cost < 0) {
      blockedCats += 1;
      limitHit = limitHit ?? 'size';
      continue;
    }
    out.categories.push(cat);
    catByName.set(lower, id);
    added.categories.push(id);
    byteRoom -= cost;
  }

  const existingEventSigs = new Set(out.events.map((e) => eventSig(e, settingsTz)));
  const existingTaskSigs = new Set(out.tasks.map((t) => taskSig(t, settingsTz)));
  const seenSigs = new Set();

  const attachCategory = (item) => {
    if (!Array.isArray(item.categoryNames)) return;
    const names = item.categoryNames;
    delete item.categoryNames;
    if (names.length > 1) {
      notice('ics_multi_category', `“${item.title}” lists categories ${names.join(', ')}; the planner keeps one — “${names[0]}” used.`);
    }
    const id = catByName.get(names[0].toLowerCase());
    if (id) item.categoryId = id;
  };

  // Added in file order, newest last — the exact-size safety net below trims from this tail.
  const addedOrder = [];
  const takeRoom = (item) => {
    if (limitHit) { blockedItems += 1; return false; }
    if (itemRoom <= 0) { limitHit = 'items'; blockedItems += 1; return false; }
    const cost = estimateItemBytes(item);
    if (byteRoom - cost < 0) { limitHit = 'size'; blockedItems += 1; return false; }
    itemRoom -= 1;
    byteRoom -= cost;
    return true;
  };

  const metaDiffers = (a, b, isTask) => (
    String(a.description ?? '') !== String(b.description ?? '')
    || String(a.location ?? '') !== String(b.location ?? '')
    || String(a.url ?? '') !== String(b.url ?? '')
    || (!isTask && String(a.status ?? '') !== String(b.status ?? ''))
    || (!isTask && String(a.transp ?? '') !== String(b.transp ?? ''))
    || JSON.stringify(a.reminders ?? []) !== JSON.stringify(b.reminders ?? [])
    || JSON.stringify(a.ics?.organizer ?? null) !== JSON.stringify(b.ics?.organizer ?? null)
    || JSON.stringify(a.ics?.attendees ?? []) !== JSON.stringify(b.ics?.attendees ?? [])
  );

  const mergeUnique = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];
  const updatedSnapshots = [];
  const unchangedById = new Map();

  for (const rawEvent of parsed.events) {
    const item = { ...rawEvent };
    attachCategory(item);
    const sig = eventSig(item, settingsTz);
    const uid = item.uid;
    if (uid && existingEventByUid.has(uid)) {
      const idx = existingEventByUid.get(uid);
      const cur = out.events[idx];
      if (sig === eventSig(cur, settingsTz) && !metaDiffers(cur, item, false)) {
        uidToId.set(uid, cur.id);
        unchangedById.set(cur.id, { kind: 'event', idx, uid, prev: structuredClone(cur), skippedIdx: skipped.length });
        skipped.push({ title: item.title || '(untitled)', reason: 'duplicate' });
        continue;
      }
      updatedSnapshots.push({ kind: 'event', idx, id: cur.id, uid, prev: structuredClone(cur) });
      const { uid: _u, ...rest } = item;
      const merged = {
        ...rest,
        id: cur.id,
        categoryId: rest.categoryId ?? cur.categoryId ?? null,
        color: cur.color ?? null,
        exdates: mergeUnique(cur.exdates, rest.exdates),
        overrides: { ...(cur.overrides ?? {}) },
        ics: { ...(cur.ics ?? {}), ...(rest.ics ?? {}), uid },
      };
      out.events[idx] = merged;
      uidToId.set(uid, cur.id);
      updated.events.push(cur.id);
      continue;
    }
    if (existingEventSigs.has(sig) || seenSigs.has(sig)) {
      skipped.push({ title: item.title || '(untitled)', reason: 'duplicate' });
      continue;
    }
    seenSigs.add(sig);
    const { uid: _u, ...rest } = item;
    rest.id = makeId('e_ics', uid || item.title || 'event', taken);
    if (uid || rest.ics) rest.ics = { ...(rest.ics ?? {}), ...(uid ? { uid } : {}) };
    if (!takeRoom(rest)) continue;
    if (uid) uidToId.set(uid, rest.id);
    addedOrder.push({ kind: 'event', id: rest.id, uid });
    out.events.push(rest);
    added.events.push(rest.id);
  }
  for (const rawTask of parsed.tasks) {
    const item = { ...rawTask };
    attachCategory(item);
    const sig = taskSig(item, settingsTz);
    const uid = item.uid;
    if (uid && existingTaskByUid.has(uid)) {
      const idx = existingTaskByUid.get(uid);
      const cur = out.tasks[idx];
      if (sig === taskSig(cur, settingsTz) && !metaDiffers(cur, item, true)
        && Boolean(cur.done) === Boolean(item.done)) {
        uidToId.set(uid, cur.id);
        unchangedById.set(cur.id, { kind: 'task', idx, uid, prev: structuredClone(cur), skippedIdx: skipped.length });
        skipped.push({ title: item.title || '(untitled)', reason: 'duplicate' });
        continue;
      }
      updatedSnapshots.push({ kind: 'task', idx, id: cur.id, uid, prev: structuredClone(cur) });
      const { uid: _u, ...rest } = item;
      const merged = {
        ...rest,
        id: cur.id,
        categoryId: rest.categoryId ?? cur.categoryId ?? null,
        color: cur.color ?? null,
        exdates: mergeUnique(cur.exdates, rest.exdates),
        overrides: { ...(cur.overrides ?? {}) },
        completions: cur.completions ? { ...cur.completions } : {},
        ics: { ...(cur.ics ?? {}), ...(rest.ics ?? {}), uid },
      };
      out.tasks[idx] = merged;
      uidToId.set(uid, cur.id);
      updated.tasks.push(cur.id);
      continue;
    }
    if (existingTaskSigs.has(sig) || seenSigs.has(sig)) {
      skipped.push({ title: item.title || '(untitled)', reason: 'duplicate' });
      continue;
    }
    seenSigs.add(sig);
    const { uid: _u, ...rest } = item;
    rest.id = makeId('t_ics', uid || item.title || 'task', taken);
    if (uid || rest.ics) rest.ics = { ...(rest.ics ?? {}), ...(uid ? { uid } : {}) };
    if (!takeRoom(rest)) continue;
    if (uid) uidToId.set(uid, rest.id);
    addedOrder.push({ kind: 'task', id: rest.id, uid });
    out.tasks.push(rest);
    added.tasks.push(rest.id);
  }

  // The per-item estimate is conservative but not canonical: verify the exact serialized size and
  // — only if the estimate was optimistic — drop the LAST added items (never pre-existing ones)
  // until the document fits. Their exceptions then report as orphaned, not silently attached.
  // normalize() can add a small canonical default per item (a null categoryId, a filled zone, a
  // date widened to an instant). Measured worst case is ~115 B for one task; the reserve keeps
  // headroom for longer IANA zone names, so the POST-normalize text stays under the cap too.
  const NORMALIZE_SLACK_PER_ITEM = 256;
  // Exceptions attached per item id, so the reported count stays accurate when the post-attach
  // re-check below trims a series its exceptions had already joined: `exceptionsAttached` counts
  // what SURVIVED, `exceptionsDropped` what went with a trimmed series.
  const attachedExByItem = new Map();
  let exceptionsDropped = 0;
  const enforceSize = () => {
    if (addedOrder.length === 0 && updatedSnapshots.length === 0) return;
    let bytes;
    try {
      bytes = utf8Bytes(serialize(out));
    } catch {
      return; // cannot measure: trust the estimate
    }
    while (bytes + addedOrder.length * NORMALIZE_SLACK_PER_ITEM > maxSerializedBytes
      && addedOrder.length > 0) {
      const last = addedOrder.pop();
      const list = last.kind === 'task' ? out.tasks : out.events;
      const at = list.findIndex((x) => x.id === last.id);
      if (at >= 0) list.splice(at, 1);
      added[last.kind === 'task' ? 'tasks' : 'events'].pop();
      if (last.uid) uidToId.delete(last.uid);
      exceptionsDropped += attachedExByItem.get(last.id) ?? 0;
      attachedExByItem.delete(last.id);
      blockedItems += 1;
      limitHit = limitHit ?? 'size';
      try {
        bytes = utf8Bytes(serialize(out));
      } catch {
        break;
      }
    }
    while (bytes > maxSerializedBytes && updatedSnapshots.length > 0) {
      const snap = updatedSnapshots.pop();
      const list = snap.kind === 'task' ? out.tasks : out.events;
      list[snap.idx] = snap.prev;
      const updList = updated[snap.kind === 'task' ? 'tasks' : 'events'];
      const uAt = updList.indexOf(snap.id);
      if (uAt >= 0) updList.splice(uAt, 1);
      exceptionsDropped += attachedExByItem.get(snap.id) ?? 0;
      attachedExByItem.delete(snap.id);
      blockedItems += 1;
      limitHit = limitHit ?? 'size';
      try {
        bytes = utf8Bytes(serialize(out));
      } catch {
        break;
      }
    }
  };
  enforceSize();

  const promoteUnchanged = (item) => {
    const info = unchangedById.get(item.id);
    if (!info) return;
    unchangedById.delete(item.id);
    skipped[info.skippedIdx] = null;
    updated[info.kind === 'task' ? 'tasks' : 'events'].push(item.id);
    updatedSnapshots.push({ kind: info.kind, idx: info.idx, id: item.id, uid: info.uid, prev: info.prev });
  };

  // ---- exceptions attach to series imported or matched by UID in this call
  const batchExKeys = new Set();
  for (const ex of parsed.exceptions ?? []) {
    const id = uidToId.get(ex.uid);
    if (!id) {
      note('ics_orphan_exception', `An exception for ICS series “${ex.uid}” was skipped: its series is not part of this import, and exceptions attach only to series imported by the same call.`);
      continue;
    }
    const eventItem = out.events.find((e) => e.id === id);
    const item = eventItem ?? out.tasks.find((t) => t.id === id);
    if (!item) continue;
    const itemKind = eventItem ? 'event' : 'task';
    // Planner occurrence keys are wall-clock civil values in the ITEM's zone. An exporter that
    // wrote the RECURRENCE-ID as a UTC instant — or left a DTSTART floating — would otherwise
    // attach the exception at a key no occurrence ever has, silently invisible. Align both here,
    // where the series' zone is known.
    let key = ex.key;
    if (ex.keyUtc && Number.isFinite(ex.keyMs) && item.zone && item.allDay !== true) {
      const civil = instantToCivil(ex.keyMs, item.zone);
      const rekeyed = `${civil.date}T${civil.time}`;
      if (rekeyed !== key) {
        notice('ics_exception_rekeyed', `An exception for “${item.title}” was keyed ${key} (UTC form); the series generates ${rekeyed} in “${item.zone}”, so that key is used.`);
        key = rekeyed;
      }
    }
    let patch = ex.patch ? { ...ex.patch } : null;
    if (patch && ex.floatingStart && item.zone && item.allDay !== true) {
      const startMs = civilToInstant(ex.floatingStart.date, ex.floatingStart.time, item.zone).epochMs;
      if (patch.start !== undefined) {
        const durMs = parseInstant(patch.end) - parseInstant(patch.start);
        patch.start = toStoredInstant(startMs);
        patch.end = toStoredInstant(startMs + durMs);
      } else if (patch.due !== undefined) {
        patch.due = toStoredInstant(startMs);
      }
      notice('ics_exception_zone', `An exception for “${item.title}” carried a floating wall clock; it was resolved in the series zone “${item.zone}”.`);
    }
    if (ex.cancelled) {
      item.exdates = [...(item.exdates ?? [])];
      if (!item.exdates.includes(key)) {
        item.exdates.push(key);
        attachedExByItem.set(item.id, (attachedExByItem.get(item.id) ?? 0) + 1);
        promoteUnchanged(item);
      }
      continue;
    }
    if (patch) dropRestatedFields(item, itemKind, key, patch);
    // Nothing the planner can represent changed (any unsupported property was reported above).
    if (!patch || Object.keys(patch).length === 0) continue;
    item.overrides = { ...(item.overrides ?? {}) };
    const prevPatch = item.overrides[key];
    const exTag = `${item.id}@${key}`;
    if (batchExKeys.has(exTag)) {
      notice('ics_override_merge', `Two exceptions for “${item.title}” target ${key}; the later one wins.`);
    }
    batchExKeys.add(exTag);
    if (!prevPatch || JSON.stringify(prevPatch) !== JSON.stringify(patch)) {
      item.overrides[key] = patch;
      attachedExByItem.set(item.id, (attachedExByItem.get(item.id) ?? 0) + 1);
      promoteUnchanged(item);
    }
  }
  const finalSkipped = skipped.filter(Boolean);
  skipped.length = 0;
  skipped.push(...finalSkipped);

  // Exception text (overrides, exdates) was added AFTER the first exact check. Re-check so a
  // document trimmed right at the cap cannot be pushed over it by its own exceptions: the LAST
  // added series goes first, and the exceptions attached to it go with it — reported as blocked,
  // never silently kept or silently lost.
  enforceSize();

  // Orphan categories: when the limits kept items out, categories added for those items would
  // sit in the planner with nothing to colour. Drop only categories THIS call added and that no
  // surviving added item references — pre-existing categories are never touched, so nothing the
  // user had is lost. (Without a limit hit the historic behaviour is unchanged.)
  let droppedCats = 0;
  if (limitHit) {
    const referenced = new Set();
    for (const id of added.events) {
      const cid = out.events.find((e) => e.id === id)?.categoryId;
      if (cid) referenced.add(cid);
    }
    for (const id of added.tasks) {
      const cid = out.tasks.find((t) => t.id === id)?.categoryId;
      if (cid) referenced.add(cid);
    }
    const orphans = added.categories.filter((id) => !referenced.has(id));
    if (orphans.length > 0) {
      const orphanSet = new Set(orphans);
      out.categories = out.categories.filter((c) => !orphanSet.has(c.id));
      added.categories = added.categories.filter((id) => !orphanSet.has(id));
      droppedCats = orphans.length;
    }
  }

  if (limitHit === 'items') {
    const nothing = added.events.length + added.tasks.length + added.categories.length === 0;
    const catsOut = blockedCats + droppedCats;
    const catClause = catsOut > 0
      ? ` and ${catsOut} categor${catsOut === 1 ? 'y' : 'ies'}`
      : '';
    issues.push({
      level: 'issue',
      code: 'limit_exceeded',
      // The full-planner wording matches mutate.js's MESSAGES.itemLimit exactly.
      message: nothing
        ? `This planner is full (${maxItems} items). Delete something before adding more.`
        : `This import reached the planner's item limit (${maxItems} items); ${blockedItems} more item${blockedItems === 1 ? '' : 's'}${catClause} from the file were not imported. Delete something or split the file.`,
      blocked: blockedItems,
      blockedCategories: blockedCats,
      droppedUnusedCategories: droppedCats,
      limit: maxItems,
      exceptionsAttached: [...attachedExByItem.values()].reduce((a, b) => a + b, 0),
      exceptionsDropped,
    });
  } else if (limitHit === 'size') {
    const nothing = added.events.length + added.tasks.length + added.categories.length === 0;
    const catsOut = blockedCats + droppedCats;
    const catClause = catsOut > 0
      ? ` and ${catsOut} categor${catsOut === 1 ? 'y' : 'ies'}`
      : '';
    issues.push({
      level: 'issue',
      code: 'document_size',
      // The full-limit wording matches mutate.js's MESSAGES.documentLimit exactly.
      message: nothing
        ? 'This planner is at its size limit. Split it into two notes.'
        : `This import reached the planner's size limit (${maxSerializedBytes} bytes); ${blockedItems} more item${blockedItems === 1 ? '' : 's'}${catClause} from the file were not imported. Split the planner or the file.`,
      blocked: blockedItems,
      blockedCategories: blockedCats,
      droppedUnusedCategories: droppedCats,
      limit: maxSerializedBytes,
      exceptionsAttached: [...attachedExByItem.values()].reduce((a, b) => a + b, 0),
      exceptionsDropped,
    });
  }

  if (added.events.length === 0 && added.tasks.length === 0 && added.categories.length === 0
    && updated.events.length === 0 && updated.tasks.length === 0
    && skipped.length === 0 && blockedItems === 0 && blockedCats === 0) {
    notice('ics_empty_import', 'Nothing was imported — the file contained no usable components.');
  }
  return { doc: out, added, updated, skipped, issues };
}

export default { parseICS, serializeICS, importInto };