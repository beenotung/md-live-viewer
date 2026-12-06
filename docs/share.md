# Sharing files with md-share

`md-share` is the file-host binary that ships with this package: a key-gated host for documents you hand out as links. It serves the same client renderer as `md-view`, but in `files` mode — one file per slug, no folder browser, and every read needs a key. Uploads are admin-only, and each file gets its own view key and edit key. It needs Node.js 22.13 or newer (or 23.4+), because it uses the built-in `node:sqlite` store.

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

The first run creates the data directory and prints the admin key:

```
md-share v1.9.0
  url:     http://localhost:8138/
  data:    /home/user/md-share
server ready.
admin key: a_x1Y2...
  (generated /home/user/md-share/admin-key, mode 0600)
```

`--data-dir` defaults to `<cwd>/data`, and `~` is expanded. Later runs print nothing about the key; it is always the contents of `<data>/admin-key`. Open the printed URL, paste the key into the box, and you land on `/admin`.

`md-share --help` lists every option. Long options accept both `--port 8200` and `--port=8200`; if the default port is busy the server falls back to a free one, while an explicitly requested port that is busy is an error.

## Share a file

On `/admin`, drop a file on the page (or choose one), set a title or slug if you want, and upload it. The file page then offers a view link and an edit link.

Drop or choose several files at once and each becomes its own file — the title/slug panel is skipped, every slug is inferred (so a collision gets `-2`, `-3`), and every file gets fresh keys. They upload one after another, and the results list each link; a file that fails (`413` too large, a network drop) is reported under its own name and the rest still upload.

The **view key** is the read-only link: whoever has it can read that file and its versions, nothing else. The **edit key** can also upload a new version, retitle, delete the file, delete and restore versions, and rotate either key.

Send the view link to readers. The edit link is a management credential — anyone holding it can replace or delete what you shared — so keep it for a collaborator and never paste it into a chat room or a public channel.

### Titles and slugs

Title precedence for a markdown upload: the title you type in the form, front matter `title:`, the first `# H1` outside a code fence, the filename without its extension, then the filename itself. Non-markdown uploads skip the middle two, and inline markdown in a derived title is stripped so a heading reads as plain text in the page title.

The slug is inferred from the filename — extension dropped, lower-cased, runs of other characters replaced with `-`, leading and trailing dashes trimmed, capped at 64 characters — and a taken slug gets `-2`, `-3` and so on up to `-50`, then a random suffix. The form pre-fills that inferred slug, so leaving it alone lets the server disambiguate; a slug you type yourself is used as given and collides with `409`. Slugs are 1-64 URL-safe characters (`A-Z`, `a-z`, `0-9`, `_`, `-`), and a file's slug is fixed once it exists — retitling does not change the URL.

A file is addressed by its slug and has no siblings, so relative links and images inside a markdown upload cannot resolve.

## Replace, restore and delete a file

**Replace** — upload a new version of the same file. The URL does not change, and the old version stays in the history, numbered.

**Restore** — a deleted version keeps its bytes and can be restored from the version history until the file is purged.

**Delete** — soft-deletes the file: its links stop resolving, but the rows and bytes are still there.

**Purge** — deletes the rows and every blob. This is the only step where the bytes leave the disk, and it cannot be undone.

### Versions

The first upload is version 1; every later upload of the same file becomes `max(all versions) + 1`, and deleted versions still count, so a number is never reused. The live version is the highest number that is not deleted, so deleting the newest one falls back to the previous live version; the file list shows its size and number.

New-version uploads use optimistic locking: send `X-Expected-Version` with the version you are updating, and if someone else uploaded in the meantime the server answers `409` with the current version instead of silently overwriting their work.

## Keys

| Credential | Format | Where it comes from | What it allows |
| --- | --- | --- | --- |
| Admin key | `a_…` | `<data>/admin-key`, printed on first run | Everything: the admin page, uploads, purge, key rotation, and reading any file. |
| View key | `v_…` | Generated per file at upload, or issued in the file page's link dialog | Read the file and its versions. No writes. |
| Edit key | `e_…` | Generated per file at upload, or issued in the link dialog | Read, upload a new version, retitle, delete the file, delete and restore versions, and rotate either key. |

Keys are stored in the database as-is, not hashed, and the link dialog shows them; treat the data directory, and any backup of it, as a secret.

Rotate a file's view or edit key from the link dialog on its page. Rotating a file key invalidates the cookies minted from the old one, because the cookie records which key it was redeemed with. An **edit-key** page also shows the editing controls; a view key cannot write.

The admin key is a login: paste it into the box at `/` and you land on `/admin`. The key box on any share page accepts it too and buys the same session, so the master key never has to travel in a URL.

