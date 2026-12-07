#!/usr/bin/env node
/**
 * AI / 本机命令行一键从双岗服务器拉取最新加密同步包并解密出飞书对话日志 JSON。
 * 默认读取 ~/.config/olt-manager/sync-secret.json，优先走局域网地址。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { downloadCloudSyncSnapshot } from "../src/cloud-sync.mjs";

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outPath = outIndex >= 0 && args[outIndex + 1]
  ? args[outIndex + 1]
  : "/tmp/shuanggang-latest-logs.json";

const secretPath = join(homedir(), ".config", "olt-manager", "sync-secret.json");
const cfg = JSON.parse(readFileSync(secretPath, "utf8"));
const urls = [cfg.lanUrl, cfg.serverUrl].filter(Boolean);

let snapshot = null;
let lastError = null;
for (const url of urls) {
  try {
    // 优先拉取轻量日志槽位（scope=logs），如尚无独立日志包则自动回退到合并包
    snapshot = await downloadCloudSyncSnapshot({ serverUrl: url, token: cfg.token, scope: "logs", fallbackToAll: true });
    console.log(`已从 ${url} 拉取并解密最新日志包（上传时间：${snapshot.updatedAt}，来源：${snapshot.meta.source || "-"}，版本：${snapshot.meta.version || "-"}）`);
    break;
  } catch (error) {
    lastError = error;
  }
}
if (!snapshot) {
  console.error("拉取失败：", lastError?.message || lastError);
  process.exit(1);
}

writeFileSync(outPath, JSON.stringify({
  exportedAt: snapshot.updatedAt || new Date().toISOString(),
  source: snapshot.meta.source,
  version: snapshot.meta.version,
  count: snapshot.logs.length,
  logs: snapshot.logs
}, null, 2), "utf8");

console.log(`对话日志已写入：${outPath}（共 ${snapshot.logs.length} 条，数据库体积 ${(snapshot.meta.dbSize / 1024 / 1024).toFixed(2)} MB）`);
for (const log of snapshot.logs.slice(-15)) {
  console.log(`  [#${log.id}] ${log.occurredAt} | ${log.channel} | ${log.durationMs || 0}ms | ${JSON.stringify(log.input)} -> ${log.replyKind || "-"}`);
}
