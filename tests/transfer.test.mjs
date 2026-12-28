import test from "node:test";
import assert from "node:assert/strict";

// Only the controls used by the app. Clicks run the real event handlers.
class Control {
  children = [];
  dataset = {};
  style = {};
  value = "";
  classList = { add() {}, toggle() {} };
  addEventListener() {}
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  querySelector() { return new Control(); }
  showModal() {}
  close() {}
}

const timer = globalThis.setTimeout;
globalThis.setTimeout = (...args) => timer(...args).unref();

const folder = { name: "Books", isDirectory: true };
const book = { name: "one.epub" };
const status = { device: "X4", mode: "STA", ip: "192.0.2.1" };

/**
 * Start the UI with simulated reader responses.
 * Params: reply handles reader requests. ip is the manual address, empty for discovery, or null to keep the default.
 * cachedIp is an optional saved address.
 * Returns: controls and the list of requests.
 */
async function start(reply, ip = status.ip, cachedIp) {
  const controls = new Map();
  const get = (id) => {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id);
  };
  const calls = [];
  async function request(url, body) {
    const { pathname: path, searchParams, hostname } = new URL(url);
    calls.push(path);
    const data = await reply(path, body, searchParams, hostname);
    if (typeof data === "string") return new Response(data);
    return Response.json(data ?? status, { status: data instanceof Error ? 404 : 200 });
  }
  globalThis.document = { body: new Control(), querySelector: get, createElement: () => new Control() };
  let saved;
  globalThis.localStorage = {
    setItem(key, value) { saved = JSON.parse(value); },
    getItem() { return cachedIp && JSON.stringify({ ip: cachedIp, ts: Date.now() }); },
  };
  globalThis.fetch = request;
  globalThis.XMLHttpRequest = class {
    upload = {};
    open(method, url) { this.url = url; }
    async send(body) {
      const response = await request(this.url, body);
      this.status = response.status;
      this.responseText = await response.text();
      this.onload();
    }
  };
  await import(`../js/app.js?test=${crypto.randomUUID()}`);
  if (ip !== null) get("#ip-input").value = ip;
  await get("#connect-btn").onclick();
  assert.equal(document.body.dataset.connected, "yes");
  return { get, calls, saved };
}

test("connect reads current firmware status once", async () => {
  const { calls } = await start(path => path === "/api/files" ? [] : status);
  assert.deepEqual(calls, ["/api/status", "/api/files"]);
});

test("failed navigation keeps the previous folder and its files together", async () => {
  const { get } = await start((path, body, params) => {
    if (path === "/api/files") return params.get("path") === "/" ? [folder] : new Error();
  });
  await get("#file-list").children[0].children[2].onclick();
  assert.equal(get("#breadcrumb").children.length, 1);
  assert.equal(get("#file-list").children[0].dataset.path, "/Books/");
});

test("changing folders during upload keeps both books in the original folder", async () => {
  const destinations = [];
  const { get } = await start(async (path, body, params) => {
    if (path === "/api/files") return params.get("path") === "/" ? [folder] : [];
    if (path === "/upload") {
      destinations.push(params.get("path"));
      if (destinations.length === 1) await get("#file-list").children[0].children[2].onclick();
    }
  });
  const files = ["a.epub", "b.epub"].map(name => new File(["test"], name));
  await get("#file-input").onchange({ target: { files } });
  assert.deepEqual(destinations, ["/", "/"]);
});

test("current firmware blocks folder actions, including mixed selections", async () => {
  const { get } = await start(path => path === "/api/files" ? [folder, book] : status);
  const [dir, file] = get("#file-list").children;
  for (const row of [file, dir]) {
    const check = row.children[0];
    check.checked = true;
    check.onchange();
    assert.equal(get("#move-sel-btn").disabled, row === dir);
  }
  assert.deepEqual(dir.children[4].children.map(btn => btn.textContent), ["Delete"]);
  assert.deepEqual(file.children[4].children.map(btn => btn.textContent), ["Rename", "Move", "Delete"]);
});

test("legacy firmware keeps folder actions and checks each status endpoint once", async () => {
  const { get, calls } = await start(path => {
    if (path === "/api/status") return new Error();
    if (path === "/status") return { isOk: true };
    if (path === "/Read_staNameIp") return "Reader 192.0.2.1";
    if (path === "/list") return [{ name: "Books", type: "dir" }];
  });
  assert.deepEqual(calls, ["/api/status", "/status", "/Read_staNameIp", "/list"]);
  const actions = get("#file-list").children[0].children[4];
  assert.deepEqual(actions.children.map(btn => btn.textContent), ["Rename", "Move", "Delete"]);
});

test("a partial move reports the failure and keeps the failed file selected", async () => {
  let moved = false;
  const { get } = await start((path, body, params) => {
    if (path === "/api/files") {
      if (params.get("path") !== "/") return [];
      return moved ? [folder, book] : [folder, book, { name: "two.epub" }];
    }
    if (path === "/move") {
      if (body.get("path") === "/one.epub") return new Error();
      moved = true;
    }
  });
  for (const row of get("#file-list").children.slice(1)) {
    row.children[0].checked = true;
    row.children[0].onchange();
  }
  await get("#move-sel-btn").onclick();
  await get("#move-folder-list").children[0].onclick();
  await get("#move-here-btn").onclick();
  assert.equal(get("#toast").dataset.kind, "error");
  assert.match(get("#toast").textContent, /1.*failed.*one\.epub/i);
  assert.equal(get("#sel-count").textContent, "1 selected");
  assert.equal(get("#file-list").children[1].children[0].checked, true);
});

