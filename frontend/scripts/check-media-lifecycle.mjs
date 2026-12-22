import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function compile(entry, desktop = true, append = "") {
  const result = await build({
    configFile: false,
    root,
    logLevel: "silent",
    define: { __DESKTOP_BUILD__: JSON.stringify(desktop) },
    plugins: [
      {
        name: "lifecycle-test-exports",
        transform(code, id) {
          if (id === resolve(root, entry)) return code + "\n" + append;
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      lib: { entry: resolve(root, entry), formats: ["es"] },
    },
  });
  const output = Array.isArray(result) ? result[0].output : result.output;
  const chunk = output.find((item) => item.type === "chunk" && item.isEntry);
  return import(
    "data:text/javascript;base64," + Buffer.from(chunk.code).toString("base64")
  );
}

// Test-only device/RTCPeerConnection stand-ins expose delayed browser operations.
// Production code is compiled unchanged and driven through its actual public API.
class Track extends EventTarget {
  constructor(kind) {
    super();
    this.kind = kind;
    this.id = randomUUID();
    this.readyState = "live";
    this.enabled = true;
    this.onended = null;
    this.stops = 0;
  }
  stop() {
    this.readyState = "ended";
    this.stops++;
  }
  unplug() {
    this.readyState = "ended";
    this.onended?.();
    this.dispatchEvent(new Event("ended"));
  }
  async applyConstraints() {}
}
class Stream {
  constructor(tracks = []) {
    this.id = randomUUID();
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  addTrack(track) {
    if (!this.tracks.includes(track)) this.tracks.push(track);
  }
  removeTrack(track) {
    this.tracks = this.tracks.filter((item) => item !== track);
  }
}
// Lifecycle-only Web Audio stand-in. The Electron microphone-gain check verifies
// actual signal levels across two RTCPeerConnections with the production class.
class AudioContextFixture {
  static all = [];
  state = "suspended";
  constructor() {
    AudioContextFixture.all.push(this);
  }
  node(properties = {}) {
    return {
      ...properties,
      connect(next) {
        return next;
      },
      disconnect() {},
    };
  }
  createMediaStreamSource() {
    return this.node();
  }
  createGain() {
    return this.node({ gain: { value: 1 } });
  }
  createMediaStreamDestination() {
    return this.node({ stream: new Stream([new Track("audio")]) });
  }
  async resume() {
    this.state = "running";
  }
  async close() {
    this.state = "closed";
  }
}
class Peer {
  static all = [];
  constructor(options) {
    this.options = options;
    this.transceivers = [];
    this.connectionState = "new";
    this.iceConnectionState = "new";
    this.signalingState = "stable";
    Peer.all.push(this);
  }
  addTransceiver(input, options) {
    const track = typeof input === "string" ? null : input;
    const transceiver = {
      mid: String(this.transceivers.length),
      direction: options.direction,
      sender: {
        track,
        replaceTrack: async function (next) {
          this.track = next;
        },
      },
      receiver: { track: new Track(track?.kind ?? input) },
      setCodecPreferences() {},
    };
    this.transceivers.push(transceiver);
    return transceiver;
  }
  getTransceivers() {
    return this.transceivers;
  }
  getReceivers() {
    return this.transceivers.map((item) => item.receiver);
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
  }
  async setLocalDescription(description) {
    this.localDescription = description;
    this.signalingState =
      description.type === "rollback" ? "stable" : "have-local-offer";
  }
  async setRemoteDescription() {
    this.signalingState = "stable";
  }
  async addIceCandidate() {}
  close() {
    this.connectionState = "closed";
    this.closed = true;
  }
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function install(
  capture = async () => new Stream([new Track("audio"), new Track("video")]),
) {
  globalThis.MediaStream = Stream;
  globalThis.AudioContext = AudioContextFixture;
  globalThis.RTCPeerConnection = Peer;
  globalThis.RTCRtpReceiver = { getCapabilities: () => ({ codecs: [] }) };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: capture,
        getDisplayMedia: async () =>
          new Stream([new Track("video"), new Track("audio")]),
      },
    },
  });
  globalThis.window = new EventTarget();
  globalThis.localStorage = { getItem: () => null, setItem() {} };
}
const { primaryParticipantStreams } = await compile("src/presence.ts");
await test("separate microphone and camera streams contribute one visible member tile", () => {
  const mic = { participantId: "peer", kinds: ["audio"] };
  const camera = { participantId: "peer", kinds: ["video"] };
  const replacement = { participantId: "peer", kinds: ["audio", "video"] };
  const quiet = { participantId: "other", kinds: ["audio"] };
  const screen = { ...camera, screen: true };
  const self = { participantId: "self", kinds: ["video"] };
  assert.deepEqual(
    [
      ...primaryParticipantStreams(
        [mic, quiet, screen, self, camera, replacement],
        "self",
      ).values(),
    ],
    [camera, quiet],
  );
  assert.equal(primaryParticipantStreams([mic, screen]).get("peer"), mic);
  assert.equal(primaryParticipantStreams([camera, mic]).get("peer"), camera);
});

const { ConferenceMediaClient } = await compile("src/media.ts");
const { captureWithDeviceFallback, inputTrackConstraints, routeAudioOutput } =
  await compile("src/mediaDevices.ts");
const { createRemotePlayback } = await compile("src/remotePlayback.ts");
async function joined({
  capture = true,
  options,
  sendError,
  platform,
  ice = {},
  policyLoader,
} = {}) {
  const commands = [];
  const client = new ConferenceMediaClient(
    (type, data) => {
      if (sendError?.(type)) throw new Error("fixture signalling disconnected");
      const id = randomUUID();
      commands.push({ type, data, id });
      return id;
    },
    () => {},
    platform,
    policyLoader,
  );
  await client.start(capture, options);
  const join = commands.find((command) => command.type === "media.join");
  assert.ok(join, "client sends native-independent existing media.join");
  const peerID = randomUUID();
  client.handle({
    type: "media.joined",
    replyTo: join.id,
    data: {
      mediaPeerId: peerID,
      workerId: "fixture",
      maxPeers: 2,
      tracks: [],
      iceServers: [
        {
          urls: "turn:fixture.invalid:3478",
          username: "fixture",
          credential: "fixture-only",
        },
      ],
      iceTransportPolicy: "relay",
      ...ice,
    },
  });
  await client.queue;
  assert.equal(client.snapshot().mediaPeerId, peerID);
  return { client, pc: Peer.all.at(-1), commands, peerID };
}

async function answerOffer({ client, pc, peerID, commands }) {
  const offer = commands.findLast(({ type }) => type === "media.offer");
  assert.ok(offer);
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  client.handle({
    type: "media.answer",
    data: {
      mediaPeerId: peerID,
      negotiationId: offer.data.negotiationId,
      sdp: "v=0\r\n",
    },
  });
  await client.queue;
  const ready = commands.findLast(({ type }) => type === "media.ready");
  assert.ok(ready);
  client.handle({ type: "ack", replyTo: ready.id, data: { type: ready.type } });
  await client.queue;
}

await test("unrelated room errors do not stop an established call or roll back its SDP", async () => {
  install();
  const session = await joined();
  const { client, pc, commands } = session;
  try {
    await answerOffer(session);
    for (const code of [
      "bad_request",
      "media_policy_blocked",
      "screen_sharing_conflict",
    ]) {
      client.handle({ type: "error", data: { code } });
      await client.queue;
      assert.equal(client.snapshot().active, true, code);
      assert.equal(client.snapshot().cameraEnabled, true);
      assert.equal(pc.signalingState, "stable");
      assert.equal(commands.filter((m) => m.type === "media.offer").length, 1);
    }
    client.configure({ hideParticipantVideo: true });
    await client.queue;
    client.handle({
      type: "error",
      replyTo: commands.at(-1).id,
      data: { code: "bad_request" },
    });
    await client.queue;
    assert.equal(client.snapshot().active, false);
  } finally {
    client.stop();
  }
});

await test("late answers need an active matching negotiation before applying remote SDP", async () => {
  install();
  const session = await joined({ capture: false });
  const { client, pc, peerID, commands } = session;
  try {
    await answerOffer(session);
    let writes = 0;
    pc.setRemoteDescription = async () => {
      writes++;
    };
    client.handle({
      type: "media.answer",
      data: { mediaPeerId: peerID, sdp: "v=0\r\n" },
    });
    await client.queue;
    assert.equal(writes, 0);
    assert.equal(client.snapshot().active, true);
    assert.equal(commands.filter((m) => m.type === "media.ready").length, 1);
  } finally {
    client.stop();
  }
});

await test("a failed local renegotiation cannot strand a live device behind an unanswered offer", async () => {
  for (const failure of ["createOffer", "setLocalDescription", "media.offer"]) {
    install();
    let armed = false;
    const session = await joined({
      sendError: (type) => armed && type === failure,
    });
    const { client, pc } = session;
    const hardware = client.snapshot().localStream.getTracks();
    try {
      await answerOffer(session);
      armed = true;
      if (failure !== "media.offer")
        pc[failure] = async () => {
          throw new Error("negotiation failed");
        };
      await client.changeSource("camera", false);
      assert.equal(client.snapshot().active, false, failure);
      assert.equal(pc.closed, true);
      assert.ok(hardware.every((track) => track.readyState === "ended"));
      assert.ok(client.snapshot().error);
    } finally {
      client.stop();
    }
  }
});

await test("ICE drain stops on the first signalling failure and cannot rearm a closed peer", async () => {
  install();
  globalThis.RTCPeerConnection = class extends Peer {
    async setLocalDescription(description) {
      this.onicecandidate({
        candidate: { toJSON: () => ({ candidate: "candidate:fixture" }) },
      });
      this.onicecandidate({ candidate: null });
      return super.setLocalDescription(description);
    }
  };
  let attempts = 0;
  const { client, pc } = await joined({
    capture: false,
    sendError: (type) => type === "media.ice" && ++attempts > 0,
  });
  try {
    assert.equal(attempts, 1);
    assert.equal(pc.closed, true);
    assert.equal(client.snapshot().active, false);
  } finally {
    clearTimeout(client.timer);
    client.stop();
  }
});

await test("leaving during createOffer does not write SDP on a closed peer or affect a new call", async () => {
  install();
  const session = await joined({ capture: false });
  const { client, pc, peerID } = session;
  await answerOffer(session);
  const started = deferred();
  const result = deferred();
  let writes = 0;
  pc.createOffer = () => {
    started.resolve();
    return result.promise;
  };
  pc.setLocalDescription = async () => {
    writes++;
  };
  client.handle({
    type: "media.renegotiate",
    data: { mediaPeerId: peerID, revision: 1 },
  });
  await started.promise;
  client.stop();
  const next = await joined({ capture: false });
  try {
    result.resolve({ type: "offer", sdp: "v=0\r\n" });
    await client.queue;
    next.client.handle({ type: "media.left", data: { mediaPeerId: peerID } });
    await next.client.queue;
    assert.equal(writes, 0);
    assert.equal(next.client.snapshot().active, true);
    assert.equal(client.snapshot().active, false);
  } finally {
    next.client.stop();
  }
});

await test("closing while permission is pending stops late capture without creating a peer", async () => {
  const pending = deferred();
  install(() => pending.promise);
  const sent = [];
  const client = new ConferenceMediaClient(
    (type) => {
      sent.push(type);
      return "request";
    },
    () => {},
  );
  const starting = client.start(true);
  client.stop();
  const stream = new Stream([new Track("audio"), new Track("video")]);
  pending.resolve(stream);
  await starting;
  assert.ok(stream.getTracks().every((track) => track.readyState === "ended"));
  assert.equal(sent.includes("media.join"), false);
  assert.equal(client.snapshot().active, false);
});

await test("moderator revocation stops hardware while media.join is pending", async () => {
  const stream = new Stream([new Track("audio"), new Track("video")]);
  install(async () => stream);
  const client = new ConferenceMediaClient(
    () => "join",
    () => {},
  );
  try {
    await client.start();
    client.setPolicy({
      version: 2,
      microphoneBlocked: true,
      cameraBlocked: true,
    });
    assert.ok(
      stream.getTracks().every((track) => track.readyState === "ended"),
    );
    client.setPolicy({ version: 1 });
    assert.equal(client.snapshot().cameraEnabled, false);
  } finally {
    client.stop();
  }
});

await test("revoked initial permission cannot resume when the moderator later unblocks an input", async () => {
  for (const [source, kind] of [
    ["microphone", "audio"],
    ["camera", "video"],
  ]) {
    const pending = deferred();
    install(() => pending.promise);
    const client = new ConferenceMediaClient(
      () => "join",
      () => {},
    );
    const tracks = [new Track("audio"), new Track("video")];
    try {
      const joining = client.start();
      client.setPolicy({ version: 1, [source + "Blocked"]: true });
      client.setPolicy({ version: 2 });
      pending.resolve(new Stream(tracks));
      await joining;
      const revoked = tracks.find((t) => t.kind === kind);
      const allowed = tracks.find((t) => t.kind !== kind);
      assert.equal(revoked.readyState, "ended", source);
      assert.deepEqual(client.snapshot().localStream.getTracks(), [allowed]);
    } finally {
      client.stop();
    }
  }
});

