import { encryptSecret, isValidPin } from './crypto.js';
import { GitHubRepo, GitHubError } from './github.js';

const AUTH_PATH = 'auth.json';
const DATA_PATH = 'collection.json';
const EMPTY_COLLECTION = { title: 'My DVD & Blu-ray Collection', updated: null, items: [] };

const $ = (sel) => document.querySelector(sel);
const form = $('#setup-form');
const field = (name) => form.elements.namedItem(name);

let existingAuth = null;

// On https://USER.github.io/REPO/ the owner and repo can be read from the address.
function guessRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  if (!m) return { owner: '', repo: '' };
  const owner = m[1];
  const first = location.pathname.split('/').filter(Boolean)[0];
  const repo = first && !/\.html?$/i.test(first) ? first : `${owner}.github.io`;
  return { owner, repo };
}

async function loadAuth() {
  try {
    const res = await fetch(`${AUTH_PATH}?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const auth = await res.json();
    return auth && auth.owner && auth.repo && auth.secret ? auth : null;
  } catch {
    return null;
  }
}

function describeError(err) {
  if (err instanceof GitHubError) {
    switch (err.status) {
      case 0: return err.message;
      case 401: return 'GitHub didn’t accept that token. Check you copied all of it and that it hasn’t expired.';
      case 403: return /rate limit/i.test(err.message)
        ? 'GitHub rate limit reached. Try again in a few minutes.'
        : 'That token can’t write to the repository. Give it “Contents: Read and write” permission.';
      case 404: return 'Repository not found. Check the username and repository name, and that the token was given access to this repository.';
      case 409:
      case 422: return `GitHub refused the change: ${err.message}. Check the branch name.`;
      default: return `GitHub error (${err.status}): ${err.message}`;
    }
  }
  return err?.message || String(err);
}

function updateRepoHint() {
  const owner = field('owner').value.trim();
  const repo = field('repo').value.trim();
  $('#repo-hint').textContent = owner && repo ? `${owner}/${repo}` : 'this site’s repository';
}

async function onSubmit(e) {
  e.preventDefault();
  const owner = field('owner').value.trim();
  const repo = field('repo').value.trim();
  const branch = field('branch').value.trim() || 'main';
  const token = field('token').value.trim();
  const pin = field('pin').value.trim();
  const pin2 = field('pin2').value.trim();
  const error = $('#setup-error');
  const success = $('#setup-success');
  success.textContent = '';

  const problem =
    !owner || !repo ? 'Fill in your GitHub username and the repository name.'
    : !token ? 'Paste the access token you created in step 1.'
    : /^gh[pousr]_/.test(token) ? 'That looks like a classic token, which can reach all your repositories. Create a fine-grained token (step 1) limited to this one repository.'
    : !token.startsWith('github_pat_') ? 'That doesn’t look like a fine-grained token. They start with github_pat_.'
    : !isValidPin(pin) ? 'The PIN must be exactly 6 digits.'
    : pin !== pin2 ? 'The two PINs don’t match.'
    : null;
  if (problem) {
    error.textContent = problem;
    return;
  }
  error.textContent = '';

  const button = $('#setup-save');
  const controls = form.querySelectorAll('input, button');
  controls.forEach((n) => { n.disabled = true; });
  button.textContent = 'Connecting…';
  try {
    const gh = new GitHubRepo({ owner, repo, branch, token });

    // Create collection.json if the repository doesn't have one yet.
    const data = await gh.readFile(DATA_PATH);
    if (data.text == null) {
      await gh.writeFile(DATA_PATH, JSON.stringify(EMPTY_COLLECTION, null, 2) + '\n', null, 'Create collection.json');
    }

    button.textContent = 'Encrypting…';
    const auth = {
      owner,
      repo,
      branch,
      path: DATA_PATH,
      created: new Date().toISOString(),
      secret: await encryptSecret(token, pin),
    };

    button.textContent = 'Saving…';
    const current = await gh.readFile(AUTH_PATH);
    await gh.writeFile(AUTH_PATH, JSON.stringify(auth, null, 2) + '\n', current.sha,
      current.sha ? 'Replace editing token and PIN' : 'Set up editing PIN');

    form.reset();
    field('owner').value = owner;
    field('repo').value = repo;
    field('branch').value = branch;
    success.textContent = 'Done. GitHub Pages takes a minute or two to publish the change. Then go back to your collection, tap Edit and enter your PIN.'
      + (existingAuth ? ' Remember to delete your old token on GitHub.' : '');
    existingAuth = auth;
  } catch (err) {
    error.textContent = describeError(err);
  } finally {
    controls.forEach((n) => { n.disabled = false; });
    button.textContent = 'Save and connect';
  }
}

async function init() {
  const guess = guessRepo();
  field('owner').value = guess.owner;
  field('repo').value = guess.repo;
  updateRepoHint();
  form.addEventListener('input', updateRepoHint);
  form.addEventListener('submit', onSubmit);
  for (const name of ['pin', 'pin2']) {
    field(name).addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
  }

  existingAuth = await loadAuth();
  if (existingAuth) {
    field('owner').value = existingAuth.owner;
    field('repo').value = existingAuth.repo;
    field('branch').value = existingAuth.branch || 'main';
    updateRepoHint();
    const since = existingAuth.created
      ? ` on ${new Date(existingAuth.created).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}` : '';
    $('#existing-text').textContent = `Connected to ${existingAuth.owner}/${existingAuth.repo} (${existingAuth.branch || 'main'} branch)${since}.`;
    $('#existing').hidden = false;
  }
}

init();
