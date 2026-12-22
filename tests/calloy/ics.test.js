import assert from 'node:assert/strict';
import { test, afterEach, describe } from "node:test";
import { parseICS, serializeICS, importInto } from "../../src/calloy/ics.js";
import { CalendarError } from "../../src/calloy/error.js";
import { LIMITS, normalize, serialize, validate, parseDocument, emptyDocument } from "../../src/calloy/doc.js";
import { MESSAGES, documentTooLarge, applyDraft, buildItem, applyOverride, draftFromItem, removeOverride, saveOccurrence, skipOccurrence, toggleTaskDone } from "../../src/calloy/mutate.js";
import { buildModel } from "../../src/calloy/model.js";
import { fakeDocument, findAll, findOne } from "./fake-dom.js";
import { docWith, docWithLocal, timedEvent, timedTask } from "./helpers.js";
import { readFileSync } from "node:fs";

/** Consolidated CALloy tests: ics.test.js, ics-ui.test.js */

describe("ics", async () => {
/**
 * ics.test.js — the standalone ICS import/export subset (src/calloy/ics.js).
 *
 * These tests pin the *contract* of the subset, not just happy paths:
 *   - everything that cannot be represented is REPORTED (issues/warnings), never dropped silently;
 *   - importInto never mutates its input and never double-imports (duplicate detection by signature);
 *   - the serializer's output re-parses to the same instants, zones, series rules and overrides.
 *
 * Literal expectations use the v2 grammar directly (instants are UTC `Z` strings; series anchors
 * and exdates are local civil keys), matching what doc.js normalize/validate accept.
 */


const NOW = Date.parse('2027-01-01T00:00:00Z');

/** A minimal but valid v3 document (validate() requires these keys). */
function baseDoc() {
  return {
    format: 'CALloy',
    version: 3,
    uid: 'test-doc',
    settings: { timezone: 'UTC', name: 'ICS test', startOfWeek: 'monday' },
    categories: [],
    events: [],
    tasks: [],
  };
}

const CAL = (body) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', body, 'END:VCALENDAR'].join('\r\n');

function codes(issues, level) {
  return issues.filter((i) => (level ? i.level === level : true)).map((i) => i.code);
}

// ----------------------------------------------------------------- input robustness

test('garbage and non-calendars throw INVALID_DOCUMENT', () => {
  assert.throws(() => parseICS('not a calendar at all'), (e) => e instanceof CalendarError && e.code === 'INVALID_DOCUMENT');
  assert.throws(() => parseICS(''), (e) => e.code === 'INVALID_DOCUMENT');
  // A calendar without any components is empty, not an error.
  const empty = parseICS(CAL(''));
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.exceptions, []);
});

test('CRLF, bare LF and folded continuation lines are all handled', () => {
  const folded = CAL(
    'BEGIN:VEVENT\r\nUID:fold-1\r\nSUMMARY:hello\r\n  world\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nEND:VEVENT',
  );
  const p = parseICS(folded);
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].title, 'hello world');
  // Same file with bare LF line endings still parses.
  const p2 = parseICS(folded.replace(/\r\n/g, '\n'));
  assert.equal(p2.events.length, 1);
});

test('an event without UID is skipped with a reported issue, not imported', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nSUMMARY:no uid\r\nDTSTART:20270101T100000Z\r\nDTEND:20270101T110000Z\r\nEND:VEVENT'));
  assert.equal(p.events.length, 0);
  assert.ok(codes(p.issues, 'issue').includes('ics_missing_uid'));
});

// ----------------------------------------------------------------- timed events and zones

test('TZID and Z instants resolve to exact UTC instants with the item zone recorded', () => {
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:tz-1', 'SUMMARY:Berlin sync',
    'DTSTART;TZID=Europe/Berlin:20270302T090000', 'DTEND;TZID=Europe/Berlin:20270302T093000',
    'END:VEVENT',
    'BEGIN:VEVENT', 'UID:utc-1', 'SUMMARY:UTC call',
    'DTSTART:20270315T160000Z', 'DTEND:20270315T170000Z',
    'END:VEVENT',
  ].join('\r\n')));
  assert.equal(p.events.length, 2);
  const berlin = p.events.find((e) => e.uid === 'tz-1');
  // 2027-03-02 is CET (UTC+1): 09:00 local == 08:00Z.
  assert.equal(berlin.start, '2027-03-02T08:00:00Z');
  assert.equal(berlin.end, '2027-03-02T08:30:00Z');
  assert.equal(berlin.zone, 'Europe/Berlin');
  const utc = p.events.find((e) => e.uid === 'utc-1');
  assert.equal(utc.start, '2027-03-15T16:00:00Z');
  assert.equal(utc.zone, 'UTC');
});

test('a floating DTSTART (no TZID, no Z) falls back to the default zone and is reported', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:float-1\r\nSUMMARY:Floating\r\nDTSTART:20270301T100000\r\nDTEND:20270301T110000\r\nEND:VEVENT'), { defaultZone: 'Europe/Berlin' });
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].zone, 'Europe/Berlin');
  assert.equal(p.events[0].start, '2027-03-01T09:00:00Z');
  assert.ok(codes(p.issues, 'notice').includes('ics_floating_time'));
});

test('an unknown TZID falls back to the default zone and is reported', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:unk-1\r\nDTSTART;TZID=Mars/Olympus:20270301T100000\r\nDTEND;TZID=Mars/Olympus:20270301T110000\r\nEND:VEVENT'), { defaultZone: 'UTC' });
  assert.equal(p.events[0].zone, 'UTC');
  assert.ok(codes(p.issues).some((c) => c.startsWith('ics_')));
});

test('all-day events map to inclusive civil spans (DTEND is exclusive in ICS)', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:ad-1\r\nSUMMARY:Conference\r\nDTSTART;VALUE=DATE:20270405\r\nDTEND;VALUE=DATE:20270408\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].allDay, true);
  assert.equal(p.events[0].start, '2027-04-05');
  assert.equal(p.events[0].end, '2027-04-07'); // v2 stores the LAST included day
});

// ----------------------------------------------------------------- recurrence

test('RRULE weekly with BYDAY/INTERVAL/UNTIL becomes a v3 weekly rule', () => {
  // UNTIL is an exact UTC cutoff and is stored verbatim — seconds included, never floored into a civil date.
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:rr-1\r\nSUMMARY:Team sync\r\nDTSTART;TZID=Europe/Berlin:20270302T090000\r\nDTEND;TZID=Europe/Berlin:20270302T093000\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270322T225959Z\r\nEND:VEVENT'));
  const rec = p.events[0].recurrence;
  assert.equal(rec.freq, 'weekly');
  assert.equal(rec.interval, 2);
  assert.deepEqual(rec.byDay, ['MO', 'WE']);
  assert.equal(rec.localStart, '2027-03-02T09:00');
  assert.equal(rec.localEnd, '2027-03-02T09:30');
  assert.equal(rec.until, '2027-03-22T22:59:59Z');
});

test('an unsupported RRULE (FREQ=MONTHLY, BYSETPOS, …) is reported and the event kept without recurrence', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:rr-2\r\nSUMMARY:Monthly thing\r\nDTSTART;TZID=UTC:20270301T100000\r\nDTEND;TZID=UTC:20270301T110000\r\nRRULE:FREQ=MONTHLY;BYSETPOS=1;BYDAY=MO\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1, 'the event itself must survive');
  assert.ok(!p.events[0].recurrence, 'the rule must be dropped, the event kept');
  assert.ok(codes(p.issues, 'issue').includes('ics_unsupported_rrule'));
});

test('a non-default WKST is stored verbatim even where it cannot re-phase the series', () => {
  // Weekly INTERVAL=1: every week matches, so any week start yields the same occurrence set —
  // the membership cannot change, yet a non-default WKST is still stored as it came.
  const ev = (rrule) => parseICS(CAL(`BEGIN:VEVENT\r\nUID:wk\r\nSUMMARY:Standup\r\nDTSTART;TZID=UTC:20270302T090000\r\nDTEND;TZID=UTC:20270302T093000\r\nRRULE:${rrule}\r\nEND:VEVENT`));

  const plain = ev('FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270331T220000Z');
  const su = ev('FREQ=WEEKLY;BYDAY=TU,TH;WKST=SU;UNTIL=20270331T220000Z');
  assert.deepEqual(su.events[0].recurrence, { ...plain.events[0].recurrence, wkst: 'SU' },
    'WKST=SU is stored even though interval 1 membership cannot change');
  assert.deepEqual(su.events[0].recurrence.byDay, ['TU', 'TH']);

  const mo = ev('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=MO;COUNT=3');
  assert.equal(mo.events[0].recurrence.freq, 'weekly');
  assert.equal(mo.events[0].recurrence.interval, 2, 'the default WKST is canonical and stays off the rule; biweekly keeps its phase');

  // Daily: WKST cannot re-phase a daily rule either, but a non-default value is stored as-is.
  const daily = ev('FREQ=DAILY;WKST=SU;COUNT=3');
  assert.equal(daily.events[0].recurrence.freq, 'daily');
  assert.equal(daily.events[0].recurrence.wkst, 'SU', 'the non-default WKST survives on a daily rule');

  for (const p of [su, mo, daily]) {
    assert.ok(!codes(p.issues, 'issue').includes('ics_unsupported_rrule'), `accepted WKST must not warn: ${JSON.stringify(p.issues)}`);
  }
});

test('a WKST that would re-phase a weekly INTERVAL>1 series is accepted and stored as-is', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:wk-re\r\nSUMMARY:Biweekly\r\nDTSTART;TZID=UTC:20270302T090000\r\nDTEND;TZID=UTC:20270302T093000\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU;COUNT=3\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1, 'the event itself must survive');
  const rec = p.events[0].recurrence;
  assert.ok(rec, 'the rule is kept: WKST phases the series, nothing is dropped');
  assert.equal(rec.freq, 'weekly');
  assert.equal(rec.interval, 2);
  assert.deepEqual(rec.byDay, ['TU']);
  assert.equal(rec.wkst, 'SU');
  assert.equal(rec.count, 3);
  assert.ok(!codes(p.issues, 'issue').includes('ics_unsupported_rrule'), 'no unsupported report');
  // Hand-authored phase: Sunday-start weeks, DTSTART's week (Feb 28) is week 0, so the
  // INTERVAL=2 Tuesdays are Mar 2, Mar 16 and Mar 30.
  const doc = normalize(importInto(baseDoc(), p).doc, [], { zone: 'UTC' });
  const occ = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-01' }, { zone: 'UTC' }).occurrences;
  assert.deepEqual(occ.map((o) => o.start.date), ['2027-03-02', '2027-03-16', '2027-03-30']);
});

test('a malformed WKST value is rejected even where it would otherwise be harmless', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:wk-bad\r\nSUMMARY:Odd\r\nDTSTART;TZID=UTC:20270301T100000\r\nDTEND;TZID=UTC:20270301T110000\r\nRRULE:FREQ=WEEKLY;BYDAY=TU;WKST=XX;UNTIL=20270401T220000Z\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1, 'the event itself must survive');
  assert.ok(!p.events[0].recurrence, 'the rule must be dropped');
  const issue = p.issues.find((i) => i.code === 'ics_unsupported_rrule');
  assert.ok(issue);
  assert.match(issue.message, /isn't a weekday/);
});

test('EXDATE values become local exdate keys; a malformed one is reported and the rest kept', () => {
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:ex-1', 'SUMMARY:Series',
    'DTSTART;TZID=Europe/Berlin:20270302T090000', 'DTEND;TZID=Europe/Berlin:20270302T093000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
    'EXDATE;TZID=Europe/Berlin:20270309T090000',
    'EXDATE;TZID=Europe/Berlin:bogus',
    'END:VEVENT',
  ].join('\r\n')));
  assert.deepEqual(p.events[0].exdates, ['2027-03-09T09:00']);
  assert.ok(codes(p.issues, 'notice').includes('ics_bad_exdate'));
});

// ----------------------------------------------------------------- exceptions (RECURRENCE-ID)

test('a nested RECURRENCE-ID override attaches to its series in the same import', () => {
  const series = [
    'BEGIN:VEVENT', 'UID:ov-1', 'SUMMARY:Team sync',
    'DTSTART;TZID=Europe/Berlin:20270302T090000', 'DTEND;TZID=Europe/Berlin:20270302T093000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU',
  ];
  const moved = [
    'BEGIN:VEVENT', 'UID:ov-1', 'SUMMARY:Team sync (moved)',
    'RECURRENCE-ID;TZID=Europe/Berlin:20270309T090000',
    'DTSTART;TZID=Europe/Berlin:20270309T140000', 'DTEND;TZID=Europe/Berlin:20270309T143000',
    'END:VEVENT',
  ];
  const cancelled = ['BEGIN:VEVENT', 'UID:ov-1', 'RECURRENCE-ID;TZID=Europe/Berlin:20270316T090000', 'STATUS:CANCELLED', 'END:VEVENT'];
  const doc = baseDoc();
  const p = parseICS(CAL([...series, ...moved, ...cancelled].join('\r\n')));
  assert.equal(p.events.length, 1, 'the override component must not become its own event');
  assert.equal(p.exceptions.length, 2);
  const imp = importInto(doc, p);
  assert.equal(imp.added.events.length, 1);
  const ev = imp.doc.events[0];
  assert.equal(ev.overrides['2027-03-09T09:00'].start, '2027-03-09T13:00:00Z'); // 14:00 CET == 13:00Z
  assert.ok(ev.exdates.includes('2027-03-16T09:00'), 'STATUS:CANCELLED becomes an exdate skip');
  // The input doc must not have been touched.
  assert.equal(doc.events.length, 0);
});

test('an orphaned exception (no matching series in the same import) is reported, never faked', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:orphan-1\r\nSUMMARY:Ghost\r\nRECURRENCE-ID;TZID=UTC:20270309T090000\r\nDTSTART;TZID=UTC:20270309T090000\r\nDTEND;TZID=UTC:20270309T100000\r\nEND:VEVENT'));
  const imp = importInto(baseDoc(), p);
  assert.ok(codes(imp.issues).some((c) => c.startsWith('ics_')));
  assert.equal(imp.doc.events.length, 0);
});

// ----------------------------------------------------------------- tasks (VTODO)

test('VTODO due times and completion state import into tasks', () => {
  const p = parseICS(CAL([
    'BEGIN:VTODO', 'UID:td-1', 'SUMMARY:Pay invoice',
    'DUE;TZID=UTC:20270320T170000',
    'END:VTODO',
    'BEGIN:VTODO', 'UID:td-2', 'SUMMARY:Done thing',
    'DUE;VALUE=DATE:20270310', 'STATUS:COMPLETED', 'COMPLETED:20270309T120000Z',
    'END:VTODO',
  ].join('\r\n')));
  assert.equal(p.tasks.length, 2);
  assert.equal(p.tasks[0].due, '2027-03-20T17:00:00Z');
  assert.equal(p.tasks[1].done, true);
  assert.equal(p.tasks[1].doneAt, '2027-03-09T12:00:00Z');
  assert.equal(p.tasks[1].due, '2027-03-10');
});

// ----------------------------------------------------------------- categories and unsupported props

test('CATEGORIES are matched by name; unknown ones are created; LOCATION/VALARM are imported and GEO is reported', () => {
  const doc = baseDoc();
  doc.categories = [{ id: 'cat_work', name: 'Work', color: 'pine', order: 0 }];
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:cat-1', 'SUMMARY:Sync', 'CATEGORIES:Work,Meetings',
    'DTSTART:20270301T100000Z', 'DTEND:20270301T110000Z',
    'LOCATION:Room 42',
    'GEO:37.386013;-122.082932',
    'BEGIN:VALARM', 'TRIGGER:-PT10M', 'ACTION:DISPLAY', 'END:VALARM',
    'BEGIN:VALARM', 'TRIGGER;VALUE=DATE-TIME:20270301T095000Z', 'ACTION:DISPLAY', 'END:VALARM',
    'END:VEVENT',
  ].join('\r\n')));
  const imp = importInto(doc, p);
  assert.equal(imp.added.events.length, 1);
  assert.equal(imp.doc.events[0].categoryId, 'cat_work', 'existing category matched by name');
  assert.equal(imp.doc.events[0].location, 'Room 42');
  assert.deepEqual(imp.doc.events[0].reminders, [{ minutes: 10 }]);
  assert.equal(imp.added.categories.length, 1, 'the second category is created');
  const names = imp.doc.categories.map((c) => c.name);
  assert.ok(names.includes('Meetings'));
  assert.ok(codes(imp.issues, 'notice').includes('ics_unsupported_property'));
  assert.ok(codes(imp.issues, 'notice').includes('ics_unsupported_alarm'), 'absolute VALARM trigger still reported');
});

// ----------------------------------------------------------------- serializer

test('serializeICS writes TZID/Z forms, inclusive all-day spans, RRULE, EXDATE and nested overrides', () => {
  const doc = baseDoc();
  doc.events = [{
    id: 'e1', title: 'Team sync', start: '2027-03-02T08:00:00Z', end: '2027-03-02T08:30:00Z',
    allDay: false, zone: 'Europe/Berlin',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['MO', 'WE'], localStart: '2027-03-02T09:00', localEnd: '2027-03-02T09:30', until: '2027-03-22' },
    exdates: ['2027-03-03T09:00'],
    overrides: { '2027-03-08T09:00': { start: '2027-03-08T13:00:00Z', end: '2027-03-08T13:30:00Z' } },
  }];
  const { text, warnings } = serializeICS(doc);
  assert.deepEqual(warnings, []);
  for (const frag of [
    'DTSTART;TZID=Europe/Berlin:20270302T090000',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270322T225959Z',
    'EXDATE;TZID=Europe/Berlin:20270303T090000',
    'RECURRENCE-ID;TZID=Europe/Berlin:20270308T090000',
    'BEGIN:VEVENT\r\nUID:e1',
  ]) {
    assert.ok(text.includes(frag), `exported text must contain ${JSON.stringify(frag)}`);
  }
});

test('all-day export is inclusive-in / exclusive-out (DTEND = end + 1 day)', () => {
  const doc = baseDoc();
  doc.events = [{ id: 'e2', title: 'Retreat', start: '2027-04-05', end: '2027-04-07', allDay: true, zone: null }];
  const { text } = serializeICS(doc);
  assert.ok(text.includes('DTSTART;VALUE=DATE:20270405'));
  assert.ok(text.includes('DTEND;VALUE=DATE:20270408'));
});

test('non-IANA and missing zones export as UTC with an explicit warning — never silently', () => {
  const doc = baseDoc();
  doc.events = [{ id: 'e3', title: 'Odd zone', start: '2027-03-01T04:30:00Z', end: '2027-03-01T05:30:00Z', allDay: false, zone: '+05:30' }];
  const { warnings } = serializeICS(doc);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\+05:30/);
});

// ----------------------------------------------------------------- round-trips and idempotence

function roundTripDoc() {
  const doc = baseDoc();
  doc.categories = [{ id: 'cat_w', name: 'Work', color: 'pine', order: 0 }];
  doc.events = [
    {
      id: 'e_timed', title: 'Team sync', description: 'Weekly\nagenda', categoryId: 'cat_w',
      start: '2027-03-02T08:00:00Z', end: '2027-03-02T08:30:00Z', allDay: false, zone: 'Europe/Berlin',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['MO', 'WE'], localStart: '2027-03-02T09:00', localEnd: '2027-03-02T09:30', until: '2027-03-22' },
      exdates: ['2027-03-03T09:00'],
      overrides: { '2027-03-08T09:00': { start: '2027-03-08T08:00:00Z', end: '2027-03-08T09:30:00Z', title: 'Team sync (moved)' } },
    },
    { id: 'e_allday', title: 'Conference day', start: '2027-04-05', end: '2027-04-07', allDay: true, zone: null },
    { id: 'e_utc', title: 'Global call', start: '2027-03-15T16:00:00Z', end: '2027-03-15T17:00:00Z', allDay: false, zone: 'UTC' },
  ];
  doc.tasks = [
    { id: 't_open', title: 'Pay invoice', zone: 'UTC', due: '2027-03-20T17:00:00Z' },
    { id: 't_done', title: 'Done task', zone: 'UTC', due: '2027-03-10', done: true, doneAt: '2027-03-09T12:00:00Z' },
  ];
  return doc;
}

test('export -> import -> export is stable: same instants, rules, overrides and tasks', () => {
  const doc = roundTripDoc();
  const p = parseICS(serializeICS(doc).text);
  // Every exported item must have come back, with the same meaning.
  assert.equal(p.events.length, 3);
  assert.equal(p.tasks.length, 2);
  const byTitle = (arr) => Object.fromEntries(arr.map((x) => [x.title, x]));
  const back = byTitle(p.events);
  assert.equal(back['Team sync'].start, '2027-03-02T08:00:00Z');
  assert.equal(back['Team sync'].recurrence.until, '2027-03-22T22:59:59Z', 'the exact UTC cutoff, seconds and all');
  assert.deepEqual(back['Team sync'].recurrence.byDay, ['MO', 'WE']);
  assert.deepEqual(back['Team sync'].exdates, ['2027-03-03T09:00']);
  assert.equal(p.exceptions.length, 1);
  assert.equal(p.exceptions[0].key, '2027-03-08T09:00');
  assert.equal(p.exceptions[0].patch.start, '2027-03-08T08:00:00Z');
  assert.equal(back['Conference day'].allDay, true);
  assert.equal(back['Conference day'].end, '2027-04-07');
  const tasksBack = byTitle(p.tasks);
  assert.equal(tasksBack['Pay invoice'].due, '2027-03-20T17:00:00Z');
  assert.equal(tasksBack['Done task'].done, true);
  assert.equal(tasksBack['Done task'].doneAt, '2027-03-09T12:00:00Z');
  // Re-exporting the re-imported doc must produce the same component lines (DTSTAMP aside).
  const reimported = importInto(baseDoc(), p);
  const t2 = serializeICS(reimported.doc).text;
  const strip = (t) => t.split('\r\n').filter((l) => !l.startsWith('DTSTAMP:')).join('\r\n');
  assert.equal(strip(t2), strip(serializeICS(importInto(baseDoc(), p).doc).text));
});

test('importing the same parse twice adds nothing the second time (duplicate detection)', () => {
  const p = parseICS(serializeICS(roundTripDoc()).text);
  const first = importInto(baseDoc(), p);
  assert.equal(first.added.events.length, 3);
  assert.equal(first.added.tasks.length, 2);
  const second = importInto(first.doc, p);
  assert.equal(second.added.events.length, 0);
  assert.equal(second.added.tasks.length, 0);
  assert.equal(second.skipped.length, 5);
  assert.ok(second.skipped.every((s) => s.reason === 'duplicate'));
});

test('the imported document passes doc.validate', () => {
  const p = parseICS(serializeICS(roundTripDoc()).text);
  const imp = importInto(baseDoc(), p);
  const v = validate(imp.doc, { now: NOW });
  assert.equal(v.ok, true, JSON.stringify(v.issues));
});

test('importInto never mutates its input document', () => {
  const doc = roundTripDoc();
  const before = JSON.stringify(doc);
  const p = parseICS(serializeICS(doc).text);
  importInto(doc, p);
  assert.equal(JSON.stringify(doc), before);
});
// ------------------------------------------------- regressions from the interop review (A-N)
// Every test below reproduces a concrete finding from the read-only review of this module. The
// contract they pin: unsupported recurrence is never silently misrepresented (the rule is dropped
// and reported, the item survives as a one-off), invalid input never destroys valid input, and
// nothing that can be represented is lost without a word.

test('an escaped backslash before "n" survives import and a full round trip', () => {
  // The ICS text `C:\\new folder` is the literal `C:\new folder` — not `C:` + newline + `ew`.
  // (The old multi-replace unescape read `\\n` as an escaped newline in the wrong order.)
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:esc-1\r\nSUMMARY:C:\\\\new folder\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nEND:VEVENT'));
  assert.equal(p.events[0].title, 'C:\\new folder');
  const doc = baseDoc();
  doc.events = [{
    id: 'e1', title: 'C:\\new folder', start: '2027-03-01T10:00:00Z', end: '2027-03-01T11:00:00Z',
    allDay: false, zone: 'UTC',
  }];
  const back = parseICS(serializeICS(doc).text);
  assert.equal(back.events[0].title, 'C:\\new folder');
});

test('folding counts octets and never splits a surrogate pair (UTF-8 file round trip)', () => {
  const doc = baseDoc();
  const emoji = '\u{1F389}'.repeat(60);
  doc.events = [{
    id: 'e1', title: `Party ${emoji} ends`, start: '2027-03-01T10:00:00Z', end: '2027-03-01T11:00:00Z',
    allDay: false, zone: 'UTC',
  }];
  const { text } = serializeICS(doc);
  for (const line of text.split('\r\n')) {
    assert.ok(Buffer.from(line, 'utf8').length <= 75, `a physical line exceeds 75 octets: ${line.slice(0, 40)}`);
    for (let i = 0; i < line.length; i += 1) {
      const c = line.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        assert.ok(i + 1 < line.length && line.charCodeAt(i + 1) >= 0xdc00 && line.charCodeAt(i + 1) <= 0xdfff,
          'a fold boundary splits a surrogate pair (high half alone)');
      }
      if (c >= 0xdc00 && c <= 0xdfff) {
        assert.ok(i > 0 && line.charCodeAt(i - 1) >= 0xd800 && line.charCodeAt(i - 1) <= 0xdbff,
          'a fold boundary splits a surrogate pair (low half alone)');
      }
    }
  }
  // Any UTF-8 consumer must see the title intact — lone surrogates would become U+FFFD.
  const utf8 = Buffer.from(text, 'utf8').toString('utf8');
  assert.ok(!utf8.includes('\uFFFD'), 'UTF-8 encoding introduced replacement characters');
  assert.equal(parseICS(utf8).events[0].title, `Party ${emoji} ends`);
});

test('a huge COUNT is stored literally — nothing is enumerated, capped or converted', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:c-1\r\nSUMMARY:Very long series\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=DAILY;COUNT=99999\r\nEND:VEVENT'));
  assert.equal(p.events[0].recurrence.count, 99999, 'the literal count survives the wire');
  assert.equal(p.events[0].recurrence.until, undefined, 'no until is manufactured');
  assert.ok(!codes(p.issues, 'issue').includes('ics_unsupported_rrule'), 'no unsupported-rule report');
  const normalized = normalize(importInto(baseDoc(), p).doc, [], {});
  assert.equal(normalized.events.length, 1);
  assert.equal(normalized.events[0].recurrence.count, 99999);
  assert.equal(validate(normalized, { now: NOW }).ok, true, 'the doc still validates cleanly');
});

test('a malformed UNTIL drops the rule with a report; the doc still normalizes', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:c-2\r\nSUMMARY:Bad until\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=not-a-date\r\nEND:VEVENT'));
  assert.ok(!p.events[0].recurrence);
  assert.ok(codes(p.issues).includes('ics_unsupported_rrule'));
  const normalized = normalize(importInto(baseDoc(), p).doc, [], {});
  assert.equal(normalized.events[0].recurrence, null);
});

test('an RRULE with neither UNTIL nor COUNT is stored as-is — the planner has no end requirement', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:c-3\r\nSUMMARY:Open ended\r\nDTSTART:20270302T090000Z\r\nDTEND:20270302T093000Z\r\nRRULE:FREQ=WEEKLY;BYDAY=TU\r\nEND:VEVENT'));
  assert.ok(p.events[0].recurrence, 'the literal open rule survives the wire');
  assert.equal(p.events[0].recurrence.until, undefined);
  assert.equal(p.events[0].recurrence.count, undefined);
  assert.ok(!codes(p.issues, 'issue').includes('ics_unbounded_rrule'), 'an open end is no longer a defect');
  const normalized = normalize(importInto(baseDoc(), p).doc, [], {});
  assert.equal(normalized.events[0].recurrence.freq, 'weekly');
  assert.deepEqual(normalized.events[0].recurrence.byDay, ['TU']);
  assert.equal(validate(normalized, { now: NOW }).ok, true);
});

test('a wide INTERVAL and BYDAY on a daily rule are accepted under the v3 range', () => {
  const p1 = parseICS(CAL('BEGIN:VEVENT\r\nUID:d-1\r\nSUMMARY:Wide interval\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=WEEKLY;INTERVAL=45;BYDAY=MO;UNTIL=20271201T100000Z\r\nEND:VEVENT'));
  assert.equal(p1.events[0].recurrence.interval, 45, 'the shared range runs to 2147483647, so 45 is valid');
  assert.deepEqual(p1.events[0].recurrence.byDay, ['MO']);
  const p2 = parseICS(CAL('BEGIN:VEVENT\r\nUID:d-2\r\nSUMMARY:Odd daily\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=DAILY;BYDAY=MO,WE;UNTIL=20270601T100000Z\r\nEND:VEVENT'));
  assert.deepEqual(p2.events[0].recurrence.byDay, ['MO', 'WE'], 'BYDAY on a daily rule narrows the days and is kept');
  for (const p of [p1, p2]) {
    assert.ok(!codes(p.issues, 'issue').includes('ics_unsupported_rrule'), `accepted rule must not warn: ${JSON.stringify(p.issues)}`);
    assert.equal(validate(normalize(importInto(baseDoc(), p).doc, [], {}), { now: NOW }).ok, true);
  }
});

test('an INTERVAL beyond the shared integer range is rejected as unsupported', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:d-3\r\nSUMMARY:Beyond the range\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=DAILY;INTERVAL=2147483648;UNTIL=20271201T100000Z\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1, 'the event survives');
  assert.ok(!p.events[0].recurrence, 'the out-of-range rule is dropped: the event stays a one-off');
  const issue = p.issues.find((i) => i.code === 'ics_unsupported_rrule');
  assert.ok(issue, 'a clear issue must be reported');
  assert.match(issue.message, /INTERVAL/i, 'the reason names the offending part');
  assert.equal(validate(normalize(importInto(baseDoc(), p).doc, [], {}), { now: NOW }).ok, true, 'the normalized doc is valid');
});

test('a date-only UNTIL on a timed series is read as its civil end date and reported', () => {
  // Reading it as UTC midnight would shift the date back (20270501T00:00Z is Apr 30 20:00 in New York).
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:e-1\r\nSUMMARY:Timed NY\r\nDTSTART;TZID=America/New_York:20270302T090000\r\nDTEND;TZID=America/New_York:20270302T093000\r\nRRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270501\r\nEND:VEVENT'));
  assert.equal(p.events[0].recurrence.until, '2027-05-01');
  assert.ok(codes(p.issues, 'notice').includes('ics_bad_until'));
});