### Rotating the admin key

If you have only lost track of it, there is nothing to recover: the key is the file, so `cat <data>/admin-key` prints it, and with an admin session `GET /api/admin/key` returns the same value.

To issue a new one, move the file aside — `mv <data>/admin-key <data>/admin-key.old` — rather than deleting it, which leaves a way back to the old key, then restart `md-share`. The server reads `<data>/admin-key` once at startup and keeps it in memory, so only a restart picks up a change; with no file to read, it generates one, writes it with mode `0600` and prints it once, exactly as on first run. The same steps recover a key file that is gone, and for the same reason: an existing, non-empty key file is never overwritten on startup, so a missing or empty one is what triggers generation, and moving the file aside is how you get there. The value is opaque: any string you write into the file yourself is accepted too (it is `.trim()`ed and compared byte-for-byte). The rate limiter does not need to be cleared for this.

The `ms_admin` cookie is signed with `<data>/cookie-secret` and records only `role` and `exp`, not which key it was redeemed with, so rotating the admin key leaves existing admin sessions working: a cookie minted before the rotation still opens `/admin` and still reads the new key at `GET /api/admin/key`. To end them, replace `<data>/cookie-secret` and restart, which invalidates every session, per-file cookies included.

## Keep it running

```
data/
  db.sqlite3         slugs, keys and version metadata (WAL mode, 0600)
  admin-key          the master key, 0600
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

`X-Forwarded-Proto` is what marks cookies `Secure` when TLS terminates at the proxy, and `Host` is what the generated OpenGraph URL is built from. The address headers are believed only when the immediate peer is loopback or on a private, link-local or unique-local network — which covers a proxy on this host or on a container network with no configuration — and a public peer is never believed. `Forwarded` and `X-Real-IP` win over `X-Forwarded-For`, and only the **rightmost** XFF hop is read: `$proxy_add_x_forwarded_for` appends, so a value the client sent itself sits on the left. Caddy has no default body limit and sets `Host`, `X-Forwarded-Proto` and `X-Forwarded-For` for you, so a plain `reverse_proxy 127.0.0.1:8138` is enough there.

## Limits and safety

- **Upload size** — 50 MB by default, configurable with `--max-upload`. A larger body gets `413` with a JSON error; if the client declared `Content-Length` the request is rejected before reading, otherwise the stream is aborted at the limit and the temp file is removed.
- **Preview size** — markdown, PDF, images, audio, and video get their built-in viewer. Anything else is probed: up to 25 MB the server sniffs the head for binary content and shows text or a download card; above 25 MB it skips the probe and shows the download card.
- **Active content** — HTML, SVG, and XML are served from `/raw/...` as `text/plain` with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`, so they cannot execute in the app's origin. Binaries are attachments too.

Ten consecutive wrong keys from one client address block that entry point for 3 minutes: `POST /admin/login`, `POST /api/view-key`, `/f/<slug>?key=`, and `Authorization: Bearer` on `/api/files/...` and `/raw/...`. The answer is `429` with `Retry-After` set to the seconds actually left; a correct key clears the count, a key that is valid for another file is a permission failure rather than a guess, the window is not extended by later failures, and attempts that arrive while blocked are not counted. The client address is the proxy's word for it when the immediate peer is a local or private address — a public peer is never believed — and IPv6 clients are bucketed by their /64. Counters are in memory and per process.

## Driving it from a script

The commands below assume the instance from "Start it" — `http://localhost:8138` with `--data-dir ~/md-share`. `jar` is a cookie file curl writes once and reads back with `-b`, and `-D-` prints the response headers.

The admin API wants that **session cookie**, not `Authorization: Bearer <admin key>`: a bearer admin key is `401` on `/api/admin/...`, because those routes read only the cookie. A bearer key is for `/api/files/...` and `/raw/...`, and there it has to be a key of that file; the admin cookie works on those routes as well.

**Get an admin session.** A `302` with `Location: /admin` means the key was accepted; `401` is a wrong key, `429` a rate-limited login.

