# Private mix review (`/mixing`)

A private listening and feedback area for unreleased Typhoon mixes. It runs in this
Next.js project, but stays separate from the public site and the existing `/admin`.
The website owner is responsible for the integration. The audio owner is responsible for
the mixes and the Drive folder.

- URL: `https://www.typhoon.band/mixing`. It is noindex, no-store and absent from
  sitemap, navigation and hreflang.
- Only **Vercel production** runs it. Vercel previews show "not available", because they
  share production services. Locally it runs only with `MIXING_STORE_DIR`, and uses
  synthetic placeholder tones unless `MIXING_SOURCE=drive`.
- No new services, packages, OAuth scopes or costs. Data goes into a new **private**
  bucket `mix-review` in the existing Supabase project, used through the server-side
  service role only. Audio is read from the already authorised Drive folder.

## Roles

| | Admin (Mika) | Band |
|---|---|---|
| Login | admin password (≥ 20 characters) | separate band password (≥ 16 characters) plus a short name of the member's own choice. The name is a label, **not** proof of identity. |
| Session | 14 days | 30 days |
| Sees | every imported version, all notes and statuses, ratings by name | only versions Mika has shared, one at a time, and band feedback on them. Never statuses, Mika's own notes or ratings, or other admin data. |
| Can | import, share or hide each version, hide everything, set song titles, set note status, export, rotate passwords, end band sessions | play, switch A/B, seek, rate 1–5, add general or timestamped notes (optional category) |

Sessions are random 256-bit tokens. The store keeps only their SHA-256, under a separate
prefix per role, and cookies carry the role prefix. Swapping the prefix cannot raise a
role, because each lookup only searches its own prefix. Cookie: `__Host-tymix` (Secure,
HttpOnly, SameSite=Lax, Path=/). Passwords are hashed with scrypt (N=2¹⁵).

Each session also stores a tag of the password hash it was created with, and every
request compares it with the current hash. A password change therefore ends all older
sessions of that role at once, including a login that raced with the change; deleting
the session files afterwards is only cleanup. At most 200 band sessions can be active;
expired and outdated ones are pruned first, and Mika can end all band sessions.

## Security model

- **Default hidden.** Every imported version starts hidden. A sync never shares anything.
- **A share approves exact contents.** `share/<entryId>.json` stores a fingerprint of the
  version's files (id, size, modification time) and info/QC files. When Mika shares, the
  request must name the fingerprint shown in the admin view (`rev`); if the version
  changed in the meantime the server answers `409`. If a later sync finds a new, removed
  or replaced file in a shared version, the share no longer matches: the band loses the
  version until Mika listens again and re-shares it. The admin view marks it as changed.
  The audio route also refuses (`409`) a file whose size no longer matches the import.
- **Fresh checks per request.** Every band request (catalog, audio range, info, feedback)
  re-reads `share/<entryId>.json` and the session from the private store. A revocation
  works on the **next request**, including direct API and audio URLs. Hidden and unknown
  files both return `404`.
- **Audio.** Audio goes only through `/api/mixing/audio/<opaqueId>`. The server streams
  it from Drive in Range chunks of at most 3 MB each, always as `206`, with headers
  `private, no-store`, `noindex`, `inline` and CORP `same-origin`. The browser never sees
  Drive IDs or paths: ids are HMAC-derived opaque 22-character ids. Version and file
  labels are readable names derived from the MP3 names (e.g. "Musikalischer Mix · Master").
- **Mutations.** Every state-changing request needs: Fetch Metadata `same-origin`, an
  `Origin` equal to the host, the header `x-mix: 1`, a JSON content type, and a body of
  at most 8 KB.
- **Rate limits.** Password checks (login, password change, setup) are limited to 10
  failures per IPv4 address or IPv6 /64 in 15 minutes. Each attempt is counted *before*
  the password is checked, so parallel requests count too; a successful one is removed.
  After 200 failures across all addresses in 15 minutes, an address only gets one try
  (and none after a failure) until the window passes. Every failure is recorded, so the
  cap holds as long as a flood goes on; a login reads only the newest 200 of them, so a
  flood from many addresses does not slow logins down. A distributed attack then gets one
  guess per address, while the band and Mika can still sign in from their own devices;
  existing sessions keep working, and a signed-in admin can still change passwords
  (only the per-address limit applies there). Feedback writes
  are limited to 30 per minute per session and 90 per minute per address; like login
  attempts they are counted before the write, so parallel requests never pass. All counters
  live in the private store, so they hold across serverless instances. Old counter files
  are removed after each admin sync, within a 20-second budget; what is left goes on the
  next sync. Store reads use a
  fresh cache nonce, so a revoked share or ended session is never served from a cache.
  Each server instance keeps the catalog for up to 30 seconds, for band sessions only:
  admin requests always read the stored catalog, so versions from a sync on another
  instance show at once, also right after "Einlesen".
