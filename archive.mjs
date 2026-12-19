import { nodeFs } from 'unkernel';
import { sep } from 'node:path';
import { locks } from 'node:worker_threads';

function appendFile(file, path) {
    // Unkernel passes O_APPEND through 9p, but nodeFs writes at the
    // guest's cached offset. Two hooks can see the same EOF. Resolve
    // the real end on the original handle under one lock.
    const append = data => locks.request(path, async () =>
        file.write((await file.getattr()).size, data));
    if (!path.endsWith('/index.jsonl')) return {...file, write: (_, data) => append(data)};

    // One ArchiveResult can span multiple 9p writes. Publish whole
    // records so another hook cannot split a line between packets.
    const parts = [];
    async function flush() {
        if (parts.length) {
            await append(Buffer.concat(parts));
            parts.length = 0;
        }
    }
    return {
        ...file,
        async write(_, data) {
            if (!parts.length && data.at(-1) === 10) return append(data);
            parts.push(Buffer.from(data));
            if (data.at(-1) === 10) await flush();
            return data.length;
        },
        async fsync() { await flush(); await file.fsync(); },
        async close() { try { await flush(); } finally { await file.close(); } },
    };
}

export function archiveFs(directory) {
    const fs = nodeFs(directory);
    return {
        ...fs,
        async readlink(path) {
            // Windows returns native separators even for relative symlinks
            // created by Linux. The guest must resolve each ../ component
            // before 9p looks up the saved response on the host.
            const target = await fs.readlink(path);
            return sep === '/' ? target : target.replaceAll(sep, '/');
        },
        async open(path, flags) {
            const file = await fs.open(path, flags);
            return flags.append && file.write ? appendFile(file, path) : file;
        },
        async create(path, mode) {
            // 9p omits open flags on creation. The first hook to create
            // the index races with the hooks appending subsequent records.
            const file = await fs.create(path, mode);
            return path.endsWith('/index.jsonl') ? appendFile(file, path) : file;
        },
    };
}
