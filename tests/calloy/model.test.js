/** Consolidated CALloy tests: model.test.js, past-term-end.test.js, defect-m5-m7.test.js */
import assert from 'node:assert/strict';
import { test, describe } from "node:test";
import { buildModel, viewRange, expandedRange } from "../../src/calloy/model.js";
import { normalize, parseDocument, serialize } from "../../src/calloy/doc.js";
import { startOfWeek, addDays } from "../../src/calloy/dates.js";
import { minutesBetween, duration } from "../../src/calloy/format.js";
import { fixtureText, fixtureObject, docWith, docWithLocal, localEvent, localTask } from "./helpers.js";
import { planMonth, planTimeGrid, pastTermItemIds } from "../../src/calloy/plan.js";
import { renderMonth } from "../../src/calloy/view-month.js";
import { renderTimeGrid } from "../../src/calloy/view-timegrid.js";
import { fakeDocument, findAll } from "./fake-dom.js";

describe("model", async () => {
/**
 * model.test.js — spec §5.2 occurrence records, §4.4 gap/fold rendering, §5.1 view ranges.
 * Scenarios A-1, A-2, A-3, A-4, A-5, A-74, A-76 and the §7.5 per-occurrence completion.
 */


const FEB_RANGE = { start: '2027-02-01', endExclusive: '2027-03-01' };
const NOV_RANGE = { start: '2027-11-01', endExclusive: '2027-12-01' };
const MAR_RANGE = { start: '2027-03-01', endExclusive: '2027-04-01' };

function modelFor(text, range, zone) {
  const doc = normalize(parseDocument(text), [], { zone });
  return { doc, model: buildModel(doc, range, { zone }) };
}

test('A-1: civil values are identical under three device zones; getData() is byte-identical', () => {
  const texts = ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'].map((zone) => {
    const doc = normalize(parseDocument(fixtureText('semester-2027')), [], { zone });
    return serialize(doc);
  });
  assert.equal(texts[0], texts[1]);
  assert.equal(texts[1], texts[2]);
  assert.match(texts[0], /"timezone": "America\/New_York"/);

  const starts = ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'].map((zone) => {
    const doc = normalize(parseDocument(fixtureText('semester-2027')), [], { zone });
    const model = buildModel(doc, FEB_RANGE, { zone });
    return model.occurrences.map((o) => `${o.key}|${o.start.date}T${o.start.time}`);
  });
  assert.deepEqual(starts[0], starts[1]);
  assert.deepEqual(starts[1], starts[2]);
});

test('A-2: a task due 2027-03-14 lands on 2027-03-14 in every device zone', () => {
  const text = JSON.stringify(docWithLocal({
    tasks: [{ id: 't1', title: 'due march 14', dueDate: '2027-03-14', dueTime: null, done: false }],
  }));
  for (const zone of ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Auckland']) {
    const { model } = modelFor(text, MAR_RANGE, zone);
    const occ = model.occurrences.find((o) => o.itemId === 't1');
    assert.ok(occ, `task present under ${zone}`);
    assert.equal(occ.firstDay, '2027-03-14');
    assert.equal(occ.lastDay, '2027-03-14');
  }
});

// v2 (plan §11.2): a stored instant cannot be in a gap or ambiguous, so the gap and fold cases are
// GENERATED occurrences of a series whose local schedule crosses the transition.
test('A-3: a rule-generated time in a DST gap renders shifted, keeps its key, preserves duration', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{
      id: 'e_gap', title: 'gap', start: '2027-03-13T02:30', end: '2027-03-13T03:45',
      recurrence: { freq: 'daily', interval: 1, until: '2027-03-15' },
    }],
  }));
  const { model } = modelFor(text, MAR_RANGE, 'America/New_York');
  const occ = model.occurrences.find((o) => o.key === 'e_gap@2027-03-14T02:30');
  assert.ok(occ, 'identity key keeps the generated civil start');
  assert.equal(occ.start.time, '03:30', 'rendered shifted forward');
  assert.equal(occ.endExclusive.time, '04:45', 'end shifted too, duration preserved');
  assert.equal(minutesBetween(`${occ.start.date}T${occ.start.time}`, `${occ.endExclusive.date}T${occ.endExclusive.time}`), 75);
  assert.deepEqual(occ.notices, ['shifted_forward']);
  assert.equal(occ.startMs, Date.parse('2027-03-14T07:30:00Z'));
  assert.equal(occ.endMs, Date.parse('2027-03-14T08:45:00Z'));
  const neighbours = model.occurrences.filter((o) => o.itemId === 'e_gap' && o !== occ);
  assert.deepEqual(neighbours.map((o) => [o.start.time, o.notices.length]), [['02:30', 0], ['02:30', 0]],
    'the days either side exist and are not flagged');
});

test('A-4: a generated time in a DST fold resolves to the earlier instant and is flagged', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{
      id: 'e_fold', title: 'fold', start: '2027-11-06T01:30', end: '2027-11-06T02:30',
      recurrence: { freq: 'daily', interval: 1, until: '2027-11-08' },
    }],
  }));
  const { model } = modelFor(text, NOV_RANGE, 'America/New_York');
  const occ = model.occurrences.find((o) => o.key === 'e_fold@2027-11-07T01:30');
  assert.equal(occ.startMs, Date.parse('2027-11-07T05:30:00Z'));
  assert.deepEqual(occ.notices, ['ambiguous_fold']);
});

test('pinned one-offs render exactly: a stored second 01:30 stays the second, with no notice', () => {
  const text = JSON.stringify(docWith({
    events: [
      { id: 'e_first', title: 'first', start: '2027-11-07T05:30:00Z', end: '2027-11-07T06:00:00Z', zone: 'America/New_York' },
      { id: 'e_second', title: 'second', start: '2027-11-07T06:30:00Z', end: '2027-11-07T07:00:00Z', zone: 'America/New_York' },
    ],
  }));
  const { model } = modelFor(text, NOV_RANGE, 'America/New_York');
  const first = model.occurrences.find((o) => o.itemId === 'e_first');
  const second = model.occurrences.find((o) => o.itemId === 'e_second');
  assert.equal(first.startMs, Date.parse('2027-11-07T05:30:00Z'));
  assert.equal(second.startMs, Date.parse('2027-11-07T06:30:00Z'), 'the stored instant, not a re-resolution');
  assert.deepEqual([first.start.time, second.start.time], ['01:30', '01:30'], 'both read 01:30 on the wall clock');
  assert.equal(second.key, 'e_second@2027-11-07T01:30', 'a one-off key is its projected local start');
  assert.deepEqual([first.notices, second.notices], [[], []], 'a stored instant is exact — nothing to flag');
  assert.equal(second.endMs - second.startMs, 30 * 60000);
});

test('A-5: an event spanning a fall-back is 3 hours of elapsed time, no bad geometry', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_span', title: 'span', start: '2027-11-07T00:30', end: '2027-11-07T02:30', allDay: false, recurrence: null }],
  }));
  const { model } = modelFor(text, NOV_RANGE, 'America/New_York');
  const occ = model.occurrences.find((o) => o.itemId === 'e_span');
  assert.equal(occ.endMs - occ.startMs, 3 * 3600_000);
  // The header must read elapsed time (3 hours), not the 2-hour wall-clock difference.
  assert.equal(duration((occ.endMs - occ.startMs) / 60000), '3 hours');
  assert.equal(duration(minutesBetween('2027-11-07T00:30', '2027-11-07T02:30')), '2 hours');
  assert.ok(occ.endMs > occ.startMs);
});

