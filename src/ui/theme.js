// Applies the Light / Dark / System theme from settings by setting
// <html data-theme="light|dark">. "System" follows the OS and updates live.

const media = window.matchMedia('(prefers-color-scheme: dark)');
let choice = 'system';

export function resolveTheme(pref, systemIsDark) {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemIsDark ? 'dark' : 'light';
}

export function setTheme(pref) {
  choice = pref || 'system';
  document.documentElement.dataset.theme = resolveTheme(choice, media.matches);
}

media.addEventListener('change', () => setTheme(choice));

/** Reads the saved theme (or ?theme= outside the extension) and keeps it in sync. */
export async function initTheme() {
  const inExtension = typeof chrome !== 'undefined' && !!chrome.storage?.local;
  if (!inExtension) {
    setTheme(new URLSearchParams(location.search).get('theme'));
    return;
  }
  setTheme(media.matches ? 'dark' : 'light'); // paint something sensible before storage answers
  const { settings } = await chrome.storage.local.get('settings');
  setTheme(settings?.theme);
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.settings) setTheme(changes.settings.newValue?.theme);
  });
}
