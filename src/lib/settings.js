export const DEFAULT_SETTINGS = {
  orgUrl: '',
  pat: '',
  refreshMinutes: 5,
  closedLookbackDays: 14,
  notifyMerged: true,
  notifyVotes: true,
  notifyComments: true,
  notifyChecks: true,
  notifyDeploys: true,
  // Show the CI build + release stages on merged PRs (off = no build/release calls at all).
  showPipeline: true,
  // Release stages to track for merged PRs, comma separated, in display order.
  environments: 'Dev main, QA main',
  theme: 'system', // 'system' | 'light' | 'dark'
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
