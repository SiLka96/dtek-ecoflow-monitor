import copy
import json
import os
import time
from typing import Any
import requests

from config import Config, redact_text

STATE_FILENAME = "state.json"
LOCAL_STATE_PATH = os.path.join(os.path.dirname(__file__), STATE_FILENAME)


def default_state() -> dict[str, Any]:
    return {
        "last_mode": None,
        "last_dtek_check_ts": None,
        "dtek_cache": None,
        "last_dtek_signature": None,
        "last_tomorrow_hash": None,
        "dtek_group": None,
        "warned_slot_ids": [],
        "canceled_slot_ids": [],
        "pinned_message_id": None,
        "last_chat_title": None,
        "last_title_status": None,
        "last_title_soc": None,
        "effective_grid_status": None,
        "effective_outage_started_ts": None,
        "dtek_override_on_slot_id": None,
        "active_outage_message_id": None,
        "last_dtek_tg_post_id": None,
        "auto_control_paused": False,
        "economy_mode": False,
        "oukitel_wake_mode": "smart",
        "morning_briefing_enabled": True,
        "last_morning_briefing_date": None,
        "soft_start_enabled": True,
        "last_grid_restored_ts": None,
        "deep_discharge_below_50": False,
        "custom_appliances": [],
        "outage_history": [],
        "daily_history": [],
        "last_tg_emergency_ts": None,
        "manual_override": None,
        "last_manual_dtek_trigger": None,
        "richie": None,
        "stats": {
            "date": None,
            "outages_count": 0,
            "outage_minutes": 0,
            "yesterday_date": None,
            "yesterday_count": 0,
            "yesterday_minutes": 0,
        },
        "ecoflow": {
            "grid_status": None,
            "offline_streak": 0,
            "offline_notified": False,
            "outage_started_ts": None,
            "warned_low_30": False,
            "warned_low_23": False,
            "overheat_warned": False,
            "last_soc": None,
            "voltage_anomaly": False,
            "auto_ctrl": {
                "ac_chg_watts": None,
                "chg_pause_flag": 0,
                "max_chg_soc": None,
                "ac_enabled": None,
                "ac_timer_off_at": None,
                "night_ac_off": False,
                "night_ac_auto_off": False,
                "night_ac_applied_date": None,
                "survival_ac_auto_off": False,
                "router_reserve_25": True,
                "survival_notified": False,
            },
        },
        "oukitel": {
            "token": None,
            "token_expires_at": None,
            "grid_status": None,
            "offline_streak": 0,
            "offline_notified": False,
            "outage_started_ts": None,
            "warned_low_30": False,
            "warned_low_23": False,
            "overheat_warned": False,
            "last_soc": None,
            "ac_enabled": None,
            "dc_enabled": None,
            "ac_chg_limit": None,
            "ac_timer_off_at": None,
            "night_ac_off": False,
            "night_ac_auto_off": False,
            "night_ac_applied_date": None,
            "last_wake_ts": None,
        },
    }


def _merge_defaults(loaded: dict[str, Any]) -> dict[str, Any]:
    base = default_state()
    if not isinstance(loaded, dict):
        return base
    for k, v in base.items():
        if k == "ecoflow":
            eco = loaded.get("ecoflow")
            if isinstance(eco, dict):
                merged_eco = copy.deepcopy(v)
                for ek, ev in eco.items():
                    if ek == "auto_ctrl" and isinstance(ev, dict):
                        merged_ac = copy.deepcopy(merged_eco["auto_ctrl"])
                        merged_ac.update(ev)
                        merged_eco["auto_ctrl"] = merged_ac
                    elif ev is not None or ek not in merged_eco:
                        merged_eco[ek] = ev
                base["ecoflow"] = merged_eco
        elif k == "oukitel":
            ouk = loaded.get("oukitel")
            if isinstance(ouk, dict):
                merged_ouk = copy.deepcopy(v)
                for ok, ov in ouk.items():
                    if ov is not None or ok not in merged_ouk:
                        merged_ouk[ok] = ov
                base["oukitel"] = merged_ouk
        elif k == "stats":
            st_obj = loaded.get("stats")
            if isinstance(st_obj, dict):
                merged_st = copy.deepcopy(v)
                merged_st.update(st_obj)
                base["stats"] = merged_st
        elif k in loaded and loaded[k] is not None:
            base[k] = loaded[k]
    # Preserve any extra keys created by the Worker
    for k, v in loaded.items():
        if k not in base:
            base[k] = v
    return base


WORKER_OWNED_KEYS = (
    "auto_control_paused",
    "economy_mode",
    "oukitel_wake_mode",
    "morning_briefing_enabled",
    "soft_start_enabled",
    "custom_appliances",
    "manual_override",
    "last_manual_dtek_trigger",
    "richie",
)


