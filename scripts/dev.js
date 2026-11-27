/**
 * Local development: runs the API and the job worker together, each restarted by nodemon on change.
 * Without the worker, uploaded photos stay "In review" and push notifications are never sent.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const nodemon = createRequire(import.meta.url).resolve('nodemon/bin/nodemon.js');
const children = ['src/server.js', 'src/jobs/worker.js'].map((entry) => spawn(process.execPath, [nodemon, entry], { stdio: 'inherit' }));

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = code;
}
for (const child of children) child.on('exit', (code) => stop(code ?? 0));
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
