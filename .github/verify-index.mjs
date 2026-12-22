// Check the copy a Windows application can open, independent of the VM.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { globSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix, sep } from 'node:path';

const db = new DatabaseSync(process.argv[2], {readOnly:true});
try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const urls = db.prepare("SELECT url FROM core_snapshot WHERE status = 'sealed'").all().map(row => row.url);
    const requested = process.env.ARCHIVEBOX_TEST_URL ? [process.env.ARCHIVEBOX_TEST_URL] :
        ['https://www.freebsd.org/releases/15.2R/relnotes/', 'https://archivebox.io/'];
    assert.equal(urls.length, 4 + requested.length);
    const missing = [];
    for (const url of requested) {
        assert(urls.includes(url), 'Missing snapshot ' + url);
        // Read final results rather than counting repeated updates in JSONL.
        // A zero exit code alone doesn't mean a plugin saved anything.
        const results = db.prepare(`
            SELECT r.plugin, r.hook_name, r.status, r.output_size,
                   CASE WHEN r.status = 'failed' THEN substr(r.output_str, 1, 320) END AS error
            FROM core_archiveresult r JOIN core_snapshot s ON s.id = r.snapshot_id
            WHERE s.url = ? ORDER BY r.start_ts
        `).all(url);
        for (const row of results) {
            console.log('ArchiveResult', new URL(url).hostname, row.plugin, row.hook_name, row.status, row.output_size);
            if (row.error) console.log('Hook failure', row.plugin, JSON.stringify(row.error));
        }
        for (const plugin of ['screenshot', 'hashes']) {
            if (!results.some(r => r.plugin === plugin && r.status === 'succeeded'))
                missing.push(`${url} missing successful ${plugin}`);
        }
        // The runner can seal an interrupted capture before the next hook
        // starts. That failure lives in Snapshot.notes, not ArchiveResult.
        // Report only traceback locations and exception types, since notes
        // can include commands, environment variables and archived content.
        const {notes} = db.prepare('SELECT notes FROM core_snapshot WHERE url = ?').get(url);
        for (const entry of (notes || '').split('\n')) {
            // Nested cleanup errors have traceback frames prefixed with "|".
            const line = entry.replace(/^[\s|+]+/, '');
            const frame = line.match(/^\s*File "(?:[^"]*\/)?([\w.-]+\.py)", line (\d+), in ([\w<>.]+)/);
            const error = line.match(/^([\w.]*(?:Error|Exception|Timeout|ExceptionGroup)):/);
            if (frame) console.log('Snapshot', frame[1], frame[2], frame[3]);
            if (error) console.log('Snapshot', error[1]);
        }
    }
    // Use guest process timestamps so host polling and screenshot uploads
    // don't get charged to hooks. Arguments may contain credentials.
    const hooks = db.prepare(`
        SELECT json_extract(cmd, '$[0]') AS script, exit_code,
               round((julianday(started_at) - julianday(min(started_at) OVER ())) * 1000 * 86400) AS offset_ms,
               round((julianday(ended_at) - julianday(started_at)) * 86400000) AS ms
        FROM machine_process
        WHERE ended_at IS NOT NULL AND
              (script GLOB '*/on_CrawlSetup__*' OR script GLOB '*/on_Snapshot__*')
        ORDER BY started_at
    `).all();
    for (const {script, exit_code, ms, offset_ms} of hooks)
        console.log(`${basename(script)} ${ms} ms (exit ${exit_code}) at +${offset_ms} ms`);
    assert.deepEqual(missing, [], 'Missing outputs in the Windows index export');
    // Sealing retains historical hook lines, even if invalid. Check the
    // entire Windows copy so overlapping append writes cannot go unnoticed.
    const cwd = dirname(process.argv[2]);
    if (process.env.ARCHIVEBOX_EXPECT_VM === 'WSL') {
        // Walk both trees in Linux to compare even empty directories and
        // Linux symlinks. Hash bytes locally on each side: reading every
        // Windows file back through DrvFS dominated the shutdown check.
        const distro = execFileSync('wsl.exe',['--list','--quiet'],{encoding:'utf16le'}).match(/ArchiveBox-[0-9a-f]{24}/g);
        assert.equal(distro?.length,1);
        const guest = (script) => execFileSync('wsl.exe',['-d',distro[0],'-u','root','--cd','/home/user/data/archive',
            '--exec','unshare','--mount','bash','-ec',script,'verify',cwd.replaceAll('\\','/')],{encoding:'utf8',maxBuffer:32<<20});
        const walk = String.raw`find . -printf '%y%p\0%l\0'`;
        const entries = output => [...output.matchAll(/([^\0]+)\0([^\0]*)\0/g)].map(([,path,target]) => [path,target]).sort();
        const files = entries(guest(walk));
        assert.deepEqual(entries(guest('mkdir -p /run/drive && mount -t drvfs "${1:0:2}" /run/drive -o ro && cd "/run/drive${1:2}/archive" && ' + walk)),files);
        const sums = guest('find . -type f -exec sha256sum -z {} +').split('\0').filter(Boolean);
        assert.equal(sums.length,files.filter(([name]) => name.startsWith('f')).length);
        for (const line of sums) {
            const file = join(cwd,'archive',line.slice(66));
            assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),line.slice(0,64),file);
        }
        console.log('Verified the entire Windows archive against ext4.');
    }
    const indexes = globSync('archive/users/archivist/snapshots/*/*/*/index.jsonl', {cwd});
    assert.equal(indexes.length, requested.length);
    if (process.env.ARCHIVEBOX_EXPECT_VM === 'Unkernel') {
        // Follow a real response alias using the packaged 9p filesystem.
        // Linux reads the target relative to the directory holding the link.
        const {archiveFs} = await import('../dist/win-x64/archive.mjs');
        const root = join(cwd, 'archive');
        const fs = archiveFs(root);
        const alias = globSync('users/archivist/snapshots/*/*/*/responses/**/*', {cwd:root})
            .find(file => lstatSync(join(root, file)).isSymbolicLink());
        assert(alias, 'No captured response aliases');
        const path = '/' + alias.split(sep).join('/');
        const target = await fs.readlink(path);
        assert(!target.includes('\\'), target);
        const saved = await fs.getattr(posix.resolve(posix.dirname(path), target));
        assert.equal(saved.type, 'file');
    }
    for (const file of indexes) {
        const records = readFileSync(join(cwd, file), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        assert(records.some(r => r.type === 'Snapshot' && r.status === 'sealed'), file);
        assert(records.some(r => r.type === 'ArchiveResult' && r.plugin === 'screenshot' && r.status === 'succeeded'), file);
        // A readable screenshot alone doesn't exercise the guest's ability
        // to read back every saved response from the Windows volume.
        const hashes = join(cwd, dirname(file), 'hashes');
        const manifest = readFileSync(join(hashes, 'hashes.json'));
        assert.equal(createHash('sha256').update(manifest).digest('hex'),
            readFileSync(join(hashes, 'hashes.sha256'), 'utf8').trim(), file);
        const { files } = JSON.parse(manifest);
        const png = files.find(entry => entry.path === 'screenshot/screenshot.png');
        assert(png, file);
        const bytes = readFileSync(join(cwd, dirname(file), png.path));
        assert.equal(createHash('sha256').update(bytes).digest('hex'), png.hash, file);
    }
    console.log('Verified the Windows SQLite export and all fresh URLs.');
} finally {
    db.close();
}

// Disposable measurement only. Inspect extension failures on the public test article.
const measurement = new DatabaseSync(process.argv[2], {readOnly:true});
for (const row of measurement.prepare("SELECT stderr FROM machine_process WHERE cmd LIKE '%on_Snapshot__31_tlsnotary%' AND exit_code=1").all()) {
    for (const line of row.stderr.split('\n').filter(l=>l.startsWith('[tlsnotary]') && !l.includes('correlation') && !l.includes('caller state')))
        console.log(line.split(/[?#]/,1)[0].slice(0,180));
}
measurement.close();
