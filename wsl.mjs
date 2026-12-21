import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { serverImage } from './guest.mjs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';

export async function startWSL(directory, origin, hosts, report) {
    const wsl = join(process.env.SystemRoot, 'System32', 'wsl.exe');
    const root = join(directory, 'WSL');
    const name = 'ArchiveBox-' + createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0,24);
    const app = import.meta.dirname;
    const existing = existsSync(join(root,'ext4.vhdx'));
    const localDrive = [directory, app].every(path => /^[A-Za-z]:\\/.test(path));
    if (!localDrive && existing) throw Error('Choose a local drive for ArchiveBox.');
    if (!localDrive || process.arch !== 'x64' || !existsSync(wsl)) {
        if (existing) throw Error('Enable WSL 2 to open this collection.');
        return null;
    }
    if (!existing) {
        // Windows ships a launcher even on machines without a working VM.
        // Never install Windows features or change the user's default distro.
        const run = promisify(execFile);
        const options = {windowsHide:true, encoding:'utf16le'};
        try {
            await run(wsl, ['--status'], {...options,timeout:10000});
            report({status:'Preparing Linux…'});
            await run(wsl, ['--import',name,root,join(app,'wsl.tar.gz'),'--version','2'],options);
        } catch (error) {
            // Once there is a disk, never silently initialize a second
            // database next to it, even after a failed or interrupted start.
            if (existsSync(join(root,'ext4.vhdx'))) throw error;
            report({log:'WSL 2 unavailable. Using Unkernel. ' + error.message});
            return null;
        }
    }
    const image = await serverImage(true, report);
    // Keep Windows' public listener separate from WSL's loopback relay.
    const local = createServer().listen(0,'127.0.0.1');
    await once(local,'listening');
    const port = local.address().port;
    local.close();
    const child = spawn(wsl, ['--distribution',name,'--user','root','--cd','/','--exec',
        'unshare','--mount','--pid','--fork','--kill-child','--mount-proc',
        // The imported distro survives app upgrades. Launch the script from
        // this package so existing VHDX files use the same storage policy.
        'bash','-c',readFileSync(join(app,'wsl.sh'),'utf8'),'archivebox-wsl', directory.replaceAll('\\','/'), image.directory.replaceAll('\\','/'),
        image.sha256, String(port), origin, hosts], {windowsHide:true});
    child.stdin.on('error', error => report({log:error.message}));
    return {child, port, sha256:image.sha256, ended: once(child,'close')};
}
