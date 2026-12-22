import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeDocument, findAll, findOne, getActiveElement, resetFocus } from "./fake-dom.js";
import { fixtureText, fixtureObject, REPO, docWith, timedEvent, timedTask } from "./helpers.js";

/** Consolidated CALloy tests: sheet.test.js, editor-resize.test.js */

describe("sheet", async () => {
/**
 * sheet.test.js — the create / edit / category sheet (spec §6.2).
 *
 * Three §6.2 clauses, each of which the pre-fix sheet broke:
 *   - instance-scoped ids: two calendars on one page must not share an `id` (or a `label for`);
 *   - read-only disables every input, not just the Save/Delete buttons;
 *   - dirty tracking compares the *normalized* form state, so undoing an edit is not "dirty".
 * Plus regression guards for the editable sheet, which must pass before and after the fix.
 *
 * Stage 2 (§6.1 / §6.3 / §6.4, A-79):
 *   - a create sheet offers Event | Task, so a task is creatable from the UI;
 *   - one-click suggestions and failed-save focus reach the *split* date/time and Until inputs;
 *   - the focus trap never lets Tab out, and closing returns focus to whatever opened the sheet.
 *
 * Fake DOM only (no querySelector): trees are walked by hand.
 */


globalThis.document = fakeDocument;

const { createCalendar, CalendarError } = await import('../../src/calloy/index.js');
const { createSheet } = await import('../../src/calloy/sheet.js');
const { applyDraft } = await import('../../src/calloy/mutate.js');
const { PALETTE } = await import('../../src/calloy/palette.js');

// Same teardown discipline as dom-smoke.test.js: a failed assertion must not leave the now-line
// timer running and hang `node --test`.
const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
});

function mount(options = {}) {
  const host = fakeDocument.createElement('div');
  const commits = [];
  const cal = createCalendar(host, {
    data: fixtureText('semester-2027'),
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
    ...options,
  });
  mounted.push(cal);
  return { host, cal, commits };
}

// --- tree helpers ------------------------------------------------------------------------------

function elements(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (child.nodeType !== 1) continue;
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

// The sheet sets `control.id` as a property and the title's id as an attribute; read both.
const idOf = (node) => node.getAttribute('id') ?? node.id ?? null;

const FORM_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA']);
const formControls = (root) => elements(root).filter((n) => FORM_TAGS.has(n.tagName));
const buttons = (root) => elements(root).filter((n) => n.tagName === 'BUTTON');

/** The control in the field row whose label reads `text` — found by structure, not by id. */
function control(root, text) {
  const label = findAll(root, 'ntcal-field-label').find((l) => l.textContent === text);
  assert.ok(label, `a field labelled "${text}" exists`);
  return label.parentNode.children.find((c) => c !== label);
}

const isDisabled = (node) => node.disabled === true && node.getAttribute('disabled') !== null;

function clickChip(host, pattern) {
  const chip = findAll(host, 'ntcal-chip').find((c) => pattern.test(c.getAttribute('aria-label')));
  assert.ok(chip, `a chip matching ${pattern} is rendered`);
  chip.click();
}

/** Open a bare sheet (no calendar around it) on a spec; handlers default to recorders. */
function openSheet(spec, handlers = {}) {
  const layer = fakeDocument.createElement('div');
  const calls = { save: [], delete: [], revert: [] };
  const sheet = createSheet(layer, {
    onSave: (draft, state) => { calls.save.push(draft); return handlers.onSave ? handlers.onSave(draft, state) : { ok: true }; },
    onDelete: (state, scope) => { calls.delete.push(scope); return handlers.onDelete ? handlers.onDelete(state, scope) : { ok: true }; },
    onRevert: () => { calls.revert.push(true); return { ok: true }; },
  });
  sheet.open(spec);
  return { layer, sheet, calls, dialog: () => findOne(layer, 'ntcal-sheet') };
}

const CATEGORIES = [{ id: 'c1', name: 'Chemistry', color: 'pine' }];

const TIMED_EVENT = {
  kind: 'event', id: 'e1', title: 'Organic Chemistry', description: 'Room 4\nBring goggles',
  categoryId: 'c1', color: 'plum', allDay: false,
  start: '2027-02-16T09:00', end: '2027-02-16T10:15', recurrence: null,
};
const ALL_DAY_EVENT = {
  kind: 'event', id: 'e2', title: 'Field trip', description: '', categoryId: null, color: null,
  allDay: true, start: '2027-02-16', end: '2027-02-18', recurrence: null,
};
const WEEKLY_EVENT = {
  kind: 'event', id: 'e3', title: 'Lab', description: 'Bench 2', categoryId: 'c1', color: null,
  allDay: false, start: '2027-02-15T13:00', end: '2027-02-15T15:00',
  recurrence: { freq: 'weekly', interval: 2, byDay: ['MO', 'WE'], until: '2027-05-01' },
};
const TASK = {
  kind: 'task', id: 't1', title: 'Problem set 4', description: 'Chapter 7', categoryId: 'c1',
  color: 'amber', dueDate: '2027-02-19', dueTime: '21:00', done: false, recurrence: null,
};
const CATEGORY = { id: 'c1', name: 'Chemistry', color: 'pine' };

const editSpec = (draft, extra = {}) => ({ mode: 'edit', categories: CATEGORIES, draft: { ...draft }, ...extra });

// --- Defect 1: instance-scoped ids -------------------------------------------------------------

// Each pair opens the same kind of sheet in two calendars, so a static id would collide.
const SHEET_KINDS = [
  ['an event edit sheet', (cal, host) => clickChip(host, /Organic Chemistry Lecture/)],
  ['a new task sheet', (cal) => cal.openSheet({ kind: 'new', date: '2027-02-16', itemKind: 'task' })],
  ['a new timed event sheet', (cal) => cal.openSheet({ kind: 'new', date: '2027-02-16', allDay: false })],
  ['a category sheet', (cal) => cal.openSheet({ kind: 'category' })],
];

for (const [name, open] of SHEET_KINDS) {
  test(`§6.2: two calendars with ${name} open share no id`, () => {
    const a = mount();
    const b = mount();
    open(a.cal, a.host);
    open(b.cal, b.host);
    const sheets = [findOne(a.host, 'ntcal-sheet'), findOne(b.host, 'ntcal-sheet')];
    assert.ok(sheets[0] && sheets[1], 'both sheets are open');

    const sheetIds = sheets.flatMap((s) => elements(s).map(idOf).filter(Boolean));
    assert.ok(sheetIds.length >= 6, `the sheets render their field ids (${sheetIds.length})`);

    // "Anywhere": both component trees, sheet and view alike, as they would sit on one page.
    const ids = [a.host, b.host].flatMap((h) => elements(h).map(idOf).filter(Boolean));
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepEqual(dupes, [], 'no id appears twice on the page');

    // Each dialog's accessible name resolves to its own title, and only to it.
    for (const s of sheets) {
      const target = s.getAttribute('aria-labelledby');
      const hits = ids.filter((id) => id === target);
      assert.equal(hits.length, 1, `aria-labelledby="${target}" resolves to one element`);
      assert.equal(idOf(findOne(s, 'ntcal-sheet-title')), target, 'and it is this sheet\'s title');
    }
  });
}

test('§6.2: every label `for` resolves to its own control, once, across two open sheets', () => {
  const a = mount();
  const b = mount();
  clickChip(a.host, /Organic Chemistry Lecture/);
  clickChip(b.host, /Organic Chemistry Lecture/);
  const page = [...elements(a.host), ...elements(b.host)];

  const labels = page.filter((n) => n.tagName === 'LABEL' && n.getAttribute('for') !== null);
  assert.ok(labels.length >= 2 * 10, `both sheets label their fields (${labels.length})`);
  for (const label of labels) {
    const target = label.getAttribute('for');
    const hits = page.filter((n) => idOf(n) === target);
    assert.equal(hits.length, 1, `label "${label.textContent}" for="${target}" resolves to exactly one element`);
    assert.equal(hits[0].parentNode, label.parentNode, `label "${label.textContent}" names the control in its own row`);
    assert.ok(FORM_TAGS.has(hits[0].tagName), `label "${label.textContent}" names a form control`);
  }
});

test('§6.2: a sheet keeps its own ids across reopen, and a second instance shares none', () => {
  // Ids are fixed per sheet instance, so reopening the same sheet re-uses its own ids.
  const { sheet, layer } = openSheet(editSpec(TIMED_EVENT));
  const first = elements(layer).map(idOf).filter(Boolean);
  sheet.closeNow();
  sheet.open(editSpec(TIMED_EVENT));
  assert.deepEqual(elements(layer).map(idOf).filter(Boolean), first, 'reopening keeps the same ids');

  const other = openSheet(editSpec(TIMED_EVENT));
  const second = elements(other.layer).map(idOf).filter(Boolean);
  assert.equal(second.filter((id) => first.includes(id)).length, 0, 'a second instance shares none');
});

// --- Defect 2: read-only disables every input ---------------------------------------------------

test('§6.2 read-only: a calendar in readOnly disables every field of an item it opens', async () => {
  const { host, commits } = mount({ readOnly: true });
  clickChip(host, /Organic Chemistry Lecture/);
  const dialog = findOne(host, 'ntcal-sheet');
  assert.ok(dialog, 'viewing an item still opens the sheet');

  const controls = formControls(dialog);
  // Title, description, category, colour, all day, 4 date/time, repeat, interval, until, 7 days.
  assert.ok(controls.length >= 19, `every field is rendered (${controls.length})`);
  for (const c of controls) {
    const name = c.getAttribute('aria-label') ?? idOf(c);
    assert.ok(isDisabled(c), `${name} is disabled (property and attribute)`);
    assert.equal(c.getAttribute('aria-disabled'), 'true', `${name} is aria-disabled`);
  }

  // Keyboard submit from a field builds nothing and commits nothing.
  control(dialog, 'Title').keydown('Enter');
  await Promise.resolve();
  assert.equal(commits.length, 0, 'Enter in a read-only sheet never commits');
  assert.ok(findOne(host, 'ntcal-sheet'), 'and does not close the sheet as if it had saved');

  // Close is the one live control, and it closes without a Discard prompt.
  const close = buttons(dialog).find((b) => b.textContent === 'Close');
  assert.ok(close, 'a Close button is rendered');
  assert.ok(!isDisabled(close) && close.getAttribute('aria-disabled') === null, 'Close stays live');
  close.click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'Close closes the sheet');
});

test('§6.2 read-only: Escape closes, from wherever the sheet put focus', () => {
  const { host } = mount({ readOnly: true });
  resetFocus();
  clickChip(host, /Organic Chemistry Lecture/);
  const dialog = findOne(host, 'ntcal-sheet');

  // A browser ignores focus() on a disabled control, so the sheet must focus something live
  // inside the dialog — otherwise Escape would never reach the dialog's key handler.
  const focused = getActiveElement();
  assert.ok(focused, 'the sheet moved focus');
  assert.ok(!isDisabled(focused), 'onto a control that can take focus');
  assert.ok(elements(dialog).includes(focused), 'inside the dialog');

  focused.keydown('Escape');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'Escape closes the read-only sheet');
});

const READ_ONLY_SPECS = [
  ['an overridden weekly occurrence', editSpec(WEEKLY_EVENT, { overridden: true, occurrenceKey: 'e3@2027-02-17T13:00' })],
  ['a task', editSpec(TASK)],
  ['a category', { mode: 'category', draft: { ...CATEGORY } }],
];

for (const [name, spec] of READ_ONLY_SPECS) {
  test(`§6.2 read-only: ${name} — no write path survives, Close and Escape still close`, () => {
    const { sheet, calls, dialog } = openSheet({ ...spec, readOnly: true });
    const root = dialog();

    const controls = formControls(root);
    assert.ok(controls.length > 0, 'the sheet has fields');
    for (const c of controls) {
      const label = c.getAttribute('aria-label') ?? idOf(c);
      assert.ok(isDisabled(c), `${label} is disabled`);
      assert.equal(c.getAttribute('aria-disabled'), 'true', `${label} is aria-disabled`);
    }

    // Every button except Close (Delete, Revert, Save, suggestions, swatches) is either absent
    // or disabled, and the same goes for any non-native control the sheet might render.
    const others = buttons(root).filter((b) => b.textContent !== 'Close');
    for (const b of others) {
      assert.ok(isDisabled(b), `"${b.textContent}" is disabled`);
      assert.equal(b.getAttribute('aria-disabled'), 'true', `"${b.textContent}" is aria-disabled`);
    }
    for (const n of elements(root).filter((x) => x.getAttribute('role') === 'button')) {
      assert.equal(n.getAttribute('aria-disabled'), 'true', 'a role="button" control is aria-disabled');
    }
    const live = buttons(root).filter((b) => !isDisabled(b)).map((b) => b.textContent);
    assert.deepEqual(live, ['Close'], 'Close is the only live button');

    // Defence in depth: even a scripted edit plus a keyboard submit builds no draft.
    const first = controls.find((c) => c.tagName === 'INPUT' && c.getAttribute('type') === 'text');
    first.value = `${first.value} edited`;
    first.keydown('Enter');
    root.keydown('Enter');
    for (const b of others) b.click();
    assert.equal(calls.save.length, 0, 'onSave never runs');
    assert.equal(calls.delete.length, 0, 'onDelete never runs');
    assert.equal(calls.revert.length, 0, 'onRevert never runs');
    assert.equal(sheet.isDirty(), false, 'a read-only sheet is never dirty, so Close never prompts');

    root.keydown('Escape');
    assert.equal(sheet.isOpen(), false, 'Escape closes');

    sheet.open({ ...spec, readOnly: true });
    buttons(dialog()).find((b) => b.textContent === 'Close').click();
    assert.equal(sheet.isOpen(), false, 'Close closes');
  });
}

// Control group: the lock must not leak into an editable sheet.
test('§6.2: an editable sheet locks nothing and focuses the dialog, never a text input', () => {
  resetFocus();
  const { dialog } = openSheet(editSpec(WEEKLY_EVENT, { overridden: true, occurrenceKey: 'e3@2027-02-17T13:00' }));
  const root = dialog();
  for (const n of [...formControls(root), ...buttons(root)]) {
    assert.ok(!isDisabled(n), `${n.getAttribute('aria-label') ?? n.textContent} is live`);
    assert.equal(n.getAttribute('aria-disabled'), null, `${n.getAttribute('aria-label') ?? n.textContent} is not aria-disabled`);
  }
  const labels = buttons(root).map((b) => b.textContent);
  for (const want of ['Delete this occurrence', 'Revert this occurrence', 'Cancel', 'Save']) {
    assert.ok(labels.includes(want), `the footer offers ${want}`);
  }
  // Mobile defect fix: an existing item is opened to view or edit — focus the dialog itself
  // (tabindex="-1"), not the Title input, so no on-screen keyboard appears over the sheet.
  const focused = getActiveElement();
  assert.equal(focused, root, 'focus starts on the dialog itself');
  assert.ok(!['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName), 'and not on a form control');
});

// --- Defect 3: dirty tracking on normalized drafts ----------------------------------------------

test('§6.2 dirty: change the title and change it back — not dirty; change it — dirty', () => {
  const { sheet, dialog } = openSheet(editSpec(TIMED_EVENT));
  const title = control(dialog(), 'Title');
  assert.equal(sheet.isDirty(), false, 'an untouched sheet is clean');

  title.value = 'Inorganic Chemistry';
  assert.equal(sheet.isDirty(), true, 'a real change is dirty');
  title.value = TIMED_EVENT.title;
  assert.equal(sheet.isDirty(), false, 'changing it back is clean again');

  title.value = 'Organic  Chemistry';
  assert.equal(sheet.isDirty(), true, 'an interior change is still a change');
});

test('§6.2 dirty: a whitespace-only difference is not dirty', () => {
  const { sheet, dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const title = control(root, 'Title');
  const description = control(root, 'Description');

  title.value = `  ${TIMED_EVENT.title}  `;
  assert.equal(sheet.isDirty(), false, 'surrounding spaces on the title are not a change');
  description.value = `${TIMED_EVENT.description}\n\n`;
  assert.equal(sheet.isDirty(), false, 'trailing newlines on the description are not a change');
  control(root, 'Start time').value = ' 09:00 ';
  assert.equal(sheet.isDirty(), false, 'padding a time is not a change');

  title.value = `  ${TIMED_EVENT.title}!`;
  assert.equal(sheet.isDirty(), true, 'but a real edit next to whitespace is');
});

test('§6.2 dirty: an empty and a blank due time are the same "no time"', () => {
  const { sheet, dialog } = openSheet(editSpec({ ...TASK, dueTime: null }));
  const dueTime = control(dialog(), 'Due time');
  dueTime.value = '   ';
  assert.equal(sheet.isDirty(), false, 'whitespace in an empty time field is still no time');
  dueTime.value = '08:00';
  assert.equal(sheet.isDirty(), true, 'a time where there was none is a change');
});

test('§6.2 dirty: the baseline is the built form, not the raw draft', () => {
  // The form echoes a default `interval: 1` and its own key order; neither is an edit.
  const draft = {
    recurrence: { byDay: ['MO', 'WE'], freq: 'weekly' },
    end: '2027-02-15T15:00', start: '2027-02-15T13:00', allDay: false,
    title: 'Lab', kind: 'event', id: 'e9', description: '', categoryId: null, color: null,
  };
  const { sheet, dialog } = openSheet(editSpec(draft));
  assert.equal(sheet.isDirty(), false, 'an untouched sheet with a defaulted interval is clean');

  const cancel = buttons(dialog()).find((b) => b.textContent === 'Cancel');
  cancel.click();
  assert.equal(sheet.isOpen(), false, 'Cancel closes an untouched sheet without a Discard prompt');
});

test('§6.2 dirty: Cancel prompts only on a real change', () => {
  const { sheet, dialog } = openSheet(editSpec(TIMED_EVENT));
  const title = control(dialog(), 'Title');
  title.value = 'Something else';
  buttons(dialog()).find((b) => b.textContent === 'Cancel').click();
  assert.equal(sheet.isOpen(), true, 'a dirty sheet does not close on Cancel');
  assert.ok(findOne(dialog(), 'ntcal-sheet-prompt'), 'it asks to discard');

  buttons(dialog()).find((b) => b.textContent === 'Keep editing').click();
  title.value = `${TIMED_EVENT.title} `;
  buttons(dialog()).find((b) => b.textContent === 'Cancel').click();
  assert.equal(sheet.isOpen(), false, 'undoing the edit (up to whitespace) lets Cancel close');
});

test('§8.3: closeSheet() is guarded by the normalized dirty check', () => {
  const { host, cal } = mount();
  clickChip(host, /Organic Chemistry Lecture/);
  const title = control(findOne(host, 'ntcal-sheet'), 'Title');
  const original = title.value;

  title.value = 'Renamed';
  assert.throws(() => cal.closeSheet(), (e) => e instanceof CalendarError && e.code === 'SHEET_DIRTY');

  title.value = `${original}   `;
  assert.doesNotThrow(() => cal.closeSheet(), 'an undone edit does not block a legitimate close');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the sheet closed');
});

// --- Regression guards: the editable sheet is unchanged ----------------------------------------

for (const [name, draft] of [
  ['a timed event', TIMED_EVENT],
  ['an all-day event', ALL_DAY_EVENT],
  ['a weekly event', WEEKLY_EVENT],
  ['a task', TASK],
]) {
  test(`regression: Save round-trips ${name} unchanged`, () => {
    const { sheet, calls, dialog } = openSheet(editSpec(draft));
    buttons(dialog()).find((b) => b.textContent === 'Save').click();
    assert.equal(calls.save.length, 1, 'onSave ran once');
    assert.deepEqual(calls.save[0], draft, 'the draft comes back exactly as it went in');
    assert.equal(sheet.isOpen(), false, 'an ok save closes');
  });
}

test('regression: Save round-trips a category unchanged', () => {
  const { calls, dialog } = openSheet({ mode: 'category', draft: { ...CATEGORY } });
  buttons(dialog()).find((b) => b.textContent === 'Save').click();
  assert.deepEqual(calls.save[0], CATEGORY);
});

test('regression: edits reach the draft, including the all-day toggle; Enter submits', () => {
  const { calls, dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  control(root, 'Title').value = 'Exam';
  chooseSwatch(colorGroup(root), 'indigo');
  control(root, 'All day').checked = true;
  control(root, 'End date').value = '2027-02-17';
  control(root, 'Title').keydown('Enter');
  assert.equal(calls.save.length, 1, 'Enter in a text field submits');
  assert.deepEqual(calls.save[0], {
    ...TIMED_EVENT, title: 'Exam', color: 'indigo', allDay: true, start: '2027-02-16', end: '2027-02-17',
  });
});

test('regression: a rejected save keeps the sheet open with the error and the suggestion', () => {
  let attempt = 0;
  const { sheet, calls, dialog } = openSheet(editSpec(WEEKLY_EVENT), {
    onSave: () => {
      attempt += 1;
      if (attempt > 1) return { ok: true };
      return {
        ok: false,
        errors: [{ field: 'title', message: 'Title is too long.' }],
        warnings: [{ field: 'until', message: 'Repeats past the term.', suggest: { field: 'until', value: '2027-04-30' } }],
      };
    },
  });
  resetFocus();
  buttons(dialog()).find((b) => b.textContent === 'Save').click();
  assert.equal(sheet.isOpen(), true, 'a rejected save leaves the sheet open');
  const box = findOne(dialog(), 'ntcal-sheet-errors');
  assert.equal(findOne(box, 'ntcal-error').textContent, 'Title is too long.');
  assert.equal(findOne(box, 'ntcal-error').dataset.field, 'title');
  assert.equal(findOne(box, 'ntcal-warning').textContent, 'Repeats past the term.');
  assert.equal(getActiveElement(), control(dialog(), 'Title'), 'focus moves to the failing field');

  findOne(box, 'ntcal-sheet-suggest').click();
  assert.equal(calls.save.length, 2, 'the suggestion saves again');
  assert.equal(calls.save[1].recurrence.until, '2027-04-30', 'with the suggested value applied');
  assert.equal(sheet.isOpen(), false, 'and the accepted save closes');
});

// =============================================================================================
// Stage 2 — §6.1 kind chooser, §6.3 suggestions / failed-save focus (A-79), §6.4 focus trap
// =============================================================================================

const radios = (root) => elements(root).filter((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'radio');
const fieldLabels = (root) => findAll(root, 'ntcal-field-label').map((l) => l.textContent);
const saveButton = (root) => buttons(root).find((b) => b.textContent === 'Save');
const messages = (root, cls) => findAll(findOne(root, 'ntcal-sheet-errors'), cls).map((n) => n.textContent);

/** Choose a kind the way a browser reports it: the radio becomes checked, then `change` fires. */
function pickKind(root, value) {
  const radio = radios(root).find((r) => r.getAttribute('value') === value);
  assert.ok(radio, `a "${value}" radio is rendered`);
  radio.checked = true;
  radio.dispatchEvent({ type: 'change' });
}

const EVENT_FIELDS = ['All day', 'Start date', 'Start time', 'End date', 'End time'];
const TASK_FIELDS = ['Due date', 'Due time', 'Done'];

const NEW_TIMED = {
  kind: 'event', id: null, title: '', description: '', categoryId: null, color: null,
  allDay: false, start: '2027-02-16T09:00', end: '2027-02-16T10:30', recurrence: null,
};
const NEW_ALL_DAY = { ...NEW_TIMED, allDay: true, start: '2027-02-16', end: '2027-02-18' };
const createSpec = (draft, extra = {}) => ({ mode: 'create', categories: CATEGORIES, draft: { ...draft }, scope: 'series', ...extra });

// --- §6.1: Event | Task in create mode ----------------------------------------------------------

test('§6.1: a create sheet offers Event | Task as a labelled radiogroup, Event by default', () => {
  const { dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();

  // The kind chooser is the sheet's kind radiogroup — the color swatch grids (§6.2.1) are other
  // radiogroups, so the count is scoped to the chooser this test is about.
  const kind = findOne(root, 'ntcal-sheet-kind');
  assert.ok(kind, 'the kind chooser renders');
  assert.equal(kind.getAttribute('role'), 'radiogroup');
  const labelId = kind.getAttribute('aria-labelledby');
  const label = elements(root).find((n) => idOf(n) === labelId);
  assert.ok(label && label.textContent.trim(), `aria-labelledby="${labelId}" names visible text in the dialog`);

  const options = radios(kind);
  assert.deepEqual(options.map((r) => r.getAttribute('value')), ['event', 'task']);
  assert.deepEqual(options.map((r) => r.parentNode.textContent), ['Event', 'Task'], 'each radio has a visible label');
  assert.deepEqual(options.map((r) => r.checked), [true, false], 'Event is the default');
  assert.equal(new Set(options.map((r) => r.getAttribute('name'))).size, 1, 'the two radios are one group');

  // Like an id, the group name is per instance: two calendars' choosers must not merge.
  const other = openSheet(createSpec(NEW_TIMED));
  assert.notEqual(radios(findOne(other.dialog(), 'ntcal-sheet-kind'))[0].getAttribute('name'), options[0].getAttribute('name'));
});

test('§6.1: picking Task renders the task fields, keeps what was typed, and saves a task draft', () => {
  const { sheet, calls, dialog } = openSheet(createSpec(NEW_TIMED));
  let root = dialog();
  control(root, 'Title').value = 'Read chapter 7';
  control(root, 'Description').value = 'Pages 120-160';
  control(root, 'Category').value = 'c1';
  chooseSwatch(colorGroup(root), 'amber');

  pickKind(root, 'task');
  root = dialog();
  assert.equal(findOne(root, 'ntcal-sheet-title').textContent, 'New task');
  for (const name of EVENT_FIELDS) assert.ok(!fieldLabels(root).includes(name), `no "${name}" field on a task`);
  // Leaving a timed event: due date = its start date, due time = its start time.
  assert.equal(control(root, 'Due date').value, '2027-02-16');
  assert.equal(control(root, 'Due time').value, '09:00');
  assert.equal(control(root, 'Done').checked, false);
  assert.equal(control(root, 'Title').value, 'Read chapter 7', 'title survives the switch');
  assert.equal(control(root, 'Description').value, 'Pages 120-160', 'description survives');
  assert.equal(control(root, 'Category').value, 'c1', 'category survives');
  assert.equal(swatchChecked(colorGroup(root)), 'amber', 'colour survives');
  assert.ok(fieldLabels(root).includes('Repeats'), 'a task keeps its Repeat section');
  assert.equal(sheet.getDraft().kind, 'task', 'readDraft() reports the chosen kind');

  saveButton(root).click();
  assert.deepEqual(calls.save[0], {
    kind: 'task', id: null, title: 'Read chapter 7', description: 'Pages 120-160', categoryId: 'c1',
    color: 'amber', dueDate: '2027-02-16', dueTime: '09:00', done: false, recurrence: null,
  }, 'onSave receives a clean task draft — no event keys left over');
});

test('§6.1: picking Event again restores the event fields, with the title preserved', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED));
  control(dialog(), 'Title').value = 'Read chapter 7';
  pickKind(dialog(), 'task');
  pickKind(dialog(), 'event');

  const root = dialog();
  assert.equal(findOne(root, 'ntcal-sheet-title').textContent, 'New event');
  for (const name of TASK_FIELDS) assert.ok(!fieldLabels(root).includes(name), `no "${name}" field on an event`);
  assert.equal(control(root, 'Title').value, 'Read chapter 7', 'the title came through both switches');
  assert.equal(control(root, 'All day').checked, false);
  assert.equal(control(root, 'Start date').value, '2027-02-16');
  assert.equal(control(root, 'Start time').value, '09:00');
  assert.equal(control(root, 'End date').value, '2027-02-16');
  assert.equal(control(root, 'End time').value, '10:30', 'the end the event had is restored, not re-derived');
  assert.equal(sheet.getDraft().kind, 'event');
  assert.deepEqual(radios(findOne(root, 'ntcal-sheet-kind')).map((r) => r.checked), [true, false], 'the chooser shows Event');
});

test('§6.1: all-day → task has no due time; a due date changed in task mode moves the event back', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_ALL_DAY));
  pickKind(dialog(), 'task');
  assert.equal(control(dialog(), 'Due date').value, '2027-02-16');
  assert.equal(control(dialog(), 'Due time').value, '', 'an all-day start has no time to carry');

  control(dialog(), 'Due date').value = '2027-02-20';
  pickKind(dialog(), 'event');
  const draft = sheet.getDraft();
  assert.deepEqual([draft.allDay, draft.start, draft.end], [true, '2027-02-20', '2027-02-22'],
    'still all-day, re-anchored on the new date, the three-day span kept');

  // A due time turns it into a timed event at that time, an hour long when there is no span to keep.
  pickKind(dialog(), 'task');
  control(dialog(), 'Due time').value = '14:00';
  pickKind(dialog(), 'event');
  const timed = sheet.getDraft();
  assert.deepEqual([timed.allDay, timed.start, timed.end], [false, '2027-02-20T14:00', '2027-02-20T15:00']);
});

