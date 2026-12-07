import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  downloadCloudSyncSnapshot,
  fetchCloudSyncMeta,
  publicCloudSyncConfig,
  readCloudSyncConfig,
  saveCloudSyncConfig,
  uploadCloudSyncSnapshot
} from "./cloud-sync.mjs";

export async function runCloudSyncUpload({
  dataDir,
  appVersion = "",
  scope = "all",
  exportDatabaseBackup,
  getConversationLogs,
  getConversationLogsForExport
} = {}) {
  const config = readCloudSyncConfig(dataDir);
  if (!config.serverUrl || !config.token) {
    throw Object.assign(new Error("尚未配置双岗同步地址或同步口令，请先在「备份还原」页配置。"), { status: 400 });
  }
  const collectLogs = async () => {
    try {
      const list = await getConversationLogs({ days: 30, limit: 200, offset: 0 });
      const ids = (list?.rows || []).map((row) => row.id).filter(Boolean);
      return ids.length ? await getConversationLogsForExport(ids) : [];
    } catch {
      return [];
    }
  };

  if (scope === "db") {
    const sqliteBuffer = await exportDatabaseBackup();
    const result = await uploadCloudSyncSnapshot({
      serverUrl: config.serverUrl,
      token: config.token,
      scope: "db",
      sqliteBuffer,
      version: appVersion
    });
    const updated = saveCloudSyncConfig(dataDir, {
      lastSyncedAt: result.updatedAt || new Date().toISOString(),
      lastAction: "upload-db"
    });
    return { scope: "db", result, config: publicCloudSyncConfig(updated), count: 1 };
  }

  if (scope === "logs") {
    const logs = await collectLogs();
    const result = await uploadCloudSyncSnapshot({
      serverUrl: config.serverUrl,
      token: config.token,
      scope: "logs",
      logs,
      version: appVersion
    });
    const updated = saveCloudSyncConfig(dataDir, {
      lastSyncedAt: result.updatedAt || new Date().toISOString(),
      lastAction: "upload-logs"
    });
    return { scope: "logs", result, config: publicCloudSyncConfig(updated), count: logs.length };
  }

  // scope === "all"：分别上传独立的 db 和 logs 两个槽位，确保双岗两份快照都最新。
  const [sqliteBuffer, logs] = await Promise.all([exportDatabaseBackup(), collectLogs()]);
  const dbRes = await uploadCloudSyncSnapshot({
    serverUrl: config.serverUrl,
    token: config.token,
    scope: "db",
    sqliteBuffer,
    version: appVersion
  });
  const logsRes = await uploadCloudSyncSnapshot({
    serverUrl: config.serverUrl,
    token: config.token,
    scope: "logs",
    logs,
    version: appVersion
  });
  const updated = saveCloudSyncConfig(dataDir, {
    lastSyncedAt: logsRes.updatedAt || dbRes.updatedAt || new Date().toISOString(),
    lastAction: "upload-all"
  });
  return {
    scope: "all",
    result: {
      dbSize: dbRes.dbSize,
      logCount: logsRes.logCount,
      updatedAt: logsRes.updatedAt || dbRes.updatedAt,
      db: dbRes,
      logs: logsRes
    },
    config: publicCloudSyncConfig(updated),
    count: logs.length + 1
  };
}