await test("revoked input consent cannot open a fallback but the client still joins as receiver", async () => {
  const pending = deferred();
  let requests = 0;
  install(async () => {
    requests++;
    return requests === 1 ? pending.promise : new Stream([new Track("video")]);
  });
  const commands = [];
  const client = new ConferenceMediaClient(
    (type) => {
      commands.push(type);
      return "join";
    },
    () => {},
  );
  try {
    const joining = client.start(true, {
      microphoneEnabled: false,
      videoInputId: "usb-camera",
    });
    client.setPolicy({ version: 1, cameraBlocked: true });
    pending.reject(new DOMException("unplugged", "NotFoundError"));
    await joining;
    assert.equal(requests, 1);
    assert.deepEqual(commands, ["media.join"]);
    assert.equal(client.snapshot().localStream, null);
  } finally {
    client.stop();
  }
});

await test("unblocking after a pending device change requires fresh consent for that input", async () => {
  for (const [source, kind, slot] of [
    ["microphone", "audio", 0],
    ["camera", "video", 1],
  ]) {
    install();
    const { client, pc } = await joined({ capture: false });
    const pending = deferred();
    const late = new Track(kind);
    navigator.mediaDevices.getUserMedia = () => pending.promise;
    try {
      const replacing = client.changeSource(source, true);
      client.setPolicy({ version: 1, [source + "Blocked"]: true });
      client.setPolicy({ version: 2 });
      pending.resolve(new Stream([late]));
      await replacing;
      assert.equal(late.readyState, "ended", source);
      assert.equal(pc.transceivers[slot].sender.track, null);
      navigator.mediaDevices.getUserMedia = async () =>
        new Stream([new Track(kind)]);
      await client.changeSource(source, true);
      assert.equal(pc.transceivers[slot].sender.track.readyState, "live");
    } finally {
      client.stop();
    }
  }
});

await test("a camera rejecting the worker profile cannot prevent microphone and remote media setup", async () => {
  const video = new Track("video");
  const audio = new Track("audio");
  video.applyConstraints = async () => {
    throw new DOMException("profile unavailable", "OverconstrainedError");
  };
  install(async () => new Stream([audio, video]));
  const session = await joined();
  const { client, pc, commands } = session;
  try {
    assert.equal(client.snapshot().active, true);
    assert.equal(video.readyState, "ended");
    assert.equal(audio.readyState, "live");
    assert.deepEqual(client.snapshot().localStream.getTracks(), [audio]);
    assert.equal(pc.transceivers[1].direction, "recvonly");
    assert.deepEqual(
      commands.at(-1).data.publications.map((p) => p.source),
      ["microphone"],
    );
    await answerOffer(session);
    assert.equal(client.snapshot().connectionState, "connected");
  } finally {
    client.stop();
  }
});

await test("a failed microphone processor can never publish raw audio or disconnect camera and receivers", async () => {
  const audio = new Track("audio");
  const video = new Track("video");
  install(async () => new Stream([audio, video]));
  globalThis.AudioContext = class extends AudioContextFixture {
    async resume() {
      throw new DOMException("unavailable", "NotReadableError");
    }
  };
  const session = await joined();
  const { client, pc, commands } = session;
  try {
    assert.equal(client.snapshot().active, true);
    assert.equal(audio.readyState, "ended");
    assert.equal(video.readyState, "live");
    assert.equal(AudioContextFixture.all.at(-1).state, "closed");
    assert.deepEqual(client.snapshot().localStream.getTracks(), [video]);
    assert.equal(pc.transceivers[0].direction, "recvonly");
    assert.equal(pc.transceivers[0].sender.track, null);
    assert.deepEqual(
      commands.at(-1).data.publications.map((p) => p.source),
      ["camera"],
    );
    await answerOffer(session);
    assert.equal(client.snapshot().connectionState, "connected");
  } finally {
    client.stop();
  }
});

await test("a policy immediately following media.joined takes effect before the first publication", async () => {
  install();
  const commands = [];
  const client = new ConferenceMediaClient(
    (type, data) => {
      commands.push({ type, data });
      return "join";
    },
    () => {},
  );
  try {
    await client.start();
    const mediaPeerId = randomUUID();
    const camera = client.snapshot().localStream.getVideoTracks()[0];
    client.handle({
      type: "media.joined",
      replyTo: "join",
      data: {
        mediaPeerId,
        workerId: "fixture",
        maxPeers: 2,
        tracks: [],
        iceServers: [],
        policy: { version: 1 },
      },
    });
    client.handle({
      type: "media.policy",
      data: { mediaPeerId, policy: { version: 2, cameraBlocked: true } },
    });
    await client.queue;
    assert.equal(camera.readyState, "ended");
    assert.deepEqual(
      commands.at(-1).data.publications.map((p) => p.source),
      ["microphone"],
    );
  } finally {
    client.stop();
  }
});

await test("terminal worker events immediately release hardware during a stalled sender operation", async () => {
  for (const [type, state] of [
    ["media.state", "failed"],
    ["media.state", "closed"],
    ["media.left", undefined],
  ]) {
    install();
    const { client, pc, peerID } = await joined();
    const hardware = client.snapshot().localStream.getTracks();
    const replacement = new Track("video");
    navigator.mediaDevices.getUserMedia = async () => new Stream([replacement]);
    const pending = deferred();
    const started = deferred();
    pc.transceivers[1].sender.replaceTrack = () => {
      started.resolve();
      return pending.promise;
    };
    const changing = client.changeSource("camera", true, "usb");
    try {
      await started.promise;
      client.handle({ type, data: { mediaPeerId: randomUUID(), state } });
      assert.equal(client.snapshot().active, true);
      client.handle({ type, data: { mediaPeerId: peerID, state } });
      assert.equal(client.snapshot().active, false);
      assert.equal(pc.closed, true);
      assert.ok(
        [...hardware, replacement].every((t) => t.readyState === "ended"),
      );
    } finally {
      pending.resolve();
      await changing;
      await client.queue;
      client.stop();
    }
  }
});

await test("a rejected publication releases revoked capture before a delayed SDP rollback", async () => {
  for (const code of ["media_policy_blocked", "screen_sharing_conflict"]) {
    install();
    const session = await joined();
    const { client, pc, commands } = session;
    await answerOffer(session);
    await client.startScreen();
    const tracks = client.snapshot().localScreen.getTracks();
    const inputs = client.snapshot().localStream.getTracks();
    const started = deferred();
    const pending = deferred();
    const original = pc.setLocalDescription.bind(pc);
    pc.setLocalDescription = async (description) => {
      if (description.type === "rollback") {
        started.resolve();
        await pending.promise;
      }
      return original(description);
    };
    try {
      client.handle({
        type: "error",
        replyTo: commands.at(-1).id,
        data: { code },
      });
      await started.promise;
      assert.ok(tracks.every((track) => track.readyState === "ended"));
      const inputState = code === "media_policy_blocked" ? "ended" : "live";
      assert.ok(inputs.every((track) => track.readyState === inputState));
    } finally {
      pending.resolve();
      await client.queue;
      client.stop();
    }
  }
});

await test("reused remote receivers follow the new Pion stream id before the old publication disappears", async () => {
  install();
  const { client, pc, peerID } = await joined({ capture: false });
  function publication() {
    const id = randomUUID();
    return {
      id: randomUUID(),
      participantId: randomUUID(),
      mediaPeerId: id,
      streamId: id,
      kind: "video",
      source: "camera",
    };
  }
  const first = publication();
  const second = publication();
  const track = pc.transceivers[1].receiver.track;
  track.id = first.id;
  const catalog = async (revision, tracks) => {
    client.handle({
      type: "media.tracks",
      data: { mediaPeerId: peerID, revision, tracks },
    });
    await client.queue;
  };
  try {
    await catalog(1, [first]);
    pc.ontrack({ track, streams: [{ id: first.streamId }] });
    assert.equal(
      client.snapshot().remoteStreams[0].participantId,
      first.participantId,
    );
    await catalog(2, [first, second]);
    pc.ontrack({ track, streams: [{ id: second.streamId }] });
    await catalog(1, [first]);
    assert.deepEqual(
      client.snapshot().remoteStreams.map((item) => item.participantId),
      [second.participantId],
    );
    await catalog(3, [second]);
    assert.deepEqual(client.snapshot().remoteStreams[0].stream.getTracks(), [
      track,
    ]);
    await catalog(4, []);
    assert.deepEqual(client.snapshot().remoteStreams, []);
    assert.equal(track.onended, null);
    assert.equal(track.readyState, "live");
  } finally {
    client.stop();
  }
});

await test("superseding and withdrawing a remote track detaches its ended listener without killing a receiver", async () => {
  install();
  const { client, pc, peerID } = await joined({ capture: false });
  const first = pc.transceivers[1].receiver.track;
  const second = pc.transceivers[5].receiver.track;
  const remote = randomUUID();
  const entry = {
    id: randomUUID(),
    mediaPeerId: remote,
    participantId: randomUUID(),
    streamId: remote,
    kind: "video",
    source: "camera",
  };
  try {
    client.handle({
      type: "media.tracks",
      data: { mediaPeerId: peerID, revision: 1, tracks: [entry] },
    });
    await client.queue;
    pc.ontrack({ track: first, streams: [{ id: remote }] });
    pc.ontrack({ track: second, streams: [{ id: remote }] });
    assert.equal(first.onended, null);
    assert.equal(first.readyState, "live");
    assert.deepEqual(client.snapshot().remoteStreams[0].stream.getTracks(), [
      second,
    ]);
    client.handle({
      type: "media.tracks",
      data: { mediaPeerId: peerID, revision: 2, tracks: [] },
    });
    await client.queue;
    assert.equal(second.onended, null);
    assert.equal(second.readyState, "live");
    assert.equal(client.snapshot().remoteStreams.length, 0);
  } finally {
    client.stop();
  }
});

await test("a stalled renegotiation is bounded even when the previous call was connected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  install();
  const session = await joined();
  const { client, pc } = session;
  const pending = deferred();
  const started = deferred();
  const tracks = client.snapshot().localStream.getTracks();
  try {
    await answerOffer(session);
    pc.createOffer = () => {
      started.resolve();
      return pending.promise;
    };
    client.configure({ hideParticipantVideo: true });
    await started.promise;
    t.mock.timers.tick(15001);
    assert.equal(client.snapshot().active, false);
    assert.equal(pc.closed, true);
    assert.ok(tracks.every((track) => track.readyState === "ended"));
  } finally {
    pending.resolve({ type: "offer", sdp: "v=0\r\n" });
    await client.queue;
    client.stop();
  }
});

await test("an acknowledged media.ready cannot time out behind device changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  install();
  const { client, pc, commands, peerID } = await joined();
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  client.handle({
    type: "media.answer",
    data: {
      mediaPeerId: peerID,
      negotiationId: commands.at(-1).data.negotiationId,
      sdp: "v=0\r\n",
    },
  });
  await client.queue;
  const ready = commands.at(-1);
  assert.equal(ready.type, "media.ready");
  const pending = deferred();
  const started = deferred();
  pc.transceivers[1].sender.replaceTrack = () => {
    started.resolve();
    return pending.promise;
  };
  const changing = client.changeSource("camera", false);
  try {
    await started.promise;
    client.handle({
      type: "ack",
      replyTo: ready.id,
      data: { type: ready.type },
    });
    t.mock.timers.tick(15001);
    assert.equal(client.snapshot().active, true);
  } finally {
    pending.resolve();
    await changing;
    await client.queue;
    client.stop();
  }
});

await test("a transient disconnection recovers once and persistent loss closes hardware on deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  install();
  const session = await joined();
  const { client, pc, commands } = session;
  const before = Peer.all.length;
  const tracks = client.snapshot().localStream.getTracks();
  const state = (value) => {
    pc.connectionState = value;
    pc.onconnectionstatechange();
  };
  try {
    await answerOffer(session);
    state("disconnected");
    t.mock.timers.tick(7999);
    state("connected");
    t.mock.timers.tick(8100);
    assert.equal(client.snapshot().active, true);
    assert.equal(Peer.all.length, before);
    state("disconnected");
    t.mock.timers.tick(8000);
    assert.equal(client.snapshot().active, false);
    assert.equal(pc.closed, true);
    assert.ok(tracks.every((track) => track.readyState === "ended"));
    assert.equal(commands.filter((m) => m.type === "media.leave").length, 1);
  } finally {
    client.stop();
  }
});

await test("TURN relay policy reaches RTCPeerConnection and stopping detaches all callbacks and tracks", async () => {
  install();
  const { client, pc } = await joined();
  try {
    assert.equal(pc.options.iceTransportPolicy, "relay");
    assert.equal(pc.options.bundlePolicy, "max-bundle");
    const local = client.snapshot().localStream.getTracks();
    const remote = new Track("video");
    pc.ontrack({ track: remote, streams: [new Stream([remote])] });
    const receivers = pc.getReceivers().map((receiver) => receiver.track);
    client.stop();
    client.stop();
    for (const track of [...local, ...receivers, remote]) {
      assert.equal(track.readyState, "ended");
      assert.equal(track.onended, null);
    }
    for (const field of [
      "ontrack",
      "onicecandidate",
      "onconnectionstatechange",
      "oniceconnectionstatechange",
      "onsignalingstatechange",
    ])
      assert.equal(pc[field], null);
    assert.equal(pc.closed, true);
    assert.equal(client.snapshot().localStream, null);
  } finally {
    client.stop();
  }
});

