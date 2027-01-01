/**
 * The sidecar must be nothing but the mDNS advertiser and the updater.
 *
 * It runs with network_mode: host, next to the real server, from the same
 * image. If it ever pulled in index.ts it would open the database and bind
 * 80, 443 and 1883 on the host: exactly what the sidecar exists to avoid.
 * Running it in the suite would advertise a name on the developer's network,
 * so the property is checked on the source instead, where it is just as
 * definite.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { detectLanIp } from '../services/mdnsAdvertiser.js';

const src = readFileSync(path.resolve(__dirname, '../mdnsOnly.ts'), 'utf8');
const imports = [...src.matchAll(/^import\s.*?from\s+'([^']+)'/gm)].map(m => m[1]);

describe('mdnsOnly entry', () => {
  it('imports the advertiser and the updater, and the updater only Node itself', () => {
    expect(imports).toEqual(['./services/mdnsAdvertiser.js', './services/updaterServer.js']);
    // It holds the Docker socket: nothing else may come along with it.
    const importsOf = (f: string) => [...readFileSync(path.resolve(__dirname, '../services', f), 'utf8').matchAll(/^import\s.*?from\s+'([^']+)'/gm)].map(m => m[1]);
    expect(importsOf('updaterServer.ts').filter(i => !i.startsWith('node:'))).toEqual(['./selfUpdate.js']);
    expect(importsOf('selfUpdate.ts').filter(i => !i.startsWith('node:'))).toEqual([]);
  });

  it('never touches the server, the database or the broker', () => {
    for (const forbidden of ['./index', './db/', './mqtt/', 'express', 'aedes', 'better-sqlite3']) {
      expect(src).not.toContain(`from '${forbidden}`);
      expect(src).not.toContain(`import('${forbidden}`);
    }
  });

  it('is the target of the MDNS_ONLY branch in the entrypoint, before anything else starts', () => {
    const entry = readFileSync(path.resolve(__dirname, '../../../docker-entrypoint.sh'), 'utf8');
    const branch = entry.indexOf('MDNS_ONLY');
    expect(branch).toBeGreaterThan(-1);
    expect(entry.slice(branch)).toMatch(/exec node dist\/mdnsOnly\.js/);
    // nginx and dnsmasq are started further down; the sidecar must exec before them
    expect(branch).toBeLessThan(entry.indexOf('nginx'));
    expect(branch).toBeLessThan(entry.indexOf('dnsmasq'));
  });

  it.each(['docker-compose.yml', 'docker-compose.linux.yml'])('%s: the sidecar advertises and updates, the server has no Docker socket', file => {
    const compose = readFileSync(path.resolve(__dirname, '../../..', file), 'utf8');
    const i = compose.search(/^  opennova-mdns:$/m);
    expect(i).toBeGreaterThan(-1);
    const main = compose.slice(0, i), svc = compose.slice(i);
    expect(svc).toContain('network_mode: host');
    expect(svc).toContain('MDNS_ONLY: "true"');
    expect(svc).toContain('image: rvbcrs/opennova:latest');
    // on-failure would leave it stopped after a reboot: Docker stops it with a clean exit
    expect(svc).toContain('restart: unless-stopped');
    expect(main).toMatch(/ENABLE_MDNS: "false"/);
    expect(main).toMatch(/MDNS_SIDECAR: "true"/);
    // Only the sidecar controls Docker; they meet in one shared volume.
    expect(svc).toMatch(/^      - \/var\/run\/docker\.sock:\/var\/run\/docker\.sock$/m);
    expect(main).not.toContain('docker.sock');
    for (const part of [main, svc]) expect(part).toMatch(/^      - updater:\/run\/opennova( +#.*)?$/m);
    expect(svc).toMatch(/^volumes:\n  updater:$/m);
  });

  it('docker-compose.yml needs no address for the sidecar: it detects the LAN address itself', () => {
    const compose = readFileSync(path.resolve(__dirname, '../../../docker-compose.yml'), 'utf8');
    expect(compose.slice(compose.search(/^  opennova-mdns:$/m))).not.toContain('TARGET_IP');
  });
});

describe('detectLanIp', () => {
  const withIfaces = (ifaces: Record<string, { address: string; family: string; internal: boolean }[]>, fn: () => void) => {
    const orig = os.networkInterfaces;
    (os as { networkInterfaces: unknown }).networkInterfaces = () => ifaces;
    try { fn(); } finally { (os as { networkInterfaces: unknown }).networkInterfaces = orig; }
  };
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal });

  it('skips docker bridges even when they come first, by name and by range', () => {
    withIfaces({
      lo: [v4('127.0.0.1', true)],
      docker0: [v4('172.17.0.1')],
      'br-3f2a1c': [v4('172.18.0.1')],
      eth0: [v4('192.168.0.247')],
    }, () => expect(detectLanIp()).toBe('192.168.0.247'));
  });

  it('falls back to a 172.16/12 address only when nothing else is there', () => {
    withIfaces({ eth0: [v4('172.20.5.9')] }, () => expect(detectLanIp()).toBe('172.20.5.9'));
    withIfaces({ lo: [v4('127.0.0.1', true)] }, () => expect(detectLanIp()).toBeNull());
  });
});
