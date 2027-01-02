import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AudioChunk, Source, SourceItem, SourceListing } from "./types.ts";

// Synthetic stand-in for the private Drive folder, for local runs, tests and
// reviewers. It mirrors the real folder SHAPE (songs, takes, versions, T3
// candidate, listening comparisons, info and QC files) with neutral names
// and generated sine tones. It contains no real audio and no real names.
// Never used in production (see runtime.ts).
//
// Stems: a candidate with a "Spuren" folder uses the synthetic MP3 files of
// tests/fixtures/mixing-stems (made by make.sh there). They are only read
// when MIXING_STEM_FIXTURES names that folder; otherwise that candidate is
// left out of the listing.

export const PLACEHOLDER_ROOT = "ph-root";

type Node = {
  name: string;
  mime: string;
  seconds?: number;
  level?: number;
  text?: string;
  children?: string[];
  /** Synthetic MP3 fixture file (served as is). */
  file?: string;
  /** Folder that is only listed when the stem fixtures are available. */
  fixtures?: boolean;
};

const SEC = 24;
const nodes = new Map<string, Node>();
const folder = (id: string, name: string, children: string[]) =>
  nodes.set(id, { name, mime: "application/vnd.google-apps.folder", children });
const mp3 = (id: string, name: string, seconds = SEC, level = 0.42) => nodes.set(id, { name, mime: "audio/mpeg", seconds, level });
const txt = (id: string, name: string, text: string, mime = "text/plain") => nodes.set(id, { name, mime, text });

const info = (v: string) =>
  `TYPHOON | PLATZHALTER | ${v}\n\nPROGRAMM / METHODE\nSynthetischer Sinuston für Tests. Kein echtes Audiomaterial.\n` +
  `Quelle (wird entfernt): https://example.invalid/datei/ABCdef1234567890XYZabc\nPfad (wird entfernt): C:\\Users\\test\\mix\\${v}.wav\n`;
const qc = (master: string, compare: string, i: number) =>
  JSON.stringify({ target_LUFS: -18, comparison_target: -23.5, results: { [master]: { I: i, TP: -1.1, LRA: 6.2 }, [compare]: { I: -23.5, TP: -6.1, LRA: 6.2 } } });

folder(PLACEHOLDER_ROOT, "29.12. (Platzhalter)", ["ph-mm", "ph-raw", "ph-raw-wav"]);
folder("ph-raw", "Rohdaten – Platzhalter (wird nie gelesen)", ["ph-raw-mp3"]);
mp3("ph-raw-mp3", "Rohspur-Platzhalter.mp3");
nodes.set("ph-raw-wav", { name: "Stem-Platzhalter.wav", mime: "audio/x-wav", seconds: 4 });
folder("ph-mm", "Mixing & Mastering", ["ph-s1", "ph-s2", "ph-s3", "ph-index", "ph-doc"]);
nodes.set("ph-doc", { name: "Workflow-Dokument (Platzhalter)", mime: "application/vnd.google-apps.document" });
txt(
  "ph-index",
  "Typhoon-Hörindex-2030-01-01.md",
  "# Platzhalter-Hörindex\nStand 01.01.2030, 08:00 MEZ. Testdaten.\n\n| Kennung | Originalblock | Zeit | Dauer | Fassung | Hörkopie | Mix/Info |\n|---|---:|---|---:|---|---|---|\n" +
    "| 01 | 01 | 00:00 | 00:24 | V02 | [MP3](https://example.invalid/a) | [Ordner](https://example.invalid/b) |\n" +
    "| 02 – Take A | 02 | 00:30 | 00:24 | V01 | x | x |\n| 02 – Take B | 03 | 01:00 | 00:24 | V01 | x | x |\n| 03 | 04 | 01:30 | 00:24 | V00 unverändert | x | x |\n",
  "text/markdown",
);

