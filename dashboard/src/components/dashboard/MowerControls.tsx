import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Play, Pause, Square, ArrowUp, X, ChevronDown, MapPin,
  Map as MapIcon, Sparkles, RotateCw,
  Eye, Slice,
  Home, SkipForward, CloudRain, Gamepad2, Anchor, Move,
  AlertTriangle, type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MapData, GpsPoint, LocalPoint } from '../../types';
import {
  sendCommand, sendExtendedCommand, fetchMaps,
  getDemoMode, reapplyPara,
  fetchRainForecast, findIncomingRain, setRainIgnoreSession,
  getMowProgress, type MowProgressDto,
} from '../../api/client';
import { remainingPolygon, sweepCoordinate, sweepExtent, polygonArea } from '../../utils/remainingArea';
import { sourceMark } from '../../utils/mapSource';
import { localToGps } from '../../utils/coords';
import { mmToCutterhigh, workMapsToArea, needsMapNameStart, nextCmdNum } from '../../utils/mqtt';
import { readMowDefaults, configuredHeightMm } from '../../utils/mowDefaults';
import {
  deriveMowerActivity,
  deriveHasError,
  errorBlocksStart,
  isInterruptedCoverage as isInterruptedCoverageFn,
  isMowerBusy,
  type MowerActivity,
} from '../../utils/mowerActivity';
import { mapApplyView } from '../../utils/mapApply';
import { useToast } from '../common/Toast';
import { isOpenNovaFirmware } from '../../utils/firmwareCapability';
import { ReturnReasonModal } from './ReturnReasonModal';
import { useReturnReason, RETURN_REASON_META } from './returnReason';
import { isUnsupportedFirmwareError, startEdgeCuts } from '../../api/client';
import { PatternPicker } from '../patterns/PatternPicker';
import { loadPattern, transformToGps, type NormContour } from '../../utils/patternUtils.js';
import { offsetPolygon } from '../../utils/polygonOffset.js';
import type { PatternPlacement } from '../patterns/PatternOverlay';
import { ManualControlPanel } from './ManualControlPanel';
import { ReanchorWizard } from './ReanchorWizard';
import { PatrolButton } from './PatrolButton';
import { PatrolPanel } from './PatrolPanel';
import { PatrolReport } from './PatrolReport';
import type { PatrolReports } from '../../hooks/usePatrolReports';
import { usePatrolView } from '../../hooks/usePatrolView';
import type { PatrolMapView } from '../../utils/patrolPlan';
import { patrolStatus } from '../../utils/patrolStatus';
import { useExperimental } from '../../utils/experimental';
import { isLocalizationHealthy } from '../../utils/localization';

// Path direction: 0–180° in 15° steps (matches app StartMowSheet.tsx stepper).

interface PendingPolygon {
  mapId: string;
  mapName: string;
  mapArea: LocalPoint[];
}

interface Props {
  sn: string;
  online: boolean;
  sensors?: Record<string, string>;
  onPathDirectionChange?: (deg: number | null) => void;
  pendingPolygon?: PendingPolygon | null;
  onStarted?: () => void;
  onPatternPlacementChange?: (placement: PatternPlacement | null) => void;
  onPatternModeChange?: (active: boolean) => void;
  onOffsetPreviewChange?: (preview: Array<{ lat: number; lng: number }> | null) => void;
  patternCenter?: { lat: number; lng: number } | null;
  /** Ask the map to render a fresh coverage preview at the chosen direction for
   *  the selected work-area canonical(s) (all work maps when "All work areas"). */
  onPreview?: (covDirection: number, canonicals: string[], polygonArea?: Array<{ latitude: number; longitude: number }>) => void;
  /** True while the map is actually fetching the mower preview — keeps the
   *  Preview button disabled and spinning until the real path is back. */
  previewLoading?: boolean;
  /** The work area chosen in the Start sheet, while the sheet is open, so the
   *  map can light it up; null once the sheet closes or "all" is chosen. */
  onZoneHighlight?: (mapId: string | null) => void;
  /** What the mower reported during a night patrol that no sensor carries (usePatrolReports,
   *  kept in the shell so it is not lost while another tab is open). For the patrol panel. */
  patrolReports?: PatrolReports;
  /** What the map shows of the night patrol (the route with its checkpoints, and which driven track
   *  goes with it), or null for nothing. Pushed up like onZoneHighlight; null again when these controls go. */
  onPatrolView?: (view: PatrolMapView | null) => void;
}

