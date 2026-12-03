import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';

/** Where Render (and similar hosts) mount uploaded secret files. */
const SECRET_FILES_DIR = '/etc/secrets';

/**
 * A relative path is looked up from the folder the API is started from; when it is not there, in
 * /etc/secrets (a Render "Secret File" of the same name). So ./firebase-key.json works both locally
 * and on Render without the key being baked into the Docker image.
 */
function findKeyFile(v) {
  const local = resolve(v);
  if (existsSync(local) || isAbsolute(v)) return local;
  const secret = resolve(SECRET_FILES_DIR, basename(v));
  return existsSync(secret) ? secret : local;
}

/**
 * Reads a Firebase service-account key given as FIREBASE_SERVICE_ACCOUNT: the JSON itself (one line), base64
 * of it, or a path to the .json file (relative to the folder the API is started from). Throws an Error whose
 * message says what is wrong without repeating the value, which is a secret.
 */
export function parseServiceAccount(value) {
  const v = value.trim();
  let text;
  if (v.startsWith('{')) {
    text = v;
  } else if (/\.json$/i.test(v) || v.includes('/') || v.includes('\\')) {
    const path = findKeyFile(v);
    if (!existsSync(path)) throw new Error(`file not found: ${path} (on Render, add it as a Secret File named ${basename(v)})`);
    text = readFileSync(path, 'utf8');
  } else {
    text = Buffer.from(v, 'base64').toString('utf8');
    if (!text.trim().startsWith('{')) throw new Error('must be the key JSON, base64 of it, or a path to the .json file');
  }
  let account;
  try {
    account = JSON.parse(text);
  } catch {
    throw new Error('is not valid JSON (download the key again: Firebase console → Project settings → Service accounts)');
  }
  const missing = ['project_id', 'client_email', 'private_key', 'token_uri'].filter((k) => !account?.[k]);
  if (missing.length) throw new Error(`is not a service-account key (missing ${missing.join(', ')})`);
  return account;
}
