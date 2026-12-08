export function releaseMarkdownContent(markdown, showdown, document) {
    const converter = new showdown.Converter({
        ellipsis: false, tables: true, strikethrough: true,
        simplifiedAutoLink: true, excludeTrailingPunctuationFromURLs: true,
        disableForced4SpacesIndentedSublists: true,
    });
    // Template contents are inert, including while removing media from raw HTML.
    const template = document.createElement('template');
    template.innerHTML = converter.makeHtml(markdown);
    for (const image of template.content.querySelectorAll('img')) image.replaceWith(image.alt);
    return template.content;
}

export function renderReleaseNotes(markdown, tag, { DOMPurify, showdown }) {
    const fragment = releaseMarkdownContent(markdown, showdown, document);
    // A fresh sanitizer instance does not inherit SillyTavern's chat hooks.
    const content = DOMPurify(document.defaultView).sanitize(fragment, {
        RETURN_DOM_FRAGMENT: true,
        ALLOWED_TAGS: [
            'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
            'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
        ],
        ALLOWED_ATTR: ['href', 'start', 'colspan', 'rowspan'],
        ALLOW_ARIA_ATTR: false,
        ALLOW_DATA_ATTR: false,
    });
    const releaseUrl = `https://github.com/SanQianQVQ/tavern-sprint/releases/tag/${tag}`;
    for (const link of content.querySelectorAll('a[href]')) {
        let url;
        try { url = new URL(link.getAttribute('href'), releaseUrl); }
        catch { /* Preserve the label if the destination is not a URL. */ }
        if (!['https:', 'http:', 'mailto:'].includes(url?.protocol)) {
            link.removeAttribute('href');
            continue;
        }
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
    }
    return content;
}