test('§5.2 half-open: an event ending at midnight does not paint the next column', () => {
  const text = JSON.stringify(docWithLocal({
    events: [
      { id: 'e_mid', title: 'ends midnight', start: '2027-02-16T22:00', end: '2027-02-17T00:00', allDay: false },
      { id: 'e_roll', title: 'rolls over', start: '2027-02-16T23:00', end: '2027-02-17T00:30', allDay: false },
    ],
  }));
  const { model } = modelFor(text, FEB_RANGE, 'America/New_York');
  const mid = model.occurrences.find((o) => o.itemId === 'e_mid');
  const roll = model.occurrences.find((o) => o.itemId === 'e_roll');
  assert.deepEqual(mid.days, ['2027-02-16']);
  assert.deepEqual(roll.days, ['2027-02-16', '2027-02-17']);
});

test('§5.2 all-day end is inclusive in the document, exclusive in the model', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_ad', title: 'span', start: '2027-03-08', end: '2027-03-12', allDay: true }],
  }));
  const { model } = modelFor(text, MAR_RANGE, 'America/New_York');
  const occ = model.occurrences.find((o) => o.itemId === 'e_ad');
  assert.equal(occ.allDay, true);
  assert.equal(occ.firstDay, '2027-03-08');
  assert.equal(occ.lastDay, '2027-03-12');
  assert.equal(occ.endExclusive.date, '2027-03-13');
});

test('§7.5: a recurring task derives completion per occurrence from completions', () => {
  const { model } = modelFor(fixtureText('semester-2027'), FEB_RANGE, 'America/New_York');
  const occs = model.occurrences.filter((o) => o.itemId === 't_journal_task');
  assert.ok(occs.length >= 2);
  const feb17 = occs.find((o) => o.firstDay === '2027-02-17');
  const feb24 = occs.find((o) => o.firstDay === '2027-02-24');
  assert.equal(feb17.done, false);
  assert.equal(feb24.done, true);
  assert.equal(feb24.doneAt, '2027-02-24T21:12:04Z');
  assert.equal(occs.length, 2, 'only the two February Wednesdays in a February range');
});

test('§7.4: an override changes what renders but not the identity key', () => {
  const { model } = modelFor(fixtureText('semester-2027'), FEB_RANGE, 'America/New_York');
  const occ = model.occurrences.find((o) => o.key === 'e_journal@2027-02-02T21:00');
  assert.ok(occ, 'override key still points at the generated start');
  assert.equal(occ.title, 'Daily journal (moved later)');
  assert.equal(occ.start.time, '22:00');
  assert.equal(occ.overridden, true);
});

test('§7.3: exdates skip exactly one occurrence', () => {
  const { model } = modelFor(fixtureText('semester-2027'), { start: '2027-01-24', endExclusive: '2027-01-27' }, 'America/New_York');
  const keys = model.occurrences.filter((o) => o.itemId === 'e_journal').map((o) => o.key);
  assert.deepEqual(keys, ['e_journal@2027-01-24T21:00', 'e_journal@2027-01-26T21:00']);
});

test('§5.1: view ranges are half-open civil day spans', () => {
  const settings = { firstDayOfWeek: 1 };
  const month = viewRange('month', '2027-02-18', settings);
  assert.equal(month.start, '2027-02-01');
  assert.equal(month.endExclusive, '2027-03-01');
  assert.equal(month.dayCount, 28);

  const week = viewRange('week', '2027-02-18', settings);
  assert.equal(week.start, '2027-02-15');
  assert.equal(week.endExclusive, '2027-02-22');
  assert.equal(week.dayCount, 7);

  const day = viewRange('day', '2027-02-18', settings);
  assert.equal(day.start, '2027-02-18');
  assert.equal(day.dayCount, 1);

  const agenda = viewRange('agenda', '2027-02-18', settings);
  assert.equal(agenda.start, '2027-02-18');
  assert.equal(agenda.dayCount, 30);
});

test('§5.1: viewRange week start agrees with dates.startOfWeek for every firstDayOfWeek', () => {
  // model.js delegates to dates.startOfWeek (the duplicate startOfWeekOf was consolidated away);
  // the existing test above pins only firstDayOfWeek=1, so pin the rest here, including Sunday.
  const anchors = ['2027-02-18', '2027-02-21', '2027-02-28', '2027-03-01'];
  for (let f = 0; f < 7; f++) {
    for (const a of anchors) {
      const week = viewRange('week', a, { firstDayOfWeek: f });
      assert.equal(week.start, startOfWeek(a, f), `week start, firstDayOfWeek=${f}, anchor=${a}`);
      const month = viewRange('month', a, { firstDayOfWeek: f });
      const firstOfMonth = `${a.slice(0, 7)}-01`;
      assert.equal(month.start, startOfWeek(firstOfMonth, f), `month start, firstDayOfWeek=${f}`);
    }
  }
  // Golden values, independent of dates.js: 2027-02-18 is a Thursday.
  assert.equal(viewRange('week', '2027-02-18', { firstDayOfWeek: 0 }).start, '2027-02-14'); // Sunday
  assert.equal(viewRange('week', '2027-02-18', { firstDayOfWeek: 1 }).start, '2027-02-15'); // Monday
  assert.equal(viewRange('week', '2027-02-18', {}).start, '2027-02-14'); // default: Sunday
});

test('§1.4: expandedRange widens on both sides by the lookahead', () => {
  const widened = expandedRange({ start: '2027-02-01', endExclusive: '2027-03-08' }, 7);
  assert.equal(widened.start, '2027-01-25');
  assert.equal(widened.endExclusive, '2027-03-15');
});

test('§5.1: term bounds dim but never hide data', () => {
  const doc = normalize(docWithLocal({
    settings: { timezone: 'America/New_York', termStart: '2027-02-01', termEnd: '2027-02-28' },
    events: [{ id: 'e_out', title: 'outside term', start: '2027-03-02T09:00', end: '2027-03-02T10:00', allDay: false }],
  }), [], { zone: 'America/New_York' });
  const model = buildModel(doc, MAR_RANGE, { zone: 'America/New_York' });
  assert.equal(model.occurrences.filter((o) => o.itemId === 'e_out').length, 1);
});

// ---------------------------------------------------------------------------------------------
// A-74: day occupancy on a 25-hour fall-back day, and the zero-length timed task (spec §5.2).
// ---------------------------------------------------------------------------------------------

const NY = 'America/New_York';

/** dst-edge.json (America/New_York, where 2027-11-07 is a 25-hour day) plus extra items. */
function dstEdgeModel(extra, range) {
  const raw = fixtureObject('dst-edge');
  raw.events.push(...(extra.events ?? []).map(localEvent));
  raw.tasks.push(...(extra.tasks ?? []).map(localTask));
  const doc = normalize(raw, [], { zone: NY });
  return buildModel(doc, range, { zone: NY });
}

