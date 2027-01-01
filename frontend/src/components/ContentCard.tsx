import { useState } from 'react';
import { Star, Archive, ArchiveRestore, Trash2, Check, CheckSquare, Square, MoreVertical, SquareArrowOutUpRight, Newspaper, NotebookPen, Podcast, TvMinimalPlay, FileText, ArrowUp, Eye, MessageCircle, Volume2, VolumeOff, MessageSquareText, MessageSquareOff, Captions, RefreshCw, ListPlus, Copy, FolderDown, Tag, Plus, Bookmark } from 'lucide-react';
import { getSearchSnippet } from '../store/contentStore';
import { GenerationStatus } from './GenerationStatus';
import { cleanHtml, formatDuration, getDomainFromUrl, toTweets, displayUrl, truncate, hasWordTimings, compactCount, hasAudioBadge } from '../format';
import type { BookmarkTarget, ContentItem, ItemBookmark } from '../types';

// The library content card: thumbnail, title, metadata badges, generation
// status (GenerationStatus, shared with the fullscreen player), star/archive/delete
// buttons and the per-item dropdown menu. Extracted from LibraryTab so the markup
// lives in one place; all state and handlers stay in the parent and come in as props.
const BOOKMARKS_SHOWN = 3; // bookmarks a card shows before "[N more]"

interface ContentCardProps {
  item: ContentItem;
  bulkMode: boolean;
  selected: boolean;
  onToggleSelect: (id: number) => void;
  onPlay: (item: ContentItem, opts?: { tab?: 'summary'; bookmark?: BookmarkTarget }) => void;
  searchQuery: string;
  showSummary: boolean; // "Twitter feed" mode: summary instead of description
  summaryParagraphs: number; // paragraphs shown before "[N more]" (Infinity = all)
  bookmarks?: ItemBookmark[]; // the Bookmarks filter is on: shown instead of the summary or description
  justCompleted: boolean; // show "✓ Completed" for a few seconds after generation
  dropdownOpen: boolean;
  dropdownRef: React.Ref<HTMLDivElement> | null;
  onToggleDropdown: () => void;
  onCancelGeneration: (id: number) => void;
  onToggleStarred: (id: number) => void;
  onToggleArchive: (id: number) => void;
  onDelete: (id: number) => void;
  onGenerateAudio: (id: number, regenerate: boolean) => void;
  onRemoveAudio: (id: number) => void;
  onGenerateSummary: (id: number, regenerate: boolean) => void;
  onRemoveSummary: (id: number) => void;
  onGenerateSummaryAudio: (id: number) => void;
  onDismissError: (id: number, kind: 'generation' | 'summary' | 'summary_audio') => void;
  onRegenerateTranscript: (id: number) => void;
  onRefetch: (id: number) => void;
  onAddToQueue: (item: ContentItem) => void;
  onCopyContent: (item: ContentItem) => void;
  onDownloadZip: (item: ContentItem) => void;
  onEditTags: (item: ContentItem) => void;
}

