"""Tripwright: an AI travel planner backed by a local Ollama model.

Serves the static frontend and exposes:
  GET  /api/health  -> Ollama reachability and whether the model is installed
  POST /api/plan    -> streams an itinerary as newline-delimited JSON
"""

import json
import os
import threading
import time
from collections import defaultdict, deque

import requests
from flask import Flask, Response, jsonify, request, send_from_directory, stream_with_context
from werkzeug.middleware.proxy_fix import ProxyFix

OLLAMA_HOST = os.getenv("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5:3b")
REQUEST_TIMEOUT = int(os.getenv("REQUEST_TIMEOUT", "300"))  # seconds between chunks
MAX_DAYS = int(os.getenv("MAX_DAYS", "10"))
RATE_LIMIT_PER_MIN = int(os.getenv("RATE_LIMIT_PER_MIN", "6"))
NUM_CTX = int(os.getenv("NUM_CTX", "8192"))
NUM_PREDICT = int(os.getenv("NUM_PREDICT", "6000"))

BUDGETS = {"budget", "mid-range", "luxury"}
PACES = {"relaxed", "balanced", "packed"}
CURRENCIES = {"INR", "USD", "EUR", "GBP", "JPY", "AUD"}

app = Flask(__name__, static_folder="static", static_url_path="")
if os.getenv("TRUST_PROXY") == "1":
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "trip_title": {"type": "string"},
        "overview": {"type": "string"},
        "budget_estimate": {"type": "string"},
        "days": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "day": {"type": "integer"},
                    "theme": {"type": "string"},
                    "activities": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "time": {"type": "string"},
                                "title": {"type": "string"},
                                "details": {"type": "string"},
                                "est_cost": {"type": "string"},
                            },
                            "required": ["time", "title", "details"],
                        },
                    },
                },
                "required": ["day", "theme", "activities"],
            },
        },
        "tips": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["trip_title", "overview", "days", "budget_estimate", "tips"],
}

SYSTEM_PROMPT = (
    "You are an experienced travel planner. Create realistic, well-paced itineraries "
    "that group nearby places on the same day, respect opening hours and travel time, "
    "and match the traveller's budget, pace and interests. Prefer real, well-known "
    "places and neighbourhoods; never invent venues. Keep each activity description "
    "to one or two sentences. Costs are per person unless stated and must use the "
    "requested currency. Respond with JSON only, matching the provided schema."
)

# --- simple in-memory rate limiting (per client IP) -------------------------
_hits = defaultdict(deque)
_lock = threading.Lock()


def rate_limited(ip: str) -> bool:
    now = time.time()
    with _lock:
        q = _hits[ip]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= RATE_LIMIT_PER_MIN:
            return True
        q.append(now)
        return False


# --- input validation -------------------------------------------------------
def clean(value, limit):
    return str(value or "").strip()[:limit]


def parse_request(data):
    destination = clean(data.get("destination"), 120)
    if not destination:
        raise ValueError("Enter a destination.")

    try:
        days = int(data.get("days", 3))
        travelers = int(data.get("travelers", 1))
    except (TypeError, ValueError):
        raise ValueError("Days and travelers must be numbers.")
    if not 1 <= days <= MAX_DAYS:
        raise ValueError(f"Trip length must be between 1 and {MAX_DAYS} days.")
    if not 1 <= travelers <= 20:
        raise ValueError("Travelers must be between 1 and 20.")

    budget = clean(data.get("budget"), 20).lower() or "mid-range"
    pace = clean(data.get("pace"), 20).lower() or "balanced"
    currency = clean(data.get("currency"), 3).upper() or "USD"
    if budget not in BUDGETS:
        raise ValueError("Unknown budget level.")
    if pace not in PACES:
        raise ValueError("Unknown pace.")
    if currency not in CURRENCIES:
        raise ValueError("Unsupported currency.")

    interests = data.get("interests") or []
    if not isinstance(interests, list):
        raise ValueError("Interests must be a list.")
    interests = [clean(i, 40) for i in interests[:10] if clean(i, 40)]

    return {
        "destination": destination,
        "days": days,
        "travelers": travelers,
        "month": clean(data.get("month"), 20),
        "budget": budget,
        "pace": pace,
        "currency": currency,
        "interests": interests,
        "notes": clean(data.get("notes"), 600),
    }


