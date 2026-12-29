import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_SRC = path.join(ROOT, 'ui-src');
const OUT_DIR = path.join(ROOT, 'server', 'ui');
fs.mkdirSync(OUT_DIR, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(UI_SRC, 'app.js')],
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['es2022'],
  write: false,
  platform: 'browser',
});

const jsBundle = built.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const css = fs.readFileSync(path.join(UI_SRC, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(UI_SRC, 'template.html'), 'utf8');

const html = template
  .replace('/*__INLINE_CSS__*/', () => css)
  .replace('/*__INLINE_JS__*/', () => jsBundle);

const outFile = path.join(OUT_DIR, 'dashboard.html');
fs.writeFileSync(outFile, html, 'utf8');
const sizeKb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`Built ${outFile} (${sizeKb} KiB)`);