const find = (model, itemId) => model.occurrences.find((o) => o.itemId === itemId);

test('A-74: an event crossing midnight after the 25-hour fall-back day paints both dates', () => {
  const events = [
    { id: 'e_cross', title: 'crosses midnight', start: '2027-11-07T23:30', end: '2027-11-08T00:30', allDay: false },
    { id: 'e_25th', title: 'inside the 25th hour', start: '2027-11-07T23:10', end: '2027-11-07T23:50', allDay: false },
  ];
  const both = dstEdgeModel({ events }, { start: '2027-11-07', endExclusive: '2027-11-09' });

  const cross = find(both, 'e_cross');
  assert.ok(cross, 'crossing event present');
  assert.deepEqual(cross.days, ['2027-11-07', '2027-11-08'], 'its 23:30-24:00 is inside the fall-back day');
  assert.equal(cross.endMs - cross.startMs, 3600_000);

  const late = find(both, 'e_25th');
  assert.ok(late, 'an event wholly inside the 25th hour is not dropped');
  assert.deepEqual(late.days, ['2027-11-07']);

  // The fixture's own spanning event still occupies only its day.
  assert.deepEqual(find(both, 'e_spanning').days, ['2027-11-07']);

  // The Day view of the fall-back day itself shows both.
  const day = dstEdgeModel({ events }, viewRange('day', '2027-11-07', { firstDayOfWeek: 1 }));
  assert.ok(find(day, 'e_cross')?.days.includes('2027-11-07'), 'crossing event in the 2027-11-07 Day view');
  assert.ok(find(day, 'e_25th'), '25th-hour event in the 2027-11-07 Day view');
});

test('A-74: a timed task due at 00:00 occupies exactly its due day and is in Week and Day ranges', () => {
  const tasks = [
    { id: 't_mid', title: 'due at midnight', dueDate: '2027-11-08', dueTime: '00:00', done: false },
    { id: 't_mid_fb', title: 'due at the fall-back midnight', dueDate: '2027-11-07', dueTime: '00:00', done: false },
  ];
  for (const range of [viewRange('week', '2027-11-08', { firstDayOfWeek: 1 }), viewRange('day', '2027-11-08', {})]) {
    const occ = find(dstEdgeModel({ tasks }, range), 't_mid');
    assert.ok(occ, `present in ${range.view} ${range.start}`);
    assert.equal(occ.startMs, occ.endMs, 'a due time is a zero-length point');
    assert.equal(occ.days.length, 1);
    assert.deepEqual(occ.days, ['2027-11-08']);
  }
  const fb = find(dstEdgeModel({ tasks }, viewRange('day', '2027-11-07', {})), 't_mid_fb');
  assert.deepEqual(fb.days, ['2027-11-07']);
  // The point does not leak into the following day's column.
  assert.equal(find(dstEdgeModel({ tasks }, viewRange('day', '2027-11-09', {})), 't_mid'), undefined);
});

test('A-74 (spec row): the 2026-11-01 23:00-23:45 event is in Day, Week, Month and Agenda ranges', () => {
  const doc = normalize(docWithLocal({
    events: [{ id: 'e_late', title: '25th hour', start: '2026-11-01T23:00', end: '2026-11-01T23:45', allDay: false }],
  }), [], { zone: NY });
  for (const view of ['day', 'week', 'month', 'agenda']) {
    const occ = find(buildModel(doc, viewRange(view, '2026-11-01', doc.settings), { zone: NY }), 'e_late');
    assert.ok(occ, `${view}: dropped`);
    assert.deepEqual(occ.days, ['2026-11-01'], view);
  }
});

test('A-74 / §4.5: device-zone conversion also ends each day at the next midnight', () => {
  // 13:30-14:30 in Tokyo on 2027-11-08 is 23:30-00:30 in New York, right after its 25-hour day.
  const doc = normalize(docWithLocal({
    settings: { timezone: 'Asia/Tokyo', firstDayOfWeek: 1 },
    events: [{ id: 'e_dev', title: 'device view', start: '2027-11-08T13:30', end: '2027-11-08T14:30', zone: 'Asia/Tokyo' }],
  }), [], { zone: 'Asia/Tokyo' });
  const model = buildModel(doc, { start: '2027-11-08', endExclusive: '2027-11-09' }, {
    zone: 'Asia/Tokyo', zoneDisplay: 'device', deviceZone: NY,
  });
  const occ = find(model, 'e_dev');
  assert.equal(occ.key, 'e_dev@2027-11-08T13:30', 'the key stays the document-zone one');
  assert.deepEqual(occ.start, { date: '2027-11-07', time: '23:30' });
  assert.deepEqual(occ.days, ['2027-11-07', '2027-11-08']);
});

// ---------------------------------------------------------------------------------------------
// M4: under zoneDisplay 'device', an occurrence is in the model iff its DISPLAYED civil days
// meet the range — the conversion (§4.5) may move it in from or out to just past an edge.
// ---------------------------------------------------------------------------------------------

test('M4: an event the device conversion moves INTO the range is present, with displayed values', () => {
  // Doc zone New York (EST, UTC-5); device zone Tokyo (UTC+9), a +14h shift.
  // 2027-02-28T10:30 NY is 2027-03-01T00:30 JST — displayed inside the [03-01, 03-08) week
  // even though its document-zone date is the day before.
  const doc = normalize(docWithLocal({
    settings: { timezone: NY, firstDayOfWeek: 1 },
    events: [{ id: 'e_edge_in', title: 'edge in', start: '2027-02-28T10:30', end: '2027-02-28T11:30', allDay: false }],
  }), [], { zone: NY });
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-08' }, {
    zone: NY, zoneDisplay: 'device', deviceZone: 'Asia/Tokyo',
  });
  const occ = find(model, 'e_edge_in');
  assert.ok(occ, 'M4: dropped — the document-zone date sits just before the range, the displayed one just inside');
  assert.equal(occ.key, 'e_edge_in@2027-02-28T10:30', 'the key stays the document-zone one');
  assert.deepEqual(occ.start, { date: '2027-03-01', time: '00:30' });
  assert.deepEqual(occ.days, ['2027-03-01']);
});

test('M4: an event the device conversion moves wholly OUT of the range is not present', () => {
  // 2027-03-07T23:30–2027-03-08T00:30 NY is 2027-03-08T13:30–14:30 JST — entirely on the day
  // AFTER the half-open week [03-01, 03-08), even though document-zone dates meet the range.
  const doc = normalize(docWithLocal({
    settings: { timezone: NY, firstDayOfWeek: 1 },
    events: [{ id: 'e_edge_out', title: 'edge out', start: '2027-03-07T23:30', end: '2027-03-08T00:30', allDay: false }],
  }), [], { zone: NY });
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-08' }, {
    zone: NY, zoneDisplay: 'device', deviceZone: 'Asia/Tokyo',
  });
  assert.equal(find(model, 'e_edge_out'), undefined, 'M4: false positive — displayed wholly outside the range');
});

