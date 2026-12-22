<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/lightmetal@latest/ligHTMetaL.png" alt="ligHTMetaL logo" width="320">
</p>

# ligHTMetaL

A small suite of standalone, plain JavaScript and CSS components for everyday web apps, with no runtime dependencies, accounts, or framework required.

- **[ligHTMetaL](#quickstart-cdn):** rich HTML editor with images, tables, and source mode.
- **[ligHTMetaL::MaiDEn](#markdown-editing-with-maiden):** Markdown editor that styles your source in place, with preview and split views.
- **[ligHTMetaL::MeltDown](#markdown-parsing-with-meltdown):** Markdown-to-HTML parser for browsers and Node.js.
- **[ligHTMetaL::poliSH](#syntax-highlighting-with-polish):** syntax highlighter covering 49 languages and eleven color themes.
- **[ligHTMetaL::Etch](#sketching-with-etch):** layered sketch pad with image/SVG import and PNG/SVG export.
- **[ligHTMetaL::CALloy](#planning-with-calloy):** planner calendar with Month, Week, Day, and Agenda views.

Pick just the piece you need, or combine MaiDEn, MeltDown, and poliSH for a full Markdown setup. Everything runs locally in the browser and leaves storage up to your app. Self-host the files from `dist/` if you want offline support.

The quickstarts below target the upcoming **lightmetal 0.8.0** release. Until it
is published, use a local build for its new features.

## Quickstart: CDN

Drop the HTML editor straight onto a page from jsDelivr:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/lightmetal.min.css">
<script src="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/lightmetal.min.js"></script>

<div id="editor" class="lightmetal"></div>
<script>
  const editor = lightmetal.init({
    element: document.getElementById('editor'),
    onChange: html => console.log(html)
  });
  editor.setHTML('<p>Hello, ligHTMetaL!</p>');
</script>
```

jsDelivr serves npm packages at `https://cdn.jsdelivr.net/npm/lightmetal@VERSION/PATH`. Pin a version like `@0.8.0` in your app (this README's logo uses `@latest`). To self-host, copy the same files from `dist/` next to your HTML. Standalone builds also work over `file://`.

## Install with npm

```bash
npm install lightmetal@0.8.0 --ignore-scripts
```

The package ships prebuilt files and has no install scripts. With a bundler:

```js
import { init } from 'lightmetal/dist/lightmetal.esm.js';
import 'lightmetal/dist/lightmetal.css';

const editor = init({ element: document.getElementById('editor') });
editor.setHTML('<h2>A fresh start</h2><p>Write something here.</p>');
const html = editor.getHTML();
```

Add `<div id="editor" class="lightmetal"></div>` to your page. The editors need a browser DOM; MeltDown and poliSH also run in Node.js.

## Markdown editing with MaiDEn

MaiDEn styles headings, lists, links, and code right inside your Markdown source while keeping the markers visible. It shares ligHTMetaL's CSS and seven skins, without loading the HTML editor's JavaScript.

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/lightmetal.min.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/maiden.min.css">
<script src="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/MeltDown.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/maiden.min.js"></script>

<div id="markdown" class="lightmetal"></div>
<script>
  const editor = maiden.init({
    element: document.getElementById('markdown'),
    preview: { render: meltDown.parse },
    onChange: markdown => console.log(markdown)
  });
  editor.setMarkdown('## Hello\n\nKeep the **Markdown**.');
</script>
```

Leave out MeltDown and `preview` if you only want source editing; Help and Fullscreen still work. Click `[ ]` or `[x]` in the source to toggle a task (each click is a single native Undo step; the HTML preview stays read-only).

For bundlers, import `init` from `lightmetal/dist/maiden.esm.js` and `parse` from `lightmetal/dist/MeltDown.esm.js`.

## Markdown parsing with MeltDown

MeltDown turns everyday Markdown (headings with automatic anchor IDs, lists, tasks, tables, strikethrough, links, images, and code) into HTML in browsers and Node.js. Raw HTML stays escaped and unsafe link schemes stay blocked unless you explicitly opt into raw mode.

### Quickstart: CDN

```html
<script src="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/MeltDown.min.js"></script>

<div id="document"></div>
<script>
  document.getElementById('document').innerHTML =
    meltDown.parse('# Hello\n\nMarkdown with **bold** and *italic* text.');
</script>
```

MeltDown returns plain HTML so you can style it however your app likes.

### Use with npm

```js
import { parse } from 'lightmetal/dist/MeltDown.esm.js';

const html = parse('## Shopping\n\n- [x] Coffee\n- [ ] Tea');
```

Pass `preview: { render: parse }` to MaiDEn for live preview and split view. See the [MeltDown guide](docs/MeltDown.md) for syntax details and hooks.

## Syntax highlighting with poliSH

poliSH highlights source code in 49 languages (including JavaScript, TypeScript, Python, Rust, SQL, and Bash) and converts ANSI-colored terminal output into HTML. Switch between eleven themes by changing a CSS class, with no re-highlighting needed.

### Quickstart: CDN

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/polish.min.css">
<script src="https://cdn.jsdelivr.net/npm/lightmetal@0.8.0/dist/polish.min.js"></script>

<pre class="code theme-dark"><code id="code"></code></pre>
<script>
  const highlighter = polish.createHighlighter({ languages: polish.allLanguages });
  document.getElementById('code').innerHTML =
    highlighter.highlight('const answer = 42;', 'js');
</script>
```

Swap `theme-dark` for `theme-light`, `dracula`, `paper-dark`, `quiet-light`, or any of the other built-in palettes.

### Import selected languages

With a bundler, pull in only the languages you want:

```js
import { createHighlighter } from 'lightmetal/src/polish.js';
import javascript from 'lightmetal/src/polish/languages/javascript.js';
import json from 'lightmetal/src/polish/languages/json.js';
import 'lightmetal/dist/polish.css';

const highlighter = createHighlighter({ languages: [javascript, json] });
const html = highlighter.highlight('const answer = 42;', 'js');
```

For the full catalog, import `createHighlighter` and `allLanguages` from `lightmetal/dist/polish.esm.js`. See the [poliSH guide](docs/poliSH.md) for the language list, themes, and ANSI support.

### Highlight Markdown code blocks

Wire poliSH into MeltDown through its `highlight` hook:

```js
const highlighter = polish.createHighlighter({ languages: polish.allLanguages });
const html = meltDown.parse('```js\nconst answer = 42;\n```', {
  highlight: highlighter.highlight
});
```

Wrap the output in `class="polish theme-dark"` (or another theme). To color fenced and inline code live inside MaiDEn while typing, load `polish.css` and pass `sourceHighlight`:

```js
const editor = maiden.init({
  element: document.getElementById('markdown'),
  sourceHighlight: highlighter.highlightTokens
});
```

Fence labels pick the language; unlabeled fences and inline code use poliSH's guesser without touching your source text or Undo history. See the [MaiDEn reference](docs/reference.md#optional-live-code-colors) for details.

## Sketching with Etch

**ligHTMetaL::Etch: Leave your mark.** Draw with Pen, Highlighter, shapes, and an eraser across multiple layers. Import images or supported SVG vectors, and export PNG, SVG, or native JSON.

Run `npm run build` from this checkout and load its files:

```html
<link rel="stylesheet" href="dist/etch.css">
<div id="drawing" style="height:400px"></div>
<script src="dist/etch.js"></script>
<script>
  const editor = etch.createEtch(document.getElementById('drawing'));
  editor.on('change', () => console.log(editor.save()));
</script>
```

For ES modules, import `createEtch` from `dist/etch.esm.js`. Try `examples/etch/index.html` over HTTP, and see the [Etch guide](docs/Etch.md) for the full API and current limits.

## Planning with CALloy

**ligHTMetaL::CALloy** is a standalone planner calendar with Month, Week, Day, and Agenda views. It handles timed and all-day events, tasks, named categories, recurrence with single-occurrence exceptions, multi-timezone DST shifts, built-in Undo, and ICS import/export.

Run `npm run build` from this checkout and load its files:

```html
<link rel="stylesheet" href="dist/calloy.css">
<div id="calendar"></div>
<script src="dist/calloy.js"></script>
<script>
  const cal = calloy.createCalendar(document.getElementById('calendar'), {
    data: null,
    onCommit: ({ doc }) => console.log(doc)
  });
</script>
```

For ES modules, import `createCalendar` from `dist/calloy.esm.js`. Try `examples/calloy/index.html` over HTTP or the Calendar tab in `examples/index.html`. See the [CALloy guide](docs/CALloy.md) and [format guide](docs/CALloy-format.md) for the JSON format, options, and CSS tokens.

## Themes that fit together

Set `data-lightmetal-theme` on a page, section, or wrapper and every component inside follows along with no JavaScript theme glue needed:

```html
<section data-lightmetal-theme="dark">
  <div id="editor" class="lightmetal"></div>
  <pre class="code"><code><!-- poliSH output --></code></pre>
</section>
```

Use `light`, `dark`, or `auto` (or leave it off to follow the OS). Nested attributes override parent sections. Skins keep their own palette, and MaiDEn's preview code follows the editor automatically when `polish.css` is loaded.

## Guides and examples

- [Editor API and integration reference](docs/reference.md): options, commands, images, tables, skins, preview, iframe integration, and browser limits.
- [MeltDown guide](docs/MeltDown.md): parser API, syntax, and hooks.
- [poliSH guide](docs/poliSH.md): languages, themes, selective imports, and ANSI.
- [Etch guide](docs/Etch.md): drawing, layers, imports, and exports.
- [CALloy guide](docs/CALloy.md): views, recurrence, timezones, and ICS import/export.
- [Changelog](CHANGELOG.md).

Open `examples/index.html` to try all six libraries in one place, or jump straight to `html.html`, `markdown.html`, `meltdown.html`, `polish.html`, `skins.html`, `markdown-skins.html`, `etch/index.html`, or `calloy/index.html` in `examples/`.

## React and Vue

Optional wrappers ship right inside the package, with no separate adapter install needed:

```js
import { LightmetalEditor, MaidenEditor } from 'lightmetal/adapters/react/index.js';
// Or: import { LightmetalEditor, MaidenEditor } from 'lightmetal/adapters/vue/index.js';
```

React and Vue are optional peer dependencies, so you only install the one you use (or neither). See the [framework guide](docs/frameworks.md) for props, refs, and SSR, or run `npm run build:framework-examples` to try the local demos in `examples/frameworks/`.

## Content safety and browser support

Sanitize untrusted HTML before publishing it. The HTML editor filters imports by default, though Source mode and raw modes bypass that filter. MeltDown escapes raw HTML by default, and custom render/highlight hooks are treated as trusted app code. See the [safety section](docs/reference.md#html-and-safety) for the full boundary matrix.

Tested in Chromium and Firefox (with additional Linux WebKit coverage). The text editors rely on native `document.execCommand`, so undo history is document-wide rather than per inline editor.

## Development

```bash
npm install
npm run build
npm run dev
```

Visit `http://localhost:5000/` (override with `PORT=5001` or `HOST=127.0.0.1`). Rebuild with `npm run build` after editing `src/`. Tests use the global Playwright install:

```bash
npm test
npm run test:release-docs
npm run test:package
```

See [development and tests](docs/reference.md#development-and-tests) for focused test commands.

## Why ligHTMetaL exists

ligHTMetaL grew out of a personal knowledge base I've used since 2012. Modernizing it drove home a simple lesson: good software outlives its dependencies. Libraries churn, interfaces break, and small apps end up carrying toolchains much heavier than the problem they set out to solve.

I wanted editors, a Markdown parser, syntax highlighting, sketching, and a calendar that I could actually read, self-host, and rely on for years. Small enough to understand, useful out of the box, and completely yours.

**Serious about your data. Less serious about capitalization.**

## License

MIT + NO CLAUDE (MITNC-1.0). See [LICENSE](LICENSE) for the terms.
