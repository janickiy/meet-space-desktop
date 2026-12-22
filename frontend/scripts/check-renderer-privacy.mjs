// NODE_PATH=<isolated jsdom@27.3.0>/node_modules node --test frontend/scripts/check-renderer-privacy.mjs
// Vite modules run in memory. All I/O uses synthetic File objects and a local bridge double.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const { window } = new JSDOM('<div id="root"></div>', {
  url: "https://fixture.invalid",
});
const { document, localStorage, sessionStorage } = window;
Object.assign(globalThis, {
  window,
  document,
  localStorage,
  sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => {
    throw new Error("No network in renderer fixture");
  },
});
const { createElement: h, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  define: { __DESKTOP_BUILD__: true },
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  logLevel: "silent",
});
const load = (name) => server.ssrLoadModule("/src/" + name);
const { api, personalChatAPI, configureAuth, getAccessToken } =
  await load("api.ts");
const { AuthProvider, useAuth } = await load("auth.tsx");
const { setDesktopServer } = await load("platform/urls.ts");
const { hasLogoutMarker, selectedAccountID } = await load("utils.ts");
const { AttachmentUploader } = await load("components/AttachmentUploader.tsx");
const { ConversationFiles } = await load("components/ConversationFiles.tsx");
const origin = "https://service.invalid:8443";
const account = crypto.randomUUID(),
  guest = crypto.randomUUID();
const thread = crypto.randomUUID(),
  fileId = crypto.randomUUID(),
  other = crypto.randomUUID();
const container = document.querySelector("#root");
const marker = () => "desktop-session:" + crypto.randomUUID();
const ok = (body) => ({ status: 200, headers: {}, body });
let root, client, auth, requests, handle;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setDesktopServer({ id: "profile-one", origin });
  configureAuth(null);
  root = createRoot(container);
  client = new QueryClient();
  requests = [];
  handle = () => {
    throw new Error("Unexpected desktop HTTP call");
  };
  window.meetspaceDesktop = new Proxy(
    {
      bridgeVersion: 6,
      onTransportEvent: () => () => {},
      http: async (request) => {
        requests.push(request);
        return handle(request);
      },
    },
    {
      get(target, key) {
        return (
          target[key] ??
          (() => {
            throw new Error("Unexpected bridge call: " + key);
          })
        );
      },
    },
  );
});
afterEach(async () => {
  await act(() => root.unmount());
  client.clear();
});
after(async () => {
  await server.close();
  window.close();
});

const filename = "sample.txt";
const item = {
  id: fileId,
  filename,
  mimeType: "text/plain",
  size: 3,
  status: "pending",
};
const content = (scope, room = thread, file = fileId) =>
  `/api/v1/${scope}/${room}/attachments/${file}/content`;
