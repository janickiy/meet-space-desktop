// Node 24, isolated DOM. Never connects to a server.
// T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts --no-save jsdom@27.3.0
// NODE_PATH="$T/node_modules" node frontend/scripts/check-realtime-concurrency.mjs
// REALTIME_BASELINE=/path/to/baseline/frontend selects the pre-change renderer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const dom = new JSDOM('<div id="root"></div>', {
  url: "https://fixture.invalid",
  pretendToBeVisual: true,
});
const { window } = dom;
const { document } = window;
Object.assign(globalThis, {
  window,
  document,
  localStorage: window.localStorage,
  sessionStorage: window.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: () => {
    throw new Error("Network requests are prohibited in this test");
  },
});
for (const key of [
  "WebSocket",
  "EventTarget",
  "Event",
  "MessageEvent",
  "CustomEvent",
  "CloseEvent",
  "HTMLElement",
  "Element",
])
  globalThis[key] = window[key];
const { createElement: h, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider, QueryObserver } =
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
      name: "fixture",
      enforce: "pre",
      transform(_, id) {
        if (id.endsWith("/src/notificationSound.ts"))
          return "export function createNotificationSound(){return {dispose(){},notify(){}}}";
        const file = id.split("/src/").at(-1);
        if (
          process.env.REALTIME_BASELINE &&
          [
            "api.ts",
            "auth.tsx",
            "realtime.ts",
            "personalRealtime.ts",
            "notifications.ts",
            "platform/transport.ts",
          ].includes(file)
        )
          return readFileSync(
            resolve(process.env.REALTIME_BASELINE, "src", file),
            "utf8",
          );
      },
    },
  ],
});
const root = createRoot(document.getElementById("root"));
const client = new QueryClient({
  defaultOptions: {
    queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
    mutations: { gcTime: Infinity, retry: false },
  },
});
const timers = new Map();
const nativeSet = globalThis.setTimeout,
  nativeClear = globalThis.clearTimeout;
const random = Math.random,
  now = Date.now;
let clock = now();
const listeners = new Set(),
  sockets = [],
  streams = [],
  streamCloses = [];
const deferred = () => Promise.withResolvers();
const ok = (body = { items: [], unreadCount: 0 }) => ({
  status: 200,
  headers: {},
  body,
});
const denied = (recovery) => ({
  status: 401,
  headers: recovery ? { "x-meetspace-auth-recovery": recovery } : {},
  body: { message: "expired" },
});
let http = async () => ok();
const handlers = {
  bridgeVersion: 6,
  http: (r) => http(r),
  onTransportEvent: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  openSocket: async (request) => {
    sockets.push(request);
  },
  closeSocket: async () => {},
  openStream: async (request) => {
    streams.push(request);
  },
  closeStream: async (id) => {
    streamCloses.push(id);
  },
};
window.meetspaceDesktop = new Proxy(handlers, {
  get: (target, key) => target[key] ?? (async () => {}),
});
const emit = (e) => {
  for (const fn of [...listeners]) fn(e);
};
const ws = (type, extra = {}, id = sockets.at(-1).id) =>
  emit({ kind: "socket", type, id, ...extra });
const sse = (type, extra = {}, id = streams.at(-1).id) =>
  emit({ kind: "stream", type, id, ...extra });
const message = (data) => ws("message", { data: JSON.stringify(data) });
const frame = (type, id, data) => ({
  version: 1,
  conferenceId: "room",
  timestamp: new Date().toISOString(),
  type,
  id,
  data,
});
const stats = {},
  failures = [];
const check = (condition, issue) => {
  if (!condition) failures.push(issue);
};
const within = async (fn) =>
  act(async () => {
    fn();
    await tick();
  });
const mount = async (Component, props = {}) =>
  within(() =>
    root.render(
      h(
        QueryClientProvider,
        { client },
        h(MemoryRouter, null, h(Component, props)),
      ),
    ),
  );
