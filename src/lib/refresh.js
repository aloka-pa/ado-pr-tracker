import { mapLimit } from './ado.js';
import {
  summarizePr, diffSnapshots, attentionFlags, needsAttention,
  summarizePolicies, summarizeWorkItems, summarizeDeployments, parseEnvList, deploymentsUnavailable, DEPLOY_LOOKUP_VERSION,
} from './summarize.js';

/** Runs an optional call; any error (missing scope, network) becomes null. */
const attempt = async (fn) => { try { return await fn(); } catch { return null; } };

/**
 * One full refresh. Pure apart from the client's network calls.
 * Optional extras (checks, work items, deployments) degrade to null when the
 * PAT lacks the scope, so the core PR list always loads.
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
  const merged = recentClosed.filter((pr) => pr.status === 'completed');

  const nextSeen = {};
  for (const pr of [...active, ...recentClosed]) {
    // First time we see a PR, treat everything up to now as already read.
    nextSeen[pr.pullRequestId] = seen[pr.pullRequestId] || nowIso;
  }

  const prevById = new Map((prev?.prs || []).map((p) => [p.id, p]));
  const [workItemsByPr, deploymentsByPr, activeExtras] = await Promise.all([
    loadWorkItems(client, [...active, ...merged]),
    // Turned off in Settings: make no build/release calls at all.
    settings.showPipeline === false ? new Map() : loadDeployments(client, merged, settings, prevById),
    mapLimit(active, 6, async (pr) => {
      const [threads, policies] = await Promise.all([
        attempt(() => client.threads(pr)),
        attempt(() => client.policyEvaluations(pr)),
      ]);
      return { threads, policies };
    }),
  ]);

  const activeSummaries = active.map((pr, i) => summarizePr(pr, {
    orgUrl: client.orgUrl,
    myId: me.id,
    threads: activeExtras[i].threads,
    lastSeen: nextSeen[pr.pullRequestId],
    checks: activeExtras[i].policies
      ? summarizePolicies(activeExtras[i].policies, { orgUrl: client.orgUrl, project: pr.repository.project.name })
      : null,
    workItems: workItemsByPr.get(pr.pullRequestId) ?? null,
  }));
  const closedSummaries = recentClosed.map((pr) => summarizePr(pr, {
    orgUrl: client.orgUrl,
    myId: me.id,
    workItems: workItemsByPr.get(pr.pullRequestId) ?? null,
    deployments: deploymentsByPr.get(pr.pullRequestId) ?? null,
  }));

  const activityTime = (s) => Date.parse(s.comments?.lastActivity || s.createdAt);
  activeSummaries.sort((a, b) => activityTime(b) - activityTime(a));
  closedSummaries.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));

  const prs = [...activeSummaries, ...closedSummaries];
  const events = prev?.prs ? diffSnapshots(prev.prs, prs) : [];
  return { snapshot: { fetchedAt: nowIso, me, prs, error: null }, seen: nextSeen, events };
}

/** Map of PR id → summarized linked work items. */
async function loadWorkItems(client, prs) {
  const out = new Map();
  if (!prs.length) return out;
  const refs = await mapLimit(prs, 6, (pr) => attempt(() => client.prWorkItemRefs(pr)));
  const ids = [...new Set(refs.flat().filter(Boolean))];
  const items = ids.length ? await attempt(() => client.workItems(ids)) : [];
  if (items === null) return out;

  // State → category (Proposed / InProgress / Resolved / Completed) per project + type.
  const cats = new Map();
  const types = new Set(items.map((w) => `${w.fields['System.TeamProject']}|${w.fields['System.WorkItemType']}`));
  await mapLimit([...types], 4, async (key) => {
    const [project, type] = key.split('|');
    const states = await attempt(() => client.workItemTypeStates(project, type));
    if (states) cats.set(key, new Map(states.map((s) => [s.name, s.category])));
  });
  const categoryOf = (project, type, state) => cats.get(`${project}|${type}`)?.get(state);
  const byId = new Map(summarizeWorkItems(items, { orgUrl: client.orgUrl, categoryOf }).map((w) => [w.id, w]));

  prs.forEach((pr, i) => {
    if (refs[i] === null) return; // could not read links: leave unknown
    out.set(pr.pullRequestId, refs[i].map((id) => byId.get(id)).filter(Boolean));
  });
  return out;
}

