import { loadSettings, saveSettings } from '../lib/settings.js';
import { AdoClient, normalizeOrgUrl } from '../lib/ado.js';
import { initTheme, setTheme } from './theme.js';

initTheme();

const fields = [
  'orgUrl', 'pat', 'refreshMinutes', 'closedLookbackDays', 'showPipeline', 'environments',
  'notifyMerged', 'notifyVotes', 'notifyComments', 'notifyChecks', 'notifyDeploys',
];
const $ = (id) => document.getElementById(id);
const result = $('result');

function show(msg, ok) {
  result.textContent = msg;
  result.className = ok ? 'ok' : 'bad';
}

function read() {
  const v = {};
  for (const f of fields) {
    const el = $(f);
    v[f] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value.trim();
  }
  v.orgUrl = normalizeOrgUrl(v.orgUrl);
  return v;
}

async function test(values) {
  const client = new AdoClient({ orgUrl: values.orgUrl, pat: values.pat });
  const me = await client.me();
  const prs = await client.pullRequestsByCreator(me.id, 'active', 100);
  return `Connected as ${me.name}. ${prs.length} open PR${prs.length === 1 ? '' : 's'} found.`;
}

const s = await loadSettings();
for (const f of fields) {
  const el = $(f);
  if (el.type === 'checkbox') el.checked = !!s[f];
  else el.value = s[f] ?? '';
}

// The pipeline toggle also saves straight away; the stage list only matters when it's on.
const showPipeline = $('showPipeline');
const syncPipelineFields = () => { $('environments').disabled = !showPipeline.checked; };
syncPipelineFields();
showPipeline.addEventListener('change', async () => {
  syncPipelineFields();
  await saveSettings({ showPipeline: showPipeline.checked });
  chrome.runtime.sendMessage({ type: 'settingsChanged' });
  show(showPipeline.checked ? 'Pipeline shown on merged PRs.' : 'Pipeline hidden on merged PRs.', true);
});

// The theme applies and saves straight away: it doesn't need a connection test.
const themeSelect = $('theme');
themeSelect.value = s.theme || 'system';
themeSelect.addEventListener('change', async () => {
  setTheme(themeSelect.value);
  await saveSettings({ theme: themeSelect.value });
  show('Theme saved.', true);
});

$('test').addEventListener('click', async () => {
  const v = read();
  if (!v.orgUrl || !v.pat) return show('Enter the organisation and token first.', false);
  show('Testing…', true);
  try { show(await test(v), true); } catch (e) { show(e.message, false); }
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = read();
  if (!v.orgUrl) return show('That organisation URL does not look right.', false);
  $('orgUrl').value = v.orgUrl;
  show('Checking…', true);
  try {
    const msg = await test(v);
    await saveSettings(v);
    chrome.runtime.sendMessage({ type: 'settingsChanged' });
    show(`Saved. ${msg}`, true);
  } catch (err) {
    show(`Not saved: ${err.message}`, false);
  }
});
