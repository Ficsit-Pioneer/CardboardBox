// CardboardBox Hub
//
// Every CardboardBox server connects OUT to this Worker over a WebSocket (/agent), so no port
// forwarding is needed. The admin panel (public/) connects to /admin with the ADMIN_KEY secret.
// One Durable Object ("Hub") holds all connections and passes messages between them.
//
// Agent -> hub:  hello {secret,name,version} | status {s} | console {lines} | result {req,ok,msg}
// Hub -> agent:  welcome {admins,watched} | admins {n} | watch {on} | cmd {req,action,text}
// Admin -> hub:  auth {key} | watch {id} | cmd {id,req,action,text} | forget {id}
// Hub -> admin:  ready {weakKey} | denied {msg} | instances {list} | status {id,s,at} | online {id,name} |
//                offline {id} | console {id,lines} | result {id,req,ok,msg} | forgotten {id}

import { DurableObject } from "cloudflare:workers";

const MAX_MESSAGE = 256 * 1024;   // bigger messages are ignored
const MAX_INSTANCES = 100;        // stops strangers filling the list
const ACTIONS = new Set(["start", "stop", "restart", "console", "backup", "check"]);
const ID_RE = /^[0-9a-f-]{32,36}$/;

// The hub's address is public (it's in cardboardbox.json), so anyone can connect. These limits keep
// strangers from filling the server list, guessing the admin password or tying up connections.
const LOGIN_TIMEOUT_MS = 15 * 1000;          // a connection must log in this quickly
const MAX_PENDING = 50;                      // connections that haven't logged in yet, in total
const MAX_SOCKETS_PER_IP = 20;
const NEW_SERVERS_PER_IP_PER_DAY = 5;
const LOGIN_FAILS_ALLOWED = 10;              // wrong admin passwords per address...
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000; // ...within 15 minutes, then locked for 15 minutes
const MESSAGES_PER_10S = 100;                // a CardboardBox normally sends well under 40
const STALE_MS = 30 * 24 * 3600 * 1000;      // offline this long: may make room for a new server
const DAY_MS = 24 * 3600 * 1000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/agent" || url.pathname === "/admin") {
      if (request.headers.get("Upgrade") !== "websocket")
        return new Response("Expected a WebSocket connection.", { status: 426 });
      // Browsers always say which site opened a WebSocket: only this panel may open /admin.
      const origin = request.headers.get("Origin");
      if (url.pathname === "/admin" && origin && hostOf(origin) !== url.host)
        return new Response("Forbidden", { status: 403 });
      return env.HUB.getByName("hub").fetch(request);
    }
    if (url.pathname === "/health")
      return Response.json({ ok: true, passwordSet: Boolean(env.ADMIN_KEY) });
    return new Response("Not found", { status: 404 });
  },
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        status TEXT
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS login_failures (
        ip TEXT PRIMARY KEY,
        fails INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        locked_until INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS registrations (ip TEXT NOT NULL, at INTEGER NOT NULL)`);
      ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS registrations_ip ON registrations (ip, at)`);
    });
    // Keep-alive pings are answered without waking the Durable Object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    const now = Date.now();

    this.closeLateLogins(now);
    const pending = this.ctx.getWebSockets().filter(w => !(w.deserializeAttachment() || {}).authed).length;
    if (pending >= MAX_PENDING) return new Response("Busy - try again in a minute.", { status: 503 });
    if (this.ctx.getWebSockets("ip:" + ip).length >= MAX_SOCKETS_PER_IP)
      return new Response("Too many connections from this address.", { status: 429 });

    let tags, att;
    if (url.pathname === "/agent") {
      const id = (url.searchParams.get("id") || "").toLowerCase();
      if (!ID_RE.test(id)) return new Response("Bad instance id", { status: 400 });
      tags = ["agent", "id:" + id, "ip:" + ip];
      att = { role: "agent", id, ip, authed: false, opened: now };
    } else {
      tags = ["admin", "ip:" + ip];
      att = { role: "admin", ip, authed: false, opened: now, watch: null };
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, tags);
    server.serializeAttachment(att);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + LOGIN_TIMEOUT_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Closes connections that didn't log in in time, and tidies old records. Repeats while any are waiting.
  async alarm() {
    const now = Date.now();
    this.closeLateLogins(now);
    this.ctx.storage.sql.exec("DELETE FROM login_failures WHERE locked_until < ? AND first_at < ?", now, now - LOGIN_FAIL_WINDOW_MS);
    this.ctx.storage.sql.exec("DELETE FROM registrations WHERE at < ?", now - DAY_MS);
    if (this.ctx.getWebSockets().some(w => !(w.deserializeAttachment() || {}).authed))
      await this.ctx.storage.setAlarm(now + 5000);
  }

  closeLateLogins(now) {
    for (const w of this.ctx.getWebSockets()) {
      const a = w.deserializeAttachment() || {};
      if (!a.authed && now - (a.opened || 0) > LOGIN_TIMEOUT_MS) { try { w.close(4008, "login timeout"); } catch { } }
    }
  }

  async webSocketMessage(ws, raw) {
    if (tooFast(ws)) { try { ws.close(4008, "too many messages"); } catch { } return; }
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.t !== "string") return;

    const att = ws.deserializeAttachment() || {};
    if (att.role === "agent") return this.fromAgent(ws, att, msg);
    if (att.role === "admin") return this.fromAdmin(ws, att, msg);
  }

  async webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment() || {};
    try { ws.close(code, reason); } catch { /* already closed */ }
    this.afterDisconnect(ws, att);
  }

  async webSocketError(ws) {
    this.afterDisconnect(ws, ws.deserializeAttachment() || {});
  }

  // ------------------------------------------------------------------ agents (CardboardBox servers)

  async fromAgent(ws, att, msg) {
    if (!att.authed) {
      if (msg.t !== "hello" || typeof msg.secret !== "string" || msg.secret.length < 16) return ws.close(4001, "hello expected");
      const name = text(msg.name, 60) || "CardboardBox";
      const hash = await sha256(msg.secret);
      const now = Date.now();
      const row = this.ctx.storage.sql.exec("SELECT secret_hash FROM instances WHERE id = ?", att.id).toArray()[0];
      if (row) {
        if (!safeEqual(row.secret_hash, hash)) return ws.close(4003, "wrong secret for this id");
        this.ctx.storage.sql.exec("UPDATE instances SET name = ?, last_seen = ? WHERE id = ?", name, now, att.id);
      } else {
        const recent = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM registrations WHERE ip = ? AND at > ?", att.ip, now - DAY_MS).one().n;
        if (recent >= NEW_SERVERS_PER_IP_PER_DAY) return ws.close(4029, "too many new servers from this address");
        const count = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM instances").one().n;
        if (count >= MAX_INSTANCES) {
          // Make room by dropping the server that has been offline longest, if that's over a month.
          const online = new Set(this.onlineIds());
          const stale = this.ctx.storage.sql.exec("SELECT id FROM instances WHERE last_seen < ? ORDER BY last_seen LIMIT 5", now - STALE_MS)
            .toArray().find(r => !online.has(r.id));
          if (!stale) return ws.close(4029, "hub is full");
          this.ctx.storage.sql.exec("DELETE FROM instances WHERE id = ?", stale.id);
          this.toAdmins({ t: "forgotten", id: stale.id });
        }
        this.ctx.storage.sql.exec(
          "INSERT INTO instances (id, secret_hash, name, first_seen, last_seen, status) VALUES (?, ?, ?, ?, ?, NULL)",
          att.id, hash, name, now, now);
        this.ctx.storage.sql.exec("INSERT INTO registrations (ip, at) VALUES (?, ?)", att.ip, now);
      }

      // Only one live connection per server: drop an older one.
      for (const other of this.ctx.getWebSockets("id:" + att.id))
        if (other !== ws) { try { other.close(4000, "replaced"); } catch { } }

      att.authed = true;
      att.name = name;
      ws.serializeAttachment(att);
      send(ws, { t: "welcome", admins: this.admins().length, watched: this.isWatched(att.id) });
      this.toAdmins({ t: "online", id: att.id, name, version: text(msg.version, 20) });
      return;
    }

    const now = Date.now();
    switch (msg.t) {
      case "status": {
        const s = cleanStatus(msg.s);
        if (!s) return;
        this.ctx.storage.sql.exec("UPDATE instances SET status = ?, last_seen = ? WHERE id = ?", JSON.stringify(s), now, att.id);
        this.toAdmins({ t: "status", id: att.id, s, at: now });
        break;
      }
      case "console": {
        if (!Array.isArray(msg.lines)) return;
        const lines = msg.lines.slice(-500).map(l => text(l, 2000, true));
        for (const a of this.admins()) if ((a.deserializeAttachment() || {}).watch === att.id) send(a, { t: "console", id: att.id, lines });
        break;
      }
      case "result":
        this.toAdmins({ t: "result", id: att.id, req: text(msg.req, 40), ok: Boolean(msg.ok), msg: text(msg.msg, 2000) });
        break;
    }
  }

  // ------------------------------------------------------------------ admins (the panel)

  async fromAdmin(ws, att, msg) {
    if (!att.authed) {
      const key = this.env.ADMIN_KEY;
      if (msg.t !== "auth" || typeof msg.key !== "string") return ws.close(4001, "auth expected");
      if (!key) { send(ws, { t: "denied", msg: "No admin password is set yet. Run: npx wrangler secret put ADMIN_KEY" }); return ws.close(4003, "no password"); }
      const now = Date.now();
      const lock = this.ctx.storage.sql.exec("SELECT fails, first_at, locked_until FROM login_failures WHERE ip = ?", att.ip).toArray()[0];
      if (lock && lock.locked_until > now) {
        send(ws, { t: "denied", msg: "Too many wrong passwords from this network. Try again in " + Math.ceil((lock.locked_until - now) / 60000) + " minutes." });
        return ws.close(4029, "locked");
      }
      if (!safeEqual(await sha256(msg.key), await sha256(key))) {
        // Count the guess before waiting, so guesses sent side by side are all counted.
        const fresh = !lock || now - lock.first_at > LOGIN_FAIL_WINDOW_MS;
        const fails = fresh ? 1 : lock.fails + 1;
        this.ctx.storage.sql.exec(
          "INSERT INTO login_failures (ip, fails, first_at, locked_until) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (ip) DO UPDATE SET fails = excluded.fails, first_at = excluded.first_at, locked_until = excluded.locked_until",
          att.ip, fails, fresh ? now : lock.first_at, fails >= LOGIN_FAILS_ALLOWED ? now + LOGIN_FAIL_WINDOW_MS : 0);
        await new Promise(r => setTimeout(r, 1000)); // slow down guessing
        send(ws, { t: "denied", msg: "Wrong password." });
        return ws.close(4003, "wrong password");
      }
      this.ctx.storage.sql.exec("DELETE FROM login_failures WHERE ip = ?", att.ip);
      att.authed = true;
      ws.serializeAttachment(att);
      send(ws, { t: "ready", weakKey: key.length < 16 });
      send(ws, { t: "instances", list: this.list() });
      this.toAgents({ t: "admins", n: this.admins().length });
      return;
    }

    switch (msg.t) {
      case "watch": {
        const before = att.watch;
        att.watch = typeof msg.id === "string" && ID_RE.test(msg.id) ? msg.id : null;
        ws.serializeAttachment(att);
        if (before && before !== att.watch && !this.isWatched(before)) this.toAgent(before, { t: "watch", on: false });
        if (att.watch) this.toAgent(att.watch, { t: "watch", on: true });
        break;
      }
      case "cmd": {
        const req = text(msg.req, 40);
        if (typeof msg.id !== "string" || !ID_RE.test(msg.id) || !ACTIONS.has(msg.action))
          return send(ws, { t: "result", id: text(msg.id, 40), req, ok: false, msg: "Unknown action." });
        const delivered = this.toAgent(msg.id, { t: "cmd", req, action: msg.action, text: text(msg.text, 500) });
        if (!delivered) send(ws, { t: "result", id: msg.id, req, ok: false, msg: "That server is offline." });
        break;
      }
      case "forget": {
        if (typeof msg.id !== "string" || !ID_RE.test(msg.id)) return;
        this.ctx.storage.sql.exec("DELETE FROM instances WHERE id = ?", msg.id);
        for (const a of this.ctx.getWebSockets("id:" + msg.id)) { try { a.close(4004, "forgotten by admin"); } catch { } }
        this.toAdmins({ t: "forgotten", id: msg.id });
        break;
      }
    }
  }

  // ------------------------------------------------------------------ helpers

  afterDisconnect(ws, att) {
    if (att.role === "agent" && att.authed) {
      // A replacement connection may already be live.
      const stillOnline = this.ctx.getWebSockets("id:" + att.id).some(o => o !== ws && (o.deserializeAttachment() || {}).authed);
      if (!stillOnline) {
        this.ctx.storage.sql.exec("UPDATE instances SET last_seen = ? WHERE id = ?", Date.now(), att.id);
        this.toAdmins({ t: "offline", id: att.id });
      }
    } else if (att.role === "admin" && att.authed) {
      if (att.watch && !this.isWatched(att.watch, ws)) this.toAgent(att.watch, { t: "watch", on: false });
      this.toAgents({ t: "admins", n: this.admins(ws).length });
    }
  }

  admins(except) {
    return this.ctx.getWebSockets("admin").filter(w => w !== except && (w.deserializeAttachment() || {}).authed);
  }

  agentSocket(id) {
    return this.ctx.getWebSockets("id:" + id).find(w => (w.deserializeAttachment() || {}).authed);
  }

  isWatched(id, except) {
    return this.admins(except).some(a => (a.deserializeAttachment() || {}).watch === id);
  }

  toAdmins(payload) { for (const a of this.admins()) send(a, payload); }

  toAgents(payload) {
    for (const w of this.ctx.getWebSockets("agent")) if ((w.deserializeAttachment() || {}).authed) send(w, payload);
  }

  toAgent(id, payload) {
    const w = this.agentSocket(id);
    if (!w) return false;
    send(w, payload);
    return true;
  }

  onlineIds() {
    return this.ctx.getWebSockets("agent").map(w => w.deserializeAttachment() || {}).filter(a => a.authed).map(a => a.id);
  }

  list() {
    const online = new Set(this.onlineIds());
    return this.ctx.storage.sql.exec("SELECT id, name, first_seen, last_seen, status FROM instances ORDER BY name").toArray()
      .map(r => ({ id: r.id, name: r.name, online: online.has(r.id), firstSeen: r.first_seen, lastSeen: r.last_seen, s: readStatus(r.status) }));
  }
}