test('M4: a recurring event near the edge is kept per-occurrence under device conversion', () => {
  // Daily 10:30 NY events; the 02-28 one displays 03-01 00:30 JST (in), the 03-07 one displays
  // 03-08 00:30 JST (out). Both edges must be judged on displayed days, not document days.
  const doc = normalize(docWithLocal({
    settings: { timezone: NY, firstDayOfWeek: 1 },
    events: [{ id: 'e_daily', title: 'daily', start: '2027-02-01T10:30', end: '2027-02-01T11:30', allDay: false, recurrence: { freq: 'daily', until: '2027-03-31' } }],
  }), [], { zone: NY });
  const model = buildModel(doc, { start: '2027-03-01', endExclusive: '2027-03-08' }, {
    zone: NY, zoneDisplay: 'device', deviceZone: 'Asia/Tokyo',
  });
  const keys = model.occurrences.filter((o) => o.itemId === 'e_daily').map((o) => o.start.date);
  assert.deepEqual(keys, ['2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05', '2027-03-06', '2027-03-07']);
});

// ---------------------------------------------------------------------------------------------
// A-76: long / ongoing items and far-moved overrides are never dropped (spec §7.3).
// ---------------------------------------------------------------------------------------------

function nyModel(events, range) {
  const doc = normalize(docWithLocal({ events }), [], { zone: NY });
  return buildModel(doc, range, { zone: NY });
}

test('A-76: a non-recurring 10-day all-day event is present in a 1-day range on its 9th day', () => {
  const events = [{ id: 'e_long', title: 'ten days', start: '2027-02-01', end: '2027-02-10', allDay: true }];
  const range = { start: '2027-02-09', endExclusive: '2027-02-10' };
  const occ = find(nyModel(events, range), 'e_long');
  assert.ok(occ, 'dropped because it started before the range');
  assert.equal(occ.firstDay, '2027-02-01');
  assert.equal(occ.lastDay, '2027-02-10');
  assert.ok(occ.lastDay >= range.start);
  assert.ok(find(nyModel(events, viewRange('week', '2027-02-09', { firstDayOfWeek: 1 })), 'e_long'), 'Week view');
  // ...and still absent once it is over.
  assert.equal(find(nyModel(events, { start: '2027-02-11', endExclusive: '2027-02-12' }), 'e_long'), undefined);
});

test('A-76: a non-recurring 10-day timed event paints the Day view of its 9th day', () => {
  const events = [{ id: 'e_long_t', title: 'ten timed days', start: '2027-02-01T09:00', end: '2027-02-10T17:00', allDay: false }];
  const occ = find(nyModel(events, viewRange('day', '2027-02-09', {})), 'e_long_t');
  assert.ok(occ);
  assert.equal(occ.days.length, 10);
  assert.ok(occ.days.includes('2027-02-09'));
});

test('A-76: an ongoing 5-day all-day event is in an Agenda range that starts on its 2nd day', () => {
  const events = [{ id: 'e_five', title: 'five days', start: '2027-02-01', end: '2027-02-05', allDay: true }];
  const occ = find(nyModel(events, viewRange('agenda', '2027-02-02', {})), 'e_five');
  assert.ok(occ, 'ongoing all-day event missing from the Agenda range');
  assert.equal(occ.lastDay, '2027-02-05');
});

test('A-76: an occurrence moved +14 days by an override is in the model for the moved date', () => {
  // Mondays at 09:00; the 2027-02-08 occurrence is moved two weeks later.
  const events = [{
    id: 'e_moved', title: 'weekly', start: '2027-02-01T09:00', end: '2027-02-01T10:00', allDay: false,
    recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-03-31' },
    overrides: { '2027-02-08T09:00': { title: 'moved two weeks', start: '2027-02-22T09:00', end: '2027-02-22T10:00' } },
  }];
  const moved = nyModel(events, viewRange('day', '2027-02-22', {}));
  const occ = moved.occurrences.find((o) => o.key === 'e_moved@2027-02-08T09:00');
  assert.ok(occ, 'override moved beyond the walked window was dropped');
  assert.equal(occ.title, 'moved two weeks');
  assert.deepEqual(occ.start, { date: '2027-02-22', time: '09:00' });
  assert.deepEqual(occ.days, ['2027-02-22']);
  assert.equal(occ.overridden, true);
  assert.ok(moved.occurrences.some((o) => o.key === 'e_moved@2027-02-22T09:00'), 'the regular occurrence stays');

  // It is gone from its original day, and an exdate on the original key still wins.
  assert.equal(nyModel(events, viewRange('day', '2027-02-08', {})).occurrences.some((o) => o.key === 'e_moved@2027-02-08T09:00'), false);
  const skipped = nyModel([{ ...events[0], exdates: ['2027-02-08T09:00'] }], viewRange('day', '2027-02-22', {}));
  assert.equal(skipped.occurrences.some((o) => o.key === 'e_moved@2027-02-08T09:00'), false);
});

test('A-76: a recurring overnight occurrence from the day before still paints the Day view', () => {
  const events = [{
    id: 'e_night', title: 'night shift', start: '2027-02-01T22:00', end: '2027-02-02T02:00', allDay: false,
    recurrence: { freq: 'daily', interval: 1, until: '2027-03-01' },
  }];
  const day = nyModel(events, viewRange('day', '2027-02-09', {}));
  const early = day.occurrences.find((o) => o.key === 'e_night@2027-02-08T22:00');
  assert.ok(early, 'the 00:00-02:00 tail of the previous night is missing');
  assert.deepEqual(early.days, ['2027-02-08', '2027-02-09']);
  assert.equal(day.occurrences.filter((o) => o.itemId === 'e_night').length, 2);
});

// ------------------------------------------------------------------------------------------------
// hiddenCategoryIds (internal sidebar visibility): buildModel drops occurrences whose RESOLVED
// category id is in the Set — resolved after the occurrence's own override, with an unknown or
// removed id counting as the built-in Uncategorized — BEFORE the visible-occurrence cap, so a
// hidden category never spends a cap slot. Without the option every behaviour above is unchanged.
// ------------------------------------------------------------------------------------------------

const catDoc = (overrides) => normalize(parseDocument(JSON.stringify(docWithLocal(overrides))), [], { zone: NY });

test('hiddenCategoryIds: filters by resolved category ID, not palette — same-color IDs stay distinct', () => {
  const doc = catDoc({
    categories: [
      { id: 'cat_work', name: 'Work', color: 'pine', order: 0 },
      { id: 'cat_twin', name: 'Twin', color: 'pine', order: 1 }, // the same color as Work, a different ID
    ],
    events: [
      { id: 'e_work', title: 'Standup', start: '2027-02-16T09:00', end: '2027-02-16T09:30', categoryId: 'cat_work' },
      { id: 'e_twin', title: 'Twin', start: '2027-02-16T10:00', end: '2027-02-16T10:30', categoryId: 'cat_twin' },
    ],
  });
  const visible = buildModel(doc, FEB_RANGE, { zone: NY }).occurrences.map((o) => o.itemId).sort();
  assert.deepEqual(visible, ['e_twin', 'e_work'], 'without the option both paint');

  const without = buildModel(doc, FEB_RANGE, { zone: NY, hiddenCategoryIds: new Set() });
  assert.deepEqual(without.occurrences.map((o) => o.itemId).sort(), visible, 'an empty Set changes nothing');

  const filtered = buildModel(doc, FEB_RANGE, { zone: NY, hiddenCategoryIds: new Set(['cat_work']) });
  assert.deepEqual(filtered.occurrences.map((o) => o.itemId), ['e_twin'],
    'hiding cat_work leaves cat_twin, despite the identical color');
  assert.equal(find(filtered, 'e_twin').palette, 'pine', 'and keeps its own palette');
});

