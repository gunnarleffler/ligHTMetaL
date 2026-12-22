/**
 * error.js — the single error type every module throws (spec §8.4).
 *
 * Lives in its own module so doc.js / dates.js / recurrence.js can throw it without importing
 * index.js (which imports them). index.js re-exports it as the public `CalendarError`.
 */

export const ERROR_CODES = [
  'HOST_REQUIRED',
  'INVALID_DOCUMENT',
  'UNSUPPORTED_VERSION',
  'LIMIT_EXCEEDED',
  'DESTROYED',
  'INVALID_DATE',
  'INVALID_ZONE',
  'SHEET_DIRTY',
];

export class CalendarError extends Error {
  /**
   * @param {string} code one of ERROR_CODES
   * @param {string} message a complete sentence intended for a human
   * @param {object} [details] machine context: { path, itemId, count, limit, version, ... }
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CalendarError';
    this.code = code;
    this.details = details;
  }
}
