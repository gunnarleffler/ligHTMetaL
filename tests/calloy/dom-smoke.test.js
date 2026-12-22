/**
 * dom-smoke.test.js — the render layer under a fake DOM (spec §1.4 pipeline, §8.2 instance API).
 *
 * This is not a browser test: it proves the pipeline runs end to end without throwing, produces
 * the expected structure, and that the instance API behaves. Real layout/devices are out of scope
 * for Phase A (see PROJECT_NOTES).
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { fakeDocument, findAll, findOne, getActiveElement, resetFocus } from './fake-dom.js';
import { fixtureText, localEvent, localTask, instantOf, docWithLocal } from './helpers.js';

globalThis.document = fakeDocument;

const { createCalendar, CalendarError } = await import('../../src/calloy/index.js');
const { createNarrowController } = await import('../../src/calloy/render.js');

// Every mount registers here. A test that throws mid-assertion never reaches its own
// `cal.destroy()`, and the Week/Day now-line leaves a self-rescheduling timer running —
// which keeps the event loop alive and makes `node --test` hang instead of failing fast.
const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* the test already destroyed it */ }
  }
});

function mount(options = {}) {
  const host = fakeDocument.createElement('div');
  // The fake DOM has no layout, so width is opt-in: it drives both narrow mode (§5.6) and
  // the month cell-height fallback. Without it the host measures 0 and everything is narrow.
  if (typeof options.width === 'number') host.clientWidth = options.width;
  const statuses = [];
  const commits = [];
  const cal = createCalendar(host, {
    data: fixtureText('semester-2027'),
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
    onStatus: (s) => { statuses.push(s); },
    ...options,
  });
  mounted.push(cal);
  return { host, cal, statuses, commits };
}

test('mounts a month grid with a toolbar, five week rows and chips', () => {
  const { host, cal } = mount();
  assert.ok(findOne(host, 'ntcal'), 'component root present');
  assert.ok(findOne(host, 'ntcal-toolbar'), 'toolbar present');
  assert.ok(findOne(host, 'ntcal-month'), 'month grid present');

  const cells = findAll(host, 'ntcal-cell');
  assert.equal(cells.length, 35, 'Sunday-first February 2027 takes five weeks');

  const chips = findAll(host, 'ntcal-chip');
  assert.ok(chips.length > 0, 'chips rendered');
  assert.ok(chips.every((c) => c.dataset.occKey), 'every chip carries data-occ-key');
  assert.ok(chips.every((c) => c.getAttribute('aria-label')), 'every chip has an aria-label');

  cal.destroy();
});

test('Day starts locked to waking hours and can unlock without changing the document', () => {
  const { host, cal, commits } = mount({ view: 'day', width: 1200 });
  const lock = findOne(host, 'ntcal-lockbtn');
  const hours = () => findAll(host, 'ntcal-tg-hourlabel');
  const before = cal.getData();
  assert.equal(lock.hidden, false);
  assert.equal(lock.getAttribute('aria-pressed'), 'true');
  assert.equal(hours().length, 15);
  lock.click();
  assert.equal(lock.getAttribute('aria-pressed'), 'false');
  assert.equal(hours().length, 24);
  assert.equal(cal.getData(), before);
  assert.equal(commits.length, 0);
  cal.setView('month');
  assert.equal(lock.hidden, true);
});

test('the toolbar title reflects the focused month and view', () => {
  const { host, cal } = mount();
  assert.equal(findOne(host, 'ntcal-title').textContent, 'February 2027');
  const trigger = findOne(host, 'ntcal-viewtrigger');
  assert.equal(trigger.dataset.view, 'month');
  assert.equal(trigger.textContent, 'Month', 'the menu trigger shows the active view');
  cal.destroy();
});

test('§5.5: the view switcher is an accessible menu button — open, arrows, Escape, pick', () => {
  const { host, cal } = mount();
  resetFocus();
  const trigger = findOne(host, 'ntcal-viewtrigger');
  const menu = findOne(host, 'ntcal-viewoptions');
  assert.ok(trigger && menu, 'the trigger and the popup exist');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.getAttribute('aria-controls'), menu.getAttribute('id'), 'aria-controls names the popup');
  assert.equal(menu.getAttribute('role'), 'menu');
  assert.equal(menu.hidden, true, 'the popup starts closed');

  const options = findAll(host, 'ntcal-viewopt');
  assert.deepEqual(options.map((o) => o.textContent), ['Month', 'Week', 'Day', 'Agenda'],
    'VIEW_LABELS order is the menu order');
  assert.deepEqual(options.map((o) => o.getAttribute('role')), ['menuitemradio', 'menuitemradio', 'menuitemradio', 'menuitemradio']);
  assert.deepEqual(options.map((o) => o.getAttribute('aria-checked')), ['true', 'false', 'false', 'false'],
    'the active view is the checked option');

  // Open: click puts focus on the checked option; ArrowDown/Up on the trigger open from there.
  trigger.click();
  assert.equal(menu.hidden, false, 'clicking the trigger opens the popup');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(getActiveElement(), options[0], 'focus lands on the checked option');
  options[0].keydown('ArrowDown');
  assert.equal(getActiveElement(), options[1], 'ArrowDown moves through the menu');
  options[1].keydown('End');
  assert.equal(getActiveElement(), options[3], 'End jumps to the last option');
  options[3].keydown('ArrowDown');
  assert.equal(getActiveElement(), options[0], 'ArrowDown wraps');

  // Escape closes and gives the focus back — the menu never traps.
  options[0].keydown('Escape');
  assert.equal(menu.hidden, true, 'Escape closes the popup');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(getActiveElement(), trigger, 'focus returns to the trigger');

  // Pick: the view switches, the popup closes, the trigger and the check state follow.
  trigger.click();
  options[1].click();
  assert.equal(menu.hidden, true, 'picking closes the popup');
  assert.equal(getActiveElement(), trigger, 'focus returns to the trigger after a pick');
  assert.equal(cal.getView().view, 'week');
  assert.equal(trigger.textContent, 'Week');
  assert.equal(trigger.getAttribute('aria-label'), 'Week view', 'the accessible name contains the visible label');
  assert.equal(trigger.dataset.view, 'week');
  assert.deepEqual(options.map((o) => o.getAttribute('aria-checked')), ['false', 'true', 'false', 'false']);

  // A host-driven switch updates the same contract (and closes an open popup).
  cal.setView('agenda');
  assert.equal(trigger.textContent, 'Agenda');
  assert.equal(options[3].getAttribute('aria-checked'), 'true');
  trigger.click();
  cal.setView('month');
  assert.equal(menu.hidden, true, 'an external switch closes an open popup');
  assert.equal(trigger.textContent, 'Month');
  cal.destroy();
});

test('§6.1: the toolbar gear dropdown holds the Hide-completed toggle, the zone chip, the calendar-zone link and the ICS button', async () => {
  const { host, cal, commits } = mount();
  const toolbar = findOne(host, 'ntcal-toolbar');
  const gear = findOne(host, 'ntcal-gearbtn');
  const menu = findOne(host, 'ntcal-gearmenu');
  assert.ok(gear && menu, 'the trigger and the popup exist');
  assert.equal(gear.getAttribute('aria-haspopup'), 'true');
  assert.equal(gear.getAttribute('aria-expanded'), 'false');
  assert.equal(gear.getAttribute('aria-controls'), menu.getAttribute('id'), 'aria-controls names the popup');
  assert.equal(gear.getAttribute('aria-label'), 'Calendar settings');
  assert.equal(menu.getAttribute('role'), 'group', 'a labelled group, not a menu — the rows keep their own semantics');
  assert.equal(menu.hidden, true, 'the popup starts closed');

  // The four controls are the same nodes the toolbar used to carry — moved, not rebuilt.
  const hide = findOne(host, 'ntcal-hidecompleted');
  const chip = findOne(host, 'ntcal-zonechip');
  const pick = findOne(host, 'ntcal-zonepick');
  const ics = findOne(host, 'ntcal-ics-btn');
  assert.deepEqual([...menu.children], [hide, chip, pick, ics], 'popup order: Hide completed, chip, zone link, ICS');
  assert.ok(!toolbar.children.includes(hide), 'Hide completed is no longer a bare toolbar child');
  assert.ok(!toolbar.children.includes(chip), 'the chip is no longer a bare toolbar child');
  assert.ok(!toolbar.children.includes(pick));
  assert.ok(!toolbar.children.includes(ics));
  assert.ok(chip.textContent, 'setZoneChip still labels the chip inside the popup');
  assert.equal(ics.getAttribute('aria-haspopup'), 'dialog', 'the ICS row keeps its own contract');

  // Open: click puts focus on the first row; arrows cycle; Escape closes and restores focus.
  gear.click();
  assert.equal(menu.hidden, false, 'clicking the trigger opens the popup');
  assert.equal(gear.getAttribute('aria-expanded'), 'true');
  assert.equal(getActiveElement(), hide, 'focus lands on the first row');
  hide.keydown('ArrowDown');
  assert.equal(getActiveElement(), chip, 'ArrowDown moves through the rows');
  pick.keydown('End');
  assert.equal(getActiveElement(), ics, 'End jumps to the last row');
  ics.keydown('ArrowUp');
  assert.equal(getActiveElement(), pick, 'ArrowUp wraps backwards');
  pick.keydown('Escape');
  assert.equal(menu.hidden, true, 'Escape closes the popup');
  assert.equal(gear.getAttribute('aria-expanded'), 'false');
  assert.equal(getActiveElement(), gear, 'focus returns to the trigger');

  // The chip is a live toggle inside the menu: it stays open so the label change is visible.
  gear.click();
  chip.click();
  assert.equal(menu.hidden, false, 'toggling the display zone keeps the popup open');
  assert.ok(chip.getAttribute('aria-label'), 'the chip relabels in place');

  // Hide completed is a live toggle too: same handler, same commit path, popup stays open.
  // Commits coalesce per frame and fire on the next microtask (§8.3), so settle one first.
  assert.equal(hide.getAttribute('aria-pressed'), 'false', 'the toggle starts unpressed');
  hide.click();
  assert.equal(menu.hidden, false, 'toggling Hide completed keeps the popup open');
  assert.equal(hide.getAttribute('aria-pressed'), 'true', 'the row flips its own pressed state');
  await Promise.resolve();
  assert.match(commits.at(-1), /"hideCompleted": true/, 'the row still commits through the host');

  // An action row opens its own UI and closes the popup; the zone sheet it opened closes again.
  pick.click();
  assert.equal(menu.hidden, true, 'the zone link closes the popup when it fires');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the zone picker sheet opened');
  cal.closeSheet(true);

  // One toolbar popup at a time.
  gear.click();
  assert.equal(menu.hidden, false);
  findOne(host, 'ntcal-viewtrigger').click();
  assert.equal(menu.hidden, true, 'opening the view menu closes the gear popup');
  gear.click();
  findOne(host, 'ntcal-viewtrigger').click();
  assert.equal(findOne(host, 'ntcal-viewoptions').hidden, false);
  gear.click();
  assert.equal(findOne(host, 'ntcal-viewoptions').hidden, true, 'opening the gear closes the view menu');
  cal.destroy();
});

test('chips are labelled with title, time and category', () => {
  const { host, cal } = mount();
  // Expand every overflowing day so all chips are in the DOM, then read the labels.
  for (let guard = 0; guard < 50; guard++) {
    const more = findAll(host, 'ntcal-more').find((b) => b.getAttribute('aria-expanded') === 'false');
    if (!more) break;
    more.click();
  }
  const labels = findAll(host, 'ntcal-chip').map((c) => c.getAttribute('aria-label'));
  assert.ok(labels.some((l) => /Organic Chemistry Lecture, 9:00 AM – 10:15 AM, Organic Chemistry/.test(l)), labels.join(' | '));
  assert.ok(labels.some((l) => /Problem set 4, due 9:00 PM, Calculus II/.test(l)), labels.join(' | '));
  assert.ok(labels.some((l) => /Lab report, done, due Anatomy & Physiology/.test(l)), labels.join(' | '));
  cal.destroy();
});

test('clicking a chip opens the edit sheet for that item (spec §6.2, A-10)', () => {
  const { host, cal } = mount();
  const chip = findAll(host, 'ntcal-chip').find((c) => /Organic Chemistry Lecture/.test(c.getAttribute('aria-label')));
  chip.click();

  const dialog = findOne(host, 'ntcal-sheet');
  assert.ok(dialog, 'the sheet is open');
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(findOne(host, 'ntcal-sheet-title').textContent, 'Edit event');
  const titleInput = findAll(host, 'ntcal-input').find((i) => i.getAttribute('aria-label') === 'Title');
  assert.equal(titleInput.value, 'Organic Chemistry Lecture', 'the form is seeded from the item');

  cal.closeSheet();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the sheet closed');
  cal.destroy();
});

test('+n more expands in place, and collapses again (spec §5.3)', () => {
  const { host, cal } = mount();
  const more = findAll(host, 'ntcal-more').find((b) => b.getAttribute('aria-expanded') === 'false');
  assert.ok(more, 'the fixture overflows at least one day');
  const date = more.dataset.ntcalMore;
  const cell = () => findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const chipsIn = (node) => findAll(node, 'ntcal-chip').length;

  const before = chipsIn(cell());
  more.click();
  assert.ok(chipsIn(cell()) > before, 'expansion reveals hidden chips');
  const collapse = findAll(host, 'ntcal-more').find((b) => b.dataset.ntcalMore === date);
  assert.equal(collapse.getAttribute('aria-expanded'), 'true');
  assert.match(collapse.textContent, /fewer/);

  collapse.click();
  assert.equal(chipsIn(cell()), before, 'collapsing hides them again');
  cal.destroy();
});

