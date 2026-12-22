import {
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  LayoutGrid,
  UserRound,
  PinOff,
  AudioLines,
  Users,
  Mic,
  MicOff,
  Settings,
  ShieldCheck,
  MonitorUp,
  Network,
  ScreenShareOff,
  Radio,
  RefreshCw,
  Video,
  VideoOff,
} from "lucide-react";
import type { useRealtime } from "../realtime";
import { useMedia, useMediaAutoStart } from "../useMedia";
import { Button, ErrorNotice } from "./ui";
import { ConferenceControlButton } from "./conference/ConferenceControlButton";
import type { Participant } from "../types";
import { useAuth } from "../auth";
import { isAdmitted } from "../collaboration";
import { useAccountSettings } from "./AccountSettingsContext";
import {
  subscribeDevicePreferences,
  hasDevicePreferences,
  readDevicePreferences,
  consumeMediaEntry,
} from "../prejoinDevices";
import { meetingShortcut } from "../conferenceShortcuts";
import { initials } from "../utils";
import { useSpeakingParticipants } from "../useSpeakingParticipants";
import { onlineParticipants, primaryParticipantStreams } from "../presence";
import type { AudioOutputResult } from "../mediaDevices";
import { createRemotePlayback } from "../remotePlayback";

/**
 * MediaTile воспроизводит существующий поток и показывает состояние участника.
 * Уровень звука синхронно меняет яркость рамки и заполнение значка микрофона.
 * Экран, выключенный микрофон и восстанавливаемое соединение не получают
 * подсветку. Смена потока снимает
 * только DOM-привязку, не останавливая общие дорожки WebRTC.
 * @args stream — поток; name — подпись и инициалы; local — собственная плитка
 * без воспроизведения звука; video — показывать видео вместо инициалов;
 * screen — демонстрация экрана; sinkId — устройство воспроизведения;
 * microphoneEnabled — состояние микрофона; audioLevel — уровень звука от 0 до 1;
 * role — роль участника; reconnecting — восстанавливается ли медиасвязь;
 * covered — скрыть плитку на время показа экрана, сохранив воспроизведение звука.
 * @return видеоплитка или аудиоплитка с подписью и индикаторами состояния.
 */
