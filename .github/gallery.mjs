// Inspect the real WebView2 in the disposable Windows runner. PowerShell
// captures the whole desktop after the requested content has painted.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
try {
    const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith(process.argv[3]));
    assert(page, 'Expected the local ArchiveBox WebView');
    page.setDefaultTimeout(60000);
    const screen = process.argv[2];
    if (screen === 'Snapshots') {
        // Empty, partial and failed results must never replace the homepage.
        await page.waitForURL('**/admin/core/snapshot/grid/');
        await page.waitForFunction(() => {
            const cards = Array.from(document.querySelectorAll('.card-thumbnail'));
            return cards.length === 4 && cards.every(card => {
                const image = card.querySelector('img');
                return image?.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > 0;
            });
        });
    } else if (screen === 'Search') {
        await page.waitForURL(url => url.pathname === '/admin/core/snapshot/' && url.searchParams.get('q') === 'pixel', {waitUntil:'domcontentloaded'});
        await page.getByText(/Pixel art for an incompetent artist/i).first().waitFor();
    } else if (screen === 'Agent') {
        await page.locator('#opencode-agent-welcome-dismiss').waitFor();
    } else {
        const forum = screen === 'ForumDL';
        const domain = forum ? 'news.ycombinator.com' : 'www.jonashietala.se';
        await page.waitForURL('**/admin/core/snapshot/grid/');
        const link = page.locator(`.card-thumbnail[href*="/${domain}/"]`);
        await link.waitFor();
        await link.click();
        const preview = page.locator('#main-frame');
        // A narrow WebView defaults to the screenshot, even for a WACZ.
        // Explicitly select the plugin and leave room to see its output.
        const toggle = page.getByRole('button', {name:'Toggle saved outputs'});
        await toggle.waitFor();
        if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
        await page.getByRole('button', {name:forum ? /^Embedded media,/ : /^Web,/}).click();
        await page.getByRole('link', {name:forum ? 'Preview forumdl' : 'Preview archivewebpage', exact:true}).click();
        await toggle.click();
        if (forum) {
            await preview.contentFrame().locator('.comment').nth(1).waitFor();
        } else {
            await page.locator('#main-frame[src*="archivewebpage.wacz"]').waitFor();
            const replay = f => f.url().includes('/replay/w/');
            const frame = page.frames().find(replay) || await page.waitForEvent('framenavigated', replay);
            await frame.locator('h1').filter({hasText:/Pixel art for an incompetent artist/i}).first().waitFor();
            // Both halves of the comparison slider decode progressively.
            // naturalWidth is available before the city has finished painting.
            for (const name of ['slider_today.png', 'slider_new.png']) {
                await frame.locator(`img[src*="${name}"]`).first().evaluate(image => image.decode());
            }
        }
        await page.mouse.move(0, 0);
    }
    // Let WebView2 composite the ready document into the desktop window.
    await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
    console.log('Rendered', screen);
} finally {
    await browser.close();
}
