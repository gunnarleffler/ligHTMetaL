/** Consolidated CALloy tests: dates.test.js, oracle.test.js, multizone.test.js */
import assert from 'node:assert/strict';
import { test, describe } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { civilToInstant, instantToCivil, zoneOffsetMs, zoneLabel, isValidZone, resolveZone, dayOrdinal, civilDateFromOrdinal, addDays, dow, minutesToClock, startOfWeek, monthMatrix, isValidCivilDate, isValidCivilDateTime, supportsIntlZone, _partsCacheSize, _cachesSize, _clearConversionCaches, _makeBoundedCache } from "../../src/calloy/dates.js";
import { REPO, docWith, timedEvent, timedTask, instantOf } from "./helpers.js";
import { spawnSync } from "node:child_process";
import { normalize } from "../../src/calloy/doc.js";
import { buildModel } from "../../src/calloy/model.js";
import { applyDraft, draftFromItem, saveOccurrence, toggleTaskDone, validateDraft } from "../../src/calloy/mutate.js";
import { fakeDocument, findAll } from "./fake-dom.js";

describe("dates", async () => {
/**
 * dates.test.js — spec §4.3, §4.4, and §10.1 scenarios A-2, A-3, A-4, A-70, A-72, A-73.
 * (A-1 is a rendering/serialisation claim and lives in model.test.js.)
 * Pure module: runs under `node --test`, no DOM, no browser.
 */


const iso = (ms) => new Date(ms).toISOString();

test('A-70: hand-pinned instants, independent of Temporal and of the local ICU', () => {
  // These were computed once, here, as fixtures — not derived from this runtime's tzdb.
  const cases = [
    { zone: 'America/New_York', civil: '2027-03-14T02:30', iso: '2027-03-14T07:30:00.000Z', kind: 'gap' },
    { zone: 'America/New_York', civil: '2027-11-07T01:30', iso: '2027-11-07T05:30:00.000Z', kind: 'fold' },
    { zone: 'Australia/Lord_Howe', civil: '2027-10-03T02:15', iso: '2027-10-02T15:45:00.000Z', kind: 'gap' },
    { zone: 'Pacific/Chatham', civil: '2027-01-15T00:00', iso: '2027-01-14T10:15:00.000Z', kind: 'exact' },
    { zone: 'Pacific/Apia', civil: '2011-12-30T00:00', iso: '2011-12-30T10:00:00.000Z', kind: 'gap' },
  ];
  for (const c of cases) {
    const result = civilToInstant(c.civil.slice(0, 10), c.civil.slice(11), c.zone);
    assert.equal(iso(result.epochMs), c.iso, `${c.zone} ${c.civil}`);
    assert.equal(result.disambiguation, c.kind, `${c.zone} ${c.civil} disambiguation`);
  }
});

test('A-4: a fold resolves to the earlier instant; round-trip is stable', () => {
  const { epochMs, disambiguation } = civilToInstant('2027-11-07', '01:30', 'America/New_York');
  assert.equal(disambiguation, 'fold');
  assert.equal(iso(epochMs), '2027-11-07T05:30:00.000Z');
  // the second (later) instant also reads 01:30 — the algorithm must pick the first
  const later = Date.parse('2027-11-07T06:30:00Z');
  assert.equal(instantToCivil(later, 'America/New_York').time, '01:30');
});

test('a 30-minute fold (Lord Howe) resolves to the earlier instant too', () => {
  // Lord Howe's April 2027 fall-back is 02:00 -> 01:30, so 01:30-01:59 repeats with two
  // offsets 30 minutes apart. Harder than a whole-hour fold: the two candidates differ by
  // 30 minutes, not 60, and 02:00 itself is *exact* rather than the start of the overlap.
  const first = civilToInstant('2027-04-04', '01:45', 'Australia/Lord_Howe');
  assert.equal(first.disambiguation, 'fold');
  assert.equal(iso(first.epochMs), '2027-04-03T14:45:00.000Z'); // +11:00, the earlier of the two
  assert.equal(instantToCivil(first.epochMs, 'Australia/Lord_Howe').time, '01:45'); // round-trips

  // the later candidate reads the same civil time but is 30 minutes on
  assert.equal(instantToCivil(Date.parse('2027-04-03T15:15:00Z'), 'Australia/Lord_Howe').time, '01:45');

  // boundaries: 01:30 is the last repeated minute, 02:00 is a plain exact time
  assert.equal(civilToInstant('2027-04-04', '01:30', 'Australia/Lord_Howe').disambiguation, 'fold');
  assert.equal(civilToInstant('2027-04-04', '02:00', 'Australia/Lord_Howe').disambiguation, 'exact');
});

test('A-3 (dates layer): a gap shifts forward by the gap length', () => {
  const ny = civilToInstant('2027-03-14', '02:30', 'America/New_York');
  assert.equal(ny.disambiguation, 'gap');
  assert.equal(instantToCivil(ny.epochMs, 'America/New_York').time, '03:30');
  // 30-minute gap zone
  const lh = civilToInstant('2027-10-03', '02:15', 'Australia/Lord_Howe');
  assert.equal(lh.disambiguation, 'gap');
  assert.equal(instantToCivil(lh.epochMs, 'Australia/Lord_Howe').time, '02:45');
});

test('A-2 (dates layer): a civil date is placed by string, never shifted by a zone', () => {
  const ord = dayOrdinal('2027-03-14');
  assert.equal(civilDateFromOrdinal(ord), '2027-03-14');
  assert.equal(addDays('2027-03-14', -1), '2027-03-13');
  assert.equal(addDays('2027-02-28', 1), '2027-03-01'); // not a leap year
  assert.equal(addDays('2028-02-28', 1), '2028-02-29'); // leap year
});

test('A-72: a skipped calendar day (Apia 2011-12-30) still has a stable ordinal', () => {
  assert.equal(civilDateFromOrdinal(dayOrdinal('2011-12-30')), '2011-12-30');
  assert.equal(addDays('2011-12-29', 1), '2011-12-30');
  assert.equal(addDays('2011-12-30', 1), '2011-12-31');
});

test('A-73: no hardcoded zone abbreviations anywhere in the component sources', () => {
  const dir = join(REPO, 'src', 'calloy');
  const banned = /['"](EST|EDT|IST|PST|PDT|CST|CDT|MST|MDT|BST|CET|CEST)['"]/;
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.js')) continue;
    const text = stripComments(readFileSync(join(dir, file), 'utf8'));
    assert.equal(banned.test(text), false, `${file} contains a hardcoded zone abbreviation`);
  }
  // labels come from Intl, and the IANA id is preserved for the chip tooltip
  assert.equal(typeof zoneLabel(Date.now(), 'UTC'), 'string');
});

test('monthMatrix: Monday-first February 2027 is four weeks starting 2027-02-01', () => {
  // Feb 2027: Feb 1 is a Monday and Feb 28 is a Sunday — exactly four full weeks.
  const m = monthMatrix('2027-02-18', 1);
  assert.equal(m.gridStart, '2027-02-01');
  assert.equal(m.gridEndExclusive, '2027-03-01');
  assert.equal(m.weeks.length, 4);
  assert.deepEqual(m.weeks[0], ['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05', '2027-02-06', '2027-02-07']);
  assert.equal(dow('2027-02-01'), 1); // Monday
});

test('monthMatrix: Sunday-first shifts the grid', () => {
  const m = monthMatrix('2027-02-18', 0);
  assert.equal(m.gridStart, '2027-01-31'); // Sunday before Feb 1
  assert.equal(startOfWeek('2027-02-18', 0), '2027-02-14');
  assert.equal(startOfWeek('2027-02-18', 1), '2027-02-15');
});

test('zone portability: resolveZone always yields a zone this runtime accepts', () => {
  for (const stored of ['Asia/Kyiv', 'Asia/Kolkata', 'US/Eastern', 'Pacific/Kanton', 'Reykjavik', 'Nowhere/Nothing', '']) {
    const r = resolveZone(stored, 'America/New_York');
    assert.equal(isValidZone(r.zone), true, `${stored} -> ${r.zone}`);
    assert.ok(['stored', 'canonical', 'alias', 'device'].includes(r.source));
  }
  assert.equal(resolveZone('Nowhere/Nothing', 'America/New_York').source, 'device');
  assert.equal(resolveZone('Nowhere/Nothing', 'America/New_York').zone, 'America/New_York');
});

test('formatter cache: repeated conversions do not construct new formatters', () => {
  zoneOffsetMs(1_700_000_000_000, 'America/New_York'); // warm the cache
  const size = _partsCacheSize();
  for (let i = 0; i < 200; i++) zoneOffsetMs(1_700_000_000_000 + i * 3600_000, 'America/New_York');
  assert.equal(_partsCacheSize(), size);
});

test('garbage input throws CalendarError, never NaN', () => {
  assert.equal(isValidCivilDate('2027-02-30'), false);
  assert.equal(isValidCivilDate('2027-13-01'), false);
  assert.equal(isValidCivilDate('2027-02-28'), true);
  assert.equal(isValidCivilDateTime('2027-02-28T09:00'), true);
  assert.equal(isValidCivilDateTime('2027-02-28T09:00Z'), false);
  assert.equal(isValidCivilDateTime('2027-02-28T24:00'), false);
  assert.throws(() => civilToInstant('2027-02-30', '09:00', 'UTC'), /valid calendar date/);
  assert.throws(() => civilToInstant('2027-02-28', '09:00', 'Not/AZone'), /Unknown time zone/);
});

test('memoized conversions: warm cache returns exactly the uncached values (DST edges, folds, gaps, zones)', () => {
  // The r6 perf caches must be invisible: every memo hit has to equal a cold computation. The set
  // spans spring-forward gaps, fall-back folds, hemisphere-inverted zones, and offset zones so a
  // cache key that dropped an argument (zone, minute, fold hint) would surface as a mismatch.
  const NY = 'America/New_York';
  const SYD = 'Australia/Sydney';
  const cases = [
    () => civilToInstant('2027-03-14', '02:30', NY),
    () => civilToInstant('2027-03-14', '02:30', NY, 'later'),
    () => civilToInstant('2027-11-07', '01:30', NY),
    () => civilToInstant('2027-11-07', '01:30', NY, 'later'),
    () => instantToCivil(Date.parse('2027-03-14T07:30:00Z'), NY),
    () => instantToCivil(Date.parse('2027-11-07T06:30:00Z'), NY),
    () => instantToCivil(Date.parse('2027-03-14T07:30:00Z'), SYD),
    () => zoneOffsetMs(Date.parse('2027-03-14T07:30:00Z'), NY),
    () => zoneOffsetMs(Date.parse('2027-11-07T06:30:00Z'), NY),
    () => zoneOffsetMs(Date.parse('2027-03-14T07:30:00Z'), '-05:00'),
    () => resolveZone('US/Eastern', 'UTC'),
    () => dayOrdinal('2027-03-14'),
    () => isValidCivilDate('2027-02-30'),
  ];
  _clearConversionCaches();
  const cold = cases.map((f) => f()); // first pass computes everything from scratch
  const warm = cases.map((f) => f()); // second pass runs entirely on memo hits
  assert.deepEqual(warm, cold, 'warm results must equal cold results');
});

test('memoized conversions: the key carries every argument — nothing goes stale across zones, instants, or edits', () => {
  // Same instant, two zones: the civil readings must differ (a zone-blind key would collide).
  const ms = Date.parse('2027-07-01T16:30:00Z');
  assert.equal(instantToCivil(ms, 'America/New_York').time, '12:30');
  assert.equal(instantToCivil(ms, 'Asia/Tokyo').time, '01:30');
  // Same civil time, two zones: the instants must differ.
  assert.notEqual(
    civilToInstant('2027-07-01', '12:30', 'America/New_York').epochMs,
    civilToInstant('2027-07-01', '12:30', 'Asia/Tokyo').epochMs,
  );
  // "An edit": the same helper re-run with a changed argument must not return the old answer —
  // e.g. a repaired occurrence re-expanded after mutate-style edits keeps converting correctly.
  assert.equal(instantToCivil(Date.parse('2027-07-01T16:30:00Z'), 'America/New_York').date, '2027-07-01');
  assert.equal(dayOrdinal('2027-03-14'), dayOrdinal('2027-03-14') + 0);
  assert.equal(addDays('2027-03-13', 1), '2027-03-14');
  assert.equal(addDays('2027-03-14', 1), '2027-03-15');
  _clearConversionCaches();
  assert.equal(instantToCivil(ms, 'Asia/Tokyo').time, '01:30', 'still right after a full cache drop');
});

test('memo tables are bounded: 20k+ distinct dates cannot grow the tables past the cap', () => {
  _clearConversionCaches();
  // Walk 20_500 distinct civil dates through addDays — each iteration fills the civilDate and
  // dayOrdinal tables, so without eviction both would hold >20_000 entries.
  let date = '1990-01-01';
  for (let i = 0; i < 20_500; i++) date = addDays(date, 1);
  const sizes = _cachesSize();
  assert.ok(sizes.dayOrdinal <= 20_000, `dayOrdinal table unbounded: ${sizes.dayOrdinal}`);
  assert.ok(sizes.civilDate <= 20_000, `civilDate table unbounded: ${sizes.civilDate}`);
  // The evicted old entries still compute correctly; only the fast path is gone.
  assert.equal(dayOrdinal('1990-01-01'), dayOrdinal('1990-01-01'));
  assert.equal(dow('2027-03-14'), 0, 'Sunday after eviction of the whole warm-up span');
  _clearConversionCaches();
});

test('cache keys are type-qualified: a warm entry never answers for a colliding input of another type', () => {
  // Cache follow-up review: template-coerced keys collided the number 1700000000000 with the
  // string '1700000000000', and the zone `undefined` with the string 'undefined'. A cached answer
  // for one input was then returned for the other, replacing its original behavior (a RangeError
  // for an invalid instant/zone) with a result. For every pair below, the two inputs must behave
  // identically whether the cache is cold or warmed with the *other* input — in both directions.
  const NY = 'America/New_York';
  const ms = 1_700_000_000_000;
  const pairs = [
    { name: 'number ms vs numeric-string ms', a: [ms, NY], b: [String(ms), NY] },
    { name: 'undefined zone vs "undefined" zone', a: [ms, undefined], b: [ms, 'undefined'] },
  ];
  const behavior = (fn) => {
    try {
      return { ok: true, value: fn() };
    } catch (e) {
      return { ok: false, error: e.constructor.name };
    }
  };
  for (const { name, a, b } of pairs) {
    // The pair must actually differ, or the test would be vacuous.
    _clearConversionCaches();
    const coldA = behavior(() => instantToCivil(a[0], a[1]));
    const coldB = behavior(() => instantToCivil(b[0], b[1]));
    assert.notDeepEqual(coldA, coldB, `${name}: inputs must behave differently, or the pair proves nothing`);
    // Warm with b, then run a: a must still behave as it does cold. The warm call may itself
    // throw (that is the point of the pair) — a throw is never stored, so it cannot poison a.
    _clearConversionCaches();
    try { instantToCivil(b[0], b[1]); } catch { /* throws are never stored */ }
    assert.deepEqual(behavior(() => instantToCivil(a[0], a[1])), coldA, `${name}: warm-with-b changed a`);
    // Warm with a, then run b: b must still behave as it does cold.
    _clearConversionCaches();
    try { instantToCivil(a[0], a[1]); } catch { /* never reached for these pairs, but honest */ }
    assert.deepEqual(behavior(() => instantToCivil(b[0], b[1])), coldB, `${name}: warm-with-a changed b`);
  }
  _clearConversionCaches();
});

test('bounded cache: the cap holds under overflow, and a promoted hot entry survives eviction', () => {
  const cache = _makeBoundedCache(100); // batch = max(64, 100/20) = 64
  for (let i = 0; i < 100; i++) cache.set('k' + i, i);
  assert.equal(cache.map.size, 100);
  // Read k0 once the table is full: that promotes it (it must survive the coming overflow).
  assert.notEqual(cache.get('k0'), undefined);
  // Overflow by 64 inserts: the first overflow insert evicts a batch of the 64 oldest entries —
  // k1..k64, because k0 was promoted to the back — and the remaining 63 fill back up to the cap
  // without a second eviction. (A longer flood would legitimately re-evict k0: LRU demotes
  // entries that stop being touched, which is the policy working, not failing.)
  for (let i = 100; i < 164; i++) cache.set('k' + i, i);
  assert.ok(cache.map.size <= 100, `cap exceeded: ${cache.map.size}`);
  assert.notEqual(cache.get('k0'), undefined, 'promoted hot entry must survive the overflow');
  assert.equal(cache.get('k1'), undefined, 'the unpromoted oldest entry is evicted first');
  assert.notEqual(cache.get('k163'), undefined, 'the newest entry is present');
  // The conversion tables obey the same cap under the review's 25k-key scenario.
  _clearConversionCaches();
  for (let i = 0; i < 25_000; i++) instantToCivil(1_700_000_000_000 + i * 60_000, '+00:00');
  const sizes = _cachesSize();
  assert.ok(sizes.instantCivil <= 20_000, `instantCivil table unbounded: ${sizes.instantCivil}`);
  assert.ok(sizes.zoneOffset <= 20_000, `zoneOffset table unbounded: ${sizes.zoneOffset}`);
  _clearConversionCaches();
});

test('supportsIntlZone reports the environment honestly', () => {
  assert.equal(typeof supportsIntlZone(), 'boolean');
  if (typeof Intl !== 'undefined') assert.equal(supportsIntlZone(), true);
});

// The keyboard and the time grid both turn a minute offset into the `HH:MM` the sheet receives, so
// the clamp and the rounding are a contract with the sheet parser, not a formatting detail.
test('minutesToClock formats, rounds and clamps a minute offset', () => {
  assert.equal(minutesToClock(555), '09:15');
  assert.equal(minutesToClock(540), '09:00');
  assert.equal(minutesToClock(0), '00:00');
  assert.equal(minutesToClock(1439), '23:59');
  assert.equal(minutesToClock(555.4), '09:15', 'yToMinute yields fractions');
  assert.equal(minutesToClock(-30), '00:00');
  assert.equal(minutesToClock(1500), '23:59');
});

// --- v2 storage helpers (docs/timezone-migration-plan.md §4, §5.1) -----------------------------

const v2dates = await import('../../src/calloy/dates.js');

test('v2: parseInstant / formatInstant round-trip at minute precision; a non-instant throws', () => {
  const { parseInstant, formatInstant, isMinuteInstant } = v2dates;
  assert.equal(parseInstant('2027-03-14T07:30:00Z'), Date.UTC(2027, 2, 14, 7, 30));
  assert.equal(formatInstant(Date.UTC(2027, 2, 14, 7, 30, 59, 999)), '2027-03-14T07:30:00Z', 'floors to the minute');
  for (const ms of [0, Date.UTC(2027, 10, 7, 6, 30), Date.UTC(2099, 11, 31, 23, 59)]) {
    assert.equal(parseInstant(formatInstant(ms)), ms);
  }
  assert.equal(isMinuteInstant('2027-03-14T07:30:00Z'), true);
  assert.equal(isMinuteInstant('2027-03-14T07:30:15Z'), false);
  assert.equal(isMinuteInstant('2027-03-14T07:30'), false);
  for (const bad of ['2027-03-14T07:30', '2027-03-14T07:30+01:00', '2027-02-30T07:30:00Z', 42, null]) {
    assert.throws(() => parseInstant(bad), (e) => e.code === 'INVALID_DATE', String(bad));
  }
});

test('v2: civilSpanToInstants pins — gap start shifts the end by the gap, fold takes the first pass', () => {
  const { civilSpanToInstants, formatInstant } = v2dates;
  const span = (s, e, z) => {
    const r = civilSpanToInstants(s, e, z);
    return [formatInstant(r.startMs), formatInstant(r.endMs), r.disambiguation];
  };
  assert.deepEqual(span('2027-03-14T02:30', '2027-03-14T03:45', 'America/New_York'),
    ['2027-03-14T07:30:00Z', '2027-03-14T08:45:00Z', 'gap'], 'a gap start keeps its 75-minute length');
  assert.deepEqual(span('2027-11-07T01:30', '2027-11-07T02:30', 'America/New_York').slice(0, 2),
    ['2027-11-07T05:30:00Z', '2027-11-07T07:30:00Z'], 'the first 01:30 (EDT)');
  assert.deepEqual(span('2027-03-22T09:00', '2027-03-22T10:00', 'Europe/London').slice(0, 2), ['2027-03-22T09:00:00Z', '2027-03-22T10:00:00Z']);
  assert.deepEqual(span('2027-03-29T09:00', '2027-03-29T10:00', 'Europe/London').slice(0, 2), ['2027-03-29T08:00:00Z', '2027-03-29T09:00:00Z']);
  assert.deepEqual(span('2027-03-02T09:00', '2027-03-02T10:00', 'Asia/Tokyo').slice(0, 2), ['2027-03-02T00:00:00Z', '2027-03-02T01:00:00Z']);
});

test('v2: utcToCivil inverts civilSpanToInstants away from transitions, in many zones', () => {
  const { civilSpanToInstants, utcToCivil } = v2dates;
  for (const zone of ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo', 'Australia/Lord_Howe', 'Pacific/Chatham', 'Asia/Kolkata']) {
    for (const civil of ['2027-01-15T09:00', '2027-07-15T23:45', '2027-12-31T00:00']) {
      assert.equal(utcToCivil(civilSpanToInstants(civil, civil, zone).startMs, zone), civil, `${zone} ${civil}`);
    }
  }
});

test('v2: moveInstant keeps the wall-clock across zones and applies a civil delta (T-6, A-40)', () => {
  const { moveInstant, formatInstant, parseInstant } = v2dates;
  const ms = parseInstant('2027-03-16T18:00:00Z'); // 14:00 EDT
  assert.equal(formatInstant(moveInstant(ms, 'America/New_York', 'America/Los_Angeles')), '2027-03-16T21:00:00Z', '14:00 PDT');
  assert.equal(formatInstant(moveInstant(ms, 'America/New_York', 'America/New_York', 60)), '2027-03-16T19:00:00Z', '+60 civil minutes');
  // Across a transition the delta is civil, not elapsed: Sat 09:00 EST + 24 h civil = Sun 09:00 EDT (23 h elapsed).
  const sat = parseInstant('2027-03-13T14:00:00Z');
  assert.equal(formatInstant(moveInstant(sat, 'America/New_York', 'America/New_York', 24 * 60)), '2027-03-14T13:00:00Z');
});

// Regression (pantera review): re-walling bound by bound across a target-zone DST gap inverted the
// span (normalize() then dropped the override), and a later fold pass collapsed to the earlier one.
test('v2: moveSpan re-walls a span as one unit — a target gap moves both bounds, a later fold pass stays later', () => {
  const { moveSpan, moveInstant, isLaterFold, civilToInstant, formatInstant, parseInstant } = v2dates;
  const NY = 'America/New_York';
  // London 02:30–03:00 on 2027-03-14 → New York, where 02:00–03:00 does not exist that night.
  const gap = moveSpan(parseInstant('2027-03-14T02:30:00Z'), parseInstant('2027-03-14T03:00:00Z'), 'Europe/London', NY);
  assert.deepEqual([formatInstant(gap.startMs), formatInstant(gap.endMs)], ['2027-03-14T07:30:00Z', '2027-03-14T08:00:00Z'],
    '03:30–04:00 EDT: forward by the gap, still 30 minutes (per-bound resolution gave 07:30Z–07:00Z)');
  assert.deepEqual([gap.start, gap.end, gap.exact], ['2027-03-14T03:30', '2027-03-14T04:00', false], 'reported as not exact');
  const long = moveSpan(parseInstant('2027-03-14T02:30:00Z'), parseInstant('2027-03-14T03:45:00Z'), 'Europe/London', NY);
  assert.deepEqual([long.start, long.end], ['2027-03-14T03:30', '2027-03-14T04:45'], 'A-3: 75 minutes stay 75 minutes');
  // A stored span that itself crossed the gap (01:30 EST–03:00 EDT, 30 minutes) moved +60 civil
  // minutes keeps its 30 elapsed minutes, not its 90 civil ones.
  const crossing = moveSpan(parseInstant('2027-03-14T06:30:00Z'), parseInstant('2027-03-14T07:00:00Z'), NY, NY, 60);
  assert.deepEqual([crossing.start, crossing.end, crossing.exact], ['2027-03-14T03:30', '2027-03-14T04:00', false]);
  const fine = moveSpan(parseInstant('2027-03-16T13:00:00Z'), parseInstant('2027-03-16T14:00:00Z'), 'Europe/London', NY);
  assert.deepEqual([fine.start, fine.end, fine.exact], ['2027-03-16T13:00', '2027-03-16T14:00', true]);

  // The second 01:30 of 2027-11-07 in New York (EST, 06:30Z) → Chicago: the second 01:30 there is 07:30Z.
  const second = parseInstant('2027-11-07T06:30:00Z');
  assert.equal(isLaterFold(second, NY), true);
  assert.equal(isLaterFold(parseInstant('2027-11-07T05:30:00Z'), NY), false, 'the first pass');
  assert.equal(isLaterFold(parseInstant('2027-11-08T06:30:00Z'), NY), false, 'no fold at all');
  assert.equal(formatInstant(moveInstant(second, NY, 'America/Chicago')), '2027-11-07T07:30:00Z');
  assert.equal(formatInstant(moveInstant(parseInstant('2027-11-07T05:30:00Z'), NY, 'America/Chicago')), '2027-11-07T06:30:00Z',
    'a first-pass value still resolves compatible (earlier)');
  const span = moveSpan(second, parseInstant('2027-11-07T06:45:00Z'), NY, 'America/Chicago');
  assert.deepEqual([formatInstant(span.startMs), formatInstant(span.endMs), span.exact], ['2027-11-07T07:30:00Z', '2027-11-07T07:45:00Z', true]);

  // The option only changes which fold instant is picked; the default stays `compatible` (A-69 oracle).
  assert.equal(formatInstant(civilToInstant('2027-11-07', '01:30', NY).epochMs), '2027-11-07T05:30:00Z');
  assert.equal(formatInstant(civilToInstant('2027-11-07', '01:30', NY, 'later').epochMs), '2027-11-07T06:30:00Z');
  assert.equal(formatInstant(civilToInstant('2027-03-14', '02:30', NY, 'later').epochMs), '2027-03-14T07:30:00Z', 'a gap is unaffected');
});

test('v2 (T-10): a ±HH:MM fixed-offset zone is valid, labelled and converted arithmetically', () => {
  const { fixedOffsetZone, isValidZone, resolveZone, zoneLabel, civilSpanToInstants, utcToCivil, formatInstant } = v2dates;
  assert.equal(fixedOffsetZone(-300), '-05:00');
  assert.equal(fixedOffsetZone(345), '+05:45');
  assert.equal(fixedOffsetZone(0), '+00:00');
  assert.equal(isValidZone('-05:00'), true);
  assert.equal(resolveZone('+05:45', 'UTC').zone, '+05:45');
  assert.match(zoneLabel(0, '-05:00'), /UTC-05:00/);
  const r = civilSpanToInstants('2027-07-01T09:00', '2027-07-01T10:00', '-05:00');
  assert.equal(formatInstant(r.startMs), '2027-07-01T14:00:00Z', 'no DST: the offset is fixed');
  assert.equal(utcToCivil(r.startMs, '-05:00'), '2027-07-01T09:00');
});

});

