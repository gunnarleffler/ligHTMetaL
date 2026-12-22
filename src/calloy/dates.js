/**
 * dates.js — civil <-> instant <-> zone arithmetic (spec §4.3, §4.4).
 *
 * Pure module: no DOM. The only module-level state is caches keyed by data that cannot change
 * inside a process run — one `Intl.DateTimeFormat` per zone, the set of zone names this ICU has
 * already accepted or rejected, and bounded memo tables of pure conversion results (zone, instant,
 * civil value) -> value. Every conversion is a pure function of its whole input, so a memo hit can
 * never be stale across zones, DST, or document edits; different inputs get different keys.
 * No `Date` objects cross this module's boundary — values are ISO strings or epoch-ms integers.
 *
 * The conversion algorithm is offset-candidate enumeration, validated against native `Temporal`
 * `disambiguation: 'compatible'` (spec §4.3, evidence/zone-disambiguation-probe.mjs).
 */
import { CalendarError } from './error.js';

const MS_PER_DAY = 86400000;

const RE_CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_CIVIL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const RE_TIME = /^\d{2}:\d{2}$/;
const RE_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/*
 * Bounded memoization of pure results (perf review r6, plus the cache follow-up review). A profile
 * of a 3000-series monthly build spent ~73% of its time in `zoneParts` (one `Intl` `formatToParts`
 * per probe) and `resolveZone` (one formatter construction per item to canonicalize a name); after
 * those, the civil-date validation and ordinal helpers dominated, because every day-loop iteration
 * re-derived them. Each memoized function is a pure function of its entire argument list, so
 * caching by a key containing every argument is correct by construction — nothing can go stale,
 * including across DST edges, zone changes, and document edits. Answers AND rejections are memoized
 * (a pure function answers the same way every time); inputs that *throw* are never stored, because
 * a throw is not an answer. Each table is size-capped so memory stays bounded in a long session on
 * many calendars: a hit promotes its entry (LRU) and overflow evicts the least-recently-used one,
 * so hot keys survive a flood of one-off keys.
 *
 * Known limit, measured (r6 cliff benchmark): a scan whose distinct key count exceeds a table's cap
 * cannot hit on a later pass under ANY size-bounded cache — the working set simply does not fit.
 * The LRU policy keeps the warm pass at cold-compute cost plus bounded eviction overhead; it does
 * not (and cannot) make such a scan faster than cold.
 */
const CONVERSION_CACHE_LIMIT = 20_000;
const NAME_CACHE_LIMIT = 1_000;
const KEY_SEP = '\u0000';

// Key encoding (cache follow-up review): every argument is type-qualified and `\u0000` inside a
// string is escaped, so no two distinct argument tuples can share a key. Without this, template
// coercion collided `1700000000000` with `'1700000000000'` and the zone `undefined` with the
// string `'undefined'` — a cached answer for one input was then returned for the other, replacing
// its original behavior (a `RangeError` for an invalid instant/zone with a result). Values that
// are not strings stringify without `\u0000`, so the join is unambiguous.
function cacheKey(...parts) {
  let key = '';
  for (const part of parts) {
    if (key !== '') key += KEY_SEP;
    if (typeof part === 'string') {
      key += 's:';
      // Fast path: escaping only runs for the rare string that contains a
      // separator byte or an escape character (zone names and dates never do).
      if (part.includes('%') || part.includes(KEY_SEP)) {
        key += part.replace(/%/g, '%25').replace(/\u0000/g, '%00');
      } else {
        key += part;
      }
    } else {
      key += `${typeof part}:${String(part)}`;
    }
  }
  return key;
}

