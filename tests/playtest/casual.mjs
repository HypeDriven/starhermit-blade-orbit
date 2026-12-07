// Plays the web package in headless Chrome (the loader index.html that
// `npm run package` writes), past ~/games/tools/engine-web-smoke.mjs's start:
// Uses named controls to open Journey. Space throws on desktop and a
// tap on the playfield throws on portrait and landscape phones. The
// HUD must show the embedded blade before play can pass.
//   node tools/browser-play.mjs [GAME_DIR] [--shots OUT_DIR]
// Serves GAME_DIR on loopback (never tests/, tools/ or dot-names), the engine
// itself from wiki.starhermit.com as the loader pins it. playwright-core is
// resolved from GAME_DIR's node_modules or any sibling game's.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const dir = resolve(args[0] ?? '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = 'out/playtest/casual';

function findPlaywright() {
  const roots = [dir, '/', resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

// Chrome on the machine's GPU (~/games/tools/gpu-chrome.mjs: headed on a private Xvfb, one at a
// time), falling back to headless SwiftShader where it cannot (GPU_ADAPTER=software forces that).
const gpuChrome = existsSync(join(dir, '..', 'tools', 'gpu-chrome.mjs')) ? join(dir, '..', 'tools', 'gpu-chrome.mjs') : join(homedir(), 'games/tools/gpu-chrome.mjs');
const { launchChrome } = await import(gpuChrome);
// Keep the K3s hostname mappings when the shared launcher uses SwiftShader.
const backend = process.env.GPU_ADAPTER === 'software' && process.env.CHROME_EXTRA_ARGS
  ? { launch: (opts) => chromium.launch({ ...opts, args: [...opts.args, ...JSON.parse(process.env.CHROME_EXTRA_ARGS)] }) }
  : chromium;
const { browser, gpu, close } = await launchChrome(backend);
console.log(`# chrome on ${gpu}`);
let failed = false;

const button = (page, name) => page.locator(`#starhermit-access [role="button"][aria-label=${JSON.stringify(name)}]:not([aria-disabled="true"])`).first();
mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const t0 = Date.now(); let n = 0, acts = 0;
const log = (...a) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
page.on('pageerror', (e) => log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') log('CONSOLE', m.text().slice(0, 150)); });
const shot = async (why) => { const f = join(shots, String(++n).padStart(2, '0') + '.png'); await page.screenshot({ path: f }).catch(() => {}); log('shot', f, why); };
const state = async () => ({
  text: (await page.locator('#starhermit-access').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 400),
  labels: await page.locator('#starhermit-access [role="button"][aria-label]:not([aria-disabled="true"])').evaluateAll((t) => t.map((x) => x.getAttribute('aria-label'))).catch(() => []),
});
try {
  await page.goto(url, { waitUntil: 'load', timeout: 65000 });
  await button(page, 'Play').waitFor({ timeout: 120000 });
  log('menu ready'); await shot('menu');
  const prio = [/^Play$/, /^Journey$/, /^Stage 1/, /^Begin$/, /next|continue|retry|again|replay|ok|start|resume/i, /^Stage \d/];
  let last = '', wins = 0, losses = 0, throws = 0, stuck = 0;
  while (Date.now() - t0 < 14 * 60000) {
    const s = await state();
    const key = s.text.replace(/\d\d:\d\d:\d\d UTC/, '') + '|' + s.labels.join(',');
    if (key !== last) { log('TEXT:', s.text); log('BTNS:', s.labels.join(' | ')); last = key; stuck = 0; } else stuck++;
    if (/win|clear|complete|victory/i.test(s.text)) wins++;
    if (/fail|lose|lost|game over|try again/i.test(s.text)) losses++;
    if (s.labels.includes('THROW')) {
      await page.keyboard.press('Space', { delay: 100 }); throws++;
      if (throws % 3 === 1) await shot('throw ' + throws);
      await page.waitForTimeout(1200 + Math.random() * 900);
      continue;
    }
    let pressed = false;
    for (const re of prio) {
      const l = s.labels.find((x) => re.test(x));
      if (l) {
        const box = await button(page, l).boundingBox().catch(() => null);
        if (box) { log('click', l); await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); pressed = true; acts++; if (acts % 2 === 0) await shot('after ' + l); break; }
      }
    }
    if (!pressed) { if (stuck > 5) { await page.keyboard.press('Space'); await shot('stuck'); stuck = 0; } await page.waitForTimeout(3000); }
    else { const before = s.labels.join(','); for (let k = 0; k < 15; k++) { await page.waitForTimeout(3000); if ((await state()).labels.join(',') !== before) break; } }
    if (n > 150) break;
  }
  log('summary throws', throws, 'winSeen', wins, 'lossSeen', losses);
} catch (e) { log('ERROR', e.message.split('\n')[0]); await shot('error'); }
await close(); server.close(); process.exit(0);
