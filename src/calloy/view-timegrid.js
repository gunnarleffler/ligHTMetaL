/**
 * view-timegrid.js — Week and Day (spec §5.4). DOM only; all geometry comes from plan.js.
 *
 * Layers bottom to top: hour/half-hour lines (CSS gradients) → columns → event boxes → now-line.
 * The day header and the all-day strip are sticky; only the timed area scrolls.
 */
import { el, clear } from './dom.js';
import { dateLong, dayNameShort, hourLabel, itemZoneNote, time, compactTime, duration, minutesBetween } from './format.js';
import { minuteToY, createRangeFromY, pastTermItemIds } from './plan.js';
import { dow, isInTerm, isValidTime, minutesToClock, timeToMinutes } from './dates.js';

/**
 * Scenario A-5. The painted height is the *civil* span (§5.4's normative geometry), but the elapsed
 * duration across a DST transition differs from it: 00:30–02:30 on the fall-back day is 2 civil
 * hours and 3 elapsed hours. When the two disagree the header states the elapsed time, so the
 * height is explained rather than silently wrong. Equal spans add nothing — no noise on normal days.
 */
function elapsedNote(box) {
  if (typeof box.startMs !== 'number' || typeof box.endMs !== 'number') return '';
  const elapsed = Math.round((box.endMs - box.startMs) / 60000);
  const wall = minutesBetween(
    `${box.start.date}T${box.start.time}`,
    `${box.endExclusive.date}T${box.endExclusive.time}`,
  );
  if (elapsed === wall) return '';
  return ` (${duration(elapsed)})`;
}

/** One range formatter per locale; civil times are formatted as UTC so no device zone shifts them. */
const rangeFormatters = new Map();

/**
 * Last time-grid render per container, so a re-render can put the reader back where they were.
 * Keyed by container (WeakMap: no leak when a host drops a calendar) because render() rebuilds
 * the whole subtree on every commit, task toggle and undo-expiry timer — losing the scroll
 * position on each of those was the defect. The nav key makes the restore conditional: only a
 * render of the SAME view/range/hour-window reuses it, so a first paint, a navigation or a
 * lock/unlock toggle still lands on the anchor computed at the end of this module. The window
 * is in the key because the pixel offset means nothing across windows: an offset scrolled into
 * a 00:00–24:00 grid would land at the wrong hour (possibly midnight) in a 07:00–22:00 one.
 */
const scrollMemory = new WeakMap();

/**
 * '09:00','10:15' -> '9:00 to 10:15 AM': the spoken range §6.5 puts in a timed item's label —
 * "to" for the visible en dash, and a day period both ends share said once (the visible block
 * keeps format.js `timeRange`). An end at or before the start (a box that ends at midnight) is
 * not a same-day range — Intl would add both dates — so it is spoken as '11:00 PM to 12:00 AM'.
 */
function spokenRange(startTime, endTime, locale) {
  const fallback = `${time(startTime, locale)} to ${time(endTime, locale)}`;
  if (!isValidTime(startTime) || !isValidTime(endTime) || endTime <= startTime) return fallback;
  let fmt = rangeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
    rangeFormatters.set(locale, fmt);
  }
  if (typeof fmt.formatRangeToParts !== 'function') return fallback;
  const at = (t) => new Date(Date.UTC(1970, 0, 1, +t.slice(0, 2), +t.slice(3, 5)));
  const parts = fmt.formatRangeToParts(at(startTime), at(endTime));
  // The parts between the last start part and the first end part are the separator; everything
  // else, including a shared day period before or after, is kept in place.
  let lastStart = -1;
  let firstEnd = -1;
  parts.forEach((p, i) => {
    if (p.source === 'startRange') lastStart = i;
    if (p.source === 'endRange' && firstEnd < 0) firstEnd = i;
  });
  if (lastStart < 0 || firstEnd <= lastStart) return fallback;
  const text = (list) => list.map((p) => p.value).join('');
  return `${text(parts.slice(0, lastStart + 1))} to ${text(parts.slice(firstEnd))}`;
}

