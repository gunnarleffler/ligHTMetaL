import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { expandSeries, findOverride, occurrenceKey, occurrenceSpan, orphanedOverrideCount } from "../../src/calloy/recurrence.js";
import { buildModel } from "../../src/calloy/model.js";
import { pastTermItemIds } from "../../src/calloy/plan.js";
import { normalize, serialize } from "../../src/calloy/doc.js";
import { toggleTaskDone } from "../../src/calloy/mutate.js";
import { docWith, localEvent, localTask, timedEvent, docWithLocal, instantOf } from "./helpers.js";
import { projectItem } from "../../src/calloy/project.js";
import { fakeDocument, findAll, findOne } from "./fake-dom.js";
import { addDays } from "../../src/calloy/dates.js";

/** Consolidated CALloy tests: recurrence.test.js, occurrence-key-at.test.js, orphans.test.js, until-cap-dst-gap.test.js */

describe("recurrence", async () => {
// expandSeries / occurrenceKey unit tests: A-35, A-36, A-37, A-38, A-39.
//
// These exercise the expander directly rather than through plan(), so a wrong
// total or a mis-phased week fails here and not in a view's row count.
// Values are the expander's own output, re-derived from the rule rather than
// copied from the spec table (see the A-35 note below).


const RANGE = { start: '2027-01-01', endExclusive: '2027-07-01' };

/**
 * Weekly Mon+Thu at 09:00→10:15, seeded Tuesday 2027-01-12, running to 2027-05-01. The Tuesday is
 * not a rule day, but the anchor is always occurrence 1 (rule.js, RFC 5545 DTSTART).
 */
const weekly = (overrides = {}) => ({
  id: 'p1',
  start: '2027-01-12T09:00',
  end: '2027-01-12T10:15',
  recurrence: { freq: 'weekly', interval: 1, byDay: ['MO', 'TH'], until: '2027-05-01' },
  ...overrides,
});

test('A-35 weekly Mon+Thu stops at until, keeps 09:00 across the DST gap', () => {
  const { occurrences, truncated } = expandSeries(weekly(), 'event', RANGE, {});

  // 2027-01-14 (the first rule day) through 2027-04-29 is 106 days = 15 weeks + 1 day, and the
  // odd day out is the Thursday the span opens on: 15*2 + 1 = 31 rule days, plus the anchor = 32.
  assert.equal(occurrences.length, 32);
  assert.equal(truncated, false);

  assert.equal(occurrences[0].civilStart, '2027-01-12T09:00', 'the anchor Tuesday comes first');
  assert.equal(occurrences[1].civilStart, '2027-01-14T09:00');
  assert.equal(occurrences.at(-1).civilStart, '2027-04-29T09:00');

  for (const occ of occurrences) {
    assert.ok(occ.civilStart >= '2027-01-12T00:00', `before the series start: ${occ.civilStart}`);
    assert.ok(occ.civilStart <= '2027-05-01T23:59', `after until: ${occ.civilStart}`);
    assert.ok(occ.civilStart.endsWith('T09:00'), `wall time moved: ${occ.civilStart}`);
  }

  // The US DST jump is inside the series; the wall time is what must not drift.
  assert.ok(occurrences.some((o) => o.civilStart === '2027-03-11T09:00'));
  assert.ok(occurrences.some((o) => o.civilStart === '2027-03-15T09:00'));
});

test('A-36 daily interval 3 counts from the seed, not from the 1st', () => {
  const item = {
    id: 'p2',
    start: '2027-02-27T08:00',
    end: '2027-02-27T08:30',
    recurrence: { freq: 'daily', interval: 3, until: '2027-12-31' },
  };
  const { occurrences } = expandSeries(item, 'event', { start: '2027-02-01', endExclusive: '2027-04-01' }, {});

  // A-36's headline: 02-27, 03-02, 03-05. The whole run is the seed plus multiples of 3 days,
  // so the month boundary is invisible to it.
  assert.deepEqual(
    occurrences.map((o) => o.civilStart.slice(0, 10)),
    ['2027-02-27', '2027-03-02', '2027-03-05', '2027-03-08', '2027-03-11', '2027-03-14',
      '2027-03-17', '2027-03-20', '2027-03-23', '2027-03-26', '2027-03-29'],
  );
});

test('A-37 changing firstDayOfWeek does not re-phase an interval-2 week', () => {
  const item = {
    id: 'p3',
    start: '2027-01-12T09:00',
    end: '2027-01-12T10:15',
    recurrence: { freq: 'weekly', interval: 2, byDay: ['MO'], until: '2027-03-31' },
  };

  const mondays = expandSeries(item, 'event', RANGE, { firstDayOfWeek: 1 }).occurrences.map((o) => o.civilStart);
  const sundays = expandSeries(item, 'event', RANGE, { firstDayOfWeek: 0 }).occurrences.map((o) => o.civilStart);

  assert.deepEqual(mondays, [
    '2027-01-12T09:00', // the anchor Tuesday; its week's Monday is before it
    '2027-01-25T09:00',
    '2027-02-08T09:00',
    '2027-02-22T09:00',
    '2027-03-08T09:00',
    '2027-03-22T09:00',
  ]);
  assert.deepEqual(sundays, mondays);
});

test('A-38 an exdate removes that one occurrence and nothing else', () => {
  const plain = expandSeries(weekly(), 'event', RANGE, {});
  const skipped = expandSeries(weekly({ exdates: ['2027-02-15T09:00'] }), 'event', RANGE, {});

  assert.equal(plain.occurrences.length, 32);
  assert.equal(skipped.occurrences.length, 31);
  assert.ok(plain.occurrences.some((o) => o.civilStart === '2027-02-15T09:00'));
  assert.ok(!skipped.occurrences.some((o) => o.civilStart === '2027-02-15T09:00'));
  assert.deepEqual(
    skipped.occurrences.map((o) => o.civilStart),
    plain.occurrences.filter((o) => o.civilStart !== '2027-02-15T09:00').map((o) => o.civilStart),
  );
});

test('A-39 overrides key on the original civil start, so an RRULE edit keeps them', () => {
  const key = occurrenceKey(weekly(), '2027-02-18T09:00');
  assert.equal(key, 'p1@2027-02-18T09:00');

  const retuned = weekly({ recurrence: { freq: 'weekly', interval: 2, byDay: ['MO', 'TH'], until: '2027-05-01' } });
  assert.equal(occurrenceKey(retuned, '2027-02-18T09:00'), key);

  // `overridden` is driven by the item's own overrides map, keyed by the generated civil start.
  const civil = key.slice(key.indexOf('@') + 1);
  const { occurrences } = expandSeries(weekly({ overrides: { [civil]: { title: 'moved' } } }), 'event', RANGE, {});
  const hit = occurrences.find((o) => o.key === key);
  assert.ok(hit.overridden, 'override did not reach the occurrence it keys on');
  assert.equal(occurrences.filter((o) => o.overridden).length, 1);
});

test('a single item expands to itself inside the range and to nothing outside it', () => {
  const item = { id: 'one', start: '2027-02-10T09:00', end: '2027-02-10T10:00' };

  const inside = expandSeries(item, 'event', RANGE, {});
  assert.deepEqual(inside.occurrences, [{
    civilStart: '2027-02-10T09:00',
    key: 'one@2027-02-10T09:00',
    overridden: false,
  }]);
  assert.equal(inside.candidates, 1);

  const outside = expandSeries(item, 'event', { start: '2027-03-01', endExclusive: '2027-03-08' }, {});
  assert.deepEqual(outside.occurrences, []);
  assert.equal(outside.candidates, 0);
});

test('a series too large to expand is reported truncated, never silently cut short', () => {
  // model.js turns this flag into a user-visible notice, so the signal has to come from here.
  const item = { id: 'p_huge', start: '2027-01-12T09:00', recurrence: { freq: 'daily', interval: 1, until: '2027-12-31' } };
  const long = { start: '2027-01-01', endExclusive: '2028-01-01' };
  const budget = expandSeries(item, 'event', long, { firstDayOfWeek: 1, maxCandidates: 20 });
  const unlimited = expandSeries(item, 'event', long, { firstDayOfWeek: 1 });

  assert.equal(unlimited.truncated, false);
  assert.ok(unlimited.occurrences.length > 300, 'the same series expands fully without a budget');
  assert.equal(budget.truncated, true);
  // The budget counts DAYS EXAMINED, not occurrences found, so 20 days scanned can emit at most
  // 20 items. What matters is that it stopped inside the first 20 days and said so, rather than
  // silently returning a short list.
  assert.ok(budget.occurrences.length <= 20, 'the budget caps the work done');
  assert.match(budget.occurrences[0].civilStart, /^2027-01-12T09:00$/, 'what it did emit starts at the beginning');
  assert.match(budget.occurrences.at(-1).civilStart, /^2027-01-31T09:00$/, 'it stopped at the budget, not at the end of the series');
});

// ---------------------------------------------------------------------------------------------
// A-76 (spec §7.3): a long or ongoing item and a far-moved override are never dropped.
// ---------------------------------------------------------------------------------------------

/** Mondays 09:00-10:00 from 2027-02-01. */
const mondays = (overrides = {}) => ({
  id: 'p_mon',
  start: '2027-02-01T09:00',
  end: '2027-02-01T10:00',
  allDay: false,
  recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-31' },
  exdates: [],
  overrides: {},
  ...overrides,
});
const MOVED_14 = { '2027-02-08T09:00': { start: '2027-02-22T09:00', end: '2027-02-22T10:00' } };
const keysOf = (res) => res.occurrences.map((o) => o.key);

test('A-76 an override moving an occurrence +14 days is emitted for a range around the moved date', () => {
  const res = expandSeries(mondays({ overrides: MOVED_14 }), 'event', { start: '2027-02-21', endExclusive: '2027-02-24' }, { firstDayOfWeek: 1 });
  assert.deepEqual(res.occurrences, [
    { civilStart: '2027-02-08T09:00', key: 'p_mon@2027-02-08T09:00', overridden: true },
    { civilStart: '2027-02-22T09:00', key: 'p_mon@2027-02-22T09:00', overridden: false },
  ]);
  assert.equal(res.candidates, 3, 'candidates still count the days walked, not overrides inspected');
  assert.equal(res.truncated, false);
});

test('A-76 a moved override is emitted once when the walk also covers its own day', () => {
  const res = expandSeries(mondays({ overrides: MOVED_14 }), 'event', { start: '2027-02-01', endExclusive: '2027-03-01' }, { firstDayOfWeek: 1 });
  assert.equal(keysOf(res).filter((k) => k === 'p_mon@2027-02-08T09:00').length, 1);
  assert.deepEqual(keysOf(res), ['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22'].map((d) => `p_mon@${d}T09:00`));
});

test('A-76 an exdate on the original key still suppresses a moved override', () => {
  const res = expandSeries(mondays({ overrides: MOVED_14, exdates: ['2027-02-08T09:00'] }), 'event', { start: '2027-02-22', endExclusive: '2027-02-23' }, {});
  assert.deepEqual(keysOf(res), ['p_mon@2027-02-22T09:00']);
});

test('A-76 overrides reach the range from past `until` and from after the range', () => {
  // The last occurrence (2027-03-01, until is inclusive) is moved two weeks past `until`.
  const pastUntil = mondays({
    recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-01' },
    overrides: { '2027-03-01T09:00': { start: '2027-03-15T09:00', end: '2027-03-15T10:00' } },
  });
  assert.deepEqual(keysOf(expandSeries(pastUntil, 'event', { start: '2027-03-15', endExclusive: '2027-03-16' }, {})), ['p_mon@2027-03-01T09:00']);

  // A later occurrence moved back into an earlier range.
  const movedBack = mondays({ overrides: { '2027-03-22T09:00': { start: '2027-02-02T09:00', end: '2027-02-02T10:00' } } });
  const res = expandSeries(movedBack, 'event', { start: '2027-02-02', endExclusive: '2027-02-03' }, {});
  assert.deepEqual(res.occurrences, [{ civilStart: '2027-03-22T09:00', key: 'p_mon@2027-03-22T09:00', overridden: true }]);
});

test('A-76 a recurring task whose due date is moved +14 days is emitted for the moved date', () => {
  const task = {
    id: 't_wk',
    dueDate: '2027-02-03',
    dueTime: null,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-03-31' },
    exdates: [],
    overrides: { '2027-02-10': { dueDate: '2027-02-24' } },
  };
  const res = expandSeries(task, 'task', { start: '2027-02-24', endExclusive: '2027-02-25' }, {});
  assert.deepEqual(keysOf(res), ['t_wk@2027-02-10', 't_wk@2027-02-24']);
  assert.equal(res.occurrences[0].overridden, true);
});

test('A-41 stays separate: an override under a key the rule never generates is not emitted', () => {
  // Scope guard, not a regression test: each key below is an orphan — a Tuesday, the wrong time,
  // before the series start, past `until`, and not a date at all.
  const into = { start: '2027-02-22T12:00', end: '2027-02-22T13:00' };
  const orphans = mondays({
    overrides: {
      '2027-02-09T09:00': into,
      '2027-02-08T10:00': into,
      '2027-01-25T09:00': into,
      '2027-04-05T09:00': into,
      garbage: into,
    },
  });
  assert.deepEqual(keysOf(expandSeries(orphans, 'event', { start: '2027-02-22', endExclusive: '2027-02-23' }, {})), ['p_mon@2027-02-22T09:00']);
});

test('A-76 a malformed override outside the range never throws out of expansion', () => {
  const bad = mondays({ overrides: { '2027-03-08T09:00': { start: 'not-a-date' } } });
  assert.deepEqual(keysOf(expandSeries(bad, 'event', { start: '2027-02-22', endExclusive: '2027-02-23' }, {})), ['p_mon@2027-02-22T09:00']);
});

test('A-76 a non-recurring 10-day all-day event is emitted for a 1-day range on its 9th day', () => {
  const item = { id: 'long', start: '2027-02-01', end: '2027-02-10', allDay: true };
  const ninth = expandSeries(item, 'event', { start: '2027-02-09', endExclusive: '2027-02-10' }, {});
  assert.deepEqual(ninth.occurrences, [{ civilStart: '2027-02-01', key: 'long@2027-02-01', overridden: false }]);
  assert.equal(ninth.candidates, 1);
  assert.deepEqual(expandSeries(item, 'event', { start: '2027-02-11', endExclusive: '2027-02-12' }, {}).occurrences, []);
});

test('A-76 a non-recurring overnight event is in its second day; one ending at 00:00 is not', () => {
  const next = { start: '2027-02-10', endExclusive: '2027-02-11' };
  const overnight = { id: 'night', start: '2027-02-09T22:00', end: '2027-02-10T02:00', allDay: false };
  const toMidnight = { id: 'eve', start: '2027-02-09T22:00', end: '2027-02-10T00:00', allDay: false };
  assert.deepEqual(keysOf(expandSeries(overnight, 'event', next, {})), ['night@2027-02-09T22:00']);
  assert.deepEqual(keysOf(expandSeries(toMidnight, 'event', next, {})), [], 'half-open: ending at 00:00 does not reach the next day');
});

test('A-76 a recurring occurrence generated before the range but still running is emitted', () => {
  // Friday-Sunday all-day weekend, weekly; viewed on a Sunday.
  const weekend = {
    id: 'wkd', start: '2027-02-05', end: '2027-02-07', allDay: true,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['FR'], until: '2027-03-31' },
  };
  const sunday = expandSeries(weekend, 'event', { start: '2027-02-14', endExclusive: '2027-02-15' }, { firstDayOfWeek: 1 });
  assert.deepEqual(keysOf(sunday), ['wkd@2027-02-12']);
  assert.equal(sunday.candidates, 3, 'the walk reaches back exactly the item\'s own 2-day spill');

  const night = {
    id: 'shift', start: '2027-02-01T22:00', end: '2027-02-02T02:00', allDay: false,
    recurrence: { freq: 'daily', interval: 1, until: '2027-03-01' },
  };
  assert.deepEqual(keysOf(expandSeries(night, 'event', { start: '2027-02-10', endExclusive: '2027-02-11' }, {})),
    ['shift@2027-02-09T22:00', 'shift@2027-02-10T22:00']);
});

// ---------------------------------------------------------------------------------------------
// A-78: a stored override that cannot be applied never takes buildModel down. These patches are
// written straight into a normalized document, past normalize(), as a stale or hand-edited note
// (or a missed repair) would deliver them.
// ---------------------------------------------------------------------------------------------

const RANGE_WEEK = { start: '2027-03-01', endExclusive: '2027-03-08' };
const MODEL_OPTS = { zone: 'America/New_York', now: Date.parse('2027-03-02T12:00:00Z') };
const timedMonday = {
  id: 'tm', title: 'Timed', start: '2027-03-01T09:30', end: '2027-03-01T10:30', allDay: false,
  recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-04-30' }, exdates: [],
};
const allDayMonday = {
  id: 'ad', title: 'All day', start: '2027-03-01', end: '2027-03-02', allDay: true,
  recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-04-30' }, exdates: [],
};
const weeklyTask = {
  id: 'tk', title: 'Task', dueDate: '2027-03-03', dueTime: null,
  recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-04-30' },
};
/** A normalized v2 document (the civil literal stored in New York), then the malformed patch stored by hand. */
function storedDoc(item, kind, overrides) {
  const doc = normalize(docWith(kind === 'task' ? { tasks: [localTask(item)] } : { events: [localEvent(item)] }), [], { zone: 'America/New_York' });
  doc[kind === 'task' ? 'tasks' : 'events'][0].overrides = overrides;
  return doc;
}
const rendered = (doc) => buildModel(doc, RANGE_WEEK, MODEL_OPTS).occurrences
  .map((o) => [o.key, o.allDay, o.start.date, o.start.time, o.endExclusive.date, o.endExclusive.time]);

test('A-78 a malformed stored override never throws out of buildModel; the occurrence keeps its generated span', () => {
  const cases = [
    ['timed made all-day with no dates', timedMonday, 'event', { '2027-03-01T09:30': { allDay: true } },
      ['tm@2027-03-01T09:30', false, '2027-03-01', '09:30', '2027-03-01', '10:30']],
    ['all-day made timed with no times', allDayMonday, 'event', { '2027-03-01': { allDay: false } },
      ['ad@2027-03-01', true, '2027-03-01', '00:00', '2027-03-03', '00:00']],
    ['a date where a timed start belongs', timedMonday, 'event', { '2027-03-01T09:30': { start: '2027-03-02' } },
      ['tm@2027-03-01T09:30', false, '2027-03-01', '09:30', '2027-03-01', '10:30']],
    ['a datetime where an all-day end belongs', allDayMonday, 'event', { '2027-03-01': { end: '2027-03-02T10:00' } },
      ['ad@2027-03-01', true, '2027-03-01', '00:00', '2027-03-03', '00:00']],
    ['a task due that is neither a date nor an instant', weeklyTask, 'task', { '2027-03-03': { due: '2027-03-03T9am' } },
      ['tk@2027-03-03', true, '2027-03-03', '00:00', '2027-03-04', '00:00']],
  ];
  for (const [name, item, kind, overrides, expected] of cases) {
    let out;
    assert.doesNotThrow(() => { out = rendered(storedDoc(item, kind, overrides)); }, name);
    assert.deepEqual(out, [expected], name);
  }
});

test('A-78 occurrenceSpan falls back only for the patch: a usable switch is applied, a broken one is not', () => {
  const usable = occurrenceSpan(timedMonday, 'event', '2027-03-01T09:30', { allDay: true, start: '2027-03-02', end: '2027-03-02' });
  assert.deepEqual(usable, { allDay: true, startDate: '2027-03-02', startTime: '00:00', endDate: '2027-03-03', endTime: '00:00' },
    'a timed series made all-day with both dates renders all-day');
  const broken = occurrenceSpan(timedMonday, 'event', '2027-03-01T09:30', { allDay: true, start: '2027-03-02T09:00' });
  assert.deepEqual(broken, occurrenceSpan(timedMonday, 'event', '2027-03-01T09:30', {}));
  assert.throws(() => occurrenceSpan({ ...allDayMonday, end: 'nope' }, 'event', '2027-03-01', { title: 'x' }),
    'a span the item itself cannot produce still throws');
});

// §10.6 recurrence rows A-42 and A-43.

test('A-42: a recurring task checked, unchecked, re-checked keeps only completions — one key per occurrence', () => {
  // Given: a weekly task with one completion already stored for another week.
  const doc0 = normalize(docWith({
    tasks: [{
      id: 'r1', title: 'Reading notes', due: '2027-02-24',
      recurrence: { freq: 'weekly', byDay: ['WE'], until: '2027-06-30' },
      completions: { '2027-03-03': '2027-03-03T09:00:00Z' },
    }],
  }), [], { zone: 'America/New_York' });

  // Then: "checked on 2027-02-24 adds ONE completions key for that occurrence."
  let doc = toggleTaskDone(doc0, 'r1', '2027-02-24', { now: Date.parse('2027-02-24T14:30:00Z') });
  assert.equal(doc.tasks[0].completions['2027-02-24'], '2027-02-24T14:30:00Z',
    'the completions map gains the key, stamped with a real instant');
  assert.ok(doc.tasks[0].completions['2027-02-24'].endsWith('Z'), 'the stamp is a …Z instant');
  assert.equal(Object.keys(doc.tasks[0].completions).length, 2, 'exactly one new key, for that occurrence');

  // "other weeks are unaffected"
  assert.equal(doc.tasks[0].completions['2027-03-03'], '2027-03-03T09:00:00Z',
    'the pre-existing completion in another week is untouched');

  // "unchecked removes that key — not null"
  doc = toggleTaskDone(doc, 'r1', '2027-02-24', { now: Date.parse('2027-02-24T15:00:00Z') });
  assert.equal(doc.tasks[0].completions['2027-02-24'], undefined, 'the key is removed, not set to null');
  assert.ok(!('2027-02-24' in doc.tasks[0].completions), 'the key is gone from the map');
  assert.equal(doc.tasks[0].completions['2027-03-03'], '2027-03-03T09:00:00Z', 'other weeks still untouched');

  // "re-checked adds it again"
  doc = toggleTaskDone(doc, 'r1', '2027-02-24', { now: Date.parse('2027-02-24T16:00:00Z') });
  assert.equal(doc.tasks[0].completions['2027-02-24'], '2027-02-24T16:00:00Z', 'the key is back, re-stamped');

  // "done is never consulted": the task-level done flag never participates for a recurring task.
  for (const state of [doc0, doc]) {
    assert.ok(!state.tasks[0].done, 'no task-level done flag is consulted or set');
    assert.ok(!state.tasks[0].doneAt, 'no doneAt stamp either');
  }
});

test('A-43: a recurrence rule with an unsupported key is rejected — INVALID_DOCUMENT, nothing partially applied', () => {
  // v3 supports `count`. A planned part (byMonthDay) and the retired v2 key (daysOfWeek) are not.
  for (const [key, value, problem] of [['byMonthDay', [15], 'unsupported'], ['daysOfWeek', [1], 'unknown_key']]) {
    const raw = docWith({
      events: [timedEvent({
        id: 'e1', title: 'Series', start: '2027-02-01T09:00', end: '2027-02-01T10:00',
        recurrence: { freq: 'daily', interval: 1, count: 10, [key]: value },
      })],
    });
    const before = JSON.stringify(raw);

    let err = null;
    try {
      normalize(raw, [], { zone: 'America/New_York' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'normalize rejects the document outright');
    assert.equal(err.code, 'INVALID_DOCUMENT');
    assert.ok(err.message.includes(key), `message names the key: ${err?.message}`);
    assert.equal(err.details.problems[0].code, problem);

    // "nothing is partially applied": no half-normalized document escapes, the input is not mutated.
    assert.equal(JSON.stringify(raw), before, 'the input document was not partially rewritten');
  }
});

// ---------------------------------------------------------------------------------------------
// A-37 / §7.5: the phase of an interval > 1 series is a property of the DOCUMENT, not of the
// display setting. Weeks are buckets that start on the rule's wkst (MO unless stored);
// firstDayOfWeek must never re-phase a biweekly series (spec line ~1168: "changing that setting
// must not re-phase").
// ---------------------------------------------------------------------------------------------

/** The biweekly straddle series from the audit reproducer: Sun+Mon every other week, from 2027-01-11. */
const straddleDoc = (firstDayOfWeek) => docWith({
  settings: { timezone: 'UTC', firstDayOfWeek },
  events: [timedEvent({
    id: 'e', title: 'x', start: '2027-01-11T09:00', end: '2027-01-11T10:00', zone: 'UTC',
    recurrence: { freq: 'weekly', interval: 2, byDay: ['SU', 'MO'], until: '2027-02-28' },
  })],
});
const AUDIT_RANGE = { start: '2027-01-04', endExclusive: '2027-03-08' };

/** Occurrence key dates for a document under a given firstDayOfWeek, through the real pipeline. */
function occurrenceDates(doc, firstDayOfWeek) {
  const d = normalize({ ...doc, settings: { ...doc.settings, firstDayOfWeek } }, [], { zone: 'UTC' });
  return buildModel(d, AUDIT_RANGE, { zone: 'UTC', firstDayOfWeek }).occurrences.map((o) => o.key.split('@')[1].slice(0, 10));
}

test('A-37: a straddle biweekly series generates the SAME dates for all seven firstDayOfWeek values', () => {
  // The audit reproducer, as an assertion: every one of the seven display settings must produce
  // an identical occurrence set — "the phase is a property of the document, not of a display setting".
  const sets = [];
  for (const fdw of [0, 1, 2, 3, 4, 5, 6]) {
    sets.push({ fdw, dates: occurrenceDates(straddleDoc(), fdw) });
  }
  const [baseline, ...rest] = sets;
  assert.ok(baseline.dates.length > 0, 'the series generates something at all');
  for (const { fdw, dates } of rest) {
    assert.deepEqual(dates, baseline.dates,
      `firstDayOfWeek:${fdw} re-phased the series (got ${dates.join(',')}, want ${baseline.dates.join(',')})`);
  }
});

test('A-37: the straddle case pins the exact Monday-grid date list, on both fdw 0 and 1', () => {
  // interval:2, byDay [SU, MO] (Sunday+Monday straddle the week boundary), start Monday
  // 2027-01-11. The Monday grid is the only choice that makes A-37 true: weeks are 01-11, 01-18,
  // 01-25, 02-01, 02-08, 02-15, 02-22 — even ones on, each contributing its Monday and its Sunday.
  const expected = [
    '2027-01-11', '2027-01-17', '2027-01-25', '2027-01-31',
    '2027-02-08', '2027-02-14', '2027-02-22', '2027-02-28',
  ];
  assert.deepEqual(occurrenceDates(straddleDoc(), 1), expected, 'Monday-first');
  assert.deepEqual(occurrenceDates(straddleDoc(), 0), expected, 'Sunday-first');
});

test('A-37: a series starting on a SUNDAY stays anchored to that Sunday\'s week for every firstDayOfWeek', () => {
  // Anchor guard: the start's own week is always "on" — a Sunday start (which sits in the *previous*
  // Monday-grid week) must phase to every other Sunday, identical under all seven display settings.
  const doc = docWith({
    settings: { timezone: 'UTC' },
    events: [timedEvent({
      id: 'e', title: 'x', start: '2027-01-10T09:00', end: '2027-01-10T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', interval: 2, byDay: ['SU'], until: '2027-02-28' },
    })],
  });
  // 2027-01-10 is a Sunday: 01-10, 01-24, 02-07, 02-21 — the Sunday\'s own week anchored, every other.
  const expected = ['2027-01-10', '2027-01-24', '2027-02-07', '2027-02-21'];
  for (const fdw of [0, 1, 2, 3, 4, 5, 6]) {
    assert.deepEqual(occurrenceDates(doc, fdw), expected, `firstDayOfWeek:${fdw} re-anchored the Sunday series`);
  }
});

test('A-37 regression: an interval-1 weekly series is unaffected by firstDayOfWeek', () => {
  // interval 1 has no phase to shift: every listed weekday occurs in every week. The fix must not
  // touch this path at all.
  const doc = docWith({
    settings: { timezone: 'UTC' },
    events: [timedEvent({
      id: 'e', title: 'x', start: '2027-01-11T09:00', end: '2027-01-11T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['SU', 'MO', 'TH'], until: '2027-02-07' },
    })],
  });
  const expected = [
    '2027-01-11', '2027-01-14', '2027-01-17', '2027-01-18', '2027-01-21', '2027-01-24',
    '2027-01-25', '2027-01-28', '2027-01-31', '2027-02-01', '2027-02-04', '2027-02-07',
  ];
  for (const fdw of [0, 1, 2, 3, 4, 5, 6]) {
    assert.deepEqual(occurrenceDates(doc, fdw), expected, `firstDayOfWeek:${fdw} changed a weekly series`);
  }
});

// ---------------------------------------------------------------------------------------------
// Date-only skip keys on a timed series (spec §7.4, A-75a tolerance): normalize() deliberately
// keeps a 10-char exdate on any item, so the expander must honour one as "skip the occurrence
// the rule generates on that day" — a series has one time-of-day, so at most one occurrence per
// day can match. Measured before the fix: the reproducer below kept 1 occurrence on 2027-03-03
// (the date-only key was inert); after, it keeps 0.
// ---------------------------------------------------------------------------------------------

/** The reproducer series, normalized: timed Wednesdays 09:00–10:00, exdate '2027-03-03' kept as-is. */
function reproducerDoc(exdates) {
  const doc = normalize(docWith({
    events: [timedEvent({
      id: 'e_x', title: 'Timed lecture', start: '2027-02-17T09:00', end: '2027-02-17T10:00',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-04-30' },
      exdates,
    })],
  }), [], { zone: 'America/New_York' });
  assert.deepEqual(doc.events[0].exdates, exdates, 'normalize() keeps the key untouched (A-75a)');
  // recurrence.js reads the civil projection (plan §5.2): here, the anchor in New York.
  return projectItem(doc.events[0], 'event', 'America/New_York').item;
}
const WEEK_MARCH = { start: '2027-03-01', endExclusive: '2027-03-08' };

test('a date-only exdate skips the timed occurrence on that day, and nothing else', () => {
  const plain = expandSeries(reproducerDoc([]), 'event', WEEK_MARCH, {});
  const skipped = expandSeries(reproducerDoc(['2027-03-03']), 'event', WEEK_MARCH, {});

  // The control: without the skip the Wednesday is there; with it, the day is empty.
  assert.deepEqual(keysOf(plain), ['e_x@2027-03-03T09:00']);
  assert.equal(skipped.occurrences.filter((o) => o.civilStart.startsWith('2027-03-03')).length, 0);
  assert.deepEqual(keysOf(skipped), []);

  // …and nothing else moved: outside that week the two expansions are identical.
  const wide = { start: '2027-02-15', endExclusive: '2027-03-15' };
  const plainWide = expandSeries(reproducerDoc([]), 'event', wide, {});
  const skippedWide = expandSeries(reproducerDoc(['2027-03-03']), 'event', wide, {});
  assert.deepEqual(
    keysOf(skippedWide),
    keysOf(plainWide).filter((k) => k !== 'e_x@2027-03-03T09:00'),
  );
});

test('a datetime exdate still matches exactly: same day, different time, skips nothing', () => {
  // The 16-char key keeps its exact-string semantics on a timed series (spec §7.4 unchanged).
  const wrongTime = expandSeries(reproducerDoc(['2027-03-03T10:00']), 'event', WEEK_MARCH, {});
  assert.deepEqual(keysOf(wrongTime), ['e_x@2027-03-03T09:00'], 'a datetime key for another time is inert');
  const exact = expandSeries(reproducerDoc(['2027-03-03T09:00']), 'event', WEEK_MARCH, {});
  assert.deepEqual(keysOf(exact), [], 'the exact generated start is still skipped');
});

test('an all-day series still skips by its date-only exdate (behaviour unchanged)', () => {
  const ad = {
    id: 'ad', start: '2027-03-01', end: '2027-03-01', allDay: true,
    recurrence: { freq: 'daily', interval: 1, until: '2027-03-06' },
    exdates: ['2027-03-03'],
  };
  const res = expandSeries(ad, 'event', { start: '2027-03-01', endExclusive: '2027-03-07' }, {});
  assert.deepEqual(keysOf(res), ['ad@2027-03-01', 'ad@2027-03-02', 'ad@2027-03-04', 'ad@2027-03-05', 'ad@2027-03-06']);
});

test('a task series still skips by its date-only exdate (behaviour unchanged)', () => {
  const t = {
    id: 'tk2', dueDate: '2027-03-03', dueTime: null,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-04-30' },
    exdates: ['2027-03-03'],
  };
  const res = expandSeries(t, 'task', WEEK_MARCH, {});
  assert.deepEqual(keysOf(res), []);
  const plain = expandSeries({ ...t, exdates: [] }, 'task', WEEK_MARCH, {});
  assert.deepEqual(keysOf(plain), ['tk2@2027-03-03']);
});

test('a date-only exdate on the original key also suppresses an override moved in from outside the walk', () => {
  // The moved-override branch checks exdates by the ORIGINAL generated key (A-76), so the
  // date-only key must match that key's day the same way the walk does.
  const res = expandSeries(
    mondays({ overrides: MOVED_14, exdates: ['2027-02-08'] }),
    'event', { start: '2027-02-22', endExclusive: '2027-02-23' }, {},
  );
  // Before the fix this also contained p_mon@2027-02-08T09:00 (the moved, overridden occurrence).
  assert.deepEqual(keysOf(res), ['p_mon@2027-02-22T09:00']);
});

// ---------------------------------------------------------------------------------------------
// allDay-flip shape tolerance (spec §7.4, A-75a). Toggling "All day" on an existing series
// changes the generated start's shape, but the stored skip/override keys keep the OLD shape and
// are never re-keyed (A-76c: the toggle is not a time move). Matching must tolerate that, or the
// user's skips and customisations silently stop doing anything. Tasks have no `allDay`, so their
// keys keep exact semantics (H4).
// ---------------------------------------------------------------------------------------------

const FLIP_SERIES = { id: 'e_x', title: 'Lecture', recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-04-30' } };
const FEB_MAR = { start: '2027-02-15', endExclusive: '2027-03-08' }; // Wednesdays 02-17, 02-24, 03-03

const timedFlip = (exceptions) => ({
  ...FLIP_SERIES, start: '2027-02-17T09:00', end: '2027-02-17T10:00', allDay: false, ...exceptions,
});
const allDayFlip = (exceptions) => ({
  ...FLIP_SERIES, start: '2027-02-17', end: '2027-02-17', allDay: true, ...exceptions,
});

test('toggling a timed series to all-day: the stale datetime skip and override keys stay effective', () => {
  const stale = { exdates: ['2027-03-03T09:00'], overrides: { '2027-02-24T09:00': { title: 'Moved' } } };

  // Control: the timed series, where both keys match the generated start exactly.
  const timed = expandSeries(timedFlip(stale), 'event', FEB_MAR, {});
  assert.deepEqual(timed.occurrences.map((o) => [o.civilStart, o.overridden]), [
    ['2027-02-17T09:00', false],
    ['2027-02-24T09:00', true],
  ]);

  // After the toggle the generated start is a bare date; the 16-char keys are one shape stale.
  const flipped = expandSeries(allDayFlip(stale), 'event', FEB_MAR, {});
  assert.deepEqual(
    flipped.occurrences.map((o) => [o.civilStart, o.overridden]),
    timed.occurrences.map((o) => [o.civilStart.slice(0, 10), o.overridden]),
    'the skip still suppresses 03-03 and the override still customises 02-24',
  );
});

test('toggling an all-day series to timed: the stale date-only skip and override keys stay effective', () => {
  const stale = { exdates: ['2027-03-03'], overrides: { '2027-02-24': { title: 'Moved' } } };

  const allDay = expandSeries(allDayFlip(stale), 'event', FEB_MAR, {});
  assert.deepEqual(allDay.occurrences.map((o) => [o.civilStart, o.overridden]), [
    ['2027-02-17', false],
    ['2027-02-24', true],
  ]);

  const flipped = expandSeries(timedFlip(stale), 'event', FEB_MAR, {});
  assert.deepEqual(
    flipped.occurrences.map((o) => [o.civilStart, o.overridden]),
    allDay.occurrences.map((o) => [`${o.civilStart}T09:00`, o.overridden]),
  );
});

test('findOverride: an event match tolerates both key shapes; an exact key always wins', () => {
  const item = { allDay: false, overrides: { '2027-02-24T09:00': { title: 'A' } } };
  assert.equal(findOverride(item, 'event', '2027-02-24T09:00').title, 'A');
  assert.equal(findOverride(item, 'event', '2027-02-24').title, 'A',
    'a stale datetime key answers the bare date after a toggle to all-day');
  assert.equal(
    findOverride({ allDay: true, overrides: { '2027-02-24': { title: 'B' } } }, 'event', '2027-02-24T09:00').title, 'B',
    'and the bare date answers the datetime after a toggle back to timed',
  );
  assert.equal(findOverride(item, 'event', '2027-02-23'), undefined, 'another day stays unmatched');

  // First-wins: when a stale-shaped and an exact-shaped key collide, the exact key is kept.
  const both = { allDay: true, overrides: { '2027-02-24': { title: 'exact' }, '2027-02-24T09:00': { title: 'stale' } } };
  assert.equal(findOverride(both, 'event', '2027-02-24T09:00').title, 'stale', 'the exact generated start');
  assert.equal(findOverride(both, 'event', '2027-02-24').title, 'exact');
});

test('findOverride: task keys keep exact semantics — an all-day flip does not exist for tasks (H4)', () => {
  const timedKeys = { overrides: { '2027-02-24T09:00': { title: 'A' } } };
  assert.equal(findOverride({ dueDate: '2027-02-17', ...timedKeys }, 'task', '2027-02-24T09:00').title, 'A');
  assert.equal(
    findOverride({ dueDate: '2027-02-17', ...timedKeys }, 'task', '2027-02-24'),
    undefined,
    'a datetime key never matches a task date key',
  );
  assert.equal(
    findOverride({ dueDate: '2027-02-17', overrides: { '2027-02-24': { title: 'B' } } }, undefined, '2027-02-24T09:00'),
    undefined,
    'the kind is inferred as task from dueDate, so no tolerance applies',
  );
});

test('a task with a datetime-shaped skip keeps rendering that day (H4: no tolerance for tasks)', () => {
  const t = {
    id: 'tk3', dueDate: '2027-03-03', dueTime: null,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['WE'], until: '2027-04-30' },
    exdates: ['2027-03-03T09:00'], overrides: {},
  };
  const res = expandSeries(t, 'task', WEEK_MARCH, {});
  assert.deepEqual(keysOf(res), ['tk3@2027-03-03'], 'the stale-shaped key is inert on a task, as before the fix');
});

});

