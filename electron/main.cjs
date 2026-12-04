const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } = require("electron");
const { createFeishuStateStore } = require("./feishu-state-store.cjs");
const { createFeishuCredentialStore } = require("./feishu-credential-store.cjs");
const { createCombinedBackupService } = require("./combined-backup.cjs");
const {
  applyAndSuperviseRestart,
  applyStagedUpdate,
  checkRemoteUpdate,
  downloadAndStageUpdate,
  normalizeBaseUrl,
  readUpdateSettings,
  stageLocalUpdate,
  spawnUpdateApplier,
  writeUpdateSettings,
} = require("./update-manager.cjs");
const { UPDATE_PUBLIC_KEY } = require("./update-public-key.cjs");
const { spawn } = require("node:child_process");
const { createFeishuProductionRuntime } = require("../src/feishu/production-runtime.cjs");

let mainWindow;
let tray;
let serverHandle;
let runtimeLifecycle;
let runtimeShutdownPromise;
let feishuSdk;
let languageProvider;
let feishuStateStore;
let feishuCredentialStore;
let feishuSubsystem;
let combinedBackupService;
let databaseModule;
let feishuInitialized = false;
let serverPiAgentEngine;
let serverQuestionRecorder = null;
let serverFeishuQueryLearning = null;
let serverFeishuEditRequests = null;
let serverQuotaService = null;
let serverFeishuCardBindingStore = null;
let serverFeishuRecentInstalls = null;
let serverConversationLogRecorder = null;
const terminalSessions = new Map();
let stagedManualUpdate;
let pendingShowMainWindow = false;
let isQuitting = false;
let creatingWindowPromise = null;

async function chooseManualUpdate() {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: "选择手动增量更新包（ZIP 压缩包或 latest.json）",
    properties: ["openFile"],
    filters: [{ name: "OLT Manager 更新包 (*.zip, latest.json)", extensions: ["zip", "json"] }]
  });
  if (picked.canceled || !picked.filePaths[0]) return { cancelled: true, available: false };
  const staged = await stageLocalUpdate({
    manifestPath: picked.filePaths[0],
    currentVersion: app.getVersion(),
    userDataPath: app.getPath("userData")
  });
  stagedManualUpdate = staged.available ? staged : undefined;
  return {
    ...staged,
    packageName: path.basename(picked.filePaths[0])
  };
}

async function installManualUpdate() {
  if (!stagedManualUpdate?.stageRoot) throw new Error("请先选择并校验手动增量更新包。");
  const launcher = spawnUpdateApplier({
    stageRoot: stagedManualUpdate.stageRoot,
    targetRoot: appRoot(),
    parentPid: process.pid,
    superviseRestart: true,
    relaunchArgs: process.argv.slice(1)
  });
  const version = stagedManualUpdate.version;
  stagedManualUpdate = undefined;
  setImmediate(() => {
    void closeRuntimeResources().then(() => app.exit(0));
  });
  return { available: true, version, restarting: true, updaterPid: launcher.pid };
}

function parseApplyUpdateArgs(argv = process.argv) {
  const index = argv.indexOf("--apply-update");
  if (index < 0) return null;
  const stageRoot = argv[index + 1];
  const targetRoot = argv[index + 2];
  const parentPid = Number(argv[index + 3]);
  if (!stageRoot || !targetRoot || !Number.isInteger(parentPid) || parentPid <= 0) {
    throw new Error("更新启动参数不完整。");
  }
  const superviseRestart = argv[index + 4] === "--supervise-restart";
  return { stageRoot, targetRoot, parentPid, superviseRestart, relaunchArgs: superviseRestart ? argv.slice(index + 5) : [] };
}

const updateMarkerPath = () => path.join(app.getPath("userData"), "updates", "restart-confirmed");

async function runApplyUpdate(request) {
  try {
    if (request.superviseRestart) {
      const result = await applyAndSuperviseRestart({
        ...request,
        markerPath: updateMarkerPath(),
        userDataPath: app.getPath("userData"),
        launch: ({ confirm }) => {
          const child = spawn(process.execPath, request.relaunchArgs, {
            detached: true,
            stdio: "ignore",
            windowsHide: false,
            env: { ...process.env, ...(confirm ? { OLT_MANAGER_CONFIRM_UPDATE: "1" } : {}) }
          });
          child.unref();
          return child;
        }
      });
      appendDiagnostics("auto update finished", JSON.stringify(result));
      app.exit(result.ok ? 0 : 1);
      return;
    }
    await applyStagedUpdate(request);
    app.exit(0);
  } catch (error) {
    appendDiagnostics("update apply failed", error?.stack || error?.message || String(error));
    app.exit(1);
  }
}

let startupInProgress = true;

function autoUpdateSplash(version) {
  const splash = new BrowserWindow({ width: 360, height: 120, frame: false, resizable: false, show: true, title: "OLT Manager" });
  const html = `<meta charset="utf-8"><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font:16px sans-serif;background:#fff;color:#1f2937">正在更新到 v${version}，请稍候……</body>`;
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  return splash;
}