function makeBoundedCache(limit) {
  const map = new Map();
  // Under sustained overflow (a scan wider than the cap) evicting one entry per
  // insert makes every insert pay eviction + iterator + GC cost, measured as a
  // ~3x warm-scan penalty. Evicting a batch at once amortizes that overhead to
  // ~nothing; the hit rate of an over-cap scan is zero under any policy, so the
  // batch costs nothing there either. Below the cap nothing is ever evicted.
  const evictBatch = Math.max(64, Math.floor(limit / 20));
  return {
    map,
    get(key) {
      const hit = map.get(key);
      // LRU promotion only matters once the table is full — below the cap no
      // entry is ever evicted, so promoting then would be pure overhead on the
      // hottest path (measured: 1113ms -> 1664ms on the 3000-series benchmark).
      if (hit !== undefined && map.size >= limit) {
        map.delete(key);
        map.set(key, hit);
      }
      return hit;
    },
    set(key, value) {
      if (map.size >= limit) {
        const it = map.keys();
        for (let i = evictBatch; i-- > 0;) {
          const nx = it.next();
          if (nx.done) break;
          map.delete(nx.value);
        }
      }
      map.set(key, value);
    },
  };
}
export { makeBoundedCache as _makeBoundedCache }; // test hook: eviction semantics are unit-tested directly

const civilDateCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
const dayOrdinalCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
const civilInstantCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
const instantCivilCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
const zoneOffsetCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
const canonicalZoneCache = makeBoundedCache(NAME_CACHE_LIMIT);

// ---------------------------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * A civil `HH:MM` for a minute offset within a day. `grid.js` and `view-timegrid.js` each kept a
 * private copy, and the result is what `onCreate` passes to the sheet and `time()` reads back —
 * one contract, so one definition. Rounds, because `plan.js`'s `yToMinute` yields fractions.
 */
