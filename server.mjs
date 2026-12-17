import { availableParallelism, totalmem } from 'node:os';
import { createServer, BlockList } from 'node:net';
import { Duplex, Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, truncate, chmod } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, createKernel,
         directBackend, loadKernelModule, nodeFs, openDisk, policyBackend } from 'unkernel';

import { tailscaleDevice, shareTailnet } from './tailnet.mjs';
import { archiveFs } from './archive.mjs';

let device, unshare;
const report = event => console.log(JSON.stringify(event));
const input = createInterface({input: process.stdin});
const commands = input[Symbol.asyncIterator]();
let vm, server, stopping, syncing;
let data, exporting, backupTimer;

async function exportIndex() {
    const partial = join(data, '.export', 'index.partial');
    const index = join(data, 'index.sqlite3');
    await rm(partial, {force:true});
    const result = await vm.exec('/bin/bash', ['/mnt/archivebox/index.sh'], {user:'user'});
    if (result.exitCode !== 0) throw Error(result.stderr);
    if ((await stat(partial)).size !== Number(result.stdout)) throw Error('Incomplete index copy.');
    // Replace only after the backup closes. A Windows reader may still
    // have the old file open, in which case leave that copy intact.
    if (existsSync(index)) await chmod(index, 0o600);
    try { await rename(partial, index); }
    finally { if (existsSync(index)) await chmod(index, 0o400); }
    report({backup:Date.now()});
}

function backup() {
    return exporting ??= exportIndex()
        .catch(error => report({warning:'Could not refresh index.sqlite3: ' + error.message}))
        .finally(() => exporting = null);
}
const clients = new Set();

