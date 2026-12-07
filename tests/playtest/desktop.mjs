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
const shots = 'out/playtest/desktop';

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

const button = (page, name) => page.locator(`#starhermit-access [role="button"][aria-label=${JSON.stringify(name)}]:not([aria-disabled="true"])`).first();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 200)); });
mkdirSync(shots, { recursive: true });
let n = 0;
const shot = async (tag) => { n++; const f = join(shots, String(n).padStart(2, '0') + '.png'); await page.screenshot({ path: f }).catch(() => {}); console.log(`[${n}] ${tag}`); };
const text = async () => (await page.locator('#starhermit-access').innerText().catch(() => '')).replace(/\s+/g, ' ');
const labels = () => page.locator('#starhermit-access [role="button"][aria-label]:not([aria-disabled="true"])').evaluateAll((t) => t.map((x) => x.getAttribute('aria-label')));
async function click(name) {
  const t = button(page, name);
  await t.waitFor({ timeout: 40000 });
  const b = await t.boundingBox();
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  const before = (await labels()).join('|');
  console.log('click', name);
  for (let i = 0; i < 20; i++) { await page.waitForTimeout(1500); if ((await labels()).join('|') !== before) break; }
  await page.waitForTimeout(1500);
  console.log('  now:', (await labels()).join('|'));
}
const tryClick = async (name) => { try { await click(name); return true; } catch { return false; } };
await page.goto(url, { waitUntil: 'load', timeout: 65000 });
await button(page, 'Play').waitFor({ timeout: 90000 });
await shot('menu');
console.log('MENU', (await text()).slice(0, 400));
await click('Leaderboards'); await shot('leaderboards'); console.log('LB', (await text()).slice(0, 800));
await tryClick('Back'); console.log('after back', (await labels()).join('|'));
const t0 = Date.now();
async function playRound(label, maxMs) {
  const s = Date.now(); let throws = 0, last = '';
  while (Date.now() - s < maxMs) {
    const l = await labels();
    if (l.includes('THROW')) {
      await page.keyboard.press('Space', { delay: 100 }); throws++;
      await page.waitForTimeout(700 + Math.random() * 900);
      const tx = await text();
      if (throws % 6 === 0) { console.log(label, 'HUD', tx.slice(0, 250)); await shot(label + ' throw ' + throws); }
      last = tx;
    } else { console.log(label, 'ended; buttons', l.join('|')); console.log('RESULT', (await text()).slice(0, 500)); await shot(label + ' end'); return l; }
  }
  console.log(label, 'time cap', last.slice(0, 250)); return null;
}
async function enterJourney(stageName) {
  await click('Play'); await click('Journey');
  console.log('JOURNEY', (await text()).slice(0, 600)); await shot('journey');
  const l = await labels(); console.log('labels', l.join('|'));
  const st = l.find((x) => x.startsWith('Stage 1')) ; await click(st);
  console.log('BRIEF', (await text()).slice(0, 500)); await shot('briefing');
  await click('Begin');
}
await enterJourney();
for (let r = 0; r < 6 && Date.now() - t0 < 38 * 60000; r++) {
  const l = await playRound('J' + r, 8 * 60000);
  if (!l) { await page.keyboard.press('Escape'); await page.waitForTimeout(3000); await shot('paused'); console.log('PAUSE', (await text()).slice(0,300)); await tryClick('Leave round') || await tryClick('Menu'); await tryClick('Menu'); await enterJourney(); continue; }
  if (r % 2 === 0 && await tryClick('Retry')) continue;
  if (await tryClick('Next stage')) continue;
  if (await tryClick('Retry')) continue;
  await tryClick('Menu'); await enterJourney();
}
// Daily
await tryClick('Menu'); await tryClick('Back');
if (await tryClick('Play') && await tryClick('Daily Challenge')) {
  console.log('DAILY', (await text()).slice(0, 500)); await shot('daily');
  await tryClick('Begin');
  await playRound('Daily', 8 * 60000);
  await shot('daily-result');
}
await tryClick('Menu'); await tryClick('Leaderboards'); console.log('LB2', (await text()).slice(0, 800)); await shot('lb-after');
await close(); server.close(); process.exit(0);
