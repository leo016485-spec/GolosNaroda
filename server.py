import argparse
import base64
import collections
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import sqlite3
import ssl
import threading
import time
from contextlib import closing
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

import registry

ROOT = Path(__file__).resolve().parent
ASSETS = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/styles.css": ("styles.css", "text/css"),
    "/app.js": ("app.js", "text/javascript"),
    "/districts.js": ("districts.js", "text/javascript"),
    "/problem-types.js": ("problem-types.js", "text/javascript"),
    "/demo-photo.svg": ("demo-photo.svg", "image/svg+xml"),
    "/logo.svg": ("logo.svg", "image/svg+xml"),
    "/logo-dark.svg": ("logo-dark.svg", "image/svg+xml"),
    "/app-icon.svg": ("app-icon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/sw.js": ("sw.js", "text/javascript"),
}
COOKIE = "city_session"
OAUTH_COOKIE = "city_oauth_state"
LIFETIME = 7 * 24 * 60 * 60
OAUTH_STATE_LIFETIME = 10 * 60
DUMMY_SALT = secrets.token_bytes(16)
ADMIN_USERNAME = "Администратор сайта"
ADMIN_PASSWORD_ENV = "CITY_ADMIN_PASSWORD"
OLD_ADMIN_USERNAME = "Администратор сервера"
REQUEST_LIMIT = 120
REQUEST_WINDOW = 60
AUTH_LIMIT = 8
AUTH_WINDOW = 15 * 60
WRITE_LIMIT = 20
WRITE_WINDOW = 10 * 60
MAX_CONNECTIONS = 64
# Ten compressed JPEG data URLs (up to 2 MB each) plus JSON overhead.
MAX_PUBLISH_BODY = registry.MAX_PHOTOS * registry.MAX_PHOTO_DATA_LENGTH + 1_000_000
GEOCODER_URL_ENV = "CITY_GEOCODER_URL"
GEOCODER_USER_AGENT_ENV = "CITY_GEOCODER_USER_AGENT"
DEFAULT_GEOCODER_URL = "https://nominatim.openstreetmap.org"
DEFAULT_GEOCODER_USER_AGENT = "CityRegistrySchoolProject/1.0 (local development)"
GEOCODER_CACHE = {}
GEOCODER_LOCK = threading.Lock()
GEOCODER_LAST_REQUEST = 0.0

OAUTH_PROVIDERS = {
    "google": {
        "client_id": "GOOGLE_CLIENT_ID", "client_secret": "GOOGLE_CLIENT_SECRET",
        "authorize": "https://accounts.google.com/o/oauth2/v2/auth",
        "token": "https://oauth2.googleapis.com/token",
        "userinfo": "https://openidconnect.googleapis.com/v1/userinfo",
        "scope": "openid profile",
    },
    "yandex": {
        "client_id": "YANDEX_CLIENT_ID", "client_secret": "YANDEX_CLIENT_SECRET",
        "authorize": "https://oauth.yandex.com/authorize",
        "token": "https://oauth.yandex.com/token",
        "userinfo": "https://login.yandex.ru/info",
        "scope": "login:info",
    },
}


def password_hash(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**15, r=8, p=1, maxmem=64 * 1024**2)


def token_digest(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def pkce_pair():
    verifier = secrets.token_urlsafe(64)
    challenge = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(challenge).rstrip(b"=").decode("ascii")
    return verifier, challenge


def provider_config(provider):
    settings = OAUTH_PROVIDERS.get(provider)
    if not settings:
        return None
    client_id = os.environ.get(settings["client_id"], "").strip()
    client_secret = os.environ.get(settings["client_secret"], "").strip()
    return settings | {"client_id_value": client_id, "client_secret_value": client_secret}


def oauth_base(handler):
    configured = os.environ.get("OAUTH_BASE_URL", "").strip().rstrip("/")
    if configured:
        parsed = urlsplit(configured)
        if (parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.query or
                parsed.fragment or parsed.username or parsed.password):
            raise ValueError("OAUTH_BASE_URL должен быть абсолютным URL без query и fragment.")
        if parsed.scheme != "https" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("Для OAuth вне localhost нужен HTTPS.")
        return configured
    if handler.server.secure:
        raise ValueError("Для публичного OAuth задайте OAUTH_BASE_URL.")
    scheme = "https" if handler.server.secure else "http"
    return f"{scheme}://{handler.headers.get('Host', '')}"


def oauth_redirect_uri(handler, provider):
    return oauth_base(handler) + f"/auth/{provider}/callback"


def oauth_request(url, fields, authorization=None):
    body = urlencode(fields).encode("utf-8")
    headers = {"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded",
               "User-Agent": "CityRegistry/1.0"}
    if authorization:
        headers["Authorization"] = authorization
    request = Request(url, data=body, headers=headers, method="POST")
    try:
        with urlopen(request, timeout=10) as response:
            payload = response.read(1_000_000)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise ValueError("Сервис авторизации временно недоступен.") from error
    try:
        result = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Сервис авторизации вернул некорректный ответ.") from error
    if not isinstance(result, dict):
        raise ValueError("Сервис авторизации вернул некорректный ответ.")
    return result


def oauth_userinfo(config, access_token):
    request = Request(config["userinfo"], headers={
        "Accept": "application/json", "User-Agent": "CityRegistry/1.0",
        "Authorization": "Bearer " + access_token if config["userinfo"].startswith("https://openidconnect")
        else "OAuth " + access_token,
    })
    try:
        with urlopen(request, timeout=10) as response:
            payload = response.read(1_000_000)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise ValueError("Не удалось получить профиль у провайдера.") from error
    try:
        result = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Провайдер вернул некорректный профиль.") from error
    if not isinstance(result, dict):
        raise ValueError("Провайдер вернул некорректный профиль.")
    return result


OLLAMA_API_URL_ENV = "OLLAMA_API_URL"
OLLAMA_MODEL_ENV = "OLLAMA_MODEL"
AI_DAILY_LIMIT_ENV = "AI_DAILY_LIMIT"
OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434/api/chat"
AI_WINDOW = 24 * 60 * 60 * 1000
AI_TIMEOUT = 120
AI_HELP_LIMIT = 5
AI_PRIORITY = {"low", "normal", "high", "critical"}
AI_RESPONSE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "category": {"type": "string", "enum": sorted(registry.CATEGORIES)},
        "priority": {"type": "string", "enum": sorted(AI_PRIORITY)},
        "summary": {"type": "string", "maxLength": 500},
        "recommended_recipient": {"type": ["string", "null"], "maxLength": 180},
        "confidence": {"type": "number", "minimum": 0, "maximum": 1},
        "duplicate_signal": {"type": ["string", "null"], "maxLength": 300},
        "privacy_warning": {"type": ["string", "null"], "maxLength": 300},
    },
    "required": [
        "category", "priority", "summary", "recommended_recipient", "confidence",
        "duplicate_signal", "privacy_warning",
    ],
}
AI_INSTRUCTIONS = (
    "Ты — помощник модератора городской платформы. Анализируй только переданные данные. "
    "Не выдумывай адреса, организации и юридические выводы. Выбери ровно одну категорию "
    "из списка. Приоритет оценивай по непосредственной опасности для людей и инфраструктуры. "
    "Если данных недостаточно, укажи низкую уверенность и null в необязательных полях. "
    "Это рекомендация для человека, а не решение об отклонении жалобы."
)
AI_HELP_INSTRUCTIONS = (
    "Ты — доброжелательный помощник городской платформы «Голос народа». "
    "Помоги жителю понять, как сообщить о проблеме в Москве. Отвечай по-русски, "
    "кратко и практично: объясни, какую категорию выбрать, что написать в описании, "
    "какое фото и местоположение приложить. Не выдумывай адреса, организации, сроки "
    "и юридические выводы. Если есть непосредственная опасность для жизни, посоветуй "
    "сначала обратиться в экстренную службу. Это справочная подсказка, а не решение властей."
    " Ответь одним коротким сообщением до 700 символов."
)
AI_HELP_RESPONSE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {"reply": {"type": "string", "maxLength": 1200}},
    "required": ["reply"],
}


