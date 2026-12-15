import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";
import { loadConfig, redactText } from "../src/core/config.js";
import {
  fetchEcoFlowStatus,
  flattenParams,
  hmacSha256Hex,
  parseEcoFlowQuota,
  pickNumeric,
  setEcoFlowAcChargeWatts,
  setEcoFlowAcEnabled,
} from "../src/core/ecoflow.js";
import {
  calculateLoginSignature,
  encryptOukitelPassword,
  fetchOukitelStatus,
  md5Hex,
  parseOukitelTelemetry,
  setOukitelAcEnabled,
} from "../src/core/oukitel.js";
import { mergeDefaults, loadState, updateState } from "../src/core/gist.js";
import {
  buildConfirmAcKeyboard,
  buildDashboardKeyboard,
  buildPinnedDashboard,
  buildScheduleMessage,
  formatDayVisualSchedule,
  formatDtekCountdown,
  parseKyivSlotEpochMs,
  runWithServiceCleanup,
} from "../src/core/telegram.js";
import { handleUpdate, runRichieCronTick } from "../src/core/router.js";
import {
  buildRichieButtonLabel,
  getKyivRichieClock,
  recordRichieFeeding,
  snoozeRichieReminder,
} from "../src/core/richie.js";
import { clearMemberAuthCache, verifyTelegramInitData } from "../src/core/webapp_auth.js";
import { handleWebAppApi } from "../src/core/webapp_api.js";
import {
  computeSafeLightWindows,
  deriveCapabilityToken,
  generateDtekAtomFeed,
  generateDtekIcs,
} from "../src/core/webapp_extras.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, "../src/core");
const SRC_DIR = path.resolve(__dirname, "../src");

function baseEnv(overrides = {}) {
  return {
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    TELEGRAM_CHAT_ID: "-100999888777",
    WEBHOOK_SECRET: "super_secret_webhook_token_1234567890",
    GIST_ID: "gist123456",
    GIST_TOKEN: "ghp_testgisttoken",
    GH_DISPATCH_TOKEN: "ghp_testdispatchtoken",
    GH_REPO: "SiLka96/dtek-ecoflow-monitor",
    ...overrides,
  };
}

function makeMockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    let body = null;
    if (init.body) {
      const rawBody = String(init.body);
      body = rawBody.startsWith("{") || rawBody.startsWith("[") ? JSON.parse(rawBody) : rawBody;
    }
    calls.push({ url: String(url), method, headers: init.headers || {}, body });
    for (const r of routes) {
      if (r.match(String(url), method, body)) {
        const res = typeof r.response === "function" ? r.response(String(url), method, body) : r.response;
        const bodyOut = res.status === 204 ? null : res.body === undefined ? JSON.stringify(res.json ?? {}) : res.body;
        return new Response(bodyOut, {
          status: res.status ?? 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test("Zero-Touch config activation and redaction", () => {
  const dtekOnly = loadConfig(baseEnv());
  assert.equal(dtekOnly.mode, "DTEK_ONLY");
  assert.equal(dtekOnly.ecoflowActive, false);
  assert.equal(dtekOnly.oukitelActive, false);
  assert.equal(dtekOnly.hasAutoControl, false);

  const partialEco = loadConfig(baseEnv({ ECOFLOW_ACCESS_KEY: "ak", ECOFLOW_SECRET_KEY: "sk" }));
  assert.equal(partialEco.ecoflowActive, false);

  const hybridEco = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak_secret",
      ECOFLOW_SECRET_KEY: "sk_secret",
      ECOFLOW_SN: "SN123456",
      ECOFLOW_AUTO_CONTROL: "true",
    })
  );
  assert.equal(hybridEco.mode, "HYBRID");
  assert.equal(hybridEco.ecoflowActive, true);
  assert.equal(hybridEco.hasAutoControl, true);
  assert.equal(
    redactText("err ak_secret sk_secret SN123456", hybridEco),
    "err [REDACTED] [REDACTED] [REDACTED]"
  );
});

test("Core modules contain zero Node/CF imports and EcoFlow has zero DC-off logic", () => {
  const coreFiles = fs.readdirSync(CORE_DIR).filter((f) => f.endsWith(".js"));
  assert.ok(coreFiles.length >= 6);
  for (const file of coreFiles) {
    const content = fs.readFileSync(path.join(CORE_DIR, file), "utf8");
    assert.doesNotMatch(content, /\brequire\s*\(/);
    assert.doesNotMatch(content, /from\s+["']node:/);
    assert.doesNotMatch(content, /process\.env/);
  }
  const ecoFiles = [path.join(CORE_DIR, "ecoflow.js"), path.join(CORE_DIR, "router.js")];
  for (const fullPath of ecoFiles) {
    const content = fs.readFileSync(fullPath, "utf8");
    assert.doesNotMatch(content, /dcOutCfg/i);
    assert.doesNotMatch(content, /cfgDcOutSwitch/i);
    assert.doesNotMatch(content, /dcOutSwitch/i);
    assert.doesNotMatch(content, /usb_switch/i);
    assert.doesNotMatch(content, /mpptCar/i);
  }
});

test("Webhook adapter verifies secret token, methods, and uses ctx.waitUntil", async () => {
  const env = baseEnv();
  const getResp = await worker.fetch(new Request("https://example.com/"), env, {});
  assert.equal(getResp.status, 200);

  const badMethod = await worker.fetch(
    new Request("https://example.com/", { method: "DELETE" }),
    env,
    {}
  );
  assert.equal(badMethod.status, 405);

  const missingSecret = await worker.fetch(
    new Request("https://example.com/", { method: "POST", body: "{}" }),
    env,
    {}
  );
  assert.equal(missingSecret.status, 403);

  const wrongSecret = await worker.fetch(
    new Request("https://example.com/", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      body: "{}",
    }),
    env,
    {}
  );
  assert.equal(wrongSecret.status, 403);

  let waitPromise = null;
  const ctx = {
    waitUntil(p) {
      waitPromise = p;
    },
  };
  const okResp = await worker.fetch(
    new Request("https://example.com/", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 1, message: { chat: { id: 999999 }, text: "/status" } }),
    }),
    env,
    ctx
  );
  assert.equal(okResp.status, 200);
  assert.ok(waitPromise instanceof Promise);
  await waitPromise;
});

test("Chat whitelist silently ignores updates from non-whitelisted chats", async () => {
  const cfg = loadConfig(baseEnv());
  const mockFetch = makeMockFetch([]);
  const res = await handleUpdate(
    cfg,
    { update_id: 1, message: { chat: { id: 12345 }, text: "/status" } },
    mockFetch
  );
  assert.equal(res.ignored, true);
  assert.equal(res.reason, "chat_not_whitelisted");
  assert.equal(mockFetch.calls.length, 0);

  const cbRes = await handleUpdate(
    cfg,
    {
      update_id: 2,
      callback_query: {
        id: "cq1",
        data: "cb:refresh_stations",
        message: { message_id: 10, chat: { id: -999 } },
      },
    },
    mockFetch
  );
  assert.equal(cbRes.ignored, true);
  assert.equal(mockFetch.calls.length, 0);
});

test("Dynamic inline keyboard reflects active stations and pause state", () => {
  const cfgDtek = loadConfig(baseEnv());
  const kbDtek = buildDashboardKeyboard(cfgDtek, { auto_control_paused: false });
  assert.equal(kbDtek.inline_keyboard.length, 2);
  assert.equal(kbDtek.inline_keyboard[0][0].callback_data, "cb:refresh_stations");
  assert.equal(kbDtek.inline_keyboard[0][1].callback_data, "cb:refresh_dtek");
  assert.equal(kbDtek.inline_keyboard[1][0].callback_data, "cb:richie_panel");

  const cfgAll = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "sn",
      ECOFLOW_AUTO_CONTROL: "true",
      OUKITEL_EMAIL: "a@b.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "eu",
    })
  );
  const kbActive = buildDashboardKeyboard(cfgAll, { auto_control_paused: false, oukitel: { ac_enabled: 1, dc_enabled: 0, ac_chg_limit: 25 } });
  assert.equal(kbActive.inline_keyboard.length, 13);
  assert.equal(kbActive.inline_keyboard[1][0].callback_data, "cb:ouk_ac_ask");
  assert.match(kbActive.inline_keyboard[1][0].text, /ВКЛ/);
  assert.equal(kbActive.inline_keyboard[2][0].callback_data, "cb:ouk_ac_timer");
  assert.equal(kbActive.inline_keyboard[3][0].callback_data, "cb:ouk_dc_ask");
  assert.match(kbActive.inline_keyboard[3][0].text, /USB \/ 12В Oukitel: ВЫКЛ/);
  assert.equal(kbActive.inline_keyboard[4][0].callback_data, "cb:ouk_chg_25");
  assert.match(kbActive.inline_keyboard[4][0].text, /^✓/);
  assert.equal(kbActive.inline_keyboard[5][0].callback_data, "cb:ouk_night_ac");
  assert.equal(kbActive.inline_keyboard[6][0].callback_data, "cb:ef_ac_ask");
  assert.equal(kbActive.inline_keyboard[7][0].callback_data, "cb:ef_ac_timer");
  assert.match(kbActive.inline_keyboard[7][0].text, /Таймер 120 минут для розеток/);
  assert.deepEqual(
    kbActive.inline_keyboard[8].map((b) => b.callback_data),
    ["cb:ef_quiet", "cb:ef_med", "cb:ef_turbo"]
  );
  assert.equal(kbActive.inline_keyboard[9][0].callback_data, "cb:ef_night_ac");
  assert.equal(kbActive.inline_keyboard[10][0].callback_data, "cb:toggle_economy");
  assert.equal(kbActive.inline_keyboard[11][0].text, "🤖 Авто-режим: ВКЛ");

  const kbPaused = buildDashboardKeyboard(cfgAll, { auto_control_paused: true });
  assert.equal(kbPaused.inline_keyboard[11][0].text, "⏸ Авто-режим: НА ПАУЗЕ");


  const confirmKb = buildConfirmAcKeyboard("ef", 1);
  assert.equal(confirmKb.inline_keyboard[0][0].callback_data, "cb:ef_ac_confirm");
  assert.match(confirmKb.inline_keyboard[0][0].text, /ВЫКЛЮЧИТЬ/);
  assert.equal(confirmKb.inline_keyboard[0][1].callback_data, "cb:cancel");
});

test("EcoFlow HMAC-SHA256 signature and quota parsing", async () => {
  // Known HMAC-SHA256 vector: hmac("hello", "secret")
  const hex = await hmacSha256Hex("hello", "secret");
  assert.equal(hex, "88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b");

  const flat = flattenParams({
    inv: { acInVol: 228500, acInFreq: 500, cfgAcEnabled: 1 },
    pd: { soc: 84, wattsOutSum: 62 },
  });
  assert.equal(pickNumeric(flat, ["inv.acInVol"], "acInVol"), 228500);
  assert.equal(pickNumeric(flat, ["inv.cfgAcEnabled"], "cfgAcEnabled"), 1);

  const cfgDisabled = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "SN1",
      ECOFLOW_AUTO_CONTROL: "false",
    })
  );
  const r1 = await setEcoFlowAcChargeWatts(cfgDisabled, 800);
  assert.equal(r1.ok, false);
  const r2 = await setEcoFlowAcEnabled(cfgDisabled, 0);
  assert.equal(r2.ok, false);
});

