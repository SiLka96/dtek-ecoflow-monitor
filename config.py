import os
from dataclasses import dataclass
from pathlib import Path
from dotenv import load_dotenv

load_dotenv(Path(__file__).with_name(".env"))


def _env_bool(name: str, default: bool = False) -> bool:
    val = os.getenv(name, "").strip().lower()
    if not val:
        return default
    return val in ("1", "true", "yes", "on")


def _env_int(name: str, default: int) -> int:
    val = os.getenv(name, "").strip()
    if not val:
        return default
    try:
        return int(val)
    except ValueError:
        return default


@dataclass(frozen=True)
class Config:
    telegram_bot_token: str
    telegram_chat_id: str
    dtek_city: str
    dtek_street: str
    dtek_house: str
    gist_id: str
    gist_token: str
    ecoflow_access_key: str
    ecoflow_secret_key: str
    ecoflow_sn: str
    ecoflow_auto_control: bool = False
    ecoflow_survival_ac_off: bool = False
    ecoflow_turbo_watts: int = 800
    ecoflow_quiet_watts: int = 250
    ecoflow_night_watts: int = 200
    ecoflow_battery_wh: int = 768

    @property
    def mode(self) -> str:
        if self.ecoflow_access_key and self.ecoflow_secret_key and self.ecoflow_sn:
            return "HYBRID"
        return "DTEK_ONLY"

    def sensitive_values(self) -> list[str]:
        vals = [
            self.telegram_bot_token,
            self.telegram_chat_id,
            self.dtek_city,
            self.dtek_street,
            self.dtek_house,
            self.gist_id,
            self.gist_token,
            self.ecoflow_access_key,
            self.ecoflow_secret_key,
            self.ecoflow_sn,
        ]
        return [v for v in vals if v and len(v.strip()) >= 2]


def load_config() -> Config:
    return Config(
        telegram_bot_token=os.getenv("TELEGRAM_BOT_TOKEN", "").strip(),
        telegram_chat_id=os.getenv("TELEGRAM_CHAT_ID", "").strip(),
        dtek_city=os.getenv("DTEK_CITY", "").strip() or "м. Одеса",
        dtek_street=os.getenv("DTEK_STREET", "").strip(),
        dtek_house=os.getenv("DTEK_HOUSE", "").strip(),
        gist_id=os.getenv("GIST_ID", "").strip(),
        gist_token=os.getenv("GIST_TOKEN", "").strip(),
        ecoflow_access_key=os.getenv("ECOFLOW_ACCESS_KEY", "").strip(),
        ecoflow_secret_key=os.getenv("ECOFLOW_SECRET_KEY", "").strip(),
        ecoflow_sn=os.getenv("ECOFLOW_SN", "").strip(),
        ecoflow_auto_control=_env_bool("ECOFLOW_AUTO_CONTROL", False),
        ecoflow_survival_ac_off=_env_bool("ECOFLOW_SURVIVAL_AC_OFF", False),
        ecoflow_turbo_watts=_env_int("ECOFLOW_TURBO_WATTS", 800),
        ecoflow_quiet_watts=_env_int("ECOFLOW_QUIET_WATTS", 250),
        ecoflow_night_watts=_env_int("ECOFLOW_NIGHT_WATTS", 200),
        ecoflow_battery_wh=_env_int("ECOFLOW_BATTERY_WH", 768),
    )


def redact_text(text: str, cfg: Config | None = None) -> str:
    if not text:
        return ""
    masked = str(text)
    if cfg is not None:
        for secret in cfg.sensitive_values():
            if secret in masked:
                masked = masked.replace(secret, "[REDACTED]")
    return masked
