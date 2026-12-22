/** rule.js: checkRule, compileRule and ruleSignature, tested in isolation (no document, no DOM). */
import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import { checkRule, compileRule, ruleSignature, MAX_RULE_INTEGER } from '../../src/calloy/rule.js';
import { dayOrdinal, civilDateFromOrdinal } from '../../src/calloy/dates.js';

const ord = (date) => dayOrdinal(date);
const day = (o) => civilDateFromOrdinal(o);
const TOKENS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const NY = 'America/New_York';

const timed = (date, time = '09:00') => ({ date, time });
const dateOnly = (date) => ({ date, time: null });
const codes = (result) => result.problems.map((p) => p.code);
const fatalCodes = (result) => result.problems.filter((p) => p.fatal).map((p) => p.code);

/** Every generated day, in order, for the first `n` occurrences (from the compiled rule). */
function compiledDays(rule, anchor, n, zone = null) {
  return Array.from({ length: n }, (_, i) => day(compileRule({ ...rule, count: i + 1 }, anchor, zone).lastOrd));
}

/**
 * Independent oracle: walk the calendar one day at a time, the way RFC 5545 reads. Weeks are
 * counted by crossing the week-start day, not by any closed form. The anchor is always first.
 * Yields generated day ordinals until `limitDays` days past the anchor.
 */
function* oracle({ freq, interval = 1, byDay, wkst = 'MO' }, anchorDate, limitDays) {
  const base = ord(anchorDate);
  let weekday = new Date(base * 86400000).getUTCDay();
  const days = freq === 'weekly' ? (byDay ?? [TOKENS[weekday]]) : byDay;
  const wkstIdx = TOKENS.indexOf(wkst);
  yield base;
  let week = 0;
  for (let step = 1; step <= limitDays; step++) {
    weekday = (weekday + 1) % 7;
    if (weekday === wkstIdx) week += 1;
    const pick = !days || days.includes(TOKENS[weekday]);
    const hit = freq === 'daily' ? step % interval === 0 && pick : week % interval === 0 && pick;
    if (hit) yield base + step;
  }
}

function firstN(rule, anchorDate, n, limitDays) {
  const out = [];
  for (const o of oracle(rule, anchorDate, limitDays)) {
    out.push(o);
    if (out.length === n) break;
  }
  return out;
}

/** All 127 non-empty weekday subsets, as canonical token lists. */
const SUBSETS = Array.from({ length: 127 }, (_, i) => TOKENS.filter((_, d) => (i + 1) & (1 << d)));
/** 2027-01-03 is a Sunday: index d gives an anchor on weekday d. */
const ANCHOR_BY_WEEKDAY = Array.from({ length: 7 }, (_, d) => day(ord('2027-01-03') + d));

