import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  prState, summarizeReviewers, summarizeThreads, summarizePr, diffSnapshots, prWebUrl, needsAttention,
} from '../src/lib/summarize.js';

const ME = 'me-1';
const basePr = (over = {}) => ({
  pullRequestId: 42,
  title: 'Add thing',
  status: 'active',
  isDraft: false,
  createdBy: { id: ME },
  sourceRefName: 'refs/heads/feature/x',
  targetRefName: 'refs/heads/main',
  mergeStatus: 'succeeded',
  creationDate: '2026-11-20T10:00:00Z',
  repository: { name: 'api', project: { name: 'Core Platform' } },
  reviewers: [],
  ...over,
});

test('prState maps completed to merged, draft and abandoned', () => {
  assert.equal(prState({ status: 'completed' }), 'merged');
  assert.equal(prState({ status: 'abandoned' }), 'abandoned');
  assert.equal(prState({ status: 'active', isDraft: true }), 'draft');
  assert.equal(prState({ status: 'active' }), 'active');
});

test('summarizeReviewers groups votes, drops the author, finds required pending', () => {
  const r = summarizeReviewers([
    { id: ME, displayName: 'Me', vote: 10 },
    { id: 'a', displayName: 'Alice', vote: 10 },
    { id: 'b', displayName: 'Bob', vote: 5 },
    { id: 'c', displayName: 'Carol', vote: 0, isRequired: true },
    { id: 'd', displayName: 'Dave', vote: -10 },
    { id: 'e', displayName: 'Eve', vote: -5 },
    { id: 'g', displayName: '[Core]\\Leads', vote: 0, isContainer: true },
  ], ME);
  assert.deepEqual(r.approved.map((x) => x.name), ['Alice', 'Bob']);
  assert.deepEqual(r.pending.map((x) => x.name), ['Carol', '[Core]\\Leads']);
  assert.deepEqual(r.requiredPending.map((x) => x.name), ['Carol']);
  assert.deepEqual(r.rejected.map((x) => x.name), ['Dave']);
  assert.deepEqual(r.waiting.map((x) => x.name), ['Eve']);
  assert.equal(r.all.find((x) => x.name === '[Core]\\Leads').isGroup, true);
});

test('summarizeThreads ignores system and deleted threads, counts open and resolved', () => {
  const threads = [
    { status: 'active', comments: [
      { author: { id: 'a', displayName: 'Alice' }, content: 'Rename this', publishedDate: '2026-11-24T00:00:00Z' },
    ] },
    { status: 'fixed', comments: [
      { author: { id: 'b', displayName: 'Bob' }, content: 'nit', publishedDate: '2026-11-25T00:00:00Z' },
    ] },
    { comments: [{ commentType: 'system', author: { id: 'x' }, content: 'Policy update', publishedDate: '2026-11-26T00:00:00Z' }] },
    { status: 'active', isDeleted: true, comments: [{ author: { id: 'a' }, content: 'gone', publishedDate: '2026-11-26T00:00:00Z' }] },
  ];
  const s = summarizeThreads(threads, ME, '2026-11-23T00:00:00Z');
  assert.equal(s.open, 1);
  assert.equal(s.resolved, 1);
  assert.equal(s.newCount, 1, 'only the open thread counts as new');
  assert.equal(s.lastActivity, '2026-11-25T00:00:00Z');
  assert.equal('recent' in s, false);
});

test('summarizeThreads: resolved or answered threads have nothing new (never-opened PR)', () => {
  // Reviewer posted 4 comments, the author replied to each and resolved them, all in Azure DevOps.
  const answered = (n) => ({ status: 'fixed', comments: [
    { author: { id: 'rev' }, content: `MUST ${n}`, publishedDate: '2026-12-04T11:07:00Z' },
    { author: { id: ME }, content: 'Answered', publishedDate: '2026-12-04T11:26:00Z' },
  ] });
  const resolvedOnly = summarizeThreads([1, 2, 3, 4].map(answered), ME, null);
  assert.deepEqual([resolvedOnly.open, resolvedOnly.resolved, resolvedOnly.newCount], [0, 4, 0]);

  // An open thread the author has already replied to is not new either; a fresh one is.
  const repliedOpen = { status: 'active', comments: [
    { author: { id: 'rev' }, content: 'Why?', publishedDate: '2026-12-07T04:15:00Z' },
    { author: { id: ME }, content: 'Because', publishedDate: '2026-12-07T04:20:00Z' },
  ] };
  const fresh = { status: 'active', comments: [{ author: { id: 'rev' }, content: 'Again', publishedDate: '2026-12-07T06:28:00Z' }] };
  const s = summarizeThreads([...[1, 2].map(answered), repliedOpen, fresh], ME, null);
  assert.deepEqual([s.open, s.resolved, s.newCount], [2, 2, 1]);
});

test('prWebUrl encodes project and repo', () => {
  assert.equal(
    prWebUrl('https://dev.azure.com/acme/', basePr()),
    'https://dev.azure.com/acme/Core%20Platform/_git/api/pullrequest/42',
  );
});

test('summarizePr flags ready when all approved and no open threads', () => {
  const s = summarizePr(basePr({ reviewers: [{ id: 'a', displayName: 'Alice', vote: 10, isRequired: true }] }),
    { orgUrl: 'https://dev.azure.com/acme', myId: ME, threads: [] });
  assert.deepEqual(s.flags, ['ready']);
  assert.equal(needsAttention(s), false);
  assert.equal(s.source, 'feature/x');
});

test('summarizePr flags conflicts, rejection and new comments', () => {
  const s = summarizePr(basePr({
    mergeStatus: 'conflicts',
    reviewers: [{ id: 'd', displayName: 'Dave', vote: -10 }],
  }), {
    myId: ME,
    lastSeen: '2026-01-01T00:00:00Z',
    threads: [{ status: 'active', comments: [{ author: { id: 'd' }, content: 'no', publishedDate: '2026-11-21T00:00:00Z' }] }],
  });
  assert.deepEqual(s.flags, ['rejected', 'conflicts', 'new-comments']);
  assert.equal(needsAttention(s), true);
});

test('merged PRs never need attention', () => {
  const s = summarizePr(basePr({ status: 'completed', mergeStatus: 'conflicts' }), { myId: ME });
  assert.deepEqual(s.flags, []);
});

test('diffSnapshots reports merges, vote changes and new comments; skips first sighting', () => {
  const opts = { myId: ME, lastSeen: '2026-11-01T00:00:00Z' };
  const prev = [
    summarizePr(basePr({ pullRequestId: 1, reviewers: [{ id: 'a', displayName: 'Alice', vote: 0 }] }), { ...opts, threads: [] }),
    summarizePr(basePr({ pullRequestId: 2 }), opts),
  ];
  const next = [
    summarizePr(basePr({ pullRequestId: 1, reviewers: [{ id: 'a', displayName: 'Alice', vote: 10 }] }), {
      ...opts,
      threads: [{ status: 'active', comments: [{ author: { id: 'a' }, content: 'lgtm', publishedDate: '2026-11-21T00:00:00Z' }] }],
    }),
    summarizePr(basePr({ pullRequestId: 2, status: 'completed' }), opts),
    summarizePr(basePr({ pullRequestId: 3 }), opts),
  ];
  const ev = diffSnapshots(prev, next).map((e) => `${e.type}:${e.pr.id}${e.who ? ':' + e.who : ''}`);
  assert.deepEqual(ev, ['approved:1:Alice', 'comments:1', 'merged:2']);
});
