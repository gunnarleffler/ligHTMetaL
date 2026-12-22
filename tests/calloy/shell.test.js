/** Consolidated CALloy tests: dom.test.js, render.test.js, grid.test.js, sidebar.test.js, swipe.test.js */
import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { fakeDocument, findOne, findAll, getActiveElement, resetFocus } from "./fake-dom.js";
import { createNowLineController, createNarrowController, createShell } from "../../src/calloy/render.js";
import { docWithLocal, fixtureText } from "./helpers.js";
import { createSidebar } from "../../src/calloy/sidebar.js";

describe("dom", async () => {
/**
 * dom.test.js — the tiny DOM helpers (spec §1.3).
 *
 * The custom-property test is the fake-DOM handle on defect D1 / gotcha §11.6#30: a real
 * `CSSStyleDeclaration` silently drops `style['--x'] = …`, so `dom.js` must call
 * `style.setProperty`. The mock records those calls, so this file fails if `el()` reverts to
 * `Object.assign(node.style, value)`.
 */


globalThis.document = fakeDocument;

const { el, clear } = await import('../../src/calloy/dom.js');

// Kills D1: with plain assignment, `--x` is set directly and `style.__setProps` stays empty, so
// both the routing assertion and the setProperty-value assertion fail against the pre-fix code.
test('el routes CSS custom properties through style.setProperty and other style keys directly', () => {
  const node = el('div', { style: { '--x': '1px', top: '2px' } });
  assert.deepEqual(node.style.__setProps, ['--x'], 'the custom property went through setProperty');
  assert.equal(node.style['--x'], '1px', 'setProperty stored the value');
  assert.equal(node.style.top, '2px', 'a normal property is assigned directly');
  assert.ok(!node.style.__setProps.includes('top'), 'top did not go through setProperty');
});

test('el still applies class, text, dataset, aria, boolean and on* handlers', () => {
  let clicked = 0;
  const node = el('button', {
    class: 'ntcal-btn',
    text: 'Go',
    dataset: { view: 'week' },
    aria: { label: 'Show week' },
    type: 'button',
    hidden: true,
    onClick: () => { clicked += 1; },
  });
  assert.equal(node.className, 'ntcal-btn');
  assert.equal(node.textContent, 'Go');
  assert.equal(node.dataset.view, 'week');
  assert.equal(node.getAttribute('aria-label'), 'Show week');
  assert.equal(node.getAttribute('type'), 'button');
  assert.equal(node.getAttribute('hidden'), '', 'a true value becomes an empty attribute');
  node.click();
  assert.equal(clicked, 1, 'the onClick handler is registered');
});

test('clear empties a node and returns it', () => {
  const parent = el('div', {}, [el('span', { text: 'a' }), el('span', { text: 'b' })]);
  assert.equal(parent.children.length, 2, 'two children before');
  const returned = clear(parent);
  assert.equal(returned, parent, 'clear returns the node it emptied');
  assert.equal(parent.children.length, 0, 'no children remain');
  assert.equal(parent.firstChild, null);
});

});