await test("revocation wins a device replacement already awaiting the browser sender", async () => {
  install();
  const { client, pc, peerID } = await joined();
  const pending = deferred();
  const entered = deferred();
  const newTrack = new Track("video");
  const original = client.snapshot().localStream.getVideoTracks()[0];
  navigator.mediaDevices.getUserMedia = async () => new Stream([newTrack]);
  const sender = pc.transceivers[1].sender;
  sender.replaceTrack = async (track) => {
    if (track === newTrack) {
      entered.resolve();
      await pending.promise;
    }
    sender.track = track;
  };
  try {
    const replacing = client.changeSource("camera", true, "new-camera");
    await entered.promise;
    client.handle({
      type: "media.policy",
      data: {
        mediaPeerId: peerID,
        policy: { version: 3, cameraBlocked: true },
      },
    });
    assert.equal(
      original.readyState,
      "ended",
      "previous device releases before replacement resolves",
    );
    assert.equal(
      newTrack.readyState,
      "ended",
      "new capture releases even while replaceTrack is still awaiting",
    );
    pending.resolve();
    await replacing;
    await client.queue;
    assert.equal(newTrack.readyState, "ended");
    assert.equal(sender.track, null);
    assert.equal(client.snapshot().cameraEnabled, false);
  } finally {
    pending.resolve();
    client.stop();
  }
});

await test("leave releases pending replacement before the sender promise resolves", async () => {
  install();
  const { client, pc } = await joined();
  const pending = deferred();
  const entered = deferred();
  const track = new Track("audio");
  navigator.mediaDevices.getUserMedia = async () => new Stream([track]);
  pc.transceivers[0].sender.replaceTrack = async () => {
    entered.resolve();
    await pending.promise;
  };
  const replacing = client.changeSource("microphone", true, "pending");
  await entered.promise;
  client.stop();
  assert.equal(track.readyState, "ended");
  pending.resolve();
  await replacing;
});

await test("stop screen releases video and audio before deferred sender cleanup completes", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  try {
    await client.startScreen();
    const screen = client.snapshot().localScreen.getTracks();
    const pending = deferred();
    pc.transceivers[2].sender.replaceTrack = async () => pending.promise;
    const stopping = client.stopScreen();
    assert.ok(screen.every((track) => track.readyState === "ended"));
    assert.equal(client.snapshot().screenSharing, false);
    pending.resolve();
    await stopping;
    assert.equal(client.snapshot().localScreen, null);
  } finally {
    client.stop();
  }
});

await test("unplugging shared video stops shared audio even if signalling send fails", async () => {
  install();
  const { client, peerID } = await joined({
    capture: false,
    sendError: (type) => type === "media.unpublish",
  });
  try {
    await client.startScreen();
    const screen = client.snapshot().localScreen;
    const video = screen.getVideoTracks()[0];
    client.ownPublished.set("fixture-publication", {
      id: "fixture-publication",
      source: "video/screen",
      mediaPeerId: peerID,
    });
    assert.doesNotThrow(() => video.unplug());
    await client.queue;
    assert.ok(
      screen.getTracks().every((track) => track.readyState === "ended"),
    );
    assert.equal(client.snapshot().screenSharing, false);
  } finally {
    client.stop();
  }
});

await test("closing while display picker is pending releases late selected tracks", async () => {
  install();
  const { client } = await joined({ capture: false });
  const pending = deferred();
  navigator.mediaDevices.getDisplayMedia = () => pending.promise;
  const sharing = client.startScreen();
  client.stop();
  const stream = new Stream([new Track("video"), new Track("audio")]);
  pending.resolve(stream);
  await sharing;
  assert.ok(stream.getTracks().every((track) => track.readyState === "ended"));
  assert.equal(client.snapshot().screenSharing, false);
});

await test("stopping or revoking screen intent rejects late picker consent and permits only a fresh explicit retry", async () => {
  for (const action of ["stop", "screen-policy", "camera-policy"]) {
    install();
    const { client, pc } = await joined({ capture: false });
    const pending = deferred();
    let requests = 0;
    navigator.mediaDevices.getDisplayMedia = () => {
      requests++;
      return pending.promise;
    };
    try {
      const starting = client.startScreen();
      if (action === "stop") await client.stopScreen();
      else {
        const field =
          action === "screen-policy" ? "screenBlocked" : "cameraBlocked";
        client.setPolicy({ version: 1, [field]: true });
        client.setPolicy({ version: 2, [field]: false });
      }
      const late = new Stream([new Track("video"), new Track("audio")]);
      pending.resolve(late);
      await starting;
      await client.queue;
      assert.ok(
        late.getTracks().every((track) => track.readyState === "ended"),
        action,
      );
      assert.equal(client.snapshot().screenSharing, false);
      assert.equal(pc.transceivers[2].sender.track, null);
      assert.equal(pc.transceivers[3].sender.track, null);
      assert.equal(
        requests,
        1,
        "discarding stale consent never requests another capture",
      );
      navigator.mediaDevices.getDisplayMedia = async () => {
        requests++;
        return new Stream([new Track("video")]);
      };
      await client.startScreen();
      assert.equal(requests, 2);
      assert.equal(
        client.snapshot().screenSharing,
        true,
        "a later explicit action gets independent fresh consent",
      );
    } finally {
      pending.resolve(new Stream());
      client.stop();
    }
  }
});

await test("cancelling a queued screen publication releases capture and cannot install its sender later", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  const queued = deferred();
  const captured = new Stream([new Track("video"), new Track("audio")]);
  navigator.mediaDevices.getDisplayMedia = async () => captured;
  client.queue = queued.promise;
  const starting = client.startScreen();
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = client.stopScreen();
  assert.ok(
    captured.getTracks().every((track) => track.readyState === "ended"),
  );
  queued.resolve();
  try {
    await Promise.all([starting, stopping]);
    assert.equal(client.snapshot().screenSharing, false);
    assert.equal(pc.transceivers[2].sender.track, null);
    assert.equal(pc.transceivers[3].sender.track, null);
  } finally {
    queued.resolve();
    client.stop();
  }
});

await test("stop during the screen video sender await never installs the already cancelled screen audio", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  const pending = deferred();
  const entered = deferred();
  const video = new Track("video");
  const audio = new Track("audio");
  navigator.mediaDevices.getDisplayMedia = async () =>
    new Stream([video, audio]);
  const videoSender = pc.transceivers[2].sender;
  videoSender.replaceTrack = async (track) => {
    if (track === video) {
      entered.resolve();
      await pending.promise;
    }
    videoSender.track = track;
  };
  const audioCalls = [];
  const audioSender = pc.transceivers[3].sender;
  audioSender.replaceTrack = async (track) => {
    audioCalls.push(track);
    audioSender.track = track;
  };
  const starting = client.startScreen();
  await entered.promise;
  const stopping = client.stopScreen();
  assert.equal(video.readyState, "ended");
  assert.equal(audio.readyState, "ended");
  pending.resolve();
  try {
    await Promise.all([starting, stopping]);
    assert.equal(audioCalls.includes(audio), false);
    assert.equal(client.snapshot().screenSharing, false);
    assert.equal(videoSender.track, null);
    assert.equal(audioSender.track, null);
  } finally {
    pending.resolve();
    client.stop();
  }
});

await test("screen ending during either sender replacement cannot claim its image is still being shared", async () => {
  for (const pendingSender of [2, 3]) {
    install();
    const { client, pc } = await joined({ capture: false });
    const video = new Track("video");
    const audio = new Track("audio");
    const pending = deferred();
    const entered = deferred();
    const captured = new Stream([video, audio]);
    navigator.mediaDevices.getDisplayMedia = async () => captured;
    const sender = pc.transceivers[pendingSender].sender;
    const awaited = pendingSender === 2 ? video : audio;
    sender.replaceTrack = async (track) => {
      if (track === awaited) {
        entered.resolve();
        await pending.promise;
      }
      sender.track = track;
    };
    const audioCalls = [];
    if (pendingSender === 2)
      pc.transceivers[3].sender.replaceTrack = async (track) => {
        audioCalls.push(track);
        pc.transceivers[3].sender.track = track;
      };
    const starting = client.startScreen();
    await entered.promise;
    video.unplug();
    pending.resolve();
    try {
      await starting;
      await client.queue;
      assert.ok(
        captured.getTracks().every((track) => track.readyState === "ended"),
      );
      assert.equal(pc.transceivers[2].sender.track, null);
      assert.equal(pc.transceivers[3].sender.track, null);
      assert.equal(client.snapshot().screenSharing, false);
      assert.match(client.snapshot().error, /Захват экрана завершён/);
      assert.equal(
        client.snapshot().error.includes("Изображение продолжает передаваться"),
        false,
      );
      if (pendingSender === 2) assert.equal(audioCalls.includes(audio), false);
    } finally {
      pending.resolve();
      client.stop();
    }
  }
});

await test("mic revocation during screen consent discards late system audio while preserving allowed video", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  const pending = deferred();
  navigator.mediaDevices.getDisplayMedia = () => pending.promise;
  try {
    const starting = client.startScreen();
    client.setPolicy({ version: 1, microphoneBlocked: true });
    client.setPolicy({ version: 2, microphoneBlocked: false });
    const video = new Track("video");
    const audio = new Track("audio");
    pending.resolve(new Stream([video, audio]));
    await starting;
    assert.equal(video.readyState, "live");
    assert.equal(audio.readyState, "ended");
    assert.equal(client.snapshot().screenSharing, true);
    assert.equal(pc.transceivers[2].sender.track, video);
    assert.equal(pc.transceivers[3].sender.track, null);
    await client.stopScreen();
    const freshVideo = new Track("video");
    const freshAudio = new Track("audio");
    let requests = 0;
    navigator.mediaDevices.getDisplayMedia = async () => {
      requests++;
      return new Stream([freshVideo, freshAudio]);
    };
    await client.startScreen();
    assert.equal(
      requests,
      1,
      "only a fresh explicit capture can publish audio after moderation allowed it again",
    );
    assert.equal(pc.transceivers[2].sender.track, freshVideo);
    assert.equal(pc.transceivers[3].sender.track, freshAudio);
  } finally {
    pending.resolve(new Stream());
    client.stop();
  }
});

await test("screen capture cancellation, unavailable sources and gesture errors leave camera and microphone running", async () => {
  for (const [name, message] of [
    ["NotAllowedError", /выбор отменён или система не разрешила/],
    ["NotFoundError", /Не удалось получить экран или окно/],
    ["NotReadableError", /выбранный экран или окно/],
    ["InvalidStateError", /вернитесь в окно MeetSpace/],
    ["NotSupportedError", /недоступна в этой среде/],
  ]) {
    install();
    const { client, pc } = await joined();
    const local = client.snapshot().localStream.getTracks();
    let requests = 0;
    navigator.mediaDevices.getDisplayMedia = async () => {
      requests++;
      throw { name, message: "raw private backend details" };
    };
    try {
      await client.startScreen();
      assert.equal(requests, 1);
      assert.equal(client.snapshot().active, true);
      assert.equal(client.snapshot().screenSharing, false);
      assert.ok(local.every((track) => track.readyState === "live"));
      assert.match(client.snapshot().error, message);
      assert.equal(client.snapshot().error.includes("raw private"), false);
      assert.equal(pc.transceivers[2].sender.track, null);
      assert.equal(pc.transceivers[3].sender.track, null);
    } finally {
      client.stop();
    }
  }
});

await test("explicit screen source switching preserves the old capture until both new senders are ready", async () => {
  install();
  const { client, pc } = await joined();
  const gate = deferred();
  try {
    await client.startScreen();
    const old = client.snapshot().localScreen.getTracks();
    const inputs = client.snapshot().localStream.getTracks();
    const next = new Stream([new Track("video"), new Track("audio")]);
    navigator.mediaDevices.getDisplayMedia = async () => next;
    const audioSender = pc.transceivers[3].sender;
    audioSender.replaceTrack = async function (track) {
      await gate.promise;
      this.track = track;
    };
    const switching = client.startScreen();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(old.every((track) => track.readyState === "live"));
    assert.equal(client.snapshot().screenSharing, true);
    gate.resolve();
    await switching;
    assert.ok(old.every((track) => track.readyState === "ended"));
    assert.ok(inputs.every((track) => track.readyState === "live"));
    assert.deepEqual(
      client.snapshot().localScreen.getTracks(),
      next.getTracks(),
    );
    assert.equal(pc.transceivers[2].sender.track, next.getVideoTracks()[0]);
    assert.equal(pc.transceivers[3].sender.track, next.getAudioTracks()[0]);
    assert.equal(client.snapshot().error, null);
    next.getVideoTracks()[0].unplug();
    assert.ok(next.getTracks().every((track) => track.readyState === "ended"));
    await client.queue;
    assert.equal(client.snapshot().screenSharing, false);
  } finally {
    gate.resolve();
    client.stop();
  }
});

