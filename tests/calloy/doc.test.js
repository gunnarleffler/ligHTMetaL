/** Consolidated CALloy tests: doc.test.js, task-recurrence.test.js */
import assert from 'node:assert/strict';
import { test, describe } from "node:test";
import { parseDocument, normalize, serialize, validate, emptyDocument, LIMITS } from "../../src/calloy/doc.js";
import { CalendarError } from "../../src/calloy/error.js";
import { buildModel } from "../../src/calloy/model.js";
import { resolveZone, todayInZone, civilToInstant, civilDateFromOrdinal, dayOrdinal } from "../../src/calloy/dates.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeDocument, findAll, findOne } from "./fake-dom.js";
import { fixtureText, docWith, docWithLocal, localEvent, timedEvent, timedTask, instantOf, REPO } from "./helpers.js";

describe("doc", async () => {
/**
 * doc.test.js — spec §3, scenarios A-21, A-30, §3.5 limits, §3.6 forward compatibility,
 * plus the §10.4 document-robustness rows A-22…A-27 and A-29 (mounted through the fake DOM), and the
 * v2 load rules of docs/timezone-migration-plan.md §4.3 (UTC instants, item zones, series anchors).
 *
 * Literals written as LOCAL civil times go through `docWithLocal` / `localEvent` (test/helpers.js),
 * which store them as v2 instants in the item zone; tests about the stored grammar itself write the
 * v2 shape directly.
 */


globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

test('A-30: serialize(normalize(parse(x))) is byte-stable across repeated round-trips', () => {
  for (const name of ['semester-2027', 'dst-edge']) {
    const a = serialize(normalize(parseDocument(fixtureText(name)), [], { zone: 'America/New_York' }));
    const b = serialize(normalize(parseDocument(a), [], { zone: 'America/New_York' }));
    const c = serialize(normalize(parseDocument(b), [], { zone: 'America/Los_Angeles' }));
    assert.equal(a, b, `${name} must round-trip byte-identically`);
    assert.equal(b, c, `${name} must not depend on the reader's device zone`);
    assert.ok(a.endsWith('\n'), 'one trailing newline');
    assert.equal(a.endsWith('\n\n'), false, 'no trailing blank line');
  }
});

test('A-30: canonical output uses documented key order', () => {
  const doc = normalize(docWith(), [], { zone: 'UTC' });
  const text = serialize(doc);
  const keys = Object.keys(JSON.parse(text));
  assert.deepEqual(keys, ['format', 'version', 'uid', 'settings', 'categories', 'events', 'tasks']);
  const settingsKeys = Object.keys(JSON.parse(text).settings);
  assert.deepEqual(settingsKeys, [
    'timezone', 'firstDayOfWeek', 'defaultView', 'dayStartHour', 'dayEndHour', 'slotMinutes',
    'termStart', 'termEnd', 'hideCompleted', 'zoneDisplay', 'locale',
  ]);
});

test('A-21: duplicate ids are re-issued, not dropped, and reported', () => {
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [
      { id: 'dup', title: 'A', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false },
      { id: 'dup', title: 'B', start: '2027-02-02T09:00', end: '2027-02-02T10:00', allDay: false },
    ],
    tasks: [{ id: 'dup', title: 'C', dueDate: '2027-02-03' }],
  }), issues, { zone: 'UTC' });

  const ids = [...doc.events, ...doc.tasks].map((i) => i.id);
  assert.equal(new Set(ids).size, 3, 'all ids unique after normalize');
  assert.equal(doc.events[0].id, 'dup', 'the first keeps its id');
  assert.equal(doc.tasks.length, 1, 'nothing was dropped');
  assert.ok(issues.some((i) => i.level === 'repaired' && /Duplicate id/.test(i.message)));
});

test('format and version are fatal, never guessed', () => {
  assert.throws(() => normalize({ format: 'something-else', version: 1 }), (e) => e instanceof CalendarError && e.code === 'INVALID_DOCUMENT');
  assert.throws(() => normalize({ format: 'CALloy' }), (e) => e.code === 'UNSUPPORTED_VERSION'); // missing -> 0
  // v3 is the only format (dev only, no reader for older ones): v1 and v2 are refused like a future v4.
  for (const version of [1, 2, 4]) {
    assert.throws(() => normalize({ format: 'CALloy', version }), (e) => e.code === 'UNSUPPORTED_VERSION');
  }
  assert.throws(() => normalize('not an object'), (e) => e.code === 'INVALID_DOCUMENT');
  assert.throws(() => parseDocument('{oops'), (e) => e.code === 'INVALID_DOCUMENT');
});

test('plan §4.3: a timed bound that is not a UTC instant is fatal — civil and offset shapes are never guessed', () => {
  const ev = (start, end) => docWith({ events: [{ id: 'e1', title: 'x', start, end, zone: 'UTC', allDay: false }] });
  assert.throws(
    () => normalize(ev('2027-02-01T09:00', '2027-02-01T10:00:00Z')),
    (e) => e.code === 'INVALID_DOCUMENT' && /UTC instant/.test(e.message) && /events\[\]\.start/.test(e.message),
    'a v1-style civil start would be read in some zone — which one is exactly the question v2 removes',
  );
  assert.throws(
    () => normalize(ev('2027-02-01T09:00:00Z', '2027-02-01T10:00+02:00')),
    (e) => e.code === 'INVALID_DOCUMENT' && /events\[\]\.end/.test(e.message),
    'an offset is not an instant in the stored grammar either',
  );
  assert.throws(
    () => normalize(docWith({ tasks: [{ id: 't1', title: 'x', due: '2027-02-01T09:00' }] })),
    (e) => e.code === 'INVALID_DOCUMENT' && /date or a UTC instant/.test(e.message),
    'a civil due time is fatal too, not "today"',
  );
});

test('unknown keys survive load -> save (spec §3.6)', () => {
  const input = docWithLocal({
    somethingFromV2: { future: true },
    events: [{ id: 'e1', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false, customField: 'keep me' }],
  });
  const out = serialize(normalize(input, [], { zone: 'UTC' }));
  assert.match(out, /"somethingFromV2"/);
  assert.match(out, /"customField": "keep me"/);
});

test('repairs: empty title, bad color, backwards end, non-palette color', () => {
  const issues = [];
  const doc = normalize(docWith({
    events: [
      { id: 'e1', title: '   ', start: '2027-02-01T09:00:00Z', end: '2027-02-01T08:00:00Z', zone: 'UTC', allDay: false, color: 'chartreuse' },
      { id: 'e2', title: 'ok', start: '2027-02-01T09:00:30Z', end: '2027-02-01T10:00:45.250Z', zone: 'UTC', allDay: false },
    ],
  }), issues, { zone: 'UTC' });

  assert.equal(doc.events[0].title, '(untitled)');
  assert.equal(doc.events[0].color, null);
  assert.equal(doc.events[0].end, '2027-02-01T10:00:00Z'); // start + 60 min
  assert.equal(doc.events[1].start, '2027-02-01T09:00:00Z'); // seconds truncated (plan §4.3 seconds rule)
  assert.equal(doc.events[1].end, '2027-02-01T10:00:00Z', 'a fraction is truncated with the seconds');
  // Every repair is reported, and only as a repair: a silent fix is how data goes missing.
  assert.deepEqual(issues.map((i) => i.level), ['repaired', 'repaired', 'repaired', 'repaired', 'repaired']);
  const said = (re) => issues.filter((i) => re.test(i.message)).length;
  assert.equal(said(/no title/i), 1);
  assert.equal(said(/not in the palette/i), 1);
  assert.equal(said(/ended at or before/i), 1);
  assert.equal(said(/Seconds were dropped/i), 2, 'start and end each reported');
});

test('all-day end is inclusive and repaired upward to the start', () => {
  const doc = normalize(docWith({
    events: [{ id: 'e1', title: 'x', start: '2027-03-15', end: '2027-03-10', allDay: true }],
  }), [], { zone: 'UTC' });
  assert.equal(doc.events[0].end, '2027-03-15');
});

test('an invalid repeat rule is fatal (spec §7.1), with the rule.js problem in the details', () => {
  const series = (recurrence) => docWithLocal({ events: [{ id: 'e1', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false, recurrence }] });
  const cases = [
    [{ freq: 'weekly', daysOfWeek: [1] }, 'unknown_key', 'events[].recurrence.daysOfWeek'], // the v2 key is gone
    [{ freq: 'hourly' }, 'unsupported', 'events[].recurrence.freq'], // not yet
    [{ freq: 'weekly', byDay: ['MO'], until: '2027-03-01', count: 5 }, 'count_and_until', 'events[].recurrence.until'],
    [{ freq: 'weekly', byDay: [] }, 'invalid_value', 'events[].recurrence.byDay'],
    [{ freq: 'weekly', wkst: 'XX' }, 'invalid_value', 'events[].recurrence.wkst'],
    [{ freq: 'daily', interval: 0 }, 'out_of_range', 'events[].recurrence.interval'],
    [{ freq: 'daily', until: '2027-01-31' }, 'until_before_start', 'events[].recurrence.until'],
  ];
  for (const [recurrence, problem, path] of cases) {
    assert.throws(() => normalize(series(recurrence), [], { zone: 'UTC' }),
      (e) => e.code === 'INVALID_DOCUMENT' && e.details.path === path && e.details.itemId === 'e1'
        && e.details.problems[0].code === problem,
      JSON.stringify(recurrence));
  }
});

