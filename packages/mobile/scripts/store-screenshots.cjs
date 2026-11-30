/**
 * Renders App Store screenshots (iPhone 6.9"/6.7", 1290 x 2796) of the iOS build with a demo
 * library from the local test site.
 *
 *   npm run build:mobile -w @folio/web && node packages/mobile/scripts/store-screenshots.cjs
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../../..');
const OUT = path.join(ROOT, 'store/screenshots') + '/';
const APP = 'http://localhost:4173';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const testsite = spawn(process.execPath, ['--import', 'tsx', 'packages/testsite/src/main.ts'], { cwd: ROOT, stdio: 'ignore' });
const preview = spawn('npx', ['vite', 'preview', '--mode', 'ios', '--port', '4173', '--strictPort'], { cwd: path.join(ROOT, 'packages/web'), stdio: 'ignore' });
const cleanup = () => { testsite.kill(); preview.kill(); };
process.on('exit', cleanup);

let browser;
(async () => {
  await wait(4000);
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto(APP + '/');
  await page.waitForFunction(() => !!window.__folio, null, { timeout: 30000 });
  const names = { 'testsite-classic.json': 'Moonlit Library', 'testsite-modern.yaml': 'Quillhaven', 'testsite-archive.yaml': 'Qingyun Archive' };
  const defs = Object.entries(names).map(([f, n]) => fs.readFileSync(path.join(ROOT, 'sources', f), 'utf8').replace(/(requests"?:\s*)\d+/, '$150').replace(/name: .*\(test site\)|"name": ".*\(test site\)"/, (m) => (m.startsWith('"') ? `"name": "${n}"` : `name: ${n}`)));
  await page.evaluate(async (defs) => {
    const f = window.__folio;
    f.settings.update({ network: { allowedPrivateHosts: ['127.0.0.1:4100'], requestsPerSecond: 50 }, app: { theme: 'dark' }, reader: { theme: 'sepia', fontSize: 19 } });
    for (const d of defs) await f.sources.install(d, 'custom');
    const base = 'http://127.0.0.1:4100';
    const open = async (src, url) => (await f.novels.open(src, base + url)).novel.id;
    const ids = [
      await open('folio.testsite.classic', '/classic/novel/the-lantern-keeper/'),
      await open('folio.testsite.modern', '/modern/book/ashes-of-aurelia'),
      await open('folio.testsite.classic', '/classic/novel/the-cartographers-daughter/'),
      await open('folio.testsite.archive', '/archive/book/104/'),
      await open('folio.testsite.classic', '/classic/novel/clockwork-orchard/'),
      await open('folio.testsite.modern', '/modern/book/star-ferry-night-shift'),
      await open('folio.testsite.classic', '/classic/novel/a-quiet-kind-of-magic/'),
    ];
    const cat = f.library.createCategory('Favourites');
    for (const [i, id] of ids.entries()) f.library.add(id, i < 3 ? [cat.id] : []);
    const read = [12, 40, 5, 18, 2, 0, 9];
    for (const [i, id] of ids.entries()) {
      const ch = f.novels.chapters(id);
      if (read[i]) f.reading.markRead(ch.slice(0, read[i]).map((c) => c.id), true);
      if (read[i] < ch.length) f.reading.saveProgress(ch[read[i]].id, { progress: 0.35 + i * 0.07, paragraph: 3 });
    }
    f.library.setStatus(ids[1], 'completed');
    f.downloads.enqueue(f.novels.chapters(ids[0]).slice(12, 20).map((c) => c.id));
    await f.downloads.idle();
    await window.__folioFlush();
  }, defs);

  const shot = async (name) => {
    await wait(700);
    await page.screenshot({ path: OUT + name });
    console.log('saved', name);
  };
  await page.goto(APP + '/library');
  await page.waitForFunction(() => [...document.querySelectorAll('.cover img')].filter((i) => i.complete && i.naturalWidth).length >= 6, null, { timeout: 20000 });
  await shot('1-library.png');

  await page.click('.cover-card:has-text("Lantern")');
  await page.waitForSelector('.chapter-row');
  await shot('2-novel.png');

  await page.click('.action-bar .btn.primary');
  await page.waitForSelector('.chapter-body p');
  await page.evaluate(() => window.scrollTo(0, 0));
  await wait(300);
  if (await page.$('.reader.chrome-hidden')) await page.click('.chapter-body p >> nth=1');
  await page.waitForSelector('.reader:not(.chrome-hidden)');
  await shot('3-reader.png');

  await page.click('button[aria-label="Reading settings"]');
  await page.waitForSelector('text=Reading settings');
  await shot('4-reader-settings.png');
  await page.keyboard.press('Escape');

  await page.goto(APP + '/discover?q=a');
  await page.waitForFunction(() => document.querySelectorAll('.cover-card').length >= 4, null, { timeout: 30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.cover img')].filter((i) => i.complete && i.naturalWidth).length >= 4, null, { timeout: 20000 });
  await shot('5-discover.png');

  await page.goto(APP + '/extensions');
  await page.waitForSelector('.row:has-text("Quillhaven")');
  await shot('6-extensions.png');

  await browser.close();
})()
  .catch((e) => { console.error('FAILED', e.message.split('\n').slice(0, 5).join('\n')); process.exitCode = 1; })
  .finally(async () => {
    await browser?.close().catch(() => undefined);
    cleanup();
  });
