import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "olt-manager-history-merge-"));
process.env.OLT_MANAGER_DATA_DIR = tempDir;

const { initDb, getOnuStatusHistory, recordOnuStatusHistory, recordOpticalNightlySamples } = await import("../src/db.mjs");

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

test("getOnuStatusHistory 合并夜间自动采集的光功率样本并按时间降序排列", async () => {
  await initDb();
  const oltId = "olt-test-1";
  await recordOpticalNightlySamples({
    oltId,
    sampleDate: "2026-12-01",
    sampledAt: "2026-12-01T02:00:00.000Z",
    rows: [{ chassis: "1", board: "2", pon: "3", onuId: "10", phase: "online", rxPower: "-20.15 dBm" }]
  });
  await recordOpticalNightlySamples({
    oltId,
    sampleDate: "2026-12-02",
    sampledAt: "2026-12-02T02:00:00.000Z",
    rows: [{ chassis: "1", board: "2", pon: "3", onuId: "10", phase: "online", rxPower: "-21.40 dBm" }]
  });

  // 没有任何手工查询历史时，也能直接拿到夜间自动采集的 2 次样本
  const nightlyOnly = await getOnuStatusHistory({ oltId, chassis: "1", board: "2", pon: "3", onuId: "10" });
  assert.equal(nightlyOnly.length, 2);
  assert.equal(nightlyOnly[0].rxPower, "-21.40 dBm");
  assert.equal(nightlyOnly[1].rxPower, "-20.15 dBm");

  // 叠加一次实时查询记录后，能与夜间样本合并且按时间倒序排在最新位置
  await recordOnuStatusHistory({
    oltId,
    oltIp: "192.0.2.10",
    rows: [{
      chassis: "1",
      board: "2",
      pon: "3",
      onuId: "10",
      serial: "ZTEG12345678",
      phase: "online",
      rxPower: "-21.85 dBm",
      distance: "1200m"
    }]
  });
  const merged = await getOnuStatusHistory({ oltId, chassis: "1", board: "2", pon: "3", onuId: "10" });
  assert.equal(merged.length, 3);
  assert.equal(merged[0].serial, "ZTEG12345678");
  assert.equal(merged[0].rxPower, "-21.85 dBm");
  assert.equal(merged[1].rxPower, "-21.40 dBm");
  assert.equal(merged[2].rxPower, "-20.15 dBm");
});
