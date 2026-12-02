import { encodeKey, presignUrl, signedHeaders, uriEncode } from './sigv4.js';

// The only folders that may be linked through the bucket's public domain.
const PUBLIC_KEY = /^(media|masters)\//;

/**
 * Private object storage on Amazon S3 or Cloudflare R2 (STORAGE_PROVIDER=s3 | r2), behind the same
 * interface as the local development store (see providers/index.js). Members upload straight to the
 * bucket with a short-lived signed PUT link and view files through short-lived signed GET links; the
 * bucket itself stays private.
 *
 * Encryption at rest: on S3 every PUT carries x-amz-server-side-encryption (AES256 or aws:kms with
 * the key from the environment), and an upload link only works with that header, so nothing lands
 * unencrypted. R2 encrypts every object with AES-256 itself and takes no header.
 */
export function createS3Storage({ name, endpoint, bucket, region, accessKeyId, secretAccessKey, pathStyle, sse, kmsKeyId, maxReadBytes, publicUrl, fetchImpl = (...a) => fetch(...a) }) {
  const base = new URL(endpoint);
  // Path style: https://endpoint/bucket/key (R2, MinIO). Virtual hosted: https://bucket.endpoint/key (AWS).
  const origin = pathStyle ? base.origin : `${base.protocol}//${bucket}.${base.host}`;
  const objectPath = (key) => {
    if (!key || key.startsWith('/') || key.split('/').includes('..')) throw new Error('Invalid storage key');
    return pathStyle ? `/${uriEncode(bucket)}/${encodeKey(key)}` : `/${encodeKey(key)}`;
  };
  const creds = { region, accessKeyId, secretAccessKey };
  const sseHeaders = sse ? { 'x-amz-server-side-encryption': sse, ...(sse === 'aws:kms' ? { 'x-amz-server-side-encryption-aws-kms-key-id': kmsKeyId } : {}) } : {};

  async function send(method, key, { body, headers = {} } = {}) {
    const path = objectPath(key);
    const h = signedHeaders({ method, origin, path, headers, body, ...creds });
    const res = await fetchImpl(`${origin}${path}`, { method, headers: h, body });
    return res;
  }

  const failure = async (op, key, res) => {
    const text = await res.text().catch(() => '');
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? res.status;
    const err = new Error(`${name} ${op} failed for ${key}: ${code}`);
    err.status = res.status;
    return err;
  };

  return {
    name,

    /** A signed PUT link. The headers returned must be sent as they are (they are part of the signature). */
    async createUploadUrl({ key, mimeType, ttlSeconds = 600 }) {
      const headers = { 'content-type': mimeType, ...sseHeaders };
      const url = presignUrl({ method: 'PUT', origin, path: objectPath(key), headers, expiresIn: ttlSeconds, ...creds });
      return { url, method: 'PUT', headers: { 'Content-Type': mimeType, ...sseHeaders } };
    },

    /** A signed GET link. `contentType` and `fileName` (download as attachment) default to an inline JPEG. */
    createDownloadUrl(key, ttlSeconds = 3600, { contentType, fileName } = {}) {
      const query = {
        'response-content-type': contentType ?? 'image/jpeg',
        'response-cache-control': fileName ? 'private, no-store' : 'private, max-age=3600',
        ...(fileName ? { 'response-content-disposition': `attachment; filename="${String(fileName).replace(/[^\w.-]/g, '_')}"` } : {}),
      };
      // S3 allows signed links of up to 7 days.
      return presignUrl({ method: 'GET', origin, path: objectPath(key), query, expiresIn: Math.min(ttlSeconds, 604_800), ...creds });
    },

    /** A permanent link on the bucket's public domain; a signed link without one, or for any other folder. */
    createPublicUrl(key) {
      objectPath(key); // refuses bad keys
      if (!publicUrl || !PUBLIC_KEY.test(key)) return this.createDownloadUrl(key);
      return `${publicUrl.replace(/\/+$/, '')}/${encodeKey(key)}`;
    },

    async write(key, buffer) {
      // Public links can't override these the way signed links do.
      const type = key.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
      const cache = PUBLIC_KEY.test(key) ? { 'cache-control': 'public, max-age=3600' } : {};
      const res = await send('PUT', key, { body: buffer, headers: { 'content-type': type, ...cache, 'content-length': String(buffer.length), ...sseHeaders } });
      if (!res.ok) throw await failure('write', key, res);
    },

    async read(key) {
      const res = await send('GET', key);
      if (!res.ok) throw await failure('read', key, res);
      // An upload link can't cap the size, so a member could upload something huge; never load it.
      const declared = Number(res.headers.get('content-length'));
      if (declared > maxReadBytes) {
        await res.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`${name} object ${key} is larger than STORAGE_MAX_READ_BYTES`), { code: 'MEDIA_TOO_LARGE' });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxReadBytes) throw Object.assign(new Error(`${name} object ${key} is larger than STORAGE_MAX_READ_BYTES`), { code: 'MEDIA_TOO_LARGE' });
      return buf;
    },

    /**
     * Startup check: can these keys reach the bucket? Returns null when they can, else what is wrong
     * (e.g. the bucket doesn't exist yet), so the log says it before the first upload fails.
     */
    async check() {
      const path = pathStyle ? `/${uriEncode(bucket)}` : '/';
      try {
        const res = await fetchImpl(`${origin}${path}`, { method: 'HEAD', headers: signedHeaders({ method: 'HEAD', origin, path, ...creds }) });
        if (res.ok) return null;
        return {
          404: `bucket "${bucket}" doesn't exist: create it, or fix the bucket name`,
          403: `the access key isn't allowed to use bucket "${bucket}"`,
          401: 'the access key or secret is wrong',
        }[res.status] ?? `the bucket answered HTTP ${res.status}`;
      } catch (err) {
        return `the endpoint can't be reached (${err.message})`;
      }
    },

    /** Removing something already gone is not an error. */
    async remove(key) {
      const res = await send('DELETE', key);
      if (!res.ok && res.status !== 404) throw await failure('remove', key, res);
    },
  };
}
