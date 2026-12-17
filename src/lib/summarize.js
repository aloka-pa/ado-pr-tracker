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
 * Counts comment threads the way the PR page does: open (active / pending) and resolved.
 * "New" means comments from others, in threads that are still open, that arrived after the
 * user last looked at the PR and after the user's own latest reply in that thread. A resolved
 * thread, or one the user has already answered, has nothing new left to read.
 *
 * @param threads   raw threads from .../pullRequests/{id}/threads
 * @param myId      the signed-in user's id
 * @param lastSeen  ISO date the user last looked at this PR
 */
export function summarizeThreads(threads = [], myId, lastSeen) {
  const seenAt = lastSeen ? Date.parse(lastSeen) : 0;
  let open = 0;
  let resolved = 0;
  let newCount = 0;
  let lastActivity = null;

  for (const t of threads) {
    if (t.isDeleted) continue;
    const comments = (t.comments || []).filter(isHumanComment);
    if (comments.length === 0) continue;

    const isOpen = OPEN_THREAD.has(t.status);
    if (isOpen) open++;
    else if (RESOLVED_THREAD.has(t.status)) resolved++;

    let myLastReply = 0;
    for (const c of comments) {
      const when = c.lastUpdatedDate || c.publishedDate;
      if (when && (!lastActivity || Date.parse(when) > Date.parse(lastActivity))) lastActivity = when;
      if (c.author?.id === myId) myLastReply = Math.max(myLastReply, Date.parse(c.publishedDate) || 0);
    }
    if (!isOpen) continue;
    const readUpTo = Math.max(seenAt, myLastReply);
    newCount += comments.filter((c) => c.author?.id !== myId && Date.parse(c.publishedDate) > readUpTo).length;
  }

  return { open, resolved, newCount, lastActivity };
}

/** Builds the URL of the PR's web page from the API object. */
export function prWebUrl(orgUrl, pr) {
  const project = encodeURIComponent(pr.repository?.project?.name ?? '');
  const repo = encodeURIComponent(pr.repository?.name ?? '');
  return `${orgUrl.replace(/\/+$/, '')}/${project}/_git/${repo}/pullrequest/${pr.pullRequestId}`;
}

const shortRef = (ref = '') => ref.replace(/^refs\/heads\//, '');

/**
 * @param opts.checks       output of summarizePolicies (active PRs)
 * @param opts.workItems    output of summarizeWorkItems
 * @param opts.deployments  output of summarizeDeployments (merged PRs)
 */
export function summarizePr(pr, { orgUrl, myId, threads, lastSeen, checks = null, workItems = null, deployments = null } = {}) {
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
    mergeCommit: pr.lastMergeCommit?.commitId || null,
    reviewers,
    comments,
    checks,
    workItems,
    deployments,
  };
  summary.flags = attentionFlags(summary);
  return summary;
}

/** Why a PR might need the author's attention, most urgent first. */
export function attentionFlags(s) {
  if (s.state === 'merged' || s.state === 'abandoned') return closedFlags(s);
  const flags = [];
  if (s.reviewers.rejected.length) flags.push('rejected');
  if (s.reviewers.waiting.length) flags.push('waiting-on-you');
  if (s.hasConflicts) flags.push('conflicts');
  if (s.mergeFailed) flags.push('merge-blocked');
  const blocking = (s.checks || []).filter((c) => c.blocking);
  const buildFailed = blocking.some((c) => c.kind === 'build' && c.status === 'failed');
  if (buildFailed) flags.push('build-failed');
  if (blocking.some((c) => c.kind === 'build' && c.status === 'expired')) flags.push('build-expired');
  if (blocking.some((c) => c.kind !== 'build' && c.kind !== 'reviewers' && c.status === 'failed')) {
    flags.push('policy-blocked');
  }
  if (s.comments?.newCount) flags.push('new-comments');
  const everyoneApproved =
    s.reviewers.requiredPending.length === 0 &&
    s.reviewers.approved.length > 0 &&
    !s.reviewers.rejected.length &&
    !s.reviewers.waiting.length;
  const checksOk = !blocking.some((c) => c.kind !== 'reviewers' && c.status !== 'passed');
  if (s.state === 'active' && everyoneApproved && checksOk && !(s.comments?.open) && !s.hasConflicts) {
    flags.push('ready');
  }
  return flags;
}

