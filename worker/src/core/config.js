function parseBool(val, defaultVal = false) {
  if (val === undefined || val === null) return defaultVal;
  const s = String(val).trim().toLowerCase();
  if (!s) return defaultVal;
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function parseIntOr(val, defaultVal) {
  if (val === undefined || val === null) return defaultVal;
  const s = String(val).trim();
  if (!s) return defaultVal;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : defaultVal;
}

function cleanStr(val) {
  if (val === undefined || val === null) return "";
  return String(val).trim();
}

export function loadConfig(env = {}) {
  const telegramBotToken = cleanStr(env.TELEGRAM_BOT_TOKEN);
  const telegramChatId = cleanStr(env.TELEGRAM_CHAT_ID);
  const chatIdParsed = Number(telegramChatId);
  const telegramChatIdNum =
    telegramChatId && Number.isSafeInteger(chatIdParsed) ? chatIdParsed : null;

  const webhookSecret = cleanStr(env.WEBHOOK_SECRET);
  const gistId = cleanStr(env.GIST_ID);
  const gistToken = cleanStr(env.GIST_TOKEN);
  const ghDispatchToken = cleanStr(env.GH_DISPATCH_TOKEN) || gistToken;
  const ghRepo = cleanStr(env.GH_REPO) || "SiLka96/dtek-ecoflow-monitor";

  const ecoflowAccessKey = cleanStr(env.ECOFLOW_ACCESS_KEY);
  const ecoflowSecretKey = cleanStr(env.ECOFLOW_SECRET_KEY);
  const ecoflowSn = cleanStr(env.ECOFLOW_SN);
  const ecoflowAutoControl = parseBool(env.ECOFLOW_AUTO_CONTROL, false);
  const ecoflowTurboWatts = parseIntOr(env.ECOFLOW_TURBO_WATTS, 800);
  const ecoflowQuietWatts = parseIntOr(env.ECOFLOW_QUIET_WATTS, 250);

  const oukitelEmail = cleanStr(env.OUKITEL_EMAIL);
  const oukitelPassword = cleanStr(env.OUKITEL_PASSWORD);
  const oukitelRegion = cleanStr(env.OUKITEL_REGION);
  const oukitelAutoControl = parseBool(env.OUKITEL_AUTO_CONTROL, false);
  const autoChatTitle = parseBool(env.AUTO_CHAT_TITLE, true);
  const telegramMiniappUrl = cleanStr(env.TELEGRAM_MINIAPP_URL);
  const webappUrl =
    cleanStr(env.WEBAPP_URL) || "https://dtek-ecoflow-worker.silka96-power.workers.dev/app";

  const ecoflowActive = Boolean(ecoflowAccessKey && ecoflowSecretKey && ecoflowSn);
  const oukitelActive = Boolean(oukitelEmail && oukitelPassword && oukitelRegion);
  const hasAutoControl =
    (ecoflowActive && ecoflowAutoControl) || (oukitelActive && oukitelAutoControl);
  const mode = ecoflowActive || oukitelActive ? "HYBRID" : "DTEK_ONLY";

  return {
    telegramBotToken,
    telegramChatId,
    telegramChatIdNum,
    webhookSecret,
    gistId,
    gistToken,
    ghDispatchToken,
    ghRepo,
    ecoflowAccessKey,
    ecoflowSecretKey,
    ecoflowSn,
    ecoflowAutoControl,
    ecoflowTurboWatts,
    ecoflowQuietWatts,
    oukitelEmail,
    oukitelPassword,
    oukitelRegion,
    oukitelAutoControl,
    autoChatTitle,
    telegramMiniappUrl,
    webappUrl,
    ecoflowActive,
    oukitelActive,
    hasAutoControl,
    mode,
  };
}

export function getSensitiveValues(cfg) {
  if (!cfg) return [];
  const raw = [
    cfg.telegramBotToken,
    cfg.telegramChatId,
    cfg.webhookSecret,
    cfg.gistId,
    cfg.gistToken,
    cfg.ghDispatchToken,
    cfg.ecoflowAccessKey,
    cfg.ecoflowSecretKey,
    cfg.ecoflowSn,
    cfg.oukitelEmail,
    cfg.oukitelPassword,
  ];
  return raw.filter((v) => typeof v === "string" && v.trim().length >= 2);
}

export function redactText(text, cfg) {
  if (!text) return "";
  let out = String(text);
  for (const secret of getSensitiveValues(cfg)) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
