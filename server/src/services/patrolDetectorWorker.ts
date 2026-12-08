/**
 * Runs yolov8n (models/yolov8n.onnx) off the main thread: onnxruntime-node's
 * run() is a synchronous native call (see terrainClassifierWorker.ts). Protocol
 * with patrolDetector.ts: posts {ready} or {loadError} once, then answers each
 * {id, jpeg} with {id, result} or {id, error}.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type * as Decode from './patrolDetect.js';

// Under tsx (dev) the worker loads the .ts source; a literal specifier would only resolve .js after the build.
const DECODE = import.meta.url.endsWith('.ts') ? './patrolDetect.ts' : './patrolDetect.js';

async function main(): Promise<void> {
  const port = parentPort!;
  const { modelPath } = workerData as { modelPath: string };
  let detect: (jpeg: Uint8Array) => Promise<unknown>;
  try {
    const { decodeYolo, YOLO_SIZE } = await import(DECODE) as typeof Decode;
    const ort = await import('onnxruntime-node');
    const sharp = (await import('sharp')).default;
    const session = await ort.InferenceSession.create(modelPath);
    detect = async (jpeg) => {
      // Letterbox to 640 x 640 (grey padding, as in training), RGB, 0..1, planar.
      const { data } = await sharp(jpeg).resize(YOLO_SIZE, YOLO_SIZE, { fit: 'contain', background: { r: 114, g: 114, b: 114 } })
        .removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const plane = YOLO_SIZE * YOLO_SIZE, input = new Float32Array(3 * plane);
      for (let i = 0; i < plane; i++) {
        input[i] = data[i * 3] / 255; input[plane + i] = data[i * 3 + 1] / 255; input[2 * plane + i] = data[i * 3 + 2] / 255;
      }
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, YOLO_SIZE, YOLO_SIZE]) });
      return decodeYolo(out[session.outputNames[0]].data as Float32Array);
    };
  } catch (err) {
    port.postMessage({ loadError: err instanceof Error ? err.message : String(err) });
    return;
  }
  port.on('message', async ({ id, jpeg }: { id: number; jpeg: Uint8Array }) => {
    try {
      port.postMessage({ id, result: await detect(jpeg) });
    } catch (err) {
      port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
  });
  port.postMessage({ ready: true });
}

void main();
