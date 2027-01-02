# Change packages and mixes without master (`/mixing`)

How accepted feedback goes from the portal to the mixing workflow, and how a new
mix comes back. It extends [mixing-review.md](mixing-review.md).

Roles:

- **Portal owner:** this repository.
- **Audio owner:** the mixing workflow on the studio PC.
- **Mika (admin):** decides.

Mika listens, rates and authorises. Nothing else starts work: no mastering, no new
songs, no sharing with the band, no notification.

## What Mika does

1. In **Mixe**, a version is played and notes with time positions are written (Mika or
   the band).
2. In **Notizen & Export**, notes are marked **Akzeptiert**. This is the existing note
   log and its export.
3. Under **Änderungspaket an die Mischung**:
   - pick the production version. The list shows every version with free accepted
     notes; one that cannot get a package right now is greyed out with the reason
     (not the newest version, a package is running, or a new version was delivered
     and the folder must be read again). The server reports these reasons with the
     same rules it checks when authorising;
   - untick notes that should not go into the package;
   - click **An die Mischung freigeben …**, then **Verbindlich an die Mischung freigeben**.

   The package is now frozen. Later notes, or notes accepted later, need a new
   package.
4. **Zurückziehen** stops a package that has not been delivered. The question says
   what happens: before pick-up it is withdrawn at once and the notes are free
   again; after pick-up it is only a request, and a mix that is ready anyway still
   arrives.
5. A delivered mix appears in the same song, newest first, as
   **„Mix V<n> (nicht gemastert)“**. Its version button says **nicht gemastert**, its
   badges say **„Mix · nicht gemastert“** and **„Hörmix (MP3) · nicht gemastert“**, and
   the note list names it **„Mix (nicht gemastert) · V<n> …“**:
   - only the admin sees it, until Mika shares it as before;
   - earlier versions, their ratings and their notes stay unchanged;
   - "appeared" is not "musically approved". The manifest always carries
     `musikalischAbgenommen: false`; only Mika decides that, in the portal.

Notes are people's words. They are passed on as text, and no part of the system
executes them. Every package carries this `hinweis`.

## Mixes without master

A production version is normally a master set:

- `Hörmix|Hörkopie – <Variante> – <Titel> V<n>.mp3`
- `Master – … V<n>.wav`
- `V<n>-Info.txt`

That path is **unchanged**.

A set without master is accepted only when all of these hold:

- **Files:** it has `Mix|Premaster – … V<n>.wav` instead of the master, and the
  `V<n>-Info.txt` has exactly one `Typ:` line, and that line reads
  `Typ: Mix (kein Master)`. The text is read at every sync; "Typ: Master" or a
  second `Typ:` line keeps the set out ("Info-Typ ist nicht Mix ohne Master").
- **Receipt:** a receipt (result manifest) for exactly this set was uploaded by the
  pick-up service:
  - recording day, version and variant match;
  - each file matches by name and size;
  - there is no master file;
  - with a package: it is that package's one delivery. The package is `geliefert`
    with this version, and its delivery record names exactly this receipt and
    manifest. A receipt whose delivery did not complete is never imported.
- **Hash:** the SHA-256 of the listening copy equals the receipt's `hoermix` hash. It
  is the hash of exactly the copy that plays: the first read binds the file to its
  download date, like the admin's listening. Every range must come with that date, and
  the cache is per binding. A file replaced under the same name and size is refused
  ("Datei hat sich geändert"), also from the cache. A source without a date is
  refused too.

The Drive folder alone proves nothing: anyone with its link could edit it. Sets that do
not pass are skipped with a warning in the admin view, for example "wartet auf
Nachweis" or "Prüfsumme passt nicht". The sync runs again once the reason is gone.

What the client is sent:

- `mix: "Hörmix (MP3) · nicht gemastert"` and the label.
- Never file names, hashes or package ids.

## States

```
freigegeben ─► abgeholt ─► in-arbeit ─► geliefert
     │            │  │          │            ▲
     │            │  └──────────┴─► rueckzug-angefragt ─► zurueckgezogen | fehlgeschlagen
     └────────────┴─► zurueckgezogen        (and abgeholt/in-arbeit ─► fehlgeschlagen)
```

- `rueckzug-angefragt` is only a request. The mixing side decides, and a result it
  publishes anyway still counts (`rueckzug-angefragt ─► geliefert`): the panel then says
  "War schon fertig: Der Rückzug kam zu spät."

- There is at most **one open package per song, recording day, take and variant**. A
  second one gets 409 until the first has ended.
  - The slot is taken first, then the package is stored: a package exists only once
    the newest slot generation (`hf/open/<slot>/<gen>.json`, create-only, never
    deleted) names it. Parallel calls with other moments or request ids leave exactly
    one package, and a refused call leaves none.
  - A new generation is taken over a package that ended, or over a slot whose package
    was never stored within 60 seconds (a call that died).
  - A generation that is listed but cannot be read (after a few tries) is never passed
    over: the call gets 503 and Mika tries again. The stores publish a generation only
    whole (the local store writes it under another name and links it into place).
