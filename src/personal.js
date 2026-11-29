// Personal connections: Gmail, Google Calendar and Google Tasks (one Google sign-in),
// Apple Calendar and Reminders (EventKit, through the clawd-eventkit helper), and Discord (a bot).
// Each piece turns into Claude tools; calendar and task tools merge Google and Apple.
const { execFile, execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = process.env.CLAWD_GOOGLE_TOKEN || "https://oauth2.googleapis.com/token";
const GOOGLE_API = process.env.CLAWD_GOOGLE_API || "https://www.googleapis.com";
const DISCORD_API = process.env.CLAWD_DISCORD_API || "https://discord.com/api/v10";

const GOOGLE_SCOPES = {
  gmail: ["https://www.googleapis.com/auth/gmail.readonly"],
  calendar: ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.calendarlist.readonly"],
  tasks: ["https://www.googleapis.com/auth/tasks"],
};

// ---------------------------------------------------------------- dates

const TZ = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// "2026-12-01" (all day), "2026-12-01T15:00" (local time) or a full ISO time with an offset.
function parseWhen(s) {
  if (s == null || s === "") return null;
  const str = String(s).trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (day) return { date: new Date(+day[1], +day[2] - 1, +day[3]), allDay: true };
  const d = new Date(str);
  if (isNaN(d)) throw new Error(`I couldn't read the time "${str}". Use YYYY-MM-DD or YYYY-MM-DDTHH:MM.`);
  return { date: d, allDay: false };
}

function pad(n) {
  return String(n).padStart(2, "0");
}
function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// Local time with its UTC offset, e.g. 2026-12-01T15:00:00-05:00 (what Google wants).
function isoLocal(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
function human(ms, allDay) {
  const d = new Date(ms);
  const date = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  return allDay ? `${date} (all day)` : `${date} ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}
function nowLine() {
  return `Now: ${new Date().toLocaleString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })} (${TZ()})`;
}

// ---------------------------------------------------------------- Google

/** Signs in with Google in the browser (desktop OAuth with PKCE and a loopback redirect). */
function googleSignIn({ clientId, clientSecret, services, openUrl, timeoutMs = 5 * 60 * 1000 }) {
  const scopes = ["openid", "email", ...services.flatMap((s) => GOOGLE_SCOPES[s] || [])];
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      err ? reject(err) : resolve(val);
    };
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/") return res.writeHead(404).end();
      const page = (title, text) =>
        res
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,sans-serif;text-align:center;padding:60px;background:#faf9f5;color:#3d3929"><h2>${title}</h2><p>${text}</p></body>`);
      if (url.searchParams.get("state") !== state) return page("Something went wrong", "This sign-in link is out of date. Try again from Clawd's companion.");
      const err = url.searchParams.get("error");
      if (err) {
        page("Not connected", "Google sign-in was cancelled. You can close this tab.");
        return finish(new Error(err === "access_denied" ? "Google sign-in was cancelled." : `Google: ${err}`));
      }
      try {
        const tok = await tokenRequest({
          code: url.searchParams.get("code"),
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        });
        if (!tok.refresh_token) throw new Error("Google didn't return a refresh token. Remove Clawd from your Google account's third-party access and try again.");
        const who = await googleFetch(tok.access_token, "/oauth2/v3/userinfo").catch(() => ({}));
        const granted = new Set(String(tok.scope || "").split(" "));
        const ok = services.filter((s) => GOOGLE_SCOPES[s].every((sc) => granted.has(sc)));
        page("Clawd is connected ✓", "You can close this tab and go back to Clawd.");
        finish(null, { refreshToken: tok.refresh_token, email: who.email || null, services: ok });
      } catch (e) {
        page("Not connected", e.message);
        finish(e);
      }
    });
    let redirectUri;
    const timer = setTimeout(() => finish(new Error("Google sign-in timed out. Try again.")), timeoutMs);
    server.on("error", (e) => finish(e));
    server.listen(0, "127.0.0.1", () => {
      redirectUri = `http://127.0.0.1:${server.address().port}`;
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: scopes.join(" "),
        code_challenge: challenge,
        code_challenge_method: "S256",
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      });
      openUrl(`${GOOGLE_AUTH}?${q}`);
    });
  });
}

async function tokenRequest(params) {
  const res = await fetch(GOOGLE_TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data.error;
    throw new Error(
      e === "invalid_grant" ? "Google sign-in expired or was removed. Sign in with Google again in the companion." :
      e === "invalid_client" ? "Google didn't accept the client ID or secret. Check them in the companion." :
      `Google sign-in failed: ${data.error_description || e || res.status}`
    );
  }
  return data;
}

