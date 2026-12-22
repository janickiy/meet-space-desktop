// Run from the repository root with Node 24. The audit uses an isolated DOM
// dependency so no application dependency or lockfile needs to change.
// T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts --no-save jsdom@27.3.0
// NODE_PATH="$T/node_modules" node --expose-gc frontend/scripts/check-chat-outbox.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM('<div id="root"></div>', {
  url: "https://fixture.invalid",
});
const { window } = dom;
const { document } = window;
Object.assign(globalThis, {
  window,
  document,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createElement: h, act } = await import("react");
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
      name: "fixture-auth",
      enforce: "pre",
      transform(_, id) {
        if (id.endsWith("/src/auth.tsx"))
          return "export function useAuth() { return { user: globalThis.fixtureUser } }";
      },
    },
  ],
});
// Compress normal history/mutation cache expiry; explicit Infinity still wins.
const client = new QueryClient({
  defaultOptions: { queries: { gcTime: 0 }, mutations: { gcTime: 0 } },
});
const container = document.getElementById("root");
const root = createRoot(container);
const stats = {};
const queues = () =>
  client.getQueryCache().findAll({ queryKey: ["chat-outbox"] });
function sample(label) {
  const keys = queues();
  const messages = keys.flatMap((q) => q.state.data);
  const attachments = messages.flatMap((m) => m.attachments);
  stats[label] = {
    keys: keys.length,
    observers: keys.reduce((n, q) => n + q.getObserversCount(), 0),
    messages: messages.length,
    attachments: attachments.length,
    rawFiles: attachments.filter((file) => file instanceof window.Blob).length,
  };
}
const file = {
  id: "fixture-file",
  filename: "fixture.png",
  size: 2,
  mimeType: "image/png",
  status: "ready",
};
let history = [];
let historyReads = 0;
let mode = "fail";
let release;
const sent = [];
function receipt(body) {
  return {
    id: body.clientRequestId,
    sequence: "1",
    version: 1,
    senderId: "account-a",
    senderName: "Fixture",
    createdAt: new Date().toISOString(),
    ...body,
    attachments: body.attachmentIds.length ? [file] : [],
  };
}
const transport = {
  messages: async () => {
    historyReads++;
    return { items: history };
  },
  chatRead: async () => ({ item: { unreadCount: 0 } }),
  initAttachment: async () => ({ item: file }),
  finalizeAttachment: async () => ({ item: file }),
  async sendMessage(_, body) {
    sent.push(body);
    if (mode === "fail") throw new Error("offline fixture");
    if (mode === "hold")
      await new Promise((resolve) => {
        release = resolve;
      });
    return { item: receipt(body) };
  },
};
async function flush() {
  await act(() => delay(5));
}
async function close() {
  await act(() => root.render(null));
}
async function submit(text, attach = false) {
  if (attach) {
    const input = container.querySelector("input[type=file]");
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new window.File(["ok"], file.filename, { type: file.mimeType })],
    });
    await act(() => {
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.ok(container.textContent.includes(file.filename));
  }
  const input = container.querySelector("textarea");
  await act(() => {
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    ).set.call(input, text);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(() => {
    container
      .querySelector("form.chat-composer")
      .dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      );
  });
  await flush();
}

