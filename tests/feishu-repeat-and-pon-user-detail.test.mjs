import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createFeishuQueryApplication, REPEAT_LAST_MENU_KEY } from "../src/feishu/application.mjs";
import { emptyFeishuState } from "../src/feishu/state.mjs";
import { createInProcessFeishuGateway } from "../src/feishu/gateway-contract.mjs";
import { createOltDataGateway } from "../src/olt-data-gateway.mjs";
import { handleEditRequestRoutes } from "../src/edit-request-routes.mjs";
import { createEditRequestService } from "../src/edit-request-service.mjs";

const require = createRequire(import.meta.url);
const { renderReply } = require("../src/feishu/production-runtime.cjs");

function makeGateway() {
  const olts = [{ id: "olt-a", name: "OLT-A", host: "192.0.2.1", vendor: "zte", model: "C300", enabled: true }];
  const users = [
    {
      oltIp: "192.0.2.1",
      onuIndex: "1/7/8:1",
      username: "张三",
      userPhone: "13800001111",
      installationAddress: "厚街村北路1号",
      loid: "LOID0001",
      mac: "00:11:22:33:44:55",
      village: "厚街村",
      syncedAt: "2026-12-03T08:00:00.000Z"
    }
  ];
  const ponPorts = [
    { oltIp: "192.0.2.1", chassis: "1", board: "7", pon: "8", address: "厚街北光交箱" }
  ];
  const raw = createOltDataGateway({
    getOlts: async () => olts,
    getUsers: async () => users,
    getPonPorts: async () => ponPorts,
    getDatasetRevision: async () => "dataset:rev-1",
    listOnus: async () => [
      { chassis: "1", board: "7", pon: "8", onuId: "1", phase: "online", rxPower: "-19.50 dBm", distance: "500 m", serial: "ZTEG00000001", name: "张三" },
      { chassis: "1", board: "7", pon: "8", onuId: "2", phase: "offline", rxPower: "unknown", distance: "0 m", serial: "ZTEG00000002", name: "" }
    ]
  });
  return createInProcessFeishuGateway({ gateway: raw });
}

function makeStateStore() {
  let value = { ...emptyFeishuState(), enabled: true };
  return { async read() { return structuredClone(value); }, async write(next) { value = structuredClone(next); } };
}

const dummyInterpret = async () => ({ status: "clarify", question: "" });

test("菜单“重复上次”：无历史时提示，有单聊记录时一键重放上次查询", async () => {
  const gateway = makeGateway();
  const sent = [];
  const app = createFeishuQueryApplication({
    gateway,
    interpret: dummyInterpret,
    stateStore: makeStateStore(),
    send: async (chatId, reply, options = {}) => { sent.push({ chatId, reply, options }); }
  });

  // 从未发过消息时点菜单：给出友好提示
  const emptyReply = await app.handleMenu({ eventId: "menu-1", openId: "ou-1", eventKey: REPEAT_LAST_MENU_KEY });
  assert.equal(emptyReply.kind, "clarification");
  assert.match(emptyReply.message, /还没有记录到你上一次发送的内容/);

  // 单聊发一条查询
  sent.length = 0;
  const first = await app.handleMessage({
    eventId: "msg-1", kind: "direct", openId: "ou-1", chatId: "oc-direct-1", text: "张三", verifiedByTransport: true
  });
  assert.equal(first.kind, "onu-detail");
  assert.equal(first.candidate.name, "张三");

  // 点“重复上次”菜单：先发即时提示，再自动重放“张三”到单聊
  sent.length = 0;
  const repeated = await app.handleMenu({ eventId: "menu-2", openId: "ou-1", eventKey: REPEAT_LAST_MENU_KEY });
  assert.equal(sent[0].reply.kind, "repeat-last-loading");
  assert.match(sent[0].reply.message, /正在重复上次查询：张三/);
  assert.equal(repeated.kind, "onu-detail");
  assert.equal(repeated.candidate.name, "张三");
  assert.equal(sent.at(-1).chatId, "oc-direct-1");
});

