import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isIP } from "node:net";
import { atomicWrite } from "../session/vault";
import { installerMessage } from "./installer-message";
import { analyzePreflight } from "./preflight";
import { validateTlsCertificate } from "./certificate";
import { InstallerBundle, InstallFailure, PREVIOUS_PREBUILT_INSTALLER_RELEASE_SHA256, RECOVERY_INSTALLER_RELEASE_SHA256S, assertTicketBinding, jsonObject, parseInstallerReply, parseInstallStatus, smtpOptions, validImageRelease, type InstallOptions, type InstallPlan, type InstallTicket, type InstallerAction, type JsonObject } from "./protocol";
import { Ssh2Transport, validateHostKey, type SshTransport } from "./transport";
import { destroyCredentials, normalizeDomain, objectInput, ownCredentials, SshError, validateEndpoint, type OwnedCredentials, type SshAction, type SshEndpoint, type SshHostKey, type SshInstallerState } from "./types";

interface ControllerOptions { storageDir: string; bundleRoot: string; transport?: SshTransport; onChange?: (state: SshInstallerState) => void }
const actions: readonly string[] = ["discover", "acceptHostKey", "preflight", "plan", "apply", "status", "cancel", "resume", "detach", "forget"];
const pinId = (endpoint: SshEndpoint) => `[${endpoint.host}]:${endpoint.port}`;
// The signed web runner rejects these during its locked recheck, before
// initialize_layout. On ambiguous failures (including network loss) keep the ticket.
const replanBeforeStart = new Set(["PLAN_CHANGED", "PLAN_EXPIRED", "PORT_OCCUPIED", "HTTPS_PORT_UNAVAILABLE",
  "NGINX_PORT_UNAVAILABLE", "NGINX_DOMAIN_OCCUPIED", "NGINX_SHARED_UNAVAILABLE", "PORT_CHECK_UNAVAILABLE"]);