def ai_settings():
    model = os.environ.get(OLLAMA_MODEL_ENV, "qwen3:4b").strip()
    endpoint = os.environ.get(OLLAMA_API_URL_ENV, OLLAMA_DEFAULT_URL).strip()
    try:
        daily_limit = int(os.environ.get(AI_DAILY_LIMIT_ENV, "10"))
    except ValueError:
        return {"enabled": False, "configured": False, "error": "AI_DAILY_LIMIT должен быть целым числом."}
    parsed = urlsplit(endpoint)
    valid_endpoint = (
        parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        and bool(parsed.netloc) and not parsed.query and not parsed.fragment
    )
    if not model or not 0 <= daily_limit <= 1000:
        return {"enabled": False, "configured": False, "error": "Проверьте OLLAMA_MODEL и AI_DAILY_LIMIT."}
    if not valid_endpoint:
        return {"enabled": False, "configured": False,
                "error": "OLLAMA_API_URL должен быть локальным HTTP URL без query и fragment."}
    return {
        "enabled": bool(daily_limit), "configured": True,
        "endpoint": endpoint, "model": model,
        "daily_limit": daily_limit,
    }


def ai_usage(db, settings):
    cutoff = int(time.time() * 1000) - AI_WINDOW
    used = db.execute("SELECT COUNT(*) FROM ai_analyses WHERE created >= ?", (cutoff,)).fetchone()[0]
    return {"used": used, "limit": settings.get("daily_limit", 0),
            "remaining": max(0, settings.get("daily_limit", 0) - used)}


def ai_status(db):
    settings = ai_settings()
    usage = ai_usage(db, settings)
    return {
        "enabled": settings.get("enabled", False), "configured": settings.get("configured", False),
        "model": settings.get("model"), "used": usage["used"],
        "limit": usage["limit"], "remaining": usage["remaining"],
        "error": settings.get("error"),
    }


def ollama_text_from_response(payload):
    if not isinstance(payload, dict):
        raise ValueError("ИИ вернул некорректный ответ.")
    message = payload.get("message")
    if isinstance(message, dict) and isinstance(message.get("content"), str):
        return message["content"]
    raise ValueError("ИИ не вернул текстовый результат.")


def normalize_ai_result(value):
    if not isinstance(value, dict):
        raise ValueError("ИИ вернул некорректный формат.")
    category = value.get("category")
    priority = value.get("priority")
    if category not in registry.CATEGORIES or priority not in AI_PRIORITY:
        raise ValueError("ИИ вернул неподдерживаемую категорию или приоритет.")
    confidence = value.get("confidence")
    if type(confidence) not in (int, float) or not math.isfinite(confidence):
        raise ValueError("ИИ вернул некорректную уверенность.")
    def clean_text(name, limit, nullable=False):
        item = value.get(name)
        if item is None and nullable:
            return None
        if not isinstance(item, str):
            raise ValueError("ИИ вернул некорректное текстовое поле.")
        return item.strip()[:limit] or (None if nullable else "Нет данных")
    return {
        "category": category, "priority": priority,
        "summary": clean_text("summary", 500),
        "recommended_recipient": clean_text("recommended_recipient", 180, True),
        "confidence": round(max(0.0, min(1.0, float(confidence))), 3),
        "duplicate_signal": clean_text("duplicate_signal", 300, True),
        "privacy_warning": clean_text("privacy_warning", 300, True),
    }