// Song 01: versions, T3 candidates (one with stems) and a listening comparison.
folder("ph-s1", "01 – Testblock (Platzhalter, kein echtes Audio)", ["ph-s1-v00", "ph-s1-v01", "ph-s1-v02", "ph-s1-t3", "ph-s1-t3b", "ph-s1-cmp"]);
folder("ph-s1-v00", "V00 – Rohmix (Platzhalter)", ["ph-s1-v00-c", "ph-s1-v00-i"]);
mp3("ph-s1-v00-c", "Typhoon-01-V00-Songcut-Vergleich.mp3", SEC, 0.2);
txt("ph-s1-v00-i", "V00-Info.txt", info("V00"));
folder("ph-s1-v01", "V01 – Testmix hell (Platzhalter)", ["ph-s1-v01-m", "ph-s1-v01-c", "ph-s1-v01-x", "ph-s1-v01-w", "ph-s1-v01-i", "ph-s1-v01-q"]);
mp3("ph-s1-v01-m", "Typhoon-01-V01-Musikalischer-Mix-Master.mp3", SEC, 0.5);
mp3("ph-s1-v01-c", "Typhoon-01-V01-Musikalischer-Mix-Vergleich.mp3", SEC, 0.2);
mp3("ph-s1-v01-x", "Solo-Hoervergleich-V01-00m10s.mp3", 5, 0.2);
nodes.set("ph-s1-v01-w", { name: "Typhoon-01-V01-Musikalischer-Mix-Master.wav", mime: "audio/x-wav", seconds: 4 });
txt("ph-s1-v01-i", "V01-Info.txt", info("V01"));
txt("ph-s1-v01-q", "V01-Master-QC.json", qc("Typhoon-01-V01-Musikalischer-Mix-Master.wav", "Typhoon-01-V01-Musikalischer-Mix-Vergleich.mp3", -17.4), "application/json");
folder("ph-s1-v02", "V02 – Testmix warm (Platzhalter)", ["ph-s1-v02-m", "ph-s1-v02-c", "ph-s1-v02-i", "ph-s1-v02-q", "ph-s1-v02-sp"]);
// A "Spuren" folder whose manifest names another version: never imported.
folder("ph-s1-v02-sp", "Spuren", ["ph-s1-v02-spm"]);
txt(
  "ph-s1-v02-spm",
  "Spuren.json",
  JSON.stringify({ format: "typhoon-spuren-1", song: "01", take: "", fassung: "V09", summe: "premaster", abtastrate: 48000, dauer: 16, spuren: [{ datei: "x.mp3", name: "Test", gruppe: "Bass" }] }),
  "application/json",
);
mp3("ph-s1-v02-m", "Typhoon-01-V02-Musikalischer-Mix-Master.mp3", SEC, 0.6);
mp3("ph-s1-v02-c", "Typhoon-01-V02-Musikalischer-Mix-Vergleich.mp3", SEC, 0.2);
txt("ph-s1-v02-i", "V02-Info.txt", info("V02"));
txt("ph-s1-v02-q", "V02-Master-QC.json", qc("Typhoon-01-V02-Musikalischer-Mix-Master.wav", "Typhoon-01-V02-Musikalischer-Mix-Vergleich.mp3", -16.1), "application/json");
folder("ph-s1-t3", "T3-A Testkandidat – Song 01", ["ph-s1-t3-h", "ph-s1-t3-i", "ph-s1-t3-v"]);
mp3("ph-s1-t3-h", "Typhoon-01-T3-A-Hoerkopie.mp3", SEC, 0.45);
txt("ph-s1-t3-i", "T3-A-Info.txt", info("T3-A"));
folder("ph-s1-t3-v", "Vergleich", ["ph-s1-t3-v1", "ph-s1-t3-v2"]);
mp3("ph-s1-t3-v1", "Test-01-A-alt-gleich-laut.mp3", SEC, 0.2);
mp3("ph-s1-t3-v2", "Test-01-B-neu-gleich-laut.mp3", SEC, 0.2);
// T3-B: like a real multi-song candidate, a per-song folder "01" with the
// listening copy of the master and a "Spuren" folder with synthetic stems.
folder("ph-s1-t3b", "T3-B Testkandidat mit Spuren – Song 01", ["ph-s1-t3b-01", "ph-s1-t3b-i"]);
nodes.get("ph-s1-t3b")!.fixtures = true;
txt("ph-s1-t3b-i", "T3-B-Info.txt", info("T3-B"));
folder("ph-s1-t3b-01", "01", ["ph-s1-t3b-h", "ph-s1-t3b-sp"]);
const fx = (id: string, name: string, file: string) => nodes.set(id, { name, mime: "audio/mpeg", file });
fx("ph-s1-t3b-h", "Typhoon-01-T3-B-Hoerkopie.mp3", "master.mp3");
folder("ph-s1-t3b-sp", "Spuren", ["ph-sp-m", "ph-sp-1", "ph-sp-2", "ph-sp-3", "ph-sp-4", "ph-sp-x"]);
txt(
  "ph-sp-m",
  "Spuren.json",
  JSON.stringify(
    {
      format: "typhoon-spuren-1",
      song: "01",
      take: "",
      fassung: "T3-B",
      summe: "premaster",
      abtastrate: 48000,
      dauer: 16,
      master: "Typhoon-01-T3-B-Hoerkopie.mp3",
      spuren: [
        { datei: "01-Testspur-Gesang.mp3", name: "Testspur Gesang", gruppe: "Gesang" },
        { datei: "02-Testspur-Blaeser.mp3", name: "Testspur Bläser", gruppe: "Bläser" },
        { datei: "03-Testspur-Bass.mp3", name: "Testspur Bass (mono)", gruppe: "Bass" },
        { datei: "04-Testspur-Drums.mp3", name: "Testspur Drums", gruppe: "Drums" },
      ],
    },
    null,
    2,
  ),
  "application/json",
);
fx("ph-sp-1", "01-Testspur-Gesang.mp3", "gesang.mp3");
fx("ph-sp-2", "02-Testspur-Blaeser.mp3", "blaeser.mp3");
fx("ph-sp-3", "03-Testspur-Bass.mp3", "bass.mp3");
fx("ph-sp-4", "04-Testspur-Drums.mp3", "drums.mp3");
txt("ph-sp-x", "Notizen.txt", "Nicht im Manifest: wird nie gelesen.");

