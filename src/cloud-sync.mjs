import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  createEncryptedBackupContainer,
  decryptEncryptedBackupContainer
} from "./database-backup-container.mjs";

const BUNDLE_MAGIC = Buffer.from("OLTS", "ascii");
const CONFIG_FILE_NAME = "cloud-sync-config.json";
const DEFAULT_SYNC_URL = "";

function normalizeServerUrl(value) {
  const raw = String(value || "").trim().replace(/\/+$/u, "");
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error("同步服务器地址格式不正确，请填写完整的 http:// 或 https:// 地址。"), { status: 400 });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw Object.assign(new Error("同步服务器地址仅支持 http:// 或 https://。"), { status: 400 });
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/u, "");
}

function maskToken(token) {
  const value = String(token || "").trim();
  if (!value) return "";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

function readHomeFallbackSecret() {
  try {
    const file = join(homedir(), ".config", "olt-manager", "sync-secret.json");
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, "utf8"));
    return {
      serverUrl: String(data.serverUrl || data.lanUrl || DEFAULT_SYNC_URL).trim(),
      token: String(data.token || "").trim()
    };
  } catch {
    return null;
  }
}

export function readCloudSyncConfig(dataDir) {
  const file = join(dataDir, CONFIG_FILE_NAME);
  let stored = {};
  if (existsSync(file)) {
    try {
      stored = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch {
      stored = {};
    }
  }
  const fallback = !stored.token ? readHomeFallbackSecret() : null;
  const serverUrl = String(stored.serverUrl || fallback?.serverUrl || DEFAULT_SYNC_URL).trim();
  const token = String(stored.token || fallback?.token || "").trim();
  return {
    serverUrl,
    token,
    lastSyncedAt: String(stored.lastSyncedAt || ""),
    lastAction: String(stored.lastAction || "")
  };
}

export function publicCloudSyncConfig(config = {}) {
  const token = String(config.token || "").trim();
  return {
    serverUrl: String(config.serverUrl || DEFAULT_SYNC_URL),
    hasToken: Boolean(token),
    maskedToken: maskToken(token),
    configured: Boolean(config.serverUrl && token),
    lastSyncedAt: String(config.lastSyncedAt || ""),
    lastAction: String(config.lastAction || "")
  };
}

export function saveCloudSyncConfig(dataDir, patch = {}) {
  mkdirSync(dataDir, { recursive: true });
  const current = readCloudSyncConfig(dataDir);
  const nextUrl = patch.serverUrl !== undefined
    ? (String(patch.serverUrl).trim() ? normalizeServerUrl(patch.serverUrl) : "")
    : current.serverUrl;
  const nextToken = patch.token !== undefined && String(patch.token).trim()
    ? String(patch.token).trim()
    : current.token;
  const next = {
    serverUrl: nextUrl || DEFAULT_SYNC_URL,
    token: nextToken,
    lastSyncedAt: patch.lastSyncedAt !== undefined ? String(patch.lastSyncedAt || "") : current.lastSyncedAt,
    lastAction: patch.lastAction !== undefined ? String(patch.lastAction || "") : current.lastAction
  };
  writeFileSync(join(dataDir, CONFIG_FILE_NAME), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

const VALID_SCOPES = new Set(["db", "logs", "all"]);

function normalizeScope(scope, fallback = "all") {
  const value = String(scope || fallback).trim().toLowerCase();
  if (!VALID_SCOPES.has(value)) {
    throw Object.assign(new Error("同步范围无效，仅支持 db、logs 或 all。"), { status: 400 });
  }
  return value;
}

export function packSyncBundle({ sqliteBuffer = Buffer.alloc(0), logs = [], meta = {}, scope = "all" } = {}) {
  const safeScope = normalizeScope(scope, "all");
  const dbBuf = safeScope === "logs"
    ? Buffer.alloc(0)
    : (Buffer.isBuffer(sqliteBuffer) ? sqliteBuffer : Buffer.from(sqliteBuffer || []));
  const logList = safeScope === "db" ? [] : (Array.isArray(logs) ? logs : []);
  const headerPayload = {
    format: "olt-manager/cloud-sync/v1",
    scope: safeScope,
    exportedAt: new Date().toISOString(),
    source: meta.source || `${process.platform}:${hostname()}`,
    version: String(meta.version || ""),
    dbSize: dbBuf.length,
    logCount: logList.length,
    logs: logList
  };
  const headerBytes = Buffer.from(JSON.stringify(headerPayload), "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBytes.length, 0);
  const raw = Buffer.concat([BUNDLE_MAGIC, lenBuf, headerBytes, dbBuf]);
  return gzipSync(raw, { level: 6 });
}

export function unpackSyncBundle(compressedBuffer) {
  const raw = gunzipSync(Buffer.isBuffer(compressedBuffer) ? compressedBuffer : Buffer.from(compressedBuffer || []));
  if (raw.length < 8 || !raw.subarray(0, 4).equals(BUNDLE_MAGIC)) {
    throw new Error("同步包格式无效（缺少魔数）。");
  }
  const headerLength = raw.readUInt32BE(4);
  if (8 + headerLength > raw.length) {
    throw new Error("同步包头长度异常。");
  }
  const header = JSON.parse(raw.subarray(8, 8 + headerLength).toString("utf8"));
  const sqliteBuffer = raw.subarray(8 + headerLength);
  return {
    meta: {
      scope: header.scope || "all",
      exportedAt: header.exportedAt || "",
      source: header.source || "",
      version: header.version || "",
      dbSize: Number(header.dbSize || sqliteBuffer.length),
      logCount: Number(header.logCount || (Array.isArray(header.logs) ? header.logs.length : 0))
    },
    logs: Array.isArray(header.logs) ? header.logs : [],
    sqliteBuffer
  };
}

export function encryptSyncBundle(bundleBuffer, token) {
  const key = String(token || "").trim();
  if (key.length < 8) {
    throw Object.assign(new Error("同步口令至少需要 8 位字符。"), { status: 400 });
  }
  return createEncryptedBackupContainer(bundleBuffer, key, { purpose: "cloud-sync-v1" });
}

export function decryptSyncBundle(encryptedBuffer, token) {
  const key = String(token || "").trim();
  if (!key) {
    throw Object.assign(new Error("未配置同步口令。"), { status: 400 });
  }
  return decryptEncryptedBackupContainer(encryptedBuffer, key);
}

async function parseRemoteJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: text || `HTTP ${response.status}` };
  }
}

export async function fetchCloudSyncMeta({ serverUrl, token, fetchImpl = fetch } = {}) {
  const baseUrl = normalizeServerUrl(serverUrl);
  const authToken = String(token || "").trim();
  if (!baseUrl || !authToken) {
    throw Object.assign(new Error("请先填写同步服务器地址和同步口令。"), { status: 400 });
  }
  const response = await fetchImpl(`${baseUrl}/sync/meta`, {
    method: "GET",
    headers: { Authorization: `Bearer ${authToken}` },
    signal: AbortSignal.timeout(15000)
  });
  const data = await parseRemoteJson(response);
  if (response.status === 401) throw Object.assign(new Error("同步口令不正确，服务器拒绝访问。"), { status: 401 });
  if (!response.ok) throw Object.assign(new Error(data.error || `查询双岗同步状态失败（HTTP ${response.status}）`), { status: response.status });
  return data;
}

export async function uploadCloudSyncSnapshot({
  serverUrl,
  token,
  scope = "all",
  sqliteBuffer = Buffer.alloc(0),
  logs = [],
  version = "",
  source = `${process.platform}:${hostname()}`,
  fetchImpl = fetch
} = {}) {
  const baseUrl = normalizeServerUrl(serverUrl);
  const authToken = String(token || "").trim();
  const safeScope = normalizeScope(scope, "all");
  if (!baseUrl || !authToken) {
    throw Object.assign(new Error("请先填写同步服务器地址和同步口令。"), { status: 400 });
  }
  const dbSize = safeScope === "logs" ? 0 : sqliteBuffer.length;
  const logCount = safeScope === "db" ? 0 : (Array.isArray(logs) ? logs.length : 0);
  const bundle = packSyncBundle({ sqliteBuffer, logs, scope: safeScope, meta: { version, source } });
  const encrypted = encryptSyncBundle(bundle, authToken);
  const query = safeScope === "all" ? "" : `?scope=${encodeURIComponent(safeScope)}`;
  const response = await fetchImpl(`${baseUrl}/sync/upload${query}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/octet-stream",
      "X-Sync-Source": String(source).slice(0, 80),
      "X-Sync-Version": String(version).slice(0, 32),
      "X-Sync-Db-Size": String(dbSize),
      "X-Sync-Log-Count": String(logCount)
    },
    body: encrypted,
    signal: AbortSignal.timeout(120000)
  });
  const data = await parseRemoteJson(response);
  if (response.status === 401) throw Object.assign(new Error("同步口令不正确，上传被拒绝。"), { status: 401 });
  if (!response.ok) throw Object.assign(new Error(data.error || `上传失败（HTTP ${response.status}）`), { status: response.status });
  return {
    ...data,
    scope: safeScope,
    encryptedSize: encrypted.length,
    dbSize,
    logCount
  };
}

export async function downloadCloudSyncSnapshot({ serverUrl, token, scope = "all", fallbackToAll = true, fetchImpl = fetch } = {}) {
  const baseUrl = normalizeServerUrl(serverUrl);
  const authToken = String(token || "").trim();
  const safeScope = normalizeScope(scope, "all");
  if (!baseUrl || !authToken) {
    throw Object.assign(new Error("请先填写同步服务器地址和同步口令。"), { status: 400 });
  }
  const query = safeScope === "all" ? "" : `?scope=${encodeURIComponent(safeScope)}`;
  let response = await fetchImpl(`${baseUrl}/sync/download${query}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${authToken}` },
    signal: AbortSignal.timeout(120000)
  });
  // 兼容：若请求单独 db/logs 槽位尚无文件，可回退到旧版合并包 latest.enc
  if (response.status === 404 && safeScope !== "all" && fallbackToAll) {
    response = await fetchImpl(`${baseUrl}/sync/download`, {
      method: "GET",
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(120000)
    });
  }
  if (response.status === 401) throw Object.assign(new Error("同步口令不正确，下载被拒绝。"), { status: 401 });
  if (response.status === 404) throw Object.assign(new Error("双岗服务器上还没有已上传的同步快照。"), { status: 404 });
  if (!response.ok) {
    const data = await parseRemoteJson(response);
    throw Object.assign(new Error(data.error || `下载失败（HTTP ${response.status}）`), { status: response.status });
  }
  const encrypted = Buffer.from(await response.arrayBuffer());
  const expectedSha = String(response.headers.get("x-sync-sha256") || "").trim().toLowerCase();
  if (expectedSha) {
    const actualSha = createHash("sha256").update(encrypted).digest("hex");
    if (actualSha !== expectedSha) {
      throw new Error("同步包下载校验失败（SHA-256 不一致），请重试。");
    }
  }
  const decrypted = decryptSyncBundle(encrypted, authToken);
  const unpacked = unpackSyncBundle(decrypted);
  return {
    ...unpacked,
    updatedAt: response.headers.get("x-sync-updated-at") || unpacked.meta.exportedAt || "",
    encryptedSize: encrypted.length
  };
}
