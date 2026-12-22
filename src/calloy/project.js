/**
 * project.js — the one reader of v2 stored times (docs/timezone-migration-plan.md §3, §5.2).
 *
 * A v2 document stores a timed value as a UTC instant plus the item's IANA zone, and a recurring
 * timed item's local schedule as an anchor in its `recurrence`. Everything downstream — expansion
 * (recurrence.js), occurrence records (model.js), drafts (mutate.js) — works on the *projection*:
 * the item's civil values in its own zone, in the shape `recurrence.js` has always read
 * (`start`/`end`, or `dueDate`/`dueTime`). Stored instants that the projection read are carried
 * alongside as *pins*, so a one-off or an override renders at exactly its stored instant — the
 * later 01:30 of a fall-back night included — instead of being re-resolved from civil time.
 *
 * Pure: no DOM. Imports only dates.js, so doc.js may use it without an import cycle.
 */
import {
  isValidInstant,
  isValidCivilDateTime,
  parseInstant,
  utcToCivil,
  naiveCivilMs,
  resolveZone,
  fixedOffsetZone,
} from './dates.js';

/** Recurrence keys that hold a timed series' local anchor (plan T-3). */
export const ANCHOR_KEYS = Object.freeze(['localStart', 'localEnd', 'localDue']);

/** A stored item is a task when it has a `due` field (plan §6.2 discriminator). */
export function isTaskItem(item) {
  return item !== null && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'due');
}

/** An instant-shaped string (any seconds). Floating values are civil dates. */
export function isInstantValue(value) {
  return typeof value === 'string' && isValidInstant(value);
}

/** Does the stored item's own schedule carry an instant (timed event, timed task)? */
function hasTimedBase(item, kind) {
  if (kind === 'task') return isInstantValue(item?.due);
  return item?.allDay !== true;
}

/** Does any stored value of this item — its own schedule or any override bound — need a zone? */
export function needsZone(item, kind) {
  if (hasTimedBase(item, kind)) return true;
  const overrides = item?.overrides;
  if (!overrides || typeof overrides !== 'object') return false;
  for (const patch of Object.values(overrides)) {
    if (!patch || typeof patch !== 'object') continue;
    for (const k of kind === 'task' ? ['due'] : ['start', 'end']) {
      if (isInstantValue(patch[k])) return true;
    }
  }
  return false;
}

/** The anchor civil start of a timed series, or null. */
function anchorStart(item, kind) {
  const r = item?.recurrence;
  if (!r) return null;
  const v = kind === 'task' ? r.localDue : r.localStart;
  return isValidCivilDateTime(v) ? v : null;
}

/** The stored instant that pairs with the anchor start, or null. */
function baseInstant(item, kind) {
  const v = kind === 'task' ? item?.due : item?.start;
  return isInstantValue(v) ? v : null;
}

/**
 * The zone this item's civil values are read and written in (plan §5.3, T-10).
 * @param {object} item stored item
 * @param {'event'|'task'} kind
 * @param {string} fallbackZone usable zone for a missing or unresolvable one (the display zone)
 * @returns {{ zone: string, status: 'ok'|'alias'|'fixed'|'standin'|'none', requested: string|null }}
 *  - `ok`: the stored ID (or this runtime's canonical spelling of it) is used as is;
 *  - `alias`: the stored ID is unknown here but a known alias resolves it;
 *  - `fixed`: unknown ID on a series — the fixed offset its anchor and stored instant imply;
 *  - `standin`: unknown ID on a one-off — instants stay exact, the fallback zone only labels them;
 *  - `none`: the item has no zone (a floating item) — the fallback is used for anything timed.
 */
export function placementZone(item, kind, fallbackZone) {
  const requested = typeof item?.zone === 'string' && item.zone.length > 0 ? item.zone : null;
  if (requested === null) return { zone: fallbackZone, status: 'none', requested };
  const r = resolveZone(requested, null);
  if (r.source === 'stored' || r.source === 'canonical') return { zone: r.zone, status: 'ok', requested };
  if (r.source === 'alias') return { zone: r.zone, status: 'alias', requested };
  const anchor = anchorStart(item, kind);
  const instant = baseInstant(item, kind);
  if (anchor && instant) {
    const offsetMinutes = Math.round((naiveCivilMs(anchor) - parseInstant(instant)) / 60000);
    return { zone: fixedOffsetZone(offsetMinutes), status: 'fixed', requested };
  }
  return { zone: fallbackZone, status: 'standin', requested };
}

/** The recurrence rule without its anchor — the shape drafts and recurrence.js read. */
export function ruleOf(recurrence) {
  if (!recurrence || typeof recurrence !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(recurrence)) if (!ANCHOR_KEYS.includes(k)) out[k] = v;
  return out;
}