export function minutesToClock(minutes) {
  const m = Math.min(1439, Math.max(0, Math.round(minutes)));
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** Minutes since midnight for a civil `HH:MM`. */
export function timeToMinutes(time) {
  return +time.slice(0, 2) * 60 + +time.slice(3, 5);
}

/**
 * Move a civil `YYYY-MM-DDTHH:MM` by whole minutes, rolling over day boundaries. Lives here with
 * the ordinal helpers because it is civil arithmetic: a day is 1440 minutes, with no zone and no
 * DST in sight. `model.js` and `mutate.js` each kept a byte-identical copy.
 */
export function shiftCivil(civilDateTime, minutes) {
  if (!minutes) return civilDateTime;
  const total = dayOrdinal(civilDateTime.slice(0, 10)) * 1440
    + (+civilDateTime.slice(11, 13)) * 60 + (+civilDateTime.slice(14, 16)) + minutes;
  const rem = ((total % 1440) + 1440) % 1440;
  return `${civilDateFromOrdinal(Math.floor(total / 1440))}T${pad2(Math.floor(rem / 60))}:${pad2(rem % 60)}`;
}

export function isValidCivilDate(value) {
  if (typeof value !== 'string' || !RE_CIVIL_DATE.test(value)) return false;
  const hit = civilDateCache.get(value);
  if (hit !== undefined) return hit;
  const y = +value.slice(0, 4);
  const mo = +value.slice(5, 7);
  const d = +value.slice(8, 10);
  let ok = false;
  if (mo >= 1 && mo <= 12 && d >= 1) {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    ok = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }
  civilDateCache.set(value, ok);
  return ok;
}

export function isValidTime(value) {
  if (typeof value !== 'string' || !RE_TIME.test(value)) return false;
  return +value.slice(0, 2) < 24 && +value.slice(3, 5) < 60;
}

export function isValidCivilDateTime(value) {
  if (typeof value !== 'string' || !RE_CIVIL_DATETIME.test(value)) return false;
  return isValidCivilDate(value.slice(0, 10)) && isValidTime(value.slice(11));
}

export function isValidInstant(value) {
  if (typeof value !== 'string' || !RE_INSTANT.test(value)) return false;
  return isValidCivilDate(value.slice(0, 10)) && isValidTime(value.slice(11, 16)) && +value.slice(17, 19) < 60;
}

/**
 * A stored instant in the v2 document format: `YYYY-MM-DDTHH:MM:00Z` — UTC, minute precision,
 * seconds always `00` (timezone-migration-plan §3). `isValidInstant` stays the looser
 * seconds-precision test that `updatedAt`, `doneAt` and `completions` values use.
 */
export function isMinuteInstant(value) {
  return isValidInstant(value) && value.slice(17, 19) === '00';
}

/** Epoch ms of a valid instant string (any seconds). Throws INVALID_DATE otherwise. */
export function parseInstant(value) {
  if (!isValidInstant(value)) {
    throw new CalendarError('INVALID_DATE', `“${value}” is not a UTC instant.`, { value });
  }
  return Date.UTC(+value.slice(0, 4), +value.slice(5, 7) - 1, +value.slice(8, 10),
    +value.slice(11, 13), +value.slice(14, 16), +value.slice(17, 19));
}

/** The stored form of an instant: floored to the minute, written `YYYY-MM-DDTHH:MM:00Z`. */
export function formatInstant(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    throw new CalendarError('INVALID_DATE', 'Timestamp must be a finite number of milliseconds.', { value: epochMs });
  }
  const d = new Date(Math.floor(epochMs / 60000) * 60000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00Z`;
}

/** Shape test used by doc.js: is this value carrying a forbidden literal offset (spec §3.4)? */
export function hasLiteralOffset(value) {
  return typeof value === 'string' && /[Zz]$|[+-]\d{2}:\d{2}$/.test(value);
}

// ---------------------------------------------------------------------------------------------
// Ordinals and civil-date arithmetic
// ---------------------------------------------------------------------------------------------

export function dayOrdinal(dateStr) {
  const hit = dayOrdinalCache.get(dateStr);
  if (hit !== undefined) return hit;
  if (!isValidCivilDate(dateStr)) {
    throw new CalendarError('INVALID_DATE', `“${dateStr}” is not a valid calendar date.`, { value: dateStr });
  }
  const value = Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10)) / MS_PER_DAY;
  dayOrdinalCache.set(dateStr, value);
  return value;
}

export function civilDateFromOrdinal(ord) {
  if (!Number.isInteger(ord)) {
    throw new CalendarError('INVALID_DATE', 'Day ordinal must be an integer.', { value: ord });
  }
  const d = new Date(ord * MS_PER_DAY);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function addDays(dateStr, n) {
  return civilDateFromOrdinal(dayOrdinal(dateStr) + n);
}

/** Day of week, 0 = Sunday … 6 = Saturday. */
export function dow(dateStr) {
  return new Date(dayOrdinal(dateStr) * MS_PER_DAY).getUTCDay();
}

/**
 * The one reading of the term bounds (spec 5.1): the range is inclusive, an absent bound is
 * open, and a day outside it is dimmed but never hidden. Both views ask this through one helper so
 * the month grid and the time grid cannot drift into disagreeing about which day is 'outside'.
 */
export function isInTerm(date, bounds) {
  const { termStart, termEnd } = bounds ?? {};
  return !(termStart && date < termStart) && !(termEnd && date > termEnd);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function startOfWeek(dateStr, firstDayOfWeek = 0) {
  const ord = dayOrdinal(dateStr);
  const shift = ((dow(dateStr) - firstDayOfWeek) % 7 + 7) % 7;
  return civilDateFromOrdinal(ord - shift);
}

/**
 * The month grid containing `anchorDate` (spec §5.1): whole weeks from the week containing the
 * 1st to the week containing the last day, inclusive.
 * @returns {{ gridStart: string, gridEndExclusive: string, weeks: string[][] }}
 */
export function monthMatrix(anchorDate, firstDayOfWeek = 0) {
  const y = +anchorDate.slice(0, 4);
  const mo = +anchorDate.slice(5, 7);
  const first = `${anchorDate.slice(0, 4)}-${pad2(mo)}-01`;
  const last = civilDateFromOrdinal(dayOrdinal(first) + daysInMonth(y, mo) - 1);
  const gridStart = startOfWeek(first, firstDayOfWeek);
  const gridEndExclusive = addDays(startOfWeek(last, firstDayOfWeek), 7);
  const weeks = [];
  for (let s = dayOrdinal(gridStart); s < dayOrdinal(gridEndExclusive); s += 7) {
    const week = [];
    for (let i = 0; i < 7; i++) week.push(civilDateFromOrdinal(s + i));
    weeks.push(week);
  }
  return { gridStart, gridEndExclusive, weeks };
}

// ---------------------------------------------------------------------------------------------
// Zone plumbing
// ---------------------------------------------------------------------------------------------

const partsCache = new Map();

function civilPartsFormatter(zone) {
  let f = partsCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsCache.set(zone, f);
  }
  return f;
}

/** Test hook: number of live `Intl.DateTimeFormat` constructions in this module (spec §4.3). */
export function _partsCacheSize() {
  return partsCache.size;
}

/** Test hook: entry counts of the conversion memo tables (distinct from the formatter cache). */
export function _cachesSize() {
  return {
    civilDate: civilDateCache.map.size,
    dayOrdinal: dayOrdinalCache.map.size,
    civilInstant: civilInstantCache.map.size,
    instantCivil: instantCivilCache.map.size,
    zoneOffset: zoneOffsetCache.map.size,
    canonicalZone: canonicalZoneCache.map.size,
  };
}

/** Test hook: drop every memoized conversion result. Never needed for correctness — only for tests. */
export function _clearConversionCaches() {
  civilDateCache.map.clear();
  dayOrdinalCache.map.clear();
  civilInstantCache.map.clear();
  instantCivilCache.map.clear();
  zoneOffsetCache.map.clear();
  canonicalZoneCache.map.clear();
}

/**
 * The IANA name this runtime's ICU resolves `name` to, or null when it rejects the name. `resolveZone`
 * asked for this once per stored zone per document — and each answer cost an `Intl.DateTimeFormat`
 * construction — while the tzdb cannot change mid-run.
 */
function canonicalZoneName(name) {
  const hit = canonicalZoneCache.get(name);
  if (hit !== undefined) return hit;
  let value = null;
  try {
    value = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone ?? null;
  } catch {
    value = null;
  }
  canonicalZoneCache.set(name, value);
  return value;
}

/**
 * A fixed UTC offset written `±HH:MM` (the ECMA-402 / RFC 9557 offset form). It is handled with
 * plain arithmetic here rather than through `Intl`, because offset zones are not supported by every
 * runtime this component targets. It is how a series whose stored IANA zone this runtime rejects
 * keeps rendering at the offset its own data implies (timezone-migration-plan T-10).
 */
const RE_FIXED_OFFSET = /^[+-](\d{2}):(\d{2})$/;

/** Minutes east of UTC for a `±HH:MM` zone, or null when `zone` is not one. */
function fixedOffsetMinutes(zone) {
  const m = typeof zone === 'string' ? RE_FIXED_OFFSET.exec(zone) : null;
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  const minutes = +m[1] * 60 + +m[2];
  return zone[0] === '-' ? -minutes : minutes;
}

/** The `±HH:MM` zone for an offset in minutes east of UTC (rounded to whole minutes). */
export function fixedOffsetZone(offsetMinutes) {
  const total = Math.round(offsetMinutes);
  const sign = total < 0 ? '-' : '+';
  const abs = Math.min(23 * 60 + 59, Math.abs(total));
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function zoneParts(zone, epochMs) {
  const fixed = fixedOffsetMinutes(zone);
  if (fixed !== null) {
    const d = new Date(epochMs + fixed * 60000);
    return {
      year: String(d.getUTCFullYear()).padStart(4, '0'),
      month: pad2(d.getUTCMonth() + 1),
      day: pad2(d.getUTCDate()),
      hour: pad2(d.getUTCHours()),
      minute: pad2(d.getUTCMinutes()),
      second: pad2(d.getUTCSeconds()),
    };
  }
  const parts = {};
  for (const { type, value } of civilPartsFormatter(zone).formatToParts(new Date(epochMs))) {
    parts[type] = value;
  }
  return parts;
}

const zoneKnownGood = new Set();
const zoneKnownBad = new Set();

/**
 * Zone validity is decided by this runtime's tz database, which does not change while we run,
 * so each name is probed once. `civilToInstant` asks about the same zone ~6 times per conversion
 * (once directly, once per offset candidate), and constructing a formatter was the single most
 * expensive thing it did.
 */
export function isValidZone(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (fixedOffsetMinutes(name) !== null) return true;
  if (zoneKnownGood.has(name)) return true;
  if (zoneKnownBad.has(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    zoneKnownGood.add(name);
    return true;
  } catch {
    zoneKnownBad.add(name);
    return false;
  }
}

/** Environment guard (spec §4.6): does this runtime give us numeric zone parts + a device zone? */
export function supportsIntlZone() {
  try {
    const probe = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    const parts = probe.formatToParts(new Date(0));
    return (
      Array.isArray(parts) &&
      parts.length > 0 &&
      typeof Intl.DateTimeFormat().resolvedOptions().timeZone === 'string'
    );
  } catch {
    return false;
  }
}

export function deviceZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Amount to ADD to an instant to obtain civil wall-clock time in `zone` (spec §4.3).
 * Reads what `Intl` prints for a known instant; never trusts `longOffset`.
 */
export function zoneOffsetMs(epochMs, zone) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    throw new CalendarError('INVALID_DATE', 'Timestamp must be a finite number of milliseconds.', { value: epochMs });
  }
  if (!isValidZone(zone)) {
    throw new CalendarError('INVALID_ZONE', `Unknown time zone “${zone}”.`, { zone });
  }
  const key = cacheKey(zone, epochMs);
  const hit = zoneOffsetCache.get(key);
  if (hit !== undefined) return hit;
  const p = zoneParts(zone, epochMs);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const value = asUtc - Math.floor(epochMs / 1000) * 1000; // whole-second offsets
  zoneOffsetCache.set(key, value);
  return value;
}

export function instantToCivil(epochMs, zone) {
  const key = cacheKey(zone, epochMs);
  const hit = instantCivilCache.get(key);
  if (hit !== undefined) return hit;
  const p = zoneParts(zone, epochMs);
  const value = Object.freeze({ date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` });
  instantCivilCache.set(key, value);
  return value;
}