```bash
curl -s -c jar -X POST --data-urlencode "key=$(cat ~/md-share/admin-key)" -o /dev/null -D- http://localhost:8138/admin/login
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

`id` is the handle for every later admin call on this file, and `slug` is the public path segment. `url` and `share_url` are paths on this server, with `share_url` carrying the view key as a percent-encoded `?key=`, so add the base URL before sending one to anyone. `view_key` and `edit_key` are the credentials, `version` is the live version, and `viewer` is the renderer the client picks: `markdown`, `text`, `pdf`, `image`, `audio`, `video` or `download`.

**List files.** One row per live file, newest `updated_at` first:

```bash
curl -s -b jar http://localhost:8138/api/admin/files
```

```
[{"id":1,"slug":"notes","title":"Probe notes","filename":"notes.md","mime_type":"text/markdown","viewer":"markdown","size":60,"version":1,"total_size":60,"version_count":1,"updated_at":"2026-12-06T17:44:53.761Z","share_expires_at":null,"view_key":"v_eKGtK32ppVP01mbIcnXe","edit_key":"e_F74SFiT0gqmiSZrT8M_R"}]
```

`title`, `filename`, `mime_type`, `size`, `version` and `viewer` describe the live version; `total_size` and `version_count` add up the live versions only, deleted ones excluded; `share_expires_at` is `null` because this server sets no expiry; `view_key` and `edit_key` are the current keys, which makes this list the way to recover a key you lost from the URL.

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

Handled `/api/...` errors are JSON — `{"error":"..."}`, `Content-Type: application/json; charset=utf-8` — and the stale-version `409` adds `current_version`. `/raw/...` answers plain text: `Not found`, `Unauthorized`, `Too many wrong keys`. A rate-limited `POST /admin/login` is plain text too, while its `401` is the HTML login page. A throw that escapes a handler is bare text, not JSON: `500 Internal server error`, or `400 Bad request` for an unparsable `Host`.

| Status | What causes it here | What to do |
| --- | --- | --- |
| `400` | A malformed request rather than a permission problem: `X-Slug` is not 1-64 URL-safe characters, a supplied `X-View-Key` or `X-Edit-Key` is under 8 or over 128 characters or uses characters other than letters, digits, `-` and `_`, the upload is empty, a version upload has no `X-Expected-Version`, or a `PATCH` body is not JSON or carries no title. | Fix the request; repeating it unchanged repeats the answer. |
| `401` | No admin cookie on `/api/admin/...`; neither a cookie nor a bearer key on `/api/files/...` or `/raw/...`; or a key that is valid for a **different** file. | Send the admin cookie for admin routes and the file's own key for the rest. A key for another file is a permission failure, not a guess, so it does not count toward the rate limit. |
| `404` | Unknown slug, deleted file, or unknown or deleted version, on `/api/files/...` and `/raw/...`; also an unknown key at `/api/view-key` and `/f/<slug>?key=`. | Stop retrying and list the files to confirm the slug. A deleted file never resolves again; only its bytes remain, until it is purged. |
| `409` | **Slug or key already taken** — you supplied a value another file already owns: `Slug already in use` or `Key already in use` at upload, `View key already in use` at `rotate-view` (a taken key at `rotate-edit` is the `500` below).<br>**Stale `X-Expected-Version`** — `{"error":"Version conflict","current_version":2}`.<br>**Last live version** — deleting it would leave the file with nothing to serve. | Taken: choose another value, or omit the header and let the server pick a free slug or a random key.<br>Stale: re-fetch and retry with `current_version` (see "Upload a new version").<br>Last version: delete the file instead of the version. |
| `413` | The body is over `--max-upload` (50 MB by default), or a form or `PATCH` body is over 4 KB. | Send less, or raise both `--max-upload` and the proxy's body limit. |
| `416` | `Range` starts at or beyond the end of the file. The reply carries `Content-Range: bytes */<size>` and no body. | Read the size from `Content-Range` and retry without `Range`, or with a range inside the file. |
| `429` | Ten consecutive wrong keys from one address against one entry point — `/admin/login`, `/api/view-key`, `/f/<slug>?key=`, or bearer keys on `/api/files/...` and `/raw/...`. `Retry-After` holds the seconds left. | Wait out `Retry-After` and retry. Only the entry point you hammered is blocked, and a key that is valid for another file does not count. |
| `500` | Something failed on the server, such as a database or disk error, or a uniqueness collision the route does not map — today `rotate-edit` with another file's `X-Edit-Key`. | Retry once; if it repeats, read the server's stderr line (`METHOD /path 500: message`), because the body deliberately hides it. |

## Appendix: the HTTP surface

`?key=` is read only on `/f/...`; `/raw/...` and `/api/files/...` take the per-file cookie or `Authorization: Bearer <key>`; `POST /api/view-key` mints that cookie from the key prompt, and `POST /admin/login` mints the admin session. `/api/...` answers `{"error":"…"}` (an uncaught throw is the exception: plain text); `/raw/...` answers plain text (`404 Not found`, `401 Unauthorized`), as does a rate-limited login; the HTML pages answer HTML. A caller should handle `400` (malformed request, header, slug or key), `401` (no session or key for this file), `404` (unknown slug or version), `409` (slug or key taken, or a stale `X-Expected-Version`), `413` (over `--max-upload`), `416` (range past the end), `429` (rate limited) and `500` (disk or database failure).

| URL | What it does |
| --- | --- |
| `/f/<slug>` | The HTML shell, with no file content and no OpenGraph tags. The client fetches the JSON; without a credential it gets `401` and shows the key prompt. |
| `/f/<slug>?key=<key>` | Redeems a view or edit key: sets the per-file cookie and serves the shell with OpenGraph tags, so a chat client can unfurl the title. The client then rewrites the address bar to `/f/<slug>`. An unknown key is `404`. |
| `/f/<slug>?version=N` | The same page pinned to version `N`. Combine with `&key=` for a link that works without a cookie. |
| `/raw/<slug>[?version=N]` | The bytes, for downloads and embeds. Requires a cookie or `Authorization: Bearer`. |
| `/api/files/<slug>[?version=N]` | JSON for the client: metadata, plus `content` for markdown and text. Requires a cookie or `Authorization: Bearer`. |
| `/api/config` | `{"mode":"files","brand":"<brand>"}` — no key; the page reads it first. |
| `/api/view-key` | `POST key=<key>` from the key prompt. A file key sets the per-file cookie and returns the slug; the admin key sets an admin session. |
| `/admin` | Admin page: upload, file list, and link handling. Redirects to `/` without a session. |
| `/admin/logout` | Clears the admin cookie. |

A bare `/f/<slug>` is served even when the slug does not exist — it is just the shell — which is why knowing a slug does not reveal a title or content.

### Ranges and caching

`/raw` serves a single byte range. `bytes=a-b` (clamped to the last byte), `bytes=a-` to the end and `bytes=-N` for the last `N` bytes answer `206` with `Content-Range: bytes <start>-<end>/<size>` and `Accept-Ranges: bytes`; a range that starts at or beyond the end answers `416` with `Content-Range: bytes */<size>` and the same `Accept-Ranges`. A malformed header, another unit, or more than one range is ignored and the whole body is sent as `200` — multi-range requests are deliberately not answered with `multipart/byteranges`. A ranged reply is the identity representation (`/raw` is not compressed), so the offsets count bytes of the file itself.

Every version has a strong `ETag: "v<version id>"`, which changes when a new version is uploaded to the same slug even though the URL does not. `If-None-Match` naming it gets `304` with that `ETag`. `If-Range` accepts only the exact string: a stale validator, a date (no `Last-Modified` is sent) or anything else makes the server answer the whole current body as `200`, never a `206` spliced from two versions, and never a `416`.

`HEAD /raw/<slug>` is allowed and returns the same status and headers as `GET`, without a body — `206` and `Content-Range` when a range is sent.

### Admin API

Everything below accepts the admin session cookie, and `GET /api/admin/files/:id/versions` also accepts a view or edit key. Creating a file (`POST /api/admin/files` itself) and purging (`POST /api/admin/files/:id/purge`) require the admin key specifically; everything else on an existing file — version upload, retitle, delete/restore, both key rotations, and reading the keys — also accepts the edit key.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/admin/files` | List files with their slug, title, filename, size, and version. |
| `POST /api/admin/files` | Upload a new file. The body is the raw bytes; `Content-Type` sets the MIME type and `X-Filename` names the stored file (default `upload`), and `X-Title`, `X-Slug`, `X-View-Key`, `X-Edit-Key` override the derived values. |
| `POST /api/admin/files/:id/versions` | Upload a new version. `X-Expected-Version` must equal the live version number, else `409`. |
| `GET /api/admin/files/:id/versions` | Version history, newest first, including deleted versions. |
| `DELETE /api/admin/files/:id/versions/:n` | Soft-delete one version. The last live version cannot be deleted (`409`). |
| `POST /api/admin/files/:id/versions/:n/restore` | Restore a deleted version. |
| `PATCH /api/admin/files/:id` | Retitle the live version: `{"title":"…"}`. |
| `DELETE /api/admin/files/:id` | Soft-delete the file. Its links stop resolving. |
| `POST /api/admin/files/:id/purge` | Delete the rows and every blob. This is the point where bytes are actually removed. |
| `POST /api/admin/files/:id/rotate-view` | Issue a new view key (or set one with `X-View-Key`). |
| `POST /api/admin/files/:id/rotate-edit` | Same for the edit key. |
| `GET /api/admin/files/:id/keys` | The current view and edit keys. |
| `GET /api/admin/key` | The admin key, for the reveal/copy box on the admin page. |

