/**
 * rule.js — the repeat-rule core: check a rule, compile it, sign it.
 *
 * Pure. Imports only dates.js (and the shared error type), so doc.js, mutate.js, recurrence.js and
 * ics.js can all lean on it without an import cycle.
 *
 * A rule mirrors RRULE parts, so ICS import and export map straight across:
 *
 *   { freq: 'daily'|'weekly', interval, byDay?: ['MO'..'SU'], wkst?, count? | until? }
 *
 * The anchor is the series' first start: `{ date: 'YYYY-MM-DD', time: 'HH:MM' | null }`. Date-only
 * tasks and all-day events pass `time: null`. The schema's own anchor keys (`localStart`,
 * `localEnd`, `localDue`) are not rule parts; the document wrapper strips them before calling in.
 *
 * Decisions this module owns:
 *  - The anchor is always occurrence 1, even when `byDay` doesn't pick its weekday. RFC 5545 leaves
 *    that case undefined; we count it and say so with a non-fatal `anchor_mismatch` problem.
 *  - `count` ranks the rule's own starts from the anchor. Skips and moved occurrences never change
 *    the rank, so nothing here reads exdates or overrides.
 *  - `until` is inclusive. A date bounds the series' civil days. A UTC instant (timed series only)
 *    is kept exactly as stored, seconds and all. Each generated start resolves in the item's zone
 *    the way model.js resolves it (a gap shifts forward, a fold takes the earlier pass), and it is
 *    in term when that instant is at or before the cutoff. An instant is absolute: a zone change
 *    or an unrelated edit never rewrites it.
 *  - `interval` and `count` take any whole number from 1 to 2^31 − 1 (RFC 5545 sets no bound; this
 *    is the range RRULE libraries share). Every product stays far below 2^53, so the arithmetic is
 *    exact. A count whose last start falls after 9999-12-31 compiles to `lastOrd: Infinity`: every
 *    day a civil string can name is in term, and no out-of-range date string is ever built.
 *  - Nothing is clamped. A bad value is a fatal problem, never a quiet repair.
 *  - Compiling costs O(1) for daily rules and O(7) for weekly ones, however old the anchor is.
 */
import { CalendarError } from './error.js';
import {
  dayOrdinal,
  civilDateFromOrdinal,
  isValidCivilDate,
  isValidTime,
  isValidInstant,
  parseInstant,
  civilToInstant,
} from './dates.js';

/** The largest `interval` or `count` a rule may hold: 2^31 − 1. */
export const MAX_RULE_INTEGER = 2147483647;

/** Rule parts this version understands, in canonical key order. */
export const RULE_KEYS = Object.freeze(['freq', 'interval', 'byMonth', 'byMonthDay', 'byDay', 'wkst', 'count', 'until']);

/** Canonical weekday token order (Monday first). */
export const CANONICAL_WEEKDAYS = Object.freeze(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

// RRULE parts and frequencies that are planned but not built yet. Naming them gives a clearer
// message than "unknown key", and keeps them from ever being dropped in silence.
const FUTURE_KEYS = ['bySetPos', 'byYearDay', 'byWeekNo', 'byHour', 'byMinute', 'bySecond'];
const FUTURE_FREQS = ['hourly', 'minutely', 'secondly'];
const SUPPORTED_FREQS = ['daily', 'weekly', 'monthly', 'yearly'];

// Weekday tokens indexed like Date#getUTCDay (0 = Sunday).
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const RE_ORDINAL_WEEKDAY = /^([+-]?\d{1,2})(SU|MO|TU|WE|TH|FR|SA)$/;

const MAX_ORD = dayOrdinal('9999-12-31');
const MS_PER_DAY = 86400000;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const pad2 = (n) => String(n).padStart(2, '0');
const isLeapYear = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y, m) => (m === 2 && isLeapYear(y) ? 29 : DAYS_IN_MONTH[m]);

function ymdOf(dateStr) {
  return { y: Number(dateStr.slice(0, 4)), m: Number(dateStr.slice(5, 7)), d: Number(dateStr.slice(8, 10)) };
}

function ordFromYmd(y, m, d) {
  return dayOrdinal(`${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`);
}

function parseByDayToken(token) {
  if (WEEKDAYS.includes(token)) return { pos: null, wd: WEEKDAYS.indexOf(token), canonical: token };
  const m = RE_ORDINAL_WEEKDAY.exec(token);
  if (!m) return null;
  const pos = Number(m[1]);
  if (!Number.isInteger(pos) || pos === 0) return null;
  return { pos, wd: WEEKDAYS.indexOf(m[2]), canonical: `${pos}${m[2]}` };
}