- **Passwords.** Changing either password requires the current admin password. A new
  band password ends all band sessions; a new admin password ends all admin sessions.
- **Setup.** Setup is create-once. `POST /api/mixing/setup` only works with the private
  setup token: the repo holds just its SHA-256, in `src/lib/mixing/setup-digest.ts`. Once
  a configuration exists, the call returns `409`. The Drive folder ID goes in the request
  body and is stored only in the private bucket, never in git.
- **Imported content.** The importer reads only MP3 files and small info/QC text files
  inside the "Mixing & Mastering" folder of the configured root. If that folder is
  missing, the sync stops; the root itself is never read in its place. Inside an entry
  folder only the listening subfolders `Vergleich`, `Hörkopien`/`Hoerkopien` and per-song
  folders (`02`, `07A`) are read, one level deep, at most 12 (more marks the import
  incomplete); any other subfolder is skipped unlisted. Notes about skipped folders give
  only a count, never a folder name. It never reads WAV/premaster files, raw recordings, the
  raw-data folder or Google Docs. Info texts are sanitised before display: URLs, paths
  and ID-like tokens are removed, and headings never show source file names.
- **Feedback order.** Each feedback event gets a strictly increasing time, so the latest
  rating and the latest note status always win, even within one millisecond.
- **Admin feedback.** Mika's own notes and ratings are visible only in the admin view;
  the band's average never includes them.
- **No outbound messages.** Comments never trigger emails, T3 messages or mix changes.
- **Known limit: Drive link sharing.** The server reads the folder through its existing
  link sharing (no OAuth, no new rights). Shares and revocations here control only what
  this site serves. Anyone who has the Drive link itself can open every file in the
  folder directly, hidden versions included. Closing that needs a decision by Mika: end
  the folder's link sharing and give the site its own read access (a credential), or copy
  the shared MP3s into the private bucket. The admin view states this limit under
  "Grenze dieser Freigaben".

## Content model

The importer walks the following structure:

```
Mixing & Mastering/
  <NN[A|B]> – <name>/              song (folder name is shown; Mika can set a title)
    [Take A – …/ | Take B – …/]    takes, shown as separate tabs
      V<nn> – <label>/             own version → entry
        [Vergleich/ | Hörkopien/ | 07A/]  listening subfolders, read one level deep
      T3-<X> …/                    T3 candidate → entry
      Hörvergleich …/              listening comparison → entry
    <loose A/B comparison MP3s>    → "Vergleichsdateien" entry
  Typhoon-Hörindex-YYYY-MM-DD.md   newest index marks the current version per song/take
```

Within an entry, roles come from the file names:

- `…-Vergleich` and `gleich-laut` files are loudness-matched (**Pegelgleich**).
- `…-Master` / `Hoerkopie` / `Rohmix` files are the original (**Original**).
- Short solo files are extras.

The player switches between Pegelgleich and Original. When a file is missing, it falls
back to the other one and says so. LUFS values come from `*-QC.json` when present.

Each sync adds new folders and files in the admin view, hidden. Admins can re-read the
folder at any time with "Ordner neu einlesen". An automatic re-read also runs when an
admin opens the page and the last import is older than 15 minutes.

