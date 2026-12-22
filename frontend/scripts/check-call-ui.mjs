// Node 24, from the repository root. No live server, devices or profile required.
// T=$(mktemp -d) && npm install --prefix "$T" --ignore-scripts --no-save jsdom@27.3.0
// NODE_PATH="$T/node_modules" node --test frontend/scripts/check-call-ui.mjs
// CALL_UI_BASELINE can point at a read-only frontend checkout to test older sources.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, after, afterEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const { window } = new JSDOM('<div id="root"></div>', {
  url: "https://fixture.invalid",
  pretendToBeVisual: true,
});
const { document, HTMLMediaElement } = window;
const events = new Set();
const devices = new window.EventTarget();
const listeners = new Set();
devices.addEventListener = (name, fn) => {
  assert.equal(name, "devicechange");
  listeners.add(fn);
};
devices.removeEventListener = (name, fn) => {
  assert.equal(name, "devicechange");
  listeners.delete(fn);
};
devices.enumerateDevices = async () => [];
const hotplug = () => {
  for (const fn of [...listeners]) fn();
};
const suspend = () => {
  for (const fn of [...events]) fn({ kind: "lifecycle", type: "suspend" });
};
window.matchMedia = () =>
  Object.assign(new window.EventTarget(), { matches: false });
window.meetspaceDesktop = new Proxy(
  {
    bridgeVersion: 6,
    onTransportEvent: (fn) => {
      events.add(fn);
      return () => events.delete(fn);
    },
  },
  {
    get: (target, key) =>
      target[key] ??
      (() => {
        throw new Error("Unexpected bridge call: " + key);
      }),
  },
);
Object.assign(globalThis, {
  window,
  document,
  HTMLMediaElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  CustomEvent: window.CustomEvent,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  fixtureUser: { id: "alice", displayName: "Alice" },
});
Object.defineProperty(globalThis, "navigator", {
  value: window.navigator,
  configurable: true,
});
Object.assign(navigator, { mediaDevices: devices });
HTMLMediaElement.prototype.play = async function () {
  this.playCount = (this.playCount ?? 0) + 1;
};
HTMLMediaElement.prototype.pause = function () {};
HTMLMediaElement.prototype.setSinkId = async function (id) {
  this.lastOutput = id;
};
const {
  createElement: h,
  act,
  StrictMode,
  Fragment: ReactFragment,
} = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { MemoryRouter, useNavigate } = await import("react-router");
const directory = fileURLToPath(new URL("../", import.meta.url));
const starts = [];
const contexts = new Set();
const nodes = new Set();
class NodeFixture {
  gain = {};
  connect(to) {
    nodes.add(this);
    to.track = this.track;
  }
  disconnect() {
    nodes.delete(this);
  }
  getFloatTimeDomainData(samples) {
    samples.fill(this.track.level ?? 0);
  }
  getByteTimeDomainData(samples) {
    samples.fill(128);
  }
}
globalThis.AudioContext = class extends window.EventTarget {
  state = "running";
  destination = {};
  constructor() {
    super();
    contexts.add(this);
  }
  createGain() {
    return new NodeFixture();
  }
  createMediaStreamSource(stream) {
    return Object.assign(new NodeFixture(), {
      track: stream.getAudioTracks()[0],
    });
  }
  createAnalyser() {
    return new NodeFixture();
  }
  async resume() {}
  async close() {
    this.state = "closed";
    contexts.delete(this);
  }
};
globalThis.MediaStream = class {
  constructor(tracks) {
    this.tracks = tracks;
  }
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === "video");
  }
};
const track = (kind) =>
  Object.assign(new window.EventTarget(), {
    kind,
    readyState: "live",
    enabled: true,
    muted: false,
    stop() {
      this.readyState = "ended";
    },
  });
