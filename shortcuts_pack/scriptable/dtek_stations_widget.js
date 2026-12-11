// DTEK Odesa & Power Stations Widget for Scriptable (iOS)
// 1. Установи бесплатное приложение Scriptable из App Store
// 2. Создай новый скрипт и вставь этот код
// 3. Замени WORKER_URL и API_TOKEN на свои значения
// 4. Добавь виджет Scriptable (Small или Medium) на рабочий стол iPhone 13

const WORKER_URL = "https://dtek-ecoflow-worker.silka96-power.workers.dev/api/status";
const API_TOKEN = "_2w7NOIn6KWM4sUVB3fuPhuOZvkuUSkJ";

const CACHE_FILE = "dtek_stations_cache.json";
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.cacheDirectory(), CACHE_FILE);

async function fetchStatus() {
  try {
    const req = new Request(WORKER_URL);
    req.method = "GET";
    req.timeoutInterval = 8;
    req.headers = {
      "Authorization": `Bearer ${API_TOKEN}`,
      "Accept": "application/json"
    };
    const data = await req.loadJSON();
    if (data && typeof data === "object") {
      fm.writeString(cachePath, JSON.stringify(data));
      return { data, cached: false };
    }
  } catch (e) {
    // Fallback to local cache when offline / during blackout
  }

  if (fm.fileExists(cachePath)) {
    try {
      const cached = JSON.parse(fm.readString(cachePath));
      return { data: cached, cached: true };
    } catch (_) {}
  }

  return {
    data: {
      power_on: null,
      next_event: "Нет связи с Worker",
      updated_at: "--:--",
      ecoflow: { soc: null, watts_in: 0, watts_out: 0, online: false },
      oukitel: { soc: null, watts_in: 0, watts_out: 0, online: false }
    },
    cached: true
  };
}

function socColor(soc) {
  if (soc === null || soc === undefined) return new Color("#8E8E93");
  if (soc >= 60) return new Color("#34C759");
  if (soc >= 25) return new Color("#FF9F0A");
  return new Color("#FF453A");
}

function addStationRow(widget, name, station, isMedium) {
  const row = widget.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();

  const label = row.addText(name);
  label.font = Font.semiboldSystemFont(isMedium ? 13 : 12);
  label.textColor = new Color("#E5E5EA");

  row.addSpacer();

  const socVal = station && station.soc !== null && station.soc !== undefined ? `${station.soc}%` : "—";
  const socTxt = row.addText(socVal);
  socTxt.font = Font.boldMonospacedSystemFont(isMedium ? 14 : 13);
  socTxt.textColor = socColor(station ? station.soc : null);

  if (isMedium && station) {
    const wIn = Number(station.watts_in || 0);
    const wOut = Number(station.watts_out || 0);
    let flow = "";
    if (wIn > 5) flow = `  ⚡+${wIn}W`;
    else if (wOut > 5) flow = `  ↓${wOut}W`;
    else if (station.online === false) flow = "  (off)";

    if (flow) {
      const flowTxt = row.addText(flow);
      flowTxt.font = Font.monospacedSystemFont(11);
      flowTxt.textColor = wIn > 5 ? new Color("#30D158") : new Color("#AEAEB2");
    }
  }
}

async function createWidget() {
  const { data, cached } = await fetchStatus();
  const isMedium = config.widgetFamily === "medium";

  const w = new ListWidget();
  const grad = new LinearGradient();
  grad.locations = [0, 1];
  grad.colors = data.power_on === false
    ? [new Color("#2A1215"), new Color("#121216")]
    : [new Color("#0F2027"), new Color("#141923")];
  w.backgroundGradient = grad;
  w.setPadding(12, 14, 12, 14);

  // Header
  const header = w.addStack();
  header.layoutHorizontally();
  header.centerAlignContent();

  const statusEmoji = data.power_on === true ? "⚡ Свет есть" : (data.power_on === false ? "🌑 Нет света" : "⚠️ Статус");
  const title = header.addText(statusEmoji);
  title.font = Font.boldSystemFont(isMedium ? 15 : 13);
  title.textColor = data.power_on === false ? new Color("#FF6961") : new Color("#FFD60A");

  header.addSpacer();
  const timeTxt = header.addText((cached ? "↻ " : "") + (data.updated_at || "--:--"));
  timeTxt.font = Font.monospacedSystemFont(10);
  timeTxt.textColor = new Color("#8E8E93");

  w.addSpacer(6);

  // Next DTEK event
  const nextTxt = w.addText(data.next_event || "График ДТЭК обновляется...");
  nextTxt.font = Font.mediumSystemFont(isMedium ? 12 : 11);
  nextTxt.textColor = new Color("#D1D1D6");
  nextTxt.lineLimit = 2;

  w.addSpacer(8);

  // Stations
  addStationRow(w, "EcoFlow R2 Pro", data.ecoflow, isMedium);
  w.addSpacer(4);
  addStationRow(w, "OUKITEL P1500", data.oukitel, isMedium);

  // Refresh every 10 minutes
  w.refreshAfterDate = new Date(Date.now() + 10 * 60 * 1000);
  return w;
}

const widget = await createWidget();
if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentMedium();
}
Script.complete();