test("Gist BOM handling and atomic read-modify-write preserve GitHub Actions fields", async () => {
  const cfg = loadConfig(baseEnv());
  const remotePayload = {
    last_mode: "HYBRID",
    pinned_message_id: 42,
    warned_slot_ids: ["2026-12-02_15:00-18:00"],
    dtek_cache: { status: "on", schedule_today: [{ start: "15:00", end: "18:00" }] },
    auto_control_paused: false,
  };
  let savedBody = null;
  const mockFetch = makeMockFetch([
    {
      match: (url, m) => url.includes("/gists/") && m === "GET",
      response: {
        json: {
          files: {
            "state.json": {
              content: "\uFEFF" + JSON.stringify(remotePayload),
            },
          },
        },
      },
    },
    {
      match: (url, m) => url.includes("/gists/") && m === "PATCH",
      response: (_url, _m, body) => {
        savedBody = JSON.parse(body.files["state.json"].content);
        return { json: { id: "gist123456" } };
      },
    },
  ]);

  const loaded = await loadState(cfg, mockFetch);
  assert.equal(loaded.pinned_message_id, 42);
  assert.deepEqual(mergeDefaults({ warned_slot_ids: ["x"] }).warned_slot_ids, ["x"]);

  await updateState(
    cfg,
    (s) => {
      s.auto_control_paused = true;
    },
    mockFetch
  );
  assert.equal(savedBody.auto_control_paused, true);
  assert.equal(savedBody.pinned_message_id, 42);
  assert.deepEqual(savedBody.warned_slot_ids, ["2026-12-02_15:00-18:00"]);
  assert.equal(savedBody.dtek_cache.status, "on");
});

test("DTEK refresh callback triggers dispatch and enforces 2-min cooldown", async () => {
  const cfg = loadConfig(baseEnv());
  const nowSec = Math.floor(Date.now() / 1000);
  let gistState = {
    pinned_message_id: 10,
    last_manual_dtek_trigger: null,
    dtek_cache: { status: "on", schedule_today: [] },
  };
  let dispatchCount = 0;
  const toasts = [];

  const mockFetch = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({
        json: { files: { "state.json": { content: JSON.stringify(gistState) } } },
      }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u, m) => u.endsWith("/dispatches") && m === "POST",
      response: (_u, _m, body) => {
        assert.equal(body.event_type, "force-dtek");
        dispatchCount += 1;
        return { status: 204, body: "" };
      },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        toasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  await handleUpdate(
    cfg,
    {
      update_id: 10,
      callback_query: {
        id: "q1",
        data: "cb:refresh_dtek",
        message: { message_id: 10, chat: { id: -100999888777 } },
      },
    },
    mockFetch
  );
  assert.equal(dispatchCount, 1);
  assert.ok(gistState.last_manual_dtek_trigger >= nowSec - 2);
  assert.match(toasts[0], /Запросил свежий ДТЭК/);

  // Second click within 2 minutes must be blocked by cooldown
  await handleUpdate(
    cfg,
    {
      update_id: 11,
      callback_query: {
        id: "q2",
        data: "cb:refresh_dtek",
        message: { message_id: 10, chat: { id: -100999888777 } },
      },
    },
    mockFetch
  );
  assert.equal(dispatchCount, 1);
  assert.match(toasts[1], /Подождите/);
});

