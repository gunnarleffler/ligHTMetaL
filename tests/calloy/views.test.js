/** Consolidated CALloy tests: plan.test.js, timegrid.test.js, agenda.test.js */
import assert from 'node:assert/strict';
import { test, describe } from "node:test";
import { buildModel, viewRange, toDisplayView } from "../../src/calloy/model.js";
import { planMonth, monthGeometry, planAgenda, planTimeGrid, timeGridGeometry, minuteToY, yToMinute, snapMinutes, createRangeFromY } from "../../src/calloy/plan.js";
import { normalize, parseDocument, LIMITS } from "../../src/calloy/doc.js";
import { fixtureText, docWithLocal } from "./helpers.js";
import { readFileSync } from "node:fs";
import { renderTimeGrid } from "../../src/calloy/view-timegrid.js";
import { createGridKeyboard } from "../../src/calloy/grid.js";
import { dateLong } from "../../src/calloy/format.js";
import { fakeDocument, findAll, findOne, getActiveElement, resetFocus } from "./fake-dom.js";

describe("plan", async () => {
/**
 * plan.test.js — spec §5.3 month geometry: rows, per-day chips, chip overflow, multi-day ribbons.
 * Scenarios A-7, A-8 and the multi-day rule A-9. Multi-day events are continuous ribbons — one
 * segment per week row, one title per weekly segment — painted above the cells; a week without
 * them reserves no band. Single-day items keep the per-day chip list.
 */


function plan(text, anchor, extra = {}) {
  const doc = normalize(parseDocument(text), [], { zone: 'America/New_York' });
  const range = viewRange('month', anchor, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York' });
  return { doc, range, model, plan: planMonth(model, range, extra) };
}

test('A-7: February 2027 is five Sunday-first rows, each day labelled', () => {
  const { plan: p } = plan(fixtureText('semester-2027'), '2027-02-18');
  assert.equal(p.weeks.length, 5);
  assert.equal(p.weeks[0].dates[0], '2027-01-31'); // Sunday
  assert.equal(p.weeks[0].dates[6], '2027-02-06'); // Saturday
  for (const week of p.weeks) {
    assert.equal(week.dates.length, 7);
    for (const day of week.days) assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test('days outside the term are flagged dim, never dropped (spec 5.1)', () => {
  const { plan: p, range } = plan(fixtureText('semester-2027'), '2027-02-18', {
    termStart: '2027-02-08',
    termEnd: '2027-02-21',
  });
  const days = p.weeks.flatMap((w) => w.days);
  // The grid size is the grid size: dimming is a class, not a filter.
  assert.equal(days.length, 35); // five Sunday-first rows
  assert.equal(range.start, '2027-01-31');
  for (const day of days) {
    const expected = day.date >= '2027-02-08' && day.date <= '2027-02-21';
    assert.equal(day.inTerm, expected, `${day.date} inTerm`);
  }
  assert.ok(days.some((d) => !d.inTerm), 'the grid reaches outside the term');

  // An absent bound is open, not 'nothing is in the term'.
  const open = plan(fixtureText('semester-2027'), '2027-02-18');
  assert.ok(open.plan.weeks.flatMap((w) => w.days).every((d) => d.inTerm));
});

test('month geometry derives the chip count from the measured cell height', () => {
  // Ribbon weeks give their top band to the ribbons at plan time (planMonth subtracts the pad);
  // the geometry itself describes the ribbon-free case: the whole cell body is chip space.
  const g = monthGeometry({ rows: 5, cellHeight: 120 });
  assert.equal(g.chipsPerDay, 4); // floor((120 - 24 - 6) / 20)
  const tall = monthGeometry({ rows: 5, cellHeight: 220 });
  assert.equal(tall.chipsPerDay, 6); // floor(184 / 20) = 9, clamped to 6
  const small = monthGeometry({ rows: 5, cellHeight: 96 });
  assert.equal(small.chipsPerDay, 3); // floor(66 / 20)
});

test('A-8: nine items on a day with chipsPerDay 4 -> 4 chips + 5 hidden', () => {
  const events = Array.from({ length: 9 }, (_, i) => ({
    id: `e${i}`, title: `event ${i}`, allDay: false,
    start: `2027-02-16T${String(8 + i).padStart(2, '0')}:00`,
    end: `2027-02-16T${String(8 + i).padStart(2, '0')}:30`,
  }));
  const { plan: p } = plan(JSON.stringify(docWithLocal({ events })), '2027-02-18', { chipsPerDay: 4 });
  const day = p.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-02-16');
  assert.equal(day.chips.length, 4);
  assert.equal(day.hiddenCount, 5);
  assert.equal(day.totalCount, 9);
  // chips are ordered by start time
  assert.deepEqual(day.chips.map((c) => c.title), ['event 0', 'event 1', 'event 2', 'event 3']);
});

test('A-8: expanding a day shows every item', () => {
  const events = Array.from({ length: 9 }, (_, i) => ({
    id: `e${i}`, title: `event ${i}`, allDay: false,
    start: `2027-02-16T${String(8 + i).padStart(2, '0')}:00`,
    end: `2027-02-16T${String(8 + i).padStart(2, '0')}:30`,
  }));
  const { plan: p } = plan(JSON.stringify(docWithLocal({ events })), '2027-02-18', {
    chipsPerDay: 4,
    expandedDays: new Set(['2027-02-16']),
  });
  const day = p.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-02-16');
  assert.equal(day.chips.length, 9);
  assert.equal(day.hiddenCount, 0);
});

test('A-9: a Mon–Fri all-day span is ONE ribbon segment over its week row', () => {
  // Fixture: e_spring_break, all-day 2027-03-15..2027-03-19 (Mon–Fri of the 03-14..03-20 row).
  const { plan: p } = plan(fixtureText('semester-2027'), '2027-03-18');
  const week = p.weeks.find((w) => w.dates.includes('2027-03-15'));
  const segs = week.ribbons.filter((s) => s.itemId === 'e_spring_break');
  assert.equal(segs.length, 1, 'one title per weekly segment — exactly one segment in the week');
  const seg = segs[0];
  assert.equal(seg.startCol, 1, 'the segment starts at Monday (column 1 of the Sunday-first row)');
  assert.equal(seg.colSpan, 5, 'and spans Mon–Fri');
  assert.equal(seg.firstDay, '2027-03-15');
  assert.equal(seg.lastDay, '2027-03-19');
  assert.equal(seg.continuesPrev, false);
  assert.equal(seg.continuesNext, false);
  assert.equal(seg.lane, 0);
  // The ribbon never double-paints: no chip of the span in any day cell of the row.
  for (const day of week.days) {
    assert.ok(!day.chips.some((c) => c.itemId === 'e_spring_break'), 'a multi-day event is a ribbon, never a chip');
  }
  // Every covered day counts the event in its cell total (the label names it there).
  for (const date of ['2027-03-15', '2027-03-19']) {
    const day = week.days.find((d) => d.date === date);
    assert.ok(day.totalCount >= 1, `${date} counts the span`);
  }
  const outside = week.days.find((d) => d.date === '2027-03-14');
  assert.ok(!outside.chips.some((c) => c.itemId === 'e_spring_break'));
});

test('A-9: a span across a week boundary is one segment per row, one key throughout', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_long', title: 'two weeks', start: '2027-03-29', end: '2027-04-08', allDay: true }],
  }));
  const { plan: p } = plan(text, '2027-04-01');
  // The test doc is Monday-first (helpers' docWith): rows 03-29..04-04 then 04-05..04-11.
  // 2027-03-29..2027-04-08 inclusive: 11 days.
  const segs = p.weeks.flatMap((w) => w.ribbons.filter((s) => s.itemId === 'e_long'));
  assert.equal(segs.length, 2, 'one segment per week row the span touches');
  assert.equal(new Set(segs.map((s) => s.key)).size, 1, 'one occurrence key on every segment');
  const [first, second] = segs;
  assert.equal(first.startCol, 0, 'Monday 03-29 starts its row');
  assert.equal(first.colSpan, 7, '03-29..04-04');
  assert.equal(first.continuesPrev, false);
  assert.equal(first.continuesNext, true, 'the span runs off the row edge');
  assert.equal(second.startCol, 0);
  assert.equal(second.colSpan, 4, '04-05..04-08');
  assert.equal(second.continuesPrev, true);
  assert.equal(second.continuesNext, false, 'the last segment ends the span');
  assert.equal(first.colSpan + second.colSpan, 11, 'the span never vanishes at a row edge');
});

test('ribbon lanes: overlapping spans stack, the longer one keeps the top lane', () => {
  const text = JSON.stringify(docWithLocal({
    events: [
      { id: 'e_short', title: 'short', start: '2027-02-03', end: '2027-02-05', allDay: true },
      { id: 'e_long', title: 'long', start: '2027-02-01', end: '2027-02-06', allDay: true },
    ],
  }));
  const { plan: p } = plan(text, '2027-02-18');
  const week = p.weeks[0]; // Sunday-first: 01-31..02-06
  const long = week.ribbons.find((s) => s.itemId === 'e_long');
  const short = week.ribbons.find((s) => s.itemId === 'e_short');
  assert.equal(long.lane, 0, 'the longer span keeps the top lane');
  assert.equal(short.lane, 1, 'the overlapping shorter span stacks below');
  assert.equal(week.ribbonLanes, 2);
  assert.equal(week.ribbonPad, 2 * (p.geometry.ribbonHeight + p.geometry.ribbonGap),
    'the week pads exactly its ribbon lanes');
});

test('a ribbon-free week reserves no band: no empty gap, full chip space', () => {
  const { plan: p } = plan(fixtureText('semester-2027'), '2027-02-18');
  const pads = p.weeks.map((w) => w.ribbonPad);
  assert.ok(pads.some((x) => x === 0), 'weeks without multi-day events pad nothing');
  for (const w of p.weeks) {
    assert.equal(w.ribbonPad, w.ribbonLanes * (p.geometry.ribbonHeight + p.geometry.ribbonGap));
    if (w.ribbonLanes === 0) assert.equal(w.ribbons.length, 0);
  }
  // A ribbon week gives the pad out of its chip space, never below one chip.
  const ribbonWeek = p.weeks.find((w) => w.ribbonPad > 0);
  assert.ok(ribbonWeek.chipLimit >= 1);
  assert.ok(ribbonWeek.chipLimit <= p.geometry.chipsPerDay);
});

test('a multi-day event never takes a chip slot, even on its first day', () => {
  const text = JSON.stringify(docWithLocal({
    events: [
      { id: 'e_aaa_solo', title: 'solo all-day', start: '2027-02-16', end: '2027-02-16', allDay: true },
      { id: 'e_zzz_span', title: 'span', start: '2027-02-16', end: '2027-02-18', allDay: true },
    ],
  }));
  const { plan: p } = plan(text, '2027-02-18');
  const week = p.weeks.find((w) => w.dates.includes('2027-02-16'));
  const day = week.days.find((d) => d.date === '2027-02-16');
  // The chip list holds only the single-day event; the span lives above the cells as a ribbon.
  assert.deepEqual(day.chips.map((c) => c.itemId), ['e_aaa_solo']);
  const seg = week.ribbons.find((s) => s.itemId === 'e_zzz_span');
  assert.ok(seg, 'the span is a ribbon on its week');
  assert.equal(seg.startCol, 1, 'Tuesday 02-16 in the Monday-first 02-15.. row');
  assert.equal(seg.colSpan, 3);
  assert.equal(day.totalCount, 2, 'the day counts the chip AND the ribbon covering it');
});

test('a timed event longer than the 400-day occ.days cap still paints its far days', () => {
  // 2026-01-01..2027-06-01 is 517 days; the model caps occ.days at 400 entries, so day coverage
  // must come from firstDay/lastDay or the ribbon silently vanishes past ~2027-02.
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_epic', title: 'Expedition', start: '2026-01-01T09:00', end: '2027-06-01T09:00' }],
  }));
  const { plan: p } = plan(text, '2027-05-20');
  // May 2027, Monday-first (the test doc's setting): rows 04-26..05-02 … 05-31..06-06 —
  // the span touches every row, and its last day (06-01) lands in the final row.
  const segs = p.weeks.flatMap((w) => w.ribbons.filter((s) => s.itemId === 'e_epic'));
  assert.ok(segs.length >= 5, 'the ribbon runs through every week row of the month');
  assert.ok(segs.slice(0, -1).every((s) => s.continuesPrev && s.continuesNext),
    'middle segments continue both ways');
  const last = segs.at(-1);
  assert.equal(last.continuesNext, false, 'the far end of the span is covered: the last segment ends it');
});