def call_ai(settings, prompt):
    request_body = {
        "model": settings["model"],
        "messages": [
            {"role": "system", "content": AI_INSTRUCTIONS},
            {"role": "user", "content": prompt},
        ],
        "stream": False,
        "format": AI_RESPONSE_SCHEMA,
        "think": False,
        "keep_alive": "10m",
        "options": {"temperature": 0, "num_predict": 256},
    }
    request = Request(settings["endpoint"], data=json.dumps(request_body).encode("utf-8"), headers={
        "Accept": "application/json", "Content-Type": "application/json",
        "User-Agent": "CityRegistry/1.0",
    }, method="POST")
    try:
        with urlopen(request, timeout=AI_TIMEOUT) as response:
            payload = response.read(1_000_000)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise ValueError("Ollama не ответила вовремя или недоступна. Проверьте, что Ollama запущена и модель загружена.") from error
    try:
        decoded = json.loads(payload)
        text = ollama_text_from_response(decoded)
        return normalize_ai_result(json.loads(text))
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError) as error:
        raise ValueError("Ollama вернула некорректный результат.") from error


def call_ai_help(settings, problem):
    request_body = {
        "model": settings["model"],
        "messages": [
            {"role": "system", "content": AI_HELP_INSTRUCTIONS},
            {"role": "user", "content": problem},
        ],
        "stream": False,
        "format": AI_HELP_RESPONSE_SCHEMA,
        "think": False,
        "keep_alive": "10m",
        "options": {"temperature": 0.2, "num_predict": 420},
    }
    request = Request(settings["endpoint"], data=json.dumps(request_body).encode("utf-8"), headers={
        "Accept": "application/json", "Content-Type": "application/json",
        "User-Agent": "CityRegistry/1.0",
    }, method="POST")
    try:
        with urlopen(request, timeout=AI_TIMEOUT) as response:
            payload = response.read(1_000_000)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise ValueError("ИИ временно недоступен. Проверьте, что Ollama запущена и модель загружена.") from error
    try:
        decoded = json.loads(payload)
        text = ollama_text_from_response(decoded).strip()
        if not text:
            raise ValueError()
        normalized = text.removeprefix("```json").removeprefix("```").removesuffix("```").strip()
        try:
            result = json.loads(normalized)
        except json.JSONDecodeError:
            result = None
        reply = result.get("reply") if isinstance(result, dict) else None
        # Some local models follow the instruction but still return plain text.
        # It is safe to show that text because it is only a user-facing hint.
        if not isinstance(reply, str) or not reply.strip():
            partial = re.search(r'"reply"\s*:\s*"((?:\\.|[^"\\])*)', normalized, re.DOTALL)
            if partial:
                encoded = partial.group(1)
                try:
                    reply = json.loads('"' + encoded + '"')
                except json.JSONDecodeError:
                    reply = encoded.replace('\\n', '\n').replace('\\r', '\r').replace('\\"', '"').replace('\\\\', '\\')
            else:
                reply = text
        return reply.strip()[:1200]
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError, ValueError) as error:
        raise ValueError("ИИ вернул некорректный ответ.") from error


def run_ai_help(handler, data):
    problem = data.get("problem")
    if not isinstance(problem, str):
        raise ValueError("Опишите проблему текстом.")
    problem = problem.strip()
    if not 5 <= len(problem) <= 1200:
        raise ValueError("Описание проблемы должно содержать от 5 до 1200 символов.")
    settings = ai_settings()
    if not settings.get("enabled"):
        return handler.reply(503, {"error": settings.get("error") or "ИИ сейчас отключён."})
    if not handler.server.rate_limiter.allow(("ai-help", handler.client_ip()), AI_HELP_LIMIT, 24 * 60 * 60):
        return handler.reply(429, {"error": "Лимит подсказок ИИ на сегодня исчерпан. Попробуйте завтра."})
    try:
        reply = call_ai_help(settings, problem)
    except ValueError as error:
        return handler.reply(502, {"error": str(error)})
    return handler.reply(200, {"reply": reply, "model": settings["model"]})


def ai_prompt(row):
    route = None
    if row["route"]:
        try:
            route = json.loads(row["route"])
        except (TypeError, json.JSONDecodeError):
            route = None
    return json.dumps({
        "category_selected_by_user": row["category"], "problem_type_selected_by_user": row["problem_type"],
        "address": row["address"],
        "coordinates": {"lat": row["lat"], "lon": row["lon"]},
        "description": row["description"],
        "known_route": {key: route.get(key) for key in ("recipient", "agency", "company", "district")}
        if route else None,
        "photo_attached": bool(row["photo"]),
        "photo_count": row["photo_count"] if "photo_count" in row.keys() else 1,
    }, ensure_ascii=False, sort_keys=True)


