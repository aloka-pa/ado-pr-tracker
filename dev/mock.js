// Mock data source for dev/preview.html, so the UI can be checked without Azure DevOps.
import { summarizePr, summarizePolicies, summarizeWorkItems, summarizeDeployments, deploymentsUnavailable } from '../src/lib/summarize.js';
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
    repository: repo('HRM-DB'), sourceRefName: 'refs/heads/bugfix/ot-rounding',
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
    title: 'Leave module: add half-day leave type', repository: repo('MTNA NET'),
    mergeStatus: 'conflicts', sourceRefName: 'refs/heads/feature/half-day',
    reviewers: [{ id: 'c', displayName: 'Kasun Silva', vote: 0, isRequired: true }, { id: 'd', displayName: 'Dilini Jay', vote: 5 }],
  }), []],
  [base(1420, {
    title: 'Upgrade shared UI components to v4', repository: repo('phr-frontend', 'Frontend'),
    autoCompleteSetBy: { id: ME },
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10, isRequired: true }, { id: 'd', displayName: 'Dilini Jay', vote: 10 }],
  }), [{ status: 'closed', comments: [{ author: { id: 'd', displayName: 'Dilini Jay' }, content: 'Looks good 👍', publishedDate: h(30) }] }]],
  [base(1425, { title: 'WIP: attendance export to CSV', isDraft: true, repository: repo('HRM-DB'), reviewers: [] }), []],
  [base(1377, {
    title: 'Fix null reference in employee search', status: 'completed', closedDate: h(26), repository: repo('core-api'),
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10 }],
  }), null],
  [base(1378, {
    title: 'Shift Definition page labels - 10.4', status: 'completed', closedDate: h(30), repository: repo('HRM-DB'),
    targetRefName: 'refs/heads/Releases/Version_10.4000.0',
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10 }],
  }), null],
  [base(1379, {
    title: 'Absence label seed', status: 'completed', closedDate: h(40), repository: repo('MTNA NET'),
    reviewers: [{ id: 'a', displayName: 'Nimal Perera', vote: 10 }],
  }), null],
  [base(1360, { title: 'Try new caching strategy', status: 'abandoned', closedDate: h(80), repository: repo('core-api'), reviewers: [] }), null],
];

const pol = (type, status, ctx = {}, blocking = true) => ({
  status, context: ctx, configuration: { isEnabled: true, isBlocking: blocking, type: { displayName: type }, settings: {} },
});
const wi = (id, type, state, title, project = 'HRM') => ({
  id, fields: { 'System.Title': title, 'System.State': state, 'System.WorkItemType': type, 'System.TeamProject': project },
});
const ticket = (items) => summarizeWorkItems(items, { orgUrl: org });
const build = { id: 50137, buildNumber: '2026.11.27-04', status: 'completed', result: 'succeeded', definition: { id: 489, name: 'HRM-DB' } };
const release = (dev, qa, qaApproval) => ({
  id: 812, name: 'Release-812', _links: { web: { href: `${org}/HRM/_releaseProgress?releaseId=812` } },
  environments: [
    { name: 'Dev main', status: dev, modifiedOn: h(25) },
    { name: 'QA main', status: qa, modifiedOn: h(3), preDeployApprovals: qaApproval ? [{ status: 'pending' }] : [] },
  ],
});
const wanted = ['Dev main', 'QA main'];

const extras = {
  1412: {
    checks: summarizePolicies([
      pol('Build', 'approved', { buildId: 50134, buildDefinitionName: 'HRM-DB (Build)' }),
      pol('Work item linking', 'approved'),
      pol('Comment requirements', 'rejected'),
    ], { orgUrl: org, project: 'Platform' }),
    workItems: ticket([wi(169672, 'Bug', 'Active', 'Overtime rounding wrong for part-time staff')]),
  },
  1398: {
    checks: summarizePolicies([pol('Build', 'rejected', { buildId: 50131, buildDefinitionName: 'MTNA-NET (Build)' })], { orgUrl: org, project: 'Platform' }),
    workItems: ticket([wi(170834, 'User Story', 'New', 'Half-day leave')]),
  },
  1420: {
    checks: summarizePolicies([pol('Build', 'running', { buildId: 50140, buildDefinitionName: 'phr-frontend (Build)' }),
      pol('Build', 'queued', { isExpired: true, buildDefinitionName: 'Lint' }, false)], { orgUrl: org, project: 'Frontend' }),
    workItems: ticket([wi(170901, 'Task', 'In Progress', 'Upgrade UI')]),
  },
  1425: { workItems: [] },
  1377: {
    workItems: ticket([wi(169643, 'Bug', 'Active', 'Null reference in search')]),
    deployments: summarizeDeployments(build, release('succeeded', 'inProgress', true), wanted, { orgUrl: org, project: 'HRM' }),
  },
  1378: {
    workItems: ticket([wi(169729, 'Task', 'Closed', 'Shift Definition labels')]),
    deployments: summarizeDeployments({ ...build, id: 48996, buildNumber: '2026.11.16-08' }, {
      id: 790, _links: { web: { href: `${org}/HRM/_releaseProgress?releaseId=790` } },
      environments: [{ name: 'Dev 10.4', rank: 1, status: 'succeeded', modifiedOn: h(29) }, { name: 'QA 10.4', rank: 2, status: 'notStarted' }],
    }, wanted, { orgUrl: org, project: 'HRM' }),
  },
  1379: { workItems: ticket([wi(169731, 'Task', 'Resolved', 'Absence label')]), deployments: deploymentsUnavailable() },
};

let seen = {};
let snapshot = {
  fetchedAt: h(0.05),
  me: { name: 'Aloka P' },
  prs: raw.map(([pr, threads]) => summarizePr(pr, {
    orgUrl: org, myId: ME, threads, lastSeen, ...(extras[pr.pullRequestId] || {}),
  })),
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
