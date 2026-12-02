/**
 * Local development: runs the API and the job worker together, each restarted by nodemon on change.
 * Without the worker, uploaded photos stay "In review" and push notifications are never sent.
 * It also keeps `adb reverse` in place for USB-connected Android phones (see keepAndroidForward).
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';

const nodemon = createRequire(import.meta.url).resolve('nodemon/bin/nodemon.js');
const children = ['src/server.js', 'src/jobs/worker.js'].map((entry) => spawn(process.execPath, [nodemon, entry], { stdio: 'inherit' }));

// A USB phone reaches this computer's API at http://localhost:<PORT> only through `adb reverse`, which is
// lost whenever the phone is unplugged or reboots or adb restarts; the app then shows a network error at
// login. Re-add it for every connected device. Skipped quietly when adb isn't installed.
const port = process.env.PORT ?? (existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')).PORT : undefined);
if (!port) throw new Error('PORT is not set: add it to backend/.env');
const adb = (args) =>
  new Promise((resolve) => execFile('adb', args, { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout)));
async function keepAndroidForward() {
  const list = await adb(['devices']);
  if (list === null) return false;
  const devices = list
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([id, state]) => id && state === 'device')
    .map(([id]) => id);
  for (const id of devices) {
    const current = await adb(['-s', id, 'reverse', '--list']);
    if (current !== null && !current.includes(`tcp:${port} tcp:${port}`)) {
      if ((await adb(['-s', id, 'reverse', `tcp:${port}`, `tcp:${port}`])) !== null) {
        console.log(`[dev] Android ${id}: forwarded phone localhost:${port} to this computer (adb reverse)`);
      }
    }
  }
  return true;
}
let forwardTimer;
keepAndroidForward().then((hasAdb) => {
  if (hasAdb && !stopping) forwardTimer = setInterval(keepAndroidForward, 5000).unref();
});

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  clearInterval(forwardTimer);
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = code;
}
for (const child of children) child.on('exit', (code) => stop(code ?? 0));
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
