import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFeishuProductionRuntime, normalizeCallback, normalizeMessage, renderReply } = require("../src/feishu/production-runtime.cjs");

test("production runtime normalizes only verified text events", () => {
  const event = normalizeMessage({
    event_id: "evt-1",
    sender: { sender_id: { open_id: "ou-1" } },
    message: {
      chat_id: "oc-1", chat_type: "group", message_type: "text",
      content: JSON.stringify({ text: "@bot 查询" }),
      mentions: [{ key: "@bot" }]
    }
  }, true);
  assert.deepEqual(event, {
    eventId: "evt-1", kind: "group", openId: "ou-1", chatId: "oc-1", text: "查询", mentioned: true
  });
});

test("production runtime renders replies without leaking credentials", () => {
  const result = renderReply({ kind: "candidate-set", candidates: [{
    name: "用户", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" }
  }] });
  assert.equal(result.msgType, "text");
  assert.match(result.content.text, /用户/);
  assert.doesNotMatch(JSON.stringify(result), /secret|token|community/i);
});

test("production runtime renders help and optional ONU device number", () => {
  const help = renderReply({ kind: "help", message: "姓名：张三\nONU 设备号：DEV-123" });
  assert.equal(help.msgType, "interactive");
  assert.match(JSON.stringify(help.content), /ONU 设备号/);
  const sectioned = renderReply({ kind: "help", title: "OLT 查询机器人 · 使用说明", template: "orange", sections: [{ heading: "查用户", lines: ["张三", "13800138000"] }], footer: "只读查询" });
  assert.equal(sectioned.content.header.title.content, "OLT 查询机器人 · 使用说明");
  assert.equal(sectioned.content.header.template, "orange");
  assert.equal(sectioned.content.elements[0].text.content, "**查用户**\n张三\n13800138000");
  assert.match(JSON.stringify(sectioned.content.elements.at(-1)), /只读查询/);

  const detail = renderReply({
    kind: "onu-detail",
    candidate: {
      name: "用户", deviceNumber: "DEV-123", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" }
    },
    detail: {
      onu: { chassis: "1", board: "7", pon: "8", onuId: "1" },
      status: { phase: "online", rxPower: "-20 dBm", serial: "SN-1" },
      detail: { serialNumber: "SN-1", opticalRxPower: "-20 dBm" }
    }
  });
  assert.match(JSON.stringify(detail.content), /ONU 设备号/);
  assert.match(JSON.stringify(detail.content), /DEV-123/);
  assert.doesNotMatch(JSON.stringify(detail.content), /secret|community/i);
});

test("production runtime renders bounded interactive candidate cards with opaque callback bindings", () => {
  const result = renderReply({
    kind: "candidate-set", selection: { token: "opaque-binding", expiresAt: "2026-08-05T00:05:00.000Z" },
    candidates: [{ candidateId: "c-1", name: "用户", oltId: "olt-1", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" } }]
  });
  assert.equal(result.msgType, "interactive");
  const card = JSON.parse(result.content);
  const button = card.elements.find((element) => element.tag === "action").actions[0];
  assert.equal(button.tag, "button");
  assert.deepEqual(button.value, {
    token: "opaque-binding", index: 0, expiresAt: "2026-08-05T00:05:00.000Z"
  });
  assert.doesNotMatch(JSON.stringify(card), /olt-1|secret|community/i);
});

test("production runtime normalizes trusted callbacks and rejects missing transport identity", () => {
  const normalized = normalizeCallback({
    event_id: "cb-1", operator: { open_id: "ou-1" },
    open_chat_id: "oc-1", action: { value: JSON.stringify({ token: "opaque", index: 0, action: "pon-sort-onu" }) }
  });
  assert.deepEqual(normalized, {
    eventId: "cb-1", kind: "callback", openId: "ou-1", chatId: "oc-1",
    binding: { token: "opaque", index: 0, action: "pon-sort-onu" }, messageId: null
  });
  assert.throws(() => normalizeCallback({ event_id: "cb-2", action: { value: "{}" } }), /invalid Feishu callback/);
});

test("production runtime dispatches verified SDK messages and callbacks into the application", async () => {
  const handlers = {};
  class EventDispatcher {
    register(next) { Object.assign(handlers, next); return this; }
  }
  class Client {
    constructor() {}
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const received = [];
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot",
    application: {
      async handleMessage(event) { received.push(["message", event]); },
      async handleCallback(event) { received.push(["callback", event]); }
    }
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  await handlers["im.message.receive_v1"]({
    event_id: "evt-runtime", sender: { sender_id: { open_id: "ou-1" } },
    message: {
      chat_id: "oc-1", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "查询" }), mentions: []
    }
  });
  await handlers["card.action.trigger"]({
    event_id: "cb-runtime", operator: { open_id: "ou-1" }, open_chat_id: "oc-1",
    action: { value: JSON.stringify({ token: "opaque", index: 0, expiresAt: "2026-08-05T00:05:00.000Z" }) }
  });
  assert.equal(received[0][0], "message");
  assert.equal(received[0][1].verifiedByTransport, true);
  assert.equal(received[1][0], "callback");
  assert.equal(received[1][1].verifiedByTransport, true);
  assert.equal(received[1][1].binding.token, "opaque");
  assert.equal(received[1][1].binding.expiresAt, "2026-08-05T00:05:00.000Z");
});

test("production runtime marks onMessage seam events as transport verified", async () => {
  const handlers = {};
  class EventDispatcher {
    register(next) { Object.assign(handlers, next); return this; }
  }
  class Client {
    constructor() {}
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const received = [];
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot",
    onMessage: async (payload) => received.push(payload)
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  await handlers["im.message.receive_v1"]({
    event_id: "evt-on-message", sender: { sender_id: { open_id: "ou-1" } },
    message: {
      chat_id: "oc-1", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "张三" }), mentions: []
    }
  });
  await handlers["card.action.trigger"]({
    event_id: "cb-on-message", operator: { open_id: "ou-1" }, open_chat_id: "oc-1",
    action: { value: JSON.stringify({ token: "opaque", index: 0 }) }
  });
  assert.equal(received[0].event.verifiedByTransport, true);
  assert.equal(received[1].event.verifiedByTransport, true);
});

