import { CircleCheck, CircleHelp, CircleX, TriangleAlert } from "lucide-react";
import type { SshInstallerState } from "../../platform/desktop-contracts";

type Preflight = NonNullable<SshInstallerState["preflight"]>;
type Plan = NonNullable<SshInstallerState["plan"]>;

const checkLevels = {
  pass: { icon: CircleCheck, label: "Готово", priority: 3 },
  warn: { icon: TriangleAlert, label: "Обратите внимание", priority: 1 },
  blocked: { icon: CircleX, label: "Нужно исправить", priority: 0 },
  unknown: { icon: CircleHelp, label: "Проверьте вручную", priority: 2 },
};

function priority({ id, level }: Preflight["checks"][number]) {
  if (id === "port-tcp-443" && (level === "warn" || level === "blocked"))
    return -1;
  return checkLevels[level].priority;
}

export function DesktopPreflightChecks({ report }: { report: Preflight }) {
  const checks = [...report.checks].sort((a, b) => priority(a) - priority(b));
  return (
    <>
      <div className="desktop-ssh-section-heading">
        <h2>Проверка сервера</h2>
        <span>
          Пройдено {checks.filter((check) => check.level === "pass").length} из{" "}
          {checks.length}
        </span>
      </div>
      <p className="field-hint" role="status">
        {report.ready
          ? "Можно подготовить план. Проверьте предупреждения перед установкой."
          : "Для продолжения устраните блокирующие замечания и повторите проверку."}
      </p>
      <ul className="desktop-ssh-checks">
        {checks.map((check) => {
          const { icon: StatusIcon, label } = checkLevels[check.level];
          return (
            <li key={check.id} data-level={check.level}>
              <div>
                <strong>{check.title}</strong>
                <span className="desktop-ssh-check-status">
                  <StatusIcon size={14} aria-hidden="true" />
                  {label}
                </span>
              </div>
              <p>{check.detail}</p>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function serviceLabel(owner?: string) {
  return (
    owner
      ?.split(",")
      .map((name) =>
        name.startsWith("docker:") ? "контейнер Docker " + name.slice(7) : name,
      )
      .join(", ") || "сервер не сообщил имя службы"
  );
}

export function DesktopInstallNetwork({ plan }: { plan: Plan }) {
  const { publicOrigin, httpsPort, nginxProxyPort, httpMode, owner443 } = plan;
  const { domain } = plan.options;
  return (
    <section
      className="desktop-ssh-note desktop-ssh-network-plan"
      aria-label="Адрес и порты MeetSpace"
    >
      <strong>{publicOrigin}</strong>
      {httpsPort !== 443 && (
        <p>
          Порт 443 занят ({serviceLabel(owner443)}). Эта служба продолжит
          работу. MeetSpace будет использовать отдельный порт TCP {httpsPort}.
          Указывайте его при подключении.
        </p>
      )}
      {nginxProxyPort !== undefined ? (
        <p>
          <strong>Общий порт 443 с Nginx.</strong> Установщик добавит отдельный
          сайт {domain} и применит настройки без остановки Nginx. Внутренний
          адрес <code>127.0.0.1:{nginxProxyPort}</code> останется доступен
          только на сервере.
        </p>
      ) : httpMode === "nginx" ? (
        <p>
          Установщик добавит в действующий Nginx сайт {domain} только на порту
          80 для проверки домена и перенаправления на {publicOrigin}. Nginx
          применит настройки без остановки.
        </p>
      ) : httpMode === "external" ? (
        <p>
          <strong>Порт 80 обслуживает другой веб-сервер.</strong> Для выпуска и
          продления сертификата настройте на нём выдачу файлов по адресу{" "}
          <code>http://{domain}/.well-known/acme-challenge/</code> из каталога{" "}
          <code>
            /var/lib/meetspace-acme/{domain}/.well-known/acme-challenge/
          </code>
          . Установщик проверит доступ до запуска Docker.
        </p>
      ) : null}
      <p>
        Откройте на сервере и у провайдера TCP 80, {httpsPort}, 3478, 5349,
        50010 и UDP 3478, 50010, 49160–49259. Docker может обходить правила UFW.
      </p>
    </section>
  );
}
