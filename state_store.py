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
        "active_outage_message_id": None,
        "last_dtek_tg_post_id": None,
        "ecoflow": {
            "grid_status": None,
            "offline_streak": 0,
            "offline_notified": False,
            "outage_started_ts": None,
            "warned_low_30": False,
            "warned_low_23": False,
            "last_soc": None,
            "voltage_anomaly": False,
            "auto_ctrl": {
                "ac_chg_watts": None,
                "max_chg_soc": None,
                "ac_enabled": None,
            },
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
        elif k in loaded and loaded[k] is not None:
            base[k] = loaded[k]
    return base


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

    def save(self, state: dict[str, Any]) -> None:
        for key in ("warned_slot_ids", "canceled_slot_ids"):
            items = state.get(key)
            if isinstance(items, list) and len(items) > 100:
                state[key] = items[-100:]

        serialized = json.dumps(state, ensure_ascii=False, indent=2)

        if not self.use_gist:
            if os.getenv("GITHUB_ACTIONS") == "true":
                raise RuntimeError("GIST_ID and GIST_TOKEN are required in GitHub Actions")
            with open(LOCAL_STATE_PATH, "w", encoding="utf-8") as f:
                f.write(serialized)
            return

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
