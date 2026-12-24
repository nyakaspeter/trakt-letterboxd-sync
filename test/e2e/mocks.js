// Loaded into the service with NODE_OPTIONS=--import. Replaces Trakt (by wrapping fetch) and
// serves a stand-in letterboxd.com, which Chromium reaches through an /etc/hosts entry.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

if (process.argv[1]?.endsWith('server/index.js')) {
  const mock = {
    history: [], ratings: [], filmRatings: {}, activity: 1, refreshToken: null, tokenCount: 0, polls: 0, tokenLife: 604800,
    films: {}, // tmdb id -> { slug, title, year }
    watchlist: [], hideWatchlist: false, diary: [], nextViewing: 1000, loggedIn: false, broken: false, challenge: false, hits: [],
  };

  // ---- Trakt ----
  const realFetch = globalThis.fetch;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const issue = () => {
    mock.refreshToken = `refresh${++mock.tokenCount}`;
    return json({
      access_token: `access${mock.tokenCount}`, refresh_token: mock.refreshToken,
      expires_in: mock.tokenLife, created_at: Math.floor(Date.now() / 1000), token_type: 'bearer', scope: 'public',
    });
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (!url.hostname.endsWith('trakt.tv')) return realFetch(input, init);
    if (!init.headers['User-Agent']) return json({}, 403);
    const body = init.body ? JSON.parse(init.body) : {};
    switch (url.pathname) {
      case '/oauth/device/code':
        if (body.client_id !== 'good') return json({ error: 'invalid_client' }, 401);
        return json({ device_code: 'dev', user_code: 'ABCD1234', verification_url: 'https://auth.trakt.tv/activate', expires_in: 60, interval: 1 });
      case '/oauth/device/token':
        return ++mock.polls < 3 ? json({}, 400) : issue();
      case '/oauth/token': // refresh tokens are single-use
        return body.refresh_token === mock.refreshToken ? issue() : json({ error: 'invalid_grant' }, 400);
      default:
    }
    if (init.headers.Authorization !== `Bearer access${mock.tokenCount}`) return json({}, 401);
    if (url.pathname === '/users/settings') return json({ user: { username: 'sam' }, account: { timezone: 'Europe/Paris' } });
    if (url.pathname === '/sync/last_activities') return json({ movies: { watched_at: `activity${mock.activity}`, rated_at: `ratings${JSON.stringify(mock.ratings)}` } });
    if (url.pathname === '/sync/history/movies' || url.pathname === '/sync/ratings/movies') {
      const list = url.pathname.includes('ratings') ? mock.ratings : mock.history;
      const page = Number(url.searchParams.get('page'));
      const limit = Math.min(Number(url.searchParams.get('limit')), 10); // clamped, like Trakt
      return json(list.slice((page - 1) * limit, page * limit));
    }
    return json({}, 404);
  };

  // ---- Letterboxd ----
  const html = (body, person = true) => `<!doctype html><title>Mock</title><body>${person
    ? `<script>window.person={username:${JSON.stringify(mock.loggedIn ? 'Sam' : '')},loggedIn:${mock.loggedIn}}</script>` : ''}${body}</body>`;

  function diaryPage(path) {
    const [, year, month, page = '1'] = path.match(/\/for\/(\d{4})(?:\/(\d{1,2}))?(?:\/page\/(\d+))?\/$/);
    const prefix = month ? `${year}-${month.padStart(2, '0')}` : year;
    const all = mock.diary.filter((e) => e.date.startsWith(prefix)).sort((a, b) => b.date.localeCompare(a.date));
    const rows = all.slice((page - 1) * 50, page * 50);
    const base = path.replace(/page\/\d+\/$/, '');
    const tag = mock.broken ? 'section' : 'tr';
    return html(`<table>${rows.map((e) => `<${tag} class="diary-entry-row" data-viewing-id="${e.id}"><td><a class="daydate" href="/sam/diary/films/for/${e.date.replaceAll('-', '/')}/">x</a></td>
      <td><div data-item-name="${e.title} (${e.year})" data-item-slug="${e.slug}"></div></td><td><span class="rating ${e.rating ? `rated-${e.rating}` : ''}"></span></td></${tag}>`).join('')}</table>
      ${rows.length || mock.broken ? '' : "<p>Sam hasn’t logged any entries for films during this period.</p>"}
      <a class="next" href="/sam/diary/for/1/">Next Month</a>
      ${all.length > page * 50 ? `<a class="next" href="${base}page/${Number(page) + 1}/">Older</a>` : ''}`);
  }

  function parseCsv(text) {
    const [head, ...lines] = text.trim().split('\n').map((line) => (
      [...line.matchAll(/(?:^|,)(?:"((?:\\"|[^"])*)"|([^,]*))/g)].map((m) => (m[1] ?? m[2]).replaceAll('\\"', '"'))
    ));
    return lines.map((line) => Object.fromEntries(head.map((h, i) => [h, line[i]])));
  }

  let uploaded = [];
  createServer({ key: readFileSync('/mocks/key.pem'), cert: readFileSync('/mocks/cert.pem') }, async (request, response) => {
    const { pathname } = new URL(request.url, 'https://letterboxd.com');
    let body = '';
    for await (const part of request) body += part;
    const reply = (text, status = 200) => { response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(text); };

    if (pathname === '/mock') { // test control
      Object.assign(mock, body ? JSON.parse(body) : {});
      response.end(JSON.stringify(mock));
      return;
    }
    if (pathname !== '/favicon.ico') mock.hits.push(pathname);
    if (mock.challenge) return reply(html('<script>window._cf_chl_opt={}</script>Just a moment...', false), 403);
    if (pathname === '/sign-in/') return reply(html('<form action="/do-login" method="post"><input name="user"><button>Sign in</button></form>'));
    if (pathname === '/do-login') { mock.loggedIn = true; return reply(html('Home')); }
    if (pathname.includes('/diary/films/for/')) return reply(diaryPage(pathname));
    if (pathname.toLowerCase() === '/sam/films/' && !mock.broken) {
      const slugs = [...new Set([...mock.diary.map((e) => e.slug), ...Object.keys(mock.filmRatings)])];
      return reply(html(`<ul>${slugs.map((slug) => {
        const film = Object.values(mock.films).find((f) => f.slug === slug);
        return `<li class="griditem"><div data-item-slug="${slug}" data-item-name="${film.title.replaceAll('"', '&quot;')} (${film.year})"></div>
          <p class="poster-viewingdata"><span class="rating rated-${mock.filmRatings[slug] ?? ''}"></span></p></li>`;
      }).join('')}</ul>`));
    }
    if (pathname.startsWith('/tmdb/')) {
      const film = mock.films[pathname.split('/')[2]];
      if (!film) return reply(html('Film not found'), 404);
      response.writeHead(302, { Location: `/film/${film.slug}/` });
      return response.end();
    }
    if (pathname.startsWith('/film/')) { // the button says "Add" until the page has loaded its data, as on the real site
      const slug = pathname.split('/')[2];
      return reply(html(`<div data-component-class="Watchlist"></div><script>
        const slug=${JSON.stringify(slug)},box=document.querySelector('div');let listed=false;
        const draw=()=>{box.innerHTML='<button></button>';const b=box.firstChild;
          b.setAttribute('aria-label',listed?'This film is in your watchlist':'Add this film to your watchlist');
          b.onclick=async()=>{listed=!listed;draw();await new Promise(r=>setTimeout(r,500));fetch('/toggle/'+slug+'/'+listed,{method:'POST'})}};
        setTimeout(draw,300);setTimeout(()=>{listed=${mock.watchlist.includes(slug)};draw()},1500)</script>`));
    }
    if (pathname.startsWith('/toggle/')) {
      const [, , slug, listed] = pathname.split('/');
      mock.watchlist = mock.watchlist.filter((s) => s !== slug);
      if (listed === 'true') mock.watchlist.push(slug);
      return response.end();
    }
    if (pathname.toLowerCase().startsWith('/sam/watchlist/')) {
      const page = Number(pathname.match(/page\/(\d+)/)?.[1] ?? 1);
      const shown = mock.watchlist.slice((page - 1) * 5, page * 5);
      return reply(html(`<div class="js-watchlist-content" data-num-entries="${mock.watchlist.length + (mock.hideWatchlist ? 1 : 0)}"><section class="js-watchlist-main-content">
        ${shown.map((s) => `<div data-item-slug="${s}"></div>`).join('')}</section></div>
        ${mock.watchlist.length > page * 5 ? `<a class="next" href="/sam/watchlist/page/${page + 1}/">Older</a>` : ''}`));
    }
    if (pathname === '/import/') {
      return reply(html(`<form action="/import/csv/" method="post" enctype="multipart/form-data"><input type="file" id="upload-imdb-import" name="file"></form>
        <script>document.querySelector('input').addEventListener('change', (e) => e.target.form.submit())</script>`));
    }
    if (pathname === '/import/csv/') {
      uploaded = parseCsv(body.slice(body.indexOf('tmdbID'), body.lastIndexOf('\r\n--')));
      return reply(html(`<ul id="import-films">${uploaded.map((r) => `<li class="import-film">${r.Title}<input type="hidden" name="shouldImportProduction" value="${Boolean(mock.films[r.tmdbID])}"></li>`).join('')}</ul>
        <a href="#" class="submit-matched-films">Import</a><p class="import-progress">0 titles matched from ${uploaded.length} in your file.</p>
        <script>const b=document.querySelector('.submit-matched-films'),p=document.querySelector('.import-progress');let matched=false;
        setTimeout(()=>b.classList.add('import-button-disabled'),700);
        setTimeout(()=>{matched=true;b.classList.remove('import-button-disabled');p.textContent='Matching complete. Check the results and complete your import below.'},1500);
        b.onclick=async()=>{const ok=matched;p.textContent='0 titles processed from ${uploaded.length} in your file.';
          const n=ok?await (await fetch('/import/save',{method:'POST'})).text():0;p.textContent='Saved '+n+' titles.'}</script>`));
    }
    if (pathname === '/import/save') {
      let saved = 0;
      for (const row of uploaded) {
        const film = mock.films[row.tmdbID];
        if (!film || row.Rating10 === '') continue; // the service must never send an empty rating
        saved++;
        let entry = mock.diary.find((e) => e.slug === film.slug && e.date === row.WatchedDate);
        if (!entry) {
          entry = { id: String(mock.nextViewing++), ...film, date: row.WatchedDate };
          mock.diary.push(entry);
        }
        if (row.Rewatch) entry.rewatch = row.Rewatch;
        if (row.Rating10) {
          entry.rating = Number(row.Rating10);
          mock.filmRatings[film.slug] = entry.rating;
        }
      }
      return response.end(String(saved));
    }
    return reply(html('Home'));
  }).listen(443, '0.0.0.0');
}
