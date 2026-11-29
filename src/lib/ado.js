// Thin Azure DevOps REST client (api-version 7.1), authenticated with a PAT.

const API = '7.1';

export function normalizeOrgUrl(input = '') {
  let v = input.trim().replace(/\/+$/, '');
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = `https://dev.azure.com/${v}`; // bare org name
  const u = new URL(v);
  if (u.hostname === 'dev.azure.com') {
    const org = u.pathname.split('/').filter(Boolean)[0];
    return org ? `https://dev.azure.com/${org}` : '';
  }
  return `${u.protocol}//${u.host}`; // legacy https://{org}.visualstudio.com
}

export class AdoError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export class AdoClient {
  constructor({ orgUrl, pat, fetchImpl }) {
    this.orgUrl = normalizeOrgUrl(orgUrl);
    this.auth = 'Basic ' + btoa(':' + pat);
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  async get(path, params = {}, base = this.orgUrl) {
    const url = new URL(`${base}/${path.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries({ 'api-version': API, ...params })) {
      if (v !== undefined && v !== null) url.searchParams.set(k, v);
    }
    const res = await this.fetch(url.toString(), {
      headers: { Authorization: this.auth, Accept: 'application/json' },
      credentials: 'omit',
    });
    const type = res.headers.get('content-type') || '';
    // A bad or expired PAT gets a 203 + HTML sign-in page instead of a 401.
    if (res.status === 401 || res.status === 203 || (res.ok && !type.includes('json'))) {
      throw new AdoError('Azure DevOps rejected the token. Check the PAT is valid and has Code (Read) scope.', 401);
    }
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try { msg = (await res.json()).message || msg; } catch { /* keep status text */ }
      throw new AdoError(msg, res.status);
    }
    return res.json();
  }

  async me() {
    const data = await this.get('_apis/connectionData', { 'api-version': '7.1-preview' });
    const u = data.authenticatedUser;
    if (!u?.id) throw new AdoError('Could not identify the signed-in user.', 0);
    return { id: u.id, name: u.providerDisplayName || u.customDisplayName || '' };
  }

  async projects() {
    const data = await this.get('_apis/projects', { $top: 500 });
    return data.value || [];
  }

  /** PRs created by `creatorId`, org wide. Falls back to querying each project. */
  async pullRequestsByCreator(creatorId, status, top = 100) {
    const params = {
      'searchCriteria.creatorId': creatorId,
      'searchCriteria.status': status,
      $top: top,
    };
    try {
      const data = await this.get('_apis/git/pullrequests', params);
      return data.value || [];
    } catch (e) {
      if (e.status === 401) throw e;
      const projects = await this.projects();
      const lists = await mapLimit(projects, 4, (p) =>
        this.get(`${encodeURIComponent(p.id)}/_apis/git/pullrequests`, params)
          .then((d) => d.value || [])
          .catch(() => []));
      return lists.flat();
    }
  }

  async threads(pr) {
    const data = await this.get(
      `${encodeURIComponent(pr.repository.project.id)}/_apis/git/repositories/` +
      `${encodeURIComponent(pr.repository.id)}/pullRequests/${pr.pullRequestId}/threads`,
    );
    return data.value || [];
  }

  // ---- policies / checks ----

  async policyEvaluations(pr) {
    const projectId = pr.repository.project.id;
    const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${pr.pullRequestId}`;
    const data = await this.get(`${encodeURIComponent(projectId)}/_apis/policy/evaluations`, {
      artifactId, 'api-version': '7.1-preview.1',
    });
    return data.value || [];
  }

  // ---- work items ----

  async prWorkItemRefs(pr) {
    const data = await this.get(
      `${encodeURIComponent(pr.repository.project.id)}/_apis/git/repositories/` +
      `${encodeURIComponent(pr.repository.id)}/pullRequests/${pr.pullRequestId}/workitems`,
    );
    return (data.value || []).map((r) => Number(r.id)).filter(Boolean);
  }

  async workItems(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 200) {
      const data = await this.get('_apis/wit/workitems', {
        ids: ids.slice(i, i + 200).join(','),
        fields: 'System.Id,System.Title,System.State,System.WorkItemType,System.TeamProject',
        errorPolicy: 'omit',
      });
      out.push(...(data.value || []).filter(Boolean));
    }
    return out;
  }

  /** [{ name, category }] for one work item type, e.g. Bug → Active: InProgress. */
  async workItemTypeStates(project, type) {
    const data = await this.get(
      `${encodeURIComponent(project)}/_apis/wit/workitemtypes/${encodeURIComponent(type)}/states`,
    );
    return data.value || [];
  }

  // ---- builds & releases ----

  /** CI builds on a branch since a given time, oldest first. */
  async buildsOnBranch(projectId, repoId, branch, minTime) {
    const data = await this.get(`${encodeURIComponent(projectId)}/_apis/build/builds`, {
      repositoryId: repoId,
      repositoryType: 'TfsGit',
      branchName: branch,
      minTime,
      queryOrder: 'queueTimeAscending',
      $top: 15,
    });
    return data.value || [];
  }

  get vsrmUrl() {
    const u = new URL(this.orgUrl);
    if (u.hostname === 'dev.azure.com') return `https://vsrm.dev.azure.com${u.pathname}`;
    return `${u.protocol}//${u.hostname.replace(/^([^.]+)\./, '$1.vsrm.')}`;
  }

  /**
   * The newest release created from this exact build, with its stages (environments).
   * The artifactVersionId filter only applies together with artifactTypeId=Build, and
   * every candidate is checked against its artifacts so an unrelated (newer) release
   * of the same pipeline can never be shown.
   */
  async releaseForBuild(projectId, definitionId, buildId) {
    const base = `${this.vsrmUrl}/${encodeURIComponent(projectId)}/_apis/release/releases`;
    const list = await this.getAbs(base, {
      artifactTypeId: 'Build',
      sourceId: `${projectId}:${definitionId}`,
      artifactVersionId: buildId,
      $expand: 'artifacts',
      $top: 10,
    });
    const match = (list.value || [])
      .filter((r) => releaseHasBuild(r, buildId))
      .sort((a, b) => b.id - a.id)[0];
    if (!match) return null;
    const full = await this.getAbs(`${base}/${match.id}`);
    return releaseHasBuild(full, buildId) ? full : null;
  }

  getAbs(absUrl, params = {}) {
    const u = new URL(absUrl);
    return this.get(u.pathname, params, `${u.protocol}//${u.host}`);
  }
}

/** True when one of the release's artifacts is exactly this build. */
export function releaseHasBuild(release, buildId) {
  return (release?.artifacts || []).some((a) =>
    a.type === 'Build' && String(a.definitionReference?.version?.id) === String(buildId));
}

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}
