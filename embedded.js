// Reuse the server's native-app CSS and live monitor. Keep the original
// form elements, listeners, pollers and CSRF token in the main document.
function prepareThumbnails() {
    const shelf = document.querySelector('.stack-browser');
    if (!shelf || location.hostname !== '127.0.0.1') return;

    // Both card documents display this same saved screenshot. Share the
    // already requested cover, including its revision, instead of sending
    // three independent requests through the guest when a stack opens.
    const cover = document.getElementById('replay-screenshot-cover');
    if (cover?.src) {
        for (const frame of shelf.querySelectorAll('iframe[title="screenshot card"], iframe[title="archivewebpage card"]')) {
            const image = new Image();
            image.alt = '';
            image.style.cssText = 'display:block;width:100%;height:100%;object-fit:cover;object-position:top';
            image.onerror = () => image.replaceWith(frame);
            image.src = cover.src;
            frame.replaceWith(image);
        }
    }

    // Loading the full reader inside a tiny thumbnail downloads every
    // illustration and video in the article before the replay can paint.
    // Use the saved text for the thumbnail only. Keep all viewer links
    // intact, and let the plugin render older captures without content.txt.
    // Preview links open the article viewer. Only the download link points
    // at the saved file, alongside the plain text from the same snapshot.
    const article = shelf.querySelector('[data-output-path="readability/content.html"] a[download]');
    if (!article?.href) return;
    const source = new URL(article.href);
    if (source.origin !== location.origin || !source.pathname.endsWith('/readability/content.html')) return;
    source.pathname = source.pathname.replace(/html$/, 'txt');
    source.searchParams.delete('preview');
    const previews = [];
    for (const frame of shelf.querySelectorAll('iframe[title="readability card"]')) {
        const text = document.createElement('div');
        text.style.cssText = 'padding:7px 10px;height:100%;overflow:hidden;overflow-wrap:anywhere;white-space:pre-line;text-align:start;font:11px/1.4 Georgia,serif';
        frame.replaceWith(text);
        previews.push({frame,text});
    }
    if (!previews.length) return;
    fetch(source, {redirect:'error'}).then(async response => {
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain')) throw Error();
        const text = (await response.text()).trim().slice(0,1200);
        if (!text) throw Error();
        for (const preview of previews) preview.text.textContent = text;
    }).catch(() => {
        for (const {frame,text} of previews) text.replaceWith(frame);
    });
}

function prepareArchiveBox() {
    prepareThumbnails();
    const root = document.documentElement;
    root.classList.add('archivebox-native-app');
    // Both empty states receive width:100% from the results container.
    // Include the server's 18/24 px padding in that width at every zoom.
    const style = document.createElement('style');
    style.textContent = `
        /* The viewer uses a different server theme from the admin. Only
           color the top-level ArchiveBox controls, never the replay frame. */
        html.archivebox-native-app #header.archivebox-app-header,
        body > header:has(> .header-top .header-nav) {
            background: #a51c50 !important;
            border-top: 0;
        }
        body:has(> header .header-nav) > #main-frame-wrapper { border-top: 0; }
        body > #progress { max-width:100%; background: #ffffffad; }
        /* A fixed progress overlay covers the agent's composer and controls.
           The sidebar continues to show live status while the agent is open. */
        body.opencode-agent #progress-monitor { display:none !important; }
        #changelist-form .results:is(.library-empty,.search-empty-state) {
            box-sizing:border-box; max-width:100%; overflow-wrap:anywhere;
        }
        #changelist-form .library-empty h2 { background:none; color:inherit; }
    `;
    document.head.append(style);
    const monitor = document.getElementById('progress-monitor');
    if (location.pathname === '/admin/' && location.hash === '#activity' && monitor) {
        root.classList.add('archivebox-native-activity');
        document.querySelectorAll('body style').forEach(style => document.head.append(style));
        const csrf = document.querySelector('input[name="csrfmiddlewaretoken"]');
        if (monitor.classList.contains('collapsed')) {
            // The server remembers Details across pages. Expanding Activity
            // should not also expand it over every subsequent destination.
            const key = 'progress-monitor-collapsed';
            const saved = localStorage.getItem(key);
            document.getElementById('progress-collapse')?.click();
            if (saved === null) localStorage.removeItem(key);
            else localStorage.setItem(key, saved);
        }
        document.body.replaceChildren(monitor);
        if (csrf) document.body.append(csrf);
        return;
    }
    const header = document.querySelector('#header');
    if (header?.querySelector('#branding img')) {
        let crumbs = document.querySelector('.breadcrumbs');
        if (!crumbs) {
            crumbs = document.createElement('nav');
            crumbs.className = 'breadcrumbs';
            crumbs.textContent = document.querySelector('#content h1')?.textContent.trim() || document.title.split('|')[0].trim();
        }
        crumbs.setAttribute('aria-label', 'Breadcrumbs');
        header.append(crumbs);
        header.classList.add('archivebox-app-header');
    }
    const agent = document.querySelector('body.opencode-agent #content-main');
    if (agent) {
        const fit = () => {
            agent.style.minHeight = '0';
            agent.style.height = Math.max(0, innerHeight - agent.getBoundingClientRect().top) + 'px';
        };
        fit();
        window.addEventListener('resize', fit);
    }
}
if (window === window.top && ['http:', 'https:'].includes(location.protocol)) {
    document.addEventListener('DOMContentLoaded', prepareArchiveBox, {once:true});
}