function naiveMs(dateStr, timeStr) {
  return Date.UTC(
    +dateStr.slice(0, 4),
    +dateStr.slice(5, 7) - 1,
    +dateStr.slice(8, 10),
    +(timeStr.slice(0, 2) || 0),
    +(timeStr.slice(3, 5) || 0),
    0,
  );
}

function offsetCandidates(zone, N, windowDays) {
  const probes = [-windowDays, -1, 0, 1, windowDays].map((d) => N + d * MS_PER_DAY);
  return [...new Set(probes.map((p) => zoneOffsetMs(p, zone)))];
}

/**
 * Civil value + zone -> instant (spec §4.3, §4.4).
 * gap -> shift forward by the gap length; fold -> earlier instant (Temporal `compatible`).
 * `fold: 'later'` picks the later instant of a fold instead — only for re-walling a stored value
 * that was already the later one (moveSpan); everything the user types resolves `compatible`.
 * @returns {{ epochMs: number, disambiguation: 'exact'|'gap'|'fold'|'unreachable' }}
 */
export function civilToInstant(dateStr, timeStr, zone, fold = 'earlier') {
  if (!isValidCivilDate(dateStr)) {
    throw new CalendarError('INVALID_DATE', `“${dateStr}” is not a valid calendar date.`, { value: dateStr });
  }
  if (!isValidTime(timeStr)) {
    throw new CalendarError('INVALID_DATE', `“${timeStr}” is not a valid time of day.`, { value: timeStr });
  }
  if (!isValidZone(zone)) {
    throw new CalendarError('INVALID_ZONE', `Unknown time zone “${zone}”.`, { zone });
  }

  const foldKey = fold === 'later' ? 'later' : 'earlier'; // the only two reads the module makes
  const key = cacheKey(zone, `${dateStr}T${timeStr}`, foldKey);
  const hit = civilInstantCache.get(key);
  if (hit !== undefined) return hit;

  const civil = `${dateStr}T${timeStr}`;
  const N = naiveMs(dateStr, timeStr);

  let offsets = offsetCandidates(zone, N, 2);
  if (offsets.length > 2) offsets = offsetCandidates(zone, N, 32); // spec §4.3 guard
  const unreachable = offsets.length > 2;

  const candidates = [...new Set(offsets.map((off) => N - off))]
    .filter((t) => {
      const c = instantToCivil(t, zone);
      return `${c.date}T${c.time}` === civil;
    })
    .sort((a, b) => a - b);

  let value;
  if (candidates.length === 1) value = { epochMs: candidates[0], disambiguation: 'exact' };
  else if (candidates.length === 0) {
    value = { epochMs: N - Math.min(...offsets), disambiguation: unreachable ? 'unreachable' : 'gap' };
  } else {
    const pick = fold === 'later' ? candidates[candidates.length - 1] : candidates[0];
    value = { epochMs: pick, disambiguation: unreachable ? 'unreachable' : 'fold' };
  }
  value = Object.freeze(value);
  civilInstantCache.set(key, value);
  return value;
}

