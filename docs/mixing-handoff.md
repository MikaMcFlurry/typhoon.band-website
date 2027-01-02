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
   - pick the production version;
   - untick notes that should not go into the package;
   - click **Paket freigeben …**, then **Verbindlich freigeben**.

   The package is now frozen. Later notes, or notes accepted later, need a new
   package.
4. **Zurückziehen** stops a package that has not been delivered.
5. A delivered mix appears in the same song, newest first, as
   **„Mix V<n> (nicht gemastert)“** with the badge **„Hörmix (MP3) · nicht gemastert“**:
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
  `V<n>-Info.txt` says `Typ: Mix (kein Master)`.
- **Receipt:** a receipt (result manifest) for exactly this set was uploaded by the
  pick-up service:
  - recording day, version and variant match;
  - each file matches by name and size;
  - there is no master file.
- **Hash:** the SHA-256 of the listening copy as the server actually reads it equals the
  receipt's `hoermix` hash.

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
  "War schon fertig: der Rückzug kam zu spät."

- There is at most **one open package per song, recording day, take and variant**. A
  second one gets 409 until the first has ended.
- Only the **newest** version of a variant can get a package. After a delivery, the
  admin must re-read the folders first ("erst neu einlesen").
- `zurueckgezogen` and `fehlgeschlagen` free the notes for a new package.
- State changes are append-only events. Each one checks the state it expects, so late
  or doubled events change nothing.
- **Retries and idempotence:**
  - Authorising with the same `requestId` returns the same package.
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
- **Moves:** every move is a rename on the same disk and never overwrites. A new
  package is written under another name first, then renamed into `inbox/`.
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
  "fehlgeschlagen" (when no result exists). A delivery arrives as `results/…json`, and
  the service uploads it before it looks at any package.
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
- Exit codes: 0 means fine; 1 means a result was refused; the reason is printed once.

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

- `node --test tests/` runs the unit tests: canonical rule, states, retries, receipts,
  and import with and without master.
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