function compareByDayTokens(a, b) {
  const pa = parseByDayToken(a);
  const pb = parseByDayToken(b);
  const posA = pa.pos ?? 0;
  const posB = pb.pos ?? 0;
  if (posA !== posB) return posA - posB;
  return canonicalRank(WEEKDAYS[pa.wd]) - canonicalRank(WEEKDAYS[pb.wd]);
}

/** Weekday of a day ordinal, 0 = Sunday. Day 0 (1970-01-01) was a Thursday. */
function weekdayOf(ord) {
  return (((ord % 7) + 7) % 7 + 4) % 7;
}

/** The ordinal of the week-start day on or before `ord`, for a week starting on `wkst` (0 = Sunday). */
function weekStartOf(ord, wkst) {
  return ord - ((weekdayOf(ord) - wkst + 7) % 7);
}

/** Canonical weekday order is MO..SU, whatever the rule's week start. */
const canonicalRank = (token) => (WEEKDAYS.indexOf(token) + 6) % 7;

/**
 * A daily rule with `byDay` steps through weekdays in a cycle: 7 steps long, or 1 step when the
 * interval is a multiple of 7. Returns the steps 1..cycle that land on a chosen weekday. An empty
 * list means the rule never matches again after the anchor.
 */
function dailyCycle(anchorWeekday, interval, daySet) {
  const cycle = interval % 7 === 0 ? 1 : 7;
  const hits = [];
  for (let k = 1; k <= cycle; k++) {
    if (daySet[(anchorWeekday + (interval % 7) * k) % 7]) hits.push(k);
  }
  return { cycle, hits };
}

function checkAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') {
    throw new CalendarError('INVALID_DATE', 'A repeat rule needs an anchor: { date, time }.', { value: anchor });
  }
  if (!isValidCivilDate(anchor.date)) {
    throw new CalendarError('INVALID_DATE', `“${anchor.date}” is not a valid anchor date.`, { value: anchor.date });
  }
  if (anchor.time !== null && !isValidTime(anchor.time)) {
    throw new CalendarError('INVALID_DATE', 'The anchor time must be HH:MM, or null for a date-only series.', { value: anchor.time });
  }
  return { date: anchor.date, time: anchor.time, ord: dayOrdinal(anchor.date) };
}

/**
 * Check a stored or imported rule against its anchor and return its canonical form.
 *
 * Canonical form: `interval` always present; `byDay` sorted MO..SU without duplicates, and filled
 * with the anchor's weekday when a weekly rule leaves it out; `wkst` omitted when it is MO; `count`
 * and `until` exactly as given. `null` or `undefined` means "doesn't repeat" and returns a null rule.
 * A part set to `undefined` counts as absent; `null` is a bad value.
 *
 * Every problem is reported, not just the first. Any fatal problem makes `rule` null. Non-fatal
 * problems describe a valid rule the user may not expect.
 *
 * @param {unknown} raw
 * @param {{ date: string, time: string|null }} anchor the series' first start
 * @returns {{ rule: object|null, problems: Array<{ code: string, field: string|null, message: string, fatal: boolean }> }}
 *  codes: invalid_type, invalid_value, missing, unknown_key, unsupported, out_of_range,
 *  count_and_until, until_instant_untimed, until_before_start (fatal);
 *  anchor_mismatch, no_repeats (not fatal).
 * @throws {CalendarError} INVALID_DATE when the anchor itself is malformed (a caller bug, not data).
 */