test("production runtime sends interactive cards as a single JSON content string", async () => {
  let sent;
  class EventDispatcher {
    register() { return this; }
  }
  class Client {
    constructor() {
      this.im = {
        message: {
          create: async (request) => {
            sent = request;
            return { data: { message_id: "mid-1" } };
          }
        }
      };
    }
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot"
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  await runtime.sendReply("oc-1", {
    kind: "candidate-set",
    authorizedCount: 1,
    selection: { token: "opaque-binding", expiresAt: "2026-08-05T00:05:00.000Z" },
    candidates: [{ candidateId: "c-1", name: "张三", oltId: "olt-1", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" } }]
  });
  assert.equal(sent.data.msg_type, "interactive");
  assert.equal(typeof sent.data.content, "string");
  const card = JSON.parse(sent.data.content);
  assert.equal(card.header.title.content, "请选择匹配项");
  const cardText = card.elements.map((element) => element.text?.content || "").join("\n");
  assert.match(cardText, /张三/);
  assert.match(cardText, /ONU 1\/7\/8:1/);
  assert.doesNotThrow(() => card.elements.find((element) => element.tag === "action"));
});

test("production runtime acknowledges long village page callbacks before background work finishes", async () => {
  const handlers = {};
  let callbackEvent;
  let started;
  let release;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const finishedPromise = new Promise((resolve) => { release = resolve; });
  class EventDispatcher {
    register(next) { Object.assign(handlers, next); return this; }
  }
  class Client {
    constructor() {}
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot",
    application: {
      async handleCallback(event) {
        callbackEvent = event;
        started();
        await finishedPromise;
        return { kind: "village-pon-set" };
      }
    }
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  const accepted = await handlers["card.action.trigger"]({
    event_id: "cb-long", operator: { open_id: "ou-1" }, open_chat_id: "oc-1",
    open_message_id: "mid-1",
    action: { value: JSON.stringify({ token: "opaque", index: 0, action: "village-pon-page", page: 2 }) }
  });
  assert.equal(accepted.kind, "callback-accepted");
  assert.equal(accepted.toast?.type, "info");
  assert.ok(accepted.toast?.content);
  await startedPromise;
  assert.equal(callbackEvent.messageId, "mid-1");
  release();
});

test("production runtime acknowledges in-place card switches before patching the card", async () => {
  const handlers = {};
  const events = [];
  class EventDispatcher {
    register(next) { Object.assign(handlers, next); return this; }
  }
  class Client {
    constructor() {}
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot",
    application: { async handleCallback(event) { events.push(event.binding.action); return { kind: "village-pon-summary" }; } }
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  for (const [index, action] of ["village-region-page", "village-pon-summary-page", "village-summary-people", "village-summary-overview"].entries()) {
    const accepted = await handlers["card.action.trigger"]({
      event_id: `cb-switch-${index}`, operator: { open_id: "ou-1" }, open_chat_id: "oc-1", open_message_id: "mid-1",
      action: { value: JSON.stringify({ token: "opaque", index: 0, action, page: 2 }) }
    });
    assert.equal(accepted.kind, "callback-accepted", action);
    assert.equal(accepted.toast?.type, "info", action);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["village-region-page", "village-pon-summary-page", "village-summary-people", "village-summary-overview"]);
});

test("production runtime can replace the original card for optical query progress", async () => {
  let patched;
  class EventDispatcher {
    register() { return this; }
  }
  class Client {
    constructor() {
      this.im = {
        message: {
          patch: async (request) => { patched = request; return {}; },
          create: async () => ({ data: { message_id: "mid-new" } })
        }
      };
    }
  }
  class WSClient {
    constructor() {}
    async start() {}
    close() {}
    getConnectionStatus() { return "connected"; }
  }
  const runtime = createFeishuProductionRuntime({
    sdk: { Client, WSClient, EventDispatcher, LoggerLevel: { error: "error" } },
    readSecret: async () => "secret",
    botOpenId: "ou-bot"
  });
  await runtime.start({ appId: "cli_0123456789abcdef", credentialReference: "keychain:feishu" });
  await runtime.sendReply("oc-1", {
    kind: "onu-history-loading",
    candidate: { name: "用户", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" } }
  }, { messageId: "mid-1", replaceOriginal: true });
  assert.equal(patched.path.message_id, "mid-1");
  assert.match(JSON.parse(patched.data.content).elements.at(-1).text.content, /查询进度/);
  assert.match(JSON.stringify(patched), /不要重复点击/);
});

test("production runtime paginates candidate cards and carries absolute indexes", () => {
  const candidates = Array.from({ length: 12 }, (_, index) => ({
    candidateId: `c-${index + 1}`,
    name: `用户${index + 1}`,
    oltId: "olt-1",
    onu: { chassis: "1", board: "7", pon: "8", onuId: String(index + 1) }
  }));
  const result = renderReply({
    kind: "candidate-set",
    authorizedCount: 12,
    page: 2,
    pageSize: 5,
    selection: { token: "opaque-binding", expiresAt: "2026-08-05T00:05:00.000Z" },
    candidates
  });
  const card = JSON.parse(result.content);
  const candidateText = card.elements
    .filter((element) => element.tag === "div")
    .map((element) => element.text?.content || "")
    .join("\n");
  assert.match(candidateText, /用户6/);
  assert.match(candidateText, /用户10/);
  assert.doesNotMatch(candidateText, /用户5\n|用户11\n/);
  const navigation = card.elements
    .filter((element) => element.tag === "action")
    .at(-1);
  assert.deepEqual(navigation.actions.map((action) => action.value), [
    {
      token: "opaque-binding", index: 0, action: "candidate-page", page: 1,
      expiresAt: "2026-08-05T00:05:00.000Z"
    },
    {
      token: "opaque-binding", index: 0, action: "candidate-page", page: 3,
      expiresAt: "2026-08-05T00:05:00.000Z"
    }
  ]);
  const candidateAction = card.elements
    .filter((element) => element.tag === "action")
    .find((element) => element.actions[0]?.text?.content === "查看 ONU 详情");
  assert.equal(candidateAction.actions[0].value.index, 5);
});

test("production runtime renders ONU details as a rich Feishu card", () => {
  const result = renderReply({
    kind: "onu-detail",
    candidate: {
      name: "张三",
      phone: "13800000000",
      address: "山仔村一巷 1 号",
      primaryAddress: "合成山仔村一区",
      oltName: "OLT 104.98",
      oltIp: "192.0.2.10",
      loid: "LOID-1",
      mac: "00:11:22:33:44:55",
      onu: { chassis: "1", board: "7", pon: "8", onuId: "1" },
      snapshotAt: "2026-08-05T00:00:00.000Z"
    },
    detail: {
      onu: { chassis: "1", board: "7", pon: "8", onuId: "1" },
      status: { phase: "working", rxPower: "-20 dBm", distance: "1 km", serial: "SN-1", name: "张三" },
      detail: {
        interface: "gpon-onu_1/7/8:1",
        name: "张三",
        phaseState: "working",
        serialNumber: "SN-1",
        opticalRxPower: "-20 dBm",
        distance: "1 km",
        lastOnlineTime: "2026-08-05 00:00:00",
        lastOfflineTime: null,
        lastOfflineCause: null,
        lastOfflineCauseCode: null
      }
    },
    primaryAddressQuery: {
      token: "primary-address-token",
      expiresAt: "2026-08-05T00:05:00.000Z"
    },
    copyLoidQuery: {
      token: "copy-loid-token",
      expiresAt: "2026-08-05T00:05:00.000Z"
    },
    historyQuery: {
      token: "history-token",
      expiresAt: "2026-08-05T00:05:00.000Z"
    }
  });
  assert.equal(result.msgType, "interactive");
  assert.equal(result.content.schema, "2.0");
  assert.equal(result.content.header.title.content, "ONU 设备详情");
  assert.equal(result.content.header.template, "green");
  const serialized = JSON.stringify(result.content);
  assert.match(serialized, /张三/);
  assert.match(serialized, /装机地址/);
  assert.match(serialized, /山仔村一巷 1 号/);
  assert.match(serialized, /一级地址/);
  assert.match(serialized, /合成山仔村一区/);
  assert.match(serialized, /SN-1/);
  assert.match(serialized, /快照：2026-08-05 08:00:00/);
  assert.match(serialized, /复制 LOID/);
  assert.match(serialized, /一级地址光功率查询/);
  assert.match(serialized, /ONU 历史光功率/);
  // 核心状态与光功率置顶在第一块
  assert.match(JSON.stringify(result.content.body.elements[0]), /接收光功率/);
  const collectButtons = (nodes) => {
    const out = [];
    for (const node of nodes || []) {
      if (node.tag === "button") out.push(node);
      if (node.columns) for (const col of node.columns) out.push(...collectButtons(col.elements));
      if (node.elements) out.push(...collectButtons(node.elements));
    }
    return out;
  };
  const buttons = collectButtons(result.content.body.elements);
  const actionLabels = buttons.map((btn) => btn.text?.content);
  assert.ok(actionLabels.indexOf("复制 LOID") < actionLabels.indexOf("一级地址光功率查询"));
  const copyAction = buttons.find((btn) => btn.text?.content === "复制 LOID");
  assert.deepEqual(copyAction.behaviors[0].value, {
    token: "copy-loid-token", index: 0, action: "onu-copy-loid", expiresAt: "2026-08-05T00:05:00.000Z"
  });
  assert.doesNotMatch(serialized, /接口/);
  assert.doesNotMatch(serialized, /192\.0\.2\.10\/1\/7\/8:1/);
  assert.doesNotMatch(serialized, /secret|community/i);
});

test("production runtime renders LOID copy text and bounded local ONU history", () => {
  const copied = renderReply({ kind: "onu-loid-copy", message: "LOID-SYNTH" });
  assert.equal(copied.msgType, "text");
  assert.deepEqual(copied.content, { text: "LOID-SYNTH" });

  const history = renderReply({
    kind: "onu-history",
    candidate: { name: "张三", oltName: "OLT 104.98", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" } },
    history: {
      days: 7,
      rows: [{ sampledAt: "2026-08-04T00:00:00.000Z", phase: "online", rxPower: "-21 dBm", distance: "1 km" }]
    }
  });
  const serialized = JSON.stringify(history.content);
  assert.equal(history.msgType, "interactive");
  assert.match(serialized, /夜间与本地历史记录.*最近 7 天/);
  assert.match(serialized, /2026-08-04 08:00:00/);
  assert.match(serialized, /在线/);
  assert.match(serialized, /-21 dBm/);
  assert.match(serialized, /1 km/);

  const empty = renderReply({
    kind: "onu-history", candidate: {}, history: { days: 7, rows: [] }
  });
  assert.match(JSON.stringify(empty.content), /最近 7 天没有本地或夜间历史光功率记录/);
});

test("production runtime renders remote ONU history as readable metric rows", () => {
  const history = renderReply({
    kind: "onu-history",
    candidate: { name: "张三", oltName: "OLT 104.98", onu: { chassis: "1", board: "7", pon: "8", onuId: "1" } },
    history: {
      source: "oss-ngb",
      startDate: "2026-08-14",
      endDate: "2026-08-20",
      rows: [
        { reportTime: "2026-08-20T00:00:00.000Z", rxOptical: -20.71, txOptical: 1.75, oltRxOptical: -24.79, lightDecay: -26.54 },
        { reportTime: "2026-08-19T00:00:00.000Z", rxOptical: -26.2, txOptical: 1.95, oltRxOptical: -24.79, lightDecay: -26.74 }
      ]
    }
  });
  const elements = history.content.elements;
  assert.equal(history.content.header.template, "blue");
  assert.equal(elements.filter((element) => element.tag === "div").length, 4);
  assert.match(JSON.stringify(history.content), /网管二期实时查询/);
  assert.match(JSON.stringify(history.content), /最新 ONU RX/);
  assert.match(JSON.stringify(history.content), /-20\.71 dBm/);
  assert.match(JSON.stringify(history.content), /-26\.2 dBm/);
  assert.match(JSON.stringify(history.content), /ONU TX/);
  assert.match(JSON.stringify(history.content), /OLT RX/);
  assert.match(JSON.stringify(history.content), /衰减/);
  assert.match(JSON.stringify(history.content), /color='yellow'/);
});

test("production runtime renders PON status as a bounded dashboard card", () => {
  const result = renderReply({
    kind: "pon-detail",
    candidate: {
      address: "山仔村光交箱",
      oltName: "OLT 104.98",
      pon: { chassis: "1", board: "7", pon: "8" }
    },
    sorting: { token: "pon-sort-token", expiresAt: "2026-08-05T00:05:00.000Z", current: "power" },
    detail: {
      pon: { chassis: "1", board: "7", pon: "8" },
      onuCount: 3,
      onus: [
        { onu: { onuId: "1" }, name: "张三", phase: "online", rxPower: "-20 dBm" },
        { onu: { onuId: "2" }, name: "", phase: "offline", rxPower: "unknown" },
        { onu: { onuId: "3" }, name: "弱光用户", phase: "online", rxPower: "-27 dBm" }
      ],
      observedAt: "2026-08-05T00:00:01.000Z"
    }
  });
  assert.equal(result.msgType, "interactive");
  assert.equal(result.content.schema, "2.0");
  assert.equal(result.content.header.title.content, "整口 ONU 状态大盘");
  const serialized = JSON.stringify(result.content);
  assert.match(serialized, /ONU 总数/);
  assert.match(serialized, /张三/);
  assert.match(serialized, /未关联用户/);
  assert.match(serialized, /按光功率排序/);
  assert.match(serialized, /按 ONU ID 排序/);
  assert.match(serialized, /查看用户详情/);
  assert.match(serialized, /读取时间：2026-08-05 08:00:01/);
  assert.ok(serialized.indexOf("ONU 2") < serialized.indexOf("ONU 3"));
  assert.ok(serialized.indexOf("ONU 3") < serialized.indexOf("ONU 1"));
  const elements = result.content.body.elements;
  const detailForm = elements.find((element) => element.tag === "form" && element.name === "pon_onu_detail_form");
  assert.ok(detailForm);
  const select = detailForm.elements.find((element) => element.tag === "select_static");
  assert.deepEqual(select.options.map((option) => option.value), ["2", "3", "1"]);
  const formSubmit = detailForm.elements.find((element) => element.form_action_type === "submit");
  assert.deepEqual(formSubmit.behaviors[0].value, {
    token: "pon-sort-token",
    index: 0,
    action: "pon-onu-detail",
    expiresAt: "2026-08-05T00:05:00.000Z"
  });
  const sortButtons = elements.filter((element) => element.tag === "button" &&
    ["pon-sort-power", "pon-sort-onu"].includes(element.behaviors?.[0]?.value?.action));
  assert.equal(sortButtons.length, 2);
  assert.ok(elements.indexOf(sortButtons[0]) > elements.findIndex((element) =>
    element.content?.includes("读取时间")));
  assert.deepEqual(sortButtons.map((button) => button.behaviors[0].value), [
    {
      token: "pon-sort-token",
      index: 0,
      action: "pon-sort-power",
      expiresAt: "2026-08-05T00:05:00.000Z"
    },
    {
      token: "pon-sort-token",
      index: 0,
      action: "pon-sort-onu",
      expiresAt: "2026-08-05T00:05:00.000Z"
    }
  ]);
});

test("production runtime renders PON status sorted by ONU id when requested", () => {
  const result = renderReply({
    kind: "pon-detail",
    candidate: { address: "山仔村光交箱", oltName: "OLT 104.98", pon: { chassis: "1", board: "7", pon: "8" } },
    sorting: { current: "onu" },
    detail: {
      pon: { chassis: "1", board: "7", pon: "8" },
      onuCount: 3,
      onus: [
        { onu: { onuId: "2" }, name: "", phase: "offline", rxPower: "unknown" },
        { onu: { onuId: "3" }, name: "弱光用户", phase: "online", rxPower: "-27 dBm" },
        { onu: { onuId: "1" }, name: "张三", phase: "online", rxPower: "-20 dBm" }
      ],
      observedAt: "2026-08-05T00:00:01.000Z"
    }
  });
  const serialized = JSON.stringify(result.content);
  assert.ok(serialized.indexOf("ONU 1") < serialized.indexOf("ONU 2"));
  assert.ok(serialized.indexOf("ONU 2") < serialized.indexOf("ONU 3"));
});

test("production runtime applies the requested ONU status colors", () => {
  const result = renderReply({
    kind: "pon-detail",
    candidate: { address: "地址", pon: { chassis: "1", board: "7", pon: "8" } },
    detail: {
      pon: { chassis: "1", board: "7", pon: "8" },
      onuCount: 6,
      onus: [
        { onu: { onuId: "1" }, phase: "online", rxPower: "-24.9 dBm" },
        { onu: { onuId: "2" }, phase: "online", rxPower: "-25 dBm" },
        { onu: { onuId: "3" }, phase: "online", rxPower: "-27 dBm" },
        { onu: { onuId: "4" }, phase: "online", rxPower: "-27.1 dBm" },
        { onu: { onuId: "5" }, phase: "dyinggasp", rxPower: "-20 dBm" },
        { onu: { onuId: "6" }, phase: "offline", rxPower: "unknown" }
      ],
      observedAt: "2026-08-05T00:00:01.000Z"
    }
  });
  const serialized = JSON.stringify(result.content);
  assert.match(serialized, /<font color='green'>\*\*在线\*\*<\/font>/);
  assert.match(serialized, /<font color='yellow'>\*\*弱光\*\*<\/font>/);
  assert.match(serialized, /<font color='red'>\*\*不及格弱光\*\*<\/font>/);
  assert.match(serialized, /<font color='purple'>\*\*掉电\*\*<\/font>/);
  assert.match(serialized, /<font color='black'>\*\*离线\*\*<\/font>/);
});

test("production runtime renders village PON pages and RX comparison disclaimer", () => {
  const page = renderReply({
    kind: "village-pon-set", total: 101, authorizedCount: 101, offset: 5, page: 2, pageSize: 5,
    candidates: [{ candidateId: "pon-1", oltId: "olt-1", oltName: "OLT 1", address: "一级地址",
      pon: { chassis: "1", board: "2", pon: "3" }, sampling: {
        status: "complete", sample: { candidate: { name: "村用户" } },
        comparison: { current: -20, currentAt: "2026-08-05T00:00:00Z", historical: -21,
          historicalAt: "2026-08-04T00:00:00Z", difference: 1, source: "oss-ngb" }
      } }, { candidateId: "pon-fail", oltId: "olt-1", oltName: "OLT 1", address: "二级地址",
      pon: { chassis: "1", board: "2", pon: "4" }, sampling: {
        status: "failed", comparison: null, message: "该 PON 的在线样本或历史光功率读取失败，不影响同页其它 PON。"
      } }],
    selection: { token: "village-token", expiresAt: "2026-08-05T00:05:00.000Z" }
  });
  const card = JSON.parse(page.content);
  assert.equal(card.header.title.content, "含该村用户的 PON");
  assert.match(JSON.stringify(card), /随机抽样仅代表本次抽到的该村用户/);
  assert.match(JSON.stringify(card), /当前载入第 6–7 条/);
  assert.match(JSON.stringify(card), /当前 ONU RX/);
  assert.match(JSON.stringify(card), /差值（当前 - 历史）/);
  assert.match(JSON.stringify(card), /不影响同页其它 PON/);
  assert.equal(card.elements.some((element) => element.actions?.[0]?.text?.content === "随机抽样对比"), false);
  const pageAction = card.elements.find((element) => element.actions?.some((action) => action.text?.content === "下一页"));
  assert.equal(pageAction.actions[0].value.action, "village-pon-page");

  const comparison = renderReply({
    kind: "village-pon-optical-comparison",
    candidate: { oltName: "OLT 1", pon: { chassis: "1", board: "2", pon: "3" } },
    sample: { candidate: { name: "村用户", onu: { chassis: "1", board: "2", pon: "3", onuId: "1" } } },
    comparison: { current: -20, currentAt: "2026-08-05T00:00:00Z", historical: -21,
      historicalAt: "2026-08-04T00:00:00Z", difference: 1, source: "oss-ngb" }
  });
  const serialized = JSON.stringify(comparison.content);
  assert.match(serialized, /当前 ONU RX/);
  assert.match(serialized, /历史 ONU RX/);
  assert.match(serialized, /1\.00 dB/);
  assert.match(serialized, /不提供阈值或整体质量结论/);
  const loading = renderReply({ kind: "village-pon-sample-loading", candidate: { pon: { chassis: "1", board: "2", pon: "3" } } });
  assert.match(JSON.stringify(loading.content), /随机在线样本/);
  assert.match(JSON.stringify(loading.content), /查询可能需要一些时间/);
});

test("production runtime renders village summary overview, PON pages and outage", () => {
  const selection = { token: "summary-token", expiresAt: "2026-08-05T00:05:00.000Z" };
  const normal = renderReply({
    kind: "village-pon-summary", village: "示例村", total: 3, normal: true, repairVerdict: "pass",
    repairVerdictText: "各 PON 口抽测光功率平稳，主干熔接质量优秀，可以封盒。", findings: [], page: 1, pageCount: 1, selection
  });
  const normalSerialized = JSON.stringify(normal.content);
  assert.equal(normal.content.header.template, "green");
  assert.equal(normal.content.header.title.content, "示例村 · 抢修验收");
  assert.match(normalSerialized, /主干熔接质量优秀/);
  assert.match(normalSerialized, /\*\*3 口\*\*/);
  assert.match(normalSerialized, /随机抽样仅代表/);
  assert.doesNotMatch(normalSerialized, /🎉|🟢|🔴/);

  const finding = {
    kind: "village-pon-summary", village: "示例村", total: 8, abnormalCount: 1, incompleteCount: 1,
    normal: false, repairVerdict: "isolated", findings: [{ classification: "abnormal", candidate: {
      oltName: "OLT 1", address: "一级地址-1", pon: { chassis: "1", board: "2", pon: "3" }
    }, sampling: { sample: { candidate: { name: "抽样用户", onu: { chassis: "1", board: "2", pon: "3", onuId: "4" } } }, comparison: { current: -20, currentAt: "2026-08-05T00:00:00Z", historical: -21,
      historicalAt: "2026-08-04T00:00:00Z", difference: 1, source: "oss-ngb" }, message: "" } }],
    page: 1, pageCount: 2, selection
  };
  const collectActionNames = (card) => {
    const out = [];
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.tag === "button" && node.behaviors?.[0]?.value?.action) out.push(node.behaviors[0].value.action);
        if (node.columns) for (const col of node.columns) walk(col.elements);
        if (node.elements) walk(node.elements);
      }
    };
    walk(card.content.body?.elements || card.content.elements);
    return out;
  };
  const overview = renderReply(finding);
  const overviewSerialized = JSON.stringify(overview.content);
  assert.equal(overview.content.schema, "2.0");
  assert.match(overviewSerialized, /需复核（口）/);
  assert.deepEqual(collectActionNames(overview), ["village-pon-summary-page"]);

  const pons = renderReply({ ...finding, view: "pons" });
  const ponsSerialized = JSON.stringify(pons.content);
  assert.match(ponsSerialized, /第 1\/2 页/);
  assert.match(ponsSerialized, /PON 1\/2\/3/);
  assert.match(ponsSerialized, /一级地址-1/);
  assert.match(ponsSerialized, /抽测 -21.00 dBm → -20.00 dBm/);
  assert.deepEqual(collectActionNames(pons), ["village-summary-pon-detail", "village-summary-overview", "village-pon-summary-page"]);

  const outage = renderReply({
    kind: "village-pon-summary", village: "示例村", total: 1, abnormalCount: 0, outageCount: 1, incompleteCount: 0,
    normal: false, repairVerdict: "outage", repairVerdictText: "1 个 PON 口全部用户离线，按整口断纤风险处理。",
    findings: [{ classification: "outage", candidate: { oltName: "OLT 1", pon: { chassis: "1", board: "2", pon: "4" } },
      sampling: { status: "all-offline", ponStatus: { configuredCount: 12 }, message: "该 PON 下 12 个用户全部离线。" } }],
    page: 1, pageCount: 1, selection
  });
  const outageSerialized = JSON.stringify(outage.content);
  assert.equal(outage.content.header.template, "red");
  assert.match(outageSerialized, /整口断纤风险（口）/);
  assert.match(outageSerialized, /整口离线.*12 户都不在线/);
});

test("production runtime renders repair overview with preview lists and full people view", () => {
  const selection = { token: "summary-token", expiresAt: "2026-08-05T00:05:00.000Z" };
  const person = (index) => ({ onuId: String(index), name: `用户${index}`, address: `示例村${index}号`, phone: index === 1 ? "13800000001" : "", before: -20, after: -23, delta: -3, pon: { chassis: "1", board: "1", pon: "1" } });
  const reply = {
    kind: "village-pon-summary", village: "示例村上坊", total: 2, normal: false, repairVerdict: "warning",
    repairVerdictText: "7 户比断纤前差 2 dB 以上（涉及 1 个 PON 口），整口用户普遍变差。确认后再封盒。",
    repairSummary: { ponCount: 2, baselineFrom: "2026-10-01", baselineTo: "2026-10-07", totals: { total: 20, recovered: 18, normal: 10, slight: 1, degraded: 7, offlineBefore: 0, notRecovered: 2, offlineUnknown: 0, noBaseline: 0 } },
    repairDegraded: Array.from({ length: 7 }, (_, index) => person(index + 1)),
    repairNotRecovered: [person(1)],
    findings: [{ classification: "abnormal", candidate: { oltName: "OLT 1", pon: { chassis: "1", board: "1", pon: "1" } }, repair: { counts: { total: 10, recovered: 9, degraded: 7, notRecovered: 1 }, patternText: "整口用户普遍变差" }, sampling: {} }],
    ponScope: "main", sparseCount: 3, page: 1, pageCount: 1, selection
  };
  const overview = renderReply(reply);
  const serialized = JSON.stringify(overview.content);
  assert.equal(overview.content.header.template, "red");
  assert.match(serialized, /\*\*18\/20\*\*/);
  assert.match(serialized, /需复核熔接（户）/);
  assert.match(serialized, /用户5/);
  assert.doesNotMatch(serialized, /用户6/);
  assert.match(serialized, /…另有 2 户/);
  assert.match(serialized, /tel:13800000001/);
  assert.match(serialized, /基线：10-01 至 10-07/);
  assert.match(serialized, /另有 3 个零星相关口未检查/);
  const actions = [];
  const walkBtns = (nodes) => {
    for (const node of nodes || []) {
      if (node.tag === "button" && node.behaviors?.[0]?.value?.action) actions.push(node.behaviors[0].value.action);
      if (node.columns) for (const col of node.columns) walkBtns(col.elements);
      if (node.elements) walkBtns(node.elements);
    }
  };
  walkBtns(overview.content.body.elements);
  assert.deepEqual(actions, ["village-summary-people", "village-pon-summary-page", "village-sparse-check"]);

  const people = JSON.stringify(renderReply({ ...reply, view: "people" }).content);
  assert.match(people, /用户7/);
  assert.match(people, /-20.00 dBm → <font color='red'>-23.00 dBm<\/font>（差 3.0 dB）/);
});

test("production runtime renders pi-agent-answer interactive card with safety notice", () => {
  const answer = renderReply({
    kind: "pi-agent-answer",
    message: "中兴 C600 查看未注册 ONU 请使用 `show gpon onu uncfg` 命令。"
  });
  assert.equal(answer.msgType, "interactive");
  assert.equal(answer.content.header.template, "indigo");
  assert.equal(answer.content.header.title.content, "Gd 智能运维助手");
  const serialized = JSON.stringify(answer.content);
  assert.match(serialized, /show gpon onu uncfg/);
  assert.match(serialized, /命令请自己核对后再执行/);
  assert.match(serialized, /机器人不会操作设备/);
});

test("production runtime renders optical indicators, tel links, and offline badges", () => {
  const detail = renderReply({
    kind: "onu-detail",
    candidate: {
      name: "李师傅",
      phone: "13800138000",
      deviceNumber: "DEV-888",
      address: "测试小区1栋",
      primaryAddress: "阳光花园光交箱",
      onu: { chassis: "1", board: "2", pon: "3", onuId: "4" }
    },
    detail: {
      onu: { chassis: "1", board: "2", pon: "3", onuId: "4" },
      status: { phase: "online", rxPower: "-19.5 dBm", serial: "ZTEG030C0914" },
      detail: {
        serialNumber: "ZTEG030C0914",
        opticalRxPower: "-19.5 dBm",
        lastOfflineCause: "DyingGasp"
      }
    }
  });
  const serialized = JSON.stringify(detail.content);
  // 1. 验证电话 tel 协议链接
  assert.match(serialized, /tel:13800138000/);
  // 2. 验证良好光功率绿色指示
  assert.match(serialized, /🟢 良好/);
  // 3. 验证掉电离线醒目标签
  assert.match(serialized, /⚡ 用户侧掉电 \(DyingGasp\)/);
  assert.match(serialized, /阳光花园光交箱/);
});

test("production runtime renders village repair inspection verdict and top worst samples", () => {
  const summary = renderReply({
    kind: "village-pon-summary",
    village: "陈各庄村",
    total: 4,
    abnormalCount: 1,
    incompleteCount: 0,
    normal: false,
    repairVerdict: "warning",
    repairVerdictText: "🔴 PON 口抽测用户比之前差 8.50 dB，疑似对应纤芯熔接不良，请开盒复核后再封盒。",
    topWorstSamples: [
      {
        sample: { candidate: { name: "王五", onu: { chassis: "1", board: "3", pon: "4", onuId: "12" } } },
        current: -28.6,
        historical: -20.1
      }
    ],
    findings: [],
    page: 1,
    pageCount: 1
  });
  const serialized = JSON.stringify(summary.content);
  assert.match(serialized, /疑似对应纤芯熔接不良/);
  assert.doesNotMatch(serialized, /🔴/);
  assert.match(serialized, /抽测变差的用户/);
  assert.match(serialized, /-28.60 dBm/);
  assert.match(serialized, /王五/);
});

test("production runtime hides interpretationSource footnotes on Feishu cards", () => {
  const llmDetail = renderReply({
    kind: "onu-detail",
    candidate: { name: "李四", onu: { chassis: "1", board: "1", pon: "1", onuId: "1" } },
    detail: { status: { phase: "online", rxPower: "-19.00 dBm" } },
    interpretationSource: { type: "llm", model: "deepseek-chat" }
  });
  assert.doesNotMatch(JSON.stringify(llmDetail.content), /AI 大模型驱动解析/);

  const ruleDetail = renderReply({
    kind: "onu-detail",
    candidate: { name: "王五", onu: { chassis: "1", board: "1", pon: "1", onuId: "2" } },
    detail: { status: { phase: "online", rxPower: "-19.00 dBm" } },
    interpretationSource: { type: "rule" }
  });
  assert.doesNotMatch(JSON.stringify(ruleDetail.content), /本地规则引擎直出/);
});

test("抢修验收卡片备注把离线户拆成未恢复、断纤前就离线、无基线", () => {
  const base = {
    kind: "village-pon-summary", view: "overview", village: "示例村", total: 5, repairVerdict: "warning", findings: [],
    repairSummary: { totals: { total: 92, recovered: 70, normal: 60, slight: 5, degraded: 3, offlineBefore: 12, notRecovered: 8, offlineUnknown: 2, noBaseline: 2 }, baselineFrom: "2026-11-15", baselineTo: "2026-11-20" },
    repairDegraded: [], repairNotRecovered: []
  };
  const text = JSON.stringify(renderReply(base).content);
  assert.match(text, /70\/92/);
  assert.match(text, /离线 22 户：未恢复 8、断纤前就离线 12、无基线无法判断 2/);
  const allBack = JSON.stringify(renderReply({ ...base, repairSummary: { ...base.repairSummary, totals: { ...base.repairSummary.totals, recovered: 92, offlineBefore: 0, notRecovered: 0, offlineUnknown: 0 } } }).content);
  assert.doesNotMatch(allBack, /离线 \d+ 户/);
  const onlyBefore = JSON.stringify(renderReply({ ...base, repairSummary: { ...base.repairSummary, totals: { ...base.repairSummary.totals, recovered: 80, offlineBefore: 12, notRecovered: 0, offlineUnknown: 0 } } }).content);
  assert.match(onlyBefore, /离线 12 户：断纤前就离线 12/);
});
