import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizePolicies, summarizeWorkItems, summarizeDeployments, guessCategory,
  summarizePr, diffSnapshots, needsAttention, envStatus, parseEnvList,
} from '../src/lib/summarize.js';
import { pickBuild, runRefresh, eventMessage } from '../src/lib/refresh.js';
import { AdoClient } from '../src/lib/ado.js';

const ORG = 'https://dev.azure.com/acme';
const ME = 'me';
const repo = { id: 'r1', name: 'HRM-DB', project: { id: 'p1', name: 'HRM' } };
const pr = (over = {}) => ({
  pullRequestId: 7, title: 'Fix', status: 'active', createdBy: { id: ME }, repository: repo,
  sourceRefName: 'refs/heads/f', targetRefName: 'refs/heads/main', creationDate: '2026-11-20T00:00:00Z',
  reviewers: [{ id: 'a', displayName: 'A', vote: 10, isRequired: true }], ...over,
});

const policy = (type, status, extra = {}) => ({
  status,
  configuration: { isEnabled: true, isBlocking: extra.blocking ?? true, type: { displayName: type }, settings: extra.settings || {} },
  context: extra.context || {},
});

test('summarizePolicies maps build, reviewers and work item policies', () => {
  const checks = summarizePolicies([
    policy('Build', 'rejected', { context: { buildId: 50134, buildDefinitionName: 'HRM-DB (Build)' } }),
    policy('Minimum number of reviewers', 'approved'),
    policy('Work item linking', 'approved'),
    policy('Comment requirements', 'notApplicable'),
    policy('Build', 'queued', { blocking: false, settings: { displayName: 'Lint' }, context: { isExpired: true } }),
  ], { orgUrl: ORG, project: 'HRM' });
  assert.deepEqual(checks.map((c) => `${c.name}:${c.status}:${c.blocking}`), [
    'HRM-DB (Build):failed:true', 'Lint:expired:false', 'Reviewers:passed:true', 'Linked work item:passed:true',
  ]);
  assert.equal(checks[0].url, 'https://dev.azure.com/acme/HRM/_build/results?buildId=50134');
});

test('summarizePolicies shows a policy configured twice only once, worst status wins', () => {
  const checks = summarizePolicies([
    policy('Work item linking', 'approved'),
    policy('Work item linking', 'approved'),
    policy('Comment requirements', 'approved', { blocking: false }),
    policy('Comment requirements', 'rejected'),
    policy('Merge strategy', 'approved'),
    policy('Merge strategy', 'approved'),
    policy('Build', 'approved', { settings: { displayName: 'Build Validation' } }),
  ]);
  assert.deepEqual(checks.map((c) => `${c.name}:${c.status}:${c.blocking}`), [
    'Comments resolved:failed:true', 'Linked work item:passed:true', 'Merge strategy:passed:true', 'Build Validation:passed:true',
  ]);
});

test('failed blocking build flags the PR and blocks "ready"', () => {
  const checks = summarizePolicies([policy('Build', 'rejected', { context: { buildId: 1 } })]);
  const s = summarizePr(pr(), { myId: ME, threads: [], checks });
  assert.deepEqual(s.flags, ['build-failed']);
  const ok = summarizePr(pr(), { myId: ME, threads: [], checks: summarizePolicies([policy('Build', 'approved')]) });
  assert.deepEqual(ok.flags, ['ready']);
  const running = summarizePr(pr(), { myId: ME, threads: [], checks: summarizePolicies([policy('Build', 'running')]) });
  assert.deepEqual(running.flags, []);
});

test('work items use process categories, falling back to a guess', () => {
  const items = summarizeWorkItems([
    { id: 169672, fields: { 'System.Title': 'Shift bug', 'System.State': 'Active', 'System.WorkItemType': 'Bug', 'System.TeamProject': 'HRM' } },
    { id: 5, fields: { 'System.Title': 'X', 'System.State': 'Dev Complete', 'System.WorkItemType': 'Task', 'System.TeamProject': 'HRM' } },
  ], { orgUrl: ORG, categoryOf: (p, t, s) => (s === 'Dev Complete' ? 'Resolved' : undefined) });
  assert.equal(items[0].category, 'InProgress');
  assert.equal(items[0].url, 'https://dev.azure.com/acme/HRM/_workitems/edit/169672');
  assert.equal(items[1].category, 'Resolved');
  assert.equal(guessCategory('New'), 'Proposed');
  assert.equal(guessCategory('Closed'), 'Completed');
});

