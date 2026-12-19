// npm ci && node build.mjs [x64|arm64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

const architecture = process.argv[2] ?? 'x64';
const nodeHash = {
    x64: '119d6fa70e6ae1b15b90688ab6bcc8e3a2819acea021af196895cab1843645af',
    arm64: '4d817169241b9b37ec5b88617dcfed6a8f8f8640c57eaf15b54c3b8b118e9be4'
}[architecture];
if (!nodeHash) throw Error('Choose x64 or arm64.');
const out = join('dist', 'win-' + architecture);
await mkdir(out, {recursive:true});
async function hash(file) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex');
}

async function bundle(name, url, expected) {
    const path = join(out, name);
    if (existsSync(path) && await hash(path) === expected) return;
    const temp = path + '.partial';
    // A release is self-contained. The desktop runtime never resolves a
    // changing image tag or downloads code from a hosted VM or CDN.
    if (existsSync(name)) await cp(name,temp,{dereference:true});
    else {
        console.log('Bundling', name);
        const response = await fetch(url);
        if (!response.ok) throw Error(url + ' HTTP ' + response.status);
        await pipeline(response.body,createWriteStream(temp));
    }
    if (await hash(temp) !== expected) {
        await rm(temp);
        throw Error('SHA-256 mismatch: ' + name);
    }
    await rename(temp,path);
}

execFileSync('dotnet',['publish','ArchiveBox.csproj','-c','Release','-r','win-' + architecture,
    '--self-contained','true','-o',out],{stdio:'inherit'});
// Ship the locked runtime dependencies, including the DNS-SD packet codec.
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
for (const [path, entry] of Object.entries(lock.packages)) {
    if (path && !entry.dev) await cp(path, join(out,path), {recursive:true});
}
await cp('LICENSE',join(out,'LICENSE'));
await bundle('node.exe','https://nodejs.org/dist/v26.5.0/win-' + architecture + '/node.exe',nodeHash);
await bundle('NODE-LICENSE.txt','https://raw.githubusercontent.com/nodejs/node/v26.5.0/LICENSE',
    '148eacf7863ef4329224a29398623077200a27194aa075569faf4a0a85566ca5');

// CI transfers the exact disk built from the promoted dev manifest. A
// local build can reuse a verified main run without a Docker installation.
const guest = process.env.WSL_SHA256 ? 'archivebox.tar.zst' : 'archivebox.erofs';
const disk = join(out, guest);
if (process.env.GITHUB_ACTIONS || process.env.GUEST_SHA256) {
    if (await hash(join('guest',guest)) !== process.env.GUEST_SHA256)
        throw Error('Guest disk digest mismatch');
    if (process.env.WSL_SHA256) {
        if (await hash('guest/wsl.tar.gz') !== process.env.WSL_SHA256) throw Error('WSL bootstrap digest mismatch');
        await cp('guest/wsl.tar.gz',join(out,'wsl.tar.gz'));
        for (const file of ['wsl.sh','wsl.mjs']) await cp(file,join(out,file));
    }
    for (const file of [guest, 'version.json']) await cp(join('guest', file), join(out, file));
} else {
    const repo = 'ArchiveBox/archivebox-windows';
    const run = execFileSync('gh', ['run','list','-R',repo,'-w','windows.yml','-b','main','-s','success',
        '--json','event,databaseId','--jq','[.[] | select(.event=="push" or .event=="schedule")][0].databaseId'],
        {encoding:'utf8'}).trim();
    if (!/^\d+$/.test(run)) throw Error('No verified Windows build available');
    execFileSync('gh', ['run','download',run,'-R',repo,'-n','Unkernel','-D',out], {stdio:'inherit'});
}
const {image, version} = JSON.parse(await readFile(join(out, 'version.json'), 'utf8'));
if (!/^archivebox\/archivebox:dev@sha256:[0-9a-f]{64}$/.test(image) || !existsSync(disk))
    throw Error('Expected an ArchiveBox dev guest');
console.log('Bundled ArchiveBox', version, image);
