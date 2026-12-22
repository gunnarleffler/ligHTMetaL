/**
 * view-month.js — the Month grid (spec §5.3). DOM only; all geometry comes from plan.js.
 *
 * Accessible structure (§6.5, semantic HTML first): a `<section>` labelled by the toolbar title, an
 * `aria-hidden` weekday bar, and one week container per row whose children are seven day cells.
 * A day cell is a labelled `<article>` that holds native buttons (day number, chips, `+n more`);
 * it is never itself a button. No ARIA roles at all, and no `display: contents` wrappers.
 *
 * Multi-day events are continuous ribbons: one segment per week row per occurrence, one title per
 * weekly segment, marked « / » when the span continues off the row's edge (spec §5.3). Each
 * segment lives INSIDE the first covered day's cell — absolutely positioned against the week row —
 * so the date-specific focus identity (§6.4) still resolves through the cell's data-ntcal-date.
 */
import { el, clear } from './dom.js';
import { compactTime, dateLong, dayNameShort, itemZoneNote, time, timeRange } from './format.js';

const isMultiDay = (occ) => Boolean(occ.firstDay && occ.lastDay && occ.firstDay !== occ.lastDay);

/** Accessible label for a chip (spec §5.3). */
function chipLabel(occ, locale) {
  let label;
  if (occ.kind === 'task') {
    const due = occ.dateOnly ? `due ${occ.categoryName}` : `due ${time(occ.start.time, locale)}, ${occ.categoryName}`;
    label = occ.done ? `${occ.title}, done, ${due}` : `${occ.title}, ${due}`;
  } else if (isMultiDay(occ)) {
    // A multi-day chip or ribbon names the WHOLE span, not just this day. A TIMED multi-day event
    // (overnight, multi-day session) also names its instants — it is not "all day", and losing
    // the start time and the end instant from the label would hide when it actually runs.
    const timed = !occ.allDay && Boolean(occ.start?.time);
    const startText = timed ? ` ${time(occ.start.time, locale)}` : '';
    const endText = timed && occ.endExclusive?.time
      ? ` to ${dateLong(occ.endExclusive.date ?? occ.lastDay, locale)} ${time(occ.endExclusive.time, locale)}`
      : ` to ${dateLong(occ.lastDay, locale)}`;
    const span = `${dateLong(occ.firstDay, locale)}${startText}${endText}`;
    label = occ.allDay
      ? `${occ.title}, ${span}, all day, ${occ.categoryName}`
      : `${occ.title}, ${span}, ${occ.categoryName}`;
  } else if (occ.allDay) label = `${occ.title}, all day, ${occ.categoryName}`;
  else label = `${occ.title}, ${timeRange(occ.start.time, occ.endExclusive.time, locale)}, ${occ.categoryName}`;
  label += itemZoneNote(occ.itemTime, occ.start?.date, locale);
  // The ⚠ marks are aria-hidden, so their meanings are folded into the label (§6.5) — same for the
  // « / » continuation marks, which are decoration next to a label that already names the span.
  const notes = [];
  if (occ.continues?.prev) notes.push('continued from the previous day');
  if (occ.continues?.next) notes.push('continues to the next day');
  if (occ.truncated) notes.push('truncated');
  if (occ.pastTerm) notes.push('past term end'); // §7.7: renders up to `until`, flagged
  return notes.length ? `${label}, ${notes.join(', ')}` : label;
}

/** Accessible label for a ribbon segment: the WHOLE span, plus its row-level continuation. */
function ribbonLabel(seg, locale) {
  return chipLabel({ ...seg, continues: { prev: seg.continuesPrev, next: seg.continuesNext } }, locale);
}

function cellLabel(day, covering, locale) {
  const n = day.totalCount;
  const head = `${dateLong(day.date, locale)}, ${n} ${n === 1 ? 'item' : 'items'}`;
  if (n === 0) return head;
  // Top-to-bottom visual order: the ribbons covering the day, then the items this day does not
  // paint (spec §5.3 — named so a screen reader hears what "+n more" is hiding), then the chips.
  const parts = [...covering.map((s) => ribbonLabel(s, locale)),
    ...(day.hiddenChips ?? []).map((c) => chipLabel(c, locale)),
    ...day.chips.map((c) => chipLabel(c, locale))];
  return `${head}: ${parts.join('; ')}`;
}

