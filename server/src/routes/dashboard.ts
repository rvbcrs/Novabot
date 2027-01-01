/**
 * Dashboard REST endpoints — initial state load voor de React app.
 * Geen auth — alleen bedoeld voor lokaal netwerk.
 */
import { errorKind, errorCodeOf, ERROR_ACK_KEY } from '../mqtt/errorKind.js';
import { Router, Request, Response } from 'express';
import {
  userRepo,
  equipmentRepo,
  deviceRepo,
  mapRepo,
  scheduleRepo,
  messageRepo,
  deviceSettingsRepo,
  signalHistoryRepo,
  virtualWallRepo,
  otaVersionRepo,
} from '../db/repositories/index.js';
import { getAllDeviceSnapshots, getDeviceSnapshot, SENSORS, getGpsTrail, clearGpsTrail, getLocalTrail, clearLocalTrail, deviceCache, translateValue, markPinVerified, getDockPose } from '../mqtt/sensorData.js';
import { isDeviceOnline, writeRawPublish, getBrokerDiagnostics } from '../mqtt/broker.js';
import { getRecentLogs, forwardToDashboard, onLogEntry, emitMapsChanged } from '../dashboard/socketHandler.js';
import { otaSessionStarted, getOtaSession, otaSessionServed, otaSessionCancel } from '../mqtt/otaSession.js';
import { requestMapList, requestMapOutline, publishToDevice, awaitCommand, publishRawToDevice, publishEncryptedOnTopic, publishToTopic, goToChargePayload, getNextCmdNum, republishObstacleDetection, publishToExtended, onExtendedResponse, offExtendedResponse } from '../mqtt/mapSync.js';
import { safeFirmwarePath, isFirmwareFileName, firmwareSourceAllowed, MANIFEST_HOST } from '../services/firmwareFiles.js';
import os from 'os';
import { autoPullState, onMapUpload } from '../services/mapPull.js';
import { publishExtendedCommand } from '../mqtt/extendedCommands.js';
import { disarmEdgeWatch, disarmEdgeWatchForSchedule, renderScheduleReason, isScheduleWarning, effectiveStartTime } from '../services/scheduleRunner.js';
import { MAX_SUN_OFFSET_MIN } from '../services/sunTimes.js';
import type { ScheduleRow as RepoScheduleRow } from '../db/repositories/schedules.js';
import { stopDriveBeforeEnding, isDuplicateZoneStart } from '../services/edgeCutGuard.js';
import { isFrameUnvalidated, getFrameRevision, markFrameUnvalidated, clearFrameUnvalidated, isMapInstallPending, getPendingReanchor, setPendingReanchor } from '../services/frameValidation.js';
import { softRestartBlockedReason, sendSoftRestart } from '../services/softRestart.js';
import { verifyPinOnMower, pinVerifyMessage } from '../services/pinVerify.js';
import { frameSnapshotSignature } from '../services/copyAlignment.js';
import { guardedDockMove, rememberDockedPose, returnChargePose, settleDockMotion, DockMotionError, type DockPose } from '../services/dockMotion.js';
import { assertReanchorFiles, measureReanchorDock, REANCHOR_TOLERANCE_M, type Origin } from '../services/reanchorGps.js';
import { compareMapRowsByCanonical } from '../utils/mapOrder.js';
import crypto from 'crypto';
import { areaFileName, generateMapZipFromDb, gridGpsToLocal, gridLocalToGps, parseMapZip, type GpsPoint, type LocalPoint } from '../mqtt/mapConverter.js';
import { existsSync, unlinkSync, readFileSync, readdirSync, createReadStream, statSync, watch, mkdirSync, copyFileSync } from 'fs';
import { isDemoMode, setDemoMode as setDemo, getDemoStatus } from '../services/demoSimulator.js';
import { resolveMowerIp } from '../services/mowerIpDiscovery.js';
import { upcomingReleaseNotes } from '../services/upcomingReleaseNotes.js';
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { tgm1ToDisplayTgr1, mergeIntoTgm1, tgmoToDisplayTgo1 } from '../services/terrainGrid.js';
import { loadMergedTgmo, runRecognition } from '../services/terrainRecognition.js';
import { groupClusters, groupKeysFor } from '../services/terrainClusterGroups.js';
import { LABELS } from '../services/terrainClassifier.js';
import { terrainClusterRepo } from '../db/repositories/index.js';
import { networkInterfaces } from 'os';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import { v4 as uuidv4 } from 'uuid';
import { createFirstAdmin } from '../services/firstAdmin.js';
import { getHibernation, setHibernation } from '../services/hibernation.js';
import { mirrorScheduleToPlan, removePlanForSchedule } from '../services/scheduleMirror.js';
import { getActiveAdvertisement, getCompetingServers } from '../services/mdnsAdvertiser.js';
import { getDeviceHealth } from '../services/deviceHealth.js';
import { getEditGeometry, saveDraft, discardDrafts, applyEdits, revertEdits } from '../services/mapEdit.js';
import { dockCorridorWarnings } from '../services/dockCorridor.js';
import {
  COVERAGE_PLANNER_RADIUS_KEY,
  DEFAULT_COVERAGE_PLANNER_RADIUS,
  MAX_COVERAGE_PLANNER_RADIUS,
  MIN_COVERAGE_PLANNER_RADIUS,
  coveragePlannerRadiusError,
  formatCoveragePlannerRadius,
  parseCoveragePlannerRadius,
  selectCoveragePlannerRadius,
} from '../services/coveragePlannerRadius.js';
import { ensureBetaFlashSafe } from '../services/firmwareSafety.js';
import { getMowerFileCapability, isOpenNovaMower, UNSUPPORTED_FIRMWARE_REASON, UNSUPPORTED_FIRMWARE_MSG_KEY } from '../services/mowerFileCapability.js';
import { getPolygonAnchor, snapshotAnchorMatches } from '../services/anchor.js';
import { alignDockPhoto, getPhotoDockPose, snapshotDockPose } from '../services/dockPhotoReference.js';
import { repairDockChannels, withConfirmedCopyDocks } from '../services/dockChannelRepair.js';
import { withMowerMapOperation, isMowerMapOperationBusy, readMowerMapSnapshot } from '../services/mowerMapOperation.js';
import { freshPositionState, stablePosition, QUICK_COPY_SEAT_TOLERANCE_M } from '../services/positionTelemetry.js';
import { canonicalForDrawnMap } from '../services/canonicalNaming.js';
import { previewZoneCopy, DOCK_MAX_M, type CopyPlan } from '../services/zoneCopy.js';
import { installZoneCopy } from '../services/installZoneCopy.js';
import { beginCopyAlignment, captureCopyAlignment, getCopyAlignment, validateCopyAlignment, consumeCopyAlignment, pointedDockVerifier } from '../services/copyAlignment.js';
import { startSourceDockCycle, sourceDockCycle } from '../services/sourceDockCycle.js';
import { startDockReturn, dockReturn } from '../services/dockReturnCycle.js';
import { applyMapsToMower as autoPushMapsInBackground, getMapApplySnapshot } from '../services/mowerMapApply.js';
import { selectParaRepush } from '../mqtt/paraRepush.js';
import { deriveMowerActivity } from '../mqtt/mowerActivity.js';
import { MOW_PARA_SETTLE_MS, edgeObstacleLevel, mowPerceptionLevel, startEdgeCuts } from '../services/mowingService.js';
import { startPatrol, stopPatrol, readPatrolSettings, seenKinds } from '../services/patrolService.js';
import { planPatrol } from '../services/patrolPlan.js';
import { withPatrolOutcome } from '../services/patrolRuns.js';
import { patrolRunsRepo } from '../db/repositories/patrolRuns.js';
import { listPatrolRuns, patrolImagePath } from '../services/patrolFrames.js';
import { getMowingAreaError, mowerSwVersion, TASK_MODE_MAPPING } from '../services/mowingArea.js';
import {
  startAutoMap, stopAutoMap, getStatus as getAutoMapStatus,
  acceptProposal, rejectProposal,
} from '../services/autoMap.js';

interface DeviceRegistryRow {
  mqtt_client_id: string;
  sn: string | null;
  mac_address: string | null;
  mqtt_username: string | null;
  last_seen: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface EquipmentRow {
  mower_sn: string;
  charger_sn: string | null;
  equipment_nick_name: string | null;
  mower_version: string | null;
  charger_version: string | null;
  mower_ip: string | null;
}

/** edge_days (DB-JSON) → array voor de DTO. Corrupt/NULL → null zodat een
 *  kapotte waarde nooit de schedule-lijst laat crashen. */
export function parseEdgeDays(raw: string | null): number[] | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n >= 0 && n <= 6) : null;
  } catch { return null; }
}

/** array → DB-JSON. undefined blijft undefined (PATCH: veld niet aanraken);
 *  null → null (expliciet wissen). */
export function serializeEdgeDays(days: number[] | null | undefined): string | null | undefined {
  if (days === undefined) return undefined;
  if (days === null) return null;
  return JSON.stringify(days);
}

import { diagnoseConnection } from '../services/connectionDiagnosis.js';
import { langOf, reqT, M, renderMsg, TextError, errorText, type Msg, type Translate, type Lang } from '../services/serverText.js';
import { droneOverlayRouter } from './droneOverlay.js';
import { posJsonRequested } from '../services/posJsonGate.js';
import { connectionEventRepo, mowProgressRepo, dockSamplesRepo } from '../db/repositories/index.js';
import { computeDockDrift } from '../services/dockDrift.js';
import { firmwareAdvisory, getManifest, ensureTargetDownloaded } from '../services/firmwareAdvisory.js';

export const dashboardRouter = Router();

// A mower map ZIP came in (pulled or not): refresh open maps.
onMapUpload(sn => emitMapsChanged(sn));
// Guard before database mutations, so an in-flight device operation sees one map set.
dashboardRouter.use(['/maps/:sn', '/calibration/:sn'], (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { next(); return; }
  const { sn } = req.params;
  // Supervision pulses and stops are not map writes; their cycles hold the lease.
  if (/^\/copy-from\/[^/]+\/alignment\/auto-source\/[^/]+$/.test(req.path) ||
      /^\/dock-return\/[^/]+$/.test(req.path)) { next(); return; }
  // A failed install leaves the frame unvalidated with the install pending;
  // applying again is the repair, and so is copying a zone (a full CSV
  // install that brings its own dock channel) or the editor's Re-sync and
  // Revert (a verified write of the server's map), so those pass the frame
  // gate. Re-anchor refuses until then. Discarding drafts only touches the
  // database, the editor's way out whatever the frame.
  const retry = req.method === 'POST' && (['/apply', '/edit/apply', '/edit/revert'].includes(req.path) || /^\/copy-from\/[^/]+(?:\/preview)?$/.test(req.path)) && isMapInstallPending(sn);
  const discard = req.method === 'DELETE' && req.path === '/edit/drafts';
  if (isMowerMapOperationBusy(sn) || (isFrameUnvalidated(sn) && !retry && !discard)) {
    const T = reqT(req);
    res.status(409).json({ ok: false, reason: isMowerMapOperationBusy(sn) ? 'map_operation_busy' : 'frame_unvalidated', error: T`Rond eerst de kaart- of herankerprocedure af.` }); return;
  }
  next();
});

// Dronefoto als kaartachtergrond (#124): eigen module, zelfde gate.
dashboardRouter.use('/overlay', droneOverlayRouter);

// Exposed on this OPEN router so the dashboard header can show which build is
// live without admin auth.
dashboardRouter.get('/version', (_req: Request, res: Response) => {
  res.json({ version: SERVER_VERSION });
});

// Release notes per release, gegroepeerd op Dashboard/App/Admin/Firmware/
// Server. Gegenereerd door scripts/generate-release-notes.mjs (release.sh) en
// meegebakken in de image. Eén keer gelezen, net als de versie hierboven; in
// dev zonder bestand een leeg antwoord zodat het dashboard-knopje zichzelf
// verbergt.
let RELEASE_NOTES: unknown = null;
try {
  RELEASE_NOTES = JSON.parse(readFileSync(path.join(__dirname, '../../release-notes.json'), 'utf8'));
} catch { /* ontbreekt in dev — knop blijft verborgen */ }
/**
 * Waar hangt dit apparaat vast in de keten van opkomen.
 *
 * Novabot is failliet en er is geen support, dus wie zijn maaier of laadstation
 * niet online krijgt staat er alleen voor. Dit loopt het bewijs af dat we al
 * hebben en stopt bij de eerste kapotte schakel.
 */
dashboardRouter.get('/diagnose/:sn', async (req: Request, res: Response) => {
  const sn = String(req.params.sn ?? '').trim();
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(sn)) {
    res.status(400).json({ error: 'invalid sn' });
    return;
  }
  // De uitleg komt uit de server, dus die moet weten in welke taal.
  res.json(await diagnoseConnection(sn, Date.now(), {
    snapshot: getDeviceSnapshot(sn),
    lang: langOf(req),
  }));
});

/** De ruwe verbindingspogingen achter stap `attempts`, voor wie wil doorklikken. */
dashboardRouter.get('/diagnose/:sn/attempts', (req: Request, res: Response) => {
  const sn = String(req.params.sn ?? '').trim();
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(sn)) {
    res.status(400).json({ error: 'invalid sn' });
    return;
  }
  const limit = Math.max(1, Math.min(200, parseInt(String(req.query.limit ?? '50'), 10) || 50));
  res.json({ events: connectionEventRepo.recent(sn, limit) });
});

dashboardRouter.get('/release-notes', (_req: Request, res: Response) => {
  res.json(RELEASE_NOTES ?? { releases: [] });
});

// GET /api/dashboard/server-update — is a newer container image on Docker Hub?
// Mirrors the admin panel's /api/admin-status/check-server-update but is
// reachable from the dashboard (LAN unauthenticated / external authenticated).
// Reuses the admin module's checker (and its 5-minute Docker Hub cache).
dashboardRouter.get('/server-update', async (req: Request, res: Response) => {
  const T = reqT(req);
  try {
    const { checkServerUpdate } = await import('./adminStatus.js');
    const { updateStatus } = await import('../services/updaterClient.js');
    res.json({ ...await checkServerUpdate(), selfUpdate: await updateStatus(), mowing: mowersAtWork() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : T`Updatecontrole mislukt` });
  }
});

// GET /api/dashboard/server-update/release-notes — the notes of the releases
// between the running version and the newest on Docker Hub, so the banner can
// show what changes before the user updates. On the :beta channel only when
// the newer :beta is a release (checkServerUpdate's `release`).
dashboardRouter.get('/server-update/release-notes', async (req: Request, res: Response) => {
  const T = reqT(req);
  try {
    const { checkServerUpdate, fetchJson } = await import('./adminStatus.js');
    const update = await checkServerUpdate();
    const target = update.channel === 'release' ? update.latest : update.release;
    const releases = update.updateAvailable && target
      ? await upcomingReleaseNotes(target, fetchJson)
      : [];
    res.json({ current: update.current, latest: update.latest, releases });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : T`Release notes ophalen mislukt` });
  }
});

/** Mowers out on a job: an update restarts the server, the dashboard warns first. */
function mowersAtWork(): string[] {
  const out: string[] = [];
  for (const [sn, cache] of deviceCache) {
    if (!sn.startsWith('LFIN') || !isDeviceOnline(sn)) continue;
    const activity = deriveMowerActivity(Object.fromEntries(cache), { online: true });
    if (['mowing', 'edge_cutting', 'returning', 'mapping'].includes(activity)) out.push(sn);
  }
  return out;
}

// POST /api/dashboard/server-update/apply — "Update now": a helper container
// pulls the new image and recreates the OpenNova services. The opennova-mdns
// sidecar starts it, it holds the Docker socket (services/updaterClient.ts).
dashboardRouter.post('/server-update/apply', async (_req: Request, res: Response) => {
  const { applyUpdate } = await import('../services/updaterClient.js');
  const result = await applyUpdate();
  res.status(result.ok ? 200 : 409).json(result);
});

// Load persisted device settings into in-memory sensor cache at startup.
// This ensures settings (cutting height, path direction, etc.) survive container restarts.
{
  const rows = deviceSettingsRepo.listAll();
  for (const row of rows) {
    if (!deviceCache.has(row.sn)) deviceCache.set(row.sn, new Map());
    deviceCache.get(row.sn)!.set(row.key, row.value);
  }
  if (rows.length > 0) console.log(`[SETTINGS] Loaded ${rows.length} persisted settings for ${new Set(rows.map(r => r.sn)).size} device(s)`);
}

// POST /api/dashboard/soft-restart/:sn — restart the mower's ROS stack via the
// extended_commands `soft_restart` command (systemctl restart novabot_launch.service).
// NOT an OS reboot: it resets iox-roudi (clears the iceoryx shm leak behind
// Error 140) and keeps mqtt_node alive so the mower stays online. Refused with
// 409 while the mower is actively mowing/working unless `{ force: true }`.
dashboardRouter.post('/soft-restart/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const force = (req.body as { force?: boolean } | undefined)?.force === true;
  if (rejectUnlessOpenNova(sn, req, res, M`Soft restart`)) return;
  const blocked = softRestartBlockedReason(sn, T);
  if (blocked && !force) {
    res.status(409).json({ ok: false, error: blocked });
    return;
  }
  sendSoftRestart(sn);
  console.log(`[soft-restart] ${sn}: soft_restart dispatched (force=${force}, ${blocked ?? 'idle/charging'})`);
  res.json({ ok: true, message: T`Soft restart verstuurd; de maaier gaat ~30-60 s offline en komt dan terug` });
});

// GET /api/dashboard/system/health — mDNS advertiser state, server uptime, per-mower cache status
dashboardRouter.get('/system/health', (_req: Request, res: Response) => {
  const advertisement = getActiveAdvertisement();

  const allEquipment = equipmentRepo.listAll();
  const mowers = allEquipment
    .filter(eq => !!eq.mower_sn)
    .map(eq => {
      const cached = deviceCache.get(eq.mower_sn);
      return {
        sn: eq.mower_sn,
        online: !!cached && cached.size > 0,
        sensorKeys: cached?.size ?? 0,
      };
    });

  const uptimeSec = Math.floor(process.uptime());
  const startedAt = new Date(Date.now() - uptimeSec * 1000).toISOString();

  res.json({
    mdns: {
      running: advertisement !== null,
      advertisement,
    },
    server: { uptimeSec, startedAt },
    mowers,
  });
});

// GET /api/dashboard/system/lora-status/:sn — cached LoRa pair + drift flag
// drift = true when this device's pair does not match its paired counterpart.
// Mower and charger MUST be on identical address+channel; mismatch = Error 8.
dashboardRouter.get('/system/lora-status/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const own = equipmentRepo.getLoraCache(sn);
  if (!own) {
    res.status(404).json({ error: 'no_lora_cache' });
    return;
  }

  // Find peer SN: equipment row pairs mower_sn + charger_sn.
  // findBySn matches on either mower_sn or charger_sn.
  const eq = equipmentRepo.findBySn(sn);
  let peerSn: string | null = null;
  if (eq && eq.mower_sn && eq.charger_sn) {
    peerSn = eq.mower_sn === sn ? eq.charger_sn : eq.mower_sn;
  }

  const peer = peerSn ? equipmentRepo.getLoraCache(peerSn) : undefined;

  let drift = false;
  if (peer) {
    drift =
      own.charger_address !== peer.charger_address ||
      own.charger_channel !== peer.charger_channel;
  }

  res.json({
    sn,
    pair: { address: own.charger_address ?? null, channel: own.charger_channel ?? null },
    peer: peer
      ? { sn: peerSn, address: peer.charger_address ?? null, channel: peer.charger_channel ?? null }
      : { sn: peerSn, address: null, channel: null },
    drift,
  });
});

// GET /api/dashboard/system/logs — in-memory MQTT log buffer with optional filtering
dashboardRouter.get('/system/logs', (req: Request, res: Response) => {
  const all = getRecentLogs();
  const { type, sn, direction } = req.query as Record<string, string | undefined>;

  const tailRaw = req.query.tail;
  let tail = 200;
  if (typeof tailRaw === 'string') {
    const n = parseInt(tailRaw, 10);
    if (Number.isFinite(n) && n > 0 && n <= 500) tail = n;
  }

  let filtered = all;
  if (type) filtered = filtered.filter((l) => l.type === type);
  if (sn) filtered = filtered.filter((l) => l.sn === sn);
  if (direction) filtered = filtered.filter((l) => l.direction === direction);

  const sliced = filtered.slice(-tail);
  res.json({ logs: sliced });
});

// GET /api/dashboard/devices — alle devices met online status en cached sensor waarden
// Toont alleen apparaten die gebonden zijn (in equipment tabel) of momenteel online zijn,
// gedepliceerd op SN (meest recente entry per SN)
dashboardRouter.get('/devices', (_req: Request, res: Response) => {
  const registry = deviceRepo.listLatestBySn() as DeviceRegistryRow[];

  const equipment = equipmentRepo.listAll();

  // Verzamel alle gebonden SNs + versie lookup
  const boundSns = new Set<string>();
  const versionBySn = new Map<string, string>();
  // Eerste pass: directe koppelingen
  for (const e of equipment) {
    if (e.mower_sn) boundSns.add(e.mower_sn);
    if (e.charger_sn) boundSns.add(e.charger_sn);
    // Mower versie bij mower SN
    if (e.mower_sn?.startsWith('LFIN') && e.mower_version) {
      versionBySn.set(e.mower_sn, e.mower_version);
    }
    // Charger versie bij charger SN
    if (e.charger_sn && e.charger_version) {
      versionBySn.set(e.charger_sn, e.charger_version);
    }
  }
  // Tweede pass: charger_version uit maaier-rij toewijzen aan LFIC device
  for (const e of equipment) {
    if (!e.charger_version) continue;
    for (const sn of boundSns) {
      if (sn.startsWith('LFIC') && !versionBySn.has(sn)) {
        versionBySn.set(sn, e.charger_version);
      }
    }
  }

  const snapshots = getAllDeviceSnapshots();

  // LoRa config uit equipment_lora_cache
  const loraCache = equipmentRepo.listLoraCache();
  const loraBySn = new Map<string, { address: number | null; channel: number | null }>();
  for (const lc of loraCache) {
    loraBySn.set(lc.sn, {
      address: lc.charger_address != null ? Number(lc.charger_address) : null,
      channel: lc.charger_channel != null ? Number(lc.charger_channel) : null,
    });
  }

  // Persisted settings uit device_settings (voor set_para_info cache)
  const settingsRows = deviceSettingsRepo.listAll();
  const settingsBySn = new Map<string, Map<string, string>>();
  for (const row of settingsRows) {
    if (!settingsBySn.has(row.sn)) settingsBySn.set(row.sn, new Map());
    settingsBySn.get(row.sn)!.set(row.key, row.value);
  }

  // Filter: toon alleen gebonden apparaten of online/demo apparaten
  const devices = registry
    .filter(d => boundSns.has(d.sn!) || isDeviceOnline(d.sn!) || isDemoMode(d.sn!))
    .map(d => {
      const sensors = snapshots[d.sn!] ?? {};
      // Inject firmware versie uit equipment tabel als die niet al in sensors zit
      const dbVersion = versionBySn.get(d.sn!);
      if (dbVersion && !sensors.sw_version && !sensors.version) {
        sensors.version = dbVersion;
      }
      const eqRow = equipment.find(e => e.mower_sn === d.sn || e.charger_sn === d.sn);
      // Inject LoRa config uit equipment_lora_cache
      // Charger: directe lookup. Maaier: via gekoppelde charger SN.
      let lora = loraBySn.get(d.sn!);
      if (!lora && eqRow?.charger_sn) {
        lora = loraBySn.get(eqRow.charger_sn);
      }
      if (lora) {
        if (lora.address != null) sensors.lora_address = String(lora.address);
        if (lora.channel != null) sensors.lora_channel = String(lora.channel);
      }
      // Inject persisted settings (set_para_info cache) als fallback
      const persisted = settingsBySn.get(d.sn!);
      if (persisted) {
        for (const [key, val] of persisted) {
          if (!(key in sensors)) sensors[key] = val;
        }
      }
      // Bepaal paired_with: het SN van de tegenpartij in dezelfde equipment record
      let pairedWith: string | null = null;
      if (eqRow) {
        const mySn = d.sn!;
        if (mySn === eqRow.mower_sn && eqRow.charger_sn) pairedWith = eqRow.charger_sn;
        else if (mySn === eqRow.charger_sn && eqRow.mower_sn?.startsWith('LFIN')) pairedWith = eqRow.mower_sn;
      }

      return {
        sn: d.sn!,
        macAddress: d.mac_address,
        lastSeen: d.last_seen,
        online: isDeviceOnline(d.sn!) || isDemoMode(d.sn!),
        deviceType: d.sn!.startsWith('LFIC') ? 'charger' as const : 'mower' as const,
        is_bound: boundSns.has(d.sn!),
        paired_with: pairedWith,
        nickname: eqRow?.equipment_nick_name ?? null,
        mowerIp: d.sn!.startsWith('LFIN') ? (eqRow?.mower_ip ?? null) : null,
        sensors,
      };
    });

  res.json({ devices });
});

// GET /api/dashboard/unbound-devices — apparaten die verbonden zijn maar nog niet aan een account gekoppeld
dashboardRouter.get('/unbound-devices', (_req: Request, res: Response) => {
  // Alle SNs die al in equipment zitten én gekoppeld zijn aan een bestaande gebruiker.
  // Equipment met een verwijzing naar een niet-bestaand account (verwijderd account) telt als ongebonden.
  const boundSnRows = equipmentRepo.listBoundSnForExistingUsers();

  const boundSns = new Set<string>();
  for (const r of boundSnRows) {
    if (r.mower_sn)   boundSns.add(r.mower_sn);
    if (r.charger_sn) boundSns.add(r.charger_sn);
  }

  // Meest recent geziene entry per SN uit device_registry
  const registry = deviceRepo.listLatestBySn() as DeviceRegistryRow[];

  const unbound = registry
    .filter(d => d.sn && !boundSns.has(d.sn))
    .map(d => ({
      sn: d.sn!,
      deviceType: d.sn!.startsWith('LFIC') ? 'charger' as const : 'mower' as const,
      online: isDeviceOnline(d.sn!),
      lastSeen: d.last_seen,
    }));

  res.json({ devices: unbound });
});

// POST /api/dashboard/bind-device — koppel een device aan het account (enkelvoudige gebruiker)
dashboardRouter.post('/bind-device', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, name } = req.body as { sn?: string; name?: string };
  if (!sn || typeof sn !== 'string') { res.status(400).json({ ok: false, error: 'sn required' }); return; }

  // Devices belong to the owner's account. It used to make admin@local with
  // password "admin" here; the dashboard asks for an account first (GH #164).
  const user = userRepo.findFirst();
  if (!user) { res.status(409).json({ ok: false, error: T`Maak eerst een account aan.` }); return; }

  const isCharger = sn.startsWith('LFIC');
  const existing = equipmentRepo.findBySn(sn);

  if (existing) {
    equipmentRepo.updateUserAndNickName(existing.equipment_id, user.app_user_id, name ?? null);
  } else {
    // Check of er een incompleet equipment record is (charger zonder mower of vice versa)
    // zodat we charger + mower automatisch in hetzelfde record zetten
    const incomplete = equipmentRepo.findIncompleteByUserId(user.app_user_id);
    if (incomplete && isCharger && !incomplete.charger_sn) {
      equipmentRepo.updateChargerSn(incomplete.equipment_id, sn);
      console.log(`[dashboard] bind-device: added charger ${sn} to existing record ${incomplete.equipment_id}`);
    } else if (incomplete && !isCharger && incomplete.charger_sn && !incomplete.mower_sn?.startsWith('LFIN')) {
      equipmentRepo.updateMowerSn(incomplete.equipment_id, sn);
      console.log(`[dashboard] bind-device: added mower ${sn} to existing record ${incomplete.equipment_id}`);
    } else {
      const equipmentId = uuidv4();
      equipmentRepo.create({
        equipment_id: equipmentId,
        user_id: user.app_user_id,
        mower_sn: isCharger ? null as unknown as string : sn,
        charger_sn: isCharger ? sn : null,
        nick_name: name ?? null,
      });
    }
  }

  // Auto-pair: zoek een tegenpartij (charger↔mower) die al gebonden is maar nog niet gepaird
  // Match op LoRa address als beschikbaar, anders pair met het enige ongepaarde device
  const myEq = equipmentRepo.findBySn(sn);
  if (myEq) {
    const allEq = equipmentRepo.findByUserId(user.app_user_id) ?? [];
    const myIsComplete = isCharger
      ? myEq.mower_sn?.startsWith('LFIN')
      : !!myEq.charger_sn;

    if (!myIsComplete) {
      // Zoek een ongepaarde tegenpartij
      let peerSn: string | null = null;

      // Methode 1: match op LoRa address
      const lora = equipmentRepo.getLoraCache(sn);
      if (lora?.charger_address) {
        const allLora = equipmentRepo.listLoraCache();
        const peer = allLora.find(l =>
          l.charger_address === lora.charger_address &&
          l.sn !== sn &&
          l.sn.startsWith(isCharger ? 'LFIN' : 'LFIC')
        );
        if (peer) peerSn = peer.sn;
      }

      // Methode 2: als er maar 1 ongepaarde tegenpartij is, pair direct
      if (!peerSn) {
        const candidates = allEq.filter(e => {
          if (isCharger) return e.mower_sn?.startsWith('LFIN') && !e.charger_sn;
          return e.charger_sn?.startsWith('LFIC') && !e.mower_sn?.startsWith('LFIN');
        });
        if (candidates.length === 1) {
          peerSn = isCharger ? candidates[0].mower_sn! : candidates[0].charger_sn!;
        }
      }

      if (peerSn) {
        const peerEq = equipmentRepo.findBySn(peerSn);
        if (peerEq && peerEq.equipment_id !== myEq.equipment_id) {
          // Merge records: houd de mower record, voeg charger toe
          const mowerEqId = isCharger ? peerEq.equipment_id : myEq.equipment_id;
          const chargerEqId = isCharger ? myEq.equipment_id : peerEq.equipment_id;
          const chargerSn = isCharger ? sn : peerSn;
          const mowerSn = isCharger ? peerSn : sn;
          equipmentRepo.updateChargerSn(mowerEqId, chargerSn);
          equipmentRepo.deleteById(chargerEqId);
          // Sync LoRa cache — mower krijgt IDENTIEKE addr+channel als charger.
          // De oude "mower = charger.channel - 1" regel is aantoonbaar onjuist
          // (bewezen 22 apr 2026, working-lora-pair: beide devices op addr=718
          // ch=17). Mower en charger zitten op HETZELFDE LoRa-paar.
          const loraData = equipmentRepo.getLoraCache(chargerSn);
          if (loraData?.charger_address) {
            equipmentRepo.setLoraCache(
              mowerSn,
              loraData.charger_address,
              loraData.charger_channel ?? '16',
            );
          }
          console.log(`[dashboard] bind-device: auto-paired ${mowerSn} + ${chargerSn}`);
        }
      }
    }
  }

  console.log(`[dashboard] bind-device: sn=${sn} name=${name ?? '-'} gebonden aan user ${user.app_user_id}`);
  res.json({ ok: true });
});

// DELETE /api/dashboard/devices/:sn — verwijder een device uit alle stores.
// Vroeger ruimde dit alleen device_registry op, waardoor de prullenbak in de
// Home tab niets leek te doen voor stale LoRa-cache rijen (LFIC0001 etc).
// Nu: device_registry + equipment_lora_cache, en bij volledige equipment row
// ook de equipment-link zodat een uitgebonden device geen zombie wordt.
dashboardRouter.delete('/devices/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  deviceRepo.deleteBySn(sn);
  equipmentRepo.deleteLoraCache(sn);
  res.json({ ok: true });
});

// PATCH /api/dashboard/equipment/:sn/nickname — hernoem maaier (geen JWT)
//
// OpenNova app gebruikt vrijwel alle endpoints onder /api/dashboard/*; de
// /api/nova-user/equipment/updateEquipmentNickName variant vereist JWT en
// failt op stale cached tokens. Dit endpoint is consistent met de rest van
// dashboard-API en werkt direct na een rebuild zonder re-login. Returns 404
// als de SN niet bestaat in equipment.
dashboardRouter.patch('/equipment/:sn/nickname', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { nickname } = req.body as { nickname?: string };
  const eq = equipmentRepo.findByMowerSn(sn);
  if (!eq) { res.status(404).json({ error: T`Apparaat niet gevonden` }); return; }
  if (!eq.user_id) { res.status(409).json({ error: T`Apparaat heeft geen eigenaar` }); return; }
  equipmentRepo.updateNickNameByMowerSnAndUser(sn, eq.user_id, (nickname ?? '').trim() || null);
  res.json({ ok: true });
});

// PATCH /api/dashboard/equipment/:sn/mower-ip — sla maaier IP op voor SSH upload
dashboardRouter.patch('/equipment/:sn/mower-ip', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { ip } = req.body as { ip: string };
  if (!ip || typeof ip !== 'string') { res.status(400).json({ error: 'ip required' }); return; }
  const changes = equipmentRepo.updateMowerIp(sn, ip.trim());
  if (changes === 0) { res.status(404).json({ error: T`Maaier niet gevonden in equipment` }); return; }
  res.json({ ok: true });
});

// GET /api/dashboard/devices/:sn — enkel device met volledige state
dashboardRouter.get('/devices/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const snapshot = getDeviceSnapshot(sn) ?? {};

  res.json({
    sn,
    online: isDeviceOnline(sn) || isDemoMode(sn),
    deviceType: sn.startsWith('LFIC') ? 'charger' : 'mower',
    sensors: snapshot,
    health: getDeviceHealth(sn),
  });
});

// GET /api/dashboard/sensors — sensor metadata voor de frontend
dashboardRouter.get('/sensors', (_req: Request, res: Response) => {
  res.json({ sensors: SENSORS });
});

interface MapRow {
  map_id: string;
  mower_sn: string;
  map_name: string | null;
  map_type: string;
  map_area: string | null;
  map_max_min: string | null;
  file_name: string | null;
  file_size: number | null;
  source?: string | null;
  created_at: string;
  updated_at: string;
}

// GET /api/dashboard/maps — alle kaarten (alle SNs), lokale meters
dashboardRouter.get('/maps', (_req: Request, res: Response) => {
  const rows = mapRepo.listAll() as MapRow[];

  const maps = rows.map(r => {
    let mapArea: LocalPoint[] = [];
    let mapMaxMin: Record<string, number> | null = null;

    if (r.map_area) {
      mapArea = JSON.parse(r.map_area);
      const xs = mapArea.map(p => p.x);
      const ys = mapArea.map(p => p.y);
      mapMaxMin = {
        minX: Math.min(...xs), maxX: Math.max(...xs),
        minY: Math.min(...ys), maxY: Math.max(...ys),
      };
    }

    return {
      mapId: r.map_id,
      mowerSn: r.mower_sn,
      mapName: r.map_name,
      mapType: r.map_type ?? 'work',
      mapArea,
      mapMaxMin,
      createdAt: r.created_at,
      source: r.source ?? null,
    };
  });

  res.json({ maps });
});

// GET /api/dashboard/maps/:sn — kaarten voor een maaier
// Retourneert lokale meter coördinaten (charger = 0,0) + charger GPS voor conversie.
// Dashboard converteert lokaal→GPS voor Leaflet rendering.
dashboardRouter.get('/maps/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  // findByMowerSn orders by updated_at DESC; re-sort to canonical slot order
  // (map0, map1, map2, ...) so the app's zone carousel reads Zone1 first
  // instead of whichever zone was saved most recently.
  const rows = mapRepo.findByMowerSn(sn).sort(compareMapRowsByCanonical);

  // Charger GPS ophalen — dashboard gebruikt dit voor local→GPS conversie
  let chargerGps = mapRepo.getChargerGps(sn);

  if (!chargerGps) {
    // Auto-detect: when the mower is currently docked (recharge_status
    // contains "charging"), the mower's GPS is the charger's GPS by
    // definition. Persist once so subsequent requests already have it.
    //
    // We do NOT require map_position to be near (0,0) — `charging_pose`
    // is set during mapping and can be any local-frame value (verified
    // live: LFIN1231000211 reports charging_pose = (-1.23, 0.50)).
    const sensors = deviceCache.get(sn);
    if (sensors) {
      const lat = parseFloat(sensors.get('latitude') ?? '');
      const lng = parseFloat(sensors.get('longitude') ?? '');
      // recharge_status is stored RAW in deviceCache as the integer string
      // (e.g. '0' = not charging, '1' = charging, '9' = charging variant).
      // The translated display 'Charging (9)' is computed at API serialise
      // time, not in the cache. Treat any non-zero positive integer as
      // "currently docked".
      const rechargeRaw = sensors.get('recharge_status') ?? '';
      const rechargeNum = parseInt(rechargeRaw, 10);
      const atDock = Number.isFinite(rechargeNum) && rechargeNum > 0;

      // Never persist (0,0): a docked mower without an RTK fix reports null
      // island, and a stored (0,0) used to freeze the anchor (getChargerGps
      // now treats it as unset, but skipping the write avoids the churn).
      const isNullIsland = Math.abs(lat) < 1e-3 && Math.abs(lng) < 1e-3;
      if (atDock && Number.isFinite(lat) && Number.isFinite(lng) && !isNullIsland) {
        mapRepo.setChargerGps(sn, lat, lng);
        chargerGps = { lat, lng };
        console.log(`[MAP] Auto-detected charger GPS for ${sn} from mower-at-dock: ${lat}, ${lng}`);
      }
    }
  }

  // Copied zones remember their source and the pointed/measured source dock, so
  // the dashboard can offer to nudge them (re-copy from a corrected dockAtB).
  const copyOrigins = new Map<string, unknown>();
  for (const s of deviceSettingsRepo.findBySn(sn)) {
    if (!s.key.startsWith(ZONE_COPY_ORIGIN_KEY)) continue;
    try { copyOrigins.set(s.key.slice(ZONE_COPY_ORIGIN_KEY.length), JSON.parse(s.value)); } catch { /* unreadable origin: no nudge offer */ }
  }
  const maps = rows.map(r => {
    let mapArea: LocalPoint[] = [];
    let mapMaxMin: Record<string, number> | null = null;

    if (r.map_area) {
      mapArea = JSON.parse(r.map_area);
      const xs = mapArea.map(p => p.x);
      const ys = mapArea.map(p => p.y);
      mapMaxMin = {
        minX: Math.min(...xs), maxX: Math.max(...xs),
        minY: Math.min(...ys), maxY: Math.max(...ys),
      };
    }

    return {
      mapId: r.map_id,
      mapName: r.map_name,
      mapType: r.map_type ?? 'work',
      // canonicalName carries the firmware slot identifier (map0, map1, ...).
      // Issue #14 / #18: app needs this to map a user-selected work map to the
      // correct firmware `area` bitmask weight (slot N → 10^N: map0=1, map1=10,
      // map2=100; summed for multi-map) — sorting by updated_at and using array
      // index causes "select front, mow trampo".
      canonicalName: r.canonical_name ?? null,
      // fileName surfaces to the dashboard for charge-vs-inter-map unicom
      // detection in the channel-count badge (issue #28). Falls back to
      // canonicalName when canonical_name is populated but the legacy row
      // never had a separate file_name.
      fileName: r.file_name ?? null,
      mapArea,
      mapMaxMin,
      createdAt: r.created_at,
      // Where the zone came from (#120): mower (driven), drawn, import, or
      // null for rows older than the column.
      source: r.source ?? null,
      copyOrigin: (r.map_type ?? 'work') === 'work' && r.canonical_name ? copyOrigins.get(r.canonical_name) ?? null : null,
    };
  });

  // Charger orientatie + chargingPose uit ZIP map_info.json
  let chargerOrientation = 0;
  let chargingPose: { x: number; y: number; orientation: number } | null = null;
  const STORAGE_PATH = path.resolve(process.env.STORAGE_PATH ?? './storage', 'maps');
  const latestZip = path.join(STORAGE_PATH, `${sn}_latest.zip`);
  if (fs.existsSync(latestZip)) {
    try {
      const tmpDir = path.join(STORAGE_PATH, `tmp_orient_${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        execSync(`unzip -o -q "${latestZip}" "csv_file/map_info.json" -d "${tmpDir}"`);
        const infoPath = path.join(tmpDir, 'csv_file', 'map_info.json');
        if (fs.existsSync(infoPath)) {
          const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
          const cp = info.charging_pose;
          if (cp && typeof cp.x === 'number' && typeof cp.y === 'number') {
            chargingPose = {
              x: cp.x,
              y: cp.y,
              orientation: typeof cp.orientation === 'number' ? cp.orientation : 0,
            };
            chargerOrientation = chargingPose.orientation;
          } else {
            chargerOrientation = cp?.orientation ?? 0;
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }

  // Fallback to live dockPose when the ZIP value is missing or stale (0,0,0).
  // Mower captures map_position_x/y/orientation while docked — ground truth,
  // matches what the app uses via DeviceState.dockPose. Old `<sn>_latest.zip`
  // files can still hold charging_pose:{0,0,0} from sessions before proper
  // mapping; the live sensor reflects reality.
  if (!chargingPose || (chargingPose.x === 0 && chargingPose.y === 0 && chargingPose.orientation === 0)) {
    const dock = getDockPose(sn);
    if (dock && (dock.x !== 0 || dock.y !== 0)) {
      chargingPose = { x: dock.x, y: dock.y, orientation: dock.orientation };
      if (chargerOrientation === 0) chargerOrientation = dock.orientation;
    }
  }

  // Display the verified local dock at the user-selected photo pin. Keep
  // channel geometry intact: a wrong channel must stay visibly wrong.
  chargingPose = getPhotoDockPose(sn) ?? chargingPose;
  if (chargingPose) chargerOrientation = chargingPose.orientation;
  res.json({
    maps,
    chargerGps: chargerGps ? { lat: chargerGps.lat, lng: chargerGps.lng } : null,
    chargerOrientation,
    chargingPose,
    calibration: calibrationDto(sn),
    polygonOffset: mapRepo.getPolygonOffset(sn),
  });
});

// GET /api/dashboard/trail/:sn — trail punten voor de kaart
// ?coords=local retourneert lokale meters (default), ?coords=gps retourneert GPS
dashboardRouter.get('/trail/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (req.query.coords === 'gps') {
    res.json({ trail: getGpsTrail(sn) });
  } else {
    res.json({ trail: getLocalTrail(sn) });
  }
});

// GET /api/dashboard/mow-progress/:sn — where the last coverage task got to
// (#86). The dashboard offers "resume from N%" when it is not finished.
dashboardRouter.get('/mow-progress/:sn', (req: Request, res: Response) => {
  const row = mowProgressRepo.get(req.params.sn);
  if (!row) { res.json({ ok: true, progress: null }); return; }
  res.json({
    ok: true,
    progress: {
      mapId: row.map_id, canonicalName: row.canonical_name, directionDeg: row.direction_deg,
      lastX: row.last_x, lastY: row.last_y, mowedSign: row.mowed_sign, percent: row.percent,
      updatedAt: row.updated_at,
    },
  });
});

dashboardRouter.delete('/mow-progress/:sn', (req: Request, res: Response) => {
  mowProgressRepo.delete(req.params.sn);
  res.json({ ok: true });
});

// GET /api/dashboard/firmware-advisory/:sn — is the mower's custom build
// withdrawn? Then the newest build is the required update and is fetched
// into this server so the OTA can start right away.
dashboardRouter.get('/firmware-advisory/:sn', async (req: Request, res: Response) => {
  const adv = await firmwareAdvisory(req.params.sn);
  if (adv.required && adv.target && !adv.target.downloaded) {
    const manifest = await getManifest();
    const entry = manifest?.firmwares.find(f => f.version === adv.target!.version);
    if (entry && await ensureTargetDownloaded(entry)) {
      adv.target.downloaded = true;
      adv.target.versionId = otaVersionRepo.listAll().find(v => v.version === entry.version && v.device_type === 'mower')?.id ?? null;
    }
  }
  res.json({ ok: true, ...adv });
});

// POST /api/dashboard/firmware-advisory/:sn/fetch — the optional update: pull
// the newer build into this server when the user asks for it, not before.
dashboardRouter.post('/firmware-advisory/:sn/fetch', async (req: Request, res: Response) => {
  const adv = await firmwareAdvisory(req.params.sn);
  if (!adv.target) { res.status(409).json({ ok: false, error: 'no newer firmware' }); return; }
  if (!adv.target.downloaded) {
    const entry = (await getManifest())?.firmwares.find(f => f.version === adv.target!.version);
    if (!entry || !await ensureTargetDownloaded(entry)) { res.status(502).json({ ok: false, error: 'download failed' }); return; }
    adv.target.downloaded = true;
    adv.target.versionId = otaVersionRepo.listAll().find(v => v.version === entry.version && v.device_type === 'mower')?.id ?? null;
  }
  res.json({ ok: true, ...adv });
});

// GET /api/dashboard/dock-drift/:sn — does the mower park where it used to?
// Daily median offset of the docked (RTK Fixed) position from the first
// dockings; a walk means the station's antenna or the map frame moved.
dashboardRouter.get('/dock-drift/:sn', (req: Request, res: Response) => {
  const days = Math.min(365, Math.max(1, parseInt(String(req.query.days ?? '90'), 10) || 90));
  res.json({ ok: true, ...computeDockDrift(dockSamplesRepo.listSince(req.params.sn, days)) });
});

// DELETE /api/dashboard/trail/:sn — wis trail
dashboardRouter.delete('/trail/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  clearGpsTrail(sn);
  clearLocalTrail(sn);
  // The app clears the trail when it starts a run: the cached plan is the
  // previous run's and was drawn as the new one (#157).
  plannedPathCache.delete(sn);
  res.json({ ok: true });
});

/** Stuur een display-grid buffer: gzipped tenzij `?raw=1`. */
function sendGrid(res: Response, display: Buffer, raw: boolean): void {
  res.setHeader('Content-Type', 'application/octet-stream');
  if (raw) { res.send(display); return; }
  res.setHeader('Content-Encoding', 'gzip');
  res.send(zlib.gzipSync(display));
}

// GET /api/dashboard/terrain/:sn — display-hoogtegrid (gzip TGR1, of raw met
// ?raw=1) voor de 3D-terreinviewer. Merget de persistente TGM1 on-the-fly met
// een eventuele actieve (nog niet gefinaliseerde) live-sessie-laag, zodat de
// viewer tijdens het scannen al bijwerkt. 404 pas als bèide lagen ontbreken.
dashboardRouter.get('/terrain/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const dir = path.resolve(process.env.STORAGE_PATH ?? './storage', 'terrain');
  const tgmPath = path.join(dir, `${sn}.tgm`);
  const activePath = path.join(dir, `${sn}.active.tgr`);
  const base = fs.existsSync(tgmPath) ? fs.readFileSync(tgmPath) : null;
  const active = fs.existsSync(activePath) ? fs.readFileSync(activePath) : null;
  if (!base && !active) { res.status(404).json({ error: T`geen terrein voor deze maaier` }); return; }
  try {
    const merged = active ? mergeIntoTgm1(base, active) : base!;
    sendGrid(res, tgm1ToDisplayTgr1(merged), req.query.raw === '1');
  } catch (err) {
    console.error(`[TERRAIN] display ${sn} faalde:`, err);
    res.status(500).json({ error: T`terreindata corrupt` });
  }
});

// GET /api/dashboard/terrain-objects/:sn — display-objectgrid (TGO1), zelfde
// merge/raw/404-semantiek als /terrain/:sn maar dan voor de TGMO-laag.
dashboardRouter.get('/terrain-objects/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  try {
    // loadMergedTgmo() is dezelfde merge (persistent + actieve laag) als
    // runRecognition (Task 7) gebruikt — geen kopie-implementatie die kan
    // divergeren tussen viewer en batch-job.
    const merged = loadMergedTgmo(sn);
    if (!merged) { res.status(404).json({ error: T`geen objecten voor deze maaier` }); return; }
    sendGrid(res, tgmoToDisplayTgo1(merged), req.query.raw === '1');
  } catch (err) {
    console.error(`[TERRAIN] object-display ${sn} faalde:`, err);
    res.status(500).json({ error: T`objectdata corrupt` });
  }
});

// POST /api/dashboard/terrain-clusters/:sn/recognize — handmatige trigger
// van de herkenningsbatch op de al aanwezige object-grids. Normaal draait
// die automatisch na de finale sessie-upload; deze route bestaat voor als
// die run gemist is (bv. server-update tussen upload en batch).
dashboardRouter.post('/terrain-clusters/:sn/recognize', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  void runRecognition(sn).catch((err) => {
    console.warn(`[Dashboard] handmatige recognition-run faalde voor ${sn}:`, err instanceof Error ? err.message : err);
  });
  res.status(202).json({ started: true });
});

// GET /api/dashboard/terrain-clusters/:sn — geclusterde objectdetecties +
// classificatie (objectherkenning-plan Task 7). className = user_override
// als die gezet is, anders de model-classificatie; nl volgt diezelfde
// effectieve className via de vaste LABELS-tabel.
dashboardRouter.get('/terrain-clusters/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  // Aangrenzende tegels met dezelfde klasse worden één object: een zwembad
  // dat over vijf tegels ligt hoort één ding op de kaart te zijn, met één
  // correctie (zie terrainClusterGroups.ts).
  const clusters = groupClusters(terrainClusterRepo.findBySn(sn))
    .filter((g) => g.className !== '__none__')
    .map((g) => {
    const nl = g.className ? (LABELS.find((l) => l.prompt === g.className)?.nl ?? null) : null;
    // x/y-verschuiving (verplaatst object) direct in de geometrie verwerken:
    // viewers, omranding én voxel-exclusie volgen dan vanzelf.
    const dx = g.xOffset ?? 0;
    const dy = g.yOffset ?? 0;
    return {
      key: g.keys[0],
      keys: g.keys,
      cx: g.cx + dx,
      cy: g.cy + dy,
      minX: g.minX + dx,
      minY: g.minY + dy,
      maxX: g.maxX + dx,
      maxY: g.maxY + dy,
      cells: g.cells,
      maxH: g.maxH,
      className: g.className,
      nl,
      confidence: g.confidence,
      userOverride: g.userOverride,
      photoUrl: g.cropKey ? `/api/dashboard/terrain-crops/${sn}/${g.cropKey}.jpg` : null,
      modelFile: g.modelFile,
      sizeOverride: g.sizeOverride,
      heightOverride: g.heightOverride,
      zOffset: g.zOffset,
      xOffset: g.xOffset,
      yOffset: g.yOffset,
      rotationDeg: g.rotationDeg,
    };
  });
  res.json({ clusters });
});

// GET /api/dashboard/terrain-crops/:sn/:file — cluster-crop-foto. sn-regex +
// bestandsnaam-whitelist (alleen cijfers/komma's/mintekens + ".jpg") is de
// path-traversal-guard — geen DB-lookup nodig om de bytes te serveren.
dashboardRouter.get('/terrain-crops/:sn/:file', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, file } = req.params;
  // 't'-prefix hoort bij tegel-sleutels (clusterObjects knipt grote
  // componenten op); zonder die letter kregen alle tegelfoto's een 400.
  if (!/^LFI[A-Z]\d+$/.test(sn) || !/^t?[0-9,-]+\.jpg$/.test(file)) {
    res.status(400).json({ error: 'invalid path' }); return;
  }
  const dir = path.resolve(process.env.STORAGE_PATH ?? './storage', 'terrain');
  const filePath = path.join(dir, 'crops', sn, file);
  if (!fs.existsSync(filePath)) { res.status(404).json({ error: T`foto niet gevonden` }); return; }
  res.type('image/jpeg').send(fs.readFileSync(filePath));
});

// ── Custom 3D-modellen (objectherkenning: eigen GLB's) ──────────────────────
// Bibliotheek in STORAGE_PATH/models/custom/. Naam-whitelist is de
// path-traversal-guard; magic-check weert niet-GLB uploads.
const CUSTOM_MODELS_DIR = () => path.resolve(process.env.STORAGE_PATH ?? './storage', 'models', 'custom');

dashboardRouter.get('/terrain-models', (_req: Request, res: Response) => {
  const dir = CUSTOM_MODELS_DIR();
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.glb')).sort() : [];
  res.json({ models: files });
});

dashboardRouter.get('/terrain-models/:file', (req: Request, res: Response) => {
  const T = reqT(req);
  const { file } = req.params;
  if (!/^[a-z0-9_-]{1,40}\.glb$/.test(file)) { res.status(400).json({ error: 'invalid name' }); return; }
  const fp = path.join(CUSTOM_MODELS_DIR(), file);
  if (!fs.existsSync(fp)) { res.status(404).json({ error: T`model niet gevonden` }); return; }
  res.type('model/gltf-binary').send(fs.readFileSync(fp));
});

dashboardRouter.post(
  '/terrain-models/upload',
  express.raw({ type: 'application/octet-stream', limit: '15mb' }),
  (req: Request, res: Response) => {
    const T = reqT(req);
    const naamRaw = String(req.query.name ?? '');
    const naam = naamRaw.toLowerCase().replace(/\.glb$/, '').replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
    if (!naam) { res.status(400).json({ error: T`naam vereist` }); return; }
    const body = req.body as Buffer;
    // GLB magic: 'glTF' (0x676c5446)
    if (!Buffer.isBuffer(body) || body.length < 12 || body.toString('ascii', 0, 4) !== 'glTF') {
      res.status(400).json({ error: T`geen geldig GLB-bestand` }); return;
    }
    const dir = CUSTOM_MODELS_DIR();
    fs.mkdirSync(dir, { recursive: true });
    const file = `${naam}.glb`;
    fs.writeFileSync(path.join(dir, file), body);
    res.json({ ok: true, file });
  },
);

// POST /api/dashboard/terrain-clusters/:sn/:key/model — kies (of wis) het
// custom 3D-model voor het hele object (alle tegels van de groep).
dashboardRouter.post('/terrain-clusters/:sn/:key/model', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, key } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const file = (req.body ?? {}).file as string | null | undefined;
  if (file != null) {
    if (!/^[a-z0-9_-]{1,40}\.glb$/.test(file) || !fs.existsSync(path.join(CUSTOM_MODELS_DIR(), file))) {
      res.status(400).json({ error: T`onbekend model` }); return;
    }
  }
  const rows = terrainClusterRepo.findBySn(sn);
  if (!rows.some((r) => r.cluster_key === key)) { res.status(404).json({ error: T`cluster niet gevonden` }); return; }
  const keys = groupKeysFor(rows, key);
  for (const k of keys) terrainClusterRepo.setModelFile(sn, k, file ?? null);
  res.json({ ok: true, updated: keys.length });
});

// POST /api/dashboard/terrain-clusters/:sn/:key/display — weergave-overrides
// (voetafdruk/hoogte/z-verschuiving) voor het hele object; null = automatisch.
dashboardRouter.post('/terrain-clusters/:sn/:key/display', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, key } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const b = (req.body ?? {}) as { size?: unknown; height?: unknown; zOffset?: unknown };
  const clamp = (v: unknown, lo: number, hi: number): number | null => {
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : null;
  };
  const size = clamp(b.size, 0.3, 10);
  const height = clamp(b.height, 0.2, 5);
  const z = clamp(b.zOffset, -1.5, 1.5);
  const bx = (b as { xOffset?: unknown }).xOffset;
  const by = (b as { yOffset?: unknown }).yOffset;
  const x = clamp(bx, -30, 30);
  const y = clamp(by, -30, 30);
  // Rotatie om de Z-as in graden; genormaliseerd naar [0, 360).
  const rotRaw = clamp((b as { rotationDeg?: unknown }).rotationDeg, -360, 360);
  const rot = rotRaw == null ? null : ((rotRaw % 360) + 360) % 360;
  const rows = terrainClusterRepo.findBySn(sn);
  if (!rows.some((r) => r.cluster_key === key)) { res.status(404).json({ error: T`cluster niet gevonden` }); return; }
  const keys = groupKeysFor(rows, key);
  for (const k of keys) terrainClusterRepo.setDisplay(sn, k, size, height, z, x, y, rot);
  res.json({ ok: true, updated: keys.length });
});

// POST /api/dashboard/terrain-models/:file/rename — geüpload model hernoemen;
// alle objecten die het gebruiken verwijzen daarna naar de nieuwe naam.
dashboardRouter.post('/terrain-models/:file/rename', (req: Request, res: Response) => {
  const T = reqT(req);
  const { file } = req.params;
  if (!/^[a-z0-9_-]{1,40}\.glb$/.test(file)) { res.status(400).json({ error: 'invalid name' }); return; }
  const naamRaw = String((req.body ?? {}).name ?? '');
  const naam = naamRaw.toLowerCase().replace(/\.glb$/, '').replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
  if (!naam) { res.status(400).json({ error: T`naam vereist` }); return; }
  const dir = CUSTOM_MODELS_DIR();
  const oudPad = path.join(dir, file);
  if (!fs.existsSync(oudPad)) { res.status(404).json({ error: T`model niet gevonden` }); return; }
  const nieuwFile = `${naam}.glb`;
  if (nieuwFile !== file && fs.existsSync(path.join(dir, nieuwFile))) {
    res.status(409).json({ error: T`naam bestaat al` }); return;
  }
  fs.renameSync(oudPad, path.join(dir, nieuwFile));
  terrainClusterRepo.renameModelFile(file, nieuwFile);
  res.json({ ok: true, file: nieuwFile });
});

// POST /api/dashboard/terrain-clusters/:sn/add — handmatig object toevoegen
// op een aangeklikte plek. Sleutel krijgt een 'm'-prefix; runRecognition's
// opruiming spaart die (handmatige objecten hebben geen voxel-cluster als
// bestaansbewijs) en de herkenning classificeert ze nooit (user_override).
dashboardRouter.post('/terrain-clusters/:sn/add', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const body = (req.body ?? {}) as { x?: unknown; y?: unknown; className?: unknown; size?: unknown };
  const x = Number(body.x), y = Number(body.y);
  const className = body.className as string;
  const size = Math.min(Math.max(Number(body.size) || 1, 0.3), 6); // voetafdruk in m
  const height = Math.min(Math.max(Number((body as { height?: unknown }).height) || 0.5, 0.2), 4); // m
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 500 || Math.abs(y) > 500) {
    res.status(400).json({ error: 'invalid coords' }); return;
  }
  if (!LABELS.some((l) => l.prompt === className)) {
    res.status(400).json({ error: T`onbekende className` }); return;
  }
  // sleutel raster-stabiel op 10cm zodat dubbel klikken op dezelfde plek
  // hetzelfde object bijwerkt i.p.v. een tweede toe te voegen
  const key = `m${Math.round(x * 10)},${Math.round(y * 10)}`;
  terrainClusterRepo.upsert({
    mower_sn: sn, cluster_key: key, cx: x, cy: y,
    min_x: x - size / 2, min_y: y - size / 2, max_x: x + size / 2, max_y: y + size / 2,
    cells: 1, max_h: height,
    class_name: className, confidence: null, crop_file: null,
  });
  terrainClusterRepo.setOverride(sn, key, className, key);
  res.json({ ok: true, key });
});

// POST /api/dashboard/terrain-clusters/:sn/:key/override — handmatige
// correctie van de classificatie. className moet in LABELS voorkomen, of
// null om de override weer te wissen (model-classificatie herneemt het dan).
dashboardRouter.post('/terrain-clusters/:sn/:key/override', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, key } = req.params;
  if (!/^LFI[A-Z]\d+$/.test(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const className = (req.body ?? {}).className as string | null | undefined;
  // '__none__' = door de gebruiker afgewezen detectie: blijft als override in
  // de DB staan (zodat her-classificatie hem niet laat herleven) maar wordt
  // uit elke weergave gefilterd.
  if (className !== null && className !== '__none__' && !LABELS.some((l) => l.prompt === className)) {
    res.status(400).json({ error: T`onbekende className` }); return;
  }
  const rows = terrainClusterRepo.findBySn(sn);
  if (!rows.some((r) => r.cluster_key === key)) {
    res.status(404).json({ error: T`cluster niet gevonden` }); return;
  }
  // Correctie geldt voor het hele object: alle tegels van dezelfde groep.
  const keys = groupKeysFor(rows, key);
  // Tag alle tegels van deze correctie met dezelfde override_group (de
  // aangeklikte sleutel): twee losse correcties van dezelfde klasse vlak bij
  // elkaar (bv. twee bloempotten op 1 m) blijven zo twee objecten.
  for (const k of keys) terrainClusterRepo.setOverride(sn, k, className ?? null, className != null ? key : null);
  res.json({ ok: true, updated: keys.length });
});

// GET /api/dashboard/planned-path/:sn — planned mowing path
// Requests via MQTT: {get_map_plan_path: {map_name: "all"}}
// Response cached from get_map_plan_path_respond
// Returns array of sub-paths, each being an array of {x, y} local meter points
const plannedPathCache = new Map<string, Array<{ id: string; points: Array<{ x: number; y: number }> }>>();

dashboardRouter.get('/planned-path/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const cached = plannedPathCache.get(sn);
  // Cloud-identiek: NOOIT proactief commando's sturen naar de maaier.
  // get_map_plan_path verstoorde mapping sessies (add_scan_map) doordat
  // het continu gepolld werd en de maaier uit mapping mode haalde.
  res.json({ paths: cached && cached.length > 0 ? cached : [] });
});

/** Parse and cache planned path from MQTT respond or file */
export function handlePlannedPathRespond(sn: string, data: Record<string, unknown>): void {
  try {
    const paths = parsePlannedPathJson(data);
    plannedPathCache.set(sn, paths);
    console.log(`[PLAN-PATH] Cached ${paths.length} sub-paths for ${sn}`);
  } catch (err) {
    console.error(`[PLAN-PATH] Parse error:`, err);
  }
}

// GET /api/dashboard/preview-path/:sn — preview cover path
// Requests via MQTT: {get_preview_cover_path: {map_name: "all"}}
// Response cached from get_preview_cover_path_respond (via our broker intercept)
const previewPathCache = new Map<string, Array<{ id: string; points: Array<{ x: number; y: number }> }>>();
const previewPathMetaCache = new Map<string, { source: 'mower'; cachedAt: number }>();
// What the cached preview was generated FOR (map_ids / direction / polygon), so
// a refresh for a different zone can tell "the mower gave me the old file" from
// "the same zone plans the same way again".
const previewPathRequestCache = new Map<string, string>();

dashboardRouter.get('/preview-path/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const cached = previewPathCache.get(sn);
  const meta = previewPathMetaCache.get(sn);
  res.json({
    paths: cached && cached.length > 0 ? cached : [],
    source: cached && cached.length > 0 ? (meta?.source ?? 'cache') : 'none',
    cachedAt: meta?.cachedAt,
    ageMs: meta ? Date.now() - meta.cachedAt : undefined,
  });
});

/**
 * Decode a get_preview_cover_path_respond / get_map_plan_path_respond `value`
 * into the raw path object (e.g. {"1":{"0":"x y,x y,..."}}).
 *
 * Stock mqtt_node returns the file as a byte array under `value.data`
 * (List<int> → UTF-8 → JSON — confirmed in the Novabot app, blutter v2.4.0).
 * Our extended_commands.py backchannel returns the parsed object directly.
 * Handle both shapes.
 */
function decodePreviewCoverValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (Array.isArray(v.data)) {
    try {
      const json = Buffer.from(v.data as number[]).toString('utf-8');
      const parsed = JSON.parse(json);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return v;
}

export function handlePreviewPathRespond(sn: string, data: Record<string, unknown>): void {
  try {
    const paths = parsePlannedPathJson(data);
    previewPathCache.set(sn, paths);
    previewPathMetaCache.set(sn, { source: 'mower', cachedAt: Date.now() });
    console.log(`[PREVIEW-PATH] Cached ${paths.length} sub-paths for ${sn}`);
  } catch (err) {
    console.error(`[PREVIEW-PATH] Parse error:`, err);
  }
}

function storedCoveragePlannerRadius(sn: string) {
  return selectCoveragePlannerRadius(deviceSettingsRepo.findBySn(sn));
}

// GET /api/dashboard/coverage-planner-radius/:sn - persisted planner radius
// used by the mower's coverage planner.
dashboardRouter.get('/coverage-planner-radius/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const selected = storedCoveragePlannerRadius(sn);
  res.json({
    ok: true,
    radius: selected.radius,
    source: selected.source,
    defaultRadius: DEFAULT_COVERAGE_PLANNER_RADIUS,
    min: MIN_COVERAGE_PLANNER_RADIUS,
    max: MAX_COVERAGE_PLANNER_RADIUS,
  });
});

// PUT /api/dashboard/coverage-planner-radius/:sn - store the radius and
// dispatch an extended command so OpenNova firmware writes
// coverage_planner_params.yaml on the mower.
dashboardRouter.put('/coverage-planner-radius/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const body = (req.body ?? {}) as { radius?: unknown; force?: unknown; applyToMower?: unknown; apply_to_mower?: unknown };
  const radius = parseCoveragePlannerRadius(body.radius);
  if (radius === null) {
    res.status(400).json({ ok: false, error: coveragePlannerRadiusError(reqT(req)) });
    return;
  }

  if (rejectUnlessOpenNova(sn, req, res, M`De coverage-planner radius`)) return;
  const formatted = formatCoveragePlannerRadius(radius);
  if (!deviceCache.has(sn)) deviceCache.set(sn, new Map());
  deviceCache.get(sn)!.set(COVERAGE_PLANNER_RADIUS_KEY, formatted);
  deviceSettingsRepo.upsert(sn, COVERAGE_PLANNER_RADIUS_KEY, formatted);
  forwardToDashboard(sn, new Map([[COVERAGE_PLANNER_RADIUS_KEY, formatted]]));

  const shouldApplyToMower = (body.applyToMower ?? body.apply_to_mower) !== false;
  if (shouldApplyToMower) {
    publishExtendedCommand(sn, {
      set_coverage_planner_radius: {
        radius,
        force: body.force === true,
      },
    });
  }

  res.json({
    ok: true,
    radius,
    key: COVERAGE_PLANNER_RADIUS_KEY,
    mowerCommand: shouldApplyToMower ? 'sent' : 'skipped',
  });
});

// POST /api/dashboard/native-preview-path/:sn — removed from the standard
// server. Keep an explicit 410 so stale browser bundles or old admin pages
// reveal themselves instead of silently looking like a valid mower preview.
dashboardRouter.post('/native-preview-path/:sn', (_req: Request, res: Response) => {
  res.status(410).json({
    ok: false,
    source: 'removed',
    error: 'native coverage preview has been removed; use /api/dashboard/refresh-preview-path/:sn for mower-generated preview',
  });
});

// ── SAFETY: never trigger generate_preview_cover_path while a coverage
// task is active. De maaier antwoordt dan met error 128 ("Cannot preview
// when cover task working!!!") en breekt de huidige maai-sessie af. Dit
// werd eens uitgelokt door een race tussen de app's idle-refresh effect en
// een reconnect waardoor activity kort op 'idle' stond. Server-side guard
// voorkomt dat nu hard, ongeacht wat de app verstuurt.
function isCoverageActive(sn: string): boolean {
  const sensors = deviceCache.get(sn);
  if (!sensors) return false;
  const msg = sensors.get('msg') ?? '';
  const batteryState = (sensors.get('battery_state') ?? '').toUpperCase();
  // The mower only error-128s a generate_preview while a coverage task is
  // ACTUALLY working (or paused). A charging / docked / idle / finished mower is
  // safe to preview — even when it still reports its LAST "Mode:COVERAGE" +
  // task_mode:1 long after the task ended. That lingering state (e.g. parked on
  // the dock at "Work: FINISHED", work_status:Ready) was the source of the
  // false-positive "coverage task active" 409s ("Couldn't compute the path"), so
  // we no longer infer active-ness from task_mode / work_status / Mode:COVERAGE —
  // only from a live working Work: state.
  if (batteryState === 'CHARGING' || batteryState === 'FULL') return false;
  // Case-sensitive "Work:" so it ignores the lower-case "Prev work:" field in the
  // same msg; \s* so "Work:RUNNING" and "Work: RUNNING" both match.
  return /Work:\s*(RUNNING|COVERING|NAVIGATING|MOVING|AVOIDING|BOUNDARY_COVERING|PAUSE)/.test(msg);
}

// POST /api/dashboard/refresh-preview-path/:sn
// Server-side trigger: stuurt generate_preview_cover_path naar mqtt_node,
// wacht kort, vraagt daarna via onze extended_commands backchannel de JSON
// (die we NIET via mqtt_node kunnen ophalen vanwege de buffer overflow bug).
// Vult previewPathCache. Retourneert de parsed paths.
//
// Wordt o.a. aangeroepen door de OpenNova app zodra de user een maai-sessie
// voorbereidt, zodat de echte preview lijntjes getoond worden i.p.v. de
// default rechte strepen in de richting van path_direction.
dashboardRouter.post('/refresh-preview-path/:sn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const body = (req.body ?? {}) as {
    map_ids?: number | number[];
    cov_direction?: number;
    specify_direction?: boolean;
    // Custom polygon (pattern shape or edge-offset boundary). When given, the
    // preview is generated for this polygon via SPECIFIED_AREA instead of a
    // saved map — so pattern/offset previews actually render.
    polygon_area?: Array<{ latitude: number; longitude: number }>;
    cov_mode?: number;
  };
  const mapIds = body.map_ids ?? 1;
  const polygonArea = Array.isArray(body.polygon_area) && body.polygon_area.length >= 3
    ? body.polygon_area
    : undefined;
  const rawCovDirection = typeof body.cov_direction === 'number' ? body.cov_direction : undefined;
  const rawSpecifyDirection = typeof body.specify_direction === 'boolean' ? body.specify_direction : undefined;

  let covDirection: number | undefined;
  if (rawSpecifyDirection !== false && rawCovDirection !== undefined && rawCovDirection >= 0) {
    const normalizedDirection = Math.round(rawCovDirection);
    if (!Number.isFinite(normalizedDirection) || normalizedDirection > 180) {
      res.status(400).json({ ok: false, error: 'cov_direction must be between 0 and 180 degrees' });
      return;
    }
    covDirection = normalizedDirection;
  } else if (rawSpecifyDirection === true) {
    res.status(400).json({ ok: false, error: 'specify_direction requires cov_direction between 0 and 180 degrees' });
    return;
  }

  if (!isDeviceOnline(sn)) {
    res.status(503).json({ ok: false, error: T`apparaat offline` });
    return;
  }

  // HARD GUARD — generate_preview_cover_path during an active coverage
  // task crashes the session with error 128 on the mower. Never send it.
  if (isCoverageActive(sn)) {
    console.log(`[PREVIEW-REFRESH] BLOCKED for ${sn} — coverage task active (would trigger error 128)`);
    const paths = previewPathCache.get(sn) ?? [];
    const meta = previewPathMetaCache.get(sn);
    res.status(409).json({
      ok: false,
      source: 'cache',
      error: T`Er loopt een maaitaak: generate_preview zou de maaier error 128 geven`,
      paths,
      count: paths.length,
      cachedAt: meta?.cachedAt,
      ageMs: meta ? Date.now() - meta.cachedAt : undefined,
    });
    return;
  }

  try {
    const startedAt = Date.now();
    const {
      publishToDevice,
      publishToExtended,
      onExtendedResponse,
      offExtendedResponse,
      onDeviceResponse,
      offDeviceResponse,
    } = await import('../mqtt/mapSync.js');

    // 1. Trigger preview generation. The coverage planner is single-threaded: a
    // generate fired while a previous one is still planning returns result:1
    // ("couldn't compute the path"). Retry a few times with a FRESH cmd_num (the
    // firmware dedups on cmd_num, so a same-number retry is silently ignored) and
    // a short backoff so the planner can free up — this is what makes the preview
    // reliable on the first press instead of needing 2-3 tries.
    const genBase: Record<string, unknown> = {};
    if (polygonArea) {
      // SPECIFIED_AREA: plan the preview over the supplied polygon (pattern/offset).
      genBase.cov_mode = body.cov_mode ?? 1;
      genBase.polygon_area = polygonArea;
    } else {
      genBase.map_ids = mapIds;
    }
    if (covDirection !== undefined) genBase.cov_direction = covDirection;
    if (rawSpecifyDirection !== undefined && covDirection !== undefined) {
      genBase.specify_direction = rawSpecifyDirection;
    }

    const MAX_GEN_ATTEMPTS = 3;
    const GEN_RETRY_BACKOFF_MS = Number(process.env.PREVIEW_GEN_RETRY_BACKOFF_MS ?? 1500);
    let cmdNum = 0;
    let generateAckMs = 0;
    let ack: { ok: boolean; error?: string; timeout?: boolean } = { ok: false };
    for (let attempt = 1; attempt <= MAX_GEN_ATTEMPTS; attempt++) {
      cmdNum = (Date.now() & 0x7fffffff) + attempt; // fresh per attempt — firmware dedups on cmd_num
      const genPayload: Record<string, unknown> = { ...genBase, cmd_num: cmdNum };
      const generateAck = new Promise<{ ok: boolean; error?: string; timeout?: boolean }>((resolve) => {
        const timer = setTimeout(() => {
          offDeviceResponse(sn, handler);
          resolve({ ok: true, timeout: true });
        }, 6000);
        const handler = (data: Record<string, unknown>) => {
          const wrapped = data.type === 'generate_preview_cover_path_respond'
            ? data.message
            : data['generate_preview_cover_path_respond'];
          if (!wrapped || typeof wrapped !== 'object') return;
          clearTimeout(timer);
          offDeviceResponse(sn, handler);
          const resp = wrapped as { result?: number; error?: string; msg?: string };
          if (resp.result === 0 || resp.result === undefined) {
            resolve({ ok: true });
          } else {
            resolve({ ok: false, error: resp.error ?? resp.msg ?? `generate_preview_cover_path result ${resp.result}` });
          }
        };
        onDeviceResponse(sn, handler);
      });

      const ackStartedAt = Date.now();
      publishToDevice(sn, { generate_preview_cover_path: genPayload });
      console.log(`[PREVIEW-REFRESH] generate_preview_cover_path sent to ${sn} (attempt ${attempt}/${MAX_GEN_ATTEMPTS}): ${JSON.stringify(genPayload)}`);

      // 2. Match the stock app ordering: wait for generate_preview_cover_path_respond
      // before asking for get_preview_cover_path. A dropped ack (timeout) is treated
      // as success and we try the file anyway (preserves the previous fallback).
      ack = await generateAck;
      generateAckMs = Date.now() - ackStartedAt;
      if (ack.ok) break;
      console.warn(`[PREVIEW-REFRESH] generate failed for ${sn} (attempt ${attempt}/${MAX_GEN_ATTEMPTS}): ${ack.error} — ${attempt < MAX_GEN_ATTEMPTS ? 'retrying after backoff (planner likely busy)' : 'giving up'}`);
      if (attempt < MAX_GEN_ATTEMPTS) await new Promise((r) => setTimeout(r, GEN_RETRY_BACKOFF_MS));
    }
    if (!ack.ok) {
      res.status(502).json({
        ok: false,
        source: 'mower',
        error: ack.error ?? T`Genereren van de preview mislukt`,
        cmd_num: cmdNum,
        generateAckMs,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    if (ack.timeout) {
      console.warn(`[PREVIEW-REFRESH] generate_preview_cover_path ack timeout for ${sn}; trying preview file anyway`);
    }

    // 3. Fetch the preview path content.
    //
    // Stock firmware has NO extended_commands.py backchannel, so we fetch it
    // exactly the way the real Novabot app does (verified in blutter v2.4.0):
    // a plain-MQTT get_preview_cover_path, decoding the byte-array `value.data`
    // response. This is what makes the preview work on stock firmware at all.
    //
    // OpenNova/custom firmware keeps the extended_commands.py backchannel, which
    // reads the file in Python and sidesteps the stock mqtt_node buffer overflow
    // that triggers on very large preview files (>~8 KB serialised byte-by-byte).
    const fetchStartedAt = Date.now();
    const isOpenNova = getMowerFileCapability(sn).isOpenNova;
    const fetchPreviewContent = () => new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        offExtendedResponse(sn, extHandler);
        offDeviceResponse(sn, devHandler);
        resolve(null);
      // 15s (> the broker app-path budget of 10s in broker.ts) — a large preview
      // path serialises byte-by-byte and can take 8-10s; an 8s cap timed out the
      // dashboard refresh while the app path (10s) still succeeded.
      }, 15000);

      // Stock firmware: plain-MQTT get_preview_cover_path_respond. The mower may
      // wrap it as {type, message} (charger-style) or {get_preview_cover_path_respond}
      // (mower-style) — accept both, then decode the byte-array value.
      const devHandler = (data: Record<string, unknown>) => {
        const wrapped = data.type === 'get_preview_cover_path_respond'
          ? data.message
          : data['get_preview_cover_path_respond'];
        if (!wrapped || typeof wrapped !== 'object') return;
        clearTimeout(timer);
        offDeviceResponse(sn, devHandler);
        const resp = wrapped as { result?: number; value?: unknown };
        resolve(resp.result === 0 || resp.result === undefined ? decodePreviewCoverValue(resp.value) : null);
      };

      // OpenNova/custom firmware: extended_commands.py backchannel.
      const extHandler = (data: Record<string, unknown>) => {
        const resp = data['get_preview_cover_path_respond'] as { result?: number; value?: unknown } | undefined;
        if (!resp) return;
        clearTimeout(timer);
        offExtendedResponse(sn, extHandler);
        resolve(resp.result === 0 || resp.result === undefined ? decodePreviewCoverValue(resp.value) : null);
      };

      if (isOpenNova) {
        onExtendedResponse(sn, extHandler);
        publishToExtended(sn, { get_preview_cover_path: { map_name: 'all' } });
      } else {
        onDeviceResponse(sn, devHandler);
        publishToDevice(sn, { get_preview_cover_path: { map_name: 'all' } });
      }
    });

    // The generate ack says "accepted", not "written": the planner is still
    // producing the file when the ack lands, and a get right behind it hands
    // back the PREVIOUS preview. Seen as "half the time the old zone's path
    // shows up" (#128). So: while the fetched file equals what we already had,
    // give the planner a moment and read again. A genuinely identical plan
    // (same zone, same direction, deterministic planner) just costs the retries.
    const requestKey = JSON.stringify(genBase);
    const sameRequestAsCached = previewPathRequestCache.get(sn) === requestKey;
    const previousKey = sameRequestAsCached ? null : JSON.stringify(previewPathCache.get(sn) ?? []);
    const MAX_FETCH_ATTEMPTS = 4;
    const FETCH_RETRY_MS = Number(process.env.PREVIEW_FETCH_RETRY_MS ?? 1500);
    let content: Record<string, unknown> | null = null;
    for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
      content = await fetchPreviewContent();
      if (!content) break;
      handlePreviewPathRespond(sn, content);
      const gotKey = JSON.stringify(previewPathCache.get(sn) ?? []);
      if (previousKey === null || gotKey !== previousKey || previousKey === '[]') break;
      if (attempt < MAX_FETCH_ATTEMPTS) {
        console.log(`[PREVIEW-REFRESH] ${sn}: preview file unchanged after generate (attempt ${attempt}/${MAX_FETCH_ATTEMPTS}), planner probably still writing; re-reading in ${FETCH_RETRY_MS}ms`);
        await new Promise((r) => setTimeout(r, FETCH_RETRY_MS));
      }
    }
    const fetchMs = Date.now() - fetchStartedAt;
    if (content) previewPathRequestCache.set(sn, requestKey);
    if (!content) {
      res.status(504).json({
        ok: false,
        source: 'mower',
        error: T`Ophalen van het preview-pad duurde te lang (15 s): de kaart is misschien groot of traag, of de maaier gaf het pad niet op tijd terug`,
        cmd_num: cmdNum,
        ackTimeout: ack.timeout === true,
        generateAckMs,
        fetchMs,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const paths = previewPathCache.get(sn) ?? [];
    const meta = previewPathMetaCache.get(sn);
    if (paths.length === 0) {
      console.warn(`[PREVIEW-REFRESH] Empty preview path for ${sn} after generate cmd=${cmdNum} ackTimeout=${ack.timeout === true} fetchMs=${fetchMs}`);
      res.status(502).json({
        ok: false,
        source: 'mower',
        error: T`De maaier gaf een leeg preview-pad terug`,
        paths,
        count: paths.length,
        cmd_num: cmdNum,
        ackTimeout: ack.timeout === true,
        generateAckMs,
        fetchMs,
        durationMs: Date.now() - startedAt,
        cachedAt: meta?.cachedAt,
      });
      return;
    }
    res.json({
      ok: true,
      source: 'mower',
      paths,
      count: paths.length,
      cmd_num: cmdNum,
      ackTimeout: ack.timeout === true,
      generateAckMs,
      fetchMs,
      durationMs: Date.now() - startedAt,
      cachedAt: meta?.cachedAt,
    });
  } catch (err) {
    console.error(`[PREVIEW-REFRESH] Error:`, err);
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// POST /api/dashboard/refresh-plan-path/:sn — zelfde patroon voor live plan path.
// Gebruik tijdens mowing als je de echte paden (niet de preview) wil ophalen.
dashboardRouter.post('/refresh-plan-path/:sn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!isDeviceOnline(sn)) {
    res.status(503).json({ ok: false, error: T`apparaat offline` });
    return;
  }
  try {
    const {
      publishToDevice, onDeviceResponse, offDeviceResponse,
      publishToExtended, onExtendedResponse, offExtendedResponse,
    } = await import('../mqtt/mapSync.js');
    // Stock firmware: plain-MQTT get_map_plan_path (like the app). OpenNova/custom
    // firmware: extended_commands.py backchannel (sidesteps the mqtt_node overflow
    // on large plan files). Same split as the preview fetch above.
    const isOpenNova = getMowerFileCapability(sn).isOpenNova;
    const content = await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        offExtendedResponse(sn, extHandler);
        offDeviceResponse(sn, devHandler);
        resolve(null);
      // 15s — a large plan path can take 8-10s, and the broker app-path allows 10s.
      }, 15000);
      const devHandler = (data: Record<string, unknown>) => {
        const wrapped = data.type === 'get_map_plan_path_respond'
          ? data.message
          : data['get_map_plan_path_respond'];
        if (!wrapped || typeof wrapped !== 'object') return;
        clearTimeout(timer);
        offDeviceResponse(sn, devHandler);
        const resp = wrapped as { result?: number; value?: unknown };
        resolve(resp.result === 0 || resp.result === undefined ? decodePreviewCoverValue(resp.value) : null);
      };
      const extHandler = (data: Record<string, unknown>) => {
        const resp = data['get_map_plan_path_respond'] as { result?: number; value?: unknown } | undefined;
        if (!resp) return;
        clearTimeout(timer);
        offExtendedResponse(sn, extHandler);
        resolve(resp.result === 0 || resp.result === undefined ? decodePreviewCoverValue(resp.value) : null);
      };
      if (isOpenNova) {
        onExtendedResponse(sn, extHandler);
        publishToExtended(sn, { get_map_plan_path: { map_name: 'all' } });
      } else {
        onDeviceResponse(sn, devHandler);
        publishToDevice(sn, { get_map_plan_path: { map_name: 'all' } });
      }
    });
    if (!content) {
      res.status(504).json({ ok: false, error: T`Geen antwoord met het maaipad binnen de tijd` });
      return;
    }
    handlePlannedPathRespond(sn, content);
    const paths = plannedPathCache.get(sn) ?? [];
    res.json({ ok: true, paths, count: paths.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

/** Parse {"1": {"0": "x y,x y,...", "100": "x y,..."}} format to array of sub-paths */
function parsePlannedPathJson(data: Record<string, unknown>): Array<{ id: string; points: Array<{ x: number; y: number }> }> {
  const paths: Array<{ id: string; points: Array<{ x: number; y: number }> }> = [];
  for (const mapKey of Object.keys(data)) {
    const subPaths = data[mapKey];
    if (typeof subPaths !== 'object' || !subPaths) continue;
    for (const subKey of Object.keys(subPaths as Record<string, string>)) {
      const pointsStr = (subPaths as Record<string, string>)[subKey];
      if (typeof pointsStr !== 'string') continue;
      const points = pointsStr.split(',').map(p => {
        const parts = p.trim().split(/\s+/).map(Number);
        return { x: parts[0], y: parts[1] };
      }).filter(p => !isNaN(p.x) && !isNaN(p.y));
      if (points.length >= 2) {
        paths.push({ id: `${mapKey}_${subKey}`, points });
      }
    }
  }
  return paths;
}

// POST /api/dashboard/sensor-override/:sn — manually set sensor values (for local preferences)
// Writes to both in-memory cache (instant) AND device_settings DB (persistent across restarts).
dashboardRouter.post('/sensor-override/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const overrides = req.body as Record<string, string>;
  if (!overrides || typeof overrides !== 'object') { res.status(400).json({ error: 'body required' }); return; }
  const cache = deviceCache.get(sn);
  if (!cache) { deviceCache.set(sn, new Map()); }
  const snCache = deviceCache.get(sn)!;
  for (const [k, v] of Object.entries(overrides)) {
    snCache.set(k, String(v));
    // Persist to DB so settings survive container restart
    deviceSettingsRepo.upsert(sn, k, String(v));
  }
  res.json({ ok: true });
});

// GET /api/dashboard/device-settings/:sn — read the user's SAVED settings
// (device_settings table, written by the sensor-override POST above). The app's
// Mower Settings screen reads these as the source of truth because the mower
// firmware does NOT persist set_para_info over a reconnect — it reverts to
// provisioning defaults, so the LIVE sensor frame can't be trusted to reflect
// what the user actually chose. Returns a flat key->value map.
dashboardRouter.get('/device-settings/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const rows = deviceSettingsRepo.findBySn(sn);
  const settings: Record<string, string> = {};
  for (const r of rows) settings[r.key] = r.value;
  res.json({ ok: true, settings });
});

// GET /api/dashboard/logs — recente MQTT log entries
dashboardRouter.get('/logs', (_req: Request, res: Response) => {
  res.json({ logs: getRecentLogs() });
});

// POST /api/dashboard/maps/:sn/request — handmatig kaarten opvragen van maaier via MQTT
dashboardRouter.post('/maps/:sn/request', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  requestMapList(sn);
  res.json({ ok: true, message: T`get_map_list gestuurd naar ${sn}` });
});

// POST /api/dashboard/maps/:sn/request-outline — handmatig kaart outline opvragen
dashboardRouter.post('/maps/:sn/request-outline', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { mapId } = req.body as { mapId?: string };
  if (!mapId) {
    res.status(400).json({ error: T`mapId is vereist` });
    return;
  }
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  requestMapOutline(sn, mapId);
  res.json({ ok: true, message: T`get_map_outline gestuurd naar ${sn} voor kaart ${mapId}` });
});

// GET /api/dashboard/maps/:sn/auto-pull — stand van het automatisch ophalen van
// de kaart uit de maaier (services/mapPull.ts): waiting | pulling | done | empty.
dashboardRouter.get('/maps/:sn/auto-pull', (req: Request, res: Response) => {
  res.json({ state: autoPullState(req.params.sn) });
});

// POST /api/dashboard/maps/:sn — nieuwe kaart aanmaken (getekend op dashboard)
// Accepteert lokale meters {x,y} direct (dashboard converteert GPS→lokaal zelf)
// OF GPS {lat,lng} voor backwards compatibility (wordt geconverteerd)
// ── Centrale firmware-gate ────────────────────────────────────────────────
// Alles wat via novabot/extended/<SN> loopt (write_map_files, sync_map,
// set_*-instellingen, start_edge_cut, reanchor_pos, ...) bestaat alleen op
// OpenNova custom firmware. Op stock is zo'n commando een stille no-op, en
// erger: routes die eerst de DB schreven lieten server en maaier uiteenlopen
// (GH #115: getekend gebied → Error 118; LoRa-cache, seam-fix, planner-radius,
// kaart-offset idem). Daarom één gate, vóór elke DB-schrijf, met één contract:
// 409 + reason 'unsupported_firmware' + msgKey 'requiresOpenNovaFirmware'.
// Demo-modus heeft geen maaier en blijft vrij. Live sw_version telt als fallback
// zodat een net geflashte maaier niet op een verouderde DB-rij wordt geweigerd.
// `what` is a Msg so each reader gets the refused action in their own language.
function rejectUnlessOpenNova(sn: string, req: Request, res: Response, what: Msg): boolean {
  if (isDemoMode(sn) || isOpenNovaMower(sn, deviceCache.get(sn))) return false;
  const T = reqT(req);
  const action = renderMsg(langOf(req), what);
  res.status(409).json({
    ok: false,
    reason: UNSUPPORTED_FIRMWARE_REASON,
    msgKey: UNSUPPORTED_FIRMWARE_MSG_KEY,
    error: T`${action} vereist OpenNova custom firmware; stock firmware kan dit commando niet ontvangen.`,
  });
  return true;
}

dashboardRouter.post('/maps/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { mapName, mapArea, mapType } = req.body as {
    mapName?: string;
    mapArea?: Array<{ x?: number; y?: number; lat?: number; lng?: number }>;
    mapType?: string;
  };

  // Een kanaal is een lijn tussen twee gebieden; een vlak heeft 3 punten nodig.
  const minPoints = mapType === 'unicom' ? 2 : 3;
  if (!mapArea || !Array.isArray(mapArea) || mapArea.length < minPoints) {
    res.status(400).json({ error: T`mapArea met minimaal ${minPoints} punten is vereist` });
    return;
  }
  if (rejectUnlessOpenNova(sn, req, res, M`Een gebied tekenen`)) return;

  // Detecteer of input lokale meters of GPS is
  const isLocal = mapArea[0] && 'x' in mapArea[0] && mapArea[0].x !== undefined;
  let localPoints: LocalPoint[];

  if (isLocal) {
    localPoints = mapArea.map(p => ({ x: p.x!, y: p.y! }));
  } else {
    // GPS input — converteer naar lokaal
    const chargerGps = mapRepo.getChargerGps(sn);
    if (!chargerGps) {
      res.status(400).json({ error: T`Positie van het laadstation onbekend: plaats eerst het laadstation op de kaart` });
      return;
    }
    const anchor = getPhotoDockPose(sn) ?? getPolygonAnchor(sn);
    if (!anchor) { res.status(409).json({ error: T`Een eenduidig dockanker is vereist voor GPS-coördinaten.` }); return; }
    localPoints = mapArea.map(p => { const point = gridGpsToLocal({ lat: p.lat!, lng: p.lng! }, chargerGps); const offset = mapRepo.getPolygonOffset(sn); return { x: point.x + anchor.x - offset.x, y: point.y + anchor.y - offset.y }; });
  }

  const bounds = {
    minX: Math.min(...localPoints.map(p => p.x)),
    maxX: Math.max(...localPoints.map(p => p.x)),
    minY: Math.min(...localPoints.map(p => p.y)),
    maxY: Math.max(...localPoints.map(p => p.y)),
  };

  const typeSlug = mapType && ['work', 'obstacle', 'unicom'].includes(mapType) ? mapType : 'work';
  const mapId = `dashboard_${typeSlug}_${Date.now()}`;

  // Canonieke firmware-naam meteen vastleggen: zonder `mapN` / `mapAtomapB_K_unicom`
  // valt een getekend kanaal uit de ZIP (generateMapZipFromDb matcht op die naam)
  // en krijgt een gebied pas bij ZIP-generatie een slot. Namen volgen uit de
  // geometrie, dus weigeren als ze niet af te leiden zijn.
  // Lege naam = geen alias: dan blijft de canonieke slotnaam de weergavenaam,
  // die maaier, ZIP en dashboard allemaal delen.
  const alias = (mapName ?? '').trim() || null;
  const naming = canonicalForDrawnMap(sn, typeSlug as 'work' | 'obstacle' | 'unicom', localPoints, alias, T);
  if (!naming.ok) {
    res.status(422).json({ ok: false, reason: 'canonical_name_underivable', error: naming.error });
    return;
  }
  // Een opnieuw getekend to-charge kanaal vervangt het oude (canonical is uniek).
  if (naming.replaces) mapRepo.deleteByIdAndMower(naming.replaces, sn);

  // Een to-charge kanaal wordt genormaliseerd opgeslagen (laadstation als eerste
  // punt, zoals de firmware het schrijft); de naamgeving levert dan de punten.
  const storedPoints = naming.points ?? localPoints;
  const storedBounds = naming.points
    ? {
        minX: Math.min(...storedPoints.map(p => p.x)),
        maxX: Math.max(...storedPoints.map(p => p.x)),
        minY: Math.min(...storedPoints.map(p => p.y)),
        maxY: Math.max(...storedPoints.map(p => p.y)),
      }
    : bounds;

  mapRepo.create({
    source: 'drawn',
    map_id: mapId,
    mower_sn: sn,
    map_name: alias,
    map_type: typeSlug,
    map_area: JSON.stringify(storedPoints),
    map_max_min: JSON.stringify(storedBounds),
    canonical_name: naming.canonical,
  });

  res.json({
    ok: true,
    map: {
      mapId,
      mapName: alias,
      canonicalName: naming.canonical,
      mapType: typeSlug,
      mapArea: storedPoints,
      mapMaxMin: storedBounds,
      createdAt: new Date().toISOString(),
    },
    // Niet-blokkerend: een nieuw obstakel in de uitrijbaan van het dock (Novabot-25m).
    warnings: typeSlug === 'obstacle'
      ? dockCorridorWarnings(sn, [{ canonical: naming.canonical, points: storedPoints }], T)
      : [],
  });

  // Auto-push naar maaier in de achtergrond
  autoPushMapsInBackground(sn);
});

// Preview is read-only; applying must name that exact, still-current plan.
dashboardRouter.get('/maps/:sn/repair-dock-channel', async (req: Request, res: Response) => {
  try { res.json(await repairDockChannels(req.params.sn)); }
  catch (error) { res.status(409).json({ ok: false, error: errorText(langOf(req), error) }); }
});
dashboardRouter.post('/maps/:sn/repair-dock-channel', async (req: Request, res: Response) => {
  if (typeof req.body?.planHash !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.planHash)) {
    const T = reqT(req);
    res.status(400).json({ ok: false, error: T`Vraag eerst een reparatievoorbeeld op.` }); return;
  }
  try {
    const result = await repairDockChannels(req.params.sn, req.body.planHash);
    emitMapsChanged(req.params.sn);
    res.json(result);
  } catch (error) { res.status(409).json({ ok: false, error: errorText(langOf(req), error) }); }
});

// ── Zone kopiëren van een andere maaier ───────────────────────────────────
// Spec: docs/superpowers/specs/2026-09-24-copy-zone-between-mowers-design.md
// De kopie is een getekende zone met voorgevulde geometrie: zelfde rijen,
// zelfde push (autoPushMapsInBackground), zelfde kanaal-prompt in het dashboard.
/** device_settings key prefix + slot (map0..map4): where a copied zone came from. */
const ZONE_COPY_ORIGIN_KEY = 'zone_copy:';
interface ZoneCopyBody {
  /** Marker measurement with both mowers (cm). */
  alignmentId?: string;
  /** Or: where the source dock stands, pointed on the target's map (dm). */
  dockAtB?: { x: number; y: number };
  canonical?: string;
  withObstacles?: boolean;
  name?: string;
  acceptChannel?: boolean;
  replaceCanonical?: string;
}

function zoneCopyRefusalText(refusal: NonNullable<CopyPlan['refusal']>, T: Translate): string {
  switch (refusal) {
    case 'slot_limit':
      return T`Deze maaier heeft al vijf werkgebieden (map0 t/m map4); de firmware kan er niet meer aan.`;
    case 'target_no_dock':
      return T`Het dock van deze maaier is onbekend: zet de maaier op het dock of teken eerst een dockkanaal.`;
    case 'too_far_from_dock':
      return T`De zone ligt meer dan ${DOCK_MAX_M} m van het dock; als eerste zone moet ze bij het dock liggen, anders kan er geen dockkanaal gemaakt worden.`;
    case 'dock_channel_blocked':
      return T`Er is geen vrije dockaanloop naar deze zone. Controleer obstakels en de ligging van het werkgebied.`;
  }
}

const mapMeasurements = new Map<string, { sn: string; x: number; y: number; at: number; signature: string; revision: number }>();
const mapSignature = (sn: string) => crypto.createHash('sha256').update(JSON.stringify(mapRepo.findByMowerSn(sn))).digest('hex');
dashboardRouter.get('/maps/:sn/measurement', (req: Request, res: Response) => {
  const { sn } = req.params;
  const sample = stablePosition(sn);
  // A local position measurement does not need an existing dock channel.
  // Copy preflight independently verifies the saved dock before using it.
  if (!isDeviceOnline(sn) || isFrameUnvalidated(sn) || isMowerMapOperationBusy(sn) || !sample) {
    const T = reqT(req);
    res.status(409).json({ ok: false, reason: 'measurement_unavailable', error: T`Meten vereist een gevalideerd frame en acht verse, stabiele RUNNING + RTK Fixed-posities.` }); return;
  }
  for (const [id, m] of mapMeasurements) if (Date.now() - m.at > 300_000) mapMeasurements.delete(id);
  const measurementId = crypto.randomUUID();
  mapMeasurements.set(measurementId, { sn, x: sample.x, y: sample.y, at: Date.now(), signature: mapSignature(sn), revision: getFrameRevision(sn) });
  res.json({ ok: true, ...sample, measurementId });
});

dashboardRouter.post('/maps/:sn/copy-from/:source/alignment/auto-source', (req: Request, res: Response) => {
  const { sn, source } = req.params;
  if (rejectUnlessOpenNova(source, req, res, M`Een zone kopiëren`)) return;
  const { canonical, cycleId, supervised } = req.body ?? {};
  if (typeof canonical !== 'string' || typeof cycleId !== 'string' || supervised !== true) {
    const T = reqT(req);
    res.status(400).json({ error: T`Bevestig dat je bij de bronmaaier staat en de rechte uitrit vrij is.` }); return;
  }
  try { res.json(startSourceDockCycle(cycleId, sn, source, canonical)); }
  catch (error) { res.status(409).json({ error: errorText(langOf(req), error) }); }
});

dashboardRouter.post('/maps/:sn/copy-from/:source/alignment/auto-source/:cycleId', (req: Request, res: Response) => {
  const { sn, source, cycleId } = req.params;
  const action = req.body?.action;
  if (action !== 'pulse' && action !== 'stop') { res.status(400).json({ error: 'Invalid cycle action.' }); return; }
  try { res.json(sourceDockCycle(cycleId, sn, source, action)); }
  catch (error) { res.status(409).json({ error: errorText(langOf(req), error) }); }
});

dashboardRouter.post('/maps/:sn/dock-return', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Terugkeren naar het dock`)) return;
  const { cycleId, supervised, ownDockNearby } = req.body ?? {};
  if (typeof cycleId !== 'string' || supervised !== true || ownDockNearby !== true) {
    const T = reqT(req);
    res.status(400).json({ error: T`Bevestig toezicht en dat de maaier vlak voor zijn eigen dock staat.` }); return;
  }
  try { res.json(startDockReturn(cycleId, sn)); }
  catch (error) { res.status(409).json({ error: errorText(langOf(req), error) }); }
});

dashboardRouter.post('/maps/:sn/dock-return/:cycleId', (req: Request, res: Response) => {
  const { sn, cycleId } = req.params;
  const action = req.body?.action;
  if (action !== 'pulse' && action !== 'stop') { res.status(400).json({ error: 'Invalid cycle action.' }); return; }
  try { res.json(dockReturn(cycleId, sn, action)); }
  catch (error) { res.status(409).json({ error: errorText(langOf(req), error) }); }
});

dashboardRouter.post('/maps/:sn/copy-from/:source/alignment', async (req: Request, res: Response) => {
  const { sn, source } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Een zone kopiëren`)) return;
  const { canonical, alignmentId, atSourceDock } = req.body ?? {};
  if (typeof canonical !== 'string' || atSourceDock !== true || (alignmentId !== undefined && typeof alignmentId !== 'string')) {
    const T = reqT(req);
    res.status(400).json({ ok: false, reason: 'source_dock_confirmation_required', error: T`Bevestig dat de te meten maaier stilstaat voor het gekozen bronlaadstation.` }); return;
  }
  try {
    const session = alignmentId === undefined ? await beginCopyAlignment(sn, source, canonical) : getCopyAlignment(alignmentId, sn, source, canonical);
    if (session.phase === 'ready') { res.json(session); return; }
    const side = session.phase.startsWith('source') ? 'source' : 'target';
    res.json(await captureCopyAlignment(session.alignmentId, side));
  } catch (error) {
    res.status(409).json({ ok: false, reason: 'alignment_unconfirmed', error: errorText(langOf(req), error) });
  }
});

type CopyInput = ZoneCopyBody & ({ alignmentId: string; dockAtB?: undefined } | { alignmentId?: undefined; dockAtB: { x: number; y: number } });
/** Exactly one correspondence: a marker measurement, or a pointed source dock. */
function validCopyBody(body: unknown, res: Response, T: Translate): body is CopyInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, reason: 'invalid_body', error: T`Een kopieerverzoek moet een JSON-object zijn.` }); return false;
  }
  const value = body as Record<string, unknown>;
  if (typeof value.canonical !== 'string' || !/^map[0-4]$/.test(value.canonical) ||
    (value.name !== undefined && typeof value.name !== 'string') ||
    (value.replaceCanonical !== undefined && (typeof value.replaceCanonical !== 'string' || !/^map[0-4]$/.test(value.replaceCanonical))) ||
    ['withObstacles', 'acceptChannel'].some(key => value[key] !== undefined && typeof value[key] !== 'boolean')) {
    res.status(400).json({ ok: false, reason: 'invalid_body', error: T`Ongeldige zone of kopieeropties.` }); return false;
  }
  const dock = value.dockAtB as Record<string, unknown> | undefined;
  const hasAlignment = typeof value.alignmentId === 'string' && value.alignmentId.length > 0;
  const hasDock = !!dock && typeof dock === 'object' && Number.isFinite(dock.x) && Number.isFinite(dock.y);
  if ('measurementId' in body || (!('alignmentId' in body) && !('dockAtB' in body))) {
    res.status(409).json({ ok: false, reason: 'alignment_required', error: T`Meet het bronlaadstation met beide maaiers of wijs het aan op de kaart van de doelmaaier. Een losse positiemeting kan deze stap niet vervangen.` });
    return false;
  }
  if ('alignmentId' in body && 'dockAtB' in body) {
    res.status(400).json({ ok: false, reason: 'ambiguous_dock', error: T`Kies óf de meting óf het aangewezen laadstation, niet beide.` }); return false;
  }
  if (hasAlignment || hasDock) return true;
  res.status(400).json({ ok: false, reason: 'bad_dock', error: T`Geef de positie van het laadstation van de bronmaaier als eindige x/y in meters.` });
  return false;
}

dashboardRouter.post('/maps/:sn/copy-from/:source/preview', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, source } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Een zone kopiëren`)) return;
  const body = (req.body ?? {}) as ZoneCopyBody;
  if (!validCopyBody(body, res, T)) return;
  if (isFrameUnvalidated(source) || isMowerMapOperationBusy(source)) {
    res.status(409).json({ ok: false, reason: 'measurement_or_frame_changed', error: T`Frame gewijzigd, meting verlopen of bronmaaier bezig; meet opnieuw.` }); return;
  }
  try {
    await withConfirmedCopyDocks(sn, source, async docks => {
      const dockAtB = body.alignmentId
        ? (await validateCopyAlignment(body.alignmentId, { targetSn: sn, sourceSn: source, canonical: String(body.canonical ?? ''), ...docks })).dockAtB
        : body.dockAtB;
      const r = previewZoneCopy(sn, source, String(body.canonical ?? ''), dockAtB, { withObstacles: body.withObstacles !== false, replaceCanonical: body.replaceCanonical, docks }, T);
      if (!r.ok) { res.status(r.status).json({ ok: false, reason: r.reason, error: r.error }); return; }
      res.json({
        ...r.plan,
        sourceAlias: r.sourceAlias,
        areaM2: r.areaM2,
        error: r.plan.refusal ? zoneCopyRefusalText(r.plan.refusal, T) : undefined,
      });
    }, false); // Read-only preview remains usable while measuring away from the dock.
  } catch (error) {
    if (!res.headersSent) res.status(409).json({ ok: false, reason: 'dock_unconfirmed', error: errorText(langOf(req), error) });
  }
});

dashboardRouter.post('/maps/:sn/copy-from/:source', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, source } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Een zone kopiëren`)) return;
  if (!isDeviceOnline(sn)) {
    res.status(409).json({ ok: false, reason: 'offline', error: T`Maaier offline: kopiëren vereist een online maaier, zodat die de nieuwe zone meteen ontvangt.` });
    return;
  }
  const body = (req.body ?? {}) as ZoneCopyBody;
  if (!validCopyBody(body, res, T)) return;
  if (isFrameUnvalidated(source) || isMowerMapOperationBusy(source)) {
    res.status(409).json({ ok: false, reason: 'measurement_or_frame_changed', error: T`Frame gewijzigd, meting verlopen of bronmaaier bezig; meet opnieuw.` }); return;
  }
  // Altijd server-side herberekenen: de client stuurt alleen de correspondentie, nooit geometrie.
  try {
    await withConfirmedCopyDocks(sn, source, async docks => {
      const dockAtB = body.alignmentId ? getCopyAlignment(body.alignmentId, sn, source, String(body.canonical ?? '')).dockAtB : body.dockAtB;
      if (!dockAtB) throw new TextError(M`Meet het bronlaadstation eerst tweemaal met iedere maaier.`);
      const r = previewZoneCopy(sn, source, String(body.canonical ?? ''), dockAtB, { withObstacles: body.withObstacles !== false, replaceCanonical: body.replaceCanonical, docks }, T);
      if (!r.ok) { res.status(r.status).json({ ok: false, reason: r.reason, error: r.error }); return; }
      if (!r.plan.ok) {
        res.status(409).json({ ok: false, reason: r.plan.refusal, error: zoneCopyRefusalText(r.plan.refusal!, T) });
        return;
      }
      const typedName = (body.name ?? '').trim();
      const alias = typedName || (r.sourceAlias ? `${r.sourceAlias} (${T`kopie`})` : null);
      const acceptChannel = body.acceptChannel !== false;
      // A pointed dock has no marker session to re-verify; the installer still
      // compares a fresh read of the target against what it just installed.
      const verify = body.alignmentId
        ? () => validateCopyAlignment(body.alignmentId, { targetSn: sn, sourceSn: source, canonical: String(body.canonical ?? ''), ...docks })
        : pointedDockVerifier(sn, docks.targetOperation);
      const saved = await installZoneCopy(sn, r.plan, { alias, acceptChannel }, docks, verify);
      if (body.alignmentId) consumeCopyAlignment(body.alignmentId);
      // Nudging re-runs the copy from this correspondence (replaceCanonical = this slot).
      deviceSettingsRepo.upsert(sn, `${ZONE_COPY_ORIGIN_KEY}${r.plan.canonical}`,
        JSON.stringify({ sourceSn: source, sourceCanonical: String(body.canonical ?? ''), dockAtB, at: new Date().toISOString() }));
      res.json({
        ok: true,
        map: {
          mapId: saved.mapId,
          mapName: alias,
          canonicalName: r.plan.canonical,
          mapType: 'work',
          mapArea: r.plan.work,
          mapMaxMin: saved.mapMaxMin,
          createdAt: saved.createdAt,
        },
        obstacles: saved.obstacles,
        channels: saved.channels,
        needsChannel: acceptChannel ? r.plan.needsChannel : !r.plan.connectedVia,
        warnings: r.plan.warnings,
      });
    }, true, body.alignmentId ? undefined : QUICK_COPY_SEAT_TOLERANCE_M);
  } catch (error) {
    if (!res.headersSent) res.status(409).json({ ok: false, reason: 'dock_unconfirmed', error: errorText(langOf(req), error) });
  }
});

// POST /api/dashboard/maps/:sn/apply — de kaart opnieuw op de maaier zetten,
// voor als een push mislukte (map_apply_phase 'failed'). Zelfde pad als na
// tekenen of kopiëren.
dashboardRouter.post('/maps/:sn/apply', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`De kaart op de maaier zetten`)) return;
  if (!isDeviceOnline(sn)) {
    res.status(409).json({ ok: false, reason: 'offline', error: T`Maaier offline: de kaart kan pas op de maaier gezet worden als die online is.` });
    return;
  }
  res.json({ ok: true });
  autoPushMapsInBackground(sn);
});

// PATCH /api/dashboard/maps/:sn/:mapId — hernoem of bewerk een kaart
dashboardRouter.patch('/maps/:sn/:mapId', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, mapId } = req.params;
  const { mapName, mapArea } = req.body as {
    mapName?: string;
    mapArea?: Array<{ x?: number; y?: number; lat?: number; lng?: number }>;
  };

  const row = mapRepo.findByIdAndMower(mapId, sn);
  if (!row) {
    res.status(404).json({ error: T`Kaart niet gevonden` });
    return;
  }

  // Update polygon punten als meegegeven
  // Accepteert lokale meters {x,y} direct OF GPS {lat,lng} (backwards compat)
  if (mapArea && Array.isArray(mapArea) && mapArea.length >= 3) {
    if (rejectUnlessOpenNova(sn, req, res, M`Een gebied verplaatsen`)) return;
    const isLocal = 'x' in mapArea[0] && mapArea[0].x !== undefined;
    let localPoints: LocalPoint[];

    if (isLocal) {
      localPoints = mapArea.map(p => ({ x: p.x!, y: p.y! }));
    } else {
      const chargerGps = mapRepo.getChargerGps(sn);
      if (!chargerGps) {
        res.status(400).json({ error: T`Positie van het laadstation onbekend` });
        return;
      }
      const anchor = getPhotoDockPose(sn) ?? getPolygonAnchor(sn);
    if (!anchor) { res.status(409).json({ error: T`Een eenduidig dockanker is vereist voor GPS-coördinaten.` }); return; }
    localPoints = mapArea.map(p => { const point = gridGpsToLocal({ lat: p.lat!, lng: p.lng! }, chargerGps); const offset = mapRepo.getPolygonOffset(sn); return { x: point.x + anchor.x - offset.x, y: point.y + anchor.y - offset.y }; });
    }

    const bounds = {
      minX: Math.min(...localPoints.map(p => p.x)),
      maxX: Math.max(...localPoints.map(p => p.x)),
      minY: Math.min(...localPoints.map(p => p.y)),
      maxY: Math.max(...localPoints.map(p => p.y)),
    };
    mapRepo.updateAreaAndBoundsByIdAndMower(
      mapId,
      sn,
      JSON.stringify(localPoints),
      JSON.stringify(bounds),
    );
  }

  // Update naam als meegegeven
  if (mapName !== undefined) {
    mapRepo.updateNameByIdAndMower(mapId, sn, mapName ?? null);
  }

  res.json({ ok: true });

  // Auto-push naar maaier als polygon is gewijzigd
  if (mapArea) autoPushMapsInBackground(sn);
});

/**
 * De naam waaronder de maaier deze kaart kent bij delete_map: kaal voor een
 * werkgebied, met `.csv` voor een obstakel of kanaal. Zie de uitleg in de route.
 */
export function mowerFileName(row: { canonical_name?: string | null; map_name?: string | null; map_type?: string | null }): string | null {
  const base = row.canonical_name ?? row.map_name;
  if (!base) return null;
  if (row.map_type !== 'obstacle' && row.map_type !== 'unicom') return base;
  return base.endsWith('.csv') ? base : `${base}.csv`;
}

// DELETE /api/dashboard/maps/:sn/:mapId — verwijder een kaart (incl. bijbehorende obstakels en unicom-kanalen)
dashboardRouter.delete('/maps/:sn/:mapId', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, mapId } = req.params;

  const row = mapRepo.findByIdAndMower(mapId, sn);
  if (!row) {
    res.status(404).json({ error: T`Kaart niet gevonden` });
    return;
  }

  // The dock channel is not a user map: the firmware writes it at
  // save_recharge_pos and its first point is the anchor every other polygon
  // hangs off (getPolygonAnchor, pos.json origin, charging pose in the yaml).
  // Deleting it detaches the whole map from the dock (#119). A moved dock is
  // fixed with Recalibrate charging pose / Re-anchor, not by deleting this.
  if (row.map_type === 'unicom' && /^map\d+tocharge_unicom$/.test(row.canonical_name ?? row.map_name ?? '')) {
    res.status(409).json({
      ok: false,
      reason: 'dock_channel',
      error: T`Dit is het kanaal van de zone naar het laadstation. De maaier schrijft het zelf wanneer de laadpositie wordt opgeslagen en elke andere polygoon is aan het eerste punt ervan verankerd, dus het kan niet worden verwijderd. Is het laadstation verplaatst, gebruik dan Laadpositie herijken of Her-ankeren.`,
      msgKey: 'mapDeleteErrDockChannel',
    });
    return;
  }
  // The cascade below takes the zone's channels along, the dock channel too, so
  // deleting the zone went around the guard above. A user lost the only dock
  // channel that way, and with it re-anchoring and every map push (Oct 2026).
  // The last zone may go: nothing is left hanging off the anchor, and that is
  // how the stock app starts over (its delete takes the zone's channels along).
  const otherZones = mapRepo.findByMowerSn(sn).some(r => r.map_id !== row.map_id && (r.map_type ?? 'work') === 'work');
  if (otherZones && mapRepo.findDockChannelOwnedBy(row, sn)) {
    res.status(409).json({
      ok: false,
      reason: 'dock_channel_zone',
      error: T`Deze zone draagt het kanaal naar het laadstation. Wie de zone wist, wist ook dat kanaal, en daaraan is de hele kaart verankerd. Pas de zone aan in plaats van haar te wissen.`,
      msgKey: 'mapDeleteErrDockChannelZone',
    });
    return;
  }

  // Block delete when mower offline: otherwise the server-side DB row is
  // gone but the mower's csv_file/ still holds the map, so the next
  // sync_map upload silently re-creates it ("ghost map" reappearing
  // after a fresh mapping session — live bug observed sandstroem
  // 2026-05-13). The delete_map MQTT command has to actually reach the
  // mower to clean its disk; without that we end up with a permanent
  // desync. Force the operator to wait until the mower is reachable.
  const force = req.query.force === '1' || (req.body as { force?: boolean })?.force === true;
  if (!isDeviceOnline(sn) && !force) {
    res.status(409).json({
      error: T`Maaier offline: verwijderen vereist een online maaier, zodat die de kaart van zijn schijf kan wissen`,
      offline: true,
      mowerSn: sn,
    });
    return;
  }

  // ── De maaier gaat eerst ────────────────────────────────────────────────
  // deleteMapDeal() in robot_decision weigert het wissen zolang task_mode
  // COVERAGE is en work_status > 9, dus zodra er een maaitaak geparkeerd staat
  // (USER_STOP 10 t/m RECOVER_ERROR 15) of er echt gemaaid wordt (49+). Het
  // antwoord is dan delete_map_respond result:1 plus error 4 in de app
  // ("Can't not start task in running status", live op .244, 2026-09-11).
  // Wissen we de DB-rijen toch, dan loopt de server voor op de maaier en zet de
  // volgende upload de kaart gewoon terug. Daarom: eerst de maaier, en alleen
  // bij een bevestigde wis ook de database.
  const mowerOnline = isDeviceOnline(sn);
  // De maaier kent alleen de canonieke slotnaam; map_name kan een gebruikersalias zijn.
  // En de drie soorten willen een ANDERE naam, want novabot_mapping behandelt ze
  // niet gelijk (mapControlCallback, firmware v6.0.2):
  //   work     — "get delete child map name": de node plakt zelf `.csv` achter de
  //              slotnaam en ruimt map0_work.csv plus de bijbehorende obstakels op,
  //              dus daar hoort de kale naam ("map0").
  //   obstacle — "get delete obstacle name": de node doet letterlijk
  //   unicom     remove(<dir> + "/" + map_name) op csv_file/ én x3_csv_file/, zonder
  //              iets toe te voegen. Zonder `.csv` bestaat dat pad niet, remove()
  //              geeft -1 en de node antwoordt "delete obstacle failed" → result 0.
  // Dat laatste was jarenlang zo: elke obstakel- of kanaalwis faalde, en de melding
  // wees naar een lopende maaitaak die er niet was (live LFIN1231000211, 2026-09-16:
  // "Start to delete obstacle : map0_5_obstacle" gevolgd door "Mapping_control
  // result： 0 delete obstacle failed", met de maaier gewoon op zijn dock).
  const mowerMapName = mowerFileName(row);
  if (mowerOnline && mowerMapName && !force) {
    const workStatus = parseInt(deviceCache.get(sn)?.get('work_status') ?? '', 10);
    // 49 en hoger = bezig (Resuming, Start requested, init-stappen, maaien).
    if (Number.isFinite(workStatus) && workStatus >= 49) {
      res.status(409).json({
        ok: false,
        reason: 'mower_busy',
        workStatus,
        error: T`De maaier is bezig; stop de taak eerst en probeer het dan opnieuw.`,
      });
      return;
    }
    // Twee toestanden waarin deleteMapDeal weigert, allebei op te lossen met
    // quit_mapping_mode ("exit any mapping state"):
    //   - een geparkeerde taak (work_status 10 t/m 15), en
    //   - de mapping-modus zelf (task_mode 2). Die stond er na een afgebroken
    //     maaipoging, met work_status 1 ("Failed"), dus onder de oude drempel
    //     van 9 door: het wissen werd geweigerd en de melding wees naar een
    //     lopende maaitaak die er niet was (live LFIN2230700238, 2026-09-14).
    const taskMode = parseInt(deviceCache.get(sn)?.get('task_mode') ?? '', 10);
    const parked = Number.isFinite(workStatus) && workStatus > 9;
    const mapping = taskMode === TASK_MODE_MAPPING;
    if (parked || mapping) {
      try {
        await awaitCommand(sn, 'quit_mapping_mode', { value: 1, cmd_num: getNextCmdNum(sn) }, 8000);
        console.log(`[DELETE] ${sn}: ${mapping ? `mapping-modus (task_mode ${taskMode})` : `geparkeerde taak (work_status ${workStatus})`} opgeruimd vóór delete_map`);
      } catch (err) {
        console.warn(`[DELETE] ${sn}: quit_mapping_mode vooraf gaf geen antwoord: ${(err as Error).message}`);
      }
    }

    // map_type is VERPLICHT. mqtt_node leest dat veld (api_delete_map) en zet
    // het als `maptype` in de DeleteMap-service; robot_decision kiest daarop
    // zijn tak: 1 = werkgebied (deleteChildMap), 2 = obstakel, 3 = kanaal.
    // Zonder het veld komt er 0 binnen, matcht geen enkele tak, en antwoordt de
    // maaier result:0 zonder iets te wissen: de kaart kwam bij de volgende
    // upload gewoon terug (live op .244, 2026-09-11).
    const mapTypeCode = row.map_type === 'obstacle' ? 2 : row.map_type === 'unicom' ? 3 : 1;
    let respond: { result?: number } | null = null;
    try {
      respond = await awaitCommand(
        sn,
        'delete_map',
        { map_name: mowerMapName, map_type: mapTypeCode, cmd_num: getNextCmdNum(sn) },
        20000,
      ) as { result?: number };
    } catch (err) {
      res.status(504).json({
        ok: false,
        reason: 'mower_no_response',
        error: T`De maaier antwoordde niet op het wiscommando: ${(err as Error).message}`,
      });
      return;
    }
    // Het wissen loopt op de maaier via de node novabot_mapping. Ligt die
    // eruit (Error 140 "Process crashed" / 120), dan weigert elke wispoging en
    // is er zonder SSH geen weg terug. Onze eigen sync_map herstart die node na
    // elke kaart-push, en juist daar ging het mis. Eén keer herstarten en
    // opnieuw proberen maakt dit zelfherstellend (live .244, 2026-09-12).
    // "Error_code: 0 Robot work fine" is geen fout; die tekst in een
    // foutmelding zetten maakt hem alleen verwarrend.
    const liveMowerError = (): string | null => {
      const msg = deviceCache.get(sn)?.get('error_msg') ?? null;
      if (!msg || /Error_code:\s*0\b/.test(msg)) return null;
      // Error 8 ("Lora disconnect for some time") is normale ruis en heeft niets
      // met wissen te maken. Meesturen in de weigering stuurde de gebruiker naar
      // de LoRa-verbinding terwijl de echte reden de mapping-modus was.
      if (/Error_code:\s*8\b/.test(msg)) return null;
      return msg;
    };
    let mowerError = liveMowerError();
    if (respond?.result !== 0 && /\b(140|120)\b|Process crashed|soft\(mapping\)/i.test(mowerError ?? '')) {
      const restarted = await new Promise<boolean>((resolve) => {
        let settled = false;
        const handler = (data: Record<string, unknown>) => {
          const r = data.restart_mapping_respond as { result?: number } | undefined;
          if (!r || settled) return;
          settled = true;
          offExtendedResponse(sn, handler);
          resolve(r.result === 0);
        };
        onExtendedResponse(sn, handler);
        publishToExtended(sn, { restart_mapping: {} });
        setTimeout(() => {
          if (settled) return;
          settled = true;
          offExtendedResponse(sn, handler);
          resolve(false);
        }, 60000);
      });
      console.log(`[DELETE] ${sn}: novabot_mapping lag eruit; herstart ${restarted ? 'gelukt' : 'mislukt'}`);
      if (restarted) {
        try {
          respond = await awaitCommand(
            sn,
            'delete_map',
            { map_name: mowerMapName, map_type: mapTypeCode, cmd_num: getNextCmdNum(sn) },
            20000,
          ) as { result?: number };
        } catch { /* val door naar de 409 hieronder */ }
        mowerError = liveMowerError();
      }
    }
    if (respond?.result !== 0) {
      res.status(409).json({
        ok: false,
        reason: 'mower_refused_delete',
        mowerError,
        workStatus: Number.isFinite(workStatus) ? workStatus : null,
        // De tekst mag alleen naar een maaitaak wijzen als er ook echt een taak
        // stond: Ramon zag "stop een lopende of gepauzeerde maaitaak" terwijl de
        // maaier op zijn dock stond te laden, en dat stuurde hem de verkeerde kant op.
        error: [
          T`De maaier weigerde de kaart te wissen.`,
          mowerError ? T`Maaier meldt: ${mowerError}` : null,
          Number.isFinite(workStatus) && workStatus > 9
            ? T`Stop de lopende of gepauzeerde maaitaak en probeer het opnieuw.`
            : T`Er stond geen maaitaak in de weg, dus dit komt van de maaier zelf.`,
          T`Lukt het niet, dan kan de kaart alleen in het dashboard worden verwijderd (forceren).`,
        ].filter(Boolean).join(' '),
      });
      return;
    }
    console.log(`[DELETE] ${sn}: delete_map bevestigd door maaier voor ${mowerMapName}`);
  }

  const deleted = mapRepo.deleteWithCascade(mapId, sn);
  // A deleted zone has nothing left to nudge from.
  if ((row.map_type ?? 'work') === 'work' && row.canonical_name) deviceSettingsRepo.remove(sn, `${ZONE_COPY_ORIGIN_KEY}${row.canonical_name}`);

  // STORAGE_PATH env var lands the ZIPs under e.g. /data/storage/maps in Docker.
  // The old code used a cwd-relative path (./storage/maps) which silently
  // skipped unlink when the server runs from /app/server, leaving orphaned
  // ZIPs on disk after a delete.
  const mapsStorage = path.resolve(process.env.STORAGE_PATH ?? './storage', 'maps');
  const removedFiles = new Set<string>();
  for (const d of deleted) {
    if (!d.file_name || removedFiles.has(d.file_name)) continue;
    // Alleen unlinken als het bestand niet nog door een andere (niet-verwijderde) row wordt gedeeld
    const stillReferenced = mapRepo.findByMowerSn(sn).some(r => r.file_name === d.file_name);
    if (stillReferenced) continue;
    removedFiles.add(d.file_name);
    const filePath = path.join(mapsStorage, d.file_name);
    if (existsSync(filePath)) {
      try { unlinkSync(filePath); } catch { /* ignore */ }
    }
    // Also drop the `<SN>_latest.zip` pointer when we wipe the last map row,
    // otherwise queryEquipmentMap keeps serving a stale ZIP with the deleted map.
    const remaining = mapRepo.findByMowerSn(sn);
    if (remaining.length === 0) {
      const latest = path.join(mapsStorage, `${sn}_latest.zip`);
      if (existsSync(latest)) {
        try { unlinkSync(latest); } catch { /* ignore */ }
      }
    }
  }

  // Clear in-memory caches so the app stops drawing the deleted map's
  // coverage / preview paths and live trail. Without this the MapScreen
  // keeps the planned-path overlay (the grey ghost shape) until the
  // server is restarted.
  plannedPathCache.delete(sn);
  previewPathCache.delete(sn);
  clearLocalTrail(sn);
  clearGpsTrail(sn);

  console.log(`[DELETE] ${sn}: cascade verwijderd ${deleted.length} row(s) (root: ${row.map_name ?? row.file_name ?? mapId})`);
  res.json({ ok: true, deleted: deleted.length });

  // Nazorg op de maaier: de wis zelf is hierboven al bevestigd.
  if (mowerOnline && mowerMapName) {
    if (force) {
      // Geforceerd: de bevestiging is overgeslagen, dus het commando gaat hier
      // alsnog los mee zodat de maaier de kaart zo mogelijk toch opruimt.
      const forcedType = row.map_type === 'obstacle' ? 2 : row.map_type === 'unicom' ? 3 : 1;
      publishToDevice(sn, { delete_map: { map_name: mowerMapName, map_type: forcedType, cmd_num: getNextCmdNum(sn) } });
      console.log(`[DELETE] ${sn}: delete_map geforceerd verstuurd voor ${mowerMapName}`);
    }
    // Stock robot_decision zet bij delete_map de taak op MAPPING/REQUEST_START
    // (incl. bladhoogte 90) en verlaat die stand niet zelf; de officiële app
    // laat dat zo staan. quit_mapping_mode brengt hem terug naar COVERAGE/WAIT
    // (live bevestigd op .244, 2026-09-07).
    setTimeout(() => {
      if (!isDeviceOnline(sn)) return;
      publishToDevice(sn, { quit_mapping_mode: { value: 1, cmd_num: getNextCmdNum(sn) } });
      console.log(`[DELETE] ${sn}: quit_mapping_mode gestuurd (firmware bleef in MAPPING na delete)`);
    }, 1500);
    // De maaier is de bron van waarheid: na delete_map laten we hem zijn eigen
    // ZIP opnieuw uploaden i.p.v. onze DB-ZIP terug te duwen. Die sync_map-push
    // wiste op 2026-09-07 (.244) alle kanalen en hernummerde map3 → map1.
    setTimeout(() => {
      if (!isDeviceOnline(sn)) return;
      publishToDevice(sn, { get_map_outline: { map_name: 'all', cmd_num: getNextCmdNum(sn) } });
      console.log(`[DELETE] ${sn}: get_map_outline all gestuurd (her-upload na delete)`);
    }, 3000);
  }

  // Notify connected dashboard/app clients so they can refetch without
  // waiting for the next mower sensor update.
  emitMapsChanged(sn, mapId);

  refreshLatestZip(sn);
});

// ── Map editing (spec: 2026-06-10-map-obstacle-editing-design.md) ──────────
dashboardRouter.get('/maps/:sn/edit/geometry', (req: Request, res: Response) => {
  try {
    res.json(getEditGeometry(req.params.sn, reqT(req)));
  } catch (err) {
    console.error('[MAP-EDIT] geometry', req.params.sn, err);
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

dashboardRouter.put('/maps/:sn/edit/draft', (req: Request, res: Response) => {
  try {
    const { canonical, mapType, parentMap, points, deleted } = req.body as {
      canonical?: string; mapType?: 'work' | 'obstacle'; parentMap?: string;
      points?: { x: number; y: number }[]; deleted?: boolean;
    };
    const result = saveDraft(req.params.sn, { canonical, mapType, parentMap, points, deleted }, reqT(req));
    if (!result.ok) { res.status(400).json({ ok: false, error: result.error }); return; }
    res.json({ ok: true, canonical: result.canonical });
  } catch (err) {
    console.error('[MAP-EDIT] draft', req.params.sn, err);
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

dashboardRouter.delete('/maps/:sn/edit/drafts', (req: Request, res: Response) => {
  try {
    discardDrafts(req.params.sn);
    res.json({ ok: true });
  } catch (err) {
    console.error('[MAP-EDIT] drafts', req.params.sn, err);
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

dashboardRouter.post('/maps/:sn/edit/apply', async (req: Request, res: Response) => {
  const T = reqT(req);
  try {
    const result = await applyEdits(req.params.sn, T);
    if (!result.ok) {
      const status = result.reason === 'validation' ? 422
        : result.reason === 'no_changes' ? 400
        : result.reason === 'offline' || result.reason === 'busy' || result.reason === 'not_docked' || result.reason === 'locked' || result.reason === 'unsupported_firmware' ? 409 : 502;
      const body = result.reason === 'not_docked'
        ? { ...result, error: T`Kaart wijzigen kan alleen als de maaier op het dock staat te laden.`, msgKey: 'mapEditErrNotDocked' }
        : result.reason === 'unsupported_firmware'
        ? { ...result, error: T`Kaartwijzigingen toepassen vereist OpenNova custom firmware. Gebruik op stock firmware "Kaart bewerken" in de app.`, msgKey: 'mapEditErrUnsupportedFirmware' }
        : result;
      res.status(status).json(body);
      return;
    }
    res.json(result);
  } catch (err) {
    console.error(`[MAP-EDIT] apply ${req.params.sn}:`, err);
    res.status(500).json({ ok: false, reason: 'bundle_failed', error: (err as Error).message });
  }
});

dashboardRouter.post('/maps/:sn/edit/revert', async (req: Request, res: Response) => {
  const T = reqT(req);
  try {
    const result = await revertEdits(req.params.sn);
    if (!result.ok) {
      const status = result.reason === 'no_version' ? 404
        : result.reason === 'offline' || result.reason === 'busy' || result.reason === 'not_docked' || result.reason === 'locked' ? 409 : 502;
      const body = result.reason === 'not_docked'
        ? { ...result, error: T`Kaart terugzetten kan alleen als de maaier op het dock staat te laden.`, msgKey: 'mapEditErrNotDocked' }
        : result;
      res.status(status).json(body);
      return;
    }
    res.json(result);
  } catch (err) {
    console.error(`[MAP-EDIT] revert ${req.params.sn}:`, err);
    res.status(500).json({ ok: false, reason: 'bundle_failed', error: (err as Error).message });
  }
});

// ── Map converter endpoints ──────────────────────────────────────

// POST /api/dashboard/maps/:sn/export-zip — genereer Novabot-compatibel ZIP van kaarten
dashboardRouter.post('/maps/:sn/export-zip', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const body = req.body as {
    chargingOrientation?: number;
  };

  try {
    const zipPath = generateMapZipFromDb(
      sn,
      body.chargingOrientation ?? 0,
    );

    if (!zipPath) {
      res.status(404).json({ error: T`Geen kaarten gevonden voor dit apparaat` });
      return;
    }

    res.json({
      ok: true,
      zipPath,
      downloadUrl: `/api/dashboard/maps/${sn}/download-zip`,
    });
  } catch (err) {
    res.status(500).json({ error: T`ZIP-generatie mislukt`, details: String(err) });
  }
});

// GET /api/dashboard/maps/:sn/download-zip — download ZIP (auto-genereer als nodig)
dashboardRouter.get('/maps/:sn/download-zip', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  let zipPath = path.resolve(`storage/maps/${sn}.zip`);

  // Auto-genereer als de ZIP niet bestaat of verouderd is
  if (!existsSync(zipPath)) {
    try {
      const generated = generateMapZipFromDb(sn, 0);
      if (!generated) {
        res.status(404).json({ error: T`Geen kaarten gevonden voor dit apparaat` });
        return;
      }
      zipPath = generated;
    } catch (err) {
      res.status(500).json({ error: T`ZIP-generatie mislukt`, details: String(err) });
      return;
    }
  }

  res.download(zipPath, `${sn}.zip`);
});

// ── Sync-pull: mower-initiated map fetch (replaces SFTP push) ────────────────
// The mower's extended_commands.py polls / gets pinged on MQTT and calls this
// endpoint to pick up the latest ZIP. No SSH needed — the mower downloads over
// plain HTTP inside the same LAN as its MQTT broker.

// GET /api/dashboard/maps/:sn/sync-info — cheap HEAD-like check, returns MD5 +
// charger GPS so the mower can decide whether to re-download and generate pos.json.
//
// Also returns the polygon's canonical `charging_pose` (Novabot-aev) when
// available — used by the mower's extended sync_map handler to write
// charging_station.yaml after restore-and-realign. Old mowers ignore unknown
// fields, so this is backwards-compatible.
dashboardRouter.get('/maps/:sn/sync-info', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  try {
    // Match /sync-zip: prefer the enriched ZIP so the md5 we advertise here
    // matches the bytes the mower will actually pull. Without this the mower
    // sees stale-ETag mismatches and downloads twice (or worse, returns 304
    // when content actually changed).
    const { regenerateLatestZipFromBackup } = await import('../services/mapBackup.js');
    const zipPath = regenerateLatestZipFromBackup(sn) ?? generateMapZipFromDb(sn, 0);
    if (!zipPath) { res.status(404).json({ error: T`geen kaarten` }); return; }

    const { createHash } = await import('crypto');
    const { readFileSync } = await import('fs');
    const md5 = createHash('md5').update(readFileSync(zipPath)).digest('hex');

    // Charger GPS (live cache → map_calibration → mower snapshot)
    const eqRow = equipmentRepo.findByMowerSn(sn);
    let charger: GpsPoint | null = null;
    if (eqRow?.charger_sn) {
      const snap = getDeviceSnapshot(eqRow.charger_sn);
      const lat = parseFloat(snap?.latitude ?? '');
      const lng = parseFloat(snap?.longitude ?? '');
      if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) charger = { lat, lng };
    }
    if (!charger) charger = mapRepo.getChargerGps(sn);
    if (!charger) {
      const mowerSnap = getDeviceSnapshot(sn);
      const lat = parseFloat(mowerSnap?.latitude ?? '');
      const lng = parseFloat(mowerSnap?.longitude ?? '');
      if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) charger = { lat, lng };
    }

    // Polygon anchor (canonical charger pose from unicom CSV first point).
    // When present, posJson is offset so `mower at charger → map_position == anchor`,
    // and `charging_pose` is published for the mower to write into yaml.
    const { getPolygonAnchor } = await import('../services/anchor.js');
    const anchor = getPolygonAnchor(sn, deviceCache.get(sn));

    res.json({
      md5,
      sizeBytes: readFileSync(zipPath).length,
      // Only when a flow asked for it (services/posJsonGate.ts): the pin is a
      // photo position, not the mower's frame origin.
      posJson: charger && posJsonRequested(sn) ? generatePosJson(charger, anchor ? { x: anchor.x, y: anchor.y } : null) : null,
      charging_pose: anchor
        ? { x: anchor.x, y: anchor.y, orientation: anchor.orientation }
        : null,
      // Mower will hit /api/dashboard/maps/:sn/sync-zip to pull the bytes
      zipUrl: `/api/dashboard/maps/${encodeURIComponent(sn)}/sync-zip`,
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// GET /api/dashboard/maps/:sn/sync-zip — actual ZIP bytes with MD5 ETag.
// Mower sends If-None-Match to skip download when unchanged.
//
// Use the *enriched* ZIP from regenerateLatestZipFromBackup (which writes
// the polygon-derived charger anchor into csv_file/map_info.json) when
// available. Falls back to the bare generateMapZipFromDb output (which
// hard-codes charging_pose to (0, 0, theta) — the legacy "charger is the
// origin" assumption that breaks novabot_mapping when the actual dock pose
// is non-zero, e.g. -1.21, 0.48 on LFIN1231000211).
dashboardRouter.get('/maps/:sn/sync-zip', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  try {
    const { regenerateLatestZipFromBackup } = await import('../services/mapBackup.js');
    const enrichedPath = regenerateLatestZipFromBackup(sn);
    const zipPath = enrichedPath ?? generateMapZipFromDb(sn, 0);
    if (!zipPath) { res.status(404).json({ error: T`geen kaarten` }); return; }

    const { createHash } = await import('crypto');
    const { readFileSync } = await import('fs');
    const buf = readFileSync(zipPath);
    const md5 = createHash('md5').update(buf).digest('hex');
    const etag = `"${md5}"`;

    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    res.setHeader('ETag', etag);
    res.setHeader('X-Map-Md5', md5);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(buf.length));
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── UTM conversie voor pos.json ──────────────────────────────────────────────
function generatePosJson(
  charger: GpsPoint,
  anchor?: { x: number; y: number } | null,
): { time_stamp: number; utm_origin: { x: number; y: number; z: number; utm_zone: number }; wgs84_origin: { latitude: number; longitude: number } } {
  const { lat, lng } = charger;
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const e2 = 2 * f - f * f;
  const ePrime2 = e2 / (1 - e2);
  const k0 = 0.9996;

  const zone = Math.floor((lng + 180) / 6) + 1;
  const lng0 = (zone - 1) * 6 - 180 + 3;

  const latRad = (lat * Math.PI) / 180;
  const lngRad = (lng * Math.PI) / 180;
  const lng0Rad = (lng0 * Math.PI) / 180;

  const N = a / Math.sqrt(1 - e2 * Math.sin(latRad) ** 2);
  const T = Math.tan(latRad) ** 2;
  const C = ePrime2 * Math.cos(latRad) ** 2;
  const A = Math.cos(latRad) * (lngRad - lng0Rad);

  const M = a * (
    (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * latRad
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * latRad)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * latRad)
    - (35 * e2 ** 3 / 3072) * Math.sin(6 * latRad)
  );

  const xCharger = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T ** 2 + 72 * C - 58 * ePrime2) * A ** 5 / 120) + 500000;
  const yCharger = k0 * (M + N * Math.tan(latRad) * (A ** 2 / 2 + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24 + (61 - 58 * T + T ** 2 + 600 * C - 330 * ePrime2) * A ** 6 / 720));

  // Default behaviour: utm_origin = charger UTM, wgs84_origin = charger lat/lng.
  // When an anchor is supplied the map_frame origin is offset from the charger
  // by -anchor (so when mower is physically at the charger, its map_position
  // reads as `anchor` instead of (0, 0)). This is the polygon-anchor restore
  // path used by /restore-and-realign — keeps the polygon's coordinate system
  // intact even after RTK reference drift.
  const utmX = xCharger - (anchor?.x ?? 0);
  const utmY = yCharger - (anchor?.y ?? 0);

  // Reverse-project (utmX, utmY) → lat/lng. Use a small linear approximation
  // around the charger pose: dy ≈ d_lat * 111132m, dx ≈ d_lng * 111132m * cos(lat).
  // For typical anchor offsets (≤ 5 m) this matches Snyder reverse to <1cm
  // — far below RTK noise floor. Skipping the full reverse series keeps the
  // function a single page of math.
  let originLat = lat;
  let originLng = lng;
  if (anchor && (anchor.x !== 0 || anchor.y !== 0)) {
    const M_PER_DEG_LAT = 111132.954;
    const M_PER_DEG_LNG = 111132.954 * Math.cos(latRad);
    originLat = lat - (anchor.y / M_PER_DEG_LAT);
    originLng = lng - (anchor.x / M_PER_DEG_LNG);
  }

  return {
    time_stamp: Date.now() / 1000,
    utm_origin: { utm_zone: zone, x: utmX, y: utmY, z: 0 },
    wgs84_origin: { latitude: originLat, longitude: originLng },
  };
}

// ── Auto-push kaarten naar maaier (fire-and-forget) ─────────────────────────
// Wordt aangeroepen na map create/update/delete zodat de maaier altijd up-to-date is.
// Zoekt zelf de charger GPS op via dezelfde fallback chain als de endpoint.
function refreshLatestZip(sn: string): void {
  try {
    const zipPath = generateMapZipFromDb(sn, 0);
    if (zipPath) {
      const mapsStorage = path.resolve(process.env.STORAGE_PATH ?? './storage', 'maps');
      const latest = path.join(mapsStorage, `${sn}_latest.zip`);
      try { copyFileSync(zipPath, latest); } catch { /* ignore */ }
    }
  } catch (err) {
    console.warn(`[AUTO-PUSH] ZIP regenerate fout voor ${sn}:`, err);
  }
}

dashboardRouter.get('/maps/:sn/sync-operation/:id', (req: Request, res: Response) => {
  const snapshot = getMapApplySnapshot(req.params.id);
  if (!snapshot || snapshot.sn !== req.params.sn) { res.sendStatus(404); return; }
  res.type('application/zip').send(snapshot.bytes);
});

// ── Polygon-offset calibratie ───────────────────────────────────────────────
// Verhuisd van adminStatus.ts (POST /api/admin-status/maps/:sn/apply-polygon-offset)
// zodat de dashboard-nudge-UI (dashboard-auth, geen admin-auth) hem kan
// aanroepen. Toepassen loopt via dezelfde bevestigde kaartprocedure.
const MAX_OFFSET_M = 1.0;

/** Pure validatie van de request body — apart geëxporteerd zodat de route
 *  zonder MQTT/DB-mocks getest kan worden. */
export function validateOffsetBody(body: unknown): { ok: true; dx: number; dy: number } | { ok: false } {
  const b = (body ?? {}) as { dx_m?: unknown; dy_m?: unknown };
  const dx = typeof b.dx_m === 'number' ? b.dx_m : NaN;
  const dy = typeof b.dy_m === 'number' ? b.dy_m : NaN;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return { ok: false };
  return { ok: true, dx, dy };
}

// POST /api/dashboard/maps/:sn/apply-offset
dashboardRouter.post('/maps/:sn/apply-offset', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const parsed = validateOffsetBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ ok: false, error: 'dx_m and dy_m must be finite numbers' });
    return;
  }
  const { dx, dy } = parsed;
  if (Math.abs(dx) > MAX_OFFSET_M || Math.abs(dy) > MAX_OFFSET_M) {
    res.status(400).json({ ok: false, error: T`De verschuiving mag per as hoogstens ${MAX_OFFSET_M} m zijn` });
    return;
  }

  if (rejectUnlessOpenNova(sn, req, res, M`De kaart verschuiven`)) return;

  const ok = await autoPushMapsInBackground(sn, { x: dx, y: dy });
  res.status(ok ? 200 : 409).json({ ok, reason: ok ? null : 'map_apply_failed', dx_m: dx, dy_m: dy });
});

// POST /api/dashboard/maps/:sn/dock-and-save — stuur maaier naar station (go_to_charge + ArUco)
// en sla charger positie op zodra de maaier gedockt is.
// Gebruikt na autonomous mapping: maaier staat in het veld, moet terug naar station.
dashboardRouter.post('/maps/:sn/dock-and-save', (req: Request, res: Response) => {
  const { sn } = req.params;
  const MAX_WAIT = 5 * 60 * 1000; // 5 min
  const POLL_INTERVAL = 5000;
  const start = Date.now();

  // Stuur go_to_charge — maaier navigeert via GPS + ArUco QR scan voor final approach
  publishToDevice(sn, goToChargePayload(sn));
  console.log(`[CHARGER] go_to_charge gestuurd naar ${sn}, wacht op docking...`);

  const check = () => {
    const snap = getDeviceSnapshot(sn);
    const state = snap?.battery_state;
    if (state === 'CHARGING' || state === 'FULL') {
       publishToDevice(sn, { save_recharge_pos: { mapName: 'map0', map0: '', cmd_num: getNextCmdNum(sn) } });
      console.log(`[CHARGER] Maaier ${sn} gedockt, save_recharge_pos gestuurd`);
      res.json({ ok: true, waited: Date.now() - start });
      return;
    }
    if (Date.now() - start > MAX_WAIT) {
      console.warn(`[CHARGER] Timeout: maaier ${sn} niet op station na ${MAX_WAIT / 1000}s`);
      res.json({ ok: false, error: 'timeout', waited: MAX_WAIT });
      return;
    }
    setTimeout(check, POLL_INTERVAL);
  };
  // Geef maaier 3s om te beginnen met navigeren
  setTimeout(check, 3000);
});

// Kept as an explicit rejection for older dashboards/apps.
dashboardRouter.post('/maps/:sn/recalibrate-charging-pose', (req: Request, res: Response) => {
  if (rejectUnlessOpenNova(req.params.sn, req, res, M`Herankeren`)) return;
  res.status(410).json({ ok: false, error: 'Charging-pose recalibration was retired. Open the reanchor wizard to check the existing dock reference.' });
});

// POST /api/dashboard/maps/:sn/import-zip — importeer kaarten uit een Novabot ZIP
dashboardRouter.post('/maps/:sn/import-zip', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const body = req.body as {
    zipPath?: string;
  };

  if (!body.zipPath) {
    res.status(400).json({ error: T`zipPath is vereist` });
    return;
  }

  try {
    const result = parseMapZip(body.zipPath);
    if (!result) {
      res.status(400).json({ error: T`Kon ZIP niet parsen` });
      return;
    }

    // Sla werkgebieden op — lokale coördinaten direct uit CSV
    let imported = 0;
    for (const area of result.areas) {
      if (area.type !== 'work') continue;

      const mapId = `imported_map${area.mapIndex}_${Date.now()}`;
      const points = area.points;
      const bounds = {
        minX: Math.min(...points.map(p => p.x)),
        maxX: Math.max(...points.map(p => p.x)),
        minY: Math.min(...points.map(p => p.y)),
        maxY: Math.max(...points.map(p => p.y)),
      };

      const added = mapRepo.insertIfMissing({
        source: 'import',
        map_id: mapId,
        mower_sn: sn,
        map_name: `Imported map${area.mapIndex}`,
        file_name: areaFileName(area),
        map_area: JSON.stringify(points),
        map_max_min: JSON.stringify(bounds),
      });
      if (added) imported++;
    }

    res.json({
      ok: true,
      imported,
      totalAreas: result.areas.length,
      chargingPose: result.chargingPose,
    });
  } catch (err) {
    res.status(500).json({ error: T`Import mislukt`, details: String(err) });
  }
});

// POST /api/dashboard/maps/:sn/upload-zip — upload + import kaarten uit base64 ZIP
dashboardRouter.post('/maps/:sn/upload-zip', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { data } = req.body as { data?: string }; // base64 encoded ZIP

  if (!data) {
    res.status(400).json({ error: T`data (base64 ZIP) is vereist` });
    return;
  }

  // The serial ends up in a file name that parseMapZip hands to unzip; keep it
  // to the characters a serial has, so nothing else can ride along.
  if (!/^[A-Za-z0-9_-]+$/.test(sn)) {
    res.status(400).json({ error: T`Ongeldig serienummer` });
    return;
  }
  try {
    const tmpPath = path.join(os.tmpdir(), `map_upload_${sn}_${Date.now()}.zip`);
    const { writeFileSync, unlinkSync } = await import('fs');
    writeFileSync(tmpPath, Buffer.from(data, 'base64'));

    const result = parseMapZip(tmpPath);
    unlinkSync(tmpPath); // cleanup

    if (!result) {
      res.status(400).json({ error: T`Kon ZIP niet parsen` });
      return;
    }

    let imported = 0;
    for (const area of result.areas) {
      if (area.type !== 'work') continue;
      const mapId = `uploaded_map${area.mapIndex}_${Date.now()}`;
      const points = area.points;
      const bounds = {
        minX: Math.min(...points.map((p: any) => p.x)),
        maxX: Math.max(...points.map((p: any) => p.x)),
        minY: Math.min(...points.map((p: any) => p.y)),
        maxY: Math.max(...points.map((p: any) => p.y)),
      };

      const added = mapRepo.insertIfMissing({
        source: 'import',
        map_id: mapId,
        mower_sn: sn,
        map_name: `Uploaded map ${area.mapIndex}`,
        file_name: areaFileName(area),
        map_area: JSON.stringify(points),
        map_max_min: JSON.stringify(bounds),
      });
      if (added) imported++;
    }

    // Preserve obstacle sub-indices and channel endpoints, including their IDs.
    for (const area of result.areas) {
      if (area.type === 'work') continue;
      const fileName = areaFileName(area);
      const mapId = `uploaded_${fileName}_${Date.now()}`;
      const added = mapRepo.insertIfMissing({
        source: 'import',
        map_id: mapId,
        mower_sn: sn,
        map_name: `${area.type} ${area.mapIndex}`,
        file_name: fileName,
        map_type: area.type,
        map_area: JSON.stringify(area.points),
      });
      if (added) imported++;
    }

    console.log(`[MAP-IMPORT] Uploaded ZIP for ${sn}: ${imported} areas imported`);
    res.json({ ok: true, imported, totalAreas: result.areas.length, chargingPose: result.chargingPose });
  } catch (err) {
    res.status(500).json({ error: T`Upload import mislukt`, details: String(err) });
  }
});

// ── Map calibratie endpoints ──────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface CalibrationRow {
  mower_sn: string;
  offset_lat: number;
  offset_lng: number;
  rotation: number;
  scale: number;
  charger_lat: number | null;
  charger_lng: number | null;
  gps_charger_lat: number | null;
  gps_charger_lng: number | null;
  updated_at: string;
}

// GET /api/dashboard/calibration/:sn — haal calibratie op
function calibrationDto(sn: string) {
  const row = mapRepo.getCalibration(sn);
  return row
      ? { offsetLat: row.offset_lat, offsetLng: row.offset_lng, rotation: row.rotation, scale: row.scale,
          chargerLat: row.charger_lat, chargerLng: row.charger_lng,
          gpsChargerLat: row.gps_charger_lat, gpsChargerLng: row.gps_charger_lng,
          polygon_offset_x_m: row.polygon_offset_x_m, polygon_offset_y_m: row.polygon_offset_y_m }
      : { offsetLat: 0, offsetLng: 0, rotation: 0, scale: 1,
          chargerLat: null, chargerLng: null, gpsChargerLat: null, gpsChargerLng: null };
}
dashboardRouter.get('/calibration/:sn', (req: Request, res: Response) => {
  res.json({ calibration: calibrationDto(req.params.sn) });
});

// GET /api/dashboard/mdns-conflict — detect a SECOND OpenNova server advertising
// the same opennovabot.local on the LAN (e.g. a local `npm run dev` box). Mowers
// resolve mDNS before DNS, so a competitor can silently steal them. The dashboard
// renders a banner when competitors[] is non-empty.
dashboardRouter.get('/mdns-conflict', (_req: Request, res: Response) => {
  const adv = getActiveAdvertisement();
  res.json({
    self: adv?.ip ?? null,
    hostnames: adv?.hostnames ?? [],
    competitors: getCompetingServers(),
  });
});

// PUT /api/dashboard/calibration/:sn — sla calibratie op
dashboardRouter.post('/calibration/:sn/dock-photo', async (req: Request, res: Response) => {
  try {
    const result = await alignDockPhoto(req.params.sn, req.body?.lat, req.body?.lng);
    emitMapsChanged(req.params.sn);
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(409).json({ ok: false, error: errorText(langOf(req), error) });
  }
});

dashboardRouter.put('/calibration/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const { offsetLat, offsetLng, rotation, scale, chargerLat, chargerLng,
    gpsChargerLat, gpsChargerLng } = req.body as {
    offsetLat?: number;
    offsetLng?: number;
    rotation?: number;
    scale?: number;
    chargerLat?: number | null;
    chargerLng?: number | null;
    gpsChargerLat?: number | null;
    gpsChargerLng?: number | null;
  };

  mapRepo.setCalibration(sn, {
    offset_lat: offsetLat ?? 0,
    offset_lng: offsetLng ?? 0,
    rotation: rotation ?? 0,
    scale: scale ?? 1,
    charger_lat: chargerLat ?? null,
    charger_lng: chargerLng ?? null,
    gps_charger_lat: gpsChargerLat ?? null,
    gps_charger_lng: gpsChargerLng ?? null,
  });
  emitMapsChanged(sn);
  res.json({ ok: true });
});

// POST /api/dashboard/maps/convert — converteer coördinaten (voor debugging)
dashboardRouter.post('/maps/convert', (req: Request, res: Response) => {
  const T = reqT(req);
  const body = req.body as {
    direction: 'gps-to-local' | 'local-to-gps';
    origin: GpsPoint;
    points: Array<GpsPoint | { x: number; y: number }>;
  };

  if (!body.direction || !body.origin || !body.points) {
    res.status(400).json({ error: T`direction, origin, en points zijn vereist` });
    return;
  }

  if (body.direction === 'gps-to-local') {
    const result = (body.points as GpsPoint[]).map(p => gridGpsToLocal(p, body.origin));
    res.json({ points: result });
  } else {
    const result = (body.points as Array<{ x: number; y: number }>).map(p =>
      gridLocalToGps(p, body.origin)
    );
    res.json({ points: result });
  }
});

// ── Demo/simulatie modus ────────────────────────────────────────

dashboardRouter.post('/demo/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const { enabled } = req.body as { enabled: boolean };
  setDemo(sn, !!enabled);
  res.json({ ok: true, ...getDemoStatus(sn) });
});
dashboardRouter.get('/demo/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  res.json({ sn, ...getDemoStatus(sn) });
});

// ── MQTT command publishing ─────────────────────────────────────

// Own-dock recovery uses bounded body-relative motion before trusting the heading.
class ReanchorError extends TextError {}
type ReanchorPhase = 'idle' | 'check' | 'relock' | 'dock' | 'anchor' | 'verify' | 'done' | 'error';
// detail: the mower's own reason for a stop (DockMotionError.raw), for remote
// diagnosis; the screen shows `message`.
interface ReanchorStat { phase: ReanchorPhase; message: Msg; ok?: boolean; error?: string; detail?: string; pose?: { x: number; y: number }; dist?: number; ts: number; revision: number; cycleId: string; }
type ReanchorCycle = { id: string; revision: number; operatorAt: number; startedAt: number; cancelled: boolean; finished: boolean; motionId?: string };
const reanchorStatus = new Map<string, ReanchorStat>();
const reanchorCycles = new Map<string, ReanchorCycle>();
const reanchorSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
function setReanchor(sn: string, cycle: ReanchorCycle, phase: ReanchorPhase, message: Msg, extra: Partial<ReanchorStat> = {}): void {
  reanchorStatus.set(sn, { phase, message, ts: Date.now(), revision: cycle.revision, cycleId: cycle.id, ...extra });
}
function stopReanchor(sn: string, cycle: ReanchorCycle): void {
  cycle.cancelled = true;
  if (cycle.motionId) publishToExtended(sn, { dock_measurement_control: { motion_id: cycle.motionId, action: 'stop' } });
}
function checkReanchor(sn: string, cycle: ReanchorCycle): void {
  if (cycle.cancelled || performance.now() - cycle.operatorAt > 5_000 || performance.now() - cycle.startedAt > 300_000 ||
      !isDeviceOnline(sn) || getFrameRevision(sn) !== cycle.revision || isMapInstallPending(sn)) {
    stopReanchor(sn, cycle);
    throw new ReanchorError(M`Procedure gestopt: toezicht, verbinding of kaartreferentie ontbreekt. Zet de maaier op zijn eigen dock en probeer opnieuw.`);
  }
}
function sameReanchorOrigin(actual: unknown, expected: Origin): boolean {
  const value = actual as Partial<Origin> | undefined;
  // The firmware's reanchor_pos reply carries x, y and utm_zone only; pos.json
  // also has z: 0. Requiring z here reported every successful write as
  // "not loaded" (review 2026-09-28).
  return !!value && value.utm_zone === expected.utm_zone && (value.z ?? 0) === (expected.z ?? 0) &&
    Number.isFinite(value.x) && Number.isFinite(value.y) && Math.hypot(value.x! - expected.x, value.y! - expected.y) <= .002;
}

async function runAutoReanchor(sn: string, cycle: ReanchorCycle): Promise<void> {
  try {
    await withMowerMapOperation(sn, async operation => {
      operation.onManualControl = () => stopReanchor(sn, cycle);
      // An old client or a lost HTTP start response must never start movement.
      while (!Number.isFinite(cycle.operatorAt) && !cycle.cancelled && performance.now() - cycle.startedAt < 5_000) await reanchorSleep(100);
      const check = () => checkReanchor(sn, cycle);
      check();
      const anchor = getPolygonAnchor(sn);
      if (!anchor) throw new ReanchorError(M`Dockanker ontbreekt of dockkanalen spreken elkaar tegen.`);
      const before = await readMowerMapSnapshot(sn, operation);
      check();
      if (!before || !snapshotAnchorMatches(before, anchor)) throw new ReanchorError(M`De dockankers in server, kanalen en maaierbestanden spreken elkaar tegen. Eerst onderzoeken; niets gewijzigd.`);
      // The firmware checks anchor_x/anchor_y against its own saved dock to the
      // millimetre, and the measurement uses that dock too. The channel only has
      // to agree within the 2 cm snapshotAnchorMatches already enforced above; a
      // 1 mm channel-to-dock rule refused a freshly mapped mower whose channel
      // started 1-2 cm from the dock, while the dock channel repair (also 2 cm)
      // reported nothing to repair (FB report, Nov 2026).
      const savedDock = snapshotDockPose(before);
      if (!savedDock) throw new ReanchorError(M`Geen eenduidige opgeslagen dockpositie.`);
      const pending = getPendingReanchor(sn);
      let needsPostWriteCheck = false;
      if (pending) {
        // Persisted before dispatch: a timeout/restart cannot erase an uncertain write.
        const record = JSON.parse(pending) as { backupDir: string; expected: Origin };
        const backup = JSON.parse(fs.readFileSync(path.join(record.backupDir, 'before.json'), 'utf8')) as { sn: string; snapshot: Record<string, unknown> };
        if (backup.sn !== sn) throw new ReanchorError(M`Herankerbackup hoort bij een andere maaier.`);
        assertReanchorFiles(backup.snapshot, before);
        needsPostWriteCheck = sameReanchorOrigin(JSON.parse(String(before.pos_json)).utm_origin, record.expected);
        if (!needsPostWriteCheck && before.pos_json !== backup.snapshot.pos_json) throw new ReanchorError(M`De oorsprong wijkt af van zowel de backup als het voorgestelde herstel. Eerst onderzoeken.`);
      }
      let movementStarted = false;
      const roundTrip = async (snapshot: Record<string, unknown>, afterWrite: boolean) => {
        const departure = freshPositionState(sn);
        // Loading a written origin leaves the localization unaligned (no pose)
        // until the mower has driven: only this departure can align it again.
        if (!departure.docked || (!afterWrite && (!departure.running || !departure.pose))) throw new ReanchorError(M`Begin stilstaand op het eigen dock met vers laadcontact en lokalisatie.`);
        const signature = frameSnapshotSignature(snapshot);
        // 1.15 m puts the mower mid-window where auto_recharge_server starts its
        // visual approach directly (the mower checks 0.95..1.40 m from the departure pose).
        const move = (action: 'reverse' | 'dock', chargePose?: DockPose) => guardedDockMove(sn, operation,
          { action, distance: action === 'reverse' ? 1.15 : 0, fromDock: action === 'reverse', signature, ...(chargePose ? { chargePose } : {}),
            ...(afterWrite && action === 'reverse' ? { unaligned: true } : {}) }, check,
          id => { cycle.motionId = id; }, () => {
            if (movementStarted) return;
            // The native arm has confirmed v3 and all preflight checks passed.
            // From the first movement dispatch onward, failures require recovery.
            markFrameUnvalidated(sn, { preservePhotoDock: true });
            cycle.revision = getFrameRevision(sn);
            disarmEdgeWatch(sn, 'own-dock reanchor');
            movementStarted = true;
            setReanchor(sn, cycle, 'relock', M`De maaier rijdt begrensd achteruit om de richting te initialiseren. Blijf bij de maaier.`);
          });
        setReanchor(sn, cycle, 'relock', M`De maaier rijdt begrensd achteruit om de richting te initialiseren. Blijf bij de maaier.`);
        const left = await move('reverse');
        // A pose-free departure reports no start pose. The written origin puts
        // the docked mower on its saved dock by construction, so that is where
        // it left from; the mower still checks its start window against it.
        const dockPose = returnChargePose(left.startPose ?? { x: savedDock.x, y: savedDock.y, yaw: savedDock.orientation }, savedDock.orientation);
        rememberDockedPose(sn, dockPose, cycle.revision);
        const outside = await settleDockMotion(sn, false, check);
        if (afterWrite && Math.hypot(outside.x - anchor.x, outside.y - anchor.y) < .4) throw new ReanchorError(M`Na de oorsprongwijziging is geen verse gelokaliseerde positie minstens 40 cm van het dock gemeten.`);
        setReanchor(sn, cycle, 'dock', M`De maaier keert met de camera terug op het eigen dock. Blijf toezicht houden.`);
        await move('dock', dockPose);
        await settleDockMotion(sn, true, check);
        const current = await readMowerMapSnapshot(sn, operation);
        assertReanchorFiles(snapshot, current);
        if (current.pos_json !== snapshot.pos_json || !snapshotAnchorMatches(current, anchor)) throw new ReanchorError(M`De kaartreferentie is tijdens de dockrit gewijzigd.`);
        check();
        setReanchor(sn, cycle, 'verify', M`Verse gedockte voertuigpositie en antennetransformatie meten.`);
        const measured = await measureReanchorDock(sn, operation, current);
        check();
        const currentAnchor = getPolygonAnchor(sn);
        if (!currentAnchor || Math.hypot(currentAnchor.x - anchor.x, currentAnchor.y - anchor.y) > .001) throw new ReanchorError(M`Dockanker gewijzigd tijdens de procedure.`);
        return measured;
      };
      let measured = await roundTrip(before, needsPostWriteCheck);
      if (measured.dist > REANCHOR_TOLERANCE_M || measured.latestDist > REANCHOR_TOLERANCE_M) {
        if (needsPostWriteCheck) throw new ReanchorError(M`De eerdere oorsprongwijziging is nog niet bevestigd binnen 5 cm. Eerst de meetkwaliteit en het vaste dock onderzoeken.`);
        check();
        const expected = measured.expected;
        const backupDir = path.resolve(process.env.STORAGE_PATH ?? './storage', 'reanchor', operation.id);
        mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, 'before.json'), JSON.stringify({ sn, snapshot: before, measured }), { flag: 'wx' });
        setPendingReanchor(sn, JSON.stringify({ backupDir, expected }));
        setReanchor(sn, cycle, 'anchor', M`De gemeten GPS-oorsprong herstellen; dockanker en zones blijven vast.`);
        const response = await operation.command('reanchor_pos', { protocol: 'base-link-reanchor-v1',
          frame_fingerprint: measured.signature, utm_origin: expected, anchor_x: savedDock.x, anchor_y: savedDock.y }, 90_000);
        check();
        const echoed = response?.anchor as { x?: number; y?: number } | undefined;
        if (response?.result !== 0 || response.protocol !== 'base-link-reanchor-v1' || !sameReanchorOrigin(response.utm_origin, expected) || echoed?.x !== savedDock.x || echoed?.y !== savedDock.y) {
          throw new ReanchorError(M`Oorsprong niet aantoonbaar geladen. De vervolgcontrole blijft opgeslagen; opnieuw starten leest eerst de uitkomst terug.`);
        }
        const loaded = await readMowerMapSnapshot(sn, operation);
        assertReanchorFiles(before, loaded);
        if (!sameReanchorOrigin(JSON.parse(String(loaded.pos_json)).utm_origin, expected)) throw new ReanchorError(M`Geladen oorsprong wijkt af van de bevestigde voertuigmeting.`);
        check();
        measured = await roundTrip(loaded, true);
        if (measured.dist > REANCHOR_TOLERANCE_M || measured.latestDist > REANCHOR_TOLERANCE_M) throw new ReanchorError(M`Gedockte voertuigpositie wijkt meer dan 5 cm af van het vaste dockanker.`);
      }
      check();
      setPendingReanchor(sn, null);
      clearFrameUnvalidated(sn);
      setReanchor(sn, cycle, 'done', M`Frame gecontroleerd: ${measured.dist.toFixed(2)} m van het vaste dockanker.`, { ok: true, pose: measured.base, dist: measured.dist });
    }, true);
  } catch (error) {
    setReanchor(sn, cycle, 'error', error instanceof TextError ? error.msg : M`${error instanceof Error ? error.message : String(error)}`,
      { error: 'reanchor_failed', ok: false, ...(error instanceof DockMotionError && error.raw ? { detail: error.raw } : {}) });
  } finally {
    stopReanchor(sn, cycle);
    cycle.finished = true;
  }
}

dashboardRouter.get('/reanchor/:sn/status', (req: Request, res: Response) => {
  const { sn } = req.params;
  const saved = reanchorStatus.get(sn);
  const stored = saved?.revision === getFrameRevision(sn) && !(saved.phase === 'done' && isFrameUnvalidated(sn)) ? saved : undefined;
  const state = freshPositionState(sn);
  const cycle = reanchorCycles.get(sn);
  res.json({ ok: true, status: { protocol: 'supervised-reanchor-v2', ...(stored ?? { phase: 'idle', ts: 0 }), message: stored ? renderMsg(langOf(req), stored.message) : '',
    active: !!cycle && !cycle.finished, onDock: state.docked, rtkFixed: state.fixed, relocked: false,
    installPending: isMapInstallPending(sn), verificationPending: !!getPendingReanchor(sn) } });
});

dashboardRouter.post('/reanchor/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const action = req.body?.action ?? 'auto';
  const T = reqT(req);
  if (rejectUnlessOpenNova(sn, req, res, M`Herankeren`)) return;
  if (action === 'pulse' || action === 'stop') {
    const cycle = reanchorCycles.get(sn);
    if (!cycle || req.body.cycleId !== cycle.id) { res.status(409).json({ ok: false, error: T`Onbekende herankercyclus.` }); return; }
    if (action === 'stop') stopReanchor(sn, cycle);
    else if (!cycle.finished) {
      if (cycle.cancelled || (Number.isFinite(cycle.operatorAt) ? performance.now() - cycle.operatorAt : performance.now() - cycle.startedAt) >= 5_000) {
        stopReanchor(sn, cycle); res.status(409).json({ ok: false, error: T`Toezicht verlopen. Start een nieuwe cyclus.` }); return;
      }
      cycle.operatorAt = performance.now();
    }
    res.json({ ok: true }); return;
  }
  if (['drive', 'spin', 'dock', 'verify', 'continue_dock'].includes(action)) {
    res.status(410).json({ ok: false, error: T`Open de actuele herankerwizard en start de volledige controle.` }); return;
  }
  if (isMowerMapOperationBusy(sn)) { res.status(409).json({ ok: false, error: T`Er loopt al een kaart- of herankeractie.` }); return; }
  if (action === 'invalidate') { markFrameUnvalidated(sn); reanchorStatus.delete(sn); res.json({ ok: true }); return; }
  if (action !== 'auto') { res.status(400).json({ ok: false, error: T`Onbekende actie` }); return; }
  if (req.body.mode !== 'supervised-v2' || req.body.ownDockUnmoved !== true) {
    res.status(409).json({ ok: false, error: T`Open de bijgewerkte wizard en bevestig dat de maaier op zijn eigen onverplaatste dock staat. Deze procedure omvat rijden onder toezicht.` }); return;
  }
  if (isMapInstallPending(sn)) {
    res.status(409).json({ ok: false, error: T`Een kaartinstallatie is niet bevestigd. Herstel die installatie eerst; herankeren kan deze fout niet oplossen.` }); return;
  }
  const state = freshPositionState(sn);
  if (!isDeviceOnline(sn) || !state.docked || !state.fixed) {
    res.status(409).json({ ok: false, error: T`Herankeren vereist een online maaier op zijn eigen dock, verse RTK Fixed en een eenduidig dockanker.` }); return;
  }
  // Told apart from the line above: an owner without any dock channel could not
  // see which of the four conditions failed (field report, Oct 2026).
  if (!getPolygonAnchor(sn)) {
    res.status(409).json({ ok: false, reason: 'no_dock_anchor', error: T`Er is geen dockkanaal, dus de server heeft geen dockanker om op te herankeren. Herstel eerst het dockkanaal onder Instellingen, Herstel.` }); return;
  }
  // The cycle's first step needs a stable docked pose with the localization
  // RUNNING. A mower that has not localized yet (normal right after a boot on
  // the dock) is refused here, before anything is invalidated.
  // Except with an origin write awaiting its check drive: the load itself left
  // the localization unaligned, and the cycle's own departure aligns it.
  if (!getPendingReanchor(sn) && (!state.running || !stablePosition(sn, { docked: true }))) {
    res.status(409).json({ ok: false, error: T`Herankeren vereist een gelokaliseerde maaier (RUNNING) met acht verse, stabiele RTK Fixed-metingen op het dock. Rij zo nodig eerst een stukje met de joystick en dock opnieuw.` }); return;
  }
  const cycle: ReanchorCycle = { id: crypto.randomUUID(), revision: getFrameRevision(sn), operatorAt: -Infinity, startedAt: performance.now(), cancelled: false, finished: false };
  reanchorCycles.set(sn, cycle);
  setReanchor(sn, cycle, 'check', M`Dockanker en maaierbestanden controleren. Bevestiging van toezicht afwachten.`);
  void runAutoReanchor(sn, cycle);
  res.json({ ok: true, cycleId: cycle.id });
});

dashboardRouter.post('/command/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { command } = req.body as { command?: Record<string, unknown> };

  if (!command || typeof command !== 'object') {
    res.status(400).json({ error: T`command object is vereist` });
    return;
  }

  const areaError = getMowingAreaError(command, {
    swVersion: mowerSwVersion(sn, deviceCache.get(sn)?.get('sw_version')),
  }, reqT(req));
  if (areaError) {
    res.status(422).json({ ok: false, reason: 'unsupported_mowing_area', error: areaError });
    return;
  }

  const { force } = req.query as { force?: string };
  if (!force && !isDemoMode(sn) && !isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }

  // The OpenNova app's fallback start for a mow_zone whose first phase it
  // missed: the drive has just started, so it is not sent (and does not kill
  // the drive or disarm the edge watcher). See isDuplicateZoneStart.
  const zoneCache = deviceCache.get(sn);
  if (isDuplicateZoneStart(command, zoneCache?.get('mow_zone_phase'), Number(zoneCache?.get('mow_zone_phase_at')), Date.now())) {
    console.log(`[DASHBOARD] ${sn}: ${Object.keys(command)[0]} dropped, mow_zone_drive started ${zoneCache?.get('mow_zone_phase')} just now`);
    res.json({ ok: true, ignored: 'zone_drive_starting' });
    return;
  }

  // Rand-dag watcher: elke handmatige start of stop via deze generieke
  // command-route (de OpenNova-app gebruikt dit pad) maakt een gearmde
  // randmaai ongeldig — de arm hoort bij de geplande beurt, niet bij wat de
  // gebruiker daarna zelf start of stopt (finding 4).
  if ('stop_navigation' in command || 'start_navigation' in command || 'start_run' in command) {
    disarmEdgeWatch(sn, `handmatig ${Object.keys(command)[0]} via command-route`);
  }

  // Auto-encrypt voor LFI-apparaten — maaier (v6+) en charger (v0.4.0+) verwachten AES
  // Handmatige override: encrypt=true/false in body
  const { encrypt: doEncrypt, qos } = req.body as { encrypt?: boolean; qos?: number };
  // Stock v5.x mower firmware has NO AES decryption — encrypted commands
  // are silently dropped at the firmware layer, which surfaced as
  // start_cov_task vanishing into the void (issue #45: mower flickered
  // to "100% done" because the start_cov_task MQTT never reached
  // mqtt_node's handler). Detect via the sw_version sensor and force
  // plaintext for those mowers. Same rule the OTA trigger already uses.
  let isV5StockMower = false;
  if (sn.startsWith('LFIN')) {
    const sensors = deviceCache.get(sn);
    const fwVersion = sensors?.get('sw_version') || sensors?.get('mower_version') || sensors?.get('version') || '';
    isV5StockMower = fwVersion.startsWith('v5.') || fwVersion.startsWith('5.');
  }
  const shouldEncrypt = doEncrypt !== undefined
    ? doEncrypt
    : sn.startsWith('LFI') && !isV5StockMower;

  // set_para_info: bewaar alle settings in sensor cache + SQLite zodat dashboard
  // de juiste state toont (maaier retourneert GEEN get_para_info_respond)
  const paraInfo = command.set_para_info as Record<string, unknown> | undefined;
  if (paraInfo) {
    if (!deviceCache.has(sn)) deviceCache.set(sn, new Map());
    const cache = deviceCache.get(sn)!;
    const changes = new Map<string, string>();
    for (const [key, val] of Object.entries(paraInfo)) {
      if (val === undefined || val === null) continue;
      const strVal = String(val);
      cache.set(key, strVal);
      changes.set(key, strVal);
      deviceSettingsRepo.upsert(sn, key, strVal);
    }
    // Push naar dashboard zodat UI direct update
    forwardToDashboard(sn, changes);
    // Objectdetectie-cadans: stuur de nieuwe stand direct door naar de maaier
    // (extended_commands.py zet daarop de detectie-cadans tijdens maaien).
    if ('obstacle_avoidance_sensitivity' in paraInfo) republishObstacleDetection(sn);
    // LED bridge: stuur ook naar novabot/cmd/<SN> voor led_bridge.py
    if ('headlight' in paraInfo) {
      publishToTopic(`novabot/cmd/${sn}`, { led_set: Number(paraInfo.headlight) });
    }
  }

  // set_lora_info: cache addr/channel in equipment_lora_cache zodat dashboard
  // LoRa config kan tonen in de device chip dropdown
  const loraInfo = command.set_lora_info as { addr?: number; channel?: number } | undefined;
  if (loraInfo && (loraInfo.addr != null || loraInfo.channel != null)) {
    equipmentRepo.upsertLoraCachePreserving(
      sn,
      loraInfo.addr != null ? String(loraInfo.addr) : null,
      loraInfo.channel != null ? String(loraInfo.channel) : null,
    );
    // Push naar dashboard
    const loraChanges = new Map<string, string>();
    if (loraInfo.addr != null) loraChanges.set('lora_address', String(loraInfo.addr));
    if (loraInfo.channel != null) loraChanges.set('lora_channel', String(loraInfo.channel));
    forwardToDashboard(sn, loraChanges);
    console.log(`[DASHBOARD] Cached LoRa config for ${sn}: addr=${loraInfo.addr} channel=${loraInfo.channel}`);
  }

  // The two raw branches below publish with publishRawToDevice, which skips
  // publishToDevice and with it its gate (mapSync.ts). The dashboard and
  // OpenNova-app Stop / Home / Start buttons come through here, so an ending
  // command must kill a running zone drive or night patrol first, as the gate
  // does. The third branch calls publishToDevice, which gates itself: no second
  // stop_mow_zone from here.
  if ((shouldEncrypt || sn.startsWith('LFI'))
      && stopDriveBeforeEnding(sn, command, deviceCache.get(sn)?.get('mow_zone_phase'), deviceCache.get(sn)?.get('patrol_phase'),
        { toTopic: publishToTopic, toExtended: publishToExtended })) {
    console.log(`[DASHBOARD] ${sn}: zone or patrol drive running, stop_mow_zone sent before ${Object.keys(command)[0]}`);
  }

  if (shouldEncrypt) {
    const KEY_PREFIX = 'abcdabcd1234';
    const IV = Buffer.from('abcd1234abcd1234', 'utf8');
    const key = Buffer.from(KEY_PREFIX + sn.slice(-4), 'utf8');
    const json = JSON.stringify(command);
    // Pad naar 16-byte grens met null bytes (AES block size)
    const plaintext = Buffer.from(json, 'utf8');
    const padded = Buffer.alloc(Math.ceil(plaintext.length / 16) * 16, 0);
    plaintext.copy(padded);
    const cipher = crypto.createCipheriv('aes-128-cbc', key, IV);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
    console.log(`[DASHBOARD] Encrypted command (${json.length}B → ${encrypted.length}B) voor ${sn}: ${json}`);
    publishRawToDevice(sn, encrypted, (qos === 1 ? 1 : 0) as 0 | 1);
    res.json({ ok: true, command: Object.keys(command)[0], encrypted: true, size: encrypted.length, demo: isDemoMode(sn) });
  } else if (sn.startsWith('LFI')) {
    // Issue #16: when the operator passes `encrypt: false` for an LFI* SN,
    // bypass publishToDevice — its own LFI auto-encrypt branch would
    // silently re-encrypt and the override would never reach the wire.
    // waltervl hit exactly this on stock v5.x firmware.
    const json = JSON.stringify(command);
    publishRawToDevice(sn, Buffer.from(json, 'utf8'), (qos === 1 ? 1 : 0) as 0 | 1);
    console.log(`[DASHBOARD] Raw (unencrypted) command voor ${sn}: ${json}`);
    res.json({ ok: true, command: Object.keys(command)[0], encrypted: false, demo: isDemoMode(sn) });
  } else {
    // Non-LFI device — publishToDevice is safe (no auto-encrypt branch
    // triggers) and keeps the demo interceptor + standard publish path.
    publishToDevice(sn, command);
    res.json({ ok: true, command: Object.keys(command)[0], demo: isDemoMode(sn) });
  }
});

// POST /api/dashboard/reapply-para/:sn — re-send the saved para block before a mow.
//
// The mower does NOT persist set_para_info over a reconnect, so a task can start
// with reset defaults (most critically perception_level 0 = obstacle avoidance
// OFF, and path_direction 0). The app (StartMowSheet) and the scheduler
// (mowingService) already re-apply the full saved block right before every mow;
// the dashboard's start_navigation went out raw and skipped this. This endpoint
// closes that gap so a dashboard-initiated mow behaves identically: it re-sends
// the FULL saved block (selectParaRepush — a partial block would reset the
// omitted fields to 0), then waits MOW_PARA_SETTLE_MS so the mower has processed
// it before the caller fires start_navigation. No-op when nothing is saved.
dashboardRouter.post('/reapply-para/:sn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!isDemoMode(sn) && !isDeviceOnline(sn)) {
    res.status(404).json({ ok: false, error: T`Apparaat is offline` });
    return;
  }
  const para = selectParaRepush(deviceSettingsRepo.findBySn(sn));
  if (!para) {
    res.json({ ok: true, applied: false });
    return;
  }
  publishToDevice(sn, { set_para_info: para });
  await new Promise((r) => setTimeout(r, MOW_PARA_SETTLE_MS));
  res.json({ ok: true, applied: true, para });
});

// ── Direct TCP debug endpoint ───────────────────────────────────

// POST /api/dashboard/raw-tcp/:sn — stuur encrypted commando direct via TCP (bypass aedes)
dashboardRouter.post('/raw-tcp/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { command, qos } = req.body as { command?: Record<string, unknown>; qos?: number };

  if (!command) {
    res.status(400).json({ error: T`command is vereist` });
    return;
  }

  // Encrypt het commando
  const KEY_PREFIX = 'abcdabcd1234';
  const IV = Buffer.from('abcd1234abcd1234', 'utf8');
  const key = Buffer.from(KEY_PREFIX + sn.slice(-4), 'utf8');
  const json = JSON.stringify(command);
  const plaintext = Buffer.from(json, 'utf8');
  const padded = Buffer.alloc(Math.ceil(plaintext.length / 16) * 16, 0);
  plaintext.copy(padded);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, IV);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);

  console.log(`[RAW-TCP] Command: ${json} → ${encrypted.length}B encrypted`);

  const sent = writeRawPublish(sn, encrypted, (qos === 1 ? 1 : 0) as 0 | 1);
  if (sent) {
    res.json({ ok: true, command: Object.keys(command)[0], encrypted: true, size: encrypted.length, method: 'raw-tcp' });
  } else {
    res.status(404).json({ error: T`Geen TCP socket voor ${sn}` });
  }
});

// ── Work records (mowing history) ────────────────────────────────

interface WorkRecordRow {
  record_id: string;
  user_id: string;
  equipment_id: string | null;
  work_record_date: string;
  work_status: string | null;
  work_time: number | null;
  work_area_m2: number | null;
  cut_grass_height: number | null;
  map_names: string | null;
  start_way: string | null;
  schedule_id: string | null;
  week: string | null;
  date_time: string | null;
  path_direction: number | null;
}

// ── Garden render (3D visualisation of the real garden) ──────────────────
// The model call costs money and leaves the machine, so it only ever runs from
// this explicit POST; everything else just serves what was generated.

// GET /api/dashboard/render/:sn — what exists per framing, and which variant fits now.
dashboardRouter.get('/render/:sn', async (req: Request, res: Response) => {
  const { sn } = req.params;
  const gr = await import('../services/gardenRender.js');
  if (!gr.isValidSn(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const framings = gr.framingStatus(sn);
  const available = !!(framings.flat || framings.iso);
  res.json({
    available,
    framings,
    variant: available ? await gr.variantForNow(sn) : null,
    credentials: gr.getCredentials().mode,
    hasDronePhoto: !!(await import('./droneOverlay.js')).readMeta(sn),
  });
});

// GET /api/dashboard/render/:sn/image?framing=flat|iso&variant=auto|day|night — the picture.
dashboardRouter.get('/render/:sn/image', async (req: Request, res: Response) => {
  const { sn } = req.params;
  const gr = await import('../services/gardenRender.js');
  if (!gr.isValidSn(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const framing = req.query.framing === 'iso' ? 'iso' : 'flat';
  const asked = String(req.query.variant ?? 'auto');
  const variant = asked === 'day' || asked === 'night' ? asked : await gr.variantForNow(sn);
  const file = gr.renderFile(sn, variant, framing);
  if (!file) { res.status(404).json({ error: 'no render' }); return; }
  res.setHeader('Content-Type', file.endsWith('.png') ? 'image/png' : 'image/jpeg');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Render-Variant', variant);
  res.send(fs.readFileSync(file));
});

// GET /api/dashboard/render/:sn/composite — the geometry we send to the model,
// useful on its own (exact zone on the aerial) and for debugging a bad render.
dashboardRouter.get('/render/:sn/composite', async (req: Request, res: Response) => {
  const { sn } = req.params;
  const gr = await import('../services/gardenRender.js');
  if (!gr.isValidSn(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  const file = gr.compositePath(sn);  // built inside the service, behind the same SN guard
  if (fs.existsSync(file)) { res.setHeader('Content-Type', 'image/png'); res.send(fs.readFileSync(file)); return; }
  try {
    const base = await gr.baseImage(sn, req.query.source === 'drone' ? 'drone' : 'aerial');
    if (!base) { res.status(409).json({ error: 'no_base_image' }); return; }
    res.setHeader('Content-Type', 'image/png');
    res.send(await gr.compositeImage(sn, base));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// POST /api/dashboard/render/:sn — generate both variants. Body: { source? }
const renderLocks = new Set<string>();
dashboardRouter.post('/render/:sn', async (req: Request, res: Response) => {
  const { sn } = req.params;
  const { isValidSn } = await import('../services/gardenRender.js');
  if (!isValidSn(sn)) { res.status(400).json({ error: 'invalid sn' }); return; }
  if (renderLocks.has(sn)) { res.status(409).json({ error: 'busy' }); return; }
  renderLocks.add(sn);
  try {
    const gr = await import('../services/gardenRender.js');
    const body = req.body as { source?: 'aerial' | 'drone'; framing?: 'iso' | 'flat'; view?: unknown };
    const out = await gr.generateRenders(sn, { source: body?.source, framing: body?.framing, view: gr.checkView(sn, body?.view) });
    res.json(out);
  } catch (err) {
    const msg = (err as Error).message;
    const status = msg === 'no_credentials' || msg === 'no_base_image' ? 409 : 502;
    res.status(status).json({ ok: false, error: msg });
  } finally {
    renderLocks.delete(sn);
  }
});

// GET/PUT /api/dashboard/render-settings — the key or relay token (never echoed).
dashboardRouter.get('/render-settings', async (_req: Request, res: Response) => {
  const gr = await import('../services/gardenRender.js');
  res.json({
    mode: gr.getCredentials().mode,
    model: process.env.RENDER_MODEL ?? 'gpt-image-2.5-sunburst',
    credits: await gr.relayCredits(),
  });
});
dashboardRouter.put('/render-settings', async (req: Request, res: Response) => {
  const gr = await import('../services/gardenRender.js');
  const body = req.body as { openaiKey?: string | null; relayToken?: string | null };
  gr.setCredentials(body);
  res.json({ mode: gr.getCredentials().mode });
});

// GET /api/dashboard/work-records/:sn/summary — totalen (week/maand/jaar/alles)
// + mes-onderhoud. Kalendergrenzen in de server-TZ (container TZ).
dashboardRouter.get('/work-records/:sn/summary', async (req: Request, res: Response) => {
  const { sn } = req.params;
  const { getBladeStatus, toRecordDate } = await import('../services/bladeMaintenance.js');
  const equipmentId = equipmentRepo.findByMowerSn(sn)?.equipment_id ?? sn;
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(startOfDay); week.setDate(week.getDate() - ((week.getDay() + 6) % 7)); // maandag
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  const year = new Date(now.getFullYear(), 0, 1);
  const sum = (since: Date | null) => messageRepo.sumWorkByEquipmentIdSince(equipmentId, since ? toRecordDate(since) : '');
  res.json({
    week: sum(week), month: sum(month), year: sum(year), allTime: sum(null),
    blade: getBladeStatus(sn),
  });
});

// PUT /api/dashboard/maintenance/:sn — { bladeReplaced?: true, bladeIntervalHours?: number }
dashboardRouter.put('/maintenance/:sn', async (req: Request, res: Response) => {
  const { setBladeMaintenance } = await import('../services/bladeMaintenance.js');
  const body = req.body as { bladeReplaced?: boolean; bladeIntervalHours?: number };
  res.json({ blade: setBladeMaintenance(req.params.sn, { replaced: body.bladeReplaced === true, intervalHours: body.bladeIntervalHours }) });
});

// GET /api/dashboard/work-records/:sn — maaigeschiedenis
dashboardRouter.get('/work-records/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  const offset = parseInt(req.query.offset as string) || 0;

  // saveCutGrassRecord stores rows under equipment.equipment_id (UUID) when
  // a paired equipment row exists, otherwise falls back to the SN literal.
  // The OpenNova app passes the SN here directly, so resolve to UUID first
  // and keep the SN as a fallback for charger-only / unbound mowers.
  const equip = equipmentRepo.findByMowerSn(sn);
  const equipmentId = equip?.equipment_id ?? sn;

  const total = messageRepo.countWorkRecordsByEquipmentId(equipmentId);
  const rows = messageRepo.findWorkRecordsByEquipmentId(equipmentId, limit, offset) as WorkRecordRow[];

  // Resolve `mapNames` (firmware slot index, e.g. "1") to the user's
  // alias from the maps table (e.g. "Achtertuin"). The mower posts
  // either a single index, a comma/space-separated list (multi-map
  // session), or a JSON array — handle all three so future firmware
  // tweaks don't silently break the display. Falls back to the raw
  // value when no DB row matches the slot.
  const workMaps = mapRepo.findByMowerSnAndType(sn, 'work');
  const aliasByCanonical = new Map<string, string>();
  for (const m of workMaps) {
    if (m.canonical_name && m.map_name) {
      aliasByCanonical.set(m.canonical_name, m.map_name);
    }
  }
  // Firmware encodes the per-task map selection as a DECIMAL POSITIONAL
  // BITMASK (per docs/reference/MOWING-FLOW.md): each map slot N is the digit
  // at 10^N, so map0=1, map1=10, map2=100, and combinations sum (11=map0+map1,
  // 111=all three). saveCutGrassRecord stores that value verbatim in
  // `map_names`. Decode every non-zero digit to its slot and show the user's
  // alias (e.g. "111" → "Achtertuin, Voortuin, Zijkant"), mirroring the app.
  // Legacy single-map records may carry 200 for map2 (digit 2 at position 2 →
  // slot 2), which this decoder still handles correctly.
  function slotsFromAreaToken(tok: string): number[] | null {
    if (!/^\d+$/.test(tok)) return null;
    const slots: number[] = [];
    for (let i = 0; i < tok.length; i++) {
      const digit = tok.charCodeAt(tok.length - 1 - i) - 48; // position i = 10^i
      if (digit !== 0) slots.push(i);
    }
    return slots;
  }
  function resolveMapNames(raw: string | null | undefined): string | null {
    if (raw == null || raw === '') return null;
    const tokens = (() => {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch { /* not JSON, fall through */ }
      return String(raw).split(/[\s,]+/).filter(Boolean);
    })();
    const friendly = tokens.flatMap(tok => {
      // Token shapes we accept:
      //   "1"/"10"/"100"/"111"/"200" → firmware bitmask → one name per set bit
      //   "map0"/"map1"              → already canonical
      //   "Achtertuin"              → already an alias (older rows may store this)
      const slots = slotsFromAreaToken(tok);
      if (slots && slots.length > 0) {
        return slots.map(s => aliasByCanonical.get(`map${s}`) ?? `map${s}`);
      }
      if (/^map\d+$/i.test(tok)) {
        return [aliasByCanonical.get(tok.toLowerCase()) ?? tok];
      }
      return [aliasByCanonical.get(tok) ?? tok];
    });
    return friendly.join(', ');
  }

  res.json({
    records: rows.map(r => ({
      recordId: r.record_id,
      dateTime: r.date_time,
      workTime: r.work_time,
      workArea: r.work_area_m2,
      cutGrassHeight: r.cut_grass_height,
      pathDirection: r.path_direction,
      mapNames: resolveMapNames(r.map_names),
      workStatus: r.work_status,
      startWay: r.start_way,
      workRecordDate: r.work_record_date,
    })),
    total,
  });
});

// ── Signal history ──────────────────────────────────────────────

// GET /api/dashboard/signal-history/:sn — signaal historie grafieken
dashboardRouter.get('/signal-history/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const hours = Math.min(parseInt(req.query.hours as string) || 24, 168); // max 7 dagen

  const rows = signalHistoryRepo.findBySnWithinHours(sn, hours);

  res.json({
    history: rows.map(r => ({
      ts: r.ts,
      battery: r.battery,
      wifiRssi: r.wifi_rssi,
      rtkSat: r.rtk_sat,
      locQuality: r.loc_quality,
      cpuTemp: r.cpu_temp,
      mowSpeed: r.mow_speed,
      workStatus: r.work_status,
    })),
  });
});

// ── Dashboard schedules ─────────────────────────────────────────

interface ScheduleRow {
  schedule_id: string;
  mower_sn: string;
  schedule_name: string | null;
  start_time: string;
  end_time: string | null;
  weekdays: string;
  enabled: number;
  map_id: string | null;
  map_name: string | null;
  cutting_height: number;
  path_direction: number;
  work_mode: number;
  task_mode: number;
  alternate_direction: number;
  alternate_step: number;
  edge_offset: number;
  rain_pause: number;
  rain_threshold_mm: number;
  rain_threshold_probability: number;
  rain_check_hours: number;
  last_triggered_at: string | null;
  interval_days: number;
  interval_anchor_date: string | null;
  timezone: string | null;
  trigger_count: number;
  skip_date: string | null;
  last_result_at?: string | null;
  last_result?: string | null;
  last_result_reason?: string | null;
  edge_days: string | null;
  kind?: string;
  interval_min?: number;
  start_anchor?: string;
  start_offset_min?: number;
  created_at: string;
  updated_at: string;
}

function scheduleRowToDto(r: ScheduleRow, lang: Lang) {
  return {
    scheduleId: r.schedule_id,
    kind: r.kind ?? 'mow',
    mowerSn: r.mower_sn,
    scheduleName: r.schedule_name,
    startTime: r.start_time,
    endTime: r.end_time,
    // Patrol only: minutes between two rounds of the window up to endTime; 0 = once.
    intervalMin: r.interval_min ?? 0,
    // 'time' = startTime; 'sunrise'/'sunset' = that sun event at the charging
    // station plus startOffsetMin, so the start follows the seasons.
    startAnchor: r.start_anchor ?? 'time',
    startOffsetMin: r.start_offset_min ?? 0,
    // The HH:MM it starts today (the sun time, or startTime without GPS).
    startTimeToday: effectiveStartTime(r as unknown as RepoScheduleRow),
    weekdays: JSON.parse(r.weekdays),
    enabled: r.enabled === 1,
    mapId: r.map_id,
    mapName: r.map_name,
    cuttingHeight: r.cutting_height,
    pathDirection: r.path_direction,
    workMode: r.work_mode,
    taskMode: r.task_mode,
    alternateDirection: r.alternate_direction === 1,
    alternateStep: r.alternate_step ?? 90,
    edgeOffset: r.edge_offset ?? 0,
    rainPause: r.rain_pause === 1,
    rainThresholdMm: r.rain_threshold_mm ?? 0.5,
    rainThresholdProbability: r.rain_threshold_probability ?? 50,
    rainCheckHours: r.rain_check_hours ?? 2,
    lastTriggeredAt: r.last_triggered_at,
    intervalDays: r.interval_days ?? 0,
    intervalAnchorDate: r.interval_anchor_date,
    timezone: r.timezone ?? null,
    skipDate: r.skip_date ?? null,
    lastResultAt: r.last_result_at ?? null,
    lastResult: r.last_result ?? null,
    lastResultReason: renderScheduleReason(lang, r.last_result_reason),
    // Gestart, maar met iets te melden (zonder weercheck): ook tonen.
    lastResultWarning: isScheduleWarning(r.last_result, r.last_result_reason),
    edgeDays: parseEdgeDays(r.edge_days),
    // Richting die de VOLGENDE run daadwerkelijk gebruikt. Bij alternate
    // rotatie is dat base + trigger_count×step — de kaarten toonden eerst
    // altijd de basisrichting, wat elke dag "60°" liet zien terwijl de
    // runner allang doorroteerde.
    nextPathDirection: r.alternate_direction === 1
      ? (r.path_direction + (r.trigger_count ?? 0) * (r.alternate_step ?? 90)) % 180
      : r.path_direction,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// GET /api/dashboard/schedules/:sn — alle schedules voor een maaier
//
// Per row enriched with live status fields so the app's Schedules tab can
// show at a glance which schedule (if any) is currently mowing or paused
// because of rain. Without this the user sees a flat list and has to
// cross-reference time-of-day in their head.
//
//   currentlyRunning  — true when this schedule fired in the last 12h AND
//                       the mower is in timer-task mode AND not on the
//                       dock. Picks the most recent fired schedule when
//                       multiple are eligible (e.g. legacy duplicates).
//   rainPausedAt      — ISO timestamp when the rain monitor paused this
//                       schedule's session, null otherwise.
dashboardRouter.get('/schedules/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  // Patrol schedules live in the patrol panel; the mow lists never show them.
  const kind = req.query.kind === 'patrol' ? 'patrol' : 'mow';
  const rows = (scheduleRepo.findByMowerSnOrderByStartTime(sn) as ScheduleRow[])
    .filter(r => (r.kind ?? 'mow') === kind);

  // Build "rain-paused" lookup by schedule_id.
  const rainBySchedule = new Map<string, string>();  // schedule_id → paused_at
  for (const s of getActiveRainSessions(sn)) {
    if (s.state === 'paused') rainBySchedule.set(s.schedule_id, s.paused_at);
  }

  // Detect "currently mowing" schedule by combining live mower state
  // with last_triggered_at. Mower must be (a) in timer-task mode and
  // (b) not docked / charging for it to count as actively running.
  const snap = getDeviceSnapshot(sn);
  const taskMode = parseInt(snap?.task_mode ?? '0', 10);
  const onDock = snap?.battery_state === 'CHARGING' || snap?.charging === '1';
  const isTimerRunning = taskMode === 1 && !onDock;
  let activeScheduleId: string | null = null;
  if (isTimerRunning) {
    const RECENT_MS = 12 * 60 * 60 * 1000;  // 12h window
    let latest = 0;
    for (const r of rows) {
      if (!r.last_triggered_at) continue;
      const t = Date.parse(r.last_triggered_at + 'Z');
      if (Number.isNaN(t)) continue;
      if (Date.now() - t > RECENT_MS) continue;
      if (t > latest) { latest = t; activeScheduleId = r.schedule_id; }
    }
  }

  const enriched = rows.map(r => {
    const dto = scheduleRowToDto(r, langOf(req));
    return {
      ...dto,
      currentlyRunning: r.schedule_id === activeScheduleId,
      rainPausedAt: rainBySchedule.get(r.schedule_id) ?? null,
    };
  });
  res.json({ schedules: enriched });
});

/**
 * A patrol window's interval and end time as they will be stored: null when
 * the window can run, else the 400 sentence. An interval of 0 is "once".
 */
function patrolWindowError(T: Translate, intervalMin: unknown, endTime: unknown): string | null {
  if (intervalMin !== undefined) {
    const ok = typeof intervalMin === 'number' && Number.isInteger(intervalMin)
      && (intervalMin === 0 || (intervalMin >= 15 && intervalMin <= 240));
    if (!ok) return T`intervalMin moet 0 of 15 tot en met 240 minuten zijn`;
  }
  if (endTime !== undefined && endTime !== null && !(typeof endTime === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(endTime))) {
    return T`endTime moet HH:MM zijn`;
  }
  if (typeof intervalMin === 'number' && intervalMin > 0 && !endTime) return T`endTime is vereist bij een interval`;
  return null;
}

/**
 * A sun anchor as it will be stored: null when it is valid, else the 400
 * sentence. A patrol keeps its own clock window and cannot follow the sun.
 */
function sunAnchorError(T: Translate, isPatrol: boolean, anchor: unknown, offsetMin: unknown): string | null {
  if (anchor !== undefined && anchor !== 'time' && anchor !== 'sunrise' && anchor !== 'sunset') {
    return T`startAnchor moet time, sunrise of sunset zijn`;
  }
  if (isPatrol && (anchor === 'sunrise' || anchor === 'sunset')) {
    return T`Een patrouille kan niet op zonsopkomst of zonsondergang starten`;
  }
  if (offsetMin !== undefined && !(typeof offsetMin === 'number' && Number.isInteger(offsetMin)
    && Math.abs(offsetMin) <= MAX_SUN_OFFSET_MIN)) {
    return T`startOffsetMin moet een heel getal van -180 tot en met 180 zijn`;
  }
  return null;
}

// POST /api/dashboard/schedules/:sn — nieuw schedule aanmaken
dashboardRouter.post('/schedules/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const body = req.body as {
    scheduleName?: string;
    startTime: string;
    endTime?: string | null;
    weekdays?: number[];
    mapId?: string;
    mapName?: string;
    cuttingHeight?: number;
    pathDirection?: number;
    workMode?: number;
    taskMode?: number;
    alternateDirection?: boolean;
    alternateStep?: number;
    edgeOffset?: number;
    rainPause?: boolean;
    rainThresholdMm?: number;
    rainThresholdProbability?: number;
    rainCheckHours?: number;
    // #51: "every N days" alternative to weekdays. intervalDays > 0
    // makes the schedule fire on intervalAnchorDate, intervalAnchorDate +
    // N, +2N, … The mower's own timer_task only understands WEEKLY, so
    // schedules in interval mode are driven entirely by the server-side
    // scheduleRunner (rain_pause=true path).
    intervalDays?: number;
    intervalAnchorDate?: string;
    // IANA zone van de browser/app die het schema aanmaakt. De server-side
    // runner vuurt start_time in DEZE zone; null = container-TZ (legacy).
    timezone?: string;
    // Dagen (0=zo..6=za) waarop na het maaien een randmaai-beurt volgt.
    // NULL/undefined = huidig gedrag (geen edge-cut).
    edgeDays?: number[] | null;
    // 'patrol' = nachtpatrouille, alleen door de server gedraaid. Default 'mow'.
    kind?: 'mow' | 'patrol';
    // Alleen voor een patrouille: minuten tussen twee rondes van het venster
    // startTime..endTime. 0 of weglaten = eenmalig.
    intervalMin?: number;
    // Alleen voor een patrouille: false maakt het schema uitgeschakeld (de
    // patrouillekaart bewaart de tijd ook met de nachtschakelaar uit).
    enabled?: boolean;
    // Start relative to the sun ('sunrise' | 'sunset') instead of startTime,
    // plus startOffsetMin (negative = before). startTime stays the fallback
    // while the charging station has no GPS position.
    startAnchor?: 'time' | 'sunrise' | 'sunset';
    startOffsetMin?: number;
  };

  if (Array.isArray(body.edgeDays) && body.edgeDays.length > 0
    && rejectUnlessOpenNova(sn, req, res, M`Randmaaien op schemadagen`)) return;
  const isPatrol = body.kind === 'patrol';
  if (isPatrol && rejectUnlessOpenNova(sn, req, res, M`Patrouille`)) return;
  if (!body.startTime) {
    res.status(400).json({ error: T`startTime is vereist` });
    return;
  }
  const anchorError = sunAnchorError(T, isPatrol, body.startAnchor, body.startOffsetMin);
  if (anchorError) {
    res.status(400).json({ error: anchorError });
    return;
  }
  const sunAnchored = body.startAnchor === 'sunrise' || body.startAnchor === 'sunset';
  if (isPatrol) {
    const windowError = patrolWindowError(T, body.intervalMin, body.endTime);
    if (windowError) {
      res.status(400).json({ error: windowError });
      return;
    }
  }

  const scheduleId = uuidv4();
  scheduleRepo.create({
    schedule_id: scheduleId,
    mower_sn: sn,
    schedule_name: body.scheduleName ?? null,
    start_time: body.startTime,
    end_time: body.endTime ?? null,
    weekdays: JSON.stringify(body.weekdays ?? [1, 2, 3, 4, 5]),
    enabled: isPatrol && body.enabled === false ? 0 : 1,
    map_id: body.mapId ?? null,
    map_name: body.mapName ?? null,
    cutting_height: body.cuttingHeight ?? 40,
    path_direction: body.pathDirection ?? 0,
    work_mode: body.workMode ?? 0,
    task_mode: body.taskMode ?? 0,
    alternate_direction: body.alternateDirection ? 1 : 0,
    alternate_step: body.alternateStep ?? 90,
    edge_offset: body.edgeOffset ?? 0,
    // No rain pause for a patrol (spec 2026-10-14).
    rain_pause: !isPatrol && body.rainPause ? 1 : 0,
    rain_threshold_mm: body.rainThresholdMm ?? 0.5,
    rain_threshold_probability: body.rainThresholdProbability ?? 50,
    rain_check_hours: body.rainCheckHours ?? 2,
    interval_days: body.intervalDays ?? 0,
    interval_anchor_date: body.intervalAnchorDate ?? null,
    timezone: body.timezone ?? null,
    edge_days: serializeEdgeDays(body.edgeDays) ?? null,
    kind: isPatrol ? 'patrol' : 'mow',
    // A mow schedule has no window: its interval is not read.
    interval_min: isPatrol ? (body.intervalMin ?? 0) : 0,
    start_anchor: body.startAnchor ?? 'time',
    start_offset_min: body.startOffsetMin ?? 0,
  });

  // Stuur timer_task naar maaier als die online is — maar NIET als rain_pause
  // actief is OF als interval_days mode aan staat (mower's timer_task is
  // strictly WEEKLY, interval scheduling lives server-side via the runner).
  // En nooit voor een patrouille: de firmware zou er een maaibeurt van maken.
  // Nor for a sun-anchored schedule: the firmware only knows a fixed clock time.
  if (!isPatrol && !sunAnchored && isDeviceOnline(sn) && !body.rainPause && !(body.intervalDays && body.intervalDays > 0)) {
    publishToDevice(sn, {
      timer_task: {
        task_id: scheduleId,
        start_time: body.startTime,
        end_time: body.endTime ?? '',
        map_id: body.mapId ?? '',
        map_name: body.mapName ?? '',
        repeat_type: 'WEEKLY',
        is_timer: true,
        work_mode: body.workMode ?? 0,
        task_mode: body.taskMode ?? 0,
        cov_direction: 0,
        path_direction: body.pathDirection ?? 0,
      },
    });
    // Geen set_para_info hier (#112). mqtt_node's api_set_para_info doet
    // asInt() op alle zes keys (sound, headlight, path_direction,
    // obstacle_avoidance_sensitivity, manual_controller_v/w) en schrijft ze
    // weg: een blok met alleen path_direction zet de rest op 0, dus ook de
    // camera-obstakeldetectie. De richting gaat mee bij de start zelf
    // (startMowing stuurt dan het volledige opgeslagen blok); de hoogte
    // alleen via start_navigation.cutterhigh.
  }

  const row = scheduleRepo.findById(scheduleId) as ScheduleRow;
  mirrorScheduleToPlan(scheduleId);  // visible in the Novabot app too (#108)
  res.json({ ok: true, schedule: scheduleRowToDto(row, langOf(req)) });
});

// PATCH /api/dashboard/schedules/:sn/:scheduleId — update schedule
dashboardRouter.patch('/schedules/:sn/:scheduleId', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, scheduleId } = req.params;
  const body = req.body as Record<string, unknown>;

  const existing = scheduleRepo.findByIdAndMower(scheduleId, sn);
  if (!existing) {
    res.status(404).json({ error: T`Schedule niet gevonden` });
    return;
  }
  if (Array.isArray(body.edgeDays) && (body.edgeDays as unknown[]).length > 0
    && rejectUnlessOpenNova(sn, req, res, M`Randmaaien op schemadagen`)) return;
  // A patrol window must be able to run once saved: what is sent is checked
  // together with what is kept (an interval needs an end time, either way round).
  const anchorError = sunAnchorError(T, existing.kind === 'patrol', body.startAnchor, body.startOffsetMin);
  if (anchorError) {
    res.status(400).json({ error: anchorError });
    return;
  }
  if (existing.kind === 'patrol' && (body.intervalMin !== undefined || body.endTime !== undefined)) {
    const windowError = patrolWindowError(T,
      body.intervalMin !== undefined ? body.intervalMin : existing.interval_min,
      body.endTime !== undefined ? body.endTime : existing.end_time);
    if (windowError) {
      res.status(400).json({ error: windowError });
      return;
    }
  }

  scheduleRepo.updateByIdAndMower(scheduleId, sn, {
    schedule_name: body.scheduleName as string | undefined,
    start_time: body.startTime as string | undefined,
    end_time: body.endTime as string | null | undefined,   // null clears it
    interval_min: existing.kind === 'patrol' ? (body.intervalMin as number | undefined) : undefined,
    start_anchor: body.startAnchor as string | undefined,
    start_offset_min: body.startOffsetMin as number | undefined,
    weekdays: body.weekdays ? JSON.stringify(body.weekdays as number[]) : undefined,
    enabled: body.enabled !== undefined ? ((body.enabled as boolean) ? 1 : 0) : undefined,
    map_id: body.mapId as string | undefined,
    map_name: body.mapName as string | undefined,
    cutting_height: body.cuttingHeight as number | undefined,
    path_direction: body.pathDirection as number | undefined,
    work_mode: body.workMode as number | undefined,
    task_mode: body.taskMode as number | undefined,
    alternate_direction: body.alternateDirection !== undefined ? ((body.alternateDirection as boolean) ? 1 : 0) : undefined,
    alternate_step: body.alternateStep as number | undefined,
    edge_offset: body.edgeOffset as number | undefined,
    // No rain pause for a patrol, also not through an edit (spec 2026-10-14):
    // scheduleRepo.findActiveRainSchedule (used by rainMonitor) must never pick a patrol row.
    rain_pause: body.rainPause !== undefined && existing.kind !== 'patrol' ? ((body.rainPause as boolean) ? 1 : 0) : undefined,
    rain_threshold_mm: body.rainThresholdMm as number | undefined,
    rain_threshold_probability: body.rainThresholdProbability as number | undefined,
    rain_check_hours: body.rainCheckHours as number | undefined,
    interval_days: body.intervalDays as number | undefined,
    interval_anchor_date: body.intervalAnchorDate as string | undefined,
    timezone: body.timezone as string | undefined,
    skip_date: body.skipDate !== undefined ? (body.skipDate as string | null) : undefined,
    edge_days: serializeEdgeDays(body.edgeDays as number[] | null | undefined),
  });

  // Schema uitgezet of rand-dagen gewist → een eventueel gearmde randmaai van
  // dit schema vervalt direct (finding 4). De runner hercontroleert dit óók op
  // het vuurmoment, maar hier ontwapenen houdt de state meteen schoon.
  const edgeDaysCleared = body.edgeDays !== undefined
    && (body.edgeDays === null || (Array.isArray(body.edgeDays) && body.edgeDays.length === 0));
  if (body.enabled === false || edgeDaysCleared) {
    disarmEdgeWatchForSchedule(scheduleId, body.enabled === false ? 'schema uitgezet' : 'rand-dagen gewist');
  }

  const row = scheduleRepo.findById(scheduleId) as ScheduleRow;
  mirrorScheduleToPlan(scheduleId);
  res.json({ ok: true, schedule: scheduleRowToDto(row, langOf(req)) });
});

// DELETE /api/dashboard/schedules/:sn/:scheduleId — verwijder schedule
dashboardRouter.delete('/schedules/:sn/:scheduleId', (req: Request, res: Response) => {
  const { sn, scheduleId } = req.params;
  scheduleRepo.deleteByIdAndMower(scheduleId, sn);
  removePlanForSchedule(scheduleId);
  // Verwijderd schema → gearmde randmaai van dit schema vervalt (finding 4).
  disarmEdgeWatchForSchedule(scheduleId, 'schema verwijderd');
  res.json({ ok: true });
});

// POST /api/dashboard/schedules/:sn/:scheduleId/send — push schedule naar maaier via MQTT
dashboardRouter.post('/schedules/:sn/:scheduleId/send', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn, scheduleId } = req.params;

  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }

  const row = scheduleRepo.findByIdAndMower(scheduleId, sn) as ScheduleRow | undefined;
  if (!row) {
    res.status(404).json({ error: T`Schedule niet gevonden` });
    return;
  }
  if (row.kind === 'patrol') {
    res.status(409).json({ error: T`Een patrouilleschema draait op de server en gaat niet naar de maaier.` });
    return;
  }
  if (row.start_anchor === 'sunrise' || row.start_anchor === 'sunset') {
    res.status(409).json({ error: T`Een schema op zonsopkomst of zonsondergang draait op de server en gaat niet naar de maaier.` });
    return;
  }

  // Bereken effectieve richting (met alternerende rotatie). trigger_count,
  // niet work_records: de maaier stuurt geen scheduleId in zijn records,
  // dus die count was altijd 0 (richting roteerde nooit).
  let effectiveDirection = row.path_direction;
  if (row.alternate_direction === 1) {
    const count = row.trigger_count ?? 0;
    // Modulo 180: maairichting is een lijn-oriëntatie (240° == 60°).
    effectiveDirection = (row.path_direction + count * (row.alternate_step ?? 90)) % 180;
  }

  publishToDevice(sn, {
    timer_task: {
      task_id: row.schedule_id,
      start_time: row.start_time,
      end_time: row.end_time ?? '',
      map_id: row.map_id ?? '',
      map_name: row.map_name ?? '',
      repeat_type: 'WEEKLY',
      is_timer: true,
      work_mode: row.work_mode,
      task_mode: row.task_mode,
      cov_direction: 0,
      path_direction: effectiveDirection,
    },
  });

  // Geen set_para_info hier (#112), zie de schedule-create route: een
  // gedeeltelijk blok zet de overige para-waarden op de maaier op 0.

  res.json({ ok: true, message: T`Schedule en parameters verstuurd naar maaier`, effectiveDirection });
});

// ── Weather forecast (proxy for Open-Meteo) ────────────────────

const weatherCache = new Map<string, { data: unknown; cachedAt: number }>();
const WEATHER_CACHE_TTL = 15 * 60 * 1000; // 15 minuten

dashboardRouter.get('/weather/:lat/:lng', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { lat, lng } = req.params;
  const cacheKey = `${parseFloat(lat).toFixed(2)}_${parseFloat(lng).toFixed(2)}`;
  const cached = weatherCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < WEATHER_CACHE_TTL) {
    res.json(cached.data);
    return;
  }

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&hourly=precipitation,precipitation_probability&forecast_days=1&timezone=auto`;
    const resp = await fetch(url);
    if (!resp.ok) {
      res.status(502).json({ error: T`Fout van de weer-API` });
      return;
    }
    const data = await resp.json();
    weatherCache.set(cacheKey, { data, cachedAt: Date.now() });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: T`Weerdata ophalen mislukt` });
  }
});

// ── Rain Sessions (actieve regenpauze sessies) ──────────────────

import { getActiveRainSessions, rainPauseEnabled } from '../services/rainMonitor.js';
import { getWeatherForecast } from '../services/weatherService.js';

// GET /api/dashboard/rain-sessions/:sn — actieve rain sessions voor een maaier
dashboardRouter.get('/rain-sessions/:sn', (req: Request, res: Response) => {
  const sessions = getActiveRainSessions(req.params.sn);
  res.json({ sessions });
});

// POST /api/dashboard/rain-ignore-session/:sn — user vinkte "Negeer regen
// deze sessie" aan in StartMowSheet. Server slaat per-mower vlag op die de
// rain monitor doet skippen tot de sessie eindigt (work_status terug naar
// idle). Body: { active: boolean }.
dashboardRouter.post('/rain-ignore-session/:sn', async (req: Request, res: Response) => {
  const { setRainIgnoreSession } = await import('../services/rainMonitor.js');
  const { active } = req.body as { active?: boolean };
  setRainIgnoreSession(req.params.sn, !!active);
  res.json({ ok: true, active: !!active });
});

// GET /api/dashboard/rain-ignore-session/:sn — zodat de RainOverlay banner
// kan tonen dat regen genegeerd wordt deze sessie.
dashboardRouter.get('/rain-ignore-session/:sn', async (req: Request, res: Response) => {
  const { isRainIgnoredForSession } = await import('../services/rainMonitor.js');
  res.json({ active: isRainIgnoredForSession(req.params.sn) });
});

// GET /api/dashboard/rain-sessions — alle actieve rain sessions
dashboardRouter.get('/rain-sessions', (_req: Request, res: Response) => {
  const sessions = getActiveRainSessions();
  res.json({ sessions });
});

// GET /api/dashboard/rain-settings/:sn — per-mower auto-pause settings
dashboardRouter.get('/rain-settings/:sn', async (req: Request, res: Response) => {
  const { rainSettingsRepo } = await import('../db/repositories/index.js');
  res.json(rainSettingsRepo.getEffective(req.params.sn));
});

// PUT /api/dashboard/rain-settings/:sn — update per-mower auto-pause settings
dashboardRouter.put('/rain-settings/:sn', async (req: Request, res: Response) => {
  const { rainSettingsRepo } = await import('../db/repositories/index.js');
  const body = req.body as {
    enabled?: boolean;
    thresholdMm?: number;
    thresholdProbability?: number;
    lookaheadHours?: number;
    nightGuard?: boolean;
    frostGuard?: boolean;
    frostThresholdC?: number;
  };
  // Clamp to sane ranges so a fat-fingered input can't disable detection.
  const clamp = (v: number | undefined, lo: number, hi: number) =>
    v === undefined ? undefined : Math.max(lo, Math.min(hi, v));
  rainSettingsRepo.set(req.params.sn, {
    enabled: body.enabled,
    thresholdMm: clamp(body.thresholdMm, 0, 10),
    thresholdProbability: clamp(body.thresholdProbability, 0, 100),
    lookaheadHours: clamp(body.lookaheadHours, 0.25, 6),
    nightGuard: body.nightGuard,
    frostGuard: body.frostGuard,
    frostThresholdC: clamp(body.frostThresholdC, -5, 10),
  });
  res.json(rainSettingsRepo.getEffective(req.params.sn));
});

// GET /api/dashboard/seam-fix/:sn — per-mower border seam-fix config (app)
dashboardRouter.get('/seam-fix/:sn', async (req: Request, res: Response) => {
  const { seamFixRepo } = await import('../db/repositories/index.js');
  res.json(seamFixRepo.getEffective(req.params.sn));
});

// PUT /api/dashboard/seam-fix/:sn — update config + push it to the mower now
dashboardRouter.put('/seam-fix/:sn', async (req: Request, res: Response) => {
  const { seamFixRepo } = await import('../db/repositories/index.js');
  const { republishSeamFix } = await import('../mqtt/mapSync.js');
  const body = req.body as { enabled?: boolean; edgeMarginCm?: number };
  if (rejectUnlessOpenNova(req.params.sn, req, res, M`De rand-seam-fix`)) return;
  seamFixRepo.set(req.params.sn, {
    enabled: body.enabled,
    edgeMarginCm: body.edgeMarginCm === undefined ? undefined : Math.max(0, Math.min(30, body.edgeMarginCm)),
  });
  await republishSeamFix(req.params.sn);   // set_seam_fix -> mower (writes /userdata/lfi/seam_fix.json)
  res.json(seamFixRepo.getEffective(req.params.sn));
});

// GET /api/dashboard/rain-forecast/:sn — regen voorspelling voor een maaier
//
// GPS resolutie cascade — Open-Meteo grid is ~1km, dus iedere bron in de
// buurt van de maaier voldoet:
//   1. mapRepo.getChargerGps()    — door gebruiker op kaart geplaatst (precies)
//   2. live mower GPS-snapshot     — werkt zelfs zonder calibration (de maaier
//                                    rapporteert lat/lng via report_state_timer)
//   3. live charger GPS-snapshot  — fallback als de maaier geen fix heeft
// Zonder deze cascade returnt het endpoint `{available:false}` zodra een
// gebruiker net een nieuwe maaier paireert maar nog geen charger op de kaart
// heeft geplaatst — exact het scenario waarbij Walter / Ramon "geen regen
// warning" zien terwijl het buiten plenst.
dashboardRouter.get('/rain-forecast/:sn', async (req: Request, res: Response) => {
  const { sn } = req.params;

  let lat: number | null = null;
  let lng: number | null = null;

  const chargerGps = mapRepo.getChargerGps(sn);
  if (chargerGps) {
    lat = chargerGps.lat;
    lng = chargerGps.lng;
  } else {
    const tryLive = (snap: Record<string, string> | null | undefined) => {
      if (!snap) return false;
      const la = parseFloat(snap.latitude ?? '');
      const ln = parseFloat(snap.longitude ?? '');
      if (!isNaN(la) && !isNaN(ln) && la !== 0 && ln !== 0) {
        lat = la; lng = ln;
        return true;
      }
      return false;
    };
    if (!tryLive(getDeviceSnapshot(sn))) {
      const eqRow = equipmentRepo.findByMowerSn(sn);
      if (eqRow?.charger_sn) tryLive(getDeviceSnapshot(eqRow.charger_sn));
    }
  }

  if (lat == null || lng == null) {
    res.json({ available: false });
    return;
  }
  try {
    const forecast = await getWeatherForecast(lat, lng);
    const now = Date.now();
    // Zoek het eerste droge uur (neerslag < 0.1mm EN kans < 30%)
    let clearAt: string | null = null;
    for (const h of forecast.hourly) {
      if (h.epochMs <= now) continue;
      if (h.precipitation < 0.1 && h.precipitationProbability < 30) {
        clearAt = h.time;
        break;
      }
    }
    // Komende uren met regen
    const upcoming = forecast.hourly
      .filter(h => h.epochMs > now)
      .slice(0, 6)
      .map(h => ({
        time: h.time,
        mm: h.precipitation,
        prob: h.precipitationProbability,
      }));
    // pauseEnabled: false = regenpauze staat uit, app/dashboard slaan de
    // regenwaarschuwing bij starten/hervatten dan over.
    res.json({ available: true, clearAt, upcoming, pauseEnabled: rainPauseEnabled(sn) });
  } catch {
    res.json({ available: false });
  }
});

// ── Extended Mower Commands (bestaande firmware + extended node) ─────────

// POST /api/dashboard/navigate-to/:sn — drive to a point and stop there.
// Body: { x, y, yaw? } in map metres (charger-relative, the frame of
// map_position_x/y). The stock `navigate_to_position` is a stub in mqtt_node
// (parses, answers result 0, never sends a goal), so this only works on
// OpenNova firmware: extended_commands.py `nav_to_point` runs nav2
// NavigateToPose after refusing points outside every zone and channel.
dashboardRouter.post('/navigate-to/:sn', (req: Request, res: Response) => {
  const sn = req.params.sn;
  const { x, y, yaw } = req.body as { x?: unknown; y?: unknown; yaw?: unknown };
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!finite(x) || !finite(y) || Math.max(Math.abs(x), Math.abs(y)) > 500 || (yaw != null && !finite(yaw))) {
    res.status(400).json({ ok: false, error: 'x and y (map metres) required' });
    return;
  }
  if (rejectUnlessOpenNova(sn, req, res, M`Naar een punt rijden`)) return;
  disarmEdgeWatch(sn, 'handmatig nav_to_point via dashboard');
  publishExtendedCommand(sn, { nav_to_point: { x, y, ...(yaw != null ? { yaw } : {}) } });
  res.json({ ok: true, command: 'nav_to_point' });
});

// POST /api/dashboard/stop-navigation/:sn — stop navigatie
dashboardRouter.post('/stop-navigation/:sn', (req: Request, res: Response) => {
  // Stopknop = de gearmde rand-dag randmaai vervalt: de beurt waar die arm bij
  // hoorde wordt hiermee afgebroken (finding 4).
  disarmEdgeWatch(req.params.sn, 'stop-navigation via dashboard');
  publishToDevice(req.params.sn, { stop_navigation: { cmd_num: getNextCmdNum(req.params.sn) } });
  // A nav_to_point drive runs on nav2 directly, outside the stock task, so
  // stop_navigation does not reach it. stop_mow_zone kills the drive and
  // cancels its goal; harmless when nothing is driving.
  if (isOpenNovaMower(req.params.sn, deviceCache.get(req.params.sn))) publishExtendedCommand(req.params.sn, { stop_mow_zone: {} });
  res.json({ ok: true, command: 'stop_navigation' });
});

// POST /api/dashboard/equipment/set-active — zet actief equipment voor de user
// van de opgegeven mower. Alleen is_active=1 equipment is zichtbaar voor de
// officiële Novabot-app (userEquipmentList/getEquipmentBySN), zodat die maar
// één mower+charger pair tegelijk ziet. OpenNova zelf kan via dashboard-routes
// alle pairs bedienen.
dashboardRouter.post('/equipment/set-active', (req: Request, res: Response) => {
  const { sn } = req.body as { sn?: string };
  if (!sn || typeof sn !== 'string') {
    res.status(400).json({ ok: false, error: 'sn required' });
    return;
  }
  const ok = equipmentRepo.setActiveByMowerSn(sn);
  if (!ok) {
    res.status(404).json({ ok: false, error: 'mower_sn not bound to a user' });
    return;
  }
  console.log(`[Equipment] Active set to ${sn}`);
  res.json({ ok: true, activeMowerSn: sn });
});

// GET /api/dashboard/equipment/active?user=<user_id> — huidige actieve SN
dashboardRouter.get('/equipment/active', (req: Request, res: Response) => {
  const userId = String(req.query.user ?? '');
  if (!userId) {
    res.status(400).json({ ok: false, error: 'user query param required' });
    return;
  }
  const sn = equipmentRepo.getActiveMowerSn(userId);
  res.json({ ok: true, activeMowerSn: sn });
});

// Night patrol (OpenNova extended `patrol`; the stock start_patrol is a stub
// in mqtt_node). Design: docs/superpowers/specs/2026-10-14-night-patrol-design.md
dashboardRouter.post('/patrol/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Patrouille`)) return;
  const r = startPatrol(sn);
  if (!r.ok) {
    res.status(409).json({ ok: false, error: r.errorMsg ? renderMsg(langOf(req), r.errorMsg) : r.error });
    return;
  }
  // Only an accepted start moves the mower; a refused one must leave an armed
  // edge-cut watcher in place.
  disarmEdgeWatch(sn, 'patrouille via dashboard');
  res.json({ ok: true, run: r.run });
});

dashboardRouter.post('/stop-patrol/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Patrouille`)) return;
  stopPatrol(sn);
  res.json({ ok: true });
});

// GET /api/dashboard/patrol/:sn/plan: the checkpoints a start would drive now,
// for the map; nothing is started or sent. The same settings, work-map rows,
// obstacle rows and dock anchor as startPatrol (services/patrolPlan.ts).
// `zones` is in driving order, points in map metres. The checkpoint `seq` that
// the mower reports (a run's frames, patrol_checkpoint, patrol_skipped) is
// 1-based over that list flattened, zone by zone: do_patrol in
// research/mow_zone_drive.py does `seq += 1` per point of `zones[].points[]`, and
// a zone it skips whole (no_route) still uses up its points' numbers. So
// checkpoint `seq` is zones.flatMap(z => z.points)[seq - 1]. Its frame's x/y is
// where the mower stood, which can differ from the planned point.
// 404 for a mower the server does not know (no equipment row, no registry row),
// then the same OpenNova gate as POST /patrol.
dashboardRouter.get('/patrol/:sn/plan', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!equipmentRepo.findByMowerSn(sn) && !deviceRepo.findBySn(sn)) {
    res.status(404).json({ ok: false, error: T`Apparaat niet gevonden` });
    return;
  }
  if (rejectUnlessOpenNova(sn, req, res, M`Patrouille`)) return;
  res.json({ ok: true, ...planPatrol(sn) });
});

// Each run also carries what the patrol report needs: `plan` (the checkpoints it
// started with, or null), `endedPhase` (done | error | stopped, null while it is
// out), `error` (the error or stop flag its end came with) and `dockFailedAt`
// (ISO, the go home after it failed). patrol_runs keeps these for the run the
// server started last only, so every older run has them null.
dashboardRouter.get('/patrol/:sn/runs', (req: Request, res: Response) => {
  const { sn } = req.params;
  const min = readPatrolSettings(sn).minPoints;
  const runs = withPatrolOutcome(listPatrolRuns(sn), patrolRunsRepo.get(sn)).map(r => ({
    ...r,
    frames: r.frames.map(f => ({ ...f, seen: seenKinds(f, min) })),
  }));
  res.json({ ok: true, runs });
});

dashboardRouter.get('/patrol/:sn/runs/:run/:seq.jpg', (req: Request, res: Response) => {
  const file = patrolImagePath(req.params.sn, req.params.run, req.params.seq);
  if (!file) { res.status(404).end(); return; }
  res.type('image/jpeg').sendFile(file);
});

// POST /api/dashboard/charge-threshold/:sn — stel auto-charge drempel in
dashboardRouter.post('/charge-threshold/:sn', (req: Request, res: Response) => {
  const { threshold } = req.body as { threshold?: number };
  if (threshold == null) { res.status(400).json({ ok: false, error: 'threshold required' }); return; }
  publishToDevice(req.params.sn, { auto_charge_threshold: { threshold } });
  res.json({ ok: true, command: 'auto_charge_threshold' });
});

// GET/PUT /api/dashboard/hibernate/:sn — winter sleep: no schedule starts
// while it is on; optional wake date YYYY-MM-DD (services/hibernation.ts).
dashboardRouter.get('/hibernate/:sn', (req: Request, res: Response) => {
  res.json({ ok: true, ...getHibernation(req.params.sn) });
});
dashboardRouter.put('/hibernate/:sn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { enabled, until } = req.body as { enabled?: unknown; until?: unknown };
  if (typeof enabled !== 'boolean') { res.status(400).json({ ok: false, error: T`enabled moet true of false zijn` }); return; }
  if (until != null && (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until))) {
    res.status(400).json({ ok: false, error: T`Ongeldige wekdatum` }); return;
  }
  res.json({ ok: true, ...setHibernation(req.params.sn, enabled, (until as string | null | undefined) ?? null) });
});

// POST /api/dashboard/max-speed/:sn — stel max navigatie snelheid in
dashboardRouter.post('/max-speed/:sn', (req: Request, res: Response) => {
  const { speed } = req.body as { speed?: number };
  if (speed == null) { res.status(400).json({ ok: false, error: 'speed required' }); return; }
  publishToDevice(req.params.sn, { set_navigation_max_speed: { speed } });
  res.json({ ok: true, command: 'set_navigation_max_speed' });
});

// POST /api/dashboard/preview-path/:sn — genereer maaipad preview
dashboardRouter.post('/preview-path/:sn', (req: Request, res: Response) => {
  const sn = req.params.sn;
  const { polygonArea, covDirection = 0, covMode = 1 } = req.body as {
    polygonArea?: Array<{ latitude: number; longitude: number }>;
    covDirection?: number;
    covMode?: number;
  };
  if (!polygonArea || polygonArea.length < 3) {
    res.status(400).json({ ok: false, error: 'polygonArea with at least 3 points required' });
    return;
  }
  publishToDevice(sn, {
    generate_preview_cover_path: {
      cov_mode: covMode,
      polygon_area: polygonArea,
      cov_direction: covDirection,
    },
  });
  res.json({ ok: true, command: 'generate_preview_cover_path' });
});

// ── Virtual Walls (no-go zones) ─────────────────────────────────

// GET /api/dashboard/virtual-walls/:sn — haal alle virtual walls op
dashboardRouter.get('/virtual-walls/:sn', (req: Request, res: Response) => {
  const walls = virtualWallRepo.findByMowerSn(req.params.sn);
  res.json({ walls });
});

// POST /api/dashboard/virtual-walls/:sn — maak een virtual wall + sync naar maaier
dashboardRouter.post('/virtual-walls/:sn', (req: Request, res: Response) => {
  const sn = req.params.sn;
  const { wallName, lat1, lng1, lat2, lng2 } = req.body as {
    wallName?: string; lat1?: number; lng1?: number; lat2?: number; lng2?: number;
  };
  if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) {
    res.status(400).json({ ok: false, error: 'lat1, lng1, lat2, lng2 required' });
    return;
  }
  const wallId = uuidv4();
  virtualWallRepo.create(wallId, sn, wallName ?? null, lat1, lng1, lat2, lng2);

  // Sync alle enabled walls naar maaier
  syncVirtualWalls(sn);
  res.json({ ok: true, wallId });
});

// DELETE /api/dashboard/virtual-walls/:sn/:wallId — verwijder een virtual wall
dashboardRouter.delete('/virtual-walls/:sn/:wallId', (req: Request, res: Response) => {
  const { sn, wallId } = req.params;
  virtualWallRepo.deleteByIdAndMower(wallId, sn);
  syncVirtualWalls(sn);
  res.json({ ok: true });
});

/** Sync alle enabled virtual walls naar de maaier via MQTT */
function syncVirtualWalls(sn: string): void {
  const walls = virtualWallRepo.findEnabledByMowerSn(sn) as Array<{ lat1: number; lng1: number; lat2: number; lng2: number }>;

  publishToDevice(sn, {
    update_virtual_wall: {
      virtual_wall: walls.map(w => ({
        latitude1: w.lat1, longitude1: w.lng1,
        latitude2: w.lat2, longitude2: w.lng2,
      })),
    },
  });
}

// ── Extended Commands (via firmware Python node) ────────────────

// Bewegingsstartende extended-commando's (extended_commands.py handlers).
// mow_zone is het PRIMAIRE handmatige maaipad van de app; de andere
// starten of sturen eveneens een rit. Elk hiervan via de extended-route is een
// handmatige interventie die een gearmde rand-dag randmaai ongeldig maakt.
// Een ruwe patrol staat er niet in: de route weigert die met 409 voordat deze
// lijst wordt geraadpleegd (alleen POST /patrol start een patrouille).
const EXTENDED_MOVEMENT_KEYS = ['mow_zone', 'follow_unicom', 'start_edge_cut', 'return_to_dock', 'calibration_drive', 'nav_to_point'];

// POST /api/dashboard/extended/:sn — stuur commando naar extended_commands.py
// POST /api/dashboard/edge-cut/:sn {zones: ['map0', ...], bladeHeight: mm}
// Edge cut of the chosen zones, one after another (#148). The dock's zone
// starts from the dock; any other zone drives its recorded channel first.
dashboardRouter.post('/edge-cut/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const body = req.body as { zones?: unknown; bladeHeight?: unknown };
  const zones = Array.isArray(body.zones) ? body.zones.filter((z): z is string => typeof z === 'string') : [];
  const bladeHeight = Math.max(20, Math.min(90, Math.round(Number(body.bladeHeight) || 40)));
  const result = startEdgeCuts(sn, zones, bladeHeight);
  if (!result.ok) {
    res.status(409).json({ ok: false, error: result.errorMsg ? renderMsg(langOf(req), result.errorMsg) : result.error });
    return;
  }
  res.json({ ok: true, zones });
});

dashboardRouter.post('/extended/:sn', (req: Request, res: Response) => {
  const sn = req.params.sn;
  const command = req.body as Record<string, unknown>;
  if (!command || Object.keys(command).length === 0) {
    res.status(400).json({ ok: false, error: 'command required' });
    return;
  }
  // A night patrol starts only through POST /patrol: startPatrol checks the
  // guards and records the run and its upload token, which the server keys every
  // later report, upload and gate of that patrol on. Nothing moved, so an armed
  // edge cut stays armed.
  if ('patrol' in command) {
    const T = reqT(req);
    res.status(409).json({ ok: false, error: T`een patrouille start alleen via POST /api/dashboard/patrol/${sn}` });
    return;
  }
  const areaError = getMowingAreaError(command, {
    swVersion: mowerSwVersion(sn, deviceCache.get(sn)?.get('sw_version')),
  }, reqT(req));
  if (areaError) {
    res.status(422).json({ ok: false, reason: 'unsupported_mowing_area', error: areaError });
    return;
  }
  if (rejectUnlessOpenNova(sn, req, res, M`Het extended commando ${Object.keys(command)[0]}`)) return;
  // Rand-dag watcher: een handmatige zone-maai (mow_zone, het primaire
  // app-pad) of ander bewegingscommando via deze route mag nooit door een
  // eerder gearmde watcher worden geadopteerd — anders randmaait de server na
  // het dokken de SCHEMA-zone op de SCHEMA-hoogte in plaats van wat de
  // gebruiker net maaide (finding 4, re-review). De watcher zelf vuurt via
  // publishExtendedCommand rechtstreeks, niet via deze route, dus hij
  // ontwapent zichzelf hier niet.
  const movementKey = EXTENDED_MOVEMENT_KEYS.find((k) => k in command);
  if (movementKey) {
    disarmEdgeWatch(sn, `handmatig ${movementKey} via extended-route`);
  }
  // #142: de app en het dashboard starten randmaaien via deze route, niet via
  // startEdgeCut(); zet de per-maaier rand-obstakelstand er hier bij.
  const edge = command.start_edge_cut as Record<string, unknown> | undefined;
  if (edge && typeof edge === 'object' && edge.obstacleLevel === undefined && edgeObstacleLevel(sn) === 1) {
    edge.obstacleLevel = 1;
  }
  // GH #167: a mow started through mow_zone gets the saved obstacle avoidance.
  const zone = command.mow_zone as Record<string, unknown> | undefined;
  if (zone && typeof zone === 'object' && !zone.edge && zone.perceptionLevel === undefined) {
    const level = mowPerceptionLevel(sn);
    if (level != null) zone.perceptionLevel = level;
  }
  publishExtendedCommand(sn, command);
  res.json({ ok: true, command: Object.keys(command)[0] });
});

// POST /api/dashboard/mapping-preflight/:sn — read-only health gate before map
// actions. Sends mapping_preflight to extended_commands.py and waits for the
// respond, returning { verdict: ok|warn|block, checks, reasons }. Consumed by
// the app's Create-Map flow (block hard-stops, warn is advisory).
dashboardRouter.post('/mapping-preflight/:sn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`De mapping-preflight`)) return;
  if (!isDeviceOnline(sn)) {
    res.status(503).json({ ok: false, error: T`apparaat offline` });
    return;
  }
  try {
    const { publishToExtended, onExtendedResponse, offExtendedResponse } =
      await import('../mqtt/mapSync.js');
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const onResp = (data: Record<string, unknown>) => {
        if (data.mapping_preflight_respond) {
          offExtendedResponse(sn, onResp);
          clearTimeout(timer);
          resolve(data.mapping_preflight_respond as Record<string, unknown>);
        }
      };
      const timer = setTimeout(() => {
        offExtendedResponse(sn, onResp);
        reject(new Error(T`Geen antwoord op mapping_preflight binnen 8 s (stock firmware?)`));
      }, 8000);
      onExtendedResponse(sn, onResp);
      publishToExtended(sn, { mapping_preflight: {} });
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(504).json({ ok: false, error: (e as Error)?.message ?? String(e) });
  }
});

// ── Static firmware file serving ────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import express from 'express';

const firmwareDir = process.env.FIRMWARE_PATH ?? path.resolve(__dirname, '../../firmware');

// ── Auto-sync firmware directory → ota_versions DB ─────────────────────────

function getLocalIp(): string {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]!) {
      // Eerste niet-interne IPv4 adres (bijv. 192.168.0.177)
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

export function getOtaBaseUrl(): string {
  if (process.env.OTA_BASE_URL) return process.env.OTA_BASE_URL.replace(/\/$/, '');
  if (process.env.TARGET_IP) {
    const port = parseInt(process.env.PORT ?? '80', 10);
    return port === 80 ? `http://${process.env.TARGET_IP}` : `http://${process.env.TARGET_IP}:${port}`;
  }
  // Auto-detect: gebruik lokaal IP + poort zodat maaier direct kan downloaden
  const ip = getLocalIp();
  const port = parseInt(process.env.PORT ?? '3000', 10);
  return port === 80 ? `http://${ip}` : `http://${ip}:${port}`;
}

function syncFirmwareVersions(): void {
  if (!existsSync(firmwareDir)) return;

  const baseUrl = getOtaBaseUrl();
  const files = readdirSync(firmwareDir).filter(f =>
    !f.startsWith('.') && (f.endsWith('.bin') || f.endsWith('.deb')),
  );

  // All auto-registered versions (identified by URL pattern)
  const dbVersions = otaVersionRepo.findByDownloadUrlLike('%/api/dashboard/firmware/%') as OtaVersionRow[];

  // Map DB entries by filename extracted from URL
  const dbByFilename = new Map<string, OtaVersionRow>();
  for (const row of dbVersions) {
    const match = row.download_url?.match(/\/firmware\/([^/]+)$/);
    if (match) dbByFilename.set(decodeURIComponent(match[1]), row);
  }

  const validDbIds = new Set<number>();

  for (const filename of files) {
    const filePath = path.join(firmwareDir, filename);
    const fileBuffer = readFileSync(filePath);
    const md5 = crypto.createHash('md5').update(fileBuffer).digest('hex');
    const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const size = fileBuffer.length;
    const downloadUrl = `${baseUrl}/api/dashboard/firmware/${encodeURIComponent(filename)}`;

    // Read metadata from companion .json if available
    const meta = readFirmwareMeta(filePath);
    const version = meta?.version ?? extractFirmwareVersion(filePath) ?? filename.replace(/\.(bin|deb)$/, '');
    const deviceType = meta?.device_type
      ?? (filename.endsWith('.deb') ? 'mower'
          : filename.startsWith('walker_firmware_') ? 'walker'
          : 'charger');
    const signature = meta?.signature ?? null;
    const signingKeyId = meta?.signing_key_id ?? meta?.signingKeyId ?? meta?.keyId ?? null;

    const existing = dbByFilename.get(filename);
    if (existing) {
      validDbIds.add(existing.id);
      if (
        existing.md5 !== md5
        || existing.sha256 !== sha256
        || existing.size !== size
        || existing.signature !== signature
        || existing.signing_key_id !== signingKeyId
      ) {
        // File or companion metadata changed.
        otaVersionRepo.updateById(existing.id, {
          version,
          device_type: deviceType,
          md5,
          sha256,
          size,
          signature,
          signing_key_id: signingKeyId,
          download_url: downloadUrl,
        });
        console.log(`\x1b[38;5;208m[OTA] Auto-updated: ${filename} (${version})\x1b[0m`);
      } else if (existing.download_url !== downloadUrl || existing.version !== version) {
        // URL or version changed — update
        otaVersionRepo.updateById(existing.id, {
          version,
          device_type: deviceType,
          download_url: downloadUrl,
        });
      }
    } else {
      // New file — auto-register
      otaVersionRepo.create({
        version,
        device_type: deviceType,
        download_url: downloadUrl,
        md5,
        sha256,
        size,
        signature,
        signing_key_id: signingKeyId,
      });
      console.log(`\x1b[38;5;208m[OTA] Auto-registered: ${filename} (${version}, ${deviceType})\x1b[0m`);
    }
  }

  // Remove DB entries for deleted files
  for (const row of dbVersions) {
    if (!validDbIds.has(row.id)) {
      const match = row.download_url?.match(/\/firmware\/([^/]+)$/);
      otaVersionRepo.deleteById(row.id);
      console.log(`\x1b[38;5;208m[OTA] Auto-removed: ${match ? decodeURIComponent(match[1]) : row.version}\x1b[0m`);
    }
  }
}

let syncTimeout: ReturnType<typeof setTimeout> | null = null;

export function initFirmwareSync(): void {
  // Ensure firmware directory exists
  if (!existsSync(firmwareDir)) {
    try { mkdirSync(firmwareDir, { recursive: true }); } catch { /* ignore */ }
  }

  // Initial sync
  syncFirmwareVersions();

  // Watch for changes with 1s debounce
  try {
    watch(firmwareDir, { persistent: false }, () => {
      if (syncTimeout) clearTimeout(syncTimeout);
      syncTimeout = setTimeout(() => syncFirmwareVersions(), 1000);
    });
    console.log(`[OTA] Watching firmware directory: ${firmwareDir}`);
  } catch (err) {
    console.warn(`[OTA] Could not watch firmware directory: ${err}`);
  }
}

// Custom firmware download handler met uitgebreide logging
dashboardRouter.get('/firmware/:filename', (req: Request, res: Response) => {
  const filename = req.params.filename;
  // Express decodes %2F in the parameter, so `..%2F..%2F` reached path.join as
  // a path and served any file on the box. Only a bare name in firmwareDir.
  const filePath = safeFirmwarePath(firmwareDir, filename);
  if (!filePath) {
    res.status(400).send('Invalid filename');
    return;
  }

  if (!existsSync(filePath)) {
    res.status(404).send('File not found');
    return;
  }

  const fileSize = statSync(filePath).size;
  const rangeHeader = req.headers.range;
  // The mower's ota_client sets no User-Agent (none in the binary, and libcurl
  // sends none by default); a browser or `curl` on a laptop does. Only the
  // mower's requests count as its download, so a test from a laptop does not
  // look like progress.
  const fromMower = !req.headers['user-agent'];
  const served = (bytes: number) => { if (fromMower) otaSessionServed(filename, bytes, fileSize); };
  let start = 0;
  let end = fileSize - 1;
  let isResume = false;

  if (rangeHeader) {
    const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d*)/);
    if (rangeMatch) {
      start = parseInt(rangeMatch[1], 10);
      end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : fileSize - 1;

      if (start >= fileSize) {
        // Download is al compleet — stuur 416 Range Not Satisfiable (RFC 7233 §4.4)
        // Dit vertelt libcurl dat het bestand al volledig is → ota_client_node gaat door met MD5 check
        console.log(`\x1b[38;5;46m[OTA] ✓ Range ${rangeHeader} beyond EOF (${fileSize}B) — bestand al compleet, 416\x1b[0m`);
        served(fileSize);
        res.writeHead(416, {
          'Content-Range': `bytes */${fileSize}`,
          'Content-Length': 0,
        });
        res.end();
        return;
      } else {
        isResume = true;
        console.log(`\x1b[38;5;208m[OTA] Resume download: bytes ${start}-${end}/${fileSize} (${((start/fileSize)*100).toFixed(1)}% al gedownload)\x1b[0m`);
      }
    }
  }

  const chunkSize = end - start + 1;
  console.log(`\x1b[38;5;208m[OTA] ⬇ Start serving ${filename}: ${chunkSize} bytes (${(chunkSize/1024/1024).toFixed(1)}MB) ${isResume ? 'RESUME' : 'FRESH'}${fromMower ? '' : ' (not the mower: has a User-Agent)'}\x1b[0m`);
  served(start);

  const headers: Record<string, string | number> = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': chunkSize,
    'Accept-Ranges': 'bytes',
  };

  if (isResume) {
    headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
    res.writeHead(206, headers);
  } else {
    res.writeHead(200, headers);
  }

  let bytesSent = 0;
  const stream = createReadStream(filePath, { start, end });
  const startTime = Date.now();
  let lastLog = 0;

  stream.on('data', (chunk) => {
    bytesSent += chunk.length;
    const now = Date.now();
    // Log elke 5 seconden
    if (now - lastLog > 5000) {
      const pct = (((start + bytesSent) / fileSize) * 100).toFixed(1);
      const elapsed = ((now - startTime) / 1000).toFixed(1);
      const speed = ((bytesSent / 1024 / 1024) / ((now - startTime) / 1000)).toFixed(1);
      console.log(`\x1b[38;5;208m[OTA] ⬇ ${pct}% (${(bytesSent/1024/1024).toFixed(1)}MB/${(chunkSize/1024/1024).toFixed(1)}MB) ${elapsed}s ${speed}MB/s\x1b[0m`);
      served(start + bytesSent);
      lastLog = now;
    }
  });

  stream.pipe(res);

  res.on('close', () => {
    served(start + bytesSent);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const totalPct = (((start + bytesSent) / fileSize) * 100).toFixed(1);
    if (bytesSent >= chunkSize) {
      console.log(`\x1b[38;5;46m[OTA] ✓ Download COMPLEET: ${(bytesSent/1024/1024).toFixed(1)}MB in ${elapsed}s (${totalPct}%)\x1b[0m`);
    } else {
      console.log(`\x1b[38;5;196m[OTA] ✗ Download AFGEBROKEN op ${totalPct}% (${(bytesSent/1024/1024).toFixed(1)}MB/${(chunkSize/1024/1024).toFixed(1)}MB) na ${elapsed}s\x1b[0m`);
    }
  });

  stream.on('error', (err) => {
    console.log(`\x1b[38;5;196m[OTA] Stream error: ${err.message}\x1b[0m`);
    if (!res.headersSent) res.status(500).send('Stream error');
  });
});

// GET /api/dashboard/firmware-list — lijst alle firmware bestanden
dashboardRouter.get('/firmware-list', (_req: Request, res: Response) => {
  try {
    const files = readdirSync(firmwareDir).filter(f => !f.startsWith('.') && !f.endsWith('.json'));
    const list = files.map(f => {
      const filePath = path.join(firmwareDir, f);
      const hash = crypto.createHash('md5').update(readFileSync(filePath)).digest('hex');
      const stats = statSync(filePath);
      return { name: f, md5: hash, size: stats.size };
    });
    res.json({ ok: true, files: list });
  } catch {
    res.json({ ok: true, files: [] });
  }
});

// GET /api/dashboard/firmware/check-updates — fetch cloud manifest, return
// versions newer than what's installed locally, sorted newest-first.
// Open path (no admin gate) so the mobile app can show the same panel as
// the dashboard's Firmware tab — both poll the same logic via this single
// helper exported from adminStatus.ts.
dashboardRouter.get('/firmware-check-updates', async (req: Request, res: Response) => {
  const T = reqT(req);
  try {
    const { MANIFEST_URL, fetchJson, normaliseFirmwareDownloadUrl } = await import('./adminStatus.js');
    const manifest = await fetchJson(MANIFEST_URL) as { firmwares?: Array<FirmwareMeta & { version: string; device_type: string; url: string; filename?: string }> };
    const remoteFirmwares = manifest.firmwares || [];
    const localVersions = otaVersionRepo.listAll();
    const localVersionSet = new Set(localVersions.map((v: { version: string }) => v.version));
    const cmp = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const maxInstalledByType = new Map<string, string>();
    for (const v of localVersions) {
      const cur = maxInstalledByType.get(v.device_type);
      if (!cur || cmp.compare(v.version, cur) > 0) maxInstalledByType.set(v.device_type, v.version);
    }
    const available = remoteFirmwares
      .filter(fw => {
        const localMax = maxInstalledByType.get(fw.device_type);
        if (!localMax) return true;
        return cmp.compare(fw.version, localMax) > 0;
      })
      .map(fw => ({
        ...fw,
        url: normaliseFirmwareDownloadUrl(fw.url),
        filename: fw.filename || fw.url.split('/').pop() || `firmware_${fw.version}`,
        installed: localVersionSet.has(fw.version),
      }))
      .sort((a, b) => cmp.compare(b.version, a.version));
    res.json({
      available,
      installed: localVersions.map((v: OtaVersionRow) => ({
        version: v.version,
        device_type: v.device_type,
        md5: v.md5,
        sha256: v.sha256,
        size: v.size,
        signature: v.signature,
        keyId: v.signing_key_id,
      })),
    });
  } catch (err) {
    console.error('[Dashboard] check-firmware-updates failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : T`Manifest ophalen mislukt` });
  }
});

// POST /api/dashboard/firmware/download — pull a firmware from the remote
// manifest into the local firmware/ directory and register it in the OTA
// versions table so the OTA flow can pick it up.
dashboardRouter.post('/firmware-download', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { url: rawUrl, filename, version, device_type, md5, sha256, size, signature, description } = req.body as {
    url?: string;
    filename?: string;
    version?: string;
    device_type?: string;
    md5?: string;
    sha256?: string;
    size?: number;
    signature?: string;
    description?: string;
  };
  const signingKeyId = (req.body as FirmwareMeta).signing_key_id
    ?? (req.body as FirmwareMeta).signingKeyId
    ?? (req.body as FirmwareMeta).keyId
    ?? null;
  if (!rawUrl || !filename || !version || !device_type) {
    res.status(400).json({ error: 'url, filename, version, and device_type are required' });
    return;
  }
  // `filename` went into path.join verbatim and `url` could be any host: a
  // write anywhere on disk from anywhere. Manifest names, manifest host only.
  if (!isFirmwareFileName(filename)) {
    res.status(400).json({ error: 'filename must be a firmware file name (.deb or .bin)' });
    return;
  }
  try {
    const { downloadFile, normaliseFirmwareDownloadUrl } = await import('./adminStatus.js');
    const url = normaliseFirmwareDownloadUrl(rawUrl);
    if (!firmwareSourceAllowed(url)) {
      res.status(400).json({ error: `url must be https on ${MANIFEST_HOST}` });
      return;
    }
    mkdirSync(firmwareDir, { recursive: true });
    const filePath = safeFirmwarePath(firmwareDir, filename)!;
    await downloadFile(url, filePath);
    const fileBuffer = readFileSync(filePath);
    const fileMd5 = crypto.createHash('md5').update(fileBuffer).digest('hex');
    const fileSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const fileSize = fileBuffer.length;
    if (md5 && fileMd5 !== md5) {
      try { unlinkSync(filePath); } catch { /* ignore */ }
      res.status(400).json({ error: T`MD5 komt niet overeen: verwacht ${md5}, gekregen ${fileMd5}` });
      return;
    }
    if (sha256 && fileSha256 !== sha256) {
      try { unlinkSync(filePath); } catch { /* ignore */ }
      res.status(400).json({ error: T`SHA256 komt niet overeen: verwacht ${sha256}, gekregen ${fileSha256}` });
      return;
    }
    if (size && fileSize !== size) {
      try { unlinkSync(filePath); } catch { /* ignore */ }
      res.status(400).json({ error: T`Grootte komt niet overeen: verwacht ${size}, gekregen ${fileSize}` });
      return;
    }
    const metaPath = filePath.replace(/\.(deb|bin)$/, '.json');
    fs.writeFileSync(metaPath, JSON.stringify({
      version,
      device_type,
      filename,
      md5: fileMd5,
      sha256: fileSha256,
      size: fileSize,
      signature: signature || '',
      signing_key_id: signingKeyId,
      keyId: signingKeyId,
      description: description || '',
    }, null, 2));
    const port = process.env.PORT ?? '3000';
    const localUrl = `http://${process.env.TARGET_IP ?? '127.0.0.1'}:${port}/api/dashboard/firmware/${encodeURIComponent(filename)}`;
    const existing = otaVersionRepo.listAll().find((v: { version: string; device_type: string }) => v.version === version && v.device_type === device_type);
    if (existing) {
      otaVersionRepo.updateById(existing.id, {
        download_url: localUrl,
        md5: fileMd5,
        sha256: fileSha256,
        size: fileSize,
        signature: signature || null,
        signing_key_id: signingKeyId,
        release_notes: description || existing.release_notes,
      });
    } else {
      otaVersionRepo.create({
        version,
        device_type,
        download_url: localUrl,
        md5: fileMd5,
        sha256: fileSha256,
        size: fileSize,
        signature: signature || null,
        signing_key_id: signingKeyId,
        release_notes: description || null,
      });
    }
    res.json({
      ok: true,
      version,
      md5: fileMd5,
      sha256: fileSha256,
      size: fileSize,
      signature: signature || null,
      keyId: signingKeyId,
    });
  } catch (err) {
    console.error('[Dashboard] firmware download failed:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : T`Download mislukt` });
  }
});

// ── OTA Version Management ──────────────────────────────────────

// ── Firmware versie extractie uit binaire bestanden ─────────────────────────

/**
 * Extraheer firmware versie uit een ESP32-S3 charger binary (.bin).
 * De versie (bijv. "v0.3.6") is de 2e match van /^v\d+\.\d+/ in strings output.
 * (1e = ESP-IDF versie, 2e = firmware versie, 3e = sub-versie)
 */
/**
 * Read companion .json metadata for a firmware file (OpenNova builds).
 * Returns companion metadata or null.
 */
function readFirmwareMeta(filePath: string): FirmwareMeta | null {
  const jsonPath = filePath.replace(/\.(bin|deb)$/, '.json');
  if (!existsSync(jsonPath)) return null;
  try {
    return JSON.parse(readFileSync(jsonPath, 'utf8'));
  } catch {
    return null;
  }
}

function extractChargerVersion(binPath: string): string | null {
  try {
    const output = execSync(`strings "${binPath}"`, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const lines = output.split('\n');
    // Primary: OpenNova firmware embeds "OPENNOVA_FW=v1.2.3" marker
    for (const line of lines) {
      const m = line.match(/^OPENNOVA_FW=(v\d+\.\d+\.\d+\S*)/);
      if (m) return m[1];
    }
    // Fallback: original Novabot charger — find version strings, skip ESP-IDF (v4.x/v5.x)
    const versions = lines.filter(l => /^v\d+\.\d+\.\d+/.test(l) && !/^v[45]\.\d+/.test(l));
    return versions[0]?.trim() ?? null;
  } catch {
    return null;
  }
}

/**
 * Extraheer firmware versie uit een maaier Debian pakket (.deb).
 * Leest novabot_version_code uit novabot_api.yaml in het pakket.
 */
function extractMowerVersion(debPath: string): string | null {
  try {
    const output = execSync(
      `ar p "${debPath}" data.tar.xz 2>/dev/null | tar -xJOf - ./install/novabot_api/share/novabot_api/config/novabot_api.yaml 2>/dev/null`,
      { encoding: 'utf8', maxBuffer: 1024 * 1024 },
    );
    const match = output.match(/novabot_version_code:\s*(.+)/);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Extraheer firmware versie uit een lokaal firmware bestand.
 * Detecteert automatisch het type op basis van bestandsextensie.
 */
function extractFirmwareVersion(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  // Primary: check for companion .json metadata (OpenNova builds)
  const jsonPath = filePath.replace(/\.(bin|deb)$/, '.json');
  if (existsSync(jsonPath)) {
    try {
      const meta = JSON.parse(readFileSync(jsonPath, 'utf8'));
      if (meta.version) return meta.version;
    } catch { /* fall through */ }
  }
  if (filePath.endsWith('.deb')) {
    const fromDeb = extractMowerVersion(filePath);
    if (fromDeb) return fromDeb;
  } else if (filePath.endsWith('.bin')) {
    const fromBin = extractChargerVersion(filePath);
    if (fromBin) return fromBin;
  }
  // Fallback: extract version from filename (e.g. mower_firmware_v6.0.2-custom-8.deb → v6.0.2-custom-8)
  const basename = path.basename(filePath);
  const vMatch = basename.match(/(v\d+\.\d+\.\d+(?:[-.]\S+?)?)\.(?:bin|deb)$/i);
  return vMatch ? vMatch[1] : null;
}

/**
 * Vergelijk twee semver-achtige versies. Retourneert:
 *  -1 als a < b, 0 als a == b, 1 als a > b
 */
function compareVersions(a: string, b: string): number {
  // Strip 'v' prefix en splits op . en -
  // eslint-disable-next-line no-useless-escape
  const normalize = (v: string) => v.replace(/^v/i, '').split(/[.\-]/).map(p => {
    const n = parseInt(p, 10);
    return isNaN(n) ? p : n;
  });
  const pa = normalize(a);
  const pb = normalize(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va < vb) return -1;
      if (va > vb) return 1;
    } else {
      const sa = String(va);
      const sb = String(vb);
      if (sa < sb) return -1;
      if (sa > sb) return 1;
    }
  }
  return 0;
}

interface OtaVersionRow {
  id: number;
  version: string;
  device_type: string;
  release_notes: string | null;
  download_url: string | null;
  md5: string | null;
  sha256: string | null;
  signature: string | null;
  size: number | null;
  signing_key_id: string | null;
  created_at: string;
}

interface FirmwareMeta {
  version?: string;
  device_type?: string;
  description?: string;
  md5?: string;
  sha256?: string;
  signature?: string;
  size?: number;
  signing_key_id?: string;
  signingKeyId?: string;
  keyId?: string;
}

// POST /api/dashboard/ota/sync — forceer firmware directory sync
dashboardRouter.post('/ota/sync', (_req: Request, res: Response) => {
  syncFirmwareVersions();
  const rows = otaVersionRepo.listAll() as OtaVersionRow[];
  res.json({ ok: true, synced: rows.length });
});

// GET /api/dashboard/ota/versions — lijst alle OTA versies
dashboardRouter.get('/ota/versions', (_req: Request, res: Response) => {
  const rows = otaVersionRepo.listAll() as OtaVersionRow[];
  res.json({ ok: true, versions: rows });
});

// POST /api/dashboard/ota/versions — voeg een OTA versie toe
dashboardRouter.post('/ota/versions', (req: Request, res: Response) => {
  const T = reqT(req);
  const { version, device_type, download_url, release_notes, md5, sha256, size, signature } = req.body as {
    version: string;
    device_type?: string;
    download_url?: string;
    release_notes?: string;
    md5?: string;
    sha256?: string;
    size?: number;
    signature?: string;
  };
  const signingKeyId = (req.body as FirmwareMeta).signing_key_id
    ?? (req.body as FirmwareMeta).signingKeyId
    ?? (req.body as FirmwareMeta).keyId
    ?? null;

  // Auto-versie en md5 uit firmware bestand halen als download_url naar lokaal bestand wijst
  let resolvedVersion = version ?? null;
  let calculatedMd5 = md5 ?? null;
  let calculatedSha256 = sha256 ?? null;
  let calculatedSize = size ?? null;
  let detectedDeviceType = device_type ?? null;

  if (download_url) {
    const match = download_url.match(/\/firmware\/(.+)$/);
    if (match) {
      const filePath = path.join(firmwareDir, match[1]);
      if (existsSync(filePath)) {
        const fileBuffer = readFileSync(filePath);
        // Auto-bereken hashes
        if (!calculatedMd5) {
          calculatedMd5 = crypto.createHash('md5').update(fileBuffer).digest('hex');
          console.log(`\x1b[38;5;208m[OTA] Auto-berekende md5 voor ${match[1]}: ${calculatedMd5}\x1b[0m`);
        }
        if (!calculatedSha256) calculatedSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
        if (!calculatedSize) calculatedSize = fileBuffer.length;
        // Auto-detecteer versie uit binair bestand
        const fileVersion = extractFirmwareVersion(filePath);
        if (fileVersion) {
          if (!resolvedVersion) {
            resolvedVersion = fileVersion;
            console.log(`\x1b[38;5;208m[OTA] Auto-gedetecteerde versie uit ${match[1]}: ${fileVersion}\x1b[0m`);
          } else if (resolvedVersion !== fileVersion) {
            console.warn(`\x1b[33m[OTA] ⚠ Opgegeven versie "${resolvedVersion}" wijkt af van bestandsversie "${fileVersion}" in ${match[1]}\x1b[0m`);
          }
        }
        // Auto-detecteer device type
        if (!detectedDeviceType) {
          detectedDeviceType = filePath.endsWith('.deb') ? 'mower' : 'charger';
        }
      }
    }
  }

  if (!resolvedVersion) {
    res.status(400).json({ error: T`version is vereist (of upload een firmware bestand met versie-info)` });
    return;
  }

  const id = otaVersionRepo.create({
    version: resolvedVersion,
    device_type: detectedDeviceType ?? 'charger',
    download_url: download_url ?? null,
    release_notes: release_notes ?? null,
    md5: calculatedMd5,
    sha256: calculatedSha256,
    size: calculatedSize,
    signature: signature ?? null,
    signing_key_id: signingKeyId,
  });

  console.log(`\x1b[38;5;208m[OTA] Versie toegevoegd: ${resolvedVersion} (${detectedDeviceType ?? 'charger'}) id=${id}\x1b[0m`);
  res.json({
    ok: true,
    id,
    version: resolvedVersion,
    device_type: detectedDeviceType ?? 'charger',
    md5: calculatedMd5,
    sha256: calculatedSha256,
    size: calculatedSize,
    signature: signature ?? null,
    keyId: signingKeyId,
  });
});

// PATCH /api/dashboard/ota/versions/:id — bewerk een OTA versie
dashboardRouter.patch('/ota/versions/:id', (req: Request, res: Response) => {
  const T = reqT(req);
  const id = parseInt(req.params.id);
  const { version, device_type, download_url, release_notes, md5, sha256, size, signature } = req.body as {
    version?: string;
    device_type?: string;
    download_url?: string;
    release_notes?: string;
    md5?: string;
    sha256?: string;
    size?: number;
    signature?: string;
  };
  const signingKeyId = (req.body as FirmwareMeta).signing_key_id
    ?? (req.body as FirmwareMeta).signingKeyId
    ?? (req.body as FirmwareMeta).keyId;

  const existing = otaVersionRepo.findById(id);
  if (!existing) {
    res.status(404).json({ error: T`OTA versie niet gevonden` });
    return;
  }

  // Auto-recalculate md5 als download_url wijzigt naar lokaal bestand
  let calculatedMd5 = md5;
  let calculatedSha256 = sha256;
  let calculatedSize = size;
  if (download_url && (!calculatedMd5 || !calculatedSha256 || !calculatedSize)) {
    const urlMatch = download_url.match(/\/firmware\/(.+)$/);
    if (urlMatch) {
      const filePath = path.join(firmwareDir, urlMatch[1]);
      if (existsSync(filePath)) {
        const fileBuffer = readFileSync(filePath);
        calculatedMd5 = crypto.createHash('md5').update(fileBuffer).digest('hex');
        if (!calculatedSha256) calculatedSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
        if (!calculatedSize) calculatedSize = fileBuffer.length;
      }
    }
  }

  otaVersionRepo.updateById(id, {
    version,
    device_type,
    download_url,
    release_notes,
    md5: calculatedMd5,
    sha256: calculatedSha256,
    size: calculatedSize,
    signature,
    signing_key_id: signingKeyId,
  });

  console.log(`\x1b[38;5;208m[OTA] Versie bijgewerkt: id=${id}${version ? ` version=${version}` : ''}\x1b[0m`);
  const row = otaVersionRepo.findById(id);
  res.json({ ok: true, version: row });
});

// DELETE /api/dashboard/ota/versions/:id — verwijder een OTA versie + firmware bestand
dashboardRouter.delete('/ota/versions/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id);
  const version = otaVersionRepo.findById(id);
  if (version?.download_url) {
    // Extract filename from download URL and delete the file
    const filename = version.download_url.split('/').pop();
    if (filename) {
      const firmwarePath = path.resolve(process.env.FIRMWARE_PATH ?? path.join(process.env.STORAGE_PATH ?? './storage', 'firmware'));
      const filePath = path.join(firmwarePath, filename);
      console.log(`[OTA] Deleting firmware file: ${filePath}`);
      try { fs.unlinkSync(filePath); console.log(`[OTA] Deleted: ${filePath}`); } catch (e) { console.warn(`[OTA] Failed to delete ${filePath}:`, (e as Error).message); }
      const jsonPath = filePath.replace(/\.(deb|bin)$/, '.json');
      try { fs.unlinkSync(jsonPath); console.log(`[OTA] Deleted: ${jsonPath}`); } catch (e) { console.warn(`[OTA] Failed to delete ${jsonPath}:`, (e as Error).message); }
    }
  }
  otaVersionRepo.deleteById(id);
  console.log(`\x1b[38;5;208m[OTA] Versie + bestand verwijderd: id=${id}\x1b[0m`);
  res.json({ ok: true });
});

// POST /api/dashboard/ota/trigger/:sn — stuur ota_upgrade_cmd naar apparaat
dashboardRouter.post('/ota/trigger/:sn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  let gate: Awaited<ReturnType<typeof ensureBetaFlashSafe>> | undefined;
  const { version_id } = req.body as { version_id?: number };

  if (!version_id) {
    res.status(400).json({ error: T`version_id is vereist` });
    return;
  }

  const otaVersion = otaVersionRepo.findById(version_id) as OtaVersionRow | undefined;
  if (!otaVersion) {
    res.status(404).json({ error: T`OTA versie niet gevonden` });
    return;
  }

  if (!otaVersion.download_url) {
    res.status(400).json({ error: T`Geen download URL geconfigureerd voor deze versie` });
    return;
  }

  // Versie-check: vergelijk met huidige firmware versie op apparaat
  const isChargerDevice = sn.startsWith('LFIC');
  const equipRow = isChargerDevice
    ? equipmentRepo.findByChargerSn(sn)
    : equipmentRepo.findByMowerSn(sn);
  const currentVersion = isChargerDevice
    ? equipRow?.charger_version
    : equipRow?.mower_version;

  // Dashboard trigger is altijd een bewuste actie van de beheerder → versie-check is
  // alleen een waarschuwing, nooit een blokkade. De frontend stuurt force=true mee,
  // maar oudere builds doen dat niet, dus default naar true voor dashboard endpoint.
  const { force } = req.body as { force?: boolean };
  const forceOta = force !== false; // default true voor dashboard
  if (currentVersion && otaVersion.version) {
    const cmp = compareVersions(otaVersion.version, currentVersion);
    if (cmp <= 0) {
      const label = cmp === 0 ? 'gelijk aan' : 'ouder dan';
      console.warn(`\x1b[33m[OTA] ⚠ ${forceOta ? 'Force-flash' : 'Versie-check'}: ${otaVersion.version} is ${label} ${currentVersion} op ${sn}\x1b[0m`);
    }
  }

  // Verifieer ook de versie in het firmware bestand zelf (als lokaal beschikbaar)
  if (otaVersion.download_url) {
    const urlMatch = otaVersion.download_url.match(/\/firmware\/(.+)$/);
    if (urlMatch) {
      const filePath = path.join(firmwareDir, urlMatch[1]);
      const fileVersion = extractFirmwareVersion(filePath);
      if (fileVersion && fileVersion !== otaVersion.version) {
        console.warn(`\x1b[33m[OTA] ⚠ Versie mismatch: DB="${otaVersion.version}" maar bestand="${fileVersion}" (${urlMatch[1]})\x1b[0m`);
      }
    }
  }

  // Forceer http:// — lokale server heeft geen TLS, maaier kan geen https.
  // Voor lokaal-gehoste firmware (/api/dashboard/firmware/...) altijd
  // herbouwen via getOtaBaseUrl() (TARGET_IP/PORT env). NOOIT req.headers.host
  // gebruiken: als admin via publieke FQDN binnenkomt (opennova.ramonvanbruggen.nl),
  // route die door Cloudflare/NPM met 301 https-redirect — mower curl heeft
  // geen FOLLOWLOCATION en download faalt.
  let downloadUrl = otaVersion.download_url!.replace(/^https:\/\//, 'http://');
  const filenameMatch = downloadUrl.match(/\/api\/dashboard\/firmware\/(.+)$/);
  if (filenameMatch) {
    const rebuilt = `${getOtaBaseUrl()}/api/dashboard/firmware/${filenameMatch[1]}`;
    if (rebuilt !== downloadUrl) {
      console.warn(`\x1b[33m[OTA] ⚠ URL host rewrite (LAN): ${downloadUrl} → ${rebuilt}\x1b[0m`);
      downloadUrl = rebuilt;
    }
  } else if (downloadUrl !== otaVersion.download_url) {
    console.warn(`\x1b[33m[OTA] ⚠ HTTPS→HTTP: ${otaVersion.download_url} → ${downloadUrl}\x1b[0m`);
  }

  console.log(`\x1b[38;5;208m[OTA] Trigger OTA voor ${sn}: versie=${otaVersion.version}${currentVersion ? ` (huidig: ${currentVersion})` : ''} url=${downloadUrl}\x1b[0m`);

  // GEEN set_cfg_info (timezone) sturen! mqtt_node zet type:"increment" als
  // timezone in geheugen zit. Zonder timezone → type:"full" → OTA werkt.

  // Detect firmware version to decide encryption
  // v5.x firmware has NO AES decryption → must send plain JSON
  // v6.x+ firmware HAS AES → must send encrypted
  const snapshots = getAllDeviceSnapshots();
  const deviceSensors = snapshots[sn] ?? {};
  // Right after a reconnect the snapshot can still be empty; the stored version
  // then decides, or a v5 mower gets AES and ignores the command in silence.
  const fwVersion = deviceSensors.sw_version || deviceSensors.version || deviceSensors.mower_version || currentVersion || '';
  const needsPlaintext = fwVersion.startsWith('v5.') || fwVersion.startsWith('5.');

  const isCharger = sn.startsWith('LFIC');
  if (isCharger) {
    const otaCommand = {
      ota_upgrade_cmd: {
        url: downloadUrl,
        md5: otaVersion.md5 ?? '',
        version: otaVersion.version,
      },
    };
    // Charger v0.3.6 has NO AES — send plaintext. v0.4.0+ has AES.
    const chargerVersion = fwVersion || '';
    const chargerNeedsPlain = !chargerVersion.includes('0.4') && !chargerVersion.includes('0.5');
    if (chargerNeedsPlain) {
      const topic = `Dart/Send_mqtt/${sn}`;
      publishToTopic(topic, otaCommand);
      console.log(`\x1b[38;5;208m[OTA] PLAIN ota_upgrade_cmd naar charger ${sn} (${chargerVersion || 'unknown version'})\x1b[0m`);
    } else {
      publishToDevice(sn, otaCommand);
      console.log(`\x1b[38;5;208m[OTA] Encrypted ota_upgrade_cmd naar charger ${sn}\x1b[0m`);
    }
  } else {
    // The mower's updater only downloads while the mower charges: ota_client
    // waits on /pipe_charge_status before it starts, and off the dock the
    // command sits at "upgrade 0%" for hours (Walter, 2026-10-06). Refuse what
    // cannot work. An unknown state passes: a mower without a report yet may
    // well be on its dock.
    const batteryState = String(deviceSensors.battery_state ?? '').toUpperCase();
    if (batteryState === 'DISCHARGING' || batteryState === 'DISCHARGED') {
      console.warn(`\x1b[33m[OTA] Geweigerd voor ${sn}: niet op het dock (battery_state=${batteryState})\x1b[0m`);
      res.status(409).json({ error: 'NOT_DOCKED', detail: T`Zet de maaier eerst op het laadstation. De update wordt alleen gedownload terwijl de maaier laadt; daarbuiten blijft hij op 0% staan.` });
      return;
    }

    // ── BETA gate: custom/opennova firmware must have a fresh backup first ──
    try {
      gate = await ensureBetaFlashSafe(sn, otaVersion.version, { force: forceOta }, T);
    } catch (err) {
      console.error(`\x1b[31m[OTA] BETA gate error voor ${sn}:\x1b[0m`, err);
      res.status(500).json({ error: 'BETA_GATE_ERROR', detail: T`Kon backup-gate niet uitvoeren` });
      return;
    }
    if (!gate.allowed) {
      console.warn(`\x1b[31m[OTA] BETA flash geblokkeerd voor ${sn}: ${gate.detail}\x1b[0m`);
      res.status(409).json({ error: gate.error, detail: gate.detail });
      return;
    }
    if (gate.backup) {
      console.log(`\x1b[38;5;208m[OTA] BETA backup ok (${gate.reason}): ${gate.backup.filename}\x1b[0m`);
    }

    const mowerOtaCommand = {
      ota_upgrade_cmd: {
        cmd: 'upgrade',
        type: 'full',
        content: 'app',
        url: downloadUrl,
        version: otaVersion.version,
        md5: otaVersion.md5 ?? '',
      },
    };

    if (needsPlaintext) {
      // v5.x: send UNENCRYPTED — firmware cannot decrypt AES
      const topic = `Dart/Send_mqtt/${sn}`;
      publishToTopic(topic, mowerOtaCommand);
      console.log(`\x1b[38;5;208m[OTA] PLAIN (v5.x) ota_upgrade_cmd naar mower ${sn}: ${JSON.stringify(mowerOtaCommand)}\x1b[0m`);
    } else {
      // v6.x+: send AES encrypted
      publishToDevice(sn, mowerOtaCommand);
      console.log(`\x1b[38;5;208m[OTA] Encrypted ota_upgrade_cmd naar mower ${sn}: ${JSON.stringify(mowerOtaCommand)}\x1b[0m`);
    }
  }

  otaSessionStarted(sn, otaVersion.version, fwVersion || null);

  res.json({
    ok: true,
    command: 'ota_upgrade_cmd',
    version: otaVersion.version,
    target: sn,
    backup: gate && gate.allowed ? gate.backup : null,
  });
});

// GET /api/dashboard/ota/session/:sn — current OTA phase (#130), so a reloaded
// dashboard / reopened app can pick up an update that is still in flight.
dashboardRouter.get('/ota/session/:sn', (req: Request, res: Response) => {
  res.json(getOtaSession(req.params.sn) ?? null);
});

// DELETE /api/dashboard/ota/session/:sn — stop following an update. The mower
// keeps an accepted update until it restarts; this only ends the session.
dashboardRouter.delete('/ota/session/:sn', (req: Request, res: Response) => {
  res.json({ ok: true, cancelled: otaSessionCancel(req.params.sn) });
});

// ── LoRa address allocation ──────────────────────────────────────

// GET /api/dashboard/lora/next-address — get next free LoRa address for a new charger
// (Legacy: type-agnostic next free addr. Blijft staan voor bestaande callers,
// maar nieuwe code zou /lora/resolve?type=... moeten gebruiken voor pair-aware
// auto-assign.)
dashboardRouter.get('/lora/next-address', (_req: Request, res: Response) => {
  const usedAddresses = new Set(equipmentRepo.listUsedLoraAddresses());
  // Start at 718 (Novabot default), find next unused
  let nextAddr = 718;
  while (usedAddresses.has(nextAddr)) {
    nextAddr++;
  }

  res.json({ address: nextAddr, channel: 16, hc: 20, lc: 14 });
});

// GET /api/dashboard/lora/resolve?type=charger|mower — authoritative address
// resolution voor provisioning, pair-aware per user-spec 2026-04-21
// (bijgewerkt 22 apr 2026):
//
//   CHARGER: address = max(bestaande charger addrs) + 1 (start 718 als leeg),
//            channel = default 16
//   MOWER:   zoek "orphan" charger (charger in cache zonder gepaarde mower op
//            hetzelfde addr). address = orphan.addr, channel = orphan.channel
//            (zelfde addr EN zelfde channel — live geverifieerd 22 apr 2026:
//            beide devices op addr=718 ch=17, werkend RTK-paar).
//            Als geen orphan: address = max(bestaande mower addrs) + 1,
//            channel = 16 (zelfde default als charger).
//
// Returns { ok, address, channel, hc, lc, basis } waarbij `basis` uitlegt welke
// regel getriggerd is — handig voor UI weergave en debugging.
dashboardRouter.get('/lora/resolve', (req: Request, res: Response) => {
  const type = String(req.query.type ?? '').toLowerCase();
  if (type !== 'charger' && type !== 'mower') {
    res.status(400).json({ ok: false, error: 'type=charger|mower required' });
    return;
  }

  // Categorize cache entries by SN prefix. Entries met "CHARGER_PILE" of
  // andere generieke BLE-namen worden genegeerd (vervuiling door iOS anon-UUID
  // registraties, zie ble-provisioning-facts.md).
  //
  // KRITIEK — de cache bevat historisch ook "ghost" rijen van devices die
  // nooit meer online komen (zoals test-mowers uit oude cloud imports).
  // Zonder die eruit te filteren zou een orphan charger niet als orphan
  // gezien worden als er een ghost-mower aan dezelfde addr "gepaird"
  // bleef. Vandaar: alleen mower-rijen meetellen die ook echt bestaan
  // (bound aan een user in de equipment tabel, OF recent online gezien
  // via MQTT). Dit matcht het `/device-sets` filter (seenSns || boundSns).
  //
  // PENDING_CHARGER_* / PENDING_MOWER_* tellen ook mee — anders zouden
  // parallelle provisionings dezelfde addr krijgen.
  const cache = equipmentRepo.listLoraCache();
  const toRow = (r: { sn: string; charger_address: string | null; charger_channel: string | null }) => ({
    sn: r.sn,
    addr: r.charger_address != null ? Number(r.charger_address) : NaN,
    channel: r.charger_channel != null ? Number(r.charger_channel) : NaN,
  });

  // Actieve-SN set: bound aan een user OF recent online via MQTT.
  const activeSns = new Set<string>();
  for (const eq of equipmentRepo.listBoundSnForExistingUsers()) {
    if (eq.mower_sn) activeSns.add(eq.mower_sn);
    if (eq.charger_sn) activeSns.add(eq.charger_sn);
  }
  try {
    for (const row of deviceRepo.listLatestBySn()) {
      if (row.sn) activeSns.add(row.sn);
    }
  } catch { /* ignore */ }

  const isActiveOrPending = (sn: string, typePrefix: 'LFIC' | 'LFIN', pendingType: 'CHARGER' | 'MOWER'): boolean => {
    if (sn.startsWith(`PENDING_${pendingType}_`)) return true;
    if (!sn.startsWith(typePrefix)) return false;
    return activeSns.has(sn);
  };

  const chargerRows = cache
    .filter((r: { sn: string }) => isActiveOrPending(r.sn, 'LFIC', 'CHARGER'))
    .map(toRow)
    .filter((r: { addr: number }) => Number.isFinite(r.addr));
  const mowerRows = cache
    .filter((r: { sn: string }) => isActiveOrPending(r.sn, 'LFIN', 'MOWER'))
    .map(toRow)
    .filter((r: { addr: number }) => Number.isFinite(r.addr));

  // Helper om na resolve ook direct een PENDING row in de cache te zetten,
  // zodat (a) volgende /lora/resolve calls dezelfde addr niet opnieuw geven
  // en (b) we later de row promoten naar de echte SN zodra het device
  // voor het eerst online komt via MQTT. De "claim" logic zit in broker.ts
  // `authenticate` → `onlineBySn.add`. Een onclaimed pending wordt na 10
  // min opgeruimd door de sweeper hieronder.
  const reservePending = (typeUpper: 'CHARGER' | 'MOWER', addr: number, ch: number): string => {
    const pendingSn = `PENDING_${typeUpper}_${Date.now()}_${addr}`;
    try {
      equipmentRepo.setLoraCache(pendingSn, String(addr), String(ch));
    } catch (e) {
      console.log(`[LORA] Could not reserve pending ${pendingSn}: ${e}`);
    }
    return pendingSn;
  };

  if (type === 'charger') {
    // Symmetrisch met mower-branch: zoek eerst een orphan mower — een mower
    // waarvoor geen charger op dezelfde addr bestaat. Dan weten we dat deze
    // user eerder een mower heeft geprovisioneerd en nu een (her)provisioning
    // van de charger doet. Charger pakt dan mower's bestaande addr+channel,
    // zodat het pair niet drift op max+1. Dit voorkomt bug waarbij een her-
    // geprovisioneerde charger op 719 eindigt terwijl de gebonden mower op 718
    // blijft — wat Error 8 (LoRa comm fail) + Error 132 veroorzaakt.
    const chargerAddrs = new Set(chargerRows.map(r => r.addr));
    const orphanMower = mowerRows.find(m => !chargerAddrs.has(m.addr));

    if (orphanMower) {
      const addr = orphanMower.addr;
      const ch = Number.isFinite(orphanMower.channel) ? orphanMower.channel : 16;
      const pendingSn = reservePending('CHARGER', addr, ch);
      res.json({
        ok: true, address: addr, channel: ch, hc: 20, lc: 14,
        basis: `paired-with-orphan-${orphanMower.sn}`,
        pendingSn,
      });
      return;
    }

    const usedChargerAddrs = new Set(chargerRows.map(r => r.addr));
    let addr = 718;
    while (usedChargerAddrs.has(addr)) addr++;
    const basis = chargerRows.length === 0 ? 'first-charger' : 'charger-incremented';
    const pendingSn = reservePending('CHARGER', addr, 16);
    res.json({ ok: true, address: addr, channel: 16, hc: 20, lc: 14, basis, pendingSn });
    return;
  }

  // type === 'mower'
  // Orphan charger = charger zonder pair (geen mower-rij met hetzelfde addr)
  const mowerAddrs = new Set(mowerRows.map(r => r.addr));
  const orphanCharger = chargerRows.find(c => !mowerAddrs.has(c.addr));

  if (orphanCharger) {
    const addr = orphanCharger.addr;
    // Mower krijgt HETZELFDE channel als de charger (niet channel-1, zie boven).
    const ch = Number.isFinite(orphanCharger.channel) ? orphanCharger.channel : 16;
    const pendingSn = reservePending('MOWER', addr, ch);
    res.json({
      ok: true, address: addr, channel: ch, hc: 20, lc: 14,
      basis: `paired-with-orphan-${orphanCharger.sn}`,
      pendingSn,
    });
    return;
  }

  // Geen orphan charger → neem hoogste mower addr + 1, channel default 16
  // (zelfde als charger default, mower+charger staan altijd op identiek paar).
  const maxMowerAddr = mowerRows.length > 0 ? Math.max(...mowerRows.map(r => r.addr)) : 717;
  const addr = maxMowerAddr + 1;
  const pendingSn = reservePending('MOWER', addr, 16);
  res.json({
    ok: true, address: addr, channel: 16, hc: 20, lc: 14,
    basis: mowerRows.length === 0 ? 'first-mower' : 'mower-incremented-no-orphan',
    pendingSn,
  });
});

// GET /api/dashboard/lora/pending — list unclaimed pending reservations.
// Gebruikt door de dashboard "Provisioning pending" sectie zodat users
// direct na een BLE-provisioning zien dat hun maaier gereserveerd is in
// de DB, zelfs voordat het device voor het eerst online komt. Auto-cleanup
// na 10 min via de sweeper hieronder.
dashboardRouter.get('/lora/pending', (_req: Request, res: Response) => {
  try {
    const cache = equipmentRepo.listLoraCache();
    const now = Date.now();
    const pending = cache
      .filter((r: { sn: string }) => r.sn.startsWith('PENDING_'))
      .map((r: { sn: string; charger_address: string | null; charger_channel: string | null }) => {
        const parts = r.sn.split('_');
        const typeUpper = parts[1] ?? 'UNKNOWN';
        const tsMs = parts.length >= 3 ? parseInt(parts[2], 10) : 0;
        const ageSeconds = Number.isFinite(tsMs) ? Math.floor((now - tsMs) / 1000) : null;
        return {
          pendingSn: r.sn,
          type: typeUpper.toLowerCase(),
          address: r.charger_address != null ? Number(r.charger_address) : null,
          channel: r.charger_channel != null ? Number(r.charger_channel) : null,
          createdAt: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : null,
          ageSeconds,
        };
      })
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    res.json({ ok: true, pending });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// DELETE /api/dashboard/lora/pending/:pendingSn — cancel een pending
// provisioning handmatig (user klikt Cancel op de dashboard card als hij
// doorheeft dat de mower nooit online komt).
dashboardRouter.delete('/lora/pending/:pendingSn', (req: Request, res: Response) => {
  const { pendingSn } = req.params;
  if (!pendingSn.startsWith('PENDING_')) {
    res.status(400).json({ ok: false, error: 'only PENDING_* sns allowed' });
    return;
  }
  equipmentRepo.deleteLoraCache(pendingSn);
  console.log(`[LORA] Manual cancel pending ${pendingSn}`);
  res.json({ ok: true });
});

// Pending cleanup sweeper — ruim placeholders ouder dan 10 min op. Als
// een provisioning-sessie is afgebroken of het device nooit online komt,
// moet z'n LoRa-reservering na een redelijke tijd teruggeven worden.
setInterval(() => {
  try {
    const cache = equipmentRepo.listLoraCache();
    const now = Date.now();
    for (const row of cache as Array<{ sn: string }>) {
      if (!row.sn.startsWith('PENDING_')) continue;
      const parts = row.sn.split('_');
      const tsMs = parts.length >= 3 ? parseInt(parts[2], 10) : 0;
      if (!Number.isFinite(tsMs)) continue;
      if (now - tsMs > 10 * 60 * 1000) {
        console.log(`[LORA] Cleanup pending ${row.sn} (age > 10 min)`);
        equipmentRepo.deleteLoraCache(row.sn);
      }
    }
  } catch { /* ignore */ }
}, 60_000);

// GET /api/dashboard/lora/check?addr=718&channel=16 — check whether a given
// LoRa addr/channel is already in use. Returns the SNs of conflicting devices.
// Gebruikt door de provisioning-UI om een waarschuwing te tonen voordat de
// user een address kiest dat al op een bestaand apparaat draait (observed
// 2026-04-21: accidentally re-provisioned test mower to a conflicting addr
// because BLE scan showed anonymized iOS UUIDs instead of MAC/SN).
dashboardRouter.get('/lora/check', (req: Request, res: Response) => {
  const addr = parseInt(String(req.query.addr ?? ''), 10);
  const channel = req.query.channel != null
    ? parseInt(String(req.query.channel), 10)
    : null;
  if (!Number.isFinite(addr) || addr < 0) {
    res.status(400).json({ ok: false, error: 'addr required' });
    return;
  }
  const rows = equipmentRepo.listLoraCache()
    .filter((r: { sn: string }) => !r.sn.startsWith('PENDING_')) // placeholders niet in user-facing conflict lijst
    .filter((r: { charger_address: number | null | string; charger_channel: number | null | string; sn: string }) => {
      const rowAddr = r.charger_address != null ? Number(r.charger_address) : null;
      const rowCh = r.charger_channel != null ? Number(r.charger_channel) : null;
      if (rowAddr !== addr) return false;
      if (channel != null && rowCh != null && rowCh !== channel) return false;
      return true;
    })
    .map((r: { sn: string; charger_address: number | null | string; charger_channel: number | null | string }) => ({
      sn: r.sn,
      addr: r.charger_address != null ? Number(r.charger_address) : null,
      channel: r.charger_channel != null ? Number(r.charger_channel) : null,
    }));
  res.json({ ok: true, conflicts: rows, inUse: rows.length > 0 });
});

// GET /api/dashboard/device-sets — group devices into charger↔mower sets based on LoRa address
dashboardRouter.get('/device-sets', (_req: Request, res: Response) => {
  // Devices that have ever connected via MQTT (real-world presence).
  const deviceRows = deviceRepo.listLatestBySn()
    .filter(row => row.sn != null)
    .map(row => ({
      sn: row.sn as string,
      mac_address: row.mac_address,
      last_seen: row.last_seen,
    }));
  const seenSns = new Set(deviceRows.map(r => r.sn));

  // Devices that the user has explicitly bound (equipment table).
  const boundSns = new Set<string>();
  for (const eq of equipmentRepo.listBoundSnForExistingUsers()) {
    if (eq.mower_sn) boundSns.add(eq.mower_sn);
    if (eq.charger_sn) boundSns.add(eq.charger_sn);
  }

  // Filter LoRa cache to skip "ghosts" — entries that have a LoRa cache row but
  // never appeared in MQTT registry AND aren't bound. These are leftovers from
  // (a) previous test data lekkage vóór de vitest isolation fix and (b) the
  // hardcoded INSERT OR IGNORE seeds we removed in database.ts. Without this
  // filter every fresh install would have shown phantom paired sets.
  const loraRows = equipmentRepo.listLoraCache()
    .filter(row => seenSns.has(row.sn) || boundSns.has(row.sn))
    .map(row => ({
      sn: row.sn,
      charger_address: row.charger_address != null ? Number(row.charger_address) : null,
      charger_channel: row.charger_channel != null ? Number(row.charger_channel) : null,
    }));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const allSns = new Set(deviceRows.map(r => r.sn));

  // Group by LoRa address
  const byAddr = new Map<number, { charger: string | null; mower: string | null }>();
  const paired = new Set<string>();

  for (const r of loraRows) {
    if (r.charger_address == null) continue;
    const addr = Number(r.charger_address);
    if (!byAddr.has(addr)) byAddr.set(addr, { charger: null, mower: null });
    const set = byAddr.get(addr)!;
    if (r.sn.startsWith('LFIC')) set.charger = r.sn;
    else set.mower = r.sn;
    paired.add(r.sn);
  }

  const sets: Array<{
    loraAddress: number | null;
    charger: { sn: string; online: boolean } | null;
    mower: { sn: string; online: boolean } | null;
  }> = [];

  // LoRa-cache pairings first (most authoritative — set during BLE provisioning)
  for (const [addr, pair] of byAddr) {
    sets.push({
      loraAddress: addr,
      charger: pair.charger ? { sn: pair.charger, online: isDeviceOnline(pair.charger) } : null,
      mower: pair.mower ? { sn: pair.mower, online: isDeviceOnline(pair.mower) } : null,
    });
  }

  // Fall back: equipment table pairing. When the LoRa cache hasn't been
  // populated (or got wiped) but the user has a real charger↔mower binding
  // in the equipment table, group them as one set so they show up paired
  // in the Home tab instead of as two lonely cards.
  for (const eq of equipmentRepo.listBoundSnForExistingUsers()) {
    if (!eq.mower_sn || !eq.charger_sn) continue;
    if (paired.has(eq.mower_sn) || paired.has(eq.charger_sn)) continue;
    paired.add(eq.mower_sn);
    paired.add(eq.charger_sn);
    sets.push({
      loraAddress: null,
      charger: { sn: eq.charger_sn, online: isDeviceOnline(eq.charger_sn) },
      mower: { sn: eq.mower_sn, online: isDeviceOnline(eq.mower_sn) },
    });
  }

  // Add unpaired devices
  for (const d of deviceRows) {
    if (paired.has(d.sn)) continue;
    if (!d.sn.startsWith('LFI')) continue;
    const isCharger = d.sn.startsWith('LFIC');
    sets.push({
      loraAddress: null,
      charger: isCharger ? { sn: d.sn, online: isDeviceOnline(d.sn) } : null,
      mower: !isCharger ? { sn: d.sn, online: isDeviceOnline(d.sn) } : null,
    });
  }

  res.json({ sets });
});

// POST /api/dashboard/pair-mower — pair an unpaired mower with an existing charger
dashboardRouter.post('/pair-mower', (req: Request, res: Response) => {
  const T = reqT(req);
  const { mowerSn, chargerSn } = req.body as { mowerSn?: string; chargerSn?: string };
  if (!mowerSn || !chargerSn) {
    res.status(400).json({ error: 'mowerSn and chargerSn required' });
    return;
  }

  // Get charger's LoRa address from cache
  const loraRow = equipmentRepo.getLoraCache(chargerSn);

  if (!loraRow) {
    res.status(404).json({ error: T`Laadstation niet gevonden in de LoRa-cache: richt eerst het laadstation in` });
    return;
  }

  // Check if mower already has its own equipment record
  const mowerEquip = equipmentRepo.findByMowerSn(mowerSn);

  // Check if charger has an equipment record
  const chargerEquip = equipmentRepo.findBySn(chargerSn);

  // If mower has its own record, delete it first (will be merged into charger's record)
  if (mowerEquip && (!chargerEquip || mowerEquip.equipment_id !== chargerEquip?.equipment_id)) {
    equipmentRepo.deleteById(mowerEquip.equipment_id);
    console.log(`[pair] Removed mower's standalone equipment record ${mowerEquip.equipment_id}`);
  }

  if (chargerEquip && chargerEquip.mower_sn === chargerSn) {
    // Charger is stored as mower_sn (charger-first flow) — update to add mower
    equipmentRepo.swapChargerFirstToPaired(chargerEquip.equipment_id, mowerSn);
    console.log(`[pair] Paired mower ${mowerSn} with charger ${chargerSn} (updated existing record)`);
  } else if (chargerEquip) {
    // Charger already has a record — set mower + charger SNs
    equipmentRepo.setMowerAndChargerSn(chargerEquip.equipment_id, mowerSn, chargerSn);
    console.log(`[pair] Paired mower ${mowerSn} with charger ${chargerSn} (into existing charger record)`);
  } else {
    // No equipment record for either — create one with both
    const equipmentId = `EQ_${Date.now()}`;
    equipmentRepo.create({
      equipment_id: equipmentId,
      mower_sn: mowerSn,
      charger_sn: chargerSn,
      charger_address: loraRow.charger_address,
      charger_channel: loraRow.charger_channel,
    });
    console.log(`[pair] Created equipment ${equipmentId}: mower=${mowerSn} charger=${chargerSn}`);
  }

  // Copy LoRa address to mower's lora_cache entry
  equipmentRepo.setLoraCache(mowerSn, String(loraRow.charger_address), String(loraRow.charger_channel));

  console.log(`[pair] Mower ${mowerSn} paired with charger ${chargerSn} (LoRa addr=${loraRow.charger_address} ch=${loraRow.charger_channel})`);
  res.json({ ok: true, loraAddress: loraRow.charger_address });
});

// POST /api/dashboard/lora/query-mower/:mowerSn — ask mower for its LoRa config via MQTT
dashboardRouter.post('/lora/query-mower/:mowerSn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { mowerSn } = req.params;
  if (rejectUnlessOpenNova(mowerSn, req, res, M`LoRa-instellingen van de maaier uitlezen`)) return;
  const { publishToExtended, onExtendedResponse, offExtendedResponse } = await import('../mqtt/mapSync.js');

  let resolved = false;
  const timeout = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      offExtendedResponse(mowerSn, handler);
      res.status(504).json({ error: T`De maaier antwoordde niet (time-out)` });
    }
  }, 10000);

  const handler = (data: Record<string, unknown>) => {
    if (resolved) return;
    if (data.get_lora_info_respond) {
      resolved = true;
      clearTimeout(timeout);
      offExtendedResponse(mowerSn, handler);
      const resp = data.get_lora_info_respond as { addr?: number; channel?: number };
      if (resp?.addr != null && resp?.channel != null) {
        equipmentRepo.setLoraCache(mowerSn, String(resp.addr), String(resp.channel));
        console.log(`[LORA] Mower ${mowerSn} reported addr=${resp.addr} ch=${resp.channel}`);
      }
      res.json(resp);
    }
  };

  onExtendedResponse(mowerSn, handler);
  publishToExtended(mowerSn, { get_lora_info: {} });
});

// POST /api/dashboard/lora/query-charger/:chargerSn — ask charger for its LoRa config via MQTT
dashboardRouter.post('/lora/query-charger/:chargerSn', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { chargerSn } = req.params;
  const { publishToDevice, onDeviceResponse, offDeviceResponse } = await import('../mqtt/mapSync.js');

  let resolved = false;
  const timeout = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      offDeviceResponse(chargerSn, handler);
      res.status(504).json({ error: T`Het laadstation antwoordde niet (time-out)` });
    }
  }, 10000);

  const handler = (data: Record<string, unknown>) => {
    if (resolved) return;
    // Charger reply: {"type":"get_lora_info_respond","message":{"result":0,"value":{addr,channel,hc,lc}}}
    if (data.type === 'get_lora_info_respond') {
      resolved = true;
      clearTimeout(timeout);
      offDeviceResponse(chargerSn, handler);
      res.json(data.message);
    }
  };

  onDeviceResponse(chargerSn, handler);
  publishToDevice(chargerSn, { get_lora_info: null });
});

// POST /api/dashboard/opennova/detect/:mowerSn — probe mower for OpenNova firmware
dashboardRouter.post('/opennova/detect/:mowerSn', async (req: Request, res: Response) => {
  const { mowerSn } = req.params;
  const { publishToExtended, onExtendedResponse, offExtendedResponse } = await import('../mqtt/mapSync.js');

  let resolved = false;
  const timeout = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      offExtendedResponse(mowerSn, handler);
      // No response = stock firmware (silently ignored)
      res.json({ isOpenNova: false });
    }
  }, 5000);

  const handler = (data: Record<string, unknown>) => {
    if (resolved) return;
    if (data.is_opennova_respond) {
      resolved = true;
      clearTimeout(timeout);
      offExtendedResponse(mowerSn, handler);
      equipmentRepo.setOpenNova(mowerSn);
      res.json({ isOpenNova: true, version: (data.is_opennova_respond as { version?: string })?.version });
    }
  };

  onExtendedResponse(mowerSn, handler);
  publishToExtended(mowerSn, { is_opennova: {} });
});

// POST /api/dashboard/lora/set-mower/:mowerSn — set mower LoRa config via MQTT
dashboardRouter.post('/lora/set-mower/:mowerSn', async (req: Request, res: Response) => {
  const { mowerSn } = req.params;
  const { addr, channel, hc, lc } = req.body as { addr: number; channel: number; hc?: number; lc?: number };
  if (rejectUnlessOpenNova(mowerSn, req, res, M`LoRa-instellingen van de maaier zetten`)) return;

  if (addr == null || channel == null) {
    res.status(400).json({ error: 'addr and channel required' });
    return;
  }

  const { publishToExtended } = await import('../mqtt/mapSync.js');
  publishToExtended(mowerSn, { set_lora_info: { addr, channel, hc: hc ?? 20, lc: lc ?? 14 } });

  // Update local LoRa cache
  equipmentRepo.setLoraCache(mowerSn, String(addr), String(channel));

  console.log(`[lora] Set mower ${mowerSn} LoRa: addr=${addr} channel=${channel}`);
  res.json({ ok: true, addr, channel });
});

// GET /api/dashboard/lora/for-charger/:chargerSn — get LoRa params for a specific charger
dashboardRouter.get('/lora/for-charger/:chargerSn', (req: Request, res: Response) => {
  const T = reqT(req);
  const { chargerSn } = req.params;
  const row = equipmentRepo.getLoraCache(chargerSn);

  if (row) {
    res.json({ address: row.charger_address, channel: row.charger_channel, hc: 20, lc: 14 });
  } else {
    res.status(404).json({ error: T`Laadstation niet gevonden in de LoRa-cache` });
  }
});

// POST /api/dashboard/lora/register — register LoRa params after charger provisioning
dashboardRouter.post('/lora/register', (req: Request, res: Response) => {
  const { sn, address, channel } = req.body as { sn?: string; address?: number; channel?: number };
  if (!sn || address == null) {
    res.status(400).json({ error: 'sn and address required' });
    return;
  }
  equipmentRepo.setLoraCache(sn, String(address), String(channel ?? 16));
  console.log(`[LoRa] Registered ${sn}: addr=${address} ch=${channel ?? 16}`);
  res.json({ ok: true });
});

// ── PIN Code Management ─────────────────────────────────────────

// POST /api/dashboard/pin/:sn/query — vraag huidige PIN op (cfg_value=0)
dashboardRouter.post('/pin/:sn/query', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  publishToDevice(sn, { dev_pin_info: { cfg_value: 0, code: '0000' } });
  console.log(`[PIN] Query PIN voor ${sn}`);
  res.json({ ok: true, action: 'query', cfg_value: 0 });
});

// POST /api/dashboard/pin/:sn/set — stel nieuwe PIN in (cfg_value=1)
dashboardRouter.post('/pin/:sn/set', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { code } = req.body as { code?: string };
  if (!code || code.length !== 4 || !/^\d{4}$/.test(code)) {
    res.status(400).json({ error: T`PIN moet 4 cijfers zijn` });
    return;
  }
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  publishToDevice(sn, { dev_pin_info: { cfg_value: 1, code } });
  console.log(`[PIN] Set PIN voor ${sn}: ${code}`);
  res.json({ ok: true, action: 'set', cfg_value: 1 });
});

// POST /api/dashboard/pin/:sn/verify — verifieer PIN en unlock maaier (cfg_value=2)
// Vereist gepatchte STM32 firmware (v3.6.7+) met type=2 + type=3 support.
// Stuurt PIN naar chassis MCU; als correct → scherm gaat naar home (unlock).
// extended_commands.py stuurt automatisch type=3 clear_error commands na succesvolle verify
// om te voorkomen dat tilt/lift detectie het error scherm opnieuw toont.
dashboardRouter.post('/pin/:sn/verify', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { code } = req.body as { code?: string };
  if (rejectUnlessOpenNova(sn, req, res, M`PIN verifiëren`)) return;
  if (!code || code.length !== 4 || !/^\d{4}$/.test(code)) {
    res.status(400).json({ error: T`PIN moet 4 cijfers zijn` });
    return;
  }
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  // NIET via MQTT dev_pin_info! mqtt_node's C++ ChassisPinCodeSet action client
  // vindt de action server NOOIT (21s timeout) en rapporteert dan error_status=151.
  // Dit VEROORZAAKT de PIN lock error die alle commando's blokkeert.
  // ALLEEN via extended_commands.py serial_pin_verify: CMD 0x23 type=2 over
  // /dev/ttyACM0 naar de STM32. We wachten op verify_pin_respond, zodat een
  // motorprint die niet antwoordt (stock MCU v3.6.0) niet als ontgrendeld telt.
  console.log(`[PIN] Verify PIN voor ${sn}: ${code} (via extended_commands.py serial)`);
  const outcome = await verifyPinOnMower(sn, code);
  if (!outcome.ok) {
    const reason = outcome.reason ?? 'unexpected_answer';
    console.log(`[PIN] Verify PIN voor ${sn} mislukt: ${reason}`);
    res.status(reason === 'no_reply' ? 504 : 409).json({
      ok: false, action: 'verify', cfg_value: 2, reason, error: pinVerifyMessage(reason, T), hint: outcome.hint,
    });
    return;
  }

  // Activeer cooldown: gedurende 60s worden inkomende error_status updates
  // die PIN-gerelateerd zijn genegeerd (voorkomt dat LoRa/report de error terugzet)
  markPinVerified(sn);

  // Error fields clearen in sensor cache — de maaier bevestigde de verify
  // via extended_commands.py, mqtt_node stuurt zelf geen response.
  // Zonder dit blijft de dashboard PIN overlay staan totdat de charger
  // een nieuwe up_status_info stuurt (kan minuten duren via LoRa).
  const snCache = deviceCache.get(sn);
  if (snCache) {
    const errorFields = ['error_status', 'error_msg', 'error_code'];
    const cleared = new Map<string, string>();
    for (const f of errorFields) {
      if (snCache.has(f)) {
        snCache.set(f, '0');
        cleared.set(f, translateValue(f, '0'));
      }
    }
    if (cleared.size > 0) {
      forwardToDashboard(sn, cleared);
      console.log(`[PIN] Cleared error fields in cache for ${sn}`);
    }
  }

  res.json({ ok: true, action: 'verify', cfg_value: 2 });
});

// POST /api/dashboard/pin/:sn/raw — stuur raw cfg_value (voor testing)
dashboardRouter.post('/pin/:sn/raw', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  const { cfg_value, code } = req.body as { cfg_value?: number; code?: string };
  if (cfg_value === undefined || typeof cfg_value !== 'number') {
    res.status(400).json({ error: T`cfg_value (number) is vereist` });
    return;
  }
  if (!code || code.length !== 4 || !/^\d{4}$/.test(code)) {
    res.status(400).json({ error: T`PIN moet 4 cijfers zijn` });
    return;
  }
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ error: T`Apparaat is offline` });
    return;
  }
  publishToDevice(sn, { dev_pin_info: { cfg_value, code } });
  console.log(`[PIN] Raw PIN command voor ${sn}: cfg_value=${cfg_value}, code=${code}`);
  res.json({ ok: true, action: 'raw', cfg_value });
});

// POST /api/dashboard/error/:sn/clear — clear the mower's current error, the
// way the firmware allows it (see mqtt/errorKind.ts for the evidence):
// - task errors (<= 150): the firmware resets them itself at the next start,
//   resume or return to the dock, and has no command that only clears. So the
//   error is marked cleared here, both clients hide it and stop blocking, and
//   the next action resets it on the mower.
// - errors above 150 without a PIN: only a restart of the mower software
//   resets them (initData). On OpenNova firmware that is the soft restart.
// - PIN errors: the PIN flow, not this route.
// Nothing is faked: the mower's own error_status is never overwritten here.
dashboardRouter.post('/error/:sn/clear', (req: Request, res: Response) => {
  const T = reqT(req);
  const { sn } = req.params;
  if (!isDeviceOnline(sn)) {
    res.status(404).json({ ok: false, error: T`Apparaat is offline` });
    return;
  }
  const cache = deviceCache.get(sn);
  const code = errorCodeOf(cache?.get('error_status'));
  const kind = errorKind(code);

  if (kind === 'none') { res.json({ ok: true, action: 'none', code }); return; }
  if (kind === 'pin') {
    res.status(409).json({ ok: false, reason: 'pin_required', code, error: T`Deze fout vraagt de pincode van de maaier` });
    return;
  }
  if (kind === 'restart') {
    if (!isOpenNovaMower(sn, cache)) {
      res.status(409).json({ ok: false, reason: 'needs_restart', code,
        error: T`Deze fout verdwijnt pas na een herstart van de maaier; op stock firmware kan dat niet op afstand` });
      return;
    }
    const blocked = softRestartBlockedReason(sn, T);
    if (blocked) { res.status(409).json({ ok: false, reason: 'busy', code, error: blocked }); return; }
    sendSoftRestart(sn);
    console.log(`[ErrorClear] ${sn}: error ${code} needs a restart, soft_restart dispatched`);
    res.json({ ok: true, action: 'restarting', code });
    return;
  }

  // task error
  if (!cache) { res.json({ ok: true, action: 'none', code }); return; }
  cache.set(ERROR_ACK_KEY, String(code));
  forwardToDashboard(sn, new Map([[ERROR_ACK_KEY, String(code)]]));
  console.log(`[ErrorClear] ${sn}: error ${code} cleared by the user (the mower resets it at its next action)`);
  res.json({ ok: true, action: 'cleared', code });
});

// ── Camera proxy ──────────────────────────────────────────────────────────────

import http from 'http';
import { SERVER_VERSION } from '../services/serverVersion.js';

// GET /api/dashboard/camera/:sn/info — retourneert directe maaier camera URLs
// App gebruikt dit om direct met de maaier te verbinden (geen proxy/Cloudflare).
// Trigger mDNS discovery bij eerste call zodat een onbekende mower zichzelf
// kan vinden zonder dat de gebruiker handmatig een IP moet invoeren.
dashboardRouter.get('/camera/:sn/info', async (req: Request, res: Response) => {
  const T = reqT(req);
  const sn = req.params.sn;
  const port = parseInt(req.query.port as string) || 8000;
  const queryIp = req.query.ip as string | undefined;
  const ip = queryIp ?? (await resolveMowerIp(sn, { awaitDiscovery: true }));
  if (!ip) {
    res.status(404).json({ error: T`Maaier IP onbekend` });
    return;
  }
  res.json({
    ip,
    port,
    streamUrl: `http://${ip}:${port}/stream`,
    snapshotUrl: `http://${ip}:${port}/snapshot`,
  });
});

// GET /api/dashboard/camera/:sn/stream — proxy MJPEG stream van de maaier
dashboardRouter.get('/camera/:sn/stream', async (req: Request, res: Response) => {
  const T = reqT(req);
  let ip = req.query.ip as string | undefined;
  const port = parseInt(req.query.port as string) || 8000;

  if (!ip) {
    ip = (await resolveMowerIp(req.params.sn, { awaitDiscovery: true })) ?? undefined;
    if (!ip) {
      res.status(404).json({ error: T`Maaier IP onbekend` });
      return;
    }
  }
  // `http.get` throws synchronously on a malformed host (e.g. a space), which
  // used to take the whole process down.
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(ip)) {
    res.status(400).json({ error: T`Ongeldig IP-adres` });
    return;
  }

  // Disable Express timeout — MJPEG stream is infinite
  req.setTimeout(0);
  res.setTimeout(0);

  const topic = req.query.topic as string || 'front';
  const proxyReq = http.get(`http://${ip}:${port}/stream?topic=${encodeURIComponent(topic)}`, (proxyRes) => {
    // Forward headers — NO Connection:close (MJPEG needs keep-alive)
    res.writeHead(proxyRes.statusCode ?? 200, {
      'Content-Type': proxyRes.headers['content-type'] ?? 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    });
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    console.log(`[CAMERA] Proxy error voor ${ip}:${port}: ${err.message}`);
    if (!res.headersSent) {
      res.status(502).json({ error: T`Camera niet bereikbaar`, details: err.message });
    }
  });

  req.on('close', () => {
    proxyReq.destroy();
  });
});

// GET /api/dashboard/camera/:sn/snapshot — single JPEG snapshot
dashboardRouter.get('/camera/:sn/snapshot', async (req: Request, res: Response) => {
  const T = reqT(req);
  let ip = req.query.ip as string | undefined;
  const port = parseInt(req.query.port as string) || 8000;

  if (!ip) {
    ip = (await resolveMowerIp(req.params.sn, { awaitDiscovery: true })) ?? undefined;
    if (!ip) {
      res.status(404).json({ error: T`Maaier IP onbekend` });
      return;
    }
  }
  // `http.get` throws synchronously on a malformed host (e.g. a space), which
  // used to take the whole process down.
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(ip)) {
    res.status(400).json({ error: T`Ongeldig IP-adres` });
    return;
  }

  const topic = req.query.topic as string || 'front';
  const upstream = http.get(`http://${ip}:${port}/snapshot?topic=${encodeURIComponent(topic)}`, (proxyRes) => {
    const ctype = proxyRes.headers['content-type'] ?? '';
    // The mower activates cameras on-demand; during cold-start / topic-not-ready
    // it can answer 200 with an HTML error page. Passing that through as
    // image/jpeg gave the browser a broken blob it set as <img> and never
    // recovered from (black tile + broken icon). Only forward a real image;
    // anything else → 502 so the client's retry / "unavailable" path engages
    // and self-heals once the camera is warm.
    const isImage = proxyRes.statusCode === 200 && /^image\//i.test(ctype);
    if (!isImage) {
      proxyRes.resume(); // drain
      if (!res.headersSent) {
        res.status(502).json({ error: T`Camera niet gereed`, upstreamStatus: proxyRes.statusCode ?? 0, upstreamType: ctype });
      }
      return;
    }
    const chunks: Buffer[] = [];
    proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
    proxyRes.on('end', () => {
      const body = Buffer.concat(chunks);
      // Guard against a 200 with an empty/garbage body (also breaks <img>).
      if (body.length < 100 && !res.headersSent) {
        res.status(502).json({ error: T`Camera gaf een leeg frame` });
        return;
      }
      res.writeHead(200, {
        'Content-Type': ctype || 'image/jpeg',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      res.end(body);
    });
  });
  upstream.setTimeout(8000, () => {
    upstream.destroy(new Error('camera timeout'));
  });
  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.status(502).json({ error: T`Camera niet bereikbaar`, details: err.message });
    }
  });
});

// ── MQTT diagnostiek ─────────────────────────────────────────────────────────

// GET /api/dashboard/mqtt-diag — broker state: connected clients, subscriptions, online devices
dashboardRouter.get('/mqtt-diag', (_req: Request, res: Response) => {
  const diag = getBrokerDiagnostics();
  res.json(diag);
});

// GET /api/dashboard/mqtt-logs — recente MQTT log entries (incl. forward tracking)
dashboardRouter.get('/mqtt-logs', (req: Request, res: Response) => {
  const typeFilter = req.query.type as string | undefined;
  let logs = getRecentLogs();
  if (typeFilter) logs = logs.filter(l => l.type === typeFilter);
  // Laatste 50 entries, meest recent eerst
  res.json(logs.slice(-50).reverse());
});

// POST /api/dashboard/mqtt-inject/:sn — publiceer een bericht op Dart/Receive_mqtt/<SN>
// Simuleert een device-response (bijv. ota_version_info_respond) om app te testen
dashboardRouter.post('/mqtt-inject/:sn', (req: Request, res: Response) => {
  const { sn } = req.params;
  const { message } = req.body as { message?: Record<string, unknown> };
  if (!message) { res.status(400).json({ error: 'message required' }); return; }

  const topic = `Dart/Receive_mqtt/${sn}`;
  publishEncryptedOnTopic(topic, sn, message);
  res.json({ ok: true, topic, payload: JSON.stringify(message) });
});

// ── Setup / DNS info ──────────────────────────────────────────────────────────

// GET /api/dashboard/setup/info — server info voor setup wizard
// CORS headers nodig: DNS test fetcht via app.lfibot.com (andere origin dan dashboard IP)
dashboardRouter.get('/setup/info', (_req: Request, res: Response) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json({
    targetIp: process.env.TARGET_IP ?? null,
    dnsEnabled: process.env.DISABLE_DNS !== 'true',
    port: parseInt(process.env.PORT ?? '80', 10),
    mqttPort: 1883,
  });
});

// GET /api/dashboard/setup/ca-cert — download het lokale CA certificaat (voor Novabot app)
dashboardRouter.get('/setup/ca-cert', (req: Request, res: Response) => {
  const T = reqT(req);
  const certPath = '/data/certs/server.crt';
  if (!existsSync(certPath)) {
    res.status(404).json({ error: T`Certificaat nog niet gegenereerd: herstart de container` });
    return;
  }
  res.setHeader('Content-Type', 'application/x-x509-ca-cert');
  res.setHeader('Content-Disposition', 'attachment; filename="opennova-ca.crt"');
  createReadStream(certPath).pipe(res);
});

// GET /api/dashboard/admin/accounts — return existing accounts + their devices (bootstrap wizard)
dashboardRouter.get('/admin/accounts', (_req: Request, res: Response) => {
  const users = userRepo.listBasic();

  if (users.length === 0) {
    res.json({ hasAccount: false });
    return;
  }

  const user = users[0];
  const equipment = equipmentRepo.findByUserId(user.app_user_id);

  const devices: { type: string; sn: string; version?: string }[] = [];
  const seen = new Set<string>();
  for (const eq of equipment) {
    if (eq.charger_sn?.startsWith('LFIC') && !seen.has(eq.charger_sn)) {
      seen.add(eq.charger_sn);
      devices.push({ type: 'charger', sn: eq.charger_sn, version: eq.charger_version ?? undefined });
    }
    if (eq.mower_sn?.startsWith('LFIN') && !seen.has(eq.mower_sn)) {
      seen.add(eq.mower_sn);
      devices.push({ type: 'mower', sn: eq.mower_sn, version: eq.mower_version ?? undefined });
    }
  }

  res.json({ hasAccount: true, email: user.email, username: user.username, devices });
});

// GET /api/dashboard/setup/status — check of er al een gebruiker aangemaakt is
// CORS nodig: cert-check doet een cross-origin fetch (http → https, andere scheme = andere origin)
dashboardRouter.get('/setup/status', (_req: Request, res: Response) => {
  res.set('Access-Control-Allow-Origin', '*');
  const count = userRepo.count();
  res.json({ hasUsers: count > 0 });
});

// POST /api/dashboard/setup/create-user — maak de eerste gebruiker aan (alleen als DB leeg is)
dashboardRouter.post('/setup/create-user', (req: Request, res: Response) => {
  const { email, password, username } = req.body as { email?: unknown; password?: unknown; username?: unknown };
  // The first user is the admin (GH #164): before, it was not, and nobody
  // could manage users.
  const result = createFirstAdmin(reqT(req), email, password, typeof username === 'string' ? username : '');
  if (!result.ok) { res.status(result.status).json({ ok: false, error: result.error }); return; }
  res.json({ ok: true });
});

// ── POST /api/dashboard/admin/import — import apparaten vanuit LFI cloud ──────
// Geen JWT auth: alleen bedoeld voor lokaal netwerk (bootstrap wizard).
// Maakt een lokale gebruiker aan en registreert de maaier + laadstation in de DB.
dashboardRouter.post('/admin/import', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { email, password, deviceName, charger, mower } = req.body as {
    email?: string;
    password?: string;
    deviceName?: string;
    charger?: { sn: string; address?: number; channel?: number; mac?: string };
    mower?: { sn: string; mac?: string; version?: string };
  };

  if (!email || !password || !charger?.sn) {
    res.status(400).json({ ok: false, error: T`email, password en charger.sn zijn verplicht` });
    return;
  }

  const bcrypt = await import('bcrypt');

  // 1. Maak of update gebruiker
  const normalizedEmail = email.trim().toLowerCase();
  const existingUser = userRepo.findByEmail(normalizedEmail);

  let appUserId: string;
  let userId: number;

  if (existingUser) {
    // Update wachtwoord als de gebruiker al bestaat
    const hash = await bcrypt.hash(password, 10);
    userRepo.updatePassword(existingUser.app_user_id, hash);
    appUserId = existingUser.app_user_id;
    userId = existingUser.id;
    console.log(`[admin/import] Bestaande gebruiker bijgewerkt: ${normalizedEmail}`);
  } else {
    const hash = await bcrypt.hash(password, 10);
    appUserId = uuidv4();
    userRepo.create(appUserId, normalizedEmail, hash, deviceName ?? '');
    userId = (userRepo.findById(appUserId) as { id: number }).id;
    console.log(`[admin/import] Nieuwe gebruiker aangemaakt: ${normalizedEmail}`);
  }

  // 2. Seed equipment_lora_cache voor het laadstation
  if (charger.address != null && charger.channel != null) {
    equipmentRepo.setLoraCache(charger.sn, String(charger.address), String(charger.channel));
  }

  // 3. Maak charger equipment record aan (of update bestaande)
  const existingCharger = equipmentRepo.findByMowerSn(charger.sn);

  if (existingCharger) {
    equipmentRepo.updateDashboardImportCharger(
      existingCharger.equipment_id,
      appUserId,
      charger.address != null ? String(charger.address) : null,
      charger.channel != null ? String(charger.channel) : null,
      charger.mac ?? null,
      deviceName ?? null,
    );
    console.log(`[admin/import] Charger ${charger.sn} bijgewerkt`);
  } else {
    const equipmentId = uuidv4();
    equipmentRepo.create({
      equipment_id: equipmentId,
      user_id: appUserId,
      mower_sn: charger.sn,
      charger_sn: null,
      equipment_type_h: charger.sn.slice(0, 5),
      nick_name: deviceName ?? null,
      charger_address: charger.address != null ? String(charger.address) : null,
      charger_channel: charger.channel != null ? String(charger.channel) : null,
      mac_address: charger.mac ?? null,
    });
    console.log(`[admin/import] Charger ${charger.sn} aangemaakt`);
  }

  // 4. Maak mower equipment record aan (als mower SN beschikbaar)
  if (mower?.sn) {
    const existingMower = equipmentRepo.findByMowerSn(mower.sn);

    if (existingMower) {
      equipmentRepo.updateDashboardImportMower(
        existingMower.equipment_id,
        appUserId,
        charger.sn,
        mower.mac ?? null,
        mower.version ?? null,
        deviceName ?? null,
      );
      console.log(`[admin/import] Maaier ${mower.sn} bijgewerkt`);
    } else {
      const equipmentId = uuidv4();
      equipmentRepo.create({
        equipment_id: equipmentId,
        user_id: appUserId,
        mower_sn: mower.sn,
        charger_sn: charger.sn,
        equipment_type_h: mower.sn.slice(0, 5),
        nick_name: deviceName ?? null,
        mac_address: mower.mac ?? null,
        mower_version: mower.version ?? null,
      });
      console.log(`[admin/import] Maaier ${mower.sn} aangemaakt`);
    }
  }

  // 5. Best-effort: pull historic mowing records from the LFI cloud
  // so the OpenNova app's Records tab is populated immediately. Wraps
  // its own try block — any failure here is non-fatal.
  let workRecordsImported = 0;
  if (mower?.sn) {
    try {
      const { encryptCloudPassword, callLfiCloud } = await import('../services/lfiCloud.js');
      const { importCloudWorkRecords } = await import('../services/cloudWorkRecordsImport.js');
      const encryptedPw = encryptCloudPassword(password);
      const loginResp = await callLfiCloud('POST', '/api/nova-user/appUser/login', {
        email, password: encryptedPw, imei: 'imei',
      });
      const loginVal = (loginResp as Record<string, unknown>).value as Record<string, unknown> | undefined;
      const cloudToken = loginVal?.accessToken as string | undefined;
      const cloudAppUserId = loginVal?.appUserId as number | string | undefined;
      if (cloudToken && cloudAppUserId != null) {
        const equip = equipmentRepo.findByMowerSn(mower.sn);
        const equipmentId = equip?.equipment_id ?? mower.sn;
        const result = await importCloudWorkRecords(
          cloudToken, cloudAppUserId, appUserId, equipmentId,
        );
        workRecordsImported = result.inserted;
      }
    } catch (recErr) {
      console.warn('[admin/import] Work-records import failed (non-fatal):', recErr);
    }
  }

  res.json({
    ok: true,
    userId,
    email: normalizedEmail,
    chargerSn: charger.sn,
    mowerSn: mower?.sn ?? null,
    workRecordsImported,
  });
});

// ── POST /api/dashboard/admin/cloud-resync — settings re-import ─────────────
//
// Differs from /admin/import: never recreates devices, always merges
// maps (existing local edits preserved), dedups work records on
// recordId. Used from the OpenNova app's Settings → Cloud sync flow
// when the user wants to backfill new history without nuking local
// state.
//
// Body: { email, password, mowerSn? }   (mowerSn defaults to the first
//   mower bound to the matching local user)
dashboardRouter.post('/admin/cloud-resync', async (req: Request, res: Response) => {
  const T = reqT(req);
  const { email, password, mowerSn } = req.body as {
    email?: string;
    password?: string;
    mowerSn?: string;
  };
  if (!email || !password) {
    res.status(400).json({ ok: false, error: 'email + password required' });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const localUser = userRepo.findByEmail(normalizedEmail);
  if (!localUser) {
    res.status(404).json({ ok: false, error: T`Geen lokale gebruiker met dat e-mailadres: voer eerst /admin/import uit.` });
    return;
  }

  // Pick a mower SN: explicit param wins, otherwise first owned mower.
  const owned = equipmentRepo.findByUserId(localUser.app_user_id);
  const mowerSnResolved = mowerSn
    ?? owned.find(e => e.mower_sn?.startsWith('LFIN'))?.mower_sn
    ?? owned[0]?.mower_sn
    ?? null;
  if (!mowerSnResolved) {
    res.status(400).json({ ok: false, error: T`Geen maaier gekoppeld aan dit account.` });
    return;
  }

  let workRecordsImported = 0;
  let duplicates = 0;
  try {
    const { encryptCloudPassword, callLfiCloud } = await import('../services/lfiCloud.js');
    const { importCloudWorkRecords } = await import('../services/cloudWorkRecordsImport.js');
    const encryptedPw = encryptCloudPassword(password);
    const loginResp = await callLfiCloud('POST', '/api/nova-user/appUser/login', {
      email, password: encryptedPw, imei: 'imei',
    });
    const loginVal = (loginResp as Record<string, unknown>).value as Record<string, unknown> | undefined;
    const cloudToken = loginVal?.accessToken as string | undefined;
    const cloudAppUserId = loginVal?.appUserId as number | string | undefined;
    if (!cloudToken || cloudAppUserId == null) {
      res.status(401).json({ ok: false, error: T`Inloggen bij de cloud mislukt.` });
      return;
    }
    const equip = equipmentRepo.findByMowerSn(mowerSnResolved);
    const equipmentId = equip?.equipment_id ?? mowerSnResolved;
    const result = await importCloudWorkRecords(
      cloudToken, cloudAppUserId, localUser.app_user_id, equipmentId,
    );
    workRecordsImported = result.inserted;
    duplicates = result.duplicates;
  } catch (err) {
    console.error('[admin/cloud-resync] failed:', err);
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : T`Cloud-resync mislukt`,
    });
    return;
  }

  res.json({ ok: true, mowerSn: mowerSnResolved, workRecordsImported, duplicates });
});

// ── Remote Debug — log relay ────────────────────────────────────

// SENDER: user's server stuurt logs naar een remote relay URL
let _relayUrl: string | null = null;
let _relayBatch: unknown[] = [];
let _relayTimer: ReturnType<typeof setInterval> | null = null;

// Load persisted relay URL at startup
try {
  const dataDir = process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : '/data';
  const savedUrl = fs.readFileSync(path.join(dataDir, '.remote_debug_url'), 'utf8').trim();
  if (savedUrl) {
    _relayUrl = savedUrl;
    onLogEntry((entry) => { _relayBatch.push(entry); });
    _relayTimer = setInterval(async () => {
      if (!_relayUrl || _relayBatch.length === 0) return;
      const batch = _relayBatch.splice(0);
      // Attach all known mower SNs to the batch
      const mowerSns = [...new Set(batch.map((e: any) => e.sn).filter(Boolean))];
      try {
        await fetch(_relayUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logs: batch, sns: mowerSns, ts: Date.now() }),
          signal: AbortSignal.timeout(5000),
        });
      } catch { /* relay unavailable, drop batch */ }
    }, 2000);
    console.log(`[REMOTE-DEBUG] Relay auto-started → ${savedUrl}`);
  }
} catch { /* no saved URL */ }

dashboardRouter.post('/remote-debug/start', (req: Request, res: Response) => {
  const { relayUrl } = req.body as { relayUrl?: string };
  if (!relayUrl) { res.json({ ok: false, error: 'relayUrl required' }); return; }

  _relayUrl = relayUrl;
  _relayBatch = [];

  // Persist URL so it survives restarts
  try {
    const dataDir = process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : '/data';
    fs.writeFileSync(path.join(dataDir, '.remote_debug_url'), relayUrl);
  } catch { /* ignore */ }

  // Register log listener
  onLogEntry((entry) => {
    _relayBatch.push(entry);
  });

  // Flush batch every 2 seconds
  if (_relayTimer) clearInterval(_relayTimer);
  _relayTimer = setInterval(async () => {
    if (!_relayUrl || _relayBatch.length === 0) return;
    const batch = _relayBatch.splice(0);
    const mowerSns = [...new Set(batch.map((e: any) => e.sn).filter(Boolean))];
    try {
      await fetch(_relayUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: batch, sns: mowerSns, ts: Date.now() }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* relay unavailable, drop batch */ }
  }, 2000);

  console.log(`[REMOTE-DEBUG] Relay started → ${relayUrl}`);
  res.json({ ok: true });
});

dashboardRouter.post('/remote-debug/stop', (_req: Request, res: Response) => {
  _relayUrl = null;
  onLogEntry(null);
  if (_relayTimer) { clearInterval(_relayTimer); _relayTimer = null; }
  _relayBatch = [];
  // Remove persisted URL
  try {
    const dataDir = process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : '/data';
    fs.unlinkSync(path.join(dataDir, '.remote_debug_url'));
  } catch { /* ignore */ }
  console.log('[REMOTE-DEBUG] Relay stopped');
  res.json({ ok: true });
});

dashboardRouter.get('/remote-debug/status', (_req: Request, res: Response) => {
  res.json({ active: !!_relayUrl, url: _relayUrl });
});

// RECEIVER: ontvangt logs van remote instances, georganiseerd per SN
const _remoteLogsBySn = new Map<string, unknown[]>();
const MAX_REMOTE_LOGS = 2000;

/** Derive a serial number from a log entry's clientId / topic when the
 * sender forgot to populate `.sn`. Stock MQTT clientIds carry the SN
 * (LFINxxxxxxxxxxxx_xxxx) and the broker topics include it
 * (Dart/Send_mqtt/<SN>). Without this fallback an entry with `sn:null`
 * gets bucketed under "unknown" and the UI hides it. */
function _deriveSnFromEntry(entry: any): string | null {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.sn && typeof entry.sn === 'string') return entry.sn;
  const m1 = typeof entry.clientId === 'string' && entry.clientId.match(/LFI[CN]\d\d{4}\d{5}/);
  if (m1) return m1[0];
  const m2 = typeof entry.topic === 'string' && entry.topic.match(/LFI[CN]\d\d{4}\d{5}/);
  if (m2) return m2[0];
  return null;
}

/** Resolve a raw SN (mower or charger) to the bound MOWER SN. Charger
 * entries get rerouted under their bound mower so the operator sees a
 * single device per physical setup instead of separate mower + charger
 * tiles. Falls back to the raw SN when no mapping is known. Mower SNs
 * are returned unchanged. */
function _resolveToMowerSn(raw: string | null): string | null {
  if (!raw) return raw;
  if (raw.startsWith('LFIN')) return raw;
  if (raw.startsWith('LFIC')) {
    try {
      const eq = equipmentRepo.findByChargerSn(raw);
      if (eq?.mower_sn) return eq.mower_sn;
    } catch { /* DB lookup failed — fall through to raw */ }
  }
  return raw;
}

dashboardRouter.post('/remote-debug/receive', (req: Request, res: Response) => {
  const { logs, sns } = req.body as { logs?: unknown[]; sns?: string[] };
  if (!Array.isArray(logs)) { res.json({ ok: false }); return; }

  for (const entry of logs) {
    const rawSn = _deriveSnFromEntry(entry);
    const resolved = _resolveToMowerSn(rawSn);
    const key = resolved || (sns?.[0] ? _resolveToMowerSn(sns[0]) : null) || 'unknown';
    if (!_remoteLogsBySn.has(key)) _remoteLogsBySn.set(key, []);
    const buf = _remoteLogsBySn.get(key)!;
    buf.push(entry);
    if (buf.length > MAX_REMOTE_LOGS) buf.splice(0, buf.length - MAX_REMOTE_LOGS);
  }

  const total = [..._remoteLogsBySn.values()].reduce((n, b) => n + b.length, 0);
  res.json({ ok: true, devices: _remoteLogsBySn.size, buffered: total });
});

// GET /remote-debug/devices — list mower SNs with log counts.
//
// Only LFIN* buckets are surfaced. Charger logs (LFIC*) are rerouted
// to their bound mower during /receive so they merge into the mower's
// stream instead of showing up as a separate tile. "unknown" can be
// inspected via ?all=1 when the operator needs to debug entries the
// receiver couldn't tag with an SN.
dashboardRouter.get('/remote-debug/devices', (req: Request, res: Response) => {
  const all = req.query.all === '1';
  const devices = [..._remoteLogsBySn.entries()]
    .filter(([sn]) => all || sn.startsWith('LFIN'))
    .map(([sn, logs]) => ({
      sn,
      count: logs.length,
      lastTs: logs.length > 0 ? (logs[logs.length - 1] as any).ts : null,
    }))
    .sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0));
  res.json({ devices });
});

// GET /remote-debug/logs?sn=X&since=N|sinceTs=ms — logs for a specific SN
//
// Two cursor modes:
//   - since=N      : legacy index cursor (caller tracks count). Breaks once
//                    the server's per-SN ring buffer drops older entries —
//                    `slice(N)` then walks past array end and returns
//                    nothing forever after.
//   - sinceTs=ms   : preferred timestamp cursor; survives buffer drops and
//                    SN switches. New dashboard polling uses this.
dashboardRouter.get('/remote-debug/logs', (req: Request, res: Response) => {
  const sn = req.query.sn as string | undefined;
  const sinceTsRaw = req.query.sinceTs;
  const sinceTs = sinceTsRaw !== undefined ? parseInt(String(sinceTsRaw), 10) : null;
  const since = parseInt(req.query.since as string || '0', 10);

  const collect = (): unknown[] => {
    const all: unknown[] = [];
    if (sn) {
      for (const [key, buf] of _remoteLogsBySn.entries()) {
        if (key === sn || key.startsWith('LFIC') || key === 'unknown') {
          all.push(...buf);
        }
      }
    } else {
      for (const buf of _remoteLogsBySn.values()) all.push(...buf);
    }
    all.sort((a: unknown, b: unknown) => ((a as { ts?: number }).ts ?? 0) - ((b as { ts?: number }).ts ?? 0));
    return all;
  };

  const all = collect();
  if (sinceTs !== null && Number.isFinite(sinceTs)) {
    res.json({ logs: all.filter(e => ((e as { ts?: number }).ts ?? 0) > sinceTs) });
  } else {
    res.json({ logs: all.slice(since) });
  }
});

dashboardRouter.delete('/remote-debug/logs', (req: Request, res: Response) => {
  const sn = req.query.sn as string | undefined;
  if (sn) {
    _remoteLogsBySn.delete(sn);
  } else {
    _remoteLogsBySn.clear();
  }
  res.json({ ok: true });
});

// ── Autonoom karteren ────────────────────────────────────────────────────────
dashboardRouter.post('/auto-map/:sn/start', async (req: Request, res: Response) => {
  const { sn } = req.params;
  if (rejectUnlessOpenNova(sn, req, res, M`Autonoom karteren`)) return;
  const mode = req.body?.mode === 'record' ? 'record' : 'test';
  const radiusM = Number(req.body?.radiusM) || undefined;
  const result = await startAutoMap(sn, { mode, radiusM });
  if (!result.ok) return res.status(409).json({ error: result.error });
  res.json(result);
});

dashboardRouter.post('/auto-map/:sn/stop', (req: Request, res: Response) => {
  stopAutoMap(req.params.sn);
  res.json({ ok: true });
});

dashboardRouter.get('/auto-map/:sn/status', (req: Request, res: Response) => {
  res.json(getAutoMapStatus(req.params.sn, reqT(req)) ?? { phase: 'idle' });
});

dashboardRouter.post('/auto-map/:sn/accept', (req: Request, res: Response) => {
  res.json({ ok: acceptProposal(req.params.sn) });
});

dashboardRouter.post('/auto-map/:sn/reject', (req: Request, res: Response) => {
  res.json({ ok: rejectProposal(req.params.sn) });
});
