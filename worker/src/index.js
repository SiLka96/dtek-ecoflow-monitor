import { loadConfig } from "./core/config.js";
import { handleUpdate } from "./core/router.js";
import { handleWebAppApi } from "./core/webapp_api.js";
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
};