/**
 * Accessible label for a timed box, stating the true span across a day boundary (scenario A-19).
 * A box pinned to the window edge (spec §5.2) says so: its position no longer carries its time.
 * `pastTerm` is the §7.7 flag: the series' hand-written `until` runs past the term end, and the
 * box renders up to `until` with the `⚠ past term end` mark — the label says so too.
 */
function boxLabel(box, locale, pastTerm) {
  const outside = box.outsideVisibleHours ? ', outside the hours shown' : '';
  const term = pastTerm ? ', past term end' : '';
  const zoneNote = itemZoneNote(box.itemTime, box.start.date, locale);
  if (box.kind === 'task') return `${box.title}${box.done ? ', done' : ''}, due ${time(box.start.time, locale)}${zoneNote}${outside}${term}`;
  const head = `${box.title}, ${spokenRange(box.start.time, box.endExclusive.time, locale)}${elapsedNote(box)}${zoneNote}`;
  const notes = [];
  if (!box.caps.startsHere) notes.push(`continues from ${dateLong(box.start.date, locale)}`);
  if (!box.caps.endsHere) notes.push(`continues to ${dateLong(box.endExclusive.date, locale)}`);
  return `${notes.length ? `${head} (${notes.join(', ')})` : head}${outside}${term}`;
}

/**
 * Accessible label for an all-day strip chip. It names its own day: the strip column is a plain
 * container with no label (§6.5 — no grid, so no column header is announced for it), unlike the
 * timed column, whose labelled <article> supplies the date to the events inside it.
 */
function stripLabel(entry, date, locale, pastTerm) {
  const day = dateLong(date, locale);
  const term = pastTerm ? ', past term end' : '';
  if (entry.outsideWindow) {
    return `${entry.title}, ${time(entry.start.time, locale)} on ${day}${itemZoneNote(entry.itemTime, date, locale)}, outside the hours shown${term}`;
  }
  if (entry.dateOnly) return `${entry.title}${entry.done ? ', done' : ''}, due ${day}, no time${term}`;
  const notes = [];
  if (!entry.caps.startsHere) notes.push('continued from an earlier day');
  if (!entry.caps.endsHere) notes.push('continues');
  return `${entry.title}, all day on ${day}${notes.length ? ` (${notes.join(', ')})` : ''}${term}`;
}

/**
 * A task's completion circle: a native checkbox, always a SIBLING of the button that opens the
 * task — interactive elements never nest — so each keeps its own click and Enter/Space. It carries
 * `data-occ-check`, not `data-occ-key`: the key marks the element the grid keyboard acts on
 * (§6.4), and that stays the button. `context` is appended to the label where no labelled
 * container supplies the day.
 */
function taskCheck(item, { callbacks, readOnly, context = '', style }) {
  const done = item.done === true;
  const check = el('input', {
    type: 'checkbox',
    class: 'ntcal-tg-check',
    dataset: { occCheck: item.key, color: item.palette },
    'aria-label': `${done ? 'Reopen' : 'Complete'} ${item.title}${context}`,
    disabled: readOnly, // §8.1: read-only disables the checkbox, it does not remove it
    style,
  });
  check.checked = done;
  check.addEventListener('change', () => {
    callbacks.onToggleDone?.(item.itemId, item.key);
    // An accepted toggle has re-rendered the grid and discarded this node. If it is still here the
    // toggle was refused, so it goes back to showing what the document says.
    check.checked = done;
  });
  return check;
}

/**
 * §7.7: the visible half of the `⚠ past term end` flag. The mark is aria-hidden — its meaning is
 * folded into the box/chip label by boxLabel/stripLabel — and it never hides the data: the box
 * renders up to `until` exactly as if the term ended later.
 */
const pastTermMark = () => el('span', { class: 'ntcal-past-term', 'aria-hidden': 'true', text: '⚠ past term end' });