describe("render", async () => {
/**
 * render.test.js — the two controllers the shell owns.
 *
 * `createNowLineController` (spec §5.4, scenario A-18) and `createNarrowController` (spec §5.6,
 * scenario A-20) both take their environment by injection, so the timer arithmetic, the
 * hidden-document pause and the width comparison are all testable here. What is left to a browser
 * is the parts we cannot fake honestly: a real `visibilitychange` event, and real layout.
 */


/** A controllable clock, a timer queue we drive ourselves, and a document with a hidden flag. */
function fakeEnv({ at = 0, hidden = false } = {}) {
  const pending = [];
  const listeners = {};
  let clock = at;
  let isHidden = hidden;

  const doc = {
    get hidden() { return isHidden; },
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: (type, fn) => {
      const list = listeners[type] ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  };

  const env = {
    document: doc,
    setTimeout: (cb, ms) => { const handle = { cb, at: clock + ms, ms }; pending.push(handle); return handle; },
    clearTimeout: (handle) => {
      const i = pending.indexOf(handle);
      if (i >= 0) pending.splice(i, 1);
    },
    now: () => clock,

    /** Run the earliest scheduled callback, as the browser would at its deadline. */
    runNext() {
      const handle = pending.shift();
      if (!handle) throw new Error('no timer pending');
      clock = handle.at;
      handle.cb();
    },
    /** Move the clock without firing anything: time passing while a tab is hidden. */
    advance(ms) { clock += ms; },
    setVisibility(next) {
      isHidden = next;
      for (const fn of [...(listeners.visibilitychange ?? [])]) fn({ type: 'visibilitychange' });
    },
    pendingMs: () => pending.map((h) => h.ms),
    listenerCount: (type) => (listeners[type] ?? []).length,
  };
  return env;
}

test('A-18: the now line repaints on a chain aligned to the minute, never setInterval', () => {
  // 12:00:30.000 — the first repaint must land 30 s later, on the boundary, not 60 s later.
  const env = fakeEnv({ at: 30_000 });
  const seen = [];
  const line = createNowLineController({ ...env, intervalMs: 60_000 });

  line.attach((ms) => seen.push(ms));
  assert.deepEqual(seen, [30_000], 'attach paints immediately');
  assert.deepEqual(env.pendingMs(), [30_000], 'the first wait is only until the next boundary');

  env.runNext();
  assert.deepEqual(seen, [30_000, 60_000], 'first boundary repaint');
  assert.deepEqual(env.pendingMs(), [60_000], 'from a boundary, the next wait is a whole minute');

  env.runNext();
  assert.equal(seen.length, 3, 'the chain keeps going');
  assert.equal(env.pendingMs().length, 1, 'and holds exactly one pending timeout');

  line.detach();
  assert.equal(env.pendingMs().length, 0, 'detach clears the pending timeout');
  assert.equal(env.listenerCount('visibilitychange'), 0, 'detach unhooks the document');
});

test('A-18: a hidden document leaves no timer pending and repositions nothing', () => {
  const env = fakeEnv({ at: 0, hidden: false });
  const seen = [];
  const line = createNowLineController({ ...env, intervalMs: 60_000 });
  line.attach((ms) => seen.push(ms));
  assert.equal(seen.length, 1);

  // The tab goes to the background: the pending timeout is dropped, not merely ignored.
  env.setVisibility(true);
  assert.deepEqual(env.pendingMs(), [], 'hidden document holds no timer');

  // Time passes; a backgrounded tab does no work.
  env.advance(5 * 60_000);
  assert.equal(seen.length, 1, 'nothing repaints while hidden');

  // On reveal the line lands correct immediately, and the chain restarts.
  env.setVisibility(false);
  assert.equal(seen.length, 2, 'reveal repositions at once');
  assert.equal(seen[1], 300_000, 'and uses the current time, not a stale one');
  assert.deepEqual(env.pendingMs(), [60_000]);

  line.detach();
});

test('the pause is a no-op when nothing is attached', () => {
  const env = fakeEnv({ at: 0 });
  const line = createNowLineController({ ...env, intervalMs: 60_000 });
  env.setVisibility(true);
  env.setVisibility(false);
  assert.deepEqual(env.pendingMs(), [], 'a detached controller schedules nothing on reveal');
  line.detach(); // must be safe before attach
});

/** A ResizeObserver we trigger by hand, so the width→class rule is testable without layout. */
function fakeResizeObserver() {
  const seen = [];
  class Observer {
    constructor(cb) { this.cb = cb; }
    observe(node) { seen.push(node); }
    disconnect() { this.disconnected = (this.disconnected ?? 0) + 1; }
  }
  return { Observer, seen };
}

test('A-20: narrow mode follows the host width, not the viewport (§5.6)', () => {
  const { Observer, seen } = fakeResizeObserver();
  const host = { clientWidth: 1000 };
  const reported = [];
  const narrow = createNarrowController(host, (on) => reported.push(on), { ResizeObserver: Observer });

  assert.deepEqual(seen, [host], 'the observer watches the host element itself');
  assert.equal(narrow.isNarrow(), false, 'a 1000 px host is wide');

  host.clientWidth = 500;
  narrow.measure();
  assert.equal(narrow.isNarrow(), true, 'the same host at 500 px is narrow');
  assert.deepEqual(reported, [true], 'the change is reported once');

  // A resize that does not cross the breakpoint must not report, or every resize re-renders.
  host.clientWidth = 400;
  narrow.measure();
  assert.deepEqual(reported, [true], 'still inside narrow: no second report');

  host.clientWidth = 1000;
  narrow.measure();
  assert.deepEqual(reported, [true, false]);
  assert.equal(narrow.isNarrow(), false);
});

test('the observer callback drives the same transition as measure()', () => {
  const { Observer } = fakeResizeObserver();
  const host = { clientWidth: 1000 };
  let cb = null;
  const reported = [];
  const narrow = createNarrowController(host, (on) => reported.push(on), {
    ResizeObserver: class extends Observer {
      constructor(fn) { super(fn); cb = fn; }
    },
  });

  host.clientWidth = 700; // below the 760 breakpoint
  cb([]);
  assert.deepEqual(reported, [true], 'a real resize notification flips narrow mode');
  assert.equal(narrow.isNarrow(), true);
  narrow.disconnect();
});

test('with no ResizeObserver (SSR) narrow mode still measures, and disconnect is safe', () => {
  const host = { clientWidth: 500 };
  const reported = [];
  const narrow = createNarrowController(host, (on) => reported.push(on), { ResizeObserver: null });
  assert.equal(narrow.isNarrow(), true, 'the first read of clientWidth is enough');
  host.clientWidth = 1200;
  assert.equal(narrow.measure(), false);
  assert.deepEqual(reported, [false]);
  narrow.disconnect(); // no observer to tear down
});

// ------------------------------------------------------------------------------------------------
// §6.2.1 editor breakpoint: the SAME observer reports the editor's 600px crossings, independently
// of the 760px narrow breakpoint. The real-browser round trip is scripts/smoke-browser.mjs check 18.
// ------------------------------------------------------------------------------------------------

/** One controller on a fake observer we fire by hand, with both callbacks recorded. */
function editorRig({ width = 1000, editorTarget = null, ...rest } = {}) {
  const host = { clientWidth: width };
  const observers = [];
  class Observer {
    constructor(cb) { this.cb = cb; this.observed = []; observers.push(this); }
    observe(node) { this.observed.push(node); }
    disconnect() { this.disconnected = (this.disconnected ?? 0) + 1; }
  }
  const narrowReports = [];
  const editorReports = [];
  const controller = createNarrowController(host, (on) => narrowReports.push(on), {
    ResizeObserver: Observer,
    onEditorChange: (compact) => editorReports.push(compact),
    ...(editorTarget ? { editorTarget } : {}),
    ...rest,
  });
  const resize = (w) => {
    host.clientWidth = w;
    if (editorTarget) editorTarget.clientWidth = w;
    observers[0].cb([]);
  };
  return { host, observers, controller, narrowReports, editorReports, resize };
}

test('§6.2.1: one observer reports 600px crossings independently of the 760px breakpoint', () => {
  const { observers, controller, narrowReports, editorReports, resize } = editorRig({ width: 1000 });
  assert.equal(observers.length, 1, 'still exactly one ResizeObserver');
  assert.equal(controller.isEditorCompact(), false);

  resize(700); // crosses 760 only
  assert.deepEqual(narrowReports, [true], 'the view breakpoint is crossed');
  assert.deepEqual(editorReports, [], 'the editor is still wide at 700px — no notification');

  resize(500); // crosses 600 only
  assert.deepEqual(narrowReports, [true], 'still narrow — no second view report, so no re-render');
  assert.deepEqual(editorReports, [true], 'the editor crossing is reported on its own');
  assert.equal(controller.isEditorCompact(), true);

  resize(560); // inside the compact band
  assert.deepEqual(editorReports, [true], 'a resize inside the band does not notify');

  resize(700); // back across 600 only
  assert.deepEqual(editorReports, [true, false]);
  assert.deepEqual(narrowReports, [true], '700 → 500 → 700 never touches the view breakpoint');

  resize(1200); // crosses 760 only, upwards
  assert.deepEqual(narrowReports, [true, false]);
  assert.deepEqual(editorReports, [true, false], 'a view-only crossing does not notify the editor');

  resize(400); // crosses both at once: each is reported exactly once
  assert.deepEqual(narrowReports, [true, false, true]);
  assert.deepEqual(editorReports, [true, false, true]);
});

test('§6.2.1: the boundary is 600 — 600px is wide, 599px compact', () => {
  const { editorReports, resize } = editorRig({ width: 600 });
  resize(599);
  assert.deepEqual(editorReports, [true]);
  resize(600);
  assert.deepEqual(editorReports, [true, false]);
});

test('§6.2.1: initialization reads the current width and does not notify', () => {
  const compactAtStart = editorRig({ width: 450 });
  assert.equal(compactAtStart.controller.isEditorCompact(), true, 'a 450px host starts compact');
  assert.deepEqual(compactAtStart.editorReports, [], 'construction reports nothing');
  // The observer's own initial notification (a real ResizeObserver always delivers one) at the
  // same width is not a crossing.
  compactAtStart.resize(450);
  assert.deepEqual(compactAtStart.editorReports, []);

  const unmeasured = editorRig({ width: 0 });
  assert.equal(unmeasured.controller.isEditorCompact(), false, 'an unmeasured host starts wide');
  unmeasured.resize(500);
  assert.deepEqual(unmeasured.editorReports, [true], 'the first real width below 600 is a crossing');
});

test('§6.2.1: a zero width is "not measured", never a crossing — the last verdict is kept', () => {
  const { controller, editorReports, narrowReports, resize } = editorRig({ width: 500 });
  resize(0); // the host went display:none (or the tab is hidden)
  assert.deepEqual(editorReports, [], 'hiding the host does not flip the editor to wide');
  assert.equal(controller.isEditorCompact(), true);
  resize(520); // shown again in the same band
  assert.deepEqual(editorReports, [], 'and showing it again in the same band is no crossing either');
  resize(0);
  resize(800); // shown again in the other band: that IS a crossing
  assert.deepEqual(editorReports, [false]);
  // The view breakpoint keeps its own A-80 rule (0 is not narrow), unchanged by this.
  assert.deepEqual(narrowReports, [false, true, false]);
});

test('§6.2.1: the editor width is read from editorTarget, not the host, when one is given', () => {
  // A host with 40px of padding: the host's clientWidth includes it, the component root (what the
  // sheet measures) does not. The trigger follows the root, so it agrees with sheet.remeasure().
  const root = { clientWidth: 620 };
  const { host, observers, editorReports } = editorRig({ width: 660, editorTarget: root });
  assert.deepEqual(observers[0].observed, [host], 'the one observer still watches the host');
  host.clientWidth = 630;
  root.clientWidth = 590;
  observers[0].cb([]);
  assert.deepEqual(editorReports, [true], 'host 630px, root 590px: the editor (root) crossed 600');
});

test('§6.2.1: measure() is the same check as the observer, for both breakpoints', () => {
  const host = { clientWidth: 1000 };
  const narrowReports = [];
  const editorReports = [];
  const controller = createNarrowController(host, (on) => narrowReports.push(on), {
    ResizeObserver: null,
    onEditorChange: (compact) => editorReports.push(compact),
  });
  host.clientWidth = 500;
  assert.equal(controller.measure(), true, 'measure() still returns the narrow verdict');
  assert.deepEqual(narrowReports, [true]);
  assert.deepEqual(editorReports, [true]);
  controller.disconnect();
});

test('§6.2.1: a throwing view re-render still delivers the editor crossing', () => {
  const host = { clientWidth: 1000 };
  let cb = null;
  const editorReports = [];
  createNarrowController(host, () => { throw new Error('render failed'); }, {
    ResizeObserver: class { constructor(fn) { cb = fn; } observe() {} disconnect() {} },
    onEditorChange: (compact) => editorReports.push(compact),
  });
  host.clientWidth = 400; // crosses both
  assert.throws(() => cb([]), /render failed/, 'the view error still surfaces');
  assert.deepEqual(editorReports, [true], 'the editor was told anyway');
});

test('§6.2.1: after disconnect no late notification reaches either callback', () => {
  const { observers, controller, editorReports, narrowReports, resize } = editorRig({ width: 1000 });
  controller.disconnect();
  assert.equal(observers[0].disconnected, 1, 'the observer is disconnected exactly once');
  resize(400); // a notification that was already queued, or a fake one
  assert.deepEqual(narrowReports, []);
  assert.deepEqual(editorReports, []);
  controller.disconnect(); // idempotent
  assert.equal(observers[0].disconnected, 1);
});

test('§6.2.1: without onEditorChange the controller behaves exactly as before', () => {
  const host = { clientWidth: 1000 };
  const reported = [];
  const controller = createNarrowController(host, (on) => reported.push(on), { ResizeObserver: null });
  host.clientWidth = 500;
  controller.measure();
  assert.deepEqual(reported, [true], 'only the view crossing');
  assert.equal(controller.isEditorCompact(), false, 'nothing tracked without a listener');
});

// ------------------------------------------------------------------------------------------------
// §6.5 notices: `role="status"` only mutates when the notice set changes. A live region announces
// what is inserted into it, so re-inserting an unchanged notice re-announces it on every render.
// ------------------------------------------------------------------------------------------------

/** A shell on the fake DOM, plus its notice region with every DOM write counted. */
function noticeShell() {
  globalThis.document = fakeDocument;
  const host = fakeDocument.createElement('div');
  const shell = createShell(host, {});
  const region = findOne(host, 'ntcal-notice');
  const writes = [];
  // The fake DOM has no insertBefore; this one has the real semantics (moves an attached node).
  region.insertBefore = function insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, node);
    return node;
  };
  for (const method of ['appendChild', 'removeChild', 'insertBefore']) {
    const original = region[method];
    region[method] = function spy(...args) { writes.push(method); return original.apply(this, args); };
  }
  const texts = () => region.children.map((n) => n.textContent);
  return { shell, region, writes, texts };
}

test('§6.5 setNotice with an unchanged set writes nothing and keeps the same nodes', () => {
  const { shell, region, writes, texts } = noticeShell();
  shell.setNotice(['A', 'B']);
  const nodes = [...region.children];
  writes.length = 0;

  shell.setNotice(['A', 'B']);
  shell.setNotice(['A', '', null, 'B']); // falsy lines were always dropped
  assert.deepEqual(writes, [], 'no DOM write for an unchanged set');
  assert.deepEqual(texts(), ['A', 'B']);
  region.children.forEach((n, i) => assert.equal(n, nodes[i], `line ${i} is the same instance`));
  assert.equal(region.hidden, false);
});

test('§6.5 setNotice inserts, removes and keeps order without re-creating surviving lines', () => {
  const { shell, region, texts } = noticeShell();
  shell.setNotice(['zone', 'hide']);
  const [zone, hide] = region.children;

  shell.setNotice(['zone', 'truncated', 'hide']); // a model notice lands between the two
  assert.deepEqual(texts(), ['zone', 'truncated', 'hide']);
  assert.equal(region.children[0], zone);
  assert.equal(region.children[2], hide);

  shell.setNotice(['zone', 'hide']);
  assert.deepEqual(texts(), ['zone', 'hide']);
  assert.equal(region.children[0], zone);
  assert.equal(region.children[1], hide);
});

test('§6.5 setNotice keeps repeated lines, and hides the region only when it is empty', () => {
  const { shell, region, writes, texts } = noticeShell();
  shell.setNotice([]);
  assert.equal(region.hidden, true);
  writes.length = 0;
  shell.setNotice([]);
  assert.deepEqual(writes, [], 'empty to empty is not a change');

  shell.setNotice(['⚠ truncated', '⚠ truncated']);
  assert.deepEqual(texts(), ['⚠ truncated', '⚠ truncated'], 'a repeated line is shown as often as it is passed');
  assert.equal(region.hidden, false);
  const [first] = region.children;
  shell.setNotice(['⚠ truncated']);
  assert.deepEqual(texts(), ['⚠ truncated']);
  assert.equal(region.children[0], first, 'the first copy survives');

  shell.setNotice([]);
  assert.equal(region.children.length, 0);
  assert.equal(region.hidden, true);
});

// ------------------------------------------------------------------------------------------------
// §6.6 status region: an identical repaint must not touch the DOM (a live region announces what is
// inserted into it — re-inserting the same words re-announces them), the Undo action keeps exactly
// one accessible label, and a same-words repaint still reaches the freshest onClick.
// ------------------------------------------------------------------------------------------------

/** A shell on the fake DOM with every DOM write on the status region counted. */
function statusShell() {
  globalThis.document = fakeDocument;
  const host = fakeDocument.createElement('div');
  const shell = createShell(host, {});
  const region = findOne(host, 'ntcal-status');
  const writes = [];
  for (const method of ['appendChild', 'removeChild']) {
    const original = region[method];
    region[method] = function spy(...args) { writes.push(method); return original.apply(this, args); };
  }
  // What a screen reader strings together: the region's non-hidden content (the buttons are
  // children, so their own text is the accessible label they announce).
  const announced = () => [...region.children]
    .filter((n) => n.getAttribute('aria-hidden') !== 'true')
    .map((n) => n.textContent).join('');
  return { shell, region, writes, announced };
}

test('§6.6 an identical setStatus repaint writes nothing and keeps the same nodes', () => {
  const { shell, region, writes } = statusShell();
  // The first paint with words lands; from then on the region mirrors `statusPaint`.
  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => {} });
  const nodes = [...region.children];
  writes.length = 0;

  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => {} });
  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => {} }); // a new closure each time
  assert.deepEqual(writes, [], 'no DOM write for an unchanged status');
  region.children.forEach((n, i) => assert.equal(n, nodes[i], `node ${i} is the same instance`));

  // The empty region the shell was created with is also a no-op repaint, not a rewrite.
  const fresh = statusShell();
  fresh.shell.setStatus('');
  assert.deepEqual(fresh.writes, [], 'empty to empty never touches the region');

  // Changed words DO repaint.
  shell.setStatus('Copied');
  assert.ok(writes.length > 0, 'a changed status repaints');
});

