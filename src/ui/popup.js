import { needsAttention, voteLabel } from '../lib/summarize.js';
import { initTheme } from './theme.js';

initTheme();

// ---- data source: the extension, or a mock when the page is opened outside it (dev preview) ----
const inExtension = typeof chrome !== 'undefined' && !!chrome.storage?.local;
const api = inExtension
  ? {
    async load() { return (await chrome.storage.local.get('snapshot')).snapshot || null; },
    onChange(cb) { chrome.storage.onChanged.addListener((c) => { if (c.snapshot) cb(c.snapshot.newValue || null); }); },
    refresh() { return chrome.runtime.sendMessage({ type: 'refresh' }); },
    markSeen(id) { return chrome.runtime.sendMessage({ type: 'markSeen', id }); },
    openUrl(url) { chrome.tabs.create({ url }); },
    openOptions() { chrome.runtime.openOptionsPage(); },
    openTab() { chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/popup.html?view=tab') }); },
  }
  : window.__PR_TRACKER_MOCK__;

const TABS = [
  { key: 'attention', label: 'Needs attention', match: (p) => needsAttention(p) },
  { key: 'active', label: 'Open', match: (p) => p.state === 'active' || p.state === 'draft' },
  { key: 'merged', label: 'Merged', match: (p) => p.state === 'merged' },
  { key: 'abandoned', label: 'Abandoned', match: (p) => p.state === 'abandoned' },
];

const FLAG_PILLS = {
  rejected: ['Rejected', 'bad'],
  'waiting-on-you': ['Waiting on you', 'warn'],
  conflicts: ['Merge conflicts', 'bad solid'],
  'merge-blocked': ['Merge blocked', 'bad'],
  'build-failed': ['Build failed', 'bad'],
  'build-expired': ['Build expired: re-queue', 'warn'],
  'policy-blocked': ['Policy blocking', 'bad'],
  'deploy-failed': ['Deploy failed', 'bad'],
  'ticket-not-moved': ['Ticket not moved', 'warn'],
  ready: ['Ready to complete', 'ok'],
};

const STATUS = {
  passed: ['✓', 'ok'],
  failed: ['✗', 'bad'],
  running: ['◐', 'info'],
  queued: ['○', 'info'],
  expired: ['⟲', 'warn'],
  partial: ['◑', 'warn'],
  'awaiting-approval': ['⏸', 'warn'],
  canceled: ['⊘', 'muted'],
  'not-started': ['○', 'muted'],
  missing: ['?', 'muted'],
  'no-build': ['○', 'muted'],
  'no-release': ['○', 'muted'],
  'no-access': ['⚠', 'muted'],
};
const ENV_LABEL = {
  passed: 'deployed',
  failed: 'failed',
  running: 'deploying',
  queued: 'queued',
  partial: 'partially deployed',
  'awaiting-approval': 'awaiting approval',
  canceled: 'canceled',
  'not-started': 'not started',
  missing: 'stage not found',
  'no-build': 'no build yet',
  'no-release': 'no release yet',
  'no-access': 'no Release access',
};
// Ticket colours: In Progress blue, Resolved yellow, Done green.
const WI_CLASS = { Proposed: 'muted', InProgress: 'info', Resolved: 'warn', Completed: 'ok', Removed: 'muted' };

const params = new URLSearchParams(location.search);
if (params.get('view') === 'tab') document.body.classList.add('tab');

let snapshot = null;
let currentTab = null;
let query = '';

const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// Each repo always gets the same colour: its name is hashed to one of these well-spaced hues.
const REPO_HUES = [210, 150, 275, 30, 185, 330, 95, 245, 0, 55, 300, 165];
function repoHue(name = '') {
  let hash = 0;
  for (const ch of name.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return REPO_HUES[hash % REPO_HUES.length];
}

function openPr(p) {
  if (p.url) api.openUrl(p.url);
  api.markSeen(p.id);
}

function matchesQuery(p) {
  if (!query) return true;
  const hay = [p.title, p.repo, p.project, p.source, p.target, `!${p.id}`, ...p.reviewers.all.map((r) => r.name),
    ...(p.workItems || []).map((w) => `#${w.id} ${w.id} ${w.state}`)]
    .join(' ').toLowerCase();
  return hay.includes(query);
}

function reviewerChip(r) {
  return h('span', { class: `rev ${r.kind}`, title: `${r.name}: ${voteLabel(r.vote)}${r.isRequired ? ' (required)' : ''}` },
    h('span', { class: 'dot' }),
    r.name.replace(/^\[[^\]]+\]\\/, ''),
    r.isRequired ? h('span', { class: 'req', title: 'Required' }, '*') : null);
}

function linkChip(cls, url, title, ...content) {
  return url
    ? h('a', { class: `chk ${cls}`, href: url, title, onclick: (e) => { e.preventDefault(); api.openUrl(url); } }, ...content)
    : h('span', { class: `chk ${cls}`, title }, ...content);
}

function checkChip(c) {
  const [icon, cls] = STATUS[c.status] || ['•', 'muted'];
  return linkChip(cls, c.url, `${c.name}: ${c.status}${c.blocking ? '' : ' (optional)'}`,
    h('span', { class: 'ico' }, icon), c.name, c.blocking ? null : h('span', { class: 'opt' }, ' optional'));
}

function envChip(e) {
  const [icon, cls] = STATUS[e.status] || ['•', 'muted'];
  const label = ENV_LABEL[e.status] || e.status;
  return linkChip(cls, e.url, `${e.name}: ${label}${e.when ? ' · ' + new Date(e.when).toLocaleString() : ''}`,
    h('span', { class: 'ico' }, icon), h('b', {}, e.name), ` ${label}`,
    e.status === 'passed' && e.when ? h('span', { class: 'when' }, ` ${ago(e.when)}`) : null);
}

function buildChip(b) {
  const [icon, cls] = STATUS[b.status] || ['•', 'muted'];
  return linkChip(cls, b.url, `CI build ${b.definition} ${b.number}: ${b.status}`,
    h('span', { class: 'ico' }, icon), `${b.definition} ${b.number}`);
}

function deployRow(d) {
  const label = h('span', { class: 'row-label' }, 'Pipeline');
  if (!d) return null; // pipeline turned off in Settings
  if (d.error === 'no-access') {
    return h('div', { class: 'row' }, label,
      h('span', { class: 'muted' }, 'Can’t read pipelines: add Build (Read) and Release (Read) to your token in Settings.'));
  }
  return h('div', { class: 'row' }, label,
    d.build ? buildChip(d.build) : null,
    d.build && d.envs.length ? h('span', { class: 'arrow muted' }, '→') : null,
    d.envs.map(envChip),
    d.otherStages ? h('span', { class: 'muted', title: 'This release has none of the stages set in Settings, so all its stages are shown' }, '(release stages)') : null);
}

function workItemChip(w) {
  return linkChip(`wi ${WI_CLASS[w.category] || 'muted'}`, w.url, `${w.type} ${w.id}: ${w.title}`,
    h('b', {}, `#${w.id}`), ` ${w.type} · ${w.state}`);
}

function card(p) {
  const unread = p.comments?.newCount > 0;
  const closed = p.state === 'merged' || p.state === 'abandoned';
  const stamp = closed ? `${p.state === 'merged' ? 'merged' : 'closed'} ${ago(p.closedAt)}` : `opened ${ago(p.createdAt)}`;

  const pills = [];
  if (p.state === 'draft') pills.push(h('span', { class: 'pill' }, 'Draft'));
  if (p.state === 'merged') pills.push(h('span', { class: 'pill ok' }, 'Merged'));
  if (p.state === 'abandoned') pills.push(h('span', { class: 'pill' }, 'Abandoned'));
  for (const f of p.flags) if (FLAG_PILLS[f]) pills.push(h('span', { class: `pill ${FLAG_PILLS[f][1]}` }, FLAG_PILLS[f][0]));
  if (p.autoComplete && !closed) pills.push(h('span', { class: 'pill' }, 'Auto-complete'));

  const rows = [];
  if (!closed) {
    const waitingOn = [...p.reviewers.requiredPending, ...p.reviewers.pending.filter((r) => !r.isRequired)];
    if (waitingOn.length) {
      rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Waiting on'), waitingOn.map(reviewerChip)));
    }
    const voted = [...p.reviewers.rejected, ...p.reviewers.waiting, ...p.reviewers.approved];
    if (voted.length) {
      rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Voted'), voted.map(reviewerChip)));
    }
    if (!p.reviewers.all.length) rows.push(h('div', { class: 'row muted' }, 'No reviewers added'));
    const checks = (p.checks || []).filter((c) => c.kind !== 'reviewers'); // reviewers are shown above
    if (checks.length) {
      rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Checks'), checks.map(checkChip)));
    }
  } else if (p.reviewers.approved.length) {
    rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Approved by'), p.reviewers.approved.map(reviewerChip)));
  }

  if (p.state === 'merged') rows.push(deployRow(p.deployments));

  if (p.workItems?.length) {
    rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Tickets'), p.workItems.map(workItemChip)));
  } else if (p.workItems && p.state !== 'abandoned') {
    rows.push(h('div', { class: 'row' }, h('span', { class: 'row-label' }, 'Tickets'), h('span', { class: 'muted' }, 'none linked')));
  }

  let commentBlock = null;
  if (p.comments) {
    const c = p.comments;
    const summary = h('div', { class: 'row' },
      h('span', { class: 'row-label' }, 'Comments'),
      h('span', { class: c.open ? 'pill warn solid' : 'pill' }, `${c.open} open`),
      h('span', { class: 'pill' }, `${c.resolved} resolved`),
      c.newCount ? h('span', { class: 'pill new' }, `${c.newCount} new`) : null,
      c.lastActivity ? h('span', { class: 'muted' }, `last ${ago(c.lastActivity)}`) : null);
    rows.push(summary);
    if (c.recent.length) {
      commentBlock = h('div', { class: 'comments' }, c.recent.map((m) =>
        h('div', { class: `comment${m.isNew ? ' is-new' : ''}`, title: m.text }, h('b', {}, m.author), ' ', m.text.replace(/\s+/g, ' '))));
    }
  } else if (!closed) {
    rows.push(h('div', { class: 'row muted' }, 'Could not load comments'));
  }

  return h('article', { class: `card${unread ? ' unread' : ''}` },
    h('div', { class: 'repo-line' },
      h('span', { class: 'repo', style: `--repo-h:${repoHue(p.repo)}`, title: `${p.project} / ${p.repo}` }, p.repo),
      p.project ? h('span', { class: 'project muted' }, p.project) : null,
      h('span', { class: 'pr-id muted' }, `!${p.id}`)),
    h('div', { class: 'card-top' },
      h('a', {
        class: 'title', href: p.url || '#', title: `Open !${p.id} in Azure DevOps`,
        onclick: (e) => { e.preventDefault(); openPr(p); },
      }, p.title),
      h('span', { class: 'age muted' }, stamp)),
    h('div', { class: 'meta muted' },
      h('span', { class: 'branch' }, `${p.source} → ${p.target}`),
      pills),
    rows,
    commentBlock);
}

function renderTabs(prs) {
  const nav = $('tabs');
  nav.replaceChildren(...TABS.map((t) => {
    const n = prs.filter(t.match).length;
    return h('button', {
      class: `tab-btn${t.key === 'attention' && n ? ' hot' : ''}`,
      role: 'tab',
      'aria-selected': String(t.key === currentTab),
      onclick: () => { currentTab = t.key; render(); },
    }, t.label, h('span', { class: 'count' }, n));
  }));
}

function renderBanner() {
  const b = $('banner');
  if (!snapshot?.error) { b.hidden = true; return; }
  b.hidden = false;
  if (snapshot.error === 'not-configured') {
    b.replaceChildren('Add your Azure DevOps organisation and a personal access token to get started. ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); api.openOptions(); } }, 'Open settings'));
  } else {
    b.replaceChildren(`Last refresh failed: ${snapshot.error} `,
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); api.openOptions(); } }, 'Settings'));
  }
}

