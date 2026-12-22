/**
 * view-agenda.js — the Agenda list (spec §5.5). DOM only; row order comes from plan.js.
 *
 * Rows are grouped by civil day and empty days stay visible — seeing a free day is the point of a
 * planner. Recurring occurrences are real rows, each carrying its own key.
 */
import { el, clear } from './dom.js';
import { compactTime, dateShort, dateWithWeekday, itemZoneNote, time } from './format.js';
import { LIMITS } from './doc.js';

/** §5.5/A-33: the window a Load press would show, by direction. */
const directionWord = (dir) => (dir < 0 ? 'previous' : 'next');

/**
 * §5.5/A-33: why a page was refused — its destination window is over the occurrence cap. One
 * string, shared by the Refine hint and the status line, so the two can never disagree.
 */
export function agendaRefusalText(dir) {
  return `The ${directionWord(dir)} ${LIMITS.agendaHorizonDays} days have more than `
    + `${LIMITS.maxOccurrencesInView} items, so this range stays — refine the range to see them.`;
}

/** §5.5/A-33: the current window itself is over the cap; the model shows its first items. */
export function agendaCappedText() {
  return `Showing the first ${LIMITS.maxOccurrencesInView} items in this range — refine the range to see the rest.`;
}

/** The time column's text for a row. */
function agendaTimeText(row, locale, format = time) {
  if (row.kind === 'task') return row.dateOnly ? 'Due' : `Due ${format(row.start.time, locale)}`;
  return row.allDay ? 'All day' : format(row.start.time, locale);
}

function agendaRowLabel(row, locale) {
  const parts = [row.title, agendaTimeText(row, locale)];
  if (row.kind === 'task') parts.push(row.done ? 'completed' : 'not done');
  if (row.overdue === true) parts.push('overdue');
  if (row.recurring) parts.push('repeats');
  parts.push(row.categoryName);
  return parts.join(', ') + itemZoneNote(row.itemTime, row.start?.date, locale);
}

/**
 * One row. `past` marks a row dated before today — once the range has moved back past it
 * (§5.5/A-33) — with the same `--modifier` shape the view already uses for row state (`--done`),
 * plus a `data-past` hook like `data-truncated`.
 */
function rowNode(row, locale, callbacks, readOnly, past, showDueDate = false) {
  const li = el('li', {
    class: `ntcal-agenda-row ntcal-agenda-row--${row.kind}${row.done ? ' ntcal-agenda-row--done' : ''}${past ? ' ntcal-agenda-row--past' : ''}${row.overdue === true ? ' ntcal-agenda-row--overdue' : ''}`,
    dataset: {
      occKey: row.key,
      itemId: row.itemId,
      kind: row.kind,
      color: row.palette,
      truncated: String(Boolean(row.truncated)),
      past: String(Boolean(past)),
      overdue: String(row.overdue === true),
    },
  });

  const timeLabel = showDueDate && row.start?.date
    ? (row.dateOnly ? dateShort(row.start.date, locale) : `${dateShort(row.start.date, locale)} ${compactTime(row.start.time, locale)}`)
    : agendaTimeText(row, locale, compactTime);
  li.appendChild(el('span', { class: 'ntcal-agenda-time', text: timeLabel }));

  if (row.kind === 'task') {
    const check = el('input', {
      type: 'checkbox',
      class: 'ntcal-agenda-check',
      'aria-label': `${row.done ? 'Reopen' : 'Complete'} ${row.title}`,
      disabled: readOnly, // §8.1: read-only disables the checkboxes, it does not remove the row
    });
    check.checked = row.done === true;
    check.addEventListener('change', () => callbacks.onToggleDone?.(row.itemId, row.key));
    li.appendChild(check);
  } else {
    li.appendChild(el('span', { class: 'ntcal-agenda-dot', 'aria-hidden': 'true' }));
  }

  li.appendChild(el('button', {
    type: 'button',
    class: 'ntcal-agenda-title',
    text: row.title,
    'aria-label': agendaRowLabel(row, locale),
    onClick: () => callbacks.onOpenOccurrence?.(row.itemId, row.key),
  }));

  if (row.overdue === true) {
    // §10.5/A-12: the marker is the word itself; "overdue" is also in the title button's
    // accessible name, so the span is not doubled for screen readers.
    li.appendChild(el('span', { class: 'ntcal-agenda-overdue', 'aria-hidden': 'true', text: 'Overdue' }));
  }
  if (row.recurring) {
    // §6.5: the ↻ mark is decoration; "repeats" is already in the title button's label.
    li.appendChild(el('span', { class: 'ntcal-agenda-recur', 'aria-hidden': 'true', text: '↻' }));
  }
  if (row.hasDescription) {
    li.appendChild(el('button', {
      type: 'button',
      class: 'ntcal-agenda-overflow',
      'aria-label': `${row.title}: ${row.description}`,
      text: '⋯',
      onClick: () => callbacks.onNotice?.(row.description),
    }));
  }
  return li;
}

/**
 * Heading ids must be unique per calendar instance (§6.5), and the view container is the one
 * element an instance keeps across re-renders, so it carries the scope: re-rendering one calendar
 * keeps its ids stable, and two calendars on a page never share one.
 */
const idScopes = new WeakMap();
let idScopeCounter = 0;
function idScopeFor(container) {
  let scope = idScopes.get(container);
  if (scope === undefined) {
    idScopeCounter += 1;
    scope = idScopeCounter;
    idScopes.set(container, scope);
  }
  return scope;
}

