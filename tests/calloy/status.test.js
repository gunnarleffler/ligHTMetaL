/** Consolidated CALloy tests: status.test.js, undo.test.js */
import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { fakeDocument, findAll, findOne } from "./fake-dom.js";
import { docWith, docWithLocal, timedEvent } from "./helpers.js";
import { todayInZone, zoneLabel } from "../../src/calloy/dates.js";

describe("status", async () => {
/**
 * status.test.js — the status line and the host contract around it (spec §6.6, §8.3, A-53, A-54).
 *
 * The component never talks to a server. It hands the host a document and hears back either
 * nothing, a promise, or a rejection; the host can also tell it "saving", "saved" or "conflict".
 * These tests pin that conversation, including the A-53 conflict path where the host's stored
 * document has moved on without us.
 */

globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');
const { normalize, serialize, parseDocument } = await import('../../src/calloy/doc.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already gone */ }
  }
});

const canonical = (doc) => serialize(normalize(doc, [], { zone: 'America/New_York' }));
const baseDoc = () => docWithLocal({
  events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
});

function mount(overrides = {}) {
  const host = fakeDocument.createElement('div');
  const commits = [];
  const statuses = [];
  const cal = createCalendar(host, {
    data: baseDoc(),
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
    onStatus: (s) => statuses.push(s.state),
    ...overrides,
  });
  mounted.push(cal);
  return { host, cal, commits, statuses };
}

const statusText = (host) => findOne(host, 'ntcal-status').textContent;
const actionLabels = (host) => findAll(host, 'ntcal-status-action').map((b) => b.textContent);
/** Every queued commit, promise reaction and clipboard answer has run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

// --- A-53: the host's document moved on -------------------------------------

test('A-53: a differing host document raises a conflict and suppresses onCommit', async () => {
  const hostText = canonical(docWithLocal({
    events: [{ id: 'evt-9', title: 'From another tab', start: '2027-02-18T09:00', end: '2027-02-18T10:00' }],
  }));
  const { host, cal, commits, statuses } = mount({ getData: () => hostText });

  cal.setSetting('hideCompleted', true);
  await Promise.resolve();

  assert.equal(commits.length, 0, 'onCommit is suppressed while the conflict stands');
  assert.match(statusText(host), /This note changed/);
  assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload']);
  assert.equal(JSON.parse(cal.getData()).settings.hideCompleted, true, 'the local edit still applied');
  assert.ok(statuses.includes('conflict'), 'the host is told about the conflict');
});

/** Run `body` with `clipboard` as navigator.clipboard, then put the real navigator back. */
async function withClipboard(clipboard, body) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
  try { await body(); } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
}

/** A calendar whose first edit met a foreign host document; `copy()` presses Copy my data. */
async function mountInConflict() {
  const hostText = canonical(docWithLocal({ events: [] }));
  const mounted = mount({ getData: () => hostText });
  mounted.cal.setSetting('hideCompleted', true);
  await settled();
  assert.match(statusText(mounted.host), /This note changed/);
  return {
    ...mounted,
    hostText,
    copy: async () => { findAll(mounted.host, 'ntcal-status-action')[0].click(); await settled(); },
  };
}

test('A-53: Copy my data copies the unsaved local document, and Reload stays on offer', async () => {
  let copied = null;
  await withClipboard({ writeText: async (text) => { copied = text; } }, async () => {
    const { host, cal, hostText, copy } = await mountInConflict();
    assert.equal(cal.isDirty(), true, 'the suppressed edit is unsaved work');
    await copy();

    assert.equal(copied, cal.getData(), 'what Reload would discard is what the user keeps');
    assert.equal(JSON.parse(copied).settings.hideCompleted, true, 'the unsaved edit is in it');
    assert.notEqual(copied, hostText);
    assert.match(statusText(host), /^Copied/);
    assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload'], 'the conflict still has to be resolved');
  });
});

test('A-53: Copy my data says so when nothing reached the clipboard', async () => {
  const broken = {
    'a denied permission': { writeText: () => Promise.reject(new Error('NotAllowedError')) },
    'a throwing clipboard': { writeText: () => { throw new Error('blocked'); } },
    'no clipboard at all': undefined,
  };
  for (const [name, clipboard] of Object.entries(broken)) {
    await withClipboard(clipboard, async () => {
      const { host, cal, copy } = await mountInConflict();
      const before = cal.getData();
      await copy();
      assert.match(statusText(host), /^Could not copy/, name);
      assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload'], `${name}: the user can try again`);
      assert.equal(cal.getData(), before, `${name}: the local edits are still there`);
    });
  }
});

test('A-53: Copied is not claimed while the clipboard write is still undecided', async () => {
  let allow;
  await withClipboard({ writeText: () => new Promise((resolve) => { allow = resolve; }) }, async () => {
    const { host, copy } = await mountInConflict();
    await copy();
    assert.doesNotMatch(statusText(host), /Copied/);
    allow();
    await settled();
    assert.match(statusText(host), /^Copied/);
  });
});

test('A-53: Reload adopts the host text and clears the conflict', async () => {
  const hostText = canonical(docWithLocal({ events: [] }));
  const { host, cal, commits } = mount({ getData: () => hostText });

  cal.setSetting('hideCompleted', true);
  await Promise.resolve();
  findAll(host, 'ntcal-status-action')[1].click();

  assert.equal(cal.getData(), hostText, 'the host document replaced the local one');
  assert.equal(statusText(host), '', 'nothing left to report');
  assert.equal(commits.length, 0, 'reloading is not a user commit');

  // Editing works again afterwards, and the commit is no longer suppressed.
  cal.setSetting('hideCompleted', true);
  await Promise.resolve();
  assert.equal(commits.length, 1);
});

// --- A-54: the host's save failed -------------------------------------------

test('A-54: a rejected commit offers Retry and keeps the local change', async () => {
  let attempts = 0;
  const { host, cal } = mount({
    onCommit: () => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error('save failed')) : Promise.resolve();
    },
  });

  cal.setSetting('firstDayOfWeek', 0);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(attempts, 1);
  assert.match(statusText(host), /Not saved — try again/);
  assert.deepEqual(actionLabels(host), ['Retry']);
  assert.equal(JSON.parse(cal.getData()).settings.firstDayOfWeek, 0, 'nothing rolled back');

  findAll(host, 'ntcal-status-action')[0].click();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(attempts, 2, 'Retry re-fires the same document');
  assert.equal(statusText(host), '', 'nothing left to report');
});

// --- saves that overlap, fail or land out of order ---------------------------

/**
 * A host whose store changes only when a save LANDS, as a server's does. Every onCommit returns a
 * promise the test settles by hand: `saves[i].land()` stores the text and resolves, `fail()`
 * stores nothing and rejects, `swallow()` stores nothing and resolves, so saves can overlap and
 * cross. The component reads the store through getData().
 */