export function MowerControls({
  sn, online, sensors, onPathDirectionChange, pendingPolygon, onStarted,
  onPatternPlacementChange, onPatternModeChange, onOffsetPreviewChange, patternCenter, onPreview,
  previewLoading, onZoneHighlight, patrolReports, onPatrolView,
}: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [mappingExpanded, setMappingExpanded] = useState(false);
  // The patrol panel under the bar (zones, headlight, nightly schedule, last patrol),
  // opened by the chevron beside the Patrol button, like the Mapping panel.
  const [patrolExpanded, setPatrolExpanded] = useState(false);
  const patrolActive = patrolStatus(sensors).active;
  // The night patrol is experimental: its button and panel only exist while the
  // Experimental features switch (Settings) is on, like the Terrain tab.
  const experimental = useExperimental();
  // Turning the switch off while the panel is open closes it, so turning it on
  // again does not bring a stale panel back (adjusted while rendering, as React documents).
  const [seenExperimental, setSeenExperimental] = useState(experimental);
  if (experimental !== seenExperimental) {
    setSeenExperimental(experimental);
    if (!experimental) setPatrolExpanded(false);
  }
  const [maps, setMaps] = useState<MapData[]>([]);
  // The patrol's data: the runs, the plan, the report dialog, and from those what
  // the map draws while the panel is open or a patrol is out.
  const patrol = usePatrolView({ sn, sensors, enabled: experimental, panelOpen: patrolExpanded, reports: patrolReports });
  const patrolView = patrol.view;
  useEffect(() => { onPatrolView?.(patrolView); }, [patrolView, onPatrolView]);
  // "Try it" on the patrol in What's new (DashboardShell) opens the panel.
  useEffect(() => {
    const open = () => { setPatrolExpanded(true); setExpanded(false); setMappingExpanded(false); };
    window.addEventListener('opennova:open-patrol', open);
    return () => window.removeEventListener('opennova:open-patrol', open);
  }, []);
  useEffect(() => () => onPatrolView?.(null), [onPatrolView]);
  const patrolZoneName = useCallback(
    (slot: string) => maps.find(m => m.canonicalName === slot)?.mapName || slot,
    [maps],
  );
  const [chargerGps, setChargerGps] = useState<GpsPoint | null>(null);
  const [cuttingHeight, setCuttingHeight] = useState(() => readMowDefaults().cuttingHeight);
  const [pathDirection, setPathDirection] = useState(() => readMowDefaults().pathDirection);
  const [mapId, setMapId] = useState('');
  const [mapName, setMapName] = useState('');
  useEffect(() => { onZoneHighlight?.(expanded && mapId ? mapId : null); }, [expanded, mapId, onZoneHighlight]);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  // The Start sheet's mowing direction must reflect the operator's CONFIGURED
  // setting (device para `path_direction`, e.g. 60 from the Settings tab), not the
  // localStorage default (0). Fetch the para once on open and hydrate the slider a
  // single time when it arrives; after that the operator can freely adjust it.
  useEffect(() => { if (online && sn) sendCommand(sn, { get_para_info: {} }).catch(() => {}); }, [sn, online]);

  // A mow start that fails on the mower used to be invisible here: the
  // orchestrator reported phase "error" with a reason, and all the operator saw
  // was a mower that drove a little and then stood still (live .244,
  // 2026-09-12). Surface the reason the moment it arrives.
  const lastMowPhase = useRef<string | null>(null);
  useEffect(() => {
    const phase = sensors?.mow_zone_phase ?? null;
    if (phase === lastMowPhase.current) return;
    lastMowPhase.current = phase;
    if (phase !== 'error') return;
    const reason = sensors?.mow_zone_error || 'unknown';
    toast(`✗ ${t('controls.startMowing')}: ${t(`controls.mowError.${reason}`, reason)}`, 'error');
  }, [sensors?.mow_zone_phase, sensors?.mow_zone_error, t, toast]);
  const dirHydrated = useRef(false);
  useEffect(() => {
    if (dirHydrated.current) return;
    const pd = Number(sensors?.path_direction);
    if (Number.isFinite(pd) && pd >= 0 && pd <= 180) {
      setPathDirection(pd);
      dirHydrated.current = true;
    }
  }, [sensors?.path_direction]);

  // Same story for cutting height: the Settings tab writes it to the MOWER, so
  // the localStorage default (4 cm) used to win here and the Start sheet showed
  // 4 cm while Settings showed 3 (GH #105). Hydrate once from the device para.
  const heightHydrated = useRef(false);
  useEffect(() => {
    if (heightHydrated.current || !sensors) return;
    const mm = configuredHeightMm(sensors);
    if (mm != null) {
      setCuttingHeight(mm);
      heightHydrated.current = true;
    }
  }, [sensors?.defaultCuttingHeight, sensors?.target_height]);

  // Work-map count drives the "no map" gate on the Start button (mirrors the
  // app's serverMapCount === 0). Fetched once per SN; the firmware's map_num
  // sensor lags after deletes so we trust the server list like the app does.
  const [workMapCount, setWorkMapCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    setWorkMapCount(null);
    fetchMaps(sn)
      .then(resp => {
        if (cancelled) return;
        setWorkMapCount(resp.maps.filter(x => x.mapType === 'work' && x.mapArea.length >= 3).length);
      })
      .catch(() => { if (!cancelled) setWorkMapCount(0); });
    return () => { cancelled = true; };
  }, [sn]);

  // Long-pause tracking (mirrors app: amber + confirm once paused > 15 min).
  const LONG_PAUSE_THRESHOLD_MS = 15 * 60 * 1000;
  const pauseStartRef = useRef<number | null>(null);
  const [pausedForMs, setPausedForMs] = useState(0);

  // Mode: 'map' (start_navigation) | 'pattern' (start_run+pattern poly) |
  // 'edge' (extended start_edge_cut). Mirrors app StartMowSheet's mode picker.
  const [edgeMode, setEdgeMode] = useState(false);
  // #148: the zones of an edge cut, cut one after another. map0 as before.
  const [edgeZones, setEdgeZones] = useState<string[]>(['map0']);

  // Rain-check before manual start/resume (mirrors app StartMowSheet). When the
  // forecast shows rain within ~3h we surface a confirm modal with an optional
  // "ignore rain this session" toggle. The promise-based gate lets handleStart/
  // handleResume await the user's choice inline.
  const [rainPrompt, setRainPrompt] = useState<{ mm: number; prob: number; atMs: number } | null>(null);
  const [rainIgnoreToggle, setRainIgnoreToggle] = useState(false);
  const rainResolveRef = useRef<((proceed: boolean) => void) | null>(null);

  // In-app confirm, same shape as the app's alerts. window.confirm was doing
  // this job for Stop and for the long-pause Resume: a browser system dialog
  // with an English string baked into the source, next to a styled and
  // translated modal for every other decision.
  const [confirmSpec, setConfirmSpec] = useState<{
    icon: LucideIcon; tone: 'danger' | 'warn'; title: string; body: string; confirmLabel: string;
  } | null>(null);
  const confirmResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const askConfirm = useCallback(
    (spec: { icon: LucideIcon; tone: 'danger' | 'warn'; title: string; body: string; confirmLabel: string }) =>
      new Promise<boolean>(resolve => {
        confirmResolveRef.current = resolve;
        setConfirmSpec(spec);
      }),
    [],
  );
  const settleConfirm = useCallback((ok: boolean) => {
    setConfirmSpec(null);
    confirmResolveRef.current?.(ok);
    confirmResolveRef.current = null;
  }, []);

  // Returns true if it is safe to proceed now (no rain, or user confirmed). A
  // forecast error never blocks mowing — fail open, like the app.
  const checkRainGate = useCallback(async (): Promise<boolean> => {
    try {
      const forecast = await fetchRainForecast(sn);
      const rain = findIncomingRain(forecast);
      if (!rain) return true;
      setRainIgnoreToggle(false);
      setRainPrompt(rain);
      return await new Promise<boolean>(resolve => { rainResolveRef.current = resolve; });
    } catch {
      return true;
    }
  }, [sn]);

  // User accepted the rain prompt. If the toggle was on, persist the per-session
  // ignore flag before resolving the gate (best-effort).
  const confirmRainStart = useCallback(async () => {
    setRainPrompt(null);
    if (rainIgnoreToggle && sn) {
      try { await setRainIgnoreSession(sn, true); } catch { /* best-effort */ }
    }
    rainResolveRef.current?.(true);
    rainResolveRef.current = null;
  }, [rainIgnoreToggle, sn]);

  const cancelRainStart = useCallback(() => {
    setRainPrompt(null);
    rainResolveRef.current?.(false);
    rainResolveRef.current = null;
  }, []);

  // Pattern mowing state
  const [patternMode, setPatternMode] = useState(false);
  const [patternId, setPatternId] = useState<number | null>(null);
  const [patternContours, setPatternContours] = useState<NormContour[]>([]);
  const [patternSize, setPatternSize] = useState(15);
  const [patternRotation, setPatternRotation] = useState(0);
  const [edgeOffset, setEdgeOffset] = useState(0);
  // Resume a lost task from a lane (#86): what the server remembers of the
  // last coverage task, and the slider position (percent across the sweep).
  const [mowProgress, setMowProgress] = useState<MowProgressDto | null>(null);
  const [resumeOn, setResumeOn] = useState(false);
  const [resumePercent, setResumePercent] = useState(0);

  const [showManualControl, setShowManualControl] = useState(false);
  // Anchor rect for the two dropdown sheets. They used to be absolute inside
  // the map's floating toolbar, but that container clips them (rounded
  // overflow-hidden map) and on phone widths the right-anchored sheet ran off
  // the LEFT edge of the screen. Portaling to <body> with fixed positioning
  // escapes the clipping; the rect (measured when a sheet opens) keeps the
  // desktop anchoring, clamped to the viewport for mobile.
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [sheetAnchor, setSheetAnchor] = useState<{ top: number; right: number } | null>(null);
  useLayoutEffect(() => {
    if (!expanded && !mappingExpanded && !patrolExpanded) { setSheetAnchor(null); return; }
    const r = toolbarRef.current?.getBoundingClientRect();
    if (!r) return;
    // Clamp BOTH edges: `right` ≥ 8 keeps the sheet on-screen at the right,
    // and capping it at vw - width - 8 keeps the LEFT edge on-screen too (on
    // phones the sheet is viewport-wide while the toolbar sits mid-map, so an
    // unclamped right-anchor pushes half the sheet off the left edge).
    // The patrol panel is wider (sm:w-80); `patrolActive` re-measures when the
    // Patrol button turns into the wider Stop patrol and moves the centred bar.
    const sheetW = window.innerWidth < 640 ? window.innerWidth - 16 : (patrolExpanded ? 320 : 288);
    setSheetAnchor({
      top: r.bottom + 4,
      right: Math.min(
        Math.max(8, window.innerWidth - r.right),
        Math.max(8, window.innerWidth - sheetW - 8),
      ),
    });
  }, [expanded, mappingExpanded, patrolExpanded, patrolActive]);
  // Manual-control floating window position (px, fixed). Draggable + persistent
  // so it never opens hidden behind the top bar.
  // Restore-clamp: bring the window FULLY into view — a position saved on a
  // wide desktop screen would otherwise restore it (mostly) off-screen on a
  // phone. Width is w-[300px] + border; the drag clamp below stays looser on
  // purpose so the user can still shove it partially aside while dragging.
  const clampMcPos = (p: { x: number; y: number }) => ({
    x: Math.min(Math.max(0, p.x), Math.max(0, window.innerWidth - 308)),
    y: Math.min(Math.max(0, p.y), Math.max(0, window.innerHeight - 380)),
  });
  const [mcPos, setMcPos] = useState<{ x: number; y: number }>(() => {
    try {
      const s = localStorage.getItem('novabot.manualPos');
      if (s) return clampMcPos(JSON.parse(s) as { x: number; y: number });
    } catch { /* ignore */ }
    const w = typeof window !== 'undefined' ? window.innerWidth : 1024;
    return { x: Math.max(8, Math.round(w / 2 - 150)), y: 84 };
  });
  const mcDragRef = useRef<{ ox: number; oy: number } | null>(null);
  useEffect(() => {
    try { localStorage.setItem('novabot.manualPos', JSON.stringify(mcPos)); } catch { /* ignore */ }
  }, [mcPos]);
  useEffect(() => {
    // Pointer events (not mouse events) so dragging also works on touch.
    const move = (e: PointerEvent) => {
      const d = mcDragRef.current;
      if (!d) return;
      const nx = Math.min(Math.max(0, e.clientX - d.ox), window.innerWidth - 80);
      const ny = Math.min(Math.max(0, e.clientY - d.oy), window.innerHeight - 40);
      setMcPos({ x: nx, y: ny });
    };
    const up = () => { mcDragRef.current = null; };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  // Multi-map mowing is NATIVE in the firmware: one start_navigation with a
  // decimal-bitmask `area` (map0=1, map1=10, map2=100; summed) mows every
  // selected zone in one task, no docking between zones. No client-side queue.
  // Proof: research/documents/multi-map-area-bitmask-decode.md.
  const [demoActive, setDemoActive] = useState(false);

  // Load demo mode status on mount (demo affects the activity gating).
  useEffect(() => {
    if (!sn) return;
    getDemoMode(sn).then(r => setDemoActive(r.demoMode)).catch(() => {});
  }, [sn]);

  const isMappingActive = sensors?.start_edit_or_assistant_map_flag === '1';
  // Edge cut + re-anchor zijn extended commands → alleen OpenNova firmware.
  const firmwareSupported = isOpenNovaFirmware(sensors?.sw_version ?? sensors?.version);
  const gpsEnabled = sensors?.gps_state === 'ENABLE';
  const locInitialized = isLocalizationHealthy(sensors?.localization_state);
  const mappingReady = gpsEnabled && locInitialized;

  // Refetch on EVERY sn change — gating on maps.length===0 left the previous
  // mower's maps in place after switching mowers, so the work-area selector +
  // preview canonicals were stale (wrong/empty for the new mower).
  useEffect(() => {
    let cancelled = false;
    setMaps([]);
    fetchMaps(sn).then(resp => {
      if (cancelled) return;
      setMaps(resp.maps.filter(x => x.mapType === 'work' && x.mapArea.length >= 3));
      setChargerGps(resp.chargerGps);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [sn]);

  // Auto-expand and select when a pending polygon arrives
  useEffect(() => {
    if (pendingPolygon && online) {
      setExpanded(true);
      setPatternMode(false);
      setMapId(pendingPolygon.mapId);
      setMapName(pendingPolygon.mapName);
      onPathDirectionChange?.(pathDirection);
    }
  }, [pendingPolygon]);

  // Load pattern contours when selection changes
  useEffect(() => {
    if (patternId) {
      loadPattern(patternId).then(setPatternContours).catch(() => setPatternContours([]));
    } else {
      setPatternContours([]);
    }
  }, [patternId]);

  // Update pattern overlay on map whenever placement params change
  useEffect(() => {
    if (patternMode && patternContours.length > 0 && patternCenter) {
      onPatternPlacementChange?.({
        contours: patternContours,
        center: patternCenter,
        sizeMeter: patternSize,
        rotation: patternRotation,
      });
    } else {
      onPatternPlacementChange?.(null);
    }
  }, [patternMode, patternContours, patternCenter, patternSize, patternRotation]);

  // Signal pattern click mode to parent (for map click handler)
  useEffect(() => {
    onPatternModeChange?.(expanded && patternMode && patternId !== null);
  }, [expanded, patternMode, patternId]);

  // Clear pattern overlay when closing
  useEffect(() => {
    if (!expanded) {
      onPatternPlacementChange?.(null);
      onOffsetPreviewChange?.(null);
    }
  }, [expanded]);

  // What the server knows of a task the mower lost. Only offered for the
  // selected map, when that task was neither just started nor finished, and
  // not older than a week.
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    getMowProgress(sn).then(p => { if (!cancelled) setMowProgress(p); }).catch(() => {});
    return () => { cancelled = true; };
  }, [expanded, sn]);
  const resumeCandidate = (() => {
    if (!mowProgress || !mapId || mowProgress.mapId !== mapId) return null;
    if (mowProgress.percent < 1 || mowProgress.percent >= 99 || mowProgress.mowedSign === 0) return null;
    if (Date.now() - new Date(mowProgress.updatedAt.replace(' ', 'T') + 'Z').getTime() > 7 * 86_400_000) return null;
    return mowProgress;
  })();
  useEffect(() => {
    setResumeOn(false);
    setResumePercent(resumeCandidate ? Math.round(resumeCandidate.percent) : 0);
  }, [resumeCandidate?.updatedAt, mapId]);

  // The remaining part of the selected map at the slider position, in local
  // metres. The slider maps 0..100 onto the sweep extent of the polygon, in
  // the direction the mowed part lies, so the default (the stored percent)
  // starts near the lane the mower stopped in.
  const remainingLocal = (() => {
    if (!resumeOn || !resumeCandidate) return null;
    const poly = maps.find(m => m.mapId === mapId)?.mapArea;
    if (!poly || poly.length < 3) return null;
    const dir = resumeCandidate.directionDeg;
    const sign = resumeCandidate.mowedSign > 0 ? 1 : -1;
    const { min, max } = sweepExtent(poly, dir);
    // 0 % = the end where mowing began (far mowed side), 100 % = the other end
    const start = sign > 0 ? max : min;
    const end = sign > 0 ? min : max;
    const s0 = start + (end - start) * (resumePercent / 100);
    const rest = remainingPolygon(poly, dir, s0, sign as 1 | -1);
    return rest.length >= 3 ? rest : null;
  })();
  const resumeLeftPct = (() => {
    if (!remainingLocal) return null;
    const poly = maps.find(m => m.mapId === mapId)?.mapArea;
    if (!poly) return null;
    return Math.round((polygonArea(remainingLocal) / Math.max(polygonArea(poly), 1e-6)) * 100);
  })();
  // When the sheet opens, put the slider where the mower actually stopped.
  useEffect(() => {
    if (!resumeCandidate) return;
    const poly = maps.find(m => m.mapId === mapId)?.mapArea;
    if (!poly || poly.length < 3) return;
    const dir = resumeCandidate.directionDeg;
    const sign = resumeCandidate.mowedSign > 0 ? 1 : -1;
    const { min, max } = sweepExtent(poly, dir);
    const start = sign > 0 ? max : min;
    const end = sign > 0 ? min : max;
    const s = sweepCoordinate({ x: resumeCandidate.lastX, y: resumeCandidate.lastY }, dir);
    const pct = end === start ? 0 : ((s - start) / (end - start)) * 100;
    setResumePercent(Math.max(0, Math.min(100, Math.round(pct))));
  }, [resumeCandidate?.updatedAt, mapId, maps]);

  // Update offset preview on map
  useEffect(() => {
    if (expanded && remainingLocal && chargerGps) {
      onOffsetPreviewChange?.(remainingLocal.map(p => localToGps(p, chargerGps)));
      return;
    }
    if (!expanded || edgeOffset === 0 || patternMode) {
      onOffsetPreviewChange?.(null);
      return;
    }
    // Get current polygon source (local meters) and convert to GPS for offsetPolygon
    const localPoly = pendingPolygon?.mapId === mapId
      ? pendingPolygon.mapArea
      : maps.find(m => m.mapId === mapId)?.mapArea;
    if (localPoly && localPoly.length >= 3 && chargerGps) {
      const gpsPoly = localPoly.map(p => localToGps(p, chargerGps));
      onOffsetPreviewChange?.(offsetPolygon(gpsPoly, edgeOffset));
    } else {
      onOffsetPreviewChange?.(null);
    }
  }, [expanded, edgeOffset, mapId, patternMode, pendingPolygon, maps, chargerGps, remainingLocal]);

  const send = useCallback(async (cmd: Record<string, unknown>, label?: string, refreshPara?: boolean) => {
    setBusy(true);
    try {
      const result = await sendCommand(sn, cmd);
      const cmdName = label || result.command || Object.keys(cmd)[0];
      toast(`✓ ${cmdName}`, 'success');
      if (refreshPara) {
        await sendCommand(sn, { get_para_info: {} }).catch(() => {});
      }
    } catch (err) {
      const cmdName = label || Object.keys(cmd)[0];
      const detail = err instanceof Error ? `: ${err.message}` : '';
      toast(`✗ ${cmdName}${detail}`, 'error');
    } finally {
      setBusy(false);
    }
  }, [sn, t, toast]);

  /**
   * Edge-cut start — mirrors app `HomeScreen.tsx:2090+`.
   * 1. set_para_info { defaultCuttingHeight: <wire enum cm-2> }
   * 2. extended start_edge_cut { mapName: 'map0', bladeHeight: <mm>, departFromDock }
   *
   * Mower runs the NTCP /boundary_follow action via robot_decision; bladeHeight
   * is mm (clamped 20..90 server-side per CLAUDE.md edge-cut memory).
   */
  const handleStartEdgeCut = useCallback(async () => {
    setBusy(true);
    try {
      const heightCm = Math.max(2, Math.min(9, Math.round(cuttingHeight / 10)));
      const wireHeight = heightCm - 2;
      // Pre-set blade height (non-fatal)
      await sendCommand(sn, {
        set_para_info: { defaultCuttingHeight: wireHeight },
      }).catch(() => { /* ignore */ });

      // The server starts the dock's zone from the dock and drives the
      // channel to any other zone first; the zones run one after another.
      const result = await startEdgeCuts(sn, edgeZones.length ? edgeZones : ['map0'], heightCm * 10);
      if (!result.ok) throw new Error(result.error ?? '');
      toast(`✓ ${t('controls.startEdgeCut') ?? 'Edge cut'}`, 'success');
      setExpanded(false);
      onStarted?.();
    } catch (err) {
      if (isUnsupportedFirmwareError(err)) {
        toast(t('firmware.requiresOpenNova'), 'error');
      } else {
        const detail = err instanceof Error ? `: ${err.message}` : '';
        toast(`✗ ${t('controls.startEdgeCut') ?? 'Edge cut'}${detail}`, 'error');
      }
    } finally {
      setBusy(false);
    }
  }, [sn, cuttingHeight, edgeZones, t, toast, onStarted]);

  const handleStart = useCallback(async () => {
    setBusy(true);
    try {
      // Rain gate: if rain is forecast within ~3h, confirm first (mirrors app).
      if (!(await checkRainGate())) { setExpanded(false); return; }

      // Re-apply the saved para block (obstacle avoidance, direction, sound, …)
      // before starting — the mower drops set_para_info over a reconnect, so
      // without this a dashboard-started mow could run with obstacle avoidance
      // OFF. The app (StartMowSheet) and scheduler (mowingService) already do
      // this; the server settles MOW_PARA_SETTLE_MS before returning. Best-effort
      // so a failed re-apply never blocks the start. Covers all start paths below.
      await reapplyPara(sn);

      // Convert mm UI value to firmware wire enum: cutterhigh = mm/10 - 2
      const wireHeight = mmToCutterhigh(cuttingHeight);

      if (patternMode && patternContours.length > 0 && patternCenter) {
        // Pattern mowing — use start_run with GPS workArea (pattern flow unchanged)
        const polySource = transformToGps(patternContours[0], patternCenter, patternSize, patternRotation);
        const startCmd: Record<string, unknown> = {
          map_id: `pattern_${patternId}`,
          map_name: `Pattern ${patternId}`,
        };
        if (polySource.length >= 3) {
          const finalPoly = edgeOffset !== 0 ? offsetPolygon(polySource, edgeOffset) : polySource;
          startCmd.workArea = finalPoly.map((p: { lat: number; lng: number }) => ({
            latitude: p.lat,
            longitude: p.lng,
          }));
        }
        const result = await sendCommand(sn, { start_run: startCmd });
        const detail = result.encrypted ? ` (encrypted, ${result.size}B)` : '';
        toast(`✓ ${t('controls.startMowing')}${detail}`, 'success');
      } else {
        // Normal map mowing via start_navigation. `area` is a decimal-bitmask:
        // the specific pick, or ALL work maps for "Alle werkgebieden", summed to
        // one value (map0=1, map1=10, map2=100). The firmware mows them all in
        // one task — no client queue. Mirrors app StartMowSheet.tsx.
        const workMaps = maps.filter(m => m.mapType === 'work');
        const targetMaps = mapId ? workMaps.filter(m => m.mapId === mapId) : workMaps;
        const targetMap = targetMaps[0] ?? workMaps[0];

        // Edge offset → mow the shrunk/expanded boundary of ONE map via
        // SPECIFIED_AREA (start_run + workArea — the firmware's custom-polygon
        // path, the same one the Preview uses). The planner still plans on the
        // obstacle-constrained grid, so red zones stay avoided. Only a single map
        // can carry an offset, so this path is single-map only.
        if (remainingLocal && targetMap && chargerGps) {
          // Resume a lost task (#86): the part after the lane the mower stopped
          // in, as a SPECIFIED_AREA start of that polygon. The planner does the
          // rest as for any area. No edge pass: one edge is a line in the grass.
          const restGps = remainingLocal.map(p => localToGps(p, chargerGps!));
          await sendCommand(sn, {
            start_run: {
              mapNames: [targetMap.canonicalName || targetMap.mapName || 'home'],
              cutGrassHeight: cuttingHeight,
              startWay: 1,
              workArea: restGps.map(p => ({ latitude: p.lat, longitude: p.lng })),
              schedule: false,
              scheduleId: '',
            },
          });
          toast(`✓ ${t('controls.resumeStart', { pct: resumePercent })}`, 'success');
        } else if (edgeOffset !== 0 && targetMaps.length === 1 && targetMap && Array.isArray(targetMap.mapArea) && targetMap.mapArea.length >= 3 && chargerGps) {
          const gpsPoly = (targetMap.mapArea as Array<{ x: number; y: number }>).map(p => localToGps(p, chargerGps!));
          const offsetGps = offsetPolygon(gpsPoly, edgeOffset);
          await sendCommand(sn, {
            start_run: {
              // The firmware wants its own slot name here. mapName is a free
              // alias and is empty for a drawn zone, which used to fall back to
              // "home" and mow the wrong thing.
              mapNames: [targetMap.canonicalName || targetMap.mapName || 'home'],
              cutGrassHeight: cuttingHeight,   // mm
              startWay: 1,                     // SPECIFIED_AREA
              workArea: offsetGps.map(p => ({ latitude: p.lat, longitude: p.lng })),
              schedule: false,
              scheduleId: '',
            },
          });
          toast(`✓ ${t('controls.startMowing')} (${edgeOffset > 0 ? '+' : ''}${edgeOffset.toFixed(1)}m)`, 'success');
        } else {
          const areaParam = workMapsToArea(targetMaps);

          if (needsMapNameStart(areaParam) && firmwareSupported) {
            // Zone 5 and up cannot travel as a number: the firmware refuses the
            // code before decoding it. Our own orchestrator on the mower turns
            // the same selection into map file names, which it accepts. Only
            // this case takes the detour; everything up to slot 4 keeps the
            // start_navigation path that has always worked.
            await sendExtendedCommand(sn, {
              mow_zone: {
                map: targetMap?.canonicalName ?? 'map0',
                cutterhigh: wireHeight,
                area: areaParam,
                direction: pathDirection ?? null,
              },
            });
            toast(`✓ ${t('controls.startMowing')}`, 'success');
            setExpanded(false);
            onPathDirectionChange?.(null);
            onPatternPlacementChange?.(null);
            onStarted?.();
            return;
          }

          const navPayload: Record<string, unknown> = {
            mapName: 'test',
            cutterhigh: wireHeight,
            area: areaParam,
            cmd_num: nextCmdNum(),
          };
          const navResult = await sendCommand(sn, { start_navigation: navPayload });

          if (!navResult.ok) {
            // Fallback: old firmware protocol (matches app StartMowSheet.tsx)
            await sendCommand(sn, {
              start_run: { mapName: null, area: areaParam, cutterhigh: wireHeight },
            });
          }

          const detail = navResult.encrypted ? ` (encrypted, ${navResult.size}B)` : '';
          toast(`✓ ${t('controls.startMowing')}${detail}`, 'success');
        }
      }

      setExpanded(false);
      onPathDirectionChange?.(null);
      onPatternPlacementChange?.(null);
      onStarted?.();
    } catch (err) {
      const detail = err instanceof Error ? `: ${err.message}` : '';
      toast(`✗ ${t('controls.startMowing')}${detail}`, 'error');
    } finally {
      // Zonder finally blijft `busy` hangen zodra een pad in de try met return
      // naar buiten springt, en dan staat de HELE knoppenbalk op disabled tot
      // de component opnieuw laadt. Dat gebeurde live: een start via
      // start_navigation (regel ~509) eindigt in een return, en daarna waren
      // pauze, stop, dock, joystick en kaart allemaal dood.
      setBusy(false);
    }
  }, [sn, cuttingHeight, pathDirection, edgeOffset, mapId, mapName, maps, pendingPolygon,
    patternMode, patternId, patternContours, patternCenter, patternSize, patternRotation,
    onPathDirectionChange, onPatternPlacementChange, onStarted, chargerGps, checkRainGate,
    remainingLocal, resumePercent, t, toast]);

  // ── Activity-driven control state (mirrors app HomeScreen) ──────────────
  // The mower's derived activity decides which control buttons are shown,
  // hidden, or disabled — exactly like the OpenNova app. While mowing you
  // cannot start another session; while returning you only get Stop, etc.
  const hasError = deriveHasError(sensors);
  const activity: MowerActivity = deriveMowerActivity(sensors, { online: online || demoActive, hasError });
  // Mower is mid-task — firmware would reject a duplicate start_navigation
  // (Error 2). Detect via the raw msg field (work_status arrives translated).
  const mowerBusy = isMowerBusy(sensors);
  const noMap = workMapCount === 0;
  const interruptedCoverage = isInterruptedCoverageFn(sensors);

  // Frame re-anchor required after a bundle restore — nav is blocked until the
  // map frame is re-anchored on the dock (mirrors app HomeScreen frameUnvalidated).
  const frameUnvalidated = (sensors?.frame_unvalidated ?? '0') === '1';
  // A running or unfinished map install sets the same flag (start stays
  // blocked), but needs no re-anchor; the map shows its own progress then.
  const mapInstallPending = (sensors?.map_install_pending ?? '0') === '1';
  const needsReanchor = frameUnvalidated && !mapInstallPending;
  const [showReanchor, setShowReanchor] = useState(false);

  // Why the mower is on the dock. Without this a run cut short by rain, a low
  // battery or the time limit looked exactly like one the user stopped by hand:
  // a bare Resume button and no explanation.
  const returnReason = useReturnReason(activity, sensors, hasError);

  // ── Safety stop after a long-pause resume ──────────────────────────────
  //
  // A resume after a long pause can hand the firmware a stale pose; it then
  // reports ROBOT_OUT_OF_MAP_HANDLE and keeps driving. The app stops the mower
  // itself and says so. The dashboard did neither, so the same resume just let
  // it drive on off the map.
  const lastResumeAt = useRef<number | null>(null);
  const safetyFired = useRef(false);
  const [safetyNotice, setSafetyNotice] = useState(false);
  useEffect(() => {
    const msg = sensors?.msg ?? '';
    if (activity === 'idle' || activity === 'charging') {
      lastResumeAt.current = null;
      safetyFired.current = false;
      return;
    }
    if (safetyFired.current || lastResumeAt.current == null) return;
    if (Date.now() - lastResumeAt.current > 2 * 60 * 1000) return;
    if (!msg.includes('ROBOT_OUT_OF_MAP_HANDLE')) return;
    safetyFired.current = true;
    void (async () => {
      try {
        await sendCommand(sn, { stop_navigation: { cmd_num: nextCmdNum() } });
      } catch { /* the notice matters more than the command result */ }
      setSafetyNotice(true);
    })();
  }, [sensors?.msg, activity, sn]);

  // ── Cutting height mismatch ────────────────────────────────────────────
  //
  // The firmware silently rejects an out-of-range cutterhigh and keeps the old
  // height, so a run can quietly mow at the wrong length. target_height echoes
  // what it accepted. Both values are wire units (cm - 2); one unit of
  // tolerance covers firmware rounding, and the value must hold still for 6 s
  // because the firmware takes seconds to apply it and echoes the previous one
  // meanwhile.
  const heightCheckDone = useRef(false);
  const heightFirstSeen = useRef<{ value: number; ts: number } | null>(null);
  const [heightMismatch, setHeightMismatch] = useState<{ expected: number; actual: number } | null>(null);
  useEffect(() => {
    if (activity !== 'mowing') {
      heightCheckDone.current = false;
      heightFirstSeen.current = null;
      return;
    }
    const reported = parseInt(sensors?.target_height ?? '0', 10);
    if (!reported || heightCheckDone.current) return;
    const now = Date.now();
    const seen = heightFirstSeen.current;
    if (!seen || seen.value !== reported) {
      heightFirstSeen.current = { value: reported, ts: now };
      return;
    }
    if (now - seen.ts < 6000) return;
    heightCheckDone.current = true;
    const wanted = mmToCutterhigh(cuttingHeight);
    if (Math.abs(reported - wanted) > 1) {
      setHeightMismatch({ expected: wanted + 2, actual: reported + 2 });
    }
  }, [sensors?.target_height, activity, cuttingHeight]);
  useEffect(() => { if (!frameUnvalidated) setShowReanchor(false); }, [frameUnvalidated]);

  // Long-pause timer — start when activity becomes 'paused', clear otherwise.
  useEffect(() => {
    if (activity !== 'paused') {
      pauseStartRef.current = null;
      setPausedForMs(0);
      return;
    }
    if (pauseStartRef.current === null) pauseStartRef.current = Date.now();
    const tick = () => {
      const start = pauseStartRef.current;
      if (start !== null) setPausedForMs(Date.now() - start);
    };
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [activity]);
  const isLongPause = pausedForMs > LONG_PAUSE_THRESHOLD_MS;

  // `busy`/offline gating applied on top of the per-activity gating.
  const disabled = busy || (!online && !demoActive);
  // The Start button is additionally blocked while the mower is already
  // executing a task, has an error, has no map, or is offline.
  // A just drawn or copied zone is on the map before the mower has it: sync,
  // per-zone grids and the planner restart take about a minute.
  const mapApplying = mapApplyView(sensors).state === 'busy';
  // Only what the firmware itself refuses to start with; a task error is reset
  // by the start, so blocking on it locked remote users out.
  const blocksStart = errorBlocksStart(sensors);
  const startDisabled = disabled || mowerBusy || blocksStart || noMap || frameUnvalidated || mapApplying || (!online && !demoActive);
  const btnBase = 'inline-flex items-center justify-center p-1 sm:p-1.5 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed';

  // ── Activity-driven action handlers (mirror app HomeScreen) ─────────────

  // Go home: go_pile → 500ms → go_to_charge with chargerpile {200,200} sentinel
  // (matches app sendGoHome exactly).
  const sendGoHome = useCallback(async () => {
    setBusy(true);
    try {
      await sendCommand(sn, { go_pile: {} });
      await new Promise(r => setTimeout(r, 500));
      await sendCommand(sn, {
        go_to_charge: { cmd_num: nextCmdNum(), chargerpile: { latitude: 200, longitude: 200 } },
      });
      toast(`✓ ${t('controls.goToCharge')}`, 'success');
    } catch (err) {
      const detail = err instanceof Error ? `: ${err.message}` : '';
      toast(`✗ ${t('controls.goToCharge')}${detail}`, 'error');
    } finally {
      setBusy(false);
    }
  }, [sn, t, toast]);

  // Pause an active coverage session.
  const handlePause = useCallback(() => {
    void send({ pause_navigation: { cmd_num: nextCmdNum() } }, t('controls.pause'));
  }, [send, t]);

  // Resume a paused coverage session. Long pauses (>15 min) carry localization-
  // drift risk, so confirm first (mirrors app long-pause confirm).
  const handleResume = useCallback(async () => {
    if (isLongPause && !(await askConfirm({
      icon: AlertTriangle,
      tone: 'warn',
      title: t('controls.pausedForTitle', 'Gepauzeerd voor {{label}}')
        .replace('{{label}}', `${Math.floor(pausedForMs / 60000)} min`),
      body: t('controls.longPauseResumeBody',
        'Na een lange pauze kan de lokalisatie zijn weggelopen en rijdt de maaier mogelijk van de kaart af. Toch hervatten?'),
      confirmLabel: t('controls.resumeAnyway', 'Toch hervatten'),
    }))) return;
    if (!(await checkRainGate())) return;
    lastResumeAt.current = Date.now();
    safetyFired.current = false;
    void send({ resume_navigation: { cmd_num: nextCmdNum() } }, t('controls.resume'));
  }, [send, t, isLongPause, pausedForMs, checkRainGate, askConfirm]);

  // Stop an active mowing/edge session: confirm, then stop_navigation (+
  // stop_boundary_follow for edge, best-effort).
  const handleStopMowing = useCallback(async (edge: boolean) => {
    if (!(await askConfirm({
      icon: Square,
      tone: 'danger',
      title: t('controls.stopMowingTitle', 'Maaien stoppen?'),
      body: t('controls.stopMowingDesc',
        'De maaier stopt waar hij staat en de sessie eindigt. Hij rijdt NIET terug naar het laadstation.'),
      confirmLabel: t('controls.stop', 'Stoppen'),
    }))) return;
    await send({ stop_navigation: { cmd_num: nextCmdNum() } }, t('controls.stop'));
    if (edge) {
      try { await sendExtendedCommand(sn, { stop_boundary_follow: {} }); } catch { /* best-effort */ }
    }
  }, [send, sn, t, askConfirm]);

  // Stop a return-to-dock: stop_to_charge cancels the auto_recharge action;
  // stop_navigation + stop_boundary_follow clear any lingering goals.
  const handleStopReturning = useCallback(async () => {
    await send({ stop_to_charge: {} }, t('controls.stop'));
    await sendCommand(sn, { stop_navigation: { cmd_num: nextCmdNum() } }).catch(() => {});
    try { await sendExtendedCommand(sn, { stop_boundary_follow: {} }); } catch { /* best-effort */ }
  }, [send, sn, t]);

  // Return-to-home: tijdens maaien/edge eerst vragen (stoppen-of-pauzeren), zoals
  // de OpenNova app. Bij idle direct naar huis.
  const [showReturnDialog, setShowReturnDialog] = useState(false);
  const handleGoHomeClick = useCallback(() => {
    if (activity === 'mowing' || activity === 'edge_cutting') { setShowReturnDialog(true); return; }
    void sendGoHome();
  }, [activity, sendGoHome]);
  // Taak beëindigen & terug: stop_navigation (+ boundary), dan naar huis.
  const endTaskAndReturn = useCallback(async () => {
    setShowReturnDialog(false);
    await send({ stop_navigation: { cmd_num: nextCmdNum() } }, t('controls.stop'));
    try { await sendExtendedCommand(sn, { stop_boundary_follow: {} }); } catch { /* best-effort */ }
    await new Promise(r => setTimeout(r, 500));
    await sendGoHome();
  }, [send, sn, t, sendGoHome]);
  // Taak pauzeren & terug: pause_navigation, dan naar huis (hervatten kan later).
  const pauseAndReturn = useCallback(async () => {
    setShowReturnDialog(false);
    await send({ pause_navigation: { cmd_num: nextCmdNum() } }, t('controls.pause'));
    await new Promise(r => setTimeout(r, 500));
    await sendGoHome();
  }, [send, t, sendGoHome]);

  const [previewing, setPreviewing] = useState(false);
  // Once the map reports the mower-preview fetch is actually in-flight,
  // `previewLoading` (from the shell) takes over driving the button; release the
  // local optimistic flag so the button stays disabled via previewLoading until
  // the real path is back from the mower.
  useEffect(() => { if (previewLoading) setPreviewing(false); }, [previewLoading]);

  const handlePreview = useCallback(async () => {
    setPreviewing(true);
    try {
      // Resolve the work-area selector to canonical(s): a specific map → just
      // that one; "All work areas" (empty mapId) → every work map. The map then
      // generates a preview per zone and merges them.
      const workMaps = maps.filter(m => m.mapType === 'work' && m.canonicalName);
      const canonicals = (mapId
        ? workMaps.filter(m => m.mapId === mapId)
        : workMaps
      ).map(m => m.canonicalName!).filter(Boolean);
      // The mower preview only supports SAVED maps: generate_preview_cover_path
      // reads map_ids + cov_direction and IGNORES polygon_area (firmware-
      // confirmed in mqtt_node). So we never send a custom polygon to it — an
      // edge offset can't be reflected in the preview (it's still applied to the
      // actual mow via SPECIFIED_AREA), and a pattern/drawn shape simply has no
      // planner preview. Any saved-map selection (with or without offset) runs
      // the real mower preview of that map.
      const canUseMowerPreview = !patternMode && !pendingPolygon && canonicals.length > 0;
      if (canUseMowerPreview) {
        // Hand off to the map: it owns the coverage overlay + projection and runs
        // a fresh stock mower preview at this direction. previewLoading (from the
        // map) drives the button state from here.
        onPreview?.(pathDirection, canonicals);
        return;
      }
      // Pattern / freshly-drawn polygon → no saved map to preview, and the
      // firmware can't preview an arbitrary polygon. It still MOWS the shape via
      // SPECIFIED_AREA; there's just no pre-mow planner preview for it.
      toast(t('controls.previewSavedOnly', "Preview works for saved work areas only — patterns mow but can't be previewed."), 'error');
      setPreviewing(false);
      return;
    } catch (err) {
      const detail = err instanceof Error ? `: ${err.message}` : '';
      toast(`✗ ${t('controls.previewPath')}${detail}`, 'error');
    }
    setPreviewing(false);
  }, [sn, patternMode, patternContours, patternCenter, patternSize, patternRotation,
    pendingPolygon, mapId, maps, edgeOffset, pathDirection, chargerGps, sensors, onPreview, t, toast]);

  const patternReady = patternMode && patternId !== null && patternCenter !== null;

  return (
    <div className="relative" ref={toolbarRef}>
      {/* Re-anchor required banner — shown when the map frame is unvalidated
          (after a bundle restore). Tapping opens the re-anchor wizard. */}
      {needsReanchor && (
        <button
          onClick={() => setShowReanchor(true)}
          disabled={!firmwareSupported}
          title={!firmwareSupported ? t('firmware.requiresOpenNova') : undefined}
          className="flex items-center gap-2 w-full mb-1.5 px-2.5 py-2 rounded-lg bg-amber-900/30 ring-1 ring-amber-600/40 hover:bg-amber-900/45 transition-colors text-left disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Anchor className="w-4 h-4 text-amber-300 flex-shrink-0" />
          <span className="flex-1 min-w-0">
            <span className="block text-xs font-semibold text-amber-200">{t('reanchor.bannerTitle', 'Opnieuw verankeren nodig')}</span>
            <span className="block text-[10px] text-amber-300/80 truncate">{t('reanchor.bannerBody', 'Het kaartframe moet opnieuw op de dock worden verankerd.')}</span>
          </span>
          <span className="text-[11px] font-bold text-amber-300">{t('reanchor.bannerCta', 'Openen')}</span>
        </button>
      )}

      {/* Action buttons row */}
      <div className="flex items-center gap-1">
        {/* ── Activity-driven primary controls (mirror app HomeScreen) ──────
            Shown/hidden/enabled per the mower's derived activity so the
            dashboard behaves exactly like the app: e.g. while mowing the
            Start button is hidden and you get Pause/Stop/Go-Home instead. */}

        {/* START — shown when idle, charging, error, offline. Opens the
            start dropdown; when an interrupted coverage is parked on the dock
            it resumes instead (label "Resume"). Disabled on error/offline/
            no-map/busy. */}
        {/* Her-ankeren nodig: een tooltip op een uitgeschakelde knop vindt
            niemand. Deze chip zegt het en opent meteen de wizard. */}
        {needsReanchor && (
          <button
            onClick={() => setShowReanchor(true)}
            title={t('controls.reanchorRequiredBody',
              'De kaart is teruggezet maar het frame is nog niet gecontroleerd. Anker de maaier opnieuw op het laadstation voordat je gaat maaien.')}
            className={`${btnBase} bg-amber-600/20 text-amber-300 hover:bg-amber-600/40`}
          >
            <Anchor className="w-3.5 h-3.5" />
          </button>
        )}

        {/* Waarom hij op het dock staat, na het sluiten van de uitleg nog
            terug te halen. Zelfde chip als in de app. */}
        {returnReason.liveReturn && returnReason.reason && !returnReason.visible && (() => {
          const meta = RETURN_REASON_META[returnReason.reason];
          const Icon = meta.icon;
          return (
            <button
              onClick={returnReason.open}
              title={t('returnReason.why', 'Waarom staat hij op het dock?')}
              className={`${btnBase} bg-gray-700/60 ${meta.tone} hover:bg-gray-600/60`}
            >
              <Icon className="w-3.5 h-3.5" />
            </button>
          );
        })()}

        {(activity === 'idle' || activity === 'charging' || activity === 'error' || activity === 'offline') && (
          <button
            onClick={() => {
              if (interruptedCoverage) {
                void handleResume();
                return;
              }
              const next = !expanded;
              setExpanded(next);
              setMappingExpanded(false);
              setPatrolExpanded(false);
              onPathDirectionChange?.(next ? pathDirection : null);
            }}
            disabled={startDisabled}
            className={`inline-flex items-center gap-1 text-xs h-7 px-1.5 sm:px-2.5 rounded transition-colors ${
              expanded
                ? 'bg-emerald-600 text-white'
                : 'bg-gray-700/60 text-gray-400 hover:text-white hover:bg-emerald-700'
            } disabled:opacity-30 disabled:cursor-not-allowed`}
            title={
              mapApplying ? t('controls.mapApplying')
              : blocksStart ? (t('controls.clearErrorFirst') ?? 'Clear error first')
              : noMap ? (t('controls.noMapCreateFirst') ?? 'Create a map first')
              // Stond hier niet, terwijl frameUnvalidated de knop wél uitzet:
              // de startknop was grijs zonder dat iets vertelde waarom.
              : mapInstallPending ? t('controls.mapInstallPending')
              : frameUnvalidated ? t('controls.reanchorRequiredTitle', 'Her-ankeren nodig')
              : mowerBusy ? t('controls.busy')
              : (online || demoActive) ? t('controls.startMowing')
              : t('controls.mowerOffline')
            }
          >
            {interruptedCoverage ? <SkipForward className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">
              {interruptedCoverage ? t('controls.resume') : t('controls.start')}
            </span>
            {!interruptedCoverage && (
              <ChevronDown className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
            )}
          </button>
        )}

        {/* END SESSION — next to the interrupted-coverage "Resume": stop the
            parked session entirely instead of resuming it. */}
        {interruptedCoverage && (activity === 'idle' || activity === 'charging' || activity === 'error' || activity === 'offline') && (
          <button
            onClick={() => {
              // De app vraagt hier om bevestiging (endSessionDesc); het
              // dashboard gooide de onderbroken maaibeurt zonder vragen weg.
              void (async () => {
                if (!(await askConfirm({
                  icon: Square,
                  tone: 'danger',
                  title: t('controls.endSession', 'Sessie beëindigen'),
                  body: t('controls.endSessionDesc',
                    'De onderbroken maaibeurt wordt weggegooid. Hervatten kan daarna niet meer, een volgende start begint weer op 0%.'),
                  confirmLabel: t('controls.endSession', 'Sessie beëindigen'),
                }))) return;
                await send({ stop_navigation: { cmd_num: nextCmdNum() } }, t('controls.stop'));
              })();
            }}
            disabled={disabled}
            className={`${btnBase} bg-gray-700/60 text-red-400 hover:bg-red-700/40`}
            title={t('controls.endSession', 'Sessie beëindigen')}
          >
            <Square className="w-3.5 h-3.5" />
          </button>
        )}

        {/* PAUSE — only while actively mowing or edge-cutting. */}
        {(activity === 'mowing' || activity === 'edge_cutting') && (
          <button
            onClick={handlePause}
            disabled={disabled}
            className={`${btnBase} bg-gray-700/60 text-yellow-400 hover:bg-yellow-700/40`}
            title={t('controls.pause')}
          >
            <Pause className="w-3.5 h-3.5" />
          </button>
        )}

        {/* RESUME — only while paused. Amber when paused > 15 min (long-pause
            drift risk), with a confirm before resuming. */}
        {activity === 'paused' && (
          <button
            onClick={handleResume}
            disabled={disabled}
            className={`${btnBase} ${isLongPause ? 'bg-amber-600 text-white hover:bg-amber-500' : 'bg-gray-700/60 text-green-400 hover:bg-green-700/40'}`}
            title={isLongPause ? `Paused ${Math.floor(pausedForMs / 60000)} min — resume (confirm)` : t('controls.resume')}
          >
            <Play className="w-3.5 h-3.5" />
          </button>
        )}

        {/* STOP — mowing/edge (confirm), paused, or returning. Hidden when
            idle/charging/mapping. */}
        {(activity === 'mowing' || activity === 'edge_cutting') && (
          <button
            onClick={() => { void handleStopMowing(activity === 'edge_cutting'); }}
            disabled={disabled}
            className={`${btnBase} bg-gray-700/60 text-red-400 hover:bg-red-700/40`}
            title={t('controls.stop')}
          >
            <Square className="w-3.5 h-3.5" />
          </button>
        )}
        {activity === 'paused' && (
          <button
            onClick={() => send({ stop_navigation: { cmd_num: nextCmdNum() } }, t('controls.stop'))}
            disabled={disabled}
            className={`${btnBase} bg-gray-700/60 text-red-400 hover:bg-red-700/40`}
            title={t('controls.stop')}
          >
            <Square className="w-3.5 h-3.5" />
          </button>
        )}
        {activity === 'returning' && (
          <button
            onClick={() => { void handleStopReturning(); }}
            disabled={disabled}
            className={`${btnBase} bg-gray-700/60 text-red-400 hover:bg-red-700/40`}
            title={t('controls.stop')}
          >
            <Square className="w-3.5 h-3.5" />
          </button>
        )}

        {/* GO TO CHARGER — persistent house button in the bar. Same
            go_pile→go_to_charge as the app; while mowing/edge it asks first
            (return dialog). Disabled offline/busy and during mapping (unsafe to
            interrupt). */}
        <button
          onClick={handleGoHomeClick}
          disabled={disabled || activity === 'mapping'}
          className={`${btnBase} bg-gray-700/60 text-yellow-300 hover:bg-yellow-700/40`}
          title={t('controls.goToCharge')}
        >
          <Home className="w-3.5 h-3.5" />
        </button>

        {/* Drive controls | tools. PATROL: persistent button. Idle: starts the night
            patrol; while it drives it is a red Stop patrol. The chevron beside it
            opens the patrol panel (zones, headlight, nightly schedule, last patrol)
            under the bar. Experimental: absent, with its divider, while the switch is off. */}
        {experimental && (
          <>
            <div className="w-px self-stretch bg-gray-700/50 mx-0.5" />
            <PatrolButton
              sn={sn}
              sensors={sensors}
              disabled={disabled}
              offline={!online && !demoActive}
              expanded={patrolExpanded}
              onToggleExpanded={() => { setPatrolExpanded(!patrolExpanded); setExpanded(false); setMappingExpanded(false); }}
              baseClass={btnBase}
            />
          </>
        )}

        {/* MANUAL CONTROL — persistent button (joystick / blade / speed sheet). */}
        <button
          onClick={() => { setShowManualControl(true); setExpanded(false); setMappingExpanded(false); setPatrolExpanded(false); }}
          disabled={disabled}
          className={`${btnBase} bg-gray-700/60 text-sky-300 hover:bg-sky-700/40`}
          title={t('controls.manualControl', 'Handmatige besturing')}
        >
          <Gamepad2 className="w-3.5 h-3.5" />
        </button>

        {/* MAPPING — persistent button; opens the mapping dropdown. */}
        <button
          onClick={() => { setMappingExpanded(!mappingExpanded); setExpanded(false); setPatrolExpanded(false); }}
          disabled={disabled}
          className={`${btnBase} ${mappingExpanded || isMappingActive ? 'bg-purple-700/40 text-purple-200' : 'bg-gray-700/60 text-gray-400 hover:text-white'}`}
          title={t('controls.mapping')}
        >
          <MapIcon className="w-3.5 h-3.5" />
        </button>

      </div>

      {/* Expanded start settings dropdown — portaled to <body> (fixed, clamped
          to the viewport) so the map container can't clip it and it can never
          hang off-screen on phone widths. */}
      {expanded && sheetAnchor && createPortal(
        <div
          className="fixed w-[calc(100vw-1rem)] sm:w-72 z-[10000] bg-gray-800 rounded-lg border border-gray-700 shadow-xl max-h-[80vh] overflow-y-auto overflow-x-hidden"
          style={{ top: sheetAnchor.top, right: sheetAnchor.right }}
        >
          <div className="p-3 space-y-3">

            {/* Mode toggle: Map area / Pattern / Edge cut */}
            <div className="flex rounded-md overflow-hidden border border-gray-700">
              <button
                onClick={() => { setPatternMode(false); setEdgeMode(false); }}
                className={`flex-1 text-[10px] py-1.5 flex items-center justify-center gap-1 transition-colors ${
                  !patternMode && !edgeMode ? 'bg-emerald-600 text-white font-medium' : 'bg-gray-900 text-gray-500 hover:text-gray-300'
                }`}
              >
                <MapPin className="w-3 h-3" />
                {t('pattern.mapMode')}
              </button>
              <button
                onClick={() => { setPatternMode(true); setEdgeMode(false); }}
                className={`flex-1 text-[10px] py-1.5 flex items-center justify-center gap-1 transition-colors ${
                  patternMode && !edgeMode ? 'bg-purple-600 text-white font-medium' : 'bg-gray-900 text-gray-500 hover:text-gray-300'
                }`}
              >
                <Sparkles className="w-3 h-3" />
                {t('pattern.patternMode')}
              </button>
              <button
                onClick={() => { setEdgeMode(true); setPatternMode(false); }}
                disabled={!firmwareSupported}
                title={!firmwareSupported ? t('firmware.requiresOpenNova') : undefined}
                className={`flex-1 text-[10px] py-1.5 flex items-center justify-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  edgeMode ? 'bg-amber-600 text-white font-medium' : 'bg-gray-900 text-gray-500 hover:text-gray-300'
                }`}
              >
                <Slice className="w-3 h-3" />
                {t('controls.startEdgeCut') ?? 'Edge cut'}
              </button>
            </div>
            {/* ── Edge cut mode ── the zones (#148) and the height */}
            {edgeMode && (
              <div>
                <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('controls.edgeZones')}</label>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {maps.filter(m => m.mapType === 'work' && /^map\d+$/.test(m.canonicalName ?? '')).map(m => {
                    const id = m.canonicalName as string;
                    const on = edgeZones.includes(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setEdgeZones(z => on ? z.filter(x => x !== id) : [...z, id])}
                        className={`text-xs px-2.5 py-1 rounded-full border ${on ? 'border-amber-500 bg-amber-600/20 text-amber-200' : 'border-gray-700 text-gray-400 hover:text-gray-200'}`}
                      >
                        {m.mapName || id}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-[10px] text-gray-400 leading-snug">{t('controls.edgeZonesHint')}</p>
              </div>
            )}

            {/* ── Pattern mode ── */}
            {edgeMode ? null : patternMode ? (
              <>
                <PatternPicker
                  selected={patternId}
                  onSelect={setPatternId}
                />

                {patternId && !patternCenter && (
                  <div className="text-[10px] text-purple-300 bg-purple-900/20 border border-purple-800/30 rounded px-2 py-1.5 flex items-center gap-1.5">
                    <MapPin className="w-3 h-3 flex-shrink-0" />
                    {t('pattern.clickToPlace')}
                  </div>
                )}

                {patternId && patternCenter && (
                  <>
                    {/* Size slider */}
                    <div>
                      <div className="flex items-center justify-between">
                        <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('pattern.size')}</label>
                        <span className="text-[11px] text-gray-300 font-mono">{patternSize}m</span>
                      </div>
                      <input
                        type="range" min={3} max={60} step={1}
                        value={patternSize}
                        onChange={e => setPatternSize(parseInt(e.target.value))}
                        className="w-full h-1.5 mt-1 accent-purple-500 bg-gray-700 rounded-full appearance-none cursor-pointer"
                      />
                      <div className="flex justify-between text-[8px] text-gray-600 mt-0.5">
                        <span>3m</span><span>60m</span>
                      </div>
                    </div>

                    {/* Rotation slider */}
                    <div>
                      <div className="flex items-center justify-between">
                        <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('pattern.rotation')}</label>
                        <span className="text-[11px] text-gray-300 font-mono inline-flex items-center gap-1">
                          <RotateCw className="w-3 h-3" style={{ transform: `rotate(${patternRotation}deg)` }} />
                          {patternRotation}&deg;
                        </span>
                      </div>
                      <input
                        type="range" min={0} max={360} step={5}
                        value={patternRotation}
                        onChange={e => setPatternRotation(parseInt(e.target.value))}
                        className="w-full h-1.5 mt-1 accent-purple-500 bg-gray-700 rounded-full appearance-none cursor-pointer"
                      />
                    </div>
                  </>
                )}
              </>
            ) : (
              <>
                {/* ── Normal map mode ── */}
                {pendingPolygon && mapId === pendingPolygon.mapId ? (
                  <div>
                    <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('controls.workArea')}</label>
                    <div className="mt-1 flex items-center gap-2 bg-emerald-900/30 border border-emerald-700/50 rounded px-2 py-1.5">
                      <MapPin className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                      <div className="flex-1 min-w-0">
                        <div className="text-xs text-emerald-300 font-medium truncate">{pendingPolygon.mapName}</div>
                        <div className="text-[10px] text-emerald-400/70">
                          {pendingPolygon.mapArea.length} {t('controls.points')}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : maps.length > 0 && (
                  <div>
                    <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('controls.workArea')}</label>
                    <select
                      value={mapId}
                      onChange={e => {
                        const m = maps.find(x => x.mapId === e.target.value);
                        setMapId(e.target.value);
                        setMapName(m?.mapName ?? '');
                      }}
                      className="mt-1 w-full text-xs bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-gray-200 focus:outline-none focus:border-blue-500"
                    >
                      <option value="">{t('controls.allWorkAreas')}</option>
                      {maps.map(m => (
                        <option key={m.mapId} value={m.mapId}>{[m.mapName || m.canonicalName || m.mapId, sourceMark(m.source)].filter(Boolean).join(' ')}</option>
                      ))}
                    </select>
                  </div>
                )}
              </>
            )}

            {/* Cutting height stepper (both modes) — matches app StartMowSheet stepper */}
            <div>
              <label className="text-[9px] text-gray-500 uppercase tracking-wide block mb-1">{t('controls.cuttingHeight')}</label>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setCuttingHeight(Math.max(20, cuttingHeight - 10))}
                  className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-emerald-400 text-lg font-semibold"
                >−</button>
                <div className="flex-1 text-center text-sm text-gray-200 font-mono">{Math.round(cuttingHeight / 10)} cm</div>
                <button
                  onClick={() => setCuttingHeight(Math.min(80, cuttingHeight + 10))}
                  className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-emerald-400 text-lg font-semibold"
                >+</button>
              </div>
            </div>

            {/* Edge offset stepper (map mode only — edge-cut + pattern hide it) */}
            {!patternMode && !edgeMode && (
              <div>
                <label className="text-[9px] text-gray-500 uppercase tracking-wide block mb-1">{t('controls.edgeOffset')}</label>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setEdgeOffset(Math.max(-1, +(edgeOffset - 0.1).toFixed(1)))}
                    className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-orange-400 text-lg font-semibold"
                  >−</button>
                  <div className={`flex-1 text-center text-sm font-mono ${edgeOffset === 0 ? 'text-gray-500' : edgeOffset > 0 ? 'text-blue-300' : 'text-orange-300'}`}>
                    {edgeOffset === 0
                      ? t('controls.noOffset')
                      : edgeOffset > 0
                        ? `+${edgeOffset.toFixed(1)}m`
                        : `${edgeOffset.toFixed(1)}m`}
                  </div>
                  <button
                    onClick={() => setEdgeOffset(Math.min(1, +(edgeOffset + 0.1).toFixed(1)))}
                    className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-blue-400 text-lg font-semibold"
                  >+</button>
                </div>
                <div className="flex justify-between text-[8px] text-gray-600 mt-1 px-1">
                  <span>{t('controls.edgeOffsetShrink')}</span>
                  <span>{t('controls.edgeOffsetExpand')}</span>
                </div>
              </div>
            )}

            {/* Resume a lost task from a lane (#86); only when the server has one for this map */}
            {!patternMode && !edgeMode && resumeCandidate && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[9px] text-gray-500 uppercase tracking-wide">{t('controls.resumeFrom')}</label>
                  <button
                    onClick={() => setResumeOn(v => !v)}
                    className={`text-[10px] px-2 py-0.5 rounded border ${resumeOn ? 'border-emerald-500 text-emerald-300 bg-emerald-500/10' : 'border-gray-700 text-gray-400'}`}
                  >
                    {resumeOn ? `${resumePercent}%` : t('controls.resumeOff')}
                  </button>
                </div>
                {resumeOn && (
                  <>
                    <input
                      type="range" min={0} max={100} step={1} value={resumePercent}
                      onChange={e => setResumePercent(parseInt(e.target.value, 10))}
                      className="w-full accent-emerald-500"
                    />
                    <div className="text-[9px] text-gray-500 mt-1">
                      {t('controls.resumeHint', {
                        pct: Math.round(resumeCandidate.percent),
                        when: new Date(resumeCandidate.updatedAt.replace(' ', 'T') + 'Z').toLocaleString(),
                      })}
                      {resumeLeftPct != null && ` ${t('controls.resumeLeft', { pct: resumeLeftPct })}`}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Path direction stepper (both modes) — matches app StartMowSheet: 0–180° in 15° steps.
                Not for an edge cut: it follows the boundary, there are no lanes. */}
            {!edgeMode && <div>
              <label className="text-[9px] text-gray-500 uppercase tracking-wide block mb-1">{t('controls.pathDirection')}</label>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    const deg = Math.max(0, pathDirection - 15);
                    setPathDirection(deg);
                    onPathDirectionChange?.(deg);
                    sendCommand(sn, { set_para_info: { path_direction: deg } }).catch(() => {});
                  }}
                  className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-emerald-400 text-lg font-semibold"
                >−</button>
                <div className="flex-1 text-center text-sm text-gray-200 font-mono inline-flex items-center justify-center gap-1.5">
                  <ArrowUp className="w-3.5 h-3.5 transition-transform" style={{ transform: `rotate(${pathDirection}deg)` }} />
                  {pathDirection}°
                </div>
                <button
                  onClick={() => {
                    const deg = Math.min(180, pathDirection + 15);
                    setPathDirection(deg);
                    onPathDirectionChange?.(deg);
                    sendCommand(sn, { set_para_info: { path_direction: deg } }).catch(() => {});
                  }}
                  className="w-9 h-9 rounded-full bg-gray-800 hover:bg-gray-700 active:bg-gray-600 flex items-center justify-center text-emerald-400 text-lg font-semibold"
                >+</button>
              </div>
            </div>}

            {/* Actions */}
            <div className="flex items-center gap-2 pt-2 border-t border-gray-700">
              <button
                onClick={() => { setExpanded(false); onPathDirectionChange?.(null); onPatternPlacementChange?.(null); }}
                className="inline-flex items-center justify-center gap-1 text-xs px-2 py-1.5 rounded bg-gray-700 text-gray-400 hover:text-gray-200 transition-colors"
              >
                <X className="w-3 h-3" />
              </button>
              <button
                onClick={handlePreview}
                disabled={previewing || previewLoading || busy}
                className="inline-flex items-center justify-center gap-1 text-xs px-2 py-2 rounded text-blue-300 bg-blue-900/40 hover:bg-blue-800/50 transition-colors disabled:opacity-60 disabled:cursor-wait"
                title={t('controls.previewPath')}
              >
                {(previewing || previewLoading)
                  ? <RotateCw className="w-3.5 h-3.5 animate-spin" />
                  : <Eye className="w-3.5 h-3.5" />}
                {(previewing || previewLoading) ? t('controls.previewWaiting', 'Waiting…') : t('controls.preview')}
              </button>
              <button
                onClick={edgeMode ? handleStartEdgeCut : handleStart}
                disabled={busy || mowerBusy || (patternMode && !patternReady) || (edgeMode && edgeZones.length === 0)}
                title={mowerBusy ? t('controls.busy') : undefined}
                className={`flex-1 inline-flex items-center justify-center gap-1 text-xs px-2 py-2 rounded text-white transition-colors font-medium disabled:opacity-40 ${
                  edgeMode ? 'bg-amber-600 hover:bg-amber-500'
                  : patternMode ? 'bg-purple-600 hover:bg-purple-500'
                  : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                {edgeMode ? <Slice className="w-3.5 h-3.5" />
                  : patternMode ? <Sparkles className="w-3.5 h-3.5" />
                  : <Play className="w-3.5 h-3.5" />}
                {busy ? t('controls.busy')
                  : edgeMode ? (t('controls.startEdgeCut') ?? 'Edge cut')
                  : patternMode ? t('pattern.startPattern')
                  : remainingLocal ? t('controls.resumeStart', { pct: resumePercent })
                  : t('controls.startMowing')}
              </button>
            </div>
          </div>
        </div>
      , document.body)}

      {/* Mapping dropdown — same portal treatment as the start sheet above. */}
      {mappingExpanded && !isMappingActive && sheetAnchor && createPortal(
        <div
          className="fixed w-[calc(100vw-1rem)] sm:w-64 z-[10000] bg-gray-800 rounded-lg border border-gray-700 shadow-xl p-3 space-y-3 max-h-[80vh] overflow-y-auto"
          style={{ top: sheetAnchor.top, right: sheetAnchor.right }}
        >
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs">
              <span className={`w-2 h-2 rounded-full ${gpsEnabled ? 'bg-green-500' : 'bg-red-500'}`} />
              <span className="text-gray-400">{t('controls.gpsStatus')}: {gpsEnabled ? t('controls.gpsEnabled') : t('controls.gpsDisabled')}</span>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <span className={`w-2 h-2 rounded-full ${locInitialized ? 'bg-green-500' : 'bg-red-500'}`} />
              <span className="text-gray-400">{t('controls.locStatus')}: {sensors?.localization_state ?? '?'}</span>
            </div>
          </div>

          {!mappingReady && (
            <div className="text-[10px] text-amber-400 bg-amber-900/20 border border-amber-800/30 rounded px-2 py-1.5">
              {t('controls.mappingNotReady')}
            </div>
          )}

          <button
            onClick={() => { send({ start_assistant_build_map: {} }, t('controls.startMapping')); setMappingExpanded(false); }}
            disabled={busy}
            className="w-full text-xs px-3 py-2 rounded bg-purple-600 text-white hover:bg-purple-500 disabled:opacity-40 font-medium"
          >
            {busy ? t('controls.busy') : t('controls.startAutonomousMapping')}
          </button>
        </div>
      , document.body)}

      {/* Patrol panel: same portal treatment as the sheets above. Keyed by mower:
          another mower starts from its own settings, not the last one's. */}
      {experimental && patrolExpanded && sheetAnchor && createPortal(
        <div
          className="fixed w-[calc(100vw-1rem)] sm:w-80 z-[10000] bg-gray-800 rounded-lg border border-gray-700 shadow-xl p-3 max-h-[80vh] overflow-y-auto overflow-x-hidden"
          style={{ top: sheetAnchor.top, right: sheetAnchor.right }}
        >
          <PatrolPanel
            key={sn}
            sn={sn}
            sensors={sensors}
            reports={patrolReports}
            runs={patrol.runs}
            runsLoad={patrol.runsLoad}
            runsError={patrol.runsError}
            onZonesSaved={patrol.reloadPlan}
            onOpenReport={patrol.openReport}
          />
        </div>
      , document.body)}

      {/* Patrol report: a full-screen dialog (portaled by itself) over the panel, which stays
          open behind it. While it is open the map shows the selected run's checkpoints. */}
      {experimental && patrol.reportRun !== null && (
        <PatrolReport
          sn={sn}
          runs={patrol.runs}
          runsLoad={patrol.runsLoad}
          runsError={patrol.runsError}
          runId={patrol.reportRun}
          out={patrolActive}
          zoneName={patrolZoneName}
          onSelectRun={patrol.openReport}
          onClose={patrol.closeReport}
        />
      )}


      {/* Return-to-home keuze (zoals de OpenNova app): beëindigen of pauzeren + terug. */}
      {/* Veiligheidsstop: de maaier is al gestopt, dit vertelt alleen waarom. */}
      {safetyNotice && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setSafetyNotice(false)} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="flex justify-center mb-4">
              <div className="w-14 h-14 rounded-full flex items-center justify-center bg-red-500/15">
                <AlertTriangle className="w-7 h-7 text-red-400" />
              </div>
            </div>
            <p className="text-center text-white font-medium text-lg leading-snug mb-2">
              {t('controls.safetyStopTitle', 'Automatisch gestopt')}
            </p>
            <p className="text-center text-gray-400 text-sm mb-6">
              {t('controls.safetyStopBody',
                'De maaier meldde na het hervatten dat hij buiten de kaart reed. Hij is gestopt en de storing is gewist. Zet hem terug in het maaigebied en start opnieuw.')}
            </p>
            <button
              onClick={() => setSafetyNotice(false)}
              className="w-full py-2.5 bg-white/10 hover:bg-white/15 text-gray-300 text-sm font-medium rounded-xl transition-colors"
            >
              {t('common.close', 'Sluiten')}
            </button>
          </div>
        </div>,
        document.body,
      )}

      {/* Maaihoogte wijkt af van wat je hebt ingesteld: doorgaan of stoppen. */}
      {heightMismatch && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setHeightMismatch(null)} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="flex justify-center mb-4">
              <div className="w-14 h-14 rounded-full flex items-center justify-center bg-amber-500/15">
                <AlertTriangle className="w-7 h-7 text-amber-300" />
              </div>
            </div>
            <p className="text-center text-white font-medium text-lg leading-snug mb-2">
              {t('controls.heightMismatchTitle', 'Maaihoogte wijkt af')}
            </p>
            <p className="text-center text-gray-400 text-sm mb-6">
              {t('controls.heightMismatchBody',
                'Je hebt {{expected}} cm ingesteld, maar de maaier maait op {{actual}} cm.')
                .replace('{{expected}}', String(heightMismatch.expected))
                .replace('{{actual}}', String(heightMismatch.actual))}
            </p>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => {
                  setHeightMismatch(null);
                  void send({ stop_navigation: { cmd_num: nextCmdNum() } }, t('controls.stop'));
                }}
                className="py-2.5 bg-red-600 hover:bg-red-500 text-white text-sm font-medium rounded-xl transition-colors"
              >
                {t('controls.stop', 'Stoppen')}
              </button>
              <button
                onClick={() => setHeightMismatch(null)}
                className="py-2.5 bg-white/10 hover:bg-white/15 text-gray-300 text-sm font-medium rounded-xl transition-colors"
              >
                {t('controls.continueAnyway', 'Toch doorgaan')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {returnReason.visible && (
        <ReturnReasonModal
          reason={returnReason.reason}
          online={online || demoActive}
          busy={busy}
          onResume={() => { returnReason.close(); void handleResume(); }}
          onClose={returnReason.close}
        />
      )}

      {/* Confirm — één opmaak voor Stop, lange-pauze Hervat en Sessie beëindigen.
          Vervangt window.confirm, dat een systeemdialoog van de browser toonde
          met de tekst hardcoded in het Engels. */}
      {confirmSpec && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => settleConfirm(false)} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="flex justify-center mb-4">
              <div className={`w-14 h-14 rounded-full flex items-center justify-center ${
                confirmSpec.tone === 'danger' ? 'bg-red-500/15' : 'bg-amber-500/15'}`}>
                <confirmSpec.icon className={`w-7 h-7 ${
                  confirmSpec.tone === 'danger' ? 'text-red-400' : 'text-amber-300'}`} />
              </div>
            </div>
            <p className="text-center text-white font-medium text-lg leading-snug mb-2">
              {confirmSpec.title}
            </p>
            <p className="text-center text-gray-400 text-sm mb-6">
              {confirmSpec.body}
            </p>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => settleConfirm(true)}
                className={`py-2.5 text-white text-sm font-medium rounded-xl transition-colors ${
                  confirmSpec.tone === 'danger'
                    ? 'bg-red-600 hover:bg-red-500'
                    : 'bg-amber-600 hover:bg-amber-500'}`}
              >
                {confirmSpec.confirmLabel}
              </button>
              <button
                onClick={() => settleConfirm(false)}
                className="py-2.5 bg-white/10 hover:bg-white/15 text-gray-300 text-sm font-medium rounded-xl transition-colors"
              >
                {t('common.cancel', 'Annuleren')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {showReturnDialog && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setShowReturnDialog(false)} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="flex justify-center mb-4">
              <div className="w-14 h-14 rounded-full flex items-center justify-center bg-yellow-500/15">
                <Home className="w-7 h-7 text-yellow-300" />
              </div>
            </div>
            <p className="text-center text-white font-medium text-lg leading-snug mb-2">
              {t('controls.returnHome', 'Naar het laadstation')}
            </p>
            <p className="text-center text-gray-400 text-sm mb-6">
              {t('controls.returnHomeDesc', 'Hoe moet de maaier terugkeren?')}
            </p>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => { void endTaskAndReturn(); }}
                className="py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium rounded-xl transition-colors"
              >
                {t('controls.endTaskReturn', 'Taak beëindigen & terug')}
              </button>
              <button
                onClick={() => { void pauseAndReturn(); }}
                className="py-2.5 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-xl transition-colors"
              >
                {t('controls.pauseTaskReturn', 'Taak pauzeren & terug')}
              </button>
              <button
                onClick={() => setShowReturnDialog(false)}
                className="py-2.5 bg-white/10 hover:bg-white/15 text-gray-300 text-sm font-medium rounded-xl transition-colors"
              >
                {t('common.cancel', 'Annuleren')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* Re-anchor wizard — post-restore frame re-anchoring (mirrors app). */}
      {showReanchor && firmwareSupported && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setShowReanchor(false)} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-5 max-h-[90vh] overflow-y-auto">
            <ReanchorWizard
              sn={sn}
              online={online}
              sensors={sensors}
              onClose={() => setShowReanchor(false)}
            />
          </div>
        </div>,
        document.body,
      )}

      {/* Manual control (joystick + blade) — mirrors the app JoystickScreen. */}
      {showManualControl && createPortal(
        <div
          className="fixed z-[99999] w-max max-w-[92vw] bg-gray-900/95 backdrop-blur border border-gray-700/60 rounded-2xl shadow-2xl"
          style={{ left: mcPos.x, top: mcPos.y }}
        >
          {/* Drag handle header */}
          <div
            className="flex items-center gap-2 px-3 py-2 cursor-move select-none border-b border-gray-700/60 touch-none"
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).closest('button')) return;
              mcDragRef.current = { ox: e.clientX - mcPos.x, oy: e.clientY - mcPos.y };
              e.preventDefault();
            }}
            title={t('controls.dragWindow', 'Sleep om te verplaatsen')}
          >
            <Move className="w-4 h-4 text-sky-400 shrink-0" />
            <span className="text-xs font-semibold text-gray-200">{t('controls.manualControl', 'Handmatige besturing')}</span>
            <button
              onClick={() => setShowManualControl(false)}
              className="ml-auto p-1 rounded text-gray-400 hover:text-red-400 hover:bg-gray-700/60 transition-colors"
              title={t('common.close', 'Close')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="p-4">
            <ManualControlPanel sn={sn} online={online} sensors={sensors} />
          </div>
        </div>,
        document.body,
      )}

      {/* Rain forecast confirmation — mirrors the app StartMowSheet rain modal.
          Shown when rain is forecast within ~3h of a manual start/resume. */}
      {rainPrompt && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={cancelRainStart} />
          <div className="relative bg-gray-900 border border-gray-700/50 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="flex justify-center mb-4">
              <div className="w-14 h-14 rounded-full flex items-center justify-center bg-sky-500/15">
                <CloudRain className="w-7 h-7 text-sky-300" />
              </div>
            </div>
            <p className="text-center text-white font-medium text-lg leading-snug mb-2">
              {t('rain.warningTitle', 'Regen voorspeld')}
            </p>
            <p className="text-center text-gray-400 text-sm mb-5">
              {t('rain.warningDesc', {
                time: new Date(rainPrompt.atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                mm: rainPrompt.mm.toFixed(1),
                prob: String(rainPrompt.prob),
                defaultValue: `Regen rond {{time}} ({{mm}} mm, {{prob}}%). Toch maaien?`,
              })}
            </p>
            <label className="flex items-start gap-3 mb-6 px-1 cursor-pointer">
              <input
                type="checkbox"
                checked={rainIgnoreToggle}
                onChange={e => setRainIgnoreToggle(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-emerald-500"
              />
              <span className="text-sm text-gray-300">
                {t('rain.ignoreSession', 'Negeer regen deze sessie')}
                <span className="block text-xs text-gray-500">
                  {t('rain.ignoreSessionHint', 'De maaier pauzeert dan niet automatisch bij regen tot deze sessie eindigt.')}
                </span>
              </span>
            </label>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => { void confirmRainStart(); }}
                className="py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium rounded-xl transition-colors"
              >
                {t('controls.startMowing', 'Start maaien')}
              </button>
              <button
                onClick={cancelRainStart}
                className="py-2.5 bg-white/10 hover:bg-white/15 text-gray-300 text-sm font-medium rounded-xl transition-colors"
              >
                {t('common.cancel', 'Annuleren')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
