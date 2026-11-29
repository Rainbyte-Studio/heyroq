import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Ban,
  EyeOff,
  Flag,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  RefreshCw,
  Send,
  WifiOff,
} from 'lucide-react';
import { AppWindow } from '../Common/AppWindow';
import { CloseButton } from '../Common/CloseButton';
import { UserAvatar } from '../Common/UserAvatar';
import { getPublicUserProfilesBatch } from '../../services/userService';
import {
  MESSAGE_PAGE_SIZE,
  hideConversation,
  markConversationRead,
  reportDirectMessage,
  sendDirectMessage,
  setUserBlocked,
  subscribeToBlock,
  subscribeToConversationList,
  subscribeToMessages,
  subscribeToMutualFollow,
  type ConversationSummary,
} from '../../services/messagingService';
import {
  FAILURE_MESSAGES,
  MESSAGE_MAX_LENGTH,
  REPORT_REASON_MAX_LENGTH,
  buildTimeline,
  canSend,
  classifyMessagingError,
  conversationIdFor,
  mergeMessages,
  messageIdFor,
  newClientMessageId,
  remainingCharacters,
  timeLabel,
  type ChatMessage,
  type MessagingFailure,
} from '../../utils/messaging';
import { formatRelativeTime } from '../../utils/engagement';
import { useModalViewportLock } from '../../utils/modalViewportLock';
import type { PublicUserProfile } from '../../types';

export interface MessagesWindowProps {
  isOpen: boolean;
  uid: string;
  /** Opens straight into the conversation with this person (from a profile). */
  initialOtherUid?: string | null;
  onClose: () => void;
  onOpenProfile?: (uid: string) => void;
  returnFocusElementId?: string;
  fallbackFocus?: () => void;
}

interface Selection {
  conversationId: string;
  otherUid: string;
}

const REPORT_REASONS = ['Spam', 'Harassment or bullying', 'Hate or threats', 'Inappropriate content', 'Other'];

