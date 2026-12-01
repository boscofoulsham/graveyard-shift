// Optional desktop notification (--notify). Uses what the OS already has:
// osascript on macOS, notify-send on Linux. Anything else, or any failure, is
// silently skipped.

import { spawn, spawnSync } from 'node:child_process';

function has(cmd) {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
  return r.status === 0;
}

export function notify(title, body) {
  try {
    let cmd;
    let args;
    if (process.platform === 'darwin' && has('osascript')) {
      const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      cmd = 'osascript';
      args = ['-e', `display notification ${q(body)} with title ${q(title)}`];
    } else if (process.platform === 'linux' && has('notify-send')) {
      cmd = 'notify-send';
      args = [title, body];
    } else {
      return false;
    }
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
