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
| Can | import, share or hide each version and, separately, its tracks; hide everything, set song titles, set note status, export, rotate passwords, end band sessions | play, switch A/B, seek, rate 1–5, add general or timestamped notes (optional category); where Mika shared a version's tracks, use the multitrack player |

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
- **A file replaced in the folder is refused at once.** A file can be replaced in Drive
  under the same name and size before the next sync. The listed time does not reveal
  that: for files uploaded from a synced folder it is the file's own time, minutes or
  hours before the upload. So the download's own `Last-Modified` is bound to the
  imported file (`bind/<hash>.json`, created once) the first time it is fetched: when
  Mika listens, at the latest when the version or its tracks are shared (the share
  route then checks every file with a one-byte request). Every later fetch must bring
  the same `Last-Modified`, otherwise the audio route answers `409` and a share is
  refused. A missing `Last-Modified` counts as changed. A band member's fetch never
  creates a binding: a file without one is refused with `409` until Mika has listened
  to it or shared it again. A share stored before source bindings existed (no `bound`
  mark) is not valid at all: the band does not see the version, and Mika sees it as
  "changed" until sharing it again (which binds the files first). So Mika's listening
  can never bind a replaced file under an old approval. After "Ordner neu
  einlesen" the file is a new file (new fingerprint), hidden for the band until Mika
  shares again. Known limit: a replacement with exactly the same size and the same
  `Last-Modified` cannot be told apart without the Drive API, which is not used.
  Every audio answer carries a short tag of the imported file (`X-Mix-File`); the
  multitrack player refuses to mix chunks with different tags.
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

## Tracks ("Spuren"): multitrack player

A version can bring its separately exported tracks. The band and Mika then hear them
together, sample-exact, and may mute, solo, set a level per track, pan, set a total
listening level and reset. They can also switch A/B to the unchanged stereo master.
Nothing is ever mixed down on the server, and no track is made up: only files the
audio owner exported and named in a manifest are offered.

### What the audio owner delivers

The tracks go in a folder `Spuren` (or `Stems`) in the version folder, or in its
per-song folder for a multi-song candidate (`T3-X …/07/Spuren`). The folder holds:

- **One MP3 listening copy per track**, at most 16 MB each and 200 MB together, at most
  24 tracks. All of them must come from **one export pass of the same session**: the
  same start (bar 1, including any pre-roll), the same length to the sample, and the
  same sample rate. They must also share one encoder with the same settings, for
  example LAME at 128–192 kbit/s CBR, with no normalising or trimming afterwards.
  Mono tracks may stay mono.
- **Post-fader, as in the mix.** Each track is exported with the mix's own fader, pan
  and inserts, so that the sum of all tracks is the premaster (the mix before the
  master bus). If bus compression or a limiter sits on the master, the sum is **not**
  exactly the master; the manifest says `"summe": "premaster"`, and the player says so.
- **`Spuren.json`**, the manifest. Only files it names are read:

```json
{
  "format": "typhoon-spuren-1",
  "song": "07",
  "take": "",
  "fassung": "T3-X",
  "summe": "premaster",
  "abtastrate": 48000,
  "dauer": 201.235,
  "master": "Song-07-T3-X-Hoerkopie.mp3",
  "spuren": [
    { "datei": "01-Gesang.mp3", "name": "Gesang", "gruppe": "Gesang" },
    { "datei": "02-Blaeser.mp3", "name": "Bläser", "gruppe": "Bläser" }
  ]
}
```

| Field | Meaning |
|---|---|
| `song`, `take`, `fassung` | Must match the folder the manifest lies in (song code, take letter or `""`, version code `V02` / `T3-X`). A manifest that names another version is ignored, with a warning in the admin view. |
| `summe` | `premaster` (tracks add up to the mix before mastering) or `master` |
| `abtastrate` | 32000, 44100 or 48000 Hz, the same for every file |
| `dauer` | Length in seconds (1–1200); the player checks it against the files |
| `master` | Optional: file name of the version's stereo master in the same version (or per-song) folder, for A/B. Missing means A/B is off. |
| `spuren[]` | `datei` (an MP3 in the `Spuren` folder), `name` (shown, at most 60 characters), `gruppe` (one of Gesang, Backing, Bläser, Bass, Gitarre, Keys, Drums, Percussion, Sonstiges) |

