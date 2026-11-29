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

  async get(path, params = {}) {
    const url = new URL(`${this.orgUrl}/${path.replace(/^\//, '')}`);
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
      throw new AdoError('Azure DevOps rejected the token. Check the PAT and that it has Code (Read) scope.', 401);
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
