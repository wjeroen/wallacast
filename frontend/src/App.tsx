import { useState, useEffect, useRef } from 'react';
import { Rss, Plus, Library, Settings, LogOut, ChevronDown, RefreshCw, Volume2, MessageSquareText, Sun, Moon, SunMoon } from 'lucide-react';
import { FeedTab } from './components/FeedTab';
import { AddTab, type SharedContent } from './components/AddTab';
import { isRepeatedShare, rememberShare, shareKey } from './share';
import { PAGE_HASH, unpackPage } from './page-saver';
import { LibraryTab } from './components/LibraryTab';
import { AudioPlayer } from './components/AudioPlayer';
import { HomePage } from './components/HomePage';
import { SettingsPage } from './components/SettingsPage';
import { useContentStore } from './store/contentStore';
import { useAuthStore } from './store/authStore';
import { useQueueStore } from './store/queueStore';
import { wallabagAPI, contentAPI, podcastAPI, userSettingsAPI, authAPI, serverError, type TokenAlert, type ContentUpdate } from './api';
import { isVeryLongArticle, textLength, hasPlayableMedia, videoPlaysHere, getEffectiveAudio, hasWordTimings, siteWithoutAuthor, transcriptItemsLabel } from './format';
import { logPageStart, logPlayback, playbackChainOpen } from './playback-log';
import { setRemoteIdle, startRemote } from './remote';
import { withSessionPosition } from './session-positions';
import type { BookmarkTarget, ContentItem } from './types';
import './App.css';

const LAST_ITEM_KEY = 'wallacast-last-item';

type Tab = 'feed' | 'add' | 'library';
type Page = 'main' | 'settings';