function mountSlow(overrides = {}) {
  const store = { text: JSON.stringify(baseDoc()) }; // raw, as hosts keep it (§2.3)
  const saves = [];
  const mounted = mount({
    getData: () => store.text,
    onCommit: ({ doc }) => new Promise((resolve, reject) => {
      saves.push({
        doc,
        land: () => { store.text = doc; resolve(); return settled(); },
        fail: () => { reject(new Error('save failed')); return settled(); },
        swallow: () => { resolve(); return settled(); }, // stored nothing, and says nothing
      });
    }),
    ...overrides,
  });
  const edit = (key, value) => { mounted.cal.setSetting(key, value); return settled(); };
  const retry = () => { findAll(mounted.host, 'ntcal-status-action')[0].click(); return settled(); };
  return { ...mounted, store, saves, edit, retry };
}
/** A commit that adds event `i`: every call yields a new, distinct document text. */
const addEvent = (cal, i) => cal.importIcs([
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN', 'BEGIN:VEVENT', `UID:u${i}@example.test`, `SUMMARY:Edit ${i}`,
  'DTSTART:20270302T090000Z', 'DTEND:20270302T100000Z', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n'), { commit: true });
const foreignText = () => canonical(docWithLocal({
  events: [{ id: 'evt-9', title: 'From another tab', start: '2027-02-18T09:00', end: '2027-02-18T10:00' }],
}));

test('an edit after a failed save is sent: the host still holding the old text is not a conflict', async () => {
  const { host, cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await saves[0].fail();
  assert.match(statusText(host), /Not saved/);

  cal.setSetting('hideCompleted', true);
  assert.equal(cal.isDirty(), true, 'a new edit does not make the failed one saved');
  await settled();
  assert.equal(saves.length, 2, 'the next edit goes out');
  assert.equal(saves[1].doc, cal.getData(), 'carrying both edits');
  assert.ok(!statuses.includes('conflict'));
  assert.deepEqual(actionLabels(host), [], 'a save is running, so there is nothing to retry yet');

  await saves[1].land();
  assert.equal(cal.isDirty(), false);
  assert.doesNotMatch(statusText(host), /Not saved|Unsaved/);
});

test('an edit made while a save is pending is sent too, and stays unsaved until it lands', async () => {
  const { cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  cal.setSetting('hideCompleted', true);
  assert.equal(cal.isDirty(), true, 'nothing is confirmed yet');
  await settled();
  assert.equal(saves.length, 2);
  assert.ok(!statuses.includes('conflict'));

  await saves[0].land();
  assert.equal(cal.isDirty(), true, 'only the first edit is stored');
  await saves[1].land();
  assert.equal(cal.isDirty(), false);
});

test('undoing a failed edit sends the original text back out instead of reporting a conflict', async () => {
  const { host, cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await saves[0].fail();
  await edit('firstDayOfWeek', 1);
  assert.equal(saves.length, 2);
  assert.ok(!statuses.includes('conflict'));

  // The same text as a save that failed is not "already sent".
  await saves[1].fail();
  cal.setSetting('firstDayOfWeek', 1);
  await settled();
  assert.equal(saves.length, 3, 'a repeated commit of unsaved text is tried again');
  assert.deepEqual(actionLabels(host), []);
});

test('a real foreign change is still a conflict behind a pending save, a failed save and Retry', async () => {
  for (const when of ['pending', 'failed', 'retry']) {
    const { host, cal, saves, store, edit, retry } = mountSlow();
    await edit('firstDayOfWeek', 0);
    if (when !== 'pending') await saves[0].fail();
    store.text = foreignText();

    if (when === 'retry') await retry();
    else await edit('hideCompleted', true);
    assert.equal(saves.length, 1, `${when}: the foreign text is not overwritten`);
    assert.match(statusText(host), /This note changed/, when);
    assert.equal(cal.isDirty(), true, `${when}: the local edits are unsaved`);
  }
});

test('once a save is confirmed, the host going back to the text before it is a conflict', async () => {
  const { host, saves, store, edit } = mountSlow();
  const before = store.text;
  await edit('firstDayOfWeek', 0);
  await saves[0].land();
  store.text = before;
  await edit('hideCompleted', true);
  assert.equal(saves.length, 1);
  assert.match(statusText(host), /This note changed/);
});

test('out of order: an older save landing never vouches for a newer one that failed', async () => {
  const { host, cal, saves, edit, retry } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('hideCompleted', true);
  await saves[1].fail();
  await saves[0].land();
  assert.equal(cal.isDirty(), true);
  assert.match(statusText(host), /Not saved — try again/);

  await retry();
  assert.equal(saves.length, 3, 'the host holding the older of our texts is not a conflict');
  assert.equal(saves[2].doc, cal.getData());
  await saves[2].land();
  assert.equal(cal.isDirty(), false);
});

test('out of order: an older save failing after the newer one landed is not an error', async () => {
  const { host, cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('dayStartHour', 9);
  await saves[1].land();
  assert.equal(cal.isDirty(), false, 'the newest text is complete, so it covers the older save');
  await saves[0].fail();
  assert.equal(cal.isDirty(), false);
  assert.equal(statusText(host), '');
  assert.ok(!statuses.includes('error'));
});

test('out of order: an older save that lands on top of the newer one is reported, and Retry repairs it', async () => {
  const { host, cal, saves, store, edit, retry } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('hideCompleted', true);
  await saves[1].land();
  await saves[0].land();
  assert.equal(store.text, saves[0].doc, 'the host is back on the older text');
  assert.equal(cal.isDirty(), true);
  assert.match(statusText(host), /Not saved — try again/);

  await retry();
  await saves[2].land();
  assert.equal(store.text, cal.getData());
  assert.equal(cal.isDirty(), false);
});

test('a save still in flight may land after the host moved past it; its text is not a conflict', async () => {
  const { cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('hideCompleted', true);
  await saves[1].land();
  await edit('dayStartHour', 9); // the host holds saves[1] here, with saves[0] still running
  await saves[2].fail();
  await saves[0].land();
  await edit('dayStartHour', 10);
  assert.equal(saves.length, 4);
  assert.equal(saves[3].doc, cal.getData());
  assert.ok(!statuses.includes('conflict'));
});

test('a held-back edit stays unsaved when an earlier save reports "saved"', async () => {
  let stored = canonical(baseDoc());
  const { host, cal, commits } = mount({
    getData: () => stored,
    onCommit: ({ doc }) => { commits.push(doc); stored = doc; },
  });
  cal.setSetting('firstDayOfWeek', 0);
  await settled();
  stored = foreignText();
  cal.setSetting('hideCompleted', true);
  await settled();
  assert.equal(commits.length, 1, 'the second edit met a conflict');

  cal.onStatus('saved');
  assert.equal(cal.isDirty(), true);
  assert.match(statusText(host), /This note changed/, 'Saved would be false: that edit was never sent');
  assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload']);
});

test('a host error with nothing edited does not make the calendar dirty', () => {
  const { host, cal } = mount();
  cal.onStatus('error');
  assert.match(statusText(host), /Not saved/);
  assert.equal(cal.isDirty(), false);
  cal.onStatus('idle');
  assert.equal(statusText(host), '');
});

test('a save of a replaced document says nothing about the new one', async () => {
  for (const outcome of ['land', 'fail']) {
    const reloaded = mountSlow();
    const before = reloaded.store.text;
    await reloaded.edit('firstDayOfWeek', 0);
    reloaded.cal.setDocument(before);
    await reloaded.saves[0][outcome]();
    assert.equal(reloaded.cal.isDirty(), false, `${outcome}: the loaded document has no edits`);
    assert.equal(statusText(reloaded.host), '', outcome);
    reloaded.store.text = before;
    await reloaded.edit('firstDayOfWeek', 0);
    assert.equal(reloaded.saves.length, 2, `${outcome}: making the same edit again is a new save`);

    const { host, cal, saves, store, edit } = mountSlow();
    await edit('firstDayOfWeek', 0);
    store.text = foreignText();
    cal.setDocument(store.text);
    await edit('dayStartHour', 9);
    await saves[0][outcome]();
    assert.equal(cal.isDirty(), true, `${outcome}: the new document's own save is still pending`);
    assert.doesNotMatch(statusText(host), /Not saved/, outcome);
  }
});

test('a save that threw stops being reported once a later one is accepted', async () => {
  let broken = true;
  const { host, cal, commits } = mount({
    onCommit: ({ doc }) => { if (broken) throw new Error('save failed'); commits.push(doc); },
  });
  cal.setSetting('firstDayOfWeek', 0);
  await settled();
  assert.match(statusText(host), /Not saved/);
  assert.equal(cal.isDirty(), true);

  broken = false;
  cal.setSetting('dayStartHour', 9);
  await settled();
  assert.deepEqual(commits, [cal.getData()]);
  assert.equal(cal.isDirty(), false);
  assert.equal(statusText(host), '');
});

test('an async host that reports the refusal itself is believed, however its promise settles', async () => {
  for (const reported of ['error', 'conflict']) {
    for (const rejects of [false, true]) {
      const { host, cal } = mount({
        onCommit: async () => {
          cal.onStatus('saving');
          await null;
          cal.onStatus(reported);
          if (rejects) throw new Error('refused');
        },
      });
      cal.setSetting('firstDayOfWeek', 0);
      await settled();
      const name = `${reported}, promise ${rejects ? 'rejected' : 'resolved'}`;
      assert.equal(cal.isDirty(), true, name);
      assert.deepEqual(actionLabels(host), reported === 'error' ? ['Retry'] : ['Copy my data', 'Reload'], name);
    }
  }
});

test('a host that only mirrors the text can report its own later save failing, then landing', async () => {
  const { host, cal } = mount();
  cal.setSetting('firstDayOfWeek', 0);
  await settled();
  assert.equal(cal.isDirty(), false, 'accepted (§8.3)');

  cal.onStatus('saving');
  cal.onStatus('error');
  assert.equal(cal.isDirty(), true, 'Not saved and clean cannot both be true');
  assert.match(statusText(host), /Not saved/);

  cal.onStatus('saving');
  cal.onStatus('saved');
  assert.equal(cal.isDirty(), false);
  assert.match(statusText(host), /^Saved /);
});

test('an older save reporting "saved" does not hide that the newest one failed', async () => {
  const { host, cal, saves, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('dayStartHour', 9);
  await saves[1].fail();
  cal.onStatus('saved'); // the host's own line for saves[0], just before that promise settles
  assert.equal(cal.isDirty(), true, 'the newest edit is still unsaved');
  assert.deepEqual(actionLabels(host), ['Retry']);
});

test('a save that never settles does not silence the host: a later error and "saved" both count', async () => {
  const { host, cal, saves, edit } = mountSlow();
  await edit('firstDayOfWeek', 0); // saves[0] hangs
  await edit('dayStartHour', 9);
  cal.onStatus('saving');
  await saves[1].land();
  cal.onStatus('saved');
  assert.match(statusText(host), /^Saved /, 'not stuck on Saving…');

  cal.onStatus('error');
  assert.equal(cal.isDirty(), true);
  await settled();
  assert.equal(cal.isDirty(), true, 'and it stands');
  assert.deepEqual(actionLabels(host), ['Retry']);

  // The host retries by itself and says so: "saved" now answers that "saving", not saves[0].
  cal.onStatus('saving');
  cal.onStatus('saved');
  assert.equal(cal.isDirty(), false);
  assert.match(statusText(host), /^Saved /);

  cal.onStatus('error');
  await settled();
  await saves[0].fail();
  assert.equal(cal.isDirty(), true, 'an old save settling later does not explain an error away');
});

test('an error the host reports for an older save does not stick to the newest one', async () => {
  for (const newestLands of ['before', 'after']) {
    for (const how of ['fail', 'swallow']) { // reject after reporting, or resolve regardless
      const name = `${how}, newest lands ${newestLands}`;
      const { host, cal, saves, edit } = mountSlow();
      await edit('firstDayOfWeek', 0);
      await edit('dayStartHour', 9);
      if (newestLands === 'before') await saves[1].land();
      cal.onStatus('error');
      await saves[0][how]();
      assert.doesNotMatch(statusText(host), /Not saved/, name);
      assert.equal(cal.isDirty(), newestLands === 'after', `${name}: dirty only while the newest is pending`);
      if (newestLands === 'after') await saves[1].land();
      assert.equal(cal.isDirty(), false, name);
      assert.equal(statusText(host), '', name);
    }
  }
});

test('an error that may be the newest save\'s own is never explained away', async () => {
  // A host that queues settles every waiting promise together after one failed write.
  const queue = mountSlow();
  await queue.edit('firstDayOfWeek', 0);
  await queue.edit('dayStartHour', 9);
  queue.cal.onStatus('error');
  queue.saves[0].swallow();
  queue.saves[1].swallow();
  await settled();
  assert.equal(queue.cal.isDirty(), true);
  assert.deepEqual(actionLabels(queue.host), ['Retry']);

  // The newest save reports, takes its time to settle, and an older one lands in between.
  const slowToSettle = mountSlow();
  await slowToSettle.edit('firstDayOfWeek', 0);
  await slowToSettle.edit('dayStartHour', 9);
  slowToSettle.cal.onStatus('error');
  await settled();
  slowToSettle.cal.onStatus('saved'); // saves[0]
  await slowToSettle.saves[0].land();
  await slowToSettle.saves[1].swallow();
  assert.equal(slowToSettle.cal.isDirty(), true);
  assert.deepEqual(actionLabels(slowToSettle.host), ['Retry']);
});

test('texts of failed saves are not kept without bound, and the text the host holds is never dropped', async () => {
  const { cal, saves, store, statuses, edit } = mountSlow();
  for (let i = 0; i < 60; i += 1) {
    addEvent(cal, i);
    await settled();
    await saves.at(-1).fail();
  }
  assert.equal(saves.length, 60, 'the host never moved, so no edit met a conflict');
  assert.ok(!statuses.includes('conflict'));

  // A foreign text is compared by value with every text still remembered: count those.
  store.text = foreignText();
  const { parse } = JSON;
  let parsed = 0;
  JSON.parse = (...args) => { parsed += 1; return parse(...args); };
  try { await edit('firstDayOfWeek', 0); } finally { JSON.parse = parse; }
  assert.equal(saves.length, 60, 'the foreign text is still a conflict');
  assert.ok(parsed > 0 && parsed <= 2 * 12, `compared against a bounded set (${parsed} parses)`);
});

test('with more saves pending than settled texts are kept, any of them may still land', async () => {
  const { cal, saves, statuses, store } = mountSlow();
  for (let i = 0; i < 13; i += 1) { addEvent(cal, i); await settled(); }
  assert.equal(saves.length, 13, 'thirteen saves pending at once');

  await saves[0].land(); // the oldest
  addEvent(cal, 100);
  await settled();
  assert.equal(saves.length, 14, 'the host holding the oldest pending text is not a conflict');
  await saves[6].land(); // one from the middle
  addEvent(cal, 101);
  await settled();
  assert.equal(saves.length, 15);
  assert.ok(!statuses.includes('conflict'));

  for (const pending of saves) if (pending !== saves[0] && pending !== saves[6]) await pending.land();
  assert.equal(store.text, cal.getData());
  assert.equal(cal.isDirty(), false);
});

test('"saved" reported before the save\'s promise settles waits for the promise', async () => {
  for (const outcome of ['land', 'fail']) {
    const { host, cal, saves, edit } = mountSlow();
    await edit('firstDayOfWeek', 0);
    cal.onStatus('saving');
    cal.onStatus('saved');
    assert.doesNotMatch(statusText(host), /Saved/, `${outcome}: the promise has not confirmed it`);
    assert.equal(cal.isDirty(), true);
    await saves[0][outcome]();
    assert.match(statusText(host), outcome === 'land' ? /^Saved / : /Not saved/, outcome);
  }
});

test('"saved" does not cover an edit that has not been handed over yet', async () => {
  const { host, cal, commits } = mount();
  cal.setSetting('firstDayOfWeek', 0);
  cal.onStatus('saved'); // about the text before this edit
  assert.doesNotMatch(statusText(host), /Saved/);
  await settled();
  assert.equal(commits.length, 1);
  assert.doesNotMatch(statusText(host), /Saved/, 'it has been handed over, not saved');
});

// --- conflicts the host declares, and how it resolves them -------------------

test('an edit made while a host-declared conflict stands is unsaved work', async () => {
  for (const order of ['conflict first', 'edit first']) {
    const { host, cal, commits } = mount();
    if (order === 'conflict first') {
      cal.notifyConflict();
      assert.equal(cal.isDirty(), false, 'nothing was edited yet');
    }
    cal.setSetting('firstDayOfWeek', 0);
    if (order === 'edit first') cal.notifyConflict();
    else assert.equal(cal.isDirty(), true, 'at once: the edit is going nowhere');
    await settled();
    assert.equal(cal.isDirty(), true, order);
    assert.equal(commits.length, 0, `${order}: onCommit is suppressed`);

    // The host resolves it our way: it stores the local version and says so.
    const kept = cal.getData();
    cal.onStatus('saved');
    assert.equal(cal.isDirty(), false, order);
    await settled();
    assert.equal(commits.length, 0, `${order}: the host stored it itself`);
    cal.setSetting('dayStartHour', 9);
    await settled();
    assert.equal(commits.length, 1, `${order}: editing goes on`);
    assert.notEqual(commits[0], kept);
  }
});

test('without getData, idle does not release edits a conflict refused: the conflict and Copy my data stay', async () => {
  for (const refused of ['held edit', 'sent save']) {
    const { host, cal, commits } = mount();
    if (refused === 'held edit') {
      cal.notifyConflict();
      cal.setSetting('firstDayOfWeek', 0);
    } else {
      cal.setSetting('firstDayOfWeek', 0);
      await settled();
      cal.notifyConflict(); // its save came back 409
    }
    await settled();
    const before = commits.length;

    cal.onStatus('idle');
    await settled();
    assert.equal(commits.length, before, `${refused}: nothing is handed over unchecked`);
    assert.match(statusText(host), /This note changed/, refused);
    assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload'], refused);
    assert.equal(cal.isDirty(), true, refused);

    // Neither another edit, nor a bare "saved", nor Retry after a host error sends it.
    cal.setSetting('dayStartHour', 9);
    await settled();
    if (refused === 'held edit') cal.onStatus('saved');
    cal.onStatus('error');
    findAll(host, 'ntcal-status-action')[0].click();
    await settled();
    assert.equal(commits.length, before, `${refused}: still nothing`);
    assert.match(statusText(host), /This note changed/, refused);

    // Loading the host's text is the way out, and editing works again afterwards.
    cal.setDocument(baseDoc());
    assert.equal(cal.isDirty(), false);
    cal.setSetting('hideCompleted', true);
    await settled();
    assert.equal(commits.length, before + 1, refused);
  }
});

test('with getData, idle rechecks the note: held edits go out only once it is ours again', async () => {
  const { host, cal, commits, store } = await mountHeld({ readable: true });
  cal.onStatus('idle');
  await settled();
  assert.equal(commits.length, 0, 'getData still shows the other text');
  assert.match(statusText(host), /This note changed/);
  assert.equal(cal.isDirty(), true);

  store.text = canonical(baseDoc()); // back on the text these edits were made from
  cal.onStatus('idle');
  await settled();
  assert.deepEqual(commits, [cal.getData()]);
  assert.equal(cal.isDirty(), false);
});

/** A host that stores what it is given, and whose store someone else has just changed. */
async function mountHeld({ readable }) {
  const store = { text: canonical(baseDoc()) };
  const mounted = mount({
    ...(readable ? { getData: () => store.text } : {}),
    onCommit: ({ doc }) => { mounted.commits.push(doc); store.text = doc; },
  });
  store.text = foreignText();
  if (!readable) mounted.cal.notifyConflict(); // it learned of the change from a 409
  mounted.cal.setSetting('firstDayOfWeek', 0);
  await settled();
  assert.match(statusText(mounted.host), /This note changed/);
  assert.equal(mounted.commits.length, 0);
  return { ...mounted, store };
}

test('the host resolves a conflict by storing the local version: that is saved, and no new conflict', async () => {
  for (const readable of [true, false]) {
    for (const announced of ['saved', 'saving then saved']) {
      const name = `getData ${readable ? 'given' : 'absent'}, ${announced}`;
      const { host, cal, commits, statuses, store } = await mountHeld({ readable });
      if (announced !== 'saved') cal.onStatus('saving');
      store.text = cal.getData();
      cal.onStatus('saved');
      assert.equal(cal.isDirty(), false, name);
      assert.match(statusText(host), /^Saved /, name);
      await settled();
      assert.equal(commits.length, 0, `${name}: it is stored already`);

      statuses.length = 0;
      cal.setSetting('dayStartHour', 9);
      await settled();
      assert.deepEqual(commits, [cal.getData()], `${name}: editing goes on`);
      assert.ok(!statuses.includes('conflict'), name);
    }
  }
});

test('a resolved conflict may also be reported as idle: the host holding our text settles it', async () => {
  const { host, cal, store } = await mountHeld({ readable: true });
  store.text = cal.getData();
  cal.onStatus('idle');
  assert.equal(cal.isDirty(), false);
  assert.equal(statusText(host), '');
});

test('destroy drops an error report that is still being traced', async () => {
  const { cal, saves, statuses, edit } = mountSlow();
  await edit('firstDayOfWeek', 0);
  await edit('dayStartHour', 9);
  cal.onStatus('error');
  saves[0].fail();
  cal.destroy();
  const before = statuses.length;
  await settled();
  assert.equal(statuses.length, before, 'nothing reaches the host after destroy()');
});

test('an edit made while the host stores the local version is committed afterwards, not called saved', async () => {
  for (const readable of [true, false]) {
    const { cal, commits, store } = await mountHeld({ readable });
    const kept = cal.getData();
    cal.setSetting('dayStartHour', 9); // while the host is writing `kept`
    await settled();
    store.text = kept;
    cal.onStatus('saved');
    assert.equal(cal.isDirty(), true, 'the later edit is not in what was stored');
    await settled();
    assert.deepEqual(commits, [cal.getData()]);
    assert.equal(cal.isDirty(), false);
  }
});

test('a host that never took the local version cannot have saved it, so the conflict stands', async () => {
  const { host, cal, commits } = await mountHeld({ readable: false });
  cal.onStatus('saved');
  assert.equal(cal.isDirty(), true);
  await settled();
  assert.equal(commits.length, 0, 'nothing is handed over unchecked');
  assert.match(statusText(host), /This note changed/);
});

test('a new calendar over a blank note saves its first edit; a note blanked later is a conflict', async () => {
  for (const blank of ['', ' \n', 'null']) {
    for (const load of ['created', 'setDocument(null)']) {
      const name = `${JSON.stringify(blank)}, ${load}`;
      const store = { text: blank };
      const { cal, commits, statuses } = mount({
        data: load === 'created' ? null : baseDoc(),
        getData: () => store.text,
        onCommit: ({ doc }) => { commits.push(doc); store.text = doc; },
      });
      if (load !== 'created') cal.setDocument(null);
      cal.setSetting('firstDayOfWeek', 0);
      await settled();
      assert.equal(commits.length, 1, name);
      assert.ok(!statuses.includes('conflict'), name);

      store.text = blank;
      cal.setSetting('dayStartHour', 9);
      await settled();
      assert.equal(commits.length, 1, `${name}: someone emptied the note since`);
      assert.ok(statuses.includes('conflict'), name);
    }
  }

  const { commits, cal } = mount({ getData: () => '' });
  cal.setSetting('firstDayOfWeek', 0);
  await settled();
  assert.equal(commits.length, 0, 'a blank note under a calendar loaded with items is a conflict');
});

// --- §6.6: states the host sets ---------------------------------------------

test('onStatus: saving, saved and conflict are host-settable; notifyConflict is an alias', () => {
  const { host, cal, statuses } = mount();

  cal.onStatus('saving');
  assert.equal(statusText(host), 'Saving…');

  cal.onStatus('saved');
  assert.match(statusText(host), /^Saved /);

  cal.notifyConflict();
  assert.match(statusText(host), /This note changed/);
  assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload']);

  cal.onStatus('idle');
  assert.equal(statusText(host), '', 'nothing left to report');

  assert.ok(statuses.includes('saving'));
  assert.ok(statuses.includes('conflict'));
});

test('no conflict when the host document matches the baseline', async () => {
  const seed = baseDoc();
  const { cal, commits } = mount({ data: seed, getData: () => canonical(seed) });

  cal.setSetting('firstDayOfWeek', 0);
  await Promise.resolve();

  assert.equal(commits.length, 1, 'the commit goes through');
});

// --- A-53: a conflict means the host's text CHANGED, not that it is formatted differently ---------

/**
 * H2: the component compared getData() byte-for-byte against its OWN canonical text, but hosts hold
 * the raw text they seeded with (§2.3, §8.1). Compact JSON is the same note, so the first edit must
 * commit — and a later edit by another writer must still be caught.
 */
test('A-53: a host holding raw (compact) text gets its commit, not a false conflict', async () => {
  let stored = JSON.stringify(baseDoc());
  const sent = [];
  const { host, cal, statuses } = mount({
    data: stored,
    getData: () => stored,
    onCommit: (payload) => { sent.push(payload.doc); stored = payload.doc; },
  });

  cal.setSetting('hideCompleted', true);
  await Promise.resolve();
  assert.equal(sent.length, 1, 'the first edit is committed');
  assert.ok(!statuses.includes('conflict'), 'no conflict was reported');

  // The host may re-format what we gave it (here: compact); still the same note.
  stored = JSON.stringify(JSON.parse(stored));
  cal.setSetting('firstDayOfWeek', 0);
  await Promise.resolve();
  assert.equal(sent.length, 2, 'a re-formatted copy of our own text is not a conflict');

  // A real change by someone else is still a conflict.
  stored = canonical(docWithLocal({ events: [] }));
  cal.setSetting('hideCompleted', false);
  await Promise.resolve();
  assert.equal(sent.length, 2, 'onCommit is suppressed');
  assert.match(statusText(host), /This note changed/);
});

test('A-53: the §2.3 host — data: JSON.parse(text), getData: () => text — commits without a conflict', async () => {
  // A hand-formatted note: neither our canonical text nor what JSON.stringify(data) gives back.
  const text = JSON.stringify(baseDoc(), null, 4);
  const { cal, commits, statuses } = mount({ data: JSON.parse(text), getData: () => text });

  cal.setSetting('hideCompleted', true);
  await Promise.resolve();

  assert.equal(commits.length, 1);
  assert.ok(!statuses.includes('conflict'));
});

// --- A-30 / §8.3: what the host is handed is already canonical ------------------------------------

/**
 * M1: commit() serialized the edited document as mutate.js built it, so a new category stored
 * `color: null` and the next load → save changed the text. Normalizing on the commit path must not
 * disturb §8.3: dirty goes false at once, and onCommit still fires once, at the end of the frame.
 */
test('A-30: a committed edit is canonical — it survives a normalize round-trip byte-for-byte', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'category' });
  findAll(host, 'ntcal-input').find((n) => n.getAttribute('aria-label') === 'Category name').value = 'Chem';
  findOne(host, 'ntcal-sheet-save').click();

  assert.equal(cal.isDirty(), false, 'the baseline moves synchronously (§8.3)');
  assert.equal(commits.length, 0, 'onCommit waits for the end of the frame');
  await Promise.resolve();
  assert.equal(commits.length, 1, 'one onCommit');

  const [text] = commits;
  assert.equal(text, cal.getData(), 'the host gets exactly the current document');
  assert.equal(JSON.parse(text).categories[0].name, 'Chem');
  assert.equal(serialize(normalize(parseDocument(text), [], { zone: 'America/New_York' })), text,
    'normalize → serialize of the committed text is byte-identical');
});

/**
 * M1 guard, item side: EVERY commit path normalizes, not only setSetting. The vehicle is an edit the
 * sheet lets through but normalize() still rewrites: a description past 4000 characters (neither
 * validateDraft nor the textarea limits it). Only normalization on the commit path can repair it;
 * without it the host receives non-canonical text and every reload re-repairs the same field, the
 * never-settling document M1 describes. (This used a recurrence `until` past the 820-day span cap
 * until the sheet started refusing that with a one-click clamp — review r4. If the sheet ever
 * refuses long descriptions too, pick another value normalize() repairs.)
 */
test('M1 guard: an item edit needing repair is normalized before onCommit sees it', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'new', date: '2027-02-16' });
  const byAria = (label) => findAll(host, 'ntcal-input').find((n) => n.getAttribute('aria-label') === label);
  byAria('Title').value = 'Retreat';
  byAria('Description').value = 'x'.repeat(4100); // 100 past normalize()'s 4000-character limit
  findOne(host, 'ntcal-sheet-save').click();

  assert.equal(cal.isDirty(), false, 'the baseline moves synchronously (§8.3)');
  await Promise.resolve();
  assert.equal(commits.length, 1, 'one onCommit, at the end of the frame');

  const [text] = commits;
  const saved = JSON.parse(text).events.find((e) => e.title === 'Retreat');
  assert.equal(saved.description.length, 4000,
    'the description was cut to the 4000-character limit before the host saw it');
  assert.equal(serialize(normalize(parseDocument(text), [], { zone: 'America/New_York' })), text,
    'the committed text is canonical — a reload repairs nothing');
  assert.deepEqual(cal.getIssues(), [], 'an edit-time repair is not a load-time issue');
});

// --- M3 / A-21: load-time repairs are surfaced (§8.1) and persisted (§8.3) ------------------------

/**
 * M3: a document loaded with two items sharing an id is repaired — a fresh id is assigned — but the
 * host was never told, and nothing committed. So the host could not know its data was altered, and
 * every reload re-randomised the fresh id: the document never settled.
 */
const dupIdsDoc = (dupId = 'dup-1') => docWithLocal({
  events: [
    { id: dupId, title: 'First', start: '2027-03-01T09:00', end: '2027-03-01T10:00' },
    { id: dupId, title: 'Second', start: '2027-03-02T09:00', end: '2027-03-02T10:00' },
  ],
});

test('M3: a load-time repair reaches onStatus, commits once, and the repaired id survives a reload', async () => {
  const broken = dupIdsDoc();
  let stored = JSON.stringify(broken);
  const statuses = [];
  const commits = [];
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, {
    data: broken,
    zone: 'America/New_York',
    date: '2027-03-01',
    getData: () => stored,
    onCommit: (payload) => { commits.push(payload.doc); stored = payload.doc; },
    onStatus: (s) => statuses.push(s),
  });
  mounted.push(cal);

  await Promise.resolve(); // the coalesced commit flushes at the end of the frame

  const repaired = statuses.filter((s) => s.state === 'repaired');
  assert.equal(repaired.length, 1, 'the repair is surfaced through onStatus');
  assert.equal(repaired[0].count, 1);
  assert.equal(repaired[0].issues[0].level, 'repaired');
  assert.equal(commits.length, 1, 'the repaired document is persisted exactly once (A-21)');

  const ids1 = JSON.parse(cal.getData()).events.map((e) => e.id);
  assert.equal(ids1[0], 'dup-1');
  assert.notEqual(ids1[1], 'dup-1', 'the duplicate was given a fresh id');
  assert.equal(cal.isDirty(), false, 'the optimistic baseline makes the document clean (§8.3)');

  // A second load of what the host now holds is stable: same repaired id, nothing new reported.
  cal.setDocument(stored);
  await Promise.resolve();
  assert.deepEqual(JSON.parse(cal.getData()).events.map((e) => e.id), ids1,
    'the repaired id is the same after the reload');
  assert.equal(commits.length, 1, 'the clean reload commits nothing');
  assert.equal(statuses.filter((s) => s.state === 'repaired').length, 1, 'there is nothing new to report');
});

test('M3: the repair notice fires once per distinct set, not once per load', async () => {
  const brokenText = JSON.stringify(dupIdsDoc());
  let stored = brokenText;
  const statuses = [];
  const { cal } = mount({
    data: brokenText,
    getData: () => stored,
    onCommit: (payload) => { stored = payload.doc; },
    onStatus: (s) => statuses.push(s),
  });
  await Promise.resolve();

  // Reloading the same broken document repairs the same set → still one notice.
  cal.setDocument(brokenText);
  await Promise.resolve();
  assert.equal(statuses.filter((s) => s.state === 'repaired').length, 1,
    'one notice per distinct set, not per load');

  // A different repair set is reported again.
  cal.setDocument(JSON.stringify(dupIdsDoc('dup-2')));
  await Promise.resolve();
  assert.equal(statuses.filter((s) => s.state === 'repaired').length, 2,
    'a new repair set is surfaced again');
});

test('M3: a clean load produces zero commits and no repair notice', async () => {
  const statuses = [];
  const { commits } = mount({ onStatus: (s) => statuses.push(s) });
  await Promise.resolve();

  assert.equal(commits.length, 0, 'a clean load commits nothing');
  assert.equal(statuses.includes('repaired'), false, 'nothing was repaired, so nothing is reported');
});

// --- §8.3: the onCommit argument is a single { doc, issues } object ------------------------------

/**
 * The host contract (§8.3): onCommit is handed one object. `doc` is the COMPLETE canonical text
 * (byte-identical to getData(), never a diff), and `issues` is a SNAPSHOT of the issue list — the
 * same contents as getIssues(), as a fresh array — so a host can persist warnings alongside the
 * document. It is deliberately NOT the live internal array: identity would let a host mutate
 * component state through the payload. getIssues() returns a snapshot for the same reason.
 */
test('§8.3: onCommit receives { doc, issues } — doc is the full canonical text, issues snapshots the getIssues() list', async () => {
  const payloads = [];
  const { cal } = mount({ onCommit: (p) => { payloads.push(p); } });

  cal.setSetting('hideCompleted', true);
  await Promise.resolve();

  assert.equal(payloads.length, 1, 'one onCommit for the save');
  const p = payloads[0];
  assert.ok(p !== null && typeof p === 'object' && !Array.isArray(p), 'the argument is a single object');
  assert.equal(typeof p.doc, 'string', 'doc is the serialized text');
  assert.equal(p.doc, cal.getData(), 'doc is byte-identical to getData()');
  assert.deepEqual(JSON.parse(p.doc), JSON.parse(cal.getData()), 'doc parses back to the current document');
  assert.ok(Array.isArray(p.issues), 'issues is an array');
  assert.deepEqual(p.issues, cal.getIssues(), 'issues carries the same contents as getIssues()');
  assert.notEqual(p.issues, cal.getIssues(), 'issues is a snapshot, never the live internal array');
});

// --- §8.2 / review #10: the issue list always reflects the LAST normalize -------------------------

/**
 * getIssues() reports repairs from the last normalize only. Two failure modes are pinned here:
 *  - STALE: repairs from a previous document lingered after a clean replacement load, so the host
 *    kept seeing issues for items that no longer exist;
 *  - PHANTOM: a load that normalize() REJECTED (threw) still left its partial repairs on the list,
 *    reporting issues for a document that never loaded.
 */
test('§8.2: setDocument replaces the repair list; a rejected load adds no phantom repairs', () => {
  const { cal } = mount({
    data: docWithLocal({ events: [{ id: 'old', title: '', start: '2027-02-16', end: '2027-02-16', allDay: true }] }),
  });

  assert.deepEqual(
    cal.getIssues().map((i) => i.itemId),
    ['old'],
    'the seed document’s repairs are reported',
  );

  // A clean load REPLACES the list — no stale repairs for the previous document's items.
  cal.setDocument(docWithLocal({ uid: 'test-uid-0001-4000-8000-000000000000', events: [] }));
  assert.deepEqual(cal.getIssues(), [], 'a clean load leaves no stale repairs behind');

  // A load that normalizes into a repair AND then throws must leave the previous (empty) set
  // untouched: no phantom repairs for a document that never loaded.
  let code = null;
  try {
    cal.setDocument(docWith({
      uid: 'test-uid-0002-4000-8000-000000000000',
      events: [
        timedEvent({ id: 'x', title: '', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }), // repairable: no title
        // invalid: a civil time where v2 requires a UTC instant throws INVALID_DOCUMENT
        { id: 'y', title: 'bad', start: '2027-02-16T09:00', zone: 'America/New_York' },
      ],
    }));
  } catch (e) { code = e.code; }
  assert.equal(code, 'INVALID_DOCUMENT', 'the invalid load is rejected');
  assert.deepEqual(cal.getIssues(), [], 'the rejected load leaves no phantom repairs either');
});

// --- A-34 (§10.5): the task toggle announcement is title-qualified -----------------------
//
// doc.test.js carries the scenario-level A-34 todo; this is the separate focused test for the
// status text itself, in both directions.

test('A-34: toggling a task announces "<title> completed" and "<title> not done"', () => {
  const today = todayInZone('America/New_York');
  const doc = normalize(docWithLocal({
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1, defaultView: 'agenda' },
    tasks: [{ id: 't1', title: 'Problem set 4', dueDate: today, dueTime: null }],
  }), [], { zone: 'America/New_York' });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: today });
  mounted.push(cal);
  try {
    const day = findAll(host, 'ntcal-agenda-day').find((d) => d.dataset.ntcalDate === today);
    assert.ok(day, 'today renders in the agenda');
    const check = findAll(day, 'ntcal-agenda-check')[0];

    check.checked = true;
    check.dispatchEvent({ type: 'change', target: check });
    assert.equal(statusText(host), 'Problem set 4 completed', 'marking done names the task');

    const check2 = findAll(
      findAll(host, 'ntcal-agenda-day').find((d) => d.dataset.ntcalDate === today),
      'ntcal-agenda-check',
    )[0];
    check2.checked = false;
    check2.dispatchEvent({ type: 'change', target: check2 });
    assert.equal(statusText(host), 'Problem set 4 not done', 'and un-marking names it too');
  } finally {
    cal.destroy();
  }
});

