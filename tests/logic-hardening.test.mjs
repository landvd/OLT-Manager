import test from "node:test";
import assert from "node:assert/strict";
import { createFeishuQueryApplication } from "../src/feishu/application.mjs";
import { emptyFeishuState } from "../src/feishu/state.mjs";
import { createEditRequestService } from "../src/edit-request-service.mjs";
import { handleEditRequestRoutes } from "../src/edit-request-routes.mjs";
import { collectOltRowsByPon, createOpticalBaselineScheduler } from "../src/optical-baseline-scheduler.mjs";
import { createRecentInstallSync } from "../src/recent-install-sync.mjs";
import { normalizeSoil } from "../src/quota/quota-calc.mjs";

test("飞书：appendAudit 写审计时保留并发修改的新配置，停用时未 @ 群消息直接忽略", async () => {
  let stored = { ...emptyFeishuState(), enabled: true, app: { appId: "cli_a", credentialReference: "ref" } };
  const stateStore = {
    async read() { return structuredClone(stored); },
    async write(next) { stored = structuredClone(next); }
  };
  const sent = [];
  const app = createFeishuQueryApplication({
    stateStore,
    gateway: {
      async listOlts() {
        // 模拟长查询期间管理员修改了配置
        stored = { ...stored, app: { appId: "cli_updated", credentialReference: "ref_new" } };
        return [{ oltId: "olt-1", name: "OLT 1", enabled: true }];
      },
      async queryUsers() { return { authorizedCount: 0, candidates: [] }; },
      async queryPons() { return { authorizedCount: 0, candidates: [] }; }
    },
    interpret: async () => ({ type: "query", intent: "find_by_name", value: "张三", version: "feishu-language-v1" }),
    send: async (chatId, reply) => { sent.push({ chatId, reply }); }
  });

  await app.handleMessage({
    eventId: "evt-audit-1",
    kind: "direct",
    chatId: "chat-1",
    openId: "ou_1",
    text: "查张三",
    verifiedByTransport: true
  });
  assert.equal(stored.app.appId, "cli_updated");
  assert.equal(stored.auditArchive.length, 1);

  stored = { ...stored, enabled: false };
  const ignored = await app.handleMessage({
    eventId: "evt-group-disabled",
    kind: "group",
    mentioned: false,
    chatId: "chat-g",
    openId: "ou_2",
    text: "群里随便聊",
    verifiedByTransport: true
  });
  assert.deepEqual(ignored, { ignored: true });
  assert.equal(stored.auditArchive.length, 1);
});

