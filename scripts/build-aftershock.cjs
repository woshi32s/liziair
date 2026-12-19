/* ==========================================================================
   scripts/build-aftershock.cjs
   --------------------------------------------------------------------------
   从 scripts/aftershock-src/ 重新打包升级版《余震 / AFTERSHOCK · 异潮》
   到 public/tools/aftershock/play.html（不触碰 E:\Project codex 原目录）。
   ========================================================================== */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(__dirname, 'aftershock-src');
const OUT = path.join(ROOT, 'public', 'tools', 'aftershock', 'play.html');
const CODEX_BASE = 'E:/Project codex/2026-12-12/work/aftershock';
const NODE_MODULES = path.join(CODEX_BASE, 'node_modules');
const COVER_PATH = path.join(CODEX_BASE, 'veil', 'cover.png');
const THREE_LICENSE = path.join(NODE_MODULES, 'three', 'LICENSE');

const esbuild = require(path.join(NODE_MODULES, 'esbuild'));

const res = esbuild.buildSync({
  entryPoints: [path.join(SRC, 'main.js')],
  bundle: true,
  minify: true,
  write: false,
  legalComments: 'none',
  target: 'es2020',
  nodePaths: [NODE_MODULES],
});

if (res.warnings && res.warnings.length) {
  console.warn('[build-aftershock] warnings:', res.warnings);
}

const js = res.outputFiles[0].text;
const coverB64 = fs.readFileSync(COVER_PATH).toString('base64');
const license = fs.readFileSync(THREE_LICENSE, 'utf8');
const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8')
  .replace('__COVER__', 'data:image/png;base64,' + coverB64)
  .replace('__BUNDLE__', () => js.replace(/<\/script/gi, '<\\/script'))
  + '\n<!-- ' + license + ' -->';

fs.writeFileSync(OUT, html, 'utf8');
console.log(`[build-aftershock] OK -> ${OUT} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