test('week, day and agenda render real layouts (spec §5.4, §5.5)', () => {
  const { host, cal } = mount({ width: 1200, agendaFilter: 'all' });
  assert.equal(cal.isNarrow(), false, 'a wide host is not narrow');

  cal.setView('week');
  assert.equal(findOne(host, 'ntcal-month'), null, 'the month grid is gone');
  const week = findOne(host, 'ntcal-tg');
  assert.ok(week, 'week grid present');
  assert.equal(week.dataset.ntcalView, 'week');
  assert.equal(findAll(host, 'ntcal-tg-dayhead').length, 7, 'seven day headers');
  assert.equal(findAll(host, 'ntcal-tg-col').length, 7, 'seven day columns');
  assert.ok(findAll(host, 'ntcal-tg-hourlabel').length > 0, 'the hour gutter is labelled');
  assert.ok(findAll(host, 'ntcal-event').length > 0, 'timed boxes rendered');
  assert.ok(findAll(host, 'ntcal-tg-alldaychip').length > 0, 'the all-day strip is rendered');
  assert.equal(findOne(host, 'ntcal-title').textContent, 'Feb 14 – Feb 20, 2027');

  cal.setView('day');
  assert.equal(findOne(host, 'ntcal-tg').dataset.ntcalView, 'day');
  assert.equal(findAll(host, 'ntcal-tg-dayhead').length, 1, 'one day header');
  assert.equal(findOne(host, 'ntcal-title').textContent, 'Tuesday, February 16, 2027');

  cal.setView('agenda');
  const agenda = findOne(host, 'ntcal-agenda');
  assert.ok(agenda, 'agenda list present');
  assert.equal(agenda.dataset.ntcalView, 'agenda');
  assert.equal(findAll(host, 'ntcal-agenda-day').length, 30, 'the 30-day horizon stays visible');
  assert.ok(findAll(host, 'ntcal-agenda-row').length > 0, 'agenda rows rendered');
  assert.ok(findAll(host, 'ntcal-agenda-empty').length > 0, 'empty days stay visible — a free day is information');
  assert.ok(findOne(host, 'ntcal-agenda-nav'), 'agenda carries its own load earlier/later controls');

  cal.setView('month');
  assert.ok(findOne(host, 'ntcal-month'), 'back to the month grid');
  assert.equal(findAll(host, 'ntcal-cell').length, 35);
});

test('narrow week collapses to one day column and gets its own day arrows (spec §5.6)', () => {
  const { host, cal } = mount({ width: 400 });
  assert.equal(cal.isNarrow(), true, 'a 400px host is narrow');

  cal.setView('week');
  assert.equal(findAll(host, 'ntcal-tg-col').length, 1, 'narrow week is a single day column');
  assert.equal(findOne(host, 'ntcal-title').textContent, 'Feb 16 – Feb 16, 2027');
  assert.equal(findOne(host, 'ntcal-dayarrows').hidden, false, 'day arrows are shown in narrow week');

  findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Next day').click();
  assert.equal(findOne(host, 'ntcal-title').textContent, 'Feb 17 – Feb 17, 2027');

  cal.setView('month');
  assert.equal(findOne(host, 'ntcal-dayarrows').hidden, true, 'day arrows hide outside narrow week');
});

test('getView / getData / getOccurrences / getSettings expose the documented shapes', () => {
  const { cal } = mount();
  const v = cal.getView();
  assert.equal(v.view, 'month');
  assert.equal(v.date, '2027-02-16');
  assert.deepEqual(v.range, { start: '2027-01-31', endExclusive: '2027-03-07' });
  assert.equal(v.dayCount, 35);

  const data = cal.getData();
  assert.match(data, /^\{\n  "format": "CALloy",/);
  assert.ok(data.endsWith('\n'));

  const occs = cal.getOccurrences();
  assert.ok(occs.length > 0);
  assert.ok(occs.every((o) => typeof o.key === 'string' && o.key.includes('@')));

  assert.equal(cal.getSettings().timezone, 'America/New_York');
  cal.destroy();
});

test('Next period rolls December into the new year (A-77)', () => {
  const { host, cal } = mount({ date: '2027-12-15' });
  findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Next period').click();
  assert.match(cal.getView().date, /^2028-01/);
  assert.equal(cal.getView().date, '2028-01-15', 'the day of month is preserved');
  cal.destroy();
});

test('Previous period rolls January back into the prior year', () => {
  const { host, cal } = mount({ date: '2027-01-15' });
  findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Previous period').click();
  assert.match(cal.getView().date, /^2026-12/);
  cal.destroy();
});

test('Next period clamps the day to the target month length (A-77)', () => {
  const { host, cal } = mount({ date: '2027-01-31' });
  findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Next period').click();
  assert.equal(cal.getView().date, '2027-02-28', 'January 31 + one month clamps to Feb 28, not Mar 3');
  cal.destroy();
});

test('setSetting commits the canonical document through onCommit', async () => {
  const { cal, commits } = mount();
  assert.equal(commits.length, 0);
  cal.setSetting('hideCompleted', true);
  // §8.3: commits are coalesced per frame, so onCommit fires on the next microtask.
  await Promise.resolve();
  assert.equal(commits.length, 1);
  assert.equal(cal.getSettings().hideCompleted, true);
  assert.match(commits[0], /"hideCompleted": true/);
  cal.destroy();
});

test('two mutations in one frame fire one onCommit (spec §8.3)', async () => {
  const { cal, commits } = mount();
  cal.setSetting('hideCompleted', true);
  cal.setSetting('dayStartHour', 8);
  await Promise.resolve();
  assert.equal(commits.length, 1, 'coalesced into a single write');
  assert.match(commits[0], /"hideCompleted": true/);
  assert.match(commits[0], /"dayStartHour": 8/);
  cal.destroy();
});

test('navigation changes the title and fires no commit (view state is not document state)', () => {
  const { host, cal, commits } = mount();
  const nextBtn = findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Next period');
  nextBtn.click();
  assert.equal(findOne(host, 'ntcal-title').textContent, 'March 2027');
  assert.equal(commits.length, 0);
  findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Previous period').click();
  assert.equal(findOne(host, 'ntcal-title').textContent, 'February 2027');
  cal.destroy();
});

test('setDocument replaces the document and re-renders', () => {
  const { host, cal } = mount();
  cal.setDocument(JSON.stringify({
    format: 'CALloy', version: 3, uid: 'x',
    settings: { timezone: 'Asia/Tokyo', firstDayOfWeek: 0 },
    categories: [], tasks: [], events: [],
  }));
  assert.equal(cal.getSettings().timezone, 'Asia/Tokyo');
  assert.equal(findAll(host, 'ntcal-cell').length, 35, 'Sunday-first February 2027 spans five weeks');
  cal.destroy();
});

test('setDocument(null) loads an empty calendar without saving, preserving view and focused day', async () => {
  const { cal, commits, host } = mount();
  const { cal: empty } = mount({ data: null });
  cal.setView('month', '2027-03-12');
  const view = cal.getView();
  cal.setSetting('hideCompleted', true); // A queued save of the old document must not leak.
  cal.setDocument(null);
  const actual = JSON.parse(cal.getData());
  const expected = JSON.parse(empty.getData());
  assert.ok(actual.uid);
  delete actual.uid;
  delete expected.uid;
  assert.deepEqual(actual, expected, 'same defaults and empty collections as initialization');
  assert.deepEqual(cal.getView(), view);
  assert.equal(findAll(host, 'ntcal-chip').length, 0);
  assert.deepEqual(cal.getIssues(), []);
  await Promise.resolve();
  assert.deepEqual(commits, [], 'neither old nor new document was committed');
  cal.setSetting('hideCompleted', true);
  await Promise.resolve();
  assert.equal(commits.length, 1, 'subsequent edits still commit');
});

test('a new edit immediately after setDocument(null) commits only the new document', async () => {
  const { cal, commits } = mount();
  cal.setSetting('hideCompleted', true);
  cal.setDocument(null);
  cal.setSetting('dayStartHour', 9);
  await Promise.resolve();
  assert.deepEqual(commits, [cal.getData()]);
  assert.equal(JSON.parse(commits[0]).settings.dayStartHour, 9);
});

test('setDocument rejects invalid non-null input without canceling a pending save', async () => {
  const { cal, commits } = mount();
  cal.setSetting('hideCompleted', true);
  const before = cal.getData();
  for (const value of [undefined, false, '{', { format: 'nope', version: 1 }]) {
    assert.throws(() => cal.setDocument(value), CalendarError);
    assert.equal(cal.getData(), before);
  }
  await Promise.resolve();
  assert.equal(commits.length, 1);
  assert.equal(commits[0], before);
});

test('a document with a bad format throws from createCalendar so the host can show its own message', () => {
  const host = fakeDocument.createElement('div');
  assert.throws(
    () => createCalendar(host, { data: { format: 'nope', version: 1 } }),
    (e) => e instanceof CalendarError && e.code === 'INVALID_DOCUMENT',
  );
  assert.throws(() => createCalendar(null), (e) => e.code === 'HOST_REQUIRED');
});

test('destroy empties the host and makes the instance loudly dead', () => {
  const { host, cal } = mount();
  assert.ok(host.children.length > 0);
  cal.destroy();
  assert.equal(host.children.length, 0);
  assert.throws(() => cal.getData(), (e) => e.code === 'DESTROYED');
  assert.throws(() => cal.destroy(), (e) => e.code === 'DESTROYED');
});

test('the document zone governs placement when the device is in another zone', () => {
  const { host, cal } = mount({ zone: 'America/Chicago' });
  assert.equal(findOne(host, 'ntcal-title').textContent, 'February 2027');
  cal.destroy();
});

// §8.1: "Hides all creation affordances and the sheet's mutating controls; browsing, task
// checkboxes also disabled, onCommit never fires." Every clause is asserted here, in both
// directions, because the flag was threaded through the views but read by none of them.
test('read-only closes every write path and never fires onCommit (spec §8.1)', async () => {
  const { host, cal, commits } = mount({ readOnly: true });
  assert.ok(findAll(host, 'ntcal-chip').length > 0, 'browsing still renders');

  // Creation affordance: an empty month cell opens nothing.
  findOne(host, 'ntcal-cell').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'an empty cell cannot open a creation sheet');

  // Browsing is unaffected: an existing item still opens, but without its mutating controls.
  findOne(host, 'ntcal-chip').click();
  assert.ok(findOne(host, 'ntcal-sheet'), 'viewing an item is still allowed');
  const buttons = findAll(host, 'ntcal-btn').map((b) => b.textContent);
  assert.ok(buttons.includes('Close'), 'the sheet can be dismissed');
  assert.ok(!buttons.includes('Save') && !buttons.includes('Delete'), 'the sheet has no mutating controls');

  // The toolbar's Hide completed writes `settings`, so it is disabled rather than ignored.
  const hideBtn = findOne(host, 'ntcal-hidecompleted');
  assert.notEqual(hideBtn.getAttribute('disabled'), null, 'Hide completed is disabled');
  hideBtn.click();

  // Task checkboxes are disabled in the DOM, and the keyboard path is closed too.
  cal.setView('agenda');
  const checks = findAll(host, 'ntcal-agenda-check');
  assert.ok(checks.length > 0, 'the fixture has tasks to toggle');
  assert.ok(
    checks.every((c) => c.getAttribute('disabled') !== null),
    'every task checkbox is disabled',
  );
  checks[0].checked = !checks[0].checked;
  checks[0].dispatchEvent({ type: 'change', target: checks[0] });

  // §8.3: a commit would land on the next microtask. None may.
  await Promise.resolve();
  assert.equal(commits.length, 0, 'onCommit never fires in read-only mode');
  assert.match(findOne(host, 'ntcal-status').textContent, /read-only/i, 'the blocked write explains itself');
  cal.destroy();
});

// The control group for the test above: the same assertions, inverted, so a fix that blocked
// writes everywhere cannot pass. Each half gets its own mount - the agenda checkbox is read
// before anything else happens to the instance, so the per-minute now-line re-render cannot
// land between setView() and the lookup.
test('a read-write mount keeps the affordances read-only mode closes', async () => {
  const first = mount();
  first.cal.setView('agenda');
  const check = findOne(first.host, 'ntcal-agenda-check');
  assert.notEqual(check, null, 'the checkbox exists');
  assert.equal(check.getAttribute('disabled'), null, 'the checkbox is live');
  check.checked = !check.checked;
  check.dispatchEvent({ type: 'change', target: check });
  await Promise.resolve();
  assert.equal(first.commits.length, 1, 'the toggle reaches the host');
  first.cal.destroy();

  const second = mount();
  findOne(second.host, 'ntcal-cell').click();
  assert.ok(findOne(second.host, 'ntcal-sheet'), 'an empty cell opens a creation sheet');
  assert.ok(
    findAll(second.host, 'ntcal-btn').map((b) => b.textContent).includes('Save'),
    'the sheet can save',
  );
  second.cal.destroy();
});

// The sheet hides its Repeat interval/until inputs with `hidden` when the item does not repeat.
// A real browser cannot focus those, and the sheet's Tab handler calls preventDefault() before
// moving focus, so listing a hidden control would dead-end the ring (spec A-56/A-57).
test('Tab inside the sheet skips the controls it hides', () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'new', date: '2027-02-16' });
  const sheet = findOne(host, 'ntcal-sheet');
  assert.ok(sheet, 'sheet dialog present');

  const byAria = (label) => {
    const hits = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child.getAttribute?.('aria-label') === label) hits.push(child);
        walk(child);
      }
    };
    walk(sheet);
    return hits[0] ?? null;
  };

  const freq = byAria('Repeat');
  const interval = byAria('Repeat interval');
  const until = byAria('Repeat until');
  assert.ok(freq && interval && until, 'the repeat fields are in the dialog');
  assert.equal(interval.parentNode.hidden, true, 'the Repeat interval starts hidden');
  assert.equal(until.parentNode.hidden, true, 'the Repeat until field starts hidden');

  resetFocus();
  freq.focus();
  freq.keydown('Tab');
  const focused = getActiveElement();
  assert.ok(focused, 'Tab moved focus somewhere');
  assert.notEqual(focused, interval, 'Tab must not land on the hidden Repeat interval');
  assert.notEqual(focused, until, 'Tab must not land on the hidden Repeat until field');

  cal.destroy();
});

