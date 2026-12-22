import { isIP } from "node:net";
import { jsonObject, type InstallTlsMode } from "./protocol";
import { normalizeDomain, SshError, type PreflightCheck, type PreflightReport } from "./types";

// User values arrive as JSON on stdin. Every subprocess uses a fixed executable and argv; no shell.
const probe = String.raw`import json,os,platform,re,shutil,subprocess,sys
p=json.load(sys.stdin)
def run(args):
    try:
        r=subprocess.run(args,stdin=subprocess.DEVNULL,capture_output=True,text=True,errors="replace",timeout=4)
        # A partial listener list could make a busy port appear available.
        return (r.returncode,r.stdout) if len(r.stdout)<=4194304 else (125,"")
    except Exception: return (125,"")
def inspect(args):
    if d["sudo"]=="noninteractive":
        code,out=run(["sudo","-n"]+args)
        if code==0: return code,out
    return run(args)
def ips(host):
    code,out=run(["getent","ahosts",host])
    return sorted(set(line.split()[0] for line in out.splitlines() if line.split()))[:9] if code==0 else []
d={"protocol":"MSPF3","kernel":platform.system(),"arch":platform.machine(),"cpu":os.cpu_count(),"uid":os.getuid()}
release={}
try:
    for line in open("/etc/os-release"):
        k,sep,v=line.strip().partition("=")
        if sep: release[k]=v.strip(chr(34))
except OSError: pass
d.update(distro=release.get("ID","unknown"),distroVersion=release.get("VERSION_ID","unknown"))
try: d["ramKiB"]=next(int(line.split()[1]) for line in open("/proc/meminfo") if line.startswith("MemTotal:"))
except Exception: d["ramKiB"]=None
try: d["diskKiB"]=shutil.disk_usage("/opt/meetspace" if os.path.isdir("/opt/meetspace") else "/opt").free//1024
except OSError: d["diskKiB"]=None
d["sudo"]="root" if d["uid"]==0 else ("noninteractive" if run(["sudo","-n","true"])[0]==0 else "unavailable")
docker=["docker","--host","unix:///var/run/docker.sock"]
code,out=run(["docker","--version"]); d["docker"]=out.strip() if code==0 else "missing"
d["dockerAccess"]=run(docker+["info","--format","{{.ServerVersion}}"])[0]==0
code,out=run(["docker","compose","version","--short"]); d["compose"]=out.strip() if code==0 else "missing"
code,out=run(docker+["ps","-a","--format","{{.Names}}"])
d["existingContainers"]=any(any(x in line.lower() for x in ["meetspace","meetrix","meeting"]) for line in out.splitlines()) if code==0 else None
d["existingPaths"]=any(os.path.isdir(x) for x in ["/opt/meetrix","/etc/meetrix","/opt/meetspace","/etc/meetspace"])
service=r"[A-Za-z0-9][A-Za-z0-9_.+-]{0,62}"
owners={80:set(),443:set()}
tcp_checks={80,443,3478,5349,50010,19080}
udp_checks={3478,50010,*range(49160,49260)}
def ports(tcp):
    if tcp:
        code,out=inspect(["ss","-H","-ltnp"])
        if code: code,out=run(["ss","-H","-ltn"])
    else:
        code,out=run(["ss","-H","-lun"])
    if code!=0: return None
    result=set()
    for line in out.splitlines():
        if not line.strip(): continue
        cols=line.split(maxsplit=5)
        if len(cols)<5 or not cols[3].rsplit(":",1)[-1].isdigit(): return None
        port=int(cols[3].rsplit(":",1)[-1])
        if port not in (tcp_checks if tcp else udp_checks): continue
        result.add(port)
        if tcp and port in owners:
            names=re.findall(r'\("([^"]+)",pid=\d+,',cols[5]) if len(cols)>5 else []
            owners[port].update(name if re.fullmatch(service,name) else "" for name in names or [""])
    if tcp:
        # Docker NAT may have no socket in ss. Only the host side of TCP publications counts.
        code,out=inspect(docker+["ps","--format","{{.Names}} {{.Ports}}"])
        for line in out.splitlines() if code==0 else []:
            name,_,mappings=line.partition(" ")
            for match in re.finditer(r":(\d+)(?:-(\d+))?->\d+(?:-\d+)?/tcp\b",mappings):
                for port in tcp_checks:
                    if int(match[1])<=port<=int(match[2] or match[1]):
                        result.add(port)
                        if port in owners:
                            owners[port].discard("docker-proxy")
                            owners[port].add("docker:"+name if re.fullmatch(service,name) else "docker-proxy")
    return sorted(result)
d["tcpPorts"]=ports(True)
d["udpPorts"]=ports(False)
nginx=d["tcpPorts"] is not None and run(["systemctl","is-active","--quiet","nginx"])[0]==0
d["nginxPorts"]=[port for port,names in owners.items() if nginx and names=={"nginx"}]
for port,names in owners.items():
    d["owners"+str(port)]=sorted(names-{""})[:4] if d["tcpPorts"] is not None else []
d["domainIps"]=ips(p["domain"]); d["hostIps"]=ips(p["host"])
code,out=run(["ufw","status"]); d["firewall"]="ufw-active" if code==0 and "Status: active" in out else "unknown"
d["complete"]=True
print(json.dumps(d,separators=(",",":")))
`;
export const PREFLIGHT_COMMAND = "LC_ALL=C /usr/bin/python3 -c '" + probe.replace(/'/g, "'\\''") + "'";
const expectedFields = ["protocol", "kernel", "arch", "cpu", "uid", "distro", "distroVersion", "ramKiB", "diskKiB", "sudo", "docker", "dockerAccess", "compose", "existingContainers", "existingPaths", "tcpPorts", "udpPorts", "domainIps", "hostIps", "firewall", "complete"];
const webProbeFields = [...expectedFields, "owners80", "owners443", "nginxPorts"];
function validOwners(names: unknown, busy: boolean): names is string[] {
  return Array.isArray(names) && names.length <= (busy ? 4 : 0) && new Set(names).size === names.length &&
    names.every(name => typeof name === "string" && /^(?:docker:)?[A-Za-z0-9][A-Za-z0-9_.+-]{0,62}$/.test(name));
}
function ownerLabel(names: string[]): string {
  return names.map(name => name.startsWith("docker:") ? `контейнер Docker «${name.slice(7)}»` :
    name === "nginx" ? "Nginx" : name).join(", ") || "сервер не сообщил имя службы";
}
// IANA special-purpose ranges are not usable as a public server address. The
// two globally reachable exceptions in 192.0.0.0/24 are retained; multicast is
// excluded separately. No external IP-discovery service or domain-IP guess.
function publicIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b, c, d] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && c === 0 && d !== 9 && d !== 10) ||
      (b === 0 && c === 2) || (b === 88 && c === 99) || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
