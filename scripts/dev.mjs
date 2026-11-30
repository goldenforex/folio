// Development: API server (with the local test site and its sources) + Vite dev server.
import { spawn } from 'node:child_process';

const procs = [
  spawn('node', ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--watch', 'packages/server/src/main.ts'], { stdio: 'inherit', env: { ...process.env, FOLIO_DEV: '1' } }),
  spawn('npm', ['run', 'dev', '-w', '@folio/web'], { stdio: 'inherit' }),
];
const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
procs.forEach((p) => p.on('exit', (code) => { if (code) { stop(); process.exit(code); } }));