function render() {
  const prs = snapshot?.prs || [];
  if (!currentTab) currentTab = prs.some(needsAttention) ? 'attention' : 'active';
  renderTabs(prs);
  renderBanner();
  $('status').textContent = snapshot?.fetchedAt
    ? `${snapshot.me?.name ? snapshot.me.name + ' · ' : ''}updated ${ago(snapshot.fetchedAt)}`
    : 'Not loaded yet';

  const tab = TABS.find((t) => t.key === currentTab);
  const items = prs.filter(tab.match).filter(matchesQuery);
  const list = $('list');
  if (!items.length) {
    const msg = query ? 'Nothing matches that filter.'
      : currentTab === 'attention' ? 'Nothing needs your attention. 🎉'
        : `No ${tab.label.toLowerCase()} pull requests.`;
    list.replaceChildren(h('div', { class: 'empty' }, msg));
    return;
  }
  list.replaceChildren(...items.map(card));
}

async function doRefresh() {
  const btn = $('btn-refresh');
  btn.classList.add('spin');
  try { await api.refresh(); } finally { btn.classList.remove('spin'); }
}

$('btn-refresh').addEventListener('click', doRefresh);
$('btn-seen').addEventListener('click', () => api.markSeen(null));
$('btn-options').addEventListener('click', () => api.openOptions());
$('btn-tab').addEventListener('click', () => api.openTab());
if (document.body.classList.contains('tab')) $('btn-tab').hidden = true;
$('search').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); render(); });

api.onChange((s) => { snapshot = s; render(); });
snapshot = await api.load();
render();
// Refresh on open when the data is more than a minute old.
if (!snapshot?.fetchedAt || Date.now() - Date.parse(snapshot.fetchedAt) > 60000) doRefresh();
setInterval(render, 60000); // keep "x ago" fresh in the full-page view
