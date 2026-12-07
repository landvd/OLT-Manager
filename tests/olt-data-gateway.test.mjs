import assert from "node:assert/strict";
import test from "node:test";
import { createOltDataGateway } from "../src/olt-data-gateway.mjs";

const olts = [
  { id: "olt-a", name: "A", vendor: "zte", model: "C300", host: "192.0.2.1", community: "secret", enabled: true },
  { id: "olt-b", name: "B", vendor: "huawei", model: "MA5800", host: "192.0.2.2", enabled: true }
];

const users = {
  "192.0.2.1": [
    { onuIndex: "1/2/3:4", username: "测试甲", userPhone: "13800000001", installationAddress: "测试地址一", loid: "LOID-A", mac: "00:11:22:33:44:55", syncedAt: "2026-07-29T00:00:00.000Z" },
    { onuIndex: "1/2/3:5", username: "测试乙", userPhone: "13800000002", installationAddress: "测试地址二", loid: "LOID-B", mac: "00:11:22:33:44:66", syncedAt: "2026-07-29T00:00:00.000Z" }
  ],
  "192.0.2.2": [
    { onuIndex: "0/1/2:3", username: "测试甲", userPhone: "13900000001", installationAddress: "其他地址", loid: "LOID-C", mac: "00:11:22:33:44:77", syncedAt: "2026-07-29T00:00:00.000Z" }
  ]
};

function buildGateway(overrides = {}) {
  return createOltDataGateway({
    getOlts: async () => olts,
    getUsers: async ({ oltIp }) => users[oltIp] || [],
    getPonPorts: async () => [
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "3", address: "合成山仔村一区" },
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "3", address: "合成山仔村一区重复台账" },
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "4", address: "合成山仔村二区" },
      { oltIp: "192.0.2.2", chassis: "0", board: "1", pon: "2", address: "其他地址" }
    ],
    getDatasetRevision: async () => "dataset:synthetic-revision-a",
    listOnus: async (_olt, coordinate) => [{ ...coordinate, serial: "ZTEG00000001", phase: "online", rxPower: "-20.10 dBm", distance: "120 m", name: "ONU" }],
    getOnuStatusHistory: async () => [{ sampledAt: "2026-07-28T00:00:00.000Z", phase: "online", rxPower: "-20.10 dBm", distance: "120 m" }],
    now: () => new Date("2026-07-29T01:00:00.000Z"),
    ...overrides
  });
}

test("projects only safe OLT metadata and declares a read-only v1 contract", async () => {
  const gateway = buildGateway();
  assert.deepEqual(await gateway.status(), {
    contractVersion: "1",
    readOnly: true,
    datasetRevision: "dataset:synthetic-revision-a",
    capabilities: [
      "listOlts",
      "queryUsers",
      "findUserByCoordinate",
      "readOnuStatus",
      "readOnuDetail",
      "readOnuHistory",
      "queryUserLiveStatus",
      "queryPons",
      "queryVillagePons",
      "sampleVillagePonOnlineUser",
      "villageRegionMenu",
      "listVillages",
      "readPonStatuses",
      "readPonStatusesByIp"
    ]
  });
  assert.deepEqual(await gateway.listOlts(), [
    { oltId: "olt-a", name: "A", ip: "192.0.2.1", vendor: "zte", model: "C300", enabled: true },
    { oltId: "olt-b", name: "B", ip: "192.0.2.2", vendor: "huawei", model: "MA5800", enabled: true }
  ]);
  assert.equal(JSON.stringify(await gateway.listOlts()).includes("192.0.2.1"), true);
  assert.equal(JSON.stringify(await gateway.listOlts()).includes("secret"), false);
});