export function ContentCard({
  item,
  bulkMode,
  selected,
  onToggleSelect,
  onPlay,
  searchQuery,
  showSummary,
  summaryParagraphs,
  bookmarks,
  justCompleted,
  dropdownOpen,
  dropdownRef,
  onToggleDropdown,
  onCancelGeneration,
  onToggleStarred,
  onToggleArchive,
  onDelete,
  onGenerateAudio,
  onRemoveAudio,
  onGenerateSummary,
  onRemoveSummary,
  onGenerateSummaryAudio,
  onDismissError,
  onRegenerateTranscript,
  onRefetch,
  onAddToQueue,
  onCopyContent,
  onDownloadZip,
  onEditTags,
}: ContentCardProps) {
  // "Twitter feed" mode shows the first 3 summary tweets; [N more] expands the
  // rest inline on the card (article summary only, never the comment summary)
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [bookmarksExpanded, setBookmarksExpanded] = useState(false);
  return (
    <div
      className={`content-card ${selected ? 'selected' : ''}`}
      onClick={() => bulkMode ? onToggleSelect(item.id) : onPlay(item)}
    >
      <div className="content-info">
        {item.preview_picture && (
          <img src={item.preview_picture} alt={item.title} className="thumbnail" />
        )}
        <h3>{item.title}</h3>
        {item.author && (
          <p className="author">
            {item.author}
            {item.published_at && (
              <> &bull; {new Date(item.published_at).toLocaleDateString('en-GB')}</>
            )}
            {item.karma !== undefined && item.karma !== null && (
              <> &bull; <ArrowUp size={12} style={{ verticalAlign: '-1px' }} /> {item.karma}</>
            )}
            {item.view_count !== undefined && item.view_count !== null && (
              <> &bull; <Eye size={12} style={{ verticalAlign: '-1px' }} /> {compactCount(item.view_count)}</>
            )}
            {item.comment_count !== undefined && item.comment_count > 0 && (
              <> &bull; <MessageCircle size={12} style={{ verticalAlign: '-1px' }} /> {item.comment_count}</>
            )}
          </p>
        )}
        {item.type === 'podcast_episode' && item.podcast_show_name && (
          <p className="author">
            {item.podcast_show_name}
            {item.published_at && (
              <> • {new Date(item.published_at).toLocaleDateString('en-GB')}</>
            )}
          </p>
        )}
        {/* Only show domain URL for articles and videos (not podcasts/texts) */}
        {item.url && (item.type === 'article' || item.type === 'video') && (
          <p className="content-source-link">
            <a href={displayUrl(item.url)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
              {getDomainFromUrl(displayUrl(item.url))}
              <SquareArrowOutUpRight size={12} style={{ marginLeft: '0.25rem' }} />
            </a>
          </p>
        )}
        {bookmarks ? (
          <div className="library-summary">
            {(bookmarksExpanded ? bookmarks : bookmarks.slice(0, BOOKMARKS_SHOWN)).map((bookmark, i) => (
              <p
                key={i}
                className="description library-summary-tweet library-bookmark"
                onClick={(e) => {
                  if (bulkMode) return; // the card selects itself
                  e.stopPropagation();
                  onPlay(item, { bookmark: { ...bookmark, id: item.id, index: i } });
                }}
              >
                <Bookmark size={16} fill="currentColor" />
                {bookmark.text}
                {!bookmarksExpanded && i === BOOKMARKS_SHOWN - 1 && bookmarks.length > BOOKMARKS_SHOWN && (
                  <>
                    {' '}
                    <span
                      className="read-more-link"
                      onClick={(e) => { e.stopPropagation(); setBookmarksExpanded(true); }}
                    >
                      [{bookmarks.length - BOOKMARKS_SHOWN} more]
                    </span>
                  </>
                )}
              </p>
            ))}
          </div>
        ) : showSummary && item.summary ? (() => {
          // Collapsed, a card shows the first summaryParagraphs paragraphs (Settings, default 1:
          // the default summary prompts ask the first one to state the central thesis or main
          // takeaway). "[N more]" opens the rest.
          const tweets = toTweets(item.summary);
          const shown = summaryExpanded ? tweets : tweets.slice(0, summaryParagraphs);
          const hasMore = !summaryExpanded && tweets.length > summaryParagraphs;
          const moreCount = tweets.length - shown.length;
          return (
            <div className="library-summary">
              {shown.map((tweet, i) => {
                const isLast = i === shown.length - 1;
                return (
                  <p key={i} className="description library-summary-tweet">
                    {tweet}
                    {hasMore && isLast && (
                      <>
                        {' '}
                        <span
                          className="read-more-link"
                          onClick={(e) => { e.stopPropagation(); setSummaryExpanded(true); }}
                        >
                          [{moreCount} more]
                        </span>
                      </>
                    )}
                  </p>
                );
              })}
            </div>
          );
        })() : item.description ? (
          <p className="description">{truncate(cleanHtml(item.description), 280)}</p>
        ) : null}
        {searchQuery.trim() && (() => {
          const snippet = getSearchSnippet(item, searchQuery);
          return snippet ? (
            <p className="search-snippet">matched in text: <em>“{snippet}”</em></p>
          ) : null;
        })()}
        <div className="metadata">
          <span className={`type-pill type-${item.type}`} title={item.type}>
            {item.type === 'article' && <><Newspaper size={14} /> <span className="type-label">Article</span></>}
            {item.type === 'text' && <><NotebookPen size={14} /> <span className="type-label">Text</span></>}
            {item.type === 'podcast_episode' && <><Podcast size={14} /> <span className="type-label">Podcast</span></>}
            {item.type === 'video' && <><TvMinimalPlay size={14} /> <span className="type-label">Video</span></>}
            {item.type === 'pdf' && <><FileText size={14} /> <span className="type-label">PDF</span></>}
          </span>
          {hasAudioBadge(item) && (
            <span className="badge" title={item.heard_at ? 'Audio heard' : undefined}>
              <Volume2 size={12} /> Audio{item.heard_at && <Check size={12} />}
            </span>
          )}
          {item.type === 'video' && item.embed_blocked && (
            <span
              className="badge"
              title={item.embed_blocked === 'age_restricted' ? 'Age restricted, so it plays only on YouTube' : 'Its owner allows it to play only on YouTube'}
            >
              YouTube only
            </span>
          )}
          {item.summary_status !== 'generating' && item.summary_generated_at && (
            <span className="badge summary" title={item.summary_heard_at ? 'Summary heard' : item.summary_audio_url ? 'Summary with audio' : 'Summary'}>
              <MessageSquareText size={12} /> Summary
              {item.summary_audio_url && <Volume2 size={11} />}
              {item.summary_heard_at && <Check size={11} />}
            </span>
          )}
          {/* All types, not just podcasts: articles/texts get a Whisper transcript
              of their generated audio too (it powers the Transcript tab) */}
          {hasWordTimings(item) && (
            <span className="badge transcript"><Captions size={12} /> Transcript</span>
          )}
          {/* One chip for listening state: "34% • 1h 23m" while in progress, just the
              length before the first play. Keeps the badge row to chips only. */}
          {item.duration && item.duration > 0 && (
            <span className="progress">
              {item.playback_position > 0 && (
                <>{Math.round((item.playback_position / item.duration) * 100)}% &bull; </>
              )}
              {formatDuration(item.duration)}
            </span>
          )}
          {/* Tags as dimmed hashtag chips. Tapping any chip (or the tag+ chip at the end)
              opens the tag picker. In bulk mode the card click selects, so chips are inert. */}
          {(item.tags || []).map(tag => (
            bulkMode ? (
              <span key={tag} className="tag-chip static">#{tag}</span>
            ) : (
              <button
                key={tag}
                type="button"
                className="tag-chip"
                onClick={(e) => { e.stopPropagation(); onEditTags(item); }}
                title="Edit tags"
              >
                #{tag}
              </button>
            )
          ))}
          {bulkMode ? (
            <span className="tag-chip tag-chip-add static">
              <Tag size={12} /><Plus size={10} />
            </span>
          ) : (
            <button
              type="button"
              className="tag-chip tag-chip-add"
              onClick={(e) => { e.stopPropagation(); onEditTags(item); }}
              title={item.tags && item.tags.length > 0 ? 'Edit tags' : 'Add tags'}
            >
              <Tag size={12} /><Plus size={10} />
            </button>
          )}
        </div>
        <GenerationStatus
          item={item}
          justCompleted={justCompleted}
          onCancelGeneration={() => onCancelGeneration(item.id)}
          onGenerateAudio={(regenerate) => onGenerateAudio(item.id, regenerate)}
          onRegenerateTranscript={() => onRegenerateTranscript(item.id)}
          onRefetch={() => onRefetch(item.id)}
          onGenerateSummary={(regenerate) => onGenerateSummary(item.id, regenerate)}
          onGenerateSummaryAudio={() => onGenerateSummaryAudio(item.id)}
          onDismissError={(kind) => onDismissError(item.id, kind)}
        />
      </div>
      {/* Star/archive stay visible in bulk mode. They show each item's state
          (filled star, highlighted archive) and still work as toggles.
          Delete and the dropdown give way to a wide select checkbox at their
          combined footprint, so entering selection mode moves nothing on the
          card and destructive taps stay impossible while selecting. Nothing
          in this cluster shifts layout anyway (it is an absolute overlay),
          the in-flow left-edge checkbox that used to reflow every card on
          bulk toggle is gone. */}
      <div className="content-actions" onClick={(e) => e.stopPropagation()}>
        <button
          onClick={() => onToggleStarred(item.id)}
          className={item.is_starred ? 'active' : ''}
          title="Toggle star"
        >
          <Star size={16} fill={item.is_starred ? 'currentColor' : 'none'} />
        </button>
        <button
          onClick={() => onToggleArchive(item.id)}
          title={item.is_archived ? "Restore from archive" : "Archive"}
          className={item.is_archived ? 'active' : ''}
        >
          {item.is_archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
        </button>
        {!bulkMode && (
          <>
          <button
            onClick={() => onDelete(item.id)}
            className="delete-btn"
            title="Delete"
          >
            <Trash2 size={16} />
          </button>
          <div className="dropdown-container" ref={dropdownRef}>
            <button
              onClick={onToggleDropdown}
              title="More options"
              className="more-options-btn"
            >
              <MoreVertical size={16} />
            </button>
            {dropdownOpen && (
              <div className="dropdown-menu">
                {(item.type === 'article' || item.type === 'text') && (
                  <>
                    {!item.audio_url && (
                      <button
                        onClick={() => onGenerateAudio(item.id, false)}
                        disabled={item.generation_status === 'generating_audio'}
                      >
                        <Volume2 size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                        Generate audio
                      </button>
                    )}
                    {item.audio_url && (
                      <>
                        <button
                          onClick={() => onGenerateAudio(item.id, true)}
                          disabled={item.generation_status === 'generating_audio'}
                        >
                          <Volume2 size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                          Regenerate audio
                        </button>
                        <button onClick={() => onRemoveAudio(item.id)}>
                          <VolumeOff size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                          Remove audio
                        </button>
                      </>
                    )}
                  </>
                )}
                {/* Summaries: articles/texts summarize their body; podcasts and videos their transcript
                    (the parent warns + chains transcription when none exists yet) */}
                {(item.type === 'article' || item.type === 'text' || item.type === 'podcast_episode' || item.type === 'video') && (
                  <>
                    {item.summary_status === 'generating' ? (
                      <button disabled>
                        <MessageSquareText size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                        Generating summary…
                      </button>
                    ) : !item.summary_generated_at ? (
                      <button onClick={() => onGenerateSummary(item.id, false)}>
                        <MessageSquareText size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                        Generate summary
                      </button>
                    ) : (
                      <>
                        <button onClick={() => onGenerateSummary(item.id, true)}>
                          <MessageSquareText size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                          Regenerate summary
                        </button>
                        <button onClick={() => onRemoveSummary(item.id)}>
                          <MessageSquareOff size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                          Remove summary
                        </button>
                        {/* Summary audio, only offered once a summary exists. Removal
                            rides on Remove summary (the audio narrates the summary). */}
                        {item.summary_audio_status === 'generating' ? (
                          <button disabled>
                            <Volume2 size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                            Generating summary audio…
                          </button>
                        ) : (
                          <button onClick={() => onGenerateSummaryAudio(item.id)}>
                            <Volume2 size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                            {item.summary_audio_url ? 'Regenerate summary audio' : 'Generate summary audio'}
                          </button>
                        )}
                      </>
                    )}
                  </>
                )}
                {(item.type === 'article' || item.type === 'text') && item.audio_url && (
                  <button
                    onClick={() => onRegenerateTranscript(item.id)}
                    disabled={item.generation_status === 'generating_transcript'}
                  >
                    <Captions size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                    Regenerate transcript
                  </button>
                )}
                {(item.type === 'article' || item.type === 'video') && item.url && (
                  <button onClick={() => onRefetch(item.id)}>
                    <RefreshCw size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                    Refetch from web
                  </button>
                )}
                {(item.type === 'podcast_episode' || item.type === 'video') && (
                  <button
                    onClick={() => onRegenerateTranscript(item.id)}
                    disabled={item.generation_status === 'generating_transcript'}
                  >
                    {/* Word timings, not transcript. The list endpoint doesn't send the
                        (large) transcript column, so checking it always said "Generate" */}
                    <Captions size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                    {hasWordTimings(item) ? 'Regenerate transcript' : 'Generate transcript'}
                  </button>
                )}
                <button onClick={() => onAddToQueue(item)}>
                  <ListPlus size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                  Add to queue
                </button>
                <button onClick={() => onCopyContent(item)}>
                  <Copy size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                  Copy content
                </button>
                <button onClick={() => onDownloadZip(item)}>
                  <FolderDown size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                  Download data (zip)
                </button>
              </div>
            )}
          </div>
          </>
        )}
        {bulkMode && (
          <button
            className={`bulk-check ${selected ? 'checked' : ''}`}
            onClick={() => onToggleSelect(item.id)}
            title={selected ? 'Deselect' : 'Select'}
          >
            {selected ? <CheckSquare size={16} /> : <Square size={16} />}
          </button>
        )}
      </div>
    </div>
  );
}