/**
 * One stored override patch in civil form, plus the stored instants it was read from.
 * Event bounds that are instants become civil datetimes; date bounds pass through. A task's `due`
 * becomes `dueDate`/`dueTime` (a date `due` means a date-only occurrence: `dueTime: null`).
 * @returns {{ patch: object, pins: { start?: number, end?: number } }}
 */
export function projectPatch(patch, kind, zone) {
  if (!patch || typeof patch !== 'object') return { patch, pins: {} };
  const out = { ...patch };
  const pins = {};
  if (kind === 'task') {
    if ('due' in out) {
      const due = out.due;
      delete out.due;
      if (isInstantValue(due)) {
        const ms = parseInstant(due);
        const civil = utcToCivil(ms, zone);
        out.dueDate = civil.slice(0, 10);
        out.dueTime = civil.slice(11, 16);
        pins.start = ms;
      } else {
        out.dueDate = due;
        out.dueTime = null;
      }
    }
    return { patch: out, pins };
  }
  for (const k of ['start', 'end']) {
    if (isInstantValue(out[k])) {
      const ms = parseInstant(out[k]);
      out[k] = utcToCivil(ms, zone);
      pins[k] = ms;
    }
  }
  return { patch: out, pins };
}

const memo = new WeakMap();

/**
 * The civil projection of a stored item (plan §5.2 step 2). Memoized per item object and fallback
 * zone — normalized documents are never mutated, so an item object's projection cannot go stale.
 *
 * @returns {{
 *   item: object,              // v1-shaped civil item: what recurrence.js and drafts read
 *   zone: string,              // placement zone (usable with dates.js)
 *   zoneStatus: string,        // see placementZone
 *   basePins: { start?: number, end?: number },   // a one-off's stored instants
 *   patchPins: WeakMap<object, { start?: number, end?: number }>,  // per projected override
 * }}
 */
export function projectItem(item, kind, fallbackZone) {
  let byZone = memo.get(item);
  if (byZone && byZone.has(fallbackZone)) return byZone.get(fallbackZone);
  const p = buildProjection(item, kind, fallbackZone);
  if (!byZone) {
    byZone = new Map();
    memo.set(item, byZone);
  }
  byZone.set(fallbackZone, p);
  return p;
}

function buildProjection(item, kind, fallbackZone) {
  const placed = placementZone(item, kind, fallbackZone);
  const zone = placed.zone;
  const civil = { ...item, recurrence: ruleOf(item.recurrence) };
  const basePins = {};
  const anchor = item.recurrence && typeof item.recurrence === 'object' ? item.recurrence : null;
  const isSeries = Boolean(anchor || (Array.isArray(item.rdates) && item.rdates.length > 0));

  if (kind === 'task') {
    delete civil.due;
    const due = item.due;
    if (isInstantValue(due)) {
      const local = anchor && isValidCivilDateTime(anchor.localDue) ? anchor.localDue : null;
      if (local) {
        civil.dueDate = local.slice(0, 10);
        civil.dueTime = local.slice(11, 16);
      } else {
        const ms = parseInstant(due);
        const c = utcToCivil(ms, zone);
        civil.dueDate = c.slice(0, 10);
        civil.dueTime = c.slice(11, 16);
        if (!isSeries) basePins.start = ms;
      }
    } else {
      civil.dueDate = due;
      civil.dueTime = null;
    }
  } else if (item.allDay !== true) {
    const ls = anchor && isValidCivilDateTime(anchor.localStart) ? anchor.localStart : null;
    const le = anchor && isValidCivilDateTime(anchor.localEnd) ? anchor.localEnd : null;
    if (ls && le) {
      civil.start = ls;
      civil.end = le;
    } else {
      for (const k of ['start', 'end']) {
        if (isInstantValue(item[k])) {
          const ms = parseInstant(item[k]);
          civil[k] = utcToCivil(ms, zone);
          if (!isSeries) basePins[k] = ms;
        }
      }
    }
  }

  const patchPins = new WeakMap();
  if (item.overrides && typeof item.overrides === 'object' && !Array.isArray(item.overrides)) {
    const overrides = {};
    for (const [key, patch] of Object.entries(item.overrides)) {
      const projected = projectPatch(patch, kind, zone);
      overrides[key] = projected.patch;
      if (projected.patch && typeof projected.patch === 'object') patchPins.set(projected.patch, projected.pins);
    }
    civil.overrides = overrides;
  }

  return Object.freeze({ item: civil, zone, zoneStatus: placed.status, basePins, patchPins });
}