test('v3: a rule with no end never ends, and a far end is kept exactly — nothing is clamped', () => {
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [
      { id: 'open', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false, recurrence: { freq: 'daily' } },
      { id: 'far', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
        recurrence: { freq: 'weekly', byDay: ['MO'], until: '2135-01-01' } },
      { id: 'big', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
        recurrence: { freq: 'daily', interval: 2147483647, count: 2147483647 } },
    ],
  }), issues, { zone: 'UTC' });

  const rules = Object.fromEntries(doc.events.map((e) => [e.id, e.recurrence]));
  assert.deepEqual(rules.open, { freq: 'daily', interval: 1, localStart: '2027-02-01T09:00', localEnd: '2027-02-01T10:00' });
  assert.equal(rules.far.until, '2135-01-01');
  assert.equal(rules.big.interval, 2147483647);
  assert.equal(rules.big.count, 2147483647);
  assert.deepEqual(issues, [], 'no repair, no notice');
});

test('§3.5 limits are visible and non-destructive: nothing is dropped at the item cap', () => {
  const issues = [];
  const many = Array.from({ length: LIMITS.maxItems + 3 }, (_, i) => ({
    id: `e${i}`, title: `item ${i}`, start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
  }));
  const doc = normalize(docWithLocal({ events: many }), issues, { zone: 'UTC' });
  assert.equal(doc.events.length, LIMITS.maxItems + 3, 'no item is dropped');
  assert.ok(issues.some((i) => i.code === 'limit_exceeded'));
});

test('§3.5 (M8): more categories than the cap are all kept, with a limit_exceeded notice', () => {
  const issues = [];
  const cats = Array.from({ length: LIMITS.maxCategories + 1 }, (_, i) => ({
    id: `c_${i}`, name: `Category ${i}`, color: 'indigo', order: i,
  }));
  const doc = normalize(docWith({ categories: cats }), issues, { zone: 'UTC' });
  assert.equal(doc.categories.length, LIMITS.maxCategories + 1, 'no category is dropped at the cap');
  assert.deepEqual(doc.categories.map((c) => c.id), cats.map((c) => c.id), 'all ids survive');
  assert.ok(issues.some((i) => i.level === 'notice' && i.code === 'limit_exceeded'), 'the overage is reported');
  assert.ok(!issues.some((i) => /dropped/i.test(i.message)), 'and no issue claims data was dropped');
});

test('§3.5 (M8): exdates past the per-item cap are all kept — a dropped skip would resurrect its occurrence', () => {
  // 501 distinct valid civil datetimes for a timed item: one past maxExdatesPerItem.
  const over = Array.from({ length: LIMITS.maxExdatesPerItem + 1 }, (_, i) =>
    `${new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10)}T09:00`);
  assert.equal(new Set(over).size, over.length, 'the generated keys are distinct');
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [{
      id: 'e1', title: 'Lecture', start: '2027-01-01T09:00', end: '2027-01-01T10:00', allDay: false,
      recurrence: { freq: 'daily', until: '2027-12-31' }, exdates: over,
    }],
  }), issues, { zone: 'UTC' });
  assert.equal(doc.events[0].exdates.length, LIMITS.maxExdatesPerItem + 1, 'no skip is dropped at the cap');
  assert.deepEqual(doc.events[0].exdates, [...over].sort(), 'every skip survives, sorted');
  assert.ok(issues.some((i) => i.level === 'notice' && i.code === 'limit_exceeded'), 'the overage is reported');
});

test('§3.5 (M8): overrides past the per-item cap are all kept, with a limit_exceeded notice', () => {
  const overrides = Object.fromEntries(
    Array.from({ length: LIMITS.maxOverridesPerItem + 1 }, (_, i) => [
      `${new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10)}T09:00`,
      { title: `x${i}` },
    ]),
  );
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [{
      id: 'e1', title: 'Lecture', start: '2027-01-01T09:00', end: '2027-01-01T10:00', allDay: false,
      recurrence: { freq: 'daily', until: '2027-12-31' }, overrides,
    }],
  }), issues, { zone: 'UTC' });
  assert.equal(Object.keys(doc.events[0].overrides).length, LIMITS.maxOverridesPerItem + 1, 'no override is dropped at the cap');
  assert.ok(issues.some((i) => i.level === 'notice' && i.code === 'limit_exceeded'), 'the overage is reported');
});

test('§3.5 (M9): the size soft cap counts UTF-8 bytes, not UTF-16 code units', () => {
  // 410 000 CJK characters: ~410 KB as .length, ~1.23 MB as UTF-8 — past the 80 % mark
  // (1 200 000 bytes) of a 1.5 MB cap in bytes, under it in code units. The notice must fire on bytes.
  const cap = 1_500_000;
  const blob = '暦'.repeat(410_000);
  const text = serialize(docWith({ 'x-cjk': blob }));
  assert.ok(text.length < cap * 0.8, 'the UTF-16 length is under the 80 % mark');
  assert.ok(new TextEncoder().encode(text).length >= cap * 0.8, 'the UTF-8 length is at or above it');
  const issues = [];
  normalize(docWith({ 'x-cjk': blob }), issues, { zone: 'UTC', maxSerializedBytes: cap });
  const warn = issues.find((i) => i.code === 'document_size');
  assert.ok(warn, 'the ≥ 80 % soft-cap notice fires for the multibyte document');
  assert.ok(warn.bytes >= cap * 0.8, 'reported in UTF-8 bytes');
});

test('normalize never mutates its input', () => {
  const input = docWithLocal({ events: [{ id: 'e1', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
    recurrence: { freq: 'daily', until: '2027-02-10' } }] });
  delete input.events[0].recurrence.localEnd; // a repair path writes a derived value — into the copy, never the input
  const snapshot = JSON.stringify(input);
  normalize(input, [], { zone: 'UTC' });
  assert.equal(JSON.stringify(input), snapshot);
});

test('validate() reports without throwing', () => {
  const ok = validate(docWithLocal({ events: [{ id: 'e1', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00',
    allDay: false, recurrence: { freq: 'weekly', byDay: ['MO', 'WE'], count: 10 } }] }), { zone: 'UTC' });
  assert.equal(ok.ok, true);
  const bad = validate({ format: 'CALloy', version: 99 }, { zone: 'UTC' });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((i) => i.code === 'UNSUPPORTED_VERSION'));
});

test('emptyDocument is valid and gets a uid plus the device zone written once', () => {
  const doc = emptyDocument({ zone: 'America/New_York' });
  assert.equal(doc.format, 'CALloy');
  assert.ok(doc.uid.length > 0);
  assert.equal(doc.settings.timezone, 'America/New_York');
  assert.deepEqual(doc.events, []);
  assert.equal(serialize(normalize(doc, [], { zone: 'Asia/Tokyo' })), serialize(doc));
});

test('A-75a: a date-only exdate survives — an all-day series skips whole days', () => {
  const input = docWith({
    events: [{ id: 'e1', title: 'Conference', start: '2027-03-01', end: '2027-03-05', allDay: true,
      recurrence: { freq: 'daily', until: '2027-05-01' }, exdates: ['2027-03-01', '2027-03-03T09:00', '2027-03-04T09:00Z', 'nope'] }],
  });
  const issues = [];
  const once = normalize(input, issues, { zone: 'UTC' });
  assert.deepEqual(once.events[0].exdates, ['2027-03-01', '2027-03-03T09:00'],
    'the date key and the date-time key are kept; the offset and the junk are not');

  const twice = normalize(once, issues, { zone: 'UTC' });
  assert.deepEqual(twice.events[0].exdates, once.events[0].exdates, 'normalizing twice is identical');
});

test('A-78a: a locale the runtime rejects is repaired to null; a good one is kept', () => {
  const issues = [];
  const bad = normalize(docWith({ settings: { timezone: 'UTC', locale: 'en_US' } }), issues, { zone: 'UTC' });
  assert.equal(bad.settings.locale, null, 'an underscore tag would throw RangeError inside Intl');
  assert.ok(issues.some((i) => i.level === 'repaired' && /locale/i.test(i.message)), 'and it is reported');

  const good = normalize(docWith({ settings: { timezone: 'UTC', locale: 'en-GB' } }), [], { zone: 'UTC' });
  assert.equal(good.settings.locale, 'en-GB');
});

test('A-78b: an override patch is validated field by field, and never throws', () => {
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [{
      id: 'e1', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' },
      overrides: {
        '2027-02-08T09:00': { title: 'Moved', start: '2027-02-08T14:00Z', end: 'nonsense', allDay: 'yes' },
        '2027-02-15T09:00': { start: 'not-a-date' },
      },
    }],
  }), issues, { zone: 'UTC' });

  const saved = doc.events[0].overrides;
  assert.deepEqual(saved['2027-02-08T09:00'], { title: 'Moved' },
    'only the valid field survives; the entry itself stays because it still has one');
  assert.equal(saved['2027-02-15T09:00'], undefined, 'an entry with nothing valid is dropped');
});

// §3.4: "Time value carrying seconds or a literal offset → seconds truncated; a literal offset is
// rejected." An exdate key is a time value like any other, so a skip is never silently lost — and
// never quietly rescued by truncating an offset into a key the series does not generate.
test('§3.4: a seconds-bearing exdate is truncated to minute precision and reported', () => {
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [{ id: 'e1', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' }, exdates: ['2027-03-01T09:00:00'] }],
  }), issues, { zone: 'UTC' });
  assert.deepEqual(doc.events[0].exdates, ['2027-03-01T09:00'], 'the skip survives');
  assert.ok(issues.some((i) => i.level === 'repaired' && /Seconds were dropped/.test(i.message)));
});