// Spec §6.4: "The agenda's Hide completed hides per-occurrence completions for the day, never the
// series." The fixture covers both kinds of completion: "Lab report" is completed as a series, and
// the recurring "Journal" is completed on 2027-02-24 alone via its `completions` map.
test('the Agenda hides completed occurrences, one at a time, never the whole series', () => {
  const { host, cal } = mount();
  cal.setView('agenda');
  const rows = () => findAll(host, 'ntcal-agenda-row');
  const journalKeys = () => rows().filter((r) => r.dataset.itemId === 't_journal_task').map((r) => r.dataset.occKey);

  // One series-level (the lab report) and two per-occurrence: the Journal on Feb 24 and the
  // quiz on Feb 18 (t_quiz, a timed weekly task whose completion is keyed by its local date — plan A-88).
  const done = () => findAll(host, 'ntcal-agenda-row--done').map((r) => r.dataset.occKey);
  assert.deepEqual(done(), ['t_quiz@2027-02-18', 't_labrep@2027-02-19', 't_journal_task@2027-02-24']);
  const before = rows().length;

  cal.setSetting('hideCompleted', true);

  assert.equal(findAll(host, 'ntcal-agenda-row--done').length, 0, 'removed from the list, not dimmed');
  assert.equal(rows().length, before - 3, 'exactly the three completed rows left');
  assert.ok(journalKeys().length >= 4, 'the rest of the Journal series stays visible');
  assert.ok(!journalKeys().includes('t_journal_task@2027-02-24'), 'only the completed day is hidden');
  assert.ok(rows().some((r) => r.dataset.occKey === 't_quiz@2027-02-25'), 'and the next quiz stays');

  cal.setSetting('hideCompleted', false);
  assert.equal(findAll(host, 'ntcal-agenda-row--done').length, 3, 'filtering, not deleting');
});

// D2 (§5.6, A-80): a host width of 0 — a hidden tab, or before the first layout — is "not measured
// yet", not narrow. Against the pre-fix `read() < breakpoint` the initial value here is `true`,
// so the first assertion fails and the component collapses into narrow mode on load.
test('A-80: zero host width is not narrow, a real sub-breakpoint width is (§5.6)', () => {
  const host = { clientWidth: 0 };
  const reported = [];
  const controller = createNarrowController(host, (on) => reported.push(on), { ResizeObserver: null });

  assert.equal(controller.isNarrow(), false, 'width 0 is unknown, not narrow');
  host.clientWidth = 500;
  assert.equal(controller.measure(), true, '500px is narrow');
  host.clientWidth = 900;
  assert.equal(controller.measure(), false, '900px is wide');
  assert.deepEqual(reported, [true, false], 'each crossing reported once');
  controller.disconnect();
});

test('A-80: a calendar mounted at width 0 keeps its document default view, not Agenda', () => {
  const { cal } = mount({ width: 0 });
  assert.equal(cal.isNarrow(), false, 'zero width does not force narrow mode');
  assert.equal(cal.getView().view, 'month', 'the document default view is kept');
});

// §8.2 readOnly / §6.2 read-only row: the public API cannot write when the component is
// read-only. setSetting() must return before normalizing, before touching the document and
// before commit — so getSettings() is unchanged, onCommit never fires and the calendar is clean.
test('setSetting is a no-op when mounted read-only (§8.2/§6.2)', () => {
  const { cal, commits } = mount({ readOnly: true });
  const before = cal.getSettings().timezone;
  assert.equal(before, 'America/New_York', 'fixture starts in New York time');

  cal.setSetting('timezone', 'Europe/London');

  assert.equal(cal.getSettings().timezone, 'America/New_York', 'the setting did not change');
  assert.equal(commits.length, 0, 'onCommit did not fire');
  assert.equal(cal.isDirty(), false, 'the calendar stays clean');
});

// Positive control for the test above: the same call on a writable calendar DOES land, proving
// the guard (not a broken mount or an unexercised path) is what suppresses the write.
test('setSetting works normally when the calendar is writable', async () => {
  const { cal, commits } = mount();
  cal.setSetting('timezone', 'Europe/London');
  assert.equal(cal.getSettings().timezone, 'Europe/London', 'the setting changed');
  // §8.3: commits are coalesced per frame, so onCommit fires on the next microtask.
  await Promise.resolve();
  assert.equal(commits.length, 1, 'onCommit fired exactly once');
});

// ------------------------------------------------------------------------------------------------
// §6.5 Accessible structure (semantic HTML first). The fake DOM has no accessibility tree, so these
// read tag names and the explicit `role` / `aria-*` attributes the views write.
// ------------------------------------------------------------------------------------------------

const roleOf = (node) => node?.getAttribute?.('role') ?? null;

function withRole(node, role, out = []) {
  if (node.nodeType === 1 && roleOf(node) === role) out.push(node);
  for (const child of node.children || []) withRole(child, role, out);
  return out;
}

/** Every element in a subtree, root included, in document order. */
function allElements(node, out = []) {
  if (node.nodeType === 1) out.push(node);
  for (const child of node.children || []) allElements(child, out);
  return out;
}

test('§6.5 Month: semantic HTML — a labelled section of week containers holding <article> day cells', () => {
  const { host, cal } = mount();
  const month = findOne(host, 'ntcal-month');
  const title = findOne(host, 'ntcal-title');
  assert.equal(month.tagName, 'SECTION');
  assert.equal(roleOf(month), null, 'no role="grid": a <section> with a name is already a region landmark');
  assert.ok(title.getAttribute('id'), 'the toolbar title has an id');
  assert.equal(month.getAttribute('aria-labelledby'), title.getAttribute('id'), 'labelled by the toolbar title');

  // No ARIA grid vocabulary — no explicit role at all — anywhere in the view.
  const everything = allElements(month);
  for (const role of ['grid', 'row', 'gridcell', 'columnheader', 'rowheader']) {
    assert.equal(withRole(month, role).length, 0, `no role="${role}"`);
  }
  assert.equal(everything.filter((n) => n.getAttribute('aria-selected') !== null).length, 0, 'no aria-selected');
  assert.deepEqual(everything.filter((n) => roleOf(n) !== null).map((n) => `${n.className}[role=${roleOf(n)}]`), [], 'no element carries a role');
  assert.equal(findAll(month, 'ntcal-month-row').length, 0, 'the display:contents row wrapper is gone');

  // The weekday bar is decoration: hidden from AT, plain text, no aria-label on role-less divs.
  const [head, ...weeks] = month.children;
  assert.ok(head.classList.contains('ntcal-month-head'));
  assert.equal(head.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(head.children.map((c) => c.textContent), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
  assert.ok(head.children.every((c) => c.getAttribute('aria-label') === null && roleOf(c) === null));

  // Week containers: no role; seven day cells as direct children and nothing else — the ribbons
  // live INSIDE the day cells they start in, so there is no band overlay or extra week child.
  assert.equal(weeks.length, 5, 'February 2027: five Sunday-first weeks');
  const cells = [];
  for (const week of weeks) {
    assert.ok(week.classList.contains('ntcal-month-week'));
    assert.equal(roleOf(week), null, 'the week container carries no role');
    const days = [...week.children].filter((c) => c.classList.contains('ntcal-cell'));
    assert.equal(days.length, 7, 'seven day cells per week');
    assert.equal(week.children.length, 7, 'nothing else in a week container');
    cells.push(...days);
  }
  assert.equal(cells.length, findAll(host, 'ntcal-cell').length, 'every day cell sits directly in a week container');

  for (const cell of cells) {
    const date = cell.dataset.ntcalDate;
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/, 'the cell keeps its data-ntcal-date hook (roving tabindex, focus restore)');
    assert.equal(cell.tagName, 'ARTICLE', 'the cell is a native <article>: neither a button nor a link');
    assert.ok(cell.getAttribute('tabindex') !== null, 'the cell takes part in the roving tabindex');
    assert.match(cell.getAttribute('aria-label'), /^\w+day, \w+ \d{1,2}, \d{4}, \d+ items?/, `${date}: the label names the day and its item count`);
    // A ribbon week puts its segment(s) first in the cell, then the day number, then the chips.
    const kids = [...cell.children];
    const num = kids.find((c) => c.classList.contains('ntcal-daynum'));
    const chips = kids.find((c) => c.classList.contains('ntcal-chips'));
    assert.ok(num && chips, `${date}: the cell holds a day number and a chip list`);
    for (const ribbon of kids.filter((c) => c.classList.contains('ntcal-ribbon'))) {
      assert.equal(ribbon.tagName, 'BUTTON', 'a ribbon segment is a native button');
      assert.ok(ribbon.getAttribute('aria-label'), 'the ribbon is labelled');
      assert.ok(kids.indexOf(ribbon) < kids.indexOf(num), `${date}: the ribbon comes before the day number`);
    }
    assert.equal(num.tagName, 'BUTTON');
    assert.match(num.getAttribute('aria-label'), /^\w+day, \w+ \d{1,2}, \d{4}$/);
    for (const node of chips.children) {
      assert.equal(node.tagName, 'BUTTON', 'chips and +n more are native buttons');
      if (node.classList.contains('ntcal-chip')) assert.ok(node.getAttribute('aria-label'), 'every chip is labelled');
      if (node.classList.contains('ntcal-more')) assert.match(node.getAttribute('aria-expanded'), /^(true|false)$/);
    }
  }
  const feb18 = cells.find((c) => c.dataset.ntcalDate === '2027-02-18');
  assert.match(feb18.getAttribute('aria-label'), /^Thursday, February 18, 2027, \d+ items: .*Organic Chemistry Lecture, 9:00 AM – 10:15 AM, Organic Chemistry/);

  // Multi-day events are continuous ribbons: e_midterm_period (Feb 22–26) is ONE segment for the
  // week row, hosted by the FIRST covered day's cell, labelled with the whole span.
  const midtermRibbons = findAll(month, 'ntcal-ribbon').filter((r) => r.dataset.itemId === 'e_midterm_period');
  assert.equal(midtermRibbons.length, 1, 'Feb 22–26 sits in one week row: one segment, one title');
  const midterm = midtermRibbons[0];
  assert.equal(midterm.tagName, 'BUTTON');
  assert.ok(midterm.dataset.occKey && midterm.dataset.itemId, 'the ribbon keeps its data-occ-key / data-item-id hooks');
  const feb22 = cells.find((c) => c.dataset.ntcalDate === '2027-02-22');
  assert.ok([...feb22.children].includes(midterm), 'the segment sits inside the first covered day cell');
  assert.equal(midterm.getAttribute('aria-label'),
    'Midterm period, Monday, February 22, 2027 to Friday, February 26, 2027, all day, Uncategorized');
  // It never double-paints as a chip, and no other cell hosts it.
  assert.ok(!findAll(month, 'ntcal-chip').some((c) => c.dataset.itemId === 'e_midterm_period'),
    'a multi-day event is a ribbon, not a chip');

  midterm.click();
  assert.ok(findOne(host, 'ntcal-sheet'), 'a ribbon opens its occurrence');
  cal.closeSheet();
});

test('§6.4 Month: focus returns to the week row a multi-day ribbon was on, not the span start', () => {
  // The Feb 20–26 span crosses the week-row boundary, so ONE occurrence paints TWO segments
  // (row Feb 15–21 hosted by 02-20, row Feb 22–28 hosted by 02-22) under ONE occurrence key.
  const doc = docWithLocal({
    events: [{ id: 'e_span', title: 'Lab rotation', allDay: true, start: '2027-02-20', end: '2027-02-26' }],
  });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: '2027-02-16' });
  const cellOf = (date) => findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const ribbonOf = (date) => findAll(cellOf(date), 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e_span');
  const dateOf = (node) => { for (let n = node; n; n = n.parentNode) if (n.dataset?.ntcalDate) return n.dataset.ntcalDate; return null; };

  assert.ok(ribbonOf('2027-02-20'), 'the first row hosts its segment on 02-20');
  const second = ribbonOf('2027-02-22');
  assert.ok(second, 'the second row hosts its segment on 02-22');
  assert.equal(second.dataset.occKey, ribbonOf('2027-02-20').dataset.occKey, 'one occurrence key across the two rows');

  // A key-only restore would land on the FIRST row. The focus identity is key + the day cell.
  second.focus();
  cal.focusDate('2027-02-16'); // host-driven change of the same month: a full re-render
  const afterRender = getActiveElement();
  assert.equal(afterRender, ribbonOf('2027-02-22'), 'the re-render puts focus back on the SAME row\u0027s segment');
  assert.equal(dateOf(afterRender), '2027-02-22');

  // The sheet path: opening the later segment and closing the sheet returns focus to that row too.
  const later = ribbonOf('2027-02-22');
  later.focus();
  later.click();
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet opened from the second row\u0027s ribbon');
  cal.closeSheet();
  assert.equal(getActiveElement(), later, 'closing the sheet returns focus to the segment that was opened');
  assert.equal(dateOf(getActiveElement()), '2027-02-22');
  cal.destroy();
});

