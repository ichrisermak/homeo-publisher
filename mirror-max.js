/**
 * Зеркало Telegram → MAX, отдельно от автопостинга.
 * Берёт новые посты канала через бота зеркала и ставит их в MAX. Больше ничего не публикует.
 *
 * Правила:
 *  - посты с датой раньше SINCE не переносятся, только отмечаются в журнале;
 *  - пост, который уже есть в журнале «Зеркало TG→Max», второй раз не отправляется;
 *  - журнал не читается – ничего не отправляем, посты ждут в очереди Telegram (до 24 часов);
 *  - если неясно, дошло ли сообщение до MAX, повтора нет, в журнале ⚠️.
 */
const { createSign } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TG_API = process.env.TG_API || "https://api.telegram.org";
const MAX_HOSTS = (process.env.MAX_API || "https://platform-api2.max.ru,https://platform-api.max.ru").split(",");
const SHEETS_API = process.env.SHEETS_API || "https://sheets.googleapis.com";
const SINCE = process.env.TEST_SINCE || "2026-12-24T00:00:00+03:00"; // дата старта, значение MIRROR_SINCE в mirror.yml не используется
const LOG_SHEET = "Зеркало TG→Max";
const TG_FILE_LIMIT = 20 * 1024 * 1024; // больше Telegram ботам не отдаёт
const MAX_TEXT = 4000;
const ALBUM_WAIT = 60; // сек: свежий альбом ждёт следующего запуска, чтобы пришёл целиком
const GIVE_UP = 20 * 3600; // сек: дольше не повторяем, Telegram скоро удалит пост из очереди