test("2-step AC confirmation, cancel, and /turbo guard in DTEK_ONLY mode", async () => {
  const cfgDtek = loadConfig(baseEnv());
  const sentMessages = [];
  const mockDtekFetch = makeMockFetch([
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        sentMessages.push(body.text);
        return { json: { ok: true, result: { message_id: 77 } } };
      },
    },
  ]);

  await handleUpdate(
    cfgDtek,
    {
      update_id: 20,
      message: { chat: { id: -100999888777 }, text: "/turbo@MyPowerBot" },
    },
    mockDtekFetch
  );
  assert.match(sentMessages[0], /EcoFlow API ещё не подключён/);

  // Now test 2-step EcoFlow AC toggle + cancel
  const cfgEco = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "SN1",
      ECOFLOW_AUTO_CONTROL: "true",
    })
  );
  let gistState = {
    pinned_message_id: 10,
    last_chat_title: "🟢 Свет | 90%",
    last_title_status: "on",
    last_title_soc: 90,
    dtek_cache: { status: "on", schedule_today: [] },
    ecoflow: { auto_ctrl: { ac_enabled: 1 } },
  };
  const markups = [];
  const ecoCommands = [];
  const toasts = [];

  const mockEcoFetch = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({
        json: { files: { "state.json": { content: JSON.stringify(gistState) } } },
      }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN1", online: 1 }] } },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/quota/all"),
      response: {
        json: {
          code: "0",
          data: { inv: { acInVol: 225000, cfgAcEnabled: 1 }, pd: { soc: 90, wattsOutSum: 50 } },
        },
      },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota") && m === "PUT",
      response: (_u, _m, body) => {
        ecoCommands.push(body);
        return { json: { code: "0" } };
      },
    },
    {
      match: (u) => u.includes("/editMessageReplyMarkup"),
      response: (_u, _m, body) => {
        markups.push(body.reply_markup);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: (_u, _m, body) => {
        markups.push(body.reply_markup);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        toasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  // Step 1: ask -> must NOT send PUT command yet, only swap keyboard
  await handleUpdate(
    cfgEco,
    {
      update_id: 21,
      callback_query: {
        id: "c1",
        data: "cb:ef_ac_ask",
        message: { message_id: 10, chat: { id: -100999888777 } },
      },
    },
    mockEcoFetch
  );
  assert.equal(ecoCommands.length, 0);
  assert.equal(markups[0].inline_keyboard[0][0].callback_data, "cb:ef_ac_confirm");

  // Step 1b: cancel -> restores dashboard keyboard
  await handleUpdate(
    cfgEco,
    {
      update_id: 22,
      callback_query: {
        id: "c2",
        data: "cb:cancel",
        message: { message_id: 10, chat: { id: -100999888777 } },
      },
    },
    mockEcoFetch
  );
  assert.equal(ecoCommands.length, 0);
  assert.equal(markups[1].inline_keyboard[0][0].callback_data, "cb:refresh_stations");

  // Step 2: confirm -> toggles AC from 1 to 0 via acOutCfg and restores keyboard
  await handleUpdate(
    cfgEco,
    {
      update_id: 23,
      callback_query: {
        id: "c3",
        data: "cb:ef_ac_confirm",
        message: { message_id: 10, chat: { id: -100999888777 } },
      },
    },
    mockEcoFetch
  );
  assert.equal(ecoCommands.length, 1);
  assert.equal(ecoCommands[0].operateType, "acOutCfg");
  assert.equal(ecoCommands[0].params.enabled, 0);
  assert.equal(gistState.ecoflow.auto_ctrl.ac_enabled, 0);
  assert.match(toasts.at(-1), /ВЫКЛ/);
});

test("Pinned dashboard stays minimalist without technical banners or station telemetry", () => {
  const cfg = loadConfig(baseEnv());
  const now = new Date("2026-12-02T12:00:00Z"); // 14:00 Kyiv
  const exp = Math.floor(now.getTime() / 1000) + 7200; // 16:00 Kyiv
  const html = buildPinnedDashboard(
    cfg,
    { status: "on", schedule_today: [{ start: "15:00", end: "18:00" }] },
    { grid_status: "on", soc: 88 },
    {
      auto_control_paused: true,
      manual_override: { mode: "turbo", watts: 800, expires_at: exp },
    },
    now
  );
  assert.match(html, /Свет есть/);
  assert.doesNotMatch(html, /Авто-режим на паузе/);
  assert.doesNotMatch(html, /Ручная зарядка/);
  assert.doesNotMatch(html, /EcoFlow|OUKITEL|88%/);

  const sched = buildScheduleMessage({
    queue: "Черга 1.1",
    date_today: "2026-12-02",
    schedule_today: [{ start: "15:00", end: "18:00" }],
    date_tomorrow: "2026-12-03",
    schedule_tomorrow: [{ start: "09:00", end: "12:00" }],
  });
  assert.match(sched, /3 ч/);
  assert.match(sched, /09:00–12:00/);
  assert.doesNotMatch(sched, /Очередь/);
});

test("Full EcoFlow status fetch, cb:refresh_stations, cb:toggle_auto, /status, /schedule, /panel", async () => {
  const cfg = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak_live",
      ECOFLOW_SECRET_KEY: "sk_live",
      ECOFLOW_SN: "SN_TEST",
      ECOFLOW_AUTO_CONTROL: "true",
    })
  );

  // Verify fetchEcoFlowStatus signs requests and normalizes mV/dHz fields
  const statusMock = makeMockFetch([
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN_TEST", online: 1 }] } },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/quota/all"),
      response: {
        json: {
          code: "0",
          data: {
            inv: { acInVol: 229000, acInFreq: 500, slowChgWatts: 250, cfgAcEnabled: 1 },
            pd: { soc: 94, wattsInSum: 245, wattsOutSum: 40, remainTime: 45 },
            bms_emsStatus: { minDsgSoc: 20, maxChgSoc: 100 },
          },
        },
      },
    },
  ]);
  const eco = await fetchEcoFlowStatus(cfg, statusMock);
  assert.equal(eco.api_ok, true);
  assert.equal(eco.grid_status, "on");
  assert.equal(eco.soc, 94);
  assert.equal(eco.ac_in_vol_v, 229);
  assert.equal(eco.ac_in_freq_hz, 50);

  // Test router flows
  let gistState = {
    pinned_message_id: 55,
    last_chat_title: "🟢 Свет | 80%",
    last_title_status: "on",
    last_title_soc: 80,
    auto_control_paused: false,
    dtek_cache: {
      status: "on",
      queue: "Черга 1.1",
      date_today: "2026-12-02",
      schedule_today: [{ start: "15:00", end: "18:00" }],
      schedule_tomorrow: [],
    },
    ecoflow: { auto_ctrl: {} },
  };
  const sent = [];
  const edited = [];
  const toasts = [];
  const titles = [];
  let gistPatches = 0;

  const routerMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({
        json: { files: { "state.json": { content: JSON.stringify(gistState) } } },
      }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistPatches += 1;
        gistState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN_TEST", online: 1 }] } },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/quota/all"),
      response: {
        json: {
          code: "0",
          data: {
            inv: { acInVol: 229000, acInFreq: 500, slowChgWatts: 250, cfgAcEnabled: 1 },
            pd: { soc: 94, wattsInSum: 245, wattsOutSum: 40 },
          },
        },
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: (_u, _m, body) => {
        edited.push(body);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: (_u, _m, body) => {
        titles.push(body.title);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        if (body.text !== ".") sent.push(body);
        return { json: { ok: true, result: { message_id: 99 } } };
      },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        toasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  await handleUpdate(
    cfg,
    {
      update_id: 30,
      callback_query: {
        id: "r1",
        data: "cb:refresh_stations",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    routerMock
  );
  assert.match(toasts[0], /Обновлено: свет есть/i);
  assert.equal(titles[0], "🟢 Свет есть");
  assert.equal(edited.length, 1);

  await handleUpdate(
    cfg,
    {
      update_id: 31,
      callback_query: {
        id: "r2",
        data: "cb:toggle_auto",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    routerMock
  );
  assert.equal(gistState.auto_control_paused, true);
  assert.match(toasts[1], /паузе/);

  const patchesBeforeSchedule = gistPatches;
  await handleUpdate(
    cfg,
    { update_id: 32, message: { chat: { id: -100999888777 }, text: "/schedule" } },
    routerMock
  );
  assert.equal(gistPatches, patchesBeforeSchedule);
  assert.match(sent[0].text, /График отключений/);

  await handleUpdate(
    cfg,
    { update_id: 33, message: { chat: { id: -100999888777 }, text: "/status" } },
    routerMock
  );
  assert.match(sent[1].text, /Свет есть/);
  assert.doesNotMatch(sent[1].text, /EcoFlow:|OUKITEL:/);

  await handleUpdate(
    cfg,
    { update_id: 34, message: { chat: { id: -100999888777 }, text: "/panel" } },
    routerMock
  );
  assert.match(sent[2].text, /Закреплённое табло обновлено/);
  assert.equal(sent[2].reply_to_message_id, 55);
});

test("Concurrency & error safety: DTEK_ONLY refresh avoids redundant Gist PATCH, /panel preserves concurrent Gist updates, errors answer callback", async () => {
  const cfgDtek = loadConfig(baseEnv());
  let dtekGistPatches = 0;
  let dtekState = {
    pinned_message_id: 55,
    last_chat_title: "🟢 Свет есть",
    last_title_status: "on",
    last_title_soc: null,
    dtek_cache: { status: "on", schedule_today: [] },
  };
  const dtekToasts = [];
  const dtekMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({
        json: { files: { "state.json": { content: JSON.stringify(dtekState) } } },
      }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        dtekGistPatches += 1;
        dtekState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        dtekToasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  await handleUpdate(
    cfgDtek,
    {
      update_id: 40,
      callback_query: {
        id: "d1",
        data: "cb:refresh_stations",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    dtekMock
  );
  assert.equal(dtekGistPatches, 0);
  assert.match(dtekToasts[0], /Обновлено: свет есть/i);

  // Simulate concurrent GH Actions write during /panel (pinned_message_id changes from null -> 88)
  let concurrentState = {
    pinned_message_id: null,
    last_chat_title: "🟢 Свет есть",
    last_title_status: "on",
    last_title_soc: null,
    warned_slot_ids: ["old"],
    dtek_cache: { status: "on", schedule_today: [] },
  };
  let getCount = 0;
  const panelMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => {
        getCount += 1;
        // On second GET (during updateState), simulate GH Actions having added a warned slot
        if (getCount === 2) {
          concurrentState.warned_slot_ids = ["old", "new_concurrent_slot"];
        }
        return { json: { files: { "state.json": { content: JSON.stringify(concurrentState) } } } };
      },
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        concurrentState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: { json: { ok: true, result: { message_id: 88 } } },
    },
    {
      match: (u) => u.includes("/pinChatMessage"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: { json: { ok: true, result: true } },
    },
  ]);

  await handleUpdate(
    cfgDtek,
    { update_id: 41, message: { chat: { id: -100999888777 }, text: "/panel" } },
    panelMock
  );
  assert.equal(concurrentState.pinned_message_id, 88);
  assert.deepEqual(concurrentState.warned_slot_ids, ["old", "new_concurrent_slot"]);

  // Error inside callback query must still call answerCallbackQuery with redacted toast
  const errToasts = [];
  const errMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: { status: 502, json: { message: "bad gateway ghp_testgisttoken" } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        errToasts.push(body);
        return { json: { ok: true, result: true } };
      },
    },
  ]);
  await assert.rejects(
    () =>
      handleUpdate(
        cfgDtek,
        {
          update_id: 42,
          callback_query: {
            id: "err1",
            data: "cb:refresh_dtek",
            message: { message_id: 55, chat: { id: -100999888777 } },
          },
        },
        errMock
      ),
    /Failed to load Gist/
  );
  assert.equal(errToasts.length, 1);
  assert.equal(errToasts[0].show_alert, true);
  assert.doesNotMatch(errToasts[0].text, /ghp_testgisttoken/);
});

test("OUKITEL crypto parity, token reuse, 5032 re-login, AC toggle, and router integration", async () => {
  // Crypto parity with Python oukitel_client.py
  assert.equal(md5Hex("AbCdEfGh12345678"), "b538783811f9b0ec611996d2ddcc2f1d");
  const pwdB64 = await encryptOukitelPassword("TestPass123", "AbCdEfGh12345678");
  assert.equal(pwdB64, "eZDpv9tsHf9E7UhmhQSDyw==");
  const sig = await calculateLoginSignature("user@example.com", pwdB64, "AbCdEfGh12345678");
  assert.equal(sig, "ec28cbfee34453a9b2da13a81d4668c58832aa32581a69426de33921a6e257bb");

  const attrOn = {
    deviceData: { signalStrength: -62 },
    customizeTslInfo: [
      { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "99" },
      { resourceCode: "total_input_power", dataType: "INT", resourceValce: "42" },
      { resourceCode: "total_output_power", dataType: "INT", resourceValce: "42" },
      { resourceCode: "remain_time", dataType: "INT", resourceValce: "5940" },
      { resourceCode: "remain_charging_time", dataType: "INT", resourceValce: "5940" },
      { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: "true" },
      { resourceCode: "ACvoltage_Switchover", dataType: "ENUM", resourceValce: "230" },
    ],
  };
  const parsed = parseOukitelTelemetry(attrOn, true, false);
  assert.equal(parsed.grid_status, "on");
  assert.equal(parsed.soc, 99);
  assert.equal(parsed.ac_enabled, 1);
  assert.equal(parsed.remain_minutes, null);
  assert.equal(parsed.ac_in_vol_v, null);

  // Guard when OUKITEL_AUTO_CONTROL=false
  const cfgOukDisabled = loadConfig(
    baseEnv({
      OUKITEL_EMAIL: "u@e.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "EU",
      OUKITEL_AUTO_CONTROL: "false",
    })
  );
  assert.equal(cfgOukDisabled.mode, "HYBRID");
  assert.equal(cfgOukDisabled.oukitelActive, true);
  assert.equal(cfgOukDisabled.hasAutoControl, false);
  const blocked = await setOukitelAcEnabled(cfgOukDisabled, {}, false);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /OUKITEL_AUTO_CONTROL=false/);

  // 5032 re-login retry + cached token reuse
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  let loginCalls = 0;
  let listCalls = 0;
  const retryMock = makeMockFetch([
    {
      match: (u) => u.includes("/emailPwdLogin"),
      response: () => {
        loginCalls += 1;
        return {
          json: {
            code: 200,
            data: { accessToken: { token: "fresh_tok_2", expirationTime: futureExp } },
          },
        };
      },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: () => {
        listCalls += 1;
        if (listCalls === 1) {
          return { json: { code: 5032, msg: "token expired" } };
        }
        return {
          json: {
            code: 200,
            data: { list: [{ productKey: "p11uve", deviceKey: "dk_live", onlineStatus: 1 }] },
          },
        };
      },
    },
    {
      match: (u) => u.includes("/getDeviceBusinessAttributes"),
      response: { json: { code: 200, data: attrOn } },
    },
  ]);
  const stExpired = { oukitel: { token: "stale_tok", token_expires_at: futureExp } };
  const resRetry = await fetchOukitelStatus(cfgOukDisabled, stExpired, retryMock);
  assert.equal(resRetry.api_ok, true);
  assert.equal(resRetry.soc, 99);
  assert.equal(resRetry.token, "fresh_tok_2");
  assert.equal(loginCalls, 1);

  // Full OUKITEL-only router flow: cb:refresh_stations, /status, cb:ouk_ac_ask, cb:ouk_ac_confirm
  const cfgOuk = loadConfig(
    baseEnv({
      OUKITEL_EMAIL: "u@e.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "EU",
      OUKITEL_AUTO_CONTROL: "true",
    })
  );
  let gistState = {
    pinned_message_id: 55,
    last_chat_title: "🟢 Свет (ДТЭК)",
    last_title_status: "on",
    last_title_soc: null,
    dtek_cache: {
      status: "on",
      queue: "Черга 1.1",
      date_today: "2026-12-02",
      schedule_today: [{ start: "15:00", end: "18:00" }],
      schedule_tomorrow: [],
    },
    oukitel: { token: null, token_expires_at: null, grid_status: null, last_soc: null, ac_enabled: null },
  };
  let acState = true;
  const sent = [];
  const edited = [];
  const titles = [];
  const toasts = [];
  const markups = [];
  const controlPayloads = [];

  const oukRouterMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(gistState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/emailPwdLogin"),
      response: {
        json: { code: 200, data: { accessToken: { token: "ouk_tok_1", expirationTime: futureExp } } },
      },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: {
        json: {
          code: 200,
          data: { list: [{ productKey: "p11uve", productName: "P1000PLUS/P1500PLUS", deviceKey: "dk1", onlineStatus: 1 }] },
        },
      },
    },
    {
      match: (u) => u.includes("/getDeviceBusinessAttributes"),
      response: () => ({
        json: {
          code: 200,
          data: {
            deviceData: { signalStrength: -62 },
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "99" },
              { resourceCode: "total_input_power", dataType: "INT", resourceValce: "42" },
              { resourceCode: "total_output_power", dataType: "INT", resourceValce: "42" },
              { resourceCode: "remain_time", dataType: "INT", resourceValce: "5940" },
              { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: String(acState) },
              { resourceCode: "dc_switch", dataType: "BOOL", resourceValce: "false" },
            ],
          },
        },
      }),
    },
    {
      match: (u) => u.includes("/batchControlDevice"),
      response: (_u, _m, body) => {
        controlPayloads.push(JSON.parse(body.data));
        acState = false;
        return { json: { code: 200 } };
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: (_u, _m, body) => {
        edited.push(body);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/editMessageReplyMarkup"),
      response: (_u, _m, body) => {
        markups.push(body.reply_markup);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: (_u, _m, body) => {
        titles.push(body.title);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        if (body.text !== ".") sent.push(body);
        return { json: { ok: true, result: { message_id: 99 } } };
      },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        toasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 50,
      callback_query: {
        id: "oq1",
        data: "cb:refresh_stations",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.match(toasts[0], /Обновлено: свет есть/i);
  assert.equal(titles[0], "🟢 Свет есть");
  assert.match(edited[0].text, /Свет есть/);
  assert.doesNotMatch(edited[0].text, /OUKITEL:|EcoFlow:/);
  assert.equal(gistState.oukitel.token, "ouk_tok_1");
  assert.equal(gistState.oukitel.ac_enabled, 1);

  await handleUpdate(
    cfgOuk,
    { update_id: 51, message: { chat: { id: -100999888777 }, text: "/status" } },
    oukRouterMock
  );
  assert.match(sent[0].text, /Свет есть/);
  assert.doesNotMatch(sent[0].text, /OUKITEL:|EcoFlow:/);
  assert.doesNotMatch(sent[0].text, /в разработке/);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 52,
      callback_query: {
        id: "oq2",
        data: "cb:ouk_ac_ask",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.equal(controlPayloads.length, 0);
  assert.equal(markups[0].inline_keyboard[0][0].callback_data, "cb:ouk_ac_confirm");

  await handleUpdate(
    cfgOuk,
    {
      update_id: 53,
      callback_query: {
        id: "oq3",
        data: "cb:ouk_ac_confirm",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.equal(controlPayloads.length, 1);
  assert.deepEqual(controlPayloads[0], [{ ac_switch: false }]);
  assert.equal(gistState.oukitel.ac_enabled, 0);
  assert.match(toasts.at(-1), /Розетки Oukitel 220В ВЫКЛЮЧЕНЫ/);

  // Test OUKITEL charging speed button cb:ouk_chg_25 and /turbo fallback
  await handleUpdate(
    cfgOuk,
    {
      update_id: 54,
      callback_query: {
        id: "oq_chg",
        data: "cb:ouk_chg_25",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.deepEqual(controlPayloads[1], [{ ac_charging_limit: 25 }]);
  assert.equal(gistState.oukitel.ac_chg_limit, 25);
  assert.equal(gistState.manual_override.pct, 25);
  assert.match(toasts.at(-1), /25%/);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 55,
      message: { chat: { id: -100999888777 }, text: "/turbo" },
    },
    oukRouterMock
  );
  assert.deepEqual(controlPayloads[2], [{ ac_charging_limit: 100 }]);
  assert.equal(gistState.oukitel.ac_chg_limit, 100);

  // Test OUKITEL USB / 12V DC 2-step flow cb:ouk_dc_ask -> cb:ouk_dc_confirm
  await handleUpdate(
    cfgOuk,
    {
      update_id: 56,
      callback_query: {
        id: "oq_dc_ask",
        data: "cb:ouk_dc_ask",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.equal(markups.at(-1).inline_keyboard[0][0].callback_data, "cb:ouk_dc_confirm");
  assert.match(markups.at(-1).inline_keyboard[0][0].text, /ВКЛЮЧИТЬ USB \/ 12В/);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 57,
      callback_query: {
        id: "oq_dc_conf",
        data: "cb:ouk_dc_confirm",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    oukRouterMock
  );
  assert.deepEqual(controlPayloads[3], [{ dc_switch: true }]);
  assert.equal(gistState.oukitel.dc_enabled, 1);
  assert.match(toasts.at(-1), /USB \/ 12В Oukitel ВКЛЮЧЕНЫ/);

  // String ac_switch ("false"/"0") parses as 0
  const parsedStrOff = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "88" },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "0" },
        { resourceCode: "ac_switch", dataType: "ENUM", resourceValce: "false" },
      ],
    },
    true,
    false
  );
  assert.equal(parsedStrOff.ac_enabled, 0);

  // Transient OUKITEL API error during cb:refresh_stations must NOT overwrite grid_status="on" -> "offline"
  let transientState = {
    pinned_message_id: 55,
    last_chat_title: "🟢 Свет | 99%",
    last_title_status: "on",
    last_title_soc: 99,
    dtek_cache: { status: "on", schedule_today: [] },
    oukitel: { token: null, token_expires_at: null, grid_status: "on", last_soc: 99, ac_enabled: 1, offline_streak: 0 },
  };
  let transientPatches = 0;
  const transientToasts = [];
  const transientMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(transientState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        transientPatches += 1;
        transientState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/emailPwdLogin"),
      response: { status: 502, json: { code: 500, msg: "upstream down" } },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        transientToasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);
  await handleUpdate(
    cfgOuk,
    {
      update_id: 54,
      callback_query: {
        id: "oq_err",
        data: "cb:refresh_stations",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    transientMock
  );
  assert.equal(transientState.oukitel.grid_status, "on");
  assert.equal(transientState.oukitel.offline_streak, 0);
  assert.equal(transientPatches, 1);
  assert.match(transientToasts[0], /Обновлено: свет есть/i);

  // setOukitelAcEnabled 5032 retry with state=null only re-logins once
  let acLoginCalls = 0;
  let acCtrlCalls = 0;
  const acNullStateMock = makeMockFetch([
    {
      match: (u) => u.includes("/emailPwdLogin"),
      response: () => {
        acLoginCalls += 1;
        return { json: { code: 200, data: { accessToken: { token: `tok_${acLoginCalls}`, expirationTime: futureExp } } } };
      },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: {
        json: { code: 200, data: { list: [{ productKey: "p11uve", productName: "P1000PLUS", deviceKey: "dk1", onlineStatus: 1 }] } },
      },
    },
    {
      match: (u) => u.includes("/batchControlDevice"),
      response: () => {
        acCtrlCalls += 1;
        if (acCtrlCalls === 1) return { json: { code: 5032, msg: "expired" } };
        return { json: { code: 200 } };
      },
    },
  ]);
  const acNullRes = await setOukitelAcEnabled(cfgOuk, null, true, acNullStateMock);
  assert.equal(acNullRes.ok, true);
  assert.equal(acLoginCalls, 2); // 1 initial + 1 retry (not 3)

  // Dual-station chat title updates when OUKITEL SOC shifts >= 5% even if EcoFlow SOC stays constant
  const cfgDual = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "SN1",
      OUKITEL_EMAIL: "u@e.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "EU",
    })
  );
  let dualState = {
    pinned_message_id: 55,
    last_chat_title: "🟢 Свет | 100%/50%",
    last_title_status: "on",
    last_title_soc: 100,
    dtek_cache: { status: "on", schedule_today: [] },
    ecoflow: { auto_ctrl: {} },
    oukitel: { token: "ouk_tok_1", token_expires_at: futureExp },
  };
  const dualTitles = [];
  const dualMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(dualState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        dualState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN1", online: 1 }] } },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/quota/all"),
      response: { json: { code: "0", data: { inv: { acInVol: 225000 }, pd: { soc: 100, wattsInSum: 0, wattsOutSum: 20 } } } },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: { json: { code: 200, data: { list: [{ productKey: "p11uve", deviceKey: "dk1", onlineStatus: 1 }] } } },
    },
    {
      match: (u) => u.includes("/getDeviceBusinessAttributes"),
      response: {
        json: {
          code: 200,
          data: {
            deviceData: {},
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "58" },
              { resourceCode: "total_input_power", dataType: "INT", resourceValce: "300" },
              { resourceCode: "total_output_power", dataType: "INT", resourceValce: "20" },
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: (_u, _m, body) => {
        dualTitles.push(body.title);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: { json: { ok: true, result: { message_id: 77 } } },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: { json: { ok: true, result: true } },
    },
  ]);
  await handleUpdate(
    cfgDual,
    {
      update_id: 55,
      callback_query: {
        id: "dual1",
        data: "cb:refresh_stations",
        message: { message_id: 55, chat: { id: -100999888777 } },
      },
    },
    dualMock
  );
  assert.equal(dualTitles[0], "🟢 Свет есть");
  assert.equal(dualState.last_chat_title, "🟢 Свет есть");
});

test("OUKITEL bypass grid detection + EcoFlow DC-off ban + beacon & webhook service message cleanup", async () => {
  // EcoFlow module remains strictly free of DC-off commands
  const ecoflowSrc = fs.readFileSync(path.join(CORE_DIR, "ecoflow.js"), "utf-8");
  assert.ok(!ecoflowSrc.includes("dcOutCfg"));

  // Bypass mode at 99% SOC (ac_input=0, dc_input=0, total_input_power=38) MUST be grid_status="on"
  const bypass = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "99" },
        { resourceCode: "ac_input", dataType: "INT", resourceValce: "0" },
        { resourceCode: "dc_input", dataType: "INT", resourceValce: "0" },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "38" },
        { resourceCode: "total_output_power", dataType: "INT", resourceValce: "38" },
        { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: "true" },
        { resourceCode: "dc_switch", dataType: "BOOL", resourceValce: "false" },
      ],
    },
    true,
    false
  );
  assert.equal(bypass.grid_status, "on");
  assert.equal(bypass.dc_enabled, 0);

  // Solar-only input with load remains grid_status="off"; 0W/0W idle is "unknown"
  const solar = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "82" },
        { resourceCode: "ac_input", dataType: "INT", resourceValce: "0" },
        { resourceCode: "dc_input", dataType: "INT", resourceValce: "38" },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "38" },
        { resourceCode: "total_output_power", dataType: "INT", resourceValce: "25" },
      ],
    },
    true,
    false
  );
  assert.equal(solar.grid_status, "off");

  const idleOuk = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "98" },
        { resourceCode: "ac_input", dataType: "INT", resourceValce: "0" },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "0" },
        { resourceCode: "total_output_power", dataType: "INT", resourceValce: "0" },
        { resourceCode: "remain_time", dataType: "INT", resourceValce: "5940" },
      ],
    },
    true,
    false
  );
  assert.equal(idleOuk.grid_status, "unknown");

  // Clear Russian dashboard labels
  const cfgOuk = loadConfig(
    baseEnv({
      OUKITEL_EMAIL: "u@e.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "EU",
      OUKITEL_AUTO_CONTROL: "true",
    })
  );
  const kb = buildDashboardKeyboard(cfgOuk, {
    economy_mode: true,
    oukitel: { ac_enabled: 1, dc_enabled: 0, ac_chg_limit: 100, night_ac_off: true },
  });
  const btnTexts = kb.inline_keyboard.flat().map((b) => b.text);
  assert.ok(btnTexts.includes("🟢 Розетки Oukitel: ВКЛ (выкл?)"));
  assert.ok(btnTexts.includes("⭕ USB / 12В Oukitel: ВЫКЛ (вкл?)"));
  assert.ok(btnTexts.includes("✓ ⚡ Заряд 100%"));
  assert.ok(btnTexts.includes("✅ Ночь Oukitel (220В выкл 00–09): ВКЛ"));
  assert.ok(btnTexts.includes("✅ Экономия (заряд 23–06): ВКЛ"));

  // Zero '.' beacon messages in runWithServiceCleanup and /panel
  const sentDots = [];
  const res1 = await runWithServiceCleanup(
    cfgOuk,
    cfgOuk.telegramChatId,
    [{ type: "setChatTitle", run: async () => true }],
    async (_u, init) => {
      sentDots.push(init?.body);
      return new Response("{}");
    }
  );
  assert.equal(res1.ran, true);
  assert.equal(sentDots.length, 0);

  let panelState = {
    pinned_message_id: null,
    last_chat_title: null,
    last_title_status: null,
    last_title_soc: null,
    economy_mode: false,
    dtek_cache: { status: "on", schedule_today: [] },
    oukitel: { token: null, token_expires_at: null, night_ac_off: false },
  };
  let nextMsgId = 100;
  const futureExp = Math.floor(Date.now() / 1000) + 7200;
  const panelSentTexts = [];
  const panelDeleted = [];
  const ctrlCmds = [];
  const svcToasts = [];
  const svcMock = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(panelState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        panelState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/emailPwdLogin"),
      response: { json: { code: 200, data: { accessToken: { token: "tok", expirationTime: futureExp } } } },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: { json: { code: 200, data: { list: [{ productKey: "p11uve", deviceKey: "dk1", onlineStatus: 1 }] } } },
    },
    {
      match: (u) => u.includes("/getDeviceBusinessAttributes"),
      response: {
        json: {
          code: 200,
          data: {
            deviceData: {},
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "95" },
              { resourceCode: "total_input_power", dataType: "INT", resourceValce: "20" },
              { resourceCode: "ac_charging_limit", dataType: "INT", resourceValce: "60" },
              { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: "true" },
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("/batchControlDevice"),
      response: (_u, _m, body) => {
        ctrlCmds.push(JSON.parse(body.data));
        return { json: { code: 200 } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        panelSentTexts.push(body.text);
        return { json: { ok: true, result: { message_id: nextMsgId++ } } };
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/pinChatMessage"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: (_u, _m, body) => {
        panelDeleted.push(body.message_id);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: (_u, _m, body) => {
        svcToasts.push(body.text);
        return { json: { ok: true, result: true } };
      },
    },
  ]);

  await handleUpdate(
    cfgOuk,
    { update_id: 90, message: { chat: { id: -100999888777 }, text: "/panel" } },
    svcMock
  );
  // Only dashboard + confirmation message were sent (zero '.' beacons!)
  assert.ok(!panelSentTexts.includes("."));

  // Incoming webhook service message (manual title/photo/pin change by user) is still auto-deleted
  for (const [idx, field] of ["new_chat_title", "new_chat_photo", "delete_chat_photo", "pinned_message"].entries()) {
    const beforeLen = panelDeleted.length;
    const msgId = 900 + idx;
    const svcRes = await handleUpdate(
      cfgOuk,
      {
        update_id: 91 + idx,
        message: {
          message_id: msgId,
          chat: { id: -100999888777 },
          [field]: field === "delete_chat_photo" ? true : {},
        },
      },
      svcMock
    );
    assert.equal(svcRes.handled, "service_message_cleanup");
    assert.equal(panelDeleted.length, beforeLen + 1);
    assert.equal(panelDeleted.at(-1), msgId);
  }

  // Interactive cb:ouk_night_ac and cb:toggle_economy toggle state & immediately send command when applicable
  await handleUpdate(
    cfgOuk,
    {
      update_id: 96,
      callback_query: {
        id: "night1",
        data: "cb:ouk_night_ac",
        message: { message_id: 100, chat: { id: -100999888777 } },
      },
    },
    svcMock
  );
  assert.equal(panelState.oukitel.night_ac_off, true);
  assert.match(svcToasts.at(-1), /Ночь Oukitel/);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 97,
      callback_query: {
        id: "econ1",
        data: "cb:toggle_economy",
        message: { message_id: 100, chat: { id: -100999888777 } },
      },
    },
    svcMock
  );
  assert.equal(panelState.economy_mode, true);
  assert.match(svcToasts.at(-1), /Экономия \(23–06\) ВКЛ/);

  // 2h AC timer toggle ON -> cancel, countdown formatting, and /diag command
  await handleUpdate(
    cfgOuk,
    {
      update_id: 98,
      callback_query: {
        id: "timer1",
        data: "cb:ouk_ac_timer",
        message: { message_id: 100, chat: { id: -100999888777 } },
      },
    },
    svcMock
  );
  assert.ok(Number(panelState.oukitel.ac_timer_off_at) > Math.floor(Date.now() / 1000));
  assert.match(svcToasts.at(-1), /включены до/);

  await handleUpdate(
    cfgOuk,
    {
      update_id: 99,
      callback_query: {
        id: "timer2",
        data: "cb:ouk_ac_timer",
        message: { message_id: 100, chat: { id: -100999888777 } },
      },
    },
    svcMock
  );
  assert.equal(panelState.oukitel.ac_timer_off_at, null);
  assert.match(svcToasts.at(-1), /отменён/);

  const cdStr = formatDtekCountdown(
    { date_today: "2026-12-03", schedule_today: [{ start: "15:00", end: "18:00" }] },
    new Date("2026-12-03T12:00:00Z") // 14:00 Kyiv
  );
  assert.match(cdStr, /До отключения по графику:<\/b> 1 ч/);

  await handleUpdate(
    cfgOuk,
    { update_id: 100, message: { chat: { id: -100999888777 }, text: "/diag" } },
    svcMock
  );
  assert.match(panelSentTexts.at(-1), /Диагностика системы/);
  assert.match(panelSentTexts.at(-1), /OUKITEL Cloud:.*онлайн/);
});

