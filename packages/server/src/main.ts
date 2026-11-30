/**
 * Folio server entry point.
 *
 *   FOLIO_PORT           HTTP port (default 4300)
 *   FOLIO_HOST           bind address (default 127.0.0.1: local only)
 *   FOLIO_DATA_DIR       where folio.db lives (default ./data)
 *   FOLIO_ALLOWED_HOSTS  extra Host header names to accept, comma separated
 *   FOLIO_DEV=1          also start the local test site and install its sources
 *
 * Pass --open to open the UI in an app window (used by the desktop shortcut). If Folio is
 * already running, --open just opens the window and exits.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFolio } from '@folio/core/node';
import { buildServer } from './app';
import { alreadyRunning, openApp } from './open';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');
const port = Number(process.env.FOLIO_PORT ?? 4300);
const host = process.env.FOLIO_HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.FOLIO_DATA_DIR ?? join(root, 'data'));
const open = process.argv.includes('--open');
const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;

if (open && (await alreadyRunning(base))) {
  openApp(`${base}/`);
  process.exit(0);
}

const folio = createFolio({ dataDir, sourcesDir: join(root, 'sources') });

if (process.env.FOLIO_DEV === '1') {
  const { startTestSite } = await import('@folio/testsite');
  const testPort = Number(process.env.FOLIO_TESTSITE_PORT ?? 4100);
  try {
    const site = await startTestSite(testPort);
    console.log(`Test site:  ${site.origin}/`);
  } catch (e) {
    console.log(`Test site not started (${(e as Error).message}); assuming it is already running on ${testPort}.`);
  }
  const allow = `127.0.0.1:${testPort}`;
  const net = folio.settings.get().network;
  if (!net.allowedPrivateHosts.includes(allow)) folio.settings.update({ network: { allowedPrivateHosts: [...net.allowedPrivateHosts, allow] } });
  for (const id of ['folio.testsite.classic', 'folio.testsite.modern', 'folio.testsite.archive']) {
    if (!folio.sources.info(id)) {
      try {
        await folio.sources.installFromRepository('bundled', id);
        console.log(`Installed ${id}`);
      } catch (e) {
        console.log(`Could not install ${id}: ${(e as Error).message}`);
      }
    }
  }
}

const app = await buildServer(folio, {
  webDir: join(root, 'packages', 'web', 'dist'),
  allowedHosts: (process.env.FOLIO_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});
await app.listen({ port, host });
console.log(`Folio:      http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
console.log(`Data:       ${dataDir}`);
if (open) openApp(`${base}/`);

const shutdown = async () => {
  await app.close();
  await folio.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
