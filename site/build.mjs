// Build both pages from the same Windows run. Publish only customer-facing
// screens, never a failure capture or an arbitrary file in the CI artifact.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const repo = 'https://github.com/ArchiveBox/archivebox-windows';
const canonical = 'https://windows.archivebox.io/';
const download = repo + '/releases/download/windows/ArchiveBox-Windows-x64.zip';
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const run = process.env.GITHUB_RUN_ID;
const input = process.env.SCREENSHOTS_DIR || 'screenshots';
const screens = {
    Snapshots: ['Library', 'Search saved pages and open a snapshot to see its captured files.'],
    WACZ: ['ArchiveWeb.page', 'Replay the saved pixel art article from its WACZ file.'],
    ForumDL: ['ForumDL', 'Read the archived Hacker News discussion about FreeBSD 15.2.'],
    Outputs: ['Saved outputs', 'Explore saved pages, article text, images, media and metadata.'],
    Import: ['Import URLs', 'Drop a text file from Explorer into the Library to review the links.'],
    Add: ['Add URLs', 'Review links, choose what to capture and add tags before starting a crawl.'],
    Search: ['Search Archive', 'Find pages by title, URL or saved text.'],
    Activity: ['Activity', 'Follow the progress of your crawls as ArchiveBox saves each page.'],
    Agent: ['AI Agent', 'Open the ArchiveBox agent from the Windows sidebar.'],
    Welcome: ['Welcome', 'Set up a local server or connect to an existing ArchiveBox collection.'],
    Settings: ['Settings', 'Manage your server, open your archive folder and choose when ArchiveBox starts.']
};
const captures = [];
for (const [name, [title, description]] of Object.entries(screens)) {
    const file = name + '.png';
    const bytes = await readFile(input + '/' + file);
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' || width < 660 || height < 530 ||
        !bytes.subarray(-8).equals(Buffer.from('49454e44ae426082','hex'))) throw Error('Invalid Windows screenshot: ' + file);
    if (captures.some(capture => capture.sha256 === sha256)) throw Error('Repeated Windows screenshot: ' + file);
    captures.push({ file, title, description, width, height, sha256, id:name.toLowerCase() });
}

await rm('_site', { recursive:true, force:true });
await mkdir('_site/screenshots', { recursive:true });
// Pages can serve an older PNG for a new query string. Put the digest
// in the path, keeping stable URLs for READMEs and external embeds.
const screenshot = ({file, sha256}) => `/screenshots/${sha256}/${file}`;
for (const capture of captures) {
    await cp(input + '/' + capture.file, '_site/screenshots/' + capture.file);
    await cp(input + '/' + capture.file, '_site' + screenshot(capture));
}
for (const name of ['chrome.css','chrome.js','marquee.css','marquee.js']) await cp('site/base/' + name, '_site/site-base/' + name);
for (const name of ['ArchiveBox.png', 'ArchiveBox.ico']) await cp(name, '_site/' + name);
await cp('site/style.css', '_site/style.css');
const base = file => readFile('site/base/' + file + '.html','utf8');
const windows = '<svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17"><path fill="currentColor" d="M1 1h10v10H1zm12 0h10v10H13zM1 13h10v10H1zm12 0h10v10H13z"/></svg>';
const header = (await base('header')).replace('__SITE_NAME__', 'Windows').replace('__SITE_NAV__', `
    <a href="/screenshots/">Screenshots</a>
    <a href="${repo}">GitHub ↗</a>
    <a class="abx-cta" href="${download}">Download</a>`);
const footer = `${await base('footer-start')}
    <div class="abx-footer-local">ArchiveBox for Windows · <a href="${repo}">Source on GitHub</a> · <a href="${repo}/issues">Report an issue</a></div>
    ${await base('footer-end')}`;
const image = (capture, eager=false) =>
    `<img src="${screenshot(capture)}" width="${capture.width}" height="${capture.height}" alt="ArchiveBox for Windows — ${capture.title}" ${eager ? 'fetchpriority="high"' : 'loading="lazy"'}>`;
