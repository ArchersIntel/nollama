// Fetch a web page and return its readable text.
module.exports = {
  name: 'fetch_url',
  description: 'Download a web page or JSON API response and return its text content.',
  parameters: { type: 'object', properties: { url: { type: 'string', description: 'http(s) URL' } }, required: ['url'] },
  async run({ url }, ctx) {
    if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) URLs are allowed');
    const res = await fetch(url, { signal: ctx.signal, headers: { 'user-agent': 'Mozilla/5.0 (Nollama)' } });
    const type = res.headers.get('content-type') || '';
    let text = await res.text();
    if (type.includes('html')) {
      text = text
        .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
    }
    return `HTTP ${res.status} ${type}\n\n${text.slice(0, 20000)}${text.length > 20000 ? '\n[truncated]' : ''}`;
  },
};