await test("cancelling a source switch is silent and picker failures leave the ongoing share intact", async () => {
  for (const name of [
    "NotAllowedError",
    "PermissionDeniedError",
    "NotFoundError",
    "NotReadableError",
  ]) {
    install();
    const { client, pc } = await joined({ platform: "darwin" });
    try {
      await client.startScreen();
      const old = client.snapshot().localScreen.getTracks();
      navigator.mediaDevices.getDisplayMedia = async () => {
        throw new DOMException("private details", name);
      };
      await client.startScreen();
      assert.ok(old.every((track) => track.readyState === "live"));
      assert.equal(client.snapshot().screenSharing, true);
      assert.equal(pc.transceivers[2].sender.track, old[0]);
      assert.equal(pc.transceivers[3].sender.track, old[1]);
      if (name === "NotAllowedError" || name === "PermissionDeniedError")
        assert.equal(client.snapshot().error, null);
      else
        assert.ok(
          client.snapshot().error &&
            !client.snapshot().error.includes("private details"),
        );
    } finally {
      client.stop();
    }
  }
});

await test("a rejected screen sender rolls back both sources without ending the previous capture", async () => {
  for (const rejectedSender of [2, 3]) {
    install();
    const { client, pc } = await joined({ capture: false });
    try {
      await client.startScreen();
      const old = client.snapshot().localScreen.getTracks();
      const next = new Stream([new Track("video"), new Track("audio")]);
      navigator.mediaDevices.getDisplayMedia = async () => next;
      pc.transceivers[rejectedSender].sender.replaceTrack = async function (
        track,
      ) {
        if (next.getTracks().includes(track))
          throw new DOMException("sender rejected", "NotReadableError");
        this.track = track;
      };
      await client.startScreen();
      assert.ok(
        next.getTracks().every((track) => track.readyState === "ended"),
      );
      assert.ok(old.every((track) => track.readyState === "live"));
      assert.equal(pc.transceivers[2].sender.track, old[0]);
      assert.equal(pc.transceivers[3].sender.track, old[1]);
      assert.equal(client.snapshot().screenSharing, true);
      assert.match(client.snapshot().error, /Прежний источник продолжает/);
    } finally {
      client.stop();
    }
  }
});

await test("an ended replacement source never discards the valid previous screen", async () => {
  for (const failurePhase of ["before-swap", "after-video", "after-audio"]) {
    install();
    const { client, pc } = await joined({ capture: false });
    try {
      await client.startScreen();
      const old = client.snapshot().localScreen.getTracks();
      const video = new Track("video"),
        audio = new Track("audio");
      navigator.mediaDevices.getDisplayMedia = async () =>
        new Stream([video, audio]);
      if (failurePhase === "before-swap") video.stop();
      else
        pc.transceivers[
          failurePhase === "after-video" ? 2 : 3
        ].sender.replaceTrack = async function (track) {
          this.track = track;
          if (track === video || track === audio) video.stop();
        };
      await client.startScreen();
      assert.ok(old.every((track) => track.readyState === "live"));
      assert.equal(video.readyState, "ended");
      assert.equal(audio.readyState, "ended");
      assert.equal(pc.transceivers[2].sender.track, old[0]);
      assert.equal(pc.transceivers[3].sender.track, old[1]);
      assert.equal(client.snapshot().screenSharing, true);
    } finally {
      client.stop();
    }
  }
});

await test("stop, moderation and closed peer defeat an in-flight source switch and cannot resurrect either source", async () => {
  for (const action of ["stop", "screen-policy", "camera-policy", "close"]) {
    for (const delayedSender of [2, 3]) {
      install();
      const { client, pc } = await joined();
      const gate = deferred();
      try {
        await client.startScreen();
        const old = client.snapshot().localScreen.getTracks();
        const next = new Stream([new Track("video"), new Track("audio")]);
        navigator.mediaDevices.getDisplayMedia = async () => next;
        pc.transceivers[delayedSender].sender.replaceTrack = async function (
          track,
        ) {
          if (next.getTracks().includes(track)) await gate.promise;
          this.track = track;
        };
        const switching = client.startScreen();
        await new Promise((resolve) => setImmediate(resolve));
        let stopping;
        if (action === "stop") stopping = client.stopScreen();
        else if (action === "close") client.stop();
        else
          client.setPolicy({
            version: 1,
            [action === "screen-policy" ? "screenBlocked" : "cameraBlocked"]:
              true,
          });
        assert.ok(
          [...old, ...next.getTracks()].every(
            (track) => track.readyState === "ended",
          ),
          "hardware stops before sender promise settles",
        );
        gate.resolve();
        await switching;
        await stopping;
        await client.queue;
        assert.equal(client.snapshot().screenSharing, false);
        assert.equal(client.snapshot().controlBusy, false);
        if (action !== "close") {
          assert.equal(pc.transceivers[2].sender.track, null);
          assert.equal(pc.transceivers[3].sender.track, null);
        } else assert.equal(pc.closed, true);
      } finally {
        gate.resolve();
        client.stop();
      }
    }
  }
});

await test("stopping or ending the original screen while choosing a replacement invalidates late consent", async () => {
  for (const action of ["stop", "ended"]) {
    install();
    const { client, pc } = await joined({ capture: false });
    const picker = deferred();
    try {
      await client.startScreen();
      const old = client.snapshot().localScreen.getTracks();
      navigator.mediaDevices.getDisplayMedia = () => picker.promise;
      const switching = client.startScreen();
      if (action === "stop") await client.stopScreen();
      else old[0].unplug();
      const next = new Stream([new Track("video"), new Track("audio")]);
      picker.resolve(next);
      await switching;
      await client.queue;
      assert.ok(
        [...old, ...next.getTracks()].every(
          (track) => track.readyState === "ended",
        ),
      );
      assert.equal(client.snapshot().screenSharing, false);
      assert.equal(pc.transceivers[2].sender.track, null);
      assert.equal(pc.transceivers[3].sender.track, null);
    } finally {
      picker.resolve(new Stream());
      client.stop();
    }
  }
});

await test("microphone revocation during source replacement keeps only the permitted screen video", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  const gate = deferred();
  try {
    await client.startScreen();
    const old = client.snapshot().localScreen.getTracks();
    const video = new Track("video"),
      audio = new Track("audio");
    navigator.mediaDevices.getDisplayMedia = async () =>
      new Stream([video, audio]);
    pc.transceivers[3].sender.replaceTrack = async function (track) {
      if (track === audio) await gate.promise;
      this.track = track;
    };
    const switching = client.startScreen();
    await new Promise((resolve) => setImmediate(resolve));
    client.setPolicy({ version: 1, microphoneBlocked: true });
    client.setPolicy({ version: 2, microphoneBlocked: false });
    assert.equal(audio.readyState, "ended");
    gate.resolve();
    await switching;
    await client.queue;
    assert.ok(old.every((track) => track.readyState === "ended"));
    assert.equal(video.readyState, "live");
    assert.equal(pc.transceivers[2].sender.track, video);
    assert.equal(pc.transceivers[3].sender.track, null);
    assert.equal(client.snapshot().screenSharing, true);
  } finally {
    gate.resolve();
    client.stop();
  }
});

await test("a failed rollback releases every capture instead of retaining an untracked old stream", async () => {
  install();
  const { client, pc } = await joined({ capture: false });
  try {
    await client.startScreen();
    const old = client.snapshot().localScreen.getTracks();
    const next = new Stream([new Track("video"), new Track("audio")]);
    navigator.mediaDevices.getDisplayMedia = async () => next;
    pc.transceivers[2].sender.replaceTrack = async function (track) {
      if (track === old[0]) throw new Error("rollback failed");
      this.track = track;
    };
    pc.transceivers[3].sender.replaceTrack = async function (track) {
      if (track === next.getAudioTracks()[0]) throw new Error("audio rejected");
      this.track = track;
    };
    await client.startScreen();
    assert.ok(
      [...old, ...next.getTracks()].every(
        (track) => track.readyState === "ended",
      ),
    );
    assert.equal(client.snapshot().screenSharing, false);
    assert.equal(pc.transceivers[2].sender.track, null);
    assert.equal(pc.transceivers[3].sender.track, null);
    assert.equal(
      client.snapshot().error.includes("Прежний источник продолжает"),
      false,
    );
  } finally {
    client.stop();
  }
});

await test("stopping during a deferred rollback cannot revive the previous source", async () => {
  for (const delayedRollback of [2, 3]) {
    install();
    const { client, pc } = await joined({ capture: false });
    const gate = deferred();
    try {
      await client.startScreen();
      const old = client.snapshot().localScreen.getTracks();
      const next = new Stream([new Track("video"), new Track("audio")]);
      navigator.mediaDevices.getDisplayMedia = async () => next;
      for (const i of [2, 3]) {
        pc.transceivers[i].sender.replaceTrack = async function (track) {
          if (i === 3 && track === next.getAudioTracks()[0])
            throw new Error("new audio failed");
          if (i === delayedRollback && old.includes(track)) await gate.promise;
          this.track = track;
        };
      }
      const switching = client.startScreen();
      await new Promise((resolve) => setImmediate(resolve));
      const stopping = client.stopScreen();
      assert.ok(
        [...old, ...next.getTracks()].every(
          (track) => track.readyState === "ended",
        ),
      );
      gate.resolve();
      await switching;
      await stopping;
      assert.equal(client.snapshot().screenSharing, false);
      assert.equal(pc.transceivers[2].sender.track, null);
      assert.equal(pc.transceivers[3].sender.track, null);
    } finally {
      gate.resolve();
      client.stop();
    }
  }
});

await test("macOS screen permission guidance names system settings without misdiagnosing a cancelled picker", async () => {
  const desktop = await compile("src/prejoinDevices.ts");
  const browser = await compile("src/prejoinDevices.ts", false);
  const denied = new DOMException("private details", "NotAllowedError");
  const macOS = desktop.screenCaptureErrorMessage(denied, "darwin");
  assert.match(macOS, /выбор отменён или macOS/);
  assert.match(macOS, /Screen Recording/);
  assert.match(macOS, /⌘Q/);
  assert.equal(macOS.includes("private details"), false);
  assert.doesNotMatch(
    desktop.screenCaptureErrorMessage(denied, "win32"),
    /macOS/,
  );
  assert.doesNotMatch(
    desktop.screenCaptureErrorMessage(denied, "linux"),
    /macOS/,
  );
  assert.doesNotMatch(
    browser.screenCaptureErrorMessage(denied, "darwin"),
    /macOS/,
  );
});

await test("device fallback is allowed for a missing preferred device but never for permission denial", async () => {
  install();
  const { client } = await joined({ capture: false });
  try {
    const requests = [];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      requests.push(constraints);
      if (requests.length === 1)
        throw new DOMException("missing", "NotFoundError");
      return new Stream([new Track("audio")]);
    };
    await client.changeSource("microphone", true, "removed");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].audio.deviceId, undefined);
    let denied = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      denied++;
      throw new DOMException("denied", "NotAllowedError");
    };
    await client.changeSource("camera", true, "denied");
    assert.equal(denied, 1);
    assert.match(
      client.snapshot().error,
      /настройках конфиденциальности системы/,
    );
  } finally {
    client.stop();
  }
});

await test("desktop device preferences and one-time capture intent cannot cross server profiles", async () => {
  const preferences = await compile(
    "src/prejoinDevices.ts",
    true,
    'export { setDesktopServer } from "./platform/urls";',
  );
  const values = new Map();
  install();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  preferences.setDesktopServer({
    id: "alpha",
    origin: "https://alpha.invalid",
  });
  const changed = {
    ...preferences.readDevicePreferences("same-user"),
    cameraEnabled: false,
    outputVolume: 37,
  };
  preferences.saveDevicePreferences("same-user", changed);
  preferences.queueMediaEntry("same-conference", "same-user", changed);
  preferences.setDesktopServer({ id: "beta", origin: "https://beta.invalid" });
  assert.equal(
    preferences.readDevicePreferences("same-user").cameraEnabled,
    true,
  );
  assert.equal(
    preferences.consumeMediaEntry("same-conference", "same-user", changed),
    undefined,
  );
  assert.equal(
    preferences.readDevicePreferences("same-user").outputVolume,
    100,
  );
  preferences.setDesktopServer({
    id: "alpha",
    origin: "https://alpha.invalid",
  });
  assert.equal(
    preferences.readDevicePreferences("same-user").cameraEnabled,
    false,
  );
  assert.equal(preferences.readDevicePreferences("same-user").outputVolume, 37);
  assert.equal(
    preferences.readDevicePreferences("another-user").outputVolume,
    100,
  );
  for (const [stored, expected] of [
    [undefined, 100],
    [-5, 0],
    [140, 100],
    ["37", 100],
  ]) {
    preferences.saveDevicePreferences("same-user", {
      ...changed,
      outputVolume: stored,
    });
    assert.equal(
      preferences.readDevicePreferences("same-user").outputVolume,
      expected,
    );
  }
  assert.deepEqual(
    preferences.consumeMediaEntry("same-conference", "same-user", changed),
    { microphoneEnabled: changed.microphoneEnabled, cameraEnabled: false },
  );
  assert.equal(
    preferences.consumeMediaEntry("same-conference", "same-user", changed),
    undefined,
  );
});