const hero = captures[0];
const homepage = `
    <section class="hero">
      <div>
        <img class="icon" src="/ArchiveBox.png" width="64" height="64" alt="">
        <h1>ArchiveBox<br>for Windows</h1>
        <p>Keep a copy of the web on your PC. Save pages, search your collection and reopen sites long after they change.</p>
        <div class="actions">
          <a class="button primary" href="${download}">${windows} Download for Windows x64</a>
          <a href="/screenshots/">Screenshots →</a>
        </div>
        <p class="portable">Portable ZIP · <a href="#get-started">Get started</a></p>
      </div>
      <a class="screen" href="/screenshots/#snapshots">${image(hero,true)}</a>
    </section>
    <section class="features" aria-label="Windows features">
      <article>
        <h2>Save links as you browse</h2>
        <p>Paste a list of links with <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>V</kbd>. Review the URLs and add tags before starting a crawl.</p>
      </article>
      <article>
        <h2>Keep archiving in the tray</h2>
        <p>Close the window while ArchiveBox works. Open <strong>Activity</strong> from the system tray to check on downloads.</p>
      </article>
      <article>
        <h2>Open files in Explorer</h2>
        <p>In <strong>Settings</strong>, choose <strong>Open archive folder</strong> to browse the files saved for each page.</p>
      </article>
    </section>
    <section class="abx-marquee" aria-label="App screenshots">
      <div class="abx-marquee-viewport" tabindex="0" aria-label="Screenshots. Scroll sideways to explore.">
        <div class="abx-marquee-track">
          ${captures.map(c => `<a class="abx-marquee-card" href="/screenshots/#${c.id}">${image(c)}</a>`).join('\n')}
        </div>
      </div>
    </section>
    <section id="get-started">
      <h2>Get started</h2>
      <p>Extract <a href="${download}">ArchiveBox-Windows-x64.zip</a> and open <code>ArchiveBox.exe</code>. Choose where to keep your collection.</p>
      <ul>
        <li><strong>On this PC</strong><p>Choose <strong>Set up on this PC</strong> and create an administrator account. ArchiveBox uses WSL 2 when available and <a href="https://github.com/ArchiveBox/archivebox-unkernel">Unkernel</a> otherwise.</p></li>
        <li><strong>On your own server</strong><p>Enter your server address and API key under <strong>Connect to existing server</strong>. Choose <strong>Get Key</strong> to sign in with your administrator account.</p></li>
      </ul>
      <p>Once connected, open <strong>Add URLs</strong> to save your first page.</p>
    </section>`;
const gallery = `
    <div class="gallery">
      <nav aria-label="Screenshots">
        <a href="/">← ArchiveBox for Windows</a>
        <h1>Screenshots</h1>
        <ul>${captures.map(c => `<li><a href="#${c.id}">${c.title}</a></li>`).join('')}</ul>
        ${run ? `<p><a href="${repo}/actions/runs/${run}">Windows build #${run}</a></p>` : ''}
      </nav>
      <div>
        ${captures.map((c,i) => `<article id="${c.id}">
          <h2>${c.title}</h2><p>${c.description}</p>
          <figure>
            <a class="screen" href="${screenshot(c)}">${image(c,i === 0)}</a>
            <figcaption><a href="${screenshot(c)}">Full size · ${c.width} × ${c.height}</a></figcaption>
          </figure>
        </article>`).join('\n')}
      </div>
    </div>`;

// Use the same publisher as the other apps while keeping this site's own canonical URL.
const publisher = { '@id': 'https://archivebox.io/#organization' };
const metadata = {
    '@context': 'https://schema.org',
    '@graph': [
        { '@type': 'Organization', ...publisher, name: 'ArchiveBox', url: 'https://archivebox.io/',
          logo: 'https://archivebox.io/assets/icon.png',
          sameAs: ['https://github.com/ArchiveBox', 'https://x.com/ArchiveBoxApp', 'https://www.linkedin.com/company/archivebox/'] },
        { '@type': 'WebSite', '@id': canonical + '#website', url: canonical, name: 'ArchiveBox', publisher },
        { '@type': 'SoftwareApplication', '@id': canonical + '#application', url: canonical, publisher,
          name: 'ArchiveBox for Windows', operatingSystem: 'Windows', inLanguage: 'en' },
    ],
};

for (const [path, title, body] of [['','ArchiveBox for Windows',homepage],['screenshots/','Screenshots · ArchiveBox for Windows',gallery]]) {
    const description = path ? 'Explore ArchiveBox for Windows in screenshots from the Windows desktop.' :
        'Save websites, search snapshots and manage your own archive with the native ArchiveBox app for Windows.';
    await writeFile('_site/' + path + 'index.html',`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  ${path ? '' : `<script type="application/ld+json">${JSON.stringify(metadata)}</script>`}
  <link rel="canonical" href="${canonical}${path}">
  <meta name="description" content="${description}">
  <meta name="theme-color" content="#9b2854">
  <meta property="og:site_name" content="ArchiveBox">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}${path}">
  <meta property="og:image" content="${new URL(screenshot(hero),canonical)}">
  <meta property="og:image:alt" content="Snapshots in ArchiveBox for Windows">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="/ArchiveBox.ico">
  <link rel="stylesheet" href="/site-base/chrome.css?v=${revision}">
  <script src="/site-base/chrome.js?v=${revision}" defer></script>
  ${path ? '' : `<link rel="stylesheet" href="/site-base/marquee.css?v=${revision}">
  <script src="/site-base/marquee.js?v=${revision}" defer></script>`}
  <link rel="stylesheet" href="/style.css?v=${revision}">
</head>
<body>
  <a class="skip" href="#content">Skip to content</a>
  ${header}
  <main id="content">${body}</main>
  ${footer}
</body>
</html>\n`);
}
await writeFile('_site/build.json', JSON.stringify({
    revision, generatedAt:new Date().toISOString(), site:canonical, run, screenshots:captures
}, null, 2) + '\n');
await writeFile('_site/CNAME',new URL(canonical).hostname + '\n');
await writeFile('_site/.nojekyll','');
await writeFile('_site/robots.txt',`User-agent: *\nAllow: /\nSitemap: ${canonical}sitemap.xml\n`);
await writeFile('_site/sitemap.xml',`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${canonical}</loc></url><url><loc>${canonical}screenshots/</loc></url></urlset>\n`);
console.log('Built', canonical, 'with', captures.length, 'Windows screenshots.');