test('§6.1/§6.2: an untouched create sheet switched to Task and back is still clean', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED));
  pickKind(dialog(), 'task');
  assert.equal(sheet.isDirty(), true, 'a different kind is a different form');
  pickKind(dialog(), 'event');
  assert.equal(sheet.isDirty(), false, 'back where it started: nothing to discard');
  buttons(dialog()).find((b) => b.textContent === 'Cancel').click();
  assert.equal(sheet.isOpen(), false, 'Cancel closes without a Discard prompt');
});

test('§6.1: a task created through the calendar UI is committed as a task', async () => {
  const { host, cal, commits } = mount();
  const before = JSON.parse(cal.getData());
  cal.openSheet({ kind: 'new', date: '2027-02-16' });
  const root = findOne(host, 'ntcal-sheet');
  pickKind(root, 'task');
  control(findOne(host, 'ntcal-sheet'), 'Title').value = 'Read chapter 7';
  saveButton(findOne(host, 'ntcal-sheet')).click();
  await Promise.resolve();

  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save was accepted and the sheet closed');
  assert.equal(commits.length, 1, 'one commit');
  const after = JSON.parse(commits[0]);
  assert.equal(after.tasks.length, before.tasks.length + 1, 'a task was added');
  assert.equal(after.events.length, before.events.length, 'and no event');
  const task = after.tasks.find((t) => t.title === 'Read chapter 7');
  assert.ok(task, 'with the typed title');
  // v2 (plan §4/T-2): a task stores ONE `due` field — a bare civil date when it has no time.
  assert.equal(task.due, '2027-02-16', 'due on the day the sheet was opened for');
  assert.equal(task.start, undefined, 'carrying no event keys');
});

for (const [name, draft] of [['an event', TIMED_EVENT], ['a task', TASK]]) {
  test(`§6.1: editing ${name} shows no kind chooser — its kind is fixed`, () => {
    const { dialog } = openSheet(editSpec(draft));
    const root = dialog();
    // The color swatch grids (§6.2.1) are radiogroups too — the chooser is what must be absent.
    const choosers = elements(root).filter((n) => n.getAttribute('role') === 'radiogroup'
      && !n.classList.contains('ntcal-sheet-swatches'));
    assert.equal(choosers.length, 0, 'no radiogroup beyond the color swatch grids');
    assert.equal(radios(root).filter((r) => !r.classList.contains('ntcal-swatch-radio')).length, 0, 'no chooser radios');
    assert.equal(findOne(root, 'ntcal-sheet-kind'), null);
  });
}

// --- §6.3 / A-79: suggestions and failed-save focus reach the real inputs ---------------------

/**
 * onSave backed by the real series save (applyDraft on an empty planner), so the payloads are
 * exactly what mutate.js emits, repeat-rule checks included.
 */
const VALIDATION = { zone: 'America/New_York', locale: 'en-US' };
function validating(draft) {
  const { errors, warnings } = applyDraft(docWith(), draft, VALIDATION);
  return errors.length ? { ok: false, errors, warnings } : { ok: true };
}

test('§6.3/A-79: a timed DST-gap suggestion fills the start date AND time inputs, and its message goes', () => {
  // The title is left empty so the re-save is still rejected and the sheet stays open to inspect.
  const draft = { ...TIMED_EVENT, title: '', start: '2027-03-14T02:00', end: '2027-03-14T04:00' };
  const { sheet, calls, dialog } = openSheet(editSpec(draft), { onSave: validating });
  saveButton(dialog()).click();
  const gap = messages(dialog(), 'ntcal-error').find((m) => /does not exist/.test(m));
  assert.ok(gap, 'the DST-gap error is shown');

  findOne(dialog(), 'ntcal-sheet-suggest').click();
  const root = dialog();
  assert.equal(control(root, 'Start date').value, '2027-03-14', 'the date half went to the date input');
  assert.equal(control(root, 'Start time').value, '03:00', 'the time half went to the time input');
  assert.equal(calls.save[1].start, '2027-03-14T03:00', 'the one-click accept re-saved with the suggested start');
  assert.ok(!messages(root, 'ntcal-error').includes(gap), 'the gap message is gone from the error region');
  assert.equal(findAll(root, 'ntcal-sheet-suggest').length, 0, 'and so is its button');
  assert.deepEqual(messages(root, 'ntcal-error'), ['Title is required.'], 'only the unrelated error remains');
  assert.equal(sheet.isOpen(), true);
});

test('§6.3: an all-day start suggestion is a bare date — it fills the date input only', () => {
  const SUGGESTED = '2027-02-20';
  const startError = { field: 'start', message: 'Pick a day in term.', suggest: { field: 'start', value: SUGGESTED } };
  const holdOpen = { field: 'title', message: 'Hold the sheet open.' };
  const { calls, dialog } = openSheet(editSpec(ALL_DAY_EVENT), {
    onSave: (draft) => ({ ok: false, errors: draft.start === SUGGESTED ? [holdOpen] : [startError, holdOpen] }),
  });
  saveButton(dialog()).click();
  assert.ok(messages(dialog(), 'ntcal-error').includes(startError.message));

  findOne(dialog(), 'ntcal-sheet-suggest').click();
  const root = dialog();
  assert.equal(control(root, 'Start date').value, SUGGESTED, 'the date input took the suggestion');
  assert.equal(control(root, 'Start time').value, '', 'the time input of an all-day event is untouched');
  assert.equal(control(root, 'End date').value, '2027-02-18', 'the end is not the start');
  assert.deepEqual([calls.save[1].allDay, calls.save[1].start], [true, SUGGESTED], 'and it stays all-day');
  assert.ok(!messages(root, 'ntcal-error').includes(startError.message), 'the suggestion message is gone');
});

test('§7.7: an until past the term end is not an error and offers no clamp', () => {
  // The term end is a hint the views show, never a limit on the rule (v3).
  const draft = { ...WEEKLY_EVENT, title: '', recurrence: { ...WEEKLY_EVENT.recurrence, until: '2029-06-30' } };
  const { sheet, dialog } = openSheet(editSpec(draft), { onSave: validating });
  saveButton(dialog()).click();
  assert.equal(sheet.isOpen(), true, 'the broken title keeps the sheet open');
  assert.deepEqual(messages(dialog(), 'ntcal-error'), ['Title is required.'], 'the far end is fine');
  assert.equal(findAll(dialog(), 'ntcal-sheet-suggest').length, 0, 'no clamp is offered');
});

test('§6.3 (spec gap): an until before the series start is rejected and focuses the Until input', () => {
  // WEEKLY_EVENT starts Mon 2027-02-15; until 2027-02-01 would generate zero occurrences and the
  // item would vanish. §6.3 lists no row for it — the sheet must still refuse the save.
  const draft = { ...WEEKLY_EVENT, recurrence: { ...WEEKLY_EVENT.recurrence, until: '2027-02-01' } };
  const { sheet, calls, dialog } = openSheet(editSpec(draft), { onSave: validating });
  resetFocus();
  saveButton(dialog()).click();
  const root = dialog();
  assert.equal(sheet.isOpen(), true, 'the sheet stays open');
  assert.equal(calls.save.length, 1, 'exactly one save was attempted');
  assert.deepEqual(messages(root, 'ntcal-error'), ['Until must be on or after Feb 15.'],
    'the message names the Until field and the first possible occurrence');
  assert.equal(getActiveElement(), control(root, 'Until'), 'focus lands on the offending input');
  assert.equal(control(root, 'Until').getAttribute('aria-invalid'), 'true');
});

for (const [field, label] of [['start', 'Start date'], ['end', 'End date'], ['recurrence.until', 'Until']]) {
  test(`§6.3/A-79: an invalid save with a \`${field}\` error focuses the ${label} input`, () => {
    const { dialog } = openSheet(editSpec(WEEKLY_EVENT), {
      // A field-less error first (the item limit): focus goes to the first error it can place.
      onSave: () => ({ ok: false, errors: [{ field: null, message: 'Planner is full.' }, { field, message: 'Fix this.' }] }),
    });
    resetFocus();
    saveButton(dialog()).click();
    assert.equal(getActiveElement(), control(dialog(), label), `focus is on ${label}`);
  });
}

test('§6.3/A-79: the real DST-gap error focuses the start DATE input of the split pair', () => {
  const draft = { ...TIMED_EVENT, start: '2027-03-14T02:00', end: '2027-03-14T04:00' };
  const { dialog } = openSheet(editSpec(draft), { onSave: validating });
  resetFocus();
  saveButton(dialog()).click();
  assert.equal(getActiveElement(), control(dialog(), 'Start date'));
});

// --- §6.2 / §6.4: focus trap --------------------------------------------------------------------

test('§6.2 focus trap: Tab from the last control wraps to the first, Shift+Tab from the first to the last', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const title = control(root, 'Title');
  const save = saveButton(root);

  save.focus();
  assert.equal(save.keydown('Tab'), false, 'the browser default Tab is suppressed');
  assert.equal(getActiveElement(), title, 'Tab from Save (last) wraps to Title (first)');
  assert.equal(title.keydown('Tab', { shiftKey: true }), false);
  assert.equal(getActiveElement(), save, 'Shift+Tab from Title (first) wraps to Save (last)');

  // A full lap visits every live control once and never leaves the dialog.
  const inside = new Set(elements(root));
  const seen = [];
  let node = title;
  do {
    seen.push(node);
    node.keydown('Tab');
    node = getActiveElement();
    assert.ok(inside.has(node), 'focus stayed in the dialog');
  } while (node !== title && seen.length < 50);
  assert.equal(node, title, 'the ring closes');
  assert.equal(new Set(seen).size, seen.length, 'no control visited twice in one lap');
});

test('§6.2 focus trap: a disabled control is skipped in both directions', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const description = control(root, 'Description');
  description.disabled = true;
  description.setAttribute('disabled', '');

  control(root, 'Title').focus();
  control(root, 'Title').keydown('Tab');
  assert.equal(getActiveElement(), control(root, 'Category'), 'Tab skips the disabled Description');
  control(root, 'Category').keydown('Tab', { shiftKey: true });
  assert.equal(getActiveElement(), control(root, 'Title'), 'and so does Shift+Tab');
});

test('§6.2 focus trap: Tab from a node off the ring still cannot leave the dialog', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();

  // Focus on the dialog itself (not a control): Tab enters the ring at either end.
  assert.equal(root.keydown('Tab'), false, 'Tab on the dialog is not handed to the browser');
  assert.equal(getActiveElement(), control(root, 'Title'));
  assert.equal(root.keydown('Tab', { shiftKey: true }), false);
  assert.equal(getActiveElement(), saveButton(root));

  // A control disabled while it held focus is off the ring: Tab moves on from where it sits.
  const description = control(root, 'Description');
  description.focus();
  description.disabled = true;
  description.setAttribute('disabled', '');
  // §6.2.1 reordered the fields (title → category/color → schedule → recurrence → description),
  // so the description is the last field: Tab from it wraps into the footer row, Shift+Tab back
  // to the previous field (the Repeat frequency).
  assert.equal(description.keydown('Tab'), false);
  assert.equal(getActiveElement(), control(root, 'Location'), 'forward to the next live control');
  assert.equal(description.keydown('Tab', { shiftKey: true }), false);
  assert.equal(getActiveElement(), control(root, 'Repeats'), 'back to the previous one');
});

test('§6.1/§6.2: the kind chooser is one Tab stop — its checked radio', () => {
  const { dialog } = openSheet(createSpec(NEW_TIMED));
  let root = dialog();
  const [eventRadio] = radios(root);

  control(root, 'Title').keydown('Tab', { shiftKey: true });
  assert.equal(getActiveElement(), eventRadio, 'Shift+Tab from Title lands on the checked radio');
  eventRadio.keydown('Tab', { shiftKey: true });
  assert.equal(getActiveElement(), saveButton(root), 'and from it wraps to the last control');
  eventRadio.keydown('Tab');
  assert.equal(getActiveElement(), control(root, 'Title'), 'Tab skips the unchecked radio');

  pickKind(root, 'task');
  root = dialog();
  const taskRadio = radios(root)[1];
  control(root, 'Title').keydown('Tab', { shiftKey: true });
  assert.equal(getActiveElement(), taskRadio, 'after the switch the Task radio is the stop');
});

// --- §6.2: focus returns to whatever opened the sheet ------------------------------------------

test('§6.2: closing a create sheet returns focus to the day cell that opened it', () => {
  const { host } = mount();
  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.focus();
  cell.keydown('Enter');
  assert.equal(findOne(host, 'ntcal-sheet-title').textContent, 'New event', 'Enter on the cell opened a create sheet');
  assert.notEqual(getActiveElement(), cell, 'the sheet took focus');

  buttons(findOne(host, 'ntcal-sheet')).find((b) => b.textContent === 'Cancel').click();
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'closed');
  assert.equal(getActiveElement(), cell, 'focus is back on the day cell');
});

test('§6.2: closing an edit sheet returns focus to the occurrence (index.js returnFocus)', () => {
  const { host } = mount();
  const chip = findAll(host, 'ntcal-chip').find((c) => /Organic Chemistry Lecture/.test(c.getAttribute('aria-label')));
  chip.focus();
  chip.keydown('Enter');
  assert.ok(findOne(host, 'ntcal-sheet'), 'opened');
  buttons(findOne(host, 'ntcal-sheet')).find((b) => b.textContent === 'Cancel').click();
  assert.equal(getActiveElement(), chip, 'focus is back on the occurrence');
});

test('§6.2: a deleted occurrence hands focus to its day cell', () => {
  const { host } = mount();
  const chip = findAll(host, 'ntcal-chip').find((c) => /Organic Chemistry Lecture/.test(c.getAttribute('aria-label')));
  const date = chip.dataset.occKey.split('@')[1].slice(0, 10);
  chip.focus();
  chip.keydown('Enter');
  const sheet = () => findOne(host, 'ntcal-sheet');
  buttons(sheet()).find((b) => /^Delete/.test(b.textContent)).click();
  buttons(sheet()).find((b) => b.textContent === 'Confirm delete').click();
  assert.equal(sheet(), null, 'deleted and closed');
  const focused = getActiveElement();
  assert.notEqual(focused, chip, 'the old chip is gone');
  assert.equal(focused?.dataset.ntcalDate, date, 'focus is on the day the occurrence was on');
  assert.ok(elements(host).includes(focused), 'a live element of this calendar');
});

test('§6.2/§6.4: when the opener is gone, focus falls back to the grid\'s roving cell', () => {
  const { host, cal } = mount();
  const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-02-16');
  cell.focus();
  cell.keydown('Enter');
  cal.setView('week'); // re-renders the view under the open sheet: the month cell is detached
  assert.ok(!elements(host).includes(cell), 'the opener is no longer on the page');

  findOne(host, 'ntcal-sheet').keydown('Escape');
  const focused = getActiveElement();
  assert.ok(elements(host).includes(focused), 'focus is on a live element of this calendar');
  assert.equal(focused.dataset.ntcalDate, '2027-02-16', 'the roving date');
  assert.equal(focused.getAttribute('tabindex'), '0', 'the one tabbable cell');

  // Same fallback when nothing was focused at all (an API open).
  resetFocus();
  cal.openSheet({ kind: 'new', date: '2027-02-17' });
  findOne(host, 'ntcal-sheet').keydown('Escape');
  assert.equal(getActiveElement()?.getAttribute('tabindex'), '0', 'the roving cell again');
});

// --- §6.2 mobile: opening an existing item must not raise the on-screen keyboard ---------------

test('§6.2/A-10: a create sheet focuses the Title input, ready to type', () => {
  resetFocus();
  const { dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();
  assert.equal(getActiveElement(), control(root, 'Title'), 'the Title input holds focus');
});

test('§6.2: opening an existing item focuses the dialog itself — no input, no keyboard', () => {
  resetFocus();
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const focused = getActiveElement();
  assert.equal(focused, root, 'the dialog (tabindex="-1") holds focus');
  assert.ok(!['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName), 'focus is not on a form control');
  assert.ok(!formControls(root).includes(focused), 'and not on any field of the sheet');
});

test('§6.2: opening an existing task focuses the dialog too', () => {
  resetFocus();
  const { dialog } = openSheet(editSpec(TASK));
  assert.equal(getActiveElement(), dialog(), 'the dialog holds focus, not the Title input');
});

test('§6.2: opening an item from a chip focuses the dialog, and Escape still closes from there', () => {
  const { host } = mount();
  const chip = findAll(host, 'ntcal-chip').find((c) => /Organic Chemistry Lecture/.test(c.getAttribute('aria-label')));
  chip.focus();
  chip.keydown('Enter');
  const root = findOne(host, 'ntcal-sheet');
  assert.ok(root, 'the sheet opened');
  const focused = getActiveElement();
  assert.equal(focused, root, 'focus is on the dialog, not a field');
  assert.ok(!formControls(root).includes(focused), 'no field of the sheet took focus');
  focused.keydown('Escape');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'Escape still closes the sheet from the dialog');
  assert.equal(getActiveElement(), chip, 'and focus returns to the chip that opened it');
});

test('§6.2/A-79: a rejected save on an item opened to view still focuses the first invalid field', () => {
  const { dialog } = openSheet(editSpec(WEEKLY_EVENT), {
    onSave: () => ({ ok: false, errors: [{ field: 'recurrence.until', message: 'Repeats past the term.' }] }),
  });
  const root = dialog();
  assert.equal(getActiveElement(), root, 'the open put focus on the dialog, not the Title');
  resetFocus();
  saveButton(root).click();
  assert.equal(getActiveElement(), control(root, 'Until'), 'the rejected save focuses the invalid field');
});

test('§6.2 read-only: opening an existing item still lands on a live control, not a disabled field', () => {
  resetFocus();
  const { dialog } = openSheet({ ...editSpec(TIMED_EVENT), readOnly: true });
  const focused = getActiveElement();
  assert.ok(focused, 'the sheet moved focus');
  assert.ok(!isDisabled(focused), 'onto a control that can take focus');
  assert.ok(elements(dialog()).includes(focused), 'inside the dialog');
  assert.ok(!formControls(dialog()).includes(focused), 'not on a (disabled) field');
});

// --- Stage-1 guard: read-only still cannot submit ----------------------------------------------

test('§6.2 read-only (stage-1 guard): an edit sheet still cannot submit, and Tab stays on Close', () => {
  const { sheet, calls, dialog } = openSheet({ ...editSpec(TIMED_EVENT), readOnly: true });
  const root = dialog();
  assert.equal(radios(root).filter((r) => !r.classList.contains('ntcal-swatch-radio')).length, 0, 'no chooser on an edit');
  assert.equal(saveButton(root), undefined, 'no Save button');

  control(root, 'Title').keydown('Enter');
  root.keydown('Enter');
  assert.equal(calls.save.length, 0, 'Enter submits nothing');
  assert.equal(sheet.isOpen(), true);

  const close = buttons(root).find((b) => b.textContent === 'Close');
  close.focus();
  close.keydown('Tab');
  assert.equal(getActiveElement(), close, 'Close is the only stop on a read-only ring');
  close.click();
  assert.equal(sheet.isOpen(), false);
});

test('§6.2 read-only: a create sheet\'s chooser is locked too', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED, { readOnly: true }));
  const root = dialog();
  for (const r of radios(root)) assert.ok(isDisabled(r), `${r.getAttribute('value')} radio is disabled`);
  pickKind(root, 'task');
  assert.equal(sheet.getDraft().kind, 'event', 'a scripted change cannot switch the kind');
  assert.equal(findOne(dialog(), 'ntcal-sheet-title').textContent, 'New event');
});

// =============================================================================================
// Defect fixes D1–D5 (footer focus, key wiring from the page, hidden-field focus, aria-invalid /
// Done / all-day visibility, warnings on a successful save + the read-only category path)
// =============================================================================================

// --- D1: a footer rebuild never drops focus -----------------------------------------------------

test('§6.2 focus: a footer rebuild keeps focus inside the sheet — Delete, Keep, and a failed delete', () => {
  let deletes = 0;
  const { sheet, dialog } = openSheet(editSpec(TIMED_EVENT), {
    onDelete: () => {
      deletes += 1;
      return deletes === 1 ? { ok: false, errors: [{ field: null, message: 'Could not delete.' }] } : { ok: true };
    },
  });

  // Arming the confirm step replaces the Delete button the click landed on.
  let del = buttons(dialog()).find((b) => b.textContent === 'Delete');
  del.focus();
  del.click();
  let focused = getActiveElement();
  assert.ok(focused, 'focus is not dropped to the page when Delete arms the confirm step');
  assert.ok(elements(dialog()).includes(focused), 'and stays inside the sheet');
  assert.equal(focused.textContent, 'Keep', 'and lands on the safe escape hatch, not the Title input');

  // Keep backs out: the footer is rebuilt again, and focus goes to the new primary control.
  const keep = buttons(dialog()).find((b) => b.textContent === 'Keep');
  keep.focus();
  keep.click();
  assert.equal(getActiveElement(), saveButton(dialog()), 'Keep hands focus to Save');

  // A rejected delete rebuilds the footer out from under the Confirm button.
  del = buttons(dialog()).find((b) => b.textContent === 'Delete');
  del.focus();
  del.click();
  const confirm = buttons(dialog()).find((b) => b.textContent === 'Confirm delete');
  confirm.focus();
  confirm.click();
  assert.equal(sheet.isOpen(), true, 'the rejected delete keeps the sheet open');
  focused = getActiveElement();
  assert.ok(focused && elements(dialog()).includes(focused), 'focus survives the failed delete');
  assert.equal(focused, saveButton(dialog()), 'and lands on Save');

  // The second delete goes through and closes the sheet.
  del = buttons(dialog()).find((b) => b.textContent === 'Delete');
  del.focus();
  del.click();
  buttons(dialog()).find((b) => b.textContent === 'Confirm delete').click();
  assert.equal(sheet.isOpen(), false, 'the accepted delete closes the sheet');
});

// --- D2: keys work while the sheet is open, wherever focus sits ----------------------------------

