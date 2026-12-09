#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

SITE_HOST="${SITE_HOST:-127.0.0.1}"
SITE_PORT="${SITE_PORT:-8000}"
SITE_URL="http://${SITE_HOST}:${SITE_PORT}"

if curl --silent --fail --max-time 1 "$SITE_URL/api/public-stats" >/dev/null 2>&1; then
  echo "Сайт уже запущен: $SITE_URL"
  exit 0
fi

if command -v ss >/dev/null 2>&1 && ss -ltnH 2>/dev/null | awk -v port=":$SITE_PORT" '$4 ~ port "$" {found=1} END {exit !found}'; then
  echo "Ошибка: порт $SITE_PORT уже занят другим процессом." >&2
  echo "Освободите порт или запустите сайт с другим портом вручную: python server.py --port 8001" >&2
  exit 1
fi

OLLAMA_BIN="$(command -v ollama || true)"
if [[ -z "$OLLAMA_BIN" ]]; then
  for candidate in /usr/local/bin/ollama /usr/bin/ollama; do
    if [[ -x "$candidate" ]]; then
      OLLAMA_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$OLLAMA_BIN" ]]; then
  echo "Ошибка: команда ollama не найдена. Установите Ollama и повторите запуск." >&2
  exit 1
fi

OLLAMA_URL="${OLLAMA_API_URL:-http://127.0.0.1:11434/api/chat}"
OLLAMA_BASE_URL="${OLLAMA_URL%/api/chat}"
OLLAMA_MODEL_NAME="${OLLAMA_MODEL:-qwen3:4b}"

if ! curl --silent --show-error --fail --max-time 1 "$OLLAMA_BASE_URL/api/tags" >/dev/null 2>&1; then
  echo "Запускаю Ollama..."
  "$OLLAMA_BIN" serve >"$PROJECT_DIR/.ollama.log" 2>&1 &
  for attempt in $(seq 1 20); do
    if curl --silent --fail --max-time 1 "$OLLAMA_BASE_URL/api/tags" >/dev/null 2>&1; then
      break
    fi
    if [[ "$attempt" == 20 ]]; then
      echo "Ошибка: Ollama не ответила. Проверьте .ollama.log" >&2
      exit 1
    fi
    sleep 1
  done
fi

if ! "$OLLAMA_BIN" list 2>/dev/null | awk -v model="$OLLAMA_MODEL_NAME" 'NR > 1 && $1 == model {found=1} END {exit !found}'; then
  echo "Скачиваю модель $OLLAMA_MODEL_NAME..."
  "$OLLAMA_BIN" pull "$OLLAMA_MODEL_NAME"
fi

if [[ -z "${CITY_ADMIN_PASSWORD:-}" && ! -f "$PROJECT_DIR/data/accounts.sqlite3" ]]; then
  read -r -s -p "Пароль нового администратора (12+ символов): " CITY_ADMIN_PASSWORD
  echo
  export CITY_ADMIN_PASSWORD
fi

export OLLAMA_API_URL="$OLLAMA_URL"
export OLLAMA_MODEL="$OLLAMA_MODEL_NAME"
export AI_DAILY_LIMIT="${AI_DAILY_LIMIT:-10}"

echo "Сайт запускается на $SITE_URL"
exec "$PROJECT_DIR/.venv-vscode/bin/python" "$PROJECT_DIR/server.py" --host "$SITE_HOST" --port "$SITE_PORT"