// v2 keeps occurrence keys civil in the item zone (plan T-3): an instant-shaped exdate is not a key.
test('§3.4: an exdate carrying a literal offset is dropped and reported, not stored as a skip', () => {
  const issues = [];
  const doc = normalize(docWithLocal({
    events: [{ id: 'e1', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' }, exdates: ['2027-03-01T09:00:00Z'] }],
  }), issues, { zone: 'UTC' });
  assert.deepEqual(doc.events[0].exdates, [], 'truncating the offset would invent a key the series never generates');
  assert.ok(issues.some((i) => i.level === 'repaired' && /skipped occurrence/.test(i.message)));
});

test('§3.4: an override start carrying seconds is kept and truncated', () => {
  const issues = [];
  const doc = normalize(docWith({
    events: [timedEvent({ id: 'e1', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' },
      overrides: { '2027-03-01T09:00': { title: 'Moved', start: '2027-03-01T14:00:30Z', end: '2027-03-01T15:00:00Z' } } })],
  }), issues, { zone: 'UTC' });
  assert.deepEqual(doc.events[0].overrides['2027-03-01T09:00'],
    { title: 'Moved', start: '2027-03-01T14:00:00Z', end: '2027-03-01T15:00:00Z' }, 'truncated, not dropped');
  assert.ok(issues.some((i) => i.level === 'repaired' && /Seconds were dropped/.test(i.message)));
});

test('A-78b: an override start carrying a literal offset — or a civil time — is dropped and reported', () => {
  for (const bad of ['2027-03-01T14:00+01:00', '2027-03-01T14:00']) {
    const issues = [];
    const series = timedEvent({ id: 'e1', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-05-01' } });
    const doc = normalize(docWith({
      events: [{ ...series, overrides: { '2027-03-01T09:00': { title: 'Moved', start: bad } } }],
    }), issues, { zone: 'UTC' });
    assert.deepEqual(doc.events[0].overrides['2027-03-01T09:00'], { title: 'Moved' },
      `${bad}: only the offending field goes; the repair is what makes the loss visible`);
    assert.ok(issues.some((i) => i.level === 'repaired' && /start/.test(i.message)));
  }
});

test('a document with nothing malformed reports no issues at all', () => {
  const issues = [];
  normalize(docWithLocal({
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1, locale: 'en-GB' },
    events: [{
      id: 'e1', title: 'Lecture', start: '2027-02-16T09:00', end: '2027-02-16T10:15', allDay: false,
      recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-05-04' },
      exdates: ['2027-02-23T09:00'],
      overrides: { '2027-02-23T09:00': { title: 'Moved', start: '2027-02-23T14:00', end: '2027-02-23T15:00', allDay: false } },
    }],
    tasks: [{ id: 't1', title: 'Reading', dueDate: '2027-02-22', dueTime: '09:00' }],
  }), issues, { zone: 'America/New_York' });
  assert.deepEqual(issues, [], 'the new validation must not invent repairs for a clean document');
});

// ---------------------------------------------------------------------------------------------
// A-78b: an override's start/end are read in the mode the occurrence renders in, and a patch
// that cannot be rendered is repaired at load instead of throwing out of buildModel.
// ---------------------------------------------------------------------------------------------

const ALL_DAY_SERIES = {
  id: 'ad', title: 'All-day weekly', start: '2027-03-08', end: '2027-03-09', allDay: true,
  recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-04-30' }, exdates: [],
};
const TIMED_SERIES = {
  id: 'tm', title: 'Timed weekly', start: '2027-03-01T09:30', end: '2027-03-01T10:30', allDay: false,
  recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-04-30' }, exdates: [],
};
const ZONE = { zone: 'America/New_York' };
const MODEL_OPTS = { zone: 'America/New_York', now: Date.parse('2027-03-02T12:00:00Z') };
/** Normalize one series (LOCAL civil literal) with `overrides`; timed civil override bounds become NY instants. */
const withOverrides = (series, overrides, issues = []) =>
  normalize(docWithLocal({ events: [{ ...series, overrides }] }), issues, ZONE);
const said = (issues, re) => issues.filter((i) => i.level === 'repaired' && re.test(i.message)).length;

test('A-78b: an all-day override with date-only bounds survives normalize and renders', () => {
  const issues = [];
  const doc = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { start: '2027-03-09', end: '2027-03-10' } }, issues);
  assert.deepEqual(doc.events[0].overrides, { '2027-03-08': { start: '2027-03-09', end: '2027-03-10' } });
  assert.deepEqual(issues, []);

  const occ = buildModel(doc, { start: '2027-03-08', endExclusive: '2027-03-15' }, MODEL_OPTS).occurrences;
  assert.deepEqual(occ.map((o) => [o.key, o.allDay, o.firstDay, o.lastDay]), [['ad@2027-03-08', true, '2027-03-09', '2027-03-10']]);
});

test('A-78b: a timed occurrence switched to all-day with no dates keeps its other fields; the switch is dropped', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, { '2027-03-01T09:30': { allDay: true, title: 'Moved' } }, issues);
  assert.deepEqual(doc.events[0].overrides, { '2027-03-01T09:30': { title: 'Moved' } }, 'no time is invented for it');
  assert.equal(said(issues, /timed occurrence all-day/), 1, 'and the dropped switch is reported');

  const occ = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-08' }, MODEL_OPTS).occurrences;
  assert.deepEqual(occ.map((o) => [o.title, o.allDay, o.start.time]), [['Moved', false, '09:30']]);

  const bare = [];
  const lone = withOverrides(TIMED_SERIES, { '2027-03-01T09:30': { allDay: true } }, bare);
  assert.deepEqual(lone.events[0].overrides, {}, 'a patch with nothing left is dropped');
  assert.doesNotThrow(() => buildModel(lone, { start: '2027-03-01', endExclusive: '2027-03-08' }, MODEL_OPTS));
  assert.equal(said(bare, /timed occurrence all-day/), 1);
  assert.equal(said(bare, /no usable change/), 1);
});

test('A-78b: an all-day occurrence switched to timed with no times is dropped, and buildModel survives', () => {
  const issues = [];
  const doc = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { allDay: false } }, issues);
  assert.deepEqual(doc.events[0].overrides, {});
  assert.equal(said(issues, /all-day occurrence timed/), 1);
  const occ = buildModel(doc, { start: '2027-03-08', endExclusive: '2027-03-15' }, MODEL_OPTS).occurrences;
  assert.deepEqual(occ.map((o) => [o.allDay, o.start.date]), [[true, '2027-03-08']]);

  // Without its switch the patch is read in the series' own mode: an all-day start keeps its date.
  const half = [];
  const kept = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { allDay: false, start: '2027-03-09T09:00' } }, half);
  assert.deepEqual(kept.events[0].overrides, { '2027-03-08': { start: '2027-03-09' } });
  assert.equal(said(half, /all-day occurrence timed/), 1);
  assert.equal(said(half, /only the date was kept/), 1);
});

test('A-78b: a switch that carries both bounds in its new shape is kept and renders in that mode', () => {
  const issues = [];
  const toAllDay = withOverrides(TIMED_SERIES, { '2027-03-01T09:30': { allDay: true, start: '2027-03-02', end: '2027-03-03' } }, issues);
  assert.deepEqual(toAllDay.events[0].overrides, { '2027-03-01T09:30': { start: '2027-03-02', end: '2027-03-03', allDay: true } });
  // An all-day series is floating; a timed occurrence of it is stored as instants, so it carries a zone (plan §4.3).
  const toTimed = withOverrides({ ...ALL_DAY_SERIES, zone: 'America/New_York' },
    { '2027-03-08': { allDay: false, start: instantOf('2027-03-08T09:00'), end: instantOf('2027-03-08T10:00') } }, issues);
  assert.deepEqual(toTimed.events[0].overrides,
    { '2027-03-08': { start: '2027-03-08T14:00:00Z', end: '2027-03-08T15:00:00Z', allDay: false } });
  assert.deepEqual(issues, []);

  const a = buildModel(toAllDay, { start: '2027-03-01', endExclusive: '2027-03-08' }, MODEL_OPTS).occurrences;
  assert.deepEqual(a.map((o) => [o.allDay, o.firstDay, o.lastDay]), [[true, '2027-03-02', '2027-03-03']]);
  const t = buildModel(toTimed, { start: '2027-03-08', endExclusive: '2027-03-15' }, MODEL_OPTS).occurrences;
  assert.deepEqual(t.map((o) => [o.allDay, o.start.time, o.endExclusive.time]), [[false, '09:00', '10:00']]);

  const again = [];
  normalize(toAllDay, again, ZONE);
  assert.deepEqual(again, [], 'normalizing the result again reports nothing');
});

test('A-78b: a datetime bound on an all-day override is truncated to its date and reported', () => {
  const issues = [];
  const doc = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { start: '2027-03-09T10:00', end: '2027-03-10' } }, issues);
  assert.deepEqual(doc.events[0].overrides, { '2027-03-08': { start: '2027-03-09', end: '2027-03-10' } });
  assert.equal(said(issues, /only the date was kept/), 1);
  assert.equal(issues.length, 1);
});

test('A-78b: override bounds out of order lose start and end together, not the whole patch', () => {
  const timed = [];
  const t = withOverrides(TIMED_SERIES, { '2027-03-01T09:30': { title: 'Moved', start: '2027-03-01T14:00', end: '2027-03-01T14:00' } }, timed);
  assert.deepEqual(t.events[0].overrides, { '2027-03-01T09:30': { title: 'Moved' } }, 'a timed end must be after its start');
  assert.equal(said(timed, /ended at or before it started/), 1);
  assert.equal(timed.length, 1, 'one repair for the pair');

  const allDay = [];
  const sameDay = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { start: '2027-03-09', end: '2027-03-09' } }, allDay);
  assert.deepEqual(sameDay.events[0].overrides, { '2027-03-08': { start: '2027-03-09', end: '2027-03-09' } }, 'an all-day end is inclusive');
  assert.deepEqual(allDay, []);
  const backwards = withOverrides(ALL_DAY_SERIES, { '2027-03-08': { title: 'x', start: '2027-03-10', end: '2027-03-09' } }, allDay);
  assert.deepEqual(backwards.events[0].overrides, { '2027-03-08': { title: 'x' } });
  assert.equal(said(allDay, /ended before it started/), 1);
});

