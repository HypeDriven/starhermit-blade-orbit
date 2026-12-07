// Phone first-timer playtest. Run via k3s-game.sh; saves out/playtest/phone/NN.png + log.txt
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, appendFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';
const dir = resolve('.');
const out = resolve('out/playtest/phone'); mkdirSync(out, { recursive: true });
const log = (s) => { console.log(s); appendFileSync(join(out, 'log.txt'), s + '\n'); };
function findPlaywright() {
  const roots = [dir, '/', resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) { const p = join(r, 'node_modules', 'playwright-core'); if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core'); }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules', 'out'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const gpuChrome = existsSync(join(dir, '..', 'tools', 'gpu-chrome.mjs')) ? join(dir, '..', 'tools', 'gpu-chrome.mjs') : join(homedir(), 'games/tools/gpu-chrome.mjs');
const { launchChrome } = await import(gpuChrome);
const backend = process.env.GPU_ADAPTER === 'software' && process.env.CHROME_EXTRA_ARGS
  ? { launch: (o) => chromium.launch({ ...o, args: [...o.args, ...JSON.parse(process.env.CHROME_EXTRA_ARGS)] }) } : chromium;
const { browser, gpu, close } = await launchChrome(backend);
log(`# chrome on ${gpu}`);
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => log('PAGEERROR ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') log('CONSOLE ' + m.text().slice(0, 200)); });
let n = 0;
const shot = async (tag = '') => { n++; await page.screenshot({ path: join(out, String(n).padStart(2, '0') + '.png'), timeout: 60000 }).catch((e) => log('shotfail ' + e.message.slice(0, 80))); };
const labels = () => page.locator('#starhermit-access [role="button"][aria-label]:not([aria-disabled="true"])').evaluateAll((t) => t.map((x) => x.getAttribute('aria-label')));
const text = async () => (await page.locator('#starhermit-access').innerText().catch(() => '')).replace(/\s+/g, ' ');
// A touch held for a few slow software frames; an instant tap can be lost.
async function holdTap(x, y) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(250);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
async function tapLabel(name) {
  const t = page.locator(`#starhermit-access [role="button"][aria-label=${JSON.stringify(name)}]:not([aria-disabled="true"])`).first();
  const b = await t.boundingBox().catch(() => null);
  if (!b) return false;
  await holdTap(b.x + b.width / 2, b.y + b.height / 2);
  return true;
}
const deadline = Date.now() + 40 * 60 * 1000;
try {
  await page.goto(url, { waitUntil: 'load', timeout: 90000 });
  await page.locator('#starhermit-access [role="button"][aria-label="Play"]').first().waitFor({ timeout: 120000 });
  await shot();
  let steps = 0, throws = 0, last = '';
  const menuPrio = ['Play', 'Journey', 'Learn to Play', 'Begin', 'Next Stage', 'Continue', 'Retry', 'Try Again', 'Play Again', 'Start', 'OK'];
  while (Date.now() < deadline && steps < 150) {
    steps++;
    const ls = await labels(), tx = await text();
    const key = ls.join('|') + tx.slice(0, 200);
    log(`[${steps}] buttons=${JSON.stringify(ls.slice(0, 14))} text=${tx.slice(0, 260)}`);
    if (steps % 2 === 1 || key !== last) await shot();
    last = key;
    const inGame = ls.includes('THROW') || /GOAL/i.test(tx);
    if (inGame) {
      for (let i = 0; i < 4; i++) {
        await holdTap(195, 380); throws++;
        await page.waitForTimeout(1500 + Math.floor(Math.random() * 1500));
      }
      continue;
    }
    // stage buttons: prefer first unlocked "Stage" label
    let name = menuPrio.find((p) => ls.includes(p)) || ls.find((l) => /^Stage \d+/.test(l)) || ls.find((l) => !/back|settings|sound|music|mute|language/i.test(l));
    if (name && await tapLabel(name)) log(`  tapped ${name}`);
    else await holdTap(195, 420);
    await page.waitForTimeout(6000);
  }
  await shot();
  log(`done steps=${steps} throws=${throws}`);
} catch (e) { log('FATAL ' + e.message); await shot(); }
await close();
server.close();