const stream = (...kinds) => new MediaStream(kinds.map(track));
const emptyView = () => ({
  active: false,
  remoteStreams: [],
  connectionState: "new",
  iceState: "new",
  microphoneEnabled: false,
  cameraEnabled: false,
  screenSharing: false,
});
globalThis.callFixture = {
  emptyView,
  client: class {
    constructor(send, update) {
      this.update = update;
    }
    switchToRelay() {
      this.switched = (this.switched ?? 0) + 1;
    }
    setPolicy() {}
    configure() {}
    start(capture, preferences) {
      this.capture = capture;
      this.preferences = preferences;
      starts.push(this);
      this.publish({});
    }
    publish(patch) {
      this.update({
        ...emptyView(),
        active: true,
        mediaPeerId: "id",
        connectionState: "connected",
        ...patch,
      });
    }
    stop() {
      this.stopped = true;
      this.update(emptyView());
    }
    handle() {}
  },
};
const server = await createServer({
  root: directory,
  configFile: false,
  define: { __DESKTOP_BUILD__: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  logLevel: "silent",
  plugins: [
    {
      name: "offline-call-fixture",
      enforce: "pre",
      async transform(_, id) {
        if (id.endsWith("/src/auth.tsx"))
          return "export const useAuth = () => ({user:globalThis.fixtureUser})";
        if (id.endsWith("/src/queries.ts"))
          return "export const useMembership = () => ({data:{status:globalThis.joinStatus || 'joined'}})";
        if (id.endsWith("/src/components/desktop/DesktopSessionGate.tsx"))
          return "export const DesktopServerButton = () => null";
        if (id.endsWith("/src/media.ts"))
          return "export const { client:ConferenceMediaClient,emptyView:emptyMediaView } = globalThis.callFixture";
        if (id.endsWith("/src/api.ts"))
          return "export const api = { setMediaState:async()=>{},joinInvite:()=>globalThis.pendingJoin },statusLabels = {}, errorMessage = String; export class ApiError extends Error {}";
        if (id.endsWith("/src/realtime.ts"))
          return "export const useRealtime = () => globalThis.fixtureLive";
        if (id.endsWith("/src/components/Layout.tsx"))
          return "export const Layout=()=>null";
        if (id.endsWith("/src/pages/Landing.tsx"))
          return "export const Landing=()=>null";
        if (id.endsWith("/src/pages/AuthPages.tsx"))
          return "export const AuthPage=()=>null, RegistrationSuccess=()=>null";
        if (id.endsWith("/src/components/IntegrationsSettings.tsx"))
          return "export const CalendarCallback=()=>null";
        if (
          process.env.CALL_UI_BASELINE &&
          id.startsWith(directory + "src/") &&
          /\.tsx?$/.test(id)
        )
          return await readFile(
            resolve(process.env.CALL_UI_BASELINE, id.slice(directory.length)),
            "utf8",
          );
      },
    },
  ],
});
const load = (file) => server.ssrLoadModule("/src/" + file);
const { RealtimePanel, MediaTile } = await load("components/RealtimePanel.tsx");
const { DeviceSettings } = await load("components/DeviceSettings.tsx");
const { ConferenceDevicesModal } = await load(
  "components/conference/ConferenceDevicesModal.tsx",
);
const { PreJoinPage } = await load("pages/PreJoinPage.tsx");
const { App } = await load("App.tsx");
const { queueMediaEntry, readDevicePreferences, saveDevicePreferences } =
  await load("prejoinDevices.ts");
const { DirectCallMedia } = await load("components/DirectCallMedia.tsx");
const alice = {
  id: "a",
  userId: "alice",
  online: true,
  displayName: "Alice",
  status: "joined",
};
const bob = {
  id: "b",
  userId: "bob",
  online: true,
  displayName: "Bob",
  status: "joined",
};
const room = (id = "c") => ({
  state: { connectionId: id, participantId: "a", participants: [alice, bob] },
  onEvent: { current: () => {} },
  send: () => {},
});
const panel = (live, conferenceId = "room") =>
  h(RealtimePanel, {
    live,
    membership: alice,
    conferenceId,
    compactControls: true,
  });
const client = new QueryClient({
  defaultOptions: {
    queries: { staleTime: Infinity, gcTime: Infinity },
    mutations: { gcTime: 0 },
  },
});
const providers = (child) =>
  h(QueryClientProvider, { client }, h(MemoryRouter, {}, child));
const container = document.getElementById("root");
let root;
async function render(child) {
  root ??= createRoot(container);
  await act(async () => root.render(child));
}
const click = async (target) => {
  assert.ok(target);
  await act(async () => target.click());
};
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = undefined;
  client.clear();
  localStorage.clear();
  starts.length = 0;
  devices.enumerateDevices = async () => [];
  delete devices.selectAudioOutput;
  delete devices.getUserMedia;
  delete globalThis.joinStatus;
  delete globalThis.pendingJoin;
  window.isSecureContext = false;
  assert.equal(listeners.size, 0, "devicechange handlers after unmount");
  assert.equal(events.size, 0, "lifecycle subscriptions after unmount");
  assert.equal(contexts.size, 0, "contexts after unmount");
  assert.equal(nodes.size, 0, "connected audio nodes after unmount");
});
after(async () => {
  await server.close();
  window.close();
});

