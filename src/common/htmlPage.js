export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A small page for people outside the app: plain HTML without scripts, light and dark. `title` is escaped;
 * `body` and `head` are HTML, so escape anything in them that came from a person.
 */
export const htmlPage = (title, body, head = '<meta name="robots" content="noindex">') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}
<title>${esc(title)} · Zuneio</title>
<style>
:root{color-scheme:light dark;--bg:#faf7fd;--card:#fff;--ink:#2a2233;--soft:#6b6375;--line:#e6dff0;--brand:#8b3df5}
@media(prefers-color-scheme:dark){:root{--bg:#15101c;--card:#211a2b;--ink:#f3eef9;--soft:#b5abc2;--line:#3a3047;--brand:#8b3df5}}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center;padding:20px;box-sizing:border-box}
main{background:var(--card);border:1px solid var(--line);border-radius:24px;padding:28px;max-width:440px}
h1{font-size:24px;line-height:1.25;margin:0 0 12px}p{margin:0 0 16px}.soft{color:var(--soft);font-size:15px}
button,.button{font:inherit;font-weight:600;width:100%;min-height:48px;border-radius:24px;border:1px solid var(--line);background:none;color:inherit;margin-top:10px;cursor:pointer}
.button{display:grid;place-items:center;text-decoration:none;box-sizing:border-box}
.main{background:var(--brand)!important;border-color:var(--brand)!important;color:#fff!important}button:focus-visible,.button:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.code{font:700 30px/1.2 ui-monospace,monospace;letter-spacing:3px;text-align:center;border:2px dashed var(--line);border-radius:16px;padding:16px;margin:0 0 16px;user-select:all;-webkit-user-select:all}
img{max-width:100%;border-radius:16px;margin:0 0 16px;display:block}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
