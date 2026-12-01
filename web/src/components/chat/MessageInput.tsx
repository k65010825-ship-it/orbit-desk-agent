import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
} from 'react';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { successTap } from '../../hooks/useHaptic';
import {
  ArrowUp,
  Eraser,
  FileUp,
  FolderUp,
  X,
  Plus,
  Paperclip,
  Image as ImageIcon,
  TerminalSquare,
  Loader2,
  Upload,
  Clock3,
  CornerUpLeft,
  Square,
  Pencil,
  ChevronUp,
  ChevronDown,
  Check,
  Trash2,
} from 'lucide-react';
import { useFileStore, type UploadProgress } from '../../stores/files';
import { useAuthStore } from '../../stores/auth';
import {
  browserServerIdentity,
  useComposerDraft,
} from '../../hooks/useComposerDraft';
import {
  type FollowUpMode,
  type FollowUpQueueAction,
  type QueuedFollowUp,
} from '../../stores/chat';
import { useDisplayMode } from '../../hooks/useDisplayMode';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import {
  alternateFollowUpMode,
  FOLLOW_UP_MODE_KEY,
  FOLLOW_UP_MODE_CHANGED_EVENT,
  getDefaultFollowUpMode,
} from '../../lib/follow-up-preferences';

interface PendingFile {
  /** Display name: relative path for folder uploads, file name otherwise */
  label: string;
}

interface PendingImage {
  name: string;
  data: string; // base64 data
  mimeType: string;
  preview: string; // object URL for preview
}

/** 单张图片大小上限 5MB */
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;

interface MessageInputProps {
  /**
   * 发送回调。返回 boolean 表示发送是否成功：
   * - true：MessageInput 清空输入框和附件
   * - false：保留输入框内容和附件，用户可重试（弱网/断网场景）
   */
  onSend: (
    content: string,
    attachments?: Array<{ data: string; mimeType: string }>,
    followUpBehavior?: FollowUpMode,
  ) => Promise<boolean> | boolean;
  groupJid?: string;
  draftConversationId?: string;
  disabled?: boolean;
  contextLabel?: string;
  onResetSession?: () => void;
  onToggleTerminal?: () => void;
  /** Stop the active run when the composer has no follow-up to send. */
  onStop?: () => Promise<boolean> | boolean;
  isRunning?: boolean;
  queuedFollowUps?: QueuedFollowUp[];
  onFollowUpAction?: (
    item: QueuedFollowUp,
    action: FollowUpQueueAction,
    content?: string,
  ) => Promise<boolean> | boolean;
}

