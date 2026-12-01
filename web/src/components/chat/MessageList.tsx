import { joinsPreviousMessage } from '../../lib/message-grouping';
import type { BotAvatarState } from '../common/BotAvatar';
import { BotIdentityAvatar } from '../common/BotIdentityAvatar';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useCallback,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Message, useChatStore } from '../../stores/chat';
import { MessageBubble } from './MessageBubble';
import { StreamingDisplay } from './StreamingDisplay';
import { EmojiAvatar } from '../common/EmojiAvatar';
import { ErrorBoundary } from '../common';
import {
  Loader2,
  ChevronUp,
  ChevronDown,
  AlertTriangle,
  Code2,
  Zap,
  BookOpen,
  Wrench,
} from 'lucide-react';
import { useDisplayMode } from '../../hooks/useDisplayMode';
import { resolveSystemMessage } from '../../lib/system-message-registry';
import {
  getPresentedMessageContent,
  isHeldBackgroundAcknowledgement,
} from '../../lib/message-presentation';
import {
  getMessageDisplayTimestamp,
  orderMessagesForTimeline,
} from '../../lib/message-timeline';
import { resolveAgentDisplayIdentity } from '../../utils/agent-identity';
import { useAuthStore } from '../../stores/auth';
import type { InteractionMode } from '../../types';

interface MessageListProps {
  messages: Message[];
  loading: boolean;
  hasMore: boolean;
  onLoadMore: () => void;
  /** Increment to force scroll to bottom (e.g. after sending a message) */
  scrollTrigger?: number;
  /** Current group JID — used to save/restore scroll position across group switches */
  groupJid?: string;
  /** Whether the agent is currently processing */
  isWaiting?: boolean;
  /** If set, this MessageList is showing a sub-agent's messages */
  agentId?: string;
  /** Human-readable name of the active conversation for empty-state clarity */
  contextLabel?: string;
  /** Agent Profile identity for every conversation in this workspace */
  agentName?: string;
  agentProfileId?: string;
  agentAvatarState?: BotAvatarState;
  agentAvatarUrl?: string | null;
  agentAvatarEmoji?: string | null;
  agentAvatarColor?: string | null;
  agentAvatarShape?: string | null;
  interactionMode?: InteractionMode;
  /** Callback to send a message (used for quick prompts in empty state) */
  onSend?: (content: string) => void;
}

type FlatItem =
  | { type: 'date'; content: string }
  | { type: 'divider'; content: string }
  | { type: 'spawn'; content: string }
  | { type: 'error'; content: string }
  | { type: 'message'; content: Message };

// Intl.DateTimeFormat construction is expensive; reuse one instance across all
// rows so flatMessages doesn't re-pay the cost per message on every re-group.
const DATE_LABEL_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});

const quickPrompts = [
  { icon: Code2, title: '分析代码', desc: '帮我阅读和分析一段代码的逻辑' },
  { icon: Zap, title: '自动化脚本', desc: '编写一个自动化处理任务的脚本' },
  { icon: BookOpen, title: '技术概念', desc: '用简单的语言解释一个技术概念' },
  { icon: Wrench, title: '调试问题', desc: '帮我定位和修复一个 Bug' },
];