A track `name` is a short musical label ("Gesang Lead", "Bläser 2", "Bass (DI)"):
letters, digits, spaces and `. , & + ( ) ' – -`, no slashes, no file names (no
`.mp3`, `.wav`, `.json` …) and no id-like or very long tokens (20 or more letters
and digits in a row). Names must differ (case ignored), and so must files.

If a named file is missing, too big or not an MP3, the version gets **no** tracks, and
the admin view shows the reason without any file names. Nothing is guessed: a second
`Spuren`/`Stems` folder for the same version, a second `Spuren.json`, or two files
whose names differ only in case also mean no tracks. If two files could be the
`master`, the tracks stay but A/B is off. Other files in the folder, such as WAVs,
sessions and notes, are never read.

### Access

- Tracks are files of their version and inherit nothing from it. The band gets them
  only when Mika shares the **tracks separately**, after sharing the version
  ("Spuren freigeben"). `share/<entryId>.stems.json` holds the fingerprint of the
  manifest and every track file (`stemsSig`). It also holds the signature and time of
  the version share it was given under.
- The tracks share is valid only while the version share it was given under is still
  the same share. Revoking or re-sharing the version, or hiding all, deletes it, so the
  band has to be given the tracks again. A changed track or manifest hides the tracks
  again (admin view: "Spuren seit der Freigabe geändert"), while the stereo version
  stays shared.
- `POST /api/mixing/admin/share` with `{entryId, stems: true, stemsRev}` shares the
  tracks: `409` if the version is not shared or the tracks changed. `{entryId,
  stems: false}` hides them. The audio route checks, on every range request of a track,
  the tracks share; for any other file it checks the version share. Hidden and unknown
  both answer `404`.
- Notes written in the multitrack player (mode `stems`) remember which tracks they
  were about. The band sees them only while exactly those tracks are shared; a band
  member cannot add one while the tracks are hidden (`404`). Mika always sees them.
  An open page reads the notes again whenever the shares it sees change, so such a
  note also disappears without a reload.
- An open page asks for the catalog again every 45 seconds while it is visible, and
  when it comes back into view. If the tracks were withdrawn or changed, or the version
  or its tracks were hidden and shared again in between, the player stops, drops what
  it loaded and says so. A start that still waits for the player code belongs to the
  version and tracks it was asked for: if they change or are withdrawn meanwhile, it
  is dropped with the same notice and never begins later, also not after a new share.
  If the version that plays in stereo is withdrawn, it stops and the next shared
  version is loaded without playing.
- The multitrack player also asks the server itself, independent of the page and also
  in a hidden tab: playback (play, resume, a jump) starts only with a yes from the last
  15 seconds, and while it plays it asks again every 12 seconds. Only an answer for a
  track counts (for a band member the server checks the version and its tracks share).
  Every track answer also names the release it was given under (`X-Mix-Gen`: the same
  opaque value as the catalog's `stems.gen`, from the version's files, the tracks and,
  for a band member, the times of both shares). Any other value than the one the player
  was opened with ends it: a new import, a replaced master or track, or a hide and
  re-share in between, also when the first track itself stayed the same. A yes counts
  from when it was asked, not when it arrived; a check without an answer after 8
  seconds counts as none. A refusal ends the player; without any answer for 90 seconds
  (no connection) it pauses and says why, and a start that gets no answer after three
  tries does the same.
