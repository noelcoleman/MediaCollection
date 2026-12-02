// Minimal GitHub REST client: read and commit files in one repository.

import { utf8ToB64, b64ToUtf8 } from './crypto.js';

const API = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export class GitHubRepo {
  constructor({ owner, repo, branch, token }) {
    this.owner = owner;
    this.repo = repo;
    this.branch = branch || 'main';
    this.token = token;
  }

  async request(path, options = {}) {
    let res;
    try {
      res = await fetch(`${API}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${path}`, {
        cache: 'no-store',
        ...options,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
    } catch {
      throw new GitHubError(0, 'Could not reach GitHub. Check your connection and try again.');
    }
    if (!res.ok) {
      let message = res.statusText;
      try { message = (await res.json()).message || message; } catch { /* not JSON */ }
      throw new GitHubError(res.status, message);
    }
    return res.status === 204 ? null : res.json();
  }

  contentsPath(path) {
    return '/contents/' + path.split('/').map(encodeURIComponent).join('/');
  }

  // Confirms the token can see the repository; throws GitHubError otherwise.
  checkRepo() {
    return this.request('');
  }

  // Returns { text, sha }, or { text: null, sha: null } if the file does not exist yet.
  async readFile(path) {
    let info;
    try {
      info = await this.request(`${this.contentsPath(path)}?ref=${encodeURIComponent(this.branch)}`);
    } catch (e) {
      if (e.status !== 404) throw e;
      await this.checkRepo(); // a 404 here means the repo itself is missing or not shared with the token
      return { text: null, sha: null };
    }
    if (Array.isArray(info)) throw new GitHubError(422, `${path} is a folder, not a file.`);
    let b64 = info.content || '';
    if (info.encoding === 'none') {
      // Files over 1 MB come back without content; fetch the blob instead.
      b64 = (await this.request(`/git/blobs/${info.sha}`)).content;
    }
    return { text: b64ToUtf8(b64), sha: info.sha };
  }

  async writeFile(path, text, sha, message) {
    const body = { message, content: utf8ToB64(text), branch: this.branch };
    if (sha) body.sha = sha;
    const res = await this.request(this.contentsPath(path), { method: 'PUT', body: JSON.stringify(body) });
    return res.content.sha;
  }

  async readJson(path, fallback) {
    const { text } = await this.readFile(path);
    return text == null ? structuredClone(fallback) : JSON.parse(text);
  }

  // Reads the latest file, applies `mutate`, and commits it. If someone else
  // committed in between (stale sha), it re-reads and tries again.
  async updateJson(path, mutate, message, { fallback = null, attempts = 3 } = {}) {
    for (let attempt = 1; ; attempt++) {
      const { text, sha } = await this.readFile(path);
      const current = text == null ? structuredClone(fallback) : JSON.parse(text);
      const next = mutate(current);
      try {
        await this.writeFile(path, JSON.stringify(next, null, 2) + '\n', sha, message);
        return next;
      } catch (e) {
        const stale = e.status === 409 || (e.status === 422 && /sha/i.test(e.message));
        if (!stale || attempt >= attempts) throw e;
      }
    }
  }
}