test('a weekly BYDAY mismatch keeps DTSTART as occurrence 1 and stores the literal COUNT', () => {
  // Anchor Wed 2027-01-13, BYDAY=TU, INTERVAL=2, COUNT=3: DTSTART is occurrence 1 despite the
  // mismatch; the Monday-week phase then yields Tue Jan 26 and Tue Feb 9.
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:k-1\r\nSUMMARY:Biweekly Tue\r\nDTSTART:20270113T100000Z\r\nDTEND:20270113T110000Z\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;COUNT=3\r\nEND:VEVENT'));
  assert.equal(p.events[0].recurrence.count, 3, 'the literal count survives');
  assert.equal(p.events[0].recurrence.until, undefined, 'COUNT stays COUNT — no until is derived');
  assert.ok(codes(p.issues, 'notice').includes('ics_anchor_mismatch'), 'the mismatched first day is a non-fatal notice');
  assert.ok(!codes(p.issues, 'issue').includes('ics_unsupported_rrule'), 'and not an unsupported-rule issue');
  const doc = normalize(importInto(baseDoc(), p).doc, [], { zone: 'UTC' });
  const occ = buildModel(doc, { start: '2027-01-01', endExclusive: '2027-02-28' }, { zone: 'UTC' }).occurrences;
  assert.deepEqual(occ.map((o) => o.start.date), ['2027-01-13', '2027-01-26', '2027-02-09']);
});

test('COUNT and UNTIL together are rejected — the RFC says a rule ends one way or the other', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:ku-1\r\nSUMMARY:Both\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=DAILY;COUNT=5;UNTIL=20270320T100000Z\r\nEND:VEVENT'));
  assert.equal(p.events.length, 1, 'the event survives');
  assert.ok(!p.events[0].recurrence, 'no rule at all — and no earlier-cutoff merge');
  const issue = p.issues.find((i) => i.code === 'ics_unsupported_rrule');
  assert.ok(issue, 'the conflict is reported as unsupported');
  assert.match(issue.message, /not both/i);
  assert.match(issue.message, /number of times or on a date/i, 'the reason names both ends of the conflict');
  assert.equal(validate(normalize(importInto(baseDoc(), p).doc, [], {}), { now: NOW }).ok, true, 'siblings and the doc stay valid');
});

test('a far until is kept exactly — there is no planner-span clamp; re-import stays idempotent', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:j-1\r\nSUMMARY:Five-year daily\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nRRULE:FREQ=DAILY;UNTIL=20320301T100000Z\r\nEND:VEVENT'));
  assert.equal(p.events[0].recurrence.until, '2032-03-01T10:00:00Z', 'the exact cutoff, seconds and all');
  assert.ok(!codes(p.issues).includes('ics_until_clamped'), 'nothing is clamped and nothing to report');
  const first = importInto(baseDoc(), p);
  const normalized = normalize(first.doc, [], {});
  const second = importInto(normalized, p);
  assert.equal(second.added.events.length, 0, 'the same file must not add a duplicate after a repair');
  assert.equal(second.skipped.length, 1);
});

test('a timed DTEND before DTSTART is repaired to 60 minutes with a report', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:n-1\r\nSUMMARY:Inverted\r\nDTSTART:20270301T120000Z\r\nDTEND:20270301T100000Z\r\nEND:VEVENT'));
  assert.equal(p.events[0].start, '2027-03-01T12:00:00Z');
  assert.equal(p.events[0].end, '2027-03-01T13:00:00Z');
  assert.ok(codes(p.issues, 'notice').includes('ics_bad_span'));
  const first = importInto(baseDoc(), p);
  const second = importInto(normalize(first.doc, [], {}), p);
  assert.equal(second.added.events.length, 0, 'the repaired shape must dedup against the normalized doc');
});

test('a recurring COMPLETED VTODO keeps done but reports that no occurrence is marked', () => {
  const p = parseICS(CAL([
    'BEGIN:VTODO', 'UID:i-1', 'SUMMARY:Weekly review',
    'DUE;TZID=UTC:20270320T170000',
    'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20270601T170000Z',
    'STATUS:COMPLETED', 'COMPLETED:20270320T180000Z',
    'END:VTODO',
  ].join('\r\n')));
  assert.equal(p.tasks[0].done, true);
  assert.equal(p.tasks[0].doneAt, '2027-03-20T18:00:00Z');
  assert.ok(codes(p.issues, 'notice').includes('ics_recurring_completion'),
    'the per-occurrence completion model must be reported, not silently lost');
});

test('a VTODO with DTSTART but no DUE reports the start-as-due substitution', () => {
  const p = parseICS(CAL('BEGIN:VTODO\r\nUID:td-9\r\nSUMMARY:Start only\r\nDTSTART;TZID=UTC:20270320T170000\r\nEND:VTODO'));
  assert.ok(codes(p.issues, 'notice').includes('ics_task_due_from_start'));
  assert.equal(p.tasks[0].due, '2027-03-20T17:00:00Z');
});

test('export writes CATEGORIES names and the category survives a round trip', () => {
  const doc = baseDoc();
  doc.categories = [{ id: 'cat_w', name: 'Work', color: 'pine', order: 0 }];
  doc.events = [{
    id: 'e1', title: 'Categorized', categoryId: 'cat_w', start: '2027-03-01T10:00:00Z',
    end: '2027-03-01T11:00:00Z', allDay: false, zone: 'UTC',
  }];
  const { text, warnings } = serializeICS(doc);
  assert.ok(text.includes('CATEGORIES:Work'));
  assert.deepEqual(warnings, []);
  const back = importInto(baseDoc(), parseICS(text));
  assert.equal(back.doc.events[0].categoryId, back.doc.categories[0].id, 'the category is re-created and re-attached');
  assert.equal(back.doc.categories[0].name, 'Work');
  const stray = { ...doc, events: [{ ...doc.events[0], categoryId: 'cat_ghost' }] };
  assert.ok(serializeICS(stray).warnings.some((w) => w.includes('cat_ghost')), 'an unresolvable id is warned about');
});

test('a category name containing a comma survives export and import', () => {
  const doc = baseDoc();
  doc.categories = [{ id: 'cat_c', name: 'Work, Home', color: 'pine', order: 0 }];
  doc.events = [{
    id: 'e1', title: 'Errand', categoryId: 'cat_c', start: '2027-03-01T10:00:00Z',
    end: '2027-03-01T11:00:00Z', allDay: false, zone: 'UTC',
  }];
  const text = serializeICS(doc).text;
  assert.ok(text.includes('CATEGORIES:Work\\, Home'), 'the comma must be escaped in the CATEGORIES list');
  const back = importInto(baseDoc(), parseICS(text));
  assert.equal(back.doc.categories[0].name, 'Work, Home');
  assert.equal(back.doc.events[0].categoryId, back.doc.categories[0].id);
});

test('a Z-form RECURRENCE-ID on a zoned series is re-keyed to the series wall clock', () => {
  // 20270309T140000Z is 09:00 EST (DST starts Mar 14) — the key the New York series generates.
  // Keying the exception by the raw UTC text attached it where no occurrence exists, silently.
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:l-1', 'SUMMARY:NY series',
    'DTSTART;TZID=America/New_York:20270302T090000', 'DTEND;TZID=America/New_York:20270302T093000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270601T090000Z',
    'BEGIN:VEVENT', 'UID:l-1', 'RECURRENCE-ID:20270309T140000Z', 'STATUS:CANCELLED', 'END:VEVENT',
    'END:VEVENT',
  ].join('\r\n')));
  const imp = importInto(baseDoc(), p);
  const ev = imp.doc.events[0];
  assert.ok(ev.exdates.includes('2027-03-09T09:00'), `exdates must use the series key, got ${JSON.stringify(ev.exdates)}`);
  assert.ok(!ev.exdates.includes('2027-03-09T14:00'));
});

test('a floating exception DTSTART resolves in the series zone and keeps its new title', () => {
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:f-1', 'SUMMARY:NY series',
    'DTSTART;TZID=America/New_York:20270302T090000', 'DTEND;TZID=America/New_York:20270302T093000',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20270601T090000Z',
    'BEGIN:VEVENT', 'UID:f-1', 'RECURRENCE-ID:20270309T090000',
    'DTSTART:20270309T140000', 'DTEND:20270309T143000',
    'SUMMARY:Moved', 'END:VEVENT',
  ].join('\r\n')));
  const imp = importInto(baseDoc(), p);
  const ov = imp.doc.events[0].overrides['2027-03-09T09:00'];
  assert.ok(ov, 'the override must land on the generated key');
  // 14:00 floating resolved in New York on Mar 9 (still EST, UTC-5) == 19:00Z — not 14:00Z.
  assert.equal(ov.start, '2027-03-09T19:00:00Z');
  assert.equal(ov.end, '2027-03-09T19:30:00Z');
  assert.equal(ov.title, 'Moved', "the exception's renamed title must not be dropped");
});

test('deeply nested BEGIN lines cannot overflow the stack', () => {
  let text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\n';
  for (let i = 0; i < 30000; i += 1) text += 'BEGIN:VEVENT\r\n';
  for (let i = 0; i < 30000; i += 1) text += 'END:VEVENT\r\n';
  text += 'END:VCALENDAR\r\n';
  const p = parseICS(text); // must not throw — parseICS throws only on non-string / no VCALENDAR
  assert.deepEqual(p.events, [], 'the nested shells carry no UID and are skipped');
});

test('a mismatched END is reported and does not corrupt the rest of the calendar', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:g-1\r\nSUMMARY:Kept\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nEND:VTODO\r\nDESCRIPTION:still here\r\nEND:VEVENT'));
  assert.ok(codes(p.issues).includes('ics_bad_end'));
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].title, 'Kept');
  assert.equal(p.events[0].description, 'still here', 'the open component survives the bad line');
});

test('an impossible calendar date is rejected at parse time', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:b-1\r\nSUMMARY:Feb 30\r\nDTSTART:20270230T100000Z\r\nDTEND:20270302T110000Z\r\nEND:VEVENT'));
  assert.equal(p.events.length, 0);
  assert.ok(codes(p.issues).includes('ics_missing_dtstart'));
});

test('untitled and over-long titles are coerced like doc.js (re-import stays idempotent)', () => {
  const p = parseICS(CAL('BEGIN:VEVENT\r\nUID:u-1\r\nSUMMARY:   \r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nEND:VEVENT'));
  assert.equal(p.events[0].title, '(untitled)');
  assert.ok(codes(p.issues, 'notice').includes('ics_untitled'));
  const p2 = parseICS(CAL(`BEGIN:VEVENT\r\nUID:u-2\r\nSUMMARY:${'x'.repeat(250)}\r\nDTSTART:20270301T100000Z\r\nDTEND:20270301T110000Z\r\nEND:VEVENT`));
  assert.equal(p2.events[0].title.length, 200);
  assert.ok(codes(p2.issues, 'notice').includes('ics_title_truncated'));
  const first = importInto(baseDoc(), p);
  const second = importInto(normalize(first.doc, [], {}), p);
  assert.equal(second.added.events.length, 0, 'the coerced title must dedup against the normalized doc');
});

test('a file full of awkward-but-representable content imports and normalizes cleanly', () => {
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:x-1', 'SUMMARY:Escapes \\, semis \\; and backslash \\\\n literal',
    'DESCRIPTION:line one\\nline two',
    'CATEGORIES:Work,Meetings',
    'DTSTART;TZID=Europe/Berlin:20270302T090000', 'DTEND;TZID=Europe/Berlin:20270302T093000',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;UNTIL=20270601T210000Z',
    'EXDATE;TZID=Europe/Berlin:20270309T090000',
    'BEGIN:VEVENT', 'UID:x-1', 'RECURRENCE-ID;TZID=Europe/Berlin:20270309T090000', 'STATUS:CANCELLED', 'END:VEVENT',
    'END:VEVENT',
    'BEGIN:VEVENT', 'UID:x-2', 'SUMMARY:\u{1F389} Emoji event', 'DTSTART:20270303T100000Z', 'DTEND:20270303T110000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:x-3', 'SUMMARY:Unbounded, dropped', 'DTSTART:20270304T100000Z', 'DTEND:20270304T110000Z', 'RRULE:FREQ=DAILY;BYDAY=MO', 'END:VEVENT',
    'BEGIN:VTODO', 'UID:x-4', 'SUMMARY:Recurring and done', 'DUE;TZID=UTC:20270320T170000', 'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20270601T170000Z', 'STATUS:COMPLETED', 'COMPLETED:20270320T180000Z', 'END:VTODO',
  ].join('\r\n')));
  const imp = importInto(baseDoc(), p);
  assert.equal(imp.added.events.length, 3);
  assert.equal(imp.added.tasks.length, 1);
  assert.equal(imp.added.categories.length, 2, 'Work and Meetings are created');
  const normalized = normalize(imp.doc, [], {});
  assert.equal(validate(normalized, { now: NOW }).ok, true);
  const esc = normalized.events.find((e) => e.title.startsWith('Escapes'));
  assert.equal(esc.title, 'Escapes , semis ; and backslash \\n literal', 'escaped comma/semicolon/backslash sequences');
  assert.equal(esc.description, 'line one\nline two');
  const emo = normalized.events.find((e) => e.title.includes('Emoji'));
  assert.equal(emo.title, '\u{1F389} Emoji event');
  assert.equal(esc.recurrence.interval, 2);
  assert.ok(esc.exdates.includes('2027-03-09T09:00'));
  assert.ok(codes(p.issues, 'notice').includes('ics_recurring_completion'));
});

// ----------------------------------------------------------------- review fixes (R1 DURATION, R2 edited occurrences, COUNT cost)

const NY = 'America/New_York';

/** A normalized v2 document in New York (the zone the review repros used). */
function nyDoc(raw = {}) {
  return normalize({ ...baseDoc(), settings: { timezone: NY }, ...raw }, [], { zone: NY });
}

/** A single timed VEVENT with a DURATION instead of a DTEND. */
function durationEvent(dur, dtstart = 'DTSTART:20270302T090000Z') {
  return parseICS(CAL(['BEGIN:VEVENT', 'UID:dur-1', 'SUMMARY:Timed', dtstart, `DURATION:${dur}`, 'END:VEVENT'].join('\r\n')));
}

/** The exported components that carry a RECURRENCE-ID, each as its content lines. */
function exceptionBlocks(text) {
  const out = [];
  const stack = [];
  for (const line of text.split('\r\n')) {
    if (line === 'BEGIN:VEVENT' || line === 'BEGIN:VTODO') stack.push([]);
    else if (line === 'END:VEVENT' || line === 'END:VTODO') {
      const block = stack.pop();
      if (block.some((l) => l.startsWith('RECURRENCE-ID'))) out.push(block);
    } else if (stack.length > 0) stack[stack.length - 1].push(line);
  }
  return out;
}

/** The exception block whose RECURRENCE-ID ends in `recIdValue` (e.g. '20270309T090000'). */
function exceptionFor(text, recIdValue) {
  const block = exceptionBlocks(text).find((b) => b.some((l) => l.startsWith('RECURRENCE-ID') && l.endsWith(`:${recIdValue}`)));
  assert.ok(block, `no exception for ${recIdValue} in:\n${text}`);
  return block;
}

/** What the planner RENDERS, independent of item ids: one row per occurrence, sorted. */
function rendered(doc, start = '2027-01-01', endExclusive = '2027-04-15') {
  const model = buildModel(doc, { start, endExclusive }, { zone: NY });
  return model.occurrences
    .map((o) => [o.title, o.description, o.allDay, o.allDay ? o.start.date : o.startMs, o.allDay ? o.endExclusive.date : o.endMs].join('|'))
    .sort();
}

/** Export, re-parse, import into an empty New York document and normalize — with the issues. */
function roundTrip(doc) {
  const exported = serializeICS(doc, { now: NOW });
  const parsed = parseICS(exported.text, { defaultZone: NY });
  const plan = importInto(nyDoc(), parsed);
  const issues = [];
  const back = normalize(plan.doc, issues, { zone: NY });
  return { exported, parsed, plan, back, repairs: issues.filter((i) => i.level === 'repaired') };
}

test('R1: DURATION values give the span RFC 5545 defines (hours, minutes, seconds, days, weeks)', () => {
  for (const [dur, end] of [
    ['PT1H', '2027-03-02T10:00:00Z'],
    ['PT30M', '2027-03-02T09:30:00Z'], // was 09:00 + 30 h
    ['PT1H30M', '2027-03-02T10:30:00Z'], // was 09:00 + 32 h
    ['PT45M', '2027-03-02T09:45:00Z'],
    ['PT90S', '2027-03-02T09:01:00Z'], // was +1.5 h; stored precision is the minute
    ['P1D', '2027-03-03T09:00:00Z'],
    ['P1W', '2027-03-09T09:00:00Z'], // was rejected (1-hour default)
    ['P1DT2H30M', '2027-03-03T11:30:00Z'],
    ['+PT2H', '2027-03-02T11:00:00Z'],
  ]) {
    const p = durationEvent(dur);
    assert.equal(p.events[0].start, '2027-03-02T09:00:00Z', dur);
    assert.equal(p.events[0].end, end, dur);
    assert.deepEqual(codes(p.issues), [], `${dur} must import without any report`);
  }
});

test('R1: a malformed DURATION is reported as such and the 1-hour default is used', () => {
  for (const dur of ['P', 'PT', 'P1H', 'PT1D', '1H', 'P1W2D', 'PT1H-30M']) {
    const p = durationEvent(dur);
    assert.equal(p.events[0].end, '2027-03-02T10:00:00Z', dur);
    assert.ok(codes(p.issues, 'notice').includes('ics_bad_duration'), `${dur}: ${JSON.stringify(p.issues)}`);
    assert.ok(!codes(p.issues).includes('ics_no_end'), `${dur}: the DURATION was present, so it is not "no end"`);
  }
});

test('R1: a DURATION day is a calendar day in the event zone across DST; hours are exact time', () => {
  // US DST starts Sun 2027-03-14. 09:00 EST on Mar 13 is 14:00Z.
  const start = 'DTSTART;TZID=America/New_York:20270313T090000';
  const day = durationEvent('P1D', start);
  assert.equal(day.events[0].start, '2027-03-13T14:00:00Z');
  assert.equal(day.events[0].end, '2027-03-14T13:00:00Z', 'P1D ends at 09:00 EDT the next day (23 elapsed hours)');
  const hours = durationEvent('PT24H', start);
  assert.equal(hours.events[0].end, '2027-03-14T14:00:00Z', 'PT24H is 24 elapsed hours (10:00 EDT)');
});

test('R1: an all-day DURATION counts whole days; a time-only one is reported', () => {
  const allDay = (dur) => parseICS(CAL(['BEGIN:VEVENT', 'UID:ad-1', 'SUMMARY:Break', 'DTSTART;VALUE=DATE:20270405', `DURATION:${dur}`, 'END:VEVENT'].join('\r\n')));
  assert.equal(allDay('P1D').events[0].end, '2027-04-05');
  assert.equal(allDay('P5D').events[0].end, '2027-04-09', 'was a one-day event: the DURATION was ignored');
  assert.equal(allDay('P1W').events[0].end, '2027-04-11');
  const odd = allDay('PT12H');
  assert.equal(odd.events[0].end, '2027-04-05');
  assert.ok(codes(odd.issues, 'notice').includes('ics_bad_duration'));
});

test('R1: a recurring DURATION event keeps its length on every occurrence the planner renders', () => {
  const p = parseICS(CAL([
    'BEGIN:VEVENT', 'UID:lab-1', 'SUMMARY:Lab section',
    'DTSTART;TZID=America/New_York:20270303T140000', 'DURATION:PT1H50M',
    'RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20270331T035959Z',
    'BEGIN:VEVENT', 'UID:lab-1', 'RECURRENCE-ID;TZID=America/New_York:20270317T140000',
    'DTSTART;TZID=America/New_York:20270317T150000', 'DURATION:PT45M', 'SUMMARY:Lab section (short)', 'END:VEVENT',
    'END:VEVENT',
  ].join('\r\n')), { defaultZone: NY });
  assert.equal(p.events[0].recurrence.localEnd, '2027-03-03T15:50');
  const doc = normalize(importInto(nyDoc(), p).doc, [], { zone: NY });
  const occ = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-01' }, { zone: NY }).occurrences;
  assert.deepEqual(occ.map((o) => `${o.start.date} ${o.start.time}-${o.endExclusive.time}`), [
    '2027-03-03 14:00-15:50', '2027-03-10 14:00-15:50', '2027-03-17 15:00-15:45', '2027-03-24 14:00-15:50',
  ]);
});

test('R1: a sub-minute DURATION is repaired here as doc.js would, so a re-import stays idempotent', () => {
  const p = durationEvent('PT30S');
  assert.equal(p.events[0].end, '2027-03-02T10:00:00Z');
  assert.ok(codes(p.issues, 'notice').includes('ics_bad_span'));
  const issues = [];
  const doc = normalize(importInto(baseDoc(), p).doc, issues, {});
  assert.deepEqual(issues.filter((i) => i.level === 'repaired'), []);
  assert.equal(importInto(doc, p).added.events.length, 0);
});

test("R2: an override that only renames an occurrence exports that occurrence's own date and time", () => {
  const doc = nyDoc({
    events: [{
      id: 's1', title: 'Seminar', start: '2027-01-05T14:00:00Z', end: '2027-01-05T15:00:00Z', zone: NY,
      recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-03-30', localStart: '2027-01-05T09:00', localEnd: '2027-01-05T10:00' },
      overrides: {
        '2027-03-09T09:00': { title: 'Seminar (guest)' },
        '2027-03-16T09:00': { description: 'Room change' }, // after the Mar 14 DST change
      },
    }],
  });
  const { text, warnings } = serializeICS(doc, { now: NOW });
  assert.deepEqual(warnings, []);
  const guest = exceptionFor(text, '20270309T090000');
  assert.ok(guest.includes('DTSTART;TZID=America/New_York:20270309T090000'), guest.join('\n'));
  assert.ok(guest.includes('DTEND;TZID=America/New_York:20270309T100000'));
  assert.ok(guest.includes('SUMMARY:Seminar (guest)'));
  const room = exceptionFor(text, '20270316T090000');
  assert.ok(room.includes('DTSTART;TZID=America/New_York:20270316T090000'), 'the wall clock survives the DST change');
  assert.ok(room.includes('DTEND;TZID=America/New_York:20270316T100000'));
  assert.equal(text.split('DTSTART;TZID=America/New_York:20270105T090000').length - 1, 1, 'only the master starts on the series date');
});

test('R2: task overrides export the occurrence due — date-only and timed series', () => {
  const doc = nyDoc({
    tasks: [
      { id: 't1', title: 'Chore', due: '2027-01-04', recurrence: { freq: 'weekly', interval: 1, until: '2027-03-29' }, overrides: { '2027-03-08': { title: 'Chore (big)' } } },
      {
        id: 't2', title: 'Report', due: '2027-01-04T22:00:00Z', zone: NY,
        recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-29', localDue: '2027-01-04T17:00' },
        overrides: { '2027-03-15': { title: 'Report (final)' }, '2027-03-22': { due: '2027-03-23T13:00:00Z' } },
      },
    ],
  });
  const { text } = serializeICS(doc, { now: NOW });
  assert.ok(exceptionFor(text, '20270308').includes('DUE;VALUE=DATE:20270308'), 'was DUE;VALUE=DATE:20270104');
  assert.ok(exceptionFor(text, '20270315').includes('DUE;TZID=America/New_York:20270315T170000'), '17:00 EDT, the series wall clock');
  assert.ok(exceptionFor(text, '20270322').includes('DUE;TZID=America/New_York:20270323T090000'), 'a moved due keeps its own instant');
});

test('R2: all-day and partially-patched occurrences export exactly where the planner renders them', () => {
  const doc = nyDoc({
    events: [
      {
        id: 'lab', title: 'Lab', allDay: true, start: '2027-01-08', end: '2027-01-09',
        recurrence: { freq: 'weekly', interval: 1, byDay: ['FR'], until: '2027-03-26' },
        overrides: { '2027-02-12': { title: 'Lab (field trip)' } },
      },
      {
        id: 'sync', title: 'Sync', start: '2027-01-05T14:00:00Z', end: '2027-01-05T14:45:00Z', zone: NY,
        recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-03-30', localStart: '2027-01-05T09:00', localEnd: '2027-01-05T09:45' },
        // Start-only: the end follows from the series' 45-minute duration (recurrence.js §7.3).
        overrides: { '2027-02-09T09:00': { start: '2027-02-10T16:00:00Z' } },
      },
    ],
  });
  const { text } = serializeICS(doc, { now: NOW });
  const lab = exceptionFor(text, '20270212');
  assert.ok(lab.includes('DTSTART;VALUE=DATE:20270212'), lab.join('\n'));
  assert.ok(lab.includes('DTEND;VALUE=DATE:20270214'), 'the two-day span, exclusive end');
  const sync = exceptionFor(text, '20270209T090000');
  assert.ok(sync.includes('DTSTART;TZID=America/New_York:20270210T110000'), sync.join('\n'));
  assert.ok(sync.includes('DTEND;TZID=America/New_York:20270210T114500'), 'was the series first end, 2027-01-05');
  // Every exported exception must agree with the planner's own rendering of that occurrence.
  const model = buildModel(doc, { start: '2027-01-01', endExclusive: '2027-04-01' }, { zone: NY }).occurrences;
  const reparsed = parseICS(text, { defaultZone: NY }).exceptions;
  const syncOcc = model.find((o) => o.key === 'sync@2027-02-09T09:00');
  const syncEx = reparsed.find((e) => e.key === '2027-02-09T09:00');
  assert.equal(Date.parse(syncEx.patch.start), syncOcc.startMs);
  assert.equal(Date.parse(syncEx.patch.end), syncOcc.endMs);
});

/** A New York term with every override shape the planner writes (title-, description-only, moved). */
function overrideTermDoc() {
  return nyDoc({
    events: [
      {
        id: 's1', title: 'Seminar', start: '2027-01-05T14:00:00Z', end: '2027-01-05T15:00:00Z', zone: NY,
        recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-03-30', localStart: '2027-01-05T09:00', localEnd: '2027-01-05T10:00' },
        exdates: ['2027-02-02T09:00'],
        overrides: {
          '2027-02-16T09:00': { title: 'Seminar (moved)', start: '2027-02-17T19:00:00Z', end: '2027-02-17T20:30:00Z' },
          '2027-03-09T09:00': { title: 'Seminar (guest)' },
          '2027-03-16T09:00': { description: 'Room change' },
        },
      },
      {
        id: 'lab', title: 'Lab', allDay: true, start: '2027-01-08', end: '2027-01-09',
        recurrence: { freq: 'weekly', interval: 1, byDay: ['FR'], until: '2027-03-26' },
        overrides: { '2027-02-12': { title: 'Lab (field trip)' } },
      },
    ],
    tasks: [
      { id: 't1', title: 'Chore', due: '2027-01-04', recurrence: { freq: 'weekly', interval: 1, until: '2027-03-29' }, overrides: { '2027-03-08': { title: 'Chore (big)' } } },
      {
        id: 't2', title: 'Report', due: '2027-01-04T22:00:00Z', zone: NY,
        recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-29', localDue: '2027-01-04T17:00' },
        overrides: { '2027-03-15': { title: 'Report (final)' } },
      },
    ],
  });
}

test('R2 round trip: export -> import -> normalize gives back the same overrides and the same calendar', () => {
  const doc = overrideTermDoc();
  const { back, repairs, plan } = roundTrip(doc);
  assert.deepEqual(repairs, [], 'the imported document needs no repair');
  assert.equal(codes(plan.issues, 'issue').length, 0, JSON.stringify(plan.issues));
  const byTitle = (d) => Object.fromEntries([...d.events, ...d.tasks].map((x) => [x.title, x]));
  const before = byTitle(doc);
  const after = byTitle(back);
  // A timed civil until exports as the exact UTC instant of its last real second and comes
  // back that way; all-day and date-only rules keep their civil dates. Hand-authored, per title:
  //   Seminar: NY civil 2027-03-30 ends 23:59:59 EDT = 2027-03-31T03:59:59Z.
  //   Report:  NY civil 2027-03-29 ends 23:59:59 EDT = 2027-03-30T03:59:59Z.
  //   Lab (all-day) and Chore (date-only task): unchanged.
  const untilAfter = { Seminar: '2027-03-31T03:59:59Z', Report: '2027-03-30T03:59:59Z' };
  for (const title of Object.keys(before)) {
    assert.ok(after[title], `${title} came back`);
    assert.deepEqual(after[title].overrides, before[title].overrides, `${title}: overrides`);
    assert.deepEqual(after[title].exdates ?? [], before[title].exdates ?? [], `${title}: exdates`);
    const expected = { ...before[title].recurrence };
    if (title in untilAfter) expected.until = untilAfter[title];
    assert.deepEqual(after[title].recurrence, expected, `${title}: recurrence`);
  }
  assert.deepEqual(rendered(back), rendered(doc), 'every occurrence renders with the same title, description and times');
  // A second round trip is a fixed point.
  assert.deepEqual(rendered(roundTrip(back).back), rendered(doc));
});

test('R2 round trip: the review repro (title-only overrides) no longer moves occurrences to the series start', () => {
  const { back } = roundTrip(overrideTermDoc());
  const seminar = back.events.find((e) => e.title === 'Seminar');
  assert.deepEqual(seminar.overrides['2027-03-09T09:00'], { title: 'Seminar (guest)' }, 'was { title, start: 2027-01-05T14:00Z, … }');
  const chore = back.tasks.find((t) => t.title === 'Chore');
  assert.deepEqual(chore.overrides['2027-03-08'], { title: 'Chore (big)' }, 'was { title, due: 2027-01-04 }');
  const occ = buildModel(back, { start: '2027-03-01', endExclusive: '2027-03-15' }, { zone: NY }).occurrences;
  const guest = occ.find((o) => o.title === 'Seminar (guest)');
  assert.equal(guest.start.date, '2027-03-09');
  assert.equal(guest.startMs, Date.parse('2027-03-09T14:00:00Z'));
});