test('hiddenCategoryIds: the filter sees the category AFTER the occurrence’s own override', () => {
  const doc = catDoc({
    categories: [
      { id: 'cat_work', name: 'Work', color: 'pine', order: 0 },
      { id: 'cat_twin', name: 'Twin', color: 'teal', order: 1 },
    ],
    events: [{
      id: 'e_daily', title: 'daily', start: '2027-02-16T09:00', end: '2027-02-16T10:00', categoryId: 'cat_work',
      recurrence: { freq: 'daily', interval: 1, until: '2027-02-19' },
      overrides: { '2027-02-17T09:00': { categoryId: 'cat_twin' } },
    }],
  });
  const keys = (opts) => buildModel(doc, FEB_RANGE, { zone: NY, ...opts }).occurrences.map((o) => o.key).sort();

  const hiddenTwin = keys({ hiddenCategoryIds: new Set(['cat_twin']) });
  assert.deepEqual(hiddenTwin, [
    'e_daily@2027-02-16T09:00', 'e_daily@2027-02-18T09:00', 'e_daily@2027-02-19T09:00',
  ], 'the overridden occurrence drops with cat_twin; the series keeps painting');

  const hiddenWork = keys({ hiddenCategoryIds: new Set(['cat_work']) });
  assert.deepEqual(hiddenWork, ['e_daily@2027-02-17T09:00'],
    'hiding cat_work leaves exactly the occurrence overridden INTO cat_twin');
});

test('hiddenCategoryIds: an unknown or removed category ID resolves to Uncategorized for hiding', () => {
  const doc = catDoc({
    categories: [{ id: 'cat_work', name: 'Work', color: 'pine', order: 0 }], // cat_gone was removed
    events: [{ id: 'e_orphan', title: 'orphan', start: '2027-02-16T09:00', end: '2027-02-16T10:00', categoryId: 'cat_gone' }],
  });
  const plain = buildModel(doc, FEB_RANGE, { zone: NY });
  assert.equal(find(plain, 'e_orphan').categoryName, 'Uncategorized', 'the record resolves to the built-in');

  const byNeutral = buildModel(doc, FEB_RANGE, { zone: NY, hiddenCategoryIds: new Set(['uncategorized']) });
  assert.equal(find(byNeutral, 'e_orphan'), undefined, 'hiding Uncategorized hides the orphan');

  const byRaw = buildModel(doc, FEB_RANGE, { zone: NY, hiddenCategoryIds: new Set(['cat_gone']) });
  assert.ok(find(byRaw, 'e_orphan'), 'the raw removed ID is not the resolved one — it stays visible');
});

test('hiddenCategoryIds: hidden occurrences never spend a visible-occurrence cap slot', () => {
  // 912 one-off events on consecutive days, alternating categories, so the sorted list interleaves
  // 456 visible with 456 hidden: past the 800 cap the mixed list is cut mid-way, but filtering
  // BEFORE the cap keeps all 456 visible ones — including the very last day.
  const events = [];
  for (let i = 0; i < 912; i++) {
    const day = addDays('2027-01-01', i);
    events.push({
      id: `e_${i}`, title: `one-off ${i}`, start: `${day}T09:00`, end: `${day}T10:00`,
      categoryId: i % 2 === 0 ? 'cat_seen' : 'cat_secret',
    });
  }
  const doc = catDoc({
    categories: [
      { id: 'cat_seen', name: 'Seen', color: 'pine', order: 0 },
      { id: 'cat_secret', name: 'Secret', color: 'amber', order: 1 },
    ],
    events,
  });
  const range = { start: '2027-01-01', endExclusive: '2029-07-01' };

  const unfiltered = buildModel(doc, range, { zone: NY });
  assert.equal(unfiltered.occurrences.length, 800, 'the cap binds without the option');
  assert.ok(unfiltered.notices.some((n) => n.code === 'limit_exceeded'), 'and reports it');
  assert.ok(unfiltered.occurrences.some((o) => o.categoryId === 'cat_secret'), 'hidden-category items are in the mix');

  const filtered = buildModel(doc, range, { zone: NY, hiddenCategoryIds: new Set(['cat_secret']) });
  assert.equal(filtered.occurrences.length, 456, 'every visible occurrence survives');
  assert.ok(filtered.occurrences.every((o) => o.categoryId === 'cat_seen'));
  assert.equal(filtered.notices.some((n) => n.code === 'limit_exceeded'), false, 'the cap never binds');
  assert.ok(filtered.occurrences.some((o) => o.key === `e_910@${addDays('2027-01-01', 910)}T09:00`),
    'the last day survives: the hidden items did not eat its cap slot');
});

});

describe("past-term-end", async () => {
/**
 * past-term-end.test.js — spec §7.7's DOCUMENT half: an `until` beyond `termEnd` that was
 * hand-written into the document (the sheet rejects it with the one-click clamp — mutate.js)
 * renders every occurrence up to `until` and flags each one `⚠ past term end`. The flag follows
 * the outside-hours precedent (§5.2): a mark plus a dataset attribute plus a phrase in the
 * accessible label — it never hides data.
 */


const TERM_END = '2027-03-31';

/** A document with a term ending 2027-03-31 and series that hand-write `until` past it. */
function docOf(events, settings = {}) {
  return normalize(parseDocument(JSON.stringify(docWithLocal({
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1, termEnd: TERM_END, ...settings },
    events,
  })), [], { zone: 'America/New_York' }));
}

// A timed weekly series (Tuesday 09:00) and an all-day weekly series (Mon–Wed multi-day span),
// both hand-written to repeat until 2027-05-31 — two months past the term end.
const EVENTS = [
  {
    id: 'e_wk', title: 'Weekly lecture', allDay: false,
    start: '2027-03-02T09:00', end: '2027-03-02T10:00',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: '2027-05-31' },
  },
  {
    id: 'e_band', title: 'Review week', allDay: true,
    start: '2027-03-01', end: '2027-03-03',
    recurrence: { freq: 'weekly', interval: 1, byDay: ['MO'], until: '2027-05-31' },
  },
  { id: 'e_once', title: 'One-off', allDay: false, start: '2027-05-04T14:00', end: '2027-05-04T15:00' },
];