test("RIVER 2 Pro real OpenAPI quota parsing, moduleType 5 commands, cb:ef_med, and dual-title healing", async () => {
  const r2pRaw = {
    "bms_bmsStatus.remainTime": 0,
    "bms_emsStatus.dsgRemainTime": 5999,
    "bms_emsStatus.maxChargeSoc": 80,
    "bms_emsStatus.minDsgSoc": 20,
    "inv.inputWatts": 0,
    "inv.outputWatts": 0,
    "mppt.cfgAcEnabled": 0,
    "mppt.cfgAcOutFreq": 50,
    "mppt.cfgAcOutVol": 230,
    "mppt.cfgAcXboost": 0,
    "mppt.inWatts": 0,
    "pd.bpPowerSoc": 50,
    "pd.carState": 1,
    "pd.carWatts": 3,
    "pd.soc": 87,
    "pd.typec1Watts": 0,
    "pd.typecChaWatts": 0,
    "pd.usb1Watts": 0,
    "pd.watchIsConfig": 0,
    "pd.wattsOutSum": 0,
  };
  const parsed = parseEcoFlowQuota(r2pRaw, 250);
  assert.equal(parsed.grid_status, "unknown");
  assert.equal(parsed.soc, 87);
  assert.equal(parsed.max_chg_soc, 80);
  assert.equal(parsed.ac_enabled, 0);
  assert.equal(parsed.car_state, 1);
  assert.equal(parsed.watts_out, 3);
  assert.equal(parsed.slow_chg_watts, 250);
  assert.equal(parsed.remain_minutes, null);

  const cfgDual = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "SN_R2P",
      ECOFLOW_AUTO_CONTROL: "true",
      OUKITEL_EMAIL: "u@e.c",
      OUKITEL_PASSWORD: "pw",
      OUKITEL_REGION: "EU",
      OUKITEL_AUTO_CONTROL: "true",
    })
  );
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  let gistSt = {
    pinned_message_id: 70,
    last_chat_title: "🔴 Свет | 91%",
    last_title_status: "off",
    last_title_soc: 91,
    dtek_cache: { status: "on", schedule_today: [] },
    ecoflow: { auto_ctrl: { ac_chg_watts: 250, ac_enabled: 0 } },
    oukitel: { token: "tok", token_expires_at: futureExp, grid_status: "off", last_soc: 91, ac_chg_limit: 25 },
  };
  const putBodies = [];
  const chatTitles = [];
  const mockDual = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(gistSt) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistSt = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN_R2P", online: 1 }] } },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/quota/all"),
      response: { json: { code: "0", data: r2pRaw } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota") && m === "PUT",
      response: (_u, _m, body) => {
        putBodies.push(body);
        return { json: { code: "0" } };
      },
    },
    {
      match: (u) => u.includes("/userDeviceList"),
      response: { json: { code: 200, data: { list: [{ productKey: "p11uve", deviceKey: "dk1", onlineStatus: 1 }] } } },
    },
    {
      match: (u) => u.includes("/getDeviceBusinessAttributes"),
      response: {
        json: {
          code: 200,
          data: {
            deviceData: {},
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "91" },
              { resourceCode: "ac_charging_limit", dataType: "INT", resourceValce: "25" },
              { resourceCode: "total_input_power", dataType: "INT", resourceValce: "0" },
              { resourceCode: "total_output_power", dataType: "INT", resourceValce: "8" },
              { resourceCode: "remain_time", dataType: "INT", resourceValce: "1680" },
              { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: "true" },
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("/editMessageText"),
      response: { json: { ok: true, result: true } },
    },
    {
      match: (u) => u.includes("/setChatTitle"),
      response: (_u, _m, body) => {
        chatTitles.push(body.title);
        return { json: { ok: true, result: true } };
      },
    },
    {
      match: (u) => u.includes("/answerCallbackQuery"),
      response: { json: { ok: true, result: true } },
    },
  ]);

  await handleUpdate(
    cfgDual,
    {
      update_id: 201,
      callback_query: {
        id: "med1",
        data: "cb:ef_med",
        message: { message_id: 70, chat: { id: -100999888777 } },
      },
    },
    mockDual
  );
  assert.equal(putBodies.length, 1);
  assert.equal(putBodies[0].moduleType, 5);
  assert.equal(putBodies[0].operateType, "acChgCfg");
  assert.equal(putBodies[0].params.chgWatts, 500);
  assert.equal(putBodies[0].params.chgPauseFlag, 0);
  assert.equal(chatTitles.at(-1), "🟢 Свет есть");
});

