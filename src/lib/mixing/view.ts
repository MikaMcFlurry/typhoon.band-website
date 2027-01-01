import { entrySig } from "./catalog.ts";
import type { Catalog, CatEntry, CatFile, ClientCatalog, ClientEntry, ClientFile, ClientSong, Session } from "./types.ts";

// Role-filtered catalog for the client. Built field by field (never spread)
// so source ids and file names cannot leak by accident. Band members only get
// entries that are shared right now; songs and takes without a shared entry
// are dropped entirely.

function file(f: CatFile | undefined): ClientFile | null {
  return f ? { id: f.id, label: f.label, role: f.role, size: f.size } : null;
}

export function mixLabel(entry: CatEntry): string {
  const main = entry.files.find((f) => f.id === entry.main);
  if (!main) return "Keine Hördatei";
  if (/rohmix/i.test(entry.label) || main.role === "rohmix") return "Rohmix (ungemastert)";
  if (main.role === "master") return "Master";
  // Production mixes: say what the file is called, nothing more.
  if (entry.kind === "production") return /Hörmix$/.test(main.label) ? "Hörmix (MP3)" : "Hörkopie (MP3)";
  if (main.role === "hoerkopie") return "Hörkopie des Masters";
  if (main.role === "compare") return entry.kind === "version" ? "Pegelgleiche Vergleichsdatei" : "Vergleichsdatei";
  return "Mix";
}

function entryView(entry: CatEntry, shared: Map<string, number>, changed: Set<string>, admin: boolean): ClientEntry {
  const compare = entry.files.find((f) => f.id === entry.compare);
  // When only a level-matched file exists it is not offered as "original".
  const main = entry.main !== entry.compare ? entry.files.find((f) => f.id === entry.main) : undefined;
  const extras = entry.files.filter((f) => f.id !== entry.main && f.id !== entry.compare);
  const out: ClientEntry = {
    id: entry.id,
    kind: entry.kind,
    code: entry.code,
    label: entry.label,
    current: entry.current,
    mix: mixLabel(entry),
    main: file(main),
    compare: file(compare),
    extras: extras.map((f) => file(f)!),
    hasInfo: entry.info.length > 0 || !!entry.qc,
  };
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
): ClientCatalog {
  const admin = session.role === "admin";
  const songs: ClientSong[] = [];
  for (const song of catalog?.songs ?? []) {
    const takes = song.takes
      .map((take) => ({
        id: take.id,
        ...(take.kind === "production" ? { kind: "production" as const } : {}),
        code: take.code,
        label: take.label,
        entries: take.entries.filter((e) => admin || shared.has(e.id)).map((e) => entryView(e, shared, changed, admin)),
      }))
      .filter((t) => t.entries.length > 0);
    if (!takes.length) continue;
    songs.push({ id: song.id, code: song.code, title: titles[song.id] ?? "", folderLabel: song.label, takes });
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
