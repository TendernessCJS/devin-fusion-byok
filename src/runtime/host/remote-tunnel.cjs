'use strict';
const fs = require('node:fs');
const net = require('node:net');
const { createRequire } = require('node:module');
const { PORT } = require('../port.cjs');
const { SERVICE, controlFile } = require('../contract.cjs');

function locationToAuthority(location) {
  if (location?.kind === 'ssh' && typeof location.alias === 'string' && location.alias) return 'ssh-remote+' + location.alias;
  if (location?.kind === 'wsl' && typeof location.distro === 'string' && location.distro) return 'wsl+' + location.distro;
  throw new TypeError('Unsupported remote location');
}
function injectSshRemoteForwardArgs(args, port = PORT) {
  if (!Array.isArray(args) || !args.includes('-v') || !args.includes('-T') || !args.includes('-D')) return args;
  const forward = `127.0.0.1:${port}:127.0.0.1:${port}`;
  if (args.some((arg, i) => (arg === '-R' && args[i + 1] === forward) || arg === '-R' + forward)) return args;
  const result = args.slice(); result.splice(result.indexOf('-D'), 0, '-o', 'ExitOnForwardFailure=no', '-R', forward); return result;
}
// Executed by the remote Node runtime. stdout is reserved for the handshake and binary frames.
function remoteProgram(port, rootId, strict, service) {
  const net = require('node:net'), http = require('node:http');
  let sequence = 0, pending = Buffer.alloc(0); const sockets = new Map();
  function frame(type, id, data = Buffer.alloc(0)) {
    const header = Buffer.alloc(9); header[0] = type; header.writeUInt32BE(id, 1); header.writeUInt32BE(data.length, 5);
    process.stdout.write(Buffer.concat([header, data]));
  }
  let started = false;
  function listen() {
    if (started) return; started = true;
    const server = net.createServer({ allowHalfOpen: true }, socket => {
      const id = ++sequence; sockets.set(id, socket); frame(1, id);
      socket.on('data', data => frame(2, id, data));
      socket.on('end', () => frame(3, id));
      socket.on('error', () => {});
      socket.on('close', () => { sockets.delete(id); frame(4, id); });
    });
    let fallback = false;
    server.on('error', error => {
      if (error.code === 'EADDRINUSE' && !strict && !fallback) { fallback = true; server.listen(0, '127.0.0.1'); return; }
      process.stdout.write('ERROR:' + (error.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_failed') + '\n'); process.exitCode = 1;
    });
    server.on('listening', () => process.stdout.write(`READY:${server.address().port}:stdio\n`));
    server.listen(port, '127.0.0.1');
    process.stdin.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 9) {
        const type = pending[0], id = pending.readUInt32BE(1), length = pending.readUInt32BE(5);
        if (length > 1024 * 1024) { process.exit(1); return; }
        if (pending.length < 9 + length) break;
        const body = pending.subarray(9, 9 + length); pending = pending.subarray(9 + length);
        const socket = sockets.get(id); if (!socket) continue;
        if (type === 2) socket.write(body); else if (type === 3) socket.end(); else if (type === 4) socket.destroy();
      }
    });
    process.stdin.on('end', () => { for (const socket of sockets.values()) socket.destroy(); server.close(); });
  }
  const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1200 }, res => {
    let body = ''; res.on('data', chunk => { body += chunk; if (body.length > 16384) req.destroy(); });
    res.on('end', () => { try { const health = JSON.parse(body); if (res.statusCode === 200 && health.service === service && health.rootId === rootId) { process.stdout.write(`READY:${port}:direct\n`); return; } } catch {} listen(); });
  });
  let failed = false; req.on('timeout', () => req.destroy()); req.on('error', () => { if (!failed) { failed = true; listen(); } });
}
function createRemoteTunnelManager({ workspace, vscode, root, port = PORT, isEnabled = () => true, log = () => {}, startupTimeoutMs = 15000, onCurrentTunnelLost = () => {} }) {
  const entries = new Map(); let disposed = false, lastResolvedAuthority;
  function frame(type, id, data = Buffer.alloc(0)) { const h = Buffer.alloc(9); h[0] = type; h.writeUInt32BE(id, 1); h.writeUInt32BE(data.length, 5); return Buffer.concat([h, data]); }
  function close(entry, reason = 'remote_tunnel_disposed') {
    if (entry.closed) return; entry.closed = true;
    clearTimeout(entry.timer);
    entry.reject?.(reason instanceof Error ? reason : new Error(reason));
    entry.resolve = entry.reject = undefined;
    for (const socket of entry.sockets.values()) socket.destroy(); entry.sockets.clear();
    try { entry.subscription?.dispose(); } catch {}
    try { entry.stderrSubscription?.dispose(); } catch {}
    try { entry.child?.stdin.end(); } catch {}
    if (entries.get(entry.authority) === entry) entries.delete(entry.authority);
    try {
      if (entry.mode === 'stdio' && !disposed && isEnabled() && entry.authority === currentAuthority()) onCurrentTunnelLost();
    } catch {}
  }
  async function start(entry) {
    let identity;
    try { identity = JSON.parse(fs.readFileSync(controlFile(root), 'utf8')); } catch { throw new Error('runtime_identity_unavailable'); }
    if (typeof identity?.rootId !== 'string' || !identity.rootId) throw new Error('runtime_identity_unavailable');
    const server = await workspace.getRemoteExecServer(entry.authority, { reconnection: false, quiet: true, mayPrompt: () => false });
    if (entry.closed) return;
    if (!server || disposed || !isEnabled()) throw new Error('remote_exec_unavailable');
    const script = `(${remoteProgram.toString()})(${JSON.stringify(port)},${JSON.stringify(identity.rootId)},${entry.strict},${JSON.stringify(SERVICE)});`;
    const shell = 'for n in "$(dirname "$VSCODE_CLI_EXE")"/bin/*/node "$HOME"/.devin-server/bin/*/node; do if [ -x "$n" ]; then exec "$n" -e "$1"; fi; done; exec node -e "$1"';
    const child = await server.spawn('sh', ['-c', shell, 'sh', script]);
    if (disposed || !isEnabled() || entry.closed) { try { child.stdin.end(); } catch {} close(entry); return; }
    entry.child = child;
    let input = Buffer.alloc(0), ready = false;
    const send = (type, id, data) => { if (!entry.closed) try { child.stdin.write(frame(type, id, data)); } catch { close(entry); } };
    const subscription = child.stdout.onDidReceiveMessage(chunk => {
      if (entry.closed) return;
      input = Buffer.concat([input, Buffer.from(chunk)]);
      if (!ready) {
        const end = input.indexOf(10); if (end < 0) { if (input.length > 1024) close(entry, 'remote_tunnel_bad_ready'); return; }
        const line = input.subarray(0, end).toString().trim(); input = input.subarray(end + 1);
        const match = /^READY:(\d+):(direct|stdio)$/.exec(line);
        if (!match || +match[1] < 1 || +match[1] > 65535 || (entry.strict && +match[1] !== port)) {
          close(entry, line.startsWith('ERROR:') ? line.slice(6) : 'remote_tunnel_bad_ready'); return;
        }
        ready = true; entry.port = +match[1]; entry.mode = match[2];
        clearTimeout(entry.timer);
        const resolve = entry.resolve;
        entry.resolve = entry.reject = undefined;
        if (entry.mode === 'direct') close(entry);
        resolve(entry.port);
      }
      if (entry.mode !== 'stdio') return;
      while (input.length >= 9) {
        const type = input[0], id = input.readUInt32BE(1), length = input.readUInt32BE(5);
        if (length > 1024 * 1024) { close(entry); return; }
        if (input.length < 9 + length) return;
        const body = input.subarray(9, 9 + length); input = input.subarray(9 + length);
        if (type === 1 && !entry.sockets.has(id)) {
          const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }); entry.sockets.set(id, socket);
          socket.on('data', data => send(2, id, data)); socket.on('end', () => send(3, id)); socket.on('error', () => {});
          socket.on('close', () => { entry.sockets.delete(id); send(4, id); });
        } else { const socket = entry.sockets.get(id); if (!socket) continue; if (type === 2) socket.write(body); else if (type === 3) socket.end(); else if (type === 4) socket.destroy(); }
      }
    });
    if (entry.closed) {
      try { subscription?.dispose(); } catch {}
    } else {
      entry.subscription = subscription;
      entry.stderrSubscription = child.stderr?.onDidReceiveMessage?.(() => {});
    }
    Promise.resolve(child.onExit).then(() => close(entry, 'remote_tunnel_exited'), () => close(entry, 'remote_tunnel_exited'));
  }
  function ensureTunnel(authority, { strictPort = false } = {}) {
    if (disposed || !isEnabled()) return Promise.reject(new Error('remote_tunnel_disabled'));
    if (typeof authority !== 'string' || !/^(ssh-remote|wsl)\+[^\s]+$/.test(authority)) return Promise.reject(new Error('invalid_remote_authority'));
    const existing = entries.get(authority);
    if (existing) return existing.promise.then(value => { if (strictPort && value !== port) throw new Error('port_in_use'); return value; });
    const entry = { authority, strict: strictPort, sockets: new Map(), closed: false }; entries.set(authority, entry);
    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    entry.timer = setTimeout(() => close(entry, 'remote_tunnel_timeout'), startupTimeoutMs);
    entry.timer.unref?.();
    void start(entry).catch(error => close(entry, error));
    return entry.promise;
  }
  function currentAuthority() {
    const uris = [vscode.workspace?.workspaceFile, ...(vscode.workspace?.workspaceFolders || []).map(folder => folder.uri)];
    return uris.find(uri => uri?.scheme === 'vscode-remote' && uri.authority)?.authority || lastResolvedAuthority;
  }
  return {
    ensureTunnel,
    recordResolvedAuthority(authority) { lastResolvedAuthority = authority; },
    resolveRemoteServerUrl: async location => 'http://127.0.0.1:' + await ensureTunnel(locationToAuthority(location)),
    ensureCurrentRemoteWindowTunnel() { const authority = currentAuthority(); if (!authority) return Promise.reject(new Error('remote_authority_unavailable')); return ensureTunnel(authority, { strictPort: true }); },
    status() { return [...entries.values()].map(({ authority, mode, port: remotePort }) => ({ authority, mode: mode || 'connecting', port: remotePort || null })); },
    dispose() { disposed = true; for (const entry of [...entries.values()]) close(entry); },
  };
}
// Two independent installs: the SSH `-R` spawn wrap only needs node builtins
// and keeps the port reachable even when the vscode/proposed API cannot be
// loaded, while the exec-server tunnel needs that API. Each segment rolls back
// only the wrappers it installed and never throws — a host with no usable path
// reports `errors` instead of leaving the remote CLI pointed at a dead port.
function installRemoteSupport({ vscode, nativeMainPath, opensshMainPath, wslMainPath, root, port = PORT, isEnabled = () => true, log = () => {}, startupTimeoutMs, onCurrentTunnelLost }) {
  const restores = [], errors = [];
  let manager, sshForward = false, tunnel = false, resolverWrapped = false;
  function wrap(obj, key, make) { const original = obj?.[key]; if (typeof original !== 'function') return; const descriptor = Object.getOwnPropertyDescriptor(obj, key), wrapper = make(original); obj[key] = wrapper; restores.push(() => { if (obj[key] === wrapper) { if (descriptor) Object.defineProperty(obj, key, descriptor); else delete obj[key]; } }); }
  function unwindTo(mark) { while (restores.length > mark) { try { restores.pop()(); } catch {} } }
  function report(event, error) {
    const code = typeof error?.code === 'string' ? error.code : typeof error?.name === 'string' ? error.name : 'error';
    const message = typeof error?.message === 'string' ? error.message.slice(0, 200) : '';
    const detail = message ? { code, message } : { code };
    errors.push({ event, ...detail });
    try { log(event, detail); } catch {}
  }
  const stubManager = () => ({
    ensureTunnel: () => Promise.reject(new Error('remote_exec_unavailable')),
    resolveRemoteServerUrl: () => Promise.reject(new Error('remote_exec_unavailable')),
    ensureCurrentRemoteWindowTunnel: () => Promise.reject(new Error('remote_exec_unavailable')),
    recordResolvedAuthority() {},
    status: () => [],
    dispose() {},
  });
  if (opensshMainPath) {
    const mark = restores.length;
    try {
      const child = require('node:child_process');
      wrap(child, 'spawn', original => function (command, args, options, ...rest) {
        const env = options?.env || {};
        if (isEnabled() && (env.SSH_ASKPASS || Object.keys(env).some(key => key.startsWith('WINDSURF_SSH_ASKPASS_')))) args = injectSshRemoteForwardArgs(args, port);
        return Reflect.apply(original, this, [command, args, options, ...rest]);
      });
      sshForward = true;
    } catch (error) { report('remote-ssh-forward-unavailable', error); unwindTo(mark); }
  }
  const mark = restores.length;
  try {
    const apiPath = opensshMainPath || wslMainPath || nativeMainPath;
    if (!apiPath) throw new Error('remote_api_unavailable');
    const workspace = createRequire(apiPath)('vscode').workspace;
    // getRemoteExecServer is a hidden API (absent from the shipped vscode d.ts):
    // a host without it cannot tunnel, but its resolver can still be wrapped.
    const execApi = typeof workspace?.getRemoteExecServer === 'function';
    const installed = execApi
      ? createRemoteTunnelManager({ workspace, vscode, root, port, isEnabled, log, startupTimeoutMs, onCurrentTunnelLost })
      : stubManager();
    const workspaces = new Set([workspace]);
    if (wslMainPath) workspaces.add(createRequire(wslMainPath)('vscode').workspace);
    for (const targetWorkspace of workspaces) wrap(targetWorkspace, 'registerRemoteAuthorityResolver', original => function (prefix, resolver, ...rest) {
      if (['ssh-remote', 'wsl'].includes(prefix) && typeof resolver?.resolve === 'function') {
        const proxy = Object.create(resolver), resolve = resolver.resolve;
        proxy.resolve = async function (authority, ...args) { const result = await Reflect.apply(resolve, resolver, [authority, ...args]); installed.recordResolvedAuthority(authority); if (execApi && isEnabled()) void installed.ensureTunnel(authority, { strictPort: true }).catch(() => { try { log('remote-tunnel-unavailable'); } catch {} }); return result; };
        resolver = proxy;
      }
      return Reflect.apply(original, this, [prefix, resolver, ...rest]);
    });
    manager = installed;
    resolverWrapped = true;
    tunnel = execApi;
    if (!execApi) report('remote-exec-unavailable', new Error('getRemoteExecServer missing'));
  } catch (error) {
    report('remote-exec-unavailable', error);
    unwindTo(mark);
    manager = stubManager();
  }
  return { ...manager, sshForward, tunnel, resolver: resolverWrapped, errors, dispose() { manager.dispose(); for (const restore of restores.reverse()) restore(); } };
}
module.exports = { locationToAuthority, injectSshRemoteForwardArgs, createRemoteTunnelManager, installRemoteSupport };