function installLifecycleBridge() {
  const listeners = new Set();
  let off = 0;
  const methods = [
    "getRuntimeInfo",
    "getSshInstallerState",
    "sshInstaller",
    "openExternal",
    "onRoute",
    "minimize",
    "toggleMaximize",
    "close",
    "listServers",
    "probeServer",
    "addServer",
    "selectServer",
    "removeServer",
    "http",
    "abortRequest",
    "openStream",
    "closeStream",
    "openSocket",
    "sendSocket",
    "closeSocket",
    "onTransportEvent",
    "onDisplayCaptureEvent",
    "selectDisplaySource",
    "cancelDisplaySource",
    "quit",
    "getNativePreferences",
    "setNativePreferences",
    "setNotificationContext",
    "getUpdateState",
    "checkUpdates",
    "downloadUpdate",
    "cancelUpdate",
    "installUpdate",
    "saveAsset",
    "openRecordingMedia",
    "closeRecordingMedia",
    "cancelAsset",
  ];
  window.meetspaceDesktop = Object.fromEntries(
    methods.map((name) => [name, () => {}]),
  );
  window.meetspaceDesktop.bridgeVersion = 6;
  window.meetspaceDesktop.getRuntimeInfo = async () => ({
    platform: "win32",
    arch: "x64",
    appVersion: "0.1.1-beta",
    isPackaged: true,
    capabilities: { serverConnection: true, windowControls: true },
    host: {
      session: "not-applicable",
      secureStorage: {
        available: true,
        backend: "dpapi",
        reason: "available",
      },
      supports: {
        startup: true,
        absoluteWindowPosition: true,
        systemAudio: true,
      },
    },
  });
  window.meetspaceDesktop.onTransportEvent = (handler) => {
    listeners.add(handler);
    return () => {
      off++;
      listeners.delete(handler);
    };
  };
  return {
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    get off() {
      return off;
    },
  };
}

await test("web pagehide and desktop suspend release subscriptions clean up and never auto-capture on resume", async () => {
  for (const desktop of [false, true]) {
    install();
    const bridge = installLifecycleBridge();
    let releases = 0;
    const { subscribeCaptureRelease } = await compile(
      "src/platform/captureLifecycle.ts",
      desktop,
    );
    const unsubscribe = subscribeCaptureRelease(() => releases++);
    window.dispatchEvent(new Event("pagehide"));
    assert.equal(releases, 1);
    if (desktop) {
      bridge.emit({ kind: "lifecycle", type: "suspend" });
      bridge.emit({ kind: "lifecycle", type: "resume" });
      assert.equal(releases, 2);
      bridge.emit({ kind: "lifecycle", type: "quit" });
      assert.equal(releases, 3);
    }
    unsubscribe();
    window.dispatchEvent(new Event("pagehide"));
    assert.equal(releases, desktop ? 3 : 1);
    assert.equal(bridge.off, desktop ? 1 : 0);
  }
});

await test("private-call reconnect preserves mute, but lifecycle release clears old capture intent until an explicit enable", async () => {
  for (const desktop of [false, true]) {
    const requests = [];
    install(async (constraints) => {
      requests.push(constraints);
      return new Stream([
        ...(constraints.audio ? [new Track("audio")] : []),
        ...(constraints.video ? [new Track("video")] : []),
      ]);
    });
    const bridge = installLifecycleBridge();
    const { subscribeCaptureRelease, subscribeCaptureIntentRelease } =
      await compile("src/platform/captureLifecycle.ts", desktop);
    const desired = {
      current: { microphoneEnabled: true, cameraEnabled: false },
    };
    const preferences = { microphoneEnabled: true, cameraEnabled: true };
    let active;
    const releaseHardware = subscribeCaptureRelease(() => active?.stop());
    const releaseIntent = subscribeCaptureIntentRelease(desired);
    const reconnect = async () => {
      active?.stop();
      ({ client: active } = await joined({
        options: { ...preferences, ...desired.current },
      }));
    };
    try {
      await reconnect();
      await reconnect();
      assert.equal(
        requests.length,
        2,
        "a normal network reconnect retains the active microphone",
      );
      assert.ok(
        requests.every(
          (constraints) => constraints.audio && constraints.video === false,
        ),
        "network reconnect never unmutes the camera",
      );
      const captured = active.snapshot().localStream.getTracks();
      if (desktop) bridge.emit({ kind: "lifecycle", type: "suspend" });
      else window.dispatchEvent(new Event("pagehide"));
      assert.ok(captured.every((track) => track.readyState === "ended"));
      assert.deepEqual(desired.current, {
        microphoneEnabled: false,
        cameraEnabled: false,
      });
      if (desktop) bridge.emit({ kind: "lifecycle", type: "resume" });
      await reconnect();
      assert.equal(
        requests.length,
        2,
        "resume/socket reconnect cannot re-use capture intent from before release",
      );
      assert.equal(active.snapshot().microphoneEnabled, false);
      assert.equal(active.snapshot().cameraEnabled, false);
      await active.changeSource("microphone", true);
      assert.equal(
        requests.length,
        3,
        "an explicit enable after resume is still allowed",
      );
      assert.equal(active.snapshot().microphoneEnabled, true);
      releaseIntent();
      releaseHardware();
      desired.current = { microphoneEnabled: true, cameraEnabled: true };
      if (desktop) bridge.emit({ kind: "lifecycle", type: "quit" });
      window.dispatchEvent(new Event("pagehide"));
      assert.deepEqual(
        desired.current,
        { microphoneEnabled: true, cameraEnabled: true },
        "unmounted subscriptions cannot change later call intent",
      );
      assert.equal(bridge.off, desktop ? 2 : 0);
    } finally {
      releaseIntent();
      releaseHardware();
      active?.stop();
    }
  }
});

await test("preview and call capture share bounded camera and echo-controlled microphone constraints", () => {
  const camera = inputTrackConstraints("video", "camera-1", true);
  assert.deepEqual(camera.deviceId, { exact: "camera-1" });
  assert.deepEqual(camera.width, { ideal: 1280, max: 1280 });
  assert.deepEqual(camera.height, { ideal: 720, max: 720 });
  assert.deepEqual(camera.frameRate, { ideal: 30, max: 30 });
  const serverProfile = inputTrackConstraints("video", "", true, {
    maxWidth: 640,
    maxHeight: 360,
    maxFrameRate: 15,
  });
  assert.deepEqual(serverProfile.width, { ideal: 640, max: 640 });
  assert.deepEqual(serverProfile.frameRate, { ideal: 15, max: 15 });
  assert.equal(serverProfile.deviceId, undefined);
  assert.deepEqual(inputTrackConstraints("audio", "", false), {
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
});

await test("capture fallback accepts browser error names and never retries denied, busy or stale requests", async () => {
  const preferred = { audio: { deviceId: { exact: "missing" } }, video: false };
  const fallback = { audio: true, video: false };
  for (const name of [
    "NotFoundError",
    "OverconstrainedError",
    "NotAllowedError",
    "NotReadableError",
    "SecurityError",
  ]) {
    const requested = [];
    const stream = new Stream([new Track("audio")]);
    install(async (constraints) => {
      requested.push(constraints);
      if (requested.length === 1) throw { name };
      return stream;
    });
    if (["NotFoundError", "OverconstrainedError"].includes(name)) {
      const result = await captureWithDeviceFallback(
        preferred,
        fallback,
        () => true,
      );
      assert.equal(result.stream, stream);
      assert.equal(result.usedFallback, true);
      assert.deepEqual(requested, [preferred, fallback]);
    } else {
      await assert.rejects(
        captureWithDeviceFallback(preferred, fallback, () => true),
        { name },
      );
      assert.equal(requested.length, 1);
    }
  }
  let captures = 0;
  install(async () => {
    captures++;
    throw { name: "NotFoundError" };
  });
  assert.equal(
    await captureWithDeviceFallback(preferred, fallback, () => false),
    undefined,
  );
  assert.equal(
    captures,
    1,
    "a closed preview never starts another hardware request",
  );
});

await test("capture rejects an input lost before listeners attach and releases every returned track", async () => {
  const preferred = { audio: true, video: { deviceId: { exact: "camera" } } };
  const fallback = { audio: true, video: true };
  for (const missingKind of ["audio", "video"]) {
    for (const returnedEndedTrack of [true, false]) {
      const audio = new Track("audio");
      const video = new Track("video");
      const missing = missingKind === "audio" ? audio : video;
      missing.unplug();
      const tracks = [audio, video].filter(
        (track) => returnedEndedTrack || track !== missing,
      );
      let captures = 0;
      install(async () => {
        captures++;
        return new Stream(tracks);
      });
      await assert.rejects(
        captureWithDeviceFallback(preferred, fallback, () => true),
        { name: "NotReadableError" },
      );
      assert.equal(
        captures,
        1,
        "a lost device must not silently start another",
      );
      assert.ok(tracks.every((track) => track.stops === 1));
      assert.ok(tracks.every((track) => track.readyState === "ended"));
    }
  }
  const camera = new Track("video");
  install(async () => new Stream([camera]));
  assert.equal(
    (
      await captureWithDeviceFallback({ video: true, audio: false })
    )?.stream.getVideoTracks()[0],
    camera,
    "a deliberately disabled microphone is not treated as missing",
  );
  camera.stop();
});

await test("default fallback also rejects a device that ends during its permission request", async () => {
  const camera = new Track("video");
  camera.unplug();
  let captures = 0;
  install(async () => {
    captures++;
    if (captures === 1)
      throw new DOMException("missing saved camera", "NotFoundError");
    return new Stream([camera]);
  });
  await assert.rejects(
    captureWithDeviceFallback(
      { video: { deviceId: { exact: "removed-camera" } }, audio: false },
      { video: true, audio: false },
      () => true,
    ),
    { name: "NotReadableError" },
  );
  assert.equal(captures, 2);
  assert.equal(camera.stops, 1);
});

await test("missing local devices do not block receiving a conference", async () => {
  let captures = 0;
  install(async () => {
    captures++;
    throw new DOMException("missing", "NotFoundError");
  });
  const { client, pc, commands } = await joined({
    platform: "win32",
    options: { microphoneEnabled: true, cameraEnabled: true },
  });
  try {
    const state = client.snapshot();
    assert.equal(captures, 1);
    assert.equal(state.active, true);
    assert.equal(state.microphoneEnabled, false);
    assert.equal(state.cameraEnabled, false);
    assert.equal(state.localStream, null);
    assert.match(state.error, /не найдены/);
    assert.ok(commands.some((command) => command.type === "media.offer"));
    assert.ok(pc.getTransceivers().every(({ sender }) => !sender.track));
  } finally {
    client.stop();
  }
});

await test("lost initial capture joins with all local devices off", async () => {
  const microphone = new Track("audio");
  const camera = new Track("video");
  camera.unplug();
  const sent = [];
  const peers = Peer.all.length;
  install(async () => new Stream([microphone, camera]));
  const client = new ConferenceMediaClient(
    (type) => sent.push(type),
    () => {},
  );
  try {
    await client.start();
    assert.equal(client.snapshot().active, true);
    assert.equal(client.snapshot().cameraEnabled, false);
    assert.equal(client.snapshot().microphoneEnabled, false);
    assert.equal(client.snapshot().localStream, null);
    assert.match(client.snapshot().error, /устройство отключено/);
    assert.equal(microphone.stops, 1);
    assert.equal(camera.stops, 1);
    assert.equal(sent.filter((type) => type === "media.join").length, 1);
    assert.equal(Peer.all.length, peers);
  } finally {
    client.stop();
  }
});

await test("denied macOS capture explains only requested privacy controls without retrying devices", async () => {
  for (const [microphoneEnabled, cameraEnabled, expected, excluded] of [
    [true, false, /«Микрофон»/, /«Камера»/],
    [false, true, /«Камера»/, /«Микрофон»/],
    [true, true, /«Камера» и «Микрофон»/, /never-present/],
  ]) {
    let requests = 0;
    const sent = [];
    install(async () => {
      requests++;
      throw new DOMException("fixture-private-device-label", "NotAllowedError");
    });
    const client = new ConferenceMediaClient(
      (type) => sent.push(type),
      () => {},
      "darwin",
    );
    try {
      await client.start(true, {
        microphoneEnabled,
        cameraEnabled,
        audioInputId: "saved",
      });
      const message = client.snapshot().error;
      assert.match(message, /macOS/);
      assert.match(message, /Конфиденциальность и безопасность/);
      assert.match(message, expected);
      assert.doesNotMatch(message, excluded);
      assert.match(message, /⌘Q/);
      assert.doesNotMatch(message, /fixture-private-device-label/);
      assert.equal(requests, 1);
      assert.equal(sent.filter((type) => type === "media.join").length, 1);
    } finally {
      client.stop();
    }
  }
});

await test("macOS source changes retain the current input on denial and show the relevant privacy setting", async () => {
  install();
  const { client, pc } = await joined({ platform: "darwin" });
  const microphone = pc.transceivers[0].sender.track;
  let requests = 0;
  navigator.mediaDevices.getUserMedia = async () => {
    requests++;
    throw new DOMException("fixture denied", "NotAllowedError");
  };
  try {
    await client.changeSource("microphone", true, "headset");
    assert.equal(requests, 1);
    assert.equal(pc.transceivers[0].sender.track, microphone);
    assert.equal(microphone.readyState, "live");
    assert.equal(client.snapshot().microphoneEnabled, true);
    assert.match(client.snapshot().error, /«Микрофон»/);
    assert.doesNotMatch(client.snapshot().error, /«Камера»/);
  } finally {
    client.stop();
  }
});

await test("permission guidance preserves desktop and browser boundaries", async () => {
  const desktop = await compile("src/prejoinDevices.ts");
  const browser = await compile("src/prejoinDevices.ts", false);
  const denied = new DOMException("fixture-private-detail", "NotAllowedError");
  for (const platform of ["win32", "linux", undefined]) {
    const message = desktop.captureErrorMessage(denied, "video", platform);
    assert.match(message, /MeetSpace.*конфиденциальности системы/);
    assert.doesNotMatch(message, /macOS|⌘Q|браузера|fixture-private-detail/);
  }
  const message = browser.captureErrorMessage(denied, "video", "darwin");
  assert.match(message, /для этого сайта.*браузера/);
  assert.doesNotMatch(message, /MeetSpace|⌘Q|fixture-private-detail/);
});

await test("unplug before media.joined updates intent and never publishes the ended camera", async () => {
  const microphone = new Track("audio");
  const camera = new Track("video");
  let captures = 0;
  install(async () => {
    captures++;
    return new Stream([microphone, camera]);
  });
  const commands = [];
  const client = new ConferenceMediaClient(
    (type, data) => {
      const id = randomUUID();
      commands.push({ type, data, id });
      return id;
    },
    () => {},
  );
  try {
    await client.start();
    assert.equal(client.snapshot().cameraEnabled, true);
    camera.unplug();
    assert.equal(client.snapshot().cameraEnabled, false);
    assert.equal(client.snapshot().microphoneEnabled, true);
    assert.match(client.snapshot().error, /Камера отключена/);
    client.handle({
      type: "media.joined",
      replyTo: commands[0].id,
      data: {
        mediaPeerId: randomUUID(),
        workerId: "fixture",
        maxPeers: 2,
        tracks: [],
        iceServers: [],
      },
    });
    await client.queue;
    const pc = Peer.all.at(-1);
    assert.equal(pc.transceivers[1].sender.track, null);
    assert.notEqual(pc.transceivers[0].sender.track, microphone);
    assert.equal(pc.transceivers[0].sender.track.kind, "audio");
    assert.equal(pc.transceivers[0].sender.track.readyState, "live");
    assert.equal(captures, 1, "unplugging never enables a replacement device");
  } finally {
    client.stop();
  }
});

await test("active microphone unplug is immediate and selecting devices while muted does not recapture", async () => {
  install();
  const { client, pc } = await joined();
  const microphone = client.snapshot().localStream.getAudioTracks()[0];
  const camera = client.snapshot().localStream.getVideoTracks()[0];
  let captures = 0;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    captures++;
    assert.deepEqual(constraints.audio.deviceId, { exact: "new-headset" });
    return new Stream([new Track("audio")]);
  };
  try {
    microphone.unplug();
    assert.equal(client.snapshot().microphoneEnabled, false);
    assert.match(client.snapshot().error, /Микрофон отключён/);
    await client.queue;
    assert.equal(pc.transceivers[0].sender.track, null);
    assert.equal(camera.readyState, "live");
    client.configure({ audioInputId: "new-headset" });
    assert.equal(captures, 0);
    await client.changeSource("microphone", true);
    assert.equal(captures, 1);
    assert.equal(client.snapshot().microphoneEnabled, true);
  } finally {
    client.stop();
  }
});

await test("successful switch releases the previous input; busy replacement keeps the current device", async () => {
  install();
  const { client, pc } = await joined();
  const original = client.snapshot().localStream.getAudioTracks()[0];
  const replacement = new Track("audio");
  navigator.mediaDevices.getUserMedia = async () => new Stream([replacement]);
  try {
    await client.changeSource("microphone", true, "headset");
    assert.equal(original.readyState, "ended");
    assert.equal(replacement.readyState, "live");
    const processed = pc.transceivers[0].sender.track;
    assert.notEqual(processed, replacement);
    assert.equal(processed.kind, "audio");
    assert.equal(processed.readyState, "live");
    let requests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      requests++;
      throw { name: "NotReadableError" };
    };
    await client.changeSource("microphone", true, "busy-headset");
    assert.equal(requests, 1);
    assert.equal(pc.transceivers[0].sender.track, processed);
    assert.equal(replacement.readyState, "live");
    assert.match(client.snapshot().error, /занято другим приложением/);
  } finally {
    client.stop();
  }
});