test('onStatus: reads getData() once and preserves the conflict bar on non-standard states', async () => {
  const foreign = canonical(docWithLocal({
    events: [{ id: 'evt-9', title: 'Foreign', start: '2027-02-18T09:00', end: '2027-02-18T10:00' }],
  }));
  let calls = 0;
  const { host, cal } = mount({
    getData: () => {
      calls += 1;
      return foreign;
    },
  });

  cal.setSetting('hideCompleted', true);
  await settled();
  assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload']);

  calls = 0;
  cal.onStatus('repaired');
  assert.equal(calls, 1, 'getData() is read once per onStatus call');
  assert.match(statusText(host), /This note changed/, 'foreign conflict bar stays intact');
  assert.deepEqual(actionLabels(host), ['Copy my data', 'Reload']);
  assert.equal(cal.isDirty(), true, 'unsaved edits stay dirty while conflict stands');
});

});

describe("undo", async () => {
/**
 * undo.test.js — lifecycle of the status-line Undo affordance (index.js).
 *
 * What the undo contract is pinned down to here (adversarial review of the ICS/undo interaction):
 *   * a pending Undo belongs to the CURRENT document: a setDocument()/Reload clears it, because
 *     pressing Undo after a document swap would commit the previous snapshot wholesale and erase
 *     the document just loaded (a cross-document overwrite);
 *   * Undo reverts the MOST RECENT commit only: an unlabelled commit that follows a destructive
 *     one retires the pending Undo rather than leaving Undo around to revert both changes;
 *   * the ICS import's confirmation status doubles as its undo label — the status region shows
 *     "… — Undo" instead of a plain message that would destroy the Undo button;
 *   * when the 8-second window closes, the status line goes back to empty;
 *   * the gear menu's zone chip names the zone the times ACTUALLY render in: the device's in
 *     device display mode, the planner's otherwise.
 */

globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already gone */ }
  }
});

