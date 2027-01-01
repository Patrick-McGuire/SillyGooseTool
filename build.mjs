#!/usr/bin/env node
// Assemble the standalone single-file SillyGoose web app from src/ and src/lib/.
//
// Outputs everything the browser/PWA build needs into dist/:
//   dist/index.html            self-contained app (Plotly + JSZip + CSS + logo inlined)
//   dist/manifest.webmanifest  PWA manifest (installable / offline)
//   dist/service-worker.js     cache-first service worker
//
// Both consumers use dist/index.html: Electron loads it directly, and the
// deploy-web GitHub Action copies dist/ into the github.io repo.
//
// Node port of the original build.py. No third-party dependencies.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(ROOT, 'src');
const LIB = resolve(SRC, 'lib');
const ASSETS = resolve(SRC, 'assets');
const JS = resolve(SRC, 'js');
const OUT_DIR = resolve(ROOT, 'dist');
const OUT = resolve(OUT_DIR, 'index.html');
const MOBILE_OUT = resolve(OUT_DIR, 'mobile.html');

function needText(path) {
  return readFileSync(path, 'utf-8');
}

function needBytes(path) {
  return readFileSync(path);
}

const plotlyJs = needText(resolve(LIB, 'plotly-2.27.0.min.js'));
const jszipJs = needText(resolve(LIB, 'jszip-3.10.1.min.js'));
const leafletJs = needText(resolve(LIB, 'leaflet-1.9.4.min.js'));
const leafletCss = needText(resolve(LIB, 'leaflet-1.9.4.css'));
const qrcodeJs = needText(resolve(LIB, 'qrcode-generator-1.4.4.js'));
const threeJs = needText(resolve(LIB, 'three-0.128.0.min.js'));
let appCss = needText(resolve(SRC, 'app.css'));
let appMobileCss = needText(resolve(SRC, 'app-mobile.css'));
let bodyHtml = needText(resolve(SRC, 'body.html'));

// src/js/ holds the app's own source, split into numbered modules (00-logger,
// 01-telemetry, 02-protocol, ...) purely for readability - it's all
// concatenated into one classic (non-module) <script>, same global scope as
// the old single src/app.js, just easier to navigate. Numeric prefixes fix
// the load order explicitly rather than relying on directory listing order.
let appJs = readdirSync(JS)
  .filter((f) => f.endsWith('.js'))
  .sort()
  .map((f) => `// --- src/js/${f} ---\n` + needText(resolve(JS, f)))
  .join('\n');

const pkg = JSON.parse(needText(resolve(ROOT, 'package.json')));

const logoBase64 = needBytes(resolve(ASSETS, 'logo.png')).toString('base64');
const logoDataUri = `data:image/png;base64,${logoBase64}`;
if (!bodyHtml.includes('{{LOGO_DATA_URI}}')) {
  throw new Error('Missing logo placeholder in src/body.html');
}
bodyHtml = bodyHtml.replaceAll('{{LOGO_DATA_URI}}', logoDataUri);

// Navball texture (from AerospaceNU/pyqt_groundstation's src/Assets/navball.png) -
// loaded as a Three.js texture for the Live Map tab's attitude widget (a real
// textured 3D sphere, rendered via WebGL - see 06-live-map.js's initNavball3D).
const navballBase64 = needBytes(resolve(ASSETS, 'navball.png')).toString('base64');
const navballDataUri = `data:image/png;base64,${navballBase64}`;
if (!appJs.includes('{{NAVBALL_DATA_URI}}')) {
  throw new Error('Missing navball placeholder in src/js/06-live-map.js');
}
appJs = appJs.replaceAll('{{NAVBALL_DATA_URI}}', navballDataUri);

// Bootloader images for the Debug probe panel's one-click update (11-probe.js's PROBE_UPDATES).
appJs = appJs.replace(/\{\{BASE64:([\w./-]+)\}\}/g, (_, f) => needBytes(resolve(ASSETS, f)).toString('base64'));

const thirdPartyNotice = `Plotly.js v2.27.0 - https://github.com/plotly/plotly.js
Copyright (c) 2012-2023 Plotly, Inc. Licensed MIT.

JSZip v3.10.1 - https://github.com/Stuk/jszip
Copyright (c) 2009-2016 Stuart Knightley. Licensed MIT or GPLv3.

Leaflet v1.9.4 - https://github.com/Leaflet/Leaflet
Copyright (c) 2010-2023 Volodymyr Agafonkin, 2010-2011 CloudMade. Licensed BSD-2-Clause.

qrcode-generator v1.4.4 - https://github.com/kazuhikoarase/qrcode-generator
Copyright (c) 2009 Kazuhiko Arase. Licensed MIT.

three.js r128 - https://github.com/mrdoob/three.js
Copyright (c) 2010-2022 three.js authors. Licensed MIT.

uf2-samd21 bootloader (SeriousGoose V3 build) - https://github.com/Patrick-McGuire/uf2-samd21
Copyright (c) Microsoft. Licensed MIT.

Full license notes: see LICENSES.md alongside this file.`;

// Registers the service worker so the browser build works offline. Guarded so
// the same index.html runs unchanged under Electron (file://, no SW needed).
const pwaHead = `<link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="#0f172a">`;
const pwaScript = `
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  });
}`;