await test("input ending during sender replacement is detached before deferred sender cleanup completes", async () => {
  for (const [source, kind, index, flag, message] of [
    ["microphone", "audio", 0, "microphoneEnabled", /Микрофон отключён/],
    ["camera", "video", 1, "cameraEnabled", /Камера отключена/],
  ]) {
    install();
    const { client, pc } = await joined();
    const original = client
      .snapshot()
      .localStream.getTracks()
      .find((track) => track.kind === kind);
    const replacement = new Track(kind);
    const first = deferred();
    const entered = deferred();
    const cleanup = deferred();
    const cleaning = deferred();
    const calls = [];
    const sender = pc.transceivers[index].sender;
    sender.replaceTrack = async (track) => {
      calls.push(track);
      if (track && track.kind === kind) {
        entered.resolve();
        await first.promise;
      } else if (track === null) {
        cleaning.resolve();
        await cleanup.promise;
      }
      sender.track = track;
    };
    let captures = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      captures++;
      return new Stream([replacement]);
    };
    try {
      const replacing = client.changeSource(source, true, "temporary-headset");
      await entered.promise;
      replacement.unplug();
      first.resolve();
      await cleaning.promise;
      assert.equal(
        original.readyState,
        "ended",
        "the old hardware is already released while detach awaits",
      );
      assert.equal(replacement.readyState, "ended");
      assert.equal(client.snapshot()[flag], false);
      assert.match(client.snapshot().error, message);
      assert.equal(pc.transceivers[index].direction, "recvonly");
      assert.equal(
        client.snapshot().localStream.getTracks().includes(replacement),
        false,
      );
      assert.equal(
        client.snapshot().localStream.getTracks().includes(original),
        false,
      );
      cleanup.resolve();
      await replacing;
      assert.equal(sender.track, null);
      assert.equal(
        captures,
        1,
        "a lost replacement never starts another device",
      );
      assert.equal(calls.length, 2);
      assert.equal(calls[1], null);
      assert.equal(calls[0].kind, kind);
      assert.equal(calls[0].readyState, "ended");
      if (source === "camera") assert.equal(calls[0], replacement);
      else assert.notEqual(calls[0], replacement);
    } finally {
      first.resolve();
      cleanup.resolve();
      client.stop();
    }
  }
});

await test("a stale failed output switch cannot reset a newer headset to the system default", async () => {
  const pending = deferred();
  const entered = deferred();
  const requests = [];
  const output = {
    async setSinkId(id) {
      requests.push(id);
      if (id === "removed-headset") {
        entered.resolve();
        await pending.promise;
      }
    },
  };
  let firstActive = true;
  const first = routeAudioOutput(output, "removed-headset", () => firstActive);
  await entered.promise;
  firstActive = false;
  const skipped = routeAudioOutput(output, "intermediate", () => true);
  const latest = routeAudioOutput(output, "current-headset", () => true);
  pending.reject(new DOMException("unplugged", "NotFoundError"));
  assert.equal(await first, "superseded");
  assert.equal(await skipped, "superseded");
  assert.equal(await latest, "selected");
  assert.deepEqual(requests, ["removed-headset", "current-headset"]);
});

await test("output routing explicitly resets the default, reports fallback failure and stops after disposal", async () => {
  const requests = [];
  const output = {
    async setSinkId(id) {
      requests.push(id);
      if (id === "removed") throw new Error("missing");
    },
  };
  assert.equal(
    await routeAudioOutput(output, "headset", () => true),
    "selected",
  );
  assert.equal(await routeAudioOutput(output, "", () => true), "selected");
  assert.equal(
    await routeAudioOutput(output, "removed", () => true),
    "fallback",
  );
  assert.deepEqual(requests, ["headset", "", "removed", ""]);
  assert.equal(
    await routeAudioOutput(output, "unused", () => false),
    "superseded",
  );
  assert.equal(requests.includes("unused"), false);
  assert.equal(
    await routeAudioOutput(
      {
        async setSinkId() {
          throw new Error("no output");
        },
      },
      "removed",
      () => true,
    ),
    "unavailable",
  );
  assert.equal(
    await routeAudioOutput({}, "headset", () => true),
    "unavailable",
  );
});

await test("output disappearance uses inventory even when same-ID setSinkId resolves without checking hardware", async () => {
  let devices = [
    { kind: "audiooutput", deviceId: "default" },
    { kind: "audiooutput", deviceId: "system-speakers" },
    { kind: "audiooutput", deviceId: "headset" },
  ];
  const calls = [];
  const output = {
    sinkId: "",
    async setSinkId(id) {
      calls.push(id);
      // This early success is required by the Audio Output Devices API, even
      // after this device disappears. It cannot establish hardware availability.
      if (id === this.sinkId) return;
      if (id && !devices.some((device) => device.deviceId === id))
        throw new DOMException("missing output", "NotFoundError");
      this.sinkId = id;
    },
  };
  const preference = "headset";
  assert.equal(
    await routeAudioOutput(
      output,
      preference,
      () => true,
      async () => devices,
    ),
    "selected",
  );
  devices = devices.filter((device) => device.deviceId !== "headset");
  await output.setSinkId(preference);
  assert.equal(
    output.sinkId,
    "headset",
    "a same-ID resolve leaves the unavailable sink selected",
  );
  assert.equal(
    await routeAudioOutput(
      output,
      preference,
      () => true,
      async () => devices,
    ),
    "fallback",
  );
  assert.equal(output.sinkId, "");
  assert.equal(
    preference,
    "headset",
    "the stored choice remains available for a later explicit re-selection",
  );
  assert.deepEqual(calls, ["headset", "headset", ""]);
});

await test("stale inventory cannot reset a newer output selection to the default", async () => {
  const inventory = deferred();
  const entered = deferred();
  const calls = [];
  const output = {
    async setSinkId(id) {
      calls.push(id);
    },
  };
  const old = routeAudioOutput(
    output,
    "old-headset",
    () => true,
    async () => {
      entered.resolve();
      return inventory.promise;
    },
  );
  await entered.promise;
  const latest = routeAudioOutput(output, "current-headset", () => true);
  inventory.resolve([{ kind: "audiooutput", deviceId: "system-speakers" }]);
  assert.equal(await old, "superseded");
  assert.equal(await latest, "selected");
  assert.deepEqual(calls, ["current-headset"]);
});

await test("empty, redacted or denied output inventory never proves a preferred headset was unplugged", async () => {
  const inventories = [
    [],
    [{ kind: "audiooutput", deviceId: "" }],
    [
      { kind: "audiooutput", deviceId: "default" },
      { kind: "audiooutput", deviceId: "communications" },
    ],
    [{ kind: "audioinput", deviceId: "known-microphone" }],
  ];
  for (const devices of inventories) {
    const calls = [];
    const output = {
      async setSinkId(id) {
        calls.push(id);
      },
    };
    assert.equal(
      await routeAudioOutput(
        output,
        "headset",
        () => true,
        async () => devices,
      ),
      "selected",
    );
    assert.deepEqual(calls, ["headset"]);
  }
  const calls = [];
  const output = {
    async setSinkId(id) {
      calls.push(id);
    },
  };
  assert.equal(
    await routeAudioOutput(
      output,
      "headset",
      () => true,
      async () => {
        throw new DOMException("denied", "NotAllowedError");
      },
    ),
    "selected",
  );
  assert.deepEqual(calls, ["headset"]);
});

function playbackElement() {
  return {
    muted: false,
    srcObject: null,
    sinkId: "",
    plays: [],
    pauses: 0,
    async setSinkId(id) {
      this.sinkId = id;
    },
    async play() {
      this.plays.push({
        muted: this.muted,
        sinkId: this.sinkId,
        stream: this.srcObject,
      });
    },
    pause() {
      this.pauses++;
    },
  };
}