test('§6.4: the dialog is tabindex="-1", and Escape and Tab work with focus nowhere in the sheet', () => {
  const { layer, sheet, dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  assert.equal(root.getAttribute('tabindex'), '-1', 'the dialog itself can take focus (§6.5)');

  // A click on the backdrop leaves focus on the page — in the fake DOM, focus nowhere.
  const backdrop = findOne(layer, 'ntcal-sheet-backdrop');
  backdrop.click();
  resetFocus();
  assert.equal(getActiveElement(), null, 'focus is on the page, not in the sheet');

  backdrop.keydown('Escape');
  assert.equal(sheet.isOpen(), false, 'Escape closes even though the keydown never entered the dialog');

  // Tab from the page enters the ring at either end.
  sheet.open(editSpec(TIMED_EVENT));
  resetFocus();
  const root2 = dialog();
  assert.equal(layer.keydown('Tab'), false, 'the browser-default Tab is suppressed');
  assert.equal(getActiveElement(), control(root2, 'Title'), 'Tab from the page enters at the first control');
  resetFocus();
  assert.equal(layer.keydown('Tab', { shiftKey: true }), false);
  assert.equal(getActiveElement(), saveButton(root2), 'Shift+Tab from the page enters at the last control');

  // Closing removes the listener.
  sheet.closeNow();
  layer.keydown('Escape');
  assert.equal(sheet.isOpen(), false, 'and no stale listener acts on the layer afterwards');
});

// --- D3: an error on a hidden repeat field focuses a visible control -----------------------------

test('§6.3: an error on a hidden repeat field focuses a visible control, not the hidden input', () => {
  const { dialog } = openSheet(editSpec(WEEKLY_EVENT), {
    onSave: () => ({ ok: false, errors: [{ field: 'recurrence.until', message: 'Repeating items need an end date.' }] }),
  });
  const root = dialog();
  const freq = control(root, 'Repeats');
  freq.value = '';
  freq.dispatchEvent({ type: 'change' });
  const until = control(root, 'Until');
  assert.equal(until.parentNode.hidden, true, 'turning Repeats off hides the whole Until row');

  resetFocus();
  saveButton(root).click();
  const focused = getActiveElement();
  assert.notEqual(focused, until, 'focus is not on the hidden Until input');
  assert.ok(focused && elements(dialog()).includes(focused), 'focus is inside the sheet');
  assert.equal(focused, control(root, 'Title'), 'and lands on the first visible control');
});

// --- D4: aria-invalid, the Done checkbox, and the all-day time inputs ----------------------------

test('§6.3: aria-invalid marks the offending inputs and clears when they stop offending', () => {
  let attempt = 0;
  const { dialog } = openSheet(editSpec(TIMED_EVENT), {
    onSave: () => {
      attempt += 1;
      const end = { field: 'end', message: 'End time must be after the start.' };
      return attempt === 1
        ? { ok: false, errors: [{ field: 'title', message: 'Title is required.' }, end] }
        : { ok: false, errors: [end] };
    },
  });
  const root = dialog();
  saveButton(root).click();
  assert.equal(control(root, 'Title').getAttribute('aria-invalid'), 'true', 'the invalid title says so');
  assert.equal(control(root, 'End date').getAttribute('aria-invalid'), 'true', 'so does the split end field');
  assert.equal(control(root, 'End time').getAttribute('aria-invalid'), 'true', 'both halves of `end`');

  control(root, 'Title').value = 'Organic Chemistry';
  saveButton(root).click();
  assert.notEqual(control(root, 'Title').getAttribute('aria-invalid'), 'true', 'the fixed field is cleared');
  assert.equal(control(root, 'End date').getAttribute('aria-invalid'), 'true', 'the still-invalid one keeps its mark');
});

test('§6.1/§6.3: Done appears and disappears with Repeats; all-day hides and disables the time inputs', () => {
  const { dialog } = openSheet(createSpec(NEW_TIMED));
  pickKind(dialog(), 'task');
  const root = dialog();
  const done = control(root, 'Done');
  assert.ok(!done.parentNode.hidden, 'a task without repeats shows Done');

  const freq = control(root, 'Repeats');
  freq.value = 'daily';
  freq.dispatchEvent({ type: 'change' });
  assert.equal(done.parentNode.hidden, true, 'Done disappears while the task repeats');

  freq.value = '';
  freq.dispatchEvent({ type: 'change' });
  assert.equal(done.parentNode.hidden, false, 'and comes back when Repeats is off');

  // Event side: the two time inputs follow the All day checkbox, live and at build time.
  const { dialog: dialog2 } = openSheet(editSpec(TIMED_EVENT));
  const root2 = dialog2();
  const startTime = control(root2, 'Start time');
  const endTime = control(root2, 'End time');
  assert.ok(!startTime.parentNode.hidden && startTime.disabled !== true, 'a timed event shows its times');

  const allDay = control(root2, 'All day');
  allDay.checked = true;
  allDay.dispatchEvent({ type: 'change' });
  assert.equal(startTime.parentNode.hidden, true, 'all-day hides the start time');
  assert.equal(startTime.disabled, true, 'and disables it');
  assert.equal(endTime.parentNode.hidden, true, 'all-day hides the end time');
  assert.equal(endTime.disabled, true, 'and disables it');

  allDay.checked = false;
  allDay.dispatchEvent({ type: 'change' });
  assert.equal(startTime.parentNode.hidden, false, 'unchecking brings the times back');
  assert.equal(startTime.disabled, false, 'and re-enables them');
  assert.equal(endTime.disabled, false);
});

// --- D5: the term end is a hint (§7.7, v3), and the read-only category path --------------------

test('§6.3/§7.7: repeat past the term end saves as typed; the views mark it past term', async () => {
  const { host, commits } = mount();
  assert.equal(findAll(host, 'ntcal-past-term').length, 0, 'the lecture ends inside the term');
  clickChip(host, /Organic Chemistry Lecture/);
  let root = findOne(host, 'ntcal-sheet');
  // The chip opens an occurrence sheet; switch the scope chooser to "All occurrences" so the
  // save edits the series.
  const seriesRadio = radios(root).find((r) => r.nextSibling?.textContent === 'All occurrences'
    || (r.parentNode.textContent ?? '').includes('All occurrences'));
  seriesRadio.checked = true;
  seriesRadio.dispatchEvent({ type: 'change' });
  // Push the repeat past the term end (2027-05-07). It is not refused and not cut back.
  control(root, 'Until').value = '2027-06-30';
  saveButton(root).click();
  await Promise.resolve();
  root = findOne(host, 'ntcal-sheet');
  assert.equal(root, null, 'the save closes the sheet');
  assert.equal(buttons(host).find((b) => b.textContent === 'Use the term end'), undefined, 'no clamp');
  assert.equal(commits.length, 1, 'and commits');
  const lec = JSON.parse(commits[0]).events.find((e) => e.id === 'e_chem_lec');
  assert.equal(lec.recurrence.until, '2027-06-30', 'the end is stored exactly as typed');
  assert.ok(findAll(host, 'ntcal-past-term').length > 0, 'the lecture now carries the past-term mark');
});

test('§6.2 read-only: openSheet({kind:"category"}) cannot open a "New category" sheet', () => {
  const { host, cal } = mount({ readOnly: true });
  cal.openSheet({ kind: 'category' });
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'no sheet opens');
  assert.match(findOne(host, 'ntcal-status').textContent, /read-only/i, 'the status says why');

  // Viewing an existing category stays available, like every other read path.
  cal.openSheet({ kind: 'category', id: 'c_chem' });
  assert.ok(findOne(host, 'ntcal-sheet'), 'editing an existing category still opens');
});

// =============================================================================================
// §10.7 / A-49: the category sub-forms — command options, the coalesced new-category save, the
// bounce-back on a rejected category name, and the select-selection guard (sheet.js refreshCategoryOptions)
// =============================================================================================

const NEW_CATEGORY = 'ntcal-new-category';
const MANAGE_CATEGORIES = 'ntcal-manage-categories';

/** The <option> list of a select as rendered: value attribute + visible label, in order. */
const optionList = (select) => select.children
  .filter((c) => c.nodeType === 1 && c.tagName === 'OPTION')
  .map((o) => ({ value: o.getAttribute('value'), label: o.textContent }));

test('§10.7/A-49: a writable sheet\'s Category select offers "New category…" and "Manage categories…"; a readOnly sheet offers neither', () => {
  const writable = openSheet(editSpec(TIMED_EVENT));
  const writableOptions = optionList(control(writable.dialog(), 'Category'));
  assert.deepEqual(
    writableOptions.map((o) => o.value),
    ['', 'c1', NEW_CATEGORY, MANAGE_CATEGORIES],
    'the real categories first, the two commands last',
  );
  assert.deepEqual(
    writableOptions.map((o) => o.label),
    ['No category', 'Chemistry', 'New category…', 'Manage categories…'],
    'each option carries its visible label',
  );
  writable.sheet.closeNow();

  const readOnly = openSheet({ ...editSpec(TIMED_EVENT), readOnly: true });
  const roOptions = optionList(control(readOnly.dialog(), 'Category'));
  assert.deepEqual(roOptions.map((o) => o.value), ['', 'c1'], 'a read-only sheet offers no command options');
  for (const o of roOptions) {
    assert.ok(!/new category|manage categories/i.test(o.label), `"${o.label}" is not a command`);
  }
});

test('§10.7/A-49: a staged new category and the item save coalesce into ONE onCommit carrying both', async () => {
  const { host, cal, commits } = mount();
  const before = JSON.parse(cal.getData());
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const root = findOne(host, 'ntcal-sheet');
  control(root, 'Title').value = 'Study group, rescheduled';

  // Pick "New category…": the command opens the sub-form inside this sheet (§11.4#21).
  const category = control(root, 'Category');
  category.value = NEW_CATEGORY;
  category.dispatchEvent({ type: 'change' });

  const newcat = findOne(host, 'ntcal-sheet-newcat');
  assert.ok(newcat && newcat.hidden === false, 'the new-category sub-form opened in place');
  control(newcat, 'Name').value = 'Biochemistry';
  chooseSwatch(colorGroup(newcat), 'amber');
  buttons(newcat).find((b) => b.textContent === 'Add category').click();
  assert.equal(findOne(host, 'ntcal-sheet-newcat').hidden, true, 'back on the item page, the category staged');

  saveButton(findOne(host, 'ntcal-sheet')).click();
  await Promise.resolve(); // §8.3: commits coalesce per frame — give the queued flush its microtask

  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save was accepted and closed the sheet');
  assert.equal(commits.length, 1, 'exactly one onCommit — the category creation and the item save coalesce');
  const after = JSON.parse(commits[0]);
  assert.equal(after.categories.length, before.categories.length + 1, 'the committed document holds the new category');
  const created = after.categories.find((c) => c.name === 'Biochemistry');
  assert.ok(created, 'named "Biochemistry"');
  assert.equal(created.color, 'amber', 'with the staged colour');
  for (const c of before.categories) {
    assert.ok(after.categories.some((a) => a.id === c.id && a.name === c.name), `"${c.name}" survived`);
  }
  const item = after.events.find((e) => e.id === 'e_study');
  assert.ok(item, 'the item is in the committed document');
  assert.equal(item.title, 'Study group, rescheduled', 'the edited title is intact');
  assert.equal(item.categoryId, created.id, 'the item carries the new categoryId');
});

test('§10.7/A-49: a staged category with an empty name — or a duplicate of one — bounces the save back with no commit', async () => {
  for (const [scenario, name] of [['an empty name', '   '], ['a duplicate name', 'Organic Chemistry']]) {
    const { host, cal, commits } = mount();
    const beforeText = cal.getData();
    cal.openSheet({ kind: 'occurrence', id: 'e_study' });
    const sheetRoot = () => findOne(host, 'ntcal-sheet');
    // A real title edit rides the same save: when the category name is rejected, NONE of it lands.
    control(sheetRoot(), 'Title').value = 'Study group, renamed';

    const category = control(sheetRoot(), 'Category');
    category.value = NEW_CATEGORY;
    category.dispatchEvent({ type: 'change' });
    const newcat = findOne(host, 'ntcal-sheet-newcat');
    control(newcat, 'Name').value = name;
    buttons(newcat).find((b) => b.textContent === 'Add category').click();

    saveButton(sheetRoot()).click();
    await Promise.resolve();

    assert.equal(commits.length, 0, `${scenario}: onCommit never fires`);
    assert.equal(cal.getData(), beforeText, `${scenario}: the document is untouched — not even the title edit`);
    assert.ok(sheetRoot(), `${scenario}: the sheet stays open`);
    const errors = messages(sheetRoot(), 'ntcal-error');
    assert.ok(errors.length > 0, `${scenario}: the save was rejected with a message`);
    assert.ok(
      findAll(sheetRoot(), 'ntcal-error').some((e) => e.dataset.field === 'newCategory'),
      `${scenario}: the error names the newCategory field`,
    );
    assert.equal(findOne(host, 'ntcal-sheet-newcat').hidden, false,
      `${scenario}: the sub-form that collected the name reopens beside its message`);
  }
});

test('§10.7 regression (sheet.js refreshCategoryOptions): opening an item that has a category keeps that selection, and an untouched save never strips it', async () => {
  // The <select> is filled *after* its value is assigned, and a browser ignores
  // `select.value = 'c1'` while no <option> with that value exists yet. Reading the selection
  // back out of the still-empty select at fill time therefore reset every item to "No category"
  // (the sheet.js:552 bug). fake-dom.js keeps `.value` on an empty <select>, so the browser
  // failure itself does not reproduce here — assert the contract the fix protects instead: the
  // draft keeps the categoryId, and saving without touching the Category field keeps it too.
  const bare = openSheet(editSpec(TIMED_EVENT));
  const draft = bare.sheet.getDraft();
  assert.equal(draft.categoryId, 'c1', 'the freshly opened draft keeps the item\'s categoryId');
  assert.equal('newCategory' in draft, false, 'and stages no phantom new category');
  const options = optionList(control(bare.dialog(), 'Category'));
  assert.ok(options.some((o) => o.value === 'c1' && o.label === 'Chemistry'), 'the item\'s category is offered as an option');

  buttons(bare.dialog()).find((b) => b.textContent === 'Save').click();
  assert.equal(bare.calls.save.length, 1, 'Save ran once');
  assert.equal(bare.calls.save[0].categoryId, 'c1', 'saving without touching Category does not strip the category');
  assert.equal('newCategory' in bare.calls.save[0], false, 'and stages no new category');

  // End to end through the real component: the committed document still carries the category.
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  control(findOne(host, 'ntcal-sheet'), 'Title').value = 'Study group, renamed';
  saveButton(findOne(host, 'ntcal-sheet')).click();
  await Promise.resolve();
  assert.equal(commits.length, 1, 'one commit');
  const item = JSON.parse(commits[0]).events.find((e) => e.id === 'e_study');
  assert.equal(item.categoryId, 'c_personal', 'the committed item kept its category');
  assert.equal(item.title, 'Study group, renamed', 'with the title edit applied');
});

// =============================================================================================
// §10.7 batch 2 — the "Manage categories…" sub-form: the per-category list, the two-step delete
// (A-50), the categoryUsage counts in the confirm text, and the Escape stack (§11.4#21)
// =============================================================================================

/** Open the item sheet for `itemId` and pick "Manage categories…" the way a browser would. */
function openManagePage(host, cal, itemId = 'e_study') {
  cal.openSheet({ kind: 'occurrence', id: itemId });
  const root = findOne(host, 'ntcal-sheet');
  assert.ok(root, 'the item sheet is open');
  const category = control(root, 'Category');
  category.value = MANAGE_CATEGORIES;
  category.dispatchEvent({ type: 'change' });
  return root;
}

const catRows = (root) => findAll(root, 'ntcal-sheet-catrow');
const rowFor = (root, id) => catRows(root).find((r) => r.dataset.catId === id);
const manageSection = (root) => findAll(root, 'ntcal-sheet-manage')[0];
const itemWrap = (root) => findAll(root, 'ntcal-sheet-item')[0];
/** A control inside the named sub-panel — the two panels both label a field "Name". */
const panelControl = (root, cls, text) => control(findAll(root, cls)[0], text);

test('§10.7/A-49 batch 2: Manage categories opens from the Category select and lists every document category with Rename and Delete', () => {
  const { host, cal } = mount();
  const doc = JSON.parse(cal.getData());
  const root = openManagePage(host, cal);

  const section = manageSection(root);
  assert.ok(section && section.hidden === false, 'the manage sub-form is visible inside the one sheet');
  assert.equal(itemWrap(root).hidden, true, 'the item fields stepped aside (still in the DOM, not lost)');
  // The command option is a command: the select shows the item's real category again.
  assert.equal(control(root, 'Category').value, doc.events.find((e) => e.id === 'e_study').categoryId);

  const rows = catRows(root);
  assert.equal(rows.length, doc.categories.length, 'one row per category in the document');
  assert.deepEqual(rows.map((r) => r.dataset.catId).sort(), doc.categories.map((c) => c.id).sort());
  for (const c of doc.categories) {
    const row = rowFor(root, c.id);
    const labels = buttons(row).map((b) => b.textContent);
    assert.deepEqual(labels, ['Rename', 'Delete'], `"${c.name}" offers Rename and Delete`);
    // textContent is the ACCESSIBLE name here: the visible name plus the visually hidden colour
    // word (the visible row shows a dot instead — see the catdot regression test below).
    const name = findAll(row, 'ntcal-sheet-catname')[0].textContent;
    assert.equal(name, c.color ? `${c.name} (${c.color})` : c.name, 'the row names the category');
  }
  // The confirm row exists on neither: nothing is armed on open.
  assert.equal(findAll(root, 'ntcal-sheet-cat-confirm').length, 0, 'no delete is armed on open');
});

test('§10.7: manage rows lead with a decorative palette dot; the visible name is just the name, the colour word stays accessible', () => {
  const { host, cal } = mount();
  const doc = JSON.parse(cal.getData());
  const root = openManagePage(host, cal);
  const paletteKeys = new Set(PALETTE.map((p) => p.key));

  for (const c of doc.categories) {
    const row = rowFor(root, c.id);
    const dot = findAll(row, 'ntcal-sheet-catdot')[0];
    assert.ok(dot, `the "${c.name}" row leads with a colour dot`);
    assert.equal(row.children[0], dot, 'and it comes BEFORE the category name');
    assert.equal(dot.getAttribute('aria-hidden'), 'true', 'the dot is decoration only');
    // The tint rides on data-color (grid.css maps it to --c) — never an inline style, never a
    // raw colour value. An unknown/absent colour gets no attribute: a safe hollow dot.
    if (paletteKeys.has(c.color)) {
      assert.equal(dot.dataset.color, c.color, `the dot for "${c.name}" carries its palette key`);
    } else {
      assert.equal(dot.dataset.color, undefined, `"${c.name}" renders the safe hollow dot`);
    }
    const catname = findAll(row, 'ntcal-sheet-catname')[0];
    const vh = findAll(catname, 'ntcal-sheet-vh')[0];
    assert.ok(vh, 'the colour word rides along as visually hidden text — the information is not lost');
    const visible = catname.children.filter((kid) => kid !== vh).map((kid) => kid.textContent).join('');
    assert.equal(visible, c.name, 'the VISIBLE row text is just the name — no written colour');
    assert.equal(vh.textContent, c.color ? ` (${c.color})` : '', 'assistive tech still hears the colour word');
  }
});

test('§10.7/A-49 batch 2: renaming a managed category commits exactly once, with the id unchanged', async () => {
  const { host, cal, commits } = mount();
  const before = JSON.parse(cal.getData());
  const root = openManagePage(host, cal);

  const row = rowFor(root, 'c_chem');
  assert.ok(row, 'the fixture has a c_chem category');
  buttons(row).find((b) => b.textContent === 'Rename').click();

  // The edit panel opened over the list, prefilled with the category's current values.
  const panel = findAll(root, 'ntcal-sheet-catedit')[0];
  assert.ok(panel && panel.hidden === false, 'the rename panel is visible');
  const name = panelControl(root, 'ntcal-sheet-catedit', 'Name');
  assert.equal(name.value, 'Organic Chemistry', 'the panel starts from the current name');
  name.value = 'Organic Chemistry II';
  buttons(panel).find((b) => b.textContent === 'Save category').click();

  assert.equal(findOne(host, 'ntcal-sheet'), root, 'the sheet itself stays open — only the panel closed');
  assert.equal(manageSection(root).hidden, false, 'back on the manage list, not the item page');
  await Promise.resolve(); // §8.3: commits coalesce per frame — give the queued flush its microtask

  assert.equal(commits.length, 1, 'exactly one onCommit for the rename');
  const after = JSON.parse(commits[0]);
  const renamed = after.categories.find((c) => c.id === 'c_chem');
  assert.ok(renamed, 'the category is still there');
  assert.equal(renamed.id, 'c_chem', 'its id is unchanged');
  assert.equal(renamed.name, 'Organic Chemistry II', 'with the new name');
  for (const c of before.categories.filter((c) => c.id !== 'c_chem')) {
    assert.ok(after.categories.some((a) => a.id === c.id && a.name === c.name), `"${c.name}" is untouched`);
  }
  assert.deepEqual(after.events, before.events, 'no event was rewritten');
  assert.deepEqual(after.tasks, before.tasks, 'no task was rewritten');
  // The list and the select follow the rename.
  assert.match(findAll(rowFor(root, 'c_chem'), 'ntcal-sheet-catname')[0].textContent, /^Organic Chemistry II/);
  assert.ok(
    optionList(control(root, 'Category')).some((o) => o.value === 'c_chem' && o.label === 'Organic Chemistry II'),
    'the item sheet\'s Category select shows the new name',
  );
});

test('§10.7/A-50 batch 2: category delete is two-step — Delete arms a confirm row, Keep backs out, Confirm delete commits once', async () => {
  const { host, cal, commits } = mount();
  const before = JSON.parse(cal.getData());
  const root = openManagePage(host, cal);
  assert.equal(catRows(root).length, 4, 'the fixture manages four categories');

  // Step 1: Delete arms the confirm row — nothing is removed yet.
  buttons(rowFor(root, 'c_chem')).find((b) => b.textContent === 'Delete').click();
  assert.equal(catRows(root).length, 4, 'arming the confirm removes no row');
  const armed = rowFor(root, 'c_chem');
  assert.deepEqual(
    buttons(armed).map((b) => b.textContent),
    ['Confirm delete', 'Keep'],
    'the armed row offers Confirm delete and Keep instead of Rename/Delete',
  );
  assert.ok(findAll(armed, 'ntcal-sheet-cat-confirm').length === 1, 'the confirm button carries its class');
  assert.ok(findAll(armed, 'ntcal-sheet-cat-keep').length === 1, 'and so does the Keep button');
  for (const other of ['c_calc', 'c_ap', 'c_personal']) {
    assert.deepEqual(buttons(rowFor(root, other)).map((b) => b.textContent), ['Rename', 'Delete'],
      `arming one row leaves "${other}" alone`);
  }
  assert.equal(commits.length, 0, 'arming the confirm commits nothing');

  // Keep backs out: the row is whole again, still with no commit.
  buttons(armed).find((b) => b.textContent === 'Keep').click();
  assert.deepEqual(
    buttons(rowFor(root, 'c_chem')).map((b) => b.textContent),
    ['Rename', 'Delete'],
    'Keep restores the row',
  );
  assert.equal(commits.length, 0, 'Keep commits nothing');

  // The real thing: Delete → Confirm delete removes exactly this category, in ONE onCommit.
  buttons(rowFor(root, 'c_chem')).find((b) => b.textContent === 'Delete').click();
  buttons(rowFor(root, 'c_chem')).find((b) => b.textContent === 'Confirm delete').click();
  assert.equal(findOne(host, 'ntcal-sheet'), root, 'the sheet stays open on the manage list');
  await Promise.resolve(); // §8.3 coalescing
  assert.equal(commits.length, 1, 'the delete commits exactly once');

  const after = JSON.parse(commits[0]);
  assert.equal(after.categories.some((c) => c.id === 'c_chem'), false, 'c_chem is gone');
  for (const c of before.categories.filter((c) => c.id !== 'c_chem')) {
    assert.ok(after.categories.some((a) => a.id === c.id && a.name === c.name), `"${c.name}" survived`);
  }
  assert.deepEqual(after.events, before.events, 'no event was touched');
  assert.deepEqual(after.tasks, before.tasks, 'no task was touched');

  // The list and the select follow: three rows, and c_chem is no longer an option.
  assert.deepEqual(catRows(root).map((r) => r.dataset.catId).sort(), ['c_ap', 'c_calc', 'c_personal']);
  const options = optionList(control(root, 'Category'));
  assert.equal(options.some((o) => o.value === 'c_chem'), false, 'the select no longer offers c_chem');
});

/**
 * A small document with known categoryUsage counts: 3 events + 1 task on "Frequent" (4 items —
 * the count spans both arrays), 1 task on "Rarely", and nothing at all on "Unused". The items and
 * ids come from the semester fixture so the committed document can be compared item by item.
 */
function usageFixtureText() {
  const base = fixtureObject('semester-2027');
  return JSON.stringify({
    ...base,
    categories: [
      { id: 'c_four', name: 'Frequent', color: 'pine', order: 0 },
      { id: 'c_one', name: 'Rarely', color: 'indigo', order: 1 },
      { id: 'c_none', name: 'Unused', color: 'rose', order: 2 },
    ],
    events: base.events.slice(0, 3).map((e) => ({ ...e, categoryId: 'c_four', recurrence: null, overrides: {} })),
    tasks: [
      { ...base.tasks[0], categoryId: 'c_four' },
      { ...base.tasks[1], id: 't_rare', title: 'Rare reading', categoryId: 'c_one', recurrence: null },
    ],
  });
}

test('§10.7/A-50 batch 2: the delete confirm counts the category\'s items — 4, 1, and none — and the deleted items keep their old categoryId', async () => {
  const { host, cal, commits } = mount({ data: usageFixtureText() });
  const root = openManagePage(host, cal, 'e_chem_lec');

  /** Arm the delete on one category, read the confirm text, then back out with Keep. */
  function confirmTextOf(catId) {
    buttons(rowFor(root, catId)).find((b) => b.textContent === 'Delete').click();
    const text = findAll(rowFor(root, catId), 'ntcal-sheet-catname')[0].textContent;
    buttons(rowFor(root, catId)).find((b) => b.textContent === 'Keep').click();
    return text;
  }

  assert.equal(confirmTextOf('c_four'), 'Delete "Frequent"? 4 items will have no category.',
    'the count spans events AND tasks (3 + 1)');
  assert.equal(confirmTextOf('c_one'), 'Delete "Rarely"? 1 item will have no category.',
    'exactly one item is the singular');
  assert.equal(confirmTextOf('c_none'), 'Delete "Unused"? No items use this category.',
    'an unused category says so');
  assert.equal(commits.length, 0, 'reading the counts commits nothing');

  // Commit the delete of the 4-item category and check what the items became.
  buttons(rowFor(root, 'c_four')).find((b) => b.textContent === 'Delete').click();
  buttons(rowFor(root, 'c_four')).find((b) => b.textContent === 'Confirm delete').click();
  await Promise.resolve();
  assert.equal(commits.length, 1, 'the delete committed once');

  const after = JSON.parse(commits[0]);
  assert.equal(after.categories.some((c) => c.id === 'c_four'), false, 'c_four is gone');
  assert.ok(after.categories.some((c) => c.id === 'c_one'), 'c_one survived');
  // A-50: the affected items still exist and STILL carry the deleted category's id.
  const affectedIds = ['e_chem_lec', 'e_calc_lec', 'e_ap_lab', 't_ps4'];
  const survivors = [
    ...after.events.filter((e) => affectedIds.includes(e.id)),
    ...after.tasks.filter((t) => affectedIds.includes(t.id)),
  ];
  assert.equal(survivors.length, affectedIds.length, 'all four affected items still exist');
  for (const item of survivors) {
    assert.equal(item.categoryId, 'c_four', `"${item.id}" still carries categoryId "c_four" — it renders uncategorized, it is not rewritten`);
  }
  const rare = after.tasks.find((t) => t.id === 't_rare');
  assert.ok(rare && rare.categoryId === 'c_one', 'the unrelated item is untouched');
});