test("a slow response cannot replace the last folder opened", async () => {
  const slow = Promise.withResolvers();
  const { get } = await start((path, body, params) => {
    if (path !== "/api/files") return status;
    if (params.get("path") === "/Books") return slow.promise;
    if (params.get("path") === "/Other") return [book];
    return [folder, { name: "Other", isDirectory: true }];
  });
  const [books, other] = get("#file-list").children;
  const first = books.children[2].onclick();
  await other.children[2].onclick();
  slow.resolve([]);
  await first;
  assert.equal(get("#file-list").children[0].dataset.path, "/Other/one.epub");
});

test("a failed destination lookup cannot enable Move here", async () => {
  const { get } = await start((path, body, params) => {
    if (path === "/api/files") return params.get("path") === "/" ? [folder, book] : new Error();
  });
  await get("#file-list").children[1].children[4].children[1].onclick();
  await get("#move-folder-list").children[0].onclick();
  assert.equal(get("#move-here-btn").disabled, true);
});

test("the prefilled reader address is tried before a saved address", async () => {
  const hosts = [];
  const { get, saved } = await start((path, body, params, host) => {
    hosts.push(host);
    return path === "/api/files" ? [] : status;
  }, null, "192.0.2.9");
  assert.equal(get("#ip-input").value, "crosspoint.local");
  assert.equal(hosts[0], "crosspoint.local");
  assert.equal(saved.ip, status.ip);
});

test("an unavailable default address falls back to the saved reader", async () => {
  const hosts = [];
  await start((path, body, params, host) => {
    hosts.push(host);
    if (host === "crosspoint.local") throw new Error("Offline");
    return path === "/api/files" ? [] : status;
  }, null, status.ip);
  assert.deepEqual(hosts, ["crosspoint.local", status.ip, status.ip]);
});

test("discovery tries the saved IP before CrossPoint and uses the reported IP for files", async () => {
  const hosts = [];
  await start((path, body, params, host) => {
    hosts.push(host);
    if (host === "192.0.2.9") throw new Error("Offline");
    return path === "/api/files" ? [] : status;
  }, "", "192.0.2.9");
  assert.deepEqual(hosts, ["192.0.2.9", "crosspoint.local", status.ip]);
});

test("a manual IP takes priority over a cached reader", async () => {
  const hosts = [];
  await start((path, body, params, host) => {
    hosts.push(host);
    return path === "/api/files" ? [] : status;
  }, status.ip, "192.0.2.9");
  assert.deepEqual(hosts, [status.ip, status.ip]);
});

test("automatic discovery reuses the legacy status and reader address", async () => {
  const hosts = [];
  const { calls, get } = await start((path, body, params, host) => {
    hosts.push(host);
    if (host === "crosspoint.local") throw new Error("Offline");
    if (path === "/api/status") return new Error();
    if (path === "/status") return { isOk: true };
    if (path === "/Read_staNameIp") return "Reader 192.0.2.1";
    if (path === "/list") return [];
  }, "");
  assert.deepEqual(hosts, ["crosspoint.local", "e-paper.local", "e-paper.local", "e-paper.local", status.ip]);
  assert.deepEqual(calls, ["/api/status", "/api/status", "/status", "/Read_staNameIp", "/list"]);
  assert.equal(get("#conn-label").textContent, "Reader · 192.0.2.1");
});

test("the reader cannot be switched during a batch upload", async () => {
  const pending = Promise.withResolvers();
  const { get } = await start(path => {
    if (path === "/api/files") return [];
    if (path === "/upload") return pending.promise;
  });
  const files = [new File(["test"], "one.epub")];
  const upload = get("#file-input").onchange({ target: { files } });
  const disabled = get("#connect-btn").disabled;
  pending.resolve({});
  await upload;
  assert.equal(disabled, true);
  assert.equal(get("#connect-btn").disabled, false);
});

test("CrossPoint shows model and firmware without an empty storage meter", async () => {
  const { get } = await start(path => path === "/api/files" ? [] :
    { ...status, version: "2.1.0", serial: "test-reader" });
  assert.equal(get("#storage-info").hidden, true);
  assert.equal(get("#filesystem-info").hidden, true);
  assert.equal(get("#reader-model").textContent, "X4");
  assert.equal(get("#reader-version").textContent, "2.1.0");
  assert.equal(get("#device-id").textContent, "test-reader");
});

test("readers with storage details still show free space and filesystem", async () => {
  const { get } = await start(path => path === "/api/files" ? [] :
    { ...status, totalBytes: "4096", usedBytes: "1024", type: "SD" });
  assert.equal(get("#storage-info").hidden, false);
  assert.equal(get("#storage-text").textContent, "3 KB free of 4 KB");
  assert.equal(get("#storage-bar").style.width, "25%");
  assert.equal(get("#fs-type").textContent, "SD");
  assert.equal(get("#version-info").hidden, true);
  assert.equal(get("#id-info").hidden, true);
});

test("a missing used byte count does not make the card look empty", async () => {
  const { get } = await start(path => path === "/api/files" ? [] :
    { ...status, totalBytes: 4096 });
  assert.equal(get("#storage-info").hidden, true);
});