test("整口状态大盘下拉选择用户直接查看 ONU 详情（经白名单网关投影）", async () => {
  const gateway = makeGateway();
  const sent = [];
  const app = createFeishuQueryApplication({
    gateway,
    interpret: dummyInterpret,
    stateStore: makeStateStore(),
    send: async (chatId, reply, options = {}) => { sent.push({ chatId, reply, options }); }
  });

  // 先查整口状态
  const ponReply = await app.handleMessage({
    eventId: "msg-pon-1", kind: "direct", openId: "ou-1", chatId: "oc-direct-1", text: "192.0.2.1 7/8", verifiedByTransport: true
  });
  assert.equal(ponReply.kind, "pon-detail");
  assert.ok(ponReply.sorting?.token);

  // 从下拉框选择 ONU 1（已关联用户张三）查看详情
  sent.length = 0;
  const userDetail = await app.handleCallback({
    eventId: "cb-onu-1",
    kind: "callback",
    openId: "ou-1",
    chatId: "oc-direct-1",
    binding: { token: ponReply.sorting.token, index: 0, action: "pon-onu-detail", expiresAt: ponReply.sorting.expiresAt },
    formValue: { onuId: "1" },
    verifiedByTransport: true
  });
  assert.equal(userDetail.kind, "onu-detail");
  assert.equal(userDetail.candidate.name, "张三");
  assert.equal(userDetail.candidate.phone, "13800001111");
  assert.equal(userDetail.candidate.loid, "LOID0001");
  assert.equal(userDetail.candidate.place, "厚街村");
  assert.equal(userDetail.detail.status.rxPower, "-19.50 dBm");
  // 发送新卡片，不替换整口大盘
  assert.equal(sent.at(-1).options.replaceOriginal, undefined);

  // 点“重复上次”菜单：先发即时提示，再重查刚才在整口大盘里选中的用户张三的实时详情
  sent.length = 0;
  const repeatedDetail = await app.handleMenu({ eventId: "menu-repeat-onu-1", openId: "ou-1", eventKey: REPEAT_LAST_MENU_KEY });
  assert.equal(sent[0].reply.kind, "repeat-last-loading");
  assert.match(sent[0].reply.message, /正在重复上次查询：张三（ONU 1）/);
  assert.equal(repeatedDetail.kind, "onu-detail");
  assert.equal(repeatedDetail.candidate.name, "张三");
  assert.equal(repeatedDetail.candidate.loid, "LOID0001");
  assert.equal(sent.at(-1).chatId, "oc-direct-1");

  // 从下拉框选择 ONU 2（未关联用户）也能查看设备状态
  sent.length = 0;
  const unlinked = await app.handleCallback({
    eventId: "cb-onu-2",
    kind: "callback",
    openId: "ou-1",
    chatId: "oc-direct-1",
    binding: { token: ponReply.sorting.token, index: 0, action: "pon-onu-detail", expiresAt: ponReply.sorting.expiresAt },
    formValue: { onuId: "2" },
    verifiedByTransport: true
  });
  assert.equal(unlinked.kind, "onu-detail");
  assert.equal(unlinked.candidate.onu.onuId, "2");
  assert.equal(unlinked.detail.status.phase, "offline");
});

test("群聊中从整口大盘点开用户详情，不污染单聊 directChatId", async () => {
  const gateway = makeGateway();
  const sent = [];
  const app = createFeishuQueryApplication({
    gateway,
    interpret: dummyInterpret,
    stateStore: makeStateStore(),
    send: async (chatId, reply, options = {}) => { sent.push({ chatId, reply, options }); }
  });
  await app.handleMessage({
    eventId: "msg-direct-init", kind: "direct", openId: "ou-2", chatId: "oc-direct-2", text: "张三", verifiedByTransport: true
  });
  const groupPon = await app.handleMessage({
    eventId: "msg-group-pon", kind: "group", mentioned: true, openId: "ou-2", chatId: "oc-group-99", text: "192.0.2.1 7/8", verifiedByTransport: true
  });
  assert.equal(groupPon.kind, "pon-detail");
  await app.handleCallback({
    eventId: "cb-group-onu-1", kind: "callback", openId: "ou-2", chatId: "oc-group-99",
    binding: { token: groupPon.sorting.token, index: 0, action: "pon-onu-detail", expiresAt: groupPon.sorting.expiresAt },
    formValue: { onuId: "1" }, verifiedByTransport: true
  });
  sent.length = 0;
  const repeatAfterGroup = await app.handleMenu({ eventId: "menu-repeat-after-group", openId: "ou-2", eventKey: REPEAT_LAST_MENU_KEY });
  assert.equal(repeatAfterGroup.kind, "onu-detail");
  assert.equal(sent.at(-1).chatId, "oc-direct-2");
});