export async function handleCloudSyncRoutes(req, res, url, {
  dataDir,
  appVersion = "",
  exportDatabaseBackup,
  validateDatabaseBackup,
  restoreDatabaseBackup,
  getConversationLogs,
  getConversationLogsForExport,
  importConversationLogs,
  clearRemoteSessions,
  readBody,
  json
} = {}) {
  if (req.method === "GET" && url.pathname === "/api/admin/cloud-sync/config") {
    const config = readCloudSyncConfig(dataDir);
    await json(res, 200, { ok: true, config: publicCloudSyncConfig(config) });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/cloud-sync/config") {
    try {
      const body = await readBody(req);
      const saved = saveCloudSyncConfig(dataDir, {
        serverUrl: body.serverUrl,
        token: body.token
      });
      await json(res, 200, { ok: true, config: publicCloudSyncConfig(saved) });
    } catch (error) {
      await json(res, error?.status || 400, { ok: false, error: error?.message || "保存同步配置失败" });
    }
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/admin/cloud-sync/meta") {
    try {
      const config = readCloudSyncConfig(dataDir);
      if (!config.serverUrl || !config.token) {
        await json(res, 200, { ok: true, configured: false, remote: { exists: false, db: { exists: false }, logs: { exists: false } } });
        return true;
      }
      const remote = await fetchCloudSyncMeta({ serverUrl: config.serverUrl, token: config.token });
      await json(res, 200, { ok: true, configured: true, remote });
    } catch (error) {
      await json(res, error?.status || 502, { ok: false, error: error?.message || "获取双岗同步状态失败" });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/cloud-sync/upload") {
    try {
      const body = await readBody(req).catch(() => ({}));
      const scope = String(body?.scope || url.searchParams.get("scope") || "all").trim().toLowerCase();
      const uploaded = await runCloudSyncUpload({
        dataDir,
        appVersion,
        scope,
        exportDatabaseBackup,
        getConversationLogs,
        getConversationLogsForExport
      });
      await json(res, 200, {
        ok: true,
        scope: uploaded.scope,
        result: uploaded.result,
        config: uploaded.config
      });
    } catch (error) {
      await json(res, error?.status || 500, { ok: false, error: error?.message || "上传到双岗失败" });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/cloud-sync/pull") {
    try {
      const body = await readBody(req).catch(() => ({}));
      const scope = String(body?.scope || url.searchParams.get("scope") || "db").trim().toLowerCase();
      const config = readCloudSyncConfig(dataDir);
      const downloaded = await downloadCloudSyncSnapshot({
        serverUrl: config.serverUrl,
        token: config.token,
        scope
      });

      let importedLogs = { inserted: 0, skipped: 0 };
      const logsFilePath = join(dataDir, "latest-synced-logs.json");

      if (scope === "logs") {
        if (typeof importConversationLogs === "function" && downloaded.logs.length) {
          importedLogs = await importConversationLogs(downloaded.logs);
        }
        writeFileSync(logsFilePath, JSON.stringify({
          syncedAt: new Date().toISOString(),
          remoteUpdatedAt: downloaded.updatedAt,
          source: downloaded.meta.source,
          version: downloaded.meta.version,
          count: downloaded.logs.length,
          logs: downloaded.logs
        }, null, 2), "utf8");
      } else {
        if (!downloaded.sqliteBuffer?.length) {
          throw Object.assign(new Error("双岗快照不包含数据库内容，请先在源端上传数据库。"), { status: 400 });
        }
        await validateDatabaseBackup(downloaded.sqliteBuffer);
        await restoreDatabaseBackup(downloaded.sqliteBuffer);
        if (typeof clearRemoteSessions === "function") {
          await clearRemoteSessions();
        }
        if (downloaded.logs.length) {
          writeFileSync(logsFilePath, JSON.stringify({
            syncedAt: new Date().toISOString(),
            remoteUpdatedAt: downloaded.updatedAt,
            source: downloaded.meta.source,
            version: downloaded.meta.version,
            count: downloaded.logs.length,
            logs: downloaded.logs
          }, null, 2), "utf8");
        }
      }

      const updated = saveCloudSyncConfig(dataDir, {
        lastSyncedAt: new Date().toISOString(),
        lastAction: `pull-${scope}`
      });
      await json(res, 200, {
        ok: true,
        scope,
        meta: downloaded.meta,
        importedLogs,
        updatedAt: downloaded.updatedAt,
        logsFilePath,
        config: publicCloudSyncConfig(updated)
      });
    } catch (error) {
      await json(res, error?.status || 500, { ok: false, error: error?.message || "从双岗拉取失败" });
    }
    return true;
  }

  return false;
}
