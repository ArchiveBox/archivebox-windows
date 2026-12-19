import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';

export async function startWSL(directory, origin, hosts, report) {
    const wsl = join(process.env.SystemRoot, 'System32', 'wsl.exe');
    const root = join(directory, 'WSL');
    const name = 'ArchiveBox-' + createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0,24);
    const app = import.meta.dirname;
    if (![directory, app].every(path => /^[A-Za-z]:\\/.test(path))) throw Error('Choose a local drive for ArchiveBox.');
    if (!existsSync(join(root,'ext4.vhdx'))) {
        report({status:'Preparing Linux…'});
        await promisify(execFile)(wsl, ['--import',name,root,join(app,'wsl.tar.gz'),'--version','2'],
            {windowsHide:true, encoding:'utf16le'});
    }
    // The packaged root includes desktop scripts as well as the dev image.
    const {sha256} = JSON.parse(await readFile(join(app,'version.json'),'utf8'));
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('Missing ArchiveBox disk digest.');
    // Keep Windows' public listener separate from WSL's loopback relay.
    const local = createServer().listen(0,'127.0.0.1');
    await once(local,'listening');
    const port = local.address().port;
    local.close();
    const child = spawn(wsl, ['--distribution',name,'--user','root','--cd','/','--exec',
        'unshare','--mount','--pid','--fork','--kill-child','--mount-proc',
        'bash','/usr/local/bin/archivebox-wsl', directory.replaceAll('\\','/'), app.replaceAll('\\','/'),
        sha256, String(port), origin, hosts], {windowsHide:true});
    child.stdin.on('error', error => report({log:error.message}));
    return {child, port, ended: once(child,'close')};
}
