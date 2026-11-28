import { serviceOrigin } from "../platform/urls";
import { isDesktopBuild } from "../platform/build";
import { NativeSaveButton } from "./desktop/NativeAssets";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUp,
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  Forward,
  Clock3,
  Download,
  FileText,
  MessageCircle,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Reply,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { api, ApiError, errorMessage, type ChatTransport } from "../api";
import { useAuth } from "../auth";
import { mergeChatPages, formatBytes } from "../collaboration";
import {
  chatDayKey,
  chatDayLabel,
  chatTime,
  insertChatEmoji,
} from "../chatPresentation";
import { formatDate, initials } from "../utils";
import type {
  ChatAttachment,
  ChatMessage,
  ChatPage,
  Participant,
} from "../types";
import { useHiddenChatMessages } from "../hiddenChatMessages";
import { useNavigate } from "react-router";
import { deleteChatMessages } from "../chatDeletion";
import { ForwardMessagesDialog } from "./ForwardMessagesDialog";
import { AttachmentUploader } from "./AttachmentUploader";
import { EmojiPicker } from "./EmojiPicker";
import { ChatMessageActions } from "./ChatMessageActions";
import { Button, ErrorNotice, Modal } from "./ui";
import { MessagingSkeleton } from "./MessagingSkeleton";
import { CallHistoryMessage } from "./CallHistoryMessage";
import "./chat-design.css";
import "./message-thread.css";

function isAccessDenied(error: unknown) {
  return error instanceof ApiError && [403, 404].includes(error.status);
}

/**
 * Показывает историю чата и управляет отправкой, ответами, вложениями и правами на изменение сообщений.
 * @args conferenceId — идентификатор встречи; membership — роль текущего участника;
 * readOnly — запрет изменений; readOnlyReason — пояснение режима чтения.
 * @return Панель сообщений с редактором и диалогами изменения и удаления.
 */
export function ChatPanel({
  conferenceId,
  membership,
  readOnly,
  readOnlyReason,
  focusMessageId,
  onLatest,
}: {
  conferenceId: string;
  membership: Participant;
  readOnly: boolean;
  readOnlyReason?: string;
  focusMessageId?: string;
  onLatest?: () => void;
}) {
  return (
    <MessageThread
      scopeId={conferenceId}
      transport={api}
      mayModerate={["owner", "co_host"].includes(membership.role)}
      readOnly={readOnly}
      readOnlyReason={readOnlyReason}
      composerPlaceholder="Сообщение участникам…"
      focusMessageId={focusMessageId}
      onLatest={onLatest}
    />
  );
}

