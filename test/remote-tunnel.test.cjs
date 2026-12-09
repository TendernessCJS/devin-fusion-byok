'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { locationToAuthority, injectSshRemoteForwardArgs, createRemoteTunnelManager } = require('../src/runtime/host/remote-tunnel.cjs');
const { controlFile } = require('../src/runtime/contract.cjs');
const MODULE_PATH = require.resolve('../src/runtime/host/remote-tunnel.cjs');
const moduleRequire = createRequire(MODULE_PATH);
function adapter(command, args) {
  const proc = spawn(command, args, { env: { ...process.env, VSCODE_CLI_EXE: '/nonexistent/windsurf-cli-test' } });
  function stream(source) { return { onDidReceiveMessage(fn) { source.on('data', fn); return { dispose: () => source.off('data', fn) }; } }; }
  return { stdin: proc.stdin, stdout: stream(proc.stdout), stderr: stream(proc.stderr), onExit: new Promise(resolve => proc.once('exit', (status, signal) => resolve({ status, signal }))) };
}
function setup(t, listener) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-tunnel-'));
  fs.writeFileSync(controlFile(root), JSON.stringify({ rootId: 'root-test' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new Promise(resolve => listener.listen(0, '127.0.0.1', () => {
    const workspace = { getRemoteExecServer: async () => ({ spawn: async (cmd, args) => adapter(cmd, args) }) };
    const manager = createRemoteTunnelManager({ root, workspace, port: listener.address().port, vscode: { workspace: { workspaceFolders: [{ uri: { scheme: 'vscode-remote', authority: 'ssh-remote+host' } }] } } });
    t.after(() => { manager.dispose(); listener.close(); }); resolve(manager);
  }));
}
function get(port, pathname = '/') { return new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: pathname }, res => { let text = ''; res.on('data', data => { text += data; }); res.on('end', () => resolve(text)); }).on('error', reject); }); }

test('authorities and ssh arguments are precise and idempotent', () => {
  assert.equal(locationToAuthority({ kind: 'ssh', alias: 'box' }), 'ssh-remote+box');
  assert.equal(locationToAuthority({ kind: 'wsl', distro: 'Debian' }), 'wsl+Debian');
  assert.throws(() => locationToAuthority({ kind: 'cloud' }));
  const args = ['-v', '-T', '-D', '1234', 'host']; const result = injectSshRemoteForwardArgs(args);
  assert.deepEqual(result, ['-v', '-T', '-o', 'ExitOnForwardFailure=no', '-R', '127.0.0.1:39842:127.0.0.1:39842', '-D', '1234', 'host']);
  assert.deepEqual(injectSshRemoteForwardArgs(result), result); assert.deepEqual(args, ['-v', '-T', '-D', '1234', 'host']);
});
test('stdio tunnel multiplexes real requests and strict mode refuses occupied port', async t => {
  const server = http.createServer((req, res) => { if (req.url === '/health') { res.end('{}'); return; } res.end(req.url); });
  const manager = await setup(t, server);
  await assert.rejects(manager.ensureCurrentRemoteWindowTunnel(), /port_in_use/);
  const [one, two] = await Promise.all([manager.ensureTunnel('ssh-remote+host'), manager.ensureTunnel('ssh-remote+host')]);
  assert.equal(one, two); assert.notEqual(one, server.address().port);
  assert.deepEqual(await Promise.all([get(one, '/first'), get(one, '/second')]), ['/first', '/second']);
  assert.equal(manager.status()[0].mode, 'stdio');
});
test('direct mode requires matching service and root', async t => {
  let probes = 0;
  const server = http.createServer((_req, res) => { probes++; res.end(JSON.stringify({ service: 'devin-fusion-byok', rootId: 'root-test' })); });
  const manager = await setup(t, server);
  assert.equal(await manager.ensureCurrentRemoteWindowTunnel(), server.address().port);
  assert.equal(await manager.resolveRemoteServerUrl({ kind: 'ssh', alias: 'host' }), `http://127.0.0.1:${server.address().port}`);
  assert.equal(probes, 2);
});

