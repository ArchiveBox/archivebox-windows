// npm ci && node build.mjs [x64|arm64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
await bundle('archivebox.erofs',
    'https://vm.archivebox.io/runtime/artifacts/0.9.80rc5-7ce384f4769b/archivebox.erofs',
    'c43b6cc2e79bf0c42de968040672c389170bb4f60a3f28e68e8550134eb991e8');
await bundle('NODE-LICENSE.txt','https://raw.githubusercontent.com/nodejs/node/v26.5.0/LICENSE',
    '148eacf7863ef4329224a29398623077200a27194aa075569faf4a0a85566ca5');

// Live ships the native OpenCode executable, but omits its Django plugin.
// Match the installed abx-plugins version and send only those two directories
// over 9p, so startup needs neither a package manager nor a network download.
const plugins = 'abx_plugins-1.14.1';
const source = plugins + '.tar.gz';
await bundle(source,
    'https://files.pythonhosted.org/packages/46/4c/b9bc0f3a88dea80a032e2fa65b86532bc4d0507a290f94eb9da14e82e9bd/' + source,
    '3219ccdd2ddfb8435bdf00ceb02215b3f3adcc842a8664663468fe5be95c9fcb');
const stage = join(out, plugins);
await mkdir(stage, {recursive:true});
const folders = ['opencode', 'opencode_providers'];
execFileSync('tar', ['-xzf', join(out, source), '-C', stage, '--strip-components', '3',
    ...folders.map(name => plugins + '/abx_plugins/plugins/' + name)]);
// Unkernel's PATH contains a downloader called "opencode". Select the
// installed native package instead. Its --version spends 13s starting Bun
// under emulation, so use the verified version of the exact ELF in setup.sh.
const config = join(stage, 'opencode', 'config.json');
const manifest = JSON.parse(await readFile(config, 'utf8'));
const agent = manifest.required_binaries.find(binary => binary.name === '{OPENCODE_BINARY}');
agent.binproviders = 'bash';
agent.overrides.bash.version = '1.19.5';
await writeFile(config, JSON.stringify(manifest));
execFileSync('tar', ['-cf', join(out, 'opencode.tar'), '-C', stage, ...folders]);
await rm(stage, {recursive:true});
await rm(join(out, source));
