/**
 * model.js — document + range -> frozen occurrence records (spec §5.2).
 *
 * Pure. This is the only shape that layout and rendering see, so every view agrees on what exists.
 * Half-open conversion (all-day inclusive end, task due dates) happens in one place,
 * `occurrenceSpan()` in recurrence.js, so expansion's range test and the record built here agree.
 *
 * Placement (timezone-migration-plan §5.2): each item is projected into its OWN zone (project.js),
 * expanded there, and its timed occurrences are placed at instants — a stored instant exactly (a
 * one-off, an override), a generated civil value through `civilSpanToInstants`. Records are then
 * shown in the DISPLAY zone: the device zone in `device` mode, otherwise the calendar zone. All-day
 * events and date-only tasks are floating and never converted (I-3).
 */
import { LIMITS } from './doc.js';
import { expandSeries, occurrenceSpan, inclusiveDaySpan, findOverride } from './recurrence.js';
import { projectItem, needsZone } from './project.js';
import { NEUTRAL_KEY } from './palette.js';
import {
  civilToInstant,
  civilSpanToInstants,
  instantToCivil,
  resolveZone,
  deviceZone,
  civilDateFromOrdinal,
  dayOrdinal,
  addDays,
  startOfWeek,
} from './dates.js';

/** Categories in display order, with the built-in neutral entry always last (spec §3.3, §9.4). */
function buildCategories(doc) {
  const sorted = [...doc.categories].sort(
    (a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : 1),
  );
  return [...sorted, { id: NEUTRAL_KEY, name: 'Uncategorized', color: NEUTRAL_KEY, order: Infinity, builtin: true }];
}

/**
 * Civil days an interval paints in `zoneName`, by interval overlap (spec §5.2). Day `d` ends at the
 * NEXT day's midnight, never `dayStart + 24h`: a fall-back day is 25 hours long (A-74).
 * A zero-length point (a timed task) occupies the one day that contains it, even at 00:00.
 */
function civilDaysCovered(startMs, endMs, zoneName, dayStartMs = (d) => civilToInstant(d, '00:00', zoneName).epochMs) {
  const first = instantToCivil(startMs, zoneName).date;
  if (endMs <= startMs) return [first];
  const last = instantToCivil(endMs, zoneName).date;
  const days = [];
  let d = first;
  for (let i = 0; i < 400; i++) {
    const next = addDays(d, 1);
    if (startMs < dayStartMs(next) && endMs > dayStartMs(d)) days.push(d);
    if (d === last) break;
    d = next;
  }
  return days;
}

/**
 * Show one timed occurrence on another zone's wall clock (plan §5.2 step 5). A read-only transform:
 * all-day events and date-only tasks never move (a civil date is not an instant), and recurrence was
 * already expanded in the item zone before this runs. The key stays the item-zone one — it is the
 * DOM key and the occurrence's stable identity (§7.2); only the displayed civil values and `days`
 * are recomputed, and `displayedZone` records the conversion.
 */
export function toDisplayView(occ, displayZoneName, dayStartMs) {
  if (occ.allDay || occ.dateOnly) return occ;
  const start = instantToCivil(occ.startMs, displayZoneName);
  const end = instantToCivil(occ.endMs, displayZoneName);
  const span = inclusiveDaySpan(start.date, start.time, end.date, end.time, false);
  return {
    ...occ,
    start: { date: start.date, time: start.time },
    endExclusive: { date: end.date, time: end.time },
    days: civilDaysCovered(occ.startMs, occ.endMs, displayZoneName, dayStartMs),
    firstDay: span.firstDay,
    lastDay: span.lastDay,
    displayedZone: displayZoneName,
    // T-13: the wall clock in the item's own zone, so an accessible label can state both times.
    itemTime: { date: occ.start.date, time: occ.start.time, zone: occ.zone },
  };
}