const truncatedMark = () => el('span', { class: 'ntcal-truncated', 'aria-hidden': 'true', text: '⚠' });

// §7.7: the visible half of the `⚠ past term end` flag — the mark is aria-hidden and its meaning
// is folded into the chip label, exactly like the truncated mark above.
const pastTermMark = () => el('span', { class: 'ntcal-past-term', 'aria-hidden': 'true', text: '⚠ past term end' });

/**
 * Render the month grid into `container`.
 * @param {HTMLElement} container
 * @param {{ plan, locale, titleId, callbacks, monthOverflow? }} ctx
 */
export function renderMonth(container, ctx) {
  const { plan, locale, callbacks } = ctx;
  clear(container);

  const month = el('section', { class: 'ntcal-month', 'aria-labelledby': ctx.titleId });

  // Visual only: every day cell's label already opens with the full weekday name.
  const head = el('div', { class: 'ntcal-month-head', 'aria-hidden': 'true' });
  for (const date of plan.weeks[0].dates) {
    head.appendChild(el('div', { class: 'ntcal-colhead', text: dayNameShort(date, locale) }));
  }
  month.appendChild(head);

  for (const week of plan.weeks) {
    // The week's grid holds its seven day cells and nothing else. Ribbon weeks give their top band
    // to the ribbons via --ntcal-week-pad (view-month sets it per week); a ribbon-free week pads
    // nothing — there is no always-reserved band gap.
    const weekBox = el('div', { class: 'ntcal-month-week' });
    if (week.ribbonPad > 0) {
      weekBox.style.setProperty('--ntcal-week-pad', `${week.ribbonPad}px`);
      // One source of truth for the ribbon band height: the plan geometry, echoed into CSS.
      weekBox.style.setProperty('--ntcal-ribbon-height', `${plan.geometry.ribbonHeight}px`);
    }
    const gap = plan.geometry.ribbonGap;
    const pct = (n) => `${(n * 100) / 7}%`;

    for (const [i, day] of week.days.entries()) {
      // A day is a native <article> (the element the Week view uses for a day too), named by its
      // label; it takes the roving tabindex but is never itself a button or a link.
      const covering = week.ribbons.filter((s) => i >= s.startCol && i < s.startCol + s.colSpan);
      const cell = el('article', {
        class: 'ntcal-cell',
        tabIndex: -1,
        dataset: { ntcalDate: day.date },
        'aria-label': cellLabel(day, covering, locale),
        // Empty space in the cell creates an all-day event (spec §6.1, A-10). Clicks on the day
        // number or a chip have their own target, so they never reach this branch.
        onClick: (event) => {
          if (event?.target === cell) callbacks.onCreate?.(day.date, true);
        },
      });
      if (i === 0) cell.classList.add('ntcal-cell--firstcol');
      if (!day.inMonth) cell.classList.add('ntcal-cell--outside');
      if (!day.inTerm) cell.classList.add('ntcal-cell--frozen');
      if (day.isToday) cell.classList.add('ntcal-cell--today');

      // Ribbons covering this day, painted inside it BEFORE the day number: one segment per week
      // row per occurrence, one title per weekly segment, « / » marking a span that runs off the
      // row's edge. The cell is position:static, so each button positions against the week row
      // (position:relative) and spans its columns — while its DOM home inside the cell keeps
      // ownerValue's date lookup working for the §6.4 focus contract. First in the cell = first
      // tab stop, matching the visual order (ribbons sit above the day number).
      for (const seg of covering) {
        // Only the FIRST covered cell hosts the segment — it spans the rest of the row visually.
        if (i !== seg.startCol) continue;
        const ribbon = el('button', {
          type: 'button',
          class: 'ntcal-ribbon',
          dataset: { occKey: seg.key, itemId: seg.itemId, kind: seg.kind, color: seg.palette, pastTerm: String(Boolean(seg.pastTerm)) },
          style: {
            left: `calc(${pct(seg.startCol)} + 2px)`,
            width: `calc(${pct(seg.colSpan)} - 5px)`,
            top: `${seg.lane * (plan.geometry.ribbonHeight + gap)}px`,
          },
          'aria-label': ribbonLabel(seg, locale),
          onClick: () => callbacks.onOpenOccurrence?.(seg.itemId, seg.key),
        }, [
          // A timed span shows its start time like a one-day chip does; an all-day ribbon shows
          // none. The chip-time class rides along so narrow mode hides it exactly like chip times.
          seg.allDay || seg.dateOnly || !seg.start?.time ? null
            : el('span', { class: 'ntcal-ribbon-time ntcal-chip-time', text: compactTime(seg.start.time, locale) }),
          el('span', {
            class: 'ntcal-ribbon-title',
            text: `${seg.continuesPrev ? '« ' : ''}${seg.title}${seg.continuesNext ? ' »' : ''}`,
          }),
          seg.truncated ? truncatedMark() : null,
          seg.pastTerm ? pastTermMark() : null,
        ]);
        cell.appendChild(ribbon);
      }

      const numBtn = el('button', {
        type: 'button',
        class: 'ntcal-daynum',
        'aria-label': dateLong(day.date, locale),
        text: String(+day.date.slice(8, 10)),
        onClick: () => callbacks.onDayNumber?.(day.date),
      });
      if (day.isToday) numBtn.setAttribute('aria-current', 'date');
      cell.appendChild(numBtn);

      const chips = el('div', { class: 'ntcal-chips' });
      for (const chip of day.chips) {
        // Single-day items only — multi-day events are ribbons above the cells, never chips.
        const chipNode = el('button', {
          type: 'button',
          class: `ntcal-chip ntcal-chip--${chip.kind}`,
          dataset: { occKey: chip.key, itemId: chip.itemId, kind: chip.kind, color: chip.palette, pastTerm: String(Boolean(chip.pastTerm)) },
          'aria-label': chipLabel(chip, locale),
          onClick: () => callbacks.onOpenOccurrence?.(chip.itemId, chip.key),
        }, [
          chip.done ? el('span', { class: 'ntcal-chip-check', 'aria-hidden': 'true', text: '✓' }) : null,
          // Wide shows a compact time + title; narrow hides the time and shows a palette dot (§5.6).
          chip.allDay || chip.dateOnly ? null : el('span', { class: 'ntcal-chip-time', text: compactTime(chip.start.time, locale) }),
          el('span', { class: 'ntcal-chip-title', text: chip.title }),
          chip.truncated ? truncatedMark() : null,
          chip.pastTerm ? pastTermMark() : null,
        ]);
        chips.appendChild(chipNode);
      }
      if (day.hiddenCount > 0) {
        chips.appendChild(el('button', {
          type: 'button',
          class: 'ntcal-more',
          dataset: { ntcalMore: day.date },
          // §8.1 `monthOverflow: 'day'`: the button navigates to Day view rather than disclosing
          // the hidden chips, so it is not a disclosure and carries no aria-expanded.
          'aria-expanded': ctx.monthOverflow === 'day' ? null : 'false',
          text: `+${day.hiddenCount} more`,
          onClick: () => callbacks.onMore?.(day.date, day.hiddenCount),
        }));
      } else if (day.expanded && day.collapsedCount > 0) {
        chips.appendChild(el('button', {
          type: 'button',
          class: 'ntcal-more ntcal-more--collapse',
          dataset: { ntcalMore: day.date },
          'aria-expanded': 'true',
          text: `−${day.collapsedCount} fewer`,
          onClick: () => callbacks.onMore?.(day.date, day.collapsedCount),
        }));
      }
      cell.appendChild(chips);
      weekBox.appendChild(cell);
    }

    month.appendChild(weekBox);
  }

  container.appendChild(month);
  return month;
}
