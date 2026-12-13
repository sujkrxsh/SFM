import type Database from 'better-sqlite3';

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS library_roots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          canonical_path TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'missing', 'unreadable')),
          created_at TEXT NOT NULL,
          last_scanned_at TEXT,
          scan_status TEXT NOT NULL DEFAULT 'idle',
          scan_cursor TEXT
        );

        CREATE TABLE IF NOT EXISTS tracks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root_id INTEGER NOT NULL REFERENCES library_roots(id) ON DELETE CASCADE,
          relative_path TEXT NOT NULL,
          file_size INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          duration_ms INTEGER,
          embedded_title TEXT,
          embedded_artist TEXT,
          embedded_album TEXT,
          embedded_genre TEXT,
          embedded_year INTEGER,
          artwork_hash TEXT,
          lyrics_relative_path TEXT,
          availability_status TEXT NOT NULL DEFAULT 'available' CHECK (availability_status IN ('available', 'missing', 'corrupt')),
          last_indexed_at TEXT NOT NULL,
          UNIQUE (root_id, relative_path)
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_root_avail ON tracks(root_id, availability_status);
        CREATE INDEX IF NOT EXISTS idx_tracks_title_artist ON tracks(embedded_title, embedded_artist);

        CREATE TABLE IF NOT EXISTS track_annotations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
          field_name TEXT NOT NULL,
          value TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('embedded', 'inferred', 'analysis', 'user')),
          confidence REAL,
          model_id TEXT,
          model_version TEXT,
          prompt_version TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_annotations_track ON track_annotations(track_id, field_name);

        CREATE TABLE IF NOT EXISTS scan_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root_id INTEGER REFERENCES library_roots(id) ON DELETE CASCADE,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          status TEXT NOT NULL,
          files_seen INTEGER NOT NULL DEFAULT 0,
          files_added INTEGER NOT NULL DEFAULT 0,
          files_changed INTEGER NOT NULL DEFAULT 0,
          files_removed INTEGER NOT NULL DEFAULT 0,
          files_skipped INTEGER NOT NULL DEFAULT 0,
          errors_count INTEGER NOT NULL DEFAULT 0,
          error_summary TEXT
        );

        CREATE TABLE IF NOT EXISTS playback_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
          title_snapshot TEXT,
          artist_snapshot TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          completion_reason TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_playback_history_started ON playback_history(started_at DESC);
      `);

      const now = new Date().toISOString();
      db.prepare(
        `INSERT OR IGNORE INTO app_state (key, value, updated_at) VALUES ('library_revision', '1', ?)`,
      ).run(now);
    },
  },
  {
    version: 2,
    name: 'allow_llm_annotation_source',
    up: (db) => {
      db.exec(`
        CREATE TABLE track_annotations_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
          field_name TEXT NOT NULL,
          value TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('embedded', 'inferred', 'llm', 'analysis', 'user')),
          confidence REAL,
          model_id TEXT,
          model_version TEXT,
          prompt_version TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (track_id, field_name, source)
        );

        INSERT OR IGNORE INTO track_annotations_v2 (
          id, track_id, field_name, value, source, confidence, model_id, model_version, prompt_version, created_at, updated_at
        )
        SELECT
          id, track_id, field_name, value, source, confidence, model_id, model_version, prompt_version, created_at, updated_at
        FROM track_annotations;

        DROP TABLE track_annotations;
        ALTER TABLE track_annotations_v2 RENAME TO track_annotations;
        CREATE INDEX IF NOT EXISTS idx_annotations_track ON track_annotations(track_id, field_name);
      `);
    },
  },
  {
    version: 3,
    name: 'clear_stale_corrupt_tracks_after_art_cache_fix',
    up: (db) => {
      // Previous builds wrote derived artwork under userData/cache/art which collided with Chromium's
      // Windows userData/Cache directory and caused valid tracks with cover art to be marked 'corrupt'.
      db.prepare("DELETE FROM tracks WHERE availability_status = 'corrupt'").run();
    },
  },
  {
    version: 4,
    name: 'add_track_lyrics_mode',
    up: (db) => {
      // Existing rows default to 'unknown' so the next startup scan refreshes embedded lyrics presence
      // automatically without deleting the database or losing user playback history/annotations.
      db.exec(`ALTER TABLE tracks ADD COLUMN lyrics_mode TEXT NOT NULL DEFAULT 'unknown';`);
    },
  },
  {
    version: 5,
    name: 'add_track_intro_analysis',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS track_intro_analysis (
          track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
          mtime_ms INTEGER NOT NULL,
          silence_end_ms INTEGER NOT NULL,
          energy_drop_ms INTEGER,
          vocal_onset_ms INTEGER,
          post_ms INTEGER NOT NULL,
          intro_floor_db REAL NOT NULL,
          quiet_pocket_start_ms INTEGER NOT NULL,
          quiet_pocket_end_ms INTEGER NOT NULL,
          analyzer_version INTEGER NOT NULL,
          analyzed_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 6,
    name: 'add_track_and_disc_numbers',
    up: (db) => {
      db.exec(`
        ALTER TABLE tracks ADD COLUMN track_number INTEGER;
        ALTER TABLE tracks ADD COLUMN disc_number INTEGER;
        CREATE INDEX IF NOT EXISTS idx_tracks_album_order
          ON tracks(availability_status, embedded_album, disc_number, track_number, embedded_title);
      `);
    },
  },
  {
    version: 7,
    name: 'add_curated_blocks_bank',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS curated_blocks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          block_vibe TEXT NOT NULL,
          curator_note TEXT,
          tracks_json TEXT NOT NULL,
          intro_script TEXT NOT NULL,
          library_revision INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'active', 'consumed')),
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_curated_blocks_status_rev
          ON curated_blocks(status, library_revision, created_at);
      `);
    },
  },
  {
    version: 8,
    name: 'add_rich_metadata_codec_and_fair_rotation',
    up: (db) => {
      db.exec(`
        ALTER TABLE tracks ADD COLUMN embedded_composer TEXT;
        ALTER TABLE tracks ADD COLUMN embedded_album_artist TEXT;
        ALTER TABLE tracks ADD COLUMN embedded_bpm REAL;
        ALTER TABLE tracks ADD COLUMN lyric_snippet TEXT;
        ALTER TABLE tracks ADD COLUMN audio_codec TEXT;
        ALTER TABLE tracks ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tracks ADD COLUMN last_played_at TEXT;
        ALTER TABLE tracks ADD COLUMN metadata_v8_done INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_tracks_rotation
          ON tracks(availability_status, play_count, last_played_at);
      `);
    },
  },
  {
    version: 9,
    name: 'add_animated_artwork',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS animated_artwork (
          album_key TEXT PRIMARY KEY,
          file_path TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          width INTEGER,
          height INTEGER,
          file_size_bytes INTEGER NOT NULL,
          variant TEXT NOT NULL CHECK (variant IN ('square', 'tall', 'local')),
          source TEXT NOT NULL CHECK (source IN ('apple_music', 'local')),
          source_label TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
];

export function applyMigrations(db: Database.Database): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
      (r) => r.version,
    ),
  );

  let latestVersion = 0;
  for (const m of MIGRATIONS) {
    latestVersion = Math.max(latestVersion, m.version);
    if (applied.has(m.version)) continue;

    const runTx = db.transaction(() => {
      m.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.name,
        new Date().toISOString(),
      );
    });
    runTx();
  }

  return latestVersion;
}