export function checkRule(raw, anchor) {
  const a = checkAnchor(anchor);
  if (raw === null || raw === undefined) return { rule: null, problems: [] };

  const problems = [];
  const fail = (code, field, message) => problems.push({ code, field, message, fatal: true });
  const note = (code, field, message) => problems.push({ code, field, message, fatal: false });

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid_type', null, 'A repeat rule must be an object.');
    return { rule: null, problems };
  }
  const has = (key) => hasOwn(raw, key) && raw[key] !== undefined;

  for (const key of Object.keys(raw)) {
    if (raw[key] === undefined || RULE_KEYS.includes(key)) continue;
    if (FUTURE_KEYS.includes(key)) fail('unsupported', key, `Repeat rules don't support “${key}” yet.`);
    else fail('unknown_key', key, `“${key}” isn't part of a repeat rule.`);
  }

  let freq = null;
  if (!has('freq')) fail('missing', 'freq', 'A repeat rule needs a frequency.');
  else if (typeof raw.freq !== 'string') fail('invalid_type', 'freq', 'The frequency must be a string.');
  else if (SUPPORTED_FREQS.includes(raw.freq)) freq = raw.freq;
  else if (FUTURE_FREQS.includes(raw.freq)) fail('unsupported', 'freq', `Repeating “${raw.freq}” isn't supported yet. Use daily, weekly, monthly, or yearly.`);
  else fail('invalid_value', 'freq', `“${raw.freq}” isn't a frequency. Use daily, weekly, monthly, or yearly.`);

  const positive = (field, label) => {
    const v = raw[field];
    if (typeof v !== 'number') fail('invalid_type', field, `The ${label} must be a number.`);
    else if (!Number.isInteger(v)) fail('invalid_value', field, `The ${label} must be a whole number.`);
    else if (v < 1 || v > MAX_RULE_INTEGER) fail('out_of_range', field, `The ${label} must be from 1 to ${MAX_RULE_INTEGER}.`);
    else return v;
    return null;
  };

  const interval = has('interval') ? positive('interval', 'repeat interval') : 1;

  let byMonth = null;
  if (has('byMonth')) {
    const list = raw.byMonth;
    if (freq && freq !== 'yearly') {
      fail('unsupported', 'byMonth', 'Months (byMonth) are only supported on yearly repeat rules.');
    } else if (!Array.isArray(list)) {
      fail('invalid_type', 'byMonth', 'The months must be a list of numbers from 1 to 12.');
    } else if (list.length === 0) {
      fail('invalid_value', 'byMonth', 'Pick at least one month.');
    } else {
      const seen = new Set();
      let ok = true;
      for (const m of list) {
        if (typeof m !== 'number') { ok = false; fail('invalid_type', 'byMonth', 'Each month must be a number from 1 to 12.'); break; }
        if (!Number.isInteger(m) || m < 1 || m > 12) { ok = false; fail('out_of_range', 'byMonth', `Month “${m}” must be a whole number from 1 to 12.`); break; }
        seen.add(m);
      }
      if (ok) byMonth = [...seen].sort((x, y) => x - y);
    }
  }

  let byMonthDay = null;
  if (has('byMonthDay')) {
    const list = raw.byMonthDay;
    if (freq && freq !== 'monthly' && freq !== 'yearly') {
      fail('unsupported', 'byMonthDay', 'Month days (byMonthDay) are only supported on monthly and yearly repeat rules.');
    } else if (!Array.isArray(list)) {
      fail('invalid_type', 'byMonthDay', 'The month days must be a list of numbers such as [1, 15, -1].');
    } else if (list.length === 0) {
      fail('invalid_value', 'byMonthDay', 'Pick at least one day of the month.');
    } else {
      const seen = new Set();
      let ok = true;
      for (const d of list) {
        if (typeof d !== 'number') { ok = false; fail('invalid_type', 'byMonthDay', 'Each month day must be a whole number.'); break; }
        if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
          ok = false; fail('out_of_range', 'byMonthDay', `Month day “${d}” must be from -31 to 31 (not 0).`); break;
        }
        seen.add(d);
      }
      if (ok) byMonthDay = [...seen].sort((x, y) => x - y);
    }
  }

  const allowOrdinalByDay = freq === 'monthly' || freq === 'yearly';
  const maxByDayPos = freq === 'yearly' && !byMonth ? 53 : 5;
  let byDay = null;
  if (has('byDay')) {
    const list = raw.byDay;
    if (!Array.isArray(list)) fail('invalid_type', 'byDay', 'The weekdays must be a list such as ["MO", "WE"].');
    else if (list.length === 0) fail('invalid_value', 'byDay', 'Pick at least one weekday.');
    else {
      const seen = new Set();
      let ok = true;
      for (const token of list) {
        if (typeof token !== 'string') { ok = false; fail('invalid_type', 'byDay', 'Each weekday must be a string such as "MO".'); break; }
        if (WEEKDAYS.includes(token)) { seen.add(token); continue; }
        if (RE_ORDINAL_WEEKDAY.test(token)) {
          if (!allowOrdinalByDay) {
            ok = false; fail('unsupported', 'byDay', `Numbered weekdays such as “${token}” aren't supported on ${freq || 'this'} rules.`); break;
          }
          const parsed = parseByDayToken(token);
          if (!parsed || Math.abs(parsed.pos) > maxByDayPos) {
            ok = false; fail('out_of_range', 'byDay', `Numbered weekday “${token}” is out of range.`); break;
          }
          seen.add(parsed.canonical);
          continue;
        }
        ok = false;
        fail('invalid_value', 'byDay', `“${token}” isn't a weekday. Use MO, TU, WE, TH, FR, SA or SU.`);
        break;
      }
      if (ok) byDay = [...seen].sort(compareByDayTokens);
    }
  }

  let wkst = 'MO';
  if (has('wkst')) {
    if (typeof raw.wkst !== 'string') fail('invalid_type', 'wkst', 'The week start must be a string such as "SU".');
    else if (!WEEKDAYS.includes(raw.wkst)) fail('invalid_value', 'wkst', `“${raw.wkst}” isn't a weekday. Use MO, TU, WE, TH, FR, SA or SU.`);
    else wkst = raw.wkst;
  }

  const count = has('count') ? positive('count', 'repeat count') : null;

  let until = null;
  if (has('until')) {
    const v = raw.until;
    if (typeof v !== 'string') fail('invalid_type', 'until', 'The end must be a date or a UTC time string.');
    else if (isValidCivilDate(v)) {
      if (dayOrdinal(v) < a.ord) fail('until_before_start', 'until', 'The repeats end before the first one starts.');
      else until = v;
    } else if (isValidInstant(v)) {
      if (a.time === null) {
        fail('until_instant_untimed', 'until', 'An item without a time of day can only end on a date.');
      } else if (dayOrdinal(v.slice(0, 10)) <= a.ord - 2) {
        // No zone is more than a day from UTC, so this cutoff is before the anchor everywhere.
        // Closer cutoffs depend on the zone; compileRule decides those exactly.
        fail('until_before_start', 'until', 'The repeats end before the first one starts.');
      } else until = v;
    } else {
      fail('invalid_value', 'until', `“${v}” isn't a date (YYYY-MM-DD) or a UTC time (YYYY-MM-DDTHH:MM:SSZ).`);
    }
  }
  if (has('count') && has('until')) {
    fail('count_and_until', 'until', 'A repeat rule ends after a number of times or on a date, not both.');
  }

  if (problems.some((p) => p.fatal)) return { rule: null, problems };

  const anchorWeekday = weekdayOf(a.ord);
  const anchorYmd = ymdOf(a.date);
  const rule = { freq, interval };
  if (freq === 'weekly') {
    rule.byDay = byDay ?? [WEEKDAYS[anchorWeekday]];
  } else if (freq === 'daily') {
    if (byDay) rule.byDay = byDay;
  } else if (freq === 'monthly') {
    if (byMonthDay) rule.byMonthDay = byMonthDay;
    else if (!byDay) rule.byMonthDay = [anchorYmd.d];
    if (byDay) rule.byDay = byDay;
  } else if (freq === 'yearly') {
    if (byMonth) rule.byMonth = byMonth;
    else if (!byDay && !byMonthDay) rule.byMonth = [anchorYmd.m];
    if (byMonthDay) rule.byMonthDay = byMonthDay;
    else if (!byDay) rule.byMonthDay = [anchorYmd.d];
    if (byDay) rule.byDay = byDay;
  }
  if (wkst !== 'MO') rule.wkst = wkst;
  if (count !== null) rule.count = count;
  if (until !== null) rule.until = until;

  if ((freq === 'daily' || freq === 'weekly') && rule.byDay && !rule.byDay.includes(WEEKDAYS[anchorWeekday])) {
    note('anchor_mismatch', 'byDay',
      `The series starts on a ${WEEKDAY_NAMES[anchorWeekday]}, which the rule doesn't pick. That first day still counts as occurrence 1.`);
  }
  if (freq === 'daily' && rule.byDay) {
    const daySet = WEEKDAYS.map((t) => rule.byDay.includes(t));
    if (dailyCycle(anchorWeekday, interval, daySet).hits.length === 0) {
      note('no_repeats', 'byDay', `Repeating every ${interval} days never lands on a picked weekday, so only the first occurrence happens.`);
    }
  }
  return { rule, problems };
}

