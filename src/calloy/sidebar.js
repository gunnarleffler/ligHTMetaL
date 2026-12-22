/**
 * sidebar.js — the wide-mode sidebar shell: "+ New event", a mini-month navigator and the
 * category visibility checkboxes.
 *
 * Ownership split (the controller in index.js stays the single source of truth):
 *   * The sidebar never mutates state. Every action leaves through a handler callback:
 *       - handlers.onPickDate(dateStr)   — a mini-month day was picked
 *       - handlers.onToggleCategory(id)  — a category checkbox was toggled
 *       - handlers.onNewEvent()          — the "+ New event" button was pressed
 *   * The controller feeds context back through setContext(): the selected date, the visible
 *     week, the category list and the hidden ids. Browsing the mini-month (‹ ›) is purely local:
 *     it re-anchors the grid only, and the main calendar does not move until a date is picked.
 *
 * The shell (render.js) owns where this lands on screen and forwards setView()/setNarrow() to
 * it; it owns none of the state inside.
 */
import { el, clear } from './dom.js';
import { monthMatrix } from './dates.js';
import { monthTitle, dayName, dayNameShort } from './format.js';

/** First day of the month containing `dateStr`. */
function startOfMonth(dateStr) {
  return `${dateStr.slice(0, 8)}01`;
}