test('A-78b: an override that is an array or not an object is dropped and reported', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, { '2027-03-01T09:30': ['title', 'Moved'], '2027-03-08T09:30': 'Moved' }, issues);
  assert.deepEqual(doc.events[0].overrides, {});
  assert.equal(said(issues, /not a set of changes/), 2, 'neither vanishes silently');
});

test('A-78b: an override color outside the palette is dropped; null keeps the series color', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, {
    '2027-03-01T09:30': { title: 'Moved', color: 'chartreuse' },
    '2027-03-08T09:30': { title: 'Kept', color: null },
  }, issues);
  assert.deepEqual(doc.events[0].overrides, {
    '2027-03-01T09:30': { title: 'Moved' },
    '2027-03-08T09:30': { title: 'Kept', color: null },
  });
  assert.equal(said(issues, /invalid “color”/), 1);
  assert.equal(issues.length, 1, 'the sheet writes color: null for "no color"; that is not a repair');
});

// ---------------------------------------------------------------------------------------------
// M10: the §3.4 overrides row — “each patch must be a plain object whose allowed fields (§7.4)
// pass the same type/grammar/range checks as base items … during normalize()”. A patch key
// outside the §7.4 list is data the component never honours: dropped, and reported like every
// other drop. Free text carries the base item's type and length limits (§3.4 rules table).
// ---------------------------------------------------------------------------------------------

test('§7.4 (M10): an unknown override key is dropped with a repair, never carried silently', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, {
    '2027-03-08T09:30': { title: 'Moved', bogus: 'x', recurrence: { freq: 'daily' } },
  }, issues);
  assert.deepEqual(doc.events[0].overrides, { '2027-03-08T09:30': { title: 'Moved' } },
    'the document never carries a field the component does not honour');
  assert.equal(said(issues, /not an allowed change/), 2, 'each unknown key is reported');

  const lone = [];
  const dropped = withOverrides(TIMED_SERIES, { '2027-03-08T09:30': { bogus: 'x' } }, lone);
  assert.deepEqual(dropped.events[0].overrides, {}, 'a patch with only unknown keys goes, reported');
  assert.equal(said(lone, /not an allowed change/), 1);
  assert.equal(said(lone, /no usable change/), 1);
});

test('§3.4 (M10): a non-string override title is dropped with a repair; the entry survives on its other fields', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, {
    '2027-03-08T09:30': { title: 42, description: 'Still text' },
  }, issues);
  assert.deepEqual(doc.events[0].overrides, { '2027-03-08T09:30': { description: 'Still text' } },
    'a number is not a title; the valid field keeps the entry');
  assert.equal(said(issues, /invalid “title”/), 1);

  const object = [];
  const doc2 = withOverrides(TIMED_SERIES, { '2027-03-08T09:30': { title: { text: 'x' } } }, object);
  assert.deepEqual(doc2.events[0].overrides, {}, 'an object is not a title either');
  assert.equal(said(object, /invalid “title”/), 1);
  assert.equal(said(object, /no usable change/), 1);
});

test('§3.4 (M10): an over-long override description is truncated to 4000 characters with a repair', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, {
    '2027-03-08T09:30': { description: 'd'.repeat(4001) },
  }, issues);
  const saved = doc.events[0].overrides['2027-03-08T09:30'];
  assert.equal(saved.description.length, 4000, 'truncated to the base item’s cap, not dropped');
  assert.equal(said(issues, /description longer than 4000/), 1);
});

test('§3.4 (M10): an over-long override title is truncated to 200 characters with a repair', () => {
  const issues = [];
  const doc = withOverrides(TIMED_SERIES, {
    '2027-03-08T09:30': { title: 't'.repeat(250) },
  }, issues);
  const saved = doc.events[0].overrides['2027-03-08T09:30'];
  assert.equal(saved.title.length, 200);
  assert.ok(saved.title.endsWith('…'), 'truncated with the same ellipsis the base item uses');
  assert.equal(said(issues, /title longer than 200/), 1);
});

// ---------------------------------------------------------------------------------------------
// §10.4 document robustness and limits: A-22…A-27, A-29. The rows that talk about rendering or
// saving go through createCalendar on the fake DOM, the same way status.test.js does.
// ---------------------------------------------------------------------------------------------

/** Every element under `root`, depth-first (the fake DOM has no querySelector). */
function allElements(root, out = []) {
  for (const child of root.children ?? []) {
    out.push(child);
    allElements(child, out);
  }
  return out;
}

test('A-22: importing 5001 items keeps every item, shows the exact limit message, and saves intact', async () => {
  const many = Array.from({ length: LIMITS.maxItems + 1 }, (_, i) => ({
    id: `imp_${i}`, title: `Item ${i}`, start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
  }));
  const host = fakeDocument.createElement('div');
  const commits = [];
  const cal = createCalendar(host, {
    data: docWithLocal({ events: many }),
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
  });
  try {
    // No crash: the month view is on the host and painted.
    assert.ok(findOne(host, 'ntcal-month'), 'the month view rendered');
    assert.ok(findAll(host, 'ntcal-cell').length >= 28, 'the month grid has its day cells');

    // §3.5 makes a hit limit “visible, non-destructive”: the item cap never truncates the
    // document; what the view paints is bounded by maxOccurrencesInView, and that bound is
    // visible as a ⚠ notice rather than a silent drop.
    assert.equal(
      cal.getOccurrences({ start: '2027-02-01', endExclusive: '2027-02-02' }).length,
      LIMITS.maxOccurrencesInView,
      'the view expands up to its occurrence cap',
    );
    assert.ok(
      findAll(host, 'ntcal-notice-line').some((l) => /Showing the first 800 items/.test(l.textContent)),
      'the occurrence cap is announced, not silent',
    );

    // The exact limit message, with the limit code, is reported at load.
    const lim = cal.getIssues().find((i) => i.code === 'limit_exceeded' && /more than/.test(i.message));
    assert.ok(lim, 'a limit_exceeded issue is reported');
    assert.equal(lim.level, 'notice');
    assert.equal(lim.message, `This planner has more than ${LIMITS.maxItems} items; consider splitting it.`);
    assert.equal(lim.limit, LIMITS.maxItems);
    assert.equal(lim.count, LIMITS.maxItems + 1);

    // A save preserves every item that was in the file — nothing silently dropped.
    cal.setSetting('hideCompleted', true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(commits.length, 1, 'one onCommit for the save');
    const saved = JSON.parse(commits[0]);
    assert.equal(saved.events.length, LIMITS.maxItems + 1);
    const ids = new Set(saved.events.map((e) => e.id));
    for (let i = 0; i <= LIMITS.maxItems; i += 1) {
      assert.ok(ids.has(`imp_${i}`), `imp_${i} survived the save`);
    }
    assert.match(commits[0], /"id": "imp_5000"/, 'the serialized text carries the last id');
  } finally {
    cal.destroy();
  }
});

test('A-23: data missing "format" throws INVALID_DOCUMENT naming the key; nothing reaches the host', () => {
  const host = fakeDocument.createElement('div');
  const raw = docWith();
  delete raw.format;
  let thrown = null;
  try {
    createCalendar(host, { data: raw });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof CalendarError, 'a CalendarError is thrown');
  assert.equal(thrown.code, 'INVALID_DOCUMENT');
  assert.match(thrown.message, /"format"/, 'the message names the missing key');
  assert.equal(thrown.details.path, 'format');
  assert.equal(host.children.length, 0, 'nothing is written to the host');
});

test('A-24: a future version 4 — and the retired versions 1 and 2 — throw UNSUPPORTED_VERSION with no partial render', () => {
  for (const version of [4, 2, 1]) {
    const host = fakeDocument.createElement('div');
    assert.throws(
      () => createCalendar(host, { data: docWith({ version }) }),
      (e) => e instanceof CalendarError && e.code === 'UNSUPPORTED_VERSION' && new RegExp(`version ${version}`).test(e.message),
    );
    assert.equal(host.children.length, 0, `version ${version}: no partial render`);
  }
});

test('A-25: data null renders an empty month for today; getData has version, uid, defaults, empty lists', () => {
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: null, zone: 'America/New_York' });
  try {
    const out = JSON.parse(cal.getData());
    assert.equal(out.format, 'CALloy');
    assert.equal(out.version, 3);
    assert.ok(typeof out.uid === 'string' && out.uid.length > 0, 'a uid was generated');
    assert.deepEqual(out.events, []);
    assert.deepEqual(out.tasks, []);
    const s = out.settings;
    assert.equal(s.timezone, 'America/New_York', 'the device zone was written');
    assert.equal(s.firstDayOfWeek, 0, 'new calendars start the week on Sunday');
    assert.equal(s.defaultView, 'month');
    assert.equal(s.dayStartHour, 0);
    assert.equal(s.dayEndHour, 24);
    assert.equal(s.slotMinutes, 15);

    // The month view for today rendered.
    assert.equal(cal.getView().view, 'month');
    const today = todayInZone('America/New_York');
    const { start, endExclusive } = cal.getView().range;
    assert.ok(start <= today && today < endExclusive, `today (${today}) is inside ${start}…${endExclusive}`);
    assert.ok(findOne(host, 'ntcal-month'), 'the month grid rendered');
    assert.equal(findAll(host, 'ntcal-chip').length, 0, 'an empty month has no chips');
  } finally {
    cal.destroy();
  }
});