describe("oracle", async () => {
/**
 * oracle.test.js — scenario A-69. Differentially test the §4.3 algorithm against native
 * `Temporal` with `disambiguation: 'compatible'`.
 *
 * Two modes:
 *   default        — a fast sweep over the transition neighbourhoods (runs everywhere)
 *   NT_CAL_FULL=1  — spawn the full evidence harness (971k cases, ~70 s)
 *
 * If `Temporal` is absent the Temporal comparison is skipped *with a printed reason* — never
 * silently green. The A-70 pinned fixtures in dates.test.js are what protect us when the oracle
 * cannot run (they share no code with the runtime's tzdb).
 */


const hasTemporal = typeof globalThis.Temporal === 'object' && globalThis.Temporal !== null;

function temporalCompatible(zone, civil) {
  const pd = globalThis.Temporal.PlainDateTime.from(`${civil}:00`);
  return pd.toZonedDateTime(zone, { disambiguation: 'compatible' }).epochMilliseconds;
}

const minToMs = (civil) => Date.parse(`${civil}:00Z`);

function sweep(zone, startCivil, endCivil, stepMin) {
  let checked = 0;
  let gaps = 0;
  let folds = 0;
  const mismatches = [];
  const roundTripFails = [];
  // A Temporal throw must never become a free pass: `checked` counts cases we ATTEMPTED, so a
  // zone name that made Temporal fail every single time would still report mismatches=0. Skips
  // are counted and asserted on instead, because this file's whole job is to not go green quietly.
  const skips = [];
  const stop = minToMs(endCivil);
  for (let n = minToMs(startCivil); n <= stop; n += stepMin * 60000) {
    const civil = new Date(n).toISOString().slice(0, 16);
    const ours = civilToInstant(civil.slice(0, 10), civil.slice(11), zone);
    checked += 1;
    if (ours.disambiguation === 'gap') gaps += 1;
    if (ours.disambiguation === 'fold') folds += 1;
    let theirs;
    try {
      theirs = temporalCompatible(zone, civil);
    } catch (err) {
      if (skips.length < 3) skips.push(`${civil}: ${err.message}`);
      continue;
    }
    if (ours.epochMs !== theirs) mismatches.push({ zone, civil, ours: ours.epochMs, theirs });
    const back = instantToCivil(ours.epochMs, zone);
    if (civilToInstant(back.date, back.time, zone).epochMs !== ours.epochMs) roundTripFails.push({ zone, civil });
  }
  return { checked, gaps, folds, mismatches, roundTripFails, skips };
}

test('A-69 (fast): no mismatch against Temporal across DST neighbourhoods in both hemispheres', (t) => {
  if (!hasTemporal) {
    t.diagnostic('SKIPPED: native Temporal is not present in this runtime; the A-70 pinned fixtures cover this instead.');
    return;
  }
  // Transition neighbourhoods: US spring/fall, Lord Howe 30-minute DST (Oct), Apia's skipped day.
  const zones = ['America/New_York', 'Australia/Lord_Howe', 'Pacific/Chatham', 'Pacific/Apia', 'Europe/Dublin'];
  const ranges = [
    ['2027-03-13T00:00', '2027-03-15T00:00'],
    ['2027-11-06T00:00', '2027-11-08T00:00'],
    ['2027-10-02T00:00', '2027-10-04T00:00'],
    ['2027-04-03T00:00', '2027-04-05T00:00'],
    ['2011-12-29T00:00', '2012-01-01T00:00'],
  ];
  let checked = 0;
  let gaps = 0;
  let folds = 0;
  for (const zone of zones) {
    for (const [a, b] of ranges) {
      const r = sweep(zone, a, b, 15);
      checked += r.checked;
      gaps += r.gaps;
      folds += r.folds;
      assert.deepEqual(r.skips, [], `Temporal refused to compare in ${zone} ${a}..${b}`);
      assert.deepEqual(r.mismatches, [], `instant mismatch in ${zone} ${a}..${b}`);
      assert.deepEqual(r.roundTripFails, [], `round-trip failure in ${zone} ${a}..${b}`);
    }
  }
  t.diagnostic(`A-69 fast sweep: checked=${checked} gap=${gaps} fold=${folds} mismatches=0`);
  assert.ok(checked > 1000);
  assert.ok(gaps > 0, 'the sweep must actually exercise a gap');
  assert.ok(folds > 0, 'the sweep must actually exercise a fold');
});

test('A-69 (full evidence harness): runs only when NT_CAL_FULL=1', (t) => {
  if (process.env.NT_CAL_FULL !== '1') {
    t.diagnostic('SKIPPED: set NT_CAL_FULL=1 to run the 971k-case evidence sweep (~70 s).');
    return;
  }
  const result = spawnSync(process.execPath, [join(REPO, 'docs', 'evidence', 'zone-disambiguation-probe.mjs')], {
    encoding: 'utf8',
    timeout: 600_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const summary = result.stdout.split('\n')[0];
  assert.match(summary, /instantMismatch=0/);
  assert.match(summary, /roundTripFail=0/);
  t.diagnostic(summary);
});

});

describe("multizone", async () => {
/**
 * multizone.test.js — the v2 storage model's multi-zone acceptance rows (docs/timezone-migration-plan.md
 * §11.1, proposed A-81…A-95). Timed items are stored as UTC instants plus their own IANA zone; a
 * repeating timed item keeps its local time across DST in that zone; date-only values float; and
 * changing how the calendar is DISPLAYED never moves an instant.
 *
 * A-96 (the regenerated A-31 document) lives in mutate.test.js; A-97 is a real-browser row.
 */


globalThis.document = fakeDocument;
const { createCalendar } = await import('../../src/calloy/index.js');

const NY = 'America/New_York';
const LA = 'America/Los_Angeles';

/** A normalized v2 document in calendar zone `tz` holding `events`/`tasks` (already stored v2 shapes). */
function docIn(tz, { events = [], tasks = [], ...settings } = {}) {
  return normalize(docWith({ settings: { timezone: tz, firstDayOfWeek: 1, ...settings }, events, tasks }), [], { zone: 'UTC' });
}

/** [key, displayed date, displayed time] for every occurrence of `id` in the range, on a `deviceZone` device. */
function shown(doc, range, id, deviceZone = 'UTC') {
  return buildModel(doc, range, { zone: deviceZone, deviceZone, zoneDisplay: doc.settings.zoneDisplay }).occurrences
    .filter((o) => o.itemId === id)
    .map((o) => [o.key, o.start.date, o.start.time]);
}

const mounted = [];
test.afterEach(() => {
  for (const cal of mounted.splice(0)) {
    try { cal.destroy(); } catch { /* already destroyed */ }
  }
});
function mount(options) {
  const host = fakeDocument.createElement('div');
  host.clientWidth = 1200;
  const commits = [];
  const cal = createCalendar(host, { onCommit: (p) => commits.push(p.doc), ...options });
  mounted.push(cal);
  return { host, cal, commits };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// --- display changes never move an instant -----------------------------------------------------

test('A-81: changing the calendar zone NY → LA is display-only — only settings.timezone changes; 09:00 EST shows at 06:00', async () => {
  const data = docIn(NY, { events: [timedEvent({ id: 'e', title: 'Lecture', start: '2027-01-12T09:00', end: '2027-01-12T10:00' })] });
  const { cal, commits } = mount({ data, zone: NY, date: '2027-01-12' });
  const before = JSON.parse(cal.getData());
  cal.setSetting('timezone', LA);
  await tick();
  assert.equal(commits.length, 1);
  const after = JSON.parse(commits[0]);
  assert.equal(after.settings.timezone, LA);
  const strip = (d) => ({ ...d, updatedAt: undefined, settings: { ...d.settings, timezone: undefined } });
  assert.deepEqual(strip(after), strip(before), 'no item, instant or zone was touched (I-1)');
  const occ = cal.getOccurrences({ start: '2027-01-12', endExclusive: '2027-01-13' }).find((o) => o.itemId === 'e');
  assert.deepEqual([occ.start.date, occ.start.time], ['2027-01-12', '06:00']);
});

test('A-82: changing a one-off\'s zone NY → LA keeps its local fields; it is stored at the LA instant and shows at 12:00 in NY', () => {
  const doc = docIn(NY, { events: [timedEvent({ id: 'e', title: 'Call', start: '2027-01-12T09:00', end: '2027-01-12T10:00' })] });
  const draft = draftFromItem(doc.events[0], { zone: NY });
  assert.deepEqual([draft.start, draft.zone], ['2027-01-12T09:00', NY]);
  const r = applyDraft(doc, { ...draft, zone: LA }, { zone: NY });
  assert.deepEqual(r.errors, []);
  const e = r.doc.events[0];
  assert.deepEqual([e.start, e.end, e.zone], ['2027-01-12T17:00:00Z', '2027-01-12T18:00:00Z', LA], 'O-4: the form fields are LA wall-clock');
  assert.equal(draftFromItem(e, { zone: NY }).start, '2027-01-12T09:00', 'the form still shows 09:00');
  assert.deepEqual(shown(r.doc, { start: '2027-01-12', endExclusive: '2027-01-13' }, 'e'), [['e@2027-01-12T09:00', '2027-01-12', '12:00']]);
});

// --- repeating items keep local time in their OWN zone ---------------------------------------

test('A-83: a NY Tue/Thu 09:00 series in an LA calendar shows at 06:00 across both 2027 transitions', () => {
  const doc = docIn(LA, { events: [timedEvent({ id: 's', title: 'Seminar', start: '2027-01-05T09:00', end: '2027-01-05T10:00',
    recurrence: { freq: 'weekly', byDay: ['TU', 'TH'], until: '2027-12-31' } })] });
  for (const range of [{ start: '2027-03-08', endExclusive: '2027-03-22' }, { start: '2027-11-01', endExclusive: '2027-11-15' }]) {
    const rows = shown(doc, range, 's');
    assert.equal(rows.length, 4, `${range.start}: four occurrences`);
    assert.ok(rows.every(([key, , time]) => key.endsWith('T09:00') && time === '06:00'), `${range.start}: ${JSON.stringify(rows)}`);
  }
});

test('A-84: a Tokyo Tue 09:00 series in a NY calendar is Mon 19:00 before 2027-03-14 and Mon 20:00 after; keys stay T09:00', () => {
  const doc = docIn(NY, { events: [timedEvent({ id: 'tk', title: 'Tokyo sync', start: '2027-03-02T09:00', end: '2027-03-02T10:00', zone: 'Asia/Tokyo',
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-03-31' } })] });
  assert.deepEqual(shown(doc, { start: '2027-03-01', endExclusive: '2027-03-22' }, 'tk'), [
    ['tk@2027-03-02T09:00', '2027-03-01', '19:00'],
    ['tk@2027-03-09T09:00', '2027-03-08', '19:00'],
    ['tk@2027-03-16T09:00', '2027-03-15', '20:00'],
  ]);
});

test('A-85: a London daily 09:00 series in a NY calendar: 04:00 → 05:00 on 03-14 → 04:00 on 03-28', () => {
  const doc = docIn(NY, { events: [timedEvent({ id: 'ld', title: 'Standup', start: '2027-03-01T09:00', end: '2027-03-01T09:15', zone: 'Europe/London',
    recurrence: { freq: 'daily', until: '2027-04-05' } })] });
  const rows = new Map(shown(doc, { start: '2027-03-12', endExclusive: '2027-03-30' }, 'ld').map(([, date, time]) => [date, time]));
  assert.equal(rows.get('2027-03-13'), '04:00');
  assert.equal(rows.get('2027-03-14'), '05:00');
  assert.equal(rows.get('2027-03-27'), '05:00');
  assert.equal(rows.get('2027-03-28'), '04:00');
});

test('A-86: a Kiritimati 03-01 08:00 event in a Pago Pago calendar shows on 02-28 at 07:00 in February — no edge loss', () => {
  const doc = docIn('Pacific/Pago_Pago', { events: [timedEvent({ id: 'k', title: 'Edge', start: '2027-03-01T08:00', end: '2027-03-01T09:00', zone: 'Pacific/Kiritimati' })] });
  // February 2027 Mon-first: 02-01 … 02-28, so the event's own civil date (03-01) is outside the range.
  assert.deepEqual(shown(doc, { start: '2027-02-01', endExclusive: '2027-03-01' }, 'k'), [['k@2027-03-01T08:00', '2027-02-28', '07:00']]);
  assert.deepEqual(shown(doc, { start: '2027-03-01', endExclusive: '2027-04-05' }, 'k'), [], 'and March does not show it at all');
});

// --- tasks ----------------------------------------------------------------------------------

test('A-87: a timed task due 21:00 NY shows at 18:00 in an LA display; the form keeps 21:00; a date-only task stays put', () => {
  const tasks = [
    timedTask({ id: 'tt', title: 'Submit', dueDate: '2027-02-18', dueTime: '21:00' }),
    timedTask({ id: 'td', title: 'Read', dueDate: '2027-02-18' }),
  ];
  const range = { start: '2027-02-15', endExclusive: '2027-02-22' };
  for (const [label, doc, device] of [
    ['calendar zone LA', docIn(LA, { tasks }), 'UTC'],
    ['device mode on an LA device', docIn(NY, { tasks, zoneDisplay: 'device' }), LA],
  ]) {
    assert.deepEqual(shown(doc, range, 'tt', device), [['tt@2027-02-18', '2027-02-18', '18:00']], label);
    assert.deepEqual(shown(doc, range, 'td', device).map(([, date]) => date), ['2027-02-18'], `${label}: O-2, date-only floats`);
  }
  const draft = draftFromItem(tasks[0], { zone: LA });
  assert.deepEqual([draft.dueDate, draft.dueTime, draft.zone], ['2027-02-18', '21:00', NY], 'the form edits the item zone');
});

test('A-88: a weekly Thu 21:00 NY task in a Tokyo display is Friday 11:00/10:00; checking it records its Thursday key', async () => {
  const task = timedTask({ id: 'q', title: 'Quiz', dueDate: '2027-03-04', dueTime: '21:00', recurrence: { freq: 'weekly', byDay: ['TH'], until: '2027-03-25' } });
  const doc = docIn(NY, { tasks: [task], zoneDisplay: 'device', defaultView: 'agenda' });
  assert.deepEqual(shown(doc, { start: '2027-03-01', endExclusive: '2027-03-22' }, 'q', 'Asia/Tokyo'), [
    ['q@2027-03-04', '2027-03-05', '11:00'],
    ['q@2027-03-11', '2027-03-12', '11:00'],
    ['q@2027-03-18', '2027-03-19', '10:00'],
  ], 'still 21:00 NY on its Thursday, before and after 03-14');

  // Through the UI: the Friday row's checkbox records the Thursday completion key.
  const { host, cal, commits } = mount({ data: doc, zone: 'Asia/Tokyo', date: '2027-03-12' });
  const row = findAll(host, 'ntcal-agenda-row').find((r) => r.dataset.occKey === 'q@2027-03-11');
  assert.ok(row, 'the Thursday occurrence renders as a row');
  const check = findAll(row, 'ntcal-agenda-check')[0];
  check.checked = true;
  check.dispatchEvent({ type: 'change', target: check });
  await tick();
  assert.equal(commits.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(commits[0]).tasks[0].completions), ['2027-03-11'], 'keyed by the NY date');
  assert.deepEqual(Object.keys(JSON.parse(cal.getData()).tasks[0].completions), ['2027-03-11']);

  // The pure layer takes the key date the same way.
  const done = toggleTaskDone(doc, 'q', '2027-03-18', { now: Date.parse('2027-03-19T01:00:00Z') });
  assert.deepEqual(Object.keys(done.tasks[0].completions), ['2027-03-18']);
});

// --- loading and the invariants that keep instants still -------------------------------------

test('A-89: a series whose stored start disagrees with its anchor renders from the anchor, with a notice and zero onCommit', async () => {
  const stale = {
    ...timedEvent({ id: 's', title: 'Stale', start: '2027-02-02T09:00', end: '2027-02-02T10:00', recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-03-30' } }),
    start: '2027-02-02T15:00:00Z', end: '2027-02-02T16:00:00Z', // a hand edit: 10:00 EST
  };
  const { cal, commits } = mount({ data: docWith({ events: [stale] }), zone: NY, date: '2027-02-02' });
  await tick();
  assert.equal(commits.length, 0, 'loading never commits (I-4)');
  assert.ok(cal.getIssues().some((i) => i.code === 'stale_series_instants' && i.level === 'notice'));
  const occ = cal.getOccurrences({ start: '2027-02-02', endExclusive: '2027-02-03' }).find((o) => o.itemId === 's');
  assert.equal(occ.start.time, '09:00', 'rendered from the anchor');

  cal.setSetting('hideCompleted', true);
  await tick();
  assert.equal(commits.length, 1);
  assert.equal(JSON.parse(commits[0]).events[0].start, '2027-02-02T14:00:00Z', 'the next commit writes the recomputed value');
});

test('A-90: a title-only edit keeps an instant at the second 01:30 byte-identical — on a one-off and on an override (I-5)', () => {
  const second = '2027-11-07T06:30:00Z'; // 01:30 EST, the second pass through the fold
  const oneOff = { id: 'f', title: 'Fold', start: second, end: '2027-11-07T07:30:00Z', zone: NY, allDay: false };
  const series = timedEvent({ id: 's', title: 'Night', start: '2027-11-01T01:00', end: '2027-11-01T01:15', recurrence: { freq: 'daily', until: '2027-11-10' } });
  series.overrides = { '2027-11-07T01:00': { start: second, end: '2027-11-07T06:45:00Z' } };
  const doc = docIn(NY, { events: [oneOff, series] });

  const a = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), title: 'Renamed' }, { zone: NY });
  assert.deepEqual(a.errors, []);
  assert.deepEqual([a.doc.events[0].start, a.doc.events[0].end], [second, '2027-11-07T07:30:00Z'], 'the one-off did not jump to the first 01:30');

  const item = doc.events[1];
  const draft = draftFromItem(item, { zone: NY, civilStart: '2027-11-07T01:00', overrides: item.overrides['2027-11-07T01:00'] });
  const b = saveOccurrence(doc, 's', '2027-11-07T01:00', { ...draft, title: 'Renamed' }, { zone: NY });
  const patch = b.events[1].overrides['2027-11-07T01:00'];
  // A customized schedule is stored whole (§7.4, so `allDay: false` rides along); what I-5 pins is the instants.
  assert.deepEqual([patch.title, patch.start, patch.end], ['Renamed', second, '2027-11-07T06:45:00Z']);
});

test('A-91: changing a series\' zone re-walls its overrides to the same local time; keys and exdates are byte-identical', () => {
  const series = timedEvent({ id: 's', title: 'Lab', start: '2027-01-12T09:00', end: '2027-01-12T10:00',
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27' },
    overrides: {
      '2027-01-19T09:00': { start: '2027-01-19T11:00', end: '2027-01-19T12:00' },
      '2027-03-16T09:00': { title: 'Moved', start: '2027-03-16T14:00', end: '2027-03-16T15:00' },
    },
    exdates: ['2027-02-02T09:00'] });
  const doc = docIn(NY, { events: [series] });
  const r = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), zone: LA }, { zone: NY });
  assert.deepEqual(r.errors, []);
  assert.equal(r.rewalled, 2, 'the count the status line reports (T-6)');
  const e = r.doc.events[0];
  assert.deepEqual(e.recurrence.localStart, '2027-01-12T09:00', 'the base keeps its local time');
  assert.deepEqual(Object.keys(e.overrides), ['2027-01-19T09:00', '2027-03-16T09:00'], 'keys unchanged');
  assert.deepEqual(e.exdates, ['2027-02-02T09:00'], 'skips unchanged');
  assert.equal(e.overrides['2027-01-19T09:00'].start, instantOf('2027-01-19T11:00', LA));
  assert.equal(e.overrides['2027-03-16T09:00'].start, instantOf('2027-03-16T14:00', LA));
  assert.equal(e.overrides['2027-03-16T09:00'].title, 'Moved');
});

// Regression (pantera review): T-6 re-walled each override bound on its own with moveInstant. An
// override whose local time does not exist in the new zone came out INVERTED (start after end), the
// next normalize() dropped the whole customization, and the status line still said it "kept its
// local time"; a second-pass fold value silently became the first pass.
test('T-6: a zone change that lands an override in a DST gap moves it forward as one span and says so', () => {
  const series = timedEvent({ id: 's', title: 'Night', zone: 'Europe/London', start: '2027-03-07T01:00', end: '2027-03-07T01:30',
    recurrence: { freq: 'weekly', byDay: ['SU'], until: '2027-04-25' },
    overrides: {
      '2027-03-14T01:00': { start: '2027-03-14T02:30', end: '2027-03-14T03:00' }, // 02:30 does not exist in NY that night
      '2027-03-21T01:00': { title: 'Late', start: '2027-03-21T02:30', end: '2027-03-21T03:00' },
    } });
  const doc = docIn(NY, { events: [series] });
  const r = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), zone: NY }, { zone: NY });
  assert.deepEqual(r.errors, []);
  const o = r.doc.events[0].overrides;
  assert.deepEqual(o['2027-03-14T01:00'], { start: '2027-03-14T07:30:00Z', end: '2027-03-14T08:00:00Z' },
    '03:30–04:00 EDT: forward by the gap, the 30 minutes kept');
  assert.deepEqual([o['2027-03-21T01:00'].start, o['2027-03-21T01:00'].end], [instantOf('2027-03-21T02:30', NY), instantOf('2027-03-21T03:00', NY)]);
  assert.equal(r.rewalled, 1, 'only the override that really kept its local time is counted as kept');
  assert.deepEqual(r.warnings.map((w) => w.message), [
    '2:30 AM on Mar 14 does not exist in America/New_York, so the customized occurrence there now runs 3:30 AM – 4:00 AM.',
  ]);
  const issues = [];
  const committed = normalize(r.doc, issues, { zone: 'UTC' });
  assert.deepEqual(issues.filter((i) => i.level === 'repaired'), [], 'nothing for the next commit to drop');
  assert.deepEqual(committed.events[0].overrides, o);
});

test('T-6 / I-5: an override at the second 01:30 of a fall-back night stays the second pass in the new zone', () => {
  const series = timedEvent({ id: 's', title: 'Night', start: '2027-11-01T01:00', end: '2027-11-01T01:15', recurrence: { freq: 'daily', until: '2027-11-10' } });
  series.overrides = { '2027-11-07T01:00': { start: '2027-11-07T06:30:00Z', end: '2027-11-07T06:45:00Z' } }; // 01:30 EST, second pass
  const doc = docIn(NY, { events: [series] });
  const r = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), zone: 'America/Chicago' }, { zone: NY });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.doc.events[0].overrides['2027-11-07T01:00'], { start: '2027-11-07T07:30:00Z', end: '2027-11-07T07:45:00Z' },
    '01:30–01:45 CST — the second pass, not 06:30Z (01:30 CDT)');
  assert.deepEqual([r.rewalled, r.warnings], [1, []]);
});