async function googleFetch(accessToken, pathname, { method = "GET", query, body } = {}) {
  const url = new URL(GOOGLE_API + pathname);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && (data.error.message || data.error)) || res.status;
    if (res.status === 403 && /has not been used|is disabled/i.test(String(msg))) {
      throw new Error(`Google: that API is turned off in your Google Cloud project. Enable it there and try again. (${msg})`);
    }
    throw Object.assign(new Error(`Google: ${msg}`), { status: res.status });
  }
  return data;
}

class Google {
  constructor({ clientId, clientSecret, refreshToken, services }) {
    Object.assign(this, { clientId, clientSecret, refreshToken, services: new Set(services || []) });
    this.access = null;
    this.expires = 0;
  }

  async token() {
    if (this.access && Date.now() < this.expires - 60000) return this.access;
    const t = await tokenRequest({ client_id: this.clientId, client_secret: this.clientSecret, refresh_token: this.refreshToken, grant_type: "refresh_token" });
    this.access = t.access_token;
    this.expires = Date.now() + (t.expires_in || 3600) * 1000;
    return this.access;
  }

  async get(p, opts) {
    return googleFetch(await this.token(), p, opts);
  }

  // ---- Gmail
  async gmailSearch(query, max = 10) {
    const list = await this.get("/gmail/v1/users/me/messages", { query: { q: query || "in:inbox", maxResults: Math.min(max, 25) } });
    const ids = (list.messages || []).map((m) => m.id);
    const msgs = await Promise.all(ids.map((id) => this.get(`/gmail/v1/users/me/messages/${id}`, { query: { format: "metadata" } }).catch(() => null)));
    return msgs.filter(Boolean).map((m) => {
      const h = (n) => (((m.payload && m.payload.headers) || []).find((x) => x.name.toLowerCase() === n) || {}).value || "";
      return {
        id: m.id,
        from: h("from"),
        subject: h("subject") || "(no subject)",
        date: h("date"),
        labels: (m.labelIds || []).filter((l) => ["UNREAD", "IMPORTANT", "STARRED"].includes(l) || l.startsWith("CATEGORY_")),
        snippet: decodeEntities(m.snippet || ""),
      };
    });
  }

  async gmailRead(id) {
    const m = await this.get(`/gmail/v1/users/me/messages/${encodeURIComponent(id)}`, { query: { format: "full" } });
    const headers = (m.payload && m.payload.headers) || [];
    const h = (n) => (headers.find((x) => x.name.toLowerCase() === n) || {}).value || "";
    let text = "";
    let html = "";
    const walk = (p) => {
      if (!p) return;
      const data = p.body && p.body.data ? Buffer.from(p.body.data, "base64url").toString("utf8") : "";
      if (p.mimeType === "text/plain" && data) text += data + "\n";
      else if (p.mimeType === "text/html" && data) html += data;
      (p.parts || []).forEach(walk);
    };
    walk(m.payload);
    if (!text.trim() && html) text = htmlToText(html);
    return { from: h("from"), to: h("to"), subject: h("subject"), date: h("date"), text: text.trim(), link: `https://mail.google.com/mail/u/0/#all/${m.threadId || m.id}` };
  }

  // ---- Calendar
  async calendars() {
    if (this._cals && Date.now() - this._calsAt < 10 * 60000) return this._cals;
    const d = await this.get("/calendar/v3/users/me/calendarList", { query: { maxResults: 100 } });
    this._cals = (d.items || []).filter((c) => c.selected !== false || c.primary).map((c) => ({ id: c.id, title: c.summaryOverride || c.summary, primary: !!c.primary, writable: ["owner", "writer"].includes(c.accessRole) }));
    this._calsAt = Date.now();
    return this._cals;
  }

  async events(from, to, query) {
    const cals = await this.calendars();
    const lists = await Promise.all(
      cals.map((c) =>
        this.get(`/calendar/v3/calendars/${encodeURIComponent(c.id)}/events`, {
          query: { timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: true, orderBy: "startTime", maxResults: 100, q: query || undefined },
        })
          .then((d) => (d.items || []).map((e) => ({ e, cal: c.title })))
          .catch(() => [])
      )
    );
    return lists.flat().filter(({ e }) => e.status !== "cancelled").map(({ e, cal }) => {
      const allDay = !!(e.start && e.start.date);
      const start = allDay ? parseWhen(e.start.date).date.getTime() : new Date(e.start.dateTime).getTime();
      const end = e.end ? (e.end.date ? parseWhen(e.end.date).date.getTime() : new Date(e.end.dateTime).getTime()) : start;
      return { source: "google", id: `${e.id}`, title: e.summary || "(no title)", start, end, allDay, location: e.location || "", notes: (e.description || "").slice(0, 300), calendar: cal, link: e.htmlLink };
    });
  }

