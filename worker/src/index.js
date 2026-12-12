import { loadConfig } from "./core/config.js";
import { loadState } from "./core/gist.js";
import { fetchEcoFlowStatus } from "./core/ecoflow.js";
import { fetchOukitelStatus } from "./core/oukitel.js";
import { handleUpdate, runRichieCronTick } from "./core/router.js";
import { handleWebAppApi } from "./core/webapp_api.js";
import { buildStatusPayload } from "./core/status_api.js";
import {
  buildCalendarSubscribeHtml,
  buildIosWidgetPayload,
  buildPowerAutomatePackageZip,
  generateDtekAtomFeed,
  generateDtekIcs,
  verifyCapabilityToken,
} from "./core/webapp_extras.js";
import { renderMiniAppHtml } from "./core/webapp_ui.js";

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

const STATUS_CACHE_TTL_MS = 60_000;
const statusStateCache = new Map();

async function loadStateCached(cfg) {
  const key = cfg.gistId || "default";
  const now = Date.now();
  const cached = statusStateCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.state;
  }
  const state = await loadState(cfg);
  statusStateCache.set(key, { state, expiresAt: now + STATUS_CACHE_TTL_MS });
  return state;
}

export function resetStatusCacheForTests() {
  statusStateCache.clear();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && (pathname === "/app" || pathname === "/app/")) {
      return new Response(renderMiniAppHtml(loadConfig(env)), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/calendar/rss/") && pathname.endsWith(".xml")) {
      const cfg = loadConfig(env);
      const token = pathname.slice("/calendar/rss/".length, -".xml".length);
      if (!(await verifyCapabilityToken(cfg, "ics-calendar-v1", token))) {
        return new Response("Forbidden", { status: 403 });
      }
      const headers = {
        "Content-Type": "application/atom+xml; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Access-Control-Allow-Origin": "*",
      };
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      const state = await loadState(cfg);
      return new Response(generateDtekAtomFeed(state, `${url.origin}${pathname}`, new Date()), {
        status: 200,
        headers,
      });
    }

    if (request.method === "GET" && pathname.startsWith("/calendar/powerautomate/") && pathname.endsWith(".zip")) {
      const cfg = loadConfig(env);
      const token = pathname.slice("/calendar/powerautomate/".length, -".zip".length);
      if (!(await verifyCapabilityToken(cfg, "ics-calendar-v1", token))) {
        return new Response("Forbidden", { status: 403 });
      }
      const calRssUrl = `${url.origin}/calendar/rss/${token}.xml`;
      const zipBytes = buildPowerAutomatePackageZip(calRssUrl);
      return new Response(zipBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="dtek-outlook-powerautomate.zip"',
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "GET" && pathname.startsWith("/calendar/subscribe/")) {
      const cfg = loadConfig(env);
      const token = pathname.slice("/calendar/subscribe/".length).replace(/\/+$/, "");
      if (!(await verifyCapabilityToken(cfg, "ics-calendar-v1", token))) {
        return new Response("Forbidden", { status: 403 });
      }
      const calHttpsUrl = `${url.origin}/calendar/${token}.ics`;
      const calWebcalUrl = calHttpsUrl.replace(/^https?:\/\//i, "webcal://");
      const paZipUrl = `${url.origin}/calendar/powerautomate/${token}.zip`;
      const calRssUrl = `${url.origin}/calendar/rss/${token}.xml`;
      return new Response(buildCalendarSubscribeHtml(calHttpsUrl, calWebcalUrl, paZipUrl, calRssUrl), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/calendar/") && pathname.endsWith(".ics")) {
      const cfg = loadConfig(env);
      const token = pathname.slice("/calendar/".length, -".ics".length);
      if (!(await verifyCapabilityToken(cfg, "ics-calendar-v1", token))) {
        return new Response("Forbidden", { status: 403 });
      }
      const headers = {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'attachment; filename="dtek-schedule.ics"',
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Access-Control-Allow-Origin": "*",
      };
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      const state = await loadState(cfg);
      return new Response(generateDtekIcs(state, new Date()), {
        status: 200,
        headers,
      });
    }

    if (request.method === "GET" && pathname === "/api/status") {
      const expectedToken = String(env?.STATUS_API_TOKEN || "").trim();
      const authHeader = request.headers.get("Authorization") || "";
      const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
      const providedToken = bearerMatch ? bearerMatch[1].trim() : "";

      if (!expectedToken || !providedToken || !timingSafeEqualStr(providedToken, expectedToken)) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }

      const cfg = loadConfig(env);
      const state = await loadStateCached(cfg);
      const payload = buildStatusPayload(state, new Date());
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    if (request.method === "GET" && pathname.startsWith("/api/widget/")) {
      const cfg = loadConfig(env);
      const token = pathname.slice("/api/widget/".length).replace(/\/+$/, "");
      if (!(await verifyCapabilityToken(cfg, "ios-widget-v1", token))) {
        return new Response(JSON.stringify({ ok: false, error: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      const state = await loadState(cfg);
      const [ecoData, oukData] = await Promise.all([
        cfg.ecoflowActive ? fetchEcoFlowStatus(cfg, fetch, state) : Promise.resolve(null),
        cfg.oukitelActive ? fetchOukitelStatus(cfg, state, fetch, false) : Promise.resolve(null),
      ]);
      return new Response(
        JSON.stringify(buildIosWidgetPayload(cfg, state, ecoData, oukData, new Date())),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (pathname.startsWith("/api/webapp/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204 });
      }
      return await handleWebAppApi(request, loadConfig(env));
    }

    if (request.method === "GET") {
      return new Response("OK", { status: 200 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const cfg = loadConfig(env);
    const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!cfg.webhookSecret || !timingSafeEqualStr(headerSecret, cfg.webhookSecret)) {
      return new Response("Forbidden", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const job = handleUpdate(cfg, update).catch((err) => {
      console.error("Worker update error:", err?.name || "Error");
    });

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(job);
    } else {
      await job;
    }

    return new Response("OK", { status: 200 });
  },

  async scheduled(event, env, ctx) {
    const cfg = loadConfig(env);
    const nowDate = new Date(event?.scheduledTime || Date.now());
    const job = runRichieCronTick(cfg, nowDate).catch((err) => {
      console.error("Worker scheduled error:", err?.name || "Error");
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(job);
    } else {
      await job;
    }
  },
};