test('per-day overflow counts every unpainted chip, and expanding shows all', () => {
  const text = JSON.stringify(docWithLocal({
    events: [
      { id: 'e1', title: 'one', start: '2027-02-16', end: '2027-02-16', allDay: true },
      { id: 'e2', title: 'two', start: '2027-02-16', end: '2027-02-16', allDay: true },
      { id: 'e3', title: 'three', start: '2027-02-16', end: '2027-02-16', allDay: true },
    ],
  }));
  const { plan: p } = plan(text, '2027-02-18', { chipsPerDay: 2 });
  const day = p.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-02-16');
  assert.equal(day.totalCount, 3);
  assert.deepEqual(day.chips.map((c) => c.itemId), ['e1', 'e2'], 'the first chipsPerDay are painted');
  assert.equal(day.hiddenCount, 1);
  assert.deepEqual(day.hiddenChips.map((c) => c.itemId), ['e3'], 'the unpainted chip stays nameable for the cell label');

  const expanded = plan(text, '2027-02-18', { chipsPerDay: 2, expandedDays: new Set(['2027-02-16']) });
  const day2 = expanded.plan.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-02-16');
  assert.equal(day2.chips.length, 3, 'expanding paints every chip');
  assert.equal(day2.hiddenCount, 0);
  assert.deepEqual(day2.hiddenChips, []);
});

test('placement order: timed events, timed tasks, then date-only tasks', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e1', title: 'timed event', start: '2027-02-16T09:00', end: '2027-02-16T10:00', allDay: false }],
    tasks: [
      { id: 't1', title: 'date task', dueDate: '2027-02-16', dueTime: null },
      { id: 't2', title: 'timed task', dueDate: '2027-02-16', dueTime: '14:00' },
    ],
  }));
  const { plan: p } = plan(text, '2027-02-18', { chipsPerDay: 4 });
  const day = p.weeks.flatMap((w) => w.days).find((d) => d.date === '2027-02-16');
  assert.deepEqual(day.chips.map((c) => c.title), ['timed event', 'timed task', 'date task']);
});

// --- agenda (planAgenda) ---------------------------------------------------------------------------

function agenda(text, range) {
  const doc = normalize(parseDocument(text), [], { zone: 'America/New_York' });
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  return { model, plan: planAgenda(model, range) };
}

/** every agenda row for `itemId`, with the civil day it landed on */
const agendaRows = (p, itemId) => p.days.flatMap((d) => d.rows
  .filter((r) => r.itemId === itemId)
  .map((r) => ({ date: d.date, key: r.key, title: r.title })));

test('A-76c: an ongoing multi-day all-day event shows once, on the first in-range day', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_span', title: 'Spanning', start: '2027-03-01', end: '2027-03-06', allDay: true }],
  }));
  const range = { start: '2027-03-02', endExclusive: '2027-03-04' };
  const { model, plan: p } = agenda(text, range);
  assert.equal(model.occurrences.length, 1, 'the model has the occurrence');
  assert.equal(model.occurrences[0].days, null, 'all-day multi-day occurrences have no day list');
  const rows = agendaRows(p, 'e_span');
  assert.equal(rows.length, 1, 'exactly one agenda row');
  assert.equal(rows[0].date, '2027-03-02', 'placed on the first in-range day, not the out-of-range firstDay');
  assert.equal(p.itemCount, 1);
});

test('agenda: an all-day event entirely inside the range stays on its own first day', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_span', title: 'Spanning', start: '2027-03-03', end: '2027-03-05', allDay: true }],
  }));
  const { plan: p } = agenda(text, { start: '2027-03-01', endExclusive: '2027-03-08' });
  const rows = agendaRows(p, 'e_span');
  assert.equal(rows.length, 1, 'still one row, no regression');
  assert.equal(rows[0].date, '2027-03-03');
});

test('agenda: a timed multi-day event is placed by its covered days, unchanged', () => {
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_timed', title: 'Late night', start: '2027-03-01T22:00', end: '2027-03-02T01:00', allDay: false }],
  }));
  const { plan: p } = agenda(text, { start: '2027-03-02', endExclusive: '2027-03-03' });
  const rows = agendaRows(p, 'e_timed');
  assert.equal(rows.length, 1, 'one row on the first covered day in range');
  assert.equal(rows[0].date, '2027-03-02');
});

test('agenda: an event that began before the 400-day cap still shows in a later week', () => {
  // The model caps `occ.days` at 400 entries (a performance guard, not a completeness promise):
  // an event from 2027-01-01 to 2028-06-01 has a list ending 2028-02-04, so placing rows off the
  // list dropped the event entirely from the week of 2028-03-01. Placement now uses the
  // firstDay/lastDay span, like Month already did.
  const text = JSON.stringify(docWithLocal({
    events: [{ id: 'e_long', title: 'Long', start: '2027-01-01T09:00', end: '2028-06-01T09:00' }],
  }));
  const range = { start: '2028-03-01', endExclusive: '2028-03-08' };
  const { model, plan: p } = agenda(text, range);
  assert.equal(model.occurrences[0].days.length, 400, 'the covered-days list really is capped');
  const rows = agendaRows(p, 'e_long');
  assert.deepEqual(rows.map((r) => r.date), ['2028-03-01'], 'one row, on the first in-range day');
  assert.equal(p.itemCount, 1);
});

});

