// Reuse the server's native-app CSS and live monitor. Keep the original
// form elements, listeners, pollers and CSRF token in the main document.
function prepareArchiveBox() {
    const root = document.documentElement;
    root.classList.add('archivebox-native-app');
    // Both empty states receive width:100% from the results container.
    // Include the server's 18/24 px padding in that width at every zoom.
    const style = document.createElement('style');
    style.textContent = `
        body > #progress { max-width:100%; }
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