/** 启动时查双岗服务器（ADR-093）。返回 true 表示已交给更新进程，本进程要退出；其它情况一律继续用当前版本启动。 */
async function runAutoUpdate() {
  // 刚被更新进程拉起时不再查：这时再更新一次，更新进程会把退出当成启动失败而回滚
  if (!app.isPackaged || process.env.OLT_MANAGER_CONFIRM_UPDATE) return false;
  const userDataPath = app.getPath("userData");
  const settings = await readUpdateSettings(userDataPath);
  if (!settings.baseUrl) return false;
  const remember = (ok, message, version = "") => writeUpdateSettings(userDataPath, { lastResult: { at: new Date().toISOString(), ok, version, message } }).catch(() => {});
  let splash = null;
  try {
    const checked = await checkRemoteUpdate({ baseUrl: settings.baseUrl, currentVersion: app.getVersion(), publicKey: UPDATE_PUBLIC_KEY, skipVersion: settings.skipVersion });
    appendDiagnostics("auto update check", checked.reason || `found v${checked.version}`);
    if (!checked.available) {
      // 不覆盖更新进程刚写的结果，“系统更新”页要能看到“已自动更新到 / 已恢复旧版本”
      if (settings.lastResult?.version !== checked.version) await remember(true, checked.reason, checked.version);
      return false;
    }
    splash = autoUpdateSplash(checked.version);
    const staged = await downloadAndStageUpdate({ baseUrl: settings.baseUrl, channel: checked.channel, currentVersion: app.getVersion(), userDataPath });
    spawnUpdateApplier({ stageRoot: staged.stageRoot, targetRoot: appRoot(), parentPid: process.pid, superviseRestart: true, relaunchArgs: process.argv.slice(1) });
    app.exit(0);
    return true;
  } catch (error) {
    appendDiagnostics("auto update skipped", error?.stack || error?.message || String(error));
    await remember(false, `自动更新没有完成，继续使用当前版本：${error.message || error}`);
    return false;
  } finally {
    if (splash && !splash.isDestroyed()) splash.destroy();
  }
}

async function startApp() {
  let handedOver = false;
  try {
    handedOver = await runAutoUpdate();
  } catch (error) {
    appendDiagnostics("auto update failed", error?.stack || error?.message || String(error));
  }
  if (handedOver) return;
  try {
    await createWindow();
  } catch (error) {
    appendDiagnostics("createWindow failed", error?.stack || error?.message || String(error));
    if (process.env.OLT_MANAGER_CONFIRM_UPDATE) {
      app.exit(1);
      return;
    }
  } finally {
    startupInProgress = false;
  }
}

async function readAutoUpdateSettings() {
  const { baseUrl = "", lastResult = null, skipVersion = "" } = await readUpdateSettings(app.getPath("userData"));
  return { baseUrl, lastResult, skipVersion, packaged: app.isPackaged };
}

async function saveAutoUpdateSettings(_event, value = {}) {
  await writeUpdateSettings(app.getPath("userData"), { baseUrl: normalizeBaseUrl(value.baseUrl) });
  return readAutoUpdateSettings();
}

/** “系统更新”页的“测试连接”：只查版本，不下载、不安装。 */
async function testAutoUpdateServer(_event, value = {}) {
  const { skipVersion } = await readUpdateSettings(app.getPath("userData"));
  const checked = await checkRemoteUpdate({ baseUrl: normalizeBaseUrl(value.baseUrl), currentVersion: app.getVersion(), publicKey: UPDATE_PUBLIC_KEY, skipVersion });
  return { available: checked.available, version: checked.version || "", reason: checked.reason || "" };
}

const TRAY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 256 256">
  <rect x="12" y="12" width="232" height="232" rx="54" fill="#2563eb"/>
  <g stroke="#e0f2fe" stroke-width="22" stroke-linecap="round"><path d="M92 128L196 64M92 128L196 109M92 128L196 147M92 128L196 192"/></g>
  <path d="M44 128H92" stroke="#fff" stroke-width="24" stroke-linecap="round"/>
  <circle cx="92" cy="128" r="26" fill="#fff"/>
</svg>`;

function appRoot() {
  return app.getAppPath();
}

function configureRuntimePaths() {
  const root = appRoot();
  const userData = app.getPath("userData");
  const sqliteExe = process.platform === "win32" ? "sqlite3.exe" : "sqlite3";
  const bundledSqliteCandidates = [
    path.join(root, "bin", process.platform, sqliteExe),
    path.join(process.resourcesPath || "", "bin", process.platform, sqliteExe)
  ];
  const bundledSqlite = bundledSqliteCandidates.find((candidate) => candidate && fs.existsSync(candidate));
  process.env.OLT_MANAGER_APP_ROOT = root;
  process.env.OLT_MANAGER_STATIC_DIR = path.join(root, "dist");
  process.env.OLT_MANAGER_SEED_DIR = path.join(root, "data");
  process.env.OLT_MANAGER_DATA_DIR = path.join(userData, "data");
  if (bundledSqlite) {
    process.env.OLT_MANAGER_SQLITE_BIN = bundledSqlite;
  }
}

function configureFeishuRuntimeDependencies() {
  const candidates = [
    path.join(process.resourcesPath || "", "feishu-runtime", "node_modules"),
    path.join(appRoot(), "build", "feishu-runtime", "node_modules")
  ];
  const runtimeNodeModules = candidates.find((candidate) => fs.existsSync(candidate));
  if (!runtimeNodeModules) return;
  process.env.NODE_PATH = [runtimeNodeModules, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  Module._initPaths();
  appendDiagnostics("Feishu runtime dependencies", runtimeNodeModules);
}

function diagnosticsPath() {
  return path.join(app.getPath("userData"), "startup-diagnostics.log");
}

function appendDiagnostics(message, detail = "") {
  try {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    const text = [
      `[${new Date().toISOString()}] ${message}`,
      detail ? String(detail) : "",
      ""
    ].join("\n");
    fs.appendFileSync(diagnosticsPath(), text, "utf8");
  } catch {
    // Startup diagnostics must never prevent the app from showing its real error.
  }
}

function createTrayIcon() {
  const trayIconPath = path.join(appRoot(), "assets", "generated", "olt-manager-16.png");
  const packagedIcon = nativeImage.createFromPath(trayIconPath);
  if (!packagedIcon.isEmpty()) return packagedIcon.resize({ width: 16, height: 16 });
  const executableIcon = nativeImage.createFromPath(process.execPath);
  if (!executableIcon.isEmpty()) return executableIcon.resize({ width: 16, height: 16 });
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(TRAY_ICON_SVG).toString("base64")}`;
  return nativeImage.createFromDataURL(dataUrl).resize({ width: 16, height: 16 });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingShowMainWindow = true;
    return;
  }
  pendingShowMainWindow = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  tray = new Tray(createTrayIcon());
  tray.setToolTip("OLT Manager");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "显示 OLT Manager", click: showMainWindow },
    { type: "separator" },
    { label: "退出", click: () => { isQuitting = true; app.quit(); } }
  ]));
  tray.on("click", showMainWindow);
}