test('§6.6 an empty status leaves the live region childless but never hidden', () => {
  const { shell, region } = statusShell();
  // A `hidden` live region would not announce the next status reliably, and its line would open
  // and close under the pointer.
  const idle = () => {
    assert.equal(region.children.length, 0, 'no placeholder node');
    assert.ok(!region.hidden, 'the region stays rendered');
    assert.equal(region.getAttribute('aria-live'), 'polite');
  };
  idle();
  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => {} }, 1);
  assert.equal(findAll(region, 'ntcal-status-action').length, 1);
  shell.setStatus('', null, 1);
  idle();
});

test('§6.6 the "label — Undo" status reads Undo exactly once; the visible hint stays', () => {
  const { shell, region, announced } = statusShell();
  shell.setStatus('Saved — Undo', { label: 'Undo', onClick: () => {} });

  // Visible text is unchanged from what index.js asks for: the hint plus the button's label.
  assert.equal(region.textContent, 'Saved — UndoUndo');
  assert.match(region.textContent, /— Undo/);

  // Announced content: the trailing "— Undo" hint duplicates the adjacent button, so only the
  // button's own text is the accessible label — never "Saved — Undo Undo".
  const spoken = announced();
  assert.equal(spoken.split('Undo').length - 1, 1, `"Undo" is announced once: ${spoken}`);
  assert.match(spoken, /Saved/);
  const hint = region.children.find((n) => n.getAttribute('aria-hidden') === 'true');
  assert.ok(hint, 'the duplicated hint is marked aria-hidden');
  assert.equal(hint.textContent, ' — Undo', 'and stays visible with its separator');
});

test('§6.6 a same-words repaint keeps the nodes but reaches the newest onClick', () => {
  const { shell, region, writes } = statusShell();
  let hit = 'first';
  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => { hit = 'first'; } });
  const [button] = findAll(region, 'ntcal-status-action');
  writes.length = 0;

  shell.setStatus('Deleted — Undo', { label: 'Undo', onClick: () => { hit = 'second'; } });
  assert.deepEqual(writes, [], 'the retained button is not rebuilt');
  assert.equal(findAll(region, 'ntcal-status-action')[0], button, 'same instance');
  button.click();
  assert.equal(hit, 'second', 'the click reaches the newest handler, not the stale closure');
});

test('§6.6 multi-action states (conflict) are unaffected: no hint, all labels readable', () => {
  const { shell, region, announced } = statusShell();
  shell.setStatus('This note changed. Open it again before saving.', [
    { label: 'Copy my data', onClick: () => {} },
    { label: 'Reload', onClick: () => {} },
  ]);
  assert.equal(region.textContent, 'This note changed. Open it again before saving.Copy my dataReload');
  assert.equal(region.children.find((n) => n.getAttribute('aria-hidden') === 'true'), undefined,
    'nothing is hidden when no trailing hint duplicates a button');
  const spoken = announced();
  assert.deepEqual(findAll(region, 'ntcal-status-action').map((b) => b.textContent), ['Copy my data', 'Reload']);
  assert.equal(spoken.split('Reload').length - 1, 1);
});

test('§6.6 a new epoch re-announces identical words; a same-epoch repaint stays silent', () => {
  const { shell, region, writes, announced } = statusShell();
  shell.setStatus('Added 1 item from the ICS file — Undo', { label: 'Undo', onClick: () => {} }, 1);
  const nodes = [...region.children];
  writes.length = 0;

  // Ordinary repaint of the SAME event: silent, same nodes.
  shell.setStatus('Added 1 item from the ICS file — Undo', { label: 'Undo', onClick: () => {} }, 1);
  assert.deepEqual(writes, [], 'same event repainted: no DOM write');
  region.children.forEach((n, i) => assert.equal(n, nodes[i], `node ${i} is the same instance`));

  // A DISTINCT event that lands the same words (a second import): must re-render and re-announce.
  shell.setStatus('Added 1 item from the ICS file — Undo', { label: 'Undo', onClick: () => {} }, 2);
  assert.ok(writes.length > 0, 'a new epoch repaints even with identical words');
  region.children.forEach((n, i) => assert.notEqual(n, nodes[i], `node ${i} was re-inserted`));
  assert.equal(announced().split('Undo').length - 1, 1, 'the re-rendered region still reads Undo once');
});

});

