import crypto from 'node:crypto';

/**
 * AWS Signature Version 4 for S3 and S3-compatible services (Cloudflare R2), without the AWS SDK.
 * Signing is synchronous, so signed download links can be made wherever a URL is built.
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html
 */

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as S3 expects it (also encodes !'()*). */
export const uriEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Object key → canonical path: each segment encoded, slashes kept. */
export const encodeKey = (key) => key.split('/').map(uriEncode).join('/');

const amzDate = (d) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(secretAccessKey, date, region) {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), 's3'), 'aws4_request');
}

const canonicalQuery = (query) =>
  Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(String(query[k]))}`)
    .join('&');

function canonical({ method, path, query, headers, payloadHash }) {
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = names.map((h) => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = names.join(';');
  return { request: [method, path, canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join('\n'), signedHeaders };
}

/**
 * A presigned URL (query-string authentication). [headers] are headers the client must send exactly
 * (they are signed); `host` is added. Returns the full https URL.
 */
export function presignUrl({ method, origin, path, query = {}, headers = {}, region, accessKeyId, secretAccessKey, expiresIn, now = new Date() }) {
  const host = new URL(origin).host;
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const allHeaders = { host, ...headers };
  const signedNames = Object.keys(allHeaders).map((h) => h.toLowerCase()).sort().join(';');
  const q = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': date,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': signedNames,
  };
  const { request } = canonical({ method, path, query: q, headers: allHeaders, payloadHash: 'UNSIGNED-PAYLOAD' });
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(request)].join('\n');
  const signature = hmac(signingKey(secretAccessKey, day, region), toSign).toString('hex');
  return `${origin}${path}?${canonicalQuery(q)}&X-Amz-Signature=${signature}`;
}

/** Headers for a request the server sends itself (Authorization header), with the body hashed. */
export function signedHeaders({ method, origin, path, query = {}, headers = {}, body, region, accessKeyId, secretAccessKey, now = new Date() }) {
  const host = new URL(origin).host;
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const payloadHash = sha256(body ?? '');
  const all = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': date };
  const { request, signedHeaders: names } = canonical({ method, path, query, headers: all, payloadHash });
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(request)].join('\n');
  const signature = hmac(signingKey(secretAccessKey, day, region), toSign).toString('hex');
  // fetch sets Host itself.
  const rest = Object.fromEntries(Object.entries(all).filter(([k]) => k !== 'host'));
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}` };
}