function modelFor(doc, view, anchor) {
  const range = viewRange(view, anchor, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York' });
  return { range, model };
}

// ---------------------------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------------------------

test('§7.7: pastTermItemIds flags only recurring series whose until runs past the term end', () => {
  const doc = docOf(EVENTS);
  const { model } = modelFor(doc, 'month', '2027-05-12');
  assert.deepEqual([...pastTermItemIds(model, TERM_END)].sort(), ['e_band', 'e_wk']);
  // No term end is an open term: nothing is past it. A one-off (no recurrence) is never flagged.
  assert.equal(pastTermItemIds(model, null).size, 0);
  assert.equal(pastTermItemIds(undefined, TERM_END).size, 0, 'no model, no flags — never throws');
  // `until` equal to the term end is not past it.
  const ended = docOf([{ ...EVENTS[0], recurrence: { freq: 'weekly', interval: 1, byDay: ['TU'], until: TERM_END } }]);
  const { model: m2 } = modelFor(ended, 'month', '2027-05-12');
  assert.equal(pastTermItemIds(m2, TERM_END).size, 0);
});

// ---------------------------------------------------------------------------------------------
// Month: plan.js carries the flag, view-month.js renders it
// ---------------------------------------------------------------------------------------------

test('§7.7 month plan: chips of a past-term series carry pastTerm; others do not', () => {
  const doc = docOf(EVENTS);
  const { range, model } = modelFor(doc, 'month', '2027-05-12');
  const plan = planMonth(model, range, { termEnd: TERM_END });

  // The May occurrences still RENDER (the plan never drops them — "renders up to `until`").
  const days = plan.weeks.flatMap((w) => w.days);
  const may4 = days.find((d) => d.date === '2027-05-04');
  assert.ok(may4.chips.some((c) => c.itemId === 'e_wk'), 'the May 4 occurrence is in the plan');
  const chip = may4.chips.find((c) => c.itemId === 'e_wk');
  assert.equal(chip.pastTerm, true, 'the flagged series chip carries pastTerm');
  assert.equal(may4.chips.find((c) => c.itemId === 'e_once').pastTerm, false, 'a one-off is never flagged');

  // The Mon–Wed span paints as a ribbon segment per week row, flagged like any other occurrence.
  const bandSegs = plan.weeks.flatMap((w) => w.ribbons).filter((r) => r.itemId === 'e_band');
  assert.ok(bandSegs.length >= 1, 'the May spans are placed');
  for (const seg of bandSegs) assert.equal(seg.pastTerm, true, 'the flagged series ribbon carries pastTerm');
  const may3 = bandSegs.find((r) => r.firstDay === '2027-05-03');
  assert.ok(may3, 'the May 3 occurrence is planned');
  assert.equal(may3.continuesPrev, false);
  assert.equal(may3.continuesNext, false, 'Mon–Wed fits inside its week row');

  // Without the term in the plan input, nothing is flagged.
  const open = planMonth(model, range, {});
  const openChip = open.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-05-04')
    .chips.find((c) => c.itemId === 'e_wk');
  assert.equal(Boolean(openChip.pastTerm), false);
  const openSeg = open.weeks.flatMap((w) => w.ribbons).find((r) => r.itemId === 'e_band' && r.firstDay === '2027-05-03');
  assert.equal(Boolean(openSeg.pastTerm), false, 'an open term flags no ribbon');
});

test('§7.7 month render: the chip shows "⚠ past term end", says so in its label, and stays openable', () => {
  globalThis.document = fakeDocument;
  const doc = docOf(EVENTS);
  const { range, model } = modelFor(doc, 'month', '2027-05-12');
  const plan = planMonth(model, range, { termEnd: TERM_END });
  const opened = [];
  const container = fakeDocument.createElement('div');
  renderMonth(container, {
    plan, locale: 'en-US', titleId: 't',
    callbacks: { onOpenOccurrence: (itemId, key) => opened.push([itemId, key]) },
  });

  const chip = findAll(container, 'ntcal-chip').find((c) => c.dataset.itemId === 'e_wk');
  assert.ok(chip, 'the May occurrence still renders');
  assert.equal(chip.dataset.pastTerm, 'true');
  assert.match(chip.textContent, /⚠ past term end/, 'the visible flag is painted');
  assert.match(chip.getAttribute('aria-label'), /past term end/, 'the label folds the flag in');
  assert.ok(findAll(chip, 'ntcal-past-term').length === 1, 'exactly one mark span');
  chip.click();
  assert.equal(opened.length, 1, 'the flag does not block the click');

  // The multi-day span carries the same flag on every ribbon segment it paints.
  const spanRibbons = findAll(container, 'ntcal-ribbon').filter((c) => c.dataset.itemId === 'e_band');
  assert.ok(spanRibbons.length >= 1, 'the May spans still render');
  for (const span of spanRibbons) {
    assert.equal(span.dataset.pastTerm, 'true');
    assert.match(span.textContent, /⚠ past term end/);
    assert.match(span.getAttribute('aria-label'), /past term end/);
  }

  // The one-off is untouched.
  const once = findAll(container, 'ntcal-chip').find((c) => c.dataset.itemId === 'e_once');
  assert.equal(once.dataset.pastTerm, 'false');
  assert.equal(findAll(once, 'ntcal-past-term').length, 0);
  assert.doesNotMatch(once.getAttribute('aria-label'), /past term end/);
});

test('§7.7 month render: with no term end in the plan input, no mark appears anywhere', () => {
  globalThis.document = fakeDocument;
  const doc = docOf(EVENTS);
  const { range, model } = modelFor(doc, 'month', '2027-05-12');
  const plan = planMonth(model, range, {});
  const container = fakeDocument.createElement('div');
  renderMonth(container, { plan, locale: 'en-US', titleId: 't', callbacks: {} });
  assert.equal(findAll(container, 'ntcal-past-term').length, 0, 'no flag without a term end');
  const chip = findAll(container, 'ntcal-chip').find((c) => c.dataset.itemId === 'e_wk');
  assert.ok(chip, 'the occurrence still renders');
  assert.equal(chip.dataset.pastTerm, 'false');
});

// ---------------------------------------------------------------------------------------------
// Week/Day: the view computes the flag (planTimeGrid's input never receives the term)
// ---------------------------------------------------------------------------------------------

test('§7.7 timegrid render: a flagged box is marked, labelled, and never dropped', () => {
  globalThis.document = fakeDocument;
  const doc = docOf(EVENTS);
  const { range, model } = modelFor(doc, 'day', '2027-05-04');
  const plan = planTimeGrid(model, range, {});
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan, model, locale: 'en-US', titleId: 't', callbacks: {}, settings: doc.settings });

  const box = findAll(container, 'ntcal-event').find((n) => n.dataset.itemId === 'e_wk');
  assert.ok(box, 'the May 4 occurrence still renders in the box');
  assert.equal(box.dataset.pastTerm, 'true');
  assert.match(box.textContent, /⚠ past term end/, 'the visible flag is painted');
  assert.match(box.getAttribute('aria-label'), /past term end/, 'the label folds the flag in');

  const once = findAll(container, 'ntcal-event').find((n) => n.dataset.itemId === 'e_once');
  assert.equal(once.dataset.pastTerm, 'false');
  assert.doesNotMatch(once.getAttribute('aria-label'), /past term end/);
});

test('§7.7 timegrid render: an all-day strip chip of a flagged series is marked too', () => {
  globalThis.document = fakeDocument;
  const doc = docOf(EVENTS);
  // Monday 2027-05-03: the Mon–Wed band's first day.
  const { range, model } = modelFor(doc, 'day', '2027-05-03');
  const plan = planTimeGrid(model, range, {});
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan, model, locale: 'en-US', titleId: 't', callbacks: {}, settings: doc.settings });

  const chip = findAll(container, 'ntcal-tg-alldaychip').find((c) => c.dataset.itemId === 'e_band');
  assert.ok(chip, 'the band still renders in the strip');
  assert.equal(chip.dataset.pastTerm, 'true');
  assert.match(chip.textContent, /⚠ past term end/);
  assert.match(chip.getAttribute('aria-label'), /past term end/);
});

