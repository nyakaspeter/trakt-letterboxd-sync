import RFB from '/novnc/core/rfb.js';

const $ = (selector) => document.querySelector(selector);
let state = null;
let offline = false;
let shownPreview = null; // which preview the selection belongs to
let drawn = {}; // last drawn content of each list, so unrelated updates leave them alone
let selected = new Set();
let filter = 'changes';
let rfb = null;
let browserPinned = false;
let actionError = null;
let view = 'sync';
let settingsFilled = false;
const scrolls = {};
const narrow = matchMedia('(max-width: 1023px)'); // as in style.css

// ---- Views ----

function showView(next) {
  if (!narrow.matches && next === 'sync') next = 'import'; // wide screens always show the sync column
  if (next === view) return;
  scrolls[view] = scrollY;
  view = next;
  $('.shell').dataset.view = view;
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === view) button.ariaCurrent = 'page';
    else button.removeAttribute('aria-current');
  }
  if (view === 'settings') fillSettings();
  scrollTo(0, scrolls[view] ?? 0);
}

for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => showView(button.dataset.view));
narrow.addEventListener('change', () => showView(view));

// ---- Talking to the service ----

async function act(name, params = {}) {
  const response = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (response.status === 401) location.reload();
  const { error } = await response.json();
  await refresh();
  if (error) throw new Error(error);
}

async function click(name, params) {
  actionError = null;
  try {
    await act(name, params);
  } catch (error) {
    actionError = error.message;
    render();
  }
}

async function refresh() {
  const response = await fetch(`/api/state?v=${state?.version ?? 0}`);
  if (response.status === 401) location.reload();
  const next = await response.json();
  const changed = next.version !== state?.version;
  if (changed) state = next;
  if (changed || offline) {
    offline = false;
    render();
  }
}

async function poll() {
  await refresh().catch(() => {
    offline = true;
    renderStatus();
  });
  setTimeout(poll, 1000);
}

// ---- Status ----

const when = (time) => new Date(time).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isRunning = () => state?.job?.state === 'running';
const isConnected = () => Boolean(state?.trakt?.connected && state.letterboxd);

function describeStatus() {
  if (offline) return ['No connection', 'The service is not responding. Trying again.', 'bad'];
  const { job, attention, lastSync, lastChecked, settings } = state;
  if (isRunning()) {
    const titles = { sync: 'Syncing', preview: 'Checking period', import: 'Adding films', login: 'Connecting Letterboxd' };
    return [titles[job.kind], job.message];
  }
  if (actionError) return ['That did not work', actionError, 'bad'];
  if (attention) return ['Needs your attention', attention.message, 'bad'];
  if (job?.state === 'failed' && job.code !== 'cancelled') return ['Last run failed', job.message, 'bad'];
  if (!isConnected()) return ['Not connected', 'Connect Trakt and Letterboxd to start syncing.'];
  const parts = [];
  if (lastChecked) parts.push(`Checked ${when(lastChecked)}.`);
  if (lastSync) {
    const did = [`${lastSync.added} added`];
    if (lastSync.rated) did.push(count(lastSync.rated, 'rating'));
    if (lastSync.unlisted) did.push(`${lastSync.unlisted} off your watchlist`);
    if (lastSync.failed) did.push(`${lastSync.failed} failed`);
    parts.push(`Last result: ${did.join(', ')}.`);
  }
  if (!settings.autoSync) return ['Automatic sync is off', parts.join(' ')];
  if (!parts.length) parts.push('New watches will be added by themselves.');
  return ['Up to date', parts.join(' '), 'good'];
}

function renderStatus() {
  const [title, text, tone] = describeStatus();
  $('#status-title').textContent = title;
  if ($('#status-text').textContent !== text) $('#status-text').textContent = text;
  $('#status').dataset.tone = tone ?? '';
  // The tab a job belongs to gets a dot. Problems are always on Sync.
  const busy = !isRunning() || offline ? null : ['preview', 'import'].includes(state.job.kind) ? 'import' : 'sync';
  $('nav [data-view=sync]').dataset.tone = tone ?? (busy === 'sync' ? 'busy' : '');
  $('nav [data-view=import]').dataset.tone = busy === 'import' ? 'busy' : '';
  const job = isRunning() && !offline ? state.job : null;
  const counted = job?.total > 0;
  const track = $('#track');
  track.dataset.mode = counted ? 'count' : job ? 'busy' : 'idle';
  $('#fill').style.transform = counted ? `scaleX(${job.done / job.total})` : '';
  if (counted) track.ariaValueNow = Math.round((job.done / job.total) * 100);
  else track.removeAttribute('aria-valuenow');
  $('#status-count').textContent = counted ? `${job.done} of ${job.total}` : '';
  $('#run').textContent = job ? 'Cancel' : 'Sync now';
  $('#run').disabled = offline || (!job && !isConnected());
}