- **One package, one delivery:** the first result reserves the delivery
  (`hf/dlv/<pkgId>.json`, create-only). Only exactly that result again passes. A
  different one (another version, other notes) gets 409, also in parallel. If the
  package was withdrawn in between, the reservation and receipt are removed again.
- Only the **newest** version of a variant can get a package. After a delivery, the
  admin must re-read the folders first ("erst neu einlesen").
- `zurueckgezogen` and `fehlgeschlagen` free the notes for a new package.
- State changes are append-only events. Each one checks the state it expects, so late
  or doubled events change nothing.
- **Retries and idempotence:**
  - Authorising with the same `requestId` returns the same package, also while a
    parallel call of it has not saved its request id yet (the package names it).
  - A new authorisation has a new `authorizedAt`, so it gets a new `pkgId`.
  - The same result again is accepted once.
  - A different result for the same files is refused (409).
  - A result for a package whose withdrawal was confirmed first is refused, and its
    receipt is removed again.

## Package id

`pkgId` is the SHA-256 (hex) of the package's **canonical JSON without `pkgId`**:

- UTF-8, all strings NFC;
- keys sorted, no whitespace, one line, no line end.

Numbers must be whole (safe integers). Decimals are text with at most three decimals,
for example `"pos":"12.5"`; a JSON decimal is refused. The file name is `<pkgId>.json`.

Test vector, also asserted in `tests/mixing-handoff.test.mjs`:

```
{"authorizedAt":"2027-01-01T20:00:00Z","entryId":"test-eintrag","notes":[{"id":"n1","pos":"12.5","text":"Ärger"}],"song":"TEST","v":1}
sha256 = 355f515da674f9e754d65b2e0f07a970667b0b5ddb5c711fb767737812816677
```

The mixing side's own vector (01.01.2027) gives the same hash on both sides. It is
checked outside this repository. Its rule is in the test: `C` plus a combining cedilla
becomes `Ç` by NFC, and a dotless `ı` stays as it is.

## Package (`inbox/<pkgId>.json`)

| Field | |
|---|---|
| `v`, `pkgId`, `hinweis` | format 1; id as above; the note that texts are not commands |
| `song`, `nummer`, `datum`, `take`, `variante` | song title, song number, recording day `DD.MM`, take code, variant or null |
| `entryId`, `version` | the portal version the notes were written on |
| `ergebnisTyp` | always `"mix"`: no mastering |
| `ausgangsHoermix` | `{name, bytes, sha256}` of exactly the listening copy the notes refer to |
| `notes[]` | `{id, pos, kat, modus, spur, text, von, am}`. `pos` = seconds from the start of `ausgangsHoermix`, as text, or null. `spur` = `{name, id}` from the multitrack player, or null |
| `authorizedAt` | ISO time of Mika's authorisation |

## Result manifest

The file is `results/<pkgId>.json`, or `results/ohne-paket-<entryId>-V<n>.json` for a
delivery without package. It has these fields:

```
{ v: 1, pkgId | null, entryId, song, datum, variante, version, typ: "mix" | "master",
  dateien: [{ rolle: "hoermix" | "mix" | "master" | "info", name, bytes, sha256 }],
  ausgangsHoermixSha256, nullpunktSessionS, session: { pfad, sha256 } | null,
  notes: [{ id, ergebnis: "umgesetzt" | "teilweise" | "nicht umgesetzt", text }],
  pruefung: [{ art, modell, datum, ergebnis }], musikalischAbgenommen: false, erstelltAt }
```

- The `version` must be higher than the package's.
- A receipt is stored once per set and never changes. The same name with a different
  hash is an error, never an update.
- `eintraege.json` in the queue folder lists the entry ids of the production versions,
  for deliveries without a package.

## Queue folder and pick-up service

- **Folders:** `inbox/ claimed/ results/ done/ failed/ withdrawn/`, plus `_bin/` for the
  service's own state and lock.
- **Moves:** every move is on the same disk and never overwrites. A hard link at the
  target fails when the target exists; only then does the old name go. If the
  queue takes the file in between, it stays where the queue put it, and the
  service's link is removed again. A new package is written under another name
  first, then linked into `inbox/`.
  - A move that stopped after the link (the run ended there) leaves the same file
    under both names. The next run sees that (or exactly the same bytes) and only
    removes the old name. A different file at the target is never overwritten: that
    package waits with a printed reason (exit code 1), and the run goes on with the
    others.
- **Withdrawal:**
  - A package still in `inbox/` is moved to `withdrawn/` by the service. That rename
    is the confirmation: the mixing side never had it.
  - If Mika withdraws while the service is copying a package (after the copy, before
    the pick-up report), the report is refused and the service moves the package from
    `inbox/` to `withdrawn/` in the same run.
  - For a package in `claimed/` (or `done/` without result), the service only writes
    `withdrawn/<pkgId>.request`. The mixing side moves the package itself; the service
    never takes anything out of `claimed/`.
  - After the request, three files decide, checked in this order:
    - `results/<pkgId>.json` exists: the result counts, the withdrawal came too late,
      even while the `.request` file is still there.
    - `withdrawn/<pkgId>.json` exists: withdrawal confirmed, no result comes.
    - Neither: the panel shows only "Rückzug angefragt". A package in `done/` alone
      confirms nothing.