describe("timegrid", async () => {
/**
 * timegrid.test.js — spec §5.4: clustering, column packing, the maxStack cap, span widening,
 * day clipping, the all-day strip, and the click-to-create snap (A-13 … A-19); plus the §6.5
 * semantic structure of the rendered Week/Day view.
 */


/** The document under test: `docWithLocal` overrides (local civil literals → v2), normalized. */
const docOf = (overrides = {}) =>
  normalize(parseDocument(JSON.stringify(docWithLocal(overrides))), [], { zone: 'America/New_York' });

/** Plans a week (or day) grid for a document built from `overrides`, at the given anchor date. */
function grid(overrides, anchor, view = 'week', extra = {}) {
  const doc = docOf(overrides);
  const range = viewRange(view, anchor, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York' });
  return { doc, model, range, plan: planTimeGrid(model, range, extra) };
}

const column = (p, date) => p.columns.find((c) => c.date === date);
const box = (p, date, itemId) => column(p, date).boxes.find((b) => b.itemId === itemId);

const at = (id, title, start, end) => ({ id, title, start, end });

test('A-13: three overlapping items make one cluster; A→col0, B→col1, C→col0; heights are exact', () => {
  const events = [
    at('e_a', 'A', '2027-02-16T09:00', '2027-02-16T10:00'),
    at('e_b', 'B', '2027-02-16T09:30', '2027-02-16T10:30'),
    at('e_c', 'C', '2027-02-16T10:00', '2027-02-16T11:00'),
  ];
  const { plan: p } = grid({ events }, '2027-02-16');
  const col = column(p, '2027-02-16');
  assert.equal(col.boxes.length, 3);

  const a = box(p, '2027-02-16', 'e_a');
  const b = box(p, '2027-02-16', 'e_b');
  const c = box(p, '2027-02-16', 'e_c');
  assert.equal(a.col, 0);
  assert.equal(b.col, 1);
  assert.equal(c.col, 0);
  assert.equal(new Set(col.boxes.map((x) => x.clusterKey)).size, 1, 'one cluster of three');

  assert.equal(a.leftPercent, 0);
  assert.equal(a.widthPercent, 50);
  assert.equal(b.leftPercent, 50);
  assert.equal(b.widthPercent, 50);
  for (const x of [a, b, c]) assert.equal(x.height, 48, 'a 60-minute box is exactly one hour row');

  // SPEC DISCREPANCY: §5.4's worked check says C renders full width because "nothing in column 1
  // during 10:00-11:00". B occupies column 1 from 09:30 to 10:30, which overlaps [10:00, 11:00) by
  // 30 minutes, so the normative span rule gives span 1. Following the rule is what keeps C from
  // painting over B; the worked check's parenthetical is simply untrue. Implemented: 50 %.
  assert.equal(c.widthPercent, 50);
  assert.equal(c.span, 1);
});

test('A-14: touching items are two clusters, each full width, no gap', () => {
  const events = [
    at('e_a', 'A', '2027-02-16T09:00', '2027-02-16T10:00'),
    at('e_b', 'B', '2027-02-16T10:00', '2027-02-16T11:00'),
  ];
  const { plan: p } = grid({ events }, '2027-02-16');
  const a = box(p, '2027-02-16', 'e_a');
  const b = box(p, '2027-02-16', 'e_b');
  assert.notEqual(a.clusterKey, b.clusterKey, '10:00 == 10:00 does not overlap');
  assert.equal(a.widthPercent, 100);
  assert.equal(b.widthPercent, 100);
  assert.equal(a.height + b.height, 96);
  assert.equal(minuteToY(600, p.geometry), b.top, 'B starts exactly where A ends');
});

test('A-15: six mutually overlapping items cap at maxStack, and expand uncapped on request', () => {
  const events = Array.from({ length: 6 }, (_, i) =>
    at(`e_${i}`, `E${i}`, '2027-02-16T09:00', '2027-02-16T10:00'),
  );
  const { plan: p } = grid({ events }, '2027-02-16');
  const col = column(p, '2027-02-16');
  const bars = col.boxes.filter((b) => !b.marker);
  const markers = col.boxes.filter((b) => b.marker);
  assert.equal(bars.length, 3);
  assert.equal(markers.length, 1);
  // SPEC DISCREPANCY: A-15 expects a "+2 more" marker. The normative cap makes 6 - (maxStack - 1)
  // = 3 hidden, so the marker reads +3. §5.4's own "hidden = boxes with col >= maxStack - 1" is
  // what this follows; A-15's count looks like an off-by-one. A-15's "4 columns painted" does
  // match: three box columns plus the marker column.
  assert.equal(markers[0].hiddenCount, 3);
  const painted = new Set([...bars, ...markers].map((b) => b.col));
  assert.equal(painted.size, 4, 'three box columns plus the marker column');
  assert.equal(markers[0].col, 3);

  const expanded = grid({ events }, '2027-02-16', 'week', {
    expandedClusters: new Set([bars[0].clusterKey]),
  });
  const expandedBars = column(expanded.plan, '2027-02-16').boxes.filter((b) => !b.marker);
  assert.equal(expandedBars.length, 6);
  assert.equal(new Set(expandedBars.map((b) => b.col)).size, 6);
});

test('A-19: a midnight-crossing event clips per day, keeps one key, and sets continuation caps', () => {
  const events = [at('e_night', 'Night', '2027-02-19T22:00', '2027-02-20T01:30')];
  // The default window is the full day, so both halves are drawn where they fall. Under a
  // narrowed 07:00–22:00 window both halves lie wholly outside it and are pinned to its edges
  // (spec §5.2) — the tests below cover that case.
  const { plan: p } = grid({ events }, '2027-02-19');

  const first = box(p, '2027-02-19', 'e_night');
  const second = box(p, '2027-02-20', 'e_night');
  assert.ok(first && second, 'both days paint a box');
  assert.equal(first.key, second.key);
  assert.deepEqual(first.caps, { startsHere: true, endsHere: false });
  assert.deepEqual(second.caps, { startsHere: false, endsHere: true });

  assert.equal(first.startMin, 22 * 60);
  assert.equal(first.endMin, 24 * 60, 'runs to the bottom of the 19th');
  assert.equal(second.startMin, 0);
  assert.equal(second.endMin, 90, 'ends at 01:30 on the 20th');
  assert.equal(second.height, 72);
});

test('A-19 in the default full-day window: both halves paint at their true positions, nothing is pinned', () => {
  const events = [at('e_night', 'Night', '2027-02-19T22:00', '2027-02-20T01:30')];
  const { plan: p } = grid({ events }, '2027-02-19');
  assert.equal(p.gridHeight, 1152, 'the default window is the full day: 24 rows of 48 px');

  const first = box(p, '2027-02-19', 'e_night');
  const second = box(p, '2027-02-20', 'e_night');
  assert.equal(first.key, second.key);
  assert.deepEqual(first.caps, { startsHere: true, endsHere: false });
  assert.deepEqual(second.caps, { startsHere: false, endsHere: true });

  // The true per-day clip travels with the box; only the painted interval moves.
  assert.deepEqual([first.rawStart, first.rawEnd], [22 * 60, 24 * 60]);
  assert.deepEqual([second.rawStart, second.rawEnd], [0, 90]);

  // Nothing is outside a full-day window, so nothing is pinned or flagged: both halves keep
  // their real positions and are reachable by scrolling (regression: the default used to be a
  // 07:00–22:00 window in which both halves were pinned to the edges).
  assert.equal(first.pinned, null);
  assert.equal(first.outsideVisibleHours, false);
  assert.deepEqual([first.top, first.height], [22 * 48, 2 * 48], '22:00–24:00 at its real position');
  assert.equal(second.pinned, null);
  assert.equal(second.outsideVisibleHours, false);
  assert.deepEqual([second.top, second.height], [0, 90 / 60 * 48], '00:00–01:30 at its real position');
  assert.equal(p.outsideWindowCount, 0);
});

test('A-19 in a narrowed 07:00–22:00 window: both halves are pinned to the edges, the per-day clip is kept', () => {
  const events = [at('e_night', 'Night', '2027-02-19T22:00', '2027-02-20T01:30')];
  const { plan: p } = grid({ events }, '2027-02-19', 'week', { dayStartHour: 7, dayEndHour: 22 });
  assert.equal(p.gridHeight, 720);

  const first = box(p, '2027-02-19', 'e_night');
  const second = box(p, '2027-02-20', 'e_night');
  assert.equal(first.key, second.key);
  assert.deepEqual(first.caps, { startsHere: true, endsHere: false });
  assert.deepEqual(second.caps, { startsHere: false, endsHere: true });

  // The true per-day clip travels with the box; only the painted interval moves.
  assert.deepEqual([first.rawStart, first.rawEnd], [22 * 60, 24 * 60]);
  assert.deepEqual([second.rawStart, second.rawEnd], [0, 90]);

  // 22:00 starts at dayEndHour: bottom edge. 01:30 ends before dayStartHour: top edge.
  assert.equal(first.pinned, 'bottom');
  assert.equal(first.outsideVisibleHours, true);
  assert.deepEqual([first.top, first.height], [684, 36], 'last 36 px of a 720 px grid');
  assert.equal(second.pinned, 'top');
  assert.equal(second.outsideVisibleHours, true);
  assert.deepEqual([second.top, second.height], [0, 36]);
  assert.equal(p.outsideWindowCount, 2);
});

test('A-16: a click snaps down to the slot grid and creates a one-hour default range', () => {
  const g = timeGridGeometry({ slotMinutes: 15 });
  const y = minuteToY(10 * 60 + 7.5, g); // the pixel midpoint of the 10:00–10:15 slot
  const range = createRangeFromY(y, g);
  assert.equal(range.startMin, 600);
  assert.equal(range.endMin, 660);
  assert.equal(snapMinutes(607.5, 15), 600);
  assert.equal(yToMinute(y, g), 607.5);
  // A click before the window opens clamps onto the grid, never off it.
  assert.equal(createRangeFromY(-500, g).startMin, 0);
});

test('items outside a narrowed visible window are flagged, never dropped', () => {
  const events = [
    at('e_early', 'Early', '2027-02-16T02:00', '2027-02-16T03:00'),
    at('e_late', 'Late', '2027-02-16T23:00', '2027-02-16T23:30'),
    at('e_ok', 'Ok', '2027-02-16T09:00', '2027-02-16T09:30'),
  ];
  // The default window is the full day (flagging nothing); this regression is about a narrowed one.
  const { plan: p } = grid({ events }, '2027-02-16', 'week', { dayStartHour: 7, dayEndHour: 22 });
  assert.equal(column(p, '2027-02-16').boxes.length, 3);
  assert.equal(box(p, '2027-02-16', 'e_early').outsideVisibleHours, true);
  assert.equal(box(p, '2027-02-16', 'e_late').outsideVisibleHours, true);
  assert.equal(box(p, '2027-02-16', 'e_ok').outsideVisibleHours, false);
  assert.equal(p.outsideWindowCount, 2);
});

test('the default full-day window flags nothing: early and late events paint at their real hours', () => {
  const events = [
    at('e_early', 'Early', '2027-02-16T02:00', '2027-02-16T03:00'),
    at('e_late', 'Late', '2027-02-16T23:00', '2027-02-16T23:30'),
  ];
  const { plan: p } = grid({ events }, '2027-02-16');
  assert.equal(p.gridHeight, 1152, 'the default window is the whole day');
  const early = box(p, '2027-02-16', 'e_early');
  const late = box(p, '2027-02-16', 'e_late');
  assert.equal(early.outsideVisibleHours, false);
  assert.equal(late.outsideVisibleHours, false);
  assert.equal(early.pinned, null);
  assert.equal(late.pinned, null);
  assert.equal(early.top, 2 * 48, '02:00 paints at its real hour, not pinned to the top edge');
  assert.equal(late.top, 23 * 48, '23:00 paints at its real hour, not pinned to the bottom edge');
  assert.equal(p.outsideWindowCount, 0);
});

// ------------------------------------------------------------------------------------------------
// §5.2 "Visible hours never hide data either": an occurrence wholly outside dayStartHour..dayEndHour
// is pinned to the nearest edge of the window, keeps a legible height, carries outsideVisibleHours
// and stays clickable. Painted at its real minutes, a 01:00 event in a 07:00 window sat at
// top -288 px — above the scroll origin, where no scrolling reaches it. Partial overlap is untouched.
// ------------------------------------------------------------------------------------------------

/** A 07:00–21:00 window (14 rows of 48 px, gridHeight 672). */
const WINDOW_7_21 = { dayStartHour: 7, dayEndHour: 21 };
const D = '2027-02-16';

test('§5.2: an event wholly before the window is pinned to the top edge, flagged, with a legible height', () => {
  const events = [at('e_early', 'Early', `${D}T01:00`, `${D}T02:00`)];
  const { plan: p, model } = grid({ events }, D, 'day', WINDOW_7_21);
  assert.equal(p.gridHeight, 672);
  const b = box(p, D, 'e_early');
  assert.ok(b, 'never dropped');
  assert.equal(b.top, 0, 'pinned to the top edge (was -288)');
  assert.equal(b.height, 36, 'a 45-minute, title-plus-time block (was 48 px at -288)');
  assert.equal(b.outsideVisibleHours, true);
  assert.equal(b.pinned, 'top');
  assert.ok(b.height > 0 && b.top >= 0 && b.top + b.height <= p.gridHeight, 'wholly inside the drawn grid');
  assert.equal(b.compact, false, 'tall enough to show its time, since its position no longer does');
  // The true time is untouched: presentation only.
  assert.deepEqual([b.rawStart, b.rawEnd], [60, 120]);
  assert.deepEqual([b.start, b.endExclusive], [{ date: D, time: '01:00' }, { date: D, time: '02:00' }]);
  assert.deepEqual(model.occurrences[0].start, { date: D, time: '01:00' }, 'the occurrence is not rewritten');
  assert.equal(p.outsideWindowCount, 1);
});

test('§5.2: an event wholly after the window is pinned to the bottom edge', () => {
  const events = [at('e_late', 'Late', `${D}T23:00`, `${D}T23:45`)];
  const { plan: p } = grid({ events }, D, 'day', WINDOW_7_21);
  const b = box(p, D, 'e_late');
  assert.equal(b.top, 636, 'pinned to the bottom edge (was 768, below the 672 px grid)');
  assert.equal(b.height, 36);
  assert.equal(b.outsideVisibleHours, true);
  assert.equal(b.pinned, 'bottom');
  assert.equal(b.top + b.height, p.gridHeight, 'its bottom is the grid bottom');
  assert.deepEqual([b.rawStart, b.rawEnd], [23 * 60, 23 * 60 + 45]);
});

test('§5.2: the edges are inclusive — ending at dayStartHour pins top, starting at dayEndHour pins bottom', () => {
  const events = [
    at('e_to7', 'Ends at seven', `${D}T06:00`, `${D}T07:00`),
    at('e_from21', 'Starts at nine', `${D}T21:00`, `${D}T22:00`),
  ];
  const { plan: p } = grid({ events }, D, 'day', WINDOW_7_21);
  const top = box(p, D, 'e_to7');
  const bottom = box(p, D, 'e_from21');
  assert.deepEqual([top.pinned, top.top, top.height, top.outsideVisibleHours], ['top', 0, 36, true]);
  assert.deepEqual([bottom.pinned, bottom.top, bottom.height, bottom.outsideVisibleHours], ['bottom', 636, 36, true]);
});

test('§5.2: partial overlap keeps its real, clipped geometry and is not flagged', () => {
  const events = [
    at('e_before', 'Starts early', `${D}T06:00`, `${D}T08:00`),
    at('e_after', 'Runs late', `${D}T20:00`, `${D}T23:00`),
    at('e_across', 'All day long', `${D}T05:00`, `${D}T23:00`),
  ];
  const { plan: p } = grid({ events }, D, 'day', WINDOW_7_21);
  const geometry = (id) => {
    const b = box(p, D, id);
    return { top: b.top, height: b.height, outside: b.outsideVisibleHours, pinned: Boolean(b.pinned) };
  };
  // y = (minutes - 420) / 60 * 48: the real position, clipped by the scroller as before.
  assert.deepEqual(geometry('e_before'), { top: -48, height: 96, outside: false, pinned: false });
  assert.deepEqual(geometry('e_after'), { top: 624, height: 144, outside: false, pinned: false });
  assert.deepEqual(geometry('e_across'), { top: -96, height: 864, outside: false, pinned: false });
  assert.equal(p.outsideWindowCount, 0);
});

test('§5.2: pinned boxes share columns at their edge, never painting over each other or an in-window box', () => {
  const events = [
    at('e_one', 'One', `${D}T01:00`, `${D}T02:00`),
    at('e_three', 'Three', `${D}T03:00`, `${D}T04:00`),
    at('e_seven', 'Seven', `${D}T07:00`, `${D}T08:00`),
  ];
  const { plan: p } = grid({ events }, D, 'day', WINDOW_7_21);
  const boxes = column(p, D).boxes;
  assert.equal(boxes.length, 3, 'nothing dropped, no +n marker');
  for (const id of ['e_one', 'e_three']) {
    assert.deepEqual([box(p, D, id).pinned, box(p, D, id).top], ['top', 0], id);
  }
  assert.deepEqual([box(p, D, 'e_seven').top, box(p, D, 'e_seven').height], [0, 48], 'the in-window box keeps its geometry');
  assert.equal(new Set(boxes.map((b) => b.col)).size, 3, 'one column each');
  for (const a of boxes) {
    for (const b of boxes) {
      if (a === b) continue;
      const sameX = a.leftPercent < b.leftPercent + b.widthPercent && b.leftPercent < a.leftPercent + a.widthPercent;
      const sameY = a.top < b.top + b.height && b.top < a.top + a.height;
      assert.ok(!(sameX && sameY), `${a.itemId} and ${b.itemId} overlap on screen`);
    }
  }
});

test('§5.2: a task due outside the window is a pinned timed box; a date-only task stays an unflagged strip chip', () => {
  // A task with a dueTime is never date-only (recurrence.js occurrenceSpan), so it is a timed box
  // and the pin rule applies to it; a date-only task has no time at all, so nothing is "outside".
  const tasks = [
    { id: 't_late', title: 'Hand in', dueDate: D, dueTime: '23:00' },
    { id: 't_none', title: 'Read', dueDate: D, dueTime: null },
  ];
  const { plan: p, doc } = grid({ tasks }, D, 'day', WINDOW_7_21);
  const late = box(p, D, 't_late');
  assert.ok(late, 'a timed task is a timed box');
  assert.deepEqual([late.pinned, late.top, late.height, late.outsideVisibleHours], ['bottom', 636, 36, true]);
  const strip = column(p, D).allDay.lanes;
  assert.equal(strip.some((l) => l.itemId === 't_late'), false, 'not a strip entry');
  const none = strip.find((l) => l.itemId === 't_none');
  assert.equal(none.outsideWindow, false);

  globalThis.document = fakeDocument;
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan: p, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings });
  const chip = findAll(container, 'ntcal-tg-alldaychip').find((c) => c.dataset.itemId === 't_none');
  assert.equal(chip.getAttribute('aria-label'), `Read, due ${dateLong(D, 'en-US')}, no time`);
  assert.equal(chip.dataset.outsideHours, 'false');
});

test('§5.2: the pinned height follows the measured geometry and never exceeds the window', () => {
  const events = [at('e_early', 'Early', `${D}T01:00`, `${D}T02:00`)];
  // 96 px/h: 34 px is 21.25 min -> 30 min on the 15-min grid -> 48 px.
  const tall = box(grid({ events }, D, 'day', { ...WINDOW_7_21, hourHeight: 96 }).plan, D, 'e_early');
  assert.deepEqual([tall.top, tall.height, tall.compact], [0, 48, false]);
  // A one-hour window at 20 px/h: the pin is the whole window, never taller.
  const narrow = grid({ events }, D, 'day', { dayStartHour: 12, dayEndHour: 13, hourHeight: 20 }).plan;
  const n = box(narrow, D, 'e_early');
  assert.deepEqual([n.pinned, n.startMin, n.endMin, n.top], ['top', 720, 780, 0]);
  assert.equal(n.height, 20, 'the 20 px window, which is also the event minimum height');
});

test('§5.2: a pinned box renders the outside-hours marker, says so in its label, and opens its sheet', () => {
  globalThis.document = fakeDocument;
  const events = [
    at('e_early', 'Early', `${D}T01:00`, `${D}T02:00`),
    at('e_ok', 'Lecture', `${D}T09:00`, `${D}T10:15`),
  ];
  const tasks = [{ id: 't_late', title: 'Hand in', dueDate: D, dueTime: '23:00' }];
  const { plan: p, doc } = grid({ events, tasks }, D, 'day', WINDOW_7_21);
  const opened = [];
  const container = fakeDocument.createElement('div');
  const handle = renderTimeGrid(container, {
    plan: p,
    locale: 'en-US',
    callbacks: { onOpenOccurrence: (itemId, key) => opened.push([itemId, key]) },
    titleId: 't',
    settings: doc.settings,
  });
  const button = (id) => findAll(container, 'ntcal-event').find((n) => n.dataset.itemId === id);
  const classes = (id) => button(id).className.split(' ');

  const early = button('e_early');
  assert.ok(classes('e_early').includes('ntcal-event--outside-hours'));
  assert.ok(classes('e_early').includes('ntcal-event--outside-before'));
  assert.ok(!classes('e_early').includes('ntcal-event--outside-after'));
  assert.equal(early.dataset.outsideHours, 'true');
  assert.deepEqual([early.style.top, early.style.height], ['0px', '36px']);
  assert.equal(spaced(early.getAttribute('aria-label')), 'Early, 1:00 to 2:00 AM, outside the hours shown');
  assert.equal(findAll(early, 'ntcal-event-time')[0]?.textContent, '1am–2am', 'the real time is visible');

  const late = button('t_late');
  assert.ok(classes('t_late').includes('ntcal-event--outside-hours'));
  assert.ok(classes('t_late').includes('ntcal-event--outside-after'));
  assert.ok(!classes('t_late').includes('ntcal-event--outside-before'));
  assert.deepEqual([late.style.top, late.style.height], ['636px', '36px']);
  assert.equal(spaced(late.getAttribute('aria-label')), 'Hand in, due 11:00 PM, outside the hours shown');

  const ok = button('e_ok');
  assert.ok(!classes('e_ok').some((c) => c.startsWith('ntcal-event--outside')), 'an in-window box is unmarked');
  assert.equal(ok.dataset.outsideHours, 'false');
  assert.equal(spaced(ok.getAttribute('aria-label')), 'Lecture, 9:00 to 10:15 AM');

  early.click();
  late.click();
  assert.deepEqual(opened, [
    ['e_early', box(p, D, 'e_early').key],
    ['t_late', box(p, D, 't_late').key],
  ], 'both pinned boxes open their sheet');

  // The top-pinned box lays out at dayStartHour, so the open scroll lands on it (was 24 px down,
  // which put a box at the top edge out of view behind the header).
  assert.equal(handle.scroller.scrollTop, 0);
});

test('§5.2: every outside-hours class the view emits is declared in timegrid.css, with token colors only', () => {
  const css = readFileSync(new URL('../../src/calloy/css/timegrid.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/([^{}]*\.ntcal-event--outside-[^{}]*)\{([^}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
  for (const name of ['ntcal-event--outside-hours', 'ntcal-event--outside-before', 'ntcal-event--outside-after']) {
    assert.ok(rules.some((r) => r.selector.includes(`.${name}`)), `${name} has a rule`);
  }
  for (const { selector, body } of rules) {
    const decls = body.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(decls, /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch|lab)\(/i, `${selector}: no hard-coded color`);
    for (const v of decls.matchAll(/var\((--[\w-]+)/g)) assert.match(v[1], /^--ntcal-/, `${selector}: ${v[1]} is a component token`);
  }
});

test('a three-day timed item is a clipped box on each end day and a strip entry in between', () => {
  const events = [at('e_trip', 'Trip', '2027-02-16T22:00', '2027-02-18T01:00')];
  const { plan: p } = grid({ events }, '2027-02-16');
  assert.equal(box(p, '2027-02-16', 'e_trip')?.caps.startsHere, true);
  assert.equal(box(p, '2027-02-18', 'e_trip')?.caps.endsHere, true);
  assert.equal(box(p, '2027-02-17', 'e_trip'), undefined, 'not a timed box on the middle day');
  const middle = column(p, '2027-02-17').allDay.lanes.find((l) => l.itemId === 'e_trip');
  assert.ok(middle, 'middle day is in the all-day strip');
  assert.equal(middle.allDay, false);
  assert.deepEqual(middle.caps, { startsHere: false, endsHere: false });
});

test('the all-day strip packs lanes longest-first and overflows to +n in the last lane', () => {
  const events = [
    { id: 'e_long', title: 'Reading week', allDay: true, start: '2027-02-15', end: '2027-02-19' },
    { id: 'e_one', title: 'Holiday', allDay: true, start: '2027-02-16', end: '2027-02-16' },
    { id: 'e_two', title: 'Conference', allDay: true, start: '2027-02-16', end: '2027-02-16' },
  ];
  const { plan: p } = grid({ events }, '2027-02-16', 'week', { alldayRows: 2 });
  const strip = column(p, '2027-02-16').allDay;
  assert.equal(strip.lanes.length, 2, 'one chip lane + the overflow lane');
  assert.equal(strip.lanes[0].itemId, 'e_long', 'longest span owns lane 0');
  assert.equal(strip.lanes[1].marker, true);
  assert.equal(strip.lanes[1].hiddenCount, 2);
  assert.equal(strip.hiddenCount, 2);

  const expanded = grid({ events }, '2027-02-16', 'week', {
    alldayRows: 2,
    expandedDays: new Set(['2027-02-16']),
  });
  assert.equal(column(expanded.plan, '2027-02-16').allDay.lanes.length, 3);
  assert.equal(column(expanded.plan, '2027-02-16').allDay.lanes.some((l) => l.marker), false);
});

test('a timed task is a one-slot marker, never shorter than the minimum painted height', () => {
  const tasks = [{ id: 't_1', title: 'Problem set 4', dueDate: '2027-02-16', dueTime: '09:00' }];
  const { plan: p } = grid({ tasks }, '2027-02-16');
  const t = box(p, '2027-02-16', 't_1');
  assert.equal(t.startMin, 540);
  assert.equal(t.endMin, 555, 'slotMinutes tall');
  assert.equal(t.height, 20, 'min painted height wins over 15 minutes of space');
  assert.equal(t.compact, true);
});

test('a date-only task is a strip chip, not a timed box', () => {
  const tasks = [{ id: 't_2', title: 'Essay', dueDate: '2027-02-16' }];
  const { plan: p } = grid({ tasks }, '2027-02-16');
  assert.equal(box(p, '2027-02-16', 't_2'), undefined);
  assert.equal(column(p, '2027-02-16').allDay.lanes[0].itemId, 't_2');
  assert.equal(column(p, '2027-02-16').allDay.lanes[0].dateOnly, true);
});

test('Day view is the same planner with dayCount 1', () => {
  const events = [
    at('e_a', 'A', '2027-02-16T09:00', '2027-02-16T10:00'),
    at('e_b', 'B', '2027-02-16T09:30', '2027-02-16T10:30'),
  ];
  const { plan: p, range } = grid({ events }, '2027-02-16', 'day');
  assert.equal(range.dayCount, 1);
  assert.equal(p.columns.length, 1);
  assert.equal(p.columns[0].date, '2027-02-16');
  assert.equal(p.columns[0].boxes.length, 2);
});

// ---------------------------------------------------------------------------
// Agenda (§5.5) and the device-zone transform (§4.5)
// ---------------------------------------------------------------------------

test('A-32: agenda keeps empty days visible and orders a mixed day open-first', () => {
  const events = [
    { id: 'e_late', title: 'Seminar', start: '2027-02-18T14:00', end: '2027-02-18T15:00' },
    { id: 'e_early', title: 'Lecture', start: '2027-02-18T09:00', end: '2027-02-18T10:00' },
    { id: 'e_allday', title: 'Reading week', allDay: true, start: '2027-02-18', end: '2027-02-18' },
  ];
  const tasks = [
    { id: 't_done', title: 'Done thing', dueDate: '2027-02-18', done: true },
    { id: 't_timed', title: 'Timed task', dueDate: '2027-02-18', dueTime: '11:00' },
    { id: 't_plain', title: 'Plain task', dueDate: '2027-02-18' },
  ];
  const doc = docOf({ events, tasks });
  const range = { start: '2027-02-17', endExclusive: '2027-02-20' };
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  const p = planAgenda(model, range);

  assert.equal(p.days.length, 3, 'empty days are rows too');
  assert.equal(p.days[0].total, 0, '2027-02-17 renders as Nothing scheduled');
  assert.deepEqual(p.days[1].rows.map((r) => r.itemId), [
    'e_early', // timed events and timed-due tasks together, by start time
    't_timed',
    'e_late',
    'e_allday', // then all-day events
    't_plain', // then tasks with no time
    't_done', // completed last
  ]);
  assert.equal(p.itemCount, 6);
});

test('A-32: hideCompleted drops completed rows from the agenda', () => {
  const tasks = [
    { id: 't_done', title: 'Done thing', dueDate: '2027-02-18', done: true },
    { id: 't_open', title: 'Open thing', dueDate: '2027-02-18' },
  ];
  const doc = docOf({ tasks });
  const range = { start: '2027-02-18', endExclusive: '2027-02-19' };
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  const p = planAgenda(model, range, { hideCompleted: true });
  assert.deepEqual(p.days[0].rows.map((r) => r.itemId), ['t_open']);
});

test('A-33: every recurring occurrence is its own agenda row with its own key', () => {
  const events = [
    {
      id: 'e_weekly',
      title: 'Standup',
      start: '2027-02-01T09:00',
      end: '2027-02-01T09:30',
      recurrence: { freq: 'weekly', interval: 1, until: '2027-03-01' },
    },
  ];
  const doc = docOf({ events });
  const range = { start: '2027-02-01', endExclusive: '2027-03-03' };
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  const p = planAgenda(model, range);
  const rows = p.days.flatMap((d) => d.rows);
  assert.equal(rows.length, 5, 'five Mondays in [2027-02-01, 2027-03-03) — Mar 1 is one');
  assert.equal(new Set(rows.map((r) => r.key)).size, 5, 'each occurrence carries its own key');
  assert.equal(p.horizon.days, 30);
});

test('A-6/§4.5 under v2: zoneDisplay device moves timed events AND timed tasks, leaving civil dates alone', () => {
  const events = [
    at('e_timed', 'Timed', '2027-02-16T09:00', '2027-02-16T10:00'),
    { id: 'e_allday', title: 'All day', allDay: true, start: '2027-02-16', end: '2027-02-16' },
  ];
  const tasks = [
    { id: 't_due', title: 'Due', dueDate: '2027-02-16', dueTime: '09:00' },
    { id: 't_date', title: 'Date only', dueDate: '2027-02-16' },
  ];
  const doc = docOf({ events, tasks });
  const range = { start: '2027-02-16', endExclusive: '2027-02-17' };
  const docZone = buildModel(doc, range, { zone: 'America/New_York' });
  const deviceZone = buildModel(doc, range, {
    zone: 'America/New_York',
    zoneDisplay: 'device',
    deviceZone: 'America/Los_Angeles',
  });

  const timed = (m) => m.occurrences.find((o) => o.itemId === 'e_timed');
  assert.equal(timed(docZone).start.time, '09:00');
  assert.equal(timed(deviceZone).start.time, '06:00', 'New York 09:00 is Los Angeles 06:00');
  assert.equal(timed(deviceZone).start.date, '2027-02-16');

  const allday = (m) => m.occurrences.find((o) => o.itemId === 'e_allday');
  assert.deepEqual(allday(deviceZone).start, allday(docZone).start, 'all-day placement is invariant');

  // Plan O-2 (replacing the v1 rule that a due time was a floating civil deadline): a timed task is
  // an instant in its own zone and is converted like a timed event. A date-only task floats (O-6).
  const due = (m) => m.occurrences.find((o) => o.itemId === 't_due');
  assert.deepEqual(due(docZone).start, { date: '2027-02-16', time: '09:00' });
  assert.deepEqual(due(deviceZone).start, { date: '2027-02-16', time: '06:00' }, 'a timed task converts');
  assert.equal(due(deviceZone).displayedZone, 'America/Los_Angeles');
  const dateOnly = (m) => m.occurrences.find((o) => o.itemId === 't_date');
  assert.deepEqual(dateOnly(deviceZone).start, dateOnly(docZone).start, 'a date-only task never moves');
  assert.equal(dateOnly(deviceZone).displayedZone, undefined);
});

test('toDisplayView keeps the occurrence key and recomputes the civil days', () => {
  const events = [at('e_cross', 'Cross', '2027-02-16T23:30', '2027-02-17T00:30')];
  const doc = docOf({ events });
  const range = { start: '2027-02-16', endExclusive: '2027-02-18' };
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  const occ = model.occurrences[0];
  const converted = toDisplayView(occ, 'America/Los_Angeles');
  assert.equal(converted.key, occ.key, 'identity is the document-zone key');
  assert.equal(converted.start.time, '20:30');
  assert.equal(converted.start.date, '2027-02-16');
  assert.deepEqual(converted.days, ['2027-02-16'], 'the whole event is on the 16th in Pacific time');
  assert.equal(occ.days.length, 2, 'in New York it straddles midnight');
});

test('a continued all-day chip carries the squared-edge classes its CSS declares', () => {
  globalThis.document = fakeDocument;
  const events = [{ id: 'e_band', title: 'Band', allDay: true, start: '2027-02-16', end: '2027-02-20' }];
  const { plan, doc } = grid({ events }, '2027-02-16');

  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings });

  const chipByDate = new Map();
  for (const cell of findAll(container, 'ntcal-tg-alldaycol')) {
    const chip = findAll(cell, 'ntcal-tg-alldaychip')[0];
    if (chip) chipByDate.set(cell.dataset.ntcalDate, chip);
  }
  const dates = [...chipByDate.keys()].sort();
  assert.ok(dates.length >= 3, `expected a band spanning several days, got ${dates.join(', ')}`);

  const squared = (date, side) => chipByDate.get(date).className.includes(`ntcal-tg-alldaychip--open-${side}`);
  const first = dates[0];
  const last = dates[dates.length - 1];

  // A run is squared off only on the side where it continues past this column.
  assert.equal(squared(first, 'start'), false, 'the first day keeps its left edge');
  assert.equal(squared(first, 'end'), true, 'the first day squares its right edge');
  assert.equal(squared(last, 'start'), true, 'the last day squares its left edge');
  assert.equal(squared(last, 'end'), false, 'the last day keeps its right edge');
  for (const date of dates.slice(1, -1)) {
    assert.equal(squared(date, 'start'), true, `${date} squares its left edge`);
    assert.equal(squared(date, 'end'), true, `${date} squares its right edge`);
  }
});

// ------------------------------------------------------------------------------------------------
// §6.5 Week/Day accessible structure, semantic HTML first: a <section> labelled by the toolbar
// title; native <button> day headers that are themselves the header grid items (no
// `role="columnheader"` / `display: contents` wrapper); an all-day strip of <button> chips; and a
// labelled, scrolling <section> holding one labelled <article> per day of <button> events. No
// element in the view carries a `role`; hour labels and the now-line are aria-hidden decoration.
// ------------------------------------------------------------------------------------------------

/** Every element of a subtree, in document order. */
function elements(node, out = []) {
  if (node.nodeType === 1) out.push(node);
  for (const child of node.children || []) elements(child, out);
  return out;
}

/** Collapse Intl's narrow no-break spaces so a label can be compared with plain text. */
const spaced = (s) => String(s).replace(/\s+/g, ' ');

/** 2027-02-16 10:00 in New York, so the Tuesday column is "today" and carries the now-line. */
const NOW = Date.UTC(2027, 1, 16, 15, 0);

/** Render a week or day grid for a small document with a timed and a multi-day all-day item. */
function renderedGrid(view, anchor) {
  globalThis.document = fakeDocument;
  const doc = docOf({
    events: [
      at('e_lecture', 'Lecture', '2027-02-16T09:00', '2027-02-16T10:15'),
      { id: 'e_trip', title: 'Trip', allDay: true, start: '2027-02-16', end: '2027-02-18' },
    ],
  });
  const range = viewRange(view, anchor, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York', now: NOW });
  const plan = planTimeGrid(model, range);
  const container = fakeDocument.createElement('div');
  const handle = renderTimeGrid(container, { plan, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings });
  assert.equal(container.children.length, 1, 'one root element');
  return { plan, handle, root: container.children[0] };
}

function assertSemanticTimeGrid(root, plan, regionLabel) {
  const dates = plan.columns.map((c) => c.date);
  const n = dates.length;

  // The view: a <section> named by the toolbar title (the titleId the shell passes in).
  assert.equal(root.tagName, 'SECTION');
  assert.ok(root.classList.contains('ntcal-tg'));
  assert.equal(root.getAttribute('aria-labelledby'), 't');

  // No ARIA grid tree, and no role of any kind: every remaining name/state is a native element or
  // an aria-* state/label attribute.
  const roled = elements(root).filter((node) => node.getAttribute('role') !== null);
  assert.deepEqual(roled.map((node) => `${node.tagName}.${node.className} role=${node.getAttribute('role')}`), [], 'no element carries a role');
  assert.equal(findAll(root, 'ntcal-tg-colhead').length, 0, 'no column-header wrapper');

  // The three column tracks (header, all-day, timed) each hold exactly one grid item per day, so
  // they share the --ntcal-columns template and line up.
  const [heads] = findAll(root, 'ntcal-tg-dayheads');
  const [strip] = findAll(root, 'ntcal-tg-alldaycols');
  const [cols] = findAll(root, 'ntcal-tg-cols');
  for (const track of [heads, strip, cols]) {
    assert.deepEqual(track.children.map((c) => c.dataset.ntcalDate), dates, `${track.className}: one item per day, in order`);
  }

  // Day headers: the native buttons are the grid items, with their name/number markup inside.
  heads.children.forEach((btn, i) => {
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.getAttribute('type'), 'button');
    assert.ok(btn.classList.contains('ntcal-tg-dayhead'));
    assert.equal(btn.getAttribute('aria-label'), dateLong(dates[i], 'en-US'));
    assert.deepEqual(btn.children.map((c) => c.className), ['ntcal-tg-dayname', 'ntcal-tg-daynum']);
    assert.equal(btn.getAttribute('aria-current'), dates[i] === '2027-02-16' ? 'date' : null, `${dates[i]}: aria-current only on today`);
  });

  // All-day strip: plain per-day containers of native <button> chips. With no grid there is no
  // column header to announce, so each chip's label names its own day.
  for (const cell of strip.children) {
    assert.equal(cell.tagName, 'DIV');
    assert.ok(cell.classList.contains('ntcal-tg-alldaycol'));
  }
  const chips = findAll(strip, 'ntcal-tg-alldaychip');
  assert.ok(chips.length >= 1, 'the all-day Trip renders in the strip');
  for (const chip of chips) {
    const date = chip.parentNode.dataset.ntcalDate;
    assert.equal(chip.tagName, 'BUTTON');
    assert.equal(chip.dataset.itemId, 'e_trip');
    assert.match(chip.getAttribute('aria-label'), new RegExp(`^Trip, all day on ${dateLong(date, 'en-US')}`));
  }

  // Timed area: a labelled <section> that is the scroll container.
  const [scroll] = findAll(root, 'ntcal-tg-scroll');
  assert.equal(scroll.tagName, 'SECTION');
  assert.equal(scroll.getAttribute('aria-label'), regionLabel);
  assert.equal(findAll(scroll, 'ntcal-tg-cols')[0], cols, 'the day columns live inside the scroll section');

  // One labelled <article> per day, holding native <button> events.
  cols.children.forEach((col, i) => {
    assert.equal(col.tagName, 'ARTICLE');
    assert.ok(col.classList.contains('ntcal-tg-col'));
    assert.ok(col.getAttribute('aria-label').startsWith(dateLong(dates[i], 'en-US')), col.getAttribute('aria-label'));
  });
  const events = findAll(scroll, 'ntcal-event');
  assert.equal(events.length, 1);
  const [lecture] = events;
  assert.equal(lecture.tagName, 'BUTTON');
  assert.equal(lecture.parentNode.dataset.ntcalDate, '2027-02-16', 'the event sits in its day article');
  assert.ok(lecture.dataset.occKey && lecture.dataset.itemId === 'e_lecture', 'the event keeps its hooks');
  // §6.5: the label carries the spoken range; the visible block keeps the compact en-dash form.
  assert.equal(spaced(lecture.getAttribute('aria-label')), 'Lecture, 9:00 to 10:15 AM');
  assert.equal(findAll(lecture, 'ntcal-event-time')[0].textContent, '9am–10:15am');

  // Hour labels are decoration.
  const hours = findAll(root, 'ntcal-tg-hourlabel');
  assert.ok(hours.length > 0, 'hour labels rendered');
  for (const label of hours) assert.equal(label.getAttribute('aria-hidden'), 'true', `${label.textContent} is aria-hidden`);
}

test('§6.5 Week: semantic sections, button day headers, one article per day, no ARIA roles', () => {
  const { plan, root } = renderedGrid('week', '2027-02-16');
  assert.equal(plan.columns.length, 7);
  assertSemanticTimeGrid(root, plan, 'Week of February 15, 2027');
});

test('§6.5 Day: the same structure with a single column and a Day label', () => {
  const { plan, root } = renderedGrid('day', '2027-02-16');
  assert.equal(plan.columns.length, 1);
  assertSemanticTimeGrid(root, plan, 'Day of February 16, 2027');
});

test('§6.5 the now-line is aria-hidden decoration: no role, and setNow never labels it', () => {
  const { plan, handle, root } = renderedGrid('week', '2027-02-16');
  const lines = findAll(root, 'ntcal-nowline');
  assert.equal(lines.length, 1);
  const [line] = lines;
  assert.equal(line.parentNode.dataset.ntcalDate, '2027-02-16', 'in today’s column');
  assert.equal(line.getAttribute('aria-hidden'), 'true');
  assert.equal(handle.setNow({ date: '2027-02-16', time: '10:00' }), true);
  assert.equal(line.hidden, false);
  assert.equal(line.style.top, `${minuteToY(600, plan.geometry)}px`);
  assert.equal(line.getAttribute('role'), null);
  assert.equal(line.getAttribute('aria-label'), null);
  assert.equal(handle.setNow({ date: '2027-02-17', time: '10:00' }), false, 'another day hides it');
  assert.equal(line.hidden, true);
});

test('§6.4/§6.5 the roving tabindex lands on the day <article>, not its header button or all-day cell', () => {
  const { root } = renderedGrid('week', '2027-02-16');
  let state = { date: '2027-02-17', minute: 9 * 60 };
  const keyboard = createGridKeyboard({
    root,
    getState: () => state,
    setState: (next) => { state = next; },
    getContext: () => ({ view: 'week', firstDayOfWeek: 1, today: '2027-02-16', slotMinutes: 15 }),
  });
  const tabbable = elements(root).filter((node) => node.getAttribute('tabindex') === '0');
  assert.deepEqual(tabbable.map((node) => `${node.tagName} ${node.dataset.ntcalDate}`), ['ARTICLE 2027-02-17']);
  keyboard.detach();
});

// ------------------------------------------------------------------------------------------------
// Task completion circles: a date-only task's strip chip and a timed task's box each get a native
// checkbox beside — never inside — the button that opens the task.
// ------------------------------------------------------------------------------------------------

/** A Day grid with an open and a done task of each sort plus two events; records every callback. */
function taskGrid(ctx = {}) {
  globalThis.document = fakeDocument;
  const { plan, doc } = grid({
    events: [
      at('e_lecture', 'Lecture', `${D}T09:00`, `${D}T10:15`),
      { id: 'e_trip', title: 'Trip', allDay: true, start: D, end: D },
    ],
    tasks: [
      { id: 't_read', title: 'Read', dueDate: D, dueTime: null },
      { id: 't_form', title: 'Form', dueDate: D, dueTime: null, done: true },
      { id: 't_essay', title: 'Essay', dueDate: D, dueTime: '14:00' },
      { id: 't_quiz', title: 'Quiz', dueDate: D, dueTime: '16:00', done: true },
    ],
  }, D, 'day', { alldayRows: 4 });
  const calls = [];
  const container = fakeDocument.createElement('div');
  const { root } = renderTimeGrid(container, {
    plan,
    locale: 'en-US',
    titleId: 't',
    settings: doc.settings,
    callbacks: {
      onOpenOccurrence: (itemId, key) => calls.push(['open', itemId, key]),
      onToggleDone: (itemId, key) => calls.push(['toggle', itemId, key]),
      onCreate: () => calls.push(['create']),
    },
    ...ctx,
  });
  const key = (id) => [...column(plan, D).boxes, ...column(plan, D).allDay.lanes].find((x) => x.itemId === id).key;
  const button = (id) => elements(root).find((n) => n.dataset.itemId === id);
  const check = (id) => elements(root).find((n) => n.dataset.occCheck === key(id));
  return { root, plan, calls, key, button, check };
}

test('task circles: every task has one native checkbox, events have none, and nothing interactive nests', () => {
  const { root, plan, button, check } = taskGrid();
  const checks = findAll(root, 'ntcal-tg-check');
  assert.equal(checks.length, 4, 'one per task, none for the events');
  for (const node of checks) {
    assert.equal(node.tagName, 'INPUT');
    assert.equal(node.getAttribute('type'), 'checkbox');
    assert.equal(node.dataset.occKey, undefined, 'the key stays on the button the grid keyboard acts on');
  }

  const interactive = new Set(['BUTTON', 'INPUT', 'A', 'SELECT', 'TEXTAREA']);
  for (const node of elements(root).filter((n) => interactive.has(n.tagName))) {
    for (let up = node.parentNode; up; up = up.parentNode) {
      assert.ok(!interactive.has(up.tagName), `${node.className} is nested inside ${up.className}`);
    }
  }

  // Strip: still one grid item — one lane — per entry.
  const [cell] = findAll(root, 'ntcal-tg-alldaycol');
  assert.equal(cell.children.length, column(plan, D).allDay.lanes.length);
  assert.equal(check('t_read').parentNode, button('t_read').parentNode, 'chip and checkbox are siblings');
  assert.equal(button('e_trip').parentNode, cell, 'an event chip is not wrapped');

  // Hourly grid: the box keeps its planned geometry and the circle is laid over its left edge.
  const essay = box(plan, D, 't_essay');
  const { top, height, left, width } = button('t_essay').style;
  assert.deepEqual([top, height, left, width], [`${essay.top}px`, `${essay.height}px`, '0%', '100%']);
  assert.equal(check('t_essay').parentNode, button('t_essay').parentNode);
  assert.deepEqual([check('t_essay').style.top, check('t_essay').style.left], [top, left]);
});

test('task circles: the circle toggles and the title opens — neither does the other’s job', () => {
  const { calls, key, button, check } = taskGrid();
  for (const id of ['t_read', 't_essay']) {
    calls.length = 0;
    // A real click bubbles to the day column, whose empty space creates an event.
    check(id).dispatchEvent({ type: 'click' });
    assert.deepEqual(calls, [], 'the click itself neither opens nor creates');
    check(id).checked = true;
    check(id).dispatchEvent({ type: 'change' });
    assert.deepEqual(calls, [['toggle', id, key(id)]]);
    assert.equal(check(id).checked, false, 'a toggle that did not re-render falls back to the document’s state');

    calls.length = 0;
    button(id).dispatchEvent({ type: 'click' });
    assert.deepEqual(calls, [['open', id, key(id)]]);
  }
});

test('task circles: done state shows on the circle, the title and both labels', () => {
  const { button, check } = taskGrid();
  const label = (node) => spaced(node.getAttribute('aria-label'));
  const day = dateLong(D, 'en-US');

  assert.deepEqual(['t_read', 't_form', 't_essay', 't_quiz'].map((id) => check(id).checked), [false, true, false, true]);
  // The strip has no labelled day container, so its checkbox names the day as its chip does.
  assert.equal(label(check('t_read')), `Complete Read, due ${day}`);
  assert.equal(label(check('t_form')), `Reopen Form, due ${day}`);
  assert.equal(label(check('t_essay')), 'Complete Essay');
  assert.equal(label(check('t_quiz')), 'Reopen Quiz');

  assert.equal(label(button('t_form')), `Form, done, due ${day}, no time`);
  assert.equal(label(button('t_quiz')), 'Quiz, done, due 4:00 PM');
  assert.equal(label(button('t_essay')), 'Essay, due 2:00 PM');
  assert.ok(button('t_form').classList.contains('ntcal-tg-alldaychip--done'));
  assert.ok(button('t_quiz').classList.contains('ntcal-event--done'));
  assert.ok(!button('t_read').classList.contains('ntcal-tg-alldaychip--done'));
  assert.ok(!button('t_essay').classList.contains('ntcal-event--done'));
});

test('task circles: read-only disables every checkbox and leaves the titles openable', () => {
  const enabled = taskGrid();
  assert.ok(findAll(enabled.root, 'ntcal-tg-check').every((n) => n.getAttribute('disabled') === null));

  const { root, calls, key, button } = taskGrid({ readOnly: true });
  const checks = findAll(root, 'ntcal-tg-check');
  assert.equal(checks.length, 4, 'the state stays visible');
  assert.ok(checks.every((n) => n.getAttribute('disabled') !== null));
  button('t_essay').click();
  assert.deepEqual(calls, [['open', 't_essay', key('t_essay')]]);
});

test('task circles: the checkbox keeps its native Space; the title keeps the grid’s Space, Enter and Delete', () => {
  const { root, key, button, check } = taskGrid();
  const actions = [];
  let state = { date: D, minute: 0 };
  const record = (name) => (...args) => actions.push([name, ...args]);
  const keyboard = createGridKeyboard({
    root,
    getState: () => state,
    setState: (next) => { state = next; },
    getContext: () => ({ view: 'day', firstDayOfWeek: 1, today: D, slotMinutes: 15 }),
    actions: { open: record('open'), toggleDone: record('toggle'), remove: record('remove'), create: record('create') },
  });
  for (const id of ['t_read', 't_essay']) {
    for (const k of [' ', 'Enter', 'Delete']) {
      assert.equal(check(id).keydown(k), true, `${JSON.stringify(k)} on the checkbox is not intercepted`);
    }
    assert.deepEqual(actions, [], 'and runs no grid action, so Space toggles once, natively');

    for (const k of [' ', 'Enter', 'Delete']) button(id).keydown(k);
    assert.deepEqual(actions.splice(0), [['toggle', id, key(id)], ['open', id, key(id)], ['remove', id, key(id)]]);
  }
  keyboard.detach();
});

test('a re-render preserves the reader’s scroll position; a new range still anchors', () => {
  // render() rebuilds the whole subtree on every commit, task toggle and undo-expiry timer, and
  // the scroll position used to be thrown away each time (back to the 24 px anchor).
  globalThis.document = fakeDocument;
  const { plan: p, doc } = grid({}, '2027-02-14');
  const container = fakeDocument.createElement('div');
  const ctx = { plan: p, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings };

  const first = renderTimeGrid(container, ctx);
  // The default full-day window anchors at 08:00 (first light): y(08:00) - 24 px = 384 - 24.
  assert.equal(first.scroller.scrollTop, 360, 'first paint anchors at first light');

  first.scroller.scrollTop = 600; // the reader scrolls down into the afternoon
  const second = renderTimeGrid(container, ctx); // a re-render of the same view
  assert.equal(second.scroller.scrollTop, 600, 're-render keeps the reader where they were');

  // Navigating to a different range is a brand-new view: it anchors again, not at the stale 600.
  const { plan: nextWeek } = grid({}, '2027-02-21');
  const third = renderTimeGrid(container, { ...ctx, plan: nextWeek });
  assert.equal(third.scroller.scrollTop, 360, 'a different week anchors at first light');
});

// ------------------------------------------------------------------------------------------------
// Waking-hours lock (Day/Week layout refinement): locked 07:00–22:00 renders flow with the page
// (no inner scroller), partially-visible boxes are clamped to the drawn grid, the now-line hides
// outside the window, and scroll memory is hour-window aware so unlocking anchors at first light.
// ------------------------------------------------------------------------------------------------

/** The locked waking-hours window the lock defaults to. */
const LOCKED_WINDOW = { dayStartHour: 7, dayEndHour: 22 };

test('lock: the root carries ntcal-tg--locked and timegrid.css lets the locked grid flow past the narrow cap', () => {
  globalThis.document = fakeDocument;
  const { plan: p, doc } = grid({}, D, 'day', LOCKED_WINDOW);
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan: p, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings, locked: true });
  const [root] = findAll(container, 'ntcal-tg');
  assert.ok(root.classList.contains('ntcal-tg--locked'));

  // The locked rule must beat narrow.css's `.ntcal--narrow .ntcal-tg-scroll { max-height: 60vh }`,
  // which loads after timegrid.css: only a higher-specificity selector can win, so the rule must
  // carry the `.ntcal` prefix, unset the cap on both axes, and never scroll in one axis only.
  const css = readFileSync(new URL('../../src/calloy/css/timegrid.css', import.meta.url), 'utf8');
  const rule = /([^{}]*\.ntcal-tg--locked[^{}]*\.ntcal-tg-scroll[^{}]*)\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'a locked rule targets the scroller');
  assert.match(rule[1], /\.ntcal(\s|\.)/, 'the .ntcal prefix out-specifies .ntcal--narrow');
  assert.match(rule[2], /overflow:\s*visible\s*;?[\s\S]*max-height:\s*none|overflow-y:\s*visible[\s\S]*max-height:\s*none/,
    'no inner scroller: both axes visible (a lone visible computes to auto) and no max-height');
  assert.doesNotMatch(rule[2], /overflow-x:\s*hidden/, 'a hidden x-axis would rebuild the scroller');
});