describe("occurrence-key-at", async () => {
/**
 * occurrence-key-at.test.js — regression for the audit HIGH finding: an occurrence key has the
 * shape `<itemId>@<local start>`, and when the item id itself contains '@' the key parses at the
 * LAST '@' (grid.js and the agenda chips have always split there). index.js used to split at the
 * FIRST '@', so for an item like `t_at@home` openSheet looked up item "t_at" with the key
 * "home@2027-02-18…" — the sheet silently opened nothing — and the agenda's completion checkbox
 * threw ("The time at events[].start…"-style errors aside, the occurrence date parsed to
 * "home@2027-02-18"), so no completion was ever committed.
 *
 * Both behaviours are checked through the public API and the rendered DOM only.
 */


globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

const NY = 'America/New_York';

/** A document whose recurring item ids each contain an '@'. */
function atDoc() {
  return docWithLocal({
    events: [localEvent({
      id: 'e_at@home',
      title: 'Email sync',
      start: '2027-02-18T09:00',
      end: '2027-02-18T09:30',
      allDay: false,
      recurrence: { freq: 'daily', interval: 1, until: '2027-02-28' },
    })],
    tasks: [localTask({
      id: 't_at@home',
      title: 'Inbox zero',
      dueDate: '2027-02-18',
      dueTime: '17:00',
      done: false,
      recurrence: { freq: 'weekly', interval: 1, byDay: ['TH'], until: '2027-03-01' },
    })],
  });
}

function mount(opts = {}) {
  const commits = [];
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, {
    data: atDoc(),
    zone: NY,
    view: 'agenda',
    date: '2027-02-18',
    onCommit: (payload) => commits.push(payload.doc),
    ...opts,
  });
  return { cal, host, commits };
}

/** Every element under `root`, depth-first. */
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

const radios = (root) => elements(root).filter((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'radio');

/** The text input of the sheet field whose label starts with `labelText`. */
function fieldInput(root, labelText) {
  const label = findAll(root, 'ntcal-field-label').find((l) => l.textContent.startsWith(labelText));
  return label ? (label.parentNode.children.find((c) => c !== label) ?? null) : null;
}

test('an occurrence key whose item id contains "@" opens the sheet for that item and date (§6.2)', (t) => {
  const { cal, host } = mount();
  // The sheet opens for "This occurrence" of the @-containing id, not for a truncated id.
  cal.openSheet({ kind: 'occurrence', key: 'e_at@home@2027-02-18T09:00' });
  const sheet = findAll(host, 'ntcal-sheet')[0];
  assert.ok(sheet, 'the key-only open renders a sheet (it used to open nothing: the key was split at the first "@")');
  const title = fieldInput(host, 'Title');
  assert.equal(title?.value, 'Email sync', 'the sheet is the occurrence of e_at@home, not of "e_at"');
  const scope = radios(host).filter((r) => (r.getAttribute('name') ?? '').includes('ntcal-sheet-scope'));
  assert.ok(scope.some((r) => r.getAttribute('value') === 'occurrence' && r.checked),
    'the scope chooser offers and selects "This occurrence"');
  cal.destroy();

  // The same holds for a date-only task occurrence.
  const m2 = mount();
  t.after(() => m2.cal.destroy());
  m2.cal.openSheet({ kind: 'occurrence', key: 't_at@home@2027-02-18' });
  const title2 = fieldInput(m2.host, 'Title');
  assert.equal(title2?.value, 'Inbox zero', 'the task sheet opens for t_at@home');
});

test('completing an @-id recurring task from the agenda commits the completion on the occurrence date (§6.5)', async (t) => {
  const { cal, host, commits } = mount();
  t.after(() => cal.destroy());
  const row = findAll(host, 'ntcal-agenda-row').find((r) => r.dataset.itemId === 't_at@home');
  assert.ok(row, 'the agenda renders the recurring task row');
  const check = findAll(row, 'ntcal-agenda-check')[0];
  assert.ok(check, 'the task row carries a completion checkbox');
  check.checked = true;
  check.dispatchEvent({ type: 'change', target: check });
  // The commit fires once per frame (spec §8.3) — let the microtask flush run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(commits.length, 1, 'one commit lands (it used to throw on the "@"-truncated occurrence date, committing nothing)');
  const committed = JSON.parse(commits[0]);
  const task = committed.tasks.find((x) => x.id === 't_at@home');
  assert.ok(task, 'the @-id task is in the committed document');
  assert.ok(task.completions?.['2027-02-18'], 'the completion is recorded under the occurrence date');
  assert.ok(!Object.keys(task.completions ?? {}).some((k) => k.includes('@')),
    'no completion key carries the truncated "@…" fragment');
});
});

