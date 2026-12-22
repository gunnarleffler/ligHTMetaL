/**
 * recurrence.js — rule membership, series expansion, occurrence identity (spec §7).
 *
 * Every function here reads an item's CIVIL projection (project.js): `start`/`end` or
 * `dueDate`/`dueTime` in the item's own zone, and override bounds in civil form. A stored v2 item
 * — UTC instants plus a zone — must be projected first (timezone-migration-plan §5.2).
 *
 * Pure. The rule itself lives in rule.js: compiled once per rule, anchor and zone, it answers which
 * days the pattern generates and where the series ends. Expansion is one forward walk over the
 * view's day ordinals, never from the anchor, so an old series costs what a new one does. Then one
 * pass over the item's overrides, for occurrences moved in from outside the walk (A-76). The rule's
 * end (`count`, `until`, or none) is authoritative; `termEnd` never hides occurrences here (§7.7).
 */
import { LIMITS } from './doc.js';
import {
  dayOrdinal,
  civilDateFromOrdinal,
  addDays,
  shiftCivil,
  isValidCivilDate,
  isValidTime,
  resolveZone,
} from './dates.js';
import { minutesBetween } from './format.js';
import { compileRule } from './rule.js';

/** `${item.id}@${generated civil start}` — stable across DST, edits, and sorting (spec §7.2). */
export function occurrenceKey(item, civilStart) {
  return `${item.id}@${civilStart}`;
}

/** The civil value a rule generates on `dayDate` for this item (a datetime for events, a date for tasks). */
function generatedStart(item, kind, dayDate) {
  if (kind === 'task') return dayDate;
  if (item.allDay) return dayDate;
  return `${dayDate}T${item.start.slice(11)}`;
}

/** The civil date a series is anchored at (spec §7.3: the series never generates before it). */
export function seriesBaseDate(item, kind) {
  if (kind === 'task') return item.dueDate;
  return item.allDay ? item.start : item.start.slice(0, 10);
}

/** Inclusive first/last civil day a half-open civil span occupies (spec §5.2). */
export function inclusiveDaySpan(startDate, startTime, endDate, endTime, allDay) {
  if (allDay) return { firstDay: startDate, lastDay: addDays(endDate, -1) };
  if (endTime === '00:00') {
    return { firstDay: startDate, lastDay: startDate === endDate ? startDate : addDays(endDate, -1) };
  }
  return { firstDay: startDate, lastDay: endDate };
}

/**
 * The override patch that applies to the occurrence generated at `civilStart` (spec §7.4,
 * A-75a shape tolerance). An exact key wins; failing that, a key in the OTHER shape for the
 * same day applies, so a key left in its old shape by an `allDay` toggle ("All day" flipped on
 * a series that already had skips or edits) stays effective instead of silently doing nothing.
 * A datetime key day-matches only a bare-date generated start: on a timed series a datetime key
 * still matches exactly (A-75a). When several stale keys of the other shape share a day, the
 * first in stored order wins. Returns `undefined` when the occurrence has no override.
 *
 * The tolerance is an `allDay`-flip phenomenon and applies to events only: tasks have no
 * `allDay` field, so a task key can never be left stale by a flip, and a task's keys keep exact
 * semantics (H4 — a datetime key never matches a task's date key).
 */
export function findOverride(item, kind, civilStart) {
  const overrides = item.overrides;
  if (!overrides || typeof overrides !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(overrides, civilStart)) return overrides[civilStart];
  const effectiveKind = kind ?? item.kind ?? (item.dueDate !== undefined ? 'task' : 'event');
  if (effectiveKind === 'task') return undefined;
  const day = civilStart.slice(0, 10);
  if (civilStart.length === 10) {
    // A bare-date generated start (all-day series): a stale datetime key day-matches.
    for (const key of Object.keys(overrides)) {
      if (key.length > 10 && key.slice(0, 10) === day) return overrides[key];
    }
    return undefined;
  }
  // A timed generated start: a date-only key day-matches (A-75a).
  if (Object.prototype.hasOwnProperty.call(overrides, day)) return overrides[day];
  return undefined;
}