test('merged PR with an open ticket needs attention', () => {
  const workItems = [{ id: 1, category: 'InProgress' }];
  const s = summarizePr(pr({ status: 'completed', closedDate: '2026-11-27T00:00:00Z' }), { myId: ME, workItems });
  assert.deepEqual(s.flags, ['ticket-not-moved']);
  assert.equal(needsAttention(s), true);
  const done = summarizePr(pr({ status: 'completed' }), { myId: ME, workItems: [{ id: 1, category: 'Resolved' }] });
  assert.equal(needsAttention(done), false);
});

test('envStatus and summarizeDeployments pick the wanted stages', () => {
  assert.equal(envStatus({ status: 'inProgress', preDeployApprovals: [{ status: 'pending' }] }), 'awaiting-approval');
  assert.deepEqual(parseEnvList(' Dev main, QA main ,'), ['Dev main', 'QA main']);
  const build = { id: 50137, buildNumber: '2026.11.27-04', status: 'completed', result: 'succeeded', definition: { id: 489, name: 'HRM-DB' } };
  const release = {
    id: 9, name: 'Release-9', _links: { web: { href: 'https://rel/9' } },
    environments: [
      { name: 'Dev Main', status: 'succeeded', modifiedOn: '2026-11-27T09:00:00Z' },
      { name: 'QA main', status: 'notStarted' },
    ],
  };
  const d = summarizeDeployments(build, release, ['Dev main', 'QA main', 'UAT'], { orgUrl: ORG, project: 'HRM' });
  assert.deepEqual(d.envs.map((e) => `${e.name}:${e.status}`), ['Dev main:passed', 'QA main:not-started', 'UAT:missing']);
  assert.equal(d.envs[0].url, 'https://rel/9');
  assert.equal(d.build.status, 'passed');
  assert.deepEqual(summarizeDeployments(build, null, ['Dev main']).envs[0].status, 'no-release');
  assert.deepEqual(summarizeDeployments(null, null, ['Dev main']).envs[0].status, 'no-build');
});

test('release-branch PRs show the release’s own stages; denied release is reported', () => {
  const build = { id: 48996, buildNumber: '2026.11.16-08', status: 2, result: 2, definition: { id: 489, name: 'HRM-DB' } };
  const release = { id: 3, environments: [
    { name: 'QA 10.4', rank: 2, status: 'notStarted' },
    { name: 'Dev 10.4', rank: 1, status: 'succeeded' },
  ] };
  const d = summarizeDeployments(build, release, ['Dev main', 'QA main']);
  assert.equal(d.otherStages, true);
  assert.deepEqual(d.envs.map((e) => `${e.name}:${e.status}`), ['Dev 10.4:passed', 'QA 10.4:not-started']);
  assert.equal(d.build.status, 'passed');
  const denied = summarizeDeployments(build, null, ['Dev main'], { releaseDenied: true });
  assert.equal(denied.envs[0].status, 'no-access');
});

test('pickBuild matches a real merge: build queued a moment before closedDate', () => {
  const p = pr({ status: 'completed', closedDate: '2026-11-16T06:32:42.558Z', lastMergeCommit: {} });
  const b = { id: 48994, sourceVersion: '54f8', queueTime: '2026-11-16T06:32:42.463Z', definition: { name: 'HRM-DB' }, retainedByRelease: true };
  assert.equal(pickBuild([b], p).id, 48994);
});

test('pickBuild prefers the exact merge commit, else first CI build after merge, never PR validation', () => {
  const p = pr({ status: 'completed', closedDate: '2026-11-27T08:30:00Z', lastMergeCommit: { commitId: 'abc' } });
  const builds = [
    { id: 1, sourceVersion: 'zzz', queueTime: '2026-11-27T08:00:00Z', definition: { name: 'HRM-DB' } },
    { id: 2, sourceVersion: 'yyy', queueTime: '2026-11-27T08:31:00Z', definition: { name: 'HRM-DB (Build)' } },
    { id: 3, sourceVersion: 'xxx', queueTime: '2026-11-27T08:32:00Z', definition: { name: 'HRM-DB' }, retainedByRelease: true },
    { id: 4, sourceVersion: 'abc', queueTime: '2026-11-27T08:33:00Z', definition: { name: 'HRM-DB' } },
  ];
  assert.equal(pickBuild(builds, p).id, 4);
  assert.equal(pickBuild(builds.slice(0, 3), p).id, 3);
  assert.equal(pickBuild(builds.slice(0, 2), p), null);
});

