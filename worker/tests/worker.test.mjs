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
  runWithServiceCleanup,
} from "../src/core/telegram.js";
import { handleUpdate } from "../src/core/router.js";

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
  assert.equal(kbDtek.inline_keyboard.length, 1);
  assert.equal(kbDtek.inline_keyboard[0][0].callback_data, "cb:refresh_stations");
  assert.equal(kbDtek.inline_keyboard[0][1].callback_data, "cb:refresh_dtek");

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
  assert.equal(kbActive.inline_keyboard.length, 7);
  assert.equal(kbActive.inline_keyboard[1][0].callback_data, "cb:ouk_ac_ask");
  assert.match(kbActive.inline_keyboard[1][0].text, /ВКЛ/);
  assert.equal(kbActive.inline_keyboard[2][0].callback_data, "cb:ouk_dc_ask");
  assert.match(kbActive.inline_keyboard[2][0].text, /USB \/ 12В Oukitel: ВЫКЛ/);
  assert.equal(kbActive.inline_keyboard[3][0].callback_data, "cb:ouk_chg_25");
  assert.match(kbActive.inline_keyboard[3][0].text, /^✓/);
  assert.equal(kbActive.inline_keyboard[4][0].callback_data, "cb:ef_turbo");
  assert.equal(kbActive.inline_keyboard[5][0].callback_data, "cb:ef_ac_ask");
  assert.equal(kbActive.inline_keyboard[6][0].text, "🤖 Авто-режим: ВКЛ");

  const kbPaused = buildDashboardKeyboard(cfgAll, { auto_control_paused: true });
  assert.equal(kbPaused.inline_keyboard[6][0].text, "⏸ Авто-режим: НА ПАУЗЕ");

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