/** A Google-Calendar-shaped export: VTIMEZONE, top-level exceptions, LOCATION/SEQUENCE noise. */
const GOOGLE_TERM = [
  'BEGIN:VCALENDAR', 'PRODID:-//Google Inc//Google Calendar 70.9054//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN',
  'METHOD:PUBLISH', 'X-WR-CALNAME:Spring term', 'X-WR-TIMEZONE:America/New_York',
  'BEGIN:VTIMEZONE', 'TZID:America/New_York', 'X-LIC-LOCATION:America/New_York',
  'BEGIN:DAYLIGHT', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20270302T090000', 'DTEND;TZID=America/New_York:20270302T101500',
  'RRULE:FREQ=WEEKLY;COUNT=8;BYDAY=TU,TH', 'DTSTAMP:20261201T120000Z', 'UID:0a1b2c3d4e5f@google.com',
  'CREATED:20261101T100000Z', 'DESCRIPTION:', 'LAST-MODIFIED:20261120T100000Z', 'LOCATION:Room 101', 'SEQUENCE:0',
  'STATUS:CONFIRMED', 'SUMMARY:Algorithms lecture', 'TRANSP:OPAQUE', 'END:VEVENT',
  // Renamed only: Google restates DTSTART/DTEND of the original occurrence.
  'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20270316T090000', 'DTEND;TZID=America/New_York:20270316T101500',
  'DTSTAMP:20261201T120000Z', 'UID:0a1b2c3d4e5f@google.com', 'RECURRENCE-ID;TZID=America/New_York:20270316T090000',
  'DESCRIPTION:Guest: Dr. Lee', 'SEQUENCE:1', 'STATUS:CONFIRMED', 'SUMMARY:Algorithms lecture (guest speaker)', 'END:VEVENT',
  // Moved from Thu 09:00 to Fri 13:00, same title.
  'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20270319T130000', 'DTEND;TZID=America/New_York:20270319T141500',
  'DTSTAMP:20261201T120000Z', 'UID:0a1b2c3d4e5f@google.com', 'RECURRENCE-ID;TZID=America/New_York:20270318T090000',
  'SEQUENCE:1', 'STATUS:CONFIRMED', 'SUMMARY:Algorithms lecture', 'END:VEVENT',
  'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20270323T090000', 'DTEND;TZID=America/New_York:20270323T101500',
  'DTSTAMP:20261201T120000Z', 'UID:0a1b2c3d4e5f@google.com', 'RECURRENCE-ID;TZID=America/New_York:20270323T090000',
  'STATUS:CANCELLED', 'SUMMARY:Algorithms lecture', 'END:VEVENT',
  // A timetable-tool style series that uses DURATION instead of DTEND.
  'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20270303T140000', 'DURATION:PT1H50M',
  'RRULE:FREQ=WEEKLY;UNTIL=20270331T035959Z;BYDAY=WE', 'DTSTAMP:20261201T120000Z', 'UID:lab-wed-2027@university.example',
  'SUMMARY:Lab section', 'END:VEVENT',
  'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270315', 'DURATION:P5D', 'DTSTAMP:20261201T120000Z',
  'UID:spring-break@university.example', 'SUMMARY:Spring break', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');

test('a real Google-style export (COUNT, renamed/moved/cancelled occurrences, DURATION) imports as the source shows it', () => {
  const p = parseICS(GOOGLE_TERM, { defaultZone: NY });
  assert.deepEqual(codes(p.issues, 'issue'), [], JSON.stringify(p.issues));
  for (const c of ['ics_bad_duration', 'ics_no_end', 'ics_bad_span']) assert.ok(!codes(p.issues).includes(c), c);
  const plan = importInto(nyDoc(), p);
  const issues = [];
  const doc = normalize(plan.doc, issues, { zone: NY });
  assert.deepEqual(issues.filter((i) => i.level === 'repaired'), []);
  const lecture = doc.events.find((e) => e.title === 'Algorithms lecture');
  assert.equal(lecture.recurrence.count, 8, 'COUNT=8 stays the literal count');
  assert.equal(lecture.recurrence.until, undefined, 'no until is manufactured from the count');
  assert.deepEqual(lecture.exdates, ['2027-03-23T09:00']);
  assert.deepEqual(lecture.overrides, {
    '2027-03-16T09:00': { title: 'Algorithms lecture (guest speaker)', description: 'Guest: Dr. Lee' },
    '2027-03-18T09:00': { start: '2027-03-19T17:00:00Z', end: '2027-03-19T18:15:00Z' },
  });
  const occ = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-01' }, { zone: NY }).occurrences;
  const row = (o) => `${o.title} ${o.start.date}${o.allDay ? '' : ` ${o.start.time}-${o.endExclusive.time}`}`;
  assert.deepEqual(occ.filter((o) => o.title.startsWith('Algorithms')).map(row), [
    'Algorithms lecture 2027-03-02 09:00-10:15', 'Algorithms lecture 2027-03-04 09:00-10:15',
    'Algorithms lecture 2027-03-09 09:00-10:15', 'Algorithms lecture 2027-03-11 09:00-10:15',
    'Algorithms lecture (guest speaker) 2027-03-16 09:00-10:15', 'Algorithms lecture 2027-03-19 13:00-14:15',
    'Algorithms lecture 2027-03-25 09:00-10:15',
  ]);
  assert.deepEqual(occ.filter((o) => o.title === 'Lab section').map(row), [
    'Lab section 2027-03-03 14:00-15:50', 'Lab section 2027-03-10 14:00-15:50',
    'Lab section 2027-03-17 14:00-15:50', 'Lab section 2027-03-24 14:00-15:50',
  ]);
  const brk = doc.events.find((e) => e.title === 'Spring break');
  assert.deepEqual([brk.start, brk.end], ['2027-03-15', '2027-03-19']);
  // And the planner's own export of it round-trips to the same calendar.
  assert.deepEqual(rendered(roundTrip(doc).back), rendered(doc));
});

test('COUNT import does bounded work: hundreds of long COUNT rules no longer freeze parseICS', () => {
  const body = [];
  for (let i = 0; i < 200; i += 1) {
    body.push('BEGIN:VEVENT', `UID:cd${i}`, `SUMMARY:Daily ${i}`, 'DTSTART;VALUE=DATE:20270101', 'RRULE:FREQ=DAILY;INTERVAL=30;COUNT=3660', 'END:VEVENT');
    body.push('BEGIN:VEVENT', `UID:cw${i}`, `SUMMARY:Weekly ${i}`, 'DTSTART;VALUE=DATE:20270104', 'RRULE:FREQ=WEEKLY;INTERVAL=30;BYDAY=MO,TH;COUNT=3660', 'END:VEVENT');
  }
  const t0 = performance.now();
  const p = parseICS(CAL(body.join('\r\n')));
  const ms = performance.now() - t0;
  // The review repro (200 of the daily rules) took ~29 s; bounded, all 400 take a few ms.
  assert.ok(ms < 3000, `parseICS took ${ms.toFixed(0)} ms`);
  assert.equal(p.events.length, 400);
  for (const e of p.events) {
    assert.ok(e.recurrence, `${e.title} keeps its rule`);
    assert.equal(e.recurrence.count, 3660, `${e.title}: the literal count survives`);
    assert.equal(e.recurrence.interval, 30, `${e.title}: the literal interval survives`);
    assert.equal(e.recurrence.until, undefined, `${e.title}: no end date is manufactured`);
    if (e.title.startsWith('Daily')) {
      assert.equal(e.recurrence.freq, 'daily', `${e.title}: freq`);
    } else {
      assert.equal(e.recurrence.freq, 'weekly', `${e.title}: freq`);
      assert.deepEqual(e.recurrence.byDay, ['MO', 'TH'], `${e.title}: byDay`);
    }
  }
  assert.ok(!codes(p.issues).includes('ics_until_clamped'), 'nothing is clamped any more');
});

test('a far COUNT is stored literally — no clamp; COUNT together with UNTIL is rejected', () => {
  const one = (rule) => parseICS(CAL(['BEGIN:VEVENT', 'UID:cc', 'SUMMARY:x', 'DTSTART:20270301T100000Z', 'DTEND:20270301T110000Z', `RRULE:${rule}`, 'END:VEVENT'].join('\r\n')));
  const far = one('FREQ=DAILY;COUNT=1000');
  assert.equal(far.events[0].recurrence.count, 1000, 'the literal count survives');
  assert.equal(far.events[0].recurrence.until, undefined, 'no until is manufactured');
  assert.ok(!codes(far.issues).includes('ics_until_clamped'), 'no clamp report');
  const weekly = one('FREQ=WEEKLY;BYDAY=MO;COUNT=3000');
  assert.equal(weekly.events[0].recurrence.count, 3000, 'the literal count survives');
  assert.equal(weekly.events[0].recurrence.until, undefined, 'no until is manufactured');
  assert.ok(!codes(weekly.issues).includes('ics_until_clamped'), 'no clamp report');
  // The old planner-limit edge no longer exists: 821 daily occurrences are just a literal count.
  const edge = one('FREQ=DAILY;COUNT=821');
  assert.equal(edge.events[0].recurrence.count, 821);
  assert.equal(edge.events[0].recurrence.until, undefined);
  assert.ok(!codes(edge.issues).includes('ics_until_clamped'));
  // COUNT and UNTIL together are a wire conflict: rejected, the event kept as a one-off.
  const cut = one('FREQ=DAILY;COUNT=3000;UNTIL=20270320T100000Z');
  assert.equal(cut.events.length, 1, 'the event survives as a one-off');
  assert.ok(!cut.events[0].recurrence, 'no rule — and no earlier-cutoff merge');
  const issue = cut.issues.find((i) => i.code === 'ics_unsupported_rrule');
  assert.ok(issue, 'the conflict is explicitly rejected');
  assert.match(issue.message, /not both/i);
  assert.match(issue.message, /number of times or on a date/i, 'the reason names both ends of the conflict');
});

test('a literal COUNT yields exactly COUNT occurrences in the planner\'s own expansion', () => {
  // The expected last dates are hand-authored (Monday-week phasing, DTSTART as occurrence 1),
  // independently of the compiler, the exporter and the app.
  const cases = [
    ['DTSTART;TZID=America/New_York:20270302T090000', 'FREQ=DAILY;COUNT=10', '2027-03-11'],
    ['DTSTART;TZID=America/New_York:20270302T090000', 'FREQ=DAILY;INTERVAL=3;COUNT=12', '2027-04-04'],
    ['DTSTART;TZID=America/New_York:20270302T090000', 'FREQ=WEEKLY;BYDAY=TU,TH;COUNT=9', '2027-03-30'],
    ['DTSTART;TZID=America/New_York:20270302T090000', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,FR;COUNT=7', '2027-04-13'],
    ['DTSTART;TZID=America/New_York:20270307T090000', 'FREQ=WEEKLY;INTERVAL=3;BYDAY=SU,MO;COUNT=8', '2027-05-24'],
    ['DTSTART;VALUE=DATE:20270301', 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=20', '2027-04-14'],
    ['DTSTART;VALUE=DATE:20270301', 'FREQ=DAILY;INTERVAL=7;COUNT=6', '2027-04-05'],
  ];
  for (const [dtstart, rule, lastDate] of cases) {
    const p = parseICS(CAL(['BEGIN:VEVENT', 'UID:oc', 'SUMMARY:Counted', dtstart, 'RRULE:' + rule, 'END:VEVENT'].join('\r\n')), { defaultZone: NY });
    const doc = normalize(importInto(nyDoc(), p).doc, [], { zone: NY });
    const rec = doc.events[0].recurrence;
    assert.equal(rec.count, Number(/COUNT=(\d+)/.exec(rule)[1]), `${rule}: the stored count is the source count`);
    assert.equal(rec.until, undefined, `${rule}: no until is manufactured`);
    const occ = buildModel(doc, { start: '2027-02-01', endExclusive: '2027-12-31' }, { zone: NY }).occurrences;
    assert.equal(occ.length, Number(/COUNT=(\d+)/.exec(rule)[1]), `${rule}: occurrence count`);
    assert.equal(occ[occ.length - 1].start.date, lastDate, `${rule}: the last occurrence is the hand-computed date`);
  }
});

// ---------------------------------------------------------------- planner limits on import
//
// The adversarial review found that importInto ignored LIMITS.maxItems and
// LIMITS.maxSerializedBytes: a file could push the planner past the very limits the sheet save
// path (mutate.js) refuses at, with no feedback at all. An import now stops adding where a
// sheet save would be refused — and, like every other import rule, never removes what is there.

const utf8 = (text) => new TextEncoder().encode(text).length;

/** Raw stored-shape events, minimal but valid: the fixture size is the point, not the content. */
function fillerEvents(n, offset = 0) {
  return Array.from({ length: n }, (_, i) => ({
    id: `e_fill_${offset + i}`,
    title: 'Filler',
    start: '2027-01-01T08:00:00Z',
    end: '2027-01-01T09:00:00Z',
    allDay: false,
    zone: 'UTC',
  }));
}

function plainDoc(events = []) {
  const doc = baseDoc();
  doc.events = events;
  return doc;
}

const plainEventsFile = (n, offset = 0) => CAL(Array.from({ length: n }, (_, i) => [
  'BEGIN:VEVENT',
  `UID:limit-${offset + i}`,
  `SUMMARY:Limit event ${offset + i}`,
  `DTSTART:202702${String((i % 28) + 1).padStart(2, '0')}T090000Z`,
  `DTEND:202702${String((i % 28) + 1).padStart(2, '0')}T100000Z`,
  'END:VEVENT',
].join('\r\n')).join('\r\n'));

test('a full planner refuses an import outright, in the sheet\'s own words, and loses nothing', () => {
  const doc = plainDoc(fillerEvents(LIMITS.maxItems));
  const plan = importInto(doc, parseICS(plainEventsFile(20), { defaultZone: 'UTC' }), {});

  assert.equal(plan.added.events.length, 0, 'nothing is added to a full planner');
  assert.equal(plan.doc.events.length, LIMITS.maxItems, 'every existing item is untouched');
  const limit = plan.issues.find((i) => i.code === 'limit_exceeded');
  assert.ok(limit, 'the refusal is reported on the plan');
  assert.equal(limit.level, 'issue', 'and at issue level, so the preview highlights it');
  assert.equal(limit.message, MESSAGES.itemLimit(LIMITS.maxItems), 'the exact wording the sheet uses');
  assert.ok(!codes(plan.issues).includes('ics_empty_import'), 'the limit report replaces the empty-import notice');
  // Non-destructive: the plan still normalizes, keeps every item, and only soft-notices.
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC' });
  assert.equal(normalized.events.length, LIMITS.maxItems, 'normalize keeps all of them (§3.5 warn, never drop)');
});

test('a partial import fills the planner to exactly its item limit and reports the rest', () => {
  const maxItems = 5000;
  const doc = plainDoc(fillerEvents(maxItems - 10));
  const plan = importInto(doc, parseICS(plainEventsFile(25), { defaultZone: 'UTC' }), { maxItems });

  assert.equal(plan.added.events.length, 10, 'only the room that existed is used');
  assert.equal(plan.doc.events.length, maxItems, 'the plan lands exactly on the limit, never past it');
  assert.equal(plan.doc.events[0].id, 'e_fill_0', 'the pre-existing items keep their place');
  const limit = plan.issues.find((i) => i.code === 'limit_exceeded');
  assert.ok(limit, 'the overflow is reported');
  assert.match(limit.message, /item limit \(5000 items\)/);
  assert.match(limit.message, /15 more items/, 'the count of what did NOT get in is exact');
  assert.equal(limit.blocked, 15);
  assert.equal(limit.limit, maxItems);
  // Idempotence: importing the same file again finds its first ten already present and the
  // rest still blocked — it never doubles in.
  const again = importInto(structuredClone(plan.doc), parseICS(plainEventsFile(25), { defaultZone: 'UTC' }), { maxItems });
  assert.equal(again.added.events.length, 0);
  assert.equal(again.doc.events.length, maxItems);
});

test('duplicates are skipped before the limit: they never consume room or trigger the report', () => {
  // A full planner whose file is ENTIRELY duplicates: the plan says "already present", not "full".
  const dup = fillerEvents(1)[0];
  const doc = plainDoc([dup, ...fillerEvents(LIMITS.maxItems - 1, 100)]);
  const file = CAL(['BEGIN:VEVENT', 'UID:dup-1', 'SUMMARY:Filler', 'DTSTART:20270101T080000Z', 'DTEND:20270101T090000Z', 'END:VEVENT'].join('\r\n'));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), {});
  assert.equal(plan.added.events.length, 0);
  assert.equal(plan.skipped.length, 1, 'the duplicate is skipped as a duplicate');
  assert.ok(!codes(plan.issues).includes('limit_exceeded'), 'and the planner is not called full for it');
});

test('the size limit stops the import where a sheet save would be refused', () => {
  // A planner already near a 1.5 MB cap (descriptions are the cheap way), plus a file that
  // would carry it well past — mutate.js refuses that save; the import must not sneak past it.
  // The component always hands importInto its NORMALIZED document; the fixture does the same so
  // the byte baseline is the canonical one.
  const cap = 1_500_000;
  const doc = normalize(plainDoc(Array.from({ length: 620 }, (_, i) => ({
    ...fillerEvents(1, i)[0],
    id: `e_pad_${i}`,
    title: `Padded ${i}`,
    description: 'x'.repeat(2000),
  }))), [], { zone: 'UTC', maxSerializedBytes: cap });
  const before = utf8(serialize(doc));
  assert.ok(before < cap, `the fixture starts under the cap (${before} B)`);

  const file = CAL(Array.from({ length: 40 }, (_, i) => [
    'BEGIN:VEVENT',
    `UID:size-${i}`,
    `SUMMARY:Size event ${i}`,
    `DESCRIPTION:${'y'.repeat(2000)}`,
    `DTSTART:202702${String((i % 28) + 1).padStart(2, '0')}T090000Z`,
    `DTEND:202702${String((i % 28) + 1).padStart(2, '0')}T100000Z`,
    'END:VEVENT',
  ].join('\r\n')).join('\r\n'));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), { maxSerializedBytes: cap });

  assert.ok(plan.added.events.length > 0, 'the room that existed is still used');
  assert.ok(plan.added.events.length < 40, 'but not the whole file');
  assert.ok(!documentTooLarge(plan.doc, cap), 'the plan itself is under the cap — documentTooLarge agrees');
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC', maxSerializedBytes: cap });
  assert.ok(utf8(serialize(normalized)) <= cap,
    'and so is the canonical POST-normalize text, not just the raw plan');
  const size = plan.issues.find((i) => i.code === 'document_size');
  assert.ok(size, 'the stop is reported');
  assert.match(size.message, /size limit \(1500000 bytes\)/);
  assert.match(size.message, /not imported/, 'what stayed out is said plainly');
  assert.equal(size.limit, cap);
  assert.equal(normalized.events.length, doc.events.length + plan.added.events.length, 'nothing existing was trimmed');
});

test('an already-oversized planner gains nothing and loses nothing (non-destructive load preserved)', () => {
  // §3.5: an oversized document still LOADS with every item kept. The import half of that rule:
  // it adds nothing (a sheet save is refused there too) and trims nothing.
  const doc = plainDoc(fillerEvents(LIMITS.maxItems + 10));
  const plan = importInto(doc, parseICS(plainEventsFile(5), { defaultZone: 'UTC' }), {});
  assert.equal(plan.added.events.length, 0, 'a full/oversized planner receives nothing new');
  assert.equal(plan.doc.events.length, LIMITS.maxItems + 10, 'and keeps every item it has');
  assert.ok(plan.issues.some((i) => i.code === 'limit_exceeded' || i.code === 'document_size'),
    'the reason is reported');
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC' });
  assert.equal(normalized.events.length, LIMITS.maxItems + 10, 'normalize still keeps them all');
});

test('an import that fits leaves the plan byte-identical to before the limits existed', () => {
  // Regression guard for the fix itself: small imports are unaffected — no issue, no skip.
  const doc = plainDoc(fillerEvents(3));
  const plan = importInto(doc, parseICS(plainEventsFile(4, 50), { defaultZone: 'UTC' }), {});
  assert.equal(plan.added.events.length, 4);
  assert.ok(!plan.issues.some((i) => i.code === 'limit_exceeded' || i.code === 'document_size'),
    'no limit noise on a small import');
  assert.equal(plan.skipped.length, 0);
});

test('the size guard holds for TASKS too, whose canonical text grows more per item', () => {
  // A parsed VTODO normalizes ~115 B larger than its raw form (canonical defaults plus a widened
  // due) — more than the old per-item reserve. Near the cap, an all-task import must still leave
  // the POST-normalize text under maxSerializedBytes.
  const cap = 1_500_000;
  const doc = normalize(plainDoc(Array.from({ length: 620 }, (_, i) => ({
    ...fillerEvents(1, i)[0],
    id: `e_pad_${i}`,
    title: `Padded ${i}`,
    description: 'x'.repeat(2000),
  }))), [], { zone: 'UTC', maxSerializedBytes: cap });

  const file = CAL(Array.from({ length: 40 }, (_, i) => [
    'BEGIN:VTODO',
    `UID:task-size-${i}`,
    `SUMMARY:Task ${i}`,
    `DESCRIPTION:${'y'.repeat(2000)}`,
    `DUE:202702${String((i % 28) + 1).padStart(2, '0')}T170000`,
    'END:VTODO',
  ].join('\r\n')).join('\r\n'));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), { maxSerializedBytes: cap });

  assert.ok(plan.added.tasks.length > 0, 'the room that existed is used');
  assert.ok(plan.added.tasks.length < 40, 'the rest is stopped at the cap');
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC', maxSerializedBytes: cap });
  assert.ok(utf8(serialize(normalized)) <= cap,
    'the canonical POST-normalize text stays under the cap for tasks as well');
  assert.equal(normalized.events.length, doc.events.length, 'no pre-existing item was touched');
  assert.ok(plan.issues.some((i) => i.code === 'document_size'), 'the stop is reported');
});

test('exceptions cannot push a cap-trimmed import over the limit (the post-attach exact check)', () => {
  // The first exact check runs BEFORE exceptions attach; override/exdate text added afterwards
  // could push a document trimmed right at the cap over it. The guard re-checks after attaching
  // and drops the LAST added series (its exceptions go with it, reported — never silently kept).
  //
  // Calibrated setup: a base planner padded so the remaining room fits the SERIES but not the
  // series PLUS its ~4 KB exception.
  const cap = 1_500_000;

  const seriesLines = [
    'BEGIN:VEVENT', 'UID:capex', 'SUMMARY:CapEx', `DESCRIPTION:${'s'.repeat(1800)}`,
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270310T000000Z', 'END:VEVENT',
  ];
  const exceptionLines = [
    'BEGIN:VEVENT', 'UID:capex', 'SUMMARY:CapEx', `DESCRIPTION:${'e'.repeat(3900)}`,
    'RECURRENCE-ID:20270302T090000Z',
    'DTSTART:20270302T090000Z', 'DTEND:20270302T100000Z', 'END:VEVENT',
  ];

  // Probe sizes: S = the series alone, E = the exception's attached text (measured, not guessed).
  const empty = normalize(baseDoc(), [], { zone: 'UTC' });
  const emptyBytes = utf8(serialize(empty));
  const probeA = importInto(empty, parseICS(CAL(seriesLines.join('\r\n')), { defaultZone: 'UTC' }), {});
  const probeB = importInto(empty, parseICS(CAL([...seriesLines, ...exceptionLines].join('\r\n')), { defaultZone: 'UTC' }), {});
  const sExact = utf8(serialize(probeA.doc)) - emptyBytes;
  const eText = utf8(serialize(probeB.doc)) - utf8(serialize(probeA.doc));
  assert.equal(probeB.added.events.length, 1, 'the probe series imports');
  assert.ok(eText > 256, `the exception adds real text (${eText} B) — past the per-item reserve`);

  // Room target: the series fits (with the 256 B normalize reserve) but the exception will not.
  const targetRoom = sExact + 3000;
  assert.ok(targetRoom < sExact + eText, 'the premise: series fits, series+exception does not');

  // Pad a base planner to exactly cap - targetRoom bytes. Each filler event carries a 3999-char
  // ASCII description plus its own serialization overhead, so the last event's description is
  // calibrated by a short converging loop (1 char = 1 byte; one filler ≈ 4.2 KB).
  const padBase = normalize(baseDoc(), [], { zone: 'UTC' });
  const fillerEvent = (id, len) => ({
    id, title: 'P', description: 'x'.repeat(len),
    start: '2027-01-01T08:00:00Z', end: '2027-01-01T09:00:00Z', allDay: false, zone: 'UTC',
  });
  const target = cap - targetRoom;
  const setFillers = (n, lastLen) => {
    padBase.events = [
      ...Array.from({ length: n - 1 }, (_, j) => fillerEvent(`e_p${j}`, 3999)),
      fillerEvent('e_last', lastLen),
    ];
    // The component always hands importInto its NORMALIZED document; calibrate against that same
    // canonical text (normalize adds ~90 B of defaults per item — irrelevant at 350 fillers only
    // if it is inside the measurement).
    padBase.events = normalize(padBase, [], { zone: 'UTC' }).events;
    return utf8(serialize(padBase));
  };
  // Two measured points give the per-filler cost; serialized size is exactly linear in the last
  // description's length, so one solve lands the target — n only moves when the solve is out of
  // the 1..3999 range (id-length kinks make the two-point estimate off by a filler at most).
  const b2 = setFillers(2, 1500);
  const perFiller = setFillers(3, 1500) - b2;
  let n = Math.max(2, 2 + Math.floor((target - b2) / perFiller));
  let lastLen = 1;
  for (let i = 0; i < 8; i += 1) {
    const atRef = setFillers(n, 1500);
    const solved = target - (atRef - 1500);
    if (solved >= 1 && solved <= 3999) { lastLen = solved; break; }
    n = Math.max(2, n + (solved > 3999 ? 1 : -1));
  }
  const baseBytes = setFillers(n, lastLen);
  assert.equal(baseBytes, target, `calibrated to the byte (${baseBytes} vs ${target})`);

  const plan = importInto(padBase, parseICS(CAL([...seriesLines, ...exceptionLines].join('\r\n')), { defaultZone: 'UTC' }), { maxSerializedBytes: cap });

  assert.equal(plan.added.events.length, 0, 'the series is dropped rather than over-running with its exception');
  assert.equal(plan.doc.events.length, padBase.events.length, 'and nothing pre-existing is touched');
  const size = plan.issues.find((i) => i.code === 'document_size');
  assert.ok(size, 'the stop is reported');
  // The exception HAD attached (that is what pushed the doc over), but the re-check dropped the
  // series it belonged to — so the accurate surviving count is 0, not 1.
  assert.equal(size.exceptionsAttached, 0, 'the count reflects what SURVIVED the re-check');
  assert.equal(size.exceptionsDropped, 1, 'and the exception that went with the trimmed series is accounted for');
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC' });
  assert.ok(utf8(serialize(normalized)) <= cap, 'the canonical text stays under the cap');
});

// ---------------------------------------------------------------- review round 2: categories vs the limits
//
// Pantera's review: categories were added BEFORE the item loop with no byte gate (a category-heavy
// file could carry plan.doc past the cap and the public seam would commit it), a full planner
// blocked categories SILENTLY (no issue at all), and categories added for limit-blocked items
// were left ORPHANED in the planner.

const catFileEvent = (i, name, extra = []) => [
  'BEGIN:VEVENT', `UID:cat-${i}`, `SUMMARY:Cat event ${i}`, `CATEGORIES:${name}`, ...extra,
  `DTSTART:202702${String((i % 28) + 1).padStart(2, '0')}T090000Z`,
  `DTEND:202702${String((i % 28) + 1).padStart(2, '0')}T100000Z`, 'END:VEVENT',
].join('\r\n');

/** A planner ~1.44 MB full: real headroom, small enough that category-heavy files hit the cap. */
function nearCapDoc() {
  return normalize(plainDoc(Array.from({ length: 620 }, (_, i) => ({
    ...fillerEvents(1, i)[0],
    id: `e_pad_${i}`,
    title: `Padded ${i}`,
    description: 'x'.repeat(2000),
  }))), [], { zone: 'UTC' });
}

test('a category-heavy import stops at the byte cap and leaves no orphan categories behind', () => {
  const cap = 1_500_000;
  const doc = nearCapDoc();
  const headroom = cap - utf8(serialize(doc));
  assert.ok(headroom > 0 && headroom < 100_000, `fixture has real but finite headroom (${headroom} B)`);

  // 200 fresh categories, one per event: far more than the headroom can carry.
  const file = CAL(Array.from({ length: 200 }, (_, i) => catFileEvent(i, `Cat-${i}-${'n'.repeat(40)}`)).join('\r\n'));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), { maxSerializedBytes: cap });

  // 1. The cap is never exceeded — raw plan and post-normalize canonical text.
  assert.ok(utf8(serialize(plan.doc)) <= cap,
    'plan.doc itself stays under the cap (the review committed an over-cap doc through the seam)');
  assert.ok(!documentTooLarge(plan.doc, cap), 'and documentTooLarge agrees');
  const normalized = normalize(structuredClone(plan.doc), [], { zone: 'UTC', maxSerializedBytes: cap });
  assert.ok(utf8(serialize(normalized)) <= cap, 'post-normalize too');

  // 2. No orphans: every category THIS call added is referenced by an added item that survived.
  const referenced = new Set();
  for (const e of plan.doc.events) if (e.categoryId) referenced.add(e.categoryId);
  for (const t of plan.doc.tasks) if (t.categoryId) referenced.add(t.categoryId);
  for (const id of plan.added.categories) {
    assert.ok(referenced.has(id), `added category ${id} colours a surviving added item`);
  }

  // 3. Partial, never all-or-nothing: the headroom that existed is used, the rest is reported.
  assert.ok(plan.added.categories.length > 0, 'some categories fit');
  assert.ok(plan.added.categories.length < 200, 'and not all of them');
  assert.equal(plan.doc.events.length, doc.events.length + plan.added.events.length, 'items line up with the room used');
  assert.equal(plan.doc.events[0].id, doc.events[0].id, 'pre-existing items are untouched');
  const issue = plan.issues.find((i) => i.code === 'document_size');
  assert.ok(issue, 'the stop is reported');
  assert.ok((issue.blockedCategories ?? 0) + (issue.droppedUnusedCategories ?? 0) > 0,
    'the categories kept out are counted on the report');
});