/**
 * The day pattern of a canonical rule, free of any end: which days it generates, the n-th one, and
 * the last one on or before a day. The anchor day always counts as occurrence 1.
 */
function makePattern(rule, baseOrd) {
  const { interval } = rule;
  const daySet = WEEKDAYS.map((t) => (rule.byDay ? rule.byDay.includes(t) : true));
  const fits = (steps) => steps <= Math.floor((MAX_ORD - baseOrd) / interval);

  if (rule.freq === 'daily') {
    const { cycle, hits } = rule.byDay
      ? dailyCycle(weekdayOf(baseOrd), interval, daySet)
      : { cycle: 1, hits: [1] };
    const stepHits = (step) => daySet[weekdayOf(baseOrd + step * interval)];
    return {
      matches(ord) {
        if (ord === baseOrd) return true;
        return ord > baseOrd && (ord - baseOrd) % interval === 0 && daySet[weekdayOf(ord)];
      },
      nth(n) {
        const r = n - 1; // starts after the anchor
        if (r === 0 || hits.length === 0) return baseOrd;
        const steps = Math.floor((r - 1) / hits.length) * cycle + hits[(r - 1) % hits.length];
        return fits(steps) ? baseOrd + steps * interval : Infinity;
      },
      prev(x) {
        if (x <= baseOrd || hits.length === 0) return baseOrd;
        const top = Math.floor((x - baseOrd) / interval);
        for (let step = top; step >= 1 && step > top - cycle; step--) {
          if (stepHits(step)) return baseOrd + step * interval;
        }
        return baseOrd;
      },
    };
  }

  if (rule.freq === 'monthly' || rule.freq === 'yearly') {
    const anchorYmd = ymdOf(civilDateFromOrdinal(baseOrd));
    const parsedByDay = (rule.byDay ?? []).map(parseByDayToken);

    /** Sorted day ordinals in `(y, m)` matching `byMonthDay` and/or `byDay`. */
    const monthHits = (y, m) => {
      if (y < 1 || y > 9999) return [];
      const dim = daysInMonth(y, m);
      const firstOrd = ordFromYmd(y, m, 1);
      const firstWd = weekdayOf(firstOrd);
      let dayNums = null;
      if (rule.byMonthDay) {
        const set = new Set();
        for (const d of rule.byMonthDay) {
          const resolved = d > 0 ? d : dim + 1 + d;
          if (resolved >= 1 && resolved <= dim) set.add(resolved);
        }
        dayNums = set;
      }
      if (parsedByDay.length > 0) {
        const set = new Set();
        for (const { pos, wd } of parsedByDay) {
          const firstMatch = 1 + ((wd - firstWd + 7) % 7);
          if (pos === null) {
            for (let d = firstMatch; d <= dim; d += 7) set.add(d);
          } else if (pos > 0) {
            const d = firstMatch + (pos - 1) * 7;
            if (d <= dim) set.add(d);
          } else {
            const lastMatch = firstMatch + Math.floor((dim - firstMatch) / 7) * 7;
            const d = lastMatch + (pos + 1) * 7;
            if (d >= 1) set.add(d);
          }
        }
        dayNums = dayNums ? new Set([...dayNums].filter((d) => set.has(d))) : set;
      }
      if (!dayNums || dayNums.size === 0) return [];
      return [...dayNums].sort((a, b) => a - b).map((d) => firstOrd + d - 1);
    };

    /** Sorted day ordinals in year `y` for a yearly rule. */
    const yearHits = (y) => {
      if (y < 1 || y > 9999) return [];
      if (rule.byMonth) {
        const out = [];
        for (const m of rule.byMonth) out.push(...monthHits(y, m));
        return out;
      }
      if (rule.byDay) {
        // Yearly with BYDAY and no BYMONTH: ordinals count within the entire year.
        const firstOrd = ordFromYmd(y, 1, 1);
        const diy = isLeapYear(y) ? 366 : 365;
        const firstWd = weekdayOf(firstOrd);
        const set = new Set();
        for (const { pos, wd } of parsedByDay) {
          const firstMatch = (wd - firstWd + 7) % 7; // 0-based offset from Jan 1
          if (pos === null) {
            for (let off = firstMatch; off < diy; off += 7) set.add(firstOrd + off);
          } else if (pos > 0) {
            const off = firstMatch + (pos - 1) * 7;
            if (off < diy) set.add(firstOrd + off);
          } else {
            const lastMatch = firstMatch + Math.floor((diy - 1 - firstMatch) / 7) * 7;
            const off = lastMatch + (pos + 1) * 7;
            if (off >= 0) set.add(firstOrd + off);
          }
        }
        let hits = [...set].sort((a, b) => a - b);
        if (rule.byMonthDay) {
          hits = hits.filter((ord) => {
            const { y: hy, m: hm, d: hd } = ymdOf(civilDateFromOrdinal(ord));
            const dim = daysInMonth(hy, hm);
            return rule.byMonthDay.some((bmd) => (bmd > 0 ? hd === bmd : hd === dim + 1 + bmd));
          });
        }
        return hits;
      }
      const out = [];
      for (let m = 1; m <= 12; m++) out.push(...monthHits(y, m));
      return out;
    };

    const hitsForPeriod = (p) => {
      if (rule.freq === 'monthly') {
        const mIdx = anchorYmd.y * 12 + (anchorYmd.m - 1) + p * interval;
        const y = Math.floor(mIdx / 12);
        const m = (mIdx % 12) + 1;
        return y > 9999 ? null : monthHits(y, m);
      }
      const y = anchorYmd.y + p * interval;
      return y > 9999 ? null : yearHits(y);
    };

    const periodOfOrd = (ord) => {
      const { y, m } = ymdOf(civilDateFromOrdinal(ord));
      if (rule.freq === 'monthly') {
        const diff = (y * 12 + (m - 1)) - (anchorYmd.y * 12 + (anchorYmd.m - 1));
        return diff < 0 ? { p: -1, exact: false } : { p: Math.floor(diff / interval), exact: diff % interval === 0 };
      }
      const diff = y - anchorYmd.y;
      return diff < 0 ? { p: -1, exact: false } : { p: Math.floor(diff / interval), exact: diff % interval === 0 };
    };

    return {
      matches(ord) {
        if (ord === baseOrd) return true;
        if (ord < baseOrd || ord > MAX_ORD) return false;
        const { p, exact } = periodOfOrd(ord);
        if (!exact || p < 0) return false;
        const hits = hitsForPeriod(p);
        return hits !== null && hits.includes(ord);
      },
      nth(n) {
        let rem = n - 1;
        if (rem === 0) return baseOrd;
        // Quick upper-bound exit: max 31 hits/month or 366 hits/year.
        const maxPerPeriod = rule.freq === 'monthly' ? 31 : 366;
        const maxPeriods = rule.freq === 'monthly'
          ? Math.floor(((9999 * 12 + 11) - (anchorYmd.y * 12 + (anchorYmd.m - 1))) / interval)
          : Math.floor((9999 - anchorYmd.y) / interval);
        if (rem > (maxPeriods + 1) * maxPerPeriod) return Infinity;

        // Walk period 0 first (only hits strictly after baseOrd count).
        const hits0 = hitsForPeriod(0);
        if (hits0 === null) return Infinity;
        for (const ord of hits0) {
          if (ord <= baseOrd) continue;
          rem -= 1;
          if (rem === 0) return ord > MAX_ORD ? Infinity : ord;
        }

        // Skip full calendar cycles when the count is large.
        // Without byDay or Feb-29 sensitivity, monthly hit counts repeat every 12 months.
        // In general, the Gregorian calendar (dates + weekdays + leap years) repeats every 400 years.
        const gcd = (a, b) => { while (b) { const t = a % b; a = b; b = t; } return a; };
        // A 12-month cycle has identical hit counts only when byMonthDay has all-positive or
        // all-negative values and excludes 29/-29 (mixed signs like 28,-1 collide in common Feb
        // and split in leap Feb, so those use the exact 400-year Gregorian cycle).
        const simpleMonthly = rule.freq === 'monthly' && !rule.byDay && Array.isArray(rule.byMonthDay)
          && !rule.byMonthDay.some((d) => d === 29 || d === -29)
          && (rule.byMonthDay.every((d) => d > 0) || rule.byMonthDay.every((d) => d < 0));
        const baseCycle = simpleMonthly ? 12 : (rule.freq === 'monthly' ? 4800 : 400);
        const cyclePeriods = baseCycle / gcd(baseCycle, interval);

        let p = 1;
        if (maxPeriods > cyclePeriods * 2 && rem > cyclePeriods) {
          let cycleHits = 0;
          for (let i = 0; i < cyclePeriods && p + i <= maxPeriods; i++) {
            const hits = hitsForPeriod(p + i);
            if (hits === null) return Infinity;
            if (rem <= hits.length) {
              const ord = hits[rem - 1];
              return ord > MAX_ORD ? Infinity : ord;
            }
            rem -= hits.length;
            cycleHits += hits.length;
          }
          p += cyclePeriods;
          if (cycleHits === 0) return Infinity;
          const fullCycles = Math.floor((rem - 1) / cycleHits);
          if (fullCycles > 0) {
            p += fullCycles * cyclePeriods;
            rem -= fullCycles * cycleHits;
            if (p > maxPeriods) return Infinity;
          }
        }

        for (; p <= maxPeriods; p++) {
          const hits = hitsForPeriod(p);
          if (hits === null) return Infinity;
          if (rem > hits.length) { rem -= hits.length; continue; }
          const ord = hits[rem - 1];
          return ord > MAX_ORD ? Infinity : ord;
        }
        return Infinity;
      },
      prev(x) {
        if (x <= baseOrd) return baseOrd;
        const clamped = Math.min(x, MAX_ORD);
        const { p: startP } = periodOfOrd(clamped);
        for (let p = startP; p >= 0; p--) {
          const hits = hitsForPeriod(p);
          if (!hits) continue;
          for (let i = hits.length - 1; i >= 0; i--) {
            const ord = hits[i];
            if (ord <= clamped && (p > 0 || ord > baseOrd)) return ord;
          }
        }
        return baseOrd;
      },
    };
  }

  // Weekly: weeks start on wkst; the anchor's week is week 0, and every interval-th week repeats.
  const wkst = WEEKDAYS.indexOf(rule.wkst ?? 'MO');
  const week0 = weekStartOf(baseOrd, wkst);
  const offsets = rule.byDay.map((t) => (WEEKDAYS.indexOf(t) - wkst + 7) % 7).sort((x, y) => x - y);
  const later = offsets.filter((o) => week0 + o > baseOrd); // week-0 matches after the anchor
  const k = offsets.length;
  // Largest offset in week `w` that is on or before `x` and, in week 0, after the anchor.
  const lastInWeek = (w, x) => {
    for (let i = k - 1; i >= 0; i--) {
      const ord = week0 + 7 * w + offsets[i];
      if (ord <= x && (w > 0 || ord > baseOrd)) return ord;
    }
    return null;
  };
  return {
    matches(ord) {
      if (ord === baseOrd) return true;
      if (ord < baseOrd || !daySet[weekdayOf(ord)]) return false;
      return ((weekStartOf(ord, wkst) - week0) / 7) % interval === 0;
    },
    nth(n) {
      const r = n - 1;
      if (r === 0) return baseOrd;
      if (r <= later.length) {
        const week0Ord = week0 + later[r - 1];
        return week0Ord > MAX_ORD ? Infinity : week0Ord;
      }
      const rest = r - later.length;
      const periods = Math.ceil(rest / k);
      if (periods > Math.floor((MAX_ORD - week0) / (7 * interval))) return Infinity;
      const ord = week0 + 7 * interval * periods + offsets[rest - (periods - 1) * k - 1];
      return ord > MAX_ORD ? Infinity : ord;
    },
    prev(x) {
      if (x <= baseOrd) return baseOrd;
      const weeks = Math.floor((x - week0) / 7);
      const w = weeks - (weeks % interval);
      const here = lastInWeek(w, x);
      if (here !== null) return here;
      if (w > 0) return lastInWeek(w - interval, x) ?? baseOrd;
      return baseOrd;
    },
  };
}