await test("remote media remains silent until both inventory and the selected sink have resolved", async () => {
  const inventory = deferred();
  const checking = deferred();
  const sink = deferred();
  const routing = deferred();
  const element = playbackElement();
  element.setSinkId = async (id) => {
    routing.resolve();
    await sink.promise;
    element.sinkId = id;
  };
  const stream = new Stream([new Track("audio")]);
  const outputs = [];
  const playback = createRemotePlayback(element, stream, "headset", {
    readDevices: async () => {
      checking.resolve();
      return inventory.promise;
    },
    onOutput: (result) => outputs.push(result),
    onBlocked() {},
  });
  try {
    assert.equal(
      element.muted,
      true,
      "muting precedes attaching incoming media",
    );
    assert.equal(element.srcObject, stream);
    const started = playback.refreshOutput();
    await checking.promise;
    assert.deepEqual(element.plays, []);
    assert.equal(element.muted, true);
    inventory.resolve([{ kind: "audiooutput", deviceId: "headset" }]);
    await routing.promise;
    assert.deepEqual(element.plays, []);
    assert.equal(element.muted, true);
    sink.resolve();
    await started;
    assert.deepEqual(outputs, ["selected"]);
    assert.deepEqual(element.plays, [
      { muted: false, sinkId: "headset", stream },
    ]);
  } finally {
    inventory.resolve([]);
    sink.resolve();
    playback.dispose();
  }
});

await test("unavailable remote output stays muted and an autoplay retry cannot bypass it", async () => {
  const element = playbackElement();
  element.setSinkId = async () => {
    throw new Error("no output");
  };
  const outputs = [];
  const playback = createRemotePlayback(
    element,
    new Stream([new Track("audio")]),
    "headset",
    {
      onOutput: (result) => outputs.push(result),
      onBlocked() {},
    },
  );
  try {
    await playback.refreshOutput();
    await playback.retry();
    assert.deepEqual(outputs, ["unavailable"]);
    assert.equal(element.muted, true);
    assert.deepEqual(element.plays, []);
  } finally {
    playback.dispose();
  }
});

await test("an unavailable sink plays a live remote video muted and a verified sink restores sound", async () => {
  const element = { ...playbackElement(), tagName: "VIDEO" };
  const stream = new Stream([new Track("audio"), new Track("video")]);
  const outputs = [];
  const blocked = [];
  let failRoute = true;
  let blockPlay = true;
  element.setSinkId = async (id) => {
    if (failRoute) throw new Error("no output");
    element.sinkId = id;
  };
  const play = element.play.bind(element);
  element.play = async () => {
    assert.equal(element.muted, failRoute);
    if (blockPlay) {
      blockPlay = false;
      throw new DOMException("interaction required", "NotAllowedError");
    }
    await play();
  };
  const playback = createRemotePlayback(element, stream, "headset", {
    onOutput: (result) => outputs.push(result),
    onBlocked: (value) => blocked.push(value),
  });
  try {
    await playback.refreshOutput();
    assert.deepEqual(outputs, ["unavailable"]);
    assert.equal(element.muted, true);
    assert.deepEqual(blocked, [true]);
    await playback.retry();
    assert.deepEqual(element.plays, [{ muted: true, sinkId: "", stream }]);
    assert.deepEqual(blocked, [true, false]);
    failRoute = false;
    await playback.refreshOutput();
    assert.equal(element.muted, false);
    assert.deepEqual(outputs, ["unavailable", "selected"]);
    assert.deepEqual(element.plays.at(-1), {
      muted: false,
      sinkId: "headset",
      stream,
    });
  } finally {
    playback.dispose();
  }
});

await test("failed output never starts audio-only playback or a video element with no live video", async () => {
  for (const tagName of ["AUDIO", "VIDEO"]) {
    const element = { ...playbackElement(), tagName };
    const video = new Track("video");
    if (tagName === "VIDEO") video.stop();
    element.setSinkId = async () => {
      throw new Error("output unavailable");
    };
    const playback = createRemotePlayback(
      element,
      new Stream([new Track("audio"), video]),
      "",
      { onOutput() {}, onBlocked() {} },
    );
    try {
      await playback.refreshOutput();
      await playback.retry();
      assert.deepEqual(element.plays, []);
      assert.equal(element.muted, true);
    } finally {
      playback.dispose();
    }
  }
});

await test("remote playback may use an explicit successful fallback and retains autoplay-blocked retry", async () => {
  const element = playbackElement();
  let routes = 0;
  element.setSinkId = async (id) => {
    routes++;
    if (id) throw new Error("headset missing");
    element.sinkId = id;
  };
  let attempts = 0;
  element.play = async () => {
    attempts++;
    if (attempts === 1)
      throw new DOMException("interaction required", "NotAllowedError");
  };
  const outputs = [];
  const blocked = [];
  const playback = createRemotePlayback(
    element,
    new Stream([new Track("audio")]),
    "headset",
    {
      onOutput: (result) => outputs.push(result),
      onBlocked: (value) => blocked.push(value),
    },
  );
  try {
    await playback.refreshOutput();
    assert.deepEqual(outputs, ["fallback"]);
    assert.deepEqual(blocked, [true]);
    assert.equal(element.sinkId, "");
    await playback.retry();
    assert.equal(attempts, 2);
    assert.equal(
      routes,
      2,
      "a retry plays the already verified output in the click's activation",
    );
    assert.deepEqual(blocked, [true, false]);
  } finally {
    playback.dispose();
  }
});

await test("a stale remote route and late cleanup cannot play or detach a newer stream", async () => {
  const pending = deferred();
  const entered = deferred();
  const element = { ...playbackElement(), tagName: "VIDEO" };
  element.setSinkId = async (id) => {
    if (id === "old") {
      entered.resolve();
      await pending.promise;
      throw new Error("old sink unavailable");
    }
    element.sinkId = id;
  };
  const oldEvents = [];
  const old = createRemotePlayback(
    element,
    new Stream([new Track("audio"), new Track("video")]),
    "old",
    {
      onOutput: (result) => oldEvents.push(result),
      onBlocked: (value) => oldEvents.push(value),
    },
  );
  const oldRouting = old.refreshOutput();
  await entered.promise;
  const stream = new Stream([new Track("audio")]);
  const latest = createRemotePlayback(element, stream, "new", {
    onOutput() {},
    onBlocked() {},
  });
  try {
    old.dispose();
    assert.equal(element.srcObject, stream);
    assert.equal(element.muted, true);
    const latestRouting = latest.refreshOutput();
    pending.resolve();
    await Promise.all([oldRouting, latestRouting]);
    assert.deepEqual(oldEvents, []);
    assert.deepEqual(element.plays, [{ muted: false, sinkId: "new", stream }]);
  } finally {
    pending.resolve();
    old.dispose();
    latest.dispose();
  }
});

await test("devicechange re-routing mutes immediately and only its newest route may resume remote audio", async () => {
  const element = playbackElement();
  const stream = new Stream([new Track("audio")]);
  const playback = createRemotePlayback(element, stream, "headset", {
    onOutput() {},
    onBlocked() {},
  });
  try {
    await playback.refreshOutput();
    assert.equal(element.plays.length, 1);
    const pending = deferred();
    const entered = deferred();
    element.setSinkId = async (id) => {
      entered.resolve();
      await pending.promise;
      element.sinkId = id;
    };
    const changing = playback.refreshOutput();
    assert.equal(element.muted, true);
    await entered.promise;
    const latest = playback.refreshOutput();
    pending.resolve();
    await Promise.all([changing, latest]);
    assert.equal(
      element.plays.length,
      2,
      "the superseded devicechange never starts another playback",
    );
    assert.equal(element.muted, false);
    const closing = deferred();
    const closingStarted = deferred();
    element.setSinkId = async () => {
      closingStarted.resolve();
      await closing.promise;
    };
    const last = playback.refreshOutput();
    await closingStarted.promise;
    playback.dispose();
    closing.resolve();
    await last;
    await playback.retry();
    assert.equal(element.plays.length, 2);
    assert.equal(element.muted, true);
    assert.equal(element.srcObject, null);
  } finally {
    playback.dispose();
  }
});

await test("a late play completion cannot unmute or clear state after output failure", async () => {
  const pendingPlay = deferred();
  const entered = deferred();
  const element = playbackElement();
  element.play = async () => {
    entered.resolve();
    await pendingPlay.promise;
  };
  const blocked = [];
  const outputs = [];
  const playback = createRemotePlayback(
    element,
    new Stream([new Track("audio")]),
    "headset",
    {
      onOutput: (result) => outputs.push(result),
      onBlocked: (value) => blocked.push(value),
    },
  );
  try {
    const starting = playback.refreshOutput();
    await entered.promise;
    element.setSinkId = async () => {
      throw new Error("output disconnected");
    };
    await playback.refreshOutput();
    pendingPlay.resolve();
    await starting;
    assert.deepEqual(outputs, ["selected", "unavailable"]);
    assert.deepEqual(
      blocked,
      [],
      "the old play resolution cannot clear a newer output failure",
    );
    assert.equal(element.muted, true);
  } finally {
    pendingPlay.resolve();
    playback.dispose();
  }
});

await test("speaker test never reports a selected headset as tested when only the default sink works", async () => {
  const players = [];
  class AudioFixture {
    constructor() {
      this.plays = 0;
      this.routes = [];
      players.push(this);
    }
    async setSinkId(id) {
      this.routes.push(id);
      if (id) throw new Error("headset missing");
    }
    async play() {
      this.plays++;
    }
    pause() {}
    removeAttribute() {}
    load() {}
  }
  globalThis.Audio = AudioFixture;
  const { playDeviceTone } = await compile("src/deviceSound.ts");
  let finished;
  const done = new Promise((resolve) => {
    finished = resolve;
  });
  playDeviceTone("headset", (error) => finished(error));
  assert.ok(await done);
  assert.equal(players[0].plays, 0);
  assert.deepEqual(players[0].routes, ["headset", ""]);
});

await test("speaker test plays the selected output at the chosen volume", async () => {
  let player;
  let playbackStarted;
  const started = new Promise((resolve) => {
    playbackStarted = resolve;
  });
  class AudioFixture {
    constructor() {
      this.routes = [];
      this.plays = 0;
      player = this;
    }
    async setSinkId(id) {
      this.routes.push(id);
    }
    async play() {
      this.plays++;
      playbackStarted();
    }
    pause() {}
    removeAttribute() {}
    load() {}
  }
  globalThis.Audio = AudioFixture;
  const { playDeviceTone } = await compile("src/deviceSound.ts");
  let finished = 0;
  const stop = playDeviceTone(
    "headset",
    (error) => {
      assert.equal(error, undefined);
      finished++;
    },
    0.37,
  );
  try {
    await started;
    assert.deepEqual(player.routes, ["headset"]);
    assert.equal(player.volume, 0.37);
    assert.equal(player.plays, 1);
  } finally {
    stop();
  }
  assert.equal(finished, 1);
});

await test("reused notification player applies system output after clearing a saved headset", async () => {
  install();
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const players = [];
  class AudioFixture {
    constructor() {
      this.routes = [];
      this.plays = 0;
      players.push(this);
    }
    async setSinkId(id) {
      this.routes.push(id);
    }
    async play() {
      this.plays++;
    }
    pause() {}
    removeAttribute() {}
    load() {}
  }
  globalThis.Audio = AudioFixture;
  const preferences = await compile("src/prejoinDevices.ts", false);
  const { createNotificationSound } = await compile(
    "src/notificationSound.ts",
    false,
  );
  let now = 10000;
  const originalNow = Date.now;
  Date.now = () => now;
  const sound = createNotificationSound("fixture-user");
  try {
    preferences.saveDevicePreferences("fixture-user", {
      ...preferences.readDevicePreferences("fixture-user"),
      notificationOutputId: "headset",
    });
    sound.notify("first");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(players[0].plays, 1);
    assert.equal(players[0].volume, 0.35);
    now += 2000;
    preferences.saveDevicePreferences("fixture-user", {
      ...preferences.readDevicePreferences("fixture-user"),
      notificationOutputId: "",
      signalVolume: 0,
    });
    sound.notify("second");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(players.length, 1);
    assert.equal(players[0].plays, 2);
    assert.equal(players[0].volume, 0);
    preferences.saveDevicePreferences("fixture-user", {
      ...preferences.readDevicePreferences("fixture-user"),
      signalVolume: 25,
    });
    now += 2000;
    sound.notify("quarter");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(players[0].volume, 0.0875);
    assert.equal(players[0].plays, 3);
    assert.deepEqual(players[0].routes, ["headset", "", ""]);
  } finally {
    sound.dispose();
    Date.now = originalNow;
  }
});