const recentMessages = new WeakMap(); // ws -> { start, n }

function tooFast(ws) {
  const now = Date.now();
  let r = recentMessages.get(ws);
  if (!r || now - r.start > 10000) { r = { start: now, n: 0 }; recentMessages.set(ws, r); }
  return ++r.n > MESSAGES_PER_10S;
}

/** Keeps only the fields the panel shows, with the right types and sensible sizes. */
function cleanStatus(s) {
  if (typeof s !== "object" || s === null || Array.isArray(s)) return null;
  const str = (v, max) => typeof v === "string" ? text(v, max) : null;
  const num = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
  const where = (v) => typeof v === "object" && v !== null ? { lan: str(v.lan, 100), internet: str(v.internet, 100) } : {};
  return {
    status: str(s.status, 20),
    players: Array.isArray(s.players) ? s.players.filter(p => typeof p === "string").slice(0, 500).map(p => text(p, 32)) : [],
    maxPlayers: num(s.maxPlayers),
    cpu: num(s.cpu), sysCpu: num(s.sysCpu),
    ramMB: num(s.ramMB), ramMaxMB: num(s.ramMaxMB), sysRamUsedMB: num(s.sysRamUsedMB), sysRamTotalMB: num(s.sysRamTotalMB),
    uptimeSec: num(s.uptimeSec),
    installed: str(s.installed, 200), crossplay: s.crossplay === true,
    github: str(s.github, 300), appVersion: str(s.appVersion, 20), pc: str(s.pc, 100),
    motd: str(s.motd, 300), busy: str(s.busy, 300), lastError: str(s.lastError, 500),
    java: where(s.java), bedrock: where(s.bedrock),
  };
}

function readStatus(json) {
  if (!json) return null;
  try { return cleanStatus(JSON.parse(json)); } catch { return null; } // e.g. a row cut short by an older hub
}

function hostOf(origin) {
  try { return new URL(origin).host; } catch { return ""; }
}

function send(ws, payload) {
  try { ws.send(JSON.stringify(payload)); } catch { /* socket closing */ }
}

/** At most max characters of plain text: no control characters or text-direction tricks (tabs kept if asked). */
function text(value, max, keepTabs) {
  if (value === undefined || value === null || typeof value === "object") return "";
  return String(value).slice(0, max).replace(keepTabs ? CONTROL_EXCEPT_TAB : CONTROL, "");
}

const CONTROL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_EXCEPT_TAB = /[\u0000-\u0008\u000a-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