export const MediaTile = memo(function MediaTile({
  stream,
  name,
  local = false,
  video = true,
  screen = false,
  sinkId = "",
  volume = 100,
  microphoneEnabled = false,
  audioLevel = 0,
  role,
  reconnecting = false,
  covered = false,
  featured = false,
  onSpotlight,
  pinned = false,
  meetingRoom = false,
}: {
  stream?: MediaStream;
  name: string;
  local?: boolean;
  video?: boolean;
  screen?: boolean;
  sinkId?: string;
  volume?: number;
  microphoneEnabled?: boolean;
  audioLevel?: number;
  role?: Participant["role"];
  reconnecting?: boolean;
  covered?: boolean;
  featured?: boolean;
  onSpotlight?: () => void;
  pinned?: boolean;
  meetingRoom?: boolean;
}) {
  const element = useRef<HTMLMediaElement | null>(null);
  const remotePlayback = useRef<ReturnType<typeof createRemotePlayback> | null>(
    null,
  );
  const [blocked, setBlocked] = useState(false);
  const [sinkError, setSinkError] = useState<AudioOutputResult>("selected");
  const level =
    microphoneEnabled && !screen && !reconnecting && Number.isFinite(audioLevel)
      ? Math.max(0, Math.min(1, audioLevel))
      : 0;
  const speakingNow = level > 0;
  /**
   * play запускает воспроизведение потока, учитывая ограничения браузера.
   *
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  const play = async () => {
    if (!local) {
      await remotePlayback.current?.retry();
      return;
    }
    try {
      await element.current?.play();
      setBlocked(false);
    } catch {
      setBlocked(true);
    }
  };
  useEffect(
    /**
     * Обработчик useEffect связывает внешние ресурсы с временем жизни React-компонента и возвращает необходимую очистку.
     *
     *
     * @returns функция освобождения созданных ресурсов, если эффект её объявляет; иначе значение не возвращается.
     */ () => {
      const media = element.current;
      if (!media || !stream) return;
      if (!local) {
        const playback = createRemotePlayback(media, stream, sinkId, {
          readDevices:
            typeof navigator.mediaDevices?.enumerateDevices === "function"
              ? () => navigator.mediaDevices.enumerateDevices()
              : undefined,
          onOutput: setSinkError,
          onBlocked: setBlocked,
        });
        remotePlayback.current = playback;
        const route = () => {
          void playback.refreshOutput();
        };
        route();
        navigator.mediaDevices?.addEventListener?.("devicechange", route);
        return () => {
          navigator.mediaDevices?.removeEventListener?.("devicechange", route);
          playback.dispose();
          if (remotePlayback.current === playback)
            remotePlayback.current = null;
        };
      }
      media.muted = true;
      media.srcObject = stream;
      let active = true;
      void media.play().catch(
        /**
         * Обработчик catch выполняет переданный шаг вызова catch в интерфейсе Meet.
         *
         *
         * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ () => {
          if (active) setBlocked(true);
        },
      );
      /**
       * Освобождение ресурсов завершает ресурсы предыдущего эффекта перед повторным выполнением либо удалением компонента.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */
      return () => {
        active = false;
        media.pause();
        media.srcObject = null;
      };
    },
    [stream, video, local, sinkId],
  );
  useEffect(() => {
    if (element.current && !local)
      element.current.volume = Number.isFinite(volume)
        ? Math.min(100, Math.max(0, volume)) / 100
        : 1;
  }, [volume, local, stream, video]);
  return (
    <>
      <div
        className={`media-tile ${local ? "media-tile-local" : ""} ${screen ? "media-tile-screen" : ""} ${speakingNow ? "media-tile-speaking" : ""}`}
        data-featured={featured || undefined}
        hidden={covered}
        data-speaking={speakingNow}
        data-audio-level={level}
        style={{ "--audio-level": level } as CSSProperties}
        data-testid={
          stream
            ? local
              ? "local-media"
              : "remote-media"
            : "participant-placeholder"
        }
      >
        {video && stream ? (
          <video
            ref={
              /**
               * ref сохраняет DOM-ссылку для медиа или отслеживания видимости.
               *
               * @args
               *   - node — DOM-элемент, к которому привязывается медиапоток.
               *
               * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
               */ (node) => {
                element.current = node;
              }
            }
            autoPlay={local}
            playsInline
            muted
            aria-label={name}
          />
        ) : (
          <>
            <div className="media-audio-symbol" aria-label="Камера выключена">
              <span className="participant-tile-initials">
                {initials(name)}
              </span>
            </div>
            {stream && (
              <audio
                ref={
                  /**
                   * ref сохраняет DOM-ссылку для медиа или отслеживания видимости.
                   *
                   * @args
                   *   - node — DOM-элемент, к которому привязывается медиапоток.
                   *
                   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
                   */ (node) => {
                    element.current = node;
                  }
                }
                autoPlay={local}
                muted
                aria-label={name}
              />
            )}
          </>
        )}
        {onSpotlight && (
          <button
            type="button"
            className={pinned ? "room-speaker-badge" : "room-tile-spotlight"}
            aria-label={
              pinned ? "Открепить участника" : `Закрепить участника: ${name}`
            }
            onClick={onSpotlight}
          >
            {pinned && (
              <>
                <PinOff size={14} aria-hidden="true" /> Открепить
              </>
            )}
          </button>
        )}
        {featured && !pinned && speakingNow && (
          <span className="room-speaker-badge is-speaking">
            <AudioLines size={14} aria-hidden="true" /> Говорит
          </span>
        )}
        <div className="media-tile-label">
          <span>
            {local && meetingRoom && !featured ? "Вы" : name}
            {local && (!meetingRoom || featured) ? " · вы" : ""}
          </span>
          {!screen && (
            <span className="media-tile-badges">
              {(role === "owner" || role === "co_host") && (
                <ShieldCheck
                  size={15}
                  aria-label={
                    role === "owner" ? "Организатор" : "Соорганизатор"
                  }
                />
              )}
              <span
                className={`media-tile-microphone ${speakingNow ? "media-microphone-speaking" : ""}`}
                aria-label={
                  speakingNow
                    ? `Говорит: ${name}`
                    : microphoneEnabled
                      ? "Микрофон включён"
                      : "Микрофон выключен"
                }
                title={
                  speakingNow
                    ? "Говорит"
                    : microphoneEnabled
                      ? "Микрофон включён"
                      : "Микрофон выключен"
                }
              >
                {microphoneEnabled ? (
                  <Mic size={15} aria-hidden="true" />
                ) : (
                  <MicOff size={15} aria-hidden="true" />
                )}
              </span>
            </span>
          )}
        </div>
        {reconnecting && (
          <span className="media-tile-reconnecting" role="status">
            Восстанавливаем связь
          </span>
        )}
        {blocked && !covered && (
          <Button
            variant="secondary"
            onClick={
              /**
               * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
               *
               *
               * @returns вычисленное значение: void play().
               */ () => void play()
            }
          >
            Включить воспроизведение
          </Button>
        )}
        {sinkError !== "selected" && (
          <p className="field-hint" role="status">
            {sinkError === "fallback"
              ? "Выбранный динамик недоступен. Используется системный."
              : "Не удалось выбрать динамик. Проверьте звуковые устройства системы."}
          </p>
        )}
      </div>
      {covered && blocked && !local && (
        <Button
          variant="secondary"
          className="media-audio-unlock"
          onClick={() => void play()}
        >
          Включить звук: {name}
        </Button>
      )}
    </>
  );
});