test('a full planner reports the categories it kept out instead of failing silently', () => {
  const maxItems = 5000;
  const doc = plainDoc(fillerEvents(maxItems));
  // A DUPLICATE event carrying a brand-new category name: the item is skipped, the category is
  // the only thing the file could add — and the review found it blocked with issues === [].
  const file = CAL([
    'BEGIN:VEVENT', 'UID:e_fill_0', 'SUMMARY:Filler', 'CATEGORIES:Brand-New-Category',
    'DTSTART:20270101T080000Z', 'DTEND:20270101T090000Z', 'END:VEVENT',
  ].join('\r\n'));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), { maxItems });

  assert.equal(plan.skipped.length, 1, 'the duplicate is still skipped as a duplicate');
  assert.deepEqual(plan.added.categories, [], 'the category did not get in');
  const issue = plan.issues.find((i) => i.code === 'limit_exceeded');
  assert.ok(issue, 'but the block is REPORTED, not silent');
  assert.match(issue.message, /planner is full \(5000 items\)/);
  assert.equal(issue.blockedCategories, 1, 'the category is counted on the report');
  assert.equal(serialize(plan.doc), serialize(doc), 'the document is byte-identical');
});

test('a category whose item is limit-blocked is dropped, not orphaned — existing data untouched', () => {
  const doc = nearCapDoc();
  // One event with an enormous description: the category fits, the event cannot.
  const file = CAL(catFileEvent(0, 'Orphan-Hunter', [`DESCRIPTION:${'z'.repeat(60_000)}`]));
  const plan = importInto(doc, parseICS(file, { defaultZone: 'UTC' }), { maxSerializedBytes: 1_500_000 });

  assert.equal(plan.added.events.length, 0, 'the huge event is blocked');
  assert.deepEqual(plan.added.categories, [], 'its category is dropped with it, not left orphaned');
  const before = new Set(doc.categories.map((c) => `${c.id}:${c.name}`));
  assert.equal(plan.doc.categories.length, doc.categories.length, 'the category list is unchanged');
  for (const c of plan.doc.categories) {
    assert.ok(before.has(`${c.id}:${c.name}`), 'nothing was added and nothing pre-existing moved');
  }
  assert.equal(plan.doc.events.length, doc.events.length, 'and no item was touched');
  const issue = plan.issues.find((i) => i.code === 'document_size');
  assert.ok(issue, 'the stop is reported');
  assert.ok((issue.droppedUnusedCategories ?? 0) + (issue.blockedCategories ?? 0) >= 1,
    'the dropped-or-blocked category is counted');
});

});

describe("ics-ui", async () => {
/**
 * ics-ui.test.js — the user-facing ICS import/export integration (index.js dialog, render.js
 * toolbar button, the importIcs/exportIcs host seams).
 *
 * What these pin down, beyond ics.test.js which owns the parser itself:
 *   * the toolbar button opens a real modal dialog: labelled, focus moves in, Escape and the
 *     close button close it, focus returns to the opener;
 *   * preview happens BEFORE anything is committed — planning never touches the document and
 *     never fires onCommit;
 *   * committing an import is ADDITIVE and goes through the ordinary commit path: existing items
 *     survive, a second identical import adds nothing and commits nothing (no silent duplicates);
 *   * read-only calendars keep export and preview but cannot commit;
 *   * export never fails silently: with no Blob download available (any headless environment)
 *     the full .ics text is handed over in the dialog's fallback textarea.
 */

globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

const mounted = [];
afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already gone */ }
  }
});

/** One timed VEVENT plus one task, both with stable UIDs. */
const SAMPLE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//ics-ui-test//EN',
  'BEGIN:VEVENT',
  'UID:ui-event-1@example.test',
  'SUMMARY:Imported seminar',
  'DTSTART:20270302T090000Z',
  'DTEND:20270302T100000Z',
  'END:VEVENT',
  'BEGIN:VTODO',
  'UID:ui-task-1@example.test',
  'SUMMARY:Imported task',
  'DUE:20270303',
  'END:VTODO',
  'END:VCALENDAR',
].join('\r\n');

const baseDoc = () => docWithLocal({
  events: [{ id: 'evt-1', title: 'Seminar', start: '2027-02-16T09:00', end: '2027-02-16T10:00' }],
  tasks: [{ id: 'task-1', title: 'Existing chore', dueDate: '2027-02-17' }],
});

function mount(overrides = {}) {
  const host = fakeDocument.createElement('div');
  const commits = [];
  const cal = createCalendar(host, {
    data: baseDoc(),
    zone: 'America/New_York',
    date: '2027-02-16',
    onCommit: (payload) => { commits.push(payload.doc); },
    ...overrides,
  });
  mounted.push(cal);
  return { host, cal, commits };
}

const icsBtn = (host) => findOne(host, 'ntcal-ics-btn');
const layer = (host) => findOne(host, 'ntcal-ics-layer');
const dialog = (host) => findOne(host, 'ntcal-ics-dialog');
const isOpen = (host) => layer(host) && !('hidden' in layer(host).attributes);

// --- the dialog: open, close, focus -----------------------------------------

test('the toolbar ICS button opens a labelled modal dialog and moves focus inside', () => {
  const { host, cal } = mount();
  const btn = icsBtn(host);
  assert.ok(btn, 'the toolbar offers the ICS button');
  btn.focus();
  btn.click();

  assert.ok(isOpen(host), 'the layer is shown');
  const dlg = dialog(host);
  assert.equal(dlg.getAttribute('role'), 'dialog');
  assert.equal(dlg.getAttribute('aria-modal'), 'true');
  const titleId = dlg.getAttribute('aria-labelledby');
  assert.ok(titleId, 'the dialog is labelled by its heading');
  const heading = findOne(host, 'ntcal-ics-title');
  assert.equal(heading.id ?? heading.getAttribute('id'), titleId);

  cal.openIcsDialog(); // idempotent: a second open is a no-op, not a second layer
  assert.equal(findAll(host, 'ntcal-ics-layer').length, 1);
});

test('Escape and the close button close the dialog and restore focus', () => {
  const { host } = mount();
  const btn = icsBtn(host);
  btn.focus();
  btn.click();
  assert.ok(isOpen(host));

  dialog(host).keydown('Escape');
  assert.ok(!isOpen(host), 'Escape closes the dialog');
  assert.equal(fakeDocument.activeElement, btn, 'focus returns to the opener');

  btn.click();
  findOne(host, 'ntcal-ics-close').click();
  assert.ok(!isOpen(host), 'the × button closes the dialog');
  assert.equal(fakeDocument.activeElement, btn);
});

// --- preview before commit ---------------------------------------------------

test('importIcs previews without committing: the document and host are untouched', () => {
  const { cal, commits } = mount();
  const plan = cal.importIcs(SAMPLE); // no opts.commit

  assert.ok(plan, 'the text parsed and planned');
  assert.equal(plan.added.events.length, 1);
  assert.equal(plan.added.tasks.length, 1);

  return new Promise((resolve) => setTimeout(() => {
    assert.equal(commits.length, 0, 'planning alone never fires onCommit');
    resolve();
  }, 0));
});

test('committing an import is additive: existing items survive, one commit fires', async () => {
  const { cal, commits } = mount();
  const plan = cal.importIcs(SAMPLE, { commit: true });
  assert.equal(plan.added.events.length + plan.added.tasks.length, 2);

  await new Promise((resolve) => setTimeout(resolve, 0)); // scheduleCommit is a microtask
  assert.equal(commits.length, 1, 'exactly one onCommit');

  const { parseDocument } = await import('../../src/calloy/doc.js');
  const committed = parseDocument(commits[0]);
  const titles = committed.events.map((e) => e.title);
  assert.ok(titles.includes('Seminar'), 'the pre-existing event survives');
  assert.ok(titles.includes('Imported seminar'), 'the imported event was added');
  assert.ok(committed.tasks.map((t) => t.title).includes('Existing chore'));
});

test('re-importing the same file adds nothing and commits nothing (no silent duplicates)', async () => {
  const { cal, commits } = mount();
  cal.importIcs(SAMPLE, { commit: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const afterFirst = commits.length;

  const again = cal.importIcs(SAMPLE, { commit: true });
  assert.equal(again.added.events.length + again.added.tasks.length, 0, 'both items are already present');
  assert.ok(again.skipped.length >= 1, 'the duplicates are reported as skipped, not swallowed');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(commits.length, afterFirst, 'no second commit for an empty import');
});

test('unparseable text returns null instead of throwing into the host', () => {
  const { cal } = mount();
  assert.equal(cal.importIcs('this is not a calendar'), null);
});

// --- export ------------------------------------------------------------------

test('exportIcs serializes the current document with warnings surfaced', () => {
  const { cal } = mount();
  const { text, warnings } = cal.exportIcs();
  assert.ok(text.includes('BEGIN:VCALENDAR'));
  assert.ok(text.includes('Seminar'));
  assert.ok(Array.isArray(warnings), 'serializer warnings are an array, possibly empty');
});

test('with no download possible, the dialog hands over the full .ics text in the fallback', () => {
  // Simulate an environment without object-URL downloads (older browsers, some embedders):
  // downloadIcs() must fall through to the textarea instead of failing silently.
  const realCreate = URL.createObjectURL;
  URL.createObjectURL = undefined;
  const { host } = mount();
  icsBtn(host).click();
  const fallback = findOne(host, 'ntcal-ics-fallback');
  assert.ok('hidden' in fallback.attributes, 'the fallback starts hidden');

  findOne(host, 'ntcal-ics-export').click();
  assert.ok(!('hidden' in fallback.attributes), 'the fallback is revealed');
  assert.ok(fallback.value.includes('BEGIN:VCALENDAR'), 'it carries the full export text');
  assert.ok(fallback.value.includes('Seminar'));
  URL.createObjectURL = realCreate;
});

// --- read-only ----------------------------------------------------------------

test('read-only: export and preview stay available, committing does not', async () => {
  const { host, cal, commits } = mount({ readOnly: true });

  const { text } = cal.exportIcs();
  assert.ok(text.includes('BEGIN:VCALENDAR'), 'export works read-only');

  const plan = cal.importIcs(SAMPLE, { commit: true });
  assert.ok(plan, 'preview/plan still runs read-only');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(commits.length, 0, 'read-only never commits an import');

  // The dialog also refuses the commit control read-only: the commit button must be hidden.
  icsBtn(host).click();
  const commitBtn = findOne(host, 'ntcal-ics-commit');
  assert.ok('hidden' in commitBtn.attributes, 'no commit control is offered read-only');
});

// --- review fixes: file-reader races, issue hygiene, stale previews ----------

/** A FileReader we drive by hand, so reads can be resolved out of order. */
const readers = [];
class StagedFileReader {
  constructor() { this.result = null; this.onload = null; this.onerror = null; readers.push(this); }
  readAsText() { /* the test resolves loads explicitly */ }
  load(result) { this.result = result; if (this.onload) this.onload(); }
  fail() { if (this.onerror) this.onerror(); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** SAMPLE plus one event carrying an RRULE, so the parser reports an unsupported-data issue. */
// An open-ended weekly rule is valid v3, so the plan-issue fixture needs a rule that is
// genuinely unsupported: MONTHLY with BYSETPOS.
const RULED = SAMPLE.replace('END:VEVENT', 'RRULE:FREQ=MONTHLY;BYSETPOS=1;BYDAY=MO\r\nEND:VEVENT');
/** A different calendar: one event, no tasks — so a preview showing "task" proves a stale read. */
const OTHER = SAMPLE
  .replace(/ui-event-1/g, 'ui-event-2')
  .replace(/BEGIN:VTODO[\s\S]*?END:VTODO\r\n/, '');

function stageReader() {
  const saved = globalThis.FileReader;
  globalThis.FileReader = StagedFileReader;
  readers.length = 0;
  return () => { globalThis.FileReader = saved; };
}

function pickFile(host, file) {
  const input = findOne(host, 'ntcal-ics-file');
  input.files = [file];
  input.dispatchEvent({ type: 'change' });
  return input;
}

test('a file read still in flight when the dialog closes never resurrects a preview', () => {
  const restore = stageReader();
  const { host } = mount();
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'a.ics' });
    findOne(host, 'ntcal-ics-close').click();
    assert.equal(readers.length, 1, 'one read was started');

    // The slow read lands only after the dialog closed... and even after it reopened.
    readers[0].load(SAMPLE);
    icsBtn(host).click();
    assert.equal(findOne(host, 'ntcal-ics-summary').textContent, '', 'the stale read populated nothing');
    assert.ok('hidden' in findOne(host, 'ntcal-ics-preview').attributes, 'no preview is shown');
    assert.ok('hidden' in findOne(host, 'ntcal-ics-commit').attributes, 'no commit control is offered');
  } finally { restore(); }
});

test('out-of-order file reads: the last selection wins, not the last reader to finish', async () => {
  const restore = stageReader();
  const { host } = mount();
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'a.ics' });
    pickFile(host, { name: 'b.ics' });
    assert.equal(readers.length, 2, 'each selection starts its own read');

    readers[1].load(OTHER); // b.ics finishes first...
    readers[0].load(SAMPLE); // ...then a.ics lands last: it must NOT overwrite b's preview
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /“b\.ics”/);
    assert.doesNotMatch(findOne(host, 'ntcal-ics-summary').textContent, /task/, 'the stale a.ics read added nothing');
  } finally { restore(); }
});

test('the file input is cleared on pick so the same file can be selected again', () => {
  const restore = stageReader();
  const { host } = mount();
  try {
    icsBtn(host).click();
    const input = pickFile(host, { name: 'same.ics' });
    assert.equal(input.value, '', 'the input is reset immediately: change never re-fires for the same file');

    // Re-selecting the same file after a close still produces a preview.
    findOne(host, 'ntcal-ics-close').click();
    icsBtn(host).click();
    pickFile(host, { name: 'same.ics' });
    readers[readers.length - 1].load(SAMPLE);
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /1 event/);
  } finally { restore(); }
});

test('a failed read never leaves a stale preview behind', () => {
  const restore = stageReader();
  const { host } = mount();
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'good.ics' });
    readers[0].load(SAMPLE);
    pickFile(host, { name: 'bad.ics' });
    readers[1].fail();
    assert.equal(findOne(host, 'ntcal-ics-summary').textContent, '', 'the failed read replaced the preview with nothing, not with the old file');
    assert.ok('hidden' in findOne(host, 'ntcal-ics-preview').attributes);
    assert.match(findOne(host, 'ntcal-ics-status').textContent, /could not be read/);
  } finally { restore(); }
});

test('choosing another file disarms the previous preview at once, whatever becomes of the new file', async () => {
  const outcomes = {
    'still being read': () => {},
    'not a calendar': () => readers.at(-1).load('this is not a calendar'),
    unreadable: () => readers.at(-1).fail(),
  };
  for (const [name, finish] of Object.entries(outcomes)) {
    const restore = stageReader();
    const { host, commits } = mount();
    try {
      icsBtn(host).click();
      pickFile(host, { name: 'good.ics' });
      readers[0].load(SAMPLE);
      const commitBtn = findOne(host, 'ntcal-ics-commit');
      assert.ok(!('hidden' in commitBtn.attributes), 'good.ics is ready to add');

      pickFile(host, { name: 'second.ics' });
      finish();
      assert.ok('hidden' in commitBtn.attributes, `${name}: Add to calendar is withdrawn`);
      assert.ok('hidden' in findOne(host, 'ntcal-ics-preview').attributes, `${name}: so is the old preview`);
      assert.doesNotMatch(findOne(host, 'ntcal-ics-status').textContent, /Preview ready/, name);
      commitBtn.click();
      await tick();
      assert.equal(commits.length, 0, `${name}: the previous file cannot be committed`);
    } finally { restore(); }
  }
});

test('a file that cannot be read at all disarms the previous preview too', async () => {
  const cannotStart = class extends StagedFileReader {
    readAsText() { throw new Error('blocked'); }
  };
  for (const [name, reader, message] of [
    ['no FileReader', undefined, /cannot read files/],
    ['readAsText throws', cannotStart, /could not be read/],
  ]) {
    const restore = stageReader();
    const { host, commits } = mount();
    try {
      icsBtn(host).click();
      pickFile(host, { name: 'good.ics' });
      readers[0].load(SAMPLE);

      globalThis.FileReader = reader;
      assert.doesNotThrow(() => pickFile(host, { name: 'second.ics' }), name);
      assert.match(findOne(host, 'ntcal-ics-status').textContent, message, name);
      const commitBtn = findOne(host, 'ntcal-ics-commit');
      assert.ok('hidden' in commitBtn.attributes, `${name}: Add to calendar is withdrawn`);
      commitBtn.click();
      await tick();
      assert.equal(commits.length, 0, `${name}: the previous file cannot be committed`);
    } finally { restore(); }
  }
});

test('readOnly importIcs({ commit: true }) reports the refusal instead of a bare plan', () => {
  const { cal } = mount({ readOnly: true });
  const result = cal.importIcs(SAMPLE, { commit: true });
  assert.ok(result, 'the plan is still returned');
  assert.equal(result.added.events.length, 1, 'the plan shows what would have been added');
  assert.equal(result.committed, false, 'and says plainly that nothing was committed');
  assert.equal(result.refusal, 'read-only');
});

test('the committed flag is true exactly when the document changed', async () => {
  const { cal, commits } = mount();
  const plan = cal.importIcs(SAMPLE, { commit: true });
  assert.equal(plan.committed, true);
  assert.equal(plan.refusal, undefined);
  await tick();
  assert.equal(commits.length, 1, 'the commit went through the ordinary path');
});

test('parser issues describe the file, never the canonical issue list — before or after Undo', async () => {
  const payloads = [];
  const { host, cal } = mount({ onCommit: (payload) => { payloads.push(payload); } });
  const plan = cal.importIcs(RULED, { commit: true });
  assert.ok(plan.issues.some((i) => i.code === 'ics_unsupported_rrule'), 'the unsupported RRULE is reported on the plan by code');
  await tick();

  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0].issues, [], 'the onCommit payload carries only this component\'s issues');
  assert.deepEqual(cal.getIssues(), [], 'getIssues() stays clean: a file-level warning is not a calendar defect');

  const undoBtn = findOne(host, 'ntcal-status-action');
  assert.equal(undoBtn.textContent, 'Undo', 'the import offers Undo like any other commit');
  undoBtn.click();
  assert.deepEqual(cal.getIssues(), [], 'and Undo leaves the canonical issue list untouched');

  // The undo really removed the imported items: planning the same file adds them again.
  const again = cal.importIcs(SAMPLE);
  assert.equal(again.added.events.length, 1, 'Undo restored the pre-import document');
});

test('a document change while the dialog stays open invalidates the commit and refreshes the preview', async () => {
  const restore = stageReader();
  const { host, cal, commits } = mount();
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'a.ics' });
    readers[0].load(SAMPLE);
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /1 event/);

    // While the dialog stays open, the host commits an import that already adds these items.
    const first = cal.importIcs(SAMPLE, { commit: true });
    assert.equal(first.committed, true);
    await tick();

    // Clicking "Add to calendar" must not apply the stale plan: it recomputes against the live
    // document, sees a different plan, and asks the user to review the refreshed preview.
    findOne(host, 'ntcal-ics-commit').click();
    await tick();
    assert.equal(commits.length, 1, 'no commit happens on top of the changed document');
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /nothing to add/, 'the refreshed preview is shown');
    assert.ok('hidden' in findOne(host, 'ntcal-ics-commit').attributes, 'and the commit control waits for a new confirmation');

    // A second identical confirmation now commits nothing either (the plan is stable at "nothing").
    assert.ok(!findOne(host, 'ntcal-ics-commit') || 'hidden' in findOne(host, 'ntcal-ics-commit').attributes);
  } finally { restore(); }
});
// --- planner limits: the import stops where a sheet save would be refused ------------

/** A planner AT its item limit: 5000 minimal stored events (LIMITS.maxItems). */
function fullPlannerDoc() {
  return docWith({
    events: Array.from({ length: 5000 }, (_, i) => ({
      id: `e_full_${i}`,
      title: 'Full',
      start: '2027-02-16T14:00:00Z',
      end: '2027-02-16T15:00:00Z',
      zone: 'America/New_York',
      allDay: false,
    })),
  });
}

test('a full planner: importIcs reports the limit, commits nothing, and changes nothing', async () => {
  const { cal, commits } = mount({ data: fullPlannerDoc(), maxItems: 5000 });
  const plan = cal.importIcs(SAMPLE, { commit: true });
  assert.ok(plan, 'the plan is still returned');
  assert.equal(plan.added.events.length + plan.added.tasks.length, 0, 'nothing is added');
  assert.ok(plan.issues.some((i) => i.code === 'limit_exceeded' && /planner is full \(5000 items\)/.test(i.message)),
    "the refusal carries the sheet's own wording on the plan");
  assert.equal(plan.committed, false, 'and nothing was committed');
  await tick();
  assert.equal(commits.length, 0, 'onCommit never fires');
  const { text } = cal.exportIcs();
  assert.ok(!text.includes('Imported seminar'), 'the document is untouched');
});

test('a limit-blocked preview says so instead of "already in this calendar", and offers no commit', () => {
  const restore = stageReader();
  const { host, cal } = mount({ data: fullPlannerDoc(), maxItems: 5000 });
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'full.ics' });
    readers[0].load(SAMPLE);
    const summary = findOne(host, 'ntcal-ics-summary').textContent;
    assert.match(summary, /limits/, 'the summary names the real reason');
    assert.doesNotMatch(summary, /already in this calendar/);
    const list = findOne(host, 'ntcal-ics-issues');
    assert.match(list.textContent, /planner is full \(5000 items\)/, 'the limit report is in the preview list');
    assert.ok('hidden' in findOne(host, 'ntcal-ics-commit').attributes, 'with nothing to add, no commit is offered');
  } finally { restore(); }
});

test('a swapped same-titled duplicate forces a refreshed preview, never a stale commit', async () => {
  // Regression for icsPlanSignature reading .uid/.title off the ASSIGNED-ID STRINGS in
  // plan.added: the events/tasks part of the signature collapsed to "|" x count, so a document
  // change that swapped WHICH of two same-titled file events were duplicates compared "equal"
  // and the confirm committed a plan the preview never showed.
  const two = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//sig-test//EN',
    'BEGIN:VEVENT', 'UID:a@example.test', 'SUMMARY:Sync',
    'DTSTART:20270302T090000Z', 'DTEND:20270302T100000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:b@example.test', 'SUMMARY:Sync',
    'DTSTART:20270303T090000Z', 'DTEND:20270303T100000Z', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const dupOf = (day) => ({
    id: `e_dup_${day}`, title: 'Sync',
    start: `2027-03-0${day}T09:00:00Z`, end: `2027-03-0${day}T10:00:00Z`,
    zone: 'UTC', allDay: false,
  });
  const docWithDup = (day) => docWith({ events: [dupOf(day)] });

  const restore = stageReader();
  const { host, cal, commits } = mount({ data: docWithDup(2) }); // starts holding a duplicate of A
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'two.ics' });
    readers[readers.length - 1].load(two);
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /adds 1 event/,
      'the preview promises exactly one of the two Sync events');

    // The host swaps the document while the dialog stays open: now the OTHER Sync event is the
    // duplicate. Counts and skipped titles are identical — only the item IDENTITY changed.
    cal.setDocument(docWithDup(3));

    findOne(host, 'ntcal-ics-commit').click();
    await tick();
    assert.equal(commits.length, 0, 'the stale plan is never committed');
    assert.match(findOne(host, 'ntcal-ics-status').textContent, /changed since the preview/,
      'the user is told to review the refreshed plan');

    // The refreshed preview is the current plan; confirming AGAIN (document stable) commits it —
    // the signature must not be over-cautious about a plan that did not change.
    findOne(host, 'ntcal-ics-commit').click();
    await tick();
    assert.equal(commits.length, 1, 'the refreshed plan commits once confirmed');
    const committed = JSON.parse(commits[0]).events;
    assert.ok(committed.some((e) => e.start === '2027-03-02T09:00:00Z'),
      'what commits is the event the REFRESHED preview showed (Mar 2), not the stale one (Mar 3)');
  } finally { restore(); }
});

test('a category-only import: the dialog offers commit and the seam commits it the same way', async () => {
  // Review: the dialog HID the confirm button for category-only plans while the host seam
  // importIcs({commit:true}) happily committed them — the two paths must agree, and the undo
  // label must never read "Added 0 items".
  const catOnly = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//cat-only//EN',
    'BEGIN:VEVENT', 'UID:cat-1@example.test', 'SUMMARY:Tagged', 'CATEGORIES:Fieldwork',
    'DTSTART:20270304T090000Z', 'DTEND:20270304T100000Z', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  // The document ALREADY holds the tagged event: the plan is then genuinely category-ONLY (the
  // event is skipped as a duplicate, the new category name is the only thing that can be added).
  const dupDoc = docWith({
    events: [{
      id: 'e_tagged', title: 'Tagged', start: '2027-03-04T09:00:00Z', end: '2027-03-04T10:00:00Z',
      zone: 'UTC', allDay: false,
    }],
  });

  // Seam: commits, and the result line names the category (not "0 items").
  const seam = mount({ data: dupDoc });
  try {
    const result = seam.cal.importIcs(catOnly, { commit: true });
    assert.equal(result.committed, true, 'the seam commits a category-only plan');
    assert.equal(result.added.categories.length, 1);
    assert.equal(result.added.events.length + result.added.tasks.length, 0, 'a genuinely category-only plan');
    assert.equal(result.skipped.length, 1, 'the event is skipped as already present');
    await tick();
    const stored = JSON.parse(seam.commits[0]);
    assert.ok(stored.categories.some((c) => c.name === 'Fieldwork'), 'the category is in the document');
    assert.equal(stored.events.length, 1, 'no event was added');
    assert.match(findOne(seam.host, 'ntcal-status').textContent, /Added 1 category from the ICS file/,
      'the undo/status line names what was added');
  } finally { seam.cal.destroy(); }

  // Dialog: the confirm button is OFFERED for the same plan (previously hidden), and confirming
  // commits exactly what the preview listed.
  const restore = stageReader();
  const { host, cal, commits } = mount({ data: dupDoc });
  try {
    icsBtn(host).click();
    pickFile(host, { name: 'cat.ics' });
    readers[readers.length - 1].load(catOnly);
    assert.match(findOne(host, 'ntcal-ics-summary').textContent, /adds 1 categor/, 'preview names the category');
    assert.ok(!('hidden' in findOne(host, 'ntcal-ics-commit').attributes),
      'the confirm button is offered for a category-only plan');
    findOne(host, 'ntcal-ics-commit').click();
    await tick();
    assert.equal(commits.length, 1, 'confirming commits');
    const stored = JSON.parse(commits[0]);
    assert.ok(stored.categories.some((c) => c.name === 'Fieldwork'));
    assert.equal(stored.events.length, 1, 'the pre-existing event is untouched, none added');
  } finally { restore(); }
});

});