test('direct mode releases each completed tunnel entry before resolving', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-direct-tunnel-'));
  fs.writeFileSync(controlFile(root), JSON.stringify({ rootId: 'root-test' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const children = [];
  const makeChild = () => {
    const child = { stdinEnded: 0, stdin: { end() { child.stdinEnded += 1; }, write() {} }, onExit: new Promise(() => {}) };
    child.stdout = { onDidReceiveMessage(fn) {
      const subscription = { disposed: false, dispose() { subscription.disposed = true; } };
      child.stdoutSubscription = subscription;
      setImmediate(() => fn(Buffer.from('READY:39842:direct\n')));
      return subscription;
    } };
    child.stderr = { onDidReceiveMessage() {
      const subscription = { disposed: false, dispose() { subscription.disposed = true; } };
      child.stderrSubscription = subscription;
      return subscription;
    } };
    return child;
  };
  const workspace = { getRemoteExecServer: async () => ({ spawn: async () => { const child = makeChild(); children.push(child); return child; } }) };
  const manager = createRemoteTunnelManager({ root, workspace, port: 39842, vscode: { workspace: {} } });
  t.after(() => manager.dispose());

  assert.equal(await manager.ensureTunnel('ssh-remote+host'), 39842);
  assert.equal(children.length, 1);
  assert.equal(children[0].stdoutSubscription.disposed, true);
  assert.equal(children[0].stderrSubscription.disposed, true);
  assert.equal(children[0].stdinEnded, 1);
  assert.deepEqual(manager.status(), []);

  assert.equal(await manager.ensureTunnel('ssh-remote+host'), 39842);
  assert.equal(children.length, 2, 'a closed direct entry is never reused');
  assert.equal(children[1].stdoutSubscription.disposed, true);
  assert.equal(children[1].stdinEnded, 1);
  assert.deepEqual(manager.status(), []);
});

test('SSH spawn and resolver wrappers are scoped, reversible and do not wait for tunnel setup', async () => {
  const vm = require('node:vm'), module = { exports: {} }, calls = [], registrations = [];
  const child = { spawn(...args) { calls.push(args); return 'spawned'; } };
  const workspace = { registerRemoteAuthorityResolver(prefix, resolver) { registrations.push({ prefix, resolver }); return 'registered'; },
    getRemoteExecServer() { throw new Error('not ready'); } };
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  vm.runInNewContext(source, { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:module') return { createRequire: () => key => key === 'vscode' ? { workspace } : child }; return moduleRequire(name); } });
  const originalSpawn = child.spawn, originalRegister = workspace.registerRemoteAuthorityResolver;
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh/main.js', root: '/missing' });
  const args = ['-v', '-T', '-D', '1234'];
  child.spawn('ssh', args, { env: {} }); assert.equal(calls[0][1], args);
  child.spawn('ssh', args, { env: { SSH_ASKPASS: '/askpass' } }); assert.ok(calls[1][1].includes('-R'));
  const resolver = { async resolve() { return 'resolved'; } };
  assert.equal(workspace.registerRemoteAuthorityResolver('ssh-remote', resolver), 'registered');
  assert.equal(await registrations[0].resolver.resolve('ssh-remote+host'), 'resolved');
  handle.dispose(); assert.equal(child.spawn, originalSpawn); assert.equal(workspace.registerRemoteAuthorityResolver, originalRegister);
});

test('a failed resolver install keeps the ssh forward wrapper', () => {
  const vm = require('node:vm'), module = { exports: {} };
  const child = { spawn() { return 'spawned'; } };
  // Accessor-only property: assignment throws in strict mode, after spawn is wrapped.
  const workspace = { get registerRemoteAuthorityResolver() { return () => 'registered'; },
    getRemoteExecServer() { return {}; } };
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:module') return { createRequire: () => key => key === 'vscode' ? { workspace } : child }; return moduleRequire(name); } });
  const originalSpawn = child.spawn;
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh/main.js', root: '/missing' });
  assert.equal(handle.sshForward, true, 'the -R segment survives the resolver segment failure');
  assert.equal(handle.tunnel, false);
  assert.equal(handle.resolver, false);
  assert.ok(handle.errors.some(entry => entry.event === 'remote-exec-unavailable'));
  assert.notEqual(child.spawn, originalSpawn, 'the spawn wrapper is kept when only the resolver wrap throws');
  handle.dispose();
  assert.equal(child.spawn, originalSpawn);
});

test('a resolver workspace without getRemoteExecServer keeps the -R path', async () => {
  const vm = require('node:vm'), module = { exports: {} };
  const child = { spawn() { return 'spawned'; } };
  const workspace = { registerRemoteAuthorityResolver() {} };
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:module') return { createRequire: () => key => key === 'vscode' ? { workspace } : child }; return moduleRequire(name); } });
  const originalSpawn = child.spawn;
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh/main.js', root: '/missing', port: 39842 });
  assert.equal(handle.sshForward, true);
  assert.equal(handle.tunnel, false, 'a missing hidden API must not advertise the exec tunnel');
  assert.equal(handle.resolver, true, 'the resolver wrap still installs without the exec API');
  await assert.rejects(handle.ensureCurrentRemoteWindowTunnel(), /remote_exec_unavailable/);
  const failure = handle.errors.find(entry => entry.event === 'remote-exec-unavailable');
  assert.ok(failure && failure.message.includes('getRemoteExecServer'));
  handle.dispose();
  assert.equal(child.spawn, originalSpawn);
});

test('without -R and without getRemoteExecServer nothing is usable', async () => {
  const vm = require('node:vm'), module = { exports: {} };
  const child = { spawn() { return 'spawned'; } };
  const workspace = { registerRemoteAuthorityResolver() {} };
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:module') return { createRequire: () => key => key === 'vscode' ? { workspace } : child }; return moduleRequire(name); } });
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, nativeMainPath: '/native/main.js', root: '/missing' });
  assert.equal(handle.sshForward, false);
  assert.equal(handle.tunnel, false);
  assert.equal(handle.resolver, true);
  await assert.rejects(handle.ensureCurrentRemoteWindowTunnel(), /remote_exec_unavailable/);
  handle.dispose();
});

test('SSH -R injection is installed when the vscode API is unavailable', async () => {
  const vm = require('node:vm'), module = { exports: {} }, logs = [];
  const child = { spawn() { return 'spawned'; } };
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) {
      if (name === 'node:child_process') return child;
      if (name === 'node:module') return { createRequire: () => key => { if (key === 'vscode') throw new Error('vscode unavailable'); return child; } };
      return moduleRequire(name);
    } });
  const originalSpawn = child.spawn;
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh/main.js', root: '/missing', port: 39842,
    log: (event, detail) => logs.push({ event, ...detail }) });
  assert.equal(handle.sshForward, true);
  assert.equal(handle.tunnel, false);
  await assert.rejects(handle.ensureCurrentRemoteWindowTunnel(), /remote_exec_unavailable/);
  assert.ok(handle.errors.some(entry => entry.event === 'remote-exec-unavailable'));
  assert.ok(logs.some(entry => entry.event === 'remote-exec-unavailable'));
  handle.dispose();
  assert.equal(child.spawn, originalSpawn);
});

