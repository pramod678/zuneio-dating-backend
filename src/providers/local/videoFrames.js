import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../../config/env.js';

const run = promisify(execFile);
const FRAMES = 5;

export const canReadVideo = () => Boolean(env.FFMPEG_PATH);

/** A few evenly spaced pictures (JPEG) from an MP4, taken by ffmpeg (FFMPEG_PATH) on this server. Throws when it can't. */
export async function videoFrames(buffer, durationMs) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zuneio-video-'));
  try {
    const input = path.join(dir, 'in.mp4');
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const every = Math.max(durationMs / FRAMES, 40) / 1000;
    // The format is fixed and only files may be read: an upload can't make ffmpeg open anything else.
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file', '-f', 'mov', '-i', input, '-an', '-vf', `fps=${(1 / every).toFixed(4)},scale=512:-2`, '-frames:v', String(FRAMES), path.join(dir, 'frame-%d.jpg')];
    await run(env.FFMPEG_PATH, args, { timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    const names = (await fs.readdir(dir)).filter((n) => /^frame-\d+\.jpg$/.test(n)).sort();
    if (!names.length) throw new Error('no pictures came out of the video');
    return await Promise.all(names.map((n) => fs.readFile(path.join(dir, n))));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