describe("ics-identity", async () => {
/**
 * ics-identity.test.js — an imported event's identity must survive
 * import -> native save/reload -> unrelated edit -> export.
 *
 * Imported items keep their original semantic ICS UID in an opaque `ics.uid`
 * field (doc.js preserves unknown item-level keys verbatim), and serializeICS
 * writes that UID back out for the master AND its RECURRENCE-ID components.
 * Locally created items still export their own internal `id`. The internal
 * `id` stays independent of the UID, and the duplicate policy is unchanged.
 *
 * Fixtures here are small synthetic texts written for this file; no downloaded
 * export content is copied.
 */

const NOW = 1_800_000_000_000; // fixed clock: stamps stay deterministic

/** A minimal valid v3 document. */
function baseDoc(overrides = {}) {
  return {
    format: 'CALloy',
    version: 3,
    uid: 'test-doc',
    settings: { timezone: 'UTC', name: 'identity', startOfWeek: 'monday' },
    categories: [],
    events: [],
    tasks: [],
    ...overrides,
  };
}

const CAL = (body) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', body, 'END:VCALENDAR'].join('\r\n');

/** RFC 5545 TEXT escaping, written out here so the test never leans on the module's own. */
function icsEscape(v) {
  return String(v)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

// A bounded daily rule for the identity checks; recurrence behavior has separate tests.
const EVENT_TEXT = CAL([
  'BEGIN:VEVENT',
  'UID:evt-uid-42@example.com',
  'SUMMARY:Daily standup',
  'DTSTART:20270302T090000Z',
  'DTEND:20270302T093000Z',
  'RRULE:FREQ=DAILY;UNTIL=20270320T235959Z',
  'END:VEVENT',
].join('\r\n'));

// ----------------------------------------------------------------- import persists identity

test('importInto stores the original UID on imported events AND tasks; internal ids stay independent', () => {
  const eventPart = parseICS(EVENT_TEXT);
  const taskPart = parseICS(CAL([
    'BEGIN:VTODO',
    'UID:task-uid-7@example.com',
    'SUMMARY:Pay rent',
    'DUE:20270310',
    'END:VTODO',
  ].join('\r\n')));
  const parsed = {
    ...eventPart,
    tasks: [...eventPart.tasks, ...taskPart.tasks],
    issues: [...eventPart.issues, ...taskPart.issues],
  };
  const imp = importInto(baseDoc(), parsed);
  assert.equal(imp.added.events.length, 1);
  assert.equal(imp.added.tasks.length, 1);
  const ev = imp.doc.events[0];
  const t = imp.doc.tasks[0];
  assert.deepEqual(ev.ics, { uid: 'evt-uid-42@example.com' });
  assert.deepEqual(t.ics, { uid: 'task-uid-7@example.com' });
  assert.notEqual(ev.id, 'evt-uid-42@example.com', 'the internal id is generated, not the UID');
  assert.notEqual(t.id, 'task-uid-7@example.com');
});

test('identity survives native serialize -> parseDocument -> normalize and an unrelated applyDraft edit', () => {
  const imp = importInto(baseDoc(), parseICS(EVENT_TEXT));
  const doc = normalize(imp.doc);
  const reloaded = normalize(parseDocument(serialize(doc)));
  assert.equal(reloaded.events[0].ics.uid, 'evt-uid-42@example.com', 'native save/reload keeps the envelope');

  // An unrelated edit through the real mutation path keeps it too.
  const id = reloaded.events[0].id;
  const { doc: edited, errors } = applyDraft(reloaded, {
    kind: 'event', id, title: 'Renamed standup',
    allDay: false, start: '2027-03-02T09:00', end: '2027-03-02T09:30',
    categoryId: null, color: null,
  }, { zone: 'UTC', now: NOW });
  assert.deepEqual(errors, []);
  assert.equal(edited.events[0].title, 'Renamed standup');
  assert.equal(edited.events[0].ics.uid, 'evt-uid-42@example.com', 'a rename does not drop the UID');

  // buildItem spreads the stored item, so the envelope survives a draft-built edit as well.
  const built = buildItem({ kind: 'event', id, title: 'Also renamed' }, edited.events[0], { zone: 'UTC' });
  assert.deepEqual(built.ics, { uid: 'evt-uid-42@example.com' });
});

// ----------------------------------------------------------------- export carries it back

test('serializeICS exports the stored UID for master and RECURRENCE-ID components; reparse decodes it', () => {
  const semanticUid = 'orig\\,semi;colon@example.com'; // characters TEXT must escape
  const doc = baseDoc();
  doc.events = [{
    id: 'e_series', title: 'Team sync',
    start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z', allDay: false, zone: 'UTC',
    recurrence: {
      freq: 'weekly', interval: 1, byDay: ['TU'],
      localStart: '2027-03-02T09:00', localEnd: '2027-03-02T09:30', until: '2027-04-06',
    },
    overrides: { '2027-03-09T09:00': { title: 'Moved' } },
    ics: { uid: semanticUid },
  }];
  const { text, warnings } = serializeICS(doc);
  assert.deepEqual(warnings, []);
  const p = parseICS(text);
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].uid, semanticUid, 'the master exports the semantic UID, escapes decoded once');
  assert.equal(p.exceptions.length, 1);
  assert.equal(p.exceptions[0].uid, semanticUid, 'the override component shares the original UID');

  // Re-importing the export attaches the exception to its series (same-batch policy, unchanged).
  const imp = importInto(baseDoc(), p);
  assert.equal(imp.added.events.length, 1);
  assert.equal(imp.doc.events[0].ics.uid, semanticUid);
  assert.deepEqual(Object.keys(imp.doc.events[0].overrides), ['2027-03-09T09:00']);
});

test('a locally created item still exports its own id', () => {
  const doc = baseDoc();
  doc.events = [{
    id: 'e_plain', title: 'Plain', start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z',
    allDay: false, zone: 'UTC',
  }];
  const { text } = serializeICS(doc);
  assert.ok(text.includes('UID:e_plain'), 'the internal id is the exported UID');
  assert.equal(parseICS(text).events[0].uid, 'e_plain');
});

// ----------------------------------------------------------------- malformed envelopes

test('malformed ics envelopes fall back to the item id — never throw, never inject', () => {
  const envelopes = [null, [], 'string', 42, {}, { uid: 42 }, { uid: '' }, { uid: '   ' }];
  for (const env of envelopes) {
    const doc = baseDoc();
    doc.events = [{
      id: 'e_bad', title: 'Bad envelope', start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z',
      allDay: false, zone: 'UTC', ics: env,
    }];
    const { text } = serializeICS(doc);
    const p = parseICS(text);
    assert.equal(p.events.length, 1);
    assert.equal(p.events[0].uid, 'e_bad', `envelope ${JSON.stringify(env)} must fall back to the id`);
  }

  // A CRLF-laden "UID" is escaped, not spliced into the calendar as new components.
  const attack = 'x\r\nBEGIN:VEVENT\r\nUID:pwned\r\nEND:VEVENT';
  const doc = baseDoc();
  doc.events = [{
    id: 'e_inj', title: 'Injection', start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z',
    allDay: false, zone: 'UTC', ics: { uid: attack },
  }];
  const { text } = serializeICS(doc);
  assert.ok(!/^UID:pwned$/m.test(text), 'the injected component line must not appear raw');
  const p = parseICS(text);
  assert.equal(p.events.length, 1, 'no extra component is created');
  // RFC 5545 TEXT folding cannot tell CRLF from LF (both escape to \n), exactly as for any
  // other TEXT value; the semantic content otherwise survives, decoded once.
  assert.equal(p.events[0].uid, attack.replace(/\r\n/g, '\n'), 'the semantic content survives, decoded exactly once');
});

// ----------------------------------------------------------------- UID collisions at export

test('two items sharing one source UID export distinctly: the first claimant keeps it, the rest fall back — reported', () => {
  const doc = baseDoc();
  doc.events = [
    {
      id: 'e_later', title: 'Changed copy',
      start: '2027-03-03T09:00:00Z', end: '2027-03-03T09:30:00Z', allDay: false, zone: 'UTC',
      recurrence: {
        freq: 'weekly', interval: 1, byDay: ['TU'],
        localStart: '2027-03-03T09:00', localEnd: '2027-03-03T09:30', until: '2027-04-06',
      },
      overrides: { '2027-03-09T09:00': { title: 'Moved' } },
      ics: { uid: 'shared@example.com' },
    },
    {
      id: 'e_first', title: 'Original',
      start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z', allDay: false, zone: 'UTC',
      ics: { uid: 'shared@example.com' },
    },
  ];
  const { text, warnings } = serializeICS(doc);
  assert.equal(warnings.length, 1, 'exactly one collision is reported');
  assert.match(warnings[0], /shared@example\.com/);
  // Export order is by start: e_first (03-02) claims the UID before e_later (03-03).
  assert.ok(text.indexOf('UID:shared@example.com') < text.indexOf('UID:e_later'));
  const p = parseICS(text);
  assert.equal(p.events.length, 2);
  assert.deepEqual(p.events.map((e) => e.uid).sort(), ['e_later', 'shared@example.com']);
  // Master and ALL its override components use the one assigned UID consistently.
  assert.equal(p.exceptions.length, 1);
  assert.equal(p.exceptions[0].uid, 'e_later');
  assert.equal((text.match(/^UID:e_later$/gm) ?? []).length, 2, 'master + override both carry the assigned UID');
});

test('a source UID that collides with another item\u2019s internal id falls back, uniquified when needed', () => {
  const doc = baseDoc();
  doc.events = [
    // Claims the internal id 'e_b' first (earlier start).
    { id: 'a1', title: 'Source twin', start: '2027-03-01T09:00:00Z', end: '2027-03-01T09:30:00Z', allDay: false, zone: 'UTC', ics: { uid: 'e_b' } },
    // Local item whose internal id IS 'e_b': its candidate collides, and the fallback
    // (its own id) is taken too, so the uniquified 'e_b_2' must appear instead.
    { id: 'e_b', title: 'Local', start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z', allDay: false, zone: 'UTC' },
  ];
  const { text, warnings } = serializeICS(doc);
  assert.equal(warnings.length, 1);
  assert.ok(text.includes('UID:e_b_2'), 'the uniquified fallback is exported');
  const p = parseICS(text);
  assert.equal(p.events.length, 2);
  assert.deepEqual(p.events.map((e) => e.uid).sort(), ['e_b', 'e_b_2']);
});

test('a VEVENT and a VTODO sharing one source UID map to separate items (events claim first)', () => {
  const doc = baseDoc();
  doc.events = [{ id: 'e_1', title: 'Event', start: '2027-03-02T09:00:00Z', end: '2027-03-02T09:30:00Z', allDay: false, zone: 'UTC', ics: { uid: 'same-uid' } }];
  doc.tasks = [{ id: 't_1', title: 'Task', due: '2027-03-05', zone: 'UTC', ics: { uid: 'same-uid' } }];
  const { text, warnings } = serializeICS(doc);
  assert.equal(warnings.length, 1);
  const p = parseICS(text);
  assert.equal(p.events.length, 1);
  assert.equal(p.tasks.length, 1);
  assert.equal(p.events[0].uid, 'same-uid', 'the event keeps the shared UID');
  assert.equal(p.tasks[0].uid, 't_1', 'the task falls back to its own free internal id');
});

test('UID collision detection uses the emitted TEXT value after newline normalization', () => {
  const doc = baseDoc();
  doc.events = ['same\r\nidentity', 'same\nidentity'].map((uid, i) => ({
    id: `e_newline_${i}`, title: `Copy ${i}`,
    start: `2027-03-0${i + 1}T09:00:00Z`, end: `2027-03-0${i + 1}T09:30:00Z`,
    allDay: false, zone: 'UTC', ics: { uid },
  }));
  const { text, warnings } = serializeICS(doc);
  const parsed = parseICS(text);
  assert.equal(parsed.events.length, 2);
  assert.equal(new Set(parsed.events.map((item) => item.uid)).size, 2,
    'distinct masters must not become the same UID after TEXT newline normalization');
  assert.equal(warnings.length, 1);
});

// ----------------------------------------------------------------- folded, unicode, repeated cycles

test('a long unicode/escaped UID round-trips unchanged through repeated import/export cycles', () => {
  const base = 'https://example.com/ünicøde-uid\\;,with-specials-';
  const longUid = base.repeat(4); // well past 75 octets: the UID line must fold
  let text = CAL([
    'BEGIN:VEVENT',
    `UID:${icsEscape(longUid)}`,
    'SUMMARY:Folded identity',
    'DTSTART:20270302T090000Z',
    'DTEND:20270302T093000Z',
    'END:VEVENT',
  ].join('\r\n'));
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const parsed = parseICS(text);
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.events[0].uid, longUid, `cycle ${cycle}: parse decodes the escaped, folded UID exactly once`);

    const imp = importInto(baseDoc(), parsed);
    assert.equal(imp.doc.events[0].ics.uid, longUid, `cycle ${cycle}: import persists the identity`);
    const { text: out } = serializeICS(imp.doc);
    assert.ok(out.includes('\r\n '), 'the long UID line is folded in the export');
    assert.ok(out.split('\r\n').every((line) => Buffer.byteLength(line, 'utf8') <= 75),
      'each physical line stays within the RFC folding limit');
    assert.equal(parseICS(out).events[0].uid, longUid, 'the exported UID stays exact');
    text = out; // Feed the actual exported file into the next cycle.
  }
});
});

describe("ics-metadata", async () => {
/** ics-metadata.test.js — item-level `ics` metadata retention regression tests. */

const ZONE = 'America/New_York';
const NOW = 1_800_000_000_000;

// Identity metadata as an imported document carries it: a UID plus subkeys this build knows
// nothing about. normalize() and the edit layer must pass all of it through untouched.
const ICS = {
  uid: 'opaque@example.test',
  'x-imported-from': 'google',
  sourceComponent: { name: 'VEVENT', depth: 1 },
};

const ICS_EVENT = timedEvent({
  id: 'e_series',
  title: 'Standup',
  start: '2027-02-22T09:00',
  end: '2027-02-22T09:30',
  recurrence: { freq: 'weekly', byDay: ['MO'], until: '2027-03-29' },
  ics: ICS,
});

const ICS_ONCE = timedEvent({
  id: 'e_once',
  title: 'Dentist',
  start: '2027-02-23T14:00',
  end: '2027-02-23T15:00',
  ics: ICS,
});

const ICS_TASK = timedTask({
  id: 't_series',
  title: 'Weekly review',
  dueDate: '2027-02-22',
  dueTime: '17:00',
  recurrence: { freq: 'daily', until: '2027-03-05' },
  ics: ICS,
});

const ICS_ONCE_TASK = timedTask({
  id: 't_once',
  title: 'Pay rent',
  dueDate: '2027-02-25',
  ics: ICS,
});

const baseDoc = () => normalize(
  {
    ...emptyDocument(),
    title: 'ICS metadata',
    events: [ICS_EVENT, ICS_ONCE],
    tasks: [ICS_TASK, ICS_ONCE_TASK],
  },
  [],
  { zone: ZONE, now: NOW },
);

const itemOf = (doc, id) => [...(doc.events ?? []), ...(doc.tasks ?? [])].find((i) => i.id === id);

describe('ics metadata retention', () => {

  // --- 1. normalize -> serialize -> parseDocument -> normalize -----------------------------------

  test('events and tasks keep their whole ics object, subkeys included, through a full cycle', () => {
    const doc = baseDoc();
    const text = serialize(doc);
    const reparsed = parseDocument(text);
    assert.ok(reparsed && !('doc' in reparsed), 'parseDocument returns the raw parsed object');
    const again = normalize(reparsed, [], { zone: ZONE, now: NOW });

    for (const id of ['e_series', 'e_once', 't_series', 't_once']) {
      assert.deepEqual(reparsed.events.find((e) => e.id === id)?.ics
        ?? reparsed.tasks.find((t) => t.id === id)?.ics, ICS, `${id} keeps ics after parse`);
      assert.deepEqual(itemOf(again, id).ics, ICS, `${id} keeps ics after a second normalize`);
    }
  });

  test('reserialization is byte-stable across repeated cycles', () => {
    const a = serialize(baseDoc());
    const b = serialize(normalize(parseDocument(a), [], { zone: ZONE, now: NOW }));
    const c = serialize(normalize(parseDocument(b), [], { zone: 'America/Los_Angeles', now: NOW }));
    assert.equal(b, a);
    assert.equal(c, a);
  });

  // --- 2. buildItem edits ------------------------------------------------------------------------

  test('buildItem edits keep ics: title, time, zone, all-day, and rule', () => {
    const doc = baseDoc();
    const series = itemOf(doc, 'e_series');
    const edit = (draft) => {
      const item = buildItem(draft, series, { taken: ['e_once', 't_series', 't_once'], zone: ZONE, now: NOW });
      assert.deepEqual(item.ics, ICS);
      return item;
    };

    // Title only.
    edit({ ...draftFromItem(series, { kind: 'event', zone: ZONE }), title: 'Team standup' });

    // New civil times in the same zone.
    edit({ ...draftFromItem(series, { kind: 'event', zone: ZONE }), start: '2027-02-22T10:00', end: '2027-02-22T10:30' });

    // A different zone: same civil times, new instants.
    edit({ ...draftFromItem(series, { kind: 'event', zone: ZONE }), zone: 'America/Los_Angeles' });

    // Flip to all-day.
    edit({ ...draftFromItem(series, { kind: 'event', zone: ZONE }), allDay: true, start: '2027-02-22', end: '2027-02-22' });

    // Give a one-off a rule it did not have.
    const once = itemOf(doc, 'e_once');
    const withRule = buildItem(
      { ...draftFromItem(once, { kind: 'event', zone: ZONE }), recurrence: { freq: 'daily', until: '2027-03-05' } },
      once,
      { taken: ['e_series', 't_series', 't_once'], zone: ZONE, now: NOW },
    );
    assert.deepEqual(withRule.ics, ICS);
    assert.equal(withRule.recurrence.freq, 'daily');
  });

  test('buildItem keeps ics on task edits (due date and time)', () => {
    const doc = baseDoc();
    const task = itemOf(doc, 't_once');
    const item = buildItem(
      { ...draftFromItem(task, { kind: 'task', zone: ZONE }), dueDate: '2027-02-26', dueTime: '12:00' },
      task,
      { taken: ['e_series', 'e_once', 't_series'], zone: ZONE, now: NOW },
    );
    assert.deepEqual(item.ics, ICS);
    assert.equal(item.due, '2027-02-26T17:00:00Z', 'noon New York on 2027-02-26');
  });

  // --- 3. applyDraft edits through the public API --------------------------------------------------

  // applyDraft returns { doc, item, errors, warnings }: a result, not a document.
  const apply = (doc, draft) => {
    const result = applyDraft(doc, draft, { zone: ZONE, now: NOW });
    assert.deepEqual(result.errors, [], 'the edit applies cleanly');
    assert.deepEqual(result.item.ics, ICS, 'the edited item keeps its ics');
    return result.doc;
  };

  test('applyDraft edits preserve ics on events and tasks, and it survives another normalize', () => {
    const doc = baseDoc();

    const renamed = apply(doc, {
      kind: 'event', id: 'e_once', title: 'Dentist (moved)', allDay: false,
      start: '2027-02-23T15:00', end: '2027-02-23T16:00', categoryId: null, color: null,
    });
    assert.equal(itemOf(renamed, 'e_once').start, '2027-02-23T20:00:00Z', '15:00 New York');

    const allday = apply(renamed, {
      kind: 'event', id: 'e_once', title: 'Dentist (moved)', allDay: true,
      start: '2027-02-23', end: '2027-02-23', categoryId: null, color: null,
    });
    assert.equal(itemOf(allday, 'e_once').allDay, true);

    const rescheduled = apply(allday, {
      kind: 'event', id: 'e_once', title: 'Dentist (moved)', allDay: false, zone: 'America/Los_Angeles',
      start: '2027-02-23T09:00', end: '2027-02-23T10:00', categoryId: null, color: null,
    });
    assert.equal(itemOf(rescheduled, 'e_once').start, '2027-02-23T17:00:00Z', '09:00 Los Angeles');

    const tooled = apply(rescheduled, {
      kind: 'task', id: 't_once', title: 'Pay rent', dueDate: '2027-02-25', categoryId: null, color: null,
    });

    // A full commit cycle keeps it all.
    const text = serialize(tooled);
    const again = normalize(parseDocument(text), [], { zone: ZONE, now: NOW });
    for (const id of ['e_series', 'e_once', 't_series', 't_once']) {
      assert.deepEqual(itemOf(again, id).ics, ICS);
    }
  });

  // --- 4. occurrence-level functions ---------------------------------------------------------------

  test('applyOverride and removeOverride keep ics on the series', () => {
    const doc = baseDoc();
    const overridden = applyOverride(doc, 'e_series', '2027-03-01T09:00', { title: 'Standup (later)' }, { now: NOW });
    const series = itemOf(overridden, 'e_series');
    assert.deepEqual(series.ics, ICS);
    assert.equal(series.overrides['2027-03-01T09:00'].title, 'Standup (later)');

    // Removing the override leaves the item, ics included, intact.
    const reverted = removeOverride(overridden, 'e_series', '2027-03-01T09:00', { now: NOW });
    assert.deepEqual(itemOf(reverted, 'e_series').ics, ICS);
    assert.deepEqual(itemOf(reverted, 'e_series').overrides, {});
  });

  test('saveOccurrence keeps ics and writes only the difference', () => {
    const doc = baseDoc();
    const series = itemOf(doc, 'e_series');
    const key = '2027-02-22T09:00';
    const draft = { ...draftFromItem(series, { kind: 'event', civilStart: key, zone: ZONE }), title: 'Standup (custom)' };
    const saved = saveOccurrence(doc, 'e_series', key, draft, { now: NOW });
    const next = itemOf(saved, 'e_series');
    assert.deepEqual(next.ics, ICS);
    assert.deepEqual(next.overrides[key], { title: 'Standup (custom)' });

    const again = normalize(parseDocument(serialize(saved)), [], { zone: ZONE, now: NOW });
    assert.deepEqual(itemOf(again, 'e_series').ics, ICS);
  });

  test('skipOccurrence keeps ics and records the exdate', () => {
    const doc = baseDoc();
    const skipped = skipOccurrence(doc, 'e_series', '2027-03-01T09:00', { now: NOW });
    const series = itemOf(skipped, 'e_series');
    assert.deepEqual(series.ics, ICS);
    assert.ok(series.exdates.includes('2027-03-01T09:00'));

    const again = normalize(parseDocument(serialize(skipped)), [], { zone: ZONE, now: NOW });
    assert.deepEqual(itemOf(again, 'e_series').ics, ICS);
    assert.ok(itemOf(again, 'e_series').exdates.includes('2027-03-01T09:00'));
  });

  test('toggleTaskDone keeps ics on the recurring task', () => {
    const doc = baseDoc();
    const done = toggleTaskDone(doc, 't_series', '2027-02-22', { now: NOW });
    const task = itemOf(done, 't_series');
    assert.deepEqual(task.ics, ICS);
    assert.ok(task.completions['2027-02-22']);
    assert.notEqual(task.done, true, 'the series itself is never marked done (normalize gives one-offs false)');
  });

  // --- 5. new items never acquire ics ----------------------------------------------------------------

  test('newly built native items have no ics key', () => {
    const doc = emptyDocument();
    const created = applyDraft(doc, {
      kind: 'event', title: 'Fresh', allDay: false,
      start: '2027-03-01T09:00', end: '2027-03-01T10:00', categoryId: null, color: null,
    }, { zone: ZONE, now: NOW });
    assert.deepEqual(created.errors, []);
    const fresh = created.item;
    assert.match(fresh.id, /^e_/, 'a fresh event is given a new id');
    assert.equal(created.doc.events.length, 1, 'applyDraft appends the new event');
    assert.ok(!('ics' in fresh), 'a natively created event has no ics key');

    const withTask = applyDraft(created.doc, {
      kind: 'task', title: 'Fresh task', dueDate: '2027-03-02', categoryId: null, color: null,
    }, { zone: ZONE, now: NOW });
    assert.deepEqual(withTask.errors, []);
    assert.ok(!('ics' in withTask.item), 'a natively created task has no ics key');
    assert.ok(!('ics' in withTask.doc.tasks[0]));

    const bare = buildItem(
      { kind: 'event', title: 'Bare', allDay: false, start: '2027-03-01T09:00', end: '2027-03-01T10:00', categoryId: null, color: null },
      null,
      { zone: ZONE, now: NOW },
    );
    assert.ok(!('ics' in bare), 'buildItem without an existing item adds no ics key');
  });

  // --- 6. boundary: item-level ics is kept, unknown recurrence keys are still rejected ---------------

  test('ics stays item-level; an unknown key inside recurrence is rejected, not preserved', () => {
    const bad = {
      ...emptyDocument(),
      events: [timedEvent({ id: 'e1', title: 'x', start: '2027-02-22T09:00', end: '2027-02-22T10:00', ics: ICS, recurrence: { freq: 'daily', until: '2027-03-01', xUid: 'opaque@example.test' } })],
    };
    assert.throws(() => normalize(bad, [], { zone: ZONE }),
      (e) => e instanceof CalendarError && e.code === 'INVALID_DOCUMENT' && /isn't part of a repeat rule/.test(e.message));

    const good = { ...bad, events: [{ ...bad.events[0], recurrence: { freq: 'daily', until: '2027-03-01' } }] };
    const doc = normalize(good, [], { zone: ZONE });
    assert.deepEqual(doc.events[0].ics, ICS, 'the item-level ics is untouched by the rule');
  });

});
});

describe("ics-recurrence-v3", async () => {
/**
 * ics-recurrence-v3.test.js — RED acceptance tests for the native v3 recurrence ICS contract.
 *
 * The accepted contract these tests pin:
 *   - parseICS/importInto/serializeICS keep their public signatures and store native v3 rules:
 *     { freq: 'daily'|'weekly', interval (1..2147483647), byDay MO..SU tokens, wkst (default MO),
 *     count OR until OR neither }.
 *   - DTSTART is occurrence 1 even when BYDAY does not pick its weekday.
 *   - Skips and moved overrides never replace COUNT-ranked starts.
 *   - An exact UTC UNTIL is stored and exported to the SECOND ('2027-03-10T08:59:59Z'), never
 *     floored into a civil date; date-only all-day/task ends stay civil.
 *   - Nothing is clamped: COUNT=5000 / INTERVAL=31 stay literal; generation stays bounded via
 *     buildModel's own view window.
 *   - COUNT+UNTIL together is refused (ics_unsupported_rrule) and the item survives as a one-off.
 *   - Unknown or duplicated RRULE parts are reported, never silently ignored.
 *
 * These are intentional RED tests until the ICS source worker lands the v3 integration; the
 * current source still converts through v2 shapes (daysOfWeek, date-only until, clamps).
 * All data is inline synthetic ICS written for this file; all zones are UTC to stay independent
 * of the device zone.
 */

const NOW = Date.parse('2027-01-01T00:00:00Z');
const CTX = { zone: 'UTC', now: NOW };

const CAL = (body) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ics-recurrence-v3-acceptance//EN', body, 'END:VCALENDAR']
    .join('\r\n');

const codes = (issues) => issues.map((i) => i.code);

/** parseICS -> importInto(empty document). Returns the raw import result. */
function importOnce(icsText) {
  const parsed = parseICS(icsText);
  const imp = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  return { parsed, imp };
}

/** The canonical stored document after an import (normalize is what fixes the stored shape). */
const load = (imp) => normalize(imp.doc, [], CTX);

/** Native save/reload: doc.js serialize -> parseDocument (raw JSON) -> normalize. */
const nativeReload = (doc) => normalize(parseDocument(serialize(doc)), [], CTX);

/** serializeICS -> parseICS -> importInto(empty document) -> normalize. */
function exportReload(doc) {
  const { text, warnings } = serializeICS(doc);
  const parsed = parseICS(text);
  const imp = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  return { text, warnings, parsed, imp, issues: [...parsed.issues, ...imp.issues], doc: normalize(imp.doc, [], CTX) };
}

const eventOf = (doc, uid) => doc.events.find((e) => e.ics?.uid === uid);
const taskOf = (doc, uid) => doc.tasks.find((t) => t.ics?.uid === uid);
const startDates = (model) => model.occurrences.map((o) => o.start.date);

// ---------------------------------------------------------------- 1. open-ended daily

test('an open-ended UTC daily VEVENT survives every round trip, still recurring with no end', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-open-daily', 'SUMMARY:Open daily',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY',
    'END:VEVENT',
  ].join('\r\n'));
  const { parsed, imp } = importOnce(ics);
  assert.equal(imp.added.events.length, 1, 'the event imports');
  assert.ok(!codes([...parsed.issues, ...imp.issues]).includes('ics_unbounded_rrule'),
    'an open end is representable now and must not be reported as unbounded');
  const doc = load(imp);
  const rec = doc.events[0].recurrence;
  assert.ok(rec, 'the item must stay recurring');
  assert.equal(rec.freq, 'daily');
  assert.equal(rec.interval, 1);
  assert.equal('count' in rec, false, 'no COUNT was written');
  assert.equal('until' in rec, false, 'no UNTIL was written');

  // Native save/reload keeps the open end.
  const reloaded = nativeReload(doc);
  assert.deepEqual(reloaded.events[0].recurrence, rec, 'the stored rule survives serialize/reload');

  // ICS export writes the rule with no end; re-import keeps it.
  const { text } = serializeICS(doc);
  const rruleLine = text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(rruleLine && rruleLine.includes('FREQ=DAILY'), `export must carry RRULE:FREQ=DAILY, got:\n${text}`);
  assert.ok(!/UNTIL=|COUNT=/.test(rruleLine), `the exported RRULE must have no end, got ${rruleLine}`);
  const back = exportReload(doc);
  assert.ok(!codes(back.issues).includes('ics_unbounded_rrule'), 're-import must not report an unbounded rule');
  assert.deepEqual(back.doc.events[0].recurrence, rec, 'export/reimport keeps the open-ended rule');
});

// ---------------------------------------------------------------- 2. open-ended all-day weekly

test('an open-ended all-day weekly rule survives with byDay tokens and no end', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-open-weekly', 'SUMMARY:Open all-day',
    'DTSTART;VALUE=DATE:20270303', 'DTEND;VALUE=DATE:20270304',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
    'END:VEVENT',
  ].join('\r\n'));
  const { parsed, imp } = importOnce(ics);
  assert.equal(imp.added.events.length, 1);
  assert.ok(!codes([...parsed.issues, ...imp.issues]).includes('ics_unbounded_rrule'));
  const doc = load(imp);
  const ev = doc.events[0];
  assert.equal(ev.allDay, true);
  assert.equal(ev.start, '2027-03-03', 'all-day bounds stay civil');
  assert.equal(ev.end, '2027-03-03');
  const rec = ev.recurrence;
  assert.ok(rec, 'the rule must survive');
  assert.equal(rec.freq, 'weekly');
  assert.equal(rec.interval, 1);
  assert.deepEqual(rec.byDay, ['MO', 'WE'], 'byDay stays as weekday tokens');
  assert.equal('count' in rec, false);
  assert.equal('until' in rec, false);
  assert.equal('localStart' in rec, false, 'an all-day rule has no timed anchor');

  const back = exportReload(doc);
  assert.ok(!codes(back.issues).includes('ics_unbounded_rrule'));
  const rec2 = back.doc.events[0].recurrence;
  assert.ok(rec2);
  assert.deepEqual(rec2.byDay, ['MO', 'WE']);
  assert.equal('count' in rec2, false);
  assert.equal('until' in rec2, false);
  const { text } = serializeICS(doc);
  const rruleLine = text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(rruleLine && /BYDAY=MO,WE/.test(rruleLine), `export must keep BYDAY, got ${rruleLine}`);
  assert.ok(!/UNTIL=|COUNT=/.test(rruleLine));
});

// ---------------------------------------------------------------- 3. literal COUNT and INTERVAL

test('COUNT=5000 and INTERVAL=31 stay literal: no clamp, no enumeration, bounded view', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-big-count', 'SUMMARY:Big count',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;INTERVAL=31;COUNT=5000',
    'END:VEVENT',
  ].join('\r\n'));
  const { parsed, imp } = importOnce(ics);
  assert.equal(imp.added.events.length, 1);
  const allIssues = [...parsed.issues, ...imp.issues];
  assert.ok(!codes(allIssues).includes('ics_until_clamped'), 'no 820-day clamp notice');
  assert.ok(!codes(allIssues).includes('ics_unsupported_rrule'), 'the rule must be accepted');
  assert.ok(!allIssues.some((i) => /enumerat|clamp/i.test(i.message)),
    `no count-enumeration or clamp wording: ${JSON.stringify(allIssues.map((i) => i.message))}`);
  assert.deepEqual(allIssues.filter((i) => i.level === 'issue'), [], 'a literal big rule raises no issue');

  const doc = load(imp);
  const rec = doc.events[0].recurrence;
  assert.equal(rec.freq, 'daily');
  assert.equal(rec.interval, 31, 'INTERVAL stays literal (the v3 range goes to 2^31-1)');
  assert.equal(rec.count, 5000, 'COUNT stays literal — nothing enumerates it into a date');
  assert.equal('until' in rec, false, 'COUNT is not converted into an until');

  // Bounded generation: a small view walks the compiled rule, it does not enumerate 5000 starts.
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-15' }, CTX);
  assert.deepEqual(startDates(model), ['2027-03-01', '2027-04-01'],
    'interval 31 steps a month at a time; the view stays small');

  // Export preserves the literal parts; reimport preserves them too.
  const back = exportReload(doc);
  const rruleLine = back.text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(rruleLine && rruleLine.includes('COUNT=5000') && rruleLine.includes('INTERVAL=31'),
    `exported RRULE must keep COUNT=5000 and INTERVAL=31, got ${rruleLine}`);
  const rec2 = back.doc.events[0].recurrence;
  assert.equal(rec2.count, 5000);
  assert.equal(rec2.interval, 31);
  assert.equal('until' in rec2, false);
});

// ---------------------------------------------------------------- 4. DAILY;BYDAY=MO,WE;COUNT=5