test('§6.4 Month: SAVING a multi-day event opened from a later week-row segment returns focus to that row', () => {
  const doc = docWithLocal({
    events: [{ id: 'e_span', title: 'Lab rotation', allDay: true, start: '2027-02-20', end: '2027-02-26' }],
  });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: '2027-02-16' });
  const cellOf = (date) => findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const ribbonOf = (date) => findAll(cellOf(date), 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e_span');

  // The save paths refocus by ITEM ID (unchanged) and OCCURRENCE KEY (changed) — each painted on
  // two rows. Opened from the SECOND segment (hosted 02-28): a key/id-only lookup lands on the
  // first row (02-24) instead.
  const second = ribbonOf('2027-02-22');
  second.focus();
  second.keydown('Enter');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet opened from the later segment');
  findOne(host, 'ntcal-sheet-save').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save closed the sheet');
  assert.equal(getActiveElement(), ribbonOf('2027-02-22'),
    'an unchanged save returns focus to the segment it was opened from — not the first row');

  // A CHANGED save commits and re-renders — the focus contract must survive the swap.
  const again = ribbonOf('2027-02-22');
  again.focus();
  again.keydown('Enter');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet reopened');
  const titleInput = findAll(host, 'ntcal-input').find((i) => i.getAttribute('aria-label') === 'Title');
  titleInput.value = 'Lab rotation (edited)';
  findOne(host, 'ntcal-sheet-save').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save closed the sheet');
  assert.equal(getActiveElement(), ribbonOf('2027-02-22'),
    'a changed occurrence save returns focus to the row it was opened from');
  cal.destroy();
});

test('§6.4 Month: a save that empties the origin row falls back to the FIRST visible segment, else the origin day', () => {
  const doc = docWithLocal({
    events: [{ id: 'e_span', title: 'Lab rotation', allDay: true, start: '2027-02-20', end: '2027-02-26' }],
  });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: '2027-02-16' });
  const cellOf = (date) => findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const ribbonOf = (date) => findAll(cellOf(date), 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e_span');
  const field = (label) => findAll(host, 'ntcal-input').find((n) => n.getAttribute('aria-label') === label);

  // The span shrinks to Feb 20–21 while the sheet was opened on the second row's segment (hosted
  // 02-22): the origin cell no longer holds the event, but the first row's segment remains. The
  // fallback is the FIRST visible occurrence in document order — 02-20, not the last.
  const second = ribbonOf('2027-02-22');
  second.focus();
  second.keydown('Enter');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet opened from 02-22');
  field('End date').value = '2027-02-21';
  findOne(host, 'ntcal-sheet-save').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'saved and closed');
  assert.equal(ribbonOf('2027-02-22'), undefined, '02-22 is no longer covered');
  assert.equal(getActiveElement(), ribbonOf('2027-02-20'),
    'focus fell back to the FIRST visible segment of the span, not the last');

  // The whole span moves to March: nothing of it is visible any more. The appropriate day — the
  // origin day the sheet was opened from — takes focus.
  const single = ribbonOf('2027-02-20');
  assert.ok(single, 'the shrunk span is one segment hosted by 02-20');
  single.focus();
  single.keydown('Enter');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet reopened');
  field('Start date').value = '2027-03-22';
  field('End date').value = '2027-03-26';
  findOne(host, 'ntcal-sheet-save').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'saved and closed');
  assert.ok(!findAll(host, 'ntcal-ribbon').some((r) => r.dataset.itemId === 'e_span'),
    'no segment of the event remains in the February view');
  assert.equal(getActiveElement()?.dataset?.ntcalDate, '2027-02-20',
    'focus landed on the day cell the sheet was opened from');
  cal.destroy();
});

