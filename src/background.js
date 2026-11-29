import { AdoClient } from './lib/ado.js';
import { loadSettings } from './lib/settings.js';
import { runRefresh, markSeenInSnapshot, badgeFor, eventMessage, eventAllowed } from './lib/refresh.js';

const ALARM = 'refresh';
let inFlight = null;

async function getState() {
  const { snapshot, seen } = await chrome.storage.local.get(['snapshot', 'seen']);
  return { snapshot: snapshot || null, seen: seen || {} };
}

async function setBadge(snapshot) {
  const b = badgeFor(snapshot);
  await chrome.action.setBadgeText({ text: b.text });
  await chrome.action.setBadgeBackgroundColor({ color: b.color });
}

async function scheduleAlarm() {
  const { refreshMinutes } = await loadSettings();
  await chrome.alarms.clear(ALARM);
  await chrome.alarms.create(ALARM, { periodInMinutes: Math.max(1, Number(refreshMinutes) || 5), delayInMinutes: 0.1 });
}

async function refresh() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const settings = await loadSettings();
    const { snapshot: prev, seen } = await getState();
    if (!settings.orgUrl || !settings.pat) {
      const snapshot = { ...(prev || { prs: [] }), error: 'not-configured' };
      await chrome.storage.local.set({ snapshot });
      await setBadge(null);
      return snapshot;
    }
    try {
      const client = new AdoClient({ orgUrl: settings.orgUrl, pat: settings.pat });
      const result = await runRefresh({ client, settings, prev: prev?.error ? null : prev, seen });
      await chrome.storage.local.set({ snapshot: result.snapshot, seen: result.seen });
      await setBadge(result.snapshot);
      for (const e of result.events) {
        if (!eventAllowed(e, settings)) continue;
        const { title, message } = eventMessage(e);
        chrome.notifications.create(`pr|${e.pr.id}|${Date.now()}|${e.pr.url}`, {
          type: 'basic', iconUrl: 'icons/icon128.png', title, message, priority: 1,
        });
      }
      return result.snapshot;
    } catch (err) {
      const snapshot = { ...(prev || { prs: [] }), error: err.message || String(err), errorAt: new Date().toISOString() };
      await chrome.storage.local.set({ snapshot });
      await setBadge(snapshot);
      return snapshot;
    }
  })();
  try { return await inFlight; } finally { inFlight = null; }
}

async function markSeen(id) {
  const { snapshot, seen } = await getState();
  if (!snapshot) return null;
  const next = markSeenInSnapshot(snapshot, seen, id);
  await chrome.storage.local.set({ snapshot: next.snapshot, seen: next.seen });
  await setBadge(next.snapshot);
  return next.snapshot;
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await scheduleAlarm();
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(scheduleAlarm);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) refresh(); });

chrome.notifications.onClicked.addListener(async (id) => {
  const [, prId, , ...rest] = id.split('|');
  const url = rest.join('|');
  if (url) chrome.tabs.create({ url });
  await markSeen(Number(prId));
  chrome.notifications.clear(id);
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg?.type) {
      case 'refresh': return refresh();
      case 'markSeen': return markSeen(msg.id ?? null);
      case 'settingsChanged':
        await chrome.storage.local.remove('snapshot');
        await scheduleAlarm();
        return refresh();
      default: return null;
    }
  })().then(reply, (e) => reply({ error: String(e) }));
  return true; // async reply
});