// ---- Page ----

function render() {
  if (!state) return;
  const { job, trakt, letterboxd, device, attention, preview } = state;
  const running = isRunning();
  renderStatus();

  $('#trakt-name').textContent = trakt?.connected ? trakt.username ?? 'Connected' : 'Not connected';
  $('#trakt-button').textContent = trakt?.connected ? 'Disconnect' : 'Connect';
  $('#letterboxd-name').textContent = letterboxd?.username ?? 'Not connected';
  $('#letterboxd-button').textContent = !letterboxd ? 'Connect' : attention?.code === 'letterboxd-auth' ? 'Reconnect' : 'Disconnect';
  $('#letterboxd-button').disabled = running;

  // Trakt code
  toggle($('#trakt-dialog'), Boolean(device));
  if (device) {
    $('#user-code').textContent = device.userCode ?? '';
    if (device.url) {
      $('#trakt-link').href = device.url;
      $('#trakt-link').textContent = device.url.replace('https://', '');
    }
    $('#trakt-error').textContent = device.error ?? '';
    $('#trakt-retry').disabled = !device.error;
  }

  // Browser view
  const login = running && job.kind === 'login';
  const needed = running && job.needsBrowser;
  if (needed) browserPinned = false;
  $('#browser-heading').textContent = login ? 'Sign in to Letterboxd' : needed ? 'Letterboxd asks if you are human' : 'Browser view';
  $('#browser-text').textContent = login
    ? 'Tick Remember me so you stay signed in. Your password goes straight to Letterboxd and is not stored here.'
    : needed ? 'Complete the check below. The sync then carries on by itself.' : 'This is the browser the service uses for Letterboxd.';
  $('#browser-close').textContent = needed ? 'Cancel' : 'Close';
  showBrowser(needed || browserPinned);

  // Past watches
  for (const button of $('#period').querySelectorAll('button')) button.disabled = running || !isConnected();
  if (preview && shownPreview !== preview.at) {
    shownPreview = preview.at;
    selected = new Set(preview.items.filter((i) => ['new', 'rate'].includes(i.status)).map((i) => i.play.key));
    $('#period').from.value = preview.from;
    $('#period').to.value = preview.to;
  }
  drawIfChanged('preview', [preview, filter, isConnected()], renderPreview);
  renderSelection();
  loadActivity();
  if (view === 'settings' && !settingsFilled) fillSettings(); // opened before the first state arrived
}

function toggle(dialog, open) {
  if (open && !dialog.open) dialog.showModal();
  else if (!open && dialog.open) dialog.close();
}

function drawIfChanged(name, content, draw) {
  const key = JSON.stringify(content);
  if (drawn[name] === key) return;
  drawn[name] = key;
  draw();
}

// ---- Lists ----

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const stars = (rating) => '★'.repeat(Math.floor(rating / 2)) + (rating % 2 ? '½' : '');

function filmCell(title, year, note) {
  const td = element('td', 'film', title);
  td.append(element('small', '', ` ${[year, note].filter(Boolean).join(' · ')}`));
  td.title = `${title} (${year ?? 'year unknown'})`;
  return td;
}

function starsCell(rating, kept) {
  const td = element('td', `stars${kept ? ' kept' : ''}`, stars(kept || rating || 0));
  if (kept) td.title = 'Your own Letterboxd rating stays';
  if (kept || rating) td.ariaLabel = `${(kept || rating) / 2} out of 5${kept ? ', your own Letterboxd rating, which stays' : ''}`;
  return td;
}

function stateCell(text, tone, title) {
  const td = element('td', 'state', text);
  td.dataset.tone = tone ?? '';
  td.title = title ?? text;
  return td;
}

const SELECTABLE = ['new', 'removed', 'failed', 'rate', 'rate-failed'];
const LABELS = {
  new: ['New', 'new'],
  rate: ['Rating only', 'new'],
  existing: ['In Letterboxd'],
  added: ['Added', 'new'],
  rated: ['Rating added', 'new'],
  removed: ['Deleted by you', '', 'Synced before, then deleted from Letterboxd'],
  failed: ['Not added', 'bad', 'Letterboxd did not add this film'],
  'rate-failed': ['Rating not added', 'bad'],
  'no-id': ['Cannot match', 'bad', 'Trakt has no film ID for this one'],
};