async function startLocalServer() {
  configureRuntimePaths();
  configureFeishuRuntimeDependencies();
  appendDiagnostics("runtime paths", JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    osRelease: os.release(),
    appRoot: appRoot(),
    resourcesPath: process.resourcesPath,
    userData: app.getPath("userData"),
    dataDir: process.env.OLT_MANAGER_DATA_DIR,
    seedDir: process.env.OLT_MANAGER_SEED_DIR,
    sqliteBin: process.env.OLT_MANAGER_SQLITE_BIN || "",
    sqliteCandidates: [
      path.join(appRoot(), "bin", process.platform, process.platform === "win32" ? "sqlite3.exe" : "sqlite3"),
      path.join(process.resourcesPath || "", "bin", process.platform, process.platform === "win32" ? "sqlite3.exe" : "sqlite3")
    ]
  }, null, 2));
  const serverModuleUrl = pathToFileURL(path.join(appRoot(), "src", "server.mjs")).href;
  const lifecycleModuleUrl = pathToFileURL(path.join(appRoot(), "src", "runtime-lifecycle.mjs")).href;
  const { createRuntimeLifecycle } = await import(lifecycleModuleUrl);
  runtimeLifecycle ??= createRuntimeLifecycle({ closeTimeoutMs: 1_500 });
  const serverModule = await import(serverModuleUrl);
  const { startServer, setPiAgentLanguageConfigProvider, piAgentEngine, questionRecorder, feishuQueryLearning, feishuEditRequests, feishuRecentInstalls, conversationLogRecorder, quotaService, feishuCardBindingStore } = serverModule;
  serverFeishuQueryLearning = feishuQueryLearning || null;
  serverFeishuEditRequests = feishuEditRequests || null;
  serverQuotaService = quotaService || null;
  serverFeishuCardBindingStore = feishuCardBindingStore || null;
  serverFeishuRecentInstalls = feishuRecentInstalls || null;
  serverConversationLogRecorder = conversationLogRecorder || null;
  serverPiAgentEngine = piAgentEngine;
  serverQuestionRecorder = questionRecorder || null;
  if (typeof setPiAgentLanguageConfigProvider === "function") {
    setPiAgentLanguageConfigProvider(async () => {
      try {
        await ensureCombinedBackupService();
        const current = await feishuStateStore?.read?.();
        const language = activeModelConfig(current);
        if (!language) return null;
        const apiKey = await feishuCredentialStore?.readSecret?.(language.credentialReference);
        return {
          endpoint: language.endpoint,
          model: language.model,
          apiKey,
          format: language.format || "chat-completions"
        };
      } catch {
        return null;
      }
    });
  }
  return runtimeLifecycle.start(() => startServer({
    host: "127.0.0.1",
    port: 8787
  }));
}

async function loadModule(relativePath) {
  return import(pathToFileURL(path.join(appRoot(), relativePath)).href);
}

async function ensureCombinedBackupService() {
  if (combinedBackupService) return;
  databaseModule ??= await loadModule(path.join("src", "db.mjs"));
  feishuStateStore ??= createFeishuStateStore({
    dataDirectory: app.getPath("userData"),
    safeStorage
  });
  feishuCredentialStore ??= createFeishuCredentialStore({
    dataDirectory: app.getPath("userData"),
    safeStorage
  });
  combinedBackupService = createCombinedBackupService({
    dataDirectory: process.env.OLT_MANAGER_DATA_DIR,
    feishuDataDirectory: app.getPath("userData"),
    safeStorage,
    exportDatabaseBackup: databaseModule.exportDatabaseBackup,
    validateDatabaseBackup: databaseModule.validateDatabaseBackup,
    restoreDatabaseBackup: databaseModule.restoreDatabaseBackup,
    createStateStore: createFeishuStateStore,
    createCredentialStore: createFeishuCredentialStore,
    afterCrossPlatformRestore: databaseModule.pauseScheduledWorkForCopy
  });
}