test("queryUsers requires a bounded authorized scope and filters before counting", async () => {
  const gateway = buildGateway();
  await assert.rejects(() => gateway.queryUsers({ intent: "find_by_name", value: "测试甲", oltIds: [] }), /OLT scope/);
  await assert.rejects(() => gateway.queryUsers({ intent: "find_by_name", value: "", oltIds: ["olt-a"] }), /search value/);
  await assert.rejects(() => gateway.queryUsers({ intent: "unsupported", value: "x", oltIds: ["olt-a"] }), /intent/);

  const result = await gateway.queryUsers({ intent: "find_by_name", value: "测试甲", oltIds: ["olt-a"] });
  assert.equal(result.authorizedCount, 1);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].oltId, "olt-a");
  assert.equal(result.candidates[0].name, "测试甲");
  assert.equal(result.candidates[0].address, "测试地址一");
  assert.equal(result.candidates[0].primaryAddress, "合成山仔村一区");
  assert.deepEqual(result.candidates[0].onu, { chassis: "1", board: "2", pon: "3", onuId: "4" });
  assert.equal(JSON.stringify(result).includes("oltIp"), false);
});

test("queryUsers supports serial-number intent when the local user projection provides it", async () => {
  const gateway = buildGateway({
    getUsers: async () => [{
      onuIndex: "1/2/3:4", serial: "ZTEG00000001", username: "测试甲", userPhone: "13800000001",
      installationAddress: "测试地址一", loid: "LOID-A", mac: "00:11:22:33:44:55", syncedAt: "2026-07-29T00:00:00.000Z"
    }]
  });
  const result = await gateway.queryUsers({
    intent: "find_by_sn", value: "ZTEG00000001", oltIds: ["olt-a"]
  });
  assert.equal(result.authorizedCount, 1);
  assert.equal(result.candidates[0].serialNumber, "ZTEG00000001");
});

test("queryUsers matches LOID exactly without substring false positives", async () => {
  const gateway = buildGateway({
    getUsers: async () => [
      { onuIndex: "1/2/3:1", loid: "OTHER1234X", username: "误匹配一" },
      { onuIndex: "1/2/3:2", loid: "PREFIX1234", username: "误匹配二" },
      { onuIndex: "1/2/3:3", loid: "ABC1234", username: "精确匹配" }
    ]
  });
  const result = await gateway.queryUsers({ intent: "find_by_loid", value: "ABC1234", oltIds: ["olt-a"] });
  assert.equal(result.authorizedCount, 1);
  assert.equal(result.candidates[0].name, "精确匹配");
});

test("queryUsersByDeviceNumber matches long numeric device numbers and labeled input", async () => {
  const gateway = buildGateway({
    getUsers: async () => [{
      onuIndex: "1/2/3:4", deviceNumber: "1523001222900197753", username: "测试甲",
      userPhone: "13800000001", installationAddress: "测试地址一", loid: "LOID-A", mac: "00:11:22:33:44:55",
      syncedAt: "2026-07-29T00:00:00.000Z"
    }]
  });
  for (const value of ["1523001222900197753", "设备号 1523001222900197753"]) {
    const result = await gateway.queryUsersByDeviceNumber({ value, oltIds: ["olt-a"] });
    assert.equal(result.authorizedCount, 1);
    assert.equal(result.candidates[0].deviceNumber, "1523001222900197753");
  }
});

test("queryUsers falls back to a cleaned natural-language search value", async () => {
  const seenQueries = [];
  const gateway = buildGateway({
    getUsers: async ({ oltIp, q }) => {
      seenQueries.push(q);
      if (q !== "测试甲") return [];
      return users[oltIp] || [];
    }
  });

  const result = await gateway.queryUsers({
    intent: "find_by_name",
    value: "帮我查测试甲的状态",
    oltIds: ["olt-a"]
  });

  assert.equal(result.authorizedCount, 1);
  assert.equal(result.candidates[0].name, "测试甲");
  assert.deepEqual(seenQueries, ["帮我查测试甲的状态", "测试甲的状态", "测试甲"]);
});

test("unknown OLT scope fails closed without reading any user snapshot", async () => {
  let reads = 0;
  const gateway = buildGateway({ getUsers: async () => { reads += 1; return []; } });
  await assert.rejects(() => gateway.queryUsers({ intent: "find_by_name", value: "测试", oltIds: ["missing"] }), /Unknown OLT/);
  assert.equal(reads, 0);
});

test("disabled OLT scope fails closed without reading any user snapshot", async () => {
  let reads = 0;
  const gateway = buildGateway({
    getOlts: async () => [{ ...olts[0], enabled: false }],
    getUsers: async () => { reads += 1; return []; }
  });
  await assert.rejects(() => gateway.queryUsers({ intent: "find_by_name", value: "测试", oltIds: ["olt-a"] }), /Disabled OLT/);
  assert.equal(reads, 0);
});

