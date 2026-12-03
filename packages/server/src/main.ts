/**
 * Folio server entry point.
 *
 *   --host <addr> / FOLIO_HOST   bind address (default 127.0.0.1: this computer only;
 *                                0.0.0.0 to reach Folio from your phone and other devices)
 *   --port <n>    / FOLIO_PORT   HTTP port (default 4300)
 *   FOLIO_PASSWORD               owner password (required for Docker / remote use; applied at start)
 *   FOLIO_DATA_DIR       where folio.db lives (default ./data)
 *   FOLIO_ALLOWED_HOSTS  extra Host header names to accept, comma separated
 *   FOLIO_DEV=1          also start the local test site and install its sources
 *
 * Pass --open to open the UI in an app window (used by the desktop shortcut). If Folio is
 * already running, --open just opens the window and exits.
 *
 * The desktop app (packages/desktop) runs this file as a child process with an IPC channel and
 * shuts it down by disconnecting.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFolio } from '@folio/core/node';
import { buildServer } from './app';
import { alreadyRunning, openApp } from './open';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const port = Number(arg('port') ?? process.env.FOLIO_PORT ?? 4300);
const host = arg('host') ?? process.env.FOLIO_HOST ?? '127.0.0.1';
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
  for (const id of ['folio.testsite.classic', 'folio.testsite.modern', 'folio.testsite.archive', 'folio.testsite.members', 'folio.testsite.guarded']) {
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

if (process.env.FOLIO_PASSWORD) {
  const { AuthService } = await import('./auth');
  if (new AuthService(folio.db).ensurePassword(process.env.FOLIO_PASSWORD)) console.log('Password set from FOLIO_PASSWORD.');
}

const app = await buildServer(folio, {
  port,
  host,
  webDir: join(root, 'packages', 'web', 'dist'),
  allowedHosts: (process.env.FOLIO_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});
await app.listen({ port, host });
console.log(`Folio:      http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
console.log(`Data:       ${dataDir}`);
if (host === '0.0.0.0' || host === '::') {
  const { lanUrls } = await import('./app');
  const { AuthService } = await import('./auth');
  if (process.env.FOLIO_IN_DOCKER) console.log(`Open http://<this server's address>:<published port>/ from your devices and sign in.`);
  for (const u of lanUrls(port)) console.log(`On your network: ${u}`);
  if (!new AuthService(folio.db).configured) {
    console.log('\nNo password is set yet, so other devices cannot use Folio. Open Folio on this computer and set one in Settings > Security, or run: npm run password');
  }
}
if (open) openApp(`${base}/`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return; // e.g. Ctrl+C and the desktop app disconnecting at the same time
  stopping = true;
  await app.close();
  await folio.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Started by the desktop app with an IPC channel: stop cleanly when the app closes it (or exits).
if (process.send) process.on('disconnect', shutdown);
