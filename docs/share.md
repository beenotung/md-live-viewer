# Sharing files with md-share

`md-share` is the file-host binary that ships with this package: a key-gated host for documents you hand out as links. It serves the same client renderer as `md-view`, but in `files` mode:

- loose files are addressed by slug, shared directories by directory slug;
- there is no folder browser;
- every read needs a key.

Uploads are admin-only; each loose file gets its own view key and edit key, while a directory groups related files under one key pair. It needs Node.js 22.13 or newer (or 23.4+), because it uses the built-in `node:sqlite` store.

## Start it

From a checkout, build the bundled `dist/` once and run the launcher:

```bash
npm run build
node bin/md-share.js --port 8138 --data-dir ~/md-share --brand "My files"
```

With the published package, run the binary without installing it:

```bash
npx --package md-live-viewer md-share
```

The first run creates the data directory and prints the master key:

```
md-share v1.9.0
  url:     http://localhost:8138/
  data:    /home/user/md-share
server ready.
master key: m_x1Y2...
  (generated /home/user/md-share/master-key, mode 0600)
```

`--data-dir` defaults to `<cwd>/data`, and `~` is expanded. Later runs print nothing about the key; it is always the contents of `<data>/master-key`. Open the printed URL, paste the key into the box, and you land on `/admin`.

`md-share --help` lists every option. Long options accept both `--port 8200` and `--port=8200`; if the default port is busy the server falls back to a free one, while an explicitly requested port that is busy is an error.

## Share a file

On `/admin`, drop a file on the page (or choose one), set a title or slug if you want, and upload it. The file page then offers a view link and an edit link.

On `/admin`, uploads are loose files (one share each). Drop or choose several files at once and each becomes its own file:

- the title/slug panel is skipped, every slug is inferred (so a collision gets `-2`, `-3`), and every file gets fresh keys;
- files upload one after another, and the results list each link;
- a file that fails (`413` too large, a network drop) is reported under its own name and the rest still upload.

To upload files as members of a directory instead, open that directory's admin page (see "Directories").

Dropping or choosing a `.zip` (by name or zip MIME type) on `/admin` or a directory's admin page does not upload it blindly:

- the drop zone reads `Drop files, a folder or a .zip`; on a directory's admin page a muted line underneath says `Adds to "<title>"`;
- the chooser shows the archive name, entry count and size, with **Share as a zip** (today's upload path, landing on the `archive` viewer) and **Unpack into a new folder** on `/admin`, where an editable folder-name field is prefilled from the zip filename;
- on a directory's admin page the chooser names the destination (`Adds to "<title>" (<slug>)`) and offers **Add N files to "<title>"** instead (posting to the import endpoint, refreshing the list, and reporting the files and any skipped junk);
- when a drop or pick contains several zips, each zip gets its own chooser in turn.

Dropping a folder (or using **choose a folder**, the `webkitdirectory` input) creates a directory named after the folder on `/admin` — or imports into the open directory on a directory admin page — and uploads each file as a member with the path relative to the folder as `X-Filename`.

Folders run before any files in the same drop, and the report says so.

The result line says where the files went and links there: `Created "<name>" (N files) · View` on `/admin` or `Added N files to "<title>" · View` on a directory admin page, for both zip and folder imports.

An empty folder creates nothing; per-file failures and unreadable subfolders are reported. `__MACOSX` and `.DS_Store` are skipped and listed.

The admin header brand links back to `/admin`, and on a directory admin page the header shows ` / <title> (<slug>)` beside it while the body heading keeps the same title and slug.

For a loose file:

- the **view key** is the read-only link: whoever has it can read that file and its versions, nothing else;
- the **edit key** can also upload a new version, retitle, delete the file, delete and restore versions, and rotate either key.

A directory's view key reads the directory and all its member files; its edit key manages the members and rotates the directory keys.

Send the view link to readers. The edit link is a management credential — anyone holding it can replace or delete what you shared — so keep it for a collaborator and never paste it into a chat room or a public channel.

### Titles and slugs

Title precedence for a markdown upload:

- the title you type in the form;
- front matter `title:`;
- the first `# H1` outside a code fence;
- the filename without its extension;
- then the filename itself.

Non-markdown uploads skip the middle two, and inline markdown in a derived title is stripped so a heading reads as plain text in the page title.

The slug is inferred from the filename:

- the extension is dropped, the name is lower-cased, runs of other characters are replaced with `-`, leading and trailing dashes are trimmed, and the result is capped at 64 characters;
- a taken slug gets `-2`, `-3` and so on up to `-50`, then a random suffix.

The form pre-fills that inferred slug, so leaving it alone lets the server disambiguate; a slug you type yourself is used as given and collides with `409`.

Slugs are 1-64 URL-safe characters (`A-Z`, `a-z`, `0-9`, `_`, `-`), and a file's slug is fixed once it exists — retitling does not change the URL.

A loose file is addressed by its slug and has no siblings, so relative links and images inside a loose markdown upload cannot resolve. A directory member resolves relative references within its directory instead — see "Directories" below.

## Directories

A **directory** is a shared set of related files — typically a markdown document plus its sibling assets — with **one view key and one edit key for the whole set**. Loose files keep the `/f/<slug>` and `/raw/<slug>` URLs unchanged.

| URL | What it does |
| --- | --- |
| `/f/<slug>` | A loose file's page, unchanged. |
| `/raw/<slug>` | A loose file's bytes, unchanged. Add `?entry=<path>` to download one entry from a zip. |
| `/d/<dir>` | The directory page: lists its files. Needs the directory key. |
| `/d/<dir>/<slug>` | A member file's page. |
| `/d/<dir>/raw/<path>` | A member's bytes, for downloads, embeds and relative images such as `./img.png`. Add `?entry=<path>` to download one entry from a member zip. |
| `/d/<dir>/archive` | A zip of every live member named by its filename, so `./img.png` still resolves after unzip; deleted files and deleted versions are excluded. Needs the directory cookie, `Authorization: Bearer`, admin session or `?key=` (view or edit); answers `application/zip` as `attachment; filename="<dir-slug>.zip"` with `Cache-Control: no-store`. A directory with no files returns a valid empty zip. |

The directory page has a **List / Grid** toggle, with List as the default. Grid shows cards with previews:

- images as `<img>` thumbnails from `/d/<dir>/raw/<filename>`;
- videos as a `<video preload="metadata" muted playsinline>` first frame with a play badge;
- markdown, text, PDF, audio and archives as a type badge (`MD`, `TXT`, `PDF`, `AUDIO`, `ZIP`, else `FILE`).

A card shows the filename when the title is absent or equals the filename stem, otherwise the title with the filename in the meta line, then size and `v<version>` (`size · v<version>`). The choice is remembered per browser in `localStorage` under `md-live-viewer:dir-view` (`list` or `grid`). When the directory has files, a **Download .zip** link on the page downloads them from `/d/<dir>/archive`.

Redeeming a directory key at `/d/<dir>?key=<key>` (or at a member page, `/d/<dir>/<slug>?key=<key>`) sets a cookie named `v_<directoryId>` whose signed payload is `{ role, directory_id, key, exp }`. Like the per-file cookie, it records the key it was redeemed with, so rotating the directory view or edit key revokes every session minted from the old key immediately.

`POST /api/view-key` also accepts a directory key from the in-page key prompt and answers `{ ok: true, directory, directory_id, url }`. Authorisation for `/d/<dir>...` is:

- that cookie;
- an admin session;
- `Authorization: Bearer` with the directory view/edit key.

A member file has no key of its own: its credentials are the directory's. `GET /api/admin/files/:id/keys` for a member therefore answers with the owning directory's `view_key` and `edit_key` (plus `directory_id`, `directory_slug` and `url`), and the file page's key dialog shows those directory keys.

Rotating from that dialog targets the directory endpoint; calling `POST /api/admin/files/:id/rotate-view` or `rotate-edit` on a member directly answers `400` telling you to rotate the directory key instead. `POST /api/forget-key` accepts `{"directory":"<dir-slug>"}` to clear the directory cookie too.

Inside `/d/<dir>/<slug>`, relative references resolve **within the directory** against the member's own folder:

- from a root member `./other.md` becomes `/d/<dir>/other` and `./img.png` becomes `/d/<dir>/raw/img.png`;
- from a nested member such as `notes/index.md`, `./other.md` becomes `/d/<dir>/notes-other` and `./assets/logo.svg` becomes `/d/<dir>/raw/notes/assets/logo.svg`.

Anything that escapes the directory — a `../` that climbs above its root, an absolute path, or a URL scheme — is rejected and left inert. Loose files keep today's behaviour: relative references do not resolve there.

### Creating a directory and uploading into it

From `/admin`, the **Create directory** form turns a name into a slug (override the slug if you want) and creates the directory. The drop area on `/admin` always uploads loose files (one share each); there is no directory picker on that page.

To upload files as members of a directory, open that directory's admin page (`/admin/directories/<id>`), where the upload target is pinned to that directory and a note names it. That page lists the directory's files and shows its directory link and edit link.

Each of the Directories and Files lists on `/admin` (and the member list on a directory page) has:

- its own filter, count line and Previous/Next pager;
- a matching per-page selector bound to one shared preference (10, 20, 50, 100 or 200 rows; saved in the browser and defaulting to 10);
- an editable page number in the pager — type a page and press Enter (or leave the field) to jump; out-of-range values clamp and invalid input reverts without refetching.

Creating a directory refreshes the current directory page and count without clearing the filter.

The admin API keeps the same raw-body upload conventions and adds one header:

**Create a directory.** `POST /api/admin/directories` takes JSON, not a raw body:

- `title` is required;
- `slug` is optional (derived from the title and given `-2`, `-3` if taken, or used as given and `409` on a collision);
- `view_key`/`edit_key` are optional.

```bash
curl -s -b jar -H 'Content-Type: application/json' --data '{"title":"Team handbook"}' http://localhost:8138/api/admin/directories
```

```
{"id":1,"slug":"team-handbook","title":"Team handbook","owner_id":null,"url":"/d/team-handbook","share_url":"/d/team-handbook?key=v_…","view_key":"v_…","edit_key":"e_…"}
```

**Upload files into it.** Add `X-Directory: <dir-slug>` to `POST /api/admin/files`. The body, `X-Filename`, `X-Title` and `X-Slug` work as before, except:

- slugs are unique per directory (the same slug can repeat in another directory or on a loose file);
- per-file key headers are rejected with `400` because members share the directory's keys.

```bash
curl -s -b jar -H 'X-Directory: team-handbook' -H 'X-Filename: guide.md' -H 'Content-Type: text/markdown' --data-binary @guide.md http://localhost:8138/api/admin/files
```

The response carries `url` (`/d/team-handbook/guide`), `share_url` with the directory's view key, `directory_id`, `directory_slug`, and the directory's `view_key` and `edit_key`.

**Import a zip archive.** `POST /api/admin/directories/import` takes the raw zip bytes (`Content-Type: application/zip`) as a streamed upload and one target header:

- `X-Directory: <dir-slug>` adds the archive's files as members of an existing directory (admin session or that directory's edit key);
- `X-Name: <new name>` creates a new directory for an admin session and answers `409` when the inferred slug is already taken.