/** `YYYY-MM-DDTHH:MM` wall-clock time of an instant in `zone`. */
export function utcToCivil(epochMs, zone) {
  const c = instantToCivil(epochMs, zone);
  return `${c.date}T${c.time}`;
}

/** Epoch ms of a civil `YYYY-MM-DDTHH:MM` read as if it were UTC — for fixed-offset arithmetic. */
export function naiveCivilMs(civilDateTime) {
  return naiveMs(civilDateTime.slice(0, 10), civilDateTime.slice(11, 16));
}

/**
 * The one civil-span → instants conversion (timezone-migration-plan §5.1). `start`/`end` are civil
 * `YYYY-MM-DDTHH:MM` values in `zone`; `end` may equal `start` (a timed task's point).
 *  - A start in a gap shifts BOTH ends forward by the gap's length, so the duration survives
 *    (spec §4.4, A-3: the 75-minute 02:30–03:45 event stays 75 minutes).
 *  - Otherwise each end resolves on its own; a fold resolves to the earlier instant.
 * `disambiguation` reports the start's resolution ('exact' | 'gap' | 'fold' | 'unreachable').
 * @returns {{ startMs: number, endMs: number, disambiguation: string }}
 */
export function civilSpanToInstants(start, end, zone) {
  const s = civilToInstant(start.slice(0, 10), start.slice(11, 16), zone);
  let endCivil = end;
  if (s.disambiguation === 'gap' || s.disambiguation === 'unreachable') {
    // The gap's length is how far the wall clock moved: resolved civil start minus requested.
    const shift = Math.round((naiveCivilMs(utcToCivil(s.epochMs, zone)) - naiveCivilMs(start)) / 60000);
    endCivil = shiftCivil(end, shift);
  }
  const e = endCivil === start ? s : civilToInstant(endCivil.slice(0, 10), endCivil.slice(11, 16), zone);
  return { startMs: s.epochMs, endMs: e.epochMs, disambiguation: s.disambiguation };
}