test('§6.5 Month: today, ribbon continuation marks and truncated marks are carried in labels, not decoration', async () => {
  const { renderMonth } = await import('../../src/calloy/view-month.js');
  const dates = ['2027-02-15', '2027-02-16', '2027-02-17', '2027-02-18', '2027-02-19', '2027-02-20', '2027-02-21'];
  const day = (date, extra = {}) => ({
    date, inMonth: true, inTerm: true, isToday: false, chips: [], hiddenChips: [], hiddenCount: 0, collapsedCount: 0, expanded: false, totalCount: 0, ...extra,
  });
  const chip = {
    key: 't_x@2027-02-18', itemId: 't_x', title: 'Long series', palette: 'pine', kind: 'task', allDay: false, dateOnly: true,
    done: false, start: { date: '2027-02-18' }, endExclusive: null, itemTime: null, categoryName: 'Calculus II', truncated: true,
    firstDay: '2027-02-18', lastDay: '2027-02-18',
  };
  // Multi-day spans are ONE weekly segment each, painted inside the FIRST covered day's cell:
  // Field trip starts before the row («), Exam block runs past it (») and is truncated.
  const ribbon = (itemId, title, firstDay, lastDay, startCol, colSpan, truncated) => ({
    key: `${itemId}@${firstDay}`, itemId, title, palette: 'amber', kind: 'event', allDay: true, dateOnly: false,
    done: false, start: null, endExclusive: null, itemTime: null, categoryName: 'Uncategorized', truncated,
    firstDay, lastDay, startCol, colSpan,
    continuesPrev: firstDay < dates[0], continuesNext: lastDay > dates[6],
    pastTerm: false, lane: 0,
  });
  const trip = ribbon('e_trip', 'Field trip', '2027-02-11', '2027-02-17', 0, 3, false);
  const exam = ribbon('e_long', 'Exam block', '2027-02-19', '2027-02-23', 4, 3, true);
  const plan = {
    geometry: { chipsPerDay: 4, ribbonHeight: 16, ribbonGap: 2 },
    weeks: [{
      dates,
      ribbons: [trip, exam],
      ribbonLanes: 1,
      ribbonPad: 18,
      // Every day of this row is covered by exactly one ribbon; 02-18 also holds today's task chip.
      days: dates.map((d) => day(d, d === '2027-02-18'
        ? { isToday: true, chips: [chip], totalCount: 1 }
        : { totalCount: 1 })),
    }],
  };
  const container = fakeDocument.createElement('div');
  const month = renderMonth(container, { plan, locale: 'en-US', titleId: 'ntcal-title-x', callbacks: {} });
  assert.equal(month.getAttribute('aria-labelledby'), 'ntcal-title-x');

  const nums = findAll(month, 'ntcal-daynum');
  assert.deepEqual(nums.filter((n) => n.getAttribute('aria-current') === 'date').map((n) => n.getAttribute('aria-label')),
    ['Thursday, February 18, 2027'], 'aria-current="date" on today only');
  assert.ok(findAll(month, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-18').classList.contains('ntcal-cell--today'));

  const cellOf = (date) => findAll(month, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const ribbonOf = (date, itemId) => findAll(cellOf(date), 'ntcal-ribbon').find((r) => r.dataset.itemId === itemId);

  // One segment per week row, hosted by the FIRST covered day of the row; the edge days carry the
  // « / » marks and the label says the whole span plus which way the row continues.
  const tripSeg = ribbonOf('2027-02-15', 'e_trip');
  assert.ok(tripSeg, 'the Field trip segment is hosted by the row\u0027s first covered day');
  assert.equal(tripSeg.textContent, '« Field trip', 'the visible continuation mark precedes the title');
  assert.equal(tripSeg.getAttribute('aria-label'),
    'Field trip, Thursday, February 11, 2027 to Wednesday, February 17, 2027, all day, Uncategorized, continued from the previous day');
  const examSeg = ribbonOf('2027-02-19', 'e_long');
  assert.ok(examSeg, 'the Exam block segment is hosted by the row\u0027s first covered day');
  assert.equal(examSeg.textContent, 'Exam block »⚠', 'the visible continuation mark follows the title, then the truncated mark');
  assert.equal(examSeg.getAttribute('aria-label'),
    'Exam block, Friday, February 19, 2027 to Tuesday, February 23, 2027, all day, Uncategorized, continues to the next day, truncated');
  // The span is never double-painted as a chip on the days it covers.
  assert.ok(!findAll(month, 'ntcal-chip').some((c) => c.dataset.itemId === 'e_trip' || c.dataset.itemId === 'e_long'),
    'multi-day events are ribbons, not chips');

  // §6.5: never an aria-label on a role-less span — the ⚠ mark is aria-hidden and the label says it.
  const marks = findAll(month, 'ntcal-truncated');
  assert.equal(marks.length, 2, 'the truncated ribbon is marked once, plus the task chip');
  for (const mark of marks) {
    assert.equal(mark.getAttribute('aria-hidden'), 'true');
    assert.equal(mark.getAttribute('aria-label'), null);
    assert.equal(mark.textContent, '⚠');
  }
  assert.equal(findAll(cellOf('2027-02-18'), 'ntcal-chip')[0].getAttribute('aria-label'), 'Long series, due Calculus II, truncated');
  assert.match(cellOf('2027-02-18').getAttribute('aria-label'), /^Thursday, February 18, 2027, 1 item: Long series, due Calculus II, truncated$/);
  // A covered day's label names its ribbon too — every item on the day is nameable (§6.5).
  assert.match(cellOf('2027-02-16').getAttribute('aria-label'), /^Tuesday, February 16, 2027, 1 item: Field trip, Thursday, February 11, 2027 to Wednesday, February 17, 2027, all day, Uncategorized, continued from the previous day$/);
});

test('§6.5 Month: a timed multi-day ribbon shows its start time and names the full range', () => {
  const doc = docWithLocal({
    events: [
      { id: 'e_overnight', title: 'Gallery night', allDay: false, start: '2027-02-20T22:00', end: '2027-02-22T02:00' },
      { id: 'e_adays', title: 'Adays', allDay: true, start: '2027-02-20', end: '2027-02-22' },
    ],
  });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: '2027-02-16' });

  // The timed span Feb 20 22:00 → Feb 22 02:00 crosses the Monday-first row edge: one segment
  // per week row, BOTH showing the visible start time and naming the whole run in their label.
  const timed = findAll(host, 'ntcal-ribbon').filter((r) => r.dataset.itemId === 'e_overnight');
  assert.equal(timed.length, 2, 'one segment per week row the span touches');
  for (const r of timed) {
    const t = findAll(r, 'ntcal-chip-time')[0];
    assert.ok(t, 'the timed ribbon shows a visible start time');
    assert.equal(t.textContent, '10pm', 'the visible time is the compact start time');
    // The whole run is named on every segment, plus the row-edge continuation it carries.
    assert.match(r.getAttribute('aria-label'),
      /Gallery night, Saturday, February 20, 2027 10:00 PM to Monday, February 22, 2027 2:00 AM, Uncategorized(, (continued from the previous|continues to the next) day)?$/);
  }
  assert.match(timed[0].getAttribute('aria-label'), /continues to the next day$/, 'the first row\u0027s segment runs past the row edge');
  assert.match(timed[1].getAttribute('aria-label'), /continued from the previous day$/, 'the second row\u0027s segment comes from the previous row');

  // An all-day ribbon shows no time at all and keeps its date-span-only label.
  const allDayRibbon = findAll(host, 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e_adays');
  assert.ok(allDayRibbon, 'the all-day span paints its own ribbon');
  assert.equal(findAll(allDayRibbon, 'ntcal-chip-time').length, 0, 'an all-day ribbon shows no time');
  assert.match(allDayRibbon.getAttribute('aria-label'),
    /^Adays, Saturday, February 20, 2027 to Monday, February 22, 2027, all day, Uncategorized(, (continued from the previous|continues to the next) day)?$/);
  cal.destroy();
});

test('§6.5 Agenda: an ol of days, each an li with an h3 and a ul of item rows', () => {
  const { host, cal } = mount({ agendaFilter: 'all' });
  cal.setView('agenda');
  const agenda = findOne(host, 'ntcal-agenda');
  const ol = agenda.children.find((c) => c.tagName === 'OL');
  assert.ok(ol, 'the days are an ol');
  assert.equal(ol.children.length, 30, 'one li per day of the horizon');

  let rowsSeen = 0;
  for (const li of ol.children) {
    assert.equal(li.tagName, 'LI');
    assert.ok(li.classList.contains('ntcal-agenda-day'), 'the day class moved onto the li');
    assert.match(li.dataset.ntcalDate, /^\d{4}-\d{2}-\d{2}$/, 'the li keeps data-ntcal-date');
    const [h3, body, ...rest] = li.children;
    assert.equal(rest.length, 0);
    assert.equal(h3.tagName, 'H3');
    assert.ok(h3.getAttribute('id'), 'the date header has an id');
    if (body.tagName === 'UL') {
      assert.equal(body.getAttribute('aria-labelledby'), h3.getAttribute('id'), 'the ul is labelled by its date header');
      for (const row of body.children) {
        assert.equal(row.tagName, 'LI');
        assert.ok(row.classList.contains('ntcal-agenda-row') && row.dataset.itemId && row.dataset.occKey, 'item rows keep their hooks');
        rowsSeen += 1;
      }
    } else {
      assert.ok(body.classList.contains('ntcal-agenda-empty'), 'a day without rows says so');
    }
  }
  assert.ok(rowsSeen > 0, 'the horizon has item rows');
  assert.equal(withRole(agenda, 'grid').length + withRole(agenda, 'gridcell').length, 0, 'plain list semantics, no grid');

  // §6.5 "dots and ↻ marks are aria-hidden" — never an aria-label on a role-less span.
  const recur = findAll(agenda, 'ntcal-agenda-recur');
  assert.ok(recur.length > 0, 'the horizon has recurring rows');
  for (const mark of recur) {
    assert.equal(mark.getAttribute('aria-hidden'), 'true');
    assert.equal(mark.getAttribute('aria-label'), null);
  }
});

test('§6.5 Agenda heading ids are instance-scoped and stable across re-renders', () => {
  const a = mount();
  const b = mount();
  a.cal.setView('agenda');
  b.cal.setView('agenda');
  const ids = (host) => findAll(host, 'ntcal-agenda-dayhead').map((h) => h.getAttribute('id'));
  const idsA = ids(a.host);
  const idsB = ids(b.host);
  assert.equal(new Set(idsA).size, idsA.length, 'unique within one calendar');
  assert.deepEqual(idsA.filter((id) => idsB.includes(id)), [], 'two calendars on one page share no id');

  a.cal.setView('month');
  a.cal.setView('agenda');
  assert.deepEqual(ids(a.host), idsA, 'a re-render keeps the same ids');
});

test('§6.5 notices: an unchanged notice set keeps its status nodes across re-renders', () => {
  const { host, cal } = mount();
  cal.setSetting('hideCompleted', true);
  const region = findOne(host, 'ntcal-notice');
  assert.equal(roleOf(region), 'status');
  const before = [...region.children];
  assert.ok(before.length >= 1, 'the Hide completed notice is showing');

  let mutations = 0;
  for (const method of ['appendChild', 'removeChild', 'insertBefore']) {
    const original = region[method];
    region[method] = function spy(...args) { mutations += 1; return original?.apply(this, args); };
  }

  cal.setView('week');
  cal.setView('agenda');
  findAll(host, 'ntcal-btn').find((btn) => btn.getAttribute('aria-label') === 'Next period').click();
  cal.setView('month');

  assert.equal(region.children.length, before.length);
  region.children.forEach((node, i) => assert.equal(node, before[i], `notice ${i} is the same element instance`));
  assert.equal(mutations, 0, 'four re-renders, no DOM mutation in the status region');
});

test('§6.5 notices: when the set changes, a notice that stays keeps its node', () => {
  // February holds more occurrences than a view shows; March holds none.
  const { host, cal } = mount({
    data: seriesDoc({
      settings: { timezone: 'America/New_York', hideCompleted: true },
      events: Array.from({ length: LIMITS.maxOccurrencesInView + 1 }, (_, i) => (
        { id: `e${i}`, title: `E${i}`, start: '2027-02-16', end: '2027-02-16', allDay: true }
      )),
    }),
  });
  const region = findOne(host, 'ntcal-notice');
  const line = (re) => region.children.find((n) => re.test(n.textContent));
  const hideLine = line(/Hide completed is on/);
  assert.ok(hideLine);
  assert.ok(line(/Showing the first/), 'the occurrence cap is announced');

  cal.focusDate('2027-03-16');
  assert.ok(!line(/Showing the first/), 'the stale notice is removed');
  assert.equal(line(/Hide completed is on/), hideLine, 'the remaining notice was not re-created');
});

// --- §4.5 / A-6: a device-zone mismatch lives in the gear menu, not on the page -------------------

for (const readOnly of [false, true]) {
  test(`A-6: a device-zone mismatch puts no line or link under the toolbar (readOnly: ${readOnly})`, () => {
    for (const zoneDisplay of ['document', 'device']) {
      const { host } = mount({
        zone: 'America/New_York', readOnly, data: zoneDoc({ timezone: 'Europe/London', zoneDisplay }),
      });
      const notice = findOne(host, 'ntcal-notice');
      assert.equal(notice.hidden, true, 'no notice is raised');
      assert.equal(notice.children.length, 0);
      assert.equal(findOne(host, 'ntcal-status').children.length, 0, 'the idle status region is empty');
      assert.equal(findAll(host, 'ntcal-zonechip').length, 1, 'the gear menu is the only zone display control');
      assert.equal(findOne(host, 'ntcal-zonechip').parentNode, findOne(host, 'ntcal-gearmenu'));
    }
  });
}

test('A-6: with a zone mismatch the gear still toggles the display zone and can adopt the device zone', async () => {
  const { host, cal, commits } = mount({ data: zoneDoc({ timezone: 'Europe/London' }) }); // device: New York
  const gear = findOne(host, 'ntcal-gearbtn');
  const chip = findOne(host, 'ntcal-zonechip');

  gear.click();
  chip.click();
  await Promise.resolve();
  assert.equal(cal.getSettings().zoneDisplay, 'device');
  assert.equal(cal.getSettings().timezone, 'Europe/London', 'the display toggle leaves the stored zone alone');

  findOne(host, 'ntcal-zonepick').click();
  pickZone(host, 'America/New_York');
  findOne(host, 'ntcal-sheet-save').click();
  await Promise.resolve();
  assert.equal(commits.length, 2, 'one commit for the toggle, one for the zone');
  assert.equal(JSON.parse(commits[1]).settings.timezone, 'America/New_York', 'the device zone is adopted');
});

/** §3.5/A-31: the 80 % size warning is evaluated wherever the canonical text already exists, and
 *  it must stay a SINGLE notice — a duplicate per commit would grow getIssues() without bound. */
test('§3.5: the 80% size notice is emitted once and not duplicated by later commits', () => {
  // An unknown top-level key is preserved verbatim (§3.6 / A-27) and counts toward the canonical
  // byte budget — a description cannot serve here, because §3.4 truncates it to 4000 chars.
  const data = JSON.stringify({
    format: 'CALloy',
    version: 3,
    uid: 'test-uid-0000-4000-8000-000000000000',
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1 },
    categories: [],
    events: [{ id: 'e_big', title: 'Big', start: '2027-03-01', end: '2027-03-01', allDay: true }],
    tasks: [],
    'x-big': 'x'.repeat(1_250_000),
  });
  const { cal } = mount({ data, maxSerializedBytes: 1_500_000 });
  const sizeNotices = () => cal.getIssues().filter((i) => i.code === 'document_size');
  assert.equal(sizeNotices().length, 1, 'one notice after load');
  assert.ok(sizeNotices()[0].bytes > 1_200_000, 'reports the canonical byte count');
  cal.setSetting('firstDayOfWeek', 0);
  cal.setSetting('firstDayOfWeek', 1);
  assert.equal(sizeNotices().length, 1, 'still exactly one notice after two commits');
});

/** The counterpart: a small document must never carry the notice. */
test('§3.5: a document under 80% of the limit carries no size notice', () => {
  const { cal } = mount();
  assert.equal(cal.getIssues().filter((i) => i.code === 'document_size').length, 0);
});

/** §8.3 (corrected): `getIssues()` and the onCommit payload are SNAPSHOTs — same contents, fresh
 *  array. A host must not be able to mutate the component's issue list through the public API. */
test('§8.3: mutating the arrays from getIssues()/onCommit does not affect the component', async () => {
  // Same oversized document as above, so the component carries exactly one real issue.
  const data = JSON.stringify({
    format: 'CALloy',
    version: 3,
    uid: 'test-uid-0000-4000-8000-000000000001',
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1, hideCompleted: true },
    categories: [],
    events: [{ id: 'e_big', title: 'Big', start: '2027-03-01', end: '2027-03-01', allDay: true }],
    tasks: [],
    'x-big': 'x'.repeat(1_250_000),
  });
  let payload = null;
  // Hide completed is on → its rendered notice gives a visible surface to re-check after the
  // mutation attempts.
  const { host, cal } = mount({ data, maxSerializedBytes: 1_500_000, onCommit: (p) => { payload = p; } });
  const noticeText = () => (findOne(host, 'ntcal-notice')?.textContent) ?? '';
  assert.equal(cal.getIssues().length, 1, 'exactly one issue (the size notice) after load');
  assert.ok(/Hide completed is on/.test(noticeText()), 'the notice renders before any mutation');

  // Fire a commit so we have the onCommit payload in hand. Commits coalesce into one
  // microtask flush (§8.3), so yield once before checking.
  cal.setSetting('firstDayOfWeek', 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(payload, 'onCommit fired for the setSetting commit');
  assert.equal(payload.issues.length, 1, 'the payload carries the single real issue');
  assert.notEqual(payload.issues, cal.getIssues(), 'the payload array is a fresh array, not the live list');

  const fake = () => ({ level: 'notice', code: 'host_fake', message: 'injected by host' });
  payload.issues.push(fake());
  assert.equal(payload.issues.length, 2, 'the push landed on the snapshot itself');
  assert.equal(cal.getIssues().length, 1, 'pushing onto the onCommit payload does not touch the component');

  const snapshot = cal.getIssues();
  snapshot.push(fake());
  assert.equal(snapshot.length, 2, 'the push landed on the snapshot itself');
  assert.equal(cal.getIssues().length, 1, 'pushing onto getIssues() does not affect the component');
  assert.equal(cal.getIssues()[0].code, 'document_size', 'the real notice is untouched');
  assert.ok(!cal.getIssues().some((i) => i.code === 'host_fake'), 'no injected issue reached the component');

  // The component still renders correctly: the notice line and the grid are intact.
  assert.ok(/Hide completed is on/.test(noticeText()), 'the notice still renders');
  assert.ok(findAll(host, 'ntcal-cell').length > 0, 'the month grid still renders');
});

// --- §7.4 one occurrence of a series, through the sheet ------------------------------------------

const { LIMITS } = await import('../../src/calloy/doc.js');

/**
 * A v2 document whose `events`/`tasks` are written in LOCAL civil form (test/helpers.js): each
 * timed item is stored as instants in the planner zone, which is also its item zone.
 */
const seriesDoc = (over = {}) => {
  const settings = over.settings ?? { timezone: 'America/New_York' };
  return {
    format: 'CALloy',
    version: 3,
    uid: 'series-uid-0000-4000-8000-000000000000',
    settings,
    categories: [],
    ...over,
    events: (over.events ?? []).map((e) => localEvent({ zone: settings.timezone, ...e })),
    tasks: (over.tasks ?? []).map((t) => localTask({ zone: settings.timezone, ...t })),
  };
};
const sheetField = (host, label) => findAll(host, 'ntcal-input').find((n) => n.getAttribute('aria-label') === label);
const sheetButton = (host, text) => findAll(host, 'ntcal-btn').find((b) => b.textContent === text);

/** H1: the draft used to carry the series' FIRST date, and Save wrote it into the override. */
test('A-39: saving one occurrence keeps it on its own date, not the series start (§7.4)', () => {
  const { host, cal } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-23',
    data: seriesDoc({
      events: [{
        id: 'e', title: 'Lecture', start: '2027-01-12T09:00', end: '2027-01-12T10:15',
        recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27' },
      }],
    }),
  });
  cal.openSheet({ kind: 'occurrence', id: 'e', key: 'e@2027-02-23T09:00' });
  assert.equal(sheetField(host, 'Start date').value, '2027-02-23', 'the sheet shows the occurrence it was opened on');

  sheetField(host, 'Title').value = 'Room change';
  findOne(host, 'ntcal-sheet-save').click();

  const { overrides } = JSON.parse(cal.getData()).events[0];
  assert.deepEqual(Object.keys(overrides), ['2027-02-23T09:00'], 'keyed by the original generated start');
  // A title-only edit stores only the title: no `start` at all, so in particular never the series
  // start — and the occurrence keeps following the series' time and duration (§7.4 minimal override).
  assert.deepEqual(overrides['2027-02-23T09:00'], { title: 'Room change' }, 'only the edited field is overridden');
  const renamed = cal.getOccurrences({ start: '2027-01-11', endExclusive: '2027-03-01' })
    .filter((o) => o.title === 'Room change');
  assert.deepEqual(renamed.map((o) => o.key), ['e@2027-02-23T09:00'], 'exactly that occurrence was edited');
  assert.equal(renamed[0].start.date, '2027-02-23', 'and it still renders on its own day');
  assert.equal(renamed[0].start.time, '09:00', 'at the series time');
  assert.equal(renamed[0].endExclusive.time, '10:15', 'with the series duration');
});

/** H3: the override/skip mutations only searched `events`, so a task series threw out of the click. */
test('§7.4: edit one, revert, and delete one occurrence of a recurring TASK', () => {
  const errors = [];
  const { host, cal } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-24',
    onError: (e) => errors.push(e),
    data: seriesDoc({
      tasks: [{ id: 't', title: 'Weekly', dueDate: '2027-01-13', recurrence: { freq: 'weekly', until: '2027-04-28' } }],
    }),
  });

  cal.openSheet({ kind: 'occurrence', id: 't', key: 't@2027-02-24' });
  sheetField(host, 'Title').value = 'Quiz';
  assert.doesNotThrow(() => findOne(host, 'ntcal-sheet-save').click());
  let task = JSON.parse(cal.getData()).tasks[0];
  assert.deepEqual(Object.keys(task.overrides), ['2027-02-24'], 'keyed by the generated due date');
  assert.deepEqual(task.overrides['2027-02-24'], { title: 'Quiz' }, 'only the edited field is overridden');
  const quiz = cal.getOccurrences({ start: '2027-02-22', endExclusive: '2027-03-01' }).find((o) => o.title === 'Quiz');
  assert.equal(quiz?.start.date, '2027-02-24', 'the occurrence keeps its own due date');
  assert.equal(task.due, '2027-01-13', 'the series is untouched');

  cal.openSheet({ kind: 'occurrence', id: 't', key: 't@2027-02-24' });
  assert.doesNotThrow(() => sheetButton(host, 'Revert this occurrence').click());
  assert.deepEqual(JSON.parse(cal.getData()).tasks[0].overrides, {}, 'Revert drops the task override');

  cal.openSheet({ kind: 'occurrence', id: 't', key: 't@2027-03-03' });
  sheetButton(host, 'Delete this occurrence').click();
  assert.doesNotThrow(() => sheetButton(host, 'Confirm delete').click());
  task = JSON.parse(cal.getData()).tasks[0];
  assert.deepEqual(task.exdates, ['2027-03-03'], 'a task skip is its date-only generated start');
  const keys = cal.getOccurrences({ start: '2027-02-22', endExclusive: '2027-03-08' }).map((o) => o.key);
  assert.deepEqual(keys, ['t@2027-02-24'], 'the deleted week is gone and the rest of the series stays');
  assert.equal(errors.length, 0, 'nothing was refused');
});

/** The Week/Day completion circle of one occurrence, read fresh because every commit re-renders. */
const circle = (host, key) => findAll(host, 'ntcal-tg-check').find((n) => n.dataset.occCheck === key);

/** What a browser does when the user activates a checkbox: focus it, flip it, fire `change`. */
function tick(node) {
  node.focus();
  node.checked = !node.checked;
  node.dispatchEvent({ type: 'change' });
}

