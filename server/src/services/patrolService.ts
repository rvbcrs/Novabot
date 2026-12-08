// server/src/services/patrolService.ts
/**
 * Night patrol (OpenNova): settings, start/stop, and what the server does with
 * the mower's patrol_status stream and checkpoint reports.
 * Design: docs/superpowers/specs/2026-10-14-night-patrol-design.md
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { publishExtendedCommand } from '../mqtt/extendedCommands.js';
import { publishToTopic, publishToDevice, getNextCmdNum } from '../mqtt/mapSync.js';
import { isDeviceOnline } from '../mqtt/broker.js';
import { deviceCache } from '../mqtt/sensorData.js';
import { deviceSettingsRepo } from '../db/repositories/deviceSettings.js';
import { mapRepo } from '../db/repositories/maps.js';
import { patrolRunsRepo } from '../db/repositories/patrolRuns.js';
import { scheduleRepo } from '../db/repositories/schedules.js';
import { isOpenNovaMower } from './mowerFileCapability.js';
import { isMowerBusy, goHome } from './mowingService.js';
import { ZONE_DRIVE_PHASES } from './edgeCutGuard.js';
import { isMowerMapOperationBusy } from './mowerMapOperation.js';
import { isFrameUnvalidated } from './frameValidation.js';
import { getPolygonAnchor } from './anchor.js';
import { customBuildNumber } from './firmwareAdvisory.js';
import { mowerSwVersion } from './mowingArea.js';
import { freshPositionState } from './positionTelemetry.js';
import { buildPatrolZones } from './patrolRoute.js';
import type { YoloResult } from './patrolDetect.js';
import {
  isOlderPatrolRun, isAfterPatrolEnd, markPatrolDocking, PATROL_END_PHASES, PATROL_RUN_TTL_MS, EXT_COMMANDS_KEY,
  _resetPatrolDocking,
} from './patrolRuns.js';
import { dispatchPatrolDetectionEvent, dispatchPatrolFailedEvent } from '../notifications/eventDetector.js';
import { M, renderMsg, type Msg } from './serverText.js';

/** device_settings keys, written through POST /sensor-override/:sn. */
export const PATROL_KEYS = {
  zones: 'patrol_zones',            // JSON array of 'mapN'; empty = the dock's zone
  spacing: 'patrol_spacing_m',
  dwell: 'patrol_dwell_s',
  headlight: 'patrol_headlight',
  minPoints: 'patrol_min_points',
  photoTopic: 'patrol_photo_topic',
  alertRepeat: 'patrol_alert_repeat',
} as const;

export type PatrolPhotoTopic = 'front' | 'front_hd' | 'tof_gray';
/** round: every round that sees something pushes. night: a kind at a checkpoint pushes once a night. */
export type PatrolAlertRepeat = 'round' | 'night';

export interface PatrolSettings {
  zones: string[];
  spacingM: number;
  dwellS: number;
  headlight: number;
  minPoints: number;
  photoTopic: PatrolPhotoTopic;
  alertRepeat: PatrolAlertRepeat;
}

function clamp(raw: string | undefined, min: number, max: number, dflt: number): number {
  const n = Number(raw);
  return raw != null && raw !== '' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
}

export function readPatrolSettings(sn: string): PatrolSettings {
  const s = new Map(deviceSettingsRepo.findBySn(sn).map(r => [r.key, r.value] as const));
  let zones: string[] = [];
  try {
    const parsed: unknown = JSON.parse(s.get(PATROL_KEYS.zones) ?? '[]');
    if (Array.isArray(parsed)) zones = parsed.filter((z): z is string => typeof z === 'string' && /^map\d+$/.test(z));
  } catch { /* unreadable: no explicit choice */ }
  const topic = s.get(PATROL_KEYS.photoTopic);
  return {
    zones,
    spacingM: clamp(s.get(PATROL_KEYS.spacing), 3, 30, 10),
    dwellS: clamp(s.get(PATROL_KEYS.dwell), 3, 20, 6),
    headlight: Math.round(clamp(s.get(PATROL_KEYS.headlight), 0, 100, 100)),
    // Default from the Phase-0 night test (spec, "Phase 0 result").
    minPoints: Math.round(clamp(s.get(PATROL_KEYS.minPoints), 5, 2000, 40)),
    photoTopic: topic === 'front_hd' || topic === 'tof_gray' ? topic : 'front',
    alertRepeat: s.get(PATROL_KEYS.alertRepeat) === 'night' ? 'night' : 'round',
  };
}