test('A-40: a base-time move that carries an override into a same-zone gap keeps its span and says so', () => {
  const series = timedEvent({ id: 's', title: 'Night', start: '2027-03-07T01:00', end: '2027-03-07T01:30',
    recurrence: { freq: 'weekly', byDay: ['SU'], until: '2027-04-25' },
    overrides: { '2027-03-14T01:00': { start: '2027-03-14T01:30', end: '2027-03-14T02:00' } } }); // the end is 03:00 EDT
  const doc = docIn(NY, { events: [series] });
  const r = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), start: '2027-03-07T02:00', end: '2027-03-07T02:30' }, { zone: NY });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.doc.events[0].overrides, { '2027-03-14T02:00': { start: '2027-03-14T07:30:00Z', end: '2027-03-14T08:00:00Z' } },
    '01:30 + 60 = 02:30, which does not exist: 03:30–04:00 EDT');
  assert.equal(r.moved, 1);
  assert.match(r.warnings.map((w) => w.message).join(' '), /^2:30 AM on Mar 14 does not exist in America\/New_York/);
});

test('A-92: base 09:00 → 10:00 on a NY series shifts an EDT override key by +60 civil minutes and its instant by one local hour', () => {
  const series = timedEvent({ id: 's', title: 'Lab', start: '2027-03-02T09:00', end: '2027-03-02T10:00',
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27' },
    overrides: { '2027-03-16T09:00': { start: '2027-03-16T14:00', end: '2027-03-16T15:00' } } });
  const doc = docIn(NY, { events: [series] });
  const r = applyDraft(doc, { ...draftFromItem(doc.events[0], { zone: NY }), start: '2027-03-02T10:00', end: '2027-03-02T11:00' }, { zone: NY });
  assert.deepEqual(r.errors, []);
  const e = r.doc.events[0];
  assert.deepEqual(Object.keys(e.overrides), ['2027-03-16T10:00']);
  assert.deepEqual(e.overrides['2027-03-16T10:00'], { start: '2027-03-16T19:00:00Z', end: '2027-03-16T20:00:00Z' }, '15:00–16:00 EDT');
  assert.equal(e.start, '2027-03-02T15:00:00Z', 'the base instant follows its new anchor (EST)');
});

