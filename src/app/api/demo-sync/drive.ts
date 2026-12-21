import { createHash, timingSafeEqual } from "node:crypto";

export function digest(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

// Only the digest is public. The high-entropy key binds the scheduler to
// exactly one folder and uploader, without publishing either identifier.
const keyHash = "0e38594094c3495de9a87e962b4216a7ac2c334f69e4968a0f94926e981b97c4";

export function sourceFor(header: string | null) {
  if (!header?.startsWith("Bearer ")) return null;
  const key = header.slice(7);
  if (!timingSafeEqual(Buffer.from(digest(key)), Buffer.from(keyHash))) return null;
  const [, folder, owner] = key.split(".");
  return { folder, owner };
}

type Source = { folder: string; owner: string };
export type Demo = {
  id: string;
  title: string;
  size: number;
  created: number;
  modified: number;
  expectedHash?: string;
};

// Existing Drive and live catalogues differ. Only the two approved masters
// may be backfilled. A changed master needs manual review.
const initial = new Map([
  ["d36537266395a142bf40d69a0feb138022545d132e6209fb8039b2503e797d4d", {
    title: "Hayat Seninle Güzel",
    expectedHash: "3ae792b0c3f2b9541bf0478aa3526f6bb57e5b91b77f533dc1f81c6511cd1c1c",
  }],
  ["263ffef9ca8c57c7040189f4a3b95a1fb9b21ad851d987b11bd2027bf2983113", {
    title: "Yanımda Kal",
    expectedHash: "54837a7bad8856487dab32bd7a266ce680b485d658b6743f9dfd7904c4eb6a6d",
  }],
]);
const start = Date.parse("2026-12-21T14:18:00Z");

// Public Drive folders expose a JSON listing in the page. Never evaluate
// scripts. Treat a changed schema or a paginated listing as a sync error.
export function parseFolder(html: string, source: Source, maxBytes: number): Demo[] {
  const match = html.match(/_DRIVE_ivd'\] = '([^']+)';/);
  if (!match) throw Error("Drive listing unavailable");
  const parsed = JSON.parse(match[1].replace(/\\x([\da-f]{2})/gi,
    (_, hex) => String.fromCharCode(parseInt(hex, 16))));
  if (!Array.isArray(parsed?.[0]) || !parsed[0].length || parsed[1] || parsed[0].length >= 50) {
    throw Error("Incomplete Drive listing");
  }
  const demos: Demo[] = [];
  for (const row of parsed[0]) {
    if (!Array.isArray(row) || !Array.isArray(row[1]) || !row[1].includes(source.folder)
        || typeof row[3] !== "string") throw Error("Unexpected Drive metadata");
    if (row[3] !== "audio/mpeg") continue;
    const [id, , name] = row;
    const created = row[9], modified = row[10], size = row[13];
    if (typeof id !== "string" || !/^[\w-]{15,100}$/.test(id) || typeof name !== "string"
        || ![created, modified, size].every(Number.isSafeInteger) || !row[14]?.[0]?.[1]) {
      throw Error("Invalid MP3 metadata");
    }
    const master = initial.get(digest(id));
    if (!master && created < start) continue;
    if (row[14][0][1] !== source.owner || size < 1 || size > maxBytes) continue;
    const title = master?.title ?? name.trim().replace(/\.mp3$/i, "").trim()
      .replace(/\s+mit vocals?$/i, "").normalize("NFC");
    if (!songKey(title) || title.length > 160 || /[\p{Cc}\p{Cf}<>]/u.test(title)) continue;
    demos.push({ id, title, size, created, modified, expectedHash: master?.expectedHash });
  }
  return demos.sort((a, b) => Number(!!b.expectedHash) - Number(!!a.expectedHash)
    || (a.expectedHash ? a.title.localeCompare(b.title) : a.created - b.created));
}

export async function listDemos(source: Source, maxBytes: number) {
  const res = await fetch("https://drive.google.com/drive/folders/" + source.folder, {
    cache: "no-store", signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw Error("Drive listing failed");
  return parseFolder(await res.text(), source, maxBytes);
}

export async function download(demo: Demo) {
  const res = await fetch("https://drive.usercontent.google.com/download?id=" + demo.id +
    "&export=download&confirm=t", { cache: "no-store", signal: AbortSignal.timeout(25000) });
  if (!res.ok || res.headers.get("content-type")?.split(";")[0] !== "audio/mpeg"
      || Number(res.headers.get("content-length")) !== demo.size) throw Error("Unexpected audio response");
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length !== demo.size || (demo.expectedHash && digest(audio) !== demo.expectedHash)) {
    throw Error("Changed audio");
  }
  // Skip ID3v2 (synchsafe size), then require an MPEG Layer III frame.
  let offset = 0;
  if (audio.toString("ascii", 0, 3) === "ID3") {
    offset = 10 + audio.subarray(6, 10).reduce((n, byte) => n * 128 + byte, 0);
  }
  if (audio.length < offset + 4 || audio[offset] !== 255 || (audio[offset + 1] & 0xe6) !== 0xe2
      || (audio[offset + 2] & 12) === 12 || (audio[offset + 2] >> 4) === 15) {
    throw Error("Invalid MP3 frame");
  }
  return audio;
}

export function songKey(name: string) {
  return name.toLowerCase().replace(/ı/g, "i").normalize("NFD")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
}

// Limit network work per invocation. Rotate larger queues so even several
// permanently broken files cannot starve the rest. Leave failures unmarked.
export async function processBatch(
  pending: Demo[],
  processOne: (demo: Demo) => Promise<void>,
  hour = Math.floor(Date.now() / 3600000),
) {
  const offset = pending.length > 3 ? (hour * 3) % pending.length : 0;
  let failed = false;
  for (const demo of pending.slice(offset).concat(pending.slice(0, offset)).slice(0, 3)) {
    try {
      await processOne(demo);
    } catch {
      failed = true;
    }
  }
  if (failed) throw Error("Incomplete demo import");
}