async function initializeFeishu() {
  if (feishuInitialized) return;
  const [{ createFeishuSubsystem }, { createInProcessFeishuGateway }, { createFeishuQueryApplication }, languageProviderModule] = await Promise.all([
    loadModule(path.join("src", "feishu", "subsystem.mjs")),
    loadModule(path.join("src", "feishu", "gateway-contract.mjs")),
    loadModule(path.join("src", "feishu", "application.mjs")),
    loadModule(path.join("src", "feishu", "production-language-provider.mjs"))
  ]);
  languageProvider ??= languageProviderModule;
  await ensureCombinedBackupService();
  const gateway = createInProcessFeishuGateway({ gateway: serverHandle.gateway });
  feishuSubsystem ??= createFeishuSubsystem({
    stateStore: feishuStateStore,
    gateway,
    runtimeFactory: ({ gateway: runtimeGateway, stateStore: runtimeStateStore }) => {
      let runtime;
      const interpret = async (input) => {
        const current = await runtimeStateStore.read();
        const language = activeModelConfig(current);
        // 没配大模型时只用本地规则：认不出的请用户换个说法
        if (!language) {
          return languageProvider.localInterpretation(input) ||
            { type: "clarification", version: input.contractVersion, question: "没认出要查什么，请说姓名、电话、LOID 或地址。" };
        }
        const provider = languageProvider.createProductionLanguageProvider({
          providerName: language.providerName,
          endpoint: language.endpoint,
          model: language.model,
          format: language.format,
          credentialReference: language.credentialReference,
          readSecret: (reference) => feishuCredentialStore.readSecret(reference)
        });
        return provider(input);
      };
      // 定额模式（ADR-092）：本地规则拿不准的说法交给同一个大模型理解。
      const askQuotaModel = async (request) => {
        const current = await runtimeStateStore.read();
        const language = activeModelConfig(current);
        if (!language) throw new Error("还没有配置大模型");
        const complete = languageProvider.createLanguageCompletion({
          providerName: language.providerName,
          endpoint: language.endpoint,
          model: language.model,
          format: language.format,
          credentialReference: language.credentialReference,
          readSecret: (reference) => feishuCredentialStore.readSecret(reference)
        });
        return complete(request);
      };
      const application = createFeishuQueryApplication({
        stateStore: runtimeStateStore,
        gateway: runtimeGateway,
        interpret,
        piAgentEngine: serverPiAgentEngine,
        fieldRecorder: serverQuestionRecorder,
        queryLearning: serverFeishuQueryLearning,
        editRequests: serverFeishuEditRequests,
        recentInstalls: serverFeishuRecentInstalls,
        quotaService: serverQuotaService,
        quotaModel: askQuotaModel,
        cardBindingStore: serverFeishuCardBindingStore,
        conversationLog: serverConversationLogRecorder,
        send: (chatId, reply, options) => runtime.sendReply(chatId, reply, options)
      });
      const dispatch = async ({ kind, event }) => {
        if (kind === "menu") return application.handleMenu(event);
        return kind === "message"
          ? application.handleMessage(event)
          : application.handleCallback(event);
      };
      runtime = createFeishuProductionRuntime({
        sdk: feishuSdk ??= require("@larksuiteoapi/node-sdk"),
        readSecret: (reference) => feishuCredentialStore.readSecret(reference),
        onMessage: dispatch,
        log: (message, detail) => appendDiagnostics(message, detail)
      });
      serverHandle?.setFeishuEditRequesterNotifier?.(async (request) => {
        if (!request?.requesterChatId) return;
        const { oltIp: _oltIp, ...safeRequest } = request;
        await runtime.sendReply(request.requesterChatId, { kind: "edit-request-notice", request: safeRequest });
      });
      return runtime;
    }
  });
  try {
    await feishuSubsystem.initialize();
  } catch (err) {
    console.warn("[Feishu] 初始化失败，可能 safeStorage 密钥已变动，将使用默认/数据库配置:", err?.message || err);
  }

  try {
    databaseModule ??= await loadModule(path.join("src", "db.mjs"));
    const dbConfig = await databaseModule?.getBotAiConfig?.();
    if (dbConfig) {
      const currentState = feishuSubsystem.status()?.state;
      let appSecretValid = false;
      if (currentState?.app?.credentialReference) {
        try {
          const s = await feishuCredentialStore.readSecret(currentState.app.credentialReference);
          if (s) appSecretValid = true;
        } catch {}
      }
      if (!appSecretValid && dbConfig.feishuAppId && dbConfig.feishuAppSecret) {
        const ref = await feishuCredentialStore.writeSecret(dbConfig.feishuAppSecret, "feishu-app-secret");
        await feishuSubsystem.configureApp({ appId: dbConfig.feishuAppId, credentialReference: ref });
      }

      let langValid = false;
      if (currentState?.language?.credentialReference) {
        try {
          const s = await feishuCredentialStore.readSecret(currentState.language.credentialReference);
          if (s) langValid = true;
        } catch {}
      }
      // bot_ai_config 的 jev_* 列是历史命名，实际保存飞书查询大模型配置。
      if (!langValid && dbConfig.jevEndpoint && dbConfig.jevModel && dbConfig.jevApiKey) {
        const ref = await feishuCredentialStore.writeSecret(dbConfig.jevApiKey, "feishu-provider-key");
        await feishuSubsystem.configureLanguage({
          provider: "production",
          providerName: dbConfig.jevProviderName || "飞书查询大模型",
          endpoint: dbConfig.jevEndpoint,
          model: dbConfig.jevModel,
          format: dbConfig.jevFormat || "chat-completions",
          credentialReference: ref
        });
      }

      let piValid = false;
      if (currentState?.piAgentLanguage?.credentialReference) {
        try {
          const s = await feishuCredentialStore.readSecret(currentState.piAgentLanguage.credentialReference);
          if (s) piValid = true;
        } catch {}
      }
      if (!piValid && dbConfig.piModel && dbConfig.piApiKey) {
        const ref = await feishuCredentialStore.writeSecret(dbConfig.piApiKey, "feishu-pi-key");
        await feishuSubsystem.configurePiAgentLanguage({
          providerName: "pi-agent",
          endpoint: dbConfig.piEndpoint || "",
          model: dbConfig.piModel,
          format: "chat-completions",
          credentialReference: ref
        });
      }

      if (dbConfig.feishuEnabled && !feishuSubsystem.status().enabled) {
        const updated = feishuSubsystem.status()?.state;
        if (updated?.app?.appId && updated?.app?.credentialReference) {
          await feishuSubsystem.enable({
            appId: updated.app.appId,
            credentialReference: updated.app.credentialReference
          }).catch((e) => console.warn("[Feishu] 自愈启动失败:", e?.message || e));
        }
      }
    }
  } catch (err) {
    console.warn("[Feishu] 从 SQLite 自愈配置失败:", err?.message || err);
  }
  feishuInitialized = true;
}

