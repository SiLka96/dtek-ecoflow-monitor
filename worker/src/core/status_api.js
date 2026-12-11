function formatKyivHHMM(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${hour === "24" ? "00" : hour}:${minute}`;
}

function toMinutes(hhmm) {
  if (typeof hhmm !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  return h * 60 + min;
}

function resolveNextEvent(dtekCache, powerOn, nowHHMM) {
  const slots = Array.isArray(dtekCache?.schedule_today) ? dtekCache.schedule_today : [];
  const nowMin = toMinutes(nowHHMM);
  if (nowMin === null || slots.length === 0) return null;

  for (const slot of slots) {
    const startMin = toMinutes(slot?.start);
    const endMin = toMinutes(slot?.end);
    if (startMin === null || endMin === null) continue;

    if (powerOn && startMin > nowMin) {
      return { label: `Отключение в ${slot.start}`, short: `Откл: ${slot.start}` };
    }
    if (!powerOn && nowMin >= startMin && nowMin < endMin) {
      return { label: `Включение в ${slot.end}`, short: `Вкл: ${slot.end}` };
    }
  }
  return null;
}

function normalizeStation(station) {
  if (!station || typeof station !== "object") {
    return { soc: null, watts_in: 0, watts_out: 0, online: false };
  }
  const soc = Number.isFinite(Number(station.last_soc)) ? Number(station.last_soc) : null;
  const offlineStreak = Number(station.offline_streak ?? 0);
  const online = soc !== null && offlineStreak === 0 && station.online !== false;
  if (!online) {
    return { soc: null, watts_in: 0, watts_out: 0, online: false };
  }
  const wattsIn = Number.isFinite(Number(station.watts_in)) ? Number(station.watts_in) : 0;
  const wattsOut = Number.isFinite(Number(station.watts_out)) ? Number(station.watts_out) : 0;
  return {
    soc,
    watts_in: wattsIn,
    watts_out: wattsOut,
    online: true,
  };
}

export function buildStatusPayload(state = {}, nowDate = new Date()) {
  const updatedAt = formatKyivHHMM(nowDate);
  const gridRaw = state?.effective_grid_status ?? state?.dtek_cache?.status ?? null;
  const powerOn = gridRaw === "on";

  const ecoflow = normalizeStation(state?.ecoflow);
  const oukitel = normalizeStation(state?.oukitel);
  const next = resolveNextEvent(state?.dtek_cache, powerOn, updatedAt);

  const efPart = `EcoFlow: ${ecoflow.soc !== null ? `${ecoflow.soc}%` : "—"}`;
  const okPart = `OUKITEL: ${oukitel.soc !== null ? `${oukitel.soc}%` : "—"}`;
  const powerPart = powerOn ? "⚡ Свет есть" : "🔴 Света нет";
  const parts = [powerPart, efPart, okPart];
  if (next?.short) parts.push(next.short);

  return {
    text: parts.join(" | "),
    power_on: powerOn,
    next_event: next?.label ?? null,
    updated_at: updatedAt,
    ecoflow,
    oukitel,
  };
}