/** First custom build whose extended_commands.py knows `patrol`. */
export const PATROL_MIN_BUILD = 50;
export const PATROL_MIN_BATTERY = 50;

/**
 * True when the mower announced `name` among the commands of its
 * extended_commands.py (ext_hello, which the broker caches as ext_commands).
 * False for a mower that announced nothing: an older extended_commands.py, or
 * one that has not connected since the cache was cleared. The caller then
 * falls back to the build number.
 */
export function mowerSupportsExtended(sn: string, name: string): boolean {
  const raw = deviceCache.get(sn)?.get(EXT_COMMANDS_KEY);
  if (!raw) return false;
  try {
    const commands: unknown = JSON.parse(raw);
    return Array.isArray(commands) && commands.includes(name);
  } catch {
    return false;   // unreadable: no announcement
  }
}

export interface PatrolResult { ok: boolean; run?: string; error?: string; errorMsg?: Msg }

function refuse(msg: Msg): PatrolResult {
  return { ok: false, error: renderMsg('en', msg), errorMsg: msg };
}

// Mowers that left the dock for the current patrol (PHASE patrolling seen).
const outOnPatrol = new Set<string>();

/**
 * After an `error` the firmware cleans up asynchronously and cancels every
 * nav2 goal. A go_to_charge sent in the same breath could be one of the goals
 * it cancels, so the docking after an error waits this long.
 */
export const PATROL_HOME_DELAY_MS = 5000;
// The dockings that are waiting out PATROL_HOME_DELAY_MS, per mower.
const pendingHome = new Map<string, ReturnType<typeof setTimeout>>();

function cancelPendingHome(sn: string): void {
  clearTimeout(pendingHome.get(sn));
  pendingHome.delete(sn);
}

/**
 * goHome after a patrol. Its drive home reports Work:MOVING, which is no mow
 * (patrolDockingUnderWay), and for the next 15 minutes a recharge that fails
 * while the mower is not charging is one dock_failed that says so, recorded on
 * the run (patrolDockingFailed, in the event detector).
 */
function sendHome(sn: string): void {
  markPatrolDocking(sn);
  goHome(sn);
}

function goHomeAfterDelay(sn: string): void {
  cancelPendingHome(sn);   // a repeated error docks once, not twice
  pendingHome.set(sn, setTimeout(() => {
    pendingHome.delete(sn);
    sendHome(sn);
  }, PATROL_HOME_DELAY_MS));
}

/** How long a patrol run accepts checkpoint uploads after its start (patrolRuns.ts). */
export { PATROL_RUN_TTL_MS };
// The run and token startPatrol issued per mower, the only uploads the server
// takes, are in patrol_runs (services/patrolRuns.ts): a server restart in the
// middle of a patrol keeps taking that run's uploads.

/**
 * `scheduleId`: the patrol schedule that starts it, so a refusal by the mower
 * (onPatrolRefused) shows on that schedule.
 */