function settings() {
  let projects = [];
  try { projects = JSON.parse(process.env.PROJECTS || "[]"); } catch { throw new Error("секрет PROJECTS – неверный JSON"); }
  if (!Array.isArray(projects)) projects = [projects];
  const p = projects.find((x) => x && x.id === (process.env.ONLY_PROJECT || "homeo"));
  const get = (k) => String((p && p.env && p.env[k]) ?? process.env[k] ?? "").trim();
  const s = {};
  for (const k of ["TG_MIRROR_BOT_TOKEN", "TG_CHANNEL_ID", "MAX_TOKEN", "MAX_CHANNEL_ID", "SPREADSHEET_ID", "GOOGLE_CREDENTIALS"]) {
    s[k] = get(k);
    if (!s[k]) throw new Error(`нет настройки ${k}`);
  }
  s.since = Date.parse(SINCE) / 1000;
  if (!s.since) throw new Error("неверная дата SINCE");
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const moscowNow = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const short = (e) => String((e && e.message) || e).slice(0, 180);

// ─── Telegram ───────────────────────────────────────────────────────────────
async function tg(s, method, params = {}) {
  const res = await fetch(`${TG_API}/bot${s.TG_MIRROR_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
  return data.result;
}

/** Видно ли боту канал: пишем в журнал запуска, на перенос не влияет */
async function checkBot(s) {
  try {
    const me = await tg(s, "getMe"), hook = await tg(s, "getWebhookInfo");
    console.log(`[бот] @${me.username}, вебхук ${hook.url ? "ЕСТЬ" : "нет"}, в очереди ${hook.pending_update_count}, виды: ${(hook.allowed_updates || ["все"]).join(",")}`);
    const chat = await tg(s, "getChat", { chat_id: s.TG_CHANNEL_ID });
    const m = await tg(s, "getChatMember", { chat_id: s.TG_CHANNEL_ID, user_id: me.id });
    console.log(`[бот] канал @${chat.username || "без имени"}, роль бота: ${m.status}`);
  } catch (e) { console.log(`[бот] ⚠️ проверка: ${short(e)}`); }
}

async function download(s, fileId, kind) {
  const f = await tg(s, "getFile", { file_id: fileId });
  const res = await fetch(`${TG_API}/file/bot${s.TG_MIRROR_BOT_TOKEN}/${f.file_path}`);
  if (!res.ok) throw new Error(`Telegram не отдал файл (${res.status})`);
  const ext = path.extname(f.file_path || "").toLowerCase();
  return { kind, ext, buf: Buffer.from(await res.arrayBuffer()) };
}

/** Голосовое Telegram (ogg) → mp3, этот формат MAX принимает точно */
function toMp3(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  try {
    const src = path.join(dir, "in.ogg"), dst = path.join(dir, "out.mp3");
    fs.writeFileSync(src, buf);
    const convert = () => execFileSync("ffmpeg", ["-v", "error", "-i", src, "-vn", "-b:a", "128k", dst], { timeout: 180e3 });
    try { convert(); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      execFileSync("sudo", ["sh", "-c", "apt-get update -qq && apt-get install -y -qq ffmpeg"], { stdio: "ignore", timeout: 300e3 });
      convert();
    }
    return fs.readFileSync(dst);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const ours = (s, chat) => !!chat && (s.TG_CHANNEL_ID.startsWith("@")
  ? `@${chat.username || ""}`.toLowerCase() === s.TG_CHANNEL_ID.toLowerCase()
  : String(chat.id) === s.TG_CHANNEL_ID);

// ─── Разметка ───────────────────────────────────────────────────────────────
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const TAGS = { bold: "b", italic: "i", underline: "u", strikethrough: "s", code: "code", pre: "pre" };

/** Кусок текста [from, to) с разметкой Telegram → HTML с правильно закрытыми тегами */
function toHtml(text, entities = [], from = 0, to = text.length) {
  const list = entities.filter((e) => TAGS[e.type] || e.type === "text_link");
  const cuts = new Set([from, to]);
  for (const e of list) for (const x of [e.offset, e.offset + e.length]) if (x > from && x < to) cuts.add(x);
  const points = [...cuts].sort((a, b) => a - b);
  let out = "";
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i], b = points[i + 1];
    const on = list.filter((e) => e.offset <= a && e.offset + e.length >= b);
    out += on.map((e) => (e.type === "text_link" ? `<a href="${esc(e.url)}">` : `<${TAGS[e.type]}>`)).join("")
      + esc(text.slice(a, b))
      + on.reverse().map((e) => (e.type === "text_link" ? "</a>" : `</${TAGS[e.type]}>`)).join("");
  }
  return out;
}

/** Делит длинный текст по абзацам, каждая часть вместе с разметкой не длиннее лимита */
function split(text, entities = [], limit = MAX_TEXT) {
  const parts = [];
  let from = 0;
  while (from < text.length) {
    let to = text.length;
    while (toHtml(text, entities, from, to).length > limit) {
      const max = Math.min(to - 1, from + limit);
      let cut = -1;
      for (const sep of ["\n\n", "\n", " "]) { cut = text.lastIndexOf(sep, max - 1); if (cut > from) break; }
      to = cut > from ? cut : max;
    }
    const html = toHtml(text, entities, from, to).trim();
    if (html) parts.push(html);
    from = to;
    while (from < text.length && /\s/.test(text[from])) from++;
  }
  return parts;
}

// ─── «Богатые» посты Telegram (rich_message): блоки → текст, разметка, файлы ─
const MARK = { bold: "bold", italic: "italic", underline: "underline", strikethrough: "strikethrough", code: "code" };
const SILENT = new Set(["divider", "anchor", "thinking"]);

function fromRich(msg) {
  const out = { text: "", entities: [], wanted: [], odd: [] };
  const mark = (type, extra, fn) => {
    const offset = out.text.length; fn();
    if (out.text.length > offset) out.entities.push({ type, offset, length: out.text.length - offset, ...extra });
  };
  const gap = (sep) => { if (out.text) out.text = out.text.replace(/\n+$/, "") + sep; };
  const rich = (t) => {
    if (t == null) return;
    if (typeof t === "string") { out.text += t; return; }
    if (Array.isArray(t)) { t.forEach(rich); return; }
    if (MARK[t.type]) mark(MARK[t.type], {}, () => rich(t.text));
    else if (t.type === "url") mark("text_link", { url: t.url }, () => rich(t.text));
    else if (t.type === "custom_emoji") out.text += t.alternative_text || "";
    else if (t.type === "mathematical_expression") out.text += t.expression || "";
    else if (t.type === "button") button(t.button);
    else rich(t.text);
  };
  const button = (b) => { if (b && b.url) mark("text_link", { url: b.url }, () => rich(b.text)); };
  const caption = (c) => { if (c && c.text && c.text.length !== 0) { gap("\n\n"); rich(c.text); } };
  const block = (b, sep) => {
    const files = { photo: () => ({ f: b.photo[b.photo.length - 1], kind: "image" }), video: () => ({ f: b.video, kind: "video" }),
      audio: () => ({ f: b.audio, kind: "audio" }), voice_note: () => ({ f: b.voice_note, kind: "audio", voice: true }) };
    if (files[b.type]) { out.wanted.push(files[b.type]()); caption(b.caption); return; }
    if (b.type === "slideshow" || b.type === "collage") { b.blocks.forEach((x) => block(x, sep)); caption(b.caption); return; }
    if (b.type === "list") { b.items.forEach((it, i) => { gap(i ? "\n" : sep); out.text += `${it.label || "•"} `; it.blocks.forEach((x, j) => block(x, j ? "\n" : "")); }); return; }
    if (b.type === "blockquote" || b.type === "expandable_blockquote") { b.blocks.forEach((x) => block(x, sep)); if (b.credit) { gap("\n"); rich(b.credit); } return; }
    if (b.type === "details") { gap(sep); mark("bold", {}, () => rich(b.summary)); b.blocks.forEach((x) => block(x, "\n\n")); return; }
    if (b.type === "table") { b.cells.forEach((row, i) => { gap(i ? "\n" : sep); row.forEach((c, j) => { if (j) out.text += " | "; rich(c.text); }); }); return; }
    if (b.type === "buttons") { gap(sep); b.buttons.forEach((x, i) => { if (i) out.text += " | "; button(x); }); return; }
    if (b.type === "mathematical_expression") { gap(sep); out.text += b.expression; return; }
    if (["paragraph", "heading", "pre", "footer", "pullquote"].includes(b.type)) {
      if (sep) gap(sep);
      if (b.type === "heading") mark("bold", {}, () => rich(b.text)); else rich(b.text);
      if (b.credit) { out.text += "\n"; rich(b.credit); }
      return;
    }
    if (!SILENT.has(b.type)) out.odd.push(b.type);
  };
  (msg.blocks || []).forEach((b) => block(b, "\n\n"));
  // gap() подрезает хвостовые переносы, поэтому разметка не должна выходить за текст
  out.entities = out.entities.filter((e) => e.offset < out.text.length);
  return out;
}

// ─── MAX ────────────────────────────────────────────────────────────────────
let maxHost = null;
async function connectMax(s) {
  for (const host of MAX_HOSTS) {
    try {
      const res = await fetch(`${host}/me`, { headers: { Authorization: s.MAX_TOKEN } });
      if (res.ok) { maxHost = host; return; }
      console.log(`[MAX] ${host}: ответ ${res.status}`);
    } catch (e) { console.log(`[MAX] ${host} недоступен: ${(e.cause && e.cause.code) || "сеть"}`); }
  }
  throw new Error("MAX недоступен или ключ не подходит");
}

async function upload(s, media) {
  const init = await fetch(`${maxHost}/uploads?type=${media.kind}`, { method: "POST", headers: { Authorization: s.MAX_TOKEN } });
  if (!init.ok) throw new Error(`MAX, подготовка загрузки ${media.kind}: ${init.status}`);
  const { url, token } = await init.json();
  const type = { image: "image/jpeg", video: "video/mp4", audio: "audio/mpeg" }[media.kind];
  const ext = media.ext || { image: ".jpg", video: ".mp4", audio: ".mp3" }[media.kind];
  const form = new FormData();
  form.append("data", new Blob([media.buf], { type }), `${media.kind === "audio" ? "podcast" : media.kind}${ext}`);
  const up = await fetch(url, { method: "POST", body: form });
  const raw = await up.text();
  if (!up.ok) throw new Error(`MAX, загрузка ${media.kind}: ${up.status}`);
  let data = {};
  try { data = JSON.parse(raw); } catch { /* для видео и аудио ответ бывает не JSON */ }
  const payload = media.kind === "image" ? data : { token: token || data.token };
  if (!payload || !Object.values(payload)[0]) throw new Error(`MAX не вернул ключ файла (${media.kind})`);
  return { type: media.kind, payload };
}

/** e.sure = true, если MAX точно НЕ принял сообщение */
async function send(s, body) {
  for (let attempt = 1; ; attempt++) {
    let res, raw;
    try {
      res = await fetch(`${maxHost}/messages?chat_id=${encodeURIComponent(s.MAX_CHANNEL_ID)}`, {
        method: "POST", headers: { Authorization: s.MAX_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      raw = await res.text();
    } catch { throw Object.assign(new Error("связь с MAX оборвалась при отправке"), { sure: false }); }
    if (res.ok) { await sleep(600); return; } // не чаще двух сообщений в секунду
    if ((/not[._]ready/i.test(raw) || res.status === 429) && attempt < 9) { await sleep(Number(process.env.RETRY_MS || 2000) * attempt); continue; }
    let d = {};
    try { d = JSON.parse(raw); } catch { /* не JSON */ }
    throw Object.assign(new Error(`MAX ${res.status} ${d.code || ""} ${d.message || ""}`.trim()),
      { sure: res.status < 500, status: res.status });
  }
}

/** Отправляет пост. progress.sent – сколько сообщений уже точно ушло */
async function publish(s, text, entities, medias, progress) {
  const files = [];
  for (const m of medias) files.push({ kind: m.kind, att: await upload(s, m) });
  const audio = files.filter((f) => f.kind === "audio").map((f) => f.att);
  const other = files.filter((f) => f.kind !== "audio").map((f) => f.att);
  const post = async (html, attachments) => {
    await send(s, { ...(html && { text: html, format: "html" }), ...(attachments.length && { attachments }) });
    progress.sent++;
  };

  const whole = text ? toHtml(text, entities) : "";
  // Лимит MAX – 4000 знаков; считается ли разметка, не описано: сначала пробуем целиком, при отказе делим
  let parts = !text ? [""] : text.length <= MAX_TEXT ? [whole] : split(text, entities);
  const first = async () => {
    try { await post(parts[0], [...other, ...audio]); return; } catch (e) {
      if (!e.sure || e.status !== 400) throw e;
      if (whole.length > MAX_TEXT && parts.length === 1) { parts = split(text, entities); return first(); }
      if (!audio.length || (!text && !other.length)) throw e;
    }
    // MAX не принял аудио вместе с текстом: текст отдельно, аудио следом
    await post(parts[0], other);
    for (const a of audio) await post("", [a]);
  };
  await first();
  for (const part of parts.slice(1)) await post(part, []);
}

// ─── Журнал в Google Таблице ────────────────────────────────────────────────
let gToken = null;
async function google(s, method, tail, body) {
  if (!gToken) {
    const c = JSON.parse(s.GOOGLE_CREDENTIALS);
    const uri = process.env.GOOGLE_TOKEN_URI || "https://oauth2.googleapis.com/token";
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: c.client_email, scope: "https://www.googleapis.com/auth/spreadsheets", aud: uri, iat: now, exp: now + 3600 })}`;
    const jwt = `${head}.${createSign("RSA-SHA256").update(head).sign(c.private_key, "base64url")}`;
    const res = await fetch(uri, { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }) });
    if (!res.ok) throw new Error(`Google не дал доступ к таблице (${res.status})`);
    gToken = (await res.json()).access_token;
  }
  const res = await fetch(`${SHEETS_API}/v4/spreadsheets/${s.SPREADSHEET_ID}/values/${encodeURIComponent(`${LOG_SHEET}!A:D`)}${tail}`, {
    method, headers: { Authorization: `Bearer ${gToken}`, "Content-Type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`журнал зеркала: ответ ${res.status}`);
  return res.json();
}
const readLog = async (s) => new Map(((await google(s, "GET", "")).values || []).slice(1).map((r) => [r[1], String(r[3] || "")]));
async function writeLog(s, link, text, status) {
  console.log(`[Зеркало] ${link}: ${status}`);
  const row = { values: [[moscowNow(), link, text.slice(0, 80), status]] };
  for (let i = 0; i < 3; i++) {
    try { await google(s, "POST", ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS", row); return; }
    catch (e) { console.log(`[журнал] ${short(e)}`); await sleep(1500); }
  }
}

// ─── Один пост ──────────────────────────────────────────────────────────────
/** true – пост закрыт, его можно убрать из очереди; false – оставить до следующего запуска */
async function handle(s, group, log) {
  const first = group[0];
  const main = group.find((p) => p.text || p.caption) || first;
  const rich = first.rich_message ? fromRich(first.rich_message) : null;
  const text = rich ? rich.text : main.text || main.caption || "";
  const entities = rich ? rich.entities : main.entities || main.caption_entities || [];
  const link = first.chat.username ? `https://t.me/${first.chat.username}/${first.message_id}` : `id ${first.message_id}`;
  const before = log.get(link) || "";
  if (before && !before.startsWith("❌")) { console.log(`[Зеркало] ${link}: уже в журнале`); return true; }
  if (first.date < s.since) { await writeLog(s, link, text, "⏭ до запуска зеркала, не переносилось"); return true; }

  const now = Date.now() / 1000;
  if (first.media_group_id && now - Math.max(...group.map((p) => p.date)) < ALBUM_WAIT) return false;

  const wanted = rich ? rich.wanted : [];
  if (rich && rich.odd.length) { await writeLog(s, link, text, `⛔ не умею переносить: ${rich.odd.join(", ")}. Поставьте пост вручную`); return true; }
  for (const p of rich ? [] : group) {
    if (p.photo) wanted.push({ f: p.photo[p.photo.length - 1], kind: "image" });
    else if (p.video) wanted.push({ f: p.video, kind: "video" });
    else if (p.video_note) wanted.push({ f: p.video_note, kind: "video" });
    else if (p.voice) wanted.push({ f: p.voice, kind: "audio", voice: true });
    else if (p.audio) wanted.push({ f: p.audio, kind: "audio" });
    else if (p.poll) { await writeLog(s, link, text, "⏭ пропущено: опрос"); return true; }
    else if (p.document || p.animation) { await writeLog(s, link, text, "⏭ пропущено: файл, поставьте вручную"); return true; }
  }
  if (!text && !wanted.length) {
    const service = Object.keys(first).some((k) => /^(pinned_message|new_chat_|delete_chat_|channel_chat_|message_auto_delete|video_chat_|boost_|giveaway|chat_background|migrate_)/.test(k));
    await writeLog(s, link, "", service ? "⏭ пропущено: служебное" : "⛔ незнакомый вид поста, поставьте вручную");
    return true;
  }
  if (wanted.length > 12) { await writeLog(s, link, text, "⛔ больше 12 файлов, MAX не примет, поставьте вручную"); return true; }
  if (wanted.some((w) => w.f.file_size > TG_FILE_LIMIT)) {
    await writeLog(s, link, text, "⛔ файл > 20 МБ, поставьте пост в MAX вручную");
    return true;
  }

  const progress = { sent: 0 };
  try {
    const medias = [];
    for (const w of wanted) {
      const m = await download(s, w.f.file_id, w.kind);
      if (w.voice) { m.buf = toMp3(m.buf); m.ext = ".mp3"; }
      medias.push(m);
    }
    await publish(s, text, entities, medias, progress);
    await writeLog(s, link, text, "✅");
    return true;
  } catch (e) {
    if (progress.sent) { await writeLog(s, link, text, `⚠️ ушла только часть поста, проверьте MAX: ${short(e)}`); return true; }
    if (e.sure === false) { await writeLog(s, link, text, `⚠️ неясно, вышел ли пост, проверьте MAX: ${short(e)}`); return true; }
    if (now - first.date > GIVE_UP) { await writeLog(s, link, text, `⛔ не перенесено, поставьте вручную: ${short(e)}`); return true; }
    if (!before) await writeLog(s, link, text, `❌ повторю при следующем запуске: ${short(e)}`);
    else console.log(`[Зеркало] ${link}: снова ошибка, ${short(e)}`);
    return false;
  }
}

// ─── Запуск ─────────────────────────────────────────────────────────────────
async function main() {
  const s = settings();
  await connectMax(s);
  await checkBot(s);
  const log = await readLog(s);
  console.log(`[Зеркало] MAX отвечает, журнал читается (${log.size} записей). Переносим посты с ${SINCE}`);

  for (let round = 0; round < 10; round++) {
    const updates = await tg(s, "getUpdates", { timeout: 0, limit: 100, allowed_updates: ["channel_post"] });
    if (!updates.length) { console.log("[Зеркало] новых постов нет"); return; }

    const groups = [], albums = new Map();
    for (const u of updates) {
      const p = u.channel_post;
      if (!p || !ours(s, p.chat)) { groups.push({ ids: [u.update_id], posts: null }); continue; }
      let g = p.media_group_id && albums.get(p.media_group_id);
      if (!g) { g = { ids: [], posts: [] }; groups.push(g); if (p.media_group_id) albums.set(p.media_group_id, g); }
      g.ids.push(u.update_id); g.posts.push(p);
    }
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (g.posts) {
        g.posts.sort((a, b) => a.message_id - b.message_id);
        if (!(await handle(s, g.posts, log))) { console.log("[Зеркало] остальное – при следующем запуске"); return; }
      }
      // Убираем из очереди только закрытые посты
      const rest = groups.slice(i + 1).flatMap((x) => x.ids);
      await tg(s, "getUpdates", { offset: rest.length ? Math.min(...rest) : Math.max(...updates.map((u) => u.update_id)) + 1, timeout: 0, limit: 1, allowed_updates: ["channel_post"] });
    }
  }
}

if (require.main === module) main().catch((e) => { console.error(`[Зеркало] ❌ ${short(e)}`); process.exit(1); });
module.exports = { toHtml, split, fromRich };
