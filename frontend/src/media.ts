import { MicrophoneGain } from "./microphoneGain";
import { volumePercent } from "./prejoinDevices";
import type { ClientRealtimeType } from "./realtime";
import type { RealtimeEvent } from "./types";
import { summarizeRtcStats, type RtcCounters } from "./mediaDiagnostics";
import { isDesktopBuild } from "./platform/build";
import {
  captureErrorMessage,
  capturePermissionMessage,
  screenCaptureErrorMessage,
} from "./prejoinDevices";
import type { DesktopRuntimeInfo } from "./platform/desktop-contracts";
import {
  captureWithDeviceFallback,
  inputTrackConstraints,
} from "./mediaDevices";

/**
 * MediaSource различает микрофон, камеру, экран и звук экрана при публикации медиа.
 *
 */
export type MediaSource =
  "microphone" | "camera" | "video/screen" | "audio/screen";
/**
 * MediaPolicy описывает ограничения источников медиа, которые клиент применяет после серверной модерации.
 *
 * @params:
 *   - version — версия изменения или протокола.
 *   - microphoneBlocked — серверный запрет микрофона.
 *   - cameraBlocked — серверный запрет камеры.
 *   - screenBlocked — серверный запрет экрана.
 */
export interface MediaPolicy {
  version?: number;
  microphoneBlocked?: boolean;
  cameraBlocked?: boolean;
  screenBlocked?: boolean;
}

export interface MediaStartOptions {
  microphoneVolume?: number;
  audioInputId?: string;
  videoInputId?: string;
  microphoneEnabled?: boolean;
  cameraEnabled?: boolean;
  noiseSuppression?: boolean;
  hideParticipantVideo?: boolean;
}
/**
 * MediaTrack связывает дорожку с серверным участником, источником и физическим подключением.
 *
 * @params:
 *   - id — идентификатор ресурса или конференции данного запроса.
 *   - streamId — поле или операция этого контракта.
 *   - mediaPeerId — поле или операция этого контракта.
 *   - participantId — идентификатор членства целевого участника.
 *   - kind — поле или операция этого контракта.
 *   - source — семантический источник медиа: микрофон, камера либо экран.
 */
export interface MediaTrack {
  id: string;
  streamId: string;
  mediaPeerId: string;
  participantId: string;
  kind: "audio" | "video";
  source: MediaSource;
}
/**
 * RemoteMedia собирает удалённые потоки и источники одного физического подключения.
 *
 * @params:
 *   - id — идентификатор ресурса или конференции данного запроса.
 *   - mediaPeerId — поле или операция этого контракта.
 *   - participantId — идентификатор членства целевого участника.
 *   - stream — поле или операция этого контракта.
 *   - kinds — поле или операция этого контракта.
 *   - screen — поле или операция этого контракта.
 */
export interface RemoteMedia {
  id: string;
  mediaPeerId: string;
  participantId: string;
  stream: MediaStream;
  kinds: string[];
  screen: boolean;
}
/**
 * MediaView описывает отображаемый снимок состояния медиа, устройств, потоков и ошибок.
 *
 * @params:
 *   - active — поле или операция этого контракта.
 *   - status — HTTP-статус либо состояние встречи.
 *   - localStream — поле или операция этого контракта.
 *   - canUseRelay — разрешён ручной переход на предоставленный сервером TURN.
 *   - localScreen — поле или операция этого контракта.
 *   - microphoneEnabled — признак включённого микрофона.
 *   - cameraEnabled — признак включённой камеры.
 *   - screenSharing — признак демонстрации экрана.
 *   - controlBusy — поле или операция этого контракта.
 *   - remoteStreams — поле или операция этого контракта.
 *   - mediaPeerId — поле или операция этого контракта.
 *   - workerId — поле или операция этого контракта.
 *   - connectionState — поле или операция этого контракта.
 *   - iceState — поле или операция этого контракта.
 *   - negotiationState — поле или операция этого контракта.
 *   - error — пойманная ошибка API или сети.
 */
export interface MediaView {
  canUseRelay: boolean;
  recoveringRelay: boolean;
  active: boolean;
  status: string;
  localStream: MediaStream | null;
  localScreen: MediaStream | null;
  microphoneEnabled: boolean;
  cameraEnabled: boolean;
  screenSharing: boolean;
  controlBusy: boolean;
  remoteStreams: RemoteMedia[];
  mediaPeerId: string;
  workerId: string;
  connectionState: string;
  iceState: string;
  negotiationState: string;
  error: string | null;
}
/**
 * Send задаёт контракт отправки разрешённой сигнализации физического соединения.
 *
 */
type Send =
  /**
   * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
   *
   * @args
   *   - type (ClientRealtimeType) — машинный тип события.
   *   - data (unknown) — нагрузка события, проверяемая перед чтением.
   *
   * @returns string — результат указанного контракта; реализация предоставляется вызывающим компонентом.
   */ (type: ClientRealtimeType, data: unknown) => string;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * initial создаёт исходный снимок медиа без соединения и захваченных устройств.
 *
 *
 * @returns MediaView — новое исходное состояние без активного подключения.
 */
const initial = (): MediaView => ({
  canUseRelay: false,
  recoveringRelay: false,
  active: false,
  status: "Камера и микрофон выключены",
  localStream: null,
  localScreen: null,
  microphoneEnabled: false,
  cameraEnabled: false,
  screenSharing: false,
  controlBusy: false,
  remoteStreams: [],
  mediaPeerId: "",
  workerId: "",
  connectionState: "new",
  iceState: "new",
  negotiationState: "stable",
  error: null,
});
/**
 * record проверяет, является ли неизвестная нагрузка обычным объектом для дальнейшего чтения полей.
 *
 * @args
 *   - value (unknown) — значение для проверки, преобразования или отображения.
 *
 * @returns Record<string, unknown> | null — true для обычного ненулевого объекта и false для остальных значений.
 */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
/**
 * tracks проверяет и нормализует описания медиа-дорожек входящего события.
 *
 * @args
 *   - value (unknown) — значение для проверки, преобразования или отображения.
 *
 * @returns MediaTrack[] | null — набор элементов указанного типа, полученных описанной операцией.
 */
function tracks(value: unknown): MediaTrack[] | null {
  if (!Array.isArray(value) || value.length > 128) return null;
  const result: MediaTrack[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    const t = record(item);
    if (
      !t ||
      typeof t.id !== "string" ||
      !uuid.test(t.id) ||
      ids.has(t.id) ||
      typeof t.mediaPeerId !== "string" ||
      !uuid.test(t.mediaPeerId) ||
      t.streamId !==
        (String(t.source).endsWith("/screen")
          ? `${t.mediaPeerId}-screen`
          : t.mediaPeerId) ||
      typeof t.participantId !== "string" ||
      !uuid.test(t.participantId) ||
      !(
        (t.kind === "audio" &&
          (t.source === "microphone" || t.source === "audio/screen")) ||
        (t.kind === "video" &&
          (t.source === "camera" || t.source === "video/screen"))
      )
    )
      return null;
    ids.add(t.id);
    result.push(t as unknown as MediaTrack);
  }
  return result;
}
/**
 * videoCapture проверяет предложенный профиль захвата видео перед применением к устройству.
 *
 * @args
 *   - value (unknown) — значение для проверки, преобразования или отображения.
 *
 * @returns объект с данными, собранными в текущей операции.
 */
function videoCapture(value: unknown) {
  if (value === undefined)
    return { maxWidth: 1280, maxHeight: 720, maxFrameRate: 30 };
  const target = record(value);
  if (
    !target ||
    !Number.isInteger(target.maxWidth) ||
    Number(target.maxWidth) < 1 ||
    Number(target.maxWidth) > 1280 ||
    !Number.isInteger(target.maxHeight) ||
    Number(target.maxHeight) < 1 ||
    Number(target.maxHeight) > 720 ||
    !Number.isInteger(target.maxFrameRate) ||
    Number(target.maxFrameRate) < 1 ||
    Number(target.maxFrameRate) > 30
  )
    throw new Error("invalid_video_capture");
  return {
    maxWidth: Number(target.maxWidth),
    maxHeight: Number(target.maxHeight),
    maxFrameRate: Number(target.maxFrameRate),
  };
}

// Один контроллер соответствует одному соединению этапа 2 и одному серверному MediaPeer.
// Конструктор не запрашивает разрешения и не начинает захват автоматически.
/**
 * ConferenceMediaClient управляет физическим WebRTC-соединением, захватом устройств, экраном и последовательным согласованием SDP.
 *
 * @params:
 *   - view — раздел будущих, активных или прошедших встреч.
 *   - disposed — поле или операция этого контракта.
 *   - started — поле или операция этого контракта.
 *   - pc — поле или операция этого контракта.
 *   - local — поле или операция этого контракта.
 *   - screen — поле или операция этого контракта.
 *   - policy — актуальные ограничения модерации источников.
 *   - capture — поле или операция этого контракта.
 *   - sources — поле или операция этого контракта.
 *   - localRevision — поле или операция этого контракта.
 *   - preferredInputs — поле или операция этого контракта.
 *   - answeredLocalRevision — поле или операция этого контракта.
 *   - joinedRequest — поле или операция этого контракта.
 *   - negotiation — поле или операция этого контракта.
 *   - wantedRevision — поле или операция этого контракта.
 *   - answeredRevision — поле или операция этого контракта.
 *   - catalog — поле или операция этого контракта.
 *   - ownPublished — поле или операция этого контракта.
 *   - catalogRevision — поле или операция этого контракта.
 *   - received — поле или операция этого контракта.
 *   - streams — поле или операция этого контракта.
 *   - remoteICE — поле или операция этого контракта.
 *   - localICE — поле или операция этого контракта.
 *   - remoteDescriptionReady — поле или операция этого контракта.
 *   - hasSentOffer — поле или операция этого контракта.
 *   - readyRequests — поле или операция этого контракта.
 *   - queue — поле или операция этого контракта.
 *   - timer — поле или операция этого контракта.
 *   - disconnectedTimer — поле или операция этого контракта.
 *   - constructor — создаёт экземпляр класса с переданными параметрами.
 *   - snapshot — поле или операция этого контракта.
 *   - update — поле или операция этого контракта.
 *   - deadline — поле или операция этого контракта.
 *   - fail — поле или операция этого контракта.
 *   - stop — поле или операция этого контракта.
 *   - start — поле или операция этого контракта.
 *   - watchTrack — поле или операция этого контракта.
 *   - refreshLocal — поле или операция этого контракта.
 *   - mutate — поле или операция этого контракта.
 *   - replaceSource — поле или операция этого контракта.
 *   - setPolicy — поле или операция этого контракта.
 *   - changeSource — поле или операция этого контракта.
 *   - startScreen — поле или операция этого контракта.
 *   - stopScreen — поле или операция этого контракта.
 *   - handle — поле или операция этого контракта.
 *   - process — поле или операция этого контракта.
 *   - createPeer — поле или операция этого контракта.
 *   - sendICE — поле или операция этого контракта.
 *   - offer — поле или операция этого контракта.
 *   - syncRemoteStreams — поле или операция этого контракта.
 */