export function MessageInput({
  onSend,
  groupJid,
  draftConversationId = groupJid,
  disabled = false,
  contextLabel,
  onResetSession,
  onToggleTerminal,
  onStop,
  isRunning = false,
  queuedFollowUps = [],
  onFollowUpAction,
}: MessageInputProps) {
  const accountId = useAuthStore((state) => state.user?.id);
  const {
    text: content,
    setText: setContent,
    snapshot: draftSnapshot,
    clearCommitted,
    beginSubmission,
    discardPending,
    allowRetry,
    pendingSubmission,
    pendingNeedsReview,
    restoredDraft,
    acknowledgeRestored,
    isCurrent,
    storageAvailable,
  } = useComposerDraft(
    accountId && draftConversationId
      ? {
          server: browserServerIdentity(),
          accountId,
          kind: 'direct',
          conversationId: draftConversationId,
        }
      : null,
  );
  const [showActions, setShowActions] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [followUpMode, setFollowUpMode] = useState<FollowUpMode>(() =>
    getDefaultFollowUpMode(),
  );
  const [actingOn, setActingOn] = useState<Set<string>>(() => new Set());
  const [editingFollowUpId, setEditingFollowUpId] = useState<string | null>(
    null,
  );
  const [editingFollowUpContent, setEditingFollowUpContent] = useState('');
  const [savingFollowUpId, setSavingFollowUpId] = useState<string | null>(null);
  const editingFollowUpInitialContentRef = useRef('');
  const editingFollowUpContentRef = useRef('');
  const dragCounterRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  // 窄 selector：这是 1200+ 行常驻组件，无 selector 的整 store 订阅会让它在
  // 流式输出的每一帧（rAF 级 set()）都重渲染一次。actions 引用稳定。
  const uploadFiles = useFileStore((s) => s.uploadFiles);
  const attachmentGeneration = useRef(0);
  const uploadOperation = useRef(0);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const uploadComposerFiles = useCallback(async (jid: string, files: File[], generation: number) => {
    if (generation !== attachmentGeneration.current) return false;
    const operation = ++uploadOperation.current;
    const current = () => attachmentGeneration.current === generation && uploadOperation.current === operation;
    if (!current()) return false;
    setUploadError(null);
    setUploading(true);
    try {
      const ok = await uploadFiles(jid, files, undefined, {
        isCurrent: current,
        onProgress: (progress) => { if (current()) setUploadProgress(progress); },
      });
      if (!ok && current()) setUploadError('上传失败，请检查文件后重试');
      return ok && current();
    } finally {
      if (current()) {
        setUploading(false);
        setUploadProgress(null);
      }
    }
  }, [uploadFiles]);
  const { mode: displayMode } = useDisplayMode();
  const isCompact = displayMode === 'compact';
  const isMobile = useMediaQuery('(max-width: 1023px)');

  // iOS keyboard adaptation
  useKeyboardHeight();

  useEffect(() => {
    const handlePreferenceChange = (event: Event) => {
      const mode = (event as CustomEvent<FollowUpMode>).detail;
      setFollowUpMode(mode === 'steer' ? 'steer' : 'queue');
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === FOLLOW_UP_MODE_KEY) {
        setFollowUpMode(event.newValue === 'steer' ? 'steer' : 'queue');
      }
    };
    window.addEventListener(
      FOLLOW_UP_MODE_CHANGED_EVENT,
      handlePreferenceChange,
    );
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(
        FOLLOW_UP_MODE_CHANGED_EVENT,
        handlePreferenceChange,
      );
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  // Attachments are not persisted and never follow a different account or chat.
  useLayoutEffect(() => {
    attachmentGeneration.current += 1;
    uploadOperation.current += 1;
    setUploading(false);
    setUploadProgress(null);
    setUploadError(null);
    setShowActions(false);
    setIsDragOver(false);
    dragCounterRef.current = 0;
    setPendingImages((previous) => {
      previous.forEach((image) => URL.revokeObjectURL(image.preview));
      return [];
    });
    setPendingFiles([]);
    return () => { attachmentGeneration.current += 1; };
  }, [accountId, groupJid, draftConversationId]);

  // Auto-resize textarea (1-6 lines)
  // useLayoutEffect runs BEFORE paint → height update is invisible to the user (no jitter)
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // Temporarily hide overflow to prevent scrollbar flash during measurement
    const prevOverflow = textarea.style.overflow;
    textarea.style.overflow = 'hidden';
    textarea.style.height = '0px';
    const scrollHeight = textarea.scrollHeight;
    const lineHeight = 24;
    const maxHeight = lineHeight * 6;
    const newHeight = Math.max(lineHeight, Math.min(scrollHeight, maxHeight));
    textarea.style.height = `${newHeight}px`;
    textarea.style.overflow =
      newHeight >= maxHeight ? 'auto' : prevOverflow || '';
  }, [content]);

  // IME composition state — prevent Enter from sending while composing (e.g. Chinese input)
  // On Chrome macOS, compositionEnd fires before the Enter keyDown, so we track
  // the timestamp and ignore Enter within 100ms after composition ends.
  const composingRef = useRef(false);
  const compositionEndTimeRef = useRef(0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing) return;
    if (
      e.key === 'Enter' &&
      e.shiftKey &&
      (e.metaKey || e.ctrlKey) &&
      !isMobile
    ) {
      if (Date.now() - compositionEndTimeRef.current < 100) return;
      e.preventDefault();
      void handleSend(
        isRunning ? alternateFollowUpMode(followUpMode) : undefined,
      );
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !isMobile) {
      if (Date.now() - compositionEndTimeRef.current < 100) return;
      e.preventDefault();
      handleSend();
    }
  };

  const handleSend = async (modeOverride?: FollowUpMode) => {
    const trimmed = content.trim();
    const hasPending = pendingFiles.length > 0;
    const hasImages = pendingImages.length > 0;

    if (!trimmed && !hasPending && !hasImages) return;
    if (disabled || sending) return;

    const sentDraft = draftSnapshot();
    if (!beginSubmission(sentDraft)) {
      setSendError(
        '无法安全提交，尚未发送。请先核对待确认操作或检查设备存储。',
      );
      return;
    }
    setSending(true);
    setSendError(null);

    // 先组装 message 但不立刻清空 pendingFiles/pendingImages，
    // 让 onSend 失败时用户的附件也能保留、可以重试。
    let message = trimmed;
    if (hasPending) {
      const list = pendingFiles.map((f) => `- ${f.label}`).join('\n');
      const prefix = `[我上传了以下文件到工作区，请查看并使用]\n${list}`;
      message = message ? `${prefix}\n\n${message}` : prefix;
    }
    const attachments = hasImages
      ? pendingImages.map((img) => ({ data: img.data, mimeType: img.mimeType }))
      : undefined;

    let ok = false;
    try {
      ok = await onSend(
        message,
        attachments,
        modeOverride ?? (isRunning ? followUpMode : undefined),
      );
    } catch {
      ok = false;
    }

    if (ok) {
      clearCommitted(sentDraft);
      if (!isCurrent(sentDraft)) {
        setSending(false);
        return;
      }
      successTap();
      if (hasPending) setPendingFiles([]);
      if (hasImages) {
        pendingImages.forEach((img) => URL.revokeObjectURL(img.preview));
        setPendingImages([]);
      }
    } else if (isCurrent(sentDraft)) {
      // Failure leaves the exact input and its persisted draft available for retry.
      setSendError('发送失败，输入已保留，请重试');
      setTimeout(() => setSendError(null), 4000);
    }
    setSending(false);
  };

  const handleFollowUpAction = async (
    item: QueuedFollowUp,
    action: FollowUpQueueAction,
    nextContent?: string,
  ): Promise<boolean> => {
    if (!onFollowUpAction || actingOn.has(item.id)) return false;
    setActingOn((current) => new Set(current).add(item.id));
    try {
      return await onFollowUpAction(item, action, nextContent);
    } finally {
      setActingOn((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  };

  const beginEditingFollowUp = (item: QueuedFollowUp) => {
    setEditingFollowUpId(item.id);
    setEditingFollowUpContent(item.content);
    editingFollowUpInitialContentRef.current = item.content;
    editingFollowUpContentRef.current = item.content;
  };

  const saveFollowUpEdit = async (item: QueuedFollowUp) => {
    const nextContent = editingFollowUpContentRef.current.trim();
    if (!nextContent) return;
    setSavingFollowUpId(item.id);
    const saved = await handleFollowUpAction(item, 'edit', nextContent);
    setSavingFollowUpId(null);
    if (saved) {
      setEditingFollowUpId(null);
      setEditingFollowUpContent('');
      editingFollowUpInitialContentRef.current = '';
      editingFollowUpContentRef.current = '';
    }
  };

  // A run can finish while the user is editing the next queued message. The
  // dispatcher is then allowed to claim that item, so it disappears from the
  // queue before Save can be clicked. Never silently discard what the user
  // typed: move an unsaved edit back into the main composer and explain why.
  useEffect(() => {
    if (!editingFollowUpId || savingFollowUpId === editingFollowUpId) return;
    if (queuedFollowUps.some((item) => item.id === editingFollowUpId)) return;

    const recovered = editingFollowUpContentRef.current.trim();
    const initial = editingFollowUpInitialContentRef.current.trim();
    setEditingFollowUpId(null);
    setEditingFollowUpContent('');
    editingFollowUpInitialContentRef.current = '';
    editingFollowUpContentRef.current = '';

    if (!recovered || recovered === initial) return;
    const nextContent = content.trim()
      ? `${content.trimEnd()}\n\n${recovered}`
      : recovered;
    setContent(nextContent);
    setSendError('这条消息已开始处理，未保存的修改已移到输入框');
    const timer = window.setTimeout(() => setSendError(null), 5000);
    return () => window.clearTimeout(timer);
  }, [
    content,
    setContent,
    editingFollowUpId,
    queuedFollowUps,
    savingFollowUpId,
  ]);

  const handleStop = async () => {
    if (!onStop || stopping || disabled) return;
    setStopping(true);
    try {
      const stopped = await onStop();
      if (!stopped) setStopping(false);
    } catch {
      setStopping(false);
    }
  };

  useEffect(() => {
    if (!isRunning) setStopping(false);
  }, [isRunning]);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!groupJid) return;
    const fileList = e.target.files;
    if (fileList && fileList.length > 0) {
      const files = Array.from(fileList);
      const generation = attachmentGeneration.current;
      e.target.value = '';
      setShowActions(false);

      // Separate image files from regular files
      const imageFiles: File[] = [];
      const regularFiles: File[] = [];
      files.forEach((file) => {
        if (file.type.startsWith('image/')) {
          imageFiles.push(file);
        } else {
          regularFiles.push(file);
        }
      });

      // Process image files
      if (imageFiles.length > 0) {
        const newImages: PendingImage[] = [];
        for (const file of imageFiles) {
          try {
            const base64 = await readFileAsBase64(file);
            newImages.push({
              name: file.name,
              data: base64,
              mimeType: file.type,
              preview: URL.createObjectURL(file),
            });
          } catch {
            // Skip failed images
          }
        }
        if (generation !== attachmentGeneration.current) {
          newImages.forEach((image) => URL.revokeObjectURL(image.preview));
          return;
        }
        setPendingImages((prev) => [...prev, ...newImages]);
      }

      // Upload regular files to workspace
      if (regularFiles.length > 0) {
        const ok = await uploadComposerFiles(groupJid, regularFiles, generation);
        if (ok) {
          const newPending = regularFiles.map((f) => ({
            label: f.webkitRelativePath || f.name,
          }));
          setPendingFiles((prev) => [...prev, ...newPending]);
        }
      }

    }
  };

  const handleImageSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (fileList && fileList.length > 0) {
      const files = Array.from(fileList);
      const generation = attachmentGeneration.current;
      e.target.value = '';
      setShowActions(false);

      const newImages: PendingImage[] = [];
      for (const file of files) {
        if (file.type.startsWith('image/')) {
          try {
            const base64 = await readFileAsBase64(file);
            newImages.push({
              name: file.name,
              data: base64,
              mimeType: file.type,
              preview: URL.createObjectURL(file),
            });
          } catch {
            // Skip failed images
          }
        }
      }
      if (generation === attachmentGeneration.current) {
        setPendingImages((prev) => [...prev, ...newImages]);
      } else {
        newImages.forEach((image) => URL.revokeObjectURL(image.preview));
      }
    }
  };

  const readFileAsBase64 = (file: File): Promise<string> => {
    if (file.size > MAX_IMAGE_SIZE_BYTES) {
      return Promise.reject(
        new Error(
          `图片 ${file.name} 超过 5MB 限制 (${(file.size / 1024 / 1024).toFixed(1)}MB)`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        // Remove data URL prefix (e.g., "data:image/png;base64,")
        const base64 = result.split(',')[1];
        resolve(base64);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const imageItems: DataTransferItem[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        imageItems.push(items[i]);
      }
    }

    if (imageItems.length > 0) {
      const generation = attachmentGeneration.current;
      e.preventDefault();
      const newImages: PendingImage[] = [];

      for (const item of imageItems) {
        const file = item.getAsFile();
        if (file) {
          try {
            const base64 = await readFileAsBase64(file);
            newImages.push({
              name: file.name || `pasted-${Date.now()}.png`,
              data: base64,
              mimeType: file.type,
              preview: URL.createObjectURL(file),
            });
          } catch {
            // Skip failed images
          }
        }
      }

      if (generation === attachmentGeneration.current) {
        setPendingImages((prev) => [...prev, ...newImages]);
      } else {
        newImages.forEach((image) => URL.revokeObjectURL(image.preview));
      }
    }
  };

  // --- Drag and drop helpers ---

  /** Recursively traverse a dropped directory entry and collect all files */
  const readEntriesRecursively = (
    entry: FileSystemDirectoryEntry,
  ): Promise<File[]> => {
    return new Promise((resolve, reject) => {
      const reader = entry.createReader();
      const allFiles: File[] = [];

      const readBatch = () => {
        reader.readEntries(
          async (entries) => {
            if (entries.length === 0) {
              resolve(allFiles);
              return;
            }
            for (const e of entries) {
              if (e.isFile) {
                const file = await new Promise<File>((res, rej) =>
                  (e as FileSystemFileEntry).file(res, (err) => rej(err)),
                );
                // Attach relative path for display
                Object.defineProperty(file, 'webkitRelativePath', {
                  value: e.fullPath.slice(1), // remove leading "/"
                  writable: false,
                });
                allFiles.push(file);
              } else if (e.isDirectory) {
                const subFiles = await readEntriesRecursively(
                  e as FileSystemDirectoryEntry,
                );
                allFiles.push(...subFiles);
              }
            }
            // readEntries may return partial results; keep reading until empty
            readBatch();
          },
          (err) => reject(err),
        );
      };
      readBatch();
    });
  };

  // --- Drag and drop handlers ---
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      // Only handle file drops; let text/URL drops through to the textarea
      if (!e.dataTransfer.types.includes('Files')) return;

      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragOver(false);

      // Guard: respect disabled/sending/uploading state
      if (!groupJid || disabled || sending || uploading) return;

      // Capture groupJid at drop time to prevent stale-chat attachment
      const targetGroupJid = groupJid;
      const generation = attachmentGeneration.current;

      // Collect files, expanding directories via webkitGetAsEntry.
      // 同步提取所有 item 的 entry/file，避免 drop 事件结束后 DataTransferItemList
      // 被浏览器清理（Firefox/Safari）导致后续 item 返回 null 而静默丢失。
      const items = Array.from(e.dataTransfer.items);
      const collected: Array<{
        entry: FileSystemEntry | null;
        file: File | null;
      }> = [];
      for (const item of items) {
        collected.push({
          entry: item.webkitGetAsEntry?.() ?? null,
          file: item.getAsFile(),
        });
      }

      const allFiles: File[] = [];
      let hasDirectory = false;

      for (const { entry, file } of collected) {
        if (entry?.isDirectory) {
          hasDirectory = true;
          try {
            const dirFiles = await readEntriesRecursively(
              entry as FileSystemDirectoryEntry,
            );
            allFiles.push(...dirFiles);
          } catch (err) {
            if (generation === attachmentGeneration.current) {
              setUploadError('读取文件夹失败，请重试');
            }
            console.warn('读取文件夹失败:', err);
            return;
          }
        } else if (file) {
          allFiles.push(file);
        }
      }

      if (generation !== attachmentGeneration.current || allFiles.length === 0) return;

      // If a directory was dropped, upload ALL files to workspace (including images)
      // to match the button-based folder upload behavior.
      if (hasDirectory) {
        const ok = await uploadComposerFiles(targetGroupJid, allFiles, generation);
        if (ok && generation === attachmentGeneration.current) {
          const newPending = allFiles.map((f) => ({
            label:
              (f as unknown as { webkitRelativePath?: string })
                .webkitRelativePath || f.name,
          }));
          setPendingFiles((prev) => [...prev, ...newPending]);
        }
        return;
      }

      // For individual files: split images (inline) from regular files (workspace)
      const imageFiles: File[] = [];
      const regularFiles: File[] = [];
      allFiles.forEach((file) => {
        if (file.type.startsWith('image/')) {
          imageFiles.push(file);
        } else {
          regularFiles.push(file);
        }
      });

      // Process images inline (same as handleImageSelect)
      if (imageFiles.length > 0) {
        const newImages: PendingImage[] = [];
        for (const file of imageFiles) {
          try {
            const base64 = await readFileAsBase64(file);
            newImages.push({
              name: file.name,
              data: base64,
              mimeType: file.type,
              preview: URL.createObjectURL(file),
            });
          } catch (err) {
            console.warn('跳过图片:', err instanceof Error ? err.message : err);
          }
        }
        // Retain images only for the editor that started the read.
        if (generation === attachmentGeneration.current) {
          setPendingImages((prev) => [...prev, ...newImages]);
        } else {
          // Conversation switched — revoke preview URLs to avoid memory leak
          newImages.forEach((img) => URL.revokeObjectURL(img.preview));
        }
      }

      // Upload non-image files to workspace (same as handleFileSelect)
      if (generation !== attachmentGeneration.current) return;
      if (regularFiles.length > 0) {
        const ok = await uploadComposerFiles(targetGroupJid, regularFiles, generation);
        if (ok && generation === attachmentGeneration.current) {
          const newPending = regularFiles.map((f) => ({ label: f.name }));
          setPendingFiles((prev) => [...prev, ...newPending]);
        }
      }
    },
    [groupJid, disabled, sending, uploading, uploadComposerFiles],
  );

  const handleFolderSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!groupJid) return;
    const fileList = e.target.files;
    if (fileList && fileList.length > 0) {
      const files = Array.from(fileList);
      const generation = attachmentGeneration.current;
      e.target.value = '';
      setShowActions(false);
      const ok = await uploadComposerFiles(groupJid, files, generation);
      if (ok) {
        const newPending = files.map((f) => ({
          label: f.webkitRelativePath || f.name,
        }));
        setPendingFiles((prev) => [...prev, ...newPending]);
      }
    }
  };

  const removePendingFile = (index: number) => {
    setPendingFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const removePendingImage = (index: number) => {
    setPendingImages((prev) => {
      const img = prev[index];
      if (img) URL.revokeObjectURL(img.preview);
      return prev.filter((_, i) => i !== index);
    });
  };

  const clearPendingFiles = () => {
    setPendingFiles([]);
  };

  const clearPendingImages = () => {
    pendingImages.forEach((img) => URL.revokeObjectURL(img.preview));
    setPendingImages([]);
  };

  const hasContent = content.trim().length > 0;
  const hasPayload =
    hasContent || pendingFiles.length > 0 || pendingImages.length > 0;
  const canSend = hasPayload && !sending;
  const showStop = isRunning && !hasPayload && !sending && !!onStop;

  const progressPercent =
    uploadProgress && uploadProgress.totalBytes > 0
      ? Math.round(
          (uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100,
        )
      : 0;

  return (
    <div
      className="pt-1 pb-3 bg-surface dark:bg-background max-lg:bg-background/60 max-lg:backdrop-blur-xl max-lg:saturate-[1.8] max-lg:border-t max-lg:border-border/40 relative"
      data-message-input
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag overlay */}
      {isDragOver && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-primary/5 dark:bg-primary/10 backdrop-blur-[2px] border-2 border-dashed border-primary rounded-xl pointer-events-none">
          <div className="flex flex-col items-center gap-2 text-primary">
            <Upload className="w-8 h-8" />
            <span className="text-sm font-medium">松开上传文件</span>
          </div>
        </div>
      )}
      {/* lg:pl-[60px] = avatar w-8 (32px) + gap-3 (12px) + visual balance (16px), aligns input left edge with message card content */}
      <div
        className={
          isCompact ? 'mx-auto px-4' : 'max-w-4xl mx-auto px-4 lg:pl-[60px]'
        }
      >
        {/* Upload progress bar */}
        {uploading && uploadProgress && (
          <div
            className={`mb-2 px-4 py-2.5 ${isCompact ? 'bg-surface border border-border' : 'bg-surface rounded-xl border border-border shadow-sm'}`}
          >
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs text-foreground/70 truncate max-w-[65%]">
                {uploadProgress.currentFile || '完成'}
              </span>
              <span className="text-xs text-muted-foreground">
                {uploadProgress.completed}/{uploadProgress.total} ·{' '}
                {progressPercent}%
              </span>
            </div>
            <div className="w-full h-1.5 bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-primary rounded-full transition-all duration-300 ease-out"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>
        )}

        {queuedFollowUps.length > 0 && (
          <div className="mb-2 overflow-hidden rounded-xl border border-border bg-muted/30">
            <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2 text-xs text-muted-foreground">
              <Clock3 className="h-3.5 w-3.5" />
              <span>
                {queuedFollowUps.some((item) => item.delivery_mode === 'steer')
                  ? '正在停止当前回复，随后发送引导消息'
                  : `${queuedFollowUps.length} 条消息已排队`}
              </span>
            </div>
            <div className="max-h-56 divide-y divide-border/70 overflow-y-auto">
              {queuedFollowUps.map((item, index) => {
                const busy = actingOn.has(item.id);
                const steering = item.delivery_mode === 'steer';
                const locked = steering || item.delivery_status === 'promoting';
                const editing = editingFollowUpId === item.id;
                return (
                  <div
                    key={item.id}
                    className="flex min-w-0 items-start gap-2 px-3 py-2"
                  >
                    <span className="mt-1.5 shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    {editing ? (
                      <div className="min-w-0 flex-1 space-y-2">
                        <textarea
                          value={editingFollowUpContent}
                          onChange={(event) => {
                            editingFollowUpContentRef.current =
                              event.target.value;
                            setEditingFollowUpContent(event.target.value);
                          }}
                          rows={2}
                          autoFocus
                          className="w-full resize-none rounded-lg border border-border bg-surface px-2.5 py-2 text-xs leading-5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          aria-label="编辑排队消息"
                        />
                        <div className="flex justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingFollowUpId(null);
                              setEditingFollowUpContent('');
                              editingFollowUpInitialContentRef.current = '';
                              editingFollowUpContentRef.current = '';
                            }}
                            className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <X className="h-3.5 w-3.5" />
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={busy || !editingFollowUpContent.trim()}
                            onClick={() => void saveFollowUpEdit(item)}
                            className="inline-flex min-h-8 items-center gap-1 rounded-md bg-primary px-2 text-[11px] font-medium text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {busy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Check className="h-3.5 w-3.5" />
                            )}
                            保存
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="min-w-0 flex-1">
                        <span
                          className="block whitespace-pre-wrap break-words pt-1 text-xs leading-5 text-foreground/80"
                          title={item.content}
                        >
                          {item.content}
                        </span>
                        <div className="mt-1 flex flex-wrap items-center justify-end gap-0.5">
                          <button
                            type="button"
                            disabled={busy || locked || index === 0}
                            onClick={() =>
                              void handleFollowUpAction(item, 'move_up')
                            }
                            className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                            aria-label={`上移：${item.content}`}
                            title="上移"
                          >
                            <ChevronUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={
                              busy ||
                              locked ||
                              index === queuedFollowUps.length - 1
                            }
                            onClick={() =>
                              void handleFollowUpAction(item, 'move_down')
                            }
                            className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                            aria-label={`下移：${item.content}`}
                            title="下移"
                          >
                            <ChevronDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy || locked}
                            onClick={() => beginEditingFollowUp(item)}
                            className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                            aria-label={`编辑：${item.content}`}
                            title="编辑"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy || locked}
                            onClick={() =>
                              void handleFollowUpAction(item, 'steer')
                            }
                            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-primary transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-50"
                            aria-label={`立即发送：${item.content}`}
                          >
                            {busy || locked ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CornerUpLeft className="h-3.5 w-3.5" />
                            )}
                            {locked ? '发送中' : '发送'}
                          </button>
                          <button
                            type="button"
                            disabled={busy || locked}
                            onClick={() =>
                              void handleFollowUpAction(item, 'cancel')
                            }
                            className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                            aria-label={`删除排队消息：${item.content}`}
                            title="删除"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Shared elevated composer surface */}
        <div
          data-input-surface
          className={
            isCompact
              ? 'bg-surface border border-border rounded-lg'
              : 'bg-surface rounded-2xl border border-border shadow-sm'
          }
        >
          {/* Send error banner */}
          {sendError && (
            <div
              className={`px-4 py-2 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 text-xs font-medium border-b border-red-100 dark:border-red-800 flex items-center gap-2 ${isCompact ? 'rounded-t-lg' : 'rounded-t-2xl'}`}
            >
              <span>{sendError}</span>
            </div>
          )}

          {uploadError && (
            <div role="alert" className="px-4 py-2 text-xs text-red-600 dark:text-red-400">
              {uploadError}
            </div>
          )}

          {/* Pending images preview */}
          {pendingImages.length > 0 && (
            <div className="px-3 pt-2.5 pb-1 border-b border-border">
              <div className="flex items-center gap-1 mb-1.5">
                <ImageIcon className="w-3 h-3 text-muted-foreground" />
                <span className="text-[11px] text-muted-foreground">
                  已添加 {pendingImages.length} 张图片
                </span>
                <button
                  onClick={clearPendingImages}
                  className="ml-auto min-h-11 min-w-11 text-[11px] text-muted-foreground hover:text-foreground/70 cursor-pointer"
                >
                  清空
                </button>
              </div>
              <div className="flex flex-wrap gap-2 pb-1.5">
                {pendingImages.map((img, i) => (
                  <div key={i} className="relative group">
                    <img
                      src={img.preview}
                      alt={img.name}
                      className="w-16 h-16 object-cover rounded-lg border border-border"
                    />
                    <button
                      onClick={() => removePendingImage(i)}
                      type="button"
                      className="absolute -top-3 -right-3 flex size-11 items-center justify-center rounded-full cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                      aria-label={`移除图片：${img.name}`}
                    >
                      <span
                        className="flex size-5 items-center justify-center rounded-full bg-foreground/70 text-background"
                        aria-hidden="true"
                      >
                        <X className="size-3" />
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Pending files chips */}
          {pendingFiles.length > 0 && (
            <div className="px-3 pt-2.5 pb-1 border-b border-border">
              <div className="flex items-center gap-1 mb-1">
                <Paperclip className="w-3 h-3 text-muted-foreground" />
                <span className="text-[11px] text-muted-foreground">
                  已上传 {pendingFiles.length} 个文件，发送时将告知 AI
                </span>
                <button
                  onClick={clearPendingFiles}
                  className="ml-auto min-h-11 min-w-11 text-[11px] text-muted-foreground hover:text-foreground/70 cursor-pointer"
                >
                  清空
                </button>
              </div>
              <div className="flex flex-wrap gap-1 pb-1">
                {pendingFiles.map((file, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center gap-1 max-w-[200px] px-2 py-0.5 bg-brand-50 text-primary text-[11px] rounded-md"
                  >
                    <span className="truncate">{file.label}</span>
                    <button
                      onClick={() => removePendingFile(i)}
                      className="flex-shrink-0 hover:text-primary cursor-pointer p-1 min-w-11 min-h-11 flex items-center justify-center"
                      aria-label="移除文件"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Action row — shown when attach is toggled */}
          {showActions && groupJid && (
            <div className="flex flex-wrap items-center gap-2 px-3 pt-2.5 pb-1.5 border-b border-border">
              <button
                onClick={() => imageInputRef.current?.click()}
                className="flex min-h-11 items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/40 hover:bg-purple-100 dark:hover:bg-purple-900/40 rounded-lg transition-colors cursor-pointer"
              >
                <ImageIcon className="w-3.5 h-3.5" />
                添加图片
              </button>
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                className="flex min-h-11 items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-primary bg-brand-50 hover:bg-brand-100 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
              >
                <FileUp className="w-3.5 h-3.5" />
                上传文件
              </button>
              <button
                onClick={() => folderInputRef.current?.click()}
                disabled={uploading}
                className="hidden lg:flex min-h-11 items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-foreground/70 bg-muted hover:bg-muted/80 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
              >
                <FolderUp className="w-3.5 h-3.5" />
                上传文件夹
              </button>
            </div>
          )}

          {/* Textarea */}
          {restoredDraft && !pendingSubmission && (
            <div
              role="status"
              className="px-4 pt-2 text-xs text-muted-foreground"
            >
              已恢复本地草稿，请核对是否已发送。{' '}
              <button
                type="button"
                className="min-h-11 underline"
                onClick={acknowledgeRestored}
              >
                已核对
              </button>
            </div>
          )}
          {pendingSubmission && (
            <div
              role="status"
              className="px-4 pt-2 text-xs text-muted-foreground"
            >
              此前提交可能已发送，请先核对；不会自动重发。{' '}
              {pendingNeedsReview && (
                <button
                  type="button"
                  className="min-h-11 underline"
                  onClick={allowRetry}
                >
                  核对后继续重试
                </button>
              )}{' '}
              <button
                type="button"
                className="min-h-11 underline"
                onClick={discardPending}
              >
                清除待核对草稿
              </button>
            </div>
          )}
          {!storageAvailable && (
            <p
              role="status"
              className="px-4 pt-2 text-xs text-muted-foreground"
            >
              草稿无法可靠保存，已发送的旧草稿可能重新出现；请核对后再发送。
            </p>
          )}
          <div className="px-4 pt-3 pb-1">
            <textarea
              ref={textareaRef}
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
              }}
              onKeyDown={handleKeyDown}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                compositionEndTimeRef.current = Date.now();
              }}
              onPaste={handlePaste}
              placeholder="输入消息..."
              disabled={disabled}
              className="w-full text-base leading-6 resize-none focus:outline-none placeholder:text-muted-foreground disabled:opacity-50 disabled:cursor-not-allowed bg-transparent"
              rows={1}
              style={{ minHeight: '28px', maxHeight: '144px' }}
            />
          </div>

          {/* Bottom action bar */}
          <div className="flex items-center px-2 pb-2.5">
            {/* Left: action icons */}
            <div className="flex items-center gap-0.5">
              {groupJid && (
                <button
                  type="button"
                  onClick={() => setShowActions(!showActions)}
                  disabled={uploading}
                  className={`size-11 rounded-lg flex items-center justify-center transition-all cursor-pointer ${
                    showActions
                      ? 'bg-brand-50 text-primary'
                      : 'hover:bg-muted text-muted-foreground hover:text-foreground/70'
                  } ${uploading ? 'opacity-40 pointer-events-none' : ''}`}
                  title="添加文件"
                  aria-label="添加文件"
                  aria-expanded={showActions}
                >
                  <Plus className="w-5 h-5" />
                </button>
              )}
              {showActions && onResetSession && (
                <button
                  type="button"
                  onClick={onResetSession}
                  className="size-11 rounded-lg flex items-center justify-center hover:bg-amber-50 dark:hover:bg-amber-950/40 text-muted-foreground hover:text-amber-600 dark:hover:text-amber-400 transition-all cursor-pointer"
                  title="清除上下文"
                  aria-label="清除当前会话上下文"
                >
                  <Eraser className="w-4.5 h-4.5" />
                </button>
              )}
              {showActions && onToggleTerminal && (
                <button
                  type="button"
                  onClick={onToggleTerminal}
                  className="size-11 rounded-lg flex items-center justify-center hover:bg-brand-50 text-muted-foreground hover:text-primary transition-all cursor-pointer"
                  title="终端"
                  aria-label="终端"
                >
                  <TerminalSquare className="w-4.5 h-4.5" />
                </button>
              )}
            </div>

            {contextLabel && (
              <span
                className="ml-1 inline-flex min-w-0 max-w-[min(42vw,180px)] items-center rounded-md bg-brand-50 px-2 py-1 text-[10px] font-medium text-primary dark:bg-brand-700/15 dark:text-brand-300"
                title={`发送到：${contextLabel}`}
              >
                <span className="truncate">{contextLabel}</span>
              </span>
            )}

            {/* Spacer */}
            <div className="flex-1" />

            {/* Right: one contextual primary action, matching Codex. */}
            <button
              type="button"
              onClick={() => (showStop ? void handleStop() : void handleSend())}
              disabled={
                showStop
                  ? disabled || stopping
                  : !canSend || disabled || sending
              }
              title={showStop ? '停止当前运行' : '发送消息'}
              aria-label={showStop ? '停止当前运行' : '发送消息'}
              className={`size-11 rounded-full flex items-center justify-center transition-all cursor-pointer active:scale-95 ${
                showStop && !disabled && !stopping
                  ? 'bg-foreground text-background hover:bg-foreground/90'
                  : canSend && !disabled && !sending
                    ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                    : 'bg-muted text-muted-foreground'
              } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`}
            >
              {sending || stopping ? (
                <Loader2 className="w-4.5 h-4.5 animate-spin" />
              ) : showStop ? (
                <Square className="w-4 h-4 fill-current" />
              ) : (
                <ArrowUp className="w-4.5 h-4.5" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Hidden file inputs */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleImageSelect}
        className="hidden"
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileSelect}
        className="hidden"
        disabled={uploading}
      />
      <input
        ref={folderInputRef}
        type="file"
        // @ts-expect-error webkitdirectory is non-standard but widely supported
        webkitdirectory=""
        onChange={handleFolderSelect}
        className="hidden"
        disabled={uploading}
      />
    </div>
  );
}
