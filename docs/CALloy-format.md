# CALloy document format and interoperability

CALloy stores a version 3 JSON document. The host owns persistence: pass the
saved document to `createCalendar` or `setDocument`, and save the canonical JSON
provided to `onCommit`. CALloy does not write to browser storage or make network
requests. See the [CALloy guide](CALloy.md) for setup, options, and limits.

## Document

```json
{
  "format": "CALloy",
  "version": 3,
  "uid": "uuid-or-stable-id",
  "updatedAt": "2027-01-04T15:12:00Z",
  "settings": {
    "timezone": "America/New_York",
    "firstDayOfWeek": 0,
    "defaultView": "month",
    "dayStartHour": 0,
    "dayEndHour": 24,
    "slotMinutes": 15,
    "termStart": null,
    "termEnd": "2027-05-15",
    "hideCompleted": false,
    "zoneDisplay": "document",
    "locale": "en-US"
  },
  "categories": [{ "id": "cat-1", "name": "Chemistry", "color": "teal" }],
  "events": [],
  "tasks": []
}
```

Only version 3 is supported. Versions 1 and 2 are refused; no migration is
provided. An unknown format or unsupported version throws `CalendarError` with
`INVALID_FORMAT` or `UNSUPPORTED_VERSION`. Serialization uses stable key ordering
and two-space indentation. Nonfatal repairs are reported through `getIssues()`.

`slotMinutes` accepts 5, 10, 15, 20, 30, or 60. `firstDayOfWeek` is an integer
from 0 (Sunday) to 6 (Saturday). Category records may also contain `order`;
category colors use CALloy's palette keys. The example shows one valid document,
not a list of required fields.

## Events and tasks

Events may contain `id`, `title`, `description`, `location`, `url`, `status`,
`transp`, `reminders`, `categoryId`, `color`, `start`, `end`, `zone`, `allDay`,
`recurrence`, `rdates`, `exdates`, and `overrides`. Tasks use the shared fields,
with `due`, `done`, `doneAt`, and `completions` instead of event span and status
fields. Imported items can also contain opaque `ics` metadata. These are allowed
fields, not a requirement to supply every field.

The document `uid` identifies the calendar, the item `id` identifies the local
item, and `ics.uid` identifies the imported calendar item. Retain opaque `ics`
metadata when round-tripping imported items.

## Dates, time zones, and recurrence

Timed items store UTC minute instants in `YYYY-MM-DDTHH:MM:00Z` form and an
item-level `zone` (an IANA time zone or fixed `±HH:MM` offset). Input seconds
and fractional seconds are truncated to minute precision. Recurring timed items also store local wall-clock anchors in
`recurrence`: `localStart` and `localEnd` for events, or `localDue` for tasks.
Those anchors are authoritative. All-day events use inclusive civil dates;
date-only tasks also use civil dates. Civil dates do not shift across time zones.
Changing the calendar display zone does not change stored instants.

A local time in a daylight-saving gap moves forward by the gap. An ambiguous
fall-back time resolves to the earlier instant; untouched edits preserve an
already stored second-pass instant.

Rules support `daily`, `weekly`, `monthly`, and `yearly` frequencies, optional
`interval`, `byDay`, `byMonth`, `byMonthDay`, and `wkst`, plus either `count` or
`until` (not both). Monthly and yearly `byDay` can include ordinal weekdays.
The first anchor counts as occurrence one. `interval` and `count` are positive
whole numbers up to 2,147,483,647. `until` is inclusive: use a civil date
`YYYY-MM-DD`, or an exact UTC instant for a timed series. `rdates` adds
occurrences; `exdates` skips them and `overrides` can move or alter occurrences.
Skips and moves do not refill the count. `settings.termEnd` is advisory: it does
not truncate a rule or block a save, and later occurrences remain visible with
a past-term indicator.

## ICS import and export

CALloy supports a subset of RFC 5545 for events and tasks, including recurrence,
extra and excluded dates, occurrence overrides, locations, URLs, status,
transparency, passive relative reminders, organizer and attendee metadata.
Import shows a preview before merging. Re-importing a changed item with the same
ICS UID updates it while preserving local identity and relevant local edits.

Reminders are metadata only. CALloy does not send invitations, sync calendars,
fetch URLs, or send email. Supported item URLs are HTTP, HTTPS, and `mailto:`.
`BYSETPOS` rules and an end date on a wholly skipped civil day are not fully
supported; review import warnings before saving.