export function analyzePreflight(domainInput: string, stdout: string, sshHost: string, tlsMode: InstallTlsMode = "letsencrypt"): PreflightReport {
  const domain = normalizeDomain(domainInput);
  const invalid = () => { throw new SshError("INVALID_RESPONSE", "Сервер вернул неполный или некорректный результат проверки."); };
  if (Buffer.byteLength(stdout) > 64 * 1024) return invalid();
  let data: Record<string, unknown>;
  try { data = jsonObject(stdout); } catch { return invalid(); }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.complete !== true) return invalid();
  const fields = data.protocol === "MSPF3" ? webProbeFields : data.protocol === "MSPF2" ? expectedFields : null;
  if (!fields || Object.keys(data).length !== fields.length || fields.some(field => !(field in data))) return invalid();
  for (const field of ["kernel", "arch", "distro", "distroVersion", "sudo", "docker", "compose", "firewall"]) if (typeof data[field] !== "string" || (data[field] as string).length > 512 || /[\u0000-\u001f\u007f]/.test(data[field] as string)) return invalid();
  for (const field of ["cpu", "ramKiB", "diskKiB", "uid"]) if (data[field] !== null && (!Number.isSafeInteger(data[field]) || Number(data[field]) < 0 || Number(data[field]) > 1_000_000_000_000)) return invalid();
  if (!["root", "noninteractive", "unavailable"].includes(data.sudo as string) || typeof data.dockerAccess !== "boolean" || typeof data.existingPaths !== "boolean" || (data.existingContainers !== null && typeof data.existingContainers !== "boolean")) return invalid();
  for (const field of ["tcpPorts", "udpPorts"]) if (data[field] !== null && (!Array.isArray(data[field]) || (data[field] as unknown[]).length > 8192 || (data[field] as unknown[]).some((port) => !Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535))) return invalid();
  for (const field of ["domainIps", "hostIps"]) if (!Array.isArray(data[field]) || (data[field] as unknown[]).length > 8 || (data[field] as unknown[]).some((ip) => typeof ip !== "string" || !isIP(ip))) return invalid();
  const tcp = data.tcpPorts as number[] | null;
  const udp = data.udpPorts as number[] | null;
  const { owners80 = [], owners443 = [], nginxPorts = [] } = data;
  if (!validOwners(owners80, !!tcp?.includes(80)) || !validOwners(owners443, !!tcp?.includes(443)) ||
    !Array.isArray(nginxPorts) || nginxPorts.length > 2 || new Set(nginxPorts).size !== nginxPorts.length ||
    nginxPorts.some(port => port === 80 ? owners80.join() !== "nginx" : port !== 443 || owners443.join() !== "nginx")) return invalid();
  const existing = Boolean(data.existingPaths || data.existingContainers);
  const checks: PreflightCheck[] = [];
  const add = (id: string, title: string, level: PreflightCheck["level"], detail: string) => checks.push({ id, title, level, detail });
  const supported = data.kernel === "Linux" && data.distro === "ubuntu" && ["22.04", "24.04"].includes(data.distroVersion as string);
  add("os", "Операционная система", supported ? "pass" : "blocked", supported
    ? `Ubuntu ${data.distroVersion} LTS подходит для установки.`
    : `Обнаружена система ${data.distro} ${data.distroVersion}. Выберите сервер с Ubuntu 22.04 или 24.04 LTS.`);
  const archSupported = ["aarch64", "arm64", "x86_64", "amd64"].includes(data.arch as string);
  add("arch", "Архитектура", archSupported ? "pass" : "blocked", archSupported
    ? `Архитектура ${data.arch} поддерживается.` : `Для ${data.arch} нет сборки. Нужен сервер ARM64 или x64.`);
  add("cpu", "Процессор", data.cpu === null ? "unknown" : Number(data.cpu) < 2 ? "blocked" : "pass", data.cpu === null
    ? "Не удалось определить число ядер. Понадобится минимум 2 ядра."
    : `Доступно ${data.cpu} vCPU. Нужно минимум 2, для стандартной установки — 4.`);
  for (const [id, field, title, minimum] of [["ram", "ramKiB", "Оперативная память", 3], ["disk", "diskKiB", "Свободное место", 18]] as const) {
    const gib = data[field] === null ? null : Number(data[field]) / 1_048_576;
    const recoveryDisk = id === "disk" && existing;
    const required = recoveryDisk ? 2 : minimum;
    const level = gib === null ? "unknown" : gib < required ? "blocked" : gib < minimum ? "warn" : "pass";
    const guidance = recoveryDisk
      ? "Для восстановления нужно 2 ГиБ, для новой установки — от 18 ГиБ."
      : id === "ram" ? "Нужно минимум 3 ГиБ, для стандартной установки — 7 ГиБ."
      : "Нужно минимум 18 ГиБ, для стандартной установки — 30 ГиБ. Учтите место для записей встреч.";
    const available = gib === null ? "Не удалось определить объём." : `Доступно ${(Math.floor(gib * 10) / 10).toLocaleString("ru-RU")} ГиБ.`;
    add(id, title, level, `${available} ${guidance}`);
  }
  add("sudo", "Права установки", data.sudo === "unavailable" ? "blocked" : "pass", data.sudo === "root"
    ? "Подключение от имени root." : data.sudo === "noninteractive" ? "Команды sudo выполняются без запроса пароля."
    : "Подключитесь от имени root или пользователя с доступом к sudo без пароля.");
  add("docker", "Docker", data.docker === "missing" || !data.dockerAccess ? "warn" : "pass", data.docker === "missing"
    ? "Docker не найден. Мастер предложит установить его после подтверждения плана."
    : `${data.docker}. ${data.dockerAccess ? "Служба доступна." : "Мастер повторно проверит доступ к службе с правами администратора."}`);
  const composeVersion = /^v?([0-9]+)\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.exec(data.compose as string);
  const composeMajor = composeVersion ? Number(composeVersion[1]) : 0;
  const composeSupported = Number.isSafeInteger(composeMajor) && composeMajor >= 2;
  add("compose", "Docker Compose", composeSupported ? "pass" : "warn", data.compose === "missing"
    ? "Compose не найден. Мастер включит его установку в план."
    : `Версия ${data.compose}.${composeSupported ? "" : " Требуется Compose v2 или новее."}`);
  add("existing-install", "Существующая установка", existing ? "warn" : "unknown", existing
    ? "Найдены файлы или контейнеры MeetSpace. Мастер проверит, можно ли продолжить прежнюю установку."
    : "В стандартных каталогах MeetSpace не найден. Мастер дополнительно проверит данные Docker.");

  const shared = !existing && tlsMode !== "custom" && nginxPorts.length > 0 &&
    [80, 443].every(port => !tcp?.includes(port) || nginxPorts.includes(port));
  for (const [protocol, ports, used] of [["TCP", [80, 443, 3478, 5349, 50010], tcp], ["UDP", [3478, 50010], udp]] as const) {
    for (const port of ports) {
      const id = `port-${protocol.toLowerCase()}-${port}`, title = `Порт ${port}/${protocol}`;
      if (used === null) {
        add(id, title, "unknown", "Не удалось проверить порт. Убедитесь, что на сервере доступна команда ss.");
      } else if (!used.includes(port)) {
        add(id, title, "pass", "Порт свободен на сервере.");
      } else if (port === 80 || port === 443) {
        const owner = ownerLabel(port === 443 ? owners443 : owners80);
        let next: string;
        if (existing) next = "Мастер сверит настройки портов с сохранённым планом.";
        else if (tlsMode === "custom") next = "Для своего сертификата нужны свободные порты 80 и 443. Чтобы сохранить текущую службу, выберите Let’s Encrypt и повторите проверку.";
        else if (shared) next = `Мастер проверит, можно ли добавить отдельный сайт ${domain} в действующий Nginx без остановки службы.`;
        else if (port === 443) next = "Мастер подберёт отдельный HTTPS-порт в диапазоне 8443–8542 и покажет полный адрес в плане. Текущая служба сохранит порт 443.";
        else if (nginxPorts.includes(80)) next = "Мастер проверит, можно ли использовать Nginx для выпуска и продления сертификата.";
        else next = "Для выпуска и продления сертификата настройте в этой службе доступ к файлам проверки домена. Путь будет указан в плане.";
        add(id, title, tlsMode === "custom" && !existing ? "blocked" : "warn", `Порт занят (${owner}). ${next}`);
      } else {
        add(id, title, existing ? "warn" : "blocked", existing
          ? "Порт занят. Мастер проверит существующую установку."
          : "Порт занят другой службой. Для новой установки нужен сервер со свободным портом.");
      }
    }
  }
  if (shared && tcp?.includes(19080)) add("port-tcp-19080", "Внутренний порт 19080/TCP", "warn",
    "Порт занят. Мастер проверит другие внутренние порты для связи с Nginx. Открывать их в интернете не нужно.");
  const relayBusy = udp?.some(p => p >= 49160 && p <= 49259);
  add("relay", "TURN 49160–49259/UDP", udp === null ? "unknown" : relayBusy ? (existing ? "warn" : "blocked") : "pass",
    udp === null ? "Не удалось проверить порты для передачи аудио и видео." : relayBusy
    ? "Часть портов занята. Для новой установки нужен весь диапазон." : "Порты для передачи аудио и видео свободны на сервере.");
  const domainIps = data.domainIps as string[], hostIps = data.hostIps as string[];
  const candidates = [...new Set(hostIps.filter(publicIpv4))];
  const endpointFamily = isIP(sshHost);
  const detectedIpv4 = candidates.length === 1 && endpointFamily !== 6 &&
    (endpointFamily !== 4 || candidates[0] === sshHost) ? candidates[0] : undefined;
  add("public-ipv4", "Публичный адрес сервера", detectedIpv4 ? "pass" : "blocked", detectedIpv4
    ? `Сервер доступен по адресу ${detectedIpv4}.`
    : candidates.length > 1
      ? "SSH-адрес соответствует нескольким публичным IPv4. Укажите конкретный публичный IPv4 в адресе SSH-хоста и повторите проверку."
      : "Не удалось однозначно определить публичный IPv4 по SSH-адресу. Укажите публичный IPv4 в адресе SSH-хоста и повторите проверку. Локальный адрес или только IPv6 не подходит для этой установки.");
  // Both signed installers require the domain to resolve exclusively to the VPS IPv4.
  const dnsMatches = !!detectedIpv4 && domainIps.length > 0 && domainIps.every(ip => ip === detectedIpv4);
  add("dns", "DNS домена", dnsMatches ? "pass" : "warn", dnsMatches
    ? `${domain} указывает на ${detectedIpv4}.`
    : `${domainIps.length ? `${domain} указывает на ${domainIps.join(", ")}.` : `Не найден IP-адрес для ${domain}.`} Нужна одна запись A для ${detectedIpv4 ?? "публичного IPv4 сервера"} без дополнительных записей A и AAAA.`);
  add("firewall", "Доступ из интернета", "unknown",
    `${data.firewall === "ufw-active" ? "На сервере включён UFW. " : ""}Внешний доступ не проверен. Откройте порты из плана на сервере и у провайдера.`);
  return { domain, tlsMode, ...(detectedIpv4 ? { publicIpv4: detectedIpv4 } : {}), ready: !checks.some((check) => check.level === "blocked"), checks, checkedAt: new Date().toISOString() };
}