A member's `filename` keeps the archive's relative path (for example `notes/assets/img.png`) so a markdown document's `./assets/img.png` keeps resolving, while its `slug` stays one flat URL-safe segment unique in the directory (for example `notes-assets-img`).

Compression support:

- Store (0) and deflate (8) entries are supported;
- ZIP64, encrypted entries and multi-disk archives are rejected with `400`.

All entries are extracted and verified against their declared sizes and CRCs before any row is written, and the directory plus member rows are inserted in one transaction, so a failed import leaves no half-built directory; `__MACOSX` and `.DS_Store` entries are skipped and listed in `skipped`.

Limits:

- up to 65 534 entries (65 535 is the ZIP64 sentinel and is rejected as ZIP64 with `400`);
- `--max-upload` per entry;
- 200 MiB total uncompressed size (`413` when over).

```bash
curl -s -b jar -H 'Content-Type: application/zip' -H 'X-Name: Notes' --data-binary @notes.zip http://localhost:8138/api/admin/directories/import
```

```
{"directory":{"id":2,"slug":"notes","title":"Notes","owner_id":null,"url":"/d/notes","share_url":"/d/notes?key=v_…","view_key":"v_…","edit_key":"e_…"},"files":[{"slug":"notes-index","filename":"notes/index.md","size":34,"viewer":"markdown"},{"slug":"notes-assets-pic","filename":"notes/assets/pic.png","size":68,"viewer":"image"}],"skipped":[]}
```

`GET /api/admin/files` returns `{ files, total, limit, offset }`, includes `directory_id`, `directory_slug` and `owner_id` on every row (null for loose files / master-created rows), plus `last_viewed_at` and `view_count` for view tracking (null / 0 when never viewed), and accepts:

- `?directory_id=<id>` to list one directory;
- `?loose=1` for loose files only;
- `?q=` for a case-insensitive match on slug, title or filename;
- `?limit=`/`?offset=` for paging.

Member rows report `null` for their own `view_key`/`edit_key`.

`GET /api/admin/directories` returns `{ directories, total, limit, offset }` for live directories with links, keys, `owner_id`, `file_count`, `last_viewed_at` and `view_count`, and accepts `?q=` for a case-insensitive match on title or slug and `?limit=`/`?offset=` with the same default 50, maximum 200 and `400` on invalid paging values as the files endpoint.

`GET /api/admin/directories/:id/files` lists the live members of one directory with the same paging/filter options and file row shape.

Directory management is also available under `/api/admin/directories/:id`:

- `GET .../keys`
- `POST .../rotate-view`
- `POST .../rotate-edit`
- `PATCH` with `{"title":"…"}`
- `DELETE` to soft-delete

Like file management, the edit key may read keys, rotate, rename and delete; creating and listing directories require an admin session.

An API-key session only lists, opens and manages its own rows — foreign files and directories answer `404`, and uploads/imports with `X-Directory` target a directory the caller owns, setting `owner_id` to the caller; the master sees everything.

The public directory APIs are:

- `GET /api/directories/<dir>` — directory metadata, `files` list and key kind, with the same cookie or bearer authorisation;
- `GET /api/directories/<dir>/files/<slug>` — the member's metadata and content, plus `directory_id`/`directory_slug`/`directory_url`.

`/d/<dir>/raw/<path>` serves bytes with the same range, ETag, `If-None-Match`, `If-Range`, HEAD and active-content rules as `/raw/<slug>`; `path` resolves the member by slug, by its filename (so `./img.png` works), or by the inferred slug without extension, and rejects dot segments and absolute paths with `404`.

## Zip archives

A zip uploaded as a loose file or as a directory member is recognised from its MIME type (`application/zip` or `application/x-zip-compressed`) or from a `.zip` filename extension, without opening the blob. The file JSON reports `"viewer": "archive"` for it, with no entry list; a corrupt or unsupported zip still reports `"archive"` and is only diagnosed when the reader asks for its entries.

The page shows that file as the archive card: the filename, `Zip archive · <size>`, a `Download` link to the raw download and a `Show files` disclosure.

Nothing is read from the archive until the viewer activates it, which fetches `GET /api/files/<slug>/entries` for a loose file or `GET /api/directories/<dir>/files/<slug>/entries` for a directory member (both accept `?version=N` and, to include a deleted version, `&allow_deleted=1`, with the same cookie, `Authorization: Bearer` or admin session as the file JSON).

A readable archive answers `200 {"entries":[{"path":"…","size":123,"compressedSize":120}]}` in archive order. Paths are normalised into safe relative paths by the archive reader:

- `../escape.txt` becomes `escape.txt`;
- `/abs/path.txt` becomes `abs/path.txt`;
- nested paths such as `notes/assets/pic.png` keep their folders;
- duplicate names get a ` (2)` suffix;
- directory entries and names that normalise to nothing are skipped.

A blob that does not open as a zip (not a zip, truncated, corrupt, zip64, encrypted, multi-disk, an unsupported compression method other than store 0 or deflate 8, or over the 256 MiB per-entry / 512 MiB total limit) answers `422 {"error":"Could not read this zip: …"}`, and a non-zip file has no entry list (`404`). The page shows the error in the card and leaves the `Download` link working.

The entry listing is a flat list ordered by full path, with the path, size, a Preview button for previewable types and a Download link per entry. Preview opens a dialog that renders images (click to zoom), PDFs, audio and video from the entry URL, and fetches markdown/text up to 1 MB (images up to 20 MB); active HTML/SVG/XML and other types have no Preview button.

No bytes are unpacked to disk: each link downloads the entry streamed decompressed from the stored blob. The per-entry URL is `/raw/<slug>?entry=<path>` for a loose file, or `/d/<dir>/raw/<path>?entry=<entry-path>` for a directory member, and takes the same cookie, `Authorization: Bearer` or admin credentials as the normal raw route.

`Content-Type` comes from the entry's extension, `Content-Disposition` is `inline` for safe types and `attachment` (`text/plain`) for active HTML/SVG/XML entries, and `Content-Length` is the entry's declared size; ranges and ETag are not supported on an entry.

The `entry` path must match one of the archive's own sanitised entry paths exactly, so `../x`, an absolute path or an unknown name answers `404` and nothing the caller supplies is used as a filesystem path.

```bash
curl -s -b jar -D- "http://localhost:8138/raw/bundle.zip?entry=notes%2Findex.md"
```

## Replace, restore and delete a file

**Replace** — upload a new version of the same file. The URL does not change, and the old version stays in the history, numbered.

Shared pages do **not** live-refresh: `md-share` serves no SSE stream and the client's `connectEvents()` runs only in `md-view`, not in files mode. After uploading a new version, retitling, deleting or rotating a key, an open page keeps showing what it loaded until you reload it.