/**
 * Is `epochMs` the LATER of the two instants its wall-clock time names in `zone` (the second pass
 * through a fall-back fold)? The editor never produces one by itself (T-11 resolves a typed fold
 * to the earlier instant), so a stored later instant is a deliberate value that I-5 keeps.
 */
export function isLaterFold(epochMs, zone) {
  const c = instantToCivil(epochMs, zone);
  const r = civilToInstant(c.date, c.time, zone);
  return r.disambiguation === 'fold' && r.epochMs < Math.floor(epochMs / 60000) * 60000;
}

/**
 * Re-wall a stored span (timezone-migration-plan §3, T-6, A-40): keep each bound's wall-clock time
 * from `fromZone`, shifted by `deltaMinutes` of civil time, and resolve it in `toZone`. `endMs` is
 * null for a single instant (a task's `due`, a one-sided override).
 *  - The bounds resolve as one span: a start whose wall-clock time does not exist in `toZone` (a
 *    gap) moves forward by the gap, and the end follows at the span's stored length — the duration
 *    survives (spec §4.4, A-3's rule). The length is the ELAPSED one: the source is two instants,
 *    and a span that itself crossed a transition has a civil length that is not its real one.
 *    Resolving each bound on its own instead could put the end before the start.
 *  - Otherwise each bound keeps its wall-clock time, and an end that would land at or before the
 *    start keeps the span's stored length.
 *  - A bound that was the later pass of a fold stays the later pass when its wall-clock time is
 *    ambiguous in `toZone` too, instead of collapsing to the earlier one (I-5).
 * `exact` is false when a resolved bound does not read back as its requested wall-clock time in
 * `toZone` (a gap or a skipped day): the caller must not report such a value as unchanged.
 * @returns {{ startMs: number, endMs: number|null, start: string, end: string|null, exact: boolean }}
 *  `start`/`end` are the resolved civil values in `toZone`.
 */