- **Status from folders:** `claimed/` means "in Arbeit", and `failed/` means
  "fehlgeschlagen" (when no result exists). A delivery arrives as `results/…json`.
- **Order of one run:**
  1. Packages first: new ones into `inbox/`, pick-up reports, withdrawals. A pick-up
     report lost last time is made up before any result goes up.
  2. Then results. A 409 for a package result is final only once the package has
     ended (`zurueckgezogen`, `fehlgeschlagen`, `geliefert`). Until then it is sent
     again in the next run.
  3. Before each upload the service writes `_bin/einlesen-offen`. The folders are
     re-read while that file exists. It goes only once a re-read lists every accepted
     delivery of the last day (the sync answers `pending: 0`), also over later runs.
     Until then each run prints `EINLESEN OFFEN: <n> …` and reads again. A delivery
     not listed after a day counts as `pendingOld`, and the run prints `ACHTUNG: …`.
     Then check the delivered files and the portal's notices (for example a missing
     info text or a checksum that does not match). An upload that brought nothing new
     removes the file again.
- **Wake-up:** for each new package the service prints `WECKEN: <pkgId>`. The message
  to the mixing side contains only that id.

Running the service:

```
node tools/mixing-handoff/abholung.mjs --config <private config.json>
```

- The config is private and never in git:

  ```
  { "mode": "live" | "test", "base": "https://…", "root": "<queue folder>",
    "credsFile": "<private text file>", "credsLine": <line> }
  ```

- `mode: "test"` needs a local portal (`http://localhost…`) and a queue folder named
  `_test`. Only the song `TEST` goes there, and `TEST` never goes into the live queue.
- The admin password is read from the private file, sent only to the portal's login,
  and never printed.
- A second run while one is still going exits with 75.
  - The lock is a local named pipe (Windows) or abstract socket (Linux) per queue
    folder, which the run listens on. The system holds it exactly as long as that
    process lives, however long that is, and frees it when the process ends in any
    way, also when it is killed. No file, age or process id decides.
  - The service runs on Windows or Linux only (elsewhere it stops with a fixed text).
- Exit codes:
  - 0: fine.
  - 1: something was refused. The reason is printed once, as fixed text (also for a
    refused config).
  - 2: no config given.

## API (admin only, CSRF-guarded like all mixing mutations)

`GET /api/mixing/admin/handoff` lists packages; `?pkg=<pkgId>` returns the package and
its events.

`POST /api/mixing/admin/handoff` takes `{action, …}`:

| Action | Body | Effect |
|---|---|---|
| `authorize` | `{entryId, noteIds[], requestId}` | new package (201) |
| `withdraw` | `{pkgId}` | `zurueckgezogen`, or `rueckzug-angefragt` after pick-up |
| `ack` | `{pkgId}` | `abgeholt` |
| `state` | `{pkgId, state}` | `in-arbeit` \| `fehlgeschlagen` \| `zurueckgezogen` |
| `result` | `{manifest}` | stores the receipt, marks the package `geliefert` (also after `rueckzug-angefragt`) |

The admin sync (`Ordner neu einlesen`) then imports the set.

## Tests

- `node --test tests/` runs the unit tests:
  - canonical rule (both vectors), states, retries, receipts, and import with and
    without master;
  - parallel deliveries and authorisations, the hash binding, the info text and both
    naming schemes;
  - the pick-up script's config, lock (also held by another process and after it was
    killed) and moves (also one that stopped halfway);
  - the local store's create-once writes under parallel readers, parallel
    authorisations on it, an unreadable slot generation, and pending imports.
- `bash tests/mixing-local-check.sh handoff` runs against a local server with
  placeholder tones:
  - the real pick-up script on a throw-away `_test` queue;
  - delayed and doubled events, withdrawal before, during the copy and during work, a
    withdrawal that comes too late (V3 is published anyway and counts), failure, wrong
    recording day, changed result, and playback of the delivered bytes;
  - then the admin panel in headless Chromium at 1280, 390 and 320 px.
- The live queue and the real mixes are not part of these tests.

## Limits and rollback

- **Limits:**
  - A wrong receipt cannot be revoked in the UI.
  - The first version of a variant cannot arrive without an existing version of that
    variant.
  - When the pick-up service runs on the studio PC is set up there, not here.
  - If a pick-up report fails for another reason (network) and Mika withdraws before
    the next run, the portal says "Zurückgezogen" at once. Should the mixing side have
    taken the package meanwhile, the service writes the request and prints `ACHTUNG`,
    and a result for it is refused.
- **Rollback:**
  - Revert the merge. The master path never changed.
  - Stored packages and receipts (`hf/…` keys) are additive and are simply ignored.
  - Mix versions that were already imported disappear from the catalog at the next
    sync; ratings and notes stay stored.