// Keep guest egress on the public network, as in archivebox-unkernel's
// Ethernet bridge. Check destination addresses, not untrusted HTTP names.
const privateAddresses = new BlockList();
for (const [address, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateAddresses.addSubnet(address, bits);

const network = policyBackend(directBackend(), ({transport, host}) =>
    transport === 'tcp' && !privateAddresses.check(host));

// Forward complete HTTP streams over vsock. This preserves cookies, redirects,
// uploads, range requests and long-running responses without a host web proxy.
async function forward(socket) {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
    try {
        const guest = await vm.connect(5797);
        if (socket.destroyed) return await guest.close();
        const stream = Duplex.fromWeb(guest);
        stream.on('error', () => socket.destroy());
        socket.on('close', () => stream.destroy());
        stream.pipe(socket).pipe(stream);
    } catch {
        socket.destroy();
    }
}
const listener = createServer({allowHalfOpen:true, pauseOnConnect:true}, forward);

async function boot({directory, username = '', password = '', tailnet = false}) {
    if (!directory || /[\r\n\0]/.test(username + password)) throw Error('Check your administrator details.');
    report({status: 'Loading Linux…'});
    // Chromium, its extensions and the worker start together. Halving a
    // four-core PC starves the DevTools startup handshake under emulation.
    const cpus = Math.min(4, availableParallelism());
    const kernel = await loadKernelModule(bundledKernelUrl, {smp: cpus > 1});
    const disk = join(directory, 'archivebox.img');
    data = join(directory, 'data');
    await mkdir(join(data, 'archive'), {recursive:true});
    await mkdir(join(data, '.export'), {recursive:true});
    if (!existsSync(disk)) {
        if (existsSync(join(data, 'index.sqlite3'))) throw Error('Restore archivebox.img before opening this collection.');
        // Publish only a complete filesystem. kw-init grows ext4 at boot.
        const temp = disk + '.partial';
        await rm(temp, {force:true});
        await createImageFromKwsparse(temp, bundledBoot(kernel).datadisk);
        await truncate(temp, 8 * 1024 ** 3);
        await rename(temp, disk);
    }
    // Unkernel backs pages on first touch but cannot resize a running guest.
    // Leave half the PC for Windows on smaller machines. The Apple guest's
    // ceiling gives Chromium and OpenCode room to run together on larger PCs.
    const memoryMiB = Math.min(3968, Math.max(2048, Math.floor(totalmem() / (2 * 1024 ** 2))));
    vm = await createKernel({
        kernel, cpus, memoryMiB, net: network,
        distro: join(import.meta.dirname, 'archivebox.erofs'),
        disks: [await openDisk(disk)],
        mounts: {
            '/mnt/archivebox': {fs: {
                'setup.sh': await readFile(new URL('setup.sh', import.meta.url)),
                'index.sh': await readFile(new URL('index.sh', import.meta.url)),
                'opencode.tar': await readFile(new URL('opencode.tar', import.meta.url)),
            }, readOnly:true},
            '/mnt/export': nodeFs(join(data, '.export')),
        },
    });
    // Only archived output crosses 9p. Guest temp files, sockets, SQLite
    // and its WAL all retain local ext4 semantics and kernel file locks.
    const dirs = await vm.exec('/bin/mkdir', ['-p', '/home/user/data/archive'], {user:'user'});
    if (dirs.exitCode !== 0) throw Error(dirs.stderr);
    await vm.mount('/home/user/data/archive', archiveFs(join(data, 'archive')));
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + listener.address().port;
    device = await tailscaleDevice();
    server = await vm.spawn('/bin/bash', ['/mnt/archivebox/setup.sh', origin, device?.hosts.join(',') || ''], {user:'user', pty:false});
    // Pipes keep setup credentials out of process arguments, shell code and logs.
    const writer = server.stdin.getWriter();
    await writer.write(username + '\n' + password + '\n');
    await writer.close();
    // Initial migrations and importing existing archives can take longer
    // than server startup. Do not probe a port until the server launches.
    const starting = Promise.withResolvers();
    for (const stream of [server.stdout, server.stderr]) {
        const lines = createInterface({input: Readable.fromWeb(stream)});
        lines.on('line', line => {
            if (line === 'ARCHIVEBOX_SERVER_START') return starting.resolve();
            report(line.startsWith('ARCHIVEBOX_STARTUP ') ? {status: line.slice(19)} : {log: line});
        });
    }
    server.ended.then(() => { if (!stopping) stop('ArchiveBox exited. Check the server log.'); });
    await starting.promise;
    report({status:'Starting ArchiveBox…'});
    const deadline = Date.now() + 240000;
    while (!stopping && Date.now() < deadline) {
        try {
            const response = await fetch(origin + '/health/', {headers:{Connection:'close'}, redirect:'error', signal: AbortSignal.timeout(5000)});
            if (response.ok && await response.text() === 'OK') {
                await vm.sync();
                // The initial export starts another process in the guest.
                // Finish that disk work before handing off to the login flow.
                await backup();
                if (stopping) return;
                report({ready: origin});
                if (tailnet) unshare = shareTailnet(device, forward, report);
                backupTimer = setInterval(backup, 60000);
                // Captures continue writing after the Add request completes.
                syncing = setInterval(() => vm.sync().catch(error => stop(error.message)), 5000);
                return;
            }
        } catch { /* The Django listener opens after the initial migrations. */ }
        await delay(750);
    }
    if (!stopping) throw Error('ArchiveBox did not become ready. Check the server log.');
}

async function stop(error) {
    if (stopping) return;
    stopping = true;
    clearInterval(syncing);
    clearInterval(backupTimer);
    if (error) report({error});
    unshare?.();
    listener.close();
    for (const socket of clients) socket.destroy();
    try {
        if (server && server.exitCode == null) {
            server.kill('SIGTERM');
            await Promise.race([server.ended, delay(10000)]);
        }
        await exporting;
        if (backupTimer) await backup();
        await vm?.sync();
        await vm?.stop();
    } catch (failure) {
        report({error: failure.message});
        error = failure;
    }
    process.exit(error ? 1 : 0);
}

try {
    const first = await commands.next();
    if (!first.done) {
        const starting = boot(JSON.parse(first.value));
        // A closed control pipe means the native process has gone away.
        input.once('close', () => stop());
        starting.catch(error => stop(error.message));
        for await (const command of commands) {
            if (command === 'stop') break;
            if (command === 'tailnet off') {
                unshare?.();
                unshare = undefined;
                report({tailnet:''});
            }
            if (command === 'tailnet on' && backupTimer) {
                unshare?.();
                unshare = shareTailnet(device, forward, report);
            }
            if (command === 'backup' && backupTimer) backup();
        }
    }
    await stop();
} catch (error) {
    await stop(error.message);
}