test("OUKITEL stale cache forces unknown & early-restoration slot guard prevents false off", () => {
  const nowSec = 1796652000;
  const staleMs = String((nowSec - 3600) * 1000);
  const parsedStale = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "65", createTime: staleMs },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "0", createTime: staleMs },
        { resourceCode: "total_output_power", dataType: "INT", resourceValce: "59", createTime: staleMs },
      ],
    },
    true,
    false,
    nowSec
  );
  assert.equal(parsedStale.is_stale, true);
  assert.equal(parsedStale.grid_status, "unknown");
  assert.ok(parsedStale.telemetry_age_sec >= 3599);

  // 25-min old telemetry is NOT stale (<40 min threshold matching Python)
  const age25Ms = String((nowSec - 1500) * 1000);
  const parsed25 = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "98", createTime: age25Ms },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "45", createTime: age25Ms },
        { resourceCode: "total_output_power", dataType: "INT", resourceValce: "45", createTime: age25Ms },
      ],
    },
    true,
    false,
    nowSec
  );
  assert.equal(parsed25.is_stale, false);
  assert.equal(parsed25.grid_status, "on");

  const cfgDual = loadConfig(
    baseEnv({
      ECOFLOW_ACCESS_KEY: "ak",
      ECOFLOW_SECRET_KEY: "sk",
      ECOFLOW_SN: "SN_R2P",
    })
  );
  const dtekSlot = {
    date_today: "2026-12-06",
    status: "stabilization",
    schedule_today: [{ start: "12:30", end: "16:30", slot_id: "2026-12-06_12:30-16:30" }],
  };
  const dashHtml = buildPinnedDashboard(
    cfgDual,
    dtekSlot,
    { grid_status: "unknown", soc: 100 },
    { dtek_override_on_slot_id: "2026-12-06_12:30-16:30" },
    new Date("2026-12-06T14:25:00Z"), // 16:25 Kyiv
    parsedStale
  );
  assert.match(dashHtml, /🟢 <b>Свет есть<\/b>/);
});

async function makeSignedInitData(botToken, userObj, authDate) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(userObj));
  const pairs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dcs = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = new Uint8Array(await crypto.subtle.sign("HMAC", k1, enc.encode(botToken)));
  const k2 = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k2, enc.encode(dcs)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  params.set("hash", hex);
  return params.toString();
}

