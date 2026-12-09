const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const MEMBER_CACHE_MAX = 64;

const memberCache = new Map();

export function clearMemberAuthCache() {
  memberCache.clear();
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function hmacSha256Raw(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

/**
 * Cryptographically verifies Telegram WebApp initData using Web Crypto HMAC-SHA256.
 * Spec: secret_key = HMAC_SHA256("WebAppData", bot_token);
 *       hash = hex(HMAC_SHA256(secret_key, sorted_kv_lines))
 */
export async function verifyTelegramInitData(
  initDataRaw,
  botToken,
  nowSec = Math.floor(Date.now() / 1000),
  maxAgeSec = 86400
) {
  if (!initDataRaw || typeof initDataRaw !== "string" || !botToken) {
    return { ok: false, error: "Отсутствуют данные авторизации Telegram" };
  }

  const params = new URLSearchParams(initDataRaw);
  const hash = (params.get("hash") || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, error: "Некорректная подпись Telegram" };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === "hash") continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const enc = new TextEncoder();
  const secretKey = await hmacSha256Raw(enc.encode("WebAppData"), enc.encode(botToken));
  const computedHex = bytesToHex(await hmacSha256Raw(secretKey, enc.encode(dataCheckString)));

  if (!timingSafeEqualStr(computedHex, hash)) {
    return { ok: false, error: "Подпись Telegram не прошла проверку" };
  }

  const authDate = Number.parseInt(params.get("auth_date") || "", 10);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: "Некорректное время авторизации" };
  }
  if (authDate > nowSec + 300 || nowSec - authDate > maxAgeSec) {
    return { ok: false, error: "Сессия устарела — закройте и откройте пульт заново" };
  }

  let user = null;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    user = null;
  }
  const userId = Number(user?.id);
  if (!user || !Number.isSafeInteger(userId) || userId <= 0) {
    return { ok: false, error: "Не удалось определить пользователя Telegram" };
  }

  return { ok: true, user: { ...user, id: userId }, authDate };
}

export async function isAllowedGroupMember(cfg, userId, fetchFn = fetch) {
  const uid = Number(userId);
  if (!cfg?.telegramBotToken || !cfg?.telegramChatId || !Number.isSafeInteger(uid) || uid <= 0) {
    return false;
  }

  const cacheKey = `${cfg.telegramChatId}:${uid}`;
  const nowMs = Date.now();
  const cached = memberCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.allowed;
  }

  try {
    const resp = await fetchFn(
      `https://api.telegram.org/bot${cfg.telegramBotToken}/getChatMember`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: cfg.telegramChatId,
          user_id: uid,
        }),
      }
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.ok) {
      return false;
    }
    const status = String(data?.result?.status || "");
    const allowed =
      status === "creator" ||
      status === "administrator" ||
      status === "member" ||
      (status === "restricted" && data?.result?.is_member === true);

    if (memberCache.size >= MEMBER_CACHE_MAX) {
      const firstKey = memberCache.keys().next().value;
      if (firstKey !== undefined) memberCache.delete(firstKey);
    }
    memberCache.set(cacheKey, {
      allowed,
      expiresAtMs: nowMs + (allowed ? MEMBER_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
    });
    return allowed;
  } catch {
    return false;
  }
}

export async function authenticateWebAppRequest(request, cfg, fetchFn = fetch) {
  const initDataRaw = request.headers.get("X-Telegram-Init-Data") || "";
  const verified = await verifyTelegramInitData(initDataRaw, cfg.telegramBotToken);
  if (!verified.ok) {
    return { ok: false, status: 401, error: verified.error };
  }
  const allowed = await isAllowedGroupMember(cfg, verified.user.id, fetchFn);
  if (!allowed) {
    return { ok: false, status: 403, error: "Доступ только для участников группы" };
  }
  return { ok: true, user: verified.user };
}
