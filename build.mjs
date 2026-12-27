// npm ci && node build.mjs [x64|arm64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

const architecture = process.argv[2] ?? 'x64';
const nodeHash = {
    x64: 'b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e',
    arm64: '149eaec8839d431e279706dd85edb1d3405571a1f70b40cea217ee6500929ba4'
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
    // Pin the native runtime independently of the server images.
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
await bundle('node.exe','https://nodejs.org/dist/v26.15.1/win-' + architecture + '/node.exe',nodeHash);
await bundle('NODE-LICENSE.txt','https://raw.githubusercontent.com/nodejs/node/v26.15.1/LICENSE',
    '1566d3e45ef9276ddbf693d9eb7e4fa60d25261c13f9feebb800158294d88cc8');

// CI transfers the exact disk built from the promoted dev manifest. A
// local build can reuse a verified main run without a Docker installation.
// Keep the two architectures in a single package. Never resolve a new tag at launch.
let number = Number(process.env.GITHUB_RUN_NUMBER || 0);
if (process.env.GITHUB_ACTIONS || process.env.GUEST_SHA256) {
    for (const [file, expected] of [
        ['archivebox.erofs', process.env.GUEST_SHA256],
        ['archivebox.tar.zst', process.env.WSL_ROOT_SHA256],
        ['wsl.tar.gz', process.env.WSL_SHA256],
    ]) {
        if (await hash(join('guest',file)) !== expected) throw Error('Guest digest mismatch: ' + file);
        await cp(join('guest',file),join(out,file));
    }
    for (const file of ['version.json','wsl.json']) await cp(join('guest',file),join(out,file));
} else {
    const repo = 'ArchiveBox/archivebox-windows';
    const run = JSON.parse(execFileSync('gh', ['run','list','-R',repo,'-w','windows.yml','-b','main','-s','success',
        '--json','event,databaseId,number,displayTitle','--jq','[.[] | select(.event=="push" or .event=="schedule" or .displayTitle=="ArchiveBox dev")][0]'],
        {encoding:'utf8'}));
    if (!run?.databaseId) throw Error('No verified Windows build available');
    number = run.number;
    for (const name of ['Unkernel','WSL'])
        execFileSync('gh', ['run','download',String(run.databaseId),'-R',repo,'-n',name,'-D',out], {stdio:'inherit'});
}
const arm = JSON.parse(await readFile(join(out,'version.json'),'utf8'));
const x64 = JSON.parse(await readFile(join(out,'wsl.json'),'utf8'));
for (const guest of [arm,x64]) {
    if (!/^archivebox\/archivebox:dev@sha256:[a-f0-9]{64}$/.test(guest.image) || !guest.version || guest.version !== arm.version)
        throw Error('Expected matching ArchiveBox dev guests');
    console.log('Bundled ArchiveBox',guest.version,guest.image);
}
if (x64.sha256 !== await hash(join(out,'archivebox.tar.zst')) || !existsSync(join(out,'wsl.tar.gz')))
    throw Error('Missing or invalid WSL 2 guest');
arm.sha256 = await hash(join(out,'archivebox.erofs'));
x64.run = arm.run = number;
await writeFile(join(out,'wsl.json'),JSON.stringify(x64));
await writeFile(join(out,'version.json'),JSON.stringify(arm));
