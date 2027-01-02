// Shared types of the private mix review area (/mixing).
//
// Everything named `src` (and `Cat*` in general) is SERVER ONLY: it carries
// identifiers of the private source folder. Clients only ever receive the
// `Client*` shapes built in view.ts, which use opaque HMAC ids.

export type Role = "admin" | "band";

export type FileRole = "master" | "compare" | "rohmix" | "hoerkopie" | "excerpt" | "other";
/**
 * "production": a finished production mix ("Produktionsmix V1"), see production.ts.
 * "hoermix": an unmastered listening export uploaded by the admin, see hoermix.ts.
 */
export type EntryKind = "version" | "candidate" | "comparison" | "loose" | "production" | "hoermix";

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
  /** Modification time of the file as the source reports it (ms), if known. */
  modified?: number;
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
  /**
   * Separately exported tracks of this version, from a "Spuren" folder with
   * a valid manifest. Kept apart from `files` (and from the entry's share
   * fingerprint): the band only gets them with a second, explicit share.
   */
  stems?: CatStems | null;
  /** Hörmix: the newest listening version of its recording. */
  newest?: boolean;
  /** Hörmix: a new version to compare with the newest, not (yet) the current one. */
  candidate?: boolean;
  /** Hörmix comparison: where each version starts in the file. */
  marks?: TimeMark[];
};

/** A version inside a comparison file, from `at` seconds ("08b" from 13.3). */
export type TimeMark = { at: number; label: string };

// ── Stems (multitrack) ────────────────────────────────────────────────────
export const STEM_GROUPS = ["Gesang", "Backing", "Bläser", "Bass", "Gitarre", "Keys", "Drums", "Percussion", "Sonstiges"] as const;
export type StemGroup = (typeof STEM_GROUPS)[number];

export type CatStem = {
  id: string;
  src: string;
  name: string;
  /** Display name from the manifest. */
  label: string;
  group: StemGroup;
  size: number;
  modified: number;
};

export type CatStems = {
  /** Source id of the "Spuren" folder. */
  src: string;
  manifest: SrcRef;
  /** What the tracks add up to: the premaster bus or the finished master. */
  sum: "premaster" | "master";
  sampleRate: number;
  /** Seconds, from the manifest (the client checks the real files). */
  duration: number;
  tracks: CatStem[];
  /** File id (of `files`) of the unchanged stereo master to compare with. */
  master: string | null;
};

/** `kind: "production"`: the production group of one recording day; "hoermix": one uploaded Hörmix version. */
export type TakeKind = "production" | "hoermix";
export type CatTake = { id: string; src: string; kind?: TakeKind; code: string; label: string; entries: CatEntry[] };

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
/** What was playing when a note was written. */
export type NoteMode = "matched" | "original" | "stems" | null;
export type NoteEvent = EventBase & {
  t: "note";
  text: string;
  pos: number | null;
  cat: string | null;
  mode: NoteMode;
  /**
   * Server only: fingerprint of the stems a "stems" note was written on.
   * Band members see such a note only while exactly these stems are shared.
   */
  stemsRev?: string;
};
export type RatingEvent = EventBase & { t: "rating"; value: number };
export type StatusEvent = EventBase & { t: "status"; noteId: string; status: NoteStatus };
export type FeedbackEvent = NoteEvent | RatingEvent | StatusEvent;

// ── Client shapes (safe to send) ──────────────────────────────────────────
/** sha256: admin only, for Hörmix files (the download checks it). */
export type ClientFile = { id: string; label: string; role: FileRole; size: number; sha256?: string };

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
  /**
   * Opaque; changes with the version's files and, for a band member, with
   * every new share. The stereo player drops what it holds when it changes.
   */
  gen: string;
  /** Admin: always when present. Band: only while the stems are shared. */
  stems?: ClientStems | null;
  /** Hörmix: the newest listening version of its recording. */
  newest?: boolean;
  /** Hörmix: a new version to compare with the newest, not (yet) the current one. */
  candidate?: boolean;
  /** Hörmix comparison: where each version starts in the file. */
  marks?: TimeMark[];
  /** An earlier version of a song that has a newest Hörmix. */
  superseded?: boolean;
  // Admin only:
  shared?: boolean;
  sharedAt?: number | null;
  /** Fingerprint of the current contents; a share must name it. */
  rev?: string;
  /** Shared once, but the contents changed since: hidden until re-shared. */
  changed?: boolean;
};

export type ClientStem = { id: string; label: string; group: StemGroup; size: number };

export type ClientStems = {
  sum: "premaster" | "master";
  sampleRate: number;
  duration: number;
  tracks: ClientStem[];
  /** The entry's stereo master to compare with (a file of the entry). */
  master: ClientFile | null;
  /**
   * Changes with every change of the stems or the version's files, and for
   * a band member with every new share: an open player must not go on.
   */
  gen: string;
  // Admin only:
  shared?: boolean;
  sharedAt?: number | null;
  rev?: string;
  changed?: boolean;
};

export type ClientTake = {
  id: string;
  kind?: TakeKind;
  code: string;
  label: string;
  /** The stored song the take belongs to: its notes and ratings are read and kept there. */
  songId: string;
  /** In an ordered song: the recording ("29.12. · Teil A") the take belongs to. */
  rec?: { key: string; label: string };
  entries: ClientEntry[];
};

export type ClientSong = {
  id: string;
  code: string;
  title: string;
  folderLabel: string;
  takes: ClientTake[];
  /** A song of the admin's song order (title and number from there). */
  ordered?: boolean;
  /** A stored song with takes the song order does not name. */
  unassigned?: boolean;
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
  mode: NoteMode;
  mine: boolean;
  status?: NoteStatus;
  statusAt?: number | null;
};

export type ClientRatings = Record<
  string,
  { avg: number; count: number; mine: number | null; all?: { by: string; value: number; at: number }[] }
>;
