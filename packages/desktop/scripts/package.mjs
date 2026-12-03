// Packages Folio as a desktop app: release/Folio-<platform>-<arch>/Folio(.exe).
// Run from the repo root with `npm run desktop:package` (that also builds the interface first).
//
// Layout: a copy of Electron (from node_modules/electron/dist) with the app in resources/app.
// The app folder is a trimmed copy of this repo: the server keeps running from its TypeScript
// sources through tsx, so packages/*, sources/ and node_modules/ keep their layout and only
// development-only packages are left out.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const win = process.platform === 'win32';
const fail = (msg) => { console.error(msg); process.exit(1); };

if (process.platform === 'darwin') {
  fail('Packaging for macOS needs an .app bundle, which this script does not build yet. Use "npm run desktop" there.');
}
if (!existsSync(join(root, 'packages', 'web', 'dist', 'index.html'))) {
  fail('The interface is not built. Run "npm run desktop:package" from the repo root (it builds it first).');
}
const electronDist = join(root, 'node_modules', 'electron', 'dist');
if (!existsSync(join(electronDist, win ? 'electron.exe' : 'electron'))) {
  fail('Electron is not downloaded yet. Run "npm run desktop:package" from the repo root (it downloads it first).');
}

const pkg = readJson(join(root, 'package.json'));
const out = join(root, 'release', `Folio-${process.platform}-${process.arch}`);
const appDir = join(out, 'resources', 'app');

// Only needed to develop, build or package Folio, never by the running app.
const devOnly = [
  'electron', '@electron', '@electron-internal', 'typescript', '@typescript', 'vitest', '@vitest', '\\.vitest-cache',
  'vite', '@vitejs', 'rolldown', '@rolldown', '@oxc-project', 'lightningcss(-[a-z0-9-]+)?', '@babel', '@types',
  'postject', 'resedit', 'pe-library', 'csstype', 'react', 'react-dom', 'react-router', 'react-router-dom',
  '@tanstack', 'lucide-react', '\\.bin', '\\.cache', '\\.package-lock\\.json',
];
const ignore = [
  /^\/\.(git|github|claude|vscode)(\/|$)/,
  /^\/(data|release|docs|coverage|dist-ios)(\/|$)/,
  /^\/(Dockerfile|compose\.yml|\.dockerignore|\.gitignore|package-lock\.json|tsconfig[^/]*\.json|vitest\.config\.ts)$/,
  new RegExp(`^/node_modules/(${devOnly.join('|')})(/|$)`),
  /^\/node_modules\/@folio\/(desktop|web|testsite)(\/|$)/, // copied from packages/, or dev only
  /^\/packages\/testsite(\/|$)/, // only started with FOLIO_DEV=1
  /^\/packages\/web\/(?!dist(\/|$))/, // the app serves the built interface only
  /^\/packages\/desktop\/(scripts|node_modules)(\/|$)/,
  /^\/packages\/[^/]+\/node_modules(\/|$)/,
  /\.test\.ts$/,
];
const keep = (src) => {
  const rel = `/${relative(root, src).split(sep).join('/')}`;
  return rel === '/' || !ignore.some((re) => re.test(rel));
};

console.log(`Packaging Folio ${pkg.version} into ${relative(root, out)}`);
try {
  rmSync(out, { recursive: true, force: true });
} catch (e) {
  if (e.code === 'EBUSY' || e.code === 'EPERM') fail(`Could not replace ${relative(root, out)}: close Folio first, then package again.`);
  throw e;
}

// 1. Electron itself, renamed to Folio.
cpSync(electronDist, out, { recursive: true });
rmSync(join(out, 'resources', 'default_app.asar'), { force: true });
const exe = join(out, win ? 'Folio.exe' : 'Folio');
renameSync(join(out, win ? 'electron.exe' : 'electron'), exe);

// 2. The app. dereference turns the npm workspace links (node_modules/@folio/*) into real folders.
// Entry by entry: cpSync refuses to copy a folder into its own subfolder (release/ is inside root).
for (const name of readdirSync(root)) {
  const src = join(root, name);
  if (keep(src)) cpSync(src, join(appDir, name), { recursive: true, dereference: true, filter: keep });
}
writeFileSync(
  join(appDir, 'package.json'),
  `${JSON.stringify({ ...pkg, productName: 'Folio', main: 'packages/desktop/src/main.cjs' }, null, 2)}\n`,
);

// 3. Windows: Folio's icon and version details on the .exe.
if (win) {
  const { NtExecutable, NtExecutableResource, Data, Resource } = await import('resedit');
  const pe = NtExecutable.from(readFileSync(exe));
  const res = NtExecutableResource.from(pe);
  const [group] = Resource.IconGroupEntry.fromEntries(res.entries);
  const icon = Data.IconFile.from(readFileSync(join(root, 'desktop', 'folio.ico')));
  Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map((i) => i.data));
  const [info] = Resource.VersionInfo.fromEntries(res.entries);
  const nums = `${pkg.version}.0`.split('.').slice(0, 4).map(Number);
  info.setFileVersion(...nums);
  info.setProductVersion(...nums);
  const [lang] = info.getAllLanguagesForStringValues();
  info.setStringValues(lang, {
    CompanyName: 'Folio',
    FileDescription: 'Folio',
    ProductName: 'Folio',
    InternalName: 'Folio',
    OriginalFilename: 'Folio.exe',
    FileVersion: pkg.version,
    ProductVersion: pkg.version,
    LegalCopyright: '',
  });
  info.outputToResourceEntries(res.entries);
  res.outputResource(pe);
  writeFileSync(exe, Buffer.from(pe.generate()));
}

console.log(`Done:     ${exe}`);