/**
 * The civil span the occurrence generated at `civilStart` renders, with its override applied
 * (spec §7.4) and its end already half-open (spec §5.2): an all-day event's inclusive document end
 * and a date-only task's due date are converted here, and a timed task is a zero-length point.
 * Shared by expansion (is it in the range?) and model.js (what does it render?) so the two can
 * never disagree. DST resolution needs a zone, so it happens afterwards, in model.js.
 *
 * Never throws because of a stored override (A-78): buildModel runs on every keystroke, and a
 * patch normalize() never saw, or one in the wrong shape for the item's mode, must not take the
 * whole calendar down. A patch that cannot be applied, or that yields a span model.js could not
 * resolve, is ignored and the occurrence renders where its rule put it. Only the patch is guarded:
 * a span the item itself cannot produce still throws.
 */
export function occurrenceSpan(item, kind, civilStart, override = findOverride(item, kind, civilStart) || {}) {
  if (override && typeof override === 'object' && Object.keys(override).length > 0) {
    try {
      const span = spanWithOverride(item, kind, civilStart, override);
      if (isWellFormedSpan(span)) {
        // model.js needs to know the patch was applied, to place its stored instants exactly
        // (timezone-migration-plan §5.2). Non-enumerable: the span's shape is unchanged.
        Object.defineProperty(span, 'fromOverride', { value: true });
        return span;
      }
    } catch {
      // Fall back to the generated span below.
    }
  }
  return spanWithOverride(item, kind, civilStart, {});
}

function isWellFormedSpan(s) {
  if (!(isValidCivilDate(s.startDate) && isValidTime(s.startTime)
    && isValidCivilDate(s.endDate) && isValidTime(s.endTime))) return false;
  // Shape alone is not enough: a stored patch can put an end before its start, which would render
  // as a negative duration or stretch to midnight. The caller then ignores the patch entirely and
  // the occurrence renders where its rule put it.
  if (s.allDay) {
    // An all-day end is the inclusive end + 1 at 00:00; equal days would leave no day at all,
    // so here the end must be strictly after the start.
    return dayOrdinal(s.endDate) > dayOrdinal(s.startDate);
  }
  // A timed task is a zero-length point (§5.2): equal bounds are well-formed; earlier is not.
  return `${s.endDate}T${s.endTime}` >= `${s.startDate}T${s.startTime}`;
}

function spanWithOverride(item, kind, civilStart, override) {
  const has = (key) => Object.prototype.hasOwnProperty.call(override, key);
  // The generated civil start anchors a recurring occurrence (spec §7.3) and may be moved by an
  // override. For a non-recurring item the generated start IS the item's own start.
  const genDate = civilStart.slice(0, 10);
  const genTime = civilStart.length > 10 ? civilStart.slice(11) : null;

  if (kind === 'task') {
    const startDate = has('dueDate') ? override.dueDate : civilStart;
    const dueTime = has('dueTime') ? override.dueTime : (item.dueTime ?? null);
    // A due time marks a point, not a span.
    if (dueTime) return { allDay: false, startDate, startTime: dueTime, endDate: startDate, endTime: dueTime };
    return { allDay: true, startDate, startTime: '00:00', endDate: addDays(startDate, 1), endTime: '00:00' };
  }
  if (has('allDay') ? override.allDay : item.allDay) {
    const startDate = has('start') ? override.start : genDate;
    // The series' day count is read only when the override gives no end: a timed series made
    // all-day for one occurrence has datetime bounds, which are not day arithmetic.
    const endInclusive = has('end') ? override.end : addDays(startDate, dayOrdinal(item.end) - dayOrdinal(item.start));
    return { allDay: true, startDate, startTime: '00:00', endDate: addDays(endInclusive, 1), endTime: '00:00' };
  }
  const startCivil = has('start') ? override.start : `${genDate}T${genTime}`;
  // Preserve the series duration regardless of the occurrence's date (spec §7.3).
  const endCivil = has('end') ? override.end : shiftCivil(startCivil, minutesBetween(item.start, item.end));
  return {
    allDay: false,
    startDate: startCivil.slice(0, 10),
    startTime: startCivil.slice(11),
    endDate: endCivil.slice(0, 10),
    endTime: endCivil.slice(11),
  };
}

/**
 * Does the occurrence generated at `civilStart` render on any day of `range`? (overrides applied)
 * A malformed override value cannot be placed; `fallback` is the answer then, so a bad override
 * elsewhere in a series never throws out of expansion (A-78 repairs those in normalize()).
 */
function rendersInRange(item, kind, civilStart, range, fallback) {
  try {
    const s = occurrenceSpan(item, kind, civilStart);
    const { firstDay, lastDay } = inclusiveDaySpan(s.startDate, s.startTime, s.endDate, s.endTime, s.allDay);
    return firstDay < range.endExclusive && lastDay >= range.start;
  } catch {
    return fallback;
  }
}