test("Pinned dashboard displays pause and manual override banners", () => {
  const cfg = loadConfig(baseEnv());
  const now = new Date("2026-12-02T12:00:00Z"); // 14:00 Kyiv
  const exp = Math.floor(now.getTime() / 1000) + 7200; // 16:00 Kyiv
  const html = buildPinnedDashboard(
    cfg,
    { status: "on", schedule_today: [{ start: "15:00", end: "18:00" }] },
    null,
    {
      auto_control_paused: true,
      manual_override: { mode: "turbo", watts: 800, expires_at: exp },
    },
    now
  );
  assert.match(html, /Авто-режим на паузе/);
  assert.match(html, /Ручная зарядка до 16:00/);

  const sched = buildScheduleMessage({
    queue: "Черга 1.1",
    date_today: "2026-12-02",
    schedule_today: [{ start: "15:00", end: "18:00" }],
    date_tomorrow: "2026-12-03",
    schedule_tomorrow: [{ start: "09:00", end: "12:00" }],
  });
  assert.match(sched, /3\.0 ч/);
  assert.match(sched, /09:00–12:00/);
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
  assert.match(toasts[0], /Обновлено: EF 94%/);
  assert.equal(titles[0], "🟢 Свет | 94%");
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
  assert.match(sent[0].text, /График ДТЭК/);

  await handleUpdate(
    cfg,
    { update_id: 33, message: { chat: { id: -100999888777 }, text: "/status" } },
    routerMock
  );
  assert.match(sent[1].text, /Текущий статус/);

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
    last_chat_title: "🟢 Свет (ДТЭК)",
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
  assert.match(dtekToasts[0], /Обновлено: Свет есть/);

  // Simulate concurrent GH Actions write during /panel (pinned_message_id changes from null -> 88)
  let concurrentState = {
    pinned_message_id: null,
    last_chat_title: "🟢 Свет (ДТЭК)",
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
  assert.match(toasts[0], /Обновлено: OUK 99% \(220В\)/);
  assert.equal(titles[0], "🟢 Свет | 99%");
  assert.match(edited[0].text, /OUKITEL:/);
  assert.equal(gistState.oukitel.token, "ouk_tok_1");
  assert.equal(gistState.oukitel.ac_enabled, 1);

  await handleUpdate(
    cfgOuk,
    { update_id: 51, message: { chat: { id: -100999888777 }, text: "/status" } },
    oukRouterMock
  );
  assert.match(sent[0].text, /OUKITEL:/);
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
  assert.match(transientToasts[0], /OUKITEL не отвечает/);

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
  assert.equal(dualTitles[0], "🟢 Свет | 100%/58%");
  assert.equal(dualState.last_chat_title, "🟢 Свет | 100%/58%");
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

  // Solar-only input (ac_input=0, dc_input=38, total_input_power=38) remains grid_status="off"
  const solar = parseOukitelTelemetry(
    {
      deviceData: {},
      customizeTslInfo: [
        { resourceCode: "battery_percentage", dataType: "INT", resourceValce: "82" },
        { resourceCode: "ac_input", dataType: "INT", resourceValce: "0" },
        { resourceCode: "dc_input", dataType: "INT", resourceValce: "38" },
        { resourceCode: "total_input_power", dataType: "INT", resourceValce: "38" },
      ],
    },
    true,
    false
  );
  assert.equal(solar.grid_status, "off");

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
    oukitel: { ac_enabled: 1, dc_enabled: 0, ac_chg_limit: 100 },
  });
  const btnTexts = kb.inline_keyboard.flat().map((b) => b.text);
  assert.ok(btnTexts.includes("🟢 Розетки Oukitel: ВКЛ (выкл?)"));
  assert.ok(btnTexts.includes("⭕ USB / 12В Oukitel: ВЫКЛ (вкл?)"));
  assert.ok(btnTexts.includes("✓ ⚡ Заряд 100%"));

  // 1. Empty actions -> zero beacons
  const emptyCalls = [];
  const emptyRes = await runWithServiceCleanup(cfgOuk, cfgOuk.telegramChatId, [], async (u) => {
    emptyCalls.push(u);
    return new Response("{}");
  });
  assert.equal(emptyRes.ran, false);
  assert.equal(emptyCalls.length, 0);

  // 2. Normal beacon cleanup (m1=10, 1 action -> m2=12) deletes [10, 11, 12]
  const beaconSeq1 = [10, 12];
  const deleted1 = [];
  const sentBodies1 = [];
  const mock1 = makeMockFetch([
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        sentBodies1.push(body);
        return { json: { ok: true, result: { message_id: beaconSeq1.shift() } } };
      },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: (_u, _m, body) => {
        deleted1.push(body.message_id);
        return { json: { ok: true, result: true } };
      },
    },
  ]);
  const res1 = await runWithServiceCleanup(
    cfgOuk,
    cfgOuk.telegramChatId,
    [{ type: "setChatTitle", run: async () => true }],
    mock1
  );
  assert.deepEqual(deleted1, [10, 11, 12]);
  assert.deepEqual(res1.deleted, [10, 11, 12]);
  assert.equal(sentBodies1[0].text, ".");
  assert.equal(sentBodies1[0].disable_notification, true);

  // 3. Human sent message between beacons (m1=20, 1 action, m2=23 -> gap 2 > 1 -> delete ONLY 20 & 23; tolerate delete error)
  const beaconSeq2 = [20, 23];
  const deleted2 = [];
  const mock2 = makeMockFetch([
    {
      match: (u) => u.includes("/sendMessage"),
      response: () => ({ json: { ok: true, result: { message_id: beaconSeq2.shift() } } }),
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: (_u, _m, body) => {
        deleted2.push(body.message_id);
        if (body.message_id === 23) {
          return { status: 400, json: { ok: false, error_code: 400, description: "message to delete not found" } };
        }
        return { json: { ok: true, result: true } };
      },
    },
  ]);
  const res2 = await runWithServiceCleanup(
    cfgOuk,
    cfgOuk.telegramChatId,
    [{ type: "setChatTitle", run: async () => true }],
    mock2
  );
  assert.deepEqual(deleted2, [20, 23]);
  assert.deepEqual(res2.deleted, [20]);

  // 4. Error in action still cleans m1 in finally
  const deleted3 = [];
  const mock3 = makeMockFetch([
    {
      match: (u) => u.includes("/sendMessage"),
      response: { json: { ok: true, result: { message_id: 30 } } },
    },
    {
      match: (u) => u.includes("/deleteMessage"),
      response: (_u, _m, body) => {
        deleted3.push(body.message_id);
        return { json: { ok: true, result: true } };
      },
    },
  ]);
  await assert.rejects(
    () =>
      runWithServiceCleanup(
        cfgOuk,
        cfgOuk.telegramChatId,
        [{ type: "setChatTitle", run: async () => { throw new Error("boom"); } }],
        mock3
      ),
    /boom/
  );
  assert.deepEqual(deleted3, [30]);

  // 5. Grouped /panel (first pin + setChatTitle uses ONE pair of beacons) & webhook service update auto-deletion
  let panelState = {
    pinned_message_id: null,
    last_chat_title: null,
    last_title_status: null,
    last_title_soc: null,
    dtek_cache: { status: "on", schedule_today: [] },
    oukitel: { token: null, token_expires_at: null },
  };
  let nextMsgId = 100;
  const futureExp = Math.floor(Date.now() / 1000) + 7200;
  const panelBeacons = [];
  const panelDeleted = [];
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
            ],
          },
        },
      },
    },
    {
      match: (u) => u.includes("/sendMessage"),
      response: (_u, _m, body) => {
        const id = nextMsgId++;
        if (body.text === ".") {
          panelBeacons.push(id);
          // Simulate 2 service messages created between m1 and m2
          nextMsgId += 2;
        }
        return { json: { ok: true, result: { message_id: id } } };
      },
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
  ]);

  await handleUpdate(
    cfgOuk,
    { update_id: 90, message: { chat: { id: -100999888777 }, text: "/panel" } },
    svcMock
  );
  // 100=dashboard msg, 101=m1 beacon, (102,103=pin+title service msgs), 104=m2 beacon
  assert.equal(panelBeacons.length, 2);
  assert.deepEqual(panelDeleted, [101, 102, 103, 104]);

  // Incoming webhook service message (manual title/photo/pin change by user) is auto-deleted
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
});