const monthName = (date) => new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const inFilter = (item, name) => name === 'all' || (item.status === 'existing') === (name === 'existing');

function renderPreview() {
  const items = state.preview?.items ?? [];
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.ariaPressed = String(button.dataset.filter === filter);
    button.querySelector('b').textContent = state.preview ? items.filter((i) => inFilter(i, button.dataset.filter)).length : '';
  }
  const visible = items.filter((i) => inFilter(i, filter)).toReversed(); // newest first, like a diary
  const rows = [];
  let month = null;
  for (const item of visible) {
    const { play } = item;
    if (play.date.slice(0, 7) !== month) {
      month = play.date.slice(0, 7);
      const heading = element('th', 'month', monthName(play.date));
      heading.colSpan = 5;
      heading.scope = 'rowgroup';
      const row = element('tr');
      row.append(heading);
      rows.push(row);
    }
    const box = element('input');
    box.type = 'checkbox';
    box.ariaLabel = `Add ${play.title}`;
    box.dataset.key = play.key;
    box.disabled = !SELECTABLE.includes(item.status);
    const first = element('td');
    first.append(box);
    const [label, tone, title] = LABELS[item.status];
    const elsewhere = item.diaryDate && item.diaryDate !== play.date ? `In Letterboxd on ${item.diaryDate}` : title;
    const row = element('tr');
    row.append(
      first, element('td', 'day', Number(play.date.slice(8))), filmCell(play.title, play.year, play.rewatch && 'rewatch'),
      starsCell(item.rating ?? (item.status === 'existing' ? play.rating : null), item.kept), stateCell(label, tone, elsewhere),
    );
    rows.push(row);
  }
  $('#rows').replaceChildren(...rows);
  $('#past-empty').textContent = visible.length ? ''
    : !isConnected() ? 'Connect both accounts, then compare any period with your Letterboxd diary.'
      : !state.preview ? 'Pick a period to compare Trakt with your Letterboxd diary. Nothing is added until you confirm.'
        : filter === 'changes' && items.length ? 'Everything from this period is already in Letterboxd.' : 'No films in this period.';
}

const chosen = () => (state.preview?.items ?? []).filter((i) => SELECTABLE.includes(i.status) && selected.has(i.play.key));

/** The button that started a job shows how far it is. */
function progressOf(kind, verb) {
  const { job } = state;
  if (!isRunning() || job.kind !== kind) return null;
  return job.total > 0 ? `${verb} ${job.done} of ${job.total}` : `${verb}…`;
}

function renderSelection() {
  for (const box of $('#rows').querySelectorAll('input')) box.checked = !box.disabled && selected.has(box.dataset.key);
  const available = (state.preview?.items ?? []).filter((i) => SELECTABLE.includes(i.status));
  const picked = chosen();
  const ratings = picked.filter((i) => i.status.startsWith('rate')).length;
  const parts = [];
  if (picked.length - ratings) parts.push(count(picked.length - ratings, 'film'));
  if (ratings) parts.push(count(ratings, 'rating'));
  const checking = progressOf('preview', 'Checking');
  const adding = progressOf('import', 'Adding');
  $('#check').textContent = checking ?? 'Check period';
  $('#import').textContent = adding ?? (parts.length ? `Add ${parts.join(' and ')}` : 'Add to Letterboxd');
  $('#import').toggleAttribute('data-busy', Boolean(adding));
  $('#import').disabled = !picked.length || isRunning();
  $('#select-all').checked = available.length > 0 && picked.length === available.length;
  $('#select-all').disabled = !available.length;
}

async function loadActivity() {
  const response = await fetch('/api/activity').catch(() => null);
  if (!response?.ok) {
    if (!$('#recent').children.length) $('#activity-empty').textContent = 'The activity could not be loaded. Reload the page to try again.';
    return;
  }
  const items = await response.json();
  drawIfChanged('activity', items, () => renderActivity(items));
}

function renderActivity(items) {
  $('#activity-empty').textContent = items.length ? '' : 'Nothing yet.';
  $('#recent').replaceChildren(...items.map((item) => {
    const row = element('tr');
    const [label, tone] = item.status === 'failed' ? ['Not added', 'bad']
      : item.status === 'synced' ? ['Added', 'new'] : item.rating ? ['Rating added', 'new'] : ['In Letterboxd'];
    row.append(element('td', 'date', item.date), filmCell(item.title, item.year), starsCell(item.rating), stateCell(label, tone, item.reason));
    return row;
  }));
}