/** One timed VEVENT with a stable UID. */
const SAMPLE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//undo-test//EN',
  'BEGIN:VEVENT',
  'UID:undo-event-1@example.test',
  'SUMMARY:Imported seminar',
  'DTSTART:20270302T090000Z',
  'DTEND:20270302T100000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const baseDoc = (settings = {}) => docWithLocal({
  settings,
  events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
});

function mount(data = baseDoc(), overrides = {}) {
  const host = fakeDocument.createElement('div');
  const commits = [];
  const cal = createCalendar(host, {
    data,
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
    ...overrides,
  });
  mounted.push(cal);
  return { host, cal, commits };
}

/** scheduleCommit() coalesces onto a microtask; every onCommit assertion awaits it first. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const statusText = (host) => findOne(host, 'ntcal-status')?.textContent ?? '';
const undoBtn = (host) => findOne(host, 'ntcal-status-action');

/** An undo-bearing commit through the public ICS seam (the dialog's confirm path shares the label). */
function importOne(cal) {
  const result = cal.importIcs(SAMPLE, { commit: true });
  assert.equal(result.committed, true);
  return result;
}

// --- 1. A pending Undo dies with the document it belongs to -------------------------------

test('setDocument clears a pending Undo — an old snapshot must not overwrite the loaded document', async () => {
  const { host, cal, commits } = mount();
  importOne(cal);
  await flush();
  assert.match(statusText(host), /Undo/, 'the import offers Undo');
  assert.ok(undoBtn(host), 'the Undo button is present');

  cal.setDocument(docWithLocal({ events: [{ id: 'other-1', title: 'Another document', start: '2027-04-01T09:00', end: '2027-04-01T10:00' }] }));

  assert.equal(undoBtn(host), null, 'the stale Undo control is gone');
  assert.doesNotMatch(statusText(host), /Undo/, 'the status line no longer promises an undo');
  assert.equal(commits.length, 1, 'no phantom commit fired');
  const stored = JSON.parse(cal.getData());
  assert.deepEqual(stored.events.map((e) => e.id), ['other-1'], 'the loaded document survived intact');
});