describe("orphans", async () => {
/**
 * orphans.test.js — A-41 / §7.4: override keys the rule no longer generates are retained in the
 * document (harmless orphans), never applied to expansion, and reported through getIssues() as a
 * single `{ code: 'orphan_overrides', count }` notice.
 *
 * The A-41 change (shortening `until`) arrives through a commit — here via the sheet's series-edit
 * Save path — so these tests drive the real component, not just the pure helper.
 */

globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');
const { orphanedOverrideCount } = await import('../../src/calloy/recurrence.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already gone */ }
  }
});

// Every Monday 09:00–10:00 from 2027-02-01, with two customized Mondays in March (2027-03-01 and
// 2027-03-08 are the Mondays; 03-08 and 03-15 are the ones a shortened `until` will orphan).
const OVERRIDE_KEYS = ['2027-03-08T09:00', '2027-03-15T09:00'];
function seminarDoc(until = '2027-03-31') {
  return docWithLocal({
    events: [{
      id: 'e_sem',
      title: 'Seminar',
      start: '2027-02-01T09:00',
      end: '2027-02-01T10:00',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until },
      overrides: {
        [OVERRIDE_KEYS[0]]: { title: 'Seminar (site visit)' },
        [OVERRIDE_KEYS[1]]: { title: 'Seminar (guest lecture)' },
      },
    }],
  });
}

