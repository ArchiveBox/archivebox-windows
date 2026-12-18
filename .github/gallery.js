// CI only. Drive the same WebView2 controls as a user, then let UI
// Automation know when the real content is ready for a desktop capture.
// No debugging port or remote access to the signed-in browser is needed.
if (window === top && location.hostname === '127.0.0.1') {
    document.addEventListener('DOMContentLoaded', async () => {
        const ready = async name => {
            await document.fonts.ready;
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
            await ready('Snapshots');
        } else if (path === '/admin/core/snapshot/' && new URLSearchParams(location.search).get('q') === 'pixel') {
            await wait(() => /Pixel art for an incompetent artist/i.test(document.body.innerText));
            sessionStorage.setItem('gallery','ForumDL');
            await ready('Search');
        } else if (path === '/admin/' && location.hash === '#activity') {
            // Wait for the actual two-URL crawl to reach the live monitor.
            await wait(() => {
                const monitor = document.querySelector('#progress-monitor');
                return monitor?.offsetWidth && monitor.querySelector('.crawl-header') &&
                    monitor.innerText.includes('software') && !monitor.innerText.includes('Loading status');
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
                // Each cover renders in its own document. Readability also
                // sandboxes the article, so verify its actual frame request
                // and check the saved HTML without accessing the sandbox.
                const card = name => document.querySelector(`.stack-cover iframe[title="${name} card"]`)?.contentDocument;
                const reader = await wait(() => {
                    const frame = card('readability')?.querySelector('iframe')?.contentDocument?.querySelector('#reader');
                    if (frame?.offsetWidth && frame.ownerDocument.defaultView.performance.getEntriesByName(frame.src)
                        .some(entry => entry.initiatorType === 'iframe' && entry.responseEnd > 0)) return frame;
                });
                const saved = await fetch(reader.src, {mode: 'same-origin', cache: 'force-cache'});
                if (!saved.ok || !(await saved.text()).includes('Prototypes')) throw new Error('Missing saved article text');
                const visibleImages = doc => [...(doc?.images || [])].filter(img => img.complete && img.naturalWidth > 0 && img.offsetWidth);
                await wait(() => {
                    const covers = document.querySelectorAll('.stack-cover');
                    return covers.length === 6 && [...covers].every(c => !c.querySelector('.stack-no-output')) &&
                        visibleImages(card('archivewebpage')).length && visibleImages(card('screenshot')).length &&
                        visibleImages(card('responses')).length >= 9 &&
                        card('chrome')?.querySelector('iframe')?.contentDocument?.body?.innerText.includes('Capture timeline');
                });
                sessionStorage.removeItem('gallery');
                await ready('Outputs');
            }
        }
    });
}