describe("grid", async () => {
/**
 * grid.test.js — the keyboard and focus model (spec §6.4, §6.5).
 *
 * Two halves: the pure navigation function, which needs no DOM, and the binder against the fake
 * DOM. The binder is where the interesting rules live — roving tabindex, keys ignored while a sheet
 * is open, Enter creating vs opening, and the two-step delete.
 */


globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');
const { navigate, weekRowBounds, addMonthsClamped, createGridKeyboard } = await import('../../src/calloy/grid.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
  resetFocus();
});

function mountDoc(doc, options = {}) {
  const host = fakeDocument.createElement('div');
  host.clientWidth = 900;
  const commits = [];
  const cal = createCalendar(host, {
    data: doc,
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => commits.push(payload.doc),
    ...options,
  });
  mounted.push(cal);
  return { host, cal, commits };
}

const MONTH_CTX = { view: 'month', today: '2027-02-16', firstDayOfWeek: 1 };
const focusOf = (result) => result && result.type === 'focus' ? result : null;

// --- pure navigation --------------------------------------------------------

test('A-arrow: arrows move by day and by week row in the month view', () => {
  const state = { date: '2027-02-16', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 'ArrowRight' }, MONTH_CTX)).date, '2027-02-17');
  assert.equal(focusOf(navigate(state, { key: 'ArrowLeft' }, MONTH_CTX)).date, '2027-02-15');
  assert.equal(focusOf(navigate(state, { key: 'ArrowDown' }, MONTH_CTX)).date, '2027-02-23');
  assert.equal(focusOf(navigate(state, { key: 'ArrowUp' }, MONTH_CTX)).date, '2027-02-09');
});

test('Home and End land on the first and last day of the week row', () => {
  // 2027-02-16 is a Tuesday; Monday-first week is 15..21.
  const state = { date: '2027-02-16', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 'Home' }, MONTH_CTX)).date, '2027-02-15');
  assert.equal(focusOf(navigate(state, { key: 'End' }, MONTH_CTX)).date, '2027-02-21');
  assert.deepEqual(weekRowBounds('2027-02-16', 1), { first: '2027-02-15', last: '2027-02-21' });
});

test('PageDown clamps a short month instead of rolling over (spec §6.4)', () => {
  const state = { date: '2027-01-31', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 'PageDown' }, MONTH_CTX)).date, '2027-02-28');
  // Clamping is one-way (A-57): the 31st is not remembered, so stepping back from the clamped
  // 28th lands on the 28th, and a plain January-to-December step keeps its 31st.
  assert.equal(focusOf(navigate({ date: '2027-02-28', minute: 540 }, { key: 'PageUp' }, MONTH_CTX)).date, '2027-01-28');
  assert.equal(focusOf(navigate(state, { key: 'PageUp' }, MONTH_CTX)).date, '2026-12-31');
  assert.equal(addMonthsClamped('2027-02-28', 1), '2027-03-28');
});

test('t jumps to today and 1–4 switch views; Alt+arrow pages', () => {
  const state = { date: '2027-02-10', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 't' }, MONTH_CTX)).date, '2027-02-16');
  assert.deepEqual(navigate(state, { key: '2' }, MONTH_CTX), { type: 'action', action: 'view', view: 'week' });
  assert.deepEqual(navigate(state, { key: '4' }, MONTH_CTX), { type: 'action', action: 'view', view: 'agenda' });
  assert.deepEqual(navigate(state, { key: 'ArrowRight', altKey: true }, MONTH_CTX), { type: 'action', action: 'page', dir: 1 });
});

test('week view arrows move across columns and by one slot vertically', () => {
  const ctx = { view: 'week', today: '2027-02-16', firstDayOfWeek: 1, slotMinutes: 15 };
  const state = { date: '2027-02-16', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 'ArrowRight' }, ctx)).date, '2027-02-17');
  assert.equal(focusOf(navigate(state, { key: 'ArrowDown' }, ctx)).minute, 555);
  assert.equal(focusOf(navigate(state, { key: 'ArrowUp' }, ctx)).minute, 525);
  assert.equal(focusOf(navigate(state, { key: 'PageDown' }, ctx)).date, '2027-02-23');
});

test('agenda arrows move between rows, and unclaimed keys return null', () => {
  const ctx = { view: 'agenda', today: '2027-02-16' };
  const state = { date: '2027-02-16', minute: 540 };
  assert.equal(focusOf(navigate(state, { key: 'ArrowRight' }, ctx)).date, '2027-02-17');
  assert.equal(focusOf(navigate(state, { key: 'ArrowDown' }, ctx)).date, '2027-02-17');
  // Typing letters does nothing — no single-key shortcuts (§6.4).
  assert.equal(navigate(state, { key: 'a' }, ctx), null);
  assert.equal(navigate(state, { key: 'x' }, ctx), null);
});

// --- roving tabindex --------------------------------------------------------

test('exactly one day cell is tabbable, and it is the focused date', () => {
  const { host } = mountDoc(docWithLocal());
  const cells = findAll(host, 'ntcal-cell');
  const tabbable = cells.filter((c) => c.getAttribute('tabindex') === '0');
  assert.equal(tabbable.length, 1, 'one roving tab stop');
  assert.equal(tabbable[0].dataset.ntcalDate, '2027-02-16');
});

test('ArrowRight moves focus and the tab stop together', () => {
  const { host } = mountDoc(docWithLocal());
  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.keydown('ArrowRight');

  assert.equal(getActiveElement()?.dataset.ntcalDate, '2027-02-17', 'focus moved');
  const tabbable = findAll(host, 'ntcal-cell').filter((c) => c.getAttribute('tabindex') === '0');
  assert.equal(tabbable.length, 1);
  assert.equal(tabbable[0].dataset.ntcalDate, '2027-02-17');
});

test('arrowing past the edge of the month navigates to the next month', () => {
  const { host, cal } = mountDoc(docWithLocal());
  // Feb 2027 is exactly four Monday-first weeks, so 2027-02-28 is the last cell.
  const last = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-28');
  last.keydown('ArrowRight');
  assert.match(cal.getView().range.start, /^2027-03-01/, 'the view followed the focus');
});

// --- Enter, Space, Delete ---------------------------------------------------

test('Enter on a day cell opens the create sheet for that day (A-10)', () => {
  const { host } = mountDoc(docWithLocal());
  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.keydown('Enter');

  const dialog = findOne(host, 'ntcal-sheet');
  assert.ok(dialog, 'the sheet is open');
  assert.equal(findOne(host, 'ntcal-sheet-title').textContent, 'New event');
  const start = findAll(host, 'ntcal-input').find((i) => i.getAttribute('aria-label') === 'Start date');
  assert.equal(start.value, '2027-02-16', 'seeded with the focused day');
});

test('Enter on an item opens its edit sheet; Space on a task toggles done', async () => {
  const doc = docWithLocal({
    tasks: [{ id: 'task-1', title: 'Problem set 4', dueDate: '2027-02-16' }],
  });
  const { host, commits } = mountDoc(doc);
  const chip = findAll(host, 'ntcal-chip').find((c) => c.dataset.kind === 'task');
  assert.ok(chip, 'the task chip rendered');

  chip.focus();
  chip.keydown(' ');
  // onCommit is coalesced per tick (§8.3), so the commit lands in a microtask.
  await Promise.resolve();
  assert.equal(commits.length, 1, 'Space committed a toggle');
  assert.equal(JSON.parse(commits[0]).tasks[0].done, true);

  // The commit re-rendered the view; focus must come back to the same item (§6.4).
  const restored = getActiveElement();
  assert.ok(restored && restored.dataset.occKey === chip.dataset.occKey, 'focus returned to the item');

  restored.keydown('Enter');
  assert.equal(findOne(host, 'ntcal-sheet-title').textContent, 'Edit task');
});

test('Delete needs two presses, then removes the item (spec §6.2)', async () => {
  const doc = docWithLocal({
    events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
  });
  const { host, commits } = mountDoc(doc);
  const chip = findAll(host, 'ntcal-chip').find((c) => c.dataset.occKey?.startsWith('evt-1@'));
  assert.ok(chip);

  chip.keydown('Delete');
  await Promise.resolve();
  assert.equal(commits.length, 0, 'the first press only arms the delete');
  assert.match(findOne(host, 'ntcal-status').textContent, /again/i);

  chip.keydown('Delete');
  await Promise.resolve();
  assert.equal(commits.length, 1, 'the second press deletes');
  assert.equal(JSON.parse(commits[0]).events.length, 0);
});

// --- Escape and the sheet barrier ------------------------------------------

test('Escape closes the sheet and returns focus to the item (focus invariant)', () => {
  const doc = docWithLocal({
    events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
  });
  const { host } = mountDoc(doc);
  const chip = findAll(host, 'ntcal-chip').find((c) => c.dataset.occKey?.startsWith('evt-1@'));
  chip.click();
  assert.ok(findOne(host, 'ntcal-sheet'), 'opened');

  findOne(host, 'ntcal-sheet').keydown('Escape');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'closed');
  assert.equal(getActiveElement(), chip, 'focus returned to the item');
});