test('§7.5 Week: a completion circle completes one occurrence of a recurring task, and reopens it', async () => {
  resetFocus();
  const { host, cal, commits } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-24',
    data: seriesDoc({
      tasks: [
        { id: 't_day', title: 'Journal', dueDate: '2027-02-21', recurrence: { freq: 'daily', until: '2027-03-31' } },
        { id: 't_one', title: 'Essay', dueDate: '2027-02-24', dueTime: '14:00' },
      ],
    }),
  });
  const task = (id) => JSON.parse(cal.getData()).tasks.find((t) => t.id === id);
  const shown = () => findAll(host, 'ntcal-tg-alldaycol').map((c) => findAll(c, 'ntcal-tg-check')[0].checked);

  tick(circle(host, 't_day@2027-02-24'));
  await Promise.resolve();
  assert.equal(commits.length, 1, 'one onCommit, through the ordinary path');
  assert.deepEqual(Object.keys(task('t_day').completions), ['2027-02-24']);
  assert.equal(task('t_day').done, false, 'the series itself is never done');
  assert.deepEqual(shown(), [false, false, false, true, false, false, false], 'only Wednesday is ticked');
  assert.equal(findOne(host, 'ntcal-status').textContent, 'Journal completed');
  assert.equal(getActiveElement(), circle(host, 't_day@2027-02-24'), 'focus stays on the re-rendered circle');

  tick(circle(host, 't_day@2027-02-24'));
  assert.deepEqual(task('t_day').completions, {}, 'unticking leaves no residue');
  assert.equal(findOne(host, 'ntcal-status').textContent, 'Journal not done');

  // A one-off timed task takes the same path and records `done` on the task itself.
  const [essay] = cal.getOccurrences({ start: '2027-02-24', endExclusive: '2027-02-25' }).filter((o) => o.itemId === 't_one');
  tick(circle(host, essay.key));
  assert.equal(task('t_one').done, true);
  assert.equal(circle(host, essay.key).checked, true);
  assert.equal(findOne(host, 'ntcal-sheet-save'), null, 'no toggle opened the editor');
});

test('A-88: the circle of a timed task shown on another zone’s day records the occurrence’s own date', () => {
  const { host, cal } = mount({
    width: 1200,
    view: 'day',
    date: '2027-02-19', // Friday in Tokyo: Thursday 21:00 in New York is Friday 11:00 there
    data: seriesDoc({
      settings: { timezone: 'Asia/Tokyo', firstDayOfWeek: 1 },
      tasks: [{ id: 't_quiz', title: 'Quiz', zone: 'America/New_York', dueDate: '2027-02-18', dueTime: '21:00', recurrence: { freq: 'weekly', until: '2027-04-29' } }],
    }),
  });
  tick(circle(host, 't_quiz@2027-02-18'));
  assert.deepEqual(Object.keys(JSON.parse(cal.getData()).tasks[0].completions), ['2027-02-18']);
  assert.equal(circle(host, 't_quiz@2027-02-18').checked, true);
});

test('§8.1: a read-only Week shows the circles disabled, and nothing is written', async () => {
  const { host, cal, commits } = mount({ width: 1200, view: 'week', readOnly: true });
  const before = cal.getData();
  const circles = findAll(host, 'ntcal-tg-check');
  assert.ok(circles.length > 0, 'the week has tasks');
  assert.ok(circles.every((n) => n.getAttribute('disabled') !== null));
  assert.ok(circles.some((n) => n.checked) && circles.some((n) => !n.checked), 'both states stay visible');
  tick(circles[0]); // even a forced change event is refused by the shared guard
  await Promise.resolve();
  assert.equal(cal.getData(), before);
  assert.equal(commits.length, 0);
});

/** H3: a mutation that refuses must answer in the sheet (and onError), never throw out of the click. */
test('§8.1: an occurrence save the mutation refuses stays in the sheet with its message', () => {
  // A full per-item override budget; the 501st customized occurrence is refused (LIMIT_EXCEEDED).
  const overrides = {};
  for (let i = 0; i < LIMITS.maxOverridesPerItem; i += 1) {
    // Real days before the series (orphans: kept, never rendered), so only the budget is at play.
    const day = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    overrides[`${day}T09:00`] = { title: `x${i}` };
  }
  const errors = [];
  const { host, cal } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-23',
    onError: (e) => errors.push(e),
    data: seriesDoc({
      events: [{
        id: 'e', title: 'Lecture', start: '2027-01-12T09:00', end: '2027-01-12T10:15',
        recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27' }, overrides,
      }],
    }),
  });
  const before = cal.getData();
  cal.openSheet({ kind: 'occurrence', id: 'e', key: 'e@2027-02-23T09:00' });
  sheetField(host, 'Title').value = 'One too many';
  assert.doesNotThrow(() => findOne(host, 'ntcal-sheet-save').click());
  assert.equal(cal.getData(), before, 'nothing was applied');
  assert.deepEqual(errors.map((e) => e.code), ['LIMIT_EXCEEDED'], 'the host hears about it through onError');
  assert.ok(findAll(host, 'ntcal-error').some((n) => /Too many individual changes/.test(n.textContent)),
    'the sheet shows why');
});

/** H6: the locale was read from the RAW seed, so a JSON string was ignored and a bad tag threw. */
test('A-78/§8.1: settings.locale is read from the normalized document', () => {
  const docIn = (locale) => seriesDoc({ settings: { timezone: 'America/New_York', locale } });

  let cal;
  assert.doesNotThrow(() => { ({ cal } = mount({ width: 1200, data: docIn('en_US') })); },
    'an invalid tag is repaired by normalize() and never reaches Intl');
  assert.ok(cal.getIssues().some((i) => i.code === 'repaired' && /en_US/.test(i.message)), 'the repair is reported');
  assert.doesNotThrow(() => mount({ width: 1200, locale: 'en_US' }), 'an invalid locale option falls back too');

  const { host, cal: german } = mount({ width: 1200, data: JSON.stringify(docIn('de-DE')) });
  assert.equal(findOne(host, 'ntcal-title').textContent, 'Februar 2027', 'a JSON string seed’s locale is honoured');

  const { host: host2, cal: reloaded } = mount({ width: 1200, data: docIn(null) });
  assert.equal(findOne(host2, 'ntcal-title').textContent, 'February 2027');
  reloaded.setDocument(JSON.stringify(docIn('de-DE')));
  assert.equal(findOne(host2, 'ntcal-title').textContent, 'Februar 2027', 'a reloaded document’s locale applies');
  assert.equal(german.getSettings().locale, 'de-DE');
});

// --- §8.1 host options: maxStack, monthOverflow, onOpenItem, onNavigate, onError -----------------

/** `n` timed events on `date`, all 09:00–10:00: one cluster of n mutually overlapping boxes. */
const overlapping = (n, date = '2027-02-16') => Array.from({ length: n }, (_, i) => ({
  id: `o${i}`, title: `Overlap ${i}`, start: `${date}T09:00`, end: `${date}T10:00`, allDay: false,
}));
const tgEvents = (host) => findAll(host, 'ntcal-event');
const tgMarkers = (host) => findAll(host, 'ntcal-tg-more');

test('A-15: six overlapping events at maxStack: 4 paint 4 columns, and the marker re-plans uncapped', () => {
  const { host } = mount({
    width: 1200, view: 'day', date: '2027-02-16', maxStack: 4,
    data: seriesDoc({ events: overlapping(6) }),
  });
  assert.equal(tgEvents(host).length, 3, 'maxStack - 1 = 3 box columns');
  const [marker, ...others] = tgMarkers(host);
  assert.ok(marker, 'the cluster is capped');
  assert.equal(others.length, 0, 'one marker spanning the cluster');
  assert.equal(marker.textContent, '+3 more');
  assert.equal(marker.getAttribute('aria-expanded'), 'false', 'the marker carries aria-expanded');
  assert.equal(marker.style.left, '75%', 'the marker is the 4th painted column');

  marker.click();
  assert.equal(tgEvents(host).length, 6, 'all six boxes are painted once the cluster is expanded');
  assert.equal(tgMarkers(host).length, 0, 'the expanded cluster is uncapped');
});

test('§8.1 maxStack: the option sets the Week/Day overlap cap (§5.4 CAP)', () => {
  // maxStack: 2 — three overlapping boxes collapse to one box + `+2 more`.
  const low = mount({
    width: 1200, view: 'day', date: '2027-02-16', maxStack: 2,
    data: seriesDoc({ events: overlapping(3) }),
  });
  assert.equal(tgEvents(low.host).length, 1, 'maxStack - 1 = 1 box column');
  assert.equal(tgMarkers(low.host).length, 1);
  assert.equal(tgMarkers(low.host)[0].textContent, '+2 more');
  assert.equal(tgMarkers(low.host)[0].style.width, '50%', 'two painted columns: one box, one marker');
  tgMarkers(low.host)[0].click();
  assert.equal(tgEvents(low.host).length, 3, 'expanding re-plans the cluster with no cap');
  assert.equal(tgMarkers(low.host).length, 0);

  // maxStack: 6 — six overlapping boxes fit, so nothing is capped (the default 4 would cap them).
  const high = mount({
    width: 1200, view: 'week', date: '2027-02-16', maxStack: 6,
    data: seriesDoc({ events: overlapping(6) }),
  });
  assert.equal(tgEvents(high.host).length, 6, 'six columns, all painted');
  assert.equal(tgMarkers(high.host).length, 0, 'no `+n more` below the cap');

  // A value that is not a whole number >= 1 leaves the documented default (4) in place.
  for (const bad of [0, -2, 2.5, '6', null]) {
    const { host } = mount({
      width: 1200, view: 'day', date: '2027-02-16', maxStack: bad,
      data: seriesDoc({ events: overlapping(6) }),
    });
    assert.equal(tgMarkers(host)[0]?.textContent, '+3 more', `maxStack: ${JSON.stringify(bad)} falls back to 4`);
  }
});

/** Nine timed events on one day: more than any Month cell's chipsPerDay (A-8). */
const busyDay = (date = '2027-02-18') => seriesDoc({
  events: Array.from({ length: 9 }, (_, i) => ({
    id: `b${i}`, title: `Busy ${i}`, start: `${date}T0${i}:00`, end: `${date}T0${i}:30`, allDay: false,
  })),
});
const moreFor = (host, date) => findAll(host, 'ntcal-more').find((b) => b.dataset.ntcalMore === date);

test('§8.1 monthOverflow: "day" — the Month `+n more` navigates to Day view on that date (§5.3)', () => {
  const navs = [];
  const { host, cal } = mount({
    width: 1200, view: 'month', date: '2027-02-01', monthOverflow: 'day',
    data: busyDay(), onNavigate: (intent) => navs.push(intent),
  });
  const more = moreFor(host, '2027-02-18');
  assert.ok(more, 'the busy day overflows');
  assert.match(more.textContent, /^\+\d+ more$/);
  assert.equal(more.getAttribute('aria-expanded'), null, 'a navigating button is not a disclosure');

  more.click();
  const v = cal.getView();
  assert.equal(v.view, 'day', 'Day view');
  assert.equal(v.date, '2027-02-18', 'on that date');
  assert.deepEqual(v.range, { start: '2027-02-18', endExclusive: '2027-02-19' });
  assert.deepEqual(navs, [{ intent: 'range-change' }], 'a user navigation: one range-change');
  assert.equal(findAll(host, 'ntcal-month').length, 0, 'the month grid was replaced');
});

test('§8.1 monthOverflow: the default ("expand", or any unknown value) expands in place', () => {
  for (const monthOverflow of [undefined, 'expand', 'sideways']) {
    const navs = [];
    const { host, cal } = mount({
      width: 1200, view: 'month', date: '2027-02-01', monthOverflow,
      data: busyDay(), onNavigate: (intent) => navs.push(intent),
    });
    const more = moreFor(host, '2027-02-18');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
    more.click();
    assert.equal(cal.getView().view, 'month', `${monthOverflow}: still Month`);
    const collapse = moreFor(host, '2027-02-18');
    assert.equal(collapse.getAttribute('aria-expanded'), 'true', `${monthOverflow}: expanded in place`);
    assert.deepEqual(navs, [], 'expansion is session state, not a range change');
  }
});

const openItemDoc = () => seriesDoc({
  events: [
    { id: 'ev', title: 'Seminar', start: '2027-02-18T09:00', end: '2027-02-18T10:00', allDay: false },
  ],
  tasks: [{ id: 'tk', title: 'Problem set', dueDate: '2027-02-18' }],
});
const chipFor = (host, itemId) => findAll(host, 'ntcal-chip').find((c) => c.dataset.itemId === itemId);

test('A-48: a click while onOpenItem returns true opens no sheet, and the hook gets the documented ref', () => {
  const refs = [];
  const { host } = mount({
    width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(),
    onOpenItem: (ref) => { refs.push(ref); return true; },
  });
  chipFor(host, 'ev').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'no sheet');
  assert.deepEqual(refs, [{
    itemId: 'ev', occurrenceKey: 'ev@2027-02-18T09:00', date: '2027-02-18', allDay: false, kind: 'event',
  }]);

  chipFor(host, 'tk').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'a task is an item too');
  assert.deepEqual(refs[1], {
    itemId: 'tk', occurrenceKey: 'tk@2027-02-18', date: '2027-02-18', allDay: true, kind: 'task',
  });
});

test('§8.1 onOpenItem: every way of opening an item asks the hook first (§6.1)', () => {
  const refs = [];
  const suppress = (ref) => { refs.push(ref.occurrenceKey); return true; };

  // Week/Day block.
  const day = mount({ width: 1200, view: 'day', date: '2027-02-18', data: openItemDoc(), onOpenItem: suppress });
  findAll(day.host, 'ntcal-event').find((b) => b.dataset.itemId === 'ev').click();
  // Agenda row.
  const agenda = mount({ width: 1200, view: 'agenda', date: '2027-02-18', data: openItemDoc(), onOpenItem: suppress });
  findAll(agenda.host, 'ntcal-agenda-title').find((b) => b.textContent === 'Problem set').click();
  // Keyboard: Enter on a Month chip (§6.4).
  const month = mount({ width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(), onOpenItem: suppress });
  chipFor(month.host, 'ev').keydown('Enter');

  assert.deepEqual(refs, ['ev@2027-02-18T09:00', 'tk@2027-02-18', 'ev@2027-02-18T09:00']);
  for (const { host } of [day, agenda, month]) assert.equal(findOne(host, 'ntcal-sheet'), null);
});

