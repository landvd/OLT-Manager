import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decryptSyncBundle,
  downloadCloudSyncSnapshot,
  encryptSyncBundle,
  packSyncBundle,
  publicCloudSyncConfig,
  readCloudSyncConfig,
  saveCloudSyncConfig,
  unpackSyncBundle,
  uploadCloudSyncSnapshot
} from "../src/cloud-sync.mjs";

test("云同步打包、AES-256-GCM 加密与解包往返一致，错误口令拒绝解密", () => {
  const sqliteBuffer = Buffer.from("SQLite format 3\0mock-database-content-1234567890", "utf8");
  const logs = [{ id: 101, input: "192.0.2.98 7/5", replyKind: "pon-detail" }];
  const bundle = packSyncBundle({ sqliteBuffer, logs, meta: { version: "1.3.47", source: "win32:TEST" } });
  const encrypted = encryptSyncBundle(bundle, "test-sync-token-1234");

  assert.throws(() => decryptSyncBundle(encrypted, "wrong-token-0000"));

  const decrypted = decryptSyncBundle(encrypted, "test-sync-token-1234");
  const unpacked = unpackSyncBundle(decrypted);
  assert.equal(unpacked.sqliteBuffer.equals(sqliteBuffer), true);
  assert.deepEqual(unpacked.logs, logs);
  assert.equal(unpacked.meta.version, "1.3.47");
  assert.equal(unpacked.meta.source, "win32:TEST");

  // 单独打包 logs 时不夹带数据库字节，单独打包 db 时不夹带日志数组
  const logsOnly = unpackSyncBundle(packSyncBundle({ sqliteBuffer, logs, scope: "logs" }));
  assert.equal(logsOnly.sqliteBuffer.length, 0);
  assert.deepEqual(logsOnly.logs, logs);
  const dbOnly = unpackSyncBundle(packSyncBundle({ sqliteBuffer, logs, scope: "db" }));
  assert.equal(dbOnly.sqliteBuffer.equals(sqliteBuffer), true);
  assert.deepEqual(dbOnly.logs, []);
});

test("云同步配置读写与脱敏、上传与下载 SHA-256 校验正常工作", async () => {
  const dir = mkdtempSync(join(tmpdir(), "olt-cloud-sync-test-"));
  try {
    const saved = saveCloudSyncConfig(dir, {
      serverUrl: "http://192.0.2.6:8089/",
      token: "my-secret-sync-token-9999"
    });
    assert.equal(saved.serverUrl, "http://192.0.2.6:8089");
    const pub = publicCloudSyncConfig(readCloudSyncConfig(dir));
    assert.equal(pub.configured, true);
    assert.equal(pub.maskedToken, "my-s****9999");

    let storedBody = null;
    let storedSha = "";
    const fetchImpl = async (url, init = {}) => {
      assert.equal(init.headers?.Authorization, "Bearer my-secret-sync-token-9999");
      if (url.endsWith("/sync/upload")) {
        storedBody = Buffer.from(init.body);
        storedSha = createHash("sha256").update(storedBody).digest("hex");
        return new Response(JSON.stringify({ ok: true, updatedAt: "2026-12-07T15:00:00Z", sha256: storedSha }), { status: 200 });
      }
      if (url.endsWith("/sync/download")) {
        return new Response(storedBody, {
          status: 200,
          headers: { "x-sync-sha256": storedSha, "x-sync-updated-at": "2026-12-07T15:00:00Z" }
        });
      }
      return new Response("not found", { status: 404 });
    };

    const sqliteBuffer = Buffer.from("SQLite format 3\0hello-world", "utf8");
    const up = await uploadCloudSyncSnapshot({
      serverUrl: saved.serverUrl,
      token: saved.token,
      sqliteBuffer,
      logs: [{ id: 1, input: "测试" }],
      version: "1.3.47",
      fetchImpl
    });
    assert.equal(up.ok, true);

    const down = await downloadCloudSyncSnapshot({
      serverUrl: saved.serverUrl,
      token: saved.token,
      fetchImpl
    });
    assert.equal(down.sqliteBuffer.equals(sqliteBuffer), true);
    assert.equal(down.logs.length, 1);
    assert.equal(down.updatedAt, "2026-12-07T15:00:00Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