async function syncBotAiConfigToDb(patch = {}) {
  try {
    databaseModule ??= await loadModule(path.join("src", "db.mjs"));
    if (typeof databaseModule?.saveBotAiConfig === "function") {
      await databaseModule.saveBotAiConfig(patch);
    }
  } catch (err) {
    console.warn("[BotAi] 同步配置到数据库失败:", err?.message || err);
  }
}

async function readFeishuSettings() {
  try {
    await initializeFeishu();
  } catch (err) {
    console.warn("[Feishu] initialize error:", err?.message || err);
  }
  let status = null;
  try {
    status = feishuSubsystem?.status();
  } catch {}
  const settings = status ? publicFeishuSettings(status) : {
    enabled: false,
    configured: false,
    connection: { state: "stopped", lastError: null },
    appId: "",
    credentialConfigured: false,
    languageProvider: "production",
    languageProviderName: "",
    languageEndpoint: "",
    languageModel: "",
    languageFormat: "responses",
    languageApiKeyConfigured: false,
    languageProviderReady: false,
    piAgentLanguageProviderName: "",
    piAgentLanguageEndpoint: "",
    piAgentLanguageModel: "",
    piAgentLanguageFormat: "chat-completions",
    piAgentLanguageApiKeyConfigured: false
  };

  let dbConfig = null;
  try {
    databaseModule ??= await loadModule(path.join("src", "db.mjs"));
    dbConfig = await databaseModule?.getBotAiConfig?.();
  } catch {}

  if (status?.state?.app?.credentialReference) {
    try {
      settings.appSecret = await feishuCredentialStore.readSecret(status.state.app.credentialReference);
    } catch {
      settings.appSecret = "";
    }
  }
  if (!settings.appSecret && dbConfig?.feishuAppSecret) {
    settings.appSecret = dbConfig.feishuAppSecret;
  }
  if (!settings.appId && dbConfig?.feishuAppId) {
    settings.appId = dbConfig.feishuAppId;
  }

  if (status.state.language?.credentialReference) {
    try {
      settings.languageApiKey = await feishuCredentialStore.readSecret(status.state.language.credentialReference);
    } catch {
      settings.languageApiKey = "";
    }
  }
  if (!settings.languageApiKey && dbConfig?.jevApiKey) {
    settings.languageApiKey = dbConfig.jevApiKey;
  }
  if (!settings.languageEndpoint && dbConfig?.jevEndpoint) {
    settings.languageEndpoint = dbConfig.jevEndpoint;
  }
  if (!settings.languageModel && dbConfig?.jevModel) {
    settings.languageModel = dbConfig.jevModel;
  }

  if (status.state.piAgentLanguage?.credentialReference) {
    try {
      settings.piAgentLanguageApiKey = await feishuCredentialStore.readSecret(status.state.piAgentLanguage.credentialReference);
    } catch {
      settings.piAgentLanguageApiKey = "";
    }
  }
  if (!settings.piAgentLanguageApiKey && dbConfig?.piApiKey) {
    settings.piAgentLanguageApiKey = dbConfig.piApiKey;
  }
  if (!settings.piAgentLanguageEndpoint && dbConfig?.piEndpoint) {
    settings.piAgentLanguageEndpoint = dbConfig.piEndpoint;
  }
  if (!settings.piAgentLanguageModel && dbConfig?.piModel) {
    settings.piAgentLanguageModel = dbConfig.piModel;
  }

  return settings;
}

async function exportFeishuCombinedBackup() {
  await ensureCombinedBackupService();
  return new Uint8Array(await combinedBackupService.exportBackup());
}

async function resetFeishuRuntimeForRestore() {
  try {
    await feishuSubsystem?.stop?.();
  } catch {
    // A corrupted or cross-platform state must not block local SQLite restore.
  }
    feishuSubsystem = undefined;
    feishuInitialized = false;
}

async function restoreFeishuCombinedBackup(_event, value = {}) {
  await ensureCombinedBackupService();
  await resetFeishuRuntimeForRestore();
  return combinedBackupService.restoreBackup(Buffer.from(value.bytes || []), { confirmed: value.confirmed === true });
}

async function restoreSqliteBackup(_event, value = {}) {
  if (value.confirmed !== true) throw new Error("还原 SQLite 备份需要明确确认。");
  await ensureCombinedBackupService();
  await databaseModule.restoreDatabaseBackup(Buffer.from(value.bytes || []));
  return { warnings: ["仅恢复了 SQLite 数据；Feishu 加密状态未变更。"] };
}