/** The 1st of the month `delta` months away from the one containing `dateStr`. */
function shiftMonth(dateStr, delta) {
  const y = +dateStr.slice(0, 4);
  const m = +dateStr.slice(5, 7) - 1 + delta;
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * @param handlers  see the header. Every callback is optional; a missing one makes the
 *                  corresponding control inert rather than throwing.
 * @param opts      firstDayOfWeek (0–6), today (date string, defaults to nothing — the
 *                  controller normally passes the device's today), locale-ish labels.
 */
export function createSidebar(handlers = {}, opts = {}) {
  const onPickDate = typeof handlers.onPickDate === 'function' ? handlers.onPickDate : null;
  const onToggleCategory = typeof handlers.onToggleCategory === 'function' ? handlers.onToggleCategory : null;
  const onNewEvent = typeof handlers.onNewEvent === 'function' ? handlers.onNewEvent : null;

  // Context-owned, mutable: the host may change the first weekday or the locale between
  // renders. Everything below reads these at paint time, so setContext() just updates them.
  let fdow = Number.isInteger(opts.firstDayOfWeek) ? ((opts.firstDayOfWeek % 7) + 7) % 7 : 0;
  let locale = opts.locale || 'en-US';

  // --- state (context in, events out — nothing here is read by the rest of the component) ------
  let selectedDate = opts.today ?? null; // the main calendar's selected date, from setContext
  let weekRange = null;                  // { start, end } inclusive, for the week highlight
  let todayDate = opts.today ?? null;
  let anchor = selectedDate ? startOfMonth(selectedDate) : null; // the mini-month on screen
  let categories = [];                   // [{ id, name, color }]
  let hiddenIds = new Set();
  let collapsed = false;
  let narrow = false;
  let view = 'month';

  // --- DOM ------------------------------------------------------------------------------------
  const root = el('aside', { class: 'ntcal-sidebar', 'aria-label': 'Calendar sidebar' });

  const newBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-sidebar-new',
    text: '+ New event',
    onClick: () => { if (onNewEvent) onNewEvent(); },
  });
  // Without a handler the button is disabled, not merely inert: a disabled native button is out
  // of the tab order and announced as unavailable — the honest state for "nothing can happen
  // here yet". Handlers are fixed at construction, so this never flips later.
  if (!onNewEvent) newBtn.setAttribute('disabled', '');

  const miniTitle = el('span', { class: 'ntcal-mini-title', 'aria-live': 'polite' });
  const miniPrev = el('button', { type: 'button', class: 'ntcal-btn ntcal-mini-prev', 'aria-label': 'Previous month', text: '‹' });
  const miniNext = el('button', { type: 'button', class: 'ntcal-btn ntcal-mini-next', 'aria-label': 'Next month', text: '›' });
  const miniHead = el('div', { class: 'ntcal-minihead' }, [miniPrev, miniTitle, miniNext]);
  const miniTable = el('table', { class: 'ntcal-minigrid' });
  let miniBody = el('tbody');
  miniTable.appendChild(miniBody);
  const miniSection = el('section', { class: 'ntcal-minimonth', 'aria-label': 'Mini calendar' }, [miniHead, miniTable]);

  const catList = el('div', { class: 'ntcal-catlist', role: 'group', 'aria-label': 'Categories' });
  const catSection = el('section', { class: 'ntcal-categories' }, [
    el('h3', { class: 'ntcal-cat-heading', text: 'Categories' }),
    catList,
  ]);
  catSection.hidden = true; // no categories yet: the section is not announced or tabbed into

  const inner = el('div', { class: 'ntcal-sidebar-inner' }, [newBtn, miniSection, catSection]);
  root.appendChild(inner);

  // --- mini-month ------------------------------------------------------------------------------

  function dayClasses(dateStr, monthKey) {
    const classes = ['ntcal-mini-day'];
    if (!dateStr.startsWith(monthKey)) classes.push('ntcal-mini-day--outside');
    if (dateStr === todayDate) classes.push('ntcal-mini-day--today');
    if (dateStr === selectedDate) classes.push('ntcal-mini-day--selected');
    if (weekRange && dateStr >= weekRange.start && dateStr <= weekRange.end) classes.push('ntcal-mini-day--week');
    return classes.join(' ');
  }

  // The current grid structure, and the (anchor, fdow, locale) it was built for. Selection /
  // today / week highlights repaint over a structure in place: setContext() never rebuilds the
  // day buttons for the same month, so keyboard focus survives a context push.
  let dayBtns = new Map();       // dateStr -> button, only for the structure currently mounted
  let gridFor = null;            // { anchor, fdow, locale } of the mounted structure

  /** Rebuild the structure (rows, weekday header) for the current anchor/fdow/locale. */
  function buildMiniGrid() {
    // Keep focus honest across the rebuild: if a day button had focus and the same date exists
    // in the new month (leading/trailing outside days repeat), focus returns to it.
    const doc = typeof document !== 'undefined' ? document : null;
    const prev = doc ? doc.activeElement : null;
    const prevDate = prev && prev.dataset ? prev.dataset.date : null;

    const { weeks } = monthMatrix(anchor, fdow);
    clear(miniTable);

    // The weekday header: full names for the accessible abbreviation, short names as text.
    // The seed week is 7–13 Jan 2024 (a real Sun–Sat week; 2024-01-01 was a Monday), so
    // column i names weekday (fdow + i) % 7 — Sunday-first when fdow is 0, and correct in
    // every locale because Intl computes the names.
    // Semantics: the header lives in <thead> BEFORE <tbody>, so the table is valid and the
    // column headers are exposed as such.
    const headRow = el('tr', {});
    for (let i = 0; i < 7; i++) {
      const seed = `2024-01-${String(7 + ((fdow + i) % 7)).padStart(2, '0')}`;
      headRow.appendChild(el('th', {
        scope: 'col',
        abbr: dayName(seed, locale),
        text: dayNameShort(seed, locale),
      }));
    }
    const thead = el('thead');
    thead.appendChild(headRow);
    miniTable.appendChild(thead);

    miniBody = el('tbody');
    miniTable.appendChild(miniBody);

    dayBtns = new Map();
    for (const week of weeks) {
      const tr = el('tr');
      for (const dateStr of week) {
        const btn = el('button', {
          type: 'button',
          class: 'ntcal-mini-day',
          dataset: { date: dateStr },
          text: String(+dateStr.slice(8, 10)),
        });
        btn.addEventListener('click', () => {
          // Picking commits: the main calendar follows, and the mini-month anchors there too
          // (picking a trailing/leading outside day jumps months with the selection).
          selectedDate = dateStr;
          anchor = startOfMonth(dateStr);
          weekRange = null; // a fresh pick supersedes the previous week highlight
          paintMini();
          if (onPickDate) onPickDate(dateStr);
        });
        tr.appendChild(el('td', {}, [btn]));
        dayBtns.set(dateStr, btn);
      }
      miniBody.appendChild(tr);
    }
    gridFor = { anchor, fdow, locale };

    if (prevDate && dayBtns.has(prevDate)) dayBtns.get(prevDate).focus();
  }

  /** Repaint labels/highlights over the mounted structure, building it first if needed. */
  function paintMini() {
    if (!anchor) {
      if (gridFor) { clear(miniTable); dayBtns = new Map(); gridFor = null; }
      miniTitle.textContent = '';
      return;
    }
    if (!gridFor || gridFor.anchor !== anchor || gridFor.fdow !== fdow || gridFor.locale !== locale) {
      buildMiniGrid();
    }
    miniTitle.textContent = monthTitle(anchor, locale);
    const monthKey = anchor.slice(0, 7);
    for (const [dateStr, btn] of dayBtns) {
      btn.className = dayClasses(dateStr, monthKey);
      btn.setAttribute('aria-label', `${dayName(dateStr, locale)}, ${monthTitle(dateStr, locale)}`);
      if (dateStr === selectedDate) btn.setAttribute('aria-current', 'date');
      else btn.removeAttribute('aria-current');
    }
  }

  // Browsing (‹ ›) is local: re-anchor the grid only. The main calendar does not move until a
  // day is picked — the contract the controller wires.
  miniPrev.addEventListener('click', () => {
    if (!anchor) return;
    anchor = shiftMonth(anchor, -1);
    paintMini();
  });
  miniNext.addEventListener('click', () => {
    if (!anchor) return;
    anchor = shiftMonth(anchor, 1);
    paintMini();
  });

  // --- categories ------------------------------------------------------------------------------

  // id -> { input, name }, for the in-place update path and focus restore. The category colour
  // rides on the checkbox itself (`data-color` -> `--c` in grid.css), which its accent-color
  // paints — the separate swatch is gone.
  let catRows = new Map();
  let catIdsKey = '';

  /**
   * Sync the checkbox rows with the category list. Same ids as last time? Update checked state,
   * colour and name in place — the checkboxes keep their nodes, and keyboard focus survives a
   * context push. Ids changed? Rebuild, and put focus back on the checkbox of the id that had
   * it, if that id still exists.
   */
  function renderCategories() {
    catSection.hidden = categories.length === 0;
    const key = categories.map((c) => c.id).join('|');

    if (key === catIdsKey && catRows.size === categories.length) {
      for (const cat of categories) {
        const row = catRows.get(cat.id);
        row.input.checked = !hiddenIds.has(cat.id);
        row.input.dataset.color = cat.color || 'uncategorized';
        row.name.textContent = cat.name || cat.id;
      }
      return;
    }

    const doc = typeof document !== 'undefined' ? document : null;
    const focused = doc ? doc.activeElement : null;
    let restoreId = null;
    for (const [id, row] of catRows) {
      if (row.input === focused) { restoreId = id; break; }
    }

    clear(catList);
    catRows = new Map();
    for (const cat of categories) {
      const input = el('input', { type: 'checkbox', class: 'ntcal-cat-check', dataset: { color: cat.color || 'uncategorized' } });
      input.checked = !hiddenIds.has(cat.id);
      if (onToggleCategory) {
        input.addEventListener('change', () => onToggleCategory(cat.id));
      } else {
        input.setAttribute('disabled', '');
      }
      const name = el('span', { class: 'ntcal-cat-name', text: cat.name || cat.id });
      const row = el('label', { class: 'ntcal-cat-row' }, [input, name]);
      catList.appendChild(el('div', { class: 'ntcal-cat-item' }, [row]));
      catRows.set(cat.id, { input, name });
    }
    catIdsKey = key;

    if (restoreId !== null && catRows.has(restoreId)) catRows.get(restoreId).input.focus();
  }

  // --- public surface ----------------------------------------------------------------------------

  return {
    root,

    /**
     * The controller's context, called on every relevant change:
     *   { date, weekRange: {start, end} | null, categories: [{id, name, color}],
     *     hiddenCategoryIds: string[], today?, firstDayOfWeek?, view? }
     * `date`/`weekRange` drive the highlights; `categories`/`hiddenCategoryIds` the checkboxes.
     */
    setContext(ctx = {}) {
      if (ctx.today !== undefined) todayDate = ctx.today;
      if (ctx.locale) locale = ctx.locale;
      if (Number.isInteger(ctx.firstDayOfWeek)) {
        fdow = ((ctx.firstDayOfWeek % 7) + 7) % 7;
      }
      if (ctx.date !== undefined && ctx.date !== selectedDate) {
        selectedDate = ctx.date;
        // Follow the selection only when it leaves the month on screen: browsing a different
        // month stays put even while the controller pushes a date inside the visible month.
        const browseStillCovers = anchor && ctx.date && ctx.date.slice(0, 7) === anchor.slice(0, 7);
        if (!browseStillCovers) anchor = ctx.date ? startOfMonth(ctx.date) : null;
      }
      if (ctx.weekRange !== undefined) weekRange = ctx.weekRange;
      if (Array.isArray(ctx.categories)) categories = ctx.categories;
      if (Array.isArray(ctx.hiddenCategoryIds)) hiddenIds = new Set(ctx.hiddenCategoryIds);
      if (Array.isArray(ctx.categories) || Array.isArray(ctx.hiddenCategoryIds)) renderCategories();
      if (ctx.view !== undefined) { view = ctx.view; }
      paintMini();
    },

    /** Collapsed = the inner column hidden; the toolbar's toggle drives this. */
    setCollapsed(on) {
      collapsed = Boolean(on);
      root.classList.toggle('ntcal--collapsed', collapsed);
      inner.hidden = collapsed; // narrow mode keeps the inner visible when expanded (narrow.css strip)
    },
    isCollapsed: () => collapsed,

    /**
     * Narrow mode: the sidebar leaves the column layout; narrow.css renders it as a full-width
     * strip when expanded (the toolbar toggle stays as its route) or hides it when collapsed.
     * The shell forces the collapsed state at narrow widths unless the user chose otherwise,
     * so a bare setNarrow(true) still takes the sidebar away.
     */
    setNarrow(on) {
      narrow = Boolean(on);
      root.classList.toggle('ntcal--narrow', narrow);
      inner.hidden = collapsed;
    },

    /**
     * The toolbar's "Today" landed here: force the mini-month to `dateStr`'s month, whatever
     * browsing did. setContext() deliberately keeps a browsed month, and skips a date it has
     * already selected — after browsing away and pressing Today neither moved the mini grid.
     * The controller calls this from its Today handler; the next setContext() then pushes the
     * real visible week.
     */
    revealDate(dateStr) {
      if (!dateStr) return;
      selectedDate = dateStr;
      anchor = startOfMonth(dateStr);
      weekRange = null; // supersede until the controller pushes the true week
      paintMini();
    },

    /** The shell forwards its active view so the week highlight can stay week-only when asked. */
    setView(v) {
      view = v;
    },
    getView: () => view,

    destroy() {
      clear(root);
      if (root.parentNode) root.parentNode.removeChild(root);
    },
  };
}