folder("ph-s1-cmp", "Hörvergleich – V01 gegen V02 (gleich laut)", ["ph-s1-cmp-a", "ph-s1-cmp-b", "ph-s1-cmp-i"]);
mp3("ph-s1-cmp-a", "A-V01-gleichlaut.mp3", SEC, 0.2);
mp3("ph-s1-cmp-b", "B-V02-gleichlaut.mp3", SEC, 0.2);
txt("ph-s1-cmp-i", "Info.txt", "Hörvergleich (Platzhalter): beide Dateien auf gleiche Lautheit gebracht.");

// Song 02: two takes of the same piece plus a loose take comparison.
folder("ph-s2", "02 – Zwei Takes (Platzhalter)", ["ph-s2-ta", "ph-s2-tb", "ph-s2-la", "ph-s2-lb"]);
folder("ph-s2-ta", "Take A – Platzhalter (technisch bevorzugt)", ["ph-s2-ta-v01"]);
folder("ph-s2-ta-v01", "V01 – Testmix (Platzhalter)", ["ph-s2-ta-m", "ph-s2-ta-c", "ph-s2-ta-i"]);
mp3("ph-s2-ta-m", "Typhoon-02-Take-A-V01-Songcut-Master.mp3", SEC, 0.5);
mp3("ph-s2-ta-c", "Typhoon-02-Take-A-V01-Songcut-Vergleich.mp3", SEC, 0.2);
txt("ph-s2-ta-i", "V01-Songcut-Info.txt", info("Take A V01"));
folder("ph-s2-tb", "Take B – Platzhalter (Alternative)", ["ph-s2-tb-v01"]);
folder("ph-s2-tb-v01", "V01 – Testmix (Platzhalter)", ["ph-s2-tb-m", "ph-s2-tb-c"]);
mp3("ph-s2-tb-m", "Typhoon-02-Take-B-V01-Songcut-Master.mp3", SEC, 0.5);
mp3("ph-s2-tb-c", "Typhoon-02-Take-B-V01-Songcut-Vergleich.mp3", SEC, 0.2);
mp3("ph-s2-la", "Typhoon-02-Take-A-V01-Vergleich.mp3", SEC, 0.2);
mp3("ph-s2-lb", "Typhoon-02-Take-B-V01-Vergleich.mp3", SEC, 0.2);