  async addEvent({ title, start, end, allDay, location, notes, calendar }) {
    const cals = await this.calendars();
    const want = calendar && cals.find((c) => c.writable && c.title.toLowerCase() === calendar.toLowerCase());
    const cal = want || cals.find((c) => c.primary) || { id: "primary", title: "your calendar" };
    const body = {
      summary: title,
      location: location || undefined,
      description: notes || undefined,
      start: allDay ? { date: ymd(start) } : { dateTime: isoLocal(start), timeZone: TZ() },
      end: allDay ? { date: ymd(end) } : { dateTime: isoLocal(end), timeZone: TZ() },
    };
    const e = await this.get(`/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events`, { method: "POST", body });
    return { calendar: cal.title, link: e.htmlLink };
  }

  // ---- Tasks
  async taskLists() {
    const d = await this.get("/tasks/v1/users/@me/lists", { query: { maxResults: 100 } });
    return (d.items || []).map((l) => ({ id: l.id, title: l.title }));
  }

  async tasks(includeCompleted) {
    const lists = await this.taskLists();
    const all = await Promise.all(
      lists.map((l) =>
        this.get(`/tasks/v1/lists/${encodeURIComponent(l.id)}/tasks`, { query: { showCompleted: !!includeCompleted, showHidden: !!includeCompleted, maxResults: 100 } })
          .then((d) => (d.items || []).map((t) => ({ t, l })))
          .catch(() => [])
      )
    );
    return all.flat().filter(({ t }) => t.title).map(({ t, l }) => ({
      source: "google",
      id: `${l.id}/${t.id}`,
      title: t.title,
      // Google Tasks keeps only the day; it's stored as midnight UTC.
      due: t.due ? new Date(t.due.slice(0, 10) + "T09:00:00").getTime() : null,
      dueHasTime: false,
      notes: (t.notes || "").slice(0, 300),
      list: l.title,
      completed: t.status === "completed",
    }));
  }

  async addTask({ title, due, notes, list }) {
    const lists = await this.taskLists();
    const l = (list && lists.find((x) => x.title.toLowerCase() === list.toLowerCase())) || lists[0];
    if (!l) throw new Error("You don't have a Google Tasks list yet.");
    await this.get(`/tasks/v1/lists/${encodeURIComponent(l.id)}/tasks`, { method: "POST", body: { title, notes: notes || undefined, due: due ? `${ymd(due)}T00:00:00.000Z` : undefined } });
    return { list: l.title };
  }

  async completeTask(id) {
    const [list, task] = String(id).split("/");
    if (!list || !task) throw new Error("That isn't a Google Tasks id.");
    const t = await this.get(`/tasks/v1/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(task)}`, { method: "PATCH", body: { status: "completed" } });
    return { title: t.title };
  }
}

function decodeEntities(s) {
  return s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
}
function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n");
}

// ---------------------------------------------------------------- Apple (EventKit helper)

function helperPath() {
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, "clawd-eventkit"),
    path.join(__dirname, "..", "build", "clawd-eventkit"),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  // Running from source without a build: compile it once (needs the Xcode command line tools).
  const src = path.join(__dirname, "..", "native", "eventkit.swift");
  const out = path.join(__dirname, "..", "build", "clawd-eventkit");
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync("swiftc", ["-O", src, "-o", out], { timeout: 180000, stdio: "ignore" });
    return out;
  } catch {
    throw new Error("Apple Calendar and Reminders need the helper built by `npm run build-app` (or the Xcode command line tools).");
  }
}

function eventkit(cmd, input = {}) {
  return new Promise((resolve, reject) => {
    let bin;
    try {
      bin = helperPath();
    } catch (e) {
      return reject(e);
    }
    // The first use waits for the user to answer macOS's permission prompt, so allow time.
    execFile(bin, [cmd, JSON.stringify(input)], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      let data;
      try {
        data = JSON.parse(stdout);
      } catch {
        return reject(new Error(err ? `Apple Calendar helper failed: ${err.message}` : "Apple Calendar helper returned nothing."));
      }
      if (data.error) return reject(new Error(data.error));
      resolve(data);
    });
  });
}