test('the grid ignores keys while a sheet is open (spec §6.4)', () => {
  const doc = docWithLocal({
    events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
  });
  const { host } = mountDoc(doc);
  const chip = findAll(host, 'ntcal-chip').find((c) => c.dataset.occKey?.startsWith('evt-1@'));
  chip.click();
  // §6.2 mobile focus: opening an EXISTING item focuses the dialog itself (tabindex="-1"),
  // never a text input — so the dialog is the anchor for "focus is in the sheet" below.
  const dialog = findOne(host, 'ntcal-sheet');
  assert.equal(getActiveElement(), dialog, 'the sheet took focus, on the dialog itself');
  assert.equal(dialog.getAttribute('tabindex'), '-1');

  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.keydown('ArrowRight');
  assert.equal(getActiveElement(), dialog, 'focus stayed on the dialog — the grid ignored the key');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet is still open');
});

test('a read-only calendar ignores the mutating keys (spec 8.1)', async () => {
  const doc = docWithLocal({
    tasks: [{ id: 'task-1', title: 'Problem set 4', dueDate: '2027-02-16' }],
  });
  const { host, commits } = mountDoc(doc, { readOnly: true });

  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.keydown('Enter');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'Enter does not open the create sheet');

  const chip = findAll(host, 'ntcal-chip').find((c) => c.dataset.kind === 'task');
  assert.ok(chip, 'the task chip rendered');
  chip.focus();
  chip.keydown(' ');
  chip.keydown('Delete');
  await Promise.resolve();
  assert.equal(commits.length, 0, 'neither Space nor Delete commits');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'and neither opens a sheet');
  assert.match(findOne(host, 'ntcal-status').textContent, /read-only/i, 'the user is told why');
});

test('pressing 2 switches to the week view', () => {
  const { host } = mountDoc(docWithLocal());
  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.keydown('2');
  assert.ok(findOne(host, 'ntcal-tg'), 'the time grid rendered');
});

// --- A-5 elapsed header -----------------------------------------------------

test('A-5: a fold event shows its elapsed duration, not the wall-clock span', () => {
  const doc = docWithLocal({
    events: [{ id: 'evt-fold', title: 'Late shift', start: '2027-11-07T00:30', end: '2027-11-07T02:30' }],
  });
  const { host } = mountDoc(doc, { view: 'week', date: '2027-11-07' });
  const label = findAll(host, 'ntcal-event-time').map((n) => n.textContent).join(' | ');
  assert.match(label, /12:30am–2:30am \(3 hours\)/, label);
});

test('A-5: an ordinary event carries no elapsed note', () => {
  const doc = docWithLocal({
    events: [{ id: 'evt-1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15' }],
  });
  const { host } = mountDoc(doc, { view: 'week', date: '2027-02-16' });
  const label = findAll(host, 'ntcal-event-time').map((n) => n.textContent).join(' | ');
  assert.match(label, /9am–10:15am/);
  assert.doesNotMatch(label, /hours|minutes/);
});

// --- binder: Ctrl/Cmd, Space-on-event, nested controls (A-80, §6.4, §11.6) ------------------
//
// These drive createGridKeyboard directly over a hand-built fake-DOM subtree (a month cell with a
// task chip and an event chip, plus an Agenda-style row whose `⋯` button is a nested control) so
// the recorded `actions` prove exactly which key path fired. Each test states the pre-fix failure.

function makeBinder() {
  const root = fakeDocument.createElement('div');

  const cell = fakeDocument.createElement('div');
  cell.dataset.ntcalDate = '2027-02-16';
  cell.setAttribute('tabindex', '-1');
  root.appendChild(cell);

  const task = fakeDocument.createElement('button');
  task.dataset.occKey = 'task-1@2027-02-16';
  task.dataset.itemId = 'task-1';
  task.dataset.kind = 'task';
  cell.appendChild(task);

  const event = fakeDocument.createElement('button');
  event.dataset.occKey = 'evt-1@2027-02-16T09:00';
  event.dataset.itemId = 'evt-1';
  event.dataset.kind = 'event';
  cell.appendChild(event);

  // The Agenda row: the `<li>` owns the occurrence, the `⋯` button is a nested control.
  const row = fakeDocument.createElement('li');
  row.dataset.occKey = 'evt-2@2027-02-17T09:00';
  row.dataset.itemId = 'evt-2';
  row.dataset.kind = 'event';
  const overflow = fakeDocument.createElement('button');
  overflow.className = 'ntcal-agenda-overflow';
  row.appendChild(overflow);
  root.appendChild(row);

  const calls = [];
  const record = (name) => (...args) => calls.push({ name, args });
  const actions = {
    open: record('open'), toggleDone: record('toggleDone'), remove: record('remove'),
    create: record('create'), escape: record('escape'), setView: record('setView'),
    page: record('page'), navigateTo: record('navigateTo'),
  };
  let state = { date: '2027-02-16', minute: 540 };
  const kb = createGridKeyboard({
    root,
    getState: () => state,
    setState: (next) => { state = next; },
    getContext: () => ({ view: 'month', today: '2027-02-16', firstDayOfWeek: 1 }),
    actions,
    isBlocked: () => false,
  });
  return { root, cell, task, event, row, overflow, calls, kb, state: () => state };
}

// Kills D3a: without the guard, Ctrl/Cmd+2 fires setView('week') and Ctrl/Cmd+ArrowRight moves
// focus — silently hijacking the browser's tab-switch and other shortcuts (§6.4, A-80).
test('A-80: Ctrl/Cmd-modified keys are never hijacked by the grid', () => {
  const g = makeBinder();
  g.cell.keydown('2', { ctrlKey: true });
  g.cell.keydown('t', { metaKey: true });
  g.cell.keydown('ArrowRight', { ctrlKey: true });
  g.cell.keydown('ArrowDown', { metaKey: true });
  assert.deepEqual(g.calls, [], 'no grid action fired for any modified key');
  assert.equal(g.state().date, '2027-02-16', 'focus did not move');

  // Control: the same keys without a modifier still work.
  g.cell.keydown('2');
  assert.deepEqual(g.calls.map((c) => c.name), ['setView'], 'an unmodified 2 still switches views');
});

// Kills D3b: Space on an event currently reaches actions.toggleDone, whose toggleTaskDone throws
// INVALID_DOCUMENT. Space must toggle only a task, and on an event be a true no-op that still
// prevents the page scroll (§6.4, A-80).
test('A-80: Space toggles a task but is a no-op on an event', () => {
  const g = makeBinder();

  assert.equal(g.task.keydown(' '), false, 'a task Space is prevented (so the page does not scroll)');
  assert.deepEqual(g.calls.map((c) => c.name), ['toggleDone'], 'a task Space toggles done');

  g.calls.length = 0;
  assert.equal(g.event.keydown(' '), false, 'an event Space is also prevented');
  assert.deepEqual(g.calls, [], 'but an event Space fires no action (no throw, no toggle)');

  // Enter on either kind still opens the sheet.
  g.calls.length = 0;
  g.event.keydown('Enter');
  g.task.keydown('Enter');
  assert.deepEqual(g.calls.map((c) => c.name), ['open', 'open'], 'Enter opens events and tasks');
});

// Kills D3c: the `⋯` button is a child of the row that carries data-occ-key, so Enter/Space used
// to reach the grid's open action and preventDefault blocked the control's native activation.
test('A-80: Enter/Space on a nested row control activates it natively', () => {
  const g = makeBinder();
  let activated = 0;
  g.overflow.addEventListener('click', () => { activated += 1; });

  assert.equal(g.overflow.keydown('Enter'), true, 'Enter is not prevented on the nested control');
  assert.equal(g.overflow.keydown(' '), true, 'Space is not prevented on the nested control');
  assert.deepEqual(g.calls, [], 'the grid fired no action for the nested control');

  // Native activation: a browser fires click on Enter/Space for a button; simulate that click.
  g.overflow.click();
  assert.equal(activated, 1, 'the control’s own click listener ran');

  // The occurrence owner element itself is still the grid's to handle.
  g.task.keydown('Enter');
  assert.deepEqual(g.calls.map((c) => c.name), ['open'], 'Enter on the owner opens the sheet');
});

});

