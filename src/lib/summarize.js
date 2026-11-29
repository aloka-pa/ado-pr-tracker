// Pure logic: turns raw Azure DevOps PR / thread / reviewer data into the
// summary objects the UI renders. No chrome.* or fetch here, so it is testable in Node.

export const VOTE = {
  APPROVED: 10,
  APPROVED_WITH_SUGGESTIONS: 5,
  NO_VOTE: 0,
  WAITING_FOR_AUTHOR: -5,
  REJECTED: -10,
};

export function voteLabel(vote) {
  switch (vote) {
    case VOTE.APPROVED: return 'Approved';
    case VOTE.APPROVED_WITH_SUGGESTIONS: return 'Approved with suggestions';
    case VOTE.WAITING_FOR_AUTHOR: return 'Waiting for author';
    case VOTE.REJECTED: return 'Rejected';
    default: return 'No vote';
  }
}

export function voteKind(vote) {
  if (vote >= VOTE.APPROVED_WITH_SUGGESTIONS) return 'approved';
  if (vote === VOTE.REJECTED) return 'rejected';
  if (vote === VOTE.WAITING_FOR_AUTHOR) return 'waiting';
  return 'pending';
}

/** Azure DevOps reports status "completed" for merged PRs. */
export function prState(pr) {
  if (pr.status === 'completed') return 'merged';
  if (pr.status === 'abandoned') return 'abandoned';
  if (pr.isDraft) return 'draft';
  return 'active';
}

export function summarizeReviewers(reviewers = [], creatorId) {
  const list = reviewers
    .filter((r) => r.id !== creatorId)
    .map((r) => ({
      id: r.id,
      name: r.displayName || r.uniqueName || 'Unknown',
      vote: r.vote ?? 0,
      kind: voteKind(r.vote ?? 0),
      isRequired: !!r.isRequired,
      isGroup: !!r.isContainer,
    }));

  const by = (kind) => list.filter((r) => r.kind === kind);
  const pending = by('pending');
  return {
    all: list,
    approved: by('approved'),
    rejected: by('rejected'),
    waiting: by('waiting'),
    pending,
    requiredPending: list.filter((r) => r.isRequired && r.kind !== 'approved'),
  };
}

const OPEN_THREAD = new Set(['active', 'pending']);
const RESOLVED_THREAD = new Set(['fixed', 'closed', 'wontFix', 'byDesign']);

function isHumanComment(c) {
  return c && !c.isDeleted && c.commentType !== 'system';
}

/**
 * @param threads   raw threads from .../pullRequests/{id}/threads
 * @param myId      the signed-in user's id (their own comments never count as "new")
 * @param lastSeen  ISO date the user last looked at this PR; comments after it are "new"
 */
export function summarizeThreads(threads = [], myId, lastSeen) {
  const seenAt = lastSeen ? Date.parse(lastSeen) : 0;
  let open = 0;
  let resolved = 0;
  let newCount = 0;
  let lastActivity = null;
  const recent = [];

  for (const t of threads) {
    if (t.isDeleted) continue;
    const comments = (t.comments || []).filter(isHumanComment);
    if (comments.length === 0) continue;

    if (OPEN_THREAD.has(t.status)) open++;
    else if (RESOLVED_THREAD.has(t.status)) resolved++;

    for (const c of comments) {
      const when = c.lastUpdatedDate || c.publishedDate;
      if (when && (!lastActivity || Date.parse(when) > Date.parse(lastActivity))) lastActivity = when;
      const byOther = c.author?.id !== myId;
      const isNew = byOther && Date.parse(c.publishedDate) > seenAt;
      if (isNew) newCount++;
      if (byOther) {
        recent.push({
          author: c.author?.displayName || 'Someone',
          text: (c.content || '').trim(),
          date: c.publishedDate,
          isNew,
          threadOpen: OPEN_THREAD.has(t.status),
        });
      }
    }
  }

  recent.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return { open, resolved, newCount, lastActivity, recent: recent.slice(0, 3) };
}