const detach = async () => {
  await within(() => root.render(null));
  client.clear();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
};
const pendingTimer = () => {
  const ready = [...timers].filter(([, t]) => t.delay <= 31000);
  assert.equal(ready.length, 1, JSON.stringify(ready.map(([, t]) => t.delay)));
  return ready[0];
};
const runTimer = async () => {
  const [id, t] = pendingTimer();
  timers.delete(id);
  clock += t.delay;
  await within(() => t.callback());
  return t.delay;
};
const limits = (delays, label) => {
  check(
    delays.every((n) => n >= 1000 && n <= 30000) &&
      delays[1] > delays[0] &&
      delays[5] > delays[3] &&
      delays[7] > 20000,
    label + " backoff",
  );
  check(delays.at(-1) !== delays.at(-2), label + " jitter");
};
try {
  const { api, configureAuth, getAccessToken, uploadAttachment } =
    await server.ssrLoadModule("/src/api.ts");
  const { setDesktopServer } = await server.ssrLoadModule(
    "/src/platform/urls.ts",
  );
  const { AuthProvider, useAuth } = await server.ssrLoadModule("/src/auth.tsx");
  const { useRealtime } = await server.ssrLoadModule("/src/realtime.ts");
  const { useNotificationStream } = await server.ssrLoadModule(
    "/src/notifications.ts",
  );
  const { usePersonalRealtime } = await server.ssrLoadModule(
    "/src/personalRealtime.ts",
  );
  setDesktopServer({ id: "alpha", origin: "https://fixture.invalid" });

  // Intercept only application timers, leaving React's short notification queue intact.
  Date.now = () => clock;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay < 100 || delay > 31000 || !Number.isFinite(delay))
      return nativeSet(fn, delay, ...args);
    const token = {};
    timers.set(token, { delay, callback: () => fn(...args) });
    return token;
  };
  globalThis.clearTimeout = (id) => {
    if (!timers.delete(id)) nativeClear(id);
  };
  window.setTimeout = globalThis.setTimeout;
  window.clearTimeout = globalThis.clearTimeout;

  let recoveryCount = 0,
    calls = 0;
  const reset = () => {
    configureAuth(null);
    configureAuth("marker-a", async () => {
      recoveryCount++;
      configureAuth("renewed");
      return true;
    });
    calls = recoveryCount = 0;
  };
  const uploadURL =
    "https://fixture.invalid/api/v1/conversations/chat/attachments/file/content";
  const png = new File(["data"], "fixture.png", { type: "image/png" });
  const writes = [
    () => api.createFolder("name"),
    () => api.renameFolder("id", "name"),
    () => api.deleteFolder("id"),
    () => api.orderFolders(["id"]),
    () => api.putProfileAvatar(png),
    () =>
      uploadAttachment(uploadURL, png, () => {}, new AbortController().signal),
  ];
  stats.replay = [];
  for (const signal of ["attempted", undefined]) {
    for (const run of writes) {
      reset();
      http = async () => {
        calls++;
        return denied(signal);
      };
      await assert.rejects(run(), { status: 401 });
      stats.replay.push([calls, recoveryCount]);
    }
  }
  check(
    stats.replay.every(([n]) => n === 1),
    "unsafe operations replayed",
  );
  check(
    stats.replay.slice(0, 6).every(([, n]) => n === 0),
    "broker recovery repeated for writes",
  );
  reset();
  http = async () => {
    calls++;
    return denied("attempted");
  };
  const parallel = await Promise.allSettled([
    ...Array.from({ length: 16 }, () => api.me()),
    api.userAvatar("a"),
  ]);
  assert.ok(
    parallel.every((v) => v.status === "rejected" && v.reason?.status === 401),
  );
  stats.parallel = { calls, recoveryCount };
  check(
    calls === 17 && recoveryCount === 0,
    "broker recovery repeated for reads",
  );

  reset();
  const old = deferred();
  http = async () => old.promise;
  const original = api.me();
  configureAuth(null);
  setDesktopServer({ id: "beta", origin: "https://second.invalid" });
  configureAuth("marker-b");
  old.resolve(denied("expired"));
  await assert.rejects(original, { status: 409 });
  assert.equal(getAccessToken(), "marker-b");
  assert.equal(recoveryCount, 0);
  setDesktopServer({ id: "alpha", origin: "https://fixture.invalid" });
  reset();
  http = async (request) => {
    calls++;
    return request.token === "renewed" ? ok({ user: { id: "a" } }) : denied();
  };
  await api.me();
  assert.deepEqual([calls, recoveryCount], [2, 1]);

  // A real provider must clear the account on final expiry without a second refresh.
  let auth;
  function Probe() {
    auth = useAuth();
    return null;
  }
  function Account() {
    return h(AuthProvider, null, h(Probe));
  }
  configureAuth(null);
  let renewals = 0;
  const identity = () =>
    ok({
      accessToken: "desktop-session:" + crypto.randomUUID(),
      expiresIn: 3600,
      user: { id: "a" },
    });
  http = async (r) =>
    r.path.endsWith("/refresh") ? (renewals++, identity()) : denied("expired");
  await mount(Account);
  assert.equal(auth.user?.id, "a");
  renewals = 0;
  let providerCalls = 0;
  const firstMarker = getAccessToken();
  const gate = deferred();
  http = async (r) => {
    if (r.path.endsWith("/refresh")) {
      renewals++;
      return gate.promise;
    }
    providerCalls++;
    return r.token === firstMarker ? denied() : ok({ user: { id: "a" } });
  };
  const cancellations = new AbortController();
  const batch = Promise.allSettled(
    Array.from({ length: 16 }, (_, i) =>
      api.me(i === 0 ? cancellations.signal : undefined),
    ),
  );
  await tick();
  cancellations.abort();
  await within(() => gate.resolve(identity()));
  const settled = await batch;
  assert.equal(renewals, 1);
  assert.equal(providerCalls, 31);
  assert.equal(settled.filter((v) => v.status === "fulfilled").length, 15);
  assert.equal(settled[0].reason.name, "AbortError");
  stats.compatibility = { renewals, requests: providerCalls, canceled: 1 };
  http = async (r) =>
    r.path.endsWith("/refresh") ? (renewals++, identity()) : denied("expired");
  renewals = 0;
  await within(() => {
    void api.me().catch(() => {});
  });
  stats.expiry = { renewals, userCleared: !auth.user, expired: auth.expired };
  check(renewals === 0 && !auth.user && auth.expired, "final broker expiry");
  await detach();

  reset();
  const bad = new AbortController();
  const response = api.notificationEvents(bad.signal);
  await tick();
  const wrongStream = streams.at(-1).id;
  sse("headers", {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  await assert.rejects(response, { status: 502 });
  stats.invalidMime = {
    subscriptions: listeners.size,
    cancels: streamCloses.filter((id) => id === wrongStream).length,
  };
  check(
    stats.invalidMime.subscriptions === 0 && stats.invalidMime.cancels === 1,
    "wrong SSE MIME retained stream",
  );
  bad.abort();
  assert.equal(listeners.size, 0);

  reset();
  http = async () => ok({ user: { id: "a" }, items: [], unreadCount: 0 });
  let live;
  let roomRenders = 0;
  function Conference() {
    roomRenders++;
    live = useRealtime("room", true);
    return null;
  }
  function Personal() {
    usePersonalRealtime("a");
    return null;
  }
  function Notices() {
    useNotificationStream("a");
    return null;
  }

  await mount(Conference);
  await within(() => ws("open"));
  const events = [];
  const unsubscribe = live.subscribe((e) => events.push(e.id));
  const ice = frame("media.ice", "id1", { candidate: "fixture" });
  await within(() => {
    message(ice);
    message(ice);
    message({ ...ice, conferenceId: "other", id: "wrong" });
    message(frame("media.ice", "id2", { candidate: "fixture2" }));
  });
  stats.delivered = [...events];
  check(events.join(",") === "id1,id2", "duplicate signal reached subscribers");
  const beforeMedia = roomRenders;
  events.length = 0;
  for (let i = 0; i < 16; i++) {
    await within(() =>
      message(frame("media.ice", "isolated-" + i, { candidate: "fixture" })),
    );
  }
  stats.mediaSignalRenders = roomRenders - beforeMedia;
  assert.equal(
    events.length,
    16,
    "every distinct ICE event reaches its consumer",
  );
  check(
    stats.mediaSignalRenders === 0,
    "unused signal history re-rendered the room",
  );
  unsubscribe();
  const history = deferred();
  const qkey = ["chat", "room", "a"];
  let reads = 0;
  const observer = new QueryObserver(client, {
    queryKey: qkey,
    queryFn: async () => (++reads === 1 ? history.promise : "fresh"),
  });
  const off = observer.subscribe(() => {});
  await within(() => {
    for (let i = 0; i < 30; i++)
      message(frame("chat.message.created", "msg" + i, {}));
  });
  await runTimer();
  await within(() => history.resolve("old"));
  stats.history = { reads, value: client.getQueryData(qkey) };
  check(
    reads === 2 && stats.history.value === "fresh",
    "slow history poll swallowed chat invalidation",
  );
  off();
  await within(() =>
    ws("close", { code: 1008, reason: "authentication_expired" }),
  );
  stats.expiryReconnect = timers.size;
  check(timers.size === 1, "expired conference did not recover");
  if (timers.size === 1) {
    const oldSocket = sockets.at(-1).id;
    await runTimer();
    assert.notEqual(sockets.at(-1).id, oldSocket);
    await within(() => ws("open"));
    await within(() => ws("close", { code: 1008, reason: "forbidden" }));
    assert.equal(timers.size, 0);
  }
  await detach();

  // A queued event from the previous identity can arrive before React's passive cleanup.
  reset();
  await mount(Conference);
  await within(() => ws("open"));
  let oldEvents = 0;
  const stop = live.subscribe(() => oldEvents++);
  await within(() => {
    configureAuth(null);
    configureAuth("marker-b");
    message(frame("media.ice", "late", { candidate: "old" }));
  });
  stop();
  stats.oldEvents = oldEvents;
  check(oldEvents === 0, "old signal reached new session");
  await detach();

  for (const [name, Component] of [
    ["conference", Conference],
    ["account", Personal],
    ["sse", Notices],
  ]) {
    reset();
    const delays = [];
    await mount(Component);
    for (let i = 0; i < 8; i++) {
      Math.random = () => (i % 2 ? 0.9 : 0.1);
      await within(() => {
        if (name === "sse") {
          sse("headers", {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
          sse("end");
        } else {
          ws("open");
          if (name === "conference")
            message(
              frame("conference.state", "state" + i, {
                connectionId: "c" + i,
                status: "active",
                participants: [],
              }),
            );
          ws("close", { code: 1006 });
        }
      });
      Math.random = random;
      delays.push(await runTimer());
    }
    stats[name] = delays;
    limits(delays, name);
    assert.equal(listeners.size, 1);
    // A genuinely stable connection earns the first-delay budget again.
    await within(() => {
      if (name === "sse")
        sse("headers", {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      else ws("open");
    });
    clock += 15000;
    await within(() => {
      if (name === "sse") sse("end");
      else ws("close", { code: 1006 });
    });
    const waiting = pendingTimer()[1].delay;
    check(
      waiting >= 1000 && waiting <= 1250,
      name + " did not reset after stable session",
    );
    await detach();
  }

  reset();
  function Combined() {
    usePersonalRealtime("a");
    useNotificationStream("a");
    return null;
  }
  await mount(Combined);
  await within(() => {
    ws("open");
    sse("headers", {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  });
  const slow = deferred();
  const personalKey = ["personal-chat", "chat", "a"];
  let starts = 0,
    aborts = 0;
  client.setQueryData(personalKey, "cached");
  const active = new QueryObserver(client, {
    queryKey: personalKey,
    queryFn: async ({ signal }) => {
      signal.addEventListener("abort", () => aborts++, { once: true });
      return ++starts === 1 ? slow.promise : "fresh";
    },
  });
  const stopObserving = active.subscribe(() => {});
  void active.refetch();
  const sendMessage = (version) =>
    message({
      type: "message.updated",
      data: {
        conversationId: "chat",
        type: "group",
        message: { id: "m", conversationId: "chat", version, text: "fixture" },
      },
    });
  await within(() => {
    for (let i = 1; i <= 30; i++) sendMessage(i);
    sendMessage(30);
    sendMessage(1);
    const raw =
      "data: " +
      JSON.stringify({
        type: "notification.created",
        version: 1,
        id: "notice1",
        data: { notification: { payload: { conversationId: "chat" } } },
      }) +
      "\r\n\r\n";
    for (const text of [raw.slice(0, 8), raw.slice(8) + raw])
      sse("chunk", { data: new TextEncoder().encode(text) });
  });
  await within(() => slow.resolve("old"));
  stats.combined = { starts, aborts, value: client.getQueryData(personalKey) };
  check(
    starts === 2 && aborts === 0 && stats.combined.value === "fresh",
    "overlapping WSS and SSE restarted the poll",
  );
  stopObserving();
  const oldID = sockets.at(-1).id;
  const detail = ["personal-detail", "chat", "a"];
  client.setQueryData(detail, { item: { unreadCount: 1 } });
  const hold = deferred();
  const searchKey = ["personal-chat-search", "chat", "a", "example"];
  const search = client
    .fetchQuery({ queryKey: searchKey, queryFn: () => hold.promise })
    .catch(() => {});
  await within(() =>
    message({
      type: "conversation.member.removed",
      data: { conversationId: "chat", type: "group", userId: "a" },
    }),
  );
  hold.resolve({ text: "late" });
  await search;
  assert.equal(client.getQueryData(searchKey), undefined);
  assert.equal(client.getQueryData(detail), undefined);
  await detach();
  await within(() => ws("close", { code: 1006 }, oldID));
  assert.equal(timers.size, 0);
  stats.cleanup = { timers: timers.size, listeners: listeners.size };
  console.log(JSON.stringify({ stats, failures }, null, 2));
  assert.deepEqual(failures, []);
} finally {
  Math.random = random;
  Date.now = now;
  await act(() => root.unmount());
  client.clear();
  globalThis.setTimeout = nativeSet;
  globalThis.clearTimeout = nativeClear;
  await server.close();
  window.close();
}