/**
 * Whole days an un-overridden occurrence runs past the day it is generated on (0 for most items;
 * also 0 when the item has no usable end, which is what expansion assumed before it looked back).
 */
function spillDays(item, kind) {
  try {
    const s = occurrenceSpan(item, kind, generatedStart(item, kind, seriesBaseDate(item, kind)), {});
    const { firstDay, lastDay } = inclusiveDaySpan(s.startDate, s.startTime, s.endDate, s.endTime, s.allDay);
    return Math.max(0, dayOrdinal(lastDay) - dayOrdinal(firstDay));
  } catch {
    return 0;
  }
}

/** The first start rule.js compiles against: a time only for timed events and timed tasks. */
function seriesAnchor(item, kind) {
  if (kind === 'task') return { date: item.dueDate, time: item.dueTime ?? null };
  if (item.allDay) return { date: item.start, time: null };
  return { date: item.start.slice(0, 10), time: item.start.slice(11, 16) };
}

/**
 * The zone a series' exact UTC cutoff is placed in: the item's placement zone (project.js
 * placementZone), passed as `ctx.zone`. Without it, the zone the item names is used when this
 * runtime knows it, which is what placement picks then. Never the viewer's zone: an item whose zone
 * is unknown here gets null, and an exact cutoff then refuses to compile (INVALID_ZONE).
 */
function seriesZone(item, ctx) {
  if (ctx.zone) return ctx.zone;
  const r = resolveZone(item.zone, null);
  return r.source === 'device' ? null : r.zone;
}

// Compiled rules, per rule object. Normalized documents are never mutated (as in project.js), so an
// entry can only go stale when the anchor or zone changes, and both are part of the key.
const compiled = new WeakMap();

/**
 * The item's compiled rule (rule.js compileRule): `matches(ord)` for the pattern, `lastOrd` and
 * `inTerm(civilStart)` for the end. The anchor is always occurrence 1, and `count` ranks generated
 * starts, so skips and overrides never move the end.
 */
export function compileSeries(item, kind, ctx = {}) {
  const rule = item.recurrence;
  const anchor = seriesAnchor(item, kind);
  const zone = seriesZone(item, ctx);
  const key = `${anchor.date} ${anchor.time} ${zone}`;
  let byKey = compiled.get(rule);
  if (!byKey) {
    byKey = new Map();
    compiled.set(rule, byKey);
  }
  let series = byKey.get(key);
  if (!series) {
    series = compileRule(rule, anchor, zone);
    byKey.set(key, series);
  }
  return series;
}

/**
 * How many of the item's override keys the current rule no longer generates (spec §7.4, A-41).
 * Changing the rule itself (its pattern or its end) can leave override keys pointing at
 * occurrences that no longer exist. Those orphans are retained in the document (harmless), never
 * applied to expansion, and reported to the host through getIssues(). An item with no overrides
 * costs nothing — this returns before any date arithmetic. Membership is judged by the key, the
 * original generated start, never by where an override moved the occurrence. `ctx.zone` is the
 * item's placement zone (see seriesZone).
 */
export function orphanedOverrideCount(item, kind, ctx = {}) {
  const overrides = item.overrides;
  if (!overrides) return 0;
  const keys = Object.keys(overrides);
  if (keys.length === 0) return 0;
  const effectiveKind = kind ?? item.kind ?? ctx.kind ?? 'event';
  const series = item.recurrence ? compileSeries(item, effectiveKind, ctx) : null;
  const rdateDays = new Set();
  const rdateExact = new Set();
  if (Array.isArray(item.rdates) && item.rdates.length > 0) {
    const base = seriesBaseDate(item, effectiveKind);
    rdateDays.add(base);
    rdateExact.add(generatedStart(item, effectiveKind, base));
    for (const r of item.rdates) {
      if (typeof r !== 'string' || !isValidCivilDate(r.slice(0, 10))) continue;
      rdateDays.add(r.slice(0, 10));
      rdateExact.add(r.length === 10 ? generatedStart(item, effectiveKind, r) : r);
    }
  }
  let count = 0;
  for (const civilStart of keys) {
    const day = typeof civilStart === 'string' ? civilStart.slice(0, 10) : '';
    if (!isValidCivilDate(day)) { count += 1; continue; }
    if (rdateExact.has(civilStart) || (rdateDays.has(day) && effectiveKind !== 'task')) continue;
    if (!series) { count += 1; continue; }
    // The rule must generate on the day, within its end, and generate exactly this civil start.
    // Keys of occurrences merely skipped via `exdates` still count as generated — not orphans.
    // Shape tolerance (A-75a, findOverride): a key in the other shape still belongs to this day's
    // occurrence, so a stale key left by an `allDay` flip is not an orphan either.
    const gen = generatedStart(item, effectiveKind, day);
    const staleShape = effectiveKind !== 'task'
      && ((gen.length === 10 && civilStart.length > 10) || (gen.length === 16 && civilStart.length === 10));
    if (!series.matches(dayOrdinal(day)) || !series.inTerm(gen)
        || (gen !== civilStart && !staleShape)) count += 1;
  }
  return count;
}

