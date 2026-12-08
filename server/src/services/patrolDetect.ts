/**
 * Decoding of a YOLOv8 detection output (COCO, 80 classes) into what a night
 * patrol needs: how sure the model is that a person and an animal are in the
 * photo (GH #165). Pure: the model runs in patrolDetectorWorker.ts.
 */

export const YOLO_SIZE = 640;
const ANCHORS = 8400;            // 80*80 + 40*40 + 20*20
const CLASSES = 80;
/** COCO ids: 0 person; 14 bird .. 23 giraffe are the animals. */
const PERSON = 0;
const isAnimal = (c: number) => c >= 14 && c <= 23;

/** Confidence at or above which the server counts a detection. */
export const YOLO_MIN_CONFIDENCE = 0.4;
const NMS_IOU = 0.45;

export interface YoloResult { person: number; animal: number }   // highest confidence per kind, 0 = none

interface Box { x0: number; y0: number; x1: number; y1: number; score: number }

function iou(a: Box, b: Box): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / ((a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter);
}

/**
 * `out` is the model's [1, 84, 8400] output, channel-major: rows 0..3 the box
 * (cx, cy, w, h), rows 4..83 the class scores. Non-maximum suppression runs per
 * class so a person next to a dog is not merged; the result is the best score
 * of what survives.
 */
export function decodeYolo(out: Float32Array, minConfidence = YOLO_MIN_CONFIDENCE): YoloResult {
  if (out.length !== (4 + CLASSES) * ANCHORS) throw new Error(`unexpected yolo output length ${out.length}`);
  const byClass = new Map<number, Box[]>();
  for (let i = 0; i < ANCHORS; i++) {
    let best = -1, bestScore = minConfidence;
    for (let c = 0; c < CLASSES; c++) {
      if (c !== PERSON && !isAnimal(c)) continue;
      const s = out[(4 + c) * ANCHORS + i];
      if (s >= bestScore) { best = c; bestScore = s; }
    }
    if (best < 0) continue;
    const cx = out[i], cy = out[ANCHORS + i], w = out[2 * ANCHORS + i], h = out[3 * ANCHORS + i];
    const list = byClass.get(best) ?? [];
    list.push({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2, score: bestScore });
    byClass.set(best, list);
  }
  const result: YoloResult = { person: 0, animal: 0 };
  for (const [cls, boxes] of byClass) {
    boxes.sort((a, b) => b.score - a.score);
    const kept: Box[] = [];
    for (const b of boxes) if (kept.every(k => iou(k, b) < NMS_IOU)) kept.push(b);
    const kind = cls === PERSON ? 'person' : 'animal';
    result[kind] = Math.max(result[kind], kept[0].score);
  }
  return result;
}