export class ConferenceMediaClient {
  private view = initial();
  private disposed = false;
  private started = false;
  private pc: RTCPeerConnection | null = null;
  private lastStatsCounters: RtcCounters | null = null;
  private local: MediaStream | null = null;
  private screen: MediaStream | null = null;
  // Tracks returned by capture belong to us even while replaceTrack is pending.
  private pendingCapture = new Map<MediaStreamTrack, MediaSource>();
  private screenRevision = 0;
  // Unblocking an input must not revive consent requested before a revocation.
  private inputRevision = { microphone: 0, camera: 0 };
  private policy: MediaPolicy = {};
  private capture = videoCapture(undefined);
  private sources = new Map<
    MediaSource,
    {
      sender: RTCRtpSender;
      transceiver: RTCRtpTransceiver;
      track: MediaStreamTrack | null;
    }
  >();
  private localRevision = 0;
  private preferredInputs = new Map<MediaSource, string>();
  private noiseSuppression = true;
  private microphoneVolume = 100;
  private microphoneGain: MicrophoneGain | null = null;
  private pendingMicrophoneGain: MicrophoneGain | null = null;
  private receiveVideo = true;
  private configuredInputs = new Map<MediaSource, string>();
  private answeredLocalRevision = -1;
  private joinedRequest = "";
  private acceptedPeerId = "";
  private negotiation: {
    id: string;
    request: string;
    revision: number;
    localRevision: number;
  } | null = null;
  private wantedRevision = 0;
  private answeredRevision = -1;
  private catalog: MediaTrack[] = [];
  private ownPublished = new Map<string, MediaTrack>();
  private catalogRevision = -1;
  // Заранее выделенный приёмник браузера может сохранить свой ID дорожки. ID потока из SDP msid
  // и вид дорожки связывают её с каноническими метаданными публикации воркера.
  private received = new Map<
    string,
    { track: MediaStreamTrack; streamIds: string[] }
  >();
  private streams = new Map<string, MediaStream>();
  private remoteICE: (RTCIceCandidateInit | null)[] = [];
  private localICE: (RTCIceCandidateInit | null)[] = [];
  private remoteDescriptionReady = false;
  private hasSentOffer = false;
  private readyRequests = new Map<string, ReturnType<typeof setTimeout>>();
  private queue = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private disconnectedTimer?: ReturnType<typeof setTimeout>;
  private policyRequest?: AbortController;
  private relayOnly = false;
  private usingRelay = false;
  private turnExpiresAt = 0;
  private previousLease = 0;
  private previousPeer = "";
  private rejoining = false;
  private verifySubscriptions = false;
  private subscriptionTimer?: ReturnType<typeof setTimeout>;

  /**
   * constructor связывает отправку команд с обработчиком изменения состояния медиа.
   *
   * @args
   *   - send (Send) — входное значение send текущего шага обработки.
   *   - onChange ((view: MediaView) => void) — обработчик изменения управляемого значения.
   *
   * @returns инициализированный экземпляр текущего класса.
   */
  constructor(
    private send: Send,
    private onChange: /**
     * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
     *
     * @args
     *   - view (MediaView) — раздел будущих, активных или прошедших встреч.
     *
     * @returns void — значение не возвращается; функция выполняет описанные действия.
     */ (view: MediaView) => void,
    private platform?: DesktopRuntimeInfo["platform"],
    private loadIcePolicy?: (
      signal: AbortSignal,
    ) => Promise<{ iceTransportPolicy?: RTCIceTransportPolicy }>,
  ) {}

  /**
   * snapshot возвращает текущий снимок состояния медиа для отображения интерфейса.
   *
   *
   * @returns текущий снимок состояния медиа, потоков и устройств.
   */
  snapshot() {
    return this.view;
  }