/**
 * The PAINTED extent of a planned box, clamped to the drawn grid's [0, gridHeight]. plan.js
 * keeps a partially-visible box at its true offset (top can be negative, bottom past the grid —
 * spec §5.2 "partial overlap keeps its real, clipped geometry"); the unlocked scroller clips it,
 * but the locked grid flows with the page uncapped, so without this clamp an 05:00–08:00 event
 * in a 07:00–22:00 window would paint above the all-day strip and a 21:00–23:30 one below the
 * grid. Presentation only: the planned box, its label and its semantic times are untouched.
 */
function paintedExtent(box, geometry) {
  const top = Math.max(0, box.top);
  const bottom = Math.min(geometry.gridHeight, box.top + box.height);
  let height = Math.max(0, bottom - top);
  // A box clipped by a grid edge can leave a sub-pixel sliver — a 23:59 task has 0.8px of its
  // 20px inside a full-day grid. Widen it back to the minimum readable height by shifting the
  // box inside the grid instead: one cut at the bottom edge hugs the grid bottom, one cut at
  // the top edge hugs the top. Paint only — the planned box, the label and the times never move.
  const min = Math.min(geometry.eventMinHeight, geometry.gridHeight);
  if (height > 0 && height < min) {
    return { top: box.top + box.height > geometry.gridHeight ? geometry.gridHeight - min : 0, height: min };
  }
  return { top, height };
}

/** '2027-02-15' -> 'February 15, 2027', formatted in UTC so the civil date never shifts. */
function regionDate(dateStr, locale) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

/**
 * Render the Week/Day grid into `container`.
 *
 * Accessible structure (§6.5, semantic HTML first — no ARIA grid roles, no wrappers):
 *
 *   <section aria-labelledby=toolbar title>        .ntcal-tg
 *     day headers: native <button>s, direct grid items of .ntcal-tg-dayheads
 *     all-day strip: plain columns of native <button> chips (each chip label names its day);
 *       a task chip is paired with its native checkbox in a plain wrapper, one lane tall
 *     <section aria-label="Week of …">             .ntcal-tg-scroll, the scrolling timed area
 *       hour labels (aria-hidden decoration)
 *       <article aria-label="Tuesday, …">          .ntcal-tg-col, one per day, roving-tabindex target
 *         native <button> events, whose labels carry the time range; a task's button is followed
 *         by its native checkbox
 *
 * The now-line is aria-hidden decoration; "today" is carried by `aria-current="date"` on the day
 * header. Returns a handle whose `setNow` repositions the now-line without a re-render (§5.4).
 */