const Apple = {
  status: () => eventkit("status"),
  request: (what) => eventkit("request", { what }),
  async events(from, to) {
    const d = await eventkit("events", { from, to });
    return d.events.map((e) => ({ source: "apple", ...e }));
  },
  async addEvent({ title, start, end, allDay, location, notes, calendar }) {
    // EventKit's all-day end is the last day itself, not the morning after.
    const last = allDay ? end.getTime() - 1000 : end.getTime();
    return eventkit("add-event", { title, start: start.getTime(), end: last, allDay, location, notes, calendar });
  },
  async reminders(includeCompleted) {
    const d = await eventkit("reminders", { includeCompleted: !!includeCompleted });
    return d.reminders.map((r) => ({ source: "apple", ...r }));
  },
  addReminder: ({ title, due, dueHasTime, notes, list }) => eventkit("add-reminder", { title, due: due ? due.getTime() : null, dueHasTime, notes, list }),
  completeReminder: (id) => eventkit("complete-reminder", { id }),
};

// ---------------------------------------------------------------- Discord (bot)

// Channels whose names suggest they carry the news.
const IMPORTANT_CHANNEL = /announce|news|update|important|release|changelog|patch|event|alert|info|notice|welcome|rules|general/i;

async function discordCall(token, p, query) {
  const url = new URL(DISCORD_API + p);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined) url.searchParams.set(k, String(v));
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bot ${token}`, "User-Agent": "DiscordBot (https://github.com/Theodoreei/Clawd-Buddy, 1.0)" } });
    if (res.status === 429) {
      const d = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.min(5000, (d.retry_after || 1) * 1000)));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("Discord didn't accept the bot token. Reconnect Discord in the companion.");
    if (res.status === 403) throw Object.assign(new Error("Clawd's bot can't see that channel. Give it the View Channel and Read Message History permissions."), { status: 403 });
    if (!res.ok) throw new Error(`Discord: ${data.message || res.status}`);
    return data;
  }
  throw new Error("Discord is rate limiting Clawd; try again in a moment.");
}

function discordWho(token) {
  return discordCall(token, "/users/@me");
}

class Discord {
  constructor(token) {
    this.token = token;
  }

  call(p, q) {
    return discordCall(this.token, p, q);
  }

  async servers() {
    const g = await this.call("/users/@me/guilds", { limit: 200 });
    return g.map((s) => ({ id: s.id, name: s.name }));
  }

  async findServer(name) {
    const list = await this.servers();
    if (!list.length) throw new Error("Clawd's Discord bot isn't in any servers yet. Invite it from the companion.");
    const n = String(name || "").toLowerCase();
    const s = list.find((x) => x.id === name) || list.find((x) => x.name.toLowerCase() === n) || list.find((x) => x.name.toLowerCase().includes(n));
    if (!s) throw new Error(`Clawd's bot isn't in a server called "${name}". It's in: ${list.map((x) => x.name).join(", ")}.`);
    return s;
  }

  async channels(serverId) {
    const ch = await this.call(`/guilds/${serverId}/channels`);
    // 0 text, 5 announcement, 15 forum
    return ch.filter((c) => c.type === 0 || c.type === 5).sort((a, b) => (a.position || 0) - (b.position || 0));
  }

  async messages(channelId, limit = 30, sinceMs) {
    const msgs = await this.call(`/channels/${channelId}/messages`, { limit: Math.min(limit, 100) });
    return msgs
      .filter((m) => !sinceMs || new Date(m.timestamp).getTime() >= sinceMs)
      .reverse()
      .map((m) => {
        const extra = [
          ...(m.embeds || []).map((e) => [e.title, e.description].filter(Boolean).join(": ")),
          ...(m.attachments || []).map((a) => `[file ${a.filename}]`),
        ].filter(Boolean);
        return {
          at: new Date(m.timestamp).getTime(),
          from: (m.author && (m.author.global_name || m.author.username)) || "someone",
          text: [m.content, ...extra].filter(Boolean).join("\n").slice(0, 1500),
          pinned: m.pinned,
          mentionsEveryone: m.mention_everyone,
        };
      })
      .filter((m) => m.text);
  }

  // The news from a server: announcement channels and ones named like news/updates.
  async updates(serverName, hours = 48) {
    const s = await this.findServer(serverName);
    const all = await this.channels(s.id);
    let important = all.filter((c) => c.type === 5 || IMPORTANT_CHANNEL.test(c.name));
    if (!important.length) important = all.slice(0, 3);
    important = important.slice(0, 8);
    const since = Date.now() - hours * 3600 * 1000;
    const out = [];
    const blocked = [];
    for (const c of important) {
      try {
        const msgs = await this.messages(c.id, 40, since);
        if (msgs.length) out.push({ channel: c.name, announcement: c.type === 5, msgs });
      } catch (e) {
        if (e.status === 403) blocked.push(c.name);
        else throw e;
      }
    }
    const others = all.filter((c) => !important.includes(c)).map((c) => c.name);
    return { server: s.name, out, blocked, others, hours };
  }
}

