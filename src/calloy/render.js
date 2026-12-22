/**
 * render.js — the component shell: toolbar, notice bar, status region, view container (spec §1.4, §6.6).
 * Owns the shell DOM, the ResizeObserver that drives narrow mode (§5.6) and the editor breakpoint
 * (§6.2.1), and the now-line timer (§5.4).
 */
import { el, clear } from './dom.js';

let instanceCounter = 0;

const VIEW_LABELS = { month: 'Month', week: 'Week', day: 'Day', agenda: 'Agenda' };

/**
 * `setTimeout` chain aligned to the next minute boundary (spec §5.4) — never `setInterval`.
 * While the document is hidden no timer is left pending and no reposition happens, so a
 * backgrounded tab does no work; on reveal the line lands correct within one minute (scenario A-18).
 * Repositioning touches the line element only; it never re-runs the render pipeline.
 */
export function createNowLineController(opts = {}) {
  const doc = opts.document ?? (typeof document !== 'undefined' ? document : null);
  const setT = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts.clearTimeout ?? ((id) => clearTimeout(id));
  const clock = opts.now ?? (() => Date.now());
  const intervalMs = opts.intervalMs ?? 60000;

  let update = null;
  let timer = null;
  let listening = false;

  function place() {
    if (update) update(clock());
  }

  function schedule() {
    timer = setT(tick, intervalMs - (clock() % intervalMs));
  }

  function tick() {
    timer = null;
    if (doc && doc.hidden) return; // paused: no reposition, and the chain stays stopped
    place();
    schedule();
  }

  function onVisibility() {
    if (doc && doc.hidden) {
      if (timer !== null) clearT(timer);
      timer = null;
      return;
    }
    if (timer === null && update) {
      place();
      schedule();
    }
  }

  return {
    attach(fn) {
      update = fn;
      if (doc && typeof doc.addEventListener === 'function' && !listening) {
        doc.addEventListener('visibilitychange', onVisibility);
        listening = true;
      }
      place();
      schedule();
    },
    detach() {
      if (timer !== null) clearT(timer);
      timer = null;
      if (listening && doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibility);
        listening = false;
      }
      update = null;
    },
  };
}

/** §6.2.1: the responsive editor's own breakpoint — separate from `narrowBreakpoint` (§5.6). */
export const EDITOR_BREAKPOINT = 600;

/**
 * Narrow mode is driven by the host element's own width, measured with one ResizeObserver —
 * never `window.matchMedia`, because the component's width is not the viewport's (spec §5.6).
 *
 * The same observer also carries the responsive editor's breakpoint (§6.2.1): `onEditorChange`
 * fires whenever the editor width crosses `editorBreakpoint` (600 px), independently of the
 * 760 px narrow breakpoint — a 700 → 500 px resize crosses only the editor's, a 900 → 700 px
 * resize only the view's. And it carries the sidebar's fit breakpoint: `onSidebarFit` fires
 * whenever the host width crosses `sidebarBreakpoint` (default 965 px — below it an open 220 px
 * sidebar squeezes the week grid), again independently of the other two. The editor width is
 * read from `editorTarget` (default: the host); the calendar passes its `.ntcal` root, the very
 * element the sheet measures in `remeasure()`, so the
 * trigger and the sheet's own verdict can never disagree (e.g. on a host with padding). The
 * callback is only a trigger: the sheet re-measures and decides its layout itself.
 */
