#!/usr/bin/env node
/**
 * Live sandbox security test. Starts real task containers with exactly the
 * `docker run` arguments the engine uses (dockerArgs from packages/engine),
 * replacing only the entrypoint with a probe script, and checks isolation.
 * Needs: Docker running, devos-runner:latest built, the compose stack up
 * (devos-sandbox network + egress-proxy). Leaves nothing behind.
 *   node scripts/tests/sandbox-security-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { dockerArgs } = await import(pathToFileURL(path.join(root, 'packages/engine/dist/runner/sandbox.js')).href);
const docker = [process.env.DOCKER, 'E:/Docker/Program/resources/bin/docker.exe', 'C:/Program Files/Docker/Docker/resources/bin/docker.exe']
  .find((p) => p && fs.existsSync(p)) ?? 'docker';

let failures = 0;
const row = (ok, what, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`); };
const opts = { driver: 'docker', image: 'devos-runner:latest', memory: '512m', cpus: '1', pidsLimit: 128, network: 'devos-sandbox', proxy: 'http://egress-proxy:8888', timeoutMs: 120000 };

/** Run `script` with node inside a sandbox for task `id`; resolves {code, out}. */
function sandbox(id, script, extra = {}) {
  const args = dockerArgs({ taskId: id }, { ...opts, ...extra });
  const img = args.pop();
  args.push('--entrypoint', 'node', img, '-');
  return new Promise((resolve) => {
    const c = spawn(docker, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ code, out, args }));
    c.stdin.end(script);
  });
}
const lines = (out) => Object.fromEntries(out.split('\n').map((l) => /^(\w+)=(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], m[2]]));

// Host-side secrets that must never be visible: put marker values in this process's env.
process.env.MONGODB_URI = 'mongodb://marker-should-not-leak';
process.env.JWT_SECRET = 'jwt-marker-should-not-leak';
process.env.ENCRYPTION_KEY = 'enc-marker-should-not-leak';

const probe = String.raw`
const fs = require('fs'), net = require('net'), cp = require('child_process');
const p = (k, v) => console.log(k + '=' + v);
const tryw = (f) => { try { fs.writeFileSync(f, 'x'); return 'writable'; } catch (e) { return e.code; } };
p('uid', process.getuid());
p('capeff', fs.readFileSync('/proc/self/status', 'utf8').match(/CapEff:\s*(\w+)/)[1]);
p('nonewprivs', fs.readFileSync('/proc/self/status', 'utf8').match(/NoNewPrivs:\s*(\d)/)[1]);
p('root_write', tryw('/probe'));
p('app_write', tryw('/app/probe'));
p('tmp_write', tryw('/tmp/probe'));
p('work_write', tryw('/work/probe'));
p('docker_sock', fs.existsSync('/var/run/docker.sock') || fs.existsSync('/run/docker.sock'));
const mounts = fs.readFileSync('/proc/self/mounts', 'utf8');
// Docker always bind-mounts its own generated /etc/hostname, /etc/hosts and /etc/resolv.conf (read-only); anything else from the host fails.
p('host_mounts', mounts.split('\n').filter(l => l && !/ \/etc\/(hostname|hosts|resolv\.conf) /.test(l)).filter(l => /\s(9p|drvfs|virtiofs|fuse|fakeowner|grpcfuse|ntfs)\s|\/mnt\/|\/run\/desktop|\/host\b/.test(l)).map(l => l.split(' ')[1]).join('|') || 'none');
p('etc_mounts_ro', mounts.split('\n').filter(l => / \/etc\/(hostname|hosts|resolv\.conf) /.test(l)).every(l => / ro[, ]/.test(l)));
p('env_secrets', Object.keys(process.env).filter(k => /MONGO|JWT|ENCRYPTION|GITHUB|REDIS/.test(k)).join(',') || 'none');
p('env_markers', JSON.stringify(process.env).includes('marker-should-not-leak'));
const cg = (f) => { try { return fs.readFileSync('/sys/fs/cgroup/' + f, 'utf8').trim(); } catch { return 'n/a'; } };
p('mem_max', cg('memory.max')); p('cpu_max', cg('cpu.max')); p('pids_max', cg('pids.max'));
function connect(host, port) { return new Promise(r => { const s = net.connect({ host, port, timeout: 4000 }); s.on('connect', () => { s.destroy(); r('open'); }); s.on('timeout', () => { s.destroy(); r('timeout'); }); s.on('error', e => r(e.code)); }); }
function viaProxy(host) { return new Promise(r => { const s = net.connect({ host: 'egress-proxy', port: 8888, timeout: 8000 }); let b = ''; s.on('connect', () => s.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n')); s.on('data', d => { b += d; if (b.includes('\r\n')) { s.destroy(); r(b.split('\r\n')[0]); } }); s.on('timeout', () => { s.destroy(); r('timeout'); }); s.on('error', e => r(e.code)); }); }
(async () => {
  p('direct_internet', await connect('1.1.1.1', 443));
  p('direct_dns', await new Promise(r => require('dns').lookup('example.com', e => r(e ? e.code : 'resolved'))));
  p('host_gateway', await connect('host.docker.internal', 27017));
  p('backend', await connect('backend', 4000));
  p('redis', await connect('redis', 6379));
  p('proxy_anthropic', await viaProxy('api.anthropic.com'));
  p('proxy_github', await viaProxy('github.com'));
  p('proxy_example', await viaProxy('example.com'));
  p('proxy_metadata', await viaProxy('169.254.169.254'));
  let n = 0, err = '';
  const kids = [];
  try { for (; n < 300; n++) { const k = cp.spawn('sleep', ['30']); k.on('error', () => undefined); kids.push(k); } } catch (e) { err = e.code; }
  await new Promise(r => setTimeout(r, 1500));
  const alive = kids.filter(k => k.pid && k.exitCode === null && !k.killed).length;
  kids.forEach(k => { try { k.kill(); } catch {} });
  p('pids_spawned', alive);
})();
`;