test('§10.7 batch 2 / §11.4#21: from the Manage-categories sub-form, Escape pops back to the item page — a second Escape closes the sheet', () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const root = findOne(host, 'ntcal-sheet');
  // Typed item edits must survive the trip into the sub-form and back (§11.4#21).
  const originalTitle = control(root, 'Title').value;
  control(root, 'Title').value = 'Study group, rescheduled';

  const category = control(root, 'Category');
  category.value = MANAGE_CATEGORIES;
  category.dispatchEvent({ type: 'change' });
  assert.equal(manageSection(root).hidden, false, 'the manage sub-form is up');

  root.keydown('Escape');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the first Escape pops the sub-form, it does NOT close the sheet');
  assert.equal(manageSection(root).hidden, true, 'the manage list stepped aside');
  assert.equal(itemWrap(root).hidden, false, 'back on the item page');
  assert.equal(control(root, 'Title').value, 'Study group, rescheduled', 'the item draft underneath survived');
  assert.equal(control(root, 'Category').value, 'c_personal', 'the item\'s category selection survived');

  // Undo the edit so the sheet is clean again: a dirty sheet's Escape would raise the Discard
  // prompt (§8.3) instead of closing — that guard is tested elsewhere.
  control(root, 'Title').value = originalTitle;
  root.keydown('Escape');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the second Escape closes the sheet for good');
});

test('§10.7/A-49 batch 2: the manage list carries "New category…" — it opens the edit panel blank, and Save creates the category in exactly one onCommit', async () => {
  const { host, cal, commits } = mount();
  const before = JSON.parse(cal.getData());
  const root = openManagePage(host, cal);

  const addRow = findAll(root, 'ntcal-sheet-manage-addrow')[0];
  assert.ok(addRow && addRow.hidden === false, 'the add row sits on the manage list');
  const add = findAll(addRow, 'ntcal-sheet-manage-add')[0];
  assert.ok(add, 'the add button exists');
  const plus = findAll(add, 'ntcal-sheet-manage-add-icon')[0];
  assert.ok(plus && plus.getAttribute('aria-hidden') === 'true', 'the + is decoration (aria-hidden)');
  assert.equal(plus.textContent, '+', 'the + rides as its own glyph span');
  const addName = add.children.filter((kid) => kid.getAttribute?.('aria-hidden') !== 'true').map((kid) => kid.textContent).join('');
  assert.equal(addName, 'New category…', 'the + stays out of the accessible name');
  assert.ok(add.textContent.includes('New category…'), 'the button still reads "New category…"');

  add.click();
  // The panel opens over the list — blank, no target id — and the add row steps aside.
  const panel = findAll(root, 'ntcal-sheet-catedit')[0];
  assert.ok(panel && panel.hidden === false, 'the edit panel is visible');
  assert.equal(addRow.hidden, true, 'the add row hides while the panel is up');
  assert.equal(findAll(root, 'ntcal-sheet-catlist')[0].hidden, true, 'the list stepped aside');
  const name = panelControl(root, 'ntcal-sheet-catedit', 'Name');
  assert.equal(name.value, '', 'the add panel starts blank — not a leftover from any row');
  assert.equal(swatchChecked(colorGroup(findOne(root, 'ntcal-sheet-catedit'))), '', 'and its color too');
  assert.equal(commits.length, 0, 'opening the panel commits nothing');

  name.value = 'Studio Art';
  buttons(panel).find((b) => b.textContent === 'Save category').click();

  assert.equal(findOne(host, 'ntcal-sheet'), root, 'the sheet stays open on the manage list');
  assert.equal(manageSection(root).hidden, false, 'not the item page — the add committed like Rename does');
  await Promise.resolve(); // §8.3: commits coalesce per frame

  assert.equal(commits.length, 1, 'creating commits exactly once');
  const after = JSON.parse(commits[0]);
  const added = after.categories.find((c) => c.name === 'Studio Art');
  assert.ok(added, 'the new category is in the committed document');
  assert.notEqual(before.categories.some((c) => c.name === 'Studio Art'), true, 'it was not there before');
  assert.deepEqual(after.events, before.events, 'no event was touched');
  assert.deepEqual(after.tasks, before.tasks, 'no task was touched');
  for (const c of before.categories) {
    assert.ok(after.categories.some((a) => a.id === c.id && a.name === c.name), `"${c.name}" is untouched`);
  }

  // The list grew a row keyed on the REAL id the mutation assigned, and the item's select follows.
  const rows = catRows(root);
  assert.equal(rows.length, doc_categories(before).length + 1, 'the manage list grew by one row');
  const row = rowFor(root, added.id);
  assert.ok(row, `a row carries the created category's real id (${added.id})`);
  assert.deepEqual(buttons(row).map((b) => b.textContent), ['Rename', 'Delete'], 'and offers the row commands');
  assert.ok(
    optionList(control(root, 'Category')).some((o) => o.value === added.id && o.label === 'Studio Art'),
    'the item sheet\'s Category select offers the new category',
  );
});

const doc_categories = (doc) => doc.categories;

test('§10.7/A-49 batch 2: the manage add validates like every other category — a rejected Save keeps the panel and its text, commits nothing', async () => {
  const { host, cal, commits } = mount();
  const root = openManagePage(host, cal);

  findAll(root, 'ntcal-sheet-manage-add')[0].click();
  const panel = findAll(root, 'ntcal-sheet-catedit')[0];
  const name = panelControl(root, 'ntcal-sheet-catedit', 'Name');

  // Blank name: the mutation-layer validation rejects it, the panel stays up with the text intact.
  buttons(panel).find((b) => b.textContent === 'Save category').click();
  assert.equal(commits.length, 0, 'a blank category commits nothing');
  assert.ok(findAll(root, 'ntcal-sheet-catedit')[0].hidden === false, 'the panel stayed up');
  assert.equal(name.value, '', 'nothing was invented to fill the blank');
  assert.equal(
    findOne(findOne(root, 'ntcal-sheet-errors'), 'ntcal-error').textContent,
    'Category name is required.',
    'the required-name error renders',
  );

  // A duplicate name is rejected too — case-insensitively, same as the item-sheet path.
  name.value = '  organic CHEMISTRY  ';
  buttons(panel).find((b) => b.textContent === 'Save category').click();
  assert.ok(findOne(findOne(root, 'ntcal-sheet-errors'), 'ntcal-error'), 'the duplicate-name error renders');
  assert.equal(commits.length, 0, 'a duplicate commits nothing');
  assert.equal(name.value, '  organic CHEMISTRY  ', 'the typed text survives the rejection');
  assert.ok(findAll(root, 'ntcal-sheet-catedit')[0].hidden === false, 'still on the panel');

  // Fixing the name completes the create — one commit, back on the list.
  name.value = 'Organic Chemistry Lab';
  buttons(panel).find((b) => b.textContent === 'Save category').click();
  assert.equal(manageSection(root).hidden, false, 'a valid save returns to the manage list');
  await Promise.resolve();
  assert.equal(commits.length, 1, 'the fixed create committed exactly once');
  assert.ok(JSON.parse(commits[0]).categories.some((c) => c.name === 'Organic Chemistry Lab'));
});

test('§10.7 batch 2 / §11.4#21: the manage add respects the outer draft — Back clears the add and Escape pops to the item page, twice', () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const root = findOne(host, 'ntcal-sheet');
  const originalTitle = control(root, 'Title').value;
  control(root, 'Title').value = 'Study group, rescheduled';

  const category = control(root, 'Category');
  category.value = MANAGE_CATEGORIES;
  category.dispatchEvent({ type: 'change' });
  assert.equal(manageSection(root).hidden, false, 'the manage sub-form is up');

  findAll(root, 'ntcal-sheet-manage-add')[0].click();
  const name = panelControl(root, 'ntcal-sheet-catedit', 'Name');
  name.value = 'Half-finished thought';

  // Back: the add is abandoned — the next open starts blank again, and nothing committed.
  buttons(findAll(root, 'ntcal-sheet-catedit')[0]).find((b) => b.textContent === 'Back').click();
  assert.equal(manageSection(root).hidden, false, 'Back stays on the manage list');
  assert.equal(findAll(root, 'ntcal-sheet-manage-addrow')[0].hidden, false, 'the add row is back');
  findAll(root, 'ntcal-sheet-manage-add')[0].click();
  assert.equal(
    panelControl(root, 'ntcal-sheet-catedit', 'Name').value, '',
    're-opening the add starts blank — the abandoned text did not stick',
  );

  // Escape from the add panel pops to the MANAGE list (not the item page), draft intact.
  root.keydown('Escape');
  assert.ok(findOne(host, 'ntcal-sheet'), 'the sheet stays open');
  assert.equal(manageSection(root).hidden, false, 'one Escape backs out of the add to the manage list');
  assert.equal(itemWrap(root).hidden, true, 'still inside the manage sub-form');
  assert.equal(control(root, 'Title').value, 'Study group, rescheduled', 'the outer item draft survived');

  // Escape again leaves the manage list, and a clean sheet's next Escape closes it.
  control(root, 'Title').value = originalTitle;
  root.keydown('Escape');
  assert.equal(manageSection(root).hidden, true, 'the second Escape popped the sub-form to the item page');
  assert.equal(itemWrap(root).hidden, false, 'back on the item page');
  root.keydown('Escape');
  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the third Escape closes the clean sheet');
});

test('§10.7: the manage page\'s Done sits bottom-left in its own row, distinguishable from the outer sheet\'s close', () => {
  const { host, cal } = mount();
  const root = openManagePage(host, cal);

  const done = findAll(root, 'ntcal-sheet-manage-done')[0];
  assert.ok(done, 'the Done button exists');
  assert.equal(done.textContent, 'Done', 'the visible text stays "Done"');
  const actions = findAll(root, 'ntcal-sheet-manage-actions')[0];
  assert.ok(actions, 'Done lives in its own actions row');
  assert.equal(actions.children[0], done, 'Done is the row\'s content, aligned to the bottom left of the manage content');
  const section = manageSection(root);
  assert.equal(section.children.indexOf(actions), section.children.length - 1, 'the actions row is the last block, below list/add/panel');
  const label = done.getAttribute('aria-label');
  assert.ok(label && label.includes('Done'), 'the accessible name contains the visible text');
  assert.ok(label !== 'Done' && /manage/i.test(label), 'and the name distinguishes it from the outer sheet\'s generic Cancel/Close');
});

test('§10.7/A-49 batch 2: a readOnly calendar grows no manage sub-form — neither Rename/Delete nor the new "New category…" button exists', () => {
  const { host, cal } = mount({ readOnly: true });
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const root = findOne(host, 'ntcal-sheet');

  assert.equal(findAll(root, 'ntcal-sheet-manage').length, 0, 'no manage sub-form is built for a read-only sheet');
  assert.equal(findAll(root, 'ntcal-sheet-manage-add').length, 0, 'and no "New category…" button anywhere in it');
  const options = optionList(control(root, 'Category'));
  assert.deepEqual(options.map((o) => o.value), ['', 'c_chem', 'c_calc', 'c_ap', 'c_personal'],
    'the read-only select offers no command options at all');
});

// =============================================================================================
// §6.3 — the date fields stay native `type=date`; the time fields are text inputs carrying the
// APG-combobox contract (role=combobox, aria-expanded, a listbox built on demand from the
// slotMinutes grid). Their `.value` stays the stored civil string; the list offers one option per
// slotMinutes slot (default 15) plus the field's own value when it is off that grid — a stored
// 18:37 stays reachable and is never snapped. The end field's options carry the duration from the
// start. Real-browser behaviour is proven in scripts/smoke-browser.mjs; these tests guard the
// contract that reproduces in the fake DOM: the markup, the option grid, the keyboard, the
// revert, the filter, and the required error.
// =============================================================================================

/**
 * The seven converted fields: label → the native type it must carry. The time fields are
 * type="text" comboboxes; the specs below carry no slotMinutes, so the 15-minute default grid
 * governs their lists.
 */
const NATIVE_DATETIME_FIELDS = [
  ['Start date', 'date'],
  ['Start time', 'text'],
  ['End date', 'date'],
  ['End time', 'text'],
  ['Due date', 'date'],
  ['Due time', 'text'],
  ['Until', 'date'],
];

test('§6.3: the seven date/time fields — native type=date dates, text-combobox times on the stored civil string', () => {
  const { dialog: eventDialog } = openSheet(editSpec(WEEKLY_EVENT)); // weekly: the Until row is built
  const eventRoot = eventDialog();
  const { dialog: taskDialog } = openSheet(editSpec(TASK));
  const taskRoot = taskDialog();

  for (const [label, type] of NATIVE_DATETIME_FIELDS) {
    const node = label === 'Due date' || label === 'Due time'
      ? control(taskRoot, label)
      : control(eventRoot, label);
    assert.equal(node.tagName, 'INPUT', `"${label}" is an <input>`);
    assert.equal(node.getAttribute('type'), type, `"${label}" is a type="${type}" input`);
    assert.equal(node.getAttribute('aria-label')?.length > 0, true, `"${label}" keeps its aria-label`);
    assert.ok(node.className.includes('ntcal-input'), `"${label}" keeps its class`);
    // The masked-text scaffolding is gone: the field renders its own text.
    assert.equal(node.getAttribute('placeholder'), null, `"${label}" has no placeholder`);
    assert.equal(node.getAttribute('step'), null, `"${label}" carries no step — a text field steps by nothing`);
    if (type === 'text') {
      // The picker is the field's own keyboard: `inputmode="none"` keeps the soft keyboard away
      // on touch; the popup's "Type a time…" button is the deliberate way back to typing.
      assert.equal(node.getAttribute('inputmode'), 'none', `"${label}" is a quiet field — inputmode="none"`);
      assert.ok(node.className.includes('ntcal-time-input'), `"${label}" carries the picker class`);
      assert.equal(node.getAttribute('role'), 'combobox', `"${label}" is a combobox`);
      assert.equal(node.getAttribute('aria-haspopup'), 'listbox', `"${label}" opens a listbox`);
      assert.equal(node.getAttribute('aria-autocomplete'), 'list', `"${label}" autocompletes from the list`);
      assert.equal(node.getAttribute('aria-expanded'), 'false', 'the listbox is closed — and unbuilt — until opened');
    } else {
      // Native dates keep the platform keyboard they were born with.
      assert.equal(node.getAttribute('inputmode'), null, `"${label}" has no inputmode`);
    }
  }
});

test('§6.3: a native date/time field reads its value back as the stored civil string, not a Date', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  for (const [label, expected] of [['Start date', '2027-02-16'], ['Start time', '09:00'],
    ['End date', '2027-02-16'], ['End time', '10:15']]) {
    assert.equal(control(root, label).value, expected, `"${label}" opens on the item's civil string`);
  }
  assert.equal(typeof control(root, 'Start date').value, 'string', 'and it is a string, never a Date');
});

test('§6.3 regression: an off-grid time like 18:37 round-trips through a save into the committed document', async () => {
  // The guard for the off-grid contract: 18:37 — legitimate, off a 15-minute grid — must reach
  // the committed document exactly. The picker's list offers it as its own "current" option and
  // the read-back slices defensively; neither may snap or round a stored time.
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_study' }); // 2027-02-16T18:00..19:30 in the fixture
  const root = findOne(host, 'ntcal-sheet');
  assert.ok(root, "the e_study sheet is open");

  control(root, 'Start date').value = '2027-02-17';
  control(root, 'Start time').value = '18:37'; // off-grid: preserved exactly, never snapped
  control(root, 'End date').value = '2027-02-17';
  control(root, 'End time').value = '19:37';
  saveButton(root).click();
  await Promise.resolve(); // §8.3: commits coalesce per frame

  assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save was accepted and the sheet closed');
  assert.equal(commits.length, 1, 'one commit');
  const item = JSON.parse(commits[0]).events.find((e) => e.id === 'e_study');
  // v2 (plan §4): stored as UTC instants — 18:37/19:37 EST on 2027-02-17. The off-grid minute
  // survives the round trip exactly: :37 is neither snapped nor rounded anywhere in the chain.
  assert.equal(item.start, '2027-02-17T23:37:00Z', 'the committed start carries the off-grid time exactly');
  assert.equal(item.end, '2027-02-18T00:37:00Z', 'and so does the end');
  assert.equal(item.zone, 'America/New_York', 'and the item keeps its own zone through the save');
});

// --- the picker itself: option grid, keyboard, filter, selection, revert -------------------------

/** Open a picker's list with the keyboard and return the input and the list it built. */
function openPicker(root, label) {
  const node = control(root, label);
  node.keydown('ArrowDown');
  const list = findAll(root, 'ntcal-time-list')[0];
  assert.ok(list, `the ${label} listbox opened`);
  // The popup wrapper (list + "Type a time…" button) carries the hidden state now.
  return { node, list, wrap: findAll(root, 'ntcal-time-pop')[0] };
}

const timeOptions = (list) => [...list.children].filter((n) => n.classList?.contains?.('ntcal-time-opt'));
const optionValues = (list) => timeOptions(list).map((o) => o.children[0].textContent);
const optionNote = (list, value) =>
  timeOptions(list).find((o) => o.children[0].textContent === value)?.children[1]?.textContent ?? null;

test('§6.3: ArrowDown opens the listbox on the slotMinutes grid — the 15-minute default gives 96 slots, slotMinutes: 5 gives 288', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');

  const { list, wrap } = openPicker(root, 'Start time');
  assert.equal(wrap.hidden, false, 'the list is showing');
  assert.equal(start.getAttribute('aria-expanded'), 'true');
  assert.equal(start.getAttribute('aria-controls'), list.getAttribute('id'), 'aria-controls names the list');
  assert.equal(list.getAttribute('role'), 'listbox');
  assert.equal(list.getAttribute('aria-label'), 'Start time options', 'the listbox is labelled by its field');
  const values = optionValues(list);
  assert.equal(values.length, 96, 'one option per 15-minute slot of the day');
  assert.equal(values[0], '00:00');
  assert.equal(values[95], '23:45', 'the last slot of the day');
  assert.ok(values.includes('09:00'), 'the stored time is among them, unmarked');
  assert.equal(optionNote(list, '09:00'), null, 'a start field carries no notes');
  assert.ok(start.getAttribute('aria-activedescendant'), 'the active option is tracked for AT');

  // A settings object that exists but omits slotMinutes falls back to the same 15-minute grid.
  const other = openSheet(editSpec(TIMED_EVENT, { settings: { timezone: 'America/New_York' } }));
  assert.equal(optionValues(openPicker(other.dialog(), 'Start time').list).length, 96,
    'settings without slotMinutes still default to the 15-minute grid');

  const five = openSheet(editSpec(TIMED_EVENT, { settings: { slotMinutes: 5 } }));
  const fiveValues = optionValues(openPicker(five.dialog(), 'Start time').list);
  assert.equal(fiveValues.length, 288, 'slotMinutes: 5 → 288 slots');
  assert.equal(fiveValues[0], '00:00');
  assert.equal(fiveValues[287], '23:55');
});

test('§6.3: an off-grid stored value (18:37 on a 5-minute grid) leads the list as its own option — never snapped, rounded or lost', () => {
  const off = { ...TIMED_EVENT, start: '2027-02-16T18:37', end: '2027-02-16T19:37' };
  const { dialog } = openSheet(editSpec(off, { settings: { slotMinutes: 5 } }));
  const root = dialog();
  const start = control(root, 'Start time');
  assert.equal(start.value, '18:37', 'the field holds exactly the civil string it was given');
  assert.equal(control(root, 'End time').value, '19:37', 'and so does the off-grid end');

  const { list } = openPicker(root, 'Start time');
  const values = optionValues(list);
  assert.equal(values.length, 289, 'the current value plus the 288 slots');
  assert.equal(values[0], '18:37', 'the off-grid value leads the list — reachable and selectable');
  assert.equal(optionNote(list, '18:37'), 'current', 'and is marked as the current value');
  assert.deepEqual(values.slice(1, 3), ['00:00', '00:05'], 'the slot grid follows');

  // Escape closes the list and reverts whatever was typed over it — the stored value survives.
  start.value = 'zz';
  start.keydown('Escape');
  assert.equal(list.parentNode.hidden, true, 'Escape closes the list');
  assert.equal(start.getAttribute('aria-expanded'), 'false');
  assert.equal(start.value, '18:37', 'and reverts to the value the field held when the list opened');
});

test('§6.3: the end field\'s options carry the duration from the start; the ones before it are marked "next day"', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT)); // start 09:00, end 10:15
  const { list } = openPicker(dialog(), 'End time');
  assert.equal(optionNote(list, '10:15'), '1 hour 15 minutes', 'the stored end keeps its duration');
  assert.equal(optionNote(list, '11:00'), '2 hours', 'a later option shows the duration it would produce');
  assert.equal(optionNote(list, '09:00'), null, 'the start itself carries no duration note');
  assert.match(optionNote(list, '08:00'), /^next day · 23 hours/, 'an earlier time is across midnight');
});

test('§6.3: typing filters the options; a query nothing matches shows "No matching time"; Escape still reverts', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');
  const { list } = openPicker(root, 'Start time');

  start.value = '23:';
  start.dispatchEvent({ type: 'input' });
  const values = optionValues(list);
  assert.ok(values.length > 0 && values.every((v) => v.startsWith('23:')),
    `the list narrows to the 23:xx slots (${values.length} left)`);

  start.value = 'zz';
  start.dispatchEvent({ type: 'input' });
  assert.equal(timeOptions(list).length, 0, 'nothing matches "zz"');
  const empty = [...list.children].find((n) => n.classList?.contains?.('ntcal-time-empty'));
  assert.ok(empty, 'the list shows its empty row');
  assert.match(empty.textContent, /no matching time/i);

  start.keydown('Escape');
  assert.equal(start.value, '09:00', 'and Escape still reverts to the stored value');
});

test('§6.3: choosing an option commits it, fires change (duration preservation follows) and closes the list — Enter picks without submitting the sheet', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');
  const end = control(root, 'End time');

  const { list } = openPicker(root, 'Start time');
  const target = timeOptions(list).find((o) => o.children[0].textContent === '10:00');
  target.dispatchEvent({ type: 'click', target }); // the list's delegated click listener
  assert.equal(start.value, '10:00', 'the chosen slot is the field value');
  assert.equal(list.parentNode.hidden, true, 'and the list closed');
  assert.equal(start.getAttribute('aria-expanded'), 'false');
  assert.equal(end.value, '11:15', 'the change event ran duration preservation: the end moved with the start');
  assert.equal(sheet.isDirty(), true, 'a picked time is a draft change');
  assert.equal(calls.save.length, 0, 'nothing was saved — choosing is not submitting');

  // Enter on the open list picks the active option; the sheet must not submit on that Enter.
  openPicker(root, 'Start time');
  start.keydown('End');
  const active = [...list.children].find((n) => n.classList?.contains?.('is-active'));
  assert.ok(active, 'End jumped to the active option');
  start.keydown('Enter');
  assert.equal(start.value, active.children[0].textContent, 'Enter committed the active option');
  assert.equal(list.parentNode.hidden, true, 'and closed the list');
  assert.equal(sheet.isOpen(), true, 'the sheet stayed open — the picker consumed the Enter');
});

test('§6.3: arrows step and wrap, Home/End jump; Tab closes the list and lets the focus trap carry on', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');
  const { list } = openPicker(root, 'Start time');
  const activeIndex = () => {
    const id = start.getAttribute('aria-activedescendant');
    return timeOptions(list).findIndex((o) => o.getAttribute('id') === id);
  };

  assert.equal(activeIndex(), 36, 'the list opens on the stored 09:00');
  start.keydown('ArrowDown');
  assert.equal(activeIndex(), 37, 'ArrowDown steps to 09:15');
  start.keydown('ArrowUp');
  assert.equal(activeIndex(), 36, 'and back');
  start.keydown('Home');
  assert.equal(activeIndex(), 0, 'Home jumps to the first slot');
  start.keydown('ArrowUp');
  assert.equal(activeIndex(), 95, 'ArrowUp wraps to the last slot');
  start.keydown('End');
  assert.equal(activeIndex(), 95, 'End jumps to the last slot');
  assert.equal(list.parentNode.hidden, false, 'the arrows never closed the list');
  start.keydown('Tab');
  assert.equal(list.parentNode.hidden, true, 'Tab closes the list — the sheet\'s trap carries on');
});