test('a failed setDocument keeps the pending Undo — the document never changed', async () => {
  const { host, cal } = mount();
  importOne(cal);
  await flush();
  assert.throws(() => cal.setDocument('this is not JSON'), (e) => e.code === 'INVALID_DOCUMENT');
  await flush();
  assert.ok(undoBtn(host), 'the document was not swapped, so its Undo still stands');
  assert.ok(cal.getData().includes('evt-1'), 'the previous document is still loaded');
});

// --- 2. Undo reverts the most recent commit only -------------------------------------------

test('an unlabelled commit retires the pending Undo instead of letting it revert two changes', async () => {
  const { host, cal, commits } = mount();
  importOne(cal);
  await flush();
  assert.ok(undoBtn(host), 'the import offers Undo');

  cal.setSetting('hideCompleted', true); // an unlabelled commit
  await flush();

  assert.equal(undoBtn(host), null, 'the stale Undo control is gone');
  assert.equal(cal.getSettings().hideCompleted, true, 'the unlabelled change is applied');
  assert.equal(commits.length, 2, 'exactly two commits were reported');
});

test('a no-op re-import (nothing to add) neither commits nor retires the pending Undo', async () => {
  const { host, cal, commits } = mount();
  importOne(cal);
  await flush();
  assert.equal(commits.length, 1);

  const second = cal.importIcs(SAMPLE, { commit: true });
  await flush();
  assert.equal(second.committed, false, 'an identical file adds nothing and commits nothing');
  assert.equal(commits.length, 1);
  assert.ok(undoBtn(host), 'Undo is still offered');
  assert.match(statusText(host), /— Undo/);
});