// ---------------------------------------------------------------- tools

function tool(name, description, properties, required = []) {
  return { name, description, input_schema: { type: "object", properties, required, additionalProperties: false }, eager_input_streaming: true };
}
const WHEN = "Local time as YYYY-MM-DDTHH:MM, or YYYY-MM-DD for a whole day.";

/**
 * Which tools to offer, given what's connected.
 * cfg: {google: Google|null (with .services), apple: {calendar, reminders}, discord: Discord|null}
 */
function personalTools(cfg) {
  const out = [];
  const g = cfg.google;
  const calSources = [g && g.services.has("calendar") && "google", cfg.apple.calendar && "apple"].filter(Boolean);
  const taskSources = [g && g.services.has("tasks") && "google", cfg.apple.reminders && "apple"].filter(Boolean);
  if (g && g.services.has("gmail")) {
    out.push(
      tool(
        "gmail_search",
        "Search the user's Gmail (read-only). Use Gmail search syntax, e.g. `is:important newer_than:3d`, `is:unread category:primary`, `subject:meeting`, `from:boss@work.com`, `meeting OR standup newer_than:7d`. Returns sender, subject, date, labels and a snippet for each email. To find important email, try `is:important is:unread` or `category:primary newer_than:2d`.",
        { query: { type: "string" }, max: { type: "integer", minimum: 1, maximum: 25 } },
        ["query"]
      ),
      tool("gmail_read", "Read one email's full text by the id from gmail_search.", { id: { type: "string" } }, ["id"])
    );
  }
  if (calSources.length) {
    out.push(
      tool(
        "calendar_events",
        `List the user's calendar events (${calSources.join(" and ")} calendars merged). Defaults to the next 7 days.`,
        {
          from: { type: "string", description: WHEN + " Defaults to now." },
          days: { type: "integer", minimum: 1, maximum: 60, description: "How many days from `from`. Default 7." },
          query: { type: "string", description: "Only events whose title, place or notes contain this." },
        }
      ),
      tool(
        "calendar_add_event",
        `Add an event to the user's calendar (the user approves it first). Calendars: ${calSources.join(", ")}.`,
        {
          title: { type: "string" },
          start: { type: "string", description: WHEN },
          end: { type: "string", description: WHEN + " Defaults to 1 hour after start (or the same day for all-day)." },
          location: { type: "string" },
          notes: { type: "string" },
          calendar: { type: "string", enum: calSources, description: `Which calendar service. Default ${calSources[0]}.` },
          calendar_name: { type: "string", description: "A specific calendar by name, e.g. Work. Optional." },
        },
        ["title", "start"]
      )
    );
  }
  if (taskSources.length) {
    const names = taskSources.map((s) => (s === "google" ? "Google Tasks" : "Apple Reminders")).join(" and ");
    out.push(
      tool("tasks_list", `List the user's to-dos from ${names}, with due dates, soonest first.`, { include_completed: { type: "boolean" } }),
      tool(
        "tasks_add",
        `Add a to-do or reminder (the user approves it first). Services: ${taskSources.join(", ")} (google = Google Tasks, apple = Apple Reminders; Apple reminders can ring at a time, Google Tasks only keep the day).`,
        {
          title: { type: "string" },
          due: { type: "string", description: WHEN + " Optional." },
          notes: { type: "string" },
          service: { type: "string", enum: taskSources, description: `Default ${taskSources[0]}.` },
          list: { type: "string", description: "A list by name. Optional." },
        },
        ["title"]
      ),
      tool("tasks_complete", "Mark a to-do as done, by the source and id from tasks_list (the user approves it first).", { service: { type: "string", enum: taskSources }, id: { type: "string" }, title: { type: "string", description: "The to-do's title, to show the user." } }, ["service", "id"])
    );
  }
  if (cfg.discord) {
    out.push(
      tool("discord_servers", "List the Discord servers Clawd's bot is in.", {}),
      tool(
        "discord_updates",
        "Get the recent news from a Discord server: messages from its announcement channels and channels named like news, updates, events or general. Summarize what matters for the user. Also lists the server's other channels so you can read one with discord_read_channel.",
        { server: { type: "string", description: "Server name (or part of it)." }, hours: { type: "integer", minimum: 1, maximum: 720, description: "How far back. Default 48." } },
        ["server"]
      ),
      tool(
        "discord_read_channel",
        "Read recent messages from one channel of a Discord server.",
        { server: { type: "string" }, channel: { type: "string", description: "Channel name, without #." }, limit: { type: "integer", minimum: 1, maximum: 100 } },
        ["server", "channel"]
      )
    );
  }
  return out;
}