test('lock: partially-visible boxes are painted clamped to the grid, their planned geometry and labels untouched', () => {
  globalThis.document = fakeDocument;
  const events = [
    at('e_dawn', 'Dawn', `${D}T05:00`, `${D}T08:00`), // overlaps the window's opening hours only
    at('e_night', 'Night', `${D}T21:00`, `${D}T23:30`), // overlaps the window's closing hours only
  ];
  const { plan: p, doc } = grid({ events, tasks: [{ id: 't_early', title: 'Early task', dueDate: D, dueTime: '06:50' }] }, D, 'day', LOCKED_WINDOW);

  // The plan keeps the true offsets (spec §5.2: partial overlap is not pinned or moved)…
  const dawn = box(p, D, 'e_dawn');
  const night = box(p, D, 'e_night');
  assert.deepEqual([dawn.top, dawn.height, dawn.pinned], [-96, 144, null]);
  assert.deepEqual([night.top, night.height, night.pinned], [672, 120, null]);

  const opened = [];
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, {
    plan: p,
    locale: 'en-US',
    titleId: 't',
    settings: doc.settings,
    callbacks: { onOpenOccurrence: (itemId, key) => opened.push(itemId) },
    locked: true,
  });
  const button = (id) => findAll(container, 'ntcal-event').find((n) => n.dataset.itemId === id);

  // …but the PAINTED extent is clamped to [0, gridHeight]: the locked grid flows uncapped, so an
  // unclamped box would paint above the all-day strip (05:00–08:00) or below the grid (21:00–23:30).
  assert.deepEqual([button('e_dawn').style.top, button('e_dawn').style.height], ['0px', '48px'],
    '05:00–08:00 paints 07:00–08:00, inside the grid');
  assert.deepEqual([button('e_night').style.top, button('e_night').style.height], ['672px', '48px'],
    '21:00–23:30 paints 21:00–22:00, ending at the grid bottom');

  // A straddling task's circle clamps with its box: only 12px of it are inside the grid, below
  // the 20px minimum, so the painted box keeps the minimum height from the top edge instead.
  const task = box(p, D, 't_early');
  assert.deepEqual([task.top, task.height], [-8, 20]);
  assert.deepEqual([button('t_early').style.top, button('t_early').style.height], ['0px', '20px']);
  const circle = elements(container).find((n) => n.dataset.occCheck === task.key);
  assert.equal(circle.style.top, '0px');

  // Semantics are untouched: the labels state the true times and the clamped boxes still open.
  assert.equal(spaced(button('e_dawn').getAttribute('aria-label')), 'Dawn, 5:00 to 8:00 AM');
  assert.equal(spaced(button('e_night').getAttribute('aria-label')), 'Night, 9:00 to 11:30 PM');
  button('e_dawn').click();
  button('e_night').click();
  assert.deepEqual(opened, ['e_dawn', 'e_night']);
});

