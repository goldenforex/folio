/**
 * End-to-end test of the iOS build in an iPhone-sized Chromium window.
 *
 * The iOS bundle (packages/web/dist-ios) is served by `vite preview`; Capacitor's plugins fall
 * back to their web implementations (Filesystem -> IndexedDB, HTTP -> fetch), so everything
 * else (on-device SQLite, blob storage, extraction on the browser DOMParser, downloads, export,
 * persistence across restarts and offline reading) runs exactly as in the app.
 *
 *   npm run build:mobile -w @folio/web
 *   node packages/mobile/scripts/browser-test.cjs
 */
const { chromium, devices } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../../..');
const OUT = path.join(ROOT, 'packages/mobile/test-results') + '/';
const APP = 'http://localhost:4173';
fs.mkdirSync(OUT, { recursive: true });
const testsite = spawn(process.execPath, ['--import', 'tsx', 'packages/testsite/src/main.ts'], { cwd: ROOT, stdio: 'ignore' });
const preview = spawn('npx', ['vite', 'preview', '--mode', 'ios', '--port', '4173', '--strictPort'], { cwd: path.join(ROOT, 'packages/web'), stdio: 'ignore' });
const cleanup = () => { testsite.kill(); preview.kill(); };
process.on('exit', cleanup);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let browser;
let page;
(async () => {
  await wait(4000);
  console.log('servers started');
  browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], acceptDownloads: true });
  page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push('console: ' + m.text()));
  const step = (s) => console.log('STEP', s);

  step('boot');
  await page.goto(APP + '/');
  await page.waitForSelector('text=Open a novel from a link', { timeout: 30000 });
  const isIos = await page.evaluate(() => !!window.__folio);
  console.log('on-device core present:', isIos);

  step('allow the local test site (Settings > Network)');
  await page.click('nav a:has-text("Settings")');
  await page.fill('input[placeholder="192.168.1.20:8080"]', '127.0.0.1:4100');
  await page.click('button:has-text("Allow")');
  await page.waitForSelector('.tag:has-text("127.0.0.1:4100")');

  step('add the test site repository and install its sources (Extensions)');
  await page.click('nav a:has-text("Extensions")');
  await page.click('.tabs button:has-text("Repositories")');
  await page.fill('input[placeholder^="https://example.com/folio"]', 'http://127.0.0.1:4100/folio-sources/index.json');
  await page.click('form.card button.primary');
  await page.waitForSelector('.row:has-text("Folio test site")');
  await page.click('.tabs button:has-text("Browse")');
  for (const name of ['Moonlit', 'Quillhaven', 'Archive']) {
    await page.click(`.row:has-text("${name}") button:has-text("Install")`);
    await page.waitForSelector(`.row:has-text("${name}") .tag:has-text("Installed")`);
  }
  await page.evaluate(() => window.__folioFlush());

  step('extensions list');
  await page.goto(APP + '/extensions');
  await page.waitForSelector('.row:has-text("Quillhaven")');
  await page.screenshot({ path: OUT + '01-extensions.png' });

  step('global search across sources');
  await page.goto(APP + '/discover?q=lantern'); // a fresh load: sources must have been persisted
  await page.waitForSelector('.cover-card', { timeout: 30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.cover img')].some((i) => i.src.startsWith('blob:') && i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  await page.screenshot({ path: OUT + '02-search.png' });
  console.log('per source:', await page.$$eval('.chips .tag', (t) => t.map((x) => x.textContent + (x.title ? ' [' + x.title + ']' : '')).join(' | ')));
  const failedLogs = await page.evaluate(() => window.__folio.sources.list().flatMap((x) => window.__folio.sources.logs(x.id).filter((l) => !l.ok).map((l) => x.id + ': ' + l.code + ' ' + l.message)));
  if (failedLogs.length) console.log('SOURCE LOGS:', failedLogs.join('\n'));
  await page.click('.cover-card:has-text("Lantern")');
  await page.waitForTimeout(500);
  if (await page.$('.sheet')) await page.click('.sheet .row:has-text("Moonlit")');
  await page.waitForSelector('.chapter-row', { timeout: 30000 });
  await page.click('button:has-text("Add to library")');
  await page.waitForSelector('button:has-text("In library")');
  await page.screenshot({ path: OUT + '03-novel.png' });
  const novelUrl = page.url();

  step('read a chapter (engine runs on the WebView DOMParser)');
  await page.click('.action-bar .btn.primary');
  await page.waitForSelector('.chapter-body p', { timeout: 30000 });
  const paras = await page.$$eval('.chapter-body p', (ps) => ps.length);
  const leaked = await page.$eval('.chapter-body', (b) => /adsbygoogle|Stolen from|Read the latest/.test(b.innerHTML));
  console.log('paragraphs:', paras, 'junk leaked:', leaked);
  await page.mouse.wheel(0, 700);
  await page.waitForTimeout(2600);
  await page.screenshot({ path: OUT + '04-reader.png' });

  step('download 5 chapters');
  await page.evaluate(() => window.__folioFlush());
  await page.goto(novelUrl);
  await page.waitForSelector('.chapter-row');
  await page.click('button[aria-label="Download"]');
  await page.click('.menu-item:has-text("Next 5 unread")');
  await page.waitForFunction(async () => (await window.__folio.downloads.counts()).done >= 5, null, { timeout: 30000 });

  step('export EPUB through the share/save path');
  await page.click('button[aria-label="More"]');
  await page.click('.menu-item:has-text("Export")');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('.menu-item:has-text("EPUB")')]);
  const epubPath = OUT + 'export.epub';
  await dl.saveAs(epubPath);
  const head = fs.readFileSync(epubPath).subarray(30, 58).toString();
  console.log('epub header:', head);

  step('persistence: reload the app, data must survive');
  await page.waitForTimeout(2500); // the debounced snapshot alone must have saved everything
  const before = await page.evaluate(() => ({ lib: window.__folio.library.list().length, hist: window.__folio.reading.history().length, dirty: window.__folio.db.driver.dirty }));
  console.log('before reload', JSON.stringify(before));
  await page.reload();
  await page.waitForFunction(() => !!window.__folio, null, { timeout: 30000 });
  console.log('after reload', JSON.stringify(await page.evaluate(() => ({ lib: window.__folio.library.list().length, hist: window.__folio.reading.history().length }))));
  await page.click('nav a:has-text("Home")');
  await page.waitForSelector('text=Continue reading', { timeout: 30000 });
  await page.screenshot({ path: OUT + '05a-home-after-reload.png' });
  await page.goto(APP + '/library');
  await page.waitForSelector('.cover-card');
  await page.screenshot({ path: OUT + '05-library-after-reload.png' });
  const progress = await page.evaluate(() => window.__folio.reading.history()[0]);
  console.log('history after reload:', progress && progress.chapterTitle, progress && Math.round(progress.progress * 100) + '%');

  step('offline: stop the website, read a downloaded chapter');
  testsite.kill();
  await new Promise((r) => setTimeout(r, 500));
  const offlineId = await page.evaluate(() => window.__folio.db.get("SELECT chapter_id AS id FROM chapter_content WHERE kind = 'download' ORDER BY chapter_id DESC LIMIT 1").id);
  await page.click('nav a:has-text("Library")');
  await page.click('.cover-card');
  await page.waitForSelector('.chapter-row');
  await page.evaluate((id) => { history.pushState({}, '', '/read/' + id); dispatchEvent(new PopStateEvent('popstate')); }, offlineId);
  await page.waitForSelector('.chapter-body p', { timeout: 15000 });
  console.log('offline chapter:', await page.textContent('.reader-bar .t1'), '| paragraphs', await page.$$eval('.chapter-body p', (p) => p.length));
  await page.screenshot({ path: OUT + '06-offline-reader.png' });

  console.log('ERRORS:', JSON.stringify(errors, null, 1));
  if (errors.length || paras < 5 || leaked || !head.includes('epub')) process.exitCode = 1;
  else console.log('PASS');
  await browser.close();
})()
  .catch(async (e) => {
    console.error('FAILED', e.message.split('\n').slice(0, 6).join('\n'));
    if (page) {
      console.error('on screen:', (await page.$$eval('.toast, .error-box', (els) => els.map((x) => x.textContent).join(' | ')).catch(() => '')) || '-');
      await page.screenshot({ path: OUT + 'failure.png' }).catch(() => undefined);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close().catch(() => undefined);
    cleanup();
  });