test('A-26: reversed day hours and an unknown zone are repaired; both bad values are reported', () => {
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, {
    data: docWith({ settings: { timezone: 'Mars/Olympus', dayStartHour: 9, dayEndHour: 6 } }),
    zone: 'America/New_York',
    date: '2027-02-16',
  });
  try {
    const s = cal.getSettings();
    assert.equal(s.dayStartHour, 0, 'dayStartHour restored to the default');
    assert.equal(s.dayEndHour, 24, 'dayEndHour restored to the default');
    // The grid renders normally despite the bad settings.
    assert.ok(findOne(host, 'ntcal-month'), 'the month grid rendered');

    // getIssues() reports both bad values. The spec's `notice {code:'repaired', count:2}` is read
    // as “exactly the two bad settings are reported”: this codebase reports one issue per repair
    // (the cited A-21 test reads its `notice {code:'duplicate_id'}` the same way), and an unknown
    // zone is reported as `tz_unknown` per §3.2/A-71 rather than rewritten — the stored string is
    // kept and the *effective* zone falls back to the device zone.
    const issues = cal.getIssues();
    assert.equal(issues.length, 2, 'the two bad values produce the two reported issues');
    assert.ok(
      issues.some((i) => i.level === 'repaired' && /end hour was before its start/.test(i.message)),
      'the reversed hours are reported as a repair',
    );
    const tz = issues.find((i) => /Mars\/Olympus/.test(i.message));
    assert.ok(tz, 'the unknown zone is reported by name');
    assert.equal(tz.code, 'tz_unknown');

    assert.equal(s.timezone, 'Mars/Olympus', 'the stored zone is not silently rewritten (§3.2, A-71)');
    assert.equal(resolveZone('Mars/Olympus', 'America/New_York').zone, 'America/New_York',
      'the effective zone falls back to the device zone');
  } finally {
    cal.destroy();
  }
});

test('A-27: an unknown "x-experimental" block survives load → rename → getData byte-for-byte', () => {
  const topBlock = { foo: 1, nested: { list: [1, 2, 3], note: 'keep' } };
  const itemBlock = { bar: 'also keep', n: 42 };
  const input = docWithLocal({
    'x-experimental': topBlock,
    events: [{
      id: 'e1', title: 'Original', start: '2027-02-16T09:00', end: '2027-02-16T10:00', allDay: false,
      'x-experimental': itemBlock,
    }],
  });
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: input, zone: 'America/New_York', date: '2027-02-16' });
  try {
    // Rename the one item through the real editing path: open its sheet, save.
    cal.openSheet({ id: 'e1' });
    const sheetEl = findOne(host, 'ntcal-sheet');
    assert.ok(sheetEl, 'the sheet opened for editing');
    const label = findAll(sheetEl, 'ntcal-field-label').find((l) => l.textContent === 'Title');
    assert.ok(label, 'the sheet has a Title field');
    const titleInput = label.parentNode.children.find((c) => c !== label);
    titleInput.value = 'Renamed';
    const save = allElements(sheetEl).find((n) => n.tagName === 'BUTTON' && n.textContent === 'Save');
    assert.ok(save, 'the sheet has a Save button');
    save.click();

    const text = cal.getData();
    const out = JSON.parse(text);
    assert.equal(out.events[0].title, 'Renamed', 'the rename landed');
    assert.equal(
      JSON.stringify(out['x-experimental']), JSON.stringify(topBlock),
      'the top-level block is byte-for-byte intact',
    );
    assert.equal(
      JSON.stringify(out.events[0]['x-experimental']), JSON.stringify(itemBlock),
      'the item-level block is byte-for-byte intact',
    );
    assert.match(text, /"x-experimental"/, 'both blocks are in the serialized document');
  } finally {
    cal.destroy();
  }
});

test('A-29: an all-day event ending before it starts is repaired to one day and renders one day', () => {
  const issues = [];
  const doc = normalize(docWith({
    events: [{ id: 'e1', title: 'Camp', start: '2027-03-05', end: '2027-03-01', allDay: true }],
  }), issues, { zone: 'America/New_York' });

  assert.equal(doc.events[0].end, '2027-03-05', 'the end was lifted to the start');
  assert.ok(
    issues.some((i) => i.level === 'repaired' && /ended before it started/.test(i.message)),
    'and the repair carries a notice',
  );

  // Renders one day: exactly one occurrence, on 2027-03-05 alone — in the model and on the host.
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-01' }, { zone: 'America/New_York' });
  assert.equal(model.occurrences.length, 1);
  assert.equal(model.occurrences[0].firstDay, '2027-03-05');
  assert.equal(model.occurrences[0].lastDay, '2027-03-05');

  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', date: '2027-03-10' });
  try {
    // An all-day event paints as a chip in the day cell; the repaired span covers that day alone.
    const cell = findAll(host, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-03-05');
    assert.ok(cell, 'the repaired day\u0027s cell exists');
    const chips = findAll(cell, 'ntcal-chip')
      .filter((n) => String(n.dataset.occKey ?? '').startsWith('e1@'));
    assert.equal(chips.length, 1, 'exactly one chip for the event');
    assert.equal(chips[0].dataset.occKey, 'e1@2027-03-05', 'on the repaired day');
  } finally {
    cal.destroy();
  }
});

// §10.1 time-and-zones rows A-11 and A-12, and §10.5 agenda rows A-34, mounted through the fake DOM.

/** Mount a calendar into a fresh fake-DOM host; returns { cal, host }. */
function mountCalendar(doc, opts = {}) {
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, { data: doc, zone: 'America/New_York', ...opts });
  return { cal, host };
}

const AGENDA_SETTINGS = { timezone: 'America/New_York', firstDayOfWeek: 1, defaultView: 'agenda' };
const MONTH_SETTINGS = { timezone: 'America/New_York', firstDayOfWeek: 1, defaultView: 'month' };

/** The rendered day row-group whose dataset.ntcalDate matches. */
function agendaDay(host, iso) {
  return findAll(host, 'ntcal-agenda-day').find((d) => d.dataset.ntcalDate === iso);
}

test('A-11: clicking a day number opens Day view on that day (§10.1)', () => {
  // Given: month view for February 2027, with one timed event on the 18th.
  const doc = normalize(docWithLocal({
    settings: MONTH_SETTINGS,
    events: [{ id: 'e18', title: 'Morning lecture', start: '2027-02-18T09:00', end: '2027-02-18T10:00', allDay: false }],
  }), [], { zone: 'America/New_York' });
  const { cal, host } = mountCalendar(doc, { date: '2027-02-01' });
  try {
    // The month grid renders a day-number button per day.
    const before = findAll(host, 'ntcal-daynum');
    assert.ok(before.length >= 28, `month view shows day-number buttons (got ${before.length})`);

    // When: the day-number button for the 18th is clicked.
    const dayNum = before.find((b) => b.textContent === '18');
    assert.ok(dayNum, 'the 18th has a day-number button');
    dayNum.click();

    // Then: "Day view opens on that date" — the month grid is gone and the view title
    // names the clicked day.
    assert.equal(findAll(host, 'ntcal-daynum').length, 0, 'the month grid was replaced');
    const title = findOne(host, 'ntcal-title');
    assert.match(title.textContent, /February 18|Feb 18|February\s+18/, `title names the day: "${title.textContent}"`);

    // "and its grid shows that day's occurrences".
    assert.match(host.textContent, /Morning lecture/, 'the Day grid shows the 18th\'s event');
  } finally {
    cal.destroy();
  }
});