test('diffSnapshots emits deployment and build-failure events', () => {
  const mk = (envs) => summarizePr(pr({ status: 'completed' }), { myId: ME, deployments: { envs } });
  const ev = diffSnapshots(
    [mk([{ name: 'Dev main', status: 'running' }, { name: 'QA main', status: 'not-started' }])],
    [mk([{ name: 'Dev main', status: 'passed' }, { name: 'QA main', status: 'awaiting-approval' }])],
  );
  assert.deepEqual(ev.map((e) => `${e.type}:${e.env}`), ['deployed:Dev main', 'deploy-approval:QA main']);
  assert.equal(eventMessage(ev[0]).title, 'Deployed to Dev main');

  const a = summarizePr(pr(), { myId: ME, threads: [], checks: summarizePolicies([policy('Build', 'running', { context: { buildDefinitionName: 'B' } })]) });
  const b = summarizePr(pr(), { myId: ME, threads: [], checks: summarizePolicies([policy('Build', 'rejected', { context: { buildDefinitionName: 'B' } })]) });
  assert.deepEqual(diffSnapshots([a], [b]).map((e) => e.type), ['build-failed']);
});

test('runRefresh wires checks, tickets and deployments together', async () => {
  const merged = pr({ pullRequestId: 8, status: 'completed', closedDate: '2026-11-27T08:30:00Z', lastMergeCommit: { commitId: 'abc' } });
  const calls = { releases: 0 };
  const client = {
    orgUrl: ORG,
    me: async () => ({ id: ME, name: 'Me' }),
    pullRequestsByCreator: async (_id, status) => ({ active: [pr()], completed: [merged], abandoned: [] }[status]),
    threads: async () => [],
    policyEvaluations: async () => [policy('Build', 'approved', { context: { buildId: 1 } })],
    prWorkItemRefs: async (p) => (p.pullRequestId === 7 ? [100] : [101]),
    workItems: async (ids) => ids.map((id) => ({ id, fields: { 'System.Title': `T${id}`, 'System.State': id === 100 ? 'Active' : 'New', 'System.WorkItemType': 'Bug', 'System.TeamProject': 'HRM' } })),
    workItemTypeStates: async () => [{ name: 'New', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }],
    buildsOnBranch: async () => [{ id: 50137, sourceVersion: 'abc', queueTime: '2026-11-27T08:32:00Z', status: 'completed', result: 'succeeded', definition: { id: 489, name: 'HRM-DB' } }],
    releaseForBuild: async () => { calls.releases++; return { id: 1, environments: [{ name: 'Dev main', status: 'succeeded' }, { name: 'QA main', status: 'succeeded' }] }; },
  };
  const settings = { closedLookbackDays: 14, environments: 'Dev main, QA main' };
  const now = new Date('2026-11-29T00:00:00Z');
  const r = await runRefresh({ client, settings, now });
  const [active, done] = r.snapshot.prs;
  assert.equal(active.checks[0].status, 'passed');
  assert.equal(active.workItems[0].category, 'InProgress');
  assert.deepEqual(done.deployments.envs.map((e) => e.status), ['passed', 'passed']);
  assert.deepEqual(done.flags, ['ticket-not-moved']);

  // Fully deployed PRs are not re-queried on the next refresh.
  await runRefresh({ client, settings, prev: r.snapshot, seen: r.seen, now });
  assert.equal(calls.releases, 1);
});

test('runRefresh still works when the PAT lacks the optional scopes', async () => {
  const denied = async () => { throw Object.assign(new Error('401'), { status: 401 }); };
  const client = {
    orgUrl: ORG,
    me: async () => ({ id: ME, name: 'Me' }),
    pullRequestsByCreator: async (_id, status) => ({ active: [pr()], completed: [pr({ pullRequestId: 8, status: 'completed', closedDate: '2026-11-28T00:00:00Z' })], abandoned: [] }[status]),
    threads: async () => [],
    policyEvaluations: denied, prWorkItemRefs: denied, buildsOnBranch: denied,
  };
  const r = await runRefresh({ client, settings: { closedLookbackDays: 14, environments: 'Dev main' }, now: new Date('2026-11-29T00:00:00Z') });
  assert.equal(r.snapshot.prs.length, 2);
  assert.equal(r.snapshot.prs[0].checks, null);
  assert.equal(r.snapshot.prs[0].workItems, null);
  assert.equal(r.snapshot.prs[1].deployments.error, 'no-access');
});

test('AdoClient.vsrmUrl handles both URL styles', () => {
  assert.equal(new AdoClient({ orgUrl: 'acme', pat: 'x' }).vsrmUrl, 'https://vsrm.dev.azure.com/acme');
  assert.equal(new AdoClient({ orgUrl: 'https://acme.visualstudio.com', pat: 'x' }).vsrmUrl, 'https://acme.vsrm.visualstudio.com');
});

