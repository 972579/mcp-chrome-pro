/** Local pages used by the end-to-end tests and the benchmark. */
import http from 'node:http';

const html = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`;
/** Response time of the query page's API. */
export const QUERY_MS = 300;

const range = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('');

const pages = {
  '/form': html(
    'Form',
    `<form id=f>${range(8, (i) => `<label>Field ${i} <input id=i${i} name=i${i}></label><br>`)}
    <select id=s><option value=a>A</option><option value=b>B</option></select>
    <label><input type=checkbox id=c>Agree</label><button id=go type=submit>Submit</button></form><div id=out></div>
    <script>f.onsubmit=e=>{e.preventDefault();setTimeout(()=>{out.innerHTML='<p id=ok>'+[...Array(8).keys()].map(i=>document.getElementById('i'+i).value).join('|')+'|'+s.value+'|'+c.checked+'</p>'},100)}</script>`,
  ),
  '/list': html(
    'List',
    `<table id=t></table><button id=next>Next</button><span id=pg></span>
    <script>let p=0;function r(){t.innerHTML=Array.from({length:20},(_,i)=>'<tr><td>row '+(p*20+i)+'</td><td>'+(p*i)+'</td></tr>').join('');pg.textContent='page '+(p+1);next.disabled=p>=9}next.onclick=()=>{p++;setTimeout(r,20)};r()</script>`,
  ),
  '/big': html(
    'Big',
    `<main>${range(600, (i) => `<section><h3>Item ${i}</h3><p>Description of item ${i}</p><a href="#${i}">Open ${i}</a><button>Buy ${i}</button></section>`)}</main>`,
  ),
  '/link': html(
    'Link',
    '<a id=slow href="/slow">Go to slow page</a> <a id=blank href="/form" target=_blank>New tab</a>',
  ),
};

/**
 * Start the site.
 * @param {Record<string, string | ((url: URL, request: http.IncomingMessage, response: http.ServerResponse) => unknown)>} [extra]
 *   More pages: HTML, or a handler that writes the response itself.
 * @returns {Promise<{origin: string, port: number, close: () => void}>} Base address and stop function.
 */
export async function startSite(extra = {}) {
  const routes = {
    ...pages,
    // A query page like those of admin tools: type, click, wait for the API, read a table.
    '/query': html(
      'Query',
      `<input id=q><button id=go>Search</button><table id=t></table><script>go.onclick=async()=>{t.innerHTML='';const r=await fetch('/api/query?q='+encodeURIComponent(q.value));const d=await r.json();t.innerHTML=d.rows.map(x=>'<tr><td>'+x+'</td></tr>').join('')}</script>`,
    ),
    '/api/query': (url, _request, response) =>
      setTimeout(() => {
        response.setHeader('content-type', 'application/json');
        const q = url.searchParams.get('q');
        response.end(JSON.stringify({ rows: Array.from({ length: 50 }, (_, i) => `${q}-${i}`) }));
      }, QUERY_MS),
    '/favicon.ico': (_url, _request, response) => response.writeHead(204).end(),
    '/slow': (_url, _request, response) =>
      setTimeout(() => response.end(html('Slow', '<h1 id=done>Arrived</h1>')), 300),
    ...extra,
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const route = routes[url.pathname];
    if (route === undefined) return response.writeHead(404).end('not found');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (typeof route === 'function') await route(url, request, response);
    else response.end(route);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
