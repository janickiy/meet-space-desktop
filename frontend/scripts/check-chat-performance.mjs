// Node 24, development React. Use an isolated DOM dependency, e.g.
// T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts --no-save jsdom@27.3.0
// NODE_PATH="$T/node_modules" node frontend/scripts/check-chat-performance.mjs
// CHAT_BASELINE=/path/to/baseline/frontend replaces only ChatPanel.tsx for A/B.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM('<div id="root"></div>', {
  url: "https://fixture.invalid",
  pretendToBeVisual: true,
});
const { window } = dom;
const { document, HTMLElement, Element } = window;
let markerObserver;
Object.assign(globalThis, {
  window,
  document,
  localStorage: window.localStorage,
  HTMLElement,
  Element,
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
  IntersectionObserver: class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(node) {
      if (node.classList.contains("chat-read-marker")) markerObserver = this;
    }
    disconnect() {
      if (markerObserver === this) markerObserver = undefined;
    }
  },
  IS_REACT_ACT_ENVIRONMENT: true,
  fixtureUser: { id: "a", displayName: "Fixture" },
  rowVisits: 0,
});
// jsdom has no layout engine. Simulate ordered, variable-height rows and a 200px viewport.
let first = 101,
  last = 300,
  top = 0,
  rectReads = 0;
const y = (i) => i * 40 + Math.floor(i / 10) * 20;
const height = () => y(last + 1) - y(first);
const list = () => document.querySelector(".chat-messages");
Object.defineProperties(HTMLElement.prototype, {
  scrollHeight: {
    get() {
      return this.classList.contains("chat-messages") ? height() : 24;
    },
  },
  clientHeight: {
    get() {
      return 200;
    },
  },
  scrollTop: {
    get() {
      return top;
    },
    set(value) {
      top = Math.max(0, Math.min(value, height() - 200));
    },
  },
});
HTMLElement.prototype.getBoundingClientRect = function () {
  let start = 0,
    end = 200;
  const match = this.dataset.testid?.match(/^chat-message-m(\d+)$/);
  if (match) {
    rectReads++;
    start = y(+match[1]) - y(first) - top;
    end = y(+match[1] + 1) - y(first) - top;
  } else if (this.classList.contains("chat-read-marker")) {
    end = height() - top;
    start = end - 1;
  }
  return {
    top: start,
    bottom: end,
    left: 0,
    right: 400,
    width: 400,
    height: end - start,
  };
};
HTMLElement.prototype.getClientRects = function () {
  return [this.getBoundingClientRect()];
};
HTMLElement.prototype.scrollIntoView = function () {
  list().scrollTop += this.getBoundingClientRect().top - 80;
};
const { createElement: h, Profiler, act, version } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { MemoryRouter } = await import("react-router");
const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  define: { __DESKTOP_BUILD__: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  logLevel: "silent",
  plugins: [
    {
      name: "fixture-chat",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/src/auth.tsx"))
          return "export function useAuth(){return {user:globalThis.fixtureUser}}";
        if (
          id.endsWith("/src/components/ChatPanel.tsx") &&
          process.env.CHAT_BASELINE
        )
          return readFileSync(
            resolve(process.env.CHAT_BASELINE, "src/components/ChatPanel.tsx"),
            "utf8",
          );
        if (id.endsWith("/src/components/ChatMessageActions.tsx")) {
          assert.match(source, /const trigger = useRef/);
          return source.replace(
            "const trigger = useRef",
            "globalThis.rowVisits++; const trigger = useRef",
          );
        }
      },
    },
  ],
});
const key = ["personal-chat", "thread", "a"];
const client = new QueryClient({
  defaultOptions: {
    queries: { gcTime: 0, staleTime: Infinity },
    mutations: { gcTime: 0 },
  },
});
const root = createRoot(document.getElementById("root"));
const commits = [],
  cursors = [],
  marks = [],
  contexts = [];
const stats = {
  node: process.version,
  react: version,
  arch: process.arch,
  platform: process.platform,
};
const row = (n) =>
  document.querySelector('[data-testid="chat-message-m' + n + '"]');