test('§8.1 onOpenItem: only a `true` return suppresses the sheet; openSheet() never asks the hook', () => {
  for (const [label, hook] of [
    ['void', () => {}],
    ['false', () => false],
    ['truthy non-boolean', () => 1],
    ['throwing', () => { throw new Error('host bug'); }],
  ]) {
    let calls = 0;
    const { host } = mount({
      width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(),
      onOpenItem: (ref) => { calls += 1; return hook(ref); },
    });
    assert.doesNotThrow(() => chipFor(host, 'ev').click(), `${label}: the click never throws`);
    assert.equal(calls, 1, `${label}: the hook was asked`);
    assert.ok(findOne(host, 'ntcal-sheet'), `${label}: the built-in sheet opens`);
  }

  let asked = 0;
  const { host, cal } = mount({
    width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(),
    onOpenItem: () => { asked += 1; return true; },
  });
  cal.openSheet({ kind: 'occurrence', id: 'ev', key: 'ev@2027-02-18T09:00' });
  assert.ok(findOne(host, 'ntcal-sheet'), 'a host-driven openSheet() opens the sheet');
  assert.equal(asked, 0, 'and does not consult onOpenItem');
});

test('A-11: clicking the day number "18" opens Day view and fires onNavigate range-change once', () => {
  const navs = [];
  let seen = null;
  const { host, cal } = mount({
    width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(),
    onNavigate: (intent) => { navs.push(intent); seen = cal.getView(); },
  });
  assert.deepEqual(navs, [], 'the first paint is not a range change');

  findAll(host, 'ntcal-daynum').find((b) => b.textContent === '18').click();
  assert.equal(cal.getView().view, 'day');
  assert.equal(cal.getView().date, '2027-02-18');
  assert.deepEqual(navs, [{ intent: 'range-change' }], 'fired once');
  assert.deepEqual(seen.range, { start: '2027-02-18', endExclusive: '2027-02-19' },
    'fired after the new range is in place, so the host can read getView()');
});

test('§8.1 onNavigate: user navigation reports range-change; host calls and in-range actions do not', () => {
  const navs = [];
  const { host, cal } = mount({
    width: 1200, view: 'month', date: '2027-02-16', data: busyDay(),
    onNavigate: (intent) => navs.push(intent.intent),
  });
  const button = (label) => findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === label);
  // The switcher is a menu button now: open the popup, then pick — the view switch itself is the
  // same handlers.setView call the segmented buttons made.
  const pickView = (v) => {
    findOne(host, 'ntcal-viewtrigger').click();
    findAll(host, 'ntcal-viewopt').find((o) => o.dataset.view === v).click();
  };

  button('Next period').click();
  assert.deepEqual(navs, ['range-change'], 'toolbar ›');
  button('Previous period').click();
  pickView('week');
  button('Go to today').click();
  assert.equal(navs.length, 4, '‹, the view switcher and Today each report one');

  // Nothing that leaves the range alone reports: the active view button, a +n more expansion, an
  // arrow inside the month, opening an item.
  cal.setView('month', '2027-02-16');
  navs.length = 0;
  pickView('month');
  moreFor(host, '2027-02-18').click();
  assert.equal(moreFor(host, '2027-02-18').getAttribute('aria-expanded'), 'true', 'the day expanded');
  findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16').keydown('ArrowRight');
  chipFor(host, 'b0').click();
  assert.ok(findOne(host, 'ntcal-sheet'), 'the item opened');
  cal.closeSheet(true);
  assert.deepEqual(navs, [], 'no range change, no report');

  // Keyboard paging in Month (§6.4).
  findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16').keydown('PageDown');
  assert.deepEqual(navs, ['range-change'], 'PageDown');
  assert.equal(cal.getView().date.slice(0, 7), '2027-03', 'PageDown moved to March');

  // §8.2: host-driven navigation is the host's own doing, so it is never echoed back.
  navs.length = 0;
  cal.setView('week', '2027-05-03');
  cal.focusDate('2027-06-01');
  cal.setSetting('firstDayOfWeek', 0);
  cal.setDocument(cal.getData());
  assert.deepEqual(navs, [], 'setView / focusDate / setSetting / setDocument stay quiet');
});

test('§8.1 onNavigate is optional, and a throwing handler never breaks navigation', () => {
  const quiet = mount({ width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc() });
  assert.doesNotThrow(() => findAll(quiet.host, 'ntcal-daynum').find((b) => b.textContent === '18').click());
  assert.equal(quiet.cal.getView().view, 'day');

  const loud = mount({
    width: 1200, view: 'month', date: '2027-02-01', data: openItemDoc(),
    onNavigate: () => { throw new Error('host bug'); },
  });
  assert.doesNotThrow(() => findAll(loud.host, 'ntcal-daynum').find((b) => b.textContent === '18').click());
  assert.equal(loud.cal.getView().date, '2027-02-18');
});

test('§8.1 onError: a grid delete the mutation refuses reaches the host, and nothing escapes the key', () => {
  // A full skip budget; deleting one more occurrence from the grid is refused (LIMIT_EXCEEDED).
  const exdates = [];
  for (let i = 0; i < LIMITS.maxExdatesPerItem; i += 1) {
    exdates.push(`${new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10)}T09:00`);
  }
  const errors = [];
  const { host, cal } = mount({
    width: 1200, view: 'day', date: '2027-02-16',
    onError: (e) => errors.push(e),
    data: seriesDoc({
      events: [{
        id: 'e', title: 'Daily', start: '2027-02-01T09:00', end: '2027-02-01T10:00',
        recurrence: { freq: 'daily', until: '2027-03-01' }, exdates,
      }],
    }),
  });
  const before = cal.getData();
  const block = () => findAll(host, 'ntcal-event').find((b) => b.dataset.occKey === 'e@2027-02-16T09:00');
  assert.ok(block(), 'the occurrence is painted');
  block().keydown('Delete');
  assert.doesNotThrow(() => block().keydown('Delete'), 'the confirming Delete never throws');
  assert.equal(cal.getData(), before, 'nothing was applied');
  assert.deepEqual(errors.map((e) => e.code), ['LIMIT_EXCEEDED'], 'the host hears about it through onError');
  assert.ok(errors[0] instanceof CalendarError);
});

test('§8.1 onError: Reload of unreadable host text reports the CalendarError; a throwing handler is contained', () => {
  const errors = [];
  const { host, cal } = mount({
    getData: () => 'not json',
    onError: (e) => { errors.push(e.code); throw new Error('host handler bug'); },
  });
  const before = cal.getData();
  cal.onStatus('conflict');
  const reload = findAll(host, 'ntcal-status-action').find((b) => b.textContent === 'Reload');
  assert.ok(reload, 'the conflict offers Reload');
  assert.doesNotThrow(() => reload.click(), 'the host handler’s own throw stays inside the component');
  assert.deepEqual(errors, ['INVALID_DOCUMENT']);
  assert.equal(cal.getData(), before, 'the document is untouched');
});

/**
 * Review #7, rewritten for the v2 storage model (docs/timezone-migration-plan.md §6.1, §11.2). v1
 * converted the form into the display zone and back at the sheet boundary. Under v2 every timed
 * item carries its own zone, and the form edits the item IN THAT ZONE in every display mode; the
 * display zone only decides where the grid draws it (O-3). A NEW item takes the display zone (T-7),
 * so a grid click still creates at the time the user clicked.
 */
test('§4.5 review #7 (v2): device-mode editing shows the item zone; a grid click creates in the display zone', async () => {
  const { minuteToY, timeGridGeometry } = await import('../../src/calloy/plan.js');
  const doc = seriesDoc({
    settings: { timezone: 'Europe/London', zoneDisplay: 'device' },
    events: [{ id: 'e1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
  });
  const { host, cal } = mount({ width: 1200, view: 'week', date: '2027-02-16', data: doc });
  // mount's device zone is America/New_York; London Feb 09:00 == NY 04:00 (both on their standard offsets).

  // 1. The grid shows the device-zone time.
  const box = findAll(host, 'ntcal-event').find((n) => n.dataset.itemId === 'e1');
  assert.match(box.getAttribute('aria-label'), /4:00/, 'the box renders at the device time 4:00');

  // 2. The form edits the item in its own zone (London), whatever the display mode.
  box.click();
  assert.equal(sheetField(host, 'Start date').value, '2027-02-16');
  assert.equal(sheetField(host, 'Start time').value, '09:00', 'the form shows the item zone, not the display zone');

  // 3. Saving unmodified keeps the stored instants byte-identical (I-5).
  findOne(host, 'ntcal-sheet-save').click();
  const stored = JSON.parse(cal.getData()).events[0];
  assert.deepEqual([stored.start, stored.end, stored.zone], ['2027-02-16T09:00:00Z', '2027-02-16T10:00:00Z', 'Europe/London']);
  assert.deepEqual(stored.overrides ?? {}, {}, 'an unmodified save adds no override');

  // 4. A grid click creates at the DISPLAYED time, in the display zone: clicking the device 15:00
  //    slot in the default locked grid seeds 15:00 New York (20:00Z), which renders back at 15:00.
  const g = timeGridGeometry({ dayStartHour: 7, dayEndHour: 22 });
  const col = findAll(host, 'ntcal-tg-col').find((c) => c.dataset.ntcalDate === '2027-02-16');
  col.dispatchEvent({ type: 'click', target: col, offsetY: minuteToY(15 * 60, g) });
  assert.equal(sheetField(host, 'Start time').value, '15:00', 'the sheet opens at the clicked displayed time');
  sheetField(host, 'Title').value = 'Clicked';
  findOne(host, 'ntcal-sheet-save').click();
  const created = JSON.parse(cal.getData()).events.find((e) => e.title === 'Clicked');
  assert.deepEqual([created.start, created.zone], ['2027-02-16T20:00:00Z', 'America/New_York'],
    'a new item takes the display zone (T-7)');
  const rendered = cal.getOccurrences({ start: '2027-02-16', endExclusive: '2027-02-17' })
    .find((o) => o.title === 'Clicked');
  assert.equal(rendered.start.time, '15:00', 'and it renders back at the displayed time');
});

test('§4.5 review #7 (v2): a new item in device mode is checked for gaps in its own zone — the display zone', async () => {
  const doc = seriesDoc({
    settings: { timezone: 'Europe/London', zoneDisplay: 'device' },
  });
  const { host, cal } = mount({ width: 1200, view: 'week', date: '2027-03-14', data: doc });
  // NY on 2027-03-14 springs forward at 02:00 — 02:30 NY does not exist, 02:30 London does.
  cal.openSheet({ kind: 'new', date: '2027-03-14', allDay: false, startTime: '02:30' });
  sheetField(host, 'Title').value = 'Gap probe';
  findOne(host, 'ntcal-sheet-save').click();
  const errors = findAll(host, 'ntcal-sheet-errors');
  const text = errors.map((n) => n.textContent).join(' ');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the impossible time is refused, not stored');
  assert.match(text, /America\/New_York/, `the message names the zone the item is stored in: ${text}`);
  assert.deepEqual(JSON.parse(cal.getData()).events, [], 'nothing was written');
});

test('§4.5 review #7 (v2): moving ONE occurrence in device mode stores instants read in the item zone', () => {
  const { host, cal } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-23',
    data: seriesDoc({
      settings: { timezone: 'Europe/London', zoneDisplay: 'device' },
      events: [{
        id: 'e', title: 'Lecture', start: '2027-01-12T09:00', end: '2027-01-12T10:15',
        recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27' },
      }],
    }),
  });
  cal.openSheet({ kind: 'occurrence', id: 'e', key: 'e@2027-02-23T09:00' });
  assert.equal(sheetField(host, 'Start time').value, '09:00', 'the occurrence form shows the item zone (London)');

  sheetField(host, 'Start time').value = '10:00';
  findOne(host, 'ntcal-sheet-save').click();

  const { overrides } = JSON.parse(cal.getData()).events[0];
  assert.deepEqual(Object.keys(overrides), ['2027-02-23T09:00'], 'keyed by the civil generated start in the item zone');
  assert.equal(overrides['2027-02-23T09:00'].start, instantOf('2027-02-23T10:00', 'Europe/London'),
    'London 10:00 is stored as its instant');
  // The sheet does not auto-shift the end: it stays at 10:15 London.
  assert.equal(overrides['2027-02-23T09:00'].end, instantOf('2027-02-23T10:15', 'Europe/London'));
  const moved = cal.getOccurrences({ start: '2027-02-22', endExclusive: '2027-02-25' })
    .find((o) => o.key === 'e@2027-02-23T09:00');
  assert.equal(moved?.start.time, '05:00', 'and it renders at the device time (NY 05:00)');
});

/**
 * Review #6: `zoneDisplay` is a STORED setting (§3.2, §8.2) and was disconnected from the document
 * in both directions — the chip flipped local state only (chip click -> shown 04:00 with 0 commits)
 * and neither commit() nor replaceDocument() ever persisted or followed it.
 */
const zoneDoc = (settings) => ({
  format: 'CALloy',
  version: 3,
  uid: 'zone-uid-0000-4000-8000-000000000000',
  settings,
  categories: [],
  // A London item: what the display modes move between is its fixed instant (09:00Z).
  events: [localEvent({ id: 'e', title: 'Standup', start: '2027-02-16T09:00', end: '2027-02-16T09:30', zone: 'Europe/London' })],
  tasks: [],
});