test('a box clipped to a sub-pixel sliver at a grid edge keeps the minimum readable height', () => {
  // The regression Claude confirmed: a 23:59 task in the full-day grid has 0.8px of its 20px
  // inside the canvas; a plain clamp painted a 0.8px sliver. The paint now shifts the box up so
  // it hugs the grid bottom at the minimum height — the plan, the label and the times stay put.
  globalThis.document = fakeDocument;
  const tasks = [{ id: 't_late', title: 'Late', dueDate: D, dueTime: '23:59' }];
  const { plan: p, doc } = grid({ tasks }, D); // the default 00:00–24:00 window, gridHeight 1152
  const task = box(p, D, 't_late');
  assert.ok(task.top > 1151, `the true offset is a sliver past the edge (got ${task.top})`);

  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, { plan: p, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings });
  const button = findAll(container, 'ntcal-event').find((n) => n.dataset.itemId === 't_late');
  assert.deepEqual([button.style.top, button.style.height], ['1132px', '20px'],
    'shifted inside the grid: 1152 - 20 = 1132, the minimum readable height');
  assert.deepEqual([task.top, task.height, task.startMin, task.endMin], [task.top, task.height, 1439, 1440],
    'the planned box keeps its true offset; the slot clips at the midnight day bound (1440)');
  assert.equal(spaced(button.getAttribute('aria-label')), 'Late, due 11:59 PM');

  // The same rule reads short slivers at the LOCKED window's top edge: a 06:55 task straddles
  // 07:00 with only 16px of its 20px inside, so it paints from the top at the minimum height.
  const locked = grid({ tasks: [{ id: 't_dawn', title: 'Dawn', dueDate: D, dueTime: '06:55' }] }, D, 'day', LOCKED_WINDOW);
  const lockedContainer = fakeDocument.createElement('div');
  renderTimeGrid(lockedContainer, { plan: locked.plan, locale: 'en-US', callbacks: {}, titleId: 't', settings: locked.doc.settings });
  const dawn = findAll(lockedContainer, 'ntcal-event').find((n) => n.dataset.itemId === 't_dawn');
  assert.deepEqual([dawn.style.top, dawn.style.height], ['0px', '20px']);
});

