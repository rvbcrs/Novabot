/**
 * Server-side person and animal detection on night-patrol photos (GH #165).
 * The mower only counts ToF points its camera labels, which misses anyone
 * beyond a few metres; yolov8n on the photo sees them. One worker thread holds
 * the model, starts on the first photo and stops after IDLE_MS without one.
 * A photo that cannot be checked (model missing, worker crash, timeout) gives
 * null: the mower's own verdict stands.
 * Model: models/yolov8n.onnx, exported from the official Ultralytics yolov8n.pt
 * (AGPL-3.0, https://github.com/ultralytics/ultralytics).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { YoloResult } from './patrolDetect.js';

const IDLE_MS = 5 * 60_000;
const TIMEOUT_MS = 30_000;
/** Photos waiting for the worker; a patrol makes one every few minutes, so a longer queue means it is stuck. */
const MAX_QUEUE = 8;

const OWN_SOURCE_IS_TS = import.meta.url.endsWith('.ts');
const MODEL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../models/yolov8n.onnx');
const WORKER_URL = new URL(`./patrolDetectorWorker.${OWN_SOURCE_IS_TS ? 'ts' : 'js'}`, import.meta.url);

type Pending = { resolve: (r: YoloResult | null) => void; timer: ReturnType<typeof setTimeout> };

let worker: Worker | null = null;
let ready: Promise<boolean> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
let override: ((jpeg: Buffer) => Promise<YoloResult | null>) | null = null;

function stopWorker(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const w = worker;
  worker = null; ready = null;
  for (const p of pending.values()) { clearTimeout(p.timer); p.resolve(null); }
  pending.clear();
  if (w) void w.terminate();
}

function start(): Promise<boolean> {
  if (ready) return ready;
  let w: Worker;
  try {
    w = new Worker(WORKER_URL, {
      execArgv: OWN_SOURCE_IS_TS ? ['--import', 'tsx'] : undefined,
      workerData: { modelPath: MODEL_PATH },
    });
  } catch (err) {
    console.warn('[PatrolDetector] worker did not start:', err instanceof Error ? err.message : err);
    return Promise.resolve(false);
  }
  worker = w;
  ready = new Promise<boolean>((resolve) => {
    w.on('message', (m: { ready?: boolean; loadError?: string; id?: number; result?: YoloResult; error?: string }) => {
      if (m.ready) { resolve(true); return; }
      if (m.loadError) { console.warn('[PatrolDetector] model not loaded:', m.loadError); resolve(false); stopWorker(); return; }
      const p = m.id != null ? pending.get(m.id) : undefined;
      if (!p || m.id == null) return;
      pending.delete(m.id); clearTimeout(p.timer);
      if (m.error) console.warn('[PatrolDetector] photo not checked:', m.error);
      p.resolve(m.result ?? null);
    });
    w.on('error', (err) => { console.warn('[PatrolDetector] worker failed:', err.message); resolve(false); if (worker === w) stopWorker(); });
    w.on('exit', () => { resolve(false); if (worker === w) stopWorker(); });
  });
  return ready;
}

/** What the model sees in a patrol photo, or null when it cannot be checked. */
export async function detectInPhoto(jpeg: Buffer): Promise<YoloResult | null> {
  if (override) return override(jpeg);
  if (pending.size >= MAX_QUEUE) { console.warn('[PatrolDetector] queue full, photo not checked'); return null; }
  if (!(await start()) || !worker) return null;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(stopWorker, IDLE_MS);
  idleTimer.unref();
  const id = nextId++;
  return new Promise<YoloResult | null>((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); console.warn('[PatrolDetector] photo timed out'); resolve(null); }, TIMEOUT_MS);
    timer.unref();
    pending.set(id, { resolve, timer });
    worker!.postMessage({ id, jpeg });
  });
}

/** Tests only: a stand-in for the model (`null` restores it). */
export function _setDetectorForTest(fn: ((jpeg: Buffer) => Promise<YoloResult | null>) | null): void {
  override = fn;
  stopWorker();
}