function useOnline() {
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

function nameOf(profile: PublicUserProfile | undefined) {
  return profile?.displayName || (profile?.username ? '@' + profile.username : 'Explorer');
}

export const MessagesWindow: React.FC<MessagesWindowProps> = ({
  isOpen,
  uid,
  initialOtherUid,
  onClose,
  onOpenProfile,
  returnFocusElementId,
  fallbackFocus,
}) => {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const online = useOnline();
  const viewport = useModalViewportLock(isOpen);
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [profiles, setProfiles] = useState<Record<string, PublicUserProfile>>({});

  useEffect(() => {
    if (!isOpen || !uid) return;
    setConversations(null);
    setListFailed(false);
    return subscribeToConversationList(uid, setConversations, () => setListFailed(true));
  }, [isOpen, uid, listAttempt]);

  // Open the conversation requested by a profile's Message button.
  useEffect(() => {
    if (!isOpen || !initialOtherUid || initialOtherUid === uid) return;
    let active = true;
    void conversationIdFor(uid, initialOtherUid).then(conversationId => {
      if (active) setSelection({ conversationId, otherUid: initialOtherUid });
    });
    return () => { active = false; };
  }, [isOpen, initialOtherUid, uid]);

  useEffect(() => {
    if (!isOpen) setSelection(null);
  }, [isOpen]);

  // Load public profiles for everyone in the list and the open conversation.
  const wanted = useMemo(() => {
    const ids = new Set((conversations ?? []).map(entry => entry.otherUid));
    if (selection) ids.add(selection.otherUid);
    return [...ids].filter(id => !profiles[id]);
  }, [conversations, selection, profiles]);
  useEffect(() => {
    if (!wanted.length) return;
    let active = true;
    void getPublicUserProfilesBatch(wanted).then(found => {
      if (!active) return;
      setProfiles(current => {
        const next = { ...current };
        for (const profile of found) next[profile.id] = profile;
        return next;
      });
    }).catch(() => {});
    return () => { active = false; };
  }, [wanted]);

  const keyboardStyle = viewport.keyboardOpen
    ? { maxHeight: Math.max(320, viewport.height - 16) }
    : undefined;

  return (
    <AppWindow
      id="heyroq-messages-window"
      isOpen={isOpen}
      onClose={onClose}
      ariaLabelledBy="messages-window-title"
      size="full"
      zIndexClass="z-[55]"
      initialFocusRef={closeButtonRef}
      returnFocusElementId={returnFocusElementId}
      fallbackFocus={fallbackFocus}
    >
      <div
        className="flex flex-col h-[88dvh] sm:h-[80vh] max-h-[760px] min-h-0"
        style={keyboardStyle}
      >
        <header className="heyroq-window-header shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="messages-window-title"
              className="font-heading text-xl sm:text-2xl font-bold tracking-tight text-[var(--heyroq-text-primary)]"
            >
              Messages
            </h2>
            <p className="text-xs sm:text-sm text-[var(--heyroq-text-secondary)] mt-0.5">
              Private conversations with people who follow you back.
            </p>
          </div>
          <CloseButton
            ref={closeButtonRef}
            id="close-messages-window-btn"
            onClick={onClose}
            ariaLabel="Close Messages"
          />
        </header>

        {!online && (
          <div role="status" className="mx-4 sm:mx-6 mb-2 liquid-glass-card rounded-2xl px-3 py-2 flex items-center gap-2 text-xs text-[var(--heyroq-text-secondary)]">
            <WifiOff className="w-4 h-4 shrink-0 text-[var(--heyroq-status-warning)]" aria-hidden="true" />
            <span>You’re offline. New messages will appear when you reconnect.</span>
          </div>
        )}

        <div className="flex-1 min-h-0 grid md:grid-cols-[minmax(240px,300px)_1fr] border-t border-[var(--glass-border)]">
          <nav
            aria-label="Conversations"
            className={`${selection ? 'hidden md:flex' : 'flex'} flex-col min-h-0 md:border-r border-[var(--glass-border)]`}
          >
            <ConversationList
              conversations={conversations}
              failed={listFailed}
              retry={() => setListAttempt(attempt => attempt + 1)}
              profiles={profiles}
              uid={uid}
              selectedId={selection?.conversationId}
              onSelect={entry => setSelection({ conversationId: entry.id, otherUid: entry.otherUid })}
            />
          </nav>
          <section
            aria-label={selection ? 'Conversation with ' + nameOf(profiles[selection.otherUid]) : 'Conversation'}
            className={`${selection ? 'flex' : 'hidden md:flex'} flex-col min-h-0`}
          >
            {selection ? (
              <React.Fragment key={selection.conversationId}>
              <Conversation
                uid={uid}
                selection={selection}
                profile={profiles[selection.otherUid]}
                summary={conversations?.find(entry => entry.id === selection.conversationId)}
                online={online}
                onBack={() => setSelection(null)}
                onOpenProfile={onOpenProfile}
                onHidden={() => setSelection(null)}
              />
              </React.Fragment>
            ) : (
              <div className="flex-1 grid place-items-center p-6 text-center text-sm text-[var(--heyroq-text-secondary)]">
                <div className="space-y-2">
                  <MessageCircle className="w-8 h-8 mx-auto text-[var(--brand-primary)]" aria-hidden="true" />
                  <p>Select a conversation.</p>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </AppWindow>
  );
};

function ConversationList({
  conversations,
  failed,
  retry,
  profiles,
  uid,
  selectedId,
  onSelect,
}: {
  conversations: ConversationSummary[] | null;
  failed: boolean;
  retry: () => void;
  profiles: Record<string, PublicUserProfile>;
  uid: string;
  selectedId?: string;
  onSelect: (entry: ConversationSummary) => void;
}) {
  if (failed) {
    return (
      <div role="alert" className="p-4 space-y-3 text-sm text-[var(--heyroq-text-secondary)]">
        <p className="flex items-center gap-2"><AlertCircle className="w-4 h-4 text-[var(--heyroq-status-warning)]" aria-hidden="true" />Conversations could not load.</p>
        <button type="button" onClick={retry} className="liquid-glass-pill heyroq-focus-ring min-h-[40px] px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1.5">
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />Try again
        </button>
      </div>
    );
  }
  if (!conversations) {
    return (
      <p role="status" className="p-4 flex items-center gap-2 text-sm text-[var(--heyroq-text-secondary)]">
        <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Loading conversations…
      </p>
    );
  }
  if (!conversations.length) {
    return (
      <div className="p-5 text-sm text-[var(--heyroq-text-secondary)] space-y-1">
        <p className="font-semibold text-[var(--heyroq-text-primary)]">No messages yet</p>
        <p>Open the profile of someone who follows you back and choose Message.</p>
      </div>
    );
  }
  return (
    <ul className="flex-1 min-h-0 overflow-y-auto subtle-glass-scrollbar p-2 space-y-1">
      {conversations.map(entry => {
        const profile = profiles[entry.otherUid];
        const name = nameOf(profile);
        const selected = entry.id === selectedId;
        return (
          <li key={entry.id}>
            <button
              type="button"
              onClick={() => onSelect(entry)}
              aria-current={selected ? 'true' : undefined}
              aria-label={`${name}${entry.unread ? `, ${entry.unread} unread` : ''}`}
              className={`heyroq-focus-ring w-full flex items-center gap-3 rounded-2xl px-2.5 py-2 text-left transition-colors cursor-pointer ${
                selected
                  ? 'bg-slate-900/[0.08] dark:bg-white/[0.12]'
                  : 'hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.06]'
              }`}
            >
              <UserAvatar uid={entry.otherUid} displayName={name} imageUrl={profile?.avatarUrl || profile?.photoURL} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                  <span className={`truncate text-sm ${entry.unread ? 'font-bold' : 'font-semibold'} text-[var(--heyroq-text-primary)]`}>{name}</span>
                  {entry.lastMessageAt > 0 && (
                    <span className="shrink-0 text-[11px] text-[var(--heyroq-text-muted)]">{formatRelativeTime(entry.lastMessageAt)}</span>
                  )}
                </span>
                <span className="flex items-center gap-2">
                  <span className={`truncate text-xs ${entry.unread ? 'text-[var(--heyroq-text-primary)]' : 'text-[var(--heyroq-text-secondary)]'}`}>
                    {entry.lastSenderId === uid ? 'You: ' : ''}{entry.lastMessagePreview}
                  </span>
                  {entry.unread > 0 && (
                    <span aria-hidden="true" className="ml-auto h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--brand-primary)]" />
                  )}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Conversation({
  uid,
  selection,
  profile,
  summary,
  online,
  onBack,
  onOpenProfile,
  onHidden,
}: {
  uid: string;
  selection: Selection;
  profile?: PublicUserProfile;
  summary?: ConversationSummary;
  online: boolean;
  onBack: () => void;
  onOpenProfile?: (uid: string) => void;
  onHidden: () => void;
}) {
  const { conversationId, otherUid } = selection;
  const name = nameOf(profile);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(MESSAGE_PAGE_SIZE);
  const [confirmed, setConfirmed] = useState<ChatMessage[] | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [mutual, setMutual] = useState<boolean | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [failure, setFailure] = useState<MessagingFailure | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reporting, setReporting] = useState<ChatMessage | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stickToBottom = useRef(true);
  const [listenAttempt, setListenAttempt] = useState(0);
  const notCreatedYet = useRef(false);

  useEffect(() => subscribeToMessages(conversationId, max, (messages, older) => {
    notCreatedYet.current = false;
    setConfirmed(messages);
    setHasOlder(older);
    setLoadFailed(false);
  }, error => {
    // The rules deny reading a conversation that does not exist yet. Show it as
    // empty and listen again after the first message creates it.
    const code = (error as { code?: string })?.code;
    if (code === 'permission-denied') {
      notCreatedYet.current = true;
      setConfirmed([]);
      setHasOlder(false);
    } else {
      setLoadFailed(true);
    }
  }), [conversationId, max, listenAttempt]);

  // Drop local copies once the stored message has arrived.
  useEffect(() => {
    if (!confirmed?.length) return;
    const stored = new Set(confirmed.map(message => message.id));
    setPending(current => current.some(item => stored.has(item.id) && !item.failed)
      ? current.filter(item => !stored.has(item.id))
      : current);
  }, [confirmed]);
  useEffect(() => subscribeToMutualFollow(uid, otherUid, setMutual), [uid, otherUid]);
  useEffect(() => subscribeToBlock(uid, otherUid, setBlocked), [uid, otherUid]);

  // Focus the composer once it is usable (it stays disabled until the follow check loads).
  const focusedComposer = useRef(false);
  useEffect(() => {
    if (focusedComposer.current || mutual !== true || blocked) return;
    const timer = window.setTimeout(() => {
      focusedComposer.current = true;
      composerRef.current?.focus({ preventScroll: true });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [mutual, blocked]);

  // Mark read while the conversation is open and visible.
  const unread = summary?.unread ?? 0;
  useEffect(() => {
    if (!unread || !online || document.visibilityState !== 'visible') return;
    void markConversationRead(conversationId).catch(() => {});
  }, [unread, online, conversationId]);

  const messages = useMemo(() => mergeMessages(confirmed ?? [], pending), [confirmed, pending]);
  const timeline = useMemo(() => buildTimeline(messages), [messages]);

  useEffect(() => {
    const log = logRef.current;
    if (log && stickToBottom.current) log.scrollTop = log.scrollHeight;
  }, [timeline.length]);

  const sendBlockedReason: MessagingFailure | null = blocked
    ? 'blocked'
    : mutual === false
      ? 'not-mutual'
      : null;
  const remaining = remainingCharacters(draft);
  const sendable = canSend(draft) && !sendBlockedReason && mutual === true && online;

  const deliver = useCallback(async (message: ChatMessage, clientMessageId: string) => {
    try {
      await sendDirectMessage(otherUid, clientMessageId, message.text);
      setFailure(null);
      if (notCreatedYet.current) setListenAttempt(attempt => attempt + 1);
    } catch (error) {
      const reason = classifyMessagingError(error);
      setFailure(reason);
      setPending(current => current.map(item => item.id === message.id ? { ...item, pending: false, failed: reason } : item));
      return;
    }
    // The server copy arrives through the listener; drop the local one once it has.
    setPending(current => current.map(item => item.id === message.id ? { ...item, pending: false } : item));
  }, [otherUid]);

  const retries = useRef(new Map<string, string>());

  async function handleSend() {
    if (!sendable) return;
    const text = draft.trim();
    const clientMessageId = newClientMessageId();
    const id = await messageIdFor(uid, clientMessageId);
    retries.current.set(id, clientMessageId);
    const message: ChatMessage = { id, senderId: uid, text, createdAt: Date.now(), pending: true };
    stickToBottom.current = true;
    setPending(current => [...current, message]);
    setDraft('');
    void deliver(message, clientMessageId);
  }

  function retry(message: ChatMessage) {
    const clientMessageId = retries.current.get(message.id);
    if (!clientMessageId) return;
    setPending(current => current.map(item => item.id === message.id ? { ...item, pending: true, failed: undefined } : item));
    void deliver(message, clientMessageId);
  }

  async function toggleBlock() {
    setMenuOpen(false);
    try {
      await setUserBlocked(otherUid, !blocked);
      setNotice(blocked ? `You unblocked ${name}.` : `You blocked ${name}. They can’t message you.`);
    } catch (error) {
      setNotice(FAILURE_MESSAGES[classifyMessagingError(error)]);
    }
  }

  async function hide() {
    setMenuOpen(false);
    try {
      await hideConversation(conversationId);
      onHidden();
    } catch (error) {
      setNotice(FAILURE_MESSAGES[classifyMessagingError(error)]);
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 flex items-center gap-2 px-3 sm:px-4 py-2 border-b border-[var(--glass-border)]">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to conversations"
          className="md:hidden liquid-glass-pill heyroq-focus-ring h-10 w-10 grid place-items-center rounded-full"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onOpenProfile?.(otherUid)}
          disabled={!onOpenProfile}
          className="heyroq-focus-ring min-w-0 flex items-center gap-2 rounded-full pr-2 text-left"
        >
          <UserAvatar uid={otherUid} displayName={name} imageUrl={profile?.avatarUrl || profile?.photoURL} size="sm" />
          <span className="truncate text-sm font-semibold text-[var(--heyroq-text-primary)]">{name}</span>
        </button>
        <div className="relative ml-auto">
          <button
            type="button"
            onClick={() => setMenuOpen(open => !open)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="Conversation options"
            className="liquid-glass-pill heyroq-focus-ring h-10 w-10 grid place-items-center rounded-full"
          >
            <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
          </button>
          {menuOpen && (
            <div role="menu" className="liquid-glass-card absolute right-0 top-11 z-10 w-56 rounded-2xl p-1.5 shadow-[var(--heyroq-shadow-modal)]">
              <button role="menuitem" type="button" onClick={hide} className="heyroq-focus-ring w-full flex items-center gap-2 rounded-xl px-3 py-2 text-sm text-left hover:bg-slate-900/[0.05] dark:hover:bg-white/[0.08]">
                <EyeOff className="w-4 h-4" aria-hidden="true" />Hide conversation
              </button>
              <button role="menuitem" type="button" onClick={toggleBlock} className="heyroq-focus-ring w-full flex items-center gap-2 rounded-xl px-3 py-2 text-sm text-left text-[var(--heyroq-status-danger,#b42318)] hover:bg-slate-900/[0.05] dark:hover:bg-white/[0.08]">
                <Ban className="w-4 h-4" aria-hidden="true" />{blocked ? 'Unblock' : 'Block'} {name}
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-label={'Messages with ' + name}
        onScroll={event => {
          const target = event.currentTarget;
          stickToBottom.current = target.scrollHeight - target.scrollTop - target.clientHeight < 80;
        }}
        className="flex-1 min-h-0 overflow-y-auto subtle-glass-scrollbar px-3 sm:px-4 py-3 space-y-1.5"
      >
        {hasOlder && (
          <div className="text-center pb-2">
            <button
              type="button"
              onClick={() => { stickToBottom.current = false; setMax(current => current + MESSAGE_PAGE_SIZE); }}
              className="liquid-glass-pill heyroq-focus-ring min-h-[36px] px-3 rounded-full text-xs font-semibold"
            >
              Load older messages
            </button>
          </div>
        )}
        {loadFailed && (
          <p role="alert" className="text-sm text-[var(--heyroq-text-secondary)]">Messages could not load. Check your connection.</p>
        )}
        {!confirmed && !loadFailed && (
          <p role="status" className="flex items-center gap-2 text-sm text-[var(--heyroq-text-secondary)]">
            <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Loading messages…
          </p>
        )}
        {confirmed && !messages.length && (
          <p className="py-8 text-center text-sm text-[var(--heyroq-text-secondary)]">No messages yet. Say hello to {name}.</p>
        )}
        {timeline.map(item => item.kind === 'day' ? (
          <p key={item.key} className="py-2 text-center text-[11px] font-semibold uppercase tracking-wide text-[var(--heyroq-text-muted)]">{item.label}</p>
        ) : (
          <React.Fragment key={item.key}>
            <MessageBubble
              message={item.message}
              mine={item.message.senderId === uid}
              onReport={() => setReporting(item.message)}
              onRetry={() => retry(item.message)}
            />
          </React.Fragment>
        ))}
      </div>

      {notice && (
        <p role="status" className="shrink-0 mx-3 sm:mx-4 mb-1 text-xs text-[var(--heyroq-text-secondary)]">{notice}</p>
      )}

      <div className="shrink-0 border-t border-[var(--glass-border)] px-3 sm:px-4 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
        {sendBlockedReason ? (
          <p role="status" className="py-2 text-sm text-[var(--heyroq-text-secondary)]">{FAILURE_MESSAGES[sendBlockedReason]}</p>
        ) : (
          <>
            {failure && (
              <p role="alert" className="pb-1.5 text-xs text-[var(--heyroq-status-warning)]">{FAILURE_MESSAGES[failure]}</p>
            )}
            <form
              className="flex items-end gap-2"
              onSubmit={event => { event.preventDefault(); void handleSend(); }}
            >
              <label htmlFor="messages-composer" className="sr-only">Message {name}</label>
              <textarea
                ref={composerRef}
                id="messages-composer"
                value={draft}
                rows={1}
                maxLength={MESSAGE_MAX_LENGTH + 200}
                onChange={event => {
                  setDraft(event.target.value);
                  const element = event.target;
                  element.style.height = 'auto';
                  element.style.height = Math.min(element.scrollHeight, 160) + 'px';
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={mutual === null ? 'Loading…' : 'Write a message'}
                disabled={mutual !== true}
                aria-describedby={remaining !== null ? 'messages-composer-count' : undefined}
                className="flex-1 resize-none rounded-2xl border border-[var(--glass-border-strong)] bg-transparent px-3.5 py-2.5 text-sm leading-5 text-[var(--heyroq-text-primary)] placeholder:text-[var(--heyroq-text-muted)] heyroq-focus-ring"
              />
              <button
                type="submit"
                disabled={!sendable}
                aria-label="Send message"
                className="heyroq-btn-primary heyroq-focus-ring h-11 w-11 shrink-0 grid place-items-center rounded-full disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Send className="w-4 h-4" aria-hidden="true" />
              </button>
            </form>
            {remaining !== null && (
              <p
                id="messages-composer-count"
                aria-live="polite"
                className={`pt-1 text-right text-[11px] ${remaining < 0 ? 'text-[var(--heyroq-status-warning)] font-semibold' : 'text-[var(--heyroq-text-muted)]'}`}
              >
                {remaining < 0 ? `${-remaining} characters over the limit` : `${remaining} characters left`}
              </p>
            )}
          </>
        )}
      </div>

      {reporting && (
        <ReportMessageDialog
          name={name}
          onCancel={() => setReporting(null)}
          onSubmit={async reason => {
            await reportDirectMessage(conversationId, reporting.id, reason);
            setReporting(null);
            setNotice('Thanks. The message was reported for review.');
          }}
        />
      )}
    </div>
  );
}

function MessageBubble({
  message,
  mine,
  onReport,
  onRetry,
}: {
  message: ChatMessage;
  mine: boolean;
  onReport: () => void;
  onRetry: () => void;
}) {
  return (
    <div className={`group flex items-end gap-1.5 ${mine ? 'justify-end' : 'justify-start'}`}>
      {!mine && !message.pending && (
        <span className="order-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
          <button
            type="button"
            onClick={onReport}
            aria-label="Report message"
            title="Report message"
            className="heyroq-focus-ring h-8 w-8 grid place-items-center rounded-full text-[var(--heyroq-text-muted)] hover:text-[var(--heyroq-text-primary)]"
          >
            <Flag className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </span>
      )}
      <div
        className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm leading-5 whitespace-pre-wrap break-words ${
          mine
            ? 'bg-[#B95318] text-white rounded-br-md'
            : 'liquid-glass-card text-[var(--heyroq-text-primary)] rounded-bl-md'
        } ${message.pending ? 'opacity-70' : ''}`}
      >
        <p>{message.text}</p>
        <p className={`mt-0.5 text-[10px] ${mine ? 'text-white/80' : 'text-[var(--heyroq-text-muted)]'} text-right`}>
          {message.failed ? (
            <button type="button" onClick={onRetry} className="underline font-semibold heyroq-focus-ring rounded">
              Not sent. Retry
            </button>
          ) : message.pending ? 'Sending…' : (
            <time dateTime={new Date(message.createdAt).toISOString()}>{timeLabel(message.createdAt)}</time>
          )}
        </p>
      </div>
    </div>
  );
}

function ReportMessageDialog({
  name,
  onCancel,
  onSubmit,
}: {
  name: string;
  onCancel: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [choice, setChoice] = useState(REPORT_REASONS[0]);
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstRef = useRef<HTMLInputElement>(null);
  useEffect(() => { firstRef.current?.focus(); }, []);

  const reason = (details.trim() ? `${choice}: ${details.trim()}` : choice).slice(0, REPORT_REASON_MAX_LENGTH);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="report-message-title"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); onCancel(); }
      }}
      className="absolute inset-0 z-20 grid place-items-center bg-black/30 p-4"
    >
      <form
        className="liquid-glass-card w-full max-w-sm rounded-3xl p-5 space-y-3 bg-[var(--heyroq-bg-elevated,var(--heyroq-bg-canvas))]"
        onSubmit={async event => {
          event.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await onSubmit(reason);
          } catch (failure) {
            setError(FAILURE_MESSAGES[classifyMessagingError(failure)]);
            setBusy(false);
          }
        }}
      >
        <h3 id="report-message-title" className="font-heading text-lg font-bold">Report message</h3>
        <p className="text-xs text-[var(--heyroq-text-secondary)]">
          A moderator will see this message from {name} and up to 10 earlier messages in this conversation.
        </p>
        <fieldset className="space-y-1.5">
          <legend className="sr-only">Reason</legend>
          {REPORT_REASONS.map((option, index) => (
            <label key={option} className="flex items-center gap-2 text-sm">
              <input
                ref={index === 0 ? firstRef : undefined}
                type="radio"
                name="report-reason"
                value={option}
                checked={choice === option}
                onChange={() => setChoice(option)}
              />
              {option}
            </label>
          ))}
        </fieldset>
        <label className="block text-xs text-[var(--heyroq-text-secondary)]">
          Details (optional)
          <input
            type="text"
            value={details}
            maxLength={150}
            onChange={event => setDetails(event.target.value)}
            className="mt-1 w-full rounded-xl border border-[var(--glass-border-strong)] bg-transparent px-3 py-2 text-sm text-[var(--heyroq-text-primary)] heyroq-focus-ring"
          />
        </label>
        {error && <p role="alert" className="text-xs text-[var(--heyroq-status-warning)]">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onCancel} className="liquid-glass-pill heyroq-focus-ring min-h-[40px] px-4 rounded-full text-xs font-semibold">Cancel</button>
          <button type="submit" disabled={busy} className="heyroq-btn-primary heyroq-focus-ring min-h-[40px] px-4 rounded-full text-xs font-semibold disabled:opacity-60">
            {busy ? 'Reporting…' : 'Report'}
          </button>
        </div>
      </form>
    </div>
  );
}
