/** XTEINK reader LAN API — browser talks directly to the device. */
export const DEFAULT_HOST = "crosspoint.local";

export class DeviceAPI {
  constructor(host) {
    this.setHost(host);
  }

  /**
   * Set the reader address.
   * Params: host is the reader address. sameReader preserves status for an IP alias.
   * Returns: nothing.
   */
  setHost(host, sameReader = false) {
    const h = (host || DEFAULT_HOST).replace(/^https?:\/\//, "").replace(/\/$/, "");
    this.host = h;
    this.baseUrl = `http://${h}`;
    if (sameReader) return;
    this.apiGeneration = null;
    this.status = null;
  }

  async ping(timeoutMs = 5000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      for (const path of STATUS_PATHS) {
        const res = await fetch(`${this.baseUrl}${path}`, { signal: ctrl.signal });
        if (res.ok) {
          this.status = normalizeStatus(await res.json());
          this.apiGeneration = path === "/api/status" ? "current" : "legacy";
          return true;
        }
        if (res.status !== 404) return false;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  async getStatus() {
    return normalizeStatus(await this._readStatus());
  }

  /**
   * Read device details from the connection status or the legacy endpoint.
   * Params: none.
   * Returns: device name and IP address.
   */
  async getDeviceInfo() {
    const current = this.status ?? await this.getStatus();
    if (current.deviceName || current.ip) {
      return { deviceName: current.deviceName || "XT-EPD", ip: current.ip || "0.0.0.0" };
    }
    const text = await this._text("GET", "/Read_staNameIp");
    const [deviceName, ip] = String(text).trim().split(/\s+/);
    const info = { deviceName: deviceName || "XT-EPD", ip: ip || "0.0.0.0" };
    this.status = { ...current, ...info };
    return info;
  }

  /** Current firmware serves /api/status. Older firmware still serves /status. */
  async _readStatus() {
    try {
      const data = await this._json("GET", "/api/status");
      this.apiGeneration = "current";
      return data;
    } catch (err) {
      if (!isHttpStatus(err, 404)) throw err;
      this.apiGeneration = "legacy";
      return await this._json("GET", "/status");
    }
  }

  async listDir(dir = "/") {
    const normalized = normalizeDir(dir);
    return this._useCurrent(
      async () => {
        const items = await this._json(
          "GET",
          `/api/files?path=${encodeURIComponent(devicePath(normalized))}&_=${Date.now()}`
        );
        return mapFileEntries(items, normalized);
      },
      async () => {
        const items = await this._json(
          "GET",
          `/list?dir=${encodeURIComponent(normalized)}`
        );
        return mapFileEntries(items, normalized);
      }
    );
  }

  async upload(file, destPath, onProgress) {
    const path = destPath.startsWith("/") ? destPath : `/${destPath}`;
    const name = path.split("/").pop();
    return this._useCurrent(
      () => {
        const fd = new FormData();
        fd.append("file", file, name);
        const dir = devicePath(parentDir(path));
        return this._send("POST", `/upload?path=${encodeURIComponent(dir)}`, fd, {
          timeout: 120000,
          onProgress,
        });
      },
      () => {
        const fd = new FormData();
        fd.append("data", file, path);
        return this._send("POST", "/edit", fd, { timeout: 120000, onProgress });
      }
    );
  }

  async delete(path) {
    return this._useCurrent(
      () => {
        const body = `paths=${encodeURIComponent(JSON.stringify([devicePath(path)]))}`;
        return this._send("POST", "/delete", body, {
          contentType: "application/x-www-form-urlencoded",
        });
      },
      () => this._json("DELETE", `/edit?path=${encodeURIComponent(path)}`)
    );
  }

  async rename(src, dest) {
    return this._useCurrent(
      () => this._renameCurrent(src, dest),
      () => this._renameLegacy(src, dest)
    );
  }

  move(src, dest) {
    return this._useCurrent(
      () => this._moveCurrent(src, dest),
      () => this._renameLegacy(src, dest)
    );
  }

  async mkdir(parent, name) {
    const base = parent.endsWith("/") ? parent : `${parent}/`;
    return this._useCurrent(
      () => {
        const fd = new FormData();
        fd.append("name", name);
        fd.append("path", devicePath(base));
        return this._send("POST", "/mkdir", fd);
      },
      () => {
        const fd = new FormData();
        fd.append("path", `${base}${name}/`);
        return this._send("PUT", "/edit", fd);
      }
    );
  }

  _renameCurrent(src, dest) {
    const fd = new FormData();
    fd.append("path", devicePath(src));
    fd.append("name", devicePath(dest).split("/").pop());
    return this._send("POST", "/rename", fd);
  }

  _moveCurrent(src, dest) {
    const fd = new FormData();
    fd.append("path", devicePath(src));
    fd.append("dest", devicePath(parentDir(dest)));
    return this._send("POST", "/move", fd);
  }

  _renameLegacy(src, dest) {
    const fd = new FormData();
    fd.append("path", dest);
    fd.append("src", src);
    return this._send("PUT", "/edit", fd);
  }

  /**
   * Run the current-firmware call. On HTTP 404, remember legacy and run the old call.
   * Params:
   * - currentFn (function): call for CrossPoint
   * - legacyFn (function): call for the older BOFI firmware
   * Returns:
   * - result (any): the successful call
   */
  async _useCurrent(currentFn, legacyFn) {
    if (this.apiGeneration === "legacy") return legacyFn();
    try {
      const result = await currentFn();
      this.apiGeneration = "current";
      return result;
    } catch (err) {
      if (this.apiGeneration === "current" || !isHttpStatus(err, 404)) throw err;
      this.apiGeneration = "legacy";
      return legacyFn();
    }
  }

  async _json(method, path) {
    const text = await this._request(method, path);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async _text(method, path) {
    return this._request(method, path);
  }

  _request(method, path, body = null) {
    return this._send(method, path, body);
  }

  _send(method, path, body = null, { timeout = 10000, onProgress, contentType } = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      if (onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(100);
          resolve(xhr.responseText);
          return;
        }
        const detail = (xhr.responseText || "").trim();
        const err = new Error(
          detail ? `HTTP ${xhr.status}: ${detail}` : `HTTP ${xhr.status}: ${xhr.statusText}`
        );
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => reject(new Error("Network error"));
      xhr.ontimeout = () => reject(new Error("Request timed out"));
      xhr.open(method, `${this.baseUrl}${path}`);
      xhr.timeout = timeout;
      if (contentType) xhr.setRequestHeader("Content-Type", contentType);
      xhr.send(body);
    });
  }
}

const STATUS_PATHS = ["/api/status", "/status"];
const CACHE_KEY = "xtink-device-ip";

function isHttpStatus(err, code) {
  if (err?.status === code) return true;
  return new RegExp(`HTTP ${code}\\b`).test(err?.message || "");
}

/**
 * Strip a trailing slash so the current firmware accepts the path.
 * Params:
 * - path (string)
 * Returns:
 * - path (string): "/" stays "/", "/Novels/" becomes "/Novels"
 */
export function devicePath(path) {
  if (!path || path === "/") return "/";
  return path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * Map a file-list body from either firmware to the UI row shape.
 * Params:
 * - items (array): /api/files or older /list rows
 * - dir (string): folder the list belongs to
 * Returns:
 * - entries (array): name, type, size, path
 */
export function mapFileEntries(items, dir) {
  const normalized = normalizeDir(dir);
  if (!Array.isArray(items)) throw new Error("Invalid list response");
  return items.map((e) => {
    const name = e.name || "";
    const isDir = e.isDirectory === true || e.type === "dir";
    return {
      name,
      type: isDir ? "dir" : "file",
      size: Number(e.size) || 0,
      path: `${normalized}${name}${isDir ? "/" : ""}`,
    };
  });
}

/**
 * Map a reader status body to the fields the UI reads.
 * Params:
 * - data (object): JSON from /api/status, or from older /status
 * Returns:
 * - status (object): fsType, ok, totalBytes, usedBytes, deviceId, deviceName, ip
 */
export function normalizeStatus(data) {
  const raw = data && typeof data === "object" ? data : {};
  const total = Number(raw.totalBytes);
  const used = Number(raw.usedBytes);
  const hasStorage = Number.isFinite(total) && total > 0 &&
    String(raw.usedBytes ?? "").trim() !== "" && used >= 0 && used <= total;
  const serial = raw.serial && raw.serial !== "Not found" ? String(raw.serial) : "";
  return {
    fsType: raw.type || "",
    ok: raw.isOk === "true" || raw.isOk === true || raw.mode === "STA" || raw.mode === "AP",
    totalBytes: hasStorage ? total : null,
    usedBytes: hasStorage ? used : null,
    deviceId: raw.id || serial,
    unsupportedFiles: raw.unsupportedFiles || "",
    version: raw.version || "",
    ip: raw.ip || "",
    deviceName: raw.device || "",
  };
}

export function readIpCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (Date.now() - data.ts > (data.ttl || 3600000)) return null;
    return data;
  } catch {
    return null;
  }
}

export function writeIpCache(ip, deviceName = "") {
  localStorage.setItem(
    CACHE_KEY,
    JSON.stringify({ ip, deviceName, ts: Date.now(), ttl: 3600000 })
  );
}

/** Locale decimal keyboards emit "," — IPs need "." */
export function normalizeHostInput(host) {
  return String(host).replace(/,/g, ".");
}

export function parseIpFromUrl() {
  if (typeof window === "undefined") return null;
  const p = new URLSearchParams(window.location.search);
  if (!p.has("ip")) return null;
  const ip = normalizeHostInput(p.get("ip")?.replace(/^"|"$/g, "").trim() ?? "");
  return ip || null;
}

/**
 * Try the preferred address, saved reader, then remaining local names.
 * Params: api is the reader client. preferred is the address to try first.
 * Returns: the reader IP or its reachable hostname.
 */
export async function resolveHost(api, preferred = parseIpFromUrl()) {
  if (preferred) {
    api.setHost(preferred);
    if (await api.ping(3000)) return preferred;
  }

  const cached = readIpCache();
  if (cached?.ip && cached.ip !== preferred) {
    api.setHost(cached.ip);
    if (await api.ping(2000)) return cached.ip;
  }

  for (const hostname of [DEFAULT_HOST, "e-paper.local"]) {
    if (hostname === cached?.ip || hostname === preferred) continue;
    api.setHost(hostname);
    if (!(await api.ping(5000))) continue;
    try {
      const info = await api.getDeviceInfo();
      if (info.ip && info.ip !== "0.0.0.0") {
        writeIpCache(info.ip, info.deviceName);
        api.setHost(info.ip, true);
        return info.ip;
      }
    } catch {
      /* keep hostname */
    }
    return hostname;
  }

  throw new Error("Could not connect. Enter the address shown on your reader.");
}

export function joinPath(dir, name) {
  const base = dir.endsWith("/") ? dir : `${dir}/`;
  return `${base}${name}`;
}

export function normalizeDir(dir) {
  if (!dir || dir === "/") return "/";
  return dir.endsWith("/") ? dir : `${dir}/`;
}

export function parentDir(path) {
  const p = path.endsWith("/") ? path.slice(0, -1) : path;
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : `${p.slice(0, i)}/`;
}

export function moveDestPath(srcPath, destDir) {
  const isDir = srcPath.endsWith("/");
  const base = isDir ? srcPath.slice(0, -1) : srcPath;
  const name = base.split("/").pop();
  return joinPath(normalizeDir(destDir), name) + (isDir ? "/" : "");
}

/** Returns error message, or null if move is allowed. */
export function moveBlockedReason(src, destDir) {
  const dest = normalizeDir(destDir);
  if (src.endsWith("/") && (dest === src || dest.startsWith(src))) {
    return "Cannot move a folder into itself";
  }
  if (moveDestPath(src, dest) === src) return "Already in this folder";
  if (parentDir(src) === dest) return "Already in this folder";
  return null;
}

export function formatBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${parseFloat((n / 1024 ** i).toFixed(i ? 1 : 0))} ${u[i]}`;
}

/** ponytail: ceiling O(1) path join; upgrade path = add normalize/.. guard if needed */
export function _selfCheck() {
  console.assert(joinPath("/", "a.epub") === "/a.epub");
  console.assert(joinPath("/books", "x") === "/books/x");
  console.assert(moveDestPath("/a.epub", "/books") === "/books/a.epub");
  console.assert(moveDestPath("/foo/", "/bar") === "/bar/foo/");
  console.assert(moveBlockedReason("/foo/", "/foo/bar/") !== null);
  console.assert(formatBytes(1536) === "1.5 KB");
  console.assert(normalizeHostInput("10,0,0,1") === "10.0.0.1");
  console.assert(parseIpFromUrl() === null || typeof parseIpFromUrl() === "string");
  const legacy = normalizeStatus({
    type: "SD",
    isOk: "true",
    totalBytes: "1000",
    usedBytes: "250",
    id: "dev1",
  });
  console.assert(legacy.fsType === "SD" && legacy.ok === true);
  console.assert(legacy.totalBytes === 1000 && legacy.usedBytes === 250);
  console.assert(legacy.deviceId === "dev1");
  const current = normalizeStatus({
    version: "1.0.0",
    ip: "10.10.10.148",
    mode: "STA",
    device: "X4",
    serial: "ABC",
  });
  console.assert(current.ok === true && current.totalBytes === null);
  console.assert(current.deviceId === "ABC" && current.deviceName === "X4");
  console.assert(current.ip === "10.10.10.148");
  console.assert(normalizeStatus({ serial: "Not found", device: "X4" }).deviceId === "");
  console.assert(devicePath("/") === "/" && devicePath("/Novels/") === "/Novels");
  const currentFiles = mapFileEntries(
    [
      { name: "Novels", size: 0, isDirectory: true, isEpub: false },
      { name: "a.epub", size: 12, isDirectory: false, isEpub: true },
    ],
    "/"
  );
  console.assert(currentFiles[0].type === "dir" && currentFiles[0].path === "/Novels/");
  console.assert(currentFiles[1].type === "file" && currentFiles[1].path === "/a.epub");
  const legacyFiles = mapFileEntries([{ name: "b", type: "dir", size: 0 }], "/books/");
  console.assert(legacyFiles[0].path === "/books/b/" && legacyFiles[0].type === "dir");
  console.log("device-api self-check ok");
}