describe('checkRule', () => {
  test('no rule means no repeats', () => {
    assert.deepEqual(checkRule(null, timed('2027-01-06')), { rule: null, problems: [] });
    assert.deepEqual(checkRule(undefined, dateOnly('2027-01-06')), { rule: null, problems: [] });
  });

  test('canonical form: default interval, sorted weekdays, MO week start omitted, key order fixed', () => {
    const raw = { until: '2027-03-31', wkst: 'MO', byDay: ['FR', 'MO', 'WE', 'MO', 'SU'], freq: 'weekly' };
    const before = structuredClone(raw);
    const { rule, problems } = checkRule(raw, timed('2027-01-06'));
    assert.equal(JSON.stringify(rule), '{"freq":"weekly","interval":1,"byDay":["MO","WE","FR","SU"],"until":"2027-03-31"}');
    assert.deepEqual(problems, []);
    assert.deepEqual(raw, before, 'the input is never changed');
  });

  test('wkst other than MO is kept, for daily and weekly rules', () => {
    assert.equal(checkRule({ freq: 'weekly', interval: 2, wkst: 'SU' }, timed('2027-01-06')).rule.wkst, 'SU');
    assert.equal(checkRule({ freq: 'daily', wkst: 'TH' }, timed('2027-01-06')).rule.wkst, 'TH');
    for (const w of TOKENS) assert.equal(fatalCodes(checkRule({ freq: 'weekly', wkst: w }, timed('2027-01-06'))).length, 0);
  });

  test('weekly without byDay picks the anchor weekday; daily without byDay stays plain', () => {
    assert.deepEqual(checkRule({ freq: 'weekly' }, timed('2027-01-06')).rule, { freq: 'weekly', interval: 1, byDay: ['WE'] });
    assert.deepEqual(checkRule({ freq: 'daily', interval: 3 }, timed('2027-01-06')).rule, { freq: 'daily', interval: 3 });
    assert.deepEqual(checkRule({ freq: 'daily', byDay: ['TU', 'MO'] }, timed('2027-01-05')).rule.byDay, ['MO', 'TU']);
  });

  test('until is kept exactly: dates, and instants down to the second', () => {
    for (const until of ['2027-03-31', '2027-03-31T23:59:59Z', '2027-03-31T14:00:30Z', '2027-04-01T03:59:59Z']) {
      assert.equal(checkRule({ freq: 'daily', until }, timed('2027-01-06')).rule.until, until);
    }
  });

  test('count and interval keep their full range, with no clamping', () => {
    const { rule } = checkRule({ freq: 'daily', interval: MAX_RULE_INTEGER, count: MAX_RULE_INTEGER }, timed('2027-01-06'));
    assert.equal(rule.interval, 2147483647);
    assert.equal(rule.count, 2147483647);
    for (const v of [0, -1, MAX_RULE_INTEGER + 1]) {
      assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', interval: v }, timed('2027-01-06'))), ['out_of_range']);
      assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', count: v }, timed('2027-01-06'))), ['out_of_range']);
    }
  });

  test('bad types and values are fatal, and a fatal problem means no rule', () => {
    const a = timed('2027-01-06');
    const cases = [
      [[], 'invalid_type', null],
      ['daily', 'invalid_type', null],
      [{}, 'missing', 'freq'],
      [{ freq: 1 }, 'invalid_type', 'freq'],
      [{ freq: 'DAILY' }, 'invalid_value', 'freq'],
      [{ freq: 'fortnightly' }, 'invalid_value', 'freq'],
      [{ freq: 'daily', interval: '2' }, 'invalid_type', 'interval'],
      [{ freq: 'daily', interval: 1.5 }, 'invalid_value', 'interval'],
      [{ freq: 'daily', interval: Number.NaN }, 'invalid_value', 'interval'],
      [{ freq: 'daily', interval: null }, 'invalid_type', 'interval'],
      [{ freq: 'daily', count: '3' }, 'invalid_type', 'count'],
      [{ freq: 'daily', count: 2.5 }, 'invalid_value', 'count'],
      [{ freq: 'weekly', byDay: 'MO' }, 'invalid_type', 'byDay'],
      [{ freq: 'weekly', byDay: [] }, 'invalid_value', 'byDay'],
      [{ freq: 'weekly', byDay: ['MO', 'XX'] }, 'invalid_value', 'byDay'],
      [{ freq: 'weekly', byDay: ['mo'] }, 'invalid_value', 'byDay'],
      [{ freq: 'weekly', byDay: [1] }, 'invalid_type', 'byDay'],
      [{ freq: 'weekly', wkst: 'mo' }, 'invalid_value', 'wkst'],
      [{ freq: 'weekly', wkst: 0 }, 'invalid_type', 'wkst'],
      [{ freq: 'daily', until: null }, 'invalid_type', 'until'],
      [{ freq: 'daily', until: '2027-02-30' }, 'invalid_value', 'until'],
      [{ freq: 'daily', until: '2027-03-31T14:00' }, 'invalid_value', 'until'],
      [{ freq: 'daily', until: '2027-03-31T14:00:00+01:00' }, 'invalid_value', 'until'],
      [{ freq: 'daily', until: '20270331T140000Z' }, 'invalid_value', 'until'],
    ];
    for (const [raw, code, field] of cases) {
      const result = checkRule(raw, a);
      assert.equal(result.rule, null, JSON.stringify(raw));
      assert.deepEqual(result.problems.map((p) => [p.code, p.field, p.fatal]), [[code, field, true]], JSON.stringify(raw));
      assert.equal(typeof result.problems[0].message, 'string');
    }
  });

  test('unknown keys and planned-but-unbuilt parts are refused by name', () => {
    const a = timed('2027-01-06');
    for (const key of ['daysOfWeek', 'localStart', 'localEnd', 'localDue', 'byday', 'foo']) {
      assert.deepEqual(checkRule({ freq: 'daily', [key]: 1 }, a).problems.map((p) => [p.code, p.field]), [['unknown_key', key]]);
    }
    for (const key of ['bySetPos', 'byYearDay', 'byWeekNo', 'byHour']) {
      assert.deepEqual(checkRule({ freq: 'daily', [key]: [1] }, a).problems.map((p) => [p.code, p.field]), [['unsupported', key]]);
    }
    for (const freq of ['hourly', 'minutely']) {
      assert.deepEqual(fatalCodes(checkRule({ freq }, a)), ['unsupported']);
    }
    for (const token of ['1MO', '-1FR', '+2TU']) {
      assert.deepEqual(fatalCodes(checkRule({ freq: 'weekly', byDay: ['MO', token] }, a)), ['unsupported']);
    }
  });

  test('a part set to undefined counts as absent', () => {
    const { rule, problems } = checkRule({ freq: 'daily', count: undefined, until: undefined, extra: undefined }, timed('2027-01-06'));
    assert.deepEqual(rule, { freq: 'daily', interval: 1 });
    assert.deepEqual(problems, []);
  });

  test('every problem is reported, not just the first', () => {
    const result = checkRule({ freq: 'hourly', interval: 0, wkst: 'XX', count: 3, until: '2027-03-01', foo: 1 }, timed('2027-01-06'));
    assert.equal(result.rule, null);
    assert.deepEqual(codes(result).sort(), ['count_and_until', 'invalid_value', 'out_of_range', 'unknown_key', 'unsupported']);
  });

  test('count and until together are refused', () => {
    assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', count: 3, until: '2027-03-01' }, timed('2027-01-06'))), ['count_and_until']);
  });

  test('a date-only series refuses an instant end and takes a date', () => {
    const a = dateOnly('2027-01-06');
    assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', until: '2027-03-01T12:00:00Z' }, a)), ['until_instant_untimed']);
    assert.equal(checkRule({ freq: 'daily', until: '2027-03-01' }, a).rule.until, '2027-03-01');
    // A timed series takes either.
    assert.equal(checkRule({ freq: 'daily', until: '2027-03-01' }, timed('2027-01-06')).rule.until, '2027-03-01');
  });

  test('an end before the anchor is refused; an end on the anchor is a single occurrence', () => {
    assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', until: '2027-01-05' }, dateOnly('2027-01-06'))), ['until_before_start']);
    assert.deepEqual(checkRule({ freq: 'daily', until: '2027-01-06' }, dateOnly('2027-01-06')).problems, []);
  });

  test('an instant cutoff is refused early only when it is before the anchor in every zone', () => {
    const a = timed('2027-01-05', '08:00');
    // UTC says the 4th, but in Tokyo this is 08:00 on the 5th: a zone decides, so keep it.
    assert.deepEqual(checkRule({ freq: 'daily', until: '2027-01-04T23:00:00Z' }, a).problems, []);
    assert.deepEqual(checkRule({ freq: 'daily', until: '2027-01-04T00:00:00Z' }, a).problems, []);
    // Two UTC days earlier is before the anchor anywhere.
    assert.deepEqual(fatalCodes(checkRule({ freq: 'daily', until: '2027-01-03T23:59:59Z' }, a)), ['until_before_start']);
  });

  test('an anchor the rule does not pick is a notice, not an error', () => {
    const weekly = checkRule({ freq: 'weekly', byDay: ['MO'] }, timed('2027-01-06'));
    assert.deepEqual(weekly.rule.byDay, ['MO']);
    assert.deepEqual(weekly.problems.map((p) => [p.code, p.field, p.fatal]), [['anchor_mismatch', 'byDay', false]]);
    assert.match(weekly.problems[0].message, /Wednesday/);
    const daily = checkRule({ freq: 'daily', byDay: ['MO', 'TU'] }, timed('2027-01-03'));
    assert.deepEqual(codes(daily), ['anchor_mismatch']);
    assert.deepEqual(checkRule({ freq: 'weekly', byDay: ['WE', 'MO'] }, timed('2027-01-06')).problems, []);
  });

  test('a daily rule whose interval never lands on a picked weekday says so', () => {
    // Every 7th day from a Monday is always a Monday: Tuesday never comes up.
    const result = checkRule({ freq: 'daily', interval: 7, byDay: ['TU'] }, timed('2027-01-04'));
    assert.ok(result.rule);
    assert.deepEqual(codes(result), ['anchor_mismatch', 'no_repeats']);
    assert.deepEqual(codes(checkRule({ freq: 'daily', interval: 14, byDay: ['MO'] }, timed('2027-01-04'))), []);
    assert.deepEqual(codes(checkRule({ freq: 'daily', interval: 2, byDay: ['TU'] }, timed('2027-01-04'))), ['anchor_mismatch']);
  });

  test('a malformed anchor is a caller bug and throws', () => {
    for (const anchor of [null, {}, { date: '2027-02-30', time: null }, { date: '2027-01-06', time: '9:00' }, { date: '2027-01-06' }]) {
      assert.throws(() => checkRule({ freq: 'daily' }, anchor), (e) => e.code === 'INVALID_DATE');
    }
  });
});