function publicFeishuSettings(status) {
  const language = status.state.language || {};
  return {
    enabled: status.enabled,
    configured: status.configured,
    connection: status.connection,
    appId: status.state.app.appId,
    credentialConfigured: Boolean(status.state.app.credentialReference),
    languageProvider: language.provider,
    languageProviderName: language.providerName || "",
    languageEndpoint: language.endpoint || "",
    languageModel: language.model || "",
    languageFormat: language.format || "chat-completions",
    languageApiKeyConfigured: Boolean(language.credentialReference),
    languageProviderReady: Boolean(activeModelConfig(status.state)),
    piAgentLanguageProviderName: status.state.piAgentLanguage?.providerName || "",
    piAgentLanguageEndpoint: status.state.piAgentLanguage?.endpoint || "",
    piAgentLanguageModel: status.state.piAgentLanguage?.model || "",
    piAgentLanguageFormat: status.state.piAgentLanguage?.format || "chat-completions",
    piAgentLanguageApiKeyConfigured: Boolean(status.state.piAgentLanguage?.credentialReference)
  };
}

// 大模型：飞书查询理解、定额模式和 Gd Agent 共用“大模型”卡片（piAgentLanguage）。
// 旧的“飞书查询大模型”（language）只在大模型卡片没填、且不是已移除的 Jev 配置时兜底。
function activeModelConfig(state) {
  const complete = (config) => Boolean(config?.endpoint && config?.model && config?.credentialReference);
  const primary = state?.piAgentLanguage || {};
  if (complete(primary)) return primary;
  const legacy = state?.language || {};
  const isJev = /^(typesafe(-ai)?\s*)?jev$/i.test(String(legacy.providerName || "").trim()) || /^jev/i.test(String(legacy.model || "").trim());
  if (!primary.endpoint && !primary.model && !primary.credentialReference && complete(legacy) && !isJev) return legacy;
  return null;
}

function normalizeFeishuAppId(appId, current) {
  const normalizedAppId = String(appId ?? current.app.appId ?? "").trim();
  if (!/^cli_[0-9a-fA-F]{16}$/.test(normalizedAppId)) {
    throw new Error("请输入有效的飞书APP ID（cli_ 开头的 16 位标识）。");
  }
  return normalizedAppId;
}

async function configureFeishuCredentials(_event, { appId, appSecret } = {}) {
  await initializeFeishu();
  const current = feishuSubsystem.status().state;
  const normalizedAppId = normalizeFeishuAppId(appId, current);
  let credentialReference = current.app.credentialReference;
  if (String(appSecret ?? "").trim()) {
    credentialReference = await feishuCredentialStore.writeSecret(appSecret);
  }
  if (!credentialReference) throw new Error("首次保存飞书机器人配置必须填写 APP SECRET。");
  const result = publicFeishuSettings(await feishuSubsystem.configure({
    appId: normalizedAppId,
    credentialReference,
    language: current.language
  }));
  await syncBotAiConfigToDb({
    feishuAppId: normalizedAppId,
    ...(appSecret ? { feishuAppSecret: String(appSecret).trim() } : {})
  });
  return result;
}

async function configureFeishuLanguageProvider(_event, {
  languageProviderName,
  languageEndpoint,
  languageModel,
  languageFormat,
  languageApiKey
} = {}) {
  await initializeFeishu();
  const current = feishuSubsystem.status().state;
  if (!current.app.appId || !current.app.credentialReference) {
    throw new Error("请先保存飞书APP ID和APP SECRET。");
  }
  const language = current.language || {};
  const providerName = String(languageProviderName || language.providerName || "飞书查询大模型").trim();
  const endpoint = languageProvider.normalizeLanguageProviderEndpoint(languageEndpoint || language.endpoint);
  const model = String(languageModel || language.model || "").trim();
  if (!model) throw new Error("请输入大模型默认模型。");
  const format = languageProvider.normalizeProviderFormat({
    providerName,
    endpoint,
    model,
    format: languageFormat || language.format
  });
  let languageCredentialReference = language.credentialReference;
  if (String(languageApiKey ?? "").trim()) {
    languageCredentialReference = await feishuCredentialStore.writeSecret(languageApiKey, "feishu-provider-key");
  }
  if (!languageCredentialReference) throw new Error("首次保存大模型配置必须填写 API KEY。");
  const nextLanguage = {
    ...language,
    provider: "production",
    providerName,
    endpoint,
    model,
    format,
    credentialReference: languageCredentialReference,
    syntheticDatasetAttestation: null
  };
  const hasPiAgentLanguage = current.piAgentLanguage?.endpoint &&
    current.piAgentLanguage?.model && current.piAgentLanguage?.credentialReference;
  const shouldMigrateLegacyPiAgentLanguage = !hasPiAgentLanguage &&
    language.endpoint && language.model && language.credentialReference;
  const piAgentLanguage = shouldMigrateLegacyPiAgentLanguage
    ? {
        providerName: language.providerName,
        endpoint: language.endpoint,
        model: language.model,
        format: language.format,
        credentialReference: language.credentialReference
      }
    : current.piAgentLanguage;
  const result = publicFeishuSettings(await feishuSubsystem.configure({
    appId: current.app.appId,
    credentialReference: current.app.credentialReference,
    language: nextLanguage,
    ...(piAgentLanguage ? { piAgentLanguage } : {})
  }));
  await syncBotAiConfigToDb({
    jevProviderName: providerName,
    jevEndpoint: endpoint,
    jevModel: model,
    jevFormat: format,
    ...(languageApiKey ? { jevApiKey: String(languageApiKey).trim() } : {})
  });
  return result;
}