test("桌面端资料修改审批接口：支持同意（可改值）与驳回", async () => {
  const requests = [
    {
      id: 1, token: "tok-1", kind: "row-place", status: "pending",
      oltIp: "192.0.2.1", oltName: "OLT-A", chassis: "1", board: "6", pon: "5",
      rowAddress: "尚都", previousValue: "双岗村/尚都小区", proposedValue: "环岗村/尚都小区",
      requesterOpenId: "ou-1", requesterName: "外勤甲"
    },
    {
      id: 2, token: "tok-2", kind: "row-place", status: "pending",
      oltIp: "192.0.2.1", oltName: "OLT-A", chassis: "1", board: "10", pon: "7",
      rowAddress: "环冈文化室2", previousValue: "双岗村", proposedValue: "环岗村",
      requesterOpenId: "ou-1", requesterName: "外勤甲"
    }
  ];
  const savedAssignments = [];
  const service = createEditRequestService({
    getOlts: async () => [{ id: "olt-a", name: "OLT-A", host: "192.0.2.1" }],
    getEditApprover: async () => ({ openId: "ou-admin", name: "烂DVD" }),
    getEditRequest: async ({ id, token }) => requests.find((item) => (token ? item.token === token : item.id === Number(id))) || null,
    decideEditRequest: async ({ token, status, finalValue, approverName, result }) => {
      const target = requests.find((item) => item.token === token && item.status === "pending");
      if (!target) return null;
      Object.assign(target, { status, finalValue: finalValue || "", approverName, result });
      return target;
    },
    getPonLedgerRows: async () => [{ oltIp: "192.0.2.1", board: "6", pon: "5", address: "尚都" }],
    getKnownPlaces: async () => [{ village: "环岗村", villageGroup: "", community: "尚都" }],
    getPortPlaceAssignments: async () => [{ oltIp: "192.0.2.1", board: "6", pon: "5", address: "尚都", village: "双岗村", villageGroup: "", community: "尚都" }],
    savePortPlaceAssignment: async (input) => { savedAssignments.push(input); }
  });

  const invoke = async (path, body) => {
    let response;
    const handled = await handleEditRequestRoutes(
      { method: "POST" },
      {},
      new URL(`http://127.0.0.1${path}`),
      {
        decideEditRequest: (input) => service.decide(input),
        readBody: async () => body,
        json: async (_res, status, payload) => { response = { status, payload }; }
      }
    );
    assert.equal(handled, true);
    return response;
  };

  // 桌面端同意第 1 条
  const approved = await invoke("/api/feishu/edit-requests/1/decide", { approve: true, value: "环岗村/尚都小区" });
  assert.equal(approved.status, 200);
  assert.equal(approved.payload.ok, true);
  assert.equal(approved.payload.outcome.status, "approved");
  assert.equal(approved.payload.outcome.request.approverName, "烂DVD");
  assert.equal(savedAssignments.length, 1);
  assert.equal(savedAssignments[0].village, "环岗村");

  // 桌面端驳回第 2 条
  const rejected = await invoke("/api/feishu/edit-requests/2/decide", { approve: false });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.payload.ok, true);
  assert.equal(rejected.payload.outcome.status, "rejected");
  assert.equal(requests[1].status, "rejected");
});

