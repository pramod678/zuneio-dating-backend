import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createS3Storage } from '../src/providers/storage/s3Storage.js';
import { presignUrl, signedHeaders } from '../src/providers/storage/sigv4.js';

const AWS_EXAMPLE = { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z') };

function fakeBucket() {
  const calls = [];
  const objects = new Map();
  const fetchImpl = async (url, { method, headers, body }) => {
    calls.push({ url, method, headers });
    const key = new URL(url).pathname;
    if (method === 'PUT') {
      objects.set(key, Buffer.from(body));
      return new Response(null, { status: 200 });
    }
    if (method === 'DELETE') {
      if (!objects.delete(key)) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      return new Response(null, { status: 204 });
    }
    const obj = objects.get(key);
    return obj ? new Response(obj, { status: 200, headers: { 'content-length': String(obj.length) } }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  };
  return { calls, objects, fetchImpl };
}

const s3 = (over = {}) =>
  createS3Storage({
    name: 's3',
    endpoint: 'https://s3.ap-south-1.amazonaws.com',
    bucket: 'zuneio-media',
    region: 'ap-south-1',
    accessKeyId: 'AKIAEXAMPLEEXAMPLE00',
    secretAccessKey: 'example-secret-example-secret-0000',
    pathStyle: false,
    sse: 'aws:kms',
    kmsKeyId: 'arn:aws:kms:ap-south-1:111122223333:key/example',
    maxReadBytes: 1000,
    ...over,
  });

/** Loads config/env.js in a child process with [env]; returns its exit status and error output. */
function loadEnv(overrides) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(S3_|R2_|RAZORPAY_|STORAGE_PROVIDER)/.test(k)));
  const r = spawnSync(process.execPath, ['-e', "import('./src/config/env.js').then(() => console.log('loaded'))"], { env: { ...base, ...overrides }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

describe('S3 / R2 storage (STORAGE_PROVIDER=s3 | r2)', () => {
  it('signs exactly as AWS documents (SigV4 test vectors)', () => {
    const url = presignUrl({ method: 'GET', origin: 'https://examplebucket.s3.amazonaws.com', path: '/test.txt', expiresIn: 86400, ...AWS_EXAMPLE });
    assert.ok(url.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), url);
    const h = signedHeaders({ method: 'GET', origin: 'https://examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, ...AWS_EXAMPLE });
    assert.ok(h.authorization.endsWith('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'), h.authorization);
  });

  it('upload links on S3 only work with encryption at rest', async () => {
    const up = await s3().createUploadUrl({ key: 'quarantine/1/a b.jpg', mimeType: 'image/jpeg', maxBytes: 500 });
    const u = new URL(up.url);
    assert.equal(up.method, 'PUT');
    assert.equal(u.host, 'zuneio-media.s3.ap-south-1.amazonaws.com');
    assert.equal(u.pathname, '/quarantine/1/a%20b.jpg');
    assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host;x-amz-server-side-encryption;x-amz-server-side-encryption-aws-kms-key-id');
    assert.equal(up.headers['x-amz-server-side-encryption'], 'aws:kms');
    assert.equal(up.headers['Content-Type'], 'image/jpeg');
  });

  it('download links are private, short-lived and say how to show the file', () => {
    const url = new URL(s3().createDownloadUrl('exports/1/data.json', 900, { contentType: 'application/json', fileName: 'zuneio data.json' }));
    assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
    assert.equal(url.searchParams.get('response-content-type'), 'application/json');
    assert.equal(url.searchParams.get('response-content-disposition'), 'attachment; filename="zuneio_data.json"');
    assert.equal(new URL(s3().createDownloadUrl('a.jpg', 30 * 86400)).searchParams.get('X-Amz-Expires'), '604800', 'capped at S3’s 7 days');
  });

  it('writes encrypted, reads back, refuses oversized files and bad keys, and ignores missing deletes', async () => {
    const b = fakeBucket();
    const store = s3({ fetchImpl: b.fetchImpl });
    await store.write('public/1/x.jpg', Buffer.from('hello'));
    const put = b.calls.at(-1);
    assert.equal(put.headers['x-amz-server-side-encryption'], 'aws:kms');
    assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEEXAMPLE00\/\d{8}\/ap-south-1\/s3\/aws4_request, SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-server-side-encryption;x-amz-server-side-encryption-aws-kms-key-id, Signature=[0-9a-f]{64}$/);
    assert.equal((await store.read('public/1/x.jpg')).toString(), 'hello');

    await store.write('quarantine/big', Buffer.alloc(2000));
    await assert.rejects(store.read('quarantine/big'), { code: 'MEDIA_TOO_LARGE' });
    await assert.rejects(store.read('missing'), /NoSuchKey/);
    await store.remove('public/1/x.jpg');
    await store.remove('public/1/x.jpg');
    assert.throws(() => store.createDownloadUrl('../other-bucket/x'), /Invalid storage key/);
  });

  it('R2 uses path-style links on the account endpoint and sends no encryption header', async () => {
    const b = fakeBucket();
    const r2 = createS3Storage({
      name: 'r2',
      endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      bucket: 'zuneio',
      region: 'auto',
      accessKeyId: 'r2-access-key-000000',
      secretAccessKey: 'r2-secret-key-0000000000',
      pathStyle: true,
      sse: null,
      maxReadBytes: 1000,
      fetchImpl: b.fetchImpl,
    });
    const up = await r2.createUploadUrl({ key: 'quarantine/2/v.m4a', mimeType: 'audio/mp4' });
    const u = new URL(up.url);
    assert.equal(u.pathname, '/zuneio/quarantine/2/v.m4a');
    assert.match(u.searchParams.get('X-Amz-Credential'), /\/auto\/s3\/aws4_request$/);
    assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host');
    await r2.write('k', Buffer.from('x'));
    assert.equal(b.calls.at(-1).headers['x-amz-server-side-encryption'], undefined);
  });

  it('the API won’t start without what the chosen provider needs', () => {
    let r = loadEnv({ STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' });
    assert.equal(r.status, 1);
    for (const k of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']) assert.match(r.err, new RegExp(`${k}: required when STORAGE_PROVIDER=r2`));

    r = loadEnv({ STORAGE_PROVIDER: 's3', S3_AWS_REGION: 'ap-south-1', S3_AWS_ACCESS_KEY: 'AKIAEXAMPLEEXAMPLE00', S3_AWS_ACCESS_SECRET_KEY: 'example-secret-0000000', S3_BUCKET_NAME: 'zuneio-media' });
    assert.equal(r.status, 1);
    assert.match(r.err, /S3_SERVER_SIDE_ENCRYPTION: required when STORAGE_PROVIDER=s3/);
    r = loadEnv({ STORAGE_PROVIDER: 's3', S3_AWS_REGION: 'ap-south-1', S3_AWS_ACCESS_KEY: 'AKIAEXAMPLEEXAMPLE00', S3_AWS_ACCESS_SECRET_KEY: 'example-secret-0000000', S3_BUCKET_NAME: 'zuneio-media', S3_SERVER_SIDE_ENCRYPTION: 'aws:kms' });
    assert.match(r.err, /S3_KMS_KEY_ID: required when S3_SERVER_SIDE_ENCRYPTION=aws:kms/);
    r = loadEnv({ STORAGE_PROVIDER: 's3', S3_AWS_REGION: 'ap-south-1', S3_AWS_ACCESS_KEY: 'AKIAEXAMPLEEXAMPLE00', S3_AWS_ACCESS_SECRET_KEY: 'example-secret-0000000', S3_BUCKET_NAME: 'zuneio-media', S3_SERVER_SIDE_ENCRYPTION: 'AES256' });
    assert.equal(r.status, 0, r.err);

    r = loadEnv({ RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_abc123' });
    assert.equal(r.status, 1);
    assert.match(r.err, /RAZORPAY_KEY_SECRET: required when RAZORPAY_ENABLED=true/);
    assert.match(r.err, /RAZORPAY_WEBHOOK_SECRET: required when RAZORPAY_ENABLED=true/);
    r = loadEnv({ NODE_ENV: 'production', RAZORPAY_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_abc123', RAZORPAY_KEY_SECRET: 'x'.repeat(20), RAZORPAY_WEBHOOK_SECRET: 'y'.repeat(20) });
    assert.match(r.err, /RAZORPAY_KEY_ID: must be a live key/);
  });
});