/**
 * Compile a rule for one series. `zone` is the item's placement zone; only an instant `until` reads
 * it, so date-only series may pass null.
 *
 * Returns a frozen object:
 *  - `rule`: the canonical rule.
 *  - `baseOrd`: the anchor's day ordinal, occurrence 1.
 *  - `lastOrd`: the day of the last occurrence in term. `null` when the series never ends;
 *    `Infinity` when a count runs past 9999-12-31. Otherwise a real ordinal, safe to format.
 *  - `matches(ord)`: does the pattern generate a start on this day? It ignores the end; pair it
 *    with `lastOrd` or `inTerm`.
 *  - `inTerm(civilStart)`: is the start generated on this civil day within the term? Pass the
 *    ORIGINAL generated start (an override key), never an occurrence's moved position. A series
 *    generates at most one start per day, and `lastOrd` already holds the exact cutoff answer for
 *    it, so this is a day test: `baseOrd <= day <= lastOrd`.
 *  - `problems`: compile-time problems. Only `until_before_start` appears, when an instant cutoff
 *    falls before the first start in this zone. The series then keeps just its first occurrence,
 *    so nothing vanishes from view; validators should refuse to store it.
 *
 * @throws {CalendarError} INVALID_DOCUMENT when the rule fails checkRule; INVALID_ZONE when an
 *  instant `until` meets an unknown zone.
 */