**Restore** — a deleted version keeps its bytes and can be restored from the version history until the file is purged.

**Delete** — soft-deletes the file: its links stop resolving, but the rows and bytes are still there.

**Purge** — deletes the rows and every blob. This is the only step where the bytes leave the disk, and it cannot be undone.

### Versions

The first upload is version 1; every later upload of the same file becomes `max(all versions) + 1`, and deleted versions still count, so a number is never reused. The live version is the highest number that is not deleted, so deleting the newest one falls back to the previous live version; the file list shows its size and number.

New-version uploads use optimistic locking: send `X-Expected-Version` with the version you are updating, and if someone else uploaded in the meantime the server answers `409` with the current version instead of silently overwriting their work.

## Keys

| Credential | Format | Where it comes from | What it allows |
| --- | --- | --- | --- |
| Master key | `m_…` (older installs keep an `a_…` value) | `<data>/master-key`, printed on first run | Everything: the admin page, uploads, purge, key rotation, reading any file, and managing API keys. |
| API key | `a_…` | Created from the **API keys** section on `/admin` or `POST /api/admin/api-keys` (master only) | The admin page and admin APIs scoped to the holder's own files and directories only; cannot manage API keys or read the master key. |
| View key | `v_…` | Generated per loose file at upload or per directory at creation, or issued in the link dialog | Read the file or directory and its files/versions. No writes. |
| Edit key | `e_…` | Generated per loose file at upload or per directory at creation, or issued in the link dialog | Read, upload a new version, retitle, delete the file, delete and restore versions, and rotate either key; for a directory, also upload/manage members and rotate the directory keys. |

The master key and API keys are both **admin keys**: either one signs in to `/admin`, and the login form accepts either as `Admin key`. The master key is the root secret and sees everything; an API key is a named, per-person admin key with an optional expiry and sees only its own content.

Freshly generated master keys carry the `m_` prefix and API keys the `a_` prefix; a master key created before that rename still starts with `a_` and keeps working (the value is compared as-is, never by prefix).

File view/edit keys and API keys are stored in the database as-is, not hashed (the master key is the plain file `<data>/master-key`), and the link dialog and API keys table show them; treat the data directory, and any backup of it, as a secret.

Rotate a file's (or directory's) view or edit key from the link dialog on its page. Rotating a key invalidates the cookies minted from the old one, because the cookie records which key it was redeemed with.

An **edit-key** page also shows the editing controls; a view key cannot write. A member file has no key of its own — its dialog shows the directory's keys and rotation changes the directory's key.

An admin key is a login: paste either the master key or an API key into the box at `/` and you land on `/admin` (the master sees every file and directory; an API key lands scoped to its own). The key box on any share page accepts both too and buys the same session, so a key never has to travel in a URL.

### API keys

API keys let the master hand team members their own admin login instead of sharing the master key. Each API key has a name, the `a_…` key itself, an optional expiry time, an optional revocation time and a last-used time. Only the master key can create, list, update, revoke or restore API keys; an API-key session calling those endpoints or `GET /api/admin/key` gets `403` (`Master key required`).

`/admin` is split into four tabs, in order **Overview · Directories · Files · API keys**, one visible at a time; the state lives in the URL hash (`#overview`, `#api`, `#dirs`, `#files`, default `#overview` — `/admin` with no hash opens the Overview).

- The drop zone sits above the tabs and stays visible on every tab (dropping or choosing files there uploads loose files as before, whichever tab is open).
- The Overview tab holds the statistics cards and recent lists.
- The Files tab holds the file list.
- The Directories tab holds the compact Create directory form above the directory list.
- The API keys tab holds the master key box and key management.

Switching tabs only toggles visibility (no refetch, filters and paging are kept); `/admin/directories/<id>` keeps its own always-visible drop zone without the tab bar. API-key sessions get only the Overview, Directories and Files tabs.

On the master's **API keys** tab, fill in **Name** (optional — left blank it defaults to `unnamed`) and choose an expiry mode:

- **Never** (the default);
- **Relative** (a number and unit — hours or days — resolved to an ISO expiry in the browser at submit time);
- **Exact time** (the browser's `datetime-local` picker, required and validated inline).

Click **Create API key**; the new key is shown once with a **Copy** button and its resolved expiry (local time). The table below lists every key (including revoked ones) with:

- its name;
- the key and a **Copy** button on one line;
- created time;
- expiry (`Never` or local datetime);
- last used;
- state (`active`, `expired` or `revoked`);
- **Expiry**, **Rename** and **Revoke** buttons (and **Restore** instead of **Revoke** on revoked rows; Revoke takes effect immediately and can be undone with Restore).

**Rename** turns the name cell into an input with **Save** and **Cancel** — Enter saves, Escape cancels — and a failed save (such as a blank name) shows the server error inline in the row without reloading the page.

**Expiry** turns the expiry cell into an inline editor with the same **Never** / **Relative** (number and hours or days) / **Exact time** (`datetime-local`) control as the create form, prefilled with the key's current expiry (Never when unset, otherwise Exact time), with **Save** and **Cancel** and inline validation errors; saving updates the row's expiry and state without reloading.

Revoking keeps the row so past uploads stay attributed to its name, and a revoked row offers **Restore** to clear `revoked_at` (the key secret and expiry are left untouched, so a key that also expired stays unusable until its expiry is changed); if a key has leaked, prefer revoking it and issuing a new key.

Renaming and changing expiry work on revoked and expired rows too since the name and expiry are just data.

An API-key session does not see the API keys tab, section or master key box, and its header shows the key's name instead of `Master key` (picked up on the next page load after a rename).

The same management is available to the master from a script, with the admin session cookie (the admin API does not accept `Authorization: Bearer`):

```bash
curl -s -b jar http://localhost:8138/api/admin/api-keys
curl -s -b jar -H 'Content-Type: application/json' --data '{"name":"alice","expires_at":"2027-12-31T23:59:59.000Z"}' http://localhost:8138/api/admin/api-keys
curl -s -b jar -H 'Content-Type: application/json' --data '{"name":"bob","expires_in_days":7}' http://localhost:8138/api/admin/api-keys
curl -s -b jar -X PATCH -H 'Content-Type: application/json' --data '{"name":"bob-wong","expires_at":null}' http://localhost:8138/api/admin/api-keys/3
curl -s -b jar -X POST http://localhost:8138/api/admin/api-keys/2/revoke
curl -s -b jar -X POST http://localhost:8138/api/admin/api-keys/2/restore
```

```
{"api_key":{"id":2,"name":"alice","key":"a_…","created_at":"2026-12-30T00:00:00.000Z","expires_at":"2027-12-31T23:59:59.000Z","revoked_at":null,"last_used_at":null}}
```

`POST /api/admin/api-keys` accepts an optional `name` (missing or blank defaults to `unnamed`; a given name is trimmed and at most 200 characters, longer answers `400`) and either:

- `expires_at` (an ISO date-time string, or `null`/omitted for never);
- `expires_in_days` (a positive number, resolved server-side to `now + days` rounded to whole seconds, maximum 3650 days / 10 years).

Sending both at once answers `400`.

Invalid values answer `400`. The response is `201 { "api_key": … }`.

`PATCH /api/admin/api-keys/:id` updates an existing key's `name` and/or expiry in one JSON body:

- `{"name":"…"}` (required when present, trimmed, non-empty — blank answers `400` `Name is required` — and at most 200 characters);
- `{"expires_at":"2030-01-01T00:00:00.000Z"}` (ISO date-time, or `null` to clear to Never);
- and/or `{"expires_in_days":7}` (positive number, resolved to `now + days`, maximum 3650 days / 10 years).

The same expiry validation and error messages as create apply, including `400` when both `expires_at` (non-null) and `expires_in_days` are sent. A body with none of those fields answers `400` `Nothing to update`.

The response is `200 { "api_key": … }` with the full row, or `404` for an unknown id; updating a revoked or expired key is allowed (name and expiry are just data — a revoked key stays revoked until restored).

`POST /api/admin/api-keys/:id/revoke` is idempotent, returns `200 { "api_key": … }` with `revoked_at` set once, and answers `404` for an unknown id.

`POST /api/admin/api-keys/:id/restore` clears `revoked_at` to `null` (idempotent on a key that is not revoked, `200 { "api_key": … }`, `404` for an unknown id) without touching the key secret, `created_at`, `last_used_at` or `expires_at`; a restored key that has also expired stays rejected for expiry until its expiry is cleared or extended.

Logging in with an API key works at the same `/admin/login` form and `POST /api/view-key` prompt as the master key. The `ms_admin` cookie for the master is `{ role: 'admin', exp }`; for an API key it also carries `key_id` (`{ role: 'admin', key_id, exp }`).

The server re-checks the API key row on every request: if `revoked_at` is set it answers `401` `This API key was revoked`, and when `expires_at <= now` it answers `401` `This API key has expired`. Both are rejected at login with the same message and no cookie, and count as failed login attempts for the rate limiter. A successful authentication updates `last_used_at`.

**What an API-key user sees.** Every admin read and write is scoped to rows owned by that key: a directory is visible when `directory.owner_id` is the key's id, and a file when `file.owner_id` is the key's id or the file is a member of a directory owned by the key.

Uploads (`POST /api/admin/files`), directory creation and zip imports set `owner_id` to the calling API key; uploading into an existing directory requires owning it (otherwise `404 Directory not found`), and version uploads leave the owner unchanged.

The master sees everything, including rows with `owner_id` `NULL` (all pre-existing content, and content the master uploads or imports) and rows owned by any API key. Foreign files and directories are hidden as `404` / `404 File not found` / `404 Directory not found` rather than leaking their existence.

Sharing links (`/f/…`, `/d/…`, `/raw/…`, public file and directory APIs, and view/edit keys in URLs) are unaffected: anyone holding a share link can still read that shared content regardless of which API key uploaded it.

### View tracking

A **view** is a recipient opening a share with the **view key**. Only two requests count:

- `GET /api/files/<slug>` for a loose file served because the request carried that file's view key (the `v_<id>` cookie set by `?key=v_…` or `POST /api/view-key`, or `Authorization: Bearer <view key>`);
- `GET /api/directories/<dir>` served with that directory's view key.

The following do not count, even when a `?key=` view link is open:

- a caller authenticated with the edit key (cookie or bearer), an admin session (master or API key), or the owner's own admin/edit-key preview;
- `/raw`, `/raw?entry=`, `/api/files/<slug>/entries`, the archive download, or directory member requests (the member file JSON route loads files from the directory page without bumping either row).

Counting is throttled to one view per item per 60 seconds: the update is one statement that increments `view_count` and moves `last_viewed_at` only when `last_viewed_at` is null or at least 60 seconds old. Reloads inside that minute keep the same count and timestamp, so the number counts viewing sessions rather than raw requests. If the write fails, serving the file still succeeds.

`GET /api/admin/files` and `GET /api/admin/directories` expose `last_viewed_at` (ISO timestamp, `null` when never viewed) and `view_count` (integer, `0` when never viewed) on every row; the owner scoping for API-key sessions is unchanged.

The admin **Files** table shows a **Viewed** column after **Updated** and the **Directories** list shows it beside each directory: `-` when never viewed, otherwise `3× · 2026-12-30 12:50` (count and local time, with the full ISO timestamp in the tooltip). Singular counts read `1×`.

### Rotating the master key

If you have only lost track of it, there is nothing to recover: the key is the file, so `cat <data>/master-key` prints it, and with a master session `GET /api/admin/key` returns the same value. An API-key session gets `403` from `GET /api/admin/key`.

To issue a new one, move the file aside — `mv <data>/master-key <data>/master-key.old` — rather than deleting it, which leaves a way back to the old key, then restart `md-share`.

The server reads `<data>/master-key` once at startup and keeps it in memory, so only a restart picks up a change; with no file to read, it generates one, writes it with mode `0600` and prints it once, exactly as on first run.

The same steps recover a key file that is gone, and for the same reason: an existing, non-empty key file is never overwritten on startup, so a missing or empty one is what triggers generation, and moving the file aside is how you get there.

The value is opaque: any string you write into the file yourself is accepted too (it is `.trim()`ed and compared byte-for-byte). The rate limiter does not need to be cleared for this.

Data directories from before the rename kept the master key in `<data>/admin-key`. On startup, if `<data>/master-key` is missing or empty and a non-empty legacy `<data>/admin-key` exists, the server renames it to `master-key` (same value, so existing sessions and links keep working) and logs a note; if both files exist, `master-key` wins and `admin-key` is left untouched.

The `ms_admin` cookie is signed with `<data>/cookie-secret`; the master cookie records only `role` and `exp`, not which key it was redeemed with, so rotating the master key leaves existing master sessions working: a cookie minted before the rotation still opens `/admin` and still reads the new key at `GET /api/admin/key`.

API-key cookies carry `key_id` and are checked against the row on every request, so revoking or expiring a key ends its sessions immediately. To end every session, replace `<data>/cookie-secret` and restart, which invalidates every session, per-file cookies included.

## Admin overview

The **Overview** tab is first and the default on `/admin`. Its cards show **Files**, **Directories**, **Versions** and **Storage** (human-readable bytes), and the master additionally sees an **API keys** card showing only the active count (`2 active`); an API-key session sees no API keys card.

The numbers come from `GET /api/admin/stats` and are scoped the same way as the admin lists: the master counts every live row, an API-key session counts only its own files (directly owned or members of its directories), directories and their versions.

`files` and `directories` exclude soft-deleted rows, `versions` counts non-deleted `file_version` rows of live files, and `storage_bytes` sums the current live version's `size` for each live file — deleted versions, historical versions and soft-deleted files are not counted even though their blobs stay on disk until a purge.

The **Recent uploads** list shows the five newest items across files and directories (ordered by `updated_at` descending, from the same `/api/admin/stats` response). Each row has a `FILE` or `DIR` badge, the name, a meta line (`<size> · v<version>` for a file, `<n> files` for a directory), the local time and a link.

A loose file links to `/f/<slug>`, a directory member to `/d/<dir>/<slug>`, and a directory to its admin page `/admin/directories/<id>`.

The **Recently viewed by others** list shows the five most recently viewed items across files and directories whose `view_count` is above zero, ordered by `last_viewed_at` descending, from `viewed_recent` in the same `/api/admin/stats` response.

Only views that carry the view key count (see View tracking), and the list is scoped like the rest of the admin: the master sees all items, an API-key session only its own content.

Each row shows a `FILE` or `DIR` badge, the name, `N× · <local time>` of the last view, and a link (loose file `/f/<slug>`, directory member `/d/<dir>/<slug>`, directory `/admin/directories/<id>`); an empty list reads `No views yet.`

The **Recently opened by you** card is shown to **API-key sessions only**; the master's Overview keeps just Recent uploads and Recently viewed by others. Each row has a `FILE`, `DIR` or `MEMBER` badge, the name, the local time, a read-only link and a **Remove** button; the card header has a **Clear all** button that is hidden when the list is empty, and a **Show all (N) →** link under the list switches to the `Recent` tab (`#recent`), where `N` comes from `opened_recent_total` in `/api/admin/stats`. Removing or clearing re-fetches `/api/admin/stats` so the card refills with the next newest rows, and failures show inline in the card. An empty list reads `Nothing opened yet.` The data comes from `opened_recent` in the same `/api/admin/stats` response: the five newest rows for that key, newest first, as `{ id, kind, name, url, opened_at }`, where `id` addresses the row for deletion.

The **Recent** tab is API-key sessions only and sits last in the tab bar after Files. It lists that key's full opened history from `GET /api/admin/opened-recent`, paged like the other admin lists: a name/URL filter, count line (`showing 1–10 of N`), Previous/Next buttons, editable page-number input and a Per page select (10 · 20 · 50 · 100 · 200) shared with the Files and Directories tabs. Each row shows a `FILE`, `DIR` or `MEMBER` badge, the name as a read-only link, the local opened time and a **Remove** button; **Clear all** above the list is disabled when empty and an empty history reads `Nothing opened yet.`

Recording is server-side in the `recent_opened` table (migration v7, reflected in `erd.txt`): when an API-key session opens a share page (the `/api/files/<slug>`, `/api/directories/<dir>` or member `/api/directories/<dir>/files/<slug>` request behind `/f/<slug>`, `/d/<dir>` or `/d/<dir>/<slug>`) or the admin directory page (`/admin/directories/<id>`, recorded as the directory target with that admin URL), the server stores the target's `kind`, `slug`, directory slug for members, display name and clean URL without the key. One row is kept per key and target (`kind` + `slug` + `directory`): reopening upserts `opened_at` and refreshes the name/URL so the target bubbles to the top. Rows are kept until deleted or cleared (`DELETE /api/admin/opened-recent/:id` or `DELETE /api/admin/opened-recent`) or the key is deleted. Master-key sessions and anonymous view-key visitors record nothing. Soft-deleting a file or directory leaves its `recent_opened` rows in place (the link may then 404); deleting an `api_key` row cascades its rows away.

```bash
curl -s -b jar http://localhost:8138/api/admin/stats
```

```
{"files":3,"directories":1,"versions":4,"storage_bytes":2401,"api_keys":{"total":2,"active":1,"revoked":1,"expired":0},"recent":[{"kind":"file","name":"Notes","meta":"1.2 KB · v3","updated_at":"2026-12-30T12:50:00.000Z","url":"/f/notes"},{"kind":"directory","name":"Team handbook","meta":"4 files","updated_at":"2026-12-30T12:40:00.000Z","url":"/admin/directories/2"}],"viewed_recent":[{"kind":"file","name":"Notes","meta":"1.2 KB · v3","view_count":3,"last_viewed_at":"2026-12-30T12:55:00.000Z","url":"/f/notes"},{"kind":"directory","name":"Team handbook","meta":"4 files","view_count":1,"last_viewed_at":"2026-12-30T12:52:00.000Z","url":"/admin/directories/2"}],"opened_recent":null,"opened_recent_total":null}
```

`api_keys` is `null` for an API-key session and the object above for the master; `recent` and `viewed_recent` each have at most five entries. `opened_recent` is `null` for the master; an API-key session gets at most five of its own entries (the store keeps every distinct target until deleted), each carrying its row `id`, e.g. `[{"id":7,"kind":"file","name":"Notes","url":"/f/notes","opened_at":"2026-12-30T12:56:00.000Z"},{"id":4,"kind":"directory","name":"Team handbook","url":"/admin/directories/2","opened_at":"2026-12-30T12:53:00.000Z"}]`, and `opened_recent_total` is the full count of rows for that key (`null` for the master).

## Keep it running

```
data/
  db.sqlite3         directory, file, version, api_key, recent_opened and migration metadata (WAL mode, 0600)
  master-key         the master key, 0600
  cookie-secret      HMAC secret for session cookies, 0600
  uploads/
    .tmp/            in-progress uploads
    42.md            version id 42
    10/02/2.md       version id 10022
```

The database is the index, so serving never scans `uploads/`.

Back up or move a running instance by copying the whole directory, including the `-wal` and `-shm` files SQLite keeps beside the database (`cp -a data data.bak`), or with `sqlite3 db.sqlite3 ".backup out.sqlite3"`.

It binds all interfaces by default; `--host localhost` restricts it to this machine, the tighter choice for a single user. `--port` defaults to `8138`, and `0` picks a free one.

Rate-limiter state is in memory, so a restart clears it.

## Behind a reverse proxy

Expose only the proxy and keep the port closed. Set the proxy's body limit slightly **above** `--max-upload` (for example `52m` against the default `50mb`), or the proxy rejects a large upload with its own HTML error page and users never see the app's JSON `413`.

With nginx, also turn request buffering off, or nginx spools the whole body to disk before forwarding it and the app writes it again — two writes per upload:

```nginx
server {
  client_max_body_size 52m;

  location / {
    proxy_pass http://127.0.0.1:8138;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_request_buffering off;
  }
}
```

`X-Forwarded-Proto` is what marks cookies `Secure` when TLS terminates at the proxy, and `Host` is what the generated OpenGraph URL is built from.

The address headers are believed only when the immediate peer is loopback or on a private, link-local or unique-local network — which covers a proxy on this host or on a container network with no configuration — and a public peer is never believed.

`Forwarded` and `X-Real-IP` win over `X-Forwarded-For`, and only the **rightmost** XFF hop is read: `$proxy_add_x_forwarded_for` appends, so a value the client sent itself sits on the left.

Caddy has no default body limit and sets `Host`, `X-Forwarded-Proto` and `X-Forwarded-For` for you, so a plain `reverse_proxy 127.0.0.1:8138` is enough there.

## Limits and safety

- **Upload size** — 50 MB by default, configurable with `--max-upload`. A larger body gets `413` with a JSON error; if the client declared `Content-Length` the request is rejected before reading, otherwise the stream is aborted at the limit and the temp file is removed.
- **Preview size** — markdown, PDF, images, audio, video and zip archives get their built-in viewer (a zip shows a card with a `Show files` button that reads its entries on demand). Anything else is probed: up to 25 MB the server sniffs the head for binary content and shows text or a download card; above 25 MB it skips the probe and shows the download card.
- **Preview | Source** — markdown, HTML and CSV/TSV files share one `Preview | Source` segmented control above the content, with **Preview** as the default. The choice is remembered per format in `localStorage` under `md-live-viewer:file-view-md`, `md-live-viewer:file-view-html` and `md-live-viewer:file-view-csv` (values `preview` or `source`; missing or invalid values fall back to Preview), so another file of the same format reopens in the chosen mode while other formats keep their own. For markdown, Source shows the raw Markdown text verbatim (no rendering or relative-link rewriting) and switching back restores the rendered preview without refetching; for CSV/TSV, Preview is the table with the "First row is header" checkbox and Source is the raw text.
- **HTML files** — `.html`/`.htm` open in the `Preview | Source` toggle above. Preview is a sandboxed iframe (`sandbox="allow-same-origin"`, no `allow-scripts`: scripts, forms, popups and top navigation stay blocked, while the frame keeps its real width under Chrome device emulation and can send the directory cookie for its own relative images), so scripts do not execute even in the folder viewer where `/raw` serves html as `text/html`; Source is the Prism-highlighted source. Next to the toggle, **`Open page ↗`** opens the rendered HTML in a new tab (`target="_blank" rel="noreferrer"`): in `md-view` it links to `/raw/<path>` (served as `text/html`), while in `md-share` it links to `/raw/<slug>?preview=1` (loose) or `/d/<dir>/raw/<path>?preview=1` (directory member). Those `?preview=1` routes require the same raw-route authorisation (cookie or bearer, no new cookie or state change), apply only to HTML/HTM payloads (other types ignore `?preview=1` and return the normal raw response), leave `?entry=` unchanged, and answer `Content-Type: text/html; charset=utf-8`, `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-cache` and `Content-Security-Policy: sandbox` (bare `sandbox`: opaque origin, scripts blocked, no same-origin access to admin cookies/APIs; relative images and CSS still load). Plain `/raw` without `?preview=1` keeps serving HTML as a `text/plain` attachment for downloads. In md-share the inline Preview iframe is fed through `iframe.srcdoc` with an injected `<base href>` pointing at the file's raw folder (`/raw/` for a loose file, `/d/<dir>/raw/` or a nested member's folder for a directory member) so relative assets resolve — loose files have no siblings, so their relative images still 404. HTML over 2 MB shows `Too large to preview — see Source` instead of a preview. The archive preview dialog still offers no Preview for HTML entries.
- **Active content** — HTML, SVG, and XML are served from `/raw/...` as `text/plain` with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`, so they cannot execute in the app's origin; HTML's only rendered exception is the explicit `?preview=1` route, which carries `Content-Security-Policy: sandbox`. Binaries are attachments too.
- **Zip import** — at most 65 534 entries (65 535 is the ZIP64 sentinel and is rejected as ZIP64 with `400`), each at most `--max-upload` (50 MB by default), and 200 MiB total uncompressed size; ZIP64, encrypted entries, multi-disk archives and unsupported compression methods answer `400`; `__MACOSX` and `.DS_Store` entries are skipped and reported in `skipped`.

Ten consecutive wrong keys from one client address block that entry point for 3 minutes:

- `POST /admin/login`;
- `POST /api/view-key`;
- `/f/<slug>?key=`;
- `/d/<dir>?key=` (and the member page form);
- and `Authorization: Bearer` on `/api/files/...`, `/api/directories/...`, `/raw/...` and `/d/<dir>/raw/...`.

Blocked requests answer `429` with `Retry-After` set to the seconds actually left. Counter rules:

- a correct key clears the count;
- an expired or revoked API key at `/admin/login` or `/api/view-key` counts as a failure;
- a key that is valid for another file or directory is a permission failure rather than a guess;
- the window is not extended by later failures;
- attempts that arrive while blocked are not counted.

The client address is the proxy's word for it when the immediate peer is a local or private address — a public peer is never believed — and IPv6 clients are bucketed by their /64. Counters are in memory and per process.

## Driving it from a script

The commands below assume the instance from "Start it" — `http://localhost:8138` with `--data-dir ~/md-share`. `jar` is a cookie file curl writes once and reads back with `-b`, and `-D-` prints the response headers.

