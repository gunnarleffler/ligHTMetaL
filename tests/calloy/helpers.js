import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { civilSpanToInstants, civilToInstant, formatInstant, shiftCivil } from '../../src/calloy/dates.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, '..', '..');

export function fixtureText(name) {
  return readFileSync(join(REPO, 'examples', 'calloy', 'fixtures', `${name}.json`), 'utf8');
}

export function fixtureObject(name) {
  return JSON.parse(fixtureText(name));
}

/** A minimal valid v3 document with the given overrides. */
export function docWith(overrides = {}) {
  return {
    format: 'CALloy',
    version: 3,
    uid: 'test-uid-0000-4000-8000-000000000000',
    settings: { timezone: 'America/New_York', firstDayOfWeek: 1 },
    categories: [],
    events: [],
    tasks: [],
    ...overrides,
  };
}

/** Stored instant of a civil `YYYY-MM-DDTHH:MM` in `zone` (fold → earlier, gap → shifted). */
export function instantOf(civil, zone = 'America/New_York') {
  return formatInstant(civilToInstant(civil.slice(0, 10), civil.slice(11, 16), zone).epochMs);
}

/** Map a timed override patch written with LOCAL civil bounds to stored instants in `zone`. */
function storedPatch(patch, zone, kind) {
  // A malformed patch (array, string, null) is passed through so the loader's handling is what a test sees.
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...patch };
  if (kind === 'task') {
    if (out.dueDate !== undefined || out.dueTime !== undefined) {
      const date = out.dueDate;
      const time = out.dueTime;
      delete out.dueDate;
      delete out.dueTime;
      out.due = time ? instantOf(`${date}T${time}`, zone) : date;
    }
    return out;
  }
  const timed = out.allDay !== true;
  if (timed && typeof out.start === 'string' && out.start.length === 16
      && typeof out.end === 'string' && out.end.length === 16) {
    const r = civilSpanToInstants(out.start, out.end, zone);
    out.start = formatInstant(r.startMs);
    out.end = formatInstant(r.endMs);
  } else if (timed) {
    for (const k of ['start', 'end']) {
      if (typeof out[k] === 'string' && out[k].length === 16) out[k] = instantOf(out[k], zone);
    }
  }
  return out;
}

/**
 * A timed v2 event from LOCAL civil values (timezone-migration-plan §10 step 2): `start`/`end` are
 * `YYYY-MM-DDTHH:MM` in `zone`; a series gets its anchor, and timed override bounds written as
 * civil datetimes become instants. Every other field passes through, so literals stay readable.
 */
export function timedEvent({ start, end, zone = 'America/New_York', recurrence = null, overrides, ...rest }) {
  // An omitted end is left to normalize() (start + 60 minutes), exactly like a v1 literal.
  const span = civilSpanToInstants(start, end ?? start, zone);
  const out = {
    ...rest,
    start: formatInstant(span.startMs),
    ...(end === undefined ? {} : { end: formatInstant(span.endMs) }),
    zone,
    allDay: false,
    recurrence: recurrence ? { ...recurrence, localStart: start, localEnd: end ?? shiftCivil(start, 60) } : null,
  };
  if (overrides !== undefined) {
    out.overrides = Object.fromEntries(Object.entries(overrides).map(([k, p]) => [k, storedPatch(p, zone, 'event')]));
  }
  return out;
}

/**
 * A v2 task from LOCAL civil values: `dueDate` plus optional `dueTime` in `zone`. With a time, `due`
 * is the instant (and a series gets `localDue`); without one, `due` is the floating date. Override
 * patches written with `dueDate`/`dueTime` become `due`.
 */
export function timedTask({ dueDate, dueTime = null, zone = 'America/New_York', recurrence = null, overrides, ...rest }) {
  const out = { ...rest };
  if (dueTime) {
    out.due = instantOf(`${dueDate}T${dueTime}`, zone);
    out.zone = zone;
    out.recurrence = recurrence ? { ...recurrence, localDue: `${dueDate}T${dueTime}` } : null;
  } else {
    out.due = dueDate;
    out.recurrence = recurrence;
  }
  if (overrides !== undefined) {
    out.overrides = Object.fromEntries(Object.entries(overrides).map(([k, p]) => [k, storedPatch(p, zone, 'task')]));
  }
  return out;
}

/** An event literal in LOCAL civil form → stored v2: all-day passes through, timed → timedEvent. */
export function localEvent(e) {
  return e.allDay === true ? e : timedEvent(e);
}

/** A task literal in LOCAL civil form (`dueDate`/`dueTime`) → stored v2 (timedTask). */
export function localTask(t) {
  return timedTask(t);
}

/** `docWith`, with `events`/`tasks` written in LOCAL civil form (see localEvent / localTask). */
export function docWithLocal(overrides = {}) {
  const out = { ...overrides };
  if (overrides.events) out.events = overrides.events.map(localEvent);
  if (overrides.tasks) out.tasks = overrides.tasks.map(localTask);
  return docWith(out);
}