export function compileRule(rule, anchor, zone = null) {
  const a = checkAnchor(anchor);
  const checked = checkRule(rule, anchor);
  if (checked.rule === null) {
    const first = checked.problems.find((p) => p.fatal);
    throw new CalendarError('INVALID_DOCUMENT',
      first ? `This repeat rule can't be used: ${first.message}` : 'There is no repeat rule to compile.',
      { problems: checked.problems });
  }
  const canonical = checked.rule;
  const baseOrd = a.ord;
  const pattern = makePattern(canonical, baseOrd);
  const problems = [];

  let lastOrd = null;
  if (canonical.count !== undefined) {
    lastOrd = pattern.nth(canonical.count);
  } else if (canonical.until !== undefined && canonical.until.length === 10) {
    lastOrd = pattern.prev(dayOrdinal(canonical.until));
  } else if (canonical.until !== undefined) {
    const untilMs = parseInstant(canonical.until);
    const startMs = (ord) => civilToInstant(civilDateFromOrdinal(ord), a.time, zone).epochMs;
    if (startMs(baseOrd) > untilMs) {
      problems.push({
        code: 'until_before_start',
        field: 'until',
        message: 'The repeats end before the first one starts.',
        fatal: true,
      });
      lastOrd = baseOrd;
    } else {
      // The cutoff's local day is within a day of its UTC day. One more day covers a fold that
      // crosses midnight. Generated starts never run backwards from one day to the next, so the
      // walk below stops after a step or two.
      const utcOrd = Math.floor(untilMs / MS_PER_DAY);
      let ord = pattern.prev(Math.min(utcOrd + 2, MAX_ORD));
      while (ord > baseOrd && startMs(ord) > untilMs) ord = pattern.prev(ord - 1);
      lastOrd = ord;
    }
  }

  const inTerm = (civilStart) => {
    if (typeof civilStart !== 'string') return false;
    const date = civilStart.slice(0, 10);
    if (!isValidCivilDate(date)) return false;
    const ord = dayOrdinal(date);
    return ord >= baseOrd && (lastOrd === null || ord <= lastOrd);
  };
  const matches = (ord) => Number.isInteger(ord) && pattern.matches(ord);

  return Object.freeze({ rule: canonical, baseOrd, lastOrd, matches, inTerm, problems: Object.freeze(problems) });
}