/** Builds the URL of the PR's web page from the API object. */
export function prWebUrl(orgUrl, pr) {
  const project = encodeURIComponent(pr.repository?.project?.name ?? '');
  const repo = encodeURIComponent(pr.repository?.name ?? '');
  return `${orgUrl.replace(/\/+$/, '')}/${project}/_git/${repo}/pullrequest/${pr.pullRequestId}`;
}

const shortRef = (ref = '') => ref.replace(/^refs\/heads\//, '');

export function summarizePr(pr, { orgUrl, myId, threads, lastSeen } = {}) {
  const state = prState(pr);
  const reviewers = summarizeReviewers(pr.reviewers, pr.createdBy?.id);
  const comments = threads ? summarizeThreads(threads, myId, lastSeen) : null;
  const summary = {
    id: pr.pullRequestId,
    title: pr.title,
    state,
    project: pr.repository?.project?.name ?? '',
    repo: pr.repository?.name ?? '',
    source: shortRef(pr.sourceRefName),
    target: shortRef(pr.targetRefName),
    createdAt: pr.creationDate,
    closedAt: pr.closedDate || null,
    hasConflicts: pr.mergeStatus === 'conflicts',
    mergeFailed: pr.mergeStatus === 'failure' || pr.mergeStatus === 'rejectedByPolicy',
    autoComplete: !!pr.autoCompleteSetBy,
    url: orgUrl ? prWebUrl(orgUrl, pr) : '',
    reviewers,
    comments,
  };
  summary.flags = attentionFlags(summary);
  return summary;
}

/** Why a PR might need the author's attention, most urgent first. */
export function attentionFlags(s) {
  if (s.state === 'merged' || s.state === 'abandoned') return [];
  const flags = [];
  if (s.reviewers.rejected.length) flags.push('rejected');
  if (s.reviewers.waiting.length) flags.push('waiting-on-you');
  if (s.hasConflicts) flags.push('conflicts');
  if (s.mergeFailed) flags.push('merge-blocked');
  if (s.comments?.newCount) flags.push('new-comments');
  const everyoneApproved =
    s.reviewers.requiredPending.length === 0 &&
    s.reviewers.approved.length > 0 &&
    !s.reviewers.rejected.length &&
    !s.reviewers.waiting.length;
  if (s.state === 'active' && everyoneApproved && !(s.comments?.open) && !s.hasConflicts) {
    flags.push('ready');
  }
  return flags;
}

export function needsAttention(s) {
  return s.flags.some((f) => f !== 'ready');
}

/**
 * Compares two refreshes and returns events worth a notification.
 * prev / next are arrays of PR summaries.
 */
export function diffSnapshots(prev = [], next = []) {
  const before = new Map(prev.map((p) => [p.id, p]));
  const events = [];
  for (const p of next) {
    const old = before.get(p.id);
    if (!old) continue; // first sighting: no notification
    if (old.state !== 'merged' && p.state === 'merged') {
      events.push({ type: 'merged', pr: p });
      continue;
    }
    const oldVotes = new Map(old.reviewers.all.map((r) => [r.id, r.vote]));
    for (const r of p.reviewers.all) {
      const was = oldVotes.get(r.id) ?? 0;
      if (was === r.vote) continue;
      if (r.kind === 'approved' && voteKind(was) !== 'approved') events.push({ type: 'approved', pr: p, who: r.name });
      else if (r.kind === 'rejected') events.push({ type: 'rejected', pr: p, who: r.name });
      else if (r.kind === 'waiting') events.push({ type: 'waiting', pr: p, who: r.name });
    }
    const oldNew = old.comments?.newCount ?? 0;
    const nowNew = p.comments?.newCount ?? 0;
    if (nowNew > oldNew) events.push({ type: 'comments', pr: p, count: nowNew - oldNew });
  }
  return events;
}
