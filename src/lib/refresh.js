import { mapLimit } from './ado.js';
import { summarizePr, diffSnapshots, attentionFlags, needsAttention } from './summarize.js';

/**
 * One full refresh. Pure apart from the client's network calls.
 * @returns {{ snapshot, seen, events }}
 */
export async function runRefresh({ client, settings, prev, seen = {}, now = new Date() }) {
  const nowIso = now.toISOString();
  const me = prev?.me?.id && prev.me.orgUrl === client.orgUrl
    ? prev.me
    : { ...(await client.me()), orgUrl: client.orgUrl };

  const cutoff = now.getTime() - settings.closedLookbackDays * 86400000;
  const [active, completed, abandoned] = await Promise.all([
    client.pullRequestsByCreator(me.id, 'active', 100),
    client.pullRequestsByCreator(me.id, 'completed', 50),
    client.pullRequestsByCreator(me.id, 'abandoned', 20),
  ]);
  const recentClosed = [...completed, ...abandoned].filter((pr) => Date.parse(pr.closedDate) >= cutoff);

  const nextSeen = {};
  for (const pr of [...active, ...recentClosed]) {
    // First time we see a PR, treat everything up to now as already read.
    nextSeen[pr.pullRequestId] = seen[pr.pullRequestId] || nowIso;
  }

  const activeSummaries = await mapLimit(active, 6, async (pr) => {
    let threads;
    try { threads = await client.threads(pr); } catch { threads = null; }
    return summarizePr(pr, {
      orgUrl: client.orgUrl, myId: me.id, threads, lastSeen: nextSeen[pr.pullRequestId],
    });
  });
  const closedSummaries = recentClosed.map((pr) => summarizePr(pr, { orgUrl: client.orgUrl, myId: me.id }));

  const activityTime = (s) => Date.parse(s.comments?.lastActivity || s.createdAt);
  activeSummaries.sort((a, b) => activityTime(b) - activityTime(a));
  closedSummaries.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));

  const prs = [...activeSummaries, ...closedSummaries];
  const events = prev?.prs ? diffSnapshots(prev.prs, prs) : [];
  return { snapshot: { fetchedAt: nowIso, me, prs, error: null }, seen: nextSeen, events };
}

/** Clears the "new" markers on one PR (or all, when id is null) without a network call. */
export function markSeenInSnapshot(snapshot, seen, id, now = new Date()) {
  const nowIso = now.toISOString();
  const nextSeen = { ...seen };
  const prs = snapshot.prs.map((s) => {
    if (id !== null && s.id !== id) return s;
    nextSeen[s.id] = nowIso;
    if (!s.comments) return s;
    const comments = {
      ...s.comments,
      newCount: 0,
      recent: s.comments.recent.map((c) => ({ ...c, isNew: false })),
    };
    const updated = { ...s, comments };
    updated.flags = attentionFlags(updated);
    return updated;
  });
  return { snapshot: { ...snapshot, prs }, seen: nextSeen };
}

export function badgeFor(snapshot) {
  if (!snapshot) return { text: '', color: '#888888' };
  if (snapshot.error) return { text: '!', color: '#c62828' };
  const flagged = snapshot.prs.filter(needsAttention);
  const hasNewComments = flagged.some((p) => p.flags.includes('new-comments'));
  return {
    text: flagged.length ? String(flagged.length) : '',
    color: hasNewComments ? '#d84315' : '#1565c0',
  };
}

export function eventMessage(e) {
  const where = `${e.pr.repo} !${e.pr.id}`;
  switch (e.type) {
    case 'merged': return { title: 'PR merged', message: `${e.pr.title}\n${where}` };
    case 'approved': return { title: `${e.who} approved`, message: `${e.pr.title}\n${where}` };
    case 'rejected': return { title: `${e.who} rejected`, message: `${e.pr.title}\n${where}` };
    case 'waiting': return { title: `${e.who} is waiting for you`, message: `${e.pr.title}\n${where}` };
    case 'comments': return { title: `${e.count} new comment${e.count > 1 ? 's' : ''}`, message: `${e.pr.title}\n${where}` };
    default: return { title: 'PR update', message: e.pr.title };
  }
}

export function eventAllowed(e, settings) {
  if (e.type === 'merged') return settings.notifyMerged;
  if (e.type === 'comments') return settings.notifyComments;
  return settings.notifyVotes;
}