function closedFlags(s) {
  if (s.state !== 'merged') return [];
  const flags = [];
  if (s.deployments?.envs?.some((e) => e.status === 'failed')) flags.push('deploy-failed');
  if (s.workItems?.some((w) => w.category === 'Proposed' || w.category === 'InProgress')) {
    flags.push('ticket-not-moved');
  }
  return flags;
}

// ---- Branch policies (build validation, required reviewers, work item linking...) ----

const POLICY_KIND = {
  Build: 'build',
  'Minimum number of reviewers': 'reviewers',
  'Required reviewers': 'reviewers',
  'Work item linking': 'workitems',
  'Comment requirements': 'comments',
  Status: 'status',
  'Merge strategy': 'merge',
};
const POLICY_NAME = {
  reviewers: 'Reviewers',
  workitems: 'Linked work item',
  comments: 'Comments resolved',
  merge: 'Merge strategy',
};

export function policyStatus(ev) {
  if (ev.context?.isExpired) return 'expired';
  switch (ev.status) {
    case 'approved': return 'passed';
    case 'rejected':
    case 'broken': return 'failed';
    case 'running': return 'running';
    case 'queued': return 'queued';
    default: return 'n/a';
  }
}

/** @param evaluations raw items from _apis/policy/evaluations */
export function summarizePolicies(evaluations = [], { orgUrl = '', project = '' } = {}) {
  const checks = [];
  for (const ev of evaluations) {
    const cfg = ev.configuration || {};
    if (cfg.isEnabled === false || cfg.isDeleted) continue;
    const status = policyStatus(ev);
    if (status === 'n/a') continue;
    const typeName = cfg.type?.displayName || 'Policy';
    const kind = POLICY_KIND[typeName] || 'other';
    const name = kind === 'build'
      ? (cfg.settings?.displayName || ev.context?.buildDefinitionName || 'Build')
      : (POLICY_NAME[kind] || cfg.settings?.displayName || typeName);
    const buildId = ev.context?.buildId;
    checks.push({
      name,
      kind,
      status,
      blocking: cfg.isBlocking !== false,
      url: kind === 'build' && buildId && orgUrl
        ? `${orgUrl.replace(/\/+$/, '')}/${encodeURIComponent(project)}/_build/results?buildId=${buildId}`
        : '',
    });
  }
  const order = { failed: 0, expired: 1, running: 2, queued: 3, passed: 4 };
  const rank = (c) => order[c.status] ?? 9;

  // The same policy can be configured more than once for a branch (e.g. project-wide and on the
  // repo itself); Azure DevOps then returns one evaluation per configuration. Show each check
  // once, keeping the worst status and treating it as blocking if any copy blocks.
  const merged = new Map();
  for (const c of checks) {
    const key = `${c.kind}|${c.name}`;
    const prev = merged.get(key);
    if (!prev) { merged.set(key, c); continue; }
    const worse = rank(c) < rank(prev) ? c : prev;
    merged.set(key, { ...worse, blocking: prev.blocking || c.blocking, url: worse.url || prev.url || c.url });
  }

  return [...merged.values()].sort((a, b) => rank(a) - rank(b) || Number(b.blocking) - Number(a.blocking));
}

// ---- Linked work items ----

/**
 * @param items        raw work items from _apis/wit/workitems (with fields)
 * @param categoryOf   (project, type, state) => 'Proposed' | 'InProgress' | 'Resolved' | 'Completed' | 'Removed' | undefined
 */
export function summarizeWorkItems(items = [], { orgUrl = '', categoryOf = () => undefined } = {}) {
  return items.map((w) => {
    const f = w.fields || {};
    const project = f['System.TeamProject'] || '';
    const type = f['System.WorkItemType'] || 'Work item';
    const state = f['System.State'] || '';
    return {
      id: w.id,
      title: f['System.Title'] || '',
      type,
      state,
      category: categoryOf(project, type, state) || guessCategory(state),
      url: orgUrl ? `${orgUrl.replace(/\/+$/, '')}/${encodeURIComponent(project)}/_workitems/edit/${w.id}` : '',
    };
  });
}

/** Fallback when the process's state categories could not be read. */
export function guessCategory(state = '') {
  const s = state.toLowerCase();
  if (['new', 'to do', 'proposed', 'open', 'approved'].includes(s)) return 'Proposed';
  if (['done', 'closed', 'completed'].includes(s)) return 'Completed';
  if (['resolved', 'ready for qa', 'qa', 'testing', 'in qa', 'ready for testing'].includes(s)) return 'Resolved';
  if (s === 'removed') return 'Removed';
  return 'InProgress';
}