test('§3.2 review #6: the zone chip commits — onCommit fires and settings.zoneDisplay is persisted, both ways', async () => {
  const base = zoneDoc({ timezone: 'Europe/London' });
  const { host, cal, commits } = mount({ width: 1200, view: 'week', date: '2027-02-16', data: base });
  const box = () => findAll(host, 'ntcal-event').find((ev) => ev.dataset.itemId === 'e');
  const chip = findOne(host, 'ntcal-zonechip');
  assert.match(box().getAttribute('aria-label'), /9:00/, 'starts in document mode: London 09:00');

  chip.click();
  assert.equal(commits.length, 0, 'commit() alone does not fire onCommit synchronously (§8.3 coalescing)');
  assert.match(box().getAttribute('aria-label'), /4:00/, 'the display flips immediately — London Feb 09:00 == NY 04:00');
  await Promise.resolve(); // §8.3: onCommit fires on the next microtask
  assert.equal(commits.length, 1, 'the chip click is a commit (§3.2 — the setting is stored)');
  assert.equal(cal.getSettings().zoneDisplay, 'device');
  assert.equal(JSON.parse(commits[0]).settings.zoneDisplay, 'device', 'the committed document carries it');

  chip.click();
  await Promise.resolve();
  assert.equal(commits.length, 2, 'and it commits back');
  assert.equal(cal.getSettings().zoneDisplay, 'document');
  assert.equal(JSON.parse(commits[1]).settings.zoneDisplay, 'document');
  assert.match(box().getAttribute('aria-label'), /9:00/);
});

test('§8.2 review #6: replaceDocument follows the NEW document’s zoneDisplay without a chip click', () => {
  const { host, cal } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-16',
    data: zoneDoc({ timezone: 'Europe/London' }),
  });
  const box = () => findAll(host, 'ntcal-event').find((ev) => ev.dataset.itemId === 'e');
  assert.match(box().getAttribute('aria-label'), /9:00/, 'document mode shows London 09:00');

  // A fresh document stored in device display mode — the component must adopt it on load.
  cal.setDocument(JSON.stringify(zoneDoc({ timezone: 'Europe/London', zoneDisplay: 'device' })));
  assert.match(box().getAttribute('aria-label'), /4:00/, 'the new document’s stored mode is honoured');
});

test('§3.2 review #6: a read-only calendar does not commit the chip flip', () => {
  const { host, cal, commits } = mount({
    width: 1200,
    view: 'week',
    date: '2027-02-16',
    readOnly: true,
    data: zoneDoc({ timezone: 'Europe/London' }),
  });
  const chip = findOne(host, 'ntcal-zonechip');
  assert.doesNotThrow(() => chip.click(), 'the click never throws');
  assert.equal(commits.length, 0, 'read-only fires no onCommit (§6.2)');
  assert.equal(cal.getSettings().zoneDisplay, 'document', 'and nothing is stored');
  assert.match(findOne(host, 'ntcal-status').textContent, /read-only/, 'the block is announced');
});

// --- §6.5/§6.6: the toolbar's calendar-zone link and the reusable zone picker -------------------

const zonePickBtn = (host) => findOne(host, 'ntcal-zonepick');
const zonePage = (host) => findOne(host, 'ntcal-sheet-zonepage');
// fake-dom's `click()` does not bubble, and the chooser delegates from its list — so a tap on an
// option must be dispatched to bubble up to it (same trick as sheet.test.js).
const tapZoneOption = (opt) => opt.dispatchEvent({ type: 'click', target: opt });
const pickZone = (host, zone) => {
  const opt = findAll(host, 'ntcal-zone-opt').find((o) => o.dataset?.zone === zone);
  assert.ok(opt, `zone option ${zone} present`);
  tapZoneOption(opt);
};

test('§6.5: the calendar-zone link opens the picker; saving commits settings.timezone and moves no instant', async () => {
  const base = zoneDoc({ timezone: 'Europe/London' });
  const { host, cal, commits } = mount({ width: 1200, view: 'week', date: '2027-02-16', data: base });
  const box = () => findAll(host, 'ntcal-event').find((ev) => ev.dataset.itemId === 'e');
  const link = zonePickBtn(host);
  assert.equal(link.getAttribute('aria-label'), 'Change calendar time zone', 'the link is accessible');
  assert.match(box().getAttribute('aria-label'), /9:00/, 'starts in London: 09:00');

  link.click();
  const page = zonePage(host);
  assert.ok(page, 'the zone page is open');
  assert.equal(findOne(host, 'ntcal-sheet-title').textContent, 'Calendar time zone');

  pickZone(host, 'Europe/Berlin');
  findOne(host, 'ntcal-sheet-save').click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'exactly one commit (§8.3 coalescing)');
  const next = JSON.parse(commits[0]);
  assert.equal(next.settings.timezone, 'Europe/Berlin', 'the stored display zone changed');
  assert.equal(cal.getSettings().timezone, 'Europe/Berlin');
  assert.equal(next.events[0].start, base.events[0].start, 'the stored start instant is untouched');
  assert.equal(next.events[0].end, base.events[0].end, 'and so is the stored end instant');
  assert.equal(next.events[0].zone, base.events[0].zone, 'the item keeps its own zone');
  assert.match(box().getAttribute('aria-label'), /10:00/, 'and the same London instant now renders in Berlin: 10:00');
  assert.match(zonePickBtn(host).title, /Europe\/Berlin/, 'the link hints at the new zone');
});

test('§6.5: saving the picker with no change commits nothing', async () => {
  const { host, cal, commits } = mount({ width: 1200, view: 'week', date: '2027-02-16', data: zoneDoc({ timezone: 'Europe/London' }) });
  zonePickBtn(host).click();
  findOne(host, 'ntcal-sheet-save').click();
  await Promise.resolve();
  assert.equal(commits.length, 0, 'an unchanged zone is not a commit');
  assert.equal(cal.getSettings().timezone, 'Europe/London');
});

test('§6.2: a read-only calendar opens no zone picker from the toolbar link', () => {
  const { host, cal, commits } = mount({
    width: 1200, view: 'week', date: '2027-02-16', readOnly: true, data: zoneDoc({ timezone: 'Europe/London' }),
  });
  zonePickBtn(host).click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the sheet never opens');
  assert.equal(commits.length, 0, 'and nothing commits');
  assert.match(findOne(host, 'ntcal-status').textContent, /read-only/, 'the block is announced');
});

test('§6.2 review #8: a destructive commit still offers Undo while the host reports saving/saved', async () => {
  let cal;
  const docs = [];
  const mountedCal = mount({
    width: 1200,
    view: 'month',
    date: '2027-02-16',
    data: {
      format: 'CALloy', version: 3, uid: 'u1', settings: { timezone: 'UTC' },
      events: [
        { id: 'a', title: 'A', start: '2027-02-16T00:00:00Z', end: '2027-02-16T23:59:00Z', zone: 'UTC', dateOnly: true },
        { id: 'b', title: 'B', start: '2027-02-17T00:00:00Z', end: '2027-02-17T23:59:00Z', zone: 'UTC', dateOnly: true },
      ],
    },
    // §2.3/§6.6: a host reports save progress from onCommit — 'saving' immediately, 'saved' later.
    onCommit: (payload) => {
      docs.push(payload.doc);
      cal.onStatus('saving');
      Promise.resolve().then(() => cal.onStatus('saved'));
    },
  });
  cal = mountedCal.cal;
  const { host } = mountedCal;
  const statusText = () => findOne(host, 'ntcal-status').textContent;
  const del = (id) => {
    cal.openSheet({ kind: 'item', id });
    findOne(host, 'ntcal-sheet-delete').click();
    findOne(host, 'ntcal-sheet-delete-confirm').click();
  };

  del('a');
  await Promise.resolve(); // fireCommit + the host's 'saved'
  await Promise.resolve();
  assert.match(statusText(), /Deleted — Undo/, 'the first delete keeps its Undo even after the host said “saved”');

  del('b');
  assert.match(statusText(), /Deleted — Undo/, 'right after the 2nd delete, Undo is still offered (§6.2: 8s window)');
  assert.match(statusText(), /^Deleted/, 'the undo labels the most recent destructive commit, not the stale save state');
  await Promise.resolve(); // the 2nd delete reaches the host while Undo is on screen

  // The Undo affordance still works while it is on screen.
  findAll(host, 'ntcal-status-action')[0].click();
  assert.match(statusText(), /^Undone/, 'the status line reports the undo');
  await Promise.resolve(); // the restore commit reaches the host
  await Promise.resolve(); // ... and the host confirms it
  const restored = findAll(host, 'ntcal-chip');
  assert.equal(restored.length, 1, 'undo brought the second deleted event back');
  assert.equal(docs.length, 3, 'and the restore went through the commit path');
  cal.destroy();
});

// --- §4.5 / review #13: the today badge and now-line follow THE DEVICE in device mode --------------

/**
 * When the planner zone differs from the device zone, "today" is judged per mode: in device mode
 * it is the device's date (the now-line is positioned from the device clock), in document mode
 * the planner's. Judging the badge by the document zone in device mode put the badge on the
 * planner's date and hid the now-line — the exact mismatch this pins down.
 */
test('§4.5: in device mode the today badge and now-line follow the device date, not the planner', () => {
  const RealDateNow = Date.now;
  // Device clock: 2027-02-16T20:00Z is 2027-02-16 12:00 in Los Angeles but 2027-02-17 09:00 in Auckland.
  Date.now = () => Date.UTC(2027, 1, 16, 20, 0);
  try {
    const host = fakeDocument.createElement('div');
    host.clientWidth = 1200;
    const cal = createCalendar(host, {
      zone: 'America/Los_Angeles',
      date: '2027-02-16',
      view: 'week',
      nowLine: { setTimeout: () => 0, clearTimeout: () => {} },
      data: {
        format: 'CALloy',
        version: 3,
        uid: 'test-uid-0013-4000-8000-000000000000',
        settings: { timezone: 'Pacific/Auckland', zoneDisplay: 'device', dayStartHour: 0, dayEndHour: 24 },
        events: [], tasks: [], categories: [],
      },
    });
    try {
      const badge = findAll(host, 'ntcal-tg-dayhead').find((b) => b.getAttribute('aria-current') === 'date');
      assert.ok(badge, 'a today badge is rendered');
      assert.equal(badge.dataset.ntcalDate, '2027-02-16', 'the badge follows the DEVICE date, not the planner date (2027-02-17)');

      const line = findAll(host, 'ntcal-nowline')[0];
      assert.ok(line, 'the now-line exists in the Week view');
      assert.notEqual(line.hidden, true, 'the now-line is visible: its device date is inside the week');
    } finally {
      cal.destroy();
    }
  } finally {
    Date.now = RealDateNow;
  }
});

test('§4.5: in document mode the today badge follows the planner zone', () => {
  const RealDateNow = Date.now;
  Date.now = () => Date.UTC(2027, 1, 16, 20, 0); // 2027-02-16 12:00 LA, 2027-02-17 09:00 Auckland
  try {
    const host = fakeDocument.createElement('div');
    host.clientWidth = 1200;
    const cal = createCalendar(host, {
      zone: 'America/Los_Angeles',
      date: '2027-02-16',
      view: 'week',
      nowLine: { setTimeout: () => 0, clearTimeout: () => {} },
      data: {
        format: 'CALloy',
        version: 3,
        uid: 'test-uid-0014-4000-8000-000000000000',
        settings: { timezone: 'Pacific/Auckland', zoneDisplay: 'document', dayStartHour: 0, dayEndHour: 24 },
        events: [], tasks: [], categories: [],
      },
    });
    try {
      const badge = findAll(host, 'ntcal-tg-dayhead').find((b) => b.getAttribute('aria-current') === 'date');
      assert.ok(badge, 'a today badge is rendered');
      assert.equal(badge.dataset.ntcalDate, '2027-02-17', 'document mode judges today by the planner zone');
    } finally {
      cal.destroy();
    }
  } finally {
    Date.now = RealDateNow;
  }
});

// --- §8.2 / review #9: a rejected navigation never poisons the instance ----------------------------

test('§8.2: an invalid date in setView/focusDate throws without corrupting the instance state', () => {
  const { host, cal } = mount({ view: 'week' });

  assert.throws(() => cal.setView('week', '2027-02-30'), (e) => e.code === 'INVALID_DATE', 'a non-existent civil date is rejected');
  assert.equal(cal.getView().date, '2027-02-16', 'the anchor survives a rejected setView');
  assert.doesNotThrow(() => cal.getView(), 'getView still works');
  assert.doesNotThrow(() => cal.getOccurrences(), 'getOccurrences still works');
  assert.doesNotThrow(() => {
    findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === 'Next period').click();
  }, 'the toolbar still navigates');
  assert.equal(cal.getView().date, '2027-02-23', 'the toolbar advanced exactly one week');

  assert.throws(() => cal.focusDate('2027-13-01'), (e) => e.code === 'INVALID_DATE', 'focusDate validates too');
  assert.doesNotThrow(() => cal.getOccurrences(), 'and still leaves the instance usable');

  cal.setView('day', '2027-02-18'); // the valid path still works
  assert.equal(cal.getView().view, 'day');
  assert.equal(cal.getView().date, '2027-02-18');
});

test('§8.2: createCalendar that fails its first render leaves no orphan DOM or observer', () => {
  let observing = 0;
  class RO { observe() { observing += 1; } disconnect() { observing -= 1; } }
  const host = fakeDocument.createElement('div');
  host.clientWidth = 1200;
  assert.throws(
    () => createCalendar(host, {
      data: fixtureText('semester-2027'),
      zone: 'America/New_York',
      date: '2027-13-01', // not a civil date: the first render throws INVALID_DATE
      view: 'week',
      ResizeObserver: RO,
    }),
    (e) => e.code === 'INVALID_DATE',
  );
  assert.equal(host.children.length, 0, 'nothing is left behind in the host');
  assert.equal(observing, 0, 'the narrow controller observer is disconnected');
});
