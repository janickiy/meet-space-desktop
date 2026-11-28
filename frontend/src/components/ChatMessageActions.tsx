import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, MoreHorizontal, Paperclip } from "lucide-react";
import cryingFace from "../assets/chat-reactions/crying-face.png";
import foldedHands from "../assets/chat-reactions/folded-hands.png";
import openMouth from "../assets/chat-reactions/open-mouth.png";
import redHeart from "../assets/chat-reactions/red-heart.png";
import tearsOfJoy from "../assets/chat-reactions/tears-of-joy.png";
import thumbsUp from "../assets/chat-reactions/thumbs-up.png";
import { chatTime } from "../chatPresentation";
import type { ChatMessage } from "../types";
import type { ItemAction } from "./ItemActions";
import { Modal } from "./ui";
import "./chat-message-actions.css";

const reactions = [
  [thumbsUp, "Нравится"],
  [redHeart, "Любовь"],
  [tearsOfJoy, "Смешно"],
  [openMouth, "Удивление"],
  [cryingFace, "Грусть"],
  [foldedHands, "Спасибо"],
] as const;

export type ChatMessageAction = ItemAction & {
  returnFocus?: () => HTMLElement | null;
};

export function ChatMessageActions({
  message,
  own,
  actions,
}: {
  message: ChatMessage;
  own: boolean;
  actions: ChatMessageAction[];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const focusAfterClose = useRef<ChatMessageAction["returnFocus"]>(undefined);
  const [open, setOpen] = useState(false);
  const firstAction = actions.findIndex((action) => !action.disabled);
  const time = chatTime(message.createdAt);

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current;
    const anchor = button
      ?.closest(".chat-message")
      ?.querySelector(".chat-message-bubble");
    const thread = button?.closest(".chat-messages");
    const dialog = preview.current?.closest<HTMLElement>(
      ".chat-message-action-dialog",
    );
    if (!anchor || !dialog) return;

    const place = () => {
      const bubble = anchor.getBoundingClientRect();
      const panel = dialog.getBoundingClientRect();
      const minLeft = Math.max(
        16,
        (thread?.getBoundingClientRect().left ?? 0) + 12,
      );
      const maxLeft = window.innerWidth - panel.width - 16;
      const left = own ? bubble.right - panel.width : bubble.left;
      dialog.style.left = `${Math.max(16, Math.min(maxLeft, Math.max(minLeft, left)))}px`;
      dialog.style.top = `${Math.max(16, Math.min(bubble.top - 68, window.innerHeight - panel.height - 16))}px`;
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(dialog);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, own]);

  function openDialog() {
    focusAfterClose.current = undefined;
    setOpen(true);
  }

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = [
      ...event.currentTarget.querySelectorAll("button:not(:disabled)"),
    ] as HTMLButtonElement[];
    if (!buttons.length) return;
    event.preventDefault();
    const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const offset = event.key === "ArrowDown" ? 1 : -1;
    const index =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (active + offset + buttons.length) % buttons.length;
    buttons[index].focus();
  }

  return (
    <div className="item-actions">
      <button
        ref={trigger}
        type="button"
        className="icon-button"
        aria-label={`Действия с сообщением: ${message.senderName}, ${time}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={openDialog}
        onKeyDown={(event) => {
          if (
            event.key === "ArrowDown" ||
            event.key === "ArrowUp" ||
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ) {
            event.preventDefault();
            openDialog();
          }
        }}
      >
        <MoreHorizontal size={20} aria-hidden="true" />
      </button>
      {open && (
        <Modal
          title="Действия с сообщением"
          className="chat-message-action-dialog"
          backdropClassName="chat-message-action-backdrop"
          onClose={() => setOpen(false)}
          returnFocus={() => focusAfterClose.current?.() || trigger.current}
        >
          <div
            className="chat-action-reactions"
            role="group"
            aria-label="Быстрые реакции пока недоступны"
            title="Быстрые реакции пока недоступны"
          >
            {reactions.map(([image, label]) => (
              <button key={label} type="button" disabled aria-label={label}>
                <img src={image} width={25} height={25} alt="" />
              </button>
            ))}
          </div>
          <div ref={preview} className="chat-action-preview" data-own={own}>
            <strong>{own ? "Вы" : message.senderName}</strong>
            {message.text && <p>{message.text}</p>}
            {message.attachments.length > 0 && (
              <span className="chat-action-attachment">
                <Paperclip size={15} aria-hidden="true" />
                <span>
                  {message.attachments[0].filename}
                  {message.attachments.length > 1 &&
                    ` · ещё ${message.attachments.length - 1}`}
                </span>
              </span>
            )}
            <footer>
              {message.version > 1 && <span>изменено ·</span>}
              <time dateTime={message.createdAt}>{time}</time>
              {own && (
                <span aria-label="Отправлено" title="Отправлено">
                  <Check size={13} aria-hidden="true" />
                </span>
              )}
            </footer>
          </div>
          <div className="chat-action-list" onKeyDown={moveFocus}>
            {actions.map((action, index) => (
              <button
                key={action.label}
                type="button"
                data-autofocus={index === firstAction || undefined}
                className={action.danger ? "item-action-danger" : undefined}
                disabled={action.disabled}
                aria-pressed={action.pressed}
                onClick={() => {
                  focusAfterClose.current = action.returnFocus;
                  setOpen(false);
                  action.run();
                }}
              >
                {action.icon}
                <span>{action.label}</span>
              </button>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
