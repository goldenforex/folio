// Development: API server (with the local test site and its sources) + Vite dev server.
import { spawn } from 'node:child_process';

const procs = [
  spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--watch', 'packages/server/src/main.ts'], { stdio: 'inherit', env: { ...process.env, FOLIO_DEV: '1' } }),
  npm(['run', 'dev', '-w', '@folio/web']),
];

// On Windows npm is npm.cmd, which spawn() cannot start without a shell. Under `npm run`,
// npm_execpath points at npm's own script, so run that with this Node on every platform.
function npm(args) {
  const npmCli = process.env.npm_execpath;
  return npmCli
    ? spawn(process.execPath, [npmCli, ...args], { stdio: 'inherit' })
    : spawn('npm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
}
const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
procs.forEach((p) => p.on('exit', (code) => { if (code) { stop(); process.exit(code); } }));
