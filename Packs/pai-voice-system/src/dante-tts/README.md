# Dante TTS Gateway (house voice)

Plato's house TTS: accepts text over HTTP, synthesises it with the in-cluster
Qwen3-TTS engine, and plays it on the house output (the "Multichannel Out"
stack: Dante USB I/O Module + local speakers). Runs on plato as launchd job
`com.aurelia.dante-tts`, port `8770`.

Every agent's voice line in the house comes through here. Hooks on plato post
to `localhost:8770/notify`; the voice servers on other hosts
(`../VoiceServer/server.ts`, tier 1) forward to `plato.local:8770/speak`.

## Spoken-line log

Every line accepted for speech is recorded with the time, originating host,
requested persona, voice, endpoint, text and outcome.

| Route | What |
|---|---|
| `GET /lines` | Live page: the last 50 lines, updating as they're spoken |
| `GET /lines/stream` | Server-sent events: `snapshot`, then `line` / `update` |
| `GET /log` | The same lines as JSON |

Open **http://plato.lan.escape-velocity-ventures.org:8770/lines** (or
`http://plato:8770/lines`) on the home network. Both resolve to plato's IPv4
address.

Don't use `plato.local` in a browser. It resolves to an IPv6 link-local
address (`fe80::…`), which Chrome can't connect to: the page never loads.
Measured from charybdis on 2026-12-22. curl and bun's fetch do handle that
address, which is why the server-to-server forward above still works.

These three routes need no token (a browser can't send one) and are
**LAN only**: they answer only when the caller's socket address is private,
the request carries no proxy/tunnel header (`cf-connecting-ip`,
`x-forwarded-for`, `forwarded`, …), **and** the `Host` is one of this
machine's own names or addresses (`localhost`, `plato`, `plato.local`, its
FQDN, its interface IPs). The Host check refuses DNS rebinding: a page on
another site that rebinds its domain to plato's IP arrives with its own domain
in `Host`. Anything else gets 403.

- **Host** comes from the caller's socket address: loopback → this machine's
  name, otherwise reverse DNS (short name), otherwise the IP. `hostSource`
  says which.
- **Persona** is the identity the caller *asked* for (`agent`, then `persona`,
  `voice`, `voice_name`), recorded before voice mapping. The voice map falls
  back to the default voice for unknown names, so logging the resolved voice
  would mislabel them.
- **Outcome**: `queued` → `speaking` → one of `played`, `ducked` (call mic
  hot; Dante only, attenuated), `fallback` (audio-route failed, afplay worked),
  `suppressed`, `dropped` (queue cleared), `failed`.
- `/tts` (render bytes for Slack) is not logged: nothing is spoken.

Records are appended to `~/Library/Logs/dante-tts/spoken-lines.jsonl` once
final (rotated at 20 MB, one previous generation kept as `.1`). On restart the
newest 50 are reloaded so the page isn't blank.

## API

| Route | Auth | What |
|---|---|---|
| `POST /notify` | token* | PAI hook payload (`message`, `voice`/`voice_name`, `agent`); queued unless `queue: false` |
| `POST /speak` | token* | `{text, voice?, agent?}`; synthesise and play, blocks until done |
| `POST /speak/queue` | token* | `{text, voice?, agent?, priority?}`; queued, higher priority sooner |
| `DELETE /speak/queue` | token* | Clear the queue |
| `POST /tts` | token* | Return WAV bytes, no playback |
| `GET /status`, `GET /voices` | token* | Queue state, call-mic state; voice names |
| `GET /health` | none | Backend health and counters |

\* `Authorization: Bearer $DANTE_TTS_TOKEN`, compared in constant time. A
**local hook** needs no token, and that requires all of:

- a loopback socket address (not the `Host` header, which any client sets);
- no proxy/tunnel headers (cloudflared also connects from loopback);
- a `Host` that is one of this machine's own names (refuses DNS rebinding);
- **no `Origin` header**. Hooks (bun, curl) send none; every browser POST
  does, so a web page open on plato cannot use the exemption.

**Fails closed:** with no token configured, only local hooks are accepted and
every other caller gets 401. `start-with-secrets.sh` refuses to start without
a token anyway.

## Environment

| Variable | Default | |
|---|---|---|
| `DANTE_TTS_PORT` | `8770` | |
| `QWEN_TTS_URL` | `http://192.168.7.11:8889` | In-cluster Qwen3-TTS VIP |
| `DEFAULT_VOICE` | `aurelia` | |
| `DANTE_TTS_TOKEN` | — | Injected by `start-with-secrets.sh` from `tb-sec get dante`; never in the plist |
| `DANTE_OUTPUT_DEVICE` | `Dante USB I/O Module` | Plato's plist sets `Multichannel Out` |
| `DANTE_TTS_CALL_DEVICE`, `DANTE_TTS_CALL_VOLUME` | `Dante USB I/O Module`, `0.2` | Where/how loud while a call mic is hot |
| `AUDIO_ROUTE_BIN` | `./audio-route` | Built from `audio-route.swift` |
| `SPOKEN_LOG_PATH` | `~/Library/Logs/dante-tts/spoken-lines.jsonl` | |
| `SPOKEN_LOG_CAPACITY` | `50` | Lines kept for the live page |

## Install / update on plato

```bash
cd ~/EscapeVelocity/PersonalAI/PAI/Packs/pai-voice-system/src/dante-tts
swiftc -O audio-route.swift -o audio-route      # once, and after audio-route.swift changes
```

The plist's `ProgramArguments` must point at this directory's
`start-with-secrets.sh`; it passes only non-secret config. Then:

```bash
launchctl kickstart -k gui/$(id -u)/com.aurelia.dante-tts
curl -s localhost:8770/health                     # "status":"ok"
curl -s localhost:8770/log | head -c 300          # {"capacity":50,"lines":[...]}
```

## Tests

```bash
bun test ./spoken-log.test.ts
```

Runs the real server against a fake Qwen backend and a fake `audio-route`, so
no audio hardware or cluster access is needed.