// ---- Deployments (classic release stages such as "Dev main" / "QA main") ----

export function envStatus(env) {
  if (!env) return 'not-started';
  const pendingApproval = (env.preDeployApprovals || []).some((a) => a.status === 'pending');
  if (pendingApproval) return 'awaiting-approval';
  switch (env.status) {
    case 'succeeded': return 'passed';
    case 'partiallySucceeded': return 'partial';
    case 'inProgress': return 'running';
    case 'queued':
    case 'scheduled': return 'queued';
    case 'rejected': return 'failed';
    case 'canceled': return 'canceled';
    default: return 'not-started';
  }
}

/** Bumped when the way releases are found changes, so cached results are re-checked. */
export const DEPLOY_LOOKUP_VERSION = 3;

export function parseEnvList(text = '') {
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * @param build    the CI build that contains the merge (or null)
 * @param release  the release created from that build, with environments (or null)
 * @param wanted   stage names to show, e.g. ["Dev main", "QA main"]
 */
export function summarizeDeployments(build, release, wanted = [], { orgUrl = '', project = '', releaseDenied = false } = {}) {
  const base = orgUrl.replace(/\/+$/, '');
  const out = {
    build: build ? {
      id: build.id,
      number: build.buildNumber,
      definition: build.definition?.name || '',
      status: build.status === 'completed' || build.status === 2
        ? (build.result === 'succeeded' || build.result === 2 ? 'passed' : 'failed')
        : 'running',
      url: `${base}/${encodeURIComponent(project)}/_build/results?buildId=${build.id}`,
    } : null,
    release: release ? { id: release.id, name: release.name, url: release._links?.web?.href || '' } : null,
    envs: [],
    lookup: DEPLOY_LOOKUP_VERSION,
  };
  const envs = release?.environments || [];
  const url = out.release?.url || out.build?.url || '';
  const whenOf = (env) => env?.deploySteps?.at?.(-1)?.lastModifiedOn || env?.modifiedOn || null;
  const findEnv = (name) => findStage(envs, name);

  // PRs into release branches deploy through differently named stages: when none of the
  // wanted stages exist in this release, show the stages it actually has.
  if (release && envs.length && !wanted.some(findEnv)) {
    out.otherStages = true;
    out.envs = [...envs]
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
      .map((env) => ({ name: env.name, status: envStatus(env), when: whenOf(env), url }));
    return out;
  }

  const missingStatus = releaseDenied ? 'no-access' : build ? 'no-release' : 'no-build';
  for (const name of wanted) {
    const env = findEnv(name);
    out.envs.push({
      name,
      status: release ? (env ? envStatus(env) : 'missing') : missingStatus,
      when: whenOf(env),
      url,
    });
  }
  return out;
}

const norm = (s = '') => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Finds a release stage by name: an exact (case/space-insensitive) match wins.
 * A partial match is used only when it is unambiguous, so "Dev" never picks "Dev 02".
 */
export function findStage(envs, name) {
  const want = norm(name);
  const exact = envs.find((e) => norm(e.name) === want);
  if (exact) return exact;
  const partial = envs.filter((e) => norm(e.name).includes(want));
  return partial.length === 1 ? partial[0] : undefined;
}

/** Placeholder when builds could not be read at all (PAT without Build: Read). */
export function deploymentsUnavailable() {
  return { build: null, release: null, envs: [], error: 'no-access' };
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
    if (p.state === 'merged') {
      const oldEnvs = new Map((old.deployments?.envs || []).map((e) => [e.name, e.status]));
      for (const e of p.deployments?.envs || []) {
        const was = oldEnvs.get(e.name);
        if (was === e.status) continue;
        if (e.status === 'passed') events.push({ type: 'deployed', pr: p, env: e.name });
        else if (e.status === 'failed') events.push({ type: 'deploy-failed', pr: p, env: e.name });
        else if (e.status === 'awaiting-approval') events.push({ type: 'deploy-approval', pr: p, env: e.name });
      }
      continue;
    }
    const oldChecks = new Map((old.checks || []).map((c) => [c.name, c.status]));
    for (const c of p.checks || []) {
      if (c.kind === 'build' && c.status === 'failed' && oldChecks.get(c.name) !== 'failed') {
        events.push({ type: 'build-failed', pr: p, check: c.name });
      }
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