export function createNarrowController(host, onchange, opts = {}) {
  const ResizeObserverCtor = opts.ResizeObserver
    ?? (typeof globalThis.ResizeObserver === 'function' ? globalThis.ResizeObserver : null);
  const breakpoint = opts.breakpoint ?? 760;
  const read = () => (typeof host.clientWidth === 'number' ? host.clientWidth : (opts.widthFallback ?? 0));
  // §5.6: a width of 0 (a hidden tab, or before first layout) means "not measured yet", not
  // narrow; only a real, positive width below the breakpoint is narrow in every code path here.
  const isNarrowWidth = () => { const width = read(); return width > 0 && width < breakpoint; };
  let narrow = isNarrowWidth();

  // The sidebar-fit breakpoint (§5.6 shell): at or above it the host shows the sidebar
  // comfortably beside the week grid; below it (down to the 760 px narrow breakpoint) an open
  // 220 px sidebar squeezes the grid. Same 0-means-unmeasured convention as the narrow width:
  // a 0 width is not a crossing, the last real verdict is kept.
  const sidebarBreakpoint = opts.sidebarBreakpoint ?? 965;
  const onSidebarFit = typeof opts.onSidebarFit === 'function' ? opts.onSidebarFit : null;
  const isSidebarFitWidth = () => { const width = read(); return width > 0 && width >= sidebarBreakpoint; };
  let sidebarFit = isSidebarFitWidth();

  const editorBreakpoint = opts.editorBreakpoint ?? EDITOR_BREAKPOINT;
  const onEditorChange = typeof opts.onEditorChange === 'function' ? opts.onEditorChange : null;
  const editorTarget = opts.editorTarget ?? host;
  const readEditor = () => (typeof editorTarget.clientWidth === 'number' ? editorTarget.clientWidth : 0);
  // Unmeasured (0) starts wide — the sheet's own convention. Afterwards a 0 (the host went
  // `display: none`, or the tab is hidden) is NOT a crossing: the last real verdict is kept, so
  // hiding and re-showing a host at the same width never flips an open editor back and forth.
  let editorCompact = (() => { const w = readEditor(); return w > 0 && w < editorBreakpoint; })();
  let observer = null;
  let live = true;

  /** Re-read all widths; report each breakpoint that was crossed, the view's first. */
  function check() {
    if (!live) return; // disconnected: a late (queued or fake) notification is ignored
    const nextNarrow = isNarrowWidth();
    const narrowChanged = nextNarrow !== narrow;
    narrow = nextNarrow;
    const nextFit = onSidebarFit ? isSidebarFitWidth() : sidebarFit;
    const fitChanged = nextFit !== sidebarFit;
    sidebarFit = nextFit;
    let editorChanged = false;
    if (onEditorChange) {
      const width = readEditor();
      if (width > 0 && (width < editorBreakpoint) !== editorCompact) {
        editorCompact = width < editorBreakpoint;
        editorChanged = true;
      }
    }
    // A throwing view re-render must not swallow the other notifications: the breakpoints are
    // independent, so each crossing is always delivered.
    try {
      if (narrowChanged) onchange(narrow);
    } finally {
      try {
        if (fitChanged) onSidebarFit(sidebarFit);
      } finally {
        if (editorChanged) onEditorChange(editorCompact);
      }
    }
  }

  if (ResizeObserverCtor) {
    observer = new ResizeObserverCtor(check);
    observer.observe(host);
  }

  return {
    isNarrow: () => narrow,
    /** The editor's last measured verdict: true below `editorBreakpoint` (§6.2.1). */
    isEditorCompact: () => editorCompact,
    /** True when the host width shows the sidebar comfortably (>= `sidebarBreakpoint`). */
    isSidebarFit: () => sidebarFit,
    /** Test/SSR seam: measure again without a live observer. Returns the narrow verdict. */
    measure() {
      check();
      return narrow;
    },
    disconnect() {
      live = false;
      if (observer) observer.disconnect();
      observer = null;
    },
  };
}

