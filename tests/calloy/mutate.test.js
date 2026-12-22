/** Consolidated CALloy tests: mutate.test.js, occurrence-scope.test.js */
import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { normalize, serialize, LIMITS } from "../../src/calloy/doc.js";
import { MESSAGES, TITLE_MAX, nowIso, nextId, validateDraft, validateCategory, documentTooLarge, buildItem, applyDraft, removeItem, toggleTaskDone, addCategory, updateCategory, removeCategory, shiftOverrides, applyOverride, removeOverride, skipOccurrence, draftFromItem } from "../../src/calloy/mutate.js";
import { docWith, docWithLocal, timedEvent, timedTask, instantOf, fixtureText, localEvent, localTask } from "./helpers.js";
import { expandSeries, occurrenceSpan } from "../../src/calloy/recurrence.js";
import { projectItem, isTaskItem } from "../../src/calloy/project.js";
import { fakeDocument, findAll, findOne } from "./fake-dom.js";

describe("mutate", async () => {
/**
 * mutate.test.js — the pure editing layer (spec §6.2, §6.3, §7.5).
 *
 * These are the rules a save must obey: what a draft becomes, what blocks it, and what a delete
 * leaves behind. Everything here runs without a DOM, so the sheet can be rewritten freely.
 */


const ZONE = 'America/New_York';
const NOW = 1_800_000_000_000; // fixed clock: stamps stay deterministic

/** A normalized v2 document from LOCAL civil literals (helpers.js localEvent/localTask, New York). */
const baseDoc = (overrides = {}) => normalize(docWithLocal(overrides), [], { zone: ZONE });

/** `n` distinct valid civil date-times, for filling a per-item limit without hardcoding its size. */
const stamps = (n, offset = 0) => Array.from({ length: n }, (_, i) => {
  const k = i + offset;
  return `2027-01-${String(1 + Math.floor(k / 60)).padStart(2, '0')}T00:${String(k % 60).padStart(2, '0')}`;
});

const event = (over = {}) => ({
  kind: 'event',
  title: 'Study group',
  allDay: false,
  start: '2027-02-20T14:00',
  end: '2027-02-20T15:30',
  categoryId: null,
  color: null,
  ...over,
});

// `dueTime` is deliberately absent: an omitted key means "the sheet did not touch it" (§6.2),
// so an edit that only renames keeps the stored time. Pass `dueTime: null` to clear it.
const task = (over = {}) => ({
  kind: 'task',
  title: 'Problem set',
  dueDate: '2027-02-22',
  categoryId: null,
  color: null,
  ...over,
});

// --- primitives -------------------------------------------------------------------------------

test('nowIso has second precision and is the shape isValidInstant accepts', () => {
  assert.equal(nowIso(0), '1970-01-01T00:00:00Z');
  assert.equal(nowIso(1_800_000_123_456), '2027-01-15T08:02:03Z');
  assert.ok(!nowIso(NOW).includes('.'), 'no fractional seconds');
});

test('nextId never collides with an id already in the document', () => {
  const taken = ['e_abc123'];
  for (let i = 0; i < 200; i += 1) {
    const id = nextId('e', taken);
    assert.ok(!taken.includes(id), `${id} collided`);
    taken.push(id);
  }
});

// --- validation: the exact §6.3 strings -------------------------------------------------------

test('validateDraft: title rules use the exact strings from §6.3', () => {
  const empty = validateDraft(event({ title: '   ' }), { zone: ZONE });
  assert.deepEqual(empty.errors.map((e) => e.message), [MESSAGES.titleRequired]);
  assert.equal(empty.errors[0].message, 'Title is required.');

  const long = validateDraft(event({ title: 'x'.repeat(TITLE_MAX + 1) }), { zone: ZONE });
  assert.deepEqual(long.errors.map((e) => e.message), [MESSAGES.titleTooLong]);
  assert.equal(long.errors[0].message, 'Title must be 200 characters or fewer.');
});

test('validateDraft: a timed event ending at or before its start names the start time', () => {
  const { errors } = validateDraft(event({ start: '2027-02-20T15:00', end: '2027-02-20T14:00' }), { zone: ZONE });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'end');
  assert.equal(errors[0].message, 'End time must be after 3:00 PM.');

  const equal = validateDraft(event({ start: '2027-02-20T15:00', end: '2027-02-20T15:00' }), { zone: ZONE });
  assert.equal(equal.errors.length, 1, 'equal start and end is rejected too');
});

test('validateDraft: an all-day event ending before it starts', () => {
  const { errors } = validateDraft(
    event({ allDay: true, start: '2027-02-20', end: '2027-02-19' }),
    { zone: ZONE },
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'end');
  assert.equal(errors[0].message, 'End date must be on or after Feb 20.');
});

test('validateDraft: a time in a DST gap names the instant it actually resolves to', () => {
  // 2027-03-14 02:30 does not exist in New York; it resolves to 03:30 EDT (verified in A-70).
  const { errors } = validateDraft(
    event({ start: '2027-03-14T02:30', end: '2027-03-14T04:00' }),
    { zone: ZONE },
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'start');
  assert.equal(errors[0].message, '2:30 AM does not exist on Mar 14 in America/New_York. Use 3:30 AM.');
  // The one-click accept moves the end by the same gap (§4.4 "duration preserved"): moving the
  // start alone shortened the event by an hour (review r5).
  assert.deepEqual(errors[0].suggest, {
    field: 'start', value: '2027-03-14T03:30', also: [{ field: 'end', value: '2027-03-14T05:00' }],
  }, 'one-click accept');
});

test('validateDraft: a time outside a gap is not flagged', () => {
  const { errors } = validateDraft(event({ start: '2027-03-14T03:30', end: '2027-03-14T04:30' }), { zone: ZONE });
  assert.deepEqual(errors, []);
});

// --- the repeat rule: checked on the series save, against the series' own start (v3) -----------
//
// applyDraft checks the rule with rule.js, the same checks normalize() makes on commit: the anchor
// is the series start (always occurrence 1) and an exact UTC end is placed in the item's zone.
// Nothing is capped: no required end, no 820-day span, no interval or count ceiling below the
// rule's own range, and the term end never blocks or clamps a save.

/** A series save into an empty planner; returns what applyDraft returns. */
const saveSeries = (draft, opts = {}) => applyDraft(baseDoc(), draft, { zone: ZONE, now: NOW, ...opts });
const fieldsAndMessages = (r) => r.errors.map((e) => [e.field, e.message]);

test('series rule: a rule with no end saves; a weekly rule with no weekday names its field', () => {
  // 2027-02-22 is a Monday, so the start is one of the picked days.
  const open = saveSeries(event({ start: '2027-02-22T14:00', end: '2027-02-22T15:30', recurrence: { freq: 'weekly', byDay: ['MO'] } }));
  assert.deepEqual(open.errors, []);
  assert.deepEqual(open.item.recurrence, {
    freq: 'weekly', interval: 1, byDay: ['MO'], localStart: '2027-02-22T14:00', localEnd: '2027-02-22T15:30',
  }, 'stored canonical, with no end added');

  const noDay = saveSeries(event({ recurrence: { freq: 'weekly', byDay: [], until: '2027-05-01' } }));
  assert.deepEqual(fieldsAndMessages(noDay), [['recurrence.byDay', MESSAGES.weeklyNeedsDay]]);
  assert.equal(noDay.errors[0].message, 'Choose at least one day of the week.');
  assert.equal(noDay.item, null);
});

test('series rule: the term end never blocks or clamps, and big rules save as written', () => {
  // Old v2 behavior refused an until past the term end with a one-click clamp, and capped until at
  // 820 days and interval at 30. v3 keeps every end as written; the views flag the term.
  const far = saveSeries(event({ recurrence: { freq: 'daily', until: '2027-06-30' } }), { termEnd: '2027-05-15' });
  assert.deepEqual([far.errors, far.warnings], [[], []]);
  assert.equal(far.item.recurrence.until, '2027-06-30');
  assert.equal(far.doc.events.length, 1);

  for (const rule of [
    { freq: 'daily', interval: 2147483647, until: '9999-12-31' },
    { freq: 'weekly', interval: 2147483647, byDay: ['SA'], count: 2147483647 },
    { freq: 'daily', interval: 31, count: 100000 },
  ]) {
    const r = saveSeries(event({ recurrence: rule }), { termEnd: '2027-05-15' });
    assert.deepEqual(r.errors, [], JSON.stringify(rule));
    const { localStart, localEnd, ...stored } = r.item.recurrence;
    assert.deepEqual(stored, { interval: 1, ...rule }, 'kept exactly, never cut back');
  }
});

test('series rule: an until before the series start is refused with the field named', () => {
  const r = saveSeries(event({ recurrence: { freq: 'daily', until: '2027-02-01' } }));
  assert.deepEqual(fieldsAndMessages(r), [['recurrence.until', 'Until must be on or after Feb 20.']]);

  const taskCase = saveSeries(task({ recurrence: { freq: 'daily', until: '2027-02-01' } }));
  assert.deepEqual(fieldsAndMessages(taskCase), [['recurrence.until', 'Until must be on or after Feb 22.']],
    'a task names its due date');

  const onTheDay = saveSeries(event({ recurrence: { freq: 'daily', until: '2027-02-20' } }));
  assert.deepEqual(onTheDay.errors, [], 'until ON the start date keeps one occurrence and is fine');
});

test('series rule: the start is occurrence 1 even when it is not a picked weekday', () => {
  // Saturday 2027-02-20 with a Monday rule: the old check wanted the first Monday. v3 counts the
  // start itself, so an until of Sunday 2027-02-21 is one occurrence, and the save says so.
  const r = saveSeries(event({ recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-02-21' } }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.item.recurrence.until, '2027-02-21');
  assert.deepEqual(r.warnings.map((w) => [w.field, w.message]), [[
    'recurrence.byDay', "The series starts on a Saturday, which the rule doesn't pick. That first day still counts as occurrence 1.",
  ]]);
  const before = saveSeries(event({ recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-02-19' } }));
  assert.deepEqual(fieldsAndMessages(before), [['recurrence.until', 'Until must be on or after Feb 20.']]);
});

test('series rule: an exact UTC end is checked in the item zone and kept to the second', () => {
  // 14:00 in New York on 2027-02-20 is 19:00Z.
  const early = saveSeries(event({ zone: ZONE, recurrence: { freq: 'daily', until: '2027-02-20T18:59:59Z' } }));
  assert.deepEqual(fieldsAndMessages(early), [['recurrence.until', 'The repeats end before the first one starts.']]);
  const exact = saveSeries(event({ zone: ZONE, recurrence: { freq: 'daily', until: '2027-02-20T19:00:00Z' } }));
  assert.deepEqual(exact.errors, []);
  assert.equal(exact.item.recurrence.until, '2027-02-20T19:00:00Z');
  // An all-day item has no time of day to compare with.
  const allDay = saveSeries(event({ allDay: true, start: '2027-02-20', end: '2027-02-20', recurrence: { freq: 'daily', until: '2027-03-01T12:00:00Z' } }));
  assert.deepEqual(fieldsAndMessages(allDay), [['recurrence.until', 'An item without a time of day can only end on a date.']]);
});

test('series rule: bad and unsupported parts fail at their field, and nothing is stripped', () => {
  const cases = [
    [{ freq: 'weekly', byDay: ['MO'], bySetPos: [1] }, 'recurrence', 'Repeat rules don’t support “bySetPos” yet.'],
    [{ freq: 'daily', foo: 1 }, 'recurrence', '“foo” isn’t part of a repeat rule.'],
    [{ freq: 'hourly' }, 'recurrence.freq', 'Repeating “hourly” isn’t supported yet. Use daily, weekly, monthly, or yearly.'],
    [{ freq: 'daily', interval: 0 }, 'recurrence.interval', 'The repeat interval must be from 1 to 2147483647.'],
    [{ freq: 'daily', interval: 2147483648 }, 'recurrence.interval', 'The repeat interval must be from 1 to 2147483647.'],
    [{ freq: 'daily', interval: 2.5 }, 'recurrence.interval', 'The repeat interval must be a whole number.'],
    [{ freq: 'daily', interval: 'abc' }, 'recurrence.interval', 'The repeat interval must be a number.'],
    [{ freq: 'daily', count: 0 }, 'recurrence.count', 'The repeat count must be from 1 to 2147483647.'],
    [{ freq: 'daily', count: '' }, 'recurrence.count', 'The repeat count must be a number.'],
    [{ freq: 'weekly', byDay: ['MO'], wkst: 'XX' }, 'recurrence.wkst', '“XX” isn’t a weekday. Use MO, TU, WE, TH, FR, SA or SU.'],
    [{ freq: 'daily', until: '' }, 'recurrence.until', MESSAGES.dateRequired],
    [{ freq: 'daily', count: 3, until: '2027-03-01' }, 'recurrence.until', 'A repeat rule ends after a number of times or on a date, not both.'],
  ];
  for (const [rule, field, message] of cases) {
    const r = saveSeries(event({ recurrence: rule }));
    assert.deepEqual(fieldsAndMessages(r), [[field, message.replace(/’/g, "'")]], JSON.stringify(rule));
    assert.equal(r.item, null);
  }
});

test('series rule: validateDraft leaves the rule to the series save', () => {
  // An occurrence sheet shows that occurrence's date, the wrong anchor for the rule, and an
  // occurrence save never writes the rule. So validateDraft does not judge it.
  const { errors } = validateDraft(event({ recurrence: { freq: 'daily', until: '2027-02-01' } }), { zone: ZONE, termEnd: '2027-01-01' });
  assert.deepEqual(errors, []);
});

test('series rule: an unrelated edit keeps an imported rule byte-identical and quiet', () => {
  const rules = [
    { freq: 'daily', interval: 3, byDay: ['MO', 'WE', 'FR'], wkst: 'SU', until: '2031-01-01T04:59:59Z' },
    { freq: 'weekly', interval: 2, byDay: ['TU', 'SA'], wkst: 'SU', count: 400 },
    { freq: 'weekly', interval: 1, byDay: ['WE'] },
  ];
  for (const rule of rules) {
    // The series starts on a Monday the weekly rules don't pick: a stored mismatch stays quiet.
    const doc = baseDoc({ events: [{ id: 'e_s', title: 'Seminar', start: '2027-02-22T09:00', end: '2027-02-22T10:00', recurrence: rule }] });
    const stored = doc.events[0];
    const r = applyDraft(doc, { ...draftFromItem(stored, { zone: ZONE }), title: 'Renamed' }, { zone: ZONE, now: NOW, termEnd: '2027-05-07' });
    assert.deepEqual([r.errors, r.warnings], [[], []], JSON.stringify(rule));
    assert.equal(JSON.stringify(r.item.recurrence), JSON.stringify(stored.recurrence), 'the rule is untouched');
    assert.deepEqual([r.item.start, r.item.end], [stored.start, stored.end]);
  }
});

test('series rule: a title edit of an unknown-zone series with an exact end still saves', () => {
  const raw = docWith({ events: [{
    id: 'e_m', title: 'Mars call', zone: 'Mars/Olympus', allDay: false,
    start: '2027-02-22T14:00:00Z', end: '2027-02-22T15:00:00Z',
    recurrence: { freq: 'daily', until: '2027-03-01T14:00:00Z', localStart: '2027-02-22T09:00', localEnd: '2027-02-22T10:00' },
  }] });
  const doc = normalize(raw, [], { zone: ZONE });
  const stored = doc.events[0];
  const r = applyDraft(doc, { ...draftFromItem(stored, { zone: ZONE }), title: 'Renamed' }, { zone: ZONE, now: NOW });
  assert.deepEqual(r.errors, []);
  assert.equal(JSON.stringify(r.item.recurrence), JSON.stringify(stored.recurrence));
  assert.deepEqual([r.item.zone, r.item.start, r.item.end], ['Mars/Olympus', stored.start, stored.end], 'stored instants kept');
});

test('validateDraft: the item limit uses the exact string', () => {
  const full = { ...baseDoc(), events: new Array(5000).fill({ id: 'e_x' }), tasks: [] };
  const { errors } = validateDraft(event(), { zone: ZONE, doc: full, maxItems: 5000 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'This planner is full (5000 items). Delete something before adding more.');
});

test('validateCategory: empty and duplicate names use the exact strings', () => {
  const doc = baseDoc({ categories: [{ id: 'c_1', name: 'Chemistry', color: 'blue', order: 0 }] });
  assert.deepEqual(validateCategory(doc, { name: '  ' }), ['Category name is required.']);
  assert.deepEqual(validateCategory(doc, { name: 'chemistry' }), ['You already have “chemistry”.']);
  assert.deepEqual(validateCategory(doc, { name: 'Chemistry', id: 'c_1' }), [], 'a rename may keep its own name');
  assert.deepEqual(validateCategory(doc, { name: 'Physics' }), []);
});

// --- applyDraft -------------------------------------------------------------------------------

test('applyDraft: creates an item without mutating the input document', () => {
  const doc = baseDoc();
  const { doc: next, item, errors } = applyDraft(doc, event(), { zone: ZONE, now: NOW });

  assert.deepEqual(errors, []);
  assert.ok(item.id.startsWith('e_'), 'generated an event id');
  assert.equal(next.events.length, doc.events.length + 1);
  assert.equal(doc.events.length, 0, 'the input document is untouched');
  assert.equal(next.updatedAt, '2027-01-15T08:00:00Z', 'the write is stamped');
  assert.equal(next.events[0].title, 'Study group');
});

test('applyDraft: an edit preserves unknown keys and recurrence bookkeeping', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1',
      title: 'Original',
      start: '2027-02-20T14:00',
      end: '2027-02-20T15:00',
      allDay: false,
      recurrence: { freq: 'weekly', byDay: ['SA'], until: '2027-05-01' },
      // Exdates and override keys are the generated *civil starts* (§7.4), so a timed event
      // needs a full date-time, not a bare date.
      exdates: ['2027-02-27T14:00'],
      overrides: { '2027-03-06T14:00': { title: 'Moved' } },
      x_extra: { keep: true },
    }],
  });

  const { doc: next, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Renamed' }),
    { zone: ZONE, now: NOW },
  );

  assert.deepEqual(errors, []);
  assert.equal(next.events.length, 1, 'an edit replaces rather than appends');
  const saved = next.events[0];
  assert.equal(saved.title, 'Renamed');
  assert.deepEqual(saved.exdates, ['2027-02-27T14:00'], 'exdates survive');
  assert.deepEqual(saved.overrides, { '2027-03-06T14:00': { title: 'Moved' } }, 'overrides survive');
  assert.deepEqual(saved.x_extra, { keep: true }, 'unknown keys survive (§3.4)');
  assert.equal(saved.recurrence.until, '2027-05-01');
});

test('applyDraft: a validation failure leaves the document untouched', () => {
  const doc = baseDoc();
  const result = applyDraft(doc, event({ title: '' }), { zone: ZONE, now: NOW });
  assert.equal(result.doc, doc, 'the same document comes back');
  assert.equal(result.item, null);
  assert.equal(result.errors.length, 1);
});

test('applyDraft: a save that would exceed the document size limit is refused', () => {
  const doc = baseDoc();
  const huge = { ...doc, blob: 'x'.repeat(1_600_000) };
  const result = applyDraft(huge, event(), { zone: ZONE, now: NOW, maxSerializedBytes: 1_500_000 });
  assert.equal(result.doc, huge);
  assert.equal(result.errors[0].message, 'This planner is at its size limit. Split it into two notes.');
});

test('documentTooLarge: false for a normal document, true past the byte limit', () => {
  assert.equal(documentTooLarge(baseDoc(), 1_500_000), false);
  assert.equal(documentTooLarge({ ...baseDoc(), blob: 'x'.repeat(1_600_000) }, 1_500_000), true);
});

test('§3.5 (M9): documentTooLarge counts UTF-8 bytes, not UTF-16 code units', () => {
  // 520 000 CJK characters: ~520 K code units (under a 1.5 MB cap) but ~1.56 M UTF-8 bytes
  // (over it). A string-length check lets this document through; the byte check must not.
  const cap = 1_500_000;
  const doc = { ...baseDoc(), blob: '暦'.repeat(520_000) };
  assert.ok(serialize(doc).length < cap, 'the UTF-16 length is under the cap');
  assert.ok(new TextEncoder().encode(serialize(doc)).length > cap, 'the UTF-8 length is past the cap');
  assert.equal(documentTooLarge(doc, cap), true, 'creation above the cap is refused on the byte count');
});

// §10.4 A-31: the ~1.4 MB fixture. The 500 ms paint budget is a browser number, so this asserts the
// limit *contract* (soft-cap notice at ≥ 80 %, refusal above the cap) on a programmatically
// generated document — not wall-clock paint time.
test('A-31/A-96: a ~1.4 MB / ~4200-item v2 document warns at the 80 % soft cap; creation above the cap is refused', () => {
  const cap = 1_500_000;
  const bulk = Array.from({ length: 4200 }, (_, i) => timedEvent({
    id: `bulk_${i}`,
    title: `Lecture ${i}`,
    start: '2027-01-04T09:00',
    end: '2027-01-04T10:00',
  }));
  const doc = normalize(docWith({ events: bulk }), [], { zone: ZONE, maxSerializedBytes: cap });
  const bytes = Buffer.byteLength(serialize(doc), 'utf8');
  assert.ok(
    bytes >= cap * 0.8 && bytes < cap,
    `the fixture lands near 1.4 MB, between the 80 % mark and the cap (got ${bytes})`,
  );

  // The soft-cap notice fires at load, at ≥ 80 % of maxSerializedBytes (§3.5: warn, never drop).
  // Its code is `document_size`, deliberately distinct from the item-count `limit_exceeded` notices,
  // so the dedupe in normalize() cannot confuse a byte warning with "too many items".
  const issues = [];
  normalize(doc, issues, { zone: ZONE, maxSerializedBytes: cap });
  const warn = issues.find((i) => i.code === 'document_size');
  assert.ok(warn, 'the ≥ 80 % soft-cap notice fires');
  assert.ok(warn.bytes >= cap * 0.8, 'at or above the 80 % mark');
  assert.ok(warn.bytes < cap, 'and still below the cap');
  assert.equal(doc.events.length, 4200, 'loading dropped nothing');

  // Creation above the cap is refused with the exact §6.3 message; the document is untouched.
  // (Padding uses the longest description a document may carry — §3.4 caps it at 4000 chars.)
  const padding = Array.from({ length: 25 }, (_, i) => timedEvent({
    id: `bulk_pad_${i}`,
    title: `Padding ${i}`,
    description: 'x'.repeat(4000),
    start: '2027-01-04T09:00',
    end: '2027-01-04T10:00',
  }));
  const over = normalize(docWith({ events: [...bulk, ...padding] }), [], { zone: ZONE, maxSerializedBytes: cap });
  assert.ok(Buffer.byteLength(serialize(over), 'utf8') > cap, 'the padded document is past the cap');
  const result = applyDraft(over, event(), { zone: ZONE, now: NOW, maxSerializedBytes: cap });
  assert.equal(result.doc, over, 'the same document comes back');
  assert.equal(result.item, null);
  assert.deepEqual(result.errors.map((e) => e.message), [MESSAGES.documentLimit]);
  assert.equal(MESSAGES.documentLimit, 'This planner is at its size limit. Split it into two notes.');
});

test('buildItem: a task draft keeps its due time and completion history', () => {
  const doc = baseDoc({
    tasks: [{
      id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' },
      completions: { '2027-02-15': '2027-02-15T18:00:00Z' },
    }],
  });
  const existing = doc.tasks[0];
  const item = buildItem(task({ id: 't_1', title: 'Reading (renamed)' }), existing, { now: NOW });
  // v2: the series keeps its local due time as the anchor, and `due` is derived from it.
  assert.equal(item.recurrence.localDue, '2027-02-22T09:00');
  assert.equal(item.due, existing.due, 'the derived instant is unchanged by a rename');
  assert.equal(item.zone, 'America/New_York');
  assert.equal('dueTime' in item, false, 'drafts carry dueDate/dueTime; stored tasks never do');
  assert.deepEqual(item.completions, { '2027-02-15': '2027-02-15T18:00:00Z' });
  assert.equal(item.title, 'Reading (renamed)');
  assert.equal(item.recurrence.until, '2027-05-01', 'the rule survives a rename');
});

test('buildItem: an explicit null clears a field that an omitted key would keep', () => {
  const doc = baseDoc({
    tasks: [{ id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00' }],
  });
  const item = buildItem(task({ id: 't_1', title: 'Reading', dueTime: null }), doc.tasks[0], { now: NOW });
  assert.equal(item.due, '2027-02-22', 'null means clear, not keep: the task becomes date-only');
  assert.equal(item.zone, 'America/New_York', 'the zone is kept for a later toggle back (T-9)');
});

// --- targeted mutations -----------------------------------------------------------------------

test('toggleTaskDone: a one-off task flips done and stamps doneAt', () => {
  const doc = baseDoc({ tasks: [{ id: 't_1', title: 'Essay', dueDate: '2027-02-22' }] });

  const done = toggleTaskDone(doc, 't_1', '2027-02-22', { now: NOW });
  assert.equal(done.tasks[0].done, true);
  assert.equal(done.tasks[0].doneAt, '2027-01-15T08:00:00Z');

  const undone = toggleTaskDone(done, 't_1', '2027-02-22', { now: NOW });
  assert.equal(undone.tasks[0].done, false);
  assert.equal(undone.tasks[0].doneAt, null, 'unchecking clears the stamp');
});

test('toggleTaskDone: a recurring task records the completion against its due date', () => {
  const doc = baseDoc({
    tasks: [{
      id: 't_1', title: 'Weekly quiz', dueDate: '2027-02-22',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' },
      completions: { '2027-02-15': '2027-02-15T18:00:00Z' },
    }],
  });

  const checked = toggleTaskDone(doc, 't_1', '2027-02-22', { now: NOW });
  assert.deepEqual(checked.tasks[0].completions, {
    '2027-02-15': '2027-02-15T18:00:00Z',
    '2027-02-22': '2027-01-15T08:00:00Z',
  });
  assert.equal(checked.tasks[0].done, false, 'a recurring task ignores the done flag');

  const unchecked = toggleTaskDone(checked, 't_1', '2027-02-22', { now: NOW });
  assert.deepEqual(unchecked.tasks[0].completions, { '2027-02-15': '2027-02-15T18:00:00Z' });
});

test('toggleTaskDone: an unknown task id throws rather than silently doing nothing', () => {
  assert.throws(
    () => toggleTaskDone(baseDoc(), 't_missing', '2027-02-22', { now: NOW }),
    (e) => e.code === 'INVALID_DOCUMENT',
  );
});

// Regression (pantera review): a completion key that is not a civil date was written, and the next
// normalize() discarded it without a word — the checkbox did nothing. And a series read without
// its anchor took its first due date in UTC (Thu 21:00 New York is already Friday there).
test('toggleTaskDone: a recurring completion key must be a civil date; the fallback key is in the task\'s zone, never UTC', () => {
  const task = timedTask({ id: 'q', title: 'Quiz', dueDate: '2027-03-04', dueTime: '21:00', recurrence: { freq: 'weekly', byDay: ['TH'], until: '2027-03-25' } });
  const doc = normalize(docWith({ tasks: [task] }), [], { zone: ZONE }); // already stored v2 shape
  assert.throws(() => toggleTaskDone(doc, 'q', '2027-03-11T21:00', { now: NOW }),
    (e) => e.code === 'INVALID_DATE' && e.details.value === '2027-03-11T21:00', 'a full occurrence key is refused');
  assert.deepEqual(Object.keys(toggleTaskDone(doc, 'q', undefined, { now: NOW }).tasks[0].completions), ['2027-03-04']);

  // A host-built task (not normalized) with no anchor and no zone is read in the calendar zone, as
  // normalize() would read it — not UTC, where 21:00 EST is already 2027-03-05.
  const raw = { ...doc, tasks: [{ ...doc.tasks[0], recurrence: { freq: 'weekly', byDay: ['TH'], until: '2027-03-25' } }] };
  delete raw.tasks[0].zone;
  assert.deepEqual(Object.keys(toggleTaskDone(raw, 'q', undefined, { now: NOW }).tasks[0].completions), ['2027-03-04']);
  raw.tasks[0].zone = 'Mars/Olympus';
  assert.deepEqual(Object.keys(toggleTaskDone(raw, 'q', undefined, { now: NOW }).tasks[0].completions), ['2027-03-04'],
    'an unknown zone with no anchor falls back to the calendar zone too');
});

test('removeItem: removes the item, and removing a missing id is a no-op', () => {
  const doc = baseDoc({
    events: [{ id: 'e_1', title: 'One', start: '2027-02-20T14:00', end: '2027-02-20T15:00' }],
    tasks: [{ id: 't_1', title: 'Two', dueDate: '2027-02-22' }],
  });

  const noEvents = removeItem(doc, 'event', 'e_1', { now: NOW });
  assert.equal(noEvents.events.length, 0);
  assert.equal(noEvents.tasks.length, 1, 'tasks are untouched');

  const noTask = removeItem(doc, 'task', 't_1', { now: NOW });
  assert.equal(noTask.tasks.length, 0);

  const missing = removeItem(doc, 'event', 'e_nope', { now: NOW });
  assert.equal(missing, doc, 'a missing id returns the same document');
});

// --- categories -------------------------------------------------------------------------------

test('removeCategory: items keep their categoryId and fall back to uncategorized', () => {
  const doc = baseDoc({
    categories: [{ id: 'c_1', name: 'Chemistry', color: 'blue', order: 0 }],
    events: [{ id: 'e_1', title: 'Lab', start: '2027-02-20T14:00', end: '2027-02-20T15:00', categoryId: 'c_1' }],
  });

  const next = removeCategory(doc, 'c_1', { now: NOW });
  assert.equal(next.categories.length, 0, 'the category is gone');
  assert.equal(next.events.length, 1, 'the item is not deleted');
  assert.equal(next.events[0].categoryId, 'c_1', 'the orphaned id is preserved (A-28, A-50)');
});

test('addCategory: appends with an id and respects order', () => {
  const doc = baseDoc({ categories: [{ id: 'c_1', name: 'Chemistry', color: 'blue', order: 0 }] });
  const next = addCategory(doc, { name: 'Physics', color: 'violet', order: 1 }, { now: NOW });
  assert.equal(next.categories.length, 2);
  assert.ok(next.categories[1].id.startsWith('c_'));
  assert.equal(next.categories[1].name, 'Physics');
});

test('updateCategory: a rename keeps the id so items stay attached', () => {
  const doc = baseDoc({
    categories: [{ id: 'c_1', name: 'Chemistry', color: 'blue', order: 0 }],
    events: [{ id: 'e_1', title: 'Lab', start: '2027-02-20T14:00', end: '2027-02-20T15:00', categoryId: 'c_1' }],
  });
  const next = updateCategory(doc, 'c_1', { name: 'Organic Chemistry' }, { now: NOW });
  assert.equal(next.categories[0].id, 'c_1');
  assert.equal(next.categories[0].name, 'Organic Chemistry');
  assert.equal(next.events[0].categoryId, 'c_1');
});

// --- occurrence exceptions (spec §7.4) --------------------------------------------------------

const seriesDoc = () => baseDoc({
  events: [{
    id: 'e_1',
    title: 'Lecture',
    start: '2027-02-16T09:00',
    end: '2027-02-16T10:15',
    allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
  }],
});

test('applyOverride: writes under the original generated key and keeps the series intact', () => {
  const doc = seriesDoc();
  // v2 stored form (plan T-5): a timed override's bounds are UTC instants.
  const start = instantOf('2027-02-23T14:00');
  const end = instantOf('2027-02-23T15:15');
  const next = applyOverride(doc, 'e_1', '2027-02-23T09:00', { title: 'Lecture (moved)', start, end }, { now: NOW });

  const saved = next.events[0];
  assert.deepEqual(saved.overrides['2027-02-23T09:00'], { title: 'Lecture (moved)', start, end });
  assert.equal(saved.title, 'Lecture', 'the series base is untouched');
  assert.equal(saved.recurrence.freq, 'weekly');
  assert.deepEqual(doc.events[0].overrides, {}, 'the input document is not mutated');
});

test('applyOverride: only the allowed override keys are stored (spec §7.4)', () => {
  const next = applyOverride(seriesDoc(), 'e_1', '2027-02-23T09:00', {
    title: 'Renamed', id: 'hacked', recurrence: { freq: 'daily' }, exdates: ['2027-03-02'],
  }, { now: NOW });
  const patch = next.events[0].overrides['2027-02-23T09:00'];
  assert.equal(patch.title, 'Renamed');
  assert.equal(patch.id, undefined, 'id is not overridable');
  assert.equal(patch.recurrence, undefined, 'the rule is series-level');
  assert.equal(patch.exdates, undefined, 'exceptions are series-level');
});

test('removeOverride: reverts one occurrence and leaves the others', () => {
  const withOne = applyOverride(seriesDoc(), 'e_1', '2027-02-23T09:00', { title: 'Moved' }, { now: NOW });
  const next = removeOverride(withOne, 'e_1', '2027-02-23T09:00', { now: NOW });
  assert.deepEqual(next.events[0].overrides, {});
  assert.equal(next.updatedAt, '2027-01-15T08:00:00Z');
});

// Revert is idempotent on purpose: pressing Revert twice, or on an item that has gone away,
// must not invent a write. It differs from applyOverride/toggleTaskDone, which throw on an
// unknown id because those *are* the user's action - pinned here so the asymmetry is a decision.
test('removeOverride: reverting something already reverted writes nothing at all', () => {
  const doc = seriesDoc();
  assert.ok(removeOverride(doc, 'e_1', '2027-02-23T09:00', { now: NOW }) === doc, 'no key, no write');

  const withOne = applyOverride(doc, 'e_1', '2027-02-23T09:00', { title: 'Moved' }, { now: NOW });
  const once = removeOverride(withOne, 'e_1', '2027-02-23T09:00', { now: NOW });
  assert.ok(once !== withOne, 'the first revert does write');
  assert.ok(removeOverride(once, 'e_1', '2027-02-23T09:00', { now: NOW }) === once,
    'the second revert is the same document, not a restamped copy');
  assert.ok(removeOverride(withOne, 'e_missing', '2027-02-23T09:00', { now: NOW }) === withOne,
    'no item, no write');
});

test('skipOccurrence: adds the generated start to exdates, sorted and de-duplicated', () => {
  const once = skipOccurrence(seriesDoc(), 'e_1', '2027-03-02T09:00', { now: NOW });
  const twice = skipOccurrence(once, 'e_1', '2027-03-02T09:00', { now: NOW });
  const thrice = skipOccurrence(twice, 'e_1', '2027-02-23T09:00', { now: NOW });
  assert.deepEqual(thrice.events[0].exdates, ['2027-02-23T09:00', '2027-03-02T09:00']);
  assert.equal(thrice.events[0].recurrence.freq, 'weekly', 'skipping one keeps the series');
});

// Both per-item caps are data-loss guards: exceeding them must be refused loudly, because the
// loader's own answer to the same overflow is to drop entries (doc.js `normalize`).
test('skipOccurrence: the per-item cap is refused rather than silently dropping a skip', () => {
  const full = baseDoc({ events: [{
    id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
    exdates: stamps(LIMITS.maxExdatesPerItem),
  }] });
  assert.equal(full.events[0].exdates.length, LIMITS.maxExdatesPerItem, 'a full list loads');

  assert.throws(
    () => skipOccurrence(full, 'e_1', '2027-06-01T09:00', { now: NOW }),
    (e) => e.code === 'LIMIT_EXCEEDED' && e.details.limit === LIMITS.maxExdatesPerItem,
  );
});

// Regression (pantera review): applyOverride copied any value of an allowed key, so a patch the next
// normalize() drops or rewrites — a civil time on a v2 document, bounds out of order, the other
// kind's key — was "saved" and then silently lost on commit. It now refuses exactly those patches.
test('applyOverride: a patch normalize() would drop or rewrite is refused, and nothing is written', () => {
  const NY = 'America/New_York';
  const doc = baseDoc({
    events: [{ id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' } },
    { id: 'e_2', title: 'Once', start: '2027-02-16T09:00', end: '2027-02-16T10:00', allDay: false }],
    tasks: [{ id: 't_1', title: 'Weekly quiz', dueDate: '2027-02-17', recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-05-05' } }],
  });
  const KEY = '2027-02-23T09:00';
  const refused = (id, key, patch, code, fields) => assert.throws(() => applyOverride(doc, id, key, patch, { now: NOW }),
    (e) => e.code === code && (fields === undefined || JSON.stringify(e.details.fields) === JSON.stringify(fields)), JSON.stringify(patch));

  refused('e_1', KEY, { start: '2027-02-23T14:00', end: '2027-02-23T15:15' }, 'INVALID_DOCUMENT', ['start', 'end']); // civil, not instants
  refused('e_1', KEY, { start: instantOf('2027-02-23T15:00'), end: instantOf('2027-02-23T14:00') }, 'INVALID_DOCUMENT', ['start', 'end']);
  refused('e_1', KEY, { end: instantOf('2027-02-23T08:00') }, 'INVALID_DOCUMENT', ['end']); // before the occurrence's own start
  refused('e_1', KEY, { start: '2027-02-23T19:00:30Z' }, 'INVALID_DOCUMENT', ['start']); // seconds would be truncated
  refused('e_1', KEY, { due: '2027-02-24' }, 'INVALID_DOCUMENT', ['due']);
  refused('e_1', KEY, { title: '   ' }, 'INVALID_DOCUMENT', ['title']);
  refused('e_1', KEY, { color: '#ff0000' }, 'INVALID_DOCUMENT', ['color']);
  refused('e_1', KEY, { allDay: true }, 'INVALID_DOCUMENT'); // a switch to all-day without its dates
  refused('t_1', '2027-02-24', { start: instantOf('2027-02-24T10:00') }, 'INVALID_DOCUMENT', ['start']);
  refused('e_1', '2027-02-23', { title: 'x' }, 'INVALID_DATE'); // a date key on a timed series
  refused('t_1', '2027-02-24T09:00', { title: 'x' }, 'INVALID_DATE');
  refused('e_2', KEY, { title: 'x' }, 'INVALID_DOCUMENT'); // a one-off has no occurrences
  try {
    applyOverride(doc, 'e_1', KEY, { start: '2027-02-23T14:00', end: '2027-02-23T15:15' }, { now: NOW });
  } catch (e) {
    assert.equal(e.message, 'That change to one occurrence was not saved: “start” and “end” are not valid for this item.');
  }

  // A valid patch merges onto the existing override and must still be valid as a whole.
  const once = applyOverride(doc, 'e_1', KEY, { start: instantOf('2027-02-23T14:00'), end: instantOf('2027-02-23T15:00') }, { now: NOW });
  assert.throws(() => applyOverride(once, 'e_1', KEY, { end: instantOf('2027-02-23T13:00') }, { now: NOW }),
    (e) => e.code === 'INVALID_DOCUMENT', 'the merged start/end would be out of order');
  const titled = applyOverride(once, 'e_1', KEY, { title: '  Moved  ' }, { now: NOW });
  assert.deepEqual(titled.events[0].overrides[KEY], { start: instantOf('2027-02-23T14:00'), end: instantOf('2027-02-23T15:00'), title: 'Moved' },
    'stored as normalize() keeps it (title trimmed)');

  // A timed `due` on a floating task series gives it the zone it now needs (T-9), so the next
  // normalize() has nothing to repair.
  const timed = applyOverride(doc, 't_1', '2027-02-24', { due: instantOf('2027-02-24T10:00') }, { now: NOW });
  assert.equal(timed.tasks[0].zone, NY);
  const issues = [];
  normalize(timed, issues, { zone: ZONE });
  assert.deepEqual(issues.filter((i) => i.level === 'repaired'), []);
});

test('applyOverride: the per-item cap is refused rather than silently dropping a change', () => {
  const full = baseDoc({ events: [{
    id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
    overrides: Object.fromEntries(stamps(LIMITS.maxOverridesPerItem).map((k) => [k, { title: 'x' }])),
  }] });
  assert.equal(Object.keys(full.events[0].overrides).length, LIMITS.maxOverridesPerItem);

  assert.throws(
    () => applyOverride(full, 'e_1', '2027-06-01T09:00', { title: 'one too many' }, { now: NOW }),
    (e) => e.code === 'LIMIT_EXCEEDED' && e.details.limit === LIMITS.maxOverridesPerItem,
  );
});

test('shiftOverrides: keys and overridden times move by the same delta (A-40)', () => {
  const { overrides, moved } = shiftOverrides({
    '2027-02-23T09:00': { title: 'A', start: '2027-02-23T14:00', end: '2027-02-23T15:15' },
    '2027-03-02T09:00': { title: 'B' },
  }, 60);
  assert.equal(moved, 2);
  assert.deepEqual(Object.keys(overrides).sort(), ['2027-02-23T10:00', '2027-03-02T10:00']);
  assert.equal(overrides['2027-02-23T10:00'].start, '2027-02-23T15:00');
  assert.equal(overrides['2027-02-23T10:00'].end, '2027-02-23T16:15');
});

test('applyDraft: moving a repeating base time carries the overrides and reports the count (A-40)', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
      overrides: { '2027-02-23T09:00': { title: 'Moved' } },
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Lecture', start: '2027-02-16T10:00', end: '2027-02-16T11:15' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 1);
  assert.equal(next.events[0].recurrence.localStart, '2027-02-16T10:00', 'the anchor is the new local start');
  assert.equal(next.events[0].start, instantOf('2027-02-16T10:00'), 'the top-level instant is derived from it');
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-02-23T10:00']);
});

test("applyDraft: moving a repeating task's base due time carries the override dues (A-40, timed task)", () => {
  const doc = baseDoc({
    tasks: [{
      id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-04' },
      overrides: { '2027-03-01': { dueDate: '2027-03-01', dueTime: '11:00' } },
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    task({ id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '10:00' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 1);
  assert.equal(next.tasks[0].recurrence.localDue, '2027-02-22T10:00', 'the anchor is the new local due');
  assert.equal(next.tasks[0].due, instantOf('2027-02-22T10:00'), 'the top-level instant is derived from it');
  assert.deepEqual(Object.keys(next.tasks[0].overrides), ['2027-03-01'], 'a task key is a date and stays put');
  assert.equal(next.tasks[0].overrides['2027-03-01'].due, instantOf('2027-03-01T12:00'),
    'the stored due follows the base by the same delta instead of going stale');

  // End to end: the expander still finds the customized occurrence, and the span it renders shows
  // the shifted due instead of the stale one.
  const projected = projectItem(next.tasks[0], 'task', ZONE).item;
  const res = expandSeries(projected, 'task', { start: '2027-03-01', endExclusive: '2027-03-08' }, { firstDayOfWeek: 1 });
  const customized = res.occurrences.find((o) => o.civilStart === '2027-03-01');
  assert.equal(customized.overridden, true);
  const span = occurrenceSpan(projected, 'task', '2027-03-01');
  assert.equal(`${span.startDate}T${span.startTime}`, '2027-03-01T12:00', 'the occurrence shows the shifted due');
});

test("applyDraft: a date-only due move leaves a repeating task's override dues alone", () => {
  const doc = baseDoc({
    tasks: [{
      id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-04' },
      overrides: { '2027-02-23': { dueDate: '2027-02-23', dueTime: '11:00' } },
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    task({ id: 't_1', title: 'Reading', dueDate: '2027-03-01', dueTime: '09:00' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 0, 'the time of day did not move');
  assert.equal(next.tasks[0].overrides['2027-02-23'].due, instantOf('2027-02-23T11:00'),
    'a date-only re-anchor keeps the stored dues, as for events');
});

test('draftFromItem: projects an item and layers an override on top', () => {
  const item = timedEvent({
    id: 'e_1', title: 'Lecture', description: '', categoryId: 'c_1', color: null,
    start: '2027-02-16T09:00', end: '2027-02-16T10:15',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-05-04' },
    exdates: [], overrides: {},
  });
  const plain = draftFromItem(item);
  assert.equal(plain.kind, 'event');
  assert.equal(plain.start, '2027-02-16T09:00', 'civil, in the item zone — read from the anchor');
  assert.equal(plain.zone, 'America/New_York');
  assert.deepEqual(plain.recurrence, { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-05-04' },
    'the draft carries the rule only; the anchor is written back from the draft start');

  const withOverride = draftFromItem(item, {
    overrides: { title: 'Moved', start: instantOf('2027-02-23T14:00'), end: instantOf('2027-02-23T15:15') },
  });
  assert.equal(withOverride.title, 'Moved', 'the override is what the user sees');
  assert.equal(withOverride.start, '2027-02-23T14:00');
  assert.equal(withOverride.recurrence.freq, 'weekly', 'the series rule still drives the draft');
  assert.equal(withOverride.id, 'e_1', 'the draft still points at the series');
});

test('draftFromItem: a task keeps its due date and completion flag', () => {
  const draft = draftFromItem(timedTask({
    id: 't_1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00', done: true,
  }));
  assert.equal(draft.kind, 'task', 'a stored item with `due` is a task');
  assert.equal(draft.zone, 'America/New_York');
  assert.equal(draft.dueDate, '2027-02-22');
  assert.equal(draft.dueTime, '09:00');
  assert.equal(draft.done, true);
});

test('A-75b: a base-time shift moves the exdate keys too, and only the timed ones', () => {
  const { overrides, exdates, moved } = shiftOverrides(
    { '2027-02-23T09:00': { title: 'A' } },
    60,
    ['2027-02-27T14:00', '2027-03-01'],
  );
  assert.equal(moved, 1, 'moved still counts overrides');
  assert.deepEqual(Object.keys(overrides), ['2027-02-23T10:00']);
  assert.deepEqual(exdates, ['2027-02-27T15:00', '2027-03-01'],
    'a date-time skip moves with the series; an all-day date does not');
});

test('A-76c: toggling allDay on a recurring series never shifts overrides, and reports moved 0', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1', title: 'Weekly', start: '2027-03-08', end: '2027-03-08', allDay: true,
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-04' },
      overrides: { '2027-03-15': { title: 'Moved' } },
      exdates: [],
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Weekly', allDay: false, start: '2027-03-08T09:00', end: '2027-03-08T10:00' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 0, 'an all-day series has no time delta to carry');
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-03-15'], 'date-only keys are untouched');
});

test('A-76c: toggling a timed recurring series back to allDay reports moved 0 and keeps its keys', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
      overrides: { '2027-02-23T09:00': { title: 'Moved' } },
      exdates: [],
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Lecture', allDay: true, start: '2027-02-16', end: '2027-02-16' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 0, 'switching to allDay is not a time move');
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-02-23T09:00']);
});

test('shiftOverrides: a real time delta still shifts datetime keys and counts them', () => {
  const { overrides, moved } = shiftOverrides({
    '2027-02-23T09:00': { title: 'A', start: '2027-02-23T14:00' },
    '2027-03-02T09:00': { title: 'B' },
  }, 60);
  assert.equal(moved, 2, 'both keys shifted, so both count');
  assert.deepEqual(Object.keys(overrides).sort(), ['2027-02-23T10:00', '2027-03-02T10:00']);
  assert.equal(overrides['2027-02-23T10:00'].start, '2027-02-23T15:00');
});

test('shiftOverrides: date-only keys on an all-day series are left alone and not counted', () => {
  const { overrides, moved } = shiftOverrides({ '2027-03-15': { title: 'A' } }, 60);
  assert.equal(moved, 0, 'a bare date key never shifts');
  assert.deepEqual(overrides, { '2027-03-15': { title: 'A' } });

  const mixed = shiftOverrides({
    '2027-02-23T09:00': { title: 'A' },
    '2027-03-15': { title: 'B' },
  }, 60);
  assert.equal(mixed.moved, 1, 'only the shifted datetime override counts');
  assert.deepEqual(Object.keys(mixed.overrides).sort(), ['2027-02-23T10:00', '2027-03-15']);
});

test('A-75b: applyDraft persists the shifted exdates alongside the shifted overrides', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
      overrides: { '2027-02-23T09:00': { title: 'Moved' } },
      exdates: ['2027-02-23T09:00', '2027-03-02T09:00'],
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Lecture', start: '2027-02-16T10:00', end: '2027-02-16T11:15' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 1);
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-02-23T10:00']);
  assert.deepEqual(next.events[0].exdates, ['2027-02-23T10:00', '2027-03-02T10:00'],
    'the saved document carries the shifted skips, not the stale ones');
});

// --- H1: an occurrence's draft is that occurrence, not the series' first date (§7.4, A-39) -------

test('draftFromItem: civilStart puts the draft on that occurrence, not the series start', () => {
  const timed = timedEvent({
    id: 'e_1', title: 'Lecture', description: '', categoryId: null, color: null,
    start: '2027-01-12T09:00', end: '2027-01-12T10:15',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-04-27' },
    exdates: [], overrides: {},
  });
  const occ = draftFromItem(timed, { civilStart: '2027-02-23T09:00' });
  assert.equal(occ.start, '2027-02-23T09:00', 'the occurrence’s own start');
  assert.equal(occ.end, '2027-02-23T10:15', 'with the series duration');
  assert.equal(occ.id, 'e_1', 'still the series id');

  const moved = draftFromItem(timed, {
    civilStart: '2027-02-23T09:00',
    overrides: { title: 'Moved', start: instantOf('2027-02-23T14:00'), end: instantOf('2027-02-23T15:15') },
  });
  assert.equal(moved.title, 'Moved');
  assert.equal(moved.start, '2027-02-23T14:00', 'an override still wins over the generated time');
  assert.equal(moved.end, '2027-02-23T15:15');

  const allDay = {
    ...timed, allDay: true, start: '2027-01-11', end: '2027-01-12',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-04-26' },
  };
  delete allDay.zone;
  const day = draftFromItem(allDay, { civilStart: '2027-03-01' });
  assert.equal(day.allDay, true);
  assert.equal(day.start, '2027-03-01');
  assert.equal(day.end, '2027-03-02', 'a two-day series keeps its inclusive two-day span');

  const task = timedTask({
    id: 't_1', title: 'Quiz', dueDate: '2027-01-13', dueTime: '17:00', done: false,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-04-28' },
  });
  const due = draftFromItem(task, { kind: 'task', civilStart: '2027-02-24' });
  assert.equal(due.dueDate, '2027-02-24', 'a task occurrence is due on its own date');
  assert.equal(due.dueTime, '17:00');

  const oneOff = timedEvent({ id: 'e_2', title: 'Once', start: '2027-01-12T09:00', end: '2027-01-12T10:15' });
  assert.equal(draftFromItem(oneOff, { civilStart: '2027-02-23T09:00' }).start, '2027-01-12T09:00',
    'a non-recurring item has only its own date');
});

// --- H3: exceptions on a recurring TASK (spec §7.4; v2: `due` is the task override key) ---------

const taskSeriesDoc = () => baseDoc({
  tasks: [{
    id: 't_1', title: 'Weekly quiz', dueDate: '2027-02-17',
    recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-05-05' },
  }],
});

test('applyOverride / removeOverride: a task occurrence is customized and reverted by its due date', () => {
  const doc = taskSeriesDoc();
  const due = instantOf('2027-02-25T10:00');
  const next = applyOverride(doc, 't_1', '2027-02-24', { title: 'Midterm', due, done: true }, { now: NOW });
  const task = next.tasks[0];
  assert.deepEqual(task.overrides, { '2027-02-24': { title: 'Midterm', due } },
    'stored under the generated date, allowed keys only (`done` is series state)');
  assert.equal(task.due, '2027-02-17', 'the series is untouched');
  assert.equal(next.events.length, 0, 'nothing leaked into events');
  assert.equal(doc.tasks[0].overrides, undefined, 'the input document is not mutated');

  const reverted = removeOverride(next, 't_1', '2027-02-24', { now: NOW });
  assert.deepEqual(reverted.tasks[0].overrides, {});
});

test('skipOccurrence: a task occurrence is skipped by its date-only generated start', () => {
  const next = skipOccurrence(taskSeriesDoc(), 't_1', '2027-03-03', { now: NOW });
  assert.deepEqual(next.tasks[0].exdates, ['2027-03-03']);
  assert.throws(() => skipOccurrence(taskSeriesDoc(), 't_missing', '2027-03-03', { now: NOW }),
    (e) => e.code === 'INVALID_DOCUMENT', 'an id in neither list is still refused');
});

// --- A-75a × A-76c: an allDay toggle never re-keys, and matching never silently stops ------------
//
// Toggling "All day" changes the generated start's shape but stores the skip/override keys
// verbatim (the toggle is not a time move, moved = 0, and no key is ever dropped). The expander's
// shape tolerance (recurrence.test.js) is what keeps the user's exceptions effective across it.

const timedLectureDoc = () => baseDoc({
  events: [{
    id: 'e_1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
    overrides: { '2027-02-23T09:00': { title: 'Moved' } },
    exdates: ['2027-03-02T09:00'],
  }],
});

test('A-75a: toggling a timed series to all-day stores the keys verbatim and keeps them effective', () => {
  const { doc: next, moved, errors } = applyDraft(
    timedLectureDoc(),
    event({ id: 'e_1', title: 'Lecture', allDay: true, start: '2027-02-16', end: '2027-02-16' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 0, 'the toggle is not a time move');
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-02-23T09:00'],
    'stored verbatim — the flip never re-keys');
  assert.deepEqual(next.events[0].exdates, ['2027-03-02T09:00'], 'no skip is ever dropped');

  // The point of the defect: on the all-day item the generated start is now a bare date, and the
  // 16-char keys must still apply (shape tolerance in the expander, not a rewrite on save).
  const res = expandSeries(next.events[0], 'event', { start: '2027-02-22', endExclusive: '2027-03-08' }, { firstDayOfWeek: 1 });
  const tuesdays = res.occurrences.filter((o) => o.civilStart.startsWith('2027-02-23') || o.civilStart.startsWith('2027-03-02'));
  assert.deepEqual(tuesdays.map((o) => [o.civilStart, o.overridden]), [['2027-02-23', true]],
    'the override still customises 02-23 and the stale datetime skip still suppresses 03-02');
});

test('A-75a: toggling an all-day series to timed stores the keys verbatim and keeps them effective', () => {
  const doc = baseDoc({
    events: [{
      id: 'e_1', title: 'Weekly', start: '2027-03-08', end: '2027-03-08', allDay: true,
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-04' },
      overrides: { '2027-03-15': { title: 'Moved' } },
      exdates: ['2027-03-22'],
    }],
  });
  const { doc: next, moved, errors } = applyDraft(
    doc,
    event({ id: 'e_1', title: 'Weekly', allDay: false, start: '2027-03-08T09:00', end: '2027-03-08T10:00' }),
    { zone: ZONE, now: NOW },
  );
  assert.deepEqual(errors, []);
  assert.equal(moved, 0);
  assert.deepEqual(Object.keys(next.events[0].overrides), ['2027-03-15']);
  assert.deepEqual(next.events[0].exdates, ['2027-03-22']);

  const res = expandSeries(projectItem(next.events[0], 'event', ZONE).item, 'event', { start: '2027-03-14', endExclusive: '2027-03-28' }, { firstDayOfWeek: 1 });
  assert.deepEqual(res.occurrences.map((o) => [o.civilStart, o.overridden]), [['2027-03-15T09:00', true]],
    'the date-only keys still apply against the 16-char generated start');
});

test('removeOverride: after an all-day toggle the sheet can still revert the stale-shaped key', () => {
  const { doc: flipped } = applyDraft(
    timedLectureDoc(),
    event({ id: 'e_1', title: 'Lecture', allDay: true, start: '2027-02-16', end: '2027-02-16' }),
    { zone: ZONE, now: NOW },
  );
  // The sheet reverts by the occurrence's own key, which after the toggle is date-only.
  const reverted = removeOverride(flipped, 'e_1', '2027-02-23', { now: NOW });
  assert.deepEqual(reverted.events[0].overrides, {},
    'the stale datetime key goes with the date-only revert');
});

test('removeOverride: a task never reverts across key shapes (H4)', () => {
  const next = applyOverride(taskSeriesDoc(), 't_1', '2027-02-24', { title: 'Midterm' }, { now: NOW });
  const kept = removeOverride(next, 't_1', '2027-02-24T09:00', { now: NOW });
  assert.deepEqual(kept.tasks[0].overrides, { '2027-02-24': { title: 'Midterm' } },
    'tasks have no all-day toggle, so their keys keep exact semantics');
});

});

describe("occurrence-scope", async () => {
/**
 * occurrence-scope.test.js — saving from a sheet opened on ONE occurrence of a series (§6.2 scope
 * choice, §7.4).
 *
 * Three review findings, each reproduced on the pre-fix tree before it was fixed:
 *  - "All occurrences" after a time / all-day / end edit copied the clicked occurrence's DATE into
 *    the series start, silently re-anchoring the series (every earlier occurrence vanished), and an
 *    end-only edit stretched every occurrence across weeks. Schedule edits are now base-relative;
 *    the two cases with no single honest meaning are refused with a message instead of guessed.
 *  - "This occurrence" wrote a FULL override on every save: an unmodified Save marked the occurrence
 *    "different from the rest", and a title edit froze its description, category and duration.
 *  - A task due time inside a DST gap was stored in document mode, on create and on an occurrence.
 *
 * Under the v2 storage model (docs/timezone-migration-plan.md §6.1) the form edits the ITEM's own
 * zone in every display mode, so assertions read the stored item's civil projection (`local`) and,
 * where the stored form itself is the point, the raw v2 item (`raw`).
 */


globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');
const {
  MESSAGES,
  seriesDraftFromOccurrence,
  saveOccurrence,
  applyDraft,
  draftFromItem,
  validateDraft,
} = await import('../../src/calloy/mutate.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
});

function mount(options = {}) {
  const host = fakeDocument.createElement('div');
  host.clientWidth = 1200;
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

/** The semester fixture with settings patched (e.g. device display mode). */
function semester(settings = {}) {
  const data = JSON.parse(fixtureText('semester-2027'));
  Object.assign(data.settings, settings);
  return JSON.stringify(data);
}

const field = (host, label) => [...findAll(host, 'ntcal-input'), ...findAll(host, 'ntcal-checkbox')]
  .find((n) => n.getAttribute('aria-label') === label);
const sheet = (host) => findOne(host, 'ntcal-sheet');
const errorText = (host) => findAll(host, 'ntcal-sheet-errors').map((n) => n.textContent).join(' ');

/** Change an input the way a browser reports it: the value, then `change` (duration preservation runs). */
function set(host, label, value) {
  const input = field(host, label);
  assert.ok(input, `a "${label}" input is rendered`);
  if (typeof value === 'boolean') input.checked = value;
  else input.value = value;
  input.dispatchEvent({ type: 'change' });
}

function pickScope(host, value) {
  const radio = findAll(host, 'ntcal-radio')
    .find((r) => (r.getAttribute('name') ?? '').includes('ntcal-sheet-scope') && r.getAttribute('value') === value);
  assert.ok(radio, `a "${value}" scope radio is rendered`);
  radio.checked = true;
  radio.dispatchEvent({ type: 'change' });
}

async function save(host) {
  findOne(host, 'ntcal-sheet-save').click();
  await Promise.resolve();
}

/** The stored v2 item, as committed. */
const raw = (cal, id) => {
  const doc = JSON.parse(cal.getData());
  return doc.events.find((e) => e.id === id) ?? doc.tasks.find((t) => t.id === id);
};
/** The stored item's civil projection in its own zone: `start`/`end` or `dueDate`/`dueTime`, civil override bounds. */
const local = (cal, id) => {
  const item = raw(cal, id);
  return projectItem(item, isTaskItem(item) ? 'task' : 'event', 'America/New_York').item;
};
const count = (cal, id) => cal.getOccurrences({ start: '2027-01-01', endExclusive: '2027-06-01' })
  .filter((o) => o.itemId === id).length;

// The fixture's daily journal: base 2027-01-18 21:00–21:15 until 2027-02-28, one exdate
// (2027-01-25) and one override (2027-02-02 moved to 22:00, retitled). 41 occurrences.
const JOURNAL = 'e_journal';
const PLAIN = 'e_journal@2027-02-16T21:00';
const OVERRIDDEN = 'e_journal@2027-02-02T21:00';
const JOURNAL_COUNT = 41;

// --- "All occurrences" from an occurrence sheet: base-relative schedule edits --------------------

test('All occurrences: a start-time edit on a later occurrence keeps the series start date', async () => {
  const { host, cal, commits } = mount();
  assert.equal(count(cal, JOURNAL), JOURNAL_COUNT);
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(host, 'series');
  set(host, 'Start time', '22:00'); // the sheet moves the end with it (duration preserved)
  await save(host);

  assert.equal(commits.length, 1, 'one onCommit');
  const item = local(cal, JOURNAL);
  assert.equal(item.start, '2027-01-18T22:00', 'the series keeps its own date — not re-anchored on Feb 16');
  assert.equal(item.end, '2027-01-18T22:15', 'and its 15-minute duration');
  assert.equal(count(cal, JOURNAL), JOURNAL_COUNT, 'no occurrence vanished');
  // A-40: the base time moved +60, so exception keys move with it.
  assert.deepEqual(item.exdates, ['2027-01-25T22:00']);
  assert.deepEqual(Object.keys(item.overrides), ['2027-02-02T22:00']);
});

test('All occurrences: an end-only edit changes the duration, never a weeks-long span', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(host, 'series');
  set(host, 'End time', '21:45');
  await save(host);

  const item = local(cal, JOURNAL);
  assert.equal(item.start, '2027-01-18T21:00');
  assert.equal(item.end, '2027-01-18T21:45', 'the base end is on the base date (was 2027-02-16T21:45: 29 days long)');
  const feb16 = cal.getOccurrences({ start: '2027-02-16', endExclusive: '2027-02-17' }).find((o) => o.itemId === JOURNAL);
  assert.deepEqual([feb16.start.time, feb16.endExclusive.date, feb16.endExclusive.time], ['21:00', '2027-02-16', '21:45']);
});

test('All occurrences: ticking All day on a later occurrence makes the series all-day from its own start', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(host, 'series');
  set(host, 'All day', true);
  await save(host);

  const item = local(cal, JOURNAL);
  assert.equal(item.allDay, true);
  assert.equal(item.start, '2027-01-18', 'the series start date is kept');
  assert.equal(item.end, '2027-01-18', 'a one-day all-day span');
  assert.equal(count(cal, JOURNAL), JOURNAL_COUNT);
});

test('All occurrences: a weekly series keeps its first week when edited from a later weekday', async () => {
  const { host, cal } = mount();
  const before = count(cal, 'e_chem_lec');
  cal.openSheet({ kind: 'occurrence', key: 'e_chem_lec@2027-02-18T09:00' }); // a Thursday
  pickScope(host, 'series');
  set(host, 'Start time', '10:00');
  await save(host);

  const item = local(cal, 'e_chem_lec');
  assert.equal(item.start, '2027-01-19T10:00', 'still starts Tue Jan 19 — not Thu Feb 18');
  assert.equal(item.end, '2027-01-19T11:15');
  assert.equal(count(cal, 'e_chem_lec'), before, 'every Tue/Thu occurrence is still there');
});

test('All occurrences: a time edit on a CUSTOMIZED occurrence is refused, nothing is written', async () => {
  const { host, cal, commits } = mount();
  const before = cal.getData();
  cal.openSheet({ kind: 'occurrence', key: OVERRIDDEN }); // shows its own 22:00
  pickScope(host, 'series');
  set(host, 'Start time', '23:00');
  await save(host);

  assert.ok(sheet(host), 'the sheet stays open');
  assert.match(errorText(host), /changed separately/, 'and says why');
  assert.equal(cal.getData(), before, 'the document is untouched');
  assert.equal(commits.length, 0);
});

test('All occurrences: a title edit on a customized occurrence still applies to the series', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: OVERRIDDEN });
  pickScope(host, 'series');
  set(host, 'Description', 'Five minutes');
  await save(host);

  assert.equal(sheet(host), null, 'saved and closed');
  const item = local(cal, JOURNAL);
  assert.equal(item.description, 'Five minutes');
  assert.equal(item.start, '2027-01-18T21:00');
  assert.equal(item.overrides['2027-02-02T21:00'].start, '2027-02-02T22:00', 'the customization survives');
});

test('All occurrences: a new DATE on a later occurrence is refused; on the first occurrence it moves the series', async () => {
  const later = mount();
  const before = later.cal.getData();
  later.cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(later.host, 'series');
  set(later.host, 'Start date', '2027-02-17');
  await save(later.host);
  assert.ok(sheet(later.host), 'refused: the sheet stays open');
  assert.match(errorText(later.host), /can’t be applied to all occurrences/);
  assert.equal(later.cal.getData(), before, 'nothing written');

  const first = mount();
  first.cal.openSheet({ kind: 'occurrence', key: 'e_journal@2027-01-18T21:00' });
  pickScope(first.host, 'series');
  set(first.host, 'Start date', '2027-01-20');
  await save(first.host);
  assert.equal(sheet(first.host), null, 'the first occurrence IS the series start — saved');
  const item = local(first.cal, JOURNAL);
  assert.equal(item.start, '2027-01-20T21:00', 'the explicit date edit is applied as typed');
  assert.equal(item.end, '2027-01-20T21:15');
});

test('All occurrences with Repeats switched off: an explicit date is applied as typed', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  set(host, 'Repeat', ''); // Repeats off: the scope chooser hides and the save is item-level
  set(host, 'Start date', '2027-02-20');
  await save(host);

  const item = local(cal, JOURNAL);
  assert.equal(item.recurrence, null, 'a one-off now');
  assert.equal(item.start, '2027-02-20T21:00', 'on the date the user typed');
  assert.equal(item.end, '2027-02-20T21:15');
});

test('All occurrences: a recurring TASK keeps its series due date when its time is edited from a later occurrence', async () => {
  const { host, cal } = mount({ date: '2027-03-10' });
  const before = count(cal, 't_journal_task');
  cal.openSheet({ kind: 'occurrence', key: 't_journal_task@2027-03-10' });
  pickScope(host, 'series');
  set(host, 'Due time', '18:00');
  await save(host);

  const task = local(cal, 't_journal_task');
  assert.equal(task.dueDate, '2027-02-17', 'the series due date is kept');
  assert.equal(task.dueTime, '18:00');
  assert.equal(count(cal, 't_journal_task'), before);
  assert.ok(task.completions['2027-02-24'], 'completions keyed by earlier dates stay meaningful');
});

test('All occurrences: a recurring TASK\'s due DATE moved on a later occurrence is refused, not re-anchored', async () => {
  const { host, cal } = mount({ date: '2027-03-10' });
  const before = cal.getData();
  cal.openSheet({ kind: 'occurrence', key: 't_journal_task@2027-03-10' });
  pickScope(host, 'series');
  set(host, 'Due date', '2027-03-11');
  await save(host);

  assert.ok(sheet(host), 'refused: the sheet stays open');
  assert.match(errorText(host), /can’t be applied to all occurrences/);
  assert.equal(cal.getData(), before, 'the series still starts Feb 17 and keeps its Feb 24 completion');
});

// --- device display mode: the form edits the ITEM zone (plan §6.1, replacing review #7) ----------
//
// v1 converted the form into the device zone and back. Under v2 the form shows the item in its own
// zone in every display mode — the zone its picker shows and the zone an edit is stored in — so the
// device zone only changes where the grid draws the occurrence (O-3). These four tests are the
// deliberate rewrite of the v1 device-mode contract (plan §11.2).

test('device mode: the form shows the item zone, and a time edit stores that base time on the same base date', async () => {
  const { host, cal } = mount({ data: semester({ zoneDisplay: 'device' }), zone: 'Europe/London' });
  const shown = cal.getOccurrences({ start: '2027-02-17', endExclusive: '2027-02-18' }).find((o) => o.key === PLAIN);
  assert.deepEqual([shown.start.date, shown.start.time], ['2027-02-17', '02:00'], 'the grid shows NY 21:00 Feb 16 as London 02:00 Feb 17');
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  assert.equal(field(host, 'Start date').value, '2027-02-16', 'the form shows the item zone (New York), not the display zone');
  assert.equal(field(host, 'Start time').value, '21:00');
  pickScope(host, 'series');
  set(host, 'Start time', '22:00');
  await save(host);

  const item = local(cal, JOURNAL);
  assert.equal(item.start, '2027-01-18T22:00', 'NY 22:00, on the series\' own date');
  assert.equal(raw(cal, JOURNAL).zone, 'America/New_York', 'the item zone is unchanged by the display mode');
  assert.equal(count(cal, JOURNAL), JOURNAL_COUNT);
  const after = cal.getOccurrences({ start: '2027-02-17', endExclusive: '2027-02-18' }).find((o) => o.key === 'e_journal@2027-02-16T22:00');
  assert.deepEqual([after.start.date, after.start.time], ['2027-02-17', '03:00'], 'and London now shows 03:00');
});

test('device mode: a typed time is never re-read across the display zone\'s midnight', async () => {
  const { host, cal } = mount({ data: semester({ zoneDisplay: 'device' }), zone: 'Europe/London' });
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(host, 'series');
  set(host, 'Start time', '01:00'); // NY 01:00 on the series' own date — v1 read this as London 01:00
  await save(host);

  assert.equal(sheet(host), null, 'saved');
  const item = local(cal, JOURNAL);
  assert.equal(item.start, '2027-01-18T01:00', 'exactly what was typed, in the item zone');
  const feb16 = cal.getOccurrences({ start: '2027-02-16', endExclusive: '2027-02-17' }).filter((o) => o.itemId === JOURNAL);
  assert.deepEqual(feb16.map((o) => [o.key, o.start.time]), [['e_journal@2027-02-16T01:00', '06:00']],
    'London shows NY 01:00 as 06:00 the same day');
});

test('device mode: a midnight-crossing base move carries the exceptions by the full civil delta (§7.4, A-40/A-75)', async () => {
  const { host, cal } = mount({ data: semester({ zoneDisplay: 'device' }), zone: 'Europe/London' });
  cal.openSheet({ kind: 'occurrence', key: 'e_journal@2027-01-18T21:00' }); // the first occurrence
  pickScope(host, 'series');
  set(host, 'Start date', '2027-01-19');
  set(host, 'Start time', '01:00'); // NY 21:00 → next-day 01:00: +4 h
  await save(host);

  const item = local(cal, JOURNAL);
  assert.equal(item.start, '2027-01-19T01:00');
  // The exceptions move with the occurrences they were made for: the delta is the FULL civil
  // movement (+4 h), not the −20 h a time-only difference would compute.
  assert.deepEqual(item.exdates, ['2027-01-26T01:00'], 'the skip moved with its occurrence — it must not resurrect');
  assert.deepEqual(Object.keys(item.overrides), ['2027-02-03T01:00']);
  assert.equal(item.overrides['2027-02-03T01:00'].start, '2027-02-03T02:00', 'the override kept its offset from the base, in local time');
  assert.equal(raw(cal, JOURNAL).overrides['2027-02-03T01:00'].start, instantOf('2027-02-03T02:00'), 'stored as an instant');
  // The shifted skip suppresses exactly the occurrence it was made for, and nothing else.
  const own = (start, end) => cal.getOccurrences({ start, endExclusive: end }).filter((o) => o.itemId === JOURNAL);
  assert.deepEqual(own('2027-01-26', '2027-01-27').map((o) => o.key), [],
    'the skipped Jan 26 occurrence (NY 01:00 = London 06:00, the same date) is gone');
  assert.deepEqual(own('2027-01-25', '2027-01-26').map((o) => o.key), ['e_journal@2027-01-25T01:00'], 'its neighbours are not');
  assert.deepEqual(own('2027-01-27', '2027-01-28').map((o) => o.key), ['e_journal@2027-01-27T01:00']);
});

test('device mode: Until earlier than the clicked occurrence but after the series start is accepted', async () => {
  const { host, cal } = mount({ data: semester({ zoneDisplay: 'device' }), zone: 'Europe/London' });
  cal.openSheet({ kind: 'occurrence', key: PLAIN });
  pickScope(host, 'series');
  set(host, 'Repeat until', '2027-02-10');
  await save(host);

  assert.equal(errorText(host), '', 'not "Until must be on or after Feb 17" — that is the clicked date, not the series start');
  assert.equal(local(cal, JOURNAL).recurrence.until, '2027-02-10');
});

// --- "This occurrence": only what differs from the series is stored -------------------------------

test('This occurrence: an unmodified Save writes nothing and fires no onCommit', async () => {
  const { host, cal, commits } = mount();
  const before = cal.getData();
  cal.openSheet({ kind: 'occurrence', key: 'e_chem_lec@2027-02-18T09:00' });
  await save(host);

  assert.equal(sheet(host), null, 'the sheet closes');
  assert.equal(cal.getData(), before, 'no override was added');
  assert.equal(commits.length, 0, 'no onCommit');
  const occ = cal.getOccurrences({ start: '2027-02-18', endExclusive: '2027-02-19' }).find((o) => o.itemId === 'e_chem_lec');
  assert.equal(occ.overridden, false, 'the occurrence is not "different from the rest"');
});

test('This occurrence: a title edit stores only the title, so later series edits still reach the occurrence', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: 'e_chem_lec@2027-02-18T09:00' });
  set(host, 'Title', 'Chem (room 2)');
  await save(host);
  assert.deepEqual(local(cal, 'e_chem_lec').overrides, { '2027-02-18T09:00': { title: 'Chem (room 2)' } });

  cal.openSheet({ kind: 'event', id: 'e_chem_lec' });
  set(host, 'Description', 'New syllabus');
  set(host, 'End time', '10:45');
  await save(host);

  const occ = cal.getOccurrences({ start: '2027-02-18', endExclusive: '2027-02-19' }).find((o) => o.itemId === 'e_chem_lec');
  assert.equal(occ.title, 'Chem (room 2)', 'the customization stays');
  assert.equal(occ.description, 'New syllabus', 'the series description reaches it');
  assert.equal(occ.endExclusive.time, '10:45', 'and so does the series duration');
});

test('This occurrence: setting a customized field back to the series value removes the override', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: OVERRIDDEN });
  set(host, 'Title', 'Daily journal');
  set(host, 'Start time', '21:00'); // the sheet moves the end back with it
  await save(host);

  assert.deepEqual(local(cal, JOURNAL).overrides, {}, 'nothing differs any more: no override');
});

test('This occurrence: a time move stores the whole schedule as one unit', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'occurrence', key: 'e_chem_lec@2027-02-18T09:00' });
  set(host, 'Start time', '14:00');
  await save(host);
  assert.deepEqual(raw(cal, 'e_chem_lec').overrides, {
    '2027-02-18T09:00': { allDay: false, start: instantOf('2027-02-18T14:00'), end: instantOf('2027-02-18T15:15') },
  }, 'timed override bounds are stored as instants (plan T-5)');
});

// --- task due time in a DST gap (§4.4: an impossible value is never stored) ------------------------

test('task due time in a DST gap is refused in document mode, with a one-click fix', async () => {
  const { host, cal } = mount();
  cal.openSheet({ kind: 'new', itemKind: 'task', date: '2027-03-14' });
  set(host, 'Title', 'Gap task');
  set(host, 'Due time', '02:30');
  await save(host);

  assert.ok(sheet(host), 'refused');
  assert.match(errorText(host), /2:30 AM does not exist on Mar 14 in America\/New_York\. Use 3:30 AM\./);
  assert.equal(JSON.parse(cal.getData()).tasks.some((t) => t.title === 'Gap task'), false, 'nothing stored');

  // One-click accept (A-79) fills the Due time input and saves in the same click.
  findOne(host, 'ntcal-sheet-suggest').click();
  await Promise.resolve();
  assert.equal(sheet(host), null, 'accepted and saved');
  const task = JSON.parse(cal.getData()).tasks.find((t) => t.title === 'Gap task');
  assert.deepEqual([task.due, task.zone], [instantOf('2027-03-14T03:30'), 'America/New_York']);
});

test('task due time in a DST gap is refused on a "This occurrence" save too', async () => {
  const { host, cal } = mount({ date: '2027-03-10' });
  const before = cal.getData();
  cal.openSheet({ kind: 'occurrence', key: 't_journal_task@2027-03-10' });
  set(host, 'Due date', '2027-03-14');
  set(host, 'Due time', '02:30');
  await save(host);

  assert.ok(sheet(host), 'refused');
  assert.match(errorText(host), /does not exist on Mar 14/);
  assert.equal(cal.getData(), before, 'no override stored');
});

// --- the pure layer --------------------------------------------------------------------------------

/** A stored v2 series from local civil values (New York); civil override bounds become instants. */
const series = (over = {}) => localEvent({
  id: 'e', title: 'Lecture', description: '', categoryId: null, color: null,
  start: '2027-01-12T09:00', end: '2027-01-12T10:15', allDay: false,
  recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-04-27' },
  exdates: [], overrides: {}, ...over,
});
const typed = (item, key, patch) => ({ ...draftFromItem(item, { civilStart: key }), ...patch });

test('seriesDraftFromOccurrence: time-only, all-day and end-only edits land on the base date', () => {
  const item = series();
  const key = '2027-02-23T09:00';
  const time = seriesDraftFromOccurrence(item, key, typed(item, key, { start: '2027-02-23T11:00', end: '2027-02-23T12:15' }), { changed: ['start', 'end'] });
  assert.deepEqual([time.draft.start, time.draft.end], ['2027-01-12T11:00', '2027-01-12T12:15']);

  const allDay = seriesDraftFromOccurrence(item, key, typed(item, key, { allDay: true, start: '2027-02-23', end: '2027-02-24' }), { changed: ['allDay', 'start', 'end'] });
  assert.deepEqual([allDay.draft.allDay, allDay.draft.start, allDay.draft.end], [true, '2027-01-12', '2027-01-13'], 'a two-day all-day span');

  const overnight = seriesDraftFromOccurrence(item, key, typed(item, key, { end: '2027-02-24T01:00' }), { changed: ['end'] });
  assert.deepEqual([overnight.draft.start, overnight.draft.end], ['2027-01-12T09:00', '2027-01-13T01:00'], 'an overnight end stays one night long');

  const untouched = seriesDraftFromOccurrence(item, key, typed(item, key, { title: 'Renamed' }), { changed: ['title'] });
  assert.deepEqual([untouched.draft.title, untouched.draft.start], ['Renamed', '2027-01-12T09:00']);
});

test('seriesDraftFromOccurrence: an all-day series made timed from a later occurrence starts on its own date', () => {
  const item = series({ allDay: true, start: '2027-01-12', end: '2027-01-12' });
  const key = '2027-02-23';
  const out = seriesDraftFromOccurrence(item, key, typed(item, key, { allDay: false, start: '2027-02-23T08:00', end: '2027-02-23T09:30' }), { changed: ['allDay', 'start', 'end'] });
  assert.deepEqual([out.draft.allDay, out.draft.start, out.draft.end], [false, '2027-01-12T08:00', '2027-01-12T09:30']);
});

test('seriesDraftFromOccurrence: the ambiguous cases are refused, not guessed', () => {
  const key = '2027-02-23T09:00';
  const moved = series({ overrides: { [key]: { start: '2027-02-23T13:00', end: '2027-02-23T14:15' } } });
  const a = seriesDraftFromOccurrence(moved, key, { ...draftFromItem(moved, { civilStart: key, overrides: moved.overrides[key] }), start: '2027-02-23T15:00', end: '2027-02-23T16:15' }, { changed: ['start', 'end'] });
  assert.deepEqual(a.errors, [{ field: 'start', message: MESSAGES.seriesTimeFromOverridden }]);

  const titled = series({ overrides: { [key]: { title: 'Guest lecture' } } });
  const b = seriesDraftFromOccurrence(titled, key, typed(titled, key, { start: '2027-02-23T10:00', end: '2027-02-23T11:15' }), { changed: ['start', 'end'] });
  assert.deepEqual(b.errors, [], 'a title-only customization leaves the schedule unambiguous');
  assert.equal(b.draft.start, '2027-01-12T10:00');

  const item = series();
  const c = seriesDraftFromOccurrence(item, key, typed(item, key, { start: '2027-02-24T09:00', end: '2027-02-24T10:15' }), { changed: ['start', 'end'], dateMoved: true });
  assert.deepEqual(c.errors, [{ field: 'start', message: MESSAGES.seriesDateFromOccurrence }]);

  const task = localTask({ id: 't', title: 'T', dueDate: '2027-01-13', dueTime: null, recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-04-28' } });
  const d = seriesDraftFromOccurrence(task, '2027-02-24', { ...draftFromItem(task, { civilStart: '2027-02-24' }), dueDate: '2027-02-25' }, { changed: ['dueDate'], dateMoved: true });
  assert.deepEqual(d.errors, [{ field: 'dueDate', message: MESSAGES.seriesDateFromOccurrence }]);
});

test('seriesDraftFromOccurrence: an invalid typed span reaches validation as typed, so nothing is stored', () => {
  const item = series();
  const key = '2027-02-23T09:00';
  const out = seriesDraftFromOccurrence(item, key, typed(item, key, { end: '2027-02-23T08:00' }), { changed: ['end'] });
  assert.equal(out.draft.end, '2027-02-23T08:00');
  const doc = docWith({ events: [item] });
  const result = applyDraft(doc, out.draft, { zone: 'America/New_York' });
  assert.equal(result.doc, doc, 'rejected');
  assert.equal(result.errors[0].field, 'end');
});

test('seriesDraftFromOccurrence: a staged new category reaches a series that had none', () => {
  const item = series();
  const key = '2027-02-23T09:00';
  const out = seriesDraftFromOccurrence(item, key, typed(item, key, { categoryId: 'c_new' }), { changed: ['newCategory'] });
  assert.equal(out.draft.categoryId, 'c_new');
});

test('saveOccurrence: minimal records, no-op detection, and the stale-shape key is replaced', () => {
  const key = '2027-02-23T09:00';
  const item = series();
  const doc = docWith({ events: [item] });
  assert.equal(saveOccurrence(doc, 'e', key, draftFromItem(item, { civilStart: key })), doc, 'unchanged → same document');

  const renamed = saveOccurrence(doc, 'e', key, typed(item, key, { title: '  Room 2  ' }));
  assert.deepEqual(renamed.events[0].overrides, { [key]: { title: 'Room 2' } });
  assert.equal(saveOccurrence(renamed, 'e', key, typed(item, key, { title: 'Room 2' })), renamed, 'saving it again is a no-op');

  // A date-only key left by an allDay flip is the one in effect (A-75a): the save replaces it.
  const stale = docWith({ events: [series({ overrides: { '2027-02-23': { title: 'Old', color: 'rose' } } })] });
  const next = saveOccurrence(stale, 'e', key, typed(item, key, { title: 'New', color: 'rose' }));
  assert.deepEqual(next.events[0].overrides, { [key]: { title: 'New', color: 'rose' } });
  const reverted = saveOccurrence(stale, 'e', key, typed(item, key, {}));
  assert.deepEqual(reverted.events[0].overrides, {}, 'back to the series values: the override is gone');
});

test('saveOccurrence: a task occurrence stores `due` only when its schedule changes', () => {
  const task = localTask({ id: 't', title: 'T', description: '', categoryId: null, color: null, dueDate: '2027-01-13', dueTime: null, done: false, recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-04-28' }, completions: {} });
  const doc = docWith({ settings: { timezone: 'America/New_York' }, tasks: [task] });
  const base = draftFromItem(task, { civilStart: '2027-02-24', zone: 'America/New_York' });
  assert.deepEqual(saveOccurrence(doc, 't', '2027-02-24', { ...base, title: 'Quiz' }).tasks[0].overrides, { '2027-02-24': { title: 'Quiz' } });
  assert.deepEqual(saveOccurrence(doc, 't', '2027-02-24', { ...base, dueDate: '2027-02-25' }).tasks[0].overrides,
    { '2027-02-24': { due: '2027-02-25' } }, 'a date-only occurrence stores a date');
  const timed = saveOccurrence(doc, 't', '2027-02-24', { ...base, dueTime: '10:00' }, { zone: 'America/New_York' });
  assert.deepEqual(timed.tasks[0].overrides, { '2027-02-24': { due: instantOf('2027-02-24T10:00') } },
    'a timed occurrence stores an instant');
  assert.equal(timed.tasks[0].zone, 'America/New_York', 'a floating series that gains a timed occurrence gains its zone (plan §7.3)');
});

// --- applyDraft: the exception carry uses the FULL civil delta (§7.4, A-40, A-75) ----------------

/** The journal-shaped series the shift rules are stated against: base 21:00, one skip, one override. */
const journalSeries = (over = {}) => localEvent({
  id: 'e_journal', title: 'Daily journal', description: '', categoryId: null, color: null,
  allDay: false, start: '2027-01-18T21:00', end: '2027-01-18T21:15',
  recurrence: { freq: 'daily', interval: 1, until: '2027-02-28' },
  exdates: ['2027-01-25T21:00'],
  overrides: { '2027-02-02T21:00': { title: 'Daily journal (moved later)', start: '2027-02-02T22:00', end: '2027-02-02T22:15' } },
  ...over,
});
const moveBase = (item, start, end) => applyDraft(
  docWith({ events: [item] }),
  { ...draftFromItem(item), start, end },
  { zone: 'America/New_York' },
);

test('applyDraft: a base move that crosses midnight shifts exceptions by the full delta, not the time-only one', () => {
  const r = moveBase(journalSeries(), '2027-01-19T01:00', '2027-01-19T01:15'); // +4 h
  assert.equal(r.item.recurrence.localStart, '2027-01-19T01:00');
  assert.equal(r.moved, 1, 'the customized occurrence is reported as moved');
  assert.deepEqual(r.item.exdates, ['2027-01-26T01:00'], '−20 h would park the skip on Jan 25 01:00 and resurrect it');
  assert.deepEqual(r.item.overrides, {
    '2027-02-03T01:00': { title: 'Daily journal (moved later)', start: instantOf('2027-02-03T02:00'), end: instantOf('2027-02-03T02:15') },
  });
});

test('applyDraft: an explicit multi-day move carries exceptions by the whole span', () => {
  const r = moveBase(journalSeries(), '2027-01-20T09:00', '2027-01-20T09:15'); // +36 h
  assert.equal(r.item.recurrence.localStart, '2027-01-20T09:00');
  assert.equal(r.moved, 1);
  assert.deepEqual(r.item.exdates, ['2027-01-27T09:00'], 'the skip keeps its day-offset from the series start');
  assert.deepEqual(r.item.overrides, {
    '2027-02-04T09:00': { title: 'Daily journal (moved later)', start: instantOf('2027-02-04T10:00'), end: instantOf('2027-02-04T10:15') },
  });
});

test('applyDraft: a date-only base move leaves every exception key where it is', () => {
  // A date-only move is not a base-TIME change (§7.4): the keys still match the occurrences they
  // were made for — a weekly rule keeps its weekdays, a daily rule still covers the same dates —
  // so shifting them would skip or re-customise the wrong days.
  const r = moveBase(journalSeries(), '2027-01-20T21:00', '2027-01-20T21:15');
  assert.equal(r.item.recurrence.localStart, '2027-01-20T21:00');
  assert.equal(r.moved, 0);
  assert.deepEqual(r.item.exdates, ['2027-01-25T21:00']);
  assert.deepEqual(Object.keys(r.item.overrides), ['2027-02-02T21:00']);
  assert.equal(r.item.overrides['2027-02-02T21:00'].start, instantOf('2027-02-02T22:00'), 'the stored instant is untouched');
});

test('validateDraft: a task due time in a DST gap is an error in every zone it is checked in', () => {
  const draft = { kind: 'task', title: 'T', dueDate: '2027-03-14', dueTime: '02:30', recurrence: null };
  const ny = validateDraft(draft, { zone: 'America/New_York' });
  assert.equal(ny.errors.length, 1);
  assert.deepEqual(ny.errors[0].suggest, { field: 'dueTime', value: '03:30' });
  assert.equal(validateDraft(draft, { zone: 'Europe/London' }).errors.length, 0, 'London has no gap that night');
  assert.equal(validateDraft({ ...draft, dueTime: null }, { zone: 'America/New_York' }).errors.length, 0, 'a date-only task has no time to check');
});

test('RDATE-only items support per-occurrence overrides, per-date task completion, and clearing rdates', () => {
  const doc = docWithLocal({
    events: [{
      id: 'ev_r', title: 'Pop-up', start: '2027-01-15T09:00', end: '2027-01-15T10:00',
      allDay: false, recurrence: null, rdates: ['2027-01-16T09:00'],
    }],
    tasks: [{
      id: 'tk_r', title: 'Checklist', dueDate: '2027-01-15', dueTime: null,
      recurrence: null, rdates: ['2027-01-16'],
    }],
  });
  const overridden = applyOverride(doc, 'ev_r', '2027-01-16T09:00', { title: 'Day 2' }, { zone: 'UTC' });
  assert.equal(overridden.events[0].overrides['2027-01-16T09:00'].title, 'Day 2');

  const toggled = toggleTaskDone(doc, 'tk_r', '2027-01-16', { zone: 'UTC' });
  assert.ok(!toggled.tasks[0].done, 'series-level done stays unset/false');
  assert.ok(toggled.tasks[0].completions['2027-01-16'], 'only the toggled date is marked done');
  assert.equal(toggled.tasks[0].completions['2027-01-15'], undefined);

  const cleared = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: 'UTC' }), rdates: [] }, { zone: 'UTC' });
  assert.equal(cleared.errors.length, 0);
  assert.equal(cleared.item.rdates, undefined, 'passing rdates: [] removes stored rdates');
});

});
