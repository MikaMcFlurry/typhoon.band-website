// Shared types of the private mix review area (/mixing).
//
// Everything named `src` (and `Cat*` in general) is SERVER ONLY: it carries
// identifiers of the private source folder. Clients only ever receive the
// `Client*` shapes built in view.ts, which use opaque HMAC ids.

export type Role = "admin" | "band";

export type FileRole = "master" | "compare" | "rohmix" | "hoerkopie" | "excerpt" | "other";
/** "production": a finished production mix ("Produktionsmix V1"), see production.ts. */
export type EntryKind = "version" | "candidate" | "comparison" | "loose" | "production";

/** One row of a source folder listing. */
export type SourceItem = {
  id: string;
  name: string;
  mime: string;
  size: number;
  modified: number;
  folder: boolean;
};

export type SourceListing = { items: SourceItem[]; complete: boolean };

export type AudioChunk = {
  status: 200 | 206;
  body: ReadableStream<Uint8Array> | Uint8Array;
  start: number;
  end: number;
  total: number;
  type: string;
};

/** Read-only access to the authorised source of finished mixes. */
export interface Source {
  readonly kind: "drive" | "placeholder";
  listFolder(id: string): Promise<SourceListing>;
  fetchText(id: string, maxBytes: number): Promise<string>;
  /** Inclusive byte range; null = whole file. */
  fetchAudio(
    id: string,
    range: { start: number; end: number } | null,
    signal?: AbortSignal,
  ): Promise<AudioChunk>;
}

// ── Catalog (server only) ─────────────────────────────────────────────────
export type SrcRef = { src: string; name: string; modified: number };

export type CatFile = {
  id: string;
  src: string;
  name: string;
  label: string;
  size: number;
  /** Source modification time; part of the share fingerprint. */
  modified?: number;
  role: FileRole;
};

export type CatEntry = {
  id: string;
  src: string;
  kind: EntryKind;
  code: string;
  num: number | null;
  label: string;
  files: CatFile[];
  main: string | null;
  compare: string | null;
  info: SrcRef[];
  qc: SrcRef | null;
  modified: number;
  current: boolean;
};

/** `kind: "production"`: the production group of one recording day. */
export type CatTake = { id: string; src: string; kind?: "production"; code: string; label: string; entries: CatEntry[] };

export type CatSong = {
  id: string;
  src: string;
  code: string;
  label: string;
  takes: CatTake[];
};

export type Catalog = {
  v: 1;
  importedAt: number;
  complete: boolean;
  warnings: string[];
  indexName: string | null;
  indexStand: string | null;
  songs: CatSong[];
};

// ── Access ────────────────────────────────────────────────────────────────
export type AccessConfig = {
  v: 1;
  admin: string;
  band: string;
  idKey: string;
  createdAt: number;
  updatedAt: number;
};

export type SourceConfig = { v: 1; root: string };

export type Session = {
  role: Role;
  name: string;
  nameKey: string;
  created: number;
  expires: number;
  /** sha256 of the cookie token, used as the storage key. */
  hash: string;
  /** Tag of the password hash the session was created with. */
  pv?: string;
};

// ── Feedback events (immutable, one file each) ───────────────────────────
export const NOTE_STATUSES = ["offen", "akzeptiert", "abgelehnt", "erledigt"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const NOTE_CATEGORIES = [
  "Gesang",
  "Bläser",
  "Schlagzeug & Percussion",
  "Bass",
  "Gitarre & Keys",
  "Balance & Raum",
  "Dynamik & Lautstärke",
  "Sonstiges",
] as const;

type EventBase = {
  id: string;
  songId: string;
  entryId: string;
  /** Position in the song's event log (its file name); decides "latest wins". */
  seq: number;
  /** Wall-clock time, for display only. */
  at: number;
  by: string;
  byRole: Role;
  byKey: string;
};
export type NoteEvent = EventBase & {
  t: "note";
  text: string;
  pos: number | null;
  cat: string | null;
  mode: "matched" | "original" | null;
};
export type RatingEvent = EventBase & { t: "rating"; value: number };
export type StatusEvent = EventBase & { t: "status"; noteId: string; status: NoteStatus };
export type FeedbackEvent = NoteEvent | RatingEvent | StatusEvent;

// ── Client shapes (safe to send) ──────────────────────────────────────────
export type ClientFile = { id: string; label: string; role: FileRole; size: number };

export type ClientEntry = {
  id: string;
  kind: EntryKind;
  code: string;
  label: string;
  current: boolean;
  mix: string;
  main: ClientFile | null;
  compare: ClientFile | null;
  extras: ClientFile[];
  hasInfo: boolean;
  // Admin only:
  shared?: boolean;
  sharedAt?: number | null;
  /** Fingerprint of the current contents; a share must name it. */
  rev?: string;
  /** Shared once, but the contents changed since: hidden until re-shared. */
  changed?: boolean;
};

export type ClientTake = { id: string; kind?: "production"; code: string; label: string; entries: ClientEntry[] };

export type ClientSong = {
  id: string;
  code: string;
  title: string;
  folderLabel: string;
  takes: ClientTake[];
};

export type ClientCatalog = {
  role: Role;
  name: string;
  songs: ClientSong[];
  importedAt: number | null;
  indexStand: string | null;
  warnings?: string[];
  complete?: boolean;
  placeholder: boolean;
};

export type ClientNote = {
  id: string;
  songId: string;
  entryId: string;
  at: number;
  by: string;
  byRole: Role;
  text: string;
  pos: number | null;
  cat: string | null;
  mode: "matched" | "original" | null;
  mine: boolean;
  status?: NoteStatus;
  statusAt?: number | null;
};

export type ClientRatings = Record<
  string,
  { avg: number; count: number; mine: number | null; all?: { by: string; value: number; at: number }[] }
>;