// Same body.html/app.js (same element IDs) for both builds - only the CSS
// differs (desktop's fixed-width sidebars/grids vs. mobile's single-column,
// touch-sized layout in app-mobile.css). Factored out so the ~5MB of
// embedded libraries below aren't read/inlined twice for two builds that
// only actually differ in one <style> block.
function assembleHtml(css, variantNote) {
  const isMobile = variantNote === 'mobile';
  // Phones landing on the plain deployed URL previously got the desktop
  // layout (nothing redirected them to mobile/) - redirect on load unless
  // the visitor explicitly opted back into desktop via the link below,
  // remembered per-browser. Guarded to http(s) only so this never fires
  // inside the Electron app, which loads this same desktop build via
  // loadFile() (file:// protocol) and must never redirect itself.
  const redirectScript = isMobile ? '' : `<script>
(function () {
  if (location.protocol.indexOf('http') !== 0) return;
  if (localStorage.getItem('sgForceDesktop') === '1') return;
  if (/Mobi|iPhone|iPod/i.test(navigator.userAgent)) location.replace('mobile/');
})();
</script>`;
  const siteSwitch = isMobile
    ? `<div class="site-switch"><a href="../" id="desktopSiteLink">Desktop site</a></div>
<script>
document.getElementById('desktopSiteLink').addEventListener('click', function (e) {
  e.preventDefault();
  localStorage.setItem('sgForceDesktop', '1');
  location.href = '../';
});
</script>`
    // Only meaningful for the deployed website - hidden inside Electron
    // (file:// protocol), which has no real "mobile site" to switch to.
    : `<div class="site-switch"><a href="mobile/" id="mobileSiteLink">Mobile site</a></div>
<script>
if (location.protocol.indexOf('http') !== 0) document.getElementById('mobileSiteLink').style.display = 'none';
</script>`;

  return `<!DOCTYPE html>
<!--
  SillyGoose Configuration Tool - standalone single-file build (${variantNote}).
  Generated by build.mjs from src/. Do not edit this file directly;
  edit src/js/*.js, src/body.html, and the relevant CSS file, then re-run build.mjs.

  Bundled libraries:
  ${thirdPartyNotice}
-->
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SillyGoose Configuration Tool</title>
${pwaHead}
${redirectScript}
<style>
${leafletCss}
</style>
<style>
${css}
</style>
</head>
<body>
${bodyHtml}
${siteSwitch}
<script>
/*! plotly.js v2.27.0 - MIT - https://github.com/plotly/plotly.js */
${plotlyJs}
</script>
<script>
/*! JSZip v3.10.1 - MIT or GPLv3 - https://github.com/Stuk/jszip */
${jszipJs}
</script>
<script>
/*! Leaflet v1.9.4 - BSD-2-Clause - https://github.com/Leaflet/Leaflet */
${leafletJs}
</script>
<script>
/*! qrcode-generator v1.4.4 - MIT - https://github.com/kazuhikoarase/qrcode-generator */
${qrcodeJs}
</script>
<script>
/*! three.js r128 - MIT - https://github.com/mrdoob/three.js */
${threeJs}
</script>
<script>window.SG_VERSION = ${JSON.stringify(pkg.version)};</script>
<script>
${appJs}
</script>
<script>${pwaScript}
</script>
</body>
</html>
`;
}

const html = assembleHtml(appCss, 'desktop');
const mobileHtml = assembleHtml(appMobileCss, 'mobile');

const manifest = JSON.stringify(
  {
    name: 'SillyGoose Configuration Tool',
    short_name: 'SillyGoose',
    start_url: '.',
    scope: '.',
    display: 'standalone',
    background_color: '#0f172a',
    theme_color: '#0f172a',
    icons: [
      {
        src: 'data:image/png;base64,' + logoBase64,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any'
      }
    ]
  },
  null,
  2
);

// Cache-first worker. Bump CACHE on every build so a new index.html replaces the
// cached copy instead of serving a stale single-file app forever.
const cacheName = `sillygoose-${Buffer.from(html).length}`;
const serviceWorker = `const CACHE = '${cacheName}';
const ASSETS = ['./', './index.html', './manifest.webmanifest'];
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// Network-first: always prefer fresh content when online, so a new deploy shows
// up immediately. Fall back to cache (and to index.html for navigations) when
// offline. This avoids the stale-page trap of a cache-first worker.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match('./index.html')))
  );
});
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT, html, 'utf-8');
writeFileSync(MOBILE_OUT, mobileHtml, 'utf-8');
writeFileSync(resolve(OUT_DIR, 'manifest.webmanifest'), manifest, 'utf-8');
writeFileSync(resolve(OUT_DIR, 'service-worker.js'), serviceWorker, 'utf-8');

const size = Buffer.from(html).length;
const mobileSize = Buffer.from(mobileHtml).length;
console.log(`Built ${OUT} (${size.toLocaleString()} bytes / ${(size / 1024).toFixed(1)} KB)`);
console.log(`Built ${MOBILE_OUT} (${mobileSize.toLocaleString()} bytes / ${(mobileSize / 1024).toFixed(1)} KB)`);
console.log('Built dist/manifest.webmanifest, dist/service-worker.js');
