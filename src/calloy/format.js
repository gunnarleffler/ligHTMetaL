/**
 * format.js — locale formatting and human labels (spec §1.3).
 *
 * Pure: formatters are created lazily and cached in a module-level Map keyed by locale+options
 * (read-only cache; deterministic). Formatting happens in UTC so a civil value is never
 * round-tripped through a device zone.
 */
import { isValidCivilDate, isValidTime } from './dates.js';

const cache = new Map();

function getFormatter(locale, options) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options });
    cache.set(key, f);
  }
  return f;
}

function civilDate(dateStr, timeStr = '00:00') {
  return new Date(Date.UTC(
    +dateStr.slice(0, 4),
    +dateStr.slice(5, 7) - 1,
    +dateStr.slice(8, 10),
    +timeStr.slice(0, 2),
    +timeStr.slice(3, 5),
  ));
}

/** '09:00' -> '9:00 AM' (or '09:00'). */
export function time(timeStr, locale = 'en-US') {
  if (!isValidTime(timeStr)) return timeStr;
  return getFormatter(locale, { hour: 'numeric', minute: '2-digit' }).format(civilDate('1970-01-01', timeStr));
}

/** Compact visual labels: '09:00' → '9am'; keep local conventions outside English 12-hour time. */
export function compactTime(timeStr, locale = 'en-US') {
  if (!isValidTime(timeStr) || !/^en(?:-|$)/i.test(locale)) return time(timeStr, locale);
  const date = civilDate('1970-01-01', timeStr);
  const formatter = getFormatter(locale, { hour: 'numeric', minute: '2-digit' });
  const parts = formatter.formatToParts(date);
  const period = parts.find((part) => part.type === 'dayPeriod');
  if (!period) return formatter.format(date);
  const hour = parts.find((part) => part.type === 'hour').value;
  const minute = parts.find((part) => part.type === 'minute').value;
  return `${hour}${timeStr.endsWith(':00') ? '' : `:${minute}`}${period.value.toLowerCase()}`;
}

/** 9 -> '9 AM' (gutter label at n:00). */
export function hourLabel(hour, locale = 'en-US') {
  return getFormatter(locale, { hour: 'numeric' }).format(civilDate('1970-01-01', `${String(hour % 24).padStart(2, '0')}:00`));
}

/**
 * T-13: the accessible note for an occurrence shown on another zone's wall clock — its start in the
 * item's own zone, with the weekday when that is a different date than the one displayed.
 * `itemTime` is the model's `{ date, time, zone }` (null when nothing was converted) → '' or
 * ', 9:00 AM Tuesday in Asia/Tokyo'.
 */
export function itemZoneNote(itemTime, shownDate, locale = 'en-US') {
  if (!itemTime || !itemTime.zone) return '';
  const day = itemTime.date !== shownDate ? ` ${dayName(itemTime.date, locale)}` : '';
  return `, ${time(itemTime.time, locale)}${day} in ${itemTime.zone}`;
}

/** '09:00','10:15' -> '9:00 – 10:15 AM'. */
export function timeRange(startTime, endTime, locale = 'en-US') {
  return `${time(startTime, locale)} – ${time(endTime, locale)}`;
}

/**
 * Every civil-date label has the same shape: refuse bad input unchanged, format the civil value
 * as if it were UTC so a device zone can never shift it.
 */
function formatCivilDate(dateStr, locale, options) {
  if (!isValidCivilDate(dateStr)) return dateStr;
  return getFormatter(locale, options).format(civilDate(dateStr));
}

/** '2027-02-18' -> 'Thursday'. */
export function dayName(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { weekday: 'long' });
}

/** '2027-02-18' -> 'Thu'. */
export function dayNameShort(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { weekday: 'short' });
}

/** '2027-02-18' -> 'Thursday, February 18, 2027' (used for aria-labels). */
export function dateLong(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

/** '2027-02-18' -> 'February 2027'. */
export function monthTitle(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { month: 'long', year: 'numeric' });
}

/** '2027-02-18' -> 'Feb 18'. */
export function dateShort(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { month: 'short', day: 'numeric' });
}

/** '2029-04-04' -> 'Apr 4, 2029' — for a date too far out for the year to go without saying. */
export function dateShortYear(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** '2027-02-18' -> 'Thu, Feb 18' (agenda day header, spec §5.5). */
export function dateWithWeekday(dateStr, locale = 'en-US') {
  return formatCivilDate(dateStr, locale, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** 180 -> '3 hours'; 75 -> '1 hour 15 minutes'. */
export function duration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const parts = [];
  if (h) parts.push(`${h} ${h === 1 ? 'hour' : 'hours'}`);
  if (m) parts.push(`${m} ${m === 1 ? 'minute' : 'minutes'}`);
  return parts.join(' ') || '0 minutes';
}

/** Minutes between two civil datetimes on the same or different days (elapsed wall-clock). */
export function minutesBetween(startCivil, endCivil) {
  const ord = (s) => {
    const d = Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
    return d / 60000;
  };
  const mins = (s) => +s.slice(11, 13) * 60 + +s.slice(14, 16);
  return ord(endCivil) - ord(startCivil) + mins(endCivil) - mins(startCivil);
}
