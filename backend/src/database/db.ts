import pg from 'pg';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { encrypt, isEncrypted } from '../services/encryption.js';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Railway provides DATABASE_URL or individual PG* variables
// Support both Railway's standard variables and custom DB_* variables
const getDatabaseConfig = () => {
  // If DATABASE_URL is provided (Railway default), use it
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 10000, // 10 seconds to establish connection
      idleTimeoutMillis: 30000, // 30 seconds before idle connection is closed
      max: 20, // maximum pool size
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    };
  }

  // Otherwise use individual variables (Railway also provides these)
  const config = {
    host: process.env.PGHOST || process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.PGPORT || process.env.DB_PORT || '5432'),
    database: process.env.PGDATABASE || process.env.DB_NAME || 'wallacast',
    user: process.env.PGUSER || process.env.DB_USER || 'postgres',
    password: process.env.PGPASSWORD || process.env.DB_PASSWORD || 'postgres',
  };
  console.log('Using individual variables, connecting to:', config.host + ':' + config.port);
  return config;
};

// Create pool lazily to avoid connection attempts at module load time
let pool: pg.Pool | null = null;

// Database readiness flag - set to true after successful initialization
let databaseReady = false;

export function isDatabaseReady(): boolean {
  return databaseReady;
}

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new Pool(getDatabaseConfig());
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    console.log('Closing database connection pool...');
    await pool.end();
    pool = null;
    console.log('Database connection pool closed');
  }
}

