/**
 * plan.js — occurrence list -> placement per view (spec §5.3). Pure geometry, no DOM.
 *
 * Measured inputs (cell height, host width) are passed in; nothing here measures or mutates.
 */
import { civilDateFromOrdinal, dayOrdinal, isInTerm, timeToMinutes } from './dates.js';
import { projectItem } from './project.js';
import { compileSeries } from './recurrence.js';

const DEFAULT_MONTH_GEOMETRY = Object.freeze({
  dayNumberHeight: 24,
  chipHeight: 20,
  chipsPerDay: 4,
  ribbonHeight: 16,
  ribbonGap: 2,
});

/**
 * Month cell metrics from measured inputs (spec §5.3). Multi-day events are continuous ribbons —
 * one segment per week row — that occupy a top band ONLY on weeks that have them; every other
 * week stays compact with no reserved gap, and its whole cell body below the day number is chip
 * space. Single-day items share that per-day chip list.
 */
export function monthGeometry(input = {}) {
  const dayNumberHeight = input.dayNumberHeight ?? DEFAULT_MONTH_GEOMETRY.dayNumberHeight;
  const chipHeight = input.chipHeight ?? DEFAULT_MONTH_GEOMETRY.chipHeight;
  const ribbonHeight = input.ribbonHeight ?? DEFAULT_MONTH_GEOMETRY.ribbonHeight;
  const ribbonGap = input.ribbonGap ?? DEFAULT_MONTH_GEOMETRY.ribbonGap;
  const rows = Math.max(1, input.rows ?? 5);
  const cellHeight = input.cellHeight ?? 120;
  const chipsSpace = cellHeight - dayNumberHeight - 6;
  const chipsPerDay = input.chipsPerDay ?? Math.min(6, Math.max(2, Math.floor(chipsSpace / chipHeight)));
  return { rows, cellHeight, dayNumberHeight, chipHeight, chipsPerDay, ribbonHeight, ribbonGap };
}

/**
 * Item ids whose recurring series repeats past the document's term end (spec §7.7). The term end
 * is a hint, never a limit: a rule with no end, a count or a far end is kept as written, and every
 * occurrence of such a series carries the `⚠ past term end` mark instead of being hidden.
 *
 * The check reads the compiled end (rule.js `lastOrd`), the day of the series' last occurrence. So
 * an end written as a count, a date or an exact UTC time is judged by where the series really
 * stops, not by how the end is spelled. A UTC cutoff early on the day after the term ends can
 * still stop the series inside the term. A series with no end always runs past it. Nothing here
 * walks the occurrences or touches the stored item.
 *
 * planMonth has `termEnd` in its measured input (§5.3 term bounds). The Week/Day view computes the
 * same set from its settings, because planTimeGrid's input never receives the term.
 */
export function pastTermItemIds(model, termEnd) {
  const ids = new Set();
  if (!termEnd || !model?.byId) return ids;
  const termOrd = dayOrdinal(termEnd);
  for (const [id, entry] of model.byId) {
    if (!entry?.item?.recurrence) continue;
    // A stored timed series always has a zone, and placement never falls back for one, so the
    // stand-in zone only reaches date series, whose ends don't read a zone.
    const p = projectItem(entry.item, entry.kind, 'UTC');
    const { lastOrd } = compileSeries(p.item, entry.kind, { zone: p.zone });
    if (lastOrd === null || lastOrd > termOrd) ids.add(id);
  }
  return ids;
}

/**
 * A chip covers `date` when the occurrence occupies that civil day (spec §5.3). Coverage is decided
 * by the inclusive `firstDay`/`lastDay` span, never `occ.days`: the model caps `days` at 400
 * entries (a performance guard), so a very long timed event would silently lose its far days.
 */
function coversDay(occ, date) {
  return occ.firstDay <= date && occ.lastDay >= date;
}

/**
 * Place occurrences into a month grid.
 * @param {object} model buildModel() result
 * @param {{ start: string, endExclusive: string, anchor: string }} range
 * @param {object} [geometryInput] measured overrides
 */