test('A-12: agenda rows sort events and timed-due tasks together by time; completed sink last, struck and dim (§10.5)', () => {
  // Given: one timed event, one undone task with a dueTime, and one completed task with a later dueTime —
  // all due on the same day.
  const today = todayInZone('America/New_York');
  const doc = normalize(docWithLocal({
    settings: AGENDA_SETTINGS,
    events: [{ id: 'e_am', title: 'Lecture', start: `${today}T09:00`, end: `${today}T10:00`, allDay: false }],
    tasks: [
      { id: 't_done', title: 'Turn it in', dueDate: today, dueTime: '23:00', done: true },
      { id: 't_due', title: 'Problem set', dueDate: today, dueTime: '12:00' },
    ],
  }), [], { zone: 'America/New_York' });
  const { cal, host } = mountCalendar(doc, { date: today, agendaFilter: 'all' });
  try {
    const day = agendaDay(host, today);
    assert.ok(day, 'today renders as an agenda day group');

    // "Rows are sorted by time" and events mix with tasks that carry dueTimes in ONE list.
    const ids = findAll(day, 'ntcal-agenda-row').map((r) => r.dataset.itemId);
    assert.deepEqual(ids, ['e_am', 't_due', 't_done'],
      'one merged list ordered by time: 09:00 event, 12:00 task, 23:00 task');

    // "completed … sink to the end of their group": the done row is last.
    const rows = findAll(day, 'ntcal-agenda-row');
    const doneRow = rows.find((r) => r.dataset.itemId === 't_done');
    const openRow = rows.find((r) => r.dataset.itemId === 't_due');
    assert.ok(rows.indexOf(doneRow) > rows.indexOf(openRow), 'completed row follows the open one');

    // "struck through and dimmed": the done row carries the --done state class…
    assert.ok(doneRow.classList.contains('ntcal-agenda-row--done'), 'done row is marked done');
    assert.ok(!openRow.classList.contains('ntcal-agenda-row--done'), 'open row is not');
    // …and that class is what strikes and dims it.
    const css = readFileSync(join(REPO, 'src/calloy/css/agenda.css'), 'utf8');
    assert.match(css, /\.ntcal-agenda-row--done[^{]*\{[^}]*line-through/, 'done rows are struck through');
    assert.match(css, /\.ntcal-agenda-row--done[^{]*\{[^}]*(?:opacity|nt-ink-faint|color)/, 'done rows are dimmed');
  } finally {
    cal.destroy();
  }
});

test('A-12: overdue rules — a timed-due task flips when its instant passes, a date-only task only the next display-zone day, a completed one never (§10.5, plan T-14)', () => {
  const NY = 'America/New_York';
  const at = (civil) => civilToInstant(civil.slice(0, 10), civil.slice(11, 16), NY).epochMs;
  const doc = normalize(docWithLocal({
    tasks: [
      { id: 't_timed', title: 'Timed', dueDate: '2027-03-10', dueTime: '12:00' },
      { id: 't_date', title: 'Date only', dueDate: '2027-03-10' },
      { id: 't_done', title: 'Done late', dueDate: '2027-03-10', dueTime: '09:00', done: true },
    ],
  }), [], { zone: NY });
  const range = { start: '2027-03-08', endExclusive: '2027-03-12' };
  const overdueOf = (now) => {
    // `now` is injected, so every boundary below is exact — no wall-clock races.
    const model = buildModel(doc, range, { zone: NY, now });
    return Object.fromEntries(model.occurrences.map((o) => [o.itemId, o.overdue]));
  };

  // Timed-due: strictly "the instant has passed" — the due minute itself is not yet overdue.
  assert.deepEqual(overdueOf(at('2027-03-10T09:00')),
    { t_timed: false, t_date: false, t_done: false }, 'nothing overdue before its due time');
  assert.deepEqual(overdueOf(at('2027-03-10T12:00')),
    { t_timed: false, t_date: false, t_done: false }, 'exactly at the due instant is not overdue');
  assert.deepEqual(overdueOf(at('2027-03-10T12:01')),
    { t_timed: true, t_date: false, t_done: false }, 'a minute past the due instant is overdue');

  // Date-only: never overdue ON its own date, even at 23:59 display-zone time; it flips the day after.
  assert.deepEqual(overdueOf(at('2027-03-10T23:59')),
    { t_timed: true, t_date: false, t_done: false }, 'due-today date-only is not overdue on its own date');
  assert.deepEqual(overdueOf(at('2027-03-11T00:00')),
    { t_timed: true, t_date: true, t_done: false }, 'date-only flips only once the date has passed');

  // "completed tasks are not overdue": t_done (due 09:00) stays false at every `now` above.
});

test('A-12: overdue follows the DISPLAY zone — a Tokyo timed task is overdue while New York is still on March 9; device-mode date-only flips with the device date (§10.5, T-14)', () => {
  const NY = 'America/New_York';
  const TOKYO = 'Asia/Tokyo';
  const at = (civil, zone = NY) => civilToInstant(civil.slice(0, 10), civil.slice(11, 16), zone).epochMs;
  const range = { start: '2027-03-09', endExclusive: '2027-03-10' };

  // A task stored in Asia/Tokyo: due 2027-03-10 05:00 JST = 2027-03-09 20:00Z = 15:00 in New York.
  // Displayed in NY it lands on March 9 at 15:00 — the instant rule flips it mid-day, while the
  // NY calendar date is still March 9 (a date-style rule would not).
  const docTokyo = normalize(docWith({
    tasks: [timedTask({ id: 't_tokyo', title: 'Tokyo', dueDate: '2027-03-10', dueTime: '05:00', zone: TOKYO })],
  }), [], { zone: NY });
  const tokyoOverdue = (now) => buildModel(docTokyo, range, { zone: NY, now }).occurrences[0].overdue;
  assert.equal(todayInZone(NY, at('2027-03-09T23:00')), '2027-03-09', 'sanity: NY is still on March 9');
  assert.equal(tokyoOverdue(at('2027-03-09T14:59', NY)), false, 'before the due instant');
  assert.equal(tokyoOverdue(at('2027-03-09T15:01', NY)), true,
    'the instant rule fires at 15:01 NY time, one day before the task\'s Tokyo due date');

  // Date-only rule follows the display zone: on a Tokyo device the date already moved past the
  // due date while New York still reads March 9.
  const docDate = normalize(docWith({
    tasks: [{ id: 't_d', title: 'Date only', due: '2027-03-09' }],
  }), [], { zone: NY });
  const now = at('2027-03-09T20:01', 'UTC'); // Tokyo: March 10 05:01 — New York: March 9 15:01.
  const deviceModel = buildModel(docDate, range,
    { zone: NY, zoneDisplay: 'device', deviceZone: TOKYO, now });
  assert.equal(deviceModel.occurrences[0].overdue, true,
    'device display mode: the Tokyo date has passed the due date');
  const docModel = buildModel(docDate, range, { zone: NY, now });
  assert.equal(docModel.occurrences[0].overdue, false,
    'document display mode: New York still reads March 9, so nothing has passed');
});

test('A-12: the agenda marks unfinished past-due tasks with a danger-coloured "Overdue" label; due-today and completed rows carry none (§10.5)', (t) => {
  const today = todayInZone('America/New_York');
  const yesterday = civilDateFromOrdinal(dayOrdinal(today) - 1);
  // Pin the wall clock to today at 12:00 NY: the due-23:00 task must stay "before its due
  // instant", so the row is not overdue no matter what time of day the suite actually runs.
  t.mock.method(Date, 'now', () => civilToInstant(today, '12:00', 'America/New_York').epochMs);
  const doc = normalize(docWithLocal({
    settings: AGENDA_SETTINGS,
    tasks: [
      { id: 't_past_date', title: 'Date past', dueDate: yesterday },
      { id: 't_past_time', title: 'Time past', dueDate: yesterday, dueTime: '23:00' },
      { id: 't_done', title: 'Done past', dueDate: yesterday, dueTime: '23:00', done: true },
      { id: 't_today', title: 'Due today', dueDate: today, dueTime: '23:00' },
    ],
  }), [], { zone: 'America/New_York' });
  const { cal, host } = mountCalendar(doc, { date: yesterday });
  try {
    const rows = findAll(host, 'ntcal-agenda-row');
    const rowOf = (id) => rows.find((r) => r.dataset.itemId === id);
    const overdueRows = rows.filter((r) => r.classList.contains('ntcal-agenda-row--overdue'));
    assert.deepEqual(overdueRows.map((r) => r.dataset.itemId).sort(), ['t_past_date', 't_past_time'],
      'both past-due unfinished tasks are overdue rows');
    for (const r of overdueRows) {
      assert.match(r.textContent, /Overdue/, `the ${r.dataset.itemId} row shows an "Overdue" marker`);
      const label = findAll(r, 'ntcal-agenda-title')[0].getAttribute('aria-label');
      assert.match(label, /overdue/, 'the accessible name says overdue too');
    }
    assert.ok(!rowOf('t_done').classList.contains('ntcal-agenda-row--overdue'), 'completed is never overdue');
    assert.ok(!rowOf('t_today').classList.contains('ntcal-agenda-row--overdue'), 'due-today is not overdue');

    // The marker and the row edge are in the danger colour.
    const css = readFileSync(join(REPO, 'src/calloy/css/agenda.css'), 'utf8');
    assert.match(css, /\.ntcal-agenda-row--overdue[^{]*\{[^}]*ntcal-danger/, 'the row edge is danger-coloured');
    assert.match(css, /\.ntcal-agenda-overdue[^{]*\{[^}]*ntcal-danger/, 'the "Overdue" marker is danger-coloured');
  } finally {
    cal.destroy();
  }
});

test('A-34: toggling a task in agenda view — checkbox immediate, ONE onCommit, row moves to completed (§10.5)', async () => {
  // Given: agenda view with one open task and one event, both today.
  const today = todayInZone('America/New_York');
  const doc = normalize(docWithLocal({
    settings: AGENDA_SETTINGS,
    events: [{ id: 'e_am', title: 'Lecture', start: `${today}T09:00`, end: `${today}T10:00`, allDay: false }],
    tasks: [{ id: 't1', title: 'Problem set 4', dueDate: today, dueTime: null }],
  }), [], { zone: 'America/New_York' });
  const commits = [];
  const { cal, host } = mountCalendar(doc, { date: today, onCommit: (payload) => commits.push(payload.doc) });
  try {
    const day = agendaDay(host, today);
    const check = findAll(day, 'ntcal-agenda-check')[0];
    assert.equal(check.checked, false, 'starts unchecked');

    // When: the checkbox is toggled on.
    check.checked = true;
    check.dispatchEvent({ type: 'change', target: check });

    // "Checkbox updates immediately": the re-rendered row is done and still checked.
    const day2 = agendaDay(host, today);
    const rows = findAll(day2, 'ntcal-agenda-row');
    const tRow = rows.find((r) => r.dataset.itemId === 't1');
    assert.ok(tRow.classList.contains('ntcal-agenda-row--done'), 'row is marked done immediately');
    assert.equal(findAll(tRow, 'ntcal-agenda-check')[0].checked, true, 'the checkbox stays checked');

    // The commit fires once per frame (spec §8.3) — let the microtask flush run.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // "onCommit fires once".
    assert.equal(commits.length, 1, `exactly one onCommit (got ${commits.length})`);
    assert.equal(JSON.parse(commits[0]).tasks.find((t) => t.id === 't1').done, true, 'the committed document has done:true');

    // "row moves to the completed group": it now follows the open rows of the same group.
    const eRow = rows.find((r) => r.dataset.itemId === 'e_am');
    assert.ok(rows.indexOf(tRow) > rows.indexOf(eRow), 'the completed row moved after the open ones');
  } finally {
    cal.destroy();
  }
});

test('A-34: aria-live announces "Problem set 4 completed" after the toggle', () => {
  const today = todayInZone('America/New_York');
  const doc = normalize(docWithLocal({
    settings: AGENDA_SETTINGS,
    tasks: [{ id: 't1', title: 'Problem set 4', dueDate: today, dueTime: null }],
  }), [], { zone: 'America/New_York' });
  const { cal, host } = mountCalendar(doc, { date: today, agendaFilter: 'all' });
  try {
    const day = agendaDay(host, today);
    const check = findAll(day, 'ntcal-agenda-check')[0];
    check.checked = true;
    check.dispatchEvent({ type: 'change', target: check });

    const status = findOne(host, 'ntcal-status');
    assert.match(status.textContent, /Problem set 4 completed/,
      `aria-live announces the completed title: "${status.textContent}"`);
  } finally {
    cal.destroy();
  }
});

// ---------------------------------------------------------------------------------------------
// v2 storage model — docs/timezone-migration-plan.md §4.3 load rules. Timed values are UTC instants
// at minute precision, each item that holds one names its IANA zone, a repeating timed item keeps
// its local schedule in `recurrence.localStart`/`localEnd`/`localDue`, and date-only values float.
// ---------------------------------------------------------------------------------------------

const v2 = (o) => docWith({ settings: { timezone: 'America/New_York', firstDayOfWeek: 1 }, ...o });
const load = (doc) => {
  const issues = [];
  return { doc: normalize(doc, issues, { zone: 'UTC' }), issues };
};

test('§4.3: a timed item with no zone is repaired to the planner zone, verbatim, with a repair', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:00:00Z', allDay: false }] }));
  assert.equal(doc.events[0].zone, 'America/New_York');
  assert.equal(doc.events[0].start, '2027-02-01T14:00:00Z', 'the instant itself is never moved by the zone repair');
  assert.deepEqual(issues.map((i) => [i.level, i.itemId]), [['repaired', 'e']]);
  assert.match(issues[0].message, /no time zone/);
});

test('§4.3 (T-10): an unknown item zone is kept verbatim with a tz_unknown notice; its instants are kept exactly', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:00:00Z', zone: 'Mars/Olympus', allDay: false }] }));
  assert.equal(doc.events[0].zone, 'Mars/Olympus', 'never rewritten by a read');
  assert.deepEqual([doc.events[0].start, doc.events[0].end], ['2027-02-01T14:00:00Z', '2027-02-01T15:00:00Z']);
  assert.deepEqual(issues.map((i) => [i.level, i.code, i.itemId]), [['notice', 'tz_unknown', 'e']], 'a notice, not a repair: loading never commits');
});

test('§4.3: an item zone the runtime only knows by an alias is kept, with a tz_alias notice', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:00:00Z', zone: 'Reykjavik', allDay: false }] }));
  assert.equal(doc.events[0].zone, 'Reykjavik');
  assert.deepEqual(issues.map((i) => [i.level, i.code, i.itemId]), [['notice', 'tz_alias', 'e']]);
});

test('§4.3 (T-9): a floating item keeps an optional zone as is; a non-string zone is dropped with a repair', () => {
  const kept = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01', end: '2027-02-01', zone: 'Europe/Paris', allDay: true }] }));
  assert.equal(kept.doc.events[0].zone, 'Europe/Paris', 'toggling all-day off later restores it');
  assert.deepEqual(kept.issues, []);
  const bad = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01', end: '2027-02-01', zone: 42, allDay: true }] }));
  assert.equal('zone' in bad.doc.events[0], false);
  assert.equal(bad.issues.filter((i) => i.level === 'repaired').length, 1);
});

test('§4.3: a series with no anchor reads it from its stored instants in the item zone, with a repair', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:15:00Z', zone: 'America/New_York', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01' } }] }));
  assert.deepEqual([doc.events[0].recurrence.localStart, doc.events[0].recurrence.localEnd], ['2027-02-01T09:00', '2027-02-01T10:15']);
  assert.deepEqual(issues.map((i) => i.level), ['repaired']);
  assert.match(issues[0].message, /no local start time/);
});