test('lock: the now-line hides outside the drawn window instead of painting off the grid', () => {
  globalThis.document = fakeDocument;
  const doc = docOf({ events: [at('e_a', 'A', `${D}T09:00`, `${D}T10:00`)] });
  const range = viewRange('day', D, doc.settings);
  const model = buildModel(doc, { start: range.start, endExclusive: range.endExclusive }, { zone: 'America/New_York', now: NOW });
  const plan = planTimeGrid(model, range, LOCKED_WINDOW);
  const container = fakeDocument.createElement('div');
  const handle = renderTimeGrid(container, { plan, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings, locked: true });
  const [line] = findAll(container, 'ntcal-nowline');
  assert.ok(line);

  assert.equal(handle.setNow({ date: D, time: '09:30' }), true);
  assert.equal(line.hidden, false);
  assert.equal(handle.setNow({ date: D, time: '22:00' }), false, 'the window closes at 22:00');
  assert.equal(line.hidden, true);
  assert.equal(handle.setNow({ date: D, time: '23:00' }), false, 'a 23:00 line would sit below the uncapped grid');
  assert.equal(handle.setNow({ date: D, time: '06:59' }), false, 'before 07:00 the line hides');
  assert.equal(line.hidden, true);
  assert.equal(handle.setNow({ date: '2027-02-17', time: '09:30' }), false, 'another day still hides it');
});