test('A-93: v1 and v2 are UNSUPPORTED_VERSION; a civil timed start is INVALID_DOCUMENT; a missing zone is repaired', () => {
  assert.throws(() => normalize(docWith({ version: 1 })), (e) => e.code === 'UNSUPPORTED_VERSION');
  assert.throws(() => normalize(docWith({ version: 2 })), (e) => e.code === 'UNSUPPORTED_VERSION');
  assert.throws(() => normalize(docWith({ events: [{ id: 'e', title: 'x', start: '2027-02-01T09:00', end: '2027-02-01T10:00:00Z', zone: NY, allDay: false }] })),
    (e) => e.code === 'INVALID_DOCUMENT');
  const issues = [];
  const doc = normalize(docWith({ events: [{ id: 'e', title: 'x', start: '2027-02-01T14:00:00Z', end: '2027-02-01T15:00:00Z', allDay: false }] }), issues, { zone: 'UTC' });
  assert.equal(doc.events[0].zone, NY);
  assert.deepEqual(issues.map((i) => i.level), ['repaired']);
});

test('A-94: a London 01:30 on 2027-03-28 is refused inline in a NY calendar, and the message names London', () => {
  const draft = { kind: 'event', title: 'Gap', allDay: false, zone: 'Europe/London', start: '2027-03-28T01:30', end: '2027-03-28T02:30', recurrence: null };
  const { errors } = validateDraft(draft, { zone: NY });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'start');
  assert.match(errors[0].message, /Europe\/London/);
  assert.equal(validateDraft({ ...draft, zone: NY }, { zone: NY }).errors.length, 0, 'the same wall-clock exists in New York');
});