describe('compileRule', () => {
  test('refuses rules checkRule refuses, and refuses no rule at all', () => {
    assert.throws(() => compileRule({ freq: 'daily', count: 2, until: '2027-02-01' }, timed('2027-01-06')),
      (e) => e.code === 'INVALID_DOCUMENT' && e.details.problems[0].code === 'count_and_until');
    assert.throws(() => compileRule(null, timed('2027-01-06')), (e) => e.code === 'INVALID_DOCUMENT');
  });

  test('accepts a raw rule and exposes its canonical form', () => {
    const c = compileRule({ freq: 'weekly', byDay: ['FR', 'MO', 'FR'] }, timed('2027-01-06'));
    assert.deepEqual(c.rule, { freq: 'weekly', interval: 1, byDay: ['MO', 'FR'] });
    assert.ok(Object.isFrozen(c));
  });

  test('daily: open, count, and date end', () => {
    const a = dateOnly('2027-01-06');
    const open = compileRule({ freq: 'daily', interval: 3 }, a);
    assert.equal(open.baseOrd, ord('2027-01-06'));
    assert.equal(open.lastOrd, null);
    assert.ok(open.matches(ord('2027-01-09')));
    assert.ok(!open.matches(ord('2027-01-08')));
    assert.ok(!open.matches(ord('2027-01-03')), 'nothing before the anchor');
    assert.ok(open.inTerm('9999-12-31'));
    assert.ok(!open.inTerm('2027-01-05'));
    assert.equal(day(compileRule({ freq: 'daily', interval: 3, count: 4 }, a).lastOrd), '2027-01-15');
    assert.equal(day(compileRule({ freq: 'daily', interval: 3, until: '2027-01-14' }, a).lastOrd), '2027-01-12');
    assert.equal(day(compileRule({ freq: 'daily', interval: 3, until: '2027-01-15' }, a).lastOrd), '2027-01-15');
  });

  test('weekly: weekdays come out in calendar order from the anchor', () => {
    const a = timed('2027-01-06'); // Wednesday
    const rule = { freq: 'weekly', byDay: ['FR', 'WE', 'MO'] };
    assert.deepEqual(compiledDays(rule, a, 5), ['2027-01-06', '2027-01-08', '2027-01-11', '2027-01-13', '2027-01-15']);
    const until = compileRule({ ...rule, until: '2027-01-12' }, a);
    assert.equal(day(until.lastOrd), '2027-01-11');
    assert.ok(until.inTerm('2027-01-11T09:00'));
    assert.ok(!until.inTerm('2027-01-13T09:00'));
  });

  test('weekly WKST: the RFC 5545 example gives different days for MO and SU', () => {
    // RFC 5545 §3.3.10: DTSTART 1997-08-05 (Tue), FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU.
    const a = timed('1997-08-05');
    const rule = { freq: 'weekly', interval: 2, byDay: ['TU', 'SU'] };
    assert.deepEqual(compiledDays(rule, a, 4), ['1997-08-05', '1997-08-10', '1997-08-19', '1997-08-24']);
    assert.deepEqual(compiledDays({ ...rule, wkst: 'SU' }, a, 4), ['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31']);
  });

  test('an anchor the rule does not pick is occurrence 1 and counts toward COUNT', () => {
    // Weekly on Mondays, anchored on a Wednesday: Wed, then the next two Mondays.
    const weekly = compileRule({ freq: 'weekly', byDay: ['MO'], count: 3 }, timed('2027-01-06'));
    assert.ok(weekly.matches(weekly.baseOrd));
    assert.ok(!weekly.matches(ord('2027-01-13')), 'later Wednesdays are not generated');
    assert.equal(day(weekly.lastOrd), '2027-01-18');
    // Daily on Mon/Tue anchored on a Sunday.
    assert.deepEqual(compiledDays({ freq: 'daily', byDay: ['MO', 'TU'] }, dateOnly('2027-01-03'), 4),
      ['2027-01-03', '2027-01-04', '2027-01-05', '2027-01-11']);
  });

  test('daily BYDAY with INTERVAL follows the weekday cycle of the interval', () => {
    // Every 2nd day from a Monday walks Mon, Wed, Fri, Sun, Tue, Thu, Sat, Mon…: Monday every 14 days.
    assert.deepEqual(compiledDays({ freq: 'daily', interval: 2, byDay: ['MO'] }, dateOnly('2027-01-04'), 3),
      ['2027-01-04', '2027-01-18', '2027-02-01']);
    assert.deepEqual(compiledDays({ freq: 'daily', interval: 2, byDay: ['MO', 'TU'] }, dateOnly('2027-01-04'), 4),
      ['2027-01-04', '2027-01-12', '2027-01-18', '2027-01-26']);
    // Every 14th day keeps the anchor's weekday.
    assert.deepEqual(compiledDays({ freq: 'daily', interval: 14, byDay: ['MO'] }, dateOnly('2027-01-04'), 3),
      ['2027-01-04', '2027-01-18', '2027-02-01']);
  });

  test('a daily BYDAY rule with no later matches keeps only the anchor, for any end', () => {
    const a = dateOnly('2027-01-04'); // Monday; every 7th day is a Monday, never a Tuesday
    const rule = { freq: 'daily', interval: 7, byDay: ['TU'] };
    assert.equal(compileRule({ ...rule, count: 5 }, a).lastOrd, ord('2027-01-04'));
    assert.equal(compileRule({ ...rule, until: '2030-01-01' }, a).lastOrd, ord('2027-01-04'));
    const open = compileRule(rule, a);
    assert.equal(open.lastOrd, null);
    for (let o = open.baseOrd + 1; o < open.baseOrd + 400; o++) assert.ok(!open.matches(o));
  });

  test('COUNT ranks generated starts; skipping some never stretches the series', () => {
    // compileRule takes no exdates or overrides at all. A consumer that hides skips keeps the end.
    const rule = { freq: 'weekly', byDay: ['MO', 'TH'], count: 6 };
    const a = timed('2027-01-04');
    const c = compileRule(rule, a);
    const generated = firstN(rule, '2027-01-04', 6, 100);
    assert.equal(c.lastOrd, generated[5]);
    const skips = new Set([generated[1], generated[4]]);
    const visible = [];
    for (let o = c.baseOrd; o <= c.baseOrd + 100; o++) {
      if (c.matches(o) && c.inTerm(day(o)) && !skips.has(o)) visible.push(o);
    }
    assert.deepEqual(visible, generated.filter((o) => !skips.has(o)));
  });

  test('ancient anchors: closed-form ends, no walk from the anchor', () => {
    const a = dateOnly('1901-01-01'); // Tuesday
    const rule = { freq: 'weekly', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], count: 2_000_000 };
    const expected = firstN(rule, '1901-01-01', 2_000_000, 3_000_000);
    assert.equal(expected.length, 2_000_000);
    assert.equal(compileRule(rule, a).lastOrd, expected.at(-1));
    // An end date eight millennia out, and matches() near it, are both direct answers.
    const far = compileRule({ freq: 'daily', interval: 3, until: '9999-12-31' }, a);
    assert.equal((far.lastOrd - ord('1901-01-01')) % 3, 0);
    assert.ok(ord('9999-12-31') - far.lastOrd < 3);
    assert.ok(far.matches(far.lastOrd));
    assert.equal(compileRule({ freq: 'weekly', byDay: ['SU'], until: '9999-12-31' }, a).lastOrd, ord('9999-12-26'));
  });

  test('counts that run past 9999-12-31 compile to Infinity, never to a bogus date', () => {
    const a = dateOnly('1970-01-01');
    for (const rule of [
      { freq: 'daily', count: MAX_RULE_INTEGER },
      { freq: 'daily', interval: MAX_RULE_INTEGER, count: 2 },
      { freq: 'daily', interval: 3, byDay: ['MO', 'FR'], count: MAX_RULE_INTEGER },
      { freq: 'weekly', count: MAX_RULE_INTEGER },
      { freq: 'weekly', interval: MAX_RULE_INTEGER, byDay: ['TH', 'FR'], count: 3 },
    ]) {
      const c = compileRule(rule, a);
      assert.equal(c.lastOrd, Infinity, JSON.stringify(rule));
      assert.ok(c.inTerm('9999-12-31'));
    }
    // The same huge interval is fine while it stays in range: only the anchor and its own week.
    const c = compileRule({ freq: 'weekly', interval: MAX_RULE_INTEGER, byDay: ['TH', 'FR'], count: 2 }, a);
    assert.equal(day(c.lastOrd), '1970-01-02');
    assert.ok(!c.matches(ord('1970-01-08')));
    // The last representable day still counts.
    const edge = compileRule({ freq: 'daily', count: ord('9999-12-31') - ord('1970-01-01') + 1 }, a);
    assert.equal(day(edge.lastOrd), '9999-12-31');
    assert.equal(compileRule({ freq: 'daily', count: ord('9999-12-31') - ord('1970-01-01') + 2 }, a).lastOrd, Infinity);
  });

  test('weekly week-0 starts beyond 9999-12-31 compile to Infinity, like the later weeks', () => {
    const a = dateOnly('9999-12-30'); // Thursday; the week starting Sunday 12-26 ends past the year.
    // Count 1 is the anchor itself, always a real day.
    const one = compileRule({ freq: 'weekly', wkst: 'SU', byDay: ['TH', 'SA'], count: 1 }, a);
    assert.equal(one.lastOrd, one.baseOrd);
    // Count 2 lands on the week-0 Saturday, 10000-01-01: no civil day can name it.
    const two = compileRule({ freq: 'weekly', wkst: 'SU', byDay: ['TH', 'SA'], count: 2 }, a);
    assert.equal(two.lastOrd, Infinity);
    assert.ok(two.inTerm('9999-12-31'));
    assert.ok(!two.inTerm('10000-01-01'), 'an out-of-range five-digit date is never accepted');
    assert.equal(ruleSignature({ freq: 'weekly', wkst: 'SU', byDay: ['TH', 'SA'], count: 2 }, a),
      'freq=weekly;interval=1;byDay=TH,SA;end=count:2');
    // Friday's next start is in year 10000 with either Monday or Sunday weeks.
    for (const wkst of ['MO', 'SU']) {
      const friday = { freq: 'weekly', wkst, byDay: ['SA', 'SU'], count: 2 };
      assert.equal(compileRule(friday, dateOnly('9999-12-31')).lastOrd, Infinity);
      assert.equal(ruleSignature(friday, dateOnly('9999-12-31')),
        'freq=weekly;interval=1;byDay=SA,SU;end=count:2');
    }
    // A week-0 last start exactly on 9999-12-31 stays a real, formattable day.
    const edge = compileRule({ freq: 'weekly', byDay: ['TH', 'FR'], count: 2 }, a);
    assert.equal(edge.lastOrd, ord('9999-12-31'));
    assert.equal(ruleSignature({ freq: 'weekly', byDay: ['TH', 'FR'], count: 2 }, a),
      'freq=weekly;interval=1;byDay=TH,FR;end=9999-12-31');
    // One count later reaches past week 0, where the period clamp already gives Infinity.
    assert.equal(compileRule({ freq: 'weekly', wkst: 'SU', byDay: ['TH', 'SA'], count: 3 }, a).lastOrd, Infinity);
  });

  test('brute force: weekly COUNT and date ends match a day-by-day walk', () => {
    const counts = [1, 2, 3, 4, 5, 7, 8, 13, 30];
    let checked = 0;
    for (let interval = 1; interval <= 4; interval++) {
      for (const wkst of TOKENS) {
        for (const anchorDate of ANCHOR_BY_WEEKDAY) {
          for (const byDay of SUBSETS) {
            const rule = { freq: 'weekly', interval, byDay, wkst };
            const walk = firstN(rule, anchorDate, 30, 7 * interval * 31);
            const a = dateOnly(anchorDate);
            const where = () => `${JSON.stringify(rule)} from ${anchorDate}`;
            for (const n of counts) {
              const got = compileRule({ ...rule, count: n }, a).lastOrd;
              if (got !== walk[n - 1]) assert.fail(`${where()} count ${n}: ${got} !== ${walk[n - 1]}`);
            }
            const open = compileRule(rule, a);
            const set = new Set(walk);
            for (let o = walk[0] - 2; o <= walk.at(-1); o++) {
              if (open.matches(o) !== set.has(o)) assert.fail(`${where()}: matches(${day(o)}) is wrong`);
            }
            for (const offset of [0, 1, 6, 13, 40]) {
              const untilOrd = walk[0] + offset;
              if (untilOrd > walk.at(-1)) continue; // past the walk, which may hide later starts
              const expected = walk.filter((o) => o <= untilOrd).at(-1);
              const got = compileRule({ ...rule, until: day(untilOrd) }, a).lastOrd;
              if (got !== expected) assert.fail(`${where()} until ${day(untilOrd)}: ${got} !== ${expected}`);
            }
            checked += 1;
          }
        }
      }
    }
    assert.equal(checked, 4 * 7 * 7 * 127);
  });

  test('brute force: daily BYDAY with INTERVAL matches a day-by-day walk', () => {
    const counts = [1, 2, 3, 5, 8, 20];
    let checked = 0;
    for (let interval = 1; interval <= 15; interval++) {
      for (const anchorDate of ANCHOR_BY_WEEKDAY) {
        for (const byDay of [undefined, ...SUBSETS]) {
          const rule = byDay ? { freq: 'daily', interval, byDay } : { freq: 'daily', interval };
          const limit = 7 * interval * 21;
          const walk = firstN(rule, anchorDate, 20, limit);
          const a = dateOnly(anchorDate);
          const where = () => `${JSON.stringify(rule)} from ${anchorDate}`;
          for (const n of counts) {
            // With no later matches the walk stops short; the series is just its anchor then.
            const expected = walk[Math.min(n, walk.length) - 1];
            const got = compileRule({ ...rule, count: n }, a).lastOrd;
            if (got !== expected) assert.fail(`${where()} count ${n}: ${got} !== ${expected}`);
          }
          const open = compileRule(rule, a);
          const set = new Set(walk);
          const end = walk.length === 20 ? walk.at(-1) : walk[0] + limit;
          for (let o = walk[0] - 2; o <= end; o++) {
            if (open.matches(o) !== set.has(o)) assert.fail(`${where()}: matches(${day(o)}) is wrong`);
          }
          for (const offset of [0, 1, 9, 50, 200]) {
            const untilOrd = walk[0] + offset;
            if (untilOrd > end) continue;
            const expected = walk.filter((o) => o <= untilOrd).at(-1);
            const got = compileRule({ ...rule, until: day(untilOrd) }, a).lastOrd;
            if (got !== expected) assert.fail(`${where()} until ${day(untilOrd)}: ${got} !== ${expected}`);
          }
          checked += 1;
        }
      }
    }
    assert.equal(checked, 15 * 7 * 128);
  });
});