/**
 * Picks the CI build that shipped a merged PR: the build of its merge commit,
 * or (when builds are batched) the first one queued after the merge.
 */
export function pickBuild(builds, pr) {
  const commit = pr.lastMergeCommit?.commitId;
  const isPrValidation = (b) => /\(build\)\s*$/i.test(b.definition?.name || '');
  const usable = builds.filter((b) => !isPrValidation(b));
  const exact = usable.filter((b) => commit && b.sourceVersion === commit);
  const after = usable.filter((b) => Date.parse(b.queueTime) >= Date.parse(pr.closedDate) - 60000);
  const pool = exact.length ? exact : after;
  return pool.find((b) => b.retainedByRelease) || pool[0] || null;
}

/** Map of PR id → deployments summary (build + release stages) for merged PRs. */
async function loadDeployments(client, mergedPrs, settings, prevById) {
  const out = new Map();
  const wanted = parseEnvList(settings.environments);
  if (!mergedPrs.length) return out;

  const todo = [];
  for (const pr of mergedPrs) {
    // Once every stage shown has deployed, stop asking.
    const old = prevById.get(pr.pullRequestId)?.deployments;
    const sameStages = old?.otherStages || old?.envs?.map((e) => e.name).join('|') === wanted.join('|');
    const done = old?.lookup === DEPLOY_LOOKUP_VERSION && old?.envs?.length && sameStages && old.envs.every((e) => e.status === 'passed');
    if (done) out.set(pr.pullRequestId, old);
    else todo.push(pr);
  }

  await mapLimit(todo, 4, async (pr) => {
    const { project, id: repoId } = pr.repository;
    // CI builds start within seconds of the merge; look from just before it.
    const since = new Date(Date.parse(pr.closedDate) - 10 * 60000).toISOString();
    const builds = await attempt(() => client.buildsOnBranch(project.id, repoId, pr.targetRefName, since));
    if (builds === null) { out.set(pr.pullRequestId, deploymentsUnavailable()); return; }
    const build = pickBuild(builds, pr);
    let release = null;
    let releaseDenied = false;
    if (build) {
      try {
        release = await client.releaseForBuild(project.id, build.definition.id, build.id, build.definition.name);
      } catch {
        releaseDenied = true;
      }
    }
    out.set(pr.pullRequestId, summarizeDeployments(build, release, wanted, {
      orgUrl: client.orgUrl, project: project.name, releaseDenied,
    }));
  });
  return out;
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
  const urgent = flagged.some((p) => p.flags.some((f) => ['new-comments', 'build-failed', 'deploy-failed'].includes(f)));
  return {
    text: flagged.length ? String(flagged.length) : '',
    color: urgent ? '#d84315' : '#1565c0',
  };
}

export function eventMessage(e) {
  const where = `${e.pr.repo} !${e.pr.id}`;
  const body = `${e.pr.title}\n${where}`;
  switch (e.type) {
    case 'merged': return { title: 'PR merged', message: body };
    case 'approved': return { title: `${e.who} approved`, message: body };
    case 'rejected': return { title: `${e.who} rejected`, message: body };
    case 'waiting': return { title: `${e.who} is waiting for you`, message: body };
    case 'comments': return { title: `${e.count} new comment${e.count > 1 ? 's' : ''}`, message: body };
    case 'build-failed': return { title: `Build failed: ${e.check}`, message: body };
    case 'deployed': return { title: `Deployed to ${e.env}`, message: body };
    case 'deploy-failed': return { title: `Deploy to ${e.env} failed`, message: body };
    case 'deploy-approval': return { title: `${e.env} is waiting for approval`, message: body };
    default: return { title: 'PR update', message: e.pr.title };
  }
}

export function eventAllowed(e, settings) {
  switch (e.type) {
    case 'merged': return settings.notifyMerged;
    case 'comments': return settings.notifyComments;
    case 'build-failed': return settings.notifyChecks;
    case 'deployed':
    case 'deploy-failed':
    case 'deploy-approval': return settings.notifyDeploys;
    default: return settings.notifyVotes;
  }
}
