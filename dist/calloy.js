var calloy = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/calloy.js
  var calloy_exports = {};
  __export(calloy_exports, {
    CalendarError: () => CalendarError,
    FORMAT: () => FORMAT,
    FORMAT_VERSION: () => FORMAT_VERSION,
    LIMITS: () => LIMITS,
    PALETTE: () => PALETTE,
    SUPPORTED_VERSIONS: () => SUPPORTED_VERSIONS,
    createCalendar: () => createCalendar,
    default: () => calloy_default,
    normalize: () => normalize,
    parseDocument: () => parseDocument,
    serialize: () => serialize
  });

  // src/calloy/error.js
  var CalendarError = class extends Error {
    /**
     * @param {string} code one of ERROR_CODES
     * @param {string} message a complete sentence intended for a human
     * @param {object} [details] machine context: { path, itemId, count, limit, version, ... }
     */
    constructor(code, message, details = {}) {
      super(message);
      this.name = "CalendarError";
      this.code = code;
      this.details = details;
    }
  };

  // src/calloy/version.js
  var FORMAT = "CALloy";
  var FORMAT_VERSION = 3;
  var SUPPORTED_VERSIONS = { min: 3, max: 3 };

  // src/calloy/palette.js
  var PALETTE = [
    { key: "pine", hue: 165 },
    { key: "indigo", hue: 232 },
    { key: "plum", hue: 300 },
    { key: "amber", hue: 42 },
    { key: "slate", hue: 215 },
    { key: "rose", hue: 350 },
    { key: "moss", hue: 100 },
    { key: "teal", hue: 190 },
    { key: "sand", hue: 36 },
    { key: "violet", hue: 268 },
    { key: "uncategorized", hue: null }
    // neutral, always present, cannot be deleted
  ];
  var PALETTE_KEYS = PALETTE.map((p) => p.key);
  var NEUTRAL_KEY = "uncategorized";
  function isPaletteKey(value) {
    return typeof value === "string" && PALETTE_KEYS.includes(value);
  }

  // src/calloy/dates.js
  var MS_PER_DAY = 864e5;
  var RE_CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
  var RE_CIVIL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
  var RE_TIME = /^\d{2}:\d{2}$/;
  var RE_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  var CONVERSION_CACHE_LIMIT = 2e4;
  var NAME_CACHE_LIMIT = 1e3;
  var KEY_SEP = "\0";
  function cacheKey(...parts) {
    let key = "";
    for (const part of parts) {
      if (key !== "") key += KEY_SEP;
      if (typeof part === "string") {
        key += "s:";
        if (part.includes("%") || part.includes(KEY_SEP)) {
          key += part.replace(/%/g, "%25").replace(/\u0000/g, "%00");
        } else {
          key += part;
        }
      } else {
        key += `${typeof part}:${String(part)}`;
      }
    }
    return key;
  }
  function makeBoundedCache(limit) {
    const map = /* @__PURE__ */ new Map();
    const evictBatch = Math.max(64, Math.floor(limit / 20));
    return {
      map,
      get(key) {
        const hit = map.get(key);
        if (hit !== void 0 && map.size >= limit) {
          map.delete(key);
          map.set(key, hit);
        }
        return hit;
      },
      set(key, value) {
        if (map.size >= limit) {
          const it = map.keys();
          for (let i = evictBatch; i-- > 0; ) {
            const nx = it.next();
            if (nx.done) break;
            map.delete(nx.value);
          }
        }
        map.set(key, value);
      }
    };
  }
  var civilDateCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
  var dayOrdinalCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
  var civilInstantCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
  var instantCivilCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
  var zoneOffsetCache = makeBoundedCache(CONVERSION_CACHE_LIMIT);
  var canonicalZoneCache = makeBoundedCache(NAME_CACHE_LIMIT);
  var pad2 = (n) => String(n).padStart(2, "0");
  function minutesToClock(minutes) {
    const m = Math.min(1439, Math.max(0, Math.round(minutes)));
    return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
  }
  function timeToMinutes(time2) {
    return +time2.slice(0, 2) * 60 + +time2.slice(3, 5);
  }
  function shiftCivil(civilDateTime, minutes) {
    if (!minutes) return civilDateTime;
    const total = dayOrdinal(civilDateTime.slice(0, 10)) * 1440 + +civilDateTime.slice(11, 13) * 60 + +civilDateTime.slice(14, 16) + minutes;
    const rem = (total % 1440 + 1440) % 1440;
    return `${civilDateFromOrdinal(Math.floor(total / 1440))}T${pad2(Math.floor(rem / 60))}:${pad2(rem % 60)}`;
  }
  function isValidCivilDate(value) {
    if (typeof value !== "string" || !RE_CIVIL_DATE.test(value)) return false;
    const hit = civilDateCache.get(value);
    if (hit !== void 0) return hit;
    const y = +value.slice(0, 4);
    const mo = +value.slice(5, 7);
    const d = +value.slice(8, 10);
    let ok = false;
    if (mo >= 1 && mo <= 12 && d >= 1) {
      const dt = new Date(Date.UTC(y, mo - 1, d));
      ok = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
    }
    civilDateCache.set(value, ok);
    return ok;
  }
  function isValidTime(value) {
    if (typeof value !== "string" || !RE_TIME.test(value)) return false;
    return +value.slice(0, 2) < 24 && +value.slice(3, 5) < 60;
  }
  function isValidCivilDateTime(value) {
    if (typeof value !== "string" || !RE_CIVIL_DATETIME.test(value)) return false;
    return isValidCivilDate(value.slice(0, 10)) && isValidTime(value.slice(11));
  }
  function isValidInstant(value) {
    if (typeof value !== "string" || !RE_INSTANT.test(value)) return false;
    return isValidCivilDate(value.slice(0, 10)) && isValidTime(value.slice(11, 16)) && +value.slice(17, 19) < 60;
  }
  function parseInstant(value) {
    if (!isValidInstant(value)) {
      throw new CalendarError("INVALID_DATE", `\u201C${value}\u201D is not a UTC instant.`, { value });
    }
    return Date.UTC(
      +value.slice(0, 4),
      +value.slice(5, 7) - 1,
      +value.slice(8, 10),
      +value.slice(11, 13),
      +value.slice(14, 16),
      +value.slice(17, 19)
    );
  }
  function formatInstant(epochMs) {
    if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) {
      throw new CalendarError("INVALID_DATE", "Timestamp must be a finite number of milliseconds.", { value: epochMs });
    }
    const d = new Date(Math.floor(epochMs / 6e4) * 6e4);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00Z`;
  }
  function hasLiteralOffset(value) {
    return typeof value === "string" && /[Zz]$|[+-]\d{2}:\d{2}$/.test(value);
  }
  function dayOrdinal(dateStr) {
    const hit = dayOrdinalCache.get(dateStr);
    if (hit !== void 0) return hit;
    if (!isValidCivilDate(dateStr)) {
      throw new CalendarError("INVALID_DATE", `\u201C${dateStr}\u201D is not a valid calendar date.`, { value: dateStr });
    }
    const value = Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10)) / MS_PER_DAY;
    dayOrdinalCache.set(dateStr, value);
    return value;
  }
  function civilDateFromOrdinal(ord) {
    if (!Number.isInteger(ord)) {
      throw new CalendarError("INVALID_DATE", "Day ordinal must be an integer.", { value: ord });
    }
    const d = new Date(ord * MS_PER_DAY);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  function addDays(dateStr, n) {
    return civilDateFromOrdinal(dayOrdinal(dateStr) + n);
  }
  function dow(dateStr) {
    return new Date(dayOrdinal(dateStr) * MS_PER_DAY).getUTCDay();
  }
  function isInTerm(date, bounds) {
    const { termStart, termEnd } = bounds ?? {};
    return !(termStart && date < termStart) && !(termEnd && date > termEnd);
  }
  function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }
  function startOfWeek(dateStr, firstDayOfWeek = 0) {
    const ord = dayOrdinal(dateStr);
    const shift2 = ((dow(dateStr) - firstDayOfWeek) % 7 + 7) % 7;
    return civilDateFromOrdinal(ord - shift2);
  }
  function monthMatrix(anchorDate, firstDayOfWeek = 0) {
    const y = +anchorDate.slice(0, 4);
    const mo = +anchorDate.slice(5, 7);
    const first = `${anchorDate.slice(0, 4)}-${pad2(mo)}-01`;
    const last = civilDateFromOrdinal(dayOrdinal(first) + daysInMonth(y, mo) - 1);
    const gridStart = startOfWeek(first, firstDayOfWeek);
    const gridEndExclusive = addDays(startOfWeek(last, firstDayOfWeek), 7);
    const weeks = [];
    for (let s = dayOrdinal(gridStart); s < dayOrdinal(gridEndExclusive); s += 7) {
      const week = [];
      for (let i = 0; i < 7; i++) week.push(civilDateFromOrdinal(s + i));
      weeks.push(week);
    }
    return { gridStart, gridEndExclusive, weeks };
  }
  var partsCache = /* @__PURE__ */ new Map();
  function civilPartsFormatter(zone) {
    let f = partsCache.get(zone);
    if (!f) {
      f = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
      partsCache.set(zone, f);
    }
    return f;
  }
  function canonicalZoneName(name) {
    const hit = canonicalZoneCache.get(name);
    if (hit !== void 0) return hit;
    let value = null;
    try {
      value = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone ?? null;
    } catch {
      value = null;
    }
    canonicalZoneCache.set(name, value);
    return value;
  }
  var RE_FIXED_OFFSET = /^[+-](\d{2}):(\d{2})$/;
  function fixedOffsetMinutes(zone) {
    const m = typeof zone === "string" ? RE_FIXED_OFFSET.exec(zone) : null;
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    const minutes = +m[1] * 60 + +m[2];
    return zone[0] === "-" ? -minutes : minutes;
  }
  function fixedOffsetZone(offsetMinutes) {
    const total = Math.round(offsetMinutes);
    const sign = total < 0 ? "-" : "+";
    const abs = Math.min(23 * 60 + 59, Math.abs(total));
    return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }
  function zoneParts(zone, epochMs) {
    const fixed = fixedOffsetMinutes(zone);
    if (fixed !== null) {
      const d = new Date(epochMs + fixed * 6e4);
      return {
        year: String(d.getUTCFullYear()).padStart(4, "0"),
        month: pad2(d.getUTCMonth() + 1),
        day: pad2(d.getUTCDate()),
        hour: pad2(d.getUTCHours()),
        minute: pad2(d.getUTCMinutes()),
        second: pad2(d.getUTCSeconds())
      };
    }
    const parts = {};
    for (const { type, value } of civilPartsFormatter(zone).formatToParts(new Date(epochMs))) {
      parts[type] = value;
    }
    return parts;
  }
  var zoneKnownGood = /* @__PURE__ */ new Set();
  var zoneKnownBad = /* @__PURE__ */ new Set();
  function isValidZone(name) {
    if (typeof name !== "string" || name.length === 0) return false;
    if (fixedOffsetMinutes(name) !== null) return true;
    if (zoneKnownGood.has(name)) return true;
    if (zoneKnownBad.has(name)) return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: name });
      zoneKnownGood.add(name);
      return true;
    } catch {
      zoneKnownBad.add(name);
      return false;
    }
  }
  function supportsIntlZone() {
    try {
      const probe = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
      const parts = probe.formatToParts(/* @__PURE__ */ new Date(0));
      return Array.isArray(parts) && parts.length > 0 && typeof Intl.DateTimeFormat().resolvedOptions().timeZone === "string";
    } catch {
      return false;
    }
  }
  function deviceZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }
  function zoneOffsetMs(epochMs, zone) {
    if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) {
      throw new CalendarError("INVALID_DATE", "Timestamp must be a finite number of milliseconds.", { value: epochMs });
    }
    if (!isValidZone(zone)) {
      throw new CalendarError("INVALID_ZONE", `Unknown time zone \u201C${zone}\u201D.`, { zone });
    }
    const key = cacheKey(zone, epochMs);
    const hit = zoneOffsetCache.get(key);
    if (hit !== void 0) return hit;
    const p = zoneParts(zone, epochMs);
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    const value = asUtc - Math.floor(epochMs / 1e3) * 1e3;
    zoneOffsetCache.set(key, value);
    return value;
  }
  function instantToCivil(epochMs, zone) {
    const key = cacheKey(zone, epochMs);
    const hit = instantCivilCache.get(key);
    if (hit !== void 0) return hit;
    const p = zoneParts(zone, epochMs);
    const value = Object.freeze({ date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` });
    instantCivilCache.set(key, value);
    return value;
  }
  function naiveMs(dateStr, timeStr) {
    return Date.UTC(
      +dateStr.slice(0, 4),
      +dateStr.slice(5, 7) - 1,
      +dateStr.slice(8, 10),
      +(timeStr.slice(0, 2) || 0),
      +(timeStr.slice(3, 5) || 0),
      0
    );
  }
  function offsetCandidates(zone, N, windowDays) {
    const probes = [-windowDays, -1, 0, 1, windowDays].map((d) => N + d * MS_PER_DAY);
    return [...new Set(probes.map((p) => zoneOffsetMs(p, zone)))];
  }
  function civilToInstant(dateStr, timeStr, zone, fold = "earlier") {
    if (!isValidCivilDate(dateStr)) {
      throw new CalendarError("INVALID_DATE", `\u201C${dateStr}\u201D is not a valid calendar date.`, { value: dateStr });
    }
    if (!isValidTime(timeStr)) {
      throw new CalendarError("INVALID_DATE", `\u201C${timeStr}\u201D is not a valid time of day.`, { value: timeStr });
    }
    if (!isValidZone(zone)) {
      throw new CalendarError("INVALID_ZONE", `Unknown time zone \u201C${zone}\u201D.`, { zone });
    }
    const foldKey = fold === "later" ? "later" : "earlier";
    const key = cacheKey(zone, `${dateStr}T${timeStr}`, foldKey);
    const hit = civilInstantCache.get(key);
    if (hit !== void 0) return hit;
    const civil = `${dateStr}T${timeStr}`;
    const N = naiveMs(dateStr, timeStr);
    let offsets = offsetCandidates(zone, N, 2);
    if (offsets.length > 2) offsets = offsetCandidates(zone, N, 32);
    const unreachable = offsets.length > 2;
    const candidates = [...new Set(offsets.map((off) => N - off))].filter((t) => {
      const c = instantToCivil(t, zone);
      return `${c.date}T${c.time}` === civil;
    }).sort((a, b) => a - b);
    let value;
    if (candidates.length === 1) value = { epochMs: candidates[0], disambiguation: "exact" };
    else if (candidates.length === 0) {
      value = { epochMs: N - Math.min(...offsets), disambiguation: unreachable ? "unreachable" : "gap" };
    } else {
      const pick = fold === "later" ? candidates[candidates.length - 1] : candidates[0];
      value = { epochMs: pick, disambiguation: unreachable ? "unreachable" : "fold" };
    }
    value = Object.freeze(value);
    civilInstantCache.set(key, value);
    return value;
  }
  function utcToCivil(epochMs, zone) {
    const c = instantToCivil(epochMs, zone);
    return `${c.date}T${c.time}`;
  }
  function naiveCivilMs(civilDateTime) {
    return naiveMs(civilDateTime.slice(0, 10), civilDateTime.slice(11, 16));
  }
  function civilSpanToInstants(start, end, zone) {
    const s = civilToInstant(start.slice(0, 10), start.slice(11, 16), zone);
    let endCivil = end;
    if (s.disambiguation === "gap" || s.disambiguation === "unreachable") {
      const shift2 = Math.round((naiveCivilMs(utcToCivil(s.epochMs, zone)) - naiveCivilMs(start)) / 6e4);
      endCivil = shiftCivil(end, shift2);
    }
    const e = endCivil === start ? s : civilToInstant(endCivil.slice(0, 10), endCivil.slice(11, 16), zone);
    return { startMs: s.epochMs, endMs: e.epochMs, disambiguation: s.disambiguation };
  }
  function isLaterFold(epochMs, zone) {
    const c = instantToCivil(epochMs, zone);
    const r = civilToInstant(c.date, c.time, zone);
    return r.disambiguation === "fold" && r.epochMs < Math.floor(epochMs / 6e4) * 6e4;
  }
  function moveSpan(startMs, endMs, fromZone, toZone, deltaMinutes = 0) {
    const wanted = (ms) => shiftCivil(utcToCivil(ms, fromZone), deltaMinutes);
    const resolve = (civil, fromMs) => civilToInstant(
      civil.slice(0, 10),
      civil.slice(11, 16),
      toZone,
      isLaterFold(fromMs, fromZone) ? "later" : "earlier"
    );
    const startCivil = wanted(startMs);
    const s = resolve(startCivil, startMs);
    const start = utcToCivil(s.epochMs, toZone);
    if (endMs === null || endMs === void 0) {
      return { startMs: s.epochMs, endMs: null, start, end: null, exact: start === startCivil };
    }
    const endWanted = wanted(endMs);
    const length = Math.max(6e4, endMs - startMs);
    let eMs = start === startCivil ? resolve(endWanted, endMs).epochMs : s.epochMs + length;
    if (eMs <= s.epochMs) eMs = s.epochMs + length;
    const end = utcToCivil(eMs, toZone);
    return { startMs: s.epochMs, endMs: eMs, start, end, exact: start === startCivil && end === endWanted };
  }
  function todayInZone(zone, nowMs = Date.now()) {
    return instantToCivil(nowMs, zone).date;
  }
  function zoneLabel(epochMs, zone) {
    if (fixedOffsetMinutes(zone) !== null) return `UTC${zone}`;
    const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
    const part = f.formatToParts(new Date(epochMs)).find((p) => p.type === "timeZoneName");
    return part ? part.value : zone;
  }
  var ZONE_ALIASES = Object.freeze({
    "Asia/Kyiv": "Europe/Kiev",
    "Asia/Kolkata": "Asia/Calcutta",
    "Asia/Kathmandu": "Asia/Katmandu",
    "US/Eastern": "America/New_York",
    "Pacific/Kanton": "Pacific/Enderbury",
    "Europe/Uzhgorod": "Europe/Kiev",
    Reykjavik: "Atlantic/Reykjavik",
    "Etc/UTC": "UTC"
  });
  function resolveZone(stored, fallbackZone = deviceZone()) {
    const requested = typeof stored === "string" ? stored : "";
    if (fixedOffsetMinutes(requested) !== null) return { zone: requested, source: "stored", requested };
    if (isValidZone(requested)) {
      const canonical = canonicalZoneName(requested) ?? requested;
      return { zone: requested, source: canonical === requested ? "stored" : "canonical", requested };
    }
    const alias = ZONE_ALIASES[requested];
    if (alias && isValidZone(alias)) {
      return { zone: alias, source: "alias", requested };
    }
    return { zone: fallbackZone, source: "device", requested };
  }

  // src/calloy/project.js
  var ANCHOR_KEYS = Object.freeze(["localStart", "localEnd", "localDue"]);
  function isTaskItem(item) {
    return item !== null && typeof item === "object" && Object.prototype.hasOwnProperty.call(item, "due");
  }
  function isInstantValue(value) {
    return typeof value === "string" && isValidInstant(value);
  }
  function hasTimedBase(item, kind) {
    if (kind === "task") return isInstantValue(item?.due);
    return item?.allDay !== true;
  }
  function needsZone(item, kind) {
    if (hasTimedBase(item, kind)) return true;
    const overrides = item?.overrides;
    if (!overrides || typeof overrides !== "object") return false;
    for (const patch of Object.values(overrides)) {
      if (!patch || typeof patch !== "object") continue;
      for (const k of kind === "task" ? ["due"] : ["start", "end"]) {
        if (isInstantValue(patch[k])) return true;
      }
    }
    return false;
  }
  function anchorStart(item, kind) {
    const r = item?.recurrence;
    if (!r) return null;
    const v = kind === "task" ? r.localDue : r.localStart;
    return isValidCivilDateTime(v) ? v : null;
  }
  function baseInstant(item, kind) {
    const v = kind === "task" ? item?.due : item?.start;
    return isInstantValue(v) ? v : null;
  }
  function placementZone(item, kind, fallbackZone) {
    const requested = typeof item?.zone === "string" && item.zone.length > 0 ? item.zone : null;
    if (requested === null) return { zone: fallbackZone, status: "none", requested };
    const r = resolveZone(requested, null);
    if (r.source === "stored" || r.source === "canonical") return { zone: r.zone, status: "ok", requested };
    if (r.source === "alias") return { zone: r.zone, status: "alias", requested };
    const anchor = anchorStart(item, kind);
    const instant = baseInstant(item, kind);
    if (anchor && instant) {
      const offsetMinutes = Math.round((naiveCivilMs(anchor) - parseInstant(instant)) / 6e4);
      return { zone: fixedOffsetZone(offsetMinutes), status: "fixed", requested };
    }
    return { zone: fallbackZone, status: "standin", requested };
  }
  function ruleOf(recurrence) {
    if (!recurrence || typeof recurrence !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(recurrence)) if (!ANCHOR_KEYS.includes(k)) out[k] = v;
    return out;
  }
  function projectPatch(patch, kind, zone) {
    if (!patch || typeof patch !== "object") return { patch, pins: {} };
    const out = { ...patch };
    const pins = {};
    if (kind === "task") {
      if ("due" in out) {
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
    for (const k of ["start", "end"]) {
      if (isInstantValue(out[k])) {
        const ms = parseInstant(out[k]);
        out[k] = utcToCivil(ms, zone);
        pins[k] = ms;
      }
    }
    return { patch: out, pins };
  }
  var memo = /* @__PURE__ */ new WeakMap();
  function projectItem(item, kind, fallbackZone) {
    let byZone = memo.get(item);
    if (byZone && byZone.has(fallbackZone)) return byZone.get(fallbackZone);
    const p = buildProjection(item, kind, fallbackZone);
    if (!byZone) {
      byZone = /* @__PURE__ */ new Map();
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
    const anchor = item.recurrence && typeof item.recurrence === "object" ? item.recurrence : null;
    const isSeries = Boolean(anchor || Array.isArray(item.rdates) && item.rdates.length > 0);
    if (kind === "task") {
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
        for (const k of ["start", "end"]) {
          if (isInstantValue(item[k])) {
            const ms = parseInstant(item[k]);
            civil[k] = utcToCivil(ms, zone);
            if (!isSeries) basePins[k] = ms;
          }
        }
      }
    }
    const patchPins = /* @__PURE__ */ new WeakMap();
    if (item.overrides && typeof item.overrides === "object" && !Array.isArray(item.overrides)) {
      const overrides = {};
      for (const [key, patch] of Object.entries(item.overrides)) {
        const projected = projectPatch(patch, kind, zone);
        overrides[key] = projected.patch;
        if (projected.patch && typeof projected.patch === "object") patchPins.set(projected.patch, projected.pins);
      }
      civil.overrides = overrides;
    }
    return Object.freeze({ item: civil, zone, zoneStatus: placed.status, basePins, patchPins });
  }

  // src/calloy/rule.js
  var MAX_RULE_INTEGER = 2147483647;
  var RULE_KEYS = Object.freeze(["freq", "interval", "byMonth", "byMonthDay", "byDay", "wkst", "count", "until"]);
  var CANONICAL_WEEKDAYS = Object.freeze(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
  var FUTURE_KEYS = ["bySetPos", "byYearDay", "byWeekNo", "byHour", "byMinute", "bySecond"];
  var FUTURE_FREQS = ["hourly", "minutely", "secondly"];
  var SUPPORTED_FREQS = ["daily", "weekly", "monthly", "yearly"];
  var WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  var WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var RE_ORDINAL_WEEKDAY = /^([+-]?\d{1,2})(SU|MO|TU|WE|TH|FR|SA)$/;
  var MAX_ORD = dayOrdinal("9999-12-31");
  var MS_PER_DAY2 = 864e5;
  var DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  var hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  var pad22 = (n) => String(n).padStart(2, "0");
  var isLeapYear = (y) => y % 4 === 0 && y % 100 !== 0 || y % 400 === 0;
  var daysInMonth2 = (y, m) => m === 2 && isLeapYear(y) ? 29 : DAYS_IN_MONTH[m];
  function ymdOf(dateStr) {
    return { y: Number(dateStr.slice(0, 4)), m: Number(dateStr.slice(5, 7)), d: Number(dateStr.slice(8, 10)) };
  }
  function ordFromYmd(y, m, d) {
    return dayOrdinal(`${String(y).padStart(4, "0")}-${pad22(m)}-${pad22(d)}`);
  }
  function parseByDayToken(token) {
    if (WEEKDAYS.includes(token)) return { pos: null, wd: WEEKDAYS.indexOf(token), canonical: token };
    const m = RE_ORDINAL_WEEKDAY.exec(token);
    if (!m) return null;
    const pos = Number(m[1]);
    if (!Number.isInteger(pos) || pos === 0) return null;
    return { pos, wd: WEEKDAYS.indexOf(m[2]), canonical: `${pos}${m[2]}` };
  }
  function compareByDayTokens(a, b) {
    const pa = parseByDayToken(a);
    const pb = parseByDayToken(b);
    const posA = pa.pos ?? 0;
    const posB = pb.pos ?? 0;
    if (posA !== posB) return posA - posB;
    return canonicalRank(WEEKDAYS[pa.wd]) - canonicalRank(WEEKDAYS[pb.wd]);
  }
  function weekdayOf(ord) {
    return ((ord % 7 + 7) % 7 + 4) % 7;
  }
  function weekStartOf(ord, wkst) {
    return ord - (weekdayOf(ord) - wkst + 7) % 7;
  }
  var canonicalRank = (token) => (WEEKDAYS.indexOf(token) + 6) % 7;
  function dailyCycle(anchorWeekday, interval, daySet) {
    const cycle = interval % 7 === 0 ? 1 : 7;
    const hits = [];
    for (let k = 1; k <= cycle; k++) {
      if (daySet[(anchorWeekday + interval % 7 * k) % 7]) hits.push(k);
    }
    return { cycle, hits };
  }
  function checkAnchor(anchor) {
    if (!anchor || typeof anchor !== "object") {
      throw new CalendarError("INVALID_DATE", "A repeat rule needs an anchor: { date, time }.", { value: anchor });
    }
    if (!isValidCivilDate(anchor.date)) {
      throw new CalendarError("INVALID_DATE", `\u201C${anchor.date}\u201D is not a valid anchor date.`, { value: anchor.date });
    }
    if (anchor.time !== null && !isValidTime(anchor.time)) {
      throw new CalendarError("INVALID_DATE", "The anchor time must be HH:MM, or null for a date-only series.", { value: anchor.time });
    }
    return { date: anchor.date, time: anchor.time, ord: dayOrdinal(anchor.date) };
  }
  function checkRule(raw, anchor) {
    const a = checkAnchor(anchor);
    if (raw === null || raw === void 0) return { rule: null, problems: [] };
    const problems = [];
    const fail = (code, field, message) => problems.push({ code, field, message, fatal: true });
    const note = (code, field, message) => problems.push({ code, field, message, fatal: false });
    if (typeof raw !== "object" || Array.isArray(raw)) {
      fail("invalid_type", null, "A repeat rule must be an object.");
      return { rule: null, problems };
    }
    const has2 = (key) => hasOwn(raw, key) && raw[key] !== void 0;
    for (const key of Object.keys(raw)) {
      if (raw[key] === void 0 || RULE_KEYS.includes(key)) continue;
      if (FUTURE_KEYS.includes(key)) fail("unsupported", key, `Repeat rules don't support \u201C${key}\u201D yet.`);
      else fail("unknown_key", key, `\u201C${key}\u201D isn't part of a repeat rule.`);
    }
    let freq = null;
    if (!has2("freq")) fail("missing", "freq", "A repeat rule needs a frequency.");
    else if (typeof raw.freq !== "string") fail("invalid_type", "freq", "The frequency must be a string.");
    else if (SUPPORTED_FREQS.includes(raw.freq)) freq = raw.freq;
    else if (FUTURE_FREQS.includes(raw.freq)) fail("unsupported", "freq", `Repeating \u201C${raw.freq}\u201D isn't supported yet. Use daily, weekly, monthly, or yearly.`);
    else fail("invalid_value", "freq", `\u201C${raw.freq}\u201D isn't a frequency. Use daily, weekly, monthly, or yearly.`);
    const positive = (field, label) => {
      const v = raw[field];
      if (typeof v !== "number") fail("invalid_type", field, `The ${label} must be a number.`);
      else if (!Number.isInteger(v)) fail("invalid_value", field, `The ${label} must be a whole number.`);
      else if (v < 1 || v > MAX_RULE_INTEGER) fail("out_of_range", field, `The ${label} must be from 1 to ${MAX_RULE_INTEGER}.`);
      else return v;
      return null;
    };
    const interval = has2("interval") ? positive("interval", "repeat interval") : 1;
    let byMonth = null;
    if (has2("byMonth")) {
      const list = raw.byMonth;
      if (freq && freq !== "yearly") {
        fail("unsupported", "byMonth", "Months (byMonth) are only supported on yearly repeat rules.");
      } else if (!Array.isArray(list)) {
        fail("invalid_type", "byMonth", "The months must be a list of numbers from 1 to 12.");
      } else if (list.length === 0) {
        fail("invalid_value", "byMonth", "Pick at least one month.");
      } else {
        const seen = /* @__PURE__ */ new Set();
        let ok = true;
        for (const m of list) {
          if (typeof m !== "number") {
            ok = false;
            fail("invalid_type", "byMonth", "Each month must be a number from 1 to 12.");
            break;
          }
          if (!Number.isInteger(m) || m < 1 || m > 12) {
            ok = false;
            fail("out_of_range", "byMonth", `Month \u201C${m}\u201D must be a whole number from 1 to 12.`);
            break;
          }
          seen.add(m);
        }
        if (ok) byMonth = [...seen].sort((x, y) => x - y);
      }
    }
    let byMonthDay = null;
    if (has2("byMonthDay")) {
      const list = raw.byMonthDay;
      if (freq && freq !== "monthly" && freq !== "yearly") {
        fail("unsupported", "byMonthDay", "Month days (byMonthDay) are only supported on monthly and yearly repeat rules.");
      } else if (!Array.isArray(list)) {
        fail("invalid_type", "byMonthDay", "The month days must be a list of numbers such as [1, 15, -1].");
      } else if (list.length === 0) {
        fail("invalid_value", "byMonthDay", "Pick at least one day of the month.");
      } else {
        const seen = /* @__PURE__ */ new Set();
        let ok = true;
        for (const d of list) {
          if (typeof d !== "number") {
            ok = false;
            fail("invalid_type", "byMonthDay", "Each month day must be a whole number.");
            break;
          }
          if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
            ok = false;
            fail("out_of_range", "byMonthDay", `Month day \u201C${d}\u201D must be from -31 to 31 (not 0).`);
            break;
          }
          seen.add(d);
        }
        if (ok) byMonthDay = [...seen].sort((x, y) => x - y);
      }
    }
    const allowOrdinalByDay = freq === "monthly" || freq === "yearly";
    const maxByDayPos = freq === "yearly" && !byMonth ? 53 : 5;
    let byDay = null;
    if (has2("byDay")) {
      const list = raw.byDay;
      if (!Array.isArray(list)) fail("invalid_type", "byDay", 'The weekdays must be a list such as ["MO", "WE"].');
      else if (list.length === 0) fail("invalid_value", "byDay", "Pick at least one weekday.");
      else {
        const seen = /* @__PURE__ */ new Set();
        let ok = true;
        for (const token of list) {
          if (typeof token !== "string") {
            ok = false;
            fail("invalid_type", "byDay", 'Each weekday must be a string such as "MO".');
            break;
          }
          if (WEEKDAYS.includes(token)) {
            seen.add(token);
            continue;
          }
          if (RE_ORDINAL_WEEKDAY.test(token)) {
            if (!allowOrdinalByDay) {
              ok = false;
              fail("unsupported", "byDay", `Numbered weekdays such as \u201C${token}\u201D aren't supported on ${freq || "this"} rules.`);
              break;
            }
            const parsed = parseByDayToken(token);
            if (!parsed || Math.abs(parsed.pos) > maxByDayPos) {
              ok = false;
              fail("out_of_range", "byDay", `Numbered weekday \u201C${token}\u201D is out of range.`);
              break;
            }
            seen.add(parsed.canonical);
            continue;
          }
          ok = false;
          fail("invalid_value", "byDay", `\u201C${token}\u201D isn't a weekday. Use MO, TU, WE, TH, FR, SA or SU.`);
          break;
        }
        if (ok) byDay = [...seen].sort(compareByDayTokens);
      }
    }
    let wkst = "MO";
    if (has2("wkst")) {
      if (typeof raw.wkst !== "string") fail("invalid_type", "wkst", 'The week start must be a string such as "SU".');
      else if (!WEEKDAYS.includes(raw.wkst)) fail("invalid_value", "wkst", `\u201C${raw.wkst}\u201D isn't a weekday. Use MO, TU, WE, TH, FR, SA or SU.`);
      else wkst = raw.wkst;
    }
    const count = has2("count") ? positive("count", "repeat count") : null;
    let until = null;
    if (has2("until")) {
      const v = raw.until;
      if (typeof v !== "string") fail("invalid_type", "until", "The end must be a date or a UTC time string.");
      else if (isValidCivilDate(v)) {
        if (dayOrdinal(v) < a.ord) fail("until_before_start", "until", "The repeats end before the first one starts.");
        else until = v;
      } else if (isValidInstant(v)) {
        if (a.time === null) {
          fail("until_instant_untimed", "until", "An item without a time of day can only end on a date.");
        } else if (dayOrdinal(v.slice(0, 10)) <= a.ord - 2) {
          fail("until_before_start", "until", "The repeats end before the first one starts.");
        } else until = v;
      } else {
        fail("invalid_value", "until", `\u201C${v}\u201D isn't a date (YYYY-MM-DD) or a UTC time (YYYY-MM-DDTHH:MM:SSZ).`);
      }
    }
    if (has2("count") && has2("until")) {
      fail("count_and_until", "until", "A repeat rule ends after a number of times or on a date, not both.");
    }
    if (problems.some((p) => p.fatal)) return { rule: null, problems };
    const anchorWeekday = weekdayOf(a.ord);
    const anchorYmd = ymdOf(a.date);
    const rule = { freq, interval };
    if (freq === "weekly") {
      rule.byDay = byDay ?? [WEEKDAYS[anchorWeekday]];
    } else if (freq === "daily") {
      if (byDay) rule.byDay = byDay;
    } else if (freq === "monthly") {
      if (byMonthDay) rule.byMonthDay = byMonthDay;
      else if (!byDay) rule.byMonthDay = [anchorYmd.d];
      if (byDay) rule.byDay = byDay;
    } else if (freq === "yearly") {
      if (byMonth) rule.byMonth = byMonth;
      else if (!byDay && !byMonthDay) rule.byMonth = [anchorYmd.m];
      if (byMonthDay) rule.byMonthDay = byMonthDay;
      else if (!byDay) rule.byMonthDay = [anchorYmd.d];
      if (byDay) rule.byDay = byDay;
    }
    if (wkst !== "MO") rule.wkst = wkst;
    if (count !== null) rule.count = count;
    if (until !== null) rule.until = until;
    if ((freq === "daily" || freq === "weekly") && rule.byDay && !rule.byDay.includes(WEEKDAYS[anchorWeekday])) {
      note(
        "anchor_mismatch",
        "byDay",
        `The series starts on a ${WEEKDAY_NAMES[anchorWeekday]}, which the rule doesn't pick. That first day still counts as occurrence 1.`
      );
    }
    if (freq === "daily" && rule.byDay) {
      const daySet = WEEKDAYS.map((t) => rule.byDay.includes(t));
      if (dailyCycle(anchorWeekday, interval, daySet).hits.length === 0) {
        note("no_repeats", "byDay", `Repeating every ${interval} days never lands on a picked weekday, so only the first occurrence happens.`);
      }
    }
    return { rule, problems };
  }
  function makePattern(rule, baseOrd) {
    const { interval } = rule;
    const daySet = WEEKDAYS.map((t) => rule.byDay ? rule.byDay.includes(t) : true);
    const fits = (steps) => steps <= Math.floor((MAX_ORD - baseOrd) / interval);
    if (rule.freq === "daily") {
      const { cycle, hits } = rule.byDay ? dailyCycle(weekdayOf(baseOrd), interval, daySet) : { cycle: 1, hits: [1] };
      const stepHits = (step) => daySet[weekdayOf(baseOrd + step * interval)];
      return {
        matches(ord) {
          if (ord === baseOrd) return true;
          return ord > baseOrd && (ord - baseOrd) % interval === 0 && daySet[weekdayOf(ord)];
        },
        nth(n) {
          const r = n - 1;
          if (r === 0 || hits.length === 0) return baseOrd;
          const steps = Math.floor((r - 1) / hits.length) * cycle + hits[(r - 1) % hits.length];
          return fits(steps) ? baseOrd + steps * interval : Infinity;
        },
        prev(x) {
          if (x <= baseOrd || hits.length === 0) return baseOrd;
          const top = Math.floor((x - baseOrd) / interval);
          for (let step = top; step >= 1 && step > top - cycle; step--) {
            if (stepHits(step)) return baseOrd + step * interval;
          }
          return baseOrd;
        }
      };
    }
    if (rule.freq === "monthly" || rule.freq === "yearly") {
      const anchorYmd = ymdOf(civilDateFromOrdinal(baseOrd));
      const parsedByDay = (rule.byDay ?? []).map(parseByDayToken);
      const monthHits = (y, m) => {
        if (y < 1 || y > 9999) return [];
        const dim = daysInMonth2(y, m);
        const firstOrd = ordFromYmd(y, m, 1);
        const firstWd = weekdayOf(firstOrd);
        let dayNums = null;
        if (rule.byMonthDay) {
          const set = /* @__PURE__ */ new Set();
          for (const d of rule.byMonthDay) {
            const resolved = d > 0 ? d : dim + 1 + d;
            if (resolved >= 1 && resolved <= dim) set.add(resolved);
          }
          dayNums = set;
        }
        if (parsedByDay.length > 0) {
          const set = /* @__PURE__ */ new Set();
          for (const { pos, wd } of parsedByDay) {
            const firstMatch = 1 + (wd - firstWd + 7) % 7;
            if (pos === null) {
              for (let d = firstMatch; d <= dim; d += 7) set.add(d);
            } else if (pos > 0) {
              const d = firstMatch + (pos - 1) * 7;
              if (d <= dim) set.add(d);
            } else {
              const lastMatch = firstMatch + Math.floor((dim - firstMatch) / 7) * 7;
              const d = lastMatch + (pos + 1) * 7;
              if (d >= 1) set.add(d);
            }
          }
          dayNums = dayNums ? new Set([...dayNums].filter((d) => set.has(d))) : set;
        }
        if (!dayNums || dayNums.size === 0) return [];
        return [...dayNums].sort((a, b) => a - b).map((d) => firstOrd + d - 1);
      };
      const yearHits = (y) => {
        if (y < 1 || y > 9999) return [];
        if (rule.byMonth) {
          const out2 = [];
          for (const m of rule.byMonth) out2.push(...monthHits(y, m));
          return out2;
        }
        if (rule.byDay) {
          const firstOrd = ordFromYmd(y, 1, 1);
          const diy = isLeapYear(y) ? 366 : 365;
          const firstWd = weekdayOf(firstOrd);
          const set = /* @__PURE__ */ new Set();
          for (const { pos, wd } of parsedByDay) {
            const firstMatch = (wd - firstWd + 7) % 7;
            if (pos === null) {
              for (let off = firstMatch; off < diy; off += 7) set.add(firstOrd + off);
            } else if (pos > 0) {
              const off = firstMatch + (pos - 1) * 7;
              if (off < diy) set.add(firstOrd + off);
            } else {
              const lastMatch = firstMatch + Math.floor((diy - 1 - firstMatch) / 7) * 7;
              const off = lastMatch + (pos + 1) * 7;
              if (off >= 0) set.add(firstOrd + off);
            }
          }
          let hits = [...set].sort((a, b) => a - b);
          if (rule.byMonthDay) {
            hits = hits.filter((ord) => {
              const { y: hy, m: hm, d: hd } = ymdOf(civilDateFromOrdinal(ord));
              const dim = daysInMonth2(hy, hm);
              return rule.byMonthDay.some((bmd) => bmd > 0 ? hd === bmd : hd === dim + 1 + bmd);
            });
          }
          return hits;
        }
        const out = [];
        for (let m = 1; m <= 12; m++) out.push(...monthHits(y, m));
        return out;
      };
      const hitsForPeriod = (p) => {
        if (rule.freq === "monthly") {
          const mIdx = anchorYmd.y * 12 + (anchorYmd.m - 1) + p * interval;
          const y2 = Math.floor(mIdx / 12);
          const m = mIdx % 12 + 1;
          return y2 > 9999 ? null : monthHits(y2, m);
        }
        const y = anchorYmd.y + p * interval;
        return y > 9999 ? null : yearHits(y);
      };
      const periodOfOrd = (ord) => {
        const { y, m } = ymdOf(civilDateFromOrdinal(ord));
        if (rule.freq === "monthly") {
          const diff2 = y * 12 + (m - 1) - (anchorYmd.y * 12 + (anchorYmd.m - 1));
          return diff2 < 0 ? { p: -1, exact: false } : { p: Math.floor(diff2 / interval), exact: diff2 % interval === 0 };
        }
        const diff = y - anchorYmd.y;
        return diff < 0 ? { p: -1, exact: false } : { p: Math.floor(diff / interval), exact: diff % interval === 0 };
      };
      return {
        matches(ord) {
          if (ord === baseOrd) return true;
          if (ord < baseOrd || ord > MAX_ORD) return false;
          const { p, exact } = periodOfOrd(ord);
          if (!exact || p < 0) return false;
          const hits = hitsForPeriod(p);
          return hits !== null && hits.includes(ord);
        },
        nth(n) {
          let rem = n - 1;
          if (rem === 0) return baseOrd;
          const maxPerPeriod = rule.freq === "monthly" ? 31 : 366;
          const maxPeriods = rule.freq === "monthly" ? Math.floor((9999 * 12 + 11 - (anchorYmd.y * 12 + (anchorYmd.m - 1))) / interval) : Math.floor((9999 - anchorYmd.y) / interval);
          if (rem > (maxPeriods + 1) * maxPerPeriod) return Infinity;
          const hits0 = hitsForPeriod(0);
          if (hits0 === null) return Infinity;
          for (const ord of hits0) {
            if (ord <= baseOrd) continue;
            rem -= 1;
            if (rem === 0) return ord > MAX_ORD ? Infinity : ord;
          }
          const gcd = (a, b) => {
            while (b) {
              const t = a % b;
              a = b;
              b = t;
            }
            return a;
          };
          const simpleMonthly = rule.freq === "monthly" && !rule.byDay && Array.isArray(rule.byMonthDay) && !rule.byMonthDay.some((d) => d === 29 || d === -29) && (rule.byMonthDay.every((d) => d > 0) || rule.byMonthDay.every((d) => d < 0));
          const baseCycle = simpleMonthly ? 12 : rule.freq === "monthly" ? 4800 : 400;
          const cyclePeriods = baseCycle / gcd(baseCycle, interval);
          let p = 1;
          if (maxPeriods > cyclePeriods * 2 && rem > cyclePeriods) {
            let cycleHits = 0;
            for (let i = 0; i < cyclePeriods && p + i <= maxPeriods; i++) {
              const hits = hitsForPeriod(p + i);
              if (hits === null) return Infinity;
              if (rem <= hits.length) {
                const ord = hits[rem - 1];
                return ord > MAX_ORD ? Infinity : ord;
              }
              rem -= hits.length;
              cycleHits += hits.length;
            }
            p += cyclePeriods;
            if (cycleHits === 0) return Infinity;
            const fullCycles = Math.floor((rem - 1) / cycleHits);
            if (fullCycles > 0) {
              p += fullCycles * cyclePeriods;
              rem -= fullCycles * cycleHits;
              if (p > maxPeriods) return Infinity;
            }
          }
          for (; p <= maxPeriods; p++) {
            const hits = hitsForPeriod(p);
            if (hits === null) return Infinity;
            if (rem > hits.length) {
              rem -= hits.length;
              continue;
            }
            const ord = hits[rem - 1];
            return ord > MAX_ORD ? Infinity : ord;
          }
          return Infinity;
        },
        prev(x) {
          if (x <= baseOrd) return baseOrd;
          const clamped = Math.min(x, MAX_ORD);
          const { p: startP } = periodOfOrd(clamped);
          for (let p = startP; p >= 0; p--) {
            const hits = hitsForPeriod(p);
            if (!hits) continue;
            for (let i = hits.length - 1; i >= 0; i--) {
              const ord = hits[i];
              if (ord <= clamped && (p > 0 || ord > baseOrd)) return ord;
            }
          }
          return baseOrd;
        }
      };
    }
    const wkst = WEEKDAYS.indexOf(rule.wkst ?? "MO");
    const week0 = weekStartOf(baseOrd, wkst);
    const offsets = rule.byDay.map((t) => (WEEKDAYS.indexOf(t) - wkst + 7) % 7).sort((x, y) => x - y);
    const later = offsets.filter((o) => week0 + o > baseOrd);
    const k = offsets.length;
    const lastInWeek = (w, x) => {
      for (let i = k - 1; i >= 0; i--) {
        const ord = week0 + 7 * w + offsets[i];
        if (ord <= x && (w > 0 || ord > baseOrd)) return ord;
      }
      return null;
    };
    return {
      matches(ord) {
        if (ord === baseOrd) return true;
        if (ord < baseOrd || !daySet[weekdayOf(ord)]) return false;
        return (weekStartOf(ord, wkst) - week0) / 7 % interval === 0;
      },
      nth(n) {
        const r = n - 1;
        if (r === 0) return baseOrd;
        if (r <= later.length) {
          const week0Ord = week0 + later[r - 1];
          return week0Ord > MAX_ORD ? Infinity : week0Ord;
        }
        const rest = r - later.length;
        const periods = Math.ceil(rest / k);
        if (periods > Math.floor((MAX_ORD - week0) / (7 * interval))) return Infinity;
        const ord = week0 + 7 * interval * periods + offsets[rest - (periods - 1) * k - 1];
        return ord > MAX_ORD ? Infinity : ord;
      },
      prev(x) {
        if (x <= baseOrd) return baseOrd;
        const weeks = Math.floor((x - week0) / 7);
        const w = weeks - weeks % interval;
        const here = lastInWeek(w, x);
        if (here !== null) return here;
        if (w > 0) return lastInWeek(w - interval, x) ?? baseOrd;
        return baseOrd;
      }
    };
  }
  function compileRule(rule, anchor, zone = null) {
    const a = checkAnchor(anchor);
    const checked = checkRule(rule, anchor);
    if (checked.rule === null) {
      const first = checked.problems.find((p) => p.fatal);
      throw new CalendarError(
        "INVALID_DOCUMENT",
        first ? `This repeat rule can't be used: ${first.message}` : "There is no repeat rule to compile.",
        { problems: checked.problems }
      );
    }
    const canonical = checked.rule;
    const baseOrd = a.ord;
    const pattern = makePattern(canonical, baseOrd);
    const problems = [];
    let lastOrd = null;
    if (canonical.count !== void 0) {
      lastOrd = pattern.nth(canonical.count);
    } else if (canonical.until !== void 0 && canonical.until.length === 10) {
      lastOrd = pattern.prev(dayOrdinal(canonical.until));
    } else if (canonical.until !== void 0) {
      const untilMs = parseInstant(canonical.until);
      const startMs = (ord) => civilToInstant(civilDateFromOrdinal(ord), a.time, zone).epochMs;
      if (startMs(baseOrd) > untilMs) {
        problems.push({
          code: "until_before_start",
          field: "until",
          message: "The repeats end before the first one starts.",
          fatal: true
        });
        lastOrd = baseOrd;
      } else {
        const utcOrd = Math.floor(untilMs / MS_PER_DAY2);
        let ord = pattern.prev(Math.min(utcOrd + 2, MAX_ORD));
        while (ord > baseOrd && startMs(ord) > untilMs) ord = pattern.prev(ord - 1);
        lastOrd = ord;
      }
    }
    const inTerm = (civilStart) => {
      if (typeof civilStart !== "string") return false;
      const date = civilStart.slice(0, 10);
      if (!isValidCivilDate(date)) return false;
      const ord = dayOrdinal(date);
      return ord >= baseOrd && (lastOrd === null || ord <= lastOrd);
    };
    const matches = (ord) => Number.isInteger(ord) && pattern.matches(ord);
    return Object.freeze({ rule: canonical, baseOrd, lastOrd, matches, inTerm, problems: Object.freeze(problems) });
  }
  function ruleSignature(rule, anchor, zone = null) {
    if (rule === null || rule === void 0) return "none";
    const { rule: r, lastOrd } = compileRule(rule, anchor, zone);
    const parts = [`freq=${r.freq}`, `interval=${r.interval}`];
    if (r.byMonth) parts.push(`byMonth=${r.byMonth.join(",")}`);
    if (r.byMonthDay) parts.push(`byMonthDay=${r.byMonthDay.join(",")}`);
    if (r.byDay) parts.push(`byDay=${r.byDay.join(",")}`);
    if (r.freq === "weekly" && r.interval > 1) parts.push(`wkst=${r.wkst ?? "MO"}`);
    if (lastOrd === null) parts.push("end=never");
    else if (lastOrd === Infinity) parts.push(`end=count:${r.count}`);
    else parts.push(`end=${civilDateFromOrdinal(lastOrd)}`);
    return parts.join(";");
  }

  // src/calloy/doc.js
  var LIMITS = Object.freeze({
    maxSerializedBytes: 50 * 1024 * 1024,
    maxItems: 25e3,
    maxCategories: 40,
    maxOccurrencesInView: 800,
    maxExpansionCandidates: 5e3,
    expansionLookaheadDays: 7,
    agendaHorizonDays: 30,
    maxExdatesPerItem: 500,
    maxRdatesPerItem: 500,
    maxOverridesPerItem: 500
  });
  function resolveLimit(value, fallback) {
    return Number.isInteger(value) && value >= 1 ? value : fallback;
  }
  var DEFAULT_SETTINGS = Object.freeze({
    timezone: null,
    // resolved + written at creation (spec §3.2)
    firstDayOfWeek: 0,
    defaultView: "month",
    dayStartHour: 0,
    // full day by default (spec §3.2): the grid scrolls through all 24 hours
    dayEndHour: 24,
    slotMinutes: 15,
    termStart: null,
    termEnd: null,
    hideCompleted: false,
    zoneDisplay: "document",
    locale: null
  });
  var VIEWS = ["month", "week", "day", "agenda"];
  var SLOT_MINUTES = [5, 10, 15, 20, 30, 60];
  var RE_SECONDS_SUFFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
  var TOP_KEYS = ["format", "version", "uid", "updatedAt", "settings", "categories", "events", "tasks"];
  var SETTINGS_KEYS = [
    "timezone",
    "firstDayOfWeek",
    "defaultView",
    "dayStartHour",
    "dayEndHour",
    "slotMinutes",
    "termStart",
    "termEnd",
    "hideCompleted",
    "zoneDisplay",
    "locale"
  ];
  var CATEGORY_KEYS = ["id", "name", "color", "order"];
  var EVENT_KEYS = ["id", "title", "description", "location", "url", "status", "transp", "reminders", "categoryId", "color", "start", "end", "zone", "allDay", "recurrence", "rdates", "exdates", "overrides"];
  var TASK_KEYS = ["id", "title", "description", "location", "url", "reminders", "categoryId", "color", "due", "zone", "done", "doneAt", "recurrence", "rdates", "exdates", "overrides", "completions"];
  var RECURRENCE_KEYS = [...RULE_KEYS, ...ANCHOR_KEYS];
  var OVERRIDE_KEYS = ["title", "description", "categoryId", "color", "start", "end", "allDay", "due"];
  var OVERRIDE_KEYS_BY_KIND = Object.freeze({
    event: ["title", "description", "categoryId", "color", "start", "end", "allDay"],
    task: ["title", "description", "categoryId", "color", "due"]
  });
  var RE_INSTANT_INPUT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
  var RE_NOT_UTC_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2})?$/;
  function deepClone(value) {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(deepClone);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepClone(v);
    return out;
  }
  function uuid() {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    if (c && typeof c.getRandomValues === "function") {
      const b = c.getRandomValues(new Uint8Array(16));
      b[6] = b[6] & 15 | 64;
      b[8] = b[8] & 63 | 128;
      const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
      const r = Math.random() * 16 | 0;
      const v = ch === "x" ? r : r & 3 | 8;
      return v.toString(16);
    });
  }
  var idCounter = 0;
  function shortId(prefix) {
    idCounter += 1;
    return `${prefix}_${Math.random().toString(36).slice(2, 8)}${idCounter.toString(36)}`;
  }
  function repair(issues, message, extra = {}) {
    issues.push({ level: "repaired", code: "repaired", message, ...extra });
  }
  function notice(issues, code, message, extra = {}) {
    issues.push({ level: "notice", code, message, ...extra });
  }
  function coerceTitle(raw, issues, itemId) {
    let t = typeof raw === "string" ? raw.trim() : "";
    if (t === "") {
      t = "(untitled)";
      repair(issues, "An item had no title; it is now \u201C(untitled)\u201D.", { itemId });
    } else if (t.length > 200) {
      t = `${t.slice(0, 199)}\u2026`;
      repair(issues, "A title was longer than 200 characters and was shortened.", { itemId });
    }
    return t;
  }
  function coerceDescription(raw, issues, itemId) {
    let d = typeof raw === "string" ? raw : "";
    if (d.length > 4e3) {
      d = d.slice(0, 4e3);
      repair(issues, "A description was longer than 4000 characters and was shortened.", { itemId });
    }
    return d;
  }
  function coerceColor(raw, issues, itemId) {
    if (raw === null || raw === void 0) return null;
    if (isPaletteKey(raw)) return raw;
    repair(issues, `A color \u201C${raw}\u201D is not in the palette; the category color is used instead.`, { itemId });
    return null;
  }
  function coerceCategoryId(raw) {
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  }
  function coerceCivilDateTime(value, issues, path, itemId) {
    if (typeof value !== "string") {
      throw new CalendarError("INVALID_DOCUMENT", `Missing or invalid datetime at ${path}.`, { path, itemId });
    }
    if (hasLiteralOffset(value)) {
      throw new CalendarError(
        "INVALID_DOCUMENT",
        `The datetime at ${path} carries a UTC offset; civil datetimes must be wall-clock with no offset.`,
        { path, itemId, value }
      );
    }
    if (RE_SECONDS_SUFFIX.test(value)) {
      value = value.slice(0, 16);
      repair(issues, "Seconds were dropped from a time; the planner stores minute precision.", { path, itemId });
    }
    if (!isValidCivilDateTime(value)) {
      throw new CalendarError("INVALID_DOCUMENT", `\u201C${value}\u201D at ${path} is not a valid civil datetime.`, { path, itemId, value });
    }
    return value;
  }
  function coerceCivilDate(value, issues, path, itemId) {
    if (!isValidCivilDate(value)) {
      throw new CalendarError("INVALID_DOCUMENT", `Missing or invalid date at ${path}.`, { path, itemId, value });
    }
    return value;
  }
  function readInstant(value) {
    if (typeof value !== "string") return { ok: false, reason: "invalid" };
    const m = RE_INSTANT_INPUT.exec(value);
    if (!m) return { ok: false, reason: RE_NOT_UTC_DATETIME.test(value) ? "civil" : "invalid" };
    if (!isValidCivilDateTime(m[1])) return { ok: false, reason: "invalid" };
    const truncated = m[2] !== "00" || m[3] !== void 0 && /[1-9]/.test(m[3]);
    return { ok: true, value: `${m[1]}:00Z`, truncated };
  }
  var SECONDS_DROPPED = "Seconds were dropped from a time; the planner stores minute precision.";
  function coerceInstant(value, issues, path, itemId) {
    const r = readInstant(value);
    if (!r.ok) {
      if (r.reason === "civil") {
        throw new CalendarError("INVALID_DOCUMENT", `The time at ${path} must be a UTC instant ending in Z (found \u201C${value}\u201D).`, { path, itemId, value });
      }
      throw new CalendarError("INVALID_DOCUMENT", `Missing or invalid instant at ${path}.`, { path, itemId, value });
    }
    if (r.truncated) repair(issues, SECONDS_DROPPED, { path, itemId });
    return r.value;
  }
  function rawNeedsZone(raw, kind) {
    if (kind === "event" ? raw.allDay !== true : readInstant(raw.due).ok) return true;
    const overrides = raw.overrides;
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return false;
    return Object.values(overrides).some((patch) => patch && typeof patch === "object" && (kind === "event" ? ["start", "end"] : ["due"]).some((k) => readInstant(patch[k]).ok));
  }
  function normalizeItemZone(raw, required, issues, itemId, ctx) {
    if (typeof raw === "string" && raw.length > 0) {
      if (required) {
        const r = resolveZone(raw, null);
        if (r.source === "device") {
          notice(issues, "tz_unknown", `Unknown time zone \u201C${raw}\u201D on an item; its stored times are kept exactly.`, { itemId });
        } else if (r.source === "alias") {
          notice(issues, "tz_alias", `Time zone \u201C${raw}\u201D was read as ${r.zone}.`, { itemId });
        }
      }
      return raw;
    }
    const present = raw !== void 0 && raw !== null;
    if (required) {
      repair(issues, present ? "An item\u2019s time zone was not a zone name; the planner\u2019s zone was used." : "A timed item had no time zone; the planner\u2019s zone was used.", { itemId });
      return ctx.timezone;
    }
    if (present) repair(issues, "An item\u2019s time zone was not a zone name; it was dropped.", { itemId });
    return void 0;
  }
  function readAnchorValue(value, issues, path, itemId) {
    if (typeof value !== "string") return null;
    if (RE_SECONDS_SUFFIX.test(value) && isValidCivilDateTime(value.slice(0, 16))) {
      repair(issues, SECONDS_DROPPED, { path, itemId });
      return value.slice(0, 16);
    }
    return isValidCivilDateTime(value) ? value : null;
  }
  function civilAnchor(civil) {
    return { date: civil.slice(0, 10), time: civil.slice(11, 16) };
  }
  function reportForeignAnchors(rawRec, allowed, issues, itemId) {
    for (const k of ANCHOR_KEYS) {
      if (!allowed.includes(k) && rawRec[k] !== void 0) {
        repair(issues, `A repeat rule carried \u201C${k}\u201D, which this item does not use; it was dropped.`, { itemId });
      }
    }
  }
  function reconcileSeriesInstants(out, kind, issues, ctx) {
    const placed = placementZone(out, kind, ctx.calendarZone);
    if (placed.status !== "ok" && placed.status !== "alias") return;
    const r = out.recurrence;
    let changed = false;
    if (kind === "event") {
      const span = civilSpanToInstants(r.localStart, r.localEnd, placed.zone);
      const start = formatInstant(span.startMs);
      const end = formatInstant(span.endMs);
      changed = start !== out.start || end !== out.end;
      out.start = start;
      out.end = end;
    } else {
      const span = civilSpanToInstants(r.localDue, r.localDue, placed.zone);
      const due = formatInstant(span.startMs);
      changed = due !== out.due;
      out.due = due;
    }
    if (changed) {
      notice(issues, "stale_series_instants", "A repeating item\u2019s stored time did not match its local schedule; it is shown from the schedule.", { itemId: out.id });
    }
  }
  var invalidOverrideField = (key) => `An occurrence exception had an invalid \u201C${key}\u201D; that field was dropped.`;
  function coerceOverrideText(key, raw, issues, itemId) {
    if (typeof raw !== "string") {
      repair(issues, invalidOverrideField(key), { itemId });
      return null;
    }
    if (key === "title") {
      let t = raw.trim();
      if (t === "") {
        repair(issues, invalidOverrideField(key), { itemId });
        return null;
      }
      if (t.length > 200) {
        t = `${t.slice(0, 199)}\u2026`;
        repair(issues, "An occurrence exception had a title longer than 200 characters; it was shortened.", { itemId });
      }
      return t;
    }
    let d = raw;
    if (d.length > 4e3) {
      d = d.slice(0, 4e3);
      repair(issues, "An occurrence exception had a description longer than 4000 characters; it was shortened.", { itemId });
    }
    return d;
  }
  function overrideFieldIsValid(key, value) {
    if (key === "color") return value === null || isPaletteKey(value);
    return true;
  }
  function coerceOverrideBounds(patch, allDay, key, issues, path, itemCtx) {
    const { itemId } = itemCtx;
    const fields = {};
    let dropped = 0;
    for (const k of ["start", "end"]) {
      if (!(k in patch)) continue;
      const raw = patch[k];
      let value;
      if (!allDay) {
        const r = readInstant(raw);
        if (r.ok) {
          if (r.truncated) repair(issues, SECONDS_DROPPED, { path: `${path}.${k}`, itemId });
          value = r.value;
        }
      } else if (isValidCivilDate(raw)) {
        value = raw;
      } else if (typeof raw === "string" && (raw.length === 16 || RE_SECONDS_SUFFIX.test(raw)) && isValidCivilDateTime(raw.slice(0, 16))) {
        value = raw.slice(0, 10);
        repair(issues, `An all-day occurrence exception had a time on its \u201C${k}\u201D; only the date was kept.`, { itemId });
      } else if (readInstant(raw).ok && itemCtx.zone) {
        value = utcToCivil(parseInstant(readInstant(raw).value), itemCtx.zone).slice(0, 10);
        repair(issues, `An all-day occurrence exception had a time on its \u201C${k}\u201D; only the date was kept.`, { itemId });
      }
      if (value === void 0) {
        dropped += 1;
        repair(issues, invalidOverrideField(k), { itemId });
      } else {
        fields[k] = value;
      }
    }
    const before = (a, b) => allDay ? a < b : parseInstant(a) <= parseInstant(b);
    if (fields.start !== void 0 && fields.end !== void 0 && before(fields.end, fields.start)) {
      delete fields.start;
      delete fields.end;
      dropped += 1;
      repair(issues, allDay ? "An occurrence exception ended before it started; its start and end were dropped." : "An occurrence exception ended at or before it started; its start and end were dropped.", { itemId });
    }
    if (fields.end !== void 0 && fields.start === void 0) {
      let inverted;
      if (allDay) {
        inverted = fields.end < String(key).slice(0, 10);
      } else {
        const ownStartMs = itemCtx.generatedStartMs(key);
        inverted = ownStartMs !== null && parseInstant(fields.end) <= ownStartMs;
      }
      if (inverted) {
        delete fields.end;
        dropped += 1;
        repair(issues, allDay ? "An occurrence exception ended before the occurrence it changes; its \u201Cend\u201D was dropped." : "An occurrence exception ended at or before the start of the occurrence it changes; its \u201Cend\u201D was dropped.", { itemId });
      }
    }
    return { fields, dropped };
  }
  function normalizeOverrideSpan(patch, itemAllDay, key, issues, path, itemCtx) {
    const { itemId } = itemCtx;
    let dropped = 0;
    if ("allDay" in patch && typeof patch.allDay !== "boolean") {
      dropped += 1;
      repair(issues, invalidOverrideField("allDay"), { itemId });
    }
    const effAllDay = typeof patch.allDay === "boolean" ? patch.allDay : itemAllDay;
    let attempt = [];
    let bounds = coerceOverrideBounds(patch, effAllDay, key, attempt, path, itemCtx);
    const switchDropped = effAllDay !== itemAllDay && (bounds.fields.start === void 0 || bounds.fields.end === void 0);
    if (switchDropped) {
      attempt = [];
      bounds = coerceOverrideBounds(patch, itemAllDay, key, attempt, path, itemCtx);
    }
    issues.push(...attempt);
    const fields = bounds.fields;
    dropped += bounds.dropped;
    if (switchDropped) {
      dropped += 1;
      repair(issues, effAllDay ? "An occurrence exception made a timed occurrence all-day without giving its dates; that change was dropped." : "An occurrence exception made an all-day occurrence timed without giving its times; that change was dropped.", { itemId });
    } else if (typeof patch.allDay === "boolean") {
      fields.allDay = patch.allDay;
    }
    return { fields, dropped };
  }
  function normalizeTaskOverrideSpan(patch, issues, path, itemId) {
    let dropped = 0;
    const fields = {};
    for (const k of ["start", "end", "allDay"]) {
      if (k in patch) {
        dropped += 1;
        repair(issues, invalidOverrideField(k), { itemId });
      }
    }
    if ("due" in patch) {
      const raw = patch.due;
      const r = readInstant(raw);
      if (isValidCivilDate(raw)) {
        fields.due = raw;
      } else if (r.ok) {
        if (r.truncated) repair(issues, SECONDS_DROPPED, { path: `${path}.due`, itemId });
        fields.due = r.value;
      } else {
        dropped += 1;
        repair(issues, invalidOverrideField("due"), { itemId });
      }
    }
    return { fields, dropped };
  }
  function normalizeExdates(raw, issues, itemId, path) {
    if (!Array.isArray(raw)) return null;
    const seen = /* @__PURE__ */ new Set();
    for (const x of raw) {
      if (typeof x !== "string") continue;
      let v = null;
      if (x.length === 10 && isValidCivilDate(x)) {
        v = x;
      } else {
        try {
          v = coerceCivilDateTime(x, issues, path, itemId);
        } catch {
          repair(issues, `A skipped occurrence \u201C${x}\u201D is not a valid date and was dropped.`, { itemId, value: x });
        }
      }
      if (v !== null && !seen.has(v)) seen.add(v);
    }
    const out = [...seen].sort();
    if (out.length > LIMITS.maxExdatesPerItem) {
      notice(issues, "limit_exceeded", `This item has more than ${LIMITS.maxExdatesPerItem} skipped occurrences; all of them are kept.`, { itemId });
    }
    return out;
  }
  function normalizeRdates(raw, issues, itemId, path) {
    if (!Array.isArray(raw)) return null;
    const seen = /* @__PURE__ */ new Set();
    for (const x of raw) {
      if (typeof x !== "string") continue;
      let v = null;
      if (x.length === 10 && isValidCivilDate(x)) {
        v = x;
      } else {
        try {
          v = coerceCivilDateTime(x, issues, path, itemId);
        } catch {
          repair(issues, `An extra recurrence date \u201C${x}\u201D is not a valid date and was dropped.`, { itemId, value: x });
        }
      }
      if (v !== null && !seen.has(v)) seen.add(v);
    }
    const out = [...seen].sort();
    if (out.length > LIMITS.maxRdatesPerItem) {
      notice(issues, "limit_exceeded", `This item has more than ${LIMITS.maxRdatesPerItem} extra recurrence dates; all of them are kept.`, { itemId });
    }
    return out.length > 0 ? out : null;
  }
  function normalizeOverrides(raw, issues, itemId, path, spanOf, kind = "event") {
    const spanKeys = kind === "task" ? ["start", "end", "allDay", "due"] : ["start", "end", "allDay"];
    const allowed = OVERRIDE_KEYS_BY_KIND[kind];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    const keys = Object.keys(raw).sort();
    for (const key of keys) {
      const patch = raw[key];
      if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        repair(issues, "An occurrence exception was not a set of changes; it was dropped.", { itemId });
        continue;
      }
      const span = spanOf(patch, key, issues, `${path}.${key}`);
      const clean = {};
      let dropped = span.dropped;
      for (const k of OVERRIDE_KEYS) {
        if (k in span.fields) {
          clean[k] = span.fields[k];
        } else if (spanKeys.includes(k)) {
        } else if (k in patch && !allowed.includes(k)) {
          dropped += 1;
          repair(issues, invalidOverrideField(k), { itemId });
        } else if (k in patch) {
          if (k === "title" || k === "description") {
            const text = coerceOverrideText(k, patch[k], issues, itemId);
            if (text === null) dropped += 1;
            else clean[k] = text;
          } else if (overrideFieldIsValid(k, patch[k])) {
            clean[k] = patch[k];
          } else {
            dropped += 1;
            repair(issues, invalidOverrideField(k), { itemId });
          }
        }
      }
      for (const k of Object.keys(patch)) {
        if (!OVERRIDE_KEYS.includes(k)) {
          dropped += 1;
          repair(issues, `An occurrence exception had a field that is not an allowed change (\u201C${k}\u201D); it was dropped.`, { itemId });
        }
      }
      if (Object.keys(clean).length > 0) {
        out[key] = clean;
      } else if (dropped > 0) {
        repair(issues, `An occurrence exception had no usable change; it was dropped.`, { itemId });
      }
    }
    if (keys.length > LIMITS.maxOverridesPerItem) {
      notice(issues, "limit_exceeded", `This item has more than ${LIMITS.maxOverridesPerItem} customized occurrences; all of them are kept.`, { itemId });
    }
    return out;
  }
  function normalizeRecurrence(raw, anchor, zone, path, itemId) {
    if (raw === null || raw === void 0) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new CalendarError("INVALID_DOCUMENT", `The recurrence at ${path} must be an object.`, { path, itemId });
    }
    const parts = {};
    for (const [key, value] of Object.entries(raw)) if (!ANCHOR_KEYS.includes(key)) parts[key] = value;
    const { rule, problems } = checkRule(parts, anchor);
    const fatal = problems.filter((p) => p.fatal);
    if (rule) fatal.push(...compileRule(rule, anchor, zone).problems.filter((p) => p.fatal));
    if (fatal.length > 0) {
      const [first] = fatal;
      throw new CalendarError("INVALID_DOCUMENT", `The repeat rule at ${path} can\u2019t be used: ${first.message}`, {
        path: first.field ? `${path}.${first.field}` : path,
        itemId,
        problems: fatal.map(({ code, field }) => ({ code, field }))
      });
    }
    return rule;
  }
  function normalizeEvent(raw, issues, ctx) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new CalendarError("INVALID_DOCUMENT", "Every event must be an object.", { path: "events" });
    }
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : shortId("e");
    if (id !== raw.id) repair(issues, "An event had no id; one was generated.", { itemId: id });
    const allDay = raw.allDay === true;
    const out = {
      id,
      title: coerceTitle(raw.title, issues, id),
      description: coerceDescription(raw.description, issues, id),
      categoryId: coerceCategoryId(raw.categoryId),
      color: coerceColor(raw.color, issues, id),
      start: void 0,
      end: void 0,
      zone: void 0,
      allDay,
      recurrence: null,
      exdates: [],
      overrides: {}
    };
    out.zone = normalizeItemZone(raw.zone, rawNeedsZone(raw, "event"), issues, id, ctx);
    const rawRec = raw.recurrence && typeof raw.recurrence === "object" && !Array.isArray(raw.recurrence) ? raw.recurrence : null;
    if (allDay) {
      out.start = coerceCivilDate(raw.start, issues, "events[].start", id);
      let end = raw.end;
      if (!isValidCivilDate(end) || dayOrdinal(end) < dayOrdinal(out.start)) {
        if (end !== void 0 && end !== null) {
          repair(issues, "An all-day event ended before it started; its end was set to its start.", { itemId: id });
        }
        end = out.start;
      }
      out.end = end;
      if (rawRec) reportForeignAnchors(rawRec, [], issues, id);
      out.recurrence = normalizeRecurrence(raw.recurrence, { date: out.start, time: null }, null, "events[].recurrence", id);
    } else {
      out.start = coerceInstant(raw.start, issues, "events[].start", id);
      const startMs = parseInstant(out.start);
      const r = readInstant(raw.end);
      let end = null;
      if (r.ok) {
        if (r.truncated) repair(issues, SECONDS_DROPPED, { path: "events[].end", itemId: id });
        if (parseInstant(r.value) > startMs) end = r.value;
        else repair(issues, "An event ended at or before it started; it is now 60 minutes long.", { itemId: id });
      } else if (r.reason === "civil") {
        throw new CalendarError("INVALID_DOCUMENT", `The time at events[].end must be a UTC instant ending in Z (found \u201C${raw.end}\u201D).`, { path: "events[].end", itemId: id, value: raw.end });
      } else if (raw.end !== void 0 && raw.end !== null) {
        repair(issues, "An event\u2019s end was not a valid time; it is now 60 minutes long.", { itemId: id });
      }
      out.end = end ?? formatInstant(startMs + 36e5);
      if (rawRec) {
        reportForeignAnchors(rawRec, ["localStart", "localEnd"], issues, id);
        const anchor = normalizeEventAnchor(rawRec, out, issues, ctx);
        const zone = placementZone({ ...out, recurrence: anchor }, "event", ctx.calendarZone).zone;
        out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(anchor.localStart), zone, "events[].recurrence", id);
        out.recurrence.localStart = anchor.localStart;
        out.recurrence.localEnd = anchor.localEnd;
        reconcileSeriesInstants(out, "event", issues, ctx);
      } else {
        out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(out.start.slice(0, 16)), null, "events[].recurrence", id);
      }
    }
    const rdates = normalizeRdates(raw.rdates, issues, id, "events[].rdates");
    if (rdates !== null) out.rdates = rdates;
    else delete out.rdates;
    const exdates = normalizeExdates(raw.exdates, issues, id, "events[].exdates");
    if (exdates !== null) out.exdates = exdates;
    const itemCtx = overrideContext(out, "event", ctx);
    const overrides = normalizeOverrides(
      raw.overrides,
      issues,
      id,
      "events[].overrides",
      (patch, key, subIssues, subPath) => normalizeOverrideSpan(patch, out.allDay, key, subIssues, subPath, itemCtx),
      "event"
    );
    if (overrides !== null) out.overrides = overrides;
    normalizeItemMetadata(raw, out, "event", issues, id);
    if (out.zone === void 0) delete out.zone;
    for (const key of Object.keys(raw)) {
      if (!EVENT_KEYS.includes(key)) out[key] = deepClone(raw[key]);
    }
    return out;
  }
  function normalizeEventAnchor(rawRec, out, issues, ctx) {
    const id = out.id;
    const path = "events[].recurrence";
    const durationMin = Math.round((parseInstant(out.end) - parseInstant(out.start)) / 6e4);
    let localStart = readAnchorValue(rawRec.localStart, issues, `${path}.localStart`, id);
    let localEnd = readAnchorValue(rawRec.localEnd, issues, `${path}.localEnd`, id);
    if (!localStart) {
      const zone = placementZone({ zone: out.zone }, "event", ctx.calendarZone).zone;
      localStart = utcToCivil(parseInstant(out.start), zone);
      localEnd = shiftCivil(localStart, durationMin);
      repair(issues, "A repeating event had no local start time; it was read from its stored times.", { itemId: id });
    } else if (!localEnd) {
      localEnd = shiftCivil(localStart, durationMin);
      repair(issues, "A repeating event had no local end time; its stored length was used.", { itemId: id });
    }
    if (localEnd <= localStart) {
      localEnd = shiftCivil(localStart, 60);
      repair(issues, "A repeating event ended at or before it started; it is now 60 minutes long.", { itemId: id });
    }
    return { localStart, localEnd };
  }
  function overrideContext(out, kind, ctx) {
    const placed = placementZone(out, kind, ctx.calendarZone);
    const anchorTime = kind === "event" && out.recurrence?.localStart ? out.recurrence.localStart.slice(11, 16) : null;
    return {
      itemId: out.id,
      zone: placed.zone,
      generatedStartMs(key) {
        const k = String(key);
        const civil = k.length >= 16 ? k.slice(0, 16) : anchorTime ? `${k.slice(0, 10)}T${anchorTime}` : null;
        if (!civil || !isValidCivilDateTime(civil)) return null;
        try {
          return civilSpanToInstants(civil, civil, placed.zone).startMs;
        } catch {
          return null;
        }
      }
    };
  }
  function normalizeTask(raw, issues, ctx) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new CalendarError("INVALID_DOCUMENT", "Every task must be an object.", { path: "tasks" });
    }
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : shortId("t");
    if (id !== raw.id) repair(issues, "A task had no id; one was generated.", { itemId: id });
    let due;
    const r = readInstant(raw.due);
    if (isValidCivilDate(raw.due)) {
      due = raw.due;
    } else if (r.ok) {
      if (r.truncated) repair(issues, SECONDS_DROPPED, { path: "tasks[].due", itemId: id });
      due = r.value;
    } else if (r.reason === "civil") {
      throw new CalendarError("INVALID_DOCUMENT", `The due time at tasks[].due must be a date or a UTC instant ending in Z (found \u201C${raw.due}\u201D).`, { path: "tasks[].due", itemId: id, value: raw.due });
    } else {
      due = ctx.todayDate;
      repair(issues, "A task had no valid due date; today was used.", { itemId: id });
    }
    const timed = due.length > 10;
    const out = {
      id,
      title: coerceTitle(raw.title, issues, id),
      description: coerceDescription(raw.description, issues, id),
      categoryId: coerceCategoryId(raw.categoryId),
      color: coerceColor(raw.color, issues, id),
      due,
      zone: normalizeItemZone(raw.zone, rawNeedsZone(raw, "task"), issues, id, ctx),
      done: raw.done === true,
      doneAt: null,
      recurrence: null,
      completions: {}
    };
    if (isValidInstant(raw.doneAt)) out.doneAt = raw.doneAt;
    const rawRec = raw.recurrence && typeof raw.recurrence === "object" && !Array.isArray(raw.recurrence) ? raw.recurrence : null;
    if (rawRec && timed) {
      reportForeignAnchors(rawRec, ["localDue"], issues, id);
      let localDue = readAnchorValue(rawRec.localDue, issues, "tasks[].recurrence.localDue", id);
      if (!localDue) {
        const zone2 = placementZone({ zone: out.zone }, "task", ctx.calendarZone).zone;
        localDue = utcToCivil(parseInstant(due), zone2);
        repair(issues, "A repeating task had no local due time; it was read from its stored time.", { itemId: id });
      }
      const zone = placementZone({ zone: out.zone, due, recurrence: { localDue } }, "task", ctx.calendarZone).zone;
      out.recurrence = normalizeRecurrence(raw.recurrence, civilAnchor(localDue), zone, "tasks[].recurrence", id);
      out.recurrence.localDue = localDue;
      reconcileSeriesInstants(out, "task", issues, ctx);
    } else {
      if (rawRec) reportForeignAnchors(rawRec, [], issues, id);
      const anchor = timed ? civilAnchor(due.slice(0, 16)) : { date: due, time: null };
      out.recurrence = normalizeRecurrence(raw.recurrence, anchor, null, "tasks[].recurrence", id);
    }
    if (raw.rdates !== void 0) {
      const rdates = normalizeRdates(raw.rdates, issues, id, "tasks[].rdates");
      if (rdates !== null) out.rdates = rdates;
      else delete out.rdates;
    }
    if (raw.exdates !== void 0) {
      const exdates = normalizeExdates(raw.exdates, issues, id, "tasks[].exdates");
      if (exdates === null) {
        repair(issues, "A task\u2019s skipped occurrences were not a list; they were dropped.", { itemId: id });
        out.exdates = [];
      } else {
        out.exdates = exdates;
      }
    }
    if (raw.overrides !== void 0) {
      const overrides = normalizeOverrides(
        raw.overrides,
        issues,
        id,
        "tasks[].overrides",
        (patch, key, subIssues, subPath) => normalizeTaskOverrideSpan(patch, subIssues, subPath, id),
        "task"
      );
      if (overrides === null) {
        repair(issues, "A task\u2019s customized occurrences were not a set of changes; they were dropped.", { itemId: id });
        out.overrides = {};
      } else {
        out.overrides = overrides;
      }
    }
    if (raw.completions && typeof raw.completions === "object" && !Array.isArray(raw.completions)) {
      for (const [k, v] of Object.entries(raw.completions)) {
        if (isValidCivilDate(k) && isValidInstant(v)) out.completions[k] = v;
      }
    }
    normalizeItemMetadata(raw, out, "task", issues, id);
    if (out.zone === void 0) delete out.zone;
    for (const key of Object.keys(raw)) {
      if (!TASK_KEYS.includes(key)) out[key] = deepClone(raw[key]);
    }
    return out;
  }
  var VALID_EVENT_STATUSES = /* @__PURE__ */ new Set(["confirmed", "tentative", "cancelled"]);
  var VALID_EVENT_TRANSP = /* @__PURE__ */ new Set(["opaque", "transparent"]);
  var RE_SAFE_URL = /^(https?:\/\/|mailto:)/i;
  function normalizeItemMetadata(raw, out, kind, issues, id) {
    if (typeof raw.location === "string" && raw.location.trim()) {
      out.location = raw.location.trim().slice(0, 500);
    }
    if (typeof raw.url === "string" && raw.url.trim()) {
      const u = raw.url.trim().slice(0, 2e3);
      if (RE_SAFE_URL.test(u)) out.url = u;
      else repair(issues, "An item URL used an unsupported scheme and was cleared.", { itemId: id });
    }
    if (kind === "event") {
      if (typeof raw.status === "string" && VALID_EVENT_STATUSES.has(raw.status.trim().toLowerCase())) {
        out.status = raw.status.trim().toLowerCase();
      }
      if (typeof raw.transp === "string" && VALID_EVENT_TRANSP.has(raw.transp.trim().toLowerCase())) {
        out.transp = raw.transp.trim().toLowerCase();
      }
    }
    if (Array.isArray(raw.reminders)) {
      const seen = /* @__PURE__ */ new Set();
      const list = [];
      for (const r of raw.reminders) {
        const mins = typeof r === "number" ? r : r && typeof r === "object" ? r.minutes : NaN;
        if (Number.isInteger(mins) && mins >= 0 && mins <= 40320 && !seen.has(mins)) {
          seen.add(mins);
          list.push({ minutes: mins });
          if (list.length >= 20) break;
        }
      }
      list.sort((a, b) => a.minutes - b.minutes);
      if (list.length > 0) out.reminders = list;
    }
  }
  function normalizeSettings(raw, issues, ctx) {
    const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const out = { ...DEFAULT_SETTINGS };
    if (typeof s.timezone === "string" && s.timezone.length > 0) {
      const r = resolveZone(s.timezone, ctx.zone);
      out.timezone = s.timezone;
      if (r.source === "device") {
        notice(issues, "tz_unknown", `Unknown time zone \u201C${s.timezone}\u201D; showing your device's time.`, {});
      } else if (r.source === "alias") {
        notice(issues, "tz_alias", `Time zone \u201C${s.timezone}\u201D was read as ${r.zone}.`, {});
      }
    } else {
      const r = resolveZone(ctx.zone, deviceZone());
      out.timezone = r.zone;
      if (s.timezone !== void 0) repair(issues, "The planner had no time zone; your device\u2019s zone was written.", {});
    }
    out.firstDayOfWeek = Number.isInteger(s.firstDayOfWeek) && s.firstDayOfWeek >= 0 && s.firstDayOfWeek <= 6 ? s.firstDayOfWeek : DEFAULT_SETTINGS.firstDayOfWeek;
    out.defaultView = VIEWS.includes(s.defaultView) ? s.defaultView : DEFAULT_SETTINGS.defaultView;
    const start = Number.isInteger(s.dayStartHour) && s.dayStartHour >= 0 && s.dayStartHour <= 23 ? s.dayStartHour : DEFAULT_SETTINGS.dayStartHour;
    const end = Number.isInteger(s.dayEndHour) && s.dayEndHour >= 1 && s.dayEndHour <= 24 ? s.dayEndHour : DEFAULT_SETTINGS.dayEndHour;
    if (end <= start) {
      out.dayStartHour = DEFAULT_SETTINGS.dayStartHour;
      out.dayEndHour = DEFAULT_SETTINGS.dayEndHour;
      repair(issues, "The day\u2019s end hour was before its start; the defaults were restored.", {});
    } else {
      out.dayStartHour = start;
      out.dayEndHour = end;
    }
    out.slotMinutes = SLOT_MINUTES.includes(s.slotMinutes) ? s.slotMinutes : DEFAULT_SETTINGS.slotMinutes;
    out.termStart = isValidCivilDate(s.termStart) ? s.termStart : null;
    out.termEnd = isValidCivilDate(s.termEnd) ? s.termEnd : null;
    out.hideCompleted = s.hideCompleted === true;
    out.zoneDisplay = s.zoneDisplay === "device" ? "device" : "document";
    if (typeof s.locale === "string" && s.locale.length > 0) {
      try {
        new Intl.DateTimeFormat(s.locale);
        out.locale = s.locale;
      } catch {
        out.locale = null;
        repair(issues, `The locale \u201C${s.locale}\u201D is not a language tag this runtime accepts; the default is used.`, {});
      }
    } else {
      out.locale = null;
    }
    for (const k of Object.keys(s)) {
      if (!SETTINGS_KEYS.includes(k)) out[k] = deepClone(s[k]);
    }
    return out;
  }
  function normalizeCategories(raw, issues) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seenIds = /* @__PURE__ */ new Set();
    for (const c of raw) {
      if (c === null || typeof c !== "object") continue;
      let id = typeof c.id === "string" && c.id.length > 0 ? c.id : shortId("c");
      if (seenIds.has(id)) {
        id = shortId("c");
        repair(issues, "A category id was duplicated; one was re-generated.", {});
      }
      seenIds.add(id);
      let name = typeof c.name === "string" ? c.name.trim() : "";
      if (name === "") {
        name = "Untitled category";
        repair(issues, "A category had no name.", {});
      }
      const color = isPaletteKey(c.color) ? c.color : NEUTRAL_KEY;
      if (c.color !== void 0 && color !== c.color) repair(issues, "A category color was not in the palette.", {});
      const order = Number.isInteger(c.order) && c.order >= 0 ? c.order : out.length;
      const cat = { id, name, color, order };
      for (const k of Object.keys(c)) {
        if (!CATEGORY_KEYS.includes(k)) cat[k] = deepClone(c[k]);
      }
      out.push(cat);
    }
    if (Array.isArray(raw) && raw.length > LIMITS.maxCategories) {
      notice(issues, "limit_exceeded", `This planner has more than ${LIMITS.maxCategories} categories; all of them are kept.`, {});
    }
    return out;
  }
  function parseDocument(text) {
    if (typeof text !== "string") {
      throw new CalendarError("INVALID_DOCUMENT", "The planner document must be a JSON string.", {});
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch (e) {
      throw new CalendarError("INVALID_DOCUMENT", `This note is not valid JSON: ${e.message}`, {});
    }
    return value;
  }
  function normalize(input, issues = [], context = {}) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new CalendarError("INVALID_DOCUMENT", "The planner document must be a JSON object.", {});
    }
    const zone = context.zone || deviceZone();
    const now = typeof context.now === "number" ? context.now : Date.now();
    const ctx = { zone };
    const doc = deepClone(input);
    if (doc.format !== FORMAT) {
      throw new CalendarError(
        "INVALID_DOCUMENT",
        `This is not a ${FORMAT} document: the required "format" key is missing or invalid (found ${JSON.stringify(doc.format ?? null)}).`,
        { path: "format", value: doc.format }
      );
    }
    const version = doc.version === void 0 ? 0 : doc.version;
    if (!Number.isInteger(version) || version < SUPPORTED_VERSIONS.min || version > SUPPORTED_VERSIONS.max) {
      throw new CalendarError(
        "UNSUPPORTED_VERSION",
        `This planner is version ${version}; this build reads versions ${SUPPORTED_VERSIONS.min}\u2013${SUPPORTED_VERSIONS.max}.`,
        { version }
      );
    }
    const out = { ...doc, version };
    delete out.uid;
    delete out.updatedAt;
    delete out.settings;
    delete out.categories;
    delete out.events;
    delete out.tasks;
    const uid = typeof doc.uid === "string" && doc.uid.length > 0 ? doc.uid : uuid();
    if (uid !== doc.uid) repair(issues, "The planner had no id; one was generated.", {});
    out.format = FORMAT;
    out.version = version;
    out.uid = uid;
    if (isValidInstant(doc.updatedAt)) out.updatedAt = doc.updatedAt;
    out.settings = normalizeSettings(doc.settings, issues, ctx);
    out.categories = normalizeCategories(doc.categories, issues);
    ctx.timezone = out.settings.timezone;
    ctx.calendarZone = resolveZone(out.settings.timezone, zone).zone;
    ctx.todayDate = instantToCivil(now, ctx.calendarZone).date;
    const rawEvents = Array.isArray(doc.events) ? doc.events : [];
    const rawTasks = Array.isArray(doc.tasks) ? doc.tasks : [];
    const maxItems = resolveLimit(context.maxItems, LIMITS.maxItems);
    const maxSerializedBytes = resolveLimit(context.maxSerializedBytes, LIMITS.maxSerializedBytes);
    if (rawEvents.length + rawTasks.length > maxItems) {
      notice(issues, "limit_exceeded", `This planner has more than ${maxItems} items; consider splitting it.`, {
        count: rawEvents.length + rawTasks.length,
        limit: maxItems
      });
    }
    out.events = rawEvents.map((e) => normalizeEvent(e, issues, ctx));
    out.tasks = rawTasks.map((t) => normalizeTask(t, issues, ctx));
    const used = /* @__PURE__ */ new Set();
    for (const [list, prefix] of [[out.events, "e"], [out.tasks, "t"]]) {
      for (const item of list) {
        if (used.has(item.id)) {
          const fresh = shortId(prefix);
          repair(issues, `Duplicate id \u201C${item.id}\u201D was replaced.`, { itemId: item.id });
          item.id = fresh;
        }
        used.add(item.id);
      }
    }
    const bytes = new TextEncoder().encode(serialize(out)).length;
    const sizeNotice = issues.findIndex((i) => i.code === "document_size");
    if (bytes >= maxSerializedBytes * 0.8) {
      if (sizeNotice === -1) {
        notice(issues, "document_size", "This planner is using more than 80% of its size limit; consider splitting it.", {
          bytes,
          limit: maxSerializedBytes
        });
      } else {
        issues[sizeNotice].bytes = bytes;
      }
    } else if (sizeNotice !== -1) {
      issues.splice(sizeNotice, 1);
    }
    return out;
  }
  function reorder(obj, keys) {
    const out = {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== void 0) out[k] = obj[k];
    }
    const extra = Object.keys(obj).filter((k) => !keys.includes(k) && obj[k] !== void 0).sort();
    for (const k of extra) out[k] = obj[k];
    return out;
  }
  function orderDocument(doc) {
    const out = reorder(doc, TOP_KEYS);
    out.settings = reorder(doc.settings ?? {}, SETTINGS_KEYS);
    out.categories = (doc.categories ?? []).map((c) => reorder(c, CATEGORY_KEYS));
    out.events = (doc.events ?? []).map((e) => {
      const ev = reorder(e, EVENT_KEYS);
      ev.recurrence = e.recurrence ? reorder(e.recurrence, RECURRENCE_KEYS) : null;
      if (Array.isArray(e.rdates) && e.rdates.length > 0) ev.rdates = [...e.rdates];
      else delete ev.rdates;
      ev.exdates = [...e.exdates ?? []];
      const overrides = {};
      for (const k of Object.keys(e.overrides ?? {}).sort()) {
        overrides[k] = reorder(e.overrides[k], OVERRIDE_KEYS);
      }
      ev.overrides = overrides;
      return ev;
    });
    out.tasks = (doc.tasks ?? []).map((t) => {
      const task = reorder(t, TASK_KEYS);
      task.recurrence = t.recurrence ? reorder(t.recurrence, RECURRENCE_KEYS) : null;
      if (Array.isArray(t.rdates) && t.rdates.length > 0) task.rdates = [...t.rdates];
      else delete task.rdates;
      if (t.exdates !== void 0) task.exdates = [...t.exdates];
      if (t.overrides !== void 0) {
        const overrides = {};
        for (const k of Object.keys(t.overrides).sort()) {
          overrides[k] = reorder(t.overrides[k], OVERRIDE_KEYS);
        }
        task.overrides = overrides;
      }
      const completions = {};
      for (const k of Object.keys(t.completions ?? {}).sort()) completions[k] = t.completions[k];
      task.completions = completions;
      return task;
    });
    return out;
  }
  function serialize(doc) {
    return `${JSON.stringify(orderDocument(doc), null, 2)}
`;
  }
  function emptyDocument(context = {}) {
    return normalize({ format: FORMAT, version: FORMAT_VERSION }, [], context);
  }

  // src/calloy/format.js
  var cache = /* @__PURE__ */ new Map();
  function getFormatter(locale, options) {
    const key = `${locale}|${JSON.stringify(options)}`;
    let f = cache.get(key);
    if (!f) {
      f = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
      cache.set(key, f);
    }
    return f;
  }
  function civilDate(dateStr, timeStr = "00:00") {
    return new Date(Date.UTC(
      +dateStr.slice(0, 4),
      +dateStr.slice(5, 7) - 1,
      +dateStr.slice(8, 10),
      +timeStr.slice(0, 2),
      +timeStr.slice(3, 5)
    ));
  }
  function time(timeStr, locale = "en-US") {
    if (!isValidTime(timeStr)) return timeStr;
    return getFormatter(locale, { hour: "numeric", minute: "2-digit" }).format(civilDate("1970-01-01", timeStr));
  }
  function compactTime(timeStr, locale = "en-US") {
    if (!isValidTime(timeStr) || !/^en(?:-|$)/i.test(locale)) return time(timeStr, locale);
    const date = civilDate("1970-01-01", timeStr);
    const formatter = getFormatter(locale, { hour: "numeric", minute: "2-digit" });
    const parts = formatter.formatToParts(date);
    const period = parts.find((part) => part.type === "dayPeriod");
    if (!period) return formatter.format(date);
    const hour = parts.find((part) => part.type === "hour").value;
    const minute = parts.find((part) => part.type === "minute").value;
    return `${hour}${timeStr.endsWith(":00") ? "" : `:${minute}`}${period.value.toLowerCase()}`;
  }
  function hourLabel(hour, locale = "en-US") {
    return getFormatter(locale, { hour: "numeric" }).format(civilDate("1970-01-01", `${String(hour % 24).padStart(2, "0")}:00`));
  }
  function itemZoneNote(itemTime, shownDate, locale = "en-US") {
    if (!itemTime || !itemTime.zone) return "";
    const day = itemTime.date !== shownDate ? ` ${dayName(itemTime.date, locale)}` : "";
    return `, ${time(itemTime.time, locale)}${day} in ${itemTime.zone}`;
  }
  function timeRange(startTime, endTime, locale = "en-US") {
    return `${time(startTime, locale)} \u2013 ${time(endTime, locale)}`;
  }
  function formatCivilDate(dateStr, locale, options) {
    if (!isValidCivilDate(dateStr)) return dateStr;
    return getFormatter(locale, options).format(civilDate(dateStr));
  }
  function dayName(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { weekday: "long" });
  }
  function dayNameShort(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { weekday: "short" });
  }
  function dateLong(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  }
  function monthTitle(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { month: "long", year: "numeric" });
  }
  function dateShort(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { month: "short", day: "numeric" });
  }
  function dateWithWeekday(dateStr, locale = "en-US") {
    return formatCivilDate(dateStr, locale, { weekday: "short", month: "short", day: "numeric" });
  }
  function duration(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const parts = [];
    if (h) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
    if (m) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
    return parts.join(" ") || "0 minutes";
  }
  function minutesBetween(startCivil, endCivil) {
    const ord = (s) => {
      const d = Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
      return d / 6e4;
    };
    const mins = (s) => +s.slice(11, 13) * 60 + +s.slice(14, 16);
    return ord(endCivil) - ord(startCivil) + mins(endCivil) - mins(startCivil);
  }

  // src/calloy/recurrence.js
  function occurrenceKey(item, civilStart) {
    return `${item.id}@${civilStart}`;
  }
  function generatedStart(item, kind, dayDate) {
    if (kind === "task") return dayDate;
    if (item.allDay) return dayDate;
    return `${dayDate}T${item.start.slice(11)}`;
  }
  function seriesBaseDate(item, kind) {
    if (kind === "task") return item.dueDate;
    return item.allDay ? item.start : item.start.slice(0, 10);
  }
  function inclusiveDaySpan(startDate, startTime, endDate, endTime, allDay) {
    if (allDay) return { firstDay: startDate, lastDay: addDays(endDate, -1) };
    if (endTime === "00:00") {
      return { firstDay: startDate, lastDay: startDate === endDate ? startDate : addDays(endDate, -1) };
    }
    return { firstDay: startDate, lastDay: endDate };
  }
  function findOverride(item, kind, civilStart) {
    const overrides = item.overrides;
    if (!overrides || typeof overrides !== "object") return void 0;
    if (Object.prototype.hasOwnProperty.call(overrides, civilStart)) return overrides[civilStart];
    const effectiveKind = kind ?? item.kind ?? (item.dueDate !== void 0 ? "task" : "event");
    if (effectiveKind === "task") return void 0;
    const day = civilStart.slice(0, 10);
    if (civilStart.length === 10) {
      for (const key of Object.keys(overrides)) {
        if (key.length > 10 && key.slice(0, 10) === day) return overrides[key];
      }
      return void 0;
    }
    if (Object.prototype.hasOwnProperty.call(overrides, day)) return overrides[day];
    return void 0;
  }
  function occurrenceSpan(item, kind, civilStart, override = findOverride(item, kind, civilStart) || {}) {
    if (override && typeof override === "object" && Object.keys(override).length > 0) {
      try {
        const span = spanWithOverride(item, kind, civilStart, override);
        if (isWellFormedSpan(span)) {
          Object.defineProperty(span, "fromOverride", { value: true });
          return span;
        }
      } catch {
      }
    }
    return spanWithOverride(item, kind, civilStart, {});
  }
  function isWellFormedSpan(s) {
    if (!(isValidCivilDate(s.startDate) && isValidTime(s.startTime) && isValidCivilDate(s.endDate) && isValidTime(s.endTime))) return false;
    if (s.allDay) {
      return dayOrdinal(s.endDate) > dayOrdinal(s.startDate);
    }
    return `${s.endDate}T${s.endTime}` >= `${s.startDate}T${s.startTime}`;
  }
  function spanWithOverride(item, kind, civilStart, override) {
    const has2 = (key) => Object.prototype.hasOwnProperty.call(override, key);
    const genDate = civilStart.slice(0, 10);
    const genTime = civilStart.length > 10 ? civilStart.slice(11) : null;
    if (kind === "task") {
      const startDate = has2("dueDate") ? override.dueDate : civilStart;
      const dueTime = has2("dueTime") ? override.dueTime : item.dueTime ?? null;
      if (dueTime) return { allDay: false, startDate, startTime: dueTime, endDate: startDate, endTime: dueTime };
      return { allDay: true, startDate, startTime: "00:00", endDate: addDays(startDate, 1), endTime: "00:00" };
    }
    if (has2("allDay") ? override.allDay : item.allDay) {
      const startDate = has2("start") ? override.start : genDate;
      const endInclusive = has2("end") ? override.end : addDays(startDate, dayOrdinal(item.end) - dayOrdinal(item.start));
      return { allDay: true, startDate, startTime: "00:00", endDate: addDays(endInclusive, 1), endTime: "00:00" };
    }
    const startCivil = has2("start") ? override.start : `${genDate}T${genTime}`;
    const endCivil = has2("end") ? override.end : shiftCivil(startCivil, minutesBetween(item.start, item.end));
    return {
      allDay: false,
      startDate: startCivil.slice(0, 10),
      startTime: startCivil.slice(11),
      endDate: endCivil.slice(0, 10),
      endTime: endCivil.slice(11)
    };
  }
  function rendersInRange(item, kind, civilStart, range, fallback) {
    try {
      const s = occurrenceSpan(item, kind, civilStart);
      const { firstDay, lastDay } = inclusiveDaySpan(s.startDate, s.startTime, s.endDate, s.endTime, s.allDay);
      return firstDay < range.endExclusive && lastDay >= range.start;
    } catch {
      return fallback;
    }
  }
  function spillDays(item, kind) {
    try {
      const s = occurrenceSpan(item, kind, generatedStart(item, kind, seriesBaseDate(item, kind)), {});
      const { firstDay, lastDay } = inclusiveDaySpan(s.startDate, s.startTime, s.endDate, s.endTime, s.allDay);
      return Math.max(0, dayOrdinal(lastDay) - dayOrdinal(firstDay));
    } catch {
      return 0;
    }
  }
  function seriesAnchor(item, kind) {
    if (kind === "task") return { date: item.dueDate, time: item.dueTime ?? null };
    if (item.allDay) return { date: item.start, time: null };
    return { date: item.start.slice(0, 10), time: item.start.slice(11, 16) };
  }
  function seriesZone(item, ctx) {
    if (ctx.zone) return ctx.zone;
    const r = resolveZone(item.zone, null);
    return r.source === "device" ? null : r.zone;
  }
  var compiled = /* @__PURE__ */ new WeakMap();
  function compileSeries(item, kind, ctx = {}) {
    const rule = item.recurrence;
    const anchor = seriesAnchor(item, kind);
    const zone = seriesZone(item, ctx);
    const key = `${anchor.date} ${anchor.time} ${zone}`;
    let byKey = compiled.get(rule);
    if (!byKey) {
      byKey = /* @__PURE__ */ new Map();
      compiled.set(rule, byKey);
    }
    let series = byKey.get(key);
    if (!series) {
      series = compileRule(rule, anchor, zone);
      byKey.set(key, series);
    }
    return series;
  }
  function orphanedOverrideCount(item, kind, ctx = {}) {
    const overrides = item.overrides;
    if (!overrides) return 0;
    const keys = Object.keys(overrides);
    if (keys.length === 0) return 0;
    const effectiveKind = kind ?? item.kind ?? ctx.kind ?? "event";
    const series = item.recurrence ? compileSeries(item, effectiveKind, ctx) : null;
    const rdateDays = /* @__PURE__ */ new Set();
    const rdateExact = /* @__PURE__ */ new Set();
    if (Array.isArray(item.rdates) && item.rdates.length > 0) {
      const base = seriesBaseDate(item, effectiveKind);
      rdateDays.add(base);
      rdateExact.add(generatedStart(item, effectiveKind, base));
      for (const r of item.rdates) {
        if (typeof r !== "string" || !isValidCivilDate(r.slice(0, 10))) continue;
        rdateDays.add(r.slice(0, 10));
        rdateExact.add(r.length === 10 ? generatedStart(item, effectiveKind, r) : r);
      }
    }
    let count = 0;
    for (const civilStart of keys) {
      const day = typeof civilStart === "string" ? civilStart.slice(0, 10) : "";
      if (!isValidCivilDate(day)) {
        count += 1;
        continue;
      }
      if (rdateExact.has(civilStart) || rdateDays.has(day) && effectiveKind !== "task") continue;
      if (!series) {
        count += 1;
        continue;
      }
      const gen = generatedStart(item, effectiveKind, day);
      const staleShape = effectiveKind !== "task" && (gen.length === 10 && civilStart.length > 10 || gen.length === 16 && civilStart.length === 10);
      if (!series.matches(dayOrdinal(day)) || !series.inTerm(gen) || gen !== civilStart && !staleShape) count += 1;
    }
    return count;
  }
  function expandSeries(item, kind, range, ctx = {}) {
    const base = seriesBaseDate(item, kind);
    const out = [];
    let candidates = 0;
    let truncated = false;
    const rdates = Array.isArray(item.rdates) ? item.rdates : [];
    if (!item.recurrence && rdates.length === 0) {
      const civilStart = generatedStart(item, kind, base);
      if (rendersInRange(item, kind, civilStart, range, base >= range.start && base < range.endExclusive)) {
        out.push({ civilStart, key: occurrenceKey(item, civilStart), overridden: false });
        return { occurrences: out, truncated, candidates: 1 };
      }
      return { occurrences: out, truncated, candidates: 0 };
    }
    const maxCandidates = ctx.maxCandidates ?? LIMITS.maxExpansionCandidates;
    const series = item.recurrence ? compileSeries(item, kind, ctx) : null;
    const rangeLo = dayOrdinal(range.start) - spillDays(item, kind);
    const rangeHi = dayOrdinal(range.endExclusive) - 1;
    const lo = series ? Math.max(series.baseOrd, rangeLo) : rangeLo;
    const hi = series ? Math.min(rangeHi, series.lastOrd ?? Infinity) : rangeHi;
    const overrides = item.overrides ?? {};
    const tolerant = kind !== "task";
    const exdateTimes = /* @__PURE__ */ new Set();
    const exdateDays = /* @__PURE__ */ new Set();
    const exdateLegacyDays = /* @__PURE__ */ new Set();
    for (const x of item.exdates ?? []) {
      if (typeof x !== "string") continue;
      if (x.length === 10) exdateDays.add(x);
      else {
        exdateTimes.add(x);
        if (tolerant) exdateLegacyDays.add(x.slice(0, 10));
      }
    }
    const isSkipped = (civilStart) => civilStart.length === 10 ? exdateDays.has(civilStart) || exdateLegacyDays.has(civilStart) : exdateTimes.has(civilStart) || exdateDays.has(civilStart.slice(0, 10));
    const emitted = /* @__PURE__ */ new Set();
    if (series) {
      for (let ord = lo; ord <= hi; ord++) {
        candidates += 1;
        if (candidates > maxCandidates) {
          truncated = true;
          break;
        }
        if (!series.matches(ord)) continue;
        const civilStart = generatedStart(item, kind, civilDateFromOrdinal(ord));
        if (isSkipped(civilStart)) continue;
        emitted.add(civilStart);
        out.push({
          civilStart,
          key: occurrenceKey(item, civilStart),
          overridden: findOverride(item, kind, civilStart) !== void 0
        });
      }
    } else {
      const baseOrd = dayOrdinal(base);
      if (baseOrd >= rangeLo && baseOrd <= rangeHi) {
        const civilStart = generatedStart(item, kind, base);
        if (!isSkipped(civilStart)) {
          emitted.add(civilStart);
          out.push({
            civilStart,
            key: occurrenceKey(item, civilStart),
            overridden: findOverride(item, kind, civilStart) !== void 0
          });
        }
      }
    }
    let addedRdate = false;
    const rdateSet = /* @__PURE__ */ new Set();
    if (!series) rdateSet.add(generatedStart(item, kind, base));
    for (const rawRdate of rdates) {
      if (typeof rawRdate !== "string") continue;
      const day = rawRdate.slice(0, 10);
      if (!isValidCivilDate(day)) continue;
      const civilStart = rawRdate.length === 10 ? generatedStart(item, kind, day) : rawRdate;
      rdateSet.add(civilStart);
      const ord = dayOrdinal(day);
      if (ord < rangeLo || ord > rangeHi) continue;
      if (emitted.has(civilStart) || isSkipped(civilStart)) continue;
      emitted.add(civilStart);
      addedRdate = true;
      out.push({
        civilStart,
        key: occurrenceKey(item, civilStart),
        overridden: findOverride(item, kind, civilStart) !== void 0
      });
    }
    let moved = false;
    for (const civilStart of Object.keys(overrides)) {
      const day = civilStart.slice(0, 10);
      if (!isValidCivilDate(day)) continue;
      const ord = dayOrdinal(day);
      const inWalk = series ? ord >= lo && ord <= hi : ord >= rangeLo && ord <= rangeHi;
      if (inWalk || isSkipped(civilStart)) continue;
      const gen = generatedStart(item, kind, day);
      const exactRdate = rdateSet.has(civilStart);
      const fromRdate = exactRdate || rdateSet.has(gen);
      if (!fromRdate && (!series || !series.matches(ord) || !series.inTerm(gen))) continue;
      const staleShape = tolerant && (gen.length === 10 && civilStart.length > 10 || gen.length === 16 && civilStart.length === 10);
      if (!exactRdate && civilStart !== gen && !staleShape) continue;
      const targetKey = exactRdate ? civilStart : gen;
      if (isSkipped(targetKey)) continue;
      if (!rendersInRange(item, kind, targetKey, range, false)) continue;
      out.push({ civilStart: targetKey, key: occurrenceKey(item, targetKey), overridden: true });
      moved = true;
    }
    if (moved || addedRdate) out.sort((a, b) => a.civilStart < b.civilStart ? -1 : a.civilStart > b.civilStart ? 1 : 0);
    return { occurrences: out, truncated, candidates };
  }

  // src/calloy/model.js
  function buildCategories(doc) {
    const sorted = [...doc.categories].sort(
      (a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : 1)
    );
    return [...sorted, { id: NEUTRAL_KEY, name: "Uncategorized", color: NEUTRAL_KEY, order: Infinity, builtin: true }];
  }
  function civilDaysCovered(startMs, endMs, zoneName, dayStartMs = (d) => civilToInstant(d, "00:00", zoneName).epochMs) {
    const first = instantToCivil(startMs, zoneName).date;
    if (endMs <= startMs) return [first];
    const last = instantToCivil(endMs, zoneName).date;
    const days = [];
    let d = first;
    for (let i = 0; i < 400; i++) {
      const next = addDays(d, 1);
      if (startMs < dayStartMs(next) && endMs > dayStartMs(d)) days.push(d);
      if (d === last) break;
      d = next;
    }
    return days;
  }
  function toDisplayView(occ, displayZoneName, dayStartMs) {
    if (occ.allDay || occ.dateOnly) return occ;
    const start = instantToCivil(occ.startMs, displayZoneName);
    const end = instantToCivil(occ.endMs, displayZoneName);
    const span = inclusiveDaySpan(start.date, start.time, end.date, end.time, false);
    return {
      ...occ,
      start: { date: start.date, time: start.time },
      endExclusive: { date: end.date, time: end.time },
      days: civilDaysCovered(occ.startMs, occ.endMs, displayZoneName, dayStartMs),
      firstDay: span.firstDay,
      lastDay: span.lastDay,
      displayedZone: displayZoneName,
      // T-13: the wall clock in the item's own zone, so an accessible label can state both times.
      itemTime: { date: occ.start.date, time: occ.start.time, zone: occ.zone }
    };
  }
  var has = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
  function buildModel(doc, range, opts = {}) {
    const zone = resolveZone(doc.settings.timezone, opts.zone || deviceZone()).zone;
    const displayZone = opts.zoneDisplay === "device" && opts.deviceZone ? opts.deviceZone : zone;
    const hiddenCategoryIds = opts.hiddenCategoryIds instanceof Set ? opts.hiddenCategoryIds : null;
    const now = typeof opts.now === "number" ? opts.now : Date.now();
    const todayDate = instantToCivil(now, displayZone).date;
    const widened = expandedRange(range, LIMITS.expansionLookaheadDays);
    const categories = buildCategories(doc);
    const categoryById = new Map(categories.map((c) => [c.id, c]));
    const byId = /* @__PURE__ */ new Map();
    const notices = [];
    const collected = [];
    let truncated = false;
    const dayStartCache = /* @__PURE__ */ new Map();
    const dayStartFor = (zoneName) => {
      let cache2 = dayStartCache.get(zoneName);
      if (!cache2) {
        cache2 = /* @__PURE__ */ new Map();
        dayStartCache.set(zoneName, cache2);
      }
      return (dateStr) => {
        let v = cache2.get(dateStr);
        if (v === void 0) {
          v = civilToInstant(dateStr, "00:00", zoneName).epochMs;
          cache2.set(dateStr, v);
        }
        return v;
      };
    };
    const displayDayStart = dayStartFor(displayZone);
    function makeOccurrence(p, stored, kind, civilStart, overridden) {
      const item = p.item;
      const override = findOverride(item, kind, civilStart);
      const eff = { ...item, ...override || {} };
      const cat = categoryById.get(eff.categoryId) || categoryById.get(NEUTRAL_KEY);
      const palette = eff.color || cat.color || NEUTRAL_KEY;
      const occNotices = [];
      const span = occurrenceSpan(item, kind, civilStart, override || {});
      const { allDay } = span;
      let startDate = span.startDate;
      let startTime = span.startTime;
      let endDate = span.endDate;
      let endTime = span.endTime;
      let startMs;
      let endMs;
      let days = null;
      let occZone = null;
      if (allDay) {
        startMs = displayDayStart(startDate);
        endMs = displayDayStart(endDate);
      } else {
        occZone = p.zone;
        const fromOverride = span.fromOverride === true;
        const pins = fromOverride ? p.patchPins.get(override) ?? {} : {};
        const startKey = kind === "task" ? "dueDate" : "start";
        const startFromPatch = fromOverride && has(override, startKey);
        const endFromPatch = fromOverride && kind === "event" && has(override, "end");
        const startPin = startFromPatch ? pins.start : p.basePins.start;
        const endPin = kind === "task" ? void 0 : endFromPatch ? pins.end : startFromPatch ? void 0 : p.basePins.end;
        const startCivil = `${startDate}T${startTime}`;
        const endCivil = `${endDate}T${endTime}`;
        if (startPin !== void 0) {
          startMs = startPin;
          endMs = kind === "task" ? startPin : endPin !== void 0 ? endPin : civilToInstant(endDate, endTime, occZone).epochMs;
        } else {
          const conv = civilSpanToInstants(startCivil, kind === "task" ? startCivil : endCivil, occZone);
          if (conv.disambiguation === "gap" || conv.disambiguation === "unreachable") occNotices.push("shifted_forward");
          else if (conv.disambiguation === "fold") occNotices.push("ambiguous_fold");
          startMs = conv.startMs;
          endMs = endPin !== void 0 ? endPin : conv.endMs;
        }
        if (endMs < startMs) endMs = startMs;
        if (p.zoneStatus === "fixed" || p.zoneStatus === "standin") occNotices.push("tz_unknown");
        const s = instantToCivil(startMs, occZone);
        const e = instantToCivil(endMs, occZone);
        startDate = s.date;
        startTime = s.time;
        endDate = e.date;
        endTime = e.time;
        days = civilDaysCovered(startMs, endMs, occZone, dayStartFor(occZone));
      }
      const { firstDay, lastDay } = inclusiveDaySpan(startDate, startTime, endDate, endTime, allDay);
      const recurring = Boolean(item.recurrence || Array.isArray(item.rdates) && item.rdates.length > 0);
      const doneForOccurrence = kind === "task" ? recurring ? Boolean(item.completions[civilStart]) : eff.done === true : false;
      const doneAtForOccurrence = kind === "task" ? recurring ? item.completions[civilStart] ?? null : item.doneAt ?? null : null;
      return {
        key: `${item.id}@${civilStart}`,
        itemId: item.id,
        kind,
        title: eff.title,
        description: eff.description ?? "",
        categoryId: eff.categoryId ?? null,
        categoryName: cat.name,
        palette,
        color: eff.color ?? null,
        allDay,
        dateOnly: kind === "task" ? allDay : false,
        start: { date: startDate, time: startTime },
        endExclusive: { date: endDate, time: endTime },
        startMs,
        endMs,
        days,
        firstDay,
        lastDay,
        // The item's own zone for a timed occurrence (its stored ID, verbatim); null when floating.
        zone: allDay ? null : stored.zone ?? null,
        // Set by toDisplayView when the occurrence is shown on another zone's wall clock (T-13).
        itemTime: null,
        done: doneForOccurrence,
        doneAt: doneAtForOccurrence,
        // §10.5/A-12 (plan T-14): unfinished tasks only. A timed-due task is overdue once the
        // due instant itself has passed; a date-only task flips the day AFTER the due date,
        // judged against the DISPLAY zone's today (`todayDate`) — its due day is never overdue.
        // A completed task is never overdue; the strike-through is its state.
        overdue: kind === "task" && !doneForOccurrence && (allDay ? todayDate > startDate : now > startMs),
        recurring: Boolean(item.recurrence || Array.isArray(item.rdates) && item.rdates.length > 0),
        overridden: Boolean(overridden),
        notices: occNotices,
        truncated: false
      };
    }
    for (const [list, kind] of [[doc.events, "event"], [doc.tasks, "task"]]) {
      for (const stored of list) {
        byId.set(stored.id, { kind, item: stored });
        const p = projectItem(stored, kind, displayZone);
        const converts = p.zone !== displayZone && needsZone(stored, kind);
        const scanRange = converts ? widened : range;
        const { occurrences, truncated: t } = expandSeries(p.item, kind, scanRange, { zone: p.zone });
        if (t) truncated = true;
        for (const o of occurrences) {
          let rec = makeOccurrence(p, stored, kind, o.civilStart, o.overridden);
          rec.truncated = t;
          if (hiddenCategoryIds && hiddenCategoryIds.has(categoryById.has(rec.categoryId) ? rec.categoryId : NEUTRAL_KEY)) continue;
          if (converts && !rec.allDay) rec = toDisplayView(rec, displayZone, displayDayStart);
          if (rec.firstDay < range.endExclusive && rec.lastDay >= range.start) collected.push(rec);
        }
      }
    }
    collected.sort((a, b) => a.startMs - b.startMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let finalOccurrences = collected;
    if (finalOccurrences.length > LIMITS.maxOccurrencesInView) {
      finalOccurrences = finalOccurrences.slice(0, LIMITS.maxOccurrencesInView);
      notices.push({
        level: "notice",
        code: "limit_exceeded",
        message: `Showing the first ${LIMITS.maxOccurrencesInView} items \u2014 narrow the range or open Agenda.`
      });
    }
    if (truncated) {
      notices.push({ level: "notice", code: "truncated", message: "A repeating item was too large to expand fully and is marked truncated." });
    }
    return Object.freeze({
      occurrences: Object.freeze(finalOccurrences),
      byId,
      categories,
      truncated,
      notices,
      todayDate
    });
  }
  function viewRange(view, anchorDate, settings, opts = {}) {
    const f = settings.firstDayOfWeek ?? 0;
    if (view === "month") {
      const y = +anchorDate.slice(0, 4);
      const mo = +anchorDate.slice(5, 7);
      const first = `${anchorDate.slice(0, 4)}-${String(mo).padStart(2, "0")}-01`;
      const lastOrd = dayOrdinal(first) + new Date(Date.UTC(y, mo, 0)).getUTCDate() - 1;
      const last = civilDateFromOrdinal(lastOrd);
      const gridStart = startOfWeek(first, f);
      const gridEndExclusive = addDays(startOfWeek(last, f), 7);
      return { view, anchor: anchorDate, start: gridStart, endExclusive: gridEndExclusive, dayCount: dayOrdinal(gridEndExclusive) - dayOrdinal(gridStart) };
    }
    if (view === "week" || view === "day") {
      const collapsed = opts.narrow === true && view === "week";
      const dayCount = view === "day" || collapsed ? 1 : 7;
      const start2 = collapsed || view === "day" ? anchorDate : startOfWeek(anchorDate, f);
      return { view, anchor: anchorDate, start: start2, endExclusive: addDays(start2, dayCount), dayCount, collapsed };
    }
    const start = anchorDate;
    return { view, anchor: anchorDate, start, endExclusive: addDays(start, LIMITS.agendaHorizonDays), dayCount: LIMITS.agendaHorizonDays };
  }
  function expandedRange(range, lookaheadDays = LIMITS.expansionLookaheadDays) {
    return { start: addDays(range.start, -lookaheadDays), endExclusive: addDays(range.endExclusive, lookaheadDays) };
  }

  // src/calloy/plan.js
  var DEFAULT_MONTH_GEOMETRY = Object.freeze({
    dayNumberHeight: 24,
    chipHeight: 20,
    chipsPerDay: 4,
    ribbonHeight: 16,
    ribbonGap: 2
  });
  function monthGeometry(input = {}) {
    const dayNumberHeight = input.dayNumberHeight ?? DEFAULT_MONTH_GEOMETRY.dayNumberHeight;
    const chipHeight = input.chipHeight ?? DEFAULT_MONTH_GEOMETRY.chipHeight;
    const ribbonHeight = input.ribbonHeight ?? DEFAULT_MONTH_GEOMETRY.ribbonHeight;
    const ribbonGap = input.ribbonGap ?? DEFAULT_MONTH_GEOMETRY.ribbonGap;
    const rows = Math.max(1, input.rows ?? 5);
    const cellHeight = input.cellHeight ?? 120;
    const chipsSpace = cellHeight - dayNumberHeight - 6;
    const chipsPerDay = input.chipsPerDay ?? Math.min(6, Math.max(2, Math.floor(chipsSpace / chipHeight)));
    return { rows, cellHeight, dayNumberHeight, chipHeight, chipsPerDay, ribbonHeight, ribbonGap };
  }
  function pastTermItemIds(model, termEnd) {
    const ids = /* @__PURE__ */ new Set();
    if (!termEnd || !model?.byId) return ids;
    const termOrd = dayOrdinal(termEnd);
    for (const [id, entry] of model.byId) {
      if (!entry?.item?.recurrence) continue;
      const p = projectItem(entry.item, entry.kind, "UTC");
      const { lastOrd } = compileSeries(p.item, entry.kind, { zone: p.zone });
      if (lastOrd === null || lastOrd > termOrd) ids.add(id);
    }
    return ids;
  }
  function coversDay(occ, date) {
    return occ.firstDay <= date && occ.lastDay >= date;
  }
  function planMonth(model, range, geometryInput = {}) {
    const weeks = [];
    for (let s = dayOrdinal(range.start); s < dayOrdinal(range.endExclusive); s += 7) {
      const dates = [];
      for (let i = 0; i < 7; i++) dates.push(civilDateFromOrdinal(s + i));
      weeks.push({ start: dates[0], end: dates[6], dates });
    }
    const geometry = monthGeometry({ rows: weeks.length, ...geometryInput });
    const anchorMonth = range.anchor.slice(0, 7);
    const pastTermIds = pastTermItemIds(model, geometryInput.termEnd);
    const planWeeks = weeks.map((week) => {
      const ribbons = [];
      for (const o of model.occurrences) {
        if (o.lastDay === o.firstDay) continue;
        if (o.firstDay > week.end || o.lastDay < week.start) continue;
        const segFirst = o.firstDay < week.start ? week.start : o.firstDay;
        const segLast = o.lastDay > week.end ? week.end : o.lastDay;
        ribbons.push({
          key: o.key,
          itemId: o.itemId,
          title: o.title,
          palette: o.palette,
          kind: o.kind,
          allDay: o.allDay,
          dateOnly: o.dateOnly,
          done: o.done,
          start: o.start,
          endExclusive: o.endExclusive,
          itemTime: o.itemTime ?? null,
          categoryName: o.categoryName,
          truncated: o.truncated,
          firstDay: o.firstDay,
          lastDay: o.lastDay,
          startCol: dayOrdinal(segFirst) - dayOrdinal(week.start),
          colSpan: dayOrdinal(segLast) - dayOrdinal(segFirst) + 1,
          continuesPrev: week.start > o.firstDay,
          continuesNext: week.end < o.lastDay,
          pastTerm: pastTermIds.has(o.itemId),
          lane: 0
        });
      }
      ribbons.sort((a, b) => b.colSpan - a.colSpan || (a.firstDay < b.firstDay ? -1 : a.firstDay > b.firstDay ? 1 : 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const lanes = [];
      for (const seg of ribbons) {
        let lane = lanes.findIndex((occupied) => {
          for (let c = seg.startCol; c < seg.startCol + seg.colSpan; c++) if (occupied[c]) return false;
          return true;
        });
        if (lane === -1) {
          lane = lanes.length;
          lanes.push([]);
        }
        for (let c = seg.startCol; c < seg.startCol + seg.colSpan; c++) lanes[lane][c] = true;
        seg.lane = lane;
      }
      const ribbonPad = lanes.length ? lanes.length * (geometry.ribbonHeight + geometry.ribbonGap) : 0;
      const chipLimit = Math.max(1, Math.min(
        geometry.chipsPerDay,
        Math.floor((geometry.cellHeight - ribbonPad - geometry.dayNumberHeight - 6) / geometry.chipHeight)
      ));
      const days = week.dates.map((date, col) => {
        const todays = model.occurrences.filter((o) => o.lastDay === o.firstDay && coversDay(o, date));
        todays.sort(chipComparator);
        const isExpanded = Boolean(geometryInput.expandedDays?.has(date));
        const limit = isExpanded ? todays.length : chipLimit;
        const shown = todays.slice(0, limit);
        const hidden = todays.slice(limit);
        const toChip = (o) => ({
          key: o.key,
          itemId: o.itemId,
          title: o.title,
          palette: o.palette,
          kind: o.kind,
          allDay: o.allDay,
          dateOnly: o.dateOnly,
          done: o.done,
          start: o.start,
          endExclusive: o.endExclusive,
          itemTime: o.itemTime ?? null,
          categoryName: o.categoryName,
          truncated: o.truncated,
          firstDay: o.firstDay,
          lastDay: o.lastDay,
          pastTerm: pastTermIds.has(o.itemId)
        });
        const ribbonCount = ribbons.reduce((n, s) => n + (col >= s.startCol && col < s.startCol + s.colSpan ? 1 : 0), 0);
        return {
          date,
          inMonth: date.slice(0, 7) === anchorMonth,
          inTerm: isInTerm(date, geometryInput),
          isToday: date === model.todayDate,
          chips: shown.map(toChip),
          // The unpainted remainder, as full chip objects: an expanded day paints them, and the
          // collapsed cell label names them so a screen reader hears what "+n more" is hiding.
          hiddenChips: hidden.map(toChip),
          hiddenCount: hidden.length,
          collapsedCount: isExpanded ? Math.max(0, todays.length - chipLimit) : 0,
          expanded: isExpanded,
          totalCount: todays.length + ribbonCount
        };
      });
      return { dates: week.dates, ribbons, ribbonLanes: lanes.length, ribbonPad, chipLimit, days };
    });
    return { geometry, weeks: planWeeks };
  }
  function chipComparator(a, b) {
    const rank = (o) => o.allDay && !o.dateOnly ? 0 : o.kind === "event" ? 1 : o.kind === "task" && !o.dateOnly ? 2 : 3;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const ta = a.allDay || a.dateOnly ? "" : a.start.time;
    const tb = b.allDay || b.dateOnly ? "" : b.start.time;
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  }
  var DEFAULT_TIME_GRID_GEOMETRY = Object.freeze({
    hourHeight: 48,
    // Full day by default (spec §3.2): the whole day scrolls, so nothing outside 07:00–22:00 is
    // hidden or pinned unless the user narrows the window themselves. The open-time anchor for this
    // full-day window is 08:00 (view-timegrid.js), not dayStartHour + 1.
    dayStartHour: 0,
    dayEndHour: 24,
    slotMinutes: 15,
    maxStack: 4,
    alldayRows: 3,
    eventMinHeight: 20,
    eventInlineHeight: 34,
    // PACKING INPUT clips boxes to [max(0, dayStartHour*60 - margin), min(1440, dayEndHour*60 + margin)].
    // The margin must be >= the window offset or the clip silently eats a legitimate continuation box:
    // with a 60-minute margin, A-19's 22:00-01:30 event loses its 00:00-01:30 half on the second day
    // (clip lower bound 06:00 > interval end 01:30). A full-day margin makes the clamp in-day no-op,
    // which is what A-19 requires.
    clipMarginMinutes: 1440,
    defaultDurationMinutes: 60
  });
  function timeGridGeometry(input = {}) {
    const d = DEFAULT_TIME_GRID_GEOMETRY;
    const dayStartHour = Math.min(23, Math.max(0, input.dayStartHour ?? d.dayStartHour));
    const dayEndHour = Math.min(24, Math.max(dayStartHour + 1, input.dayEndHour ?? d.dayEndHour));
    const hourHeight = input.hourHeight ?? d.hourHeight;
    const hourRows = dayEndHour - dayStartHour;
    return Object.freeze({
      dayStartHour,
      dayEndHour,
      hourRows,
      hourHeight,
      gridHeight: hourRows * hourHeight,
      slotMinutes: Math.max(1, input.slotMinutes ?? d.slotMinutes),
      maxStack: Math.max(1, input.maxStack ?? d.maxStack),
      alldayRows: Math.max(1, input.alldayRows ?? d.alldayRows),
      eventMinHeight: input.eventMinHeight ?? d.eventMinHeight,
      eventInlineHeight: input.eventInlineHeight ?? d.eventInlineHeight,
      clipMarginMinutes: input.clipMarginMinutes ?? d.clipMarginMinutes,
      defaultDurationMinutes: input.defaultDurationMinutes ?? d.defaultDurationMinutes
    });
  }
  function minuteToY(minutes, geometry) {
    return (minutes - geometry.dayStartHour * 60) / 60 * geometry.hourHeight;
  }
  function yToMinute(y, geometry) {
    return y / geometry.hourHeight * 60 + geometry.dayStartHour * 60;
  }
  function snapMinutes(minutes, slotMinutes) {
    return Math.floor(minutes / slotMinutes) * slotMinutes;
  }
  function createRangeFromY(y, geometry) {
    const raw = snapMinutes(yToMinute(y, geometry), geometry.slotMinutes);
    const startMin = Math.min(Math.max(raw, 0), 1440 - geometry.defaultDurationMinutes);
    return { startMin, endMin: startMin + geometry.defaultDurationMinutes };
  }
  function packColumn(date, boxes, geometry, expandedClusters) {
    const sorted = [...boxes].sort(
      (a, b) => a.startMin - b.startMin || b.endMin - b.startMin - (a.endMin - a.startMin) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    );
    const clusters = [];
    let cluster = null;
    for (const box of sorted) {
      if (!cluster || box.startMin >= cluster.endMin) {
        cluster = { date, startMin: box.startMin, endMin: box.endMin, boxes: [] };
        clusters.push(cluster);
      }
      cluster.boxes.push(box);
      if (box.endMin > cluster.endMin) cluster.endMin = box.endMin;
    }
    const out = [];
    for (const c of clusters) {
      const columnEnds = [];
      for (const box of c.boxes) {
        let col = columnEnds.findIndex((end) => end <= box.startMin);
        if (col === -1) {
          col = columnEnds.length;
          columnEnds.push(box.endMin);
        } else {
          columnEnds[col] = box.endMin;
        }
        box.col = col;
      }
      const columnCount = columnEnds.length;
      const clusterKey = `${c.date}:${c.startMin}`;
      const expanded = Boolean(expandedClusters && expandedClusters.has(clusterKey));
      const capped = !expanded && columnCount > geometry.maxStack;
      const totalColumns = capped ? geometry.maxStack : columnCount;
      const shownLimit = capped ? geometry.maxStack - 1 : columnCount;
      let hidden = 0;
      for (const box of c.boxes) {
        if (box.col >= shownLimit) {
          hidden += 1;
          continue;
        }
        let span = 1;
        for (let col = box.col + 1; col < shownLimit; col++) {
          const blocked = c.boxes.some(
            (o) => o !== box && o.col === col && o.startMin < box.endMin && o.endMin > box.startMin
          );
          if (blocked) break;
          span += 1;
        }
        const top = minuteToY(box.startMin, geometry);
        const height = Math.max(geometry.eventMinHeight, minuteToY(box.endMin, geometry) - top);
        out.push({
          ...box,
          span,
          clusterKey,
          leftPercent: box.col / totalColumns * 100,
          widthPercent: span / totalColumns * 100,
          top,
          height,
          compact: height < geometry.eventInlineHeight
        });
      }
      if (capped) {
        const top = minuteToY(c.startMin, geometry);
        out.push({
          marker: true,
          key: `${clusterKey}#more`,
          clusterKey,
          itemId: null,
          startMin: c.startMin,
          endMin: c.endMin,
          col: geometry.maxStack - 1,
          hiddenCount: hidden,
          leftPercent: (geometry.maxStack - 1) / totalColumns * 100,
          widthPercent: 1 / totalColumns * 100,
          top,
          height: Math.max(geometry.eventMinHeight, minuteToY(c.endMin, geometry) - top),
          compact: false
        });
      }
    }
    return out;
  }
  function pinEdge(rawStart, rawEnd, geometry) {
    if (rawEnd <= geometry.dayStartHour * 60) return "top";
    if (rawStart >= geometry.dayEndHour * 60) return "bottom";
    return null;
  }
  function pinnedInterval(edge, geometry) {
    const lo = geometry.dayStartHour * 60;
    const hi = geometry.dayEndHour * 60;
    const minHeight = Math.max(geometry.eventMinHeight, geometry.eventInlineHeight);
    const wanted = Math.ceil(minHeight / geometry.hourHeight * 60 / geometry.slotMinutes) * geometry.slotMinutes;
    const minutes = Math.min(hi - lo, Math.max(geometry.slotMinutes, wanted));
    return edge === "top" ? { startMin: lo, endMin: lo + minutes } : { startMin: hi - minutes, endMin: hi };
  }
  function packAllDayColumn(date, entries, geometry, expandedDays) {
    const sorted = [...entries].sort(
      (a, b) => b.spanDays - a.spanDays || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    );
    const expanded = Boolean(expandedDays && expandedDays.has(date));
    if (!expanded && sorted.length > geometry.alldayRows) {
      const shown = sorted.slice(0, geometry.alldayRows - 1);
      const hiddenCount = sorted.length - shown.length;
      return {
        expanded: false,
        hiddenCount,
        lanes: [...shown, { marker: true, key: `${date}#allday-more`, hiddenCount }]
      };
    }
    return { expanded, hiddenCount: 0, lanes: sorted };
  }
  function planTimeGrid(model, range, geometryInput = {}) {
    const geometry = timeGridGeometry(geometryInput);
    const dates = [];
    for (let o = dayOrdinal(range.start); o < dayOrdinal(range.endExclusive); o++) dates.push(civilDateFromOrdinal(o));
    const lo = Math.max(0, geometry.dayStartHour * 60 - geometry.clipMarginMinutes);
    const hi = Math.min(1440, geometry.dayEndHour * 60 + geometry.clipMarginMinutes);
    const timedByDate = new Map(dates.map((d) => [d, []]));
    const stripByDate = new Map(dates.map((d) => [d, []]));
    let outsideWindowCount = 0;
    function stripEntry(occ, date, caps, spanDays, outsideWindow, timed) {
      if (!stripByDate.has(date)) return;
      stripByDate.get(date).push({
        key: occ.key,
        itemId: occ.itemId,
        kind: occ.kind,
        title: occ.title,
        palette: occ.palette,
        done: occ.done,
        recurring: occ.recurring,
        allDay: !timed,
        dateOnly: occ.dateOnly,
        start: occ.start,
        endExclusive: occ.endExclusive,
        itemTime: occ.itemTime ?? null,
        caps,
        spanDays,
        outsideWindow,
        truncated: occ.truncated
      });
    }
    for (const occ of model.occurrences) {
      const startOrd = dayOrdinal(occ.start.date);
      const endOrd = dayOrdinal(occ.lastDay);
      const totalSpan = Math.max(1, dayOrdinal(occ.lastDay) - dayOrdinal(occ.firstDay) + 1);
      if (occ.allDay || occ.dateOnly) {
        for (let o = dayOrdinal(occ.firstDay); o <= dayOrdinal(occ.lastDay); o++) {
          const d = civilDateFromOrdinal(o);
          stripEntry(occ, d, { startsHere: o === dayOrdinal(occ.firstDay), endsHere: o === dayOrdinal(occ.lastDay) }, totalSpan, false, false);
        }
        continue;
      }
      const multiDay = endOrd > startOrd;
      for (let o = startOrd; o <= endOrd; o++) {
        const d = civilDateFromOrdinal(o);
        if (!timedByDate.has(d)) continue;
        const dOrd = o;
        if (multiDay && dOrd !== startOrd && dOrd !== endOrd) {
          stripEntry(occ, d, { startsHere: false, endsHere: false }, totalSpan, false, true);
          continue;
        }
        const startsHere = dOrd === startOrd;
        const endsHere = dOrd === endOrd;
        const rawStart = startsHere ? timeToMinutes(occ.start.time) : 0;
        let rawEnd = endsHere ? timeToMinutes(occ.endExclusive.time) : 1440;
        if (endsHere && rawEnd === 0) rawEnd = 1440;
        if (occ.kind === "task") rawEnd = rawStart + geometry.slotMinutes;
        const pinned = pinEdge(rawStart, rawEnd, geometry);
        const layout = pinned ? pinnedInterval(pinned, geometry) : { startMin: Math.max(rawStart, lo), endMin: Math.min(rawEnd, hi) };
        const box = {
          key: occ.key,
          itemId: occ.itemId,
          kind: occ.kind,
          title: occ.title,
          palette: occ.palette,
          done: occ.done,
          recurring: occ.recurring,
          description: occ.description,
          dateOnly: false,
          start: occ.start,
          endExclusive: occ.endExclusive,
          itemTime: occ.itemTime ?? null,
          // Instants travel with the box so the header can state the *elapsed* duration (A-5).
          // Civil minutes drive the geometry; the elapsed span only appears in the label.
          startMs: occ.startMs,
          endMs: occ.endMs,
          caps: { startsHere, endsHere },
          rawStart,
          rawEnd,
          startMin: layout.startMin,
          endMin: layout.endMin,
          // Flagged and pinned, never dropped (spec §5.2). Painted at its real minutes, a box wholly
          // outside the window would land at a negative top (above the scroll origin, where no
          // scrolling reaches it) or below the drawn grid, so it is pinned to the nearest edge
          // instead; its true time travels in rawStart/rawEnd, start/endExclusive and the label.
          outsideVisibleHours: pinned !== null,
          pinned,
          truncated: occ.truncated
        };
        if (box.outsideVisibleHours) outsideWindowCount += 1;
        timedByDate.get(d).push(box);
      }
    }
    const columns = dates.map((date) => ({
      date,
      isToday: date === model.todayDate,
      boxes: packColumn(date, timedByDate.get(date), geometry, geometryInput.expandedClusters),
      allDay: packAllDayColumn(date, stripByDate.get(date), geometry, geometryInput.expandedDays)
    }));
    const hourLines = [];
    for (let h = geometry.dayStartHour; h < geometry.dayEndHour; h++) {
      hourLines.push({ hour: h, y: minuteToY(h * 60, geometry), label: h });
    }
    return {
      geometry,
      dates,
      columns,
      hourLines,
      gridHeight: geometry.gridHeight,
      outsideWindowCount
    };
  }
  function agendaComparator(a, b) {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const rank = (r) => !r.allDay ? 0 : r.kind === "event" ? 1 : 2;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const ta = a.allDay ? "" : a.start.time;
    const tb = b.allDay ? "" : b.start.time;
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  }
  function planAgenda(model, range, opts = {}) {
    const hideCompleted = opts.hideCompleted === true;
    const tasksOnly = opts.tasksOnly === true;
    const extraOverdue = Array.isArray(opts.extraOverdue) ? opts.extraOverdue : [];
    const byDate = /* @__PURE__ */ new Map();
    for (let o = dayOrdinal(range.start); o < dayOrdinal(range.endExclusive); o++) {
      byDate.set(civilDateFromOrdinal(o), []);
    }
    const toRow = (occ) => ({
      key: occ.key,
      itemId: occ.itemId,
      kind: occ.kind,
      title: occ.title,
      description: occ.description,
      hasDescription: Boolean(occ.description),
      palette: occ.palette,
      categoryName: occ.categoryName,
      allDay: occ.allDay,
      dateOnly: occ.dateOnly,
      done: occ.done,
      overdue: occ.overdue,
      recurring: occ.recurring,
      start: occ.start,
      endExclusive: occ.endExclusive,
      itemTime: occ.itemTime ?? null,
      notices: occ.notices,
      truncated: occ.truncated
    });
    const overdue = [];
    const seenOverdue = /* @__PURE__ */ new Set();
    if (tasksOnly) {
      for (const occ of extraOverdue) {
        if (occ.kind !== "task" || occ.done || occ.overdue !== true) continue;
        if (seenOverdue.has(occ.key)) continue;
        seenOverdue.add(occ.key);
        overdue.push(toRow(occ));
      }
    }
    for (const occ of model.occurrences) {
      if (hideCompleted && occ.done) continue;
      if (tasksOnly && occ.kind !== "task") continue;
      if (occ.lastDay < range.start || occ.firstDay >= range.endExclusive) continue;
      if (tasksOnly && occ.overdue === true && !occ.done) {
        if (!seenOverdue.has(occ.key)) {
          seenOverdue.add(occ.key);
          overdue.push(toRow(occ));
        }
        continue;
      }
      const firstDayInRange = occ.firstDay < range.start ? range.start : occ.firstDay;
      if (byDate.has(firstDayInRange)) {
        byDate.get(firstDayInRange).push(toRow(occ));
      }
    }
    overdue.sort((a, b) => {
      const ad = a.start?.date ?? "";
      const bd = b.start?.date ?? "";
      if (ad !== bd) return ad < bd ? -1 : 1;
      return agendaComparator(a, b);
    });
    const days = [];
    let itemCount = overdue.length;
    for (const [date, rows] of byDate) {
      rows.sort(agendaComparator);
      if (tasksOnly && rows.length === 0) continue;
      itemCount += rows.length;
      days.push({ date, rows, total: rows.length });
    }
    return {
      days,
      overdue,
      tasksOnly,
      horizon: { start: range.start, endExclusive: range.endExclusive, days: byDate.size },
      itemCount,
      todayDate: model.todayDate
    };
  }

  // src/calloy/dom.js
  function el(tag, attrs = {}, children2 = []) {
    const node = document.createElement(tag);
    applyAttrs(node, attrs);
    append(node, children2);
    return node;
  }
  function applyAttrs(node, attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === void 0 || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key === "style" && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (k.startsWith("--")) node.style.setProperty(k, String(v));
          else node.style[k] = v;
        }
      } else if (key === "aria" && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) if (v !== null && v !== void 0 && v !== false) node.setAttribute(`aria-${k}`, String(v));
      } else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value === true) node.setAttribute(key, "");
      else node.setAttribute(key, String(value));
    }
  }
  function append(node, children2) {
    const list = Array.isArray(children2) ? children2 : [children2];
    for (const child of list) {
      if (child === null || child === void 0 || child === false) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  // src/calloy/view-month.js
  var isMultiDay = (occ) => Boolean(occ.firstDay && occ.lastDay && occ.firstDay !== occ.lastDay);
  function chipLabel(occ, locale) {
    let label;
    if (occ.kind === "task") {
      const due = occ.dateOnly ? `due ${occ.categoryName}` : `due ${time(occ.start.time, locale)}, ${occ.categoryName}`;
      label = occ.done ? `${occ.title}, done, ${due}` : `${occ.title}, ${due}`;
    } else if (isMultiDay(occ)) {
      const timed = !occ.allDay && Boolean(occ.start?.time);
      const startText = timed ? ` ${time(occ.start.time, locale)}` : "";
      const endText = timed && occ.endExclusive?.time ? ` to ${dateLong(occ.endExclusive.date ?? occ.lastDay, locale)} ${time(occ.endExclusive.time, locale)}` : ` to ${dateLong(occ.lastDay, locale)}`;
      const span = `${dateLong(occ.firstDay, locale)}${startText}${endText}`;
      label = occ.allDay ? `${occ.title}, ${span}, all day, ${occ.categoryName}` : `${occ.title}, ${span}, ${occ.categoryName}`;
    } else if (occ.allDay) label = `${occ.title}, all day, ${occ.categoryName}`;
    else label = `${occ.title}, ${timeRange(occ.start.time, occ.endExclusive.time, locale)}, ${occ.categoryName}`;
    label += itemZoneNote(occ.itemTime, occ.start?.date, locale);
    const notes = [];
    if (occ.continues?.prev) notes.push("continued from the previous day");
    if (occ.continues?.next) notes.push("continues to the next day");
    if (occ.truncated) notes.push("truncated");
    if (occ.pastTerm) notes.push("past term end");
    return notes.length ? `${label}, ${notes.join(", ")}` : label;
  }
  function ribbonLabel(seg, locale) {
    return chipLabel({ ...seg, continues: { prev: seg.continuesPrev, next: seg.continuesNext } }, locale);
  }
  function cellLabel(day, covering, locale) {
    const n = day.totalCount;
    const head = `${dateLong(day.date, locale)}, ${n} ${n === 1 ? "item" : "items"}`;
    if (n === 0) return head;
    const parts = [
      ...covering.map((s) => ribbonLabel(s, locale)),
      ...(day.hiddenChips ?? []).map((c) => chipLabel(c, locale)),
      ...day.chips.map((c) => chipLabel(c, locale))
    ];
    return `${head}: ${parts.join("; ")}`;
  }
  var truncatedMark = () => el("span", { class: "ntcal-truncated", "aria-hidden": "true", text: "\u26A0" });
  var pastTermMark = () => el("span", { class: "ntcal-past-term", "aria-hidden": "true", text: "\u26A0 past term end" });
  function renderMonth(container, ctx) {
    const { plan, locale, callbacks } = ctx;
    clear(container);
    const month = el("section", { class: "ntcal-month", "aria-labelledby": ctx.titleId });
    const head = el("div", { class: "ntcal-month-head", "aria-hidden": "true" });
    for (const date of plan.weeks[0].dates) {
      head.appendChild(el("div", { class: "ntcal-colhead", text: dayNameShort(date, locale) }));
    }
    month.appendChild(head);
    for (const week of plan.weeks) {
      const weekBox = el("div", { class: "ntcal-month-week" });
      if (week.ribbonPad > 0) {
        weekBox.style.setProperty("--ntcal-week-pad", `${week.ribbonPad}px`);
        weekBox.style.setProperty("--ntcal-ribbon-height", `${plan.geometry.ribbonHeight}px`);
      }
      const gap = plan.geometry.ribbonGap;
      const pct = (n) => `${n * 100 / 7}%`;
      for (const [i, day] of week.days.entries()) {
        const covering = week.ribbons.filter((s) => i >= s.startCol && i < s.startCol + s.colSpan);
        const cell = el("article", {
          class: "ntcal-cell",
          tabIndex: -1,
          dataset: { ntcalDate: day.date },
          "aria-label": cellLabel(day, covering, locale),
          // Empty space in the cell creates an all-day event (spec §6.1, A-10). Clicks on the day
          // number or a chip have their own target, so they never reach this branch.
          onClick: (event) => {
            if (event?.target === cell) callbacks.onCreate?.(day.date, true);
          }
        });
        if (i === 0) cell.classList.add("ntcal-cell--firstcol");
        if (!day.inMonth) cell.classList.add("ntcal-cell--outside");
        if (!day.inTerm) cell.classList.add("ntcal-cell--frozen");
        if (day.isToday) cell.classList.add("ntcal-cell--today");
        for (const seg of covering) {
          if (i !== seg.startCol) continue;
          const ribbon = el("button", {
            type: "button",
            class: "ntcal-ribbon",
            dataset: { occKey: seg.key, itemId: seg.itemId, kind: seg.kind, color: seg.palette, pastTerm: String(Boolean(seg.pastTerm)) },
            style: {
              left: `calc(${pct(seg.startCol)} + 2px)`,
              width: `calc(${pct(seg.colSpan)} - 5px)`,
              top: `${seg.lane * (plan.geometry.ribbonHeight + gap)}px`
            },
            "aria-label": ribbonLabel(seg, locale),
            onClick: () => callbacks.onOpenOccurrence?.(seg.itemId, seg.key)
          }, [
            // A timed span shows its start time like a one-day chip does; an all-day ribbon shows
            // none. The chip-time class rides along so narrow mode hides it exactly like chip times.
            seg.allDay || seg.dateOnly || !seg.start?.time ? null : el("span", { class: "ntcal-ribbon-time ntcal-chip-time", text: compactTime(seg.start.time, locale) }),
            el("span", {
              class: "ntcal-ribbon-title",
              text: `${seg.continuesPrev ? "\xAB " : ""}${seg.title}${seg.continuesNext ? " \xBB" : ""}`
            }),
            seg.truncated ? truncatedMark() : null,
            seg.pastTerm ? pastTermMark() : null
          ]);
          cell.appendChild(ribbon);
        }
        const numBtn = el("button", {
          type: "button",
          class: "ntcal-daynum",
          "aria-label": dateLong(day.date, locale),
          text: String(+day.date.slice(8, 10)),
          onClick: () => callbacks.onDayNumber?.(day.date)
        });
        if (day.isToday) numBtn.setAttribute("aria-current", "date");
        cell.appendChild(numBtn);
        const chips = el("div", { class: "ntcal-chips" });
        for (const chip of day.chips) {
          const chipNode = el("button", {
            type: "button",
            class: `ntcal-chip ntcal-chip--${chip.kind}`,
            dataset: { occKey: chip.key, itemId: chip.itemId, kind: chip.kind, color: chip.palette, pastTerm: String(Boolean(chip.pastTerm)) },
            "aria-label": chipLabel(chip, locale),
            onClick: () => callbacks.onOpenOccurrence?.(chip.itemId, chip.key)
          }, [
            chip.done ? el("span", { class: "ntcal-chip-check", "aria-hidden": "true", text: "\u2713" }) : null,
            // Wide shows a compact time + title; narrow hides the time and shows a palette dot (§5.6).
            chip.allDay || chip.dateOnly ? null : el("span", { class: "ntcal-chip-time", text: compactTime(chip.start.time, locale) }),
            el("span", { class: "ntcal-chip-title", text: chip.title }),
            chip.truncated ? truncatedMark() : null,
            chip.pastTerm ? pastTermMark() : null
          ]);
          chips.appendChild(chipNode);
        }
        if (day.hiddenCount > 0) {
          chips.appendChild(el("button", {
            type: "button",
            class: "ntcal-more",
            dataset: { ntcalMore: day.date },
            // §8.1 `monthOverflow: 'day'`: the button navigates to Day view rather than disclosing
            // the hidden chips, so it is not a disclosure and carries no aria-expanded.
            "aria-expanded": ctx.monthOverflow === "day" ? null : "false",
            text: `+${day.hiddenCount} more`,
            onClick: () => callbacks.onMore?.(day.date, day.hiddenCount)
          }));
        } else if (day.expanded && day.collapsedCount > 0) {
          chips.appendChild(el("button", {
            type: "button",
            class: "ntcal-more ntcal-more--collapse",
            dataset: { ntcalMore: day.date },
            "aria-expanded": "true",
            text: `\u2212${day.collapsedCount} fewer`,
            onClick: () => callbacks.onMore?.(day.date, day.collapsedCount)
          }));
        }
        cell.appendChild(chips);
        weekBox.appendChild(cell);
      }
      month.appendChild(weekBox);
    }
    container.appendChild(month);
    return month;
  }

  // src/calloy/view-timegrid.js
  function elapsedNote(box) {
    if (typeof box.startMs !== "number" || typeof box.endMs !== "number") return "";
    const elapsed = Math.round((box.endMs - box.startMs) / 6e4);
    const wall = minutesBetween(
      `${box.start.date}T${box.start.time}`,
      `${box.endExclusive.date}T${box.endExclusive.time}`
    );
    if (elapsed === wall) return "";
    return ` (${duration(elapsed)})`;
  }
  var rangeFormatters = /* @__PURE__ */ new Map();
  var scrollMemory = /* @__PURE__ */ new WeakMap();
  function spokenRange(startTime, endTime, locale) {
    const fallback = `${time(startTime, locale)} to ${time(endTime, locale)}`;
    if (!isValidTime(startTime) || !isValidTime(endTime) || endTime <= startTime) return fallback;
    let fmt = rangeFormatters.get(locale);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "numeric", minute: "2-digit" });
      rangeFormatters.set(locale, fmt);
    }
    if (typeof fmt.formatRangeToParts !== "function") return fallback;
    const at = (t) => new Date(Date.UTC(1970, 0, 1, +t.slice(0, 2), +t.slice(3, 5)));
    const parts = fmt.formatRangeToParts(at(startTime), at(endTime));
    let lastStart = -1;
    let firstEnd = -1;
    parts.forEach((p, i) => {
      if (p.source === "startRange") lastStart = i;
      if (p.source === "endRange" && firstEnd < 0) firstEnd = i;
    });
    if (lastStart < 0 || firstEnd <= lastStart) return fallback;
    const text = (list) => list.map((p) => p.value).join("");
    return `${text(parts.slice(0, lastStart + 1))} to ${text(parts.slice(firstEnd))}`;
  }
  function boxLabel(box, locale, pastTerm) {
    const outside = box.outsideVisibleHours ? ", outside the hours shown" : "";
    const term = pastTerm ? ", past term end" : "";
    const zoneNote = itemZoneNote(box.itemTime, box.start.date, locale);
    if (box.kind === "task") return `${box.title}${box.done ? ", done" : ""}, due ${time(box.start.time, locale)}${zoneNote}${outside}${term}`;
    const head = `${box.title}, ${spokenRange(box.start.time, box.endExclusive.time, locale)}${elapsedNote(box)}${zoneNote}`;
    const notes = [];
    if (!box.caps.startsHere) notes.push(`continues from ${dateLong(box.start.date, locale)}`);
    if (!box.caps.endsHere) notes.push(`continues to ${dateLong(box.endExclusive.date, locale)}`);
    return `${notes.length ? `${head} (${notes.join(", ")})` : head}${outside}${term}`;
  }
  function stripLabel(entry, date, locale, pastTerm) {
    const day = dateLong(date, locale);
    const term = pastTerm ? ", past term end" : "";
    if (entry.outsideWindow) {
      return `${entry.title}, ${time(entry.start.time, locale)} on ${day}${itemZoneNote(entry.itemTime, date, locale)}, outside the hours shown${term}`;
    }
    if (entry.dateOnly) return `${entry.title}${entry.done ? ", done" : ""}, due ${day}, no time${term}`;
    const notes = [];
    if (!entry.caps.startsHere) notes.push("continued from an earlier day");
    if (!entry.caps.endsHere) notes.push("continues");
    return `${entry.title}, all day on ${day}${notes.length ? ` (${notes.join(", ")})` : ""}${term}`;
  }
  function taskCheck(item, { callbacks, readOnly, context = "", style }) {
    const done = item.done === true;
    const check = el("input", {
      type: "checkbox",
      class: "ntcal-tg-check",
      dataset: { occCheck: item.key, color: item.palette },
      "aria-label": `${done ? "Reopen" : "Complete"} ${item.title}${context}`,
      disabled: readOnly,
      // §8.1: read-only disables the checkbox, it does not remove it
      style
    });
    check.checked = done;
    check.addEventListener("change", () => {
      callbacks.onToggleDone?.(item.itemId, item.key);
      check.checked = done;
    });
    return check;
  }
  var pastTermMark2 = () => el("span", { class: "ntcal-past-term", "aria-hidden": "true", text: "\u26A0 past term end" });
  function paintedExtent(box, geometry) {
    const top = Math.max(0, box.top);
    const bottom = Math.min(geometry.gridHeight, box.top + box.height);
    let height = Math.max(0, bottom - top);
    const min = Math.min(geometry.eventMinHeight, geometry.gridHeight);
    if (height > 0 && height < min) {
      return { top: box.top + box.height > geometry.gridHeight ? geometry.gridHeight - min : 0, height: min };
    }
    return { top, height };
  }
  function regionDate(dateStr, locale) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Intl.DateTimeFormat(locale, { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  function renderTimeGrid(container, ctx) {
    const { plan, model, locale, callbacks, titleId, settings = {}, readOnly = false, locked = false, selectedDate = null } = ctx;
    const pastTerm = pastTermItemIds(model, settings.termEnd);
    const navKey = `${plan.dates[0] ?? ""}|${plan.dates.length}|${plan.geometry.dayStartHour}-${plan.geometry.dayEndHour}`;
    const remembered = scrollMemory.get(container);
    const rememberedScroll = !locked && remembered && remembered.navKey === navKey ? remembered.scroller.scrollTop : null;
    if (locked) scrollMemory.delete(container);
    clear(container);
    const g = plan.geometry;
    const count = plan.dates.length;
    const viewName = count === 1 ? "day" : "week";
    const inTerm = (date) => isInTerm(date, settings);
    const root = el("section", {
      class: `ntcal-tg ntcal-tg--${viewName}${locked ? " ntcal-tg--locked" : ""}`,
      dataset: { ntcalView: viewName },
      "aria-labelledby": titleId,
      style: {
        "--ntcal-columns": String(count),
        "--ntcal-hour-height": `${g.hourHeight}px`,
        "--ntcal-grid-height": `${g.gridHeight}px`,
        "--ntcal-lanes": String(g.alldayRows)
      }
    });
    const head = el("div", { class: "ntcal-tg-head" });
    head.appendChild(el("div", { class: "ntcal-tg-gutter ntcal-tg-gutter--head", text: "" }));
    const heads = el("div", { class: "ntcal-tg-dayheads" });
    for (const col of plan.columns) {
      const btn = el("button", {
        type: "button",
        class: "ntcal-tg-dayhead",
        dataset: { ntcalDate: col.date },
        "aria-label": dateLong(col.date, locale),
        onClick: () => callbacks.onDayNumber?.(col.date)
      }, [
        el("span", { class: "ntcal-tg-dayname", text: dayNameShort(col.date, locale) }),
        el("span", { class: "ntcal-tg-daynum", text: String(+col.date.slice(8, 10)) })
      ]);
      if (col.isToday) {
        btn.classList.add("ntcal-tg-dayhead--today");
        btn.setAttribute("aria-current", "date");
      }
      if (selectedDate === col.date) btn.classList.add("ntcal-tg-dayhead--selected");
      if (dow(col.date) === 0 || dow(col.date) === 6) btn.classList.add("ntcal-tg-dayhead--weekend");
      if (!inTerm(col.date)) btn.classList.add("ntcal-tg-dayhead--frozen");
      heads.appendChild(btn);
    }
    head.appendChild(heads);
    const strip = el("div", { class: "ntcal-tg-allday" });
    strip.appendChild(el("div", { class: "ntcal-tg-gutter", text: "All day" }));
    const stripCols = el("div", { class: "ntcal-tg-alldaycols" });
    for (const col of plan.columns) {
      const cell = el("div", {
        class: "ntcal-tg-alldaycol",
        dataset: { ntcalDate: col.date }
      });
      for (const entry of col.allDay.lanes) {
        if (entry.marker) {
          cell.appendChild(el("button", {
            type: "button",
            class: "ntcal-tg-allday-more",
            dataset: { ntcalMore: col.date },
            "aria-expanded": String(Boolean(col.allDay.expanded)),
            "aria-label": `${entry.hiddenCount} more items on ${dateLong(col.date, locale)}`,
            text: `+${entry.hiddenCount}`,
            onClick: () => callbacks.onMoreAllDay?.(col.date, entry.hiddenCount)
          }));
          continue;
        }
        const open = `${entry.caps.startsHere ? "" : " ntcal-tg-alldaychip--open-start"}${entry.caps.endsHere ? "" : " ntcal-tg-alldaychip--open-end"}`;
        const chip = el("button", {
          type: "button",
          class: `ntcal-tg-alldaychip${entry.dateOnly ? " ntcal-tg-alldaychip--task" : ""}${entry.done ? " ntcal-tg-alldaychip--done" : ""}${open}`,
          dataset: {
            occKey: entry.key,
            itemId: entry.itemId,
            kind: entry.kind,
            color: entry.palette,
            outsideHours: entry.outsideWindow ? "true" : "false",
            pastTerm: String(pastTerm.has(entry.itemId))
          },
          "aria-label": stripLabel(entry, col.date, locale, pastTerm.has(entry.itemId)),
          onClick: () => callbacks.onOpenOccurrence?.(entry.itemId, entry.key)
        }, [
          el("span", { class: "ntcal-tg-alldaychip-title", text: entry.title }),
          pastTerm.has(entry.itemId) ? pastTermMark2() : null
        ]);
        cell.appendChild(entry.dateOnly ? el("div", { class: "ntcal-tg-alldaytask" }, [
          chip,
          taskCheck(entry, { callbacks, readOnly, context: `, due ${dateLong(col.date, locale)}` })
        ]) : chip);
      }
      stripCols.appendChild(cell);
    }
    strip.appendChild(stripCols);
    const scroll = el("section", {
      class: "ntcal-tg-scroll",
      "aria-label": `${viewName === "day" ? "Day" : "Week"} of ${regionDate(plan.columns[0].date, locale)}`
    });
    const canvas = el("div", { class: "ntcal-tg-canvas" });
    const gutter = el("div", { class: "ntcal-tg-gutter ntcal-tg-gutter--hours" });
    for (const line of plan.hourLines) {
      gutter.appendChild(el("div", {
        class: "ntcal-tg-hourlabel",
        "aria-hidden": "true",
        style: { top: `${line.y}px` },
        text: hourLabel(line.hour, locale)
      }));
    }
    canvas.appendChild(gutter);
    const cols = el("div", { class: "ntcal-tg-cols" });
    const colElements = /* @__PURE__ */ new Map();
    for (const col of plan.columns) {
      const weekday = dow(col.date);
      const classes = `${weekday === 0 || weekday === 6 ? " ntcal-tg-col--weekend" : ""}${inTerm(col.date) ? "" : " ntcal-tg-col--frozen"}`;
      const colEl = el("article", {
        class: `ntcal-tg-col${classes}`,
        dataset: { ntcalDate: col.date },
        "aria-label": `${dateLong(col.date, locale)}, ${col.boxes.length} timed items`,
        // Empty space in a day column creates a timed event at the clicked slot (spec §6.1, A-16).
        onClick: (event) => {
          if (event?.target !== colEl) return;
          const y = typeof event.offsetY === "number" ? event.offsetY : 0;
          const range = createRangeFromY(y, g);
          callbacks.onCreate?.(col.date, false, minutesToClock(range.startMin));
        }
      });
      for (const box of col.boxes) {
        if (box.marker) {
          const markerExtent = paintedExtent(box, g);
          colEl.appendChild(el("button", {
            type: "button",
            class: "ntcal-tg-more",
            dataset: { clusterKey: box.clusterKey },
            style: {
              top: `${markerExtent.top}px`,
              height: `${markerExtent.height}px`,
              left: `${box.leftPercent}%`,
              width: `${box.widthPercent}%`
            },
            "aria-expanded": "false",
            "aria-label": `${box.hiddenCount} more items at ${time(minutesToClock(box.startMin), locale)} on ${dateLong(col.date, locale)}`,
            text: `+${box.hiddenCount} more`,
            onClick: () => callbacks.onExpandCluster?.(box.clusterKey, box.hiddenCount)
          }));
          continue;
        }
        const caps = `${box.caps.startsHere ? "" : " ntcal-event--from-before"}${box.caps.endsHere ? "" : " ntcal-event--to-after"}`;
        const outside = box.outsideVisibleHours ? ` ntcal-event--outside-hours ntcal-event--outside-${box.pinned === "bottom" ? "after" : "before"}` : "";
        const extent = paintedExtent(box, g);
        colEl.appendChild(el("button", {
          type: "button",
          class: `ntcal-event ntcal-event--${box.kind}${box.compact ? " ntcal-event--compact" : ""}${box.done ? " ntcal-event--done" : ""}${caps}${outside}`,
          dataset: {
            occKey: box.key,
            itemId: box.itemId,
            kind: box.kind,
            color: box.palette,
            truncated: String(Boolean(box.truncated)),
            outsideHours: box.outsideVisibleHours ? "true" : "false",
            pastTerm: String(pastTerm.has(box.itemId))
          },
          style: {
            top: `${extent.top}px`,
            height: `${extent.height}px`,
            left: `${box.leftPercent}%`,
            width: `${box.widthPercent}%`
          },
          "aria-label": boxLabel(box, locale, pastTerm.has(box.itemId)),
          onClick: () => callbacks.onOpenOccurrence?.(box.itemId, box.key)
        }, [
          el("span", { class: "ntcal-event-title", text: box.title }),
          box.compact ? null : el("span", {
            class: "ntcal-event-time",
            text: box.kind === "task" ? `Due ${compactTime(box.start.time, locale)}` : `${compactTime(box.start.time, locale)}\u2013${compactTime(box.endExclusive.time, locale)}${elapsedNote(box)}`
          }),
          pastTerm.has(box.itemId) ? pastTermMark2() : null
        ]));
        if (box.kind === "task") {
          colEl.appendChild(taskCheck(box, {
            callbacks,
            readOnly,
            style: {
              top: `${extent.top}px`,
              height: `${box.compact ? extent.height : Math.min(g.eventMinHeight, extent.height)}px`,
              left: `${box.leftPercent}%`,
              maxWidth: `${box.widthPercent / 2}%`
            }
          }));
        }
      }
      colElements.set(col.date, colEl);
      cols.appendChild(colEl);
    }
    canvas.appendChild(cols);
    const todayCol = plan.columns.find((c) => c.isToday);
    let nowLine = null;
    if (todayCol) {
      nowLine = el("div", { class: "ntcal-nowline", "aria-hidden": "true", hidden: true });
      colElements.get(todayCol.date).appendChild(nowLine);
    }
    scroll.appendChild(canvas);
    root.append(head, strip, scroll);
    container.appendChild(root);
    const fullDayWindow = g.dayStartHour === 0 && g.dayEndHour === 24;
    let anchorMin = fullDayWindow ? 8 * 60 : (g.dayStartHour + 1) * 60;
    for (const col of plan.columns) {
      for (const box of col.boxes) {
        if (!box.marker && box.startMin >= g.dayStartHour * 60) anchorMin = Math.min(anchorMin, box.startMin);
      }
    }
    if (!locked) {
      scroll.scrollTop = typeof rememberedScroll === "number" ? rememberedScroll : Math.max(0, minuteToY(anchorMin, g) - 24);
      scrollMemory.set(container, { navKey, scroller: scroll });
    }
    return {
      root,
      scroller: scroll,
      /**
       * Reposition the now-line. Returns false when today is off-screen — or when the civil minute
       * falls outside the drawn window (a 23:00 now-line in a 07:00–22:00 grid would sit below it,
       * uncapped when locked), so it hides instead of painting off the grid.
       */
      setNow(civil) {
        if (!nowLine) return false;
        const minutes = timeToMinutes(civil.time);
        if (civil.date !== todayCol.date || minutes < g.dayStartHour * 60 || minutes >= g.dayEndHour * 60) {
          nowLine.hidden = true;
          return false;
        }
        nowLine.hidden = false;
        nowLine.style.top = `${minuteToY(minutes, g)}px`;
        return true;
      }
    };
  }

  // src/calloy/view-agenda.js
  var directionWord = (dir) => dir < 0 ? "previous" : "next";
  function agendaRefusalText(dir) {
    return `The ${directionWord(dir)} ${LIMITS.agendaHorizonDays} days have more than ${LIMITS.maxOccurrencesInView} items, so this range stays \u2014 refine the range to see them.`;
  }
  function agendaCappedText() {
    return `Showing the first ${LIMITS.maxOccurrencesInView} items in this range \u2014 refine the range to see the rest.`;
  }
  function agendaTimeText(row, locale, format = time) {
    if (row.kind === "task") return row.dateOnly ? "Due" : `Due ${format(row.start.time, locale)}`;
    return row.allDay ? "All day" : format(row.start.time, locale);
  }
  function agendaRowLabel(row, locale) {
    const parts = [row.title, agendaTimeText(row, locale)];
    if (row.kind === "task") parts.push(row.done ? "completed" : "not done");
    if (row.overdue === true) parts.push("overdue");
    if (row.recurring) parts.push("repeats");
    parts.push(row.categoryName);
    return parts.join(", ") + itemZoneNote(row.itemTime, row.start?.date, locale);
  }
  function rowNode(row, locale, callbacks, readOnly, past, showDueDate = false) {
    const li = el("li", {
      class: `ntcal-agenda-row ntcal-agenda-row--${row.kind}${row.done ? " ntcal-agenda-row--done" : ""}${past ? " ntcal-agenda-row--past" : ""}${row.overdue === true ? " ntcal-agenda-row--overdue" : ""}`,
      dataset: {
        occKey: row.key,
        itemId: row.itemId,
        kind: row.kind,
        color: row.palette,
        truncated: String(Boolean(row.truncated)),
        past: String(Boolean(past)),
        overdue: String(row.overdue === true)
      }
    });
    const timeLabel = showDueDate && row.start?.date ? row.dateOnly ? dateShort(row.start.date, locale) : `${dateShort(row.start.date, locale)} ${compactTime(row.start.time, locale)}` : agendaTimeText(row, locale, compactTime);
    li.appendChild(el("span", { class: "ntcal-agenda-time", text: timeLabel }));
    if (row.kind === "task") {
      const check = el("input", {
        type: "checkbox",
        class: "ntcal-agenda-check",
        "aria-label": `${row.done ? "Reopen" : "Complete"} ${row.title}`,
        disabled: readOnly
        // §8.1: read-only disables the checkboxes, it does not remove the row
      });
      check.checked = row.done === true;
      check.addEventListener("change", () => callbacks.onToggleDone?.(row.itemId, row.key));
      li.appendChild(check);
    } else {
      li.appendChild(el("span", { class: "ntcal-agenda-dot", "aria-hidden": "true" }));
    }
    li.appendChild(el("button", {
      type: "button",
      class: "ntcal-agenda-title",
      text: row.title,
      "aria-label": agendaRowLabel(row, locale),
      onClick: () => callbacks.onOpenOccurrence?.(row.itemId, row.key)
    }));
    if (row.overdue === true) {
      li.appendChild(el("span", { class: "ntcal-agenda-overdue", "aria-hidden": "true", text: "Overdue" }));
    }
    if (row.recurring) {
      li.appendChild(el("span", { class: "ntcal-agenda-recur", "aria-hidden": "true", text: "\u21BB" }));
    }
    if (row.hasDescription) {
      li.appendChild(el("button", {
        type: "button",
        class: "ntcal-agenda-overflow",
        "aria-label": `${row.title}: ${row.description}`,
        text: "\u22EF",
        onClick: () => callbacks.onNotice?.(row.description)
      }));
    }
    return li;
  }
  var idScopes = /* @__PURE__ */ new WeakMap();
  var idScopeCounter = 0;
  function idScopeFor(container) {
    let scope = idScopes.get(container);
    if (scope === void 0) {
      idScopeCounter += 1;
      scope = idScopeCounter;
      idScopes.set(container, scope);
    }
    return scope;
  }
  function renderAgenda(container, ctx) {
    const { plan, locale, callbacks, readOnly, capped, refusedDir, filter = "tasks" } = ctx;
    clear(container);
    const scope = idScopeFor(container);
    const tasksOnly = plan.tasksOnly === true || filter === "tasks";
    const overdueRows = Array.isArray(plan.overdue) ? plan.overdue : [];
    const root = el("div", {
      class: `ntcal-agenda${tasksOnly ? " ntcal-agenda--tasks" : ""}`,
      dataset: { ntcalView: "agenda", agendaFilter: tasksOnly ? "tasks" : "all" }
    });
    const loadButton = (text, dir) => el("button", {
      type: "button",
      class: "ntcal-btn",
      text,
      "aria-label": `${text}: show the ${directionWord(dir)} ${LIMITS.agendaHorizonDays} days`,
      dataset: { agendaShift: String(dir) },
      onClick: () => callbacks.onAgendaShift?.(dir)
    });
    const filterButton = (value, label) => {
      const active = value === "tasks" === tasksOnly;
      return el("button", {
        type: "button",
        class: `ntcal-agenda-filter-btn${active ? " ntcal-btn--active" : ""}`,
        text: label,
        "aria-pressed": String(active),
        dataset: { agendaFilter: value },
        onClick: () => callbacks.onAgendaFilter?.(value)
      });
    };
    const filterGroup = el("div", {
      class: "ntcal-agenda-filter",
      role: "group",
      "aria-label": "Agenda filter"
    }, [
      filterButton("tasks", "Tasks"),
      filterButton("all", "All")
    ]);
    root.appendChild(el("div", { class: "ntcal-agenda-nav" }, [
      loadButton("Load earlier", -1),
      loadButton("Load later", 1),
      filterGroup
    ]));
    if (capped) {
      root.appendChild(el("p", {
        class: "ntcal-agenda-refine ntcal-agenda-refine--capped",
        text: agendaCappedText()
      }));
    }
    if (refusedDir === -1 || refusedDir === 1) {
      root.appendChild(el("p", {
        class: "ntcal-agenda-refine ntcal-agenda-refine--refused",
        dataset: { refusedDir: String(refusedDir) },
        text: agendaRefusalText(refusedDir)
      }));
    }
    const days = el("ol", { class: "ntcal-agenda-days" });
    if (tasksOnly && overdueRows.length > 0) {
      const overdueHeadingId = `ntcal-agenda-overdue-${scope}`;
      const overdueItem = el("li", { class: "ntcal-agenda-day ntcal-agenda-day--overdue", dataset: { ntcalSection: "overdue" } });
      overdueItem.appendChild(el("h3", { class: "ntcal-agenda-dayhead", id: overdueHeadingId }, [
        el("span", { class: "ntcal-agenda-daylabel", text: "Overdue" }),
        el("span", { class: "ntcal-agenda-daycount", text: `\xB7 ${overdueRows.length} ${overdueRows.length === 1 ? "task" : "tasks"}` })
      ]));
      const overdueList = el("ul", { class: "ntcal-agenda-list", "aria-labelledby": overdueHeadingId });
      for (const row of overdueRows) {
        overdueList.appendChild(rowNode(row, locale, callbacks, readOnly, false, true));
      }
      overdueItem.appendChild(overdueList);
      days.appendChild(overdueItem);
    }
    const noun = (n) => tasksOnly ? n === 1 ? "task" : "tasks" : n === 1 ? "item" : "items";
    for (const day of plan.days) {
      const headingId = `ntcal-agenda-day-${scope}-${day.date}`;
      const dayItem = el("li", { class: "ntcal-agenda-day", dataset: { ntcalDate: day.date } });
      const head = el("h3", { class: "ntcal-agenda-dayhead", id: headingId }, [
        el("span", { class: "ntcal-agenda-daylabel", text: dateWithWeekday(day.date, locale) }),
        el("span", { class: "ntcal-agenda-daycount", text: `\xB7 ${day.total} ${noun(day.total)}` })
      ]);
      if (day.date === plan.todayDate) head.setAttribute("aria-current", "date");
      dayItem.appendChild(head);
      if (day.total === 0) {
        dayItem.appendChild(el("p", { class: "ntcal-agenda-empty", text: "Nothing scheduled" }));
      } else {
        const list = el("ul", { class: "ntcal-agenda-list", "aria-labelledby": headingId });
        for (const row of day.rows) list.appendChild(rowNode(row, locale, callbacks, readOnly, day.date < plan.todayDate));
        dayItem.appendChild(list);
      }
      days.appendChild(dayItem);
    }
    if (tasksOnly && overdueRows.length === 0 && plan.days.length === 0) {
      root.appendChild(el("p", { class: "ntcal-agenda-empty ntcal-agenda-empty--tasks", text: "No tasks in this range." }));
    } else {
      root.appendChild(days);
    }
    container.appendChild(root);
    return root;
  }

  // src/calloy/render.js
  var instanceCounter = 0;
  var VIEW_LABELS = { month: "Month", week: "Week", day: "Day", agenda: "Agenda" };
  function createNowLineController(opts = {}) {
    const doc = opts.document ?? (typeof document !== "undefined" ? document : null);
    const setT = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    const clearT = opts.clearTimeout ?? ((id) => clearTimeout(id));
    const clock = opts.now ?? (() => Date.now());
    const intervalMs = opts.intervalMs ?? 6e4;
    let update = null;
    let timer = null;
    let listening = false;
    function place() {
      if (update) update(clock());
    }
    function schedule() {
      timer = setT(tick, intervalMs - clock() % intervalMs);
    }
    function tick() {
      timer = null;
      if (doc && doc.hidden) return;
      place();
      schedule();
    }
    function onVisibility() {
      if (doc && doc.hidden) {
        if (timer !== null) clearT(timer);
        timer = null;
        return;
      }
      if (timer === null && update) {
        place();
        schedule();
      }
    }
    return {
      attach(fn) {
        update = fn;
        if (doc && typeof doc.addEventListener === "function" && !listening) {
          doc.addEventListener("visibilitychange", onVisibility);
          listening = true;
        }
        place();
        schedule();
      },
      detach() {
        if (timer !== null) clearT(timer);
        timer = null;
        if (listening && doc && typeof doc.removeEventListener === "function") {
          doc.removeEventListener("visibilitychange", onVisibility);
          listening = false;
        }
        update = null;
      }
    };
  }
  var EDITOR_BREAKPOINT = 600;
  function createNarrowController(host, onchange, opts = {}) {
    const ResizeObserverCtor = opts.ResizeObserver ?? (typeof globalThis.ResizeObserver === "function" ? globalThis.ResizeObserver : null);
    const breakpoint = opts.breakpoint ?? 760;
    const read = () => typeof host.clientWidth === "number" ? host.clientWidth : opts.widthFallback ?? 0;
    const isNarrowWidth = () => {
      const width = read();
      return width > 0 && width < breakpoint;
    };
    let narrow = isNarrowWidth();
    const sidebarBreakpoint = opts.sidebarBreakpoint ?? 965;
    const onSidebarFit = typeof opts.onSidebarFit === "function" ? opts.onSidebarFit : null;
    const isSidebarFitWidth = () => {
      const width = read();
      return width > 0 && width >= sidebarBreakpoint;
    };
    let sidebarFit = isSidebarFitWidth();
    const editorBreakpoint = opts.editorBreakpoint ?? EDITOR_BREAKPOINT;
    const onEditorChange = typeof opts.onEditorChange === "function" ? opts.onEditorChange : null;
    const editorTarget = opts.editorTarget ?? host;
    const readEditor = () => typeof editorTarget.clientWidth === "number" ? editorTarget.clientWidth : 0;
    let editorCompact = (() => {
      const w = readEditor();
      return w > 0 && w < editorBreakpoint;
    })();
    let observer = null;
    let live = true;
    function check() {
      if (!live) return;
      const nextNarrow = isNarrowWidth();
      const narrowChanged = nextNarrow !== narrow;
      narrow = nextNarrow;
      const nextFit = onSidebarFit ? isSidebarFitWidth() : sidebarFit;
      const fitChanged = nextFit !== sidebarFit;
      sidebarFit = nextFit;
      let editorChanged = false;
      if (onEditorChange) {
        const width = readEditor();
        if (width > 0 && width < editorBreakpoint !== editorCompact) {
          editorCompact = width < editorBreakpoint;
          editorChanged = true;
        }
      }
      try {
        if (narrowChanged) onchange(narrow);
      } finally {
        try {
          if (fitChanged) onSidebarFit(sidebarFit);
        } finally {
          if (editorChanged) onEditorChange(editorCompact);
        }
      }
    }
    if (ResizeObserverCtor) {
      observer = new ResizeObserverCtor(check);
      observer.observe(host);
    }
    return {
      isNarrow: () => narrow,
      /** The editor's last measured verdict: true below `editorBreakpoint` (§6.2.1). */
      isEditorCompact: () => editorCompact,
      /** True when the host width shows the sidebar comfortably (>= `sidebarBreakpoint`). */
      isSidebarFit: () => sidebarFit,
      /** Test/SSR seam: measure again without a live observer. Returns the narrow verdict. */
      measure() {
        check();
        return narrow;
      },
      disconnect() {
        live = false;
        if (observer) observer.disconnect();
        observer = null;
      }
    };
  }
  function createShell(host, handlers) {
    instanceCounter += 1;
    const titleId = `ntcal-title-${instanceCounter}`;
    const root = el("div", { class: "ntcal" });
    const toolbar = el("div", { class: "ntcal-toolbar", role: "toolbar", "aria-label": "Calendar controls" });
    const sidebar = handlers.sidebar && typeof handlers.sidebar === "object" ? handlers.sidebar : null;
    const sidebarId = `ntcal-sidebar-${instanceCounter}`;
    if (sidebar && sidebar.root) sidebar.root.setAttribute("id", sidebarId);
    let userCollapsed = null;
    let sidebarCollapsed = false;
    let narrowNow = false;
    let sidebarFit = handlers.sidebarFit !== false;
    const sidebarToggle = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-sidebartoggle",
      "aria-label": "Hide sidebar",
      "aria-expanded": "true",
      "aria-controls": sidebar ? sidebarId : void 0
    });
    function computeCollapsed() {
      if (userCollapsed !== null) return userCollapsed;
      if (narrowNow) return true;
      return !sidebarFit;
    }
    function applySidebarCollapsed(on) {
      sidebarCollapsed = Boolean(on);
      root.classList.toggle("ntcal--sidebar-collapsed", sidebarCollapsed);
      sidebarToggle.setAttribute("aria-expanded", String(!sidebarCollapsed));
      sidebarToggle.setAttribute("aria-label", sidebarCollapsed ? "Show sidebar" : "Hide sidebar");
      if (sidebar && typeof sidebar.setCollapsed === "function") sidebar.setCollapsed(sidebarCollapsed);
    }
    sidebarToggle.addEventListener("click", () => {
      userCollapsed = !sidebarCollapsed;
      applySidebarCollapsed(userCollapsed);
    });
    const title = el("h2", { class: "ntcal-title", id: titleId, text: "" });
    const navGroup = el("div", { class: "ntcal-navgroup" }, [
      // Role classes for the toolbar control hierarchy (tokens.css / toolbar.css): Today reads
      // blue-outlined and lightly tinted, the period arrows teal on translucent teal. Labels,
      // aria and handlers are untouched.
      el("button", { type: "button", class: "ntcal-btn ntcal-btn--today", "aria-label": "Go to today", text: "Today", onClick: () => handlers.today() }),
      el("button", { type: "button", class: "ntcal-btn ntcal-navarrow", "aria-label": "Previous period", text: "\u2039", onClick: () => handlers.prev() }),
      el("button", { type: "button", class: "ntcal-btn ntcal-navarrow", "aria-label": "Next period", text: "\u203A", onClick: () => handlers.next() })
    ]);
    const dayArrows = el("div", { class: "ntcal-dayarrows", hidden: true }, [
      el("button", { type: "button", class: "ntcal-btn ntcal-navarrow", "aria-label": "Previous day", text: "\u2039", onClick: () => handlers.dayPrev?.() }),
      el("button", { type: "button", class: "ntcal-btn ntcal-navarrow", "aria-label": "Next day", text: "\u203A", onClick: () => handlers.dayNext?.() })
    ]);
    const viewMenuId = `ntcal-viewmenu-${instanceCounter}`;
    const viewOrder = Object.keys(VIEW_LABELS);
    let activeView = viewOrder[0];
    const viewWrap = el("div", { class: "ntcal-viewmenu" });
    const viewTrigger = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-viewtrigger",
      dataset: { view: activeView },
      text: VIEW_LABELS[activeView],
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-controls": viewMenuId
    });
    const viewMenu = el("div", {
      class: "ntcal-viewoptions",
      id: viewMenuId,
      role: "menu",
      "aria-label": "View",
      hidden: true
    });
    viewMenu.hidden = true;
    const viewOptions = {};
    for (const [v, label] of Object.entries(VIEW_LABELS)) {
      const o = el("button", {
        type: "button",
        class: "ntcal-viewopt",
        role: "menuitemradio",
        dataset: { view: v },
        text: label,
        "aria-checked": String(v === activeView),
        tabindex: "-1",
        onClick: () => {
          closeViewMenu(true);
          handlers.setView(v);
        }
      });
      viewOptions[v] = o;
      viewMenu.appendChild(o);
    }
    viewWrap.append(viewTrigger, viewMenu);
    const viewSegWrap = el("div", { class: "ntcal-viewseg", role: "group", "aria-label": "View" });
    const segOptions = {};
    for (const [v, label] of Object.entries(VIEW_LABELS)) {
      const o = el("button", {
        type: "button",
        class: "ntcal-viewseg-btn",
        dataset: { view: v },
        text: label,
        "aria-pressed": String(v === activeView),
        onClick: () => handlers.setView(v)
      });
      segOptions[v] = o;
      viewSegWrap.appendChild(o);
    }
    let viewMenuOpen = false;
    let outsideWired = false;
    function insideViewMenu(node) {
      for (let n = node; n; n = n.parentNode) if (n === viewWrap) return true;
      return false;
    }
    function onDocPointerDown(ev) {
      if (viewMenuOpen && !insideViewMenu(ev?.target)) closeViewMenu(false);
    }
    function focusViewOption(index) {
      const n = viewOrder.length;
      viewOptions[viewOrder[(index % n + n) % n]].focus();
    }
    function openViewMenu(startIndex) {
      closeGearMenu(false);
      if (viewMenuOpen) {
        focusViewOption(startIndex);
        return;
      }
      viewMenuOpen = true;
      viewMenu.hidden = false;
      viewTrigger.setAttribute("aria-expanded", "true");
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("pointerdown", onDocPointerDown, true);
        outsideWired = true;
      }
      focusViewOption(startIndex);
    }
    function closeViewMenu(restoreFocus) {
      if (!viewMenuOpen) return;
      viewMenuOpen = false;
      viewMenu.hidden = true;
      viewTrigger.setAttribute("aria-expanded", "false");
      if (outsideWired && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", onDocPointerDown, true);
        outsideWired = false;
      }
      if (restoreFocus) viewTrigger.focus();
    }
    viewTrigger.addEventListener("click", () => {
      if (viewMenuOpen) closeViewMenu(true);
      else openViewMenu(viewOrder.indexOf(activeView));
    });
    viewTrigger.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      ev.preventDefault();
      const start = viewOrder.indexOf(activeView);
      openViewMenu(ev.key === "ArrowUp" ? start - 1 : start);
    });
    viewMenu.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeViewMenu(true);
        return;
      }
      if (ev.key === "Tab") {
        closeViewMenu(false);
        return;
      }
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp" && ev.key !== "Home" && ev.key !== "End") return;
      ev.preventDefault();
      if (ev.key === "Home") {
        focusViewOption(0);
        return;
      }
      if (ev.key === "End") {
        focusViewOption(viewOrder.length - 1);
        return;
      }
      const idx = viewOrder.indexOf(ev.target?.dataset?.view);
      focusViewOption(idx + (ev.key === "ArrowDown" ? 1 : -1));
    });
    const hideBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-hidecompleted",
      "aria-pressed": "false",
      text: "Hide completed",
      onClick: () => handlers.toggleHideCompleted()
    });
    const zoneChip = el("button", { type: "button", class: "ntcal-zonechip", text: "", onClick: () => handlers.toggleZoneDisplay?.() });
    const zonePickBtn = el("button", {
      type: "button",
      class: "ntcal-zonepick",
      text: "Calendar zone",
      "aria-label": "Change calendar time zone",
      onClick: () => handlers.openZonePicker?.()
    });
    const icsBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-ics-btn",
      text: "ICS",
      "aria-label": "Import or export .ics",
      "aria-haspopup": "dialog",
      onClick: () => handlers.openIcs?.()
    });
    const gearMenuId = `ntcal-gearmenu-${instanceCounter}`;
    const gearBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-gearbtn",
      "aria-label": "Calendar settings",
      "aria-haspopup": "true",
      "aria-expanded": "false",
      "aria-controls": gearMenuId
    }, [el("span", { class: "ntcal-gearicon", "aria-hidden": "true" })]);
    const gearMenu = el("div", {
      class: "ntcal-gearmenu",
      id: gearMenuId,
      role: "group",
      "aria-label": "Calendar settings",
      hidden: true
    });
    gearMenu.hidden = true;
    gearMenu.append(hideBtn, zoneChip, zonePickBtn, icsBtn);
    const lockBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-lockbtn",
      "aria-label": "Lock business hours",
      "aria-pressed": "false",
      title: "Lock business hours",
      hidden: true,
      onClick: () => handlers.toggleHoursLock?.()
    });
    lockBtn.hidden = true;
    let gearMenuOpen = false;
    let gearOutsideWired = false;
    const gearItems = [hideBtn, zoneChip, zonePickBtn, icsBtn];
    function insideGear(node) {
      for (let n = node; n; n = n.parentNode) if (n === gearBtn || n === gearMenu) return true;
      return false;
    }
    function onGearDocPointerDown(ev) {
      if (gearMenuOpen && !insideGear(ev?.target)) closeGearMenu(false);
    }
    function focusGearItem(index) {
      const n = gearItems.length;
      gearItems[(index % n + n) % n].focus();
    }
    function openGearMenu(startIndex) {
      if (gearMenuOpen) {
        focusGearItem(startIndex);
        return;
      }
      closeViewMenu(false);
      gearMenuOpen = true;
      gearMenu.hidden = false;
      gearBtn.setAttribute("aria-expanded", "true");
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("pointerdown", onGearDocPointerDown, true);
        gearOutsideWired = true;
      }
      focusGearItem(startIndex);
    }
    function closeGearMenu(restoreFocus) {
      if (!gearMenuOpen) return;
      gearMenuOpen = false;
      gearMenu.hidden = true;
      gearBtn.setAttribute("aria-expanded", "false");
      if (gearOutsideWired && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", onGearDocPointerDown, true);
        gearOutsideWired = false;
      }
      if (restoreFocus) gearBtn.focus();
    }
    gearBtn.addEventListener("click", () => {
      if (gearMenuOpen) closeGearMenu(true);
      else openGearMenu(0);
    });
    gearBtn.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      ev.preventDefault();
      openGearMenu(ev.key === "ArrowUp" ? gearItems.length - 1 : 0);
    });
    gearMenu.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeGearMenu(true);
        return;
      }
      if (ev.key === "Tab") {
        closeGearMenu(false);
        return;
      }
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp" && ev.key !== "Home" && ev.key !== "End") return;
      ev.preventDefault();
      const idx = gearItems.indexOf(ev.target);
      if (ev.key === "Home") {
        focusGearItem(0);
        return;
      }
      if (ev.key === "End") {
        focusGearItem(gearItems.length - 1);
        return;
      }
      focusGearItem(idx + (ev.key === "ArrowDown" ? 1 : -1));
    });
    for (const node of [zonePickBtn, icsBtn]) {
      node.addEventListener("click", () => closeGearMenu(false));
    }
    toolbar.append(sidebarToggle, navGroup, title, dayArrows, viewSegWrap, viewWrap, gearBtn, gearMenu);
    const notice2 = el("div", { class: "ntcal-notice", role: "status", hidden: true });
    let noticeLines = null;
    const status = el("div", { class: "ntcal-status", "aria-live": "polite" });
    let statusPaint = { text: "", labels: [], epoch: void 0 };
    let statusHandlers = [];
    const viewBody = el("div", { class: "ntcal-view-body" });
    const view = el("div", { class: "ntcal-view" }, [viewBody, lockBtn]);
    if (sidebar && sidebar.root) {
      const mainCol = el("div", { class: "ntcal-maincol" }, [toolbar, notice2, status, view]);
      const shellFrame = el("div", { class: "ntcal-shellframe" });
      shellFrame.appendChild(sidebar.root);
      shellFrame.appendChild(mainCol);
      root.append(shellFrame);
    } else {
      root.append(toolbar, notice2, status, view);
    }
    host.appendChild(root);
    const nowLine = createNowLineController(handlers.nowLineOptions || {});
    return {
      root,
      view: viewBody,
      viewContainer: view,
      titleId,
      nowLine,
      setTitle(text) {
        title.textContent = text;
      },
      setViewActive(v) {
        if (!VIEW_LABELS[v]) return;
        activeView = v;
        viewTrigger.dataset.view = v;
        viewTrigger.textContent = VIEW_LABELS[v];
        viewTrigger.setAttribute("aria-label", `${VIEW_LABELS[v]} view`);
        for (const [key, opt] of Object.entries(viewOptions)) {
          opt.setAttribute("aria-checked", String(key === v));
        }
        for (const [key, opt] of Object.entries(segOptions)) {
          opt.setAttribute("aria-pressed", String(key === v));
          opt.classList.toggle("ntcal-btn--active", key === v);
        }
        if (viewMenuOpen) closeViewMenu(false);
        if (sidebar && typeof sidebar.setView === "function") sidebar.setView(v);
      },
      /** Collapse/expand the sidebar (wide mode). The toolbar toggle drives the same path. */
      setSidebarCollapsed(on) {
        userCollapsed = Boolean(on);
        applySidebarCollapsed(userCollapsed);
      },
      /**
       * The host's responsive fit signal, from the narrow controller's `onSidebarFit` (fires
       * whenever the host width crosses `sidebarBreakpoint`, default 965 px). Below the breakpoint
       * the effective collapse flips to true unless the user chose otherwise; pass the controller's
       * initial `isSidebarFit()` via `handlers.sidebarFit` when the shell is created.
       */
      setSidebarFit(fit) {
        sidebarFit = Boolean(fit);
        if (userCollapsed === null) applySidebarCollapsed(computeCollapsed());
      },
      /**
       * The sidebar's seam for "Today": the controller calls this from its Today handler with the
       * date it jumped to, so a browsed-away mini-month snaps back (setContext deliberately keeps
       * a browsed month otherwise).
       */
      revealDate(dateStr) {
        if (sidebar && typeof sidebar.revealDate === "function") sidebar.revealDate(dateStr);
      },
      /**
       * The hours-lock button: `visible` says whether locking applies right now (Day/Week only),
       * `locked` is its pressed state. Hidden by default, so nothing changes for hosts that never
       * call it.
       */
      setHoursLock(visible, locked) {
        lockBtn.hidden = !visible;
        lockBtn.setAttribute("aria-pressed", String(Boolean(locked)));
        lockBtn.classList.toggle("ntcal-btn--active", Boolean(locked));
      },
      // Only the class: §9.5 and every narrow rule in narrow.css key off `.ntcal--narrow`, and the
      // public way to ask is `isNarrow()`. Narrowness also drives the sidebar's default: entering
      // narrow collapses it (unless the user chose otherwise), leaving narrow re-applies the fit.
      setNarrow(on) {
        narrowNow = Boolean(on);
        root.classList.toggle("ntcal--narrow", narrowNow);
        if (sidebar && typeof sidebar.setNarrow === "function") sidebar.setNarrow(narrowNow);
        if (userCollapsed === null) applySidebarCollapsed(computeCollapsed());
      },
      setDayArrows(show) {
        dayArrows.hidden = !show;
      },
      // `disabled` is the read-only state (§8.1); it never changes during an instance's lifetime.
      setHideCompleted(on, disabled) {
        hideBtn.setAttribute("aria-pressed", String(Boolean(on)));
        hideBtn.classList.toggle("ntcal-btn--active", Boolean(on));
        if (disabled) hideBtn.setAttribute("disabled", "");
      },
      setZoneChip(label, hint) {
        zoneChip.textContent = label;
        zoneChip.title = hint;
        zoneChip.setAttribute("aria-label", `${label}, ${hint}`);
      },
      // Names the stored zone in the link's label and tooltip (its aria-label carries the action).
      setZonePickHint(hint) {
        zonePickBtn.title = hint;
      },
      setStatus(text, action, epoch) {
        const str = String(text);
        const list = (Array.isArray(action) ? action : [action]).filter((a) => a && a.label);
        const labels = list.map((a) => a.label);
        if (statusPaint.text === str && statusPaint.epoch === epoch && statusPaint.labels.length === labels.length && statusPaint.labels.every((l, i) => l === labels[i])) {
          list.forEach((a, i) => {
            statusHandlers[i] = a.onClick;
          });
          return;
        }
        statusPaint = { text: str, labels, epoch };
        statusHandlers = list.map((a) => a.onClick);
        clear(status);
        let main = str;
        let hint = null;
        for (const l of labels) {
          const suffix = ` \u2014 ${l}`;
          if (str.endsWith(suffix)) {
            hint = suffix;
            main = str.slice(0, str.length - suffix.length);
            break;
          }
        }
        if (main) status.appendChild(el("span", { text: main }));
        if (hint !== null) status.appendChild(el("span", { class: "ntcal-status-hint", text: hint, "aria-hidden": "true" }));
        list.forEach((a, i) => {
          status.appendChild(el("button", {
            type: "button",
            class: "ntcal-status-action",
            text: a.label,
            onClick: () => {
              const fn = statusHandlers[i];
              if (fn) fn();
            }
          }));
        });
      },
      // §6.5: a role="status" region announces what is inserted into it, so an unchanged notice set
      // must not touch the DOM at all, and when the set does change, a line that stays keeps its node.
      setNotice(lines) {
        const list = (lines || []).filter(Boolean).map(String);
        if (noticeLines && list.length === noticeLines.length && list.every((line, i) => line === noticeLines[i])) return;
        noticeLines = list;
        notice2.hidden = list.length === 0;
        const kept = /* @__PURE__ */ new Map();
        for (const node of [...notice2.children]) {
          if (!kept.has(node.textContent)) kept.set(node.textContent, []);
          kept.get(node.textContent).push(node);
        }
        const nodes = list.map((line) => kept.get(line)?.shift() ?? el("p", { class: "ntcal-notice-line", text: line }));
        for (const stale of kept.values()) for (const node of stale) notice2.removeChild(node);
        nodes.forEach((node, i) => {
          const at = notice2.children[i] ?? null;
          if (node === at) return;
          if (at) notice2.insertBefore(node, at);
          else notice2.appendChild(node);
        });
      },
      destroy() {
        nowLine.detach();
        closeViewMenu(false);
        closeGearMenu(false);
        if (sidebar && typeof sidebar.destroy === "function") sidebar.destroy();
        clear(root);
        if (root.parentNode) root.parentNode.removeChild(root);
      }
    };
  }

  // src/calloy/sidebar.js
  function startOfMonth(dateStr) {
    return `${dateStr.slice(0, 8)}01`;
  }
  function shiftMonth(dateStr, delta) {
    const y = +dateStr.slice(0, 4);
    const m = +dateStr.slice(5, 7) - 1 + delta;
    const d = new Date(Date.UTC(y, m, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
  }
  function createSidebar(handlers = {}, opts = {}) {
    const onPickDate = typeof handlers.onPickDate === "function" ? handlers.onPickDate : null;
    const onToggleCategory = typeof handlers.onToggleCategory === "function" ? handlers.onToggleCategory : null;
    const onNewEvent = typeof handlers.onNewEvent === "function" ? handlers.onNewEvent : null;
    let fdow = Number.isInteger(opts.firstDayOfWeek) ? (opts.firstDayOfWeek % 7 + 7) % 7 : 0;
    let locale = opts.locale || "en-US";
    let selectedDate = opts.today ?? null;
    let weekRange = null;
    let todayDate = opts.today ?? null;
    let anchor = selectedDate ? startOfMonth(selectedDate) : null;
    let categories = [];
    let hiddenIds = /* @__PURE__ */ new Set();
    let collapsed = false;
    let narrow = false;
    let view = "month";
    const root = el("aside", { class: "ntcal-sidebar", "aria-label": "Calendar sidebar" });
    const newBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-sidebar-new",
      text: "+ New event",
      onClick: () => {
        if (onNewEvent) onNewEvent();
      }
    });
    if (!onNewEvent) newBtn.setAttribute("disabled", "");
    const miniTitle = el("span", { class: "ntcal-mini-title", "aria-live": "polite" });
    const miniPrev = el("button", { type: "button", class: "ntcal-btn ntcal-mini-prev", "aria-label": "Previous month", text: "\u2039" });
    const miniNext = el("button", { type: "button", class: "ntcal-btn ntcal-mini-next", "aria-label": "Next month", text: "\u203A" });
    const miniHead = el("div", { class: "ntcal-minihead" }, [miniPrev, miniTitle, miniNext]);
    const miniTable = el("table", { class: "ntcal-minigrid" });
    let miniBody = el("tbody");
    miniTable.appendChild(miniBody);
    const miniSection = el("section", { class: "ntcal-minimonth", "aria-label": "Mini calendar" }, [miniHead, miniTable]);
    const catList = el("div", { class: "ntcal-catlist", role: "group", "aria-label": "Categories" });
    const catSection = el("section", { class: "ntcal-categories" }, [
      el("h3", { class: "ntcal-cat-heading", text: "Categories" }),
      catList
    ]);
    catSection.hidden = true;
    const inner = el("div", { class: "ntcal-sidebar-inner" }, [newBtn, miniSection, catSection]);
    root.appendChild(inner);
    function dayClasses(dateStr, monthKey) {
      const classes = ["ntcal-mini-day"];
      if (!dateStr.startsWith(monthKey)) classes.push("ntcal-mini-day--outside");
      if (dateStr === todayDate) classes.push("ntcal-mini-day--today");
      if (dateStr === selectedDate) classes.push("ntcal-mini-day--selected");
      if (weekRange && dateStr >= weekRange.start && dateStr <= weekRange.end) classes.push("ntcal-mini-day--week");
      return classes.join(" ");
    }
    let dayBtns = /* @__PURE__ */ new Map();
    let gridFor = null;
    function buildMiniGrid() {
      const doc = typeof document !== "undefined" ? document : null;
      const prev = doc ? doc.activeElement : null;
      const prevDate = prev && prev.dataset ? prev.dataset.date : null;
      const { weeks } = monthMatrix(anchor, fdow);
      clear(miniTable);
      const headRow = el("tr", {});
      for (let i = 0; i < 7; i++) {
        const seed = `2024-01-${String(7 + (fdow + i) % 7).padStart(2, "0")}`;
        headRow.appendChild(el("th", {
          scope: "col",
          abbr: dayName(seed, locale),
          text: dayNameShort(seed, locale)
        }));
      }
      const thead = el("thead");
      thead.appendChild(headRow);
      miniTable.appendChild(thead);
      miniBody = el("tbody");
      miniTable.appendChild(miniBody);
      dayBtns = /* @__PURE__ */ new Map();
      for (const week of weeks) {
        const tr = el("tr");
        for (const dateStr of week) {
          const btn = el("button", {
            type: "button",
            class: "ntcal-mini-day",
            dataset: { date: dateStr },
            text: String(+dateStr.slice(8, 10))
          });
          btn.addEventListener("click", () => {
            selectedDate = dateStr;
            anchor = startOfMonth(dateStr);
            weekRange = null;
            paintMini();
            if (onPickDate) onPickDate(dateStr);
          });
          tr.appendChild(el("td", {}, [btn]));
          dayBtns.set(dateStr, btn);
        }
        miniBody.appendChild(tr);
      }
      gridFor = { anchor, fdow, locale };
      if (prevDate && dayBtns.has(prevDate)) dayBtns.get(prevDate).focus();
    }
    function paintMini() {
      if (!anchor) {
        if (gridFor) {
          clear(miniTable);
          dayBtns = /* @__PURE__ */ new Map();
          gridFor = null;
        }
        miniTitle.textContent = "";
        return;
      }
      if (!gridFor || gridFor.anchor !== anchor || gridFor.fdow !== fdow || gridFor.locale !== locale) {
        buildMiniGrid();
      }
      miniTitle.textContent = monthTitle(anchor, locale);
      const monthKey = anchor.slice(0, 7);
      for (const [dateStr, btn] of dayBtns) {
        btn.className = dayClasses(dateStr, monthKey);
        btn.setAttribute("aria-label", `${dayName(dateStr, locale)}, ${monthTitle(dateStr, locale)}`);
        if (dateStr === selectedDate) btn.setAttribute("aria-current", "date");
        else btn.removeAttribute("aria-current");
      }
    }
    miniPrev.addEventListener("click", () => {
      if (!anchor) return;
      anchor = shiftMonth(anchor, -1);
      paintMini();
    });
    miniNext.addEventListener("click", () => {
      if (!anchor) return;
      anchor = shiftMonth(anchor, 1);
      paintMini();
    });
    let catRows = /* @__PURE__ */ new Map();
    let catIdsKey = "";
    function renderCategories() {
      catSection.hidden = categories.length === 0;
      const key = categories.map((c) => c.id).join("|");
      if (key === catIdsKey && catRows.size === categories.length) {
        for (const cat of categories) {
          const row = catRows.get(cat.id);
          row.input.checked = !hiddenIds.has(cat.id);
          row.input.dataset.color = cat.color || "uncategorized";
          row.name.textContent = cat.name || cat.id;
        }
        return;
      }
      const doc = typeof document !== "undefined" ? document : null;
      const focused = doc ? doc.activeElement : null;
      let restoreId = null;
      for (const [id, row] of catRows) {
        if (row.input === focused) {
          restoreId = id;
          break;
        }
      }
      clear(catList);
      catRows = /* @__PURE__ */ new Map();
      for (const cat of categories) {
        const input = el("input", { type: "checkbox", class: "ntcal-cat-check", dataset: { color: cat.color || "uncategorized" } });
        input.checked = !hiddenIds.has(cat.id);
        if (onToggleCategory) {
          input.addEventListener("change", () => onToggleCategory(cat.id));
        } else {
          input.setAttribute("disabled", "");
        }
        const name = el("span", { class: "ntcal-cat-name", text: cat.name || cat.id });
        const row = el("label", { class: "ntcal-cat-row" }, [input, name]);
        catList.appendChild(el("div", { class: "ntcal-cat-item" }, [row]));
        catRows.set(cat.id, { input, name });
      }
      catIdsKey = key;
      if (restoreId !== null && catRows.has(restoreId)) catRows.get(restoreId).input.focus();
    }
    return {
      root,
      /**
       * The controller's context, called on every relevant change:
       *   { date, weekRange: {start, end} | null, categories: [{id, name, color}],
       *     hiddenCategoryIds: string[], today?, firstDayOfWeek?, view? }
       * `date`/`weekRange` drive the highlights; `categories`/`hiddenCategoryIds` the checkboxes.
       */
      setContext(ctx = {}) {
        if (ctx.today !== void 0) todayDate = ctx.today;
        if (ctx.locale) locale = ctx.locale;
        if (Number.isInteger(ctx.firstDayOfWeek)) {
          fdow = (ctx.firstDayOfWeek % 7 + 7) % 7;
        }
        if (ctx.date !== void 0 && ctx.date !== selectedDate) {
          selectedDate = ctx.date;
          const browseStillCovers = anchor && ctx.date && ctx.date.slice(0, 7) === anchor.slice(0, 7);
          if (!browseStillCovers) anchor = ctx.date ? startOfMonth(ctx.date) : null;
        }
        if (ctx.weekRange !== void 0) weekRange = ctx.weekRange;
        if (Array.isArray(ctx.categories)) categories = ctx.categories;
        if (Array.isArray(ctx.hiddenCategoryIds)) hiddenIds = new Set(ctx.hiddenCategoryIds);
        if (Array.isArray(ctx.categories) || Array.isArray(ctx.hiddenCategoryIds)) renderCategories();
        if (ctx.view !== void 0) {
          view = ctx.view;
        }
        paintMini();
      },
      /** Collapsed = the inner column hidden; the toolbar's toggle drives this. */
      setCollapsed(on) {
        collapsed = Boolean(on);
        root.classList.toggle("ntcal--collapsed", collapsed);
        inner.hidden = collapsed;
      },
      isCollapsed: () => collapsed,
      /**
       * Narrow mode: the sidebar leaves the column layout; narrow.css renders it as a full-width
       * strip when expanded (the toolbar toggle stays as its route) or hides it when collapsed.
       * The shell forces the collapsed state at narrow widths unless the user chose otherwise,
       * so a bare setNarrow(true) still takes the sidebar away.
       */
      setNarrow(on) {
        narrow = Boolean(on);
        root.classList.toggle("ntcal--narrow", narrow);
        inner.hidden = collapsed;
      },
      /**
       * The toolbar's "Today" landed here: force the mini-month to `dateStr`'s month, whatever
       * browsing did. setContext() deliberately keeps a browsed month, and skips a date it has
       * already selected — after browsing away and pressing Today neither moved the mini grid.
       * The controller calls this from its Today handler; the next setContext() then pushes the
       * real visible week.
       */
      revealDate(dateStr) {
        if (!dateStr) return;
        selectedDate = dateStr;
        anchor = startOfMonth(dateStr);
        weekRange = null;
        paintMini();
      },
      /** The shell forwards its active view so the week highlight can stay week-only when asked. */
      setView(v) {
        view = v;
      },
      getView: () => view,
      destroy() {
        clear(root);
        if (root.parentNode) root.parentNode.removeChild(root);
      }
    };
  }

  // src/calloy/sheet-repeat.js
  var WEEKDAYS2 = [
    { value: "SU", label: "Sun" },
    { value: "MO", label: "Mon" },
    { value: "TU", label: "Tue" },
    { value: "WE", label: "Wed" },
    { value: "TH", label: "Thu" },
    { value: "FR", label: "Fri" },
    { value: "SA", label: "Sat" }
  ];
  var WEEK_STARTS = [
    { value: "MO", label: "Monday" },
    { value: "TU", label: "Tuesday" },
    { value: "WE", label: "Wednesday" },
    { value: "TH", label: "Thursday" },
    { value: "FR", label: "Friday" },
    { value: "SA", label: "Saturday" },
    { value: "SU", label: "Sunday" }
  ];
  var MONTHS = [
    { value: "1", label: "January" },
    { value: "2", label: "February" },
    { value: "3", label: "March" },
    { value: "4", label: "April" },
    { value: "5", label: "May" },
    { value: "6", label: "June" },
    { value: "7", label: "July" },
    { value: "8", label: "August" },
    { value: "9", label: "September" },
    { value: "10", label: "October" },
    { value: "11", label: "November" },
    { value: "12", label: "December" }
  ];
  var ORDINALS = [
    { value: "1", label: "First" },
    { value: "2", label: "Second" },
    { value: "3", label: "Third" },
    { value: "4", label: "Fourth" },
    { value: "-1", label: "Last" }
  ];
  var RE_ORDINAL_DAY = /^([+-]?\d{1,2})(SU|MO|TU|WE|TH|FR|SA)$/;
  function endModeOf(rec) {
    if (!rec) return "never";
    if (rec.count !== void 0) return "count";
    if (rec.until === void 0) return "never";
    return isValidCivilDate(rec.until) ? "date" : "instant";
  }
  function readNumberText(text) {
    const s = String(text ?? "").trim();
    return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s;
  }
  function textInput(value, attrs = {}) {
    const node = el("input", { type: "text", ...attrs });
    node.value = value ?? "";
    return node;
  }
  function dateInput(value, attrs = {}) {
    const node = el("input", { type: "date", ...attrs });
    node.value = value ?? "";
    return node;
  }
  function checkboxInput(checked, attrs = {}) {
    const node = el("input", { type: "checkbox", ...attrs });
    node.checked = Boolean(checked);
    return node;
  }
  function selectInput(options, value, attrs = {}) {
    const node = el("select", attrs);
    for (const opt of options) {
      const o = el("option", { value: opt.value, text: opt.label });
      if (opt.value === value) o.selected = true;
      node.appendChild(o);
    }
    node.value = value ?? "";
    return node;
  }
  function anchorDateOf(draft) {
    const raw = draft.kind === "task" ? draft.dueDate : String(draft.start ?? "").slice(0, 10);
    return isValidCivilDate(raw) ? raw : "2027-01-01";
  }
  function parseMonthlyYearlySeed(rec, anchorDate) {
    const anchorMonth = String(Number(anchorDate.slice(5, 7)));
    const anchorDay = String(Number(anchorDate.slice(8, 10)));
    const month = Array.isArray(rec?.byMonth) && rec.byMonth.length > 0 ? String(rec.byMonth[0]) : anchorMonth;
    const firstByDay = Array.isArray(rec?.byDay) && rec.byDay.length > 0 ? rec.byDay[0] : null;
    const ordMatch = firstByDay ? RE_ORDINAL_DAY.exec(firstByDay) : null;
    const isNth = Boolean(ordMatch) && !rec?.byMonthDay;
    const monthDay = Array.isArray(rec?.byMonthDay) && rec.byMonthDay.length > 0 ? String(rec.byMonthDay[0]) : anchorDay;
    const nthPos = ordMatch && ORDINALS.some((o) => o.value === String(Number(ordMatch[1]))) ? String(Number(ordMatch[1])) : "1";
    const nthDay = ordMatch ? ordMatch[2] : "MO";
    const complex = Boolean(rec && (rec.freq === "monthly" || rec.freq === "yearly") && (rec.freq === "yearly" && (!Array.isArray(rec.byMonth) || rec.byMonth.length === 0) || Array.isArray(rec.byMonth) && rec.byMonth.length > 1 || Array.isArray(rec.byMonthDay) && rec.byMonthDay.length > 1 || Array.isArray(rec.byDay) && rec.byDay.length > 1 || rec.byMonthDay && rec.byDay || firstByDay && !ordMatch || ordMatch && !ORDINALS.some((o) => o.value === String(Number(ordMatch[1])))));
    return { month, mode: isNth ? "nth" : "day", monthDay, nthPos, nthDay, complex };
  }
  function createRepeatSection({ draft, field, onChange }) {
    const rec = draft.recurrence ?? null;
    const freqVal = rec?.freq ?? "";
    const intervalVal = rec?.interval ?? 1;
    const daysSet = new Set(rec?.byDay ?? []);
    const endMode = endModeOf(rec);
    const timed = draft.kind === "task" ? Boolean(draft.dueTime) : draft.allDay !== true;
    const seed = parseMonthlyYearlySeed(rec, anchorDateOf(draft));
    let preserveComplex = seed.complex;
    let rdates = Array.isArray(draft.rdates) ? [...draft.rdates] : [];
    const freq = selectInput(
      [
        { value: "", label: "Does not repeat" },
        { value: "daily", label: "Every day" },
        { value: "weekly", label: "Every week" },
        { value: "monthly", label: "Every month" },
        { value: "yearly", label: "Every year" }
      ],
      freqVal,
      { class: "ntcal-input", "aria-label": "Repeat" }
    );
    const interval = textInput(String(intervalVal), {
      class: "ntcal-input",
      "aria-label": "Repeat interval",
      inputmode: "numeric"
    });
    const days = WEEKDAYS2.map((d) => checkboxInput(daysSet.has(d.value), {
      class: "ntcal-checkbox",
      "aria-label": d.label,
      dataset: { day: d.value }
    }));
    const byMonth = selectInput(MONTHS, seed.month, { class: "ntcal-input", "aria-label": "Repeat month" });
    const patternMode = selectInput(
      [
        { value: "day", label: "On day of month" },
        { value: "nth", label: "On the Nth weekday" }
      ],
      seed.mode,
      { class: "ntcal-input", "aria-label": "Repeat pattern" }
    );
    const byMonthDay = textInput(seed.monthDay, {
      class: "ntcal-input",
      "aria-label": "Day of month",
      inputmode: "numeric",
      placeholder: "1\u201331 or -1 for last"
    });
    const nthPos = selectInput(ORDINALS, seed.nthPos, { class: "ntcal-input", "aria-label": "Weekday position" });
    const nthDay = selectInput(WEEK_STARTS, seed.nthDay, { class: "ntcal-input", "aria-label": "Weekday" });
    const nthRow = el("div", { class: "ntcal-sheet-nth" }, [nthPos, nthDay]);
    const markEdited = () => {
      preserveComplex = false;
      onChange?.();
    };
    byMonth.addEventListener("change", markEdited);
    patternMode.addEventListener("change", markEdited);
    byMonthDay.addEventListener("input", () => {
      preserveComplex = false;
    });
    nthPos.addEventListener("change", markEdited);
    nthDay.addEventListener("change", markEdited);
    const wkst = selectInput(WEEK_STARTS, rec?.wkst ?? "MO", {
      class: "ntcal-input",
      "aria-label": "Week starts on"
    });
    const endOptions = [
      { value: "never", label: "Never" },
      { value: "date", label: "On a date" },
      { value: "count", label: "After a number of occurrences" }
    ];
    if (timed || endMode === "instant") endOptions.push({ value: "instant", label: "At an exact time (UTC)" });
    const ends = selectInput(endOptions, endMode, { class: "ntcal-input", "aria-label": "Repeat ends" });
    const until = dateInput(endMode === "date" ? rec.until : "", {
      class: "ntcal-input",
      "aria-label": "Repeat until"
    });
    const untilInstant = textInput(endMode === "instant" ? rec.until : "", {
      class: "ntcal-input",
      "aria-label": "Repeat until (UTC)",
      placeholder: "YYYY-MM-DDTHH:MM:SSZ",
      spellcheck: "false",
      autocomplete: "off"
    });
    const count = textInput(endMode === "count" ? String(rec.count) : "", {
      class: "ntcal-input",
      "aria-label": "Number of occurrences",
      inputmode: "numeric"
    });
    const daysRow = el(
      "div",
      { class: "ntcal-sheet-days", role: "group", "aria-label": "Repeat on" },
      WEEKDAYS2.map((d, i) => el("label", { class: "ntcal-sheet-day" }, [days[i], d.label]))
    );
    const daysHint = el("p", { class: "ntcal-sheet-zone-hint", text: "Leave the days clear to repeat every day." });
    const rdateInput = dateInput("", { class: "ntcal-input", "aria-label": "Extra recurrence date" });
    const rdateList = el("ul", { class: "ntcal-sheet-rdate-list" });
    const renderRdates = () => {
      clear(rdateList);
      rdateList.hidden = rdates.length === 0;
      for (const d of rdates) {
        const rmBtn = el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-rdate-remove",
          text: "\xD7",
          "aria-label": `Remove extra date ${d}`,
          onClick: () => {
            rdates = rdates.filter((x) => x !== d);
            renderRdates();
            onChange?.();
          }
        });
        rdateList.appendChild(el("li", { class: "ntcal-sheet-rdate-item" }, [
          el("span", { text: d }),
          rmBtn
        ]));
      }
    };
    const rdateAddBtn = el("button", {
      type: "button",
      class: "ntcal-btn ntcal-sheet-rdate-add",
      text: "Add date",
      onClick: () => {
        const val = rdateInput.value.trim();
        if (!isValidCivilDate(val)) return;
        if (!rdates.includes(val)) {
          rdates = [...rdates, val].sort();
          renderRdates();
          onChange?.();
        }
        rdateInput.value = "";
      }
    });
    const rdateControls = el("div", { class: "ntcal-sheet-rdate-controls" }, [rdateInput, rdateAddBtn]);
    const rdateField = el("div", { class: "ntcal-field ntcal-sheet-rdates" }, [
      el("span", { class: "ntcal-field-label", text: "Extra dates" }),
      rdateControls,
      rdateList
    ]);
    renderRdates();
    const wkstField = field("Week starts on", wkst, "ntcal-sheet-wkst");
    let advancedOpen = Boolean(rec?.wkst && rec.wkst !== "MO" || rdates.length > 0);
    const advancedBody = el("div", { class: "ntcal-sheet-advanced-body" }, [wkstField, rdateField]);
    const advancedToggle = el("button", {
      type: "button",
      class: "ntcal-sheet-advanced-toggle",
      text: "Advanced",
      "aria-expanded": String(advancedOpen),
      onClick: () => {
        advancedOpen = !advancedOpen;
        advancedBody.hidden = !advancedOpen;
        advancedToggle.setAttribute("aria-expanded", String(advancedOpen));
      }
    });
    advancedBody.hidden = !advancedOpen;
    const advanced = el("div", { class: "ntcal-sheet-advanced" }, [advancedToggle, advancedBody]);
    const monthField = field("Month", byMonth, "ntcal-sheet-bymonth");
    const patternField = field("Pattern", patternMode, "ntcal-sheet-pattern");
    const monthDayField = field("Day of month", byMonthDay, "ntcal-sheet-bymonthday");
    const nthField = el("div", { class: "ntcal-field ntcal-sheet-nthday", role: "group", "aria-label": "On the" }, [
      el("span", { class: "ntcal-field-label", text: "On the" }),
      nthRow
    ]);
    const element = el("fieldset", { class: "ntcal-sheet-repeat" }, [
      el("legend", { text: "Repeat" }),
      field("Repeats", freq, "ntcal-sheet-freq"),
      field("Every", interval, "ntcal-sheet-interval"),
      daysRow,
      daysHint,
      monthField,
      patternField,
      monthDayField,
      nthField,
      field("Ends", ends, "ntcal-sheet-ends"),
      field("Until", until, "ntcal-sheet-until"),
      field("Until (UTC)", untilInstant, "ntcal-sheet-until-utc"),
      field("Occurrences", count, "ntcal-sheet-count"),
      advanced
    ]);
    const notify = () => {
      if (freq.value !== (rec?.freq ?? "")) preserveComplex = false;
      onChange?.();
    };
    freq.addEventListener("change", notify);
    ends.addEventListener("change", () => onChange?.());
    function isRepeating2() {
      return freq.value !== "" || rdates.length > 0;
    }
    function sync({ occurrenceOnly = false } = {}) {
      const f = freq.value;
      const rule = f !== "" && !occurrenceOnly;
      const e = ends.value;
      const isDailyWeekly = f === "daily" || f === "weekly";
      const isMonthlyYearly = f === "monthly" || f === "yearly";
      const isNth = patternMode.value === "nth";
      element.hidden = occurrenceOnly;
      interval.parentNode.hidden = !rule;
      daysRow.hidden = !rule || !isDailyWeekly;
      daysRow.setAttribute("aria-label", f === "daily" ? "Only on" : "Repeat on");
      daysHint.hidden = !rule || f !== "daily";
      monthField.hidden = !rule || f !== "yearly";
      patternField.hidden = !rule || !isMonthlyYearly;
      monthDayField.hidden = !rule || !isMonthlyYearly || isNth;
      nthField.hidden = !rule || !isMonthlyYearly || !isNth;
      wkstField.hidden = !rule || f !== "weekly";
      advanced.hidden = occurrenceOnly || !rule && rdates.length === 0;
      advancedBody.hidden = !advancedOpen;
      advancedToggle.setAttribute("aria-expanded", String(advancedOpen));
      ends.parentNode.hidden = !rule;
      until.parentNode.hidden = !rule || e !== "date";
      untilInstant.parentNode.hidden = !rule || e !== "instant";
      count.parentNode.hidden = !rule || e !== "count";
    }
    function read() {
      const f = freq.value;
      if (!f) return null;
      const out = { freq: f, interval: readNumberText(interval.value) };
      if (f === "daily" || f === "weekly") {
        const picked = new Set(WEEKDAYS2.filter((d, i) => days[i].checked).map((d) => d.value));
        if (f === "weekly" || picked.size > 0) out.byDay = CANONICAL_WEEKDAYS.filter((t) => picked.has(t));
      } else if (preserveComplex && rec && rec.freq === f) {
        if (rec.byMonth) out.byMonth = [...rec.byMonth];
        if (rec.byMonthDay) out.byMonthDay = [...rec.byMonthDay];
        if (rec.byDay) out.byDay = [...rec.byDay];
      } else {
        if (f === "yearly") out.byMonth = [Number(byMonth.value)];
        if (patternMode.value === "nth") {
          out.byDay = [`${nthPos.value}${nthDay.value}`];
        } else {
          out.byMonthDay = [readNumberText(byMonthDay.value)];
        }
      }
      if (wkst.value !== "MO") out.wkst = wkst.value;
      const e = ends.value;
      if (e === "count") out.count = readNumberText(count.value);
      else if (e === "date") out.until = until.value.trim();
      else if (e === "instant") out.until = untilInstant.value.trim();
      return out;
    }
    function readRdates() {
      return [...rdates];
    }
    function inputsFor(name) {
      if (name === "recurrence" || name === "recurrence.freq" || name === "freq") return [freq];
      if (name === "recurrence.interval" || name === "interval") return [interval];
      if (name === "recurrence.byMonth" || name === "byMonth") return [byMonth];
      if (name === "recurrence.byMonthDay" || name === "byMonthDay") return [byMonthDay];
      if (name === "recurrence.byDay" || name === "byDay") {
        return freq.value === "monthly" || freq.value === "yearly" ? [nthPos, nthDay] : [...days];
      }
      if (name === "recurrence.wkst" || name === "wkst") {
        advancedOpen = true;
        advanced.hidden = false;
        advancedBody.hidden = false;
        advancedToggle.setAttribute("aria-expanded", "true");
        return [wkst];
      }
      if (name === "rdates") {
        advancedOpen = true;
        advanced.hidden = false;
        advancedBody.hidden = false;
        advancedToggle.setAttribute("aria-expanded", "true");
        return [rdateInput];
      }
      if (name === "recurrence.count" || name === "count") return [count];
      if (name === "recurrence.until" || name === "until") return [ends.value === "instant" ? untilInstant : until];
      return null;
    }
    return { element, isRepeating: isRepeating2, sync, read, readRdates, inputsFor };
  }

  // src/calloy/sheet.js
  var sheetCounter = 0;
  var KINDS = [
    { value: "event", label: "Event" },
    { value: "task", label: "Task" }
  ];
  var EVENT_ONLY = ["allDay", "start", "end"];
  var TASK_ONLY = ["dueDate", "dueTime", "done"];
  var NEW_CATEGORY = "ntcal-new-category";
  var MANAGE_CATEGORIES = "ntcal-manage-categories";
  var FIELD_INPUTS = {
    start: ["startDate", "startTime"],
    end: ["endDate", "endTime"],
    // Plan §6.1: a timed draft whose zone this runtime cannot resolve gets its error on field
    // `zone` — the link that opens the picker is the focus target for it.
    zone: ["zoneLink"],
    newCategory: ["newName"]
  };
  var COLOR_OPTIONS = [
    // The empty value — "Default": an item falls back to its category's color, a category gets
    // none. The swatch grid renders it as a hollow, dashed ring (shape, never color alone).
    { value: "", label: "Default" },
    ...PALETTE.map((p) => ({ value: p.key, label: p.key[0].toUpperCase() + p.key.slice(1) }))
  ];
  function supportedZoneIds() {
    try {
      return typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    } catch {
      return [];
    }
  }
  var zoneLabelCache = /* @__PURE__ */ new Map();
  function zoneShortLabel(zone) {
    if (!zoneLabelCache.has(zone)) {
      let label = "";
      try {
        label = zoneLabel(Date.now(), zone) || "";
      } catch {
        label = "";
      }
      zoneLabelCache.set(zone, label);
    }
    return zoneLabelCache.get(zone);
  }
  function zoneMatches(zone, query) {
    const q = String(query ?? "").trim().toLowerCase().replace(/[\/_\s-]+/g, " ");
    if (!q) return true;
    const hay = `${zone} ${zoneShortLabel(zone)}`.toLowerCase().replace(/[\/_\s-]+/g, " ");
    return hay.includes(q);
  }
  function nodeId(node) {
    return node?.id || (typeof node?.getAttribute === "function" ? node.getAttribute("id") : "") || "";
  }
  function buildZoneChooser({ current = null, onPick = null, onEscape = null, idPrefix, searchLabel = "Search time zones" } = {}) {
    const ids = supportedZoneIds();
    const listId = `${idPrefix}-list`;
    const st = { current: current ?? "", active: -1 };
    const currentRow = el("p", { class: "ntcal-zone-current", role: "status" });
    const search = el("input", {
      class: "ntcal-input ntcal-zone-search",
      type: "text",
      role: "combobox",
      "aria-label": searchLabel,
      "aria-expanded": "true",
      "aria-controls": listId,
      "aria-autocomplete": "list",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: ids.length ? "Search time zones\u2026" : "Type an IANA zone, e.g. Europe/Berlin"
    });
    const list = el("ul", { class: "ntcal-zone-list", id: listId, role: "listbox", "aria-label": "Time zones" });
    const options = () => [...list.children].filter((n) => n.nodeType === 1 && n.classList.contains("ntcal-zone-opt"));
    function renderCurrent() {
      clear(currentRow);
      const label = st.current ? zoneShortLabel(st.current) : "";
      currentRow.append(
        el("span", { text: "Current: " }),
        el("strong", { text: st.current || "\u2014" }),
        ...label ? [el("span", { class: "ntcal-zone-current-label", text: label })] : []
      );
    }
    function render() {
      const rendered = ids.filter((z) => zoneMatches(z, search.value ?? ""));
      const matchAt = rendered.indexOf(st.current);
      st.active = matchAt >= 0 ? matchAt : rendered.length ? 0 : -1;
      clear(list);
      rendered.forEach((z, i) => {
        const label = zoneShortLabel(z);
        const kids = [el("span", { class: "ntcal-zone-opt-name", text: z.replaceAll("_", " ") })];
        if (label) kids.push(el("span", { class: "ntcal-zone-opt-label", text: label }));
        list.append(el("li", {
          class: z === st.current ? "ntcal-zone-opt is-current" : "ntcal-zone-opt",
          id: `${listId}-o${i}`,
          role: "option",
          "aria-selected": z === st.current ? "true" : "false",
          dataset: { zone: z }
        }, kids));
      });
      if (!rendered.length) {
        list.append(el("li", { class: "ntcal-zone-empty", "aria-hidden": "true", text: "No matching time zone" }));
      }
      syncActive();
    }
    function syncActive() {
      const items = options();
      items.forEach((n, i) => n.classList.toggle("is-active", i === st.active));
      const active = items[st.active];
      if (active) {
        search.setAttribute("aria-activedescendant", nodeId(active));
        if (typeof list.scrollTop === "number" && typeof active.offsetTop === "number" && typeof active.offsetHeight === "number" && typeof list.clientHeight === "number" && list.clientHeight) {
          const top = active.offsetTop;
          const bottom = top + active.offsetHeight;
          if (top < list.scrollTop) list.scrollTop = top;
          else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
        }
      } else if (typeof search.removeAttribute === "function") {
        search.removeAttribute("aria-activedescendant");
      }
    }
    function pick(zone) {
      if (!zone) return;
      st.current = zone;
      renderCurrent();
      render();
      if (onPick) onPick(zone);
    }
    function consume(event) {
      event.__ntcalZoneKey = true;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
    }
    function onKeydown(event) {
      const items = options();
      const key = event.key;
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
        if (!items.length) return;
        consume(event);
        const step = key === "ArrowDown" ? 1 : -1;
        st.active = key === "Home" ? 0 : key === "End" ? items.length - 1 : (st.active + step + items.length) % items.length;
        syncActive();
      } else if (key === "Enter") {
        consume(event);
        if (!ids.length) {
          const typed = String(search.value ?? "").trim();
          if (isValidZone(typed)) pick(typed);
          return;
        }
        const zone = items[st.active]?.dataset?.zone ?? items[0]?.dataset?.zone;
        if (zone) pick(zone);
      } else if (key === "Escape") {
        consume(event);
        if (onEscape) onEscape();
        else if (String(search.value ?? "") !== "") {
          search.value = "";
          render();
        }
      }
    }
    search.addEventListener("input", render);
    search.addEventListener("keydown", onKeydown);
    list.addEventListener("click", (event) => {
      for (let n = event.target; n && n !== list; n = n.parentNode) {
        if (n.nodeType === 1 && n.dataset?.zone) {
          pick(n.dataset.zone);
          return;
        }
      }
    });
    if (!ids.length) list.hidden = true;
    renderCurrent();
    render();
    const root = el("div", { class: "ntcal-zone-chooser" }, [currentRow, search, list]);
    return {
      root,
      search,
      list,
      render,
      pick,
      getValue: () => st.current,
      setValue: (zone) => {
        st.current = zone ?? "";
        renderCurrent();
        render();
      },
      focus: () => {
        if (typeof search.focus === "function") search.focus();
      }
    };
  }
  var pad23 = (n) => String(n).padStart(2, "0");
  function textInput2(value, attrs = {}) {
    const node = el("input", { type: "text", ...attrs });
    node.value = value ?? "";
    return node;
  }
  function dateInput2(value, attrs = {}) {
    const node = el("input", { type: "date", ...attrs });
    node.value = value ?? "";
    return node;
  }
  function normalizeTimeText(value) {
    const s = String(value ?? "").trim();
    if (s === "") return "";
    const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
    if (!m) return "";
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return "";
    return `${pad23(h)}:${pad23(min)}`;
  }
  function wholeSlotTime(value, slotMinutes) {
    if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
    const minutes = timeToMinutes(value);
    return Number.isFinite(minutes) && minutes % slotMinutes === 0;
  }
  function slotTimeOptions(slotMinutes) {
    const out = [];
    for (let m = 0; m < 1440; m += slotMinutes) {
      const value = `${pad23(Math.floor(m / 60))}:${pad23(m % 60)}`;
      out.push({ value, label: value });
    }
    return out;
  }
  function selectInput2(options, value, attrs = {}) {
    const node = el("select", attrs, options.map((o) => el("option", { value: o.value, text: o.label })));
    node.value = value ?? "";
    return node;
  }
  function checkboxInput2(checked, attrs = {}) {
    const node = el("input", { type: "checkbox", ...attrs });
    node.checked = Boolean(checked);
    return node;
  }
  function textareaInput(value, attrs = {}) {
    const node = el("textarea", { rows: 4, ...attrs });
    node.value = value ?? "";
    return node;
  }
  function fieldRow(labelText, control, id) {
    control.id = id;
    return el("div", { class: "ntcal-field" }, [
      el("label", { class: "ntcal-field-label", for: id, text: labelText }),
      control
    ]);
  }
  function normalizeDraft(value) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? null : trimmed;
    }
    if (Array.isArray(value)) return value.map(normalizeDraft);
    if (value && typeof value === "object") {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = normalizeDraft(value[key]);
      return out;
    }
    return value ?? null;
  }
  function eventTimesFromDue(dueDate, dueTime, prev) {
    if (prev && prev.dueDate === dueDate && prev.dueTime === dueTime) {
      return { allDay: prev.allDay, start: prev.start, end: prev.end };
    }
    if (dueTime) {
      const start = `${dueDate}T${dueTime}`;
      const kept = prev && !prev.allDay && isValidCivilDateTime(prev.start) && isValidCivilDateTime(prev.end) ? minutesBetween(prev.start, prev.end) : 0;
      return { allDay: false, start, end: isValidCivilDateTime(start) ? shiftCivil(start, kept > 0 ? kept : 60) : start };
    }
    const days = prev?.allDay && isValidCivilDate(prev.start) && isValidCivilDate(prev.end) ? dayOrdinal(prev.end) - dayOrdinal(prev.start) : 0;
    return { allDay: true, start: dueDate, end: days > 0 && isValidCivilDate(dueDate) ? addDays(dueDate, days) : dueDate };
  }
  var NATIVE_CONTROLS = /* @__PURE__ */ new Set(["INPUT", "SELECT", "TEXTAREA", "BUTTON"]);
  var CONTROL_ROLES = /* @__PURE__ */ new Set(["button", "checkbox", "radio", "switch", "option", "menuitem", "slider", "spinbutton"]);
  function createSheet(mount, handlers = {}) {
    sheetCounter += 1;
    const instance = sheetCounter;
    const scopedId = (base) => `${base}-${instance}`;
    const field = (labelText, control, base) => fieldRow(labelText, control, scopedId(base));
    const titleId = scopedId("ntcal-sheet-title");
    const swatchStates = /* @__PURE__ */ new Map();
    let openSwatchGroup = null;
    const swatchRadios = (group) => group ? descendants(group).filter((n) => n.tagName === "INPUT" && n.getAttribute("type") === "radio") : [];
    const swatchValue = (group) => {
      const checked = swatchRadios(group).find((n) => n.checked);
      return checked ? checked.value : "";
    };
    const syncSwatchTrigger = (st) => {
      const value = swatchValue(st.group);
      const opt = st.options.find((o) => o.value === value) ?? st.options[0];
      if (value) {
        st.dot.setAttribute("data-color", value);
        st.dot.classList.remove("ntcal-swatch-dot--default");
      } else {
        st.dot.removeAttribute("data-color");
        st.dot.classList.add("ntcal-swatch-dot--default");
      }
      st.valueName.textContent = opt?.label ?? "";
    };
    const setSwatchValue = (group, value) => {
      for (const n of swatchRadios(group)) n.checked = n.value === (value ?? "");
      const st = swatchStates.get(group);
      if (st) syncSwatchTrigger(st);
    };
    const buildSwatches = (options, value, base) => {
      const name = scopedId(`${base}-radios`);
      const group = el("div", { class: "ntcal-sheet-swatches", role: "radiogroup" });
      for (const o of options) {
        const radio = el("input", { type: "radio", class: "ntcal-swatch-radio", name, value: o.value });
        radio.value = o.value;
        radio.checked = (value ?? "") === o.value;
        const dot = el("span", { class: "ntcal-swatch-dot", "aria-hidden": "true" });
        if (o.value) dot.setAttribute("data-color", o.value);
        else dot.classList.add("ntcal-swatch-dot--default");
        group.append(el("label", { class: "ntcal-swatch-opt" }, [
          radio,
          dot,
          el("span", { class: "ntcal-swatch-name", text: o.label })
        ]));
      }
      return group;
    };
    const swatchField = (labelText, group, base) => {
      const id = scopedId(base);
      const labelId = `${id}-label`;
      const valueId = `${id}-value`;
      group.id = id;
      group.setAttribute("aria-labelledby", labelId);
      const dot = el("span", { class: "ntcal-swatch-dot ntcal-color-trigger-dot" });
      const valueName = el("span", { class: "ntcal-color-trigger-name", id: valueId });
      const trigger = el("button", {
        type: "button",
        class: "ntcal-color-trigger",
        "aria-haspopup": "true",
        "aria-expanded": "false",
        "aria-controls": id,
        "aria-labelledby": `${labelId} ${valueId}`
      }, [dot, valueName]);
      const wrap = el("div", { class: "ntcal-sheet-swatch-pop", hidden: true });
      wrap.hidden = true;
      wrap.append(group);
      const st = {
        group,
        trigger,
        wrap,
        dot,
        valueName,
        options: COLOR_OPTIONS,
        outside: null,
        scrolled: null,
        pointer: false
      };
      swatchStates.set(group, st);
      syncSwatchTrigger(st);
      trigger.addEventListener("click", () => {
        if (trigger.disabled) return;
        if (openSwatchGroup === group) closeSwatchPop(st, true);
        else openSwatchPop(st);
      });
      group.addEventListener("click", () => {
        st.pointer = true;
      });
      group.addEventListener("change", () => {
        syncSwatchTrigger(st);
        if (st.pointer) closeSwatchPop(st, true);
      });
      group.addEventListener("keydown", (event) => onSwatchKeyDown(event, st));
      return el("div", { class: "ntcal-field ntcal-sheet-color" }, [
        el("label", { class: "ntcal-field-label", id: labelId, text: labelText }),
        trigger,
        wrap
      ]);
    };
    function openSwatchPop(st) {
      if (openSwatchGroup && openSwatchGroup !== st.group) {
        closeSwatchPop(swatchStates.get(openSwatchGroup), false);
      }
      openSwatchGroup = st.group;
      st.pointer = false;
      st.wrap.hidden = false;
      st.trigger.setAttribute("aria-expanded", "true");
      positionSwatchPop(st);
      const radios = swatchRadios(st.group);
      const checked = radios.find((n) => n.checked) ?? radios[0];
      if (checked && typeof checked.focus === "function") checked.focus();
      wireSwatchDismiss(st);
    }
    function closeSwatchPop(st, restoreFocus) {
      if (!st) return;
      st.wrap.hidden = true;
      st.trigger.setAttribute("aria-expanded", "false");
      unwireSwatchDismiss(st);
      if (openSwatchGroup === st.group) openSwatchGroup = null;
      st.pointer = false;
      if (restoreFocus && typeof st.trigger.focus === "function") st.trigger.focus();
    }
    function resetSwatchPoppers() {
      for (const st of [...swatchStates.values()]) closeSwatchPop(st, false);
      swatchStates.clear();
    }
    function positionSwatchPop(st) {
      const wrap = st.wrap;
      if (!wrap || typeof st.trigger.getBoundingClientRect !== "function") return;
      const r = st.trigger.getBoundingClientRect();
      const vw = typeof window !== "undefined" && window.innerWidth || 1024;
      const vh = typeof window !== "undefined" && window.innerHeight || 768;
      const width = Math.min(Math.max(Math.round(r.width), 240), Math.max(200, vw - 16));
      wrap.style.width = `${width}px`;
      const wr = typeof wrap.getBoundingClientRect === "function" ? wrap.getBoundingClientRect() : null;
      const h = wr && wr.height ? Math.round(wr.height) : 0;
      let top = Math.round(r.bottom) + 4;
      if (h && top + h > vh - 8) {
        const above = Math.round(r.top) - 4 - h;
        top = above >= 8 ? above : Math.max(8, vh - 8 - h);
      }
      wrap.style.top = `${Math.max(8, top)}px`;
      wrap.style.left = `${Math.min(Math.max(8, Math.round(r.left)), Math.max(8, vw - width - 8))}px`;
    }
    function wireSwatchDismiss(st) {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
      st.outside = (event) => {
        if (event.target === st.trigger || st.wrap && isInside(event.target, st.wrap)) return;
        closeSwatchPop(st, false);
      };
      document.addEventListener("pointerdown", st.outside, true);
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        st.scrolled = () => positionSwatchPop(st);
        window.addEventListener("scroll", st.scrolled, true);
      }
    }
    function unwireSwatchDismiss(st) {
      if (st.outside && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", st.outside, true);
      }
      if (st.scrolled && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("scroll", st.scrolled, true);
      }
      st.outside = null;
      st.scrolled = null;
    }
    function onSwatchKeyDown(event, st) {
      if (openSwatchGroup !== st.group) return;
      if (event.key === "Escape") {
        closeSwatchPop(st, true);
        consumeSwatchKey(event);
        return;
      }
      if (event.key === "Enter") {
        closeSwatchPop(st, true);
        consumeSwatchKey(event);
        return;
      }
      if (event.key === "Tab") {
        closeSwatchPop(st, true);
        consumeSwatchKey(event);
        return;
      }
    }
    function consumeSwatchKey(event) {
      event.__ntcalSwatchKey = true;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
    }
    mount.hidden = true;
    mount.classList.add("ntcal-sheet-layer");
    let state = null;
    let dialog = null;
    let titleEl = null;
    let bodyEl = null;
    let errorsEl = null;
    let footerEl = null;
    let headerEl = null;
    let deleteSlot = null;
    let layoutCompact = false;
    let lastStart = null;
    let scrollLock = null;
    let keepButton = null;
    let fields = null;
    let kindRadios = null;
    let kindStash = {};
    let openedFrom = null;
    let baseline = "";
    let prompt = null;
    let page = "item";
    let draftZone = null;
    let pendingNewCategory = null;
    let manageCats = null;
    let editingCat = null;
    let managingAdd = false;
    let confirmingCat = null;
    let categorySelection = "";
    let quickExpanded = false;
    let quickWrap = null;
    let quickToggle = null;
    const EDITOR_BREAKPOINT2 = 600;
    function build() {
      const spec = state;
      const readOnly = Boolean(spec.readOnly);
      const creating = spec.mode !== "category" && spec.mode !== "zone" && !spec.draft.id;
      bodyEl = el("div", { class: "ntcal-sheet-body" });
      buildBody();
      const errors = el("div", { class: "ntcal-sheet-errors", role: "alert" });
      const footer = el("div", { class: "ntcal-sheet-footer" });
      titleEl = el("h3", { class: "ntcal-sheet-title", id: titleId, text: sheetTitle(spec) });
      layoutCompact = isCompactLayout();
      headerEl = el("div", { class: "ntcal-sheet-header" }, [titleEl]);
      deleteSlot = el("div", { class: "ntcal-sheet-delete-slot" });
      bodyEl.append(deleteSlot);
      const parts = [headerEl];
      if (layoutCompact) headerEl.append(footer);
      if (creating) parts.push(buildKindChooser());
      parts.push(bodyEl, errors);
      if (!layoutCompact) parts.push(footer);
      dialog = el("div", {
        class: layoutCompact ? "ntcal-sheet ntcal-sheet--compact" : "ntcal-sheet",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": titleId,
        tabindex: "-1",
        dataset: { mode: spec.mode ?? "edit" }
      }, parts);
      if (!creating) kindRadios = null;
      errorsEl = errors;
      footerEl = footer;
      const backdrop = el("div", { class: "ntcal-sheet-backdrop", "aria-hidden": "true" });
      clear(mount);
      mount.append(backdrop, dialog);
      mount.classList.toggle("ntcal-sheet-layer--compact", layoutCompact);
      mount.hidden = false;
      wireKeys();
      refreshFooter();
      refreshErrors();
      if (readOnly) lockReadOnly(dialog);
    }
    function isCompactLayout() {
      for (let node = mount; node; node = node.parentNode) {
        if (node.classList?.contains?.("ntcal")) {
          const width = typeof node.clientWidth === "number" ? node.clientWidth : 0;
          return width > 0 && width < EDITOR_BREAKPOINT2;
        }
      }
      return false;
    }
    function applyLayout(compact) {
      if (!dialog) return;
      layoutCompact = compact;
      dialog.classList.toggle("ntcal-sheet--compact", compact);
      mount.classList.toggle("ntcal-sheet-layer--compact", compact);
      if (compact) lockBackground();
      else unlockBackground();
      const hadFocus = activeElement();
      const rowHadFocus = Boolean(hadFocus && hadFocus.nodeType === 1) && (isInside(hadFocus, footerEl) || Boolean(deleteSlot && isInside(hadFocus, deleteSlot)));
      footerEl.parentNode?.removeChild(footerEl);
      if (compact) headerEl.appendChild(footerEl);
      else dialog.appendChild(footerEl);
      buildFooter();
      if (rowHadFocus) {
        const btns = descendants(footerEl).filter((n) => n.tagName === "BUTTON");
        const primary = btns.find((n) => n.classList.contains("ntcal-sheet-save")) ?? keepButton ?? btns.find((n) => n.classList.contains("ntcal-sheet-cancel"));
        focusNode(primary ?? dialog);
      }
    }
    function buildKindChooser() {
      const labelId = scopedId("ntcal-sheet-kind-label");
      const name = scopedId("ntcal-sheet-kind");
      const current = currentKind();
      kindRadios = {};
      const options = KINDS.map(({ value, label }) => {
        const radio = el("input", { type: "radio", class: "ntcal-radio", name, value });
        radio.checked = value === current;
        radio.addEventListener("change", () => {
          if (radio.checked) setKind(value);
        });
        kindRadios[value] = radio;
        return el("label", { class: "ntcal-sheet-kind-option" }, [radio, label]);
      });
      return el("div", { class: "ntcal-sheet-kind", role: "radiogroup", "aria-labelledby": labelId }, [
        el("span", { class: "ntcal-sheet-kind-label", id: labelId, text: "Type" }),
        ...options
      ]);
    }
    function buildScopeChooser() {
      const name = scopedId("ntcal-sheet-scope");
      const options = [
        { value: "occurrence", label: "This occurrence" },
        { value: "series", label: "All occurrences" }
      ].map(({ value, label }) => {
        const radio = el("input", { type: "radio", class: "ntcal-radio", name, value });
        radio.checked = (state.scope ?? "series") === value;
        radio.addEventListener("change", () => {
          if (!radio.checked) return;
          state.scope = value;
          refreshRepeatVisibility();
        });
        return el("label", { class: "ntcal-sheet-scope-option" }, [radio, label]);
      });
      return el("div", { class: "ntcal-sheet-scope", role: "radiogroup", "aria-label": "Apply to" }, [
        // The segments live in their own wrapper so the compact control can centre them as a group
        // (sheet.css: `display: contents` in the wide popover — the wrapper's box vanishes and the
        // layout is exactly as before; a centred, wrapping flex row in compact). The radios stay
        // descendants of the radiogroup either way.
        el("div", { class: "ntcal-sheet-scope-options" }, options)
      ]);
    }
    function currentKind() {
      return state?.draft?.kind === "task" ? "task" : "event";
    }
    function setKind(next) {
      if (!state || state.readOnly || !kindRadios || currentKind() === next) return;
      const current = readDraft();
      const draft = { ...current, kind: next };
      if (next === "task") {
        const [date, time2 = ""] = String(current.start ?? "").split("T");
        const dueTime = current.allDay ? "" : time2;
        kindStash.event = { allDay: current.allDay, start: current.start, end: current.end, dueDate: date, dueTime };
        for (const key of EVENT_ONLY) delete draft[key];
        Object.assign(draft, { dueDate: date, dueTime: dueTime || null, done: kindStash.task?.done ?? false });
      } else {
        const dueDate = current.dueDate ?? "";
        const dueTime = current.dueTime ?? "";
        kindStash.task = { done: current.done ?? false };
        for (const key of TASK_ONLY) delete draft[key];
        Object.assign(draft, eventTimesFromDue(dueDate, dueTime, kindStash.event));
      }
      state.draft = draft;
      state.errors = [];
      state.warnings = [];
      buildBody();
      titleEl.textContent = sheetTitle(state);
      for (const [value, radio] of Object.entries(kindRadios)) radio.checked = value === next;
      refreshErrors();
    }
    function buildBody() {
      const spec = state;
      const kind = currentKind();
      const isCategory = spec.mode === "category";
      const body = bodyEl;
      const configuredSlot = spec.settings?.slotMinutes;
      const slotMinutes = Number.isInteger(configuredSlot) && configuredSlot > 0 ? configuredSlot : 15;
      resetTimePickers();
      resetSwatchPoppers();
      quickWrap = null;
      quickToggle = null;
      fields = {};
      lastStart = null;
      clear(body);
      page = "item";
      editingCat = null;
      confirmingCat = null;
      if (isCategory) {
        fields.name = textInput2(spec.draft.name ?? "", { class: "ntcal-input", "aria-label": "Category name" });
        fields.color = buildSwatches(COLOR_OPTIONS, spec.draft.color ?? "", "ntcal-sheet-catcolor");
        const catPair = el("div", { class: "ntcal-sheet-pair" });
        catPair.append(
          field("Name", fields.name, "ntcal-sheet-name"),
          swatchField("Color", fields.color, "ntcal-sheet-catcolor")
        );
        body.append(catPair);
      } else if (spec.mode === "zone") {
        const chooser = buildZoneChooser({
          current: currentZone(),
          idPrefix: scopedId("ntcal-sheet-zonepage"),
          searchLabel: "Search calendar time zones",
          // A live selection the Save commits: the Current row moves at once, the dialog stays
          // open so Cancel can still abandon the choice.
          onPick: (zone) => {
            draftZone = zone;
          }
        });
        fields.zoneChooser = chooser;
        body.append(el("div", { class: "ntcal-sheet-zonepage" }, [
          el("h4", { class: "ntcal-sheet-heading", text: "Calendar time zone" }),
          el("p", {
            class: "ntcal-sheet-zone-hint",
            text: "Items keep their own time zones \u2014 this is the zone the calendar displays them in."
          }),
          chooser.root
        ]));
      } else {
        fields.title = textInput2(spec.draft.title ?? "", {
          class: "ntcal-input",
          "aria-label": "Title",
          autocomplete: "off"
        });
        fields.description = textareaInput(spec.draft.description ?? "", {
          class: "ntcal-input ntcal-sheet-textarea",
          "aria-label": "Description",
          rows: 2
        });
        fields.category = selectInput2([], spec.draft.categoryId ?? "", { class: "ntcal-input ntcal-sheet-category" });
        fields.color = buildSwatches(COLOR_OPTIONS, spec.draft.color ?? "", "ntcal-sheet-itemcolor");
        fields.dstNote = el("p", { class: "ntcal-sheet-dst-note", role: "status" });
        fields.dstNote.hidden = true;
        fields.itemWrap = el("div", { class: "ntcal-sheet-item" });
        const main = fields.itemWrap;
        const creating = !spec.draft.id;
        const detailsId = scopedId("ntcal-sheet-details");
        const detailsWrap = creating ? el("div", { class: "ntcal-sheet-details", id: detailsId }) : null;
        const into = detailsWrap ? (node) => detailsWrap.append(node) : (node) => main.append(node);
        const draftRepeats = (d) => Boolean(d?.recurrence || Array.isArray(d?.rdates) && d.rdates.length > 0);
        let scopeRow = null;
        if (spec.draft.id && draftRepeats(spec.draft) && spec.occurrenceKey) {
          scopeRow = el("div", { class: "ntcal-field" });
          const scopeNote = el("p", {
            class: "ntcal-sheet-scope-note",
            text: "Repeat settings do not apply to this single occurrence."
          });
          scopeRow.append(buildScopeChooser(), scopeNote);
          fields.scopeRow = scopeRow;
          fields.repeatScopeNote = scopeNote;
        }
        if (scopeRow) main.append(scopeRow);
        main.append(field("Title", fields.title, "ntcal-sheet-title-input"));
        const pair = el("div", { class: "ntcal-sheet-pair" });
        pair.append(
          field("Category", fields.category, "ntcal-sheet-category"),
          swatchField("Color", fields.color, "ntcal-sheet-itemcolor")
        );
        into(pair);
        body.append(main);
        if (kind === "task") {
          fields.dueDate = dateInput2(spec.draft.dueDate ?? "", {
            class: "ntcal-input",
            "aria-label": "Due date"
          });
          fields.dueTime = timePickerField(spec.draft.dueTime ?? "", {
            class: "ntcal-input",
            "aria-label": "Due time"
          }, "due", slotMinutes);
          const schedule = el("div", { class: "ntcal-sheet-schedule" });
          schedule.append(
            el("h4", { class: "ntcal-sheet-heading", text: "Schedule" }),
            field("Due date", fields.dueDate, "ntcal-sheet-due-date"),
            field("Due time", fields.dueTime, "ntcal-sheet-due-time"),
            fields.dstNote
          );
          main.append(schedule);
          into(buildZoneRow());
          fields.done = checkboxInput2(spec.draft.done === true, { class: "ntcal-checkbox", "aria-label": "Done" });
          fields.doneRow = field("Done", fields.done, "ntcal-sheet-done");
          into(fields.doneRow);
        } else {
          fields.allDay = checkboxInput2(spec.draft.allDay === true, { class: "ntcal-checkbox", "aria-label": "All day" });
          fields.startDate = dateInput2(spec.draft.start?.slice(0, 10) ?? "", {
            class: "ntcal-input",
            "aria-label": "Start date"
          });
          fields.startTime = timePickerField(spec.draft.allDay ? "" : spec.draft.start?.slice(11, 16) ?? "", {
            class: "ntcal-input",
            "aria-label": "Start time"
          }, "start", slotMinutes);
          fields.endDate = dateInput2(spec.draft.end?.slice(0, 10) ?? "", {
            class: "ntcal-input",
            "aria-label": "End date"
          });
          fields.endTime = timePickerField(spec.draft.allDay ? "" : spec.draft.end?.slice(11, 16) ?? "", {
            class: "ntcal-input",
            "aria-label": "End time"
          }, "end", slotMinutes);
          fields.durationNote = el("p", { class: "ntcal-sheet-duration", role: "status" });
          fields.durationNote.hidden = true;
          const schedule = el("div", { class: "ntcal-sheet-schedule" });
          const scheduleHead = el("div", { class: "ntcal-sheet-schedule-head" });
          scheduleHead.append(
            el("h4", { class: "ntcal-sheet-heading", text: "Schedule" }),
            field("All day", fields.allDay, "ntcal-sheet-all-day")
          );
          schedule.append(
            scheduleHead,
            field("Start date", fields.startDate, "ntcal-sheet-start-date"),
            field("Start time", fields.startTime, "ntcal-sheet-start-time"),
            field("End date", fields.endDate, "ntcal-sheet-end-date"),
            field("End time", fields.endTime, "ntcal-sheet-end-time"),
            fields.dstNote,
            fields.durationNote
          );
          main.append(schedule);
          into(buildZoneRow());
          fields.allDay.addEventListener("change", refreshTimeVisibility);
          refreshTimeVisibility();
          lastStart = combineStart();
          for (const input of [fields.startDate, fields.startTime]) {
            input.addEventListener("change", onScheduleStartChange);
          }
          for (const input of [fields.endDate, fields.endTime]) {
            input.addEventListener("change", refreshDurationNote);
          }
          refreshDurationNote();
        }
        for (const input of [fields.startDate, fields.startTime, fields.dueDate, fields.dueTime]) {
          if (input) input.addEventListener("change", refreshDstNote);
        }
        refreshDstNote();
        for (const input of [fields.startDate, fields.startTime, fields.dueDate, fields.dueTime]) {
          if (input) input.addEventListener("change", refreshZoneHelper);
        }
        body.append(buildZoneSection());
        if (detailsWrap) {
          detailsWrap.hidden = !quickExpanded;
          quickToggle = el("button", {
            class: "ntcal-btn ntcal-sheet-more",
            type: "button",
            "aria-expanded": quickExpanded ? "true" : "false",
            "aria-controls": detailsId,
            text: quickExpanded ? "Fewer details" : "More Details"
          });
          quickToggle.addEventListener("click", () => {
            quickExpanded = detailsWrap.hidden;
            detailsWrap.hidden = !quickExpanded;
            quickToggle.setAttribute("aria-expanded", quickExpanded ? "true" : "false");
            quickToggle.textContent = quickExpanded ? "Fewer details" : "More Details";
          });
          main.append(quickToggle, detailsWrap);
          quickWrap = detailsWrap;
        }
        into(buildRepeatSection());
        into(field("Description", fields.description, "ntcal-sheet-description"));
        fields.location = textInput2(spec.draft.location ?? "", {
          class: "ntcal-input",
          "aria-label": "Location",
          placeholder: "Room, address, or link"
        });
        fields.url = textInput2(spec.draft.url ?? "", {
          class: "ntcal-input",
          "aria-label": "URL",
          placeholder: "https://...",
          spellcheck: "false",
          autocomplete: "off"
        });
        into(field("Location", fields.location, "ntcal-sheet-location"));
        into(field("URL", fields.url, "ntcal-sheet-url"));
        const metaItems = [];
        if (spec.draft.kind !== "task") {
          fields.status = selectInput2(
            [
              { value: "", label: "Confirmed" },
              { value: "tentative", label: "Tentative" },
              { value: "cancelled", label: "Cancelled" }
            ],
            spec.draft.status === "confirmed" ? "" : spec.draft.status ?? "",
            { class: "ntcal-input", "aria-label": "Status" }
          );
          fields.transp = selectInput2(
            [
              { value: "", label: "Busy" },
              { value: "transparent", label: "Free" }
            ],
            spec.draft.transp === "opaque" ? "" : spec.draft.transp ?? "",
            { class: "ntcal-input", "aria-label": "Availability" }
          );
          metaItems.push(
            field("Status", fields.status, "ntcal-sheet-status"),
            field("Availability", fields.transp, "ntcal-sheet-transp")
          );
        }
        let reminders = Array.isArray(spec.draft.reminders) ? spec.draft.reminders.map((r) => r.minutes).filter((m) => Number.isInteger(m) && m >= 0) : [];
        const remInput = textInput2("", {
          class: "ntcal-input",
          "aria-label": "Reminder minutes before",
          inputmode: "numeric",
          placeholder: "Minutes before (e.g. 10)"
        });
        const remList = el("ul", { class: "ntcal-sheet-rdate-list ntcal-sheet-reminder-list" });
        const formatMins = (m) => m === 0 ? "At start" : m % 1440 === 0 ? `${m / 1440}d before` : m % 60 === 0 ? `${m / 60}h before` : `${m}m before`;
        const renderReminders = () => {
          clear(remList);
          remList.hidden = reminders.length === 0;
          for (const m of reminders) {
            const rmBtn = el("button", {
              type: "button",
              class: "ntcal-btn ntcal-sheet-rdate-remove ntcal-sheet-reminder-remove",
              text: "\xD7",
              "aria-label": `Remove reminder ${formatMins(m)}`,
              onClick: () => {
                reminders = reminders.filter((x) => x !== m);
                renderReminders();
              }
            });
            remList.appendChild(el("li", { class: "ntcal-sheet-rdate-item" }, [
              el("span", { text: formatMins(m) }),
              rmBtn
            ]));
          }
        };
        const remAddBtn = el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-reminder-add",
          text: "Add reminder",
          onClick: () => {
            const raw = remInput.value.trim();
            const m = /^\d+$/.test(raw) ? Number(raw) : NaN;
            if (!Number.isInteger(m) || m < 0 || m > 40320) return;
            if (!reminders.includes(m)) {
              reminders = [...reminders, m].sort((a, b) => a - b);
              renderReminders();
            }
            remInput.value = "";
          }
        });
        renderReminders();
        fields.readReminders = () => reminders.map((minutes) => ({ minutes }));
        metaItems.push(el("div", { class: "ntcal-field ntcal-sheet-reminders", role: "group", "aria-label": "Reminders" }, [
          el("span", { class: "ntcal-field-label", text: "Reminders" }),
          el("div", { class: "ntcal-sheet-rdate-controls" }, [remInput, remAddBtn]),
          remList
        ]));
        const icsOrg = spec.draft.ics?.organizer;
        const icsAtt = Array.isArray(spec.draft.ics?.attendees) ? spec.draft.ics.attendees : [];
        if (icsOrg?.email) {
          const who = icsOrg.name ? `${icsOrg.name} <${icsOrg.email}>` : icsOrg.email;
          metaItems.push(el("div", { class: "ntcal-field ntcal-sheet-readonly-meta" }, [
            el("span", { class: "ntcal-field-label", text: "Organizer" }),
            el("p", { class: "ntcal-sheet-meta-text", text: who })
          ]));
        }
        if (icsAtt.length > 0) {
          metaItems.push(el("div", { class: "ntcal-field ntcal-sheet-readonly-meta" }, [
            el("span", { class: "ntcal-field-label", text: `Attendees (${icsAtt.length})` }),
            el("ul", { class: "ntcal-sheet-attendee-list" }, icsAtt.map((a) => {
              const label = a.name ? `${a.name} <${a.email}>` : a.email;
              const ps = a.partstat ? ` (${a.partstat.toLowerCase()})` : "";
              return el("li", { text: `${label}${ps}` });
            }))
          ]));
        }
        let metaOpen = Boolean(
          spec.draft.status && spec.draft.status !== "confirmed" || spec.draft.transp && spec.draft.transp !== "opaque" || reminders.length > 0 || icsOrg?.email || icsAtt.length > 0
        );
        const metaBody = el("div", { class: "ntcal-sheet-advanced-body ntcal-sheet-meta-body" }, metaItems);
        metaBody.hidden = !metaOpen;
        const metaToggle = el("button", {
          type: "button",
          class: "ntcal-sheet-advanced-toggle ntcal-sheet-meta-toggle",
          text: "Advanced",
          "aria-expanded": String(metaOpen),
          onClick: () => {
            metaOpen = !metaOpen;
            metaBody.hidden = !metaOpen;
            metaToggle.setAttribute("aria-expanded", String(metaOpen));
          }
        });
        into(el("div", { class: "ntcal-sheet-advanced ntcal-sheet-meta" }, [metaToggle, metaBody]));
        if (!spec.readOnly) {
          body.append(buildNewCategorySection());
          body.append(buildManageSection());
          fields.newcatSection.hidden = true;
          fields.manageSection.hidden = true;
          fields.catEditPanel.hidden = true;
        }
        categorySelection = spec.draft.categoryId ?? "";
        refreshCategoryOptions();
        refreshCategoryTint();
        fields.category.addEventListener("change", onCategoryChange);
      }
    }
    function lockReadOnly(root) {
      const walk2 = (node) => {
        for (const child of node.children ?? []) {
          if (child.nodeType !== 1) continue;
          const native = NATIVE_CONTROLS.has(child.tagName);
          const control = native || CONTROL_ROLES.has(child.getAttribute("role"));
          if (control && !child.classList.contains("ntcal-sheet-cancel")) {
            if (native) {
              child.disabled = true;
              child.setAttribute("disabled", "");
            }
            child.setAttribute("aria-disabled", "true");
          }
          walk2(child);
        }
      };
      walk2(root);
    }
    function sheetTitle(spec) {
      if (spec.mode === "zone") return "Calendar time zone";
      if (spec.mode === "category") return spec.draft.id ? "Edit category" : "New category";
      const kind = spec.draft.kind === "task" ? "task" : "event";
      return spec.draft.id ? `Edit ${kind}` : `New ${kind}`;
    }
    function buildRepeatSection() {
      fields.repeat = createRepeatSection({
        draft: state.draft,
        field,
        onChange: refreshRepeatVisibility
      });
      refreshRepeatVisibility();
      return fields.repeat.element;
    }
    function refreshRepeatVisibility() {
      if (!fields?.repeat) return;
      const show = fields.repeat.isRepeating();
      const occurrenceOnly = show && Boolean(fields.scopeRow) && !fields.scopeRow.hidden && effectiveScope() === "occurrence";
      fields.repeat.sync({ occurrenceOnly });
      if (fields.repeatScopeNote) fields.repeatScopeNote.hidden = !occurrenceOnly;
      if (fields.doneRow) fields.doneRow.hidden = show;
      if (fields.scopeRow) {
        fields.scopeRow.hidden = !show;
        refreshFooter();
      }
    }
    const TIME_LIST_LABELS = { start: "Start time", end: "End time", due: "Due time" };
    const timePickers = /* @__PURE__ */ new Map();
    let openTimeInput = null;
    function timePickerState(input, kind, slotMinutes) {
      let st = timePickers.get(input);
      if (!st) {
        st = { input, kind, slotMinutes, wrap: null, list: null, options: [], rendered: [], active: -1, revert: "", outside: null, scrolled: null, typing: false };
        timePickers.set(input, st);
      }
      return st;
    }
    function timePickerField(value, attrs, kind, slotMinutes) {
      const node = el("input", {
        type: "text",
        role: "combobox",
        "aria-expanded": "false",
        "aria-haspopup": "listbox",
        "aria-autocomplete": "list",
        autocomplete: "off",
        // The picker is the field's own input control, so the soft keyboard stays out of the way:
        // `inputmode="none"` (Baseline widely available; modern iOS Safari included) suppresses the
        // virtual keyboard on tap/focus while leaving physical keyboards — and every keydown path
        // below — completely untouched. The popup's "Type a time…" button is the deliberate way
        // back to typing an off-grid value; it lifts the attribute and restores it on blur.
        inputmode: "none",
        ...attrs,
        class: [attrs.class, "ntcal-time-input"].filter(Boolean).join(" ")
      });
      node.value = normalizeTimeText(value);
      timePickerState(node, kind, slotMinutes);
      node.addEventListener("keydown", (event) => onTimeKeyDown(node, event));
      node.addEventListener("input", () => {
        if (openTimeInput === node) renderTimeList(node, true);
      });
      node.addEventListener("click", () => {
        if (!node.disabled) openTimeList(node);
      });
      node.addEventListener("blur", () => {
        const st = timePickers.get(node);
        normalizeTimeValue(node);
        if (st?.typing && typeof node.setAttribute === "function") {
          st.typing = false;
          node.setAttribute("inputmode", "none");
        }
      });
      node.addEventListener("change", () => {
        normalizeTimeValue(node);
      });
      return node;
    }
    function normalizeTimeValue(node) {
      const next = normalizeTimeText(node.value);
      if (node.value !== next) node.value = next;
    }
    function buildTimeOptions(st) {
      const current = normalizeTimeText(st.input.value);
      const startMin = st.kind === "end" ? startMinutesNow() : null;
      const opts = [];
      if (current && !wholeSlotTime(current, st.slotMinutes)) opts.push({ value: current, note: "current" });
      for (const o of slotTimeOptions(st.slotMinutes)) {
        opts.push({ value: o.value, note: startMin === null ? "" : endNoteFor(o.value, startMin) });
      }
      return opts;
    }
    function startMinutesNow() {
      const start = combineStart();
      if (!start || !start.includes("T")) return null;
      const m = timeToMinutes(start.slice(11, 16));
      return Number.isFinite(m) ? m : null;
    }
    function endNoteFor(value, startMin) {
      const min = timeToMinutes(value);
      if (!Number.isFinite(min)) return "";
      if (min > startMin) return duration(min - startMin);
      if (min < startMin) return `next day \xB7 ${duration(1440 - startMin + min)}`;
      return "";
    }
    function idOf(node) {
      return node?.id || (typeof node?.getAttribute === "function" ? node.getAttribute("id") : "") || "";
    }
    function buildTimeList(st) {
      const list = el("ul", {
        class: "ntcal-time-list",
        id: `${idOf(st.input)}-list`,
        role: "listbox",
        "aria-label": `${TIME_LIST_LABELS[st.kind] ?? "Time"} options`
      });
      list.addEventListener("click", (event) => {
        const opt = timeOptionUnder(list, event.target);
        if (opt) chooseTimeOption(st.input, opt.dataset.value);
      });
      const typeBtn = el("button", {
        class: "ntcal-time-typebtn",
        type: "button",
        tabindex: "-1",
        text: "Type a time\u2026"
      });
      typeBtn.addEventListener("pointerdown", () => {
        const s = timePickers.get(st.input);
        if (!s || s.input.disabled) return;
        s.typing = true;
        if (typeof s.input.removeAttribute === "function") s.input.removeAttribute("inputmode");
      });
      typeBtn.addEventListener("click", () => enterTimeTypeMode(st.input));
      const wrap = el("div", { class: "ntcal-time-pop" }, [list, typeBtn]);
      wrap.hidden = true;
      st.input.parentNode.append(wrap);
      st.wrap = wrap;
      return list;
    }
    function enterTimeTypeMode(node) {
      const st = timePickers.get(node);
      if (!st || node.disabled) return;
      if (openTimeInput === node) closeTimeList(node);
      st.typing = true;
      if (typeof node.removeAttribute === "function") node.removeAttribute("inputmode");
      if (typeof node.focus === "function") node.focus();
      if (typeof node.select === "function") node.select();
    }
    function timeOptionUnder(list, target) {
      for (let n = target; n && n !== list; n = n.parentNode) {
        if (n.nodeType === 1 && n.classList?.contains?.("ntcal-time-opt")) return n;
      }
      return null;
    }
    function renderTimeList(node, filter = false) {
      const st = timePickers.get(node);
      if (!st?.list) return;
      const q = filter ? String(node.value ?? "").trim().toLowerCase() : "";
      clear(st.list);
      st.rendered = st.options.filter((o) => !q || o.value.includes(q) || String(o.note ?? "").toLowerCase().includes(q));
      const matchAt = st.rendered.findIndex((o) => o.value === normalizeTimeText(node.value));
      st.active = matchAt >= 0 ? matchAt : st.rendered.length ? 0 : -1;
      st.rendered.forEach((o, i) => {
        const kids = [el("span", { class: "ntcal-time-opt-value", text: o.value })];
        if (o.note) kids.push(el("span", { class: "ntcal-time-opt-note", text: o.note }));
        st.list.append(el("li", {
          class: "ntcal-time-opt",
          id: `${idOf(st.list)}-o${i}`,
          role: "option",
          "aria-selected": "false",
          dataset: { value: o.value }
        }, kids));
      });
      if (!st.rendered.length) {
        st.list.append(el("li", { class: "ntcal-time-empty", "aria-hidden": "true", text: "No matching time" }));
      }
      syncTimeActive(node);
    }
    function syncTimeActive(node) {
      const st = timePickers.get(node);
      if (!st?.list) return;
      const items = [...st.list.children].filter((n) => n.nodeType === 1 && n.classList.contains("ntcal-time-opt"));
      items.forEach((n, i) => {
        const on = i === st.active;
        n.classList.toggle("is-active", on);
        n.setAttribute("aria-selected", on ? "true" : "false");
      });
      const active = items[st.active];
      if (active) {
        node.setAttribute("aria-activedescendant", idOf(active));
        scrollActiveIntoView(st.list, active);
      } else if (typeof node.removeAttribute === "function") {
        node.removeAttribute("aria-activedescendant");
      }
    }
    function scrollActiveIntoView(list, active) {
      if (typeof list.scrollTop !== "number" || typeof active.offsetTop !== "number" || typeof active.offsetHeight !== "number") return;
      const viewTop = list.scrollTop;
      const viewH = typeof list.clientHeight === "number" ? list.clientHeight : 0;
      if (!viewH) return;
      const rowTop = active.offsetTop;
      const rowBottom = rowTop + active.offsetHeight;
      if (rowTop < viewTop) list.scrollTop = rowTop;
      else if (rowBottom > viewTop + viewH) list.scrollTop = rowBottom - viewH;
    }
    function openTimeList(node) {
      if (node.disabled || openTimeInput === node) return;
      if (openTimeInput) closeTimeList(openTimeInput);
      const st = timePickers.get(node);
      if (!st) return;
      st.revert = normalizeTimeText(node.value);
      st.options = buildTimeOptions(st);
      if (!st.list) st.list = buildTimeList(st);
      if (st.typing && typeof node.setAttribute === "function") {
        st.typing = false;
        node.setAttribute("inputmode", "none");
      }
      st.wrap.hidden = false;
      node.setAttribute("aria-expanded", "true");
      node.setAttribute("aria-controls", idOf(st.list));
      renderTimeList(node);
      positionTimeList(node);
      syncTimeActive(node);
      openTimeInput = node;
      wireTimeDismiss(node, st);
      replanAfterSheetIn(node);
    }
    function replanAfterSheetIn(node) {
      const host = typeof node.closest === "function" ? node.closest(".ntcal-sheet") : null;
      if (!host || typeof host.addEventListener !== "function" || typeof host.removeEventListener !== "function") return;
      const once = () => {
        host.removeEventListener("animationend", once);
        if (openTimeInput === node) positionTimeList(node);
      };
      host.addEventListener("animationend", once);
    }
    function closeTimeList(node) {
      const st = timePickers.get(node);
      if (!st) return;
      if (st.wrap) st.wrap.hidden = true;
      node.setAttribute("aria-expanded", "false");
      if (typeof node.removeAttribute === "function") node.removeAttribute("aria-activedescendant");
      unwireTimeDismiss(st);
      if (openTimeInput === node) openTimeInput = null;
    }
    const TIME_LIST_MAX_HEIGHT = 116;
    function positionTimeList(node) {
      const st = timePickers.get(node);
      const wrap = st?.wrap;
      const list = st?.list;
      if (!wrap || !list || typeof node.getBoundingClientRect !== "function") return;
      const r = node.getBoundingClientRect();
      const vw = typeof window !== "undefined" && window.innerWidth || 1024;
      const vh = typeof window !== "undefined" && window.innerHeight || 768;
      const maxW = Math.max(200, vw - 16);
      let natural = 0;
      if (typeof wrap.offsetWidth === "number" && wrap.style && typeof wrap.style === "object") {
        const prev = { width: wrap.style.width, left: wrap.style.left };
        wrap.style.left = "8px";
        wrap.style.width = "auto";
        natural = wrap.offsetWidth || 0;
        wrap.style.width = prev.width;
        wrap.style.left = prev.left;
      }
      const width = Math.min(Math.max(Math.round(r.width), natural, 200), maxW);
      wrap.style.width = `${width}px`;
      list.style.maxHeight = `${Math.max(0, Math.min(TIME_LIST_MAX_HEIGHT, vh - 24))}px`;
      const wr = typeof wrap.getBoundingClientRect === "function" ? wrap.getBoundingClientRect() : null;
      const h = wr && wr.height ? Math.round(wr.height) : 0;
      let top = Math.round(r.bottom) + 4;
      if (h && top + h > vh - 8) {
        const above = Math.round(r.top) - 4 - h;
        top = above >= 8 ? above : Math.max(8, vh - 8 - h);
      }
      wrap.style.top = `${Math.max(8, top)}px`;
      wrap.style.left = `${Math.min(Math.max(8, Math.round(r.left)), Math.max(8, vw - width - 8))}px`;
    }
    function wireTimeDismiss(node, st) {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
      st.outside = (event) => {
        if (event.target === node || st.wrap && isInside(event.target, st.wrap)) return;
        closeTimeList(node);
      };
      document.addEventListener("pointerdown", st.outside, true);
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        st.scrolled = () => {
          positionTimeList(node);
        };
        window.addEventListener("scroll", st.scrolled, true);
      }
    }
    function unwireTimeDismiss(st) {
      if (st.outside && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", st.outside, true);
      }
      if (st.scrolled && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("scroll", st.scrolled, true);
      }
      st.outside = null;
      st.scrolled = null;
    }
    function chooseTimeOption(node, value) {
      node.value = value;
      closeTimeList(node);
      if (typeof Event === "function") node.dispatchEvent(new Event("change", { bubbles: true }));
      else node.dispatchEvent({ type: "change", bubbles: true });
      if (typeof node.focus === "function") node.focus();
    }
    function onTimeKeyDown(node, event) {
      const st = timePickers.get(node);
      if (!st || node.disabled) return;
      const open = openTimeInput === node;
      const key = event.key;
      if (key === "Escape") {
        if (!open) return;
        node.value = st.revert;
        closeTimeList(node);
        consumeTimeKey(event);
        return;
      }
      if (key === "Enter") {
        if (!open) {
          normalizeTimeValue(node);
          return;
        }
        const opt = st.rendered[st.active];
        if (opt) chooseTimeOption(node, opt.value);
        else closeTimeList(node);
        consumeTimeKey(event);
        return;
      }
      if (key === "Tab") {
        if (open) closeTimeList(node);
        return;
      }
      if (key === "ArrowDown" || key === "ArrowUp") {
        if (!open) {
          if (typeof event.preventDefault === "function") event.preventDefault();
          openTimeList(node);
          return;
        }
        const n = st.rendered.length;
        if (!n) return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        st.active = key === "ArrowDown" ? (st.active + 1) % n : (st.active - 1 + n) % n;
        syncTimeActive(node);
        return;
      }
      if ((key === "Home" || key === "End") && open && st.rendered.length) {
        if (typeof event.preventDefault === "function") event.preventDefault();
        st.active = key === "Home" ? 0 : st.rendered.length - 1;
        syncTimeActive(node);
      }
    }
    function consumeTimeKey(event) {
      event.__ntcalTimeKey = true;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
    }
    function resetTimePickers() {
      if (openTimeInput) closeTimeList(openTimeInput);
      timePickers.clear();
    }
    function refreshTimeVisibility() {
      if (!fields?.allDay) return;
      const on = fields.allDay.checked === true;
      for (const input of [fields.startTime, fields.endTime]) {
        if (!input) continue;
        if (on && openTimeInput === input) closeTimeList(input);
        input.parentNode.hidden = on;
        input.disabled = on;
        if (on) input.setAttribute("disabled", "");
        else if (typeof input.removeAttribute === "function") input.removeAttribute("disabled");
      }
      refreshDstNote();
      refreshDurationNote();
      if (fields.zoneRow) fields.zoneRow.hidden = on;
      refreshZoneHelper();
    }
    function combineStart() {
      const date = fields.startDate?.value ?? "";
      if (!isValidCivilDate(date)) return null;
      if (fields.allDay?.checked === true) return date;
      const time2 = fields.startTime?.value ?? "";
      return time2 ? `${date}T${time2}` : date;
    }
    function combineEnd() {
      const date = fields.endDate?.value ?? "";
      if (!isValidCivilDate(date)) return null;
      if (fields.allDay?.checked === true) return date;
      const time2 = fields.endTime?.value ?? "";
      return time2 ? `${date}T${time2}` : date;
    }
    function preserveDuration() {
      const next = combineStart();
      const prev = lastStart;
      lastStart = next;
      if (fields.allDay?.checked === true) {
        if (!next || !prev) return;
        const delta2 = dayOrdinal(next.slice(0, 10)) - dayOrdinal(prev.slice(0, 10));
        if (delta2 !== 0 && isValidCivilDate(fields.endDate?.value ?? "")) {
          fields.endDate.value = addDays(fields.endDate.value, delta2);
        }
        return;
      }
      if (!next || !next.includes("T") || !prev || !prev.includes("T") || next === prev) return;
      const delta = minutesBetween(prev, next);
      if (delta === 0) return;
      const endTime = fields.endTime?.value ?? "";
      if (!isValidCivilDate(fields.endDate?.value ?? "") || !isValidTime(endTime)) return;
      const shifted = shiftCivil(`${fields.endDate.value}T${endTime}`, delta);
      fields.endDate.value = shifted.slice(0, 10);
      fields.endTime.value = shifted.slice(11, 16);
    }
    function onScheduleStartChange() {
      preserveDuration();
      refreshDurationNote();
    }
    function currentZone() {
      return draftZone ?? state?.draft?.zone ?? null;
    }
    function displayZone() {
      return state?.displayZone ?? state?.settings?.timezone ?? null;
    }
    function refreshZoneHelper() {
      const helper = fields?.zoneHelper;
      if (!helper) return;
      const zone = currentZone();
      const shown = displayZone();
      const hide = () => {
        helper.hidden = true;
        helper.textContent = "";
      };
      if (!zone || !shown || zone === shown) return hide();
      try {
        if (currentKind() === "task") {
          const date = fields.dueDate?.value ?? "";
          const time2 = fields.dueTime?.value ?? "";
          if (!isValidCivilDate(date) || !isValidTime(time2)) return hide();
          const { epochMs } = civilToInstant(date, time2, zone);
          const civ = utcToCivil(epochMs, shown);
          helper.textContent = `Shows as ${dateWithWeekday(civ.slice(0, 10))} \xB7 ${time(civ.slice(11, 16))} in ${shown}`;
          helper.hidden = false;
          return;
        }
        if (fields.allDay?.checked === true) return hide();
        const start = combineStart();
        const end = combineEnd();
        if (!start?.includes("T") || !end?.includes("T")) return hide();
        const { startMs, endMs } = civilSpanToInstants(start, end, zone);
        const a = utcToCivil(startMs, shown);
        const b = utcToCivil(endMs, shown);
        helper.textContent = `Shows as ${dateWithWeekday(a.slice(0, 10))} \xB7 ${time(a.slice(11, 16))} \u2013 ${time(b.slice(11, 16))} in ${shown}`;
        helper.hidden = false;
      } catch {
        hide();
      }
    }
    function refreshZoneRow() {
      if (!fields?.zoneLink) return;
      clear(fields.zoneLink);
      fields.zoneLink.append(
        el("span", { class: "ntcal-sheet-zone-name", text: currentZone() || "Choose a time zone\u2026" })
      );
      refreshZoneHelper();
    }
    function buildZoneRow() {
      const linkId = scopedId("ntcal-sheet-zone-link");
      const labelId = `${linkId}-label`;
      fields.zoneLink = el("button", {
        type: "button",
        class: "ntcal-btn ntcal-sheet-zone-link",
        id: linkId,
        "aria-labelledby": labelId,
        onClick: openZonePage
      });
      fields.zoneHelper = el("p", { class: "ntcal-sheet-zone-helper", role: "status" });
      fields.zoneHelper.hidden = true;
      fields.zoneRow = el("div", { class: "ntcal-field ntcal-sheet-zone-field" }, [
        el("span", { class: "ntcal-field-label", id: labelId, text: "Time zone" }),
        fields.zoneLink,
        fields.zoneHelper
      ]);
      refreshZoneRow();
      return fields.zoneRow;
    }
    function buildZoneSection() {
      const chooser = buildZoneChooser({
        current: currentZone(),
        idPrefix: scopedId("ntcal-sheet-zone"),
        searchLabel: "Search time zones",
        // Picking IS the decision on the item page (unlike the calendar-zone sheet, whose Save
        // commits): the wall clock never moves — only the zone the civil times are read in.
        onPick: (zone) => {
          draftZone = zone;
          refreshZoneRow();
          closeZonePage();
        }
      });
      fields.zoneChooser = chooser;
      fields.zoneSection = el("div", { class: "ntcal-sheet-zonepage" }, [
        el("h4", { class: "ntcal-sheet-heading", text: "Time zone" }),
        el("p", { class: "ntcal-sheet-zone-hint", text: "The item keeps its wall clock; its times are read in the zone you pick." }),
        chooser.root,
        el("div", { class: "ntcal-sheet-subactions" }, [
          el("button", { type: "button", class: "ntcal-btn", text: "Back", onClick: closeZonePage })
        ])
      ]);
      fields.zoneSection.hidden = true;
      return fields.zoneSection;
    }
    function openZonePage() {
      if (!state || state.readOnly || !fields.zoneSection) return;
      fields.zoneChooser.setValue(currentZone());
      fields.zoneChooser.search.value = "";
      fields.zoneChooser.render();
      showPage("zone");
      fields.zoneChooser.focus();
    }
    function closeZonePage() {
      if (!state) return;
      showPage("item");
      if (fields.zoneLink && !fields.zoneLink.disabled) focusNode(fields.zoneLink);
    }
    function refreshDurationNote() {
      const note = fields?.durationNote;
      if (!note) return;
      const zone = currentZone() ?? state?.settings?.timezone ?? "";
      const suffix = zone ? ` \xB7 ${zone}` : "";
      const hide = () => {
        note.hidden = true;
        note.textContent = "";
      };
      if (fields.allDay?.checked === true) {
        const start2 = fields.startDate?.value ?? "";
        const end2 = fields.endDate?.value ?? "";
        if (!isValidCivilDate(start2) || !isValidCivilDate(end2)) return hide();
        const days = dayOrdinal(end2) - dayOrdinal(start2) + 1;
        note.textContent = days > 1 ? `${days} days${suffix}` : `All day${suffix}`;
        note.hidden = false;
        return;
      }
      const start = combineStart();
      const end = combineEnd();
      if (!start || !end || !start.includes("T") || !end.includes("T")) return hide();
      const minutes = minutesBetween(start, end);
      if (minutes < 0) return hide();
      note.textContent = `${duration(minutes)}${suffix}`;
      note.hidden = false;
    }
    function refreshDstNote() {
      const note = fields?.dstNote;
      if (!note) return;
      const msg = dstNoteForForm();
      if (msg) {
        note.hidden = false;
        if (note.textContent !== msg) note.textContent = msg;
      } else if (!note.hidden || note.textContent !== "") {
        note.textContent = "";
        note.hidden = true;
      }
    }
    function dstNoteForForm() {
      if (state.mode !== "edit") return null;
      const zone = currentZone() ?? state.settings?.timezone;
      if (!zone) return null;
      if (currentKind() === "task") {
        const date2 = fields.dueDate?.value ?? "";
        const time3 = fields.dueTime?.value ?? "";
        return time3 && isValidCivilDate(date2) ? dstNotice(zone, date2, time3) : null;
      }
      if (fields.allDay?.checked === true) return null;
      const date = fields.startDate?.value ?? "";
      const time2 = fields.startTime?.value ?? "";
      return time2 && isValidCivilDate(date) ? dstNotice(zone, date, time2) : null;
    }
    function dstNotice(zone, date, time2) {
      let conv;
      try {
        conv = civilToInstant(date, time2, zone);
      } catch {
        return null;
      }
      if (conv.disambiguation === "gap" || conv.disambiguation === "unreachable") {
        const resolved = instantToCivil(conv.epochMs, zone);
        const delta = minutesBetween(`${date}T${time2}`, `${resolved.date}T${resolved.time}`);
        return `Shifted forward ${duration(delta)} \u2014 this hour does not exist that day.`;
      }
      if (conv.disambiguation === "fold") {
        return `${time(time2, state.locale)} occurs twice that day; showing the first.`;
      }
      return null;
    }
    function categoryList() {
      return manageCats ?? state?.categories ?? [];
    }
    function refreshCategoryOptions() {
      const select = fields?.category;
      if (!select || !state) return;
      const options = [
        { value: "", label: "No category" },
        ...categoryList().map((c) => ({ value: c.id, label: c.name }))
      ];
      if (!state.readOnly) {
        options.push(pendingNewCategory ? { value: NEW_CATEGORY, label: `${pendingNewCategory.name || "New category"} (new)` } : { value: NEW_CATEGORY, label: "New category\u2026" });
        options.push({ value: MANAGE_CATEGORIES, label: "Manage categories\u2026" });
      }
      clear(select);
      for (const o of options) select.appendChild(el("option", { value: o.value, text: o.label }));
      const wanted = pendingNewCategory ? NEW_CATEGORY : categorySelection;
      if (options.some((o) => o.value === wanted)) select.value = wanted;
      else {
        select.value = "";
        categorySelection = "";
      }
    }
    function onCategoryChange() {
      if (!state) return;
      const value = fields.category.value;
      if (value === NEW_CATEGORY || value === MANAGE_CATEGORIES) {
        fields.category.value = categorySelection || "";
        if (value === NEW_CATEGORY) openNewCategoryPage();
        else openManagePage();
        return;
      }
      pendingNewCategory = null;
      categorySelection = value;
      refreshCategoryOptions();
      refreshCategoryTint();
    }
    function refreshCategoryTint() {
      const select = fields?.category;
      if (!select) return;
      const cat = categoryList().find((c) => c.id === categorySelection);
      const color = cat?.color ?? "";
      if (color) select.setAttribute("data-color", color);
      else if (typeof select.removeAttribute === "function") select.removeAttribute("data-color");
    }
    function buildNewCategorySection() {
      fields.newName = textInput2(pendingNewCategory?.name ?? "", {
        class: "ntcal-input",
        "aria-label": "New category name",
        autocomplete: "off"
      });
      fields.newColor = buildSwatches(COLOR_OPTIONS, pendingNewCategory?.color ?? "", "ntcal-sheet-newcatcolor");
      fields.newcatSection = el("div", { class: "ntcal-sheet-newcat" }, [
        el("h4", { class: "ntcal-sheet-subhead", text: "New category" }),
        field("Name", fields.newName, "ntcal-sheet-newcat-name"),
        swatchField("Color", fields.newColor, "ntcal-sheet-newcatcolor"),
        el("div", { class: "ntcal-sheet-subactions" }, [
          el("button", { type: "button", class: "ntcal-btn ntcal-btn--primary ntcal-sheet-newcat-add", text: "Add category", onClick: confirmNewCategory }),
          el("button", { type: "button", class: "ntcal-btn", text: "Back", onClick: cancelNewCategoryPage })
        ])
      ]);
      return fields.newcatSection;
    }
    function buildManageSection() {
      fields.manageList = el("ul", { class: "ntcal-sheet-catlist", "aria-label": "Categories" });
      fields.name = textInput2("", { class: "ntcal-input", "aria-label": "Category name" });
      fields.manageColor = buildSwatches(COLOR_OPTIONS, "", "ntcal-sheet-managecolor");
      fields.catEditPanel = el("div", { class: "ntcal-sheet-catedit" }, [
        field("Name", fields.name, "ntcal-sheet-manage-name"),
        swatchField("Color", fields.manageColor, "ntcal-sheet-managecolor"),
        el("div", { class: "ntcal-sheet-subactions" }, [
          el("button", { type: "button", class: "ntcal-btn ntcal-btn--primary ntcal-sheet-manage-save", text: "Save category", onClick: saveManagedCategory }),
          el("button", { type: "button", class: "ntcal-btn", text: "Back", onClick: cancelManageEdit })
        ])
      ]);
      fields.manageAddRow = el("div", { class: "ntcal-sheet-subactions ntcal-sheet-manage-addrow" }, [
        el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-manage-add",
          onClick: openManageAdd
        }, [
          // The + is decoration only (aria-hidden): the accessible name stays the button's text.
          el("span", { class: "ntcal-sheet-manage-add-icon", "aria-hidden": "true", text: "+" }),
          "New category\u2026"
        ])
      ]);
      fields.manageDone = el("button", {
        type: "button",
        class: "ntcal-btn ntcal-sheet-manage-done",
        text: "Done",
        "aria-label": "Done \u2014 close manage categories",
        onClick: closeManagePage
      });
      fields.manageActions = el("div", { class: "ntcal-sheet-manage-actions" }, [fields.manageDone]);
      fields.manageSection = el("div", { class: "ntcal-sheet-manage" }, [
        el("h4", { class: "ntcal-sheet-subhead", text: "Manage categories" }),
        fields.manageList,
        fields.manageAddRow,
        fields.catEditPanel,
        fields.manageActions
      ]);
      return fields.manageSection;
    }
    function renderManageList() {
      const list = fields?.manageList;
      if (!list) return;
      clear(list);
      for (const c of categoryList()) {
        const row = el("li", { class: "ntcal-sheet-catrow", dataset: { catId: c.id } });
        if (confirmingCat === c.id) {
          const affected = handlers.categoryUsage?.(c.id) ?? 0;
          const note = affected === 0 ? "No items use this category." : affected === 1 ? "1 item will have no category." : `${affected} items will have no category.`;
          row.append(
            el("span", { class: "ntcal-sheet-catname", text: `Delete "${c.name}"? ${note}` }),
            el("button", { type: "button", class: "ntcal-btn ntcal-sheet-cat-confirm", text: "Confirm delete", onClick: () => deleteManagedCategory(c.id) }),
            el("button", { type: "button", class: "ntcal-btn ntcal-sheet-cat-keep", text: "Keep", onClick: () => {
              confirmingCat = null;
              renderManageList();
              focusNode(fields.manageDone);
            } })
          );
        } else {
          const colorKey = PALETTE.some((p) => p.key === c.color) ? c.color : null;
          row.append(
            el("span", {
              class: "ntcal-sheet-catdot",
              "aria-hidden": "true",
              ...colorKey ? { dataset: { color: colorKey } } : {}
            }),
            el("span", { class: "ntcal-sheet-catname" }, [
              c.name,
              el("span", { class: "ntcal-sheet-vh", text: colorKey ? ` (${colorKey})` : "" })
            ]),
            el("button", { type: "button", class: "ntcal-btn ntcal-sheet-cat-rename", text: "Rename", onClick: () => openManageEdit(c.id) }),
            el("button", { type: "button", class: "ntcal-btn ntcal-sheet-cat-delete", text: "Delete", onClick: () => {
              confirmingCat = c.id;
              renderManageList();
              focusNode(descendants(list).find((n) => n.classList.contains("ntcal-sheet-cat-confirm")) ?? null);
            } })
          );
        }
        list.appendChild(row);
      }
    }
    function showPage(next) {
      page = next;
      if (!fields) return;
      fields.itemWrap.hidden = next !== "item";
      if (fields.newcatSection) fields.newcatSection.hidden = next !== "newcat";
      if (fields.manageSection) fields.manageSection.hidden = next !== "manage" && next !== "catedit";
      if (fields.manageList) fields.manageList.hidden = next !== "manage";
      if (fields.manageAddRow) fields.manageAddRow.hidden = next === "catedit";
      if (fields.catEditPanel) fields.catEditPanel.hidden = next !== "catedit";
      if (fields.zoneSection) fields.zoneSection.hidden = next !== "zone";
      refreshCategoryOptions();
      refreshFooter();
    }
    function openNewCategoryPage() {
      if (!state || state.readOnly) return;
      fields.newName.value = pendingNewCategory?.name ?? "";
      setSwatchValue(fields.newColor, pendingNewCategory?.color ?? "");
      showPage("newcat");
      focusNode(fields.newName);
    }
    function confirmNewCategory() {
      if (!state || state.readOnly) return;
      pendingNewCategory = { name: fields.newName.value.trim(), color: swatchValue(fields.newColor) || null };
      showPage("item");
      focusNode(fields.category);
    }
    function cancelNewCategoryPage() {
      if (!state || state.readOnly) return;
      showPage("item");
      focusNode(fields.category);
    }
    function openManagePage() {
      if (!state || state.readOnly) return;
      if (!manageCats) manageCats = (state.categories ?? []).map((c) => ({ ...c }));
      editingCat = null;
      managingAdd = false;
      confirmingCat = null;
      renderManageList();
      showPage("manage");
      focusNode(descendants(fields.manageSection).find((n) => n.tagName === "BUTTON" && n !== fields.manageDone) ?? fields.manageDone);
    }
    function closeManagePage() {
      if (!state || state.readOnly) return;
      editingCat = null;
      managingAdd = false;
      confirmingCat = null;
      showPage("item");
      focusNode(fields.category);
    }
    function openManageEdit(id) {
      if (!state || state.readOnly) return;
      const cat = categoryList().find((c) => c.id === id);
      if (!cat) return;
      editingCat = id;
      managingAdd = false;
      confirmingCat = null;
      renderManageList();
      fields.name.value = cat.name;
      setSwatchValue(fields.manageColor, cat.color ?? "");
      showPage("catedit");
      focusNode(fields.name);
    }
    function openManageAdd() {
      if (!state || state.readOnly) return;
      managingAdd = true;
      editingCat = null;
      confirmingCat = null;
      renderManageList();
      fields.name.value = "";
      setSwatchValue(fields.manageColor, "");
      showPage("catedit");
      focusNode(fields.name);
    }
    function cancelManageEdit() {
      if (!state || state.readOnly) return;
      editingCat = null;
      managingAdd = false;
      showPage("manage");
      focusNode(fields.manageDone);
    }
    function saveManagedCategory() {
      if (!state || state.readOnly || !editingCat && !managingAdd) return;
      const draft = { id: editingCat ?? null, name: fields.name.value.trim(), color: swatchValue(fields.manageColor) || null };
      const result = handlers.onSave ? handlers.onSave(draft, { mode: "category", draft }) : { ok: true };
      if (result && result.ok === false) {
        state.errors = result.errors ?? [];
        state.warnings = [];
        refreshErrors();
        focusField("name");
        return;
      }
      state.errors = [];
      state.warnings = [];
      refreshErrors();
      const cat = editingCat ? categoryList().find((c) => c.id === editingCat) : null;
      if (cat) {
        cat.name = draft.name;
        cat.color = draft.color;
      } else if (managingAdd && result && result.category) {
        manageCats = [...categoryList(), { ...result.category }];
      }
      managingAdd = false;
      editingCat = null;
      renderManageList();
      showPage("manage");
      focusNode(fields.manageDone);
    }
    function deleteManagedCategory(id) {
      if (!state || state.readOnly) return;
      const result = handlers.onDelete ? handlers.onDelete({ mode: "category", draft: { id } }, "series") : { ok: true };
      if (result && result.ok === false) {
        state.errors = result.errors ?? [];
        refreshErrors();
        confirmingCat = null;
        renderManageList();
        focusNode(fields.manageDone);
        return;
      }
      manageCats = categoryList().filter((c) => c.id !== id);
      if (categorySelection === id) categorySelection = "";
      confirmingCat = null;
      renderManageList();
      refreshCategoryOptions();
      focusNode(fields.manageDone);
    }
    function readRecurrence() {
      return fields.repeat ? fields.repeat.read() : null;
    }
    function readDraft() {
      const draft = { ...state.draft };
      if (state.mode === "category") {
        draft.name = fields.name.value.trim();
        draft.color = swatchValue(fields.color) || null;
        return draft;
      }
      if (state.mode === "zone") {
        return { zone: currentZone() ?? null };
      }
      draft.title = fields.title.value;
      draft.description = fields.description.value;
      const loc = fields.location ? fields.location.value.trim() : "";
      if (loc || state.draft?.location) draft.location = loc;
      else delete draft.location;
      const urlVal = fields.url ? fields.url.value.trim() : "";
      if (urlVal || state.draft?.url) draft.url = urlVal;
      else delete draft.url;
      if (fields.status) {
        const st = fields.status.value;
        if (st || state.draft?.status) draft.status = st;
        else delete draft.status;
      }
      if (fields.transp) {
        const tr = fields.transp.value;
        if (tr || state.draft?.transp) draft.transp = tr;
        else delete draft.transp;
      }
      if (fields.readReminders) {
        const rems = fields.readReminders();
        if (rems.length > 0 || Array.isArray(state.draft?.reminders) && state.draft.reminders.length > 0) {
          draft.reminders = rems;
        } else {
          delete draft.reminders;
        }
      }
      const catValue = fields.category.value;
      if (catValue === NEW_CATEGORY && pendingNewCategory) {
        draft.newCategory = { ...pendingNewCategory };
        draft.categoryId = null;
      } else {
        delete draft.newCategory;
        draft.categoryId = catValue === MANAGE_CATEGORIES ? categorySelection || null : catValue || null;
      }
      draft.color = swatchValue(fields.color) || null;
      const zone = currentZone();
      if (zone) draft.zone = zone;
      if (draft.kind === "task") {
        draft.dueDate = fields.dueDate.value.trim().slice(0, 10);
        draft.dueTime = fields.dueTime.value.trim().slice(0, 5) || null;
        if (fields.done && !fields.doneRow?.hidden) draft.done = fields.done.checked;
      } else {
        draft.allDay = fields.allDay.checked;
        const sd = fields.startDate.value.trim().slice(0, 10);
        const ed = fields.endDate.value.trim().slice(0, 10);
        draft.start = draft.allDay ? sd : `${sd}T${fields.startTime.value.trim().slice(0, 5)}`;
        draft.end = draft.allDay ? ed : `${ed}T${fields.endTime.value.trim().slice(0, 5)}`;
      }
      draft.recurrence = readRecurrence();
      const rdates = fields.repeat?.readRdates?.() ?? [];
      if (rdates.length > 0 || Array.isArray(state.draft?.rdates) && state.draft.rdates.length > 0) {
        draft.rdates = rdates;
      } else {
        delete draft.rdates;
      }
      return draft;
    }
    function snapshot() {
      try {
        return JSON.stringify(normalizeDraft(readDraft()));
      } catch {
        return "";
      }
    }
    function isDirty() {
      if (!state || state.readOnly) return false;
      return snapshot() !== baseline;
    }
    function refreshFooter() {
      const footer = footerEl;
      if (!footer) return;
      const hadFocus = activeElement();
      const focusWasHere = Boolean(hadFocus && hadFocus.nodeType === 1) && (isInside(hadFocus, footer) || Boolean(deleteSlot && isInside(hadFocus, deleteSlot)));
      buildFooter();
      if (focusWasHere && !isInside(hadFocus, footer)) {
        const btns = descendants(footer).filter((n) => n.tagName === "BUTTON");
        const primary = btns.find((n) => n.classList.contains("ntcal-sheet-save")) ?? keepButton ?? btns.find((n) => n.classList.contains("ntcal-sheet-cancel"));
        focusNode(primary ?? focusables()[0] ?? null);
      }
    }
    function buildFooter() {
      const footer = footerEl;
      keepButton = null;
      clear(footer);
      if (deleteSlot) {
        deleteSlot.hidden = !layoutCompact || prompt !== null || Boolean(state.readOnly) || page !== "item" || !state.draft.id;
        clear(deleteSlot);
      }
      if (prompt === "discard") {
        keepButton = el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-keep",
          text: "Keep editing",
          onClick: () => {
            prompt = null;
            refreshFooter();
            focusFirst();
          }
        });
        footer.append(
          el("span", { class: "ntcal-sheet-prompt", text: "Discard changes?" }),
          el("button", { type: "button", class: "ntcal-btn ntcal-sheet-discard", text: "Discard", onClick: closeNow }),
          keepButton
        );
        return;
      }
      if (prompt === "delete") {
        keepButton = el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-keep",
          text: "Keep",
          onClick: () => {
            prompt = null;
            refreshFooter();
          }
        });
        const scope = effectiveScope();
        const confirmText = state.mode === "category" ? "Confirm delete?" : scope === "occurrence" ? "Confirm delete this occurrence?" : state.draft?.recurrence || state.draft?.rdates?.length > 0 ? "Confirm delete all occurrences?" : "Confirm delete?";
        footer.append(
          el("span", { class: "ntcal-sheet-prompt", text: confirmText }),
          el("button", { type: "button", class: "ntcal-btn ntcal-sheet-delete-confirm", text: "Confirm delete", onClick: doDelete }),
          keepButton
        );
        return;
      }
      const readOnly = Boolean(state.readOnly);
      if (!readOnly && page === "item" && state.draft.id) {
        const scope = effectiveScope();
        const label = state.mode === "category" ? "Delete category" : scope === "occurrence" ? "Delete this occurrence" : state.draft.recurrence || state.draft.rdates?.length > 0 ? "Delete every occurrence" : "Delete";
        const deleteBtn = el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-delete",
          text: label,
          onClick: () => {
            prompt = "delete";
            refreshFooter();
          }
        });
        if (layoutCompact && deleteSlot) deleteSlot.append(deleteBtn);
        else footer.append(deleteBtn);
      }
      if (state.overridden && !readOnly && page === "item") {
        footer.append(el("button", {
          type: "button",
          class: "ntcal-btn ntcal-sheet-revert",
          text: "Revert this occurrence",
          onClick: doRevert
        }));
      }
      footer.append(el("button", {
        type: "button",
        class: "ntcal-btn ntcal-sheet-cancel",
        text: readOnly ? "Close" : "Cancel",
        onClick: requestClose
      }));
      if (!readOnly && page === "item") {
        footer.append(el("button", {
          type: "button",
          class: "ntcal-btn ntcal-btn--primary ntcal-sheet-save",
          text: "Save",
          onClick: save
        }));
      }
    }
    function refreshErrors() {
      const box = errorsEl;
      if (!box) return;
      clear(box);
      for (const e of state.errors ?? []) {
        const node = el("p", { class: "ntcal-error", text: e.message, dataset: { field: e.field ?? "" } });
        box.append(node);
        if (e.suggest) {
          const label = e.suggest.label ?? "Use the suggested time";
          box.append(el("button", {
            type: "button",
            class: "ntcal-btn ntcal-sheet-suggest",
            text: label,
            onClick: () => acceptSuggestion(e)
          }));
        }
      }
      for (const w of state.warnings ?? []) {
        box.append(el("p", { class: "ntcal-warning", text: w.message, dataset: { field: w.field ?? "" } }));
        if (w.suggest) {
          box.append(el("button", {
            type: "button",
            class: "ntcal-btn ntcal-sheet-suggest",
            text: w.suggest.label ?? "Use the suggested time",
            onClick: () => acceptSuggestion(w)
          }));
        }
      }
      refreshInvalid();
    }
    function refreshInvalid() {
      if (!dialog) return;
      const bad = /* @__PURE__ */ new Set();
      for (const e of state?.errors ?? []) {
        for (const node of inputsFor(e.field)) bad.add(node);
      }
      const walk2 = (node) => {
        for (const child of node.children ?? []) {
          if (child.nodeType !== 1) continue;
          if (child.tagName === "INPUT" || child.tagName === "SELECT" || child.tagName === "TEXTAREA") {
            if (bad.has(child)) child.setAttribute("aria-invalid", "true");
            else if (child.getAttribute("aria-invalid") === "true") child.setAttribute("aria-invalid", "false");
          }
          walk2(child);
        }
      };
      walk2(dialog);
    }
    function inputsFor(name) {
      if (!fields || !name) return [];
      const repeatInputs = fields.repeat?.inputsFor(name);
      if (repeatInputs) return repeatInputs;
      const keys = FIELD_INPUTS[name] ?? [name];
      return keys.map((key) => fields[key]).filter((node) => node && node.nodeType === 1 && NATIVE_CONTROLS.has(node.tagName));
    }
    function revealQuickDetails(node) {
      if (quickWrap && quickWrap.hidden && isInside(node, quickWrap)) {
        quickExpanded = true;
        quickWrap.hidden = false;
        quickToggle?.setAttribute("aria-expanded", "true");
        if (quickToggle) quickToggle.textContent = "Fewer details";
      }
    }
    function focusField(name) {
      const candidates = inputsFor(name);
      for (const node of candidates) revealQuickDetails(node);
      const target = candidates.find(focusable);
      if (target) focusNode(target);
      return Boolean(target);
    }
    function applySuggestion({ field: name, value, also }) {
      for (const extra of Array.isArray(also) ? also : []) applySuggestion(extra);
      const text = String(value ?? "").trim();
      if (name === "start" || name === "end") {
        const [date, time2 = ""] = text.split("T");
        if (fields[`${name}Date`]) fields[`${name}Date`].value = date;
        const timeInput = fields[`${name}Time`];
        if (timeInput && time2 && !fields.allDay?.checked) timeInput.value = time2.slice(0, 5);
        return;
      }
      const [input] = inputsFor(name);
      if (input) input.value = text;
    }
    function acceptSuggestion(item) {
      if (!state || state.readOnly) return;
      applySuggestion(item.suggest);
      state.errors = (state.errors ?? []).filter((x) => x !== item);
      state.warnings = (state.warnings ?? []).filter((x) => x !== item);
      refreshErrors();
      focusField(item.suggest.field);
      save();
    }
    function effectiveScope() {
      if (!fields?.scopeRow || fields.scopeRow.hidden) return "series";
      return state.scope ?? "series";
    }
    function changedFields(draft) {
      let before = {};
      try {
        before = JSON.parse(baseline || "{}") ?? {};
      } catch {
        before = {};
      }
      const now = normalizeDraft(draft);
      const keys = /* @__PURE__ */ new Set([...Object.keys(before), ...Object.keys(now)]);
      const changed = [];
      for (const key of keys) {
        if (JSON.stringify(before[key] ?? null) !== JSON.stringify(now[key] ?? null)) changed.push(key);
      }
      return changed;
    }
    function save() {
      if (state.readOnly) return;
      const draft = readDraft();
      const result = handlers.onSave ? handlers.onSave(draft, { ...state, scope: effectiveScope(), changed: changedFields(draft) }) : { ok: true };
      if (result && result.ok) {
        closeNow();
        return;
      }
      state.errors = result?.errors ?? [];
      state.warnings = result?.warnings ?? [];
      if (state.errors.some((e) => e.field === "newCategory")) openNewCategoryPage();
      refreshErrors();
      let placed = false;
      for (const e of state.errors) if (focusField(e.field)) {
        placed = true;
        break;
      }
      if (!placed) focusFirst();
    }
    function doDelete() {
      if (state.readOnly) return;
      const result = handlers.onDelete ? handlers.onDelete(state, effectiveScope()) : { ok: true };
      if (result && result.ok === false) {
        state.errors = result.errors ?? [];
        refreshErrors();
        prompt = null;
        refreshFooter();
        return;
      }
      closeNow();
    }
    function doRevert() {
      if (state.readOnly) return;
      const result = handlers.onRevert ? handlers.onRevert(state) : { ok: true };
      if (result && result.ok === false) {
        state.errors = result.errors ?? [];
        refreshErrors();
        return;
      }
      closeNow();
    }
    function requestClose() {
      if (isDirty()) {
        prompt = "discard";
        refreshFooter();
        focusNode(keepButton);
        return;
      }
      closeNow();
    }
    function lockBackground() {
      if (scrollLock || typeof document === "undefined" || !document.body?.style) return;
      scrollLock = { body: document.body, prev: document.body.style.overflow ?? "" };
      document.body.style.overflow = "hidden";
    }
    function unlockBackground() {
      if (!scrollLock) return;
      if (scrollLock.body.style) scrollLock.body.style.overflow = scrollLock.prev;
      scrollLock = null;
    }
    function closeNow() {
      const hadFocus = state?.returnFocus ?? null;
      const origin = openedFrom;
      unwireKeys();
      resetTimePickers();
      resetSwatchPoppers();
      const restore = !focusSettledOutside();
      unlockBackground();
      clear(mount);
      mount.hidden = true;
      dialog = null;
      titleEl = null;
      bodyEl = null;
      errorsEl = null;
      footerEl = null;
      headerEl = null;
      deleteSlot = null;
      keepButton = null;
      fields = null;
      kindRadios = null;
      openedFrom = null;
      state = null;
      prompt = null;
      handlers.onClose?.();
      if (restore) returnFocusTo(hadFocus, origin);
    }
    function returnFocusTo(target, origin) {
      if (typeof target === "function") target();
      else if (attached(target)) focusNode(target);
      if (focusSettledOutside()) return;
      if (attached(origin)) {
        focusNode(origin);
        return;
      }
      handlers.fallbackFocus?.();
    }
    function focusSettledOutside() {
      const active = activeElement();
      if (!active || active.nodeType !== 1 || isPageRoot(active)) return false;
      return !isInside(active, mount) && attached(active);
    }
    function attached(node) {
      return Boolean(node && node.nodeType === 1 && typeof node.focus === "function" && rootOf(node) === rootOf(mount));
    }
    let keyHandler = null;
    function wireKeys() {
      if (keyHandler) return;
      keyHandler = (event) => {
        if (event.__ntcalSheetKey) return;
        event.__ntcalSheetKey = true;
        onKeyDown(event);
      };
      mount.addEventListener("keydown", keyHandler);
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("keydown", keyHandler);
      }
    }
    function unwireKeys() {
      if (!keyHandler) return;
      mount.removeEventListener("keydown", keyHandler);
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("keydown", keyHandler);
      }
      keyHandler = null;
    }
    function onKeyDown(event) {
      if (event.__ntcalTimeKey) return;
      if (event.__ntcalSwatchKey) return;
      if (event.__ntcalZoneKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (page === "newcat") {
          cancelNewCategoryPage();
          return;
        }
        if (page === "catedit") {
          cancelManageEdit();
          return;
        }
        if (page === "manage") {
          closeManagePage();
          return;
        }
        requestClose();
        return;
      }
      if (event.key === "Enter") {
        if (!dialog || !isInside(event.target, dialog)) return;
        const tag = event.target?.tagName;
        if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "SELECT") return;
        event.preventDefault();
        if (page === "newcat") {
          confirmNewCategory();
          return;
        }
        if (page === "catedit") {
          saveManagedCategory();
          return;
        }
        save();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const next = tabTarget(event.target, Boolean(event.shiftKey));
        if (next) focusNode(next);
      }
    }
    function tabTarget(from, backward) {
      const ring = focusables();
      if (!ring.length) return null;
      const index = ring.indexOf(from);
      const step = (i) => ring[(i + ring.length) % ring.length];
      if (index !== -1) return step(index + (backward ? -1 : 1));
      const order = descendants(dialog);
      const at = order.indexOf(from);
      if (at === -1) return backward ? ring[ring.length - 1] : ring[0];
      let after = ring.findIndex((node) => order.indexOf(node) > at);
      if (after === -1) after = ring.length;
      return backward ? step(after - 1) : step(after);
    }
    function focusable(child) {
      if (hiddenInSheet(child)) return false;
      return child.disabled !== true && child.getAttribute("disabled") === null;
    }
    function hiddenInSheet(node) {
      for (let n = node; n; n = n.parentNode) {
        if (n.hidden === true || n.getAttribute?.("hidden") !== null) return true;
        if (n.style?.display === "none") return true;
        if (n === dialog) return false;
      }
      return true;
    }
    function focusables() {
      const out = [];
      const walk2 = (node) => {
        for (const child of node.children ?? []) {
          if (child.nodeType !== 1 || !focusable(child)) continue;
          const tag = child.tagName;
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") out.push(child);
          else walk2(child);
        }
      };
      walk2(dialog);
      const isRadio = (n) => n.tagName === "INPUT" && n.getAttribute("type") === "radio";
      const checkedGroups = new Set(out.filter((n) => isRadio(n) && n.checked).map((n) => n.getAttribute("name")));
      return out.filter((n) => !isRadio(n) || n.checked || !checkedGroups.has(n.getAttribute("name")));
    }
    function focusFirst() {
      const preferred = fields?.title ?? fields?.name;
      const target = preferred && focusable(preferred) ? preferred : focusables()[0];
      focusNode(target ?? dialog);
    }
    return {
      open(spec) {
        const active = activeElement();
        openedFrom = active && !isInside(active, mount) ? active : null;
        state = {
          ...spec,
          scope: spec.scope ?? (spec.occurrenceKey && (spec.draft?.recurrence || spec.draft?.rdates?.length > 0) ? "occurrence" : "series"),
          errors: [],
          warnings: []
        };
        prompt = null;
        kindStash = {};
        page = "item";
        draftZone = spec.draft?.zone ?? null;
        pendingNewCategory = null;
        manageCats = null;
        editingCat = null;
        confirmingCat = null;
        categorySelection = "";
        quickExpanded = false;
        build();
        if (layoutCompact) lockBackground();
        baseline = snapshot();
        if (state.readOnly || !state.draft?.id) focusFirst();
        else focusNode(dialog);
      },
      close: requestClose,
      closeNow,
      isOpen: () => state !== null,
      /**
       * §6.2 resize contract — the sheet's half. Re-measures the container and flips the layout
       * only when the 600px editor breakpoint is crossed; the form is never rebuilt, so the draft,
       * baseline, staged category, sub-form page and armed prompt all survive. The host owns the
       * observer (a ResizeObserver on the component root) and calls this; safe any time the sheet
       * is open. Returns whether the sheet is in the compact layout.
       */
      remeasure() {
        if (!dialog) return layoutCompact;
        const compact = isCompactLayout();
        if (compact !== layoutCompact) applyLayout(compact);
        return compact;
      },
      isDirty: () => state ? isDirty() : false,
      getDraft: () => state ? readDraft() : null
    };
  }
  function focusNode(node) {
    if (node && typeof node.focus === "function") node.focus();
  }
  function activeElement() {
    return typeof document !== "undefined" ? document.activeElement ?? null : null;
  }
  function isPageRoot(node) {
    if (typeof document === "undefined") return false;
    return node === document.body || node === document.documentElement;
  }
  function isInside(node, ancestor) {
    for (let n = node; n; n = n.parentNode) if (n === ancestor) return true;
    return false;
  }
  function rootOf(node) {
    let n = node;
    while (n.parentNode) n = n.parentNode;
    return n;
  }
  function descendants(root) {
    const out = [];
    const walk2 = (node) => {
      for (const child of node.children ?? []) {
        if (child.nodeType !== 1) continue;
        out.push(child);
        walk2(child);
      }
    };
    walk2(root);
    return out;
  }

  // src/calloy/grid.js
  var VIEW_KEYS = { 1: "month", 2: "week", 3: "day", 4: "agenda" };
  var NAV_KEYS = /* @__PURE__ */ new Set([
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "t",
    "T",
    "1",
    "2",
    "3",
    "4",
    "Enter",
    " ",
    "Spacebar",
    "Delete",
    "Backspace",
    "Escape"
  ]);
  function weekRowBounds(date, firstDayOfWeek = 1) {
    const offset = ((dow(date) - firstDayOfWeek) % 7 + 7) % 7;
    const first = civilDateFromOrdinal(dayOrdinal(date) - offset);
    return { first, last: civilDateFromOrdinal(dayOrdinal(first) + 6) };
  }
  function addMonthsClamped(date, delta) {
    const y = +date.slice(0, 4);
    const m = +date.slice(5, 7) - 1 + delta;
    const day = +date.slice(8, 10);
    const year = y + Math.floor(m / 12);
    const month = (m % 12 + 12) % 12;
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const dd = Math.min(day, last);
    const pad = (n) => String(n).padStart(2, "0");
    return `${year}-${pad(month + 1)}-${pad(dd)}`;
  }
  var clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  var shift = (date, days) => civilDateFromOrdinal(dayOrdinal(date) + days);
  function navigate(state, event, ctx) {
    const key = event.key;
    const alt = Boolean(event.altKey);
    const view = ctx.view;
    const date = state.date;
    const minute = state.minute ?? 0;
    const slot = ctx.slotMinutes ?? 60;
    const lo = ctx.minMinute ?? 0;
    const hi = ctx.maxMinute ?? 1440;
    const focus = (nextDate, nextMinute = minute) => ({ type: "focus", date: nextDate, minute: nextMinute });
    const action = (name, extra = {}) => ({ type: "action", action: name, ...extra });
    if (VIEW_KEYS[key]) return action("view", { view: VIEW_KEYS[key] });
    if (key === "t" || key === "T") return focus(ctx.today);
    switch (key) {
      // Left/Right step one day in every view; only month/week promote it to a page with Alt.
      case "ArrowLeft":
        if (alt && (view === "month" || view === "week")) return action("page", { dir: -1 });
        return focus(shift(date, -1));
      case "ArrowRight":
        if (alt && (view === "month" || view === "week")) return action("page", { dir: 1 });
        return focus(shift(date, 1));
      case "ArrowUp":
        if (view === "month") return focus(shift(date, -7));
        if (view === "week" || view === "day") return focus(date, clamp(minute - slot, lo, hi));
        if (view === "agenda") return focus(shift(date, -1));
        return null;
      case "ArrowDown":
        if (view === "month") return focus(shift(date, 7));
        if (view === "week" || view === "day") return focus(date, clamp(minute + slot, lo, hi));
        if (view === "agenda") return focus(shift(date, 1));
        return null;
      // Week/day share the month's week-row bounds: the week-anchor rule (A-37) lives in one place.
      case "Home": {
        if (view === "agenda") return focus(date);
        return focus(weekRowBounds(date, ctx.firstDayOfWeek).first);
      }
      case "End": {
        if (view === "agenda") return focus(date);
        return focus(weekRowBounds(date, ctx.firstDayOfWeek).last);
      }
      case "PageUp":
        if (view === "month") return focus(addMonthsClamped(date, -1));
        if (view === "week" || view === "day") return focus(shift(date, -7));
        return action("page", { dir: -1 });
      case "PageDown":
        if (view === "month") return focus(addMonthsClamped(date, 1));
        if (view === "week" || view === "day") return focus(shift(date, 7));
        return action("page", { dir: 1 });
      default:
        return null;
    }
  }
  function createGridKeyboard(options) {
    const {
      root,
      getState,
      setState,
      getContext,
      actions = {},
      isBlocked = () => false
    } = options;
    const walk2 = (node, visit) => {
      visit(node);
      for (const child of node?.children ?? []) walk2(child, visit);
    };
    const cellFor = (date) => {
      let found = null;
      walk2(root, (node) => {
        if (node?.dataset && node.dataset.ntcalDate === date) found = node;
      });
      return found;
    };
    function sync() {
      const { date } = getState();
      const target = cellFor(date);
      walk2(root, (node) => {
        if (node?.dataset && typeof node.dataset.ntcalDate === "string") {
          node.setAttribute("tabindex", node === target ? "0" : "-1");
        }
      });
    }
    function focusCell(date, minute) {
      const cell = cellFor(date);
      if (!cell) return false;
      setState({ date, minute: minute ?? getState().minute ?? 0 });
      sync();
      if (typeof cell.focus === "function") cell.focus();
      return true;
    }
    const ownerOf = (node, name) => {
      let n = node;
      while (n && n !== root) {
        if (n.dataset && n.dataset[name] !== void 0) return n;
        n = n.parentNode;
      }
      return null;
    };
    const FORM_CONTROL_TAGS = /* @__PURE__ */ new Set(["BUTTON", "INPUT", "A", "TEXTAREA", "SELECT"]);
    const isFormControl = (node) => node?.nodeType === 1 && FORM_CONTROL_TAGS.has(node.tagName);
    function onKeyDown(event) {
      if (isBlocked()) return;
      if (!event || !NAV_KEYS.has(event.key)) return;
      if (event.ctrlKey || event.metaKey) return;
      const target = event.target;
      const item = ownerOf(target, "occKey");
      const targetKey = item?.dataset?.occKey;
      if (item && target !== item && isFormControl(target)) return;
      const targetItemId = item?.dataset?.itemId ?? (targetKey ? targetKey.slice(0, targetKey.lastIndexOf("@")) : void 0);
      const underTarget = ownerOf(target, "ntcalDate")?.dataset?.ntcalDate;
      const state = getState();
      const ctx = getContext();
      const origin = underTarget ?? state.date;
      if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
        if (targetKey) {
          event.preventDefault?.();
          if (event.key === "Enter") actions.open?.(targetItemId, targetKey);
          else if (item?.dataset?.kind === "task") actions.toggleDone?.(targetItemId, targetKey);
          return;
        }
        if (target?.tagName === "BUTTON" || target?.tagName === "INPUT") return;
        if (event.key === "Enter") {
          event.preventDefault?.();
          actions.create?.(origin, ctx.view === "month", ctx.view === "month" ? void 0 : minutesToClock(state.minute ?? 0));
        }
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (targetKey) {
          event.preventDefault?.();
          actions.remove?.(targetItemId, targetKey);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault?.();
        actions.escape?.();
        return;
      }
      const next = navigate({ date: origin, minute: state.minute }, event, ctx);
      if (!next) return;
      event.preventDefault?.();
      if (next.type === "action") {
        if (next.action === "view") actions.setView?.(next.view);
        else if (next.action === "page") actions.page?.(next.dir);
        return;
      }
      if (!focusCell(next.date, next.minute)) {
        actions.navigateTo?.(next.date, next.minute);
      }
    }
    root.addEventListener("keydown", onKeyDown);
    sync();
    return {
      detach() {
        root.removeEventListener("keydown", onKeyDown);
      },
      sync,
      focusCell
    };
  }

  // src/calloy/mutate.js
  var MESSAGES = Object.freeze({
    titleRequired: "Title is required.",
    titleTooLong: "Title must be 200 characters or fewer.",
    endBeforeStart: (start) => `End time must be after ${start}.`,
    endDateBeforeStart: (start) => `End date must be on or after ${start}.`,
    dstGap: (t, d, zone, suggested) => `${t} does not exist on ${d} in ${zone}. Use ${suggested}.`,
    // Not in §6.3's table. The first occurrence is the series start, so an end date before it
    // leaves nothing to repeat. The message names the Until field, like the all-day end-date one.
    recurrenceUntilBeforeStart: (start) => `Until must be on or after ${start}.`,
    weeklyNeedsDay: "Choose at least one day of the week.",
    categoryNameRequired: "Category name is required.",
    categoryDuplicate: (name) => `You already have \u201C${name}\u201D.`,
    itemLimit: (max) => `This planner is full (${max} items). Delete something before adding more.`,
    documentLimit: "This planner is at its size limit. Split it into two notes.",
    // Not in §6.3's table — the sheet needs *something* for a missing date. Flagged in PROJECT_NOTES.
    dateRequired: "Choose a date.",
    // Not in §6.3's table — SPEC GAP: an "All occurrences" save from a sheet opened on ONE occurrence
    // cannot honestly turn a schedule edit into a series edit in these two cases (see
    // seriesDraftFromOccurrence). Each is refused with the two unambiguous ways forward.
    seriesDateFromOccurrence: "A new date can\u2019t be applied to all occurrences from here \u2014 it would change where the whole series starts. Choose \u201CThis occurrence\u201D to move just this one, or edit the series from its first occurrence.",
    seriesTimeFromOverridden: "This occurrence was changed separately, so its new time can\u2019t be applied to all occurrences. Choose \u201CThis occurrence\u201D, or revert this occurrence first.",
    // timezone-migration-plan §6.1, T-10: a new time can only be stored through a zone this runtime
    // knows. Shown on the `zone` field; a title-only edit of such an item is still allowed (I-5).
    zoneRequired: "Choose a time zone.",
    // Not in §6.3's table — a non-blocking warning: a series' zone change (T-6) or base-time move
    // (A-40) asked a customized occurrence to keep a wall-clock time that does not exist in the
    // target zone. It is moved forward by the gap (the rule generated occurrences follow, A-3) and
    // the user is told where it is now instead of being told it "kept its local time".
    rewallGap: (t, d, zone, now) => `${t} on ${d} does not exist in ${zone}, so the customized occurrence there now ${now}.`,
    // Not in §6.3's table — applyOverride's refusals of a patch normalize() would drop or repair.
    overrideKey: (key) => `\u201C${key}\u201D is not an occurrence of this item.`,
    overrideInvalid: (fields) => `That change to one occurrence was not saved: ${fields} ${fields.includes(" and ") ? "are" : "is"} not valid for this item.`,
    overrideNotRepeating: "Only a repeating item has occurrences to change one by one."
  });
  function writableZone(name) {
    if (typeof name !== "string" || name.length === 0) return null;
    const r = resolveZone(name, null);
    return r.source === "device" ? null : r.zone;
  }
  function zoneRequiredError(zone) {
    return new CalendarError("INVALID_ZONE", MESSAGES.zoneRequired, { field: "zone", zone });
  }
  var TITLE_MAX = 200;
  function nowIso(now = Date.now()) {
    return new Date(Math.floor(now / 1e3) * 1e3).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  function nextId(prefix, taken = []) {
    const set = new Set(taken);
    for (let i = 0; i < 500; i += 1) {
      const id = `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
      if (!set.has(id)) return id;
    }
    throw new CalendarError("LIMIT_EXCEEDED", "Could not allocate a unique id.", { prefix });
  }
  function itemIds(doc) {
    return [...(doc.events ?? []).map((e) => e.id), ...(doc.tasks ?? []).map((t) => t.id)];
  }
  function listKeyFor(kind) {
    return kind === "task" ? "tasks" : "events";
  }
  function withItems(doc, kind, list, now) {
    return { ...doc, [listKeyFor(kind)]: list, updatedAt: nowIso(now) };
  }
  function withCategories(doc, list, now) {
    return { ...doc, categories: list, updatedAt: nowIso(now) };
  }
  function withReplacedItem(doc, kind, id, next, now) {
    const list = doc[listKeyFor(kind)] ?? [];
    return withItems(doc, kind, list.map((x) => x.id === id ? next : x), now);
  }
  function findItem(doc, kind, id) {
    return (doc[listKeyFor(kind)] ?? []).find((x) => x.id === id) ?? null;
  }
  function validateDraft(draft, ctx = {}) {
    const errors = [];
    const warnings = [];
    const locale = ctx.locale ?? "en-US";
    const zoneName = draft.zone || ctx.zone || "UTC";
    const zone = writableZone(zoneName) ? zoneName : null;
    const original = ctx.original && (ctx.original.zone ?? null) === (draft.zone ?? null) ? ctx.original : null;
    const title = typeof draft.title === "string" ? draft.title.trim() : "";
    if (!title) errors.push({ field: "title", message: MESSAGES.titleRequired });
    else if (title.length > TITLE_MAX) errors.push({ field: "title", message: MESSAGES.titleTooLong });
    const url = typeof draft.url === "string" ? draft.url.trim() : "";
    if (url && !/^(https?:\/\/|mailto:)/i.test(url)) {
      errors.push({ field: "url", message: "URL must start with http://, https://, or mailto:." });
    }
    if (draft.kind === "task") {
      if (!isValidCivilDate(draft.dueDate)) errors.push({ field: "dueDate", message: MESSAGES.dateRequired });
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
      if (!isValidCivilDate(draft.start)) errors.push({ field: "start", message: MESSAGES.dateRequired });
      if (!isValidCivilDate(draft.end)) errors.push({ field: "end", message: MESSAGES.dateRequired });
      if (isValidCivilDate(draft.start) && isValidCivilDate(draft.end) && draft.end < draft.start) {
        errors.push({ field: "end", message: MESSAGES.endDateBeforeStart(dateShort(draft.start, locale)) });
      }
      return;
    }
    if (!isValidCivilDateTime(draft.start)) errors.push({ field: "start", message: MESSAGES.dateRequired });
    if (!isValidCivilDateTime(draft.end)) errors.push({ field: "end", message: MESSAGES.dateRequired });
    if (isValidCivilDateTime(draft.start) && isValidCivilDateTime(draft.end) && draft.end <= draft.start) {
      errors.push({ field: "end", message: MESSAGES.endBeforeStart(time(draft.start.slice(11, 16), locale)) });
    }
    if (!zone) return;
    const generated = (field) => original && original.allDay !== true && original[field] === draft[field];
    for (const field of ["start", "end"]) {
      const value = draft[field];
      if (!isValidCivilDateTime(value) || generated(field)) continue;
      const gap = gapFor(value, zone);
      if (!gap) continue;
      const label = time(value.slice(11, 16), locale);
      const resolved = `${gap.date}T${gap.time}`;
      const suggested = gap.date === value.slice(0, 10) ? time(gap.time, locale) : `${dateShort(gap.date, locale)} ${time(gap.time, locale)}`;
      const suggest = { field, value: resolved };
      if (field === "start" && isValidCivilDateTime(draft.end) && draft.end > value) {
        suggest.also = [{ field: "end", value: shiftCivil(draft.end, minutesBetween(value, resolved)) }];
      }
      errors.push({
        field,
        message: MESSAGES.dstGap(label, dateShort(value.slice(0, 10), locale), zone, suggested),
        suggest
      });
    }
  }
  function validateDueTime(draft, { zone, locale, errors, original }) {
    const time2 = draft.dueTime;
    if (!zone || !time2 || !isValidCivilDateTime(`${draft.dueDate}T${time2}`)) return;
    if (original && original.dueDate === draft.dueDate && original.dueTime === time2) return;
    const gap = gapFor(`${draft.dueDate}T${time2}`, zone);
    if (!gap) return;
    const sameDay = gap.date === draft.dueDate;
    const suggested = sameDay ? time(gap.time, locale) : `${dateShort(gap.date, locale)} ${time(gap.time, locale)}`;
    errors.push({
      field: "dueTime",
      message: MESSAGES.dstGap(time(time2.slice(0, 5), locale), dateShort(draft.dueDate, locale), zone, suggested),
      ...sameDay ? { suggest: { field: "dueTime", value: gap.time } } : {}
    });
  }
  function gapFor(civilDateTime, zoneName) {
    const zone = writableZone(zoneName);
    const date = civilDateTime.slice(0, 10);
    const time2 = civilDateTime.slice(11, 16);
    const r = civilToInstant(date, time2, zone);
    if (r.disambiguation !== "gap") return null;
    return instantToCivil(r.epochMs, zone);
  }
  function seriesAnchorOf(draft, civil) {
    const val = (key, fallback) => draft[key] !== void 0 ? draft[key] : fallback;
    if (draft.kind === "task") {
      const date = val("dueDate", civil.dueDate);
      const time2 = val("dueTime", civil.dueTime ?? null) || null;
      if (!isValidCivilDate(date) || time2 && !isValidCivilDateTime(`${date}T${time2}`)) return null;
      return { date, time: time2 };
    }
    const start = val("start", civil.start);
    if (val("allDay", civil.allDay ?? false)) return isValidCivilDate(start) ? { date: start, time: null } : null;
    return isValidCivilDateTime(start) ? { date: start.slice(0, 10), time: start.slice(11, 16) } : null;
  }
  function checkSeriesRule(draft, existing, kind, opts = {}) {
    const fallbackZone = opts.zone ?? "UTC";
    const locale = opts.locale ?? "en-US";
    const proj = existing ? projectItem(existing, kind, fallbackZone) : null;
    const civil = proj ? proj.item : {};
    const raw = draft.recurrence !== void 0 ? draft.recurrence : civil.recurrence ?? null;
    if (raw === null || raw === void 0) return { errors: [], warnings: [], rule: null };
    const anchor = seriesAnchorOf(draft, civil);
    if (!anchor) return { errors: [], warnings: [], rule: void 0 };
    const rule = raw && typeof raw === "object" && !Array.isArray(raw) ? ruleOf(raw) : raw;
    const toError = (p) => {
      const field = p.field && RULE_KEYS.includes(p.field) ? `recurrence.${p.field}` : "recurrence";
      let message = p.message;
      if (p.field === "byDay" && Array.isArray(rule.byDay) && rule.byDay.length === 0) message = MESSAGES.weeklyNeedsDay;
      if (p.field === "until" && rule.until === "") message = MESSAGES.dateRequired;
      if (p.code === "until_before_start" && isValidCivilDate(rule.until)) {
        message = MESSAGES.recurrenceUntilBeforeStart(dateShort(anchor.date, locale));
      }
      return { field, message };
    };
    const checked = checkRule(rule, anchor);
    const problems = [...checked.problems];
    if (checked.rule && anchor.time !== null) {
      const name = (draft.zone !== void 0 ? draft.zone : existing?.zone ?? null) || existing?.zone || fallbackZone;
      const zone = writableZone(name) ?? (proj && name === existing.zone ? proj.zone : null);
      try {
        problems.push(...compileRule(checked.rule, anchor, zone).problems);
      } catch (error) {
        if (!(error instanceof CalendarError && error.code === "INVALID_ZONE")) throw error;
      }
    }
    const errors = problems.filter((p) => p.fatal).map(toError);
    if (errors.length) return { errors, warnings: [], rule: void 0 };
    const before = existing ? JSON.stringify([ruleOf(existing.recurrence), seriesAnchorOf({ kind }, civil)]) : null;
    const quiet = before === JSON.stringify([checked.rule, anchor]);
    const warnings = quiet ? [] : problems.map(toError);
    return { errors: [], warnings, rule: checked.rule };
  }
  function validateCategory(doc, { name, id } = {}) {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) return [MESSAGES.categoryNameRequired];
    const taken = (doc.categories ?? []).some(
      (c) => c.id !== id && String(c.name ?? "").trim().toLowerCase() === trimmed.toLowerCase()
    );
    return taken ? [MESSAGES.categoryDuplicate(trimmed)] : [];
  }
  function documentTooLarge(doc, maxSerializedBytes = LIMITS.maxSerializedBytes) {
    const limit = resolveLimit(maxSerializedBytes, LIMITS.maxSerializedBytes);
    return new TextEncoder().encode(serialize(doc)).length > limit;
  }
  var isRepeating = (item) => Boolean(item?.recurrence || Array.isArray(item?.rdates) && item.rdates.length > 0);
  function draftFromItem(item, opts = {}) {
    const kind = opts.kind ?? (isTaskItem(item) ? "task" : "event");
    const fallbackZone = opts.zone ?? "UTC";
    const p = item ? projectItem(item, kind, fallbackZone) : null;
    const civil = p ? p.item : {};
    const patch = opts.overrides && p ? projectPatch(opts.overrides, kind, p.zone).patch : null;
    const layered = patch ? { ...civil, ...patch } : civil;
    const merged = opts.civilStart && isRepeating(item) ? { ...layered, ...occurrenceFields(civil, kind, opts.civilStart, patch) } : layered;
    const draft = {
      kind,
      id: item?.id ?? null,
      title: merged.title ?? "",
      description: merged.description ?? "",
      categoryId: merged.categoryId ?? null,
      color: merged.color ?? null,
      recurrence: civil.recurrence ?? null,
      zone: item?.zone ?? opts.zone ?? null
    };
    if (Array.isArray(item?.rdates) && item.rdates.length > 0) draft.rdates = [...item.rdates];
    if (typeof item?.location === "string" && item.location) draft.location = item.location;
    if (typeof item?.url === "string" && item.url) draft.url = item.url;
    if (kind === "event" && typeof item?.status === "string" && item.status) draft.status = item.status;
    if (kind === "event" && typeof item?.transp === "string" && item.transp) draft.transp = item.transp;
    if (Array.isArray(item?.reminders) && item.reminders.length > 0) draft.reminders = item.reminders.map((r) => ({ minutes: r.minutes }));
    if (item?.ics && typeof item.ics === "object") draft.ics = item.ics;
    if (kind === "task") {
      draft.dueDate = merged.dueDate ?? opts.date ?? "";
      draft.dueTime = merged.dueTime ?? null;
      draft.done = merged.done === true;
    } else {
      draft.allDay = merged.allDay === true;
      draft.start = merged.start ?? opts.start ?? "";
      draft.end = merged.end ?? opts.end ?? "";
    }
    return draft;
  }
  function occurrenceFields(item, kind, civilStart, override) {
    const s = occurrenceSpan(item, kind, civilStart, override ?? {});
    if (kind === "task") return { dueDate: s.startDate, dueTime: s.allDay ? null : s.startTime };
    if (s.allDay) return { allDay: true, start: s.startDate, end: addDays(s.endDate, -1) };
    return { allDay: false, start: `${s.startDate}T${s.startTime}`, end: `${s.endDate}T${s.endTime}` };
  }
  var SCHEDULE_KEYS = Object.freeze({ event: ["allDay", "start", "end"], task: ["dueDate", "dueTime"] });
  var sameValue = (a, b) => (a ?? null) === (b ?? null);
  function seriesDraftFromOccurrence(item, civilStart, draft, opts = {}) {
    const kind = isTaskItem(item) ? "task" : "event";
    const scheduleKeys = SCHEDULE_KEYS[kind];
    const changed = new Set(opts.changed ?? []);
    if (changed.has("newCategory")) changed.add("categoryId");
    const series = draftFromItem(item, { kind, zone: opts.zone });
    for (const key of changed) {
      if (scheduleKeys.includes(key) || key === "newCategory" || key === "kind" || key === "id") continue;
      if (key in draft) series[key] = draft[key];
      else delete series[key];
    }
    if (!scheduleKeys.some((k) => changed.has(k))) return { draft: series, errors: [] };
    if (!isRepeating(item) || !civilStart) {
      for (const k of scheduleKeys) series[k] = draft[k];
      return { draft: series, errors: [] };
    }
    const dateField = kind === "task" ? "dueDate" : "start";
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
    if (opts.dateMoved && !repeats || !typedScheduleIsValid(kind, draft)) {
      for (const k of scheduleKeys) series[k] = draft[k];
      return { draft: series, errors: [] };
    }
    const shownDate = String(shown[dateField] ?? "").slice(0, 10);
    const savedDate = String(draft[dateField]).slice(0, 10);
    const baseDate = String(series[dateField]).slice(0, 10);
    const startDate = addDays(baseDate, dayOrdinal(savedDate) - dayOrdinal(shownDate));
    if (kind === "task") {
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
  function typedScheduleIsValid(kind, draft) {
    if (kind === "task") {
      return isValidCivilDate(draft.dueDate) && (!draft.dueTime || isValidCivilDateTime(`${draft.dueDate}T${draft.dueTime}`));
    }
    if (draft.allDay) {
      return isValidCivilDate(draft.start) && isValidCivilDate(draft.end) && draft.end >= draft.start;
    }
    return isValidCivilDateTime(draft.start) && isValidCivilDateTime(draft.end) && draft.end > draft.start;
  }
  function keptInstant(stored, civilValue, keep) {
    if (!keep || !keep.sameZone || !isInstantValue(stored)) return null;
    return utcToCivil(parseInstant(stored), keep.zone) === civilValue ? stored : null;
  }
  function storeSpan(startCivil, endCivil, zoneName, stored, keep) {
    const keptStart = keptInstant(stored?.start, startCivil, keep);
    const keptEnd = keptInstant(stored?.end, endCivil, keep);
    if (keptStart && keptEnd) return { start: keptStart, end: keptEnd };
    const zone = writableZone(zoneName);
    if (!zone) throw zoneRequiredError(zoneName);
    const span = civilSpanToInstants(startCivil, endCivil, zone);
    const startMs = keptStart ? parseInstant(keptStart) : span.startMs;
    let endMs = keptEnd ? parseInstant(keptEnd) : span.endMs;
    if (endMs <= startMs) endMs = startMs + minutesBetween(startCivil, endCivil) * 6e4;
    return { start: keptStart ?? formatInstant(startMs), end: keptEnd ?? formatInstant(endMs) };
  }
  function storeDue(civilDue, zoneName, storedDue, keep) {
    const kept = keptInstant(storedDue, civilDue, keep);
    if (kept) return kept;
    const zone = writableZone(zoneName);
    if (!zone) throw zoneRequiredError(zoneName);
    return formatInstant(civilToInstant(civilDue.slice(0, 10), civilDue.slice(11, 16), zone).epochMs);
  }
  function buildItem(draft, existing = null, opts = {}) {
    const kind = draft.kind === "task" ? "task" : "event";
    const id = existing?.id ?? draft.id ?? nextId(kind === "task" ? "t" : "e", opts.taken ?? []);
    const base = { ...existing ?? {} };
    const fallbackZone = opts.zone ?? "UTC";
    const proj = existing ? projectItem(existing, kind, fallbackZone) : null;
    const civil = proj ? proj.item : {};
    const pick = (key, fallback) => draft[key] !== void 0 ? draft[key] : fallback;
    const item = {
      ...base,
      id,
      title: String(draft.title ?? "").trim(),
      description: String(draft.description ?? "").trim(),
      categoryId: pick("categoryId", base.categoryId ?? null),
      color: pick("color", base.color ?? null)
    };
    const zone = pick("zone", existing?.zone ?? null) || existing?.zone || fallbackZone;
    const keep = proj ? { sameZone: zone === (existing.zone ?? null), zone: proj.zone } : null;
    const rule = ruleOf(pick("recurrence", civil.recurrence ?? null));
    const floatingZone = () => {
      if (existing?.zone !== void 0) item.zone = draft.zone || existing.zone;
      else delete item.zone;
    };
    if (kind === "task") {
      const dueDate = pick("dueDate", civil.dueDate);
      const dueTime = pick("dueTime", civil.dueTime ?? null);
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
      item.done = Boolean(pick("done", base.done ?? false));
      if (!item.done) item.doneAt = null;
      else if (!item.doneAt) item.doneAt = nowIso(opts.now);
      item.completions = pick("completions", base.completions ?? {});
      return item;
    }
    item.allDay = Boolean(pick("allDay", civil.allDay ?? false));
    const start = pick("start", civil.start);
    const end = pick("end", civil.end);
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
        const span = anchorKept && !writableZone(zone) ? { start: existing.start, end: existing.end } : storeSpan(start, end, zone, null, null);
        item.start = span.start;
        item.end = span.end;
      } else {
        item.recurrence = null;
        const span = storeSpan(start, end, zone, existing?.allDay === false ? existing : null, keep);
        item.start = span.start;
        item.end = span.end;
      }
    }
    const nextLocation = String(pick("location", base.location ?? "") ?? "").trim().slice(0, 500);
    if (nextLocation) item.location = nextLocation;
    else delete item.location;
    const nextUrl = String(pick("url", base.url ?? "") ?? "").trim().slice(0, 2e3);
    if (nextUrl) item.url = nextUrl;
    else delete item.url;
    if (kind === "event") {
      const nextStatus = String(pick("status", base.status ?? "") ?? "").trim().toLowerCase();
      if (nextStatus === "confirmed" || nextStatus === "tentative" || nextStatus === "cancelled") item.status = nextStatus;
      else delete item.status;
      const nextTransp = String(pick("transp", base.transp ?? "") ?? "").trim().toLowerCase();
      if (nextTransp === "opaque" || nextTransp === "transparent") item.transp = nextTransp;
      else delete item.transp;
    }
    const nextReminders = pick("reminders", base.reminders);
    if (Array.isArray(nextReminders) && nextReminders.length > 0) {
      const seen = /* @__PURE__ */ new Set();
      const cleaned = [];
      for (const r of nextReminders) {
        const m = typeof r === "number" ? r : r?.minutes;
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
    const nextRdates = pick("rdates", base.rdates);
    if (Array.isArray(nextRdates) && nextRdates.length > 0) item.rdates = [...nextRdates];
    else delete item.rdates;
    item.exdates = pick("exdates", base.exdates ?? []);
    item.overrides = pick("overrides", base.overrides ?? {});
    return item;
  }
  function applyDraft(doc, draft, opts = {}) {
    const kind = draft.kind === "task" ? "task" : "event";
    const existing = draft.id ? findItem(doc, kind, draft.id) : null;
    const { errors, warnings } = validateDraft(draft, {
      zone: opts.zone,
      locale: opts.locale,
      doc,
      maxItems: opts.maxItems,
      // What the stored item itself reads as: a value of it the user left alone is not re-judged
      // as hand-entered (validateDraft's `ctx.original`, §4.4). The caller may pass its own.
      original: opts.original ?? (existing ? draftFromItem(existing, { kind, zone: opts.zone }) : null)
    });
    const ruleCheck = checkSeriesRule(draft, existing, kind, { zone: opts.zone, locale: opts.locale });
    errors.push(...ruleCheck.errors);
    warnings.push(...ruleCheck.warnings);
    if (errors.length) return { doc, item: null, errors, warnings };
    const built = ruleCheck.rule && draft.recurrence !== void 0 ? { ...draft, recurrence: ruleCheck.rule } : draft;
    let item;
    try {
      item = buildItem(built, existing, { taken: itemIds(doc), now: opts.now, zone: opts.zone });
    } catch (error) {
      if (error instanceof CalendarError && error.code === "INVALID_ZONE") {
        return { doc, item: null, errors: [{ field: "zone", message: MESSAGES.zoneRequired }], warnings };
      }
      throw error;
    }
    let moved = 0;
    let rewalled = 0;
    if (existing && item.overrides && Object.keys(item.overrides).length > 0) {
      const fallbackZone = opts.zone ?? "UTC";
      const fromZone = projectItem(existing, kind, fallbackZone).zone;
      const toZone = placementZone(item, kind, fallbackZone).zone;
      const zoneChanged = existing.zone !== void 0 && item.zone !== void 0 && existing.zone !== item.zone;
      const anchorOf = (entry) => {
        if (!entry.recurrence) return null;
        if (kind === "event") return entry.allDay === false ? entry.recurrence.localStart ?? null : null;
        return entry.recurrence.localDue ?? null;
      };
      const oldStart = anchorOf(existing);
      const newStart = anchorOf(item);
      let delta = 0;
      if (oldStart && newStart && oldStart.slice(11, 16) !== newStart.slice(11, 16)) {
        delta = (dayOrdinal(newStart.slice(0, 10)) - dayOrdinal(oldStart.slice(0, 10))) * 1440 + timeToMinutes(newStart.slice(11, 16)) - timeToMinutes(oldStart.slice(11, 16));
      }
      if (delta !== 0 || zoneChanged) {
        const shifted = shiftOverrides(item.overrides, delta, item.exdates, { fromZone, toZone });
        item.overrides = shifted.overrides;
        item.exdates = shifted.exdates;
        if (delta !== 0) moved = shifted.moved;
        if (zoneChanged) rewalled = shifted.instants - new Set(shifted.adjusted.map((a) => a.key)).size;
        for (const a of shifted.adjusted) warnings.push(rewallGapWarning(a, toZone, opts.locale ?? "en-US"));
      }
    }
    const list = doc[listKeyFor(kind)] ?? [];
    const index = existing ? list.findIndex((x) => x.id === existing.id) : -1;
    const nextList = index >= 0 ? list.map((x, i) => i === index ? item : x) : [...list, item];
    if (documentTooLarge({ ...doc, [listKeyFor(kind)]: nextList }, opts.maxSerializedBytes)) {
      return { doc, item: null, errors: [{ field: null, message: MESSAGES.documentLimit }], warnings };
    }
    return { doc: withItems(doc, kind, nextList, opts.now), item, errors: [], warnings, moved, rewalled };
  }
  function removeItem(doc, kind, id, opts = {}) {
    const list = doc[listKeyFor(kind)] ?? [];
    const next = list.filter((x) => x.id !== id);
    if (next.length === list.length) return doc;
    return withItems(doc, kind, next, opts.now);
  }
  function shiftOverrides(overrides, deltaMinutes, exdates = [], zones = null) {
    const out = {};
    let moved = 0;
    let instants = 0;
    const adjusted = [];
    for (const [key, patch] of Object.entries(overrides ?? {})) {
      const shiftedKey = key.length > 10 ? shiftCivil(key, deltaMinutes) : key;
      const next = { ...patch };
      let changed = false;
      const set = (k, value) => {
        if (value !== next[k]) {
          next[k] = value;
          changed = true;
        }
      };
      const timed = ["start", "end", "due"].filter((k) => isInstantValue(next[k]));
      if (timed.length > 0 && zones) {
        const pair = timed.includes("start") && timed.includes("end");
        const groups = pair ? [["start", "end"], ...timed.filter((k) => k === "due").map((k) => [k])] : timed.map((k) => [k]);
        const wanted = (k) => shiftCivil(utcToCivil(parseInstant(patch[k]), zones.fromZone), deltaMinutes);
        for (const [a, b] of groups) {
          const r = moveSpan(parseInstant(patch[a]), b ? parseInstant(patch[b]) : null, zones.fromZone, zones.toZone, deltaMinutes);
          set(a, formatInstant(r.startMs));
          if (b) set(b, formatInstant(r.endMs));
          if (!r.exact) {
            const missing = r.start !== wanted(a) ? wanted(a) : wanted(b);
            adjusted.push({ key: shiftedKey, field: b ? "span" : a, missing, start: r.start, end: r.end });
          }
        }
      }
      for (const k of ["start", "end", "due"]) {
        const value = next[k];
        if (typeof value === "string" && !isInstantValue(value) && value.length > 10) set(k, shiftCivil(value, deltaMinutes));
      }
      out[shiftedKey] = next;
      if (shiftedKey !== key || changed) moved += 1;
      if (timed.length > 0) instants += 1;
    }
    const shiftedExdates = (Array.isArray(exdates) ? exdates : []).map((x) => typeof x === "string" && x.length > 10 ? shiftCivil(x, deltaMinutes) : x);
    return { overrides: out, exdates: shiftedExdates, moved, instants, adjusted };
  }
  function rewallGapWarning(a, zone, locale) {
    const at = time(a.start.slice(11, 16), locale);
    const now = {
      span: () => `runs ${timeRange(a.start.slice(11, 16), a.end.slice(11, 16), locale)}`,
      start: () => `starts at ${at}`,
      end: () => `ends at ${at}`,
      due: () => `is due at ${at}`
    }[a.field]();
    const t = time(a.missing.slice(11, 16), locale);
    return { field: null, message: MESSAGES.rewallGap(t, dateShort(a.missing.slice(0, 10), locale), zone, now) };
  }
  function findSeries(doc, id) {
    const event = findItem(doc, "event", id);
    if (event) return { kind: "event", item: event };
    const task = findItem(doc, "task", id);
    return task ? { kind: "task", item: task } : null;
  }
  function saveOccurrence(doc, itemId, occurrenceKey2, draft, opts = {}) {
    const found = findSeries(doc, itemId);
    if (!found) throw new CalendarError("INVALID_DOCUMENT", `No item with id \u201C${itemId}\u201D.`, { itemId });
    const { kind } = found;
    let { item } = found;
    const record = occurrenceDifference(item, kind, occurrenceKey2, draft, opts.zone ?? "UTC");
    if (item.zone === void 0 && ["start", "end", "due"].some((k) => isInstantValue(record[k]))) {
      item = { ...item, zone: draft.zone || opts.zone || "UTC" };
    }
    const current = item.overrides ?? {};
    const exact = Object.prototype.hasOwnProperty.call(current, occurrenceKey2);
    const day = occurrenceKey2.slice(0, 10);
    const replaced = exact ? [occurrenceKey2] : Object.keys(current).filter((k) => kind !== "task" && k.slice(0, 10) === day && k.length !== occurrenceKey2.length);
    const empty = Object.keys(record).length === 0;
    if (empty && replaced.length === 0) return doc;
    if (!empty && exact && sameRecord(current[occurrenceKey2], record)) return doc;
    const overrides = {};
    for (const [k, v] of Object.entries(current)) if (!replaced.includes(k)) overrides[k] = v;
    if (!empty) overrides[occurrenceKey2] = record;
    if (Object.keys(overrides).length > LIMITS.maxOverridesPerItem && Object.keys(overrides).length > Object.keys(current).length) {
      throw new CalendarError("LIMIT_EXCEEDED", "Too many individual changes on this item.", {
        limit: LIMITS.maxOverridesPerItem,
        itemId
      });
    }
    return withReplacedItem(doc, kind, itemId, { ...item, overrides }, opts.now);
  }
  function occurrenceDifference(item, kind, civilStart, draft, fallbackZone) {
    const generated = draftFromItem(item, { kind, civilStart, zone: fallbackZone });
    const p = projectItem(item, kind, fallbackZone);
    const zoneName = item.zone ?? draft.zone ?? fallbackZone;
    const current = findOverride(item, kind, civilStart);
    const keep = { sameZone: true, zone: p.zone };
    const storedSchedule = (d, stored) => {
      if (kind === "task") {
        return d.dueTime ? { due: storeDue(`${d.dueDate}T${d.dueTime}`, zoneName, stored?.due, keep) } : { due: d.dueDate };
      }
      if (d.allDay === true) return { allDay: true, start: d.start, end: d.end };
      return { allDay: false, ...storeSpan(d.start, d.end, zoneName, stored, keep) };
    };
    const out = {};
    for (const key of ["title", "description"]) {
      const value = String(draft[key] ?? "").trim();
      if (value !== String(generated[key] ?? "").trim()) out[key] = value;
    }
    for (const key of ["categoryId", "color"]) {
      if (!sameValue(draft[key], generated[key])) out[key] = draft[key] ?? null;
    }
    const scheduleKeys = SCHEDULE_KEYS[kind];
    const civilDiffers = scheduleKeys.some((k) => !sameValue(draft[k], generated[k]));
    const currentSchedule = Boolean(current) && (kind === "task" ? "due" in current : ["allDay", "start", "end"].some((k) => k in current));
    if (!civilDiffers && !currentSchedule) return out;
    const saved = storedSchedule(draft, current);
    if (civilDiffers || !sameRecord(saved, storedSchedule(generated, null))) Object.assign(out, saved);
    return out;
  }
  function sameRecord(a, b) {
    const canon = (o) => JSON.stringify(Object.keys(o ?? {}).sort().map((k) => [k, o[k] ?? null]));
    return canon(a) === canon(b);
  }
  function removeOverride(doc, itemId, occurrenceKey2, opts = {}) {
    const found = findSeries(doc, itemId);
    if (!found) return doc;
    const { kind, item } = found;
    const overrides = { ...item.overrides ?? {} };
    const day = occurrenceKey2.slice(0, 10);
    const stale = Object.keys(overrides).filter((k) => k === occurrenceKey2 || kind !== "task" && k.slice(0, 10) === day && k.length !== occurrenceKey2.length);
    if (stale.length === 0) return doc;
    for (const k of stale) delete overrides[k];
    const next = { ...item, overrides };
    return withReplacedItem(doc, kind, itemId, next, opts.now);
  }
  function skipOccurrence(doc, itemId, occurrenceKey2, opts = {}) {
    const found = findSeries(doc, itemId);
    if (!found) throw new CalendarError("INVALID_DOCUMENT", `No item with id \u201C${itemId}\u201D.`, { itemId });
    const { kind, item } = found;
    const exdates = [.../* @__PURE__ */ new Set([...item.exdates ?? [], occurrenceKey2])].sort();
    if (exdates.length > LIMITS.maxExdatesPerItem) {
      throw new CalendarError("LIMIT_EXCEEDED", "Too many individual changes on this item.", {
        limit: LIMITS.maxExdatesPerItem,
        itemId
      });
    }
    const next = { ...item, exdates };
    return withReplacedItem(doc, kind, itemId, next, opts.now);
  }
  function toggleTaskDone(doc, itemId, dueDate, opts = {}) {
    const task = findItem(doc, "task", itemId);
    if (!task) throw new CalendarError("INVALID_DOCUMENT", `No task with id \u201C${itemId}\u201D.`, { itemId });
    const stamp = nowIso(opts.now);
    const next = { ...task };
    if (isRepeating(task)) {
      if (dueDate !== void 0 && dueDate !== null && !isValidCivilDate(dueDate)) {
        throw new CalendarError("INVALID_DATE", `\u201C${dueDate}\u201D is not a valid calendar date.`, { itemId, value: dueDate });
      }
      const date = dueDate ?? projectItem(task, "task", opts.zone ?? doc.settings?.timezone ?? "UTC").item.dueDate;
      const completions = { ...task.completions ?? {} };
      if (completions[date]) delete completions[date];
      else completions[date] = stamp;
      next.completions = completions;
    } else {
      const done = opts.done === void 0 ? !task.done : Boolean(opts.done);
      next.done = done;
      next.doneAt = done ? stamp : null;
    }
    return withReplacedItem(doc, "task", itemId, next, opts.now);
  }
  function addCategory(doc, category, opts = {}) {
    const categories = doc.categories ?? [];
    if (categories.length >= LIMITS.maxCategories) {
      throw new CalendarError("LIMIT_EXCEEDED", `This planner already has ${LIMITS.maxCategories} categories.`, {
        limit: LIMITS.maxCategories
      });
    }
    const name = String(category.name ?? "").trim();
    const id = category.id ?? nextId("c", categories.map((c) => c.id));
    const order = Number.isInteger(category.order) ? category.order : categories.length;
    const next = { id, name, color: category.color ?? null, order };
    const merged = [...categories, next].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return withCategories(doc, merged, opts.now);
  }
  function updateCategory(doc, id, patch, opts = {}) {
    const categories = doc.categories ?? [];
    const found = categories.find((c) => c.id === id);
    if (!found) return doc;
    const next = categories.map((c) => c.id === id ? { ...c, ...patch, id: c.id } : c);
    return withCategories(doc, next, opts.now);
  }
  function removeCategory(doc, id, opts = {}) {
    const categories = doc.categories ?? [];
    const next = categories.filter((c) => c.id !== id);
    if (next.length === categories.length) return doc;
    return withCategories(doc, next, opts.now);
  }

  // src/calloy/ics.js
  var PRODID = "-//planner calendar//ics.js//EN";
  var UNSUPPORTED_REPORTED = /* @__PURE__ */ new Set([
    "GEO",
    "ATTACH",
    "RESOURCES",
    "CONTACT",
    "PRIORITY",
    "REQUEST-STATUS",
    "FREEBUSY",
    "COMMENT",
    "EXRULE",
    "RELATED-TO",
    "ACCESSCLASS"
  ]);
  function unfold(text) {
    const out = [];
    for (const line of text.split(/\r\n|\r|\n/)) {
      if ((line.startsWith(" ") || line.startsWith("	")) && out.length > 0) out[out.length - 1] += line.slice(1);
      else out.push(line);
    }
    return out;
  }
  function splitLine(line) {
    let inQuotes = false;
    let nameEnd = -1;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === ":" && !inQuotes) {
        nameEnd = i;
        break;
      }
    }
    const head = nameEnd === -1 ? line : line.slice(0, nameEnd);
    const value = nameEnd === -1 ? "" : line.slice(nameEnd + 1);
    const parts = [];
    let cur = "";
    inQuotes = false;
    for (const ch of head) {
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (ch === ";" && !inQuotes) {
        parts.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
    }
    parts.push(cur);
    const name = (parts[0] || "").trim().toUpperCase();
    const params = {};
    for (const p of parts.slice(1)) {
      const eq = p.indexOf("=");
      if (eq > 0) params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim();
    }
    return { name, params, value };
  }
  function unescapeText(v) {
    return String(v).replace(/\\(.)/g, (m, c) => {
      if (c === "n" || c === "N") return "\n";
      if (c === "\\" || c === "," || c === ";") return c;
      return m;
    });
  }
  function escapeText(v) {
    return String(v).replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");
  }
  function codePointOctets(cp) {
    if (cp < 128) return 1;
    if (cp < 2048) return 2;
    if (cp < 65536) return 3;
    return 4;
  }
  function foldLine(line) {
    const out = [];
    let current = "";
    let octets = 0;
    for (let i = 0; i < line.length; ) {
      const cp = line.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      const chOctets = codePointOctets(cp);
      if (current !== "" && octets + chOctets > 75) {
        out.push(current);
        current = " ";
        octets = 1;
      }
      current += ch;
      octets += chOctets;
      i += ch.length;
    }
    if (current !== "") out.push(current);
    return out.join("\r\n");
  }
  var RE_ICS_DATE = /^(\d{4})(\d{2})(\d{2})$/;
  var RE_ICS_DATETIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z?$/;
  function parseICSDateValue(raw, paramDate) {
    if (typeof raw !== "string") return null;
    const dm = RE_ICS_DATE.exec(raw);
    if (dm) {
      if (paramDate === "DATE-TIME") return null;
      const date = `${dm[1]}-${dm[2]}-${dm[3]}`;
      if (!isValidCivilDate(date)) return null;
      return { kind: "date", date, time: null, utc: false };
    }
    const dtm = RE_ICS_DATETIME.exec(raw);
    if (dtm) {
      const date = `${dtm[1]}-${dtm[2]}-${dtm[3]}`;
      const time2 = `${dtm[4]}:${dtm[5]}`;
      if (!isValidCivilDate(date) || !isValidTime(time2)) return null;
      return { kind: "datetime", date, time: time2, utc: raw.endsWith("Z") };
    }
    return null;
  }
  function toICSDate(dateStr) {
    return dateStr.replace(/-/g, "");
  }
  function formatICSInstant(epochMs) {
    const d = new Date(Math.floor(epochMs / 6e4) * 6e4);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}00Z`;
  }
  function toStoredInstant(epochMs) {
    return formatInstant(epochMs);
  }
  function offsetLabel(minutes) {
    const sign = minutes < 0 ? "-" : "+";
    const abs = Math.abs(minutes);
    return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  }
  function resolveZoneFromTZID(tzid, vtimezoneOffsets, fallback, notes) {
    if (tzid) {
      if (isValidZone(tzid)) return tzid;
      const off = vtimezoneOffsets.get(String(tzid).toUpperCase());
      if (off !== void 0) {
        notes.push(`TZID \u201C${tzid}\u201D is not an IANA zone; its VTIMEZONE offset (${offsetLabel(off)}) was used as a fixed zone.`);
        return fixedOffsetZone(off);
      }
      notes.push(`TZID \u201C${tzid}\u201D is unknown and carries no VTIMEZONE offset; \u201C${fallback}\u201D was used instead.`);
      return fallback;
    }
    return fallback;
  }
  function collectVTimezones(components) {
    const offsets = /* @__PURE__ */ new Map();
    for (const comp of components.filter((c) => c.name === "VTIMEZONE")) {
      let tzid = null;
      for (const p of flatten(comp)) if (p.name === "TZID" && p.value) tzid = String(p.value).toUpperCase();
      for (const p of comp.props) {
        if (p.name !== "__component__" || p.value.name !== "STANDARD" || !tzid || offsets.has(tzid)) continue;
        let fromSeen = false;
        for (const sp of flatten(p.value)) {
          if (sp.name === "TZOFFSETFROM") fromSeen = true;
          else if (sp.name === "TZOFFSETTO" && fromSeen) {
            const m = /^([+-])(\d{2})(\d{2})$/.exec(String(sp.value));
            if (m) offsets.set(tzid, (Number(m[2]) * 60 + Number(m[3])) * (m[1] === "-" ? -1 : 1));
            break;
          }
        }
      }
    }
    return offsets;
  }
  var RE_STRICT_INT = /^\d+$/;
  var RE_SIGNED_INT = /^[+-]?\d+$/;
  var RE_UNTIL_DATE = /^(\d{4})(\d{2})(\d{2})$/;
  var RE_UNTIL_UTC = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
  var WIRE_RULE_KEY = Object.freeze({
    FREQ: "freq",
    INTERVAL: "interval",
    BYDAY: "byDay",
    WKST: "wkst",
    COUNT: "count",
    UNTIL: "until",
    BYMONTHDAY: "byMonthDay",
    BYMONTH: "byMonth",
    BYSETPOS: "bySetPos",
    BYYEARDAY: "byYearDay",
    BYWEEKNO: "byWeekNo",
    BYHOUR: "byHour",
    BYMINUTE: "byMinute",
    BYSECOND: "bySecond"
  });
  function parseRRule(value) {
    const fail = (reason) => ({ ok: false, reason });
    const seen = /* @__PURE__ */ new Set();
    const parts = {};
    for (const chunk of String(value).split(";")) {
      const eq = chunk.indexOf("=");
      if (eq <= 0) return fail(`malformed RRULE part "${chunk}"`);
      const key = chunk.slice(0, eq).trim().toUpperCase();
      if (!key) return fail(`malformed RRULE part "${chunk}"`);
      if (seen.has(key)) return fail(`duplicate RRULE part ${key}`);
      seen.add(key);
      const raw = chunk.slice(eq + 1).trim();
      if (key === "FREQ") {
        parts.freq = raw.toLowerCase();
      } else if (key === "INTERVAL" || key === "COUNT") {
        if (!RE_STRICT_INT.test(raw)) return fail(`${key}="${raw}" is not a plain positive integer`);
        parts[WIRE_RULE_KEY[key]] = Number(raw);
      } else if (key === "BYMONTH") {
        const months = [];
        for (const token of raw.split(",")) {
          const t = token.trim();
          if (!RE_STRICT_INT.test(t)) return fail(`BYMONTH="${raw}" contains non-integer token "${t}"`);
          months.push(Number(t));
        }
        parts.byMonth = months;
      } else if (key === "BYMONTHDAY") {
        const days = [];
        for (const token of raw.split(",")) {
          const t = token.trim();
          if (!RE_SIGNED_INT.test(t)) return fail(`BYMONTHDAY="${raw}" contains non-integer token "${t}"`);
          days.push(Number(t));
        }
        parts.byMonthDay = days;
      } else if (key === "BYDAY") {
        const days = [];
        for (const token of raw.split(",")) {
          const t = token.trim();
          if (t === "") return fail("empty BYDAY token");
          days.push(t);
        }
        parts.byDay = days;
      } else if (key === "WKST") {
        parts.wkst = raw.toUpperCase();
      } else if (key === "UNTIL") {
        const dm = RE_UNTIL_DATE.exec(raw);
        const um = RE_UNTIL_UTC.exec(raw);
        if (dm) {
          parts.until = `${dm[1]}-${dm[2]}-${dm[3]}`;
        } else if (um) {
          parts.until = `${um[1]}-${um[2]}-${um[3]}T${um[4]}:${um[5]}:${um[6]}Z`;
        } else if (/\d{8}T/.test(raw) || /[+-]\d{2}/.test(raw) || /Z$/i.test(raw)) {
          return fail(`UNTIL="${raw}" is a local date-time; only UTC (\u2026Z) cutoffs or plain dates are supported`);
        } else {
          return fail(`malformed UNTIL "${raw}"`);
        }
      } else {
        parts[WIRE_RULE_KEY[key] ?? key] = raw;
      }
    }
    return { ok: true, parts };
  }
  var RE_DURATION = /^([+-])?P(?:(\d+)W|(?=\d|T\d)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/;
  function parseDuration(value) {
    const m = RE_DURATION.exec(String(value).trim().toUpperCase());
    if (!m) return null;
    return {
      sign: m[1] === "-" ? -1 : 1,
      days: Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0),
      ms: ((Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0)) * 60 + Number(m[6] ?? 0)) * 1e3
    };
  }
  function addDuration(startMs, dur, zone) {
    let ms = startMs;
    if (dur.days !== 0) {
      const c = instantToCivil(startMs, zone);
      ms = civilToInstant(addDays(c.date, dur.sign * dur.days), c.time, zone).epochMs;
    }
    return ms + dur.sign * dur.ms;
  }
  function allDayEndFromDuration(startDate, dur) {
    if (!dur || dur.sign < 0 || dur.ms !== 0 || dur.days < 1) return null;
    return addDays(startDate, dur.days - 1);
  }
  function collectComponents(lines, note) {
    const roots = [];
    const stack = [];
    const current = () => stack[stack.length - 1];
    for (const line of lines) {
      if (line.trim() === "") continue;
      const parsed = splitLine(line);
      if (!parsed || !parsed.name) continue;
      if (parsed.name === "BEGIN") {
        const comp = { name: String(parsed.value).trim().toUpperCase(), props: [] };
        if (stack.length === 0) roots.push(comp);
        else current().props.push({ name: "__component__", value: comp });
        stack.push(comp);
      } else if (parsed.name === "END") {
        const expected = String(parsed.value).trim().toUpperCase();
        const top = current();
        if (top && top.name === expected) stack.pop();
        else note("ics_bad_end", `END:${expected} does not close an open component${top ? ` (${top.name} is open)` : " (nothing is open)"}; the line was ignored.`);
      } else if (stack.length > 0) {
        current().props.push(parsed);
      }
    }
    return roots;
  }
  function flatten(comp) {
    return comp.props.filter((p) => p.name !== "__component__");
  }
  function children(comp, name) {
    return comp.props.filter((p) => p.name === "__component__" && p.value.name === name).map((p) => p.value);
  }
  function allComponents(comp) {
    const out = [];
    const stack = [];
    for (let i = comp.props.length - 1; i >= 0; i -= 1) {
      const p = comp.props[i];
      if (p.name === "__component__") stack.push(p.value);
    }
    while (stack.length > 0) {
      const c = stack.pop();
      out.push(c);
      for (let i = c.props.length - 1; i >= 0; i -= 1) {
        const p = c.props[i];
        if (p.name === "__component__") stack.push(p.value);
      }
    }
    return out;
  }
  function prop(props, name) {
    return props.find((p) => p.name === name) ?? null;
  }
  function propAll(props, name) {
    return props.filter((p) => p.name === name);
  }
  function parseICS(text, options = {}) {
    if (typeof text !== "string") {
      throw new CalendarError("INVALID_DOCUMENT", "ICS import expects a string of ICS content.");
    }
    const defaultZone = options.defaultZone ?? "UTC";
    if (!isValidZone(defaultZone)) {
      throw new CalendarError("INVALID_ZONE", `Unknown default time zone \u201C${defaultZone}\u201D.`, { zone: defaultZone });
    }
    const issues = [];
    const note = (code, message) => issues.push({ level: "issue", code, message });
    const notice2 = (code, message) => issues.push({ level: "notice", code, message });
    const components = collectComponents(unfold(text), note);
    const cal = components.find((c) => c.name === "VCALENDAR");
    if (!cal) {
      throw new CalendarError("INVALID_DOCUMENT", "No VCALENDAR component found \u2014 is this an ICS file?");
    }
    const nested = allComponents(cal);
    const vtimezoneOffsets = collectVTimezones(nested);
    const events = [];
    const tasks = [];
    const exceptions = [];
    const categoriesUsed = [];
    let alarmsSeen = 0;
    const ctxBase = { events, tasks, exceptions, categoriesUsed, note, notice: notice2, defaultZone, vtimezoneOffsets, onAlarm: () => {
      alarmsSeen += 1;
    } };
    for (const comp of nested) {
      if (comp.name === "VEVENT") parseComponent(comp, "event", ctxBase);
      else if (comp.name === "VTODO") parseComponent(comp, "task", ctxBase);
    }
    const parentOf = /* @__PURE__ */ new Map();
    for (const c of nested) {
      for (const p of c.props) {
        if (p.name === "__component__") parentOf.set(p.value, c);
      }
    }
    for (const comp of nested) {
      if (comp.name === "VJOURNAL") notice2("ics_unsupported_component", "VJOURNAL components are not imported (the planner has no journal).");
      else if (comp.name === "VTODO" || comp.name === "VEVENT" || comp.name === "VALARM") {
      } else if (comp.name !== "VTIMEZONE") {
        if ((comp.name === "STANDARD" || comp.name === "DAYLIGHT") && parentOf.get(comp)?.name === "VTIMEZONE") continue;
        notice2("ics_unsupported_component", `${comp.name} components are not imported.`);
      }
    }
    if (alarmsSeen > 0) {
      notice2("ics_unsupported_alarm", `${alarmsSeen} reminder alarm${alarmsSeen === 1 ? "" : "s"} (VALARM) skipped \u2014 the planner has no reminders.`);
    }
    return { events, tasks, exceptions, categoriesUsed, issues };
  }
  function parseComponent(comp, kind, ctx) {
    const { note, notice: notice2, defaultZone, vtimezoneOffsets } = ctx;
    const props = flatten(comp);
    const isEvent = kind === "event";
    const label = isEvent ? "event" : "task";
    const uidProp = prop(props, "UID");
    const uid = uidProp ? unescapeText(String(uidProp.value)).trim() : "";
    const summaryProp = prop(props, "SUMMARY");
    const summary = summaryProp ? unescapeText(String(summaryProp.value)) : "";
    if (!uid) {
      note("ics_missing_uid", `${label === "event" ? "An" : "A"} ${label} without UID${summary ? ` (\u201C${summary}\u201D)` : ""} was skipped.`);
      return;
    }
    const ident = summary ? `\u201C${summary}\u201D` : uid;
    const status = String(prop(props, "STATUS")?.value ?? "CONFIRMED").trim().toUpperCase();
    const recIdProp = prop(props, "RECURRENCE-ID");
    if (status === "CANCELLED" && !recIdProp) {
      notice2("ics_cancelled", `Cancelled ${label} ${ident} skipped.`);
      return;
    }
    for (const p of props) {
      if (UNSUPPORTED_REPORTED.has(p.name)) {
        notice2("ics_unsupported_property", `${p.name} on ${label} ${ident} is not imported (it has no counterpart in the planner's data model).`);
      }
    }
    const catProp = prop(props, "CATEGORIES");
    const categoryNames = [];
    if (catProp) {
      const raw = String(catProp.value);
      const chunks = [];
      let cur = "";
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] === "\\" && i + 1 < raw.length) {
          cur += raw[i] + raw[i + 1];
          i += 1;
          continue;
        }
        if (raw[i] === ",") {
          chunks.push(cur);
          cur = "";
          continue;
        }
        cur += raw[i];
      }
      chunks.push(cur);
      for (const chunk of chunks) {
        const name = unescapeText(chunk.trim());
        if (name && !categoryNames.includes(name)) categoryNames.push(name);
      }
      if (categoryNames.length > 0) ctx.categoriesUsed.push(...categoryNames);
    }
    let title = summary.trim();
    if (title === "") {
      title = "(untitled)";
      notice2("ics_untitled", `${label} ${ident}: no SUMMARY; the item is titled \u201C(untitled)\u201D.`);
    } else if (title.length > 200) {
      title = `${title.slice(0, 199)}\u2026`;
      notice2("ics_title_truncated", `${label} ${ident}: the title was longer than 200 characters and was shortened.`);
    }
    const item = { title, uid };
    const descProp = prop(props, "DESCRIPTION");
    if (descProp) item.description = unescapeText(String(descProp.value));
    const locProp = prop(props, "LOCATION");
    if (locProp) {
      const loc = unescapeText(String(locProp.value)).trim().slice(0, 500);
      if (loc) item.location = loc;
    }
    const urlProp = prop(props, "URL");
    if (urlProp) {
      const u = String(urlProp.value).trim().slice(0, 2e3);
      if (/^(https?:\/\/|mailto:)/i.test(u)) item.url = u;
    }
    if (isEvent && !recIdProp) {
      if (status === "TENTATIVE") item.status = "tentative";
      const transp = String(prop(props, "TRANSP")?.value ?? "").trim().toUpperCase();
      if (transp === "TRANSPARENT") item.transp = "transparent";
    }
    const alarmReminders = [];
    const alarmSeen = /* @__PURE__ */ new Set();
    for (const alarm of children(comp, "VALARM")) {
      const mins = parseValarmMinutes(alarm);
      if (mins === null) {
        if (ctx.onAlarm) ctx.onAlarm();
      } else if (!alarmSeen.has(mins)) {
        alarmSeen.add(mins);
        alarmReminders.push({ minutes: mins });
      }
    }
    if (alarmReminders.length > 0) {
      alarmReminders.sort((a, b) => a.minutes - b.minutes);
      item.reminders = alarmReminders.slice(0, 20);
    }
    const orgProp = prop(props, "ORGANIZER");
    const organizer = orgProp ? parsePerson(orgProp, false) : null;
    const attendees = propAll(props, "ATTENDEE").map((p) => parsePerson(p, true)).filter(Boolean);
    if (organizer || attendees.length > 0) {
      item.ics = {
        ...organizer ? { organizer } : {},
        ...attendees.length > 0 ? { attendees } : {}
      };
    }
    if (categoryNames.length > 0) item.categoryNames = categoryNames;
    if (recIdProp) {
      parseOverrideComponent(comp, { kind, ident, uid, recIdProp, tzid: prop(props, "TZID")?.value ?? null, item, ctx, status, props });
      return;
    }
    let rule = null;
    const rruleProps = propAll(props, "RRULE");
    if (rruleProps.length > 1) {
      note("ics_multiple_rrule", `${label} ${ident} carries ${rruleProps.length} RRULEs; the recurrence was not imported and the item was kept as a one-off.`);
    } else if (rruleProps.length === 1) {
      const parsed = parseRRule(rruleProps[0].value);
      if (parsed.ok) rule = parsed.parts;
      else note("ics_unsupported_rrule", `${label} ${ident}: RRULE not imported (${parsed.reason}).`);
    }
    const ctxProps = { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice: notice2, label, isEvent, item, status };
    if (isEvent) buildEvent(comp, ctxProps);
    else buildTask(comp, ctxProps);
    if (!ctxProps.skip) (isEvent ? ctx.events : ctx.tasks).push(item);
    const collectDateList = (propName, field, badCode) => {
      for (const p of propAll(props, propName)) {
        const propTzid = p.params?.TZID ?? null;
        const zone = item.zone ?? defaultZone;
        let srcZone = zone;
        if (propTzid) {
          const tzNotes = [];
          srcZone = resolveZoneFromTZID(propTzid, vtimezoneOffsets, zone, tzNotes);
          for (const msg of tzNotes) notice2("ics_tz_fallback", `${label} ${ident}: ${propName} ${msg}`);
        }
        for (const raw of String(p.value).split(",")) {
          const v = raw.trim();
          if (!v) continue;
          const ev = parseICSDateValue(v, p.params?.["VALUE"]);
          if (!ev) {
            notice2(badCode, `${label} ${ident}: ${propName} \u201C${v}\u201D is malformed and was skipped.`);
            continue;
          }
          if (ev.kind === "date") {
            pushUnique(item, field, ev.date);
            continue;
          }
          if (ev.utc) {
            const civil = instantToCivil(Date.parse(`${ev.date}T${ev.time}:00Z`), zone);
            pushUnique(item, field, `${civil.date}T${civil.time}`);
          } else if (propTzid && srcZone !== zone) {
            const ms = civilToInstant(ev.date, ev.time, srcZone).epochMs;
            const civil = instantToCivil(ms, zone);
            pushUnique(item, field, `${civil.date}T${civil.time}`);
          } else {
            pushUnique(item, field, `${ev.date}T${ev.time}`);
          }
        }
      }
    };
    collectDateList("EXDATE", "exdates", "ics_bad_exdate");
    collectDateList("RDATE", "rdates", "ics_bad_rdate");
  }
  function pushUnique(item, field, value) {
    item[field] = item[field] ?? [];
    if (!item[field].includes(value)) item[field].push(value);
  }
  function quoteParam(value) {
    const s = String(value ?? "").replace(/[\r\n"]/g, "");
    return /[;:,]/.test(s) ? `"${s}"` : s;
  }
  function parseValarmMinutes(alarmComp) {
    const trig = prop(flatten(alarmComp), "TRIGGER");
    if (!trig) return null;
    const val = String(trig.value).trim().toUpperCase();
    if (val === "PT0S" || val === "-PT0S" || val === "PT0M" || val === "-PT0M") return 0;
    const m = /^-P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(val);
    if (!m) return null;
    const mins = Number(m[1] || 0) * 7 * 1440 + Number(m[2] || 0) * 1440 + Number(m[3] || 0) * 60 + Number(m[4] || 0) + Math.round(Number(m[5] || 0) / 60);
    return mins >= 0 && mins <= 40320 ? mins : null;
  }
  function parsePerson(p, isAttendee) {
    const rawVal = String(p.value ?? "").trim();
    if (!rawVal) return null;
    const email = rawVal.replace(/^mailto:/i, "").trim();
    if (!email) return null;
    const out = { email };
    const cn = p.params?.CN ? unescapeText(String(p.params.CN)).trim() : "";
    if (cn) out.name = cn;
    if (isAttendee && p.params?.PARTSTAT) {
      const ps = String(p.params.PARTSTAT).trim().toUpperCase();
      if (ps) out.partstat = ps;
    }
    return out;
  }
  function parseOverrideComponent(comp, a) {
    const { kind, ident, uid, recIdProp, item, ctx, status, props } = a;
    const { note, notice: notice2, defaultZone, vtimezoneOffsets } = ctx;
    const isEvent = kind === "event";
    const rv = parseICSDateValue(recIdProp.value, recIdProp.params?.["VALUE"]);
    if (!rv) {
      note("ics_bad_recurrence_id", `${kind} ${ident}: RECURRENCE-ID \u201C${recIdProp.value}\u201D is malformed; the exception was skipped.`);
      return;
    }
    const key = rv.kind === "date" ? rv.date : `${rv.date}T${rv.time}`;
    const keyUtc = rv.utc === true;
    const keyMs = keyUtc ? Date.parse(`${rv.date}T${rv.time}:00Z`) : null;
    let floatingStart = null;
    if (status === "CANCELLED") {
      ctx.exceptions.push({ uid, kind, key, allDay: rv.kind === "date", cancelled: true, keyUtc, keyMs });
      return;
    }
    const zoneNotes = [];
    const patch = {};
    const dtstartProp = prop(props, "DTSTART");
    const dtendProp = prop(props, "DTEND");
    if (isEvent) {
      const startProp = dtstartProp ?? recIdProp;
      const startParsed = dtstartProp ? parseICSDateValue(dtstartProp.value, dtstartProp.params?.["VALUE"]) : null;
      if (dtstartProp && !startParsed) {
        note("ics_bad_dtstart", `${ident}: malformed DTSTART on the exception; the RECURRENCE-ID occurrence time was kept.`);
      }
      const start = startParsed ?? rv;
      const allDay = rv.kind === "date" || startProp.params?.["VALUE"] === "DATE";
      if (allDay) {
        patch.allDay = true;
        patch.start = start.date;
        const dtend = dtendProp ? parseICSDateValue(dtendProp.value, dtendProp.params?.["VALUE"]) : null;
        const durProp = dtendProp ? null : prop(props, "DURATION");
        const durEnd = durProp ? allDayEndFromDuration(start.date, parseDuration(durProp.value)) : null;
        if (durProp && !durEnd) {
          notice2("ics_bad_duration", `${ident}: DURATION \u201C${durProp.value}\u201D on the exception is not a whole number of days; one day was assumed.`);
        }
        patch.end = dtend ? addDays(dtend.date, -1) : durEnd ?? start.date;
        if (patch.end < patch.start) patch.end = patch.start;
      } else {
        const tzid = startProp.params?.TZID ?? recIdProp.params?.TZID ?? a.tzid;
        const z = start.utc ? "UTC" : resolveZoneFromTZID(tzid, vtimezoneOffsets, defaultZone, zoneNotes);
        const startMs = start.utc ? Date.parse(`${start.date}T${start.time}:00Z`) : civilToInstant(start.date, start.time, z).epochMs;
        if (!start.utc && !tzid) {
          floatingStart = { date: start.date, time: start.time };
        }
        let endMs;
        if (dtendProp) {
          const dtend = parseICSDateValue(dtendProp.value, dtendProp.params?.["VALUE"]);
          if (!dtend || dtend.kind !== "datetime") {
            notice2("ics_bad_dtend", `${ident}: malformed DTEND on the exception ignored.`);
          } else if (dtend.utc) endMs = Date.parse(`${dtend.date}T${dtend.time}:00Z`);
          else {
            const ez = resolveZoneFromTZID(dtendProp.params?.TZID ?? startProp.params?.TZID ?? a.tzid, vtimezoneOffsets, z, zoneNotes);
            endMs = civilToInstant(dtend.date, dtend.time, ez).epochMs;
          }
        }
        if (endMs === void 0) {
          const durProp = prop(props, "DURATION");
          const dur = durProp ? parseDuration(durProp.value) : null;
          endMs = dur ? addDuration(startMs, dur, z) : startMs + 60 * 6e4;
          if (!dur) {
            if (durProp) notice2("ics_bad_duration", `${ident}: DURATION \u201C${durProp.value}\u201D on the exception is malformed; a 1-hour default was assumed.`);
            else notice2("ics_no_end", `${ident}: the exception has no DTEND or DURATION; a 1-hour default was assumed.`);
          }
        }
        patch.start = toStoredInstant(startMs);
        patch.end = toStoredInstant(endMs);
      }
    } else {
      const dueProp = prop(props, "DUE") ?? dtstartProp ?? recIdProp;
      const due = parseICSDateValue(dueProp.value, dueProp.params?.["VALUE"]);
      if (!due) {
        note("ics_bad_due", `${ident}: malformed due value on the exception ignored.`);
      } else if (due.kind === "date") {
        patch.due = due.date;
      } else {
        const tzid = dueProp.params?.TZID ?? a.tzid;
        const z = due.utc ? "UTC" : resolveZoneFromTZID(tzid, vtimezoneOffsets, defaultZone, zoneNotes);
        patch.due = toStoredInstant(due.utc ? Date.parse(`${due.date}T${due.time}:00Z`) : civilToInstant(due.date, due.time, z).epochMs);
        if (!due.utc && !tzid) floatingStart = { date: due.date, time: due.time };
      }
    }
    const sumProp = prop(props, "SUMMARY");
    if (sumProp) patch.title = unescapeText(String(sumProp.value));
    const descProp = prop(props, "DESCRIPTION");
    if (descProp) patch.description = unescapeText(String(descProp.value));
    for (const n of zoneNotes) notice2("ics_tzid_fallback", n);
    ctx.exceptions.push({ uid, kind, key, allDay: rv.kind === "date", cancelled: false, patch, keyUtc, keyMs, floatingStart });
  }
  function buildEvent(comp, a) {
    const { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice: notice2, item } = a;
    const dtstartProp = prop(props, "DTSTART");
    const dtstart = dtstartProp ? parseICSDateValue(dtstartProp.value, dtstartProp.params?.["VALUE"]) : null;
    if (!dtstart) {
      note("ics_missing_dtstart", `event ${ident} has no usable DTSTART and was skipped.`);
      a.skip = true;
      return;
    }
    const allDay = dtstart.kind === "date" || dtstartProp.params?.["VALUE"] === "DATE";
    if (allDay) {
      item.allDay = true;
      item.start = dtstart.date;
      const dtendProp2 = prop(props, "DTEND");
      let end = dtstart.date;
      if (dtendProp2) {
        const dtend = parseICSDateValue(dtendProp2.value, dtendProp2.params?.["VALUE"]);
        if (!dtend) notice2("ics_bad_dtend", `${ident}: malformed DTEND ignored.`);
        else {
          if (dtend.kind === "datetime") notice2("ics_mixed_allday", `${ident}: DTEND is a date-time on an all-day DTSTART; its time was dropped.`);
          end = addDays(dtend.date, -1);
        }
      } else {
        const durProp = prop(props, "DURATION");
        if (durProp) {
          const durEnd = allDayEndFromDuration(dtstart.date, parseDuration(durProp.value));
          if (durEnd) end = durEnd;
          else notice2("ics_bad_duration", `${ident}: DURATION \u201C${durProp.value}\u201D is not a whole number of days for an all-day event; one day was assumed.`);
        }
      }
      if (end < item.start) {
        notice2("ics_bad_span", `${ident}: DTEND is not after DTSTART; the all-day event's end was set to its start.`);
        end = item.start;
      }
      item.end = end;
      if (rule) {
        applyImportedRule(item, rule, { date: item.start, time: null }, null, {}, { ident, note, notice: notice2 });
      }
      return;
    }
    let zone;
    if (dtstart.utc) zone = "UTC";
    else if (dtstartProp.params?.TZID) zone = resolveZoneFromTZID(dtstartProp.params.TZID, vtimezoneOffsets, defaultZone, a.zoneNotes = []);
    else {
      zone = defaultZone;
      notice2("ics_floating_time", `${ident}: DTSTART has no timezone; \u201C${defaultZone}\u201D assumed.`);
    }
    item.zone = zone;
    const startMs = dtstart.utc ? Date.parse(`${dtstart.date}T${dtstart.time}:00Z`) : civilToInstant(dtstart.date, dtstart.time, zone).epochMs;
    item.start = toStoredInstant(startMs);
    let endMs;
    const dtendProp = prop(props, "DTEND");
    if (dtendProp) {
      const dtend = parseICSDateValue(dtendProp.value, dtendProp.params?.["VALUE"]);
      if (!dtend || dtend.kind !== "datetime") notice2("ics_bad_dtend", `${ident}: malformed DTEND ignored.`);
      else if (dtend.utc) endMs = Date.parse(`${dtend.date}T${dtend.time}:00Z`);
      else {
        const ez = resolveZoneFromTZID(dtendProp.params?.TZID ?? dtstartProp.params?.TZID ?? null, vtimezoneOffsets, zone, a.zoneNotes);
        if (ez !== zone) notice2("ics_mixed_zones", `${ident}: DTEND is in \u201C${ez}\u201D while DTSTART is in \u201C${zone}\u201D; both are kept as instants.`);
        endMs = civilToInstant(dtend.date, dtend.time, ez).epochMs;
      }
    }
    if (endMs === void 0) {
      const durProp = prop(props, "DURATION");
      const dur = durProp ? parseDuration(durProp.value) : null;
      if (dur) endMs = addDuration(startMs, dur, zone);
      else {
        endMs = startMs + 60 * 6e4;
        if (durProp) notice2("ics_bad_duration", `${ident}: DURATION \u201C${durProp.value}\u201D is malformed; a 1-hour default was assumed.`);
        else notice2("ics_no_end", `${ident}: no DTEND or DURATION; a 1-hour default was assumed.`);
      }
    }
    if (Math.floor(endMs / 6e4) <= Math.floor(startMs / 6e4)) {
      notice2("ics_bad_span", `${ident}: DTEND is not after DTSTART; the event was given a 60-minute span.`);
      endMs = startMs + 60 * 6e4;
    }
    item.end = toStoredInstant(endMs);
    if (rule) {
      const s = instantToCivil(startMs, zone);
      const e = instantToCivil(endMs, zone);
      applyImportedRule(
        item,
        rule,
        { date: s.date, time: s.time },
        zone,
        { localStart: `${s.date}T${s.time}`, localEnd: `${e.date}T${e.time}` },
        { ident, note, notice: notice2 }
      );
    }
    for (const n of a.zoneNotes ?? []) notice2("ics_tzid_fallback", n);
  }
  function buildTask(comp, a) {
    const { props, rule, ident, defaultZone, vtimezoneOffsets, note, notice: notice2, item, status } = a;
    if (status === "COMPLETED") {
      item.done = true;
      const completedProp = prop(props, "COMPLETED");
      if (completedProp) {
        const cv = parseICSDateValue(completedProp.value, completedProp.params?.["VALUE"]);
        if (cv && cv.kind === "datetime") {
          item.doneAt = cv.utc ? toStoredInstant(Date.parse(`${cv.date}T${cv.time}:00Z`)) : toStoredInstant(civilToInstant(cv.date, cv.time, defaultZone).epochMs);
        } else {
          notice2("ics_bad_completed", `${ident}: malformed COMPLETED; the completion timestamp was not stored.`);
        }
      } else {
        notice2("ics_no_completed", `${ident}: marked COMPLETED without a COMPLETED timestamp.`);
      }
      if (rule) {
        notice2("ics_recurring_completion", `${ident}: a repeating task's completion is per-occurrence in the planner; ICS has a single series-level COMPLETED, so no occurrence is marked done (done/doneAt are kept on the item).`);
      }
    }
    const percent = prop(props, "PERCENT");
    if (percent) notice2("ics_percent", `${ident}: PERCENT=${percent.value} ignored \u2014 the planner has no percent-complete.`);
    const dueOnly = prop(props, "DUE");
    const startOnly = prop(props, "DTSTART");
    if (dueOnly && startOnly) {
      notice2("ics_task_start", `${ident}: VTODO has both DTSTART and DUE; the planner stores only a due date.`);
    } else if (startOnly && !dueOnly) {
      notice2("ics_task_due_from_start", `${ident}: VTODO has DTSTART but no DUE; the planner stores only a due date, so the start was used as the due.`);
    }
    const dueProp = dueOnly ?? startOnly;
    if (!dueProp) {
      notice2("ics_task_no_due", `${ident}: no DUE or DTSTART; doc normalize will place it on today.`);
      if (rule) {
        note("ics_recurring_no_due", `${ident}: a recurring task without a due date cannot anchor its rule; the rule was dropped.`);
        return;
      }
      return;
    }
    const due = parseICSDateValue(dueProp.value, dueProp.params?.["VALUE"]);
    if (!due) {
      note("ics_bad_due", `${ident}: malformed ${dueProp.name} \u201C${dueProp.value}\u201D ignored.`);
      return;
    }
    if (due.kind === "date") {
      item.due = due.date;
      if (rule) {
        applyImportedRule(item, rule, { date: item.due, time: null }, null, {}, { ident, note, notice: notice2 });
      }
      return;
    }
    let zone;
    if (due.utc) zone = "UTC";
    else if (dueProp.params?.TZID) zone = resolveZoneFromTZID(dueProp.params.TZID, vtimezoneOffsets, defaultZone, a.zoneNotes = []);
    else {
      zone = defaultZone;
      notice2("ics_floating_time", `${ident}: due time has no timezone; \u201C${defaultZone}\u201D assumed.`);
    }
    const dueMs = due.utc ? Date.parse(`${due.date}T${due.time}:00Z`) : civilToInstant(due.date, due.time, zone).epochMs;
    item.zone = zone;
    item.due = toStoredInstant(dueMs);
    if (rule) {
      const dc = instantToCivil(dueMs, zone);
      applyImportedRule(
        item,
        rule,
        { date: dc.date, time: dc.time },
        zone,
        { localDue: `${dc.date}T${dc.time}` },
        { ident, note, notice: notice2 }
      );
    }
    for (const n of a.zoneNotes ?? []) notice2("ics_tzid_fallback", n);
  }
  function applyImportedRule(item, wireParts, anchor, zone, anchorKeys, { ident, note, notice: notice2 }) {
    const title = item.title || ident;
    const refuse = (message) => {
      note("ics_unsupported_rrule", `${title}: RRULE not imported (${message}); the item was kept as a one-off.`);
      delete item.recurrence;
    };
    let checked;
    try {
      checked = checkRule(wireParts, anchor);
    } catch (e) {
      refuse(e instanceof CalendarError ? e.message : String(e));
      return;
    }
    const fatal = checked.problems.find((p) => p.fatal);
    if (fatal || checked.rule === null) {
      refuse(fatal ? fatal.message : "the rule could not be checked");
      return;
    }
    for (const p of checked.problems) {
      if (!p.fatal) notice2(`ics_${p.code}`, `${title}: ${p.message}`);
    }
    let compiled2;
    try {
      compiled2 = compileRule(checked.rule, anchor, zone);
    } catch (e) {
      refuse(e instanceof CalendarError ? e.message : String(e));
      return;
    }
    const zoneFatal = compiled2.problems.find((p) => p.fatal);
    if (zoneFatal) {
      refuse(zoneFatal.message);
      return;
    }
    if (anchor.time !== null && typeof checked.rule.until === "string" && checked.rule.until.length === 10) {
      notice2("ics_bad_until", `${title}: UNTIL is date-only on a timed series; it was kept as the civil end date ${checked.rule.until}.`);
    }
    item.recurrence = { ...checked.rule, ...anchorKeys };
  }
  function serializeICS(doc, options = {}) {
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.events) || !Array.isArray(doc.tasks)) {
      throw new CalendarError("INVALID_DOCUMENT", "ICS export needs a planner document with `events` and `tasks` arrays.");
    }
    const now = options.now ?? Date.now();
    const stamp = formatICSInstant(now);
    const warnings = [];
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:${PRODID}`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH"];
    const tz = doc.settings?.timezone;
    if (tz && isValidZone(tz)) lines.push(`X-WR-TIMEZONE:${tz}`);
    else if (tz) warnings.push(`settings.timezone \u201C${tz}\u201D is not an IANA zone; X-WR-TIMEZONE omitted.`);
    const categories = Array.isArray(doc.categories) ? doc.categories : [];
    const calendarZone = tz && isValidZone(tz) ? tz : "UTC";
    const orderedEvents = [...doc.events].sort((a, b) => String(a.start).localeCompare(String(b.start)));
    const orderedTasks = [...doc.tasks].sort((a, b) => String(a.due ?? "").localeCompare(String(b.due ?? "")));
    const uids = assignExportUids(orderedEvents, orderedTasks, warnings);
    const ctx = { stamp, warnings, categories, calendarZone, uids };
    for (const item of orderedEvents) lines.push(...serializeItem(item, "event", ctx));
    for (const item of orderedTasks) lines.push(...serializeItem(item, "task", ctx));
    lines.push("END:VCALENDAR");
    return { text: lines.map(foldLine).join("\r\n") + "\r\n", warnings };
  }
  function exportZone(item, warnings, label) {
    const zone = item.zone;
    if (zone && isValidZone(zone) && !/^[+-]\d{2}:\d{2}$/.test(zone)) return zone;
    if (zone) warnings.push(`${label} \u201C${item.title}\u201D: zone \u201C${zone}\u201D is not an IANA name; its times exported as UTC.`);
    else warnings.push(`${label} \u201C${item.title}\u201D: no zone stored; its times exported as UTC.`);
    return null;
  }
  var DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
  function icsLocalValue(key) {
    return DATE_ONLY.test(key) ? toICSDate(key) : `${toICSDate(key.slice(0, 10))}T${key.slice(11, 16).replace(":", "")}00`;
  }
  function dueLine(value, zone) {
    if (DATE_ONLY.test(value)) return `DUE;VALUE=DATE:${toICSDate(value)}`;
    if (zone) {
      const d = instantToCivil(parseInstant(value), zone);
      return `DUE;TZID=${zone}:${toICSDate(d.date)}T${d.time.replace(":", "")}00`;
    }
    return `DUE:${formatICSInstant(parseInstant(value))}`;
  }
  function startEndLines(item, start, end, zone) {
    const lines = [];
    const allDay = DATE_ONLY.test(start) || DATE_ONLY.test(end);
    if (allDay) {
      const s = DATE_ONLY.test(start) ? start : start.slice(0, 10);
      const e = DATE_ONLY.test(end) ? end : end.slice(0, 10);
      lines.push(`DTSTART;VALUE=DATE:${toICSDate(s)}`);
      lines.push(`DTEND;VALUE=DATE:${toICSDate(addDays(e, 1))}`);
      return lines;
    }
    if (zone) {
      const s = instantToCivil(parseInstant(start), zone);
      const e = instantToCivil(parseInstant(end), zone);
      lines.push(`DTSTART;TZID=${zone}:${toICSDate(s.date)}T${s.time.replace(":", "")}00`);
      lines.push(`DTEND;TZID=${zone}:${toICSDate(e.date)}T${e.time.replace(":", "")}00`);
    } else {
      lines.push(`DTSTART:${formatICSInstant(parseInstant(start))}`);
      lines.push(`DTEND:${formatICSInstant(parseInstant(end))}`);
    }
    return lines;
  }
  function exportUid(item) {
    const env = item.ics;
    if (env && typeof env === "object" && !Array.isArray(env) && typeof env.uid === "string") {
      const uid = env.uid.trim();
      if (uid) return uid;
    }
    return item.id;
  }
  function uidLine(item, uids) {
    const uid = uids?.has(item.id) ? uids.get(item.id) : exportUid(item);
    return `UID:${escapeText(uid)}`;
  }
  function assignExportUids(orderedEvents, orderedTasks, warnings) {
    const uids = /* @__PURE__ */ new Map();
    const used = /* @__PURE__ */ new Set();
    const assign = (item, label) => {
      const candidate = exportUid(item);
      const encoded = escapeText(candidate);
      if (!used.has(encoded)) {
        used.add(encoded);
        uids.set(item.id, candidate);
        return;
      }
      let fallback = String(item.id);
      let n = 2;
      while (used.has(escapeText(fallback))) {
        fallback = `${item.id}_${n}`;
        n += 1;
      }
      used.add(escapeText(fallback));
      uids.set(item.id, fallback);
      warnings.push(`${label} \u201C${item.title}\u201D: its ICS UID \u201C${candidate}\u201D is already exported by another item; it exports as \u201C${fallback}\u201D so the two are not merged.`);
    };
    for (const item of orderedEvents) assign(item, "event");
    for (const item of orderedTasks) assign(item, "task");
    return uids;
  }
  var byWeekdayOrder = (a, b) => CANONICAL_WEEKDAYS.indexOf(a) - CANONICAL_WEEKDAYS.indexOf(b);
  var RE_STORED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  function formatUntilUTC(epochMs) {
    if (!Number.isFinite(epochMs) || Math.abs(epochMs) > 864e13) return null;
    const d = new Date(epochMs);
    const year = d.getUTCFullYear();
    if (!(year >= 1 && year <= 9999)) return null;
    const p = (n) => String(n).padStart(2, "0");
    return `${String(year).padStart(4, "0")}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  }
  function exportUntilValue(item, kind, until, { warnings, calendarZone }) {
    const label = kind === "event" ? "event" : "task";
    if (typeof until === "string" && RE_STORED_INSTANT.test(until)) {
      const exact = formatUntilUTC(parseInstant(until));
      if (exact === null) {
        warnings.push(`${label} \u201C${item.title}\u201D: RRULE UNTIL ${until} falls outside the four-digit years an ICS UTC date-time can carry; it was not exported.`);
      }
      return exact;
    }
    if (typeof until !== "string" || !DATE_ONLY.test(until)) {
      warnings.push(`${label} \u201C${item.title}\u201D: RRULE UNTIL ${JSON.stringify(until ?? null)} has a shape this exporter cannot represent; it was not exported.`);
      return null;
    }
    const civilAnchor2 = kind === "event" ? item.allDay === true || DATE_ONLY.test(String(item.start)) : DATE_ONLY.test(String(item.due));
    if (!civilAnchor2) {
      let zone;
      try {
        zone = projectItem({ ...item }, kind, calendarZone).zone;
      } catch {
        zone = typeof item.zone === "string" && isValidZone(item.zone) ? item.zone : calendarZone;
      }
      const wire = until === "9999-12-31" ? formatUntilUTC(civilToInstant(until, "23:59", zone, "later").epochMs + 59e3) : formatUntilUTC(civilToInstant(addDays(until, 1), "00:00", zone).epochMs - 1e3);
      if (wire === null) {
        warnings.push(`${label} \u201C${item.title}\u201D: the civil cutoff ${until} 23:59:59 in ${String(zone)} falls outside the four-digit years an ICS UTC date-time can carry; UNTIL was not exported.`);
        return null;
      }
      return wire;
    }
    return toICSDate(until);
  }
  function serializeItem(item, kind, ctx) {
    const { stamp, warnings, categories, uids } = ctx;
    const isEvent = kind === "event";
    const label = isEvent ? "event" : "task";
    const lines = [`BEGIN:${isEvent ? "VEVENT" : "VTODO"}`, uidLine(item, uids), `DTSTAMP:${stamp}`];
    if (item.title) lines.push(`SUMMARY:${escapeText(item.title)}`);
    if (item.description) lines.push(`DESCRIPTION:${escapeText(item.description)}`);
    if (item.location) lines.push(`LOCATION:${escapeText(item.location)}`);
    if (item.url) lines.push(`URL:${item.url}`);
    if (isEvent && item.status) lines.push(`STATUS:${String(item.status).toUpperCase()}`);
    if (isEvent && item.transp) lines.push(`TRANSP:${String(item.transp).toUpperCase()}`);
    if (item.ics?.organizer?.email) {
      const o = item.ics.organizer;
      const cn = o.name ? `;CN=${quoteParam(o.name)}` : "";
      lines.push(`ORGANIZER${cn}:mailto:${o.email}`);
    }
    if (Array.isArray(item.ics?.attendees)) {
      for (const att of item.ics.attendees) {
        if (!att?.email) continue;
        const cn = att.name ? `;CN=${quoteParam(att.name)}` : "";
        const ps = att.partstat ? `;PARTSTAT=${att.partstat}` : "";
        lines.push(`ATTENDEE${cn}${ps}:mailto:${att.email}`);
      }
    }
    if (item.categoryId) {
      const cat = (categories ?? []).find((c) => c && c.id === item.categoryId);
      if (cat) lines.push(`CATEGORIES:${escapeText(String(cat.name ?? ""))}`);
      else warnings.push(`${label} \u201C${item.title}\u201D: category \u201C${item.categoryId}\u201D was not found in the document; it was not exported.`);
    }
    if (isEvent) {
      lines.push(...startEndLines(item, item.start, item.end, exportZone(item, warnings, label)));
    } else {
      const zone2 = exportZone(item, warnings, label);
      if (item.due) lines.push(dueLine(item.due, zone2));
      if (item.done === true) {
        lines.push("STATUS:COMPLETED");
        const doneAt = item.doneAt && isValidInstant(item.doneAt) ? item.doneAt : null;
        lines.push(`COMPLETED:${doneAt ? formatICSInstant(parseInstant(doneAt)) : stamp}`);
      }
    }
    const rec = item.recurrence;
    if (rec && rec.freq) {
      const FREQ_EXPORT = { daily: "DAILY", weekly: "WEEKLY", monthly: "MONTHLY", yearly: "YEARLY" };
      const freq = FREQ_EXPORT[rec.freq] ?? null;
      if (!freq) {
        warnings.push(`${label} \u201C${item.title}\u201D: RRULE FREQ=${String(rec.freq)} has no ICS form in this subset; the rule was not exported.`);
      } else {
        const rrule = [`FREQ=${freq}`];
        if (Number.isInteger(rec.interval) && rec.interval > 1) rrule.push(`INTERVAL=${rec.interval}`);
        if (typeof rec.wkst === "string" && CANONICAL_WEEKDAYS.includes(rec.wkst) && rec.wkst !== "MO") {
          rrule.push(`WKST=${rec.wkst}`);
        }
        if (Array.isArray(rec.byMonth) && rec.byMonth.length > 0) {
          const months = rec.byMonth.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12);
          if (months.length > 0) rrule.push(`BYMONTH=${months.join(",")}`);
        }
        if (Array.isArray(rec.byMonthDay) && rec.byMonthDay.length > 0) {
          const mdays = rec.byMonthDay.filter((d) => Number.isInteger(d) && d !== 0 && d >= -31 && d <= 31);
          if (mdays.length > 0) rrule.push(`BYMONTHDAY=${mdays.join(",")}`);
        }
        if (Array.isArray(rec.byDay) && rec.byDay.length > 0) {
          const RE_EXPORT_BYDAY = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/;
          const days = rec.byDay.filter((d) => typeof d === "string" && RE_EXPORT_BYDAY.test(d));
          if (days.length > 0) {
            const plainOnly = days.every((d) => CANONICAL_WEEKDAYS.includes(d));
            rrule.push(`BYDAY=${(plainOnly ? days.sort(byWeekdayOrder) : days).join(",")}`);
          }
        }
        if (rec.count !== void 0 && rec.count !== null) {
          if (Number.isInteger(rec.count) && rec.count >= 1) rrule.push(`COUNT=${rec.count}`);
          else warnings.push(`${label} \u201C${item.title}\u201D: RRULE COUNT=${JSON.stringify(rec.count)} has no ICS form; it was not exported.`);
        }
        if (rec.until !== void 0 && rec.until !== null) {
          const until = exportUntilValue(item, kind, rec.until, ctx);
          if (until) rrule.push(`UNTIL=${until}`);
        }
        lines.push(`RRULE:${rrule.join(";")}`);
      }
    }
    const isFixedOffset = Boolean(item.zone && /^[+-]\d{2}:\d{2}$/.test(item.zone) && isValidZone(item.zone));
    const zone = item.zone && isValidZone(item.zone) && !isFixedOffset ? item.zone : null;
    const emitDateList = (propName, list) => {
      for (const key of Array.isArray(list) ? list : []) {
        if (DATE_ONLY.test(key)) lines.push(`${propName};VALUE=DATE:${toICSDate(key)}`);
        else if (zone) lines.push(`${propName};TZID=${zone}:${icsLocalValue(key)}`);
        else if (isFixedOffset) {
          const ms = civilToInstant(key.slice(0, 10), key.slice(11, 16), item.zone).epochMs;
          lines.push(`${propName}:${formatICSInstant(ms)}`);
        } else {
          warnings.push(`${label} \u201C${item.title}\u201D: ${propName} \u201C${key}\u201D has no zone; exported as a floating date-time.`);
          lines.push(`${propName}:${icsLocalValue(key)}`);
        }
      }
    };
    emitDateList("RDATE", item.rdates);
    emitDateList("EXDATE", item.exdates);
    if (Array.isArray(item.reminders)) {
      for (const r of item.reminders) {
        if (!Number.isInteger(r?.minutes) || r.minutes < 0) continue;
        lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `TRIGGER:-PT${r.minutes}M`, "DESCRIPTION:Reminder", "END:VALARM");
      }
    }
    const overrides = item.overrides;
    if (overrides && typeof overrides === "object" && Object.keys(overrides).length > 0) {
      const projection = projectItem({ ...item }, kind, ctx.calendarZone);
      for (const [key, patch] of Object.entries(overrides)) {
        lines.push(...serializeOverride(item, kind, key, patch, { stamp, zone, warnings, projection, uids }));
      }
    }
    if (item.color) warnings.push(`${label} \u201C${item.title}\u201D: color \u201C${item.color}\u201D has no ICS representation and was not exported.`);
    if (item.completions && Object.keys(item.completions).length > 0) {
      warnings.push(`task \u201C${item.title}\u201D: per-occurrence completions have no ICS representation and were not exported.`);
    }
    lines.push(`END:${isEvent ? "VEVENT" : "VTODO"}`);
    return lines;
  }
  function occurrenceBounds(projection, kind, key) {
    const civil = projection.item;
    const k = String(key);
    let generated;
    if (kind === "task" || civil.allDay === true) generated = k.slice(0, 10);
    else generated = k.length > 10 ? k.slice(0, 16) : `${k}T${String(civil.start).slice(11, 16)}`;
    const projected = civil.overrides?.[key];
    const patch = projected && typeof projected === "object" ? projected : {};
    const span = occurrenceSpan(civil, kind, generated, patch);
    if (span.allDay) return { allDay: true, start: span.startDate, endInclusive: addDays(span.endDate, -1) };
    const has2 = (field) => Object.prototype.hasOwnProperty.call(patch, field);
    const fromOverride = span.fromOverride === true;
    const pins = fromOverride ? projection.patchPins.get(projected) ?? {} : {};
    const startPin = fromOverride && has2(kind === "task" ? "dueDate" : "start") ? pins.start : void 0;
    const endPin = kind === "event" && fromOverride && has2("end") ? pins.end : void 0;
    const startCivil = `${span.startDate}T${span.startTime}`;
    const endCivil = `${span.endDate}T${span.endTime}`;
    let startMs;
    let endMs;
    if (startPin !== void 0) {
      startMs = startPin;
      endMs = kind === "task" ? startPin : endPin ?? civilToInstant(span.endDate, span.endTime, projection.zone).epochMs;
    } else {
      const conv = civilSpanToInstants(startCivil, kind === "task" ? startCivil : endCivil, projection.zone);
      startMs = conv.startMs;
      endMs = endPin ?? conv.endMs;
    }
    if (endMs < startMs) endMs = startMs;
    return { allDay: false, startMs, endMs };
  }
  function serializeOverride(item, kind, key, patch, ctx) {
    const { stamp, zone, warnings, projection, uids } = ctx;
    const isEvent = kind === "event";
    let bounds;
    try {
      bounds = occurrenceBounds(projection, kind, key);
    } catch {
      warnings.push(`override ${key} of \u201C${item.title}\u201D could not be placed on the calendar; it was not exported.`);
      return [];
    }
    const lines = [`BEGIN:${isEvent ? "VEVENT" : "VTODO"}`, uidLine(item, uids), `DTSTAMP:${stamp}`];
    if (DATE_ONLY.test(key)) lines.push(`RECURRENCE-ID;VALUE=DATE:${toICSDate(key)}`);
    else if (zone) lines.push(`RECURRENCE-ID;TZID=${zone}:${icsLocalValue(key)}`);
    else {
      warnings.push(`override ${key} of \u201C${item.title}\u201D has no zone; its RECURRENCE-ID exported floating.`);
      lines.push(`RECURRENCE-ID:${icsLocalValue(key)}`);
    }
    if (patch.title !== void 0) lines.push(`SUMMARY:${escapeText(patch.title)}`);
    else if (item.title) lines.push(`SUMMARY:${escapeText(item.title)}`);
    if (patch.description !== void 0) lines.push(`DESCRIPTION:${escapeText(patch.description)}`);
    else if (item.description) lines.push(`DESCRIPTION:${escapeText(item.description)}`);
    if (isEvent) {
      lines.push(...bounds.allDay ? startEndLines(item, bounds.start, bounds.endInclusive, zone) : startEndLines(item, toStoredInstant(bounds.startMs), toStoredInstant(bounds.endMs), zone));
    } else {
      lines.push(bounds.allDay ? dueLine(bounds.start, zone) : dueLine(toStoredInstant(bounds.startMs), zone));
    }
    lines.push(`END:${isEvent ? "VEVENT" : "VTODO"}`);
    return lines;
  }
  function makeId(prefix, seed, taken) {
    const slug = String(seed).toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "item";
    let id = `${prefix}_${slug}`;
    let n = 2;
    while (taken.has(id)) {
      id = `${prefix}_${slug}_${n}`;
      n += 1;
    }
    taken.add(id);
    return id;
  }
  var PALETTE_ORDER = ["pine", "indigo", "rose", "amber", "teal", "plum", "moss", "slate"];
  function utf8Bytes(text) {
    return new TextEncoder().encode(text).length;
  }
  function estimateItemBytes(item) {
    return utf8Bytes(JSON.stringify(item, null, 2)) + 128;
  }
  function recurrenceSig(item, kind, settingsZone) {
    const rec = item.recurrence;
    const rdates = Array.isArray(item.rdates) && item.rdates.length > 0 ? `;rdates=${[...item.rdates].sort().join(",")}` : "";
    if (rec === null || rec === void 0) return `none${rdates}`;
    const p = projectItem({ ...item }, kind, settingsZone);
    const anchor = kind === "task" ? { date: p.item.dueDate, time: p.item.dueTime ?? null } : p.item.allDay ? { date: p.item.start, time: null } : { date: String(p.item.start).slice(0, 10), time: String(p.item.start).slice(11, 16) };
    return `${ruleSignature(p.item.recurrence, anchor, p.zone)}${rdates}`;
  }
  function eventSig(item, settingsTz) {
    return [
      String(item.title ?? "").trim().toLowerCase(),
      item.allDay === true ? "allday" : "timed",
      String(item.start ?? ""),
      String(item.end ?? ""),
      item.allDay === true ? "" : item.zone ?? settingsTz ?? "",
      recurrenceSig(item, "event", settingsTz)
    ].join("|");
  }
  function taskSig(item, settingsTz) {
    return [
      String(item.title ?? "").trim().toLowerCase(),
      item.done === true ? "done" : "open",
      String(item.due ?? ""),
      item.zone ?? settingsTz ?? "",
      recurrenceSig(item, "task", settingsTz)
    ].join("|");
  }
  function dropRestatedFields(item, kind, key, patch) {
    if (typeof patch.title === "string" && patch.title.trim() === item.title) delete patch.title;
    if (typeof patch.description === "string" && patch.description === (item.description ?? "")) delete patch.description;
    const rec = item.recurrence;
    if (!rec) return;
    try {
      if (kind === "task") {
        if (patch.due === void 0) return;
        const generated = DATE_ONLY.test(item.due) ? key : isValidCivilDateTime(rec.localDue) && item.zone ? toStoredInstant(civilToInstant(key, rec.localDue.slice(11, 16), item.zone).epochMs) : null;
        if (DATE_ONLY.test(key) && patch.due === generated) delete patch.due;
        return;
      }
      if (item.allDay === true) {
        if (patch.allDay === true && DATE_ONLY.test(key) && patch.start === key && patch.end === addDays(key, dayOrdinal(item.end) - dayOrdinal(item.start))) {
          delete patch.allDay;
          delete patch.start;
          delete patch.end;
        }
        return;
      }
      if (patch.allDay !== void 0 || patch.start === void 0 || patch.end === void 0) return;
      if (!isValidCivilDateTime(key) || !item.zone || !isValidCivilDateTime(rec.localStart) || !isValidCivilDateTime(rec.localEnd)) return;
      const minutes = Math.round((naiveCivilMs(rec.localEnd) - naiveCivilMs(rec.localStart)) / 6e4);
      const conv = civilSpanToInstants(key, shiftCivil(key, minutes), item.zone);
      if (patch.start === toStoredInstant(conv.startMs) && patch.end === toStoredInstant(conv.endMs)) {
        delete patch.start;
        delete patch.end;
      }
    } catch {
    }
  }
  function importInto(doc, parsed, options = {}) {
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.events) || !Array.isArray(doc.tasks)) {
      throw new CalendarError("INVALID_DOCUMENT", "importInto needs a planner document with `events` and `tasks` arrays.");
    }
    const issues = [...parsed.issues ?? []];
    const notice2 = (code, message) => issues.push({ level: "notice", code, message });
    const note = (code, message) => issues.push({ level: "issue", code, message });
    const out = structuredClone(doc);
    out.events = [...doc.events ?? []];
    out.tasks = [...doc.tasks ?? []];
    out.categories = [...doc.categories ?? []];
    const taken = /* @__PURE__ */ new Set([
      ...out.events.map((e) => e.id),
      ...out.tasks.map((t) => t.id),
      ...out.categories.map((c) => c.id)
    ]);
    const settingsTz = out.settings?.timezone ?? "UTC";
    const added = { events: [], tasks: [], categories: [] };
    const updated = { events: [], tasks: [] };
    const skipped = [];
    const uidToId = /* @__PURE__ */ new Map();
    const existingEventByUid = /* @__PURE__ */ new Map();
    out.events.forEach((e, idx) => {
      if (e.ics?.uid) existingEventByUid.set(e.ics.uid, idx);
    });
    const existingTaskByUid = /* @__PURE__ */ new Map();
    out.tasks.forEach((t, idx) => {
      if (t.ics?.uid) existingTaskByUid.set(t.ics.uid, idx);
    });
    const maxItems = resolveLimit(options.maxItems, LIMITS.maxItems);
    const maxSerializedBytes = resolveLimit(options.maxSerializedBytes, LIMITS.maxSerializedBytes);
    let itemRoom = maxItems - (doc.events.length + doc.tasks.length);
    let byteRoom;
    try {
      byteRoom = maxSerializedBytes - utf8Bytes(serialize(doc));
    } catch {
      byteRoom = maxSerializedBytes;
    }
    let limitHit = null;
    let blockedItems = 0;
    let blockedCats = 0;
    const catByName = new Map(out.categories.map((c) => [String(c.name).toLowerCase(), c.id]));
    let order = out.categories.length;
    const catsAllowed = itemRoom > 0 && byteRoom > 0;
    for (const name of parsed.categoriesUsed ?? []) {
      const lower = name.toLowerCase();
      if (catByName.has(lower)) continue;
      if (!catsAllowed) {
        blockedCats += 1;
        limitHit = limitHit ?? (itemRoom <= 0 ? "items" : "size");
        continue;
      }
      const id = makeId("c_ics", name, taken);
      const color = PALETTE_ORDER.find((c) => !out.categories.some((existing) => existing.color === c)) ?? "slate";
      const cat = { id, name, color, order: order++ };
      const cost = estimateItemBytes(cat);
      if (byteRoom - cost < 0) {
        blockedCats += 1;
        limitHit = limitHit ?? "size";
        continue;
      }
      out.categories.push(cat);
      catByName.set(lower, id);
      added.categories.push(id);
      byteRoom -= cost;
    }
    const existingEventSigs = new Set(out.events.map((e) => eventSig(e, settingsTz)));
    const existingTaskSigs = new Set(out.tasks.map((t) => taskSig(t, settingsTz)));
    const seenSigs = /* @__PURE__ */ new Set();
    const attachCategory = (item) => {
      if (!Array.isArray(item.categoryNames)) return;
      const names = item.categoryNames;
      delete item.categoryNames;
      if (names.length > 1) {
        notice2("ics_multi_category", `\u201C${item.title}\u201D lists categories ${names.join(", ")}; the planner keeps one \u2014 \u201C${names[0]}\u201D used.`);
      }
      const id = catByName.get(names[0].toLowerCase());
      if (id) item.categoryId = id;
    };
    const addedOrder = [];
    const takeRoom = (item) => {
      if (limitHit) {
        blockedItems += 1;
        return false;
      }
      if (itemRoom <= 0) {
        limitHit = "items";
        blockedItems += 1;
        return false;
      }
      const cost = estimateItemBytes(item);
      if (byteRoom - cost < 0) {
        limitHit = "size";
        blockedItems += 1;
        return false;
      }
      itemRoom -= 1;
      byteRoom -= cost;
      return true;
    };
    const metaDiffers = (a, b, isTask) => String(a.description ?? "") !== String(b.description ?? "") || String(a.location ?? "") !== String(b.location ?? "") || String(a.url ?? "") !== String(b.url ?? "") || !isTask && String(a.status ?? "") !== String(b.status ?? "") || !isTask && String(a.transp ?? "") !== String(b.transp ?? "") || JSON.stringify(a.reminders ?? []) !== JSON.stringify(b.reminders ?? []) || JSON.stringify(a.ics?.organizer ?? null) !== JSON.stringify(b.ics?.organizer ?? null) || JSON.stringify(a.ics?.attendees ?? []) !== JSON.stringify(b.ics?.attendees ?? []);
    const mergeUnique = (a, b) => [.../* @__PURE__ */ new Set([...Array.isArray(a) ? a : [], ...Array.isArray(b) ? b : []])];
    const updatedSnapshots = [];
    const unchangedById = /* @__PURE__ */ new Map();
    for (const rawEvent of parsed.events) {
      const item = { ...rawEvent };
      attachCategory(item);
      const sig = eventSig(item, settingsTz);
      const uid = item.uid;
      if (uid && existingEventByUid.has(uid)) {
        const idx = existingEventByUid.get(uid);
        const cur = out.events[idx];
        if (sig === eventSig(cur, settingsTz) && !metaDiffers(cur, item, false)) {
          uidToId.set(uid, cur.id);
          unchangedById.set(cur.id, { kind: "event", idx, uid, prev: structuredClone(cur), skippedIdx: skipped.length });
          skipped.push({ title: item.title || "(untitled)", reason: "duplicate" });
          continue;
        }
        updatedSnapshots.push({ kind: "event", idx, id: cur.id, uid, prev: structuredClone(cur) });
        const { uid: _u2, ...rest2 } = item;
        const merged = {
          ...rest2,
          id: cur.id,
          categoryId: rest2.categoryId ?? cur.categoryId ?? null,
          color: cur.color ?? null,
          exdates: mergeUnique(cur.exdates, rest2.exdates),
          overrides: { ...cur.overrides ?? {} },
          ics: { ...cur.ics ?? {}, ...rest2.ics ?? {}, uid }
        };
        out.events[idx] = merged;
        uidToId.set(uid, cur.id);
        updated.events.push(cur.id);
        continue;
      }
      if (existingEventSigs.has(sig) || seenSigs.has(sig)) {
        skipped.push({ title: item.title || "(untitled)", reason: "duplicate" });
        continue;
      }
      seenSigs.add(sig);
      const { uid: _u, ...rest } = item;
      rest.id = makeId("e_ics", uid || item.title || "event", taken);
      if (uid || rest.ics) rest.ics = { ...rest.ics ?? {}, ...uid ? { uid } : {} };
      if (!takeRoom(rest)) continue;
      if (uid) uidToId.set(uid, rest.id);
      addedOrder.push({ kind: "event", id: rest.id, uid });
      out.events.push(rest);
      added.events.push(rest.id);
    }
    for (const rawTask of parsed.tasks) {
      const item = { ...rawTask };
      attachCategory(item);
      const sig = taskSig(item, settingsTz);
      const uid = item.uid;
      if (uid && existingTaskByUid.has(uid)) {
        const idx = existingTaskByUid.get(uid);
        const cur = out.tasks[idx];
        if (sig === taskSig(cur, settingsTz) && !metaDiffers(cur, item, true) && Boolean(cur.done) === Boolean(item.done)) {
          uidToId.set(uid, cur.id);
          unchangedById.set(cur.id, { kind: "task", idx, uid, prev: structuredClone(cur), skippedIdx: skipped.length });
          skipped.push({ title: item.title || "(untitled)", reason: "duplicate" });
          continue;
        }
        updatedSnapshots.push({ kind: "task", idx, id: cur.id, uid, prev: structuredClone(cur) });
        const { uid: _u2, ...rest2 } = item;
        const merged = {
          ...rest2,
          id: cur.id,
          categoryId: rest2.categoryId ?? cur.categoryId ?? null,
          color: cur.color ?? null,
          exdates: mergeUnique(cur.exdates, rest2.exdates),
          overrides: { ...cur.overrides ?? {} },
          completions: cur.completions ? { ...cur.completions } : {},
          ics: { ...cur.ics ?? {}, ...rest2.ics ?? {}, uid }
        };
        out.tasks[idx] = merged;
        uidToId.set(uid, cur.id);
        updated.tasks.push(cur.id);
        continue;
      }
      if (existingTaskSigs.has(sig) || seenSigs.has(sig)) {
        skipped.push({ title: item.title || "(untitled)", reason: "duplicate" });
        continue;
      }
      seenSigs.add(sig);
      const { uid: _u, ...rest } = item;
      rest.id = makeId("t_ics", uid || item.title || "task", taken);
      if (uid || rest.ics) rest.ics = { ...rest.ics ?? {}, ...uid ? { uid } : {} };
      if (!takeRoom(rest)) continue;
      if (uid) uidToId.set(uid, rest.id);
      addedOrder.push({ kind: "task", id: rest.id, uid });
      out.tasks.push(rest);
      added.tasks.push(rest.id);
    }
    const NORMALIZE_SLACK_PER_ITEM = 256;
    const attachedExByItem = /* @__PURE__ */ new Map();
    let exceptionsDropped = 0;
    const enforceSize = () => {
      if (addedOrder.length === 0 && updatedSnapshots.length === 0) return;
      let bytes;
      try {
        bytes = utf8Bytes(serialize(out));
      } catch {
        return;
      }
      while (bytes + addedOrder.length * NORMALIZE_SLACK_PER_ITEM > maxSerializedBytes && addedOrder.length > 0) {
        const last = addedOrder.pop();
        const list = last.kind === "task" ? out.tasks : out.events;
        const at = list.findIndex((x) => x.id === last.id);
        if (at >= 0) list.splice(at, 1);
        added[last.kind === "task" ? "tasks" : "events"].pop();
        if (last.uid) uidToId.delete(last.uid);
        exceptionsDropped += attachedExByItem.get(last.id) ?? 0;
        attachedExByItem.delete(last.id);
        blockedItems += 1;
        limitHit = limitHit ?? "size";
        try {
          bytes = utf8Bytes(serialize(out));
        } catch {
          break;
        }
      }
      while (bytes > maxSerializedBytes && updatedSnapshots.length > 0) {
        const snap = updatedSnapshots.pop();
        const list = snap.kind === "task" ? out.tasks : out.events;
        list[snap.idx] = snap.prev;
        const updList = updated[snap.kind === "task" ? "tasks" : "events"];
        const uAt = updList.indexOf(snap.id);
        if (uAt >= 0) updList.splice(uAt, 1);
        exceptionsDropped += attachedExByItem.get(snap.id) ?? 0;
        attachedExByItem.delete(snap.id);
        blockedItems += 1;
        limitHit = limitHit ?? "size";
        try {
          bytes = utf8Bytes(serialize(out));
        } catch {
          break;
        }
      }
    };
    enforceSize();
    const promoteUnchanged = (item) => {
      const info = unchangedById.get(item.id);
      if (!info) return;
      unchangedById.delete(item.id);
      skipped[info.skippedIdx] = null;
      updated[info.kind === "task" ? "tasks" : "events"].push(item.id);
      updatedSnapshots.push({ kind: info.kind, idx: info.idx, id: item.id, uid: info.uid, prev: info.prev });
    };
    const batchExKeys = /* @__PURE__ */ new Set();
    for (const ex of parsed.exceptions ?? []) {
      const id = uidToId.get(ex.uid);
      if (!id) {
        note("ics_orphan_exception", `An exception for ICS series \u201C${ex.uid}\u201D was skipped: its series is not part of this import, and exceptions attach only to series imported by the same call.`);
        continue;
      }
      const eventItem = out.events.find((e) => e.id === id);
      const item = eventItem ?? out.tasks.find((t) => t.id === id);
      if (!item) continue;
      const itemKind = eventItem ? "event" : "task";
      let key = ex.key;
      if (ex.keyUtc && Number.isFinite(ex.keyMs) && item.zone && item.allDay !== true) {
        const civil = instantToCivil(ex.keyMs, item.zone);
        const rekeyed = `${civil.date}T${civil.time}`;
        if (rekeyed !== key) {
          notice2("ics_exception_rekeyed", `An exception for \u201C${item.title}\u201D was keyed ${key} (UTC form); the series generates ${rekeyed} in \u201C${item.zone}\u201D, so that key is used.`);
          key = rekeyed;
        }
      }
      let patch = ex.patch ? { ...ex.patch } : null;
      if (patch && ex.floatingStart && item.zone && item.allDay !== true) {
        const startMs = civilToInstant(ex.floatingStart.date, ex.floatingStart.time, item.zone).epochMs;
        if (patch.start !== void 0) {
          const durMs = parseInstant(patch.end) - parseInstant(patch.start);
          patch.start = toStoredInstant(startMs);
          patch.end = toStoredInstant(startMs + durMs);
        } else if (patch.due !== void 0) {
          patch.due = toStoredInstant(startMs);
        }
        notice2("ics_exception_zone", `An exception for \u201C${item.title}\u201D carried a floating wall clock; it was resolved in the series zone \u201C${item.zone}\u201D.`);
      }
      if (ex.cancelled) {
        item.exdates = [...item.exdates ?? []];
        if (!item.exdates.includes(key)) {
          item.exdates.push(key);
          attachedExByItem.set(item.id, (attachedExByItem.get(item.id) ?? 0) + 1);
          promoteUnchanged(item);
        }
        continue;
      }
      if (patch) dropRestatedFields(item, itemKind, key, patch);
      if (!patch || Object.keys(patch).length === 0) continue;
      item.overrides = { ...item.overrides ?? {} };
      const prevPatch = item.overrides[key];
      const exTag = `${item.id}@${key}`;
      if (batchExKeys.has(exTag)) {
        notice2("ics_override_merge", `Two exceptions for \u201C${item.title}\u201D target ${key}; the later one wins.`);
      }
      batchExKeys.add(exTag);
      if (!prevPatch || JSON.stringify(prevPatch) !== JSON.stringify(patch)) {
        item.overrides[key] = patch;
        attachedExByItem.set(item.id, (attachedExByItem.get(item.id) ?? 0) + 1);
        promoteUnchanged(item);
      }
    }
    const finalSkipped = skipped.filter(Boolean);
    skipped.length = 0;
    skipped.push(...finalSkipped);
    enforceSize();
    let droppedCats = 0;
    if (limitHit) {
      const referenced = /* @__PURE__ */ new Set();
      for (const id of added.events) {
        const cid = out.events.find((e) => e.id === id)?.categoryId;
        if (cid) referenced.add(cid);
      }
      for (const id of added.tasks) {
        const cid = out.tasks.find((t) => t.id === id)?.categoryId;
        if (cid) referenced.add(cid);
      }
      const orphans = added.categories.filter((id) => !referenced.has(id));
      if (orphans.length > 0) {
        const orphanSet = new Set(orphans);
        out.categories = out.categories.filter((c) => !orphanSet.has(c.id));
        added.categories = added.categories.filter((id) => !orphanSet.has(id));
        droppedCats = orphans.length;
      }
    }
    if (limitHit === "items") {
      const nothing = added.events.length + added.tasks.length + added.categories.length === 0;
      const catsOut = blockedCats + droppedCats;
      const catClause = catsOut > 0 ? ` and ${catsOut} categor${catsOut === 1 ? "y" : "ies"}` : "";
      issues.push({
        level: "issue",
        code: "limit_exceeded",
        // The full-planner wording matches mutate.js's MESSAGES.itemLimit exactly.
        message: nothing ? `This planner is full (${maxItems} items). Delete something before adding more.` : `This import reached the planner's item limit (${maxItems} items); ${blockedItems} more item${blockedItems === 1 ? "" : "s"}${catClause} from the file were not imported. Delete something or split the file.`,
        blocked: blockedItems,
        blockedCategories: blockedCats,
        droppedUnusedCategories: droppedCats,
        limit: maxItems,
        exceptionsAttached: [...attachedExByItem.values()].reduce((a, b) => a + b, 0),
        exceptionsDropped
      });
    } else if (limitHit === "size") {
      const nothing = added.events.length + added.tasks.length + added.categories.length === 0;
      const catsOut = blockedCats + droppedCats;
      const catClause = catsOut > 0 ? ` and ${catsOut} categor${catsOut === 1 ? "y" : "ies"}` : "";
      issues.push({
        level: "issue",
        code: "document_size",
        // The full-limit wording matches mutate.js's MESSAGES.documentLimit exactly.
        message: nothing ? "This planner is at its size limit. Split it into two notes." : `This import reached the planner's size limit (${maxSerializedBytes} bytes); ${blockedItems} more item${blockedItems === 1 ? "" : "s"}${catClause} from the file were not imported. Split the planner or the file.`,
        blocked: blockedItems,
        blockedCategories: blockedCats,
        droppedUnusedCategories: droppedCats,
        limit: maxSerializedBytes,
        exceptionsAttached: [...attachedExByItem.values()].reduce((a, b) => a + b, 0),
        exceptionsDropped
      });
    }
    if (added.events.length === 0 && added.tasks.length === 0 && added.categories.length === 0 && updated.events.length === 0 && updated.tasks.length === 0 && skipped.length === 0 && blockedItems === 0 && blockedCats === 0) {
      notice2("ics_empty_import", "Nothing was imported \u2014 the file contained no usable components.");
    }
    return { doc: out, added, updated, skipped, issues };
  }

  // src/calloy/ics-dialog.js
  var icsDialogSeq = 0;
  var ICS_FOCUSABLE = /* @__PURE__ */ new Set(["BUTTON", "INPUT", "TEXTAREA", "SELECT", "A"]);
  function collectFocusable(root, out) {
    if (ICS_FOCUSABLE.has(root.tagName) && !root.disabled && root.getAttribute("hidden") === null && root.getAttribute("type") !== "hidden") out.push(root);
    for (const child of root.children ?? []) collectFocusable(child, out);
    return out;
  }
  function icsAddedLabel(plan) {
    const items = plan.added.events.length + plan.added.tasks.length;
    const cats = plan.added.categories.length;
    const upd = (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
    const addParts = [];
    if (items) addParts.push(`${items} item${items === 1 ? "" : "s"}`);
    if (cats) addParts.push(`${cats} categor${cats === 1 ? "y" : "ies"}`);
    if (addParts.length && upd) {
      return `Added ${addParts.join(" and ")} and updated ${upd} item${upd === 1 ? "" : "s"} from the ICS file`;
    }
    if (upd) return `Updated ${upd} item${upd === 1 ? "" : "s"} from the ICS file`;
    return `Added ${addParts.join(" and ")} from the ICS file`;
  }
  function icsPlanSignature(plan) {
    const byId = /* @__PURE__ */ new Map();
    for (const kind of ["events", "tasks", "categories"]) {
      for (const item of plan.doc?.[kind] ?? []) byId.set(item.id, item);
    }
    const describeItem = (id) => {
      const item = byId.get(id);
      if (!item) return `?|${id}`;
      return `${String(item.title ?? "").trim().toLowerCase()}|${item.start ?? item.due ?? ""}`;
    };
    return JSON.stringify([
      plan.added.events.map(describeItem).sort(),
      plan.added.tasks.map(describeItem).sort(),
      (plan.updated?.events ?? []).map(describeItem).sort(),
      (plan.updated?.tasks ?? []).map(describeItem).sort(),
      [...plan.added.categories].map((id) => {
        const c = byId.get(id);
        return c ? String(c.name ?? "") : `?|${id}`;
      }).sort(),
      plan.skipped.map((s) => `${s.title ?? ""}|${s.reason ?? ""}`).sort()
    ]);
  }
  function createIcsDialog(ctx) {
    const {
      root,
      readOnly,
      limitOpts,
      getDoc,
      getZone,
      isDestroyed,
      onCommitDoc,
      onReadOnlyBlocked,
      onStatus
    } = ctx;
    let layer = null;
    let dialogEl = null;
    let nodes = null;
    let open = false;
    let returnFocus = null;
    let keyHandler = null;
    let revokeTimer = null;
    let parsed = null;
    let plan = null;
    let readSeq = 0;
    function status(message) {
      if (nodes) nodes.statusEl.textContent = message;
    }
    function build() {
      const titleId = `ntcal-ics-title-${++icsDialogSeq}`;
      const layerEl = el("div", { class: "ntcal-ics-layer", hidden: true });
      const backdrop = el("div", { class: "ntcal-ics-backdrop", onClick: () => close() });
      const dialog = el("div", {
        class: "ntcal-ics-dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": titleId
      });
      const heading = el("h2", { class: "ntcal-ics-title", id: titleId, text: "Import / export .ics" });
      const closeBtn = el("button", {
        type: "button",
        class: "ntcal-ics-close",
        text: "\xD7",
        "aria-label": "Close",
        onClick: () => close()
      });
      const header = el("div", { class: "ntcal-ics-header" }, [heading, closeBtn]);
      const exportWarnings = el("ul", { class: "ntcal-ics-warnings", hidden: true });
      const exportBtn = el("button", {
        type: "button",
        class: "ntcal-btn ntcal-ics-export",
        text: "Download .ics",
        onClick: () => runExport()
      });
      const exportFallback = el("textarea", {
        class: "ntcal-ics-fallback",
        rows: "8",
        readonly: "readonly",
        hidden: true,
        "aria-label": "ICS export text"
      });
      const exportSection = el("div", { class: "ntcal-ics-section" }, [
        el("h3", { class: "ntcal-ics-heading", text: "Export" }),
        el("p", {
          class: "ntcal-ics-note",
          text: "Downloads the whole calendar as an .ics file. Anything the format cannot carry (task completion state, planner-specific fields, non-IANA time zones) is listed as a warning \u2014 never dropped silently."
        }),
        exportWarnings,
        exportBtn,
        exportFallback
      ]);
      const fileInput = el("input", {
        type: "file",
        class: "ntcal-ics-file",
        accept: ".ics,text/calendar",
        "aria-label": "Choose an .ics file to import"
      });
      fileInput.addEventListener("change", () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        fileInput.value = "";
        resetPreview();
        if (typeof FileReader !== "function") {
          status("This environment cannot read files \u2014 use the host API importIcs(text) instead.");
          return;
        }
        const seq = ++readSeq;
        const reader = new FileReader();
        reader.onload = () => {
          if (seq !== readSeq) return;
          applyText(String(reader.result ?? ""), file.name);
        };
        reader.onerror = () => {
          if (seq !== readSeq) return;
          status("The file could not be read.");
        };
        status(`Reading \u201C${file.name}\u201D\u2026`);
        try {
          reader.readAsText(file, "utf-8");
        } catch {
          reader.onerror();
        }
      });
      const fileLabel = el("label", { class: "ntcal-ics-filelabel", text: "ICS file " });
      fileLabel.appendChild(fileInput);
      const previewSummary = el("p", { class: "ntcal-ics-summary" });
      const previewList = el("ul", { class: "ntcal-ics-issues" });
      const preview = el("div", { class: "ntcal-ics-preview", hidden: true }, [previewSummary, previewList]);
      const commitBtn = el("button", {
        type: "button",
        class: "ntcal-btn ntcal-btn--primary ntcal-ics-commit",
        text: "Add to calendar",
        hidden: true,
        onClick: () => commitImport()
      });
      const readOnlyNote = el("p", {
        class: "ntcal-ics-note ntcal-ics-readonly",
        hidden: true,
        text: "This calendar is read-only: you can preview an import and export the calendar, but nothing can be added."
      });
      const importSection = el("div", { class: "ntcal-ics-section" }, [
        el("h3", { class: "ntcal-ics-heading", text: "Import" }),
        el("p", {
          class: "ntcal-ics-note",
          text: "Adds events and tasks from an .ics file. Import is additive: nothing already in the calendar is replaced or removed, duplicates are skipped and listed, and every skip, new category and parser issue is shown in the preview before anything is committed."
        }),
        fileLabel,
        preview,
        commitBtn,
        readOnlyNote
      ]);
      const statusEl = el("p", { class: "ntcal-ics-status", role: "status", "aria-live": "polite" });
      dialog.append(header, exportSection, importSection, statusEl);
      layerEl.append(backdrop, dialog);
      root.appendChild(layerEl);
      layer = layerEl;
      dialogEl = dialog;
      nodes = {
        closeBtn,
        exportWarnings,
        exportFallback,
        preview,
        previewSummary,
        previewList,
        commitBtn,
        readOnlyNote,
        statusEl
      };
    }
    function resetPreview() {
      parsed = null;
      plan = null;
      if (!nodes) return;
      nodes.preview.setAttribute("hidden", "");
      nodes.commitBtn.setAttribute("hidden", "");
      nodes.previewSummary.textContent = "";
      clear(nodes.previewList);
      nodes.readOnlyNote.setAttribute("hidden", "");
    }
    function applyText(text, label = "") {
      if (isDestroyed()) return;
      const doc = getDoc();
      let nextParsed;
      try {
        nextParsed = parseICS(text, { defaultZone: doc.settings.timezone });
      } catch (err) {
        status(`The file could not be parsed: ${err && err.message || err}`);
        return;
      }
      let nextPlan;
      try {
        nextPlan = importInto(doc, nextParsed, limitOpts);
      } catch (err) {
        status(`The file could not be compared with this calendar: ${err && err.message || err}`);
        return;
      }
      parsed = nextParsed;
      plan = nextPlan;
      renderPreview(label);
    }
    function renderPreview(label) {
      if (!nodes || !plan) return;
      nodes.preview.removeAttribute("hidden");
      clear(nodes.previewList);
      const addedEvents = plan.added.events.length;
      const addedTasks = plan.added.tasks.length;
      const addedCats = plan.added.categories.length;
      const updatedItems = (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
      const total = addedEvents + addedTasks + addedCats + updatedItems;
      const parts = [];
      if (addedEvents) parts.push(`${addedEvents} event${addedEvents === 1 ? "" : "s"}`);
      if (addedTasks) parts.push(`${addedTasks} task${addedTasks === 1 ? "" : "s"}`);
      if (addedCats) parts.push(`${addedCats} categor${addedCats === 1 ? "y" : "ies"}`);
      const clauses = [];
      if (parts.length) clauses.push(`adds ${parts.join(", ")}`);
      if (updatedItems) clauses.push(`updates ${updatedItems} item${updatedItems === 1 ? "" : "s"}`);
      const who = label ? ` of \u201C${label}\u201D` : "";
      const limitBlocked = plan.issues.some((i) => i.code === "limit_exceeded" || i.code === "document_size");
      nodes.previewSummary.textContent = clauses.length ? `Preview${who}: ${clauses.join("; ")}.${updatedItems ? "" : " Nothing is replaced or removed."}` : limitBlocked ? `Preview${who}: nothing could be added \u2014 the planner is at one of its limits (see below).` : `Preview${who}: nothing to add \u2014 every item is already in this calendar.`;
      for (const s of plan.skipped) {
        nodes.previewList.append(el("li", { text: `Skipped (already present): ${s.title} \u2014 ${s.reason}` }));
      }
      for (const issue of plan.issues) {
        nodes.previewList.append(el("li", {
          class: issue.level === "issue" ? "ntcal-ics-issue ntcal-ics-issue--warn" : "ntcal-ics-issue",
          text: issue.message
        }));
      }
      if (readOnly) {
        nodes.readOnlyNote.removeAttribute("hidden");
        nodes.commitBtn.setAttribute("hidden", "");
      } else {
        nodes.readOnlyNote.setAttribute("hidden", "");
        if (total > 0) nodes.commitBtn.removeAttribute("hidden");
        else nodes.commitBtn.setAttribute("hidden", "");
      }
      status(clauses.length ? `Preview ready: ${clauses.join("; ")}.` : "Preview: nothing to add.");
    }
    function commitImport() {
      if (isDestroyed() || !open) return;
      if (readOnly) {
        onReadOnlyBlocked();
        return;
      }
      if (!parsed) return;
      const nextPlan = importInto(getDoc(), parsed, limitOpts);
      if (plan && icsPlanSignature(plan) !== icsPlanSignature(nextPlan)) {
        plan = nextPlan;
        renderPreview("");
        status("The calendar changed since the preview \u2014 review the updated plan, then confirm again.");
        return;
      }
      const total = nextPlan.added.events.length + nextPlan.added.tasks.length + nextPlan.added.categories.length + (nextPlan.updated?.events?.length ?? 0) + (nextPlan.updated?.tasks?.length ?? 0);
      if (!total) {
        plan = nextPlan;
        renderPreview("");
        const limitBlocked = nextPlan.issues.some((i) => i.code === "limit_exceeded" || i.code === "document_size");
        status(limitBlocked ? "Nothing was imported \u2014 the planner is at one of its limits; the reason is listed above." : "Nothing to add \u2014 every item is already in this calendar.");
        return;
      }
      close();
      onCommitDoc(nextPlan.doc, { undo: icsAddedLabel(nextPlan) });
    }
    function download(text) {
      try {
        if (typeof document === "undefined" || typeof Blob !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return false;
        const blob = new Blob([text], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = el("a", { href: url, download: `calendar-${todayInZone(getZone())}.ics` });
        const body = document.body ?? root;
        body.appendChild(anchor);
        anchor.click();
        if (anchor.parentNode) anchor.parentNode.removeChild(anchor);
        revokeTimer = setTimeout(() => {
          revokeTimer = null;
          try {
            URL.revokeObjectURL(url);
          } catch {
          }
        }, 3e4);
        if (typeof revokeTimer.unref === "function") revokeTimer.unref();
        return true;
      } catch {
        return false;
      }
    }
    function runExport() {
      if (isDestroyed() || !nodes) return;
      let result;
      try {
        result = serializeICS(getDoc(), {});
      } catch (err) {
        status(`The calendar could not be exported: ${err && err.message || err}`);
        return;
      }
      const { text, warnings } = result;
      clear(nodes.exportWarnings);
      if (warnings.length) {
        for (const w of warnings) nodes.exportWarnings.append(el("li", { text: w }));
        nodes.exportWarnings.removeAttribute("hidden");
      } else {
        nodes.exportWarnings.setAttribute("hidden", "");
      }
      if (download(text)) {
        nodes.exportFallback.setAttribute("hidden", "");
        nodes.exportFallback.value = "";
        status(warnings.length ? `Download started. ${warnings.length} warning${warnings.length === 1 ? "" : "s"} \u2014 data the ICS format cannot carry is listed above.` : "Download started.");
      } else {
        nodes.exportFallback.value = text;
        nodes.exportFallback.removeAttribute("hidden");
        if (typeof nodes.exportFallback.select === "function") nodes.exportFallback.select();
        else nodes.exportFallback.focus();
        status("The file could not be downloaded here \u2014 the full .ics text is below; copy it manually.");
      }
    }
    function openDialog() {
      if (isDestroyed() || open) return;
      if (!nodes) build();
      open = true;
      returnFocus = typeof document !== "undefined" ? document.activeElement : null;
      layer.removeAttribute("hidden");
      keyHandler = (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          close();
          return;
        }
        if (ev.key !== "Tab") return;
        const focusables = collectFocusable(dialogEl, []);
        if (!focusables.length) return;
        ev.preventDefault();
        const active = typeof document !== "undefined" ? document.activeElement : null;
        const idx = focusables.indexOf(active);
        if (ev.shiftKey) focusables[(idx <= 0 ? focusables.length : idx) - 1].focus();
        else focusables[(idx + 1) % focusables.length].focus();
      };
      root.addEventListener("keydown", keyHandler);
      nodes.closeBtn.focus();
      onStatus("ICS import/export dialog opened.");
    }
    function close() {
      if (!open) return;
      open = false;
      readSeq++;
      layer.setAttribute("hidden", "");
      if (keyHandler) {
        root.removeEventListener("keydown", keyHandler);
        keyHandler = null;
      }
      resetPreview();
      const target = returnFocus;
      returnFocus = null;
      if (!isDestroyed() && target && typeof target.focus === "function") target.focus();
    }
    function destroy() {
      if (open) close();
      if (revokeTimer) {
        clearTimeout(revokeTimer);
        revokeTimer = null;
      }
    }
    return { open: openDialog, close, destroy };
  }

  // src/calloy/index.js
  var VIEWS2 = ["month", "week", "day", "agenda"];
  var NARROW_DEFAULT_VIEW = "agenda";
  var HOST_TEXTS_KEPT = 10;
  function createCalendar(host, options = {}) {
    if (!host || host.nodeType !== 1) {
      throw new CalendarError("HOST_REQUIRED", "A calendar needs an HTML element to render into.");
    }
    const deviceZ = options.zone || deviceZone();
    const hostLocale = usableLocale(options.locale);
    const deviceLocale = usableLocale(typeof navigator !== "undefined" ? navigator.language : null);
    const issues = [];
    const readOnly = options.readOnly === true;
    const monthOverflow = options.monthOverflow === "day" ? "day" : "expand";
    const maxStack = Number.isInteger(options.maxStack) && options.maxStack >= 1 ? options.maxStack : void 0;
    const maxSerializedBytes = resolveLimit(options.maxSerializedBytes, LIMITS.maxSerializedBytes);
    const maxItems = resolveLimit(options.maxItems, LIMITS.maxItems);
    const limitOpts = { maxSerializedBytes, maxItems };
    let doc;
    if (typeof options.data === "string") {
      doc = normalize(parseDocument(options.data), issues, { zone: deviceZ, ...limitOpts });
    } else if (options.data && typeof options.data === "object") {
      doc = normalize(options.data, issues, { zone: deviceZ, ...limitOpts });
    } else {
      doc = emptyDocument({ zone: deviceZ });
    }
    let zone = resolveZone(doc.settings.timezone, deviceZ).zone;
    const pickLocale = () => hostLocale || doc.settings.locale || deviceLocale || "en-US";
    let locale = pickLocale();
    let narrow = typeof host.clientWidth === "number" && host.clientWidth > 0 && host.clientWidth < (options.narrowBreakpoint ?? 760);
    let view = VIEWS2.includes(options.view) ? options.view : narrow && !options.view ? NARROW_DEFAULT_VIEW : doc.settings.defaultView;
    let anchorDate = options.date || todayInZone(zone);
    let expandedDays = /* @__PURE__ */ new Set();
    let expandedClusters = /* @__PURE__ */ new Set();
    let hoursLocked = true;
    let agendaFilter = options.agendaFilter === "all" ? "all" : "tasks";
    const hiddenCategoryIds = /* @__PURE__ */ new Set();
    let agendaState = null;
    let zoneDisplay = doc.settings.zoneDisplay;
    let destroyed = false;
    let baseline = serialize(doc);
    let dirty = false;
    let lastModel = null;
    let navKey = null;
    let navQuiet = 0;
    function refreshOrphanNotice() {
      const fallback = resolveZone(doc.settings?.timezone, deviceZ).zone;
      let count = 0;
      for (const [items, kind] of [[doc.events, "event"], [doc.tasks, "task"]]) {
        for (const item of items ?? []) {
          const p = projectItem(item, kind, fallback);
          count += orphanedOverrideCount(p.item, kind, { zone: p.zone });
        }
      }
      const idx = issues.findIndex((i) => i.code === "orphan_overrides");
      if (count > 0) {
        if (idx === -1) {
          issues.push({
            level: "notice",
            code: "orphan_overrides",
            message: "Some customized occurrences no longer match their repeating rule; they are kept in the document but not shown.",
            count
          });
        } else {
          issues[idx].count = count;
        }
      } else if (idx !== -1) {
        issues.splice(idx, 1);
      }
    }
    refreshOrphanNotice();
    let statusState = "idle";
    let statusEpoch = 0;
    let commitQueued = false;
    let commitGeneration = 0;
    let save = null;
    let inFlight = 0;
    const runningTexts = /* @__PURE__ */ new Map();
    let errorTrace = null;
    let lastReportedStatus = null;
    let lastReportedRepairs = null;
    let hostKnown = knownHostTexts(options.data, baseline);
    let hostSeen = null;
    let conflict = false;
    let undo = null;
    let sheet = null;
    let keyboard = null;
    let pendingDelete = null;
    let focusState = { date: anchorDate, minute: (doc.settings.dayStartHour ?? 8) * 60 };
    const tzSupported = supportsIntlZone();
    if (!tzSupported) {
      zoneDisplay = "device";
      issues.push({ level: "notice", code: "tz_unsupported", message: "Time zones are not supported in this browser; times are shown as your device\u2019s local time." });
    }
    function displayZone() {
      return zoneDisplay === "device" ? deviceZ : zone;
    }
    const readOnlyBlocked = () => {
      stampStatus("This calendar is read-only.");
      return true;
    };
    const callbacks = {
      onNotice: (message) => stampStatus(message),
      onDayNumber: (date) => {
        if (view === "month") {
          view = "day";
          anchorDate = date;
          render();
        }
      },
      onOpenOccurrence: (itemId, key) => {
        openItem(itemId, key);
      },
      onCreate: (date, allDay, startTime) => {
        openSheetAt({ kind: "new", date, allDay, startTime });
      },
      onMore: (date) => {
        if (monthOverflow === "day") {
          view = "day";
          anchorDate = date;
          render();
          return;
        }
        expandedDays = new Set(expandedDays);
        if (expandedDays.has(date)) expandedDays.delete(date);
        else expandedDays.add(date);
        render();
      },
      onMoreAllDay: (date, count) => {
        expandedDays = new Set(expandedDays);
        if (expandedDays.has(date)) expandedDays.delete(date);
        else expandedDays.add(date);
        render();
        stampStatus(expandedDays.has(date) ? `Showing all all-day items on ${dateLong(date, locale)}.` : `${count} all-day items hidden on ${dateLong(date, locale)}.`);
      },
      onExpandCluster: (clusterKey, hiddenCount) => {
        expandedClusters = new Set(expandedClusters);
        if (expandedClusters.has(clusterKey)) expandedClusters.delete(clusterKey);
        else expandedClusters.add(clusterKey);
        render();
        stampStatus(
          expandedClusters.has(clusterKey) ? `Showing all ${hiddenCount + 1} overlapping items.` : `${hiddenCount} overlapping items hidden.`
        );
      },
      onAgendaShift: (dir) => {
        shiftAgendaRange(dir);
      },
      onAgendaFilter: (next) => {
        if ((next === "all" || next === "tasks") && next !== agendaFilter) {
          agendaFilter = next;
          render();
        }
      },
      onToggleDone: (itemId, key) => {
        toggleDone(itemId, key);
      },
      today: () => {
        anchorDate = todayInZone(zone);
        shell.revealDate(anchorDate);
        agendaState = null;
        render();
      },
      toggleHoursLock: () => {
        if (view !== "day" && view !== "week") return;
        hoursLocked = !hoursLocked;
        render();
      },
      prev: () => {
        step(-1);
      },
      next: () => {
        step(1);
      },
      dayPrev: () => {
        goDay(-1);
      },
      dayNext: () => {
        goDay(1);
      },
      setView: (v) => {
        if (!VIEWS2.includes(v)) return;
        if (v !== view) agendaState = null;
        view = v;
        render();
      },
      toggleHideCompleted: () => {
        if (readOnly) return readOnlyBlocked();
        commit({ ...doc, settings: { ...doc.settings, hideCompleted: !doc.settings.hideCompleted } });
      },
      toggleZoneDisplay: () => {
        if (readOnly) return readOnlyBlocked();
        const next = zoneDisplay === "document" ? "device" : "document";
        commit({ ...doc, settings: { ...doc.settings, zoneDisplay: next } });
      },
      onNarrowChange: (isNarrow) => {
        narrow = isNarrow;
        render();
      },
      // Plan §6.5/§6.6: the toolbar's calendar zone link opens the SAME reusable zone picker an
      // item's zone link opens — in calendar mode. openSheetAt owns the read-only guard for it.
      openZonePicker: () => openSheetAt({ kind: "zone" }),
      // Toolbar "ICS" button (render.js owns no guard): opens the import/export dialog below.
      openIcs: () => icsDialog.open(),
      nowLineOptions: options.nowLine
    };
    const sidebar = createSidebar({
      onPickDate(date) {
        anchorDate = date;
        focusState = { ...focusState, date };
        agendaState = null;
        render();
      },
      onToggleCategory(id) {
        if (!hiddenCategoryIds.delete(id)) hiddenCategoryIds.add(id);
        agendaState = null;
        render();
      },
      onNewEvent: readOnly ? void 0 : () => openSheetAt({ kind: "new", date: anchorDate })
    }, { today: todayInZone(displayZone()), firstDayOfWeek: doc.settings.firstDayOfWeek });
    const shell = createShell(host, { ...callbacks, sidebar });
    const narrowController = createNarrowController(host, callbacks.onNarrowChange, {
      breakpoint: options.narrowBreakpoint,
      ResizeObserver: options.ResizeObserver,
      onSidebarFit: (fit) => shell.setSidebarFit(fit),
      // §6.2.1: the editor's 600px breakpoint rides the SAME observer, independent of the 760px
      // view breakpoint. It is measured on the component root — the element sheet.remeasure()
      // measures — and only triggers: the sheet re-measures and moves its action row itself,
      // without a rebuild, so the draft, focus and any armed prompt survive. Never a render():
      // the editor crossing alone changes nothing in the views. `sheet` is assigned just below;
      // a notification before that (or after destroy) has no open editor to move.
      editorTarget: shell.root,
      onEditorChange: () => {
        if (!destroyed && sheet) sheet.remeasure();
      }
    });
    narrow = narrowController.isNarrow();
    shell.setNarrow(narrow);
    shell.setSidebarFit(narrowController.isSidebarFit());
    const SWIPE_MIN_DX = 48;
    const SWIPE_AXIS_RATIO = 1.5;
    const SWIPE_MAX_MS = 800;
    const SWIPE_CLICK_GUARD_MS = 500;
    let swipeTrack = null;
    let swipeConsumedAt = 0;
    function goDay(delta) {
      anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + delta);
      render();
    }
    function onTouchStart(ev) {
      if (view !== "day") return;
      const touches = ev.touches;
      if (!touches || touches.length !== 1) {
        swipeTrack = null;
        return;
      }
      const t = touches[0];
      swipeTrack = { id: t.identifier ?? 0, x0: t.clientX, y0: t.clientY, t0: Date.now() };
    }
    function onTouchCancel() {
      swipeTrack = null;
    }
    function onTouchEnd(ev) {
      const track = swipeTrack;
      swipeTrack = null;
      if (!track || view !== "day") return;
      const list = ev.changedTouches;
      if (!list) return;
      let t = null;
      for (let i = 0; i < list.length; i++) {
        if ((list[i].identifier ?? 0) === track.id) {
          t = list[i];
          break;
        }
      }
      if (!t) return;
      if (Date.now() - track.t0 > SWIPE_MAX_MS) return;
      const dx = t.clientX - track.x0;
      const dy = t.clientY - track.y0;
      if (Math.abs(dx) < SWIPE_MIN_DX) return;
      if (Math.abs(dx) < SWIPE_AXIS_RATIO * Math.abs(dy)) return;
      swipeConsumedAt = Date.now();
      if (dx < 0) goDay(1);
      else goDay(-1);
    }
    function onSwipedClick(ev) {
      if (Date.now() - swipeConsumedAt > SWIPE_CLICK_GUARD_MS) return;
      swipeConsumedAt = 0;
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      if (typeof ev.stopPropagation === "function") ev.stopPropagation();
    }
    const swipeTarget = shell.viewContainer || shell.view;
    function attachSwipe() {
      swipeTarget.addEventListener("touchstart", onTouchStart);
      swipeTarget.addEventListener("touchend", onTouchEnd);
      swipeTarget.addEventListener("touchcancel", onTouchCancel);
      swipeTarget.addEventListener("click", onSwipedClick, true);
    }
    function detachSwipe() {
      swipeTarget.removeEventListener("touchstart", onTouchStart);
      swipeTarget.removeEventListener("touchend", onTouchEnd);
      swipeTarget.removeEventListener("touchcancel", onTouchCancel);
      swipeTarget.removeEventListener("click", onSwipedClick, true);
      swipeTrack = null;
      swipeConsumedAt = 0;
    }
    attachSwipe();
    const sheetLayer = el("div", { class: "ntcal-sheet-layer" });
    shell.root.appendChild(sheetLayer);
    sheet = createSheet(sheetLayer, {
      onSave: sheetAction(handleSheetSave),
      onDelete: sheetAction(handleSheetDelete),
      onRevert: sheetAction(handleSheetRevert),
      // §10.7/A-50: the Manage-categories delete confirm states how many items will be left
      // uncategorized. The sheet has no document, so the host supplies the count.
      categoryUsage: (id) => [...doc.events ?? [], ...doc.tasks ?? []].filter((item) => item.categoryId === id).length,
      // §6.2/§6.4: when the element that opened the sheet is gone, focus lands on the roving cell.
      fallbackFocus: () => keyboard?.focusCell(focusState.date)
    });
    const icsDialog = createIcsDialog({
      root: shell.root,
      readOnly,
      limitOpts,
      getDoc: () => doc,
      getZone: () => zone,
      isDestroyed: () => destroyed,
      onCommitDoc: (nextDoc, opts) => commit(nextDoc, opts),
      onReadOnlyBlocked: readOnlyBlocked,
      onStatus: stampStatus
    });
    function shiftAgendaRange(dir, focusDate) {
      if (view !== "agenda") return false;
      const sign = dir < 0 ? -1 : 1;
      const offset = sign * LIMITS.agendaHorizonDays;
      const base = currentRange();
      const start = addDays(base.start, offset);
      const endExclusive = addDays(base.endExclusive, offset);
      const probe = buildModel(doc, { start, endExclusive }, { zone, zoneDisplay, deviceZone: deviceZ, hiddenCategoryIds });
      if (probe.notices.some((n) => n.code === "limit_exceeded")) {
        agendaState = { anchor: anchorDate, dir: sign };
        render();
        stampStatus(agendaRefusalText(sign));
        return false;
      }
      anchorDate = start;
      focusState = { ...focusState, date: focusDate ?? start };
      agendaState = null;
      render();
      return true;
    }
    function step(delta) {
      if (view === "agenda") {
        shiftAgendaRange(delta);
        return;
      }
      agendaState = null;
      if (view === "month") {
        anchorDate = addMonthsClamped(anchorDate, delta);
      } else if (view === "week") {
        anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + 7 * delta);
      } else {
        anchorDate = civilDateFromOrdinal(dayOrdinal(anchorDate) + delta);
      }
      render();
    }
    function commit(nextDoc, opts = {}) {
      const previous = doc;
      const next = normalize(nextDoc, opts.issues ?? [], { zone: deviceZ, ...limitOpts });
      doc = next;
      if (doc.settings.timezone !== previous.settings.timezone) zone = resolveZone(doc.settings.timezone, deviceZ).zone;
      zoneDisplay = doc.settings.zoneDisplay;
      locale = pickLocale();
      refreshOrphanNotice();
      baseline = serialize(doc);
      if (conflict) dirty = true;
      if (statusState === "saving" || statusState === "saved") statusState = "idle";
      statusEpoch += 1;
      if (opts.undo) rememberUndo(previous, opts.undo);
      else clearUndo();
      scheduleCommit();
      render();
    }
    function rememberUndo(previousDoc, label) {
      clearUndo();
      undo = {
        doc: previousDoc,
        label,
        timer: setTimeout(() => {
          undo = null;
          if (!destroyed) render();
        }, 8e3)
      };
      if (undo.timer && typeof undo.timer.unref === "function") undo.timer.unref();
    }
    function clearUndo() {
      if (undo?.timer) clearTimeout(undo.timer);
      undo = null;
    }
    function doUndo() {
      if (!undo) return;
      const snapshot = undo.doc;
      clearUndo();
      commit(snapshot);
      stampStatus("Undone");
    }
    function scheduleCommit() {
      if (commitQueued) return;
      commitQueued = true;
      const generation = commitGeneration;
      Promise.resolve().then(() => {
        if (generation !== commitGeneration) return;
        commitQueued = false;
        flushCommit();
      });
    }
    function flushCommit() {
      if (destroyed || readOnly) return;
      const text = baseline;
      if (save && save.text === text && !save.failed) return;
      if (!conflict) {
        const hostText = readHostText();
        if (hostText === null ? !save?.conflicted : recognizeHostText(hostText)) {
          fireCommit(text);
          return;
        }
      }
      const taken = save?.conflicted ? save.taken : null;
      save = { text, sent: false, running: false, failed: true, conflicted: true, taken };
      dirty = true;
      if (!conflict) setConflict();
    }
    function recognizeHostText(text) {
      let at = hostKnown.lastIndexOf(text);
      if (at < 0) {
        at = hostKnown.findLastIndex((known) => sameText(known, text));
        if (at >= 0) hostKnown[at] = text;
        else if (sameText(text, baseline)) at = hostKnown.push(text) - 1;
        else return false;
      }
      if (inFlight === 0) hostKnown = hostKnown.slice(at);
      hostSeen = text;
      return true;
    }
    function rememberHostText(text) {
      if (typeof options.getData !== "function" || hostKnown.at(-1) === text) return;
      hostKnown = [...hostKnown.filter((known) => known !== text), text];
      trimHostTexts();
    }
    function trimHostTexts() {
      const settledTexts = hostKnown.filter((known) => known !== hostSeen && !runningTexts.has(known));
      const excess = settledTexts.length - HOST_TEXTS_KEPT;
      if (excess <= 0) return;
      const dropped = new Set(settledTexts.slice(0, excess));
      hostKnown = hostKnown.filter((known) => !dropped.has(known));
    }
    function setConflict() {
      conflict = true;
      statusState = "conflict";
      statusEpoch += 1;
      if (!destroyed) paintStatus();
    }
    function readHostText() {
      if (typeof options.getData !== "function") return null;
      try {
        const text = options.getData();
        return typeof text === "string" ? text : null;
      } catch {
        return null;
      }
    }
    async function copyMyData() {
      let message = "Copied";
      try {
        await navigator.clipboard.writeText(serialize(doc));
      } catch {
        message = "Could not copy \u2014 the clipboard is not available. Your edits are still in this calendar.";
      }
      if (!destroyed) stampStatus(message, conflict ? conflictActions() : null);
    }
    function conflictActions() {
      return [
        { label: "Copy my data", onClick: copyMyData },
        { label: "Reload", onClick: reloadFromHost }
      ];
    }
    function reloadFromHost() {
      const text = readHostText();
      if (text === null) {
        setConflict();
        return;
      }
      try {
        instance.setDocument(text);
      } catch (error) {
        reportError(error);
        stampStatus(error?.message ?? "That text could not be loaded.");
      }
    }
    function reportError(error) {
      if (!(error instanceof CalendarError)) return;
      try {
        options.onError?.(error);
      } catch {
      }
    }
    function reportLoadRepairs(repairs) {
      if (!repairs || repairs.length === 0) return;
      const fingerprint = repairs.map((i) => `${i.level}|${i.code}|${i.message}|${i.itemId ?? ""}|${i.path ?? ""}`).join(";");
      if (fingerprint !== lastReportedRepairs) {
        lastReportedRepairs = fingerprint;
        if (options.onStatus) {
          try {
            options.onStatus({ state: "repaired", count: repairs.length, issues: repairs.map((i) => ({ ...i })) });
          } catch {
          }
        }
      }
      if (!readOnly) scheduleCommit();
    }
    function fireCommit(text) {
      if (!options.onCommit) return;
      const mine = { text, sent: true, running: true, failed: false, conflicted: false, taken: null };
      save = mine;
      inFlight += 1;
      runningTexts.set(text, (runningTexts.get(text) ?? 0) + 1);
      rememberHostText(text);
      if (statusState === "error") {
        statusState = "idle";
        paintStatus();
      }
      let result;
      try {
        result = options.onCommit({ doc: text, issues: [...issues] });
      } catch {
        settleCommit(mine, false);
        return;
      }
      if (result && typeof result.then === "function") {
        if (save === mine) {
          dirty = true;
          if (!destroyed) paintStatus();
        }
        result.then(() => settleCommit(mine, true), () => settleCommit(mine, false));
      } else {
        settleCommit(mine, true);
      }
    }
    function settleCommit(mine, ok) {
      mine.running = false;
      inFlight -= 1;
      const left = runningTexts.get(mine.text) - 1;
      if (left > 0) runningTexts.set(mine.text, left);
      else runningTexts.delete(mine.text);
      if (errorTrace) errorTrace[save === mine ? "newestSettled" : "olderSettled"] = true;
      const before = { dirty, statusState };
      if (save === mine ? !ok : ok && overwroteNewest(mine)) {
        save.failed = true;
        dirty = true;
        if (!conflict && statusState !== "error") {
          statusState = "error";
          statusEpoch += 1;
        }
      } else if (save === mine && !mine.failed && mine.text === baseline) {
        dirty = false;
        if (mine.saidSaved && statusState !== "saved") {
          statusState = "saved";
          statusEpoch += 1;
        }
      }
      if (destroyed) return;
      if (inFlight === 0) {
        const hostText = readHostText();
        if (hostText !== null) recognizeHostText(hostText);
        else if (save === mine && !dirty) hostKnown = [baseline];
      }
      trimHostTexts();
      if (dirty !== before.dirty || statusState !== before.statusState) paintStatus();
    }
    function overwroteNewest(mine) {
      if (destroyed || !save || !save.sent || save.running || save.failed) return false;
      const hostText = readHostText();
      return hostText !== null && sameText(hostText, mine.text) && !sameText(hostText, save.text);
    }
    function traceError() {
      if (errorTrace) return;
      const before = { save, failed: save?.failed, dirty, conflict, statusState };
      const trace = { olderSettled: false, newestSettled: false };
      trace.timer = setTimeout(() => {
        errorTrace = null;
        if (!trace.olderSettled || trace.newestSettled || save !== before.save || statusState !== "error") return;
        if (save) save.failed = before.failed;
        ({ dirty, conflict, statusState } = before);
        statusEpoch += 1;
        paintStatus();
      }, 0);
      errorTrace = trace;
    }
    function reportedSaved(olderRunning) {
      if (save?.running) {
        if (olderRunning && save.failed) return null;
        if (!olderRunning) save.failed = false;
        save.saidSaved = true;
        return "saving";
      }
      if (save?.failed) {
        const hostText = save.sent ? null : readHostText();
        let stored;
        if (hostText !== null) {
          if (!recognizeHostText(hostText)) {
            if (!conflict) setConflict();
            return null;
          }
          stored = sameText(hostText, baseline);
        } else {
          if (olderRunning && statusState !== "saving") return null;
          const kept = save.sent ? save.text : save.taken;
          if (!kept) {
            if (!conflict) setConflict();
            return null;
          }
          if (kept !== baseline) save = { text: kept, sent: true, running: false, failed: false, conflicted: false, taken: null };
          stored = kept === baseline;
        }
        if (!stored) {
          scheduleCommit();
          return "idle";
        }
        markStored();
      } else if (save?.text === baseline) dirty = false;
      else if (commitQueued) return "idle";
      return "saved";
    }
    function markStored() {
      save = { text: baseline, sent: true, running: false, failed: false, conflicted: false, taken: null };
      dirty = false;
    }
    function retryCommit() {
      if (save) save.failed = true;
      flushCommit();
    }
    function sheetAction(handler) {
      return (...args) => {
        try {
          return handler(...args);
        } catch (error) {
          if (!(error instanceof CalendarError)) throw error;
          reportError(error);
          return { ok: false, errors: [{ field: null, message: error.message }], warnings: [] };
        }
      };
    }
    function civilStartOf(key) {
      const at = String(key ?? "").lastIndexOf("@");
      return at === -1 ? String(key ?? "") : String(key).slice(at + 1);
    }
    function itemIdOf(key) {
      const at = String(key ?? "").lastIndexOf("@");
      return at === -1 ? null : String(key).slice(0, at);
    }
    function openSheetAt(target = {}) {
      guard();
      const creating = target.kind === "new" || target.kind === "zone" || target.kind === "category" && !target.id;
      if (readOnly && creating) return readOnlyBlocked();
      if (sheet.isOpen()) sheet.closeNow();
      const originDate = target.date ?? (typeof document !== "undefined" && document.activeElement ? ownerValue(document.activeElement, "ntcalDate") : null);
      const returnFocus = target.returnFocus ?? (target.key ? () => refocusKey(target.key, originDate) : null);
      const spec = sheetSpec({ ...target, returnFocus, originDate });
      if (!spec) return;
      sheet.open(spec);
    }
    function openItem(itemId, key) {
      if (typeof options.onOpenItem === "function") {
        let suppressed = false;
        try {
          suppressed = options.onOpenItem(itemRef(itemId, key)) === true;
        } catch {
        }
        if (suppressed) return;
      }
      openSheetAt({ kind: "occurrence", id: itemId, key });
    }
    function itemRef(itemId, key) {
      const occ = lastModel?.occurrences.find((o) => o.key === key);
      return {
        itemId,
        occurrenceKey: key,
        date: occ?.start?.date ?? civilStartOf(key).slice(0, 10),
        allDay: Boolean(occ?.allDay),
        kind: occ?.kind ?? ((doc.tasks ?? []).some((t) => t.id === itemId) ? "task" : "event")
      };
    }
    function refocusKey(key, date) {
      if (date) {
        const cell2 = findByDataset(shell.view, "ntcalDate", date);
        const scoped = cell2 ? findByDataset(cell2, "occKey", key) : null;
        if (scoped && typeof scoped.focus === "function") {
          scoped.focus({ preventScroll: true });
          return;
        }
      }
      const node = findByDataset(shell.view, "occKey", key);
      if (node && typeof node.focus === "function") {
        node.focus({ preventScroll: true });
        return;
      }
      const at = key.lastIndexOf("@");
      const keyDate = at >= 0 ? key.slice(at + 1, at + 11) : null;
      const cell = keyDate ? findByDataset(shell.view, "ntcalDate", keyDate) : null;
      if (cell && typeof cell.focus === "function") cell.focus();
    }
    function sheetSpec(target) {
      const base = {
        categories: doc.categories,
        settings: doc.settings,
        // timezone-migration-plan §6.1: every date and time in the draft is a civil value in
        // `draft.zone`, the item's own zone. `zone` repeats it for the sheet's readouts; the display
        // zone is what the views show, for the "Shows as …" helper text when the two differ (T-13).
        zone: displayZone(),
        displayZone: displayZone(),
        locale,
        readOnly,
        returnFocus: target.returnFocus ?? null,
        // The day cell the sheet was opened from (openSheetAt): a multi-day event's chips share one
        // occurrence key and one item id across every covered day (§5.3), so post-save focus needs
        // this date to land back on the day the user came from.
        originDate: target.originDate ?? null
      };
      if (target.kind === "category") {
        const existing = target.id ? doc.categories.find((c) => c.id === target.id) : null;
        return {
          ...base,
          mode: "category",
          draft: existing ? { ...existing } : { id: null, name: "", color: null }
        };
      }
      if (target.kind === "zone") {
        return { ...base, mode: "zone", draft: { zone: doc.settings.timezone ?? null } };
      }
      if (target.kind === "new") {
        const date = target.date || anchorDate;
        const allDay = target.allDay !== false;
        const kind = target.itemKind === "task" ? "task" : "event";
        const itemZone = typeof target.zone === "string" && target.zone ? target.zone : displayZone();
        const startTime = target.startTime || `${String(doc.settings.dayStartHour).padStart(2, "0")}:00`;
        const start = allDay ? date : `${date}T${startTime}`;
        const end = allDay ? date : shiftCivil(start, 60);
        const draft2 = kind === "task" ? { kind, id: null, title: "", description: "", categoryId: null, color: null, dueDate: date, dueTime: null, done: false, recurrence: null, zone: itemZone } : { kind, id: null, title: "", description: "", categoryId: null, color: null, allDay, start, end, recurrence: null, zone: itemZone };
        return { ...base, zone: itemZone, mode: "create", draft: draft2, scope: "series" };
      }
      const id = target.id ?? (target.kind === "occurrence" ? itemIdOf(target.key) : null);
      const item = id ? (doc.events ?? []).find((e) => e.id === id) ?? (doc.tasks ?? []).find((t) => t.id === id) ?? null : null;
      if (!item) return null;
      const isTask = isTaskItem(item);
      const isRepeating2 = Boolean(item.recurrence || Array.isArray(item.rdates) && item.rdates.length > 0);
      const civilStart = target.kind === "occurrence" && isRepeating2 && target.key ? civilStartOf(target.key) : null;
      const overrides = civilStart ? findOverride(item, isTask ? "task" : "event", civilStart) ?? null : null;
      const draft = draftFromItem(item, { kind: isTask ? "task" : "event", overrides, civilStart, zone: displayZone() });
      return {
        ...base,
        zone: draft.zone,
        mode: "edit",
        itemId: item.id,
        occurrenceKey: target.kind === "occurrence" ? target.key : null,
        overridden: Boolean(overrides),
        // The scope choice is only meaningful against a *specific* occurrence: a key-less open of a
        // recurring item edits the series itself, so its scope starts at 'series' and the sheet's
        // chooser (and Delete label) never claim an occurrence that is not identified (§6.2).
        scope: target.kind === "occurrence" && isRepeating2 && target.key ? "occurrence" : "series",
        draft
      };
    }
    function handleSheetSave(draft, spec) {
      const now = Date.now();
      if (spec.mode === "category") return saveCategory(draft, spec);
      if (spec.mode === "zone") {
        const zone2 = typeof draft.zone === "string" ? draft.zone.trim() : "";
        const resolved = zone2 ? resolveZone(zone2, null) : null;
        if (!resolved || resolved.source === "device") {
          return { ok: false, errors: [{ field: "zone", message: MESSAGES.zoneRequired }], warnings: [] };
        }
        if (resolved.zone === doc.settings.timezone) return { ok: true };
        commit({ ...doc, settings: { ...doc.settings, timezone: resolved.zone } });
        return { ok: true };
      }
      const fallbackZone = displayZone();
      let base = doc;
      let itemDraft = draft;
      if (draft.newCategory) {
        const nameErrors = validateCategory(doc, { name: draft.newCategory.name });
        if (nameErrors.length) {
          return { ok: false, errors: nameErrors.map((message) => ({ field: "newCategory", message })), warnings: [] };
        }
        try {
          const id = nextId("c", (doc.categories ?? []).map((c) => c.id));
          base = addCategory(doc, { id, name: String(draft.newCategory.name).trim(), color: draft.newCategory.color ?? null }, { now });
          itemDraft = { ...draft, categoryId: id };
          delete itemDraft.newCategory;
        } catch (e) {
          reportError(e);
          return { ok: false, errors: [{ field: "newCategory", message: e?.message ?? "Could not add that category." }], warnings: [] };
        }
      }
      if (spec.scope === "occurrence" && spec.occurrenceKey) {
        const series = (doc.events ?? []).find((e) => e.id === spec.itemId) ?? (doc.tasks ?? []).find((t) => t.id === spec.itemId);
        const occKind = series && isTaskItem(series) ? "task" : "event";
        const occStart = civilStartOf(spec.occurrenceKey);
        const seriesRepeats = Boolean(series?.recurrence || Array.isArray(series?.rdates) && series.rdates.length > 0);
        const original = seriesRepeats ? draftFromItem(series, { kind: occKind, civilStart: occStart, overrides: findOverride(series, occKind, occStart) ?? null, zone: fallbackZone }) : null;
        const { errors, warnings } = validateDraft(itemDraft, {
          zone: fallbackZone,
          locale,
          termEnd: doc.settings.termEnd,
          doc,
          original,
          ...limitOpts
        });
        if (errors.length) return { ok: false, errors, warnings };
        let next;
        try {
          next = saveOccurrence(base, spec.itemId, civilStartOf(spec.occurrenceKey), itemDraft, { now, zone: fallbackZone });
        } catch (error) {
          if (error instanceof CalendarError && error.code === "INVALID_ZONE") {
            return { ok: false, errors: [{ field: "zone", message: MESSAGES.zoneRequired }], warnings };
          }
          throw error;
        }
        if (next === doc) {
          surfaceWarnings(warnings);
          focusOccurrence(spec.occurrenceKey, spec.originDate);
          return { ok: true };
        }
        commit(next, { undo: "Saved" });
        surfaceWarnings(warnings);
        focusOccurrence(spec.occurrenceKey, spec.originDate);
        return { ok: true };
      }
      if (spec.occurrenceKey) {
        const baseItem = (doc.events ?? []).find((e) => e.id === spec.itemId) ?? (doc.tasks ?? []).find((t) => t.id === spec.itemId);
        if (baseItem) {
          const kind = isTaskItem(baseItem) ? "task" : "event";
          const baseRepeats = Boolean(baseItem.recurrence || Array.isArray(baseItem.rdates) && baseItem.rdates.length > 0);
          const civilStart = baseRepeats ? civilStartOf(spec.occurrenceKey) : null;
          const shown = civilStart ? draftFromItem(baseItem, { kind, civilStart, overrides: findOverride(baseItem, kind, civilStart) ?? null, zone: fallbackZone }) : null;
          const dateOf = (d) => String((kind === "task" ? d?.dueDate : d?.start) ?? "").slice(0, 10);
          const rebased = seriesDraftFromOccurrence(baseItem, civilStart, itemDraft, {
            changed: spec.changed,
            dateMoved: Boolean(shown) && dateOf(itemDraft) !== dateOf(shown),
            zone: fallbackZone
          });
          if (rebased.errors.length) return { ok: false, errors: rebased.errors, warnings: [] };
          itemDraft = rebased.draft;
        }
      }
      const result = applyDraft(base, itemDraft, { zone: fallbackZone, locale, termEnd: doc.settings.termEnd, now, ...limitOpts });
      if (result.errors.length) return { ok: false, errors: result.errors, warnings: result.warnings };
      commit(result.doc, { undo: "Saved" });
      const notes = [];
      if (result.moved) {
        notes.push(`${result.moved} customized occurrence${result.moved === 1 ? "" : "s"} moved with the rest.`);
      }
      if (result.rewalled) {
        notes.push(`${result.rewalled} customized occurrence${result.rewalled === 1 ? "" : "s"} kept ${result.rewalled === 1 ? "its" : "their"} local time${result.rewalled === 1 ? "" : "s"}.`);
      }
      for (const w of result.warnings ?? []) if (w?.message) notes.push(w.message);
      if (notes.length) stampStatus(notes.join(" "));
      focusItem(result.item.id, spec.originDate);
      return { ok: true };
    }
    function surfaceWarnings(warnings) {
      const lines = (warnings ?? []).map((w) => w?.message).filter(Boolean);
      if (lines.length) stampStatus(lines.join(" "));
    }
    function handleSheetDelete(spec, scope) {
      const now = Date.now();
      if (spec.mode === "category") {
        if (readOnly) {
          stampStatus("This calendar is read-only.");
          return { ok: false, errors: [], warnings: [] };
        }
        commit(removeCategory(doc, spec.draft.id, { now }), { undo: "Category deleted" });
        return { ok: true };
      }
      if (scope === "occurrence" && !spec.occurrenceKey) {
        return { ok: false, errors: [{ field: null, message: "No single occurrence is identified \u2014 reopen the item from the occurrence you mean." }], warnings: [] };
      }
      if (scope === "occurrence" && spec.occurrenceKey) {
        commit(skipOccurrence(doc, spec.itemId, civilStartOf(spec.occurrenceKey), { now }), { undo: "Deleted" });
        return { ok: true };
      }
      const kind = (doc.tasks ?? []).some((t) => t.id === spec.itemId) ? "task" : "event";
      commit(removeItem(doc, kind, spec.itemId, { now }), { undo: "Deleted" });
      return { ok: true };
    }
    function handleSheetRevert(spec) {
      const next = removeOverride(doc, spec.itemId, civilStartOf(spec.occurrenceKey), { now: Date.now() });
      commit(next, { undo: "Reverted" });
      return { ok: true };
    }
    function saveCategory(draft, spec) {
      if (readOnly) {
        stampStatus("This calendar is read-only.");
        return { ok: false, errors: [], warnings: [] };
      }
      const errors = validateCategory(doc, { name: draft.name, id: draft.id });
      if (errors.length) return { ok: false, errors: errors.map((message) => ({ field: "name", message })) };
      const now = Date.now();
      const prevIds = draft.id ? null : new Set((doc.categories ?? []).map((c) => c.id));
      const next = draft.id ? updateCategory(doc, draft.id, { name: String(draft.name).trim(), color: draft.color }, { now }) : addCategory(doc, { name: String(draft.name).trim(), color: draft.color }, { now });
      commit(next, { undo: "Saved" });
      if (!draft.id) {
        const created = (next.categories ?? []).find((c) => !prevIds.has(c.id));
        return { ok: true, category: created ? { ...created } : null };
      }
      return { ok: true };
    }
    function toggleDone(itemId, key) {
      if (readOnly) return readOnlyBlocked();
      const occ = lastModel?.occurrences.find((o) => o.key === key);
      const dueDate = civilStartOf(key).slice(0, 10);
      try {
        commit(toggleTaskDone(doc, itemId, dueDate, { now: Date.now() }));
        const title = String(occ?.title ?? (doc.tasks ?? []).find((t) => t.id === itemId)?.title ?? "").trim() || "Task";
        stampStatus(occ?.done ? `${title} not done` : `${title} completed`);
      } catch (e) {
        reportError(e);
        stampStatus(e?.message ?? "Could not update that task.");
      }
    }
    function focusOccurrence(key, date) {
      const cell = date ? findByDataset(shell.view, "ntcalDate", date) : null;
      const node = (cell && findByDataset(cell, "occKey", key)) ?? findByDataset(shell.view, "occKey", key);
      if (node && typeof node.focus === "function") {
        node.focus();
        return;
      }
      const at = key.lastIndexOf("@");
      const day = (at >= 0 ? key.slice(at + 1, at + 11) : null) ?? date;
      const dayCell = day ? findByDataset(shell.view, "ntcalDate", day) : null;
      if (dayCell && typeof dayCell.focus === "function") dayCell.focus();
    }
    function focusItem(id, date) {
      const cell = date ? findByDataset(shell.view, "ntcalDate", date) : null;
      const node = (cell && (findByDataset(cell, "itemId", id) ?? findByDatasetPrefix(cell, "occKey", `${id}@`))) ?? findByDataset(shell.view, "itemId", id) ?? findByDatasetPrefix(shell.view, "occKey", `${id}@`);
      if (node && typeof node.focus === "function") {
        node.focus();
        return;
      }
      const dayCell = date ? findByDataset(shell.view, "ntcalDate", date) : null;
      if (dayCell && typeof dayCell.focus === "function") dayCell.focus();
    }
    function titleFor(range) {
      if (view === "month") return monthTitle(anchorDate, locale);
      if (view === "day") return dateLong(anchorDate, locale);
      const last = addDays(range.endExclusive, -1);
      const startYear = range.start.slice(0, 4);
      const endYear = last.slice(0, 4);
      const tail = startYear === endYear ? `, ${startYear}` : `, ${startYear} \u2013 ${endYear}`;
      return `${dateShort(range.start, locale)} \u2013 ${dateShort(last, locale)}${tail}`;
    }
    function requestDelete(itemId, key) {
      if (readOnly) return readOnlyBlocked();
      const now = Date.now();
      if (pendingDelete && pendingDelete.key === key && now - pendingDelete.at < 4e3) {
        clearTimeout(pendingDelete.timer);
        pendingDelete = null;
        deleteOccurrence(itemId, key);
        return;
      }
      if (pendingDelete) clearTimeout(pendingDelete.timer);
      const title = titleOfKey(key) ?? "this item";
      const timer = setTimeout(() => {
        pendingDelete = null;
      }, 4e3);
      if (typeof timer?.unref === "function") timer.unref();
      pendingDelete = { key, at: now, timer };
      stampStatus(`Press Delete again to remove \u201C${title}\u201D.`);
    }
    function titleOfKey(key) {
      const occ = lastModel?.occurrences.find((o) => o.key === key);
      return occ?.title ?? null;
    }
    function deleteOccurrence(itemId, key) {
      const occ = lastModel?.occurrences.find((o) => o.key === key);
      const date = occ?.start?.date ?? civilStartOf(key).slice(0, 10);
      try {
        if (occ?.recurring) {
          commit(skipOccurrence(doc, itemId, civilStartOf(key), { now: Date.now() }), { undo: "Deleted" });
        } else {
          const kind = occ?.kind === "task" ? "task" : "event";
          commit(removeItem(doc, kind, itemId, { now: Date.now() }), { undo: "Deleted" });
        }
        stampStatus(occ?.recurring ? "Occurrence deleted" : "Deleted");
        focusState = { ...focusState, date };
        render();
        keyboard?.focusCell(date);
      } catch (error) {
        reportError(error);
        stampStatus(error?.message ?? "Could not delete that item.");
      }
    }
    function cancelExpansion() {
      if (expandedDays.size || expandedClusters.size) {
        expandedDays = /* @__PURE__ */ new Set();
        expandedClusters = /* @__PURE__ */ new Set();
        render();
        stampStatus("Collapsed");
        return true;
      }
      return false;
    }
    function gridHours() {
      const { dayStartHour, dayEndHour } = doc.settings;
      if (!hoursLocked) return { dayStartHour: 0, dayEndHour: 24 };
      return dayStartHour !== 0 || dayEndHour !== 24 ? { dayStartHour, dayEndHour } : { dayStartHour: 7, dayEndHour: 22 };
    }
    function attachKeyboard(root, range) {
      if (keyboard) {
        keyboard.detach();
        keyboard = null;
      }
      if (!root) return;
      if (focusState.date < range.start || focusState.date >= range.endExclusive) {
        focusState = { ...focusState, date: view === "month" ? anchorDate : range.start };
      }
      const isTimeGrid = view === "day" || view === "week";
      const { dayStartHour, dayEndHour } = isTimeGrid ? gridHours() : { dayStartHour: 0, dayEndHour: 24 };
      const minMinute = dayStartHour * 60;
      const maxMinute = dayEndHour * 60 - doc.settings.slotMinutes;
      if (isTimeGrid) focusState = { ...focusState, minute: Math.max(minMinute, Math.min(maxMinute, focusState.minute)) };
      keyboard = createGridKeyboard({
        root,
        getState: () => focusState,
        setState: (next) => {
          focusState = next;
        },
        getContext: () => ({
          view,
          firstDayOfWeek: doc.settings.firstDayOfWeek,
          today: todayInZone(zone),
          slotMinutes: doc.settings.slotMinutes,
          minMinute,
          maxMinute
        }),
        isBlocked: () => sheet.isOpen(),
        actions: {
          setView: (next) => callbacks.setView(next),
          page: (dir) => step(dir),
          navigateTo: (date, minute) => {
            if (view === "agenda" && date !== todayInZone(zone)) {
              const range2 = currentRange();
              const dir = date === addDays(range2.start, -1) ? -1 : date === range2.endExclusive ? 1 : 0;
              if (dir !== 0) {
                if (shiftAgendaRange(dir, date)) keyboard?.focusCell(date);
                return;
              }
            }
            focusState = { ...focusState, date, minute: minute ?? focusState.minute };
            anchorDate = date;
            render();
            keyboard?.focusCell(date, minute);
          },
          create: (date, allDay, startTime) => openSheetAt({ kind: "new", date, allDay, startTime }),
          open: (itemId, key) => openItem(itemId, key),
          toggleDone: (itemId, key) => toggleDone(itemId, key),
          remove: (itemId, key) => requestDelete(itemId, key),
          escape: () => {
            if (sheet.isOpen()) {
              sheet.closeNow();
              return;
            }
            cancelExpansion();
          }
        }
      });
    }
    function render() {
      if (destroyed) return;
      const activeBefore = typeof document !== "undefined" ? document.activeElement : null;
      const focusWasInView = Boolean(activeBefore && isInside2(activeBefore, shell.view));
      const focusKeyBefore = focusWasInView ? ownerValue(activeBefore, "occKey") : null;
      const focusDateBefore = focusWasInView ? ownerValue(activeBefore, "ntcalDate") : null;
      const focusCheckBefore = focusWasInView ? ownerValue(activeBefore, "occCheck") : null;
      shell.setViewActive(view);
      shell.setNarrow(narrow);
      shell.setDayArrows(narrow && view === "week");
      shell.setHoursLock(view === "day" || view === "week", hoursLocked);
      shell.setHideCompleted(doc.settings.hideCompleted, readOnly);
      const label = zoneLabel(Date.now(), zone);
      const chip = zoneDisplay === "device" && zone !== deviceZ ? `Showing ${zoneLabel(Date.now(), deviceZ)} (planner: ${label})` : `${label}`;
      shell.setZoneChip(chip, `${doc.settings.timezone} (${zone})`);
      shell.setZonePickHint(`Calendar time zone: ${doc.settings.timezone}`);
      const range = currentRange();
      shell.setTitle(titleFor(range));
      sidebar.setContext({
        date: anchorDate,
        today: todayInZone(displayZone()),
        weekRange: view === "week" ? { start: range.start, end: addDays(range.endExclusive, -1) } : null,
        categories: doc.categories,
        hiddenCategoryIds: [...hiddenCategoryIds],
        firstDayOfWeek: doc.settings.firstDayOfWeek,
        locale,
        view
      });
      const modelRange = { start: range.start, endExclusive: range.endExclusive };
      const model = buildModel(doc, modelRange, {
        zone,
        zoneDisplay,
        deviceZone: deviceZ,
        hiddenCategoryIds
      });
      lastModel = model;
      const notices = [];
      if (!tzSupported) notices.push("Time zones are not supported in this browser; times are shown as your device\u2019s local time.");
      for (const n of model.notices) notices.push(`\u26A0 ${n.message}`);
      if (doc.settings.hideCompleted) notices.push("Hide completed is on \u2014 completed items are hidden from the Agenda.");
      shell.setNotice(notices);
      shell.nowLine.detach();
      let viewRoot = null;
      if (view === "month") {
        const rows = Math.round((dayOrdinal(range.endExclusive) - dayOrdinal(range.start)) / 7);
        const measured = typeof shell.view.clientHeight === "number" && shell.view.clientHeight > 0 ? Math.floor(shell.view.clientHeight / rows) : 0;
        const plan = planMonth(model, range, {
          rows,
          cellHeight: measured > 0 ? Math.max(96, measured) : 160,
          termStart: doc.settings.termStart,
          termEnd: doc.settings.termEnd,
          expandedDays
        });
        viewRoot = renderMonth(shell.view, { plan, locale, titleId: shell.titleId, callbacks, monthOverflow });
      } else if (view === "agenda") {
        const tasksOnly = agendaFilter === "tasks";
        let extraOverdue = [];
        if (tasksOnly && doc.tasks.length > 0) {
          const overdueEnd = range.start <= model.todayDate ? range.start : addDays(model.todayDate, 1);
          const overdueStart = addDays(model.todayDate, -365);
          if (overdueStart < overdueEnd) {
            const overdueModel = buildModel(
              { ...doc, events: [] },
              { start: overdueStart, endExclusive: overdueEnd },
              { zone, zoneDisplay, deviceZone: deviceZ, hiddenCategoryIds }
            );
            extraOverdue = overdueModel.occurrences.filter((o) => o.kind === "task" && o.overdue === true && !o.done);
          }
        }
        const plan = planAgenda(model, range, {
          hideCompleted: doc.settings.hideCompleted,
          tasksOnly,
          extraOverdue
        });
        viewRoot = renderAgenda(shell.view, {
          model,
          plan,
          range,
          locale,
          callbacks,
          readOnly,
          filter: agendaFilter,
          capped: model.notices.some((n) => n.code === "limit_exceeded"),
          refusedDir: agendaState?.anchor === anchorDate ? agendaState.dir : null
        });
      } else {
        const plan = planTimeGrid(model, range, {
          ...gridHours(),
          slotMinutes: doc.settings.slotMinutes,
          maxStack,
          expandedClusters,
          expandedDays
        });
        const handle = renderTimeGrid(shell.view, {
          model,
          plan,
          range,
          locale,
          settings: doc.settings,
          titleId: shell.titleId,
          callbacks,
          readOnly,
          locked: hoursLocked,
          selectedDate: anchorDate
        });
        viewRoot = handle.root;
        const z = displayZone();
        shell.nowLine.attach(() => handle.setNow(instantToCivil(Date.now(), z)));
      }
      attachKeyboard(viewRoot, range);
      if (focusWasInView) {
        const check = focusCheckBefore ? findByDataset(shell.view, "occCheck", focusCheckBefore) : null;
        if (check) check.focus({ preventScroll: true });
        else if (focusKeyBefore) refocusKey(focusKeyBefore, focusDateBefore);
        else if (focusDateBefore) {
          const cell = findByDataset(shell.view, "ntcalDate", focusDateBefore);
          if (cell && typeof cell.focus === "function") cell.focus({ preventScroll: true });
        }
      }
      paintStatus();
      const nextNavKey = `${view}|${range.start}|${range.endExclusive}`;
      if (nextNavKey !== navKey) {
        const firstPaint = navKey === null;
        navKey = nextNavKey;
        if (!firstPaint && navQuiet === 0) notifyNavigate({ intent: "range-change" });
      }
    }
    function notifyNavigate(intent) {
      if (typeof options.onNavigate !== "function") return;
      try {
        options.onNavigate(intent);
      } catch {
      }
    }
    function quietly(fn) {
      navQuiet += 1;
      try {
        return fn();
      } finally {
        navQuiet -= 1;
      }
    }
    function stampStatus(text, action) {
      statusEpoch += 1;
      shell.setStatus(text, action, statusEpoch);
    }
    function paintStatus() {
      if (statusState === "conflict") {
        shell.setStatus("This note changed. Open it again before saving.", conflictActions(), statusEpoch);
      } else if (statusState === "error") {
        shell.setStatus("Not saved \u2014 try again", { label: "Retry", onClick: retryCommit }, statusEpoch);
      } else if (undo && undo.label) {
        shell.setStatus(`${undo.label} \u2014 Undo`, { label: "Undo", onClick: doUndo }, statusEpoch);
      } else if (statusState === "saving") {
        shell.setStatus("Saving\u2026", null, statusEpoch);
      } else if (statusState === "saved") {
        shell.setStatus(`Saved ${time(instantToCivil(Date.now(), displayZone()).time, locale)}`, null, statusEpoch);
      } else {
        shell.setStatus(dirty ? "Unsaved changes" : doc.settings.hideCompleted ? "Hiding completed items" : "", null, statusEpoch);
      }
      if (options.onStatus && statusState !== lastReportedStatus) {
        lastReportedStatus = statusState;
        try {
          options.onStatus({ state: statusState, view });
        } catch {
        }
      }
    }
    function guard() {
      if (destroyed) throw new CalendarError("DESTROYED", "This calendar has been destroyed.");
    }
    function replaceDocument(data) {
      clearUndo();
      const repairs = [];
      const next = data === null ? emptyDocument({ zone: deviceZ }) : typeof data === "string" ? normalize(parseDocument(data), repairs, { zone: deviceZ, ...limitOpts }) : normalize(data, repairs, { zone: deviceZ, ...limitOpts });
      commitGeneration += 1;
      commitQueued = false;
      issues.length = 0;
      issues.push(...repairs);
      doc = next;
      hiddenCategoryIds.clear();
      refreshOrphanNotice();
      zone = resolveZone(doc.settings.timezone, deviceZ).zone;
      zoneDisplay = doc.settings.zoneDisplay;
      locale = pickLocale();
      baseline = serialize(doc);
      hostKnown = knownHostTexts(data, baseline);
      hostSeen = null;
      dirty = false;
      conflict = false;
      statusState = "idle";
      save = null;
      if (!VIEWS2.includes(view)) view = doc.settings.defaultView;
      focusState = { ...focusState, date: anchorDate };
      render();
      reportLoadRepairs(repairs.filter((i) => i.level === "repaired"));
    }
    const instance = {
      setDocument(data) {
        guard();
        quietly(() => replaceDocument(data));
      },
      getData() {
        guard();
        const text = serialize(doc);
        rememberHostText(text);
        if (save?.conflicted) save.taken = text;
        return text;
      },
      getView() {
        guard();
        const range = currentRange();
        return { view, date: anchorDate, range: { start: range.start, endExclusive: range.endExclusive }, dayCount: range.dayCount };
      },
      setView(nextView, date) {
        guard();
        if (!VIEWS2.includes(nextView)) throw new CalendarError("INVALID_DATE", `Unknown view \u201C${nextView}\u201D.`, { view: nextView });
        if (date) dayOrdinal(date);
        quietly(() => {
          view = nextView;
          if (date) anchorDate = date;
          agendaState = null;
          focusState = { ...focusState, date: anchorDate };
          render();
        });
      },
      focusDate(date) {
        guard();
        if (date) dayOrdinal(date);
        quietly(() => {
          anchorDate = date;
          agendaState = null;
          focusState = { ...focusState, date };
          render();
        });
      },
      /** Test/SSR seam for narrow mode when there is no live ResizeObserver. */
      measureNarrow() {
        guard();
        return narrowController.measure();
      },
      getOccurrences(range) {
        guard();
        const r = range || currentRange();
        const model = buildModel(doc, r, { zone, zoneDisplay, deviceZone: deviceZ });
        return model.occurrences;
      },
      getSettings() {
        guard();
        return { ...doc.settings };
      },
      setSetting(key, value) {
        guard();
        if (readOnly) return;
        quietly(() => commit({ ...doc, settings: { ...doc.settings, [key]: value } }, { issues }));
      },
      // §8.3: `getIssues()` returns a SNAPSHOT — a fresh array with the same contents as the
      // component's internal issue list — so a host can read the warnings without being able to
      // mutate component state through the public API. onCommit receives the same snapshot shape.
      getIssues() {
        return [...issues];
      },
      /**
       * Host-reported status (§6.6): 'saving' and 'saved' are set here, and 'conflict' when a save
       * returns 409. Any other state clears a standing conflict, except a 'saved' that `getData`
       * contradicts or that may be about an older save.
       *
       * The report also moves isDirty(): 'error' and 'conflict' mean the newest text is not stored, and
       * 'saved' that it is — unless its onCommit promise is still running, which then decides. Reports
       * name no save, so with several running they are read the safe way round: see traceError() and
       * reportedSaved(). To resolve a conflict in favour of the local document, store what getData()
       * returns and report 'saved'; edits made meanwhile are then committed as usual. 'idle' releases
       * edits a conflict held back only when `getData` shows the note is ours again; without
       * `getData` the conflict stands until setDocument() or such a 'saved'.
       */
      onStatus(state) {
        guard();
        const next = typeof state === "string" ? state : state?.state;
        if (!next) return;
        const olderRunning = inFlight > (save?.running ? 1 : 0);
        const shown = next === "saved" ? reportedSaved(olderRunning) : next;
        if (shown === null) return;
        const checkHost = save?.conflicted && !["conflict", "error", "saving", "saved"].includes(next);
        const hostText = checkHost ? readHostText() : null;
        if (checkHost && (hostText === null || next !== "idle" && !sameText(hostText, baseline))) {
          if (!conflict) setConflict();
          return;
        }
        if (next === "error" && olderRunning) traceError();
        conflict = next === "conflict";
        statusState = shown;
        if (save) {
          if (next === "error" || next === "conflict") {
            save.failed = true;
            if (next === "conflict") save.conflicted = true;
            dirty = true;
          } else if (next === "saving") {
            if (save.running && !olderRunning) save.failed = false;
          } else if (checkHost) {
            if (sameText(hostText, baseline)) markStored();
            else scheduleCommit();
          }
        }
        statusEpoch += 1;
        paintStatus();
      },
      /** Alias for onStatus('conflict'); §2.3's host obligation. */
      notifyConflict() {
        this.onStatus("conflict");
      },
      isDirty() {
        return dirty;
      },
      limits: LIMITS,
      isNarrow() {
        guard();
        return narrow;
      },
      openSheet(target) {
        openSheetAt(target);
      },
      /**
       * Opens the ICS import/export dialog (the toolbar "ICS" button). Read-only calendars open it
       * too — export and preview stay available; no commit control is offered.
       */
      openIcsDialog() {
        guard();
        icsDialog.open();
      },
      /**
       * Host/test seam mirroring the dialog without a file picker: parse `text`, plan the ADDITIVE
       * import, and — only with `commit: true`, a non-empty plan and not read-only — apply it
       * through the ordinary commit path (onCommit fires, Undo is offered). Returns the importInto
       * plan plus a `committed` flag (true only when the document actually changed) and, when a
       * commit was requested but refused, a `refusal` reason ('read-only'); or null when the text
       * cannot be parsed. The planner document is never replaced wholesale; duplicates are skipped,
       * never silently doubled. Parser issues are reported on the plan, not folded into the
       * component's canonical getIssues()/onCommit issue list.
       */
      importIcs(text, opts = {}) {
        guard();
        let parsed;
        try {
          parsed = parseICS(text, { defaultZone: doc.settings.timezone });
        } catch {
          return null;
        }
        const plan = importInto(doc, parsed, limitOpts);
        const total = plan.added.events.length + plan.added.tasks.length + plan.added.categories.length + (plan.updated?.events?.length ?? 0) + (plan.updated?.tasks?.length ?? 0);
        const result = { ...plan, committed: false };
        if (opts.commit && total) {
          if (readOnly) {
            result.refusal = "read-only";
            return result;
          }
          commit(plan.doc, { undo: icsAddedLabel(plan) });
          result.committed = true;
        }
        return result;
      },
      /** Serializes the current document; returns { text, warnings } without touching the UI. */
      exportIcs() {
        guard();
        return serializeICS(doc, {});
      },
      closeSheet(force = false) {
        guard();
        if (!sheet.isOpen()) return;
        if (sheet.isDirty() && !force) {
          throw new CalendarError("SHEET_DIRTY", "The sheet has unsaved changes. Pass force=true to discard them.");
        }
        sheet.closeNow();
      },
      destroy() {
        guard();
        destroyed = true;
        if (sheet.isOpen()) sheet.closeNow();
        icsDialog.destroy();
        if (keyboard) {
          keyboard.detach();
          keyboard = null;
        }
        if (pendingDelete) {
          clearTimeout(pendingDelete.timer);
          pendingDelete = null;
        }
        if (errorTrace) {
          clearTimeout(errorTrace.timer);
          errorTrace = null;
        }
        clearUndo();
        detachSwipe();
        narrowController.disconnect();
        shell.destroy();
      }
    };
    function currentRange() {
      return viewRange(view, anchorDate, doc.settings, { narrow });
    }
    if (!tzSupported && options.onStatus) {
      try {
        options.onStatus({ state: "notice", code: "tz_unsupported" });
      } catch {
      }
    }
    try {
      render();
    } catch (err) {
      detachSwipe();
      narrowController.disconnect();
      shell.destroy();
      throw err;
    }
    reportLoadRepairs(issues.filter((i) => i.level === "repaired"));
    return instance;
  }
  function walk(root, visit) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (visit(node)) return node;
      const children2 = node?.children ?? [];
      for (let i = children2.length - 1; i >= 0; i--) stack.push(children2[i]);
    }
    return null;
  }
  function findByDataset(root, name, value) {
    return walk(root, (node) => node?.dataset?.[name] === value);
  }
  function ownerValue(node, name) {
    let n = node;
    while (n) {
      if (n.dataset && n.dataset[name] !== void 0) return n.dataset[name];
      n = n.parentNode;
    }
    return null;
  }
  function isInside2(node, ancestor) {
    let n = node;
    while (n) {
      if (n === ancestor) return true;
      n = n.parentNode;
    }
    return false;
  }
  function usableLocale(tag) {
    if (typeof tag !== "string" || tag.length === 0) return null;
    try {
      new Intl.DateTimeFormat(tag);
      return tag;
    } catch {
      return null;
    }
  }
  function knownHostTexts(data, canonical) {
    const texts = [canonical];
    if (data === null || data === void 0) {
      texts.push("", "null");
    } else if (typeof data === "string") {
      texts.push(data);
    } else if (typeof data === "object") {
      try {
        texts.push(JSON.stringify(data));
      } catch {
      }
    }
    return texts;
  }
  function sameText(a, b) {
    if (a.trim() === b.trim()) return true;
    try {
      return sameJson(JSON.parse(a), JSON.parse(b));
    } catch {
      return false;
    }
  }
  function sameJson(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
  }
  function findByDatasetPrefix(root, name, prefix) {
    return walk(root, (node) => {
      const value = node?.dataset?.[name];
      return typeof value === "string" && value.startsWith(prefix);
    });
  }
  var calloy_default = createCalendar;
  return __toCommonJS(calloy_exports);
})();