export function createShell(host, handlers) {
  instanceCounter += 1;
  const titleId = `ntcal-title-${instanceCounter}`;

  const root = el('div', { class: 'ntcal' });
  const toolbar = el('div', { class: 'ntcal-toolbar', role: 'toolbar', 'aria-label': 'Calendar controls' });

  // The sidebar (wide mode) is built by the controller in index.js and handed in as
  // `handlers.sidebar` (see sidebar.js): render.js owns only WHERE it sits — the frame puts it
  // beside the main column, and the toolbar's toggle collapses/expands it. Every use below is
  // guarded, so a host without a sidebar keeps the old single-column shell untouched.
  const sidebar = handlers.sidebar && typeof handlers.sidebar === 'object' ? handlers.sidebar : null;
  const sidebarId = `ntcal-sidebar-${instanceCounter}`;
  if (sidebar && sidebar.root) sidebar.root.setAttribute('id', sidebarId);

  // The collapse toggle. aria-expanded mirrors the state; without a sidebar the root class still
  // toggles so a host can drive its own column.
  //
  // Effective collapse = user choice > responsive rules:
  //   - narrow mode (< 760 px): collapsed by default (the sidebar is hidden, and the toggle
  //     stays visible as the route to the sidebar controls — expanded it is a full-width strip
  //     under the toolbar, narrow.css);
  //   - the squeeze band (760–965 px): collapsed unless the host fits — an open 220 px sidebar
  //     squeezes the week grid; `setSidebarFit(true)` (wired from the narrow controller's
  //     `onSidebarFit`) opens it again;
  //   - fitting widths (>= 965 px): open by default.
  // The first user toggle of the toolbar button pins an explicit choice (`userCollapsed`) that
  // later fit/narrow crossings never override — the host keeps control of its own column.
  let userCollapsed = null;
  let sidebarCollapsed = false;
  let narrowNow = false;
  let sidebarFit = handlers.sidebarFit !== false; // initial fit; the host may pass it in
  const sidebarToggle = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-sidebartoggle',
    'aria-label': 'Hide sidebar',
    'aria-expanded': 'true',
    'aria-controls': sidebar ? sidebarId : undefined,
  });

  function computeCollapsed() {
    if (userCollapsed !== null) return userCollapsed;
    if (narrowNow) return true; // narrow: hidden by default; the toggle opens the strip
    return !sidebarFit;
  }

  function applySidebarCollapsed(on) {
    sidebarCollapsed = Boolean(on);
    root.classList.toggle('ntcal--sidebar-collapsed', sidebarCollapsed);
    sidebarToggle.setAttribute('aria-expanded', String(!sidebarCollapsed));
    sidebarToggle.setAttribute('aria-label', sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar');
    if (sidebar && typeof sidebar.setCollapsed === 'function') sidebar.setCollapsed(sidebarCollapsed);
  }
  sidebarToggle.addEventListener('click', () => {
    userCollapsed = !sidebarCollapsed; // a deliberate toggle pins the choice from here on
    applySidebarCollapsed(userCollapsed);
  });

  const title = el('h2', { class: 'ntcal-title', id: titleId, text: '' });

  const navGroup = el('div', { class: 'ntcal-navgroup' }, [
    // Role classes for the toolbar control hierarchy (tokens.css / toolbar.css): Today reads
    // blue-outlined and lightly tinted, the period arrows teal on translucent teal. Labels,
    // aria and handlers are untouched.
    el('button', { type: 'button', class: 'ntcal-btn ntcal-btn--today', 'aria-label': 'Go to today', text: 'Today', onClick: () => handlers.today() }),
    el('button', { type: 'button', class: 'ntcal-btn ntcal-navarrow', 'aria-label': 'Previous period', text: '‹', onClick: () => handlers.prev() }),
    el('button', { type: 'button', class: 'ntcal-btn ntcal-navarrow', 'aria-label': 'Next period', text: '›', onClick: () => handlers.next() }),
  ]);

  // Narrow Week is a single day column, so it needs its own day arrows (spec §5.6).
  const dayArrows = el('div', { class: 'ntcal-dayarrows', hidden: true }, [
    el('button', { type: 'button', class: 'ntcal-btn ntcal-navarrow', 'aria-label': 'Previous day', text: '‹', onClick: () => handlers.dayPrev?.() }),
    el('button', { type: 'button', class: 'ntcal-btn ntcal-navarrow', 'aria-label': 'Next day', text: '›', onClick: () => handlers.dayNext?.() }),
  ]);

  // The view switcher (§5.5) is rendered twice and CSS shows one per width: a segmented set of
  // four toggle buttons at wide widths (no popup hop, the segmented shape the desktop toolbar
  // spec calls for), and — below, in narrow mode — the compact menu button with a popup of
  // menuitemradios, the same APG menu-button pattern the sheet's pickers use. Both are built
  // from one table (VIEW_LABELS): insertion order is the order everywhere, every pick on either
  // shape flows through handlers.setView, and setViewActive() below syncs both, so no other code
  // path needs to know which shape is on screen.
  const viewMenuId = `ntcal-viewmenu-${instanceCounter}`;
  const viewOrder = Object.keys(VIEW_LABELS);
  let activeView = viewOrder[0];
  const viewWrap = el('div', { class: 'ntcal-viewmenu' });
  const viewTrigger = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-viewtrigger',
    dataset: { view: activeView },
    text: VIEW_LABELS[activeView],
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    'aria-controls': viewMenuId,
  });
  const viewMenu = el('div', {
    class: 'ntcal-viewoptions',
    id: viewMenuId,
    role: 'menu',
    'aria-label': 'View',
    hidden: true,
  });
  viewMenu.hidden = true; // the property as well as the attribute: the fake DOM does not reflect
  const viewOptions = {};
  for (const [v, label] of Object.entries(VIEW_LABELS)) {
    const o = el('button', {
      type: 'button',
      class: 'ntcal-viewopt',
      role: 'menuitemradio',
      dataset: { view: v },
      text: label,
      'aria-checked': String(v === activeView),
      tabindex: '-1',
      onClick: () => { closeViewMenu(true); handlers.setView(v); },
    });
    viewOptions[v] = o;
    viewMenu.appendChild(o);
  }
  viewWrap.append(viewTrigger, viewMenu);

  // The wide-mode segmented control. Plain toggle buttons (aria-pressed, not radio semantics):
  // they sit in the toolbar's tab order like every other toolbar button, and picking one goes
  // straight through handlers.setView — no menu, no roving tabindex. The separate class keeps
  // these nodes out of the popup's `ntcal-viewopt` queries.
  const viewSegWrap = el('div', { class: 'ntcal-viewseg', role: 'group', 'aria-label': 'View' });
  const segOptions = {};
  for (const [v, label] of Object.entries(VIEW_LABELS)) {
    const o = el('button', {
      type: 'button',
      class: 'ntcal-viewseg-btn',
      dataset: { view: v },
      text: label,
      'aria-pressed': String(v === activeView),
      onClick: () => handlers.setView(v),
    });
    segOptions[v] = o;
    viewSegWrap.appendChild(o);
  }

  // --- the view menu's open/close/keyboard behaviour ------------------------------------------
  let viewMenuOpen = false;
  let outsideWired = false;

  /** True when `node` is the wrapper or anything inside it (the fake DOM has no `contains`). */
  function insideViewMenu(node) {
    for (let n = node; n; n = n.parentNode) if (n === viewWrap) return true;
    return false;
  }

  function onDocPointerDown(ev) {
    if (viewMenuOpen && !insideViewMenu(ev?.target)) closeViewMenu(false);
  }

  function focusViewOption(index) {
    const n = viewOrder.length;
    viewOptions[viewOrder[((index % n) + n) % n]].focus();
  }

  function openViewMenu(startIndex) {
    closeGearMenu(false); // one toolbar popup at a time
    if (viewMenuOpen) { focusViewOption(startIndex); return; }
    viewMenuOpen = true;
    viewMenu.hidden = false;
    viewTrigger.setAttribute('aria-expanded', 'true');
    // Outside-press dismissal needs a document; the fake DOM has none, and the guard keeps the
    // component working there (and under SSR).
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', onDocPointerDown, true);
      outsideWired = true;
    }
    focusViewOption(startIndex);
  }

  function closeViewMenu(restoreFocus) {
    if (!viewMenuOpen) return;
    viewMenuOpen = false;
    viewMenu.hidden = true;
    viewTrigger.setAttribute('aria-expanded', 'false');
    if (outsideWired && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      outsideWired = false;
    }
    if (restoreFocus) viewTrigger.focus();
  }

  viewTrigger.addEventListener('click', () => {
    if (viewMenuOpen) closeViewMenu(true);
    else openViewMenu(viewOrder.indexOf(activeView));
  });
  viewTrigger.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    const start = viewOrder.indexOf(activeView);
    openViewMenu(ev.key === 'ArrowUp' ? start - 1 : start);
  });
  viewMenu.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); closeViewMenu(true); return; }
    // Tab closes and lets focus move on naturally — a menu never traps (APG menu-button).
    if (ev.key === 'Tab') { closeViewMenu(false); return; }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return;
    ev.preventDefault();
    if (ev.key === 'Home') { focusViewOption(0); return; }
    if (ev.key === 'End') { focusViewOption(viewOrder.length - 1); return; }
    const idx = viewOrder.indexOf(ev.target?.dataset?.view);
    focusViewOption(idx + (ev.key === 'ArrowDown' ? 1 : -1));
  });

  // *Hide completed* — built here, appended into the gear dropdown below rather than sitting as
  // a bare toolbar control. Same toggle, same handler; only where it lives on screen changes.
  const hideBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-hidecompleted',
    'aria-pressed': 'false',
    text: 'Hide completed',
    onClick: () => handlers.toggleHideCompleted(),
  });

  const zoneChip = el('button', { type: 'button', class: 'ntcal-zonechip', text: '', onClick: () => handlers.toggleZoneDisplay?.() });

  // Plan §6.5/§6.6: the calendar zone link opens the reusable zone picker (the same sheet an
  // item's zone link opens) — distinct from the chip, which only flips the device/document display.
  // Accessible: an always-labelled button, announced as "Change calendar time zone".
  const zonePickBtn = el('button', {
    type: 'button',
    class: 'ntcal-zonepick',
    text: 'Calendar zone',
    'aria-label': 'Change calendar time zone',
    onClick: () => handlers.openZonePicker?.(),
  });

  // ICS import/export. render.js knows nothing about the parser or read-only mode — the handler
  // in index.js owns every guard — so the button is always offered; a read-only calendar opens the
  // same dialog with export + preview available and no commit control.
  const icsBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-ics-btn',
    text: 'ICS',
    'aria-label': 'Import or export .ics',
    'aria-haspopup': 'dialog',
    onClick: () => handlers.openIcs?.(),
  });

  // The gear dropdown: the *Hide completed* toggle, the zone chip, the calendar-zone link and
  // the ICS button live in one press-opened popup under a single toolbar button instead of bare
  // toolbar controls. Nothing about the four changes — same nodes, same handlers, same labels
  // (setZoneChip and setZonePickHint keep writing into them) — so the host API, the read-only
  // states (index.js owns every guard) and the accessible names are untouched; only where they
  // sit on screen changes. A disclosure, not a menu: the popup holds buttons with their own
  // semantics (two live toggles and two actions), so it is a labelled group the trigger expands
  // (aria-haspopup/expanded/controls), with the same keyboard contract as the view menu:
  // ArrowDown/Up cycle, Home/End jump, Escape closes and restores focus, Tab closes and moves
  // on, a pointerdown outside closes.
  const gearMenuId = `ntcal-gearmenu-${instanceCounter}`;
  const gearBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-gearbtn',
    'aria-label': 'Calendar settings',
    'aria-haspopup': 'true',
    'aria-expanded': 'false',
    'aria-controls': gearMenuId,
  }, [el('span', { class: 'ntcal-gearicon', 'aria-hidden': 'true' })]);
  const gearMenu = el('div', {
    class: 'ntcal-gearmenu',
    id: gearMenuId,
    role: 'group',
    'aria-label': 'Calendar settings',
    hidden: true,
  });
  gearMenu.hidden = true; // the property as well as the attribute: the fake DOM does not reflect
  gearMenu.append(hideBtn, zoneChip, zonePickBtn, icsBtn);

  // Hours-lock (§5.x time grid): a pressed-state button shown only where locking applies —
  // Day/Week, per shell.setHoursLock(visible, locked). The controller owns the state and the
  // `toggleHoursLock` handler; until it says otherwise the button stays hidden, so Month/Agenda
  // and hosts without the seam never see it.
  const lockBtn = el('button', {
    type: 'button',
    class: 'ntcal-btn ntcal-lockbtn',
    'aria-label': 'Lock business hours',
    'aria-pressed': 'false',
    title: 'Lock business hours',
    hidden: true,
    onClick: () => handlers.toggleHoursLock?.(),
  });
  lockBtn.hidden = true; // the property as well as the attribute: the fake DOM does not reflect

  let gearMenuOpen = false;
  let gearOutsideWired = false;
  const gearItems = [hideBtn, zoneChip, zonePickBtn, icsBtn];

  /** True when `node` is the trigger, the popup or anything inside either (the fake DOM has no `contains`). */
  function insideGear(node) {
    for (let n = node; n; n = n.parentNode) if (n === gearBtn || n === gearMenu) return true;
    return false;
  }

  function onGearDocPointerDown(ev) {
    if (gearMenuOpen && !insideGear(ev?.target)) closeGearMenu(false);
  }

  function focusGearItem(index) {
    const n = gearItems.length;
    gearItems[((index % n) + n) % n].focus();
  }

  function openGearMenu(startIndex) {
    if (gearMenuOpen) { focusGearItem(startIndex); return; }
    closeViewMenu(false); // one toolbar popup at a time
    gearMenuOpen = true;
    gearMenu.hidden = false;
    gearBtn.setAttribute('aria-expanded', 'true');
    // Outside-press dismissal needs a document; the fake DOM has none, and the guard keeps the
    // component working there (and under SSR).
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', onGearDocPointerDown, true);
      gearOutsideWired = true;
    }
    focusGearItem(startIndex);
  }

  function closeGearMenu(restoreFocus) {
    if (!gearMenuOpen) return;
    gearMenuOpen = false;
    gearMenu.hidden = true;
    gearBtn.setAttribute('aria-expanded', 'false');
    if (gearOutsideWired && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', onGearDocPointerDown, true);
      gearOutsideWired = false;
    }
    if (restoreFocus) gearBtn.focus();
  }

  gearBtn.addEventListener('click', () => {
    if (gearMenuOpen) closeGearMenu(true);
    else openGearMenu(0);
  });
  gearBtn.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    openGearMenu(ev.key === 'ArrowUp' ? gearItems.length - 1 : 0);
  });
  gearMenu.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); closeGearMenu(true); return; }
    // Tab closes and lets focus move on naturally — the popup never traps (APG disclosure).
    if (ev.key === 'Tab') { closeGearMenu(false); return; }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return;
    ev.preventDefault();
    const idx = gearItems.indexOf(ev.target);
    if (ev.key === 'Home') { focusGearItem(0); return; }
    if (ev.key === 'End') { focusGearItem(gearItems.length - 1); return; }
    focusGearItem(idx + (ev.key === 'ArrowDown' ? 1 : -1));
  });
  // The zone link and the ICS button each open something of their own (the zone-picker sheet,
  // the ICS dialog): the popup is done its job once they fire. The Hide-completed row and the
  // chip are live toggles inside the menu — the popup stays open so the change is visible; a
  // pointerdown outside still dismisses.
  for (const node of [zonePickBtn, icsBtn]) {
    node.addEventListener('click', () => closeGearMenu(false));
  }

  // Screenshot order (wide): the sidebar toggle, Today/‹/›, the date heading inline after the
  // navigation (it pushes the trailing controls to the right end), then the segmented view
  // switcher, the narrow-mode dropdown (hidden at this width by CSS), and the gear.
  // In narrow mode narrow.css re-flows the heading onto its own line and the dropdown back in.
  toolbar.append(sidebarToggle, navGroup, title, dayArrows, viewSegWrap, viewWrap, gearBtn, gearMenu);

  const notice = el('div', { class: 'ntcal-notice', role: 'status', hidden: true });
  let noticeLines = null; // the set last painted into `notice`; null until the first paint
  // §6.6: the status region announces what is inserted into it, so an unchanged repaint must not
  // touch the DOM at all (a repeated identical setStatus would re-announce on every render).
  // `epoch` is the caller's "this is a NEW event" signal: two distinct commits can legitimately
  // land the same words (two imports, both "Added 1 item(s) — Undo"), and the second MUST be
  // announced even though a repaint of the same state must not. `statusPaint` mirrors what the
  // region holds (words, labels, epoch); `statusHandlers` holds the live onClick of each action
  // button — a same-epoch repaint swaps the handlers in place instead of rebuilding, so a fresh
  // commit's closure (a new `doUndo`, say) is what a click reaches.
  // With nothing to say the region is EMPTY, never `hidden`: a live region that stays rendered
  // announces the next status reliably, and base.css keeps its line so the view does not move.
  const status = el('div', { class: 'ntcal-status', 'aria-live': 'polite' });
  let statusPaint = { text: '', labels: [], epoch: undefined }; // matches the DOM as created above
  let statusHandlers = [];
  const viewBody = el('div', { class: 'ntcal-view-body' });
  const view = el('div', { class: 'ntcal-view' }, [viewBody, lockBtn]);

  // The frame: sidebar beside the main column in wide mode; narrow mode collapses it to a
  // single column in CSS (narrow.css), so no layout JS is needed here. Hosts without a sidebar
  // keep the exact single-column root children they had before the frame existed (dom-smoke pins
  // that shape), so the wrapper only appears when a sidebar is actually mounted.
  if (sidebar && sidebar.root) {
    const mainCol = el('div', { class: 'ntcal-maincol' }, [toolbar, notice, status, view]);
    const shellFrame = el('div', { class: 'ntcal-shellframe' });
    shellFrame.appendChild(sidebar.root);
    shellFrame.appendChild(mainCol);
    root.append(shellFrame);
  } else {
    root.append(toolbar, notice, status, view);
  }
  host.appendChild(root);

  const nowLine = createNowLineController(handlers.nowLineOptions || {});

  return {
    root,
    view: viewBody,
    viewContainer: view,
    titleId,
    nowLine,
    setTitle(text) { title.textContent = text; },
    setViewActive(v) {
      if (!VIEW_LABELS[v]) return;
      activeView = v;
      viewTrigger.dataset.view = v;
      viewTrigger.textContent = VIEW_LABELS[v];
      // The accessible name contains the visible label (WCAG 2.5.3 label-in-name) and says what
      // the control is.
      viewTrigger.setAttribute('aria-label', `${VIEW_LABELS[v]} view`);
      for (const [key, opt] of Object.entries(viewOptions)) {
        opt.setAttribute('aria-checked', String(key === v));
      }
      for (const [key, opt] of Object.entries(segOptions)) {
        opt.setAttribute('aria-pressed', String(key === v));
        opt.classList.toggle('ntcal-btn--active', key === v);
      }
      // A switch from anywhere else (the 1–4 keys, a host setView) closes an open menu — the
      // option pick already closed it before calling handlers.setView.
      if (viewMenuOpen) closeViewMenu(false);
      if (sidebar && typeof sidebar.setView === 'function') sidebar.setView(v);
    },
    /** Collapse/expand the sidebar (wide mode). The toolbar toggle drives the same path. */
    setSidebarCollapsed(on) {
      // Host-driven: also pins the choice, exactly like the toolbar toggle.
      userCollapsed = Boolean(on);
      applySidebarCollapsed(userCollapsed);
    },
    /**
     * The host's responsive fit signal, from the narrow controller's `onSidebarFit` (fires
     * whenever the host width crosses `sidebarBreakpoint`, default 965 px). Below the breakpoint
     * the effective collapse flips to true unless the user chose otherwise; pass the controller's
     * initial `isSidebarFit()` via `handlers.sidebarFit` when the shell is created.
     */
    setSidebarFit(fit) {
      sidebarFit = Boolean(fit);
      if (userCollapsed === null) applySidebarCollapsed(computeCollapsed());
    },
    /**
     * The sidebar's seam for "Today": the controller calls this from its Today handler with the
     * date it jumped to, so a browsed-away mini-month snaps back (setContext deliberately keeps
     * a browsed month otherwise).
     */
    revealDate(dateStr) {
      if (sidebar && typeof sidebar.revealDate === 'function') sidebar.revealDate(dateStr);
    },
    /**
     * The hours-lock button: `visible` says whether locking applies right now (Day/Week only),
     * `locked` is its pressed state. Hidden by default, so nothing changes for hosts that never
     * call it.
     */
    setHoursLock(visible, locked) {
      lockBtn.hidden = !visible;
      lockBtn.setAttribute('aria-pressed', String(Boolean(locked)));
      lockBtn.classList.toggle('ntcal-btn--active', Boolean(locked));
    },
    // Only the class: §9.5 and every narrow rule in narrow.css key off `.ntcal--narrow`, and the
    // public way to ask is `isNarrow()`. Narrowness also drives the sidebar's default: entering
    // narrow collapses it (unless the user chose otherwise), leaving narrow re-applies the fit.
    setNarrow(on) {
      narrowNow = Boolean(on);
      root.classList.toggle('ntcal--narrow', narrowNow);
      if (sidebar && typeof sidebar.setNarrow === 'function') sidebar.setNarrow(narrowNow);
      if (userCollapsed === null) applySidebarCollapsed(computeCollapsed());
    },
    setDayArrows(show) {
      dayArrows.hidden = !show;
    },
    // `disabled` is the read-only state (§8.1); it never changes during an instance's lifetime.
    setHideCompleted(on, disabled) {
      hideBtn.setAttribute('aria-pressed', String(Boolean(on)));
      hideBtn.classList.toggle('ntcal-btn--active', Boolean(on));
      if (disabled) hideBtn.setAttribute('disabled', '');
    },
    setZoneChip(label, hint) {
      zoneChip.textContent = label;
      zoneChip.title = hint;
      // Starts with the visible label (WCAG 2.5.3): it is the only place that says which zone the
      // times are shown in (§4.5).
      zoneChip.setAttribute('aria-label', `${label}, ${hint}`);
    },
    // Names the stored zone in the link's label and tooltip (its aria-label carries the action).
    setZonePickHint(hint) {
      zonePickBtn.title = hint;
    },
    setStatus(text, action, epoch) {
      const str = String(text);
      // One action, or an array when a state offers a choice (A-53's conflict: copy or reload).
      const list = (Array.isArray(action) ? action : [action]).filter((a) => a && a.label);
      const labels = list.map((a) => a.label);
      if (statusPaint.text === str && statusPaint.epoch === epoch
          && statusPaint.labels.length === labels.length
          && statusPaint.labels.every((l, i) => l === labels[i])) {
        // Same event repainted: keep the nodes (no re-announcement) and refresh the closures.
        list.forEach((a, i) => { statusHandlers[i] = a.onClick; });
        return;
      }
      statusPaint = { text: str, labels, epoch };
      statusHandlers = list.map((a) => a.onClick);
      clear(status);
      // A trailing "— <action label>" hint repeats the button that sits right beside it, so the
      // live region would read it twice ("Saved — Undo Undo"). The hint stays visible but is
      // marked aria-hidden: the button's own text is the one accessible label for the action.
      let main = str;
      let hint = null;
      for (const l of labels) {
        const suffix = ` — ${l}`;
        if (str.endsWith(suffix)) { hint = suffix; main = str.slice(0, str.length - suffix.length); break; }
      }
      if (main) status.appendChild(el('span', { text: main }));
      if (hint !== null) status.appendChild(el('span', { class: 'ntcal-status-hint', text: hint, 'aria-hidden': 'true' }));
      list.forEach((a, i) => {
        status.appendChild(el('button', {
          type: 'button',
          class: 'ntcal-status-action',
          text: a.label,
          onClick: () => { const fn = statusHandlers[i]; if (fn) fn(); },
        }));
      });
    },
    // §6.5: a role="status" region announces what is inserted into it, so an unchanged notice set
    // must not touch the DOM at all, and when the set does change, a line that stays keeps its node.
    setNotice(lines) {
      const list = (lines || []).filter(Boolean).map(String);
      if (noticeLines && list.length === noticeLines.length && list.every((line, i) => line === noticeLines[i])) return;
      noticeLines = list;
      // Unhide before touching the DOM: a live region announces what is inserted into it while it
      // is visible, so a hidden → visible transition must not insert a line into a hidden region.
      notice.hidden = list.length === 0;
      const kept = new Map(); // text -> its existing nodes, in order (a line may repeat)
      for (const node of [...notice.children]) {
        if (!kept.has(node.textContent)) kept.set(node.textContent, []);
        kept.get(node.textContent).push(node);
      }
      const nodes = list.map((line) => kept.get(line)?.shift() ?? el('p', { class: 'ntcal-notice-line', text: line }));
      for (const stale of kept.values()) for (const node of stale) notice.removeChild(node);
      nodes.forEach((node, i) => {
        const at = notice.children[i] ?? null;
        if (node === at) return;
        if (at) notice.insertBefore(node, at);
        else notice.appendChild(node);
      });
    },
    destroy() {
      nowLine.detach();
      closeViewMenu(false); // unwire the document's outside-press listener, if one was added
      closeGearMenu(false); // …and the gear popup's
      if (sidebar && typeof sidebar.destroy === 'function') sidebar.destroy();
      clear(root);
      if (root.parentNode) root.parentNode.removeChild(root);
    },
  };
}
