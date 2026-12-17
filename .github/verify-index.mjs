// Check the copy a Windows application can open, independent of the VM.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const db = new DatabaseSync(process.argv[2], {readOnly:true});
try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const urls = db.prepare("SELECT url FROM core_snapshot WHERE status = 'sealed'").all().map(row => row.url);
    assert.equal(urls.length, 6);
    for (const url of ['https://www.freebsd.org/releases/15.2R/relnotes/', 'https://archivebox.io/'])
        assert(urls.includes(url), 'Missing snapshot ' + url);
    // Sealing retains historical hook lines, even if invalid. Check the
    // entire Windows copy so overlapping append writes cannot go unnoticed.
    const cwd = dirname(process.argv[2]);
    const indexes = globSync('archive/users/archivist/snapshots/*/*/*/index.jsonl', {cwd});
    assert.equal(indexes.length, 2);
    for (const file of indexes) {
        const records = readFileSync(join(cwd, file), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        assert(records.some(r => r.type === 'Snapshot' && r.status === 'sealed'), file);
        assert(records.some(r => r.type === 'ArchiveResult' && r.plugin === 'screenshot' && r.status === 'succeeded'), file);
    }
    console.log('Verified the Windows SQLite backup and both fresh URLs.');
} finally {
    db.close();
}