// --- 3. The ICS confirmation IS the undo label ---------------------------------------------

test('the ICS import status keeps its Undo button instead of overwriting it with a plain message', async () => {
  const { host, cal, commits } = mount();
  importOne(cal);
  await flush();
  assert.match(statusText(host), /Added 1 item from the ICS file/);
  assert.match(statusText(host), /— Undo/, 'the confirmation line and the Undo control coexist');
  assert.ok(undoBtn(host));

  undoBtn(host).click();
  await flush();
  assert.equal(commits.length, 2, 'Undo reported its own commit');
  assert.deepEqual(JSON.parse(commits[1]).events.map((e) => e.id), ['evt-1'], 'the import was reverted');
  assert.match(statusText(host), /^Undone/, 'the status confirms the undo');
});

test('the Undo window closing empties the status line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, cal } = mount();
  assert.equal(statusText(host), '', 'an idle calendar reports nothing');
  importOne(cal);
  await Promise.resolve();
  t.mock.timers.tick(7999);
  assert.ok(undoBtn(host), 'Undo is offered for the whole window');
  t.mock.timers.tick(1);
  assert.ok(!undoBtn(host), 'then it is withdrawn');
  assert.equal(findOne(host, 'ntcal-status').children.length, 0, 'and no default text replaces it');
});