test("Mini App HTML, initData HMAC verification, group auth, state/action API, and compact keyboard", async () => {
  clearMemberAuthCache();
  const env = baseEnv({
    TELEGRAM_MINIAPP_URL: "https://t.me/odesa_light_monitor_bot?startapp=panel",
    WEBAPP_URL: "https://dtek-ecoflow-worker.silka96-power.workers.dev/app",
    ECOFLOW_ACCESS_KEY: "ak",
    ECOFLOW_SECRET_KEY: "sk",
    ECOFLOW_SN: "SN_R2P",
    ECOFLOW_AUTO_CONTROL: "true",
    OUKITEL_EMAIL: "u@example.com",
    OUKITEL_PASSWORD: "pw",
    OUKITEL_REGION: "EU",
    OUKITEL_AUTO_CONTROL: "true",
  });
  const cfg = loadConfig(env);

  // 1. Compact dashboard keyboard when TELEGRAM_MINIAPP_URL is configured
  const kbCompact = buildDashboardKeyboard(cfg, {});
  assert.equal(kbCompact.inline_keyboard.length, 3);
  assert.equal(kbCompact.inline_keyboard[0][0].url, "https://t.me/odesa_light_monitor_bot?startapp=panel");
  assert.equal(kbCompact.inline_keyboard[1][0].callback_data, "cb:refresh_stations");
  assert.equal(kbCompact.inline_keyboard[1][1].callback_data, "cb:refresh_dtek");
  assert.equal(kbCompact.inline_keyboard[2][0].callback_data, "cb:richie_panel");

  // 2. GET /app serves native HTML Mini App with 3 tabs
  const appResp = await worker.fetch(new Request("https://example.com/app"), env, {});
  assert.equal(appResp.status, 200);
  const html = await appResp.text();
  assert.match(html, /telegram-web-app\.js/);
  assert.match(html, /Станции/);
  assert.match(html, /График/);
  assert.match(html, /Настройки/);

  // 3. verifyTelegramInitData valid, tampered, expired
  const nowSec = Math.floor(Date.now() / 1000);
  const validInit = await makeSignedInitData(cfg.telegramBotToken, { id: 777001, first_name: "Alex" }, nowSec);
  const okV = await verifyTelegramInitData(validInit, cfg.telegramBotToken, nowSec);
  assert.equal(okV.ok, true);
  assert.equal(okV.user.id, 777001);

  const badV = await verifyTelegramInitData(validInit.replace("Alex", "Mallory"), cfg.telegramBotToken, nowSec);
  assert.equal(badV.ok, false);

  const expiredInit = await makeSignedInitData(cfg.telegramBotToken, { id: 777001 }, nowSec - 90000);
  const expV = await verifyTelegramInitData(expiredInit, cfg.telegramBotToken, nowSec);
  assert.equal(expV.ok, false);

  // 4. Unauthorized & non-member rejection on /api/webapp/state
  const unauthResp = await handleWebAppApi(new Request("https://example.com/api/webapp/state"), cfg, makeMockFetch([]));
  assert.equal(unauthResp.status, 401);

  const outsiderInit = await makeSignedInitData(cfg.telegramBotToken, { id: 999888, first_name: "Stranger" }, nowSec);
  const outsiderFetch = makeMockFetch([
    { match: (u) => u.includes("/getChatMember"), response: { json: { ok: true, result: { status: "left" } } } },
  ]);
  const forbidResp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/state", { headers: { "X-Telegram-Init-Data": outsiderInit } }),
    cfg,
    outsiderFetch
  );
  assert.equal(forbidResp.status, 403);

  // 5. Authorized group member: default state GET does NOT wake OUKITEL; ?wake=1 DOES wake OUKITEL
  let gistState = mergeDefaults({
    oukitel: { token: "tok_ok", token_expires_at: nowSec + 3600 },
    dtek_cache: { status: "on", date_today: "2026-12-09", schedule_today: [{ start: "14:00", end: "16:00" }] },
  });
  const staleMs = String((nowSec - 1800) * 1000);
  const oukControlCalls = [];
  const ecoPutCalls = [];
  const dmMessages = [];

  const mockApiFetch = makeMockFetch([
    { match: (u) => u.includes("/getChatMember"), response: { json: { ok: true, result: { status: "member" } } } },
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(gistState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        gistState = JSON.parse(body.files["state.json"].content);
        return { json: { ok: true } };
      },
    },
    {
      match: (u) => u.includes("/iot-open/sign/device/list"),
      response: { json: { code: "0", data: [{ sn: "SN_R2P", online: 1 }] } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/list") && m === "GET",
      response: { json: { code: "0", data: [{ sn: "SN_R2P", online: 1 }] } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota/all") && m === "GET",
      response: { json: { code: "0", data: { "pd.soc": 88, "inv.inputWatts": 120, "pd.wattsOutSum": 20, "mppt.cfgAcEnabled": 1, "mppt.cfgChgWatts": 500 } } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota") && m === "PUT",
      response: (_u, _m, body) => {
        ecoPutCalls.push(body);
        return { json: { code: "0" } };
      },
    },
    {
      match: (u) => u.includes("userDeviceList"),
      response: { json: { code: 200, data: { list: [{ productKey: "p11uve", deviceKey: "dk1", onlineStatus: 1 }] } } },
    },
    {
      match: (u) => u.includes("getDeviceBusinessAttributes"),
      response: {
        json: {
          code: 200,
          data: {
            deviceData: {},
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "95", createTime: staleMs },
              { resourceCode: "total_input_power", dataType: "INT", resourceValce: "40", createTime: staleMs },
              { resourceCode: "total_output_power", dataType: "INT", resourceValce: "40", createTime: staleMs },
              { resourceCode: "ac_charging_limit", dataType: "INT", resourceValce: "60", createTime: staleMs },
              { resourceCode: "high_frequency_reporting", dataType: "ENUM", resourceValce: "0", createTime: staleMs },
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("batchControlDevice"),
      response: (_u, _m, body) => {
        oukControlCalls.push(JSON.parse(body.data));
        return { json: { code: 200 } };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        dmMessages.push(body);
        return { json: { ok: true, result: { message_id: 901 } } };
      },
    },
    { match: (u) => u.includes("/editMessageText"), response: { json: { ok: true, result: true } } },
    { match: (u) => u.includes("/pinChatMessage"), response: { json: { ok: true, result: true } } },
    { match: (u) => u.includes("/setChatTitle"), response: { json: { ok: true, result: true } } },
    { match: (u) => u.includes("/deleteMessage"), response: { json: { ok: true, result: true } } },
  ]);

  const stateResp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/state", { headers: { "X-Telegram-Init-Data": validInit } }),
    cfg,
    mockApiFetch
  );
  assert.equal(stateResp.status, 200);
  const stateJson = await stateResp.json();
  assert.equal(stateJson.ok, true);
  assert.equal(stateJson.stations.ecoflow.soc, 88);
  assert.equal(stateJson.stations.oukitel.soc, 95);
  assert.equal(oukControlCalls.length, 0);

  // Explicit ?wake=1 triggers high_frequency_reporting=1
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => {
    fn();
    return 0;
  };
  try {
    const wakeResp = await handleWebAppApi(
      new Request("https://example.com/api/webapp/state?wake=1", { headers: { "X-Telegram-Init-Data": validInit } }),
      cfg,
      mockApiFetch
    );
    assert.equal(wakeResp.status, 200);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
  assert.equal(oukControlCalls.length, 1);
  assert.deepEqual(oukControlCalls[0], [{ high_frequency_reporting: 1 }]);

  // 6. Actions: EcoFlow DC port MUST be rejected (400), slider set_charge & set_oukitel_wake_mode work
  const blockDc = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_port", station: "ecoflow", port: "dc", enabled: false }),
    }),
    cfg,
    mockApiFetch
  );
  assert.equal(blockDc.status, 400);

  const efChg = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_charge", station: "ecoflow", value: 650 }),
    }),
    cfg,
    mockApiFetch
  );
  assert.equal(efChg.status, 200);
  assert.equal(ecoPutCalls.at(-1).params.chgWatts, 650);

  const oukChg = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_charge", station: "oukitel", value: 45 }),
    }),
    cfg,
    mockApiFetch
  );
  assert.equal(oukChg.status, 200);
  assert.deepEqual(oukControlCalls.at(-1), [{ ac_charging_limit: 45 }]);

  const wakeModeResp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_oukitel_wake_mode", mode: "manual" }),
    }),
    cfg,
    mockApiFetch
  );
  assert.equal(wakeModeResp.status, 200);
  assert.equal(gistState.oukitel_wake_mode, "manual");

  // 7. Private DM /start replies with web_app button for group members
  const dmRes = await handleUpdate(
    cfg,
    {
      update_id: 500,
      message: { chat: { id: 777001, type: "private" }, from: { id: 777001 }, text: "/start" },
    },
    mockApiFetch
  );
  assert.equal(dmRes.handled, "private_miniapp");
  assert.equal(dmMessages.at(-1).reply_markup.inline_keyboard[0][0].web_app.url, cfg.webappUrl);

  // 8. Human-first text schedule cards parity with Python (no passed-slot clutter, no emoji grids or plug icons)
  const visToday = formatDayVisualSchedule("📅", "Сегодня", "2026-12-09", [{ start: "14:00", end: "18:00" }], 21, 30, "11:00");
  assert.equal(visToday[0], "📅 <b>Сегодня, 9 декабря</b>");
  assert.match(visToday[1], /На сегодня отключений не планируется/);
  assert.match(visToday[1], /завтра в <b>11:00<\/b>/);
  assert.doesNotMatch(visToday[1], /14:00–18:00|прошло/);
  assert.doesNotMatch(visToday[1], /🟩|🔌/);

  const visTmrw = formatDayVisualSchedule(
    "🗓",
    "Завтра",
    "2026-12-10",
    [{ start: "11:00", end: "18:00" }, { start: "21:30", end: "24:00" }],
    null,
    0
  );
  assert.equal(visTmrw[0], "🗓 <b>Завтра, 10 декабря</b>");
  assert.match(visTmrw[1], /Отключения \(всего <b>9 ч 30 мин<\/b>\):/);
  assert.match(visTmrw[1], /на 7 ч/);
  assert.match(visTmrw[1], /на 2 ч 30 мин/);

  const visClear = formatDayVisualSchedule("📅", "Сегодня", "2026-12-11", [], 10, 0);
  assert.equal(visClear.length, 2);
  assert.match(visClear[1], /На сегодня отключений не планируется/);

  const visClearTmrw = formatDayVisualSchedule("🗓", "Завтра", "2026-12-12", [], null, 0);
  assert.match(visClearTmrw[1], /По графику весь день со светом/);
});