export function startPatrol(sn: string, now = Date.now(), scheduleId: string | null = null): PatrolResult {
  if (!isDeviceOnline(sn)) return refuse(M`maaier offline`);
  if (!isOpenNovaMower(sn, deviceCache.get(sn))) return refuse(M`vereist OpenNova custom firmware`);
  // A mower that announces `patrol` has it, whatever its build says: its
  // extended_commands.py may have been updated by hand. The build number is the
  // fallback for a mower that announces nothing.
  if (!mowerSupportsExtended(sn, 'patrol')) {
    const build = customBuildNumber(mowerSwVersion(sn, deviceCache.get(sn)?.get('sw_version')));
    if (build == null || build < PATROL_MIN_BUILD) {
      return refuse(M`patrouille vereist custom firmware ${PATROL_MIN_BUILD} of nieuwer`);
    }
  }
  if (isMowerBusy(sn)) return refuse(M`de maaier is bezig; stop de taak eerst`);
  // An edge cut is an NTCP goal outside robot_decision, which isMowerBusy does
  // not see: the patrol would drive beside it.
  if (deviceCache.get(sn)?.get('edge_active') === '1') return refuse(M`de maaier is aan het randmaaien; stop dat eerst`);
  // A zone drive (mow_zone_drive.py) is outside robot_decision too, and a patrol
  // start kills a live one on the mower (kill_stale_mow_drives): that mow would
  // end silently.
  if (ZONE_DRIVE_PHASES.has(deviceCache.get(sn)?.get('mow_zone_phase') ?? '')) return refuse(M`er loopt een zonerit; stop die eerst`);
  if (isMowerMapOperationBusy(sn)) return refuse(M`er loopt een kaartbewerking; probeer het straks opnieuw`);
  // publishExtendedCommand would drop it silently in an unvalidated frame.
  if (isFrameUnvalidated(sn)) return refuse(M`het kaartframe is niet gevalideerd; her-anker eerst`);
  const battery = parseInt(deviceCache.get(sn)?.get('battery_power') ?? '', 10);
  if (Number.isFinite(battery) && battery < PATROL_MIN_BATTERY) {
    return refuse(M`accu te leeg voor een patrouille (${battery}%, minimaal ${PATROL_MIN_BATTERY}%)`);
  }
  const s = readPatrolSettings(sn);
  const zones = buildPatrolZones(mapRepo.findWorkMaps(sn), s.zones, s.spacingM, getPolygonAnchor(sn), undefined,
    mapRepo.findAllByMowerSnAndType(sn, 'obstacle'));
  if (!zones.length) return refuse(M`geen controlepunten: kies zones in de patrouille-instellingen`);
  const run = String(now);
  // The patrol that is about to start owns the mower: a docking still waiting
  // for the last one's error must not drive it home in the middle of this one,
  // and a last patrol whose end was lost (reboot, MQTT drop) must not make an
  // early error of this one count as "left the dock".
  cancelPendingHome(sn);
  outOnPatrol.delete(sn);
  const token = randomBytes(16).toString('hex');
  patrolRunsRepo.start({ mower_sn: sn, run, token, started_at: now, schedule_id: scheduleId });
  patrolRunsRepo.setPlan(sn, run, JSON.stringify(zones));   // the patrol report draws it (services/patrolPlan.ts)
  publishExtendedCommand(sn, { patrol: { run, token, zones, dwell_s: s.dwellS, photo_topic: s.photoTopic } });
  console.log(`[Patrol] start ${sn} run=${run} ${zones.map(z => `${z.zone}:${z.points.length}`).join(',')}`);
  return { ok: true, run };
}