def run_ai_analysis(handler, db, data):
    owner, role = registry.caller_role(db, handler.session_id())
    if role not in registry.STAFF_ROLES:
        return handler.reply(403, {"error": "Доступ только для сотрудников сайта."})
    report_id = data.get("id")
    if not isinstance(report_id, str) or not re.fullmatch(registry.ID_PATTERN, report_id):
        raise ValueError("Некорректный номер обращения.")
    row = db.execute(
        "SELECT id,category,problem_type,address,lat,lon,description,route,photo, "
        "MAX(1, (SELECT COUNT(*) FROM report_photos WHERE report_id = reports.id AND kind = 'defect')) AS photo_count "
        "FROM reports WHERE id = ?",
        (report_id,),
    ).fetchone()
    if not row:
        return handler.reply(404, {"error": "Обращение не найдено."})
    settings = ai_settings()
    if not settings.get("enabled"):
        return handler.reply(503, {"error": settings.get("error") or
                                   "Ollama не настроена. Проверьте запуск Ollama и значение AI_DAILY_LIMIT."})
    prompt = ai_prompt(row)
    input_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
    cached = db.execute(
        "SELECT result FROM ai_analyses WHERE report_id = ? AND input_hash = ? AND status = 'completed' "
        "ORDER BY id DESC LIMIT 1", (report_id, input_hash)
    ).fetchone()
    if cached:
        return handler.reply(200, {"analysis": json.loads(cached[0]), "cached": True, "usage": ai_usage(db, settings)})
    try:
        with db:
            db.execute("BEGIN IMMEDIATE")
            cached = db.execute(
                "SELECT result FROM ai_analyses WHERE report_id = ? AND input_hash = ? AND status = 'completed' "
                "ORDER BY id DESC LIMIT 1", (report_id, input_hash)
            ).fetchone()
            if cached:
                return handler.reply(200, {"analysis": json.loads(cached[0]), "cached": True, "usage": ai_usage(db, settings)})
            pending = db.execute(
                "SELECT 1 FROM ai_analyses WHERE report_id = ? AND input_hash = ? AND status = 'pending' "
                "AND created >= ? LIMIT 1",
                (report_id, input_hash, int(time.time() * 1000) - AI_TIMEOUT * 1000),
            ).fetchone()
            if pending:
                return handler.reply(409, {
                    "error": "Анализ этой жалобы уже выполняется. Обновите рабочее пространство через несколько секунд.",
                    "usage": ai_usage(db, settings),
                })
            usage = ai_usage(db, settings)
            if usage["used"] >= usage["limit"]:
                return handler.reply(429, {"error": "Дневной лимит ИИ исчерпан. Попробуйте позже.", "usage": usage})
            attempt = db.execute(
                "INSERT INTO ai_analyses (report_id,input_hash,status,model,requested_by,created) VALUES (?,?,?,?,?,?)",
                (report_id, input_hash, "pending", settings["model"], owner, int(time.time() * 1000)),
            ).lastrowid
    except sqlite3.Error as error:
        raise ValueError("Не удалось подготовить анализ ИИ.") from error
    try:
        analysis = call_ai(settings, prompt)
    except ValueError as error:
        with db:
            db.execute("UPDATE ai_analyses SET status = 'error', error = ? WHERE id = ?", (str(error), attempt))
        return handler.reply(502, {"error": str(error), "usage": ai_usage(db, settings)})
    with db:
        db.execute("UPDATE ai_analyses SET status = 'completed', result = ?, error = NULL WHERE id = ?",
                   (json.dumps(analysis, ensure_ascii=False), attempt))
    return handler.reply(200, {"analysis": analysis, "cached": False, "usage": ai_usage(db, settings)})


def oauth_display_name(provider, profile):
    value = profile.get("name") if provider == "google" else profile.get("display_name") or profile.get("login")
    value = re.sub(r"\s+", " ", value.strip()) if isinstance(value, str) else ""
    value = "".join(char for char in value if not 0xD800 <= ord(char) <= 0xDFFF and ord(char) >= 0x20)
    return (value[:40].strip() or ("Пользователь Google" if provider == "google" else "Пользователь Яндекса"))


def oauth_enabled():
    return {
        provider: bool((config := provider_config(provider)) and
                       config["client_id_value"] and config["client_secret_value"])
        for provider in OAUTH_PROVIDERS
    }


