// server/src/services/patrolRoute.ts
/**
 * Night patrol route: checkpoints on a grid over each chosen zone (the area
 * centroid per square, GH #180). The mower drives them with nav2 (blades
 * off) and re-checks every point against its own zone files, so a point that lands wrong is skipped
 * there, never driven. Pure: no DB, no MQTT.
 * Design: docs/superpowers/specs/2026-10-14-night-patrol-design.md
 */
import { pointInPolygon, type XY } from '../maps/editGeometry.js';

/**
 * How far a checkpoint keeps from every border edge. Hedge overhang and pool
 * edges were occupied costmap cells at 0.6 m (first live patrol, 2026-10-15)
 * and the old 1.0 m border walk still kept some points 0.8 m from an edge; the
 * grid patrol covers the middle of the zone, so a checkpoint near the border
 * is simply dropped (GH #180).
 */
export const PATROL_INSET_M = 1.5;
/**
 * A checkpoint keeps this much from every recorded obstacle of its zone (the
 * trampoline, the pond, a tree). A checkpoint in one is a goal nav2 refuses
 * (live LFIN2230700238, 2026-10-18).
 */
export const PATROL_OBSTACLE_CLEAR_M = 0.8;
/** The mower refuses more (extended_commands.py PATROL_MAX_POINTS). */
export const PATROL_MAX_POINTS = 60;
/** The mower's own bound for patrol points (research/extended_commands.py validate_patrol_params). */
export const PATROL_MAX_COORD_M = 500;

export interface PatrolZone { zone: string; points: Array<[number, number]> }

function segDist(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

export function distToBoundary(p: XY, poly: XY[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) d = Math.min(d, segDist(p, poly[i], poly[(i + 1) % poly.length]));
  return d;
}

/** The part of `poly` inside the axis-aligned square [x0,x1] x [y0,y1] (Sutherland-Hodgman). */
function clipToSquare(poly: XY[], x0: number, y0: number, x1: number, y1: number): XY[] {
  const edges: Array<{ inside: (p: XY) => boolean; cut: (a: XY, b: XY) => XY }> = [
    { inside: p => p.x >= x0, cut: (a, b) => ({ x: x0, y: a.y + (b.y - a.y) * (x0 - a.x) / (b.x - a.x) }) },
    { inside: p => p.x <= x1, cut: (a, b) => ({ x: x1, y: a.y + (b.y - a.y) * (x1 - a.x) / (b.x - a.x) }) },
    { inside: p => p.y >= y0, cut: (a, b) => ({ x: a.x + (b.x - a.x) * (y0 - a.y) / (b.y - a.y), y: y0 }) },
    { inside: p => p.y <= y1, cut: (a, b) => ({ x: a.x + (b.x - a.x) * (y1 - a.y) / (b.y - a.y), y: y1 }) },
  ];
  let out = poly;
  for (const { inside, cut } of edges) {
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i], prev = input[(i + input.length - 1) % input.length];
      if (inside(cur)) {
        if (!inside(prev)) out.push(cut(prev, cur));
        out.push(cur);
      } else if (inside(prev)) out.push(cut(prev, cur));
    }
    if (out.length === 0) break;
  }
  return out;
}

/** Area centroid of a simple polygon, or null when it has no area. */
function areaCentroid(poly: XY[]): XY | null {
  let a2 = 0, cx = 0, cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const cross = p.x * q.y - q.x * p.y;
    a2 += cross; cx += (p.x + q.x) * cross; cy += (p.y + q.y) * cross;
  }
  return Math.abs(a2) < 1e-9 ? null : { x: cx / (3 * a2), y: cy / (3 * a2) };
}

/** The most grid cells one zone may be cut into: a bound, so a huge polygon never stalls the server. */
const PATROL_MAX_CELLS = 40000;

/**
 * Cut the zone into `cellM` squares on a grid anchored at the map origin and
 * take the area centroid of the zone inside each square. A centroid is kept
 * only when it lies inside the zone (a concave bite can put it outside) and at
 * least `clearM` from every edge, so a point near the border or in a narrow
 * neck is dropped. A zone with no such point gets its own area centroid when
 * that one qualifies, so a small garden still has a checkpoint.
 * `cellM` must be at least 2 m; a smaller or non-numeric cell, or a zone that
 * would need more than PATROL_MAX_CELLS cells, plans nothing.
 */
export function patrolCheckpoints(poly: XY[], cellM = 10, clearM = PATROL_INSET_M): XY[] {
  if (poly.length < 3 || !(cellM >= 2)) return [];
  const xs = poly.map(p => p.x), ys = poly.map(p => p.y);
  const i0 = Math.floor(Math.min(...xs) / cellM), i1 = Math.floor(Math.max(...xs) / cellM);
  const j0 = Math.floor(Math.min(...ys) / cellM), j1 = Math.floor(Math.max(...ys) / cellM);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > PATROL_MAX_CELLS) return [];
  const usable = (c: XY | null): c is XY => c !== null && pointInPolygon(c, poly) && distToBoundary(c, poly) >= clearM;
  const out: XY[] = [];
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const c = areaCentroid(clipToSquare(poly, i * cellM, j * cellM, (i + 1) * cellM, (j + 1) * cellM));
      if (usable(c)) out.push(c);
    }
  }
  if (out.length === 0) {
    const whole = areaCentroid(poly);
    if (usable(whole)) out.push(whole);
  }
  return out;
}

