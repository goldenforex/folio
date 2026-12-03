/**
 * Set or change the owner password from a terminal, and sign out every device.
 *
 *   npm run password                 (asks for the new password)
 *   npm run password -- "new secret" (non-interactive)
 *   FOLIO_DATA_DIR=/data npm run password
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { openNodeDatabase } from '@folio/core/node';
import { AuthService, MIN_PASSWORD } from './auth';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dataDir = resolve(process.env.FOLIO_DATA_DIR ?? join(root, 'data'));
let password = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question(`New Folio password (at least ${MIN_PASSWORD} characters): `);
  const again = await rl.question('Repeat it: ');
  rl.close();
  if (password !== again) {
    console.error('The passwords do not match.');
    process.exit(1);
  }
}
const db = openNodeDatabase(join(dataDir, 'folio.db'));
const auth = new AuthService(db);
try {
  auth.setPassword(password);
  const n = auth.revokeAll();
  console.log(`Password saved in ${dataDir}${n ? `; ${n} device(s) signed out` : ''}.`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  db.close();
}