test("候选用户卡片瘦身：含归属与快捷拨号，快照时间统一放底部", () => {
  const card = renderReply({
    kind: "candidate-set",
    authorizedCount: 2,
    page: 1,
    pageSize: 5,
    selection: { token: "cand-tok", expiresAt: "2026-08-05T00:05:00.000Z" },
    candidates: [
      { name: "张三", place: "厚街村/下栅小组", phone: "13800001111", address: "厚街镇下栅1号", oltName: "OLT A", onu: { chassis: "1", board: "1", pon: "1", onuId: "1" }, snapshotAt: "2026-08-05T00:00:00.000Z" },
      { name: "张四", place: "厚街村/上栅小组", phone: "13800002222", address: "厚街镇上栅2号", oltName: "OLT A", onu: { chassis: "1", board: "1", pon: "2", onuId: "2" }, snapshotAt: "2026-08-05T00:00:00.000Z" }
    ]
  });
  const text = card.content;
  assert.match(text, /厚街村\/下栅小组/);
  assert.match(text, /tel:13800001111/);
  // 快照时间只统一出现在底部一次，不再每户重复
  assert.equal((text.match(/资料快照：/g) || []).length, 1);
});

test("抢修验收按 PON 口查看可直接打开该口的整口 ONU 状态大盘", async () => {
  const sent = [];
  const gateway = {
    ...makeGateway(),
    async queryVillagePons() {
      return {
        total: 1, authorizedCount: 1, offset: 0, limit: 5, hasMore: false,
        mainCount: 1, sparseCount: 0, region: null,
        candidates: [{ candidateId: "olt-a:1/7/8", oltId: "olt-a", oltName: "OLT-A", address: "测试一级地址", pon: { chassis: "1", board: "7", pon: "8" }, matchedUserCount: 2 }]
      };
    },
    async villageRegionMenu() { return { village: "测试村", region: null, discovered: false, regions: [] }; },
    async readPonRepairComparison() {
      return {
        status: "compared",
        baselineRange: { from: "2026-10-01", to: "2026-10-07" },
        counts: { total: 10, recovered: 8, normal: 5, slight: 0, degraded: 3, notRecovered: 2, powerOff: 0, offlineBefore: 0, offlineUnknown: 0, noBaseline: 0 },
        pattern: "branch",
        patternText: "部分分光支路变差",
        degraded: [{ onuId: "1", name: "张三", address: "测试村1号", before: -20, after: -24, delta: -4 }],
        notRecovered: []
      };
    }
  };
  let resolveSummary;
  const summaryDone = new Promise((r) => { resolveSummary = r; });
  const app = createFeishuQueryApplication({
    gateway,
    interpret: dummyInterpret,
    stateStore: makeStateStore(),
    send: async (chatId, reply, options = {}) => {
      sent.push({ chatId, reply, options });
      if (reply.kind === "village-pon-summary") resolveSummary(reply);
    }
  });

  await app.handleMessage({ eventId: "msg-repair-1", kind: "direct", openId: "ou-9", chatId: "oc-9", text: "查测试村抢修情况", verifiedByTransport: true });
  const summary = await summaryDone;
  assert.equal(summary.kind, "village-pon-summary");

  // 从“按 PON 口查看”直接选第 0 个口打开整口状态大盘
  sent.length = 0;
  const ponDetail = await app.handleCallback({
    eventId: "cb-summary-pon-1",
    kind: "callback",
    openId: "ou-9",
    chatId: "oc-9",
    binding: { token: summary.selection.token, index: 0, action: "village-summary-pon-detail", page: 1, expiresAt: summary.selection.expiresAt },
    formValue: { findingIndex: "0" },
    verifiedByTransport: true
  });
  assert.equal(ponDetail.kind, "pon-detail");
  assert.equal(ponDetail.candidate.pon.board, "7");
  assert.equal(ponDetail.candidate.pon.pon, "8");
  // 新发整口大盘卡片，不覆盖原抢修验收卡片
  assert.equal(sent.at(-1).options?.replaceOriginal, undefined);
});
