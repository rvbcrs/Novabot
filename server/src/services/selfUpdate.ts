/**
 * "Update now" from the dashboard.
 *
 * A container cannot replace itself: the process doing the update would stop
 * itself halfway. So the server starts a short-lived helper container
 * (docker:cli) that runs `docker compose pull` + `up -d` for the OpenNova
 * services of its own compose project, with the same compose file, and
 * removes itself afterwards. Compose recreates the container with the new
 * image and exactly the old settings.
 *
 * It needs /var/run/docker.sock mounted into the container this runs in, which
 * gives control over Docker on the host. So it runs in the opennova-mdns
 * sidecar (updaterServer.ts), not in the server that faces the network and
 * runs Remote Support; the server asks for it through updaterClient.ts. An
 * older install with the socket in the main container still works there.
 * Without the mount, or for an install that is not a compose project, the
 * dashboard keeps its terminal instructions.
 * Only services running an rvbcrs/opennova image are touched, never other
 * services that share the project.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DOCKER_SOCKET = '/var/run/docker.sock';
/** Pinned: a moving tag could change what runs with the Docker socket. */
export const HELPER_IMAGE = { name: 'docker', tag: '27.5.1-cli' };
const OPENNOVA_IMAGE = /^(docker\.io\/)?rvbcrs\/opennova(:|@|$)/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
// Names that end up in the helper's shell command: compose's own character set.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export type DockerCall = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** HTTP over a unix socket, JSON in and out: the Docker Engine API, and the sidecar. */
export const unixRequest = (socketPath: string, timeoutMs: number): DockerCall => (method, apiPath, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = http.request({
    socketPath, path: apiPath, method,
    headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
  }, res => {
    const chunks: Buffer[] = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if ((res.statusCode ?? 500) >= 400) { reject(new Error(`docker ${method} ${apiPath}: ${res.statusCode} ${text.slice(0, 200)}`)); return; }
      // A pull streams one JSON object per line; an error can sit in any of them.
      const lines = text.split('\n').filter(Boolean);
      const failed = lines.map(l => { try { return JSON.parse(l) as { error?: string }; } catch { return null; } }).find(o => o?.error);
      if (failed) { reject(new Error(failed.error)); return; }
      try { resolve(lines.length === 1 ? JSON.parse(lines[0]) : lines.length ? lines.map(l => JSON.parse(l)) : {}); } catch { resolve(text); }
    });
  });
  req.on('error', reject);
  req.setTimeout(timeoutMs, () => req.destroy(new Error('docker request timed out')));
  if (payload) req.write(payload);
  req.end();
});

export const dockerRequest = unixRequest(DOCKER_SOCKET, 300_000);

export interface SelfUpdateDeps {
  docker: DockerCall;
  socketExists: () => boolean;
  mountinfo: () => string;
  hostname: () => string;
}

const realDeps: SelfUpdateDeps = {
  docker: dockerRequest,
  socketExists: () => fs.existsSync(DOCKER_SOCKET),
  mountinfo: () => { try { return fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return ''; } },
  hostname: () => os.hostname(),
};

/** This container's id: the /etc/hostname bind mount names it, also under
 *  network_mode host where the hostname is the machine's. */