export function MessageThread({
  scopeId,
  transport,
  mayModerate = false,
  readOnly = false,
  readOnlyReason,
  personal = false,
  composerPlaceholder = "Напишите сообщение…",
  requireAuthenticatedDownloads = false,
  onAccessDenied,
  focusMessageId,
  onLatest,
  visible = true,
  focusRequest = 0,
}: {
  scopeId: string;
  transport: ChatTransport;
  mayModerate?: boolean;
  readOnly?: boolean;
  readOnlyReason?: string;
  personal?: boolean;
  composerPlaceholder?: string;
  requireAuthenticatedDownloads?: boolean;
  onAccessDenied?: () => void;
  focusMessageId?: string;
  onLatest?: () => void;
  /** A hidden side tab keeps its draft without measuring or marking reads. */
  visible?: boolean;
  /** Repeated selection can revisit the same message without discarding the draft. */
  focusRequest?: number;
}) {
  const historyKey = personal ? "personal-chat" : "chat";
  const readKey = personal ? "personal-chat-read" : "chat-read";
  const { user } = useAuth();
  const navigate = useNavigate();
  const { hidden, hide } = useHiddenChatMessages(
    user?.id,
    personal ? "conversation" : "conference",
    scopeId,
  );
  const mayBookmark = !personal && !!user && !user.guestConferenceId;
  const focused = focusMessageId || undefined;
  const client = useQueryClient();
  const [open, setOpen] = useState(true);
  const [text, setText] = useState("");
  const [reply, setReply] = useState<ChatMessage | null>(null);
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  const [deleting, setDeleting] = useState<ChatMessage | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [forwarding, setForwarding] = useState<ChatMessage[] | null>(null);
  const [confirmSelection, setConfirmSelection] = useState(false);
  const [hideError, setHideError] = useState("");
  const [selectionNotice, setSelectionNotice] = useState("");
  const batch = useRef<AbortController | null>(null);
  const selectionHeader = useRef<HTMLButtonElement>(null);
  const [editText, setEditText] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [composerGeneration, setComposerGeneration] = useState(0);
  const [uploadDetailsTarget, setUploadDetailsTarget] =
    useState<HTMLDivElement | null>(null);
  const [validation, setValidation] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [download, setDownload] = useState<{
    id: string;
    url: string;
    expiresAt: string;
  } | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const selection = useRef({ start: 0, end: 0 });
  const pendingCaret = useRef<number | null>(null);
  const sendActive = useRef(false);
  const mounted = useRef(true);
  const downloadController = useRef<AbortController | null>(null);
  type PendingMessage = {
    clientRequestId: string;
    text: string;
    attachments: ChatAttachment[];
    replyTo?: string;
    replyName?: string;
    createdAt: string;
    state: "sending" | "failed";
  };
  // Keep unsent messages across chat navigation, scoped to this account/server.
  // QueryClient.clear() on logout/server switch removes this session-only queue.
  const outboxKey = [
    "chat-outbox",
    serviceOrigin(),
    user?.id,
    historyKey,
    scopeId,
  ];
  const { data: pending } = useQuery<PendingMessage[]>({
    queryKey: outboxKey,
    queryFn: () => [],
    initialData: [],
    enabled: false,
    gcTime: Infinity,
  });
  const setPending = (
    update: (current: PendingMessage[]) => PendingMessage[],
  ) =>
    client.setQueryData<PendingMessage[]>(outboxKey, (current) =>
      current ? update(current) : undefined,
    );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      downloadController.current?.abort();
    };
  }, []);
  const viewport = useRef<HTMLDivElement>(null);
  const lastMarker = useRef<HTMLSpanElement>(null);
  const markerVisible = useRef(false);
  const initialScroll = useRef(false);
  const previousLatest = useRef<string | undefined>(undefined);
  const olderAnchor = useRef<{ height: number; top: number } | null>(null);
  const readingAnchor = useRef<{ id: string; offset: number } | null>(null);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const newestVisible = useRef(false);
  const [readCandidate, setReadCandidate] = useState<string | null>(null);
  const lastRead = useRef<string | null>(null);

  // Ссылка на приватный файл перестаёт отображаться немного раньше её серверного срока действия.
  useEffect(() => {
    if (!download) return;
    const timer = setTimeout(
      () => setDownload(null),
      Math.max(0, Date.parse(download.expiresAt) - Date.now() - 5000),
    );
    return () => {
      clearTimeout(timer);
      if (download.url.startsWith("blob:")) URL.revokeObjectURL(download.url);
    };
  }, [download]);

  const query = useInfiniteQuery({
    queryKey: focused
      ? [historyKey, scopeId, user?.id, "context", focused]
      : [historyKey, scopeId, user?.id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      focused && !pageParam
        ? transport.messageContext(scopeId, focused, signal)
        : transport.messages(scopeId, pageParam, signal),
    getNextPageParam: (last) => last.nextCursor || undefined,
    refetchInterval: 15000,
    retry: (failures, error) => !isAccessDenied(error) && failures < 3,
  });
  // Keep loaded history visible when a background refresh loses the network.
  const backgroundConnectionError =
    !!query.data &&
    !!query.error &&
    (!(query.error instanceof ApiError) ||
      query.error.status === 0 ||
      query.error.status >= 500);
  const read = useQuery({
    queryKey: [readKey, scopeId, user?.id],
    queryFn: ({ signal }) => transport.chatRead(scopeId, signal),
    refetchInterval: 15000,
    retry: (failures, error) => !isAccessDenied(error) && failures < 3,
  });
  const accessDenied =
    !!onAccessDenied &&
    ((isAccessDenied(query.error) &&
      !(
        focused &&
        query.error instanceof ApiError &&
        query.error.status === 404
      )) ||
      isAccessDenied(read.error));
  useEffect(() => {
    if (accessDenied) onAccessDenied?.();
  }, [accessDenied, onAccessDenied]);
  const historyUnavailable =
    isAccessDenied(query.error) || isAccessDenied(read.error);
  const history = historyUnavailable
    ? []
    : mergeChatPages(query.data?.pages || []);
  const messages = history.filter((message) => !hidden.has(message.id));
  useEffect(() => {
    if (!historyUnavailable) return;
    downloadController.current?.abort();
    setDownload(null);
    setReply(null);
    setEditing(null);
    setDeleting(null);
    setEditText("");
  }, [historyUnavailable]);
  const canForward = !!user && !user.guestConferenceId && !historyUnavailable;
  const canDelete = (message: ChatMessage) =>
    !readOnly &&
    !historyUnavailable &&
    !message.call &&
    !message.deletedAt &&
    (message.senderId === user?.id || mayModerate);
  const selectable = messages.filter(
    (message) =>
      !message.deletedAt && !message.call && (canForward || canDelete(message)),
  );
  const selectedItems = selectable.filter((message) =>
    selectedIds?.has(message.id),
  );
  const canDeleteSelection =
    selectedItems.length > 0 && selectedItems.every(canDelete);
  const selecting = selectedIds !== null;

  useEffect(() => {
    setSelectedIds(null);
    setForwarding(null);
    setConfirmSelection(false);
    setSelectionNotice("");
    return () => {
      batch.current?.abort();
      batch.current = null;
    };
  }, [scopeId, user?.id, readOnly, historyUnavailable, mayModerate]);
  useEffect(() => {
    if (selecting) selectionHeader.current?.focus();
  }, [selecting]);
  function toggleSelected(id: string) {
    if (batch.current) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const confirmedRequests = new Set(
    history
      .filter((message) => message.senderId === user?.id)
      .map((message) => message.clientRequestId),
  );
  const unconfirmed = pending.filter(
    (message) => !confirmedRequests.has(message.clientRequestId),
  );
  const latest = history.at(-1)?.id;

  /** Обновляет историю и счётчик непрочитанных сообщений после изменения на сервере. */
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: [historyKey, scopeId] });
    void client.invalidateQueries({ queryKey: [readKey, scopeId] });
    if (personal) {
      void client.resetQueries({
        queryKey: ["personal-chat-search", scopeId, user?.id],
      });
      void client.invalidateQueries({ queryKey: ["personal-list", user?.id] });
      void client.invalidateQueries({
        queryKey: ["personal-summary", user?.id],
      });
    }
  };
  const send = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: (body: {
      text: string;
      replyTo?: string;
      attachmentIds: string[];
      clientRequestId: string;
    }) => transport.sendMessage(scopeId, body),
    onSuccess: ({ item }, body) => {
      // A result may finish after navigation; never recreate a cleared account queue.
      if (!client.getQueryState(outboxKey)) return;
      client.setQueryData<InfiniteData<ChatPage>>(
        [historyKey, scopeId, user?.id],
        (current) =>
          current
            ? {
                ...current,
                pages: current.pages.map((page, index) =>
                  index ? page : { ...page, items: [...page.items, item] },
                ),
              }
            : current,
      );
      setPending((current) =>
        current.filter(
          (message) => message.clientRequestId !== body.clientRequestId,
        ),
      );
      invalidate();
      if (mounted.current) {
        newestVisible.current = true;
        if (focused) onLatest?.();
      }
    },
    onError: (_error, body) => {
      if (client.getQueryState(outboxKey))
        setPending((current) =>
          current.map((message) =>
            message.clientRequestId === body.clientRequestId
              ? { ...message, state: "failed" }
              : message,
          ),
        );
    },
    onSettled: () => {
      sendActive.current = false;
    },
  });
  const edit = useMutation({
    mutationFn: () =>
      transport.editMessage(scopeId, editing!.id, editText.trim()),
    onSuccess: () => {
      setEditing(null);
      invalidate();
    },
    onError: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => transport.deleteMessage(scopeId, deleting!.id),
    onSuccess: () => {
      setDeleting(null);
      invalidate();
    },
    onError: invalidate,
  });
  const removeSelected = useMutation({
    retry: false,
    mutationFn: async () => {
      if (batch.current || !canDeleteSelection) return;
      const controller = new AbortController();
      batch.current = controller;
      try {
        const result = await deleteChatMessages(
          selectedItems.map((message) => message.id),
          (id, signal) => transport.deleteMessage(scopeId, id, signal),
          controller.signal,
          (id, { item }) => {
            if (controller.signal.aborted) return;
            client.setQueriesData<InfiniteData<ChatPage>>(
              { queryKey: [historyKey, scopeId, user?.id] },
              (current) =>
                current && {
                  ...current,
                  pages: current.pages.map((page) => ({
                    ...page,
                    items: page.items.map((message) =>
                      message.id === id ? item : message,
                    ),
                  })),
                },
            );
            setReply((current) => (current?.id === id ? null : current));
          },
        );
        if (controller.signal.aborted) return;
        invalidate();
        setDownload(null);
        setConfirmSelection(false);
        setSelectedIds(
          result.remaining.length ? new Set(result.remaining) : null,
        );
        setSelectionNotice(
          result.error
            ? `Удалено: ${result.deleted.length}. Осталось: ${result.remaining.length}. ${errorMessage(result.error)}`
            : `Удалено сообщений: ${result.deleted.length}.`,
        );
      } finally {
        if (batch.current === controller) batch.current = null;
      }
    },
  });
  const pin = useMutation({
    mutationFn: (value: { messageId: string; pinned: boolean }) =>
      api.setConversationPin(scopeId, value.messageId, value.pinned),
    onSuccess: (_data, { messageId, pinned }) => {
      const queryKey = [historyKey, scopeId, user?.id];
      client.setQueriesData<InfiniteData<ChatPage>>(
        { queryKey },
        (current) =>
          current && {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              items: page.items.map((message) =>
                message.id === messageId ? { ...message, pinned } : message,
              ),
            })),
          },
      );
      void client.invalidateQueries({ queryKey });
    },
  });
  const bookmark = useMutation({
    mutationFn: (value: { messageId: string; important: boolean }) =>
      api.setConferenceChatImportant(scopeId, value.messageId, value.important),
    onSuccess: () => {
      invalidate();
      void client.invalidateQueries({
        queryKey: ["conference-chat-pins", scopeId],
      });
    },
  });

  async function copyMessage(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setSelectionNotice("Текст сообщения скопирован.");
    } catch {
      setSelectionNotice("Не удалось скопировать текст сообщения.");
    }
  }

  useEffect(() => {
    if (readOnly) {
      setReply(null);
      setEditing(null);
      setDeleting(null);
      pendingCaret.current = null;
    }
  }, [readOnly]);

  // Изменение размера поля не двигает список сообщений; курсор возвращается после выбора смайлика.
  useEffect(() => {
    const element = composer.current;
    if (!element || !visible) return;
    element.style.height = "auto";
    element.style.height = `${Math.max(24, Math.min(120, element.scrollHeight))}px`;
    if (pendingCaret.current !== null) {
      element.focus();
      element.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text, open, readOnly, visible]);

  useEffect(() => {
    initialScroll.current = false;
    previousLatest.current = undefined;
    olderAnchor.current = null;
    readingAnchor.current = null;
    markerVisible.current = false;
    newestVisible.current = false;
    setReadCandidate(null);
    setHasNewMessages(false);
  }, [focused, focusRequest]);

  useEffect(() => {
    if (!open || !visible || !latest) return;
    const element = viewport.current;
    if (!element) return;
    /** Проверяет край с новыми сообщениями и сохраняет место чтения старой истории. */
    const observe = () => {
      newestVisible.current =
        element.scrollHeight - element.scrollTop - element.clientHeight < 40;
      if (personal) {
        const bounds = element.getBoundingClientRect();
        const anchor = Array.from(
          element.querySelectorAll<HTMLElement>(
            'article[data-testid^="chat-message-"]',
          ),
        ).find((node) => {
          const rect = node.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom;
        });
        readingAnchor.current = anchor
          ? {
              id: anchor.dataset.testid!,
              offset: anchor.getBoundingClientRect().top - bounds.top,
            }
          : null;
      }
      setReadCandidate(
        document.visibilityState === "visible" &&
          newestVisible.current &&
          markerVisible.current
          ? latest
          : null,
      );
    };
    if (olderAnchor.current && !query.isFetchingNextPage) {
      element.scrollTop =
        olderAnchor.current.top +
        element.scrollHeight -
        olderAnchor.current.height;
      olderAnchor.current = null;
    } else if (!initialScroll.current && focused) {
      const target = Array.from(
        element.querySelectorAll<HTMLElement>("[data-testid]"),
      ).find((node) => node.dataset.testid === `chat-message-${focused}`);
      target?.scrollIntoView?.({ block: "center" });
      target?.focus({ preventScroll: true });
    } else if (!initialScroll.current || newestVisible.current) {
      element.scrollTop = element.scrollHeight;
      setHasNewMessages(false);
    } else if (previousLatest.current && previousLatest.current !== latest) {
      if (personal && readingAnchor.current) {
        const anchor = Array.from(
          element.querySelectorAll<HTMLElement>(
            'article[data-testid^="chat-message-"]',
          ),
        ).find((node) => node.dataset.testid === readingAnchor.current!.id);
        if (anchor)
          element.scrollTop +=
            anchor.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            readingAnchor.current.offset;
      }
      setHasNewMessages(true);
    }
    previousLatest.current = latest;
    initialScroll.current = true;
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              markerVisible.current = entries.some(
                (entry) => entry.isIntersecting,
              );
              observe();
            },
            { threshold: 1 },
          );
    if (lastMarker.current) observer?.observe(lastMarker.current);
    observe();
    element.addEventListener("scroll", observe);
    document.addEventListener("visibilitychange", observe);
    return () => {
      element.removeEventListener("scroll", observe);
      document.removeEventListener("visibilitychange", observe);
      observer?.disconnect();
    };
  }, [
    open,
    visible,
    latest,
    messages.length,
    query.isFetchingNextPage,
    focused,
    focusRequest,
    personal,
    pending.length,
  ]);

  useEffect(() => {
    if (
      !open ||
      !visible ||
      !!focused ||
      !readCandidate ||
      readCandidate === lastRead.current ||
      readCandidate === read.data?.item.lastReadMessageId
    )
      return;
    const timer = setTimeout(() => {
      const marker = lastMarker.current;
      const list = viewport.current;
      if (
        document.visibilityState !== "visible" ||
        !newestVisible.current ||
        !markerVisible.current ||
        !marker ||
        !list ||
        !marker.getClientRects().length
      )
        return;
      // Учитываем скрытие боковой панели и прокрутку, даже если observer ещё не успел обновить refs.
      const markerRect = marker.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      if (
        markerRect.top < Math.max(0, listRect.top) ||
        markerRect.bottom > Math.min(window.innerHeight, listRect.bottom) ||
        markerRect.left < Math.max(0, listRect.left) ||
        markerRect.right > Math.min(window.innerWidth, listRect.right) ||
        list.scrollHeight - list.scrollTop - list.clientHeight >= 40
      )
        return;
      void transport
        .markChatRead(scopeId, readCandidate)
        .then(() => {
          lastRead.current = readCandidate;
          if (personal) {
            void client.invalidateQueries({ queryKey: ["personal-list"] });
            void client.invalidateQueries({ queryKey: ["personal-summary"] });
          }
          void client.invalidateQueries({
            queryKey: [readKey, scopeId],
          });
        })
        .catch(() => {});
    }, 2500);
    return () => clearTimeout(timer);
  }, [
    open,
    visible,
    readCandidate,
    focused,
    read.data?.item.lastReadMessageId,
    scopeId,
    client,
    transport,
    readKey,
    personal,
  ]);

  /** Сохраняет выделение до перевода фокуса с редактора на кнопку палитры. */
  const rememberSelection = () => {
    const element = composer.current;
    if (element)
      selection.current = {
        start: element.selectionStart,
        end: element.selectionEnd,
      };
  };

  /**
   * Заменяет выделенный текст смайликом, соблюдая серверный лимит, и возвращает курсор в редактор.
   * @args emoji — выбранная последовательность Unicode, включая составные смайлики.
   */
  const addEmoji = (emoji: string) => {
    if (readOnly || send.isPending) return;
    const result = insertChatEmoji(
      text,
      emoji,
      selection.current.start,
      selection.current.end,
    );
    if (!result) {
      setValidation("Сообщение не должно превышать 4000 символов.");
      return;
    }
    setValidation("");
    selection.current = { start: result.caret, end: result.caret };
    if (result.text === text) {
      composer.current?.focus();
      composer.current?.setSelectionRange(result.caret, result.caret);
    } else {
      pendingCaret.current = result.caret;
      setText(result.text);
    }
  };

  /** Проверяет черновик перед отправкой; вложения разрешены и без текстовой части. */
  const sendDraft = () => {
    if (readOnly || sendActive.current || send.isPending || uploadBusy) return;
    setValidation("");
    if (
      (!text.trim() && !attachments.length) ||
      Array.from(text.trim()).length > 4000
    ) {
      setValidation("Добавьте текст (до 4000 символов) или файл.");
      return;
    }
    const message: PendingMessage = {
      clientRequestId: crypto.randomUUID(),
      text: text.trim(),
      replyTo: reply?.id,
      attachments: [...attachments],
      replyName: reply?.senderName,
      createdAt: new Date().toISOString(),
      state: "sending",
    };
    setPending((current) => [...current, message]);
    setText("");
    setReply(null);
    setAttachments([]);
    setComposerGeneration((value) => value + 1);
    selection.current = { start: 0, end: 0 };
    deliver(message);
  };

  // A retry reuses the original request ID, even if the response was lost.
  const deliver = (message: PendingMessage) => {
    if (readOnly || sendActive.current || send.isPending) return;
    sendActive.current = true;
    newestVisible.current = true;
    setPending((current) =>
      current.map((item) =>
        item.clientRequestId === message.clientRequestId
          ? { ...item, state: "sending" }
          : item,
      ),
    );
    send.mutate({
      clientRequestId: message.clientRequestId,
      text: message.text,
      replyTo: message.replyTo,
      attachmentIds: message.attachments.map((file) => file.id),
    });
  };

  /**
   * Получает временную ссылку на приватное вложение и проверяет допустимую схему адреса.
   * @args file — вложение сообщения, доступ к которому проверит сервер.
   */
  const prepareDownload = async (file: ChatAttachment) => {
    setDownloadError("");
    downloadController.current?.abort();
    const controller = new AbortController();
    downloadController.current = controller;
    try {
      const result = await transport.attachmentDownload(scopeId, file.id);
      controller.signal.throwIfAborted();
      const url = new URL(result.url, serviceOrigin());
      if (requireAuthenticatedDownloads && result.authenticated !== true)
        throw new Error("unauthenticated_group_file");
      if (result.authenticated === true) {
        const path = `/api/v1/${personal ? "conversations" : "conferences"}/${encodeURIComponent(scopeId)}/attachments/${encodeURIComponent(file.id)}/content`;
        if (
          url.origin !== serviceOrigin() ||
          url.pathname !== path ||
          url.search ||
          url.hash
        )
          throw new Error("invalid_private_file_url");
        const blob = await transport.attachmentContent(
          scopeId,
          file.id,
          controller.signal,
        );
        if (!mounted.current || controller.signal.aborted) return;
        setDownload({
          id: file.id,
          url: URL.createObjectURL(blob),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        return;
      }
      if (!["http:", "https:"].includes(url.protocol))
        throw new Error("invalid_download_url");
      if (!mounted.current || controller.signal.aborted) return;
      setDownload({
        id: file.id,
        url: url.toString(),
        expiresAt: result.expiresAt,
      });
    } catch (error) {
      if (
        mounted.current &&
        !controller.signal.aborted &&
        error instanceof ApiError &&
        error.status === 403
      )
        onAccessDenied?.();
      if (mounted.current && !controller.signal.aborted)
        setDownloadError(errorMessage(error));
    }
  };

  const unread =
    read.data?.item.unreadCount ?? query.data?.pages[0]?.unreadCount ?? 0;
  const olderMessagesButton = query.hasNextPage && (
    <Button
      variant="outline"
      busy={query.isFetchingNextPage}
      onClick={() => {
        const list = viewport.current;
        if (list) {
          olderAnchor.current = {
            height: list.scrollHeight,
            top: list.scrollTop,
          };
          newestVisible.current = false;
        }
        void query.fetchNextPage().catch(() => {
          olderAnchor.current = null;
        });
      }}
    >
      Предыдущие сообщения
    </Button>
  );
  const pendingMessages = unconfirmed.map((pending) => (
    <article
      key={pending.clientRequestId}
      className="chat-message chat-message-own chat-message-pending"
      data-delivery-state={pending.state}
      data-testid={`chat-pending-${pending.clientRequestId}`}
    >
      <span className="chat-message-avatar" aria-hidden="true">
        {initials(user?.displayName || "Вы")}
      </span>
      <div className="chat-message-content">
        <header>
          <strong>{personal ? "Вы" : user?.displayName || "Вы"}</strong>
          {!personal && <span className="chat-message-self">вы</span>}
        </header>
        <div className="chat-message-delivery-row">
          <div className="chat-message-bubble">
            {pending.replyName && (
              <blockquote>Ответ: {pending.replyName}</blockquote>
            )}
            {pending.text && <p className="chat-text">{pending.text}</p>}
            {pending.attachments.map((file) => (
              <div className="chat-attachment" key={file.id}>
                <span>
                  <Paperclip size={15} />
                  {file.filename}
                  <small>{formatBytes(file.size)}</small>
                </span>
              </div>
            ))}
            <footer className="chat-message-meta">
              <time dateTime={pending.createdAt}>
                {chatTime(pending.createdAt)}
              </time>
              {pending.state === "sending" && (
                <span role="status" aria-label="Отправляется">
                  <Clock3 size={13} aria-hidden="true" />
                </span>
              )}
            </footer>
          </div>
          {pending.state === "failed" && (
            <button
              type="button"
              className="chat-delivery-failed"
              aria-label="Сообщение не отправлено. Повторить отправку"
              title="Не отправлено. Нажмите, чтобы повторить отправку"
              disabled={readOnly || send.isPending}
              onClick={() => deliver(pending)}
            >
              <CircleAlert size={18} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  ));
  if (accessDenied) return <ErrorNotice error={query.error || read.error} />;
  return (
    <section
      className={`content-card chat-panel ${personal ? "personal-thread" : "meeting-thread"}${selecting ? " chat-selecting" : ""}`}
      aria-label={personal ? "Личная переписка" : "Чат конференции"}
    >
      <div className="section-heading chat-panel-heading" hidden={personal}>
        <h2>
          <MessageCircle size={20} />
          Чат{" "}
          {unread > 0 && (
            <span className="count-badge" data-testid="chat-unread">
              {unread}
            </span>
          )}
        </h2>
        <Button
          variant="outline"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          {open ? "Свернуть чат" : "Открыть чат"}
        </Button>
      </div>
      <div className="chat-panel-body" hidden={!open}>
        {selecting && (
          <div
            className="chat-selection-heading"
            role="group"
            aria-label="Выбранные сообщения"
          >
            <button
              type="button"
              className="icon-button"
              aria-label="Отменить выбор"
              ref={selectionHeader}
              disabled={removeSelected.isPending}
              onClick={() => {
                setSelectedIds(null);
                setConfirmSelection(false);
                composer.current?.focus();
              }}
            >
              <X size={19} />
            </button>
            <div className="chat-selection-title">
              <strong role="status">Выбрано: {selectedItems.length}</strong>
              <small>Выберите сообщения</small>
            </div>
            <button
              type="button"
              className="button button-ghost"
              disabled={removeSelected.isPending || !selectable.length}
              onClick={() =>
                setSelectedIds(
                  new Set(
                    selectedItems.length === selectable.length
                      ? []
                      : selectable.map((item) => item.id),
                  ),
                )
              }
            >
              {selectable.length && selectedItems.length === selectable.length
                ? "Снять выбор"
                : "Выбрать все"}
            </button>
          </div>
        )}
        {selectionNotice && (
          <div className="chat-selection-notice" role="status">
            {selectionNotice}
          </div>
        )}
        {focused && onLatest && (
          <Button variant="outline" onClick={onLatest}>
            К последним сообщениям
          </Button>
        )}
        <ErrorNotice error={bookmark.error || pin.error} />
        {readOnly && (
          <p className="field-hint chat-readonly-note">
            {readOnlyReason ||
              "Встреча завершена. Чат сохранён и доступен только для чтения."}
          </p>
        )}
        <ErrorNotice
          error={
            backgroundConnectionError ||
            (focused &&
              query.error instanceof ApiError &&
              query.error.status === 404)
              ? null
              : query.error
          }
        />
        {focused &&
          query.error instanceof ApiError &&
          query.error.status === 404 && (
            <p className="field-hint" role="status">
              Сообщение больше недоступно. Вернитесь к последним сообщениям.
            </p>
          )}
        {query.isError && !backgroundConnectionError && (
          <Button variant="outline" onClick={() => void query.refetch()}>
            Повторить загрузку чата
          </Button>
        )}
        {query.isPending ? (
          <MessagingSkeleton rows={4} />
        ) : (
          <div
            ref={viewport}
            className="chat-messages"
            role="log"
            aria-label={personal ? "Личные сообщения" : "Сообщения встречи"}
            aria-live="polite"
          >
            {olderMessagesButton}
            {personal && !!messages.length && (
              <p className="chat-gesture-hint">
                {selecting
                  ? "Нажмите на сообщения для выбора"
                  : "Правый клик по сообщению — действия"}
              </p>
            )}
            {!messages.length && !pendingMessages.length && !query.isError && (
              <div className="messaging-empty">
                <MessageCircle aria-hidden="true" />
                <h3>
                  {readOnly ? "В чате пока нет сообщений" : "Начните разговор"}
                </h3>
                <p>
                  {readOnly
                    ? "Чат доступен только для чтения. Новые сообщения здесь отправить нельзя."
                    : "Отправьте первое сообщение или прикрепите файл."}
                </p>
              </div>
            )}
            {messages.map((message, index) => {
              const own = message.senderId === user?.id;
              const eligible =
                !message.deletedAt &&
                !message.call &&
                (canForward || canDelete(message));
              const selected = eligible && !!selectedIds?.has(message.id);
              const day = chatDayKey(message.createdAt);
              return (
                <Fragment key={message.id}>
                  {day &&
                    (!index ||
                      day !== chatDayKey(messages[index - 1].createdAt)) && (
                      <div className="chat-day-label">
                        <span>{chatDayLabel(message.createdAt)}</span>
                      </div>
                    )}
                  <article
                    className={`chat-message ${own ? "chat-message-own" : ""} ${message.id === focused ? "chat-message-focused" : ""}`}
                    data-selected={selected || undefined}
                    onClick={(event) => {
                      if (
                        selecting &&
                        eligible &&
                        !(event.target as Element).closest(
                          "button,a,input,label",
                        )
                      )
                        toggleSelected(message.id);
                    }}
                    onContextMenu={(event) => {
                      if (
                        selecting ||
                        (event.target as Element).closest(
                          "a, button, input, textarea, select, [contenteditable=true]",
                        )
                      )
                        return;
                      const selection = document.getSelection();
                      if (
                        selection &&
                        !selection.isCollapsed &&
                        (event.currentTarget.contains(selection.anchorNode) ||
                          event.currentTarget.contains(selection.focusNode))
                      )
                        return;
                      const trigger =
                        event.currentTarget.querySelector<HTMLButtonElement>(
                          ".chat-message-tools [aria-haspopup=dialog]",
                        );
                      if (!trigger) return;
                      event.preventDefault();
                      trigger.focus({ preventScroll: true });
                      trigger.click();
                    }}
                    data-testid={`chat-message-${message.id}`}
                    tabIndex={message.id === focused ? -1 : undefined}
                    aria-current={message.id === focused ? "true" : undefined}
                  >
                    <span className="chat-message-avatar" aria-hidden="true">
                      {initials(message.senderName)}
                    </span>
                    <div
                      className="chat-message-content"
                      inert={selecting || undefined}
                    >
                      <div className="chat-message-bubble">
                        {(!personal || !own) && (
                          <header>
                            <strong>{message.senderName}</strong>
                            {own && (
                              <span className="chat-message-self">вы</span>
                            )}
                          </header>
                        )}
                        {message.forwardedFrom && !message.deletedAt && (
                          <span className="chat-forwarded">
                            <Forward size={14} />
                            Переслано от {message.forwardedFrom.senderName}
                          </span>
                        )}
                        {message.replyPreview &&
                          !hidden.has(message.replyPreview.id) && (
                            <blockquote>
                              <strong>{message.replyPreview.senderName}</strong>
                              <span>
                                {message.replyPreview.deleted
                                  ? "Сообщение удалено"
                                  : message.replyPreview.text || "Вложение"}
                              </span>
                            </blockquote>
                          )}
                        {message.call && !message.deletedAt && (
                          <CallHistoryMessage call={message.call} />
                        )}
                        {(message.deletedAt ||
                          (!message.call && message.text)) && (
                          <p
                            className={
                              message.deletedAt
                                ? "chat-text muted"
                                : "chat-text"
                            }
                          >
                            {message.deletedAt
                              ? "Сообщение удалено"
                              : message.text}
                          </p>
                        )}
                        {!message.deletedAt &&
                          message.attachments.map((file) => (
                            <div className="chat-attachment" key={file.id}>
                              <span className="chat-file-icon">
                                <FileText size={24} aria-hidden="true" />
                              </span>
                              <span className="chat-file-copy">
                                <strong>{file.filename}</strong>
                                <small>
                                  {file.filename
                                    .split(".")
                                    .at(-1)
                                    ?.toUpperCase()}{" "}
                                  · {formatBytes(file.size)}
                                </small>
                              </span>
                              {isDesktopBuild ? (
                                <NativeSaveButton
                                  asset={{
                                    kind: "attachment",
                                    scope: personal
                                      ? "conversation"
                                      : "conference",
                                    scopeId,
                                    attachmentId: file.id,
                                    filename: file.filename,
                                  }}
                                  className="icon-button chat-file-download"
                                  aria-label={`Скачать файл: ${file.filename}`}
                                  title={file.filename}
                                >
                                  <Download size={18} aria-hidden="true" />
                                </NativeSaveButton>
                              ) : download?.id === file.id ? (
                                <a
                                  className="icon-button chat-file-download"
                                  href={download.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  download
                                  aria-label="Скачать файл"
                                  title={file.filename}
                                >
                                  <Download size={18} aria-hidden="true" />
                                </a>
                              ) : (
                                <button
                                  type="button"
                                  className="icon-button chat-file-download"
                                  aria-label="Получить ссылку"
                                  title="Получить ссылку на скачивание"
                                  onClick={() => void prepareDownload(file)}
                                >
                                  <Download size={18} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          ))}
                        <footer
                          className={
                            personal
                              ? "chat-personal-message-meta"
                              : "chat-message-meta"
                          }
                        >
                          {personal && message.pinned && !message.deletedAt && (
                            <span aria-label="Закреплено" title="Закреплено">
                              <Pin size={13} aria-hidden="true" />
                            </span>
                          )}
                          {message.version > 1 &&
                            !message.deletedAt &&
                            !message.call && <span>изменено</span>}
                          <time
                            dateTime={message.createdAt}
                            title={formatDate(message.createdAt)}
                          >
                            {chatTime(message.createdAt)}
                          </time>
                          {own && !message.deletedAt && (
                            <span
                              className="chat-sent-status"
                              title="Отправлено"
                              aria-label="Отправлено"
                            >
                              <Check size={13} aria-hidden="true" />
                            </span>
                          )}
                        </footer>
                      </div>
                    </div>
                    {selecting && eligible && (
                      <label className="chat-message-select">
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={removeSelected.isPending}
                          aria-label={`Выбрать сообщение от ${message.senderName}: ${message.text || "Вложение"}`}
                          onChange={() => toggleSelected(message.id)}
                        />
                        <span aria-hidden="true">
                          <Check size={15} />
                        </span>
                      </label>
                    )}
                    {visible &&
                      !selecting &&
                      !message.deletedAt &&
                      !message.call &&
                      (!readOnly ||
                        mayBookmark ||
                        canForward ||
                        !!message.text) && (
                        <div className="chat-message-tools">
                          <ChatMessageActions
                            message={message}
                            own={own}
                            actions={[
                              ...(!readOnly
                                ? [
                                    {
                                      label: "Ответить",
                                      icon: (
                                        <Reply size={19} aria-hidden="true" />
                                      ),
                                      disabled: send.isPending,
                                      returnFocus: () => composer.current,
                                      run: () => setReply(message),
                                    },
                                  ]
                                : []),
                              ...(message.text
                                ? [
                                    {
                                      label: "Копировать",
                                      icon: (
                                        <Copy size={19} aria-hidden="true" />
                                      ),
                                      run: () => void copyMessage(message.text),
                                    },
                                  ]
                                : []),
                              ...(canForward
                                ? [
                                    {
                                      label: "Переслать",
                                      icon: (
                                        <ArrowRight
                                          size={19}
                                          aria-hidden="true"
                                        />
                                      ),
                                      run: () => {
                                        setSelectionNotice("");
                                        setForwarding([message]);
                                      },
                                    },
                                  ]
                                : []),
                              ...(eligible
                                ? [
                                    {
                                      label: "Выбрать",
                                      icon: (
                                        <CircleCheck
                                          size={19}
                                          aria-hidden="true"
                                        />
                                      ),
                                      run: () => {
                                        setSelectionNotice("");
                                        setSelectedIds(new Set([message.id]));
                                      },
                                    },
                                  ]
                                : []),
                              ...(personal && canForward && !readOnly
                                ? [
                                    {
                                      label: message.pinned
                                        ? "Открепить"
                                        : "Закрепить",
                                      icon: message.pinned ? (
                                        <PinOff size={19} aria-hidden="true" />
                                      ) : (
                                        <Pin size={19} aria-hidden="true" />
                                      ),
                                      pressed: !!message.pinned,
                                      disabled: pin.isPending,
                                      run: () =>
                                        pin.mutate({
                                          messageId: message.id,
                                          pinned: !message.pinned,
                                        }),
                                    },
                                  ]
                                : []),
                              ...(mayBookmark
                                ? [
                                    {
                                      label: message.important
                                        ? "Убрать из важных"
                                        : "В важные",
                                      icon: (
                                        <Star
                                          size={19}
                                          aria-hidden="true"
                                          fill={
                                            message.important
                                              ? "currentColor"
                                              : "none"
                                          }
                                        />
                                      ),
                                      pressed: !!message.important,
                                      disabled: bookmark.isPending,
                                      run: () =>
                                        bookmark.mutate({
                                          messageId: message.id,
                                          important: !message.important,
                                        }),
                                    },
                                  ]
                                : []),
                              ...(!readOnly && own && !message.forwardedFrom
                                ? [
                                    {
                                      label: "Изменить",
                                      icon: (
                                        <Pencil size={19} aria-hidden="true" />
                                      ),
                                      run: () => {
                                        setEditing(message);
                                        setEditText(message.text);
                                        edit.reset();
                                      },
                                    },
                                  ]
                                : []),
                              ...(canDelete(message)
                                ? [
                                    {
                                      label: "Удалить",
                                      icon: (
                                        <Trash2 size={19} aria-hidden="true" />
                                      ),
                                      danger: true,
                                      run: () => {
                                        setDeleting(message);
                                        remove.reset();
                                      },
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        </div>
                      )}
                  </article>
                </Fragment>
              );
            })}
            {pendingMessages}
            <span
              ref={lastMarker}
              className="chat-read-marker"
              aria-hidden="true"
            />
          </div>
        )}
        {hasNewMessages && (
          <Button
            variant="outline"
            onClick={() => {
              const list = viewport.current;
              if (list) list.scrollTop = list.scrollHeight;
              setHasNewMessages(false);
            }}
          >
            Новые сообщения ↓
          </Button>
        )}
        <ErrorNotice error={downloadError || null} />
        {selecting && (
          <div className="chat-selection-actions">
            <span className="chat-selection-count">
              Выбрано: {selectedItems.length}
            </span>
            {canForward && (
              <Button
                variant="outline"
                disabled={
                  !selectedItems.length ||
                  selectedItems.length > 30 ||
                  removeSelected.isPending
                }
                onClick={() => setForwarding(selectedItems)}
              >
                <Forward size={17} />
                Переслать
              </Button>
            )}
            <Button
              variant="danger"
              aria-label="Удалить выбранные сообщения"
              disabled={!selectedItems.length || removeSelected.isPending}
              onClick={() => {
                setHideError("");
                setConfirmSelection(true);
              }}
            >
              <Trash2 size={17} />
              Удалить ({selectedItems.length})
            </Button>
          </div>
        )}
        {!readOnly && (
          <form
            hidden={selecting}
            className="chat-composer"
            onSubmit={(event) => {
              event.preventDefault();
              sendDraft();
            }}
          >
            <div className="chat-composer-details">
              {reply && (
                <div className="chat-reply">
                  <div>
                    <strong>Ответ: {reply.senderName}</strong>
                    <p>{reply.text || "Вложение"}</p>
                  </div>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Отменить ответ"
                    disabled={send.isPending}
                    onClick={() => setReply(null)}
                  >
                    <X size={16} />
                  </button>
                </div>
              )}
              <div
                className="chat-upload-details"
                ref={setUploadDetailsTarget}
              />
              <ErrorNotice>{validation || null}</ErrorNotice>
            </div>
            <div className="chat-compose-row">
              <AttachmentUploader
                key={composerGeneration}
                conferenceId={scopeId}
                transport={transport}
                value={attachments}
                onChange={setAttachments}
                onBusy={setUploadBusy}
                disabled={send.isPending}
                compact
                detailsTarget={uploadDetailsTarget}
              />
              <label
                className="chat-compose-field"
                htmlFor={`chat-text-${scopeId}`}
              >
                <span className="sr-only">Сообщение</span>
                <textarea
                  ref={composer}
                  aria-label="Сообщение"
                  id={`chat-text-${scopeId}`}
                  value={text}
                  rows={personal ? 1 : 2}
                  placeholder={composerPlaceholder}
                  disabled={send.isPending}
                  onSelect={rememberSelection}
                  onBlur={rememberSelection}
                  onChange={(event) => {
                    setText(event.target.value);
                    selection.current = {
                      start: event.target.selectionStart,
                      end: event.target.selectionEnd,
                    };
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    ) {
                      event.preventDefault();
                      sendDraft();
                    }
                  }}
                />
              </label>
              <EmojiPicker onSelect={addEmoji} disabled={send.isPending} />

              <Button
                type="submit"
                className="chat-send-button"
                busy={send.isPending}
                disabled={uploadBusy || (!text.trim() && !attachments.length)}
                aria-label="Отправить"
                title="Отправить"
              >
                {!send.isPending && <ArrowUp size={20} />}
              </Button>
            </div>
            <p className="chat-compose-caption" aria-hidden="true">
              Enter — отправить · Shift + Enter — новая строка
            </p>
            <p className="sr-only">
              Enter — отправить, Shift + Enter — новая строка. Если связь
              прервётся, повторная отправка не создаст копию сообщения.
            </p>
          </form>
        )}
      </div>
      {forwarding && (
        <ForwardMessagesDialog
          sourceType={personal ? "conversation" : "conference"}
          sourceId={scopeId}
          messages={forwarding}
          onClose={() => setForwarding(null)}
          onForwarded={(target, count) => {
            setSelectedIds(null);
            if (personal) {
              void navigate(`/personal/${target.id}`);
              return;
            }
            setSelectionNotice(
              `Переслано: ${count}. Получатель: ${target.type === "group" ? target.name : target.peer.displayName}.`,
            );
          }}
        />
      )}
      {confirmSelection && selecting && (
        <Modal
          title="Удалить выбранные сообщения?"
          onClose={() => {
            if (!removeSelected.isPending) setConfirmSelection(false);
          }}
        >
          <p className="modal-description">
            Выбрано сообщений: <strong>{selectedItems.length}</strong>.
          </p>
          <p className="modal-description">
            «Удалить у меня» скроет их из вашей истории на этом устройстве.
            Другие участники продолжат их видеть.
          </p>
          <ErrorNotice error={hideError || null} />
          <div className="chat-delete-choices">
            <Button
              variant="danger"
              disabled={!selectedItems.length || removeSelected.isPending}
              onClick={() => {
                const ids = selectedItems.map((message) => message.id);
                try {
                  hide(ids);
                  setConfirmSelection(false);
                  setSelectedIds(null);
                  setDownload(null);
                  if (reply && ids.includes(reply.id)) setReply(null);
                  setSelectionNotice(
                    `Удалено на этом устройстве: ${ids.length}.`,
                  );
                } catch {
                  setHideError(
                    "Не удалось сохранить изменение на этом устройстве. Попробуйте ещё раз.",
                  );
                }
              }}
            >
              <Trash2 size={17} /> Удалить у меня ({selectedItems.length})
            </Button>
            {canDeleteSelection && (
              <Button
                variant="outline"
                className="chat-delete-everywhere"
                busy={removeSelected.isPending}
                onClick={() => removeSelected.mutate()}
              >
                Удалить для всех
              </Button>
            )}
            <Button
              variant="outline"
              disabled={removeSelected.isPending}
              onClick={() => setConfirmSelection(false)}
            >
              Отмена
            </Button>
          </div>
        </Modal>
      )}
      {editing && (
        <Modal
          title="Изменить сообщение"
          onClose={() => {
            if (!edit.isPending) setEditing(null);
          }}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (
                !edit.isPending &&
                !readOnly &&
                (editText.trim() || editing.attachments.length) &&
                Array.from(editText.trim()).length <= 4000
              )
                edit.mutate();
            }}
          >
            <label className="field" htmlFor="edit-message">
              Текст
              <textarea
                id="edit-message"
                data-autofocus
                value={editText}
                onChange={(event) => setEditText(event.target.value)}
                rows={4}
                disabled={edit.isPending}
              />
            </label>
            <ErrorNotice error={edit.error} />
            <Button
              type="submit"
              busy={edit.isPending}
              disabled={
                (!editText.trim() && !editing.attachments.length) ||
                Array.from(editText.trim()).length > 4000
              }
            >
              Сохранить сообщение
            </Button>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal
          title="Удалить сообщение?"
          onClose={() => {
            if (!remove.isPending) setDeleting(null);
          }}
        >
          <p className="modal-description">
            Текст и вложения станут недоступны другим участникам. В чате
            останется отметка об удалении.
          </p>
          <ErrorNotice error={remove.error} />
          <Button
            variant="danger"
            busy={remove.isPending}
            onClick={() => {
              if (!readOnly) remove.mutate();
            }}
          >
            Да, удалить сообщение
          </Button>
        </Modal>
      )}
    </section>
  );
}