def merge_worker_flags(local_state: dict[str, Any], remote_state: dict[str, Any] | None) -> dict[str, Any]:
    """
    Merge interactive flags written by the Cloudflare Worker during a long-running
    GitHub Actions job so Python never clobbers recent user actions.
    """
    merged = copy.deepcopy(local_state)
    if not isinstance(remote_state, dict):
        return merged
    for key in WORKER_OWNED_KEYS:
        if key in remote_state:
            merged[key] = copy.deepcopy(remote_state[key])
    remote_eco_ctrl = (remote_state.get("ecoflow") or {}).get("auto_ctrl")
    if isinstance(remote_eco_ctrl, dict):
        local_eco_ctrl = merged.setdefault("ecoflow", {}).setdefault("auto_ctrl", {})
        if "ac_timer_off_at" in remote_eco_ctrl:
            local_eco_ctrl["ac_timer_off_at"] = remote_eco_ctrl["ac_timer_off_at"]
        if "night_ac_off" in remote_eco_ctrl:
            local_eco_ctrl["night_ac_off"] = bool(remote_eco_ctrl["night_ac_off"])
            if not local_eco_ctrl["night_ac_off"]:
                local_eco_ctrl["night_ac_auto_off"] = False
                local_eco_ctrl["night_ac_applied_date"] = None
        if "router_reserve_25" in remote_eco_ctrl:
            local_eco_ctrl["router_reserve_25"] = bool(remote_eco_ctrl["router_reserve_25"])
    remote_ouk = remote_state.get("oukitel")
    if isinstance(remote_ouk, dict):
        local_ouk = merged.setdefault("oukitel", {})
        if "ac_timer_off_at" in remote_ouk:
            local_ouk["ac_timer_off_at"] = remote_ouk["ac_timer_off_at"]
        if "night_ac_off" in remote_ouk:
            local_ouk["night_ac_off"] = bool(remote_ouk["night_ac_off"])
            if not local_ouk["night_ac_off"]:
                local_ouk["night_ac_auto_off"] = False
                local_ouk["night_ac_applied_date"] = None
        remote_tok = remote_ouk.get("token")
        remote_exp = remote_ouk.get("token_expires_at")
        local_exp = local_ouk.get("token_expires_at")
        try:
            r_exp_f = float(remote_exp or 0)
            l_exp_f = float(local_exp or 0)
        except (TypeError, ValueError):
            r_exp_f = 0.0
            l_exp_f = 0.0
        if remote_tok is not None and (not local_ouk.get("token") or r_exp_f > l_exp_f):
            local_ouk["token"] = remote_tok
            if remote_exp is not None:
                local_ouk["token_expires_at"] = remote_exp
        remote_wake = remote_ouk.get("last_wake_ts")
        local_wake = local_ouk.get("last_wake_ts")
        try:
            r_wake_f = float(remote_wake) if remote_wake is not None else 0.0
            l_wake_f = float(local_wake) if local_wake is not None else 0.0
            if r_wake_f > l_wake_f:
                local_ouk["last_wake_ts"] = remote_wake
        except (TypeError, ValueError):
            pass
    return merged


class StateStore:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.use_gist = bool(cfg.gist_id and cfg.gist_token)

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.cfg.gist_token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    def load(self) -> dict[str, Any]:
        if not self.use_gist:
            if os.getenv("GITHUB_ACTIONS") == "true":
                raise RuntimeError("GIST_ID and GIST_TOKEN are required in GitHub Actions")
            if os.path.exists(LOCAL_STATE_PATH):
                with open(LOCAL_STATE_PATH, "r", encoding="utf-8") as f:
                    return _merge_defaults(json.load(f))
            return default_state()

        url = f"https://api.github.com/gists/{self.cfg.gist_id}"
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                resp = requests.get(url, headers=self._headers(), timeout=15)
                resp.raise_for_status()
                payload = resp.json()
                files = payload.get("files") or {}
                file_obj = files.get(STATE_FILENAME)
                if not file_obj or not file_obj.get("content"):
                    return default_state()
                raw_content = str(file_obj["content"]).lstrip("\ufeff").strip()
                if not raw_content:
                    return default_state()
                parsed = json.loads(raw_content)
                return _merge_defaults(parsed)
            except Exception as exc:
                last_err = exc
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f"Failed to load state from Gist: {redact_text(str(last_err), self.cfg)}")

    def _try_fetch_remote_raw(self) -> dict[str, Any] | None:
        url = f"https://api.github.com/gists/{self.cfg.gist_id}"
        try:
            resp = requests.get(url, headers=self._headers(), timeout=10)
            resp.raise_for_status()
            payload = resp.json()
            files = payload.get("files") or {}
            file_obj = files.get(STATE_FILENAME)
            if not file_obj or not file_obj.get("content"):
                return None
            raw_content = str(file_obj["content"]).lstrip("\ufeff").strip()
            if not raw_content:
                return None
            parsed = json.loads(raw_content)
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None

    def refresh_worker_flags(self, state: dict[str, Any]) -> dict[str, Any]:
        """Re-fetch worker-owned flags from Gist mid-run to avoid stale decisions."""
        if not self.use_gist:
            return state
        remote_latest = self._try_fetch_remote_raw()
        if remote_latest is None:
            return state
        return merge_worker_flags(state, remote_latest)

    def save(self, state: dict[str, Any]) -> None:
        for key in ("warned_slot_ids", "canceled_slot_ids"):
            items = state.get(key)
            if isinstance(items, list) and len(items) > 100:
                state[key] = items[-100:]

        if not self.use_gist:
            if os.getenv("GITHUB_ACTIONS") == "true":
                raise RuntimeError("GIST_ID and GIST_TOKEN are required in GitHub Actions")
            serialized = json.dumps(state, ensure_ascii=False, indent=2)
            with open(LOCAL_STATE_PATH, "w", encoding="utf-8") as f:
                f.write(serialized)
            return

        remote_latest = self._try_fetch_remote_raw()
        merged_state = merge_worker_flags(state, remote_latest)
        serialized = json.dumps(merged_state, ensure_ascii=False, indent=2)

        url = f"https://api.github.com/gists/{self.cfg.gist_id}"
        body = {"files": {STATE_FILENAME: {"content": serialized}}}
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                resp = requests.patch(url, headers=self._headers(), json=body, timeout=15)
                resp.raise_for_status()
                return
            except Exception as exc:
                last_err = exc
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f"Failed to save state to Gist: {redact_text(str(last_err), self.cfg)}")