test('§7.7 timegrid render: a document with no term end flags nothing, and a missing model is safe', () => {
  globalThis.document = fakeDocument;
  const doc = docOf(EVENTS, { termEnd: null });
  const { range, model } = modelFor(doc, 'day', '2027-05-04');
  const plan = planTimeGrid(model, range, {});
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan, model, locale: 'en-US', titleId: 't', callbacks: {}, settings: doc.settings });
  assert.equal(findAll(container, 'ntcal-past-term').length, 0, 'no term end, no flags');

  // Older call sites pass no model at all; the flag computation must not throw.
  const container2 = fakeDocument.createElement('div');
  renderTimeGrid(container2, { plan, locale: 'en-US', titleId: 't', callbacks: {}, settings: doc.settings });
  const box = findAll(container2, 'ntcal-event').find((n) => n.dataset.itemId === 'e_wk');
  assert.equal(box.dataset.pastTerm, 'false');
});
});

describe("defect-m5-m7", async () => {
/**
 * defect-m5-m7.test.js — regression tests for two measured defects:
 *
 * M5 (spec §5.2 ~731-732, ~847-851, scenario A-19's rule): an event whose endExclusive falls on
 * midnight must report caps.endsHere = true on its last OCCUPIED day (occ.lastDay), never be
 * announced as continuing into the next day, and be drawn on that day.
 *
 * M7 (spec §5.3, scenario A-58): in Month view a chip pushed past a day's chip limit is
 * "an item in that day not painted" — it counts in the day's hiddenCount, is named in the cell
 * label, and becomes painted once the day is expanded. Multi-day events are per-day chips: with
 * no band lanes, several overlapping spans compete for the same chip list like any other items.
 */


function planDoc(events, view, anchor, extra = {}) {
  const doc = normalize(parseDocument(JSON.stringify(docWithLocal({ events })), [], { zone: 'America/New_York' }));
  const range = viewRange(view, anchor, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York' });
  return { model, range, planTimeGrid: (g) => planTimeGrid(model, range, g), planMonth: (g) => planMonth(model, range, g) };
}

const timed = (id, title, start, end) => ({ id, title, allDay: false, start, end });
const allDay = (id, title, start, end) => ({ id, title, allDay: true, start, end });

// --- M5 ---------------------------------------------------------------------------------------

test('M5: a one-day timed event ending exactly at midnight ends here on its only day', () => {
  const { model, planTimeGrid } = planDoc(
    [timed('e_late', 'Late night', '2027-02-16T22:00', '2027-02-17T00:00')],
    'day', '2027-02-16');

  const occ = model.occurrences.find((o) => o.itemId === 'e_late');
  // The event occupies 2027-02-16 only; endExclusive is the day AFTER the last occupied day.
  assert.equal(occ.firstDay, '2027-02-16');
  assert.equal(occ.lastDay, '2027-02-16');
  assert.deepEqual(occ.days ?? [occ.firstDay], ['2027-02-16']);

  // In a window that covers the event, the box is drawn at its real 2-hour height on 02-16.
  const full = planTimeGrid({ dayStartHour: 0, dayEndHour: 24 });
  const col = full.columns.find((c) => c.date === '2027-02-16');
  const box = col.boxes.find((b) => b.itemId === 'e_late');
  assert.ok(box, 'the box is drawn on the event day');
  assert.equal(box.caps.startsHere, true);
  assert.equal(box.caps.endsHere, true, 'endsHere is true on the ending day (§5.2, ~731-732)');
  assert.equal(box.startMin, 22 * 60);
  assert.equal(box.endMin, 24 * 60);
  assert.equal(box.height, 96, '2 hours at 48px/hour — not a collapsed sliver');

  // It must NOT appear in the all-day strip as a continuation.
  for (const lane of col.allDay.lanes) {
    for (const entry of lane) assert.notEqual(entry?.key, occ.key, 'no all-day strip entry');
  }
  // Nor on the following day.
  const next = full.columns.find((c) => c.date === '2027-02-17');
  if (next) {
    assert.ok(!next.boxes.some((b) => b.itemId === 'e_late'), 'nothing drawn the next day');
    for (const lane of next.allDay.lanes) {
      for (const entry of lane) assert.notEqual(entry?.key, occ.key, 'no continuation the next day');
    }
  }

  // A narrowed window (00:00–22:00) never hides the event: it starts at the window's end edge,
  // so the pin-to-bottom rule (§5.2) keeps it visible with its time annotation. The default window
  // is now the full day, where nothing pins, so this regression pins against an explicit window.
  const pinned = planTimeGrid({ dayStartHour: 0, dayEndHour: 22 });
  const pcol = pinned.columns.find((c) => c.date === '2027-02-16');
  const pbox = pcol.boxes.find((b) => b.itemId === 'e_late');
  assert.equal(pbox.pinned, 'bottom', 'outside the visible window the box pins to the bottom edge');
  assert.equal(pbox.caps.endsHere, true, 'caps are correct regardless of the window');
});

test('M5: a multi-day timed event ending at midnight is drawn on its last day, not striped', () => {
  const { model, planTimeGrid } = planDoc(
    [timed('e_span', 'Spanner', '2027-02-16T22:00', '2027-02-18T00:00')],
    'week', '2027-02-16');

  const occ = model.occurrences.find((o) => o.itemId === 'e_span');
  assert.equal(occ.lastDay, '2027-02-17', 'midnight end means 02-17 is the last occupied day');

  const plan = planTimeGrid({ dayStartHour: 0, dayEndHour: 24 });
  const first = plan.columns.find((c) => c.date === '2027-02-16');
  const last = plan.columns.find((c) => c.date === '2027-02-17');

  const fbox = first.boxes.find((b) => b.itemId === 'e_span');
  assert.ok(fbox, 'drawn on the first day');
  assert.deepEqual(fbox.caps, { startsHere: true, endsHere: false }, 'clipped box on the first day (A-19 pattern)');

  const lbox = last.boxes.find((b) => b.itemId === 'e_span');
  assert.ok(lbox, 'drawn on the last day (§5.3 ~847-851)');
  assert.deepEqual(lbox.caps, { startsHere: false, endsHere: true }, 'endsHere true on the ending day');
  assert.equal(lbox.startMin, 0);
  assert.equal(lbox.endMin, 24 * 60, 'the full last day is covered');

  for (const lane of last.allDay.lanes) {
    for (const entry of lane) assert.notEqual(entry?.key, occ.key, 'no strip entry on the last day');
  }
});

// --- M7 ---------------------------------------------------------------------------------------

const M7_SPANS = [
  allDay('e1', 'Band One', '2027-03-08', '2027-03-12'),
  allDay('e2', 'Band Two', '2027-03-09', '2027-03-10'),
  allDay('e3', 'Band Three', '2027-03-10', '2027-03-11'),
  allDay('e4', 'Band Four', '2027-03-07', '2027-03-14'),
];

function m7(expandedDays) {
  const { planMonth } = planDoc(M7_SPANS, 'month', '2027-03-10');
  // chipsPerDay 2 pins the overflow: on 03-10 four spans compete, two paint, two hide (A-58).
  const p = planMonth({ cellHeight: 120, chipsPerDay: 2, expandedDays });
  const week = p.weeks.find((w) => w.dates.includes('2027-03-10'));
  const day = (date) => week.days.find((d) => d.date === date);
  return { week, day };
}

test('M7 / A-58: multi-day spans paint as week-row ribbon segments, every span counted on every day it covers', () => {
  const { week, day } = m7(new Set());
  const d10 = day('2027-03-10');
  assert.equal(d10.totalCount, 4, 'every span covering the day counts in its total, painted or not');
  assert.deepEqual(week.ribbons.map((r) => r.itemId).sort(), ['e1', 'e2', 'e3', 'e4'],
    'one segment per span per week row');
  const seg = (id) => week.ribbons.find((r) => r.itemId === id);
  assert.deepEqual([seg('e4').startCol, seg('e4').colSpan], [0, 7],
    'Band Four spans the whole row 03-08..03-14');
  assert.equal(seg('e4').continuesPrev, true, 'the span started 03-07, before this row');
  assert.equal(seg('e4').continuesNext, false, 'and ends 03-14, the row\u0027s last day');
  assert.deepEqual([seg('e2').startCol, seg('e2').colSpan], [1, 2], 'Band Two covers 03-09..03-10');

  // Overlapping segments never share a lane, so no span is ever squeezed out (A-58: no data loss).
  assert.equal(week.ribbonLanes, 4, 'four overlapping spans stack into four lanes, all painted');

  // Exact per-day coverage counts (ribbons count toward every day they cover).
  assert.equal(day('2027-03-09').totalCount, 3, '03-09: Band Four, One, Two');
  assert.equal(day('2027-03-11').totalCount, 3, '03-11: Band Four, One, Three');
  assert.equal(day('2027-03-08').totalCount, 2, '03-08: Band Four, One');
});

test('M7 / A-58: a span crossing the row edge paints a continuation segment in the adjacent row, and ribbon-free weeks reserve nothing', () => {
  const { planMonth } = planDoc(M7_SPANS, 'month', '2027-03-10');
  const p = planMonth({ cellHeight: 120 });
  const prev = p.weeks.find((w) => w.dates.includes('2027-03-07'));
  assert.ok(prev, 'the grid includes the row 03-01..03-07');
  const head = prev.ribbons.find((r) => r.itemId === 'e4');
  assert.ok(head, 'that row paints Band Four\u0027s first day as its own segment');
  assert.equal(head.continuesNext, true, 'the segment says the span continues past the row edge');
  assert.equal(head.continuesPrev, false);
  assert.deepEqual([head.startCol, head.colSpan], [6, 1], 'one day wide, on Sunday 03-07');
  assert.equal(prev.ribbons.length, 1, 'no other span reaches that row');
  assert.ok(prev.ribbonPad > 0, 'the ribbon week gives its top band to the ribbons');

  const next = p.weeks.find((w) => w.dates.includes('2027-03-15'));
  assert.equal(next.ribbons.length, 0, 'Band Four ended 03-14');
  assert.equal(next.ribbonPad, 0, 'a ribbon-free week reserves no band — no empty-band gaps');
});

test('M7 / A-58: the rendered cells name every covering span, paint one openable segment per row, and mark continuations', async () => {
  const { fakeDocument, findAll } = await import('./fake-dom.js');
  globalThis.document = fakeDocument;
  const { renderMonth } = await import('../../src/calloy/view-month.js');

  const { planMonth } = planDoc(M7_SPANS, 'month', '2027-03-10');
  const p = planMonth({ cellHeight: 120 });
  const opened = [];
  const container = fakeDocument.createElement('div');
  renderMonth(container, {
    plan: p, locale: 'en-US', titleId: 'ntcal-title-x',
    callbacks: { onOpenOccurrence: (itemId, key) => opened.push([itemId, key]) },
  });

  // Every span covering 03-10 is named in the cell label — painted segments never hide from a
  // screen reader, and the label lists the ribbons above the day's chips.
  const cell = findAll(container, 'ntcal-cell').find((c) => c.dataset.ntcalDate === '2027-03-10');
  assert.ok(cell, 'the 03-10 cell exists');
  const label = cell.getAttribute('aria-label');
  for (const title of ['Band One', 'Band Two', 'Band Three', 'Band Four']) {
    assert.match(label, new RegExp(title), `the cell label names ${title}`);
  }

  // One segment button per row per span: four in the 03-08 row plus Band Four's head in 03-01..07.
  const ribbons = findAll(container, 'ntcal-ribbon');
  assert.equal(ribbons.length, 5, 'four row segments plus the head segment');
  assert.equal(ribbons.filter((r) => r.dataset.itemId === 'e4').length, 2, 'Band Four paints two segments');

  const cellOf = (date) => findAll(container, 'ntcal-cell').find((c) => c.dataset.ntcalDate === date);
  const head = findAll(cellOf('2027-03-07'), 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e4');
  assert.ok(head, 'the head segment is hosted by the row\u0027s covered day 03-07');
  assert.match(head.textContent, /^Band Four »/, 'the head carries the next-row continuation mark');
  const body = findAll(cellOf('2027-03-08'), 'ntcal-ribbon').find((r) => r.dataset.itemId === 'e4');
  assert.ok(body, 'the row segment is hosted by the row\u0027s first covered day');
  assert.match(body.textContent, /^« Band Four/, 'the segment carries the previous-row continuation mark');
  assert.match(body.getAttribute('aria-label'), /Band Four, Sunday, March 7, 2027 to Sunday, March 14, 2027, all day/);
  assert.match(body.getAttribute('aria-label'), /continued from the previous day/);
  body.click();
  assert.equal(opened.length, 1, 'a segment opens its occurrence');
  assert.equal(opened[0][0], 'e4');
});

test('timed RDATE-only event renders on both the original start date and the extra date', () => {
  const doc = normalize(docWithLocal({
    events: [{
      id: 'e_rdate', title: 'Pop-up', start: '2027-01-15T09:00', end: '2027-01-15T10:00',
      allDay: false, recurrence: null, rdates: ['2027-01-16T09:00'],
    }],
    tasks: [{
      id: 't_rdate', title: 'Two-day check', dueDate: '2027-01-15', dueTime: null,
      done: false, recurrence: null, rdates: ['2027-01-16'],
      completions: { '2027-01-16': '2027-01-16T10:00:00Z' },
    }],
  }), [], { zone: 'America/New_York' });
  const m = buildModel(doc, viewRange('week', '2027-01-15', { firstDayOfWeek: 1 }), { zone: 'America/New_York' });
  const occs = m.occurrences.filter((o) => o.itemId === 'e_rdate');
  assert.deepEqual(occs.map((o) => o.days[0]), ['2027-01-15', '2027-01-16']);
  const tOccs = m.occurrences.filter((o) => o.itemId === 't_rdate');
  assert.deepEqual(tOccs.map((o) => [o.firstDay, o.done]), [['2027-01-15', false], ['2027-01-16', true]]);
});

});