async function configurePiAgentLanguageProvider(_event, {
  piAgentLanguageProviderName,
  piAgentLanguageEndpoint,
  piAgentLanguageModel,
  piAgentLanguageFormat,
  piAgentLanguageApiKey
} = {}) {
  await initializeFeishu();
  const current = feishuSubsystem.status().state;
  if (!current.app.appId || !current.app.credentialReference) {
    throw new Error("请先保存飞书APP ID和APP SECRET。");
  }
  const endpoint = languageProvider.normalizeLanguageProviderEndpoint(
    piAgentLanguageEndpoint || current.piAgentLanguage?.endpoint
  );
  const model = String(piAgentLanguageModel || current.piAgentLanguage?.model || "").trim();
  if (!model) throw new Error("请输入大模型默认模型。");
  const format = languageProvider.normalizeLanguageProviderFormat(
    piAgentLanguageFormat || current.piAgentLanguage?.format
  );
  let credentialReference = current.piAgentLanguage?.credentialReference || "";
  if (String(piAgentLanguageApiKey ?? "").trim()) {
    credentialReference = await feishuCredentialStore.writeSecret(piAgentLanguageApiKey, "pi-agent-provider-key");
  }
  if (!credentialReference) throw new Error("首次保存大模型配置必须填写 API KEY。");
  const piAgentLanguage = {
    ...(current.piAgentLanguage || {}),
    providerName: String(piAgentLanguageProviderName || current.piAgentLanguage?.providerName || "").trim(),
    endpoint,
    model,
    format,
    credentialReference
  };
  const result = publicFeishuSettings(await feishuSubsystem.configure({
    appId: current.app.appId,
    credentialReference: current.app.credentialReference,
    language: current.language,
    piAgentLanguage
  }));
  await syncBotAiConfigToDb({
    piProviderName: piAgentLanguage.providerName,
    piEndpoint: endpoint,
    piModel: model,
    piFormat: format,
    ...(piAgentLanguageApiKey ? { piApiKey: String(piAgentLanguageApiKey).trim() } : {})
  });
  return result;
}

async function enableFeishu() {
  await initializeFeishu();
  const current = feishuSubsystem.status().state;
  if (!current.app.appId || !current.app.credentialReference) throw new Error("请先保存 Feishu 应用配置。");
  await feishuSubsystem.enable({
    appId: current.app.appId,
    credentialReference: current.app.credentialReference
  });
  await syncBotAiConfigToDb({ feishuEnabled: true });
  return publicFeishuSettings(feishuSubsystem.status());
}

async function stopFeishu() {
  await initializeFeishu();
  const result = publicFeishuSettings(await feishuSubsystem.stop());
  await syncBotAiConfigToDb({ feishuEnabled: false });
  return result;
}


async function getSecretOlt(oltId) {
  const { getOlts } = await loadModule(path.join("src", "db.mjs"));
  const olts = await getOlts({ includeSecrets: true });
  const requestedId = oltId || olts[0]?.id;
  return olts.find((olt) => olt.id === requestedId);
}

function sendTerminalEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("terminal:event", event);
}