function mount(doc = seminarDoc()) {
  const host = fakeDocument.createElement('div');
  const commits = [];
  const cal = createCalendar(host, {
    data: doc,
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (text) => { commits.push(text); },
  });
  mounted.push(cal);
  return { host, cal, commits };
}

/** Find a control by its aria-label inside the mounted tree. */
function byAria(root, label) {
  const walk = (node) => {
    if (node.getAttribute?.('aria-label') === label) return node;
    for (const child of node.children ?? []) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root);
}

/** Edit the whole series through the sheet: set `Repeat until` and Save (the A-41 commit path). */
function editUntil(cal, host, until) {
  cal.openSheet({ id: 'e_sem' });
  const field = byAria(host, 'Repeat until');
  assert.ok(field, 'the Repeat until field is in the sheet');
  field.value = until;
  const save = findAll(host, 'ntcal-btn').find((b) => b.textContent === 'Save');
  assert.ok(save, 'the sheet offers Save');
  save.click();
}

const orphanNotices = (cal) => cal.getIssues().filter((i) => i.code === 'orphan_overrides');

// --- A-41: shortening `until` orphans exactly the two March overrides ---------------------------

test('A-41: shortening until orphans 2 overrides — retained, not applied, and reported once', async () => {
  const { host, cal, commits } = mount();

  assert.deepEqual(orphanNotices(cal), [], 'nothing is orphaned while until still covers March');

  editUntil(cal, host, '2027-03-01');

  // The series updated: the last occurrence is now 2027-03-01 (until is inclusive).
  const marchKeys = (from, to) => cal
    .getOccurrences({ start: from, endExclusive: to })
    .map((o) => o.key);
  assert.ok(marchKeys('2027-03-01', '2027-03-02').includes('e_sem@2027-03-01T09:00'), 'the shortened series still generates 2027-03-01');
  assert.ok(!marchKeys('2027-03-08', '2027-03-09').length, 'the orphaned 2027-03-08 occurrence is not expanded');
  assert.ok(!marchKeys('2027-03-15', '2027-03-16').length, 'the orphaned 2027-03-15 occurrence is not expanded');
  // Earlier occurrences still line up with the shortened rule.
  assert.ok(marchKeys('2027-02-08', '2027-02-09').includes('e_sem@2027-02-08T09:00'), 'February is unaffected by the shortened rule');

  // The orphans are RETAINED in the document, not deleted.
  const saved = JSON.parse(cal.getData());
  assert.deepEqual(
    Object.keys(saved.events[0].overrides).sort(),
    [...OVERRIDE_KEYS].sort(),
    'both orphan override keys are retained in the document',
  );
  assert.equal(saved.events[0].recurrence.until, '2027-03-01', 'the series did update');

  // Exactly one notice, count 2.
  const notices = orphanNotices(cal);
  assert.equal(notices.length, 1, 'exactly one orphan_overrides notice');
  assert.equal(notices[0].count, 2);
  assert.equal(notices[0].level, 'notice');

  // The change went through the commit path (onCommit flushes on a microtask).
  await Promise.resolve();
  assert.ok(commits.length >= 1, 'the edit fired onCommit');
});