test("readOnuStatus requires one authorized OLT and exact coordinate", async () => {
  const gateway = buildGateway();
  const result = await gateway.readOnuStatus({
    oltId: "olt-a",
    coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" }
  });
  assert.deepEqual(result, {
    oltId: "olt-a",
    onu: { chassis: "1", board: "2", pon: "3", onuId: "4" },
    status: { phase: "online", rxPower: "-20.10 dBm", distance: "120 m", serial: "ZTEG00000001", name: "ONU" },
    observedAt: "2026-07-29T01:00:00.000Z"
  });
  await assert.rejects(() => gateway.readOnuStatus({ oltId: "missing", coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" } }), /Unknown OLT/);
});

test("readOnuDetail returns only verified read-only ONU detail fields", async () => {
  let listOptions;
  const gateway = buildGateway({
    listOnus: async (_olt, coordinate, options) => {
      listOptions = options;
      return [{
        ...coordinate,
        name: "ONU-3:4",
        serial: "ZTEG00000001",
        phase: "working",
        rxPower: "-20.10 dBm",
        distance: "120 m",
        lastOnlineTime: "2026-07-29 01:00:00",
        lastOfflineTime: "2026-07-28 23:45:00",
        lastOfflineCauseCode: 2,
        lastOfflineCause: "DyingGasp"
      }];
    }
  });
  const result = await gateway.readOnuDetail({
    oltId: "olt-a",
    coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" }
  });
  assert.deepEqual(result.detail, {
    interface: "gpon-onu_1/2/3:4",
    name: "ONU-3:4",
    phaseState: "working",
    serialNumber: "ZTEG00000001",
    opticalRxPower: "-20.10 dBm",
    distance: "120 m",
    lastOnlineTime: "2026-07-29 01:00:00",
    lastOfflineTime: "2026-07-28 23:45:00",
    lastOfflineCauseCode: 2,
    lastOfflineCause: "DyingGasp"
  });
  assert.equal(result.unsupportedFields.includes("authenticationMode"), true);
  assert.equal(result.status.phase, "working");
  assert.deepEqual(listOptions, { includeLastOnlineTime: true, includeOfflineDetails: true });
});

test("readOnuDetail fails closed for an OLT vendor without verified detail OIDs", async () => {
  let reads = 0;
  const gateway = buildGateway({
    listOnus: async () => {
      reads += 1;
      return [];
    }
  });
  await assert.rejects(
    () => gateway.readOnuDetail({
      oltId: "olt-b",
      coordinate: { chassis: "0", board: "1", pon: "2", onuId: "3" }
    }),
    /not verified/
  );
  assert.equal(reads, 0);
});

test("readOnuHistory is local, bounded to thirty days and exact ONU scope", async () => {
  const calls = [];
  const gateway = buildGateway({
    getOnuStatusHistory: async (request) => {
      calls.push(request);
      return Array.from({ length: 60 }, (_, index) => ({
        sampledAt: `2026-07-29T00:${String(index).padStart(2, "0")}:00.000Z`,
        phase: "online", rxPower: "-20 dBm", distance: "120 m"
      }));
    }
  });
  const result = await gateway.readOnuHistory({
    oltId: "olt-a",
    coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" },
    days: 60,
    limit: 200
  });
  assert.equal(result.days, 30);
  assert.equal(result.rows.length, 48);
  assert.deepEqual(calls[0], {
    oltId: "olt-a", chassis: "1", board: "2", pon: "3", onuId: "4", days: 30, limit: 48
  });
  await assert.rejects(() => gateway.readOnuHistory({
    oltId: "missing", coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" }
  }), /Unknown OLT/);
});

test("readOnuHistoricalOptical uses an explicitly injected read-only adapter and projects safe fields", async () => {
  const calls = [];
  const gateway = buildGateway({
    readHistoricalOptical: async (request) => {
      calls.push(request);
      return [{ reportTime: "2026-07-29T00:00:00.000Z", rxOptical: "-22.5", txOptical: null,
        oltRxOptical: -21.1, lightDecay: 1.4, secret: "must not escape" }];
    }
  });
  const result = await gateway.readOnuHistoricalOptical({
    oltId: "olt-a", coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" },
    startDate: "2026-07-22", endDate: "2026-07-29", limit: 48
  });
  assert.equal(result.source, "oss-ngb");
  assert.deepEqual(result.rows, [{ reportTime: "2026-07-29T00:00:00.000Z", rxOptical: -22.5,
    txOptical: null, oltRxOptical: -21.1, lightDecay: 1.4 }]);
  assert.deepEqual(calls[0], {
    oltId: "olt-a", coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" },
    startDate: "2026-07-22", endDate: "2026-07-29"
  });
});

test("readOnuHistoricalOptical fails closed when the remote adapter is not configured", async () => {
  const gateway = buildGateway();
  await assert.rejects(
    () => gateway.readOnuHistoricalOptical({
      oltId: "olt-a", coordinate: { chassis: "1", board: "2", pon: "3", onuId: "4" },
      startDate: "2026-07-22", endDate: "2026-07-29"
    }),
    (error) => error.code === "HISTORICAL_OPTICAL_UNAVAILABLE" && error.statusCode === 503
  );
});

test("queryUserLiveStatus reads one unique authorized user and rejects ambiguous matches before OLT access", async () => {
  let liveReads = 0;
  const gateway = buildGateway({
    listOnus: async (_olt, coordinate) => {
      liveReads += 1;
      return [{
        ...coordinate,
        serial: "ZTEG00000001",
        phase: "online",
        rxPower: "-20.10 dBm",
        distance: "120 m",
        name: "ONU"
      }];
    }
  });
  const result = await gateway.queryUserLiveStatus({
    intent: "find_by_phone",
    value: "13800000001",
    oltIds: ["olt-a"]
  });
  assert.equal(result.candidate.name, "测试甲");
  assert.equal(result.liveStatus.status.phase, "online");
  assert.equal(result.liveStatus.status.rxPower, "-20.10 dBm");
  assert.equal(liveReads, 1);

  await assert.rejects(() => gateway.queryUserLiveStatus({
    intent: "find_by_name",
    value: "测试甲",
    oltIds: ["olt-a", "olt-b"]
  }), /exactly one/);
  assert.equal(liveReads, 1);

  await assert.rejects(() => gateway.queryUserLiveStatus({
    intent: "find_by_name",
    value: "不存在",
    oltIds: ["olt-a"]
  }), /not found/);
  assert.equal(liveReads, 1);
});

test("readPonStatuses returns only bounded optical power and online state for the exact PON", async () => {
  const gateway = buildGateway({
    listOnus: async () => [
      { chassis: "1", board: "2", pon: "3", onuId: "10", phase: "offline", rxPower: "unknown", serial: "hidden-10", name: "hidden" },
      { chassis: "1", board: "2", pon: "3", onuId: "5", phase: "online", rxPower: "-19.50 dBm", serial: "hidden-5", name: "hidden" },
      { chassis: "1", board: "2", pon: "4", onuId: "1", phase: "online", rxPower: "-18.00 dBm" }
    ]
  });
  const result = await gateway.readPonStatuses({
    oltId: "olt-a",
    coordinate: { chassis: "1", board: "2", pon: "3" }
  });
  assert.deepEqual(result, {
    oltId: "olt-a",
    pon: { chassis: "1", board: "2", pon: "3" },
    onuCount: 2,
    onus: [
      {
        onu: { chassis: "1", board: "2", pon: "3", onuId: "5" },
        name: "测试乙",
        phase: "online",
        rxPower: "-19.50 dBm"
      },
      {
        onu: { chassis: "1", board: "2", pon: "3", onuId: "10" },
        name: "",
        phase: "offline",
        rxPower: "unknown"
      }
    ],
    observedAt: "2026-07-29T01:00:00.000Z"
  });
  assert.doesNotMatch(JSON.stringify(result), /serial|hidden|community|192\.0\.2|13800000002|测试地址二/);

  const oversized = buildGateway({
    listOnus: async () => Array.from({ length: 129 }, (_, index) => ({
      chassis: "1",
      board: "2",
      pon: "3",
      onuId: String(index + 1)
    }))
  });
  await assert.rejects(() => oversized.readPonStatuses({
    oltId: "olt-a",
    coordinate: { chassis: "1", board: "2", pon: "3" }
  }), /128 ONU safety limit/);
});

test("readPonStatusesByIp resolves a unique ledger chassis and vendor default", async () => {
  const gateway = buildGateway({
    getPonPorts: async () => [
      { oltIp: "192.0.2.1", chassis: "9", board: "2", pon: "3", address: "山仔村" }
    ],
    listOnus: async (_olt, coordinate) => [{
      ...coordinate, onuId: "4", phase: "online", rxPower: "-18.2 dBm"
    }]
  });
  const fromLedger = await gateway.readPonStatusesByIp({
    oltIp: "192.0.2.1", board: "2", pon: "3", oltIds: ["olt-a"]
  });
  assert.deepEqual(fromLedger.pon, { chassis: "9", board: "2", pon: "3" });

  const fromVendorDefault = await buildGateway({
    getPonPorts: async () => [],
    listOnus: async (_olt, coordinate) => [{
      ...coordinate, onuId: "5", phase: "online", rxPower: "-19 dBm"
    }]
  }).readPonStatusesByIp({
    oltIp: "192.0.2.1", board: "2", pon: "3", oltIds: ["olt-a"]
  });
  assert.deepEqual(fromVendorDefault.pon, { chassis: "1", board: "2", pon: "3" });
});

test("readPonStatusesByIp fails closed for ambiguous chassis and unauthorized IP", async () => {
  const gateway = buildGateway({
    getPonPorts: async () => [
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "3" },
      { oltIp: "192.0.2.1", chassis: "9", board: "2", pon: "3" }
    ]
  });
  await assert.rejects(() => gateway.readPonStatusesByIp({
    oltIp: "192.0.2.1", board: "2", pon: "3", oltIds: ["olt-a"]
  }), /多个槽位/);
  await assert.rejects(() => gateway.readPonStatusesByIp({
    oltIp: "192.0.2.99", board: "2", pon: "3", oltIds: ["olt-a"]
  }), /Unknown or unauthorized/);
});

test("queryPons filters ledger addresses inside Authorized OLT Scope before counting", async () => {
  const gateway = buildGateway();
  const result = await gateway.queryPons({
    value: "山仔村",
    oltIds: ["olt-a"],
    limit: 10
  });
  assert.equal(result.authorizedCount, 2);
  assert.deepEqual(result.candidates.map(({ oltId, address, pon }) => ({
    oltId,
    address,
    pon
  })), [
    {
      oltId: "olt-a",
      address: "合成山仔村一区",
      pon: { chassis: "1", board: "2", pon: "3" }
    },
    {
      oltId: "olt-a",
      address: "合成山仔村二区",
      pon: { chassis: "1", board: "2", pon: "4" }
    }
  ]);
  await assert.rejects(() => gateway.queryPons({
    value: "山仔村",
    oltIds: []
  }), /OLT scope/);
  assert.doesNotMatch(JSON.stringify(result), /192\.0\.2|outerVlan|community/);
});

test("queryPons matches a village query when the ledger omits the 村 suffix", async () => {
  const gateway = buildGateway({
    getPonPorts: async () => [
      {
        oltIp: "192.0.2.1",
        chassis: "1",
        board: "9",
        pon: "14",
        address: "合成寮厦彩云路光交箱-2"
      }
    ]
  });

  const result = await gateway.queryPons({
    value: "寮厦村",
    oltIds: ["olt-a"]
  });

  assert.equal(result.authorizedCount, 1);
  assert.equal(result.candidates[0].address, "合成寮厦彩云路光交箱-2");
});

test("queryPons falls back to a cleaned natural-language address value", async () => {
  const gateway = buildGateway();

  const result = await gateway.queryPons({
    value: "查询山仔村的PON口",
    oltIds: ["olt-a"],
    limit: 10
  });

  assert.equal(result.authorizedCount, 2);
  assert.deepEqual(result.candidates.map((candidate) => candidate.pon.pon), ["3", "4"]);
});

test("queryVillagePons attributes PONs from merged installation addresses, not ledger addresses", async () => {
  const gateway = buildGateway({
    getUsers: async ({ oltIp }) => oltIp === "192.0.2.1" ? [
      { onuIndex: "1/2/3:1", username: "村用户", installationAddress: "厚街镇示例村一巷" },
      { onuIndex: "1/2/4:2", username: "另一村", installationAddress: "厚街镇演示村二巷" }
    ] : [],
    getPonPorts: async () => [
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "3", address: "完全不同的一级地址" },
      { oltIp: "192.0.2.1", chassis: "1", board: "2", pon: "4", address: "示例村台账" }
    ]
  });
  const result = await gateway.queryVillagePons({ value: "示例村", oltIds: ["olt-a"], limit: 5 });
  assert.equal(result.total, 1);
  assert.equal(result.candidates[0].pon.pon, "3");
  assert.equal(result.candidates[0].address, "完全不同的一级地址");
});

test("queryVillagePons paginates the complete aggregate beyond 100 PONs", async () => {
  const rows = Array.from({ length: 123 }, (_, index) => ({
    onuIndex: `1/2/${index + 1}:1`, installationAddress: "示例村"
  }));
  const gateway = buildGateway({
    getUsers: async () => rows,
    getPonPorts: async () => []
  });
  const first = await gateway.queryVillagePons({ value: "示例村", oltIds: ["olt-a"], offset: 0, limit: 5 });
  const later = await gateway.queryVillagePons({ value: "示例村", oltIds: ["olt-a"], offset: 120, limit: 5 });
  assert.equal(first.total, 123);
  assert.equal(first.candidates.length, 5);
  assert.equal(first.hasMore, true);
  assert.equal(later.offset, 120);
  assert.equal(later.candidates.length, 3);
  assert.equal(later.hasMore, false);
});

test("sampleVillagePonOnlineUser filters the exact PON and uses an injected random function", async () => {
  const calls = [];
  const gateway = buildGateway({
    getUsers: async () => [
      { onuIndex: "1/2/3:1", username: "村用户1", installationAddress: "示例村一巷" },
      { onuIndex: "1/2/3:2", username: "村用户2", installationAddress: "示例村二巷" },
      { onuIndex: "1/2/3:3", username: "村用户3", installationAddress: "示例村三巷" }
    ],
    listOnus: async (_olt, coordinate) => {
      calls.push(coordinate);
      return [
        { chassis: "1", board: "2", pon: "4", onuId: "1", phase: "online", rxPower: "-10 dBm" },
        { chassis: "1", board: "2", pon: "3", onuId: "1", phase: "offline", rxPower: "unknown" },
        { chassis: "1", board: "2", pon: "3", onuId: "2", phase: "ready", rxPower: "-21 dBm" },
        { chassis: "1", board: "2", pon: "3", onuId: "3", phase: "1", rxPower: "-10 dBm" }
      ];
    }
  });
  const result = await gateway.sampleVillagePonOnlineUser({
    value: "示例村", oltIds: ["olt-a"], oltId: "olt-a",
    pon: { chassis: "1", board: "2", pon: "3" }, random: () => 0.99
  });
  assert.equal(result.candidate.name, "村用户2");
  assert.equal(result.liveStatus.status.rxPower, "-21 dBm");
  assert.deepEqual(calls, [{ chassis: "1", board: "2", pon: "3" }]);
});

test("sampleVillagePonOnlineUser excludes tried ONU IDs so the caller can rotate within one PON", async () => {
  const gateway = buildGateway({
    getUsers: async () => [
      { onuIndex: "1/2/3:1", username: "在线用户1", installationAddress: "示例村一巷" },
      { onuIndex: "1/2/3:2", username: "在线用户2", installationAddress: "示例村二巷" }
    ],
    listOnus: async () => [
      { chassis: "1", board: "2", pon: "3", onuId: "1", phase: "online", rxPower: "-20 dBm" },
      { chassis: "1", board: "2", pon: "3", onuId: "2", phase: "online", rxPower: "-21 dBm" }
    ]
  });
  const result = await gateway.sampleVillagePonOnlineUser({
    value: "示例村", oltIds: ["olt-a"], oltId: "olt-a",
    pon: { chassis: "1", board: "2", pon: "3" },
    excludeOnuIds: ["1"], random: () => 0
  });
  assert.equal(result.candidate.name, "在线用户2");
  assert.equal(result.candidate.onu.onuId, "2");
});