const PERSONAL_TOOL_NAMES = new Set(["gmail_search", "gmail_read", "calendar_events", "calendar_add_event", "tasks_list", "tasks_add", "tasks_complete", "discord_servers", "discord_updates", "discord_read_channel"]);

// What a tool is, for the animation and the little chip under the bubble.
function describePersonalTool(name, input = {}) {
  switch (name) {
    case "gmail_search": return { anim: "new-mail", chip: "gmail", detail: `search "${input.query || ""}"` };
    case "gmail_read": return { anim: "reading", chip: "gmail", detail: "read an email" };
    case "calendar_events": return { anim: "scheduled-task", chip: "calendar", detail: input.query ? `events "${input.query}"` : "upcoming events" };
    case "calendar_add_event": return { anim: "scheduled-task", chip: "calendar", detail: `add "${input.title || ""}"` };
    case "tasks_list": return { anim: "todo-list", chip: "tasks", detail: "to-dos" };
    case "tasks_add": return { anim: "todo-list", chip: "tasks", detail: `add "${input.title || ""}"` };
    case "tasks_complete": return { anim: "todo-list", chip: "tasks", detail: "mark done" };
    case "discord_servers": return { anim: "search", chip: "discord", detail: "servers" };
    case "discord_updates": return { anim: "reading", chip: "discord", detail: `updates in ${input.server || ""}` };
    case "discord_read_channel": return { anim: "reading", chip: "discord", detail: `#${input.channel || ""}` };
  }
  return { anim: "tools", chip: "app", detail: name };
}

// Changes need the user's OK; returns the text for the Allow / Deny bubble, or null for reads.
function approvalFor(name, input) {
  if (name === "calendar_add_event") {
    const s = parseWhen(input.start);
    const where = input.calendar_name || (input.calendar === "apple" ? "Apple Calendar" : input.calendar === "google" ? "Google Calendar" : "your calendar");
    return `Add to ${where}:\n${input.title}\n${human(s.date.getTime(), s.allDay)}${input.location ? `\n${input.location}` : ""}`;
  }
  if (name === "tasks_add") {
    const d = input.due ? parseWhen(input.due) : null;
    return `Add a to-do${input.service === "apple" ? " in Reminders" : input.service === "google" ? " in Google Tasks" : ""}:\n${input.title}${d ? `\nDue ${human(d.date.getTime(), d.allDay)}` : ""}`;
  }
  if (name === "tasks_complete") return `Mark this to-do done?\n${input.title || input.id}`;
  return null;
}