test('DAILY;BYDAY=MO,WE;COUNT=5 from Mon 2027-03-01T09:00Z yields Mar 1, 3, 8, 10, 15', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-daily-byday', 'SUMMARY:Daily by day',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;BYDAY=MO,WE;COUNT=5',
    'END:VEVENT',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const rec = doc.events[0].recurrence;
  assert.equal(rec.freq, 'daily');
  assert.deepEqual(rec.byDay, ['MO', 'WE'], 'a daily rule may carry BYDAY in v3');
  assert.equal(rec.count, 5);
  assert.equal('until' in rec, false, 'COUNT is stored as COUNT, not enumerated into a date');

  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-01' }, CTX);
  // Hand-computed from the rule core's daily-cycle semantics; NOT computed by a compiled rule here.
  assert.deepEqual(startDates(model), ['2027-03-01', '2027-03-03', '2027-03-08', '2027-03-10', '2027-03-15'],
    'Mar 1 (anchor, occurrence 1), Wed Mar 3, Mon Mar 8, Wed Mar 10, Mon Mar 15');
});

// ---------------------------------------------------------------- 5. WEEKLY INTERVAL=2 WKST=SU

test('WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU;COUNT=4 from 1997-08-05T09:00Z yields Aug 5, 17, 19, 31', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-wkst-su', 'SUMMARY:Biweekly SU week',
    'DTSTART:19970805T090000Z', 'DTEND:19970805T100000Z',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU;COUNT=4',
    'END:VEVENT',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const rec = doc.events[0].recurrence;
  assert.equal(rec.freq, 'weekly');
  assert.equal(rec.interval, 2);
  assert.equal(rec.wkst, 'SU', 'WKST=SU is representable in v3 and must be stored');
  assert.deepEqual(rec.byDay, ['TU', 'SU'], 'canonical byDay order is MO..SU');
  assert.equal(rec.count, 4);

  const model = buildModel(doc, { start: '1997-08-01', endExclusive: '1997-09-15' },
    { zone: 'UTC', now: Date.parse('1997-08-01T00:00:00Z') });
  // Hand-computed: SU-start weeks 0,2,4 from the Sun 1997-08-03 week; anchor Tue Aug 5 is
  // occurrence 1, then Sun Aug 17 (2), Tue Aug 19 (3), Sun Aug 31 (4). NOT rule-derived here.
  assert.deepEqual(startDates(model), ['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31'],
    'the SU-phased biweekly series lands on Aug 5, 17, 19, 31');

  // The phasing parts survive export and reimport.
  const back = exportReload(doc);
  const rruleLine = back.text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(rruleLine && rruleLine.includes('WKST=SU') && rruleLine.includes('INTERVAL=2')
    && rruleLine.includes('COUNT=4'), `export must keep WKST/INTERVAL/COUNT, got ${rruleLine}`);
  const rec2 = back.doc.events[0].recurrence;
  assert.equal(rec2.wkst, 'SU');
  assert.equal(rec2.interval, 2);
  assert.equal(rec2.count, 4);
});

// ---------------------------------------------------------------- 6. exact UTC UNTIL seconds

test('UNTIL=20270310T085959Z is stored, exported and reimported to the second, never floored', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-until-seconds', 'SUMMARY:Second cutoff',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z',
    'END:VEVENT',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const rec = doc.events[0].recurrence;
  assert.equal(rec.until, '2027-03-10T08:59:59Z', 'the exact UTC cutoff is stored, seconds included');

  // Only 9 starts: Mar 1..Mar 9 at 09:00Z; Mar 10 09:00Z is after the 08:59:59Z cutoff.
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.equal(model.occurrences.length, 9, 'nine starts through Mar 9');
  assert.equal(startDates(model)[0], '2027-03-01');
  assert.equal(startDates(model).at(-1), '2027-03-09', 'the cutoff excludes Mar 10 09:00Z');

  // Native save/reload keeps the exact instant.
  const reloaded = nativeReload(doc);
  assert.equal(reloaded.events[0].recurrence.until, '2027-03-10T08:59:59Z', 'native reload keeps the seconds');

  // Export writes the same second cutoff; reimport keeps it.
  const back = exportReload(doc);
  const rruleLine = back.text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(rruleLine && rruleLine.includes('UNTIL=20270310T085959Z'),
    `export must keep the exact UTC UNTIL with seconds, got ${rruleLine}`);
  assert.equal(back.doc.events[0].recurrence.until, '2027-03-10T08:59:59Z',
    'export/reimport keeps the exact second cutoff');
});

// ---------------------------------------------------------------- 7. COUNT ranks over skips and moves

test('COUNT=5 daily with a skip and a moved exception keeps its COUNT-ranked keys', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-skip-move', 'SUMMARY:Skip and move',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=5',
    'EXDATE:20270302T090000Z',
    'END:VEVENT',
    'BEGIN:VEVENT', 'UID:v3-skip-move', 'SUMMARY:Moved',
    'RECURRENCE-ID:20270303T090000Z',
    'DTSTART:20270308T090000Z', 'DTEND:20270308T100000Z',
    'END:VEVENT',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const ev = doc.events[0];
  assert.equal(ev.recurrence.count, 5, 'COUNT still ranks the generated starts');
  assert.equal('until' in ev.recurrence, false, 'the count is not converted into an until');
  assert.deepEqual(ev.exdates, ['2027-03-02T09:00'], 'the skip is stored as an exdate key');
  assert.ok(ev.overrides['2027-03-03T09:00'], 'the move attaches under its ORIGINAL key');
  assert.equal(ev.overrides['2027-03-03T09:00'].start, '2027-03-08T09:00:00Z');

  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  const id = ev.id;
  // Exactly the original keys Mar 1, 3, 4, 5 — four visible occurrences.
  assert.deepEqual(model.occurrences.map((o) => o.key).sort(), [
    `${id}@2027-03-01T09:00`,
    `${id}@2027-03-03T09:00`,
    `${id}@2027-03-04T09:00`,
    `${id}@2027-03-05T09:00`,
  ], 'the skip drops Mar 2 and COUNT does NOT extend to fill it');
  const moved = model.occurrences.find((o) => o.key === `${id}@2027-03-03T09:00`);
  assert.equal(moved.start.date, '2027-03-08', 'the moved occurrence displays Mar 8');
  const dates = startDates(model);
  assert.ok(!dates.includes('2027-03-06'), 'nothing is generated on Mar 6 — COUNT never stretches');
  assert.ok(!dates.includes('2027-03-02'), 'the skipped day stays skipped');

  // Master and override export under the SAME UID.
  const { text } = serializeICS(doc);
  const uidLines = text.split('\r\n').filter((l) => l === 'UID:v3-skip-move');
  assert.equal(uidLines.length, 2, 'the series and its moved exception share one UID');
  const back = exportReload(doc);
  assert.equal(back.doc.events[0].ics?.uid, 'v3-skip-move', 'the source UID survives the round trip');
});

// ---------------------------------------------------------------- 8a. civil COUNT limits (all-day + date-only task)

test('COUNT=2 survives on an all-day event and a date-only VTODO as civil limits', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-allday-count', 'SUMMARY:All-day counted',
    'DTSTART;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270302',
    'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2',
    'END:VEVENT',
    'BEGIN:VTODO', 'UID:v3-task-count', 'SUMMARY:Task counted',
    'DUE;VALUE=DATE:20270301',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VTODO',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const ev = eventOf(doc, 'v3-allday-count');
  assert.ok(ev, 'the all-day event imports');
  assert.equal(ev.allDay, true);
  assert.equal(ev.start, '2027-03-01');
  assert.equal(ev.end, '2027-03-01', 'the all-day end stays the inclusive civil day');
  assert.deepEqual(ev.recurrence, { freq: 'weekly', interval: 1, byDay: ['MO'], count: 2 },
    'the count is a plain rule part on a civil series');
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  const evDates = model.occurrences.filter((o) => o.itemId === ev.id).map((o) => o.start.date);
  assert.deepEqual(evDates, ['2027-03-01', '2027-03-08'], 'two all-day occurrences: Mar 1 and Mar 8');

  const t = taskOf(doc, 'v3-task-count');
  assert.ok(t, 'the date-only VTODO imports');
  assert.equal(t.due, '2027-03-01', 'a date-only due stays civil');
  assert.deepEqual(t.recurrence, { freq: 'daily', interval: 1, count: 2 },
    'the date-only task keeps count with no localDue anchor');
  const taskModel = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  const taskDates = taskModel.occurrences.filter((o) => o.kind === 'task').map((o) => o.start.date);
  assert.deepEqual(taskDates, ['2027-03-01', '2027-03-02'], 'two daily date-only task occurrences');
});

// ---------------------------------------------------------------- 8b. timed VTODO localDue + exact cutoff

test('a timed VTODO keeps its localDue anchor and an exact UTC until on a separate rule', () => {
  const ics = CAL([
    'BEGIN:VTODO', 'UID:v3-task-timed', 'SUMMARY:Timed task',
    'DUE:20270301T090000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3',
    'END:VTODO',
    'BEGIN:VTODO', 'UID:v3-task-until', 'SUMMARY:Task until',
    'DUE:20270302T090000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z',
    'END:VTODO',
  ].join('\r\n'));
  const { imp } = importOnce(ics);
  const doc = load(imp);
  const t1 = taskOf(doc, 'v3-task-timed');
  assert.ok(t1);
  assert.equal(t1.due, '2027-03-01T09:00:00Z');
  assert.equal(t1.recurrence.count, 3);
  assert.equal(t1.recurrence.localDue, '2027-03-01T09:00', 'the timed task keeps its civil anchor');
  assert.equal('until' in t1.recurrence, false, 'COUNT and UNTIL are never combined on one rule');

  const t2 = taskOf(doc, 'v3-task-until');
  assert.ok(t2);
  assert.equal(t2.recurrence.until, '2027-03-10T08:59:59Z', 'the timed task keeps the exact UTC cutoff');
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  const t2Dates = model.occurrences.filter((o) => o.itemId === t2.id).map((o) => o.start.date);
  assert.deepEqual(t2Dates, ['2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05',
    '2027-03-06', '2027-03-07', '2027-03-08', '2027-03-09'],
    'eight starts: the Mar 10 09:00Z start is after the 08:59:59Z cutoff');
});

// ---------------------------------------------------------------- 9. native civil-until dedup

test('a native civil-until daily series re-imports as an equivalent duplicate, adding 0', () => {
  // The native source is built with helpers.timedEvent + normalize, as the planner stores it.
  const native = normalize({
    ...emptyDocument({ zone: 'UTC' }),
    events: [timedEvent({
      id: 'e_native', title: 'Standup', start: '2027-03-01T09:00', end: '2027-03-01T10:00',
      zone: 'UTC', recurrence: { freq: 'daily', until: '2027-03-05' },
    })],
  }, [], CTX);

  // Its own export re-imported into the ORIGINAL document adds nothing.
  const { text } = serializeICS(native);
  const first = importInto(native, parseICS(text));
  assert.equal(first.added.events.length, 0, 'the equivalent export is skipped');
  assert.equal(first.skipped.length, 1);
  assert.equal(first.skipped[0].reason, 'duplicate');

  // COUNT=5 from the same anchor/title/bounds signs the same termination: last start Mar 5.
  const countEquiv = CAL([
    'BEGIN:VEVENT', 'UID:v3-count-equiv', 'SUMMARY:Standup',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=5',
    'END:VEVENT',
  ].join('\r\n'));
  const second = importInto(native, parseICS(countEquiv));
  assert.equal(second.added.events.length, 0, 'COUNT=5 and until Mar 5 are equivalent terminations');
  assert.equal(second.skipped.length, 1);
  assert.equal(second.skipped[0].reason, 'duplicate');

  // No UID-based overwrite happened: the stored rule is untouched, still the civil until.
  assert.equal(native.events[0].recurrence.until, '2027-03-05');
  assert.equal(native.events[0].recurrence.count, undefined);
});

// ---------------------------------------------------------------- 10a. COUNT+UNTIL refused

test('COUNT+UNTIL together is refused as ics_unsupported_rrule; the item survives as a one-off', () => {
  const ics = CAL([
    'BEGIN:VEVENT', 'UID:v3-both-ends', 'SUMMARY:Both ends',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=3;UNTIL=20270310T090000Z',
    'END:VEVENT',
    'BEGIN:VEVENT', 'UID:v3-healthy', 'SUMMARY:Healthy one',
    'DTSTART:20270302T090000Z', 'DTEND:20270302T100000Z',
    'RRULE:FREQ=DAILY;COUNT=2',
    'END:VEVENT',
  ].join('\r\n'));
  const { parsed, imp } = importOnce(ics);
  assert.ok(codes([...parsed.issues, ...imp.issues]).includes('ics_unsupported_rrule'),
    'the combined-end rule must be reported');
  const doc = load(imp);
  const bad = eventOf(doc, 'v3-both-ends');
  assert.ok(bad, 'the event itself survives');
  assert.equal(bad.recurrence, null, 'its rule is refused and it stays a one-off');
  const good = eventOf(doc, 'v3-healthy');
  assert.ok(good, 'the import is not poisoned: the healthy event imports too');
  assert.equal(good.recurrence.count, 2);
});

// ---------------------------------------------------------------- 10b. unknown/duplicate RRULE parts

test('unknown and duplicated RRULE parts are reported, never silently ignored', () => {
  const unknown = CAL([
    'BEGIN:VEVENT', 'UID:v3-unknown-part', 'SUMMARY:Unknown part',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;FOO=1',
    'END:VEVENT',
  ].join('\r\n'));
  const p1 = parseICS(unknown);
  assert.equal(p1.events.length, 1, 'the event survives an unknown part');
  assert.ok(p1.issues.some((i) => /rrule/i.test(i.code)),
    `an unknown RRULE part must be reported, got ${JSON.stringify(p1.issues)}`);

  const dupPart = CAL([
    'BEGIN:VEVENT', 'UID:v3-dup-part', 'SUMMARY:Dup part',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=3;COUNT=4',
    'END:VEVENT',
  ].join('\r\n'));
  const p2 = parseICS(dupPart);
  assert.equal(p2.events.length, 1, 'the event survives a duplicated part');
  assert.ok(p2.issues.some((i) => /rrule/i.test(i.code)),
    `a duplicated RRULE part must be reported, not last-wins silently, got ${JSON.stringify(p2.issues)}`);

  const dupLine = CAL([
    'BEGIN:VEVENT', 'UID:v3-dup-line', 'SUMMARY:Dup line',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=2',
    'RRULE:FREQ=DAILY;COUNT=3',
    'END:VEVENT',
  ].join('\r\n'));
  const p3 = parseICS(dupLine);
  assert.equal(p3.events.length, 1);
  assert.ok(p3.issues.some((i) => /rrule/i.test(i.code)),
    `two RRULE lines must be reported, got ${JSON.stringify(p3.issues)}`);
});
});

describe("ics-reference", async () => {

// Original MIT synthetic fixtures modelled on Google Calendar exports.
function fixture(name) {
  return readFileSync(new URL(`../fixtures/ics/${name}`, import.meta.url), 'utf8');
}

test('Google reference: daily event keeps identity, timezone and open-ended recurrence', () => {
  const parsed = parseICS(fixture('google-daily.ics'));
  assert.equal(parsed.events.length, 1);
  const event = parsed.events[0];
  assert.equal(event.uid, 'daily-standup@calloy.test');
  assert.equal(event.title, 'Every day recurring');
  assert.equal(event.zone, 'America/Los_Angeles');
  assert.equal(event.start, '2012-08-01T12:00:00Z');
  assert.equal(event.end, '2012-08-01T13:00:00Z');
  assert.equal(event.recurrence.freq, 'daily');
  assert.ok(!('until' in event.recurrence) && !('count' in event.recurrence));

  const imported = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const saved = normalize(parseDocument(serialize(normalize(imported.doc))));
  const model = buildModel(saved, { start: '2027-03-01', endExclusive: '2027-03-04' }, {
    zone: 'America/Los_Angeles', now: Date.parse('2027-03-01T00:00:00Z'),
  });
  assert.deepEqual(model.occurrences.map(occurrence => occurrence.key), [
    '2027-03-01T05:00', '2027-03-02T05:00', '2027-03-03T05:00',
  ].map(start => `${saved.events[0].id}@${start}`),
  'the 2012 anchor still produces daily local starts in 2027 after native save/reload');
});

test('Google reference: birthday dates and recurrence exception keys parse', () => {
  const parsed = parseICS(fixture('google-birthday.ics'));
  assert.equal(parsed.events.length, 1);
  const event = parsed.events[0];
  assert.equal(event.uid, '2014_BIRTHDAY_calloy@calloy.test');
  assert.equal(event.allDay, true);
  assert.equal(event.start, '2014-12-10');
  // CALloy stores inclusive all-day end dates; ICS DTEND is exclusive.
  assert.equal(event.end, '2014-12-10');
  assert.deepEqual(event.rdates, ['2015-12-10', '2016-12-10']);
  assert.deepEqual(parsed.exceptions.map(exception => exception.key), [
    '2012-12-10', '2013-12-10', '2014-12-10',
  ]);
  for (const exception of parsed.exceptions) {
    assert.equal(exception.uid, 'BIRTHDAY_calloy@calloy.test');
    assert.equal(exception.allDay, true);
    assert.equal(exception.patch.start, exception.key);
    assert.equal(exception.patch.title, event.title);
  }
  // Practical check: imported birthday renders on its anchor and RDATEs and survives export/re-import.
  const imported = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const saved = normalize(parseDocument(serialize(normalize(imported.doc))));
  const model = buildModel(saved, { start: '2014-12-01', endExclusive: '2017-01-01' }, { zone: 'UTC' });
  assert.deepEqual(model.occurrences.map((o) => o.firstDay), ['2014-12-10', '2015-12-10', '2016-12-10']);
  const reimported = importInto(saved, parseICS(serializeICS(saved).text));
  assert.equal(reimported.added.events.length, 0);
  assert.equal(reimported.updated.events.length, 0);
});

for (const name of ['google-daily.ics', 'google-birthday.ics']) {
  test(`Google reference: ${name} master identity survives native save and ICS export`, () => {
    const parsed = parseICS(fixture(name));
    const imported = importInto(emptyDocument(), parsed);
    assert.equal(imported.added.events.length, 1);
    const saved = normalize(parseDocument(serialize(normalize(imported.doc))));
    assert.equal(saved.events[0].ics.uid, parsed.events[0].uid);
    assert.notEqual(saved.events[0].id, parsed.events[0].uid);
    const exported = parseICS(serializeICS(saved).text);
    assert.equal(exported.events.length, 1);
    assert.equal(exported.events[0].uid, parsed.events[0].uid);
    assert.equal(exported.events[0].start, parsed.events[0].start);
    assert.equal(exported.events[0].end, parsed.events[0].end);
    assert.equal(exported.events[0].allDay, parsed.events[0].allDay);
  });
}

test('Google reference: VTIMEZONE parts raise no spurious unsupported-component notices', () => {
  const parsed = parseICS(fixture('google-daily.ics'));
  const components = parsed.issues.filter((i) => i.code === 'ics_unsupported_component');
  assert.deepEqual(components, [], `unexpected notices: ${JSON.stringify(components)}`);
  // Open-ended recurrence and relative VALARM reminders are now imported.
  const codes = parsed.issues.map((i) => i.code);
  assert.ok(!codes.includes('ics_unbounded_rrule'), 'a supported open-ended rule must not be reported as lost');
  assert.ok(Array.isArray(parsed.events[0].reminders) && parsed.events[0].reminders.length > 0, 'relative VALARM imported as passive reminder');
});

test('Stray STANDARD/DAYLIGHT outside VTIMEZONE and other unknown components are still reported', () => {
  const text = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//test//EN',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0000',
    'TZOFFSETTO:+0000',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:+0000',
    'TZOFFSETTO:+0100',
    'END:DAYLIGHT',
    'BEGIN:VJOURNAL',
    'UID:j@test',
    'END:VJOURNAL',
    'BEGIN:X-FOO',
    'END:X-FOO',
    'END:VCALENDAR',
  ].join('\r\n');
  const parsed = parseICS(text);
  const messages = parsed.issues
    .filter((i) => i.code === 'ics_unsupported_component')
    .map((i) => i.message)
    .sort();
  assert.deepEqual(messages, [
    'DAYLIGHT components are not imported.',
    'STANDARD components are not imported.',
    'VJOURNAL components are not imported (the planner has no journal).',
    'X-FOO components are not imported.',
  ]);
});

});

