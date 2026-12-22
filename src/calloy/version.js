/**
 * version.js — document format version constants (spec §3.1, §8).
 */

export const FORMAT = 'CALloy';

/**
 * Highest version this build can read. A document above this is refused, never down-converted.
 * Version 3 keeps version 2's timed values (UTC instants with a per-item IANA zone,
 * docs/timezone-migration-plan.md) and stores repeat rules as RRULE parts (rule.js): `byDay`
 * tokens, `wkst`, `count`, and an `until` that may be a date, an exact UTC instant, or absent.
 * Versions 1 and 2 are refused. The project is in development with no stored data to keep, and
 * reading a v2 rule as v3 would quietly change which days it repeats on.
 */
export const FORMAT_VERSION = 3;

export const SUPPORTED_VERSIONS = { min: 3, max: 3 };
