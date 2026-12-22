/**
 * GET /lines — a live view of the last N lines the house voice spoke.
 * Self-contained: no external scripts, fonts or styles. Reads /lines/stream.
 */

export function linesPage(capacity: number, gatewayHost: string): string {
  const host = gatewayHost.replace(/[^a-zA-Z0-9.-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>House Voice Lines</title>
<style>
:root {
  --bg: #f6f5f1; --panel: #ffffff; --ink: #1d1d1b; --muted: #6b6a64; --rule: #e4e2da;
  --ok: #2f7d4f; --warn: #a3650a; --bad: #b3261e; --live: #2f7d4f; --idle: #9a988f;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #141413; --panel: #1d1d1b; --ink: #ecebe6; --muted: #9a988f; --rule: #2e2d2a;
    --ok: #6cc48f; --warn: #e2a64b; --bad: #f08a80; --live: #6cc48f; --idle: #6b6a64;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  background: var(--bg); color: var(--ink);
  font: 15px/1.45 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  display: flex; flex-direction: column;
}
header {
  display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap;
  padding: 14px 16px 10px; border-bottom: 1px solid var(--rule); background: var(--bg);
}
h1 { font-size: 17px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
.sub { color: var(--muted); font-size: 13px; }
.status { margin-left: auto; display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--idle); }
.dot.live { background: var(--live); box-shadow: 0 0 0 3px color-mix(in srgb, var(--live) 22%, transparent); }
main { flex: 1; overflow-y: auto; padding: 4px 0 24px; }
ol { list-style: none; margin: 0 auto; padding: 0 16px; max-width: 960px; }
li {
  display: grid; grid-template-columns: 74px 120px minmax(0, 1fr) auto; gap: 4px 14px; align-items: baseline;
  padding: 10px 0; border-bottom: 1px solid var(--rule);
}
li > * { min-width: 0; }
li.fresh { animation: fresh 1.6s ease-out; }
@keyframes fresh { from { background: color-mix(in srgb, var(--live) 14%, transparent); } to { background: transparent; } }
.time { color: var(--muted); font-variant-numeric: tabular-nums; font-size: 13px; }
.who { display: flex; flex-direction: column; min-width: 0; }
.persona { font-weight: 600; font-size: 13px; color: var(--pc); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.host { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.text { overflow-wrap: anywhere; }
.outcome { font-size: 12px; color: var(--muted); white-space: nowrap; }
.outcome.played { color: var(--ok); }
.outcome.ducked, .outcome.fallback, .outcome.queued { color: var(--warn); }
.outcome.suppressed, .outcome.dropped, .outcome.failed { color: var(--bad); }
.outcome.muted { color: var(--muted); text-decoration: line-through; }
.session { color: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mute { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
.switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; color: var(--ink); user-select: none; }
.switch input { appearance: none; width: 34px; height: 20px; border-radius: 999px; background: var(--rule); position: relative; margin: 0; cursor: pointer; transition: background .15s; }
.switch input::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--panel); box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform .15s; }
.switch input:checked { background: var(--ok); }
.switch input:checked::after { transform: translateX(14px); }
.switch input:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.switch input:disabled { opacity: .5; }
.mute select { font: inherit; font-size: 12px; color: var(--ink); background: var(--panel); border: 1px solid var(--rule); border-radius: 6px; padding: 2px 4px; }
#mutestate { color: var(--warn); }
body.muted header { background: color-mix(in srgb, var(--warn) 14%, var(--bg)); }
.outcome.speaking::before { content: ""; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--live); margin-right: 5px; vertical-align: 1px; animation: pulse 1s infinite alternate; }
@keyframes pulse { to { opacity: .25; } }
.err { grid-column: 3 / -1; color: var(--bad); font-size: 12px; }
.empty { color: var(--muted); text-align: center; padding: 48px 16px; }
#jump {
  position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
  border: 1px solid var(--rule); background: var(--panel); color: var(--ink);
  border-radius: 999px; padding: 6px 14px; font: inherit; font-size: 13px; cursor: pointer;
  box-shadow: 0 2px 10px rgba(0,0,0,.12); display: none;
}
@media (max-width: 640px) {
  li { grid-template-columns: minmax(0, 1fr) auto; }
  .time { grid-column: 2; grid-row: 1; text-align: right; }
  .who { grid-column: 1; grid-row: 1; flex-direction: row; gap: 8px; align-items: baseline; }
  .text { grid-column: 1 / -1; }
  .outcome { grid-column: 1 / -1; }
  .err { grid-column: 1 / -1; }
}
@media (prefers-reduced-motion: reduce) { li.fresh, .outcome.speaking::before { animation: none; } }
</style>
</head>
<body>
<header>
  <h1>House voice</h1>
  <span class="sub">last ${capacity} lines through ${host}</span>
  <span class="mute">
    <label class="switch"><input type="checkbox" id="speaker" role="switch" disabled aria-describedby="mutestate"><span>House speaker</span></label>
    <select id="dur" aria-label="When muting, resume playback after">
      <option value="30">mute 30 min</option>
      <option value="60" selected>mute 1 hour</option>
      <option value="120">mute 2 hours</option>
      <option value="">mute until turned back on</option>
    </select>
    <span id="mutestate" role="status"></span>
  </span>
  <span class="status"><span class="dot" id="dot"></span><span id="conn">connecting</span></span>
</header>
<main id="scroller">
  <ol id="list"></ol>
  <p class="empty" id="empty" hidden>Nothing spoken yet.</p>
</main>
<button id="jump" type="button">New lines ↓</button>
<script>
(() => {
  const CAP = ${capacity};
  const list = document.getElementById("list");
  const empty = document.getElementById("empty");
  const scroller = document.getElementById("scroller");
  const jump = document.getElementById("jump");
  const dot = document.getElementById("dot");
  const conn = document.getElementById("conn");
  const speaker = document.getElementById("speaker");
  const dur = document.getElementById("dur");
  const mutestate = document.getElementById("mutestate");
  const hm = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

  function showMute(s) {
    speaker.checked = !s.muted;
    speaker.disabled = false;
    dur.hidden = !!s.muted;
    document.body.classList.toggle("muted", !!s.muted);
    mutestate.textContent = s.muted
      ? (s.until ? "Muted, resumes " + hm.format(new Date(s.until)) : "Muted until turned back on")
      : "";
  }

  speaker.addEventListener("change", async () => {
    const muted = !speaker.checked;
    const minutes = dur.value ? Number(dur.value) : undefined;
    speaker.disabled = true;
    try {
      const r = await fetch("/mute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(minutes ? { muted, minutes } : { muted }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      showMute(await r.json());
    } catch (err) {
      speaker.checked = muted; // revert
      speaker.disabled = false;
      mutestate.textContent = "Could not change: " + err.message;
    }
  });
  const rows = new Map();

  const KNOWN = { aurelia: 38, tinkerbelle: 142, cybill: 275, grok: 210, "grok-bot": 210, benjamin: 15 };
  function hue(name) {
    if (name in KNOWN) return KNOWN[name];
    let h = 0;
    for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
  }
  const dark = () => matchMedia("(prefers-color-scheme: dark)").matches;
  function personaColor(name) {
    if (name === "unknown") return "var(--muted)";
    return "hsl(" + hue(name) + " 55% " + (dark() ? "68%" : "36%") + ")";
  }
  const fmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const day = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

  function atBottom() { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40; }
  function toBottom() { scroller.scrollTop = scroller.scrollHeight; jump.style.display = "none"; }

  function render(line, li) {
    li = li || document.createElement("li");
    li.dataset.id = line.id;
    li.replaceChildren();
    const t = new Date(line.ts);
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = fmt.format(t);
    time.title = day.format(t) + " " + t.toLocaleTimeString() + (line.endedAt ? " · finished " + new Date(line.endedAt).toLocaleTimeString() : "");
    const who = document.createElement("span");
    who.className = "who";
    const p = document.createElement("span");
    p.className = "persona";
    p.style.setProperty("--pc", personaColor(line.persona));
    p.textContent = line.persona;
    p.title = "voice: " + line.voice;
    const h = document.createElement("span");
    h.className = "host";
    h.textContent = line.host;
    h.title = line.ip + " (" + line.hostSource + ") via " + line.endpoint;
    who.append(p);
    if (line.session) {
      const s = document.createElement("span");
      s.className = "session";
      s.textContent = "#" + line.session;
      const agent = line.persona.charAt(0).toUpperCase() + line.persona.slice(1);
      s.title = 'tb-voice dispatch "' + agent + " at " + line.host + "#" + line.session + ', …"';
      who.append(s);
    }
    who.append(h);
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = line.text;
    if (line.spoken) text.title = "Spoken as: " + line.spoken;
    const o = document.createElement("span");
    o.className = "outcome " + line.outcome;
    o.textContent = line.outcome;
    li.append(time, who, text, o);
    if (line.error) {
      const e = document.createElement("span");
      e.className = "err";
      e.textContent = line.error;
      li.append(e);
    }
    return li;
  }

  function trim() {
    while (list.children.length > CAP) {
      const first = list.firstElementChild;
      rows.delete(first.dataset.id);
      first.remove();
    }
    empty.hidden = list.children.length > 0;
  }

  function add(line, fresh) {
    const stick = atBottom();
    const li = render(line);
    if (fresh) li.classList.add("fresh");
    rows.set(line.id, li);
    list.append(li);
    trim();
    if (stick) toBottom(); else if (fresh) jump.style.display = "block";
  }

  function update(line) {
    const li = rows.get(line.id);
    if (li) render(line, li); else add(line, true);
  }

  function snapshot(lines) {
    rows.clear();
    list.replaceChildren();
    for (const l of lines) add(l, false);
    trim();
    toBottom();
  }

  jump.addEventListener("click", toBottom);
  scroller.addEventListener("scroll", () => { if (atBottom()) jump.style.display = "none"; });

  function connect() {
    const es = new EventSource("/lines/stream");
    es.addEventListener("open", () => { dot.classList.add("live"); conn.textContent = "live"; });
    es.addEventListener("error", () => { dot.classList.remove("live"); conn.textContent = "reconnecting"; });
    es.addEventListener("snapshot", (e) => snapshot(JSON.parse(e.data)));
    es.addEventListener("line", (e) => add(JSON.parse(e.data), true));
    es.addEventListener("update", (e) => update(JSON.parse(e.data)));
    es.addEventListener("mute", (e) => showMute(JSON.parse(e.data)));
  }
  connect();
})();
</script>
</body>
</html>`;
}