await test("notification output preference changes invalidate delayed playback on the old headset", async () => {
  install();
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const pending = deferred();
  const entered = deferred();
  const players = [];
  class AudioFixture {
    constructor() {
      this.routes = [];
      this.plays = [];
      players.push(this);
    }
    async setSinkId(id) {
      this.routes.push(id);
      if (id === "old-headset") {
        entered.resolve();
        await pending.promise;
      }
      this.currentSink = id;
    }
    async play() {
      this.plays.push(this.currentSink);
    }
    pause() {}
    removeAttribute() {}
    load() {}
  }
  globalThis.Audio = AudioFixture;
  const preferences = await compile("src/prejoinDevices.ts", false);
  const { createNotificationSound } = await compile(
    "src/notificationSound.ts",
    false,
  );
  let now = 10000;
  const originalNow = Date.now;
  Date.now = () => now;
  const sound = createNotificationSound("fixture-user");
  const choose = (id) =>
    preferences.saveDevicePreferences("fixture-user", {
      ...preferences.readDevicePreferences("fixture-user"),
      notificationOutputId: id,
    });
  try {
    choose("old-headset");
    sound.notify("delayed");
    await entered.promise;
    choose("new-headset");
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      players[0].plays,
      [],
      "the delayed notification is cancelled when its output changes",
    );
    now += 2000;
    sound.notify("current");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(players[0].routes, ["old-headset", "new-headset"]);
    assert.deepEqual(players[0].plays, ["new-headset"]);
  } finally {
    pending.resolve();
    sound.dispose();
    Date.now = originalNow;
  }
});

async function replacement(session, ice = {}) {
  const { client, commands } = session;
  const peerID = randomUUID();
  client.handle({
    type: "media.joined",
    replyTo: commands.at(-1).id,
    data: {
      mediaPeerId: peerID,
      workerId: "fixture",
      maxPeers: 2,
      tracks: [],
      iceServers: [
        {
          urls: "turn:fixture.invalid:3478",
          username: "renewed",
          credential: "fixture-only",
        },
      ],
      iceTransportPolicy: "all",
      iceExpiresAt: Math.floor(Date.now() / 1000) + 300,
      ...ice,
    },
  });
  await client.queue;
  return { ...session, pc: Peer.all.at(-1), peerID };
}

await test("expired relay failure renews the media peer only, with the original capture and stricter policy", async () => {
  let calls = 0;
  install(async () => {
    calls++;
    return new Stream([new Track("audio"), new Track("video")]);
  });
  const session = await joined({
    ice: { iceExpiresAt: Math.floor(Date.now() / 1000) + 1 },
  });
  const { client, pc, commands, peerID } = session;
  try {
    await answerOffer(session);
    const tracks = client.snapshot().localStream.getTracks();
    const now = Date.now;
    try {
      Date.now = () => now() + 2000;
      pc.connectionState = "disconnected";
      pc.onconnectionstatechange();
      await client.queue;
    } finally {
      Date.now = now;
    }
    assert.deepEqual(
      commands.slice(-2).map((x) => x.type),
      ["media.leave", "media.join"],
    );
    assert.equal(commands.at(-2).data.mediaPeerId, peerID);
    assert.ok(pc.closed);
    client.handle({ type: "media.left", data: { mediaPeerId: peerID } });
    const fresh = await replacement(session);
    await answerOffer(fresh);
    assert.equal(fresh.pc.options.iceTransportPolicy, "relay");
    assert.equal(fresh.pc.options.iceServers[0].username, "renewed");
    assert.deepEqual(client.snapshot().localStream.getTracks(), tracks);
    assert.ok(tracks.every((t) => t.readyState === "live"));
    assert.equal(calls, 1);
    assert.ok(client.snapshot().active);
    client.stop();
    assert.ok(tracks.every((t) => t.readyState === "ended"));
  } finally {
    client.stop();
  }
});

await test("relay preference is explicit, never retriggers capture, and can be cancelled during rejoin", async () => {
  install();
  const session = await joined({
    capture: false,
    ice: { iceTransportPolicy: "all" },
  });
  const { client, commands } = session;
  try {
    await answerOffer(session);
    assert.ok(client.snapshot().canUseRelay);
    client.switchToRelay();
    client.switchToRelay();
    await client.queue;
    assert.equal(commands.filter((x) => x.type === "media.join").length, 2);
    assert.equal(commands.at(-1).type, "media.join");
    client.stop();
    assert.deepEqual(commands.at(-1).data, {});
    assert.equal(commands.at(-1).type, "media.leave");
  } finally {
    client.stop();
  }
});
await test("manual relay switch keeps one active share and respects revocation mid-join", async () => {
  for (const revoke of [false, true]) {
    install();
    const session = await joined({ ice: { iceTransportPolicy: "all" } });
    const { client, pc } = session;
    try {
      await answerOffer(session);
      await client.startScreen();
      await answerOffer(session);
      const screen = client.snapshot().localScreen;
      const camera = pc.transceivers[1].sender.track;
      const gain = pc.transceivers[0].sender.track;
      assert.ok(screen && client.snapshot().screenSharing);
      client.switchToRelay();
      await client.queue;
      if (revoke)
        client.setPolicy({
          version: 4,
          screenBlocked: true,
          cameraBlocked: true,
        });
      const fresh = await replacement(session, { policy: { version: 3 } });
      await answerOffer(fresh);
      assert.equal(fresh.pc.transceivers[0].sender.track, gain);
      assert.equal(
        fresh.pc.transceivers[1].sender.track,
        revoke ? null : camera,
      );
      const senders = fresh.pc.transceivers.map((t) => t.sender.track);
      for (const t of screen.getTracks()) {
        assert.equal(senders.includes(t), !revoke);
        assert.equal(t.readyState, revoke ? "ended" : "live");
      }
      assert.equal(client.snapshot().screenSharing, !revoke);
      assert.equal(client.snapshot().localScreen, revoke ? null : screen);
    } finally {
      client.stop();
    }
  }
});
await test("legacy credential rotation uses authenticated policy, waits for failure and rejects missing or stale replacement", async () => {
  const cases = [
    { iceServers: [] },
    { iceExpiresAt: Math.floor(Date.now() / 1000) - 1 },
    { iceTransportPolicy: "unexpected" },
  ];
  for (const failure of cases) {
    install();
    let reads = 0;
    const session = await joined({
      ice: {
        iceTransportPolicy: undefined,
        iceServers: [
          {
            urls: ["turn:fixture.invalid:3478"],
            username: Math.floor(Date.now() / 1000) + 300 + ":" + randomUUID(),
            credential: "fixture-only",
          },
        ],
      },
      policyLoader: async () => {
        reads++;
        return { iceTransportPolicy: "relay" };
      },
    });
    const { client, pc, commands } = session;
    const tracks = client.snapshot().localStream.getTracks();
    const now = Date.now;
    try {
      await answerOffer(session);
      assert.equal(pc.options.iceTransportPolicy, "relay");
      assert.equal(reads, 1);
      pc.connectionState = "disconnected";
      pc.onconnectionstatechange();
      await client.queue;
      assert.equal(
        commands.filter((cmd) => cmd.type === "media.join").length,
        1,
      );
      pc.connectionState = "connected";
      pc.onconnectionstatechange();
      Date.now = () => now() + 310000;
      pc.connectionState = "failed";
      pc.onconnectionstatechange();
      pc.onconnectionstatechange();
      await client.queue;
      assert.equal(
        commands.filter((cmd) => cmd.type === "media.join").length,
        2,
      );
      await replacement(session, failure);
      assert.equal(client.snapshot().active, false);
      assert.ok(tracks.every((t) => t.readyState === "ended"));
      assert.equal(
        commands.filter((cmd) => cmd.type === "media.join").length,
        2,
      );
    } finally {
      Date.now = now;
      client.stop();
    }
  }
});
await test("policy lookup errors cannot silently permit direct ICE", async () => {
  install();
  const session = await joined({
    ice: { iceTransportPolicy: undefined },
    policyLoader: async () => {
      throw new Error("offline");
    },
  });
  try {
    assert.equal(session.pc.options.iceTransportPolicy, "relay");
    assert.equal(session.client.snapshot().canUseRelay, false);
  } finally {
    session.client.stop();
  }
});

await test("outgoing microphone contexts are released after every lifecycle scenario", () => {
  assert.ok(AudioContextFixture.all.length > 0);
  assert.ok(
    AudioContextFixture.all.every((context) => context.state === "closed"),
  );
});
await test("expired relay recovery cannot recapture or re-publish inputs stopped while waiting for media.joined", async () => {
  for (const denied of [true, false]) {
    let captures = 0;
    install(async () => {
      captures++;
      return new Stream([new Track("audio"), new Track("video")]);
    });
    const session = await joined({
      ice: { iceExpiresAt: Math.floor(Date.now() / 1000) + 60 },
    });
    const { client, pc, commands } = session;
    const now = Date.now;
    try {
      await answerOffer(session);
      await client.startScreen();
      await answerOffer(session);
      const hardware = [
        ...client.snapshot().localStream.getTracks(),
        ...client.snapshot().localScreen.getTracks(),
      ];
      Date.now = () => now() + 61000;
      pc.connectionState = "failed";
      pc.onconnectionstatechange();
      pc.onconnectionstatechange();
      await client.queue;
      assert.ok(client.snapshot().recoveringRelay);
      const join = commands.at(-1);
      assert.equal(join.type, "media.join");
      const muted = client.changeSource("microphone", false);
      const stopped = client.changeSource("camera", false);
      assert.ok(
        !client.snapshot().microphoneEnabled &&
          !client.snapshot().cameraEnabled,
      );
      assert.ok(
        client.snapshot().screenSharing,
        "turning off a device cannot hide the active share stop button",
      );
      const screen = client.stopScreen();
      assert.ok(hardware.every((t) => t.readyState === "ended"));
      await Promise.all([muted, stopped, screen]);
      await client.changeSource("microphone", true);
      await client.changeSource("camera", true);
      if (denied) {
        client.handle({
          type: "error",
          replyTo: join.id,
          data: { code: "unauthorized" },
        });
        await client.queue;
        assert.ok(!client.snapshot().active);
        assert.equal(
          commands.filter((c) => c.type === "media.offer").length,
          2,
        );
      } else {
        const fresh = await replacement(session);
        const offer = commands.at(-1);
        assert.equal(offer.type, "media.offer");
        assert.deepEqual(offer.data.publications, []);
        await answerOffer(fresh);
        assert.ok(client.snapshot().active);
        assert.ok(fresh.pc.transceivers.every((t) => t.sender.track === null));
      }
      assert.equal(captures, 1);
      assert.equal(commands.filter((c) => c.type === "media.join").length, 2);
      assert.ok(!client.snapshot().recoveringRelay);
    } finally {
      Date.now = now;
      client.stop();
    }
  }
});

await test("a renewed relay with an active catalog but no negotiated SSRC or received RTP gets at most one repair", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const scenario of [
    "empty",
    "ssrc",
    "rtp",
    "left",
    "offline",
    "stopped",
    "busy",
    "unavailable",
    "late",
    "stalled",
  ]) {
    install();
    const session = await joined({
      capture: false,
      ice: { iceTransportPolicy: "all" },
    });
    const { client, commands } = session;
    const joins = () => commands.filter((c) => c.type === "media.join").length;
    const configure = async () => {
      const id = randomUUID();
      const tracks =
        scenario === "empty"
          ? []
          : [
              {
                id: randomUUID(),
                participantId: randomUUID(),
                mediaPeerId: id,
                streamId: id,
                kind: "video",
                source: "camera",
              },
            ];
      const fresh = await replacement(session, {
        tracks: scenario === "late" ? [] : tracks,
      });
      fresh.pc.remoteDescription = {
        type: "answer",
        sdp:
          "v=0\r\nm=video 9 RTP/SAVPF 96\r\n" +
          (scenario === "ssrc" ? "a=ssrc:17 cname:test\r\n" : ""),
      };
      fresh.pc.getStats = async () => {
        if (scenario === "unavailable") throw new Error("gone");
        return new Map([
          [
            0,
            {
              type: "inbound-rtp",
              packetsReceived: scenario === "rtp" ? 1 : 0,
            },
          ],
        ]);
      };
      await answerOffer(fresh);
      if (scenario === "late") {
        client.handle({
          type: "media.tracks",
          data: { mediaPeerId: fresh.peerID, revision: 1, tracks },
        });
        await client.queue;
      }
      return fresh;
    };
    const advance = async () => {
      t.mock.timers.tick(3100);
      await Promise.resolve();
      await client.queue;
    };
    try {
      await answerOffer(session);
      client.switchToRelay();
      await client.queue;
      const fresh = await configure();
      if (scenario === "left") {
        client.handle({
          type: "media.tracks",
          data: { mediaPeerId: fresh.peerID, revision: 1, tracks: [] },
        });
        await client.queue;
      }
      if (scenario === "offline") navigator.onLine = false;
      if (scenario === "stopped") client.stop();
      if (scenario === "busy") {
        client.configure({ hideParticipantVideo: true });
        await client.queue;
      }
      t.mock.timers.tick(1000);
      assert.equal(joins(), 2);
      await advance();
      const expectedRepair = scenario === "stalled" || scenario === "late";
      assert.equal(joins(), expectedRepair ? 3 : 2, scenario);
      if (expectedRepair) {
        const repaired = await configure();
        await advance();
        assert.equal(joins(), 3);
        assert.equal(repaired.pc.options.iceTransportPolicy, "relay");
        assert.ok(
          !client.snapshot().cameraEnabled &&
            !client.snapshot().microphoneEnabled,
        );
      }
    } finally {
      client.stop();
    }
  }
});
