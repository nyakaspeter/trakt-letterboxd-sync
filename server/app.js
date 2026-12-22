// Jobs, scheduling and the actions the web page can call.
import { get, set } from './store.js';
import { SyncError } from './errors.js';
import { pollDeviceLogin, startDeviceLogin, userSettings } from './trakt.js';
import { LetterboxdSession } from './letterboxd.js';
import { importPreview, previewPeriod, syncNew } from './sync.js';

const DAY_MS = 86400000;
const ATTENTION = ['trakt-auth', 'letterboxd-auth', 'challenge', 'layout', 'browser'];

let current = null; // the running job; one at a time, since they share the browser and ledger
let loginAttempt = 0;
let failures = 0;
let nextAuto = Date.now() + 60000;

// ---- Jobs ----

async function notify(message) {
  if (!process.env.NOTIFY_URL) return;
  await fetch(process.env.NOTIFY_URL, { method: 'POST', body: `Letterboxd sync: ${message}`, signal: AbortSignal.timeout(15000) })
    .catch((error) => console.error(`Notification failed: ${error.message}`));
}

async function runJob(kind, { automatic = false }, fn) {
  const job = { kind, cancelled: false, needsBrowser: false };
  current = job;
  const show = (fields) => set({ job: { ...get('job'), kind, state: 'running', needsBrowser: job.needsBrowser, ...fields } });
  set({ job: null });
  show({ message: 'Starting' });
  try {
    await fn({
      progress(message, done = null, total = null) {
        if (job.cancelled) throw new SyncError('cancelled', 'Cancelled.');
        show({ message, done, total });
      },
      needBrowser(value) {
        job.needsBrowser = value;
        show({});
      },
      isCancelled: () => job.cancelled,
      interactive: !automatic,
    });
    set({ attention: null, job: { kind, state: 'done', at: Date.now() } });
    failures = 0;
  } catch (error) {
    const known = error instanceof SyncError;
    const code = known ? error.code : 'unexpected';
    const message = known ? error.message : `Something went wrong: ${error.cause?.code ?? error.message}`;
    console.error(`${kind} failed (${code}):`, known ? message : error);
    set({ job: { kind, state: 'failed', code, message, at: Date.now() } });
    if (automatic) failures++;
    if (ATTENTION.includes(code)) {
      const isNew = get('attention')?.code !== code;
      set({ attention: { code, message } });
      if (automatic && isNew) await notify(message);
    }
  } finally {
    current = null;
  }
}

const counts = (r) => ({ added: r.added.length, existing: r.existing.length, failed: r.failed.length, rated: r.rated.length, unlisted: r.unlisted });
const isConnected = () => Boolean(get('trakt')?.tokens && get('letterboxd'));

const sync = ({ automatic }) => runJob('sync', { automatic }, async (context) => {
  const result = await syncNew({ ...context, force: !automatic });
  if (result) set({ lastSync: { at: Date.now(), ...counts(result) } });
  set({ lastChecked: Date.now() });
});

/** Automatic runs back off after failures (up to a day) but never give up, so problems that clear by themselves heal. */
async function tick() {
  if (Date.now() < nextAuto || current || !get('settings').autoSync || !isConnected()) return;
  await sync({ automatic: true });
  nextAuto = Date.now() + Math.min(get('settings').intervalMinutes * 60000 * 2 ** failures, DAY_MS);
}

export function start() {
  // Rerunning an interrupted job is safe: every import re-reads the diary first.
  const job = get('job');
  if (job?.state === 'running') {
    set({ job: { kind: job.kind, state: 'failed', code: 'interrupted', message: 'The service restarted during the last run. Run it again to continue.', at: Date.now() } });
  }
  if (get('device')) set({ device: null });
  setInterval(() => { tick().catch(console.error); }, 15000);
}

/** Automatic sync starts from the moment both accounts are connected. Older watches need a backfill. */
function onConnected() {
  if (!get('syncSince') && isConnected()) set({ syncSince: new Date().toISOString() });
}