// ---- Browser view ----

function showBrowser(show) {
  toggle($('#browser-dialog'), show);
  if (show && !rfb) {
    const view = new RFB($('#screen'), `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/view`);
    view.scaleViewport = true;
    view.addEventListener('disconnect', () => {
      if (rfb === view) rfb = null;
      setTimeout(render, 2000);
    });
    rfb = view;
  } else if (!show && rfb) {
    rfb.disconnect();
    rfb = null;
  }
}

function closeBrowser() {
  if (isRunning() && state.job.needsBrowser) click('cancel');
  browserPinned = false;
  render();
}

$('#type-form').addEventListener('submit', (event) => {
  event.preventDefault();
  for (const char of $('#type-text').value) {
    const code = char.codePointAt(0);
    rfb?.sendKey(code < 0x100 ? code : 0x01000000 + code);
  }
  event.target.reset();
  rfb?.focus({ preventScroll: true });
});
$('#browser-close').addEventListener('click', closeBrowser);
$('#browser-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeBrowser(); });

// ---- Controls ----

$('#run').addEventListener('click', () => click(isRunning() ? 'cancel' : 'syncNow'));
$('#trakt-button').addEventListener('click', () => click(state.trakt?.connected ? 'disconnectTrakt' : 'connectTrakt'));
$('#trakt-retry').addEventListener('click', () => click('connectTrakt'));
$('#trakt-cancel').addEventListener('click', () => click('cancelTraktLogin'));
$('#trakt-dialog').addEventListener('cancel', (event) => { event.preventDefault(); click('cancelTraktLogin'); });
$('#letterboxd-button').addEventListener('click', () => {
  const disconnect = $('#letterboxd-button').textContent === 'Disconnect';
  click(disconnect ? 'disconnectLetterboxd' : 'connectLetterboxd');
});

$('#open-browser').addEventListener('click', () => {
  browserPinned = true;
  render();
});

const isoDay = (date) => new Intl.DateTimeFormat('en-CA').format(date);
const setPeriod = (from) => {
  $('#period').from.value = from;
  $('#period').to.value = isoDay(new Date());
};
const daysAgo = (days) => isoDay(new Date(Date.now() - days * 86400000));
setPeriod(daysAgo(30));
for (const button of document.querySelectorAll('[data-days]')) {
  button.addEventListener('click', () => setPeriod(button.dataset.days === 'all' ? '1900-01-01' : daysAgo(button.dataset.days)));
}
$('#period').addEventListener('submit', (event) => {
  event.preventDefault();
  click('preview', Object.fromEntries(new FormData(event.target)));
});
for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => { filter = button.dataset.filter; render(); });
}
$('#rows').addEventListener('change', ({ target }) => {
  if (target.checked) selected.add(target.dataset.key);
  else selected.delete(target.dataset.key);
  renderSelection();
});
$('#select-all').addEventListener('change', ({ target }) => {
  selected = new Set(target.checked ? state.preview.items.map((i) => i.play.key) : []);
  renderSelection();
});
$('#import').addEventListener('click', () => click('importSelected', { keys: chosen().map((i) => i.play.key) }));

// ---- Settings ----

const settings = $('#settings');
const CHECKBOXES = ['autoSync', 'syncRatings', 'replaceRatings', 'cleanWatchlist'];
$('#zones').append(...Intl.supportedValuesOf('timeZone').map((zone) => new Option(zone, zone)));
function fillSettings() {
  if (!state) return;
  settingsFilled = true;
  for (const name of CHECKBOXES) settings[name].checked = state.settings[name];
  settings.intervalMinutes.value = state.settings.intervalMinutes;
  settings.windowDays.value = state.settings.windowDays;
  settings.timeZone.value = state.settings.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  $('#settings-error').textContent = '';
}

// Every change saves by itself, one after the other so an older one never lands last.
let saving = Promise.resolve();
settings.addEventListener('submit', (event) => event.preventDefault());
settings.addEventListener('change', () => {
  if (!settings.reportValidity()) return;
  const values = Object.fromEntries(new FormData(settings));
  for (const name of CHECKBOXES) values[name] = settings[name].checked;
  saving = saving.then(() => act('saveSettings', values)).then(
    () => { $('#settings-error').textContent = ''; },
    (error) => { $('#settings-error').textContent = `Not saved: ${error.message}`; },
  );
});

showView('sync');
poll();