describe("sidebar", async () => {
/**
 * sidebar.test.js — the wide-mode shell additions: the sidebar component (mini-month, category
 * visibility, "+ New event"), the toolbar's collapse toggle and the hours-lock button.
 *
 * The contract these tests pin: the sidebar owns no calendar state. Context goes IN via
 * setContext(), actions go OUT via handler callbacks, and browsing the mini-month (‹ ›) must not
 * touch the main calendar — only picking a day may.
 */


// dom.js's `el` reads the document global, like a browser would (render.test.js does the same).
globalThis.document = fakeDocument;

const CATEGORIES = [
  { id: 'work', name: 'Work', color: 'pine' },
  { id: 'home', name: 'Home', color: 'amber' },
  { id: 'uncategorized', name: 'Uncategorized', color: 'uncategorized' },
];

function host() {
  return fakeDocument.createElement('div');
}

/** A shell with a sidebar wired through `handlers.sidebar`, and its host for DOM queries. */
function shellWithSidebar(handlers = {}, opts = {}) {
  const calls = [];
  const h = host();
  const sidebar = createSidebar({
    onPickDate: (d) => calls.push(['pick', d]),
    onToggleCategory: (id) => calls.push(['toggle', id]),
    onNewEvent: () => calls.push(['new']),
    ...handlers,
  }, { firstDayOfWeek: 0, today: '2026-07-15', ...opts });
  const shell = createShell(h, { setView: () => calls.push(['view']), ...handlers, sidebar });
  return { shell, sidebar, calls, h };
}

// ------------------------------------------------------------------------------------------------

test('shell without a sidebar keeps the old single-column layout', () => {
  const h = host();
  const shell = createShell(h, {});
  assert.equal(findOne(h, 'ntcal-sidebar'), null);
  // No frame wrapper without a sidebar: root's direct children are exactly the four they were
  // before the shell frame existed (the title lives inside the toolbar now), and nothing crashes
  // on a missing sidebar: the collapse/lock/narrow paths are all guarded.
  assert.equal(findOne(h, 'ntcal-shellframe'), null);
  assert.deepEqual(
    h.children[0].children.map((n) => n.className.split(' ')[0]),
    ['ntcal-toolbar', 'ntcal-notice', 'ntcal-status', 'ntcal-view'],
  );
  assert.ok(findOne(h, 'ntcal-sidebartoggle'));
  shell.setSidebarCollapsed(true);
  shell.setHoursLock(true, true);
  shell.setNarrow(true);
  shell.destroy();
});

test('the sidebar lands beside the main column, before it, inside the frame', () => {
  const { shell, sidebar, h } = shellWithSidebar();
  const frame = findOne(h, 'ntcal-shellframe');
  assert.equal(frame.children[0], sidebar.root);
  assert.equal(frame.children[1].classList.contains('ntcal-maincol'), true);
  shell.destroy();
});

test('toolbar toggle collapses the sidebar and mirrors aria-expanded/label', () => {
  const { shell, h } = shellWithSidebar();
  const toggle = findOne(h, 'ntcal-sidebartoggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-label'), 'Hide sidebar');

  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.getAttribute('aria-label'), 'Show sidebar');
  assert.equal(findOne(h, 'ntcal').classList.contains('ntcal--sidebar-collapsed'), true);

  // The sidebar agrees: its inner column is hidden.
  const inner = findOne(sidebarRoot(h), 'ntcal-sidebar-inner');
  assert.equal(inner.hidden, true);

  shell.setSidebarCollapsed(false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(inner.hidden, false);
  shell.destroy();
});

function sidebarRoot(h) {
  return findOne(h, 'ntcal-shellframe').children[0];
}

test('setContext drives selection, today and the week highlight', () => {
  const { sidebar } = shellWithSidebar();
  sidebar.setContext({
    date: '2026-07-15',
    weekRange: { start: '2026-07-12', end: '2026-07-18' },
    today: '2026-07-15',
    categories: CATEGORIES,
    hiddenCategoryIds: [],
  });

  const days = findAll(sidebar.root, 'ntcal-mini-day');
  const selected = days.filter((d) => d.classList.contains('ntcal-mini-day--selected'));
  assert.equal(selected.length, 1);
  assert.equal(selected[0].dataset.date, '2026-07-15');
  assert.equal(selected[0].getAttribute('aria-current'), 'date');

  const today = days.filter((d) => d.classList.contains('ntcal-mini-day--today'));
  assert.equal(today.length, 1);
  assert.equal(today[0].dataset.date, '2026-07-15');

  const week = days.filter((d) => d.classList.contains('ntcal-mini-day--week'));
  assert.equal(week.length, 7); // Sun 12 – Sat 18

  // The title names the anchored month.
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'July 2026');
});

test('browsing the mini-month is local: no pick, no main-calendar move', () => {
  const { sidebar, calls } = shellWithSidebar();
  sidebar.setContext({ date: '2026-07-15', today: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });

  findOne(sidebar.root, 'ntcal-mini-next').click();
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');
  assert.deepEqual(calls, []); // nothing left the component

  findOne(sidebar.root, 'ntcal-mini-prev').click();
  findOne(sidebar.root, 'ntcal-mini-prev').click();
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'June 2026');
  assert.deepEqual(calls, []);
});

test('picking a day fires onPickDate once and anchors the mini-month there', () => {
  const { sidebar, calls } = shellWithSidebar();
  sidebar.setContext({ date: '2026-07-15', today: '2026-07-15', categories: [], hiddenCategoryIds: [] });

  // Browse to August, then pick Aug 3 — the mini-month must follow the pick into August.
  findOne(sidebar.root, 'ntcal-mini-next').click();
  const aug3 = findAll(sidebar.root, 'ntcal-mini-day').find((d) => d.dataset.date === '2026-08-03');
  aug3.click();

  assert.deepEqual(calls, [['pick', '2026-08-03']]);
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');
  const selected = findAll(sidebar.root, 'ntcal-mini-day').filter((d) => d.classList.contains('ntcal-mini-day--selected'));
  assert.deepEqual(selected.map((d) => d.dataset.date), ['2026-08-03']);
});

test('category rows: one checkbox per category, checkbox keyed by palette, state from hidden ids', () => {
  const { sidebar } = shellWithSidebar();
  sidebar.setContext({
    date: '2026-07-15',
    categories: CATEGORIES,
    hiddenCategoryIds: ['home'],
  });

  const rows = findAll(sidebar.root, 'ntcal-cat-row');
  assert.equal(rows.length, 3);
  const checks = findAll(sidebar.root, 'ntcal-cat-check');
  assert.deepEqual(checks.map((c) => c.checked), [true, false, true]);
  // The redundant swatch is gone: the colour rides on the checkbox's data-color, which its
  // accent-color paints (sidebar.css).
  assert.equal(findAll(sidebar.root, 'ntcal-cat-swatch').length, 0);
  assert.deepEqual(checks.map((c) => c.dataset.color), ['pine', 'amber', 'uncategorized']);
});

test('toggling a category fires onToggleCategory with its id; no handler means disabled boxes', () => {
  const { sidebar, calls } = shellWithSidebar();
  sidebar.setContext({ date: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });
  const home = findAll(sidebar.root, 'ntcal-cat-check')[1];
  home.checked = false; // the user unchecks
  home.dispatchEvent({ type: 'change' });
  assert.deepEqual(calls, [['toggle', 'home']]);

  // Without the handler the boxes are inert, not throwing.
  const inert = createSidebar({}, {});
  inert.setContext({ date: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });
  const check = findAll(inert.root, 'ntcal-cat-check')[0];
  check.dispatchEvent({ type: 'change' }); // must not throw
  assert.notEqual(check.getAttribute('disabled'), null);
});

test('"+ New event" fires onNewEvent once per press', () => {
  const { sidebar, calls } = shellWithSidebar();
  const btn = findOne(sidebar.root, 'ntcal-sidebar-new');
  btn.click();
  btn.click();
  assert.deepEqual(calls, [['new'], ['new']]);
});

test('shell.setViewActive reaches the sidebar; setNarrow hides it', () => {
  const { shell, sidebar } = shellWithSidebar();
  shell.setViewActive('week');
  assert.equal(sidebar.getView(), 'week');

  shell.setNarrow(true);
  assert.equal(sidebar.root.classList.contains('ntcal--narrow'), true);
  assert.equal(findOne(sidebar.root, 'ntcal-sidebar-inner').hidden, true);
  shell.setNarrow(false);
  assert.equal(findOne(sidebar.root, 'ntcal-sidebar-inner').hidden, false);
});

test('responsive fit: below the breakpoint the sidebar collapses unless the user pinned it', () => {
  const { shell, h } = shellWithSidebar();
  const root = findOne(h, 'ntcal');
  const inner = findOne(sidebarRoot(h), 'ntcal-sidebar-inner');
  const toggle = findOne(h, 'ntcal-sidebartoggle');

  // Default (fit): wide enough, sidebar visible.
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), false);

  // Cross below the breakpoint with no user choice yet: effective collapse follows the fit.
  shell.setSidebarFit(false);
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(inner.hidden, true);

  // The user opens it despite the fit: their choice pins, and a further fit flip respects it.
  toggle.click();
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), false);
  shell.setSidebarFit(false); // still unfitted — pinning must survive
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), false);
  shell.setSidebarFit(true);
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), false);

  // Host-driven collapse also pins (like the toggle does).
  shell.setSidebarCollapsed(true);
  shell.setSidebarFit(true);
  assert.equal(root.classList.contains('ntcal--sidebar-collapsed'), true);

  // Narrow mode forces the effective collapse for an unpinned user, and back out releases it.
  const second = shellWithSidebar();
  second.shell.setNarrow(true);
  assert.equal(findOne(second.h, 'ntcal').classList.contains('ntcal--sidebar-collapsed'), true);
  second.shell.setNarrow(false);
  assert.equal(findOne(second.h, 'ntcal').classList.contains('ntcal--sidebar-collapsed'), false);
});

