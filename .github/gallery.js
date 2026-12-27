// CI only. Drive the same WebView2 controls as a user, then let UI
// Automation know when the real content is ready for a desktop capture.
// No debugging port or remote access to the signed-in browser is needed.
if (window === top && location.hostname === 'archivebox.localhost') {
    document.addEventListener('DOMContentLoaded', async () => {
        const ready = async name => {
            await document.fonts.ready;
            // The admin removes its loading bar just after DOMContentLoaded.
            // Cached thumbnails can finish before that transition.
            await wait(() => !document.querySelector('body > #progress'));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            document.title = 'ArchiveBox gallery ' + name;
        };
        const wait = async find => {
            while (!find()) await new Promise(resolve => setTimeout(resolve, 100));
            return find();
        };
        const path = location.pathname;
        const stage = sessionStorage.getItem('gallery');
        if (path === '/admin/core/snapshot/grid/') {
            if (stage) {
                const domain = stage === 'ForumDL' ? 'news.ycombinator.com' : 'www.jonashietala.se';
                const link = await wait(() => document.querySelector('.card-thumbnail[href*="/' + domain + '/"]'));
                link.click();
                return;
            }
            await wait(() => {
                const cards = [...document.querySelectorAll('.card-thumbnail')];
                return cards.length === 4 && cards.every(card => {
                    const image = card.querySelector('img');
                    return image?.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > 0;
                });
            });
            await wait(() => !document.querySelector('#progress-monitor')?.innerText.includes('Loading status'));
            // Settings hides WebView2 without unloading the first grid. Its
            // old title must not signal readiness for the next Explorer drop.
            const firstGrid = !sessionStorage.getItem('gallery.grid');
            sessionStorage.setItem('gallery.grid', 'loaded');
            await ready(firstGrid ? 'Startup' : 'Snapshots');
        } else if (path === '/admin/core/snapshot/' && new URLSearchParams(location.search).get('q') === 'pixel') {
            await wait(() => /Pixel art for an incompetent artist/i.test(document.body.innerText));
            sessionStorage.setItem('gallery','ForumDL');
            await ready('Search');
        } else if (path === '/add/') {
            await wait(() => document.querySelector('textarea[name="url"]')?.offsetWidth);
            await ready('NewURLs');
        } else if (path === '/admin/activity/') {
            // Narrow layouts hide the tag badges behind Crawl settings.
            // Match the tag on the rendered crawl without opening that menu.
            await wait(() => {
                const monitor = document.querySelector('#progress-monitor');
                return monitor?.offsetWidth && !monitor.innerText.includes('Loading status') &&
                    [...monitor.querySelectorAll('.crawl-header')].some(header =>
                        header.offsetWidth && header.querySelector('.crawl-badges')?.textContent.includes('software'));
            });
            await ready('Activity');
        } else if (path.startsWith('/admin/agent/')) {
            await wait(() => document.getElementById('opencode-agent-welcome-dismiss')?.offsetWidth);
            await ready('Agent');
        } else if (path.startsWith('/web/') && stage) {
            const forum = stage === 'ForumDL';
            const toggle = await wait(() => document.querySelector('[aria-label="Toggle saved outputs"]'));
            if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
            const group = document.querySelector(forum ? '.output-stack-embedded_media' : '.output-stack-html');
            if (group.getAttribute('aria-expanded') !== 'true') group.click();
            const preview = document.querySelector(forum ? '[aria-label="Preview forumdl"]' : '[aria-label="Preview archivewebpage"]');
            // Opening the stack already starts its first plugin. Clicking it
            // a second time would discard the replay just as it starts.
            if (!preview.closest('.selected-card')) preview.click();
            toggle.click();
            const main = () => document.getElementById('main-frame');
            if (forum) {
                await wait(() => main().contentDocument?.querySelectorAll('.comment').length >= 2);
                sessionStorage.setItem('gallery','WACZ');
                await ready('ForumDL');
            } else {
                // ReplayWeb.page embeds its viewer in open shadow roots.
                // window.frames does not enumerate those nested frames.
                function replay(root) {
                    for (const element of root.querySelectorAll("*")) {
                        const child = element.shadowRoot || element.contentDocument;
                        if (!child) continue;
                        if (child.location?.pathname.includes("/replay/w/")) return child;
                        const nested = replay(child);
                        if (nested) return nested;
                    }
                }
                const article = await wait(() => {
                    if (!main().src.includes('archivewebpage.wacz')) return;
                    const doc = replay(main().contentDocument);
                    if (/Pixel art for an incompetent artist/i.test(doc?.querySelector('h1')?.textContent)) return doc;
                });
                for (const file of ['slider_today.png','slider_new.png']) {
                    const image = await wait(() => article.querySelector('img[src*="' + file + '"]'));
                    await image.decode();
                }
                await article.fonts.ready;
                await ready('WACZ');
                // Use the existing replay. Returning to the grid and
                // reopening the same WACZ aborts in-flight range requests.
                await wait(() => toggle.getAttribute('aria-expanded') === 'true');
                if (group.getAttribute('aria-expanded') === 'true') group.click();
                await wait(() => {
                    const covers = document.querySelectorAll('.stack-cover');
                    const responses = document.querySelector('.stack-cover iframe[title="responses card"]')?.contentDocument;
                    const chrome = document.querySelector('.stack-cover iframe[title="chrome card"]')?.contentDocument;
                    return covers.length === 6 && [...covers].every(c => !c.querySelector('.stack-no-output')) &&
                        document.querySelector('.output-stack-article_text').innerText.includes('Prototypes') &&
                        [...document.querySelectorAll('.stack-cover img')].filter(img => img.naturalWidth > 0).length >= 2 &&
                        [...(responses?.images || [])].filter(img => img.complete && img.naturalWidth > 0 && img.offsetWidth).length >= 9 &&
                        chrome?.querySelector('iframe')?.contentDocument?.body?.innerText.includes('Capture timeline');
                });
                sessionStorage.removeItem('gallery');
                await ready('Outputs');
            }
        }
    });
}
