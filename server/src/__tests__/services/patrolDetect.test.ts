// GH #165: server-side person and animal check of patrol photos.
import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { decodeYolo } from '../../services/patrolDetect.js';

const ANCHORS = 8400;
/** A model output with the given detections: [anchor, class, score, cx, cy, w, h]. */
function output(dets: Array<[number, number, number, number, number, number, number]>): Float32Array {
  const out = new Float32Array(84 * ANCHORS);
  for (const [i, cls, score, cx, cy, w, h] of dets) {
    out[i] = cx; out[ANCHORS + i] = cy; out[2 * ANCHORS + i] = w; out[3 * ANCHORS + i] = h;
    out[(4 + cls) * ANCHORS + i] = score;
  }
  return out;
}

describe('decodeYolo', () => {
  it('reports the best score per kind', () => {
    expect(decodeYolo(output([[1, 0, 0.9, 100, 100, 50, 100], [2, 16, 0.6, 400, 400, 60, 40]]))).toEqual({ person: expect.closeTo(0.9, 5), animal: expect.closeTo(0.6, 5) });
  });
  it('sees nothing below the confidence threshold or in other classes', () => {
    // 0.3 person, and a car (class 2) at 0.95
    expect(decodeYolo(output([[1, 0, 0.3, 100, 100, 50, 100], [2, 2, 0.95, 400, 400, 60, 40]]))).toEqual({ person: 0, animal: 0 });
  });
  it('counts the animal classes bird (14) to giraffe (23), not frisbee or backpack', () => {
    for (const cls of [14, 16, 23]) expect(decodeYolo(output([[1, cls, 0.8, 100, 100, 50, 50]])).animal).toBeGreaterThan(0);
    for (const cls of [13, 24, 34]) expect(decodeYolo(output([[1, cls, 0.8, 100, 100, 50, 50]]))).toEqual({ person: 0, animal: 0 });
  });
  it('merges overlapping boxes of one class and keeps the best', () => {
    const r = decodeYolo(output([[1, 0, 0.5, 100, 100, 50, 100], [2, 0, 0.8, 102, 101, 50, 100]]));
    expect(r.person).toBeCloseTo(0.8, 5);
  });
  it('rejects an output of the wrong shape', () => {
    expect(() => decodeYolo(new Float32Array(10))).toThrow(/unexpected yolo output/);
  });
});

// Runs the real model; skipped where the weights are not checked out.
const MODEL = new URL('../../../models/yolov8n.onnx', import.meta.url);
describe.skipIf(!fs.existsSync(MODEL))('the bundled model', () => {
  it('has the 1x84x8400 output the decoder expects', async () => {
    const ort = await import('onnxruntime-node');
    const s = await ort.InferenceSession.create(MODEL.pathname);
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', new Float32Array(3 * 640 * 640), [1, 3, 640, 640]) });
    expect(out[s.outputNames[0]].dims).toEqual([1, 84, 8400]);
    expect(decodeYolo(out[s.outputNames[0]].data as Float32Array)).toEqual({ person: 0, animal: 0 });
  });
});