async function upcoming(cfg, from, to, query) {
  const lists = [];
  const errors = [];
  if (cfg.google && cfg.google.services.has("calendar")) lists.push(cfg.google.events(from, to, query).catch((e) => (errors.push(`Google Calendar: ${e.message}`), [])));
  if (cfg.apple.calendar) lists.push(Apple.events(from, to).catch((e) => (errors.push(`Apple Calendar: ${e.message}`), [])));
  let events = (await Promise.all(lists)).flat();
  if (query) {
    const q = query.toLowerCase();
    events = events.filter((e) => `${e.title} ${e.location} ${e.notes}`.toLowerCase().includes(q));
  }
  // The same event can be in both (a Google calendar added to Apple Calendar): keep one.
  const seen = new Set();
  events = events.filter((e) => {
    const k = `${e.title.toLowerCase()}|${e.start}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { events: events.sort((a, b) => a.start - b.start), errors };
}

async function todos(cfg, includeCompleted) {
  const lists = [];
  const errors = [];
  if (cfg.google && cfg.google.services.has("tasks")) lists.push(cfg.google.tasks(includeCompleted).catch((e) => (errors.push(`Google Tasks: ${e.message}`), [])));
  if (cfg.apple.reminders) lists.push(Apple.reminders(includeCompleted).catch((e) => (errors.push(`Apple Reminders: ${e.message}`), [])));
  const items = (await Promise.all(lists)).flat();
  items.sort((a, b) => (a.due || Infinity) - (b.due || Infinity));
  return { items, errors };
}

/** Runs one personal tool; returns the text for Claude. */
async function runPersonalTool(cfg, name, input) {
  const g = cfg.google;
  if (name === "gmail_search") {
    const list = await g.gmailSearch(input.query, input.max || 10);
    if (!list.length) return `No emails match "${input.query}".`;
    return list.map((m) => `id ${m.id} · ${m.date}\nFrom: ${m.from}\nSubject: ${m.subject}${m.labels.length ? `\nLabels: ${m.labels.join(", ")}` : ""}\n${m.snippet}`).join("\n\n");
  }
  if (name === "gmail_read") {
    const m = await g.gmailRead(input.id);
    const body = m.text.length > 8000 ? m.text.slice(0, 8000) + "\n…" : m.text;
    return `From: ${m.from}\nTo: ${m.to}\nDate: ${m.date}\nSubject: ${m.subject}\nOpen: ${m.link}\n\n${body || "(no text)"}`;
  }
  if (name === "calendar_events") {
    const start = input.from ? parseWhen(input.from).date : new Date();
    const to = new Date(start.getTime() + (input.days || 7) * 86400000);
    const { events, errors } = await upcoming(cfg, start.getTime(), to.getTime(), input.query);
    const lines = events.slice(0, 80).map((e) => `- ${human(e.start, e.allDay)}${e.allDay ? "" : `–${new Date(e.end).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`}: ${e.title}${e.location ? ` @ ${e.location}` : ""} [${e.source} · ${e.calendar}]${e.notes ? `\n  ${e.notes.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
    return [nowLine(), lines.length ? lines.join("\n") : "No events in that time.", ...errors.map((x) => `(${x})`)].join("\n");
  }
  if (name === "calendar_add_event") {
    const s = parseWhen(input.start);
    const e = input.end ? parseWhen(input.end) : null;
    const end = e ? e.date : new Date(s.date.getTime() + (s.allDay ? 86400000 : 3600000));
    const which = input.calendar || (g && g.services.has("calendar") ? "google" : "apple");
    const args = { title: input.title, start: s.date, end: s.allDay && e ? new Date(end.getTime() + 86400000) : end, allDay: s.allDay, location: input.location, notes: input.notes, calendar: input.calendar_name };
    const r = which === "google" ? await g.addEvent(args) : await Apple.addEvent(args);
    return `Added "${input.title}" on ${human(s.date.getTime(), s.allDay)} to ${r.calendar} (${which}).${r.link ? ` ${r.link}` : ""}`;
  }
  if (name === "tasks_list") {
    const { items, errors } = await todos(cfg, input.include_completed);
    const lines = items.slice(0, 100).map((t) => `- [${t.source} id ${t.id}] ${t.completed ? "✓ " : ""}${t.title}${t.due ? ` (due ${human(t.due, !t.dueHasTime)})` : ""} · ${t.list}${t.notes ? `\n  ${t.notes.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
    return [nowLine(), lines.length ? lines.join("\n") : "No to-dos.", ...errors.map((x) => `(${x})`)].join("\n");
  }
  if (name === "tasks_add") {
    const d = input.due ? parseWhen(input.due) : null;
    const which = input.service || (g && g.services.has("tasks") ? "google" : "apple");
    const r = which === "google"
      ? await g.addTask({ title: input.title, due: d && d.date, notes: input.notes, list: input.list })
      : await Apple.addReminder({ title: input.title, due: d && d.date, dueHasTime: d ? !d.allDay : false, notes: input.notes, list: input.list });
    return `Added "${input.title}" to ${r.list} (${which === "google" ? "Google Tasks" : "Reminders"}).`;
  }
  if (name === "tasks_complete") {
    if (input.service === "google") await g.completeTask(input.id);
    else await Apple.completeReminder(input.id);
    return "Marked done.";
  }
  const d = cfg.discord;
  if (name === "discord_servers") {
    const list = await d.servers();
    return list.length ? list.map((s) => `- ${s.name}`).join("\n") : "Clawd's bot isn't in any servers yet.";
  }
  if (name === "discord_updates") {
    const u = await d.updates(input.server, input.hours || 48);
    const parts = [`Server: ${u.server} (last ${u.hours} hours)`];
    for (const c of u.out) {
      parts.push(`\n#${c.channel}${c.announcement ? " (announcements)" : ""}`);
      for (const m of c.msgs) parts.push(`- ${human(m.at)} ${m.from}${m.pinned ? " [pinned]" : ""}${m.mentionsEveryone ? " [@everyone]" : ""}: ${m.text.replace(/\n+/g, " / ")}`);
    }
    if (!u.out.length) parts.push("Nothing new in its announcement or news channels in that time.");
    if (u.blocked.length) parts.push(`\nThe bot can't read: ${u.blocked.map((x) => "#" + x).join(", ")}.`);
    if (u.others.length) parts.push(`\nOther channels: ${u.others.slice(0, 40).map((x) => "#" + x).join(", ")}`);
    const out = parts.join("\n");
    return out.length > 20000 ? out.slice(0, 20000) + "\n…" : out;
  }
  if (name === "discord_read_channel") {
    const s = await d.findServer(input.server);
    const want = input.channel.replace(/^#/, "").toLowerCase();
    const ch = (await d.channels(s.id)).find((c) => c.name.toLowerCase() === want || c.id === input.channel);
    if (!ch) throw new Error(`No channel #${want} in ${s.name}.`);
    const msgs = await d.messages(ch.id, input.limit || 30);
    return `#${ch.name} in ${s.name}:\n` + (msgs.map((m) => `- ${human(m.at)} ${m.from}: ${m.text.replace(/\n+/g, " / ")}`).join("\n") || "(no messages)");
  }
  throw new Error(`Unknown tool ${name}`);
}

// ---------------------------------------------------------------- reminders watcher

const EVENT_LEAD_MS = 15 * 60 * 1000;

/**
 * Finds things worth a nudge: events starting in the next 15 minutes, to-dos due within the
 * next 10 minutes, and now and then (about once an hour) something due today or overdue.
 */
class ReminderWatcher {
  constructor({ cfg, state, random = Math.random }) {
    this.cfg = cfg;
    this.state = state; // persisted: {told: {key: dayString}}
    this.random = random;
  }

  async poll() {
    const now = Date.now();
    const today = ymd(new Date());
    const told = this.state.told || {};
    for (const [k, day] of Object.entries(told)) if (day !== today && !k.startsWith("event:")) delete told[k];
    for (const [k, at] of Object.entries(told)) if (k.startsWith("event:") && Number(at) < now - 86400000) delete told[k];
    const found = [];
    const { events } = await upcoming(this.cfg, now - 2 * 60000, now + EVENT_LEAD_MS + 60000);
    for (const e of events) {
      if (e.allDay) continue;
      const key = `event:${e.source}:${e.id}:${e.start}`;
      if (told[key] || e.start - now > EVENT_LEAD_MS) continue;
      told[key] = now;
      found.push({ key, kind: "event", title: e.title, when: e.start, where: e.location, cal: `${e.source === "google" ? "Google" : "Apple"} Calendar`, link: e.link || null, text: e.notes || "" });
    }
    const { items } = await todos(this.cfg, false);
    const dueSoon = items.filter((t) => t.due && t.dueHasTime && t.due - now <= 10 * 60000 && t.due - now > -5 * 60000 && !told[`due:${t.source}:${t.id}`]);
    for (const t of dueSoon) {
      told[`due:${t.source}:${t.id}`] = today;
      found.push({ key: t.id, kind: "due", title: t.title, when: t.due, cal: t.source === "google" ? "Google Tasks" : "Reminders", text: t.notes || "" });
    }
    // A random nudge, about once an hour (checked every 5 minutes).
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    const pending = items.filter((t) => t.due && t.due <= endOfToday.getTime() && !told[`nudge:${t.source}:${t.id}`] && !told[`due:${t.source}:${t.id}`]);
    if (!found.length && pending.length && this.random() < 1 / 12) {
      const t = pending[Math.floor(this.random() * pending.length)];
      told[`nudge:${t.source}:${t.id}`] = today;
      const overdue = t.dueHasTime ? t.due < now - 3600000 : ymd(new Date(t.due)) < today;
      found.push({ key: t.id, kind: overdue ? "overdue" : "today", title: t.title, when: t.due, cal: t.source === "google" ? "Google Tasks" : "Reminders", text: t.notes || "" });
    }
    this.state.told = told;
    return found;
  }
}

function describeReminder(it) {
  const when = human(it.when, it.kind !== "event" && it.kind !== "due");
  if (it.kind === "event") return `Event starting ${when}: "${it.title}"${it.where ? ` at ${it.where}` : ""} (${it.cal})`;
  if (it.kind === "due") return `Due ${when}: "${it.title}" (${it.cal})`;
  if (it.kind === "overdue") return `Overdue since ${when}: "${it.title}" (${it.cal})`;
  return `Due today: "${it.title}" (${it.cal})`;
}

module.exports = {
  GOOGLE_SCOPES,
  googleSignIn,
  Google,
  Apple,
  Discord,
  discordWho,
  personalTools,
  PERSONAL_TOOL_NAMES,
  describePersonalTool,
  approvalFor,
  runPersonalTool,
  ReminderWatcher,
  describeReminder,
  parseWhen,
  isoLocal,
};