describe("ics-rule-dedup", async () => {
/**
 * ics-rule-dedup.test.js — duplicate-signature tests for the v3 recurrence integration.
 *
 * Scope: the ADDITIVE duplicate policy now ranks recurrence through the shared ruleSignature of
 * each item's projected rule (actual anchor + effective placement zone). These tests pin the
 * gaps the acceptance files do not:
 *   - a one-off and a COUNT=1 series stay distinct items in both directions,
 *   - an exact UTC cutoff on an unknown-zone item with a native anchor never crashes the
 *     signature path (the placement zone is inferred, not defaulted),
 *   - the effective-end rank uses the item's PLACEMENT zone, not a UTC default,
 *   - repeated imports of a raw document with a mutable recurrence object never reuse a stale
 *     projection, and the caller's stored data comes back unmutated.
 *
 * Every wire string is hand-authored here; expected ranks are hand-computed in comments. Only
 * public surface is used: parseICS, importInto, serializeICS is untouched, helpers build native
 * docs. No rule-core calls produce expectations.
 */

const CAL = (body) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ics-rule-dedup//EN', body, 'END:VCALENDAR']
    .join('\r\n');

const eventIcs = ({ uid, title, start, end, rrule }) =>
  CAL([
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`,
    `DTSTART:${start}`, `DTEND:${end}`,
    rrule ? `RRULE:${rrule}` : null,
    'END:VEVENT',
  ].filter(Boolean).join('\r\n'));

// ---------------------------------------------------------------- 1. one-off vs COUNT1

test('a one-off and a COUNT=1 series remain distinct in both directions', () => {
  const oneOff = docWith({
    settings: { timezone: 'UTC' },
    events: [{
      id: 'o', title: 'T', allDay: false, zone: 'UTC',
      start: '2027-03-01T09:00:00Z', end: '2027-03-01T10:00:00Z', recurrence: null,
    }],
  });
  const count1 = docWith({
    settings: { timezone: 'UTC' },
    events: [timedEvent({
      id: 'c', title: 'T', start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', count: 1 },
    })],
  });

  const a = importInto(oneOff, parseICS(eventIcs({
    uid: 'd1', title: 'T', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;COUNT=1',
  })));
  assert.equal(a.added.events.length, 1, 'a counted series is not a one-off');

  const b = importInto(count1, parseICS(eventIcs({
    uid: 'd2', title: 'T', start: '20270301T090000Z', end: '20270301T100000Z',
  })));
  assert.equal(b.added.events.length, 1, 'a one-off is not a counted series');

  const c = importInto(count1, parseICS(eventIcs({
    uid: 'd3', title: 'T', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;COUNT=1',
  })));
  assert.equal(c.added.events.length, 0);
  assert.equal(c.skipped.length, 1);
  assert.equal(c.skipped[0].reason, 'duplicate', 'the identical COUNT1 twin is still a duplicate');
});

// ---------------------------------------------------------------- 2. unknown zone never crashes

test('an exact UTC cutoff on an unknown-zone item with a native anchor imports without crashing', () => {
  // Zone 'Custom/X' is not resolvable; the placement zone is inferred from the stored anchor
  // (09:00 local against the 14:00Z start -> UTC-5). The signature must compile the exact
  // cutoff against that inferred zone — never the raw name, never a viewer default.
  const doc = docWith({
    settings: { timezone: 'UTC' },
    events: [{
      id: 'x', title: 'X', allDay: false, zone: 'Custom/X',
      start: '2027-03-01T14:00:00Z', end: '2027-03-01T15:00:00Z',
      recurrence: {
        freq: 'daily', until: '2027-03-03T10:00:00Z',
        localStart: '2027-03-01T09:00', localEnd: '2027-03-01T10:00',
      },
    }],
  });
  const before = structuredClone(doc);

  const r = importInto(doc, parseICS(eventIcs({
    uid: 'd4', title: 'One', start: '20270301T090000Z', end: '20270301T100000Z',
  })));
  assert.equal(r.added.events.length, 1, 'the import completes and the one-off is added');
  assert.deepEqual(doc, before, 'the caller’s document is untouched');
});

// ---------------------------------------------------------------- 3. placement-zone rank

test('an exact-until cutoff ranks against the placement zone, not a UTC default', () => {
  // Native item: zone +05:00, anchor 09:00 local = 04:00Z daily starts, exact cutoff
  // 2027-03-03T06:00:00Z. Hand-computed: Mar 3 04:00Z is inside the cutoff, so the last
  // start is Mar 3. A UTC-default rank would place starts at 09:00Z and end the series
  // at Mar 2 — the twin below would then NOT match.
  const doc = docWith({
    settings: { timezone: 'UTC' },
    events: [{
      id: 'f', title: 'F', allDay: false, zone: '+05:00',
      start: '2027-03-01T04:00:00Z', end: '2027-03-01T05:00:00Z',
      recurrence: {
        freq: 'daily', until: '2027-03-03T06:00:00Z',
        localStart: '2027-03-01T09:00', localEnd: '2027-03-01T10:00',
      },
    }],
  });

  // The wire carries the same effective rule through a VTIMEZONE fixed offset (+05:00),
  // so zone, anchor, cutoff and every non-recurrence field agree: a duplicate.
  const vwire = (uid, rrule) => CAL([
    'BEGIN:VTIMEZONE', 'TZID:Weird/Zone', 'BEGIN:STANDARD', 'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0500', 'TZOFFSETTO:+0500', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:F',
    'DTSTART;TZID=Weird/Zone:20270301T090000', 'DTEND;TZID=Weird/Zone:20270301T100000',
    `RRULE:${rrule}`, 'END:VEVENT',
  ].join('\r\n'));

  const same = importInto(doc, parseICS(vwire('d5', 'FREQ=DAILY;UNTIL=20270303T060000Z')));
  assert.equal(same.added.events.length, 0);
  assert.equal(same.skipped.length, 1);
  assert.equal(same.skipped[0].reason, 'duplicate', 'same pattern, same zone-ranked end: duplicate');

  // One hour earlier (03:00Z) excludes the Mar 3 04:00Z start: the last start becomes
  // Mar 2 — a different effective end, so it must be added, not folded in.
  const earlier = importInto(doc, parseICS(vwire('d6', 'FREQ=DAILY;UNTIL=20270303T030000Z')));
  assert.equal(earlier.added.events.length, 1, 'a cutoff one hour short ends the series a day earlier');
  assert.equal(earlier.skipped.length, 0);
});

// ---------------------------------------------------------------- 4. no stale projection

test('repeated imports of a raw doc with a mutable recurrence never reuse a stale projection', () => {
  const doc = docWith({
    settings: { timezone: 'UTC' },
    events: [timedEvent({
      id: 'm', title: 'M', start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', count: 5 },
    })],
  });
  const original = structuredClone(doc);
  const twin = (uid, count) => eventIcs({
    uid, title: 'M', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: `FREQ=DAILY;COUNT=${count}`,
  });

  const first = importInto(doc, parseICS(twin('d7', 5)));
  assert.equal(first.skipped.length, 1, 'the identical COUNT5 twin is a duplicate');
  assert.equal(first.added.events.length, 0);

  // Mutate the SAME recurrence object in place — a projection memoized on the item would
  // still answer count=5 here.
  doc.events[0].recurrence.count = 7;

  const staleProbe = importInto(doc, parseICS(twin('d8', 5)));
  assert.equal(staleProbe.added.events.length, 1,
    'the COUNT5 twin is now a different termination — a stale projection would have skipped it');

  const fresh = importInto(doc, parseICS(twin('d9', 7)));
  assert.equal(fresh.skipped.length, 1, 'the COUNT7 twin matches the mutated rule');
  assert.equal(fresh.skipped[0].reason, 'duplicate');

  assert.deepEqual(doc, { ...original, events: [{ ...original.events[0], recurrence: { ...original.events[0].recurrence, count: 7 } }] },
    'the caller’s stored data changed only where the test itself changed it');
});
});

describe("ics-rule-export", async () => {
/**
 * ics-rule-export.test.js — export-side acceptance tests for the v3 RRULE wire format.
 *
 * Scope of this stage: serializeICS writes the stored v3 rule faithfully — byDay tokens on DAILY
 * and WEEKLY, literal COUNT, non-default WKST, interval>1, open endings with no invented UNTIL,
 * and cutoffs at their exact value:
 *   - A stored exact UTC instant exports as that exact compact wire string, seconds included
 *     (2027-03-10T08:59:59Z -> UNTIL=20270310T085959Z). It never enters a civil-date API and is
 *     never floored (DTSTART/DTSTAMP keep their existing minute handling).
 *   - A native civil DATE cutoff exports as a DATE on an all-day event or date-only task, and as
 *     the UTC instant of 23:59:59 on that date in the item's EFFECTIVE PLACEMENT zone on a timed
 *     event/task — DST days land on the right UTC second (LA Mar 15 2027 -> 20270316T065959Z).
 *   - A civil cutoff too extreme for four-digit UTC years is reported, never silently floored.
 *   - serializeICS never mutates the caller's document.
 *
 * Expected wire strings are hand-authored here (offsets computed by hand, not by calling the
 * core/compiler). Dedup/signature behaviour is a LATER stage and is not tested here. UID,
 * override and metadata regressions are covered by ics-identity/ics-metadata/ics.test.js.
 */

const NOW = Date.parse('2027-01-01T00:00:00Z');
const CTX = { zone: 'UTC', now: NOW };

const rruleLine = (text) => text.split('\r\n').find((l) => l.startsWith('RRULE:'));

const deepFreeze = (obj) => {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
};

// ------------------------------------------------------------- 1. all-day weekly, open-ended

test('an open-ended all-day weekly rule exports BYDAY tokens and no end', () => {
  const doc = docWith({
    events: [{
      id: 'e_open', title: 'Open all-day', allDay: true,
      start: '2027-03-03', end: '2027-03-03',
      recurrence: { freq: 'weekly', interval: 1, byDay: ['MO', 'WE'] },
    }],
  });
  const { text, warnings } = serializeICS(doc, { now: NOW });
  assert.ok(rruleLine(text).startsWith('RRULE:'), 'the rule is written');
  assert.equal(rruleLine(text), 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
    'open-ended: no invented UNTIL, no COUNT');
  // (The zone-less exportZone notice is pre-existing behaviour for zone-less items, not rule-related.)
  assert.ok(!warnings.some((w) => /RRULE|BYDAY|UNTIL|COUNT/i.test(w)),
    `no rule complaints, got ${JSON.stringify(warnings)}`);
});

// ------------------------------------------------------------- 2. daily BYDAY + COUNT

test('BYDAY on a daily rule exports as tokens, sorted, with a literal COUNT', () => {
  const doc = docWith({
    events: [timedEvent({
      id: 'e_daily_byday', title: 'Daily by day',
      start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', byDay: ['WE', 'MO'], count: 5 },
    })],
  });
  const { text } = serializeICS(doc, { now: NOW });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY;BYDAY=MO,WE;COUNT=5',
    'BYDAY is canonical MO..SU order; COUNT stays COUNT');
});

// ------------------------------------------------------------- 3. literal COUNT / INTERVAL

test('COUNT=5000 and INTERVAL=31 export literally', () => {
  const doc = docWith({
    events: [timedEvent({
      id: 'e_big', title: 'Big count',
      start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', interval: 31, count: 5000 },
    })],
  });
  const { text, warnings } = serializeICS(doc, { now: NOW });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY;INTERVAL=31;COUNT=5000',
    'nothing is enumerated, clamped or converted');
  assert.deepEqual(warnings, []);
});

// ------------------------------------------------------------- 4. WKST

test('a non-default WKST exports; the MO default stays off the wire', () => {
  const su = docWith({
    events: [timedEvent({
      id: 'e_su', title: 'Biweekly SU',
      start: '1997-08-05T09:00', end: '1997-08-05T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', interval: 2, wkst: 'SU', byDay: ['SU', 'TU'], count: 4 },
    })],
  });
  assert.equal(rruleLine(serializeICS(su, { now: NOW }).text),
    'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU;COUNT=4');

  const mo = docWith({
    events: [timedEvent({
      id: 'e_mo', title: 'Weekly MO',
      start: '1997-08-05T09:00', end: '1997-08-05T10:00', zone: 'UTC',
      recurrence: { freq: 'weekly', wkst: 'MO', byDay: ['TU'] },
    })],
  });
  const line = rruleLine(serializeICS(mo, { now: NOW }).text);
  assert.equal(line, 'RRULE:FREQ=WEEKLY;BYDAY=TU', 'WKST=MO is the RFC default and is omitted');
});

// ------------------------------------------------------------- 5. exact UTC UNTIL seconds

test('an exact stored UTC cutoff exports to the second and reimports unchanged', () => {
  const doc = normalize({
    ...emptyDocument({ zone: 'UTC' }),
    events: [timedEvent({
      id: 'e_secs', title: 'Second cutoff',
      start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', until: '2027-03-10T08:59:59Z' },
    })],
  }, [], CTX);

  const { text } = serializeICS(doc, { now: NOW + 37_000 });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z',
    'the cutoff keeps its seconds on the wire — never floored into a date');
  // DTSTAMP keeps the exporter's existing minute handling (fixed clock, :37s dropped).
  assert.ok(text.includes('DTSTAMP:20270101T000000Z'), 'DTSTAMP is unchanged minute-stamped');

  const parsed = parseICS(text);
  const imp = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const back = normalize(imp.doc, [], CTX);
  assert.equal(back.events[0].recurrence.until, '2027-03-10T08:59:59Z',
    'export/reimport keeps the exact second cutoff');
});

// ------------------------------------------------------------- 6. civil cutoffs: DATE vs placement-zone UTC

test('a native civil cutoff exports DATE on all-day/date-task and 23:59:59Z in the placement zone when timed', () => {
  // All-day event: civil DATE, no conversion.
  const allDay = docWith({
    events: [{
      id: 'e_ad', title: 'All-day civil until', allDay: true,
      start: '2027-03-01', end: '2027-03-01',
      recurrence: { freq: 'daily', until: '2027-03-05' },
    }],
  });
  assert.equal(rruleLine(serializeICS(allDay, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270305');

  // Date-only task: civil DATE too.
  const dateTask = docWith({
    tasks: [timedTask({
      id: 't_civil', title: 'Date task civil until', dueDate: '2027-03-01',
      recurrence: { freq: 'daily', until: '2027-03-05' },
    })],
  });
  assert.equal(rruleLine(serializeICS(dateTask, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270305');

  // Timed UTC event: 23:59:59 on the civil day, in its placement zone (UTC).
  const timedUtc = docWith({
    events: [timedEvent({
      id: 'e_utc', title: 'UTC timed civil until',
      start: '2027-03-01T09:00', end: '2027-03-01T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', until: '2027-03-05' },
    })],
  });
  assert.equal(rruleLine(serializeICS(timedUtc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270305T235959Z');

  // Timed VTODO in UTC: same end-of-civil-day instant.
  const timedTaskDoc = docWith({
    tasks: [timedTask({
      id: 't_utc', title: 'UTC task civil until', dueDate: '2027-03-05', dueTime: '09:00', zone: 'UTC',
      recurrence: { freq: 'daily', until: '2027-03-05' },
    })],
  });
  assert.equal(rruleLine(serializeICS(timedTaskDoc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270305T235959Z');
});

test('a DST day exports the post-switch offset: LA Mar 15 2027 ends 20270316T065959Z', () => {
  // Hand-computed: DST started Mar 14 2027, so Mar 15 23:59:59 is PDT (UTC-7);
  // 23:59:59-07:00 = 2027-03-16T06:59:59Z.
  const doc = docWith({
    events: [timedEvent({
      id: 'e_dst', title: 'LA morning walk',
      start: '2027-03-15T09:00', end: '2027-03-15T10:00', zone: 'America/Los_Angeles',
      recurrence: { freq: 'daily', until: '2027-03-15' },
    })],
  });
  assert.equal(rruleLine(serializeICS(doc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270316T065959Z',
    'the cutoff uses the placement zone, not a pre-DST offset and not a bare DATE');
});

test('a zone-less timed item takes the calendar zone as its placement for the cutoff', () => {
  // docWith's settings.timezone is America/New_York. Hand-computed: Mar 15 2027 is EDT (UTC-4),
  // so 23:59:59 EDT = 2027-03-16T03:59:59Z — not a blind UTC end-of-day.
  const doc = docWith({
    events: [{
      id: 'e_floating', title: 'Zone-less timed', allDay: false,
      start: '2027-03-15T13:00:00Z', end: '2027-03-15T14:00:00Z', zone: null,
      recurrence: { freq: 'daily', until: '2027-03-15' },
    }],
  });
  assert.equal(rruleLine(serializeICS(doc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20270316T035959Z');
});

test('a civil cutoff before a late-night DST gap does not admit an extra next-day start', () => {
  // Nuuk skips Mar 27 23:00..23:59. Its last real second that day is
  // Mar 27 22:59:59 at UTC-2, hence Mar 28 00:59:59Z, not 01:59:59Z.
  const ctx = { zone: 'UTC', now: NOW };
  const doc = normalize({
    ...emptyDocument(ctx),
    events: [timedEvent({
      id: 'e_nuuk_gap', title: 'Nuuk early start', zone: 'America/Nuuk',
      start: '2027-03-20T00:30', end: '2027-03-20T01:00',
      recurrence: { freq: 'daily', until: '2027-03-27' },
    })],
  }, [], ctx);
  const { text, warnings } = serializeICS(doc, { now: NOW });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY;UNTIL=20270328T005959Z');
  assert.deepEqual(warnings, []);
  const reloaded = normalize(importInto(emptyDocument(ctx), parseICS(text)).doc, [], ctx);
  const starts = data => buildModel(data, {
    start: '2027-03-26', endExclusive: '2027-03-30',
  }, ctx).occurrences.map(({ key, itemId }) => key.slice(itemId.length + 1));
  const expected = ['2027-03-26T00:30', '2027-03-27T00:30'];
  assert.deepEqual(starts(doc), expected);
  assert.deepEqual(starts(reloaded), expected, 'export must not create a Mar 28 occurrence');
});

test('a civil cutoff includes the later pass through a late-night DST fold', () => {
  // Nuuk repeats 23:00..23:59 on Oct 30. The last pass is UTC-2, so the
  // whole day ends Oct 31 01:59:59Z, not at the earlier 00:59:59Z pass.
  const doc = docWith({
    events: [timedEvent({
      id: 'e_nuuk_fold', title: 'Nuuk autumn', zone: 'America/Nuuk',
      start: '2027-10-20T00:30', end: '2027-10-20T01:00',
      recurrence: { freq: 'daily', until: '2027-10-30' },
    })],
  });
  assert.equal(rruleLine(serializeICS(doc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=20271031T015959Z');
});

// ------------------------------------------------------------- 7. extreme cutoffs are reported

test('a civil cutoff beyond four-digit UTC years is reported, never floored or clamped', () => {
  // 9999-12-31 23:59:59 PST is 10000-01-01T07:59:59Z — no strict ICS UTC form exists.
  const doc = docWith({
    events: [timedEvent({
      id: 'e_extreme', title: 'Extreme cutoff',
      start: '2027-03-15T09:00', end: '2027-03-15T10:00', zone: 'America/Los_Angeles',
      recurrence: { freq: 'daily', until: '9999-12-31' },
    })],
  });
  const { text, warnings } = serializeICS(doc, { now: NOW });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY',
    'the unencodable cutoff is omitted rather than silently moved');
  assert.ok(warnings.some((w) => w.includes('9999-12-31') && /not exported/.test(w)),
    `a concrete blocker is reported, got ${JSON.stringify(warnings)}`);

  // The same date in UTC IS encodable: 9999-12-31T23:59:59Z stays four-digit.
  const utc = docWith({
    events: [timedEvent({
      id: 'e_extreme_utc', title: 'Extreme UTC cutoff',
      start: '2027-03-15T09:00', end: '2027-03-15T10:00', zone: 'UTC',
      recurrence: { freq: 'daily', until: '9999-12-31' },
    })],
  });
  assert.equal(rruleLine(serializeICS(utc, { now: NOW }).text),
    'RRULE:FREQ=DAILY;UNTIL=99991231T235959Z');
});

// ------------------------------------------------------------- 8. the caller's document is untouched

test('serializeICS does not mutate the document, even a frozen one', () => {
  const doc = docWith({
    events: [timedEvent({
      id: 'e_frozen', title: 'Frozen LA',
      start: '2027-03-15T09:00', end: '2027-03-15T10:00', zone: 'America/Los_Angeles',
      recurrence: { freq: 'daily', until: '2027-03-15' },
    })],
  });
  const before = structuredClone(doc);
  deepFreeze(doc); // any write attempt throws in strict mode
  const { text } = serializeICS(doc, { now: NOW });
  assert.equal(rruleLine(text), 'RRULE:FREQ=DAILY;UNTIL=20270316T065959Z');
  assert.deepEqual(doc, before, 'the frozen document came back unchanged');
});
});

describe("ics-rule-import", async () => {
/**
 * ics-rule-import.test.js — import-only acceptance tests for the strict v3 RRULE wire parse.
 *
 * Scope of this stage: parseICS -> importInto -> normalize (native reload where noted) and
 * buildModel for view generation. Export/signature behaviour is a later stage and is NOT tested
 * here; the end-to-end file ics-recurrence-v3.test.js stays partly red until then.
 *
 * The contract these tests pin:
 *   - RRULE parses into shared-core v3 parts { freq daily|weekly, interval 1..2147483647,
 *     byDay MO..SU (daily or weekly), wkst (any weekday token), count OR until OR neither }.
 *   - COUNT stays literal; INTERVAL is not clamped to 30; open-ended rules are accepted.
 *   - A UTC UNTIL keeps its exact seconds ('2027-03-10T08:59:59Z'); a plain-date UNTIL stays a
 *     civil date (ics_bad_until notice on a timed series); an instant UNTIL on a civil
 *     all-day/date-only anchor is refused (ics_unsupported_rrule) and the item stays a one-off.
 *   - Rules are validated against the item's REAL anchor and zone: a cutoff before the actual
 *     first start is fatal even when only the zone reveals it; a healthy sibling always survives.
 *   - Unknown, duplicated and malformed RRULE parts and multiple RRULE lines are reported and
 *     never silently ignored; the item survives as a one-off and the import never throws.
 *
 * All data is inline synthetic ICS written for this file. Everything runs in UTC except the one
 * America/New_York case that proves the zone reaches the shared-core validation.
 */

const NOW = Date.parse('2027-01-01T00:00:00Z');
const CTX = { zone: 'UTC', now: NOW };
const NY_CTX = { zone: 'America/New_York', now: NOW };

/** One calendar around one or more component blocks. */
const CAL = (...blocks) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ics-rule-import//EN', ...blocks, 'END:VCALENDAR']
    .join('\r\n');

const vevent = (body) => ['BEGIN:VEVENT', ...(Array.isArray(body) ? body : [body]), 'END:VEVENT'].join('\r\n');
const vtodo = (body) => ['BEGIN:VTODO', ...(Array.isArray(body) ? body : [body]), 'END:VTODO'].join('\r\n');

const codes = (issues) => issues.map((i) => i.code);

/** parseICS -> importInto(empty UTC document) -> normalize. Never throws for one-off items. */
function importOnce(icsText) {
  const parsed = parseICS(icsText);
  const imp = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const doc = normalize(imp.doc, [], CTX);
  return { parsed, imp, doc, issues: [...parsed.issues, ...imp.issues] };
}

const eventOf = (doc, uid) => doc.events.find((e) => e.ics?.uid === uid);
const taskOf = (doc, uid) => doc.tasks.find((t) => t.ics?.uid === uid);
const startDates = (model) => model.occurrences.map((o) => o.start.date);

/** Native save/reload: doc.js serialize -> parseDocument -> normalize. */
const nativeReload = (doc) => normalize(parseDocument(serialize(doc)), [], CTX);

test('open-ended daily and all-day weekly rules import without an end and without complaints', () => {
  const { doc, issues } = importOnce(CAL(
    vevent(['UID:open-daily', 'SUMMARY:Open daily',
      'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
      'RRULE:FREQ=DAILY'].join('\r\n')),
    vevent(['UID:open-weekly', 'SUMMARY:Open weekly',
      'DTSTART;VALUE=DATE:20270303', 'DTEND;VALUE=DATE:20270304',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE'].join('\r\n')),
  ));

  assert.ok(!codes(issues).includes('ics_unbounded_rrule'),
    `an open-ended rule must be accepted, got ${JSON.stringify(codes(issues))}`);

  const daily = eventOf(doc, 'open-daily');
  assert.ok(daily?.recurrence, 'the daily event keeps its recurrence');
  assert.equal(daily.recurrence.freq, 'daily');
  assert.equal(daily.recurrence.interval, 1);
  assert.ok(!('count' in daily.recurrence), 'no COUNT was invented');
  assert.ok(!('until' in daily.recurrence), 'no UNTIL was invented');

  const weekly = eventOf(doc, 'open-weekly');
  assert.ok(weekly?.recurrence, 'the all-day weekly event keeps its recurrence');
  assert.deepEqual(weekly.recurrence.byDay, ['MO', 'WE'], 'byDay stays weekday tokens');
  assert.equal(weekly.recurrence.freq, 'weekly');
  assert.ok(!('count' in weekly.recurrence) && !('until' in weekly.recurrence), 'open-ended stays open-ended');
  assert.ok(!('localStart' in weekly.recurrence), 'a civil all-day anchor stores no local start key');
});

test('COUNT=5000 and INTERVAL=31 stay literal; the view window bounds generation', () => {
  const { doc, issues } = importOnce(CAL(vevent([
    'UID:big-count', 'SUMMARY:Big count',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;INTERVAL=31;COUNT=5000',
  ].join('\r\n'))));

  const ev = eventOf(doc, 'big-count');
  assert.equal(ev.recurrence.count, 5000, 'COUNT is stored literally');
  assert.equal(ev.recurrence.interval, 31, 'INTERVAL above the old 30 limit is stored literally');
  assert.ok(!('until' in ev.recurrence), 'COUNT is not converted into an until');
  const bad = codes(issues).filter((c) => c === 'ics_until_clamped' || c === 'ics_unsupported_rrule'
    || c === 'ics_unbounded_rrule');
  assert.deepEqual(bad, [], `no clamp or enumeration warning, got ${JSON.stringify(codes(issues))}`);

  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-04-15' }, CTX);
  assert.deepEqual(startDates(model), ['2027-03-01', '2027-04-01'],
    'a 31-day interval steps Mar 1 then Apr 1 — generation is bounded by the view, not by 5000 starts');
});

test('DAILY;BYDAY=MO,WE;COUNT=5 from Mon 2027-03-01T09:00Z generates Mar 1, 3, 8, 10, 15', () => {
  const { doc, issues } = importOnce(CAL(vevent([
    'UID:daily-byday', 'SUMMARY:Daily by day',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;BYDAY=MO,WE;COUNT=5',
  ].join('\r\n'))));

  const ev = eventOf(doc, 'daily-byday');
  assert.ok(ev.recurrence, 'BYDAY on a daily rule is accepted');
  assert.deepEqual([...ev.recurrence.byDay].sort(), ['MO', 'WE']);
  assert.equal(ev.recurrence.count, 5);

  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.deepEqual(startDates(model), ['2027-03-01', '2027-03-03', '2027-03-08', '2027-03-10', '2027-03-15'],
    'Monday is occurrence 1; the MO/WE cycle then lands on Mar 3, 8, 10, 15');
  assert.ok(!codes(issues).includes('ics_unsupported_rrule'),
    `the rule must import cleanly, got ${JSON.stringify(codes(issues))}`);
});

test('WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU;COUNT=4 from 1997-08-05T09:00Z generates Aug 5, 17, 19, 31', () => {
  const { doc } = importOnce(CAL(vevent([
    'UID:biweekly-su', 'SUMMARY:Biweekly Sunday-week',
    'DTSTART:19970805T090000Z', 'DTEND:19970805T100000Z',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU;COUNT=4',
  ].join('\r\n'))));

  const ev = eventOf(doc, 'biweekly-su');
  assert.ok(ev.recurrence, 'WKST=SU on a weekly INTERVAL=2 rule is accepted');
  assert.equal(ev.recurrence.wkst, 'SU');
  assert.equal(ev.recurrence.interval, 2);
  assert.deepEqual([...ev.recurrence.byDay].sort(), ['SU', 'TU']);
  assert.equal(ev.recurrence.count, 4);

  const model = buildModel(doc, { start: '1997-08-01', endExclusive: '1997-09-15' }, CTX);
  assert.deepEqual(startDates(model), ['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31'],
    'SU-started weeks two apart hold Tue Aug 5, then Sun Aug 17 + Tue Aug 19, then Sun Aug 31');
});

test('an exact UTC UNTIL keeps its seconds, yields nine starts, and survives a native reload', () => {
  const { doc, issues } = importOnce(CAL(vevent([
    'UID:until-seconds', 'SUMMARY:Until seconds',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z',
  ].join('\r\n'))));

  const ev = eventOf(doc, 'until-seconds');
  assert.equal(ev.recurrence.until, '2027-03-10T08:59:59Z',
    'the cutoff is stored to the second — never floored into a civil date');
  assert.ok(!codes(issues).includes('ics_unsupported_rrule'),
    `a valid UTC UNTIL must import cleanly, got ${JSON.stringify(codes(issues))}`);

  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.equal(model.occurrences.length, 9, 'nine starts: Mar 1 through Mar 9 (Mar 10 09:00Z is past the cutoff)');
  assert.equal(startDates(model).at(-1), '2027-03-09');

  const reloaded = nativeReload(doc);
  assert.equal(eventOf(reloaded, 'until-seconds').recurrence.until, '2027-03-10T08:59:59Z',
    'native save/reload keeps the exact cutoff');
});

test('a date-only UNTIL stays a civil date: ics_bad_until on a timed series, silent on all-day', () => {
  const timed = importOnce(CAL(vevent([
    'UID:until-date-timed', 'SUMMARY:Until date timed',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;UNTIL=20270305',
  ].join('\r\n'))));
  const tEv = eventOf(timed.doc, 'until-date-timed');
  assert.equal(tEv.recurrence.until, '2027-03-05', 'the civil date is kept as-is, no conversion');
  assert.ok(codes(timed.issues).includes('ics_bad_until'),
    `a date-only UNTIL on a timed series is reported, got ${JSON.stringify(codes(timed.issues))}`);
  const tModel = buildModel(timed.doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.deepEqual(startDates(tModel), ['2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05']);

  const allDay = importOnce(CAL(vevent([
    'UID:until-date-allday', 'SUMMARY:Until date all-day',
    'DTSTART;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270302',
    'RRULE:FREQ=DAILY;UNTIL=20270305',
  ].join('\r\n'))));
  const aEv = eventOf(allDay.doc, 'until-date-allday');
  assert.equal(aEv.recurrence.until, '2027-03-05', 'the all-day cutoff stays civil');
  assert.ok(!codes(allDay.issues).includes('ics_bad_until'),
    `a date-only UNTIL on an all-day series is the right type, got ${JSON.stringify(codes(allDay.issues))}`);
  assert.ok(!codes(allDay.issues).includes('ics_unsupported_rrule'));
});

test('an instant UNTIL on an all-day anchor is refused; the item and a healthy sibling survive', () => {
  const { doc, issues } = importOnce(CAL(
    vevent(['UID:allday-instant-until', 'SUMMARY:All-day instant until',
      'DTSTART;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270302',
      'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z'].join('\r\n')),
    vevent(['UID:sibling-ok', 'SUMMARY:Sibling ok',
      'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
      'RRULE:FREQ=DAILY;COUNT=2'].join('\r\n')),
  ));

  assert.ok(codes(issues).includes('ics_unsupported_rrule'),
    `an instant UNTIL cannot anchor a civil all-day series, got ${JSON.stringify(codes(issues))}`);
  const refused = eventOf(doc, 'allday-instant-until');
  assert.ok(refused, 'the item itself survives');
  assert.equal(refused.recurrence, null, 'the rule is refused; the item stays a one-off');

  const sibling = eventOf(doc, 'sibling-ok');
  assert.ok(sibling?.recurrence, 'the healthy sibling keeps its rule');
  assert.equal(sibling.recurrence.count, 2);
});

test('a cutoff one second before the real first start is fatal — only the zone reveals it', () => {
  // 2027-03-01 09:00 in New York is 14:00Z (EST). A UTC-blind check would call 13:59:59Z fine
  // against a "09:00" anchor; the shared core with the real zone must refuse the rule.
  const { doc, issues } = importOnce(CAL(
    vevent(['UID:ny-before-start', 'SUMMARY:NY before start',
      'DTSTART;TZID=America/New_York:20270301T090000', 'DTEND;TZID=America/New_York:20270301T100000',
      'RRULE:FREQ=DAILY;UNTIL=20270301T135959Z'].join('\r\n')),
    vevent(['UID:ny-sibling', 'SUMMARY:NY sibling',
      'DTSTART;TZID=America/New_York:20270301T090000', 'DTEND;TZID=America/New_York:20270301T100000',
      'RRULE:FREQ=DAILY;COUNT=2'].join('\r\n')),
  ));

  assert.ok(codes(issues).includes('ics_unsupported_rrule'),
    `the zone-aware before-anchor cutoff must be refused, got ${JSON.stringify(codes(issues))}`);
  const refused = eventOf(doc, 'ny-before-start');
  assert.ok(refused, 'the item survives');
  assert.equal(refused.recurrence, null, 'the rule is refused; the item stays a one-off');
  assert.ok(eventOf(doc, 'ny-sibling')?.recurrence, 'the healthy NY sibling keeps its rule');
});

test('a zone cutoff lands where the REAL local anchor says: one occurrence, not two', () => {
  // Cutoff 2027-03-02T12:00:00Z = 07:00 EST on Mar 2 — before the Mar 2 09:00 local start
  // (14:00Z) but after "12:00Z" on a naive UTC clock. Zone-aware: only Mar 1 survives.
  const { doc } = importOnce(CAL(vevent([
    'UID:ny-cutoff', 'SUMMARY:NY cutoff',
    'DTSTART;TZID=America/New_York:20270301T090000', 'DTEND;TZID=America/New_York:20270301T100000',
    'RRULE:FREQ=DAILY;UNTIL=20270302T120000Z',
  ].join('\r\n'))));

  const ev = eventOf(doc, 'ny-cutoff');
  assert.equal(ev.recurrence.until, '2027-03-02T12:00:00Z');
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-10' }, NY_CTX);
  assert.deepEqual(startDates(model), ['2027-03-01'],
    'Mar 1 09:00 EST (14:00Z) is inside the cutoff; Mar 2 09:00 EST (14:00Z) is not');
});

test('VTODO rules: date-only stays civil, timed keeps localDue and the exact cutoff', () => {
  const { doc } = importOnce(CAL(
    vtodo(['UID:task-civil', 'SUMMARY:Task civil',
      'DUE;VALUE=DATE:20270301',
      'RRULE:FREQ=DAILY;COUNT=2'].join('\r\n')),
    vtodo(['UID:task-byday', 'SUMMARY:Task by day',
      'DUE:20270302T090000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3'].join('\r\n')),
    vtodo(['UID:task-until', 'SUMMARY:Task until',
      'DUE:20270302T090000Z',
      'RRULE:FREQ=DAILY;UNTIL=20270310T085959Z'].join('\r\n')),
  ));

  const civil = taskOf(doc, 'task-civil');
  assert.equal(civil.due, '2027-03-01', 'a date-only due stays a civil date');
  assert.deepEqual(
    { freq: civil.recurrence.freq, interval: civil.recurrence.interval, count: civil.recurrence.count },
    { freq: 'daily', interval: 1, count: 2 });
  assert.ok(!('localDue' in civil.recurrence), 'a civil anchor stores no local due key');
  assert.ok(!('until' in civil.recurrence));
  const civilModel = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-10' }, CTX);
  assert.deepEqual(civilModel.occurrences.filter((o) => o.itemId === civil.id).map((o) => o.start.date),
    ['2027-03-01', '2027-03-02']);

  const byday = taskOf(doc, 'task-byday');
  assert.equal(byday.recurrence.localDue, '2027-03-02T09:00', 'the timed anchor is kept');
  assert.deepEqual([...byday.recurrence.byDay].sort(), ['TU']);
  assert.equal(byday.recurrence.count, 3);
  const bydayModel = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.deepEqual(bydayModel.occurrences.filter((o) => o.itemId === byday.id).map((o) => o.start.date),
    ['2027-03-02', '2027-03-09', '2027-03-16']);

  const untilTask = taskOf(doc, 'task-until');
  assert.equal(untilTask.recurrence.until, '2027-03-10T08:59:59Z', 'the exact UTC cutoff survives on a task');
  assert.equal(untilTask.recurrence.localDue, '2027-03-02T09:00');
  const untilModel = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-31' }, CTX);
  assert.equal(untilModel.occurrences.filter((o) => o.itemId === untilTask.id).length, 8,
    'Mar 2 through Mar 9 — Mar 10 09:00Z is past the 08:59:59Z cutoff');
});

test('malformed wire parts are each reported and the item survives as a one-off', () => {
  const badRules = [
    'FREQ=DAILY;COUNT=abc',
    'FREQ=DAILY;COUNT=3.5',
    'FREQ=DAILY;COUNT=1e3',
    'FREQ=DAILY;INTERVAL=0',
    'FREQ=DAILY;INTERVAL=-2',
    'FREQ=DAILY;INTERVAL=2147483648',
    'FREQ=DAILY;BYDAY=2MO',
    'FREQ=DAILY;BYDAY=',
    'FREQ=DAILY;BYDAY=MO,,WE',
    'FREQ=DAILY;FOO=1',
    'FREQ=DAILY;COUNT=3;COUNT=4',
    'FREQ=HOURLY;INTERVAL=2',
    'FREQ=DAILY;BYSETPOS=1',
    'COUNT=3',
    'FREQ=DAILY;UNTIL=garbage',
    'FREQ=DAILY;UNTIL=20271340',
    'FREQ=DAILY;UNTIL=20270310T085959',
  ];
  badRules.forEach((rule, i) => {
    const uid = `bad-${i}`;
    const { doc, issues } = importOnce(CAL(vevent([
      `UID:${uid}`, 'SUMMARY:Bad rule',
      'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
      `RRULE:${rule}`,
    ].join('\r\n'))));
    assert.ok(codes(issues).includes('ics_unsupported_rrule'),
      `RRULE "${rule}" must be reported, got ${JSON.stringify(codes(issues))}`);
    const ev = eventOf(doc, uid);
    assert.ok(ev, `the item survives RRULE "${rule}"`);
    assert.equal(ev.recurrence, null, `the rule is refused for "${rule}"`);
  });
});

test('COUNT+UNTIL together and multiple RRULE lines are reported; the item stays a one-off', () => {
  const both = importOnce(CAL(vevent([
    'UID:count-and-until', 'SUMMARY:Count and until',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=3;UNTIL=20270305',
  ].join('\r\n'))));
  assert.ok(codes(both.issues).includes('ics_unsupported_rrule'),
    `COUNT+UNTIL must be refused with a clear report, got ${JSON.stringify(codes(both.issues))}`);
  assert.equal(eventOf(both.doc, 'count-and-until').recurrence, null);

  const dupLines = importOnce(CAL(vevent([
    'UID:dup-lines', 'SUMMARY:Duplicate RRULE lines',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T100000Z',
    'RRULE:FREQ=DAILY;COUNT=2',
    'RRULE:FREQ=DAILY;COUNT=3',
  ].join('\r\n'))));
  assert.ok(dupLines.issues.some((i) => /rrule/i.test(i.code)),
    `two RRULE lines must be reported, got ${JSON.stringify(codes(dupLines.issues))}`);
  const ev = eventOf(dupLines.doc, 'dup-lines');
  assert.ok(ev, 'the event survives');
  assert.equal(ev.recurrence, null, 'the recurrence is refused rather than arbitrarily picked');
});
});

describe("ics-signatures-v3", async () => {
/**
 * ics-signatures-v3.test.js — acceptance tests for v3 recurrence duplicate semantics in ICS
 * import/export. Duplicate detection compares the recurrence pattern and effective ending
 * through the shared rule core, without changing stored rules or the additive import policy.
 *
 * The pinned contract:
 *   - The existing conservative title/bounds/zone/task-status duplicate policy stays. No UID
 *     updates and no overwrite policy are introduced: an import never edits a stored item.
 *   - For otherwise identical kind/title/bounds/zone, duplicates are decided by recurrence
 *     PATTERN plus EFFECTIVE termination: a shared ruleSignature over the real anchor and the
 *     placement zone. COUNT skips and moved overrides never affect termination.
 *   - A stored exact UTC UNTIL is never rewritten just to deduplicate.
 *   - A native civil UNTIL on a TIMED series exports as the valid UTC end of that local civil
 *     day (23:59:59) WITHOUT modifying the native doc; re-importing the export into the same
 *     doc adds 0 / skips the duplicate. An all-day DATE UNTIL exports as DATE UNTIL, no
 *     conversion.
 *   - An imported exact UTC UNTIL keeps its seconds, stored as-is.
 *
 * All ICS text is original inline synthetic data written for this file. Zones are explicit
 * (UTC or America/Los_Angeles); nothing falls back to a device default. Expected termination
 * dates are hand-authored, never generated by ruleSignature/compileRule.
 */

const NOW = Date.parse('2027-01-01T00:00:00Z');
const CTX = { zone: 'UTC', now: NOW };

const CAL = (body) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ics-signatures-v3-acceptance//EN', body, 'END:VCALENDAR']
    .join('\r\n');

const eventIcs = ({ uid, title, start, end, rrule }) =>
  CAL([
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`,
    `DTSTART:${start}`, `DTEND:${end}`,
    rrule ? `RRULE:${rrule}` : null,
    'END:VEVENT',
  ].filter(Boolean).join('\r\n'));

/** A native document the planner would store: helpers builders through normalize. */
const nativeDoc = ({ events = [], tasks = [] } = {}) => normalize(
  { ...emptyDocument({ zone: 'UTC' }), events, tasks }, [], CTX);

const dailyUtc = (recurrence) => timedEvent({
  id: 'e_daily', title: 'Standup', start: '2027-03-01T09:00', end: '2027-03-01T10:00',
  zone: 'UTC', recurrence,
});

// ---------------------------------------------------------------- 1. COUNT5 vs COUNT6 vs COUNT5

test('COUNT ranks effective termination: a daily COUNT5 native series adds COUNT6, skips COUNT5', () => {
  const native = nativeDoc({ events: [dailyUtc({ freq: 'daily', count: 5 })] });
  const before = structuredClone(native);

  // COUNT6 from the same anchor/title/bounds/zone ends Mar 6, not Mar 5: NOT a duplicate.
  const count6 = eventIcs({
    uid: 'sig-count6', title: 'Standup', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;COUNT=6',
  });
  const first = importInto(native, parseICS(count6));
  assert.equal(first.added.events.length, 1, 'a different effective end is a different item');
  assert.equal(first.skipped.length, 0);
  assert.equal(first.doc.events.length, 2, 'the COUNT6 event is added beside the native one');

  // COUNT5 ends on the same last start (Mar 5): a duplicate, skipped, doc keeps one event.
  const count5 = eventIcs({
    uid: 'sig-count5', title: 'Standup', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;COUNT=5',
  });
  const second = importInto(native, parseICS(count5));
  assert.equal(second.added.events.length, 0, 'same pattern and same effective end: duplicate');
  assert.equal(second.skipped.length, 1);
  assert.equal(second.skipped[0].reason, 'duplicate');
  assert.equal(second.doc.events.length, 1, 'no second copy is stored');

  // No overwrite policy: the native item is untouched either way.
  assert.deepEqual(native, before, 'both imports leave all native data and anchors unchanged');
});

// ---------------------------------------------------------------- 2. open-ended vs COUNT5

test('an open-ended daily and a COUNT5 daily are different terminations', () => {
  const native = nativeDoc({ events: [dailyUtc({ freq: 'daily', count: 5 })] });
  const openIcs = eventIcs({
    uid: 'sig-open', title: 'Standup', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY',
  });
  const imp = importInto(native, parseICS(openIcs));
  assert.equal(imp.added.events.length, 1, 'no end never equals a counted end');
  assert.equal(imp.skipped.length, 0);
});

// ---------------------------------------------------------------- 3. WEEKLY byDay phasing

test('WEEKLY byDay=MO and byDay=TU from the Tue Mar 2 anchor are different patterns', () => {
  // Both anchors are Tue 2027-03-02, so the first generated occurrence matches; the two
  // single-weekday patterns differ: the native series runs on Mondays, the wire copy on Tuesdays.
  const weeklyIcs = (uid, byDay) => CAL([
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:Team sync',
    'DTSTART:20270302T080000Z', 'DTEND:20270302T090000Z',
    `RRULE:FREQ=WEEKLY;BYDAY=${byDay}`,
    'END:VEVENT',
  ].join('\r\n'));
  const native = nativeDoc({ events: [timedEvent({
    id: 'e_weekly', title: 'Team sync', start: '2027-03-02T08:00', end: '2027-03-02T09:00',
    zone: 'UTC', recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'] },
  })] });
  const imp = importInto(native, parseICS(weeklyIcs('sig-byday-tu', 'TU')));
  assert.equal(imp.added.events.length, 1, 'a different weekday is a different series');
  assert.equal(imp.skipped.length, 0);

  // The identical BYDAY copy is the same pattern and end: duplicate.
  const same = importInto(native, parseICS(weeklyIcs('sig-byday-mo', 'MO')));
  assert.equal(same.added.events.length, 0, 'the identical weekly rule is a duplicate');
  assert.equal(same.skipped.length, 1);
  assert.equal(same.skipped[0].reason, 'duplicate');
});

// ---------------------------------------------------------------- 4. biweekly WKST phasing

test('biweekly BYDAY=TU,SU signs by its real WKST phase: an identical WKST=SU copy skips, WKST=MO adds', () => {
  const biweekly = (uid, wkst) => CAL([
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:Biweekly mix',
    'DTSTART:19970805T090000Z', 'DTEND:19970805T100000Z',
    `RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=${wkst};BYDAY=TU,SU`,
    'END:VEVENT',
  ].join('\r\n'));
  // WKST=SU phases the biweekly weeks from Sunday: starts Aug 5, 17, 19, 31 (hand-computed).
  // WKST=MO phases from Monday: the Aug-week runs Aug 4..10, so the later starts differ.
  const native = nativeDoc({ events: [timedEvent({
    id: 'e_biweekly', title: 'Biweekly mix', start: '1997-08-05T09:00', end: '1997-08-05T10:00',
    zone: 'UTC',
    recurrence: { freq: 'weekly', interval: 2, byDay: ['TU', 'SU'], wkst: 'SU' },
  })] });
  const su = importInto(native, parseICS(biweekly('sig-bw-su', 'SU')));
  assert.equal(su.added.events.length, 0, 'an identical WKST=SU copy is a duplicate');
  assert.equal(su.skipped.length, 1);
  assert.equal(su.skipped[0].reason, 'duplicate');

  const mo = importInto(native, parseICS(biweekly('sig-bw-mo', 'MO')));
  assert.equal(mo.added.events.length, 1, 'WKST=MO generates different starts: not a duplicate');
  assert.equal(mo.skipped.length, 0);
});

// ---------------------------------------------------------------- 5. native civil-until equivalence

test('a native civil-until daily matches imported COUNT5 and an exact UTC cutoff at the same last start', () => {
  // Native: daily 09:00Z with a civil until Mar 5 → generated starts Mar 1..Mar 5, last is
  // Mar 5 at 09:00Z. Hand-authored expectation.
  const native = nativeDoc({ events: [dailyUtc({ freq: 'daily', until: '2027-03-05' })] });
  const before = parseDocument(JSON.stringify(native));

  // Imported COUNT5 ends at the same last start: duplicate.
  const count = importInto(native, parseICS(eventIcs({
    uid: 'sig-civ-count', title: 'Standup', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;COUNT=5',
  })));
  assert.equal(count.added.events.length, 0, 'COUNT5 shares the civil until’s effective end');
  assert.equal(count.skipped.length, 1);
  assert.equal(count.skipped[0].reason, 'duplicate');

  // Imported exact UTC cutoff 09:00:59Z on Mar 5 still includes the Mar 5 09:00:00Z start and
  // excludes Mar 6: same effective end, duplicate. The exact seconds are stored unchanged.
  const untilIcs = eventIcs({
    uid: 'sig-civ-until', title: 'Standup', start: '20270301T090000Z', end: '20270301T100000Z',
    rrule: 'FREQ=DAILY;UNTIL=20270305T090059Z',
  });
  const until = importInto(native, parseICS(untilIcs));
  assert.equal(until.added.events.length, 0, 'the exact cutoff signs the same effective end');
  assert.equal(until.skipped.length, 1);
  assert.equal(until.skipped[0].reason, 'duplicate');
  const added = until.doc.events.filter((e) => e.ics?.uid === 'sig-civ-until');
  assert.equal(added.length, 0, 'a skipped duplicate stores nothing');

  // The exact imported cutoff is never floored: stored in full when it is added on its own.
  const plain = importInto(emptyDocument({ zone: 'UTC' }), parseICS(untilIcs));
  assert.equal(plain.added.events.length, 1);
  const plainDoc = normalize(plain.doc, [], CTX);
  assert.equal(plainDoc.events[0].recurrence.until, '2027-03-05T09:00:59Z',
    'an imported exact UTC UNTIL keeps its seconds, untouched');

  // No UID updates and no overwrite: the native doc is byte-identical after both attempts, and
  // its stored rule is still the civil until with no count added.
  assert.deepEqual(parseDocument(JSON.stringify(native)), before, 'the native doc is not mutated');
  assert.equal(native.events[0].recurrence.until, '2027-03-05', 'the civil until is never rewritten');
  assert.equal(native.events[0].recurrence.count, undefined, 'no COUNT is invented for dedup');
});

// ---------------------------------------------------------------- 6. civil-until self-export round trip

test('a native civil-until timed series re-imports from its own export as a duplicate; all-day keeps DATE UNTIL', () => {
  const native = nativeDoc({ events: [dailyUtc({ freq: 'daily', until: '2027-03-05' })] });
  const before = parseDocument(JSON.stringify(native));

  const { text, warnings } = serializeICS(native);
  assert.ok(Array.isArray(warnings), 'serializeICS returns warnings');
  // The timed export states the UTC end of the civil day Mar 5 (23:59:59Z), not a bare DATE
  // and not a floored 23:59:00: the full accepted full-day wire value.
  const timedUntilLine = text.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(timedUntilLine && /UNTIL=20270305T235959Z(;|$)/.test(timedUntilLine),
    `the timed export ends the civil day at 23:59:59Z, got ${timedUntilLine}`);
  const back = importInto(native, parseICS(text));
  assert.equal(back.added.events.length, 0, 'the export re-imports as a duplicate');
  assert.equal(back.skipped.length, 1);
  assert.equal(back.skipped[0].reason, 'duplicate');
  assert.equal(back.doc.events.length, 1, 'the document still holds exactly one event');
  assert.deepEqual(parseDocument(JSON.stringify(native)), before, 'no mutation during export/reimport');

  // An all-day civil-until series exports UNTIL as a DATE value: no UTC conversion, and it
  // re-imports into the same doc as a duplicate too.
  const allDay = nativeDoc({ events: [{
    id: 'e_allday', title: 'Office closed', allDay: true, start: '2027-03-01', end: '2027-03-01',
    recurrence: { freq: 'daily', until: '2027-03-05' },
  }] });
  const alldayText = serializeICS(allDay).text;
  const untilLine = alldayText.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(untilLine && /UNTIL=20270305(;|$)/.test(untilLine),
    `an all-day export keeps DATE UNTIL, no conversion, got ${untilLine}`);
  const alldayBack = importInto(allDay, parseICS(alldayText));
  assert.equal(alldayBack.added.events.length, 0, 'the all-day export re-imports as a duplicate');
  assert.equal(alldayBack.skipped.length, 1);
  assert.equal(alldayBack.skipped[0].reason, 'duplicate');
});

// ---------------------------------------------------------------- 7. America/Los_Angeles DST boundary

test('an America/Los_Angeles civil-until daily matches a post-DST UTC cutoff and its own export', () => {
  // Anchor Wed 2027-03-10 09:00 local, daily, civil until Mar 15. DST starts Mar 14, so Mar 15
  // 09:00 local is 16:00Z. Hand-authored: the UTC cutoff 2027-03-15T16:00:00Z keeps exactly the
  // Mar 10..Mar 15 local starts and nothing later.
  const dstEvent = () => timedEvent({
    id: 'e_dst', title: 'Morning walk', start: '2027-03-10T09:00', end: '2027-03-10T10:00',
    zone: 'America/Los_Angeles', recurrence: { freq: 'daily', until: '2027-03-15' },
  });

  // The wire bodies carry the same TZID anchor as the native series. A plain-UTC wire would
  // both misplace the anchor (09:00 on Mar 10 is 17:00Z, still PST) and change the pattern:
  // a daily UTC rule keeps 09:00Z starts across the Mar 14 switch, a daily LA rule shifts.
  const dstIcs = (uid, rrule) => CAL([
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:Morning walk',
    'DTSTART;TZID=America/Los_Angeles:20270310T090000',
    'DTEND;TZID=America/Los_Angeles:20270310T100000',
    `RRULE:${rrule}`,
    'END:VEVENT',
  ].join('\r\n'));
  const wireUtc = dstIcs('sig-dst-utc', 'FREQ=DAILY;UNTIL=20270315T160000Z');
  const dst1 = nativeDoc({ events: [dstEvent()] });
  const byUntil = importInto(dst1, parseICS(wireUtc));
  assert.equal(byUntil.added.events.length, 0,
    'the exact UTC cutoff ends the series at the same last local start: duplicate');
  assert.equal(byUntil.skipped.length, 1);
  assert.equal(byUntil.skipped[0].reason, 'duplicate');

  // A wire COUNT6 (Mar 10..15 inclusive, six local starts) is the same termination too.
  const wireCount = dstIcs('sig-dst-count', 'FREQ=DAILY;COUNT=6');
  const dst2 = nativeDoc({ events: [dstEvent()] });
  const byCount = importInto(dst2, parseICS(wireCount));
  assert.equal(byCount.added.events.length, 0, 'COUNT6 shares the civil until’s effective end');
  assert.equal(byCount.skipped.length, 1);
  assert.equal(byCount.skipped[0].reason, 'duplicate');

  // Self-export/reimport adds nothing and leaves the native civil until untouched.
  const native = nativeDoc({ events: [dstEvent()] });
  const before = parseDocument(JSON.stringify(native));
  // The self-export states the UTC end of civil day Mar 15 in PDT (UTC-7): 23:59:59-07:00 is
  // 2027-03-16T06:59:59Z. Hand-computed; the export must not use a pre-DST offset or a bare DATE.
  const selfText = serializeICS(native).text;
  const dstUntilLine = selfText.split('\r\n').find((l) => l.startsWith('RRULE:'));
  assert.ok(dstUntilLine && /UNTIL=20270316T065959Z(;|$)/.test(dstUntilLine),
    `the LA export ends civil Mar 15 at 06:59:59Z on Mar 16 (PDT), got ${dstUntilLine}`);
  const selfBack = importInto(native, parseICS(selfText));
  assert.equal(selfBack.added.events.length, 0, 'the self-export is a duplicate');
  assert.equal(selfBack.skipped.length, 1);
  assert.equal(selfBack.skipped[0].reason, 'duplicate');
  assert.deepEqual(parseDocument(JSON.stringify(native)), before, 'the native doc is not mutated');
  assert.equal(native.events[0].recurrence.until, '2027-03-15', 'the native until stays civil');
  assert.equal(native.events[0].zone, 'America/Los_Angeles');
});

// ---------------------------------------------------------------- 8. VTODO duplicate semantics

test('a date-only daily VTODO: COUNT6 adds, a civil-until Mar 5 duplicate skips', () => {
  const taskIcs = (uid, rrule) => CAL([
    'BEGIN:VTODO', `UID:${uid}`, 'SUMMARY:Water plants',
    'DUE;VALUE=DATE:20270301', `RRULE:${rrule}`,
    'END:VTODO',
  ].join('\r\n'));
  const native = nativeDoc({ tasks: [timedTask({
    id: 't_water', title: 'Water plants',
    dueDate: '2027-03-01', recurrence: { freq: 'daily', count: 5 },
  })] });

  const count6 = importInto(native, parseICS(taskIcs('sig-task-c6', 'FREQ=DAILY;COUNT=6')));
  assert.equal(count6.added.tasks.length, 1, 'COUNT6 ends later than COUNT5: a different item');
  assert.equal(count6.skipped.length, 0);

  // Civil until Mar 5 on a date-only task ends at the same last date as COUNT5: duplicate.
  const civil = importInto(native, parseICS(taskIcs('sig-task-civ', 'FREQ=DAILY;UNTIL=20270305')));
  assert.equal(civil.added.tasks.length, 0, 'the date task’s civil until matches COUNT5');
  assert.equal(civil.skipped.length, 1);
  assert.equal(civil.skipped[0].reason, 'duplicate');
});

test('a timed VTODO with an exact-until cutoff duplicates its COUNT5 twin and keeps its seconds', () => {
  const timedIcs = (uid, rrule) => CAL([
    'BEGIN:VTODO', `UID:${uid}`, 'SUMMARY:Pay invoice',
    'DUE:20270301T090000Z', `RRULE:${rrule}`,
    'END:VTODO',
  ].join('\r\n'));
  const native = nativeDoc({ tasks: [timedTask({
    id: 't_invoice', title: 'Pay invoice',
    dueDate: '2027-03-01', dueTime: '09:00', zone: 'UTC',
    recurrence: { freq: 'daily', count: 5 },
  })] });

  // Exact UTC cutoff 09:00:59Z on Mar 5 includes the Mar 5 09:00Z due and excludes Mar 6:
  // the same effective termination as COUNT5.
  const untilIcs = timedIcs('sig-task-until', 'FREQ=DAILY;UNTIL=20270305T090059Z');
  const dup = importInto(native, parseICS(untilIcs));
  assert.equal(dup.added.tasks.length, 0, 'the exact cutoff matches the counted task’s end');
  assert.equal(dup.skipped.length, 1);
  assert.equal(dup.skipped[0].reason, 'duplicate');

  // Added on its own, the exact cutoff stores to the second — never floored to a date.
  const solo = importInto(emptyDocument({ zone: 'UTC' }), parseICS(untilIcs));
  assert.equal(solo.added.tasks.length, 1);
  const soloDoc = normalize(solo.doc, [], CTX);
  assert.equal(soloDoc.tasks[0].recurrence.until, '2027-03-05T09:00:59Z',
    'the timed task keeps the exact seconds');
});

test('MONTHLY, YEARLY, ordinal BYDAY, and RDATE round-trip through ICS import and export', () => {
  const block = (lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
  const icsText = CAL([
    block([
      'UID:monthly-nth', 'SUMMARY:Board meeting',
      'DTSTART:20270112T150000Z', 'DTEND:20270112T160000Z',
      'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=4',
      'RDATE:20270125T150000Z,20270222T150000Z',
    ]),
    block([
      'UID:yearly-thx', 'SUMMARY:Thanksgiving',
      'DTSTART;VALUE=DATE:20271125', 'DTEND;VALUE=DATE:20271126',
      'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH',
    ]),
    block([
      'UID:rdate-only', 'SUMMARY:Pop-up clinic',
      'DTSTART;VALUE=DATE:20270401', 'DTEND;VALUE=DATE:20270402',
      'RDATE;VALUE=DATE:20270415,20270501',
    ]),
  ].join('\r\n'));

  const parsed = parseICS(icsText, { defaultZone: 'UTC' });
  assert.equal(parsed.issues.filter((i) => i.code === 'ics_unsupported_rrule' || i.code === 'ics_unsupported_property').length, 0);
  const imported = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const doc = normalize(imported.doc, [], { zone: 'UTC' });

  const byUid = (uid) => doc.events.find((e) => e.ics?.uid === uid);
  const board = byUid('monthly-nth');
  assert.deepEqual(board.recurrence, {
    freq: 'monthly', interval: 1, byDay: ['2TU'], count: 4,
    localStart: '2027-01-12T15:00', localEnd: '2027-01-12T16:00',
  });
  assert.deepEqual(board.rdates, ['2027-01-25T15:00', '2027-02-22T15:00']);

  const thx = byUid('yearly-thx');
  assert.deepEqual(thx.recurrence, { freq: 'yearly', interval: 1, byMonth: [11], byDay: ['4TH'] });

  const clinic = byUid('rdate-only');
  assert.equal(clinic.recurrence, null);
  assert.deepEqual(clinic.rdates, ['2027-04-15', '2027-05-01']);

  const exported = serializeICS(doc).text;
  assert.match(exported, /RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=4/);
  assert.match(exported, /RDATE;TZID=UTC:20270125T150000/);
  assert.match(exported, /RDATE;TZID=UTC:20270222T150000/);
  assert.match(exported, /RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH/);
  assert.match(exported, /RDATE;VALUE=DATE:20270415/);
  assert.match(exported, /RDATE;VALUE=DATE:20270501/);

  // Re-importing the export skips all three as duplicates.
  const reimport = importInto(doc, parseICS(exported, { defaultZone: 'UTC' }));
  assert.equal(reimport.added.events.length, 0);
  assert.equal(reimport.skipped.length, 3);
});

test('RDATE with its own TZID converts into the series zone, and unknown TZID warns', () => {
  const block = (lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
  const icsText = CAL([
    block([
      'UID:rdate-tzid', 'SUMMARY:Cross-zone extra',
      'DTSTART;TZID=America/New_York:20270115T090000',
      'DTEND;TZID=America/New_York:20270115T100000',
      'RRULE:FREQ=WEEKLY;COUNT=2',
      'RDATE;TZID=America/Los_Angeles:20270116T090000',
      'RDATE;TZID=Mars/Olympus:20270117T090000',
    ]),
  ].join('\r\n'));
  const parsed = parseICS(icsText, { defaultZone: 'UTC' });
  assert.deepEqual(parsed.events[0].rdates, ['2027-01-16T12:00', '2027-01-17T09:00']);
  assert.ok(parsed.issues.some((i) => i.code === 'ics_tz_fallback' && /Mars\/Olympus/.test(i.message)));
});

test('fixed-offset RDATE exports as exact UTC Z instant without floating warning', () => {
  const doc = normalize({
    format: 'CALloy',
    version: 3,
    settings: { timezone: '+05:30', firstDayOfWeek: 1 },
    categories: [],
    events: [{
      id: 'ev_off', title: 'Mumbai sync',
      start: '2027-01-15T06:30:00Z', end: '2027-01-15T07:30:00Z',
      zone: '+05:30', allDay: false, recurrence: null,
      rdates: ['2027-01-16T12:00'], exdates: [], overrides: {},
    }],
    tasks: [],
  }, [], { zone: '+05:30' });
  const { text, warnings } = serializeICS(doc);
  assert.match(text, /RDATE:20270116T063000Z/);
  assert.equal(warnings.filter((w) => /RDATE/.test(w)).length, 0);
  const re = parseICS(text, { defaultZone: '+05:30' });
  assert.equal(re.events[0].zone, 'UTC');
  assert.deepEqual(re.events[0].rdates, ['2027-01-16T06:30'], 'UTC Z instant round-trips without 5.5h shift');
});

test('LOCATION, URL, STATUS, TRANSP, passive VALARM reminders, and ORGANIZER/ATTENDEE round-trip through ICS', () => {
  const icsText = CAL([
    'BEGIN:VEVENT',
    'UID:meta-roundtrip',
    'SUMMARY:Design review',
    'DTSTART:20270310T150000Z',
    'DTEND:20270310T160000Z',
    'LOCATION:Conf Room B',
    'URL:https://example.com/meeting/42',
    'STATUS:TENTATIVE',
    'TRANSP:TRANSPARENT',
    'ORGANIZER;CN=Alice Smith:mailto:alice@example.com',
    'ATTENDEE;CN=Bob Jones;PARTSTAT=ACCEPTED:mailto:bob@example.com',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Reminder', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT1H', 'DESCRIPTION:Reminder', 'END:VALARM',
    'END:VEVENT',
  ].join('\r\n'));

  const parsed = parseICS(icsText, { defaultZone: 'UTC' });
  const imported = importInto(emptyDocument({ zone: 'UTC' }), parsed);
  const doc = normalize(imported.doc, [], { zone: 'UTC' });
  const ev = doc.events[0];
  assert.equal(ev.location, 'Conf Room B');
  assert.equal(ev.url, 'https://example.com/meeting/42');
  assert.equal(ev.status, 'tentative');
  assert.equal(ev.transp, 'transparent');
  assert.deepEqual(ev.reminders, [{ minutes: 15 }, { minutes: 60 }]);
  assert.deepEqual(ev.ics.organizer, { email: 'alice@example.com', name: 'Alice Smith' });
  assert.deepEqual(ev.ics.attendees, [{ email: 'bob@example.com', name: 'Bob Jones', partstat: 'ACCEPTED' }]);

  const exported = serializeICS(doc).text;
  assert.match(exported, /LOCATION:Conf Room B/);
  assert.match(exported, /URL:https:\/\/example\.com\/meeting\/42/);
  assert.match(exported, /STATUS:TENTATIVE/);
  assert.match(exported, /TRANSP:TRANSPARENT/);
  assert.match(exported, /ORGANIZER;CN=Alice Smith:mailto:alice@example\.com/);
  assert.match(exported, /ATTENDEE;CN=Bob Jones;PARTSTAT=ACCEPTED:mailto:bob@example\.com/);
  assert.match(exported, /TRIGGER:-PT15M/);
  assert.match(exported, /TRIGGER:-PT60M/);
});

test('re-importing a changed item with a matching ICS UID updates it in place and keeps its id', () => {
  const v1 = CAL([
    'BEGIN:VEVENT', 'UID:uid-update-1', 'SUMMARY:Standup',
    'DTSTART:20270310T150000Z', 'DTEND:20270310T153000Z',
    'LOCATION:Room A',
    'END:VEVENT',
  ].join('\r\n'));
  const first = importInto(emptyDocument({ zone: 'UTC' }), parseICS(v1, { defaultZone: 'UTC' }));
  const doc1 = normalize(first.doc, [], { zone: 'UTC' });
  const id1 = doc1.events[0].id;
  doc1.events[0].color = 'berry';

  // Identical re-import stays skipped.
  const same = importInto(doc1, parseICS(v1, { defaultZone: 'UTC' }));
  assert.equal(same.added.events.length, 0);
  assert.equal(same.updated.events.length, 0);
  assert.equal(same.skipped.length, 1);

  // Modified re-import with the same UID updates in place, preserving internal id and color.
  const v2 = CAL([
    'BEGIN:VEVENT', 'UID:uid-update-1', 'SUMMARY:Standup (moved)',
    'DTSTART:20270310T160000Z', 'DTEND:20270310T163000Z',
    'LOCATION:Room B',
    'END:VEVENT',
  ].join('\r\n'));
  const second = importInto(doc1, parseICS(v2, { defaultZone: 'UTC' }));
  assert.equal(second.added.events.length, 0);
  assert.deepEqual(second.updated.events, [id1]);
  assert.equal(second.doc.events.length, 1);
  assert.equal(second.doc.events[0].id, id1);
  assert.equal(second.doc.events[0].title, 'Standup (moved)');
  assert.equal(second.doc.events[0].location, 'Room B');
  assert.equal(second.doc.events[0].color, 'berry', 'planner-only color preserved');
});

test('re-importing a moved/cancelled recurring instance updates the existing series, preserves local overrides, and respects size limits', () => {
  const master = [
    'BEGIN:VEVENT', 'UID:weekly-standup-1', 'SUMMARY:Weekly standup',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T093000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4',
    'END:VEVENT',
  ].join('\r\n');
  const first = importInto(emptyDocument({ zone: 'UTC' }), parseICS(CAL(master), { defaultZone: 'UTC' }));
  const doc1 = normalize(first.doc, [], { zone: 'UTC' });
  const id = doc1.events[0].id;
  // Add a local CALloy edit on the 3rd occurrence.
  doc1.events[0].overrides['2027-03-15T09:00'] = { title: 'Local sprint retro' };

  // Re-import with unchanged master + one moved occurrence (2nd Monday) and one cancelled (4th Monday).
  const withMove = CAL([
    master,
    [
      'BEGIN:VEVENT', 'UID:weekly-standup-1', 'SUMMARY:Weekly standup',
      'RECURRENCE-ID:20270308T090000Z',
      'DTSTART:20270308T110000Z', 'DTEND:20270308T113000Z',
      'END:VEVENT',
    ].join('\r\n'),
    [
      'BEGIN:VEVENT', 'UID:weekly-standup-1', 'SUMMARY:Weekly standup',
      'RECURRENCE-ID:20270322T090000Z', 'STATUS:CANCELLED',
      'END:VEVENT',
    ].join('\r\n'),
  ].join('\r\n'));
  const moved = importInto(doc1, parseICS(withMove, { defaultZone: 'UTC' }));
  assert.deepEqual(moved.updated.events, [id]);
  assert.equal(moved.skipped.length, 0);
  assert.equal(moved.issues.filter((i) => i.code === 'ics_orphan_exception').length, 0);
  assert.equal(moved.doc.events[0].overrides['2027-03-08T09:00'].start, '2027-03-08T11:00:00Z');
  assert.equal(moved.doc.events[0].overrides['2027-03-15T09:00'].title, 'Local sprint retro', 'local edit preserved');
  assert.ok(moved.doc.events[0].exdates.includes('2027-03-22T09:00'));

  // Re-import with a changed master title still preserves local occurrence overrides.
  const renamedMaster = CAL([
    'BEGIN:VEVENT', 'UID:weekly-standup-1', 'SUMMARY:Team standup',
    'DTSTART:20270301T090000Z', 'DTEND:20270301T093000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4',
    'END:VEVENT',
  ].join('\r\n'));
  const renamed = importInto(moved.doc, parseICS(renamedMaster, { defaultZone: 'UTC' }));
  assert.deepEqual(renamed.updated.events, [id]);
  assert.equal(renamed.doc.events[0].title, 'Team standup');
  assert.equal(renamed.doc.events[0].overrides['2027-03-15T09:00'].title, 'Local sprint retro');

  // Size limit blocks an update that would push the document over maxSerializedBytes.
  const hugeDesc = 'x'.repeat(1500);
  const bloated = CAL([
    'BEGIN:VEVENT', 'UID:weekly-standup-1', 'SUMMARY:Weekly standup',
    `DESCRIPTION:${hugeDesc}`,
    'DTSTART:20270301T090000Z', 'DTEND:20270301T093000Z',
    'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4',
    'END:VEVENT',
  ].join('\r\n'));
  const capped = importInto(doc1, parseICS(bloated, { defaultZone: 'UTC' }), { maxSerializedBytes: 1300 });
  assert.equal(capped.updated.events.length, 0);
  assert.ok(capped.issues.some((i) => i.code === 'document_size'));
  assert.equal(capped.doc.events[0].description, doc1.events[0].description);
});
});
