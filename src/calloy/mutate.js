/**
 * mutate.js — pure document mutations and draft validation (spec §6.2, §6.3, §7.5).
 *
 * The sheet and the checkbox handlers build a *draft*; these functions turn it into a NEW document.
 * Nothing here touches the DOM and nothing mutates its input, so every editing rule is testable
 * under `node --test`. `index.js`'s `commit()` runs every result through `normalize()` before it is
 * stored or handed to the host, so the document's invariants stay enforced in one place (doc.js):
 * a value left for normalize to fill — e.g. a new category's `color: null` becoming the neutral
 * key — is canonical by the time anyone sees the text (A-30).
 *
 * Deliberate addition to the §1.2 file layout: the spec lists `sheet.js` and `grid.js` but gives no
 * home for "what a save actually changes". Keeping that here means the sheet is markup plus events,
 * and the rules that matter can be tested without a DOM.
 */
import { CalendarError } from './error.js';
import { LIMITS, OVERRIDE_KEYS, resolveLimit, serialize, checkOverridePatch } from './doc.js';
import {
  isValidCivilDate,
  isValidCivilDateTime,
  civilToInstant,
  civilSpanToInstants,
  instantToCivil,
  utcToCivil,
  parseInstant,
  formatInstant,
  moveSpan,
  resolveZone,
  shiftCivil,
  timeToMinutes,
  addDays,
  dayOrdinal,
} from './dates.js';
import { time as formatTime, timeRange, dateShort, minutesBetween } from './format.js';
import { occurrenceSpan, findOverride } from './recurrence.js';
import { checkRule, compileRule, RULE_KEYS } from './rule.js';
import { projectItem, projectPatch, isTaskItem, isInstantValue, ruleOf, placementZone } from './project.js';

/** Exact validation strings, spec §6.3. A function where the spec interpolates a value. */
export const MESSAGES = Object.freeze({
  titleRequired: 'Title is required.',
  titleTooLong: 'Title must be 200 characters or fewer.',
  endBeforeStart: (start) => `End time must be after ${start}.`,
  endDateBeforeStart: (start) => `End date must be on or after ${start}.`,
  dstGap: (t, d, zone, suggested) => `${t} does not exist on ${d} in ${zone}. Use ${suggested}.`,
  // Not in §6.3's table. The first occurrence is the series start, so an end date before it
  // leaves nothing to repeat. The message names the Until field, like the all-day end-date one.
  recurrenceUntilBeforeStart: (start) => `Until must be on or after ${start}.`,
  weeklyNeedsDay: 'Choose at least one day of the week.',
  categoryNameRequired: 'Category name is required.',
  categoryDuplicate: (name) => `You already have “${name}”.`,
  itemLimit: (max) => `This planner is full (${max} items). Delete something before adding more.`,
  documentLimit: 'This planner is at its size limit. Split it into two notes.',
  // Not in §6.3's table — the sheet needs *something* for a missing date. Flagged in PROJECT_NOTES.
  dateRequired: 'Choose a date.',
  // Not in §6.3's table — SPEC GAP: an "All occurrences" save from a sheet opened on ONE occurrence
  // cannot honestly turn a schedule edit into a series edit in these two cases (see
  // seriesDraftFromOccurrence). Each is refused with the two unambiguous ways forward.
  seriesDateFromOccurrence: 'A new date can’t be applied to all occurrences from here — it would change where the whole series starts. Choose “This occurrence” to move just this one, or edit the series from its first occurrence.',
  seriesTimeFromOverridden: 'This occurrence was changed separately, so its new time can’t be applied to all occurrences. Choose “This occurrence”, or revert this occurrence first.',
  // timezone-migration-plan §6.1, T-10: a new time can only be stored through a zone this runtime
  // knows. Shown on the `zone` field; a title-only edit of such an item is still allowed (I-5).
  zoneRequired: 'Choose a time zone.',
  // Not in §6.3's table — a non-blocking warning: a series' zone change (T-6) or base-time move
  // (A-40) asked a customized occurrence to keep a wall-clock time that does not exist in the
  // target zone. It is moved forward by the gap (the rule generated occurrences follow, A-3) and
  // the user is told where it is now instead of being told it "kept its local time".
  rewallGap: (t, d, zone, now) => `${t} on ${d} does not exist in ${zone}, so the customized occurrence there now ${now}.`,
  // Not in §6.3's table — applyOverride's refusals of a patch normalize() would drop or repair.
  overrideKey: (key) => `“${key}” is not an occurrence of this item.`,
  overrideInvalid: (fields) => `That change to one occurrence was not saved: ${fields} ${fields.includes(' and ') ? 'are' : 'is'} not valid for this item.`,
  overrideNotRepeating: 'Only a repeating item has occurrences to change one by one.',
});

/**
 * The zone a draft's civil values are written through: its own `zone` (the item zone — plan §6.1),
 * else the caller's. Null when the name does not resolve here, so nothing new can be converted.
 */
function writableZone(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  const r = resolveZone(name, null);
  return r.source === 'device' ? null : r.zone;
}

/** Thrown by the draft → stored conversion when it needs a zone this runtime cannot resolve. */
function zoneRequiredError(zone) {
  return new CalendarError('INVALID_ZONE', MESSAGES.zoneRequired, { field: 'zone', zone });
}

export const TITLE_MAX = 200;