test("capture intent cannot cross accounts in the same room", async () => {
  queueMediaEntry("private", "mallory", readDevicePreferences("mallory"));
  await render(panel(room(), "private"));
  assert.deepEqual(
    starts.map((s) => s.capture),
    [false],
  );
});
test("suspend before admission revokes unconsumed prejoin intent", async () => {
  await render(providers(h(App)));
  queueMediaEntry("waiting", "alice", readDevicePreferences("alice"));
  await act(async () => suspend());
  await render(
    providers(h(ReactFragment, {}, h(App), panel(room(), "waiting"))),
  );
  assert.deepEqual(
    starts.map((s) => s.capture),
    [false],
  );
});
test("StrictMode consumes the explicit prejoin once and reconnect stays receive-only", async () => {
  queueMediaEntry("strict", "alice", readDevicePreferences("alice"));
  await render(h(StrictMode, {}, panel(room(), "strict")));
  await render(h(StrictMode, {}, panel(room("next"), "strict")));
  assert.deepEqual(
    starts.map((s) => [s.capture, !!s.stopped]),
    [
      [true, true],
      [false, false],
    ],
  );
});
test("private call with ready signalling survives StrictMode replay", async () => {
  globalThis.fixtureLive = room();
  await render(
    h(
      StrictMode,
      {},
      h(DirectCallMedia, {
        call: {
          conferenceId: "direct",
          caller: { id: "alice", displayName: "Alice" },
          callee: { id: "bob", displayName: "Bob" },
          createdAt: new Date().toISOString(),
        },
        userId: "alice",
        initialDevices: { microphoneEnabled: true, cameraEnabled: false },
      }),
    ),
  );
  assert.deepEqual(
    starts.map((s) => [s.preferences.microphoneEnabled, !!s.stopped]),
    [[true, false]],
  );
});
for (const type of ["conference", "direct"]) {
  test(
    type +
      " shows relay retry only when available and preserves the current client",
    async () => {
      globalThis.fixtureLive = room();
      await render(
        type === "conference"
          ? h(RealtimePanel, {
              live: globalThis.fixtureLive,
              membership: alice,
              conferenceId: "room",
              compactControls: true,
              reconnectTarget: document.body,
            })
          : h(DirectCallMedia, {
              call: {
                conferenceId: "direct",
                caller: { id: "alice", displayName: "Alice" },
                callee: { id: "bob", displayName: "Bob" },
                createdAt: new Date().toISOString(),
              },
              userId: "alice",
              initialDevices: {
                microphoneEnabled: false,
                cameraEnabled: false,
              },
            }),
      );
      const current = starts.at(-1);
      const button = () =>
        document.querySelector('[aria-label="Переподключиться через TURN"]');
      assert.equal(button(), null);
      await act(async () =>
        current.publish({ canUseRelay: true, controlBusy: true }),
      );
      assert.ok(button().disabled);
      await act(async () => current.publish({ canUseRelay: true }));
      assert.ok(!button().disabled);
      await act(async () => button().click());
      assert.equal(current.switched, 1);
      assert.equal(starts.at(-1), current);
      assert.ok(!current.stopped);
      await act(async () => current.publish({ canUseRelay: false }));
      assert.equal(button(), null);
    },
  );
}
test("room teardown releases the shared realtime callback", async () => {
  const live = room();
  const previous = live.onEvent.current;
  await render(panel(live));
  assert.notEqual(live.onEvent.current, previous);
  await render(null);
  assert.equal(live.onEvent.current, previous);
});
test("stopping media closes the audio detector even while the panel stays mounted", async () => {
  await render(panel(room()));
  const active = starts.at(-1);
  await act(async () =>
    active.publish({ localStream: stream("audio"), microphoneEnabled: true }),
  );
  assert.equal(contexts.size, 1);
  await act(async () => suspend());
  assert.equal(contexts.size, 0);
  assert.equal(nodes.size, 0);
});
for (const [label, component] of [
  ["settings", () => h(DeviceSettings)],
  ["in-call", () => h(ConferenceDevicesModal, { onClose: () => {} })],
  [
    "prejoin",
    () =>
      providers(
        h(PreJoinPage, {
          invitation: {
            code: "a".repeat(32),
            meeting: { id: "m", title: "Room", status: "scheduled" },
          },
        }),
      ),
  ],
]) {
  test(label + " ignores stale hotplug inventory", async () => {
    const old = Promise.withResolvers();
    const item = (deviceId) => ({
      deviceId,
      kind: "audiooutput",
      label: deviceId,
    });
    saveDevicePreferences("alice", {
      ...readDevicePreferences("alice"),
      audioOutputId: "usb",
    });
    devices.enumerateDevices = () => old.promise;
    await render(component());
    devices.enumerateDevices = async () => [item("usb")];
    await act(async () => hotplug());
    await act(async () => old.resolve([item("removed")]));
    if (label === "prejoin")
      assert.equal(readDevicePreferences("alice").audioOutputId, "usb");
    else
      assert.equal(!!document.querySelector('option[value="removed"]'), false);
  });
}
test("a dismissed output picker cannot overwrite saved selection", async () => {
  const picker = Promise.withResolvers();
  devices.selectAudioOutput = () => picker.promise;
  await render(h(DeviceSettings));
  await click(document.querySelector(".device-output-picker"));
  await render(null);
  await act(async () => picker.resolve({ deviceId: "old" }));
  assert.equal(readDevicePreferences("alice").audioOutputId, "");
});
test("speaker, pin, gallery and screen preserve one session and remote playback", async () => {
  const live = room();
  await render(panel(live));
  const remote = {
    id: "peer",
    participantId: "b",
    kinds: ["video", "audio"],
    stream: stream("video", "audio"),
  };
  remote.stream.getAudioTracks()[0].level = 0.15;
  const active = starts.at(-1);
  await act(async () => active.publish({ remoteStreams: [remote] }));
  const video = document.querySelector("video");
  assert.equal(video.srcObject, remote.stream);
  await act(async () => delay(160));
  assert.equal(
    document.querySelector('[data-testid="remote-media"]').dataset.speaking,
    "true",
  );
  await click(document.querySelectorAll(".room-view-options button")[1]);
  assert.ok(document.querySelector('[data-featured="true"] video') === video);
  await click(
    document.querySelector('[aria-label="Закрепить участника: Alice"]'),
  );
  assert.ok(
    document.querySelector(
      '[data-featured="true"] [aria-label="Открепить участника"]',
    ),
  );
  await click(document.querySelector('[aria-label="Открепить участника"]'));
  await click(document.querySelector(".room-view-options button"));
  const screen = stream("video");
  await act(async () =>
    active.publish({
      remoteStreams: [remote],
      localScreen: screen,
      screenSharing: true,
    }),
  );
  assert.ok(video.closest(".media-tile").hidden);
  await act(async () => active.publish({ remoteStreams: [remote] }));
  assert.ok(document.querySelector("video") === video);
  assert.equal(video.playCount, 1);
  assert.equal(starts.length, 1);
  await render(null);
  assert.equal(video.srcObject, null);
  assert.equal(
    remote.stream.getTracks()[0].readyState,
    "live",
    "UI never owns remote tracks",
  );
});
test("output unplug and reconnect reroute the same element, then detach", async () => {
  const media = stream("audio");
  const inventory = (id) => [{ kind: "audiooutput", deviceId: id }];
  devices.enumerateDevices = async () => inventory("usb");
  await render(
    h(MediaTile, { stream: media, name: "Bob", sinkId: "usb", video: false }),
  );
  const audio = document.querySelector("audio");
  assert.equal(audio.lastOutput, "usb");
  for (const id of ["other", "usb"]) {
    devices.enumerateDevices = async () => inventory(id);
    await act(async () => hotplug());
    assert.equal(audio.lastOutput, id === "usb" ? "usb" : "");
  }
  await render(null);
  assert.equal(audio.srcObject, null);
  assert.equal(audio.muted, true);
});
test("an admission response after suspend must not recreate capture intent", async () => {
  const pending = Promise.withResolvers();
  globalThis.joinStatus = "left";
  globalThis.pendingJoin = pending.promise;
  window.isSecureContext = true;
  devices.getUserMedia = async ({ audio }) => stream(audio ? "audio" : "video");
  await render(
    providers(
      h(PreJoinPage, {
        invitation: {
          code: "a".repeat(32),
          meeting: { id: "delayed", title: "Room", status: "active" },
        },
      }),
    ),
  );
  await act(async () => delay(10));
  assert.ok(document.querySelector("video")?.srcObject);
  await click(document.querySelector(".prejoin-join"));
  await act(async () => suspend());
  await act(async () => pending.resolve({ item: { status: "joined" } }));
  assert.equal(
    readDevicePreferences("alice").microphoneEnabled,
    true,
    "suspend must preserve saved defaults",
  );
  await render(panel(room(), "delayed"));
  assert.deepEqual(
    starts.map((s) => s.capture),
    [false],
  );
});
test("latest speaker picker wins and preserves unrelated changes", async () => {
  const old = Promise.withResolvers();
  devices.selectAudioOutput = () => old.promise;
  await render(h(DeviceSettings));
  const open = document.querySelector(".device-output-picker");
  await click(open);
  devices.selectAudioOutput = async () => ({ deviceId: "new" });
  await click(open);
  await act(async () =>
    saveDevicePreferences("alice", {
      ...readDevicePreferences("alice"),
      outputVolume: 25,
    }),
  );
  await act(async () => old.resolve({ deviceId: "first" }));
  assert.deepEqual(
    [
      readDevicePreferences("alice").audioOutputId,
      readDevicePreferences("alice").outputVolume,
    ],
    ["new", 25],
  );
});
test("a failed meter releases partially created audio resources", async () => {
  const AudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class extends AudioContext {
    createAnalyser() {
      throw new DOMException("Unavailable", "NotSupportedError");
    }
  };
  devices.getUserMedia = async () => stream("audio");
  try {
    await render(h(DeviceSettings));
    await click(document.querySelector(".device-test"));
    assert.equal(contexts.size, 0);
    assert.ok(document.querySelector(".device-test"));
  } finally {
    globalThis.AudioContext = AudioContext;
    for (const context of contexts) await context.close();
  }
});
test("an unavailable analyser connection leaves prejoin usable", async () => {
  const AudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class extends AudioContext {
    createMediaStreamSource(stream) {
      return Object.assign(super.createMediaStreamSource(stream), {
        connect() {
          throw new DOMException("Unavailable", "NotSupportedError");
        },
      });
    }
  };
  window.isSecureContext = true;
  devices.getUserMedia = async ({ audio }) => stream(audio ? "audio" : "video");
  try {
    await render(
      providers(
        h(PreJoinPage, {
          invitation: {
            code: "a".repeat(32),
            meeting: { id: "meter", title: "Room", status: "active" },
          },
        }),
      ),
    );
    await act(async () => delay(10));
    assert.equal(contexts.size, 0);
    assert.ok(document.querySelector(".prejoin-join"));
    assert.ok(document.querySelector("video")?.srcObject);
  } finally {
    globalThis.AudioContext = AudioContext;
    for (const context of contexts) await context.close();
  }
});
test("a settings change after suspend cannot resume an expired preview", async () => {
  const captured = [];
  devices.getUserMedia = async () => {
    const media = stream("audio");
    captured.push(media);
    return media;
  };
  await render(h(DeviceSettings));
  await click(document.querySelector(".device-test"));
  assert.equal(captured.length, 1);
  await act(async () => suspend());
  assert.equal(captured[0].getAudioTracks()[0].readyState, "ended");
  await act(async () =>
    saveDevicePreferences("alice", {
      ...readDevicePreferences("alice"),
      audioInputId: "replacement",
    }),
  );
  assert.equal(captured.length, 1);
  await click(document.querySelector(".device-test"));
  assert.equal(captured.length, 2);
});
test("a scheduled invite becoming active cannot start previews after pagehide", async () => {
  let captures = 0;
  window.isSecureContext = true;
  devices.getUserMedia = async ({ audio }) => {
    captures++;
    return stream(audio ? "audio" : "video");
  };
  const code = "j".repeat(32);
  const meeting = { id: "future", title: "Room", status: "scheduled" };
  await render(providers(h(PreJoinPage, { invitation: { code, meeting } })));
  await act(async () => window.dispatchEvent(new window.Event("pagehide")));
  await act(async () => {
    client.setQueryData(["prejoin-conference", "alice", "future", code], {
      status: "success",
      item: { ...meeting, status: "active" },
    });
    await delay(15);
  });
  await act(async () => delay(10));
  assert.equal(captures, 0);
});
test("prejoin cannot enable an extra device from later stored defaults", async () => {
  const permissions = {
    ...readDevicePreferences("alice"),
    cameraEnabled: false,
    microphoneEnabled: true,
  };
  saveDevicePreferences("alice", permissions);
  queueMediaEntry("choice", "alice", permissions);
  saveDevicePreferences("alice", { ...permissions, cameraEnabled: true });
  await render(panel(room(), "choice"));
  assert.deepEqual(
    starts.map((s) => [
      s.capture && s.preferences.microphoneEnabled,
      s.capture && s.preferences.cameraEnabled,
    ]),
    [[true, false]],
  );
});
test("an input disabled while waiting for admission remains disabled", async () => {
  const permissions = {
    ...readDevicePreferences("alice"),
    microphoneEnabled: true,
    cameraEnabled: true,
  };
  queueMediaEntry("choice-disabled", "alice", permissions);
  saveDevicePreferences("alice", { ...permissions, microphoneEnabled: false });
  await render(panel(room(), "choice-disabled"));
  assert.deepEqual(
    starts.map((s) => [
      s.capture && s.preferences.microphoneEnabled,
      s.capture && s.preferences.cameraEnabled,
    ]),
    [[false, true]],
  );
});
test("normal invitation keeps the explicit selection, stops previews and consumes it once", async () => {
  window.isSecureContext = true;
  const previews = [];
  devices.getUserMedia = async ({ audio }) => {
    const captured = stream(audio ? "audio" : "video");
    previews.push(captured);
    return captured;
  };
  await render(
    providers(
      h(PreJoinPage, {
        invitation: {
          code: "a".repeat(32),
          meeting: { id: "approved", title: "Room", status: "active" },
        },
      }),
    ),
  );
  await act(async () => delay(10));
  assert.equal(previews.length, 2);
  await click(document.querySelector(".prejoin-join"));
  assert.ok(
    previews.every((p) => p.getTracks().every((t) => t.readyState === "ended")),
  );
  await render(panel(room(), "approved"));
  await render(null);
  await render(panel(room("later"), "approved"));
  assert.deepEqual(
    starts.map((s) => s.capture),
    [true, false],
  );
});
test("switching away and back cannot restore another session's pending admission", async () => {
  const aliceUser = globalThis.fixtureUser;
  try {
    await render(providers(h(App)));
    queueMediaEntry("old", "alice", readDevicePreferences("alice"));
    globalThis.fixtureUser = { id: "bob" };
    await render(providers(h(App)));
    globalThis.fixtureUser = aliceUser;
    await render(providers(h(ReactFragment, {}, h(App), panel(room(), "old"))));
    assert.deepEqual(
      starts.map((s) => s.capture),
      [false],
    );
  } finally {
    globalThis.fixtureUser = aliceUser;
  }
});
test("50 mount, share, layout, hotplug and leave cycles release every UI-owned resource", async () => {
  for (let i = 0; i < 50; i++) {
    const live = room("call-" + i);
    await render(panel(live));
    const active = starts.at(-1);
    const remote = {
      id: "peer",
      participantId: "b",
      kinds: ["video", "audio"],
      stream: stream("video", "audio"),
    };
    await act(async () => active.publish({ remoteStreams: [remote] }));
    const video = document.querySelector("video");
    assert.ok(video?.srcObject === remote.stream);
    await click(document.querySelectorAll(".room-view-options button")[1]);
    await act(async () =>
      active.publish({
        remoteStreams: [remote],
        localScreen: stream("video"),
        screenSharing: true,
      }),
    );
    await act(async () => hotplug());
    assert.equal(contexts.size, 1);
    assert.equal(starts.length, i + 1);
    await render(null);
    assert.ok(active.stopped);
    assert.equal(video.srcObject, null);
    assert.equal(contexts.size, 0);
    assert.equal(nodes.size, 0);
    assert.equal(events.size, 0);
    assert.equal(listeners.size, 0);
  }
});
test("leaving a waiting room forgets the pending request for later visits", async () => {
  let go;
  function RouterProbe() {
    go = useNavigate();
    return null;
  }
  const app = (child) =>
    providers(h(ReactFragment, {}, h(RouterProbe), h(App), child));
  await render(app());
  queueMediaEntry("abandoned", "alice", readDevicePreferences("alice"));
  await act(async () => go("/conferences/abandoned"));
  await act(async () => go("/"));
  await act(async () => go("/conferences/abandoned"));
  await render(app(panel(room(), "abandoned")));
  assert.deepEqual(
    starts.map((s) => s.capture),
    [false],
  );
});
for (const lost of ["video", "audio"]) {
  test(
    "losing " +
      lost +
      " during pending admission only revokes the disconnected input",
    async () => {
      const pending = Promise.withResolvers();
      globalThis.joinStatus = "left";
      globalThis.pendingJoin = pending.promise;
      window.isSecureContext = true;
      const tracks = {};
      devices.getUserMedia = async ({ audio }) => {
        const kind = audio ? "audio" : "video";
        tracks[kind] = track(kind);
        return new MediaStream([tracks[kind]]);
      };
      const id = "ended-" + lost;
      await render(
        providers(
          h(PreJoinPage, {
            invitation: {
              code: "y".repeat(32),
              meeting: { id, title: "Room", status: "active" },
            },
          }),
        ),
      );
      await act(async () => delay(10));
      assert.ok(tracks.video && tracks.audio);
      await click(document.querySelector(".prejoin-join"));
      await act(async () => {
        tracks[lost].readyState = "ended";
        tracks[lost].onended();
      });
      await act(async () => pending.resolve({ item: { status: "joined" } }));
      await render(panel(room(), id));
      const saved = readDevicePreferences("alice");
      assert.deepEqual(
        [saved.cameraEnabled, saved.microphoneEnabled],
        [lost !== "video", lost !== "audio"],
      );
      assert.deepEqual(
        starts.map((s) => [
          s.capture && s.preferences.cameraEnabled,
          s.capture && s.preferences.microphoneEnabled,
        ]),
        [[lost !== "video", lost !== "audio"]],
      );
    },
  );
}
for (const [kind, key, title] of [
  ["microphone", "m", "Микрофон"],
  ["camera", "v", "Камера"],
]) {
  for (const action of [
    "click-disable",
    "key-disable",
    "click-pending-enable",
  ]) {
    test(
      "private call retains " +
        kind +
        " intent across reconnect during " +
        action,
      async () => {
        globalThis.Element = window.Element;
        globalThis.fixtureLive = room();
        const prop = kind + "Enabled";
        const other = kind === "camera" ? "microphoneEnabled" : "cameraEnabled";
        const initialDevices = {
          [prop]: action !== "click-pending-enable",
          [other]: true,
        };
        const direct = () =>
          h(
            "div",
            { role: "dialog" },
            h(DirectCallMedia, {
              call: {
                conferenceId: "direct",
                caller: { id: "alice", displayName: "Alice" },
                callee: { id: "bob", displayName: "Bob" },
                createdAt: new Date().toISOString(),
              },
              userId: "alice",
              initialDevices,
            }),
          );
        await render(direct());
        const active = starts.at(-1);
        const gate = Promise.withResolvers();
        let seen;
        active.changeSource = (source, enabled) => {
          seen = [source, enabled];
          active.publish({
            ...initialDevices,
            [prop]: false,
            controlBusy: true,
          });
          return gate.promise;
        };
        await act(async () => active.publish(initialDevices));
        if (action === "key-disable")
          await act(async () =>
            document.querySelector('[role="dialog"]').dispatchEvent(
              new window.KeyboardEvent("keydown", {
                key,
                bubbles: true,
                cancelable: true,
              }),
            ),
          );
        else
          await click(document.querySelector('button[title="' + title + '"]'));
        assert.deepEqual(seen, [kind, !initialDevices[prop]]);
        globalThis.fixtureLive = room("replacement");
        await render(direct());
        await act(async () => gate.resolve());
        assert.equal(starts.length, 2);
        assert.equal(starts[1].preferences[other], true);
        assert.equal(starts[1].preferences[prop], false);
      },
    );
  }
}