The admin API wants that **session cookie**, not `Authorization: Bearer <admin key>`: a bearer admin key is `401` on `/api/admin/...`, because those routes read only the cookie. A bearer key is for `/api/files/...` and `/raw/...`, and there it has to be a key of that file; the admin cookie works on those routes as well.

A master session sees and manages every file, directory and API key; an API-key session is scoped to its own files and directories and gets `403` from API-key management and `GET /api/admin/key`.

**Get an admin session.** A `302` with `Location: /admin` means the key was accepted; `401` is a wrong key or an expired/revoked API key (the login page names which), `429` a rate-limited login. The login form accepts either the master key or an API key.

```bash
curl -s -c jar -X POST --data-urlencode "key=$(cat ~/md-share/master-key)" -o /dev/null -D- http://localhost:8138/admin/login
```

```
HTTP/1.1 302 Found
Location: /admin
Set-Cookie: ms_admin=eyJyb2xlIjoiYWRtaW4iLCJleHAiOjE3OTcxODM4OTA1ODJ9.Xtk4tUMWXBRUWXORbRgmRYOv9GXWWoGZN7E--VZCNqw; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800
Cache-Control: no-store
Date: Sun, 06 Dec 2026 17:44:50 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

**Upload a new file.** The body is the raw bytes, `Content-Type` sets the MIME type, and `X-Filename` names the stored file — it is optional and defaults to `upload`.

```bash
curl -s -b jar -H 'X-Filename: notes.md' -H 'Content-Type: text/markdown' --data-binary @notes.md http://localhost:8138/api/admin/files
```

```
{"id":1,"slug":"notes","url":"/f/notes","share_url":"/f/notes?key=v_eKGtK32ppVP01mbIcnXe","view_key":"v_eKGtK32ppVP01mbIcnXe","edit_key":"e_F74SFiT0gqmiSZrT8M_R","version":1,"viewer":"markdown"}
```

`id` is the handle for every later admin call on this file, and `slug` is the public path segment. `url` and `share_url` are paths on this server, with `share_url` carrying the view key as a percent-encoded `?key=`, so add the base URL before sending one to anyone.

`view_key` and `edit_key` are the credentials, `version` is the live version, and `viewer` is the renderer the client picks: `markdown`, `text`, `pdf`, `image`, `audio`, `video`, `archive` or `download`.

**List files.** One page at a time, newest `updated_at` first:

```bash
curl -s -b jar 'http://localhost:8138/api/admin/files?limit=50&offset=0'
```

```
{"files":[{"id":1,"slug":"notes","directory_id":null,"directory_slug":null,"owner_id":null,"title":"Probe notes","filename":"notes.md","mime_type":"text/markdown","viewer":"markdown","size":60,"version":1,"total_size":60,"version_count":1,"updated_at":"2026-12-06T17:44:53.761Z","share_expires_at":null,"view_key":"v_eKGtK32ppVP01mbIcnXe","edit_key":"e_F74SFiT0gqmiSZrT8M_R"}],"total":1,"limit":50,"offset":0}
```

`files` holds one row per live file on this page, and `total` is the number matching the filters before `limit`/`offset`; `limit` defaults to 50 and is capped at 200, and `offset` defaults to 0. `q` matches slug, title or filename case-insensitively, while `directory_id=<id>` and `loose=1` restrict the scope; invalid `limit`/`offset` values (negative, non-numeric, zero limit) answer `400`.

`owner_id` is the owning API key's id (or `null` for master-created content). `title`, `filename`, `mime_type`, `size`, `version` and `viewer` describe the live version.

`total_size` and `version_count` add up the live versions only, deleted ones excluded; `share_expires_at` is `null` because this server sets no expiry; `view_key` and `edit_key` are the current keys, which makes this list the way to recover a key you lost from the URL.

For an API-key session every row, count and filter is restricted to its own content (`owner_id` = its key or a member of one of its directories).

**Upload a new version.** `X-Expected-Version` has to equal the live version — omit it and the call is a `400`, send a stale one and it is a `409`. Edit `notes.md` first, then:

```bash
curl -s -b jar -H 'X-Filename: notes.md' -H 'Content-Type: text/markdown' -H 'X-Expected-Version: 1' --data-binary @notes.md http://localhost:8138/api/admin/files/1/versions
```

```
{"id":1,"slug":"notes","version":2,"title":"Probe notes","filename":"notes.md","size":60,"viewer":"markdown","updated_at":"2026-12-06T17:44:56.629Z"}
```

Run the same call again with the now-stale `1` and the server refuses with `409` instead of overwriting the newer version:

```
{"error":"Version conflict","current_version":2}
```

`current_version` is the field to read: re-fetch the file (`GET /api/files/<slug>` also reports `current_version`, and the list row's `version` is the live version) and retry with that number.

**Read a file back.** `-o /dev/null` throws the body away so the headers stand alone:

```bash
curl -s -b jar -H 'Range: bytes=0-99' -o /dev/null -D- http://localhost:8138/raw/notes
```

```
HTTP/1.1 206 Partial Content
Content-Type: text/markdown
Content-Length: 60
Content-Disposition: inline; filename*=UTF-8''notes.md
X-Content-Type-Options: nosniff
Cache-Control: private, no-cache
Accept-Ranges: bytes
ETag: "v2"
Content-Range: bytes 0-59/60
Date: Sun, 06 Dec 2026 17:44:59 GMT
Connection: keep-alive
Keep-Alive: timeout=5
```

The file is 60 bytes, so a request for 100 was clamped to the last byte — `Content-Range` reports what was actually sent, and asking past the end is a `416` instead. `ETag` is `"v<version id>"`, so the same URL gets a new `ETag` after a new version.

**Rotate a view key.** The response is the new credential and a ready-made link:

```bash
curl -s -b jar -X POST http://localhost:8138/api/admin/files/1/rotate-view
```

```
{"view_key":"v_cQYWDCBb_fidNCP7gUD9","share_url":"/f/notes?key=v_cQYWDCBb_fidNCP7gUD9"}
```

The old view key stops working immediately (`401`), and so does any per-file cookie minted from it. Send `-H 'X-View-Key: v_…'` to set a key of your own instead of a random one, and call `rotate-edit` for the edit key.

### The error contract

Handled `/api/...` errors are JSON — `{"error":"..."}`, `Content-Type: application/json; charset=utf-8` — and the stale-version `409` adds `current_version`. `/raw/...` answers plain text: `Not found`, `Unauthorized`, `Too many wrong keys`.

A rate-limited `POST /admin/login` is plain text too, while its `401` is the HTML login page. A throw that escapes a handler is bare text, not JSON: `500 Internal server error`, or `400 Bad request` for an unparsable `Host`.

| Status | What causes it here | What to do |
| --- | --- | --- |
| `400` | A malformed request rather than a permission problem: `X-Slug` or a directory slug is not 1-64 URL-safe characters, a supplied `X-View-Key` or `X-Edit-Key` is under 8 or over 128 characters or uses characters other than letters, digits, `-` and `_`, per-file key headers are sent with `X-Directory`, the upload is empty, a version upload has no `X-Expected-Version`, a member's `rotate-view`/`rotate-edit` is called directly, a `PATCH` body is not JSON or carries no title, an API-key `PATCH` has a blank name, a name over 200 characters, no `name`/`expires_at`/`expires_in_days` to update, sends both `expires_at` and `expires_in_days`, or has an invalid/out-of-range expiry value, an API-key create body has a name over 200 characters, sends both `expires_at` and `expires_in_days`, or has an invalid/out-of-range expiry value, or a zip import body is not a zip, has no usable files, is encrypted/ZIP64/multi-disk, or uses another compression method. | Fix the request; repeating it unchanged repeats the answer. |
| `401` | No admin cookie on `/api/admin/...`; an expired or revoked API-key session (`This API key has expired` / `This API key was revoked`); a wrong admin key at `/admin/login`; neither a cookie nor a bearer key on `/api/files/...`, `/raw/...`, `/api/directories/...` or `/d/<dir>/...`; or a key that is valid for a **different** file or directory. | Send the admin cookie for admin routes and the file's or directory's own key for the rest. A key for another file or directory is a permission failure, not a guess, so it does not count toward the rate limit. |
| `403` | An API-key session calling a master-only route: `GET /api/admin/key` or any `/api/admin/api-keys` endpoint (including `PATCH /api/admin/api-keys/:id`). The body is `{"error":"Master key required"}`. | Sign in with the master key to manage API keys or read the master key. |
| `404` | Unknown slug, deleted file, or unknown version, on `/api/files/...`, `/raw/...`, `/api/directories/...` and `/d/<dir>/raw/...`; a deleted version answers `404` unless `?version=N&allow_deleted=1` is passed on `/api/files/<slug>`, `/api/files/<slug>/entries`, `/api/directories/<dir>/files/<slug>` or `/api/directories/<dir>/files/<slug>/entries`; an unknown directory; an API-key session addressing a file or directory it does not own (hidden as `404 File not found` / `404 Directory not found`); a path in `/d/<dir>/raw/...` that escapes the directory; an entry name that is not in the zip archive; an entries request for a file that is not a zip; an unknown API key on revoke, restore or update; also an unknown key at `/api/view-key`, `/f/<slug>?key=` and `/d/<dir>?key=`. | Stop retrying and list the files or directories to confirm the slug. A deleted file never resolves again; only its bytes remain, until it is purged. |
| `409` | **Slug or key already taken** — you supplied a value another file or directory already owns: `Slug already in use` or `Key already in use` at upload/creation, or for zip import with `X-Name` when its inferred slug is taken, `View key already in use` at `rotate-view` (a taken key at `rotate-edit` is the `500` below).<br>**Stale `X-Expected-Version`** — `{"error":"Version conflict","current_version":2}`.<br>**Last live version** — deleting it would leave the file with nothing to serve. | Taken: choose another value, or omit the header/field and let the server pick a free slug or a random key.<br>Stale: re-fetch and retry with `current_version` (see "Upload a new version").<br>Last version: delete the file instead of the version. |
| `413` | The body is over `--max-upload` (50 MB by default), a form or `PATCH` body is over 4 KB, or a zip import has an entry over `--max-upload` or expands to more than 200 MiB. | Send less, or raise both `--max-upload` and the proxy's body limit. |
| `416` | `Range` starts at or beyond the end of the file. The reply carries `Content-Range: bytes */<size>` and no body. | Read the size from `Content-Range` and retry without `Range`, or with a range inside the file. |
| `422` | The entries endpoint of a file flagged `archive` could not open the blob: not a zip, truncated, corrupt, zip64, encrypted, multi-disk, an unsupported compression method (only store 0 and deflate 8), an entry over 256 MiB, or an archive over 512 MiB. | The download still works (`Download`); ask for a plain unencrypted zip without zip64 and with store/deflate entries under the size limits. |
| `429` | Ten consecutive wrong keys from one address against one entry point — `/admin/login`, `/api/view-key`, `/f/<slug>?key=`, or bearer keys on `/api/files/...` and `/raw/...`. An expired or revoked API key counts as a failed admin login/view-key attempt. `Retry-After` holds the seconds left. | Wait out `Retry-After` and retry. Only the entry point you hammered is blocked, and a key that is valid for another file does not count. |
| `500` | Something failed on the server, such as a database or disk error, or a uniqueness collision the route does not map — today `rotate-edit` with another file's `X-Edit-Key`. | Retry once; if it repeats, read the server's stderr line (`METHOD /path 500: message`), because the body deliberately hides it. |

## Appendix: the HTTP surface

`?key=` is read on `/f/...` and `/d/...`; `/raw/...`, `/d/<dir>/raw/...`, `/api/files/...` and `/api/directories/...` take the per-file or per-directory cookie or `Authorization: Bearer <key>`.

`POST /api/view-key` mints either cookie from the key prompt (or an admin session for the master key or an active API key), and `POST /admin/login` mints the admin session from the master key or an active API key.

`/api/...` answers `{"error":"…"}` (an uncaught throw is the exception: plain text); `/raw/...` and `/d/<dir>/raw/...` answer plain text (`404 Not found`, `401 Unauthorized`), as does a rate-limited login; the HTML pages answer HTML.

A caller should handle:

- `400` (malformed request, header, slug or key);
- `401` (no session or key for this file or directory, or an expired/revoked API-key session);
- `403` (an API-key session on a master-only route);
- `404` (unknown slug, directory or version, a deleted version unless `version=N&allow_deleted=1` is sent on a file or member JSON/entries route, or a foreign file/directory hidden from an API-key session);
- `409` (slug or key taken, or a stale `X-Expected-Version`);
- `413` (over `--max-upload`);
- `416` (range past the end);
- `422` (entries requested for an unreadable zip);
- `429` (rate limited);
- and `500` (disk or database failure).

| URL | What it does |
| --- | --- |
| `/f/<slug>` | The HTML shell, with no file content and no OpenGraph tags. The client fetches the JSON; without a credential it gets `401` and shows the key prompt. |
| `/f/<slug>?key=<key>` | Redeems a loose file's view or edit key: sets the per-file cookie and serves the shell with OpenGraph tags, so a chat client can unfurl the title. The client then rewrites the address bar to `/f/<slug>`. An unknown key is `404`. |
| `/f/<slug>?version=N` | The same page pinned to version `N`. Combine with `&key=` for a link that works without a cookie. |
| `/raw/<slug>[?version=N]` | A loose file's bytes, for downloads and embeds. Add `&entry=<path>` (or `?entry=<path>`) to stream one decompressed entry from a zip instead; same credentials, no ranges. Requires a cookie or `Authorization: Bearer`. |
| `/api/files/<slug>[?version=N]` | JSON for the client: metadata, plus `content` for markdown and text; a zip reports `viewer: "archive"` without reading the archive. Add `&allow_deleted=1` with `version=N` to read a deleted version; without it a deleted version is `404`. Requires a cookie or `Authorization: Bearer`. |
| `/api/files/<slug>/entries[?version=N]` | Entry list for a zip (`viewer: "archive"`): `{"entries":[{"path":"…","size":123,"compressedSize":120}]}`; `422` with `Could not read this zip: …` when the blob is not a readable zip, `404` for a non-zip file. Add `&allow_deleted=1` with `version=N` to list a deleted version's entries. Same credentials as the file JSON. |
| `/d/<dir>` | The directory page shell: lists the directory's files once the client fetches the API. No title or OpenGraph tags without `?key=`. |
| `/d/<dir>?key=<key>` | Redeems a directory view or edit key: sets the `v_<directoryId>` cookie and serves the shell with OpenGraph tags. Unknown key is `404`. |
| `/d/<dir>/<slug>[?version=N]` | A member file's page shell; `?key=` redeems the directory key and serves OpenGraph tags for the member. |
| `/d/<dir>/raw/<path>[?version=N]` | A member's bytes, addressed by slug or filename (and with ranges, ETag and HEAD like `/raw/`). Add `&entry=<entry-path>` (or `?entry=`) to stream one decompressed entry from a member zip instead; same credentials, no ranges. Requires the directory cookie or `Authorization: Bearer`. |
| `/api/directories/<dir>` | JSON listing for the directory page: metadata and `files`. Requires the directory cookie or `Authorization: Bearer`. |
| `/api/directories/<dir>/files/<slug>[?version=N]` | JSON for a member file: metadata plus `content` for markdown/text and directory fields; a zip reports `viewer: "archive"` without reading the archive. Add `&allow_deleted=1` with `version=N` to read a deleted version; without it a deleted version is `404`. Requires the directory cookie or `Authorization: Bearer`. |
| `/api/directories/<dir>/files/<slug>/entries[?version=N]` | Entry list for a member zip: same payload, `422` unreadable-zip error and `404` non-zip answer as the loose entries route. Add `&allow_deleted=1` with `version=N` to list a deleted version's entries. Requires the directory cookie or `Authorization: Bearer`. |
| `/api/config` | `{"mode":"files","brand":"<brand>"}` — no key; the page reads it first. |
| `/api/view-key` | `POST key=<key>` from the key prompt. A file key sets the per-file cookie and returns `{ ok, slug }`; a directory key sets the directory cookie and returns `{ ok, directory, directory_id, url }`; the master key or an active API key sets an admin session (`{ ok: true, admin: true }`); an expired/revoked API key answers `401` with its message. |
| `/admin/login` | `POST key=<admin key>` (master key or active API key). Sets the `ms_admin` cookie (`role`/`exp` for the master, plus `key_id` for an API key) and redirects `302` to `/admin`; wrong, expired or revoked keys answer `401` (HTML login page with the message), rate-limited attempts `429`. |
| `/admin` | Admin page with tabs **Overview · Directories · Files · API keys** for the master (`#overview`, `#api`, `#dirs`, `#files`) and **Overview · Directories · Files · Recent** for API-key sessions (`#overview`, `#dirs`, `#files`, `#recent`); default Overview. Overview shows the statistics cards (scoped to the session), the five newest items and the last five recently viewed shares; an API-key session additionally sees the API-key-only **Recently opened by you** card (the last five links that key opened, from `opened_recent`, each with a **Remove** button, a **Clear all** button in the card header and a **Show all (N) →** link to `#recent`), while the master gets no such card. The API-key-only **Recent** tab shows the full paged, filterable opened history with per-row **Remove** and **Clear all**. For the master: create/manage API keys (optional name defaulting to `unnamed`, Never / Relative / Exact time expiry at create and inline per-row expiry editing, copy/rename/revoke/restore) and the master key box on the API keys tab, compact Create directory form and directory list on Directories, and the file list on Files, with the drop zone/zip chooser above the tabs on every tab; paged/searchable lists, Viewed column and link handling. An API-key session gets only the Overview, Directories, Files and Recent tabs with its own rows, a header naming the key, and no API keys tab, card or master key box. Redirects to `/` without a session. |
| `/admin/directories/<id>` | The admin directory page: upload into that directory, list its files, and show its directory/edit links. Opening it as an API-key session records a `recent_opened` row for that directory (admin URL); a master session records nothing. Redirects to `/` without a session; an API-key session gets `404` for a directory it does not own. |
| `/admin/logout` | Clears the admin cookie. |