// A link or text shared to Wallacast from another app through the Android share menu. The
// share_target in public/manifest.json opens /share?title=&text=&url=, and apps put the link
// in any of the three (YouTube in text). The browser button (page-saver.ts) opens /share#page= with
// a whole page. Null for any other address.
function readShare(address: string): SharedContent | null {
  let parsed: URL;
  try { parsed = new URL(address, window.location.origin); } catch { return null; }
  if (parsed.pathname !== '/share') return null;
  if (parsed.hash.startsWith(PAGE_HASH)) {
    const share = { key: Date.now(), page: parsed.hash.slice(PAGE_HASH.length) };
    return isRepeatedShare(shareKey(share)) ? null : share;
  }
  const params = parsed.searchParams;
  const title = (params.get('title') || '').trim();
  const text = (params.get('text') || '').trim();
  let link = [params.get('url') || '', text, title]
    .map(v => v.match(/https?:\/\/[^\s<>"]+/i)?.[0])
    .find(Boolean);
  if (link) {
    // Punctuation that ends the sentence around a link is not part of it
    link = link.replace(/[.,;:!?'"]+$/, '');
    if (link.endsWith(')') && !link.includes('(')) link = link.slice(0, -1);
    // The same share handed over again by Android: the app just opens
    if (isRepeatedShare(link)) return null;
    return { key: Date.now(), url: link };
  }
  return text ? { key: Date.now(), text, title } : null;
}

// What a share holds, without its key: the same share handed over twice compares equal
const shareSignature = (share: SharedContent) => JSON.stringify([share.url, share.text, share.title, share.page]);
const handledShares = new Set<string>();

// A share that opened the app (or, without launch_handler support, reloaded it) is read once
// when the app loads, then the address goes back to / so a reload does not add it again.
function takeSharedContent(): SharedContent | null {
  const share = readShare(window.location.href);
  if (window.location.pathname === '/share') window.history.replaceState(null, '', '/');
  if (share) handledShares.add(shareSignature(share));
  return share;
}
const sharedAtStartup = takeSharedContent();

// The manifest's launch_handler asks Chrome to hand a share to the app that is already open
// ("focus-existing") instead of reloading it. Where Chrome does that, the share's address
// arrives through window.launchQueue and the app stays as it was (an item stays open, audio
// keeps playing). The launch that opened the app also comes through here, already handled.
interface LaunchQueue {
  setConsumer(consumer: (params: { targetURL?: string }) => void): void;
}

// generation_status values that mean "still working". Anything else
// ('completed' | 'failed' | 'idle' | 'content_ready') is treated as terminal
// by pollOperationThenRefresh. 'fetching' is the status a refetch sets while it runs.
// 'ready' is deliberately NOT in this list: it means the audio is saved, but Whisper
// transcription and LLM alignment can still be running afterwards. A 'ready' item only
// counts as still-working while current_operation is set (e.g. 'transcribing' or
// 'aligning_content'). Once current_operation is NULL the item is at rest, even if a past
// crash left it stuck on 'ready'. So pollOperationThenRefresh keys on BOTH fields for 'ready'.
const GENERATION_IN_PROGRESS = ['starting', 'fetching', 'extracting_content', 'generating_audio', 'generating_transcript'];

// Any job on the item still running: audio/transcript/refetch work (see above), a summary,
// or summary audio. Takes a full item or the lean status row of POST /content/status.
type JobStatus = Pick<ContentItem, 'generation_status' | 'current_operation' | 'summary_status' | 'summary_audio_status'>;
function isItemBusy(s: JobStatus): boolean {
  const gs = s.generation_status || '';
  return GENERATION_IN_PROGRESS.includes(gs) || (gs === 'ready' && !!s.current_operation)
    || s.summary_status === 'generating' || s.summary_audio_status === 'generating';
}

function App() {
  const [activeTab, setActiveTab] = useState<Tab>('library');
  const [currentPage, setCurrentPage] = useState<Page>('main');
  // What another app shared, until the Add tab takes it (after login when signed out)
  const [shared, setShared] = useState<SharedContent | null>(sharedAtStartup);
  const [currentContent, setCurrentContent] = useState<ContentItem | null>(null);
  // The last item in the player, for the watch's play while no player is open (see below)
  useEffect(() => {
    if (!currentContent) return;
    try {
      localStorage.setItem(LAST_ITEM_KEY, JSON.stringify({
        id: currentContent.id,
        title: currentContent.title,
        subtitle: currentContent.podcast_show_name || currentContent.author || siteWithoutAuthor(currentContent),
        type: currentContent.type,
        duration: currentContent.duration || 0,
      }));
    } catch { /* private mode */ }
  }, [currentContent]);
  // Which fullscreen-player tab to open on next play (e.g. "Read more" → Summary tab)
  const [initialPlayerTab, setInitialPlayerTab] = useState<'summary' | undefined>(undefined);
  // The bookmark the player still has to bring into view, after a tap on it in the library
  const [openAtBookmark, setOpenAtBookmark] = useState<BookmarkTarget | null>(null);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const [commentWarning, setCommentWarning] = useState<{ regenerate: boolean; commentCount: number; maxComments: number } | null>(null);
  // Podcast summaries need a transcript first. Confirm before running Whisper + summary
  const [summaryTranscriptWarning, setSummaryTranscriptWarning] = useState(false);
  // Same warning for "Generate All Summaries" when the batch contains untranscribed podcasts.
  // askAudio: the auto_generate_summary_audio setting is on, so the dialog also asks whether
  // summary audio should be generated (with an opt-in for items that already have summaries).
  // podcastIds: items that need a transcript first, podcast episodes and YouTube videos
  // (videoCount of them are videos, for the dialog's wording)
  const [bulkSummaryWarning, setBulkSummaryWarning] = useState<{ podcastIds: number[]; readyIds: number[]; askAudio: boolean; existingSummaryIds: number[]; videoCount: number } | null>(null);
  const [bulkAudioChecked, setBulkAudioChecked] = useState(true);
  const [bulkAudioExistingChecked, setBulkAudioExistingChecked] = useState(false);

  // Toast shown when the read-only demo account hits a blocked write (the api.ts
  // interceptor broadcasts the event on any 403 with { demo: true }).
  const [showDemoToast, setShowDemoToast] = useState(false);
  const demoToastTimer = useRef<number | null>(null);
  useEffect(() => {
    const onBlocked = () => {
      setShowDemoToast(true);
      if (demoToastTimer.current) window.clearTimeout(demoToastTimer.current);
      demoToastTimer.current = window.setTimeout(() => setShowDemoToast(false), 2500);
    };
    window.addEventListener('wallacast-demo-blocked', onBlocked);
    return () => {
      window.removeEventListener('wallacast-demo-blocked', onBlocked);
      if (demoToastTimer.current) window.clearTimeout(demoToastTimer.current);
    };
  }, []);


  // Theme: dark | light | system
  type ThemeMode = 'dark' | 'light' | 'system';
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const stored = localStorage.getItem('wallacast-theme');
      if (stored === 'light' || stored === 'system') return stored;
      return 'dark';
    } catch { return 'dark'; }
  });
  const [systemPrefersDark, setSystemPrefersDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemPrefersDark);
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    // Phone status bar / browser bar color: the header color in light mode
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark ? '#0f172a' : '#ffffff');
    try { localStorage.setItem('wallacast-theme', themeMode); } catch { /* private mode */ }
  }, [isDark, themeMode]);
  const cycleTheme = () => setThemeMode(m => m === 'dark' ? 'light' : m === 'light' ? 'system' : 'dark');

  // Auth state
  const { user, isAuthenticated, isLoading, checkAuth, logout } = useAuthStore();

  // One page-start line per app start (diagnostics, see playback-log.ts): it shows a reload,
  // and whether Chrome had thrown the page away while the screen was off
  useEffect(() => {
    if (isAuthenticated) logPageStart();
  }, [isAuthenticated]);

  // Remote control by the watch app (remote.ts): only polls while a token allows it
  useEffect(() => {
    if (!isAuthenticated || user?.demo) return;
    return startRemote();
  }, [isAuthenticated, user?.demo]);

  // While no player is open (Wallacast started fresh, or the player was closed), the watch
  // sees the last item, and its play loads that item into the mini player and plays it.
  // resumeLastRef keeps the newest render's helpers (they read preferSummaryAudio).
  const resumeLastRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const lastItem = () => {
      try {
        const raw = localStorage.getItem(LAST_ITEM_KEY);
        return raw ? JSON.parse(raw) as { id: number; title?: string; subtitle?: string | null; type?: string; duration?: number } : null;
      } catch {
        return null;
      }
    };
    resumeLastRef.current = async () => {
      const last = lastItem();
      if (!last) return;
      try {
        const res = await contentAPI.getById(last.id);
        if (!hasPlayableMedia(res.data)) return;
        logPlayback('remote-resume', { to: last.id });
        setCurrentContent(resetIfNearlyFinished(res.data));
        setAutoPlayToken(t => t + 1);
      } catch { /* the item is gone */ }
    };
  });
  useEffect(() => {
    setRemoteIdle({
      run: async (command) => {
        if (command.action === 'play' || command.action === 'toggle') await resumeLastRef.current();
      },
      state: () => {
        try {
          const raw = localStorage.getItem(LAST_ITEM_KEY);
          if (!raw) return null;
          const last = JSON.parse(raw) as { id: number; title?: string; subtitle?: string | null; type?: string; duration?: number };
          return { item_id: last.id, title: last.title ?? null, subtitle: last.subtitle ?? null, type: last.type ?? null, playing: false, position: 0, duration: last.duration ?? 0, loaded: false };
        } catch {
          return null;
        }
      },
    });
    return () => setRemoteIdle(null);
  }, []);

  // Optional "start playing when opening an item" preference (off by default). Refetched
  // when leaving the Settings page so a toggle takes effect without a reload.
  const [autoplayOnOpen, setAutoplayOnOpen] = useState(false);
  useEffect(() => {
    if (!isAuthenticated || currentPage === 'settings') return;
    userSettingsAPI.get('autoplay_on_open')
      .then(res => setAutoplayOnOpen(res.data.value === 'true'))
      .catch(() => { /* keep default off */ });
  }, [isAuthenticated, currentPage]);

  // Global "Prefer summary audio" playback mode: when an item has both the full
  // narration/episode AND summary audio, the summary plays. The toggle lives in the
  // fullscreen player's playback-options panel; persisted as a user setting so it
  // syncs across devices like autoplay/shuffle.
  const [preferSummaryAudio, setPreferSummaryAudioState] = useState(false);
  useEffect(() => {
    if (!isAuthenticated) return;
    userSettingsAPI.get('prefer_summary_audio')
      .then(res => setPreferSummaryAudioState(res.data.value === 'true'))
      .catch(() => { /* keep default off */ });
  }, [isAuthenticated]);
  const setPreferSummaryAudio = (value: boolean) => {
    setPreferSummaryAudioState(value);
    userSettingsAPI.set('prefer_summary_audio', value ? 'true' : 'false').catch(() => {});
  };

  // Get addItem and fetchContent from store
  const { addItem, fetchContent, refreshItem } = useContentStore();

  // Queue state (subscribed so hasNext/hasPrev stay reactive across queue edits,
  // library-context changes, shuffle/autoplay toggles, and the setting toggle)
  useQueueStore(s => s.manualItems);
  useQueueStore(s => s.autoplay);
  useQueueStore(s => s.manualAlwaysAutoplay);
  useQueueStore(s => s.libraryContext);
  useQueueStore(s => s.shuffleNonManual);

  // Bump this counter whenever we swap `currentContent` because of an auto-
  // advance or explicit next/prev click. AudioPlayer watches it and auto-plays
  // the new track once metadata loads. First-click from the library leaves it
  // at 0 so playback stays user-initiated.
  const [autoPlayToken, setAutoPlayToken] = useState(0);

  // Bumped on every library click so a minimized player pops back to
  // fullscreen for the newly opened item. Auto-advance leaves it alone,
  // a track change during background listening must stay in the mini player.
  const [openToken, setOpenToken] = useState(0);

  // Feed staleness (days since last refresh)
  const [feedDaysStale, setFeedDaysStale] = useState(0);

  // Wallabag sync state
  const [wallabagEnabled, setWallabagEnabled] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState(0);

  // Check auth on mount
  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    const launchQueue = (window as Window & { launchQueue?: LaunchQueue }).launchQueue;
    launchQueue?.setConsumer((params) => {
      const share = params.targetURL ? readShare(params.targetURL) : null;
      if (!share || handledShares.has(shareSignature(share))) return;
      handledShares.add(shareSignature(share));
      console.log('[Share] Received from Chrome without a reload');
      setShared(share);
    });
  }, []);

  // A shared link is saved in the background while the app stays where it opens, with a
  // short notice at the bottom. Only when saving fails does the Add tab open, where the save
  // runs again with its progress line and the reason (an archive.ph link for a paywall, for
  // example). Shared text without a link opens the Add tab's Text form.
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  const [shareForAddTab, setShareForAddTab] = useState<SharedContent | null>(null);
  useEffect(() => {
    if (!isAuthenticated || !shared) return;
    const share = shared;
    setShared(null);
    setCurrentPage('main');
    if (share.page && !share.pageHtml) {
      // Unpacked, it comes back here with its address and its text
      setShareNotice('Adding…');
      unpackPage(share.page)
        .then((page) => setShared({ ...share, url: page.url, pageHtml: page.html }))
        .catch((err: Error) => {
          console.error('[Share] The page could not be unpacked:', err);
          setShareNotice('This page could not be read');
        });
      return;
    }
    if (!share.url) {
      setShareForAddTab(share);
      setActiveTab('add');
      return;
    }
    const link = share.url;
    setShareNotice('Adding…');
    contentAPI.create({ type: 'article', url: link, unless_in_library: true, page_html: share.pageHtml } as Partial<ContentItem>)
      .then((res) => {
        addItem(res.data);
        rememberShare(shareKey(share));
        setShareNotice((res.data as { text_replaced?: boolean }).text_replaced ? 'Full text added' : 'Added');
      })
      .catch((err) => {
        if (err?.response?.status === 409) {
          rememberShare(shareKey(share));
          setShareNotice('Already in your library');
          return;
        }
        setShareNotice(null);
        setShareForAddTab(share);
        setActiveTab('add');
      });
  }, [isAuthenticated, shared, addItem]);
  useEffect(() => {
    if (!shareNotice || shareNotice === 'Adding…') return;
    const timer = window.setTimeout(() => setShareNotice(null), 2500);
    return () => window.clearTimeout(timer);
  }, [shareNotice]);

  // Hydrate queue + autoplay preference once authenticated
  useEffect(() => {
    if (!isAuthenticated) return;
    useQueueStore.getState().fetchQueue();
    useQueueStore.getState().hydrateSettings();
  }, [isAuthenticated]);

  // Poll any items whose audio we started generating from the queue flow.
  // When they finish, re-insert at the front of the manual queue.
  useEffect(() => {
    if (!isAuthenticated) return;
    const interval = setInterval(async () => {
      const qs = useQueueStore.getState();
      if (qs.pendingRequeue.size === 0) return;
      for (const id of Array.from(qs.pendingRequeue)) {
        try {
          // Poll the LEAN status endpoint, not getById (which ships the whole item every
          // 5s per pending id). Only fetch the full item once, when audio generation is done.
          const statuses = await contentAPI.getStatuses([id]);
          const status = statuses.data[0];
          if (!status) continue;
          if (status.generation_status === 'completed') {
            const res = await contentAPI.getById(id);
            if (res.data.audio_url) {
              await qs.addToFront(id);
              refreshItem(id);
            }
            // 'completed' is terminal, so stop polling this id either way.
            qs.clearPendingRequeue(id);
          } else if (status.generation_status === 'failed') {
            qs.clearPendingRequeue(id);
          }
        } catch (err) {
          console.error('Pending requeue poll failed:', err);
        }
      }
    }, 5000);
    return () => clearInterval(interval);
  }, [isAuthenticated, refreshItem]);

  // Load feed staleness (days since last refresh)
  useEffect(() => {
    if (isAuthenticated) {
      podcastAPI.getLastRefresh().then(res => {
        if (res.data.lastRefresh) {
          const days = Math.floor((Date.now() - new Date(res.data.lastRefresh).getTime()) / 86400000);
          setFeedDaysStale(days);
        }
      }).catch(() => {});
    }
  }, [isAuthenticated]);

  // Load Wallabag status
  useEffect(() => {
    if (isAuthenticated) {
      loadWallabagStatus();
    }
  }, [isAuthenticated]);

  const loadWallabagStatus = async () => {
    try {
      const response = await wallabagAPI.getStatus();
      setWallabagEnabled(response.data.enabled);
      setLastSync(response.data.lastSync);
      setPendingChanges(response.data.pendingChanges);
    } catch (err) {
      // Silently fail - Wallabag is optional
      console.error('Failed to load Wallabag status:', err);
    }
  };

  // API tokens that hit a limit since the user last dismissed the notice. Loaded once per app
  // load or login, never for the read-only demo. Kept with the user id, so a later login in
  // the same tab never shows the previous user's notice.
  const [tokenAlerts, setTokenAlerts] = useState<{ userId: number; alerts: TokenAlert[] } | null>(null);
  const userId = user?.id;
  const isDemoUser = !!user?.demo;
  useEffect(() => {
    if (!isAuthenticated || userId === undefined || isDemoUser) return;
    authAPI.tokenAlerts()
      .then(res => setTokenAlerts({ userId, alerts: res.data.alerts }))
      .catch(err => console.error('Failed to load token limit alerts:', err));
  }, [isAuthenticated, userId, isDemoUser]);
  const shownTokenAlerts = tokenAlerts && tokenAlerts.userId === userId && !isDemoUser ? tokenAlerts.alerts : [];
  const dismissTokenAlerts = () => {
    setTokenAlerts(null);
    authAPI.markTokenAlertsSeen().catch(err => console.error('Failed to dismiss token limit alerts:', err));
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      // Full bidirectional sync: pull from Wallabag, then push local changes
      const response = await wallabagAPI.sync();
      console.log('Sync result:', response.data);

      // Refresh the library to show new items
      await fetchContent();

      // Reload status (pending changes should now be 0)
      await loadWallabagStatus();

      const { pulled, pushed, errors } = response.data;
      // pulled/pushed only count entries that actually CHANGED (the backend checks many
      // more and skips the up-to-date ones), so say so instead of a scary raw number.
      let message = pulled === 0 && pushed === 0
        ? 'Sync complete: everything already in sync'
        : `Sync complete: ${pulled} updated from Wallabag, ${pushed} pushed`;
      if (errors.length > 0) {
        console.warn('Sync completed with errors:', errors);
        message += `, ${errors.length} error${errors.length !== 1 ? 's' : ''} (see server logs)`;
      }
      alert(message);
    } catch (err) {
      console.error('Sync failed:', err);
      alert('Sync failed. Check your connection and try again.');
    } finally {
      setSyncing(false);
    }
  };

  // Close user menu when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
        setShowUserMenu(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Restart-if-nearly-finished: every way into the player (library click, queue
  // click, next/prev, auto-advance) runs the item through this first. When the
  // effective audio sits within seconds of its end, the track counts as finished
  // and starts over instead of resuming into its final moments. 10 seconds for
  // full audio (the Apple Podcasts / Pocket Casts convention), 5 for the much
  // shorter summary audio. Only the effective variant's position is touched,
  // never both, because card progress is original-audio-only by design.
  const resetIfNearlyFinished = (item: ContentItem): ContentItem => {
    // A video counts as the full audio: its position and length are the original's
    const variant = getEffectiveAudio(videoPlaysHere(item) ? { ...item, audio_url: item.url } : item, preferSummaryAudio);
    if (!variant) return item;
    const pos = (variant === 'summary' ? item.summary_playback_position : item.playback_position) || 0;
    const dur = (variant === 'summary' ? item.summary_audio_duration : item.duration) || 0;
    const threshold = variant === 'summary' ? 5 : 10;
    if (dur > 0 && pos > 0 && dur - pos < threshold) {
      return variant === 'summary'
        ? { ...item, summary_playback_position: 0 }
        : { ...item, playback_position: 0 };
    }
    return item;
  };

  // The next item's full details (text, transcript, read-along, comments), fetched while the
  // current item plays and the page runs normally, so moving on in the background has them at
  // once. Kept for PREFETCH_FRESH_MS, at most the last 3. When shuffle, the queue or the item
  // changes, the new next item is fetched (a fetch for an item that then does not come next is
  // the only extra download).
  const PREFETCH_FRESH_MS = 15 * 60 * 1000;
  const prefetchedRef = useRef<Map<number, { item: ContentItem; at: number }>>(new Map());
  const prefetchNext = () => {
    const id = currentContent?.id;
    if (!id) return;
    const qs = useQueueStore.getState();
    const next = qs.getNextItem(id) ?? qs.peekNextItem(id);
    if (!next || !hasPlayableMedia(next)) return;
    const have = prefetchedRef.current.get(next.id);
    if (have && Date.now() - have.at < PREFETCH_FRESH_MS) return;
    contentAPI.getById(next.id)
      .then((res) => {
        const map = prefetchedRef.current;
        map.delete(next.id);
        map.set(next.id, { item: res.data, at: Date.now() });
        while (map.size > 3) map.delete(map.keys().next().value as number);
      })
      .catch(() => { /* the switch then fetches the details itself */ });
  };
  // 10 s after an item opens, and again when shuffle or the queue changes what comes next
  const queueManualItems = useQueueStore(s => s.manualItems);
  const queueShuffle = useQueueStore(s => s.shuffleNonManual);
  useEffect(() => {
    const timer = setTimeout(prefetchNext, 10_000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentContent?.id, queueShuffle, queueManualItems]);

  // Opens the next (or previous) item to play at once, with the position saved this session
  // (session-positions.ts): from its prefetched full details when they are there, else from the
  // library list's copy while its full details load in the background. Waiting for those first
  // took 41 and 74 s on a page in the background (2026-11-21), and by then Android let the page
  // start no sound. The details replace the copy while the same item is still open. Its audio
  // address is the same, so AudioPlayer goes on playing without a reload. Returns which copy
  // opened, for the [Playback] log.
  const openFromList = (item: ContentItem): 'prefetched' | 'list' => {
    const pre = prefetchedRef.current.get(item.id);
    if (pre && Date.now() - pre.at < PREFETCH_FRESH_MS) {
      prefetchedRef.current.delete(item.id);
      setCurrentContent(resetIfNearlyFinished(withSessionPosition(pre.item)));
      return 'prefetched';
    }
    setCurrentContent(resetIfNearlyFinished(withSessionPosition(item)));
    const startedAt = Date.now();
    contentAPI.getById(item.id)
      .then((res) => {
        const fresh = resetIfNearlyFinished(withSessionPosition(res.data));
        setCurrentContent(current => (current && current.id === item.id ? fresh : current));
        const ms = Date.now() - startedAt;
        if (ms > 2000) logPlayback('details-late', { id: item.id, load: ms });
      })
      .catch(() => logPlayback('details-failed', { id: item.id }));
    return 'list';
  };

  // Called from LibraryTab when the user clicks a library item. Captures the
  // current filter as a "play context" (Spotify-style) so the non-manual
  // auto-queue can be derived from it. By default the first click loads the
  // track without playing it, and the opt-in autoplay_on_open setting flips that.
  const handlePlayContent = (content: ContentItem, opts?: { tab?: 'summary'; bookmark?: BookmarkTarget }) => {
    const { typeFilter, facets, tagFilter, searchQuery, bookmarks } = useContentStore.getState();
    // Opening another item ends a chain that stopped (see playback-log.ts)
    if (playbackChainOpen()) logPlayback('library-open', { to: content.id }, true);
    useQueueStore.getState().setLibraryContext({ typeFilter, facets, tags: tagFilter, searchQuery, bookmarks }, content.id);
    setInitialPlayerTab(opts?.tab);
    setOpenAtBookmark(opts?.bookmark ?? null);
    setOpenToken(t => t + 1);
    const item = resetIfNearlyFinished(content);
    setCurrentContent(item);
    // A tap on a bookmark is for reading it, so it never starts the audio
    if (autoplayOnOpen && !opts?.bookmark && hasPlayableMedia(item)) setAutoPlayToken(t => t + 1);
  };

  // Play a queue item explicitly (clicking a row in the Queue tab). Accepts
  // either a manual QueueItem or a derived non-manual ContentItem. Items
  // without audio trigger the generate-or-skip prompt (only manuals can be
  // in this state, non-manual stream filters audio-less items out).
  const handlePlayQueueItem = async (item: ContentItem) => {
    logPlayback('pick', { id: currentContent?.id, to: item.id });
    if (hasPlayableMedia(item)) {
      try {
        const res = await contentAPI.getById(item.id);
        setCurrentContent(resetIfNearlyFinished(res.data));
      } catch {
        setCurrentContent(resetIfNearlyFinished(item));
      }
      setAutoPlayToken(t => t + 1);
      return;
    }
    // A video that plays only on YouTube (embed_blocked) opens, with its "YouTube only" notice.
    // Audio cannot be made for it, so it gets no generate question.
    if (item.type === 'video') {
      try {
        const res = await contentAPI.getById(item.id);
        setCurrentContent(res.data);
      } catch {
        setCurrentContent(item);
      }
      logPlayback('next', { id: currentContent?.id, to: item.id, from: 'queue', type: item.type, play: false, reason: 'youtube only' }, true);
      return;
    }
    const qs = useQueueStore.getState();
    const queueRow = qs.manualItems.find(m => m.id === item.id);
    if (!queueRow) return; // defensive, should not happen
    const askedAt = Date.now();
    const proceed = confirm(
      `"${item.title}" has no audio yet.${isVeryLongArticle(item) ? ` Note: it is very long (${textLength(item).toLocaleString('en-US')} characters).` : ''} Generate it now? Your queue will continue to the next item, and this one will move to the top of the queue once audio is ready.`
    );
    logPlayback('asked', { to: item.id, generate: proceed, open: Date.now() - askedAt }, !proceed);
    if (!proceed) return;
    qs.markPendingRequeue(item.id);
    await qs.removeFromQueue(queueRow.queue_id);
    try {
      await contentAPI.generateAudio(item.id, false);
      refreshItem(item.id);
    } catch (err) {
      console.error('Failed to start audio generation:', err);
      qs.clearPendingRequeue(item.id);
      alert(serverError(err, 'Failed to start audio generation'));
      return;
    }
    advanceToNextTrack('skip');
  };

  // Advance to the next track in the queue (manual first, then non-manual if
  // autoplay is on). When we hit a manual item with no audio, prompt the user
  // to generate-or-skip, then continue looking for a playable next item.
  //
  // Regardless of mode, the current manual item is cleared first (it's been
  // played or skipped).
  // `mode` = 'ended': track ended naturally. Respects autoplay gating via getNextItem.
  // `mode` = 'skip': user hit skip-next. Ignores autoplay gating via peekNextItem.
  // `play`: whether the next item starts playing. A track that ended was playing, so it
  // always does. A skip passes whether the audio was playing, so skipping from an item that
  // is paused or was only opened opens the next one paused too.
  const advanceToNextTrack = async (mode: 'ended' | 'skip', play = true) => {
    const currentId = currentContent?.id ?? null;

    if (currentId !== null) {
      const qs0 = useQueueStore.getState();
      const currentRow = qs0.manualItems.find(m => m.id === currentId);
      if (currentRow) qs0.removeFromQueue(currentRow.queue_id);
    }

    while (true) {
      const qs = useQueueStore.getState();
      const nextItem = mode === 'skip'
        ? qs.peekNextItem(currentId)
        : qs.getNextItem(currentId);
      if (!nextItem) {
        logPlayback('stop', { id: currentId, mode, reason: noNextReason(mode), queue: qs.manualItems.length }, true);
        return;
      }
      const from = qs.manualItems.some(m => m.id === nextItem.id) ? 'queue' : 'up-next';
      if (hasPlayableMedia(nextItem)) {
        const load = openFromList(nextItem);
        logPlayback('next', { id: currentId, to: nextItem.id, from, type: nextItem.type, load, play }, !play);
        if (play) setAutoPlayToken(t => t + 1);
        return;
      }
      // Manual item without audio, prompt user
      const queueRow = qs.manualItems.find(m => m.id === nextItem.id);
      if (!queueRow) {
        // Non-manual item without audio: the skip button navigates the whole
        // filtered stream now, so just OPEN it for reading (no play attempt,
        // no generate prompt). Autoplay never lands here (getNextItem only
        // gives non-manual items with something to play).
        try {
          const res = await contentAPI.getById(nextItem.id);
          setCurrentContent(res.data);
        } catch {
          setCurrentContent(nextItem);
        }
        logPlayback('next', { id: currentId, to: nextItem.id, from, type: nextItem.type, play: false, reason: 'no audio' }, true);
        return;
      }
      // A queued video that plays only on YouTube (embed_blocked). Audio cannot be made for it,
      // so there is no generate question: the next button opens it, and a track that ended
      // passes it by (it leaves the queue like a played item).
      if (nextItem.type === 'video') {
        if (mode === 'skip') {
          try {
            const res = await contentAPI.getById(nextItem.id);
            setCurrentContent(res.data);
          } catch {
            setCurrentContent(nextItem);
          }
          logPlayback('next', { id: currentId, to: nextItem.id, from, type: nextItem.type, play: false, reason: 'youtube only' }, true);
          return;
        }
        logPlayback('passed', { to: nextItem.id, reason: 'youtube only' });
        qs.removeFromQueue(queueRow.queue_id);
        continue;
      }
      const askedAt = Date.now();
      const shouldGenerate = confirm(
        `"${nextItem.title}" has no audio yet.${isVeryLongArticle(nextItem) ? ` Note: it is very long (${textLength(nextItem).toLocaleString('en-US')} characters).` : ''} Generate it now? We'll continue to the next item, and this one will move to the top of the queue when audio is ready.`
      );
      logPlayback('asked', { to: nextItem.id, generate: shouldGenerate, open: Date.now() - askedAt });
      if (shouldGenerate) {
        qs.markPendingRequeue(nextItem.id);
        qs.removeFromQueue(queueRow.queue_id);
        contentAPI.generateAudio(nextItem.id, false)
          .then(() => refreshItem(nextItem.id))
          .catch((err) => {
            console.error('Failed to start audio generation:', err);
            qs.clearPendingRequeue(nextItem.id);
          });
      } else {
        qs.removeFromQueue(queueRow.queue_id);
      }
      // Loop, try the new "next" after mutation
    }
  };

  // Why advanceToNextTrack found nothing, for the [Playback] log
  const noNextReason = (mode: 'ended' | 'skip'): string => {
    const qs = useQueueStore.getState();
    if (mode === 'ended' && !qs.autoplay) return 'autoplay off';
    if (!qs.libraryContext) return 'no library list';
    return 'end of the list';
  };

  const handleTrackEnded = () => {
    advanceToNextTrack('ended');
  };

  // `wasPlaying`: whether the audio was playing when the button was pressed (see
  // advanceToNextTrack). Previous follows the same rule.
  const handleSkipNext = (wasPlaying: boolean) => {
    logPlayback('skip', { id: currentContent?.id, playing: wasPlaying });
    advanceToNextTrack('skip', wasPlaying);
  };

  const handleSkipPrev = async (wasPlaying: boolean) => {
    logPlayback('prev', { id: currentContent?.id, playing: wasPlaying });
    const prev = useQueueStore.getState().getPrevItem(currentContent?.id ?? null);
    if (!prev) {
      logPlayback('stop', { id: currentContent?.id, reason: 'nothing before' }, true);
      return;
    }
    // An item without audio just opens for reading, with its full details, as it always did
    if (!hasPlayableMedia(prev)) {
      let item: ContentItem;
      try {
        const res = await contentAPI.getById(prev.id);
        item = res.data;
      } catch {
        item = prev;
      }
      setCurrentContent(resetIfNearlyFinished(item));
      logPlayback('next', { id: currentContent?.id, to: item.id, from: 'prev', type: item.type, play: false }, true);
      return;
    }
    // Plays only when the audio was playing
    const play = wasPlaying;
    const load = openFromList(prev);
    logPlayback('next', { id: currentContent?.id, to: prev.id, from: 'prev', type: prev.type, load, play }, !play);
    if (play) setAutoPlayToken(t => t + 1);
  };

  // Derived: is there a next/prev track from where we are right now?
  // Both use the "peek" variants. The UI buttons always enable as long
  // as there's somewhere to go, regardless of autoplay gating.
  const hasPrevTrack = !!useQueueStore.getState().getPrevItem(currentContent?.id ?? null);
  const hasNextTrack = !!useQueueStore.getState().peekNextItem(currentContent?.id ?? null);

  // Every item opened in the player stays reachable with previous for a while, also once
  // archived (queueStore PLAYED_REACHABLE_MS)
  useEffect(() => {
    if (currentContent?.id) useQueueStore.getState().markPlayed(currentContent.id);
  }, [currentContent?.id]);

  // Shared "fire an operation, then refresh once it finishes" helper. Polls the LEAN
  // status endpoint every 2s (getStatuses, a few hundred bytes) until generation
  // leaves its in-progress state, THEN fetches the full item exactly once via getById and
  // applies it to BOTH the open player (if still on that item) and the library store (so
  // cards stop going stale). Replaces the old one-shot 1s setTimeout reloads that always
  // lost the race (refetch takes >1s, transcription takes minutes) and never touched the store.
  // Refetch sets generation_status 'fetching' while it runs (then 'completed'/'failed'), so
  // this correctly waits it out just like audio/transcript generation.
  // Items one of the pollers below is following, counted because an audio job and a
  // summary can overlap. The open-item follower further down skips them, so no item is
  // polled twice.
  const appPolledRef = useRef(new Map<number, number>());
  const markAppPolled = (id: number, on: boolean) => {
    const count = (appPolledRef.current.get(id) || 0) + (on ? 1 : -1);
    if (count > 0) appPolledRef.current.set(id, count);
    else appPolledRef.current.delete(id);
  };

  const pollOperationThenRefresh = (id: number) => {
    let tries = 0;
    const maxTries = 300; // ~10 minutes at 2s intervals
    markAppPolled(id, true);
    const poll = async () => {
      tries++;
      try {
        const statuses = await contentAPI.getStatuses([id]);
        const status = statuses.data[0];
        // Push the cheap status fields into the store on EVERY tick, so the library card
        // shows the progress banner for player-started operations too. Cards render from
        // the store, and it used to learn about the operation only at the very end. The
        // open player gets them too, so its Transcript tab says the transcript is being
        // made (and hides its Generate buttons) for as long as the job runs.
        if (status) {
          useContentStore.getState().updateItem(id, status);
          setCurrentContent(prev => (prev && prev.id === id ? { ...prev, ...status } : prev));
        }
        // 'ready' means the audio landed, but transcription/alignment may still be running,
        // so keep polling while current_operation is set (it goes NULL when the item rests).
        const gs = status?.generation_status || '';
        const inProgress = !!status && (GENERATION_IN_PROGRESS.includes(gs)
          || (gs === 'ready' && !!status.current_operation));
        if (inProgress && tries < maxTries) {
          setTimeout(poll, 2000);
          return;
        }
        // Done (or gave up): fetch the full item once, apply to player + store.
        const response = await contentAPI.getById(id);
        setCurrentContent(prev => (prev && prev.id === id ? response.data : prev));
        useContentStore.getState().updateItem(id, response.data);
        markAppPolled(id, false);
      } catch (err) {
        console.error('pollOperationThenRefresh failed:', err);
        markAppPolled(id, false);
      }
    };
    // First tick immediately: the start endpoints set their in-progress status before
    // responding, so the card banner appears right away instead of after two seconds.
    poll();
  };

  const handleRefetchContent = async () => {
    if (!currentContent) return;

    try {
      await contentAPI.refetch(currentContent.id);
      pollOperationThenRefresh(currentContent.id);
    } catch (error) {
      console.error('Failed to refetch content:', error);
      alert(serverError(error, 'Failed to refetch content'));
    }
  };

  const doGenerateAudio = async (regenerate: boolean, excludeComments: boolean) => {
    if (!currentContent) return;
    try {
      await contentAPI.generateAudio(currentContent.id, regenerate, excludeComments);
      pollOperationThenRefresh(currentContent.id);
    } catch (error) {
      console.error('Failed to generate audio:', error);
      alert(serverError(error, 'Failed to generate audio'));
    }
  };

  const handleGenerateAudio = async (regenerate: boolean) => {
    if (!currentContent) return;

    if (isVeryLongArticle(currentContent) && !confirm(`This article is very long (${(currentContent.content || '').length.toLocaleString('en-US')} characters). Generate audio anyway?`)) return;

    if (currentContent.comment_count && currentContent.comment_count > 0) {
      let maxComments = 50;
      try {
        const res = await userSettingsAPI.get('max_narrated_comments');
        if (res.data.value) maxComments = parseInt(res.data.value, 10) || 50;
      } catch { /* use default */ }
      if (currentContent.comment_count > maxComments) {
        setCommentWarning({ regenerate, commentCount: currentContent.comment_count, maxComments });
        return;
      }
    }

    doGenerateAudio(regenerate, false);
  };

  const handleRemoveAudio = async () => {
    if (!currentContent) return;
    try {
      await contentAPI.update(currentContent.id, { audio_data: null, audio_url: null });
      const response = await contentAPI.getById(currentContent.id);
      setCurrentContent(response.data);
    } catch (error) {
      console.error('Failed to remove audio:', error);
      alert('Failed to remove audio');
    }
  };

  const startSummaryGeneration = async (regenerate: boolean, generateTranscript: boolean) => {
    if (!currentContent) return;
    const id = currentContent.id;
    try {
      await contentAPI.generateSummary(id, regenerate, generateTranscript);
      // Reflect "generating" immediately in BOTH the open player and the library store, so
      // the card badge and the LibraryTab poller kick in for player-started summaries too.
      setCurrentContent(prev => (prev && prev.id === id ? { ...prev, summary_status: 'generating' } : prev));
      useContentStore.getState().updateItem(id, { summary_status: 'generating' });
      markAppPolled(id, true);
      let tries = 0;
      const maxTries = generateTranscript ? 200 : 30; // transcription first can take many minutes
      // Poll the LEAN status endpoint (a few hundred bytes) instead of getById (which
      // ships the full transcript + word timestamps + alignment every tick). Only when
      // summary_status leaves 'generating' do we fetch the full item once.
      const poll = async () => {
        tries++;
        try {
          const statuses = await contentAPI.getStatuses([id]);
          const status = statuses.data[0];
          if (status) useContentStore.getState().updateItem(id, status);
          // Keep polling through a chained summary-audio TTS too (the
          // auto_generate_summary_audio setting fires it right after the text).
          const stillWorking = !!status &&
            (status.summary_status === 'generating' || status.summary_audio_status === 'generating');
          if (stillWorking && tries < maxTries) {
            // Reflect the cheap status fields so the UI keeps animating, keep polling.
            setCurrentContent(prev => (prev && prev.id === id ? { ...prev, ...status } : prev));
            setTimeout(poll, 3000);
          } else {
            // Summary finished (or we hit the try cap). Fetch the full item once and apply
            // it to the player AND the store so the card learns the final state too.
            const response = await contentAPI.getById(id);
            setCurrentContent(prev => (prev && prev.id === id ? response.data : prev));
            useContentStore.getState().updateItem(id, response.data);
            markAppPolled(id, false);
          }
        } catch {
          // Stop polling on error. The open-item follower takes over while the player shows it.
          markAppPolled(id, false);
        }
      };
      setTimeout(poll, 3000);
    } catch (error) {
      console.error('Failed to generate summary:', error);
      alert(serverError(error, 'Failed to generate summary'));
    }
  };

  // TTS of the summary (a second, independent audio). Same lean-poll shape as
  // startSummaryGeneration; short job, so a lower try cap suffices.
  const startSummaryAudioGeneration = async (id: number) => {
    try {
      await contentAPI.generateSummaryAudio(id);
      setCurrentContent(prev => (prev && prev.id === id ? { ...prev, summary_audio_status: 'generating' as const } : prev));
      useContentStore.getState().updateItem(id, { summary_audio_status: 'generating' });
      markAppPolled(id, true);
      let tries = 0;
      const maxTries = 60;
      const poll = async () => {
        tries++;
        try {
          const statuses = await contentAPI.getStatuses([id]);
          const status = statuses.data[0];
          if (status) useContentStore.getState().updateItem(id, status);
          if (status && status.summary_audio_status === 'generating' && tries < maxTries) {
            setCurrentContent(prev => (prev && prev.id === id ? { ...prev, ...status } : prev));
            setTimeout(poll, 3000);
          } else {
            const response = await contentAPI.getById(id);
            setCurrentContent(prev => (prev && prev.id === id ? response.data : prev));
            useContentStore.getState().updateItem(id, response.data);
            markAppPolled(id, false);
          }
        } catch {
          // Stop polling on error. The open-item follower takes over while the player shows it.
          markAppPolled(id, false);
        }
      };
      setTimeout(poll, 3000);
    } catch (error) {
      console.error('Failed to generate summary audio:', error);
      alert(serverError(error, 'Failed to generate summary audio'));
    }
  };

  const handleGenerateSummaryAudio = () => {
    if (!currentContent) return;
    startSummaryAudioGeneration(currentContent.id);
  };

  // The stop button on the player's progress line (same call as a library card's)
  const handleCancelGeneration = async () => {
    if (!currentContent) return;
    const id = currentContent.id;
    try {
      await contentAPI.cancelGeneration(id);
      const response = await contentAPI.getById(id);
      setCurrentContent(prev => (prev && prev.id === id ? response.data : prev));
      useContentStore.getState().updateItem(id, response.data);
    } catch (error) {
      console.error('Failed to cancel generation:', error);
    }
  };

  // The X on a red error box in the player. Same as a library card's: the box goes at
  // once (player and card), then the server clears the stored error.
  const handleDismissError = async (kind: 'generation' | 'summary' | 'summary_audio') => {
    if (!currentContent) return;
    const id = currentContent.id;
    const cleared: Partial<ContentItem> = kind === 'summary_audio'
      ? { summary_audio_status: 'idle', summary_audio_error: undefined }
      : kind === 'summary'
        ? { summary_status: 'idle', summary_error: undefined }
        : { generation_status: 'idle', generation_error: undefined, current_operation: undefined, generation_progress: 0 };
    setCurrentContent(prev => (prev && prev.id === id ? { ...prev, ...cleared } : prev));
    useContentStore.getState().updateItem(id, cleared);
    try {
      const dismiss: ContentUpdate = kind === 'summary_audio'
        ? { dismiss_summary_audio_error: true }
        : kind === 'summary' ? { dismiss_summary_error: true } : { dismiss_generation_error: true };
      await contentAPI.update(id, dismiss);
    } catch (error) {
      console.error('Failed to dismiss error:', error);
      refreshItem(id);
    }
  };

  // Keeps the open item live while any job on it runs, whatever started the job: a library
  // card, a bulk action, the Add tab's automatic generation, or a job already running when
  // the item opened. Jobs started from the player have their own poller above, so their
  // ids are skipped. Every 2 seconds the lean status goes into the player and the store,
  // and when the job ends the full item is fetched once (new audio, transcript, summary).
  // The store counts as a source because a library card's handlers only update the store.
  const openId = currentContent?.id ?? null;
  const openBusyInStore = useContentStore(s => {
    const item = openId === null ? undefined : s.allItems.find(i => i.id === openId);
    return !!item && isItemBusy(item);
  });
  const openBusy = openBusyInStore || (!!currentContent && isItemBusy(currentContent));
  useEffect(() => {
    if (openId === null || !openBusy) return;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      if (!appPolledRef.current.has(openId)) {
        try {
          const status = (await contentAPI.getStatuses([openId])).data[0];
          if (cancelled) return;
          if (status) {
            useContentStore.getState().updateItem(openId, status);
            if (!isItemBusy(status)) {
              const response = await contentAPI.getById(openId);
              if (cancelled) return;
              setCurrentContent(prev => (prev && prev.id === openId ? response.data : prev));
              useContentStore.getState().updateItem(openId, response.data);
              return;
            }
            setCurrentContent(prev => (prev && prev.id === openId ? { ...prev, ...status } : prev));
          }
        } catch (err) {
          console.error('Open item status poll failed:', err);
        }
      }
      if (!cancelled) timer = window.setTimeout(tick, 2000);
    };
    timer = window.setTimeout(tick, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [openId, openBusy]);

  const handleGenerateSummary = async (regenerate: boolean) => {
    if (!currentContent) return;
    // Podcast and video summaries are made from the TRANSCRIPT. If there is none yet,
    // confirm before running the transcription (Whisper, or Gemini for a video) + summary
    if ((currentContent.type === 'podcast_episode' || currentContent.type === 'video') && !(currentContent.transcript || '').trim()) {
      setSummaryTranscriptWarning(true);
      return;
    }
    await startSummaryGeneration(regenerate, false);
  };

  const handleRemoveSummary = async () => {
    if (!currentContent) return;
    const id = currentContent.id;
    try {
      await contentAPI.update(id, { summary: null });
      const response = await contentAPI.getById(id);
      setCurrentContent(prev => (prev && prev.id === id ? response.data : prev));
    } catch (error) {
      console.error('Failed to remove summary:', error);
      alert('Failed to remove summary');
    }
  };

  const handleRegenerateTranscript = async () => {
    if (!currentContent) return;
    try {
      await contentAPI.update(currentContent.id, { regenerate_transcript: true });
      pollOperationThenRefresh(currentContent.id);
    } catch (error) {
      console.error('Failed to regenerate transcript:', error);
      alert(serverError(error, 'Failed to regenerate transcript'));
    }
  };

  // Callback for AddTab when content is added
  const handleContentAdded = (item: ContentItem) => {
    addItem(item);
  };

  const handleBulkGenerateAudio = async () => {
    setShowUserMenu(false);

    // Fetch user's max comment limit
    let COMMENT_THRESHOLD = 50;
    try {
      const res = await userSettingsAPI.get('max_narrated_comments');
      if (res.data.value) COMMENT_THRESHOLD = parseInt(res.data.value, 10) || 50;
    } catch { /* use default */ }

    // Deliberately the WHOLE library, not the filtered view: an active filter is easy
    // to forget and silently shrank these batches (user decision 2026-08-18, after an
    // audio-facet filter made the bulk flows skip most of the library). Archived items
    // stay excluded. The select-mode bulk actions remain selection-scoped, of course.
    const libraryItems = useContentStore.getState().allItems;
    const allEligible = libraryItems.filter(
      item => (item.type === 'article' || item.type === 'text') && !item.is_archived && !item.audio_url &&
              (!item.generation_status || item.generation_status === 'idle' || item.generation_status === 'failed')
    );

    if (allEligible.length === 0) {
      alert('No items need audio generation.');
      return;
    }

    // Split into generateable and skipped (too many comments, or very long article).
    // <= not <, matching LibraryTab's selection-scoped version of this same check:
    // an item with EXACTLY the threshold count should generate, not skip (found
    // 2026-08-22, the two flows had drifted onto opposite sides of that boundary).
    const notTooChatty = allEligible.filter(item => !item.comment_count || item.comment_count <= COMMENT_THRESHOLD);
    const skippedItems = allEligible.filter(item => item.comment_count && item.comment_count > COMMENT_THRESHOLD);
    const eligibleItems = notTooChatty.filter(item => !isVeryLongArticle(item));
    const skippedLong = notTooChatty.length - eligibleItems.length;

    let message = `Generate audio for ${eligibleItems.length} item${eligibleItems.length !== 1 ? 's' : ''}?`;
    if (skippedItems.length > 0) {
      message += `\n\nSkipping ${skippedItems.length} item${skippedItems.length !== 1 ? 's' : ''} with ${COMMENT_THRESHOLD}+ comments. Generate those manually.`;
    }
    if (skippedLong > 0) {
      message += `\n\nSkipping ${skippedLong} very long article${skippedLong !== 1 ? 's' : ''} (over 100,000 characters). Generate those manually.`;
    }

    if (eligibleItems.length === 0) {
      alert(`All ${allEligible.length} item${allEligible.length !== 1 ? 's' : ''} have ${COMMENT_THRESHOLD}+ comments. Generate audio manually for these.`);
      return;
    }

    const confirmed = confirm(message);
    if (!confirmed) return;

    let started = 0;
    let failedStarts = 0;
    for (const item of eligibleItems) {
      try {
        await contentAPI.generateAudio(item.id, false);
        started++;
        refreshItem(item.id);
      } catch (error) {
        failedStarts++;
        console.error(`Failed to start audio generation for item ${item.id}:`, error);
      }
    }

    if (started > 0 || failedStarts > 0) {
      let summary = started > 0
        ? `Started audio generation for ${started} article${started !== 1 ? 's' : ''}.`
        : 'Nothing was started.';
      if (skippedItems.length > 0) {
        summary += ` Skipped ${skippedItems.length} with ${COMMENT_THRESHOLD}+ comments.`;
      }
      if (failedStarts > 0) {
        summary += ` ${failedStarts} item${failedStarts !== 1 ? 's' : ''} could not be started (server unreachable?). Run this again to retry them.`;
      }
      alert(summary);
    }
  };

  // Kick off summaries for a mixed batch: readyIds summarize directly; podcastIds get
  // a transcript first (generate_transcript=true), then the summary chains server-side.
  // opts.generateAudio: explicit answer from the dialog (overrides the setting per item);
  // opts.existingSummaryAudioIds: items that already have a summary and only need its audio.
  const startBulkSummaries = async (
    readyIds: number[],
    podcastIds: number[],
    opts?: { generateAudio?: boolean; existingSummaryAudioIds?: number[] }
  ) => {
    const podcastSet = new Set(podcastIds);
    let started = 0;
    let failed = 0;
    for (const id of [...readyIds, ...podcastIds]) {
      try {
        await contentAPI.generateSummary(id, false, podcastSet.has(id), opts?.generateAudio);
        started++;
        refreshItem(id);
      } catch (error) {
        failed++;
        console.error(`Failed to start summary generation for item ${id}:`, error);
      }
    }
    let audioStarted = 0;
    for (const id of opts?.existingSummaryAudioIds || []) {
      try {
        await contentAPI.generateSummaryAudio(id);
        audioStarted++;
        refreshItem(id);
      } catch (error) {
        failed++;
        console.error(`Failed to start summary audio generation for item ${id}:`, error);
      }
    }
    // Failed STARTS must be reported loudly: a server restart mid-batch once made 84
    // start requests fail with nothing but console errors, which read as items being
    // silently skipped (the items stay idle, so no red error box appears either).
    if (started > 0 || audioStarted > 0 || failed > 0) {
      const parts: string[] = [];
      if (started > 0) parts.push(`summary generation for ${started} item${started !== 1 ? 's' : ''}`);
      if (audioStarted > 0) parts.push(`summary audio for ${audioStarted} existing summar${audioStarted !== 1 ? 'ies' : 'y'}`);
      const failNote = failed > 0
        ? ` ${failed} item${failed !== 1 ? 's' : ''} could not be started (server unreachable?). Run this again to retry them.`
        : '';
      alert(`${parts.length > 0 ? `Started ${parts.join(' and ')}.` : 'Nothing was started.'}${failNote}`);
    }
  };

  const handleBulkGenerateSummaries = async () => {
    setShowUserMenu(false);

    // No comment cutoff for summaries. Eligible = articles/texts/podcasts without a
    // summary and not already generating one. Podcasts summarize their transcript,
    // episodes without one get the transcript-first warning below.
    // Whole library, not the filtered view (same decision as bulk audio above):
    // the run that looked like it "skipped" 84 items was really an audio-facet
    // filter quietly feeding this flow only the 55 items that matched it.
    const libraryItems = useContentStore.getState().allItems;
    const eligibleItems = libraryItems.filter(
      item => (item.type === 'article' || item.type === 'text' || item.type === 'podcast_episode' || item.type === 'video') && !item.is_archived &&
              !item.summary_generated_at && item.summary_status !== 'generating'
    );

    // Podcasts and videos summarize their transcript, so the ones without one get it first
    const needsTranscript = (i: ContentItem) => (i.type === 'podcast_episode' || i.type === 'video') && !hasWordTimings(i);
    const podcastIds = eligibleItems.filter(needsTranscript).map(i => i.id);
    const readyIds = eligibleItems.filter(i => !needsTranscript(i)).map(i => i.id);
    const videoCount = eligibleItems.filter(i => needsTranscript(i) && i.type === 'video').length;

    // The audio question only appears when the auto_generate_summary_audio setting
    // is on; off keeps this flow exactly as before.
    let askAudio = false;
    try {
      const res = await userSettingsAPI.get('auto_generate_summary_audio');
      askAudio = res.data.value === 'true';
    } catch { /* keep false */ }
    const existingSummaryIds = askAudio
      ? libraryItems.filter(item =>
          (item.type === 'article' || item.type === 'text' || item.type === 'podcast_episode' || item.type === 'video') && !item.is_archived &&
          !!item.summary_generated_at && !item.summary_audio_url && item.summary_audio_status !== 'generating'
        ).map(i => i.id)
      : [];

    // Even with nothing left to summarize, the dialog must still open in its
    // audio-only shape when existing summaries lack audio, otherwise that pass
    // is unreachable forever after the first summary run.
    if (eligibleItems.length === 0 && existingSummaryIds.length === 0) {
      alert('No items need a summary.');
      return;
    }

    if (podcastIds.length > 0 || askAudio) {
      setBulkAudioChecked(true);
      setBulkAudioExistingChecked(true);
      setBulkSummaryWarning({ podcastIds, readyIds, askAudio, existingSummaryIds, videoCount });
      return;
    }

    const confirmed = confirm(`Generate summaries for ${readyIds.length} item${readyIds.length !== 1 ? 's' : ''}?`);
    if (!confirmed) return;

    await startBulkSummaries(readyIds, []);
  };

  const handleLogout = async () => {
    setShowUserMenu(false);
    await logout();
  };

  const handleOpenSettings = () => {
    setShowUserMenu(false);
    setCurrentPage('settings');
  };

  // Show loading while checking auth
  if (isLoading) {
    return (
      <div className="app loading-screen">
        <div className="loading-content">
          <img src="/logo-transparent.png?v=2" alt="wallacast logo" className="loading-logo" />
          <h1>wallacast</h1>
          <div className="loading-spinner"></div>
        </div>
      </div>
    );
  }

  // Logged out: the marketing home page (login lives in its top-right dropdown)
  if (!isAuthenticated) {
    return <HomePage isLight={!isDark} onToggleTheme={() => setThemeMode(isDark ? 'light' : 'dark')} />;
  }

  // Show settings page
  if (currentPage === 'settings') {
    return <SettingsPage onBack={() => setCurrentPage('main')} />;
  }

  return (
    <div className="app">
      {user?.demo && (
        <div className="demo-banner">
          <span>You are browsing the read-only demo.</span>
          <button onClick={() => logout()}>Exit demo</button>
        </div>
      )}
      {shownTokenAlerts.length > 0 && (
        <div className="token-alert-banner">
          <div className="token-alert-lines">
            {shownTokenAlerts.map(a => (
              <span key={a.id}>Token "{a.name}" hit a limit: {a.limit_hit}</span>
            ))}
          </div>
          <button onClick={dismissTokenAlerts}>Dismiss</button>
        </div>
      )}
      {showDemoToast && <div className="demo-toast">Not available in the read-only demo</div>}
      {shareNotice && <div className="demo-toast" role="status">{shareNotice}</div>}
      <header className="app-header">
        <div className="app-logo-container">
          <img src="/logo-transparent.png?v=2" alt="wallacast logo" className="app-logo" />
          <h1>wallacast</h1>
        </div>

        <div className="header-right">
          {wallabagEnabled && (
            <button
              className="sync-button"
              onClick={handleSync}
              disabled={syncing}
              title={lastSync ? `Last sync: ${new Date(lastSync).toLocaleString()}` : 'Never synced'}
            >
              <RefreshCw size={18} className={syncing ? 'spinning' : ''} />
              <span className="sync-text">
                {syncing ? 'Syncing...' : pendingChanges > 0 ? `Sync (${pendingChanges})` : 'Sync'}
              </span>
            </button>
          )}

          <div className="user-menu-container" ref={userMenuRef}>
          <button
            className="user-menu-trigger"
            onClick={() => setShowUserMenu(!showUserMenu)}
          >
            <span>Hi, {user?.display_name || user?.username}</span>
            <ChevronDown size={16} className={showUserMenu ? 'rotated' : ''} />
          </button>

          {showUserMenu && (
            <div className="user-dropdown">
              <div className="user-dropdown-header">
                <div className="user-avatar">
                  {(user?.display_name || user?.username || 'U').charAt(0).toUpperCase()}
                </div>
                <div className="user-info">
                  <span className="user-name">{user?.display_name || user?.username}</span>
                  <span className="user-username">@{user?.username}</span>
                </div>
              </div>

              <div className="user-dropdown-divider" />

              <button className="user-dropdown-item" onClick={handleOpenSettings}>
                <Settings size={18} />
                <span>Settings</span>
              </button>

              <button className="user-dropdown-item" onClick={cycleTheme}>
                {themeMode === 'dark' ? <Moon size={18} /> : themeMode === 'light' ? <Sun size={18} /> : <SunMoon size={18} />}
                <span>{themeMode === 'dark' ? 'Dark' : themeMode === 'light' ? 'Light' : 'System'}</span>
              </button>

              <button className="user-dropdown-item" onClick={handleBulkGenerateAudio}>
                <Volume2 size={18} />
                <span>Generate all audio</span>
              </button>

              <button className="user-dropdown-item" onClick={handleBulkGenerateSummaries}>
                <MessageSquareText size={18} />
                <span>Generate summaries</span>
              </button>

              <button className="user-dropdown-item" onClick={handleLogout}>
                <LogOut size={18} />
                <span>Switch account</span>
              </button>
            </div>
          )}
          </div>
        </div>
      </header>

      <main className="app-main">
        {activeTab === 'feed' && <FeedTab onRefreshComplete={() => setFeedDaysStale(0)} />}
        {activeTab === 'add' && <AddTab onContentAdded={handleContentAdded} shared={shareForAddTab} onSharedHandled={() => setShareForAddTab(null)} />}
        {activeTab === 'library' && (
          <LibraryTab onPlayContent={handlePlayContent} />
        )}
      </main>

      <div className="bottom-container">
        {currentContent && (
          <AudioPlayer
            content={currentContent}
            openToken={openToken}
            onClose={() => {
              setCurrentContent(null);
              // Closing unmounts AudioPlayer, which forgets the last token it
              // consumed. A leftover token would then read as a fresh play
              // request on the next plain library click and auto-play against
              // the autoplay_on_open setting (found 2026-08-31). Clearing it
              // keeps plain opens silent, the setting bumps it again when on.
              setAutoPlayToken(0);
            }}
            onRefetch={handleRefetchContent}
            onGenerateAudio={handleGenerateAudio}
            onRemoveAudio={handleRemoveAudio}
            onGenerateSummary={handleGenerateSummary}
            onRemoveSummary={handleRemoveSummary}
            onGenerateSummaryAudio={handleGenerateSummaryAudio}
            onRegenerateTranscript={handleRegenerateTranscript}
            onCancelGeneration={handleCancelGeneration}
            onDismissError={handleDismissError}
            preferSummaryAudio={preferSummaryAudio}
            onSetPreferSummaryAudio={setPreferSummaryAudio}
            onContentUpdated={(updated) => setCurrentContent(updated)}
            initialTab={initialPlayerTab}
            openAtBookmark={openAtBookmark}
            onOpenedAtBookmark={() => setOpenAtBookmark(null)}
            isDark={isDark}
            themeMode={themeMode}
            onCycleTheme={cycleTheme}
            onTrackEnded={handleTrackEnded}
            onSkipNextTrack={handleSkipNext}
            onSkipPrevTrack={handleSkipPrev}
            hasNextTrack={hasNextTrack}
            hasPrevTrack={hasPrevTrack}
            autoPlayToken={autoPlayToken}
            onPlayQueueItem={handlePlayQueueItem}
          />
        )}

        <nav className="bottom-nav">
          <button
            className={activeTab === 'feed' ? 'active' : ''}
            onClick={() => setActiveTab('feed')}
          >
            <Rss size={24} />
            <span>Feed{feedDaysStale >= 1 ? ` (${feedDaysStale})` : ''}</span>
          </button>
          <button
            className={`add-button ${activeTab === 'add' ? 'active' : ''}`}
            onClick={() => setActiveTab('add')}
          >
            <Plus size={32} />
          </button>
          <button
            className={activeTab === 'library' ? 'active' : ''}
            onClick={() => setActiveTab('library')}
          >
            <Library size={24} />
            <span>Library</span>
          </button>
        </nav>
      </div>

      {commentWarning && (
        <div className="comment-warning-overlay" onClick={() => setCommentWarning(null)}>
          <div className="comment-warning-modal" onClick={e => e.stopPropagation()}>
            <p>This article has <strong>{commentWarning.commentCount} comments</strong> (your auto-generate limit is {commentWarning.maxComments}). Generating audio with this many comments may take a long time.</p>
            <div className="comment-warning-buttons">
              <button
                className="comment-warning-btn exclude"
                onClick={() => {
                  const { regenerate } = commentWarning;
                  setCommentWarning(null);
                  doGenerateAudio(regenerate, true);
                }}
              >
                Exclude comments
              </button>
              <button
                className="comment-warning-btn include"
                onClick={() => {
                  const { regenerate } = commentWarning;
                  setCommentWarning(null);
                  doGenerateAudio(regenerate, false);
                }}
              >
                Include comments
              </button>
              <button
                className="comment-warning-btn cancel"
                onClick={() => setCommentWarning(null)}
              >
                Don't generate audio
              </button>
            </div>
          </div>
        </div>
      )}

      {bulkSummaryWarning && (() => {
        const w = bulkSummaryWarning;
        // The dialog's audio answers only apply when the audio question is shown
        // (auto_generate_summary_audio on); otherwise the per-item setting decides.
        const audioOpts = w.askAudio
          ? { generateAudio: bulkAudioChecked, existingSummaryAudioIds: bulkAudioExistingChecked ? w.existingSummaryIds : [] }
          : undefined;
        return (
        <div className="comment-warning-overlay" onClick={() => setBulkSummaryWarning(null)}>
          <div className="comment-warning-modal" onClick={e => e.stopPropagation()}>
            {w.podcastIds.length > 0 ? (
              <p>
                <strong>{transcriptItemsLabel(w.podcastIds.length - w.videoCount, w.videoCount)}</strong> {w.podcastIds.length > 1 ? 'have' : 'has'} no transcript yet. {w.videoCount === 0 ? 'Podcast summaries' : w.videoCount === w.podcastIds.length ? 'Video summaries' : 'Podcast and video summaries'} are made from the transcript, so those need to be generated first ({w.videoCount === 0 ? 'this uses your transcription API credits' : w.videoCount === w.podcastIds.length ? 'Gemini writes them, with your Gemini API key' : 'this uses your transcription API credits, and your Gemini API key for the videos'}). Summaries follow automatically.
                {w.readyIds.length > 0 && (
                  <> The other {w.readyIds.length} item{w.readyIds.length > 1 ? 's' : ''} can be summarized right away.</>
                )}
              </p>
            ) : w.readyIds.length > 0 ? (
              <p>Generate summaries for <strong>{w.readyIds.length}</strong> item{w.readyIds.length !== 1 ? 's' : ''}? This uses your LLM API credits.</p>
            ) : (
              <p>All items already have summaries.</p>
            )}
            {w.askAudio && (w.readyIds.length > 0 || w.podcastIds.length > 0) && (
              <label className="bulk-audio-checkbox">
                <input
                  type="checkbox"
                  checked={bulkAudioChecked}
                  onChange={e => setBulkAudioChecked(e.target.checked)}
                />
                <span>Also generate summary audio (uses your TTS API credits)</span>
              </label>
            )}
            {w.askAudio && w.existingSummaryIds.length > 0 && (
              <label className="bulk-audio-checkbox">
                <input
                  type="checkbox"
                  checked={bulkAudioExistingChecked}
                  onChange={e => setBulkAudioExistingChecked(e.target.checked)}
                />
                <span>Also generate audio for {w.existingSummaryIds.length} item{w.existingSummaryIds.length !== 1 ? 's' : ''} that already {w.existingSummaryIds.length !== 1 ? 'have' : 'has'} a summary</span>
              </label>
            )}
            <div className="comment-warning-buttons">
              {w.podcastIds.length > 0 ? (
                <>
                  <button
                    className="comment-warning-btn include"
                    onClick={() => {
                      setBulkSummaryWarning(null);
                      startBulkSummaries(w.readyIds, w.podcastIds, audioOpts);
                    }}
                  >
                    Generate transcripts + summaries
                  </button>
                  {w.readyIds.length > 0 && (
                    <button
                      className="comment-warning-btn exclude"
                      onClick={() => {
                        setBulkSummaryWarning(null);
                        startBulkSummaries(w.readyIds, [], audioOpts);
                      }}
                    >
                      Skip {w.videoCount > 0 ? 'items' : 'episodes'} without transcript
                    </button>
                  )}
                </>
              ) : (
                <button
                  className="comment-warning-btn include"
                  disabled={w.readyIds.length === 0 && !bulkAudioExistingChecked}
                  onClick={() => {
                    setBulkSummaryWarning(null);
                    startBulkSummaries(w.readyIds, [], audioOpts);
                  }}
                >
                  {w.readyIds.length > 0 ? 'Generate summaries' : 'Generate audio'}
                </button>
              )}
              <button
                className="comment-warning-btn cancel"
                onClick={() => setBulkSummaryWarning(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {summaryTranscriptWarning && (
        <div className="comment-warning-overlay" onClick={() => setSummaryTranscriptWarning(false)}>
          <div className="comment-warning-modal" onClick={e => e.stopPropagation()}>
            {currentContent?.type === 'video' ? (
              <p>This video has <strong>no transcript</strong> yet. Video summaries are made from the transcript, so one needs to be generated first (Gemini writes it, with your Gemini API key). The summary follows automatically.</p>
            ) : (
              <p>This episode has <strong>no transcript</strong> yet. Podcast summaries are made from the transcript, so one needs to be generated first (this uses your transcription API credits). The summary follows automatically.</p>
            )}
            <div className="comment-warning-buttons">
              <button
                className="comment-warning-btn include"
                onClick={() => {
                  setSummaryTranscriptWarning(false);
                  startSummaryGeneration(false, true);
                }}
              >
                Generate transcript + summary
              </button>
              <button
                className="comment-warning-btn cancel"
                onClick={() => setSummaryTranscriptWarning(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