test('lock: scroll memory is hour-window aware — unlocking anchors at first light, not at a stale offset', () => {
  globalThis.document = fakeDocument;
  const container = fakeDocument.createElement('div');
  const doc = docOf({});
  const full = grid({}, '2027-02-14').plan; // the default 00:00–24:00 window
  const lockedPlan = grid({}, '2027-02-14', 'week', LOCKED_WINDOW).plan;
  const ctx = { plan: full, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings };

  const first = renderTimeGrid(container, ctx);
  assert.equal(first.scroller.scrollTop, 360, 'first paint anchors at first light');
  first.scroller.scrollTop = 600;
  const second = renderTimeGrid(container, ctx);
  assert.equal(second.scroller.scrollTop, 600, 'an unlocked re-render keeps the reader where they were');

  // Locking has no scroller of its own; the remembered offset must not survive the toggle.
  renderTimeGrid(container, { ...ctx, plan: lockedPlan, locked: true });

  const unlocked = renderTimeGrid(container, ctx);
  assert.equal(unlocked.scroller.scrollTop, 360,
    'unlocking anchors near 08:00 again — not the pre-lock 600 (a stale window offset) nor midnight');
});

test('Week: ctx.selectedDate cues the matching day head only, and weekend heads get their tint class', () => {
  globalThis.document = fakeDocument;
  const { plan, doc } = grid({}, '2027-02-15'); // Mon Feb 15 – Sun Feb 21, 2027
  const container = fakeDocument.createElement('div');
  renderTimeGrid(container, {
    plan, locale: 'en-US', callbacks: {}, titleId: 't', settings: doc.settings, selectedDate: '2027-02-17',
  });
  const heads = findAll(container, 'ntcal-tg-dayhead');
  assert.equal(heads.length, 7);
  const selected = heads.filter((h) => h.classList.contains('ntcal-tg-dayhead--selected'));
  assert.equal(selected.length, 1);
  assert.equal(selected[0].dataset.ntcalDate, '2027-02-17');
  assert.equal(selected[0].getAttribute('aria-current'), null, 'the cue is visual only; aria stays untouched');
  assert.deepEqual(
    heads.filter((h) => h.classList.contains('ntcal-tg-dayhead--weekend')).map((h) => h.dataset.ntcalDate),
    ['2027-02-20', '2027-02-21'],
  );
});

test('Day: four mutually overlapping events paint side by side; a fifth turns the crowding summary on', () => {
  const four = Array.from({ length: 4 }, (_, i) => at(`e_${i}`, `E${i}`, `${D}T09:00`, `${D}T10:00`));
  const { plan: p } = grid({ events: four }, D, 'day', LOCKED_WINDOW);
  const col = column(p, D);
  assert.equal(col.boxes.length, 4);
  assert.equal(col.boxes.some((b) => b.marker), false, 'maxStack 4 fits four columns side by side');
  assert.deepEqual(col.boxes.map((b) => b.leftPercent), [0, 25, 50, 75]);
  assert.deepEqual(col.boxes.map((b) => b.widthPercent), [25, 25, 25, 25]);

  // The crowding summary survives in Day too: five mutually overlapping events cap at three
  // boxes plus the '+2 more' marker (the same rule narrow and Week already rely on).
  const five = Array.from({ length: 5 }, (_, i) => at(`e_${i}`, `E${i}`, `${D}T09:00`, `${D}T10:00`));
  const capped = column(grid({ events: five }, D, 'day', LOCKED_WINDOW).plan, D);
  assert.equal(capped.boxes.filter((b) => !b.marker).length, 3);
  const [marker] = capped.boxes.filter((b) => b.marker);
  assert.equal(marker.hiddenCount, 2);
});

test('Day: the redundant one-column day header is hidden by CSS while the all-day strip stays the top row', () => {
  const css = readFileSync(new URL('../../src/calloy/css/timegrid.css', import.meta.url), 'utf8');
  const rule = /\.ntcal-tg--day \.ntcal-tg-head\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the Day view hides its header row');
  assert.match(rule[1], /display:\s*none/);
});

test('Week: a timed event that began before the 400-day cap still paints on its span days', () => {
  // The model caps `occ.days` at 400 entries (a performance guard), so an event spanning 2027-01-01
  // to 2028-06-01 has a list ending 2028-02-04 — placing week/day columns off that list made the
  // event silently vanish from any later week. Placement now iterates the firstDay/lastDay span.
  globalThis.document = fakeDocument;
  const doc = docOf({
    events: [{ id: 'e_long', title: 'Long', start: '2027-01-01T09:00', end: '2028-06-01T09:00' }],
  });
  const range = { start: '2028-03-01', endExclusive: '2028-03-08' };
  const model = buildModel(doc, range, { zone: 'America/New_York' });
  assert.equal(model.occurrences[0].days.length, 400, 'the covered-days list really is capped');
  const plan = planTimeGrid(model, range);
  const col = plan.columns.find((c) => c.date === '2028-03-01');
  assert.ok(col.allDay.lanes.some((l) => l.itemId === 'e_long'),
    'a mid-span day carries the event in the all-day strip');
});

});