- The stereo player has the same kind of value per version (`gen` in the catalog). It
  remembers each loaded file together with that value. When it changes for a version
  (new import, or for a band member a hide and re-share between two catalog reads), the
  audio element is emptied and the file loaded again from the server, even if its id
  stayed the same. This also holds while the tracks play: a stereo file waiting under
  them that no listed version has any more is dropped, so switching back (or choosing
  that version again later) loads it fresh.
- For a band member the stereo player also asks the server itself while it plays,
  independent of the catalog reads and also in a hidden tab: at every start and then
  every 12 seconds it asks for the first byte of the file (8 seconds time limit). Every
  answer for a file of a version names the version's release (`X-Mix-Entry-Gen`: the
  same opaque value as the catalog's `gen`, from the version's files and, for a band
  member, the time of its share). Any other value than the one the file was loaded
  under (a new import, or a hide and re-share in between, also before the first
  check), or a refusal (`404`, `409`), stops the player and empties the audio element.
  The time of the last confirmed answer is kept per loaded file across pauses: without
  any answer for 90 seconds it pauses and says why, and a start after that plays on
  only with an answer within the 8 second limit. A start that is paused before its
  answer comes still owes it: the next start stops at once and asks again, and only
  a confirmed answer lets a start play on, so pausing and starting again cannot
  stretch the limit. Answers count for the file they were asked about. A yes counts
  only when no newer answer for it came first, and from when it was asked. A refusal,
  another release or a sign-out counts whenever it arrives, even after a newer yes:
  the server may check requests in any order, and a file once refused never becomes
  valid again (a new share is a new release). Answers count also when they arrive
  after a pause or a forced stop: a yes lets the next start play, a refusal or
  another release still empties the player. A catalog read without a complete
  answer gives up after 15 seconds (an answer cut off counts as none, the page keeps
  what it shows), so one hanging read never blocks the next ones.
- Notes are bound to the release they were read for: a band member sees a version's
  notes and markers only while the version still has the release (stereo `gen` and
  tracks `stems.gen`) it had when the notes were asked for. After a new import or new
  tracks under the same version they disappear at once, also when reading them again
  fails, and come back with the next successful read.
- **How fast a withdrawal reaches an open page** (honest browser, connection up):

  | What | When it stops |
  | --- | --- |
  | Any new request (catalog, audio range, info, notes) | at once (`404`) |
  | Multitrack player, playing | at the next check, at most about 12 s + answer time |
  | Multitrack player, paused or loaded in the background | at the next play or jump (needs a yes ≤ 15 s old) |
  | Stereo player, file not fully buffered | at the next range request |
  | Stereo player (band), file fully buffered, playing | at its next own check, at most about 12 s + answer time, also in a hidden tab |
  | Stereo player (band), paused | at the next start (it asks at once), or at the next catalog read while the page is visible (at most 45 s) |
  | Notes and markers of a withdrawn or re-released version | with the next catalog read, also if reading the notes fails |
  | No connection to the server, multitrack player | pauses after 90 s; a new start needs a yes at most 15 s old, otherwise it asks (up to three tries) and stops without one |
  | No connection to the server, stereo player (band) | pauses after 90 s; a new start then needs an answer within 8 s, and a start paused before its answer makes the next one stop at once |

  A hidden tab may be woken less often by the browser (about once a minute). Audio that
  has already reached a browser cannot be taken back from it: someone who saved the bytes
  keeps them. The checks above make an honest page stop; they are no copy protection.
- The band view of a version carries only what the player needs: sample rate, length,
  sum, track ids, labels, groups and sizes, and the master's id. It never shows file
  names, folder ids, revisions or share state.

### Player

- **Loading.** Nothing is loaded until the listener taps "Spuren laden (x MB)" or
  Play. Then the tracks come in ranges of 1 MB, four at a time, through the same
  auth-checked audio route. Playback can start once the first seconds of every track
  are there. The master is loaded only when someone asks for A/B or for level
  matching. While it loads, the A/B buttons show its progress, and tapping A/B again
  stays with the tracks.
