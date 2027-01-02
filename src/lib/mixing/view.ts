import { entrySig, stemsSig } from "./catalog.ts";
import { sha256 } from "./crypto.ts";
import { arrange, type ArrangedTake, type SongOrder } from "./order.ts";
import type { Catalog, CatEntry, CatFile, ClientCatalog, ClientEntry, ClientFile, ClientSong, ClientStems, ClientTake, Session } from "./types.ts";

const HM_SRC = "hm:";

// Role-filtered catalog for the client. Built field by field (never spread)
// so source ids and file names cannot leak by accident. Band members only get
// entries that are shared right now; songs and takes without a shared entry
// are dropped entirely. Stems reach a band member only while they are
// shared on their own as well.

export type StemShares = { live: Map<string, number>; changed: Set<string> };

function file(f: CatFile | undefined): ClientFile | null {
  return f ? { id: f.id, label: f.label, role: f.role, size: f.size } : null;
}

export function mixLabel(entry: CatEntry): string {
  const main = entry.files.find((f) => f.id === entry.main);
  if (!main) return "Keine Hördatei";
  if (/rohmix/i.test(entry.label) || main.role === "rohmix") return "Rohmix (ungemastert)";
  if (main.role === "master") return "Master";
  // The take button already says "Hörmix"; the badge only adds what is new.
  if (entry.kind === "hoermix") return "MP3 · nicht gemastert";
  if (entry.kind === "comparison" && main.src.startsWith(HM_SRC)) return "MP3 · gleich laut · nicht gemastert";
  // Production mixes: say what the file is called, nothing more.
  if (entry.kind === "production") return /Hörmix$/.test(main.label) ? "Hörmix (MP3)" : "Hörkopie (MP3)";
  if (main.role === "hoerkopie") return "Hörkopie des Masters";
  if (main.role === "compare") return entry.kind === "version" ? "Pegelgleiche Vergleichsdatei" : "Vergleichsdatei";
  return "Mix";
}

/**
 * Changes whenever what an open player was allowed to play may have changed:
 * the stems, the version's files (the master is one of them) and, for a
 * band member, the shares they were given under (a hide and re-share is a
 * new approval, also when the contents are the same). The admin's player is
 * not reset by sharing.
 */
export function stemsGen(entry: CatEntry, admin: boolean, sharedAt: number | undefined, stemsAt: number | undefined) {
  const shares = admin ? "admin" : `${sharedAt ?? 0}|${stemsAt ?? 0}`;
  return sha256(`gen|${stemsSig(entry) ?? ""}|${entrySig(entry)}|${shares}`).slice(0, 16);
}

/** The same for the version's stereo files (see ClientEntry.gen). */
export function entryGen(entry: CatEntry, admin: boolean, sharedAt: number | undefined) {
  return sha256(`egen|${entrySig(entry)}|${admin ? "admin" : (sharedAt ?? 0)}`).slice(0, 16);
}

function stemsView(entry: CatEntry, stems: StemShares, admin: boolean, sharedAt: number | undefined): ClientStems | null {
  const s = entry.stems;
  if (!s || (!admin && !stems.live.has(entry.id))) return null;
  const out: ClientStems = {
    sum: s.sum,
    sampleRate: s.sampleRate,
    duration: s.duration,
    tracks: s.tracks.map((t) => ({ id: t.id, label: t.label, group: t.group, size: t.size })),
    master: file(entry.files.find((f) => f.id === s.master)),
    gen: stemsGen(entry, admin, sharedAt, stems.live.get(entry.id)),
  };
  if (admin) {
    out.shared = stems.live.has(entry.id);
    out.sharedAt = stems.live.get(entry.id) ?? null;
    out.rev = stemsSig(entry) ?? undefined;
    out.changed = stems.changed.has(entry.id);
  }
  return out;
}

/** Admin only: the sha256 of an uploaded Hörmix file (its download checks it). */
function withHash(f: ClientFile | null, src: string | undefined, admin: boolean): ClientFile | null {
  return f && admin && src?.startsWith(HM_SRC) ? { ...f, sha256: src.slice(HM_SRC.length) } : f;
}