test("12 Smart Features: ICS calendar, iOS widget, safe light windows, scenes, appliances, and settings toggles", async () => {
  clearMemberAuthCache();
  const env = baseEnv({
    ECOFLOW_ACCESS_KEY: "ak",
    ECOFLOW_SECRET_KEY: "sk",
    ECOFLOW_SN: "SN_R2P",
    ECOFLOW_AUTO_CONTROL: "true",
    OUKITEL_EMAIL: "a@b.c",
    OUKITEL_PASSWORD: "pw",
    OUKITEL_REGION: "eu",
    OUKITEL_AUTO_CONTROL: "true",
    WEBAPP_URL: "https://example.com/app",
  });
  const cfg = loadConfig(env);

  let gistState = mergeDefaults({
    effective_grid_status: "on",
    dtek_cache: {
      date_today: "2026-12-09",
      date_tomorrow: "2026-12-10",
      status: "on",
      schedule_today: [{ start: "14:00", end: "18:00" }],
      schedule_tomorrow: [{ start: "11:00", end: "15:00" }],
    },
    ecoflow: {
      last_status: { grid_status: "on", soc: 88, ac_enabled: 1, watts_out: 45, cycles: 42, soh: 99, cell_delta_mv: 10 },
      auto_ctrl: { router_reserve_25: true },
    },
    oukitel: {
      token: "ouk_tok",
      token_expires_at: Math.floor(Date.now() / 1000) + 3600,
      last_status: { grid_status: "on", soc: 91, ac_enabled: 1, dc_enabled: 1, bms_version: 305, ac_version: 106 },
    },
  });

  const ecoPutCalls = [];
  const oukControlCalls = [];

  const mockFetch = makeMockFetch([
    {
      match: (u, m) => u.includes("/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(gistState) } } } }),
    },
    {
      match: (u, m) => u.includes("/gists/") && m === "PATCH",
      response: (_u, _m, b) => {
        gistState = JSON.parse(b.files["state.json"].content);
        return { json: { id: "gist123456" } };
      },
    },
    {
      match: (u) => u.includes("/getChatMember"),
      response: { json: { ok: true, result: { status: "administrator" } } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/list") && m === "GET",
      response: { json: { code: "0", data: [{ sn: "SN_R2P", online: 1 }] } },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota/all") && m === "GET",
      response: {
        json: {
          code: "0",
          data: {
            "pd.soc": 88,
            "inv.acInVol": 225000,
            "mppt.cfgAcEnabled": 1,
            "bms_bmsStatus.cycles": 42,
            "bms_bmsStatus.soh": 99,
            "bms_bmsStatus.maxCellVol": 3340,
            "bms_bmsStatus.minCellVol": 3330,
          },
        },
      },
    },
    {
      match: (u, m) => u.includes("/iot-open/sign/device/quota") && m === "PUT",
      response: (_u, _m, b) => {
        ecoPutCalls.push(b);
        return { json: { code: "0" } };
      },
    },
    {
      match: (u) => u.includes("v2/binding/enduserapi/userDeviceList"),
      response: { json: { code: 200, data: { list: [{ productKey: "p11uve", deviceKey: "dk1", onlineStatus: 1 }] } } },
    },
    {
      match: (u) => u.includes("v2/binding/enduserapi/getDeviceBusinessAttributes"),
      response: {
        json: {
          code: 200,
          data: {
            deviceData: {},
            customizeTslInfo: [
              { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "91", createTime: Date.now() },
              { resourceCode: "ac_switch", dataType: "BOOL", resourceValce: "true", createTime: Date.now() },
              { resourceCode: "BMS_Version", dataType: "INT", resourceValce: "305", createTime: Date.now() },
              { resourceCode: "AC_Version", dataType: "INT", resourceValce: "106", createTime: Date.now() },
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("v2/binding/enduserapi/batchControlDevice"),
      response: (_u, _m, b) => {
        oukControlCalls.push(JSON.parse(b.data));
        return { json: { code: 200 } };
      },
    },
    {
      match: (u) => u.includes("/editMessageText") || u.includes("/setChatTitle"),
      response: { json: { ok: true, result: true } },
    },
  ]);

  // 1. Feature 8: ICS Calendar + Safari/Outlook subscription page (403 bad token, HEAD + GET 200)
  const calToken = await deriveCapabilityToken(cfg, "ics-calendar-v1");
  const badCal = await worker.fetch(new Request("https://example.com/calendar/badtoken.ics"), env, {});
  assert.equal(badCal.status, 403);
  const badSub = await worker.fetch(new Request("https://example.com/calendar/subscribe/badtoken"), env, {});
  assert.equal(badSub.status, 403);
  const headCal = await worker.fetch(new Request(`https://example.com/calendar/${calToken}.ics`, { method: "HEAD" }), env, {});
  assert.equal(headCal.status, 200);
  assert.match(headCal.headers.get("content-disposition") || "", /dtek-schedule\.ics/);
  const okSub = await worker.fetch(new Request(`https://example.com/calendar/subscribe/${calToken}`), env, {});
  assert.equal(okSub.status, 200);
  const subHtml = await okSub.text();
  assert.match(subHtml, /webcal:\/\/example\.com\/calendar\//);
  assert.match(subHtml, /outlook\.office\.com\/calendar\/addcalendar/);
  assert.match(subHtml, /outlook\.live\.com\/calendar\/addcalendar/);
  const icsText = generateDtekIcs(gistState, new Date("2026-12-09T10:00:00Z"));
  assert.match(icsText, /BEGIN:VCALENDAR/);
  assert.match(icsText, /BEGIN:VEVENT/);
  assert.match(icsText, /SUMMARY:🔴 Нет света \(ДТЭК/);

  const badRss = await worker.fetch(new Request("https://example.com/calendar/rss/badtoken.xml"), env, {});
  assert.equal(badRss.status, 403);
  const badZip = await worker.fetch(new Request("https://example.com/calendar/powerautomate/badtoken.zip"), env, {});
  assert.equal(badZip.status, 403);
  const okZip = await worker.fetch(new Request(`https://example.com/calendar/powerautomate/${calToken}.zip`), env, {});
  assert.equal(okZip.status, 200);
  assert.equal(okZip.headers.get("content-type"), "application/zip");
  const zipBuf = new Uint8Array(await okZip.arrayBuffer());
  assert.equal(zipBuf[0], 0x50); // 'P'
  assert.equal(zipBuf[1], 0x4b); // 'K'
  const zipStr = new TextDecoder().decode(zipBuf);
  assert.match(zipStr, /Microsoft\.Flow\/flows\/8f4b2e61-9c44-4d3a-b7f1-52c91a84d301\/definition\.json/);
  assert.match(zipStr, /ListFeedItems/);
  assert.match(zipStr, /V4CalendarPostItem/);
  const atomXml = generateDtekAtomFeed(gistState, `https://example.com/calendar/rss/${calToken}.xml`, new Date("2026-12-09T10:00:00Z"));
  assert.match(atomXml, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
  assert.match(atomXml, /<id>DTEK-2026-12-09-1400-1800<\/id>/);
  assert.match(atomXml, /<published>2026-12-09T12:00:00Z<\/published>/);
  assert.match(atomXml, /<updated>2026-12-09T16:00:00Z<\/updated>/);

  // 2. Feature 11: iOS Widget endpoint (403 bad token, 200 valid JSON with zero OUKITEL wakes)
  const badWidget = await worker.fetch(new Request("https://example.com/api/widget/wrong"), env, {});
  assert.equal(badWidget.status, 403);
  const widgetToken = await deriveCapabilityToken(cfg, "ios-widget-v1");
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const okCal = await worker.fetch(new Request(`https://example.com/calendar/${calToken}.ics`), env, {});
    assert.equal(okCal.status, 200);
    assert.match(await okCal.text(), /BEGIN:VCALENDAR/);

    const okWidget = await worker.fetch(new Request(`https://example.com/api/widget/${widgetToken}`), env, {});
    assert.equal(okWidget.status, 200);
    const wJson = await okWidget.json();
    assert.equal(wJson.grid, "on");
    assert.equal(wJson.ecoflow_soc, 88);
    assert.equal(wJson.oukitel_soc, 91);
    assert.equal(oukControlCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Feature 9: Safe Light Windows for laundry/cooking
  const winLong = computeSafeLightWindows(gistState.dtek_cache, new Date("2026-12-09T08:00:00Z")); // 10:00 Kyiv -> 4h until 14:00
  assert.equal(winLong.current_window.active, true);
  assert.match(winLong.advice_ru, /стирка \(2 ч\)/);
  const winShort = computeSafeLightWindows(gistState.dtek_cache, new Date("2026-12-09T11:15:00Z")); // 13:15 Kyiv -> 45m until 14:00
  assert.match(winShort.advice_ru, /не запускать/);

  // 4. Signed Mini App actions: save_appliance, delete_appliance, set_toggle_setting, run_scene
  const authDate = Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({ id: 777001, first_name: "Slava" });
  const pairs = [
    ["auth_date", String(authDate)],
    ["query_id", "AAE123"],
    ["user", userJson],
  ].sort(([a], [b]) => (a < b ? -1 : 1));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secretBytes = await crypto.subtle.sign("HMAC", secretKey, enc.encode(cfg.telegramBotToken));
  const hashKey = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hashBytes = new Uint8Array(await crypto.subtle.sign("HMAC", hashKey, enc.encode(dataCheckString)));
  const hashHex = Array.from(hashBytes).map((b) => b.toString(16).padStart(2, "0")).join("");
  const validInit = new URLSearchParams([...pairs, ["hash", hashHex]]).toString();

  const saveApp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save_appliance", name: "Кофемашина", watts: 1200 }),
    }),
    cfg,
    mockFetch
  );
  assert.equal(saveApp.status, 200);
  const savedPayload = await saveApp.json();
  const added = savedPayload.data.appliances.find((a) => a.name === "Кофемашина");
  assert.ok(added);
  assert.equal(added.watts, 1200);

  const delApp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete_appliance", id: added.id }),
    }),
    cfg,
    mockFetch
  );
  assert.equal(delApp.status, 200);
  const afterDel = await delApp.json();
  assert.equal(afterDel.data.appliances.some((a) => a.id === added.id), false);

  for (const [key, val] of [
    ["router_reserve_25", false],
    ["morning_briefing_enabled", false],
    ["soft_start_enabled", false],
  ]) {
    const tResp = await handleWebAppApi(
      new Request("https://example.com/api/webapp/action", {
        method: "POST",
        headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_toggle_setting", key, enabled: val }),
      }),
      cfg,
      mockFetch
    );
    assert.equal(tResp.status, 200);
  }
  assert.equal(gistState.ecoflow.auto_ctrl.router_reserve_25, false);
  assert.equal(gistState.morning_briefing_enabled, false);
  assert.equal(gistState.soft_start_enabled, false);

  // Scene: leave_home (turns off 220V on both stations, NEVER touches EcoFlow DC!)
  ecoPutCalls.length = 0;
  oukControlCalls.length = 0;
  const leaveResp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run_scene", scene: "leave_home" }),
    }),
    cfg,
    mockFetch
  );
  assert.equal(leaveResp.status, 200);
  assert.equal(ecoPutCalls.some((c) => c.params?.enabled === 0), true);
  assert.equal(oukControlCalls.some((arr) => arr[0]?.ac_switch === false), true);

  // Scene: full_charge (800W EcoFlow + 100% OUKITEL)
  ecoPutCalls.length = 0;
  oukControlCalls.length = 0;
  const fullResp = await handleWebAppApi(
    new Request("https://example.com/api/webapp/action", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": validInit, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "run_scene", scene: "full_charge" }),
    }),
    cfg,
    mockFetch
  );
  assert.equal(fullResp.status, 200);
  assert.equal(ecoPutCalls.some((c) => c.params?.chgWatts === 800), true);
  assert.equal(oukControlCalls.some((arr) => arr[0]?.ac_charging_limit === 100), true);
});




