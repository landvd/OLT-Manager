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

export async function handleCloudSyncRoutes(req, res, url, {
  dataDir,
  appVersion = "",
  exportDatabaseBackup,
  validateDatabaseBackup,
  restoreDatabaseBackup,
  getConversationLogs,
  getConversationLogsForExport,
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
        await json(res, 200, { ok: true, configured: false, remote: { exists: false } });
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
      const config = readCloudSyncConfig(dataDir);
      const sqliteBuffer = await exportDatabaseBackup();
      let logs = [];
      try {
        const list = await getConversationLogs({ days: 30, limit: 200, offset: 0 });
        const ids = (list?.rows || []).map((row) => row.id).filter(Boolean);
        if (ids.length) {
          logs = await getConversationLogsForExport(ids);
        }
      } catch {
        logs = [];
      }
      const result = await uploadCloudSyncSnapshot({
        serverUrl: config.serverUrl,
        token: config.token,
        sqliteBuffer,
        logs,
        version: appVersion
      });
      const updated = saveCloudSyncConfig(dataDir, {
        lastSyncedAt: result.updatedAt || new Date().toISOString(),
        lastAction: "upload"
      });
      await json(res, 200, {
        ok: true,
        result,
        config: publicCloudSyncConfig(updated)
      });
    } catch (error) {
      await json(res, error?.status || 500, { ok: false, error: error?.message || "上传数据库与日志到双岗失败" });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/cloud-sync/pull") {
    try {
      const config = readCloudSyncConfig(dataDir);
      const downloaded = await downloadCloudSyncSnapshot({
        serverUrl: config.serverUrl,
        token: config.token
      });
      await validateDatabaseBackup(downloaded.sqliteBuffer);
      await restoreDatabaseBackup(downloaded.sqliteBuffer);
      if (typeof clearRemoteSessions === "function") {
        await clearRemoteSessions();
      }
      const logsFilePath = join(dataDir, "latest-synced-logs.json");
      writeFileSync(logsFilePath, JSON.stringify({
        syncedAt: new Date().toISOString(),
        remoteUpdatedAt: downloaded.updatedAt,
        source: downloaded.meta.source,
        version: downloaded.meta.version,
        count: downloaded.logs.length,
        logs: downloaded.logs
      }, null, 2), "utf8");
      const updated = saveCloudSyncConfig(dataDir, {
        lastSyncedAt: new Date().toISOString(),
        lastAction: "pull"
      });
      await json(res, 200, {
        ok: true,
        meta: downloaded.meta,
        updatedAt: downloaded.updatedAt,
        logsFilePath,
        config: publicCloudSyncConfig(updated)
      });
    } catch (error) {
      await json(res, error?.status || 500, { ok: false, error: error?.message || "从双岗拉取数据库与日志失败" });
    }
    return true;
  }

  return false;
}