// Song 03: only a raw mix.
folder("ph-s3", "03 – Nur Rohmix (Platzhalter)", ["ph-s3-v00"]);
folder("ph-s3-v00", "V00 – Rohmix (Platzhalter)", ["ph-s3-v00-c"]);
mp3("ph-s3-v00-c", "Typhoon-03-V00-Songcut-Vergleich.mp3", SEC, 0.2);

// A separate production folder (not inside the root, like the real one):
// finished "V1" sets per recording day and song. Set it as the admin with
// POST /api/mixing/admin/production { folder: PLACEHOLDER_PRODUCTION }.
export const PLACEHOLDER_PRODUCTION = "ph-produktion";
const wav = (id: string, name: string) => nodes.set(id, { name, mime: "audio/x-wav", seconds: 4 });
folder(PLACEHOLDER_PRODUCTION, "V1 Produktion (Platzhalter)", ["ph-p1", "ph-p2", "ph-p3", "ph-p-plan", "ph-p-notes"]);
txt("ph-p-plan", "00-Arbeitsplan.txt", "Arbeitsplan (Platzhalter): wird nie gelesen.");
folder("ph-p-notes", "Notizen (Platzhalter)", []);
// Song 01 of the root's recording day: three complete variants, a level-
// matched comparison folder, single tracks (never read) and an unfinished V2.
folder("ph-p1", "29.12 – 01 Testlied (Platzhalter)", [
  "ph-p1-h", "ph-p1-m", "ph-p1-pm", "ph-p1-oh", "ph-p1-om", "ph-p1-nh", "ph-p1-nm", "ph-p1-i", "ph-p1-b", "ph-p1-v", "ph-p1-st", "ph-p1-x",
]);
mp3("ph-p1-h", "Hörmix – Originalorgel – Testlied V1.mp3", SEC, 0.55);
wav("ph-p1-m", "Master – Originalorgel – Testlied V1.wav");
wav("ph-p1-pm", "Premaster – Originalorgel – Testlied V1.wav");
mp3("ph-p1-oh", "Hörmix – Ohne Orgel – Testlied V1.mp3", SEC, 0.5);
wav("ph-p1-om", "Master – Ohne Orgel – Testlied V1.wav");
mp3("ph-p1-nh", "Hörmix – Neue Orgel – Testlied V1.mp3", SEC, 0.52);
wav("ph-p1-nm", "Master – Neue Orgel – Testlied V1.wav");
txt("ph-p1-i", "V1-Info.txt", info("Produktionsmix V1"));
txt("ph-p1-b", "V1-Aenderungsbericht.txt", "Änderungsbericht (Platzhalter): Gesang etwas nach vorn, Orgel leiser.");
folder("ph-p1-v", "Vergleich", ["ph-p1-v1", "ph-p1-v2", "ph-p1-v3", "ph-p1-v4", "ph-p1-v5"]);
mp3("ph-p1-v1", "01-5-T3-A-gleich-laut.mp3", SEC, 0.2);
mp3("ph-p1-v2", "01-6-V1-gleich-laut.mp3", SEC, 0.2);
mp3("ph-p1-v3", "01-7-V1-ohne-Orgel-gleich-laut.mp3", SEC, 0.2);
mp3("ph-p1-v4", "01-8-V1-neue-Orgel-gleich-laut.mp3", SEC, 0.2);
mp3("ph-p1-v5", "01-9-T3-A-gegen-V1-im-Wechsel.mp3", SEC, 0.2);
folder("ph-p1-st", "Einzelspuren", ["ph-p1-st1"]);
mp3("ph-p1-st1", "Spur-01-Platzhalter.mp3", 4, 0.2);
mp3("ph-p1-x", "Hörmix – Originalorgel – Testlied V2.mp3", SEC, 0.5);
// A song of another recording day: becomes a song of its own (the earlier
// naming scheme, "…-V1-Hoerkopie.mp3" next to "…-V1-Master.wav").
folder("ph-p2", "30.12 – 03 Zweites Testlied (Platzhalter)", ["ph-p2-h", "ph-p2-m", "ph-p2-i"]);
mp3("ph-p2-h", "PH-03-Zweites-Testlied-V1-Hoerkopie.mp3", SEC, 0.5);
wav("ph-p2-m", "PH-03-Zweites-Testlied-V1-Master.wav");
txt("ph-p2-i", "V1-Info.txt", info("Produktionsmix V1"));
// Not finished yet (no master): not imported.
folder("ph-p3", "29.12 – 02 Unfertig (Platzhalter)", ["ph-p3-h", "ph-p3-i"]);
mp3("ph-p3-h", "PH-02-Unfertig-V1-Hoerkopie.mp3", SEC, 0.5);
txt("ph-p3-i", "V1-Info.txt", info("Produktionsmix V1"));