describe('compileRule: exact UTC cutoffs', () => {
  test('the cutoff is compared with each start in the item zone, not by UTC date', () => {
    // 20:00 in New York is 01:00 UTC the next day.
    const a = timed('2027-03-01', '20:00');
    const rule = { freq: 'daily' };
    assert.equal(day(compileRule({ ...rule, until: '2027-03-05T01:00:00Z' }, a, NY).lastOrd), '2027-03-04');
    assert.equal(day(compileRule({ ...rule, until: '2027-03-05T00:59:59Z' }, a, NY).lastOrd), '2027-03-03');
    assert.equal(day(compileRule({ ...rule, until: '2027-03-05T00:00:00Z' }, a, NY).lastOrd), '2027-03-03');
  });

  test('a cutoff whose local day is after its UTC day still reaches that local day', () => {
    // 04:00 in Tokyo is 19:00Z the day before. 2027-01-10T20:00Z is already 05:00 on the 11th there.
    const a = timed('2027-01-01', '04:00');
    assert.equal(day(compileRule({ freq: 'daily', until: '2027-01-10T20:00:00Z' }, a, 'Asia/Tokyo').lastOrd), '2027-01-11');
    assert.equal(day(compileRule({ freq: 'daily', until: '2027-01-10T18:59:59Z' }, a, 'Asia/Tokyo').lastOrd), '2027-01-10');
    assert.equal(day(compileRule({ freq: 'daily', until: '2027-01-10T19:00:00Z' }, a, '+09:00').lastOrd), '2027-01-11');
  });

  test('spring gap: a skipped 02:30 resolves forward, as model.js renders it', () => {
    // 2027-03-14 02:30 does not exist in New York; it renders at 03:30 EDT = 07:30Z.
    const a = timed('2027-03-10', '02:30');
    const end = (until) => day(compileRule({ freq: 'daily', until }, a, NY).lastOrd);
    assert.equal(end('2027-03-14T07:30:00Z'), '2027-03-14');
    assert.equal(end('2027-03-14T07:29:59Z'), '2027-03-13');
    // Reading 02:30 as EDT (06:30Z) would wrongly count it before a 07:00Z cutoff.
    assert.equal(end('2027-03-14T07:00:00Z'), '2027-03-13');
  });

  test('fall fold: a repeated 01:30 is the earlier pass, as model.js renders it', () => {
    // 2027-11-07 01:30 happens twice in New York: 05:30Z (EDT) then 06:30Z (EST).
    const a = timed('2027-11-01', '01:30');
    const end = (until) => day(compileRule({ freq: 'daily', until }, a, NY).lastOrd);
    assert.equal(end('2027-11-07T05:30:00Z'), '2027-11-07');
    assert.equal(end('2027-11-07T05:29:59Z'), '2027-11-06');
    assert.equal(end('2027-11-07T06:29:59Z'), '2027-11-07');
  });

  test('weekly series with an instant end lands on the right occurrence', () => {
    const a = timed('2027-03-01', '09:00'); // Monday
    const rule = { freq: 'weekly', byDay: ['MO', 'TH'] };
    // Thursday 2027-03-18 09:00 EDT is 13:00Z.
    assert.equal(day(compileRule({ ...rule, until: '2027-03-18T13:00:00Z' }, a, NY).lastOrd), '2027-03-18');
    assert.equal(day(compileRule({ ...rule, until: '2027-03-18T12:59:59Z' }, a, NY).lastOrd), '2027-03-15');
  });

  test('a cutoff before the first start in this zone is a compile problem; the anchor stays', () => {
    const a = timed('2027-01-05', '08:00');
    const exact = compileRule({ freq: 'daily', until: '2027-01-04T23:00:00Z' }, a, 'Asia/Tokyo');
    assert.deepEqual(exact.problems, []);
    assert.equal(exact.lastOrd, exact.baseOrd);
    const early = compileRule({ freq: 'daily', until: '2027-01-04T22:59:59Z' }, a, 'Asia/Tokyo');
    assert.deepEqual(early.problems.map((p) => [p.code, p.field, p.fatal]), [['until_before_start', 'until', true]]);
    assert.equal(early.lastOrd, early.baseOrd);
    assert.ok(early.inTerm('2027-01-05T08:00'));
    assert.ok(!early.inTerm('2027-01-06T08:00'));
  });

  test('a zone change moves where the cutoff lands but never rewrites it', () => {
    const rule = { freq: 'daily', until: '2027-03-10T15:00:00Z' };
    const before = structuredClone(rule);
    const a = timed('2027-03-01', '09:00');
    assert.equal(day(compileRule(rule, a, NY).lastOrd), '2027-03-10'); // 09:00 EST = 14:00Z
    assert.equal(day(compileRule(rule, a, 'Europe/Berlin').lastOrd), '2027-03-10'); // 08:00Z
    assert.equal(day(compileRule(rule, a, 'America/Los_Angeles').lastOrd), '2027-03-09'); // 17:00Z
    assert.equal(day(compileRule(rule, a, '+05:30').lastOrd), '2027-03-10');
    assert.deepEqual(rule, before);
    assert.equal(compileRule(rule, a, 'America/Los_Angeles').rule.until, '2027-03-10T15:00:00Z');
  });

  test('a moved occurrence belongs by its original generated start, not where it moved', () => {
    const c = compileRule({ freq: 'daily', until: '2027-03-10' }, timed('2027-03-01'));
    // Override key 2027-03-09T09:00 moved to 2027-03-20: the key decides membership.
    assert.ok(c.matches(ord('2027-03-09')) && c.inTerm('2027-03-09T09:00'));
    assert.ok(!c.inTerm('2027-03-20T09:00'));
    // A key past the end is an orphan even if it was moved back inside.
    assert.ok(!c.inTerm('2027-03-11T09:00'));
    assert.ok(!c.inTerm('not a date'));
  });

  test('an instant end needs a real zone', () => {
    assert.throws(() => compileRule({ freq: 'daily', until: '2027-03-10T15:00:00Z' }, timed('2027-03-01'), 'Mars/Olympus'),
      (e) => e.code === 'INVALID_ZONE');
    // Ends that do not read the zone ignore it.
    assert.equal(compileRule({ freq: 'daily', until: '2027-03-10' }, timed('2027-03-01'), null).lastOrd, ord('2027-03-10'));
  });
});