/** Not in any obstacle and at least `clearM` from each of them. */
export function clearOfObstacles(p: XY, obstacles: XY[][], clearM = PATROL_OBSTACLE_CLEAR_M): boolean {
  return obstacles.every(o => !pointInPolygon(p, o) && distToBoundary(p, o) >= clearM);
}

/** The recorded obstacles per zone: mapN_M_obstacle rows with a usable polygon. */
export function obstaclesByZone(rows: Array<{ canonical_name: string | null; map_area: string | null }>): Map<string, XY[][]> {
  const out = new Map<string, XY[][]>();
  for (const r of rows) {
    const zone = r.canonical_name?.match(/^(map\d+)_\d+_obstacle$/)?.[1];
    if (!zone || !r.map_area) continue;
    try {
      const poly = JSON.parse(r.map_area) as XY[];
      if (Array.isArray(poly) && poly.length >= 3 && poly.every(p => p != null && Number.isFinite(p.x) && Number.isFinite(p.y))) {
        out.set(zone, [...(out.get(zone) ?? []), poly]);
      }
    } catch { /* a broken obstacle row is skipped */ }
  }
  return out;
}

/** The zone the dock stands in, or beside within 2 m (the anchor can sit just outside). */
function dockZone(polys: Map<string, XY[]>, dock: XY | null): string | null {
  if (!dock) return null;
  let best: { d: number; zone: string } | null = null;
  for (const [zone, poly] of polys) {
    const d = pointInPolygon(dock, poly) ? 0 : distToBoundary(dock, poly);
    if (d <= 2 && (!best || d < best.d)) best = { d, zone };
  }
  return best?.zone ?? null;
}

/**
 * The plan for the chosen zones: the dock's zone first, then the rest by
 * slot. No choice, or a choice of only zones that no longer exist, means the
 * dock's zone only. Above `maxPoints` every zone is thinned by the same
 * stride, so a big garden still gets checkpoints all round.
 * At most `maxPoints` zones are planned (the dock's zone survives that cut).
 * A cap below 1, or a cell below 2 m or NaN, plans nothing. A zone with a
 * vertex beyond PATROL_MAX_COORD_M is skipped whole.
 */
export function buildPatrolZones(
  rows: Array<{ canonical_name: string | null; map_area: string | null }>,
  wanted: string[], spacingM: number, dock: XY | null, maxPoints = PATROL_MAX_POINTS,
  obstacleRows: Array<{ canonical_name: string | null; map_area: string | null }> = [],
): PatrolZone[] {
  const obstacles = obstaclesByZone(obstacleRows);
  if (maxPoints < 1) return [];
  if (!(spacingM >= 2)) return [];
  const polys = new Map<string, XY[]>();
  const existing = new Set<string>();   // every zone with a row, usable polygon or not
  for (const r of rows) {
    const zone = r.canonical_name?.match(/^map\d+$/)?.[0];
    if (zone) existing.add(zone);
    // The rows come newest first (mapRepo.findWorkMaps): the first usable row
    // of a zone wins, as everywhere else.
    if (!zone || !r.map_area || polys.has(zone)) continue;
    try {
      const poly = JSON.parse(r.map_area) as XY[];
      const ok = Array.isArray(poly) && poly.length >= 3
        && poly.every(p => p != null && Number.isFinite(p.x) && Number.isFinite(p.y)
          && Math.abs(p.x) <= PATROL_MAX_COORD_M && Math.abs(p.y) <= PATROL_MAX_COORD_M);
      if (ok) polys.set(zone, poly);
    } catch { /* a broken polygon row is skipped */ }
  }
  const home = dockZone(polys, dock);
  // A saved choice outlives the zones: a slot deleted since is no choice, so a
  // choice of only deleted zones is the dock's zone, like an empty one. A zone
  // that exists but has no usable polygon stays chosen and plans nothing (the
  // start is refused, the card shows it ticked) instead of being swapped.
  const picked = wanted.filter(z => existing.has(z));
  const chosen = [...new Set(picked.length ? picked : home ? [home] : [])].filter(z => polys.has(z));
  const slot = (z: string) => Number(z.slice(3));
  chosen.sort((a, b) => (a === home ? -1 : b === home ? 1 : slot(a) - slot(b)));
  // At most maxPoints zones: the dock's zone sorts first, so it survives the cut.
  const zones = chosen.slice(0, maxPoints).map(zone => ({
    zone, pts: patrolCheckpoints(polys.get(zone)!, spacingM).filter(p => clearOfObstacles(p, obstacles.get(zone) ?? [])),
  }));
  const kept = (stride: number) => zones.reduce((n, z) => n + Math.ceil(z.pts.length / stride), 0);
  let stride = 1;
  while (kept(stride) > maxPoints) stride++;
  return zones
    .map(z => ({
      zone: z.zone,
      points: z.pts.filter((_, i) => i % stride === 0)
        .map(p => [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100] as [number, number]),
    }))
    .filter(z => z.points.length > 0);
}
