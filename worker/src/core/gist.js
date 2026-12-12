import { redactText } from "./config.js";

const STATE_FILENAME = "state.json";

export function defaultState() {
  return {
    last_mode: null,
    last_dtek_check_ts: null,
    dtek_cache: null,
    last_dtek_signature: null,
    last_tomorrow_hash: null,
    dtek_group: null,
    warned_slot_ids: [],
    canceled_slot_ids: [],
    pinned_message_id: null,
    last_chat_title: null,
    last_title_status: null,
    last_title_soc: null,
    effective_grid_status: null,
    effective_outage_started_ts: null,
    dtek_override_on_slot_id: null,
    active_outage_message_id: null,
    last_dtek_tg_post_id: null,
    auto_control_paused: false,
    economy_mode: false,
    oukitel_wake_mode: "smart",
    morning_briefing_enabled: true,
    last_morning_briefing_date: null,
    soft_start_enabled: true,
    last_grid_restored_ts: null,
    deep_discharge_below_50: false,
    custom_appliances: [],
    outage_history: [],
    daily_history: [],
    last_tg_emergency_ts: null,
    manual_override: null,
    last_manual_dtek_trigger: null,
    richie: null,
    stats: {
      date: null,
      outages_count: 0,
      outage_minutes: 0,
      yesterday_date: null,
      yesterday_count: 0,
      yesterday_minutes: 0,
    },
    ecoflow: {
      grid_status: null,
      offline_streak: 0,
      offline_notified: false,
      outage_started_ts: null,
      warned_low_30: false,
      warned_low_23: false,
      overheat_warned: false,
      last_soc: null,
      voltage_anomaly: false,
      auto_ctrl: {
        ac_chg_watts: null,
        chg_pause_flag: 0,
        max_chg_soc: null,
        ac_enabled: null,
        ac_timer_off_at: null,
        night_ac_off: false,
        night_ac_auto_off: false,
        night_ac_applied_date: null,
        survival_ac_auto_off: false,
        router_reserve_25: true,
        survival_notified: false,
      },
    },
    oukitel: {
      token: null,
      token_expires_at: null,
      grid_status: null,
      offline_streak: 0,
      offline_notified: false,
      outage_started_ts: null,
      warned_low_30: false,
      warned_low_23: false,
      overheat_warned: false,
      last_soc: null,
      ac_enabled: null,
      dc_enabled: null,
      ac_chg_limit: null,
      ac_timer_off_at: null,
      night_ac_off: false,
      night_ac_auto_off: false,
      night_ac_applied_date: null,
      last_wake_ts: null,
    },
  };
}

export function mergeDefaults(loaded) {
  const base = defaultState();
  if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
    return base;
  }

  for (const [k, v] of Object.entries(base)) {
    if (k === "ecoflow") {
      if (loaded.ecoflow && typeof loaded.ecoflow === "object" && !Array.isArray(loaded.ecoflow)) {
        const mergedEco = structuredClone(v);
        for (const [ek, ev] of Object.entries(loaded.ecoflow)) {
          if (ek === "auto_ctrl" && ev && typeof ev === "object" && !Array.isArray(ev)) {
            mergedEco.auto_ctrl = { ...mergedEco.auto_ctrl, ...ev };
          } else if (ev !== null || !(ek in mergedEco)) {
            mergedEco[ek] = ev;
          }
        }
        base.ecoflow = mergedEco;
      }
    } else if (k === "oukitel") {
      if (loaded.oukitel && typeof loaded.oukitel === "object" && !Array.isArray(loaded.oukitel)) {
        const mergedOuk = structuredClone(v);
        for (const [ok, ov] of Object.entries(loaded.oukitel)) {
          if (ov !== null || !(ok in mergedOuk)) {
            mergedOuk[ok] = ov;
          }
        }
        base.oukitel = mergedOuk;
      }
    } else if (k === "stats") {
      if (loaded.stats && typeof loaded.stats === "object" && !Array.isArray(loaded.stats)) {
        base.stats = { ...v, ...loaded.stats };
      }
    } else if (k in loaded && loaded[k] !== null && loaded[k] !== undefined) {
      base[k] = loaded[k];
    }
  }

  for (const [k, v] of Object.entries(loaded)) {
    if (!(k in base)) {
      base[k] = v;
    }
  }
  return base;
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dtek-ecoflow-worker/1.0",
  };
}

export async function loadState(cfg, fetchFn = fetch) {
  if (!cfg.gistId || !cfg.gistToken) {
    throw new Error("Gist credentials are missing");
  }
  const url = `https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`;
  const resp = await fetchFn(url, {
    method: "GET",
    headers: githubHeaders(cfg.gistToken),
  });
  if (!resp.ok) {
    throw new Error(`Failed to load Gist (${resp.status})`);
  }
  const payload = await resp.json();
  const fileObj = payload?.files?.[STATE_FILENAME];
  if (!fileObj || !fileObj.content) {
    return defaultState();
  }
  const raw = String(fileObj.content).replace(/^\uFEFF/, "").trim();
  if (!raw) {
    return defaultState();
  }
  return mergeDefaults(JSON.parse(raw));
}

export async function saveState(cfg, state, fetchFn = fetch) {
  if (!cfg.gistId || !cfg.gistToken) {
    throw new Error("Gist credentials are missing");
  }
  for (const key of ["warned_slot_ids", "canceled_slot_ids"]) {
    if (Array.isArray(state[key]) && state[key].length > 100) {
      state[key] = state[key].slice(-100);
    }
  }
  const serialized = JSON.stringify(state, null, 2);
  const url = `https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`;
  const resp = await fetchFn(url, {
    method: "PATCH",
    headers: {
      ...githubHeaders(cfg.gistToken),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      files: {
        [STATE_FILENAME]: {
          content: serialized,
        },
      },
    }),
  });
  if (!resp.ok) {
    throw new Error(`Failed to save Gist (${resp.status})`);
  }
  return state;
}

/**
 * Atomic read-modify-write merge against state.json in Gist.
 * mutatorFn(latestState) receives a mutable clone of the freshest remote state
 * and may return an optional result or modified state; only modified keys overwrite.
 */
export async function updateState(cfg, mutatorFn, fetchFn = fetch) {
  const latest = await loadState(cfg, fetchFn);
  const working = structuredClone(latest);
  const mutResult = await mutatorFn(working);
  await saveState(cfg, working, fetchFn);
  return { state: working, result: mutResult };
}

export async function triggerForceDtekDispatch(cfg, fetchFn = fetch) {
  if (!cfg.ghDispatchToken || !cfg.ghRepo) {
    return { ok: false, status: 0, error: "GH_DISPATCH_TOKEN or GH_REPO missing" };
  }
  const url = `https://api.github.com/repos/${cfg.ghRepo}/dispatches`;
  try {
    const resp = await fetchFn(url, {
      method: "POST",
      headers: {
        ...githubHeaders(cfg.ghDispatchToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ event_type: "force-dtek" }),
    });
    if (resp.status === 204 || resp.ok) {
      return { ok: true, status: resp.status };
    }
    const text = redactText(await resp.text().catch(() => ""), cfg);
    return { ok: false, status: resp.status, error: text || `HTTP ${resp.status}` };
  } catch (err) {
    return { ok: false, status: 0, error: redactText(err?.message || "Network error", cfg) };
  }
}
