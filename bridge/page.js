// Functions that run inside Letterboxd pages. Each must be self-contained.

export function pageState() {
  return {
    origin: performance.timeOrigin,
    ready: document.readyState !== 'loading',
    url: location.href,
    challenge: Boolean(window._cf_chl_opt),
    person: window.person ? { username: window.person.username, loggedIn: window.person.loggedIn } : null,
  };
}

export function scrapeFilmRatings() {
  const films = [...document.querySelectorAll('li.griditem')].map((item) => {
    const poster = item.querySelector('[data-item-slug]');
    const name = poster?.dataset.itemName?.match(/^(.*?)(?: \((\d{4})\))?$/s);
    return {
      slug: poster?.dataset.itemSlug,
      title: name?.[1] ?? '',
      year: name?.[2] ? Number(name[2]) : null,
      rating: Number(item.querySelector('.poster-viewingdata [class*="rated-"]')?.className.match(/rated-(\d+)/)?.[1]) || null,
    };
  });
  return { films, next: document.querySelector('a.next[href*="/page/"]')?.href ?? null };
}

export function scrapeDiary() {
  const rows = [...document.querySelectorAll('tr.diary-entry-row')].map((row) => {
    const poster = row.querySelector('[data-item-slug]');
    const date = row.querySelector('a.daydate')?.getAttribute('href')
      ?.match(/\/for\/(\d{4})\/(\d{1,2})\/(\d{1,2})\//);
    const name = poster?.dataset.itemName?.match(/^(.*?)(?: \((\d{4})\))?$/s);
    return {
      id: row.dataset.viewingId,
      slug: poster?.dataset.itemSlug,
      title: name?.[1] ?? '',
      year: name?.[2] ? Number(name[2]) : null,
      rating: Number(row.querySelector('[class*="rated-"]')?.className.match(/rated-(\d+)/)?.[1]
        ?? row.querySelector('input.rateit-field')?.value) || null,
      date: date ? `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}` : null,
    };
  });
  return {
    rows,
    next: document.querySelector('a.next[href*="/page/"]')?.href ?? null,
    saysEmpty: /(has|have)(n.t| not) logged any/i.test(document.body.innerText),
  };
}

export function uploadCsv(csv) {
  const input = document.querySelector('#upload-imdb-import, input[type="file"]');
  if (!input) return false;
  const files = new DataTransfer();
  files.items.add(new File([csv], 'trakt-sync.csv', { type: 'text/csv' }));
  input.files = files.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

export function importState() {
  const button = document.querySelector('.submit-matched-films');
  const progress = document.querySelector('.import-progress')?.textContent.trim() ?? '';
  return {
    films: document.querySelectorAll('li.import-film').length,
    matched: document.querySelectorAll('li.import-film input[name="shouldImportProduction"][value="true"]').length,
    // The button also looks enabled before matching starts. Pressing it then saves nothing.
    canSubmit: /^matching complete/i.test(progress) && Boolean(button) && !button.matches('.import-button-disabled, [disabled]'),
    saved: Number(progress.match(/^saved ([\d,.\s]+)/i)?.[1].replace(/\D/g, '') ?? NaN),
    error: document.querySelector('.jnotify-message, .errormessage')?.textContent.trim() ?? '',
  };
}

export function submitImport() {
  document.querySelector('.submit-matched-films').click();
}

/** Whether the open film page says the film is in the watchlist: true, false, or null while unknown. Can press Remove. */
export function watchlistButton(remove) {
  const button = document.querySelector('[data-component-class="Watchlist"] button');
  const label = button?.getAttribute('aria-label') ?? '';
  const listed = /\bis in your watchlist|^remove .* from your watchlist/i.test(label) ? true
    : /^add .* to your watchlist/i.test(label) ? false : null;
  if (listed && remove) button.click(); // never pressed otherwise: it would add the film
  return listed;
}

export function scrapeWatchlist() {
  return {
    slugs: [...document.querySelectorAll('.js-watchlist-main-content [data-item-slug]')].map((e) => e.dataset.itemSlug),
    total: Number(document.querySelector('.js-watchlist-content')?.dataset.numEntries ?? NaN),
    next: document.querySelector('a.next[href*="/page/"]')?.href ?? null,
  };
}