describe("agenda", async () => {
/**
 * agenda.test.js — the Agenda range behaviour (spec §5.5, scenario A-33): the Agenda is ONE fixed
 * window of LIMITS.agendaHorizonDays days, and "Load earlier" / "Load later" SLIDE that whole
 * window by one horizon, replacing the visible days. The toolbar ‹ ›, PageUp/PageDown and an arrow
 * key stepping off the first/last day share the same slide and the same cap check. Rows dated
 * before today are marked past. A page into a window over LIMITS.maxOccurrencesInView is refused —
 * the current window stays and a Refine hint names the refused direction; a window that is over
 * the cap without paging shows the model's first items and its own Refine hint.
 *
 * Mounted through the fake DOM exactly like doc.test.js does; Date.now is pinned so "today" is
 * deterministic (2027-02-18 12:00 EST).
 */


globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

/** Fixed "today": 2027-02-18 12:00 EST, so past/future rows are deterministic. */
const TODAY = Date.parse('2027-02-18T17:00:00Z');
const ANCHOR = '2027-02-18';
const H = LIMITS.agendaHorizonDays;
const CAP = LIMITS.maxOccurrencesInView;

function mount(t, events, opts = {}) {
  t.mock.method(Date, 'now', () => TODAY);
  resetFocus();
  const host = fakeDocument.createElement('div');
  const cal = createCalendar(host, {
    data: docWithLocal({ events }),
    zone: 'America/New_York',
    view: 'agenda',
    date: ANCHOR,
    agendaFilter: 'all',
    ...opts,
  });
  t.after(() => cal.destroy());
  return { host, cal };
}

const rows = (host) => findAll(host, 'ntcal-agenda-row');
const daySections = (host) => findAll(host, 'ntcal-agenda-day');
const dayCell = (host, date) => daySections(host).find((d) => d.dataset.ntcalDate === date) ?? null;
const rowFor = (host, itemId) => rows(host).find((r) => r.dataset.itemId === itemId) ?? null;
const rangeOf = (cal) => [cal.getView().range.start, cal.getView().range.endExclusive];
const statusText = (host) => findOne(host, 'ntcal-status').textContent;
const refusedHint = (host) => findOne(host, 'ntcal-agenda-refine--refused');
const cappedHint = (host) => findOne(host, 'ntcal-agenda-refine--capped');

/** Press one of the agenda's Load buttons by its visible text. */
function press(host, text) {
  const btn = findAll(host, 'ntcal-btn').find((b) => b.textContent === text);
  assert.ok(btn, `the "${text}" button is rendered`);
  btn.click();
}

/** Press a toolbar button by its accessible name ("Previous period", "Go to today", …). */
function toolbar(host, label) {
  const btn = findAll(host, 'ntcal-btn').find((b) => b.getAttribute('aria-label') === label);
  assert.ok(btn, `the toolbar "${label}" button is rendered`);
  btn.click();
}

/** `count` daily series running [from, until], each one occurrence a day. */
function dailySeries(count, from, until, prefix = 'e_daily') {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_${i}`, title: `Daily ${i}`,
    start: `${from}T09:00`, end: `${from}T09:30`, allDay: false,
    recurrence: { freq: 'daily', interval: 1, until },
  }));
}

test('A-33: "Load later" SLIDES the whole window forward — the visible days are replaced', (t) => {
  const { host, cal } = mount(t, [
    { id: 'e_early', title: 'Early', start: '2027-02-19T09:00', end: '2027-02-19T10:00', allDay: false },
    { id: 'e_late', title: 'Late', start: '2027-03-25T09:00', end: '2027-03-25T10:00', allDay: false },
  ]);
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'the initial window starts at the anchor');
  assert.ok(rowFor(host, 'e_early'), 'e_early renders');
  assert.equal(rowFor(host, 'e_late'), null, 'e_late is beyond the first window');

  press(host, 'Load later');

  assert.deepEqual(rangeOf(cal), ['2027-03-20', '2027-04-19'],
    'BOTH ends move by agendaHorizonDays: the next window starts where the last one ended');
  assert.equal(cal.getView().dayCount, H, 'the window keeps its fixed size');
  assert.equal(daySections(host).length, H, 'exactly one horizon of day sections — nothing accumulates');
  assert.equal(daySections(host)[0].dataset.ntcalDate, '2027-03-20');
  assert.equal(daySections(host)[H - 1].dataset.ntcalDate, '2027-04-18');
  assert.equal(rowFor(host, 'e_early'), null, 'the earlier window\'s row is replaced away');
  assert.ok(rowFor(host, 'e_late'), 'the new window\'s occurrence renders');
  assert.equal(rows(host).length, 1);
  assert.match(findOne(host, 'ntcal-title').textContent, /Mar 20.*Apr 18/, 'the toolbar title names the new window');

  press(host, 'Load earlier');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'sliding back returns to the same window');
  assert.ok(rowFor(host, 'e_early'));
  assert.equal(rowFor(host, 'e_late'), null);
});

test('A-33: "Load earlier" slides back; rows dated before today carry the past marker, others do not', (t) => {
  // Anchored after today so the previous window straddles today.
  const { host, cal } = mount(t, [
    { id: 'e_before', title: 'Before', start: '2027-02-10T09:00', end: '2027-02-10T10:00', allDay: false },
    { id: 'e_today', title: 'Today', start: '2027-02-18T15:00', end: '2027-02-18T16:00', allDay: false },
    { id: 'e_after', title: 'After', start: '2027-02-25T09:00', end: '2027-02-25T10:00', allDay: false },
    { id: 'e_next', title: 'Next', start: '2027-03-05T09:00', end: '2027-03-05T10:00', allDay: false },
  ], { date: '2027-02-28' });
  assert.deepEqual(rangeOf(cal), ['2027-02-28', '2027-03-30']);
  assert.deepEqual(rows(host).map((r) => r.dataset.itemId), ['e_next']);
  assert.equal(findAll(host, 'ntcal-agenda-row--past').length, 0, 'nothing is past in a future window');

  press(host, 'Load earlier');

  assert.deepEqual(rangeOf(cal), ['2027-01-29', '2027-02-28'], 'both ends move back by agendaHorizonDays');
  assert.equal(daySections(host).length, H);
  assert.equal(rowFor(host, 'e_next'), null, 'the later window\'s row is replaced away');
  const before = rowFor(host, 'e_before');
  assert.ok(before, 'the past occurrence renders');
  assert.ok(before.classList.contains('ntcal-agenda-row--past'), 'a row dated before today is marked past');
  assert.equal(before.dataset.past, 'true');
  for (const id of ['e_today', 'e_after']) {
    const row = rowFor(host, id);
    assert.ok(row, `${id} renders`);
    assert.ok(!row.classList.contains('ntcal-agenda-row--past'), `${id} (today or later) is not marked past`);
    assert.equal(row.dataset.past, 'false');
  }
});

test('A-33: the Load buttons are labelled as a slide of one horizon, starting with their visible text', (t) => {
  const { host } = mount(t, []);
  const earlier = findAll(host, 'ntcal-btn').find((b) => b.textContent === 'Load earlier');
  const later = findAll(host, 'ntcal-btn').find((b) => b.textContent === 'Load later');
  assert.equal(earlier.getAttribute('aria-label'), `Load earlier: show the previous ${H} days`);
  assert.equal(later.getAttribute('aria-label'), `Load later: show the next ${H} days`);
});

test('A-33: the toolbar ‹ › and PageUp/PageDown page the same window as the Load buttons', (t) => {
  const navs = [];
  const { host, cal } = mount(t, [], { onNavigate: (intent) => navs.push(intent) });

  toolbar(host, 'Next period');
  assert.deepEqual(rangeOf(cal), ['2027-03-20', '2027-04-19'], 'toolbar › = Load later');
  toolbar(host, 'Previous period');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'toolbar ‹ = Load earlier');
  toolbar(host, 'Previous period');
  assert.deepEqual(rangeOf(cal), ['2027-01-19', '2027-02-18']);

  dayCell(host, '2027-02-01').keydown('PageDown');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'PageDown = Load later');
  dayCell(host, '2027-02-18').keydown('PageUp');
  assert.deepEqual(rangeOf(cal), ['2027-01-19', '2027-02-18'], 'PageUp = Load earlier');

  assert.equal(navs.length, 5, 'every slide is one range-change for the host');
  assert.ok(navs.every((n) => n.intent === 'range-change'));

  toolbar(host, 'Go to today');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'Today re-anchors the window at today');
});

test('A-33: an arrow key off the first/last day slides the window and lands on that day', (t) => {
  const { host, cal } = mount(t, []);

  dayCell(host, '2027-03-19').keydown('ArrowDown');
  assert.deepEqual(rangeOf(cal), ['2027-03-20', '2027-04-19'], 'off the last day: the next window, not a 1-day shift');
  assert.equal(getActiveElement()?.dataset.ntcalDate, '2027-03-20', 'focus lands on the day the arrow asked for');

  dayCell(host, '2027-03-20').keydown('ArrowUp');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'off the first day: the previous window');
  assert.equal(getActiveElement()?.dataset.ntcalDate, '2027-03-19', 'focus lands on its last day');

  dayCell(host, '2027-03-01').keydown('ArrowDown');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'an arrow inside the window does not move it');
  assert.equal(getActiveElement()?.dataset.ntcalDate, '2027-03-02');
});

test('A-33: a page into an over-cap window is refused — the window stays and the hint names the direction', (t) => {
  // The next window holds 30 daily series × 30 days = 900 occurrences (over the cap); the current
  // window holds one event.
  const navs = [];
  const { host, cal } = mount(t, [
    { id: 'e_now', title: 'Now', start: '2027-02-19T09:00', end: '2027-02-19T10:00', allDay: false },
    ...dailySeries(30, '2027-03-20', '2027-04-30'),
  ], { onNavigate: (intent) => navs.push(intent) });
  assert.equal(rows(host).length, 1);
  assert.equal(findOne(host, 'ntcal-agenda-refine'), null, 'no Refine hint under the cap');

  press(host, 'Load later');

  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'the refused page keeps the current window');
  assert.equal(rows(host).length, 1, 'the current rows stay; nothing is truncated or swapped in');
  const hint = refusedHint(host);
  assert.ok(hint, 'the Refine hint appears');
  assert.equal(hint.dataset.refusedDir, '1');
  assert.equal(hint.textContent,
    `The next ${H} days have more than ${CAP} items, so this range stays — refine the range to see them.`);
  assert.equal(statusText(host), hint.textContent, 'the status line announces the same refusal');
  assert.equal(cappedHint(host), null, 'the current window itself is not capped');
  const nav = findOne(host, 'ntcal-agenda-nav');
  assert.equal(nav.parentNode.children.indexOf(hint), nav.parentNode.children.indexOf(nav) + 1,
    'the hint sits directly under the Load buttons');

  // Every other forward path is refused by the same check.
  toolbar(host, 'Next period');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'toolbar › is refused too');
  dayCell(host, '2027-03-01').keydown('PageDown');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'PageDown is refused too');
  dayCell(host, '2027-03-19').keydown('ArrowDown');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'an arrow off the last day is refused too');
  assert.ok(refusedHint(host), 'the hint survives the repeated refusals');
  assert.equal(rows(host).length, 1);
  assert.equal(navs.length, 0, 'a refused page is not a range-change');

  // The other direction is not over the cap: it slides, and the refusal is gone.
  press(host, 'Load earlier');
  assert.deepEqual(rangeOf(cal), ['2027-01-19', '2027-02-18']);
  assert.equal(findOne(host, 'ntcal-agenda-refine'), null, 'a successful page clears the hint');
});

test('A-33: a window over the cap without paging shows the first items and its own hint; paging back into it is refused', (t) => {
  // The anchor window holds 30 × 30 = 900 occurrences; the next one is empty.
  const { host, cal } = mount(t, dailySeries(30, '2027-02-18', '2027-03-19'));

  assert.equal(rows(host).length, CAP, 'the model\'s capped results are shown');
  const capped = cappedHint(host);
  assert.ok(capped, 'the capped window carries a Refine hint');
  assert.equal(capped.textContent, `Showing the first ${CAP} items in this range — refine the range to see the rest.`);
  assert.equal(refusedHint(host), null, 'nothing was refused');

  press(host, 'Load later');
  assert.deepEqual(rangeOf(cal), ['2027-03-20', '2027-04-19'], 'leaving an over-cap window is allowed');
  assert.equal(findOne(host, 'ntcal-agenda-refine'), null);

  press(host, 'Load earlier');
  assert.deepEqual(rangeOf(cal), ['2027-03-20', '2027-04-19'], 'paging INTO the over-cap window is refused');
  assert.equal(refusedHint(host)?.dataset.refusedDir, '-1');
  assert.match(refusedHint(host).textContent, new RegExp(`^The previous ${H} days have more than ${CAP} items`));

  toolbar(host, 'Go to today');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'Today re-anchors, even into an over-cap window');
  assert.equal(refusedHint(host), null);
  assert.ok(cappedHint(host), 'and shows it capped, with its hint');
});

test('A-33: a refusal does not outlive a view switch, and host navigation re-anchors the window', (t) => {
  const { host, cal } = mount(t, dailySeries(30, '2027-03-20', '2027-04-30'));
  press(host, 'Load later');
  assert.ok(refusedHint(host));

  // The view switcher is a menu button: open the popup, then pick by label.
  const pickView = (label) => {
    findOne(host, 'ntcal-viewtrigger').click();
    findAll(host, 'ntcal-viewopt').find((o) => o.textContent === label).click();
  };
  pickView('Month');
  pickView('Agenda');
  assert.equal(cal.getView().view, 'agenda');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20']);
  assert.equal(refusedHint(host), null, 'switching views drops the refusal');

  press(host, 'Load earlier');
  assert.deepEqual(rangeOf(cal), ['2027-01-19', '2027-02-18']);
  cal.focusDate('2027-05-01');
  assert.deepEqual(rangeOf(cal), ['2027-05-01', '2027-05-31'], 'focusDate re-anchors the window at the date');
  cal.setView('agenda', '2027-02-18');
  assert.deepEqual(rangeOf(cal), ['2027-02-18', '2027-03-20'], 'setView re-anchors the window at the date');
});

test('Agenda task filter: defaults to Tasks, hides events and empty days, surfaces overdue tasks, and toggles to All', (t) => {
  const anchor = ANCHOR;
  const pastDue = '2027-02-15';
  const upcomingDue = '2027-02-20';
  const makeDoc = (overrides) => ({
    format: 'CALloy',
    version: 3,
    uid: 'test-agenda-tasks',
    settings: { timezone: 'UTC', firstDayOfWeek: 0, defaultView: 'agenda' },
    categories: [],
    events: [],
    tasks: [],
    ...overrides,
  });
  const data = makeDoc({
    events: [
      { id: 'e_ev', title: 'Team standup', start: `${anchor}T10:00:00Z`, end: `${anchor}T11:00:00Z`, zone: 'UTC', allDay: false },
    ],
    tasks: [
      { id: 't_over', title: 'Overdue report', due: pastDue, done: false, doneAt: null },
      { id: 't_soon', title: 'Upcoming checklist', due: upcomingDue, done: false, doneAt: null },
    ],
  });

  const { host, cal } = mount(t, [], { agendaFilter: undefined });
  cal.setDocument(data);
  cal.setView('agenda', anchor);

  const filterBtn = (val) => findAll(host, 'ntcal-agenda-filter-btn').find((b) => b.dataset.agendaFilter === val);
  assert.equal(filterBtn('tasks').getAttribute('aria-pressed'), 'true', 'Tasks is active by default');
  assert.equal(filterBtn('all').getAttribute('aria-pressed'), 'false');

  const taskRows = findAll(host, 'ntcal-agenda-row');
  assert.ok(taskRows.every((r) => r.dataset.kind === 'task'), 'Tasks mode hides events');
  assert.deepEqual(taskRows.map((r) => r.dataset.itemId), ['t_over', 't_soon'], 'overdue task surfaces first, followed by upcoming task');

  const sections = findAll(host, 'ntcal-agenda-day');
  assert.equal(sections.length, 2, 'empty days are hidden: only Overdue section + upcoming task day remain');
  assert.equal(sections[0].dataset.ntcalSection, 'overdue');
  assert.equal(sections[1].dataset.ntcalDate, upcomingDue);

  // Completing the overdue task removes it from the Overdue section
  const check = findOne(sections[0], 'ntcal-agenda-check');
  check.checked = true;
  check.dispatchEvent({ type: 'change' });
  assert.equal(findAll(host, 'ntcal-agenda-day--overdue').length, 0, 'completed overdue task leaves the Overdue section');

  // Empty tasks state
  cal.setDocument(makeDoc({
    events: [{ id: 'e_only', title: 'Only event', start: `${anchor}T10:00:00Z`, end: `${anchor}T11:00:00Z`, zone: 'UTC', allDay: false }],
    tasks: [],
  }));
  assert.match(findOne(host, 'ntcal-agenda-empty--tasks').textContent, /No tasks in this range/);

  // Switching to All restores full 30-day list including events and empty days
  filterBtn('all').click();
  assert.equal(filterBtn('all').getAttribute('aria-pressed'), 'true');
  assert.equal(findAll(host, 'ntcal-agenda-day').length, 30);
  assert.ok(findAll(host, 'ntcal-agenda-row').some((r) => r.dataset.itemId === 'e_only'), 'All mode includes events');
});

});
