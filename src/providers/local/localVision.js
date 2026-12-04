import { createRequire } from 'node:module';
import path from 'node:path';
import sharp from 'sharp';
import { load } from 'nsfwjs';

/**
 * Self-hosted image analysis shared by MODERATION_PROVIDER=local and VERIFICATION_PROVIDER=local.
 * Open-source models run inside this process on TensorFlow.js (WebAssembly backend): no external API,
 * no key, no per-image cost. Models ship inside the npm packages, so nothing is downloaded at runtime.
 *
 * - Faces: face-api SSD MobileNet v1 (detection), 68-point landmarks (alignment) and the ResNet-34
 *   face recognition model (a 128-number descriptor per face; same person ≈ distance under 0.5).
 * - Content: NSFWJS MobileNetV2 scores Neutral, Drawing, Sexy, Porn and Hentai (they sum to 1).
 *
 * Calls run one at a time: the backend is single-threaded and this bounds memory on the API process.
 */
const require = createRequire(import.meta.url);
const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
const tf = faceapi.tf;

const NSFW_SIZE = 224;
const FACE_MAX_SIDE = 640; // detection runs on a downscaled copy: faster, same result for a portrait
const FACE_MIN_CONFIDENCE = 0.5;

let ready = null;
let queue = Promise.resolve();

function init() {
  ready ??= (async () => {
    await tf.setBackend('wasm');
    await tf.ready();
    tf.enableProdMode();
    const modelDir = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
    await faceapi.nets.ssdMobilenetv1.loadFromDisk(modelDir);
    await faceapi.nets.faceLandmark68Net.loadFromDisk(modelDir);
    await faceapi.nets.faceRecognitionNet.loadFromDisk(modelDir);
    return { nsfw: await load('MobileNetV2Mid') };
  })().catch((err) => {
    ready = null; // let the next call retry the load
    throw err;
  });
  return ready;
}

/** Runs `fn` after every earlier call has finished. */
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

const toTensor = ({ data, info }) => tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3], 'int32');
const round = (n) => Math.round(n * 1000) / 1000;

async function withTensor(img, fn) {
  const t = toTensor(img);
  try {
    return await fn(t);
  } finally {
    t.dispose();
  }
}

const faceImage = (buffer) =>
  sharp(buffer).rotate().resize(FACE_MAX_SIDE, FACE_MAX_SIDE, { fit: 'inside', withoutEnlargement: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true });

/**
 * Faces in the image, largest first: { score, height (share of the image height), descriptor?, yaw? }.
 * `descriptors` adds the 128-number recognition descriptor and `yaw`: where the nose tip sits between
 * the outer eye corners, from -1 (turned fully to one side) through 0 (facing the camera) to 1.
 */
async function faces(buffer, { descriptors = false } = {}) {
  await init();
  const img = await faceImage(buffer);
  const found = await withTensor(img, (t) => {
    const q = faceapi.detectAllFaces(t, new faceapi.SsdMobilenetv1Options({ minConfidence: FACE_MIN_CONFIDENCE }));
    return descriptors ? q.withFaceLandmarks().withFaceDescriptors() : q;
  });
  return found
    .map((f) => {
      const d = f.detection ?? f;
      return { score: d.score, height: d.box.height / img.info.height, descriptor: f.descriptor ?? null, yaw: f.landmarks ? yawOf(f.landmarks.positions) : null };
    })
    .sort((a, b) => b.height - a.height);
}

/** Head turn from 68-point landmarks: nose tip (30) between the outer eye corners (36, 45). */
function yawOf(points) {
  const left = points[36].x;
  const right = points[45].x;
  if (right - left < 1) return null;
  return round(((points[30].x - left) / (right - left) - 0.5) * 2);
}

async function contentScores(buffer) {
  const { nsfw } = await init();
  const img = await sharp(buffer).resize(NSFW_SIZE, NSFW_SIZE, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const predictions = await withTensor(img, (t) => nsfw.classify(t, 5));
  return Object.fromEntries(predictions.map((p) => [p.className, round(p.probability)]));
}

/** Face template <-> text: the 128 float32 values as base64 (684 characters). */
export const encodeTemplate = (descriptor) => Buffer.from(Float32Array.from(descriptor).buffer).toString('base64');
export function decodeTemplate(text) {
  const b = Buffer.from(text, 'base64');
  return b.length === 512 ? new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)) : null;
}

export const localVision = {
  /** Content scores and, unless skipped, the faces found: { scores, faces: { count, largest, score } }. */
  analyse: (buffer, { faces: withFaces = true } = {}) =>
    serial(async () => {
      const scores = await contentScores(buffer);
      if (!withFaces) return { scores, faces: null };
      const f = await faces(buffer);
      return { scores, faces: { count: f.length, largest: round(f[0]?.height ?? 0), score: round(f.reduce((m, x) => Math.max(m, x.score), 0)) } };
    }),

  /** Faces with recognition descriptors, largest first. */
  faceDescriptors: (buffer) => serial(() => faces(buffer, { descriptors: true })),

  distance: (a, b) => faceapi.euclideanDistance(a, b),
};