export function MessageList({
  messages,
  loading,
  hasMore,
  onLoadMore,
  scrollTrigger,
  groupJid,
  isWaiting,
  agentId,
  contextLabel,
  agentName,
  agentProfileId,
  agentAvatarState,
  agentAvatarUrl,
  agentAvatarEmoji,
  agentAvatarColor,
  agentAvatarShape,
  interactionMode = 'assistant',
  onSend,
}: MessageListProps) {
  const { mode: displayMode } = useDisplayMode();
  const thinkingCache = useChatStore((s) => s.thinkingCache ?? {});
  const thinkingDurationCache = useChatStore(
    (s) => s.thinkingDurationCache ?? {},
  );
  const hasWorkflowCard = useChatStore((state) => {
    const current = agentId
      ? state.agentStreaming[agentId]
      : state.streaming[groupJid ?? ''];
    return Object.values(current?.taskStates ?? {}).some(
      (task) => task.taskType === 'local_workflow' && task.workflowRun,
    );
  });
  // Spawn agents: selector returns stable reference (the agents array itself),
  // then useMemo filters for spawn kind. Direct .filter() in selector causes
  // infinite re-render because Zustand sees a new array reference every time.
  const allAgentsForSpawn = useChatStore((s) =>
    groupJid ? s.agents[groupJid] : undefined,
  );
  const spawnAgents = useMemo(
    () =>
      (allAgentsForSpawn ?? []).filter(
        (a) => a.kind === 'spawn' && a.status === 'running',
      ),
    [allAgentsForSpawn],
  );
  const appearance = useAuthStore((state) => state.appearance);
  const agentIdentity = resolveAgentDisplayIdentity({
    agentName,
    avatarUrl: agentAvatarUrl,
    avatarEmoji: agentAvatarEmoji,
    avatarColor: agentAvatarColor,
    mainAvatarUrl: appearance?.aiAvatarUrl,
    mainAvatarEmoji:
      appearance?.aiAvatarMode === 'emoji'
        ? appearance.aiAvatarEmoji
        : undefined,
    mainAvatarColor:
      appearance?.aiAvatarMode === 'emoji'
        ? appearance.aiAvatarColor
        : undefined,
  });
  const timelineMessages = useMemo(
    () => orderMessagesForTimeline(messages),
    [messages],
  );
  const parentRef = useRef<HTMLDivElement>(null);
  const scrollStateRef = useRef({ autoScroll: true, atTop: false });
  // A near-bottom scroll event from layout or smooth animation is not consent
  // to resume following after the reader deliberately moved toward history.
  const readingIntentRef = useRef(false);
  const returnToBottomStartRef = useRef<number | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [atTop, setAtTop] = useState(false);
  const prevMessageCount = useRef(timelineMessages.length);
  // Window during which the scroll handler ignores updates and the streaming
  // RAF skips its catch-up scroll, so a user-initiated smooth scroll can run
  // uninterrupted (≈500ms browser default + 100ms slack).
  const smoothScrollUntilRef = useRef(0);
  const smoothCatchUpTimerRef = useRef<number | null>(null);
  const SMOOTH_SCROLL_LOCK_MS = 600;

  const scheduleSmoothCatchUp = useCallback(() => {
    if (smoothCatchUpTimerRef.current !== null) {
      window.clearTimeout(smoothCatchUpTimerRef.current);
    }
    const delay = Math.max(0, smoothScrollUntilRef.current - Date.now()) + 16;
    smoothCatchUpTimerRef.current = window.setTimeout(() => {
      smoothCatchUpTimerRef.current = null;
      if (!scrollStateRef.current.autoScroll) return;
      const parent = parentRef.current;
      if (!parent) return;
      parent.scrollTo({ top: parent.scrollHeight });
    }, delay);
  }, []);

  useEffect(() => {
    return () => {
      if (smoothCatchUpTimerRef.current !== null) {
        window.clearTimeout(smoothCatchUpTimerRef.current);
      }
    };
  }, []);

  // Compute flatMessages (with date headers) before virtualizer
  const flatMessages = useMemo<FlatItem[]>(() => {
    const grouped = timelineMessages.reduce(
      (acc, msg) => {
        const date = DATE_LABEL_FORMATTER.format(
          new Date(getMessageDisplayTimestamp(msg)),
        );
        if (!acc[date]) acc[date] = [];
        acc[date].push(msg);
        return acc;
      },
      {} as Record<string, Message[]>,
    );

    const items: FlatItem[] = [];
    Object.entries(grouped).forEach(([date, msgs]) => {
      items.push({ type: 'date', content: date });
      msgs.forEach((msg) => {
        const messageHasRunningWorkflow = msg.workflow_runs?.some(
          (run) => run.status === 'running',
        );
        if (
          msg.is_from_me &&
          (hasWorkflowCard || messageHasRunningWorkflow) &&
          isHeldBackgroundAcknowledgement(msg.content)
        ) {
          // While the SDK Workflow is live, its structured card is the single
          // source of truth. The acknowledgement is restored automatically if
          // the card disappears because of an interruption or failed restore.
          return;
        }
        if (
          msg.source_kind === 'interrupt_partial' &&
          msg.finalization_reason === 'interrupted' &&
          !getPresentedMessageContent(msg).trim() &&
          !msg.attachments
        ) {
          return;
        }
        if (msg.sender === '__system__') {
          if (msg.content.startsWith('context_overflow:')) {
            items.push({ type: 'message', content: msg });
          } else {
            const resolved = resolveSystemMessage(msg.content);
            items.push({ type: resolved.style, content: resolved.text });
          }
        } else if (!msg.is_from_me && /^\/(sw|spawn)\s+/i.test(msg.content)) {
          // /sw or /spawn commands render as compact spawn-task cards
          items.push({
            type: 'spawn',
            content: msg.content.replace(/^\/(sw|spawn)\s+/i, ''),
          });
        } else {
          items.push({ type: 'message', content: msg });
        }
      });
    });
    return items;
  }, [timelineMessages, hasWorkflowCard]);

  // Chat always starts at bottom — no scroll position restoration.
  // key={...} on <MessageList> guarantees a fresh mount on group/tab switch.
  const virtualizer = useVirtualizer({
    count: flatMessages.length,
    getScrollElement: () => parentRef.current,
    initialOffset: flatMessages.length > 0 ? 99999999 : 0,
    getItemKey: (index) => {
      const item = flatMessages[index];
      if (!item) return index;
      switch (item.type) {
        case 'date':
          return `date-${item.content}`;
        case 'divider':
          return `div-${index}`;
        case 'spawn':
          return `spawn-${index}`;
        case 'error':
          return `err-${index}`;
        case 'message':
          return item.content.id;
      }
    },
    estimateSize: (index) => {
      const item = flatMessages[index];
      if (!item) return 100;
      switch (item.type) {
        case 'date':
          return 48;
        case 'divider':
        case 'spawn':
        case 'error':
          return 56;
        case 'message': {
          const len = item.content.content.length;
          if (item.content.is_from_me) {
            // AI messages often contain markdown tables, code blocks, and
            // structured content that renders much taller than plain text.
            // A low cap causes the virtualizer to miscalculate total height,
            // leading to scroll position oscillation (visible flickering).
            return Math.max(80, Math.ceil(len / 40) * 24 + 80);
          }
          return Math.max(48, Math.min(200, Math.ceil(len / 80) * 24 + 40));
        }
        default:
          return 100;
      }
    },
    overscan: window.innerWidth < 1024 ? 12 : 8,
  });

  // A viewport/keyboard resize is layout, not an intentional scroll into
  // history. Keep a pinned reader at the latest reply after rows remeasure.
  const viewportSize = useRef({ width: 0, height: 0, content: 0 });
  useLayoutEffect(() => {
    const parent = parentRef.current;
    if (!parent) return;
    let frame = 0;
    const resize = () => {
      viewportSize.current = {
        width: parent.clientWidth,
        height: parent.clientHeight,
        content: parent.scrollHeight,
      };
      if (!scrollStateRef.current.autoScroll) return;
      cancelAnimationFrame(frame);
      // Virtual rows can remeasure while scrolling. Defer writes so the
      // ResizeObserver delivery itself never creates a nested resize loop.
      frame = requestAnimationFrame(() => {
        if (!scrollStateRef.current.autoScroll) return;
        parent.scrollTop = parent.scrollHeight;
      });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(parent);
    if (parent.firstElementChild) observer.observe(parent.firstElementChild);
    const dock = parent
      .closest('[data-conversation-canvas]')
      ?.querySelector('[data-composer-dock]');
    if (dock) observer.observe(dock);
    resize();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [virtualizer]);

  // Record a reader's intent before the browser's scroll event. A resize or
  // pending initial/smooth correction can otherwise race that event.
  const beginReading = useCallback(() => {
    const parent = parentRef.current;
    if (!parent || parent.scrollHeight <= parent.clientHeight + 1) return;
    if (Date.now() < smoothScrollUntilRef.current) {
      parent.scrollTo({ top: parent.scrollTop, behavior: 'instant' });
    }
    smoothScrollUntilRef.current = 0;
    readingIntentRef.current = true;
    returnToBottomStartRef.current = null;
    if (scrollStateRef.current.autoScroll) {
      scrollStateRef.current.autoScroll = false;
      setAutoScroll(false);
    }
  }, []);

  const allowFollowAtBottom = useCallback(() => {
    const parent = parentRef.current;
    if (!parent || !readingIntentRef.current) return;
    const gap = parent.scrollHeight - parent.scrollTop - parent.clientHeight;
    if (gap <= 0) {
      readingIntentRef.current = false;
      returnToBottomStartRef.current = null;
      scrollStateRef.current.autoScroll = true;
      setAutoScroll(true);
    } else {
      // A downward gesture alone does not mean the reader has reached bottom.
      returnToBottomStartRef.current = parent.scrollTop;
    }
  }, []);

  // Detect at-bottom (autoScroll) and at-top (loadMore) via the scroll event.
  // Critically, this fires only on actual scroll events — not when scrollHeight
  // grows during streaming with scrollTop unchanged. So content growth never
  // spuriously flips autoScroll off (the failure mode of the IntersectionObserver
  // approach in PR #455). The ref is updated synchronously to avoid races with
  // the streaming RAF catch-up.
  useEffect(() => {
    const parent = parentRef.current;
    if (!parent) return;

    const nestedCanScroll = (
      target: EventTarget | null,
      direction: 'up' | 'down',
    ) => {
      let node = target instanceof Element ? target : null;
      while (node && node !== parent) {
        const overflow = getComputedStyle(node).overflowY;
        if (overflow === 'auto' || overflow === 'scroll') {
          if (direction === 'up' && node.scrollTop > 0) return true;
          if (
            direction === 'down' &&
            node.scrollTop + node.clientHeight < node.scrollHeight - 1
          )
            return true;
        }
        node = node.parentElement;
      }
      return false;
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || !event.deltaY) return;
      const direction = event.deltaY < 0 ? 'up' : 'down';
      if (nestedCanScroll(event.target, direction)) return;
      if (direction === 'up') beginReading();
      else allowFollowAtBottom();
    };
    let touchY: number | null = null;
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : null;
    };
    const touchMove = (event: TouchEvent) => {
      const y = event.touches.length === 1 ? event.touches[0].clientY : null;
      if (y === null || touchY === null) {
        touchY = y;
        return;
      }
      const delta = y - touchY;
      if (Math.abs(delta) > 2) {
        const direction = delta > 0 ? 'up' : 'down';
        if (
          !event.defaultPrevented &&
          !nestedCanScroll(event.target, direction)
        ) {
          if (direction === 'up') beginReading();
          else allowFollowAtBottom();
        }
        touchY = y;
      }
    };
    let scrollbarY: number | null = null;
    const pointerDown = (event: PointerEvent) => {
      const scrollbarWidth = parent.offsetWidth - parent.clientWidth;
      if (
        event.pointerType === 'mouse' &&
        event.target === parent &&
        scrollbarWidth > 0 &&
        event.clientX >= parent.getBoundingClientRect().right - scrollbarWidth
      ) {
        scrollbarY = event.clientY;
        beginReading();
      }
    };
    const pointerMove = (event: PointerEvent) => {
      if (scrollbarY === null || event.pointerType !== 'mouse') return;
      if (event.clientY > scrollbarY) allowFollowAtBottom();
      else if (event.clientY < scrollbarY) beginReading();
      scrollbarY = event.clientY;
    };
    const pointerEnd = () => {
      scrollbarY = null;
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest('button, a, [role="button"]')
      )
        return;
      if (
        ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
        (event.key === ' ' && event.shiftKey)
      )
        beginReading();
      else if (
        ['ArrowDown', 'PageDown', 'End'].includes(event.key) ||
        event.key === ' '
      )
        allowFollowAtBottom();
    };
    const handleScroll = () => {
      // While a programmatic smooth scroll is animating, ignore intermediate
      // scroll events — they would briefly set autoScroll=false mid-animation
      // and flicker the floating "scroll to bottom" button.
      if (Date.now() < smoothScrollUntilRef.current) return;

      const { scrollTop, scrollHeight, clientHeight } = parent;
      if (
        parent.clientWidth !== viewportSize.current.width ||
        clientHeight !== viewportSize.current.height ||
        scrollHeight !== viewportSize.current.content
      )
        return;
      const gap = scrollHeight - scrollTop - clientHeight;
      const isAtBottom = gap < 10;
      if (
        gap <= 1 &&
        readingIntentRef.current &&
        returnToBottomStartRef.current !== null &&
        scrollTop > returnToBottomStartRef.current
      ) {
        readingIntentRef.current = false;
        returnToBottomStartRef.current = null;
      }
      const shouldFollow = isAtBottom && !readingIntentRef.current;
      const isAtTop = scrollTop < 50;

      if (scrollStateRef.current.autoScroll !== shouldFollow) {
        scrollStateRef.current.autoScroll = shouldFollow;
        setAutoScroll(shouldFollow);
      }
      if (scrollStateRef.current.atTop !== isAtTop) {
        scrollStateRef.current.atTop = isAtTop;
        setAtTop(isAtTop);
      }

      if (scrollTop < 100 && hasMore && !loading) {
        onLoadMore();
      }
    };

    parent.addEventListener('scroll', handleScroll);
    parent.addEventListener('wheel', wheel, { passive: true });
    parent.addEventListener('touchstart', touchStart, { passive: true });
    parent.addEventListener('touchmove', touchMove, { passive: true });
    parent.addEventListener('keydown', keydown);
    parent.addEventListener('pointerdown', pointerDown);
    window.addEventListener('pointermove', pointerMove);
    window.addEventListener('pointerup', pointerEnd);
    window.addEventListener('pointercancel', pointerEnd);
    return () => {
      parent.removeEventListener('scroll', handleScroll);
      parent.removeEventListener('wheel', wheel);
      parent.removeEventListener('touchstart', touchStart);
      parent.removeEventListener('touchmove', touchMove);
      parent.removeEventListener('keydown', keydown);
      parent.removeEventListener('pointerdown', pointerDown);
      window.removeEventListener('pointermove', pointerMove);
      window.removeEventListener('pointerup', pointerEnd);
      window.removeEventListener('pointercancel', pointerEnd);
    };
  }, [
    hasMore,
    loading,
    onLoadMore,
    groupJid,
    beginReading,
    allowFollowAtBottom,
  ]);

  // 新消息自动滚到底部
  useEffect(() => {
    if (autoScroll && timelineMessages.length > prevMessageCount.current) {
      requestAnimationFrame(() => {
        const parent = parentRef.current;
        if (!parent || !scrollStateRef.current.autoScroll) return;
        smoothScrollUntilRef.current = Date.now() + SMOOTH_SCROLL_LOCK_MS;
        parent.scrollTo({ top: parent.scrollHeight, behavior: 'smooth' });
        scheduleSmoothCatchUp();
      });
    }
    prevMessageCount.current = timelineMessages.length;
  }, [timelineMessages.length, autoScroll, scheduleSmoothCatchUp]);

  // 外部触发滚到底部（发送消息后）
  useEffect(() => {
    if (scrollTrigger && scrollTrigger > 0) {
      // Sending is an explicit request to follow the new message. A subsequent
      // reader gesture can still cancel the queued correction.
      readingIntentRef.current = false;
      returnToBottomStartRef.current = null;
      scrollStateRef.current.autoScroll = true;
      setAutoScroll(true);
      requestAnimationFrame(() => {
        const parent = parentRef.current;
        if (!parent || !scrollStateRef.current.autoScroll) return;
        smoothScrollUntilRef.current = Date.now() + SMOOTH_SCROLL_LOCK_MS;
        parent.scrollTo({ top: parent.scrollHeight, behavior: 'smooth' });
        scheduleSmoothCatchUp();
      });
    }
  }, [scrollTrigger, scheduleSmoothCatchUp]);

  // Fallback: 消息在挂载后加载（首次页面加载时 store 为空）
  // initialOffset 只在挂载时生效，消息后加载需要手动定位
  const initialScrollDone = useRef(flatMessages.length > 0);
  useLayoutEffect(() => {
    if (!initialScrollDone.current && flatMessages.length > 0) {
      initialScrollDone.current = true;
      prevMessageCount.current = timelineMessages.length;
      virtualizer.scrollToIndex(flatMessages.length - 1, { align: 'end' });
      if (parentRef.current) {
        parentRef.current.scrollTop = parentRef.current.scrollHeight;
      }
      setAutoScroll(true);
      // 4-frame rAF chain (~66ms) to wait for measureElement to complete
      let handle: number;
      const correct = (depth: number) => {
        handle = requestAnimationFrame(() => {
          if (!scrollStateRef.current.autoScroll) return;
          if (parentRef.current) {
            parentRef.current.scrollTop = parentRef.current.scrollHeight;
          }
          if (depth < 3) correct(depth + 1);
        });
      };
      correct(0);
      return () => cancelAnimationFrame(handle);
    }
  }, [flatMessages.length, virtualizer, timelineMessages.length]);

  // Safety net: initialOffset relies on estimated sizes which may be inaccurate.
  // After mount (or when messages load asynchronously), verify we're actually at
  // the bottom and correct if not. Depends on flatMessages.length so that async
  // message loading triggers a fresh round of corrections.
  useEffect(() => {
    if (flatMessages.length === 0) return;
    const timers: number[] = [];
    for (const delay of [50, 150, 300, 500]) {
      timers.push(
        window.setTimeout(() => {
          const el = parentRef.current;
          if (!el || !scrollStateRef.current.autoScroll) return;
          const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (gap > 100) {
            el.scrollTop = el.scrollHeight;
          }
        }, delay),
      );
    }
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flatMessages.length]);

  // Auto-scroll when streaming content is active. Subscribes directly to the
  // chat store (no React re-render) and schedules a single rAF-coalesced
  // scrollTo per animation frame, regardless of how many text_delta /
  // thinking_delta updates land. This replaces the 100ms setInterval poll
  // (PR #455 era) which competed with smooth scrolls and caused 3-4 visible
  // jumps when the user scrolled to the bottom mid-stream.
  const hasStreaming = useChatStore((s) =>
    agentId ? !!s.agentStreaming[agentId] : !!s.streaming[groupJid ?? ''],
  );
  useEffect(() => {
    if (!hasStreaming) return;

    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        // Yield to any in-progress smooth scroll so we don't snap-interrupt it.
        if (Date.now() < smoothScrollUntilRef.current) {
          scheduleSmoothCatchUp();
          return;
        }
        if (!scrollStateRef.current.autoScroll) return;
        const parent = parentRef.current;
        if (!parent) return;
        parent.scrollTo({ top: parent.scrollHeight });
      });
    };

    const readStreaming = (state: ReturnType<typeof useChatStore.getState>) =>
      agentId ? state.agentStreaming[agentId] : state.streaming[groupJid ?? ''];

    let prevText = readStreaming(useChatStore.getState())?.partialText ?? '';
    let prevThinking =
      readStreaming(useChatStore.getState())?.thinkingText ?? '';

    const unsubscribe = useChatStore.subscribe((state) => {
      const cur = readStreaming(state);
      const curText = cur?.partialText ?? '';
      const curThinking = cur?.thinkingText ?? '';
      if (curText !== prevText || curThinking !== prevThinking) {
        prevText = curText;
        prevThinking = curThinking;
        schedule();
      }
    });

    return () => {
      unsubscribe();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [hasStreaming, agentId, groupJid, scheduleSmoothCatchUp]);

  const scrollToTop = useCallback(() => {
    beginReading();
    parentRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [beginReading]);

  const scrollToBottom = useCallback(() => {
    readingIntentRef.current = false;
    returnToBottomStartRef.current = null;
    scrollStateRef.current.autoScroll = true;
    setAutoScroll(true);
    smoothScrollUntilRef.current = Date.now() + SMOOTH_SCROLL_LOCK_MS;
    const parent = parentRef.current;
    if (!parent) return;
    parent.scrollTo({ top: parent.scrollHeight, behavior: 'smooth' });
    scheduleSmoothCatchUp();
  }, [scheduleSmoothCatchUp]);

  const showScrollButtons = timelineMessages.length > 0;

  return (
    <div className="relative flex-1 overflow-hidden overflow-x-hidden">
      <div
        ref={parentRef}
        data-conversation-timeline
        className="h-full overflow-y-auto overflow-x-hidden pb-10 pt-6"
      >
        <div
          className={
            displayMode === 'compact'
              ? 'mx-auto px-4 min-w-0'
              : 'conversation-transcript-content max-w-4xl mx-auto px-4 min-w-0'
          }
        >
          {loading && hasMore && (
            <div className="flex justify-center py-4">
              <Loader2 className="animate-spin text-primary" size={24} />
            </div>
          )}

          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const item = flatMessages[virtualItem.index];
              if (!item) return null;

              if (item.type === 'date') {
                return (
                  <div
                    key={virtualItem.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <div className="flex justify-center my-6">
                      <span className="bg-surface px-4 py-1 rounded-full text-xs text-muted-foreground border border-border">
                        {item.content}
                      </span>
                    </div>
                  </div>
                );
              }

              if (item.type === 'divider') {
                return (
                  <div
                    key={virtualItem.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <div className="flex items-center gap-3 my-6 px-4">
                      <div className="flex-1 border-t border-amber-300" />
                      <span className="text-xs text-amber-600 whitespace-pre-wrap">
                        {item.content}
                      </span>
                      <div className="flex-1 border-t border-amber-300" />
                    </div>
                  </div>
                );
              }

              if (item.type === 'spawn') {
                return (
                  <div
                    key={virtualItem.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <div className="flex items-center gap-2 my-4 px-4">
                      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-violet-50 dark:bg-violet-950/40 text-xs text-violet-600 dark:text-violet-400 border border-violet-200 dark:border-violet-800">
                        <span>⚡</span>
                        <span className="font-medium">并行任务</span>
                        <span className="text-violet-400 dark:text-violet-500">
                          |
                        </span>
                        <span className="max-w-[400px] truncate">
                          {item.content}
                        </span>
                      </span>
                    </div>
                  </div>
                );
              }

              if (item.type === 'error') {
                return (
                  <div
                    key={virtualItem.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualItem.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <div className="flex items-center gap-3 my-6 px-4">
                      <div className="flex-1 border-t border-red-300" />
                      <span className="text-xs text-red-600 whitespace-pre-wrap flex items-center gap-1">
                        <AlertTriangle size={14} />
                        {item.content}
                      </span>
                      <div className="flex-1 border-t border-red-300" />
                    </div>
                  </div>
                );
              }

              const message = item.content;
              const showTime = false;
              const preceding = flatMessages[virtualItem.index - 1];
              const showAuthor = !joinsPreviousMessage(
                preceding?.type === 'message'
                  ? {
                      author:
                        String(preceding.content.is_from_me) +
                        ':' +
                        preceding.content.sender,
                      timestamp: getMessageDisplayTimestamp(preceding.content),
                    }
                  : undefined,
                {
                  author: String(message.is_from_me) + ':' + message.sender,
                  timestamp: getMessageDisplayTimestamp(message),
                },
              );

              return (
                <div
                  key={virtualItem.key}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                  ref={virtualizer.measureElement}
                  data-index={virtualItem.index}
                >
                  <ErrorBoundary>
                    <MessageBubble
                      message={message}
                      showTime={showTime}
                      showAuthor={showAuthor}
                      thinkingContent={thinkingCache[message.id]}
                      thinkingDurationMs={thinkingDurationCache[message.id]}
                      agentName={agentIdentity.name}
                      agentProfileId={agentProfileId}
                      agentAvatarUrl={agentAvatarUrl}
                      agentAvatarEmoji={agentAvatarEmoji}
                      agentAvatarColor={agentAvatarColor}
                      agentAvatarShape={agentAvatarShape}
                    />
                  </ErrorBoundary>
                </div>
              );
            })}
          </div>

          {timelineMessages.length === 0 && !loading && (
            <div
              data-hc-empty-state
              className="conversation-greeting absolute inset-x-0 top-0 bottom-0 flex items-center justify-center px-6"
            >
              <div className="w-full max-w-xl">
                <div className="flex items-start gap-3">
                  {agentProfileId ? (
                    <BotIdentityAvatar
                      bot={{
                        profile_id: agentProfileId,
                        name: agentIdentity.name,
                        avatar_url: agentAvatarUrl,
                        avatar_emoji: agentAvatarEmoji,
                        avatar_color: agentAvatarColor,
                      }}
                      size="lg"
                      state={agentAvatarState}
                    />
                  ) : (
                    <EmojiAvatar
                      imageUrl={agentIdentity.imageUrl}
                      emoji={agentIdentity.emoji}
                      color={agentIdentity.color}
                      fallbackChar={agentIdentity.fallbackChar}
                      size="md"
                      className="mt-0.5 !h-10 !w-10 shrink-0 !text-lg"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <h2 className="text-xl font-medium leading-7 text-foreground">
                      {agentId
                        ? contextLabel || '继续对话'
                        : '今天需要我帮你处理什么？'}
                    </h2>
                    <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
                      {agentId && contextLabel
                        ? `“${contextLabel}”使用独立上下文。直接输入你的问题。`
                        : `我是 ${agentIdentity.name}。从下方交代一项工作。`}
                    </p>
                  </div>
                </div>

                {onSend && (
                  <details className="mt-5 text-sm text-muted-foreground">
                    <summary className="cursor-pointer min-h-11">
                      试试这些话题
                    </summary>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {quickPrompts.map((prompt) => (
                        <button
                          key={prompt.title}
                          onClick={() => onSend(prompt.desc)}
                          className="group min-h-[72px] rounded-lg border border-border/70 bg-background/70 px-3.5 py-3 text-left transition-colors hover:border-border hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.99] cursor-pointer"
                        >
                          <div className="flex items-start gap-3">
                            <prompt.icon
                              className="mt-0.5 h-4.5 w-4.5 shrink-0 text-muted-foreground group-hover:text-foreground"
                              strokeWidth={1.75}
                            />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium text-foreground">
                                {prompt.title}
                              </span>
                              <span className="mt-0.5 block overflow-hidden text-ellipsis text-xs leading-5 text-muted-foreground">
                                {prompt.desc}
                              </span>
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            </div>
          )}

          {groupJid && !agentId && (
            <StreamingDisplay
              groupJid={groupJid}
              isWaiting={!!isWaiting}
              senderName={agentIdentity.name}
              agentProfileId={agentProfileId}
              agentAvatarState={agentAvatarState}
              agentAvatarUrl={agentAvatarUrl}
              agentAvatarEmoji={agentAvatarEmoji}
              agentAvatarColor={agentAvatarColor}
              agentAvatarShape={agentAvatarShape}
              interactionMode={interactionMode}
            />
          )}
          {groupJid && agentId && (
            <StreamingDisplay
              groupJid={groupJid}
              isWaiting={!!isWaiting}
              agentId={agentId}
              senderName={agentIdentity.name}
              agentProfileId={agentProfileId}
              agentAvatarState={agentAvatarState}
              agentAvatarUrl={agentAvatarUrl}
              agentAvatarEmoji={agentAvatarEmoji}
              agentAvatarColor={agentAvatarColor}
              agentAvatarShape={agentAvatarShape}
              interactionMode={interactionMode}
            />
          )}

          {/* Inline streaming for spawn agents — parallel tasks in same chat */}
          {groupJid &&
            !agentId &&
            spawnAgents.map((a) => (
              <StreamingDisplay
                key={a.id}
                groupJid={groupJid}
                isWaiting={true}
                agentId={a.id}
                senderName={a.name}
                agentAvatarUrl={agentAvatarUrl}
                agentAvatarEmoji={agentAvatarEmoji}
                agentAvatarColor={agentAvatarColor}
                agentAvatarShape={agentAvatarShape}
                interactionMode={interactionMode}
              />
            ))}
        </div>
      </div>

      {/* Floating scroll buttons */}
      {showScrollButtons && (
        <div className="conversation-scroll-actions absolute right-4 bottom-4 flex flex-col gap-1.5">
          {!atTop && (
            <button
              onClick={scrollToTop}
              className="size-11 md:size-8 rounded-full bg-foreground/5 backdrop-blur-sm flex items-center justify-center text-muted-foreground/60 hover:text-foreground hover:bg-foreground/10 transition-all cursor-pointer"
              title="回到顶部"
              aria-label="回到顶部"
            >
              <ChevronUp className="w-4 h-4" />
            </button>
          )}
          {!autoScroll && (
            <button
              onClick={scrollToBottom}
              className="size-11 md:size-8 rounded-full bg-foreground/5 backdrop-blur-sm flex items-center justify-center text-muted-foreground/60 hover:text-foreground hover:bg-foreground/10 transition-all cursor-pointer"
              title="回到底部"
              aria-label="回到底部"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