export async function initializeDatabase() {
  const poolInstance = getPool();
  // Use a dedicated client so we can set lock_timeout and statement_timeout
  // that only apply to initialization, not to normal queries.
  // This prevents migrations from hanging forever on locked tables
  // (e.g., after a crash leaves dead transactions holding locks).
  console.log('Connecting to database...');
  const client = await poolInstance.connect();
  console.log('Database connection acquired');

  try {
    // Set timeouts: if a migration can't acquire a lock within 5s, fail fast
    // so the retry loop in index.ts can try again instead of hanging forever
    await client.query('SET lock_timeout = \'5s\'');
    await client.query('SET statement_timeout = \'30s\'');

    // Try to terminate stuck sessions from previous crashed processes
    // that might be holding locks on content_items. pg_terminate_backend
    // kills the entire session (releases locks), not just the current query.
    try {
      const stuckResult = await client.query(`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE pid != pg_backend_pid()
        AND state != 'idle'
        AND query LIKE '%content_items%'
        AND backend_start < NOW() - INTERVAL '30 seconds'
        AND query NOT ILIKE '%vacuum%'
        AND query NOT ILIKE '%analyze%'
        AND query NOT ILIKE '%pg_dump%'
      `);
      if (stuckResult.rowCount && stuckResult.rowCount > 0) {
        console.log(`Terminated ${stuckResult.rowCount} stuck session(s) from previous crashes`);
        // Brief pause to let PostgreSQL clean up the terminated sessions
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } catch (e) {
      // Ignore - might not have permission, lock_timeout will handle it
    }

    console.log('Running database migrations...');

    // Run main schema
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = await fs.readFile(schemaPath, 'utf-8');
    await client.query(schema);

    // Run migration for word timestamps
    const migrationPath = path.join(__dirname, 'add_word_timestamps.sql');
    const migration = await fs.readFile(migrationPath, 'utf-8');
    await client.query(migration);

    // Run migration for generation status tracking
    const statusMigrationPath = path.join(__dirname, 'add_generation_status.sql');
    const statusMigration = await fs.readFile(statusMigrationPath, 'utf-8');
    await client.query(statusMigration);

    // Run migration for article metadata (karma, votes)
    const articleMetadataMigrationPath = path.join(__dirname, 'add_article_metadata.sql');
    const articleMetadataMigration = await fs.readFile(articleMetadataMigrationPath, 'utf-8');
    await client.query(articleMetadataMigration);

    // Run migration for comments field
    const commentsFieldMigrationPath = path.join(__dirname, 'add_comments_field.sql');
    const commentsFieldMigration = await fs.readFile(commentsFieldMigrationPath, 'utf-8');
    await client.query(commentsFieldMigration);

    // Run migration to add audio_data column for storing audio in database
    const audioDataMigrationPath = path.join(__dirname, 'migrations', '001_add_audio_data_column.sql');
    const audioDataMigration = await fs.readFile(audioDataMigrationPath, 'utf-8');
    await client.query(audioDataMigration);

    // Run migration for Wallabag compatibility (renames + new fields)
    // IMPORTANT: Must run BEFORE 002_add_performance_indexes because 002 creates indexes on renamed columns
    const wallabagMigrationPath = path.join(__dirname, 'migrations', '004_wallabag_compatibility.sql');
    const wallabagMigration = await fs.readFile(wallabagMigrationPath, 'utf-8');
    await client.query(wallabagMigration);

    // Run migration to add performance indexes (uses renamed columns from 004)
    const indexesMigrationPath = path.join(__dirname, 'migrations', '002_add_performance_indexes.sql');
    const indexesMigration = await fs.readFile(indexesMigrationPath, 'utf-8');
    await client.query(indexesMigration);

    // Run migration to remove unused is_read column
    const removeIsReadMigrationPath = path.join(__dirname, 'migrations', '003_remove_is_read_column.sql');
    const removeIsReadMigration = await fs.readFile(removeIsReadMigrationPath, 'utf-8');
    await client.query(removeIsReadMigration);

    // Run migration to add users and user settings
    const usersMigrationPath = path.join(__dirname, 'migrations', '005_add_users.sql');
    const usersMigration = await fs.readFile(usersMigrationPath, 'utf-8');
    await client.query(usersMigration);

    // Run migration to add content_source field for provenance tracking
    const contentSourceMigrationPath = path.join(__dirname, 'migrations', '006_add_content_source.sql');
    const contentSourceMigration = await fs.readFile(contentSourceMigrationPath, 'utf-8');
    await client.query(contentSourceMigration);

    // Run migration to fix podcast multi-user subscriptions
    const podcastMultiUserMigrationPath = path.join(__dirname, 'migrations', '007_fix_podcast_multi_user.sql');
    const podcastMultiUserMigration = await fs.readFile(podcastMultiUserMigrationPath, 'utf-8');
    await client.query(podcastMultiUserMigration);

    // Run migration to optimize playback position updates
    const playbackOptimizationMigrationPath = path.join(__dirname, 'migrations', '008_optimize_playback_updates.sql');
    const playbackOptimizationMigration = await fs.readFile(playbackOptimizationMigrationPath, 'utf-8');
    await client.query(playbackOptimizationMigration);

    // Run migration to expand podcast language column
    const expandLanguageMigrationPath = path.join(__dirname, 'migrations', '009_expand_podcast_language_column.sql');
    const expandLanguageMigration = await fs.readFile(expandLanguageMigrationPath, 'utf-8');
    await client.query(expandLanguageMigration);

    // Fix content_source default: should be 'wallacast' not 'wallabag'
    const fixContentSourceDefaultPath = path.join(__dirname, 'migrations', '010_fix_content_source_default.sql');
    const fixContentSourceDefault = await fs.readFile(fixContentSourceDefaultPath, 'utf-8');
    await client.query(fixContentSourceDefault);

    // Run migration to add podcast_show_name column
    const podcastShowNameMigrationPath = path.join(__dirname, 'migrations', '010_add_podcast_show_name.sql');
    const podcastShowNameMigration = await fs.readFile(podcastShowNameMigrationPath, 'utf-8');
    await client.query(podcastShowNameMigration);

    // Run migration to add feed type column to podcasts table
    const feedTypeMigrationPath = path.join(__dirname, 'migrations', '012_add_feed_type.sql');
    const feedTypeMigration = await fs.readFile(feedTypeMigrationPath, 'utf-8');
    await client.query(feedTypeMigration);

    // Run migration to add feed_items cache table for RSS feeds
    const feedItemsCacheMigrationPath = path.join(__dirname, 'migrations', '013_add_feed_items_cache.sql');
    const feedItemsCacheMigration = await fs.readFile(feedItemsCacheMigrationPath, 'utf-8');
    await client.query(feedItemsCacheMigration);

    // Run migration to add image alt-text columns for Gemini descriptions
    const imageAltTextMigrationPath = path.join(__dirname, 'migrations', '014_add_image_alt_text.sql');
    const imageAltTextMigration = await fs.readFile(imageAltTextMigrationPath, 'utf-8');
    await client.query(imageAltTextMigration);

    // Run migration to add content_alignment column
    const contentAlignmentMigrationPath = path.join(__dirname, 'migrations', '015_add_content_alignment.sql');
    const contentAlignmentMigration = await fs.readFile(contentAlignmentMigrationPath, 'utf-8');
    await client.query(contentAlignmentMigration);

    // Run migration to add content_fetched_at and audio_generated_at timestamps
    const contentTimestampsMigrationPath = path.join(__dirname, 'migrations', '016_add_content_timestamps.sql');
    const contentTimestampsMigration = await fs.readFile(contentTimestampsMigrationPath, 'utf-8');
    await client.query(contentTimestampsMigration);

    // Run migration to add comment_source column
    const commentSourceMigrationPath = path.join(__dirname, 'migrations', '017_add_comment_source.sql');
    const commentSourceMigration = await fs.readFile(commentSourceMigrationPath, 'utf-8');
    await client.query(commentSourceMigration);

    // Run migration to add author column to feed_items
    const feedItemAuthorMigrationPath = path.join(__dirname, 'migrations', '018_add_feed_item_author.sql');
    const feedItemAuthorMigration = await fs.readFile(feedItemAuthorMigrationPath, 'utf-8');
    await client.query(feedItemAuthorMigration);

    // Run migration to add summary + comment_summary columns (article/comment summaries)
    const summaryColumnsMigrationPath = path.join(__dirname, 'migrations', '019_add_summary_columns.sql');
    const summaryColumnsMigration = await fs.readFile(summaryColumnsMigrationPath, 'utf-8');
    await client.query(summaryColumnsMigration);

    // Run migration to add the content_versions table (edit/refetch/restore history)
    const contentVersionsMigrationPath = path.join(__dirname, 'migrations', '020_add_content_versions.sql');
    const contentVersionsMigration = await fs.readFile(contentVersionsMigrationPath, 'utf-8');
    await client.query(contentVersionsMigration);

    // Run migration to add summary_error column (surface failed summaries in the UI)
    const summaryErrorMigrationPath = path.join(__dirname, 'migrations', '021_add_summary_error.sql');
    const summaryErrorMigration = await fs.readFile(summaryErrorMigrationPath, 'utf-8');
    await client.query(summaryErrorMigration);

    // Run migration to add wallabag_needs_push flag (explicit dirty flag for the push)
    const wallabagNeedsPushMigrationPath = path.join(__dirname, 'migrations', '022_add_wallabag_needs_push.sql');
    const wallabagNeedsPushMigration = await fs.readFile(wallabagNeedsPushMigrationPath, 'utf-8');
    await client.query(wallabagNeedsPushMigration);

    // Run migration to add password reset tokens (email-based forgot-password flow)
    const passwordResetMigrationPath = path.join(__dirname, 'migrations', '023_add_password_reset_tokens.sql');
    const passwordResetMigration = await fs.readFile(passwordResetMigrationPath, 'utf-8');
    await client.query(passwordResetMigration);

    // Run migration to add author/published_at to version snapshots (metadata editing)
    const versionMetadataMigrationPath = path.join(__dirname, 'migrations', '024_add_version_metadata.sql');
    const versionMetadataMigration = await fs.readFile(versionMetadataMigrationPath, 'utf-8');
    await client.query(versionMetadataMigration);

    // Run migration to record whether generated audio narrates the item's comments
    const commentsInAudioMigrationPath = path.join(__dirname, 'migrations', '025_add_comments_in_audio.sql');
    const commentsInAudioMigration = await fs.readFile(commentsInAudioMigrationPath, 'utf-8');
    await client.query(commentsInAudioMigration);

    // Run migration to add summary-audio columns (TTS of the summary as a second audio)
    const summaryAudioMigrationPath = path.join(__dirname, 'migrations', '026_add_summary_audio.sql');
    const summaryAudioMigration = await fs.readFile(summaryAudioMigrationPath, 'utf-8');
    await client.query(summaryAudioMigration);

    // Run migration converting tags to a TEXT[] array (user tags only, GIN-indexed)
    const tagsArrayMigrationPath = path.join(__dirname, 'migrations', '027_tags_array.sql');
    const tagsArrayMigration = await fs.readFile(tagsArrayMigrationPath, 'utf-8');
    await client.query(tagsArrayMigration);

    // Run migration storing the last synced star/archive values, so those flags merge
    // three-way instead of letting Wallabag overwrite a local change
    const syncedFlagsMigrationPath = path.join(__dirname, 'migrations', '028_wallabag_synced_flags.sql');
    const syncedFlagsMigration = await fs.readFile(syncedFlagsMigrationPath, 'utf-8');
    await client.query(syncedFlagsMigration);

    // Run migration adding the api_tokens table (read-only API tokens for outside readers)
    const apiTokensMigrationPath = path.join(__dirname, 'migrations', '029_api_tokens.sql');
    const apiTokensMigration = await fs.readFile(apiTokensMigrationPath, 'utf-8');
    await client.query(apiTokensMigration);

    // Run migration adding feed_items.teaser (the Feed tab card text, filled by Refresh)
    const feedTeaserMigrationPath = path.join(__dirname, 'migrations', '030_feed_item_teaser.sql');
    const feedTeaserMigration = await fs.readFile(feedTeaserMigrationPath, 'utf-8');
    await client.query(feedTeaserMigration);

    // Run migration adding API token permissions, limits and the token event log
    const tokenPermissionsMigrationPath = path.join(__dirname, 'migrations', '031_api_token_permissions.sql');
    const tokenPermissionsMigration = await fs.readFile(tokenPermissionsMigrationPath, 'utf-8');
    await client.query(tokenPermissionsMigration);

    // Run migration adding YouTube's view count and embed status for video items
    const youtubeDetailsMigrationPath = path.join(__dirname, 'migrations', '032_youtube_details.sql');
    const youtubeDetailsMigration = await fs.readFile(youtubeDetailsMigrationPath, 'utf-8');
    await client.query(youtubeDetailsMigration);

    // Run migration adding archived_at (archived audio is deleted 7 days later) and the feed
    // column of the token change log. Guarded: if it fails, the app still starts, the audio
    // of archived items is simply kept and token subscriptions are refused.
    try {
      const archiveGraceMigrationPath = path.join(__dirname, 'migrations', '033_archive_grace_and_token_feeds.sql');
      const archiveGraceMigration = await fs.readFile(archiveGraceMigrationPath, 'utf-8');
      await client.query(archiveGraceMigration);
    } catch (error) {
      console.error('❌ Migration 033 (archived_at, token feed changes) failed:', error);
    }

    // Run migration adding the heard check's columns. Guarded: if it fails, the app still
    // starts, and the listening reports answer 500 until it runs.
    try {
      const heardMigrationPath = path.join(__dirname, 'migrations', '034_heard.sql');
      const heardMigration = await fs.readFile(heardMigrationPath, 'utf-8');
      await client.query(heardMigration);
    } catch (error) {
      console.error('❌ Migration 034 (heard check) failed:', error);
    }

    // Run migration adding a podcast episode's measured loudness. Guarded: if it fails, the
    // app still starts, nothing is measured and every episode plays at its own level.
    try {
      const loudnessMigrationPath = path.join(__dirname, 'migrations', '035_loudness.sql');
      const loudnessMigration = await fs.readFile(loudnessMigrationPath, 'utf-8');
      await client.query(loudnessMigration);
    } catch (error) {
      console.error('❌ Migration 035 (podcast loudness) failed:', error);
    }

    // Run migration adding a podcast's or video's marked stretches of transcript. Guarded: if it
    // fails, the app still starts, and marking a transcript answers 500 until it runs.
    try {
      const highlightsMigrationPath = path.join(__dirname, 'migrations', '036_highlights.sql');
      const highlightsMigration = await fs.readFile(highlightsMigrationPath, 'utf-8');
      await client.query(highlightsMigration);
    } catch (error) {
      console.error('❌ Migration 036 (transcript highlights) failed:', error);
    }

    // Reset any stuck generation statuses (server restart during generation).
    // generation_status and current_operation say what was interrupted: a refetch
    // ('fetching'), a transcript ('generating_transcript', or the read-along step after audio)
    // or audio. The failed_refetch / failed_transcript marker makes the card's Retry run that
    // same step again, so a cut-off video refetch never retries as a paid Gemini transcript.
    const resetResult = await client.query(`
      UPDATE content_items
      SET generation_status = 'failed',
          generation_error = CASE
            WHEN generation_status = 'fetching'
              THEN 'Server restarted during the refetch. Try again.'
            WHEN generation_status = 'generating_transcript'
              THEN 'Server restarted during transcript generation. Try again.'
            WHEN current_operation IN ('transcribing', 'aligning_content')
              THEN 'Server restarted during transcript generation. Audio may be intact, try regenerating the transcript.'
            ELSE 'Server restarted during audio generation'
          END,
          generation_progress = 0,
          current_operation = CASE
            WHEN generation_status = 'fetching' THEN 'failed_refetch'
            WHEN generation_status = 'generating_transcript'
              OR current_operation IN ('transcribing', 'aligning_content') THEN 'failed_transcript'
            ELSE NULL
          END
      WHERE generation_status NOT IN ('idle', 'completed', 'failed')
    `);

    if (resetResult.rowCount && resetResult.rowCount > 0) {
      console.log(`Reset ${resetResult.rowCount} stuck generation task(s) to failed status`);
    }

    // Reset any stuck summary statuses (server restart during summary generation).
    // Mark them 'failed' (not 'idle') so they surface a "Summary failed: Retry" banner,
    // consistent with how interrupted audio/transcript generation is handled above.
    // A restart shouldn't make an in-flight summary silently disappear.
    // Wrapped in try/catch: the summary_status/summary_error columns are created by
    // migrations just above, but guard anyway so a missing column can never crash
    // initialization (CLAUDE.md rule).
    try {
      const summaryResetResult = await client.query(`
        UPDATE content_items
        SET summary_status = 'failed',
            summary_error = 'Server restarted during summary generation'
        WHERE summary_status = 'generating'
      `);
      if (summaryResetResult.rowCount && summaryResetResult.rowCount > 0) {
        console.log(`Reset ${summaryResetResult.rowCount} stuck summary task(s) to failed`);
      }
    } catch (e) {
      // Column might not exist yet on a very old/odd schema, safe to skip
    }

    // Reset any stuck summary-audio statuses (server restart during summary-audio TTS).
    // Same rationale and same column-missing guard as the summary reset above.
    try {
      const summaryAudioResetResult = await client.query(`
        UPDATE content_items
        SET summary_audio_status = 'failed',
            summary_audio_error = 'Server restarted during summary audio generation'
        WHERE summary_audio_status = 'generating'
      `);
      if (summaryAudioResetResult.rowCount && summaryAudioResetResult.rowCount > 0) {
        console.log(`Reset ${summaryAudioResetResult.rowCount} stuck summary-audio task(s) to failed`);
      }
    } catch (e) {
      // Column might not exist yet on a very old/odd schema, safe to skip
    }

    // Update table statistics so PostgreSQL's query planner picks optimal plans.
    // After crashes or heavy writes, statistics can become stale, causing the
    // planner to choose slow sequential scans instead of fast index lookups.
    // ANALYZE is fast (reads a sample, not the whole table) and safe to run.
    // Wrapped in try/catch: missing tables should NOT crash initialization.
    const tablesToAnalyze = ['content_items', 'users', 'user_sessions', 'user_settings', 'podcasts', 'feed_items', 'api_tokens'];
    for (const table of tablesToAnalyze) {
      try {
        await client.query(`ANALYZE ${table}`);
      } catch (e) {
        // Table might not exist yet, that's fine, skip it
      }
    }

    // Encrypt any existing plaintext secret values (one-time migration)
    // Only runs if ENCRYPTION_KEY is set. Safe to run every startup: already-encrypted
    // values are detected by the 'enc:' prefix and skipped.
    if (process.env.ENCRYPTION_KEY) {
      try {
        const secretRows = await client.query(
          `SELECT user_id, setting_key, setting_value FROM user_settings WHERE is_secret = true AND setting_value IS NOT NULL`
        );
        let encryptedCount = 0;
        for (const row of secretRows.rows) {
          if (!isEncrypted(row.setting_value)) {
            const encryptedValue = encrypt(row.setting_value);
            await client.query(
              `UPDATE user_settings SET setting_value = $1 WHERE user_id = $2 AND setting_key = $3`,
              [encryptedValue, row.user_id, row.setting_key]
            );
            encryptedCount++;
          }
        }
        if (encryptedCount > 0) {
          console.log(`✓ Encrypted ${encryptedCount} existing plaintext secret value(s)`);
        }
      } catch (e) {
        // Don't crash startup if this fails, user_settings table might not exist yet
        console.warn('Could not run secret encryption migration:', e);
      }
    }

    // Mark database as ready for queries
    databaseReady = true;
    console.log('Database initialized successfully');
  } catch (error) {
    console.error('Error initializing database:', error);
    throw error;
  } finally {
    client.release();
  }
}

export async function query(text: string, params?: any[]) {
  const start = Date.now();
  const poolInstance = getPool();

  // Retry logic for transient connection errors
  let lastError: Error | null = null;
  const maxRetries = 3;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await poolInstance.query(text, params);
      const duration = Date.now() - start;

      // Log query summary (only show full query text for slow queries > 300ms)
      // Note: 100-200ms is normal latency for Railway's separate database service
      // (network hop between app container and PostgreSQL container). Flag queries
      // above 300ms since multiple 400ms+ queries in a row would be concerning.
      const queryType = text.trim().split(/\s+/)[0].toUpperCase();
      const tableMatch = text.match(/(?:FROM|INTO|UPDATE)\s+(\w+)/i);
      const table = tableMatch ? tableMatch[1] : '?';

      if (duration > 300) {
        console.log(`Slow query (${duration}ms): ${queryType} ${table}`, { text: text.substring(0, 100) + '...', rows: res.rowCount });
      } else if (queryType !== 'SELECT') {
        // Log non-SELECT queries (INSERT, UPDATE, DELETE are important)
        console.log(`${queryType} ${table}`, { duration, rows: res.rowCount });
      }
      // Skip logging fast SELECT queries to reduce noise

      return res;
    } catch (error: any) {
      lastError = error;

      // Only retry on connection errors, not on SQL errors
      const isConnectionError =
        error.code === 'ETIMEDOUT' ||
        error.code === 'ECONNREFUSED' ||
        error.code === 'ECONNRESET' ||
        error.message?.includes('Connection terminated') ||
        error.message?.includes('Connection timeout');

      if (!isConnectionError || attempt === maxRetries) {
        throw error;
      }

      // Wait before retrying (exponential backoff)
      const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
      console.log(`Query failed (attempt ${attempt}/${maxRetries}), retrying in ${delayMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}