test('A-41: a document loaded with orphaned overrides reports the notice at load time', () => {
  const { cal } = mount(seminarDoc('2027-03-01'));
  const notices = orphanNotices(cal);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].count, 2);
});

// --- no duplicates, and the notice goes away ----------------------------------------------------

test('A-41: repeated commits and setDocument calls never duplicate the notice', () => {
  const { cal } = mount(seminarDoc('2027-03-01'));
  assert.equal(orphanNotices(cal).length, 1, 'the load path added the notice');

  // Every commit re-runs the notice path (setSetting commits; A-41's edit itself commits).
  for (let i = 0; i < 3; i++) cal.setSetting('hideCompleted', i % 2 === 0);
  assert.equal(orphanNotices(cal).length, 1, 'repeated commits keep exactly one notice');
  assert.equal(orphanNotices(cal)[0].count, 2, 'and the count is unchanged');

  // setDocument re-normalizes into the same long-lived issues array.
  const text = cal.getData();
  cal.setDocument(text);
  cal.setDocument(JSON.parse(text));
  assert.equal(orphanNotices(cal).length, 1, 'repeated setDocument keeps exactly one notice');
  assert.equal(orphanNotices(cal)[0].count, 2);
});

test('A-41: the notice disappears once the overrides are no longer orphaned', () => {
  const { host, cal } = mount(seminarDoc('2027-03-01'));
  assert.equal(orphanNotices(cal)[0]?.count, 2);

  // Restore `until` through the same commit path — both keys line up with the rule again.
  editUntil(cal, host, '2027-03-31');
  assert.deepEqual(orphanNotices(cal), [], 'the notice is removed, not left at a stale count');

  // And the occurrences are back, with their overrides applied again.
  const keys = cal.getOccurrences({ start: '2027-03-08', endExclusive: '2027-03-09' }).map((o) => o.key);
  assert.ok(keys.includes('e_sem@2027-03-08T09:00'), 'the restored occurrence renders again');

  // Re-orphaning re-adds exactly one notice with the right count (replace-in-place, not append).
  editUntil(cal, host, '2027-03-01');
  const notices = orphanNotices(cal);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].count, 2);
});

// --- the pure helper ------------------------------------------------------------------------------

test('orphanedOverrideCount: no overrides costs nothing; exdate skips are not orphans', () => {
  const noOverrides = { id: 'e1', start: '2027-02-01T09:00', end: '2027-02-01T10:00', recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-31' } };
  assert.equal(orphanedOverrideCount(noOverrides, 'event'), 0, 'an item with no overrides is skipped');
  assert.equal(orphanedOverrideCount({ ...noOverrides, overrides: {} }, 'event'), 0, 'an empty overrides map is skipped');

  const matching = {
    ...noOverrides,
    overrides: { '2027-02-08T09:00': { title: 'x' } },
    exdates: ['2027-02-08T09:00'],
  };
  assert.equal(orphanedOverrideCount(matching, 'event'), 0, 'a skipped-but-still-generated key is not an orphan');

  const mixed = {
    ...noOverrides,
    overrides: {
      '2027-02-08T09:00': { title: 'x' },   // generated Monday 09:00 — fine
      '2027-02-09T09:00': { title: 'y' },   // Tuesday — the rule never generates it
      '2027-04-05T09:00': { title: 'z' },   // past `until`
    },
  };
  assert.equal(orphanedOverrideCount(mixed, 'event'), 2, 'only the keys the rule no longer generates count');
});
});

