import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
process.env.OLT_MANAGER_DATA_DIR = await mkdtemp(join(tmpdir(), "olt-db-migrations-data-"));
const { createMigrationRunner } = await import("../src/db-migrations.mjs");
const { resolveTool } = await import("../src/runtime-paths.mjs");

function sqlite(databasePath, sql, { json = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = ["-batch", "-cmd", ".timeout 10000"];
    if (json) args.push("-json");
    args.push(databasePath);
    const child = spawn(resolveTool("sqlite3"), args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolve(stdout.trim())
      : reject(new Error(stderr || `sqlite3 exited with ${code}`)));
    child.stdin.end(sql);
  });
}

function runnerFor(databasePath, migrations) {
  return createMigrationRunner({
    runSql: (sql) => sqlite(databasePath, sql),
    querySql: async (sql) => {
      const output = await sqlite(databasePath, sql, { json: true });
      return output ? JSON.parse(output) : [];
    },
    migrations
  });
}

function sampleMigrations({ failing = false } = {}) {
  return [
    {
      version: 1,
      name: "create-legacy-records",
      checksum: "test-v1",
      sql: "CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY, value TEXT NOT NULL);"
    },
    {
      version: 2,
      name: "add-migrated-flag",
      checksum: failing ? "test-v2-failure" : "test-v2",
      up: async ({ query }) => {
        const columns = await query("PRAGMA table_info(records);");
        if (failing) return "ALTER TABLE records ADD COLUMN migrated INTEGER NOT NULL DEFAULT 1;\nTHIS IS NOT SQL;";
        return columns.some((column) => column.name === "migrated")
          ? "UPDATE records SET migrated = 1;"
          : "ALTER TABLE records ADD COLUMN migrated INTEGER NOT NULL DEFAULT 1;";
      }
    }
  ];
}

test("empty SQLite database runs all migrations and records metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "olt-db-migrations-empty-"));
  const databasePath = join(root, "empty.sqlite");
  const result = await runnerFor(databasePath, sampleMigrations())();
  assert.deepEqual(result.applied.map((migration) => migration.version), [1, 2]);
  const rows = JSON.parse(await sqlite(databasePath, "SELECT version, name, checksum, duration_ms FROM schema_migrations ORDER BY version;", { json: true }));
  assert.deepEqual(rows.map((row) => [row.version, row.name, row.checksum]), [
    [1, "create-legacy-records", "test-v1"],
    [2, "add-migrated-flag", "test-v2"]
  ]);
});

test("legacy SQLite database upgrades without replacing existing data", async () => {
  const root = await mkdtemp(join(tmpdir(), "olt-db-migrations-legacy-"));
  const databasePath = join(root, "legacy.sqlite");
  await sqlite(databasePath, "CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO records VALUES (7, '现场数据');");
  await runnerFor(databasePath, sampleMigrations())();
  const rows = JSON.parse(await sqlite(databasePath, "SELECT id, value, migrated FROM records;", { json: true }));
  assert.deepEqual(rows, [{ id: 7, value: "现场数据", migrated: 1 }]);
});

test("restarting the migration runner is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "olt-db-migrations-repeat-"));
  const databasePath = join(root, "repeat.sqlite");
  const migrations = sampleMigrations();
  await runnerFor(databasePath, migrations)();
  const second = await runnerFor(databasePath, migrations)();
  assert.deepEqual(second.applied, []);
  const [{ count }] = JSON.parse(await sqlite(databasePath, "SELECT count(*) AS count FROM schema_migrations;", { json: true }));
  assert.equal(count, 2);
});

test("failed migration rolls back its schema changes and metadata record", async () => {
  const root = await mkdtemp(join(tmpdir(), "olt-db-migrations-failure-"));
  const databasePath = join(root, "failure.sqlite");
  await assert.rejects(runnerFor(databasePath, sampleMigrations({ failing: true }))(), /not sql|syntax/i);
  const migrations = JSON.parse(await sqlite(databasePath, "SELECT version FROM schema_migrations ORDER BY version;", { json: true }));
  assert.deepEqual(migrations, [{ version: 1 }]);
  const columns = JSON.parse(await sqlite(databasePath, "PRAGMA table_info(records);", { json: true }));
  assert.equal(columns.some((column) => column.name === "migrated"), false);
});

