function prepareThumbnails() {
    const shelf = document.querySelector('.stack-browser');
    if (!shelf || location.hostname !== 'archivebox.localhost') return;

    // Both card documents display this same saved screenshot. Share the
    // already requested cover, including its revision, instead of sending
    // three independent requests through the guest when a stack opens.
    const cover = document.getElementById('replay-screenshot-cover');
    if (cover?.src) {
        for (const frame of shelf.querySelectorAll('iframe[title="screenshot card"], iframe[title="archivewebpage card"]')) {
            const image = new Image();
            image.alt = '';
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
        const text = document.createElement('p');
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

if (window === window.top && location.hostname === 'archivebox.localhost') {
    document.addEventListener('DOMContentLoaded', prepareThumbnails, {once:true});
}
