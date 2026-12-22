#!/usr/bin/env node
/**
 * Generate llms-full.txt from lightmetal's public documentation.
 * Deterministic output (no timestamps); run via `npm run build` or `npm run build:llms`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const SOURCES = [
  'README.md',
  'docs/reference.md',
  'docs/frameworks.md',
  'docs/MeltDown.md',
  'docs/poliSH.md',
  'docs/Etch.md',
  'docs/CALloy.md',
  'docs/CALloy-format.md',
  'docs/poliSH-grammars.md',
  'docs/markdown-commands.md',
  'docs/markdown-syntax.md',
];

const sections = SOURCES.map((relPath) => {
  const raw = fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n').trim();
  return `---\nSource: ${relPath}\n---\n\n${raw}`;
});

const header = [
  `# ${pkg.name} (full documentation)`,
  '',
  `> ${pkg.description}`,
  `> Generated from ${SOURCES.length} public docs for ${pkg.name} ${pkg.version}. Do not edit by hand; run \`npm run build:llms\`.`,
  '',
].join('\n');

const output = `${header}\n${sections.join('\n\n')}\n`;
fs.writeFileSync(path.join(ROOT, 'llms-full.txt'), output, 'utf8');
console.log(`Generated llms-full.txt (${Buffer.byteLength(output, 'utf8')} bytes from ${SOURCES.length} docs)`);
