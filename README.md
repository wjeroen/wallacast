# Wallacast

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-enabled-5A0FC8?logo=pwa&logoColor=white)

A personal read-it-later and podcast PWA that converts articles to audio (TTS) and podcasts to text (transcription). Think Wallabag/Pocket meets Podcasting. It has bidirectional wallabag sync. Optimized for LessWrong, the Effective Altruism Forum, and Substack (supports comments and LLM blocks).

Deploy it yourself to try it out, or reach out to me for a link.

**Warning: This is a vibe-coded project.** Use at your own risk. The codebase was largely written by Claude. While it works, it has not been professionally audited for security or reliability.

**If you're using a public instance**: Your API keys (OpenAI, DeepInfra, Gemini) are encrypted in the database using AES-256-GCM, but the server operator could technically decrypt them since they hold the encryption key. Your password is bcrypt-hashed (one-way, not recoverable), but a unique password is still highly recommended. If this makes you uncomfortable, you can deploy your own instance, the source code is right here.

## Screenshots

| Library | Read-along | Summary | Add |
|:---:|:---:|:---:|:---:|
| <img src="docs/screenshots/library.png" width="200" alt="The library with articles, a text and tags"> | <img src="docs/screenshots/read-along.png" width="200" alt="The player highlights the paragraph being read aloud"> | <img src="docs/screenshots/summary.png" width="200" alt="A tweet-style summary in the player"> | <img src="docs/screenshots/add.png" width="200" alt="The Add tab for articles, texts, uploads and podcasts"> |