/** True when (run, token) is the patrol this server started for sn, within PATROL_RUN_TTL_MS. */
export function isActivePatrolRun(sn: string, run: string, token: string, now = Date.now()): boolean {
  const a = patrolRunsRepo.get(sn);
  if (!a || a.run !== run || now - a.started_at > PATROL_RUN_TTL_MS) return false;
  const want = Buffer.from(a.token), got = Buffer.from(token);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function stopPatrol(sn: string): void {
  // A stop leaves the mower where it is, also when it was about to dock after an error.
  cancelPendingHome(sn);
  // stop_navigation ends the firmware's departure task while the patrol is
  // still localizing; stop_mow_zone kills the drive.
  publishToDevice(sn, { stop_navigation: { cmd_num: getNextCmdNum(sn) } });
  publishExtendedCommand(sn, { stop_mow_zone: {} });
}

/**
 * False when this end of `run` was handled before: the mower re-sends its last
 * status after every MQTT reconnect, also after a server restart. An end of a
 * run the database has no row for (restored or reset) is recorded as the
 * mower's last run, so its re-sends are recognised too.
 */
function firstEndOfRun(sn: string, run: string, phase: string): boolean {
  const last = patrolRunsRepo.get(sn);
  if (last && last.run === run) return patrolRunsRepo.markEnded(sn, run, phase);
  // Never over a live run (a run id this server did not issue now, a clock that went back).
  if (/^\d{1,20}$/.test(run)) patrolRunsRepo.recordEnded(sn, run, phase, Number(run), Date.now() - PATROL_RUN_TTL_MS);
  return true;
}

/**
 * The mower's patrol_status stream (broker.ts). On `patrolling` the headlight
 * goes on. On every end it goes off FIRST, so the dock marker always sees the
 * stock light (CLAUDE.md, dock LED = stock). Then the mower is docked (goHome),
 * except after a stop, which leaves it where it is. It is docked when it left
 * the dock for this patrol (`patrolling` was seen) or when fresh telemetry says
 * it is off the dock: a departure that fails can leave it in front of the dock
 * without `patrolling` ever being reported. After `done` that happens at once,
 * after `error` it waits PATROL_HOME_DELAY_MS. A patrol that was refused before
 * anything moved never docks the mower: it is wherever its own task put it.
 * A report of a run older than the current patrol is ignored (a newer patrol
 * took that one over), and so are an end of a run that was handled before and
 * a phase on the way that arrives after its run's end.
 */
export function onPatrolStatus(sn: string, phase: string, error?: string, run?: string): void {
  if (isOlderPatrolRun(sn, run)) {
    console.log(`[Patrol] ${sn} ${phase} of run ${run} ignored: a newer patrol took that run over`);
    return;
  }
  if (isAfterPatrolEnd(sn, phase, run)) {
    console.log(`[Patrol] ${sn} ${phase} of run ${run} ignored: that run has ended`);
    return;
  }
  const led = (level: number) => publishToTopic(`novabot/cmd/${sn}`, { led_set: level });
  if (phase === 'patrolling') {
    cancelPendingHome(sn);   // a patrol that is out owns the mower
    outOnPatrol.add(sn);
    const level = readPatrolSettings(sn).headlight;
    if (level > 0) led(level);
    return;
  }
  if (!PATROL_END_PHASES.has(phase)) return;
  if (run && !firstEndOfRun(sn, run, phase)) {
    console.log(`[Patrol] ${sn} ${phase} of run ${run} again (re-sent after a reconnect): handled before`);
    return;
  }
  if (run && error) patrolRunsRepo.setEndError(sn, run, error);   // the patrol report says how the run ended
  led(0);
  const wasOut = outOnPatrol.delete(sn);
  const dock = freshPositionState(sn);
  const offDock = dock.dockKnown && !dock.docked;
  // Refused before anything moved: the mower is wherever its own task put it.
  const refusedBeforeMotion = phase === 'error' && (error === 'busy_mowing' || error === 'no_dock_zone');
  const goesHome = phase !== 'stopped' && !refusedBeforeMotion && (wasOut || offDock);
  console.log(`[Patrol] ${sn} ${phase}${error ? ` (${error})` : ''}, ${goesHome ? 'sending it home' : 'leaving it'}`);
  if (goesHome) {
    if (phase === 'error') goHomeAfterDelay(sn);
    else sendHome(sn);
  }
  if (phase === 'error') dispatchPatrolFailedEvent(sn, error || 'unknown', goesHome);
  // Stopped on the mower (STOP button, lift, tilt): the owner hears of it; the
  // mower stays where it stopped. The owner's own stop carries no flag.
  else if (phase === 'stopped' && error) dispatchPatrolFailedEvent(sn, error, false, true);
}

/**
 * The mower refused the patrol before anything moved (patrol_respond result 1:
 * its parameters, no drive script, no server address). Nothing was switched
 * on and nothing moved, so nothing is switched off and the mower is never sent
 * home. The user hears of it as a failed patrol, and a schedule that started
 * it shows it as failed.
 */
export function onPatrolRefused(sn: string, error = 'unknown'): void {
  const last = patrolRunsRepo.get(sn);
  if (last && !patrolRunsRepo.markEnded(sn, last.run, 'error')) return;   // handled before
  if (last) patrolRunsRepo.setEndError(sn, last.run, error);
  console.log(`[Patrol] ${sn} refused by the mower (${error}), leaving it where it is`);
  dispatchPatrolFailedEvent(sn, error, false);
  if (last?.schedule_id) {
    scheduleRepo.update(last.schedule_id, {
      last_result_at: new Date().toISOString(),
      last_result: 'failed',
      last_result_reason: JSON.stringify(M`de maaier weigerde de patrouille (${error})`),
    });
  }
}

export interface PatrolFrameReport {
  run: string; seq: number; person: number; animal: number; frames: number; image: boolean;
}

/** null = no data (fewer than two perception frames), else the classes at or above the threshold. */
export function alertKinds(f: { person: number; animal: number; frames: number }, minPoints: number): Array<'person' | 'animal'> | null {
  if (f.frames < 2) return null;
  return (['person', 'animal'] as const).filter(k => f[k] >= minPoints);
}

/**
 * What a checkpoint saw, from the mower's points and the server's photo check.
 * null = no data from either (fewer than two perception frames, photo not checked).
 */
export function seenKinds(f: { person: number; animal: number; frames: number; yolo?: YoloResult }, minPoints: number): Array<'person' | 'animal'> | null {
  const mower = alertKinds(f, minPoints);
  if (mower === null && !f.yolo) return null;
  const photo = yoloKinds(f.yolo);
  return (['person', 'animal'] as const).filter(k => mower?.includes(k) || photo.includes(k));
}

export const PATROL_ALERT_GAP_MS = 120_000;
/** With alert repeat `night`: a kind at a checkpoint pushes once in this long (a night). */
export const PATROL_NIGHT_MS = 12 * 3_600_000;
// Per mower, run and kind: the last push (pruned once the gap is over).
const lastAlert = new Map<string, number>();
// Per mower, checkpoint and kind: the last push, kept in every mode so a switch
// to `night` counts the pushes of the night so far. At most 120 keys a mower.
// ponytail: in memory; a server restart can push one alert twice.
const lastAtCheckpoint = new Map<string, number>();

/**
 * Pushes the alerts for `kinds` at a checkpoint: at most once per class per run
 * per gap; with alert repeat `night` also at most once per class per checkpoint
 * per night (a statue or a cat that stays put pushes once, not every round).
 * `points` is what the notification quotes per kind.
 */
function raiseAlerts(sn: string, f: { run: string; seq: number; image: boolean }, kinds: Array<'person' | 'animal'>,
  points: Record<'person' | 'animal', number>, now: number): Array<'person' | 'animal'> {
  const settings = readPatrolSettings(sn);
  for (const [key, at] of lastAlert) if (now - at >= PATROL_ALERT_GAP_MS) lastAlert.delete(key);
  const out: Array<'person' | 'animal'> = [];
  for (const kind of kinds) {
    const key = `${sn}:${f.run}:${kind}`;
    const spot = `${sn}:${f.seq}:${kind}`;
    if (now - (lastAlert.get(key) ?? -Infinity) < PATROL_ALERT_GAP_MS) continue;
    if (settings.alertRepeat === 'night' && now - (lastAtCheckpoint.get(spot) ?? -Infinity) < PATROL_NIGHT_MS) continue;
    lastAlert.set(key, now);
    lastAtCheckpoint.set(spot, now);
    out.push(kind);
    dispatchPatrolDetectionEvent(sn, { run: f.run, seq: f.seq, kind, points: points[kind], image: f.image });
  }
  return out;
}

/** A checkpoint report from the mower: an alert per class that reached the minimum points. */
export function onPatrolFrame(sn: string, f: PatrolFrameReport, now = Date.now()): Array<'person' | 'animal'> {
  const kinds = alertKinds(f, readPatrolSettings(sn).minPoints) ?? [];
  return raiseAlerts(sn, f, kinds, f, now);
}

/**
 * What the server's own check of a checkpoint photo found (patrolDetector.ts),
 * through the same throttling as the mower's alerts, so a kind the mower
 * already reported at this checkpoint does not push twice. Returns the kinds
 * the check saw, whether or not they pushed.
 */
export function onPatrolPhotoChecked(sn: string, f: PatrolFrameReport, yolo: YoloResult, now = Date.now()): Array<'person' | 'animal'> {
  const seen = yoloKinds(yolo);
  raiseAlerts(sn, f, seen, { person: Math.round(yolo.person * 100), animal: Math.round(yolo.animal * 100) }, now);
  return seen;
}

/** The kinds a photo check found: the model already applied its confidence threshold. */
export function yoloKinds(y: YoloResult | undefined): Array<'person' | 'animal'> {
  return y ? (['person', 'animal'] as const).filter(k => y[k] > 0) : [];
}

/** Tests only. `keepRuns`: a server restart, what is on disk stays. */
export function _resetPatrolState(opts: { keepRuns?: boolean } = {}): void {
  outOnPatrol.clear();
  _resetPatrolDocking();
  if (!opts.keepRuns) patrolRunsRepo.clearAll();
  lastAlert.clear();
  lastAtCheckpoint.clear();
  for (const timer of pendingHome.values()) clearTimeout(timer);
  pendingHome.clear();
}
