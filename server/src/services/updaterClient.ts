/**
 * The server's side of "Update now": ask the opennova-mdns sidecar, which
 * holds the Docker socket (updaterServer.ts). Without a sidecar that answers,
 * fall back to a Docker socket in this container, as older installs have it.
 */
import { runningImage, selfUpdateStatus, startSelfUpdate, unixRequest, type SelfUpdateDeps } from './selfUpdate.js';
import { UPDATER_SOCKET } from './updaterServer.js';

type Status = Awaited<ReturnType<typeof selfUpdateStatus>>;

/** Null when no sidecar answers: no shared volume, not running, an older image. */
const ask = <T>(socketPath: string, request: string): Promise<T | null> =>
  unixRequest(socketPath, 10_000)('GET', request).then(r => r as T, () => null);

export async function updateStatus(socketPath = UPDATER_SOCKET, d?: SelfUpdateDeps): Promise<Status> {
  return await ask<Status>(socketPath, '/status') ?? selfUpdateStatus(d);
}

/** The image the server container runs; see runningImage. */
export async function serverImage(socketPath = UPDATER_SOCKET, d?: SelfUpdateDeps): ReturnType<typeof runningImage> {
  return await ask<Awaited<ReturnType<typeof runningImage>>>(socketPath, '/image') ?? runningImage(d);
}

export async function applyUpdate(socketPath = UPDATER_SOCKET, d?: SelfUpdateDeps): ReturnType<typeof startSelfUpdate> {
  if (!await ask<Status>(socketPath, '/status')) return startSelfUpdate(d);
  // The sidecar may have to pull the helper image before it answers. A failure
  // from here on is reported, never retried elsewhere: the update may be running.
  return unixRequest(socketPath, 300_000)('POST', '/update')
    .then(r => r as { ok: boolean; error?: string }, (e: Error) => ({ ok: false, error: e.message }));
}