test("database restore invokes the same migration runner", async () => {
  const dataDir = process.env.OLT_MANAGER_DATA_DIR;
  const db = await import(`../src/db.mjs?db-migrations-test=${Date.now()}`);
  await db.initDb();

  const sourceRoot = await mkdtemp(join(tmpdir(), "olt-db-migrations-restore-source-"));
  const sourcePath = join(sourceRoot, "legacy-backup.sqlite");
  await sqlite(sourcePath, `CREATE TABLE olts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    version TEXT NOT NULL, host TEXT NOT NULL UNIQUE, snmp_port INTEGER NOT NULL,
    read_community TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE pon_ports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, olt_ip TEXT NOT NULL,
    pon_port TEXT NOT NULL, address TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO olts (id, name, vendor, model, version, host, snmp_port, read_community) VALUES ('legacy', 'Legacy', 'zte', 'C300', 'old', '192.0.2.10', 161, 'public');
  INSERT INTO pon_ports (olt_ip, pon_port, address) VALUES ('192.0.2.10', '1/2/3', '现场地址');`);
  await db.restoreDatabaseBackup(await readFile(sourcePath));

  const targetPath = join(dataDir, "olt-manager.sqlite");
  const migrations = JSON.parse(await sqlite(targetPath, "SELECT version, name FROM schema_migrations ORDER BY version;", { json: true }));
  assert.deepEqual(migrations, [
    { version: 1, name: "baseline-schema" },
    { version: 2, name: "legacy-schema-and-data-reconciliation" },
    { version: 3, name: "merged-onu-durable-recovery-state" },
    { version: 4, name: "resource-sync-operation-schedule" },
    { version: 5, name: "nmse-boss-incremental-watermark-and-events" },
    { version: 6, name: "nmse-boss-semantic-fields" },
    { version: 7, name: "nmse-boss-coverage-through" },
    { version: 8, name: "oss-resource-local-password" },
    { version: 9, name: "nmse-boss-name-history" },
    { version: 10, name: "merged-onu-network-duplicate-audit" },
    { version: 11, name: "bot-ai-system-config" },
    { version: 12, name: "wecom-bot-system-config" },
    { version: 13, name: "config-templates-editor-fields" },
    { version: 14, name: "optical-baseline-and-village-regions" },
    { version: 15, name: "merged-onu-sync-run-summary" },
    { version: 16, name: "village-region-pon-bindings" },
    { version: 17, name: "agent-memory-review-and-user-corrections" },
    { version: 18, name: "field-archive-outages-cable-groups-questions" },
    { version: 19, name: "config-template-input-params" },
    { version: 20, name: "village-region-transfer" },
    { version: 21, name: "feishu-query-logs-and-learning" },
    { version: 22, name: "onu-places" },
    { version: 23, name: "pon-place-assignments" },
    { version: 24, name: "pon-row-place-assignments" },
    { version: 25, name: "optical-sample-source" },
    { version: 26, name: "feishu-edit-requests" },
    { version: 27, name: "boss-query-content-and-recent-installs" },
    { version: 28, name: "feishu-edit-request-row-address" },
    { version: 29, name: "conversation-debug-logs" },
    { version: 30, name: "quota-budget" },
    { version: 31, name: "quota-learned-phrases" },
    { version: 32, name: "quota-common-items" },
    { version: 33, name: "feishu-card-bindings" },
    { version: 34, name: "place-rule-village" }
  ]);
  const placeRuleColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(place_rules);", { json: true }));
  assert.equal(placeRuleColumns.some((column) => column.name === "village"), true);
  const snapshotColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(merged_onu_snapshots);", { json: true }));
  assert.ok(["village", "village_group", "community", "place_source"].every((name) => snapshotColumns.some((column) => column.name === name)));
  const sampleColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(onu_optical_nightly_samples);", { json: true }));
  assert.equal(sampleColumns.find((column) => column.name === "source")?.dflt_value, "'snmp'");
  const networkColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(merged_onu_network_snapshots);", { json: true }));
  assert.equal(networkColumns.some((column) => column.name === "duplicate_count"), true);
  assert.equal(networkColumns.some((column) => column.name === "duplicate_conflicts_json"), true);
  const oltColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(olts);", { json: true }));
  assert.equal(oltColumns.some((column) => column.name === "telnet_password"), true);
  const ponRows = JSON.parse(await sqlite(targetPath, "SELECT olt_ip, chassis, board, pon, pon_port, address FROM pon_ports;", { json: true }));
  assert.deepEqual(ponRows, [{ olt_ip: "192.0.2.10", chassis: "1", board: "2", pon: "3", pon_port: "1/2/3", address: "现场地址" }]);

  const alreadyMigratedRoot = await mkdtemp(join(tmpdir(), "olt-db-migrations-oss-password-"));
  const alreadyMigratedPath = join(alreadyMigratedRoot, "missing-password.sqlite");
  await sqlite(alreadyMigratedPath, `CREATE TABLE olts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    device_profile TEXT NOT NULL DEFAULT '', version TEXT NOT NULL, host TEXT NOT NULL UNIQUE,
    snmp_port INTEGER NOT NULL DEFAULT 161, read_community TEXT NOT NULL,
    telnet_port INTEGER NOT NULL DEFAULT 23, telnet_username TEXT NOT NULL DEFAULT '',
    telnet_password TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE pon_ports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, olt_ip TEXT NOT NULL,
    chassis TEXT NOT NULL DEFAULT '', board TEXT NOT NULL DEFAULT '', pon TEXT NOT NULL DEFAULT '',
    pon_port TEXT NOT NULL, outer_vlan TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE oss_resource_config (
    id INTEGER PRIMARY KEY CHECK (id = 1), auth_base_url TEXT NOT NULL DEFAULT '',
    ngb_base_url TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
    organization_name TEXT NOT NULL DEFAULT '', room_name TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, duration_ms INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO olts (id, name, vendor, model, version, host, read_community)
    VALUES ('existing', 'Existing', 'zte', 'C300', 'old', '192.0.2.20', 'public');
  INSERT INTO pon_ports (olt_ip, chassis, board, pon, pon_port, address)
    VALUES ('192.0.2.20', '1', '1', '1', '1/1/1', '既有地址');
  INSERT INTO oss_resource_config (id, auth_base_url, ngb_base_url, username, organization_name, room_name)
    VALUES (1, 'http://auth.example.test', 'http://ngb.example.test', 'existing-user', 'existing-org', 'existing-room');
  INSERT INTO schema_migrations (version, name, checksum) VALUES
    (1, 'baseline-schema', 'olt-manager-baseline-schema-v1'),
    (2, 'legacy-schema-and-data-reconciliation', 'olt-manager-legacy-reconciliation-v2'),
    (3, 'merged-onu-durable-recovery-state', 'olt-manager-merged-onu-durable-recovery-v3'),
    (4, 'resource-sync-operation-schedule', 'olt-manager-resource-sync-operation-schedule-v4'),
    (5, 'nmse-boss-incremental-watermark-and-events', 'olt-manager-nmse-boss-incremental-v5'),
    (6, 'nmse-boss-semantic-fields', 'olt-manager-nmse-boss-semantic-fields-v6'),
    (7, 'nmse-boss-coverage-through', 'olt-manager-nmse-boss-coverage-through-v7');`);

  await db.restoreDatabaseBackup(await readFile(alreadyMigratedPath));
  const upgradedColumns = JSON.parse(await sqlite(targetPath, "PRAGMA table_info(oss_resource_config);", { json: true }));
  assert.equal(upgradedColumns.some((column) => column.name === "password"), true);
  const upgradedMigrations = JSON.parse(await sqlite(targetPath, "SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1;", { json: true }));
  assert.deepEqual(upgradedMigrations, [{ version: 34, name: "place-rule-village" }]);
  await db.saveOssResourceConfig({
    authBaseUrl: "http://auth.example.test",
    ngbBaseUrl: "http://ngb.example.test",
    username: "existing-user",
    password: "test-only-password",
    organizationName: "existing-org",
    roomName: "existing-room"
  });
  assert.equal(await db.getOssResourcePassword(), "test-only-password");
});