// --- 4. The zone chip names the zone the times actually render in ----------------------------

test('the gear zone chip names the zone the times render in, on screen and to a screen reader', () => {
  const device = zoneLabel(Date.now(), 'America/New_York');
  const planner = zoneLabel(Date.now(), 'Europe/London');
  assert.ok(planner !== device, 'the fixture is meaningful only if the two labels differ');
  for (const [zoneDisplay, shown] of [
    ['device', `Showing ${device} (planner: ${planner})`],
    ['document', planner],
  ]) {
    const { host } = mount(baseDoc({ timezone: 'Europe/London', zoneDisplay }));
    const chip = findOne(host, 'ntcal-zonechip');
    assert.equal(chip.textContent, shown);
    assert.ok(chip.getAttribute('aria-label').startsWith(shown), `got: ${chip.getAttribute('aria-label')}`);
    assert.match(chip.getAttribute('aria-label'), /Europe\/London/, 'and the stored zone id');
  }
});

// --- 5. Distinct commits landing the SAME status words both announce --------------------------

/**
 * Same shape as SAMPLE at a different time: importInto() skips items already present by semantic
 * schedule signature (uid alone does not make it distinct), so the second import must commit.
 */
const SAMPLE_2 = SAMPLE
  .replace('UID:undo-event-1@example.test', 'UID:undo-event-2@example.test')
  .replace('DTSTART:20270302T090000Z', 'DTSTART:20270303T090000Z')
  .replace('DTEND:20270302T100000Z', 'DTEND:20270303T100000Z');