export function planMonth(model, range, geometryInput = {}) {
  const weeks = [];
  for (let s = dayOrdinal(range.start); s < dayOrdinal(range.endExclusive); s += 7) {
    const dates = [];
    for (let i = 0; i < 7; i++) dates.push(civilDateFromOrdinal(s + i));
    weeks.push({ start: dates[0], end: dates[6], dates });
  }

  const geometry = monthGeometry({ rows: weeks.length, ...geometryInput });

  const anchorMonth = range.anchor.slice(0, 7);
  // §7.7: series that run past the term end are flagged, never dropped.
  const pastTermIds = pastTermItemIds(model, geometryInput.termEnd);

  const planWeeks = weeks.map((week) => {
    // Multi-day occurrences are continuous ribbons: ONE segment per week row per occurrence, each
    // segment carrying the title once (the user decision: a ribbon spans adjacent days, one title
    // per weekly segment). `continuesPrev/Next` mark a span that runs off the row's edge; the
    // segment is painted inside the FIRST covered day's cell so the date-specific focus identity
    // (§6.4) still resolves through the cell's data-ntcal-date.
    const ribbons = [];
    for (const o of model.occurrences) {
      if (o.lastDay === o.firstDay) continue; // single-day items live in the chip lists
      if (o.firstDay > week.end || o.lastDay < week.start) continue;
      const segFirst = o.firstDay < week.start ? week.start : o.firstDay;
      const segLast = o.lastDay > week.end ? week.end : o.lastDay;
      ribbons.push({
        key: o.key,
        itemId: o.itemId,
        title: o.title,
        palette: o.palette,
        kind: o.kind,
        allDay: o.allDay,
        dateOnly: o.dateOnly,
        done: o.done,
        start: o.start,
        endExclusive: o.endExclusive,
        itemTime: o.itemTime ?? null,
        categoryName: o.categoryName,
        truncated: o.truncated,
        firstDay: o.firstDay,
        lastDay: o.lastDay,
        startCol: dayOrdinal(segFirst) - dayOrdinal(week.start),
        colSpan: dayOrdinal(segLast) - dayOrdinal(segFirst) + 1,
        continuesPrev: week.start > o.firstDay,
        continuesNext: week.end < o.lastDay,
        pastTerm: pastTermIds.has(o.itemId),
        lane: 0,
      });
    }
    // Lane assignment: longer spans take the top lane first (a 10-day exam period is never split
    // by a shorter one squeezing above it), then earlier start, then key for stability.
    ribbons.sort((a, b) => (b.colSpan - a.colSpan)
      || (a.firstDay < b.firstDay ? -1 : a.firstDay > b.firstDay ? 1 : 0)
      || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const lanes = []; // per lane: which columns of this row are occupied
    for (const seg of ribbons) {
      let lane = lanes.findIndex((occupied) => {
        for (let c = seg.startCol; c < seg.startCol + seg.colSpan; c++) if (occupied[c]) return false;
        return true;
      });
      if (lane === -1) { lane = lanes.length; lanes.push([]); }
      for (let c = seg.startCol; c < seg.startCol + seg.colSpan; c++) lanes[lane][c] = true;
      seg.lane = lane;
    }
    // The ribbon band exists ONLY on weeks that have ribbons — a ribbon-free week reserves nothing
    // (no empty band gaps, spec §5.3). Its height comes out of that week's chip space.
    const ribbonPad = lanes.length ? lanes.length * (geometry.ribbonHeight + geometry.ribbonGap) : 0;
    const chipLimit = Math.max(1, Math.min(geometry.chipsPerDay,
      Math.floor((geometry.cellHeight - ribbonPad - geometry.dayNumberHeight - 6) / geometry.chipHeight)));

    // One chip list per day: the SINGLE-day occurrences covering the day. Multi-day events are
    // ribbons above the cells, never chips — so the chip list never double-paints a span.
    const days = week.dates.map((date, col) => {
      const todays = model.occurrences.filter((o) => o.lastDay === o.firstDay && coversDay(o, date));
      todays.sort(chipComparator);
      const isExpanded = Boolean(geometryInput.expandedDays?.has(date));
      // Overflow (spec §5.3): `+n more` where n = items in that day not painted; expanding shows all.
      const limit = isExpanded ? todays.length : chipLimit;
      const shown = todays.slice(0, limit);
      const hidden = todays.slice(limit);
      const toChip = (o) => ({
        key: o.key,
        itemId: o.itemId,
        title: o.title,
        palette: o.palette,
        kind: o.kind,
        allDay: o.allDay,
        dateOnly: o.dateOnly,
        done: o.done,
        start: o.start,
        endExclusive: o.endExclusive,
        itemTime: o.itemTime ?? null,
        categoryName: o.categoryName,
        truncated: o.truncated,
        firstDay: o.firstDay,
        lastDay: o.lastDay,
        pastTerm: pastTermIds.has(o.itemId),
      });
      // The day's item count includes the ribbons covering it: the cell label and "n items" name
      // every occurrence on the day, painted or not.
      const ribbonCount = ribbons.reduce((n, s) => n + (col >= s.startCol && col < s.startCol + s.colSpan ? 1 : 0), 0);
      return {
        date,
        inMonth: date.slice(0, 7) === anchorMonth,
        inTerm: isInTerm(date, geometryInput),
        isToday: date === model.todayDate,
        chips: shown.map(toChip),
        // The unpainted remainder, as full chip objects: an expanded day paints them, and the
        // collapsed cell label names them so a screen reader hears what "+n more" is hiding.
        hiddenChips: hidden.map(toChip),
        hiddenCount: hidden.length,
        collapsedCount: isExpanded ? Math.max(0, todays.length - chipLimit) : 0,
        expanded: isExpanded,
        totalCount: todays.length + ribbonCount,
      };
    });

    return { dates: week.dates, ribbons, ribbonLanes: lanes.length, ribbonPad, chipLimit, days };
  });

  return { geometry, weeks: planWeeks };
}

/**
 * Placement order inside a day cell (spec §5.3): one-day all-day events first (the multi-day
 * ribbons sit above the cells, outside this list), then timed events, timed tasks, date-only
 * tasks. Ties: start time, then occurrence key.
 */
function chipComparator(a, b) {
  // A date-only task is allDay in the model too, so the all-day-event rank excludes it —
  // date-only tasks keep their place at the bottom of the list.
  const rank = (o) => (o.allDay && !o.dateOnly ? 0
    : o.kind === 'event' ? 1
      : o.kind === 'task' && !o.dateOnly ? 2 : 3);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  const ta = a.allDay || a.dateOnly ? '' : a.start.time;
  const tb = b.allDay || b.dateOnly ? '' : b.start.time;
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Time grid — Week and Day. One implementation; Day is dayCount = 1 (spec §5.4).
// ---------------------------------------------------------------------------

const DEFAULT_TIME_GRID_GEOMETRY = Object.freeze({
  hourHeight: 48,
  // Full day by default (spec §3.2): the whole day scrolls, so nothing outside 07:00–22:00 is
  // hidden or pinned unless the user narrows the window themselves. The open-time anchor for this
  // full-day window is 08:00 (view-timegrid.js), not dayStartHour + 1.
  dayStartHour: 0,
  dayEndHour: 24,
  slotMinutes: 15,
  maxStack: 4,
  alldayRows: 3,
  eventMinHeight: 20,
  eventInlineHeight: 34,
  // PACKING INPUT clips boxes to [max(0, dayStartHour*60 - margin), min(1440, dayEndHour*60 + margin)].
  // The margin must be >= the window offset or the clip silently eats a legitimate continuation box:
  // with a 60-minute margin, A-19's 22:00-01:30 event loses its 00:00-01:30 half on the second day
  // (clip lower bound 06:00 > interval end 01:30). A full-day margin makes the clamp in-day no-op,
  // which is what A-19 requires.
  clipMarginMinutes: 1440,
  defaultDurationMinutes: 60,
});

/** Time-grid metrics (spec §5.4). Measured and configured inputs are passed in; nothing here measures. */
export function timeGridGeometry(input = {}) {
  const d = DEFAULT_TIME_GRID_GEOMETRY;
  const dayStartHour = Math.min(23, Math.max(0, input.dayStartHour ?? d.dayStartHour));
  const dayEndHour = Math.min(24, Math.max(dayStartHour + 1, input.dayEndHour ?? d.dayEndHour));
  const hourHeight = input.hourHeight ?? d.hourHeight;
  const hourRows = dayEndHour - dayStartHour;
  return Object.freeze({
    dayStartHour,
    dayEndHour,
    hourRows,
    hourHeight,
    gridHeight: hourRows * hourHeight,
    slotMinutes: Math.max(1, input.slotMinutes ?? d.slotMinutes),
    maxStack: Math.max(1, input.maxStack ?? d.maxStack),
    alldayRows: Math.max(1, input.alldayRows ?? d.alldayRows),
    eventMinHeight: input.eventMinHeight ?? d.eventMinHeight,
    eventInlineHeight: input.eventInlineHeight ?? d.eventInlineHeight,
    clipMarginMinutes: input.clipMarginMinutes ?? d.clipMarginMinutes,
    defaultDurationMinutes: input.defaultDurationMinutes ?? d.defaultDurationMinutes,
  });
}

/** y(minutes) = (minutes - dayStartHour*60) / 60 * hourHeight (spec §5.4). */
export function minuteToY(minutes, geometry) {
  return ((minutes - geometry.dayStartHour * 60) / 60) * geometry.hourHeight;
}

/** Inverse of minuteToY — the y offset a click landed at, in window-local pixels. */
export function yToMinute(y, geometry) {
  return (y / geometry.hourHeight) * 60 + geometry.dayStartHour * 60;
}

/** Snap a minute offset down to the slot grid (spec §5.4 `snap`). */
export function snapMinutes(minutes, slotMinutes) {
  return Math.floor(minutes / slotMinutes) * slotMinutes;
}

/**
 * The range a click at `y` creates (scenario A-16): snap down, then a default-length slot.
 * Coordinates are relative to the event layer's own box, never the page.
 */
export function createRangeFromY(y, geometry) {
  const raw = snapMinutes(yToMinute(y, geometry), geometry.slotMinutes);
  // A stray coordinate must not produce a time outside the civil day.
  const startMin = Math.min(Math.max(raw, 0), 1440 - geometry.defaultDurationMinutes);
  return { startMin, endMin: startMin + geometry.defaultDurationMinutes };
}

/**
 * Pack one day column (spec §5.4, normative): cluster → first-fit column → cap → span widening.
 * Touching intervals (10:00 end vs 10:00 start) never collide, which is the bug the rule prevents.
 */
function packColumn(date, boxes, geometry, expandedClusters) {
  const sorted = [...boxes].sort(
    (a, b) =>
      a.startMin - b.startMin ||
      (b.endMin - b.startMin) - (a.endMin - a.startMin) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );

  // CLUSTER: a box opens a new cluster iff it starts at or after every box so far has ended.
  const clusters = [];
  let cluster = null;
  for (const box of sorted) {
    if (!cluster || box.startMin >= cluster.endMin) {
      cluster = { date, startMin: box.startMin, endMin: box.endMin, boxes: [] };
      clusters.push(cluster);
    }
    cluster.boxes.push(box);
    if (box.endMin > cluster.endMin) cluster.endMin = box.endMin;
  }

  const out = [];
  for (const c of clusters) {
    const columnEnds = [];
    for (const box of c.boxes) {
      let col = columnEnds.findIndex((end) => end <= box.startMin);
      if (col === -1) {
        col = columnEnds.length;
        columnEnds.push(box.endMin);
      } else {
        columnEnds[col] = box.endMin;
      }
      box.col = col;
    }

    const columnCount = columnEnds.length;
    const clusterKey = `${c.date}:${c.startMin}`;
    const expanded = Boolean(expandedClusters && expandedClusters.has(clusterKey));
    const capped = !expanded && columnCount > geometry.maxStack;
    // Capped: maxStack columns are painted — the last one is the '+n more' marker, so only
    // maxStack - 1 hold boxes. Hidden boxes are the ones whose column the cap removed.
    const totalColumns = capped ? geometry.maxStack : columnCount;
    const shownLimit = capped ? geometry.maxStack - 1 : columnCount;

    let hidden = 0;
    for (const box of c.boxes) {
      if (box.col >= shownLimit) {
        hidden += 1;
        continue;
      }
      // WIDEN into consecutive empty columns to the right of this box's own column.
      let span = 1;
      for (let col = box.col + 1; col < shownLimit; col++) {
        const blocked = c.boxes.some(
          (o) => o !== box && o.col === col && o.startMin < box.endMin && o.endMin > box.startMin,
        );
        if (blocked) break;
        span += 1;
      }
      const top = minuteToY(box.startMin, geometry);
      const height = Math.max(geometry.eventMinHeight, minuteToY(box.endMin, geometry) - top);
      out.push({
        ...box,
        span,
        clusterKey,
        leftPercent: (box.col / totalColumns) * 100,
        widthPercent: (span / totalColumns) * 100,
        top,
        height,
        compact: height < geometry.eventInlineHeight,
      });
    }

    if (capped) {
      const top = minuteToY(c.startMin, geometry);
      out.push({
        marker: true,
        key: `${clusterKey}#more`,
        clusterKey,
        itemId: null,
        startMin: c.startMin,
        endMin: c.endMin,
        col: geometry.maxStack - 1,
        hiddenCount: hidden,
        leftPercent: ((geometry.maxStack - 1) / totalColumns) * 100,
        widthPercent: (1 / totalColumns) * 100,
        top,
        height: Math.max(geometry.eventMinHeight, minuteToY(c.endMin, geometry) - top),
        compact: false,
      });
    }
  }
  return out;
}

/**
 * Which edge of the visible window a timed box is pinned to (spec §5.2 "Visible hours never hide
 * data either"): 'top' when it ends at or before dayStartHour, 'bottom' when it starts at or after
 * dayEndHour, otherwise null — a box that overlaps the window even partly keeps its real position.
 */
function pinEdge(rawStart, rawEnd, geometry) {
  if (rawEnd <= geometry.dayStartHour * 60) return 'top';
  if (rawStart >= geometry.dayEndHour * 60) return 'bottom';
  return null;
}

/**
 * The layout interval a pinned box occupies: the first (or last) minutes of the window, tall
 * enough for the title-plus-time block (eventInlineHeight) — its position no longer says when it
 * happens, so the visible time (and an A-5 elapsed note, since fall-back folds fall in the small
 * hours) must stay on screen — rounded up to the slot grid so the cluster key stays a whole
 * minute, and never taller than the window. Packing then treats it like any other box, so a pinned
 * box shares columns with whatever sits at that edge instead of being painted over it.
 * Defaults (48 px/h, 15-min slots, 34 px inline height): 42.5 min -> 45 min -> 36 px.
 */
function pinnedInterval(edge, geometry) {
  const lo = geometry.dayStartHour * 60;
  const hi = geometry.dayEndHour * 60;
  const minHeight = Math.max(geometry.eventMinHeight, geometry.eventInlineHeight);
  const wanted = Math.ceil(((minHeight / geometry.hourHeight) * 60) / geometry.slotMinutes) * geometry.slotMinutes;
  const minutes = Math.min(hi - lo, Math.max(geometry.slotMinutes, wanted));
  return edge === 'top' ? { startMin: lo, endMin: lo + minutes } : { startMin: hi - minutes, endMin: hi };
}

/**
 * All-day strip packing for one day column: longest first, `alldayRows` lanes, overflow as '+n'
 * in the last lane (spec §5.4). Expanding the strip is per interaction state, like month chips.
 */
function packAllDayColumn(date, entries, geometry, expandedDays) {
  const sorted = [...entries].sort(
    (a, b) => b.spanDays - a.spanDays || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  const expanded = Boolean(expandedDays && expandedDays.has(date));
  if (!expanded && sorted.length > geometry.alldayRows) {
    const shown = sorted.slice(0, geometry.alldayRows - 1);
    const hiddenCount = sorted.length - shown.length;
    return {
      expanded: false,
      hiddenCount,
      lanes: [...shown, { marker: true, key: `${date}#allday-more`, hiddenCount }],
    };
  }
  return { expanded, hiddenCount: 0, lanes: sorted };
}

/**
 * Place occurrences into a Week/Day time grid.
 * @param {object} model buildModel() result
 * @param {{ start: string, endExclusive: string }} range
 * @param {object} [geometryInput] measured/configured overrides, plus expandedClusters/expandedDays
 */
export function planTimeGrid(model, range, geometryInput = {}) {
  const geometry = timeGridGeometry(geometryInput);
  const dates = [];
  for (let o = dayOrdinal(range.start); o < dayOrdinal(range.endExclusive); o++) dates.push(civilDateFromOrdinal(o));

  const lo = Math.max(0, geometry.dayStartHour * 60 - geometry.clipMarginMinutes);
  const hi = Math.min(1440, geometry.dayEndHour * 60 + geometry.clipMarginMinutes);

  const timedByDate = new Map(dates.map((d) => [d, []]));
  const stripByDate = new Map(dates.map((d) => [d, []]));
  let outsideWindowCount = 0;

  function stripEntry(occ, date, caps, spanDays, outsideWindow, timed) {
    if (!stripByDate.has(date)) return;
    stripByDate.get(date).push({
      key: occ.key,
      itemId: occ.itemId,
      kind: occ.kind,
      title: occ.title,
      palette: occ.palette,
      done: occ.done,
      recurring: occ.recurring,
      allDay: !timed,
      dateOnly: occ.dateOnly,
      start: occ.start,
      endExclusive: occ.endExclusive,
      itemTime: occ.itemTime ?? null,
      caps,
      spanDays,
      outsideWindow,
      truncated: occ.truncated,
    });
  }

  for (const occ of model.occurrences) {
    const startOrd = dayOrdinal(occ.start.date);
    // The last civil day this occurrence actually occupies. NOT endExclusive.date: an event ending
    // exactly at 00:00 has endExclusive on the NEXT day, but paints no box there — spec §5.2:
    // "An event ending exactly at 00:00 does not paint the next column (and its caps.endsHere on
    // the ending day is true)". Same source the all-day branch below uses (firstDay/lastDay).
    const endOrd = dayOrdinal(occ.lastDay);
    const totalSpan = Math.max(1, dayOrdinal(occ.lastDay) - dayOrdinal(occ.firstDay) + 1);

    // All-day events and date-only tasks: strip entries across their inclusive span.
    // outsideWindow is false for every strip entry by construction: these have no time (a task
    // with a dueTime is never date-only — it is a timed box, pinned like any other), and a
    // multi-day item's intermediate day covers 00:00–24:00, which always overlaps the window.
    if (occ.allDay || occ.dateOnly) {
      for (let o = dayOrdinal(occ.firstDay); o <= dayOrdinal(occ.lastDay); o++) {
        const d = civilDateFromOrdinal(o);
        stripEntry(occ, d, { startsHere: o === dayOrdinal(occ.firstDay), endsHere: o === dayOrdinal(occ.lastDay) }, totalSpan, false, false);
      }
      continue;
    }

    // A timed multi-day event paints one box per covered day, on that day's own column. Iterate
    // the civil-day SPAN, not `occ.days`: the model caps `days` at 400 entries (a performance
    // guard, not a completeness promise), so a >400-day item's list stops well before its span
    // does — an event that began a year ago must not vanish from the week being viewed.
    const multiDay = endOrd > startOrd;
    for (let o = startOrd; o <= endOrd; o++) {
      const d = civilDateFromOrdinal(o);
      if (!timedByDate.has(d)) continue;
      const dOrd = o;

      // A multi-day timed item shows in the strip on its intermediate days (spec §5.4).
      if (multiDay && dOrd !== startOrd && dOrd !== endOrd) {
        stripEntry(occ, d, { startsHere: false, endsHere: false }, totalSpan, false, true);
        continue;
      }

      const startsHere = dOrd === startOrd;
      const endsHere = dOrd === endOrd;
      const rawStart = startsHere ? timeToMinutes(occ.start.time) : 0;
      let rawEnd = endsHere ? timeToMinutes(occ.endExclusive.time) : 1440;
      if (endsHere && rawEnd === 0) rawEnd = 1440; // ends exactly at 00:00: the day runs to its end
      // A task is a marker: one slot tall (spec §5.4 INPUT).
      if (occ.kind === 'task') rawEnd = rawStart + geometry.slotMinutes;

      // rawStart/rawEnd stay the true minutes of this day; startMin/endMin are the layout interval
      // that packing and painting use. Presentation only: the occurrence itself is untouched.
      const pinned = pinEdge(rawStart, rawEnd, geometry);
      const layout = pinned
        ? pinnedInterval(pinned, geometry)
        : { startMin: Math.max(rawStart, lo), endMin: Math.min(rawEnd, hi) };

      const box = {
        key: occ.key,
        itemId: occ.itemId,
        kind: occ.kind,
        title: occ.title,
        palette: occ.palette,
        done: occ.done,
        recurring: occ.recurring,
        description: occ.description,
        dateOnly: false,
        start: occ.start,
        endExclusive: occ.endExclusive,
        itemTime: occ.itemTime ?? null,
        // Instants travel with the box so the header can state the *elapsed* duration (A-5).
        // Civil minutes drive the geometry; the elapsed span only appears in the label.
        startMs: occ.startMs,
        endMs: occ.endMs,
        caps: { startsHere, endsHere },
        rawStart,
        rawEnd,
        startMin: layout.startMin,
        endMin: layout.endMin,
        // Flagged and pinned, never dropped (spec §5.2). Painted at its real minutes, a box wholly
        // outside the window would land at a negative top (above the scroll origin, where no
        // scrolling reaches it) or below the drawn grid, so it is pinned to the nearest edge
        // instead; its true time travels in rawStart/rawEnd, start/endExclusive and the label.
        outsideVisibleHours: pinned !== null,
        pinned,
        truncated: occ.truncated,
      };
      if (box.outsideVisibleHours) outsideWindowCount += 1;
      timedByDate.get(d).push(box);
    }
  }

  const columns = dates.map((date) => ({
    date,
    isToday: date === model.todayDate,
    boxes: packColumn(date, timedByDate.get(date), geometry, geometryInput.expandedClusters),
    allDay: packAllDayColumn(date, stripByDate.get(date), geometry, geometryInput.expandedDays),
  }));

  const hourLines = [];
  for (let h = geometry.dayStartHour; h < geometry.dayEndHour; h++) {
    hourLines.push({ hour: h, y: minuteToY(h * 60, geometry), label: h });
  }

  return {
    geometry,
    dates,
    columns,
    hourLines,
    gridHeight: geometry.gridHeight,
    outsideWindowCount,
  };
}

// ---------------------------------------------------------------------------
// Agenda — spec §5.5
// ---------------------------------------------------------------------------

/**
 * Same-day row order (spec §5.5): completed last; then timed events AND timed-due tasks together by
 * start time, then all-day events, then tasks with no time; ties by key.
 */
function agendaComparator(a, b) {
  if (a.done !== b.done) return a.done ? 1 : -1;
  // A task with no due time is all-day in the model, but it sorts after all-day events.
  const rank = (r) => (!r.allDay ? 0 : r.kind === 'event' ? 1 : 2);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  const ta = a.allDay ? '' : a.start.time;
  const tb = b.allDay ? '' : b.start.time;
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * Build the agenda list: one row per occurrence, grouped by civil day, empty days kept visible.
 * @param {object} model buildModel() result
 * @param {{ start: string, endExclusive: string }} range the horizon
 */
export function planAgenda(model, range, opts = {}) {
  const hideCompleted = opts.hideCompleted === true;
  const tasksOnly = opts.tasksOnly === true;
  const extraOverdue = Array.isArray(opts.extraOverdue) ? opts.extraOverdue : [];
  const byDate = new Map();
  for (let o = dayOrdinal(range.start); o < dayOrdinal(range.endExclusive); o++) {
    byDate.set(civilDateFromOrdinal(o), []);
  }

  const toRow = (occ) => ({
    key: occ.key,
    itemId: occ.itemId,
    kind: occ.kind,
    title: occ.title,
    description: occ.description,
    hasDescription: Boolean(occ.description),
    palette: occ.palette,
    categoryName: occ.categoryName,
    allDay: occ.allDay,
    dateOnly: occ.dateOnly,
    done: occ.done,
    overdue: occ.overdue,
    recurring: occ.recurring,
    start: occ.start,
    endExclusive: occ.endExclusive,
    itemTime: occ.itemTime ?? null,
    notices: occ.notices,
    truncated: occ.truncated,
  });

  const overdue = [];
  const seenOverdue = new Set();
  if (tasksOnly) {
    for (const occ of extraOverdue) {
      if (occ.kind !== 'task' || occ.done || occ.overdue !== true) continue;
      if (seenOverdue.has(occ.key)) continue;
      seenOverdue.add(occ.key);
      overdue.push(toRow(occ));
    }
  }

  for (const occ of model.occurrences) {
    if (hideCompleted && occ.done) continue;
    if (tasksOnly && occ.kind !== 'task') continue;
    // An occurrence wholly outside the horizon is skipped, not clamped: the model and the agenda
    // range need not be the same range, and clamping a start that ended before the horizon (or a
    // first day at or after it) would invent a row on a day where nothing happens.
    if (occ.lastDay < range.start || occ.firstDay >= range.endExclusive) continue;
    if (tasksOnly && occ.overdue === true && !occ.done) {
      if (!seenOverdue.has(occ.key)) {
        seenOverdue.add(occ.key);
        overdue.push(toRow(occ));
      }
      continue;
    }
    // One row per occurrence, on its first civil day in range — derived from the SPAN
    // (firstDay/lastDay), not from `occ.days`: the model caps `days` at 400 entries (a performance
    // guard, not a completeness promise), and a multi-day all-day occurrence carries no list at
    // all. If the item began before the range, the row lands on range.start (A-76c).
    const firstDayInRange = occ.firstDay < range.start ? range.start : occ.firstDay;
    if (byDate.has(firstDayInRange)) {
      byDate.get(firstDayInRange).push(toRow(occ));
    }
  }

  overdue.sort((a, b) => {
    const ad = a.start?.date ?? '';
    const bd = b.start?.date ?? '';
    if (ad !== bd) return ad < bd ? -1 : 1;
    return agendaComparator(a, b);
  });

  const days = [];
  let itemCount = overdue.length;
  for (const [date, rows] of byDate) {
    rows.sort(agendaComparator);
    if (tasksOnly && rows.length === 0) continue;
    itemCount += rows.length;
    days.push({ date, rows, total: rows.length });
  }

  return {
    days,
    overdue,
    tasksOnly,
    horizon: { start: range.start, endExclusive: range.endExclusive, days: byDate.size },
    itemCount,
    todayDate: model.todayDate,
  };
}