/**
 * Expand one item over a civil day range.
 * @param {object} item normalized event/task
 * @param {'event'|'task'} kind
 * @param {{ start: string, endExclusive: string }} range civil days, half-open
 * @param {{ zone?: string, maxCandidates?: number }} ctx `zone` is the item's placement zone
 *  (project.js), read only by an exact UTC `until`; see seriesZone.
 * @returns {{ occurrences: Array<{civilStart:string,key:string,overridden:boolean}>, truncated: boolean, candidates: number }}
 */
export function expandSeries(item, kind, range, ctx = {}) {
  const base = seriesBaseDate(item, kind);
  const out = [];
  let candidates = 0;
  let truncated = false;

  const rdates = Array.isArray(item.rdates) ? item.rdates : [];
  if (!item.recurrence && rdates.length === 0) {
    // Included whenever its own span meets the range — an item that began before the range and is
    // still running is in it (spec §7.3, A-76), never filtered by its start date alone.
    const civilStart = generatedStart(item, kind, base);
    if (rendersInRange(item, kind, civilStart, range, base >= range.start && base < range.endExclusive)) {
      out.push({ civilStart, key: occurrenceKey(item, civilStart), overridden: false });
      return { occurrences: out, truncated, candidates: 1 };
    }
    return { occurrences: out, truncated, candidates: 0 };
  }

  const maxCandidates = ctx.maxCandidates ?? LIMITS.maxExpansionCandidates;
  const series = item.recurrence ? compileSeries(item, kind, ctx) : null;
  const rangeLo = dayOrdinal(range.start) - spillDays(item, kind);
  const rangeHi = dayOrdinal(range.endExclusive) - 1;
  // Reach back exactly as far as one occurrence can spill forward, so a multi-day or overnight
  // occurrence generated before the range still lands in it — no fixed lookahead involved. The
  // walk stops at the range's last day or the series' last occurrence, whichever comes first.
  const lo = series ? Math.max(series.baseOrd, rangeLo) : rangeLo;
  const hi = series ? Math.min(rangeHi, series.lastOrd ?? Infinity) : rangeHi;

  const overrides = item.overrides ?? {};
  // Skip keys come in two shapes (spec §7.4, A-75a): normalize() deliberately keeps a 10-char
  // date-only key on any item, and an exact-string match would leave it inert on a timed series —
  // the skip would do nothing and the user could not remove it (it is already recorded as
  // excluded). So a date-only key skips whichever occurrence the rule generates on that day:
  // a series has one time-of-day, so at most one occurrence per day can match. A datetime key
  // keeps its exact match. For all-day series and tasks the generated start IS a bare date, so
  // there the day test and the exact test are the same test. The same day-tolerance runs the
  // OTHER way across an `allDay` flip (spec §7.4, A-75a): a datetime key left in the timed shape
  // day-matches a bare-date generated start, so toggling "All day" on a series that already had
  // skips never resurrects a skipped occurrence. Stored keys are never rewritten — matching
  // tolerates both shapes, so nothing is dropped or shifted (A-76c).
  // The day-tolerance across shapes is an `allDay`-flip phenomenon and applies to events only:
  // a task has no `allDay` field, so its keys can never be left stale by a flip, and they keep
  // exact semantics (H4 — a datetime skip key never matches a task's date key).
  const tolerant = kind !== 'task';
  const exdateTimes = new Set();
  const exdateDays = new Set();
  const exdateLegacyDays = new Set();
  for (const x of item.exdates ?? []) {
    if (typeof x !== 'string') continue;
    if (x.length === 10) exdateDays.add(x);
    else { exdateTimes.add(x); if (tolerant) exdateLegacyDays.add(x.slice(0, 10)); }
  }
  const isSkipped = (civilStart) => (civilStart.length === 10
    ? exdateDays.has(civilStart) || exdateLegacyDays.has(civilStart)
    : exdateTimes.has(civilStart) || exdateDays.has(civilStart.slice(0, 10)));
  const emitted = new Set();
  if (series) {
    for (let ord = lo; ord <= hi; ord++) {
      candidates += 1;
      if (candidates > maxCandidates) {
        truncated = true;
        break;
      }
      if (!series.matches(ord)) continue;
      const civilStart = generatedStart(item, kind, civilDateFromOrdinal(ord));
      if (isSkipped(civilStart)) continue;
      emitted.add(civilStart);
      out.push({
        civilStart,
        key: occurrenceKey(item, civilStart),
        overridden: findOverride(item, kind, civilStart) !== undefined,
      });
    }
  } else {
    // RDATE-only item (no RRULE): include the anchor itself when it falls in the range.
    const baseOrd = dayOrdinal(base);
    if (baseOrd >= rangeLo && baseOrd <= rangeHi) {
      const civilStart = generatedStart(item, kind, base);
      if (!isSkipped(civilStart)) {
        emitted.add(civilStart);
        out.push({
          civilStart,
          key: occurrenceKey(item, civilStart),
          overridden: findOverride(item, kind, civilStart) !== undefined,
        });
      }
    }
  }

  // Explicit extra recurrence dates (RDATE): union with the rule/anchor starts, honoring skips.
  let addedRdate = false;
  const rdateSet = new Set();
  if (!series) rdateSet.add(generatedStart(item, kind, base));
  for (const rawRdate of rdates) {
    if (typeof rawRdate !== 'string') continue;
    const day = rawRdate.slice(0, 10);
    if (!isValidCivilDate(day)) continue;
    const civilStart = rawRdate.length === 10 ? generatedStart(item, kind, day) : rawRdate;
    rdateSet.add(civilStart);
    const ord = dayOrdinal(day);
    if (ord < rangeLo || ord > rangeHi) continue;
    if (emitted.has(civilStart) || isSkipped(civilStart)) continue;
    emitted.add(civilStart);
    addedRdate = true;
    out.push({
      civilStart,
      key: occurrenceKey(item, civilStart),
      overridden: findOverride(item, kind, civilStart) !== undefined,
    });
  }

  // An override can move an occurrence into the range from a day the walk never visits — any
  // distance, including from before the range or past the series' end (spec §7.3, A-76). Days
  // inside the walked window belong to the walk (and to its truncation); exdates still suppress.
  // Only keys the rule really generates count: the key's own day must match the pattern and be in
  // term. A key it never produces is an orphan (A-41), not an occurrence.
  let moved = false;
  for (const civilStart of Object.keys(overrides)) {
    const day = civilStart.slice(0, 10);
    if (!isValidCivilDate(day)) continue;
    const ord = dayOrdinal(day);
    const inWalk = series ? (ord >= lo && ord <= hi) : (ord >= rangeLo && ord <= rangeHi);
    if (inWalk || isSkipped(civilStart)) continue;
    const gen = generatedStart(item, kind, day);
    const exactRdate = rdateSet.has(civilStart);
    const fromRdate = exactRdate || rdateSet.has(gen);
    if (!fromRdate && (!series || !series.matches(ord) || !series.inTerm(gen))) continue;
    // The key counts when it is the generated start, an exact RDATE key, or when shape tolerance
    // applies across an `allDay` flip (A-75a, findOverride).
    const staleShape = tolerant
      && ((gen.length === 10 && civilStart.length > 10) || (gen.length === 16 && civilStart.length === 10));
    if (!exactRdate && civilStart !== gen && !staleShape) continue;
    const targetKey = exactRdate ? civilStart : gen;
    if (isSkipped(targetKey)) continue; // a skip on the generated start itself still suppresses it
    if (!rendersInRange(item, kind, targetKey, range, false)) continue;
    out.push({ civilStart: targetKey, key: occurrenceKey(item, targetKey), overridden: true });
    moved = true;
  }
  if (moved || addedRdate) out.sort((a, b) => (a.civilStart < b.civilStart ? -1 : a.civilStart > b.civilStart ? 1 : 0));
  return { occurrences: out, truncated, candidates };
}