const button = (name) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === name,
  );
const message = (n) => ({
  id: "m" + n,
  sequence: String(n),
  senderId: n % 2 ? "b" : "a",
  senderName: n % 2 ? "B" : "A",
  version: 1,
  createdAt: new Date(2026, 1, 1, 20, n).toISOString(),
  text: "message " + n,
  attachments:
    n % 10
      ? []
      : [
          {
            id: "file-" + n,
            filename: n + ".png",
            size: 2048,
            mimeType: "image/png",
            status: "ready",
          },
        ],
});
const page = (a, b) =>
  Array.from({ length: b - a + 1 }, (_, i) => message(a + i));
const transport = {
  async messages(_, cursor) {
    cursors.push(cursor ?? null);
    if (cursor) {
      first = 51;
      return { items: page(51, 101) };
    }
    return { items: page(101, last), nextCursor: "older" };
  },
  async messageContext(_, id) {
    contexts.push(id);
    return { items: page(first, last) };
  },
  async chatRead() {
    return { item: { unreadCount: 7 } };
  },
  async markChatRead(_, id) {
    marks.push(id);
    return {};
  },
};
const flush = () => act(() => delay(12));
const scroll = async (pos) => {
  await act(() => {
    list().scrollTop = pos;
    list().dispatchEvent(new window.Event("scroll"));
  });
};
const press = async (target, key) => {
  await act(() => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
};
const changeHistory = async (fn) => {
  await act(async () => {
    client.setQueryData(key, (d) => ({
      ...d,
      pages: d.pages.map((p, i) => (i ? p : { ...p, items: fn(p.items) })),
    }));
    await delay(12);
  });
};
const failures = [];
try {
  const { MessageThread } = await server.ssrLoadModule(
    "/src/components/ChatPanel.tsx",
  );
  const { setDesktopServer } = await server.ssrLoadModule(
    "/src/platform/urls.ts",
  );
  setDesktopServer({ id: "fixture", origin: "https://fixture.invalid" });
  async function render(extra = {}) {
    await act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client },
          h(
            MemoryRouter,
            null,
            h(
              Profiler,
              { id: "chat", onRender: (_id, _phase, ms) => commits.push(ms) },
              h(MessageThread, {
                scopeId: "thread",
                personal: true,
                transport,
                ...extra,
              }),
            ),
          ),
        ),
      ),
    );
    await flush();
  }
  await render();
  assert.equal(document.querySelectorAll("article.chat-message").length, 200);
  assert.equal(document.querySelectorAll(".chat-attachment").length, 20);
  assert.equal(document.querySelectorAll(".chat-day-label").length, 2);
  assert.ok(globalThis.rowVisits >= 200);
  assert.equal(top, height() - 200);
  assert.equal(
    document.querySelector('[data-testid="chat-unread"]').textContent,
    "7",
  );
  const target = row(240),
    file = target.querySelector(".chat-file-download");
  assert.match(file.getAttribute("aria-label"), /240.png/);
  const input = document.querySelector("textarea");
  input.focus();
  async function type() {
    await act(() => {
      Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      ).set.call(input, input.value + "x");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  }
  await scroll(5700);
  for (let i = 0; i < 3; i++) await type();
  globalThis.rowVisits = 0;
  commits.length = 0;
  for (let i = 0; i < 10; i++) await type();
  assert.equal(input.value, "x".repeat(13));
  assert.equal(input.selectionStart, 13);
  assert.equal(document.activeElement, input);
  assert.equal(top, 5700);
  assert.equal(commits.length, 10);
  stats.typing = {
    history: 200,
    keys: 10,
    actionRenders: globalThis.rowVisits,
    actualDurationMs: commits.map((x) => +x.toFixed(3)),
  };
  if (globalThis.rowVisits) failures.push("draft recreated row actions");
  globalThis.rowVisits = 0;
  commits.length = 0;
  await changeHistory((items) =>
    items.map((m) =>
      m.id === "m190" ? { ...m, version: 2, text: "edited" } : m,
    ),
  );
  assert.match(row(190).textContent, /edited/);
  stats.edit = {
    actionRenders: globalThis.rowVisits,
    actualDurationMs: commits.map((x) => +x.toFixed(3)),
  };
  if (globalThis.rowVisits !== 1)
    failures.push("one edit must update one action menu");
  rectReads = 0;
  for (let i = 0; i < 10; i++) await scroll(5700 + i * 10);
  stats.scroll = { events: 10, rectReads };
  if (rectReads > 110) failures.push("scroll measured too many rows");
  const offset = target.getBoundingClientRect().top;
  await act(() => button("Предыдущие сообщения").click());
  await flush();
  assert.deepEqual(cursors, [null, "older"]);
  assert.equal(document.querySelectorAll("article.chat-message").length, 250);
  assert.equal(target.getBoundingClientRect().top, offset);
  assert.equal(row(240), target);
  assert.equal(target.querySelector(".chat-file-download"), file);
  assert.equal(document.activeElement, input);
  assert.equal(button("Предыдущие сообщения"), undefined);
  await changeHistory((items) => [...items, message(++last)]);
  assert.equal(target.getBoundingClientRect().top, offset);
  assert.deepEqual(marks, []);
  await act(() => button("Новые сообщения ↓").click());
  await scroll(top);
  assert.equal(top, height() - 200);
  await changeHistory((items) => [...items, message(++last)]);
  assert.equal(top, height() - 200);
  assert.equal(button("Новые сообщения ↓"), undefined);
  await act(() => markerObserver.callback([{ isIntersecting: true }]));
  await render({ visible: false });
  assert.equal(markerObserver, undefined);
  assert.equal(document.querySelectorAll(".chat-message-tools").length, 0);
  await act(() => delay(2570));
  assert.deepEqual(marks, []);
  await render();
  await act(() => markerObserver.callback([{ isIntersecting: true }]));
  await act(() => delay(2570));
  assert.deepEqual(marks, ["m302"]);
  stats.pagination = {
    initial: 200,
    older: 51,
    unique: 250,
    anchorOffsetPx: offset,
    marks,
  };
  const trigger = target.querySelector("[aria-haspopup=dialog]");
  trigger.focus();
  await press(trigger, "ArrowDown");
  assert.equal(document.activeElement.textContent, "Ответить");
  await press(document.activeElement, "ArrowDown");
  assert.equal(document.activeElement.textContent, "Копировать");
  await press(document.activeElement, "Escape");
  assert.equal(document.activeElement, trigger);
  await press(trigger, "ContextMenu");
  await act(() => button("Выбрать").click());
  assert.equal(target.dataset.selected, "true");
  await act(() => row(241).querySelector('input[type="checkbox"]').click());
  assert.equal(row(241).dataset.selected, "true");
  await act(() =>
    document.querySelector('[aria-label="Отменить выбор"]').click(),
  );
  assert.equal(document.activeElement, input);
  assert.equal(target.dataset.selected, undefined);
  await render({ focusMessageId: "m240", focusRequest: 1 });
  assert.equal(document.activeElement, row(240));
  assert.equal(row(240).getAttribute("aria-current"), "true");
  input.focus();
  await render({ focusMessageId: "m240", focusRequest: 2 });
  assert.equal(document.activeElement, row(240));
  assert.equal(input.value, "x".repeat(13));
  assert.deepEqual(contexts, ["m240"]);
  await render({ focusMessageId: "m240", focusRequest: 2, readOnly: true });
  await press(row(240).querySelector("[aria-haspopup=dialog]"), "ArrowDown");
  assert.equal(button("Изменить"), undefined);
  assert.equal(button("Удалить"), undefined);
  await press(document.activeElement, "Escape");
  stats.keyboardAndSearch = true;
  console.log(JSON.stringify({ ...stats, failures }, null, 2));
  assert.deepEqual(failures, []);
} finally {
  await act(() => root.unmount());
  client.clear();
  await server.close();
  dom.window.close();
}
