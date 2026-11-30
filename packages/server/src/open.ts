/** Open the Folio UI in an app-style browser window (Edge/Chrome --app), else the default browser. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

function detached(cmd: string, args: string[]): boolean {
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false });
    p.on('error', () => undefined);
    p.unref();
    return true;
  } catch {
    return false;
  }
}

export function openApp(url: string): void {
  if (process.platform === 'win32') {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const browsers = pf.flatMap((d) => [join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')]);
    const found = browsers.find((b) => existsSync(b));
    if (found && detached(found, [`--app=${url}`])) return;
    detached('cmd', ['/c', 'start', '', url]);
  } else if (process.platform === 'darwin') {
    detached('open', [url]);
  } else {
    detached('xdg-open', [url]);
  }
}

/** True when a Folio server already answers on this address. */
export async function alreadyRunning(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json())?.ok === true;
  } catch {
    return false;
  }
}