function safeError(error: unknown): { code: string; message: string } {
  if (error instanceof SshError) return { code: error.code, message: error.message };
  if (error instanceof InstallFailure) return { code: error.code, message: installerMessage(error.code) };
  return { code: "INTERNAL", message: "Не удалось завершить действие SSH-установщика. Подключитесь снова и проверьте состояние задания." };
}
function installOptions(raw: unknown, verifiedIpv4: string, certificateSha256?: string): InstallOptions {
  const value = objectInput(raw);
  const domain = normalizeDomain(value.domain);
  if (value.publicIpv4 !== undefined && (typeof value.publicIpv4 !== "string" || isIP(value.publicIpv4.trim()) !== 4 || value.publicIpv4.trim() !== verifiedIpv4)) throw new SshError("INPUT", "IPv4 не совпадает с проверенным SSH-адресом сервера. Повторите проверку хоста.");
  const acmeEmail = typeof value.acmeEmail === "string" ? value.acmeEmail.trim() : "";
  if (acmeEmail.length > 254 || (acmeEmail && !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(acmeEmail))) throw new SshError("INPUT", "Проверьте email для сертификата HTTPS.");
  const tlsMode = value.tlsMode === undefined ? "letsencrypt" : value.tlsMode;
  if (tlsMode !== "letsencrypt" && tlsMode !== "custom") throw new SshError("INPUT", "Выберите Let's Encrypt или свой сертификат HTTPS.");
  if (tlsMode === "custom" ? (!certificateSha256 || acmeEmail || (value.certificateSha256 !== undefined && value.certificateSha256 !== certificateSha256)) : value.certificateSha256 !== undefined)
    throw new SshError("INPUT", "Проверьте выбранный сертификат HTTPS и подготовьте новый план.");
  let smtp: InstallOptions["smtp"];
  if (value.smtp !== undefined) {
    try { smtp = smtpOptions(value.smtp); }
    catch { throw new SshError("INPUT", "Проверьте SMTP-сервер, порт, адрес отправителя и режим TLS."); }
  }
  const imageMode = value.imageMode === undefined ? "source" : value.imageMode;
  if (imageMode !== "source" && imageMode !== "images") throw new SshError("INPUT", "Выберите способ установки MeetSpace.");
  if (value.imageRelease !== undefined && (imageMode !== "images" || !validImageRelease(value.imageRelease))) throw new SshError("INPUT", "Проверьте способ установки MeetSpace.");
  // New plans always resolve latest; saved plans retain their frozen image lock.
  return { domain, publicIpv4: verifiedIpv4, acmeEmail, ...(smtp ? { smtp } : {}),
    ...(value.tlsMode === undefined ? {} : { tlsMode }), ...(certificateSha256 ? { certificateSha256 } : {}),
    ...(value.imageMode === undefined ? {} : { imageMode }), ...(imageMode === "images" ? { imageRelease: "latest" } : {}) };
}
/** The renderer gets public state only; pins and recovery tickets are the only data written to disk. */
export class SshInstallerController {
  private current: SshInstallerState = { busy: false, phase: "idle", hasCredentials: false };
  private readonly pins = new Map<string, SshHostKey>();
  private readonly transport: SshTransport;
  private readonly bundle: InstallerBundle;
  private readonly webBundle: InstallerBundle;
  private recoveryBundle?: InstallerBundle;
  private credentials?: OwnedCredentials;
  private observed?: SshHostKey;
  private plan?: InstallPlan;
  private ticket?: InstallTicket;
  private operation?: AbortController;
  private disposed = false;
  private generation = 0;
  constructor(private readonly options: ControllerOptions) {
    this.transport = options.transport ?? new Ssh2Transport();
    this.bundle = InstallerBundle.fromDirectory(options.bundleRoot);
    this.webBundle = InstallerBundle.web(options.bundleRoot);
  }
  state(): SshInstallerState { return structuredClone({ ...this.current, hasCredentials: Boolean(this.credentials) }); }
  private notify(): void { if (!this.disposed) this.options.onChange?.(this.state()); }
  private clearCredentials(): void { destroyCredentials(this.credentials); this.credentials = undefined; }
  private get pinsFile(): string { return path.join(this.options.storageDir, "ssh-host-pins.json"); }
  private get ticketFile(): string { return path.join(this.options.storageDir, "ssh-install-ticket.json"); }
  async load(): Promise<void> {
    try {
      const content = await readFile(this.pinsFile, "utf8");
      if (Buffer.byteLength(content) > 256 * 1024) throw new Error();
      const parsed = jsonObject(content);
      if (parsed.schema !== 1 || !Array.isArray(parsed.pins) || parsed.pins.length > 100) throw new Error();
      for (const raw of parsed.pins) {
        const item = objectInput(raw), endpoint = validateEndpoint(item.endpoint), pin = validateHostKey(item.identity);
        if (this.pins.has(pinId(endpoint))) throw new Error();
        this.pins.set(pinId(endpoint), pin);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { this.pins.clear(); this.current.error = { code: "STORAGE", message: "Не удалось прочитать SSH-ключи. Повторите проверку отпечатка сервера." }; }
    }
    try {
      const content = await readFile(this.ticketFile, "utf8");
      const saved = jsonObject(content);
      if (saved.schema !== 1) throw new Error();
      const rawPlan = objectInput(saved.plan);
      const recoveryBundle = InstallerBundle.forSavedPlan(this.options.bundleRoot, rawPlan);
      const endpoint = validateEndpoint(saved.endpoint), plan = recoveryBundle.parsePlan(rawPlan, { allowExpired: true });
      const ticket: InstallTicket = { endpoint, plan, jobId: saved.jobId as string, planHash: saved.planHash as string, hostFingerprint: saved.hostFingerprint as string };
      assertTicketBinding(ticket);
      this.recoveryBundle = recoveryBundle;
      this.ticket = ticket; this.plan = plan; this.current.endpoint = endpoint; this.current.phase = "planned";
      this.publishPlan(); this.publishTicket();
      const pin = this.pins.get(pinId(endpoint));
      if (pin) { this.observed = pin; this.current.identity = { fingerprint: pin.fingerprint, algorithm: pin.algorithm, changed: pin.fingerprint !== ticket.hostFingerprint, trusted: pin.fingerprint === ticket.hostFingerprint }; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.current.error = { code: "STORAGE", message: "Не удалось восстановить сохранённое задание. Повторно подключитесь к серверу и получите план." };
    }
    this.notify();
  }
  dispose(): void {
    this.disposed = true; this.generation++; this.operation?.abort(); this.operation = undefined; this.transport.dispose(); this.clearCredentials(); this.current.busy = false;
  }
  private detach(): SshInstallerState {
    this.generation++; this.operation?.abort(); this.operation = undefined; this.transport.dispose(); this.clearCredentials(); this.current.busy = false; this.current.error = undefined;
    this.current.phase = this.ticket ? (this.current.status?.state === "completed" ? "completed" : "planned") : this.observed ? "host-key" : "idle";
    this.notify(); return this.state();
  }
  async invoke(actionInput: unknown, raw: unknown = {}): Promise<SshInstallerState> {
    const failure = (code: string, message: string) => ({ ...this.state(), error: { code, message } });
    if (this.disposed) return failure("DISPOSED", "SSH-установщик закрыт.");
    if (typeof actionInput !== "string" || !actions.includes(actionInput)) return failure("INPUT", "Неизвестное действие SSH-установщика.");
    const action = actionInput as SshAction;
    let input: Record<string, unknown>;
    try { input = objectInput(raw); } catch { return failure("INPUT", "Некорректные параметры SSH."); }
    if (!["plan", "apply"].includes(action) && input.tlsCertificate !== undefined) return failure("INPUT", "Файлы сертификата нужны только для подготовки плана и запуска установки.");
    if (action === "detach") return this.detach();
    if (this.current.busy) return failure("BUSY", "Дождитесь завершения текущей проверки.");
    const generation = ++this.generation;
    this.current.busy = true; this.current.error = undefined; this.operation = new AbortController(); this.notify();
    try {
      if (action === "forget") {
        if (input.confirm !== true) throw new SshError("CONFIRMATION", "Подтвердите удаление локальной карточки задания.");
        await rm(this.ticketFile, { force: true }); if (generation !== this.generation) return this.state(); this.ticket = undefined; this.plan = undefined; this.recoveryBundle = undefined; this.clearCredentials();
        this.current = { busy: true, phase: "idle", hasCredentials: false }; this.observed = undefined;
      } else if (action === "discover") {
        const endpoint = validateEndpoint(input.endpoint);
        if (this.ticket && (endpoint.host !== this.ticket.endpoint.host || endpoint.port !== this.ticket.endpoint.port || endpoint.user !== this.ticket.endpoint.user)) throw new SshError("PENDING_JOB", "Сначала завершите или удалите локальную карточку предыдущего задания.");
        if (!this.ticket) { this.plan = undefined; this.current.plan = undefined; this.current.status = undefined; }
        this.clearCredentials(); this.current.endpoint = endpoint; this.current.preflight = undefined; this.current.identity = undefined; this.observed = undefined;
        const identity = await this.transport.inspect(endpoint, this.operation.signal);
        if (generation !== this.generation) return this.state();
        this.observed = identity;
        const previous = this.pins.get(pinId(endpoint));
        this.current.identity = { fingerprint: identity.fingerprint, algorithm: identity.algorithm, previousFingerprint: previous?.fingerprint, changed: Boolean(previous && previous.fingerprint !== identity.fingerprint), trusted: previous?.key === identity.key };
        this.current.phase = this.current.identity.trusted ? "trusted" : "host-key";
      } else if (action === "acceptHostKey") {
        const endpoint = this.endpoint();
        if (!this.observed || input.fingerprint !== this.observed.fingerprint) throw new SshError("HOST_KEY", "Повторите проверку и подтвердите показанный отпечаток SSH-ключа.");
        if (this.current.identity?.changed && input.replaceChanged !== true) throw new SshError("HOST_KEY_CHANGED", "Ключ сервера изменился. Сверьте новый отпечаток и явно подтвердите замену.");
        if (!this.pins.has(pinId(endpoint)) && this.pins.size >= 100) throw new SshError("STORAGE", "Достигнут предел сохранённых SSH-серверов.");
        this.pins.set(pinId(endpoint), this.observed);
        await atomicWrite(this.pinsFile, JSON.stringify({ schema: 1, pins: [...this.pins].map(([id, identity]) => { const match = /^\[(.*)\]:(\d+)$/.exec(id)!; return { endpoint: { host: match[1], port: Number(match[2]), user: "pin" }, identity }; }) }));
        if (generation !== this.generation) return this.state();
        this.current.identity = { fingerprint: this.observed.fingerprint, algorithm: this.observed.algorithm, changed: false, trusted: true }; this.current.phase = "trusted";
      } else {
        const endpoint = this.endpoint(), pin = this.pin(endpoint);
        if (input.credentials !== undefined) { const owned = ownCredentials(input.credentials); this.clearCredentials(); this.credentials = owned; }
        if (!this.credentials) throw new SshError("CREDENTIALS", "Введите пароль или SSH-ключ для подключения.");
        if (action === "preflight") {
          const domain = normalizeDomain(input.domain);
          this.current.preflight = undefined;
          if (!this.ticket) { this.plan = undefined; this.current.plan = undefined; }
          const result = await this.transport.probe(endpoint, this.credentials, pin, domain, this.operation.signal);
          if (generation !== this.generation) return this.state();
          this.current.preflight = analyzePreflight(domain, result, endpoint.host, input.tlsMode === "custom" ? "custom" : "letsencrypt"); this.current.phase = "preflight";
        } else if (action === "plan") {
          const requestedOptions = objectInput(input.options);
          const domain = normalizeDomain(requestedOptions.domain);
          if (requestedOptions.tlsMode !== "custom" && input.tlsCertificate !== undefined) throw new SshError("INPUT", "Для Let's Encrypt не требуется загружать сертификат.");
          const certificate = requestedOptions.tlsMode === "custom" ? validateTlsCertificate(input.tlsCertificate, domain) : undefined;
          if (!this.current.preflight || this.current.preflight.domain !== domain || !this.current.preflight.ready || !this.current.preflight.publicIpv4) throw new SshError("PREFLIGHT_REQUIRED", "Сначала выполните проверку сервера и устраните блокирующие замечания.");
          if (this.ticket) throw new SshError("PENDING_JOB", "Сохранённое задание доступно через проверку состояния и продолжение. Для нового плана сначала удалите локальную карточку.");
          // Recheck authenticated host DNS immediately before freezing the plan.
          // Neither a stale report nor a renderer-provided address can select it.
          this.current.preflight = undefined; this.plan = undefined; this.current.plan = undefined;
          const checked = await this.transport.probe(endpoint, this.credentials, pin, domain, this.operation.signal);
          if (generation !== this.generation) return this.state();
          const preflight = analyzePreflight(domain, checked, endpoint.host, certificate ? "custom" : "letsencrypt");
          this.current.preflight = preflight; this.current.phase = "preflight";
          if (!preflight.ready || !preflight.publicIpv4) throw new SshError("PREFLIGHT_REQUIRED", "За время настройки условия на сервере изменились. Проверьте отмеченные пункты и повторите проверку.");
          const options = installOptions(input.options, preflight.publicIpv4, certificate?.certificateSha256);
          // Only the signed certificate-choice recipe may receive custom keys.
          // In ACME mode the signed web recipe chooses the route, not the renderer.
          const { tlsMode, certificateSha256: _certificate, ...previousOptions } = options;
          const requestOptions = tlsMode === "custom" ? options : { ...previousOptions, allowSharedNginx: true, allowAlternateHttps: true };
          let result: JsonObject, selectedBundle = tlsMode === "custom" ? this.bundle : this.webBundle;
          try {
            result = await this.request("plan", { options: requestOptions }, endpoint, pin, selectedBundle);
          } catch (error) {
            if (generation !== this.generation) return this.state();
            if (!(error instanceof InstallFailure) || !["PLAN_CHANGED", "EXISTING_INSTALLATION"].includes(error.code)) throw error;
            // Older recipes may identify an existing job, never create a new one.
            // Never fall back from custom certificates to automatic issuance.
            if (options.tlsMode === "custom") throw error;
            const { imageMode: _mode, imageRelease: _release, ...sourceOnlyOptions } = previousOptions;
            let recoveredResult: JsonObject | undefined, lastError: unknown = error;
            const recoveryHashes = options.imageMode === "images" ? [PREVIOUS_PREBUILT_INSTALLER_RELEASE_SHA256] : RECOVERY_INSTALLER_RELEASE_SHA256S;
            for (const recipeHash of [undefined, ...recoveryHashes]) {
              if (generation !== this.generation) return this.state();
              const candidate = recipeHash === undefined ? this.bundle : InstallerBundle.legacyRecovery(this.options.bundleRoot, recipeHash);
              try {
                const candidateResult = await this.request("plan", { options: candidate.manifest.prebuiltPolicy ? previousOptions : sourceOnlyOptions }, endpoint, pin, candidate);
                if (generation !== this.generation) return this.state();
                const recovered = candidate.parsePlan(candidateResult, { expectedOptions: options });
                if (!recovered.existingJobId || !recovered.existingPlanHash) throw new InstallFailure("PLAN_INVALID");
                selectedBundle = candidate; recoveredResult = candidateResult; break;
              } catch (candidateError) {
                if (generation !== this.generation) return this.state();
                if (!(candidateError instanceof InstallFailure) || !["PLAN_CHANGED", "EXISTING_INSTALLATION"].includes(candidateError.code)) throw candidateError;
                lastError = candidateError;
              }
            }
            if (!recoveredResult) throw lastError;
            result = recoveredResult;
          }
          if (generation !== this.generation) return this.state();
          this.plan = selectedBundle.parsePlan(result, { expectedOptions: options }); this.publishPlan(); this.current.phase = "planned";
          if (this.plan.existingJobId) {
            this.recoveryBundle = selectedBundle; this.ticket = this.createTicket(endpoint, pin); await this.saveTicket();
            if (generation !== this.generation) return this.state();
            this.publishTicket();
          }
        } else if (action === "apply") {
          if (this.ticket) throw new SshError("PENDING_JOB", "Задание уже сохранено. Проверьте состояние и используйте продолжение вместо повторного запуска.");
          const customTls = this.plan?.options.tlsMode === "custom";
          if (!this.plan || input.confirmedPlanHash !== this.plan.hash || (!customTls && input.acceptAcmeTerms !== true) || (this.plan.installDocker && input.confirmDockerInstall !== true)) throw new SshError("CONFIRMATION", "Подтвердите показанный план, необходимые изменения Docker и условия Let's Encrypt, если выбран автоматический выпуск.");
          const applyBundle = customTls ? this.bundle : this.webBundle;
          applyBundle.parsePlan(jsonObject(this.plan.json));
          if (!customTls && input.tlsCertificate !== undefined) throw new SshError("INPUT", "Для Let's Encrypt не требуется загружать сертификат.");
          const tlsCertificate = customTls ? validateTlsCertificate(input.tlsCertificate, this.plan.options.domain, this.plan.options.certificateSha256) : undefined;
          const smtpPassword = input.smtpPassword ?? "";
          if (typeof smtpPassword !== "string" || Buffer.byteLength(smtpPassword) > 4096 || /[\r\n\x00]/.test(smtpPassword) ||
              (this.plan.options.smtp?.username ? !smtpPassword : Boolean(smtpPassword)))
            throw new SshError("INPUT", "Введите пароль SMTP для указанного пользователя.");
          if (this.plan.existingJobId) throw new SshError("PENDING_JOB", "На сервере уже есть задание. Проверьте его состояние и используйте продолжение.");
          this.ticket ??= this.createTicket(endpoint, pin);
          this.recoveryBundle = applyBundle;
          assertTicketBinding(this.ticket, endpoint, pin.fingerprint);
          await this.saveTicket(); this.publishTicket();
          if (generation !== this.generation) return this.state(); // Persist before the remote mutation, so disconnects are recoverable.
          let result: JsonObject;
          try {
            result = await this.request("apply", {
              plan: jsonObject(this.plan.json), jobId: this.ticket.jobId, confirmedPlanHash: this.plan.hash,
              confirmDockerInstall: input.confirmDockerInstall === true, acceptAcmeTerms: !customTls,
              ...(tlsCertificate ? { tlsCertificate: { fullchain: tlsCertificate.fullchain, privateKey: tlsCertificate.privateKey } } : {}),
              ...(this.plan.options.smtp ? { smtpPassword } : {}),
            }, endpoint, pin, applyBundle);
          } catch (error) {
            if (generation === this.generation && !customTls && error instanceof InstallFailure && replanBeforeStart.has(error.code)) {
              await rm(this.ticketFile, { force: true });
              if (generation !== this.generation) return this.state();
              this.ticket = undefined; this.current.ticket = undefined; this.recoveryBundle = undefined;
              this.plan = undefined; this.current.plan = undefined;
            }
            throw error;
          }
          if (generation !== this.generation) return this.state();
          this.publishStatus(result);
        } else {
          if (!this.ticket) throw new SshError("NO_JOB", "Нет сохранённого задания для этого сервера.");
          assertTicketBinding(this.ticket, endpoint, pin.fingerprint);
          if (action === "resume" && input.confirmedPlanHash !== this.ticket.planHash) throw new SshError("CONFIRMATION", "Подтвердите продолжение сохранённого плана установки.");
          const data: JsonObject = { jobId: this.ticket.jobId, planHash: this.ticket.planHash };
          if (action === "resume") data.confirmedPlanHash = this.ticket.planHash;
          const result = await this.request(action, data, endpoint, pin);
          if (generation !== this.generation) return this.state();
          this.publishStatus(result);
          if (action === "cancel") this.clearCredentials();
        }
      }
    } catch (error) {
      if (generation === this.generation) {
        this.current.error = safeError(error); this.current.phase = "error";
        if (["AUTH", "KEY_FORMAT", "HOST_KEY_CHANGED", "ABORTED", "NETWORK", "TIMEOUT", "INVALID_RESPONSE", "RESPONSE_LIMIT", "REMOTE_COMMAND"].includes(this.current.error.code) || action === "cancel") this.clearCredentials();
        if (this.current.error.code === "HOST_KEY_CHANGED" && this.current.identity) { this.current.identity.trusted = false; this.current.identity.changed = true; this.observed = undefined; }
      }
    } finally {
      if (generation === this.generation) { this.current.busy = false; this.operation = undefined; this.notify(); }
    }
    return this.state();
  }
  private endpoint(): SshEndpoint { if (!this.current.endpoint) throw new SshError("INPUT", "Сначала укажите SSH-сервер."); return this.current.endpoint; }
  private pin(endpoint: SshEndpoint): SshHostKey {
    const pin = this.pins.get(pinId(endpoint));
    if (!pin || !this.current.identity?.trusted || pin.fingerprint !== this.current.identity.fingerprint) throw new SshError("UNTRUSTED_HOST", "Сначала проверьте и подтвердите SSH-ключ сервера.");
    return pin;
  }
  private async request(action: InstallerAction, data: JsonObject, endpoint: SshEndpoint, pin: SshHostKey, bundle = this.recoveryBundle): Promise<JsonObject> {
    if (!bundle) throw new InstallFailure("TICKET_INVALID");
    const payload = bundle.payload(action, data);
    try { return parseInstallerReply(await this.transport.installer(endpoint, this.credentials!, pin, payload, this.operation!.signal, action === "plan" ? 180_000 : 60_000)); }
    finally { payload.fill(0); }
  }
  private createTicket(endpoint: SshEndpoint, pin: SshHostKey): InstallTicket {
    return { endpoint: { ...endpoint }, hostFingerprint: pin.fingerprint, plan: this.plan!, jobId: this.plan!.existingJobId ?? randomUUID(), planHash: this.plan!.existingPlanHash ?? this.plan!.hash };
  }
  private async saveTicket(): Promise<void> {
    const ticket = this.ticket!;
    await atomicWrite(this.ticketFile, JSON.stringify({ schema: 1, endpoint: ticket.endpoint, hostFingerprint: ticket.hostFingerprint, jobId: ticket.jobId, planHash: ticket.planHash, plan: jsonObject(ticket.plan.json) }));
  }
  private publishPlan(): void { if (this.plan) { const { json: _json, ...publicPlan } = this.plan; this.current.plan = publicPlan; } }
  private publishTicket(): void { if (this.ticket) this.current.ticket = { jobId: this.ticket.jobId, domain: this.ticket.plan.options.domain, publicOrigin: this.ticket.plan.publicOrigin, ...this.ticket.endpoint, planHash: this.ticket.planHash }; }
  private publishStatus(value: JsonObject): void {
    const status = parseInstallStatus(value, this.ticket!);
    if (status.errorCode) status.errorMessage = installerMessage(status.errorCode);
    this.current.status = status;
    if (status.terminal) this.clearCredentials();
    this.current.phase = status.state === "completed" ? "completed" : "running";
  }
}