A bare `/f/<slug>` is served even when the slug does not exist — it is just the shell — which is why knowing a slug does not reveal a title or content.

### Ranges and caching

`/raw` serves a single byte range:

- `bytes=a-b` (clamped to the last byte), `bytes=a-` to the end and `bytes=-N` for the last `N` bytes answer `206` with `Content-Range: bytes <start>-<end>/<size>` and `Accept-Ranges: bytes`;
- a range that starts at or beyond the end answers `416` with `Content-Range: bytes */<size>` and the same `Accept-Ranges`.

A malformed header, another unit, or more than one range is ignored and the whole body is sent as `200` — multi-range requests are deliberately not answered with `multipart/byteranges`. A ranged reply is the identity representation (`/raw` is not compressed), so the offsets count bytes of the file itself.

Every version has a strong `ETag: "v<version id>"`, which changes when a new version is uploaded to the same slug even though the URL does not. `If-None-Match` naming it gets `304` with that `ETag`.

`If-Range` accepts only the exact string: a stale validator, a date (no `Last-Modified` is sent) or anything else makes the server answer the whole current body as `200`, never a `206` spliced from two versions, and never a `416`.

`HEAD /raw/<slug>` is allowed and returns the same status and headers as `GET`, without a body — `206` and `Content-Range` when a range is sent.