describe('ruleSignature', () => {
  test('no rule signs as none', () => {
    assert.equal(ruleSignature(null, timed('2027-01-06')), 'none');
  });

  test('a date end, an exact instant and a count that stop on the same occurrence sign alike', () => {
    const a = timed('2027-03-01', '09:00');
    const weekly = { freq: 'weekly', byDay: ['MO', 'TH'] };
    const sigs = [
      ruleSignature({ ...weekly, until: '2027-03-18' }, a, NY),
      ruleSignature({ ...weekly, until: '2027-03-18T13:00:00Z' }, a, NY), // exactly the last start
      ruleSignature({ ...weekly, until: '2027-03-19T03:59:59Z' }, a, NY), // 23:59:59 local
      ruleSignature({ ...weekly, until: '2027-03-20' }, a, NY), // no start on Fri/Sat
      ruleSignature({ ...weekly, count: 6 }, a, NY),
    ];
    assert.equal(new Set(sigs).size, 1, sigs.join('\n'));
    assert.equal(sigs[0], 'freq=weekly;interval=1;byDay=MO,TH;end=2027-03-18');
    // One more occurrence, or one fewer, signs differently.
    assert.notEqual(ruleSignature({ ...weekly, count: 7 }, a, NY), sigs[0]);
    assert.notEqual(ruleSignature({ ...weekly, until: '2027-03-18T12:59:59Z' }, a, NY), sigs[0]);
  });

  test('a native date end exported as an instant and imported again is not a new rule', () => {
    const a = timed('2027-03-01', '20:00');
    const native = { freq: 'daily', until: '2027-03-31' };
    const before = structuredClone(native);
    // Two common export shapes: the last start itself, and the end of that local day.
    for (const exported of ['2027-04-01T00:00:00Z', '2027-04-01T03:59:59Z']) {
      const reimported = checkRule({ freq: 'daily', until: exported }, a).rule;
      assert.equal(reimported.until, exported, 'the stored instant keeps its seconds');
      assert.equal(ruleSignature(reimported, a, NY), ruleSignature(native, a, NY));
    }
    assert.deepEqual(native, before);
  });

  test('date-only series sign by their last date', () => {
    const a = dateOnly('2027-01-06');
    assert.equal(ruleSignature({ freq: 'daily', interval: 2, count: 3 }, a), ruleSignature({ freq: 'daily', interval: 2, until: '2027-01-11' }, a));
  });

  test('pattern differences still sign differently', () => {
    const a = timed('2027-01-04'); // Monday
    const sig = (rule) => ruleSignature(rule, a, NY);
    assert.notEqual(sig({ freq: 'daily', count: 5 }), sig({ freq: 'weekly', byDay: TOKENS, count: 5 }));
    assert.notEqual(sig({ freq: 'daily', interval: 2 }), sig({ freq: 'daily', interval: 3 }));
    assert.notEqual(sig({ freq: 'weekly', byDay: ['MO'] }), sig({ freq: 'weekly', byDay: ['MO', 'TU'] }));
    // WKST only matters for weekly rules that skip weeks.
    assert.equal(sig({ freq: 'weekly', byDay: ['MO', 'SU'], wkst: 'SU' }), sig({ freq: 'weekly', byDay: ['MO', 'SU'] }));
    assert.equal(sig({ freq: 'daily', wkst: 'SU' }), sig({ freq: 'daily' }));
    assert.notEqual(sig({ freq: 'weekly', interval: 2, byDay: ['MO', 'SU'], wkst: 'SU' }), sig({ freq: 'weekly', interval: 2, byDay: ['MO', 'SU'] }));
    // A weekly rule with its weekday left out is the same rule as one that names it.
    assert.equal(sig({ freq: 'weekly' }), sig({ freq: 'weekly', byDay: ['MO'] }));
  });

  test('never-ending and beyond-range counts sign differently from each other', () => {
    const a = dateOnly('1970-01-01');
    assert.equal(ruleSignature({ freq: 'daily' }, a), 'freq=daily;interval=1;end=never');
    assert.equal(ruleSignature({ freq: 'daily', count: MAX_RULE_INTEGER }, a), `freq=daily;interval=1;end=count:${MAX_RULE_INTEGER}`);
  });

  test('refuses invalid rules the way compileRule does', () => {
    assert.throws(() => ruleSignature({ freq: 'hourly' }, timed('2027-01-06')), (e) => e.code === 'INVALID_DOCUMENT');
  });

  test('monthly and yearly rules expand, match, count, and sign deterministically', () => {
    const collect = (rule, anchor, maxDays = 4000) => {
      const c = compileRule(rule, anchor);
      const out = [];
      for (let o = c.baseOrd; o <= c.baseOrd + maxDays; o++) {
        if (c.matches(o) && c.inTerm(day(o))) out.push(day(o));
      }
      return out;
    };

    // Monthly by day-of-month: day 31 skips 30-day months and Feb.
    const m31 = compileRule({ freq: 'monthly', byMonthDay: [31], count: 4 }, dateOnly('2027-01-31'));
    assert.deepEqual(collect({ freq: 'monthly', byMonthDay: [31], count: 4 }, dateOnly('2027-01-31'), 400), [
      '2027-01-31', '2027-03-31', '2027-05-31', '2027-07-31',
    ]);
    assert.equal(m31.matches(ord('2027-03-31')), true);
    assert.equal(m31.matches(ord('2027-04-30')), false);

    // Monthly by negative day-of-month: -1 is always the last day of the month.
    assert.deepEqual(collect({ freq: 'monthly', byMonthDay: [-1], count: 4 }, dateOnly('2028-01-31'), 200), [
      '2028-01-31', '2028-02-29', '2028-03-31', '2028-04-30',
    ]);

    // Monthly by nth weekday: 2nd Tuesday and last Friday.
    assert.deepEqual(collect({ freq: 'monthly', byDay: ['2TU'], count: 3 }, dateOnly('2027-01-12'), 200), [
      '2027-01-12', '2027-02-09', '2027-03-09',
    ]);
    assert.deepEqual(collect({ freq: 'monthly', byDay: ['-1FR'], until: '2027-04-30' }, dateOnly('2027-01-29'), 200), [
      '2027-01-29', '2027-02-26', '2027-03-26', '2027-04-30',
    ]);

    // Yearly on Feb 29 skips non-leap years.
    assert.deepEqual(collect({ freq: 'yearly', byMonth: [2], byMonthDay: [29], count: 3 }, dateOnly('2024-02-29'), 3700), [
      '2024-02-29', '2028-02-29', '2032-02-29',
    ]);

    // Yearly Thanksgiving: 4th Thursday of November.
    assert.deepEqual(collect({ freq: 'yearly', byMonth: [11], byDay: ['4TH'], count: 3 }, dateOnly('2027-11-25'), 1200), [
      '2027-11-25', '2028-11-23', '2029-11-22',
    ]);

    // Signature distinguishes monthly/yearly selectors and canonicalizes order.
    const s1 = ruleSignature({ freq: 'monthly', byMonthDay: [15, 1] }, dateOnly('2027-01-01'));
    const s2 = ruleSignature({ freq: 'monthly', byMonthDay: [1, 15] }, dateOnly('2027-01-01'));
    assert.equal(s1, s2);
    assert.notEqual(
      ruleSignature({ freq: 'yearly', byMonth: [11], byDay: ['4TH'] }, dateOnly('2027-11-25')),
      ruleSignature({ freq: 'yearly', byMonth: [11], byDay: ['3TH'] }, dateOnly('2027-11-18')),
    );
  });

  test('yearly BYMONTHDAY without BYMONTH spans all 12 months, and long monthly counts stay fast', () => {
    const collect = (rule, anchor, maxDays) => {
      const c = compileRule(rule, anchor);
      const out = [];
      for (let o = c.baseOrd; o <= c.baseOrd + maxDays; o++) {
        if (c.matches(o) && c.inTerm(day(o))) out.push(day(o));
      }
      return out;
    };
    const checked = checkRule({ freq: 'yearly', byMonthDay: [15], count: 3 }, dateOnly('2027-01-15'));
    assert.equal(checked.rule.byMonth, undefined, 'does not silently narrow to the anchor month');
    assert.deepEqual(collect({ freq: 'yearly', byMonthDay: [15], count: 3 }, dateOnly('2027-01-15'), 120), [
      '2027-01-15', '2027-02-15', '2027-03-15',
    ]);

    // 50 long monthly BYMONTHDAY=31;COUNT=99999 rules must compile quickly via cycle skipping.
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      const c = compileRule({ freq: 'monthly', byMonthDay: [31], count: 99999 }, dateOnly('2027-01-31'));
      assert.equal(c.lastOrd, Infinity, '99999th 31st is past year 9999');
    }
    assert.ok(performance.now() - t0 < 500, '50 long monthly counts compile well under 500ms');

    // Mixed positive/negative byMonthDay (28,-1) splits in leap-year February, so COUNT=200 ends on 2035-08-28.
    const mixed = compileRule({ freq: 'monthly', byMonthDay: [28, -1], count: 200 }, dateOnly('2027-01-28'));
    assert.equal(day(mixed.lastOrd), '2035-08-28');

    // Yearly ordinal BYDAY + BYMONTHDAY with no BYMONTH evaluates 1MO across the full year.
    assert.deepEqual(
      collect({ freq: 'yearly', byDay: ['1MO'], byMonthDay: [1, 2, 3, 4, 5, 6, 7], count: 3 }, dateOnly('2027-01-04'), 900),
      ['2027-01-04', '2028-01-03', '2029-01-01'],
    );
  });
});
