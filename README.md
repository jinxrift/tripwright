# Tripwright

A simple AI travel planner. The Flask backend sends your trip requirements to a
local Ollama model and streams back a structured day-by-day itinerary, which the
frontend renders as a timeline. No cloud AI APIs are involved.

## Run it

```bash
ollama pull qwen2.5:3b         # or any model you prefer
ollama serve                   # skip if Ollama is already running

python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
OLLAMA_MODEL=qwen2.5:3b python app.py
```

Open http://127.0.0.1:8000. The pill in the top right shows whether Ollama is
reachable and the model is installed.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `OLLAMA_HOST` | `http://localhost:11434` | Where Ollama is running |
| `OLLAMA_MODEL` | `qwen2.5:3b` | Model used for planning |
| `MAX_DAYS` | `10` | Longest trip allowed |
| `RATE_LIMIT_PER_MIN` | `6` | Plan requests per IP per minute |
| `REQUEST_TIMEOUT` | `300` | Seconds to wait for model output |
| `NUM_CTX` / `NUM_PREDICT` | `8192` / `6000` | Context window and max output tokens |
| `TRUST_PROXY` | `0` | Set to `1` behind a reverse proxy |

## Deploy

Production server (streaming needs threads, so use the gthread worker):

```bash
gunicorn -k gthread --threads 8 -w 2 --timeout 600 -b 0.0.0.0:8000 app:app
```

Docker (Ollama on the host machine):

```bash
docker build -t tripwright .
docker run -p 8000:8000 --add-host=host.docker.internal:host-gateway \
  -e OLLAMA_HOST=http://host.docker.internal:11434 tripwright
```

Behind nginx, disable response buffering for `/api/plan`
(`proxy_buffering off;`, `proxy_read_timeout 600s;`) and set `TRUST_PROXY=1`.

## API

- `GET /api/health` returns `{ok, model, model_available, max_days}`.
- `POST /api/plan` takes `destination`, `days`, `travelers`, `month`, `budget`
  (`budget|mid-range|luxury`), `pace` (`relaxed|balanced|packed`), `currency`,
  `interests[]`, `notes` and streams newline-delimited JSON: `{"t": "<token>"}`
  chunks, then `{"done": true}` or `{"error": "<message>"}`.