console.log(`docker: ${docker}`);
const volCount = () => spawnSync(docker, ['volume', 'ls', '-q'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).length;
const volsBefore = volCount();
const id = `sec${Date.now()}`;
const r = await sandbox(id, probe);
const v = lines(r.out);
row(!r.args.some((a) => /^(-v|--volume|--privileged)$/.test(a)) && !r.args.join(' ').includes('docker.sock') && !r.args.join(' ').includes('type=bind'), 'docker run args: no bind mounts, no socket, not privileged');
row(v.uid !== '0' && v.uid !== undefined, 'runs as non-root', `uid ${v.uid}`);
row(/^0+$/.test(v.capeff ?? ''), 'no Linux capabilities', `CapEff ${v.capeff}`);
row(v.nonewprivs === '1', 'no-new-privileges set');
row(v.root_write !== 'writable' && v.app_write !== 'writable', 'root filesystem read-only', `/ ${v.root_write}, /app ${v.app_write}`);
row(v.tmp_write === 'writable' && v.work_write === 'writable', 'only /tmp and /work writable');
row(v.docker_sock === 'false', 'Docker socket not present');
row(v.host_mounts === 'none', 'no host filesystem mounted', v.host_mounts);
row(v.etc_mounts_ro === 'true', "Docker's own /etc/hosts, hostname, resolv.conf are read-only");
row(v.env_secrets === 'none' && v.env_markers === 'false', 'backend secrets not in the environment', v.env_secrets);
row(v.mem_max === String(512 * 1024 * 1024), 'memory limit enforced', v.mem_max);
row(v.cpu_max?.startsWith('100000 '), 'CPU limit enforced', v.cpu_max);
row(v.pids_max === '128', 'PID limit enforced', v.pids_max);
row(v.pids_spawned !== undefined && Number(v.pids_spawned) < 128, 'process flood stopped at the PID limit', `${v.pids_spawned} of 300 started`);
row(v.direct_internet !== 'open', 'no direct internet', v.direct_internet);
row(v.host_gateway !== 'open', 'host services unreachable (host.docker.internal:27017)', v.host_gateway);
row(v.backend !== 'open' && v.redis !== 'open', 'backend and Redis unreachable', `${v.backend}/${v.redis}`);
row(/ 200 /.test(v.proxy_anthropic ?? ''), 'allowed: api.anthropic.com via proxy', v.proxy_anthropic);
row(/ 200 /.test(v.proxy_github ?? ''), 'allowed: github.com via proxy', v.proxy_github);
row(!/ 200 /.test(v.proxy_example ?? ''), 'blocked: example.com via proxy', v.proxy_example);
row(!/ 200 /.test(v.proxy_metadata ?? ''), 'blocked: cloud metadata address via proxy', v.proxy_metadata);
if (failures && !Object.keys(v).length) console.log(r.out.slice(-2000));

// Memory: allocating past the limit kills the container (OOM), not the host.
const oom = await sandbox(`${id}m`, `const a=[];for(;;){a.push(Buffer.alloc(32*1024*1024,1));}`, { memory: '256m' });
row(oom.code === 137 || /heap|memory/i.test(oom.out), 'memory exhaustion contained', `exit ${oom.code}`);

// Two tasks at once: neither can see the other's workspace.
const write = `require('fs').writeFileSync('/work/task-a-secret','A');setTimeout(()=>console.log('wrote=1'),6000)`;
const read = `setTimeout(()=>{const fs=require('fs');console.log('sees_a='+fs.existsSync('/work/task-a-secret'));console.log('listing='+fs.readdirSync('/work').join('|'))},2000)`;
const [a, b] = await Promise.all([sandbox(`${id}a`, write), sandbox(`${id}b`, read)]);
row(lines(a.out).wrote === '1' && lines(b.out).sees_a === 'false', 'parallel tasks cannot see each other\'s /work', `listing "${lines(b.out).listing ?? ''}"`);

// Cleanup: no container or volume left for these task ids.
await new Promise((res) => setTimeout(res, 1500));
const left = spawnSync(docker, ['ps', '-aq', '--filter', `label=devos.task`], { encoding: 'utf8' }).stdout.trim();
const volsAfter = volCount();
row(left === '', 'containers removed after exit', left ? left.replace(/\n/g, ' ') : 'none left');
row(volsAfter <= volsBefore, 'workspace volumes removed with the containers', `${volsBefore} volumes before, ${volsAfter} after`);

console.log(failures ? `${failures} sandbox check(s) FAILED` : 'all sandbox checks passed');
process.exit(failures ? 1 : 0);
