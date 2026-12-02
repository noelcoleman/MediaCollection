# DVD & Blu-ray Collection

A searchable list of my DVDs, Blu-rays and 4K discs, styled as an 80s video shop and hosted on GitHub Pages. I can add, edit and remove discs from any device with a 6-digit PIN.

## Cover art

IMDb has no public API, so cover art comes from Wikipedia. No key or sign-up is needed.

- Adding a disc looks up its cover automatically. Bulk add runs **Find artwork** for the new discs straight afterwards.
- **Find artwork** (shown when unlocked) fills in every disc that has no cover yet. Wikipedia slows down busy visitors, so a big collection can take a few minutes. It saves as it goes.
- If a cover is wrong, tap the disc, choose **Find artwork**, and pick the right one, or paste your own image link. **Remove** gives the disc a plain cover and stops it being looked up again.
- When a match is found, the disc also gets a link to its IMDb page (via Wikidata) and its Wikipedia article. Without one, the disc gets an IMDb search link instead.

## How it works

- The list lives in `collection.json`. Anyone with the link can view and search it.
- Tapping **Edit** asks for the PIN. The PIN decrypts a GitHub access token stored in `auth.json`, and the page uses that token to commit changes to `collection.json` through the GitHub API.
- The token is encrypted in the browser (PBKDF2-SHA256, 600,000 rounds, then AES-256-GCM). The plain token never goes into the repository.
- After a change, GitHub Pages takes a minute or two to publish it to other devices. The device that made the change sees it straight away.

## Setting it up

1. Push this folder to a **public** GitHub repository (GitHub Pages needs a paid plan for private repositories).
2. In the repository, open **Settings → Pages**. Under **Build and deployment**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
3. Wait for the site to come up at `https://<username>.github.io/<repository>/`.
4. Open `https://<username>.github.io/<repository>/setup.html` and follow the steps. You will create a fine-grained token limited to this repository with **Contents: Read and write**, then choose your PIN.
5. Go back to the collection, tap **Edit**, enter the PIN, and start adding discs. **Bulk add** takes a pasted list, one title per line (`Heat (1995)`), or rows copied from a spreadsheet (title, year, format, notes).

## Changing the PIN or replacing the token

Run `setup.html` again with a new token, then delete the old token on GitHub. The old encrypted token stays in the repository's git history, so changing the PIN alone isn't enough. The old token has to be revoked too.

## Security

Everything in the repository is public, including the encrypted token. A 6-digit PIN only has a million possibilities, so someone determined could copy `auth.json` and guess the PIN offline. That is why the token should be fine-grained and limited to this one repository: the worst case is someone changing files here, which can be undone from the git history. The setup page refuses classic tokens, which can reach every repository.

## Editing by hand

`collection.json` can also be edited directly on GitHub. Each item looks like this (only `title` is required):

```json
{
  "id": "…", "title": "Heat", "year": 1995, "format": "Blu-ray", "notes": "Director's Definitive Edition",
  "added": "2026-12-02T10:00:00.000Z",
  "poster": "https://upload.wikimedia.org/wikipedia/en/6/6c/Heatposter.jpg",
  "wiki": "Heat (1995 film)", "imdb": "tt0113277"
}
```

`poster` must be an `https://` image link. `"noArt": true` means "keep the plain cover".

The `"title"` at the top of the file is the name on the neon sign.

`format` is normally `DVD`, `Blu-ray` or `4K UHD`. Other values, such as `VHS`, show up as their own filter.

## Running locally

Browsers block `fetch` on `file://` pages, so serve the folder instead:

```
python -m http.server 8000
```

Then open http://localhost:8000.
