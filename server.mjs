import { availableParallelism, totalmem } from 'node:os';
import { createServer, BlockList, connect } from 'node:net';
import { Duplex, Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { existsSync, createWriteStream, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { mkdir, readFile, rename, rm, stat, truncate, chmod } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, createKernel,
         directBackend, loadKernelModule, nodeFs, openDisk, policyBackend } from 'unkernel';

import { tailscaleDevice, shareTailnet } from './tailnet.mjs';
import { archiveFs } from './archive.mjs';
import { startWSL } from './wsl.mjs';

let device, unshare;
const report = event => console.log(JSON.stringify(event));
const input = createInterface({input: process.stdin});
const commands = input[Symbol.asyncIterator]();
let vm, server, stopping, syncing;
let data, exporting, wsl, indexSize;

async function exportIndex() {
    const partial = join(data, '.export', 'index.partial');
    const index = join(data, 'index.sqlite3');
    await rm(partial, {force:true});
    let size;
    if (wsl) {
        indexSize = Promise.withResolvers();
        wsl.child.stdin.write('export\n');
        size = await Promise.race([indexSize.promise, wsl.ended.then(() => NaN)]);
    } else {
        const result = await vm.exec('/bin/bash', ['/mnt/archivebox/index.sh'], {user:'user'});
        if (result.exitCode !== 0) throw Error(result.stderr);
        size = Number(result.stdout);
    }
    if (!size || (await stat(partial)).size !== size) throw Error('Incomplete index copy.');
    // Replace only after the backup closes. A Windows reader may still
    // have the old file open, in which case leave that copy intact.
    if (existsSync(index)) await chmod(index, 0o600);
    try { await rename(partial, index); }
    finally { if (existsSync(index)) await chmod(index, 0o400); }
    report({exported:index});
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
        const stream = wsl ? connect(wsl.port,'127.0.0.1') : Duplex.fromWeb(await vm.connect(5797));
        if (socket.destroyed) return stream.destroy();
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
    data = join(directory, 'data');
    await mkdir(join(data, 'archive'), {recursive:true});
    await mkdir(join(data, '.export'), {recursive:true});
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + listener.address().port;
    device = await tailscaleDevice();
    const hosts = device?.hosts.join(',') || '';
    const credentials = username + '\n' + password + '\n';
    let streams;
    const image = existsSync(join(directory,'archivebox.img'));
    const vhd = existsSync(join(directory,'WSL','ext4.vhdx'));
    if (image && vhd) throw Error('Two VM disks found. Choose a folder with one ArchiveBox collection.');
    if (!image && !vhd && existsSync(join(data,'index.sqlite3'))) throw Error('Restore your VM disk before opening this collection.');
    // Each disk owns its SQLite WAL and personas. Only a new collection
    // can choose a backend based on the current Windows installation.
    if (!image) wsl = await startWSL(directory, origin, hosts, report);
    if (wsl) {
        report({log:'Using WSL 2'});
        streams = [wsl.child.stdout, wsl.child.stderr];
        wsl.child.stdin.write(credentials);
    } else {
        report({log:'Using Unkernel'});
        await startUnkernel(directory, origin, hosts, credentials);
        streams = [server.stdout,server.stderr].map(stream => Readable.fromWeb(stream));
    }
    // Initial migrations and importing existing archives can take longer
    // than server startup. Do not probe a port until the server launches.
    const starting = Promise.withResolvers();
    for (const stream of streams) {
        const lines = createInterface({input: stream});
        lines.on('line', line => {
            if (line.startsWith('ARCHIVEBOX_INDEX ')) return indexSize?.resolve(Number(line.split(' ')[1]));
            if (line === 'ARCHIVEBOX_SERVER_START') return starting.resolve();
            report(line.startsWith('ARCHIVEBOX_STARTUP ') ? {status: line.slice(19)} : {log: line});
        });
    }
    (wsl?.ended ?? server.ended).then(() => { if (!stopping) stop('ArchiveBox exited. Check the server log.'); });
    await starting.promise;
    report({status:'Starting ArchiveBox…'});
    const deadline = Date.now() + 240000;
    while (!stopping && Date.now() < deadline) {
        try {
            const response = await fetch(origin + '/health/', {headers:{Connection:'close'}, redirect:'error', signal: AbortSignal.timeout(5000)});
            if (response.ok && await response.text() === 'OK') {
                await vm?.sync();
                if (stopping) return;
                report({ready: origin});
                if (tailnet) unshare = shareTailnet(device, forward, report);
                // Captures continue writing after the Add request completes.
                if (!wsl) syncing = setInterval(() => vm.sync().catch(error => stop(error.message)), 5000);
                return;
            }
        } catch { /* The Django listener opens after the initial migrations. */ }
        await delay(750);
    }
    if (!stopping) throw Error('ArchiveBox did not become ready. Check the server log.');
}

async function unkernelImage() {
    const bundled = join(import.meta.dirname, 'archivebox.erofs');
    if (existsSync(bundled)) return bundled;
    // GitHub's 2 GiB per-asset limit applies only to the portable release.
    // Pin the companion disk to the exact release and verify it before use.
    const {sha256, tag} = JSON.parse(await readFile(new URL('version.json',import.meta.url),'utf8'));
    if (!/^[a-f0-9]{64}$/.test(sha256) || !/^v1\.\d+\.\d+$/.test(tag)) throw Error('Missing Unkernel image.');
    const cache = join(process.env.LOCALAPPDATA,'ArchiveBox','Images');
    const path = join(cache,sha256 + '.erofs');
    async function verified(file) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return hash.digest('hex') === sha256;
    }
    if (existsSync(path) && await verified(path)) return path;
    await mkdir(cache, {recursive:true});
    report({status:'Downloading Unkernel image…'});
    const response = await fetch('https://github.com/ArchiveBox/archivebox-windows/releases/download/' + tag + '/archivebox.erofs');
    if (!response.ok) throw Error('Unkernel download failed (HTTP ' + response.status + ').');
    const partial = path + '.partial';
    try {
        await pipeline(response.body, createWriteStream(partial));
        if (!await verified(partial)) throw Error('Unkernel image checksum mismatch.');
        await rename(partial, path);
    } finally {
        await rm(partial,{force:true});
    }
    return path;
}