// A second production folder for the handoff tests (handoff.ts): a mastered
// V1 and, delivered as mixes without master, V2 of two variants and V3 of
// one. A mix counts only once its delivery receipt is stored and the served
// bytes match it. The song is called "TEST": the only name the test queue takes.
export const PLACEHOLDER_PRODUCTION_PILOT = "ph-produktion-pilot";
folder(PLACEHOLDER_PRODUCTION_PILOT, "Produktion Pilot (Platzhalter)", ["ph-q1"]);
folder("ph-q1", "29.12 – 01 TEST (Pilot)", ["ph-q1-h", "ph-q1-m", "ph-q1-i", "ph-q1-h2", "ph-q1-x2", "ph-q1-oh2", "ph-q1-ox2", "ph-q1-i2", "ph-q1-h3", "ph-q1-x3", "ph-q1-i3"]);
mp3("ph-q1-h", "Hörmix – Originalorgel – TEST V1.mp3", SEC, 0.5);
wav("ph-q1-m", "Master – Originalorgel – TEST V1.wav");
txt("ph-q1-i", "V1-Info.txt", info("Produktionsmix V1"));
mp3("ph-q1-h2", "Hörmix – Originalorgel – TEST V2.mp3", SEC, 0.45);
wav("ph-q1-x2", "Mix – Originalorgel – TEST V2.wav");
mp3("ph-q1-oh2", "Hörmix – Ohne Orgel – TEST V2.mp3", SEC, 0.4);
wav("ph-q1-ox2", "Mix – Ohne Orgel – TEST V2.wav");
txt("ph-q1-i2", "V2-Info.txt", "TYPHOON | PLATZHALTER | V2\nTyp: Mix (kein Master)\nSynthetischer Sinuston für Tests.\n");
mp3("ph-q1-h3", "Hörmix – Originalorgel – TEST V3.mp3", SEC, 0.42);
wav("ph-q1-x3", "Mix – Originalorgel – TEST V3.wav");
txt("ph-q1-i3", "V3-Info.txt", "TYPHOON | PLATZHALTER | V3\nTyp: Mix (kein Master)\nSynthetischer Sinuston für Tests.\n");

const RATE = 16000;
const wavCache = new Map<string, Uint8Array>();

function seedOf(id: string) {
  return createHash("sha256").update(id).digest().readUInt32BE(0);
}

export function placeholderWav(id: string, seconds: number, level: number): Uint8Array {
  const cached = wavCache.get(id);
  if (cached) return cached;
  const samples = Math.round(RATE * seconds);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(samples * 2, 40);
  const seed = seedOf(id);
  const freq = 196 * Math.pow(2, (seed % 12) / 12);
  for (let n = 0; n < samples; n++) {
    const t = n / RATE;
    const env = Math.min(1, t / 0.05, (seconds - t) / 0.05);
    let v = Math.sin(2 * Math.PI * freq * t) * 0.8 + Math.sin(2 * Math.PI * freq * 1.5 * t) * 0.2;
    // A tick every second (double tick every 5 s) makes seeking audible.
    const inSec = t % 1;
    const tick = inSec < 0.03 || (Math.floor(t) % 5 === 0 && inSec > 0.08 && inSec < 0.11);
    if (tick) v += Math.sin(2 * Math.PI * 1800 * t) * 0.6;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * level * env * 32767))), 44 + n * 2);
  }
  const out = new Uint8Array(buf);
  wavCache.set(id, out);
  return out;
}