describe("until-cap-dst-gap", async () => {
/**
 * Adversarial review, findings r4 and r5.
 *
 * r4 — a long recurrence `until` was silently shortened by an 820-day span cap. v3 has no cap:
 * normalize() keeps every end as written (doc.test.js, recurrence-v3.test.js). What remains here is
 * the occurrence edit that the cap's re-measuring once blocked.
 *
 * r5 — a spring-forward gap occurrence could not be edited honestly. A rule generating 02:30 on
 * 2027-03-14 (America/New_York) renders at 03:30 with its duration kept (§4.4); the occurrence
 * sheet shows the generated 02:30 with its "Shifted forward" note. validateDraft rejected that
 * untouched 02:30 as hand-entered, blocking even a title-only save, and its one-click fix moved
 * only the start — 02:30–03:45 became 03:30–03:45, the span cut from 75 to 15 minutes and stored
 * as an override. A value the form opened with and the user left alone is now treated as the
 * generated time it is; a typed gap start's fix carries the end along.
 */


globalThis.document = fakeDocument;

const { createCalendar } = await import('../../src/calloy/index.js');
const { validateDraft, draftFromItem, saveOccurrence } = await import('../../src/calloy/mutate.js');

const Z = 'America/New_York';

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
});

function mount(data, options = {}) {
  const host = fakeDocument.createElement('div');
  host.clientWidth = 1200;
  const commits = [];
  const cal = createCalendar(host, {
    data,
    zone: Z,
    date: '2027-03-14',
    onCommit: (payload) => { commits.push(payload.doc); },
    ...options,
  });
  mounted.push(cal);
  return { host, cal, commits };
}

const field = (host, label) => [...findAll(host, 'ntcal-input'), ...findAll(host, 'ntcal-checkbox')]
  .find((n) => n.getAttribute('aria-label') === label);
const sheet = (host) => findOne(host, 'ntcal-sheet');
const errorText = (host) => findAll(host, 'ntcal-sheet-errors').map((n) => n.textContent).join(' ');
const suggestButton = (host) => findOne(host, 'ntcal-sheet-suggest');

function set(host, label, value) {
  const input = field(host, label);
  assert.ok(input, `a "${label}" input is rendered`);
  if (typeof value === 'boolean') input.checked = value;
  else input.value = value;
  input.dispatchEvent({ type: 'change' });
}

async function save(host) {
  findOne(host, 'ntcal-sheet-save').click();
  await Promise.resolve();
}

const stored = (cal, id) => {
  const doc = JSON.parse(cal.getData());
  return doc.events.find((e) => e.id === id) ?? doc.tasks.find((t) => t.id === id);
};
const occurrenceOn = (cal, key) => cal.getOccurrences({ start: '2027-03-01', endExclusive: '2027-04-01' })
  .find((o) => o.key === key);
const spanOf = (occ) => `${occ.start.date}T${occ.start.time}–${occ.endExclusive.date}T${occ.endExclusive.time}`;


// =============================================================================================
// r4 — `until` past the 820-day span cap
// =============================================================================================

test('r4 (sheet): an occurrence whose override moved it before the series start still saves a title edit', async () => {
  // The first occurrence was moved a day before the series start. Re-measuring the untouched stored
  // rule from the moved start once refused a plain title edit.
  const last = '2029-04-04';
  const data = docWithLocal({
    events: [{ id: 'w', title: 'Weekly class', start: '2027-01-05T09:00', end: '2027-01-05T10:00',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: last },
      overrides: { '2027-01-05T09:00': { start: '2027-01-04T09:00', end: '2027-01-04T10:00' } } }],
  });
  const { host, cal } = mount(data, { date: '2027-01-04' });
  cal.openSheet({ kind: 'occurrence', key: 'w@2027-01-05T09:00' });
  set(host, 'Title', 'Moved class');
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  assert.equal(stored(cal, 'w').overrides['2027-01-05T09:00'].title, 'Moved class');
  assert.equal(stored(cal, 'w').recurrence.until, last, 'the series rule is untouched');
});

// =============================================================================================
// r5 — editing an occurrence the rule generated inside a spring-forward gap
// =============================================================================================

// 2027-03-14: New York skips 02:00→03:00. A daily 02:30–03:45 night shift starting a week before.
const NIGHT = { id: 's', title: 'Night shift', start: '2027-03-07T02:30', end: '2027-03-07T03:45',
  recurrence: { freq: 'daily', interval: 1, until: '2027-03-20' } };
const GAP_KEY = 's@2027-03-14T02:30';

test('r5: the gap occurrence renders shifted forward with its 75 minutes (the behaviour being edited)', () => {
  const { cal } = mount(docWithLocal({ events: [NIGHT] }));
  const occ = occurrenceOn(cal, GAP_KEY);
  assert.equal(spanOf(occ), '2027-03-14T03:30–2027-03-14T04:45');
  assert.deepEqual(occ.notices, ['shifted_forward']);
});

test('r5 (sheet): a title-only "This occurrence" save goes through and stores only the title', async () => {
  const { host, cal, commits } = mount(docWithLocal({ events: [NIGHT] }));
  cal.openSheet({ kind: 'occurrence', key: GAP_KEY });
  assert.equal(field(host, 'Start time').value, '02:30', 'the form shows the generated time (§4.4)');
  const note = findOne(host, 'ntcal-sheet-dst-note');
  assert.equal(note?.textContent, 'Shifted forward 1 hour — this hour does not exist that day.',
    'with the sheet note that explains the rendered 03:30');

  set(host, 'Title', 'Night shift (swap)');
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  assert.equal(commits.length, 1);
  assert.deepEqual(stored(cal, 's').overrides, { '2027-03-14T02:30': { title: 'Night shift (swap)' } },
    'only the title differs — no schedule is frozen into the override');
  const occ = occurrenceOn(cal, GAP_KEY);
  assert.equal(occ.title, 'Night shift (swap)');
  assert.equal(spanOf(occ), '2027-03-14T03:30–2027-03-14T04:45', 'still 75 minutes, still where it was');
});

test('r5 (sheet): an end-only edit keeps the generated start and the gap rule — the span is what was typed', async () => {
  const { host, cal } = mount(docWithLocal({ events: [NIGHT] }));
  cal.openSheet({ kind: 'occurrence', key: GAP_KEY });
  set(host, 'End time', '04:15'); // 02:30–04:15 on the form: 105 minutes
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  const override = stored(cal, 's').overrides['2027-03-14T02:30'];
  assert.deepEqual([override.start, override.end], [instantOf('2027-03-14T03:30'), instantOf('2027-03-14T05:15')],
    'shifted forward by the gap like every generated time there, the 105 minutes kept');
  assert.equal(spanOf(occurrenceOn(cal, GAP_KEY)), '2027-03-14T03:30–2027-03-14T05:15');
});

test('r5 (sheet): a gap start TYPED by the user is still refused, and its one-click fix keeps the span', async () => {
  const { host, cal, commits } = mount(docWith());
  cal.openSheet({ kind: 'new', date: '2027-03-14', allDay: false, startTime: '09:00' });
  set(host, 'Title', 'Early call');
  set(host, 'Start time', '02:30');
  set(host, 'End time', '03:30');
  await save(host);
  assert.ok(sheet(host), 'refused (§4.4: an impossible hand-entered value is never stored)');
  assert.match(errorText(host), /2:30 AM does not exist on Mar 14 in America\/New_York\. Use 3:30 AM\./);
  assert.equal(commits.length, 0);

  suggestButton(host).click();
  await Promise.resolve();
  assert.ok(!sheet(host), `accepted and saved (errors: ${errorText(host)})`);
  const saved = JSON.parse(cal.getData()).events.find((e) => e.title === 'Early call');
  assert.deepEqual([saved.start, saved.end], [instantOf('2027-03-14T03:30'), instantOf('2027-03-14T04:30')],
    'the hour is kept — the start alone would have left a zero-length event and a second error');
});

test('r5 (sheet): an occurrence whose generated END falls in the gap saves a title edit', async () => {
  const late = { id: 'l', title: 'Late lab', start: '2027-03-07T01:30', end: '2027-03-07T02:30',
    recurrence: { freq: 'daily', interval: 1, until: '2027-03-20' } };
  const { host, cal } = mount(docWithLocal({ events: [late] }));
  cal.openSheet({ kind: 'occurrence', key: 'l@2027-03-14T01:30' });
  assert.equal(field(host, 'End time').value, '02:30');
  set(host, 'Title', 'Late lab (moved room)');
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  assert.deepEqual(stored(cal, 'l').overrides, { '2027-03-14T01:30': { title: 'Late lab (moved room)' } });
});

test('r5 (sheet): a repeating task due in the gap saves a title edit on that occurrence', async () => {
  const data = docWithLocal({
    tasks: [{ id: 't', title: 'Night check', dueDate: '2027-03-07', dueTime: '02:30',
      recurrence: { freq: 'daily', interval: 1, until: '2027-03-20' } }],
  });
  const { host, cal } = mount(data);
  cal.openSheet({ kind: 'occurrence', key: 't@2027-03-14' });
  assert.equal(field(host, 'Due time').value, '02:30');
  set(host, 'Title', 'Night check (covered)');
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  assert.deepEqual(stored(cal, 't').overrides, { '2027-03-14': { title: 'Night check (covered)' } });
});

test('r5 (sheet): a series whose own start is in the gap can be renamed from the series sheet', async () => {
  // A hand-written or imported series anchored at 02:30 on the gap day itself.
  const anchored = { ...NIGHT, id: 'g', start: '2027-03-14T02:30', end: '2027-03-14T03:45' };
  const { host, cal } = mount(docWithLocal({ events: [anchored] }));
  cal.openSheet({ kind: 'occurrence', id: 'g' }); // key-less: the series itself
  set(host, 'Title', 'Night shift (new rota)');
  await save(host);
  assert.ok(!sheet(host), `saved (errors: ${errorText(host)})`);
  assert.equal(stored(cal, 'g').title, 'Night shift (new rota)');
  assert.equal(stored(cal, 'g').recurrence.localStart, '2027-03-14T02:30', 'the anchor is untouched');
});

test('r5: the exemption is only for the value the form opened with, in the zone it opened in', () => {
  const doc = normalize(docWithLocal({ events: [NIGHT] }), [], { zone: Z });
  const original = draftFromItem(doc.events[0], { civilStart: '2027-03-14T02:30', zone: Z });
  assert.equal(original.start, '2027-03-14T02:30');
  assert.deepEqual(validateDraft({ ...original, title: 'x' }, { zone: Z, original }).errors, [], 'untouched: accepted');

  const typed = validateDraft({ ...original, start: '2027-03-14T02:15' }, { zone: Z, original }).errors;
  assert.deepEqual(typed.map((e) => e.suggest), [{
    field: 'start', value: '2027-03-14T03:15', also: [{ field: 'end', value: '2027-03-14T04:45' }],
  }], 'a new gap time is hand-entered: refused, and the fix moves the span by the gap');

  // Same civil value, different zone: re-resolving it is not "left alone".
  const london = { ...original, zone: 'Europe/London' };
  assert.equal(validateDraft({ ...original }, { zone: Z, original: london }).errors[0]?.field, 'start');
  assert.equal(validateDraft({ ...original }, { zone: Z }).errors[0]?.field, 'start', 'no original: checked as before');
});

