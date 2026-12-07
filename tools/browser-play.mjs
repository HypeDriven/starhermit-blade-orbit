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
const shots = opt('--shots', null);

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
const views = [
  { name: 'desktop', viewport: { width: 1366, height: 768 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  { name: 'landscape', viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
];
const button = (page, name) => page.locator(`#starhermit-access [role="button"][aria-label=${JSON.stringify(name)}]:not([aria-disabled="true"])`).first();
// A touch held for a few slow frames; an instant tap can be lost on software GL.
async function holdTap(page, x, y) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(250);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
async function pressButton(page, name, next, touch) {
  const target = button(page, name);
  // A newly opened screen can display its controls before it accepts presses.
  for (let attempt = 0; attempt < 2 && !(await next.isVisible()); attempt++) {
    if (!(await target.waitFor({ timeout: 12000 }).then(() => true, () => false))) {
      if (await next.isVisible()) return;
      throw new Error(`No visible button named ${name}`);
    }
    const box = await target.boundingBox();
    if (!box) throw new Error(`No visible bounds for ${name}`);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (touch) await holdTap(page, x, y);
    else await page.mouse.click(x, y);
    await next.waitFor({ timeout: 30000 }).catch(() => {});
  }
  if (!(await next.isVisible())) throw new Error(`No gameplay response after pressing ${name}`);
}
for (const v of views) {
  const ctx = await browser.newContext({ viewport: v.viewport, isMobile: v.isMobile, hasTouch: v.hasTouch, deviceScaleFactor: v.deviceScaleFactor });
  const page = await ctx.newPage();
  const problems = [];
  let engineReady = false;
  const environment = /^No available adapters\.$|GL Driver Message/;
  page.on('console', (m) => {
    // At startup the engine disposes of its temporary WebGL adapter probe.
    if (!engineReady && m.text() === 'WebGL: CONTEXT_LOST_WEBGL: loseContext: context lost') return;
    if ((m.type() === 'error' || m.type() === 'warning') && !environment.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  let embedded = false;
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 65000 });
    await button(page, 'Play').waitFor({ timeout: 60000 });
    engineReady = true;
    const start = ['Play', 'Journey', 'Stage 1: First Throws 1', 'Begin', 'THROW'];
    for (const [i, name] of start.slice(0, -1).entries()) {
      const next = i === 3 ? page.locator('#starhermit-access [role="button"][aria-label="THROW"]').first() : button(page, start[i + 1]);
      await pressButton(page, name, next, v.hasTouch);
    }
    await button(page, 'THROW').waitFor({ timeout: 90000 });
    if (v.hasTouch) await holdTap(page, v.viewport.width * 0.5, v.viewport.height * 0.45);
    else await page.keyboard.press('Space', { delay: 120 });
    await page.getByText('1 / 5', { exact: true }).waitFor({ timeout: 90000 });
    embedded = true;
  } catch (error) {
    problems.push(error.message.split('\n')[0]);
    problems.push(`Access text: ${(await page.locator('#starhermit-access').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`);
    problems.push(`Current controls: ${await page.locator('#starhermit-access [role="button"][aria-label]').evaluateAll((targets) =>
      targets.slice(0, 12).map((target) => target.getAttribute('aria-label')).join(', '))}`);
  }
  if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${v.name}.png`) }); }
  const state = await page.evaluate(() => document.documentElement.dataset.starhermit ?? '');
  const ok = embedded && state === 'running' && problems.length === 0;
  failed ||= !ok;
  console.log(`${ok ? 'ok' : 'not ok'} - ${v.name}: first blade embedded=${embedded} state=${state || '-'}`);
  for (const p of problems) console.log(`  ${p}`);
  await ctx.close();
}
await close();
server.close();
process.exit(failed ? 1 : 0);