const fixtureCache = new Map<string, Uint8Array | null>();

/** Bytes of a stem fixture, or null when MIXING_STEM_FIXTURES is not set. */
function fixture(file: string): Uint8Array | null {
  if (fixtureCache.has(file)) return fixtureCache.get(file)!;
  const dir = process.env.MIXING_STEM_FIXTURES;
  let data: Uint8Array | null = null;
  if (dir && /^[a-z]+\.mp3$/.test(file)) {
    try {
      data = new Uint8Array(readFileSync(join(dir, file)));
    } catch {
      data = null;
    }
  }
  fixtureCache.set(file, data);
  return data;
}

const fixturesReady = () => ["master.mp3", "gesang.mp3", "blaeser.mp3", "bass.mp3", "drums.mp3"].every((f) => fixture(f));

const MODIFIED = Date.UTC(2026, 11, 30, 8);

/**
 * Test hook: ids listed in the JSON file MIXING_PLACEHOLDER_REPLACED are
 * served as if they had been replaced in the source after the import (same
 * size, newer modification time). Read on every request.
 */
function replacedLater(id: string): boolean {
  const file = process.env.MIXING_PLACEHOLDER_REPLACED;
  if (!file) return false;
  try {
    const ids: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(ids) && ids.includes(id);
  } catch {
    return false;
  }
}

function itemFor(id: string): SourceItem {
  const n = nodes.get(id)!;
  const isFolder = n.mime === "application/vnd.google-apps.folder";
  let size = 0;
  if (n.text) size = Buffer.byteLength(n.text);
  else if (n.file) size = fixture(n.file)?.byteLength ?? 0;
  else if (n.seconds) size = 44 + Math.round(RATE * n.seconds) * 2;
  return { id, name: n.name.normalize("NFC"), mime: n.mime, size, modified: MODIFIED, folder: isFolder };
}

export class PlaceholderSource implements Source {
  readonly kind = "placeholder" as const;

  async listFolder(id: string): Promise<SourceListing> {
    const n = nodes.get(id);
    if (!n?.children) throw Error("Unknown folder");
    const ready = fixturesReady();
    return { items: n.children.filter((c) => ready || !nodes.get(c)?.fixtures).map(itemFor), complete: true };
  }

  async fetchText(id: string, maxBytes: number): Promise<string> {
    const n = nodes.get(id);
    if (!n?.text || Buffer.byteLength(n.text) > maxBytes) throw Error("Unknown text");
    return n.text;
  }

  async fetchAudio(id: string, range: { start: number; end: number } | null): Promise<AudioChunk> {
    const n = nodes.get(id);
    // Like Drive: the modification time in whole seconds.
    const modified = Math.floor(MODIFIED / 1000) * 1000 + (replacedLater(id) ? 60_000 : 0);
    const data = n?.file ? fixture(n.file) : null;
    if (data) {
      const total = data.byteLength;
      if (!range) return { status: 200, body: data, start: 0, end: total - 1, total, type: "audio/mpeg", modified };
      const end = Math.min(range.end, total - 1);
      return { status: 206, body: data.subarray(range.start, end + 1), start: range.start, end, total, type: "audio/mpeg", modified };
    }
    if (!n || n.mime !== "audio/mpeg" || !n.seconds) throw Error("Unknown audio");
    const wav = placeholderWav(id, n.seconds, n.level ?? 0.4);
    const total = wav.byteLength;
    if (!range) return { status: 200, body: wav, start: 0, end: total - 1, total, type: "audio/wav", modified };
    const end = Math.min(range.end, total - 1);
    return { status: 206, body: wav.subarray(range.start, end + 1), start: range.start, end, total, type: "audio/wav", modified };
  }
}