### Admin API

Everything below accepts the admin session cookie (master or API key), and `GET /api/admin/files/:id/versions` also accepts a view or edit key.

An API-key session is confined to its own rows: foreign file and directory ids answer `404`, its listings are filtered by `owner_id`, and uploads/imports/creates stamp `owner_id` with its key id; the master session sees everything including `NULL`-owned rows. The opened-recent list and delete routes are API-key-session only (the master has no opened list and answers `403`), and unauthenticated calls answer `401`.

Creating a file (`POST /api/admin/files` itself) and purging (`POST /api/admin/files/:id/purge`) require an admin session specifically; everything else on an existing file — version upload, retitle, delete/restore, both key rotations, and reading the keys — also accepts the edit key. The API-key management endpoints and `GET /api/admin/key` are master-only (`403` for an API-key session).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/admin/files` | List a page of files with their slug, title, filename, size, and version, plus `directory_id`/`directory_slug`/`owner_id` (null for loose files / master-created rows) and `last_viewed_at`/`view_count` (null / 0 when never viewed), as `{ files, total, limit, offset }`. Accepts `?q=` (case-insensitive slug/title/filename match), `?limit=` (default 50, max 200), `?offset=`, `?directory_id=<id>` and `?loose=1`; invalid paging values answer `400`. An API-key session sees only its own rows. |
| `POST /api/admin/files` | Upload a new file. The body is the raw bytes; `Content-Type` sets the MIME type and `X-Filename` names the stored file (default `upload`), and `X-Title`, `X-Slug`, `X-View-Key`, `X-Edit-Key` override the derived values. Add `X-Directory: <dir-slug>` to upload a member of that directory instead (per-file key headers are rejected; an API-key session must own the directory). Sets `owner_id` to the calling API key, or `null` for the master. |
| `GET /api/admin/directories` | List a page of live directories with their slug, title, links, keys, `owner_id`, `file_count`, `last_viewed_at` and `view_count`, as `{ directories, total, limit, offset }`. Accepts `?q=` (case-insensitive title/slug match), `?limit=` (default 50, max 200) and `?offset=`; invalid paging values answer `400`. An API-key session sees only its own directories. |
| `POST /api/admin/directories` | Create a directory from JSON `{"title":"…","slug":"…","view_key":"…","edit_key":"…"}`; only `title` is required and the slug is derived if omitted. Sets `owner_id` to the calling API key, or `null` for the master. |
| `POST /api/admin/directories/import` | Import a zip archive (raw `application/zip` body). `X-Directory: <slug>` adds members to an existing directory (admin or directory edit key; an API-key session must own the directory); `X-Name: <name>` creates a directory (admin only; `409` if the inferred slug is taken). Sets `owner_id` on the new directory/files to the calling API key, or `null` for the master. Answers `201` with `{ directory, files, skipped }`. |
| `GET /api/admin/directories/:id/files` | List a page of one directory's live members, same row shape and paging/filter options as `GET /api/admin/files`; `404` for an unknown directory or one an API-key session does not own. |
| `PATCH /api/admin/directories/:id` | Retitle the directory: `{"title":"…"}`. |
| `DELETE /api/admin/directories/:id` | Soft-delete the directory. |
| `GET /api/admin/directories/:id/keys` | The directory's current view/edit keys and share link. |
| `POST /api/admin/directories/:id/rotate-view` | Issue a new directory view key (or set one with `X-View-Key`). |
| `POST /api/admin/directories/:id/rotate-edit` | Same for the directory edit key. |
| `POST /api/admin/files/:id/versions` | Upload a new version. `X-Expected-Version` must equal the live version number, else `409`. |
| `GET /api/admin/files/:id/versions` | Version history, newest first, including deleted versions. |
| `DELETE /api/admin/files/:id/versions/:n` | Soft-delete one version. The last live version cannot be deleted (`409`). |
| `POST /api/admin/files/:id/versions/:n/restore` | Restore a deleted version. |
| `PATCH /api/admin/files/:id` | Retitle the live version: `{"title":"…"}`. |
| `DELETE /api/admin/files/:id` | Soft-delete the file. Its links stop resolving. |
| `POST /api/admin/files/:id/purge` | Delete the rows and every blob. This is the point where bytes are actually removed. |
| `POST /api/admin/files/:id/rotate-view` | Issue a new view key (or set one with `X-View-Key`). |
| `POST /api/admin/files/:id/rotate-edit` | Same for the edit key. |
| `GET /api/admin/files/:id/keys` | The current view and edit keys; for a directory member, the owning directory's keys plus `directory_id`, `directory_slug` and `url`. |
| `GET /api/admin/key` | The master key, for the reveal/copy box on the admin page. Master only (`403` for an API-key session). |
| `GET /api/admin/stats` | Overview totals as `{ files, directories, versions, storage_bytes, api_keys, recent, viewed_recent, opened_recent, opened_recent_total }`: live-file/directory counts and non-deleted versions of live files, `storage_bytes` as the sum of current live versions' `size`, `api_keys` as `{ total, active, revoked, expired }` for the master or `null` for an API-key session, `recent` as the newest five items `{ kind, name, meta, updated_at, url }` across files and directories ordered by `updated_at` descending (`url` is `/f/<slug>`, `/d/<dir>/<slug>` for a member, or `/admin/directories/<id>`), `viewed_recent` as the five items with `view_count > 0` ordered by `last_viewed_at` descending `{ kind, name, meta, view_count, last_viewed_at, url }`, and `opened_recent` as the five newest `recent_opened` rows for that API key ordered by `opened_at` descending `{ id, kind, name, url, opened_at }` with `opened_recent_total` as that key's full row count, or both `null` for the master. An API-key session's numbers and lists are scoped to its own content; unauthenticated calls answer `401`. |
| `GET /api/admin/opened-recent` | The calling API-key session's full `recent_opened` history, newest first, as `{ entries: [{ id, kind, name, url, opened_at }], total, limit, offset }`. Accepts `?q=` (case-insensitive name or URL substring), `?limit=` (default 50, max 200) and `?offset=`; invalid paging values answer `400`, and `total` follows the filter. Only the caller's own rows are listed. Master session `403`; unauthenticated `401`. |
| `DELETE /api/admin/opened-recent/:id` | Delete one of the calling API-key session's own `recent_opened` rows by `id`; answers `204`. A foreign or unknown id answers `404` without revealing whether it exists, and other keys' rows are untouched. Master session `403`; unauthenticated `401`. |
| `DELETE /api/admin/opened-recent` | Clear every `recent_opened` row for the calling API-key session; answers `204`. Other keys' rows are untouched. Master session `403`; unauthenticated `401`. |
| `GET /api/admin/api-keys` | List every API key (including revoked) as `{ api_keys: [{ id, name, key, created_at, expires_at, revoked_at, last_used_at }] }`. Master only (`403` for an API-key session). |
| `POST /api/admin/api-keys` | Create an API key from JSON `{"name":"alice","expires_at":"2027-12-31T23:59:59.000Z"}` or `{"name":"bob","expires_in_days":7}`; `name` is optional (missing or blank defaults to `unnamed`, trimmed, max 200 characters), `expires_at` is an ISO date-time or `null`/omitted for never, `expires_in_days` is a positive number up to 3650 (10 years) resolved to `now + days` rounded to whole seconds; sending both is `400`. Answers `201` with `{ api_key }`, `400` on invalid input, `409` on a key collision. Master only. |
| `PATCH /api/admin/api-keys/:id` | Update the API key's `name` and/or expiry from JSON: `{"name":"alice-wong"}` (required when present, trimmed, non-empty, max 200 characters; blank answers `400` `Name is required`), `{"expires_at":"2030-01-01T00:00:00.000Z"}` or `{"expires_at":null}` to clear to Never, and/or `{"expires_in_days":7}` (positive, up to 10 years, resolved to `now + days` rounded to whole seconds); sending both a non-null `expires_at` and `expires_in_days` is `400`, as is a body with none of the fields (`Nothing to update`). Answers `200 { api_key }` with the full row, or `404` for an unknown id; revoked and expired keys can be updated. Master only (`403` for an API-key session). |
| `POST /api/admin/api-keys/:id/revoke` | Set `revoked_at` once (idempotent), keeping the row for attribution; answers `200 { api_key }` or `404` for an unknown id. Master only. |
| `POST /api/admin/api-keys/:id/restore` | Clear `revoked_at` to `null` (idempotent on a non-revoked key), leaving the key secret, `created_at`, `last_used_at` and `expires_at` untouched; answers `200 { api_key }` or `404` for an unknown id. Master only. |