test('findStage: exact match wins, ambiguous partial matches are ignored', async () => {
  const { findStage } = await import('../src/lib/summarize.js');
  const envs = [{ name: 'Dev' }, { name: 'QA' }, { name: 'Dev 02' }];
  assert.equal(findStage(envs, 'dev').name, 'Dev');
  assert.equal(findStage(envs, 'Dev  02').name, 'Dev 02');
  assert.equal(findStage([{ name: 'Dev 01' }, { name: 'Dev 02' }], 'Dev'), undefined);
  assert.equal(findStage([{ name: 'QA main (HRM)' }], 'QA main').name, 'QA main (HRM)');
});

test('the screenshot case: Dev succeeded, Dev 02 failed → Dev shows deployed', () => {
  const release = { id: 1, environments: [
    { name: 'Dev', status: 'succeeded' }, { name: 'QA', status: 'succeeded' }, { name: 'Dev 02', status: 'rejected' },
  ] };
  const d = summarizeDeployments({ id: 1, status: 2, result: 2 }, release, ['Dev', 'Dev 02']);
  assert.deepEqual(d.envs.map((e) => `${e.name}:${e.status}`), ['Dev:passed', 'Dev 02:failed']);
});

test('releaseForBuild picks the HRM-DB release, not another pipeline that also uses the build', async () => {
  const { pickRelease } = await import('../src/lib/ado.js');
  const art = (id, isPrimary) => ({ type: 'Build', isPrimary, definitionReference: { version: { id: String(id) } } });
  const releases = {
    // newest: HRM-BENEFIT45-MVC Release 0140 includes _HRM-DB 2026.11.16-02 as a secondary artifact
    950: { id: 950, releaseDefinition: { name: 'HRM-BENEFIT45-MVC' }, artifacts: [art(48970, true), art(48981, false)],
      environments: [{ name: 'Dev', status: 'rejected' }] },
    // unrelated newer HRM-DB release for a different build
    940: { id: 940, releaseDefinition: { name: 'HRM-DB' }, artifacts: [art(50137, true)], environments: [] },
    // the one that belongs to this build
    812: { id: 812, releaseDefinition: { name: 'HRM-DB' }, artifacts: [art(48981, true)],
      environments: [{ name: 'Dev', status: 'succeeded' }] },
  };
  const seen = [];
  const json = (body) => ({ status: 200, ok: true, headers: new Map([['content-type', 'application/json']]), json: async () => body });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    seen.push(u);
    const m = u.pathname.match(/releases\/(\d+)$/);
    if (m) return json(releases[m[1]]);
    return json({ value: Object.values(releases) }); // filter ignored: everything comes back
  };
  const c = new AdoClient({ orgUrl: 'acme', pat: 'x', fetchImpl });
  const r = await c.releaseForBuild('p1', 489, 48981, 'HRM-DB');
  assert.equal(r.id, 812);
  assert.equal(seen[0].host, 'vsrm.dev.azure.com');
  assert.equal(seen[0].searchParams.get('artifactTypeId'), 'Build');
  assert.equal(seen[0].searchParams.get('artifactVersionId'), '48981');

  // Only another pipeline contains the build → nothing, rather than the wrong repo.
  assert.equal(pickRelease([releases[950]], 48981, 'HRM-DB'), null);
  // Name match alone is enough when isPrimary is missing.
  const noFlag = { id: 1, releaseDefinition: { name: 'HRM-DB' }, artifacts: [art(48981, undefined)] };
  assert.equal(pickRelease([noFlag], 48981, 'HRM-DB').id, 1);
});

test('showPipeline off: no build/release calls and no Pipeline data', async () => {
  let buildCalls = 0;
  const client = {
    orgUrl: ORG,
    me: async () => ({ id: ME, name: 'Me' }),
    pullRequestsByCreator: async (_id, status) => ({ active: [], completed: [pr({ pullRequestId: 8, status: 'completed', closedDate: '2026-11-28T00:00:00Z' })], abandoned: [] }[status]),
    prWorkItemRefs: async () => [],
    buildsOnBranch: async () => { buildCalls++; return []; },
  };
  const r = await runRefresh({ client, settings: { closedLookbackDays: 14, environments: 'Dev main', showPipeline: false }, now: new Date('2026-11-29T00:00:00Z') });
  assert.equal(buildCalls, 0);
  assert.equal(r.snapshot.prs[0].deployments, null);
  assert.equal(r.snapshot.prs[0].flags.includes('deploy-failed'), false);
});
