/**
 * The updater half of the opennova-mdns sidecar. It holds the Docker socket so
 * the server does not have to: whoever gets into the server container (Remote
 * Support does, by design) can ask for an update and nothing more.
 *
 * It listens on a unix socket in a volume the two containers share, never on
 * the network, and answers three fixed requests. Query strings and bodies are
 * not read: what gets updated follows from this container's own compose
 * project. A named volume, because Docker Desktop does not carry unix sockets
 * over a folder shared with the host.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { runningImage, selfUpdateStatus, startSelfUpdate, type SelfUpdateDeps } from './selfUpdate.js';

const TAG = '[UPDATER]';
export const UPDATER_SOCKET = '/run/opennova/updater.sock';

/** Null when there is nothing to do here (no Docker socket, no shared volume) or
 *  the socket cannot be taken; never throws, the mDNS half must run on. */
export async function startUpdater(socketPath = UPDATER_SOCKET, d?: SelfUpdateDeps): Promise<http.Server | null> {
  const hasDocker = d ? d.socketExists() : fs.existsSync('/var/run/docker.sock');
  if (!hasDocker || !fs.existsSync(path.dirname(socketPath))) return null;
  const requests = new Map<string, () => Promise<unknown>>([
    ['GET /status', () => selfUpdateStatus(d)],
    ['GET /image', () => runningImage(d, 'server')],
    ['POST /update', () => startSelfUpdate(d)],
  ]);
  const server = http.createServer(async (req, res) => {
    req.resume();
    const run = requests.get(`${req.method} ${req.url}`);
    const body = run ? await run().catch((e: Error) => ({ ok: false, error: e.message })) : { error: 'unknown request' };
    res.writeHead(run ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  try {
    // A stopped sidecar leaves its socket file behind.
    fs.rmSync(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  } catch (e) {
    console.error(`${TAG} cannot listen on ${socketPath}: ${(e as Error).message}; "Update now" stays off`);
    return null;
  }
  console.log(`${TAG} ready: the dashboard can update OpenNova`);
  return server;
}