def build_prompt(r):
    lines = [
        f"Plan a {r['days']}-day trip to {r['destination']}.",
        f"Travelers: {r['travelers']}.",
        f"Budget level: {r['budget']} (currency: {r['currency']}).",
        f"Pace: {r['pace']}.",
    ]
    if r["month"]:
        lines.append(f"Travel month: {r['month']}. Account for season and weather.")
    if r["interests"]:
        lines.append("Interests: " + ", ".join(r["interests"]) + ".")
    if r["notes"]:
        lines.append(f"Additional requirements: {r['notes']}")
    lines.append(
        f"Return exactly {r['days']} days, numbered from 1. Give 3 to 6 activities "
        "per day with a time such as '9:00 AM' or 'Evening'. In budget_estimate give "
        "a total range per person. Add 3 to 5 practical tips."
    )
    return "\n".join(lines)


def ndjson(obj):
    return json.dumps(obj, ensure_ascii=False) + "\n"


def stream_plan(payload):
    try:
        with requests.post(
            f"{OLLAMA_HOST}/api/chat",
            json=payload,
            stream=True,
            timeout=(5, REQUEST_TIMEOUT),
        ) as resp:
            if resp.status_code != 200:
                detail = ""
                try:
                    detail = resp.json().get("error", "")
                except ValueError:
                    pass
                if resp.status_code == 404:
                    detail = f"Model '{OLLAMA_MODEL}' is not installed. Run: ollama pull {OLLAMA_MODEL}"
                yield ndjson({"error": detail or f"Ollama returned HTTP {resp.status_code}."})
                return
            for raw in resp.iter_lines():
                if not raw:
                    continue
                chunk = json.loads(raw)
                if chunk.get("error"):
                    yield ndjson({"error": chunk["error"]})
                    return
                token = (chunk.get("message") or {}).get("content", "")
                if token:
                    yield ndjson({"t": token})
                if chunk.get("done"):
                    break
        yield ndjson({"done": True})
    except requests.ConnectionError:
        yield ndjson({"error": f"Can't reach Ollama at {OLLAMA_HOST}. Start it with: ollama serve"})
    except requests.Timeout:
        yield ndjson({"error": "The model took too long to respond. Try fewer days or a smaller model."})
    except (ValueError, requests.RequestException) as exc:
        yield ndjson({"error": f"Unexpected error from the model server: {exc}"})


# --- routes -----------------------------------------------------------------
@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/health")
def health():
    try:
        r = requests.get(f"{OLLAMA_HOST}/api/tags", timeout=3)
        r.raise_for_status()
        names = [m.get("name", "") for m in r.json().get("models", [])]
        wanted = OLLAMA_MODEL if ":" in OLLAMA_MODEL else OLLAMA_MODEL + ":latest"
        available = wanted in names or OLLAMA_MODEL in names
        return jsonify(ok=True, model=OLLAMA_MODEL, model_available=available, max_days=MAX_DAYS)
    except requests.RequestException:
        return jsonify(ok=False, model=OLLAMA_MODEL, model_available=False, max_days=MAX_DAYS)


@app.post("/api/plan")
def plan():
    if rate_limited(request.remote_addr or "unknown"):
        return jsonify(error="Too many requests. Wait a minute and try again."), 429
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="Send a JSON body."), 400
    try:
        req = parse_request(data)
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    payload = {
        "model": OLLAMA_MODEL,
        "stream": True,
        "format": PLAN_SCHEMA,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": build_prompt(req)},
        ],
        "options": {"temperature": 0.7, "num_ctx": NUM_CTX, "num_predict": NUM_PREDICT},
    }
    return Response(
        stream_with_context(stream_plan(payload)),
        mimetype="application/x-ndjson",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.after_request
def security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "same-origin")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; style-src 'self' https://fonts.googleapis.com; "
        "font-src https://fonts.gstatic.com; img-src 'self' data:; "
        "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
    )
    return resp


if __name__ == "__main__":
    app.run(host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "8000")), threaded=True)
