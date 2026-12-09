import base64
import binascii
import io
import json
import math
import re
import time
import unicodedata
from urllib.parse import parse_qs, urlsplit

from PIL import Image, UnidentifiedImageError

CATEGORIES = {
    "Яма на дороге", "Протечка крыши", "ЖКХ", "Освещение и электричество",
    "Коррупция", "Инфраструктурный провал", "Экология", "Другое",
}
WORKFLOW_STATUSES = {
    "review": "На проверке",
    "assigned": "Назначено",
    "in_progress": "В работе",
    "overdue": "Просрочено",
    "resolved": "На подтверждении",
    "closed": "Устранено",
    "rejected": "Отклонено",
}
MODERATION_STATUSES = {"pending", "approved", "rejected"}
STAFF_ROLES = {"admin", "moderator", "operator"}
DAY = 86_400_000
ID_PATTERN = r"[a-zA-Z0-9_-]{16,80}"
MAX_PHOTOS = 10
MAX_PHOTO_DATA_LENGTH = 2_000_000
Image.MAX_IMAGE_PIXELS = 12_000_000


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS reports (
            id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id),
            category TEXT NOT NULL, problem_type TEXT NOT NULL DEFAULT '', address TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
            created INTEGER NOT NULL, public_author INTEGER NOT NULL,
            photo BLOB NOT NULL, proof BLOB, closed INTEGER, route TEXT,
            due INTEGER, responded INTEGER,
            status TEXT NOT NULL DEFAULT 'in_progress',
            moderation_status TEXT NOT NULL DEFAULT 'approved',
            assignee TEXT, assignment_note TEXT, updated INTEGER,
            duplicate_of TEXT, moderation_note TEXT
        );
        CREATE TABLE IF NOT EXISTS report_photos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('defect', 'proof')),
            position INTEGER NOT NULL CHECK(position >= 0 AND position < 10),
            photo BLOB NOT NULL,
            created INTEGER NOT NULL,
            UNIQUE(report_id, kind, position)
        );
        CREATE TABLE IF NOT EXISTS notification_reads (
            owner INTEGER NOT NULL REFERENCES users(id), event TEXT NOT NULL, PRIMARY KEY(owner, event)
        );
        CREATE TABLE IF NOT EXISTS report_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
            actor INTEGER REFERENCES users(id), kind TEXT NOT NULL,
            from_status TEXT, to_status TEXT, note TEXT, created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ai_analyses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
            input_hash TEXT NOT NULL, status TEXT NOT NULL,
            model TEXT NOT NULL, result TEXT, error TEXT,
            requested_by INTEGER REFERENCES users(id), created INTEGER NOT NULL
        );
    """)
    columns = {row[1] for row in db.execute("PRAGMA table_info(reports)")}
    with db:
        if "description" not in columns:
            db.execute("ALTER TABLE reports ADD COLUMN description TEXT NOT NULL DEFAULT ''")
        if "problem_type" not in columns:
            db.execute("ALTER TABLE reports ADD COLUMN problem_type TEXT NOT NULL DEFAULT ''")
        if "routed_at" not in columns:
            db.execute("ALTER TABLE reports ADD COLUMN routed_at INTEGER")
            db.execute("UPDATE reports SET routed_at = created WHERE route IS NOT NULL")
        migrations = {
            "status": "ALTER TABLE reports ADD COLUMN status TEXT NOT NULL DEFAULT 'in_progress'",
            "moderation_status": "ALTER TABLE reports ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'approved'",
            "assignee": "ALTER TABLE reports ADD COLUMN assignee TEXT",
            "assignment_note": "ALTER TABLE reports ADD COLUMN assignment_note TEXT",
            "updated": "ALTER TABLE reports ADD COLUMN updated INTEGER",
            "duplicate_of": "ALTER TABLE reports ADD COLUMN duplicate_of TEXT",
            "moderation_note": "ALTER TABLE reports ADD COLUMN moderation_note TEXT",
        }
        for column, statement in migrations.items():
            if column not in columns:
                db.execute(statement)
        db.execute("UPDATE reports SET updated = COALESCE(updated, created)")
        db.execute("UPDATE reports SET status = CASE WHEN closed IS NOT NULL THEN 'closed' WHEN due IS NULL THEN 'review' ELSE 'in_progress' END WHERE status IS NULL OR status = ''")
        db.execute("CREATE INDEX IF NOT EXISTS idx_report_photos_report ON report_photos(report_id, kind, position)")



def normalized(address):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", address).casefold().replace("ё", "е"))


def valid_point(lat, lon):
    return (type(lat) in (int, float) and type(lon) in (int, float)
            and -90 <= lat <= 90 and -180 <= lon <= 180)


def load_routes(path):
    if not path or not path.exists():
        return {}
    entries = json.loads(path.read_text(encoding="utf-8"))
    index = {}
    for item in entries:
        fields = ("address", "department", "agency", "company", "district", "basis", "source")
        if (not all(isinstance(item.get(field), str) and item[field].strip() for field in fields)
                or item.get("category") not in CATEGORIES or not valid_point(item.get("lat"), item.get("lon"))
                or type(item.get("days")) is not int or not 1 <= item["days"] <= 365
                or urlsplit(item["source"]).scheme != "https" or not urlsplit(item["source"]).hostname):
            raise ValueError("Некорректная запись справочника маршрутов.")
        key = (normalized(item["address"]), item["category"])
        if key in index:
            raise ValueError("Дубликат адреса и категории в справочнике.")
        index[key] = item
    return index


def route_for(index, address, category, lat, lon):
    item = index.get((normalized(address), category))
    if not item:
        return None
    # The reference point must be within about 200 m of the submitted coordinates.
    dlat = (lat - item["lat"]) * 111_200
    dlon = (lon - item["lon"]) * 111_200 * math.cos(math.radians(item["lat"]))
    if math.hypot(dlat, dlon) > 200:
        return None
    return {field: item[field] for field in ("agency", "company", "district", "days", "basis", "source")} | {
        "recipient": item["department"]
    }


def record_event(db, report_id, actor, kind, from_status=None, to_status=None, note=None):
    db.execute(
        "INSERT INTO report_events (report_id,actor,kind,from_status,to_status,note,created) VALUES (?,?,?,?,?,?,?)",
        (report_id, actor, kind, from_status, to_status, note, int(time.time() * 1000)),
    )


def find_duplicates(db, category, address, lat, lon, exclude_id=None, limit=5):
    candidates = db.execute(
        "SELECT id,address,lat,lon,status,moderation_status FROM reports "
        "WHERE category = ? AND moderation_status != 'rejected' AND (? IS NULL OR id != ?) "
        "ORDER BY created DESC LIMIT 200",
        (category, exclude_id, exclude_id),
    ).fetchall()
    address_key = normalized(address)
    duplicates = []
    for row in candidates:
        distance = math.hypot(
            (lat - row["lat"]) * 111_200,
            (lon - row["lon"]) * 111_200 * math.cos(math.radians(lat)),
        )
        same_address = bool(address_key and normalized(row["address"]) == address_key)
        if same_address or distance <= 150:
            duplicates.append({
                "id": row["id"], "address": row["address"], "status": row["status"],
                "moderationStatus": row["moderation_status"], "distance": round(distance),
            })
            if len(duplicates) >= limit:
                break
    return duplicates


def analytics(db, public_only=False):
    where = "WHERE moderation_status = 'approved'" if public_only else ""
    rows = db.execute(f"SELECT category,status,route,created,closed,due FROM reports {where}").fetchall()
    by_category = {}
    by_status = {}
    by_district = {}
    for row in rows:
        by_category[row["category"]] = by_category.get(row["category"], 0) + 1
        status = row["status"]
        if status == "in_progress" and row["due"] and row["due"] <= int(time.time() * 1000) and not row["closed"]:
            status = "overdue"
        by_status[status] = by_status.get(status, 0) + 1
        district = "Район уточняется"
        if row["route"]:
            try:
                district = json.loads(row["route"]).get("district") or district
            except (TypeError, json.JSONDecodeError):
                pass
        by_district[district] = by_district.get(district, 0) + 1
    return {
        "total": len(rows), "byCategory": by_category, "byStatus": by_status,
        "byDistrict": by_district,
        "closedOnTime": sum(bool(row["closed"] and row["due"] and row["closed"] <= row["due"]) for row in rows),
        "closedLate": sum(bool(row["closed"] and row["due"] and row["closed"] > row["due"]) for row in rows),
    }


def clean_photo(value):
    prefix = "data:image/jpeg;base64,"
    if not isinstance(value, str) or not value.startswith(prefix) or len(value) > MAX_PHOTO_DATA_LENGTH:
        raise ValueError("Прикрепите фотографию JPEG допустимого размера.")
    try:
        data = base64.b64decode(value[len(prefix):], validate=True)
        with Image.open(io.BytesIO(data), formats=["JPEG"]) as image:
            if max(image.size) > 1200:
                raise ValueError("Размер фотографии превышает 1200 пикселей.")
            # Use a new image so metadata is never inherited from the upload.
            clean = Image.new("RGB", image.size)
            clean.paste(image.convert("RGB"))
            result = io.BytesIO()
            clean.save(result, "JPEG", quality=82)
            return result.getvalue()
    except (binascii.Error, UnidentifiedImageError, OSError, Image.DecompressionBombError) as error:
        raise ValueError("Не удалось прочитать фотографию.") from error


def clean_photos(value):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, list) or not 1 <= len(values) <= MAX_PHOTOS:
        raise ValueError(f"Прикрепите от 1 до {MAX_PHOTOS} фотографий.")
    return [clean_photo(item) for item in values]


def assign_routes(db, index):
    assigned = 0
    for report_id, address, category, lat, lon, created in db.execute(
        "SELECT id,address,category,lat,lon,created FROM reports WHERE route IS NULL"
    ).fetchall():
        route = route_for(index, address, category, lat, lon)
        if route:
            assigned += db.execute(
                "UPDATE reports SET route = ?, due = ?, routed_at = ? WHERE id = ? AND route IS NULL",
                (json.dumps(route, ensure_ascii=False), created + route["days"] * DAY, int(time.time() * 1000), report_id)
            ).rowcount
    return assigned


def operator_response(db, report_id):
    now = int(time.time() * 1000)
    row = db.execute("SELECT status FROM reports WHERE id = ?", (report_id,)).fetchone()
    if not row:
        return False
    result = db.execute("UPDATE reports SET responded = ? WHERE id = ? AND responded IS NULL", (now, report_id))
    if result.rowcount:
        db.execute("UPDATE reports SET updated = ? WHERE id = ?", (now, report_id))
        record_event(db, report_id, None, "response", row["status"], row["status"])
    return bool(result.rowcount)


def public_record(row, caller):
    report_id = row["id"]
    keys = row.keys()
    photo_count = row["photo_count"] if "photo_count" in keys else 1
    photo_count = max(0, int(photo_count or 0))
    photos = [f"/api/photo/{report_id}/{index}" for index in range(photo_count)]
    return {field: row[field] for field in ("id", "category", "address", "lat", "lon", "created", "due", "closed", "responded", "description")} | {
        "problemType": row["problem_type"] or None,
        "route": json.loads(row["route"]) if row["route"] else None,
        "author": row["username"] if row["public_author"] else None,
        "mine": row["owner"] == caller,
        "status": row["status"],
        "statusLabel": WORKFLOW_STATUSES.get(row["status"], "Статус уточняется"),
        "moderationStatus": row["moderation_status"],
        "assignee": row["assignee"],
        "assignmentNote": row["assignment_note"],
        "duplicateOf": row["duplicate_of"],
        "updated": row["updated"],
        "photo": "/api/photo/" + report_id,
        "photos": photos,
        "photoCount": photo_count,
        "proof": "/api/photo/" + report_id + "/proof" if row["closed"] else None,
    }


def caller_id(db, session):
    row = db.execute("SELECT user_id FROM sessions WHERE token = ? AND expires > ?", (session, time.time())).fetchone()
    return row[0] if row else None


def caller_role(db, session):
    row = db.execute(
        "SELECT users.id, users.role FROM sessions JOIN users ON users.id = sessions.user_id "
        "WHERE sessions.token = ? AND sessions.expires > ?", (session, time.time())
    ).fetchone()
    return row if row else (None, None)


def notifications(db, owner):
    now = int(time.time() * 1000)
    rows = db.execute(
        "SELECT id,address,category,created,routed_at,responded,due,closed FROM reports WHERE owner = ?",
        (owner,)
    )
    seen = {row[0] for row in db.execute("SELECT event FROM notification_reads WHERE owner = ?", (owner,))}
    events = []
    for row in rows:
        overdue = row["due"] and row["due"] <= now and (not row["closed"] or row["closed"] > row["due"])
        timestamps = {
            "registered": row["created"], "routed": row["routed_at"], "response": row["responded"],
            "late": row["due"] if overdue else None, "closed": row["closed"],
        }
        for kind, at in timestamps.items():
            if at is None or (kind == "routed" and at == row["created"]):
                continue
            event = row["id"] + ":" + kind
            events.append({"id": row["id"], "event": event, "kind": kind,
                           "address": row["address"], "category": row["category"], "at": at,
                           "read": event in seen or (kind == "late" and row["id"] in seen)})
    return sorted(events, key=lambda item: item["at"], reverse=True)


def get(handler, db, path):
    if path == "/api/admin":
        owner, role = caller_role(db, handler.session_id())
        if role not in STAFF_ROLES:
            return handler.reply(403, {"error": "Доступ только для сотрудников сайта."})
        rows = db.execute(
            "SELECT reports.id, category, problem_type, address, created, due, closed, responded, status, "
            "moderation_status, assignee, assignment_note, moderation_note, duplicate_of, "
            "updated, description, username FROM reports JOIN users ON reports.owner = users.id "
            "ORDER BY created DESC"
        )
        records = [dict(row) for row in rows]
        event_rows = db.execute(
            "SELECT report_id,kind,from_status,to_status,note,created FROM report_events ORDER BY created DESC LIMIT 5000"
        ).fetchall()
        events = {}
        for event in event_rows:
            events.setdefault(event["report_id"], []).append(dict(event))
        for record in records:
            record["events"] = events.get(record["id"], [])
        ai_rows = db.execute(
            "SELECT report_id,status,model,result,error,created FROM ai_analyses "
            "WHERE id IN (SELECT MAX(id) FROM ai_analyses GROUP BY report_id)"
        ).fetchall()
        ai_by_report = {}
        for ai_row in ai_rows:
            item = dict(ai_row)
            if item["result"]:
                try:
                    item["result"] = json.loads(item["result"])
                except (TypeError, json.JSONDecodeError):
                    item["result"] = None
            ai_by_report[item["report_id"]] = item
        for record in records:
            record["ai"] = ai_by_report.get(record["id"])
        stats = {
            "users": db.execute("SELECT COUNT(*) FROM users WHERE role != 'admin'").fetchone()[0],
            "reports": len(records),
            "open": sum(not row["closed"] for row in records),
            "late": sum(bool(row["due"] and row["due"] <= int(time.time() * 1000) and not row["closed"]) for row in records),
            "pending": sum(row["moderation_status"] == "pending" for row in records),
            "rejected": sum(row["moderation_status"] == "rejected" for row in records),
        }
        users = ([dict(row) for row in db.execute(
            "SELECT id,username,role FROM users ORDER BY username COLLATE NOCASE"
        )] if role == "admin" else [])
        return handler.reply(200, {"records": records, "stats": stats, "users": users,
                                   "analytics": analytics(db), "role": role,
                                   "ai": handler.ai_status(db)})
    if path == "/api/reports":
        owner = caller_id(db, handler.session_id())
        params = parse_qs(urlsplit(handler.path).query, keep_blank_values=False)
        category = params.get("category", [""])[0]
        requested_status = params.get("status", [""])[0]
        rows = db.execute(
            "SELECT reports.id, owner, category, problem_type, address, lat, lon, created, due, closed, responded, "
            "description, route, public_author, username, status, moderation_status, assignee, "
            "assignment_note, duplicate_of, updated, "
            "MAX(1, (SELECT COUNT(*) FROM report_photos WHERE report_id = reports.id AND kind = 'defect')) AS photo_count "
            "FROM reports "
            "JOIN users ON reports.owner = users.id "
            "WHERE (moderation_status = 'approved' OR owner = ?) "
            "AND (? = '' OR category = ?) ORDER BY created DESC LIMIT 1000",
            (owner or -1, category, category),
        )
        records = [public_record(row, owner) for row in rows]
        if requested_status in WORKFLOW_STATUSES:
            records = [record for record in records if record["status"] == requested_status]
        return handler.reply(200, {"records": records, "notifications": notifications(db, owner) if owner else []})
    if path in {"/api/public-stats", "/api/v1/stats"}:
        return handler.reply(200, analytics(db, public_only=True))
    if path == "/api/v1/reports":
        params = parse_qs(urlsplit(handler.path).query, keep_blank_values=False)
        category = params.get("category", [""])[0]
        rows = db.execute(
            "SELECT reports.id, owner, category, problem_type, address, lat, lon, created, due, closed, responded, "
            "description, route, public_author, username, status, moderation_status, assignee, "
            "assignment_note, duplicate_of, updated, "
            "MAX(1, (SELECT COUNT(*) FROM report_photos WHERE report_id = reports.id AND kind = 'defect')) AS photo_count "
            "FROM reports JOIN users ON reports.owner = users.id "
            "WHERE moderation_status = 'approved' AND (? = '' OR category = ?) "
            "ORDER BY created DESC LIMIT 1000", (category, category)
        )
        return handler.reply(200, {"records": [public_record(row, None) for row in rows]})
    photo = re.fullmatch(r"/api/photo/(" + ID_PATTERN + r")(?:(/proof)|/([0-9]{1,2}))?", path)
    if photo:
        if photo[2]:
            row = db.execute("SELECT proof FROM reports WHERE id = ?", (photo[1],)).fetchone()
        else:
            position = int(photo[3] or 0)
            row = db.execute(
                "SELECT photo FROM report_photos WHERE report_id = ? AND kind = 'defect' AND position = ?",
                (photo[1], position),
            ).fetchone()
            # Existing reports created before the gallery migration keep their
            # first image in reports.photo.
            if not row and position == 0:
                row = db.execute("SELECT photo FROM reports WHERE id = ?", (photo[1],)).fetchone()
        if row and row[0]:
            return handler.send_bytes(200, "image/jpeg", row[0])
    return handler.reply(404, {"error": "Фотография не найдена."})


def post(handler, db, action, data):
    owner = caller_id(db, handler.session_id())
    if not owner:
        return handler.reply(401, {"error": "Войдите, чтобы продолжить."})
    if action == "/api/admin-action":
        admin_id, role = caller_role(db, handler.session_id())
        if role not in STAFF_ROLES:
            return handler.reply(403, {"error": "Доступ только для сотрудников сайта."})
        operation = data.get("operation")
        permissions = {
            "moderator": {"approve", "reject"},
            "operator": {"respond", "assign", "set-status"},
            "admin": {"set-role", "approve", "reject", "respond", "assign", "set-status", "merge", "delete"},
        }
        if operation not in permissions.get(role, set()):
            return handler.reply(403, {"error": "У вашей роли нет права на это действие."})
        if operation == "set-role":
            if role != "admin":
                return handler.reply(403, {"error": "Только администратор может менять роли."})
            user_id = data.get("userId")
            new_role = data.get("role")
            if (type(user_id) is not int or user_id <= 0 or
                    new_role not in {"user", "moderator", "operator", "admin"}):
                raise ValueError("Некорректная роль пользователя.")
            if user_id == admin_id and new_role != "admin":
                raise ValueError("Нельзя снять роль у текущего администратора.")
            with db:
                result = db.execute("UPDATE users SET role = ? WHERE id = ?", (new_role, user_id))
            if not result.rowcount:
                return handler.reply(404, {"error": "Пользователь не найден."})
            return handler.reply(200, {"ok": True})
        report_id = data.get("id")
        if not isinstance(report_id, str) or not re.fullmatch(ID_PATTERN, report_id):
            raise ValueError("Некорректный номер обращения.")
        current = db.execute("SELECT status,moderation_status,route,closed FROM reports WHERE id = ?", (report_id,)).fetchone()
        if not current:
            return handler.reply(404, {"error": "Обращение не найдено."})
        with db:
            if operation == "respond":
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET responded = COALESCE(responded, ?), updated = ? WHERE id = ?", (now, now, report_id))
                record_event(db, report_id, admin_id, "response")
            elif operation == "approve":
                next_status = "assigned" if current["route"] else "in_progress"
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET moderation_status = 'approved', status = ?, updated = ?, moderation_note = NULL WHERE id = ?", (next_status, now, report_id))
                record_event(db, report_id, admin_id, "moderation", current["status"], next_status, "Обращение одобрено")
            elif operation == "reject":
                note = data.get("note", "")
                if not isinstance(note, str) or not 1 <= len(note.strip()) <= 500:
                    raise ValueError("Укажите причину отклонения до 500 символов.")
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET moderation_status = 'rejected', status = 'rejected', moderation_note = ?, updated = ? WHERE id = ?", (note.strip(), now, report_id))
                record_event(db, report_id, admin_id, "moderation", current["status"], "rejected", note.strip())
            elif operation == "assign":
                assignee = data.get("assignee", "")
                note = data.get("note", "")
                if not isinstance(assignee, str) or not 1 <= len(assignee.strip()) <= 120:
                    raise ValueError("Укажите исполнителя до 120 символов.")
                if not isinstance(note, str) or len(note) > 500:
                    raise ValueError("Комментарий исполнителю слишком длинный.")
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET assignee = ?, assignment_note = ?, status = 'assigned', updated = ? WHERE id = ?", (assignee.strip(), note.strip(), now, report_id))
                record_event(db, report_id, admin_id, "assignment", current["status"], "assigned", assignee.strip())
            elif operation == "set-status":
                new_status = data.get("status")
                note = data.get("note", "")
                if new_status not in WORKFLOW_STATUSES or new_status == "rejected":
                    raise ValueError("Некорректный рабочий статус.")
                if not isinstance(note, str) or len(note) > 500:
                    raise ValueError("Комментарий слишком длинный.")
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET status = ?, updated = ? WHERE id = ?", (new_status, now, report_id))
                record_event(db, report_id, admin_id, "status", current["status"], new_status, note.strip())
            elif operation == "merge":
                target_id = data.get("targetId")
                if (not isinstance(target_id, str) or not re.fullmatch(ID_PATTERN, target_id)
                        or target_id == report_id or not db.execute("SELECT 1 FROM reports WHERE id = ?", (target_id,)).fetchone()):
                    raise ValueError("Укажите существующее другое обращение для объединения.")
                now = int(time.time() * 1000)
                db.execute("UPDATE reports SET duplicate_of = ?, moderation_status = 'rejected', status = 'rejected', moderation_note = 'Дубликат обращения', updated = ? WHERE id = ?", (target_id, now, report_id))
                record_event(db, report_id, admin_id, "merge", current["status"], "rejected", "Дубликат: " + target_id)
            elif operation == "delete":
                db.execute("DELETE FROM notification_reads WHERE event LIKE ?", (report_id + ":%",))
                db.execute("DELETE FROM reports WHERE id = ?", (report_id,))
            else:
                raise ValueError("Неизвестное действие администратора.")
        return handler.reply(200, {"ok": True})
    if action in ("/api/publish", "/api/route-preview"):
        category, problem_type, address = data.get("category"), data.get("problemType"), data.get("address")
        lat, lon = data.get("lat"), data.get("lon")
        if (not isinstance(category, str) or category not in CATEGORIES or not isinstance(address, str)
                or len(address) > 250 or any(0xD800 <= ord(c) <= 0xDFFF for c in address) or not valid_point(lat, lon)):
            raise ValueError("Проверьте категорию, адрес и координаты.")
        if action == "/api/publish":
            # Старые открытые вкладки могли отправить обращение без нового поля.
            # Сохраняем их совместимость, используя общую категорию как запасной тип.
            if not isinstance(problem_type, str) or not problem_type.strip():
                problem_type = category
            if not 3 <= len(problem_type.strip()) <= 180 or any(0xD800 <= ord(c) <= 0xDFFF for c in problem_type):
                raise ValueError("Выберите конкретную проблему из списка.")
        address = address.strip()
        route = route_for(handler.server.routes, address, category, lat, lon)
        duplicates = find_duplicates(db, category, address, lat, lon, data.get("id"))
        if action == "/api/route-preview":
            return handler.reply(200, {"route": route, "duplicates": duplicates})
        description = data.get("description")
        if not isinstance(description, str) or not 1 <= len(description.strip()) <= 1500 or any(0xD800 <= ord(c) <= 0xDFFF for c in description):
            raise ValueError("Опишите, что именно на фотографиях вызывает беспокойство. До 1500 символов.")
        report_id = data.get("id")
        if not isinstance(report_id, str) or not re.fullmatch(ID_PATTERN, report_id):
            raise ValueError("Некорректный номер обращения.")
        now = int(time.time() * 1000)
        photos = clean_photos(data.get("photos", data.get("photo")))
        photo = photos[0]
        with db:
            inserted = db.execute(
                """INSERT INTO reports (id,owner,category,problem_type,address,lat,lon,created,public_author,photo,route,due,description,routed_at,status,moderation_status,updated)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING""",
                (report_id, owner, category, problem_type.strip(), address, lat, lon, now, data.get("publicAuthor") is True,
                 photo, json.dumps(route, ensure_ascii=False) if route else None, now + route["days"] * DAY if route else None, description.strip(), now if route else None, "review", "pending", now)
            )
            if inserted.rowcount:
                db.executemany(
                    "INSERT INTO report_photos (report_id,kind,position,photo,created) VALUES (?,?,?,?,?)",
                    [(report_id, "defect", index, image, now) for index, image in enumerate(photos)],
                )
                record_event(db, report_id, owner, "created", None, "review")
        row = db.execute(
            "SELECT reports.*, username, "
            "MAX(1, (SELECT COUNT(*) FROM report_photos WHERE report_id = reports.id AND kind = 'defect')) AS photo_count "
            "FROM reports JOIN users ON reports.owner = users.id WHERE reports.id = ? AND owner = ?",
            (report_id, owner)
        ).fetchone()
        if not row:
            return handler.reply(409, {"error": "Номер обращения уже используется."})
        return handler.reply(201, {"record": public_record(row, owner), "duplicates": duplicates})

    if action == "/api/notification-read":
        event = data.get("event")
        if not isinstance(event, str) or not any(item["event"] == event for item in notifications(db, owner)):
            return handler.reply(404, {"error": "Уведомление не найдено."})
        with db:
            db.execute("INSERT OR IGNORE INTO notification_reads VALUES (?, ?)", (owner, event))
        return handler.reply(200, {"ok": True})

    report_id = data.get("id")
    if not isinstance(report_id, str) or not re.fullmatch(ID_PATTERN, report_id):
        raise ValueError("Некорректный номер обращения.")
    if action == "/api/resolve":
        proof = clean_photo(data.get("photo"))
        now = int(time.time() * 1000)
        with db:
            result = db.execute("UPDATE reports SET proof = ?, closed = ?, status = 'closed', updated = ? WHERE id = ? AND owner = ? AND closed IS NULL",
                                (proof, now, now, report_id, owner))
            if result.rowcount:
                record_event(db, report_id, owner, "resolved", None, "closed")
        if not result.rowcount:
            return handler.reply(404, {"error": "Открытое обращение автора не найдено."})
    return handler.reply(200, {"ok": True})