export function renderTimeGrid(container, ctx) {
  const { plan, model, locale, callbacks, titleId, settings = {}, readOnly = false, locked = false, selectedDate = null } = ctx;
  // §7.7: a hand-written `until` past the term end still renders, flagged. planTimeGrid's input
  // never receives the term, so the flagged series are computed here — where the settings and the
  // model meet — the same helper planMonth uses (plan.js `pastTermItemIds`).
  const pastTerm = pastTermItemIds(model, settings.termEnd);
  // Read the old scroller's position BEFORE clear() detaches it: the reader may have scrolled
  // since the last render, and a detached element no longer reports its scroll offset. A locked
  // render has no scroller of its own — the page scrolls — so it neither reads nor writes the
  // memory, and any entry from an earlier unlocked render is dropped: unlocking must anchor
  // fresh (near 08:00 in the full-day window), not resurrect an offset from before the lock.
  const navKey = `${plan.dates[0] ?? ''}|${plan.dates.length}|${plan.geometry.dayStartHour}-${plan.geometry.dayEndHour}`;
  const remembered = scrollMemory.get(container);
  const rememberedScroll = !locked && remembered && remembered.navKey === navKey ? remembered.scroller.scrollTop : null;
  if (locked) scrollMemory.delete(container);
  clear(container);

  const g = plan.geometry;
  const count = plan.dates.length;
  const viewName = count === 1 ? 'day' : 'week';
  const inTerm = (date) => isInTerm(date, settings);

  const root = el('section', {
    class: `ntcal-tg ntcal-tg--${viewName}${locked ? ' ntcal-tg--locked' : ''}`,
    dataset: { ntcalView: viewName },
    'aria-labelledby': titleId,
    style: {
      '--ntcal-columns': String(count),
      '--ntcal-hour-height': `${g.hourHeight}px`,
      '--ntcal-grid-height': `${g.gridHeight}px`,
      '--ntcal-lanes': String(g.alldayRows),
    },
  });

  // --- sticky day header ---
  const head = el('div', { class: 'ntcal-tg-head' });
  head.appendChild(el('div', { class: 'ntcal-tg-gutter ntcal-tg-gutter--head', text: '' }));
  const heads = el('div', { class: 'ntcal-tg-dayheads' });
  for (const col of plan.columns) {
    const btn = el('button', {
      type: 'button',
      class: 'ntcal-tg-dayhead',
      dataset: { ntcalDate: col.date },
      'aria-label': dateLong(col.date, locale),
      onClick: () => callbacks.onDayNumber?.(col.date),
    }, [
      el('span', { class: 'ntcal-tg-dayname', text: dayNameShort(col.date, locale) }),
      el('span', { class: 'ntcal-tg-daynum', text: String(+col.date.slice(8, 10)) }),
    ]);
    if (col.isToday) {
      btn.classList.add('ntcal-tg-dayhead--today');
      btn.setAttribute('aria-current', 'date');
    }
    // The selected date's cue (waking-hours-lock layout refinement): a class-only highlight on
    // the header the anchor sits on. aria stays as it was — the button's own label and the
    // today badge already carry the state a screen reader needs.
    if (selectedDate === col.date) btn.classList.add('ntcal-tg-dayhead--selected');
    if (dow(col.date) === 0 || dow(col.date) === 6) btn.classList.add('ntcal-tg-dayhead--weekend');
    if (!inTerm(col.date)) btn.classList.add('ntcal-tg-dayhead--frozen');
    heads.appendChild(btn);
  }
  head.appendChild(heads);

  // --- sticky all-day strip ---
  const strip = el('div', { class: 'ntcal-tg-allday' });
  strip.appendChild(el('div', { class: 'ntcal-tg-gutter', text: 'All day' }));
  const stripCols = el('div', { class: 'ntcal-tg-alldaycols' });
  for (const col of plan.columns) {
    const cell = el('div', {
      class: 'ntcal-tg-alldaycol',
      dataset: { ntcalDate: col.date },
    });
    for (const entry of col.allDay.lanes) {
      if (entry.marker) {
        cell.appendChild(el('button', {
          type: 'button',
          class: 'ntcal-tg-allday-more',
          dataset: { ntcalMore: col.date },
          'aria-expanded': String(Boolean(col.allDay.expanded)),
          'aria-label': `${entry.hiddenCount} more items on ${dateLong(col.date, locale)}`,
          text: `+${entry.hiddenCount}`,
          onClick: () => callbacks.onMoreAllDay?.(col.date, entry.hiddenCount),
        }));
        continue;
      }
      // The modifiers belong to this element's own class prefix; timegrid.css styles
      // .ntcal-tg-alldaychip--open-start/--open-end, not the month view's chip names.
      const open = `${entry.caps.startsHere ? '' : ' ntcal-tg-alldaychip--open-start'}${entry.caps.endsHere ? '' : ' ntcal-tg-alldaychip--open-end'}`;
      const chip = el('button', {
        type: 'button',
        class: `ntcal-tg-alldaychip${entry.dateOnly ? ' ntcal-tg-alldaychip--task' : ''}${entry.done ? ' ntcal-tg-alldaychip--done' : ''}${open}`,
        dataset: {
          occKey: entry.key,
          itemId: entry.itemId,
          kind: entry.kind,
          color: entry.palette,
          outsideHours: entry.outsideWindow ? 'true' : 'false',
          pastTerm: String(pastTerm.has(entry.itemId)),
        },
        'aria-label': stripLabel(entry, col.date, locale, pastTerm.has(entry.itemId)),
        onClick: () => callbacks.onOpenOccurrence?.(entry.itemId, entry.key),
      }, [
        el('span', { class: 'ntcal-tg-alldaychip-title', text: entry.title }),
        pastTerm.has(entry.itemId) ? pastTermMark() : null,
      ]);
      // The strip is a grid of lanes, so the pair shares one grid item.
      cell.appendChild(entry.dateOnly
        ? el('div', { class: 'ntcal-tg-alldaytask' }, [
            chip,
            taskCheck(entry, { callbacks, readOnly, context: `, due ${dateLong(col.date, locale)}` }),
          ])
        : chip);
    }
    stripCols.appendChild(cell);
  }
  strip.appendChild(stripCols);

  // --- timed area ---
  const scroll = el('section', {
    class: 'ntcal-tg-scroll',
    'aria-label': `${viewName === 'day' ? 'Day' : 'Week'} of ${regionDate(plan.columns[0].date, locale)}`,
  });
  const canvas = el('div', { class: 'ntcal-tg-canvas' });

  const gutter = el('div', { class: 'ntcal-tg-gutter ntcal-tg-gutter--hours' });
  for (const line of plan.hourLines) {
    gutter.appendChild(el('div', {
      class: 'ntcal-tg-hourlabel',
      'aria-hidden': 'true',
      style: { top: `${line.y}px` },
      text: hourLabel(line.hour, locale),
    }));
  }
  canvas.appendChild(gutter);

  const cols = el('div', { class: 'ntcal-tg-cols' });
  const colElements = new Map();
  for (const col of plan.columns) {
    const weekday = dow(col.date);
    const classes = `${weekday === 0 || weekday === 6 ? ' ntcal-tg-col--weekend' : ''}${inTerm(col.date) ? '' : ' ntcal-tg-col--frozen'}`;
    // An <article> rather than a <section>: a labelled <section> is a region landmark, and seven
    // per week would bury the two that matter (the view and its timed area) in the landmark list.
    const colEl = el('article', {
      class: `ntcal-tg-col${classes}`,
      dataset: { ntcalDate: col.date },
      'aria-label': `${dateLong(col.date, locale)}, ${col.boxes.length} timed items`,
      // Empty space in a day column creates a timed event at the clicked slot (spec §6.1, A-16).
      onClick: (event) => {
        if (event?.target !== colEl) return;
        const y = typeof event.offsetY === 'number' ? event.offsetY : 0;
        const range = createRangeFromY(y, g);
        callbacks.onCreate?.(col.date, false, minutesToClock(range.startMin));
      },
    });

    for (const box of col.boxes) {
      if (box.marker) {
        const markerExtent = paintedExtent(box, g);
        colEl.appendChild(el('button', {
          type: 'button',
          class: 'ntcal-tg-more',
          dataset: { clusterKey: box.clusterKey },
          style: {
            top: `${markerExtent.top}px`,
            height: `${markerExtent.height}px`,
            left: `${box.leftPercent}%`,
            width: `${box.widthPercent}%`,
          },
          'aria-expanded': 'false',
          'aria-label': `${box.hiddenCount} more items at ${time(minutesToClock(box.startMin), locale)} on ${dateLong(col.date, locale)}`,
          text: `+${box.hiddenCount} more`,
          onClick: () => callbacks.onExpandCluster?.(box.clusterKey, box.hiddenCount),
        }));
        continue;
      }

      const caps = `${box.caps.startsHere ? '' : ' ntcal-event--from-before'}${box.caps.endsHere ? '' : ' ntcal-event--to-after'}`;
      // Pinned to the window edge (spec §5.2): the marker plus which side the hidden hours are on.
      const outside = box.outsideVisibleHours
        ? ` ntcal-event--outside-hours ntcal-event--outside-${box.pinned === 'bottom' ? 'after' : 'before'}`
        : '';
      const extent = paintedExtent(box, g);
      colEl.appendChild(el('button', {
        type: 'button',
        class: `ntcal-event ntcal-event--${box.kind}${box.compact ? ' ntcal-event--compact' : ''}${box.done ? ' ntcal-event--done' : ''}${caps}${outside}`,
        dataset: {
          occKey: box.key,
          itemId: box.itemId,
          kind: box.kind,
          color: box.palette,
          truncated: String(Boolean(box.truncated)),
          outsideHours: box.outsideVisibleHours ? 'true' : 'false',
          pastTerm: String(pastTerm.has(box.itemId)),
        },
        style: {
          top: `${extent.top}px`,
          height: `${extent.height}px`,
          left: `${box.leftPercent}%`,
          width: `${box.widthPercent}%`,
        },
        'aria-label': boxLabel(box, locale, pastTerm.has(box.itemId)),
        onClick: () => callbacks.onOpenOccurrence?.(box.itemId, box.key),
      }, [
        el('span', { class: 'ntcal-event-title', text: box.title }),
        box.compact
          ? null
          : el('span', {
              class: 'ntcal-event-time',
              text: box.kind === 'task'
                ? `Due ${compactTime(box.start.time, locale)}`
                : `${compactTime(box.start.time, locale)}–${compactTime(box.endExclusive.time, locale)}${elapsedNote(box)}`,
            }),
        pastTerm.has(box.itemId) ? pastTermMark() : null,
      ]));
      if (box.kind === 'task') {
        // Laid over the box's left edge, level with its title: a compact box centres the title, a
        // taller one puts it on the first line. Half the box at most, so in a crowded cluster the
        // rest of it still opens the task; the circle shrinks with it (timegrid.css).
        colEl.appendChild(taskCheck(box, {
          callbacks,
          readOnly,
          style: {
            top: `${extent.top}px`,
            height: `${box.compact ? extent.height : Math.min(g.eventMinHeight, extent.height)}px`,
            left: `${box.leftPercent}%`,
            maxWidth: `${box.widthPercent / 2}%`,
          },
        }));
      }
    }

    colElements.set(col.date, colEl);
    cols.appendChild(colEl);
  }
  canvas.appendChild(cols);

  // --- now-line: one element, in today's column, repositioned without a re-render ---
  const todayCol = plan.columns.find((c) => c.isToday);
  let nowLine = null;
  if (todayCol) {
    // §6.5: decoration is aria-hidden and carries no label of its own.
    nowLine = el('div', { class: 'ntcal-nowline', 'aria-hidden': 'true', hidden: true });
    colElements.get(todayCol.date).appendChild(nowLine);
  }

  scroll.appendChild(canvas);
  root.append(head, strip, scroll);
  container.appendChild(root);

  // On open, land the earlier of the window's "first light" or the first occurrence ~24 px below
  // the header. First light is 08:00 in the default full-day 00:00–24:00 window (landing at
  // 01:00 in a full-day window would open in the small hours); in a narrowed window it stays
  // dayStartHour + 1.
  // A box pinned to the top edge lays out at dayStartHour, so it counts and is in view on open.
  // A re-render of the same view/range instead restores where the reader was.
  const fullDayWindow = g.dayStartHour === 0 && g.dayEndHour === 24;
  let anchorMin = fullDayWindow ? 8 * 60 : (g.dayStartHour + 1) * 60;
  for (const col of plan.columns) {
    for (const box of col.boxes) {
      if (!box.marker && box.startMin >= g.dayStartHour * 60) anchorMin = Math.min(anchorMin, box.startMin);
    }
  }
  if (!locked) {
    scroll.scrollTop = typeof rememberedScroll === 'number' ? rememberedScroll : Math.max(0, minuteToY(anchorMin, g) - 24);
    scrollMemory.set(container, { navKey, scroller: scroll });
  }

  return {
    root,
    scroller: scroll,
    /**
     * Reposition the now-line. Returns false when today is off-screen — or when the civil minute
     * falls outside the drawn window (a 23:00 now-line in a 07:00–22:00 grid would sit below it,
     * uncapped when locked), so it hides instead of painting off the grid.
     */
    setNow(civil) {
      if (!nowLine) return false;
      const minutes = timeToMinutes(civil.time);
      if (civil.date !== todayCol.date
        || minutes < g.dayStartHour * 60
        || minutes >= g.dayEndHour * 60) {
        nowLine.hidden = true;
        return false;
      }
      nowLine.hidden = false;
      nowLine.style.top = `${minuteToY(minutes, g)}px`;
      return true;
    },
  };
}