// Захват с физических устройств всегда требует явного действия пользователя.
/**
 * RealtimePanel показывает медиапотоки, присутствие и прямые кнопки управления встречей.
 * Настройки открываются общим диалогом без пересоздания медиа; переподключение сначала
 * освобождает текущую медиасессию и затем обновляет канал встречи.
 * @args conferenceId — идентификатор встречи; membership — членство и ограничения устройств;
 * live — общий канал событий; shortcutsEnabled — разрешение горячих клавиш микрофона и камеры;
 * participants — доступные сведения об участниках; controls — кнопки чата и участников;
 * reconnectTarget — необязательный отдельный контейнер кнопки переподключения;
 * controlsTarget — контейнер общей панели управления вне видеоколонки;
 * endControls — завершающие действия, например выход из встречи.
 * @return Панель потоков и состояния связи; кнопки монтируются в указанные контейнеры
 * или остаются внутри панели, если контейнеры не заданы.
 */
export function RealtimePanel({
  conferenceId,
  membership,
  live,
  shortcutsEnabled = true,
  participants = [],
  controls,
  reconnectTarget,
  controlsTarget,
  endControls,
  compactControls = false,
}: {
  conferenceId: string;
  membership: Participant;
  live: ReturnType<typeof useRealtime>;
  shortcutsEnabled?: boolean;
  participants?: Participant[];
  controls?: ReactNode;
  reconnectTarget?: HTMLElement | null;
  controlsTarget?: HTMLElement | null;
  endControls?: ReactNode;
  compactControls?: boolean;
}) {
  const { user } = useAuth();
  const openSettings = useAccountSettings();
  const media = useMedia(live, conferenceId, {
    ...membership,
    version: membership.mediaPolicyVersion,
  });
  const [preferences, setPreferences] = useState(() =>
    readDevicePreferences(user?.id || "guest"),
  );
  useEffect(() => {
    const userId = user?.id || "guest";
    setPreferences(readDevicePreferences(userId));
    return subscribeDevicePreferences(userId, setPreferences);
  }, [user?.id]);
  useEffect(() => {
    if (media.running) media.configure?.(preferences);
  }, [
    media.configure,
    media.running,
    media.view.controlBusy,
    media.view.mediaPeerId,
    preferences,
  ]);
  const connectionId =
    membership.status === "joined" &&
    isAdmitted(membership) &&
    live.state?.participantId === membership.id
      ? live.state.connectionId
      : undefined;
  useMediaAutoStart(conferenceId, connectionId, () => {
    // Only an explicit prejoin can enable local capture. Reopening an active
    // room or getting a new realtime connection starts as a receiver.
    const granted = consumeMediaEntry(
      conferenceId,
      user?.id || "guest",
      preferences,
    );
    if (granted || compactControls) {
      media.start(!!granted, { ...preferences, ...granted });
    }
  });
  const hasSelection = hasDevicePreferences(user?.id || "guest");
  const [selectedLayout, setLayout] = useState<"gallery" | "speaker">();
  const [compactViewport, setCompactViewport] = useState(
    () => window.matchMedia("(max-width: 779px)").matches,
  );
  useEffect(() => {
    if (!compactControls) return;
    const query = window.matchMedia("(max-width: 779px)");
    const update = () => setCompactViewport(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [compactControls]);
  const layout = selectedLayout || (compactViewport ? "speaker" : "gallery");
  const [pinnedId, setPinnedId] = useState("");
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const refresh = () => setOnline(navigator.onLine);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
    };
  }, []);
  const connectionProblem =
    !online ||
    !live.state ||
    ["failed", "disconnected"].includes(media.view.connectionState) ||
    ["failed", "disconnected"].includes(media.view.iceState);
  const busy =
    media.view.controlBusy || !media.view.mediaPeerId || connectionProblem;
  const roster = onlineParticipants(participants, live.state?.participants);
  const onlineIds = new Set(roster.map((person) => person.id));
  const localStream =
    preferences.showSelf && onlineIds.has(membership.id)
      ? media.view.localStream
      : null;
  const localScreen = onlineIds.has(membership.id)
    ? media.view.localScreen
    : null;
  const visibleRemoteStreams = media.view.remoteStreams.filter((remote) =>
    onlineIds.has(remote.participantId),
  );
  const present = roster;
  const primaryStreams = primaryParticipantStreams(
    visibleRemoteStreams,
    membership.id,
  );
  const showingScreen = Boolean(
    localScreen ||
    (!preferences.hideParticipantVideo &&
      visibleRemoteStreams.some((remote) => remote.screen)),
  );
  // Считаем именно отрисованные плитки: камеры, аудиопотоки и заглушки онлайн-участников.
  // Экран использует прежнюю полноразмерную раскладку, независимо от числа участников.
  const participantsWithoutStream = present.filter((person) =>
    person.id === membership.id
      ? preferences.showSelf && !localStream
      : !primaryStreams.has(person.id),
  );
  const cameraTileCount =
    Number(Boolean(localStream)) +
    primaryStreams.size +
    participantsWithoutStream.length;
  const pairedTiles = !showingScreen && cameraTileCount === 2;
  const speaking = useSpeakingParticipants(
    [
      {
        id: "local",
        participantId: membership.id,
        stream: media.view.localStream,
        enabled: media.view.microphoneEnabled && !membership.microphoneBlocked,
      },
      ...visibleRemoteStreams
        .filter((remote) => !remote.screen)
        .map((remote) => {
          const person = roster.find(
            (person) => person.id === remote.participantId,
          );
          return {
            id: remote.id,
            participantId: remote.participantId,
            stream: remote.stream,
            enabled:
              !person?.microphoneBlocked &&
              (person?.microphoneEnabled ?? remote.kinds.includes("audio")),
          };
        }),
    ],
    media.running && !connectionProblem,
  );
  // Spotlight is presentation state only. Keep media elements keyed to their original streams.
  const selectable = roster.filter(
    (p) => p.id !== membership.id || preferences.showSelf,
  );
  const pinned = selectable.find((p) => p.id === pinnedId);
  const lastSpeaker = useRef("");
  const loudest = selectable.reduce(
    (best, person) =>
      (speaking.get(person.id) ?? 0) > (speaking.get(best) ?? 0)
        ? person.id
        : best,
    "",
  );
  useEffect(() => {
    if (loudest) lastSpeaker.current = loudest;
  }, [loudest]);
  const featuredId =
    pinned?.id ||
    loudest ||
    selectable.find((p) => p.id === lastSpeaker.current)?.id ||
    selectable.find((p) => p.id !== membership.id)?.id ||
    selectable[0]?.id;
  const speakerView = compactControls && !showingScreen && layout === "speaker";
  const spotlight = (participantId: string, visible = true) => {
    if (!compactControls || showingScreen || !visible) return {};
    const featured = speakerView && featuredId === participantId;
    const pinnedHere = featured && pinned?.id === participantId;
    return {
      featured,
      pinned: pinnedHere,
      onSpotlight:
        cameraTileCount > 1 || pinnedHere
          ? () => {
              setPinnedId(pinnedHere ? "" : participantId);
              setLayout("speaker");
            }
          : undefined,
    };
  };
  const onlineCount = roster.length;
  const participantForm = new Intl.PluralRules("ru").select(onlineCount);
  const participantLabel =
    participantForm === "one"
      ? "участник"
      : participantForm === "few"
        ? "участника"
        : "участников";
  const localAudioLevel =
    media.view.microphoneEnabled &&
    !membership.microphoneBlocked &&
    !connectionProblem &&
    onlineIds.has(membership.id)
      ? (speaking.get(membership.id) ?? 0)
      : 0;
  const deviceControlBusy =
    connectionProblem || media.view.controlBusy || (media.running && busy);
  const microphoneDisabled =
    membership.microphoneBlocked ||
    (deviceControlBusy &&
      !(media.view.recoveringRelay && media.view.microphoneEnabled));
  const cameraDisabled =
    membership.cameraBlocked ||
    (deviceControlBusy &&
      !(media.view.recoveringRelay && media.view.cameraEnabled));
  useEffect(() => {
    if (
      !shortcutsEnabled ||
      !media.running ||
      (microphoneDisabled && cameraDisabled)
    )
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = meetingShortcut(event, ["m", "v"]);
      if (key === "m" && !microphoneDisabled) {
        event.preventDefault();
        void media.microphone(!media.view.microphoneEnabled);
      } else if (key === "v" && !cameraDisabled) {
        event.preventDefault();
        void media.camera(!media.view.cameraEnabled);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    cameraDisabled,
    microphoneDisabled,
    media,
    media.running,
    media.view.microphoneEnabled,
    media.view.cameraEnabled,
    shortcutsEnabled,
  ]);
  const reconnectButton = (
    <>
      {media.view.canUseRelay && (
        <Button
          variant="secondary"
          className={
            reconnectTarget ? "room-header-action" : "room-reconnect-control"
          }
          aria-label="Переподключиться через TURN"
          title="При потере звука или видео переподключиться через TURN"
          disabled={!online || media.view.controlBusy}
          onClick={media.switchToRelay}
        >
          <Network size={20} aria-hidden="true" />
          <span className="sr-only">Переподключиться через TURN</span>
        </Button>
      )}
      <Button
        variant="secondary"
        className={
          reconnectTarget
            ? "room-header-action room-header-reconnect"
            : "room-reconnect-control"
        }
        aria-label="Переподключиться"
        title="Переподключиться"
        disabled={!online}
        onClick={() => {
          media.stop();
          live.reconnect();
        }}
      >
        <RefreshCw size={20} aria-hidden="true" />
        <span className="sr-only">Переподключиться</span>
      </Button>
    </>
  );
  const renderControls = (children: ReactNode) =>
    controlsTarget ? createPortal(children, controlsTarget) : children;
  const toggleDevice = (source: "microphone" | "camera") => {
    if (media.running) {
      if (source === "microphone")
        void media.microphone(!media.view.microphoneEnabled);
      else void media.camera(!media.view.cameraEnabled);
    } else {
      // A click enables only the requested device; the other device stays off.
      media.start(true, {
        ...preferences,
        microphoneEnabled: source === "microphone",
        cameraEnabled: source === "camera",
      });
    }
  };
  return (
    <section
      className="content-card realtime-panel"
      aria-label="Realtime-подключение"
    >
      <div className="section-heading">
        <h2>
          <Radio size={20} />
          Связь с участниками
        </h2>
        <div className="realtime-header-actions">
          <span
            className={`participant-status ${connectionProblem ? "conference-link-lost" : "conference-link-ready"}`}
          >
            {online ? live.status : "Нет сети"}
          </span>
        </div>
      </div>
      {reconnectTarget &&
        createPortal(
          <>
            {media.view.screenSharing && (
              <button
                type="button"
                className="room-header-action room-screen-switch-control"
                disabled={
                  busy || membership.screenBlocked || membership.cameraBlocked
                }
                aria-label="Сменить источник демонстрации"
                title="Сменить источник демонстрации"
                onClick={() => void media.startScreen()}
              >
                <RefreshCw size={19} aria-hidden="true" />
              </button>
            )}
            {reconnectButton}
          </>,
          reconnectTarget,
        )}
      <ErrorNotice error={live.error} />
      {connectionProblem && (
        <div className="conference-connection-notice" role="status">
          <strong>
            {!online
              ? "Нет подключения к сети"
              : live.status === "Подключение…"
                ? "Соединяемся со встречей"
                : "Связь восстанавливается"}
          </strong>
          <span>
            {online
              ? "Звук и видео могут быть временно недоступны. После восстановления проверьте устройства."
              : "Проверьте интернет-соединение. При возврате сети подключение повторится автоматически."}
          </span>
        </div>
      )}
      {live.state && (
        <details className="conference-presence-details">
          <summary>В сети: {roster.length}</summary>
          <p className="field-hint">
            Подключение этой вкладки:{" "}
            <code data-testid="connection-id">{live.state.connectionId}</code>
          </p>
          <div className="realtime-people">
            {live.state.participants
              .filter((person) => onlineIds.has(person.id))
              .map(
                /**
                 * Обработчик map преобразует текущий элемент в данные или представление результирующего списка.
                 *
                 * @args
                 *   - p — сведения об участнике конференции.
                 *
                 * @returns преобразованное значение текущего элемента для результирующего набора.
                 */ (p) => (
                  <div
                    key={p.id}
                    className="realtime-person"
                    data-testid={`presence-${p.userId}`}
                  >
                    <span
                      className={`presence-dot ${p.online ? "online-dot" : ""}`}
                    />
                    <strong>{p.displayName}</strong>
                    <span>
                      {p.online
                        ? `Онлайн · подключений: ${p.connections}`
                        : "Не в сети"}
                    </span>
                  </div>
                ),
              )}
          </div>
        </details>
      )}
      <div className="conference-media" aria-label="Медиасвязь через SFU">
        <div className="section-heading">
          <h2>
            <Video size={20} />
            Камера и микрофон
          </h2>
        </div>
        <p className="field-hint">
          Доступ к устройствам запрашивается только после нажатия кнопки.
          Камеру, микрофон и демонстрацию экрана можно включать независимо.
        </p>
        <p role="status" data-testid="media-status">
          {media.view.status}
        </p>
        {media.view.error && <ErrorNotice>{media.view.error}</ErrorNotice>}
        {compactControls && !media.running && live.state && online && (
          <div className="room-media-connection">
            <Button
              variant="secondary"
              onClick={() => media.start(false, preferences)}
            >
              {media.view.error
                ? "Повторить подключение"
                : "Подключить звук и видео"}
            </Button>
          </div>
        )}
        {renderControls(
          compactControls ? (
            <div
              className="meeting-actions conference-control-bar"
              aria-label="Управление медиасвязью"
            >
              <ConferenceControlButton
                className="conference-room-control-media room-microphone-control"
                disabled={microphoneDisabled}
                aria-pressed={media.view.microphoneEnabled}
                aria-label={
                  media.view.microphoneEnabled
                    ? "Выключить микрофон"
                    : "Включить микрофон"
                }
                aria-keyshortcuts={
                  shortcutsEnabled && media.running ? "M" : undefined
                }
                onClick={() => toggleDevice("microphone")}
                icon={
                  <span
                    className={`media-tile-microphone media-control-microphone ${localAudioLevel > 0 ? "media-microphone-speaking" : ""}`}
                    style={
                      { "--audio-level": localAudioLevel } as CSSProperties
                    }
                    data-audio-level={localAudioLevel}
                  >
                    {media.view.microphoneEnabled ? (
                      <Mic size={24} />
                    ) : (
                      <MicOff size={24} />
                    )}
                  </span>
                }
                label="Микрофон"
              />
              <ConferenceControlButton
                className="conference-room-control-media room-camera-control"
                disabled={cameraDisabled}
                aria-pressed={media.view.cameraEnabled}
                aria-label={
                  media.view.cameraEnabled
                    ? "Выключить камеру"
                    : "Включить камеру"
                }
                aria-keyshortcuts={
                  shortcutsEnabled && media.running ? "V" : undefined
                }
                onClick={() => toggleDevice("camera")}
                icon={
                  media.view.cameraEnabled ? (
                    <Video size={24} />
                  ) : (
                    <VideoOff size={24} />
                  )
                }
                label="Камера"
              />
              <ConferenceControlButton
                className="room-screen-control"
                aria-pressed={media.view.screenSharing}
                aria-label={
                  media.view.screenSharing
                    ? "Остановить демонстрацию"
                    : "Показать экран"
                }
                title={
                  !media.running
                    ? "Сначала подключите звук встречи или включите устройство"
                    : undefined
                }
                disabled={
                  !media.view.screenSharing &&
                  (busy ||
                    !media.running ||
                    membership.screenBlocked ||
                    membership.cameraBlocked)
                }
                onClick={() =>
                  void (media.view.screenSharing
                    ? media.stopScreen()
                    : media.startScreen())
                }
                icon={
                  media.view.screenSharing ? (
                    <ScreenShareOff size={24} />
                  ) : (
                    <MonitorUp size={24} />
                  )
                }
                label="Экран"
              />
              {controls}
              {endControls}
            </div>
          ) : (
            <div
              className="meeting-actions conference-control-bar"
              aria-label="Управление медиасвязью"
            >
              {!media.running && (
                <>
                  <Button
                    disabled={!live.state || !online}
                    onClick={
                      /**
                       * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
                       *
                       *
                       * @returns вычисленное значение: media.start().
                       */ () => media.start(true, preferences)
                    }
                  >
                    <Video size={17} />
                    {media.view.error
                      ? "Подключить медиасвязь снова"
                      : hasSelection
                        ? "Подключить с выбранными устройствами"
                        : "Включить камеру и микрофон"}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={!live.state || !online}
                    onClick={
                      /**
                       * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
                       *
                       *
                       * @returns вычисленное значение: media.start(false).
                       */ () => media.start(false)
                    }
                  >
                    Подключиться без камеры и микрофона
                  </Button>
                </>
              )}
              {media.running && (
                <>
                  <Button
                    variant="secondary"
                    disabled={microphoneDisabled}
                    aria-pressed={media.view.microphoneEnabled}
                    aria-label={
                      media.view.microphoneEnabled
                        ? "Выключить микрофон"
                        : "Включить микрофон"
                    }
                    aria-keyshortcuts={shortcutsEnabled ? "M" : undefined}
                    onClick={
                      /**
                       * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
                       *
                       *
                       * @returns вычисленное значение: void media.microphone(!media.view.microphoneEnabled).
                       */ () =>
                        void media.microphone(!media.view.microphoneEnabled)
                    }
                  >
                    <span
                      className={`media-tile-microphone media-control-microphone ${localAudioLevel > 0 ? "media-microphone-speaking" : ""}`}
                      style={
                        { "--audio-level": localAudioLevel } as CSSProperties
                      }
                      data-audio-level={localAudioLevel}
                      aria-hidden="true"
                    >
                      {media.view.microphoneEnabled ? (
                        <Mic size={17} />
                      ) : (
                        <MicOff size={17} />
                      )}
                    </span>
                    Микрофон
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={cameraDisabled}
                    aria-pressed={media.view.cameraEnabled}
                    aria-label={
                      media.view.cameraEnabled
                        ? "Выключить камеру"
                        : "Включить камеру"
                    }
                    aria-keyshortcuts={shortcutsEnabled ? "V" : undefined}
                    onClick={
                      /**
                       * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
                       *
                       *
                       * @returns вычисленное значение: void media.camera(!media.view.cameraEnabled).
                       */ () => void media.camera(!media.view.cameraEnabled)
                    }
                  >
                    {media.view.cameraEnabled ? (
                      <Video size={17} />
                    ) : (
                      <VideoOff size={17} />
                    )}
                    Камера
                  </Button>
                  <Button
                    variant="secondary"
                    className="room-screen-control"
                    aria-pressed={media.view.screenSharing}
                    aria-label={
                      media.view.screenSharing
                        ? "Остановить демонстрацию"
                        : "Показать экран"
                    }
                    disabled={
                      !media.view.screenSharing &&
                      (busy ||
                        membership.screenBlocked ||
                        membership.cameraBlocked)
                    }
                    onClick={
                      /**
                       * onClick обрабатывает соответствующее событие интерфейса и изменяет состояние текущего действия.
                       *
                       *
                       * @returns вычисленное значение: void (media.view.screenSharing ? media.stopScreen() : media.startScreen()).
                       */ () =>
                        void (media.view.screenSharing
                          ? media.stopScreen()
                          : media.startScreen())
                    }
                  >
                    <MonitorUp size={17} />
                    {media.view.screenSharing ? "Остановить экран" : "Экран"}
                  </Button>
                  {media.view.screenSharing && (
                    <Button
                      variant="secondary"
                      className="room-screen-switch-control"
                      disabled={
                        busy ||
                        membership.screenBlocked ||
                        membership.cameraBlocked
                      }
                      onClick={() => void media.startScreen()}
                    >
                      <RefreshCw size={17} />
                      Сменить источник
                    </Button>
                  )}
                </>
              )}
              {openSettings && (
                <Button
                  variant="secondary"
                  className="room-settings-control"
                  aria-haspopup="dialog"
                  onClick={(event) => openSettings(event.currentTarget)}
                >
                  <Settings size={20} aria-hidden="true" />
                  Настройки
                </Button>
              )}
              {controls}
              {!reconnectTarget && reconnectButton}
              {endControls}
            </div>
          ),
        )}
        {(membership.microphoneBlocked ||
          membership.cameraBlocked ||
          membership.screenBlocked) && (
          <p className="field-hint">
            Организатор ограничил:{" "}
            {[
              membership.microphoneBlocked && "микрофон",
              membership.cameraBlocked && "видео (камеру и экран)",
              membership.screenBlocked && "демонстрацию экрана",
            ]
              .filter(Boolean)
              .join(", ")}
            . Разрешение не включает устройства автоматически.
          </p>
        )}
        {!localStream &&
          !localScreen &&
          visibleRemoteStreams.length === 0 &&
          present.length === 0 && (
            <div className="media-empty" data-testid="media-empty">
              <VideoOff size={36} aria-hidden="true" />
              <strong>Видео пока нет</strong>
              <span>
                {live.state
                  ? "Подключите камеру или дождитесь видео участников."
                  : "Ожидаем восстановления связи с конференцией."}
              </span>
            </div>
          )}
        {compactControls && cameraTileCount > 0 && !showingScreen && (
          <div className="room-viewbar">
            <div
              className="room-view-options"
              role="group"
              aria-label="Вид участников"
            >
              <button
                type="button"
                aria-pressed={layout === "gallery"}
                onClick={() => setLayout("gallery")}
              >
                <LayoutGrid size={15} />
                Сетка
              </button>
              <button
                type="button"
                aria-pressed={layout === "speaker"}
                onClick={() => setLayout("speaker")}
              >
                <UserRound size={15} />
                Выступающий
              </button>
            </div>
            <span className="room-participant-count">
              <Users size={15} aria-hidden="true" />
              {onlineCount} {participantLabel}
            </span>
          </div>
        )}
        {(localStream ||
          localScreen ||
          visibleRemoteStreams.length > 0 ||
          present.length > 0) && (
          <div className={compactControls ? "room-video-stage" : "media-stage"}>
            <div
              className={`media-grid ${showingScreen ? "media-grid-sharing" : pairedTiles ? "media-grid-pair" : ""}`}
              data-layout={speakerView ? "speaker" : "gallery"}
              data-count={cameraTileCount}
              style={
                compactControls
                  ? ({
                      "--room-thumbnail-count": Math.max(
                        1,
                        cameraTileCount - 1,
                      ),
                    } as CSSProperties)
                  : undefined
              }
              role="region"
              aria-label={
                showingScreen
                  ? "Демонстрация экрана"
                  : pairedTiles
                    ? "Видео участников"
                    : "Медиапотоки встречи"
              }
              tabIndex={0}
            >
              {localScreen && (
                <MediaTile local screen stream={localScreen} name="Ваш экран" />
              )}
              {localStream && (
                <MediaTile
                  local
                  meetingRoom={compactControls}
                  {...spotlight(membership.id)}
                  stream={localStream}
                  video={media.view.cameraEnabled}
                  name={membership.displayName || "Вы"}
                  microphoneEnabled={media.view.microphoneEnabled}
                  audioLevel={localAudioLevel}
                  role={membership.role}
                  reconnecting={connectionProblem}
                  covered={showingScreen}
                />
              )}
              {visibleRemoteStreams.map(
                /**
                 * Обработчик map преобразует текущий элемент в данные или представление результирующего списка.
                 *
                 * @args
                 *   - remote — снимок медиа одного удалённого подключения.
                 *
                 * @returns преобразованное значение текущего элемента для результирующего набора.
                 */ (remote) => (
                  <MediaTile
                    key={remote.id}
                    meetingRoom={compactControls}
                    {...spotlight(
                      remote.participantId,
                      primaryStreams.get(remote.participantId) === remote,
                    )}
                    screen={remote.screen && !preferences.hideParticipantVideo}
                    covered={
                      remote.screen
                        ? preferences.hideParticipantVideo
                        : showingScreen ||
                          primaryStreams.get(remote.participantId) !== remote
                    }
                    stream={remote.stream}
                    audioLevel={speaking.get(remote.participantId) ?? 0}
                    video={
                      !preferences.hideParticipantVideo &&
                      remote.kinds.includes("video")
                    }
                    sinkId={preferences.audioOutputId}
                    volume={preferences.outputVolume}
                    microphoneEnabled={
                      roster.find(
                        (person) => person.id === remote.participantId,
                      )?.microphoneEnabled ?? remote.kinds.includes("audio")
                    }
                    role={
                      roster.find(
                        (person) => person.id === remote.participantId,
                      )?.role
                    }
                    reconnecting={connectionProblem}
                    name={
                      (remote.screen ? "Экран · " : "") +
                      (roster.find(
                        /**
                         * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
                         *
                         * @args
                         *   - p — сведения об участнике конференции.
                         *
                         * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
                         */
                        (p) => p.id === remote.participantId,
                      )?.displayName || "Участник")
                    }
                  />
                ),
              )}
              {participantsWithoutStream.map((person) => (
                <MediaTile
                  key={`waiting-${person.id}`}
                  meetingRoom={compactControls}
                  {...spotlight(person.id)}
                  name={person.displayName || "Участник"}
                  local={person.id === membership.id}
                  video={false}
                  covered={showingScreen}
                  microphoneEnabled={
                    person.id === membership.id
                      ? media.view.microphoneEnabled
                      : person.microphoneEnabled
                  }
                  role={person.role}
                  reconnecting={connectionProblem}
                />
              ))}
            </div>
          </div>
        )}
        <p className="field-hint">
          После переподключения вкладки устройства автоматически не включаются.
          При ошибке ICE проверьте доступность медиа-портов и настройку
          STUN/TURN.
        </p>
      </div>
    </section>
  );
}
