// Check the copy a Windows application can open, independent of the VM.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.argv[2], {readOnly:true});
try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const urls = db.prepare("SELECT url FROM core_snapshot WHERE status = 'sealed'").all().map(row => row.url);
    assert.equal(urls.length, 6);
    for (const url of ['https://www.freebsd.org/releases/15.2R/relnotes/', 'https://archivebox.io/'])
        assert(urls.includes(url), 'Missing snapshot ' + url);
    console.log('Verified the Windows SQLite backup and both fresh URLs.');
} finally {
    db.close();
}