test('revealDate snaps a browsed-away mini-month back (the Today seam)', () => {
  const { shell, sidebar } = shellWithSidebar();
  sidebar.setContext({ date: '2026-07-15', today: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });
  findOne(sidebar.root, 'ntcal-mini-next').click();
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');

  // The controller's Today handler pushes the jumped-to date through the shell's forwarder.
  shell.revealDate('2026-07-15');
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'July 2026');
  const sel = findAll(sidebar.root, 'ntcal-mini-day').filter((d) => d.classList.contains('ntcal-mini-day--selected'));
  assert.deepEqual(sel.map((d) => d.dataset.date), ['2026-07-15']);

  // Without a sidebar it is a no-op, not a crash.
  shell.destroy();
  shell.revealDate('2026-07-15');
});

test('hours-lock button: hidden until setHoursLock says otherwise, then pressed state + callback', () => {
  const h = host();
  const calls = [];
  const shell = createShell(h, { toggleHoursLock: () => calls.push('lock') });
  const lock = findOne(h, 'ntcal-lockbtn');

  assert.equal(lock.hidden, true); // Month/Agenda default: invisible
  assert.equal(lock.getAttribute('aria-pressed'), 'false');

  shell.setHoursLock(true, false);
  assert.equal(lock.hidden, false);
  lock.click();
  assert.deepEqual(calls, ['lock']);

  shell.setHoursLock(true, true);
  assert.equal(lock.getAttribute('aria-pressed'), 'true');
  assert.equal(lock.classList.contains('ntcal-btn--active'), true);

  shell.setHoursLock(false, false); // back to Month/Agenda
  assert.equal(lock.hidden, true);
  assert.equal(lock.getAttribute('aria-pressed'), 'false');
  shell.destroy();
});

test('the shell forwards setView to the sidebar through the view menu option pick', () => {
  const h = host();
  const calls = [];
  const sidebar = createSidebar({ onPickDate: (d) => calls.push(['pick', d]) }, { today: '2026-07-15' });
  // The real host round-trips: option pick -> handlers.setView -> controller -> shell.setViewActive.
  let shell;
  shell = createShell(h, { setView: (v) => { calls.push(['view', v]); shell.setViewActive(v); }, sidebar });

  const opt = findAll(h, 'ntcal-viewopt').find((o) => o.dataset.view === 'agenda');
  opt.click();
  assert.deepEqual(calls, [['view', 'agenda']]);
  assert.equal(sidebar.getView(), 'agenda');
});
test('browsing the mini-month survives context pushes that still land in view', () => {
  const { sidebar } = shellWithSidebar();
  const base = { date: '2026-07-15', weekRange: { start: '2026-07-12', end: '2026-07-18' }, today: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] };
  sidebar.setContext(base);

  // Browse into August, then the controller pushes the *same* date again: the browsed month stays.
  findOne(sidebar.root, 'ntcal-mini-next').click();
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');
  sidebar.setContext(base);
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');

  // A pushed date *inside* the browsed month keeps the anchor too (selection moves, month does not).
  sidebar.setContext({ ...base, date: '2026-08-20' });
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'August 2026');
  const sel = findAll(sidebar.root, 'ntcal-mini-day').filter((d) => d.classList.contains('ntcal-mini-day--selected'));
  assert.deepEqual(sel.map((d) => d.dataset.date), ['2026-08-20']);

  // Only a date outside the browsed month re-anchors it.
  sidebar.setContext({ ...base, date: '2026-09-05' });
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'September 2026');
});

test('mini-month context pushes do not rebuild the day buttons: focus and nodes survive', () => {
  const { sidebar } = shellWithSidebar();
  sidebar.setContext({ date: '2026-07-15', today: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });

  const before = findAll(sidebar.root, 'ntcal-mini-day');
  const day15 = before.find((d) => d.dataset.date === '2026-07-15');
  day15.focus();
  resetFocus();
  day15.focus();

  // Same month pushed again: same node objects, focus untouched.
  sidebar.setContext({ date: '2026-07-15', today: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: ['home'] });
  const after = findAll(sidebar.root, 'ntcal-mini-day').find((d) => d.dataset.date === '2026-07-15');
  assert.equal(after, day15, 'the day buttons are repainted in place, not rebuilt');
  assert.equal(getActiveElement(), day15);

  // Category rows survive too: same ids means in-place update, focused checkbox stays focused.
  const check = findAll(sidebar.root, 'ntcal-cat-check')[1];
  check.focus();
  sidebar.setContext({ date: '2026-07-15', categories: CATEGORIES, hiddenCategoryIds: [] });
  const check2 = findAll(sidebar.root, 'ntcal-cat-check')[1];
  assert.equal(check2, check, 'checkbox nodes are kept when the category ids are unchanged');
  assert.equal(check.checked, true);
  assert.equal(getActiveElement(), check);
});

test('weekday header names come from a real seed week and follow fdow and locale', () => {
  const { sidebar } = shellWithSidebar();
  const abbrs = () => {
    const table = findAll(sidebar.root, 'ntcal-minigrid')[0];
    // The header is valid table semantics: <thead> first, then <tbody>.
    assert.equal(table.children[0].tagName, 'THEAD');
    assert.equal(table.children[1].tagName, 'TBODY');
    const headRow = table.children[0].children[0]; // the header <tr>, inside the thead
    return headRow.children.map((th) => th.getAttribute('abbr'));
  };
  // Built Sunday-first (fdow 0): the header must start at Sunday — 2024-01-01 was a Monday.
  sidebar.setContext({ date: '2026-07-15' });
  assert.deepEqual(abbrs(), ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);

  // Monday-first context: header starts at Monday.
  sidebar.setContext({ firstDayOfWeek: 1 });
  assert.deepEqual(abbrs().slice(0, 2), ['Monday', 'Tuesday']);
  assert.equal(abbrs()[6], 'Sunday');

  // A locale push rebuilds the names (and the month title) in that locale.
  sidebar.setContext({ locale: 'de' });
  assert.deepEqual(abbrs().slice(0, 2), ['Montag', 'Dienstag']);
  assert.equal(findOne(sidebar.root, 'ntcal-mini-title').textContent, 'Juli 2026');
});

test('"+ New event" is a disabled native button without onNewEvent, live with it', () => {
  const inert = createSidebar({}, {});
  assert.notEqual(findOne(inert.root, 'ntcal-sidebar-new').getAttribute('disabled'), null);
  inert.destroy();

  const { sidebar } = shellWithSidebar();
  assert.equal(findOne(sidebar.root, 'ntcal-sidebar-new').getAttribute('disabled'), null);
});

test('wide toolbar: segmented view control syncs both directions; heading lives in the toolbar', () => {
  const h = host();
  const calls = [];
  let shell;
  shell = createShell(h, { setView: (v) => { calls.push(v); shell.setViewActive(v); } });

  const seg = findAll(h, 'ntcal-viewseg-btn');
  assert.deepEqual(seg.map((b) => b.dataset.view), ['month', 'week', 'day', 'agenda']);
  assert.deepEqual(seg.map((b) => b.getAttribute('aria-pressed')), ['true', 'false', 'false', 'false']);

  // Pick "day" and complete the host round-trip: the segment lights up, the old menu option agrees.
  seg[2].click();
  assert.deepEqual(calls, ['day']);
  assert.deepEqual(seg.map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'true', 'false']);
  assert.equal(seg[2].classList.contains('ntcal-btn--active'), true);
  const opt = findAll(h, 'ntcal-viewopt').find((o) => o.dataset.view === 'day');
  assert.equal(opt.getAttribute('aria-checked'), 'true');

  // Host-driven change keeps the segments in sync too.
  shell.setViewActive('agenda');
  assert.deepEqual(seg.map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true']);
  assert.deepEqual(seg.map((b) => b.classList.contains('ntcal-btn--active')), [false, false, false, true]);

  // The date heading is a toolbar child, not a root-level row beneath it.
  const toolbar = findOne(h, 'ntcal-toolbar');
  assert.ok(toolbar.children.some((n) => n.classList.contains('ntcal-title')), 'heading inside the toolbar');
  assert.equal(h.children[0].children.some((n) => n.classList.contains('ntcal-title')), false);

  // Gear still opens its menu and still offers Hide completed.
  const gear = findOne(h, 'ntcal-gearbtn');
  gear.click();
  assert.ok(findOne(h, 'ntcal-hidecompleted'), 'Hide completed survives in the gear menu');
  shell.destroy();
});

});

