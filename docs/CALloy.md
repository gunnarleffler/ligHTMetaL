# ligHTMetaL::CALloy

Standalone planner calendar for browsers. Plain JavaScript ES modules and scoped
CSS; no runtime dependencies, storage backend, accounts, or sync services.

Your application hands CALloy a JSON document and receives updated JSON back
through `onCommit`. CALloy never writes to `localStorage`, IndexedDB, or the
network.

## Features

- **Four views:** Month, Week, Day, and Agenda (with a `Tasks | All` filter
  defaulting to `Tasks`, hiding empty days and surfacing overdue tasks at the
  top), with automatic responsive narrow layout and touch swipe navigation in
  Day view.
- **Events and tasks:** Timed and all-day events, plus first-class tasks with
  optional due times, one-click completion, and per-occurrence completion on
  recurring tasks.
- **Categories and palette:** Named categories with theme-safe color swatches
  and optional per-item color overrides.
- **Recurrence and exceptions:** Daily, weekly, monthly, and yearly rules with
  interval, weekday sets, month/day and ordinal weekday selectors (`byMonth`,
  `byMonthDay`, `2TU`, `-1FR`), week start, open-ended or count/until endings,
  extra dates (`rdates`), skip dates (`exdates`), overrides, and
  this-occurrence or whole-series edits.
- **Multi-timezone & DST safe:** Version 3 documents store timed items as UTC
  minute instants with a per-item `zone` (IANA timezone or fixed `±HH:MM`
  offset). Recurring timed items also keep their local wall-clock anchors in
  `recurrence`, so instances project cleanly into the display timezone across
  DST gaps and folds.
- **ICS import and export:** Built-in RFC 5545 subset (`VEVENT`/`VTODO`) import
  preview and `.ics` export. Imported items keep their original UID through
  import, save, edit, and export (see current limits below).
- **Built-in Undo:** Status-line Undo for recent edits without touching browser
  text-editing history.
- **Theme-ready:** Follows `data-lightmetal-theme="auto|light|dark"` and system
  `prefers-color-scheme` automatically, while letting host apps override any
  `--nt-*` or `--ntcal-*` CSS custom property.

**Current ICS state.** Daily, weekly, monthly, and yearly v3 import and export
are connected and tested: open-ended rules, literal COUNT, exact-UTC UNTIL to
the second, BYMONTH, BYMONTHDAY, BYDAY (including ordinal weekdays), WKST,
RDATE, skip dates, moved/renamed/cancelled overrides, LOCATION, URL, STATUS,
TRANSP, passive VALARM reminders, read-only ORGANIZER/ATTENDEE metadata, and
repeated-import UID updates round-trip with the original UID, DST gaps and
folds included. Still deferred: BYSETPOS. A wholly skipped civil-DATE
termination (rare, the Apia 2011-12-30 case) has unresolved fidelity. There is
no sync, email, or notification execution.

## Quickstart

From this checkout, run `npm run build` and load `dist/calloy.css` and
`dist/calloy.js` (or import from `dist/calloy.esm.js`):

```html
<link rel="stylesheet" href="dist/calloy.css">
<div id="calendar"></div>
<script src="dist/calloy.js"></script>
<script>
  const cal = calloy.createCalendar(document.getElementById('calendar'), {
    data: null, // JSON string, parsed document object, or null for an empty planner
    onCommit: ({ doc, issues }) => {
      // Persist `doc` (canonical JSON string) using your application's storage.
      console.log('Saved', doc.length, 'bytes', issues);
    },
    onStatus: state => console.log('Status:', state)
  });
</script>
```

With ES modules:

```js
import { createCalendar } from './dist/calloy.esm.js';
```

## Options (`createCalendar(host, options)`)

- `data` (`string | object | null`): initial v3 `CALloy` JSON document. Invalid
  non-null documents throw `CalendarError`.
- `view` (`'month' | 'week' | 'day' | 'agenda'`): initial view.
- `agendaFilter` (`'tasks' | 'all'`, default `'tasks'`): initial Agenda filter.
- `date` (`'YYYY-MM-DD'`): initial anchor date (defaults to today in the
  calendar's timezone).
- `zone` (IANA timezone string or `±HH:MM` offset): fallback device zone.
- `locale` (BCP 47 locale tag): overrides document and browser locale.
- `readOnly` (`boolean`): disables all write paths and never fires `onCommit`.
- `narrowBreakpoint` (`number`, default `760`): host width threshold in pixels
  for narrow mode.
- `monthOverflow` (`'expand' | 'day'`, default `'expand'`): behavior of Month
  `+n more` buttons.
- `maxStack` (`number`, default `4`): max overlapping timed columns in Week/Day
  before collapsing into `+n more`.
- `maxSerializedBytes` (`number`, default `52428800` / 50 MiB): maximum
  serialized UTF-8 document size for saves and ICS imports (warns at 80% on
  load without dropping data).
- `maxItems` (`number`, default `25000`): maximum combined events and tasks for
  new saves and ICS imports (warns on load without dropping data).
- `onCommit` (`({ doc, issues }) => void | Promise<void>`): called after edits
  with canonical JSON text and any repair/notice issues.
- `onStatus` (`(state) => void`): notified of status changes (`idle`, `saving`,
  `saved`, `conflict`, etc.).
- `onNavigate` (`(viewState) => void`): notified when view or anchor date
  changes.
- `onOpenItem` (`(context) => boolean | void`): optional host hook when opening
  an item.

## Instance methods

- `getData()`: returns canonical JSON string (`format: "CALloy"`, `version: 3`).
- `getIssues()`: returns current repair/notice list.
- `getView()` / `setView(view, date)`: reads or changes active view and anchor.
- `getSettings()` / `setSetting(key, value)`: reads or updates calendar
  settings (commits through `onCommit`).
- `getOccurrences(startDate, endDate)`: returns projected occurrences in range.
- `setDocument(data)`: replaces the active document (or `null` for empty).
- `destroy()`: removes owned DOM/listeners and invalidates the instance.

## Theming

Set `data-lightmetal-theme="light"`, `"dark"`, or `"auto"` on an ancestor (or
omit it to follow the system preference). Host applications can also override
individual tokens (`--nt-bg-surface`, `--nt-text`, `--nt-link`, etc., or
`--ntcal-*` directly). Items without an explicit color use a theme-aware,
restrained blue from the shared `--ntcal-default-color` token; set `--nt-default`
on the host to steer it. Explicit item and category colors are untouched.

## Format and demo

See [CALloy document format and interoperability](CALloy-format.md) for the
saved format, time zones, recurrence, and ICS support. Try the local demo at
`examples/calloy/index.html`, or the Calendar tab in `examples/index.html`.