test('§6.3: the quiet field and its deliberate way back to typing — "Type a time…" lifts inputmode, blur restores it', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');
  assert.equal(start.getAttribute('inputmode'), 'none', 'the field is built quiet — no soft keyboard on tap');

  const { list, wrap } = openPicker(root, 'Start time');
  const btn = [...wrap.children].find((n) => n.classList?.contains?.('ntcal-time-typebtn'));
  assert.ok(btn, 'the popup carries a "Type a time…" button beside the list');
  assert.ok(![...list.children].includes(btn), 'the button is NOT inside the listbox — a listbox holds options, nothing else');
  assert.equal(btn.getAttribute('tabindex'), '-1', 'the button stays out of the sheet\'s Tab ring');
  assert.match(btn.textContent, /type a time/i);

  // The deliberate edit: press (pointerdown runs before the field's blur) then click.
  btn.dispatchEvent({ type: 'pointerdown', target: btn });
  btn.dispatchEvent({ type: 'click', target: btn });
  assert.equal(start.getAttribute('inputmode'), null, 'typing mode lifted inputmode — the soft keyboard may come in');
  assert.equal(getActiveElement(), start, 'and focused the field for typing');
  assert.equal(wrap.hidden, true, 'the list closed — the keyboard and the popup do not share the screen');

  // Typing an off-grid value still works and still normalises on blur; blur puts the quiet
  // attribute back so the next tap opens the picker, not a keyboard.
  start.value = '18:37';
  start.dispatchEvent({ type: 'blur' });
  assert.equal(start.getAttribute('inputmode'), 'none', 'blur restored the quiet field');
  assert.equal(start.value, '18:37', 'the typed off-grid value survived');

  // Re-opening the list is the quiet path again, even right after a typing session.
  start.value = '8:05';
  start.dispatchEvent({ type: 'blur' });
  assert.equal(start.value, '08:05', 'and it normalised to the civil string');
  start.value = '8:5';
  start.dispatchEvent({ type: 'blur' });
  assert.equal(start.value, '', 'and unparseable text clears, as it always did');
  start.value = '09:00';
  start.dispatchEvent({ type: 'blur' });
  openPicker(root, 'Start time');
  assert.equal(start.getAttribute('inputmode'), 'none', 're-opening the picker keeps the field quiet');
  start.keydown('Escape');
});

test('§6.3: saving an untouched picker commits nothing — the draft reads back the stored values', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(TIMED_EVENT, { settings: { slotMinutes: 15 } }));
  const root = dialog();
  const start = control(root, 'Start time');
  assert.equal(sheet.isDirty(), false, 'a freshly opened sheet is not dirty');
  openPicker(root, 'Start time'); // touch: open and back out without choosing
  start.keydown('Escape');
  assert.equal(sheet.isDirty(), false, 'opening and reverting leaves the draft untouched');
  saveButton(root).click();
  assert.equal(calls.save.length, 1, 'onSave ran once');
  assert.equal(calls.save[0].start, TIMED_EVENT.start, 'the committed start is the stored civil string, untouched');
  assert.equal(calls.save[0].end, TIMED_EVENT.end, 'and so is the end');
});

test('§6.3: clearing a native date reads as "" and surfaces the required-field error, not a throw', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(TIMED_EVENT), { onSave: validating });
  const root = dialog();
  // A cleared or partially-typed native date input reads as '' (verified in Chromium/Firefox).
  control(root, 'Start date').value = '';
  saveButton(root).click();

  assert.equal(calls.save.length, 1, 'onSave ran once — readDraft did not throw on ""');
  assert.equal(calls.save[0].start, 'T09:00', 'the draft carries the empty date, as the browser reports it');
  assert.equal(sheet.isOpen(), true, 'the rejected save leaves the sheet open');
  const errors = findAll(root, 'ntcal-error');
  assert.ok(errors.some((e) => e.dataset.field === 'start'), 'the error names the start field');
  assert.ok(messages(root, 'ntcal-error').includes('Choose a date.'), 'with the existing required-field message');
  assert.equal(control(root, 'Start date').getAttribute('aria-invalid'), 'true', 'the cleared input is marked aria-invalid');
});

// =============================================================================================
// §6.2 scope choice for recurring items — "This occurrence | All occurrences" applies to BOTH
// Save and Delete. Plus the adversarial-review regressions: a key-less open must never offer
// "This occurrence" (it would promise one occurrence and act on the whole series), the documented
// `{kind:'occurrence', key}` shape must open the sheet, and a series-level save from an
// occurrence sheet must edit the BASE item — never rebase the series onto the clicked occurrence.
// =============================================================================================

const SCOPE_KEY = 'e3@2027-02-17T13:00';
const scopeSpec = (extra = {}) => editSpec(WEEKLY_EVENT, { occurrenceKey: SCOPE_KEY, ...extra });

const scopeRadios = (root) => radios(root).filter((r) => (r.getAttribute('name') ?? '').includes('ntcal-sheet-scope'));
const scopeGroup = (root) => findAll(root, 'ntcal-sheet-scope')[0] ?? null;

/** Choose a scope the way a browser reports it: the radio becomes checked, then `change` fires. */
function pickScope(root, value) {
  const radio = scopeRadios(root).find((r) => r.getAttribute('value') === value);
  assert.ok(radio, `a "${value}" scope radio is rendered`);
  radio.checked = true;
  radio.dispatchEvent({ type: 'change' });
}

const deleteButton = (root) => findAll(root, 'ntcal-sheet-delete')[0];
const confirmDelete = (root) => findAll(root, 'ntcal-sheet-delete-confirm')[0];
const confirmText = (root) => findAll(root, 'ntcal-sheet-prompt')[0].textContent;

/** A bare sheet whose onSave records the spec it was handed, so the scope it carried is visible. */
function openScoutedSheet(spec, handlers = {}) {
  let seen = null;
  const opened = openSheet(spec, {
    ...handlers,
    onSave: (draft, state) => { seen = state; return handlers.onSave ? handlers.onSave(draft, state) : { ok: true }; },
  });
  return { ...opened, seenSpec: () => seen };
}

// --- §6.2: the chooser itself --------------------------------------------------------------------

test('§6.2 scope: an occurrence sheet offers This occurrence | All occurrences as a labelled radiogroup, "This occurrence" checked', () => {
  const { dialog } = openSheet(scopeSpec());
  const root = dialog();

  const group = scopeGroup(root);
  assert.ok(group, 'a scope chooser exists on an existing recurring occurrence\'s sheet');
  assert.equal(group.getAttribute('role'), 'radiogroup');
  assert.equal(group.getAttribute('aria-label'), 'Apply to', 'the radiogroup keeps its accessible name via aria-label');
  assert.deepEqual(
    scopeRadios(root).map((r) => [r.getAttribute('value'), r.checked]),
    [['occurrence', true], ['series', false]],
    'an occurrence open starts on "This occurrence"',
  );
});

test('§6.2 scope: no visible "Apply to" label and no surrounding box — the segments are the visual context', () => {
  const { dialog } = openSheet(scopeSpec());
  const root = dialog();
  const group = scopeGroup(root);
  assert.ok(group);
  assert.equal(group.getAttribute('aria-labelledby'), null, 'the visible label id is gone');
  assert.ok(
    !elements(root).some((n) => n.textContent.trim() === 'Apply to'),
    'nothing visible reads "Apply to" any more',
  );
  const wrapper = findAll(group, 'ntcal-sheet-scope-options')[0];
  assert.ok(wrapper, 'the segments keep their centre/wrap wrapper');
  assert.equal(wrapper.children.length, 2, 'both segment labels sit inside it');
  const radios = scopeRadios(root);
  assert.ok(radios.length === 2 && radios.every((r) => r.getAttribute('type') === 'radio'), 'the choice stays native radios');
  assert.equal(new Set(radios.map((r) => r.getAttribute('name'))).size, 1, 'one native radio group — arrows move the choice');
});

test('§6.2/§6.4 CSS: the scope row and the repeat fieldset draw no outer border; the centring stays in CSS', () => {
  const css = readFileSync(join(REPO, 'src/calloy/css/sheet.css'), 'utf8');
  const scopeBlock = css.match(/\.ntcal-sheet-scope\s*\{[^}]*\}/)?.[0];
  assert.ok(scopeBlock, 'a .ntcal-sheet-scope rule exists');
  assert.doesNotMatch(scopeBlock, /border/);
  assert.doesNotMatch(scopeBlock, /padding/);
  assert.match(scopeBlock, /justify-content:\s*center/, 'the joined segments stay centred');
  const repeatBlock = css.match(/\.ntcal-sheet-repeat\s*\{[^}]*\}/)?.[0];
  assert.ok(repeatBlock, 'a .ntcal-sheet-repeat rule exists');
  assert.match(repeatBlock, /border:\s*0/, 'the fieldset\'s box is explicitly removed (UA defaults must not return)');
  assert.doesNotMatch(repeatBlock, /border-radius|padding:\s*8px/);
});

test('§6.2 scope: saving keeps the choice — "This occurrence" rides to onSave as scope \'occurrence\'', () => {
  const { dialog, seenSpec } = openScoutedSheet(scopeSpec());
  const root = dialog();
  control(root, 'Title').value = 'Lab, rescheduled';
  saveButton(root).click();

  const seen = seenSpec();
  assert.equal(seen.scope, 'occurrence', 'the spec carries the chooser\'s scope');
  assert.equal(seen.occurrenceKey, SCOPE_KEY, 'and the occurrence it names');
});

test('§6.2 scope: switching to "All occurrences" before saving carries scope \'series\'', () => {
  const { dialog, seenSpec } = openScoutedSheet(scopeSpec());
  const root = dialog();
  pickScope(root, 'series');
  control(root, 'Title').value = 'Lab, renamed for the whole series';
  saveButton(root).click();

  assert.equal(seenSpec().scope, 'series', 'the choice is not stuck on the open-time default');
});

test('§6.2 scope: delete is two-step and names its scope — "This occurrence" by default', () => {
  const { calls, dialog } = openSheet(scopeSpec());
  const root = dialog();
  assert.equal(deleteButton(root).textContent, 'Delete this occurrence');
  deleteButton(root).click();
  assert.equal(confirmText(root), 'Confirm delete this occurrence?');
  confirmDelete(root).click();
  assert.deepEqual(calls.delete, ['occurrence'], 'onDelete receives the scope');
});

test('§6.2 scope: after switching, delete names the whole series', () => {
  const { calls, dialog } = openSheet(scopeSpec());
  const root = dialog();
  pickScope(root, 'series');
  assert.equal(deleteButton(root).textContent, 'Delete every occurrence');
  deleteButton(root).click();
  assert.equal(confirmText(root), 'Confirm delete all occurrences?');
  confirmDelete(root).click();
  assert.deepEqual(calls.delete, ['series']);
});

test('§6.2 scope: switching Repeats off inside the sheet hides the chooser, the label follows, and both actions fall back to the series', () => {
  // Delete side first: a successful action closes the sheet, so the save side gets a fresh one.
  const first = openScoutedSheet(scopeSpec());
  const root = first.dialog();
  const freq = control(root, 'Repeats');
  freq.value = '';
  freq.dispatchEvent({ type: 'change' });
  assert.equal(scopeGroup(root).parentNode.hidden, true, 'the scope row hides while Repeats is off');
  assert.equal(deleteButton(root).textContent, 'Delete every occurrence', 'the Delete label never promises an occurrence that cannot be scoped');
  deleteButton(root).click();
  confirmDelete(root).click();
  assert.deepEqual(first.calls.delete, ['series']);

  const second = openScoutedSheet(scopeSpec());
  const root2 = second.dialog();
  const freq2 = control(root2, 'Repeats');
  freq2.value = '';
  freq2.dispatchEvent({ type: 'change' });
  control(root2, 'Title').value = 'No longer repeats';
  saveButton(root2).click();
  assert.equal(second.seenSpec().scope, 'series', 'a hidden choice never rides along');
});

test('§6.2 scope control: a one-off item\'s sheet has NO scope chooser at all', () => {
  const { dialog, seenSpec } = openScoutedSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  assert.equal(scopeGroup(root), null, 'no chooser for an item with no occurrences');
  assert.equal(radios(root).filter((r) => !r.classList.contains('ntcal-swatch-radio')).length, 0, 'not even a hidden radio');
  assert.equal(deleteButton(root).textContent, 'Delete');
  control(root, 'Title').value = 'One-off, renamed';
  saveButton(root).click();
  assert.equal(seenSpec().scope, 'series', 'a one-off save is item-level');
});

test('§6.2 scope + read-only: the chooser renders locked — every radio disabled and aria-disabled, Close the only live button', () => {
  const { sheet, calls, dialog } = openSheet(scopeSpec({ readOnly: true }));
  const root = dialog();

  const scope = scopeRadios(root);
  assert.equal(scope.length, 2, 'the chooser is rendered for the recurring item');
  for (const r of scope) {
    assert.ok(isDisabled(r), 'the scope radio is disabled');
    assert.equal(r.getAttribute('aria-disabled'), 'true', 'and aria-disabled');
  }
  const live = buttons(root).filter((b) => !isDisabled(b)).map((b) => b.textContent);
  assert.deepEqual(live, ['Close'], 'Close is the only live button — no Save/Delete path survives');
  assert.equal(calls.save.length + calls.delete.length, 0, 'and neither handler can run');
  assert.equal(sheet.isOpen(), true);
});

// --- review HIGH-1: a key-less open must never offer "This occurrence" ---------------------------

test('review HIGH-1a: openSheet({kind:"occurrence", id}) on a recurring item gets no chooser and an honest series delete', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal' });
  const root = findOne(host, 'ntcal-sheet');
  assert.ok(root, 'the sheet opened');
  assert.equal(scopeGroup(root), null, 'no occurrence is identified, so "This occurrence" is absent');
  assert.equal(deleteButton(root).textContent, 'Delete every occurrence');
  deleteButton(root).click();
  assert.equal(confirmText(root), 'Confirm delete all occurrences?');
  confirmDelete(root).click();
  await Promise.resolve();
  assert.equal(commits.length, 1, 'exactly one onCommit');
  const doc = JSON.parse(commits[0]);
  assert.equal(doc.events.find((e) => e.id === 'e_journal'), undefined, 'the series went — as labelled');
});

test('review HIGH-1c: the documented {kind:"occurrence", key} shape opens the sheet for that occurrence', () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: 'e_journal@2027-02-16T21:00' });
  const root = findOne(host, 'ntcal-sheet');
  assert.ok(root, 'the key-only open renders a sheet (it used to open nothing)');
  assert.equal(control(root, 'Title').value, 'Daily journal', 'showing the item the key names');
  const checked = scopeRadios(root).find((r) => r.checked);
  assert.equal(checked?.getAttribute('value'), 'occurrence', 'and starts on "This occurrence"');
});

// --- review HIGH-2: a series save from an occurrence sheet edits the BASE item -------------------

const JOURNAL_KEY = 'e_journal@2027-02-16T21:00';
const OVERRIDDEN_KEY = 'e_journal@2027-02-02T21:00';
const journalIn = (commits) => JSON.parse(commits[commits.length - 1]).events.find((e) => e.id === 'e_journal');

test('review HIGH-2: "All occurrences" on an overridden occurrence edits the series base — no rebase, no override-title leak', async () => {
  const { host, cal, commits } = mount();
  // The 2027-02-02 occurrence carries an override: title "Daily journal (moved later)", 22:00.
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: OVERRIDDEN_KEY });
  const root = findOne(host, 'ntcal-sheet');
  assert.equal(control(root, 'Title').value, 'Daily journal (moved later)', 'the sheet shows the occurrence\'s override title');
  pickScope(root, 'series');
  // The user edits ONLY the description — start, title and recurrence must stay the base's.
  control(root, 'Description').value = 'Room 101';
  saveButton(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'exactly one onCommit');
  const item = journalIn(commits);
  assert.equal(item.title, 'Daily journal', 'the series was NOT renamed to the one-off override title');
  // v2 (plan §4): the base's anchor 2027-01-18T21:00 EST stores as the instant 2027-01-19T02:00:00Z.
  assert.equal(item.start, '2027-01-19T02:00:00Z', 'and NOT rebased onto the clicked occurrence\'s date');
  assert.equal(item.description, 'Room 101', 'the one edited field did cross over');
  assert.equal(item.overrides['2027-02-02T21:00'].title, 'Daily journal (moved later)', 'the existing override survives');
  assert.deepEqual(item.exdates, ['2027-01-25T21:00'], 'and so does the exdate');
  assert.equal(cal.getOccurrences({ start: '2027-02-01', endExclusive: '2027-03-01' }).length
    >= 4, true, 'February still shows its occurrences');
});

test('review HIGH-2: switching Repeats off on an occurrence sheet collapses the series at the BASE date, not the clicked one', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: JOURNAL_KEY });
  const root = findOne(host, 'ntcal-sheet');
  const freq = control(root, 'Repeats');
  freq.value = '';
  freq.dispatchEvent({ type: 'change' });
  saveButton(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'exactly one onCommit');
  const item = journalIn(commits);
  assert.equal(item.recurrence, null, 'the series became a one-off');
  // v2: the BASE item's anchor 2027-01-18T21:00 EST as an instant — not the clicked date's.
  assert.equal(item.start, '2027-01-19T02:00:00Z', 'at the BASE item\'s date — not the clicked occurrence\'s');
  assert.equal(item.title, 'Daily journal');
});

// --- end to end through the real component: the committed document is the proof ------------------

test('§6.2 scope e2e: "This occurrence" save commits ONE override and leaves the series base alone', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: JOURNAL_KEY });
  const root = findOne(host, 'ntcal-sheet');
  control(root, 'Title').value = 'Journal (moved)';
  saveButton(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'one onCommit per save');
  const item = journalIn(commits);
  assert.equal(item.title, 'Daily journal', 'the series base is untouched');
  assert.equal(item.overrides['2027-02-16T21:00'].title, 'Journal (moved)', 'the clicked occurrence carries the override');
  assert.deepEqual(item.exdates, ['2027-01-25T21:00'], 'and the existing exdate survives');
});

test('§6.2 scope e2e: "All occurrences" save edits the series and keeps its exceptions', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: JOURNAL_KEY });
  const root = findOne(host, 'ntcal-sheet');
  pickScope(root, 'series');
  control(root, 'Title').value = 'Daily journal (renamed)';
  saveButton(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'one onCommit per save');
  const item = journalIn(commits);
  assert.equal(item.title, 'Daily journal (renamed)', 'the typed title applies to the whole series');
  // v2: the series' own anchor 2027-01-18T21:00 EST stores as its instant.
  assert.equal(item.start, '2027-01-19T02:00:00Z', 'and the series keeps its own base date');
  assert.deepEqual(Object.keys(item.overrides), ['2027-02-02T21:00'], 'existing overrides survive the series edit');
  assert.deepEqual(item.exdates, ['2027-01-25T21:00'], 'and exdates');
});

test('§6.2 scope e2e: "Delete this occurrence" skips one occurrence; the series remains', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: JOURNAL_KEY });
  const root = findOne(host, 'ntcal-sheet');
  deleteButton(root).click();
  confirmDelete(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'one onCommit per delete');
  const item = journalIn(commits);
  assert.ok(item, 'the series remains');
  assert.ok(item.exdates.includes('2027-02-16T21:00'), 'the clicked occurrence is skipped');
  assert.ok(item.exdates.includes('2027-01-25T21:00'), 'and the earlier exdate is untouched');
});

test('§6.2 scope e2e: "Delete every occurrence" removes the item — overrides and exdates go with it', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_journal', key: OVERRIDDEN_KEY });
  const root = findOne(host, 'ntcal-sheet');
  pickScope(root, 'series');
  deleteButton(root).click();
  confirmDelete(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'one onCommit per delete');
  const doc = JSON.parse(commits[0]);
  assert.equal(doc.events.find((e) => e.id === 'e_journal'), undefined, 'the item is gone, with its exceptions');
});

test('§6.2 scope control e2e: a one-off item gets no chooser, and its save edits the item directly', async () => {
  const { host, cal, commits } = mount();
  cal.openSheet({ kind: 'occurrence', id: 'e_study', key: 'e_study@2027-02-16T18:00' });
  const root = findOne(host, 'ntcal-sheet');
  assert.equal(scopeGroup(root), null, 'no scope chooser for a one-off');
  control(root, 'Title').value = 'Study group (renamed)';
  saveButton(root).click();
  await Promise.resolve();

  assert.equal(commits.length, 1, 'one onCommit');
  const item = JSON.parse(commits[0]).events.find((e) => e.id === 'e_study');
  assert.equal(item.title, 'Study group (renamed)', 'the edit landed on the item itself');
});

// --- §6.2 responsive editor shell (the 600px container-width breakpoint) ------------------------
//
// The sheet measures its own container — the `.ntcal` root above the layer — and lays itself
// out: wide (600px and up) is a centred popover with the Delete/Cancel/Save row as the dialog's
// LAST element; compact (below 600px) is a full-screen editor with that row as the TOP bar under
// the title and Delete moved into the scrollable body. The breakpoint is the container's own
// width, independent of the view's `.ntcal--narrow` class (760px, §5.6). The host observes the
// container and calls `sheet.remeasure()`; crossing the breakpoint moves nodes but never rebuilds
// the form, so a resize loses no edit. The real-browser geometry (top bar above the first field,
// inside the viewport) is proven in scripts/smoke-browser.mjs check 17.

const isFooter = (node) => node.nodeType === 1 && node.classList.contains('ntcal-sheet-footer');
const hasClass = (node, cls) => Boolean(node) && node.nodeType === 1 && node.classList.contains(cls);
const childWith = (node, cls) => (node?.children ?? []).find((n) => hasClass(n, cls)) ?? null;

/** Open a sheet whose layer sits inside a component root carrying the given classes and width. */
function openSheetInRoot(rootClasses, spec, width = 0) {
  const root = fakeDocument.createElement('div');
  for (const c of rootClasses) root.classList.add(c);
  root.clientWidth = width;
  const layer = fakeDocument.createElement('div');
  root.appendChild(layer);
  const sheet = createSheet(layer, { onSave: () => ({ ok: true }) });
  sheet.open(spec);
  return { root, layer, sheet, dialog: () => findOne(layer, 'ntcal-sheet') };
}

test('§6.2 wide: the action row is the dialog\'s LAST element and leads with Delete', () => {
  // A bare layer outside any root is wide — an unmeasured container, the §5.6 convention.
  const { dialog } = openSheetInRoot([], editSpec(TIMED_EVENT));
  const kids = dialog().children.filter((n) => n.nodeType === 1);
  const footer = kids[kids.length - 1];
  assert.ok(isFooter(footer), 'the footer is the last element of the dialog in wide mode');
  assert.ok(childWith(footer, 'ntcal-sheet-delete'), 'Delete lives in the footer row');
  assert.ok(!dialog().classList.contains('ntcal-sheet--compact'), 'no compact class in wide mode');
  const slot = findAll(dialog(), 'ntcal-sheet-delete-slot')[0];
  assert.ok(slot, 'the body slot exists');
  assert.equal(slot.hidden, true, 'the body slot is hidden in wide mode');
  assert.equal(slot.children.filter((n) => n.nodeType === 1).length, 0, 'the slot holds no button in wide mode');
});

test('§6.2 compact: the action row is the TOP bar under the title, and Delete moves into the body', () => {
  const { dialog } = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 400);
  const dl = dialog();
  assert.ok(dl.classList.contains('ntcal-sheet--compact'), 'the compact class is on the dialog');
  const kids = dl.children.filter((n) => n.nodeType === 1);
  const header = kids[0];
  assert.ok(hasClass(header, 'ntcal-sheet-header'), 'the header leads the dialog');
  assert.ok(hasClass(header.children[0], 'ntcal-sheet-title'), 'the title stays first');
  const bar = header.children.find((n) => n.nodeType === 1 && isFooter(n));
  assert.ok(bar, 'the action row is the top bar, inside the header under the title');
  assert.ok(!childWith(bar, 'ntcal-sheet-delete'), 'no Delete in the top bar');
  assert.ok(childWith(bar, 'ntcal-sheet-save'), 'Save is in the top bar');
  // No duplicate Cancel/Save: exactly one of each in the whole dialog.
  assert.equal(findAll(dl, 'ntcal-sheet-save').length, 1, 'one Save button in the dialog');
  assert.equal(findAll(dl, 'ntcal-sheet-cancel').length, 1, 'one Cancel button in the dialog');
  // Delete moved into the scrollable body's slot — the only Delete there is.
  const slot = findAll(dl, 'ntcal-sheet-delete-slot')[0];
  assert.equal(slot.hidden, false, 'the body slot shows in compact');
  assert.ok(childWith(slot, 'ntcal-sheet-delete'), 'Delete lives in the body slot');
  assert.equal(findAll(dl, 'ntcal-sheet-delete').length, 1, 'one Delete button in the dialog');
  // The body follows the top bar, so Tab order matches the pinned layout.
  const body = findAll(dl, 'ntcal-sheet-body')[0];
  assert.ok(kids.indexOf(header) < kids.indexOf(body), 'the body follows the top bar');
});

test('§6.2 breakpoint: 600px is wide, 599px compact — and `.ntcal--narrow` does not drive it', () => {
  assert.equal(openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 600).sheet.remeasure(), false, '600px is wide');
  assert.equal(openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 599).sheet.remeasure(), true, '599px is compact');
  // A 700px root carrying the view's narrow class (phone landscape under the 760px view
  // breakpoint) still gets the wide sheet: the editor breakpoint is the container's own width.
  assert.equal(
    openSheetInRoot(['ntcal', 'ntcal--narrow'], editSpec(TIMED_EVENT), 700).sheet.remeasure(), false,
    '`.ntcal--narrow` at 700px does not make the sheet compact');
  // An unmeasured root (clientWidth 0) stays wide — the §5.6 convention.
  assert.equal(openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 0).sheet.remeasure(), false, 'unmeasured is wide');
});