export function moveSpan(startMs, endMs, fromZone, toZone, deltaMinutes = 0) {
  const wanted = (ms) => shiftCivil(utcToCivil(ms, fromZone), deltaMinutes);
  const resolve = (civil, fromMs) => civilToInstant(
    civil.slice(0, 10), civil.slice(11, 16), toZone, isLaterFold(fromMs, fromZone) ? 'later' : 'earlier',
  );
  const startCivil = wanted(startMs);
  const s = resolve(startCivil, startMs);
  const start = utcToCivil(s.epochMs, toZone);
  if (endMs === null || endMs === undefined) {
    return { startMs: s.epochMs, endMs: null, start, end: null, exact: start === startCivil };
  }
  const endWanted = wanted(endMs);
  const length = Math.max(60000, endMs - startMs);
  let eMs = start === startCivil ? resolve(endWanted, endMs).epochMs : s.epochMs + length;
  if (eMs <= s.epochMs) eMs = s.epochMs + length;
  const end = utcToCivil(eMs, toZone);
  return { startMs: s.epochMs, endMs: eMs, start, end, exact: start === startCivil && end === endWanted };
}

/**
 * Re-wall an instant: keep its wall-clock time while moving it from `fromZone` to `toZone`,
 * optionally shifted by `deltaMinutes` of civil time (timezone-migration-plan §3, T-6, A-40). The
 * single-instant case of moveSpan — so a later fold pass stays the later pass.
 */
export function moveInstant(epochMs, fromZone, toZone, deltaMinutes = 0) {
  return moveSpan(epochMs, null, fromZone, toZone, deltaMinutes).startMs;
}

/** Today's civil date in `zone` (spec §4.3; used for "today" and monthly anchors). */
export function todayInZone(zone, nowMs = Date.now()) {
  return instantToCivil(nowMs, zone).date;
}

/**
 * Human zone label via `Intl` (spec §4.3, A-73). Never a hardcoded abbreviation.
 * @returns {string} whatever this runtime prints, e.g. EST / GMT+13:45 / UTC
 */
export function zoneLabel(epochMs, zone) {
  if (fixedOffsetMinutes(zone) !== null) return `UTC${zone}`;
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' });
  const part = f.formatToParts(new Date(epochMs)).find((p) => p.type === 'timeZoneName');
  return part ? part.value : zone;
}

// ---------------------------------------------------------------------------------------------
// Zone-ID portability (spec §4.3, §11.5)
// ---------------------------------------------------------------------------------------------

/**
 * Alias table for zone IDs this runtime's ICU may reject or rename. Seeded with the cases the
 * spec verified; an implementation agent should regenerate it from the tzdb `backward` file.
 */
const ZONE_ALIASES = Object.freeze({
  'Asia/Kyiv': 'Europe/Kiev',
  'Asia/Kolkata': 'Asia/Calcutta',
  'Asia/Kathmandu': 'Asia/Katmandu',
  'US/Eastern': 'America/New_York',
  'Pacific/Kanton': 'Pacific/Enderbury',
  'Europe/Uzhgorod': 'Europe/Kiev',
  Reykjavik: 'Atlantic/Reykjavik',
  'Etc/UTC': 'UTC',
});

/**
 * Resolve a stored zone ID to something this runtime accepts (spec §4.3).
 * @returns {{ zone: string, source: 'stored'|'canonical'|'alias'|'device', requested: string }}
 */
export function resolveZone(stored, fallbackZone = deviceZone()) {
  const requested = typeof stored === 'string' ? stored : '';
  if (fixedOffsetMinutes(requested) !== null) return { zone: requested, source: 'stored', requested };
  if (isValidZone(requested)) {
    const canonical = canonicalZoneName(requested) ?? requested;
    return { zone: requested, source: canonical === requested ? 'stored' : 'canonical', requested };
  }
  const alias = ZONE_ALIASES[requested];
  if (alias && isValidZone(alias)) {
    return { zone: alias, source: 'alias', requested };
  }
  return { zone: fallbackZone, source: 'device', requested };
}