const personal = content("conversations");
const conference = content("conferences");
for (const [label, url, transport, result] of [
  ["chat absolute URL", origin + personal, personalChatAPI, "success"],
  ["chat path", personal, personalChatAPI, "success"],
  ["meeting absolute URL", origin + conference, api, "success"],
  ["meeting path", conference, api, "success"],
  ["already prepared retry", undefined, api, "ready"],
  ["wrong thread", content("conversations", other), personalChatAPI, "reject"],
  ["wrong file", content("conferences", thread, other), api, "reject"],
  ["wrong scope", origin + personal, api, "reject"],
  ["unexpected query", conference + "?extra=1", api, "reject"],
  ["unexpected fragment", conference + "#extra", api, "reject"],
  ["missing URL for pending upload", undefined, api, "reject"],
  [
    "URL containing a username",
    origin.replace("//", "//user@") + conference,
    api,
    "reject",
  ],
  [
    "other server",
    "https://other.invalid" + personal,
    personalChatAPI,
    "reject",
  ],
  ["unrelated finalize response", personal, personalChatAPI, "reject-final"],
]) {
  test("attachment selection: " + label, async () => {
    const chosen = [];
    configureAuth(marker());
    handle = ({ path }) => {
      if (path.endsWith("/init"))
        return ok({
          item: result === "ready" ? { ...item, status: "ready" } : item,
          uploadUrl: url,
        });
      if (path.endsWith("/finalize"))
        return ok({
          item: {
            ...item,
            id: result === "reject-final" ? other : fileId,
            status: "ready",
          },
        });
      return ok({ status: "success" });
    };
    await act(() =>
      root.render(
        h(AttachmentUploader, {
          transport,
          conferenceId: thread,
          value: [],
          onChange: (update) => chosen.push(...update([])),
          onBusy: () => {},
        }),
      ),
    );
    const input = container.querySelector("input[type=file]");
    Object.defineProperty(input, "files", {
      value: [new File(["abc"], filename)],
    });
    await act(async () => {
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    const base = transport === api ? conference : personal;
    const init = base.replace(fileId + "/content", "init");
    const finalize = base.replace("/content", "/finalize");
    assert.deepEqual(
      requests.map((r) => r.path),
      result === "reject"
        ? [init]
        : result === "ready"
          ? [init, finalize]
          : [init, base, finalize],
    );
    if (result.startsWith("reject")) {
      assert.deepEqual(chosen, []);
      assert.match(container.textContent, /Не загружен/);
      return;
    }
    assert.deepEqual(
      chosen.map((f) => f.id),
      [fileId],
    );
    if (result !== "ready") {
      assert.equal(requests[1].method, "PUT");
      assert.deepEqual(requests[1].bytes, new TextEncoder().encode("abc"));
    }
  });
}

function readAuth() {
  auth = useAuth();
  return null;
}
async function mount(key, child = h(readAuth)) {
  await act(async () => {
    root.render(
      h(QueryClientProvider, { client }, h(AuthProvider, { key }, child)),
    );
  });
}
const loginResponse = (isGuest) =>
  ok({
    accessToken: marker(),
    expiresIn: 600,
    user: isGuest ? { id: guest, guestConferenceId: thread } : { id: account },
  });
const focus = () =>
  act(async () => {
    window.dispatchEvent(new window.Event("focus"));
  });

for (const asGuest of [false, true]) {
  test(
    asGuest
      ? "guest logout never retries against a saved account"
      : "offline account logout retries and blocks restoration",
    async () => {
      handle = ({ path }) => {
        if (path.endsWith("/guest")) return loginResponse(true);
        if (path.endsWith("/logout")) {
          if (!asGuest) throw new Error("fixture offline");
          return ok({ status: "success" });
        }
        return loginResponse(false);
      };
      await mount("first");
      await act(async () => {
        await auth.login("sample@example.invalid", "fixture");
      });
      assert.equal(selectedAccountID(), account);
      if (asGuest)
        await act(async () => {
          await auth.enterGuest("x".repeat(32), "Guest");
        });
      assert.equal(auth.user.id, asGuest ? guest : account);
      client.setQueryData(
        ["chat-outbox", origin, auth.user.id],
        ["fixture draft"],
      );
      const start = requests.length;
      await act(async () => {
        await auth.logout();
      });
      assert.equal(auth.user, null);
      assert.equal(getAccessToken(), null);
      assert.equal(client.getQueryCache().getAll().length, 0);
      assert.ok(hasLogoutMarker());
      assert.equal(sessionStorage.length, 0);
      assert.doesNotMatch(
        JSON.stringify(localStorage),
        /desktop-session|fixture draft|example.invalid/,
      );
      await focus();
      await mount("restart");
      assert.equal(auth.user, null);
      assert.deepEqual(
        requests.slice(start).map(({ path, body }) => [path, body.userId]),
        (asGuest ? [guest] : [account, account, account]).map((id) => [
          "/api/v1/auth/logout",
          id,
        ]),
      );
      await act(async () => {
        await auth.login("sample@example.invalid", "fixture");
      });
      assert.equal(auth.user.id, account);
      assert.equal(hasLogoutMarker(), false);
    },
  );
}

test("conversation treats names as text, omits credential URLs and does not open a synthetic click", async () => {
  const text = "<b>Sample</b>";
  const link = origin + "/app";
  const message = {
    id: crypto.randomUUID(),
    text: link + " https://user@other.invalid/path",
    senderName: text,
    createdAt: new Date().toISOString(),
    attachments: [{ ...item, filename: text + ".txt", status: "ready" }],
  };
  handle = ({ path }) =>
    path.includes("/messages?")
      ? ok({ items: [message] })
      : loginResponse(false);
  await mount("chat");
  client.setQueryData(["personal-chat", thread, account], {
    pages: [{ items: [message] }],
    pageParams: [undefined],
  });
  await mount("chat", h(ConversationFiles, { conversationId: thread }));
  const tabs = container.querySelectorAll('[role="tab"]');
  await act(() => tabs[1].click());
  assert.equal(
    container.querySelector(".chat-profile-file-copy strong").textContent,
    text + ".txt",
  );
  assert.equal(container.querySelector("b, a"), null);
  await act(() => tabs[2].click());
  assert.ok(container.textContent.includes(text));
  assert.equal(container.querySelector("b"), null);
  assert.deepEqual(
    [...container.querySelectorAll("a")].map((a) => a.href),
    [link],
  );
  let opened = 0;
  window.meetspaceDesktop.openExternal = async () => {
    opened++;
  };
  await act(async () => {
    container.querySelector("a").click();
  });
  assert.equal(opened, 0);
});