The folder listing comes from the Drive folder page, where it is a JavaScript string
holding JSON. All of its escapes are undone in one pass (`\xNN`, doubled backslashes, the
JSON's own `\u0026` for `&`, line continuations), so names like "Mixing & Mastering"
match. A malformed escape makes the listing unreadable rather than changing a name.

If a sync fails, the admin sees a fixed cause and the server log gets a fixed class
(`folder-missing`, `drive`, `storage`, `unknown`), never an id, a file name or an error
text from outside. Only Drive and folder failures promise that the previous state is
kept, because they happen before anything is saved. Once the new catalog is saved, the
sync reports success even if the follow-up share check fails; the band side checks every
share against the current contents on each request anyway.

## Production mixes (separate folder)

Finished production mixes live in their own Drive folder, outside the main folder. The
admin names it once. Its ID is kept only in the private store (`config/production.json`):
it never goes into git, a response or a log line.

```
POST /api/mixing/admin/production    admin session, same origin, header x-mix: 1
{ "folder": "<Drive folder link or ID>", "archiveDate": "TT.MM" }
```

- `archiveDate` is the recording day of the main folder. Sets from that day join the song
  with the same number there. Sets from other days become their own song, labelled
  "<title> · Aufnahme TT.MM.".
- Set `archiveDate` once. A group stays with the song it was first placed in, because
  feedback belongs to a song: changing the date later only affects sets imported for the
  first time.
- The main import may miss a song: Drive lists the main folder only in part (then any
  song may be missing), or a song folder that was never imported cannot be read (then
  only that song). A song folder that cannot be read and now carries another number
  than its kept state counts as missing under its new number, and its kept state is not
  matched by its old number. A group that was already placed in a song that may be missing stays
  under the same song ID (shown with only its production take until the song is listed
  again), so its entries, shares and notes stay attached. A set of the recording day that
  was never placed and whose song may be missing waits with a warning ("wartet auf die
  vollständige Songliste") instead of becoming a song of its own. Sets of other numbers
  are not held up by an unreadable song.
- Entry IDs include the set folder, its day and number, and the song the group sits in.
  Renaming a set to another day or number (or losing its song) makes its variants new,
  hidden entries: the band needs a new share, and earlier feedback stays with the old
  entries in the store. This holds while the set waits or cannot be read, and while the
  production folder is listed only in part, too: a renamed set never keeps its old group.
- `GET` returns only `{ configured, archiveDate }`.
- `{ "folder": null }` removes the setting. The next import then drops the group; its
  feedback stays in the store.
- The folder must be readable by link, like the main folder. The route checks this
  before saving. Nothing is ever written to Drive.

The import reads one level of recording sets:

```
<production folder>/
  TT.MM – NN <title>/                          one recording set: day, song number, title
    Hörmix – <variant> – <title> V<n>.mp3      listening copy → the entry's main file
    Master – <variant> – <title> V<n>.wav      must exist with a size; never read or streamed
    V<n>-Info.txt                              exactly one; method notes
    V<n>-Aenderungsbericht.txt                 optional; change report, shown below the notes
    Vergleich/
      …-V<n>[-<variant>]-gleich-laut.mp3       loudness-matched copy of that variant
      <other MP3s>                             one "Hörvergleich" entry
    <everything else>                          ignored (premasters, settings, stems, sessions)
```

The variant part may be missing. The earlier scheme is still understood: a listening copy
`…-V<n>[-<variant>]-Hoerkopie.mp3` next to `…-V<n>[-<variant>]-Master.wav`. A listening copy
and a master belong together when version and variant match, whatever the scheme.

**Completeness gate.** A version is imported only when all of these hold:

- its listening copy (an MP3 with a size), its master (with a size) and exactly one
  info file are present, and the info file is not empty;
- there is at most one change report, and it is not empty;
- no other listening copy has the same version and variant.

Files are counted by name first, so an empty duplicate of `V1-Info.txt` still blocks the
version.

Anything else is skipped and counted in a warning ("unvollständige Fassung(en)
übersprungen"), so a set that is still being written never shows up half-done. The next
"Ordner neu einlesen" picks it up once it is complete. Set folders that don't match
`TT.MM – NN <title>` are skipped with a warning, and so are sets with more than one
`Vergleich` folder.

Each variant becomes its own entry:

- A variant keeps the name from its file: "V1 Originalorgel", "V1 ohne Orgel" or
  "V1 neue Orgel" in the placeholder.
- A version without a variant name is "V1". When an "ohne Orgel" variant sits next to
  it, it is called "V1 mit Orgel".
- The plain level-matched copy (`…-V1-gleich-laut.mp3`) belongs to the one variant with
  the usual organ ("mit Orgel", "Originalorgel" or no variant name).
- The "Hörvergleich" entry never carries an unfinished version. A version counts as part
  of this set as soon as any of its files is there: listening copy, master, premaster,
  info or change report. A level-matched copy of such a version that no entry took, and
  any file naming a version that was skipped, has no entry yet, or has a variant with
  only a master or premaster so far ("…-gegen-V2-…"), are held back with a warning.
  Variants are told apart exactly as for the entries: "Originalorgel" and a version
  without a variant name are two variants here as well.
- Labels read "Produktionsmix V1 · Aufnahme TT.MM. · …". The type badge names only
  what the file is called ("Hörmix (MP3)" or "Hörkopie (MP3)").

In the song, these entries form a "Produktionsmix" take. It is preselected and sits in
front of the earlier versions, which appear as "Bisherige Versionen". The import never
touches earlier versions, their IDs, shares, ratings or notes. New entries stay hidden
from the band until the admin shares each one, as everywhere else.

If the production folder or one set cannot be read, or Drive lists it only in part, that
part keeps its previous state (a set only while its day and number are unchanged, also
when the part of the listing that did arrive shows it renamed) and nothing new is taken
from it; the admin sees a warning.
The main import is unaffected either way.

## Feedback and export

Feedback is an append-only event log per song (`fb/<songId>/<seq>.json`): notes,
ratings and status changes, where the latest event wins. `seq` is a gap-free number
taken with a create-only write (on a clash the writer reads the list again and takes
the next one), so every server instance sees the same order and the event stored
last always counts, whatever the clocks say. The admin page and the rating stars send
quick repeated clicks one after another, so the last click is what stays. (This file
format came before the first release; a local test store from an older build of this
branch shows no feedback and can simply be deleted.) Notes store the name, time,
version, position in seconds, category and loudness mode.

Statuses are `offen`, `akzeptiert`, `abgelehnt` and `erledigt`. "Notizen & Export"
downloads **only accepted** notes as Markdown or CSV, with song, take, version,
timestamp, category, verbatim text, name and date. The CSV is guarded against formula
injection.

## Setup (production, once)

1. Deploy main. The first request needs nothing else: the bucket is created privately on
   setup.
2. From a private machine, send `POST https://www.typhoon.band/api/mixing/setup` with:
   - header `Authorization: Bearer <setup token>`;
   - JSON body `{ "adminPassword", "bandPassword", "root": "<Drive folder id>" }`.

   Keep the token, the passwords and the folder ID in a private note, never in git or
   chat logs.
3. Log in as admin. The first import runs automatically. Check versions and names, then
   share individual versions.

To rotate the setup token, replace the digest in `setup-digest.ts` (setup is closed
anyway once configured). To reset everything, delete the `mix-review` bucket in the
Supabase dashboard; this deletes all feedback.

## Local run (placeholder audio)

```bash
export MIXING_STORE_DIR=.mixing-data          # git-ignored
export MIXING_SETUP_TOKEN_SHA256=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
npm run build && npm start
curl -X POST localhost:3000/api/mixing/setup -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"adminPassword":"…","bandPassword":"…"}'
```

Tests:

- `node --test tests/mixing-unit.test.mjs tests/mixing-production.test.mjs` runs the unit
  tests (Node 24).
- `bash tests/mixing-local-check.sh` runs after `npm run build` and needs nothing else.
  It starts a throw-away local server with placeholder audio and runs two test files:
  - `tests/mixing-e2e.mjs`: admin, band and anonymous clients, then the same again after
    a restart.
  - `tests/mixing-ui.mjs`: a headless browser at phone, iPad and desktop widths, covering
    A/B switching, notes and revocation. It installs `playwright-core` into the work
    folder. `PW_ENGINES="chromium webkit"` adds WebKit. Playwright's WebKit build for
    Windows cannot play any audio (it fails even on a local WAV), so there the test
    first checks the engine and reports the playback steps as `skip`. Chromium must
    always play; playback on iPhone and iPad still needs a short check on a real device.

  Both test files refuse to run against non-localhost URLs.

## Files

| | |
|---|---|
| `src/app/mixing/` | page, layout (noindex, own root layout), UI components, `mixing.css` |
| `src/app/api/mixing/` | `session`, `catalog`, `audio/[fileId]`, `info/[entryId]`, `feedback`, `setup`, `admin/{share,sync,notes,export,song,access,production}` |
| `src/lib/mixing/` | access/sessions, store (file, memory, Supabase), Drive and placeholder sources, importer, production-mix import (`production.ts`), catalog, feedback, views, HTTP guards |
| `src/middleware.ts` | passes `/mixing` through without locale redirect; adds noindex and no-store headers |