test("GET /api/status enforces Bearer auth, formats Kyiv time, caches Gist 60s, and handles stale stations", async () => {
  const { default: worker, resetStatusCacheForTests } = await import("../src/index.js");
  const { buildStatusPayload } = await import("../src/core/status_api.js");
  resetStatusCacheForTests();

  const sampleState = {
    effective_grid_status: "on",
    dtek_cache: {
      status: "on",
      schedule_today: [{ start: "20:00", end: "23:00" }],
    },
    ecoflow: { last_soc: 84, watts_in: 0, watts_out: 120, offline_streak: 0 },
    oukitel: { last_soc: 91, watts_in: 0, watts_out: 0, offline_streak: 0 },
  };

  const payload = buildStatusPayload(sampleState, new Date("2026-12-11T17:15:00Z"));
  assert.equal(payload.updated_at, "19:15");
  assert.equal(payload.power_on, true);
  assert.equal(payload.next_event, "Отключение в 20:00");
  assert.equal(payload.text, "⚡ Свет есть | EcoFlow: 84% | OUKITEL: 91% | Откл: 20:00");
  assert.deepEqual(payload.ecoflow, { soc: 84, watts_in: 0, watts_out: 120, online: true });
  assert.deepEqual(payload.oukitel, { soc: 91, watts_in: 0, watts_out: 0, online: true });

  const stalePayload = buildStatusPayload({ effective_grid_status: "off", ecoflow: { last_soc: 50, offline_streak: 2 } }, new Date("2026-12-11T17:15:00Z"));
  assert.equal(stalePayload.power_on, false);
  assert.deepEqual(stalePayload.ecoflow, { soc: null, watts_in: 0, watts_out: 0, online: false });
  assert.deepEqual(stalePayload.oukitel, { soc: null, watts_in: 0, watts_out: 0, online: false });

  const env = {
    STATUS_API_TOKEN: "super-secret-status-token",
    GIST_ID: "gist-status-test",
    GIST_TOKEN: "ghp_test",
  };

  const unauth = await worker.fetch(new Request("https://example.com/api/status"), env);
  assert.equal(unauth.status, 401);
  assert.deepEqual(await unauth.json(), { error: "unauthorized" });

  const badAuth = await worker.fetch(
    new Request("https://example.com/api/status", {
      headers: { Authorization: "Bearer wrong-token" },
    }),
    env
  );
  assert.equal(badAuth.status, 401);

  let gistFetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.github.com/gists/")) {
      gistFetchCount += 1;
      return new Response(
        JSON.stringify({ files: { "state.json": { content: JSON.stringify(sampleState) } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const ok1 = await worker.fetch(
      new Request("https://example.com/api/status", {
        headers: { Authorization: "Bearer super-secret-status-token" },
      }),
      env
    );
    assert.equal(ok1.status, 200);
    assert.equal(ok1.headers.get("Content-Type"), "application/json; charset=utf-8");
    assert.equal(ok1.headers.get("Cache-Control"), "private, max-age=60");
    const body1 = await ok1.json();
    assert.equal(body1.power_on, true);
    assert.equal(body1.ecoflow.soc, 84);
    assert.equal(gistFetchCount, 1);

    const ok2 = await worker.fetch(
      new Request("https://example.com/api/status", {
        headers: { Authorization: "Bearer super-secret-status-token" },
      }),
      env
    );
    assert.equal(ok2.status, 200);
    assert.equal(gistFetchCount, 1);
  } finally {
    globalThis.fetch = origFetch;
    resetStatusCacheForTests();
  }
});

test("Richie feeding timer: 3x/day, 6h interval, 15m snooze, before-12:00 breakfast rule, and cron", async () => {
  // 1. Breakfast before 12:00 Kyiv (2026-12-12 09:00 Kyiv = 07:00 UTC) sets +6h timer
  const morningDate = new Date("2026-12-12T07:00:00Z");
  const stMorning = {};
  const r1 = recordRichieFeeding(stMorning, {
    actorName: "Вячеслав",
    source: "panel",
    nowDate: morningDate,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.meal, 1);
  assert.equal(r1.breakfastBeforeNoon, true);
  assert.equal(r1.nextRemindAt, Math.floor(morningDate.getTime() / 1000) + 6 * 3600);
  assert.match(buildRichieButtonLabel(stMorning, morningDate), /1\/3 · след\. в 15:00/);

  // 2. Double-tap guard blocks accidental re-tap within 30 min on pinned button
  const tooSoon = new Date("2026-12-12T07:10:00Z");
  const rGuard = recordRichieFeeding(stMorning, {
    actorName: "Девушка",
    source: "panel",
    nowDate: tooSoon,
  });
  assert.equal(rGuard.ok, false);
  assert.equal(rGuard.status, "double_tap_guard");
  assert.equal(stMorning.richie.count, 1);

  // 3. Snooze +15m
  const lunchDue = new Date("2026-12-12T13:00:00Z"); // 15:00 Kyiv
  const snz = snoozeRichieReminder(stMorning, { actorName: "Девушка", nowDate: lunchDue });
  assert.equal(snz.ok, true);
  assert.equal(snz.nextRemindAt, Math.floor(lunchDue.getTime() / 1000) + 15 * 60);
  assert.match(buildRichieButtonLabel(stMorning, lunchDue), /напомню в 15:15/);

  // 4. Meal 2 (lunch) sets another +6h timer; meal 3 (dinner) stops timers (max 3/day)
  const lunchFed = new Date("2026-12-12T13:16:00Z");
  const r2 = recordRichieFeeding(stMorning, { actorName: "Девушка", source: "reminder", nowDate: lunchFed });
  assert.equal(r2.ok, true);
  assert.equal(r2.meal, 2);
  assert.equal(r2.nextRemindAt, Math.floor(lunchFed.getTime() / 1000) + 6 * 3600);

  const dinnerFed = new Date("2026-12-12T19:16:00Z");
  const r3 = recordRichieFeeding(stMorning, { actorName: "Вячеслав", source: "reminder", nowDate: dinnerFed });
  assert.equal(r3.ok, true);
  assert.equal(r3.meal, 3);
  assert.equal(r3.completedToday, true);
  assert.equal(r3.nextRemindAt, null);
  assert.equal(buildRichieButtonLabel(stMorning, dinnerFed), "🐶 Ричи сыт (3/3)");

  const r4 = recordRichieFeeding(stMorning, { actorName: "Вячеслав", source: "panel", nowDate: dinnerFed });
  assert.equal(r4.ok, false);
  assert.equal(r4.status, "already_full");

  // 5. After-12:00 breakfast rule: no timer set even if fed at 12:30
  const afternoonDate = new Date("2026-12-12T10:30:00Z"); // 12:30 Kyiv
  const stLate = {};
  const late1 = recordRichieFeeding(stLate, { actorName: "Вячеслав", source: "panel", nowDate: afternoonDate });
  assert.equal(late1.ok, true);
  assert.equal(late1.breakfastBeforeNoon, false);
  assert.equal(late1.nextRemindAt, null);
  assert.match(buildRichieButtonLabel(stLate, afternoonDate), /1\/3 · без таймера/);

  const eveningDate = new Date("2026-12-12T16:30:00Z");
  const late2 = recordRichieFeeding(stLate, { actorName: "Девушка", source: "panel", nowDate: eveningDate });
  assert.equal(late2.ok, true);
  assert.equal(late2.nextRemindAt, null);

  // 6. Midnight Kyiv rollover resets counter back to 0/3
  const nextMorning = new Date("2026-12-13T07:00:00Z");
  assert.equal(buildRichieButtonLabel(stMorning, nextMorning), "🐶 Покормил Ричи (0/3)");

  // 7. End-to-end Worker cron + webhook callback flow ("Кормлю" & "Напомни через 15 минут" + /richie)
  const nowReal = new Date();
  const nowRealSec = Math.floor(nowReal.getTime() / 1000);
  const todayRealStr = getKyivRichieClock(nowReal).dateStr;
  let remoteState = {
    pinned_message_id: 555,
    richie: {
      date: todayRealStr,
      feedings: [{ at: nowRealSec - 6 * 3600, by: "Вячеслав", meal: 1 }],
      count: 1,
      breakfast_before_noon: true,
      next_remind_at: nowRealSec,
      remind_kind: "next_meal",
      active_remind_msg_id: null,
      last_reminded_at: null,
    },
  };

  const cfg = loadConfig(baseEnv({ TELEGRAM_MINIAPP_URL: "https://t.me/odesa_light_monitor_bot?startapp=panel" }));
  const mockFetch = makeMockFetch([
    {
      match: (u, m) => u.includes("api.github.com/gists/") && m === "GET",
      response: () => ({ json: { files: { "state.json": { content: JSON.stringify(remoteState) } } } }),
    },
    {
      match: (u, m) => u.includes("api.github.com/gists/") && m === "PATCH",
      response: (_u, _m, body) => {
        remoteState = JSON.parse(body.files["state.json"].content);
        return { json: {} };
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: () => ({ json: { ok: true, result: { message_id: 777 } } }),
    },
    {
      match: (u) => u.includes("/editMessageReplyMarkup") || u.includes("/editMessageText") || u.includes("/answerCallbackQuery"),
      response: () => ({ json: { ok: true, result: true } }),
    },
  ]);

  // Cron fires before due -> idle, zero Gist PATCHes
  const idleRes = await runRichieCronTick(cfg, new Date((nowRealSec - 60) * 1000), mockFetch);
  assert.equal(idleRes.action, "idle");
  assert.equal(mockFetch.calls.filter((c) => c.method === "PATCH").length, 0);

  // Cron fires at due -> sends reminder with 2 buttons ("Кормлю" + "Напомни через 15 минут")
  const dueRes = await runRichieCronTick(cfg, new Date((nowRealSec + 5) * 1000), mockFetch);
  assert.equal(dueRes.action, "reminded");
  assert.equal(dueRes.messageId, 777);
  const remSend = mockFetch.calls.find((c) => c.url.includes("/sendMessage"));
  assert.match(remSend.body.text, /Пора покормить Ричи/);
  assert.equal(remSend.body.disable_notification, false);
  assert.deepEqual(
    remSend.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
    ["cb:richie_feed", "cb:richie_snooze_15"]
  );
  assert.equal(remoteState.richie.active_remind_msg_id, 777);

  // User taps "Напомни через 15 минут"
  const snoozeRes = await handleUpdate(
    cfg,
    {
      callback_query: {
        id: "cq_snz",
        from: { id: 1, first_name: "Алина" },
        message: { message_id: 777, chat: { id: cfg.telegramChatIdNum } },
        data: "cb:richie_snooze_15",
      },
    },
    mockFetch
  );
  assert.equal(snoozeRes.handled, "callback_query");
  assert.equal(remoteState.richie.remind_kind, "snooze");
  assert.ok(remoteState.richie.next_remind_at > 0);

  // User taps "Кормлю" -> count becomes 2 and +6h timer is set
  const feedRes = await handleUpdate(
    cfg,
    {
      callback_query: {
        id: "cq_fed",
        from: { id: 2, first_name: "Вячеслав" },
        message: { message_id: 777, chat: { id: cfg.telegramChatIdNum } },
        data: "cb:richie_feed",
      },
    },
    mockFetch
  );
  assert.equal(feedRes.handled, "callback_query");
  assert.equal(remoteState.richie.count, 2);
  assert.equal(remoteState.richie.remind_kind, "next_meal");
  assert.ok(remoteState.richie.next_remind_at > Math.floor(Date.now() / 1000) + 5 * 3600);

  // /richie command shows feeding summary + reset button
  const cmdRes = await handleUpdate(
    cfg,
    {
      message: {
        message_id: 800,
        chat: { id: cfg.telegramChatIdNum, type: "supergroup" },
        text: "/richie",
      },
    },
    mockFetch
  );
  assert.equal(cmdRes.handled, "command");
  const lastSent = mockFetch.calls.filter((c) => c.url.includes("/sendMessage")).pop();
  assert.match(lastSent.body.text, /Ричи · кормление за сегодня \(2\/3\)/);
  assert.ok(
    lastSent.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "cb:richie_reset_ask")
  );

  // 8. 30-min unanswered nudge + 11:00 morning check-in
  remoteState = {
    pinned_message_id: 555,
    richie: {
      date: "2026-12-12",
      feedings: [],
      count: 0,
      breakfast_before_noon: false,
      next_remind_at: null,
      remind_kind: null,
      active_remind_msg_id: null,
      active_nudge_msg_id: null,
      morning_ping_sent: false,
      morning_ping_msg_id: null,
      nudge_sent_for_meal: null,
      last_reminded_at: null,
    },
  };

  const pingRes = await runRichieCronTick(cfg, new Date("2026-12-12T09:00:05Z"), mockFetch); // 11:00 Kyiv
  assert.equal(pingRes.action, "morning_ping");
  assert.equal(remoteState.richie.morning_ping_sent, true);
  // Second tick in 11:xx does not send duplicate ping
  const pingDup = await runRichieCronTick(cfg, new Date("2026-12-12T09:05:05Z"), mockFetch);
  assert.equal(pingDup.action, "idle");

  // Unanswered reminder gets 1 follow-up nudge after 30 minutes
  const remTs = Math.floor(new Date("2026-12-12T13:00:00Z").getTime() / 1000);
  remoteState.richie = {
    date: "2026-12-12",
    feedings: [{ at: remTs - 6 * 3600, by: "Вячеслав", meal: 1 }],
    count: 1,
    breakfast_before_noon: true,
    next_remind_at: null,
    remind_kind: null,
    active_remind_msg_id: 777,
    active_nudge_msg_id: null,
    morning_ping_sent: true,
    morning_ping_msg_id: null,
    nudge_sent_for_meal: null,
    last_reminded_at: remTs,
  };
  const nudgeRes = await runRichieCronTick(cfg, new Date("2026-12-12T13:30:05Z"), mockFetch);
  assert.equal(nudgeRes.action, "nudged");
  assert.equal(remoteState.richie.nudge_sent_for_meal, 2);
  const nudgeDup = await runRichieCronTick(cfg, new Date("2026-12-12T13:35:05Z"), mockFetch);
  assert.equal(nudgeDup.action, "idle");

  // 9. Cross-message reminder double-tap guard (10 min) prevents duplicate meal count
  const stDupRem = {};
  const m1 = recordRichieFeeding(stDupRem, { actorName: "Алина", source: "panel", nowDate: new Date("2026-12-12T07:00:00Z") });
  assert.equal(m1.ok, true);
  const m2 = recordRichieFeeding(stDupRem, { actorName: "Вячеслав", source: "reminder", nowDate: new Date("2026-12-12T07:03:00Z") });
  assert.equal(m2.ok, false);
  assert.equal(m2.status, "double_tap_guard");

  // 10. parseKyivSlotEpochMs handles late-night slots (22:00-24:00) in winter (UTC+2) and summer DST (UTC+3) without +24h wrap
  assert.equal(parseKyivSlotEpochMs("2026-12-14", "22:00"), Date.parse("2026-12-14T20:00:00Z"));
  assert.equal(parseKyivSlotEpochMs("2026-12-14", "23:30"), Date.parse("2026-12-14T21:30:00Z"));
  assert.equal(parseKyivSlotEpochMs("2026-12-14", "24:00"), Date.parse("2026-12-14T22:00:00Z"));
  assert.equal(parseKyivSlotEpochMs("2026-07-14", "21:00"), Date.parse("2026-07-14T18:00:00Z"));
  assert.equal(parseKyivSlotEpochMs("2026-07-14", "23:30"), Date.parse("2026-07-14T20:30:00Z"));
  assert.equal(parseKyivSlotEpochMs("2026-07-14", "24:00"), Date.parse("2026-07-14T21:00:00Z"));
});