test("迁移 v24：按口指定的归属展开到该口在 PON 台账里的每一行", async () => {
  const dataDir = process.env.OLT_MANAGER_DATA_DIR;
  const db = await import(`../src/db.mjs?db-migrations-v24=${Date.now()}`);
  await db.initDb();
  const sourceRoot = await mkdtemp(join(tmpdir(), "olt-db-migrations-v24-"));
  const sourcePath = join(sourceRoot, "v23-backup.sqlite");
  await sqlite(sourcePath, `CREATE TABLE olts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    version TEXT NOT NULL, host TEXT NOT NULL UNIQUE, snmp_port INTEGER NOT NULL,
    read_community TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE pon_ports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, olt_ip TEXT NOT NULL, chassis TEXT NOT NULL DEFAULT '', board TEXT NOT NULL DEFAULT '',
    pon TEXT NOT NULL DEFAULT '', pon_port TEXT NOT NULL, outer_vlan TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE pon_place_assignments (
    olt_ip TEXT NOT NULL, board TEXT NOT NULL, pon TEXT NOT NULL, village TEXT NOT NULL DEFAULT '', village_group TEXT NOT NULL DEFAULT '',
    community TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (olt_ip, board, pon)
  );
  INSERT INTO olts (id, name, vendor, model, version, host, snmp_port, read_community) VALUES ('o', 'O', 'zte', 'C300', 'v', '10.0.0.9', 161, 'public');
  INSERT INTO pon_ports (olt_ip, chassis, board, pon, pon_port, address) VALUES
    ('10.0.0.9', '1', '2', '11', '1/2/11', '东宝路67号'), ('10.0.0.9', '1', '2', '11', '1/2/11', '丰泰 凌峰5-8栋光纤'), ('10.0.0.9', '1', '2', '12', '1/2/12', '别处');
  INSERT INTO pon_place_assignments (olt_ip, board, pon, village, village_group) VALUES ('10.0.0.9', '2', '11', '厚街村', '下栅'), ('10.0.0.9', '9', '9', '赤岭村', '');`);
  await db.restoreDatabaseBackup(await readFile(sourcePath));
  const rows = JSON.parse(await sqlite(join(dataDir, "olt-manager.sqlite"), "SELECT board, pon, address, village, village_group FROM pon_place_assignments ORDER BY board, pon, address;", { json: true }));
  assert.deepEqual(rows, [
    { board: "2", pon: "11", address: "东宝路67号", village: "厚街村", village_group: "下栅" },
    { board: "2", pon: "11", address: "丰泰凌峰5-8栋光纤", village: "厚街村", village_group: "下栅" },
    { board: "9", pon: "9", address: "", village: "赤岭村", village_group: "" }
  ]);
});

