import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRefresh, markSeenInSnapshot, badgeFor } from '../src/lib/refresh.js';
import { AdoClient, normalizeOrgUrl } from '../src/lib/ado.js';

const ME = 'me-1';
const repo = { id: 'r1', name: 'api', project: { id: 'p1', name: 'Core' } };
const pr = (id, over = {}) => ({
  pullRequestId: id, title: `PR ${id}`, status: 'active', createdBy: { id: ME },
  sourceRefName: 'refs/heads/f', targetRefName: 'refs/heads/main', repository: repo,
  creationDate: '2026-11-20T00:00:00Z', reviewers: [], ...over,
});

function fakeClient({ active = [], completed = [], abandoned = [], threads = {} } = {}) {
  return {
    orgUrl: 'https://dev.azure.com/acme',
    me: async () => ({ id: ME, name: 'Me' }),
    pullRequestsByCreator: async (_id, status) => ({ active, completed, abandoned }[status]),
    threads: async (p) => threads[p.pullRequestId] || [],
  };
}

const settings = { closedLookbackDays: 14 };
const now = new Date('2026-11-29T12:00:00Z');

test('runRefresh: first run has no events, baselines seen, drops old closed PRs', async () => {
  const client = fakeClient({
    active: [pr(1)],
    completed: [pr(2, { status: 'completed', closedDate: '2026-11-28T00:00:00Z' }),
      pr(3, { status: 'completed', closedDate: '2026-10-01T00:00:00Z' })],
    threads: { 1: [{ status: 'active', comments: [{ author: { id: 'x' }, content: 'old', publishedDate: '2026-11-21T00:00:00Z' }] }] },
  });
  const r = await runRefresh({ client, settings, prev: null, seen: {}, now });
  assert.deepEqual(r.snapshot.prs.map((p) => p.id), [1, 2]);
  assert.equal(r.events.length, 0);
  assert.equal(r.seen[1], now.toISOString());
  assert.equal(r.snapshot.prs[0].comments.newCount, 0, 'comments before install are not "new"');
});

test('runRefresh: later comment becomes new, then markSeen clears it', async () => {
  const seen = { 1: '2026-11-25T00:00:00Z' };
  const client = fakeClient({
    active: [pr(1)],
    threads: { 1: [{ status: 'active', comments: [{ author: { id: 'x', displayName: 'X' }, content: 'pls fix', publishedDate: '2026-11-28T00:00:00Z' }] }] },
  });
  const prev = (await runRefresh({ client: fakeClient({ active: [pr(1)] }), settings, seen, now })).snapshot;
  const r = await runRefresh({ client, settings, prev, seen, now });
  assert.equal(r.snapshot.prs[0].comments.newCount, 1);
  assert.deepEqual(r.events.map((e) => e.type), ['comments']);
  assert.equal(badgeFor(r.snapshot).text, '1');

  const cleared = markSeenInSnapshot(r.snapshot, r.seen, 1, now);
  assert.equal(cleared.snapshot.prs[0].comments.newCount, 0);
  assert.equal(cleared.snapshot.prs[0].flags.includes('new-comments'), false);
  assert.equal(badgeFor(cleared.snapshot).text, '');
});

test('runRefresh: threads failure keeps the PR with comments = null', async () => {
  const client = { ...fakeClient({ active: [pr(1)] }), threads: async () => { throw new Error('boom'); } };
  const r = await runRefresh({ client, settings, now });
  assert.equal(r.snapshot.prs[0].comments, null);
});

test('normalizeOrgUrl handles names, dev.azure.com paths and visualstudio.com', () => {
  assert.equal(normalizeOrgUrl('acme'), 'https://dev.azure.com/acme');
  assert.equal(normalizeOrgUrl('https://dev.azure.com/acme/Project/_git/x'), 'https://dev.azure.com/acme');
  assert.equal(normalizeOrgUrl('https://acme.visualstudio.com/Proj/'), 'https://acme.visualstudio.com');
});

test('AdoClient: sends PAT as basic auth and treats 203 HTML as bad token', async () => {
  let seenReq;
  const fetchImpl = async (url, init) => {
    seenReq = { url, init };
    return { status: 203, ok: true, statusText: 'Non-Authoritative', headers: new Map([['content-type', 'text/html']]) };
  };
  const c = new AdoClient({ orgUrl: 'acme', pat: 'abc', fetchImpl });
  await assert.rejects(c.me(), (e) => e.status === 401);
  assert.equal(seenReq.init.headers.Authorization, 'Basic ' + btoa(':abc'));
  assert.match(seenReq.url, /^https:\/\/dev\.azure\.com\/acme\/_apis\/connectionData\?api-version=7\.1-preview$/);
});

test('AdoClient: falls back to per-project queries when org-level endpoint fails', async () => {
  const calls = [];
  const json = (body) => ({ status: 200, ok: true, headers: new Map([['content-type', 'application/json']]), json: async () => body });
  const fetchImpl = async (url) => {
    calls.push(new URL(url).pathname);
    if (url.includes('/acme/_apis/git/pullrequests')) return { status: 404, ok: false, statusText: 'NF', headers: new Map(), json: async () => ({}) };
    if (url.includes('/_apis/projects')) return json({ value: [{ id: 'p1' }, { id: 'p2' }] });
    return json({ value: [{ pullRequestId: url.includes('/p1/') ? 1 : 2 }] });
  };
  const c = new AdoClient({ orgUrl: 'acme', pat: 'x', fetchImpl });
  const prs = await c.pullRequestsByCreator(ME, 'active');
  assert.deepEqual(prs.map((p) => p.pullRequestId).sort(), [1, 2]);
});