test('§4.3: an anchor that ends at or before it starts becomes 60 minutes long, with a repair', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:00:00Z', zone: 'America/New_York', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01', localStart: '2027-02-01T09:00', localEnd: '2027-02-01T08:00' } }] }));
  assert.equal(doc.events[0].recurrence.localEnd, '2027-02-01T10:00');
  assert.deepEqual(issues.map((i) => i.level), ['repaired']);
});

test('§4.3 (A-89): series instants that disagree with the anchor are re-derived in memory with a notice, not a repair', () => {
  // The anchor says 09:00 New York (14:00Z); the stored instant says 15:00Z — a hand edit or another tz database.
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T15:00:00Z', end: '2027-02-01T16:00:00Z', zone: 'America/New_York', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01', localStart: '2027-02-01T09:00', localEnd: '2027-02-01T10:00' } }] }));
  assert.deepEqual([doc.events[0].start, doc.events[0].end], ['2027-02-01T14:00:00Z', '2027-02-01T15:00:00Z'], 'the anchor is authoritative');
  assert.deepEqual(issues.map((i) => [i.level, i.code, i.itemId]), [['notice', 'stale_series_instants', 'e']]);
});

test('§4.3: a series in an unknown zone keeps its stored instants — they are what its offset is read from', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01T15:00:00Z', end: '2027-02-01T16:00:00Z', zone: 'Mars/Olympus', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01', localStart: '2027-02-01T09:00', localEnd: '2027-02-01T10:00' } }] }));
  assert.equal(doc.events[0].start, '2027-02-01T15:00:00Z');
  assert.deepEqual(issues.map((i) => i.code), ['tz_unknown'], 'no stale notice can be judged without the zone');
});

