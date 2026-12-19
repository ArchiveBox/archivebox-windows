// Only the two read-only server images are shared across collections.
// The live databases, personas and mutable VM disks never enter this cache.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';

const releases = 'https://github.com/ArchiveBox/archivebox-windows/releases/download/';
const digest = /^[0-9a-f]{64}$/;
const manifest = async path => JSON.parse(await readFile(path,'utf8'));

async function verified(file, sha256) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === sha256;
}

async function download(tag, file, path, sha256) {
    if (!digest.test(sha256) || !/^(windows-dev|v1\.\d+\.\d+)$/.test(tag)) throw Error('Invalid server image version.');
    const response = await fetch(releases + tag + '/' + (tag === 'windows-dev' ? sha256 + '-' : '') + file);
    if (!response.ok) throw Error('Server image download failed (HTTP ' + response.status + ').');
    await mkdir(dirname(path),{recursive:true});
    const partial = path + '.partial';
    try {
        await pipeline(response.body,createWriteStream(partial));
        if (!await verified(partial,sha256)) throw Error('Server image checksum mismatch.');
        await rename(partial,path);
    } finally {
        await rm(partial,{force:true});
    }
}

async function images(wsl) {
    const file = wsl ? 'archivebox.tar.zst' : 'archivebox.erofs';
    const name = wsl ? 'wsl.json' : 'version.json';
    const cache = join(process.env.LOCALAPPDATA,'ArchiveBox','Images');
    const pointer = join(cache,name);
    const bundled = await manifest(join(import.meta.dirname,name));
    const saved = existsSync(pointer) ? await manifest(pointer) : null;
    const current = saved?.run > bundled.run ? saved : bundled;
    if (!digest.test(current.sha256)) throw Error('Invalid server image checksum.');
    return {file, name, cache, pointer, bundled, current};
}

export async function serverImage(wsl, report) {
    const {file, cache, bundled, current} = await images(wsl);
    const path = join(cache,current.sha256,file);
    if (current === bundled && existsSync(join(import.meta.dirname,file)))
        return {directory:import.meta.dirname, sha256:current.sha256};

    // The portable GitHub ZIP cannot fit both guests under 2 GiB. Its
    // fallback image is also available from the immutable versioned release.
    // Never silently downgrade a collection that has already migrated.
    if (!existsSync(path) || !await verified(path,current.sha256)) {
        report({status:'Downloading ArchiveBox server…'});
        await download(current === bundled ? bundled.tag : 'windows-dev',file,path,current.sha256);
    }
    return {directory:join(cache,current.sha256),sha256:current.sha256};
}

export async function updateImage(wsl, active, report) {
    const {file, name, cache, pointer, current} = await images(wsl);
    // A long-running server may outlive several promotions. Keep the disk
    // it actually opened and the staged update, not every 1.5 GB transfer.
    if (existsSync(cache)) {
        for (const entry of await readdir(cache,{withFileTypes:true})) {
            if (!entry.isDirectory() || !digest.test(entry.name) || entry.name === current.sha256 || entry.name === active) continue;
            for (const suffix of ['', '.partial'])
                await rm(join(cache,entry.name,file + suffix), {force:true});
        }
    }
    const response = await fetch(releases + 'windows-dev/images.json',{signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error('Update check returned HTTP ' + response.status);
    const next = (await response.json())[file];
    if (!Number.isSafeInteger(next?.run)) throw Error('Invalid server update version.');
    if (next.run <= current.run) return;
    if (!digest.test(next.sha256) || !/^archivebox\/archivebox:dev@sha256:[a-f0-9]{64}$/.test(next.image))
        throw Error('Invalid server update.');
    if (next.image === current.image) return;

    // Publish the pointer last. An interrupted transfer or a promotion
    // during download leaves the previous verified image selectable.
    const path = join(cache,next.sha256,file);
    await download('windows-dev',file,path,next.sha256);
    await writeFile(pointer + '.partial',JSON.stringify(next));
    await rename(pointer + '.partial',pointer);
    report({log:'ArchiveBox ' + next.version + ' is ready for the next server start.'});
}