test('r5: saveOccurrence of the untouched gap occurrence writes only the title — the pure half', () => {
  const doc = normalize(docWithLocal({ events: [NIGHT] }), [], { zone: Z });
  const draft = { ...draftFromItem(doc.events[0], { civilStart: '2027-03-14T02:30', zone: Z }), title: 'Swap' };
  const next = normalize(saveOccurrence(doc, 's', '2027-03-14T02:30', draft, { zone: Z }), [], { zone: Z });
  assert.deepEqual(next.events[0].overrides, { '2027-03-14T02:30': { title: 'Swap' } });
});

test('r5: localEvent anchors the gap series the way the loader keeps it (fixture sanity)', () => {
  const ev = localEvent({ ...NIGHT, id: 'g', start: '2027-03-14T02:30', end: '2027-03-14T03:45' });
  const issues = [];
  const doc = normalize(docWith({ events: [ev] }), issues, { zone: Z });
  assert.equal(doc.events[0].recurrence.localStart, '2027-03-14T02:30');
  assert.deepEqual(issues.filter((i) => i.level === 'repaired'), []);
});

// --- §7.7 v3: the past-term mark reads the compiled end, never the end's spelling ----------------

test('§7.7 v3: pastTermItemIds judges count, never-ending and exact UTC ends by the last occurrence', () => {
  const TERM_END = '2027-05-07'; // a Friday
  // Every series starts Mon 2027-05-03 at 20:00 in New York (00:00Z the next day).
  const series = (id, recurrence) => ({ id, title: id, start: '2027-05-03T20:00', end: '2027-05-03T21:00', recurrence });
  const doc = normalize(docWithLocal({ events: [
    series('e_count_in', { freq: 'daily', count: 5 }), // Mon..Fri: ends on the term end
    series('e_count_out', { freq: 'daily', count: 6 }), // one more: Saturday
    series('e_never', { freq: 'weekly', byDay: ['MO'] }),
    // Fri 20:00 EDT is Sat 00:00Z: a cutoff early on the UTC day after the term end still stops
    // inside the term. The old lexical check called this past term.
    series('e_utc_in', { freq: 'daily', until: '2027-05-08T03:00:00Z' }),
    series('e_utc_out', { freq: 'daily', until: '2027-05-09T00:00:00Z' }), // reaches Sat 20:00 EDT
    series('e_date_in', { freq: 'daily', until: '2027-05-07' }),
    // An end date after the term end, but before the next Monday: the series stops on May 3.
    series('e_pattern_in', { freq: 'weekly', byDay: ['MO'], until: '2027-05-09' }),
  ] }), [], { zone: 'America/New_York' });
  const model = buildModel(doc, { start: '2027-05-01', endExclusive: '2027-05-15' }, { zone: 'America/New_York', now: Date.UTC(2027, 4, 1) });
  assert.deepEqual([...pastTermItemIds(model, TERM_END)].sort(), ['e_count_out', 'e_never', 'e_utc_out']);
  assert.equal(pastTermItemIds(model, null).size, 0, 'no term end, no flags');
  assert.equal(pastTermItemIds(undefined, TERM_END).size, 0, 'no model, no flags');
  assert.equal(doc.events.find((e) => e.id === 'e_count_out').recurrence.count, 6, 'the stored count is untouched');
});

});