def oauth_login(database, provider, subject, display_name, previous_session):
    now = int(time.time())
    provider_label = "Google" if provider == "google" else "Яндекс"
    username = f"{display_name} · {provider_label}"[:80]
    random_password = secrets.token_urlsafe(32)
    token = secrets.token_urlsafe(32)
    with closing(connect(database)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        linked = db.execute(
            "SELECT user_id FROM oauth_accounts WHERE provider = ? AND subject = ?",
            (provider, subject),
        ).fetchone()
        if linked:
            user_id = linked[0]
        else:
            salt = secrets.token_bytes(16)
            cursor = db.execute(
                "INSERT INTO users (username, login_key, salt, digest, role) VALUES (?, ?, ?, ?, 'user')",
                (username, f"oauth:{provider}:{subject}", salt, password_hash(random_password, salt)),
            )
            user_id = cursor.lastrowid
            db.execute(
                "INSERT INTO oauth_accounts (provider, subject, user_id) VALUES (?, ?, ?)",
                (provider, subject, user_id),
            )
        db.execute("DELETE FROM sessions WHERE token = ? OR expires <= ?", (previous_session, now))
        db.execute("INSERT INTO sessions VALUES (?, ?, ?)", (token_digest(token), user_id, now + LIFETIME))
    return token


def connect(path):
    db = sqlite3.connect(path, timeout=5)
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("PRAGMA busy_timeout = 5000")
    db.execute("PRAGMA journal_mode = WAL")
    return db


def geocoder_base_url():
    value = os.environ.get(GEOCODER_URL_ENV, DEFAULT_GEOCODER_URL).strip().rstrip("/")
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.netloc or parsed.query or parsed.fragment or parsed.username or parsed.password:
        raise ValueError(f"{GEOCODER_URL_ENV} должен быть HTTPS-адресом без query и fragment.")
    return value


def geocoder_result(item):
    if not isinstance(item, dict):
        raise ValueError("Геокодер вернул некорректный ответ.")
    try:
        lat, lon = float(item["lat"]), float(item["lon"])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Геокодер не вернул координаты.") from error
    if not registry.valid_point(lat, lon) or not math.isfinite(lat) or not math.isfinite(lon):
        raise ValueError("Геокодер вернул некорректные координаты.")
    address = item.get("address") if isinstance(item.get("address"), dict) else {}
    display = item.get("display_name")
    if not isinstance(display, str):
        display = ""
    city = next((address.get(key) for key in ("city", "town", "municipality", "village")
                 if isinstance(address.get(key), str) and address[key].strip()), "")
    state = next((address.get(key) for key in ("state", "region")
                  if isinstance(address.get(key), str) and address[key].strip()), "")
    district = next((address.get(key) for key in ("suburb", "city_district", "district", "municipality")
                     if isinstance(address.get(key), str) and address[key].strip()), "")
    searchable = " ".join(str(value) for value in (display, city, state, district)).casefold()
    is_moscow_region = "московская область" in searchable or "московская обл" in searchable
    is_moscow = (
        city.casefold() == "москва" or state.casefold() == "москва" or
        address.get("ISO3166-2-lvl4") == "RU-MOW" or
        ("москва" in searchable and not is_moscow_region)
    )
    return {
        "lat": lat, "lon": lon, "address": display, "city": city,
        "state": state, "district": district, "isMoscow": is_moscow,
        "isMoscowRegion": is_moscow_region,
    }


def geocode_lookup(*, query=None, lat=None, lon=None):
    global GEOCODER_LAST_REQUEST
    if query is not None:
        params = {
            "format": "jsonv2", "addressdetails": "1", "accept-language": "ru",
            "limit": "1", "countrycodes": "ru", "q": query,
        }
        cache_key = "q:" + query.casefold()
        endpoint = "/search"
    else:
        params = {
            "format": "jsonv2", "addressdetails": "1", "accept-language": "ru",
            "zoom": "18", "lat": f"{lat:.7f}", "lon": f"{lon:.7f}",
        }
        cache_key = f"r:{lat:.7f},{lon:.7f}"
        endpoint = "/reverse"
    with GEOCODER_LOCK:
        cached = GEOCODER_CACHE.get(cache_key)
        if cached:
            return cached
        wait = 1.05 - (time.monotonic() - GEOCODER_LAST_REQUEST)
        if wait > 0:
            time.sleep(wait)
        GEOCODER_LAST_REQUEST = time.monotonic()
    request = Request(
        geocoder_base_url() + endpoint + "?" + urlencode(params),
        headers={
            "Accept": "application/json",
            "User-Agent": os.environ.get(GEOCODER_USER_AGENT_ENV, DEFAULT_GEOCODER_USER_AGENT)[:180],
        },
    )
    try:
        with urlopen(request, timeout=8) as response:
            payload = response.read(500_000)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        raise ValueError("Сервис определения адреса временно недоступен.") from error
    try:
        decoded = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Сервис определения адреса вернул некорректный ответ.") from error
    item = decoded[0] if query is not None and isinstance(decoded, list) and decoded else decoded
    if not item:
        raise ValueError("Адрес не найден. Уточните улицу и номер дома.")
    result = geocoder_result(item)
    with GEOCODER_LOCK:
        if len(GEOCODER_CACHE) >= 256:
            GEOCODER_CACHE.pop(next(iter(GEOCODER_CACHE)))
        GEOCODER_CACHE[cache_key] = result
    return result


def ensure_admin(db):
    columns = {row[1] for row in db.execute("PRAGMA table_info(users)")}
    if "role" not in columns:
        db.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")
    password = os.environ.get(ADMIN_PASSWORD_ENV)
    if password is not None and not 12 <= len(password) <= 256:
        raise RuntimeError(f"{ADMIN_PASSWORD_ENV} должен содержать от 12 до 256 символов.")
    admin = db.execute(
        "SELECT id FROM users WHERE role = 'admin' OR login_key IN (?, ?)",
        (ADMIN_USERNAME.casefold(), OLD_ADMIN_USERNAME.casefold()),
    ).fetchone()
    if not admin and not password:
        raise RuntimeError(f"Для первого запуска задайте переменную {ADMIN_PASSWORD_ENV}.")
    if admin:
        db.execute("UPDATE users SET username = ?, login_key = ?, role = 'admin' WHERE id = ?",
                   (ADMIN_USERNAME, ADMIN_USERNAME.casefold(), admin[0]))
        if password:
            salt = secrets.token_bytes(16)
            db.execute("UPDATE users SET salt = ?, digest = ? WHERE id = ?",
                       (salt, password_hash(password, salt), admin[0]))
            db.execute("DELETE FROM sessions WHERE user_id = ?", (admin[0],))
        return
    salt = secrets.token_bytes(16)
    db.execute(
        "INSERT INTO users (username, login_key, salt, digest, role) VALUES (?, ?, ?, ?, 'admin')",
        (ADMIN_USERNAME, ADMIN_USERNAME.casefold(), salt, password_hash(password, salt)),
    )


class RateLimiter:
    def __init__(self, max_buckets=10_000):
        self.buckets = {}
        self.max_buckets = max_buckets
        self.lock = threading.Lock()

    def allow(self, key, limit, window):
        now = time.monotonic()
        with self.lock:
            if len(self.buckets) > self.max_buckets:
                self.buckets = {name: values for name, values in self.buckets.items() if values}
            bucket = self.buckets.setdefault(key, collections.deque())
            while bucket and bucket[0] <= now - window:
                bucket.popleft()
            if len(bucket) >= limit:
                return False
            bucket.append(now)
            return True


class Site(BaseHTTPRequestHandler):
    server_version = "CityRegistry/1.0"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def client_ip(self):
        return self.client_address[0]

    def ai_status(self, db):
        return ai_status(db)

    def check_rate(self, action):
        limiter = self.server.rate_limiter
        if not limiter.allow(("all", self.client_ip()), REQUEST_LIMIT, REQUEST_WINDOW):
            self.reply(429, {"error": "Слишком много запросов. Повторите позже."})
            return False
        if action in {"/api/login", "/api/register"} and not limiter.allow(
                ("auth", self.client_ip()), AUTH_LIMIT, AUTH_WINDOW):
            self.reply(429, {"error": "Слишком много попыток входа. Повторите через 15 минут."})
            return False
        if action in {"/api/publish", "/api/resolve", "/api/admin-action", "/api/ai-analyze"} and not limiter.allow(
                ("write", self.client_ip()), WRITE_LIMIT, WRITE_WINDOW):
            self.reply(429, {"error": "Слишком много изменяющих запросов. Повторите позже."})
            return False
        return True

    def check_origin(self):
        origin = self.headers.get("Origin")
        scheme = "https" if self.server.secure else "http"
        expected = f"{scheme}://{self.headers.get('Host', '')}"
        return origin == expected

    def cookie_header(self, name, value, max_age, same_site="Strict"):
        secure = "; Secure" if self.server.secure else ""
        return f"{name}={value}; Path=/; HttpOnly; SameSite={same_site}{secure}; Max-Age={max_age}"

    def send_security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; object-src 'none'; base-uri 'self'; "
                         "frame-ancestors 'none'; form-action 'self'; "
                         "script-src 'self' https://api-maps.yandex.ru https://*.maps.yandex.net https://yastatic.net; "
                         "style-src 'self' 'unsafe-inline' https://yastatic.net; "
                         "img-src 'self' data: blob: https:; "
                         "font-src 'self' data: https://yastatic.net; "
                         "connect-src 'self' https://*.yandex.ru https://*.yandex.net https://*.yandex.com")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if self.server.secure:
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")

    def send_bytes(self, status, content_type, content, cookie=None, extra_cookies=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type + "; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_security_headers()
        if content_type in {"application/json", "text/plain", "text/html", "text/javascript", "text/css",
                            "application/manifest+json"}:
            self.send_header("Cache-Control", "no-store")
        if urlsplit(self.path).path.startswith("/api/v1/") and self.command == "GET":
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Vary", "Origin")
        if cookie is not None:
            self.send_header("Set-Cookie", self.cookie_header(COOKIE, cookie, LIFETIME if cookie else 0))
        for value in extra_cookies:
            self.send_header("Set-Cookie", value)
        self.end_headers()
        self.wfile.write(content)

    def reply(self, status, data, cookie=None):
        self.send_bytes(status, "application/json", json.dumps(data, ensure_ascii=False).encode("utf-8"), cookie)

    def session_id(self):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        except CookieError:
            return ""
        return token_digest(cookie.value) if cookie and re.fullmatch(r"[\w-]{43}", cookie.value, re.ASCII) else ""

    def send_redirect(self, location, extra_cookies=()):
        content = b"Redirecting..."
        self.send_response(303)
        self.send_header("Location", location)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_security_headers()
        for value in extra_cookies:
            self.send_header("Set-Cookie", value)
        self.end_headers()
        self.wfile.write(content)

    def oauth_error(self, status, message):
        clear_state = self.cookie_header(OAUTH_COOKIE, "", 0, "Lax")
        return self.send_bytes(status, "text/plain", message.encode("utf-8"), extra_cookies=[clear_state])

    def oauth_cookie_state(self):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(OAUTH_COOKIE)
        except CookieError:
            return ""
        value = cookie.value if cookie else ""
        return value if re.fullmatch(r"[\w-]{43}", value, re.ASCII) else ""

    def oauth_start(self, provider):
        config = provider_config(provider)
        if not config or not config["client_id_value"] or not config["client_secret_value"]:
            return self.oauth_error(503, "Этот способ входа пока не настроен администратором.")
        try:
            redirect_uri = oauth_redirect_uri(self, provider)
        except ValueError:
            return self.oauth_error(503, "Для OAuth требуется корректно настроить адрес сайта.")
        state = secrets.token_urlsafe(32)
        verifier, challenge = pkce_pair()
        now = int(time.time())
        with closing(connect(self.server.database)) as db, db:
            db.execute("DELETE FROM oauth_states WHERE expires <= ?", (now,))
            db.execute(
                "INSERT INTO oauth_states (state, provider, verifier, expires) VALUES (?, ?, ?, ?)",
                (state, provider, verifier, now + OAUTH_STATE_LIFETIME),
            )
        params = {
            "client_id": config["client_id_value"],
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "scope": config["scope"],
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        if provider == "google":
            params["prompt"] = "select_account"
        location = config["authorize"] + "?" + urlencode(params)
        state_cookie = self.cookie_header(OAUTH_COOKIE, state, OAUTH_STATE_LIFETIME, "Lax")
        return self.send_redirect(location, [state_cookie])

    def oauth_callback(self, provider):
        config = provider_config(provider)
        if not config or not config["client_id_value"] or not config["client_secret_value"]:
            return self.oauth_error(503, "Этот способ входа пока не настроен администратором.")
        try:
            query = parse_qs(urlsplit(self.path).query, keep_blank_values=True, max_num_fields=20)
        except ValueError:
            return self.oauth_error(400, "Некорректный ответ сервиса авторизации.")
        if query.get("error") or not query.get("code") or not query.get("state"):
            return self.oauth_error(400, "Вход через внешний сервис отменён или не выполнен.")
        code, state = query["code"][0], query["state"][0]
        if not 1 <= len(code) <= 4096 or any(ord(char) < 0x20 for char in code):
            return self.oauth_error(400, "Некорректный код авторизации.")
        cookie_state = self.oauth_cookie_state()
        if (not re.fullmatch(r"[\w-]{43}", state, re.ASCII) or not cookie_state or
                not hmac.compare_digest(state, cookie_state)):
            return self.oauth_error(400, "Сессия входа истекла. Повторите попытку.")
        now = int(time.time())
        with closing(connect(self.server.database)) as db, db:
            pending = db.execute(
                "SELECT verifier, expires FROM oauth_states WHERE state = ? AND provider = ?",
                (state, provider),
            ).fetchone()
            db.execute("DELETE FROM oauth_states WHERE state = ?", (state,))
        if not pending or pending[1] <= now:
            return self.oauth_error(400, "Сессия входа истекла. Повторите попытку.")
        try:
            redirect_uri = oauth_redirect_uri(self, provider)
            token_data = oauth_request(config["token"], {
                "client_id": config["client_id_value"],
                "client_secret": config["client_secret_value"],
                "code": code,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
                "code_verifier": pending[0],
            })
            access_token = token_data.get("access_token")
            if (not isinstance(access_token, str) or not 1 <= len(access_token) <= 4096 or
                    any(ord(char) < 0x20 for char in access_token)):
                raise ValueError("Провайдер не выдал токен доступа.")
            profile = oauth_userinfo(config, access_token)
            subject = profile.get("sub") if provider == "google" else profile.get("id")
            if subject is None:
                raise ValueError("Провайдер не выдал идентификатор пользователя.")
            subject = str(subject)
            if not 1 <= len(subject) <= 255 or any(ord(char) < 0x20 for char in subject):
                raise ValueError("Провайдер вернул некорректный идентификатор.")
            if provider == "yandex" and profile.get("client_id") and str(profile["client_id"]) != config["client_id_value"]:
                raise ValueError("Профиль не соответствует приложению.")
            display_name = oauth_display_name(provider, profile)
            token = oauth_login(self.server.database, provider, subject, display_name, self.session_id())
        except ValueError:
            return self.oauth_error(400, "Не удалось подтвердить вход через внешний сервис.")
        except sqlite3.Error:
            return self.oauth_error(500, "Не удалось создать локальную сессию.")
        clear_state = self.cookie_header(OAUTH_COOKIE, "", 0, "Lax")
        return self.send_redirect("/", [self.cookie_header(COOKIE, token, LIFETIME), clear_state])

    def geocode(self):
        try:
            query = parse_qs(urlsplit(self.path).query, keep_blank_values=True, max_num_fields=8)
        except ValueError:
            return self.reply(400, {"error": "Некорректный запрос геокодирования."})
        values = query.get("q", [])
        if values:
            value = values[0].strip()
            if not 3 <= len(value) <= 250 or any(ord(char) < 0x20 for char in value):
                return self.reply(400, {"error": "Укажите адрес длиной от 3 до 250 символов."})
            try:
                return self.reply(200, geocode_lookup(query=value))
            except ValueError as error:
                return self.reply(502, {"error": str(error)})
        try:
            lat, lon = float(query.get("lat", [""])[0]), float(query.get("lon", [""])[0])
        except (TypeError, ValueError):
            return self.reply(400, {"error": "Укажите адрес или корректные координаты."})
        if not registry.valid_point(lat, lon) or not math.isfinite(lat) or not math.isfinite(lon):
            return self.reply(400, {"error": "Укажите корректные координаты."})
        try:
            return self.reply(200, geocode_lookup(lat=lat, lon=lon))
        except ValueError as error:
            return self.reply(502, {"error": str(error)})

    def do_GET(self):
        path = urlsplit(self.path).path
        oauth_match = re.fullmatch(r"/auth/(google|yandex)(/callback)?", path)
        if oauth_match:
            if not self.server.rate_limiter.allow(("oauth", self.client_ip()), 20, 10 * 60):
                return self.oauth_error(429, "Слишком много попыток входа. Повторите позже.")
            provider = oauth_match.group(1)
            return self.oauth_callback(provider) if oauth_match.group(2) else self.oauth_start(provider)
        if path.startswith("/api/") and not self.server.rate_limiter.allow(
                ("all", self.client_ip()), REQUEST_LIMIT, REQUEST_WINDOW):
            return self.reply(429, {"error": "Слишком много запросов. Повторите позже."})
        if path == "/api/geocode":
            if not self.server.rate_limiter.allow(("geocode", self.client_ip()), 12, 60):
                return self.reply(429, {"error": "Слишком много запросов к определению адреса. Повторите позже."})
            return self.geocode()
        if path == "/api/session":
            with closing(connect(self.server.database)) as db:
                user = db.execute(
                    "SELECT username, role FROM sessions JOIN users ON users.id = sessions.user_id "
                    "WHERE token = ? AND expires > ?", (self.session_id(), time.time())
                ).fetchone()
            return self.reply(200, {"username": user[0] if user else None,
                                    "role": user[1] if user else None,
                                    "oauth": oauth_enabled()})
        if path == "/api/admin":
            with closing(connect(self.server.database)) as db:
                db.row_factory = sqlite3.Row
                return registry.get(self, db, path)
        if (path in {"/api/reports", "/api/public-stats", "/api/v1/stats", "/api/v1/reports"}
                or path.startswith("/api/photo/")):
            with closing(connect(self.server.database)) as db:
                db.row_factory = sqlite3.Row
                return registry.get(self, db, path)
        asset = ASSETS.get(path)
        if not asset:
            return self.send_error(404)
        name, content_type = asset
        self.send_bytes(200, content_type, (ROOT / name).read_bytes())

    def do_POST(self):
        action = urlsplit(self.path).path
        registry_actions = {"/api/publish", "/api/route-preview", "/api/resolve", "/api/notification-read", "/api/admin-action", "/api/ai-analyze", "/api/ai-help"}
        if action not in {"/api/register", "/api/login", "/api/logout"} | registry_actions:
            return self.reply(404, {"error": "Запрос не найден."})
        if not self.check_rate(action):
            return
        if not self.check_origin():
            return self.reply(403, {"error": "Запрос с другого сайта запрещён."})
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error": "Ожидается JSON."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            max_size = MAX_PUBLISH_BODY if action == "/api/publish" else 2_010_000 if action == "/api/resolve" else 8192
            if not 0 < size <= max_size:
                raise ValueError()
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError()
        except (ValueError, RecursionError):
            return self.reply(400, {"error": "Некорректный запрос."})

        if action in registry_actions:
            try:
                if action == "/api/ai-help":
                    return run_ai_help(self, data)
                with closing(connect(self.server.database)) as db:
                    db.row_factory = sqlite3.Row
                    if action == "/api/ai-analyze":
                        return run_ai_analysis(self, db, data)
                    return registry.post(self, db, action, data)
            except ValueError as error:
                return self.reply(400, {"error": str(error)})

        if action == "/api/logout":
            with closing(connect(self.server.database)) as db, db:
                db.execute("DELETE FROM sessions WHERE token = ?", (self.session_id(),))
            return self.reply(200, {"username": None}, "")

        username, password = data.get("username"), data.get("password")
        if not isinstance(username, str) or not isinstance(password, str):
            return self.reply(400, {"error": "Введите логин и пароль."})
        username = username.strip()
        admin_login = username.casefold() == ADMIN_USERNAME.casefold()
        if not admin_login and not re.fullmatch(r"[\w.-]{3,40}", username):
            return self.reply(400, {"error": "Логин должен содержать от 3 до 40 букв, цифр, точек, дефисов или подчёркиваний."})
        if not 1 <= len(password) <= 128 or any(0xD800 <= ord(char) <= 0xDFFF for char in password):
            return self.reply(400, {"error": "Некорректный пароль."})
        lookup = username.casefold()
        register = action == "/api/register"

        if register and admin_login:
            return self.reply(409, {"error": "Это имя зарезервировано для администратора."})

        if register:
            if len(password) < 8:
                return self.reply(400, {"error": "Пароль должен содержать не менее 8 символов."})
            if password != data.get("repeat"):
                return self.reply(400, {"error": "Пароли должны совпадать."})
            salt = secrets.token_bytes(16)
            digest = password_hash(password, salt)
        else:
            with closing(connect(self.server.database)) as db:
                user = db.execute("SELECT id, username, salt, digest, role FROM users WHERE login_key = ?", (lookup,)).fetchone()
            entered = password_hash(password, user[2] if user else DUMMY_SALT)
            if not user or not hmac.compare_digest(entered, user[3]):
                return self.reply(401, {"error": "Неверный логин или пароль."})
            user_id, username = user[:2]
            role = user[4]

        token = secrets.token_urlsafe(32)
        now = int(time.time())
        with closing(connect(self.server.database)) as db, db:
            if register:
                cursor = db.execute(
                    "INSERT INTO users (username, login_key, salt, digest) VALUES (?, ?, ?, ?) "
                    "ON CONFLICT(login_key) DO NOTHING", (username, lookup, salt, digest)
                )
                if not cursor.rowcount:
                    return self.reply(409, {"error": "Этот логин уже занят."})
                user_id = cursor.lastrowid
                role = "user"
            db.execute("DELETE FROM sessions WHERE token = ? OR expires <= ?", (self.session_id(), now))
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)", (token_digest(token), user_id, now + LIFETIME))
        self.reply(201 if register else 200, {"username": username, "role": role}, token)


class SafeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = MAX_CONNECTIONS
    allow_reuse_address = True

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.connection_slots = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def process_request(self, request, client_address):
        if not self.connection_slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connection_slots.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--database", type=Path, default=ROOT / "data" / "accounts.sqlite3")
    parser.add_argument("--routes", type=Path, default=ROOT / "data" / "routes.json")
    parser.add_argument("--first-response", metavar="REPORT_ID")
    parser.add_argument("--assign-routes", action="store_true")
    parser.add_argument("--host", default="127.0.0.1", help="Интерфейс прослушивания; по умолчанию только локальный.")
    parser.add_argument("--https-cert", type=Path, help="Сертификат для HTTPS.")
    parser.add_argument("--https-key", type=Path, help="Закрытый ключ для HTTPS.")
    args = parser.parse_args()
    if bool(args.https_cert) != bool(args.https_key):
        parser.error("--https-cert и --https-key нужно указывать вместе.")
    local_hosts = {"127.0.0.1", "localhost", "::1"}
    if args.host not in local_hosts and not args.https_cert:
        parser.error("Для внешнего интерфейса обязательно укажите HTTPS-сертификат и ключ.")
    routes = registry.load_routes(args.routes)
    args.database.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(args.database)) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY, username TEXT NOT NULL,
                login_key TEXT NOT NULL UNIQUE, salt BLOB NOT NULL, digest BLOB NOT NULL,
                role TEXT NOT NULL DEFAULT 'user'
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS oauth_accounts (
                provider TEXT NOT NULL, subject TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id),
                PRIMARY KEY (provider, subject), UNIQUE (user_id, provider)
            );
            CREATE TABLE IF NOT EXISTS oauth_states (
                state TEXT PRIMARY KEY, provider TEXT NOT NULL,
                verifier TEXT NOT NULL, expires INTEGER NOT NULL
            );
        """)
        registry.initialize(db)
        db.executescript("""
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);
            CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires);
            CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created);
            CREATE INDEX IF NOT EXISTS idx_reports_owner ON reports(owner);
            CREATE INDEX IF NOT EXISTS idx_reports_moderation ON reports(moderation_status);
            CREATE INDEX IF NOT EXISTS idx_reports_category_location ON reports(category, lat, lon);
            CREATE INDEX IF NOT EXISTS idx_report_events_report ON report_events(report_id, created);
            CREATE INDEX IF NOT EXISTS idx_ai_analyses_report ON ai_analyses(report_id, input_hash, created);
            CREATE INDEX IF NOT EXISTS idx_ai_analyses_created ON ai_analyses(created);
        """)
        with db:
            ensure_admin(db)
        if args.first_response:
            with db:
                recorded = registry.operator_response(db, args.first_response)
            print("Первый ответ зафиксирован." if recorded else "Обращение не найдено или ответ уже учтён.")
            return
        if args.assign_routes:
            with db:
                assigned = registry.assign_routes(db, routes)
            print(f"Назначено маршрутов: {assigned}")
            return
    with SafeHTTPServer((args.host, args.port), Site) as server:
        server.database = args.database
        server.routes = routes
        server.secure = bool(args.https_cert)
        server.rate_limiter = RateLimiter()
        if server.secure:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(args.https_cert, args.https_key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = "https" if server.secure else "http"
        print(f"{scheme}://{args.host}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
