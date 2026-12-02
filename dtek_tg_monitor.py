from typing import Any
import requests
from bs4 import BeautifulSoup

DTEK_TG_WEB_URL = "https://t.me/s/dtek_ua"

REGION_KEYWORDS = ("одес", "одещ")
TRIGGER_KEYWORDS = (
    "екстре",
    "аварійн",
    "гав",
    "скасова",
    "стабілізац",
    "графіки не діють",
)

UA_TO_RU_SNIPPETS = [
    ("Екстрені відключення", "Экстренные отключения"),
    ("екстрені відключення", "экстренные отключения"),
    ("Аварійні відключення", "Аварийные отключения"),
    ("аварійні відключення", "аварийные отключения"),
    ("Стабілізаційні відключення", "Стабилизационные отключения"),
    ("стабілізаційні відключення", "стабилизационные отключения"),
    ("графіки не діють", "графики не действуют"),
    ("Графіки не діють", "Графики не действуют"),
    ("скасовано", "отменены"),
    ("Скасовано", "Отменены"),
    ("Одещина", "Одесская область"),
    ("Одеса", "Одесса"),
    ("Одеська область", "Одесская область"),
    ("Одеській області", "Одесской области"),
    ("за командою Укренерго", "по команде Укрэнерго"),
    ("електропостачання", "электроснабжение"),
    ("відключення", "отключения"),
]


def _translate_snippet_ru(text: str) -> str:
    res = " ".join(text.split())
    for ua, ru in UA_TO_RU_SNIPPETS:
        res = res.replace(ua, ru)
    if len(res) > 320:
        res = res[:317].rstrip() + "..."
    return res


def parse_dtek_tg_posts(html: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "html.parser")
    posts: list[dict[str, Any]] = []
    for node in soup.select(".tgme_widget_message"):
        data_post = str(node.get("data-post") or "").strip()
        if "/" not in data_post:
            continue
        try:
            post_id = int(data_post.split("/")[-1])
        except ValueError:
            continue
        text_el = node.select_one(".tgme_widget_message_text")
        text = text_el.get_text(" ", strip=True) if text_el else ""
        if not text:
            continue
        posts.append({
            "post_id": post_id,
            "url": f"https://t.me/{data_post}",
            "text": text,
        })
    posts.sort(key=lambda x: x["post_id"])
    return posts


def is_odesa_alert_post(text: str) -> bool:
    low = text.lower()
    has_region = any(kw in low for kw in REGION_KEYWORDS)
    has_trigger = any(kw in low for kw in TRIGGER_KEYWORDS)
    return has_region and has_trigger


def check_dtek_telegram_channel(last_post_id: int | None) -> tuple[int | None, list[dict[str, Any]]]:
    """
    Fetch public t.me/s/dtek_ua page and return (new_last_post_id, matching_alerts).
    On first run (last_post_id is None), initializes cursor to latest post without flooding old posts.
    Never raises on transient network failures.
    """
    try:
        resp = requests.get(
            DTEK_TG_WEB_URL,
            timeout=12,
            headers={"User-Agent": "Mozilla/5.0 (compatible; PowerMonitor/1.0)"},
        )
        if not resp.ok:
            return last_post_id, []
        posts = parse_dtek_tg_posts(resp.text)
        if not posts:
            return last_post_id, []

        max_id = max(p["post_id"] for p in posts)
        if last_post_id is None:
            return max_id, []

        alerts: list[dict[str, Any]] = []
        for post in posts:
            if post["post_id"] > int(last_post_id) and is_odesa_alert_post(post["text"]):
                alerts.append({
                    "post_id": post["post_id"],
                    "url": post["url"],
                    "summary_ru": _translate_snippet_ru(post["text"]),
                })
        return max(int(last_post_id), max_id), alerts
    except Exception:
        return last_post_id, []