async function startUnkernel(directory, origin, hosts, credentials) {
    const distro = await unkernelImage();
    // Chromium, its extensions and the worker start together. Halving a
    // four-core PC starves the DevTools startup handshake under emulation.
    const cpus = Math.min(4, availableParallelism());
    const kernel = await loadKernelModule(bundledKernelUrl, {smp: cpus > 1});
    const disk = join(directory, 'archivebox.img');
    if (!existsSync(disk)) {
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
        distro,
        disks: [await openDisk(disk)],
        mounts: {
            '/mnt/archivebox': {fs: {
                'desktop.sh': await readFile(new URL('desktop.sh', import.meta.url)),
                'setup.sh': await readFile(new URL('setup.sh', import.meta.url)),
                'index.sh': await readFile(new URL('index.sh', import.meta.url)),
            }, readOnly:true},
            '/mnt/export': nodeFs(join(data, '.export')),
        },
    });
    // Only archived output crosses 9p. Guest temp files, sockets, SQLite
    // and its WAL all retain local ext4 semantics and kernel file locks.
    const dirs = await vm.exec('/bin/mkdir', ['-p', '/home/user/data/archive'], {user:'user'});
    if (dirs.exitCode !== 0) throw Error(dirs.stderr);
    await vm.mount('/home/user/data/archive', archiveFs(join(data, 'archive')));
    server = await vm.spawn('/bin/bash', ['/mnt/archivebox/setup.sh', origin, hosts], {user:'user', pty:false});
    // Pipes keep setup credentials out of process arguments, shell code and logs.
    const writer = server.stdin.getWriter();
    await writer.write(credentials);
    await writer.close();
}

async function stop(error) {
    if (stopping) return;
    stopping = true;
    clearInterval(syncing);
    if (error) report({error});
    unshare?.();
    listener.close();
    for (const socket of clients) socket.destroy();
    try {
        if (server && server.exitCode == null) {
            server.kill('SIGTERM');
            await Promise.race([server.ended, delay(10000)]);
        }
        // Finish any user-requested export before releasing the guest disk.
        await exporting;
        if (wsl && wsl.child.exitCode == null) {
            wsl.child.stdin.end('stop\n');
            const [code] = await wsl.ended;
            if (code !== 0) throw Error('Linux exited with code ' + code);
        }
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
            if (command === 'tailnet on' && (syncing || wsl)) {
                unshare?.();
                unshare = shareTailnet(device, forward, report);
            }
            if (command === 'export' && (syncing || wsl) && !stopping) {
                exporting ??= exportIndex()
                    .catch(error => report({warning:'Could not export index.sqlite3: ' + error.message}))
                    .finally(() => exporting = null);
            }
        }
    }
    await stop();
} catch (error) {
    await stop(error.message);
}