  /** Читает только разрешённые агрегаты текущего соединения, не раскрывая исходную статистику. */
  async diagnostics() {
    const pc = this.pc;
    if (this.disposed || !pc || typeof pc.getStats !== "function") return null;
    const report = await pc.getStats();
    if (this.disposed || this.pc !== pc) return null;
    const sample = summarizeRtcStats(report, this.lastStatsCounters);
    this.lastStatsCounters = sample.counters;
    return sample.summary;
  }
  /**
   * update объединяет изменение со снимком медиа и уведомляет подписчика состояния.
   *
   * @args
   *   - patch (Partial<MediaView>) — частичное изменение снимка медиа.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private update(patch: Partial<MediaView>) {
    this.view = { ...this.view, ...patch };
    this.onChange(this.view);
  }
  /**
   * deadline ограничивает ожидание согласования таймером и выводит понятную ошибку по истечении срока.
   *
   * @args
   *   - message (string) — понятный текст ошибки или сообщение операции.
   *   - ms — длительность ожидания в миллисекундах (по умолчанию 15000).
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private deadline(message: string, ms = 15000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      /**
       * Обработчик setTimeout выполняет отложенную либо периодическую часть операции.
       *
       *
       * @returns следующее состояние, рассчитанное из предыдущего значения.
       */ () => this.fail(message),
      ms,
    );
  }
  /**
   * fail фиксирует ошибку медиа и обновляет отображаемое состояние клиента.
   *
   * @args
   *   - message (string) — понятный текст ошибки или сообщение операции.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private fail(message: string) {
    if (this.disposed) return;
    this.stop();
    this.update({ status: "Медиасвязь остановлена", error: message });
  }
  /**
   * stop закрывает WebRTC, останавливает принадлежащие клиенту дорожки и очищает таймеры и состояние.
   *
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  stop() {
    if (this.disposed) return;
    this.disposed = true;
    this.microphoneGain?.dispose();
    this.pendingMicrophoneGain?.dispose();
    this.microphoneGain = this.pendingMicrophoneGain = null;
    this.screenRevision++;
    this.policyRequest?.abort();
    const mediaPeerId = this.view.mediaPeerId || this.acceptedPeerId;
    if (mediaPeerId || this.joinedRequest) {
      try {
        this.send("media.leave", mediaPeerId ? { mediaPeerId } : {});
      } catch {
        /* Очистка WS также закрывает медиа-соединение на воркере. */
      }
    }
    const tracks = new Set([
      ...(this.local?.getTracks() || []),
      ...(this.screen?.getTracks() || []),
      ...this.pendingCapture.keys(),
      ...Array.from(this.sources.values(), (slot) => slot.track).filter(
        (track): track is MediaStreamTrack => !!track,
      ),
    ]);
    this.closePeer();
    for (const track of tracks) {
      track.onended = null;
      track.stop();
    }
    this.local = null;
    this.screen = null;
    this.pendingCapture.clear();
    this.update({
      canUseRelay: false,
      recoveringRelay: false,
      active: false,
      localStream: null,
      localScreen: null,
      microphoneEnabled: false,
      cameraEnabled: false,
      screenSharing: false,
      controlBusy: false,
      remoteStreams: [],
      status: "Камера и микрофон выключены",
      connectionState: "closed",
      iceState: "closed",
    });
  }

  // The media peer belongs to a WS session. Replacing it must never leave the
  // conference, recapture devices, or reactivate a previously stopped track.
  private closePeer() {
    clearTimeout(this.subscriptionTimer);
    clearTimeout(this.timer);
    clearTimeout(this.disconnectedTimer);
    for (const timer of this.readyRequests.values()) clearTimeout(timer);
    this.readyRequests.clear();
    const tracks = new Set([
      ...Array.from(this.received.values(), (entry) => entry.track),
      ...(this.pc?.getReceivers().map((receiver) => receiver.track) || []),
    ]);
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onsignalingstatechange = null;
      this.pc.close();
    }
    this.pc = null;
    for (const track of tracks) {
      track.onended = null;
      track.stop();
    }
    this.lastStatsCounters = null;
    this.sources.clear();
    this.received.clear();
    this.ownPublished.clear();
    this.streams.clear();
    this.catalog = [];
    this.catalogRevision = -1;
    this.answeredRevision = -1;
    this.answeredLocalRevision = -1;
    this.localRevision = this.wantedRevision = 0;
    this.remoteICE = [];
    this.localICE = [];
    this.hasSentOffer = this.remoteDescriptionReady = false;
    this.negotiation = null;
    this.acceptedPeerId = "";
    this.usingRelay = false;
  }

  switchToRelay() {
    if (this.view.canUseRelay) this.rejoinRelay();
  }

  private retryExpiredRelay() {
    if (this.rejoining) return true;
    if (
      !this.usingRelay ||
      !this.turnExpiresAt ||
      Date.now() < this.turnExpiresAt ||
      this.turnExpiresAt <= this.previousLease ||
      navigator.onLine === false
    )
      return false;
    return this.rejoinRelay();
  }

  // If a publisher leaves between join and the first offer, Pion can report
  // subscriptions but omit every SSRC from subsequent answers. ICE remains
  // connected in this case. Only retry a renewed relay once, after a stable
  // answer and confirmation that no inbound media arrived.
  private checkRenewedSubscriptions() {
    clearTimeout(this.subscriptionTimer);
    const pc = this.pc;
    const missing = () =>
      this.verifySubscriptions &&
      this.pc === pc &&
      !this.disposed &&
      !this.rejoining &&
      !this.negotiation &&
      !this.readyRequests.size &&
      navigator.onLine !== false &&
      pc?.connectionState === "connected" &&
      pc.signalingState === "stable" &&
      pc.remoteDescription?.type === "answer" &&
      !/^a=ssrc:\d+/m.test(pc.remoteDescription.sdp) &&
      !this.view.remoteStreams.length &&
      this.catalog.some(
        (track) =>
          track.mediaPeerId !== this.view.mediaPeerId &&
          (track.kind === "audio" || this.receiveVideo),
      );
    if (!pc || !missing() || typeof pc.getStats !== "function") return;
    this.subscriptionTimer = setTimeout(async () => {
      if (!missing()) return;
      try {
        const stats = await pc.getStats();
        for (const item of stats.values()) {
          if (item.type === "inbound-rtp" && item.packetsReceived > 0) return;
        }
        if (missing()) this.rejoinRelay(true);
      } catch {
        // Missing diagnostics alone are not evidence of a broken subscription.
      }
    }, 2000);
  }

  private rejoinRelay(repair = false) {
    const pc = this.pc;
    if (
      !pc ||
      this.rejoining ||
      this.disposed ||
      this.view.controlBusy ||
      this.pendingCapture.size
    )
      return false;
    this.verifySubscriptions = !repair;
    this.rejoining = true;
    this.update({
      canUseRelay: false,
      controlBusy: true,
      recoveringRelay: true,
    });
    this.queue = this.queue
      .then(() => {
        if (this.disposed || this.pc !== pc) return;
        this.previousPeer = this.view.mediaPeerId;
        if (this.usingRelay) this.previousLease = this.turnExpiresAt;
        this.relayOnly = true;
        // The pinned SFU watchdog can close a long-lived peer in ICE checking.
        // Issue an ordered leave/join on the same socket for fresh worker credentials.
        this.send("media.leave", { mediaPeerId: this.previousPeer });
        this.closePeer();
        this.update({
          mediaPeerId: "",
          connectionState: "connecting",
          iceState: "checking",
          remoteStreams: [],
          status: "Восстанавливаем медиасвязь…",
        });
        this.joinedRequest = this.send("media.join", {});
        this.deadline(
          "Не удалось восстановить медиасвязь. Подключитесь снова.",
        );
      })
      .catch(() =>
        this.fail("Не удалось восстановить медиасвязь. Подключитесь снова."),
      );
    return true;
  }

  // Older signaling controllers omit both iceTransportPolicy and iceExpiresAt.
  // Read only the policy from the authenticated endpoint, never mix credentials
  // from that endpoint with URLs supplied by a separate media worker.
  private async applyIcePolicy(
    servers: RTCIceServer[],
    policy: unknown,
    expires: unknown,
  ) {
    const turn = servers.filter((s) =>
      [s.urls]
        .flat()
        .some((url) => typeof url === "string" && /^turns?:/i.test(url)),
    );
    const timed = turn
      .map((s) => /^(\d{10}):([a-f0-9-]+)$/i.exec(s.username || ""))
      .find((match) => match && uuid.test(match[2]));
    const expiry =
      typeof expires === "number" &&
      Number.isSafeInteger(expires) &&
      expires > 0
        ? expires
        : Number(timed?.[1] || 0);
    this.turnExpiresAt = turn.length ? expiry * 1000 : 0;
    this.relayOnly ||= policy === "relay";
    if (
      turn.length &&
      policy === undefined &&
      !this.relayOnly &&
      this.loadIcePolicy
    ) {
      const request = (this.policyRequest = new AbortController());
      const timer = setTimeout(() => request.abort(), 4000);
      try {
        const cfg = await this.loadIcePolicy(request.signal);
        this.relayOnly = cfg?.iceTransportPolicy !== "all";
      } catch {
        // Do not leak local candidates when the server policy cannot be verified.
        this.relayOnly = true;
      } finally {
        clearTimeout(timer);
        this.policyRequest = undefined;
      }
    }
    if (this.relayOnly && !turn.length) throw new Error("relay_unavailable");
    return turn.length > 0;
  }

  /**
   * start подготавливает медиа-соединение и при явном разрешении захватывает устройства пользователя.
   *
   * @args
   *   - captureDevices — разрешает первоначальный захват устройств после явного действия пользователя (по умолчанию true).
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  async start(captureDevices = true, options?: MediaStartOptions) {
    if (this.started || this.disposed) return;
    this.started = true;
    this.microphoneVolume = volumePercent(options?.microphoneVolume);
    this.noiseSuppression = options?.noiseSuppression !== false;
    this.receiveVideo = options?.hideParticipantVideo !== true;
    this.configuredInputs.set("microphone", options?.audioInputId || "");
    this.configuredInputs.set("camera", options?.videoInputId || "");
    const revision = { ...this.inputRevision };
    const microphone =
      captureDevices &&
      options?.microphoneEnabled !== false &&
      !this.policy.microphoneBlocked;
    const camera =
      captureDevices &&
      options?.cameraEnabled !== false &&
      !this.policy.cameraBlocked;
    this.update({
      active: true,
      status:
        microphone || camera
          ? "Запрашиваем доступ к выбранным устройствам…"
          : "Подключаем медиасвязь без устройств…",
      error: null,
    });
    try {
      if (options?.audioInputId)
        this.preferredInputs.set("microphone", options.audioInputId);
      if (options?.videoInputId)
        this.preferredInputs.set("camera", options.videoInputId);
      let stream: MediaStream | undefined;
      let captureError: string | null = null;
      if (microphone || camera) {
        const constraints = (preferred: boolean): MediaStreamConstraints => ({
          audio: microphone
            ? inputTrackConstraints(
                "audio",
                preferred ? options?.audioInputId || "" : "",
                this.noiseSuppression,
              )
            : false,
          video: camera
            ? inputTrackConstraints(
                "video",
                preferred ? options?.videoInputId || "" : "",
                this.noiseSuppression,
              )
            : false,
        });
        try {
          if (!navigator.mediaDevices?.getUserMedia)
            throw new Error("secure_context");
          const captured = await captureWithDeviceFallback(
            constraints(true),
            options?.audioInputId || options?.videoInputId
              ? constraints(false)
              : undefined,
            () =>
              !this.disposed &&
              (!microphone ||
                revision.microphone === this.inputRevision.microphone) &&
              (!camera || revision.camera === this.inputRevision.camera),
          );
          // If consent expired, skip fallback capture but keep the receive path.
          stream = captured?.stream;
          if (captured?.usedFallback) {
            this.preferredInputs.delete("microphone");
            this.preferredInputs.delete("camera");
          }
        } catch (error) {
          if (this.disposed) return;
          const info = record(error);
          const name = typeof info?.name === "string" ? info.name : "";
          // A local input failure must not block joining as a receiver.
          captureError =
            error instanceof Error && error.message === "secure_context"
              ? isDesktopBuild
                ? "Захват устройств недоступен. Перезапустите MeetSpace и повторите подключение."
                : "Камера доступна только на HTTPS или localhost. Откройте защищённую страницу."
              : name === "NotAllowedError" || name === "PermissionDeniedError"
                ? capturePermissionMessage(
                    microphone && camera
                      ? "audio-video"
                      : microphone
                        ? "audio"
                        : "video",
                    this.platform,
                  )
                : name === "SecurityError"
                  ? isDesktopBuild
                    ? "Захват устройств недоступен. Перезапустите MeetSpace и проверьте разрешения системы."
                    : "Браузер запретил доступ к устройствам. Откройте страницу по HTTPS или через localhost."
                  : name === "NotFoundError"
                    ? "Камера или микрофон не найдены. Подключите устройства, если хотите передавать звук или видео."
                    : name === "NotReadableError"
                      ? "Не удалось открыть камеру или микрофон. Возможно, устройство отключено или занято другим приложением."
                      : "Не удалось включить локальные устройства. Проверьте подключение и разрешения.";
        }
      }
      stream ??= new MediaStream();
      if (this.disposed) {
        stream.getTracks().forEach(
          /**
           * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
           *
           * @args
           *   - track — дорожка захваченного или удалённого MediaStream.
           *
           * @returns вычисленное значение: track.stop().
           */ (track) => track.stop(),
        );
        return;
      }
      for (const track of stream.getTracks()) {
        const input = track.kind === "audio" ? "microphone" : "camera";
        if (
          this.sourceBlocked(input) ||
          revision[input] !== this.inputRevision[input]
        ) {
          track.stop();
          stream.removeTrack(track);
        }
      }
      this.local = stream;
      for (const track of stream.getTracks())
        this.watchTrack(
          track.kind === "audio" ? "microphone" : "camera",
          track,
        );
      this.update({
        localStream: stream.getTracks().length ? stream : null,
        microphoneEnabled: stream.getTracks().some(
          /**
           * Обработчик some проверяет, соответствует ли текущий элемент условию выборки или поиска.
           *
           * @args
           *   - t — одна дорожка проверяемого медиапотока.
           *
           * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
           */ (t) => t.kind === "audio",
        ),
        cameraEnabled: stream.getTracks().some(
          /**
           * Обработчик some проверяет, соответствует ли текущий элемент условию выборки или поиска.
           *
           * @args
           *   - t — одна дорожка проверяемого медиапотока.
           *
           * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
           */ (t) => t.kind === "video",
        ),
        error: captureError,
        status: "Подключаемся к media-worker…",
      });
      this.deadline(
        "Media-worker не ответил. Проверьте сервис и повторите подключение.",
      );
      this.joinedRequest = this.send("media.join", {});
    } catch {
      this.fail(
        "Не удалось подключиться к медиасервису. Повторите подключение.",
      );
    }
  }

  /**
   * watchTrack следит за завершением захваченной дорожки и согласует отключение её семантического источника.
   *
   * @args
   *   - source (MediaSource) — семантический источник медиа: микрофон, камера либо экран.
   *   - track (MediaStreamTrack) — дорожка захваченного или удалённого MediaStream.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private watchTrack(source: MediaSource, track: MediaStreamTrack) {
    track.onended =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ () => {
        if (this.disposed) return;
        const slot = this.sources.get(source);
        const localInput = source === "microphone" || source === "camera";
        // Capture can end while media.join or camera constraints are pending,
        // before sender slots exist. Do not publish an already ended track.
        if (!slot && localInput && this.local?.getTracks().includes(track)) {
          track.onended = null;
          this.local.removeTrack(track);
          this.update({
            error:
              source === "microphone"
                ? "Микрофон отключён. Подключите устройство и включите микрофон снова."
                : "Камера отключена. Подключите устройство и включите камеру снова.",
          });
          this.refreshLocal();
          return;
        }
        if (
          !slot &&
          source === "video/screen" &&
          this.screen?.getTracks().includes(track)
        ) {
          void this.stopScreen();
          return;
        }
        if (slot?.track !== track) return;
        if (localInput)
          this.update({
            error:
              source === "microphone"
                ? "Микрофон отключён. Подключите устройство и включите микрофон снова."
                : "Камера отключена. Подключите устройство и включите камеру снова.",
          });
        this.refreshLocal();
        for (const publication of this.ownPublished.values()) {
          if (publication.source !== source) continue;
          try {
            this.send("media.unpublish", {
              mediaPeerId: this.view.mediaPeerId,
              trackId: publication.id,
            });
          } catch {
            // A lost signalling connection must not keep another capture alive.
          }
        }
        if (source === "video/screen") void this.stopScreen();
        else
          void this.mutate(
            /**
             * Обработчик mutate выполняет переданный шаг вызова mutate в состоянии связи и WebRTC-медиа.
             *
             *
             * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
             */ async () => {
              if (this.sources.get(source)?.track === track)
                await this.replaceSource(source, null);
            },
          );
      };
  }
  /**
   * refreshLocal обновляет локальные потоки и признаки активных источников для интерфейса.
   *
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private refreshLocal() {
    this.update({
      localStream: this.local?.getTracks().some(
        /**
         * Обработчик some проверяет, соответствует ли текущий элемент условию выборки или поиска.
         *
         * @args
         *   - track — дорожка захваченного или удалённого MediaStream.
         *
         * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
         */ (track) => track.readyState === "live",
      )
        ? this.local
        : null,
      localScreen: this.screen,
      microphoneEnabled:
        (
          this.sources.get("microphone")?.track ||
          (!this.pc ? this.local?.getAudioTracks()[0] : null)
        )?.readyState === "live",
      cameraEnabled:
        (
          this.sources.get("camera")?.track ||
          (!this.pc ? this.local?.getVideoTracks()[0] : null)
        )?.readyState === "live",
      screenSharing:
        (
          this.sources.get("video/screen")?.track ||
          (!this.pc ? this.screen?.getVideoTracks()[0] : null)
        )?.readyState === "live",
    });
  }
  /**
   * mutate сериализует изменение источников медиа, чтобы конкурирующие действия не нарушали порядок согласования.
   *
   * @args
   *   - action (() => Promise<void>) — разрешённое действие управления либо асинхронная операция.
   *
   * @returns вычисленное значение: this.queue.
   */
  private mutate(
    action: /**
     * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
     *
     *
     * @returns Promise<void> — Promise с результатом описанной асинхронной операции; отказ передаётся через отклонение Promise.
     */ () => Promise<void>,
  ) {
    const next = this.queue.then(
      /**
       * Обработчик then выполняет переданный шаг вызова then в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ async () => {
        if (this.disposed) return;
        await action();
        if (this.disposed) return;
        this.refreshLocal();
        this.localRevision++;
        await this.offer();
      },
    );
    this.queue = next.catch(
      /**
       * Обработчик next.catch обрабатывает отказ асинхронной операции в соответствии с текущим состоянием интерфейса.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ () => {
        if (!this.disposed)
          this.update({
            error:
              "Не удалось изменить медиапоток. Повторите действие или переподключитесь.",
          });
      },
    );
    return this.queue;
  }
  /**
   * replaceSource заменяет или отключает дорожку конкретного источника через соответствующий RTCRtpSender.
   *
   * @args
   *   - source (MediaSource) — семантический источник медиа: микрофон, камера либо экран.
   *   - track (MediaStreamTrack | null) — дорожка захваченного или удалённого MediaStream.
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  /** Applies account settings without enabling a muted microphone or camera. */
  configure(options: MediaStartOptions) {
    if (!this.disposed && options.microphoneVolume !== undefined) {
      this.microphoneVolume = volumePercent(options.microphoneVolume);
      this.microphoneGain?.setVolume(this.microphoneVolume);
      this.pendingMicrophoneGain?.setVolume(this.microphoneVolume);
    }
    if (this.disposed || !this.pc || this.view.controlBusy) return;
    if (this.noiseSuppression !== (options.noiseSuppression !== false)) {
      this.noiseSuppression = options.noiseSuppression !== false;
      const track = this.sources.get("microphone")?.track;
      void track
        ?.applyConstraints({ noiseSuppression: this.noiseSuppression })
        .catch(() => {
          if (!this.disposed)
            this.update({
              error:
                "Не удалось изменить шумоподавление. Проверьте настройки микрофона.",
            });
        });
    }
    if (this.receiveVideo !== !options.hideParticipantVideo) {
      this.receiveVideo = !options.hideParticipantVideo;
      // Preserve transceivers and publications. The SFU pauses forwarding by
      // the negotiated receive preference instead of stopping WebRTC receivers.
      void this.mutate(async () => {});
    }
    for (const [source, id] of [
      ["microphone", options.audioInputId],
      ["camera", options.videoInputId],
    ] as const) {
      if (id === undefined || (this.configuredInputs.get(source) || "") === id)
        continue;
      // Save before acquiring: an unavailable preferred device must not cause a retry loop.
      this.configuredInputs.set(source, id);
      this.preferredInputs.set(source, id);
      if (this.sources.get(source)?.track?.readyState === "live") {
        void this.changeSource(source, true, id);
        return; // controlBusy changing back to false applies the next selection.
      }
    }
  }

  /** Release hardware immediately; sender renegotiation remains serialized. */
  private stopCapturedSources(sources: MediaSource[]) {
    if (sources.includes("microphone")) {
      this.microphoneGain?.dispose();
      this.pendingMicrophoneGain?.dispose();
      this.microphoneGain = this.pendingMicrophoneGain = null;
    }
    const tracks = new Set<MediaStreamTrack>();
    for (const source of sources) {
      const stream = source.endsWith("/screen") ? this.screen : this.local;
      const kind =
        source === "microphone" || source === "audio/screen"
          ? "audio"
          : "video";
      const track = this.sources.get(source)?.track;
      if (track) tracks.add(track);
      // Before media.joined there are no sender slots yet.
      else
        for (const candidate of stream?.getTracks() || [])
          if (candidate.kind === kind) tracks.add(candidate);
    }
    for (const [track, source] of this.pendingCapture) {
      if (sources.includes(source)) tracks.add(track);
    }
    for (const track of tracks) {
      track.onended = null;
      track.stop();
    }
    if (!this.pc && sources.includes("video/screen")) this.screen = null;
    if (tracks.size) this.refreshLocal();
    return tracks.size > 0;
  }

  private sourceBlocked(source: MediaSource) {
    return source === "microphone"
      ? !!this.policy.microphoneBlocked
      : source === "camera"
        ? !!this.policy.cameraBlocked
        : !!(
            this.policy.screenBlocked ||
            this.policy.cameraBlocked ||
            (source === "audio/screen" && this.policy.microphoneBlocked)
          );
  }

  private async replaceSource(
    source: MediaSource,
    track: MediaStreamTrack | null,
  ) {
    const slot = this.sources.get(source);
    if (!slot || this.disposed) {
      track?.stop();
      return;
    }
    const previous = slot.track;
    let nextGain: MicrophoneGain | null = null;
    try {
      if (source === "microphone" && track) {
        nextGain = new MicrophoneGain(track, this.microphoneVolume);
        this.pendingMicrophoneGain = nextGain;
        await nextGain.ready();
      }
      if (
        this.disposed ||
        (track && (track.readyState === "ended" || this.sourceBlocked(source)))
      ) {
        nextGain?.dispose();
        track?.stop();
        return;
      }
      await slot.sender.replaceTrack(nextGain?.track || track);
    } catch (error) {
      nextGain?.dispose();
      throw error;
    } finally {
      if (this.pendingMicrophoneGain === nextGain)
        this.pendingMicrophoneGain = null;
    }
    if (source === "microphone") {
      this.microphoneGain?.dispose();
      this.microphoneGain = this.disposed ? null : nextGain;
    }
    if (this.disposed) nextGain?.dispose();
    if (this.disposed) {
      track?.stop();
      return;
    }
    const stream = source.endsWith("/screen") ? this.screen : this.local;
    if (previous) {
      previous.onended = null;
      stream?.removeTrack(previous);
      previous.stop();
    }
    // Hardware can disappear or moderation can revoke it while the browser's
    // sender operation is pending. Neither may install an ended publication.
    if (track && (this.sourceBlocked(source) || track.readyState === "ended")) {
      const ended = track.readyState === "ended" && !this.sourceBlocked(source);
      this.stopCapturedSources(
        source === "video/screen" ? ["video/screen", "audio/screen"] : [source],
      );
      track.stop();
      track = null;
      slot.track = null;
      slot.transceiver.direction = "recvonly";
      if (ended)
        this.update({
          error:
            source === "microphone"
              ? "Микрофон отключён. Подключите устройство и включите микрофон снова."
              : source === "camera"
                ? "Камера отключена. Подключите устройство и включите камеру снова."
                : source === "audio/screen" &&
                    this.sources.get("video/screen")?.track?.readyState ===
                      "live"
                  ? "Передача звука компьютера остановлена. Изображение продолжает передаваться."
                  : "Захват экрана завершён. Начните демонстрацию снова, когда будете готовы.",
        });
      await slot.sender.replaceTrack(null);
      if (this.disposed) return;
    }
    slot.track = track;
    slot.transceiver.direction = track ? "sendrecv" : "recvonly";
    if (track) {
      if (!stream?.getTracks().includes(track)) stream?.addTrack(track);
      this.watchTrack(source, track);
    }
  }
  /**
   * setPolicy применяет текущие ограничения модерации к локальным устройствам и экрану.
   *
   * @args
   *   - policy (MediaPolicy) — актуальные ограничения модерации источников.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  setPolicy(policy: MediaPolicy) {
    // Запоздалый ответ со списком участников не должен отменять более новое ограничение реального времени.
    if ((policy.version ?? 0) < (this.policy.version ?? 0)) return;
    this.policy = { ...policy };
    if (this.disposed) return;
    if (policy.screenBlocked || policy.cameraBlocked) this.screenRevision++;
    if (policy.microphoneBlocked) this.inputRevision.microphone++;
    if (policy.cameraBlocked) this.inputRevision.camera++;
    const blocked: MediaSource[] = [];
    if (policy.microphoneBlocked) blocked.push("microphone", "audio/screen");
    if (policy.cameraBlocked) blocked.push("camera");
    if (policy.screenBlocked || policy.cameraBlocked)
      blocked.push("video/screen", "audio/screen");
    this.stopCapturedSources(blocked);
    if (!this.pc) return;
    if (blocked.some((source) => this.sources.get(source)?.track))
      void this.mutate(
        /**
         * Обработчик mutate выполняет переданный шаг вызова mutate в состоянии связи и WebRTC-медиа.
         *
         *
         * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ async () => {
          for (const source of blocked) await this.replaceSource(source, null);
          if (policy.screenBlocked || policy.cameraBlocked) this.screen = null;
        },
      );
  }
  /**
   * changeSource включает, отключает или меняет устройство конкретного разрешённого источника медиа.
   *
   * @args
   *   - source ("microphone" | "camera") — семантический источник медиа: микрофон, камера либо экран.
   *   - enabled (boolean) — разрешает выполнение запроса или подключение при выполненных условиях доступа.
   *   - deviceId (string) — идентификатор выбранного пользователем устройства (необязательный параметр).
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  async changeSource(
    source: "microphone" | "camera",
    enabled: boolean,
    deviceId?: string,
  ) {
    if (!enabled && this.rejoining && !this.disposed) {
      this.stopCapturedSources([source]);
      return;
    }
    if (this.disposed || !this.pc || this.view.controlBusy) return;
    if (deviceId !== undefined) this.configuredInputs.set(source, deviceId);
    deviceId =
      deviceId === undefined ? this.preferredInputs.get(source) : deviceId;
    if (
      enabled &&
      (source === "microphone"
        ? this.policy.microphoneBlocked
        : this.policy.cameraBlocked)
    ) {
      this.update({
        error: "Организатор запретил включение этого устройства.",
      });
      return;
    }
    this.update({ controlBusy: true, error: null });
    const revision = this.inputRevision[source];
    const current = () =>
      !this.disposed &&
      !this.sourceBlocked(source) &&
      revision === this.inputRevision[source];
    if (!enabled) this.stopCapturedSources([source]);
    let captured: MediaStream | null = null;
    try {
      const constraints = (selected?: string): MediaStreamConstraints => ({
        audio:
          source === "microphone"
            ? inputTrackConstraints(
                "audio",
                selected || "",
                this.noiseSuppression,
              )
            : false,
        video:
          source === "camera"
            ? inputTrackConstraints(
                "video",
                selected || "",
                this.noiseSuppression,
                this.capture,
              )
            : false,
      });
      if (enabled) {
        const result = await captureWithDeviceFallback(
          constraints(deviceId),
          deviceId ? constraints() : undefined,
          current,
        );
        if (!result) return;
        captured = result.stream;
        if (result.usedFallback) {
          deviceId = undefined;
          this.preferredInputs.delete(source);
        }
      }
      if (this.disposed || (enabled && !current())) {
        captured?.getTracks().forEach(
          /**
           * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
           *
           * @args
           *   - track — дорожка захваченного или удалённого MediaStream.
           *
           * @returns вычисленное значение: track.stop().
           */ (track) => track.stop(),
        );
        return;
      }
      const track =
        captured?.getTracks().find(
          /**
           * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
           *
           * @args
           *   - t — одна дорожка проверяемого медиапотока.
           *
           * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
           */
          (t) => t.kind === (source === "microphone" ? "audio" : "video"),
        ) || null;
      if (enabled && !track) throw new Error("missing_track");
      for (const owned of captured?.getTracks() || [])
        this.pendingCapture.set(owned, source);
      await this.mutate(
        /**
         * Обработчик mutate выполняет переданный шаг вызова mutate в состоянии связи и WebRTC-медиа.
         *
         *
         * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ async () => {
          if (enabled && !current()) {
            track?.stop();
            return;
          }
          await this.replaceSource(source, track);
          if (track && deviceId) this.preferredInputs.set(source, deviceId);
          else if (track) this.preferredInputs.delete(source);
        },
      );
    } catch (error) {
      captured?.getTracks().forEach(
        /**
         * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
         *
         * @args
         *   - track — дорожка захваченного или удалённого MediaStream.
         *
         * @returns вычисленное значение: track.stop().
         */ (track) => track.stop(),
      );
      if (!this.disposed)
        this.update({
          error: captureErrorMessage(
            error,
            source === "microphone" ? "audio" : "video",
            this.platform,
          ),
        });
    } finally {
      for (const track of captured?.getTracks() || []) {
        this.pendingCapture.delete(track);
        if (this.sources.get(source)?.track !== track) track.stop();
      }
      if (!this.disposed) this.update({ controlBusy: false });
    }
  }
  /**
   * startScreen по действию пользователя запрашивает демонстрацию экрана и публикует разрешённые дорожки.
   *
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  async startScreen() {
    if (this.disposed || !this.pc || this.view.controlBusy) return;
    const replacing = this.view.screenSharing;
    if (this.policy.screenBlocked || this.policy.cameraBlocked) {
      this.update({
        error:
          "Организатор остановил демонстрацию экрана. Дождитесь разрешения.",
      });
      return;
    }
    this.update({ controlBusy: true, error: null });
    const revision = ++this.screenRevision;
    const audioRevision = this.inputRevision.microphone;
    const current = () =>
      !this.disposed &&
      revision === this.screenRevision &&
      !this.policy.screenBlocked &&
      !this.policy.cameraBlocked;
    const superseded = Symbol();
    let stream: MediaStream | null = null;
    try {
      if (typeof navigator.mediaDevices?.getDisplayMedia !== "function")
        throw new DOMException(
          "display_capture_unavailable",
          "NotSupportedError",
        );
      // Прямой вызов из обработчика кнопки сохраняет кратковременную активацию пользователя.
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15, max: 30 } },
        audio: !this.policy.microphoneBlocked,
      });
      if (!current()) {
        stream.getTracks().forEach(
          /**
           * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
           *
           * @args
           *   - t — одна дорожка проверяемого медиапотока.
           *
           * @returns вычисленное значение: t.stop().
           */ (t) => t.stop(),
        );
        return;
      }
      if (
        this.policy.microphoneBlocked ||
        audioRevision !== this.inputRevision.microphone
      )
        for (const track of stream.getAudioTracks()) {
          track.stop();
          stream.removeTrack(track);
        }
      const captured = stream;
      for (const owned of stream.getTracks())
        this.pendingCapture.set(
          owned,
          owned.kind === "audio" ? "audio/screen" : "video/screen",
        );
      await this.mutate(
        /**
         * Обработчик mutate выполняет переданный шаг вызова mutate в состоянии связи и WebRTC-медиа.
         *
         *
         * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ async () => {
          if (!current()) {
            captured.getTracks().forEach(
              /**
               * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
               *
               * @args
               *   - t — одна дорожка проверяемого медиапотока.
               *
               * @returns вычисленное значение: t.stop().
               */ (t) => t.stop(),
            );
            return;
          }
          if (replacing) {
            await this.switchScreenSource(
              captured,
              current,
              () =>
                !this.policy.microphoneBlocked &&
                audioRevision === this.inputRevision.microphone,
            );
            return;
          }
          try {
            this.screen = new MediaStream();
            const video = captured.getTracks().find(
              /**
               * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
               *
               * @args
               *   - t — одна дорожка проверяемого медиапотока.
               *
               * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
               */ (t) => t.kind === "video",
            );
            if (!video) throw new Error("missing_screen");
            await this.replaceSource("video/screen", video);
            if (
              !current() ||
              this.sources.get("video/screen")?.track?.readyState !== "live"
            )
              throw superseded;
            await this.replaceSource(
              "audio/screen",
              this.policy.microphoneBlocked ||
                audioRevision !== this.inputRevision.microphone
                ? null
                : captured.getTracks().find(
                    /**
                     * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
                     *
                     * @args
                     *   - t — одна дорожка проверяемого медиапотока.
                     *
                     * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
                     */ (t) => t.kind === "audio",
                  ) || null,
            );
            if (!current()) throw superseded;
          } catch (error) {
            // Второй отправитель может отказать после того, как первый уже принял захват.
            // Останавливаем физический захват, даже если сам откат завершился ошибкой.
            captured.getTracks().forEach(
              /**
               * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
               *
               * @args
               *   - track — дорожка захваченного или удалённого MediaStream.
               *
               * @returns вычисленное значение: track.stop().
               */ (track) => track.stop(),
            );
            for (const source of [
              "video/screen",
              "audio/screen",
            ] as MediaSource[]) {
              const slot = this.sources.get(source);
              if (!slot) continue;
              slot.track = null;
              slot.transceiver.direction = "recvonly";
              await slot.sender.replaceTrack(null).catch(
                /**
                 * Обработчик catch выполняет переданный шаг вызова catch в состоянии связи и WebRTC-медиа.
                 *
                 *
                 * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
                 */ () => {},
              );
            }
            this.screen = null;
            this.refreshLocal();
            if (error === superseded) return;
            this.localRevision++;
            await this.offer();
            throw error;
          }
        },
      );
      if (this.disposed)
        captured.getTracks().forEach(
          /**
           * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
           *
           * @args
           *   - t — одна дорожка проверяемого медиапотока.
           *
           * @returns вычисленное значение: t.stop().
           */ (t) => t.stop(),
        );
    } catch (error) {
      stream?.getTracks().forEach(
        /**
         * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
         *
         * @args
         *   - t — одна дорожка проверяемого медиапотока.
         *
         * @returns вычисленное значение: t.stop().
         */ (t) => t.stop(),
      );
      const cancelled =
        error &&
        typeof error === "object" &&
        "name" in error &&
        (error.name === "NotAllowedError" ||
          error.name === "PermissionDeniedError");
      // Cancellation must not interrupt or add an error to the ongoing share.
      // A confirmed native permission denial is explained by the native picker event.
      if (current() && !(replacing && cancelled && this.view.screenSharing))
        this.update({
          error: screenCaptureErrorMessage(error, this.platform),
        });
    } finally {
      for (const track of stream?.getTracks() || []) {
        this.pendingCapture.delete(track);
        if (
          ![...this.sources.values()].some(
            /**
             * Обработчик some проверяет, соответствует ли текущий элемент условию выборки или поиска.
             *
             * @args
             *   - slot — входное значение slot текущего шага обработки.
             *
             * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
             */ (slot) => slot.track === track,
          )
        )
          track.stop();
      }
      if (!this.disposed) this.update({ controlBusy: false });
    }
  }

  /** Keep the previous source alive until both senders accept the user's new choice. */
  private async switchScreenSource(
    captured: MediaStream,
    current: () => boolean,
    audioAllowed: () => boolean,
  ) {
    const videoSlot = this.sources.get("video/screen");
    const audioSlot = this.sources.get("audio/screen");
    if (!videoSlot || !audioSlot) return;
    const previous = this.screen;
    const oldVideo = videoSlot.track;
    const oldAudio = audioSlot.track;
    const video = captured.getVideoTracks()[0];
    let audio = audioAllowed() ? captured.getAudioTracks()[0] || null : null;
    const usable = () => current() && video?.readyState === "live";
    try {
      if (!usable())
        throw new DOMException("Screen source ended", "NotReadableError");
      await videoSlot.sender.replaceTrack(video);
      if (!usable())
        throw new DOMException("Screen source ended", "NotReadableError");
      await audioSlot.sender.replaceTrack(audio);
      if (!usable())
        throw new DOMException("Screen source ended", "NotReadableError");
      if (audio && (!audioAllowed() || audio.readyState !== "live")) {
        audio.stop();
        audio = null;
        await audioSlot.sender.replaceTrack(null);
        if (!usable())
          throw new DOMException("Screen source ended", "NotReadableError");
      }
      for (const track of previous?.getTracks() || []) {
        track.onended = null;
        track.stop();
      }
      this.screen = new MediaStream(audio ? [video, audio] : [video]);
      videoSlot.track = video;
      videoSlot.transceiver.direction = "sendrecv";
      audioSlot.track = audio;
      audioSlot.transceiver.direction = audio ? "sendrecv" : "recvonly";
      this.watchTrack("video/screen", video);
      if (audio) this.watchTrack("audio/screen", audio);
    } catch (error) {
      captured.getTracks().forEach((track) => track.stop());
      if (this.disposed) return;
      let restoredVideo = false;
      for (const [source, slot, old] of [
        ["video/screen", videoSlot, oldVideo],
        ["audio/screen", audioSlot, oldAudio],
      ] as const) {
        let restore: MediaStreamTrack | null =
          current() &&
          old?.readyState === "live" &&
          !this.sourceBlocked(source) &&
          (source === "video/screen" || (restoredVideo && audioAllowed()))
            ? old
            : null;
        try {
          await slot.sender.replaceTrack(restore);
        } catch {
          restore?.stop();
          restore = null;
          await slot.sender.replaceTrack(null).catch(() => {});
        }
        // Stop/moderation can happen while rollback is awaiting the browser.
        if (this.disposed) return;
        if (
          restore &&
          (!current() ||
            restore.readyState !== "live" ||
            this.sourceBlocked(source))
        ) {
          restore.stop();
          restore = null;
          await slot.sender.replaceTrack(null).catch(() => {});
          if (this.disposed) return;
        }
        slot.track = restore;
        slot.transceiver.direction = restore ? "sendrecv" : "recvonly";
        if (source === "video/screen") restoredVideo = !!restore;
      }
      const restored = [videoSlot.track, audioSlot.track].filter(
        (track): track is MediaStreamTrack => !!track,
      );
      for (const track of previous?.getTracks() || []) {
        if (!restored.includes(track)) {
          track.onended = null;
          track.stop();
        }
      }
      this.screen = restoredVideo ? new MediaStream(restored) : null;
      this.refreshLocal();
      if (current())
        this.update({
          error: `${screenCaptureErrorMessage(error, this.platform)}${restoredVideo ? " Прежний источник продолжает передаваться." : ""}`,
        });
    }
  }
  /**
   * stopScreen останавливает принадлежащие клиенту дорожки экрана и согласует снятие публикации.
   *
   *
   * @returns вычисленные данные текущего шага, которые использует вызывающая операция.
   */
  stopScreen() {
    this.screenRevision++;
    this.stopCapturedSources(["video/screen", "audio/screen"]);
    return this.mutate(
      /**
       * Обработчик mutate выполняет переданный шаг вызова mutate в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ async () => {
        await this.replaceSource("video/screen", null);
        await this.replaceSource("audio/screen", null);
        this.screen = null;
      },
    );
  }

  /**
   * handle ставит входящее медиа-событие в последовательную обработку, сохраняя порядок SDP и ICE.
   *
   * @args
   *   - event (RealtimeEvent) — проверенный конверт события комнаты.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  handle(event: RealtimeEvent) {
    if (
      this.disposed ||
      (!event.type.startsWith("media.") &&
        event.type !== "error" &&
        event.type !== "ack")
    )
      return;
    const data = record(event.data);
    if (!data) return;
    // An ACK owns only a timer. It must not expire behind browser operations.
    if (event.type === "ack") {
      if (event.replyTo && data.type === "media.ready") {
        clearTimeout(this.readyRequests.get(event.replyTo));
        if (this.readyRequests.delete(event.replyTo))
          this.checkRenewedSubscriptions();
      }
      return;
    }
    // The next event may arrive before the queued join has created its peer.
    if (
      event.type === "media.joined" &&
      this.joinedRequest &&
      event.replyTo === this.joinedRequest &&
      !this.acceptedPeerId &&
      typeof data.mediaPeerId === "string" &&
      uuid.test(data.mediaPeerId)
    )
      this.acceptedPeerId = data.mediaPeerId;

    // Release hardware without waiting behind sender or SDP operations.
    if (this.acceptedPeerId && data.mediaPeerId === this.acceptedPeerId) {
      if (event.type === "media.policy") {
        const policy = record(data.policy);
        if (policy) this.setPolicy(policy as MediaPolicy);
        return;
      }
      if (event.type === "media.left") {
        this.stop();
        return;
      }
      if (event.type === "media.state") {
        if (data.state === "failed" && this.retryExpiredRelay()) return;
        if (data.state === "failed" || data.state === "closed")
          this.fail(
            "Media-worker отключил медиасвязь. Повторите подключение камеры и микрофона.",
          );
        return;
      }
    }
    this.queue = this.queue
      .then(
        /**
         * Обработчик then выполняет переданный шаг вызова then в состоянии связи и WebRTC-медиа.
         *
         *
         * @returns вычисленное значение: this.process(event).
         */ () => this.process(event),
      )
      .catch(
        /**
         * Обработчик catch выполняет переданный шаг вызова catch в состоянии связи и WebRTC-медиа.
         *
         *
         * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ () => {
          this.fail(
            "Ошибка обмена медиа. Переподключите камеру и микрофон; может требоваться TURN.",
          );
        },
      );
  }
  /**
   * process разбирает тип медиа-события, применяет сигнализацию и обновляет локальный снимок.
   *
   * @args
   *   - event (RealtimeEvent) — проверенный конверт события комнаты.
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private async process(event: RealtimeEvent) {
    if (this.disposed) return;
    const data = record(event.data);
    if (!data) return;
    if (event.type === "error") {
      // Room-level errors share this socket. Missing ids never match an idle offer.
      if (!event.replyTo) return;
      if (
        event.replyTo === this.negotiation?.request &&
        (data.code === "media_policy_blocked" ||
          data.code === "screen_sharing_conflict") &&
        this.pc
      ) {
        const blocked = data.code === "media_policy_blocked";
        const sources: MediaSource[] = blocked
          ? [...this.sources.keys()]
          : ["video/screen", "audio/screen"];
        this.screenRevision++;
        if (blocked) {
          this.inputRevision.camera++;
          this.inputRevision.microphone++;
        }
        this.stopCapturedSources(sources);
        await this.pc.setLocalDescription({ type: "rollback" });
        if (this.disposed) return;
        this.negotiation = null;
        for (const source of sources) await this.replaceSource(source, null);
        if (this.disposed) return;
        this.screen = null;
        this.refreshLocal();
        this.localRevision++;
        this.update({
          error: blocked
            ? "Организатор изменил разрешения. Передача устройств остановлена. Приём конференции продолжается."
            : "Экран уже показывает другой участник. Дождитесь окончания его демонстрации.",
        });
        await this.offer();
        return;
      }
      if (
        event.replyTo === this.joinedRequest ||
        event.replyTo === this.negotiation?.request ||
        this.readyRequests.has(event.replyTo)
      )
        this.fail(
          "Медиасервис отклонил подключение. Проверьте доступ к конференции и повторите.",
        );
      return;
    }
    if (event.type === "media.joined") {
      if (!this.started || this.pc || event.replyTo !== this.joinedRequest)
        return;
      const list = tracks(data.tracks);
      if (
        typeof data.mediaPeerId !== "string" ||
        !uuid.test(data.mediaPeerId) ||
        typeof data.workerId !== "string" ||
        data.workerId.length > 128 ||
        !Number.isInteger(data.maxPeers) ||
        Number(data.maxPeers) < 1 ||
        Number(data.maxPeers) > 32 ||
        !Array.isArray(data.iceServers) ||
        data.iceServers.length > 16 ||
        !list
      )
        throw new Error("invalid_join");
      if (data.mediaPeerId === this.previousPeer)
        throw new Error("stale_media_peer");
      const joinedPolicy = record(data.policy);
      if (joinedPolicy) this.setPolicy(joinedPolicy as MediaPolicy);
      for (const track of this.local?.getTracks() || []) {
        if (
          track.readyState === "ended" ||
          (track.kind === "audio" && this.policy.microphoneBlocked) ||
          (track.kind === "video" && this.policy.cameraBlocked)
        ) {
          track.stop();
          this.local?.removeTrack(track);
        }
      }
      const capture = videoCapture(data.videoCapture);
      this.capture = capture;
      this.update({
        mediaPeerId: data.mediaPeerId,
        workerId: data.workerId,
        status: "Согласуем медиасвязь…",
      });
      this.joinedRequest = "";
      this.catalog = list;
      const video = this.local?.getTracks().find(
        /**
         * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
         *
         * @args
         *   - track — дорожка захваченного или удалённого MediaStream.
         *
         * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
         */ (track) => track.kind === "video",
      );
      if (video) {
        try {
          await video.applyConstraints({
            width: { ideal: capture.maxWidth, max: capture.maxWidth },
            height: { ideal: capture.maxHeight, max: capture.maxHeight },
            frameRate: {
              ideal: capture.maxFrameRate,
              max: capture.maxFrameRate,
            },
          });
        } catch (error) {
          this.dropInitialInput(video, error);
        }
      }
      // Ограничения браузера применяются асинхронно. Остановка или переподключение во время ожидания
      // не должны восстанавливать PeerConnection или публиковать захваченный поток.
      if (this.disposed) return;
      if (
        data.iceTransportPolicy !== undefined &&
        data.iceTransportPolicy !== "all" &&
        data.iceTransportPolicy !== "relay"
      )
        throw new Error("invalid_ice_policy");
      const servers = data.iceServers as RTCIceServer[];
      const available = await this.applyIcePolicy(
        servers,
        data.iceTransportPolicy,
        data.iceExpiresAt,
      );
      if (this.disposed) return;
      if (
        this.previousPeer &&
        this.turnExpiresAt &&
        this.turnExpiresAt <= Date.now()
      )
        throw new Error("expired_relay");
      await this.createPeer(
        servers,
        Number(data.maxPeers),
        this.relayOnly ? "relay" : "all",
      );
      if (this.disposed) return;
      this.rejoining = false;
      this.update({
        controlBusy: false,
        canUseRelay: available && !this.relayOnly,
        recoveringRelay: false,
      });
      this.refreshLocal();
      await this.offer();
      return;
    }
    if (!this.pc || data.mediaPeerId !== this.view.mediaPeerId) return;
    if (event.type === "media.answer") {
      const offer = this.negotiation;
      if (
        !offer ||
        data.negotiationId !== offer.id ||
        typeof data.sdp !== "string" ||
        data.sdp.length > 262144
      )
        return;
      await this.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      if (this.disposed) return;
      this.remoteDescriptionReady = true;
      for (const candidate of this.remoteICE.splice(0)) {
        await this.pc.addIceCandidate(candidate || undefined);
        if (this.disposed) return;
      }
      // Передача RTP нового согласованного отправителя начинается только после применения
      // ответа браузером. Последовательная обработка команд WS ставит ready перед следующим offer.
      if (this.readyRequests.size >= 32) throw new Error("ready_limit");
      const readyRequest = this.send("media.ready", {
        mediaPeerId: this.view.mediaPeerId,
        negotiationId: offer.id,
      });
      this.readyRequests.set(
        readyRequest,
        setTimeout(
          /**
           * Обработчик setTimeout выполняет отложенную либо периодическую часть операции.
           *
           *
           * @returns следующее состояние, рассчитанное из предыдущего значения.
           */ () => {
            this.fail(
              "Media-worker не подтвердил готовность медиасвязи. Подключите камеру и микрофон снова.",
            );
          },
          15000,
        ),
      );
      this.answeredRevision = offer.revision;
      this.answeredLocalRevision = offer.localRevision;
      this.negotiation = null;
      this.update({
        negotiationState: this.pc.signalingState,
        status:
          this.pc.connectionState === "connected"
            ? "Медиасвязь подключена"
            : "Устанавливаем медиасвязь…",
      });
      if (this.pc.connectionState !== "connected")
        this.deadline(
          "ICE-соединение не установилось. Проверьте доступность медиа-портов и STUN/TURN.",
          25000,
        );
      else clearTimeout(this.timer);
      if (
        this.wantedRevision > this.answeredRevision ||
        this.localRevision > this.answeredLocalRevision
      )
        await this.offer();
    } else if (event.type === "media.renegotiate") {
      if (Number.isInteger(data.revision) && Number(data.revision) >= 0) {
        this.wantedRevision = Math.max(
          this.wantedRevision,
          Number(data.revision),
        );
        if (!this.negotiation && this.wantedRevision > this.answeredRevision)
          await this.offer();
      }
    } else if (event.type === "media.ice") {
      if (data.candidate !== null && !record(data.candidate))
        throw new Error("invalid_ice");
      const candidate = data.candidate as RTCIceCandidateInit | null;
      if (this.remoteDescriptionReady)
        await this.pc.addIceCandidate(candidate || undefined);
      else if (this.remoteICE.length < 128) this.remoteICE.push(candidate);
      else throw new Error("ice_limit");
    } else if (event.type === "media.tracks") {
      const list = tracks(data.tracks);
      if (
        !list ||
        !Number.isInteger(data.revision) ||
        Number(data.revision) < 0
      )
        throw new Error("invalid_tracks");
      if (Number(data.revision) < this.catalogRevision) return;
      this.catalogRevision = Number(data.revision);
      const ids = new Set(
        list.map(
          /**
           * Обработчик list.map преобразует один элемент набора в представление или данные следующего шага.
           *
           * @args
           *   - entry — состояние видимости одного наблюдаемого элемента.
           *
           * @returns преобразованное значение текущего элемента для результирующего набора.
           */ (entry) => entry.id,
        ),
      );
      for (const previous of this.catalog) {
        if (ids.has(previous.id)) continue;
        for (const [key, received] of this.received) {
          if (
            (key === previous.id ||
              (received.track.kind === previous.kind &&
                received.streamIds.includes(previous.streamId))) &&
            !list.some(
              /**
               * Обработчик list.some проверяет условие поиска элемента или соответствия элементов набора.
               *
               * @args
               *   - entry — состояние видимости одного наблюдаемого элемента.
               *
               * @returns логический признак соответствия элемента условию.
               */
              (entry) =>
                entry.kind === received.track.kind &&
                received.streamIds.includes(entry.streamId),
            )
          )
            this.detachRemote(key);
        }
      }
      this.catalog = list;
      this.syncRemoteStreams();
      this.checkRenewedSubscriptions();
    } else if (event.type === "media.published") {
      const list = tracks([data.track]);
      if (!list || list[0].mediaPeerId !== this.view.mediaPeerId)
        throw new Error("invalid_published_track");
      this.ownPublished.set(list[0].id, list[0]);
      const localTrack = this.sources.get(list[0].source)?.track;
      if (!localTrack || localTrack.readyState === "ended")
        this.send("media.unpublish", {
          mediaPeerId: this.view.mediaPeerId,
          trackId: list[0].id,
        });
    } else if (
      event.type === "media.unpublished" &&
      typeof data.trackId === "string"
    ) {
      this.ownPublished.delete(data.trackId);
    }
  }

  /** A failed input must not prevent reception or publish an unprocessed track. */
  private dropInitialInput(track: MediaStreamTrack, error: unknown) {
    if (this.disposed) return;
    track.onended = null;
    this.local?.removeTrack(track);
    if (track.readyState === "live") {
      track.stop();
      this.update({
        error: captureErrorMessage(
          error,
          track.kind === "audio" ? "audio" : "video",
          this.platform,
        ),
      });
    }
    this.refreshLocal();
  }

  /**
   * createPeer создаёт RTCPeerConnection с ICE-настройками и обработчиками удалённых дорожек и состояния.
   *
   * @args
   *   - iceServers (RTCIceServer[]) — проверенные серверные настройки ICE.
   *   - maxPeers (number) — серверное ограничение числа подключений.
   *   - iceTransportPolicy (RTCIceTransportPolicy) — all или relay, выданный сервером режим ICE.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private async createPeer(
    iceServers: RTCIceServer[],
    maxPeers: number,
    iceTransportPolicy: RTCIceTransportPolicy = "all",
  ) {
    // SFU всегда согласует BUNDLE. Используем один ICE-транспорт уже до первого ответа:
    // сбор кандидатов отдельно для каждого приёмного слота может превысить лимит сигнализации
    // при увеличении числа заранее выделенных трансиверов комнаты.
    const pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy,
      bundlePolicy: "max-bundle",
    });
    this.pc = pc;
    this.lastStatsCounters = null;
    for (const source of [
      "microphone",
      "camera",
      "video/screen",
      "audio/screen",
    ] as MediaSource[]) {
      const kind =
        source === "microphone" || source === "audio/screen"
          ? "audio"
          : "video";
      const screen = source.endsWith("/screen");
      const stream = screen ? this.screen : this.local;
      let track =
        !stream || this.sourceBlocked(source)
          ? null
          : stream.getTracks().find(
              /**
               * Обработчик find проверяет, соответствует ли текущий элемент условию выборки или поиска.
               *
               * @args
               *   - t — одна дорожка проверяемого медиапотока.
               *
               * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
               */ (t) => t.kind === kind && t.readyState === "live",
            ) || null;
      let outgoing = track;
      if (source === "microphone" && track && this.microphoneGain) {
        outgoing = this.microphoneGain.track;
      } else if (source === "microphone" && track) {
        let processed: MicrophoneGain | null = null;
        try {
          processed = new MicrophoneGain(track, this.microphoneVolume);
          this.pendingMicrophoneGain = processed;
          await processed.ready();
          if (
            this.disposed ||
            track.readyState !== "live" ||
            this.sourceBlocked(source)
          ) {
            processed.dispose();
            if (this.disposed) return;
            track = outgoing = null;
          } else {
            this.microphoneGain = processed;
            outgoing = processed.track;
          }
        } catch (error) {
          processed?.dispose();
          if (this.disposed) return;
          if (track) this.dropInitialInput(track, error);
          track = outgoing = null;
        } finally {
          if (this.pendingMicrophoneGain === processed)
            this.pendingMicrophoneGain = null;
        }
      }
      const transceiver = pc.addTransceiver(outgoing || kind, {
        direction: outgoing ? "sendrecv" : "recvonly",
        ...(outgoing ? { streams: [stream!] } : {}),
      });
      this.sources.set(source, {
        sender: transceiver.sender,
        transceiver,
        track,
      });
      if (track) this.watchTrack(source, track);
    }
    // Все предложения создаёт браузер. Постоянные приёмные слоты предотвращают одновременные
    // встречные предложения и позволяют подписываться на поздние публикации без предложений от сервера.
    for (let i = 0; i < 2 * (maxPeers - 1); i++) {
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
    }
    for (const transceiver of pc.getTransceivers()) {
      const kind = transceiver.receiver.track.kind;
      const codecs = RTCRtpReceiver.getCapabilities?.(kind)?.codecs.filter(
        /**
         * Обработчик filter проверяет, соответствует ли текущий элемент условию выборки или поиска.
         *
         * @args
         *   - codec — входное значение codec текущего шага обработки.
         *
         * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
         */
        (codec) =>
          codec.mimeType.toLowerCase() ===
          (kind === "audio" ? "audio/opus" : "video/vp8"),
      );
      if (
        codecs?.length &&
        typeof transceiver.setCodecPreferences === "function"
      )
        transceiver.setCodecPreferences(codecs);
    }
    pc.onicecandidate =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       * @args
       *   - event — проверенный конверт события комнаты.
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ (event) => {
        if (this.disposed) return;
        const candidate = event.candidate?.toJSON() || null;
        if (!this.hasSentOffer) {
          if (this.localICE.length < 128) this.localICE.push(candidate);
          else
            this.fail(
              "Слишком много ICE-кандидатов. Проверьте сетевую конфигурацию.",
            );
        } else this.sendICE(candidate);
      };
    pc.ontrack =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       * @args
       *   - event — проверенный конверт события комнаты.
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ (event) => {
        if (this.disposed) return;
        const streamIds =
          event.streams?.map(
            /**
             * Обработчик map преобразует текущий элемент в данные или представление результирующего списка.
             *
             * @args
             *   - stream — поток браузерных медиа-дорожек.
             *
             * @returns преобразованное значение текущего элемента для результирующего набора.
             */ (stream) => stream.id,
          ) || [];
        for (const [id, previous] of this.received) {
          if (
            id === event.track.id ||
            (previous.track.kind === event.track.kind &&
              previous.streamIds.some(
                /**
                 * Обработчик some проверяет, соответствует ли текущий элемент условию выборки или поиска.
                 *
                 * @args
                 *   - id — идентификатор ресурса или конференции данного запроса.
                 *
                 * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
                 */ (id) => streamIds.includes(id),
              ))
          )
            this.detachRemote(id);
        }
        if (!this.received.has(event.track.id) && this.received.size >= 128) {
          this.fail("Превышен лимит удалённых медиа-треков.");
          return;
        }
        this.received.set(event.track.id, {
          track: event.track,
          streamIds,
        });
        event.track.onended =
          /**
           * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
           *
           *
           * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
           */ () => {
            if (this.received.get(event.track.id)?.track !== event.track)
              return;
            this.detachRemote(event.track.id);
            this.syncRemoteStreams();
          };
        this.syncRemoteStreams();
      };
    pc.onconnectionstatechange =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ () => {
        if (this.disposed) return;
        const state = pc.connectionState;
        this.update({ connectionState: state });
        if (
          (state === "disconnected" || state === "failed") &&
          this.retryExpiredRelay()
        )
          return;
        if (state === "connected") {
          this.usingRelay = this.relayOnly;
          this.checkRenewedSubscriptions();
          if (
            !this.relayOnly &&
            this.turnExpiresAt &&
            typeof pc.getStats === "function"
          ) {
            void pc
              .getStats()
              .then((report) => {
                if (this.pc !== pc || this.disposed) return;
                this.usingRelay =
                  summarizeRtcStats(report).summary.route === "relay";
                if (this.usingRelay) this.update({ canUseRelay: false });
              })
              .catch(() => {
                /* A missing route is not proof of a failed relay. */
              });
          }
          if (!this.negotiation) clearTimeout(this.timer);
          clearTimeout(this.disconnectedTimer);
          this.update({ status: "Медиасвязь подключена" });
        } else if (state === "failed" || state === "closed") {
          this.fail(
            "Медиасвязь прервана. Подключите камеру и микрофон снова; может требоваться TURN.",
          );
        } else if (state === "disconnected") {
          this.update({ status: "Медиасвязь потеряна…" });
          clearTimeout(this.disconnectedTimer);
          this.disconnectedTimer = setTimeout(
            /**
             * Обработчик setTimeout выполняет отложенную либо периодическую часть операции.
             *
             *
             * @returns следующее состояние, рассчитанное из предыдущего значения.
             */
            () =>
              this.fail(
                "Медиасвязь не восстановилась. Подключите камеру и микрофон снова.",
              ),
            8000,
          );
        }
      };
    pc.oniceconnectionstatechange =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ () => {
        if (!this.disposed) this.update({ iceState: pc.iceConnectionState });
      };
    pc.onsignalingstatechange =
      /**
       * Вложенный обработчик выполняет шаг «Вложенный обработчик» в состоянии связи и WebRTC-медиа.
       *
       *
       * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
       */ () => {
        if (!this.disposed)
          this.update({ negotiationState: pc.signalingState });
      };
  }
  /**
   * sendICE отправляет кандидат ICE через проверенный канал сигнализации комнаты.
   *
   * @args
   *   - candidate (RTCIceCandidateInit | null) — кандидат ICE или null после завершения сбора.
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private sendICE(candidate: RTCIceCandidateInit | null) {
    try {
      this.send("media.ice", { mediaPeerId: this.view.mediaPeerId, candidate });
    } catch {
      this.fail("Realtime-связь потеряна. Подключите медиасвязь снова.");
    }
  }
  /**
   * offer создаёт SDP-предложение с семантическими источниками и отправляет его серверу.
   *
   *
   * @returns Promise, который после завершения операции возвращает: значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private async offer() {
    const pc = this.pc;
    if (
      this.disposed ||
      !pc ||
      this.negotiation ||
      pc.signalingState !== "stable"
    )
      return;
    // Local control changes and inbound signalling share one negotiation.
    // Once SDP fails, its state is ambiguous and a retry needs a new peer.
    try {
      await this.sendOffer(pc);
    } catch {
      this.fail("Не удалось согласовать медиасвязь. Подключитесь снова.");
    }
  }

  private async sendOffer(pc: RTCPeerConnection) {
    const id = crypto.randomUUID();
    const negotiation = {
      id,
      request: "",
      revision: this.wantedRevision,
      localRevision: this.localRevision,
    };
    this.negotiation = negotiation;
    this.deadline("Не удалось подготовить медиасвязь. Подключитесь снова.");
    const description = await pc.createOffer();
    if (this.disposed || this.pc !== pc) return;
    await pc.setLocalDescription(description);
    if (this.disposed || this.pc !== pc) return;
    negotiation.request = this.send("media.offer", {
      mediaPeerId: this.view.mediaPeerId,
      negotiationId: id,
      sdp: this.receiveVideo
        ? pc.localDescription!.sdp
        : pc.localDescription!.sdp.replace(
            /(?=m=)/,
            "a=x-meet-receive-video:0\r\n",
          ),
      publications: [...this.sources]
        .filter(
          /**
           * Обработчик filter проверяет, соответствует ли текущий элемент условию выборки или поиска.
           *
           * @args
           *   - [, slot] — элементы записи набора, извлечённые по указанным позициям.
           *
           * @returns true, если проверяемый элемент удовлетворяет условию; false в противном случае.
           */
          ([, slot]) =>
            slot.track?.readyState === "live" &&
            slot.sender.track?.readyState === "live" &&
            slot.transceiver.mid !== null,
        )
        .map(
          /**
           * Обработчик map преобразует текущий элемент в данные или представление результирующего списка.
           *
           * @args
           *   - [source, slot] — элементы записи набора, извлечённые по указанным позициям.
           *
           * @returns новый объект вычисленных данных.
           */ ([source, slot]) => ({
            mid: slot.transceiver.mid!,
            source,
            trackId: slot.sender.track!.id,
          }),
        ),
    });
    this.hasSentOffer = true;
    for (const candidate of this.localICE.splice(0)) {
      this.sendICE(candidate);
      if (this.disposed) return;
    }
    this.deadline(
      "Ответ на медиа offer не получен. Повторите подключение камеры и микрофона.",
    );
  }
  private detachRemote(id: string) {
    // The receiver remains reusable. Only this client's subscription ends.
    const previous = this.received.get(id);
    if (previous) previous.track.onended = null;
    this.received.delete(id);
  }

  /**
   * syncRemoteStreams обновляет удалённые потоки по действующим дорожкам и серверным сведениям источников.
   *
   *
   * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
   */
  private syncRemoteStreams() {
    if (this.disposed) return;
    const grouped = new Map<
      string,
      {
        mediaPeerId: string;
        participantId: string;
        screen: boolean;
        tracks: MediaStreamTrack[];
      }
    >();
    for (const entry of this.catalog) {
      if (entry.mediaPeerId === this.view.mediaPeerId) continue;
      // A receiver may retain an earlier publication's track id after a new
      // msid arrives. Only a streamless receiver can rely on the id alone.
      const track = [...this.received.values()].find(
        (received) =>
          received.track.kind === entry.kind &&
          (received.streamIds.length
            ? received.streamIds.includes(entry.streamId)
            : received.track.id === entry.id),
      )?.track;
      if (!track || track.readyState === "ended") continue;
      const group = grouped.get(entry.streamId) || {
        mediaPeerId: entry.mediaPeerId,
        participantId: entry.participantId,
        screen: entry.source.endsWith("/screen"),
        tracks: [],
      };
      group.tracks.push(track);
      grouped.set(entry.streamId, group);
    }
    for (const [id, stream] of this.streams) {
      const active = grouped.get(id)?.tracks || [];
      stream.getTracks().forEach(
        /**
         * Обработчик forEach выполняет переданный шаг вызова forEach в состоянии связи и WebRTC-медиа.
         *
         * @args
         *   - track — дорожка захваченного или удалённого MediaStream.
         *
         * @returns значение не возвращается; функция выполняет описанные действия и обновляет нужное состояние.
         */ (track) => {
          if (!active.includes(track)) stream.removeTrack(track);
        },
      );
      if (!active.length) this.streams.delete(id);
    }
    const remoteStreams: RemoteMedia[] = [];
    for (const [id, group] of grouped) {
      let stream = this.streams.get(id);
      if (!stream) {
        stream = new MediaStream();
        this.streams.set(id, stream);
      }
      for (const track of group.tracks)
        if (!stream.getTracks().includes(track)) stream.addTrack(track);
      remoteStreams.push({
        id,
        mediaPeerId: group.mediaPeerId,
        participantId: group.participantId,
        stream,
        kinds: group.tracks.map(
          /**
           * Обработчик map преобразует текущий элемент в данные или представление результирующего списка.
           *
           * @args
           *   - track — дорожка захваченного или удалённого MediaStream.
           *
           * @returns преобразованное значение текущего элемента для результирующего набора.
           */ (track) => track.kind,
        ),
        screen: group.screen,
      });
    }
    this.update({ remoteStreams });
  }
}

/**
 * emptyMediaView возвращает новое пустое состояние медиа без общего изменяемого объекта.
 *
 *
 * @returns новое независимое пустое состояние медиа.
 */
export function emptyMediaView() {
  return initial();
}