function entryView(
  entry: CatEntry,
  shared: Map<string, number>,
  changed: Set<string>,
  stems: StemShares,
  admin: boolean,
  superseded = false,
): ClientEntry {
  const compare = entry.files.find((f) => f.id === entry.compare);
  // When only a level-matched file exists it is not offered as "original".
  const main = entry.main !== entry.compare ? entry.files.find((f) => f.id === entry.main) : undefined;
  const extras = entry.files.filter((f) => f.id !== entry.main && f.id !== entry.compare);
  const out: ClientEntry = {
    id: entry.id,
    kind: entry.kind,
    code: entry.code,
    label: entry.label,
    // A newer Hörmix of the song is what counts now, not the Hörindex mark.
    current: entry.current && !superseded,
    mix: mixLabel(entry),
    main: withHash(file(main), main?.src, admin),
    compare: file(compare),
    extras: extras.map((f) => file(f)!),
    hasInfo: entry.info.length > 0 || !!entry.qc,
    gen: entryGen(entry, admin, shared.get(entry.id)),
    stems: stemsView(entry, stems, admin, shared.get(entry.id)),
  };
  if (entry.kind === "hoermix" && entry.newest) out.newest = true;
  if (entry.kind === "hoermix" && entry.candidate) out.candidate = true;
  if (entry.marks?.length) out.marks = entry.marks.map((m) => ({ at: m.at, label: m.label }));
  if (superseded) out.superseded = true;
  if (admin) {
    out.shared = shared.has(entry.id);
    out.sharedAt = shared.get(entry.id) ?? null;
    out.rev = entrySig(entry);
    out.changed = changed.has(entry.id);
  }
  return out;
}

export function catalogView(
  catalog: Catalog | null,
  session: Session,
  shared: Map<string, number>,
  titles: Record<string, string>,
  placeholder: boolean,
  changed: Set<string> = new Set(),
  stems: StemShares = { live: new Map(), changed: new Set() },
  order: SongOrder | null = null,
): ClientCatalog {
  const admin = session.role === "admin";
  const visible = (e: CatEntry) => admin || shared.has(e.id);
  const songs: ClientSong[] = [];
  for (const song of arrange(catalog, order)) {
    // Earlier versions are marked as such when their recording (or, for a
    // stored song, the song) has a newest Hörmix; for a band member only
    // when that Hörmix is shared with them.
    const group = (t: ArrangedTake) => t.rec?.key ?? "";
    const withNewest = new Set(song.takes.filter((t) => t.take.kind === "hoermix" && t.take.entries.some((e) => e.newest && visible(e))).map(group));
    // A new version to compare is newer than the newest one, not earlier.
    const superseded = (t: ArrangedTake, e: CatEntry) =>
      withNewest.has(group(t)) && !(e.kind === "hoermix" && (e.newest || e.candidate)) && e.kind !== "comparison" && e.kind !== "loose";
    const takes: ClientTake[] = song.takes
      .map((t) => ({
        id: t.take.id,
        ...(t.take.kind ? { kind: t.take.kind } : {}),
        code: t.take.code,
        label: t.take.label,
        songId: t.songId,
        ...(t.rec ? { rec: { key: t.rec.key, label: t.rec.label } } : {}),
        entries: t.take.entries.filter(visible).map((e) => entryView(e, shared, changed, stems, admin, superseded(t, e))),
      }))
      .filter((t) => t.entries.length > 0);
    if (!takes.length) continue;
    const out: ClientSong = { id: song.id, code: song.code, title: song.ordered ? song.title : (titles[song.id] ?? ""), folderLabel: song.label, takes };
    if (song.ordered) out.ordered = true;
    if (song.unassigned) out.unassigned = true;
    songs.push(out);
  }
  const view: ClientCatalog = {
    role: session.role,
    name: admin ? "Mika" : session.name,
    songs,
    importedAt: catalog?.importedAt ?? null,
    indexStand: catalog?.indexStand ?? null,
    placeholder,
  };
  if (admin) {
    view.warnings = catalog?.warnings ?? [];
    view.complete = catalog?.complete ?? false;
  }
  return view;
}