test('§4.3: anchor keys an item does not use are dropped with a repair (a floating series has no local time)', () => {
  const { doc, issues } = load(v2({ events: [{ id: 'e', title: 'x', start: '2027-02-01', end: '2027-02-01', allDay: true,
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01', localStart: '2027-02-01T09:00' } }] }));
  assert.equal('localStart' in doc.events[0].recurrence, false);
  assert.ok(issues.some((i) => i.level === 'repaired' && /localStart/.test(i.message)));
});

test('§4.3 (T-2): a task `due` is a floating date or an instant with a zone; a repeating timed task gets its localDue', () => {
  const { doc, issues } = load(v2({ tasks: [
    { id: 'd', title: 'date', due: '2027-02-01' },
    { id: 'i', title: 'instant', due: '2027-02-01T14:00:00Z', zone: 'America/New_York' },
    { id: 's', title: 'series', due: '2027-02-01T14:00:00Z', zone: 'America/New_York', recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01' } },
  ] }));
  const [d, i, s] = doc.tasks;
  assert.deepEqual([d.due, 'zone' in d], ['2027-02-01', false], 'a date-only task floats and needs no zone');
  assert.deepEqual([i.due, i.zone], ['2027-02-01T14:00:00Z', 'America/New_York']);
  assert.equal(s.recurrence.localDue, '2027-02-01T09:00');
  assert.deepEqual(issues.map((x) => [x.level, x.itemId]), [['repaired', 's']], 'only the derived anchor is reported');
});

test('§4.3: a task with no usable `due` is due today with a repair; v1 dueDate/dueTime are not read', () => {
  const { doc, issues } = load(v2({ tasks: [{ id: 't', title: 'x', dueDate: '2027-02-01', dueTime: '09:00' }] }));
  assert.match(doc.tasks[0].due, /^\d{4}-\d{2}-\d{2}$/, 'a date, never an invented time');
  assert.notEqual(doc.tasks[0].due, '2027-02-01', 'there is no v1 reader (plan §2: dev only)');
  assert.ok(issues.some((i) => i.level === 'repaired' && /no valid due date/.test(i.message)));
});

test('§4.3: an all-day series with a timed occurrence needs a zone — a missing one is repaired to the planner zone', () => {
  const { doc, issues } = load(v2({ events: [{ ...ALL_DAY_SERIES,
    overrides: { '2027-03-08': { allDay: false, start: '2027-03-08T14:00:00Z', end: '2027-03-08T15:00:00Z' } } }] }));
  assert.equal(doc.events[0].zone, 'America/New_York');
  assert.deepEqual(doc.events[0].overrides['2027-03-08'], { start: '2027-03-08T14:00:00Z', end: '2027-03-08T15:00:00Z', allDay: false });
  assert.deepEqual(issues.map((i) => i.level), ['repaired']);
});

test('§4.3: a task override stores `due` in the occurrence shape; an event bound on a task is dropped and reported', () => {
  const { doc, issues } = load(v2({ tasks: [{ id: 't', title: 'x', due: '2027-02-01T14:00:00Z', zone: 'America/New_York',
    recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-01', localDue: '2027-02-01T09:00' },
    overrides: {
      '2027-02-08': { due: '2027-02-09T15:30:00Z' },
      '2027-02-15': { due: '2027-02-16' },
      '2027-02-22': { title: 'Kept', start: '2027-02-22T14:00:00Z' },
    } }] }));
  assert.deepEqual(doc.tasks[0].overrides, {
    '2027-02-08': { due: '2027-02-09T15:30:00Z' },
    '2027-02-15': { due: '2027-02-16' },
    '2027-02-22': { title: 'Kept' },
  });
  assert.deepEqual(issues.map((i) => [i.level, i.itemId]), [['repaired', 't']]);
  assert.match(issues[0].message, /“start”/, 'the dropped field is named');
});

test('§4.3: the canonical v3 key order — zone after the bounds, rule parts in RRULE order, anchors last', () => {
  const text = serialize(normalize(v2({
    events: [
      timedEvent({ id: 'e', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', recurrence: { until: '2027-03-01', byDay: ['MO'], freq: 'weekly' } }),
      timedEvent({ id: 'f', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00', recurrence: { count: 4, wkst: 'SU', interval: 2, freq: 'weekly' } }),
    ],
    tasks: [{ id: 't', title: 'x', due: '2027-02-01T14:00:00Z', zone: 'America/New_York' }],
  }), [], { zone: 'UTC' }));
  const out = JSON.parse(text);
  assert.equal(out.version, 3);
  assert.deepEqual(Object.keys(out.events[0]), ['id', 'title', 'description', 'categoryId', 'color', 'start', 'end', 'zone', 'allDay', 'recurrence', 'exdates', 'overrides']);
  assert.deepEqual(Object.keys(out.events[0].recurrence), ['freq', 'interval', 'byDay', 'until', 'localStart', 'localEnd']);
  assert.deepEqual(Object.keys(out.events[1].recurrence), ['freq', 'interval', 'byDay', 'wkst', 'count', 'localStart', 'localEnd']);
  assert.deepEqual(Object.keys(out.tasks[0]), ['id', 'title', 'description', 'categoryId', 'color', 'due', 'zone', 'done', 'doneAt', 'recurrence', 'completions']);
});

test('A-30: both fixtures load with no issues at all and are already canonical', () => {
  for (const name of ['semester-2027', 'dst-edge']) {
    const text = fixtureText(name);
    const issues = [];
    const out = serialize(normalize(parseDocument(text), issues, { zone: 'America/New_York' }));
    assert.deepEqual(issues, [], `${name} loads cleanly`);
    assert.equal(out, text, `${name} is stored byte-identically to its canonical form`);
  }
});

});

describe("task-recurrence", async () => {
/**
 * task-recurrence.test.js — the two audit defects in the document path:
 *
 * H4: a task's `exdates`/`overrides` skipped normalization (they were not in TASK_KEYS, so
 *     normalize() copied them through unchecked) and a malformed one crashed buildModel() with a
 *     bare TypeError (spec §3.4 rules table, §7.4, §8.4, scenario A-78). Tasks carry the same
 *     occurrence exceptions events do; the task override field is `due` (v2: a date, or a UTC
 *     instant in the task's zone), not `start`/`end`/`allDay`.
 * H5: normalize() deleted unknown keys inside `settings` and `categories` (spec §3.4 rules table
 *     "Unknown item-level, settings-level, category-level, or top-level keys — preserved verbatim",
 *     §3.6 forward compatibility), while A-27 only exercised event-level and top-level keys.
 */


const ZONE = { zone: 'UTC' };
const MODEL = { zone: 'UTC', now: Date.parse('2027-03-01T12:00:00Z') };
const said = (issues, re) => issues.filter((i) => i.level === 'repaired' && re.test(i.message)).length;

/** A weekly task series anchored on its due date (2027-03-03 is a Wednesday). */
const TASK_SERIES = {
  id: 't_rec', title: 'Reading', due: '2027-03-03', zone: 'UTC',
  recurrence: { freq: 'weekly', until: '2027-05-03' },
};

// ---------------------------------------------------------------------------------------------
// H4 — task exdates and overrides go through the same validation events do
// ---------------------------------------------------------------------------------------------

test('H4: a malformed task exdates is dropped and reported; buildModel never sees a bare TypeError', () => {
  const issues = [];
  const doc = normalize(docWith({ tasks: [{ ...TASK_SERIES, exdates: 5 }] }), issues, ZONE);

  assert.deepEqual(doc.tasks[0].exdates, [], 'the malformed field is dropped, not passed through');
  assert.ok(said(issues, /skipped occurrences/) === 1,
    `the drop is reported as a repair, got ${JSON.stringify(issues)}`);
  assert.doesNotThrow(
    () => buildModel(doc, { start: '2027-02-15', endExclusive: '2027-02-22' }, MODEL),
    'buildModel must not throw a bare TypeError on a normalized document (spec §8.4)',
  );
});

test('H4: a well-formed task exdates is normalized and preserved like an event’s (A-75a rules)', () => {
  const issues = [];
  const doc = normalize(docWith({
    tasks: [{
      ...TASK_SERIES,
      exdates: ['2027-03-10', '2027-03-03', '2027-03-10', '2027-03-17T09:00:00', 'nope', '2027-03-24T09:00Z'],
    }],
  }), issues, ZONE);

  assert.deepEqual(doc.tasks[0].exdates, ['2027-03-03', '2027-03-10', '2027-03-17T09:00'],
    'de-duplicated, sorted, seconds truncated; the junk and the offset entry are not kept');
  assert.equal(said(issues, /Seconds were dropped/), 1, 'the seconds truncation is reported');
  assert.equal(said(issues, /not a valid date/), 2, 'the junk and the offset entry are each reported');
  const droppedOffset = issues.find((i) => i.value === '2027-03-24T09:00Z');
  assert.ok(droppedOffset, 'the rejected offset entry is reported with its value');

  const occ = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, MODEL).occurrences
    .filter((o) => o.itemId === 't_rec');
  assert.deepEqual(occ.map((o) => o.key), ['t_rec@2027-03-17', 't_rec@2027-03-24'],
    'the date skip removes its occurrence (03-10, and 03-03 itself); a datetime skip key never '
    + 'matches a task’s date key, so 03-17 and 03-24 stay; 03-31 is outside the half-open range');

  const again = [];
  const twice = normalize(doc, again, ZONE);
  assert.deepEqual(again, [], 'normalizing the result again reports nothing');
  assert.equal(serialize(twice), serialize(doc), 'and the document is byte-stable');
});

test('H4: a well-formed task override (`due`) is preserved; event-only and v1 fields are dropped', () => {
  const issues = [];
  const doc = normalize(docWith({
    settings: { timezone: 'UTC', firstDayOfWeek: 1 },
    tasks: [{
      ...TASK_SERIES,
      overrides: {
        '2027-03-10': { due: '2027-03-11T14:30:00Z', title: 'Chapter 9' },
        '2027-03-17': { start: '2027-03-18T09:00:00Z', color: 'chartreuse' },
        // v1's override fields are not v2 changes: dropped and reported, never misread.
        '2027-03-24': { dueDate: '2027-03-25', dueTime: '10:00' },
      },
    }],
  }), issues, ZONE);

  assert.deepEqual(doc.tasks[0].overrides, {
    '2027-03-10': { title: 'Chapter 9', due: '2027-03-11T14:30:00Z' },
  }, 'a task occurrence changes its `due` (plan §4.3); start/color are not task fields');
  assert.equal(said(issues, /invalid “start”/), 1, 'the event-only field is reported');
  assert.equal(said(issues, /invalid “color”/), 1, 'the non-palette color is reported');
  assert.equal(said(issues, /not an allowed change/), 2, 'each v1 field is reported');
  assert.equal(said(issues, /no usable change/), 2, 'the patches left with nothing are dropped and reported');

  const occ = buildModel(doc, { start: '2027-03-08', endExclusive: '2027-03-15' }, MODEL).occurrences;
  assert.deepEqual(occ.map((o) => [o.key, o.title, o.start.date, o.start.time, o.overridden]),
    [['t_rec@2027-03-10', 'Chapter 9', '2027-03-11', '14:30', true]],
    'the override renders at its new due date and time under the original key');

  const again = [];
  const twice = normalize(doc, again, ZONE);
  assert.deepEqual(again, [], 'normalizing the result again reports nothing');
  assert.equal(serialize(twice), serialize(doc), 'and the document is byte-stable');
});

test('H4: a malformed task overrides is dropped and reported; buildModel survives', () => {
  const issues = [];
  const doc = normalize(docWith({ tasks: [{ ...TASK_SERIES, overrides: 7 }] }), issues, ZONE);

  assert.deepEqual(doc.tasks[0].overrides, {}, 'the malformed field is dropped, not passed through');
  assert.equal(said(issues, /customized occurrences/), 1, 'the drop is reported as a repair');
  assert.doesNotThrow(
    () => buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-22' }, MODEL),
  );
});

// ---------------------------------------------------------------------------------------------
// H5 — unknown settings and category keys are preserved (spec §3.6 forward compatibility)
// ---------------------------------------------------------------------------------------------

test('H5: unknown settings and category keys survive normalize (the A-27 mechanism, extended)', () => {
  const doc = normalize(docWith({
    settings: { timezone: 'UTC', 'x-future': 1 },
    categories: [{ id: 'c', name: 'C', color: 'pine', order: 0, 'x-icon': 'flask' }],
  }), [], ZONE);
  assert.equal(doc.settings['x-future'], 1, 'an unknown settings key is preserved');
  assert.equal(doc.categories[0]['x-icon'], 'flask', 'an unknown category key is preserved');
});

test('H5: known settings and category keys are still validated and repaired alongside the unknowns', () => {
  const issues = [];
  const doc = normalize(docWith({
    settings: { timezone: 'UTC', defaultView: 'gantt', 'x-future': { deep: [1, 2] } },
    categories: [{ id: 'c', name: 'C', color: 'chartreuse', order: 'zero' }],
  }), issues, ZONE);

  assert.equal(doc.settings.defaultView, 'month', 'a known key is repaired exactly as before');
  assert.equal(doc.settings['x-future'].deep[1], 2, 'the unknown value is preserved verbatim, nested');
  assert.equal(doc.categories[0].color, 'uncategorized', 'a non-palette category color is still repaired');
  assert.equal(doc.categories[0].order, 0, 'a non-integer order still falls back');
  assert.ok(issues.length > 0, 'and every known-key repair is still reported');
});

test('H5: preserved unknown keys round-trip byte-stably, appended alphabetically (A-30)', () => {
  const input = docWith({
    settings: { timezone: 'UTC', 'x-future': 1, 'a-note': 'hi' },
    categories: [{ id: 'c', name: 'C', color: 'pine', order: 0, 'x-icon': 'flask', 'a-flag': true }],
  });
  const a = serialize(normalize(input, [], ZONE));
  const b = serialize(normalize(parseDocument(a), [], ZONE));
  assert.equal(a, b, 'the document round-trips byte-identically with its unknown keys');

  const parsed = JSON.parse(a);
  const sKeys = Object.keys(parsed.settings);
  assert.deepEqual(sKeys.slice(0, 11), [
    'timezone', 'firstDayOfWeek', 'defaultView', 'dayStartHour', 'dayEndHour', 'slotMinutes',
    'termStart', 'termEnd', 'hideCompleted', 'zoneDisplay', 'locale',
  ], 'the documented settings keys keep their order');
  assert.deepEqual(sKeys.slice(11), ['a-note', 'x-future'], 'unknown settings keys are appended alphabetically');
  assert.deepEqual(Object.keys(parsed.categories[0]), ['id', 'name', 'color', 'order', 'a-flag', 'x-icon'],
    'unknown category keys are appended alphabetically after the documented ones');
});
});