/** Seconds-precision ISO instant, the format `isValidInstant` accepts (no milliseconds). */
export function nowIso(now = Date.now()) {
  return new Date(Math.floor(now / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** A collision-free id within this document. Random suffix, not a counter — ids survive reloads. */
export function nextId(prefix, taken = []) {
  const set = new Set(taken);
  for (let i = 0; i < 500; i += 1) {
    const id = `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
    if (!set.has(id)) return id;
  }
  throw new CalendarError('LIMIT_EXCEEDED', 'Could not allocate a unique id.', { prefix });
}

function itemIds(doc) {
  return [...(doc.events ?? []).map((e) => e.id), ...(doc.tasks ?? []).map((t) => t.id)];
}

function listKeyFor(kind) {
  return kind === 'task' ? 'tasks' : 'events';
}

function withItems(doc, kind, list, now) {
  return { ...doc, [listKeyFor(kind)]: list, updatedAt: nowIso(now) };
}

function withCategories(doc, list, now) {
  return { ...doc, categories: list, updatedAt: nowIso(now) };
}

/** Swap one item in place; order and every other item are left exactly as they were. */
function withReplacedItem(doc, kind, id, next, now) {
  const list = doc[listKeyFor(kind)] ?? [];
  return withItems(doc, kind, list.map((x) => (x.id === id ? next : x)), now);
}

function findItem(doc, kind, id) {
  return (doc[listKeyFor(kind)] ?? []).find((x) => x.id === id) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/**
 * Validate a draft without changing anything.
 * @returns {{ errors: Array<{field: string, message: string, suggest?: object}>,
 *            warnings: Array<{field: string, message: string, suggest?: object}> }}
 * `errors` block a save; `warnings` are non-blocking and may carry a one-click fix.
 *
 * The repeat rule is not checked here. Only a series save stores it, and applyDraft checks it
 * there against the series' own first occurrence (checkSeriesRule). An occurrence sheet shows
 * that occurrence's date, which is the wrong anchor for the rule. The term end never blocks a
 * save: the views mark a series that runs past it (plan.js `pastTermItemIds`).
 *
 * `ctx.original` is the draft the form OPENED with (draftFromItem of the stored item, or of the
 * occurrence being edited). §4.4 tells two stories about a wall-clock time that does not exist: a
 * hand-entered one is rejected, a generated one is shifted forward and noted. A time the form
 * opened with and the user left alone (same value, same zone) is the generated kind — the rule's
 * 02:30 on a spring-forward day, rendered at 03:30 with the sheet's "Shifted forward" note — so it
 * is not rejected: rejecting it blocked even a title-only save of that occurrence, and its
 * one-click fix moved the start without the end, cutting the span short. Nothing impossible is
 * stored by letting it through: saveOccurrence writes only what differs from the occurrence, a
 * series keeps its civil anchor, and a converted span goes through the same gap rule rendering
 * uses (civilSpanToInstants).
 */
export function validateDraft(draft, ctx = {}) {
  const errors = [];
  const warnings = [];
  const locale = ctx.locale ?? 'en-US';
  // The form edits the ITEM zone (plan §6.1): gap messages name it, even in another calendar zone.
  // A zone this runtime cannot resolve skips the gap checks — whether the save may proceed is
  // decided where the values are converted (applyDraft, saveOccurrence: MESSAGES.zoneRequired).
  const zoneName = draft.zone || ctx.zone || 'UTC';
  const zone = writableZone(zoneName) ? zoneName : null;
  const original = ctx.original && (ctx.original.zone ?? null) === (draft.zone ?? null) ? ctx.original : null;

  const title = typeof draft.title === 'string' ? draft.title.trim() : '';
  if (!title) errors.push({ field: 'title', message: MESSAGES.titleRequired });
  else if (title.length > TITLE_MAX) errors.push({ field: 'title', message: MESSAGES.titleTooLong });

  const url = typeof draft.url === 'string' ? draft.url.trim() : '';
  if (url && !/^(https?:\/\/|mailto:)/i.test(url)) {
    errors.push({ field: 'url', message: 'URL must start with http://, https://, or mailto:.' });
  }

  if (draft.kind === 'task') {
    if (!isValidCivilDate(draft.dueDate)) errors.push({ field: 'dueDate', message: MESSAGES.dateRequired });
    else validateDueTime(draft, { zone, locale, errors, original });
  } else {
    validateEventTimes(draft, { zone, locale, errors, warnings, original });
  }

  if (!draft.id && ctx.doc) {
    const maxItems = resolveLimit(ctx.maxItems, LIMITS.maxItems);
    const count = (ctx.doc.events ?? []).length + (ctx.doc.tasks ?? []).length;
    if (count >= maxItems) errors.push({ field: null, message: MESSAGES.itemLimit(maxItems) });
  }

  return { errors, warnings };
}

function validateEventTimes(draft, { zone, locale, errors, warnings, original }) {
  if (draft.allDay) {
    if (!isValidCivilDate(draft.start)) errors.push({ field: 'start', message: MESSAGES.dateRequired });
    if (!isValidCivilDate(draft.end)) errors.push({ field: 'end', message: MESSAGES.dateRequired });
    if (isValidCivilDate(draft.start) && isValidCivilDate(draft.end) && draft.end < draft.start) {
      errors.push({ field: 'end', message: MESSAGES.endDateBeforeStart(dateShort(draft.start, locale)) });
    }
    return;
  }

  if (!isValidCivilDateTime(draft.start)) errors.push({ field: 'start', message: MESSAGES.dateRequired });
  if (!isValidCivilDateTime(draft.end)) errors.push({ field: 'end', message: MESSAGES.dateRequired });
  if (isValidCivilDateTime(draft.start) && isValidCivilDateTime(draft.end) && draft.end <= draft.start) {
    errors.push({ field: 'end', message: MESSAGES.endBeforeStart(formatTime(draft.start.slice(11, 16), locale)) });
  }

  // A time that falls in a DST gap does not exist; offer the instant it resolves to (spec §4.3).
  // One the form opened with and the user left alone is a generated time, not a typed one
  // (validateDraft's `ctx.original`, §4.4): it renders shifted forward and is not rejected.
  if (!zone) return;
  const generated = (field) => original && original.allDay !== true && original[field] === draft[field];
  for (const field of ['start', 'end']) {
    const value = draft[field];
    if (!isValidCivilDateTime(value) || generated(field)) continue;
    const gap = gapFor(value, zone);
    if (!gap) continue;
    const label = formatTime(value.slice(11, 16), locale);
    const resolved = `${gap.date}T${gap.time}`;
    const suggested = gap.date === value.slice(0, 10)
      ? formatTime(gap.time, locale)
      : `${dateShort(gap.date, locale)} ${formatTime(gap.time, locale)}`;
    const suggest = { field, value: resolved };
    // A start moved forward by the gap takes the end with it — §4.4's "duration preserved", the
    // same span civilSpanToInstants renders. Moving the start alone shortened the event by the gap
    // length, or left it ending before it began (an immediate second error).
    if (field === 'start' && isValidCivilDateTime(draft.end) && draft.end > value) {
      suggest.also = [{ field: 'end', value: shiftCivil(draft.end, minutesBetween(value, resolved)) }];
    }
    errors.push({
      field,
      message: MESSAGES.dstGap(label, dateShort(value.slice(0, 10), locale), zone, suggested),
      suggest,
    });
  }
}

/**
 * §4.4 "Hand-entered time in a gap … An impossible value is never stored" applies to a task's due
 * time exactly as to an event's start: `02:30` on a spring-forward day is rejected with the time it
 * resolves to. This check lived only in index.js's device-mode series path, so a document-mode
 * save, a create, and a "This occurrence" save all stored the non-existent time. The one-click
 * suggestion fills the Due time input; it is offered only when the resolved instant is on the same
 * date, because the sheet's suggestion writes a single input and a time alone cannot move the date.
 */
function validateDueTime(draft, { zone, locale, errors, original }) {
  const time = draft.dueTime;
  if (!zone || !time || !isValidCivilDateTime(`${draft.dueDate}T${time}`)) return;
  // A due the form opened with and the user left alone was generated, not hand-entered (§4.4;
  // validateDraft's `ctx.original`): it renders shifted forward and is not rejected.
  if (original && original.dueDate === draft.dueDate && original.dueTime === time) return;
  const gap = gapFor(`${draft.dueDate}T${time}`, zone);
  if (!gap) return;
  const sameDay = gap.date === draft.dueDate;
  const suggested = sameDay
    ? formatTime(gap.time, locale)
    : `${dateShort(gap.date, locale)} ${formatTime(gap.time, locale)}`;
  errors.push({
    field: 'dueTime',
    message: MESSAGES.dstGap(formatTime(time.slice(0, 5), locale), dateShort(draft.dueDate, locale), zone, suggested),
    ...(sameDay ? { suggest: { field: 'dueTime', value: gap.time } } : {}),
  });
}

/** The instant a civil time actually resolves to, when it falls in a gap. Null otherwise. */
function gapFor(civilDateTime, zoneName) {
  const zone = writableZone(zoneName);
  const date = civilDateTime.slice(0, 10);
  const time = civilDateTime.slice(11, 16);
  const r = civilToInstant(date, time, zone);
  if (r.disambiguation !== 'gap') return null;
  return instantToCivil(r.epochMs, zone);
}

/**
 * The first occurrence a series save will store, read the way buildItem reads the draft: a key
 * the draft leaves undefined keeps the stored value. `{ date, time }`, with a null time for an
 * all-day event or a date-only task. Null while the schedule is invalid; validateDraft reports that.
 */
function seriesAnchorOf(draft, civil) {
  const val = (key, fallback) => (draft[key] !== undefined ? draft[key] : fallback);
  if (draft.kind === 'task') {
    const date = val('dueDate', civil.dueDate);
    const time = val('dueTime', civil.dueTime ?? null) || null;
    if (!isValidCivilDate(date) || (time && !isValidCivilDateTime(`${date}T${time}`))) return null;
    return { date, time };
  }
  const start = val('start', civil.start);
  if (val('allDay', civil.allDay ?? false)) return isValidCivilDate(start) ? { date: start, time: null } : null;
  return isValidCivilDateTime(start) ? { date: start.slice(0, 10), time: start.slice(11, 16) } : null;
}

/**
 * Check the repeat rule a series save will store. It runs the same checks normalize() runs on
 * commit (rule.js checkRule, then compileRule's problems), so a save that passes here never fails
 * there. The anchor is the series' first occurrence, and the zone is the one the item is placed
 * in. An exact UTC end is checked in that zone.
 *
 * A rule the draft leaves alone is still checked, because a new start can move it past its end.
 * Nothing about the rule is capped or clamped. A rule with no end, a large count or a far end is
 * saved as written, and the term end is only a hint the views show.
 *
 * Problems that don't block (the first day isn't a picked weekday, and so on) become warnings,
 * but only when the rule or its start changed. A title edit stays quiet.
 * @returns {{ errors: Array, warnings: Array, rule: object|null|undefined }} `rule` is the
 *  canonical rule to store; undefined when nothing could be checked yet.
 */
function checkSeriesRule(draft, existing, kind, opts = {}) {
  const fallbackZone = opts.zone ?? 'UTC';
  const locale = opts.locale ?? 'en-US';
  const proj = existing ? projectItem(existing, kind, fallbackZone) : null;
  const civil = proj ? proj.item : {};
  const raw = draft.recurrence !== undefined ? draft.recurrence : civil.recurrence ?? null;
  if (raw === null || raw === undefined) return { errors: [], warnings: [], rule: null };
  const anchor = seriesAnchorOf(draft, civil);
  if (!anchor) return { errors: [], warnings: [], rule: undefined };
  // The draft may carry anchor keys; they are written from the schedule, not checked here.
  const rule = raw && typeof raw === 'object' && !Array.isArray(raw) ? ruleOf(raw) : raw;

  const toError = (p) => {
    const field = p.field && RULE_KEYS.includes(p.field) ? `recurrence.${p.field}` : 'recurrence';
    let message = p.message;
    if (p.field === 'byDay' && Array.isArray(rule.byDay) && rule.byDay.length === 0) message = MESSAGES.weeklyNeedsDay;
    if (p.field === 'until' && rule.until === '') message = MESSAGES.dateRequired;
    if (p.code === 'until_before_start' && isValidCivilDate(rule.until)) {
      message = MESSAGES.recurrenceUntilBeforeStart(dateShort(anchor.date, locale));
    }
    return { field, message };
  };
  const checked = checkRule(rule, anchor);
  const problems = [...checked.problems];
  if (checked.rule && anchor.time !== null) {
    // The zone buildItem writes, resolved as placement resolves it. A name this runtime can't
    // resolve keeps the stored placement while it is still the stored zone.
    const name = (draft.zone !== undefined ? draft.zone : existing?.zone ?? null) || existing?.zone || fallbackZone;
    const zone = writableZone(name) ?? (proj && name === existing.zone ? proj.zone : null);
    try {
      problems.push(...compileRule(checked.rule, anchor, zone).problems);
    } catch (error) {
      // An exact end can't be placed without a zone; buildItem asks for one (zoneRequired).
      if (!(error instanceof CalendarError && error.code === 'INVALID_ZONE')) throw error;
    }
  }

  const errors = problems.filter((p) => p.fatal).map(toError);
  if (errors.length) return { errors, warnings: [], rule: undefined };
  const before = existing ? JSON.stringify([ruleOf(existing.recurrence), seriesAnchorOf({ kind }, civil)]) : null;
  const quiet = before === JSON.stringify([checked.rule, anchor]);
  const warnings = quiet ? [] : problems.map(toError);
  return { errors: [], warnings, rule: checked.rule };
}

/** Validate a category name against the document. Returns an array of error strings. */
export function validateCategory(doc, { name, id } = {}) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return [MESSAGES.categoryNameRequired];
  const taken = (doc.categories ?? []).some(
    (c) => c.id !== id && String(c.name ?? '').trim().toLowerCase() === trimmed.toLowerCase(),
  );
  return taken ? [MESSAGES.categoryDuplicate(trimmed)] : [];
}

/** True when the canonical text would exceed the document size limit (spec §3.5: UTF-8 bytes). */
export function documentTooLarge(doc, maxSerializedBytes = LIMITS.maxSerializedBytes) {
  const limit = resolveLimit(maxSerializedBytes, LIMITS.maxSerializedBytes);
  return new TextEncoder().encode(serialize(doc)).length > limit;
}

// ---------------------------------------------------------------------------------------------
// Drafts -> items
// ---------------------------------------------------------------------------------------------

/**
 * Project an item into the draft the sheet starts from. `overrides` (an occurrence's exception
 * record, in stored form) is layered on top so the sheet shows the values the user can actually
 * see. Passing `overrides` does NOT change what Save writes: the draft's `id`/`recurrence` still
 * point at the series, and the sheet's scope decides whether the save is an override or a series
 * edit.
 *
 * `civilStart` (the generated start of one occurrence of a recurring item) puts the draft's
 * date/time fields on THAT occurrence (§7.4 "Edit one", A-39). Without it they are the series'
 * own `start`/`end`/`dueDate` — its FIRST occurrence — and an edit-one save would write that date
 * into the override and move the occurrence there.
 *
 * Every date and time in the draft is a civil value in `draft.zone`, the item's own zone (plan
 * §6.1) — read from the same projection rendering uses (project.js). `opts.zone` is the zone a
 * draft gets when the item has none (a floating item, or a new one: plan T-7), and the stand-in
 * an item with an unresolvable zone is shown in. `draft.recurrence` is the rule only: the anchor
 * is always written back from the draft's own start (plan §6.2).
 */
const isRepeating = (item) => Boolean(item?.recurrence || (Array.isArray(item?.rdates) && item.rdates.length > 0));

export function draftFromItem(item, opts = {}) {
  const kind = opts.kind ?? (isTaskItem(item) ? 'task' : 'event');
  const fallbackZone = opts.zone ?? 'UTC';
  const p = item ? projectItem(item, kind, fallbackZone) : null;
  const civil = p ? p.item : {};
  const patch = opts.overrides && p ? projectPatch(opts.overrides, kind, p.zone).patch : null;
  const layered = patch ? { ...civil, ...patch } : civil;
  const merged = opts.civilStart && isRepeating(item)
    ? { ...layered, ...occurrenceFields(civil, kind, opts.civilStart, patch) }
    : layered;
  const draft = {
    kind,
    id: item?.id ?? null,
    title: merged.title ?? '',
    description: merged.description ?? '',
    categoryId: merged.categoryId ?? null,
    color: merged.color ?? null,
    recurrence: civil.recurrence ?? null,
    zone: item?.zone ?? opts.zone ?? null,
  };
  if (Array.isArray(item?.rdates) && item.rdates.length > 0) draft.rdates = [...item.rdates];
  if (typeof item?.location === 'string' && item.location) draft.location = item.location;
  if (typeof item?.url === 'string' && item.url) draft.url = item.url;
  if (kind === 'event' && typeof item?.status === 'string' && item.status) draft.status = item.status;
  if (kind === 'event' && typeof item?.transp === 'string' && item.transp) draft.transp = item.transp;
  if (Array.isArray(item?.reminders) && item.reminders.length > 0) draft.reminders = item.reminders.map((r) => ({ minutes: r.minutes }));
  if (item?.ics && typeof item.ics === 'object') draft.ics = item.ics;
  if (kind === 'task') {
    draft.dueDate = merged.dueDate ?? opts.date ?? '';
    draft.dueTime = merged.dueTime ?? null;
    draft.done = merged.done === true;
  } else {
    draft.allDay = merged.allDay === true;
    draft.start = merged.start ?? opts.start ?? '';
    draft.end = merged.end ?? opts.end ?? '';
  }
  return draft;
}

/**
 * The date/time fields of the occurrence generated at `civilStart`, with its override applied, in
 * the draft's shape: an all-day end is inclusive, a task's due time is null when it has none.
 * Read from the same span rendering uses (recurrence.js), so the sheet can never disagree with
 * the grid about where an occurrence is. `item` and `override` are civil projections.
 */
function occurrenceFields(item, kind, civilStart, override) {
  const s = occurrenceSpan(item, kind, civilStart, override ?? {});
  if (kind === 'task') return { dueDate: s.startDate, dueTime: s.allDay ? null : s.startTime };
  if (s.allDay) return { allDay: true, start: s.startDate, end: addDays(s.endDate, -1) };
  return { allDay: false, start: `${s.startDate}T${s.startTime}`, end: `${s.endDate}T${s.endTime}` };
}

/** The draft keys that place an item in time — a schedule edit is one of these changing. */
const SCHEDULE_KEYS = Object.freeze({ event: ['allDay', 'start', 'end'], task: ['dueDate', 'dueTime'] });

const sameValue = (a, b) => (a ?? null) === (b ?? null);

/**
 * The series draft for an "All occurrences" save made from a sheet opened on ONE occurrence
 * (review HIGH-2 and its follow-up). The form shows the clicked occurrence — its own date, and its
 * override if it has one — so its values cannot be copied onto the series wholesale: a copied
 * `start` re-anchored the whole series on the clicked date (every earlier occurrence vanished), and
 * a copied `end` alone stretched every occurrence across weeks. Instead the draft is the BASE item
 * with only the edited fields (`changed`, the sheet's per-key dirty comparison) carried across, and
 * a schedule edit is applied BASE-RELATIVE:
 *
 *  - the time of day (or all-day switch) and the duration are what the user typed — "all
 *    occurrences at 10:00, 45 minutes long";
 *  - the date stays the series' own, moved only by the day difference between what the form showed
 *    and what was saved. With the date field untouched that difference is zero.
 *
 * `draft` is in the item zone's civil values, exactly as the form showed them (plan §6.1: the form
 * edits the item zone, so no display-zone midnight can be crossed); `opts.dateMoved` says whether
 * the user changed the date field, which only the caller can judge. A changed `zone` is carried
 * across like any other edited field.
 *
 * Two edits have no single honest meaning and are refused rather than guessed (`errors`):
 *  - a schedule edit on an occurrence whose own schedule was customized: "make them all 23:00" and
 *    "move them all by as much as I moved this one" disagree, and the existing override would be
 *    shifted again by A-40's carry;
 *  - a new DATE on any occurrence but the first, while the item still repeats: the rule's own days
 *    decide where occurrences fall, so moving the series start does not move them — it only drops
 *    or adds occurrences at the front. On the first occurrence (the form showed the series' own
 *    start) a new date IS a series-start edit and is applied as typed. With Repeats switched off the
 *    item becomes a one-off and an explicit date is unambiguous: it is applied as typed.
 *
 * A typed schedule that is itself invalid (unparseable, end before start) is passed through as typed
 * so validation rejects it with messages that name what the form shows; nothing is stored.
 * @returns {{ draft: object, errors: Array<{field: string, message: string}> }}
 */
export function seriesDraftFromOccurrence(item, civilStart, draft, opts = {}) {
  const kind = isTaskItem(item) ? 'task' : 'event';
  const scheduleKeys = SCHEDULE_KEYS[kind];
  const changed = new Set(opts.changed ?? []);
  // A staged "New category…" resolves to a fresh id in `categoryId`; when the series had no
  // category the form's own `categoryId` (null → null) never counted as changed.
  if (changed.has('newCategory')) changed.add('categoryId');

  const series = draftFromItem(item, { kind, zone: opts.zone });
  for (const key of changed) {
    if (scheduleKeys.includes(key) || key === 'newCategory' || key === 'kind' || key === 'id') continue;
    if (key in draft) series[key] = draft[key];
    else delete series[key];
  }
  if (!scheduleKeys.some((k) => changed.has(k))) return { draft: series, errors: [] };

  // A one-off item opened from a view: the form showed the item itself, nothing to rebase.
  if (!isRepeating(item) || !civilStart) {
    for (const k of scheduleKeys) series[k] = draft[k];
    return { draft: series, errors: [] };
  }

  const dateField = kind === 'task' ? 'dueDate' : 'start';
  const repeats = isRepeating(draft);
  const shown = draftFromItem(item, { kind, civilStart, overrides: findOverride(item, kind, civilStart) ?? null, zone: opts.zone });
  const generated = draftFromItem(item, { kind, civilStart, zone: opts.zone });
  if (repeats && scheduleKeys.some((k) => !sameValue(shown[k], generated[k]))) {
    return { draft: series, errors: [{ field: dateField, message: MESSAGES.seriesTimeFromOverridden }] };
  }
  const first = civilStart === series[dateField];
  if (opts.dateMoved && repeats && !first) {
    return { draft: series, errors: [{ field: dateField, message: MESSAGES.seriesDateFromOccurrence }] };
  }
  if ((opts.dateMoved && !repeats) || !typedScheduleIsValid(kind, draft)) {
    for (const k of scheduleKeys) series[k] = draft[k];
    return { draft: series, errors: [] };
  }

  // Day shift between the shown and saved dates, applied to the series' own date.
  const shownDate = String(shown[dateField] ?? '').slice(0, 10);
  const savedDate = String(draft[dateField]).slice(0, 10);
  const baseDate = String(series[dateField]).slice(0, 10);
  const startDate = addDays(baseDate, dayOrdinal(savedDate) - dayOrdinal(shownDate));
  if (kind === 'task') {
    series.dueDate = startDate;
    series.dueTime = draft.dueTime ?? null;
  } else if (draft.allDay) {
    series.allDay = true;
    series.start = startDate;
    series.end = addDays(startDate, dayOrdinal(draft.end) - dayOrdinal(draft.start));
  } else {
    series.allDay = false;
    series.start = `${startDate}T${draft.start.slice(11, 16)}`;
    series.end = shiftCivil(series.start, minutesBetween(draft.start, draft.end));
  }
  return { draft: series, errors: [] };
}

/** True when the saved schedule is well-formed enough to be re-expressed on the series' date. */
function typedScheduleIsValid(kind, draft) {
  if (kind === 'task') {
    return isValidCivilDate(draft.dueDate)
      && (!draft.dueTime || isValidCivilDateTime(`${draft.dueDate}T${draft.dueTime}`));
  }
  if (draft.allDay) {
    return isValidCivilDate(draft.start) && isValidCivilDate(draft.end) && draft.end >= draft.start;
  }
  return isValidCivilDateTime(draft.start) && isValidCivilDateTime(draft.end) && draft.end > draft.start;
}

/**
 * I-5 (plan §3): a stored instant whose civil value and zone the user did not change is written
 * back unchanged — otherwise re-resolving the later 01:30 of a fall-back night would collapse it to
 * the earlier one. `keep.sameZone` says the draft's zone is the stored one; `keep.zone` is the zone
 * the stored values were projected in. Returns the stored string, or null when it must be
 * recomputed.
 */
function keptInstant(stored, civilValue, keep) {
  if (!keep || !keep.sameZone || !isInstantValue(stored)) return null;
  return utcToCivil(parseInstant(stored), keep.zone) === civilValue ? stored : null;
}

/**
 * A timed civil span → stored instants in `zone` (plan §6.2), keeping unchanged stored bounds
 * byte-identical (I-5). Throws `zoneRequiredError` when a value must be converted through a zone
 * this runtime cannot resolve.
 */
function storeSpan(startCivil, endCivil, zoneName, stored, keep) {
  const keptStart = keptInstant(stored?.start, startCivil, keep);
  const keptEnd = keptInstant(stored?.end, endCivil, keep);
  if (keptStart && keptEnd) return { start: keptStart, end: keptEnd };
  const zone = writableZone(zoneName);
  if (!zone) throw zoneRequiredError(zoneName);
  const span = civilSpanToInstants(startCivil, endCivil, zone);
  const startMs = keptStart ? parseInstant(keptStart) : span.startMs;
  let endMs = keptEnd ? parseInstant(keptEnd) : span.endMs;
  // A kept later-fold start with a newly typed end in the same fold would resolve the end to the
  // EARLIER fold instant, before the start. The typed civil duration is what the user meant.
  if (endMs <= startMs) endMs = startMs + minutesBetween(startCivil, endCivil) * 60000;
  return { start: keptStart ?? formatInstant(startMs), end: keptEnd ?? formatInstant(endMs) };
}

/** A timed civil due → stored instant in `zone`, keeping an unchanged stored one (I-5). */
function storeDue(civilDue, zoneName, storedDue, keep) {
  const kept = keptInstant(storedDue, civilDue, keep);
  if (kept) return kept;
  const zone = writableZone(zoneName);
  if (!zone) throw zoneRequiredError(zoneName);
  return formatInstant(civilToInstant(civilDue.slice(0, 10), civilDue.slice(11, 16), zone).epochMs);
}

/**
 * Build the item a draft describes (plan §6.2). When `existing` is given this is an edit, so
 * unknown fields (§3.4 preservation) and recurrence bookkeeping the sheet never shows are carried
 * across. The draft's civil values are in `draft.zone`; they are stored as:
 *  - timed one-off: UTC instants (unchanged ones kept byte-identical, I-5);
 *  - timed series: the anchor (`recurrence.localStart`/`localEnd` or `localDue`), always written
 *    from the draft, with the top-level instant derived from it;
 *  - floating: civil dates, as before; an existing `zone` is kept (T-9) and none is added.
 * `opts.zone` is the zone for a draft that carries none. Throws CalendarError `INVALID_ZONE`
 * (MESSAGES.zoneRequired) when a changed value would have to go through an unresolvable zone.
 */
export function buildItem(draft, existing = null, opts = {}) {
  const kind = draft.kind === 'task' ? 'task' : 'event';
  const id = existing?.id ?? draft.id ?? nextId(kind === 'task' ? 't' : 'e', opts.taken ?? []);
  const base = { ...(existing ?? {}) };
  const fallbackZone = opts.zone ?? 'UTC';
  const proj = existing ? projectItem(existing, kind, fallbackZone) : null;
  const civil = proj ? proj.item : {};

  // A draft key set to `undefined` means "the sheet did not touch this field": keep the existing
  // value. An explicit `null` means "clear it". Without this, a rename would silently drop the
  // recurrence rule and every exception (§7.4) because the sheet never shows them.
  const pick = (key, fallback) => (draft[key] !== undefined ? draft[key] : fallback);

  const item = {
    ...base,
    id,
    title: String(draft.title ?? '').trim(),
    description: String(draft.description ?? '').trim(),
    categoryId: pick('categoryId', base.categoryId ?? null),
    color: pick('color', base.color ?? null),
  };

  const zone = pick('zone', existing?.zone ?? null) || existing?.zone || fallbackZone;
  const keep = proj ? { sameZone: zone === (existing.zone ?? null), zone: proj.zone } : null;
  const rule = ruleOf(pick('recurrence', civil.recurrence ?? null));
  /** Floating values keep an existing zone (so toggling back restores it) and never gain one. */
  const floatingZone = () => {
    if (existing?.zone !== undefined) item.zone = draft.zone || existing.zone;
    else delete item.zone;
  };

  if (kind === 'task') {
    const dueDate = pick('dueDate', civil.dueDate);
    const dueTime = pick('dueTime', civil.dueTime ?? null);
    if (dueTime) {
      const civilDue = `${dueDate}T${dueTime}`;
      item.zone = zone;
      if (rule) {
        item.recurrence = { ...rule, localDue: civilDue };
        const anchorKept = keep?.sameZone && existing.recurrence?.localDue === civilDue;
        item.due = anchorKept && !writableZone(zone) ? existing.due : storeDue(civilDue, zone, null, null);
      } else {
        item.recurrence = null;
        item.due = storeDue(civilDue, zone, existing?.due, keep);
      }
    } else {
      item.due = dueDate;
      item.recurrence = rule;
      floatingZone();
    }
    item.done = Boolean(pick('done', base.done ?? false));
    if (!item.done) item.doneAt = null;
    else if (!item.doneAt) item.doneAt = nowIso(opts.now);
    item.completions = pick('completions', base.completions ?? {});
    return item;
  }

  item.allDay = Boolean(pick('allDay', civil.allDay ?? false));
  const start = pick('start', civil.start);
  const end = pick('end', civil.end);
  if (item.allDay) {
    item.start = start;
    item.end = end;
    item.recurrence = rule;
    floatingZone();
  } else {
    item.zone = zone;
    if (rule) {
      item.recurrence = { ...rule, localStart: start, localEnd: end };
      const r = existing?.recurrence;
      const anchorKept = keep?.sameZone && r?.localStart === start && r?.localEnd === end;
      const span = anchorKept && !writableZone(zone)
        ? { start: existing.start, end: existing.end }
        : storeSpan(start, end, zone, null, null);
      item.start = span.start;
      item.end = span.end;
    } else {
      item.recurrence = null;
      const span = storeSpan(start, end, zone, existing?.allDay === false ? existing : null, keep);
      item.start = span.start;
      item.end = span.end;
    }
  }
  const nextLocation = String(pick('location', base.location ?? '') ?? '').trim().slice(0, 500);
  if (nextLocation) item.location = nextLocation;
  else delete item.location;
  const nextUrl = String(pick('url', base.url ?? '') ?? '').trim().slice(0, 2000);
  if (nextUrl) item.url = nextUrl;
  else delete item.url;
  if (kind === 'event') {
    const nextStatus = String(pick('status', base.status ?? '') ?? '').trim().toLowerCase();
    if (nextStatus === 'confirmed' || nextStatus === 'tentative' || nextStatus === 'cancelled') item.status = nextStatus;
    else delete item.status;
    const nextTransp = String(pick('transp', base.transp ?? '') ?? '').trim().toLowerCase();
    if (nextTransp === 'opaque' || nextTransp === 'transparent') item.transp = nextTransp;
    else delete item.transp;
  }
  const nextReminders = pick('reminders', base.reminders);
  if (Array.isArray(nextReminders) && nextReminders.length > 0) {
    const seen = new Set();
    const cleaned = [];
    for (const r of nextReminders) {
      const m = typeof r === 'number' ? r : r?.minutes;
      if (Number.isInteger(m) && m >= 0 && m <= 40320 && !seen.has(m)) {
        seen.add(m);
        cleaned.push({ minutes: m });
      }
    }
    cleaned.sort((a, b) => a.minutes - b.minutes);
    if (cleaned.length > 0) item.reminders = cleaned;
    else delete item.reminders;
  } else {
    delete item.reminders;
  }

  const nextRdates = pick('rdates', base.rdates);
  if (Array.isArray(nextRdates) && nextRdates.length > 0) item.rdates = [...nextRdates];
  else delete item.rdates;
  item.exdates = pick('exdates', base.exdates ?? []);
  item.overrides = pick('overrides', base.overrides ?? {});
  return item;
}

/**
 * Apply a draft to the document.
 * @returns {{ doc: object, item: object|null, errors: Array, warnings: Array,
 *            moved?: number, rewalled?: number }}
 * On validation failure the document is returned unchanged and `item` is null. `opts.zone` is the
 * zone for a draft without one (the calendar zone); the draft's own `zone` is the item zone.
 * This is a series save, so the repeat rule is checked here (checkSeriesRule). `opts.termEnd` is
 * accepted but never limits the rule.
 */
export function applyDraft(doc, draft, opts = {}) {
  const kind = draft.kind === 'task' ? 'task' : 'event';
  const existing = draft.id ? findItem(doc, kind, draft.id) : null;
  const { errors, warnings } = validateDraft(draft, {
    zone: opts.zone,
    locale: opts.locale,
    doc,
    maxItems: opts.maxItems,
    // What the stored item itself reads as: a value of it the user left alone is not re-judged
    // as hand-entered (validateDraft's `ctx.original`, §4.4). The caller may pass its own.
    original: opts.original ?? (existing ? draftFromItem(existing, { kind, zone: opts.zone }) : null),
  });
  const ruleCheck = checkSeriesRule(draft, existing, kind, { zone: opts.zone, locale: opts.locale });
  errors.push(...ruleCheck.errors);
  warnings.push(...ruleCheck.warnings);
  if (errors.length) return { doc, item: null, errors, warnings };
  // Store the rule in canonical form, as normalize() would. A rule left alone is already canonical.
  const built = ruleCheck.rule && draft.recurrence !== undefined ? { ...draft, recurrence: ruleCheck.rule } : draft;

  let item;
  try {
    item = buildItem(built, existing, { taken: itemIds(doc), now: opts.now, zone: opts.zone });
  } catch (error) {
    if (error instanceof CalendarError && error.code === 'INVALID_ZONE') {
      return { doc, item: null, errors: [{ field: 'zone', message: MESSAGES.zoneRequired }], warnings };
    }
    throw error;
  }

  // Customized occurrences follow the series (§7.4, A-40; plan §6.3, T-6):
  //  - moving a repeating event's (or a timed task's) base time carries their keys, skips and
  //    stored times with it. Only timed items carry a time to shift: an all-day item's `start`,
  //    or a date-only due, is a bare date, so toggling allDay on/off (or due to/from floating)
  //    must never enter this branch (A-76c);
  //  - changing the item zone re-walls every stored override instant — each keeps its local
  //    wall-clock time in the new zone. Keys and skips are civil and stay exactly as they were.
  let moved = 0;
  let rewalled = 0;
  if (existing && item.overrides && Object.keys(item.overrides).length > 0) {
    const fallbackZone = opts.zone ?? 'UTC';
    const fromZone = projectItem(existing, kind, fallbackZone).zone;
    const toZone = placementZone(item, kind, fallbackZone).zone;
    const zoneChanged = existing.zone !== undefined && item.zone !== undefined && existing.zone !== item.zone;
    // The series' base TIME: an event's local start, or a timed task's local due. `null` when the
    // item does not repeat or has no time of day, so a date-only move never enters this branch.
    const anchorOf = (entry) => {
      if (!entry.recurrence) return null;
      if (kind === 'event') return entry.allDay === false ? entry.recurrence.localStart ?? null : null;
      return entry.recurrence.localDue ?? null;
    };
    const oldStart = anchorOf(existing);
    const newStart = anchorOf(item);
    let delta = 0;
    if (oldStart && newStart && oldStart.slice(11, 16) !== newStart.slice(11, 16)) {
      // The delta is the FULL civil movement of the local start, date included (§7.4: the exception
      // keys shift "by the same delta" the base moved). A time-only difference is wrong the moment
      // the move crosses midnight, and an explicit multi-day move must carry the whole span. A
      // DATE-ONLY move deliberately does not enter this branch: its keys still match the
      // occurrences they were made for (a weekly rule keeps its weekdays, a daily rule still covers
      // the same dates), so shifting them would skip or re-customise the wrong days.
      delta = (dayOrdinal(newStart.slice(0, 10)) - dayOrdinal(oldStart.slice(0, 10))) * 1440
        + timeToMinutes(newStart.slice(11, 16)) - timeToMinutes(oldStart.slice(11, 16));
    }
    if (delta !== 0 || zoneChanged) {
      const shifted = shiftOverrides(item.overrides, delta, item.exdates, { fromZone, toZone });
      item.overrides = shifted.overrides;
      item.exdates = shifted.exdates;
      if (delta !== 0) moved = shifted.moved;
      // "kept their local times" (index.js) counts only the re-walls that really did; one whose
      // wall-clock time does not exist in the new zone is reported on its own instead.
      if (zoneChanged) rewalled = shifted.instants - new Set(shifted.adjusted.map((a) => a.key)).size;
      for (const a of shifted.adjusted) warnings.push(rewallGapWarning(a, toZone, opts.locale ?? 'en-US'));
    }
  }

  const list = doc[listKeyFor(kind)] ?? [];
  const index = existing ? list.findIndex((x) => x.id === existing.id) : -1;
  const nextList = index >= 0 ? list.map((x, i) => (i === index ? item : x)) : [...list, item];

  if (documentTooLarge({ ...doc, [listKeyFor(kind)]: nextList }, opts.maxSerializedBytes)) {
    return { doc, item: null, errors: [{ field: null, message: MESSAGES.documentLimit }], warnings };
  }

  return { doc: withItems(doc, kind, nextList, opts.now), item, errors: [], warnings, moved, rewalled };
}

// ---------------------------------------------------------------------------------------------
// Targeted mutations
// ---------------------------------------------------------------------------------------------

/**
 * Remove one item. Removing an id that is not there is a no-op and returns the same document, so a
 * stale UI cannot crash a save.
 */
export function removeItem(doc, kind, id, opts = {}) {
  const list = doc[listKeyFor(kind)] ?? [];
  const next = list.filter((x) => x.id !== id);
  if (next.length === list.length) return doc;
  return withItems(doc, kind, next, opts.now);
}

// --- occurrence exceptions (spec §7.4) -------------------------------------------------------

/**
 * Move every override key — and the overridden start/end — by the same delta as the series base
 * time (spec §7.4, scenario A-40), together with the occurrence keys in `exdates`: a skip records a
 * generated civil start, so if the base time moves the skipped occurrence moves with it (A-75b).
 * A bare date key belongs to an all-day series (or a task) and is left alone.
 *
 * Stored override instants (an event's `start`/`end`, a task's `due`) are re-walled with
 * `moveSpan` (plan §6.3, T-6): each keeps its wall-clock time in `zones.fromZone`, shifted by the
 * delta, and is re-resolved in `zones.toZone` — so a zone change alone (delta 0) keeps every
 * customized occurrence at its local time. An event's start/end pair resolves as one span (a
 * target-zone gap moves both, keeping the duration), and a later fold pass stays the later pass.
 * Civil datetime bounds shift in civil time; dates are left alone. Without `zones` only civil
 * values move.
 *
 * Returns `{ overrides, exdates, moved, instants, adjusted }`: `moved` counts overrides whose key or
 * bounds actually changed; `instants` counts overrides carrying a stored instant (what a zone change
 * re-walls, whether or not the instant itself changed); `adjusted` lists the re-walls that could
 * NOT keep their wall-clock time because it does not exist in `zones.toZone` — `{ key, field,
 * missing, start, end }`: `field` is 'span' (an event's start/end pair) or the one bound re-walled
 * alone ('start' | 'end' | 'due'), `missing` the requested civil time, and `start`/`end` where it
 * is now (civil, in `zones.toZone`; `end` is null for a single bound).
 */
export function shiftOverrides(overrides, deltaMinutes, exdates = [], zones = null) {
  const out = {};
  let moved = 0;
  let instants = 0;
  const adjusted = [];
  for (const [key, patch] of Object.entries(overrides ?? {})) {
    const shiftedKey = key.length > 10 ? shiftCivil(key, deltaMinutes) : key;
    const next = { ...patch };
    let changed = false;
    const set = (k, value) => {
      if (value !== next[k]) { next[k] = value; changed = true; }
    };
    const timed = ['start', 'end', 'due'].filter((k) => isInstantValue(next[k]));
    if (timed.length > 0 && zones) {
      // An event's start/end pair is re-walled as ONE span (dates.js moveSpan): each bound resolved
      // on its own could land the start in a target-zone gap after its end, and normalize() would
      // then drop the whole customization on the next commit.
      const pair = timed.includes('start') && timed.includes('end');
      const groups = pair ? [['start', 'end'], ...timed.filter((k) => k === 'due').map((k) => [k])] : timed.map((k) => [k]);
      // The wall-clock time a stored bound is meant to keep in the target zone.
      const wanted = (k) => shiftCivil(utcToCivil(parseInstant(patch[k]), zones.fromZone), deltaMinutes);
      for (const [a, b] of groups) {
        const r = moveSpan(parseInstant(patch[a]), b ? parseInstant(patch[b]) : null, zones.fromZone, zones.toZone, deltaMinutes);
        set(a, formatInstant(r.startMs));
        if (b) set(b, formatInstant(r.endMs));
        // A bound whose wall-clock time does not exist in the target zone was moved: say which
        // time was missing and where the occurrence now is, never count it as "kept".
        if (!r.exact) {
          const missing = r.start !== wanted(a) ? wanted(a) : wanted(b);
          adjusted.push({ key: shiftedKey, field: b ? 'span' : a, missing, start: r.start, end: r.end });
        }
      }
    }
    for (const k of ['start', 'end', 'due']) {
      const value = next[k];
      if (typeof value === 'string' && !isInstantValue(value) && value.length > 10) set(k, shiftCivil(value, deltaMinutes));
    }
    out[shiftedKey] = next;
    if (shiftedKey !== key || changed) moved += 1;
    if (timed.length > 0) instants += 1;
  }
  const shiftedExdates = (Array.isArray(exdates) ? exdates : [])
    .map((x) => (typeof x === 'string' && x.length > 10 ? shiftCivil(x, deltaMinutes) : x));
  return { overrides: out, exdates: shiftedExdates, moved, instants, adjusted };
}

/** The status-line warning for one `shiftOverrides` re-wall that could not keep its local time. */
function rewallGapWarning(a, zone, locale) {
  const at = formatTime(a.start.slice(11, 16), locale);
  const now = {
    span: () => `runs ${timeRange(a.start.slice(11, 16), a.end.slice(11, 16), locale)}`,
    start: () => `starts at ${at}`,
    end: () => `ends at ${at}`,
    due: () => `is due at ${at}`,
  }[a.field]();
  const t = formatTime(a.missing.slice(11, 16), locale);
  return { field: null, message: MESSAGES.rewallGap(t, dateShort(a.missing.slice(0, 10), locale), zone, now) };
}

/**
 * The series an occurrence exception belongs to. Events AND tasks recur, and both carry
 * `overrides`/`exdates` (spec §7.4: `dueDate`/`dueTime` are task override keys; a task's key is
 * its generated due date), so the lookup covers both lists. Null when the id is in neither.
 */
function findSeries(doc, id) {
  const event = findItem(doc, 'event', id);
  if (event) return { kind: 'event', item: event };
  const task = findItem(doc, 'task', id);
  return task ? { kind: 'task', item: task } : null;
}

/**
 * Store one occurrence's exception under its ORIGINAL generated key (spec §7.4 "Edit one").
 * Only the allowed override keys are copied; series-level fields are ignored.
 *
 * The patch is STORED form (plan §4.3): a timed event's `start`/`end` and a timed task's `due` are
 * UTC instants, all-day bounds are dates. It is merged onto the occurrence's existing override and
 * the result must be exactly what normalize() would keep — otherwise it is refused, never stored
 * for the next commit to drop or rewrite silently. That covers a civil time where an instant
 * belongs, bounds out of order, the other kind's schedule key, an empty title, a non-palette
 * color, and an `allDay` switch without both bounds. The key must be in the series' own shape (a
 * civil datetime for a timed event series, a date for an all-day series or a task). A timed value
 * on an item without a zone gives it `opts.zone`, else the calendar zone (plan T-9).
 * Throws CalendarError: `INVALID_DOCUMENT` (no such item, not repeating, invalid patch),
 * `INVALID_DATE` (key), `INVALID_ZONE` (no usable zone for a timed value), `LIMIT_EXCEEDED`.
 */
export function applyOverride(doc, itemId, occurrenceKey, patch, opts = {}) {
  const found = findSeries(doc, itemId);
  if (!found) throw new CalendarError('INVALID_DOCUMENT', `No item with id “${itemId}”.`, { itemId });
  const { kind } = found;
  let { item } = found;
  if (!isRepeating(item)) throw new CalendarError('INVALID_DOCUMENT', MESSAGES.overrideNotRepeating, { itemId });
  const timedKey = kind === 'event' && item.allDay !== true;
  const key = String(occurrenceKey ?? '');
  if (timedKey ? !isValidCivilDateTime(key) : !isValidCivilDate(key)) {
    throw new CalendarError('INVALID_DATE', MESSAGES.overrideKey(key), { itemId, occurrenceKey: key });
  }

  const overrides = { ...(item.overrides ?? {}) };
  const clean = {};
  for (const k of OVERRIDE_KEYS) if (patch?.[k] !== undefined) clean[k] = patch[k];
  const merged = { ...(overrides[key] ?? {}), ...clean };

  if (item.zone === undefined && ['start', 'end', 'due'].some((k) => isInstantValue(merged[k]))) {
    const zone = writableZone(opts.zone ?? doc.settings?.timezone);
    if (!zone) throw zoneRequiredError(opts.zone ?? doc.settings?.timezone ?? null);
    item = { ...item, zone };
  }
  const checked = checkOverridePatch(item, kind, key, merged, doc.settings?.timezone ?? 'UTC');
  const kept = checked.patch ?? {};
  // What normalize() would not keep as given — dropped, or rewritten (seconds truncated, an
  // all-day bound cut to its date). A title differs only by trimming, which is not a change.
  const invalid = Object.keys(merged).filter((k) => !(k in kept)
    || (k === 'title' ? String(merged[k]).trim() !== kept[k] : merged[k] !== kept[k]));
  if (invalid.length > 0 || checked.problems.length > 0) {
    const names = (invalid.length ? invalid : Object.keys(clean)).map((k) => `“${k}”`);
    const fields = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? 'it';
    throw new CalendarError('INVALID_DOCUMENT', MESSAGES.overrideInvalid(fields), {
      itemId, occurrenceKey: key, fields: invalid, problems: checked.problems,
    });
  }

  overrides[key] = kept;
  if (Object.keys(overrides).length > LIMITS.maxOverridesPerItem) {
    throw new CalendarError('LIMIT_EXCEEDED', 'Too many individual changes on this item.', {
      limit: LIMITS.maxOverridesPerItem, itemId,
    });
  }
  const next = { ...item, overrides };
  return withReplacedItem(doc, kind, itemId, next, opts.now);
}

/**
 * The "This occurrence" save from a sheet draft (spec §7.4 Edit one): the occurrence's override
 * becomes exactly what the saved form makes DIFFERENT from what the series generates there — the
 * same keys, the same original generated key, nothing more.
 *
 * The sheet always submits every field, and storing them all wrote a full override on every save:
 * an unmodified Save marked the occurrence "different from the rest", and a title-only edit froze
 * the occurrence's description, category, color and duration, so later series edits of those never
 * reached it. Here a field that matches the series is left out (or dropped from an existing
 * override — the user set it back), and the schedule is kept as one unit (`allDay`/`start`/`end`,
 * or `dueDate`/`dueTime`): it is written whole when any part of it differs, never at all otherwise,
 * so an untouched occurrence keeps following the series' time.
 *
 * The record REPLACES the occurrence's override, including a key left in the other shape by an
 * `allDay` flip that was the one in effect (A-75a) — the form showed its values, so the record
 * already carries what still differs. An empty record removes the override (the same as Revert).
 * Returns the SAME document when nothing changes, so the caller can skip the commit.
 *
 * `draft` is in civil values of the SERIES zone (plan §6.3: the zone belongs to the series, so an
 * occurrence cannot change it). Timed bounds are stored as instants, keeping an unchanged stored
 * override instant byte-identical (I-5); all-day bounds as dates; a task's as `due`. A floating
 * series that gains a timed occurrence gains the zone it needs (plan §7.3). `opts.zone` is the zone
 * for an item and draft that carry none. Throws CalendarError `INVALID_ZONE` when a changed time
 * would have to go through a zone this runtime cannot resolve.
 */
export function saveOccurrence(doc, itemId, occurrenceKey, draft, opts = {}) {
  const found = findSeries(doc, itemId);
  if (!found) throw new CalendarError('INVALID_DOCUMENT', `No item with id “${itemId}”.`, { itemId });
  const { kind } = found;
  let { item } = found;
  const record = occurrenceDifference(item, kind, occurrenceKey, draft, opts.zone ?? 'UTC');
  if (item.zone === undefined && ['start', 'end', 'due'].some((k) => isInstantValue(record[k]))) {
    item = { ...item, zone: draft.zone || opts.zone || 'UTC' };
  }

  const current = item.overrides ?? {};
  const exact = Object.prototype.hasOwnProperty.call(current, occurrenceKey);
  const day = occurrenceKey.slice(0, 10);
  const replaced = exact
    ? [occurrenceKey]
    : Object.keys(current).filter((k) => kind !== 'task' && k.slice(0, 10) === day && k.length !== occurrenceKey.length);
  const empty = Object.keys(record).length === 0;
  if (empty && replaced.length === 0) return doc;
  if (!empty && exact && sameRecord(current[occurrenceKey], record)) return doc;

  const overrides = {};
  for (const [k, v] of Object.entries(current)) if (!replaced.includes(k)) overrides[k] = v;
  if (!empty) overrides[occurrenceKey] = record;
  if (Object.keys(overrides).length > LIMITS.maxOverridesPerItem
      && Object.keys(overrides).length > Object.keys(current).length) {
    throw new CalendarError('LIMIT_EXCEEDED', 'Too many individual changes on this item.', {
      limit: LIMITS.maxOverridesPerItem, itemId,
    });
  }
  return withReplacedItem(doc, kind, itemId, { ...item, overrides }, opts.now);
}

/**
 * The override keys whose saved value differs from the occurrence the series generates. The
 * schedule is compared in STORED form as well as civil form: the later 01:30 of a fall-back night
 * has the same civil value as the generated earlier one, and only the stored instant tells them
 * apart (plan A-90).
 */
function occurrenceDifference(item, kind, civilStart, draft, fallbackZone) {
  const generated = draftFromItem(item, { kind, civilStart, zone: fallbackZone });
  const p = projectItem(item, kind, fallbackZone);
  const zoneName = item.zone ?? draft.zone ?? fallbackZone;
  const current = findOverride(item, kind, civilStart);
  const keep = { sameZone: true, zone: p.zone };
  const storedSchedule = (d, stored) => {
    if (kind === 'task') {
      return d.dueTime
        ? { due: storeDue(`${d.dueDate}T${d.dueTime}`, zoneName, stored?.due, keep) }
        : { due: d.dueDate };
    }
    if (d.allDay === true) return { allDay: true, start: d.start, end: d.end };
    return { allDay: false, ...storeSpan(d.start, d.end, zoneName, stored, keep) };
  };
  const out = {};
  for (const key of ['title', 'description']) {
    const value = String(draft[key] ?? '').trim();
    if (value !== String(generated[key] ?? '').trim()) out[key] = value;
  }
  for (const key of ['categoryId', 'color']) {
    if (!sameValue(draft[key], generated[key])) out[key] = draft[key] ?? null;
  }
  const scheduleKeys = SCHEDULE_KEYS[kind];
  const civilDiffers = scheduleKeys.some((k) => !sameValue(draft[k], generated[k]));
  // An unchanged civil schedule with no stored schedule override needs no conversion — which also
  // lets a title-only edit through on an item whose zone does not resolve.
  const currentSchedule = Boolean(current) && (kind === 'task'
    ? 'due' in current : ['allDay', 'start', 'end'].some((k) => k in current));
  if (!civilDiffers && !currentSchedule) return out;
  const saved = storedSchedule(draft, current);
  if (civilDiffers || !sameRecord(saved, storedSchedule(generated, null))) Object.assign(out, saved);
  return out;
}

function sameRecord(a, b) {
  const canon = (o) => JSON.stringify(Object.keys(o ?? {}).sort().map((k) => [k, o[k] ?? null]));
  return canon(a) === canon(b);
}

/**
 * Revert one occurrence: drop its override, leaving the series untouched. A key left in the
 * other shape by an `allDay` flip (spec §7.4, A-75a shape tolerance) still customizes this
 * occurrence, so reverting removes it too — otherwise the revert would silently do nothing and
 * the occurrence would stay customized with no way to undo it.
 */
export function removeOverride(doc, itemId, occurrenceKey, opts = {}) {
  const found = findSeries(doc, itemId);
  if (!found) return doc;
  const { kind, item } = found;
  const overrides = { ...(item.overrides ?? {}) };
  const day = occurrenceKey.slice(0, 10);
  // The stale key belongs to the occurrence only where shape tolerance applies: events may carry
  // a key left in the other shape by an `allDay` flip, tasks never do (H4) and keep exact keys.
  const stale = Object.keys(overrides).filter((k) => (
    k === occurrenceKey
    || (kind !== 'task' && k.slice(0, 10) === day && k.length !== occurrenceKey.length)
  ));
  if (stale.length === 0) return doc;
  for (const k of stale) delete overrides[k];
  const next = { ...item, overrides };
  return withReplacedItem(doc, kind, itemId, next, opts.now);
}

/** Skip one occurrence: add its generated civil start to `exdates` (spec §7.4 "Skip one"). */
export function skipOccurrence(doc, itemId, occurrenceKey, opts = {}) {
  const found = findSeries(doc, itemId);
  if (!found) throw new CalendarError('INVALID_DOCUMENT', `No item with id “${itemId}”.`, { itemId });
  const { kind, item } = found;
  const exdates = [...new Set([...(item.exdates ?? []), occurrenceKey])].sort();
  if (exdates.length > LIMITS.maxExdatesPerItem) {
    throw new CalendarError('LIMIT_EXCEEDED', 'Too many individual changes on this item.', {
      limit: LIMITS.maxExdatesPerItem, itemId,
    });
  }
  const next = { ...item, exdates };
  return withReplacedItem(doc, kind, itemId, next, opts.now);
}

/**
 * Toggle a task's completion. A recurring task records the completion against the occurrence's
 * key date (spec §7.5) — pass the key's civil date, not a displayed one; a one-off task flips
 * `done` and stamps `doneAt`. Without a date, a recurring task's key is its series' own first due
 * date in its zone. A date that is not a civil `YYYY-MM-DD` (a full occurrence key, say) throws
 * `INVALID_DATE`: normalize() would silently discard such a completion on the next commit.
 */
export function toggleTaskDone(doc, itemId, dueDate, opts = {}) {
  const task = findItem(doc, 'task', itemId);
  if (!task) throw new CalendarError('INVALID_DOCUMENT', `No task with id “${itemId}”.`, { itemId });

  const stamp = nowIso(opts.now);
  const next = { ...task };

  if (isRepeating(task)) {
    // The completion key is the occurrence's generated civil date in the task's zone (plan §6.3) —
    // the key's date, never the date the occurrence is displayed on. A task whose zone is missing
    // or unknown is read in the zone normalize() gives it — the calendar zone — never UTC.
    if (dueDate !== undefined && dueDate !== null && !isValidCivilDate(dueDate)) {
      throw new CalendarError('INVALID_DATE', `“${dueDate}” is not a valid calendar date.`, { itemId, value: dueDate });
    }
    const date = dueDate ?? projectItem(task, 'task', opts.zone ?? doc.settings?.timezone ?? 'UTC').item.dueDate;
    const completions = { ...(task.completions ?? {}) };
    if (completions[date]) delete completions[date];
    else completions[date] = stamp;
    next.completions = completions;
  } else {
    const done = opts.done === undefined ? !task.done : Boolean(opts.done);
    next.done = done;
    next.doneAt = done ? stamp : null;
  }

  return withReplacedItem(doc, 'task', itemId, next, opts.now);
}

/** Add a category. Returns the new document; the caller validates the name first. */
export function addCategory(doc, category, opts = {}) {
  const categories = doc.categories ?? [];
  if (categories.length >= LIMITS.maxCategories) {
    throw new CalendarError('LIMIT_EXCEEDED', `This planner already has ${LIMITS.maxCategories} categories.`, {
      limit: LIMITS.maxCategories,
    });
  }
  const name = String(category.name ?? '').trim();
  const id = category.id ?? nextId('c', categories.map((c) => c.id));
  const order = Number.isInteger(category.order) ? category.order : categories.length;
  const next = { id, name, color: category.color ?? null, order };
  const merged = [...categories, next].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return withCategories(doc, merged, opts.now);
}

/** Rename or recolour a category. Items keep pointing at its id. */
export function updateCategory(doc, id, patch, opts = {}) {
  const categories = doc.categories ?? [];
  const found = categories.find((c) => c.id === id);
  if (!found) return doc;
  const next = categories.map((c) => (c.id === id ? { ...c, ...patch, id: c.id } : c));
  return withCategories(doc, next, opts.now);
}

/**
 * Delete a category. Items that referenced it keep their `categoryId` and fall back to the neutral
 * palette (spec A-28, A-50) — deleting a category must never delete or rewrite items.
 */
export function removeCategory(doc, id, opts = {}) {
  const categories = doc.categories ?? [];
  const next = categories.filter((c) => c.id !== id);
  if (next.length === categories.length) return doc;
  return withCategories(doc, next, opts.now);
}