/**
 * A string that is equal for two rules when they generate the same starts from the same anchor.
 * Item signatures use it to spot duplicates.
 *
 * The end is described by its LAST generated occurrence, not by how it was written: an end date,
 * an exact UTC instant and a count that all stop on the same occurrence sign the same. That keeps a
 * native date end, exported to ICS as an instant and imported again, from turning into a duplicate.
 * The stored rule is never rewritten. The pattern keeps its own parts; `wkst` is left out only where
 * it can't change a thing (daily rules, and weekly rules that repeat every week). A count that runs
 * past 9999-12-31 signs by its literal count, and a rule with no end signs as `never`.
 *
 * @returns {string} e.g. `freq=weekly;interval=2;byDay=MO,WE;wkst=MO;end=2027-03-31`; `none` for no rule
 */
export function ruleSignature(rule, anchor, zone = null) {
  if (rule === null || rule === undefined) return 'none';
  const { rule: r, lastOrd } = compileRule(rule, anchor, zone);
  const parts = [`freq=${r.freq}`, `interval=${r.interval}`];
  if (r.byMonth) parts.push(`byMonth=${r.byMonth.join(',')}`);
  if (r.byMonthDay) parts.push(`byMonthDay=${r.byMonthDay.join(',')}`);
  if (r.byDay) parts.push(`byDay=${r.byDay.join(',')}`);
  if (r.freq === 'weekly' && r.interval > 1) parts.push(`wkst=${r.wkst ?? 'MO'}`);
  if (lastOrd === null) parts.push('end=never');
  else if (lastOrd === Infinity) parts.push(`end=count:${r.count}`);
  else parts.push(`end=${civilDateFromOrdinal(lastOrd)}`);
  return parts.join(';');
}