test('A-95: an unknown item zone — exact one-off, fixed-offset series, a schedule change needs a zone, nothing moves to the calendar zone', () => {
  const oneOff = { id: 'u', title: 'One', start: '2027-01-12T14:00:00Z', end: '2027-01-12T15:00:00Z', zone: 'Mars/Olympus', allDay: false };
  const series = { id: 's', title: 'Many', start: '2027-01-12T14:00:00Z', end: '2027-01-12T15:00:00Z', zone: 'Mars/Olympus', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27', localStart: '2027-01-12T09:00', localEnd: '2027-01-12T10:00' } };
  const issues = [];
  const doc = normalize(docWith({ settings: { timezone: 'Asia/Tokyo' }, events: [oneOff, series] }), issues, { zone: 'UTC' });
  assert.deepEqual(issues.map((i) => [i.code, i.itemId]), [['tz_unknown', 'u'], ['tz_unknown', 's']]);

  const model = (range) => buildModel(doc, range, { zone: 'UTC' }).occurrences;
  const [u] = model({ start: '2027-01-12', endExclusive: '2027-01-13' }).filter((o) => o.itemId === 'u');
  assert.equal(u.startMs, Date.parse('2027-01-12T14:00:00Z'), 'the one-off renders at its exact instant');
  // The series has no rules to follow, so it keeps the offset its stored instant implies (09:00 local = 14:00Z → UTC−05:00).
  const later = model({ start: '2027-03-16', endExclusive: '2027-03-17' }).find((o) => o.itemId === 's');
  assert.equal(later.startMs, Date.parse('2027-03-16T14:00:00Z'), 'a fixed offset, not New York or Tokyo rules');
  assert.ok(later.notices.includes('tz_unknown'));

  const draft = draftFromItem(doc.events[0], { zone: 'Asia/Tokyo' });
  const moved = applyDraft(doc, { ...draft, start: shift(draft.start, 60), end: shift(draft.end, 60) }, { zone: 'Asia/Tokyo' });
  assert.deepEqual(moved.errors.map((e) => e.field), ['zone'], 'a schedule change must pick a zone first');
  assert.equal(moved.doc, doc, 'nothing was applied');

  const renamed = applyDraft(doc, { ...draft, title: 'Renamed' }, { zone: 'Asia/Tokyo' });
  assert.deepEqual(renamed.errors, []);
  const e = renamed.doc.events[0];
  assert.deepEqual([e.title, e.start, e.end, e.zone], ['Renamed', oneOff.start, oneOff.end, 'Mars/Olympus'], 'nothing moved into the calendar zone');

  const picked = applyDraft(doc, { ...draft, zone: NY }, { zone: 'Asia/Tokyo' });
  assert.deepEqual(picked.errors, []);
  assert.equal(picked.doc.events[0].zone, NY, 'picking a zone makes it editable again');
});

// Regression (pantera review): the "This occurrence" path let saveOccurrence's INVALID_ZONE throw
// reach sheetAction, which turned it into a field-less error AND a host onError — while the
// "All occurrences" path (A-95) reports the same refusal on the `zone` field with no onError.
test('A-95 / T-10: a changed time on ONE occurrence of an unknown-zone series is a `zone` field error, not an onError', async () => {
  const series = { id: 's', title: 'Many', start: '2027-01-12T14:00:00Z', end: '2027-01-12T15:00:00Z', zone: 'Mars/Olympus', allDay: false,
    recurrence: { freq: 'weekly', byDay: ['TU'], until: '2027-04-27', localStart: '2027-01-12T09:00', localEnd: '2027-01-12T10:00' } };
  const errors = [];
  const { host, commits } = mount({ data: docWith({ events: [series] }), zone: NY, date: '2027-01-19', onError: (e) => errors.push(e.code) });
  const cal = mounted[mounted.length - 1];
  cal.openSheet({ kind: 'occurrence', key: 's@2027-01-19T09:00' });
  const scope = findAll(host, 'ntcal-radio').find((r) => (r.getAttribute('name') ?? '').includes('ntcal-sheet-scope') && r.checked);
  assert.equal(scope?.getAttribute('value'), 'occurrence', 'the sheet opened on this occurrence');
  const startTime = findAll(host, 'ntcal-input').find((n) => n.getAttribute('aria-label') === 'Start time');
  startTime.value = '10:00';
  startTime.dispatchEvent({ type: 'change' });
  findAll(host, 'ntcal-sheet-save')[0].click();
  await tick();
  const shownErrors = findAll(host, 'ntcal-error').map((n) => [n.dataset.field, n.textContent]);
  assert.deepEqual(shownErrors, [['zone', 'Choose a time zone.']], 'on the zone field, as the series path reports it');
  assert.deepEqual(errors, [], 'a validation outcome, not a host error');
  assert.equal(commits.length, 0);
});

/** `YYYY-MM-DDTHH:MM` + minutes (no zone involved). */
function shift(civil, minutes) {
  const d = new Date(Date.parse(`${civil}:00Z`) + minutes * 60000);
  return d.toISOString().slice(0, 16);
}

test('T-13: a converted occurrence\'s accessible label also states its time in the item zone; a same-zone one does not', () => {
  const data = docIn(NY, { events: [
    timedEvent({ id: 'tk', title: 'Tokyo sync', start: '2027-03-02T09:00', end: '2027-03-02T10:00', zone: 'Asia/Tokyo' }),
    timedEvent({ id: 'ny', title: 'Lecture', start: '2027-03-01T09:00', end: '2027-03-01T10:00' }),
  ] });
  const label = (host, cls, id) => findAll(host, cls).find((n) => n.dataset.itemId === id)?.getAttribute('aria-label');

  const week = mount({ data, zone: NY, date: '2027-03-01', view: 'week' });
  assert.match(label(week.host, 'ntcal-event', 'tk'), /7:00.*, 9:00 AM Tuesday in Asia\/Tokyo/, 'Mon 19:00 NY is Tue 09:00 Tokyo');
  assert.doesNotMatch(label(week.host, 'ntcal-event', 'ny'), / in America\/New_York/, 'nothing to add for a same-zone item');

  const month = mount({ data, zone: NY, date: '2027-03-01', view: 'month' });
  assert.match(label(month.host, 'ntcal-chip', 'tk'), /, 9:00 AM Tuesday in Asia\/Tokyo$/);

  const agenda = mount({ data, zone: NY, date: '2027-03-01', view: 'agenda', agendaFilter: 'all' });
  const row = findAll(agenda.host, 'ntcal-agenda-row').find((n) => n.dataset.itemId === 'tk');
  assert.match(findAll(row, 'ntcal-agenda-title')[0].getAttribute('aria-label'), /, 9:00 AM Tuesday in Asia\/Tokyo$/,
    'the row\'s title button carries its label');
});

});
