# Writing poliSH grammars

poliSH grammars are trusted JavaScript definitions. They are not TextMate or
Prism grammars. See the [poliSH guide](poliSH.md) for setup and the language
catalog. Audit grammars before using them: scanners and regular expressions run
in the application and cooperative limits are not hard timeouts.

## Definitions and rules

A language exports `{ id, aliases?, rules, repository? }`. IDs use lowercase
letters, digits, underscores, and hyphens. Aliases may also contain `+` and `#`.
Names are normalized at registration; collisions and invalid grammars throw.
Aliases must contain an alphanumeric character, and rule IDs must be unique in
each rule list. Registration snapshots declarative data and compiles
instance-owned regexes; later declarative edits do not change the instance.

Rules compete for the earliest next match; declaration order breaks ties. A
region close wins ties with child rules. Matches and region starts must consume
text. Region closes may be zero-width. Unclosed regions extend to the end of
their current bound.

```js
import { createHighlighter } from 'lightmetal/src/polish.js';

const language = {
  id: 'example',
  rules: [
    { id: 'keyword', pattern: /\b(?:let|const)\b/, kind: 'keyword' },
    { id: 'string', begin: /"/, end: /"|(?=\r|\n)/, kind: 'string' },
  ],
};
const highlighter = createHighlighter({ languages: [language] });
```

Match rules can use numeric `captures` to classify groups. Region rules support
`contentKind`, `beginCaptures`, `endCaptures`, and child `rules`. Setting
`rules: '$self'` recurses into the language's top-level rules. Local
`repository` entries can be reused with `{ id, include: 'entryName' }`.
Includes contain only those two keys. Unknown entries, invalid include shapes,
and non-productive cycles fail registration. `contentKind` defaults to `kind`.
Capture 0 is the whole match; nested captures override enclosing spans, and equal
spans prefer the higher index. Sticky regexes are rejected; capture-enabled
patterns receive the `d` flag.

A region may use `embed: 'language-id'` instead of child rules. The ID must be a
static canonical language ID. Its closing pattern remains authoritative even
when an embedded region is unclosed. Missing embedded languages fall back to
plain text with a diagnostic, or throw in strict mode. Registering the language
later enables it without rebuilding the host.

A scanner rule can implement `scan({ source, start, end, language })`. Return
`null` or an absolute consuming `{ start, end }` within the given bounds.
Scanners must be synchronous, stateless, and free of registry mutations. Invalid
results and exceptions produce diagnostics or throw in strict mode. A scanner
has one fixed kind and cannot combine scanner behavior with regex, region, or
capture behavior.

`composeLanguage(base, { id, aliases, edits })` creates a derived definition.
Edits use `insertBefore`, `insertAfter`, `replace`, or `remove` to change
top-level rules by ID. Targets must exist; base aliases are not inherited.
`createLanguageLoader` prepares an explicit trusted manifest of language imports
and dependencies; it does not turn user-supplied labels into import paths. Await
preparation before highlighting. Successful registrations remain if another
import fails.

## Tokens and limits

Tokens use zero-based UTF-16 offsets with exclusive ends. They form a complete,
ordered, non-overlapping partition of the input and carry `kind` and `language`.
`validateTokens` checks this partition; `renderHTML` validates and escapes it.
Diagnostics include a code, severity, message, language, and sometimes a rule or
offset. `maxDepth` and `maxSteps` bound cooperative scanning across nested and
embedded grammars, but cannot interrupt a blocking callback or regex. Bound
untrusted input at the host boundary.

The built-in grammars in `src/polish/languages/` show practical examples. They
are lexical starters, not validators or full language parsers.
