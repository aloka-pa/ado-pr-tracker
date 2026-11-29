// Mock data source for dev/preview.html, so the UI can be checked without Azure DevOps.
import { summarizePr } from '../src/lib/summarize.js';
import { markSeenInSnapshot } from '../src/lib/refresh.js';

const ME = 'me';
const org = 'https://dev.azure.com/contoso';
const repo = (name, project = 'Platform') => ({ id: name, name, project: { id: project, name: project } });
const h = (n) => new Date(Date.now() - n * 3600000).toISOString();
const base = (id, over) => ({
  pullRequestId: id, status: 'active', createdBy: { id: ME }, mergeStatus: 'succeeded',
  sourceRefName: 'refs/heads/feature/x', targetRefName: 'refs/heads/main', creationDate: h(50), ...over,
});
const lastSeen = h(10);

const raw = [
  [base(1412, {
    title: 'Payroll: fix rounding on overtime calculation for part-time staff',
    repository: repo('payroll-api'), sourceRefName: 'refs/heads/bugfix/ot-rounding',
    reviewers: [
      { id: 'a', displayName: 'Nimal Perera', vote: 10, isRequired: true },
      { id: 'b', displayName: 'Sara Fernando', vote: -5 },
      { id: 'g', displayName: '[Platform]\\Payroll Leads', vote: 0, isRequired: true, isContainer: true },
    ],
  }), [
    { status: 'active', comments: [{ author: { id: 'b', displayName: 'Sara Fernando' }, content: 'Can we add a test for the 0.5h boundary case?', publishedDate: h(2) }] },
    { status: 'fixed', comments: [{ author: { id: 'a', displayName: 'Nimal Perera' }, content: 'nit: rename variable', publishedDate: h(20) }] },
  ]],
  [base(1398, {
    title: 'Leave module: add half-day leave type', repository: repo('leave-service'),
    mergeStatus: 'conflicts', sourceRefName: 'refs/heads/feature/half-day',
    reviewers: [{ id: 'c', displayName: 'Kasun Silva', vote: 0, isRequired: true }, { id: 'd', displayName: 'Dilini Jay', vote: 5 }],
  }), []],
  [base(1420, {
    title: 'Upgrade shared UI components to v4', repository: repo('phr-frontend', 'Frontend'),
    autoCompleteSetBy: { id: ME },
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10, isRequired: true }, { id: 'd', displayName: 'Dilini Jay', vote: 10 }],
  }), [{ status: 'closed', comments: [{ author: { id: 'd', displayName: 'Dilini Jay' }, content: 'Looks good 👍', publishedDate: h(30) }] }]],
  [base(1425, { title: 'WIP: attendance export to CSV', isDraft: true, repository: repo('attendance'), reviewers: [] }), []],
  [base(1377, {
    title: 'Fix null reference in employee search', status: 'completed', closedDate: h(26), repository: repo('core-api'),
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10 }],
  }), null],
  [base(1360, { title: 'Try new caching strategy', status: 'abandoned', closedDate: h(80), repository: repo('core-api'), reviewers: [] }), null],
];

let seen = {};
let snapshot = {
  fetchedAt: h(0.05),
  me: { name: 'Aloka P' },
  prs: raw.map(([pr, threads]) => summarizePr(pr, { orgUrl: org, myId: ME, threads, lastSeen })),
  error: null,
};
const listeners = [];
const emit = () => listeners.forEach((cb) => cb(snapshot));

window.__PR_TRACKER_MOCK__ = {
  async load() { return snapshot; },
  onChange(cb) { listeners.push(cb); },
  async refresh() { await new Promise((r) => setTimeout(r, 400)); snapshot = { ...snapshot, fetchedAt: new Date().toISOString() }; emit(); },
  async markSeen(id) { ({ snapshot, seen } = markSeenInSnapshot(snapshot, seen, id)); emit(); },
  openUrl(url) { window.__lastOpened = url; console.log('open', url); },
  openOptions() { console.log('options'); },
  openTab() { location.search = '?view=tab'; },
};
