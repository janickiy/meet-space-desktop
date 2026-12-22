// Test entry: production ConferenceMediaClient + actual Chromium/Pion/TURN.
// Peers share one owned renderer. The bounded local driver replaces API
// signaling only; this is not a multi-account production-server test.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const { app } = require("electron");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
app.setPath("userData", config.userDataDir);
app.setPath("sessionData", config.userDataDir);
// Fake capture traverses trusted production permission handlers. OS TCC is an
// explicit in-process test double; no real device or native consent is asserted.
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
const { startApp } = require("../dist/main.js");

(async () => {
  const started = Date.now();
  let window, interval, closing = false, runtimeFailure = null;
  const pending = new Map();
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const args = ["--max-peers", String(config.participants), ...(config.relay ? ["--relay"] : [])];
  const engine = spawn(config.executable, args, { stdio: ["pipe", "pipe", "inherit"] });
  let delivery = Promise.resolve();
  const lines = readline.createInterface({ input: engine.stdout });
  lines.on("line", (line) => {
    try {
      const value = JSON.parse(line);
      if (value.ready) { readyResolve(value); return; }
      if (value.clientId && value.event) {
        delivery = delivery.then(() => window.webContents.executeJavaScript(
          "window.__sfu.clients[" + JSON.stringify(value.clientId) + "]?.handle(" + JSON.stringify(value.event) + "); void 0"));
        delivery.catch((error) => { runtimeFailure = error; });
      } else if (value.id && pending.has(value.id)) {
        const waiter = pending.get(value.id); pending.delete(value.id); clearTimeout(waiter.timer);
        value.ok ? waiter.resolve(value.result) : waiter.reject(new Error("SFU fixture: " + (value.error || "request_failed")));
      } else if (value.ok === false) runtimeFailure = new Error("SFU signaling: " + (value.error || "request_failed"));
    } catch { runtimeFailure = new Error("Malformed SFU fixture envelope"); }
  });
  engine.once("error", readyReject);
  engine.once("exit", () => { if (!closing) { runtimeFailure = new Error("SFU process exited unexpectedly"); readyReject(runtimeFailure); } });
  const rpc = (action) => new Promise((resolve, reject) => {
    const id = randomUUID(), timer = setTimeout(() => { pending.delete(id); reject(new Error("SFU driver request timeout")); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    engine.stdin.write(JSON.stringify({ id, clientId: "observer", action, data: {} }) + "\n");
  });
  const watchdog = setTimeout(() => { console.error("Electron SFU case exceeded 210 seconds"); engine.kill(); app.exit(1); }, 210_000);
  try {
    const readyState = await ready;
    assert.equal(readyState.maxPeers, config.participants);
    const wayland = process.platform === "linux" && (process.env.XDG_SESSION_TYPE === "wayland" || !!process.env.WAYLAND_DISPLAY);
    window = await startApp({ show: wayland, userDataDir: config.userDataDir, rendererRoot: config.rendererRoot,
      mediaAccess: require('./fixtures/synthetic-media-access.cjs').syntheticMediaAccess });
    assert.ok(window);
    if (wayland) assert.equal(window.isVisible(), true, "production startup maps the Wayland surface");
    const prefs = window.webContents.getLastWebPreferences();
    assert.equal(prefs.sandbox, true); assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
    const js = (code) => window.webContents.executeJavaScript(code, true);
    const setup = () => {
      const s = window.__sfu = { clients: {}, views: {}, outgoing: [], peers: [], tracks: [], videos: new Map() };
      const RealPeer = window.RTCPeerConnection;
      window.RTCPeerConnection = new Proxy(RealPeer, { construct(Target, args) {
        const pc = Reflect.construct(Target, args); s.peers.push(pc); return pc;
      } });
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (...args) => {
        const stream = await capture(...args); s.tracks.push(...stream.getTracks()); return stream;
      };
      s.make = (id) => {
        s.clients[id] = new MeetSpaceMedia.ConferenceMediaClient((action, data) => {
          const request = crypto.randomUUID(); s.outgoing.push({ id: request, clientId: id, action, data }); return request;
        }, (view) => {
          s.views[id] = view;
          const active = new Set(view.remoteStreams.map(remote => id + ":" + remote.id));
          for (const [key, video] of s.videos) if (key.startsWith(id + ":") && !active.has(key)) {
            video.pause(); video.srcObject = null; video.remove(); s.videos.delete(key);
          }
          for (const remote of view.remoteStreams) {
            const key = id + ":" + remote.id;
            let video = s.videos.get(key);
            if (!video) {
              video = document.createElement("video"); video.muted = true; video.autoplay = true; video.playsInline = true;
              document.body.append(video); s.videos.set(key, video);
            }
            if (video.srcObject !== remote.stream) { video.srcObject = remote.stream; video.play().catch(() => {}); }
          }
        });
      };
      s.stats = async (ids) => Promise.all(ids.map(async id => {
        // Use actual sender or receiver tracks to find the connection, including a peer with no outgoing media.
        const view = s.views[id];
        const own = new Set(view?.localStream?.getTracks() || []);
        const remote = new Set(view?.remoteStreams.flatMap(item => item.stream.getTracks()) || []);
        const pc = s.peers.find(peer => peer.connectionState !== "closed" &&
          (peer.getSenders().some(sender => own.has(sender.track)) ||
           peer.getReceivers().some(receiver => remote.has(receiver.track))));
        if (!pc) return { id, state: "missing", incoming: [] };
        const report = await pc.getStats(), items = [...report.values()];
        const transport = items.find(item => item.type === "transport" && item.selectedCandidatePairId);
        const pair = transport && report.get(transport.selectedCandidatePairId), local = pair && report.get(pair.localCandidateId);
        const incoming = items.filter(item => item.type === "inbound-rtp").map(item => ({
          id: item.id, kind: item.kind, bytes: item.bytesReceived || 0, packets: item.packetsReceived || 0,
          frames: item.framesDecoded || 0, samples: item.totalSamplesReceived || 0, codec: report.get(item.codecId)?.mimeType || ""
        }));
        return { id, state: pc.connectionState, ice: pc.iceConnectionState, route: local?.candidateType,
          remoteRoute: pair && report.get(pair.remoteCandidateId)?.candidateType, pairState: pair?.state,
          mediaPeerId: view?.mediaPeerId, localSenders: pc.getSenders().filter(sender => sender.track).length, incoming };
      }));
    };
    await js("(" + setup.toString() + ")()");
    let pumping = false;
    interval = setInterval(async () => {
      if (pumping || !window || window.isDestroyed()) return;
      pumping = true;
      try { for (const command of await js("window.__sfu.outgoing.splice(0)")) engine.stdin.write(JSON.stringify(command) + "\n"); }
      catch (error) { runtimeFailure = error; }
      finally { pumping = false; }
    }, 10);
    const waitFor = async (operation, description, milliseconds = 35_000) => {
      const deadline = Date.now() + milliseconds;
      while (Date.now() < deadline) {
        if (runtimeFailure) throw runtimeFailure;
        const result = await operation(); if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      const states = await js("Object.fromEntries(Object.entries(window.__sfu.views).map(([id,v])=>[id,{error:v.error,connectionState:v.connectionState,iceState:v.iceState,negotiationState:v.negotiationState,remoteStreams:v.remoteStreams.length}]))");
      throw new Error(description + ": " + JSON.stringify(states));
    };
    const activeTracks = (peer, kind) => peer.incoming.filter(t => t.kind === kind && t.bytes > 1000 && t.packets > 0 &&
      (kind === "audio" ? t.codec.toLowerCase() === "audio/opus" : t.codec.toLowerCase() === "video/vp8" && t.frames > 3));
    // A Pion connection counter is a cumulative observation on the SFU side.
    // Only the browser's selected pair shows whether this client is using TURN.
    const expectedPair = peer => peer.pairState === "succeeded" &&
      ["host", "srflx", "prflx", "relay"].includes(peer.remoteRoute) &&
      (config.relay ? peer.route === "relay" :
        ["host", "srflx", "prflx"].includes(peer.route) && peer.remoteRoute !== "relay");
    const checkMedia = (ids) => waitFor(async () => {
      const stats = await js("window.__sfu.stats(" + JSON.stringify(ids) + ")"), remoteCount = ids.length - 1;
      return stats.length === ids.length && stats.every(peer => peer.state === "connected" &&
        expectedPair(peer) &&
        activeTracks(peer, "audio").length === remoteCount && activeTracks(peer, "video").length === remoteCount) ? stats : null;
    }, "Every current Chromium peer must receive Opus/decoded VP8 from every other peer");
    const ids = Array.from({ length: config.participants }, (_, i) => "peer" + (i + 1));
    // Two initial publishers, then late joining peers through the same client.
    await js("Promise.all(" + JSON.stringify(ids.slice(0, 2)) + ".map(id=>{window.__sfu.make(id);return window.__sfu.clients[id].start(true)}))");
    await checkMedia(ids.slice(0, 2));
    for (let i = 2; i < ids.length; i++) {
      await js("window.__sfu.make(" + JSON.stringify(ids[i]) + ");window.__sfu.clients[" + JSON.stringify(ids[i]) + "].start(true)");
      await checkMedia(ids.slice(0, i + 1));
    }
    const mediaStats = await checkMedia(ids), activeEngine = await rpc("stats");
    assert.equal(activeEngine.peers, ids.length); assert.equal(activeEngine.tracks, ids.length * 2);
    assert.equal(activeEngine.subscriptions, ids.length * (ids.length - 1) * 2);
    assert.ok(activeEngine.packets > 0 && activeEngine.bytes > 0);
    if (config.relay) assert.ok(activeEngine.turnAllocations >= ids.length, "Every current peer needs a real TURN allocation");
    const leaving = ids.at(-1), previousPeerId = mediaStats.find(peer => peer.id === leaving).mediaPeerId;
    await js("window.__sfu.clients[" + JSON.stringify(leaving) + "].stop();void 0");
    const leaveState = await waitFor(async () => {
      const s = await rpc("stats");
      return s.peers === ids.length - 1 && s.tracks === (ids.length - 1) * 2 &&
        s.subscriptions === (ids.length - 1) * (ids.length - 2) * 2 ? s : null;
    }, "Leaving peer must release its publications/subscriptions");
    await checkMedia(ids.slice(0, -1));
    const closedAfterLeave = await js("window.__sfu.peers.filter(pc=>pc.connectionState==='closed').length");
    assert.equal(closedAfterLeave, 1);
    await js("window.__sfu.make(" + JSON.stringify(leaving) + ");window.__sfu.clients[" + JSON.stringify(leaving) + "].start(true)");
    const rejoined = await checkMedia(ids);
    assert.notEqual(rejoined.find(peer => peer.id === leaving).mediaPeerId, previousPeerId, "Rejoin must create a fresh SFU mediaPeerId");
    const growingStats = await waitFor(async () => {
      const current = await checkMedia(ids);
      return current.every(peer => {
        const before = rejoined.find(old => old.id === peer.id);
        return [...activeTracks(peer, "audio"), ...activeTracks(peer, "video")].every(track => {
          const old = before.incoming.find(t => t.id === track.id);
          return !old || track.bytes > old.bytes && (track.kind !== "video" || track.frames > old.frames);
        });
      }) ? current : null;
    }, "After rejoin every active remote RTP stream must have new/growing counters");
    const rejoinedEngine = await rpc("stats");
    assert.equal(rejoinedEngine.peers, ids.length); assert.equal(rejoinedEngine.tracks, ids.length * 2);
    assert.equal(rejoinedEngine.subscriptions, ids.length * (ids.length - 1) * 2);
    if (config.relay) assert.ok(rejoinedEngine.turnAllocations >= ids.length);
    // Screen input is an explicit synthetic seam. Its pixels still traverse the
    // production client, real Chromium encoder, Pion/TURN and remote decoder.
    // Never invoke the OS picker or capture the user's desktop in this fixture.
    const installScreenFixture = () => {
      const s = window.__sfu, original = navigator.mediaDevices.getDisplayMedia;
      const fixture = s.screenFixture = { captures: [], timers: new Set(), restored: false };
      navigator.mediaDevices.getDisplayMedia = async () => {
        const index = fixture.captures.length;
        if (index > 1) throw new Error("Only two owned screen patterns are permitted");
        const rgb = index === 0 ? [220, 35, 45] : [35, 190, 95];
        const canvas = document.createElement("canvas"); canvas.width = 640; canvas.height = 360;
        const context = canvas.getContext("2d");
        let frame = 0;
        const paint = () => {
          context.fillStyle = `rgb(${rgb.join(",")})`; context.fillRect(0, 0, canvas.width, canvas.height);
          // Change a corner on every frame; the center remains the source's color.
          context.fillStyle = frame++ % 2 ? "white" : "black"; context.fillRect(0, 0, 32, 32);
        };
        paint();
        const stream = canvas.captureStream(15), track = stream.getVideoTracks()[0];
        s.tracks.push(...stream.getTracks());
        const timer = setInterval(() => {
          if (track.readyState === "ended") { clearInterval(timer); fixture.timers.delete(timer); return; }
          paint();
        }, 50);
        fixture.timers.add(timer); fixture.captures.push({ canvas, stream, track, rgb });
        return stream;
      };
      fixture.snapshot = async (publisher, receivers) => {
        const own = new Set(s.views[publisher].localStream.getTracks().map(track => track.id));
        const pc = s.peers.find(peer => peer.connectionState !== "closed" && peer.getSenders().some(sender => own.has(sender.track?.id)));
        const local = s.views[publisher];
        const remote = await Promise.all(receivers.map(async id => {
          const screens = s.views[id].remoteStreams.filter(item => item.screen && item.mediaPeerId === local.mediaPeerId);
          const screen = screens[0], video = screen && s.videos.get(id + ":" + screen.id);
          const track = screen?.stream.getVideoTracks()[0];
          const receiver = s.peers.flatMap(peer => peer.getReceivers()).find(item => item.track === track);
          const report = receiver ? [...(await receiver.getStats()).values()] : [];
          const inbound = report.find(item => item.type === "inbound-rtp" && item.kind === "video");
          let rgb = null;
          if (video?.readyState >= 2 && video.videoWidth && video.videoHeight) {
            const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
            const context = canvas.getContext("2d");
            context.drawImage(video, Math.floor(video.videoWidth / 2), Math.floor(video.videoHeight / 2), 1, 1, 0, 0, 1, 1);
            rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
          }
          return { id, screenCount: screens.length, trackId: track?.id, rgb,
            width: video?.videoWidth || 0, height: video?.videoHeight || 0,
            frames: inbound?.framesDecoded || 0, bytes: inbound?.bytesReceived || 0,
            codec: report.find(item => item.id === inbound?.codecId)?.mimeType || "" };
        }));
        return { sharing: local.screenSharing, error: local.error, controlBusy: local.controlBusy,
          localScreenTracks: local.localScreen?.getTracks().map(track => ({ id: track.id, state: track.readyState })) || [],
          cameraAndMicrophoneLive: local.localStream.getTracks().length === 2 && local.localStream.getTracks().every(track => track.readyState === "live"),
          captures: fixture.captures.map(item => ({ id: item.track.id, state: item.track.readyState, rgb: item.rgb })),
          senderTrackIds: pc?.getSenders().flatMap(sender => sender.track ? [sender.track.id] : []) || [],
          activeTimers: fixture.timers.size, remote };
      };
      fixture.restore = () => {
        navigator.mediaDevices.getDisplayMedia = original;
        for (const capture of fixture.captures) capture.stream.getTracks().forEach(track => track.stop());
        for (const timer of fixture.timers) clearInterval(timer);
        fixture.timers.clear(); fixture.restored = navigator.mediaDevices.getDisplayMedia === original;
      };
    };
    const publisher = ids[0], receivers = ids.slice(1), screenSwitchChecks = {};
    const screenSnapshot = () => js("window.__sfu.screenFixture.snapshot(" + JSON.stringify(publisher) + "," + JSON.stringify(receivers) + ")");
    const waitForScreenColor = (rgb, description) => waitFor(async () => {
      const state = await screenSnapshot();
      return state.sharing && !state.controlBusy && !state.error && state.remote.length === receivers.length && state.remote.every(item =>
        item.screenCount === 1 && item.frames > 3 && item.bytes > 1000 && item.codec.toLowerCase() === "video/vp8" &&
        item.width === 640 && item.height === 360 && item.rgb?.every((value, channel) => Math.abs(value - rgb[channel]) < 24)) ? state : null;
    }, description);
    const screenEngineState = () => waitFor(async () => {
      const state = await rpc("stats");
      return state.peers === ids.length && state.tracks === ids.length * 2 + 1 &&
        state.subscriptions === ids.length * (ids.length - 1) * 2 + receivers.length ? state : null;
    }, "One video screen publication must reach every other peer without duplicate SFU tracks");
    await js("(" + installScreenFixture.toString() + ")()");
    try {
      await js("window.__sfu.clients[" + JSON.stringify(publisher) + "].startScreen()");
      screenSwitchChecks.first = await waitForScreenColor([220, 35, 45], "Every other peer must decode the first owned screen pattern");
      screenSwitchChecks.firstEngine = await screenEngineState();
      assert.equal(screenSwitchChecks.first.captures.length, 1);
      assert.equal(screenSwitchChecks.first.cameraAndMicrophoneLive, true);
      const oldTrackId = screenSwitchChecks.first.captures[0].id;
      await js("window.__sfu.clients[" + JSON.stringify(publisher) + "].startScreen()");
      screenSwitchChecks.switched = await waitForScreenColor([35, 190, 95], "Every other peer must decode the replacement screen's different color");
      screenSwitchChecks.switchedEngine = await screenEngineState();
      const switched = screenSwitchChecks.switched;
      assert.equal(switched.captures.length, 2); assert.equal(switched.captures[0].state, "ended");
      assert.equal(switched.captures[1].state, "live"); assert.notEqual(switched.captures[1].id, oldTrackId);
      assert.deepEqual(switched.localScreenTracks, [{ id: switched.captures[1].id, state: "live" }]);
      assert.equal(switched.senderTrackIds.includes(oldTrackId), false);
      assert.equal(switched.senderTrackIds.includes(switched.captures[1].id), true);
      assert.equal(switched.cameraAndMicrophoneLive, true);
      await js("window.__sfu.clients[" + JSON.stringify(publisher) + "].stopScreen()");
      screenSwitchChecks.stopped = await waitFor(async () => {
        const state = await screenSnapshot();
        return !state.sharing && state.localScreenTracks.length === 0 && state.captures.every(item => item.state === "ended") &&
          state.activeTimers === 0 && state.remote.every(item => item.screenCount === 0) ? state : null;
      }, "Stopping the replacement must remove all remote screens and end both screen captures/timers");
      assert.equal(screenSwitchChecks.stopped.cameraAndMicrophoneLive, true);
      screenSwitchChecks.baselineEngine = await waitFor(async () => {
        const state = await rpc("stats");
        return state.peers === ids.length && state.tracks === ids.length * 2 &&
          state.subscriptions === ids.length * (ids.length - 1) * 2 ? state : null;
      }, "Stopping the screen must restore the exact camera/microphone SFU baseline");
      screenSwitchChecks.cameraAndMicrophoneAfter = await checkMedia(ids);
    } finally {
      await js("window.__sfu.screenFixture.restore();void 0");
    }
    screenSwitchChecks.captureMethodRestored = await js("window.__sfu.screenFixture.restored");
    assert.equal(screenSwitchChecks.captureMethodRestored, true);
    const stopAndVerifyCleanup = async () => {
      await js("Object.values(window.__sfu.clients).forEach(client=>client.stop());void 0");
      return waitFor(async () => {
        const state = await rpc("stats");
        return state.peers === 0 && state.rooms === 0 && state.tracks === 0 &&
          state.subscriptions === 0 && state.turnAllocations === 0 ? state : null;
      }, "SFU peers/rooms/tracks/subscriptions and TURN allocations must all be zero");
    };
    await stopAndVerifyCleanup();
    // The publisher acquires the regular synthetic devices first. The receiver requests
    // both devices but has none. SDP, ICE, RTP and video decoding are still real.
    const startWithoutDevices = async () => {
      const s = window.__sfu;
      const devices = navigator.mediaDevices;
      const capture = devices.getUserMedia;
      const requests = [];
      s.noDeviceRequests = requests;
      s.make("available-publisher");
      await s.clients["available-publisher"].start(true);
      s.make("missing-device-receiver");
      devices.getUserMedia = async (constraints) => {
        requests.push({ audio: Boolean(constraints?.audio), video: Boolean(constraints?.video) });
        throw new DOMException("No microphone or camera", "NotFoundError");
      };
      try {
        await s.clients["missing-device-receiver"].start(true, {
          microphoneEnabled: true, cameraEnabled: true,
        });
      } finally {
        devices.getUserMedia = capture;
      }
    };
    await js("(" + startWithoutDevices.toString() + ")()");
    const receiveWithoutDevices = await waitFor(async () => {
      const snapshot = await js(`(async () => {
        const s = window.__sfu;
        const id = "missing-device-receiver";
        const view = s.views[id];
        const video = [...s.videos].find(([key, element]) =>
          key.startsWith(id + ":") && element.readyState >= 2 && element.videoWidth > 0
        )?.[1];
        const [peer] = await s.stats([id]);
        return { peer, active: view?.active, error: view?.error, requests: s.noDeviceRequests,
          localTracks: view?.localStream?.getTracks().length ?? 0,
          videoWidth: video?.videoWidth ?? 0, videoHeight: video?.videoHeight ?? 0 };
      })()`);
      if (!snapshot.active && snapshot.error)
        throw new Error("Missing local devices prevented SFU reception: " + snapshot.error);
      const { peer } = snapshot;
      const expectedRoute = expectedPair(peer);
      return snapshot.active && peer.state === "connected" && expectedRoute &&
        snapshot.videoWidth > 0 && snapshot.videoHeight > 0 &&
        activeTracks(peer, "video").length === 1 && activeTracks(peer, "audio").length === 1 ? snapshot : null;
    }, "The peer without local devices must render video and receive audio over WebRTC");
    assert.ok(receiveWithoutDevices.requests.some(request => request.audio && request.video));
    assert.equal(receiveWithoutDevices.localTracks, 0);
    assert.equal(receiveWithoutDevices.peer.localSenders, 0);
    const receiveOnlyEngine = await rpc("stats");
    assert.equal(receiveOnlyEngine.peers, 2);
    assert.equal(receiveOnlyEngine.tracks, 2);
    assert.equal(receiveOnlyEngine.subscriptions, 2);
    const finalEngine = await stopAndVerifyCleanup();
    // A denied candidate on a secondary interface is not a failed selected route.
    assert.equal(Number.isSafeInteger(finalEngine.turnPermissionDenied), true);
    assert.ok(finalEngine.turnPermissionDenied >= 0);
    if (config.relay) assert.ok(finalEngine.turnPermissionGranted > 0);
    else {
      assert.equal(finalEngine.turnPermissionGranted, 0);
      assert.equal(finalEngine.turnPermissionDenied, 0);
    }
    const resources = await js("({capturedTracks:window.__sfu.tracks.length,localTracksEnded:window.__sfu.tracks.every(t=>t.readyState==='ended'),createdPeers:window.__sfu.peers.length,peerConnectionsClosed:window.__sfu.peers.every(pc=>pc.connectionState==='closed'),retainedVideoElements:window.__sfu.videos.size})");
    assert.equal(resources.localTracksEnded, true); assert.equal(resources.peerConnectionsClosed, true); assert.equal(resources.retainedVideoElements, 0);
    const routeEvidence = {
      selectedRelayPeers: mediaStats.filter(peer => peer.route === "relay").length,
      selectedDirectPeers: mediaStats.filter(peer => peer.route !== "relay" && expectedPair(peer)).length,
      activeTurnAllocations: activeEngine.turnAllocations,
      sfuInitialConnections: { direct: activeEngine.directConnections, relay: activeEngine.relayConnections },
    };
    assert.equal(routeEvidence.selectedRelayPeers, config.relay ? ids.length : 0);
    assert.equal(routeEvidence.selectedDirectPeers, config.relay ? 0 : ids.length);
    const result = { result: "PASS", routeEvidence, participants: ids.length, relay: config.relay, elapsedMs: Date.now() - started,
      electron: process.versions.electron, platform: process.platform, arch: process.arch, session: process.env.XDG_SESSION_TYPE || "unknown",
      ...config.fixtureEvidence, mediaStats, activeEngine, leaveState, rejoinedEngine, growingStats, screenSwitchChecks, receiveWithoutDevices, receiveOnlyEngine, finalEngine, resources,
      checks: ["all n-1 remote Opus and decoded VP8 streams per current peer", "selected relay and real TURN allocations when forced", "late join", "stop/leave/fresh-client rejoin", "new mediaPeerId and all-stream counter growth after rejoin", "active screen source replacement with distinct decoded remote colors, old-track release and stop-to-baseline", "getUserMedia NotFoundError still permits real incoming video and audio without local senders", "complete PC/capture/SFU/TURN cleanup"],
      syntheticDevices: true, syntheticScreenCapture: true, nativeScreenCaptureTested: false, physicalDevicesTested: false, physicalSleepTested: false, productionApiAuthenticationTested: false,
      scope: "Independent ConferenceMediaClient instances in one owned sandboxed renderer; production Pion engine, local signaling driver, no production service" };
    fs.writeFileSync(config.reportPath, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify({ result: "PASS", participants: result.participants, relay: result.relay, elapsedMs: result.elapsedMs, finalEngine, resources }));
  } finally {
    closing = true; clearTimeout(watchdog); clearInterval(interval);
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error("SFU fixture closing")); }
    pending.clear();
    if (window && !window.isDestroyed()) window.destroy();
    lines.close(); engine.stdin.end(); engine.kill("SIGTERM");
  }
  app.exit(0);
})().catch((error) => { console.error("Electron SFU integration failed:", error.message); app.exit(1); });