test("迁移 v27：已配置过一期网管的沿用“厚街镇”作为查询镇区，未配置的留空", async () => {
  const dataDir = process.env.OLT_MANAGER_DATA_DIR;
  const db = await import(`../src/db.mjs?db-migrations-v27=${Date.now()}`);
  await db.initDb();
  const sourceRoot = await mkdtemp(join(tmpdir(), "olt-db-migrations-v27-"));
  const sourcePath = join(sourceRoot, "v26-backup.sqlite");
  await sqlite(sourcePath, `CREATE TABLE olts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    version TEXT NOT NULL, host TEXT NOT NULL UNIQUE, snmp_port INTEGER NOT NULL,
    read_community TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE pon_ports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, olt_ip TEXT NOT NULL, chassis TEXT NOT NULL DEFAULT '', board TEXT NOT NULL DEFAULT '',
    pon TEXT NOT NULL DEFAULT '', pon_port TEXT NOT NULL, outer_vlan TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE resource_management_config (
    id INTEGER PRIMARY KEY CHECK (id = 1), server_url TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
    password TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO resource_management_config (id, server_url, username, password) VALUES (1, 'http://nmse.example.test', 'u', 'p');`);
  await db.restoreDatabaseBackup(await readFile(sourcePath));
  const rows = JSON.parse(await sqlite(join(dataDir, "olt-manager.sqlite"), "SELECT boss_query_content FROM resource_management_config;", { json: true }));
  assert.deepEqual(rows, [{ boss_query_content: "厚街镇" }]);
  assert.equal(await db.getBossQueryContent(), "厚街镇");
  const tables = JSON.parse(await sqlite(join(dataDir, "olt-manager.sqlite"), "SELECT name FROM sqlite_master WHERE name IN ('boss_recent_installs', 'boss_recent_install_runs') ORDER BY name;", { json: true }));
  assert.deepEqual(tables.map((row) => row.name), ["boss_recent_install_runs", "boss_recent_installs"]);
});
