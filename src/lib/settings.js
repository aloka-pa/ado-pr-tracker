export const DEFAULT_SETTINGS = {
  orgUrl: '',
  pat: '',
  refreshMinutes: 5,
  closedLookbackDays: 14,
  notifyMerged: true,
  notifyVotes: true,
  notifyComments: true,
};

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const next = { ...(await loadSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}