test('§6.2 resize: crossing the breakpoint keeps the draft, the dirty state and the armed prompt', () => {
  const { root, sheet, dialog } = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 800);
  assert.equal(sheet.remeasure(), false, 'opens wide');
  control(root, 'Title').value = 'Resized title';
  assert.equal(sheet.isDirty(), true, 'the edit is dirty before the resize');
  root.clientWidth = 400;
  assert.equal(sheet.remeasure(), true, 'the sheet flipped to compact');
  assert.ok(dialog().classList.contains('ntcal-sheet--compact'), 'the compact class followed');
  assert.equal(control(root, 'Title').value, 'Resized title', 'the draft survived the flip');
  assert.equal(sheet.isDirty(), true, 'still dirty after the flip');
  // Arm the delete confirm in compact, flip back to wide: the prompt survives the round trip.
  deleteButton(root).click();
  assert.ok(confirmDelete(root), 'the confirm is armed in the compact top bar');
  root.clientWidth = 800;
  sheet.remeasure();
  assert.ok(confirmDelete(root), 'the armed delete confirm survived the resize back to wide');
  assert.equal(control(root, 'Title').value, 'Resized title', 'and the draft is untouched');
  assert.equal(sheet.isDirty(), true);
  // Keep backs out of the confirm in the new layout.
  findAll(root, 'ntcal-sheet-keep')[0].click();
  assert.ok(deleteButton(root), 'Delete is back, leading the wide footer');
});

test('§6.2 resize: focus on the action row survives the flip — a moved node must not blur', () => {
  const { root, sheet, dialog } = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 800);
  findAll(dialog(), 'ntcal-sheet-save')[0].focus();
  root.clientWidth = 400;
  sheet.remeasure();
  assert.ok(hasClass(getActiveElement(), 'ntcal-sheet-save'), 'Save kept focus across the flip into compact');
  // Focus on the body-slot Delete (compact) — the flip to wide destroys that button; focus
  // hands over to a bar button instead of dropping to the page.
  deleteButton(root).focus();
  root.clientWidth = 800;
  sheet.remeasure();
  const active = getActiveElement();
  assert.ok(hasClass(active, 'ntcal-sheet-save') || hasClass(active, 'ntcal-sheet-cancel'),
    'the destroyed Delete hands focus to a bar button');
});

test('§6.2 resize: remeasure() within the same band is a no-op — the same nodes stay put', () => {
  const { root, sheet, dialog } = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 800);
  const footer = findAll(dialog(), 'ntcal-sheet-footer')[0];
  const body = findAll(dialog(), 'ntcal-sheet-body')[0];
  root.clientWidth = 820; // still wide
  sheet.remeasure();
  assert.equal(findAll(dialog(), 'ntcal-sheet-footer')[0], footer, 'the footer node is untouched');
  assert.equal(findAll(dialog(), 'ntcal-sheet-body')[0], body, 'the body node is untouched');
  assert.ok(!dialog().classList.contains('ntcal-sheet--compact'));
});

// --- §6.2.1: recurrence under "This occurrence" --------------------------------------------------
//
// The series-level repeat controls hide while "This occurrence" is chosen — hidden, never
// cleared — and a note beside the chooser says the settings will not apply. Switching back to
// "All occurrences" restores the controls with the unsaved edits intact.

const inputsUnder = (node) => {
  const out = [];
  const walk = (n) => {
    for (const c of n.children ?? []) {
      if (c.nodeType !== 1) continue;
      if (c.tagName === 'INPUT') out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
};

test('§6.2.1: "This occurrence" hides the series repeat controls and shows the note', () => {
  const { dialog } = openSheet(scopeSpec()); // occurrence is the open-time default
  const root = dialog();
  const note = findAll(root, 'ntcal-sheet-scope-note')[0];
  assert.ok(note, 'the note exists beside the scope chooser');
  assert.equal(note.hidden, false, 'the note shows under "This occurrence"');
  assert.match(note.textContent, /do not apply/, 'the note says the settings will not apply');
  assert.equal(findOne(root, 'ntcal-sheet-repeat').hidden, true, 'the repeat fieldset hides');
  assert.equal(control(root, 'Repeats').value, 'weekly', 'the frequency choice is retained, not cleared');
  assert.equal(control(root, 'Every').parentNode.hidden, true, 'the interval row hides');
  assert.equal(control(root, 'Until').parentNode.hidden, true, 'the until row hides');
  assert.ok(scopeGroup(root), 'the scope chooser itself stays');
});

test('§6.2.1: switching back to "All occurrences" restores the controls WITH the unsaved edits', () => {
  const { dialog } = openSheet(scopeSpec());
  const root = dialog();
  pickScope(root, 'series');
  assert.equal(findOne(root, 'ntcal-sheet-repeat').hidden, false, 'the fieldset shows under All occurrences');
  assert.equal(findAll(root, 'ntcal-sheet-scope-note')[0].hidden, true, 'the note hides');
  // An unsaved recurrence edit, then a trip through "This occurrence" and back.
  control(root, 'Every').value = '3';
  pickScope(root, 'occurrence');
  assert.equal(control(root, 'Every').parentNode.hidden, true, 'hidden again under This occurrence');
  pickScope(root, 'series');
  assert.equal(control(root, 'Every').value, '3', 'the unsaved interval edit survived — hidden, never cleared');
  assert.equal(findOne(root, 'ntcal-sheet-repeat').hidden, false, 'and the controls are back');
  // The day checkboxes hid with the fieldset but kept their state too.
  const dayRow = findAll(root, 'ntcal-sheet-days')[0];
  assert.equal(dayRow.hidden, false, 'weekly still shows the day rows under All occurrences');
  assert.equal(inputsUnder(dayRow).filter((i) => i.checked).length, 2, 'the two stored weekdays are still checked');
});

// --- §6.2.1: compact field layouts, duration preservation, tasks and categories -----------------

/** Every label, legend and section heading's text, in document order. */
const labelTrail = (root) => {
  const out = [];
  const walk = (n) => {
    for (const c of n.children ?? []) {
      if (c.nodeType !== 1) continue;
      if (c.tagName === 'LABEL' || c.tagName === 'LEGEND' || c.classList?.contains('ntcal-sheet-heading')) {
        out.push(c.textContent);
      }
      walk(c);
    }
  };
  walk(root);
  return out;
};

const change = (input) => input.dispatchEvent({ type: 'change' });

// The color field is a swatch radiogroup inside a popover (§6.2.1): the group is named by its
// "Color" label's id, the label sits in the field row next to the trigger button. Find the group,
// then pick a dot the way a click does — check its radio, uncheck the rest, fire change — and read
// the checked value back.
const swatchRadios = (group) => findAll(group, 'ntcal-swatch-radio');
const swatchChecked = (group) => swatchRadios(group).find((r) => r.checked)?.value ?? '';
const chooseSwatch = (group, value) => {
  const radios = swatchRadios(group);
  for (const r of radios) r.checked = r.value === value;
  change(radios.find((r) => r.checked));
};
const colorGroup = (root) => {
  const label = findAll(root, 'ntcal-field-label').find((l) => l.textContent === 'Color');
  assert.ok(label, 'a field labelled "Color" exists');
  const group = findAll(root, 'ntcal-sheet-swatches')
    .find((g) => g.getAttribute('aria-labelledby') === label.getAttribute('id'));
  assert.ok(group, 'the Color field has a swatch radiogroup');
  return group;
};
const colorTrigger = (group) => findAll(group.parentNode.parentNode, 'ntcal-color-trigger')[0];

test('§6.2.1 layout: event fields run scope → title → category/color → schedule → recurrence → description', () => {
  const { dialog } = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 800);
  const root = dialog();
  const trail = labelTrail(root);
  const at = (s) => trail.indexOf(s);
  for (const s of ['Title', 'Category', 'Color', 'Schedule', 'Start date', 'Start time', 'End date', 'End time', 'Repeat', 'Description']) {
    assert.ok(at(s) >= 0, `${s} is on the sheet`);
  }
  assert.ok(at('Title') < at('Category'), 'title comes before category/color');
  assert.ok(at('Color') < at('Schedule'), 'category/color come before the schedule');
  assert.ok(at('End time') < at('Repeat'), 'the schedule precedes recurrence');
  assert.ok(at('Repeat') < at('Description'), 'the description is last');
  // All day sits alongside the schedule heading (§6.2.1).
  const head = findOne(root, 'ntcal-sheet-schedule-head');
  assert.ok(head, 'a schedule heading row exists');
  assert.match(head.textContent, /Schedule/);
  assert.match(head.textContent, /All day/);
  // Category and color share one side-by-side row.
  const pair = findOne(root, 'ntcal-sheet-pair');
  assert.ok(pair, 'a side-by-side pair row exists');
  assert.match(pair.textContent, /Category/);
  assert.match(pair.textContent, /Color/);
});

test('§6.2.1 layout: the description starts at two lines and expands vertically', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const desc = control(dialog(), 'Description');
  assert.equal(String(desc.getAttribute('rows')), '2', 'two lines initially');
  assert.ok((desc.className ?? '').includes('ntcal-sheet-textarea'), 'carries the expanding class');
});

test('§6.2.1 duration: changing the start date moves the end by the same amount', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT)); // 02-16 09:00 → 10:15
  const root = dialog();
  const start = control(root, 'Start date');
  start.value = '2027-02-17';
  change(start);
  assert.equal(control(root, 'End date').value, '2027-02-17', 'the end moved with the start');
  assert.equal(control(root, 'End time').value, '10:15', 'the time of day is untouched');
  assert.match(findOne(root, 'ntcal-sheet-duration').textContent, /1 hour 15 minutes/, 'the readout is unchanged');
});

test('§6.2.1 duration: a start-time change preserves the duration, including after a manual end edit', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  // A manual end edit redefines the duration …
  const end = control(root, 'End time');
  end.value = '12:00';
  change(end);
  assert.match(findOne(root, 'ntcal-sheet-duration').textContent, /3 hours/);
  // … and the next start change preserves the new one.
  const start = control(root, 'Start time');
  start.value = '08:30';
  change(start);
  assert.equal(control(root, 'Start date').value, '2027-02-16', 'the start date is untouched');
  assert.equal(control(root, 'End time').value, '11:30', 'the end moved by the same 30 minutes');
  assert.match(findOne(root, 'ntcal-sheet-duration').textContent, /3 hours/, 'the duration is preserved');
});

test('§6.2.1 duration: a start-time change rolls the end across the day boundary', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  const start = control(root, 'Start time');
  start.value = '23:30'; // +14h30m from 09:00
  change(start);
  assert.equal(control(root, 'End date').value, '2027-02-17', '10:15 + 14h30m rolls into the next day');
  assert.equal(control(root, 'End time').value, '00:45');
});

test('§6.2.1 duration (Pantera): a cleared end time is never refilled with a fabricated one', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT)); // 02-16 09:00 → 10:15
  const root = dialog();
  // The user clears the end time — the end is incomplete and must stay exactly as they left it.
  const end = control(root, 'End time');
  end.value = '';
  change(end);
  const start = control(root, 'Start time');
  start.value = '10:00'; // +60 min from the last complete start
  change(start);
  assert.equal(end.value, '', 'the cleared end time stays cleared — no fabricated 01:00-style value');
  assert.equal(control(root, 'End date').value, '2027-02-16', 'and the end date is not rewritten either');
});

test('§6.2.1 duration (Pantera): a cleared start leaves no stale anchor for a later start edit', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT)); // 02-16 09:00 → 10:15
  const root = dialog();
  // Clear the start time: preservation has no complete start to measure from anymore.
  const start = control(root, 'Start time');
  start.value = '';
  change(start);
  // A manual end edit in the meantime …
  const end = control(root, 'End time');
  end.value = '18:00';
  change(end);
  // … then the start is completed again. The old code anchored on the pre-clear 09:00 and would
  // shift the end by +120 min — a delta measured across the gap the user created.
  start.value = '11:00';
  change(start);
  assert.equal(end.value, '18:00', 'the end is not shifted by a delta across a cleared start');
  // A subsequent complete-to-complete start change preserves as usual.
  start.value = '11:30';
  change(start);
  assert.equal(end.value, '18:30', 'and normal preservation resumes from the new anchor');
});

test('§6.2.1 duration: all-day events shift by whole days and read out in days', () => {
  const { dialog } = openSheet(editSpec(ALL_DAY_EVENT)); // 02-16 → 02-18, three days inclusive
  const root = dialog();
  const note = findOne(root, 'ntcal-sheet-duration');
  assert.match(note.textContent, /3 days/);
  const start = control(root, 'Start date');
  start.value = '2027-02-20';
  change(start);
  assert.equal(control(root, 'End date').value, '2027-02-22', 'the end shifted by the same four days');
  assert.match(note.textContent, /3 days/, 'the readout survives the move');
});

test('§6.2.1 duration: the readout carries the document timezone', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT, { settings: { timezone: 'UTC' } }));
  assert.match(findOne(dialog(), 'ntcal-sheet-duration').textContent, /1 hour 15 minutes · UTC/);
});

test('§6.2.1 layout: the color field is an accessible swatch grid with a Default choice', () => {
  const { calls, dialog } = openSheet(editSpec(TIMED_EVENT)); // color: plum
  const root = dialog();
  const group = colorGroup(root);
  assert.equal(group.getAttribute('role'), 'radiogroup', 'the grid is a radiogroup');
  const label = findAll(root, 'ntcal-field-label').find((l) => l.getAttribute('id') === group.getAttribute('aria-labelledby'));
  assert.equal(label.textContent, 'Color');
  assert.equal(label.getAttribute('id'), group.getAttribute('aria-labelledby'),
    'the group is named by its "Color" label (a <label for> cannot name a radiogroup)');
  const radios = swatchRadios(group);
  assert.equal(radios.length, PALETTE.length + 1, 'Default + one swatch per palette key');
  assert.equal(new Set(radios.map((r) => r.getAttribute('name'))).size, 1,
    'one radio name per group — the platform arrow-key/Tab grouping');
  const names = findAll(group, 'ntcal-swatch-name').map((n) => n.textContent);
  assert.equal(names[0], 'Default', 'the empty value is offered as "Default"');
  for (const p of PALETTE) {
    const label = p.key[0].toUpperCase() + p.key.slice(1);
    assert.ok(names.includes(label), `${label} is an option`);
  }
  assert.equal(swatchChecked(group), 'plum', 'the stored color is the checked swatch');
  // Dots carry palette keys, never hex; Default is a hollow dashed ring — distinct by shape,
  // never by color alone.
  const dots = findAll(group, 'ntcal-swatch-dot');
  assert.ok(dots[0].classList.contains('ntcal-swatch-dot--default'), 'Default is shape-distinct');
  assert.equal(dots[0].getAttribute('data-color'), null, 'Default carries no palette key');
  assert.equal(dots[1].getAttribute('data-color'), PALETTE[0].key, 'dots carry palette keys');
  // Choosing Default commits null — the item falls back to its category's color, unchanged
  // semantics: the grid feeds the same draft field the old <select> did.
  chooseSwatch(group, '');
  saveButton(root).click();
  assert.equal(calls.save[0].color, null, 'Default saves as no color override');
});

test('§6.2.1: the swatch grid lives in a popover — pressed open, dismissed, focus restored', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(TIMED_EVENT)); // color: plum
  const root = dialog();
  const group = colorGroup(root);
  const wrap = group.parentNode;
  const trigger = colorTrigger(group);
  assert.ok(wrap.classList.contains('ntcal-sheet-swatch-pop'), 'the grid sits in a popover frame');
  assert.equal(wrap.hidden, true, 'the grid starts closed — it is not permanently displayed');
  assert.equal(trigger.tagName, 'BUTTON', 'the trigger is a real button');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.getAttribute('aria-controls'), group.id, 'the trigger names the popover content');
  // The trigger shows the current value: its dot and its name.
  const dot = findAll(trigger, 'ntcal-color-trigger-dot')[0];
  assert.equal(dot.getAttribute('data-color'), 'plum');
  assert.equal(findAll(trigger, 'ntcal-color-trigger-name')[0].textContent, 'Plum');
  // Focus alone never opens it — only a press does ("avoid keyboard automatically opening").
  trigger.focus();
  assert.equal(wrap.hidden, true, 'focusing the trigger opens nothing');
  trigger.click();
  assert.equal(wrap.hidden, false, 'a press opens the popover');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  // Keyboard-style selection moves live and keeps the popover open; the trigger follows.
  const radios = swatchRadios(group);
  const amber = radios.find((r) => r.value === 'amber');
  for (const r of radios) r.checked = r === amber;
  change(amber);
  assert.equal(wrap.hidden, false, 'a keyboard-style selection keeps the popover open');
  assert.equal(dot.getAttribute('data-color'), 'amber', 'the trigger dot follows the choice');
  assert.equal(findAll(trigger, 'ntcal-color-trigger-name')[0].textContent, 'Amber');
  // Escape dismisses and puts focus back on the trigger — the sheet itself stays open.
  group.keydown('Escape');
  assert.equal(wrap.hidden, true, 'Escape dismisses the popover');
  assert.equal(getActiveElement(), trigger, 'focus returns to the trigger');
  assert.equal(sheet.isOpen(), true, 'the sheet is untouched');
  // A tapped swatch is a decision: it closes, and the choice stands.
  trigger.click();
  const teal = radios.find((r) => r.value === 'teal');
  teal.dispatchEvent({ type: 'click' }); // bubbles to the group — the pointer flag
  teal.checked = true;
  for (const r of radios) if (r !== teal) r.checked = false;
  change(teal);
  assert.equal(wrap.hidden, true, 'a tapped swatch closes the popover');
  assert.equal(swatchChecked(group), 'teal');
  assert.equal(getActiveElement(), trigger, 'focus returns to the trigger after a tap');
  // Enter closes without submitting; Tab closes and leaves focus on the trigger.
  trigger.click();
  group.keydown('Enter');
  assert.equal(wrap.hidden, true, 'Enter closes the popover');
  assert.equal(calls.save.length, 0, 'Enter from the popover never submits the sheet');
  trigger.click();
  group.keydown('Tab');
  assert.equal(wrap.hidden, true, 'Tab closes the popover');
  assert.equal(getActiveElement(), trigger, 'Tab leaves focus on the trigger');
});

test('§6.2.1: coexisting color groups never share a radio name — each is its own arrow-key stop', () => {
  const { dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();
  // Open the new-category sub-form so two swatch grids coexist inside one sheet (§11.4#21).
  const category = control(root, 'Category');
  category.value = NEW_CATEGORY;
  change(category);
  const groups = findAll(root, 'ntcal-sheet-swatches');
  assert.ok(groups.length >= 2, 'the item grid and the new-category grid coexist');
  const groupNames = groups.map((g) => swatchRadios(g)[0].getAttribute('name'));
  assert.equal(new Set(groupNames).size, groupNames.length, 'no two groups share a radio name');
});

test('§6.2.1: the category select wears the selected category color as a tint', () => {
  const cats = [
    { id: 'c1', name: 'Chemistry', color: 'pine' },
    { id: 'c2', name: 'Studio', color: 'amber' },
    { id: 'c3', name: 'Plain', color: null },
  ];
  const { dialog } = openSheet(editSpec(TIMED_EVENT, { categories: cats })); // categoryId c1
  const root = dialog();
  const select = control(root, 'Category');
  assert.equal(select.getAttribute('data-color'), 'pine', 'the tint follows the selected category');
  select.value = 'c2';
  change(select);
  assert.equal(select.getAttribute('data-color'), 'amber', 'it updates on change');
  // A custom color override must NOT retint the category — the swatch grid is independent.
  chooseSwatch(colorGroup(root), 'rose');
  assert.equal(select.getAttribute('data-color'), 'amber', 'the item color override never touches the tint');
  select.value = 'c3';
  change(select);
  assert.equal(select.getAttribute('data-color'), null, 'a colorless category falls back to neutral');
  select.value = '';
  change(select);
  assert.equal(select.getAttribute('data-color'), null, 'no category stays neutral');
});

test('§6.2.1 layout: a task gets the schedule block, due fields and no duration readout', () => {
  const { dialog } = openSheet(editSpec(TASK));
  const root = dialog();
  assert.ok(findOne(root, 'ntcal-sheet-schedule'), 'a schedule block exists');
  assert.equal(findAll(root, 'ntcal-sheet-duration').length, 0, 'a task has no end: no duration readout');
  assert.ok(control(root, 'Due date'), 'the due date is present');
  assert.ok(control(root, 'Due time'), 'the due time is present');
  const trail = labelTrail(root);
  assert.ok(trail.indexOf('Repeat') < trail.indexOf('Description'), 'the description is last for tasks too');
});

test('§6.2.1 layout: categories get the same shell — name and color side by side', () => {
  const { dialog } = openSheet({ mode: 'category', categories: CATEGORIES, draft: { ...CATEGORY } });
  const root = dialog();
  const pair = findOne(root, 'ntcal-sheet-pair');
  assert.ok(pair, 'a side-by-side pair row exists');
  assert.match(pair.textContent, /Name/);
  assert.match(pair.textContent, /Color/);
  assert.equal(swatchChecked(colorGroup(root)), 'pine', 'the stored color is the checked swatch');
});

test('§6.2.1: background scrolling is locked only in compact full-screen mode and restored on close', () => {
  const body = fakeDocument.createElement('div');
  body.style.overflow = '';
  fakeDocument.body = body;
  try {
    const wide = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 900);
    assert.equal(body.style.overflow, '', 'wide mode leaves embedded page scrolling unlocked');
    wide.sheet.closeNow();

    const compact = openSheetInRoot(['ntcal'], editSpec(TIMED_EVENT), 480);
    assert.equal(body.style.overflow, 'hidden', 'compact full-screen mode locks the page body');
    compact.sheet.closeNow();
    assert.equal(body.style.overflow, '', 'the previous value is restored on close');
  } finally {
    delete fakeDocument.body;
  }
});

test('§6.2.1 compact CSS: 16px inputs, 44px targets, safe-area padding, responsive grids', () => {
  const css = readFileSync(join(REPO, 'src/calloy/css/sheet.css'), 'utf8');
  assert.match(css, /\.ntcal-sheet--compact \.ntcal-input\s*\{[^}]*font-size:\s*16px/);
  assert.match(css, /min-height:\s*var\(--ntcal-hit,\s*44px\)/);
  assert.match(css, /env\(safe-area-inset-left/);
  assert.match(css, /resize:\s*vertical/);
  assert.match(css, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(240px,\s*100%\),\s*1fr\)\)/);
  assert.match(css, /\.ntcal-sheet-day:has\(input:checked\)/);
  assert.match(css, /text-transform:\s*uppercase/);
  // The compact pair row: the Category select and the color trigger get an explicit equal 44px
  // height (a native <select>'s intrinsic height — ~46px on WebKit — is not capped by
  // min-height), and the color field's label carries no extra margin that would push the trigger
  // below its neighbour.
  assert.match(css, /\.ntcal-sheet--compact \.ntcal-sheet-pair select\.ntcal-input,\s*\n?\.ntcal-sheet--compact \.ntcal-sheet-pair \.ntcal-color-trigger\s*\{\s*height:\s*var\(--ntcal-hit,\s*44px\);/);
  assert.doesNotMatch(css, /\.ntcal-sheet-color \.ntcal-field-label\s*\{[^}]*margin-bottom/);
});

test('§6.2: the task schedule heading spans the grid, and the scroll body reserves room for the focus ring', () => {
  const css = readFileSync(join(REPO, 'src/calloy/css/sheet.css'), 'utf8');
  // The task branch's heading is a direct grid child (no scheduleHead wrapper — a task has no
  // All day). Without the span it claims the first cell and Due date/Due time land on
  // different rows; with it the pair shares the first field row and stacks only when the
  // container is too narrow (auto-fit decides).
  assert.match(css, /\.ntcal-sheet-schedule > \.ntcal-sheet-heading\s*\{\s*grid-column:\s*1 \/ -1;/);
  // The body is the sheet's scroll container, and a scroll container clips at its padding box:
  // a focused full-width field's ring (2px outline + 2px offset) needs 4px of room on every
  // side. The padding provides it; the equal negative margin keeps the content exactly where
  // it was, so the sheet's rhythm and the header/footer alignment are untouched.
  assert.match(css, /\.ntcal-sheet-body\s*\{[^}]*padding:\s*4px;\s*margin:\s*-4px;/);
  assert.match(css, /\.ntcal-input:focus-visible,[\s\S]*?outline-offset:\s*2px/);
});

// --- §6.3 history: the coarse-pointer slot-time <select> fallback is gone -----------------------
//
// The custom picker (§6.3) renders the same slot grid as a listbox on EVERY device, so the
// matchMedia('(pointer: coarse)') capability probe, the <select> it swapped in, and the step="60"
// per-field hazard fallback no longer exist. Off-grid values are preserved as the list's leading
// "current" option instead of falling back to a native input; the value contracts those tests
// guarded (exact civil strings, never snapped, rounded or lost) are covered by the picker tests
// in the §6.3 block above.

// =============================================================================================
// §4.4 — the DST gap/fold notes (review #16). The model pushes `shifted_forward`/`ambiguous_fold`
// into occ.notices and renders the resolved time, but nothing read the notice — A-3/A-4's
// "notice" had no visible half. Spec §4.4: "Sheet notes *Shifted forward 1 hour — this hour does
// not exist that day.*" / "Sheet notes *1:30 AM occurs twice that day; showing the first.*"
// =============================================================================================

const NY = { settings: { timezone: 'America/New_York' }, locale: 'en-US' };
const dstNote = (dialog) => findOne(dialog, 'ntcal-sheet-dst-note');
// 2027-03-14 skips 02:00→03:00 in New York; 2027-11-07 01:00–02:00 occurs twice.
const GAP_START = { ...TIMED_EVENT, start: '2027-03-14T02:30', end: '2027-03-14T03:30' };
const FOLD_START = { ...TIMED_EVENT, start: '2027-11-07T01:30', end: '2027-11-07T02:30' };

test('§4.4: a start in the spring-forward gap is noted with the exact shift (A-3)', () => {
  const { dialog } = openSheet(editSpec(GAP_START, { ...NY, occurrenceKey: 'e1@2027-03-14T02:30' }));
  const note = dstNote(dialog());
  assert.ok(note, 'the DST note is rendered under the time fields');
  assert.equal(note.textContent, 'Shifted forward 1 hour — this hour does not exist that day.');
  assert.notEqual(note.hidden, true, 'and it is visible');
});

test('§4.4: a start in the fall-back fold is noted as occurring twice (A-4)', () => {
  const { dialog } = openSheet(editSpec(FOLD_START, { ...NY, occurrenceKey: 'e1@2027-11-07T01:30' }));
  const note = dstNote(dialog());
  assert.ok(note, 'the DST note is rendered');
  assert.equal(note.textContent, '1:30 AM occurs twice that day; showing the first.');
  assert.notEqual(note.hidden, true, 'and it is visible');
});

test('§4.4: an ordinary start carries no visible note', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT, NY));
  const note = dstNote(dialog());
  assert.ok(!note || note.hidden === true, 'no note is shown for a time that exists exactly once');
});