Taken with the mock backend (see [Previewing the UI without a database](#previewing-the-ui-without-a-database)) and sample items: the onboarding guide of the demo account and public-domain essays.

## Core Concept

- **Articles → Audio**: Add article URLs, they're extracted and converted to speech via TTS. With a Google Cloud key, Dutch and French texts get a voice of their own
- **File Upload → Audio**: Upload `.html`/`.htm` or Markdown (`.md`, `.txt`) files directly, treated exactly like articles
- **Texts → Audio**: Paste Markdown, plain text, or HTML, converted to audio with read-along alignment
- **Editable**: Articles and texts can be edited in a built-in Markdown editor (round-trips with Obsidian); every edit/refetch/restore is snapshotted to version history
- **Podcasts → Text**: Subscribe to podcast feeds, and an episode gets a Whisper transcript when it is added (Settings → "Auto-transcribe podcasts", on by default, about $0.012 per hour with DeepInfra) or with Generate transcript. Chapter times in an episode's description jump to that moment
- **Newsletters → Audio**: Subscribe to newsletter RSS feeds (Substack, blogs), articles treated like regular content with TTS
- **YouTube channels**: Paste a channel's address (`youtube.com/@name`) into the Feed tab's search box and follow it like a podcast. Its new videos show in the Feed tab, Shorts left out, and the plus button adds one as a video. An @ address needs the YouTube API key from Settings (one of its 10,000 free daily units per lookup). A `youtube.com/channel/UC...` address works without one
- **YouTube videos**: Add a YouTube link like an article URL and it becomes a video item. It plays in YouTube's embedded player at the top of the player view, and Wallacast's own play/pause, timeline, 15-second skips, speed and saved position control it. Chapter times in the description jump to that moment. The description, date, length, view count and comment count come from a free YouTube Data API key in Settings (a Google Cloud key with the YouTube Data API v3 turned on), and so do the video's 100 most relevant YouTube comments, shown under its description (a time in a comment moves the video there). A video whose owner keeps it off other sites, or an age-restricted one, gets a "YouTube only" chip and an "Open on YouTube" link instead of a player. YouTube allows keeping these details for at most 30 days, so Wallacast reads them again every 7 days. Without a key, a video gets only its title and channel. YouTube's rules allow playback only while the video is on screen, so minimizing the player or hiding the video (to give the text more room) pauses it, Play shows it again, and there is no audio-only playback. On a phone in Chrome's mobile mode, YouTube's own player pauses when the screen turns off. In Chrome's desktop mode, Chrome pauses the video when the screen turns off and resumes it when the screen comes back on, unless Chrome counts the device as a tablet. Chrome decides that when it starts, so a foldable counts as a tablet only when Chrome was started unfolded (a force stop of Chrome restarts it, swiping it away from the recent apps does not). A tap on play in the lock screen controls makes the video play on until the screen turns off again. Videos that play here count as audio in the library's Audio filter and are part of Up next and autoplay. The full-screen button at the end of the timeline puts the video full screen (and turns a narrow phone sideways), and the back gesture leaves it. Cinema mode (the rectangle on the timeline) gives the video the screen, and focus mode keeps the video with more room for its transcript or description (see Player buttons). With a Gemini key, Gemini writes a timestamped transcript from the video's address (a part it leaves out is asked for again with a stronger model, and what is still missing shows as a "[Transcript may be missing from ... to ...]" line) (when a video is added with Settings → "Auto-transcribe YouTube videos", on by default, or with Generate transcript), shown in the Transcript tab under the video with the spoken word highlighted, and summaries and summary audio work as for podcasts. Playing the summary audio pauses the video
- **Android share menu**: Wallacast installed from Chrome ("Install app") shows up in Android's share menu. Sharing a link from YouTube or any other app saves it at once, with a short "Added" notice (a YouTube link becomes a video). On Android, Chrome reloads the app for a share, so an open item closes. A link already in the library is not added again, and shared text without a link fills in the Text form. An app installed before this feature gets it by itself: when the app opens, Chrome checks its manifest at most once a day, then updates the app while it is closed and the phone charges on WiFi. Reinstalling gets it at once
- **Browser button**: a browser bookmark (copy it in Settings) that saves the article you have open, for articles that you can read and Wallacast's server cannot (a login, a bot check). On a paywall it opens the archived copy, and a second tap saves that
- **Desktop mode on phones**: Chrome's "Desktop site" lays pages out 980 pixels wide, which made Wallacast tiny on a narrow screen. Wallacast zooms itself back to the screen's width, on every fold, unfold or turn, so it looks like the phone layout at your own Chrome zoom
- **Player buttons**: focus mode (the last button on the timeline) hides the header and shrinks the controls to the timeline and one row of buttons, so the tabs and their text get more room, also under a video. For a video, cinema mode does the same and lets the video take the tabs' place too. Hold the speed button to play at 2x until you let go. Where the screen is wide enough, shuffle and autoplay (the same toggles as in the Queue tab) sit beside previous and next. On a wide touch screen (an unfolded phone, a tablet), arrows beside the player's buttons move them to the left, the middle or the right, and each device remembers its choice
- **Highlights**: the bookmark button on the timeline marks the part being read in yellow, like a highlight in Obsidian: in an article the paragraph the Transcript tab outlines, in a podcast or video the sentence before and the sentence being spoken. While that part is marked, the button is yellow and filled, and a second tap removes the mark. In the Content tab, a double tap on a paragraph marks it or removes its mark. Copy content and the Markdown editor show marks as `==text==`, and a Refetch keeps the marks of paragraphs whose text did not change. The library's filter menu has a Bookmarks row: it lists the items with marks and shows the marked texts in place of the summary or description, and a tap on one opens the item at that spot. The watch app has the same button
- **Unified Library**: All content types appear in one library with playback position tracking
- **Heard check**: an item you listened to the end gets a check on its Audio chip, and on its Summary chip for the summary audio. It counts only real listening, so jumping to the end does not count, and skipping parts on purpose still does (half of an item up to 10 minutes, a quarter of a longer one, three quarters of a summary). The library's filter grid has a Heard row, so heard items you forgot to archive are easy to find
- **Tags**: Tag any item from its card or the player (hashtag chips, tap to edit), filter the library by one or more tags, add or remove tags on a whole selection at once, rename or delete a tag across the library from Settings → Tags, and tags sync both ways with Wallabag
- **Obsidian round-trip**: "Copy content" exports Markdown with an Obsidian properties block (title, author, source, published date, tags, and for podcasts the direct audio link), optionally the summary in a labeled code block and the comment thread. A podcast transcript is copied as one paragraph per minute of audio, each opening with a bold time marker. Pasting such a note into the Add tab or uploading the `.md` file imports it back, fields, summary, and comments included. Select several items in the library and "Copy content (zip)" downloads one zip with a Markdown file per item
- **API tokens**: Settings → "API tokens" creates a `wcr_...` token for outside tools, such as the Obsidian commands or a cloud Claude Code routine. A new token can only list the library and fetch the exact "Copy content" Markdown of an item. Under each token you tick what else it may do: read and refresh the feed, add items (from the feed only, or any URL or text), read an article without saving it, add existing tags, star and unstar, archive and unarchive, subscribe to feeds and unsubscribe, control playback (the watch remote). Each token has its own limits on items and AI generation minutes per hour and per 2 days and on subscriptions per hour, and its own choice of what is generated for the items it adds. Every change it makes can be undone in Settings. A token can never read your settings or API keys, delete items or change their words, or manage tokens (the watch's bookmark only marks the part playing now). See [API_TOKENS.md](API_TOKENS.md)
- **Archive**: archiving keeps an article's or text's generated audio for 7 days, so unarchiving within that time brings it back with its audio. After 7 days the audio and the summary audio are removed to free space, unless the item is starred
- **Watch remote** (Wear OS): a small watch app shows what Wallacast plays on your phone and has play/pause, previous and next item, 15-second skips, shuffle, speed, archive or unarchive, star, and the bookmark that marks the part playing now, in Wallacast's own icons. After the first install it updates itself from GitHub. It talks to your Wallacast server with an API token, so the phone needs no extra app. Install and setup: [android/README.md](android/README.md)
- **Player Link** (Android): Android lets Spotify and Wallacast (or any apps) play at the same time, but a headphone press, the lock screen or a watch pauses only one of them. The optional Player Link app pauses and plays the players you tick together, whichever one got the press. Off until you turn it on. It can also pass the watch app's play, pause and skips on while Chrome lets Wallacast sleep. See [android/README.md](android/README.md)
- **Read-Along**: Every audio item gets a synced read-along view with per-paragraph highlighting and auto-scroll
- **Summaries → Audio**: Twitter-thread style summaries of articles, texts, podcast episodes and videos. Settings → Summaries makes them automatically: one box for articles and texts when they are added, one for podcasts and videos once they are transcribed (on by default, only when the item has no summary yet). Summaries can get their own short audio (when the voice provider is too busy, Wallacast tries once more 15 minutes later), and a "Prefer summary audio" toggle in the player's playback options plays the summary instead of the full audio when both exist

## Tech Stack

| Component | Technology |
|-----------|------------|
| Backend | Node.js, Express, TypeScript |
| Frontend | React, Vite, TypeScript (PWA enabled) |
| Database | PostgreSQL |
| Authentication | JWT (access + refresh tokens), bcrypt password hashing |
| TTS | Kokoro via DeepInfra or OpenRouter, Google Chirp 3 HD for Dutch and French (per-user API keys) |
| Transcription | Whisper or Nemotron 3.5 Transcribe via DeepInfra (per-user API key). Nemotron also labels the speakers in the Transcript tab |
| Narration / alignment / summary LLMs | Per-feature provider + model choice (OpenAI, DeepInfra, OpenRouter, Anthropic, Gemini) |
| Image descriptions | Gemini, DeepInfra, OpenAI, or OpenRouter vision (optional, per-user key) |
| Article fetching | GraphQL for EA Forum/LessWrong, Substack comment extraction, X posts through FxTwitter or vxTwitter, standard scraper elsewhere |
| Audio processing | FFmpeg (24kHz mono, 64kbps MP3, optimized for speech) |
| RSS/Atom parsing | Custom parser for podcasts and newsletters |
| Deployment | Railway (backend, frontend, PostgreSQL as separate services) |

The per-feature model picker, key-aware defaults, and voice/provider details live in **ARCHITECTURE.md**.

## Authentication and Multi-User

Wallacast supports multiple users with complete data isolation:

- Users register and log in via `/api/auth/*`. Sessions use JWT access tokens (15 min) plus refresh tokens (30 days) that renew automatically.
- Every content query filters by `user_id`, so users only ever see their own library.
- Each user stores their own API keys (OpenAI, DeepInfra, Gemini, and so on) in Settings, encrypted at rest. There is no global/shared API key.
- Audio endpoints (`/api/content/:id/audio`) are public so HTML5 players can stream them, but content IDs stay private and support byte-range seeking.
- Optional per-instance gates: registration can require an invite code (`INVITE_CODE` env var), and a "Forgot password?" email flow activates when `RESEND_API_KEY` is set (see RAILWAY_DEPLOYMENT.md).
- Logged-out visitors see a marketing home page with a "Try the demo" button: a passwordless login into a shared read-only account (`DEMO_USERNAME`, default `demo`) whose library is pre-seeded via `backend/scripts/seed-demo.mjs` (`npm run seed:demo`, the script's header lists its settings). A rerun redoes only the onboarding guide and keeps the complete podcast and article, unless `REBUILD_ALL=1` is set. Demo sessions can browse and listen but cannot change anything.

The full security model (encryption, storage layout, byte-range serving) is documented in **ARCHITECTURE.md**.

## Deployment (Railway)

The app deploys as 3 separate Railway services from the same repo: a PostgreSQL database, the backend (root `backend/`, uses a Dockerfile for FFmpeg), and the frontend (root `frontend/`, built by Railway's Railpack and served by Caddy). Both run Node.js 26.14.0, pinned in `backend/Dockerfile` and in `engines` of both `package.json` files, for the post-quantum key exchange of OpenSSL 3.5.

For the step-by-step beginner walkthrough, see **RAILWAY_DEPLOYMENT.md**. The environment variables are:

**Backend:**
```
PORT=3001
DATABASE_URL=(auto-provided by Railway)
FRONTEND_URL=https://your-frontend.up.railway.app
JWT_SECRET=your-secret-key-here  # Recommended: a long random value keeps private audio links stable across restarts
BACKEND_URL=https://your-backend.up.railway.app  # For audio URL generation
CLEAR_AUDIO_BLOBS=true  # ONE-TIME, optional: after verifying audio plays from the volume,
                        # set this to NULL the old audio_data blobs in Postgres and free
                        # the RAM/disk they used. Safe to leave set (idempotent). See the
                        # audio-storage migration. Requires a volume mounted at /data.
```

**Frontend:**
```
VITE_API_URL=https://your-backend.up.railway.app/api
```

**Audio storage (RAM cost fix):** Generated audio lives on the Railway volume at `/data/audio/{id}.mp3`, not in Postgres. On startup the backend auto-copies any remaining `audio_data` blobs to disk (non-destructive, logged as `🎵 [AudioMigration]`). Once you have confirmed playback works, set `CLEAR_AUDIO_BLOBS=true` to drop the in-DB blobs. The startup log also prints a `📦 [Storage]` size breakdown and a `🧠 [Postgres]` line showing `shared_buffers` and friends, so you can verify whether `POSTGRES_CONFIG` took effect (only the `feliperosenek/postgres-any-version` template reads that variable, Railway's default Postgres ignores it).

## Development

Needs Node.js 26.14.0, the version the deploy uses.

```bash
# Backend
cd backend
npm install
npm run dev

# Frontend (separate terminal)
cd frontend
npm install
npm run dev
```

Requires PostgreSQL running locally or set `DATABASE_URL`.

### Previewing the UI without a database

To look at the app's screens (Settings, menus, layout) without a real account or a real Postgres database, run the mock backend instead of the real one:

```bash
cd backend
npm run mock
```

This starts a small stand-in server on port 3001 that always "logs in" successfully (any username/password works) and returns empty or default data for most other requests, so the real frontend renders normally with no live content. The Feed tab gets a small set of fake feeds (search for anything to list them), including a slow one and one that always fails, so subscribing, previews, Load More, and Refresh can all be clicked through. Settings lists the tags of the fake items, a sample API token (with usage, a limit hit and three changes, so the token editor and the limit notice show), and any tokens you create while the mock runs. It never touches Railway or any real database, so it's safe to leave running. It's a plain file (`backend/mock-server.mjs`) that the real deploy command (`npm start`) never touches, so it has no effect on production.

## More documentation

- **For the technical deep-dive (architecture, database schema, service internals) see ARCHITECTURE.md.**
- Tasks, bugs, and the roadmap live in a task list kept privately outside the repo.
- The Wallabag API reference and sync details are in **wallabag-api.md**.

## License

Released under the [MIT License](LICENSE). Built with many open-source libraries (React, Express, turndown, marked, and more), each retains its own license.