/**
 * Render the agenda into `container`.
 *
 * Accessible structure (§6.5): plain list semantics, no grid — an `ol` of days, each an `li` with
 * an `h3` date header (instance-scoped `id`) and a `ul` of item rows labelled by that header.
 *
 * The Load buttons slide the whole window by LIMITS.agendaHorizonDays (§5.5/A-33); their
 * accessible names start with the visible text (label in name) and say the window is replaced.
 * The Refine hints sit directly under those buttons, where the refused press happened:
 * `capped` — this window is over the cap and shows only its first items; `refusedDir` (-1 | 1 |
 * null) — a page in that direction was refused and this window stayed.
 * @param {{ plan, locale, callbacks, readOnly, capped, refusedDir }} ctx
 */
export function renderAgenda(container, ctx) {
  const { plan, locale, callbacks, readOnly, capped, refusedDir, filter = 'tasks' } = ctx;
  clear(container);
  const scope = idScopeFor(container);
  const tasksOnly = plan.tasksOnly === true || filter === 'tasks';
  const overdueRows = Array.isArray(plan.overdue) ? plan.overdue : [];

  const root = el('div', {
    class: `ntcal-agenda${tasksOnly ? ' ntcal-agenda--tasks' : ''}`,
    dataset: { ntcalView: 'agenda', agendaFilter: tasksOnly ? 'tasks' : 'all' },
  });

  const loadButton = (text, dir) => el('button', {
    type: 'button',
    class: 'ntcal-btn',
    text,
    'aria-label': `${text}: show the ${directionWord(dir)} ${LIMITS.agendaHorizonDays} days`,
    dataset: { agendaShift: String(dir) },
    onClick: () => callbacks.onAgendaShift?.(dir),
  });
  const filterButton = (value, label) => {
    const active = (value === 'tasks') === tasksOnly;
    return el('button', {
      type: 'button',
      class: `ntcal-agenda-filter-btn${active ? ' ntcal-btn--active' : ''}`,
      text: label,
      'aria-pressed': String(active),
      dataset: { agendaFilter: value },
      onClick: () => callbacks.onAgendaFilter?.(value),
    });
  };
  const filterGroup = el('div', {
    class: 'ntcal-agenda-filter',
    role: 'group',
    'aria-label': 'Agenda filter',
  }, [
    filterButton('tasks', 'Tasks'),
    filterButton('all', 'All'),
  ]);
  root.appendChild(el('div', { class: 'ntcal-agenda-nav' }, [
    loadButton('Load earlier', -1),
    loadButton('Load later', 1),
    filterGroup,
  ]));

  if (capped) {
    root.appendChild(el('p', {
      class: 'ntcal-agenda-refine ntcal-agenda-refine--capped',
      text: agendaCappedText(),
    }));
  }
  if (refusedDir === -1 || refusedDir === 1) {
    root.appendChild(el('p', {
      class: 'ntcal-agenda-refine ntcal-agenda-refine--refused',
      dataset: { refusedDir: String(refusedDir) },
      text: agendaRefusalText(refusedDir),
    }));
  }

  const days = el('ol', { class: 'ntcal-agenda-days' });

  if (tasksOnly && overdueRows.length > 0) {
    const overdueHeadingId = `ntcal-agenda-overdue-${scope}`;
    const overdueItem = el('li', { class: 'ntcal-agenda-day ntcal-agenda-day--overdue', dataset: { ntcalSection: 'overdue' } });
    overdueItem.appendChild(el('h3', { class: 'ntcal-agenda-dayhead', id: overdueHeadingId }, [
      el('span', { class: 'ntcal-agenda-daylabel', text: 'Overdue' }),
      el('span', { class: 'ntcal-agenda-daycount', text: `· ${overdueRows.length} ${overdueRows.length === 1 ? 'task' : 'tasks'}` }),
    ]));
    const overdueList = el('ul', { class: 'ntcal-agenda-list', 'aria-labelledby': overdueHeadingId });
    for (const row of overdueRows) {
      overdueList.appendChild(rowNode(row, locale, callbacks, readOnly, false, true));
    }
    overdueItem.appendChild(overdueList);
    days.appendChild(overdueItem);
  }

  const noun = (n) => (tasksOnly ? (n === 1 ? 'task' : 'tasks') : (n === 1 ? 'item' : 'items'));
  for (const day of plan.days) {
    const headingId = `ntcal-agenda-day-${scope}-${day.date}`;
    const dayItem = el('li', { class: 'ntcal-agenda-day', dataset: { ntcalDate: day.date } });
    const head = el('h3', { class: 'ntcal-agenda-dayhead', id: headingId }, [
      el('span', { class: 'ntcal-agenda-daylabel', text: dateWithWeekday(day.date, locale) }),
      el('span', { class: 'ntcal-agenda-daycount', text: `· ${day.total} ${noun(day.total)}` }),
    ]);
    if (day.date === plan.todayDate) head.setAttribute('aria-current', 'date');
    dayItem.appendChild(head);

    if (day.total === 0) {
      dayItem.appendChild(el('p', { class: 'ntcal-agenda-empty', text: 'Nothing scheduled' }));
    } else {
      const list = el('ul', { class: 'ntcal-agenda-list', 'aria-labelledby': headingId });
      // §5.5/A-33: rows dated before today are marked as past once the range moves back past
      // them; on the default range (which starts at today) nothing is ever marked.
      for (const row of day.rows) list.appendChild(rowNode(row, locale, callbacks, readOnly, day.date < plan.todayDate));
      dayItem.appendChild(list);
    }
    days.appendChild(dayItem);
  }

  if (tasksOnly && overdueRows.length === 0 && plan.days.length === 0) {
    root.appendChild(el('p', { class: 'ntcal-agenda-empty ntcal-agenda-empty--tasks', text: 'No tasks in this range.' }));
  } else {
    root.appendChild(days);
  }

  container.appendChild(root);
  return root;
}