test('§4.4: the note tracks the time fields live — into the gap and back out', () => {
  const { dialog } = openSheet(editSpec(TIMED_EVENT, NY));
  const note = dstNote(dialog());
  assert.ok(note, 'the note element exists');
  assert.equal(note.hidden, true, 'no note at the ordinary start');
  const date = control(dialog(), 'Start date');
  const time = control(dialog(), 'Start time');
  date.value = '2027-03-14';
  date.dispatchEvent({ type: 'change' });
  time.value = '02:30';
  time.dispatchEvent({ type: 'change' });
  assert.equal(note.textContent, 'Shifted forward 1 hour — this hour does not exist that day.',
    'retyping a start into the gap notes it');
  assert.notEqual(note.hidden, true, 'and the note is visible');
  time.value = '09:00';
  time.dispatchEvent({ type: 'change' });
  assert.equal(note.hidden, true, 'moving back out of the gap clears it');
});

test('§4.4: the all-day switch hides the note — a date has no ambiguous hour', () => {
  const { dialog } = openSheet(editSpec(GAP_START, NY));
  const note = dstNote(dialog());
  assert.ok(note && note.hidden !== true, 'the note shows while the event is timed');
  const allDay = control(dialog(), 'All day');
  allDay.checked = true;
  allDay.dispatchEvent({ type: 'change' });
  assert.equal(note.hidden, true, 'and hides with the switch');
});

test('§4.4: a task due time in a gap is noted too', () => {
  const { dialog } = openSheet(editSpec({ ...TASK, dueDate: '2027-03-14', dueTime: '02:30' }, NY));
  const note = dstNote(dialog());
  assert.ok(note, 'the DST note is rendered');
  assert.equal(note.textContent, 'Shifted forward 1 hour — this hour does not exist that day.');
});

test('§4.4: the note follows the document zone, not the display zone (device mode)', () => {
  // 02:30 on 2027-03-14 exists exactly once in London (UK DST starts 2027-03-28) but is skipped
  // in New York. The model resolves gaps in the document zone, so the note must follow it too.
  const { dialog } = openSheet(editSpec(GAP_START, { ...NY, zone: 'Europe/London' }));
  const note = dstNote(dialog());
  assert.ok(note && note.hidden !== true, 'the New York gap is noted even with the sheet zone on London');
});

test('§4.4: a create sheet never claims a hand-entered time was shifted — those are rejected inline', () => {
  // §4.4 draws two stories: a *generated* time in a gap is shifted and noted; a hand-entered one
  // is rejected on save (mutate.js) and never silently moved. The note belongs to the first.
  const { dialog } = openSheet({
    mode: 'new', categories: CATEGORIES, draft: { ...GAP_START, id: undefined }, ...NY,
  });
  const note = dstNote(dialog());
  assert.ok(!note || note.hidden === true, 'no shift note while creating');
});

// =============================================================================================
// §9.2 — the two missing design tokens (review #18). The spec's token table lists
// `--ntcal-on-accent` and `--ntcal-warning`, but tokens.css never defined them: the primary
// button hard-coded `color: #fff` (a dark host re-pointing `--nt-on-accent` changed nothing)
// and `.ntcal-warning` was cut off from the host's `--nt-warning`.
// =============================================================================================

test('§9.2: tokens.css defines --ntcal-on-accent and --ntcal-warning with host indirection', () => {
  const css = readFileSync(join(REPO, 'src/calloy/css/tokens.css'), 'utf8');
  assert.match(css, /--ntcal-on-accent:\s*var\(--nt-on-accent,\s*light-dark\(#ffffff,\s*#[0-9a-f]{6}\)\);/);
  assert.match(css, /--ntcal-warning:\s*var\(--nt-warning,\s*light-dark\(#8a5a00,\s*#[0-9a-f]{6}\)\);/);
});

test('§9.2: the primary button reads --ntcal-on-accent instead of hard-coding white', () => {
  const css = readFileSync(join(REPO, 'src/calloy/css/sheet.css'), 'utf8');
  const block = css.match(/\.ntcal-btn--primary\s*\{[^}]*\}/)?.[0];
  assert.ok(block, 'a .ntcal-btn--primary rule exists');
  assert.match(block, /color:\s*var\(--ntcal-on-accent/);
  assert.doesNotMatch(block, /color:\s*#fff\b/);
});

// --- §6.6 / plan T-12, T-13: the time-zone picker ------------------------------------------------

const ZONE_EVENT = { ...TIMED_EVENT, zone: 'America/New_York' };
const zonePageOf = (root) => findAll(root, 'ntcal-sheet-zonepage')[0];
const zoneSearchOf = (root) => findAll(root, 'ntcal-zone-search')[0];
const zoneLinkOf = (root) => findAll(root, 'ntcal-sheet-zone-link')[0];
const zoneLinkText = (link) => link.children?.[0]?.textContent ?? '';
const zoneVisibleList = (root) => findAll(root, 'ntcal-zone-list').find((l) => l.hidden !== true);
const zoneOptions = (root) => [...(zoneVisibleList(root)?.children ?? [])]
  .filter((n) => n.classList?.contains?.('ntcal-zone-opt'));
const zoneOption = (root, zone) => zoneOptions(root).find((o) => o.dataset?.zone === zone);
// fake-dom's `click()` fires only the element's OWN listeners and does not bubble — the chooser
// delegates from the list, so a tap on an option must be dispatched to bubble up to it.
const tapZoneOption = (opt) => opt.dispatchEvent({ type: 'click', target: opt });
const zoneHelperOf = (root) => findAll(root, 'ntcal-sheet-zone-helper')[0];

test('§6.6: the item sheet carries a zone link under the schedule and a hidden zone page', () => {
  const { sheet, dialog } = openSheet(editSpec(ZONE_EVENT, { displayZone: 'America/New_York' }));
  const root = dialog();
  const link = zoneLinkOf(root);
  assert.ok(link, 'the zone link exists');
  assert.equal(zoneLinkText(link), 'America/New_York', 'it shows the item\'s zone');
  assert.equal(link.getAttribute('aria-haspopup'), null, 'the link opens a page, not a popup');
  assert.equal(zoneHelperOf(root).hidden, true, 'the T-13 helper hides while the zones agree');
  assert.equal(zonePageOf(root).hidden, true, 'the zone page starts hidden');
});

test('§6.6: picking a zone on the item page keeps the wall clock and commits the new zone', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(ZONE_EVENT, { displayZone: 'America/New_York' }));
  const root = dialog();
  zoneLinkOf(root).click();
  assert.equal(zonePageOf(root).hidden, false, 'the page opened');
  assert.equal(findAll(root, 'ntcal-sheet-item')[0].hidden, true, 'the item page hides — it is not rebuilt');

  const search = zoneSearchOf(root);
  search.value = 'europe/berlin';
  search.dispatchEvent({ type: 'input' });
  const opts = zoneOptions(root);
  assert.ok(opts.length >= 1, 'the search found Berlin');
  assert.ok(opts.every((o) => o.dataset.zone.includes('Europe/Berlin')), 'and only Berlin matches');

  tapZoneOption(zoneOption(root, 'Europe/Berlin'));
  assert.equal(zonePageOf(root).hidden, true, 'picking returns to the item page');
  assert.equal(zoneLinkText(zoneLinkOf(root)), 'Europe/Berlin', 'the link shows the new zone');
  // O-4: the wall clock never moved — only the zone the civil times are read in.
  assert.equal(control(root, 'Start date').value, '2027-02-16');
  assert.equal(control(root, 'Start time').value, '09:00');
  assert.equal(control(root, 'End time').value, '10:15');

  // T-13: the zones now differ, so the helper projects the wall clock into the display zone.
  const helper = zoneHelperOf(root);
  assert.equal(helper.hidden, false, 'the helper shows');
  assert.match(helper.textContent, /^Shows as .+ in America\/New_York$/);

  saveButton(root).click();
  assert.equal(calls.save.length, 1, 'one save');
  assert.equal(calls.save[0].zone, 'Europe/Berlin', 'the save carries the picked zone');
  assert.equal(calls.save[0].start, '2027-02-16T09:00', 'with the unchanged wall clock');
});

test('§6.6: Back leaves the working zone untouched — no phantom diff on save', () => {
  const { sheet, calls, dialog } = openSheet(editSpec(ZONE_EVENT, { displayZone: 'America/New_York' }));
  const root = dialog();
  zoneLinkOf(root).click();
  const search = zoneSearchOf(root);
  search.value = 'Berlin';
  search.dispatchEvent({ type: 'input' });
  const back = findAll(root, 'ntcal-btn').find((b) => b.textContent === 'Back');
  back.click();
  assert.equal(zonePageOf(root).hidden, true, 'Back returns to the item page');
  assert.equal(zoneLinkText(zoneLinkOf(root)), 'America/New_York', 'the zone did not move');
  zoneLinkOf(root).click(); // re-open: the dismissed page must not keep the half-typed search
  assert.equal(zoneSearchOf(root).value, '', 'the page re-opens clean');
  assert.equal(zoneOption(root, 'America/New_York')?.getAttribute('aria-selected'), 'true', 'and re-seeded on the working zone');
  findAll(root, 'ntcal-btn').find((b) => b.textContent === 'Back').click();
  saveButton(root).click();
  assert.equal(calls.save[0].zone, 'America/New_York', 'the unchanged zone rides along, unmodified');
});

test('§6.6: the calendar-zone sheet commits { zone } alone, with live selection before Save', () => {
  const { sheet, calls, dialog } = openSheet({
    mode: 'zone',
    draft: { zone: 'America/New_York' },
    displayZone: 'America/New_York',
    categories: CATEGORIES,
    settings: { timezone: 'America/New_York', slotMinutes: 15 },
  });
  const root = dialog();
  const search = zoneSearchOf(root);
  assert.ok(search, 'the chooser is the whole body');
  search.value = 'Europe/Berlin';
  search.dispatchEvent({ type: 'input' });
  tapZoneOption(zoneOption(root, 'Europe/Berlin'));
  // Live selection: the dialog stays open (Save commits, Cancel abandons) and the Current row moves.
  assert.notEqual(findOne(root, 'ntcal-sheet'), null, 'the sheet is still open');
  const current = findAll(root, 'ntcal-zone-current')[0];
  assert.ok(current.children.some((n) => n.textContent === 'Europe/Berlin'), 'Current shows the pick');
  assert.equal(zoneOption(root, 'Europe/Berlin')?.getAttribute('aria-selected'), 'true', 'the option is selected');
  saveButton(root).click();
  assert.deepEqual(calls.save[0], { zone: 'Europe/Berlin' }, 'the save is the zone alone');
});

test('§6.6 fallback: without Intl.supportedValuesOf a typed valid zone is picked; an invalid one is not', () => {
  const real = Intl.supportedValuesOf;
  Intl.supportedValuesOf = undefined; // @simulat* a runtime without the zone list
  try {
    const { sheet, calls, dialog } = openSheet(editSpec(ZONE_EVENT, { displayZone: 'America/New_York' }));
    const root = dialog();
    zoneLinkOf(root).click();
    const list = findAll(root, 'ntcal-zone-list')[0];
    assert.equal(list.hidden, true, 'the list hides — there is nothing to list');
    const search = zoneSearchOf(root);
    search.value = 'Nowhere/Nowhere';
    search.keydown('Enter');
    assert.equal(zonePageOf(root).hidden, false, 'an unresolvable zone does not close the page');
    assert.equal(zoneLinkText(zoneLinkOf(root)), 'America/New_York', 'and changes nothing');
    search.value = 'Europe/Paris';
    search.keydown('Enter');
    assert.equal(zonePageOf(root).hidden, true, 'a valid typed zone is picked');
    assert.equal(zoneLinkText(zoneLinkOf(root)), 'Europe/Paris');
    assert.equal(calls.save.length, 0, 'nothing saved yet');
  } finally {
    Intl.supportedValuesOf = real;
  }
});

test('§6.6: a timed task carries the zone link with its helper; an all-day event hides it', () => {
  const task = openSheet(editSpec({ ...TASK, zone: 'America/New_York' }, { displayZone: 'Europe/Berlin' }));
  const root = task.dialog();
  assert.ok(zoneLinkOf(root), 'the task sheet has a zone link');
  const helper = zoneHelperOf(root);
  assert.equal(helper.hidden, false, 'the zones differ, so the helper projects the due time');
  assert.match(helper.textContent, /^Shows as .+ in Europe\/Berlin$/);

  const allDay = openSheet(editSpec({ ...ALL_DAY_EVENT, zone: 'America/New_York' }, { displayZone: 'Europe/Berlin' }));
  const root2 = allDay.dialog();
  assert.equal(findAll(root2, 'ntcal-sheet-zone-field')[0].hidden, true, 'an all-day event has no times, so no zone row');
});

// --- §6.2.2 quick create: minimal first, "More Details" reveals the rest -------------------------

/** True when `cls` is one of `node`'s ancestor classes (the fake DOM has no `closest`). */
const hasAncestorClass = (node, cls) => {
  for (let n = node?.parentNode; n; n = n.parentNode) {
    if (n.classList?.contains?.(cls)) return true;
  }
  return false;
};

test('§6.2.2: a create sheet opens minimal — title and schedule visible, details collapsed behind "More Details"', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();
  const toggle = findAll(root, 'ntcal-sheet-more')[0];
  const wrap = findAll(root, 'ntcal-sheet-details')[0];
  assert.ok(toggle, 'the "More Details" toggle exists');
  assert.ok(wrap, 'the details wrapper exists');
  assert.equal(toggle.tagName, 'BUTTON');
  assert.equal(toggle.textContent, 'More Details');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.getAttribute('aria-controls'), wrap.getAttribute('id'), 'aria-controls names the wrapper');
  assert.equal(wrap.hidden, true, 'the wrapper starts collapsed');

  // The minimal form: Title, the schedule (with the All-day switch) all live OUTSIDE the wrapper.
  assert.ok(!hasAncestorClass(control(root, 'Title'), 'ntcal-sheet-details'), 'Title is outside the wrapper');
  assert.ok(!hasAncestorClass(findOne(root, 'ntcal-sheet-schedule'), 'ntcal-sheet-details'), 'the schedule stays minimal');
  assert.ok(!hasAncestorClass(control(root, 'All day'), 'ntcal-sheet-details'), 'All day stays reachable without expanding');

  // The details: category/color, the zone row, repeat and description live INSIDE it.
  for (const [cls, what] of [
    ['ntcal-sheet-category', 'the Category select'],
    ['ntcal-color-trigger', 'the Color trigger'],
    ['ntcal-sheet-zone-field', 'the zone row'],
    ['ntcal-sheet-repeat', 'the repeat section'],
  ]) {
    assert.ok(findAll(wrap, cls).length > 0, `${what} is inside the collapsed wrapper`);
  }
  assert.ok(hasAncestorClass(control(root, 'Description'), 'ntcal-sheet-details'), 'the Description is inside the wrapper');
});

test('§6.2.2: expanding reveals the details without rebuilding — typed values survive collapsing and save', () => {
  const { sheet, calls, dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();
  const toggle = findAll(root, 'ntcal-sheet-more')[0];
  const wrap = findAll(root, 'ntcal-sheet-details')[0];

  toggle.click();
  assert.equal(wrap.hidden, false, 'the wrapper shows');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.textContent, 'Fewer details');

  const desc = control(root, 'Description');
  const category = control(root, 'Category');
  desc.value = 'Room 101';
  category.value = 'c1';
  category.dispatchEvent({ type: 'change' });

  toggle.click();
  assert.equal(wrap.hidden, true, 'collapsing hides it again');
  assert.equal(control(root, 'Description'), desc, 'the same node — nothing was rebuilt');
  assert.equal(desc.value, 'Room 101', 'and its value survived');
  assert.equal(category.value, 'c1');

  saveButton(root).click();
  assert.equal(calls.save.length, 1, 'one save');
  assert.equal(calls.save[0].description, 'Room 101', 'collapsed fields still save');
  assert.equal(calls.save[0].categoryId, 'c1');
});

test('§6.2.2: a failed save reveals the hidden control and focuses it', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED), {
    onSave: () => ({ ok: false, errors: [{ field: 'recurrence', message: 'Repeat settings do not work.' }] }),
  });
  const root = dialog();
  const wrap = findAll(root, 'ntcal-sheet-details')[0];
  assert.equal(wrap.hidden, true, 'still collapsed before the save');

  saveButton(root).click();
  assert.equal(wrap.hidden, false, 'the failed save revealed the wrapper');
  const toggle = findAll(root, 'ntcal-sheet-more')[0];
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.textContent, 'Fewer details');
  const freq = control(root, 'Repeats');
  assert.ok(freq, 'the repeat select is there');
  assert.equal(getActiveElement(), freq, 'focus moved to the revealed control');
  assert.equal(freq.getAttribute('aria-invalid'), 'true', 'and it carries the invalid mark');
});

test('§6.2.2: an edit sheet has no quick-create collapse — every field sits as it always did', () => {
  const { sheet, dialog } = openSheet(editSpec(TIMED_EVENT));
  const root = dialog();
  assert.equal(findAll(root, 'ntcal-sheet-more').length, 0, 'no "More Details" toggle on an edit');
  assert.equal(findAll(root, 'ntcal-sheet-details').length, 0, 'no details wrapper on an edit');
  assert.ok(!hasAncestorClass(control(root, 'Category'), 'ntcal-sheet-details'));
  assert.ok(!hasAncestorClass(control(root, 'Description'), 'ntcal-sheet-details'));
});

test('§6.2.2: a kind switch keeps the expanded state; the task Done row joins the collapsed details', () => {
  const { sheet, dialog } = openSheet(createSpec(NEW_TIMED));
  const root = dialog();
  findAll(root, 'ntcal-sheet-more')[0].click(); // expand first
  pickKind(root, 'task'); // …then switch kind, which rebuilds the body
  const wrap = findAll(root, 'ntcal-sheet-details')[0];
  assert.equal(wrap.hidden, false, 'the expansion survived the kind switch');
  assert.ok(hasAncestorClass(control(root, 'Done'), 'ntcal-sheet-details'), 'the Done row collapses with the rest');
  assert.ok(!hasAncestorClass(control(root, 'Due date'), 'ntcal-sheet-details'), 'the due date stays minimal');
});

test('§6.2.2: reopening the sheet resets to collapsed', () => {
  const spec = createSpec(NEW_TIMED);
  const { sheet, dialog } = openSheet(spec);
  findAll(dialog(), 'ntcal-sheet-more')[0].click();
  sheet.closeNow();
  sheet.open(spec);
  const root = dialog();
  const wrap = findAll(root, 'ntcal-sheet-details')[0];
  assert.equal(wrap.hidden, true, 'a fresh open collapses again');
  assert.equal(findAll(root, 'ntcal-sheet-more')[0].textContent, 'More Details');
});

});

describe("editor-resize", async () => {
/**
 * editor-resize.test.js — §6.2.1 responsive editor integration: the calendar's single
 * ResizeObserver tells an open sheet when the component crosses the editor's 600px breakpoint,
 * independently of the 760px view breakpoint, and the sheet moves its action row without a
 * rebuild — the draft, focus and the one Save/Cancel/Delete set all survive.
 *
 * Fake DOM: widths are set by hand (host for the view breakpoint, the `.ntcal` root for the
 * editor — the element sheet.remeasure() measures) and the observer is fired by hand. The
 * real-browser round trip, with real layout and real focus, is scripts/smoke-browser.mjs check 18.
 */


globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* the test already destroyed it */ }
  }
  resetFocus();
});

/** A calendar on a hand-fired ResizeObserver; `resize(w)` sets host + root width and fires it. */
function mountAt(width) {
  const observers = [];
  class RO {
    constructor(cb) { this.cb = cb; this.live = true; observers.push(this); }
    observe() {}
    disconnect() { this.live = false; }
  }
  const host = fakeDocument.createElement('div');
  host.clientWidth = width;
  const commits = [];
  const cal = createCalendar(host, {
    data: fixtureText('semester-2027'),
    zone: 'America/New_York',
    date: '2027-02-16',
    view: 'week',
    ResizeObserver: RO,
    onCommit: (payload) => { commits.push(payload.doc); },
  });
  mounted.push(cal);
  const root = findOne(host, 'ntcal');
  root.clientWidth = width; // the fake DOM has no layout: the root is as wide as the host
  const resize = (w) => {
    host.clientWidth = w;
    root.clientWidth = w;
    observers[0].cb([]); // fired even after disconnect, like a notification that was queued
  };
  return { host, root, cal, commits, observers, resize };
}

const dialogOf = (host) => findOne(host, 'ntcal-sheet');
const isCompact = (host) => dialogOf(host).classList.contains('ntcal-sheet--compact');
const buttons = (host, cls) => findAll(host, cls).filter((n) => n.tagName === 'BUTTON');
const isInside = (node, ancestor) => {
  for (let n = node; n; n = n.parentNode) if (n === ancestor) return true;
  return false;
};

function titleInput(host) {
  const label = findAll(dialogOf(host), 'ntcal-field-label').find((l) => l.textContent === 'Title');
  assert.ok(label, 'the sheet has a Title field');
  return label.parentNode.children.find((c) => c !== label);
}

/** Exactly one Save, one Cancel and one Delete exist, wherever the layout put them. */
function assertOneOfEach(host, when) {
  assert.equal(buttons(host, 'ntcal-sheet-save').length, 1, `${when}: one Save`);
  assert.equal(buttons(host, 'ntcal-sheet-cancel').length, 1, `${when}: one Cancel`);
  assert.equal(buttons(host, 'ntcal-sheet-delete').length, 1, `${when}: one Delete`);
}

test('§6.2.1: 700 → 500 → 700 host width relays out the open editor without losing the edit', async () => {
  const { host, cal, commits, resize } = mountAt(700);
  assert.equal(cal.isNarrow(), true, '700px is below the 760px view breakpoint');
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const dialog = dialogOf(host);
  assert.equal(isCompact(host), false, 'a 700px editor is the wide (centred) layout');
  assertOneOfEach(host, 'wide at 700px');

  const title = titleInput(host);
  title.value = 'Study group (edited)';
  title.focus();
  assert.equal(cal.getView().view, 'week');

  resize(500);
  assert.equal(dialogOf(host), dialog, 'the same dialog node — the form was not rebuilt');
  assert.equal(isCompact(host), true, 'below 600px the editor is the compact full-screen layout');
  assert.ok(findOne(host, 'ntcal-sheet-layer').classList.contains('ntcal-sheet-layer--compact'));
  assert.equal(titleInput(host), title, 'the same Title input');
  assert.equal(title.value, 'Study group (edited)', 'the unsaved edit survives');
  assert.equal(getActiveElement(), title, 'focus stays in the Title input');
  assert.equal(cal.isNarrow(), true, 'the view breakpoint did not move');
  assertOneOfEach(host, 'compact at 500px');
  const header = findOne(dialog, 'ntcal-sheet-header');
  assert.ok(isInside(buttons(host, 'ntcal-sheet-save')[0], header), 'Save is in the top bar');
  assert.ok(isInside(buttons(host, 'ntcal-sheet-cancel')[0], header), 'Cancel is in the top bar');
  assert.ok(isInside(buttons(host, 'ntcal-sheet-delete')[0], findOne(dialog, 'ntcal-sheet-body')),
    'Delete is in the scrollable body');

  resize(700);
  assert.equal(dialogOf(host), dialog, 'still the same dialog node');
  assert.equal(isCompact(host), false, 'back to wide at 700px');
  assert.equal(title.value, 'Study group (edited)');
  assert.equal(getActiveElement(), title, 'focus still in the Title input');
  assertOneOfEach(host, 'wide again at 700px');
  const kids = dialog.children.filter((n) => n.nodeType === 1);
  assert.ok(kids[kids.length - 1].classList.contains('ntcal-sheet-footer'), 'the action row is the last element again');

  buttons(host, 'ntcal-sheet-save')[0].click();
  await Promise.resolve(); // §8.3: commits are coalesced into one microtask
  assert.equal(commits.length, 1, 'one Save is one commit — no duplicated handler');
  assert.ok(commits[0].includes('Study group (edited)'), 'the edit made before the round trip is what was saved');
  assert.equal(findOne(host, 'ntcal-sheet-layer').hidden, true, 'the sheet closed');
});

test('§6.2.1: a focused Save keeps focus through the flip into and out of compact', () => {
  const { host, cal, resize } = mountAt(700);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  buttons(host, 'ntcal-sheet-save')[0].focus();
  resize(500);
  assert.equal(isCompact(host), true, 'the flip happened');
  assert.ok(getActiveElement()?.classList.contains('ntcal-sheet-save'), 'Save is focused in the top bar');
  resize(700);
  assert.equal(isCompact(host), false, 'and flipped back');
  assert.ok(getActiveElement()?.classList.contains('ntcal-sheet-save'), 'Save is focused in the footer');
  assertOneOfEach(host, 'after the round trip');
});

test('§6.2.1: crossing only 760 re-renders the view but leaves the editor alone', () => {
  const { host, cal, resize } = mountAt(900);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const dialog = dialogOf(host);
  const title = titleInput(host);
  title.value = 'kept';
  resize(700);
  assert.equal(cal.isNarrow(), true, 'the view went narrow');
  assert.ok(findOne(host, 'ntcal').classList.contains('ntcal--narrow'));
  assert.equal(dialogOf(host), dialog, 'the sheet survived the view re-render');
  assert.equal(isCompact(host), false, '700px is still a wide editor');
  assert.equal(title.value, 'kept');
});