test("审批并发防重 + 桌面审批已处理返回 409 并通知外勤", async () => {
  let applyCount = 0;
  let status = "pending";
  const reqRecord = {
    id: 7,
    token: "tok-concurrent",
    kind: "place",
    oltIp: "192.0.2.1",
    oltName: "OLT 1",
    chassis: "1",
    board: "1",
    pon: "1",
    onuId: "2",
    loid: "LOID-1",
    username: "张三",
    previousValue: "旧村",
    proposedValue: "新村",
    requesterChatId: "chat-req-1",
    status: "pending"
  };
  let ensureCalls = 0;
  const service = createEditRequestService({
    getEditApprover: async () => ({ openId: "ou_admin", name: "管理员" }),
    getEditRequest: async () => ({ ...reqRecord, status }),
    getKnownPlaces: async () => [{ village: "新村", villageGroup: "", community: "" }],
    getOnuPlace: async () => ({ village: "旧村", villageGroup: "", community: "" }),
    savePlaceOverride: async () => {
      applyCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    ensurePlaceAssignments: async () => {
      ensureCalls += 1;
      if (ensureCalls > 1) throw new Error("db busy");
    },
    decideEditRequest: async ({ status: nextStatus, finalValue, result }) => {
      if (status !== "pending") return null;
      status = nextStatus;
      return { ...reqRecord, status, finalValue, result };
    }
  });

  const [first, second] = await Promise.all([
    service.decide({ id: 7, approve: true, fromDesktop: true }),
    service.decide({ id: 7, approve: true, fromDesktop: true })
  ]);
  assert.equal(applyCount, 1);
  assert.deepEqual([first.status, second.status].sort(), ["already", "approved"]);

  const notices = [];
  const responses = [];
  const json = async (_res, statusCode, payload) => { responses.push({ statusCode, payload }); };
  const routeDeps = {
    getEditApprover: async () => null,
    saveEditApprover: async () => null,
    getFeishuKnownUsers: async () => [],
    getEditRequests: async () => [],
    decideEditRequest: async ({ id }) => (id === 8
      ? { status: "approved", request: { ...reqRecord, id: 8, status: "approved" }, message: "已修改" }
      : { status: "already", request: { ...reqRecord, status: "approved" }, message: "这条申请已经处理过了。" }),
    notifyRequester: async (req) => { notices.push(req.requesterChatId); },
    readBody: async () => ({ approve: true }),
    json
  };

  await handleEditRequestRoutes({ method: "POST" }, {}, new URL("http://127.0.0.1/api/feishu/edit-requests/8/decide"), routeDeps);
  assert.equal(responses[0].statusCode, 200);
  assert.deepEqual(notices, ["chat-req-1"]);

  await handleEditRequestRoutes({ method: "POST" }, {}, new URL("http://127.0.0.1/api/feishu/edit-requests/7/decide"), routeDeps);
  assert.equal(responses[1].statusCode, 409);
  assert.equal(responses[1].payload.ok, false);
});

test("夜间光功率：单口按机框过滤，部分口失败时任务状态记为 partial", async () => {
  const collected = await collectOltRowsByPon({
    pons: [{ chassis: "1", board: "2", pon: "3", hasUsers: true }],
    readPon: async () => [
      { chassis: "1", board: "2", pon: "3", onuId: "1", rxPower: "-20" },
      { chassis: "2", board: "2", pon: "3", onuId: "9", rxPower: "-21" }
    ]
  });
  assert.deepEqual(collected.rows.map((r) => `${r.chassis}:${r.onuId}`), ["1:1"]);

  let finished = null;
  const scheduler = createOpticalBaselineScheduler({
    getSettings: async () => ({ enabled: true, runHour: 2 }),
    getOlts: async () => [{ id: "olt-1", name: "OLT 1", enabled: true }],
    readOltRows: async () => ({ rows: [{ chassis: "1", board: "1", pon: "1", onuId: "1" }], ponCount: 2, failedPons: 1, missingWithUsers: ["1/1/2"], fallbackPons: [] }),
    recordSamples: async ({ rows }) => ({ count: rows.length }),
    beginRun: async () => 1,
    finishRun: async (payload) => { finished = payload; },
    getRuns: async () => []
  });
  const outcome = await scheduler.runNow({ trigger: "manual" });
  assert.equal(outcome.status, "partial");
  assert.equal(finished.status, "partial");
});

test("当天装机同步：失败只触发短防抖，不锁死 2 分钟冷却", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00");
  let attempts = 0;
  const sync = createRecentInstallSync({
    minIntervalMs: 120_000,
    now: () => new Date(clock),
    readRecentChanges: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("network blip");
      return { rows: [], skipped: 0 };
    },
    saveRecentInstalls: async () => ({ newCount: 0 })
  });

  await assert.rejects(() => sync.syncToday({ trigger: "feishu" }), /network blip/);
  assert.equal(sync.canFetch(), false);
  // 11 秒后即可重试（不用等 120 秒）
  clock += 11_000;
  assert.equal(sync.canFetch(), true);
  const ok = await sync.syncToday({ trigger: "feishu" });
  assert.equal(ok.status, "success");
  // 成功后恢复 120 秒冷却
  clock += 30_000;
  assert.equal(sync.canFetch(), false);
});

test("管道土质比例：前四项超过 100% 时等比归一化为 1，坚石为 0", () => {
  const ratios = normalizeSoil({ 普通土: 0.6, 砂砾土: 0.6 });
  assert.equal(ratios.普通土, 0.5);
  assert.equal(ratios.砂砾土, 0.5);
  assert.equal(ratios.坚石, 0);
  const sum = ratios.普通土 + ratios.硬土 + ratios.砂砾土 + ratios.软石 + ratios.坚石;
  assert.equal(sum, 1);
});