const has = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Build occurrence records for a range.
 * @param {object} doc normalized document
 * @param {{ start: string, endExclusive: string }} range civil days in the DISPLAY zone, half-open
 * @param {{ zone?: string, now?: number, zoneDisplay?: string, deviceZone?: string, hiddenCategoryIds?: Set<string> }} [opts]
 *   `zone` is the fallback when the calendar zone does not resolve. `hiddenCategoryIds` is the
 *   internal category-visibility filter (sidebar): occurrences whose RESOLVED category id — after
 *   the occurrence's own override, and an unknown/removed id counting as Uncategorized — is in the
 *   Set are left out BEFORE the visible-occurrence cap, so a hidden category never spends a cap
 *   slot. It is view state only: the document, the occurrence records and every other export are
 *   untouched.
 */
export function buildModel(doc, range, opts = {}) {
  const zone = resolveZone(doc.settings.timezone, opts.zone || deviceZone()).zone;
  const displayZone = opts.zoneDisplay === 'device' && opts.deviceZone ? opts.deviceZone : zone;
  const hiddenCategoryIds = opts.hiddenCategoryIds instanceof Set ? opts.hiddenCategoryIds : null;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  // Today and the now-line follow the display zone (plan §5.2, review #13).
  const todayDate = instantToCivil(now, displayZone).date;
  // M4 under v2: an item placed in a zone other than the display zone can be shown up to ~26 h
  // away from its own dates, so it is generated over a widened range and kept only when its
  // DISPLAYED days meet `range`. Applies in both display modes — a Tokyo item in a New York
  // calendar needs it as much as a device-mode view does (plan §5.2 "Scan range").
  const widened = expandedRange(range, LIMITS.expansionLookaheadDays);

  const categories = buildCategories(doc);
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const byId = new Map();
  const notices = [];
  const collected = [];
  let truncated = false;

  // Memoized midnight instants per zone and civil day (avoid repeated Intl probes inside a build).
  const dayStartCache = new Map();
  const dayStartFor = (zoneName) => {
    let cache = dayStartCache.get(zoneName);
    if (!cache) {
      cache = new Map();
      dayStartCache.set(zoneName, cache);
    }
    return (dateStr) => {
      let v = cache.get(dateStr);
      if (v === undefined) {
        v = civilToInstant(dateStr, '00:00', zoneName).epochMs;
        cache.set(dateStr, v);
      }
      return v;
    };
  };
  const displayDayStart = dayStartFor(displayZone);

  function makeOccurrence(p, stored, kind, civilStart, overridden) {
    const item = p.item;
    // Shape-tolerant lookup (A-75a): a key left in the other shape by an `allDay` flip still
    // applies to the occurrence, exactly as expansion decided it does.
    const override = findOverride(item, kind, civilStart);
    const eff = { ...item, ...(override || {}) };
    const cat = categoryById.get(eff.categoryId) || categoryById.get(NEUTRAL_KEY);
    const palette = eff.color || cat.color || NEUTRAL_KEY;
    const occNotices = [];

    // Override applied, ends half-open (spec §5.2, §7.4); a timed task is a zero-length point.
    const span = occurrenceSpan(item, kind, civilStart, override || {});
    const { allDay } = span;
    let startDate = span.startDate;
    let startTime = span.startTime;
    let endDate = span.endDate;
    let endTime = span.endTime;
    let startMs;
    let endMs;
    let days = null;
    let occZone = null;

    if (allDay) {
      // Floating: placed by its civil dates in every zone, ordered at the display zone's midnight.
      startMs = displayDayStart(startDate);
      endMs = displayDayStart(endDate);
    } else {
      occZone = p.zone;
      // A stored instant places its bound exactly (plan §5.2 step 4) — a one-off's own value, or
      // the override's when the override supplied that bound. Anything else was generated in civil
      // time and is resolved here, so only generated values can raise the DST notices (§4.4).
      const fromOverride = span.fromOverride === true;
      const pins = fromOverride ? (p.patchPins.get(override) ?? {}) : {};
      const startKey = kind === 'task' ? 'dueDate' : 'start';
      const startFromPatch = fromOverride && has(override, startKey);
      const endFromPatch = fromOverride && kind === 'event' && has(override, 'end');
      const startPin = startFromPatch ? pins.start : p.basePins.start;
      const endPin = kind === 'task' ? undefined
        : endFromPatch ? pins.end
          : startFromPatch ? undefined : p.basePins.end;
      const startCivil = `${startDate}T${startTime}`;
      const endCivil = `${endDate}T${endTime}`;
      if (startPin !== undefined) {
        startMs = startPin;
        endMs = kind === 'task' ? startPin
          : endPin !== undefined ? endPin
            : civilToInstant(endDate, endTime, occZone).epochMs;
      } else {
        const conv = civilSpanToInstants(startCivil, kind === 'task' ? startCivil : endCivil, occZone);
        if (conv.disambiguation === 'gap' || conv.disambiguation === 'unreachable') occNotices.push('shifted_forward');
        else if (conv.disambiguation === 'fold') occNotices.push('ambiguous_fold');
        startMs = conv.startMs;
        endMs = endPin !== undefined ? endPin : conv.endMs;
      }
      if (endMs < startMs) endMs = startMs;
      if (p.zoneStatus === 'fixed' || p.zoneStatus === 'standin') occNotices.push('tz_unknown');
      // The record's civil values are the instants' wall clock in the item zone: a gap-shifted
      // start shows where it really begins, and a pinned 01:30 is whichever 01:30 it is.
      const s = instantToCivil(startMs, occZone);
      const e = instantToCivil(endMs, occZone);
      startDate = s.date;
      startTime = s.time;
      endDate = e.date;
      endTime = e.time;
      days = civilDaysCovered(startMs, endMs, occZone, dayStartFor(occZone));
    }

    // Inclusive first/last civil day this occurrence occupies (for overlap tests).
    const { firstDay, lastDay } = inclusiveDaySpan(startDate, startTime, endDate, endTime, allDay);

    const recurring = Boolean(item.recurrence || (Array.isArray(item.rdates) && item.rdates.length > 0));
    const doneForOccurrence = kind === 'task'
      ? (recurring ? Boolean(item.completions[civilStart]) : eff.done === true)
      : false;
    const doneAtForOccurrence = kind === 'task'
      ? (recurring ? (item.completions[civilStart] ?? null) : (item.doneAt ?? null))
      : null;

    return {
      key: `${item.id}@${civilStart}`,
      itemId: item.id,
      kind,
      title: eff.title,
      description: eff.description ?? '',
      categoryId: eff.categoryId ?? null,
      categoryName: cat.name,
      palette,
      color: eff.color ?? null,
      allDay,
      dateOnly: kind === 'task' ? allDay : false,
      start: { date: startDate, time: startTime },
      endExclusive: { date: endDate, time: endTime },
      startMs,
      endMs,
      days,
      firstDay,
      lastDay,
      // The item's own zone for a timed occurrence (its stored ID, verbatim); null when floating.
      zone: allDay ? null : (stored.zone ?? null),
      // Set by toDisplayView when the occurrence is shown on another zone's wall clock (T-13).
      itemTime: null,
      done: doneForOccurrence,
      doneAt: doneAtForOccurrence,
      // §10.5/A-12 (plan T-14): unfinished tasks only. A timed-due task is overdue once the
      // due instant itself has passed; a date-only task flips the day AFTER the due date,
      // judged against the DISPLAY zone's today (`todayDate`) — its due day is never overdue.
      // A completed task is never overdue; the strike-through is its state.
      overdue: kind === 'task' && !doneForOccurrence
        && (allDay ? todayDate > startDate : now > startMs),
      recurring: Boolean(item.recurrence || (Array.isArray(item.rdates) && item.rdates.length > 0)),
      overridden: Boolean(overridden),
      notices: occNotices,
      truncated: false,
    };
  }

  for (const [list, kind] of [[doc.events, 'event'], [doc.tasks, 'task']]) {
    for (const stored of list) {
      byId.set(stored.id, { kind, item: stored });
      const p = projectItem(stored, kind, displayZone);
      const converts = p.zone !== displayZone && needsZone(stored, kind);
      const scanRange = converts ? widened : range;
      const { occurrences, truncated: t } = expandSeries(p.item, kind, scanRange, { zone: p.zone });
      if (t) truncated = true;
      for (const o of occurrences) {
        let rec = makeOccurrence(p, stored, kind, o.civilStart, o.overridden);
        rec.truncated = t;
        // Hidden categories drop here — before the cap below — so they never spend a cap slot.
        // The id is resolved exactly as the record's category is (makeOccurrence's `cat`):
        // after this occurrence's own override, and an unknown/removed id falls back to the
        // built-in Uncategorized, so hiding Uncategorized hides those too. By ID, never by
        // palette: two categories sharing one color are distinct.
        if (hiddenCategoryIds
          && hiddenCategoryIds.has(categoryById.has(rec.categoryId) ? rec.categoryId : NEUTRAL_KEY)) continue;
        if (converts && !rec.allDay) rec = toDisplayView(rec, displayZone, displayDayStart);
        // Membership by the DISPLAYED days (M4): a converted occurrence that lands outside the
        // range is dropped even though its own dates met the widened scan.
        if (rec.firstDay < range.endExclusive && rec.lastDay >= range.start) collected.push(rec);
      }
    }
  }

  collected.sort((a, b) => a.startMs - b.startMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  let finalOccurrences = collected;
  if (finalOccurrences.length > LIMITS.maxOccurrencesInView) {
    finalOccurrences = finalOccurrences.slice(0, LIMITS.maxOccurrencesInView);
    notices.push({
      level: 'notice',
      code: 'limit_exceeded',
      message: `Showing the first ${LIMITS.maxOccurrencesInView} items — narrow the range or open Agenda.`,
    });
  }
  if (truncated) {
    notices.push({ level: 'notice', code: 'truncated', message: 'A repeating item was too large to expand fully and is marked truncated.' });
  }

  return Object.freeze({
    occurrences: Object.freeze(finalOccurrences),
    byId,
    categories,
    truncated,
    notices,
    todayDate,
  });
}

/**
 * Resolve the civil-day range a view shows, half-open (spec §5.1).
 * `opts.narrow` collapses Week to a single day column with day arrows (spec §5.6, scenario A-20).
 * @returns {{ start: string, endExclusive: string, view: string, anchor: string, dayCount: number }}
 */
export function viewRange(view, anchorDate, settings, opts = {}) {
  const f = settings.firstDayOfWeek ?? 0;
  if (view === 'month') {
    const y = +anchorDate.slice(0, 4);
    const mo = +anchorDate.slice(5, 7);
    const first = `${anchorDate.slice(0, 4)}-${String(mo).padStart(2, '0')}-01`;
    const lastOrd = dayOrdinal(first) + new Date(Date.UTC(y, mo, 0)).getUTCDate() - 1;
    const last = civilDateFromOrdinal(lastOrd);
    const gridStart = startOfWeek(first, f);
    const gridEndExclusive = addDays(startOfWeek(last, f), 7);
    return { view, anchor: anchorDate, start: gridStart, endExclusive: gridEndExclusive, dayCount: dayOrdinal(gridEndExclusive) - dayOrdinal(gridStart) };
  }
  if (view === 'week' || view === 'day') {
    const collapsed = opts.narrow === true && view === 'week';
    const dayCount = view === 'day' || collapsed ? 1 : 7;
    const start = collapsed || view === 'day' ? anchorDate : startOfWeek(anchorDate, f);
    return { view, anchor: anchorDate, start, endExclusive: addDays(start, dayCount), dayCount, collapsed };
  }
  // agenda
  const start = anchorDate;
  return { view, anchor: anchorDate, start, endExclusive: addDays(start, LIMITS.agendaHorizonDays), dayCount: LIMITS.agendaHorizonDays };
}

/** The view's range widened by the expansion lookahead (spec §1.4). */
export function expandedRange(range, lookaheadDays = LIMITS.expansionLookaheadDays) {
  return { start: addDays(range.start, -lookaheadDays), endExclusive: addDays(range.endExclusive, lookaheadDays) };
}