test('§6.2.1: crossing both breakpoints at once relays out the view and the editor', () => {
  const { host, cal, resize } = mountAt(1000);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  const title = titleInput(host);
  title.value = 'kept';
  resize(400);
  assert.equal(cal.isNarrow(), true);
  assert.equal(isCompact(host), true);
  assert.equal(title.value, 'kept');
  assertOneOfEach(host, 'compact at 400px');
  resize(1000);
  assert.equal(cal.isNarrow(), false);
  assert.equal(isCompact(host), false);
  assert.equal(title.value, 'kept');
  assertOneOfEach(host, 'wide at 1000px');
});

test('§6.2.1: a zero width (hidden host) leaves an open compact editor as it is', () => {
  const { host, cal, resize } = mountAt(500);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  assert.equal(isCompact(host), true, 'opened compact at 500px');
  const header = findOne(dialogOf(host), 'ntcal-sheet-header');
  resize(0); // display:none — "not measured", not wide
  assert.equal(isCompact(host), true, 'hiding the host does not flip the editor to wide');
  assert.ok(isInside(buttons(host, 'ntcal-sheet-save')[0], header), 'Save stayed in the top bar');
  resize(520);
  assert.equal(isCompact(host), true, 'shown again in the same band: still compact');
  assertOneOfEach(host, 'after hide/show');
  resize(0);
  resize(800); // shown again in the other band: a real crossing still reaches the editor
  assert.equal(isCompact(host), false, 'shown again at 800px: wide');
});

test('§6.2.1: a crossing with no sheet open is harmless, and the next open measures itself', () => {
  const { host, cal, resize } = mountAt(700);
  resize(500);
  resize(700);
  resize(500);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  assert.equal(isCompact(host), true, 'opened at 500px: compact from the start');
  assertOneOfEach(host, 'opened compact');
});

test('§6.2.1: after destroy a late observer notification does nothing', () => {
  const { host, cal, observers, resize } = mountAt(700);
  cal.openSheet({ kind: 'occurrence', id: 'e_study' });
  cal.destroy();
  assert.equal(observers.length, 1, 'one observer for the instance');
  assert.equal(observers[0].live, false, 'destroy disconnected it');
  assert.doesNotThrow(() => resize(500), 'a queued notification after destroy is ignored');
  assert.equal(host.children.length, 0, 'nothing was re-attached to the host');
});

});


describe("sheet-recurrence-v3", async () => {
/**
 * sheet-recurrence-v3.test.js — the sheet's repeat controls on v3 rules.
 *
 * The form must read back exactly the rule it opened with, so a save that leaves the repeat
 * controls alone stores the rule unchanged. Each end has its own field, numbers are never
 * clamped, and each error lands on the control that holds the value.
 *
 * Fake DOM only. These are structural checks, not proof of real browser behavior.
 */

globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');
const { createSheet } = await import('../../src/calloy/sheet.js');
const { applyDraft } = await import('../../src/calloy/mutate.js');
const { normalize } = await import('../../src/calloy/doc.js');

describe('sheet: v3 repeat rules', async () => {
const ZONE = 'America/New_York';

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
});

function elements(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (child.nodeType !== 1) continue;
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

const buttons = (root) => elements(root).filter((n) => n.tagName === 'BUTTON');
const saveButton = (root) => buttons(root).find((b) => b.textContent === 'Save');
const messages = (root) => findAll(findOne(root, 'ntcal-sheet-errors'), 'ntcal-error').map((n) => n.textContent);
const radios = (root) => elements(root).filter((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'radio');

/** The control in the field row whose label reads `text`. */
function control(root, text) {
  const label = findAll(root, 'ntcal-field-label').find((l) => l.textContent === text);
  assert.ok(label, `a field labelled "${text}" exists`);
  return label.parentNode.children.find((c) => c !== label);
}

const rowHidden = (root, text) => control(root, text).parentNode.hidden === true;
const dayChips = (root) => elements(findAll(root, 'ntcal-sheet-days')[0]).filter((n) => n.tagName === 'INPUT');
const checkedDays = (root) => dayChips(root).filter((c) => c.checked).map((c) => c.dataset.day);
const optionValues = (select) => select.children.map((o) => o.getAttribute('value'));

/** Change a select the way a browser reports it. */
function choose(select, value) {
  select.value = value;
  select.dispatchEvent({ type: 'change' });
}

function pickScope(root, value) {
  const radio = radios(root).find((r) => r.getAttribute('value') === value);
  assert.ok(radio, `a "${value}" scope radio is rendered`);
  radio.checked = true;
  radio.dispatchEvent({ type: 'change' });
}

function openSheet(spec, onSave) {
  const layer = fakeDocument.createElement('div');
  const saves = [];
  const sheet = createSheet(layer, {
    onSave: (draft, state) => { saves.push({ draft, state }); return onSave ? onSave(draft, state) : { ok: true }; },
    onDelete: () => ({ ok: true }),
    onRevert: () => ({ ok: true }),
  });
  sheet.open(spec);
  return { sheet, saves, root: () => findOne(layer, 'ntcal-sheet') };
}

/** onSave backed by the real series save, so the errors are exactly what mutate.js emits. */
const validating = (draft) => {
  const { errors, warnings } = applyDraft(docWith(), draft, { zone: ZONE, locale: 'en-US' });
  return errors.length ? { ok: false, errors, warnings } : { ok: true };
};

const event = (recurrence, over = {}) => ({
  kind: 'event', id: 'e1', title: 'Seminar', description: '', categoryId: null, color: null,
  allDay: false, start: '2027-02-15T09:00', end: '2027-02-15T10:00', zone: ZONE, recurrence, ...over,
});
const editSpec = (draft, extra = {}) => ({ mode: 'edit', categories: [], draft: { ...draft }, ...extra });

// --- a title-only edit through the real calendar keeps the rule byte-identical ---------------------

const SERIES = [
  ['a daily rule with weekdays, a week start and a count',
    { freq: 'daily', interval: 2, byDay: ['MO', 'WE', 'FR'], wkst: 'SU', count: 40 }],
  ['a daily rule ending at an exact UTC second', { freq: 'daily', interval: 1, byDay: ['TU', 'TH'], until: '2031-06-01T13:59:59Z' }],
  ['a weekly rule with no end', { freq: 'weekly', interval: 3, byDay: ['MO', 'FR'], wkst: 'SU' }],
  ['a weekly rule far past the term', { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2040-12-31' }],
];

for (const [name, rule] of SERIES) {
  test(`title-only "All occurrences" save keeps ${name} byte-identical`, async () => {
    const raw = docWith({
      settings: { timezone: ZONE, firstDayOfWeek: 1, termStart: '2027-01-18', termEnd: '2027-05-07' },
      events: [timedEvent({ id: 'e_s', title: 'Seminar', start: '2027-02-15T09:00', end: '2027-02-15T10:00', recurrence: rule })],
    });
    const stored = normalize(raw, [], { zone: ZONE }).events[0].recurrence;
    const host = fakeDocument.createElement('div');
    const commits = [];
    const cal = createCalendar(host, { data: JSON.stringify(raw), zone: ZONE, date: '2027-02-15', onCommit: (p) => commits.push(p.doc) });
    mounted.push(cal);

    const chip = findAll(host, 'ntcal-chip').find((c) => /Seminar/.test(c.getAttribute('aria-label')));
    assert.ok(chip, 'the series shows on Feb 15');
    chip.click();
    const root = findOne(host, 'ntcal-sheet');
    pickScope(root, 'series');
    control(root, 'Title').value = 'Seminar (moved room)';
    saveButton(root).click();
    await Promise.resolve();

    assert.equal(findOne(host, 'ntcal-sheet'), null, 'the save closes the sheet');
    assert.equal(commits.length, 1);
    const saved = JSON.parse(commits[0]).events[0];
    assert.equal(saved.title, 'Seminar (moved room)');
    assert.equal(JSON.stringify(saved.recurrence), JSON.stringify(stored), 'the rule is exactly as stored');
  });
}

test('an untouched sheet is clean, and an unrelated edit does not report the rule as changed', () => {
  for (const [, rule] of SERIES) {
    const { sheet, saves, root } = openSheet(editSpec(event(rule)));
    assert.equal(sheet.isDirty(), false, `${JSON.stringify(rule)} reads back unchanged`);
    control(root(), 'Title').value = 'Renamed';
    saveButton(root()).click();
    assert.deepEqual(saves[0].draft.recurrence, rule, 'the draft carries the rule as it opened');
    assert.ok(!saves[0].state.changed.includes('recurrence'), 'and the rule is not among the changed fields');
  }
});

// --- the controls show every part of the rule ------------------------------------------------------

test('a daily rule shows its weekday filter, keeps a hidden week start, and shows its count', () => {
  const { root } = openSheet(editSpec(event(SERIES[0][1])));
  const r = root();
  assert.equal(control(r, 'Repeats').value, 'daily');
  assert.equal(control(r, 'Every').value, '2');
  const days = findAll(r, 'ntcal-sheet-days')[0];
  assert.equal(days.hidden, false, 'a daily rule shows the weekday chips');
  assert.equal(days.getAttribute('aria-label'), 'Only on');
  assert.deepEqual(checkedDays(r).sort(), ['FR', 'MO', 'WE']);
  assert.equal(rowHidden(r, 'Week starts on'), true, 'the week start is a weekly control');
  assert.equal(control(r, 'Week starts on').value, 'SU', 'but its value is kept');
  assert.equal(control(r, 'Ends').value, 'count');
  assert.equal(control(r, 'Occurrences').value, '40');
  assert.equal(rowHidden(r, 'Occurrences'), false);
  assert.equal(rowHidden(r, 'Until'), true);
  assert.equal(rowHidden(r, 'Until (UTC)'), true);
});

test('an exact UTC end sits in a text field with its seconds, never in a date input', () => {
  const { root, saves } = openSheet(editSpec(event(SERIES[1][1])));
  const r = root();
  assert.equal(control(r, 'Ends').value, 'instant');
  const exact = control(r, 'Until (UTC)');
  assert.equal(exact.getAttribute('type'), 'text', 'a date input would blank it');
  assert.equal(exact.value, '2031-06-01T13:59:59Z');
  assert.equal(rowHidden(r, 'Until (UTC)'), false);
  assert.equal(control(r, 'Until').value, '', 'the date input is not fed a timestamp');
  saveButton(r).click();
  assert.equal(saves[0].draft.recurrence.until, '2031-06-01T13:59:59Z');
});

test('the exact-time end is offered on a timed item, not on an all-day one', () => {
  const timed = openSheet(editSpec(event(null))).root();
  assert.ok(optionValues(control(timed, 'Ends')).includes('instant'));
  const allDay = openSheet(editSpec(event(null, { allDay: true, start: '2027-02-15', end: '2027-02-15' }))).root();
  assert.deepEqual(optionValues(control(allDay, 'Ends')), ['never', 'date', 'count']);
  const dateTask = openSheet(editSpec({ kind: 'task', id: 't1', title: 'Read', dueDate: '2027-02-15', dueTime: null, recurrence: null })).root();
  assert.deepEqual(optionValues(control(dateTask, 'Ends')), ['never', 'date', 'count']);
});

// --- only the chosen end is read --------------------------------------------------------------------

test('switching the end reads only the chosen field; a count never rides along with a date', () => {
  const { root, saves } = openSheet(editSpec(event({ freq: 'weekly', interval: 1, byDay: ['MO'], count: 10 })));
  const r = root();
  choose(control(r, 'Ends'), 'date');
  assert.equal(rowHidden(r, 'Until'), false);
  assert.equal(rowHidden(r, 'Occurrences'), true);
  control(r, 'Until').value = '2027-04-26';
  saveButton(r).click();
  assert.deepEqual(saves[0].draft.recurrence, { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-04-26' });

  const back = openSheet(editSpec(event({ freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-04-26' })));
  choose(control(back.root(), 'Ends'), 'count');
  control(back.root(), 'Occurrences').value = '12';
  saveButton(back.root()).click();
  assert.deepEqual(back.saves[0].draft.recurrence, { freq: 'weekly', interval: 1, byDay: ['MO'], count: 12 });

  const never = openSheet(editSpec(event({ freq: 'daily', interval: 1, until: '2027-04-26' })));
  choose(control(never.root(), 'Ends'), 'never');
  saveButton(never.root()).click();
  assert.deepEqual(never.saves[0].draft.recurrence, { freq: 'daily', interval: 1 });
});

test('a daily rule with no days picked repeats every day; a weekly rule always names its days', () => {
  const { root, saves } = openSheet(editSpec(event({ freq: 'weekly', interval: 1, byDay: ['MO', 'TH'] })));
  const r = root();
  choose(control(r, 'Repeats'), 'daily');
  assert.equal(findAll(r, 'ntcal-sheet-days')[0].getAttribute('aria-label'), 'Only on');
  for (const chip of dayChips(r)) chip.checked = false;
  saveButton(r).click();
  assert.deepEqual(saves[0].draft.recurrence, { freq: 'daily', interval: 1 }, 'no byDay: every day');

  const weekly = openSheet(editSpec(event({ freq: 'daily', interval: 1 })));
  const w = weekly.root();
  choose(control(w, 'Repeats'), 'weekly');
  assert.equal(findAll(w, 'ntcal-sheet-days')[0].getAttribute('aria-label'), 'Repeat on');
  assert.equal(rowHidden(w, 'Week starts on'), false, 'a weekly rule shows its week start');
  dayChips(w).find((c) => c.dataset.day === 'SU').checked = true;
  dayChips(w).find((c) => c.dataset.day === 'MO').checked = true;
  choose(control(w, 'Week starts on'), 'SU');
  saveButton(w).click();
  assert.deepEqual(weekly.saves[0].draft.recurrence, { freq: 'weekly', interval: 1, byDay: ['MO', 'SU'], wkst: 'SU' },
    'weekdays in rule order, and the week start once it is not Monday');
});

test('"Does not repeat" removes the rule, and a task gets its Done box back', () => {
  const draft = { kind: 'task', id: 't1', title: 'Quiz', description: '', categoryId: null, color: null, dueDate: '2027-02-18', dueTime: '21:00', zone: ZONE, done: false, recurrence: { freq: 'weekly', interval: 1, byDay: ['TH'], count: 12 } };
  const { root, saves } = openSheet(editSpec(draft));
  const r = root();
  assert.equal(rowHidden(r, 'Done'), true, 'a repeating task tracks completion per occurrence');
  choose(control(r, 'Repeats'), '');
  assert.equal(rowHidden(r, 'Done'), false);
  assert.equal(rowHidden(r, 'Ends'), true);
  saveButton(r).click();
  assert.equal(saves[0].draft.recurrence, null);
});

// --- numbers are never clamped; errors land on their control ---------------------------------------

test('an interval past the old cap of 30 saves as typed', () => {
  const { root, saves } = openSheet(editSpec(event({ freq: 'daily', interval: 1 })), validating);
  control(root(), 'Every').value = '45';
  saveButton(root()).click();
  assert.equal(saves[0].draft.recurrence.interval, 45);
  assert.equal(root(), null, 'the save went through');
});

const FOCUS_CASES = [
  ['an interval of 0', (r) => { control(r, 'Every').value = '0'; }, 'Every', 'The repeat interval must be from 1 to 2147483647.'],
  ['a fractional interval', (r) => { control(r, 'Every').value = '1.5'; }, 'Every', 'The repeat interval must be a whole number.'],
  ['an interval that is not a number', (r) => { control(r, 'Every').value = 'two'; }, 'Every', 'The repeat interval must be a number.'],
  ['a count of 0', (r) => { choose(control(r, 'Ends'), 'count'); control(r, 'Occurrences').value = '0'; }, 'Occurrences', 'The repeat count must be from 1 to 2147483647.'],
  ['a blank end date', (r) => { choose(control(r, 'Ends'), 'date'); }, 'Until', 'Choose a date.'],
  ['an exact time cut off before the first start', (r) => {
    choose(control(r, 'Ends'), 'instant');
    control(r, 'Until (UTC)').value = '2027-02-15T13:59:59Z'; // 08:59:59 in New York
  }, 'Until (UTC)', 'The repeats end before the first one starts.'],
];

for (const [name, edit, label, message] of FOCUS_CASES) {
  test(`${name} is refused unclamped, and focus lands on ${label}`, () => {
    const { root, saves } = openSheet(editSpec(event({ freq: 'daily', interval: 1 })), validating);
    edit(root());
    resetFocus();
    saveButton(root()).click();
    const r = root();
    assert.ok(r, 'the sheet stays open');
    assert.deepEqual(messages(r), [message]);
    assert.equal(getActiveElement(), control(r, label));
    assert.equal(control(r, label).getAttribute('aria-invalid'), 'true');
    assert.notEqual(saves[0].draft.recurrence.interval, 30, 'nothing was clamped');
  });
}

test('a weekly rule with no day picked focuses the first weekday chip', () => {
  const { root } = openSheet(editSpec(event({ freq: 'weekly', interval: 1, byDay: ['MO'] })), validating);
  for (const chip of dayChips(root())) chip.checked = false;
  resetFocus();
  saveButton(root()).click();
  assert.deepEqual(messages(root()), ['Choose at least one day of the week.']);
  assert.equal(getActiveElement(), dayChips(root())[0]);
});

test('a week-start error focuses the Week starts on control', () => {
  const { root } = openSheet(editSpec(event({ freq: 'weekly', interval: 2, byDay: ['MO'] })),
    () => ({ ok: false, errors: [{ field: 'recurrence.wkst', message: 'Fix this.' }] }));
  resetFocus();
  saveButton(root()).click();
  assert.equal(getActiveElement(), control(root(), 'Week starts on'));
});

// --- scope switching keeps the controls' values ------------------------------------------------------

test('"This occurrence" hides every repeat control; "All occurrences" brings them back unchanged', () => {
  const rule = { freq: 'daily', interval: 2, byDay: ['MO', 'WE'], count: 9 };
  const { root } = openSheet(editSpec(event(rule), { occurrenceKey: '2027-02-17T09:00', scope: 'occurrence' }));
  const r = root();
  assert.equal(findOne(r, 'ntcal-sheet-repeat').hidden, true);
  pickScope(r, 'series');
  assert.equal(findOne(r, 'ntcal-sheet-repeat').hidden, false);
  control(r, 'Occurrences').value = '11';
  pickScope(r, 'occurrence');
  pickScope(r, 'series');
  assert.equal(control(r, 'Occurrences').value, '11', 'the unsaved count survived');
  assert.deepEqual(checkedDays(r).sort(), ['MO', 'WE']);
  assert.equal(rowHidden(r, 'Occurrences'), false);
});

test('a timed task keeps its count and exact end through the sheet', () => {
  const rule = { freq: 'weekly', interval: 1, byDay: ['TH'], until: '2027-04-30T01:00:00Z' };
  const task = timedTask({ id: 't_q', title: 'Quiz', dueDate: '2027-02-18', dueTime: '21:00', recurrence: rule });
  const draft = { kind: 'task', id: 't_q', title: 'Quiz', description: '', categoryId: null, color: null, dueDate: '2027-02-18', dueTime: '21:00', zone: ZONE, done: false, recurrence: rule };
  const { root, saves } = openSheet(editSpec(draft));
  assert.equal(control(root(), 'Until (UTC)').value, '2027-04-30T01:00:00Z');
  saveButton(root()).click();
  assert.deepEqual(saves[0].draft.recurrence, rule);
  assert.equal(task.recurrence.localDue, '2027-02-18T21:00', 'the helper built a timed series');
});

test('monthly and yearly controls build rules and preserve complex imported selectors on unrelated edits', () => {
  const setSelect = (node, value) => { node.value = value; node.dispatchEvent({ type: 'change' }); };
  const { root, saves } = openSheet(editSpec(event(null)));
  const r = root();
  setSelect(control(r, 'Repeats'), 'monthly');
  setSelect(control(r, 'Pattern'), 'nth');
  setSelect(findOne(r, 'ntcal-sheet-nth').children[0], '2');
  setSelect(findOne(r, 'ntcal-sheet-nth').children[1], 'TU');
  saveButton(r).click();
  assert.deepEqual(saves[0].draft.recurrence, { freq: 'monthly', interval: 1, byDay: ['2TU'] });

  // Yearly with month + day of month.
  const y = openSheet(editSpec(event({ freq: 'yearly', interval: 1, byMonth: [11], byMonthDay: [25] })));
  assert.equal(control(y.root(), 'Month').value, '11');
  assert.equal(control(y.root(), 'Day of month').value, '25');
  saveButton(y.root()).click();
  assert.deepEqual(y.saves[0].draft.recurrence, { freq: 'yearly', interval: 1, byMonth: [11], byMonthDay: [25] });

  // Complex imported rule (multiple byMonthDay values) survives a title-only edit untouched.
  const complexRule = { freq: 'monthly', interval: 1, byMonthDay: [1, 15] };
  const c = openSheet(editSpec(event(complexRule)));
  control(c.root(), 'Title').value = 'Payday';
  saveButton(c.root()).click();
  assert.deepEqual(c.saves[0].draft.recurrence, complexRule);

  // Yearly BYDAY without BYMONTH survives a title-only edit without injecting the anchor month.
  const yearlyNoMonth = { freq: 'yearly', interval: 1, byDay: ['1MO'] };
  const ynm = openSheet(editSpec({ ...event(yearlyNoMonth), start: '2027-03-01T09:00', end: '2027-03-01T10:00' }));
  control(ynm.root(), 'Title').value = 'First Monday of year';
  saveButton(ynm.root()).click();
  assert.deepEqual(ynm.saves[0].draft.recurrence, yearlyNoMonth);
});

test('Advanced section reveals Week starts on and Extra dates (RDATE) add/remove controls', () => {
  const setSelect = (node, value) => { node.value = value; node.dispatchEvent({ type: 'change' }); };
  const { root, saves } = openSheet(editSpec(event({ freq: 'weekly', interval: 2, byDay: ['MO'] })));
  const r = root();
  const toggle = findOne(r, 'ntcal-sheet-advanced-toggle');
  const body = findOne(r, 'ntcal-sheet-advanced-body');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(body.hidden, true);
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(body.hidden, false);

  setSelect(control(r, 'Week starts on'), 'SU');
  const rdateInput = findOne(r, 'ntcal-sheet-rdate-controls').children[0];
  const rdateAdd = findOne(r, 'ntcal-sheet-rdate-add');
  rdateInput.value = '2027-03-10';
  rdateAdd.click();
  rdateInput.value = '2027-03-04';
  rdateAdd.click();
  saveButton(r).click();
  assert.equal(saves[0].draft.recurrence.wkst, 'SU');
  assert.deepEqual(saves[0].draft.rdates, ['2027-03-04', '2027-03-10']);

  // Reopening with rdates starts Advanced open and lets the user remove all dates (emitting rdates: []).
  const ed = openSheet(editSpec({ ...event({ freq: 'weekly', interval: 1, byDay: ['MO'] }), rdates: ['2027-03-04', '2027-03-10'] }));
  assert.equal(findOne(ed.root(), 'ntcal-sheet-advanced-body').hidden, false);
  findAll(ed.root(), 'ntcal-sheet-rdate-remove')[0].click();
  findAll(ed.root(), 'ntcal-sheet-rdate-remove')[0].click();
  saveButton(ed.root()).click();
  assert.deepEqual(ed.saves[0].draft.rdates, []);
});

test('opening an RDATE-only occurrence opens in occurrence scope with its override title', () => {
  const doc = {
    format: 'CALloy',
    version: 3,
    settings: { timezone: 'UTC', firstDayOfWeek: 1 },
    categories: [],
    events: [{
      id: 'e_r', title: 'Master', start: '2027-01-15T09:00:00Z', end: '2027-01-15T10:00:00Z',
      zone: 'UTC', allDay: false, recurrence: null, rdates: ['2027-01-16T09:00'],
      exdates: [], overrides: { '2027-01-16T09:00': { title: 'Moved extra' } },
    }],
    tasks: [],
  };
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, {
    data: JSON.stringify(doc),
    zone: 'UTC',
    date: '2027-01-15',
    view: 'week',
  });
  try {
    cal.openSheet({ kind: 'occurrence', key: 'e_r@2027-01-16T09:00' });
    const sheet = findOne(host, 'ntcal-sheet');
    assert.equal(control(sheet, 'Title').value, 'Moved extra');
    assert.ok(findOne(sheet, 'ntcal-sheet-scope'), 'occurrence scope chooser is rendered');
  } finally {
    cal.destroy();
  }
});

test('metadata fields edit Location, URL, Status, Availability, Reminders, and show read-only Organizer/Attendees', () => {
  const { root, saves } = openSheet(editSpec({
    ...event(null),
    ics: {
      uid: 'meta-1',
      organizer: { email: 'alice@example.com', name: 'Alice' },
      attendees: [{ email: 'bob@example.com', name: 'Bob', partstat: 'ACCEPTED' }],
    },
  }));
  const r = root();
  // Because organizer/attendees are present, the metadata Advanced section opens automatically.
  assert.equal(findOne(r, 'ntcal-sheet-meta-body').hidden, false);
  assert.match(r.textContent, /Alice <alice@example\.com>/);
  assert.match(r.textContent, /Bob <bob@example\.com> \(accepted\)/);

  control(r, 'Location').value = 'Room 101';
  control(r, 'URL').value = 'https://example.com/agenda';
  const statusSel = control(r, 'Status');
  statusSel.value = 'tentative';
  const transpSel = control(r, 'Availability');
  transpSel.value = 'transparent';
  const remInput = findOne(r, 'ntcal-sheet-reminders').children[1].children[0];
  remInput.value = '15';
  findOne(r, 'ntcal-sheet-reminder-add').click();

  saveButton(r).click();
  assert.equal(saves[0].draft.location, 'Room 101');
  assert.equal(saves[0].draft.url, 'https://example.com/agenda');
  assert.equal(saves[0].draft.status, 'tentative');
  assert.equal(saves[0].draft.transp, 'transparent');
  assert.deepEqual(saves[0].draft.reminders, [{ minutes: 15 }]);
});
});

});