try {
  const { MessageThread } = await server.ssrLoadModule(
    "/src/components/ChatPanel.tsx",
  );
  const { setDesktopServer } = await server.ssrLoadModule(
    "/src/platform/urls.ts",
  );
  function identity(id, host) {
    globalThis.fixtureUser = { id, displayName: "Fixture" };
    setDesktopServer({ id: host, origin: "https://" + host + ".invalid" });
  }
  identity("account-a", "a");
  async function open(scopeId, personal = true) {
    await act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client },
          h(
            MemoryRouter,
            null,
            h(MessageThread, { key: scopeId, scopeId, personal, transport }),
          ),
        ),
      ),
    );
    await flush();
    assert.ok(container.querySelector("[role=log]"));
  }
  for (let i = 0; i < 10; i++) {
    await open("warm");
    await close();
  }
  client.clear();
  await flush();
  globalThis.gc?.();
  stats.warmHeapBytes = process.memoryUsage().heapUsed;
  for (let i = 1; i <= 100; i++) {
    await open("chat-" + i, i % 2 === 0);
    await close();
    if (i === 1 || i % 25 === 0) {
      await flush();
      globalThis.gc?.();
      sample("empty" + i);
      stats["empty" + i].heapBytes = process.memoryUsage().heapUsed;
    }
  }
  await open("draft");
  await submit("retry fixture", true);
  sample("failed");
  assert.ok(container.querySelector(".chat-delivery-failed"));
  assert.deepEqual(sent[0].attachmentIds, [file.id]);
  await close();
  await open("draft", false);
  assert.ok(!container.textContent.includes("retry fixture"));
  await close();
  identity("account-b", "a");
  await open("draft");
  assert.ok(!container.textContent.includes("retry fixture"));
  await close();
  identity("account-a", "b");
  await open("draft");
  assert.ok(!container.textContent.includes("retry fixture"));
  await close();
  identity("account-a", "a");
  await open("draft");
  assert.ok(container.textContent.includes("retry fixture"));
  assert.ok(container.textContent.includes(file.filename));
  assert.equal(sent.length, 1);
  mode = "success";
  await act(() => container.querySelector(".chat-delivery-failed").click());
  await flush();
  assert.deepEqual(sent[1], sent[0]);
  sample("retried");
  assert.equal(stats.retried.messages, 0);
  await close();
  client.clear();
  await open("lost-reply");
  mode = "fail";
  await submit("acknowledged", true);
  history = [{ ...receipt(sent.at(-1)), senderId: "other-member" }];
  await act(async () => {
    await client.invalidateQueries({
      queryKey: ["personal-chat", "lost-reply"],
    });
  });
  await flush();
  assert.ok(container.querySelector(".chat-delivery-failed"));
  history = [receipt(sent.at(-1))];
  await act(async () => {
    await client.invalidateQueries({
      queryKey: ["personal-chat", "lost-reply"],
    });
  });
  await flush();
  await flush();
  assert.equal(container.querySelector(".chat-delivery-failed"), null);
  sample("confirmedByHistory");
  history = [];
  await close();
  client.clear();
  await open("in-flight");
  mode = "hold";
  await submit("late response");
  sample("sending");
  await close();
  client.clear();
  sample("logout");
  await open("in-flight");
  const readsAtLogin = historyReads;
  await act(() => {
    release();
  });
  await flush();
  sample("signedInAgain");
  stats.signedInAgain.historyReadsCausedByOldReply =
    historyReads - readsAtLogin;
  await close();
  client.clear();
  mode = "fail";
  for (let i = 0; i < 100; i++) {
    await open("full-" + i);
    await submit("undelivered-" + i);
    await close();
  }
  sample("full");
  await open("extra");
  const before = sent.length;
  await submit("keep this draft", true);
  sample("overflow");
  const preserved =
    container.querySelector("textarea").value === "keep this draft" &&
    container
      .querySelector(".chat-upload-details")
      .textContent.includes(file.filename) &&
    container.textContent.includes("100") &&
    sent.length === before;
  stats.overflow.keptDraftAndWarned = preserved;
  await close();
  await open("full-0");
  assert.ok(container.textContent.includes("undelivered-0"));
  mode = "success";
  await act(() => container.querySelector(".chat-delivery-failed").click());
  await flush();
  sample("retryAtCapacity");
  await close();
  client.clear();
  sample("finalClear");
  console.log(JSON.stringify(stats));
  assert.ok(
    stats.empty100.keys <= 1,
    "empty chats must not create permanent per-chat queues",
  );
  assert.equal(stats.empty100.observers, 0);
  assert.equal(stats.failed.attachments, 1);
  assert.equal(stats.failed.rawFiles, 0);
  assert.equal(stats.confirmedByHistory.messages, 0);
  assert.equal(stats.sending.messages, 1);
  assert.equal(stats.logout.keys, 0);
  assert.equal(stats.signedInAgain.messages, 0);
  assert.equal(stats.signedInAgain.historyReadsCausedByOldReply, 0);
  assert.equal(stats.full.messages, 100);
  assert.equal(stats.overflow.messages, 100);
  assert.ok(
    preserved,
    "a full outbox must keep the draft, its file and show the limit",
  );
  assert.equal(stats.retryAtCapacity.messages, 99);
  assert.equal(stats.finalClear.keys, 0);
} finally {
  await act(() => root.unmount());
  client.clear();
  await server.close();
  dom.window.close();
}