describe("recurrence-v3", async () => {
/**
 * recurrence-v3.test.js — native v3 repeat rules: storage (doc.js) and expansion (recurrence.js).
 *
 * The rule core itself is tested in rule.test.js. These tests check that a stored rule survives a
 * save and reload exactly, and that expansion uses the compiled rule: the item's own zone for an
 * exact UNTIL, COUNT ranked before skips, moved overrides judged by their original key, and a walk
 * that never starts at an old anchor.
 */

const NY = 'America/New_York';
const LOAD = { zone: 'UTC' };
const MARCH = { start: '2027-03-01', endExclusive: '2027-04-01' };

const load = (data) => normalize(data, [], LOAD);
const byId = (doc, id) => [...doc.events, ...doc.tasks].find((item) => item.id === id);

/** Expand a stored item the way the model does, passing its placement zone along. */
function expand(doc, id, range, ctx = {}) {
  const kind = doc.tasks.some((t) => t.id === id) ? 'task' : 'event';
  const p = projectItem(byId(doc, id), kind, doc.settings.timezone);
  return expandSeries(p.item, kind, range, { zone: p.zone, ...ctx });
}
const days = (res) => res.occurrences.map((o) => o.civilStart.slice(0, 10));

describe('recurrence v3: storage', () => {
  test('save and reload keep exact UNTIL seconds, COUNT, open ends and canonical parts, byte for byte', () => {
    const issues = [];
    const doc = normalize(docWithLocal({
      events: [
        { id: 'exact', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00',
          recurrence: { freq: 'daily', until: '2027-03-10T14:00:30Z' }, ics: { uid: 'abc@example.com' } },
        { id: 'counted', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00',
          recurrence: { freq: 'weekly', interval: 2, byDay: ['TH', 'MO', 'MO'], wkst: 'SU', count: 7 } },
        { id: 'open', title: 'x', start: '2027-03-01', end: '2027-03-01', allDay: true, recurrence: { freq: 'weekly', wkst: 'MO' } },
      ],
      tasks: [
        { id: 'chore', title: 'x', dueDate: '2027-03-01', recurrence: { freq: 'daily', interval: 2, byDay: ['WE', 'MO'], until: '2027-06-30' } },
        { id: 'pill', title: 'x', dueDate: '2027-03-01', dueTime: '08:00', recurrence: { freq: 'daily', count: 30 } },
      ],
    }), issues, LOAD);
    assert.deepEqual(issues, [], 'nothing to repair or report');

    const anchors = { localStart: '2027-03-01T09:00', localEnd: '2027-03-01T10:00' };
    assert.deepEqual(byId(doc, 'exact').recurrence, { freq: 'daily', interval: 1, until: '2027-03-10T14:00:30Z', ...anchors });
    assert.deepEqual(byId(doc, 'counted').recurrence, { freq: 'weekly', interval: 2, byDay: ['MO', 'TH'], wkst: 'SU', count: 7, ...anchors });
    assert.deepEqual(byId(doc, 'open').recurrence, { freq: 'weekly', interval: 1, byDay: ['MO'] }, 'no end, weekday filled, MO week start omitted');
    assert.deepEqual(byId(doc, 'chore').recurrence, { freq: 'daily', interval: 2, byDay: ['MO', 'WE'], until: '2027-06-30' });
    assert.deepEqual(byId(doc, 'pill').recurrence, { freq: 'daily', interval: 1, count: 30, localDue: '2027-03-01T08:00' });
    assert.deepEqual(byId(doc, 'exact').ics, { uid: 'abc@example.com' }, 'unknown item metadata is kept');

    const text = serialize(doc);
    assert.equal(JSON.parse(text).version, 3);
    assert.equal(serialize(normalize(JSON.parse(text), [], { zone: 'Asia/Tokyo' })), text, 'byte-stable in any reader zone');
  });

  test('a cutoff before the first start is refused, judged in the item zone, not the planner zone', () => {
    // The planner is in New York. 08:00 in Tokyo is 23:00Z the day before; in New York it is 13:00Z.
    const series = (zone, until) => docWithLocal({
      events: [{ id: 'e', title: 'x', start: '2027-01-05T08:00', end: '2027-01-05T09:00', zone, recurrence: { freq: 'daily', until } }],
    });
    assert.equal(load(series('Asia/Tokyo', '2027-01-04T23:00:00Z')).events[0].recurrence.until, '2027-01-04T23:00:00Z');
    const refused = (e) => e.code === 'INVALID_DOCUMENT' && e.details.problems[0].code === 'until_before_start'
      && e.details.path === 'events[].recurrence.until';
    assert.throws(() => load(series('Asia/Tokyo', '2027-01-04T22:59:59Z')), refused);
    assert.throws(() => load(series(NY, '2027-01-04T23:00:00Z')), refused);
  });

  test('date-only tasks and all-day events refuse an instant end', () => {
    const until = '2027-03-05T12:00:00Z';
    const items = [
      ['events', { id: 'a', title: 'x', start: '2027-03-01', end: '2027-03-01', allDay: true, recurrence: { freq: 'daily', until } }],
      ['tasks', { id: 't', title: 'x', due: '2027-03-01', recurrence: { freq: 'daily', until } }],
    ];
    for (const [list, item] of items) {
      assert.throws(() => load(docWith({ [list]: [item] })),
        (e) => e.code === 'INVALID_DOCUMENT' && e.details.problems[0].code === 'until_instant_untimed', list);
    }
  });
});

describe('recurrence v3: expansion', () => {
  test('an exact UNTIL is placed in the item zone, never the planner or viewer zone', () => {
    // A New York item in a Tokyo planner. 2027-03-10 09:00 EST is 14:00Z, one second after the
    // cutoff; read in Tokyo (00:00Z) it would still be in.
    const doc = load(docWithLocal({
      settings: { timezone: 'Asia/Tokyo', firstDayOfWeek: 1 },
      events: [{ id: 'e', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: NY,
        recurrence: { freq: 'daily', until: '2027-03-10T13:59:59Z' } }],
    }));
    const before = serialize(doc);
    const keys = buildModel(doc, MARCH, { zone: 'UTC', now: Date.parse('2027-03-01T00:00:00Z') }).occurrences.map((o) => o.key);
    assert.equal(keys.at(-1), 'e@2027-03-09T09:00');
    assert.equal(keys.length, 9);
    assert.equal(serialize(doc), before, 'rendering stores nothing in the document');

    assert.deepEqual(days(expand(doc, 'e', MARCH)).at(-1), '2027-03-09', 'the placement zone, passed along');
    assert.deepEqual(days(expand(doc, 'e', MARCH, { zone: 'Asia/Tokyo' })).at(-1), '2027-03-10', 'whatever zone the caller passes is used');
  });

  test('an unknown item zone needs the caller’s placement zone; the viewer zone is never guessed', () => {
    // The zone is unknown here, so placement reads a fixed offset (-05:00) from the stored data.
    const doc = load(docWith({
      events: [{ id: 'e', title: 'x', start: '2027-03-01T14:00:00Z', end: '2027-03-01T15:00:00Z', zone: 'Mars/Olympus', allDay: false,
        recurrence: { freq: 'daily', until: '2027-03-05T14:00:00Z', localStart: '2027-03-01T09:00', localEnd: '2027-03-01T10:00' } }],
    }));
    const p = projectItem(doc.events[0], 'event', 'Asia/Tokyo');
    assert.equal(p.zone, '-05:00');
    assert.equal(days(expandSeries(p.item, 'event', MARCH, { zone: p.zone })).at(-1), '2027-03-05');
    assert.throws(() => expandSeries(p.item, 'event', MARCH, {}), (e) => e.code === 'INVALID_ZONE');
    const model = buildModel(doc, MARCH, { zone: 'Asia/Tokyo', now: Date.parse('2027-03-01T00:00:00Z') });
    assert.equal(model.occurrences.length, 5, 'the actual model passes the resolved placement zone');
    assert.equal(model.occurrences.at(-1).key, 'e@2027-03-05T09:00');
  });

  test('component orphan notices use the resolved placement zone for an exact cutoff', async () => {
    const { fakeDocument } = await import('./fake-dom.js');
    const previousDocument = globalThis.document;
    globalThis.document = fakeDocument;
    let cal;
    try {
      const { createCalendar } = await import('../../src/calloy/index.js');
      const doc = load(docWith({
        events: [{ id: 'e', title: 'x', start: '2027-03-01T14:00:00Z', end: '2027-03-01T15:00:00Z', zone: 'Mars/Olympus', allDay: false,
          recurrence: { freq: 'daily', until: '2027-03-05T14:00:00Z', localStart: '2027-03-01T09:00', localEnd: '2027-03-01T10:00' },
          overrides: {
            '2027-03-03T09:00': { start: '2027-03-04T17:00:00Z', end: '2027-03-04T18:00:00Z' },
            '2027-03-06T09:00': { start: '2027-03-02T17:00:00Z', end: '2027-03-02T18:00:00Z' },
          } }],
      }));
      cal = createCalendar(fakeDocument.createElement('div'), {
        data: doc, zone: 'Asia/Tokyo', date: '2027-03-01', view: 'month',
      });
      const notices = () => cal.getIssues().filter((i) => i.code === 'orphan_overrides');
      assert.equal(notices().length, 1);
      assert.equal(notices()[0].count, 1, 'only the key after the exact cutoff is orphaned');
      cal.setSetting('firstDayOfWeek', 0);
      assert.equal(notices().length, 1, 'a commit refreshes rather than duplicates the notice');
      assert.equal(notices()[0].count, 1);
    } finally {
      cal?.destroy();
      globalThis.document = previousDocument;
    }
  });

  test('a timed task ends at its exact UNTIL in its own zone', () => {
    // 08:00 in Berlin (CET) is 07:00Z.
    const series = (until) => load(docWithLocal({
      tasks: [{ id: 't', title: 'x', dueDate: '2027-03-01', dueTime: '08:00', zone: 'Europe/Berlin', recurrence: { freq: 'daily', until } }],
    }));
    assert.equal(days(expand(series('2027-03-05T07:00:00Z'), 't', MARCH)).at(-1), '2027-03-05');
    assert.equal(days(expand(series('2027-03-05T06:59:59Z'), 't', MARCH)).at(-1), '2027-03-04');
  });

  test('date-only tasks and all-day events count and end by civil day', () => {
    const doc = load(docWith({
      events: [{ id: 'a', title: 'x', start: '2027-03-01', end: '2027-03-01', allDay: true,
        recurrence: { freq: 'weekly', byDay: ['WE', 'MO'], count: 4 } }],
      tasks: [{ id: 't', title: 'x', due: '2027-03-01', recurrence: { freq: 'weekly', until: '2027-03-15' } }],
    }));
    assert.deepEqual(days(expand(doc, 'a', MARCH)), ['2027-03-01', '2027-03-03', '2027-03-08', '2027-03-10']);
    assert.deepEqual(days(expand(doc, 't', MARCH)), ['2027-03-01', '2027-03-08', '2027-03-15']);
  });

  test('COUNT ranks generated starts: skipped ones are not replaced by later days', () => {
    const doc = load(docWithLocal({
      events: [{ id: 'c', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00',
        recurrence: { freq: 'daily', count: 5 }, exdates: ['2027-03-02T09:00', '2027-03-05'] }],
    }));
    assert.deepEqual(days(expand(doc, 'c', MARCH)), ['2027-03-01', '2027-03-03', '2027-03-04']);
  });

  test('moved overrides belong by their original key: in term moves out, past the end never moves in', () => {
    const doc = load(docWithLocal({
      events: [{ id: 'c', title: 'x', start: '2027-03-01T09:00', end: '2027-03-01T10:00', recurrence: { freq: 'daily', count: 5 },
        overrides: {
          '2027-03-05T09:00': { start: '2027-03-20T09:00', end: '2027-03-20T10:00' }, // the 5th: moved past the end
          '2027-03-06T09:00': { start: '2027-03-21T09:00', end: '2027-03-21T10:00' }, // a 6th never exists
          '2027-03-07T09:00': { start: '2027-03-02T15:00', end: '2027-03-02T16:00' }, // nor a 7th, moved inside
        } }],
    }));
    const keys = (range) => expand(doc, 'c', range).occurrences.map((o) => o.key);
    assert.deepEqual(keys({ start: '2027-03-19', endExclusive: '2027-03-23' }), ['c@2027-03-05T09:00']);
    assert.deepEqual(keys(MARCH), ['c@2027-03-01T09:00', 'c@2027-03-02T09:00', 'c@2027-03-03T09:00', 'c@2027-03-04T09:00', 'c@2027-03-05T09:00']);
    const p = projectItem(doc.events[0], 'event', NY);
    assert.equal(orphanedOverrideCount(p.item, 'event', { zone: p.zone }), 2);
  });

  test('open-ended and long series from an ancient anchor walk only the view', () => {
    const doc = load(docWithLocal({
      events: [
        { id: 'old', title: 'x', start: '1901-01-07T09:00', end: '1901-01-07T10:00', zone: 'UTC',
          recurrence: { freq: 'weekly', byDay: ['MO', 'WE', 'FR'] } },
        { id: 'counted', title: 'x', start: '1901-01-01T09:00', end: '1901-01-01T10:00', zone: 'UTC',
          recurrence: { freq: 'daily', interval: 3, count: 15000 } },
      ],
    }));
    const week = expand(doc, 'old', { start: '2027-03-01', endExclusive: '2027-03-08' });
    assert.deepEqual(days(week), ['2027-03-01', '2027-03-03', '2027-03-05']);
    assert.ok(week.candidates <= 7, `walked ${week.candidates} days, not from 1901`);
    assert.equal(week.truncated, false);

    const last = addDays('1901-01-01', 3 * 14999);
    const end = expand(doc, 'counted', { start: addDays(last, -4), endExclusive: addDays(last, 30) });
    assert.deepEqual(days(end), [addDays(last, -3), last], 'the 15000th start is the last');
    assert.ok(end.candidates <= 5);
  });

  test('WKST sets the phase of a biweekly rule; the display week start does not', () => {
    // RFC 5545 §3.3.10: DTSTART 1997-08-05 (Tue), FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU.
    const series = (wkst) => load(docWithLocal({
      events: [{ id: 'r', title: 'x', start: '1997-08-05T09:00', end: '1997-08-05T10:00', zone: 'UTC',
        recurrence: { freq: 'weekly', interval: 2, byDay: ['TU', 'SU'], count: 4, ...(wkst ? { wkst } : {}) } }],
    }));
    const AUG = { start: '1997-08-01', endExclusive: '1997-09-15' };
    for (const firstDayOfWeek of [0, 1, 3]) {
      assert.deepEqual(days(expand(series(null), 'r', AUG, { firstDayOfWeek })), ['1997-08-05', '1997-08-10', '1997-08-19', '1997-08-24']);
      assert.deepEqual(days(expand(series('SU'), 'r', AUG, { firstDayOfWeek })), ['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31']);
    }
  });

  test('rdates add extra occurrences with or without a recurrence rule, honor exdates and overrides', () => {
    const doc = load(docWithLocal({
      events: [
        {
          id: 'with_rule', title: 'Weekly + extra',
          start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
          recurrence: { freq: 'weekly', byDay: ['MO'], count: 2 },
          rdates: ['2027-03-04', '2027-03-11'],
          exdates: ['2027-03-11'],
          overrides: { '2027-03-04T09:00': { title: 'Bonus session' } },
        },
        {
          id: 'rdates_only', title: 'Ad-hoc dates',
          start: '2027-03-02', end: '2027-03-02', allDay: true,
          recurrence: null,
          rdates: ['2027-03-05', '2027-03-10'],
        },
      ],
    }));
    const MARCH = { start: '2027-03-01', endExclusive: '2027-03-20' };
    const withRule = expand(doc, 'with_rule', MARCH);
    assert.deepEqual(days(withRule), ['2027-03-01', '2027-03-04', '2027-03-08']);
    const bonus = withRule.occurrences.find((o) => o.key === 'with_rule@2027-03-04T09:00');
    assert.equal(bonus.overridden, true);
    const p = projectItem(doc.events[0], 'event', 'UTC');
    assert.equal(orphanedOverrideCount(p.item, 'event', { zone: p.zone }), 0, 'override on an rdate is not orphaned');

    const rdatesOnly = expand(doc, 'rdates_only', MARCH);
    assert.deepEqual(days(rdatesOnly), ['2027-03-02', '2027-03-05', '2027-03-10']);
  });

  test('a timed RDATE with a custom time moved by override into another month appears in a narrow day view', () => {
    const doc = load(docWithLocal({
      events: [{
        id: 'moved_rdate', title: 'Series',
        start: '2027-01-15T09:00', end: '2027-01-15T10:00', zone: 'UTC',
        recurrence: { freq: 'weekly', byDay: ['FR'], count: 2 },
        rdates: ['2027-01-16T12:00'],
        overrides: {
          '2027-01-16T12:00': { start: '2027-02-02T14:00', end: '2027-02-02T15:00', title: 'Moved noon' },
        },
      }],
    }));
    const febDay = expand(doc, 'moved_rdate', { start: '2027-02-02', endExclusive: '2027-02-03' });
    assert.deepEqual(febDay.occurrences.map((o) => o.key), ['moved_rdate@2027-01-16T12:00']);
  });
});

});