- **Failures.** If a track cannot be loaded or checked, the player shows why and
  offers "Erneut versuchen" (a fresh start at the same position) and "Zurück zu
  Stereo". Leaving the track view after such an error and coming back also starts
  fresh. Every such error, and a stereo stop because a version changed or is no
  longer shared, makes the page read the catalog again at once (not only at the
  next 45-second poll; if a read is already under way, once more after it), so a
  changed or withdrawn version closes the player instead
  of failing again on the next try. The dock says why playback stopped, in the alert
  colour and wrapped instead of cut off (for an offline pause of the tracks in short;
  the panel shows the full notice). A stereo stop reason stays after the catalog
  reads that follow it, also a late answer from before the stop, until the
  listener starts again (play button or a note's time) or picks another
  version. Such a late answer may load the withdrawn source again; the
  server's refusal of it does not replace the reason either. If the player
  code itself cannot be downloaded, the panel says so; the next tap tries again,
  and leaving the track view clears the message.
  If only the
  master fails (gone, replaced, unexpected answer, network, a decode or alignment
  error), A/B is switched off with the reason and the tracks keep playing; a missing or
  replaced master also makes the player ask the server about the tracks at once, so a
  withdrawn release stops them.
- **Sample-exact timing.** Every MP3 is scanned for its frame positions. It is decoded
  in segments of 96 frames, starting 8 frames early and ending 2 late, and from each
  decode exactly the segment's samples are cut. Every track's segment *k* covers the
  same samples, and all of them start at the same `AudioContext` time. Play, pause,
  seek and resume all go through one start point (`t0`, sample `pos0`), so the tracks
  cannot drift apart. Before anything plays, the first two assembled segments of each
  track are compared with one continuous decode, and once everything is loaded two
  segments in the middle of the first track are compared as well. If they differ, the
  player refuses with a clear message and offers stereo instead.
- **Same files, same length.** Every track and the master must have exactly the same
  number of MP3 frames and the same encoder delay (from the LAME/Xing header), checked
  as soon as the headers are there and again once everything is loaded. One frame more
  or less, and the player refuses instead of playing out of step.
- **Timeline.** The player measures how many samples the browser's decoder drops at
  the start of a file, and every track and the master must drop the same number. Some
  decoders trim the MP3 encoder delay (about 23 ms with LAME, 1105 samples at 48 kHz)
  and some do not. Between browsers, a position can therefore differ by up to about
  23 ms, which is inaudible. Within one browser, tracks and master always line up.
- **A/B against the master.** The master counts as aligned only if its sample rate,
  frame count and encoder delay match the tracks exactly, and a normalised
  cross-correlation with the track sum peaks at 0 ± 2 samples at every measured place
  (silent places are skipped). Then it runs along silently in its own group. A/B fades
  the audible group out in 25 ms and only then the other one in, so the stems and the
  master are never audible at the same time, also not when someone taps back and
  forth quickly (a reversal starts from where the fades are at that moment). If the
  master is not aligned, A/B is off and the reason is shown.
- **Never late.** Segments are scheduled at least 20 ms ahead. If loading falls behind,
  the player pauses at the exact sample and says it is loading, instead of starting a
  segment late.
- **Level-matched comparison.** "Gleich laut vergleichen" measures the integrated
  loudness (ITU-R BS.1770-4) of the track sum with all faders at 0 dB and of the master.
  It then turns the louder side down by the difference. Faders still act on top.
- **Mute and solo.** On one track they exclude each other: solo clears mute and mute
  clears solo. With any solo on, exactly the solo tracks play. While the master plays,
  the mixer is dimmed, because faders do not act on it.
- **Personal view.** Faders, mute, solo and pan are kept per version in this browser
  only (`localStorage` key `tymix-stems:<entryId>`). They never change the originals or
  what others hear. "Als Mix-Vorschlag speichern" stores the deviations as a normal
  note (category "Balance & Raum", mode `stems`), which Mika can accept or reject like
  any other note.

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

## Hörmixe (uploaded listening exports)

Finished listening exports of a recording day ("Live-2", "08b", with and without
organ) are MP3s on the studio PC, not in Drive. They are uploaded straight into a
**private** audio bucket of the same Supabase project (`mix-audio`, created once by the
admin's `prepare`: `public: false`, 40 MiB per file, `audio/mpeg` only; an existing
bucket is never changed). No storage policies, no public or signed read links: every
read goes through the auth-checked audio route, like the Drive files, so login, share,
binding and feedback work unchanged.

The bucket's state is read fresh before anything stores, checks, lists, publishes,
imports or plays a Hörmix (a "private" answer is reused for one minute). Public or
missing: all of that stops with a clear error (409), the sync keeps the last catalog,
and `status` says which it is. `status` and `remove` work in any state.

Upload, from the studio PC with `tools/mixing-hoermix/hoermix.mjs` (admin session):

1. `ticket` – the server stores a ticket record (file, size, expiry; 2 h) under a
   fresh random upload id and hands out a signed upload URL for that id's staging
   object `u/<upload id>.mp3` only (no overwrite), never for a file's own place. The
   bytes go from the PC to the bucket; they never pass through Vercel.
2. `verify` with the ticket – the server first creates the ticket's check marker
   `hoermix/tu/<ticket>.json` (create-only: a ticket is checked once, whatever the
   outcome, also when two requests come at the same time; the marker stays until the
   ticket has expired). A check starts only with at least 10 min of its ticket left.
   It reads the staged object in full and hashes it. Only when sha256 and size are the
   announced ones does it move the object to `h/<sha256>.mp3`, read the size back there
   and write the check `hoermix/ok/<sha>-<size>-<time>.json` into the private store.
   Then the staging object is deleted, and only after it the ticket record, either way:
   while the check runs, the upload URL cannot overwrite the staged object and the sweep
   leaves it alone. A signed upload URL stays usable until it expires, but what it
   writes after its ticket is used is never checked or moved; staging objects without a
   live ticket are swept (after 10 min) on the next `ticket`.
   `verify` without a ticket re-checks a file already in its place; a missing or other
   file takes its check (and the object) with it.
3. `publish` – a small list (`config/hoermix.json`: day, number, title, take, version,
   newest, note, variants with sha256, size and name) is checked field by field and
   merged into the stored one: a set of the same day, number, take and version is
   replaced, every other stored set stays (`--replace`: the given sets become the whole
   list). The server saves it only when every given file has its check and is in its
   place with that size (else 409, nothing saved; the tool refuses before that already).
   One publish at a time: it holds the list lock while it checks the files and reads,
   merges and writes the list. Everything that deletes a check or a file (`remove`, a
   void check at `ticket` or `verify`) holds the same lock, so nothing a publish relies
   on goes meanwhile. A second request meanwhile gets 409 and tries again.
   The lock has one generation per holder, `hoermix/lk/<n>.json` (create-only). A
   request reads the highest one and creates the next only when that one is marked
   done, older than 2 min (left by a request that died; requests end after 60 s) or
   not readable; of all requests that read the same one, only the one that creates the
   next holds the lock. The holder marks its own generation done; it stays, so the
   numbers only grow and none is created twice. Nothing deletes a lock another request
   may hold: a later holder deletes generations below its own an hour on. A request
   that died blocks the next for 2 min only, however often it happens.
   Then the catalog is read in again. Only verified files are imported.

A stored list that is not valid (broken JSON or a field) stops the sync before
anything is saved: the last catalog stays with its Hörmixe. `status` says so, and
only a `publish --replace` repairs it.

Each set becomes a group ("Hörmix 08b · Aufnahme 29.12.") in front of the song that
has the production group of the same day and number, else the main song with the same
number and title, else a song of its own (sets with the same `song` key share one).
Once placed, a group stays in its song (notes are stored per song) unless the list
sets `join`: also when its `song` key changes or its song is missing from an import
(then a song of its own with the same id, number and name stands in until it is back).
Entry ids depend on day, number, take, version and variant, not on the file: a
replaced file keeps the notes of its version, but an earlier share no longer fits (new
fingerprint). Nothing is shared by the import. A song with a newest Hörmix marks its
other versions as "Frühere Fassung" (display only; for a band member only once that
Hörmix is shared with them).

Two optional set kinds, for listening side by side without replacing anything:

- `candidate: true` – a new version to compare ("Neu zum Vergleich · noch nicht
  bewerbungsfertig"). It never marks others as earlier and is never marked earlier
  itself; the newest set stays the current Hörmix ("Aktuelle Hörfassung") and keeps
  opening first. It cannot be `newest` at the same time.
- `kind: "vergleich"` – a Hörvergleich: each variant is one passage with several
  versions played one after the other, equally loud and not mastered, with `marks`
  (2–8 starts in seconds, the first at 0, rising, at most one hour, labels of up to
  24 letters; rounded to 0.1 s). Every passage needs its marks. It is no version:
  not `newest`, not `candidate`, never "Frühere Fassung", and `marks` are refused
  anywhere else. The panel calls the variants "Ausschnitte" (the take chip says how
  many, the song list counts the Hörvergleich once) and shows one button per version
  (jump and play; a jump made while the file is still loading wins over the place
  carried from the version before), the starts on the seek bar and which version
  plays now: its button is filled and marked ▶, and the player line starts with
  "Jetzt 09 · …" so a narrow screen never cuts it off. Choosing another passage
  starts it at 0:00; a time from another file (also the tracks' position) is not
  carried into or out of a comparison. There are no stars for a passage: a note with a time says which
  version was playing ("0:19 · 09"), in the panel, in the admin's list of notes
  ("Hörvergleich …") and in the export, counted to 0.1 s like the stored place, so
  it names the same version before and after saving. A place taken at one version
  is dropped when the listener jumps to another before writing anything. A note
  draft (text, place and category) stays with the version or passage it was started on and
  comes back there; it never moves to another timeline. Its place goes (the text
  stays) when that version comes back with other audio or other version starts.
  A save answered late clears the draft only as it was sent; what was written in
  the meantime stays. The admin can download a
  comparison like a Hörmix ("… (Hörvergleich, nicht gemastert).mp3"). Entry ids and
  share fingerprints do not depend on these fields.

The admin can download a whole Hörmix: the browser fetches it in 3 MiB parts through
the audio route and saves it only when size and sha256 match the check. A 206 answer
from the bucket must be exactly the part asked for, or the read fails.

The tool prints no titles, takes, keys, file names, paths, hashes, tickets or tokens:
each file is named by its place in the plan (`S3/V2`: set 3, variant 2, the same with
or without `--only`), a placement by its day, number, song number and counts (a take
only as "(take)"), server warnings by their count (the admin page shows them), each
server refusal by a fixed reason (`ticket`, `missing`, `size`, `hash`) or fixed text,
and unexpected errors by their kind only.
`check` fails when a planned file is not in the catalog, when the bucket is not
private, or when a direct read of the bucket without the service key is not refused
(also when the answer is unclear).

Local runs use `MIXING_AUDIO_DIR` (a folder) and a local upload stand-in
(`PUT /api/mixing/hoermix-upload/<upload id>`, one-use token for one staging path,
404 on Vercel).

## Song order ("Liedordnung")

The stored catalog groups versions as the folders and the imports found them: blocks
of the main folder, production groups and Hörmix recordings, often without a title.
The song order (admin only, `config/lieder.json` in the private store) says which of
them are one song: a number, a title and its recordings (day, and take or part where
a day has more than one). A recording names its sources by number:

| Source            | What it is                                             |
| ----------------- | ------------------------------------------------------ |
| `main:04`         | a song of the main folder (all its takes)              |
| `main:04/A`       | one take of it (`main:04/A/B`: the A/B comparison)     |
| `prod:29.12:04A`  | the production group of a day and number               |
| `hm:30.12:31M`    | the Hörmix versions of a day and number (all versions) |

The order only changes what the view shows. The stored catalog, entry ids, shares,
ratings and notes are not touched, nothing is moved or migrated: notes stay per stored
song (`fb/<songId>/…`), every take of the view names the stored song it belongs to,
and the feedback of a song of the order is read from all of its stored songs
(`GET /api/mixing/feedback?song=<id>,<id>`, at most 16 per request: the page asks in
groups, one after another, and a closed panel asks for no further group, also not
after a rating or note answered once it is closed; the server reads at most 4 logs at a time, for a band member
only those with a version shared right now, and the share documents 16 at a time). A
panel shows only the notes of its own versions, also to
the admin (a stored song's log may hold notes on a take shown under another song).
A production group or Hörmix source belongs to the recording of its own day: a
recording without a day, or of another day, refuses it; days must be real calendar
days. With an order the list shows
the ordered songs by number, under each its recording days; two takes or parts of one
day ("Take A", "Teil B", "Schluss") stand under that day, side by side where they fit,
a source without a day under
"ohne Datum". Within a recording: the mix versions (called "Bisherige Versionen" once a
production mix or Hörmix follows them), the production mix, then the Hörmixe: earlier
ones, the current one ("Aktueller Hörmix"), a new one to compare ("Neu zum
Vergleich"), then the comparisons ("Hörvergleich"). A chip names what the take holds
and, for a song of several takes, the
take unless the recording already says it; never the recording twice. Two recordings
of one song never share day and part. A song opens on its latest recording with a day
(its newest Hörmix, else its production mix, else its current version); on a phone
an opened song of the order moves to the top of the screen in one jump, 12 px below
the edge (/mixing has no fixed site header, so the site's header space does not apply;
without an order the list behaves as before). A jump from the admin note list to its
place is, with or without an order, the same single jump to 12 px below the edge. With more than one recording the
version heading, the player line, the rating, the note and the A/B button name it
(the A/B button whenever two versions of different recordings would otherwise read
alike, such as two production mixes of one code or "Take A · V01" on two days). The admin note list names a Hörmix take
once when the version's code already says it ("08b mit Orgel", not "08b · 08b mit
Orgel"; "Take 1 · 08b mit Orgel", not "08b · Take 1 · 08b mit Orgel"). A newest Hörmix marks the
other versions of **its recording** as earlier ones, not those of another day. A take
no source names is never guessed into a song: it stays in its stored song, listed
after the ordered ones under "Noch keinem Lied zugeordnet". Each source belongs to one
recording only. Without an order (or with one that no longer passes the checks) the
view is as before. A band member sees a song of the order only with a version shared
with them, under the order's title. The export and the admin note list name song,
recording and take the same way (`src/lib/mixing/recname.ts`).

`node tools/mixing-hoermix/hoermix.mjs order` shows where every take goes;
`--order <file> --check` checks a list without saving it, `--order <file>` saves it
(`POST /api/mixing/admin/lieder`, `{ songs }`; `{ check: true, songs }` only reports;
`{ clear: true }` alone removes it; any other combination, a `check`/`clear` that is
not a boolean, or a field of any other name, in the request, a song or a recording, is
refused before anything is read or changed). The tool prints numbers,
recording days, counts and the sources no take has yet, never titles: a take or part
only in one of the fixed forms ("Take A", "Teil 2", "Schluss", "Teil B (Schluss)",
"Take A und B im Vergleich", "Schnitt aus Teil A + B"; each a single capital letter or
a number of up to two digits), else `(part)`, and the server's refusals only
in their fixed wording. Without
a stored order every stored take is reported as not yet in a song.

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

- `node --test tests/mixing-unit.test.mjs tests/mixing-stems.test.mjs tests/mixing-production.test.mjs`
  runs the unit tests (Node 24). `mixing-stems.test.mjs` covers the MP3 frame scanner,
  `Spuren.json`, the tracks import, the tracks share binding and the loudness meter;
  `mixing-production.test.mjs` covers the production-mix import.
- `bash tests/mixing-local-check.sh` runs after `npm run build` and needs nothing else.
  It starts a throw-away local server with placeholder audio and runs two test files:
  - `tests/mixing-e2e.mjs`: admin, band and anonymous clients, then the same again after
    a restart, including the tracks share and its binding to the version share.
  - `tests/mixing-ui.mjs`: a headless browser at phone, iPad and desktop widths, covering
    A/B switching, notes and revocation. It installs `playwright-core` into the work
    folder. `PW_ENGINES="chromium webkit"` adds WebKit. Playwright's WebKit build for
    Windows cannot play any audio (it fails even on a local WAV), so there the test
    first checks the engine and reports the playback steps as `skip`. Chromium must
    always play; playback on iPhone and iPad still needs a short check on a real device.
    For the multitrack player it renders the tracks offline through the player's own
    segments and compares them with an independent continuous decode, at the start,
    the middle and the end. It does the same for the master, checks that only one side
    is audible, and reads the player's scheduling log after play, jumps, A/B, pause and
    resume.
- Multitrack fixtures: `tests/fixtures/mixing-stems/` holds four synthetic 16 s tracks
  (one mono) and their exact sum as master, made by `make.sh` there with ffmpeg/LAME.
  They are tones and clicks only, no real audio. The placeholder source offers them as
  candidate "T3-B" of song 01, but only when `MIXING_STEM_FIXTURES` names that folder
  (the local check sets it). Without it, that candidate is left out.
- Replaced files: with `MIXING_PLACEHOLDER_REPLACED` naming a JSON file, the
  placeholder source serves the ids listed there as replaced in the folder (same size,
  newer `Last-Modified`). The local check uses it to test the `409` answers of the
  audio and share routes. The unit tests also cover the switch between stems and
  master (never both audible), the source binding, the stricter manifest rules and
  the visibility of notes on the tracks.

  Both test files refuse to run against non-localhost URLs.
- Hörmixe: `tests/mixing-hoermix.test.mjs` (list checks, placement, visibility, local
  audio store, admin actions against a stand-in bucket: one-use tickets, private
  bucket, merge and replace, broken list); the `hoermix` stage of the local check runs the real tool against a
  local server (`tests/mixing-hoermix-e2e.mjs`: upload, swapped file refused, import,
  band access, seek past 3 MiB, full download, timestamp note, share and unshare, a
  new version to compare and a comparison with the version in the export) and then
  the browser view (`tests/mixing-hoermix-ui.mjs`, also: jump marks, the playing
  version, no stars, comparison download). The test MP3s are silent
  frames made by the test.

## Files

| | |
|---|---|
| `src/app/mixing/` | page, layout (noindex, own root layout), UI components, `mixing.css`; `_ui/stems/` is the multitrack player (`engine.ts` audio engine, `useStems.ts`, `StemPanel.tsx`) |
| `src/app/api/mixing/` | `session`, `catalog`, `audio/[fileId]`, `info/[entryId]`, `feedback`, `setup`, `admin/{share,sync,notes,export,song,access,production,hoermix}`, `hoermix-upload/[tid]` (local only) |
| `src/lib/mixing/` | access/sessions, store (file, memory, Supabase), Drive and placeholder sources, importer (incl. `Spuren.json`), production-mix import (`production.ts`), catalog, feedback, views, HTTP guards, `mp3.ts` (frame scanner), `loudness.ts` (BS.1770 meter), `hoermix.ts` (Hörmix list and import), `hoermix-admin.ts` (the admin's Hörmix actions), `audio-store.ts` / `audio-supabase.ts` (private audio bucket) |
| `tools/mixing-hoermix/` | upload tool for Hörmix exports (run on the studio PC) |
| `src/middleware.ts` | passes `/mixing` through without locale redirect; adds noindex and no-store headers |