test('WSL resolver fallback handles empty windows, CRLF and direct reprobes', async t => {
  const vm = require('node:vm'), module = { exports: {} }, registrations = [], calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-wsl-'));
  fs.writeFileSync(controlFile(root), JSON.stringify({ rootId: 'root-test' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const makeWorkspace = () => ({ registerRemoteAuthorityResolver(prefix, resolver) { registrations.push({ prefix, resolver }); },
    async getRemoteExecServer(authority) { calls.push(authority); return { async spawn() { return {
      stdin: { end() {}, write() {} }, stdout: { onDidReceiveMessage(fn) { setImmediate(() => fn(Buffer.from('READY:39842:direct\r\n'))); return { dispose() {} }; } },
      stderr: { onDidReceiveMessage() { return { dispose() {} }; } }, onExit: new Promise(() => {}),
    }; } }; } });
  const ssh = makeWorkspace(), wsl = makeWorkspace(), sshOriginal = ssh.registerRemoteAuthorityResolver, wslOriginal = wsl.registerRemoteAuthorityResolver;
  const child = { spawn() {} }, source = fs.readFileSync(MODULE_PATH, 'utf8');
  vm.runInNewContext(source, { module, Buffer, URL, setTimeout, clearTimeout, process,
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:module') return { createRequire: file => key => key === 'vscode' ? { workspace: file === '/wsl' ? wsl : ssh } : child }; return moduleRequire(name); } });
  const handle = module.exports.installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh', wslMainPath: '/wsl', root });
  wsl.registerRemoteAuthorityResolver('wsl', { async resolve() { return 'ok'; } });
  assert.equal(await registrations[0].resolver.resolve('wsl+Debian'), 'ok');
  assert.equal(await handle.ensureCurrentRemoteWindowTunnel(), 39842);
  assert.equal(await handle.resolveRemoteServerUrl({ kind: 'wsl', distro: 'Debian' }), 'http://127.0.0.1:39842');
  assert.equal(calls.length, 2); assert.ok(calls.every(value => value === 'wsl+Debian'));
  handle.dispose(); assert.equal(ssh.registerRemoteAuthorityResolver, sshOriginal); assert.equal(wsl.registerRemoteAuthorityResolver, wslOriginal);
});