async function createTerminalSession(_event, { oltId } = {}) {
  const olt = await getSecretOlt(oltId);
  const { InteractiveTelnetSession, validateTelnetTarget } = await loadModule(path.join("src", "telnet-client.mjs"));
  const validation = validateTelnetTarget(olt);
  if (!validation.ok) throw new Error(validation.error);

  const sessionId = `terminal-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = new InteractiveTelnetSession(sessionId, olt);
  terminalSessions.set(sessionId, session);
  session.on("event", (event) => {
    sendTerminalEvent(event);
    if (["error", "disconnected"].includes(event.type)) terminalSessions.delete(sessionId);
  });
  session.connect();
  return { sessionId };
}

function sendTerminalInput(_event, { sessionId, input } = {}) {
  terminalSessions.get(sessionId)?.send(String(input || ""));
}

function resizeTerminal(_event, { sessionId, cols, rows } = {}) {
  terminalSessions.get(sessionId)?.resize(cols, rows);
}

// 逐行粘贴：只处理用户主动粘贴的文本，主进程按设备提示符控制节奏。
async function pasteTerminal(_event, { sessionId, lines } = {}) {
  const session = terminalSessions.get(sessionId);
  if (!session) throw new Error("终端会话不存在或已断开。");
  const { terminalPasteNeedsExtraEnter } = await loadModule(path.join("src", "terminal-paste.mjs"));
  const vendor = session.olt?.vendor;
  const commandLines = (Array.isArray(lines) ? lines : []).map(String).filter((line) => line.trim()).slice(0, 2000);
  return session.pasteLines(commandLines, {
    needsExtraEnter: (line) => terminalPasteNeedsExtraEnter(line, vendor),
    // Huawei 命令常以 { <cr>|... }: 询问可选参数，回车即按已输入内容执行（现场 MA5800 已确认）。
    confirmParameterPrompt: String(vendor || "").toLowerCase().includes("huawei"),
    onProgress: (progress) => sendTerminalEvent({ type: "paste-progress", sessionId, ...progress })
  });
}

function cancelTerminalPaste(_event, { sessionId } = {}) {
  terminalSessions.get(sessionId)?.cancelPaste();
}

function closeTerminal(_event, { sessionId } = {}) {
  const session = terminalSessions.get(sessionId);
  if (!session) return;
  session.close();
  terminalSessions.delete(sessionId);
}

function closeRuntimeResources() {
  if (runtimeShutdownPromise) return runtimeShutdownPromise;
  tray?.destroy();
  tray = undefined;
  for (const session of terminalSessions.values()) session.close();
  terminalSessions.clear();

  runtimeShutdownPromise = Promise.resolve(runtimeLifecycle?.close({ force: true }))
    .catch((error) => {
      appendDiagnostics("local server close failed", error?.stack || error?.message || String(error));
    });
  return runtimeShutdownPromise;
}

async function createWindow() {
  if (creatingWindowPromise) return creatingWindowPromise;
  creatingWindowPromise = createWindowInner().finally(() => {
    creatingWindowPromise = null;
  });
  return creatingWindowPromise;
}

async function createWindowInner() {
  try {
    serverHandle = await startLocalServer();
    appendDiagnostics("local server started", serverHandle.url);
  } catch (error) {
    appendDiagnostics("local server failed", error?.stack || error?.message || String(error));
    // 自动更新后的首次验证启动若失败，跳过阻塞弹窗直接退出，让监督进程立即回滚旧版本。
    if (process.env.OLT_MANAGER_CONFIRM_UPDATE) {
      app.exit(1);
      return;
    }
    await dialog.showMessageBox({
      type: "error",
      title: "OLT Manager 启动失败",
      message: "本地服务启动失败",
      detail: `${error.message || String(error)}\n\n诊断日志：${diagnosticsPath()}`
    });
    isQuitting = true;
    app.quit();
    return;
  }

  try {
    await initializeFeishu();
  } catch (error) {
    appendDiagnostics("Feishu subsystem unavailable; local OLT functions remain available", error?.stack || error?.message || String(error));
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1080,
    minHeight: 720,
    title: "OLT Manager",
    ...(process.platform === "win32"
      ? { icon: path.join(appRoot(), "assets", "generated", "olt-manager.ico") }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, "preload.cjs")
    }
  });

  createTray();
  mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    console.error(`[Renderer Console ${level}] ${message} (${sourceId}:${line})`);
  });
  mainWindow.on("minimize", (event) => {
    event.preventDefault();
    mainWindow.hide();
  });
  // 点右上角关闭时隐藏到右下角系统托盘，保持飞书机器人与夜间采集后台运行；彻底关闭请右键托盘选“退出”。
  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  await mainWindow.loadURL(serverHandle.url);
  if (process.env.OLT_MANAGER_CONFIRM_UPDATE) {
    // 告诉更新进程新版本起来了，它看不到这个文件就会回滚
    fs.mkdirSync(path.dirname(updateMarkerPath()), { recursive: true });
    fs.writeFileSync(updateMarkerPath(), new Date().toISOString());
    delete process.env.OLT_MANAGER_CONFIRM_UPDATE;
  }
  if (pendingShowMainWindow) showMainWindow();
}

ipcMain.handle("terminal:create", createTerminalSession);
ipcMain.handle("feishu:read", readFeishuSettings);
ipcMain.handle("feishu:backup:export", exportFeishuCombinedBackup);
ipcMain.handle("feishu:backup:restore", restoreFeishuCombinedBackup);
ipcMain.handle("database:backup:restore", restoreSqliteBackup);
ipcMain.handle("feishu:configure-credentials", configureFeishuCredentials);
ipcMain.handle("feishu:configure-language-provider", configureFeishuLanguageProvider);
ipcMain.handle("feishu:configure-pi-agent-language", configurePiAgentLanguageProvider);
ipcMain.handle("feishu:enable", enableFeishu);
ipcMain.handle("feishu:stop", stopFeishu);
ipcMain.handle("update:choose-manual", chooseManualUpdate);
ipcMain.handle("update:install-manual", installManualUpdate);
ipcMain.handle("update:auto-read", readAutoUpdateSettings);
ipcMain.handle("update:auto-save", saveAutoUpdateSettings);
ipcMain.handle("update:auto-test", testAutoUpdateServer);
ipcMain.on("terminal:input", sendTerminalInput);
ipcMain.on("terminal:resize", resizeTerminal);
ipcMain.on("terminal:close", closeTerminal);
ipcMain.handle("terminal:paste", pasteTerminal);
ipcMain.on("terminal:paste-cancel", cancelTerminalPaste);
// 内置终端的复制粘贴走系统剪贴板，避免依赖渲染进程 navigator.clipboard 的焦点与权限状态。
ipcMain.handle("clipboard:read-text", () => clipboard.readText());
ipcMain.handle("clipboard:write-text", (_event, text) => clipboard.writeText(String(text ?? "")));

const applyUpdateRequest = parseApplyUpdateArgs();
const singleInstanceLock = applyUpdateRequest || app.requestSingleInstanceLock();

if (!singleInstanceLock) {
  app.quit();
} else if (applyUpdateRequest) {
  app.whenReady().then(() => runApplyUpdate(applyUpdateRequest));
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });

  app.whenReady().then(startApp);

  app.on("window-all-closed", () => {
    // 更新提示窗关闭时主窗口还没创建，这时不能退出
    if (process.platform !== "darwin" && !startupInProgress) app.quit();
  });

  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on("before-quit", (event) => {
    isQuitting = true;
    event.preventDefault();
    void closeRuntimeResources().then(() => app.exit(0));
  });
}