export function ownContainerId(mountinfo: string, hostname: string): string | null {
  const m = mountinfo.match(/\/containers\/([0-9a-f]{64})\//);
  if (m) return m[1];
  return /^[0-9a-f]{12}$/.test(hostname) ? hostname : null;
}

interface Plan { project: string; workdir: string; configFiles: string[]; services: string[]; socket: string }

/** The OpenNova image reference of a container: the name it was created with,
 *  or for a container created from an image id (Container Studio does that)
 *  the image's own tags and digests. Null when it is not OpenNova's. */
async function openNovaRef(d: SelfUpdateDeps, name: string | undefined, imageId: string | undefined): Promise<string | null> {
  if (name && OPENNOVA_IMAGE.test(name)) return name;
  if (!imageId || !IMAGE_ID.test(imageId)) return null;
  try {
    const image = await d.docker('GET', `/images/${imageId}/json`) as { RepoTags?: string[] | null; RepoDigests?: string[] | null };
    return [...(image.RepoTags ?? []), ...(image.RepoDigests ?? [])].find(r => OPENNOVA_IMAGE.test(r)) ?? null;
  } catch {
    return null;
  }
}

async function planUpdate(d: SelfUpdateDeps): Promise<{ plan?: Plan; reason?: string }> {
  if (!d.socketExists()) return { reason: 'no_socket' };
  const id = ownContainerId(d.mountinfo(), d.hostname());
  if (!id) return { reason: 'unknown_container' };
  const self = await d.docker('GET', `/containers/${id}/json`) as {
    Config?: { Labels?: Record<string, string> }; Mounts?: Array<{ Source?: string; Destination?: string }>;
  };
  const labels = self.Config?.Labels ?? {};
  const project = labels['com.docker.compose.project'];
  const workdir = labels['com.docker.compose.project.working_dir'];
  const configFiles = (labels['com.docker.compose.project.config_files'] ?? '').split(',').map(f => f.trim()).filter(Boolean);
  if (!project || !workdir || !configFiles.length) return { reason: 'not_compose' };
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
  const containers = await d.docker('GET', `/containers/json?all=1&filters=${filters}`) as Array<{ Image?: string; ImageID?: string; Labels?: Record<string, string> }>;
  const ours = await Promise.all(containers.map(async c => await openNovaRef(d, c.Image, c.ImageID) ? c.Labels?.['com.docker.compose.service'] ?? '' : ''));
  const services = [...new Set(ours)].filter(Boolean).sort();
  if (!services.length) return { reason: 'not_compose' };
  // The helper mounts the socket from where it is on the host, which need not be
  // /var/run/docker.sock (Container Studio: /var/run/container-studio/docker.sock).
  const socket = self.Mounts?.find(m => m.Destination === DOCKER_SOCKET)?.Source || DOCKER_SOCKET;
  return { plan: { project, workdir, configFiles, services, socket } };
}

export async function selfUpdateStatus(d: SelfUpdateDeps = realDeps): Promise<{ available: boolean; reason?: string }> {
  try {
    const { plan, reason } = await planUpdate(d);
    return plan ? { available: true } : { available: false, reason };
  } catch {
    return { available: false, reason: 'docker_error' };
  }
}

/** The tag of an image reference as a compose file writes it: "rvbcrs/opennova:beta"
 *  is "beta", no tag is "latest". */
function imageTag(ref: string): string {
  const name = ref.split('@')[0];
  const colon = name.lastIndexOf(':');
  // A colon before the last slash is a registry port ("localhost:5000/opennova"), not a tag.
  return colon > name.lastIndexOf('/') ? name.slice(colon + 1) || 'latest' : 'latest';
}

const REPO_DIGEST = /@(sha256:[0-9a-f]{64})$/;

/** The registry digest of an image, from the first of its RepoDigests; null for an
 *  image that never came from a registry (a local build) or that cannot be inspected. */
async function repoDigest(d: SelfUpdateDeps, imageId: string | undefined): Promise<string | null> {
  if (!imageId || !IMAGE_ID.test(imageId)) return null;
  try {
    const image = await d.docker('GET', `/images/${imageId}/json`) as { RepoDigests?: string[] | null };
    return REPO_DIGEST.exec(image.RepoDigests?.[0] ?? '')?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The project's OpenNova container that is not `own`; `own` when there is none. */
async function serverContainerId(d: SelfUpdateDeps, own: string): Promise<string> {
  const self = await d.docker('GET', `/containers/${own}/json`) as { Config?: { Labels?: Record<string, string> } };
  const project = self.Config?.Labels?.['com.docker.compose.project'];
  if (!project) return own;
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
  const containers = await d.docker('GET', `/containers/json?filters=${filters}`) as Array<{ Id?: string; Image?: string; ImageID?: string }>;
  for (const c of containers) {
    if (c.Id && c.Id !== own && await openNovaRef(d, c.Image, c.ImageID)) return c.Id;
  }
  return own;
}

/**
 * The image this server runs: the tag from the name its container was started
 * with, the digest from the image the container was created from. The digest is
 * looked up by that image id, never by the name: after a `docker compose pull`
 * the name already points at the new image while this container still runs the
 * old one. Null when Docker cannot be asked (no socket, unknown container, API
 * error): the cases where selfUpdateStatus reports "unavailable".
 * The sidecar asks for 'server': the other OpenNova container of its project,
 * which can run another tag than the sidecar itself.
 */
export async function runningImage(d: SelfUpdateDeps = realDeps, of: 'self' | 'server' = 'self'): Promise<{ tag: string; digest: string | null } | null> {
  try {
    if (!d.socketExists()) return null;
    const own = ownContainerId(d.mountinfo(), d.hostname());
    if (!own) return null;
    const id = of === 'server' ? await serverContainerId(d, own) : own;
    const self = await d.docker('GET', `/containers/${id}/json`) as { Image?: string; Config?: { Image?: string } };
    // Created from an image id (Container Studio): the tag comes from the image.
    const created = self.Config?.Image;
    const name = created && IMAGE_ID.test(created) ? await openNovaRef(d, undefined, created) ?? created : created;
    if (!name) return null;
    return { tag: imageTag(name), digest: await repoDigest(d, self.Image) };
  } catch {
    return null;
  }
}

let running = false;

/** Start the helper that pulls the new image and recreates the OpenNova
 *  services. Returns as soon as the helper runs; this server stops shortly
 *  after, when compose replaces it. */
export async function startSelfUpdate(d: SelfUpdateDeps = realDeps): Promise<{ ok: boolean; error?: string }> {
  if (running) return { ok: false, error: 'update already running' };
  running = true;
  // Stays set after a start: this server is replaced within seconds, and a
  // second click must not start a second helper racing the first.
  const fail = (error?: string) => { running = false; return { ok: false, error }; };
  try {
    const { plan, reason } = await planUpdate(d);
    if (!plan) return fail(reason);
    if (![plan.project, ...plan.services].every(n => SAFE_NAME.test(n))) return fail('unexpected compose name');
    await d.docker('POST', `/images/create?fromImage=${HELPER_IMAGE.name}&tag=${HELPER_IMAGE.tag}`);
    const services = plan.services.join(' ');
    // Paths travel as environment variables, never through the shell. The
    // short sleep lets this server answer the request before it is replaced.
    // --force-recreate: a pinned tag or :beta may pull nothing new, and the
    // dashboard waits for the restart either way.
    const script = `sleep 3 && docker compose pull ${services} && docker compose up -d --no-deps --force-recreate ${services}`;
    const dirs = [...new Set([plan.workdir, ...plan.configFiles.map(f => path.dirname(f))])];
    const created = await d.docker('POST', `/containers/create?name=opennova-updater-${Date.now()}`, {
      Image: `${HELPER_IMAGE.name}:${HELPER_IMAGE.tag}`,
      Cmd: ['sh', '-c', script],
      Env: [`COMPOSE_PROJECT_NAME=${plan.project}`, `COMPOSE_FILE=${plan.configFiles.join(':')}`],
      WorkingDir: plan.workdir,
      Labels: { 'opennova.role': 'updater' },
      HostConfig: { AutoRemove: true, Binds: [`${plan.socket}:${DOCKER_SOCKET}`, ...dirs.map(p => `${p}:${p}`)] },
    }) as { Id: string };
    await d.docker('POST', `/containers/${created.Id}/start`);
    console.log(`[UPDATE] helper started for ${plan.project}: ${services}`);
    return { ok: true };
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** Tests only. */
export function _resetSelfUpdate(): void {
  running = false;
}
