/**
 * "Update now" through the sidecar: the sidecar holds the Docker socket, the
 * server only reaches three fixed requests on a unix socket they share. A
 * real server and client talk over a real socket here; only Docker is fake.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { _resetSelfUpdate, unixRequest, type DockerCall, type SelfUpdateDeps } from '../../services/selfUpdate.js';
import { startUpdater } from '../../services/updaterServer.js';
import { applyUpdate, serverImage, updateStatus } from '../../services/updaterClient.js';

const SIDECAR = 'a'.repeat(64);
const SERVER = 'b'.repeat(64);
const SIDECAR_IMAGE = `sha256:${'1'.repeat(64)}`;
const SERVER_IMAGE = `sha256:${'2'.repeat(64)}`;
const DIGEST = `sha256:${'3'.repeat(64)}`;
const labels = (service: string) => ({
  'com.docker.compose.project': 'opennova', 'com.docker.compose.service': service,
  'com.docker.compose.project.working_dir': '/srv/opennova',
  'com.docker.compose.project.config_files': '/srv/opennova/docker-compose.yml',
});

let dir: string, socket: string, server: http.Server | null;
let calls: Array<{ method: string; path: string; body?: unknown }>;

const docker: DockerCall = async (method, p, body) => {
  calls.push({ method, path: p, body });
  if (p === `/containers/${SIDECAR}/json`) return { Image: SIDECAR_IMAGE, Config: { Image: 'rvbcrs/opennova:latest', Labels: labels('opennova-mdns') } };
  if (p === `/containers/${SERVER}/json`) return { Image: SERVER_IMAGE, Config: { Image: 'rvbcrs/opennova:beta', Labels: labels('opennova') } };
  if (p.startsWith('/containers/json')) {
    return [
      { Id: 'c'.repeat(64), Image: 'homeassistant/home-assistant:stable', Labels: labels('homeassistant') },
      { Id: SIDECAR, Image: 'rvbcrs/opennova:latest', Labels: labels('opennova-mdns') },
      { Id: SERVER, Image: 'rvbcrs/opennova:beta', Labels: labels('opennova') },
    ];
  }
  if (p === `/images/${SERVER_IMAGE}/json`) return { RepoDigests: [`rvbcrs/opennova@${DIGEST}`] };
  if (p.startsWith('/containers/create')) return { Id: 'helper1' };
  return {};
};
const sidecar: SelfUpdateDeps = {
  docker, socketExists: () => true, hostname: () => 'nas',
  mountinfo: () => `1470 1452 254:1 /docker/containers/${SIDECAR}/hostname /etc/hostname rw - ext4 /dev/vda1 rw`,
};
/** The server container itself: no Docker socket. */
const noDocker: SelfUpdateDeps = {
  docker: async () => { throw new Error('the server must not reach Docker'); },
  socketExists: () => false, mountinfo: () => '', hostname: () => 'nas',
};

beforeEach(() => {
  _resetSelfUpdate(); calls = []; server = null;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-')); socket = path.join(dir, 'u.sock');
});
afterEach(async () => {
  if (server) await new Promise(r => server!.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('through the sidecar', () => {
  beforeEach(async () => { server = await startUpdater(socket, sidecar); expect(server).not.toBeNull(); });

  it('the server learns that updating works, without a Docker socket of its own', async () => {
    expect(await updateStatus(socket, noDocker)).toEqual({ available: true });
  });

  it('reports the image of the server container, not of the sidecar', async () => {
    // Someone who switched only the main service to :beta is on the beta channel.
    expect(await serverImage(socket, noDocker)).toEqual({ tag: 'beta', digest: DIGEST });
  });

  it('updates both OpenNova services and nothing else in the project', async () => {
    expect(await applyUpdate(socket, noDocker)).toEqual({ ok: true });
    const create = calls.find(c => c.path.startsWith('/containers/create'))!.body as { Cmd: string[] };
    expect(create.Cmd.join(' ')).toContain('pull opennova opennova-mdns');
    expect(create.Cmd.join(' ')).not.toContain('homeassistant');
    // The refusal of a second click travels back as an answer, not as an exception.
    expect(await applyUpdate(socket, noDocker)).toEqual({ ok: false, error: 'update already running' });
  });

  it('takes no parameters and knows no other request', async () => {
    const ask = unixRequest(socket, 2000);
    for (const [method, p] of [['GET', '/update'], ['POST', '/status'], ['GET', '/containers/json'], ['POST', '/containers/create'], ['POST', '/update?image=evil'], ['GET', '/constructor']]) {
      await expect(ask(method, p), `${method} ${p}`).rejects.toThrow('404');
    }
    expect(calls).toEqual([]);
    await ask('POST', '/update', { image: 'evil/image', services: ['homeassistant'] });
    expect(JSON.stringify(calls)).not.toContain('evil');
  });
});

describe('without a working sidecar', () => {
  const own: SelfUpdateDeps = { ...sidecar };

  it('an install with the Docker socket in the main container keeps working', async () => {
    expect(await updateStatus(socket, own)).toEqual({ available: true });
    expect(await applyUpdate(socket, own)).toEqual({ ok: true });
  });

  it('neither sidecar nor socket: the terminal instructions stay', async () => {
    expect(await updateStatus(socket, noDocker)).toEqual({ available: false, reason: 'no_socket' });
    expect((await applyUpdate(socket, noDocker)).ok).toBe(false);
    expect(await serverImage(socket, noDocker)).toBeNull();
  });

  it('a socket file left behind by a stopped sidecar counts as no sidecar, and a new one takes it over', async () => {
    // A killed process leaves its socket file; closing a server would remove it.
    const { spawnSync } = await import('node:child_process');
    spawnSync(process.execPath, ['-e', `require('http').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(fs.existsSync(socket)).toBe(true);
    expect(await updateStatus(socket, noDocker)).toEqual({ available: false, reason: 'no_socket' });
    server = await startUpdater(socket, sidecar);
    expect(await updateStatus(socket, noDocker)).toEqual({ available: true });
  });
});

describe('startUpdater', () => {
  it('does nothing without the Docker socket or without the shared volume', async () => {
    expect(await startUpdater(socket, noDocker)).toBeNull();
    expect(await startUpdater(path.join(dir, 'missing', 'u.sock'), sidecar)).toBeNull();
  });

  it('a socket path it cannot take leaves the mDNS half alone', async () => {
    fs.mkdirSync(socket); fs.writeFileSync(path.join(socket, 'x'), '');
    expect(await startUpdater(socket, sidecar)).toBeNull();
  });
});
