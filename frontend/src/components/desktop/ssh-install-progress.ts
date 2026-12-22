export const INSTALL_PHASES = [
  {
    id: "docker",
    title: "Подготовка Docker",
    description: "Проверяем Docker и плагины, указанные в плане.",
  },
  {
    id: "source",
    title: "Проверка исходного кода",
    description:
      "Загружаем исходники и сверяем файлы с контрольными суммами из плана.",
  },
  {
    id: "images",
    title: "Сборка компонентов",
    description:
      "Собираем Docker-образы на сервере. Сборка одного образа может занять до часа.",
  },
  {
    id: "configuration",
    title: "Настройка сервера",
    description: "Создаём конфигурацию, ключи доступа и закрытые тома Docker.",
  },
  {
    id: "dependencies",
    title: "База данных, очередь и хранилище",
    description: "Запускаем PostgreSQL, Redis, RabbitMQ и файловое хранилище.",
  },
  {
    id: "backup",
    title: "Резервная копия",
    description:
      "Перед миграцией сохраняем локальную копию существующей базы данных.",
  },
  {
    id: "migrations",
    title: "Миграции базы данных",
    description: "Обновляем структуру базы для выбранной версии MeetSpace.",
  },
  {
    id: "https",
    title: "Сертификат HTTPS",
    description: "Настраиваем сертификат для защищённого подключения.",
  },
  {
    id: "services",
    title: "Запуск MeetSpace",
    description: "Запускаем сервисы встреч, сообщений и файлов.",
  },
  {
    id: "readiness",
    title: "Проверка готовности",
    description:
      "Проверяем сервисы MeetSpace, HTTPS и авторизацию TURN с сервера.",
  },
] as const;

export interface InstallProgressStatus {
  state: string;
  phase: string;
  completedPhases: readonly string[];
}

export type InstallProgressStepState =
  "completed" | "current" | "pending" | "stopped";

export interface InstallProgress {
  /** Share of server-confirmed steps, not elapsed time or bytes transferred. */
  percent: number | null;
  completedCount: number;
  total: number;
  /** Zero-based active/stopped step, never an inferred next step. */
  currentIndex: number | null;
  phaseTitle: string;
  detail?: string;
  steps: Array<{
    id: (typeof INSTALL_PHASES)[number]["id"];
    title: string;
    description: string;
    state: InstallProgressStepState;
  }>;
}

const componentLabels: Readonly<Record<string, string>> = {
  api: "API сервера",
  "media-worker": "обработка записей",
  "record-worker": "запись встреч",
  worker: "фоновые задачи",
  "product-worker": "уведомления и события",
  "live-worker": "трансляции",
  frontend: "веб-интерфейс",
  minio: "хранилище файлов",
  certbot: "сертификаты HTTPS",
  coturn: "соединения для звонков",
  postgres: "база данных",
  proxy: "веб-сервер",
  rabbitmq: "очередь задач",
  redis: "кеш сервера",
};

const knownStates = new Set([
  "running",
  "cancel_requested",
  "cancelled",
  "needs_recovery",
  "failed",
  "completed",
]);
const stoppedStates = new Set(["cancelled", "needs_recovery", "failed"]);

function phasesForMode(imageMode: "images" | "source") {
  return INSTALL_PHASES.map((phase) => {
    if (imageMode !== "images") return phase;
    if (phase.id === "source")
      return {
        ...phase,
        title: "Проверка готового выпуска",
        description:
          "Сверяем файлы конфигурации с выбранной версией MeetSpace.",
      };
    if (phase.id === "images")
      return {
        ...phase,
        title: "Загрузка Docker-образов",
        description:
          "Проверяем пакет выпуска и импортируем образы для архитектуры сервера.",
      };
    return phase;
  });
}

function phaseIndex(phase: string): number {
  const group = phase.split(":", 1)[0];
  return INSTALL_PHASES.findIndex(({ id }) => id === group);
}

function componentDetail(
  phase: string,
  imageMode: "images" | "source" = "source",
): string | undefined {
  if (!phase.startsWith("images:")) return undefined;
  const id = phase.slice("images:".length);
  if (imageMode === "images") {
    const operations: Readonly<Record<string, string>> = {
      download: "Скачиваем архив готовых Docker-образов",
      verify: "Проверяем целостность и состав Docker-образов",
      load: "Импортируем проверенные образы в Docker",
    };
    if (Object.hasOwn(operations, id)) return operations[id];
  }
  const component = Object.hasOwn(componentLabels, id)
    ? componentLabels[id]
    : undefined;
  // The signed runner reports image subtasks after they finish, not on start.
  return component ? `Подготовлен компонент: ${component}` : undefined;
}

/** Human-readable event labels; never echo unknown remote phase strings. */
export function installPhaseLabel(
  phase: string,
  imageMode: "images" | "source" = "source",
): string {
  if (phase === "queued") return "Ожидание запуска";
  if (phase === "resuming") return "Возобновление установки";
  const component = componentDetail(phase, imageMode);
  if (component) return component;
  return (
    phasesForMode(imageMode)[phaseIndex(phase)]?.title ?? "Этап уточняется"
  );
}

/** No timer or event count contributes to progress: only confirmed checkpoints. */
export function deriveInstallProgress(
  status?: InstallProgressStatus | null,
  imageMode: "images" | "source" = "source",
): InstallProgress {
  const phases = phasesForMode(imageMode);
  const total = INSTALL_PHASES.length;
  // The IPC parser enforces this same ordered prefix. Keep the view conservative
  // if a future status is incomplete, repeated or inconsistent.
  let completedCount = 0;
  while (
    completedCount < total &&
    status?.completedPhases[completedCount] ===
      INSTALL_PHASES[completedCount].id
  ) {
    completedCount += 1;
  }
  const knownState = !!status && knownStates.has(status.state);
  const confirmedComplete =
    status?.state === "completed" &&
    completedCount === total &&
    status.completedPhases.length === total;
  const reportedIndex = status ? phaseIndex(status.phase) : -1;
  const currentIndex =
    knownState &&
    status?.state !== "completed" &&
    reportedIndex >= completedCount &&
    reportedIndex >= 0
      ? reportedIndex
      : null;

  let phaseTitle = "Проверяем состояние установки";
  let detail: string | undefined;
  if (confirmedComplete) {
    phaseTitle = "Сервер MeetSpace готов";
  } else if (knownState && status) {
    if (completedCount === total || status.state === "completed") {
      phaseTitle = "Подтверждение завершения";
      detail = "Ожидаем итоговое подтверждение от сервера.";
    } else if (currentIndex !== null) {
      phaseTitle = phases[currentIndex].title;
      detail = componentDetail(status.phase, imageMode);
    } else if (reportedIndex >= 0 && reportedIndex < completedCount) {
      phaseTitle = "Переход к следующему этапу";
      detail = `Завершён этап: ${phases[reportedIndex].title}`;
    } else {
      phaseTitle = installPhaseLabel(status.phase, imageMode);
    }
  }

  return {
    percent: confirmedComplete
      ? 100
      : knownState && completedCount < total && status?.state !== "completed"
        ? Math.floor((completedCount / total) * 100)
        : null,
    completedCount,
    total,
    currentIndex,
    phaseTitle,
    detail,
    steps: phases.map((step, index) => ({
      ...step,
      state:
        index < completedCount
          ? "completed"
          : index === currentIndex
            ? stoppedStates.has(status?.state ?? "")
              ? "stopped"
              : "current"
            : "pending",
    })),
  };
}
