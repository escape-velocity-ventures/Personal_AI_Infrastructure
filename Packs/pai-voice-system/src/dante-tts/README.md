# Dante TTS Gateway

HTTP endpoint that accepts text and speaks it over the Dante audio network via plato's Dante USB I/O Module.

## API

### `POST /speak` — Immediate playback (blocks until done)
```bash
curl -X POST http://plato:8770/speak \
  -H "Content-Type: application/json" \
  -d '{"text": "Alert: worker3 disk pressure critical", "agent": "tinkerbelle"}'
```

### `POST /speak/queue` — Queued playback (non-blocking, sequential)
```bash
curl -X POST http://plato:8770/speak/queue \
  -H "Content-Type: application/json" \
  -d '{"text": "Good morning", "agent": "aurelia", "priority": 5}'
```

### `GET /health` — Health check
### `GET /status` — Queue status and current playback
### `GET /voices` — Available voices
### `DELETE /speak/queue` — Clear the queue

## Request Body

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `text` | string | yes | — | Text to speak (max 5000 chars) |
| `voice` | string | no | Aurelia's voice | ElevenLabs voice ID |
| `model` | string | no | `eleven_multilingual_v2` | ElevenLabs model |
| `agent` | string | no | — | Calling agent name (for logging) |
| `priority` | number | no | 0 | Queue priority (higher = sooner) |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DANTE_TTS_PORT` | `8770` | Listen port |
| `ELEVENLABS_API_KEY` | — | Required |
| `DEFAULT_VOICE_ID` | `odyUrTN5HMVKujvVAgWW` | Default voice |
| `TTS_MODEL` | `eleven_multilingual_v2` | ElevenLabs model |
| `DANTE_TTS_TOKEN` | — | Optional bearer token auth |

## Setup

```bash
# Run directly
ELEVENLABS_API_KEY=... bun run server.ts

# Install as LaunchAgent
# Edit the plist to set ELEVENLABS_API_KEY, then:
cp com.aurelia.dante-tts.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.aurelia.dante-tts.plist
```

## Usage from TinkerBelle (in-cluster)

TinkerBelle agents can speak on the Dante network by POSTing to this endpoint.
The endpoint must be reachable from the cluster (via Tailscale at `100.86.134.85:8770`
or via Cloudflare Tunnel).

```typescript
await fetch("http://100.86.134.85:8770/speak/queue", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    text: "Critical alert: etcd latency exceeding threshold on worker1",
    agent: "tinkerbelle",
    priority: 10,
  }),
});
```