describe("swipe", async () => {
/**
 * swipe.test.js — Day-view touch swipe navigation (previous / next day).
 *
 * Unit tests over the fake DOM: the gesture is dispatched as touch events on the view
 * container, exactly the way a browser would bubble them from a finger on the grid.
 * They prove the deliberate-gesture threshold, the day-only scope, the untouched
 * vertical/mouse/control paths, and the teardown cleanup.
 */


globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* the test already destroyed it */ }
  }
});

function mount(options = {}) {
  const host = fakeDocument.createElement('div');
  if (typeof options.width === 'number') host.clientWidth = options.width;
  else host.clientWidth = 1200; // wide enough: Day view, not narrow mode
  const navigations = [];
  const cal = createCalendar(host, {
    data: fixtureText('semester-2027'),
    zone: 'America/New_York',
    date: '2027-02-16',
    ...options,
    onNavigate: (intent) => { navigations.push(intent); options.onNavigate?.(intent); },
  });
  mounted.push(cal);
  return { host, cal, navigations };
}

const touch = (id, x, y) => ({ identifier: id, clientX: x, clientY: y });

/** Dispatch a full touchstart → touchmove* → touchend (or touchcancel) sequence. */
function swipe(viewEl, { x0, y0, x1, y1, id = 1, steps = 3, cancel = false, extraTouches = [] }) {
  viewEl.dispatchEvent({ type: 'touchstart', touches: [touch(id, x0, y0), ...extraTouches], target: viewEl });
  for (let s = 1; s <= steps; s++) {
    const x = x0 + ((x1 - x0) * s) / steps;
    const y = y0 + ((y1 - y0) * s) / steps;
    viewEl.dispatchEvent({ type: 'touchmove', touches: [touch(id, x, y)], target: viewEl });
  }
  viewEl.dispatchEvent({
    type: cancel ? 'touchcancel' : 'touchend',
    changedTouches: cancel ? [] : [touch(id, x1, y1)],
    touches: [],
    target: viewEl,
  });
}

const dayView = (host) => findOne(host, 'ntcal-view');

test('a deliberate left swipe in Day view moves to the next day', () => {
  const { host, cal, navigations } = mount({ view: 'day' });
  assert.equal(cal.getView().date, '2027-02-16');
  swipe(dayView(host), { x0: 600, y0: 300, x1: 480, y1: 310 }); // 120px left, ~flat
  assert.equal(cal.getView().date, '2027-02-17');
  assert.deepEqual(navigations, [{ intent: 'range-change' }], 'the shared navigation path reports onNavigate');
});

test('a deliberate right swipe in Day view moves to the previous day', () => {
  const { host, cal } = mount({ view: 'day' });
  swipe(dayView(host), { x0: 480, y0: 300, x1: 620, y1: 290 }); // 140px right
  assert.equal(cal.getView().date, '2027-02-15');
});

test('the gesture works when it starts on an element inside the view (bubbling)', () => {
  const { host, cal } = mount({ view: 'day' });
  const inner = findAll(dayView(host), 'ntcal-timegrid')[0] ?? dayView(host).children[0];
  assert.ok(inner, 'the day grid rendered something to touch');
  inner.dispatchEvent({ type: 'touchstart', touches: [touch(1, 600, 300)], target: inner });
  inner.dispatchEvent({ type: 'touchend', changedTouches: [touch(1, 480, 300)], touches: [], target: inner });
  assert.equal(cal.getView().date, '2027-02-17');
});

test('a horizontal drag below the deliberate threshold does not navigate', () => {
  const { host, cal, navigations } = mount({ view: 'day' });
  swipe(dayView(host), { x0: 600, y0: 300, x1: 560, y1: 302 }); // 40px < 48px
  assert.equal(cal.getView().date, '2027-02-16');
  assert.deepEqual(navigations, []);
});

test('a mostly vertical drag (scrolling) does not navigate', () => {
  const { host, cal } = mount({ view: 'day' });
  swipe(dayView(host), { x0: 600, y0: 600, x1: 520, y1: 200 }); // dx 80 vs dy 400: vertical wins
  assert.equal(cal.getView().date, '2027-02-16');
});

test('touchmove is never prevented: the grid keeps native scrolling', () => {
  const { host, cal } = mount({ view: 'day' });
  const viewEl = dayView(host);
  viewEl.dispatchEvent({ type: 'touchstart', touches: [touch(1, 600, 600)], target: viewEl });
  const move = viewEl.dispatchEvent({ type: 'touchmove', touches: [touch(1, 600, 300)], target: viewEl });
  assert.equal(move, true, 'touchmove was not preventDefault()ed — vertical scroll belongs to the browser');
  viewEl.dispatchEvent({ type: 'touchend', changedTouches: [touch(1, 600, 300)], touches: [], target: viewEl });
  assert.equal(cal.getView().date, '2027-02-16', 'a vertical-only gesture navigates nowhere');
});

test('a second finger (pinch) cancels the tracked swipe', () => {
  const { host, cal } = mount({ view: 'day' });
  const viewEl = dayView(host);
  viewEl.dispatchEvent({ type: 'touchstart', touches: [touch(1, 600, 300)], target: viewEl });
  // Second finger lands: the component drops the tracked touch, so the later touchend is inert.
  viewEl.dispatchEvent({ type: 'touchstart', touches: [touch(1, 600, 300), touch(2, 300, 300)], target: viewEl });
  viewEl.dispatchEvent({ type: 'touchend', changedTouches: [touch(1, 400, 300)], touches: [], target: viewEl });
  assert.equal(cal.getView().date, '2027-02-16');
});

test('touchcancel does not navigate', () => {
  const { host, cal } = mount({ view: 'day' });
  swipe(dayView(host), { x0: 600, y0: 300, x1: 450, y1: 300, cancel: true });
  assert.equal(cal.getView().date, '2027-02-16');
});

test('swipes are ignored outside Day view', () => {
  for (const view of ['month', 'week', 'agenda']) {
    const { host, cal } = mount({ view });
    const before = cal.getView().date;
    swipe(dayView(host), { x0: 600, y0: 300, x1: 400, y1: 300 });
    assert.equal(cal.getView().date, before, `${view} view ignored the swipe`);
  }
});

test('the trailing click after a swipe is swallowed; an ordinary click is not', () => {
  const { host, cal } = mount({ view: 'day' });
  const viewEl = dayView(host);
  // Ordinary click passes through untouched.
  const plain = viewEl.dispatchEvent({ type: 'click', target: viewEl });
  assert.equal(plain, true);
  // Swipe, then the click that would open the item under the finger is swallowed.
  swipe(viewEl, { x0: 600, y0: 300, x1: 460, y1: 300 });
  const after = viewEl.dispatchEvent({ type: 'click', target: viewEl });
  assert.equal(after, false, 'the trailing click was preventDefault()ed');
  assert.equal(cal.getView().date, '2027-02-17');
});

test('the accessible day arrows still exist and navigate the same path', () => {
  const { host, cal } = mount({ view: 'day' });
  const arrows = findAll(host, 'ntcal-dayarrows');
  assert.equal(arrows.length, 1, 'the day-arrow group is still rendered');
  const [prev, next] = arrows[0].children;
  assert.equal(prev.getAttribute('aria-label'), 'Previous day');
  assert.equal(next.getAttribute('aria-label'), 'Next day');
  next.click();
  assert.equal(cal.getView().date, '2027-02-17');
  prev.click();
  assert.equal(cal.getView().date, '2027-02-16');
  // A swipe keeps working afterwards and lands on the same path.
  swipe(dayView(host), { x0: 600, y0: 300, x1: 470, y1: 300 });
  assert.equal(cal.getView().date, '2027-02-17');
});

test('destroy() removes every swipe listener; gestures afterwards are inert', () => {
  const { host, cal } = mount({ view: 'day' });
  const viewEl = dayView(host);
  assert.ok(viewEl.listeners.get('touchstart')?.length > 0, 'touchstart listener attached');
  assert.ok(viewEl.listeners.get('touchend')?.length > 0, 'touchend listener attached');
  assert.ok(viewEl.listeners.get('touchcancel')?.length > 0, 'touchcancel listener attached');
  assert.ok(viewEl.listeners.get('click')?.length > 0, 'click guard attached');
  cal.destroy();
  assert.equal(viewEl.listeners.get('touchstart')?.length ?? 0, 0, 'touchstart removed');
  assert.equal(viewEl.listeners.get('touchend')?.length ?? 0, 0, 'touchend removed');
  assert.equal(viewEl.listeners.get('touchcancel')?.length ?? 0, 0, 'touchcancel removed');
  assert.equal(viewEl.listeners.get('click')?.length ?? 0, 0, 'click guard removed');
  // Dispatching anyway must not throw (the instance is destroyed) nor navigate anything.
  assert.doesNotThrow(() => {
    swipe(viewEl, { x0: 600, y0: 300, x1: 400, y1: 300 });
  });
});
});