test('two imports with the same confirmation label each re-announce, and Undo reverts the latest only', async () => {
  const { host, cal, commits } = mount();
  importOne(cal);
  await flush();
  assert.match(statusText(host), /Added 1 item from the ICS file/);
  assert.match(statusText(host), /— Undo/);
  const firstBtn = undoBtn(host);
  const region = findOne(host, 'ntcal-status');
  const firstNodes = [...region.children];

  // A SECOND, distinct commit that lands the exact same words. The live region must re-render
  // (re-announce) it: a no-op repaint of the same state stays silent, but this is a new event.
  const second = cal.importIcs(SAMPLE_2, { commit: true });
  assert.equal(second.committed, true, 'the distinct schedule commits instead of no-opping');
  await flush();

  assert.match(statusText(host), /Added 1 item from the ICS file/);
  const secondBtn = undoBtn(host);
  assert.ok(secondBtn, 'the Undo affordance survived the second import');
  assert.notEqual(secondBtn, firstBtn, 'the region was rebuilt for the distinct event');
  region.children.forEach((n, i) => assert.notEqual(n, firstNodes[i], `node ${i} was re-inserted`));
  // Announced content (the visible "— Undo" hint is aria-hidden): Undo is read exactly once.
  const spoken = [...region.children]
    .filter((n) => n.getAttribute('aria-hidden') !== 'true')
    .map((n) => n.textContent).join('');
  assert.equal(spoken.split('Undo').length - 1, 1, `Undo is still read exactly once: ${spoken}`);

  // And the visible control still works: Undo reverts the MOST RECENT commit only.
  secondBtn.click();
  await flush();
  assert.deepEqual(
    JSON.parse(commits[commits.length - 1]).events.map((e) => e.id).sort(),
    ['e_ics_undo_event_1_example_test', 'evt-1'], // the importer canonicalises UIDs
    'Undo reverted the second import and kept the first',
  );
  assert.match(statusText(host), /^Undone/, 'the status confirms the undo');
});

});