for (const flavor of ["conference", "compact", "direct"]) {
  for (const action of ["click", "shortcut"]) {
    test(
      flavor +
        " allows only turning off active devices during relay recovery via " +
        action,
      async () => {
        globalThis.Element = window.Element;
        globalThis.fixtureLive = room();
        const initial = { microphoneEnabled: true, cameraEnabled: true };
        const privateCall = flavor === "direct";
        if (!privateCall)
          queueMediaEntry("room", "alice", readDevicePreferences("alice"));
        await render(
          privateCall
            ? h(
                "div",
                { role: "dialog" },
                h(DirectCallMedia, {
                  call: {
                    conferenceId: "direct",
                    caller: { id: "alice", displayName: "Alice" },
                    callee: { id: "bob", displayName: "Bob" },
                    createdAt: new Date().toISOString(),
                  },
                  userId: "alice",
                  initialDevices: initial,
                }),
              )
            : h(RealtimePanel, {
                live: globalThis.fixtureLive,
                conferenceId: "room",
                membership: alice,
                compactControls: flavor === "compact",
              }),
        );
        const active = starts.at(-1),
          calls = [];
        const state = { ...initial, controlBusy: true };
        active.changeSource = (source, enabled) => {
          calls.push([source, enabled]);
          state[source + "Enabled"] = enabled;
          active.publish(state);
        };
        const buttons = () =>
          Array.from(document.querySelectorAll("button[aria-label]")).filter(
            (b) =>
              /^(Выключить|Включить) (камеру|микрофон)$/.test(
                b.getAttribute("aria-label"),
              ),
          );
        await act(async () => active.publish(state));
        assert.equal(buttons().length, 2);
        assert.ok(
          buttons().every((b) => b.disabled),
          "ordinary busy state is unchanged",
        );
        Object.assign(state, {
          recoveringRelay: true,
          mediaPeerId: "",
          connectionState: "connecting",
        });
        await act(async () => active.publish(state));
        assert.ok(
          buttons().every((b) => !b.disabled),
          "recovery must permit stopping each active input",
        );
        const send = async (index, key) => {
          if (action === "click") await click(buttons()[index]);
          else
            await act(async () =>
              (privateCall
                ? document.querySelector('[role="dialog"]')
                : window
              ).dispatchEvent(
                new window.KeyboardEvent("keydown", {
                  key,
                  bubbles: true,
                  cancelable: true,
                }),
              ),
            );
        };
        await send(0, "m");
        assert.deepEqual(
          buttons().map((b) => b.disabled),
          [true, false],
        );
        await send(0, "m");
        await send(1, "v");
        await send(1, "v");
        assert.deepEqual(calls, [
          ["microphone", false],
          ["camera", false],
        ]);
        assert.ok(buttons().every((b) => b.disabled));
      },
    );
  }
}