// ---- Actions ----

const exclusive = (fn) => (params) => {
  if (current) throw new SyncError('busy', 'Something is already running. Wait for it to finish or cancel it.');
  fn(params).catch(console.error); // runs on; the page follows it through the job state
};

const needsAccounts = (fn) => (params) => {
  if (!isConnected()) throw new SyncError('input', 'Connect Trakt and Letterboxd first.');
  return fn(params);
};

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

export const actions = {
  async connectTrakt() {
    const attempt = ++loginAttempt;
    const code = await startDeviceLogin();
    set({ device: { userCode: code.user_code, url: code.verification_url } });
    (async () => {
      try {
        const tokens = await pollDeviceLogin({ code, isCancelled: () => attempt !== loginAttempt });
        set({ trakt: { tokens, username: null } });
        const { user, account } = await userSettings();
        const settings = get('settings');
        set({
          trakt: { ...get('trakt'), username: user.username },
          settings: { ...settings, timeZone: settings.timeZone ?? account?.timezone ?? null },
          device: null,
        });
        if (get('attention')?.code === 'trakt-auth') set({ attention: null });
        onConnected();
      } catch (error) {
        console.error('Trakt login failed:', error.message);
        if (attempt === loginAttempt) set({ device: { error: error.message } });
      }
    })();
  },

  cancelTraktLogin() {
    loginAttempt++;
    set({ device: null });
  },

  connectLetterboxd: exclusive(() => runJob('login', {}, async (context) => {
    context.progress('Sign in to Letterboxd in the browser view');
    context.needBrowser(true);
    const session = new LetterboxdSession({ ...context, needBrowser() {} });
    try {
      const username = await session.waitForLogin(900000);
      const previous = get('lastLetterboxdUser');
      // The ledger describes one diary. It means nothing for a different account.
      if (previous && previous !== username) {
        set({ ledger: {}, ratedFilms: {}, sentRatings: {}, unlist: {}, preview: null, syncSince: null, lastMoviesActivity: null, lastSync: null });
      }
      set({ letterboxd: { username }, lastLetterboxdUser: username });
      onConnected();
    } finally {
      await session.close();
    }
  })),

  disconnectTrakt() {
    loginAttempt++;
    set({ trakt: null, device: null });
  },

  disconnectLetterboxd() {
    set({ letterboxd: null });
  },

  syncNow: needsAccounts(exclusive(() => sync({ automatic: false }))),

  preview: needsAccounts(({ from, to }) => {
    if (!isDate(from) || !isDate(to) || from > to) throw new SyncError('input', 'Pick a start date that is on or before the end date.');
    exclusive(() => runJob('preview', {}, (context) => previewPeriod({ ...context, from, to })))();
  }),

  importSelected: needsAccounts(({ keys }) => {
    if (!Array.isArray(keys) || !get('preview')) throw new SyncError('input', 'Check a period first.');
    exclusive(() => runJob('import', {}, async (context) => {
      const result = await importPreview({ ...context, keys });
      set({ lastSync: { at: Date.now(), ...counts(result) } });
    }))();
  }),

  cancel() {
    if (current) current.cancelled = true;
  },

  saveSettings({ autoSync, intervalMinutes, windowDays, timeZone, syncRatings, replaceRatings, cleanWatchlist }) {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
    } catch {
      throw new SyncError('input', `"${timeZone}" is not a time zone. Use a name like Europe/Paris.`);
    }
    set({
      settings: {
        autoSync: Boolean(autoSync),
        intervalMinutes: Math.max(15, Number(intervalMinutes) || 60),
        windowDays: Math.min(3, Math.max(0, Math.trunc(Number(windowDays)) || 0)),
        timeZone,
        syncRatings: Boolean(syncRatings),
        replaceRatings: Boolean(replaceRatings),
        cleanWatchlist: Boolean(cleanWatchlist),
      },
    });
    nextAuto = Math.min(nextAuto, Date.now() + get('settings').intervalMinutes * 60000);
  },
};
