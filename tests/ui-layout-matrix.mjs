// Standalone Playwright/Edge geometry audit across 11 viewports x 6 scenes x light/dark.
// Run manually via: node tests/ui-layout-matrix.mjs
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUB = path.join(ROOT, 'public');
const require = createRequire(path.join(ROOT, 'work', 'qa', 'package.json'));
const { chromium } = require('playwright-core');

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const executablePath = EDGE_CANDIDATES.find(p => fs.existsSync(p));
if (!executablePath) {
  console.error('No local Chromium/Edge executable found for UI matrix.');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

const srv = http.createServer((req, res) => {
  const u = (req.url || '/').split('?')[0];
  const fp = path.join(PUB, u === '/' ? 'index.html' : u);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;

const browser = await chromium.launch({ executablePath, headless: true });

const VIEWPORTS = [
  { name: '390x844-mob', w: 390, h: 844, electron: false },
  { name: '520x720-web', w: 520, h: 720, electron: false },
  { name: '700x550-ele', w: 700, h: 550, electron: true },
  { name: '740x550-ele', w: 740, h: 550, electron: true },
  { name: '760x550-ele', w: 760, h: 550, electron: true },
  { name: '787x550-ele', w: 787, h: 550, electron: true },
  { name: '820x560-ele', w: 820, h: 560, electron: true },
  { name: '920x600-ele', w: 920, h: 600, electron: true },
  { name: '1024x640-ele', w: 1024, h: 640, electron: true },
  { name: '1100x680-ele', w: 1100, h: 680, electron: true },
  { name: '1366x800-ele', w: 1366, h: 800, electron: true },
];

const SCENES = ['lobby', 'voice', 'stream', 'stream_drawer', 'popovers', 'settings'];
const THEMES = ['dark', 'light'];
let failures = 0;

try {
  for (const vp of VIEWPORTS) {
    const page = await browser.newPage({ viewport: { width: vp.w, height: vp.h } });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    for (const theme of THEMES) {
      for (const scene of SCENES) {
        await page.evaluate(({ scene, electron, theme }) => {
          document.documentElement.dataset.theme = theme;
          document.body.dataset.electron = electron ? 'true' : 'false';
          const hide = id => document.getElementById(id)?.setAttribute('hidden', '');
          const show = id => document.getElementById(id)?.removeAttribute('hidden');

          hide('settingsPanel');
          hide('rightDrawer');
          hide('drawerChatSlot');
          hide('drawerMembersSlot');
          hide('stageTopbar');
          hide('stageAcPill');
          hide('stageStopWatchBtn');
          hide('stageMultiBtn');
          hide('roomMain');
          hide('entryA');
          hide('topVibePopover');
          hide('topMorePopover');
          const eng = document.getElementById('roomEngine');
          if (eng) eng.open = false;
          document.body.classList.remove('openA');

          if (scene === 'lobby') {
            document.body.dataset.joined = 'false';
            document.body.dataset.hasStream = 'false';
            show('entryA');
          } else if (scene === 'settings') {
            document.body.dataset.joined = 'true';
            document.body.dataset.hasStream = 'false';
            show('roomMain');
            show('settingsPanel');
          } else if (scene === 'voice' || scene === 'popovers') {
            document.body.dataset.joined = 'true';
            document.body.dataset.hasStream = 'false';
            show('roomMain');
            show('voiceStage');
            if (scene === 'popovers') show('topVibePopover');
          } else if (scene === 'stream' || scene === 'stream_drawer') {
            document.body.dataset.joined = 'true';
            document.body.dataset.hasStream = 'true';
            show('roomMain');
            hide('voiceStage');
            show('stageTopbar');
            show('stageAcPill');
            show('stageStopWatchBtn');
            show('stageMultiBtn');
            const txt = document.getElementById('slSourceText');
            if (txt) txt.textContent = '宝宝的螢幕 (VALORANT)';
            if (scene === 'stream_drawer') {
              show('rightDrawer');
              show('drawerChatSlot');
              document.body.classList.add('openA');
            }
          }
        }, { scene, electron: vp.electron, theme });
        await page.waitForTimeout(30);

        const issues = await page.evaluate(({ w, h, electron, scene }) => {
          const out = [];
          const visRect = el => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
            const r = el.getBoundingClientRect();
            if (r.width <= 1 || r.height <= 1) return null;
            return { x: Math.round(r.left), r: Math.round(r.right), y: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
          };
          const ov = (a, b, tol = 2) => a && b && a.x < b.r - tol && b.x < a.r - tol && a.y < b.b - tol && b.y < a.b - tol;

          if (document.documentElement.scrollWidth > w + 2) {
            out.push(`doc-overflow: ${document.documentElement.scrollWidth}>${w}`);
          }
          const winBtns = electron ? { x: w - 138, r: w, y: 0, b: 44, w: 138, h: 44 } : null;
          if (scene !== 'settings') {
            const topIds = ['roomEngine', 'roomInvite', 'toggleMembers', 'toggleChat', 'topSpacesBtn', 'topVibeBtn', 'topMoreBtn', 'themeToggle', 'openSettings'];
            const topRects = [];
            const locR = visRect(document.querySelector('.app-location'));
            if (locR) topRects.push({ id: 'app-location', rect: locR });
            for (const id of topIds) {
              const r = visRect(document.getElementById(id));
              if (!r) continue;
              if (winBtns && ov(r, winBtns, 1)) out.push(`topbar ${id} overlaps Electron winBtns`);
              if (r.r > w + 2 || r.x < -2) out.push(`topbar ${id} clipped`);
              topRects.push({ id, rect: r });
            }
            for (let i = 0; i < topRects.length; i++) {
              for (let j = i + 1; j < topRects.length; j++) {
                if (ov(topRects[i].rect, topRects[j].rect, 2)) out.push(`topbar-overlap: ${topRects[i].id} vs ${topRects[j].id}`);
              }
            }
          }
          if (scene === 'stream' || scene === 'stream_drawer') {
            const barR = visRect(document.getElementById('stageTopbar'));
            const bodyR = visRect(document.getElementById('stageBody'));
            const pIds = ['livePill', 'stageAcPill', 'slSourceDrop', 'stageMultiBtn', 'stageToolsToggleBtn', 'stageStopWatchBtn'];
            const pRects = [];
            for (const id of pIds) {
              const r = visRect(document.getElementById(id));
              if (!r) continue;
              if (bodyR && ov(r, bodyR, 1)) out.push(`stage ${id} overlaps video`);
              if (barR && (r.r > barR.r + 3 || r.x < barR.x - 3)) out.push(`stage ${id} outside bar`);
              pRects.push({ id, rect: r });
            }
            for (let i = 0; i < pRects.length; i++) {
              for (let j = i + 1; j < pRects.length; j++) {
                if (ov(pRects[i].rect, pRects[j].rect, 2)) out.push(`stage-overlap: ${pRects[i].id} vs ${pRects[j].id}`);
              }
            }
          }
          if (scene === 'popovers') {
            const vp = visRect(document.getElementById('topVibePopover'));
            if (vp && (vp.x < -2 || vp.r > w + 2 || vp.b > h + 2)) {
              out.push(`topVibePopover clipped: ${JSON.stringify(vp)} in ${w}x${h}`);
            }
          }
          if (scene === 'settings') {
            const cb = visRect(document.getElementById('closeSettings'));
            if (cb && winBtns && ov(cb, winBtns, 1)) out.push('settings close overlaps winBtns');
          }
          return out;
        }, { w: vp.w, h: vp.h, electron: vp.electron, scene });

        if (issues.length) {
          failures += issues.length;
          console.error(`[FAIL] ${vp.name} / ${theme} / ${scene}: ${issues.join(' | ')}`);
        }
      }
    }
    await page.close();
  }
} finally {
  await browser.close();
  srv.close();
}

const total = VIEWPORTS.length * SCENES.length * THEMES.length;
if (failures > 0) {
  console.error(`\nUI layout matrix FAILED: ${failures} issue(s) across ${total} checks.`);
  process.exit(1);
}
console.log(`UI layout matrix PASSED: 0 issues across ${total} checks (${VIEWPORTS.length} viewports x ${SCENES.length} scenes x ${THEMES.length} themes).`);
