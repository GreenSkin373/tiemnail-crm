// TiệmNail CRM backend — Node >=22, zero external dependencies.
// Storage: SQLite via node:sqlite. Auth: scrypt password hash + bearer session token.
// Multi-tenant: every row carries salon_id; every query is scoped by the session's salon.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 8787;
const VERSION = "2.2.2";
// CSP tối thiểu: giao diện hiện dùng inline script/style nên chưa siết script-src/style-src
// (siết sẽ phá app); vẫn chặn nhúng iframe, object/plugin và đổi base URL.
const CSP = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Content-Security-Policy": CSP,
  "Cache-Control": "private, no-store" };
const DB_PATH = process.env.DB_PATH || (process.env.VERCEL ? "/tmp/tiemnail-demo.db" : path.join(__dirname, "tiemnail.db"));
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS salons(id TEXT PRIMARY KEY, name TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'America/Chicago', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'owner', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS services(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, name TEXT NOT NULL,
  price REAL NOT NULL, mins INTEGER NOT NULL, cycle_days INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS techs(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, name TEXT NOT NULL,
  skills TEXT NOT NULL DEFAULT '[]', split_pct INTEGER NOT NULL DEFAULT 60,
  turns_today INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'free');
CREATE TABLE IF NOT EXISTS customers(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, name TEXT NOT NULL,
  phone TEXT DEFAULT '', pref_tech_id TEXT DEFAULT '', last_visit_days INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0, spent REAL NOT NULL DEFAULT 0,
  sms_opt_in INTEGER NOT NULL DEFAULT 0, note TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS appointments(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  customer_id TEXT DEFAULT '', walkin_name TEXT DEFAULT '', service_id TEXT NOT NULL,
  tech_id TEXT DEFAULT '', when_text TEXT NOT NULL, starts_at INTEGER, ends_at INTEGER, status TEXT NOT NULL DEFAULT 'booked',
  deposit REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, customer_name TEXT NOT NULL,
  service_id TEXT NOT NULL, request_tech_id TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, customer_name TEXT NOT NULL,
  tech_id TEXT NOT NULL, service_id TEXT NOT NULL, amount REAL NOT NULL, tip REAL NOT NULL DEFAULT 0,
  pay_method TEXT NOT NULL DEFAULT 'card', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS password_resets(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS audit_log(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, user_id TEXT DEFAULT '',
  actor_name TEXT NOT NULL, action TEXT NOT NULL, detail TEXT DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, customer_id TEXT DEFAULT '',
  to_name TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL);
`);

// Migrations for databases created by v0.2
function addColumn(table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumn("salons", "timezone", "timezone TEXT NOT NULL DEFAULT 'America/Chicago'");
addColumn("appointments", "starts_at", "starts_at INTEGER");
addColumn("appointments", "ends_at", "ends_at INTEGER");
addColumn("messages", "dedupe_key", "dedupe_key TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedupe ON messages(dedupe_key) WHERE dedupe_key IS NOT NULL");
db.exec("CREATE INDEX IF NOT EXISTS idx_appt_starts ON appointments(salon_id, starts_at)");
addColumn("users", "active", "active INTEGER NOT NULL DEFAULT 1");
// v0.7: lịch sử khách thật, hủy bill, reset turn theo ngày của tiệm
addColumn("customers", "last_visit_at", "last_visit_at INTEGER");
addColumn("tickets", "customer_id", "customer_id TEXT DEFAULT ''");
addColumn("tickets", "voided_at", "voided_at TEXT");
addColumn("tickets", "void_reason", "void_reason TEXT DEFAULT ''");
addColumn("techs", "turns_date", "turns_date TEXT DEFAULT ''");
addColumn("techs", "status_since", "status_since INTEGER");
db.exec("CREATE INDEX IF NOT EXISTS idx_audit_salon ON audit_log(salon_id, created_at DESC)");
// v0.9: đặt lịch online + giờ làm việc thợ
addColumn("salons", "slug", "slug TEXT");
addColumn("salons", "online_enabled", "online_enabled INTEGER NOT NULL DEFAULT 1");
addColumn("salons", "booking_min_hours", "booking_min_hours INTEGER NOT NULL DEFAULT 1");
addColumn("salons", "booking_max_days", "booking_max_days INTEGER NOT NULL DEFAULT 30");
addColumn("appointments", "source", "source TEXT NOT NULL DEFAULT 'internal'");
db.exec(`CREATE TABLE IF NOT EXISTS tech_schedules(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, tech_id TEXT NOT NULL,
  weekday INTEGER NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL, UNIQUE(tech_id, weekday));
CREATE TABLE IF NOT EXISTS tech_days_off(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, tech_id TEXT NOT NULL,
  date_str TEXT NOT NULL, UNIQUE(tech_id, date_str));
CREATE UNIQUE INDEX IF NOT EXISTS idx_salons_slug ON salons(slug) WHERE slug IS NOT NULL;`);
function slugify(name) {
  const base = String(name || "tiem-nail").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "tiem-nail";
  let slug = base, n = 2;
  while (db.prepare("SELECT id FROM salons WHERE slug=?").get(slug)) slug = base + "-" + (n++);
  return slug;
}
for (const row of db.prepare("SELECT id,name FROM salons WHERE slug IS NULL OR slug=''").all())
  db.prepare("UPDATE salons SET slug=? WHERE id=?").run(slugify(row.name), row.id);

const id = (p) => p + crypto.randomBytes(8).toString("hex");
const now = () => new Date().toISOString();
function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}
function checkPass(pw, stored) {
  const [salt, hash] = stored.split(":");
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, "hex"));
}

function audit(user, action, detail) {
  try { db.prepare("INSERT INTO audit_log(id,salon_id,user_id,actor_name,action,detail,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(id("aud_"), user.salon_id, user.id, user.name, action, String(detail || ""), now()); } catch (e) { console.error("audit", e); }
}
const sha256 = (x) => crypto.createHash("sha256").update(x).digest("hex");
function makeResetToken(userId) {
  db.prepare("UPDATE password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL").run(Date.now(), userId);
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO password_resets(token_hash,user_id,expires_at) VALUES(?,?,?)")
    .run(sha256(token), userId, Date.now() + 3600 * 1000);
  return token;
}

const DEFAULT_SERVICES = [
  ["Gel manicure", 48, 60, 28], ["Acrylic fill", 62, 60, 21], ["Acrylic full set", 85, 90, 21],
  ["Deluxe pedicure", 58, 60, 42], ["Classic manicure", 28, 35, 21], ["Nail art add-on", 20, 20, 0],
];
function seedSalon(salonId) {
  const ins = db.prepare("INSERT INTO services(id,salon_id,name,price,mins,cycle_days) VALUES(?,?,?,?,?,?)");
  const svcIds = {};
  for (const [name, price, mins, cycle] of DEFAULT_SERVICES) {
    const sid = id("svc_"); svcIds[name] = sid; ins.run(sid, salonId, name, price, mins, cycle);
  }
  return svcIds;
}

// Demo salon on first boot so the owner can log in immediately. Change/disable in production.
const SEED_DEMO = process.env.SEED_DEMO === "true" || !!process.env.VERCEL || (process.env.NODE_ENV !== "production" && process.env.SEED_DEMO !== "false");
if (SEED_DEMO && !db.prepare("SELECT id FROM users WHERE email=?").get("owner@lotus.example")) {
  const salonId = id("sal_");
  db.prepare("INSERT INTO salons(id,name,timezone,created_at,slug,online_enabled) VALUES(?,?,?,?,?,1)").run(salonId, "Lotus Nail Spa (demo)", "America/Chicago", now(), slugify("Lotus Nail Spa"));
  db.prepare("INSERT INTO users(id,salon_id,name,email,pass_hash,role,created_at) VALUES(?,?,?,?,?,?,?)").run(
    id("usr_"), salonId, "Chủ tiệm demo", "owner@lotus.example", hashPass("Demo1234!"), "owner", now());
  const svc = seedSalon(salonId);
  const techIns = db.prepare("INSERT INTO techs(id,salon_id,name,skills,split_pct,turns_today,status) VALUES(?,?,?,?,?,?,?)");
  const techs = {};
  for (const [name, skills, split, turns, status] of [
    ["Anna", ["Acrylic fill", "Acrylic full set", "Gel manicure", "Nail art add-on"], 60, 3, "busy"],
    ["Linh", ["Gel manicure", "Deluxe pedicure", "Classic manicure"], 60, 2, "free"],
    ["Mai", ["Acrylic fill", "Acrylic full set", "Deluxe pedicure"], 60, 4, "busy"],
    ["Trang", ["Gel manicure", "Classic manicure", "Deluxe pedicure", "Nail art add-on"], 55, 1, "free"],
    ["Hana", ["Gel manicure", "Deluxe pedicure", "Classic manicure"], 50, 0, "free"],
  ]) { const tid = id("tech_"); techs[name] = tid; techIns.run(tid, salonId, name, JSON.stringify(skills.map(s => svc[s])), split, turns, status); }
  const custIns = db.prepare("INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note,last_visit_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const custs = {};
  for (const [name, phone, pref, last, visits, spent, opt, note] of [
    ["Sarah Miller", "(713) 555-0142", "Anna", 19, 14, 868, 1, "Thích almond, màu nude"],
    ["Jessica Tran", "(832) 555-0198", "Linh", 52, 9, 512, 1, "Gel, không thích chờ lâu"],
    ["Emily Johnson", "(281) 555-0117", "Mai", 8, 22, 1540, 1, "Full set dài, tip tốt"],
    ["Amanda Lee", "(346) 555-0163", "", 67, 4, 210, 0, "Chưa đồng ý nhận tin marketing"],
    ["Nicole Garcia", "(832) 555-0175", "Anna", 45, 7, 455, 1, "Fill mỗi 3 tuần"],
  ]) { const cid = id("cus_"); custs[name] = cid; custIns.run(cid, salonId, name, phone, techs[pref] || "", last, visits, spent, opt, note, Date.now() - last * 86400000); }
  const apptIns = db.prepare("INSERT INTO appointments(id,salon_id,customer_id,walkin_name,service_id,tech_id,when_text,starts_at,ends_at,status,deposit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  // Lịch mẫu luôn vào giờ mở cửa ban ngày của tiệm (10:00 ngày mai, 14:00 ngày kia giờ Chicago),
  // không rơi vào 1:41 AM tùy giờ seed.
  const t1 = daytimeSeedMs(1, 10), t2 = daytimeSeedMs(2, 14);
  apptIns.run(id("appt_"), salonId, custs["Sarah Miller"], "", svc["Acrylic fill"], techs["Anna"], fmtWhen(t1, "America/Chicago"), t1, t1 + 60 * 60000, "confirmed", 15, now());
  apptIns.run(id("appt_"), salonId, custs["Emily Johnson"], "", svc["Acrylic full set"], techs["Mai"], fmtWhen(t2, "America/Chicago"), t2, t2 + 90 * 60000, "confirmed", 20, now());
  const qIns = db.prepare("INSERT INTO queue(id,salon_id,customer_name,service_id,request_tech_id,created_at) VALUES(?,?,?,?,?,?)");
  qIns.run(id("q_"), salonId, "Walk-in: Karen W.", svc["Deluxe pedicure"], "", Date.now() - 6 * 60000);
  qIns.run(id("q_"), salonId, "Walk-in: Lisa P.", svc["Gel manicure"], techs["Linh"], Date.now() - 12 * 60000);
  const tIns = db.prepare("INSERT INTO tickets(id,salon_id,customer_name,tech_id,service_id,amount,tip,pay_method,created_at) VALUES(?,?,?,?,?,?,?,?,?)");
  tIns.run(id("tkt_"), salonId, "Emily Johnson", techs["Mai"], svc["Acrylic full set"], 85, 18, "card", now());
  tIns.run(id("tkt_"), salonId, "Sarah Miller", techs["Anna"], svc["Acrylic fill"], 62, 12, "card", now());
  tIns.run(id("tkt_"), salonId, "Walk-in: Dana", techs["Linh"], svc["Deluxe pedicure"], 58, 10, "cash", now());
  console.log("Seeded demo salon. Login: owner@lotus.example / Demo1234!  (đổi mật khẩu khi dùng thật)");
}

function json(res, code, obj) {
  // API (kể cả công khai) không cache: dữ liệu tiệm không nằm lại ở proxy/trình duyệt dùng chung.
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store", "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0, tooLarge = false;
    req.on("data", c => {
      size += c.length; // đếm byte thật, không đếm ký tự
      if (size > limit) { tooLarge = true; chunks.length = 0; return; } // vượt trần: ngừng tích lũy, chỉ xả hết luồng
      if (!tooLarge) chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return resolve({ __too_large: true });
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return resolve({ __invalid_json: true });
        resolve(parsed);
      } catch { resolve({ __invalid_json: true }); }
    });
    req.on("error", () => resolve({ __invalid_json: true }));
  });
}
// Trả true nếu body lỗi và đã trả lời. lang "en" cho trang khách, còn lại tiếng Việt cho chủ tiệm.
function bodyError(res, b, lang = "vi", photoContext = false) {
  if (b && b.__too_large) {
    json(res, 413, { error: lang === "en"
      ? (photoContext ? "Inspiration photos are too large. Please use smaller photos." : "Request is too large. Please try again with less data.")
      : (photoContext ? "Ảnh quá lớn. Nén ảnh xuống dưới 1,5 MB rồi thử lại." : "Dữ liệu gửi lên quá lớn. Giảm bớt nội dung rồi thử lại.") });
    return true;
  }
  if (b && b.__invalid_json) {
    json(res, 400, { error: lang === "en" ? "Request data is not valid. Please reload and try again."
      : "Dữ liệu gửi lên không đọc được. Tải lại trang rồi thử lại." });
    return true;
  }
  return false;
}
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function validDateStr(x) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(x || ""))) return false;
  const [y, mo, d] = String(x).split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function fmtClockMin(min) {
  const m = ((Math.round(+min) || 0) % 1440 + 1440) % 1440;
  const h24 = Math.floor(m / 60), mm = String(m % 60).padStart(2, "0");
  const suffix = h24 >= 12 ? "PM" : "AM", h = h24 % 12 || 12;
  return `${h}:${mm} ${suffix}`;
}
function daytimeSeedMs(daysAhead, hour) {
  const tz = "America/Chicago";
  const [y, mo, d] = salonDateStr(tz).split("-").map(Number);
  const target = new Date(Date.UTC(y, mo - 1, d + daysAhead));
  return epochFromZoned(tz, target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate(), hour, 0);
}
function readRawBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0, tooLarge = false;
    req.on("data", c => { size += c.length; if (size > limit) tooLarge = true; else chunks.push(c); });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}
function authUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const row = db.prepare(`SELECT u.*, s.name salon_name FROM sessions se JOIN users u ON u.id=se.user_id
    JOIN salons s ON s.id=u.salon_id WHERE se.token=? AND se.expires_at>? AND u.active=1`).get(token, Date.now());
  return row || null;
}
function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(token, userId, Date.now() + 7 * 24 * 3600 * 1000);
  return token;
}
function validTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try { Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}
function fmtWhen(ms, tz) {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz || "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
}
function salonDateStr(tz, ms = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
function zonedParts(tz, ms) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz || "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(ms));
  const o = {}; parts.forEach(x => o[x.type] = +x.value); if (o.hour === 24) o.hour = 0;
  return o;
}
function epochFromZoned(tz, y, mo, d, h, mi) {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const o = zonedParts(tz, guess);
    const diff = Date.UTC(y, mo - 1, d, h, mi) - Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute);
    if (!diff) break; guess += diff;
  }
  return guess;
}
const weekdayOf = (dateStr) => new Date(dateStr + "T12:00:00Z").getUTCDay();
const DEFAULT_SHIFT = { start_min: 9 * 60, end_min: 19 * 60 }; // chưa khai ca: mặc định 9:00–19:00 cho đặt online
// Ca của thợ trong một ngày (giờ tiệm). explicit=false nghĩa là chủ chưa khai ca cho thợ này.
function techShiftOn(salonId, techId, dateStr) {
  if (db.prepare("SELECT id FROM tech_days_off WHERE salon_id=? AND tech_id=? AND date_str=?").get(salonId, techId, dateStr))
    return { off: true, explicit: true };
  const rows = db.prepare("SELECT * FROM tech_schedules WHERE salon_id=? AND tech_id=?").all(salonId, techId);
  if (!rows.length) return { ...DEFAULT_SHIFT, explicit: false };
  const row = rows.find(r => r.weekday === weekdayOf(dateStr));
  if (!row) return { off: true, explicit: true };
  return { start_min: row.start_min, end_min: row.end_min, explicit: true };
}
// Thợ có đang trong ca tại thời điểm ms không. Chỉ chặn khi chủ ĐÃ khai ca/ngày nghỉ (explicit).
function techInShiftAt(salon, techId, ms, durMins = 0) {
  const o = zonedParts(salon.timezone, ms);
  const dateStr = `${o.year}-${String(o.month).padStart(2, "0")}-${String(o.day).padStart(2, "0")}`;
  const shift = techShiftOn(salon.id, techId, dateStr);
  if (!shift.explicit) return { ok: true, explicit: false, shift };
  if (shift.off) return { ok: false, explicit: true, shift, reason: "nghỉ ngày này" };
  const startMin = o.hour * 60 + o.minute;
  const ok = startMin >= shift.start_min && startMin + durMins <= shift.end_min;
  return { ok, explicit: true, shift, reason: ok ? "" : "ngoài giờ làm việc" };
}
const normPhone = (ph) => { let d = String(ph || "").replace(/\D/g, ""); if (d.length === 11 && d.startsWith("1")) d = d.slice(1); return d; };
// Giờ trống thật cho một dịch vụ trong một ngày: ca thợ + lịch đã có + thời lượng + múi giờ tiệm.
function availableSlots(salon, service, dateStr, techId, nowMs = Date.now()) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? AND status<>'off'").all(salon.id)
    .map(t => ({ ...t, skills: JSON.parse(t.skills) }))
    .filter(t => (!techId || t.id === techId) && t.skills.includes(service.id));
  const minStart = nowMs + (salon.booking_min_hours ?? 1) * 3600000;
  const slots = [];
  for (const t of techs) {
    const shift = techShiftOn(salon.id, t.id, dateStr);
    if (shift.off) continue;
    const busy = db.prepare(`SELECT starts_at, ends_at FROM appointments WHERE salon_id=? AND tech_id=?
      AND status IN ('booked','confirmed') AND starts_at IS NOT NULL`).all(salon.id, t.id);
    for (let m = Math.ceil(shift.start_min / 30) * 30; m + service.mins <= shift.end_min; m += 30) {
      const startsAt = epochFromZoned(salon.timezone, y, mo, d, Math.floor(m / 60), m % 60);
      const endsAt = startsAt + service.mins * 60000;
      if (startsAt < minStart) continue;
      if (busy.some(a => a.starts_at < endsAt && a.ends_at > startsAt)) continue;
      slots.push({ starts_at: startsAt, ends_at: endsAt, tech_id: t.id, tech_name: t.name,
        label: fmtWhen(startsAt, salon.timezone) });
    }
  }
  return slots.sort((a, b) => a.starts_at - b.starts_at);
}
// Turn chỉ tính trong ngày của tiệm: sang ngày mới (giờ tiệm) tự reset về 0.
function ensureTurnDay(salonId) {
  const salon = db.prepare("SELECT timezone FROM salons WHERE id=?").get(salonId);
  const today = salonDateStr(salon?.timezone);
  db.prepare("UPDATE techs SET turns_today=0, turns_date=? WHERE salon_id=? AND turns_date<>?").run(today, salonId, today);
  return today;
}
function lastVisitDays(c) {
  if (c.last_visit_at) return Math.max(0, Math.floor((Date.now() - c.last_visit_at) / 86400000));
  return c.last_visit_days || 0;
}
function queueMessage(salonId, customerId, toName, kind, body, dedupeKey) {
  let phone = "";
  if (customerId) {
    const c = db.prepare("SELECT phone FROM customers WHERE id=? AND salon_id=?").get(customerId, salonId);
    if (c) phone = normPhone(c.phone);
  }
  const r = db.prepare(`INSERT OR IGNORE INTO messages(id,salon_id,customer_id,to_name,kind,body,status,dedupe_key,created_at,phone,direction)
    VALUES(?,?,?,?,?,?,'queued',?,?,?,'out')`).run(id("msg_"), salonId, customerId || "", toName, kind, body, dedupeKey || null, now(), phone);
  return r.changes > 0;
}
// Reminder engine: confirmation on booking, then 48h and 24h reminders.
// Runs every minute; dedupe_key guarantees each reminder is queued exactly once,
// even across restarts or overlapping runs. Only customers who opted in get texts.
function runReminders(nowMs = Date.now()) {
  try { expireWaitlistOffers(nowMs); } catch (e) { /* bảng v1.1 tạo ở dưới, lần chạy đầu có thể chưa sẵn */ }
  const rows = db.prepare(`SELECT a.*, s.name salon_name, s.timezone tz, c.name customer_name, c.sms_opt_in,
      sv.name service_name, t.name tech_name
    FROM appointments a JOIN salons s ON s.id=a.salon_id
    LEFT JOIN customers c ON c.id=a.customer_id AND c.salon_id=a.salon_id
    LEFT JOIN services sv ON sv.id=a.service_id AND sv.salon_id=a.salon_id
    LEFT JOIN techs t ON t.id=a.tech_id AND t.salon_id=a.salon_id
    WHERE a.starts_at IS NOT NULL AND a.starts_at > ? AND a.status IN ('booked','confirmed')`).all(nowMs);
  let queued = 0;
  for (const a of rows) {
    if (!a.customer_id || !a.sms_opt_in) continue;
    if (a.group_id && queueMessage) { /* tin xác nhận nhóm đã xếp một lần khi đặt; nhắc hẹn vẫn cho người đặt chính */ }
    const first = String(a.customer_name || "").split(" ")[0];
    const salon = a.salon_name.replace(" (demo)", "");
    const when = fmtWhen(a.starts_at, a.tz);
    const detail = `${a.service_name || "appointment"}${a.tech_name ? " with " + a.tech_name : ""} on ${when}`;
    if (!a.group_id && queueMessage(a.salon_id, a.customer_id, a.customer_name, "confirmation",
      `Hi ${first}, you're booked at ${salon}: ${detail}. Reply C to confirm or R to reschedule. Reply STOP to opt out.`,
      `confirm:${a.id}`)) queued++;
    const msLeft = a.starts_at - nowMs;
    if (msLeft <= 24 * 3600 * 1000) {
      if (queueMessage(a.salon_id, a.customer_id, a.customer_name, "reminder_24h",
        `Reminder from ${salon}: ${detail}. Reply C to confirm or R to reschedule. Reply STOP to opt out.`,
        `rem24:${a.id}`)) queued++;
    } else if (msLeft <= 48 * 3600 * 1000) {
      if (queueMessage(a.salon_id, a.customer_id, a.customer_name, "reminder_48h",
        `Reminder from ${salon}: ${detail}. Reply C to confirm or R to reschedule. Reply STOP to opt out.`,
        `rem48:${a.id}`)) queued++;
    }
  }
  return queued;
}
setInterval(() => { try { runReminders(); } catch (e) { console.error("reminder engine", e); } }, 60 * 1000);

// QR encoder tối giản: byte mode, ECC M, version 1-10, tự sinh không gọi dịch vụ ngoài.
const QR_M = { // version: [tổng codeword, ec mỗi block, số block, alignment centers, remainder bits]
 1:[26,10,1,[],0],2:[44,16,1,[6,18],7],3:[70,26,1,[6,22],7],4:[100,18,2,[6,26],7],
 5:[134,24,2,[6,30],7],6:[172,16,4,[6,34],7],7:[196,18,4,[6,22,38],0],
 8:[242,22,4,[6,24,42],0],9:[292,22,5,[6,26,46],0],10:[346,26,5,[6,28,50],0]};
const GF_EXP=new Array(512),GF_LOG=new Array(256);
for(let i=0,x=1;i<255;i++){GF_EXP[i]=x;GF_LOG[x]=i;x<<=1;if(x&0x100)x^=0x11d}
for(let i=255;i<512;i++)GF_EXP[i]=GF_EXP[i-255];
const gfMul=(a,b)=>a&&b?GF_EXP[GF_LOG[a]+GF_LOG[b]]:0;
function rsGen(n){const res=new Array(n).fill(0);res[n-1]=1;let root=1;
 for(let i=0;i<n;i++){for(let j=0;j<res.length;j++){res[j]=gfMul(res[j],root);if(j+1<res.length)res[j]^=res[j+1]}root=gfMul(root,2)}return res}
function rsEc(data,n){const g=rsGen(n),res=new Array(n).fill(0);
 for(const d of data){const f=d^res.shift();res.push(0);
  for(let i=0;i<n;i++)res[i]^=gfMul(g[i],f)}return res}
function qrMatrix(text){
 const bytes=[...Buffer.from(text,"utf8")];
 let version=0,dataCw=0;
 for(let v=1;v<=10;v++){const[total,ec,blocks]=QR_M[v];const dc=total-ec*blocks;
  const headerBits=v<10?12:20;
  if(headerBits+bytes.length*8<=dc*8){version=v;dataCw=dc;break}}
 if(!version)throw new Error("Nội dung quá dài để tạo QR");
 const bits=[];const push=(val,len)=>{for(let i=len-1;i>=0;i--)bits.push((val>>i)&1)};
 push(0b0100,4);push(bytes.length,version<10?8:16);
 for(const b of bytes)push(b,8);
 push(0,Math.min(4,dataCw*8-bits.length));
 while(bits.length%8)bits.push(0);
 const data=[];for(let i=0;i<bits.length;i+=8)data.push(parseInt(bits.slice(i,i+8).join(""),2));
 for(let pad=0xec;data.length<dataCw;pad^=0xec^0x11)data.push(pad);
 const[,ecLen,nBlocks]=QR_M[version];
 const shortLen=Math.floor(dataCw/nBlocks),longCount=dataCw%nBlocks;
 const blocks=[];let pos=0;
 for(let i=0;i<nBlocks;i++){const len=shortLen+(i>=nBlocks-longCount?1:0);
  const block=data.slice(pos,pos+len);pos+=len;blocks.push({data:block,ec:rsEc(block,ecLen)})}
 const final=[];
 for(let i=0;i<shortLen+1;i++)for(const b of blocks)if(i<b.data.length)final.push(b.data[i]);
 for(let i=0;i<ecLen;i++)for(const b of blocks)final.push(b.ec[i]);
 const size=17+4*version;
 const mod=Array.from({length:size},()=>new Array(size).fill(null));
 const set=(x,y,v)=>{if(x>=0&&x<size&&y>=0&&y<size)mod[y][x]=v};
 const finder=(x0,y0)=>{for(let dy=-1;dy<8;dy++)for(let dx=-1;dx<8;dx++){
   const ring=Math.max(Math.abs(dx-3),Math.abs(dy-3));
   set(x0+dx,y0+dy,ring===3||ring<=1?1:0)}};
 finder(0,0);finder(size-7,0);finder(0,size-7);
 for(let i=8;i<size-8;i++){set(i,6,i%2===0?1:0);set(6,i,i%2===0?1:0)}
 const centers=QR_M[version][3];
 for(const cy of centers)for(const cx of centers){
   if((cx<9&&cy<9)||(cx>size-10&&cy<9)||(cx<9&&cy>size-10))continue;
   for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)
     set(cx+dx,cy+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1?1:0)}
 set(8,size-8,1); // dark module
 // chừa vùng format
 for(let i=0;i<9;i++){if(mod[8][i]===null)mod[8][i]=0;if(mod[i][8]===null)mod[i][8]=0}
 for(let i=0;i<8;i++){if(mod[8][size-1-i]===null)mod[8][size-1-i]=0;if(mod[size-1-i][8]===null)mod[size-1-i][8]=0}
 if(version>=7){for(let i=0;i<6;i++)for(let j=0;j<3;j++){mod[i][size-11+j]=0;mod[size-11+j][i]=0}}
 // đặt dữ liệu zigzag + mask 2 (cột % 3 == 0)
 const dataBits=[];for(const cw of final)for(let i=7;i>=0;i--)dataBits.push((cw>>i)&1);
 for(let i=0;i<QR_M[version][4];i++)dataBits.push(0);
 let bi=0,up=true;
 for(let x=size-1;x>0;x-=2){
   if(x===6)x--;
   for(let n=0;n<size;n++){
     const y=up?size-1-n:n;
     for(const xx of [x,x-1]){
       if(mod[y][xx]===null){
         let bit=bi<dataBits.length?dataBits[bi++]:0;
         if(xx%3===0)bit^=1;
         mod[y][xx]=bit;
       }
     }
   }
   up=!up;
 }
 // format info: ECC M = 00, mask 2 = 010 -> data 00010
 const fmtData=0b00010;let rem=fmtData;
 for(let i=0;i<10;i++)rem=(rem<<1)^(((rem>>9)&1)?0x537:0);
 const fmt=((fmtData<<10)|rem)^0x5412;
 const getBit=(x,i)=>(x>>>i)&1;
 for(let i=0;i<=5;i++)mod[i][8]=getBit(fmt,i);
 mod[7][8]=getBit(fmt,6);mod[8][8]=getBit(fmt,7);mod[8][7]=getBit(fmt,8);
 for(let i=9;i<15;i++)mod[8][14-i]=getBit(fmt,i);
 for(let i=0;i<8;i++)mod[8][size-1-i]=getBit(fmt,i);
 for(let i=8;i<15;i++)mod[size-15+i][8]=getBit(fmt,i);
 mod[size-8][8]=1;
 if(version>=7){let r=version;for(let i=0;i<12;i++)r=(r<<1)^(((r>>11)&1)?0x1f25:0);
   const vb=(version<<12)|r;
   for(let i=0;i<18;i++){const bit=(vb>>i)&1;
     mod[Math.floor(i/3)][size-11+(i%3)]=bit;mod[size-11+(i%3)][Math.floor(i/3)]=bit}}
 return {version,size,modules:mod};
}
function qrSvg(text,px=320){
 const{size,modules}=qrMatrix(text);const q=4,cell=px/(size+2*q);let rects="";
 for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(modules[y][x])
   rects+=`<rect x="${((x+q)*cell).toFixed(2)}" y="${((y+q)*cell).toFixed(2)}" width="${cell.toFixed(2)}" height="${cell.toFixed(2)}"/>`;
 return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${px} ${px}"><rect width="${px}" height="${px}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}


// --- v1.0: dễ chốt với chủ tiệm — wizard, tiền bị rò, pilot, QR, review, SMS, CSV ---
addColumn("salons", "google_review_url", "google_review_url TEXT DEFAULT ''");
addColumn("salons", "pilot_started_at", "pilot_started_at INTEGER");
addColumn("salons", "setup_done", "setup_done INTEGER NOT NULL DEFAULT 0");
addColumn("salons", "twilio_account_sid", "twilio_account_sid TEXT DEFAULT ''");
addColumn("salons", "twilio_from_number", "twilio_from_number TEXT DEFAULT ''");
addColumn("salons", "twilio_token_enc", "twilio_token_enc TEXT DEFAULT ''");
addColumn("messages", "sent_at", "sent_at TEXT");
addColumn("messages", "provider_sid", "provider_sid TEXT DEFAULT ''");
addColumn("messages", "send_error", "send_error TEXT DEFAULT ''");

function parseCSV(text) {
  const rows = []; let row = [], cell = "", quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some(x => String(x).trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some(x => String(x).trim() !== "")) rows.push(row);
  return rows;
}
const csvCell = (x) => '"' + String(x ?? "").replace(/"/g, '""') + '"';
const toCSV = (rows) => rows.map(r => r.map(csvCell).join(",")).join("\n") + "\n";

// Secret Twilio mã hóa AES-256-GCM phía máy chủ, không bao giờ trả qua API/log.
// Khóa từ APP_SECRET (nên đặt trên VPS); thiếu thì suy từ DB_PATH để demo chạy được.
function secretKey() {
  return crypto.createHash("sha256").update(process.env.APP_SECRET || ("tiemnail:" + DB_PATH)).digest();
}
function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
function decryptSecret(stored) {
  try {
    const [iv, tag, enc] = String(stored || "").split(".").map(x => Buffer.from(x, "base64"));
    const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch { return ""; }
}
function twilioConfig(salonId) {
  const s = db.prepare("SELECT twilio_account_sid,twilio_from_number,twilio_token_enc FROM salons WHERE id=?").get(salonId);
  if (!s || !s.twilio_account_sid || !s.twilio_from_number || !s.twilio_token_enc) return null;
  const token = decryptSecret(s.twilio_token_enc);
  if (!token) return null;
  return { accountSid: s.twilio_account_sid, from: s.twilio_from_number, token };
}
// Gửi 1 SMS qua Twilio. TWILIO_MOCK=1 chỉ dùng trong test tự động, không gửi thật.
async function sendSms(salonId, toPhone, body) {
  const cfg = twilioConfig(salonId);
  if (!cfg) throw new Error("Chưa cấu hình Twilio cho tiệm này.");
  const to = normPhone(toPhone);
  if (to.length < 10) throw new Error("Số điện thoại khách không hợp lệ để gửi SMS.");
  if (process.env.TWILIO_MOCK === "1") return { sid: "SM_mock_" + crypto.randomBytes(6).toString("hex"), mock: true };
  const form = new URLSearchParams({ To: "+1" + to.slice(-10), From: cfg.from, Body: body });
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(cfg.accountSid + ":" + cfg.token).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Twilio từ chối gửi: " + (data.message || ("HTTP " + r.status)));
  return { sid: data.sid || "" };
}
async function sendQueuedMessages(salonId, limit = 50) {
  if (!twilioConfig(salonId))
    return { configured: false, sent: 0, failed: 0, skipped: 0,
      message: "Chưa cấu hình Twilio — tin vẫn nằm hàng đợi, chưa gửi thật." };
  const rows = db.prepare(`SELECT m.*, c.phone cust_phone, c.sms_opt_in FROM messages m
    LEFT JOIN customers c ON c.id=m.customer_id AND c.salon_id=m.salon_id
    WHERE m.salon_id=? AND m.status='queued' AND COALESCE(m.direction,'out')='out'
    ORDER BY m.created_at ASC LIMIT ?`).all(salonId, limit);
  let sent = 0, failed = 0, skipped = 0;
  const marketingKinds = ["winback", "review_rebook", "confirmation", "reminder_48h", "reminder_24h"];
  for (const m of rows) {
    const phone = m.phone || normPhone(m.cust_phone || "");
    const optedOut = phone && db.prepare("SELECT id FROM sms_optouts WHERE salon_id=? AND phone=?").get(salonId, phone);
    if (!phone || optedOut || (marketingKinds.includes(m.kind) && m.customer_id && !m.sms_opt_in)) {
      db.prepare("UPDATE messages SET status='skipped',send_error=? WHERE id=?")
        .run(!phone ? "Khách không có số điện thoại" : optedOut ? "Khách đã nhắn STOP" : "Khách chưa đồng ý nhận tin", m.id);
      skipped++; continue;
    }
    m.phone = phone;
    try {
      const r = await sendSms(salonId, m.phone, m.body);
      db.prepare("UPDATE messages SET status='sent',sent_at=?,provider_sid=?,send_error='' WHERE id=?")
        .run(now(), r.sid, m.id);
      sent++;
    } catch (e) {
      db.prepare("UPDATE messages SET status='failed',send_error=? WHERE id=?")
        .run(String(e.message || e).slice(0, 300), m.id);
      failed++;
    }
  }
  return { configured: true, sent, failed, skipped };
}


// --- v1.1: gọi nhỡ nhắn lại + hộp thư 2 chiều + danh sách chờ lấp chỗ hủy ---
addColumn("salons", "missed_call_enabled", "missed_call_enabled INTEGER NOT NULL DEFAULT 1");
addColumn("salons", "missed_call_template", "missed_call_template TEXT DEFAULT ''");
addColumn("salons", "missed_call_dedupe", "missed_call_dedupe INTEGER NOT NULL DEFAULT 1");
addColumn("salons", "quiet_start_min", "quiet_start_min INTEGER NOT NULL DEFAULT 1260");
addColumn("salons", "quiet_end_min", "quiet_end_min INTEGER NOT NULL DEFAULT 480");
addColumn("salons", "open_min", "open_min INTEGER NOT NULL DEFAULT 540");
addColumn("salons", "close_min", "close_min INTEGER NOT NULL DEFAULT 1140");
addColumn("salons", "salon_phone", "salon_phone TEXT DEFAULT ''");
// Số demo hư cấu (555) để trang khách mẫu hiện điện thoại/giờ mở cửa; tiệm thật tự sửa trong Cài đặt.
try { db.prepare("UPDATE salons SET salon_phone='(713) 555-0199' WHERE slug='lotus-nail-spa' AND (salon_phone='' OR salon_phone IS NULL)").run(); } catch {}
addColumn("messages", "phone", "phone TEXT DEFAULT ''");
addColumn("messages", "direction", "direction TEXT NOT NULL DEFAULT 'out'");
addColumn("messages", "read_at", "read_at INTEGER");
addColumn("messages", "simulated", "simulated INTEGER NOT NULL DEFAULT 0");
db.exec(`CREATE TABLE IF NOT EXISTS sms_optouts(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  phone TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(salon_id, phone));
CREATE TABLE IF NOT EXISTS missed_calls(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, phone TEXT NOT NULL,
  customer_id TEXT DEFAULT '', status TEXT NOT NULL, simulated INTEGER NOT NULL DEFAULT 0,
  message_id TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS waitlist(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, customer_id TEXT DEFAULT '',
  name TEXT NOT NULL, phone TEXT NOT NULL, service_id TEXT DEFAULT '', tech_id TEXT DEFAULT '',
  date_str TEXT DEFAULT '', window_start_min INTEGER, window_end_min INTEGER,
  status TEXT NOT NULL DEFAULT 'waiting', source TEXT NOT NULL DEFAULT 'internal',
  sms_opt_in INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS waitlist_offers(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL, waitlist_id TEXT NOT NULL,
  appointment_id TEXT DEFAULT '', tech_id TEXT DEFAULT '', service_id TEXT DEFAULT '',
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offered', expires_at INTEGER NOT NULL,
  accepted_appointment_id TEXT DEFAULT '', accepted_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_phone ON messages(salon_id, phone, created_at);
CREATE INDEX IF NOT EXISTS idx_waitlist_status ON waitlist(salon_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_missed_phone ON missed_calls(salon_id, phone, created_at);`);

const DEFAULT_MISSED_TEMPLATE = "Hi, thanks for calling {salon}! Sorry we missed your call — we're with clients right now. Book online in under a minute here: {booking_link} Reply STOP to opt out.";
function requestBase(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || (process.env.VERCEL ? "https" : "http");
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  return `${proto}://${host}`;
}
const bookingLink = (salon, base) => (base || "") + "/book/" + (salon.slug || "");
function customerByPhone(salonId, phoneNorm) {
  if (!phoneNorm) return null;
  return db.prepare("SELECT * FROM customers WHERE salon_id=?").all(salonId)
    .find(c => normPhone(c.phone) === phoneNorm) || null;
}
const isOptedOut = (salonId, phoneNorm) =>
  !!db.prepare("SELECT id FROM sms_optouts WHERE salon_id=? AND phone=?").get(salonId, phoneNorm);
function setOptOut(salonId, phoneNorm) {
  db.prepare("INSERT OR IGNORE INTO sms_optouts(id,salon_id,phone,created_at) VALUES(?,?,?,?)")
    .run(id("opt_"), salonId, phoneNorm, now());
  for (const c of db.prepare("SELECT id,phone FROM customers WHERE salon_id=?").all(salonId))
    if (normPhone(c.phone) === phoneNorm) db.prepare("UPDATE customers SET sms_opt_in=0 WHERE id=?").run(c.id);
}
function clearOptOut(salonId, phoneNorm) {
  db.prepare("DELETE FROM sms_optouts WHERE salon_id=? AND phone=?").run(salonId, phoneNorm);
  for (const c of db.prepare("SELECT id,phone FROM customers WHERE salon_id=?").all(salonId))
    if (normPhone(c.phone) === phoneNorm) db.prepare("UPDATE customers SET sms_opt_in=1 WHERE id=?").run(c.id);
}
function salonMinutes(tz, ms = Date.now()) {
  const o = zonedParts(tz, ms); return o.hour * 60 + o.minute;
}
function inQuietHours(salon, ms = Date.now()) {
  const start = salon.quiet_start_min ?? 1260, end = salon.quiet_end_min ?? 480;
  if (start === end) return false;
  const m = salonMinutes(salon.timezone, ms);
  return start < end ? (m >= start && m < end) : (m >= start || m < end);
}
function salonOpenNow(salon, ms = Date.now()) {
  const open = salon.open_min ?? 540, close = salon.close_min ?? 1140;
  if (close <= open) return true;
  const m = salonMinutes(salon.timezone, ms);
  return m >= open && m < close;
}
function systemAudit(salonId, action, detail) {
  try { db.prepare("INSERT INTO audit_log(id,salon_id,user_id,actor_name,action,detail,created_at) VALUES(?,?,'','Hệ thống',?,?,?)")
    .run(id("aud_"), salonId, action, String(detail || ""), now()); } catch (e) { console.error("audit", e); }
}
// Gọi nhỡ -> nhắn lại trong 60 giây (gửi ngay nếu đã cấu hình Twilio, chưa cấu hình thì xếp hàng đợi).
async function handleMissedCall(salon, rawPhone, opts = {}) {
  const phone = normPhone(rawPhone);
  const simulated = !!opts.simulated;
  const record = (status, messageId = "", customerId = "") => {
    const mid = id("mc_");
    db.prepare("INSERT INTO missed_calls(id,salon_id,phone,customer_id,status,simulated,message_id,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(mid, salon.id, phone, customerId, status, simulated ? 1 : 0, messageId, Date.now());
    return { id: mid, status, simulated, phone };
  };
  if (phone.length < 10) return { status: "invalid_phone", simulated, phone };
  if (!salon.missed_call_enabled) return record("skipped_disabled");
  const customer = customerByPhone(salon.id, phone);
  if (isOptedOut(salon.id, phone)) {
    systemAudit(salon.id, "Gọi nhỡ không nhắn lại", `số …${phone.slice(-4)} đã nhắn STOP`);
    return record("skipped_optout", "", customer?.id || "");
  }
  if (!simulated && inQuietHours(salon)) return record("skipped_quiet", "", customer?.id || "");
  if (salon.missed_call_dedupe) {
    const recent = db.prepare(`SELECT id FROM missed_calls WHERE salon_id=? AND phone=?
      AND status IN ('texted','queued','simulated') AND created_at>?`).get(salon.id, phone, Date.now() - 4 * 3600000);
    if (recent) return record("skipped_dedupe", "", customer?.id || "");
  }
  const template = (salon.missed_call_template || "").trim() || DEFAULT_MISSED_TEMPLATE;
  const body = template
    .replaceAll("{salon}", salon.name.replace(" (demo)", ""))
    .replaceAll("{booking_link}", bookingLink(salon, opts.base))
    .replaceAll("{name}", customer ? customer.name.split(" ")[0] : "there");
  const msgId = id("msg_");
  db.prepare(`INSERT INTO messages(id,salon_id,customer_id,to_name,kind,body,status,created_at,phone,direction,simulated)
    VALUES(?,?,?,?,'missed_call',?,'queued',?,?,'out',?)`)
    .run(msgId, salon.id, customer?.id || "", customer?.name || ("+" + phone), body, now(), phone, simulated ? 1 : 0);
  let status = simulated ? "simulated" : "queued";
  if (!simulated && twilioConfig(salon.id)) {
    try {
      const r = await sendSms(salon.id, phone, body);
      db.prepare("UPDATE messages SET status='sent',sent_at=?,provider_sid=? WHERE id=?").run(now(), r.sid, msgId);
      status = "texted";
    } catch (e) {
      db.prepare("UPDATE messages SET status='failed',send_error=? WHERE id=?").run(String(e.message || e).slice(0, 300), msgId);
      status = "failed";
    }
  }
  const out = record(status, msgId, customer?.id || "");
  systemAudit(salon.id, simulated ? "Mô phỏng gọi nhỡ" : "Gọi nhỡ nhắn lại",
    `số …${phone.slice(-4)} · ${status === "simulated" ? "mô phỏng, chưa gửi thật" : status === "texted" ? "đã gửi SMS" : status === "queued" ? "đã xếp hàng đợi SMS" : status}`);
  return { ...out, message_id: msgId, body,
    note: simulated ? "Mô phỏng: tin đã vào hộp thư, chưa gửi SMS thật."
      : status === "texted" ? "Đã gửi SMS nhắn lại qua Twilio."
      : status === "queued" ? "Chưa cấu hình Twilio — tin nhắn lại nằm hàng đợi, chưa gửi thật." : "" };
}
function recordInbound(salon, rawPhone, body, providerSid = "") {
  const phone = normPhone(rawPhone);
  const customer = customerByPhone(salon.id, phone);
  const msgId = id("msg_");
  db.prepare(`INSERT INTO messages(id,salon_id,customer_id,to_name,kind,body,status,created_at,phone,direction,provider_sid)
    VALUES(?,?,?,?,'inbound',?,'received',?,?,'in',?)`)
    .run(msgId, salon.id, customer?.id || "", customer?.name || ("+" + phone), String(body || ""), now(), phone, providerSid || "");
  return { id: msgId, phone, customer };
}
// Xác thực chữ ký Twilio khi tiệm đã cấu hình token. Chưa cấu hình thì không kiểm được (demo/test).
function twilioSignatureValid(req, salon, params) {
  const cfg = twilioConfig(salon.id);
  if (!cfg) return true;
  const sig = req.headers["x-twilio-signature"] || "";
  if (!sig) return false;
  const url = requestBase(req) + new URL(req.url, "http://x").pathname;
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  const expected = crypto.createHmac("sha1", cfg.token).update(data).digest("base64");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const webhookHits = new Map();
function webhookRateLimited(req, slug) {
  const key = (req.socket.remoteAddress || "?") + "|" + slug;
  const nowMs = Date.now();
  const arr = (webhookHits.get(key) || []).filter(t => nowMs - t < 60000);
  arr.push(nowMs); webhookHits.set(key, arr);
  return arr.length > 60;
}
function readForm(req) {
  return new Promise((resolve) => { let d = "";
    req.on("data", c => { d += c; if (d.length > 65536) req.destroy(); });
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(d)))); });
}
function twiml(res, inner = "") {
  res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
  return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`);
}
const xmlEsc = (x) => String(x ?? "").replace(/[<>&"']/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));

// Danh sách chờ: chỗ bị hủy/no-show -> mời khách chờ phù hợp, link xác nhận hạn 30 phút.
async function offerWaitlistForSlot(salon, freed, base) {
  if (!freed || !freed.starts_at || !freed.tech_id) return null;
  if (freed.starts_at < Date.now() + 10 * 60000) return null; // chỗ sắp tới quá gần, không kịp mời
  const active = db.prepare("SELECT * FROM waitlist_offers WHERE salon_id=? AND appointment_id=? AND status='offered'")
    .get(salon.id, freed.id);
  if (active) return active;
  const dateStr = salonDateStr(salon.timezone, freed.starts_at);
  const slotMin = salonMinutes(salon.timezone, freed.starts_at);
  const candidates = db.prepare("SELECT * FROM waitlist WHERE salon_id=? AND status='waiting' ORDER BY created_at ASC")
    .all(salon.id).filter(w =>
      w.sms_opt_in && normPhone(w.phone).length >= 10 && !isOptedOut(salon.id, normPhone(w.phone)) &&
      (!w.service_id || w.service_id === freed.service_id) &&
      (!w.tech_id || w.tech_id === freed.tech_id) &&
      (!w.date_str || w.date_str === dateStr) &&
      (w.window_start_min == null || slotMin >= w.window_start_min) &&
      (w.window_end_min == null || slotMin <= w.window_end_min) &&
      !db.prepare("SELECT id FROM waitlist_offers WHERE waitlist_id=? AND appointment_id=?").get(w.id, freed.id));
  const w = candidates[0];
  if (!w) return null;
  const token = crypto.randomBytes(24).toString("hex");
  const offerId = id("wof_");
  const endsAt = freed.ends_at || freed.starts_at + 60 * 60000;
  db.prepare(`INSERT INTO waitlist_offers(id,salon_id,waitlist_id,appointment_id,tech_id,service_id,starts_at,ends_at,token_hash,status,expires_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,'offered',?,?)`)
    .run(offerId, salon.id, w.id, freed.id, freed.tech_id, freed.service_id, freed.starts_at, endsAt,
      sha256(token), Date.now() + 30 * 60000, Date.now());
  db.prepare("UPDATE waitlist SET status='offered' WHERE id=?").run(w.id);
  const svc = db.prepare("SELECT name FROM services WHERE id=? AND salon_id=?").get(freed.service_id, salon.id);
  const tech = db.prepare("SELECT name FROM techs WHERE id=? AND salon_id=?").get(freed.tech_id, salon.id);
  const link = (base || "") + "/waitlist/" + token;
  const body = `Hi ${w.name.split(" ")[0]}, good news from ${salon.name.replace(" (demo)", "")}! A spot just opened: ` +
    `${svc?.name || "appointment"}${tech ? " with " + tech.name : ""} on ${fmtWhen(freed.starts_at, salon.timezone)}. ` +
    `Tap to claim it within 30 minutes: ${link} Reply STOP to opt out.`;
  const msgId = id("msg_");
  db.prepare(`INSERT INTO messages(id,salon_id,customer_id,to_name,kind,body,status,created_at,phone,direction)
    VALUES(?,?,?,?,'waitlist_offer',?,'queued',?,?,'out')`)
    .run(msgId, salon.id, w.customer_id || "", w.name, body, now(), normPhone(w.phone));
  let sent = false;
  if (twilioConfig(salon.id)) {
    try {
      const r = await sendSms(salon.id, w.phone, body);
      db.prepare("UPDATE messages SET status='sent',sent_at=?,provider_sid=? WHERE id=?").run(now(), r.sid, msgId);
      sent = true;
    } catch (e) {
      db.prepare("UPDATE messages SET status='failed',send_error=? WHERE id=?").run(String(e.message || e).slice(0, 300), msgId);
    }
  }
  systemAudit(salon.id, "Mời khách danh sách chờ",
    `${w.name} · ${svc?.name || ""} · ${fmtWhen(freed.starts_at, salon.timezone)} · ${sent ? "đã gửi SMS" : "tin nằm hàng đợi"}`);
  return { id: offerId, waitlist_id: w.id, name: w.name, expires_at: Date.now() + 30 * 60000, sent, confirm_link: link };
}
async function expireWaitlistOffers(nowMs = Date.now(), base = "") {
  const rows = db.prepare("SELECT * FROM waitlist_offers WHERE status='offered' AND expires_at<?").all(nowMs);
  let expired = 0;
  for (const o of rows) {
    db.prepare("UPDATE waitlist_offers SET status='expired' WHERE id=?").run(o.id);
    db.prepare("UPDATE waitlist SET status='waiting' WHERE id=? AND status='offered'").run(o.waitlist_id);
    expired++;
    const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(o.salon_id);
    const freed = db.prepare("SELECT * FROM appointments WHERE id=?").get(o.appointment_id);
    if (salon && freed) await offerWaitlistForSlot(salon, freed, base); // mời người tiếp theo
  }
  return expired;
}
function v11Metrics(salonId) {
  const since = (days) => Date.now() - days * 86400000;
  const missed = (days, simulated) => db.prepare(`SELECT COUNT(*) c FROM missed_calls WHERE salon_id=?
    AND status IN ('texted','queued','simulated') AND simulated=? AND created_at>=?`).get(salonId, simulated, since(days)).c;
  const filled = (days) => db.prepare(`SELECT COUNT(*) c FROM waitlist_offers WHERE salon_id=?
    AND status='accepted' AND accepted_at>=?`).get(salonId, since(days)).c;
  const unread = db.prepare(`SELECT COUNT(*) c, MIN(created_at) oldest FROM messages WHERE salon_id=?
    AND direction='in' AND read_at IS NULL`).get(salonId);
  return {
    missed_call_rescued_7d: missed(7, 0), missed_call_rescued_30d: missed(30, 0),
    missed_call_simulated_7d: missed(7, 1),
    unread_messages: unread.c,
    oldest_unread_mins: unread.oldest ? Math.max(0, Math.round((Date.now() - Date.parse(unread.oldest)) / 60000)) : 0,
    waitlist_waiting: db.prepare("SELECT COUNT(*) c FROM waitlist WHERE salon_id=? AND status IN ('waiting','offered')").get(salonId).c,
    waitlist_filled_7d: filled(7), waitlist_filled_30d: filled(30),
  };
}

// Màn hình "Tiền bị rò": ước tính từ dữ liệu thật của tiệm, giả định ghi rõ, không hứa doanh số.
function leakAudit(salonId) {
  const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(salonId);
  const tz = salon.timezone || "America/Chicago";
  const tickets = db.prepare("SELECT * FROM tickets WHERE salon_id=? AND voided_at IS NULL").all(salonId);
  const services = db.prepare("SELECT * FROM services WHERE salon_id=?").all(salonId);
  const avgTicket = tickets.length ? tickets.reduce((a, k) => a + k.amount, 0) / tickets.length
    : (services.length ? services.reduce((a, s) => a + s.price, 0) / services.length : 55);
  const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? AND status<>'off'").all(salonId);
  // Ghế trống giờ thấp điểm 7 ngày tới: thứ Hai–Năm, 9:00–16:00 giờ tiệm.
  let capacityHours = 0, bookedHours = 0;
  for (let d = 0; d < 7; d++) {
    const dateStr = salonDateStr(tz, Date.now() + d * 86400000);
    const wd = weekdayOf(dateStr);
    if (wd < 1 || wd > 4) continue;
    const [y, mo, dd] = dateStr.split("-").map(Number);
    const winStart = epochFromZoned(tz, y, mo, dd, 9, 0), winEnd = epochFromZoned(tz, y, mo, dd, 16, 0);
    for (const t of techs) {
      const shift = techShiftOn(salonId, t.id, dateStr);
      if (shift.off) continue;
      const sStart = Math.max(winStart, epochFromZoned(tz, y, mo, dd, Math.floor(shift.start_min / 60), shift.start_min % 60));
      const sEnd = Math.min(winEnd, epochFromZoned(tz, y, mo, dd, Math.floor(shift.end_min / 60), shift.end_min % 60));
      if (sEnd <= sStart) continue;
      capacityHours += (sEnd - sStart) / 3600000;
      const appts = db.prepare(`SELECT starts_at,ends_at FROM appointments WHERE salon_id=? AND tech_id=?
        AND status IN ('booked','confirmed') AND starts_at IS NOT NULL AND starts_at<? AND ends_at>?`)
        .all(salonId, t.id, winEnd, winStart);
      for (const a of appts)
        bookedHours += Math.max(0, Math.min(a.ends_at, sEnd) - Math.max(a.starts_at, sStart)) / 3600000;
    }
  }
  const emptyHours = Math.max(0, capacityHours - bookedHours);
  const chairHourValue = avgTicket; // giả định 1 ghế-giờ ≈ 1 hóa đơn trung bình
  const customers = db.prepare("SELECT * FROM customers WHERE salon_id=?").all(salonId)
    .map(c => ({ ...c, last_visit_days: lastVisitDays(c) }));
  const lapsed = customers.filter(c => c.last_visit_days >= 45);
  const lapsedOptIn = lapsed.filter(c => c.sms_opt_in && c.phone);
  const unconfirmed = db.prepare(`SELECT COUNT(*) c FROM appointments WHERE salon_id=?
    AND status='booked' AND starts_at>?`).get(salonId, Date.now()).c;
  const noshow30 = db.prepare(`SELECT COUNT(*) c FROM appointments WHERE salon_id=?
    AND status='noshow' AND starts_at>=?`).get(salonId, Date.now() - 30 * 86400000).c;
  const queued = db.prepare("SELECT COUNT(*) c FROM messages WHERE salon_id=? AND status='queued'").get(salonId).c;
  const smsConfigured = !!twilioConfig(salonId);
  const items = [
    { key: "empty_chairs", title: "Ghế trống giờ thấp điểm (T2–T5, 9h–16h, 7 ngày tới)",
      detail: `${String(Math.round(emptyHours * 10) / 10).replace(/\.0$/, "")} ghế-giờ trống trên ${capacityHours.toFixed(0)} ghế-giờ có thợ`,
      gross_usd: Math.round(emptyHours * chairHourValue),
      realistic_usd: Math.round(emptyHours * chairHourValue * 0.1),
      assumption: "Lấp được 10% ghế trống bằng đặt online + tin kéo khách giờ thấp điểm; 1 ghế-giờ ≈ 1 hóa đơn trung bình.",
      action_tab: "online", action_label: "Bật đặt lịch online + in QR" },
    { key: "lapsed", title: "Khách lặn quá 45 ngày chưa quay lại",
      detail: `${lapsed.length} khách lặn, ${lapsedOptIn.length} khách đã đồng ý nhận tin`,
      gross_usd: Math.round(lapsedOptIn.length * avgTicket),
      realistic_usd: Math.round(lapsedOptIn.length * avgTicket * 0.2),
      assumption: "20% khách lặn được nhắn quay lại trong tháng đầu; mỗi khách 1 hóa đơn trung bình.",
      action_tab: "winback", action_label: "Kéo khách lặn" },
    { key: "noshow", title: "No-show 30 ngày qua + lịch chưa xác nhận",
      detail: `${noshow30} no-show trong 30 ngày, ${unconfirmed} lịch sắp tới chưa xác nhận`,
      gross_usd: Math.round((noshow30 + unconfirmed) * avgTicket),
      realistic_usd: Math.round(noshow30 * avgTicket * 0.5 + unconfirmed * avgTicket * 0.15),
      assumption: "Nhắc hẹn tự động giảm 50% no-show; 15% lịch chưa xác nhận có nguy cơ trống ghế.",
      action_tab: "appointments", action_label: "Xem lịch chưa xác nhận" },
    { key: "queued_sms", title: "Tin nhắn đang chờ chưa gửi được",
      detail: smsConfigured ? `${queued} tin trong hàng đợi, Twilio đã cấu hình` : `${queued} tin trong hàng đợi, chưa cấu hình Twilio nên chưa gửi thật`,
      gross_usd: 0, realistic_usd: 0,
      assumption: "Không quy tiền trực tiếp; đây là tin xác nhận/nhắc/review/kéo khách đang bị kẹt.",
      action_tab: "setup", action_label: "Cấu hình gửi SMS" },
  ];
  return { avg_ticket: Math.round(avgTicket * 100) / 100, bills_sample: tickets.length,
    empty_chair_hours_week: Math.round(emptyHours * 10) / 10,
    capacity_chair_hours_week: Math.round(capacityHours),
    lapsed_count: lapsed.length, lapsed_optin_count: lapsedOptIn.length,
    unconfirmed, noshow_30d: noshow30, queued_messages: queued, sms_configured: smsConfigured,
    google_review_url_set: !!(salon.google_review_url || "").trim(),
    v11: v11Metrics(salonId), marketing: marketingMetrics(salonId), v22: v22Metrics(salonId),
    items,
    total_realistic_month_usd: items.reduce((a, x) => a + (x.key === "empty_chairs" ? x.realistic_usd * 4 : x.realistic_usd), 0),
    note: "Ước tính từ dữ liệu của chính tiệm với giả định ghi ở từng dòng. Đây không phải cam kết doanh số; pilot 14–30 ngày sẽ đo số thật trước/sau." };
}

// Đo pilot trước/sau mốc chủ chốt: so cùng độ dài kỳ trước và sau.
function pilotCompare(salonId, days) {
  const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(salonId);
  const tz = salon.timezone || "America/Chicago";
  const start = salon.pilot_started_at;
  if (!start) return { started: false, days,
    message: "Chưa chốt mốc bắt đầu pilot. Bấm bắt đầu pilot để hệ thống đo trước/sau." };
  const span = days * 86400000;
  const period = (from, to) => {
    const tickets = db.prepare(`SELECT * FROM tickets WHERE salon_id=? AND voided_at IS NULL
      AND created_at>=? AND created_at<?`).all(salonId, new Date(from).toISOString(), new Date(to).toISOString());
    const revenue = tickets.reduce((a, k) => a + k.amount, 0);
    const lowHourBills = tickets.filter(k => {
      const o = zonedParts(tz, Date.parse(k.created_at));
      const wd = weekdayOf(salonDateStr(tz, Date.parse(k.created_at)));
      return wd >= 1 && wd <= 4 && o.hour >= 9 && o.hour < 16;
    }).length;
    const appts = db.prepare(`SELECT status,COUNT(*) c FROM appointments WHERE salon_id=?
      AND starts_at>=? AND starts_at<? GROUP BY status`).all(salonId, from, to);
    const cnt = (st) => (appts.find(a => a.status === st) || {}).c || 0;
    const finished = cnt("done") + cnt("noshow") + cnt("cancelled");
    const returning = new Set(tickets.filter(k => k.customer_id).map(k => k.customer_id)).size;
    return { bills: tickets.length, revenue: Math.round(revenue),
      avg_ticket: tickets.length ? Math.round(revenue / tickets.length * 100) / 100 : 0,
      low_hour_bills: lowHourBills, returning_customers: returning,
      noshow: cnt("noshow"), noshow_rate_pct: finished ? Math.round(cnt("noshow") / finished * 1000) / 10 : 0,
      online_bookings: db.prepare(`SELECT COUNT(*) c FROM appointments WHERE salon_id=?
        AND source='online' AND starts_at>=? AND starts_at<?`).get(salonId, from, to).c,
      missed_call_rescued: db.prepare(`SELECT COUNT(*) c FROM missed_calls WHERE salon_id=?
        AND status IN ('texted','queued') AND simulated=0 AND created_at>=? AND created_at<?`).get(salonId, from, to).c,
      waitlist_filled: db.prepare(`SELECT COUNT(*) c FROM waitlist_offers WHERE salon_id=?
        AND status='accepted' AND accepted_at>=? AND accepted_at<?`).get(salonId, from, to).c,
      marketing_posts_posted: db.prepare(`SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=?
        AND status='posted' AND posted_at>=? AND posted_at<?`).get(salonId, from, to).c,
      marketing_reviews_replied: db.prepare(`SELECT COUNT(*) c FROM marketing_reviews WHERE salon_id=?
        AND status='posted' AND replied_at>=? AND replied_at<?`).get(salonId, from, to).c,
      marketing_avg_stars: (() => { const r = db.prepare(`SELECT AVG(stars) a FROM marketing_reviews
        WHERE salon_id=? AND created_at>=? AND created_at<?`).get(salonId,
        new Date(from).toISOString(), new Date(to).toISOString());
        return r.a ? Math.round(r.a * 10) / 10 : 0; })() };
  };
  const before = period(start - span, start);
  const after = period(start, Math.min(Date.now(), start + span));
  const delta = {};
  for (const k of Object.keys(before))
    delta[k] = before[k] ? Math.round((after[k] - before[k]) / before[k] * 1000) / 10 : null;
  return { started: true, days, pilot_started_at: start,
    pilot_started_text: fmtWhen(start, tz), before, after, delta_pct: delta,
    sample_note: (before.bills < 10 || after.bills < 10)
      ? `Mẫu còn ít (trước ${before.bills} bill, sau ${after.bills} bill) — chờ đủ kỳ ${days} ngày và thêm bill mới kết luận được.`
      : "Mẫu đã đủ để đọc xu hướng; vẫn nên so cùng thứ trong tuần khi kết luận." };
}
function setupStatus(salonId) {
  const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(salonId);
  const count = (sql) => db.prepare(sql).get(salonId).c;
  const steps = [
    { key: "salon", label: "Thông tin tiệm + múi giờ", done: !!salon.name && !!salon.timezone },
    { key: "services", label: "Bảng dịch vụ và giá", done: count("SELECT COUNT(*) c FROM services WHERE salon_id=?") > 0 },
    { key: "techs", label: "Thợ, ăn chia và ca làm", done: count("SELECT COUNT(*) c FROM techs WHERE salon_id=?") > 0 },
    { key: "customers", label: "Nhập khách quen", done: count("SELECT COUNT(*) c FROM customers WHERE salon_id=?") > 0 },
    { key: "online", label: "Bật đặt lịch online + link/QR", done: !!salon.online_enabled },
    { key: "review", label: "Link review Google", done: !!(salon.google_review_url || "").trim() },
    { key: "sms", label: "Cấu hình gửi SMS (Twilio)", done: !!twilioConfig(salonId) },
  ];
  return { steps, done_count: steps.filter(s => s.done).length, total: steps.length,
    setup_done: !!salon.setup_done, slug: salon.slug || "" };
}


// --- v1.2: module Marketing — lịch đăng bài, banner PNG, trả lời review, ý tưởng quảng cáo ---
db.exec(`CREATE TABLE IF NOT EXISTS marketing_posts(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'facebook', title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'draft', template_key TEXT DEFAULT '',
  date_str TEXT DEFAULT '', posted_at INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mkt_post_dedupe ON marketing_posts(salon_id,template_key,date_str)
  WHERE template_key<>'';
CREATE INDEX IF NOT EXISTS idx_mkt_post_salon ON marketing_posts(salon_id,scheduled_at);
CREATE TABLE IF NOT EXISTS marketing_reviews(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'google', stars INTEGER NOT NULL, author TEXT DEFAULT '',
  body TEXT DEFAULT '', reply_draft TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
  replied_at INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_mkt_review_salon ON marketing_reviews(salon_id,created_at DESC);`);

const MKT_CHANNELS = ["facebook", "instagram", "google"];
const MKT_POST_STATUSES = ["draft", "pending", "approved", "posted", "rejected"];
const MKT_REVIEW_SOURCES = ["google", "facebook", "other"];
const salonCleanName = (salon) => String(salon?.name || "Our Salon").replace(" (demo)", "");
function nthWeekdayOfMonth(year, month, weekday, nth) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const delta = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month - 1, 1 + delta + (nth - 1) * 7));
}
const TET_DATES = { 2026: "2026-02-17", 2027: "2027-02-06", 2028: "2028-01-26", 2029: "2029-02-13", 2030: "2030-02-03" };
function marketingHolidays(year) {
  const md = nthWeekdayOfMonth(year, 5, 0, 2);
  const list = [
    ["valentine", "Valentine's Day", `${year}-02-14`, "soft pink, red and heart nail art"],
    ["mothers_day", "Mother's Day", md.toISOString().slice(0, 10), "a relaxing manicure and pedicure gift for Mom"],
    ["prom", "Prom Season", `${year}-05-16`, "prom-ready nails that match the dress"],
    ["july4", "July 4th", `${year}-07-04`, "red, white and blue summer nail art"],
    ["back_to_school", "Back to School", `${year}-08-15`, "fresh, clean nails for the new school year"],
    ["halloween", "Halloween", `${year}-10-31`, "fun spooky nail art, cute or creepy"],
    ["thanksgiving", "Thanksgiving", nthWeekdayOfMonth(year, 11, 4, 4).toISOString().slice(0, 10), "warm fall colors for family photos"],
    ["christmas", "Christmas", `${year}-12-25`, "holiday reds, gold glitter and winter nail art"],
  ];
  if (TET_DATES[year]) list.push(["tet", "Tet (Lunar New Year)", TET_DATES[year], "lucky red and gold nails for Tet"]);
  return list.map(([key, name, date_str, idea]) => ({ key, name, date_str, idea }));
}
function marketingPostContent(salon, base, kind, extra = {}) {
  const name = salonCleanName(salon), link = bookingLink(salon, base);
  const svc = db.prepare("SELECT name,price FROM services WHERE salon_id=? ORDER BY price DESC LIMIT 1").get(salon.id);
  const tech = db.prepare("SELECT name FROM techs WHERE salon_id=? AND status<>'off' ORDER BY name LIMIT 1").get(salon.id);
  const tail = `\n\nBook online: ${link}\nWalk-ins welcome when chairs are open.`;
  const map = {
    low_weekday: `Weekday treat at ${name} 💅\nMonday–Thursday is the perfect time for a fresh set without the weekend rush. Come in for ${svc ? svc.name.toLowerCase() : "a manicure"} and leave feeling polished.${tail}\n#NailSalon #WeekdayNails #GelNails`,
    new_set: `Fresh set, fresh mood ✨\nNew colors and clean nail art are ready at ${name}. Show us your inspiration photo and we will help you pick the shape and shade that fits you.${tail}\n#FreshNails #NailArt #NailInspo`,
    tech_spotlight: `Meet ${tech ? tech.name : "our nail team"} at ${name} 💖\nCareful shaping, clean cuticles and attention to detail — that is how we take care of every guest. Request your favorite tech when you book.${tail}\n#NailTech #NailSalon`,
    weekend: `Weekend nails, sorted ✅\nSaturday chairs fill fast at ${name}. Book your manicure or pedicure ahead so your weekend starts relaxed, not rushed.${tail}\n#WeekendNails #Pedicure #Manicure`,
    holiday: `${extra.name} nails are here at ${name} 🎉\nThink ${extra.idea}. Holiday appointments fill quickly, so reserve your chair early and arrive photo-ready.${tail}\n#HolidayNails #NailArt`,
    tet: `Chúc mừng năm mới! 🧧\nCelebrate Tet with lucky red and gold nails at ${name}. Book early for family gatherings and Tet photos — appointments fill fast this season.${tail}\n#Tet #LunarNewYear #RedNails`,
  };
  return map[kind] || map.new_set;
}
function insertMarketingPost(salon, base, { channel, title, content, scheduled_at, template_key, date_str }) {
  const r = db.prepare(`INSERT OR IGNORE INTO marketing_posts(id,salon_id,channel,title,content,scheduled_at,status,template_key,date_str,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'pending',?,?,?,?)`)
    .run(id("mkt_"), salon.id, channel, title, content, scheduled_at, template_key || "", date_str || "", now(), now());
  return r.changes > 0;
}
function generateMarketingPosts(salon, base, opts = {}) {
  const weeks = Math.min(8, Math.max(1, Math.round(+opts.weeks || 4)));
  const tz = salon.timezone || "America/Chicago";
  let created = 0;
  const kinds = [
    [1, "low_weekday", "facebook", "Giờ thấp điểm thứ Hai"],
    [3, "new_set", "instagram", "Bộ nail mới / màu mới"],
    [5, "weekend", "google", "Đặt lịch cuối tuần"],
    [2, "tech_spotlight", "facebook", "Giới thiệu thợ giỏi"],
  ];
  for (let d = 0; d < weeks * 7; d++) {
    const ms = Date.now() + d * 86400000;
    const dateStr = salonDateStr(tz, ms), wd = weekdayOf(dateStr);
    const slot = kinds.find(k => k[0] === wd);
    if (!slot) continue;
    if (wd === 2 && Math.floor(d / 7) % 2 === 1) continue; // thợ giỏi 2 tuần/lần
    const [y, mo, dd] = dateStr.split("-").map(Number);
    const scheduled = epochFromZoned(tz, y, mo, dd, wd === 5 ? 11 : 10, 0);
    if (scheduled < Date.now() - 3600000) continue;
    if (insertMarketingPost(salon, base, { channel: slot[2], title: slot[3],
      content: marketingPostContent(salon, base, slot[1]), scheduled_at: scheduled,
      template_key: slot[1], date_str: dateStr })) created++;
  }
  const thisYear = zonedParts(tz, Date.now()).year;
  const holidays = [...marketingHolidays(thisYear), ...marketingHolidays(thisYear + 1)]
    .filter(h => h.key !== "tet" || opts.include_tet);
  for (const h of holidays) {
    const [hy, hm, hd] = h.date_str.split("-").map(Number);
    const holidayMs = epochFromZoned(tz, hy, hm, hd, 10, 0);
    const daysAhead = (holidayMs - Date.now()) / 86400000;
    const forceTet = h.key === "tet" && opts.include_tet;
    if (!forceTet && (daysAhead < 0 || daysAhead > 75)) continue;
    for (const before of [14, 7]) {
      const scheduled = holidayMs - before * 86400000;
      if (scheduled < Date.now() - 3600000) continue;
      const dateStr = salonDateStr(tz, scheduled);
      if (insertMarketingPost(salon, base, { channel: before === 14 ? "facebook" : "instagram",
        title: `${h.name} — đăng trước ${before} ngày`,
        content: marketingPostContent(salon, base, h.key === "tet" ? "tet" : "holiday", h),
        scheduled_at: scheduled, template_key: `holiday_${h.key}_${before}`, date_str: dateStr })) created++;
    }
  }
  return created;
}
function marketingMetrics(salonId) {
  const c = (sql, ...args) => db.prepare(sql).get(salonId, ...args).c;
  const since30 = Date.now() - 30 * 86400000;
  const reviews = db.prepare("SELECT stars,status FROM marketing_reviews WHERE salon_id=?").all(salonId);
  return {
    posts_total: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=?"),
    posts_pending: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=? AND status IN ('draft','pending')"),
    posts_approved: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=? AND status='approved'"),
    posts_posted: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=? AND status='posted'"),
    posts_posted_30d: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=? AND status='posted' AND posted_at>=?", since30),
    posts_due_24h: c("SELECT COUNT(*) c FROM marketing_posts WHERE salon_id=? AND status IN ('approved','pending') AND scheduled_at<=?", Date.now() + 86400000),
    reviews_total: reviews.length,
    reviews_replied: reviews.filter(r => r.status === "posted").length,
    reviews_bad_unanswered: reviews.filter(r => r.stars <= 2 && r.status !== "posted").length,
    avg_stars: reviews.length ? Math.round(reviews.reduce((a, r) => a + r.stars, 0) / reviews.length * 10) / 10 : 0,
  };
}
function reviewReplyDraft(salon, stars, author) {
  const name = salonCleanName(salon);
  const first = String(author || "").trim().split(/\s+/)[0];
  const hi = first ? `Hi ${first}, ` : "Hi there, ";
  if (stars >= 5) return `${hi}thank you so much for the kind words! We are so glad you loved your visit to ${name}. We look forward to pampering you again soon. 💅`;
  if (stars >= 3) return `${hi}thank you for visiting ${name} and for sharing your feedback. We appreciate you taking the time to tell us, and we will use it to make your next visit even better. We hope to see you again soon.`;
  return `${hi}thank you for telling us, and we are truly sorry your visit to ${name} did not meet expectations. That is not the experience we want for our guests. Please contact the salon directly so the owner can listen and help make it right. We appreciate the chance to do better.`;
}
const BANNER_TEMPLATES = [
  { id: "weekday", label: "Giờ thấp điểm T2–T5", headline: "WEEKDAY NAIL TREAT", offer: "Fresh nails, no weekend rush", price_text: "Mon–Thu special", bg: "#2b1230", accent: "#ff7eb6" },
  { id: "valentine", label: "Valentine", headline: "VALENTINE NAILS", offer: "Soft pink, red and heart art", price_text: "Book your date-night set", bg: "#4a0f24", accent: "#ff8fab" },
  { id: "mothers", label: "Mother's Day", headline: "FOR MOM, WITH LOVE", offer: "Manicure and pedicure gift time", price_text: "Gift cards available", bg: "#3d1d4e", accent: "#ffc857" },
  { id: "prom", label: "Prom", headline: "PROM-READY NAILS", offer: "Match your dress, shine all night", price_text: "Reserve early", bg: "#14213d", accent: "#fca311" },
  { id: "july4", label: "July 4th", headline: "RED WHITE AND YOU", offer: "Summer nail art is here", price_text: "Book before the holiday", bg: "#102a5c", accent: "#ff5964" },
  { id: "school", label: "Back to School", headline: "FRESH FOR SCHOOL", offer: "Clean, cute nails for a new year", price_text: "Student-friendly sets", bg: "#0f3d3e", accent: "#5ee0a0" },
  { id: "halloween", label: "Halloween", headline: "SPOOKY CUTE NAILS", offer: "Cute or creepy, your choice", price_text: "Halloween art available", bg: "#1c1033", accent: "#ff9f1c" },
  { id: "christmas", label: "Christmas", headline: "HOLIDAY NAILS", offer: "Reds, gold glitter and winter art", price_text: "Book your holiday chair", bg: "#123524", accent: "#ffd166" },
  { id: "tet", label: "Tết", headline: "HAPPY TET", offer: "Lucky red and gold nails", price_text: "Book early for Tet", bg: "#5c0f14", accent: "#ffd166" },
];
function adIdeas(salon, base) {
  const name = salonCleanName(salon), link = bookingLink(salon, base);
  const svc = db.prepare("SELECT name,price FROM services WHERE salon_id=? ORDER BY price DESC LIMIT 1").get(salon.id);
  const svcName = svc ? svc.name : "Gel manicure";
  return [
    { title: "Lấp ghế thứ Hai–Năm (Facebook/Instagram)", channel: "Facebook + Instagram",
      audience: "Nữ 25–54, bán kính 3–5 dặm quanh tiệm, quan tâm nail/beauty; loại khách đã đặt cuối tuần nếu có dữ liệu.",
      budget: "Gợi ý thử 5–10 USD/ngày, chỉ chạy T2–T5, dừng nếu 3 ngày không có lịch đặt từ link.",
      copy: `Weekday nail treat at ${name} 💅 Skip the weekend rush — book ${svcName.toLowerCase()} online in under a minute: ${link}` },
    { title: "Tìm khách gần nhà (Google)", channel: "Google Search / Maps",
      audience: "Người tìm “nail salon near me”, “gel manicure near me” trong bán kính quanh tiệm.",
      budget: "Gợi ý thử 5–15 USD/ngày theo khu vực; ưu tiên giờ mở cửa của tiệm.",
      copy: `${name} — ${svcName}, pedicures and nail art near you. See open times and book online: ${link}` },
    { title: "Dịp lễ sắp tới (Facebook/Instagram)", channel: "Facebook + Instagram",
      audience: "Nữ 18–54 quanh tiệm, chạy trước dịp lễ 10–14 ngày, nhắc đặt sớm vì ghế lễ nhanh hết.",
      budget: "Gợi ý 10–20 USD/ngày trong 7 ngày trước lễ, tắt khi lịch đã kín.",
      copy: `Holiday nails fill fast at ${name} 🎉 Reserve your chair early and arrive photo-ready: ${link}` },
    { title: "Kéo khách cũ quay lại (khách đã đồng ý nhận tin)", channel: "SMS/Facebook tùy chọn",
      audience: "Khách lặn 45+ ngày đã đồng ý nhận tin trong CRM; không nhắn khách chưa đồng ý.",
      budget: "Không cần ngân sách quảng cáo nếu dùng tin nhắn đã đồng ý nhận tin; chi phí SMS theo Twilio của tiệm.",
      copy: `Hi, we miss you at ${name}! Your next fresh set is waiting — pick a weekday time here: ${link} Reply STOP to opt out.` },
  ];
}
// --- Banner PNG tự sinh phía máy chủ (không dependency): font bitmap 3x5/5x5 + QR đặt lịch ---
const PNG_FONT = {
  A:"010/101/111/101/101",B:"110/101/110/101/110",C:"011/100/100/100/011",D:"110/101/101/101/110",
  E:"111/100/110/100/111",F:"111/100/110/100/100",G:"011/100/101/101/011",H:"101/101/111/101/101",
  I:"111/010/010/010/111",J:"001/001/001/101/010",K:"101/110/100/110/101",L:"100/100/100/100/111",
  M:"10001/11011/10101/10001/10001",N:"10001/11001/10101/10011/10001",O:"010/101/101/101/010",
  P:"110/101/110/100/100",Q:"010/101/101/110/011",R:"110/101/110/101/101",S:"011/100/010/001/110",
  T:"111/010/010/010/010",U:"101/101/101/101/111",V:"101/101/101/101/010",
  W:"10001/10001/10101/11011/10001",X:"101/101/010/101/101",Y:"101/101/010/010/010",Z:"111/001/010/100/111",
  "0":"111/101/101/101/111","1":"010/110/010/010/111","2":"110/001/010/100/111","3":"110/001/010/001/110",
  "4":"101/101/111/001/001","5":"111/100/110/001/110","6":"011/100/110/101/010","7":"111/001/010/010/010",
  "8":"010/101/010/101/010","9":"010/101/011/001/110","$":"011/110/010/011/110","%":"101/001/010/100/101",
  ".":"000/000/000/000/010",",":"000/000/000/010/100","!":"010/010/010/000/010",":":"000/010/000/010/000",
  "-":"000/000/111/000/000","/":"001/001/010/100/100","'":"010/010/000/000/000","&":"010/101/010/101/011",
  "+":"000/010/111/010/000","(":"001/010/010/010/001",")":"100/010/010/010/100","?":"110/001/010/000/010",
  " ":"000/000/000/000/000"};
function hexRgb(hex, fallback) {
  const m = String(hex || "").match(/^#([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function bannerPng(salon, base, opts = {}) {
  const zlib = require("node:zlib");
  const tpl = BANNER_TEMPLATES.find(t => t.id === opts.template_id) || BANNER_TEMPLATES[0];
  const W = 1080, H = 1080;
  const bg = hexRgb(opts.bg || tpl.bg, [43, 18, 48]);
  const accent = hexRgb(opts.accent || tpl.accent, [255, 126, 182]);
  const white = [255, 247, 251], dark = [42, 15, 32];
  const px = Buffer.alloc(W * H * 3);
  const setPx = (x, y, c) => { if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; };
  const rect = (x, y, w, h, c) => { for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) setPx(xx, yy, c); };
  const circle = (cx, cy, r, c) => { for (let y = cy - r; y < cy + r; y++) for (let x = cx - r; x < cx + r; x++)
    if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) setPx(x, y, c); };
  for (let y = 0; y < H; y++) {
    const t = y / H;
    const c = bg.map((v, i) => Math.round(v * (1 - t * 0.45) + accent[i] * t * 0.28));
    rect(0, y, W, 1, c);
  }
  circle(930, 130, 210, accent); circle(90, 960, 170, accent);
  rect(64, 64, W - 128, H - 128, white);
  rect(64, 64, W - 128, 18, accent); rect(64, H - 82, W - 128, 18, accent);
  const clean = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase().replace(/[^A-Z0-9 $%.,!:\-/'&+()?]/g, " ").replace(/\s+/g, " ").trim();
  const textWidth = (s, scale) => [...s].reduce((a, ch) => a + ((PNG_FONT[ch] || PNG_FONT[" "]).split("/")[0].length + 1) * scale, 0) - scale;
  const drawText = (s, cx, y, scale, c) => {
    let x = Math.round(cx - textWidth(s, scale) / 2);
    for (const ch of s) {
      const glyph = (PNG_FONT[ch] || PNG_FONT[" "]).split("/");
      glyph.forEach((row, ry) => { [...row].forEach((bit, rx) => {
        if (bit === "1") rect(x + rx * scale, y + ry * scale, scale, scale, c); }); });
      x += (glyph[0].length + 1) * scale;
    }
    return y + 5 * scale;
  };
  const wrap = (s, scale, maxW) => {
    const words = clean(s).split(" ").filter(Boolean), lines = []; let line = "";
    for (const w of words) {
      const next = line ? line + " " + w : w;
      if (textWidth(next, scale) > maxW && line) { lines.push(line); line = w; } else line = next;
    }
    if (line) lines.push(line);
    return lines.slice(0, 4);
  };
  const salonName = clean(salonCleanName(salon)).slice(0, 34);
  drawText(salonName, W / 2, 128, salonName.length > 22 ? 9 : 12, dark);
  rect(W / 2 - 90, 228, 180, 10, accent);
  const headline = clean(opts.headline || tpl.headline).slice(0, 60);
  let hScale = 20;
  while (hScale > 10 && wrap(headline, hScale, 860).length > 2) hScale -= 2;
  let y = 288;
  for (const line of wrap(headline, hScale, 860)) y = drawText(line, W / 2, y, hScale, dark) + 22;
  const offer = clean(opts.offer || tpl.offer).slice(0, 90);
  y += 18;
  for (const line of wrap(offer, 11, 820)) y = drawText(line, W / 2, y, 11, [90, 55, 80]) + 18;
  const price = clean(opts.price_text || tpl.price_text).slice(0, 44);
  const pw = Math.min(860, textWidth(price, 12) + 90);
  rect(Math.round(W / 2 - pw / 2), 688, pw, 92, accent);
  let priceScale = 12; while (priceScale > 6 && textWidth(price, priceScale) > pw - 60) priceScale--;
  drawText(price, W / 2, 688 + Math.round((92 - 5 * priceScale) / 2), priceScale, dark);
  // QR đặt lịch góc dưới phải + chữ quét đặt lịch
  const link = bookingLink(salon, base);
  try {
    const qr = qrMatrix(link), qx = 760, qy = 812, cell = Math.floor(180 / (qr.size + 8));
    rect(qx - 14, qy - 14, cell * (qr.size + 8) + 28, cell * (qr.size + 8) + 28, [255, 255, 255]);
    for (let ry = 0; ry < qr.size; ry++) for (let rx = 0; rx < qr.size; rx++)
      if (qr.modules[ry][rx]) rect(qx + (rx + 4) * cell, qy + (ry + 4) * cell, cell, cell, [0, 0, 0]);
  } catch (e) { /* link quá dài thì bỏ QR, vẫn còn chữ link */ }
  drawText("SCAN TO BOOK", 360, 848, 11, dark);
  const shortLink = clean(link.replace(/^https?:\/\//, "")).slice(0, 38);
  let linkScale = 8; while (linkScale > 3 && textWidth(shortLink, linkScale) > 600) linkScale--;
  drawText(shortLink, 365, 936, linkScale, [90, 55, 80]);
  // Đóng gói PNG: IHDR + IDAT (zlib) + IEND, CRC32 tự tính.
  const crcTable = [];
  for (let n = 0; n < 256; n++) { let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  const crc32 = (buf) => { let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let yy = 0; yy < H; yy++) px.copy(raw, yy * (1 + W * 3) + 1, yy * W * 3, (yy + 1) * W * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

// --- v2.2: đặt nhóm, ảnh mẫu nail, cọc chống no-show ---
addColumn("salons", "deposit_enabled", "deposit_enabled INTEGER NOT NULL DEFAULT 0");
addColumn("salons", "deposit_type", "deposit_type TEXT NOT NULL DEFAULT 'fixed'");
addColumn("salons", "deposit_value", "deposit_value REAL NOT NULL DEFAULT 15");
addColumn("salons", "deposit_applies", "deposit_applies TEXT NOT NULL DEFAULT 'new_or_long'");
addColumn("salons", "deposit_long_mins", "deposit_long_mins INTEGER NOT NULL DEFAULT 75");
addColumn("salons", "deposit_cancel_hours", "deposit_cancel_hours INTEGER NOT NULL DEFAULT 24");
addColumn("salons", "deposit_payment_url", "deposit_payment_url TEXT DEFAULT ''");
addColumn("salons", "deposit_provider", "deposit_provider TEXT DEFAULT ''");
addColumn("salons", "stripe_secret_enc", "stripe_secret_enc TEXT DEFAULT ''");
addColumn("salons", "stripe_webhook_secret_enc", "stripe_webhook_secret_enc TEXT DEFAULT ''");
addColumn("users", "tech_id", "tech_id TEXT DEFAULT ''");
addColumn("appointments", "group_id", "group_id TEXT DEFAULT ''");
addColumn("appointments", "guest_name", "guest_name TEXT DEFAULT ''");
addColumn("appointments", "deposit_status", "deposit_status TEXT NOT NULL DEFAULT 'not_required'");
addColumn("appointments", "deposit_amount", "deposit_amount REAL NOT NULL DEFAULT 0");
addColumn("appointments", "deposit_payment_url", "deposit_payment_url TEXT DEFAULT ''");
addColumn("appointments", "deposit_provider_ref", "deposit_provider_ref TEXT DEFAULT ''");
addColumn("appointments", "deposit_paid_at", "deposit_paid_at INTEGER");
addColumn("appointments", "deposit_refunded_at", "deposit_refunded_at INTEGER");
addColumn("appointments", "deposit_forfeited_at", "deposit_forfeited_at INTEGER");
addColumn("appointments", "catalog_item_id", "catalog_item_id TEXT DEFAULT ''");
addColumn("appointments", "design_id", "design_id TEXT DEFAULT ''");
addColumn("appointments", "design_name", "design_name TEXT DEFAULT ''");
addColumn("appointments", "design_extra_price", "design_extra_price REAL NOT NULL DEFAULT 0");
addColumn("appointments", "design_extra_mins", "design_extra_mins INTEGER NOT NULL DEFAULT 0");
addColumn("salons", "catalog_seeded", "catalog_seeded INTEGER NOT NULL DEFAULT 0");
db.exec(`CREATE TABLE IF NOT EXISTS booking_groups(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  lead_customer_id TEXT DEFAULT '', lead_name TEXT NOT NULL, phone TEXT DEFAULT '',
  party_size INTEGER NOT NULL DEFAULT 1, mode TEXT NOT NULL DEFAULT 'parallel',
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
  deposit_total REAL NOT NULL DEFAULT 0, deposit_status TEXT NOT NULL DEFAULT 'not_required',
  deposit_payment_url TEXT DEFAULT '', deposit_provider_ref TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'booked', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS appointment_photos(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL, group_id TEXT DEFAULT '', mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL, data BLOB NOT NULL, consent_at INTEGER NOT NULL,
  viewed_at INTEGER, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_appt_group ON appointments(salon_id, group_id);
CREATE INDEX IF NOT EXISTS idx_photos_appt ON appointment_photos(salon_id, appointment_id);
CREATE INDEX IF NOT EXISTS idx_groups_salon ON booking_groups(salon_id, starts_at);
CREATE TABLE IF NOT EXISTS catalog_items(id TEXT PRIMARY KEY, salon_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'service', name TEXT NOT NULL, description TEXT DEFAULT '',
  category TEXT NOT NULL DEFAULT 'manicure', price REAL NOT NULL DEFAULT 0,
  duration_mins INTEGER NOT NULL DEFAULT 60, extra_price REAL NOT NULL DEFAULT 0,
  extra_mins INTEGER NOT NULL DEFAULT 0, service_id TEXT DEFAULT '',
  included_service_ids TEXT NOT NULL DEFAULT '[]', featured INTEGER NOT NULL DEFAULT 0,
  is_new INTEGER NOT NULL DEFAULT 0, seasonal INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
  image_mime TEXT DEFAULT '', image_data BLOB, image_alt TEXT DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_catalog_salon ON catalog_items(salon_id, visible, sort_order);`);
db.prepare(`UPDATE appointments SET deposit_amount=deposit,deposit_status='pending'
  WHERE deposit>0 AND deposit_amount=0 AND status IN ('booked','confirmed')`).run();
const DEPOSIT_APPLIES = ["all", "new", "long", "new_or_long"];
const money2 = (n) => Math.round((+n || 0) * 100) / 100;
function depositPolicy(salon) {
  return {
    enabled: !!salon.deposit_enabled,
    type: salon.deposit_type === "percent" ? "percent" : "fixed",
    value: Math.max(0, +salon.deposit_value || 0),
    applies: DEPOSIT_APPLIES.includes(salon.deposit_applies) ? salon.deposit_applies : "new_or_long",
    long_mins: Math.min(240, Math.max(15, Math.round(+salon.deposit_long_mins || 75))),
    cancel_hours: Math.min(168, Math.max(0, Math.round(+salon.deposit_cancel_hours ?? 24))),
    payment_url: salon.deposit_payment_url || "",
    provider: salon.deposit_provider || "",
    stripe_configured: !!(salon.stripe_secret_enc && decryptSecret(salon.stripe_secret_enc)),
  };
}
function depositPolicyTextEn(salon) {
  const d = depositPolicy(salon);
  if (!d.enabled) return "";
  const amount = d.type === "percent" ? `${d.value}% of the service price` : `$${d.value.toFixed(2)} per guest`;
  const who = { all: "all online bookings", new: "new guests", long: `services ${d.long_mins}+ minutes`,
    new_or_long: `new guests and services ${d.long_mins}+ minutes` }[d.applies];
  return `A deposit of ${amount} is required for ${who}. It goes toward your service total. ` +
    `Cancel at least ${d.cancel_hours} hour(s) before your appointment for a deposit refund. ` +
    `Late cancellations and no-shows forfeit the deposit.`;
}
function depositForGuest(salon, service, isNewGuest, guest = null) {
  const d = depositPolicy(salon);
  if (!d.enabled || d.value <= 0) return 0;
  const isLong = (guest?.duration_mins || service.mins) >= d.long_mins;
  const applies = d.applies === "all" || (d.applies === "new" && isNewGuest) ||
    (d.applies === "long" && isLong) || (d.applies === "new_or_long" && (isNewGuest || isLong));
  if (!applies) return 0;
  return money2(d.type === "percent" ? (guest?.total_price ?? service.price) * d.value / 100 : d.value);
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
const PHOTO_MAX_EACH = 1500 * 1024, PHOTO_MAX_TOTAL = 4 * 1024 * 1024;
function detectPhotoMime(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (buf.length > 12 && buf.subarray(0,4).toString() === "RIFF" && buf.subarray(8,12).toString() === "WEBP") return "image/webp";
  return "";
}
function validatePhotos(input, consent) {
  const list = input === undefined || input === null ? [] : input;
  if (!Array.isArray(list)) throw httpError(400, "Inspiration photos must be a list.");
  if (list.length > 3) throw httpError(400, "Please upload at most 3 inspiration photos.");
  if (list.length && !consent)
    throw httpError(400, "Please confirm you agree to share these photos with the salon.");
  let total = 0;
  return list.map((item, i) => {
    const dataUrl = typeof item === "string" ? item : String(item?.data_url || item?.dataUrl || "");
    const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw httpError(400, `Photo ${i + 1} is not a supported JPG, PNG or WebP image.`);
    const buf = Buffer.from(m[2], "base64");
    if (!buf.length || buf.length > PHOTO_MAX_EACH)
      throw httpError(413, `Photo ${i + 1} is too large. Each photo must be under 1.5 MB after compression.`);
    total += buf.length;
    if (total > PHOTO_MAX_TOTAL) throw httpError(413, "Inspiration photos are too large in total (max 4 MB).");
    const mime = detectPhotoMime(buf);
    if (!mime || mime !== m[1]) throw httpError(400, `Photo ${i + 1} does not look like a real ${m[1]} image.`);
    return { mime, data: buf, size_bytes: buf.length,
      guest_index: Number.isInteger(item?.guest_index) ? item.guest_index : 0 };
  });
}
function normalizeGuests(salon, raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6)
    throw httpError(400, "A group booking is for 1 to 6 guests.");
  return raw.map((g, i) => {
    let catalogItem = null, design = null;
    if (g?.catalog_item_id) {
      catalogItem = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=? AND visible=1")
        .get(g.catalog_item_id, salon.id);
      if (!catalogItem || catalogItem.kind === "design")
        throw httpError(404, `Preview item not found for guest ${i + 1}.`);
    }
    const designId = g?.design_id || (g?.catalog_design_id || "");
    if (designId) {
      design = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=? AND visible=1 AND kind='design'")
        .get(designId, salon.id);
      if (!design) throw httpError(404, `Nail design not found for guest ${i + 1}.`);
    }
    if (!catalogItem && g?.service_id) {
      catalogItem = db.prepare("SELECT * FROM catalog_items WHERE salon_id=? AND visible=1 AND service_id=? AND kind<>'design'")
        .get(salon.id, g.service_id) || null;
    }
    const serviceId = catalogItem?.service_id || g?.service_id || "";
    const service = db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(serviceId, salon.id);
    if (!service) throw httpError(404, `Service not found for guest ${i + 1}.`);
    const techId = String(g?.tech_id || "");
    if (techId && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=? AND status<>'off'").get(techId, salon.id))
      throw httpError(404, `Technician not found for guest ${i + 1}.`);
    const included = catalogItem ? JSON.parse(catalogItem.included_service_ids || "[]") : [];
    const extraMins = design ? Math.max(0, Math.round(design.extra_mins || design.duration_mins || 0)) : 0;
    const extraPrice = design ? money2(design.extra_price || design.price || 0) : 0;
    return { index: i, name: String(g?.name || "").trim().slice(0, 80) || `Guest ${i + 1}`,
      service, tech_id: techId, catalog_item_id: catalogItem?.id || "",
      catalog_name: catalogItem?.name || "", included_service_ids: included,
      design_id: design?.id || "", design_name: design?.name || "",
      design_extra_price: extraPrice, design_extra_mins: extraMins,
      duration_mins: service.mins + extraMins,
      total_price: money2(service.price + extraPrice) };
  });
}
function groupBusy(salonId) {
  return db.prepare(`SELECT tech_id,starts_at,ends_at FROM appointments WHERE salon_id=?
    AND status IN ('booked','confirmed') AND starts_at IS NOT NULL AND tech_id<>''`).all(salonId);
}
function techLoadOn(salon, techId, dateStr) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const dayStart = epochFromZoned(salon.timezone, y, mo, d, 0, 0);
  return db.prepare(`SELECT COUNT(*) c FROM appointments WHERE salon_id=? AND tech_id=?
    AND status IN ('booked','confirmed') AND starts_at>=? AND starts_at<?`)
    .get(salon.id, techId, dayStart, dayStart + 86400000).c;
}
function guestTechOptions(salon, guest, startsAt, busy, planned) {
  const endsAt = startsAt + guest.duration_mins * 60000;
  const o = zonedParts(salon.timezone, startsAt);
  const dateStr = `${o.year}-${String(o.month).padStart(2,"0")}-${String(o.day).padStart(2,"0")}`;
  const startMin = o.hour * 60 + o.minute;
  return db.prepare("SELECT * FROM techs WHERE salon_id=? AND status<>'off' ORDER BY name").all(salon.id)
    .map(t => ({ ...t, skills: JSON.parse(t.skills) }))
    .filter(t => (!guest.tech_id || t.id === guest.tech_id) && (t.skills.includes(guest.service.id) || (guest.included_service_ids.length && guest.included_service_ids.every(x => t.skills.includes(x)))))
    .filter(t => {
      const shift = techShiftOn(salon.id, t.id, dateStr);
      if (shift.off || startMin < shift.start_min || startMin + guest.duration_mins > shift.end_min) return false;
      const clash = (a) => a.tech_id === t.id && a.starts_at < endsAt && a.ends_at > startsAt;
      return !busy.some(clash) && !planned.some(clash);
    })
    .sort((a, b) => techLoadOn(salon, a.id, dateStr) - techLoadOn(salon, b.id, dateStr) || a.name.localeCompare(b.name));
}
function planParallelAt(salon, guests, startsAt, busy = groupBusy(salon.id)) {
  const planned = [];
  const assign = (i) => {
    if (i >= guests.length) return true;
    for (const tech of guestTechOptions(salon, guests[i], startsAt, busy, planned)) {
      planned.push({ guest_index: i, guest_name: guests[i].name, service_id: guests[i].service.id,
        service_name: guests[i].service.name, catalog_item_id: guests[i].catalog_item_id, catalog_name: guests[i].catalog_name, design_id: guests[i].design_id, design_name: guests[i].design_name, design_extra_price: guests[i].design_extra_price, design_extra_mins: guests[i].design_extra_mins, total_price: guests[i].total_price, duration_mins: guests[i].duration_mins, tech_id: tech.id, tech_name: tech.name,
        starts_at: startsAt, ends_at: startsAt + guests[i].duration_mins * 60000,
        when_text: fmtWhen(startsAt, salon.timezone) });
      if (assign(i + 1)) return true;
      planned.pop();
    }
    return false;
  };
  if (!assign(0)) return null;
  return { mode: "parallel", starts_at: startsAt,
    ends_at: Math.max(...planned.map(x => x.ends_at)), assignments: planned };
}
function planSequentialAt(salon, guests, startsAt, busy = groupBusy(salon.id)) {
  const planned = []; let cursor = startsAt;
  for (let i = 0; i < guests.length; i++) {
    let found = null;
    for (let delay = 0; delay <= 120 && !found; delay += 15) {
      const at = cursor + delay * 60000;
      const options = guestTechOptions(salon, guests[i], at, busy, planned);
      if (options.length) found = { at, tech: options[0] };
    }
    if (!found) return null;
    const endsAt = found.at + guests[i].duration_mins * 60000;
    planned.push({ guest_index: i, guest_name: guests[i].name, service_id: guests[i].service.id,
      service_name: guests[i].service.name, catalog_item_id: guests[i].catalog_item_id, catalog_name: guests[i].catalog_name, design_id: guests[i].design_id, design_name: guests[i].design_name, design_extra_price: guests[i].design_extra_price, design_extra_mins: guests[i].design_extra_mins, total_price: guests[i].total_price, duration_mins: guests[i].duration_mins, tech_id: found.tech.id, tech_name: found.tech.name,
      starts_at: found.at, ends_at: endsAt, when_text: fmtWhen(found.at, salon.timezone) });
    cursor = endsAt;
  }
  return { mode: "sequential", starts_at: planned[0].starts_at, ends_at: cursor, assignments: planned };
}
function planGroupAt(salon, guests, startsAt, mode) {
  const busy = groupBusy(salon.id);
  if (mode === "sequential") return planSequentialAt(salon, guests, startsAt, busy);
  return planParallelAt(salon, guests, startsAt, busy) || planSequentialAt(salon, guests, startsAt, busy);
}
function depositEstimateForGuests(salon, guests, phoneNorm) {
  const existing = phoneNorm ? customerByPhone(salon.id, phoneNorm) : null;
  const leadIsNew = !existing || !(existing.visits > 0);
  const perGuest = guests.map((g, i) => depositForGuest(salon, g.service, i === 0 ? leadIsNew : true, g));
  return { per_guest: perGuest, total: money2(perGuest.reduce((a, x) => a + x, 0)),
    policy_text: depositPolicyTextEn(salon), payment_url: depositPolicy(salon).payment_url };
}
function groupAvailability(salon, dateStr, guests, phoneNorm = "") {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const busy = groupBusy(salon.id);
  const minStart = Date.now() + (salon.booking_min_hours ?? 1) * 3600000;
  const options = [];
  for (let m = 8 * 60; m < 19 * 60; m += 30) {
    const startsAt = epochFromZoned(salon.timezone, y, mo, d, Math.floor(m / 60), m % 60);
    if (startsAt < minStart) continue;
    const plan = planParallelAt(salon, guests, startsAt, busy) || planSequentialAt(salon, guests, startsAt, busy);
    if (!plan || plan.starts_at !== startsAt) continue;
    options.push({ ...plan, label: fmtWhen(plan.starts_at, salon.timezone),
      end_label: fmtWhen(plan.ends_at, salon.timezone),
      deposit: depositEstimateForGuests(salon, guests, phoneNorm) });
    if (options.length >= 24) break;
  }
  return options;
}
function stripeConfig(salonId) {
  const s = db.prepare("SELECT stripe_secret_enc,stripe_webhook_secret_enc FROM salons WHERE id=?").get(salonId);
  const secret = s?.stripe_secret_enc ? decryptSecret(s.stripe_secret_enc) : "";
  const webhookSecret = s?.stripe_webhook_secret_enc ? decryptSecret(s.stripe_webhook_secret_enc) : "";
  return secret ? { secret, webhookSecret } : null;
}
async function createStripeDepositCheckout(salon, group, base) {
  const cfg = stripeConfig(salon.id);
  if (!cfg || !(group.deposit_total > 0)) return null;
  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("success_url", `${base}/book/${salon.slug}?deposit=paid`);
  form.set("cancel_url", `${base}/book/${salon.slug}?deposit=cancelled`);
  form.set("line_items[0][quantity]", "1");
  form.set("line_items[0][price_data][currency]", "usd");
  form.set("line_items[0][price_data][unit_amount]", String(Math.round(group.deposit_total * 100)));
  form.set("line_items[0][price_data][product_data][name]",
    `Appointment deposit at ${salonCleanName(salon)} (${group.party_size} guest${group.party_size > 1 ? "s" : ""})`);
  form.set("metadata[salon_id]", salon.id);
  form.set("metadata[group_id]", group.id);
  form.set("payment_intent_data[metadata][salon_id]", salon.id);
  form.set("payment_intent_data[metadata][group_id]", group.id);
  const apiBase = (process.env.STRIPE_API_BASE || "https://api.stripe.com").replace(/\/$/, "");
  const r = await fetch(apiBase + "/v1/checkout/sessions", { method: "POST",
    headers: { Authorization: "Bearer " + cfg.secret, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.url) throw new Error("Stripe Checkout could not be created.");
  return { url: data.url, ref: data.id || "" };
}
function stripeSignatureValid(raw, header, secret) {
  if (!raw || !header || !secret) return false;
  const parts = Object.fromEntries(String(header).split(",").map(x => x.split("=").map(y => y.trim())));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${parts.t}.${raw.toString("utf8")}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function markDepositPaid(salonId, groupId, ref = "") {
  const group = db.prepare("SELECT * FROM booking_groups WHERE id=? AND salon_id=?").get(groupId, salonId);
  if (!group) return false;
  const paidAt = Date.now();
  db.prepare(`UPDATE booking_groups SET deposit_status='paid',deposit_provider_ref=COALESCE(NULLIF(?,''),deposit_provider_ref)
    WHERE id=?`).run(ref, groupId);
  db.prepare(`UPDATE appointments SET deposit_status='paid',deposit_paid_at=?,
    deposit_provider_ref=COALESCE(NULLIF(?,''),deposit_provider_ref)
    WHERE salon_id=? AND group_id=? AND deposit_status='pending'`).run(paidAt, ref, salonId, groupId);
  systemAudit(salonId, "Cọc đã thanh toán", `${group.lead_name} · $${group.deposit_total} · nhóm ${group.party_size} khách`);
  return true;
}
function deleteAppointmentPhotos(salonId, appointmentId) {
  return db.prepare("DELETE FROM appointment_photos WHERE salon_id=? AND appointment_id=?")
    .run(salonId, appointmentId).changes;
}
function applyDepositOnStatus(appt, newStatus) {
  if (!appt || appt.status === newStatus) return appt?.deposit_status || "not_required";
  const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(appt.salon_id);
  const cancelHours = depositPolicy(salon).cancel_hours;
  let next = appt.deposit_status || "not_required";
  if (newStatus === "cancelled") {
    const early = !appt.starts_at || appt.starts_at - Date.now() >= cancelHours * 3600000;
    if (appt.deposit_status === "paid") next = early ? "refund_pending" : "forfeited";
    else if (appt.deposit_status === "pending") next = early ? "not_required" : "unpaid_late_cancel";
    deleteAppointmentPhotos(appt.salon_id, appt.id); // chính sách: hủy lịch là xóa ảnh mẫu
  } else if (newStatus === "noshow") {
    if (appt.deposit_status === "paid") next = "forfeited";
    else if (appt.deposit_status === "pending") next = "unpaid_noshow";
  }
  if (next !== appt.deposit_status) {
    db.prepare(`UPDATE appointments SET deposit_status=?,
      deposit_forfeited_at=CASE WHEN ?='forfeited' THEN ? ELSE deposit_forfeited_at END WHERE id=?`)
      .run(next, next, Date.now(), appt.id);
    if (appt.group_id) {
      const rows = db.prepare("SELECT deposit_status,deposit_amount FROM appointments WHERE salon_id=? AND group_id=?")
        .all(appt.salon_id, appt.group_id);
      const statuses = [...new Set(rows.map(r => r.deposit_status))];
      db.prepare("UPDATE booking_groups SET deposit_status=? WHERE id=?")
        .run(statuses.length === 1 ? statuses[0] : "mixed", appt.group_id);
    }
  }
  return next;
}
function v22Metrics(salonId) {
  const since30 = Date.now() - 30 * 86400000;
  const groups = db.prepare(`SELECT COUNT(*) c FROM booking_groups WHERE salon_id=?
    AND party_size>1 AND starts_at>=?`).get(salonId, since30).c;
  // held = tiền cọc tiệm ĐÃ nhận và còn đang giữ (đã trả + chờ hoàn). Cọc pending chưa nhận, tách riêng dưới.
  const held = db.prepare(`SELECT COALESCE(SUM(deposit_amount),0) s FROM appointments
    WHERE salon_id=? AND deposit_status IN ('paid','refund_pending')
    AND status IN ('booked','confirmed')`).get(salonId).s;
  const pending = db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(deposit_amount),0) s FROM appointments
    WHERE salon_id=? AND deposit_status='pending' AND status IN ('booked','confirmed')`).get(salonId);
  const paidHeld = db.prepare(`SELECT COALESCE(SUM(deposit_amount),0) s FROM appointments
    WHERE salon_id=? AND deposit_status='paid' AND status IN ('booked','confirmed')`).get(salonId).s;
  const noshowDeposit = db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(deposit_amount),0) s FROM appointments
    WHERE salon_id=? AND status='noshow' AND deposit_status='forfeited' AND starts_at>=?`).get(salonId, since30);
  const photos = db.prepare(`SELECT COUNT(*) c,SUM(CASE WHEN viewed_at IS NULL THEN 1 ELSE 0 END) unviewed
    FROM appointment_photos WHERE salon_id=?`).get(salonId);
  return { group_bookings_30d: groups, deposit_held_usd: money2(held),
    deposit_pending_count: pending.c, deposit_pending_usd: money2(pending.s),
    deposit_paid_held_usd: money2(paidHeld),
    noshow_with_deposit_30d: noshowDeposit.c, noshow_deposit_forfeited_usd: money2(noshowDeposit.s),
    inspiration_photos: photos.c, inspiration_photos_unviewed: photos.unviewed || 0 };
}

// --- v2.2 preview: dịch vụ, gói combo, mẫu nail ---
const CATALOG_KINDS = ["service", "package", "design"];
const CATALOG_CATEGORIES = ["manicure", "pedicure", "gel", "acrylic", "design", "package"];
const xmlEscText = (x) => String(x ?? "").replace(/[<>&"]/g, c => ({ "<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;" }[c]));
function catalogArtSvg(name, c1, c2, accent) {
  const nails = [0,1,2,3,4].map(i => {
    const x = 150 + i * 95, h = [250,330,380,330,250][i], y = 430 - h;
    return `<g><rect x="${x}" y="${y}" width="68" height="${h}" rx="34" fill="${i % 2 ? c2 : c1}" stroke="#fff" stroke-width="5"/>
      <path d="M${x+10} ${y+70} Q${x+34} ${y+28} ${x+58} ${y+70}" fill="none" stroke="${accent}" stroke-width="9" stroke-linecap="round"/>
      <circle cx="${x+34}" cy="${y+118}" r="9" fill="${accent}"/></g>`;
  }).join("");
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="560" viewBox="0 0 800 560">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff8f1"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>
  <rect width="800" height="560" fill="url(#g)"/><circle cx="660" cy="105" r="120" fill="${accent}" opacity=".18"/>
  <circle cx="105" cy="470" r="150" fill="${c1}" opacity=".16"/>${nails}
  <rect x="0" y="468" width="800" height="92" fill="#2b1420" opacity=".88"/>
  <text x="40" y="525" font-family="Arial,sans-serif" font-size="34" font-weight="700" fill="#fff">${xmlEscText(name)}</text>
  <text x="585" y="525" font-family="Arial,sans-serif" font-size="20" fill="#ffd9e6">Illustration</text></svg>`);
}
function catalogPublicItem(salon, row) {
  return { id: row.id, kind: row.kind, name: row.name, description: row.description,
    category: row.category, price: row.price, duration_mins: row.duration_mins,
    extra_price: row.extra_price, extra_mins: row.extra_mins, service_id: row.service_id,
    included_service_ids: JSON.parse(row.included_service_ids || "[]"),
    included_services: JSON.parse(row.included_service_ids || "[]").map(sid => {
      const svc = db.prepare("SELECT id,name,price,mins FROM services WHERE id=? AND salon_id=?").get(sid, salon.id);
      return svc || null;
    }).filter(Boolean),
    featured: !!row.featured, is_new: !!row.is_new, seasonal: !!row.seasonal,
    sort_order: row.sort_order, image_alt: row.image_alt || row.name,
    image_url: row.image_data ? `/api/public/${encodeURIComponent(salon.slug)}/catalog/${row.id}/image` : "" };
}
function catalogOwnerItem(row) {
  return { id: row.id, kind: row.kind, name: row.name, description: row.description,
    category: row.category, price: row.price, duration_mins: row.duration_mins,
    extra_price: row.extra_price, extra_mins: row.extra_mins, service_id: row.service_id,
    included_service_ids: JSON.parse(row.included_service_ids || "[]"),
    featured: !!row.featured, is_new: !!row.is_new, seasonal: !!row.seasonal,
    visible: !!row.visible, sort_order: row.sort_order, image_alt: row.image_alt || row.name,
    image_url: row.image_data ? `/api/catalog/${row.id}/image` : "" };
}
function ensureCatalog(salon) {
  if (!salon || salon.catalog_seeded) return;
  const services = db.prepare("SELECT * FROM services WHERE salon_id=? ORDER BY price DESC").all(salon.id);
  if (!services.length) return;
  const byName = Object.fromEntries(services.map(x => [x.name, x]));
  const ins = db.prepare(`INSERT INTO catalog_items(id,salon_id,kind,name,description,category,price,
    duration_mins,extra_price,extra_mins,service_id,included_service_ids,featured,is_new,seasonal,
    visible,sort_order,image_mime,image_data,image_alt,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const add = (kind, name, description, category, price, mins, extraPrice, extraMins, serviceId,
    included, flags, sort, colors) => ins.run(id("cat_"), salon.id, kind, name, description, category,
    price, mins, extraPrice, extraMins, serviceId || "", JSON.stringify(included || []),
    flags.featured ? 1 : 0, flags.is_new ? 1 : 0, flags.seasonal ? 1 : 0, 1, sort,
    "image/svg+xml", catalogArtSvg(name, ...colors), `${name} illustration`, now(), now());
  const isDemo = salon.slug === "lotus-nail-spa";
  if (isDemo) {
    const meta = {
      "Gel manicure": ["gel", "Glossy gel color with shaping, cuticle care and a clean finish.", ["#e88cae","#f7c8d8","#8e2f52"], { featured:1 }],
      "Acrylic fill": ["acrylic", "Refresh grown-out acrylics and rebalance the shape.", ["#d9a7c7","#f3d7e8","#7c3aed"], {}],
      "Acrylic full set": ["acrylic", "A fresh full set shaped to your length and style.", ["#c08497","#f2d5d8","#8e2f52"], { featured:1 }],
      "Deluxe pedicure": ["pedicure", "Soak, scrub, massage and polish for tired feet.", ["#7fb5a8","#cde8df","#276749"], { featured:1 }],
      "Classic manicure": ["manicure", "Shape, cuticle care, massage and classic polish.", ["#e7b7a2","#f8dfd2","#9c4221"], {}],
      "Nail art add-on": ["design", "Hand-painted accents added to your manicure or set.", ["#f6c453","#fde68a","#b7791f"], { is_new:1 }],
    };
    let sort = 10;
    for (const svc of services) {
      const m = meta[svc.name] || ["manicure", "Ask us about this service when you arrive.", ["#e88cae","#f7c8d8","#8e2f52"], {}];
      add("service", svc.name, m[1], m[0], svc.price, svc.mins, 0, 0, svc.id, [], m[3], sort, m[2]);
      sort += 10;
    }
    const packageDefs = [
      ["Gel Mani + Deluxe Pedi", "Our most-loved reset: gel manicure plus deluxe pedicure in one visit.", 96, 105,
        ["Gel manicure", "Deluxe pedicure"], { featured:1 }, ["#d96c85","#f7c8d8","#7f1d3a"]],
      ["Full Set + Art Day", "Acrylic full set with hand-painted art accents.", 98, 110,
        ["Acrylic full set", "Nail art add-on"], { seasonal:1 }, ["#9b7ede","#ddd6fe","#5b21b6"]],
    ];
    for (const [name, desc, price, mins, includedNames, flags, colors] of packageDefs) {
      let svc = byName[name];
      if (!svc) {
        const sid = id("svc_");
        db.prepare("INSERT INTO services(id,salon_id,name,price,mins,cycle_days) VALUES(?,?,?,?,?,28)")
          .run(sid, salon.id, name, price, mins);
        svc = { id: sid, name, price, mins };
      }
      add("package", name, desc, "package", price, mins, 0, 0, svc.id,
        includedNames.map(n => byName[n]?.id).filter(Boolean), flags, sort, colors);
      sort += 10;
    }
    const designs = [
      ["French Almond", "Clean white tips on a soft almond shape.", 15, 20, { featured:1 }, ["#f8e7dc","#fff7ed","#b76e79"]],
      ["Chrome Aura", "Soft aura color with a pearly chrome finish.", 18, 25, { is_new:1 }, ["#c4b5fd","#fbcfe8","#7c3aed"]],
      ["Holiday Sparkle", "Seasonal glitter and tiny hand-painted details.", 16, 20, { seasonal:1 }, ["#b91c1c","#fecaca","#166534"]],
      ["Minimal Dot Art", "Simple dots and lines for an everyday polished look.", 10, 15, {}, ["#f9a8d4","#fce7f3","#831843"]],
    ];
    for (const [name, desc, extra, mins, flags, colors] of designs) {
      add("design", name, desc, "design", extra, mins, extra, mins, "", [], flags, sort, colors);
      sort += 10;
    }
  } else {
    services.forEach((svc, i) => add("service", svc.name,
      "Preview this service, then book online in under a minute.",
      /pedi/i.test(svc.name) ? "pedicure" : /acrylic/i.test(svc.name) ? "acrylic" : /gel/i.test(svc.name) ? "gel" : "manicure",
      svc.price, svc.mins, 0, 0, svc.id, [], i === 0 ? { featured:1 } : {}, (i + 1) * 10,
      ["#e88cae","#f7c8d8","#8e2f52"]));
  }
  db.prepare("UPDATE salons SET catalog_seeded=1 WHERE id=?").run(salon.id);
  salon.catalog_seeded = 1;
}
function validateCatalogInput(salon, b, existing = null) {
  const kind = CATALOG_KINDS.includes(b.kind) ? b.kind : (existing?.kind || "service");
  const name = String(b.name ?? existing?.name ?? "").trim().slice(0, 100);
  if (!name) throw httpError(400, "Cần tên dịch vụ/gói/mẫu.");
  const category = CATALOG_CATEGORIES.includes(b.category) ? b.category
    : kind === "package" ? "package" : kind === "design" ? "design" : (existing?.category || "manicure");
  const price = money2(b.price ?? existing?.price ?? 0);
  const duration = Math.round(+(b.duration_mins ?? existing?.duration_mins ?? 60));
  if (!(price >= 0 && price <= 10000)) throw httpError(400, "Giá không hợp lệ.");
  if (!(duration >= 5 && duration <= 480)) throw httpError(400, "Thời lượng cần từ 5 đến 480 phút.");
  let included = Array.isArray(b.included_service_ids) ? b.included_service_ids
    : JSON.parse(existing?.included_service_ids || "[]");
  included = [...new Set(included.map(String))].filter(sid =>
    db.prepare("SELECT id FROM services WHERE id=? AND salon_id=?").get(sid, salon.id));
  if (kind === "package" && included.length < 2)
    throw httpError(400, "Gói combo cần chọn ít nhất 2 dịch vụ gồm trong gói.");
  let serviceId = kind === "design" ? "" : String(b.service_id ?? existing?.service_id ?? "");
  if (kind === "service" && serviceId &&
      !db.prepare("SELECT id FROM services WHERE id=? AND salon_id=?").get(serviceId, salon.id))
    throw httpError(404, "Không thấy dịch vụ liên kết trong tiệm này.");
  const extraPrice = kind === "design" ? money2(b.extra_price ?? b.price ?? existing?.extra_price ?? price) : 0;
  const extraMins = kind === "design" ? Math.round(+(b.extra_mins ?? b.duration_mins ?? existing?.extra_mins ?? duration)) : 0;
  if (kind === "design" && (!(extraPrice >= 0 && extraPrice <= 1000) || !(extraMins >= 0 && extraMins <= 180)))
    throw httpError(400, "Giá phụ thu/thời gian thêm của mẫu không hợp lệ.");
  let image = null;
  if (b.image_data_url) {
    const photos = validatePhotos([{ data_url: b.image_data_url }], true);
    image = photos[0];
  }
  return { kind, name, description: String(b.description ?? existing?.description ?? "").trim().slice(0, 500),
    category, price: kind === "design" ? extraPrice : price,
    duration_mins: kind === "design" ? extraMins : duration,
    extra_price: extraPrice, extra_mins: extraMins, service_id: serviceId,
    included_service_ids: kind === "package" ? included : [],
    featured: b.featured !== undefined ? !!b.featured : !!existing?.featured,
    is_new: b.is_new !== undefined ? !!b.is_new : !!existing?.is_new,
    seasonal: b.seasonal !== undefined ? !!b.seasonal : !!existing?.seasonal,
    visible: b.visible !== undefined ? !!b.visible : existing ? !!existing.visible : true,
    sort_order: Math.round(+(b.sort_order ?? existing?.sort_order ?? 0)) || 0,
    image_alt: String(b.image_alt ?? existing?.image_alt ?? name).trim().slice(0, 160), image };
}
function syncCatalogService(salon, item) {
  if (item.kind === "design") return "";
  let serviceId = item.service_id;
  if (serviceId) {
    db.prepare("UPDATE services SET name=?,price=?,mins=? WHERE id=? AND salon_id=?")
      .run(item.name, item.price, item.duration_mins, serviceId, salon.id);
  } else {
    serviceId = id("svc_");
    db.prepare("INSERT INTO services(id,salon_id,name,price,mins,cycle_days) VALUES(?,?,?,?,?,28)")
      .run(serviceId, salon.id, item.name, item.price, item.duration_mins);
  }
  return serviceId;
}


async function createOnlineBooking(salon, b, req) {
  const name = String(b.name || "").trim();
  const phoneNorm = normPhone(b.phone);
  if (!name) throw httpError(400, "Please enter your name.");
  if (phoneNorm.length < 10) throw httpError(400, "Please enter a valid 10-digit mobile phone number.");
  const rawGuests = Array.isArray(b.guests) && b.guests.length ? b.guests
    : [{ name, service_id: b.service_id, tech_id: b.tech_id || "" }];
  const guests = normalizeGuests(salon, rawGuests);
  if (!guests[0].name || guests[0].name.startsWith("Guest")) guests[0].name = name;
  const startsAt = typeof b.starts_at === "number" ? b.starts_at : Date.parse(b.starts_at || "");
  if (!Number.isFinite(startsAt)) throw httpError(400, "Please pick a time.");
  if (startsAt < Date.now() + salon.booking_min_hours * 3600000)
    throw httpError(400, `Please book at least ${salon.booking_min_hours} hour(s) ahead, or call the salon.`);
  if (startsAt > Date.now() + salon.booking_max_days * 86400000)
    throw httpError(400, `Please book within ${salon.booking_max_days} days.`);
  const photos = validatePhotos(b.photos, b.photo_consent);
  if (b.mode !== undefined && !["parallel", "sequential"].includes(b.mode))
    throw httpError(400, "Booking mode must be together (parallel) or back-to-back (sequential).");
  const mode = b.mode === "sequential" ? "sequential" : "parallel";
  const estimate = depositEstimateForGuests(salon, guests, phoneNorm);
  let result, groupRow;
  db.exec("BEGIN IMMEDIATE");
  try {
    const plan = planGroupAt(salon, guests, startsAt, mode);
    if (!plan || plan.starts_at !== startsAt)
      throw httpError(409, "That time was just taken or cannot fit your whole party. Please pick another time.");
    let customer = customerByPhone(salon.id, phoneNorm);
    if (!customer) {
      const cid = id("cus_");
      db.prepare(`INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note)
        VALUES(?,?,?,?,?,0,0,0,?,?)`).run(cid, salon.id, name, String(b.phone).trim(),
        plan.assignments[0].tech_id, b.sms_opt_in ? 1 : 0, "Đặt lịch online");
      customer = { id: cid, name, sms_opt_in: b.sms_opt_in ? 1 : 0 };
    } else if (b.sms_opt_in && !customer.sms_opt_in) {
      db.prepare("UPDATE customers SET sms_opt_in=1 WHERE id=?").run(customer.id);
      customer.sms_opt_in = 1;
    }
    const groupId = id("grp_");
    const depositStatus = estimate.total > 0 ? "pending" : "not_required";
    const paymentUrl = estimate.total > 0 ? depositPolicy(salon).payment_url : "";
    db.prepare(`INSERT INTO booking_groups(id,salon_id,lead_customer_id,lead_name,phone,party_size,mode,
      starts_at,ends_at,deposit_total,deposit_status,deposit_payment_url,status,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'booked',?)`).run(groupId, salon.id, customer.id, name,
      String(b.phone).trim(), guests.length, plan.mode, plan.starts_at, plan.ends_at,
      estimate.total, depositStatus, paymentUrl, now());
    const appointmentIds = [];
    plan.assignments.forEach((a, i) => {
      const aid = id("appt_"); appointmentIds.push(aid);
      const amount = estimate.per_guest[i] || 0;
      db.prepare(`INSERT INTO appointments(id,salon_id,customer_id,walkin_name,guest_name,group_id,
        service_id,tech_id,when_text,starts_at,ends_at,status,deposit,deposit_amount,deposit_status,
        deposit_payment_url,created_at,source,catalog_item_id,design_id,design_name,design_extra_price,design_extra_mins)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'booked',?,?,?,?,?,'online',?,?,?,?,?)`).run(aid, salon.id,
        i === 0 ? customer.id : "", i === 0 ? "" : a.guest_name, a.guest_name, groupId,
        a.service_id, a.tech_id, a.when_text, a.starts_at, a.ends_at, amount, amount,
        amount > 0 ? "pending" : "not_required", amount > 0 ? paymentUrl : "", now(),
        a.catalog_item_id || "", a.design_id || "", a.design_name || "",
        a.design_extra_price || 0, a.design_extra_mins || 0);
    });
    for (const photo of photos) {
      const idx = Math.min(Math.max(photo.guest_index || 0, 0), appointmentIds.length - 1);
      db.prepare(`INSERT INTO appointment_photos(id,salon_id,appointment_id,group_id,mime,size_bytes,data,consent_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id("photo_"), salon.id, appointmentIds[idx], groupId,
        photo.mime, photo.size_bytes, photo.data, Date.now(), now());
    }
    const detail = plan.assignments.map(a => `${a.guest_name}: ${a.service_name}${a.design_name ? " + " + a.design_name : ""} with ${a.tech_name} ${a.when_text}`).join(" · ");
    db.prepare("INSERT INTO audit_log(id,salon_id,user_id,actor_name,action,detail,created_at) VALUES(?,?,'',?,?,?,?)")
      .run(id("aud_"), salon.id, "Đặt lịch online",
        guests.length > 1 ? "Khách đặt lịch nhóm online" : "Khách đặt lịch online",
        `${name} · ${detail}${estimate.total ? ` · cọc chờ $${estimate.total}` : ""}${photos.length ? ` · ${photos.length} ảnh mẫu` : ""}`, now());
    if (b.sms_opt_in && customer.sms_opt_in && !isOptedOut(salon.id, phoneNorm)) {
      const salonName = salonCleanName(salon);
      const lines = plan.assignments.map(a => `${a.guest_name}: ${a.service_name}${a.design_name ? " + " + a.design_name : ""} with ${a.tech_name}, ${a.when_text}`).join("; ");
      queueMessage(salon.id, customer.id, name, guests.length > 1 ? "group_confirmation" : "confirmation",
        `Hi ${name.split(" ")[0]}, you're booked at ${salonName}. ${lines}.` +
        (estimate.total ? ` Deposit due: $${estimate.total.toFixed(2)}.` : "") +
        ` Reply STOP to opt out.`, `group-confirm:${groupId}`);
    }
    db.exec("COMMIT");
    groupRow = { id: groupId, party_size: guests.length, deposit_total: estimate.total,
      deposit_status: depositStatus, deposit_payment_url: paymentUrl };
    result = { ok: true, group_id: groupId, party_size: guests.length, mode: plan.mode,
      salon_name: salonCleanName(salon), starts_at: plan.starts_at, ends_at: plan.ends_at,
      when_text: fmtWhen(plan.starts_at, salon.timezone),
      service_name: plan.assignments[0].service_name, tech_name: plan.assignments[0].tech_name,
      appointments: plan.assignments.map((a, i) => ({ id: appointmentIds[i], ...a,
        deposit_amount: estimate.per_guest[i] || 0 })),
      photos_saved: photos.length,
      deposit: { total: estimate.total, per_guest: estimate.per_guest, status: depositStatus,
        policy_text: estimate.policy_text, payment_url: paymentUrl,
        note: estimate.total > 0
          ? (paymentUrl ? "Please complete the deposit using the salon's payment link. The salon will confirm receipt in the system."
            : "The salon will contact you about the deposit. It is not marked paid until the salon confirms receipt.")
          : "No deposit required for this booking." } };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  if (groupRow.deposit_total > 0 && stripeConfig(salon.id)) {
    try {
      const checkout = await createStripeDepositCheckout(salon, groupRow, requestBase(req));
      if (checkout) {
        db.prepare("UPDATE booking_groups SET deposit_payment_url=?,deposit_provider_ref=? WHERE id=?")
          .run(checkout.url, checkout.ref, groupRow.id);
        db.prepare("UPDATE appointments SET deposit_payment_url=?,deposit_provider_ref=? WHERE group_id=? AND deposit_amount>0")
          .run(checkout.url, checkout.ref, groupRow.id);
        result.deposit.payment_url = checkout.url;
        result.deposit.note = "Please complete the deposit securely with Stripe. It is marked paid only after Stripe confirms payment.";
      }
    } catch (e) {
      result.deposit.payment_error = "Online deposit checkout is temporarily unavailable; the salon will contact you. Your appointment is saved and the deposit is not marked paid.";
    }
  }
  runReminders();
  return result;
}


function salonState(salonId, role, userId = "") {
  const todayStr = ensureTurnDay(salonId);
  const q = (sql) => db.prepare(sql).all(salonId);
  const services = q("SELECT * FROM services WHERE salon_id=? ORDER BY price DESC");
  const techs = q("SELECT * FROM techs WHERE salon_id=? ORDER BY name").map(t => ({ ...t, skills: JSON.parse(t.skills) }));
  const customers = q("SELECT * FROM customers WHERE salon_id=?")
    .map(c => ({ ...c, last_visit_days: lastVisitDays(c) }))
    .sort((a, b) => b.last_visit_days - a.last_visit_days);
  const appointments = q("SELECT * FROM appointments WHERE salon_id=? ORDER BY COALESCE(starts_at, 9999999999999) ASC");
  const queue = q("SELECT * FROM queue WHERE salon_id=? ORDER BY created_at ASC")
    .map(x => ({ ...x, wait_mins: Math.max(0, Math.round((Date.now() - x.created_at) / 60000)) }));
  const salonFullEarly = db.prepare("SELECT * FROM salons WHERE id=?").get(salonId);
  const meRowEarly = userId ? db.prepare("SELECT tech_id FROM users WHERE id=?").get(userId) : null;
  const myTechIdEarly = meRowEarly?.tech_id || "";
  const allTickets = q("SELECT * FROM tickets WHERE salon_id=? ORDER BY created_at DESC");
  // Thợ chỉ nhận hóa đơn của chính mình trong state, không nhận doanh thu toàn tiệm.
  const tickets = role === "tech" ? allTickets.filter(k => myTechIdEarly && k.tech_id === myTechIdEarly) : allTickets;
  const liveTickets = allTickets.filter(k => !k.voided_at);
  const salonRow = db.prepare("SELECT timezone FROM salons WHERE id=?").get(salonId);
  const todayTickets = liveTickets.filter(k => salonDateStr(salonRow?.timezone, Date.parse(k.created_at)) === todayStr);
  const messages = role === "tech" ? [] : q("SELECT * FROM messages WHERE salon_id=? ORDER BY created_at DESC LIMIT 50");
  if (role === "tech") {
    // Thợ không xem số điện thoại, tổng đã chi và ghi chú riêng của khách.
    for (const c of customers) { c.phone = ""; delete c.spent; delete c.note; }
    // Thợ chỉ thấy % ăn chia của mình, không thấy của thợ khác.
    for (const t of techs) if (t.id !== myTechIdEarly) delete t.split_pct;
  }
  const payroll = techs.map(t => {
    const mine = liveTickets.filter(k => k.tech_id === t.id);
    const sales = mine.reduce((a, k) => a + k.amount, 0);
    const tip = mine.reduce((a, k) => a + k.tip, 0);
    const commission = money2(sales * t.split_pct / 100);
    return { tech_id: t.id, name: t.name, split_pct: t.split_pct, bills: mine.length,
      sales: money2(sales), tip: money2(tip), commission, pay: money2(commission + tip) };
  });
  const salonFull = db.prepare("SELECT * FROM salons WHERE id=?").get(salonId);
  ensureCatalog(salonFull);
  const meRow = userId ? db.prepare("SELECT tech_id FROM users WHERE id=?").get(userId) : null;
  const myTechId = meRow?.tech_id || "";
  const photoRows = q("SELECT id,appointment_id,mime,size_bytes,viewed_at,created_at FROM appointment_photos WHERE salon_id=? ORDER BY created_at");
  const groupSizes = Object.fromEntries(q("SELECT id,party_size FROM booking_groups WHERE salon_id=?").map(g => [g.id, g.party_size]));
  for (const a of appointments) {
    a.group_size = a.group_id ? (groupSizes[a.group_id] || 1) : 1;
    a.photos = (role === "tech" && a.tech_id !== myTechId) ? [] :
      photoRows.filter(x => x.appointment_id === a.id)
        .map(x => ({ ...x, url: `/api/appointments/${a.id}/photos/${x.id}` }));
    a.photo_count = a.photos.length;
    a.design_image_url = a.design_id ? `/api/catalog/${a.design_id}/image` : "";
  }
  const catalog = q("SELECT * FROM catalog_items WHERE salon_id=? ORDER BY sort_order,name").map(catalogOwnerItem);
  const schedules = q("SELECT tech_id,weekday,start_min,end_min FROM tech_schedules WHERE salon_id=? ORDER BY weekday");
  const daysOff = q("SELECT tech_id,date_str FROM tech_days_off WHERE salon_id=? ORDER BY date_str");
  const state = { services, techs, customers, appointments, queue, tickets, messages, schedules, days_off: daysOff, catalog,
    salon: { name: salonFull?.name || "", slug: salonFull?.slug || "", online_enabled: salonFull?.online_enabled ?? 1,
      google_review_url: salonFull?.google_review_url || "", pilot_started_at: salonFull?.pilot_started_at || null,
      setup_done: salonFull?.setup_done ?? 0,
      booking_min_hours: salonFull?.booking_min_hours ?? 1, booking_max_days: salonFull?.booking_max_days ?? 30,
      timezone: salonFull?.timezone || "America/Chicago",
      salon_phone: salonFull?.salon_phone || "", open_min: salonFull?.open_min ?? 540,
      close_min: salonFull?.close_min ?? 1140,
      deposit: salonFull ? { ...depositPolicy(salonFull), policy_text_en: depositPolicyTextEn(salonFull) } : null },
    dashboard: {
      revenue: todayTickets.reduce((a, k) => a + k.amount, 0),
      tips: todayTickets.reduce((a, k) => a + k.tip, 0),
      bills: todayTickets.length, waiting: queue.length,
      lapsed: customers.filter(c => c.last_visit_days >= 45).length,
      upcoming: appointments.filter(a => ["booked", "confirmed"].includes(a.status)).length,
    } };
  if (role === "tech") {
    // Không gửi doanh thu/tip/số hóa đơn toàn tiệm cho tài khoản thợ.
    delete state.dashboard.revenue; delete state.dashboard.tips; delete state.dashboard.bills;
  }

  // --- v0.8: màn hình chủ — số liệu 5 giây, việc cần xử lý, so sánh kỳ ---
  const tz = salonRow?.timezone || "America/Chicago";
  const dayKey = (ms) => salonDateStr(tz, ms);
  const sumDay = (key) => { const list = liveTickets.filter(k => dayKey(Date.parse(k.created_at)) === key);
    return { revenue: list.reduce((a,k)=>a+k.amount,0), tips: list.reduce((a,k)=>a+k.tip,0), bills: list.length }; };
  const today = sumDay(todayStr);
  const yesterday = sumDay(dayKey(Date.now() - 86400000));
  const sameWeekday = sumDay(dayKey(Date.now() - 7*86400000));
  const weekTickets = liveTickets.filter(k => Date.parse(k.created_at) >= Date.now() - 7*86400000);
  const payrollOf = (list) => techs.map(t => { const mine = list.filter(k=>k.tech_id===t.id);
    const sales = mine.reduce((a,k)=>a+k.amount,0), tip = mine.reduce((a,k)=>a+k.tip,0);
    const commission = money2(sales*t.split_pct/100);
    return { tech_id:t.id, name:t.name, split_pct:t.split_pct, bills:mine.length,
      sales:money2(sales), tip:money2(tip), commission, pay:money2(commission+tip) }; });
  const activeTechs = techs.filter(t=>t.status!=="off");
  const busyTechs = techs.filter(t=>t.status==="busy");
  const freeTechs = techs.filter(t=>t.status==="free")
    .map(t=>({ id:t.id, name:t.name, turns_today:t.turns_today,
      idle_mins: t.status_since ? Math.max(0, Math.round((Date.now()-t.status_since)/60000)) : null }))
    .sort((a,b)=>(b.idle_mins??-1)-(a.idle_mins??-1) || a.turns_today-b.turns_today);
  const todayAppts = appointments.filter(a=>a.starts_at && dayKey(a.starts_at)===todayStr && ["booked","confirmed"].includes(a.status));
  const unconfirmed = appointments.filter(a=>a.status==="booked" && a.starts_at && a.starts_at > Date.now() - 3600000);
  const noshow7 = appointments.filter(a=>a.status==="noshow" && a.starts_at && a.starts_at >= Date.now()-7*86400000).length;
  const queuedMsgs = messages.filter(m=>m.status==="queued").length;
  // khách quen sắp đến chu kỳ đặt lại: chu kỳ lấy từ dịch vụ bill gần nhất, mặc định 21 ngày
  const cycleByService = Object.fromEntries(services.map(x=>[x.id, x.cycle_days||21]));
  const lastCycle = {};
  for (const k of liveTickets) if (k.customer_id && !(k.customer_id in lastCycle)) lastCycle[k.customer_id] = cycleByService[k.service_id] || 21;
  const rebookDue = customers.filter(c=>c.last_visit_days < 45)
    .map(c=>{ const cycle = lastCycle[c.id] || 21; return { id:c.id, name:c.name, phone:c.phone, sms_opt_in:c.sms_opt_in,
      last_visit_days:c.last_visit_days, cycle_days:cycle, due_in_days: cycle - c.last_visit_days }; })
    .filter(c=>c.due_in_days <= 3).sort((a,b)=>a.due_in_days-b.due_in_days).slice(0,8);
  const svcCount = {};
  for (const k of liveTickets) svcCount[k.service_id] = (svcCount[k.service_id]||0)+1;
  const popularServiceIds = [...services].sort((a,b)=>(svcCount[b.id]||0)-(svcCount[a.id]||0)).map(x=>x.id);
  const alerts = [];
  if (queue.length) alerts.push({ level: queue.some(q=>q.wait_mins>=15)?"red":"gold", tab:"queue",
    text: queue.length + " khách walk-in đang chờ" + (queue[0] ? " · chờ lâu nhất " + Math.max(...queue.map(q=>q.wait_mins)) + " phút" : "") });
  if (unconfirmed.length) alerts.push({ level:"gold", tab:"appointments", text: unconfirmed.length + " lịch hẹn chưa xác nhận" });
  if (state.dashboard.lapsed) alerts.push({ level:"gold", tab:"winback", text: state.dashboard.lapsed + " khách lặn từ 45 ngày cần kéo lại" });
  if (rebookDue.length) alerts.push({ level:"green", tab:"customers", text: rebookDue.length + " khách quen sắp đến chu kỳ đặt lại" });
  if (queuedMsgs) alerts.push({ level:"gold", tab:"winback", text: queuedMsgs + " tin đang chờ gửi (chưa nối SMS thật)" });
  if (noshow7) alerts.push({ level:"red", tab:"appointments", text: noshow7 + " no-show trong 7 ngày qua" });
  // online_today = lịch online ĐƯỢC TẠO hôm nay (giờ tiệm), bất kể ngày hẹn là hôm nay hay ngày sau.
  const onlineToday = appointments.filter(a=>a.source==="online" && a.created_at &&
    dayKey(Date.parse(a.created_at))===todayStr).length;
  if (onlineToday) alerts.push({ level:"green", tab:"appointments", text: onlineToday + " lịch đặt online hôm nay" });
  if (!(salonFull?.google_review_url || "").trim()) alerts.push({ level:"gold", tab:"setup",
    text: "Chưa có link review Google — tin xin review chưa kèm link để khách bấm" });
  if (!salonFull?.setup_done) alerts.push({ level:"green", tab:"setup",
    text: "Hoàn tất cài đặt 15 phút để tiệm sẵn sàng nhận khách online" });
  const v11 = v11Metrics(salonId);
  if (v11.unread_messages) alerts.push({ level: v11.oldest_unread_mins >= 60 ? "red" : "gold", tab:"inbox",
    text: v11.unread_messages + " tin khách chưa đọc" + (v11.oldest_unread_mins >= 60 ? " · tin cũ nhất chờ " + v11.oldest_unread_mins + " phút" : "") });
  if (v11.waitlist_waiting) alerts.push({ level:"green", tab:"waitlist",
    text: v11.waitlist_waiting + " khách đang trong danh sách chờ — có chỗ hủy là hệ thống tự mời" });
  if (v11.missed_call_rescued_7d) alerts.push({ level:"green", tab:"inbox",
    text: "Đã cứu " + v11.missed_call_rescued_7d + " cuộc gọi nhỡ trong 7 ngày qua" });
  const mkt = marketingMetrics(salonId);
  const v22 = v22Metrics(salonId);
  if (v22.deposit_pending_count) alerts.push({ level:"gold", tab:"appointments",
    text: v22.deposit_pending_count + " lịch đang chờ cọc ($" + v22.deposit_pending_usd + ") — kiểm tra đã nhận tiền chưa" });
  if (v22.inspiration_photos_unviewed) alerts.push({ level:"green", tab:"appointments",
    text: v22.inspiration_photos_unviewed + " ảnh mẫu nail khách gửi chưa xem" });
  if (mkt.reviews_bad_unanswered) alerts.push({ level:"red", tab:"marketing",
    text: mkt.reviews_bad_unanswered + " review xấu 1–2 sao chưa trả lời — xử lý sớm, mời khách liên hệ riêng" });
  if (mkt.posts_pending) alerts.push({ level:"gold", tab:"marketing",
    text: mkt.posts_pending + " bài đăng đang chờ chủ duyệt 1 chạm" });
  if (mkt.posts_due_24h) alerts.push({ level:"gold", tab:"marketing",
    text: mkt.posts_due_24h + " bài tới giờ đăng trong 24 giờ tới — copy đăng lên fanpage/Google" });
  if (freeTechs.length && !queue.length) alerts.push({ level:"green", tab:"queue",
    text: freeTechs.length + " thợ đang rảnh, chưa có khách chờ — ghế trống giờ thấp điểm" });
  state.owner_home = {
    today: { ...today, avg_ticket: today.bills ? today.revenue/today.bills : 0 },
    yesterday, same_weekday_last_week: sameWeekday,
    chairs: { busy: busyTechs.length, free: freeTechs.length, off: techs.length-activeTechs.length,
      busy_pct: activeTechs.length ? Math.round(busyTechs.length/activeTechs.length*100) : 0 },
    waiting: queue.length, longest_wait_mins: queue.length ? Math.max(...queue.map(q=>q.wait_mins)) : 0,
    today_appointments: todayAppts.length, unconfirmed: unconfirmed.length, noshow_7d: noshow7,
    lapsed: state.dashboard.lapsed, queued_messages: queuedMsgs, online_today: onlineToday,
    free_techs: freeTechs, rebook_due: rebookDue, alerts,
    popular_service_ids: popularServiceIds,
    payroll_today: payrollOf(todayTickets), payroll_week: payrollOf(weekTickets), v11, marketing: mkt, v22,
    sample_note: liveTickets.length < 10 ? "Dữ liệu còn ít ("+liveTickets.length+" hóa đơn) — số so sánh chỉ để tham khảo." : "",
  };
  if (role === "tech") { delete state.owner_home; } else state.payroll = payroll; // thợ không xem lương người khác
  return state;
}
function suggestTech(salonId, serviceId, requestTechId) {
  ensureTurnDay(salonId);
  const salon = db.prepare("SELECT id,timezone FROM salons WHERE id=?").get(salonId);
  const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? AND status='free'").all(salonId)
    .map(t => ({ ...t, skills: JSON.parse(t.skills) }))
    .filter(t => techInShiftAt(salon, t.id, Date.now()).ok);
  if (requestTechId) return techs.find(t => t.id === requestTechId) || null;
  return techs.filter(t => t.skills.includes(serviceId)).sort((a, b) => a.turns_today - b.turns_today)[0] || null;
}


// Login rate limit: 10 failed attempts per IP+email in 15 minutes.
const loginFails = new Map();
function loginBlocked(key) {
  const nowMs = Date.now();
  const arr = (loginFails.get(key) || []).filter(t => nowMs - t < 15 * 60 * 1000);
  loginFails.set(key, arr);
  return arr.length >= 10;
}
function loginFailed(key) {
  const arr = loginFails.get(key) || []; arr.push(Date.now()); loginFails.set(key, arr);
}
function waitlistConfirmPage(token) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Claim your spot</title>
<style>body{margin:0;font-family:'Be Vietnam Pro',-apple-system,'Segoe UI',Roboto,Arial,sans-serif;background:#16101a;color:#f7eef5}
main{max-width:520px;margin:auto;padding:26px 16px}.card{background:#241627;border:1px solid #4a2c4d;border-radius:16px;padding:20px}
.btn{width:100%;background:#ff7eb6;color:#2a0f20;border:0;border-radius:13px;padding:16px;font-size:17px;font-weight:800;cursor:pointer;margin-top:10px}
.btn.ghost{background:#2e1b31;color:#f7eef5;border:1px solid #4a2c4d}.note{color:#c9aec4;line-height:1.6}.err{color:#ff8a8a;font-weight:700}</style></head>
<body><main><div class="card" id="box"><p class="note">Loading your spot…</p></div></main>
<script>
const token=${JSON.stringify(token)};
const box=document.getElementById("box");
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function load(){
 try{
  const r=await fetch("/api/public/waitlist-offer/"+token);const d=await r.json();
  if(!r.ok)throw new Error(d.error||"This link is not valid anymore.");
  if(d.status==="accepted"){box.innerHTML="<h1>You're booked!</h1><p><b>"+esc(d.service_name)+"</b>"+(d.tech_name?" with <b>"+esc(d.tech_name)+"</b>":"")+"<br>"+esc(d.when_text)+" at "+esc(d.salon_name)+"</p><p class='note'>Please arrive 5 minutes early.</p>";return}
  if(d.status!=="offered"||d.expires_at<Date.now()){box.innerHTML="<h1>Spot no longer held</h1><p class='note'>The 30 minutes passed, so this spot went to the next guest. You are still on the waitlist and we will text you when another spot opens.</p>";return}
  box.innerHTML="<h1>A spot opened for you!</h1><p><b>"+esc(d.service_name)+"</b>"+(d.tech_name?" with <b>"+esc(d.tech_name)+"</b>":"")+"<br>"+esc(d.when_text)+" at "+esc(d.salon_name)+"</p>"+
   "<p class='note'>Tap below within 30 minutes to claim it. First to confirm gets the spot.</p>"+
   "<button class='btn' onclick='confirmSpot()'>Yes, book me in</button>"+
   "<button class='btn ghost' onclick='declineSpot()'>No thanks, keep me waiting</button><p class='err' id='err'></p>";
 }catch(e){box.innerHTML="<p class='err'>"+esc(e.message)+"</p>"}
}
async function confirmSpot(){
 const r=await fetch("/api/public/waitlist-offer/"+token+"/confirm",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
 const d=await r.json().catch(()=>({}));
 if(!r.ok){document.getElementById("err").textContent=d.error||"Could not book this spot.";return}
 load();
}
async function declineSpot(){
 await fetch("/api/public/waitlist-offer/"+token+"/decline",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
 box.innerHTML="<h1>No problem</h1><p class='note'>You are still on the waitlist. We will text you when another spot opens.</p>";
}
load();
</script></body></html>`;
}
const handler = async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (p === "/favicon.ico" || p === "/favicon.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CSP });
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#6E2447"/><text x="32" y="44" font-family="Arial,sans-serif" font-size="34" font-weight="700" fill="#fff" text-anchor="middle">N</text></svg>`);
    }
    if (p === "/robots.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff" });
      return res.end("User-agent: *\nDisallow: /api/\nAllow: /book/\n");
    }
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, HTML_HEADERS);
      return res.end(fs.readFileSync(path.join(__dirname, "public", "index.html")));
    }
    if (p === "/api/health") return json(res, 200, { ok: true, service: "tiemnail-crm", version: VERSION });
    // --- v2.1: font Be Vietnam Pro nhúng trong repo (OFL), không phụ thuộc mạng ngoài ---
    if (p === "/fonts.css" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff" });
      return res.end(fs.readFileSync(path.join(__dirname, "public", "fonts.css")));
    }
    const fontFile = p.match(/^\/fonts\/(bvp-(?:400|600|700)-(?:vietnamese|latin)\.woff2)$/);
    if (fontFile && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff" });
      return res.end(fs.readFileSync(path.join(__dirname, "public", "fonts", fontFile[1])));
    }
    // --- v0.9: trang đặt lịch online công khai (tiếng Anh cho khách cuối) ---
    if (/^\/(api\/)?book\/[^/]+$/.test(p)) {
      // X-Frame-Options DENY: trang khách không nhúng iframe ở đâu, chặn clickjacking.
      res.writeHead(200, HTML_HEADERS);
      return res.end(fs.readFileSync(path.join(__dirname, "public", "book.html")));
    }
    // --- v1.1: khách xác nhận chỗ từ danh sách chờ (link trong SMS, hạn 30 phút) ---
    const wlPage = p.match(/^\/(?:api\/)?waitlist\/([a-f0-9]{32,})$/);
    if (wlPage && req.method === "GET") {
      res.writeHead(200, HTML_HEADERS);
      return res.end(waitlistConfirmPage(wlPage[1]));
    }
    const wlApi = p.match(/^\/api\/public\/waitlist-offer\/([a-f0-9]{32,})(\/confirm|\/decline)?$/);
    if (wlApi) {
      const offer = db.prepare("SELECT * FROM waitlist_offers WHERE token_hash=?").get(sha256(wlApi[1]));
      if (!offer) return json(res, 404, { error: "This link is not valid anymore. Please call the salon." });
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(offer.salon_id);
      const svc = db.prepare("SELECT name,price FROM services WHERE id=?").get(offer.service_id);
      const tech = db.prepare("SELECT name FROM techs WHERE id=?").get(offer.tech_id);
      const info = { salon_name: salon.name.replace(" (demo)", ""), service_name: svc?.name || "Appointment",
        tech_name: tech?.name || "", when_text: fmtWhen(offer.starts_at, salon.timezone),
        expires_at: offer.expires_at, status: offer.status };
      if (!wlApi[2] && req.method === "GET") return json(res, 200, info);
      if (wlApi[2] === "/decline" && req.method === "POST") {
        if (offer.status === "offered") {
          db.prepare("UPDATE waitlist_offers SET status='declined' WHERE id=?").run(offer.id);
          db.prepare("UPDATE waitlist SET status='waiting' WHERE id=? AND status='offered'").run(offer.waitlist_id);
          const freed = db.prepare("SELECT * FROM appointments WHERE id=?").get(offer.appointment_id);
          if (freed) await offerWaitlistForSlot(salon, freed, requestBase(req));
        }
        return json(res, 200, { ok: true, status: "declined" });
      }
      if (wlApi[2] === "/confirm" && req.method === "POST") {
        if (offer.status === "accepted") return json(res, 200, { ok: true, already: true, ...info });
        if (offer.status !== "offered" || offer.expires_at < Date.now()) {
          if (offer.status === "offered") await expireWaitlistOffers(Date.now(), requestBase(req));
          return json(res, 410, { error: "This spot was offered to the next guest because the 30 minutes passed. You are still on the waitlist." });
        }
        const w = db.prepare("SELECT * FROM waitlist WHERE id=?").get(offer.waitlist_id);
        let aid;
        db.exec("BEGIN IMMEDIATE");
        try {
          const clash = db.prepare(`SELECT id FROM appointments WHERE salon_id=? AND tech_id=?
            AND status IN ('booked','confirmed') AND starts_at IS NOT NULL AND starts_at<? AND ends_at>?`)
            .get(salon.id, offer.tech_id, offer.ends_at, offer.starts_at);
          if (clash) { db.exec("ROLLBACK"); return json(res, 409, { error: "That spot was just taken. You are still on the waitlist for the next opening." }); }
          let customerId = w.customer_id || "";
          if (!customerId) {
            const existing = customerByPhone(salon.id, normPhone(w.phone));
            if (existing) customerId = existing.id;
            else {
              customerId = id("cus_");
              db.prepare(`INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note)
                VALUES(?,?,?,?,?,0,0,0,?,?)`).run(customerId, salon.id, w.name, w.phone, offer.tech_id, w.sms_opt_in ? 1 : 0, "Từ danh sách chờ");
            }
          }
          aid = id("appt_");
          db.prepare(`INSERT INTO appointments(id,salon_id,customer_id,walkin_name,service_id,tech_id,when_text,starts_at,ends_at,status,deposit,created_at,source)
            VALUES(?,?,?,'',?,?,?,?,?,'confirmed',0,?,'waitlist')`)
            .run(aid, salon.id, customerId, offer.service_id, offer.tech_id, info.when_text, offer.starts_at, offer.ends_at, now());
          db.prepare("UPDATE waitlist_offers SET status='accepted',accepted_appointment_id=?,accepted_at=? WHERE id=?")
            .run(aid, Date.now(), offer.id);
          db.prepare("UPDATE waitlist SET status='booked' WHERE id=?").run(w.id);
          db.exec("COMMIT");
        } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
        systemAudit(salon.id, "Khách chờ nhận chỗ hủy", `${w.name} · ${info.service_name} · ${info.when_text}`);
        runReminders();
        return json(res, 201, { ok: true, ...info, status: "accepted" });
      }
      return json(res, 404, { error: "Not found." });
    }

    // Webhook Stripe của chính tiệm: xác thực chữ ký, chỉ đánh dấu cọc đã trả khi Stripe báo thành công.
    const stripeWh = p.match(/^\/api\/webhooks\/stripe\/([^/]+)$/);
    if (stripeWh && req.method === "POST") {
      const salon = db.prepare("SELECT * FROM salons WHERE slug=?").get(decodeURIComponent(stripeWh[1]));
      if (!salon) return json(res, 404, { error: "Salon not found." });
      const cfg = stripeConfig(salon.id);
      const raw = await readRawBody(req);
      if (!cfg?.webhookSecret || !stripeSignatureValid(raw, req.headers["stripe-signature"], cfg.webhookSecret))
        return json(res, 400, { error: "Invalid Stripe signature." });
      let event; try { event = JSON.parse(raw.toString("utf8")); } catch { return json(res, 400, { error: "Invalid event." }); }
      const obj = event.data?.object || {};
      if (["checkout.session.completed", "payment_intent.succeeded"].includes(event.type) &&
          obj.metadata?.salon_id === salon.id && obj.metadata?.group_id)
        markDepositPaid(salon.id, obj.metadata.group_id, obj.id || "");
      return json(res, 200, { received: true });
    }
    // --- v2.2 public preview + group booking ---
    const pubExtra = p.match(/^\/api\/public\/([^/]+)\/(catalog|catalog\/([^/]+)\/image|group-availability|book-group)$/);
    if (pubExtra) {
      const salon = db.prepare("SELECT * FROM salons WHERE slug=?").get(decodeURIComponent(pubExtra[1]));
      if (!salon) return json(res, 404, { error: "Salon not found." });
      ensureCatalog(salon);
      if (pubExtra[3] && req.method === "GET") {
        const item = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=? AND visible=1")
          .get(pubExtra[3], salon.id);
        if (!item?.image_data) return json(res, 404, { error: "Image not found." });
        res.writeHead(200, { "Content-Type": item.image_mime || "image/jpeg",
          "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
        return res.end(item.image_data);
      }
      if (pubExtra[2] === "catalog" && req.method === "GET") {
        const rlKey = "catalog|" + (req.socket.remoteAddress || "?") + "|" + salon.id;
        if (loginBlocked(rlKey)) return json(res, 429, { error: "Too many requests. Please wait a moment." });
        const qText = String(url.searchParams.get("q") || "").trim().toLowerCase();
        const category = String(url.searchParams.get("category") || "");
        const kind = String(url.searchParams.get("kind") || "");
        let items = db.prepare("SELECT * FROM catalog_items WHERE salon_id=? AND visible=1 ORDER BY sort_order,name")
          .all(salon.id).map(row => catalogPublicItem(salon, row));
        if (category && category !== "all") items = items.filter(x => x.category === category);
        if (kind && kind !== "all") items = items.filter(x => x.kind === kind);
        if (qText) items = items.filter(x => (x.name + " " + x.description + " " + x.category).toLowerCase().includes(qText));
        return json(res, 200, { salon_name: salonCleanName(salon), items,
          note: "Photos marked Illustration are sample artwork, not photos of this salon's work." });
      }
      if (pubExtra[2] === "group-availability" && req.method === "POST") {
        if (!salon.online_enabled) return json(res, 403, { error: "Online booking is currently turned off for this salon." });
        const b = await readBody(req);
        if (bodyError(res, b, "en")) return;
        const rlKey = "group-avail|" + (req.socket.remoteAddress || "?") + "|" + salon.id;
        if (loginBlocked(rlKey)) return json(res, 429, { error: "Too many requests. Please wait a few minutes." });
        try {
          const dateStr = String(b.date || "");
          if (!validDateStr(dateStr)) throw httpError(400, "Please pick a valid date.");
          const todayStr = salonDateStr(salon.timezone);
          const maxStr = salonDateStr(salon.timezone, Date.now() + salon.booking_max_days * 86400000);
          if (dateStr < todayStr || dateStr > maxStr)
            throw httpError(400, `Please book between today and ${salon.booking_max_days} days ahead.`);
          const guests = normalizeGuests(salon, b.guests);
          return json(res, 200, { date: dateStr, timezone: salon.timezone, party_size: guests.length,
            options: groupAvailability(salon, dateStr, guests, normPhone(b.phone)),
            deposit_policy: depositPolicyTextEn(salon) });
        } catch (e) { loginFailed(rlKey); return json(res, e.status || 400, { error: e.message }); }
      }
      if (pubExtra[2] === "book-group" && req.method === "POST") {
        if (!salon.online_enabled) return json(res, 403, { error: "Online booking is currently turned off for this salon." });
        const b = await readBody(req, 6 * 1024 * 1024);
        if (bodyError(res, b, "en", true)) return;
        const rlKey = "book-group|" + (req.socket.remoteAddress || "?") + "|" + normPhone(b.phone);
        if (loginBlocked(rlKey)) return json(res, 429, { error: "Too many booking attempts. Please wait a few minutes or call the salon." });
        try { return json(res, 201, await createOnlineBooking(salon, b, req)); }
        catch (e) { loginFailed(rlKey); return json(res, e.status || 400, { error: e.message }); }
      }
      return json(res, 404, { error: "Not found." });
    }
    const pub = p.match(/^\/api\/public\/([^/]+)(\/availability|\/book|\/waitlist)?$/);
    if (pub) {
      const salon = db.prepare("SELECT * FROM salons WHERE slug=?").get(decodeURIComponent(pub[1]));
      if (!salon) return json(res, 404, { error: "Salon not found." });
      if (!pub[2] && req.method === "GET") {
        ensureCatalog(salon);
        // Chỉ thông tin công khai: tên tiệm, dịch vụ, mẫu/gói đang hiện, tên thợ. Không khách/lương/doanh thu.
        return json(res, 200, { salon_name: salon.name.replace(" (demo)", ""), timezone: salon.timezone,
          salon_phone: salon.salon_phone || "", open_min: salon.open_min ?? 540, close_min: salon.close_min ?? 1140,
          hours_text: fmtClockMin(salon.open_min ?? 540) + " – " + fmtClockMin(salon.close_min ?? 1140),
          online_enabled: !!salon.online_enabled, booking_min_hours: salon.booking_min_hours, booking_max_days: salon.booking_max_days,
          deposit: { ...depositPolicy(salon), policy_text: depositPolicyTextEn(salon),
            payment_url: depositPolicy(salon).payment_url },
          photo_limits: { max_photos: 3, max_each_mb: 1.5, formats: ["JPG", "PNG", "WebP"] },
          catalog: db.prepare("SELECT * FROM catalog_items WHERE salon_id=? AND visible=1 ORDER BY sort_order,name")
            .all(salon.id).map(row => catalogPublicItem(salon, row)),
          services: db.prepare("SELECT id,name,price,mins FROM services WHERE salon_id=? ORDER BY price DESC").all(salon.id),
          techs: db.prepare("SELECT id,name,skills FROM techs WHERE salon_id=? AND status<>'off' ORDER BY name").all(salon.id)
            .map(t => ({ id: t.id, name: t.name, skills: JSON.parse(t.skills) })) });
      }
      if (pub[2] === "/availability" && req.method === "GET") {
        if (!salon.online_enabled) return json(res, 403, { error: "Online booking is currently turned off for this salon." });
        const service = db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(url.searchParams.get("service_id") || "", salon.id);
        const dateStr = url.searchParams.get("date") || "";
        if (!service) return json(res, 404, { error: "Service not found." });
        if (!validDateStr(dateStr)) return json(res, 400, { error: "Please pick a valid date." });
        const todayStr = salonDateStr(salon.timezone);
        const maxStr = salonDateStr(salon.timezone, Date.now() + salon.booking_max_days * 86400000);
        if (dateStr < todayStr || dateStr > maxStr)
          return json(res, 400, { error: `Please book between today and ${salon.booking_max_days} days ahead.` });
        const techId = url.searchParams.get("tech_id") || "";
        const seen = new Map();
        for (const sl of availableSlots(salon, service, dateStr, techId)) {
          if (techId) { seen.set(sl.starts_at, sl); }
          else if (!seen.has(sl.starts_at)) seen.set(sl.starts_at, { starts_at: sl.starts_at, label: sl.label });
        }
        return json(res, 200, { date: dateStr, timezone: salon.timezone, slots: [...seen.values()] });
      }
      if (pub[2] === "/book" && req.method === "POST") {
        if (!salon.online_enabled) return json(res, 403, { error: "Online booking is currently turned off for this salon." });
        const b = await readBody(req, 6 * 1024 * 1024);
        if (bodyError(res, b, "en", true)) return;
        const rlKey = "book|" + (req.socket.remoteAddress || "?") + "|" + normPhone(b.phone);
        if (loginBlocked(rlKey)) return json(res, 429, { error: "Too many booking attempts. Please wait a few minutes or call the salon." });
        try { return json(res, 201, await createOnlineBooking(salon, b, req)); }
        catch (e) { loginFailed(rlKey); return json(res, e.status || 400, { error: e.message }); }
      }
      if (pub[2] === "/waitlist" && req.method === "POST") {
        const b = await readBody(req);
        if (bodyError(res, b, "en")) return;
        const name = String(b.name || "").trim();
        const phoneNorm = normPhone(b.phone);
        const rlKey = "waitlist|" + (req.socket.remoteAddress || "?") + "|" + phoneNorm;
        if (loginBlocked(rlKey)) return json(res, 429, { error: "Too many attempts. Please wait a few minutes or call the salon." });
        const fail = (code, msg) => { loginFailed(rlKey); return json(res, code, { error: msg }); };
        if (!name) return fail(400, "Please enter your name.");
        if (phoneNorm.length < 10) return fail(400, "Please enter a valid mobile phone so we can text you.");
        if (!b.sms_opt_in) return fail(400, "Please tick the text box so we can text you when a spot opens.");
        const service = b.service_id ? db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(b.service_id, salon.id) : null;
        if (b.service_id && !service) return fail(404, "Service not found.");
        const techRow = b.tech_id ? db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.tech_id, salon.id) : null;
        if (b.tech_id && !techRow) return fail(404, "Technician not found.");
        if (b.date && !validDateStr(b.date)) return fail(400, "Please pick a valid date.");
        const dateStr = b.date || "";
        const existing = customerByPhone(salon.id, phoneNorm);
        const wid = id("wl_");
        db.prepare(`INSERT INTO waitlist(id,salon_id,customer_id,name,phone,service_id,tech_id,date_str,window_start_min,window_end_min,status,source,sms_opt_in,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,'waiting','online',1,?)`)
          .run(wid, salon.id, existing?.id || "", name, String(b.phone).trim(), b.service_id || "", b.tech_id || "",
            dateStr, Number.isFinite(+b.window_start_min) && b.window_start_min !== undefined && b.window_start_min !== "" ? +b.window_start_min : null,
            Number.isFinite(+b.window_end_min) && b.window_end_min !== undefined && b.window_end_min !== "" ? +b.window_end_min : null, Date.now());
        systemAudit(salon.id, "Khách tự vào danh sách chờ", `${name} · ${service?.name || "dịch vụ bất kỳ"}${dateStr ? " · " + dateStr : ""}`);
        return json(res, 201, { ok: true, message: "You're on the waitlist! We'll text you if a spot opens." });
      }
      return json(res, 404, { error: "Not found." });
    }

    // Webhook Twilio SMS: tin đến vào hộp thư 2 chiều + STOP/START/HELP/C/R.
    const wh = p.match(/^\/api\/webhooks\/twilio\/([^/]+)$/);
    if (wh && req.method === "POST") {
      const salon = db.prepare("SELECT * FROM salons WHERE slug=?").get(decodeURIComponent(wh[1]));
      const form = await readForm(req);
      if (!salon) return twiml(res);
      if (webhookRateLimited(req, wh[1])) { res.writeHead(429); return res.end("Too many requests"); }
      if (!twilioSignatureValid(req, salon, form)) { res.writeHead(403); return res.end("Invalid signature"); }
      const word = String(form.Body || "").trim().toUpperCase();
      const from = normPhone(form.From || "");
      if (from) {
        recordInbound(salon, from, form.Body || "", form.MessageSid || "");
        if (["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(word)) {
          setOptOut(salon.id, from);
          systemAudit(salon.id, "Khách nhắn STOP", `số …${from.slice(-4)} đã tắt nhận tin`);
        } else if (["START", "UNSTOP", "YES"].includes(word)) {
          clearOptOut(salon.id, from);
          systemAudit(salon.id, "Khách nhắn START", `số …${from.slice(-4)} bật lại nhận tin`);
        } else if (word === "HELP") {
          return twiml(res, `<Message>${xmlEsc(salon.name.replace(" (demo)", ""))}: book online at ${xmlEsc(bookingLink(salon, requestBase(req)))} or reply here and we will help. Reply STOP to opt out.</Message>`);
        } else if (word === "C") {
          const cust = customerByPhone(salon.id, from);
          if (cust) {
            const appt = db.prepare(`SELECT * FROM appointments WHERE salon_id=? AND customer_id=?
              AND status='booked' AND starts_at>? ORDER BY starts_at ASC`).get(salon.id, cust.id, Date.now());
            if (appt) {
              db.prepare("UPDATE appointments SET status='confirmed' WHERE id=?").run(appt.id);
              systemAudit(salon.id, "Khách xác nhận lịch qua SMS", `${cust.name} · ${appt.when_text}`);
              return twiml(res, `<Message>Thanks ${xmlEsc(cust.name.split(" ")[0])}, you're confirmed for ${xmlEsc(appt.when_text)}. See you soon!</Message>`);
            }
          }
        }
      }
      return twiml(res);
    }
    // Webhook Twilio Voice: cuộc gọi tới số Twilio của tiệm.
    // - Trong giờ mở cửa + có số thật của tiệm: chuyển cuộc gọi, không bắt máy thì nhắn lại.
    // - Ngoài giờ / không bắt máy / bận: tự nhắn lại kèm link đặt lịch.
    const whv = p.match(/^\/api\/webhooks\/twilio-voice\/([^/]+)$/);
    if (whv && req.method === "POST") {
      const salon = db.prepare("SELECT * FROM salons WHERE slug=?").get(decodeURIComponent(whv[1]));
      const form = await readForm(req);
      if (!salon) return twiml(res, "<Hangup/>");
      if (webhookRateLimited(req, "voice|" + whv[1])) { res.writeHead(429); return res.end("Too many requests"); }
      if (!twilioSignatureValid(req, salon, form)) { res.writeHead(403); return res.end("Invalid signature"); }
      const from = form.From || "";
      const salonName = salon.name.replace(" (demo)", "");
      if (form.DialCallStatus) { // kết quả chuyển cuộc gọi
        if (form.DialCallStatus === "completed") {
          db.prepare("INSERT INTO missed_calls(id,salon_id,phone,status,simulated,created_at) VALUES(?,?,?,'answered',0,?)")
            .run(id("mc_"), salon.id, normPhone(from), Date.now());
          return twiml(res, "<Hangup/>");
        }
        await handleMissedCall(salon, from, { base: requestBase(req) });
        return twiml(res, `<Say voice="alice">Sorry we missed you at ${xmlEsc(salonName)}. We just sent you a text with our booking link.</Say><Hangup/>`);
      }
      if (!salonOpenNow(salon) || inQuietHours(salon) || !salon.salon_phone) {
        await handleMissedCall(salon, from, { base: requestBase(req) });
        return twiml(res, `<Say voice="alice">Thanks for calling ${xmlEsc(salonName)}. We are with clients or closed right now, so we sent you a text with our booking link.</Say><Hangup/>`);
      }
      const action = "/api/webhooks/twilio-voice/" + encodeURIComponent(salon.slug);
      return twiml(res, `<Dial timeout="20" action="${xmlEsc(action)}" method="POST" callerId="${xmlEsc(form.To || "")}"><Number>${xmlEsc(salon.salon_phone)}</Number></Dial>`);
    }
    if (p === "/api/register" && req.method === "POST") {
      const b = await readBody(req);
      if (bodyError(res, b)) return;
      b.salonName = String(b.salonName || "").trim();
      b.email = String(b.email || "").trim().toLowerCase();
      if (!b.salonName || !EMAIL_RE.test(b.email) || typeof b.password !== "string" || b.password.length < 8)
        return json(res, 400, { error: "Cần tên tiệm, email hợp lệ (ví dụ: chu@tiem.com) và mật khẩu từ 8 ký tự." });
      if (db.prepare("SELECT id FROM users WHERE email=?").get(b.email))
        return json(res, 409, { error: "Email đã có tài khoản." });
      const salonId = id("sal_"), userId = id("usr_");
      const slug = slugify(b.salonName);
      db.prepare("INSERT INTO salons(id,name,timezone,created_at,slug,online_enabled) VALUES(?,?,?,?,?,1)").run(salonId, b.salonName, validTimezone(b.timezone) ? b.timezone : "America/Chicago", now(), slug);
      db.prepare("INSERT INTO users(id,salon_id,name,email,pass_hash,role,created_at) VALUES(?,?,?,?,?,?,?)").run(userId, salonId, b.name || "Chủ tiệm", b.email.toLowerCase(), hashPass(b.password), "owner", now());
      seedSalon(salonId);
      return json(res, 201, { token: newSession(userId), salonName: b.salonName, role: "owner", slug });
    }
    if (p === "/api/login" && req.method === "POST") {
      const b = await readBody(req);
      if (bodyError(res, b)) return;
      const rlKey = (req.socket.remoteAddress || "?") + "|" + String(b.email || "").toLowerCase();
      if (loginBlocked(rlKey)) return json(res, 429, { error: "Đăng nhập sai quá nhiều lần. Chờ 15 phút rồi thử lại." });
      const u = db.prepare("SELECT u.*, s.name salon_name FROM users u JOIN salons s ON s.id=u.salon_id WHERE u.email=?")
        .get(String(b.email || "").toLowerCase());
      if (!u || !checkPass(String(b.password || ""), u.pass_hash)) {
        loginFailed(rlKey);
        return json(res, 401, { error: "Sai email hoặc mật khẩu." });
      }
      if (!u.active) return json(res, 403, { error: "Tài khoản đã bị khóa. Liên hệ chủ tiệm để mở khóa." });
      loginFails.delete(rlKey);
      return json(res, 200, { token: newSession(u.id), salonName: u.salon_name, role: u.role, name: u.name });
    }

    if (p === "/api/forgot-password" && req.method === "POST") {
      const b = await readBody(req);
      if (bodyError(res, b)) return;
      const u = db.prepare("SELECT id, active FROM users WHERE email=?").get(String(b.email || "").toLowerCase());
      if (u && u.active) makeResetToken(u.id);
      // Token chỉ gửi qua email khi SMTP đã cấu hình trên VPS; API công khai không bao giờ trả token.
      // Trên demo chưa có SMTP: nhân viên nhờ chủ tiệm đặt lại trong tab Nhân viên.
      return json(res, 200, { ok: true, message: "Nếu email có tài khoản, mã đặt lại mật khẩu sẽ được gửi qua email khi hệ thống email đã cấu hình. Trên bản demo, nhờ chủ tiệm đặt lại giúp trong tab Nhân viên." });
    }
    if (p === "/api/reset-password" && req.method === "POST") {
      const b = await readBody(req);
      if (bodyError(res, b)) return;
      if (!b.token || !b.new_password || b.new_password.length < 8)
        return json(res, 400, { error: "Cần mã đặt lại và mật khẩu mới từ 8 ký tự." });
      const row = db.prepare("SELECT * FROM password_resets WHERE token_hash=?").get(sha256(String(b.token)));
      if (!row || row.used_at || row.expires_at < Date.now())
        return json(res, 400, { error: "Mã đặt lại không đúng hoặc đã hết hạn. Xin mã mới." });
      db.prepare("UPDATE users SET pass_hash=? WHERE id=?").run(hashPass(b.new_password), row.user_id);
      db.prepare("UPDATE password_resets SET used_at=? WHERE token_hash=?").run(Date.now(), row.token_hash);
      db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.user_id);
      return json(res, 200, { ok: true });
    }

    let m;
    const user = authUser(req);
    if (!user) return json(res, 401, { error: "Chưa đăng nhập." });
    const S = user.salon_id;
    const b = req.method === "GET" ? {} : await readBody(req, p.startsWith("/api/catalog") ? 3 * 1024 * 1024 : 1024 * 1024);
    if (bodyError(res, b, "vi", p.startsWith("/api/catalog"))) return;

    if (p === "/api/logout" && req.method === "POST") {
      db.prepare("DELETE FROM sessions WHERE token=?").run((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
      return json(res, 200, { ok: true });
    }
    if (p === "/api/change-password" && req.method === "POST") {
      const meRow = db.prepare("SELECT pass_hash FROM users WHERE id=?").get(user.id);
      if (!checkPass(String(b.current_password || ""), meRow.pass_hash))
        return json(res, 401, { error: "Mật khẩu hiện tại không đúng." });
      if (!b.new_password || b.new_password.length < 8)
        return json(res, 400, { error: "Mật khẩu mới cần từ 8 ký tự." });
      db.prepare("UPDATE users SET pass_hash=? WHERE id=?").run(hashPass(b.new_password), user.id);
      db.prepare("DELETE FROM sessions WHERE user_id=? AND token<>?").run(user.id,
        (req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
      return json(res, 200, { ok: true });
    }
    if (p === "/api/me") { const salon = db.prepare("SELECT timezone,slug,online_enabled,booking_min_hours,booking_max_days,salon_phone,open_min,close_min FROM salons WHERE id=?").get(S);
      return json(res, 200, { name: user.name, email: user.email, role: user.role, tech_id: user.tech_id || "", salonName: user.salon_name,
        salon_phone: salon?.salon_phone || "", open_min: salon?.open_min ?? 540, close_min: salon?.close_min ?? 1140,
        timezone: salon?.timezone || "America/Chicago", slug: salon?.slug || "",
        online_enabled: salon?.online_enabled ?? 1, booking_min_hours: salon?.booking_min_hours ?? 1,
        booking_max_days: salon?.booking_max_days ?? 30 }); }
    if (p === "/api/salon" && req.method === "PATCH") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm đổi được cài đặt tiệm." });
      const cur = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      const timezone = b.timezone !== undefined ? b.timezone : cur.timezone;
      if (!validTimezone(timezone)) return json(res, 400, { error: "Múi giờ không hợp lệ. Ví dụ: America/Chicago, America/New_York, America/Los_Angeles." });
      const online = b.online_enabled !== undefined ? (b.online_enabled ? 1 : 0) : cur.online_enabled;
      const minH = b.booking_min_hours !== undefined ? Math.min(72, Math.max(0, Math.round(+b.booking_min_hours))) : cur.booking_min_hours;
      const maxD = b.booking_max_days !== undefined ? Math.min(90, Math.max(1, Math.round(+b.booking_max_days))) : cur.booking_max_days;
      if (!Number.isFinite(minH) || !Number.isFinite(maxD)) return json(res, 400, { error: "Khoảng đặt trước không hợp lệ." });
      const name = b.name !== undefined ? String(b.name).trim() : cur.name;
      if (!name) return json(res, 400, { error: "Tên tiệm không được trống." });
      let reviewUrl = cur.google_review_url || "";
      if (b.google_review_url !== undefined) {
        reviewUrl = String(b.google_review_url || "").trim();
        if (reviewUrl && !/^https:\/\/[^\s]+$/.test(reviewUrl))
          return json(res, 400, { error: "Link review Google phải bắt đầu bằng https:// và không chứa khoảng trắng." });
      }
      const setupDone = b.setup_done !== undefined ? (b.setup_done ? 1 : 0) : (cur.setup_done || 0);
      const salonPhone = b.salon_phone !== undefined ? String(b.salon_phone || "").trim().slice(0, 32) : (cur.salon_phone || "");
      if (salonPhone && normPhone(salonPhone).length < 10)
        return json(res, 400, { error: "Số điện thoại tiệm cần ít nhất 10 số, hoặc để trống." });
      const openMin = b.open_min !== undefined ? Math.round(+b.open_min) : (cur.open_min ?? 540);
      const closeMin = b.close_min !== undefined ? Math.round(+b.close_min) : (cur.close_min ?? 1140);
      if (!(openMin >= 0 && openMin <= 1439) || !(closeMin >= 0 && closeMin <= 1439) || closeMin <= openMin)
        return json(res, 400, { error: "Giờ mở cửa phải trước giờ đóng cửa trong cùng một ngày." });
      db.prepare("UPDATE salons SET name=?,timezone=?,online_enabled=?,booking_min_hours=?,booking_max_days=?,google_review_url=?,setup_done=?,salon_phone=?,open_min=?,close_min=? WHERE id=?")
        .run(name, timezone, online, minH, maxD, reviewUrl, setupDone, salonPhone, openMin, closeMin, S);
      audit(user, "Đổi cài đặt tiệm", `online=${online} · đặt trước ${minH}h–${maxD} ngày · ${timezone}${reviewUrl ? " · đã có link review" : ""}`);
      return json(res, 200, { ok: true, name, timezone, online_enabled: online, booking_min_hours: minH, booking_max_days: maxD, slug: cur.slug, google_review_url: reviewUrl, setup_done: setupDone, salon_phone: salonPhone, open_min: openMin, close_min: closeMin });
    }
    m = p.match(/^\/api\/techs\/([^/]+)\/schedule$/);
    if (m && req.method === "PUT") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không tự sửa được giờ làm việc." });
      const techRow = db.prepare("SELECT * FROM techs WHERE id=? AND salon_id=?").get(m[1], S);
      if (!techRow) return json(res, 404, { error: "Không thấy thợ." });
      const days = Array.isArray(b.days) ? b.days : [];
      const offs = Array.isArray(b.days_off) ? b.days_off : [];
      for (const d of days) {
        if (!(d.weekday >= 0 && d.weekday <= 6) || !(d.start_min >= 0) || !(d.end_min <= 1440) || !(d.end_min > d.start_min))
          return json(res, 400, { error: "Giờ làm việc không hợp lệ: giờ kết thúc phải sau giờ bắt đầu." });
      }
      for (const d of offs) if (!validDateStr(d)) return json(res, 400, { error: "Ngày nghỉ không hợp lệ." });
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM tech_schedules WHERE salon_id=? AND tech_id=?").run(S, m[1]);
        db.prepare("DELETE FROM tech_days_off WHERE salon_id=? AND tech_id=?").run(S, m[1]);
        const ins = db.prepare("INSERT INTO tech_schedules(id,salon_id,tech_id,weekday,start_min,end_min) VALUES(?,?,?,?,?,?)");
        for (const d of days) ins.run(id("sch_"), S, m[1], Math.round(d.weekday), Math.round(d.start_min), Math.round(d.end_min));
        const insOff = db.prepare("INSERT OR IGNORE INTO tech_days_off(id,salon_id,tech_id,date_str) VALUES(?,?,?,?)");
        for (const d of offs) insOff.run(id("off_"), S, m[1], d);
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      audit(user, "Đặt giờ làm việc thợ", `${techRow.name} · ${days.length} ngày/tuần · ${offs.length} ngày nghỉ`);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/reminders/run" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không chạy nhắc hẹn hàng loạt được." });
      return json(res, 200, { ok: true, queued: runReminders() });
    }
    if (p === "/api/state") return json(res, 200, salonState(S, user.role, user.id));

    // --- v2.2: preview catalog, cọc, ảnh mẫu, lịch nhóm ---
    if (p === "/api/catalog" && req.method === "GET") {
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S); ensureCatalog(salon);
      return json(res, 200, { items: db.prepare("SELECT * FROM catalog_items WHERE salon_id=? ORDER BY sort_order,name")
        .all(S).map(catalogOwnerItem) });
    }
    if (p === "/api/catalog" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không quản lý được trang xem trước." });
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S); ensureCatalog(salon);
      try {
        const item = validateCatalogInput(salon, b);
        item.service_id = syncCatalogService(salon, item);
        const cid = id("cat_");
        db.prepare(`INSERT INTO catalog_items(id,salon_id,kind,name,description,category,price,duration_mins,
          extra_price,extra_mins,service_id,included_service_ids,featured,is_new,seasonal,visible,sort_order,
          image_mime,image_data,image_alt,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(cid, S, item.kind, item.name, item.description, item.category, item.price, item.duration_mins,
            item.extra_price, item.extra_mins, item.service_id, JSON.stringify(item.included_service_ids),
            item.featured ? 1 : 0, item.is_new ? 1 : 0, item.seasonal ? 1 : 0, item.visible ? 1 : 0,
            item.sort_order, item.image?.mime || "", item.image?.data || null, item.image_alt, now(), now());
        audit(user, "Thêm mục xem trước", `${item.kind} · ${item.name}`);
        return json(res, 201, { id: cid, service_id: item.service_id });
      } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }
    if (p === "/api/catalog/reorder" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không quản lý được trang xem trước." });
      const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
      db.exec("BEGIN");
      try {
        ids.forEach((cid, i) => db.prepare("UPDATE catalog_items SET sort_order=?,updated_at=? WHERE id=? AND salon_id=?")
          .run((i + 1) * 10, now(), cid, S));
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      audit(user, "Sắp xếp trang xem trước", ids.length + " mục");
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/catalog\/([^/]+)\/image$/);
    if (m && req.method === "GET") {
      const item = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=?").get(m[1], S);
      if (!item?.image_data) return json(res, 404, { error: "Không thấy ảnh mẫu." });
      res.writeHead(200, { "Content-Type": item.image_mime || "image/jpeg",
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
      return res.end(item.image_data);
    }
    m = p.match(/^\/api\/catalog\/([^/]+)$/);
    if (m && req.method === "PATCH") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không quản lý được trang xem trước." });
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      const existing = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=?").get(m[1], S);
      if (!existing) return json(res, 404, { error: "Không thấy mục xem trước trong tiệm này." });
      try {
        const item = validateCatalogInput(salon, b, existing);
        item.service_id = syncCatalogService(salon, item);
        db.prepare(`UPDATE catalog_items SET kind=?,name=?,description=?,category=?,price=?,duration_mins=?,
          extra_price=?,extra_mins=?,service_id=?,included_service_ids=?,featured=?,is_new=?,seasonal=?,
          visible=?,sort_order=?,image_mime=?,image_data=?,image_alt=?,updated_at=? WHERE id=? AND salon_id=?`)
          .run(item.kind, item.name, item.description, item.category, item.price, item.duration_mins,
            item.extra_price, item.extra_mins, item.service_id, JSON.stringify(item.included_service_ids),
            item.featured ? 1 : 0, item.is_new ? 1 : 0, item.seasonal ? 1 : 0, item.visible ? 1 : 0,
            item.sort_order, item.image?.mime || existing.image_mime || "",
            item.image?.data || existing.image_data || null, item.image_alt, now(), m[1], S);
        audit(user, "Sửa mục xem trước", `${item.kind} · ${item.name}${item.visible ? "" : " · đang ẩn"}`);
        return json(res, 200, { ok: true, service_id: item.service_id });
      } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }
    if (m && req.method === "DELETE") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không quản lý được trang xem trước." });
      const existing = db.prepare("SELECT * FROM catalog_items WHERE id=? AND salon_id=?").get(m[1], S);
      if (!existing) return json(res, 404, { error: "Không thấy mục xem trước trong tiệm này." });
      db.prepare("DELETE FROM catalog_items WHERE id=? AND salon_id=?").run(m[1], S);
      audit(user, "Xóa mục xem trước", `${existing.kind} · ${existing.name}`);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/settings/deposit" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm xem được cấu hình cọc." });
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      return json(res, 200, { ...depositPolicy(salon), policy_text_en: depositPolicyTextEn(salon),
        stripe_webhook_url: requestBase(req) + "/api/webhooks/stripe/" + salon.slug,
        note: "Tiền cọc đi qua cổng/link của chính tiệm. Hệ thống không giữ tiền khách và chỉ ghi đã nhận khi Stripe báo thành công hoặc chủ xác nhận." });
    }
    if (p === "/api/settings/deposit" && req.method === "PUT") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm cài đặt được chính sách cọc." });
      const cur = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      const type = b.type === "percent" ? "percent" : "fixed";
      const value = Math.max(0, Math.min(type === "percent" ? 100 : 1000, +b.value || 0));
      const applies = DEPOSIT_APPLIES.includes(b.applies) ? b.applies : "new_or_long";
      const paymentUrl = String(b.payment_url ?? cur.deposit_payment_url ?? "").trim();
      if (paymentUrl && !/^https:\/\/[^\s]+$/.test(paymentUrl))
        return json(res, 400, { error: "Link thanh toán của tiệm phải bắt đầu bằng https:// và không chứa khoảng trắng." });
      const stripeSecret = String(b.stripe_secret_key || "").trim();
      const stripeWebhook = String(b.stripe_webhook_secret || "").trim();
      if (stripeSecret && !/^(sk|rk)_(test|live)_/.test(stripeSecret))
        return json(res, 400, { error: "Stripe secret key phải bắt đầu bằng sk_test_, sk_live_, rk_test_ hoặc rk_live_." });
      if (stripeWebhook && !/^whsec_/.test(stripeWebhook))
        return json(res, 400, { error: "Stripe webhook secret phải bắt đầu bằng whsec_." });
      db.prepare(`UPDATE salons SET deposit_enabled=?,deposit_type=?,deposit_value=?,deposit_applies=?,
        deposit_long_mins=?,deposit_cancel_hours=?,deposit_payment_url=?,deposit_provider=?,
        stripe_secret_enc=?,stripe_webhook_secret_enc=? WHERE id=?`).run(
        b.enabled ? 1 : 0, type, value, applies,
        Math.min(240, Math.max(15, Math.round(+b.long_mins || 75))),
        Math.min(168, Math.max(0, Math.round(b.cancel_hours ?? 24))),
        paymentUrl, String(b.provider || (stripeSecret || cur.stripe_secret_enc ? "stripe" : paymentUrl ? "payment_link" : "")).slice(0, 40),
        b.clear_stripe ? "" : stripeSecret ? encryptSecret(stripeSecret) : cur.stripe_secret_enc,
        b.clear_stripe ? "" : stripeWebhook ? encryptSecret(stripeWebhook) : cur.stripe_webhook_secret_enc, S);
      audit(user, "Cài đặt chính sách cọc",
        `${b.enabled ? "bật" : "tắt"} · ${type === "percent" ? value + "%" : "$" + value} · ${applies}${paymentUrl ? " · có link thanh toán" : ""}${stripeSecret ? " · đã cập nhật Stripe key (mã hóa)" : ""}`);
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      return json(res, 200, { ok: true, ...depositPolicy(salon), policy_text_en: depositPolicyTextEn(salon) });
    }
    m = p.match(/^\/api\/appointments\/([^/]+)\/photos\/([^/]+)$/);
    if (m && (req.method === "GET" || req.method === "DELETE")) {
      const appt = db.prepare("SELECT * FROM appointments WHERE id=? AND salon_id=?").get(m[1], S);
      if (!appt) return json(res, 404, { error: "Không thấy lịch hẹn trong tiệm này." });
      if (user.role === "tech" && appt.tech_id !== (user.tech_id || ""))
        return json(res, 403, { error: "Thợ chỉ xem ảnh mẫu của lịch được giao cho mình." });
      const photo = db.prepare("SELECT * FROM appointment_photos WHERE id=? AND appointment_id=? AND salon_id=?")
        .get(m[2], m[1], S);
      if (!photo) return json(res, 404, { error: "Không thấy ảnh mẫu." });
      if (req.method === "DELETE") {
        if (user.role === "tech") return json(res, 403, { error: "Thợ không xóa được ảnh mẫu khách gửi." });
        db.prepare("DELETE FROM appointment_photos WHERE id=? AND salon_id=?").run(m[2], S);
        audit(user, "Xóa ảnh mẫu khách gửi", appt.guest_name || appt.walkin_name || appt.when_text);
        return json(res, 200, { ok: true });
      }
      db.prepare("UPDATE appointment_photos SET viewed_at=COALESCE(viewed_at,?) WHERE id=?").run(Date.now(), m[2]);
      res.writeHead(200, { "Content-Type": photo.mime, "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff" });
      return res.end(photo.data);
    }
    const depositAction = (rows, action) => {
      const nowMs = Date.now();
      for (const a of rows) {
        if (action === "confirm_paid" && a.deposit_status === "pending")
          db.prepare("UPDATE appointments SET deposit_status='paid',deposit_paid_at=? WHERE id=?").run(nowMs, a.id);
        else if (action === "refund" && ["paid", "refund_pending"].includes(a.deposit_status))
          db.prepare("UPDATE appointments SET deposit_status='refunded',deposit_refunded_at=? WHERE id=?").run(nowMs, a.id);
        else if (action === "forfeit" && ["paid", "pending"].includes(a.deposit_status))
          db.prepare("UPDATE appointments SET deposit_status='forfeited',deposit_forfeited_at=? WHERE id=?").run(nowMs, a.id);
        else if (action === "waive" && a.deposit_status === "pending")
          db.prepare("UPDATE appointments SET deposit_status='waived' WHERE id=?").run(a.id);
      }
    };
    m = p.match(/^\/api\/appointments\/([^/]+)\/deposit$/);
    if (m && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xử lý được cọc." });
      if (["refund", "forfeit"].includes(b.action) && user.role !== "owner")
        return json(res, 403, { error: "Chỉ chủ tiệm hoàn/mất cọc được." });
      const appt = db.prepare("SELECT * FROM appointments WHERE id=? AND salon_id=?").get(m[1], S);
      if (!appt) return json(res, 404, { error: "Không thấy lịch hẹn trong tiệm này." });
      if (!["confirm_paid", "refund", "forfeit", "waive"].includes(b.action))
        return json(res, 400, { error: "Thao tác cọc không hợp lệ." });
      depositAction([appt], b.action);
      const after = db.prepare("SELECT deposit_status,deposit_amount FROM appointments WHERE id=?").get(m[1]);
      audit(user, "Xử lý cọc lịch hẹn", `${appt.guest_name || appt.walkin_name || "khách"} · $${after.deposit_amount} · ${b.action} → ${after.deposit_status}`);
      return json(res, 200, { ok: true, ...after });
    }
    m = p.match(/^\/api\/booking-groups\/([^/]+)\/(cancel|deposit)$/);
    if (m && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không hủy/xử lý cọc cả nhóm được." });
      const group = db.prepare("SELECT * FROM booking_groups WHERE id=? AND salon_id=?").get(m[1], S);
      if (!group) return json(res, 404, { error: "Không thấy lịch nhóm trong tiệm này." });
      const rows = db.prepare("SELECT * FROM appointments WHERE salon_id=? AND group_id=? ORDER BY starts_at").all(S, m[1]);
      if (m[2] === "deposit") {
        if (["refund", "forfeit"].includes(b.action) && user.role !== "owner")
          return json(res, 403, { error: "Chỉ chủ tiệm hoàn/mất cọc được." });
        if (!["confirm_paid", "refund", "forfeit", "waive"].includes(b.action))
          return json(res, 400, { error: "Thao tác cọc không hợp lệ." });
        depositAction(rows, b.action);
        const statuses = [...new Set(db.prepare("SELECT deposit_status FROM appointments WHERE group_id=? AND salon_id=?").all(m[1], S).map(x => x.deposit_status))];
        db.prepare("UPDATE booking_groups SET deposit_status=? WHERE id=?")
          .run(statuses.length === 1 ? statuses[0] : "mixed", m[1]);
        audit(user, "Xử lý cọc lịch nhóm", `${group.lead_name} · $${group.deposit_total} · ${b.action}`);
        return json(res, 200, { ok: true, deposit_status: statuses.length === 1 ? statuses[0] : "mixed" });
      }
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      let cancelled = 0;
      for (const a of rows) {
        if (!["booked", "confirmed"].includes(a.status)) continue;
        db.prepare("UPDATE appointments SET status='cancelled' WHERE id=?").run(a.id);
        applyDepositOnStatus(a, "cancelled");
        cancelled++;
        await offerWaitlistForSlot(salon, a, requestBase(req));
      }
      db.prepare("UPDATE booking_groups SET status='cancelled' WHERE id=?").run(m[1]);
      audit(user, "Hủy cả lịch nhóm", `${group.lead_name} · ${cancelled}/${group.party_size} khách · ảnh mẫu đã xóa theo chính sách`);
      return json(res, 200, { ok: true, cancelled });
    }

    // --- v0.6: tài khoản nhân viên (chỉ chủ), báo cáo, nhật ký, tìm khách ---
    if (p === "/api/staff" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm quản lý được tài khoản nhân viên." });
      return json(res, 200, { staff: db.prepare(
        "SELECT id,name,email,role,active,tech_id,created_at FROM users WHERE salon_id=? ORDER BY created_at").all(S) });
    }
    if (p === "/api/staff" && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm tạo được tài khoản nhân viên." });
      const email = String(b.email || "").trim().toLowerCase();
      if (!b.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !b.password || b.password.length < 8)
        return json(res, 400, { error: "Cần tên, email hợp lệ và mật khẩu tạm từ 8 ký tự." });
      if (!["receptionist", "tech"].includes(b.role))
        return json(res, 400, { error: "Vai trò chỉ là lễ tân (receptionist) hoặc thợ (tech)." });
      if (db.prepare("SELECT id FROM users WHERE email=?").get(email))
        return json(res, 409, { error: "Email này đã có tài khoản trong hệ thống. Dùng email khác cho nhân viên." });
      const techId = b.role === "tech" ? String(b.tech_id || "") : "";
      if (techId && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(techId, S))
        return json(res, 404, { error: "Không thấy thợ để gắn tài khoản trong tiệm này." });
      const uid = id("usr_");
      db.prepare("INSERT INTO users(id,salon_id,name,email,pass_hash,role,created_at,active,tech_id) VALUES(?,?,?,?,?,?,?,1,?)")
        .run(uid, S, String(b.name).trim(), email, hashPass(b.password), b.role, now(), techId);
      audit(user, "Tạo tài khoản nhân viên", `${b.name} <${email}> · ${b.role === "tech" ? "thợ" : "lễ tân"}`);
      return json(res, 201, { id: uid });
    }
    m = p.match(/^\/api\/staff\/([^/]+)$/);
    if (m && req.method === "PATCH") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm khóa/mở khóa được tài khoản." });
      const target = db.prepare("SELECT * FROM users WHERE id=? AND salon_id=?").get(m[1], S);
      if (!target) return json(res, 404, { error: "Không thấy tài khoản trong tiệm này." });
      if (target.id === user.id) return json(res, 400, { error: "Không tự khóa tài khoản của chính mình." });
      if (target.role === "owner") return json(res, 400, { error: "Không khóa được tài khoản chủ tiệm." });
      if (b.tech_id !== undefined && b.active === undefined) {
        const techId = String(b.tech_id || "");
        if (techId && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(techId, S))
          return json(res, 404, { error: "Không thấy thợ để gắn tài khoản trong tiệm này." });
        db.prepare("UPDATE users SET tech_id=? WHERE id=? AND salon_id=?").run(techId, m[1], S);
        audit(user, "Gắn tài khoản thợ", `${target.name} → ${techId || "chưa gắn"}`);
        return json(res, 200, { ok: true, tech_id: techId });
      }
      const active = b.active ? 1 : 0;
      db.prepare("UPDATE users SET active=? WHERE id=? AND salon_id=?").run(active, m[1], S);
      if (!active) db.prepare("DELETE FROM sessions WHERE user_id=?").run(m[1]);
      audit(user, active ? "Mở khóa tài khoản" : "Khóa tài khoản", `${target.name} <${target.email}>`);
      return json(res, 200, { ok: true, active });
    }
    m = p.match(/^\/api\/staff\/([^/]+)\/reset-password$/);
    if (m && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm đặt lại mật khẩu cho nhân viên." });
      const target = db.prepare("SELECT * FROM users WHERE id=? AND salon_id=?").get(m[1], S);
      if (!target) return json(res, 404, { error: "Không thấy tài khoản trong tiệm này." });
      if (!b.new_password || b.new_password.length < 8)
        return json(res, 400, { error: "Mật khẩu mới cần từ 8 ký tự." });
      db.prepare("UPDATE users SET pass_hash=? WHERE id=?").run(hashPass(b.new_password), m[1]);
      db.prepare("DELETE FROM sessions WHERE user_id=?").run(m[1]);
      audit(user, "Đặt lại mật khẩu nhân viên", `${target.name} <${target.email}>`);
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/staff\/([^/]+)\/reset-token$/);
    if (m && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm tạo được mã đặt lại mật khẩu." });
      const target = db.prepare("SELECT * FROM users WHERE id=? AND salon_id=?").get(m[1], S);
      if (!target) return json(res, 404, { error: "Không thấy tài khoản trong tiệm này." });
      const token = makeResetToken(m[1]);
      audit(user, "Tạo mã đặt lại mật khẩu", `${target.name} <${target.email}>`);
      return json(res, 201, { token, expires_in_mins: 60 });
    }
    if (p === "/api/report" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được báo cáo doanh thu/lương của tiệm." });
      const daysParam = url.searchParams.get("days");
      if (daysParam !== null && !["7", "30"].includes(daysParam))
        return json(res, 400, { error: "Kỳ báo cáo chỉ là 7 hoặc 30 ngày." });
      const days = daysParam === "30" ? 30 : 7;
      const cutoffMs = Date.now() - days * 24 * 3600 * 1000;
      const cutoffIso = new Date(cutoffMs).toISOString();
      const tickets = db.prepare("SELECT * FROM tickets WHERE salon_id=? AND created_at>=? AND voided_at IS NULL").all(S, cutoffIso);
      const revenue = tickets.reduce((a, k) => a + k.amount, 0);
      const tips = tickets.reduce((a, k) => a + k.tip, 0);
      const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? ORDER BY name").all(S);
      const byTech = techs.map(t => {
        const mine = tickets.filter(k => k.tech_id === t.id);
        const sales = mine.reduce((a, k) => a + k.amount, 0);
        const tip = mine.reduce((a, k) => a + k.tip, 0);
        const commission = money2(sales * t.split_pct / 100);
        return { tech_id: t.id, name: t.name, split_pct: t.split_pct, bills: mine.length,
          sales: money2(sales), tip: money2(tip), commission, pay: money2(commission + tip) };
      }).filter(x => x.bills > 0);
      const appts = db.prepare("SELECT status, COUNT(*) c FROM appointments WHERE salon_id=? AND starts_at>=? AND starts_at<=? GROUP BY status")
        .all(S, cutoffMs, Date.now());
      const apptCount = (st) => (appts.find(a => a.status === st) || {}).c || 0;
      const upcoming = db.prepare("SELECT COUNT(*) c FROM appointments WHERE salon_id=? AND starts_at>? AND status IN ('booked','confirmed')")
        .get(S, Date.now()).c;
      const lapsed = db.prepare("SELECT id,name,phone,last_visit_days,last_visit_at,sms_opt_in FROM customers WHERE salon_id=?").all(S)
        .map(c => ({ ...c, last_visit_days: lastVisitDays(c) })).filter(c => c.last_visit_days >= 45)
        .sort((a, b) => b.last_visit_days - a.last_visit_days);
      const queued = db.prepare("SELECT COUNT(*) c FROM messages WHERE salon_id=? AND status='queued'").get(S).c;
      return json(res, 200, { days, revenue: money2(revenue), tips: money2(tips), bills: tickets.length,
        avg_ticket: tickets.length ? revenue / tickets.length : 0,
        by_tech: byTech,
        appointments: { done: apptCount("done"), noshow: apptCount("noshow"), cancelled: apptCount("cancelled"),
          confirmed: apptCount("confirmed"), booked: apptCount("booked"), upcoming },
        lapsed_count: lapsed.length, lapsed, queued_messages: queued });
    }
    if (p === "/api/audit" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm xem được nhật ký thao tác." });
      return json(res, 200, { entries: db.prepare(
        "SELECT actor_name,action,detail,created_at FROM audit_log WHERE salon_id=? ORDER BY created_at DESC, rowid DESC LIMIT 200").all(S) });
    }
    if (p === "/api/customers" && req.method === "GET") {
      const q = "%" + String(url.searchParams.get("q") || "").trim() + "%";
      // Thợ tìm theo tên thôi (không dò số điện thoại) và nhận bản đã che như salonState.
      const rows = user.role === "tech"
        ? db.prepare("SELECT * FROM customers WHERE salon_id=? AND name LIKE ?").all(S, q)
        : db.prepare("SELECT * FROM customers WHERE salon_id=? AND (name LIKE ? OR phone LIKE ?)").all(S, q, q);
      return json(res, 200, { customers: rows
        .map(c => { const out = { ...c, last_visit_days: lastVisitDays(c) };
          if (user.role === "tech") { out.phone = ""; delete out.spent; delete out.note; }
          return out; })
        .sort((a, b) => b.last_visit_days - a.last_visit_days) });
    }


    if (p === "/api/techs" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không tạo được hồ sơ thợ mới." });
      if (!b.name) return json(res, 400, { error: "Thiếu tên thợ." });
      const skills = Array.isArray(b.skills) ? b.skills.map(String) : [];
      const validSkills = new Set(db.prepare("SELECT id FROM services WHERE salon_id=?").all(S).map(x => x.id));
      if (skills.some(x => !validSkills.has(x)))
        return json(res, 404, { error: "Có dịch vụ trong kỹ năng không thuộc tiệm này." });
      const tid = id("tech_");
      db.prepare("INSERT INTO techs(id,salon_id,name,skills,split_pct,turns_today,status) VALUES(?,?,?,?,?,0,'free')")
        .run(tid, S, b.name, JSON.stringify(skills), Math.min(90, Math.max(10, +b.split_pct || 60)));
      audit(user, "Thêm thợ", b.name);
      return json(res, 201, { id: tid });
    }
    m = p.match(/^\/api\/techs\/([^/]+)\/status$/);
    if (m && req.method === "PATCH") {
      if (user.role === "tech" && m[1] !== (user.tech_id || ""))
        return json(res, 403, { error: "Thợ chỉ đổi trạng thái của chính mình." });
      if (!["free", "busy", "off"].includes(b.status)) return json(res, 400, { error: "Trạng thái không hợp lệ." });
      const r = db.prepare("UPDATE techs SET status=?, status_since=? WHERE id=? AND salon_id=?").run(b.status, Date.now(), m[1], S);
      return r.changes ? json(res, 200, { ok: true }) : json(res, 404, { error: "Không thấy thợ." });
    }
    if (p === "/api/customers" && req.method === "POST") {
      if (!b.name) return json(res, 400, { error: "Thiếu tên khách." });
      if (b.pref_tech_id && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.pref_tech_id, S))
        return json(res, 404, { error: "Không thấy thợ quen trong tiệm này." });
      const cid = id("cus_");
      db.prepare(`INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note)
        VALUES(?,?,?,?,?,0,0,0,?,?)`).run(cid, S, b.name, b.phone || "", b.pref_tech_id || "", b.sms_opt_in ? 1 : 0, b.note || "");
      audit(user, "Thêm khách", b.name);
      return json(res, 201, { id: cid });
    }
    if (p === "/api/appointments" && req.method === "POST") {
      if (!b.service_id || (!b.starts_at && !b.when_text)) return json(res, 400, { error: "Thiếu dịch vụ hoặc thời gian hẹn." });
      const service = db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(b.service_id, S);
      if (!service) return json(res, 404, { error: "Không thấy dịch vụ trong tiệm này." });
      if (b.customer_id && !db.prepare("SELECT id FROM customers WHERE id=? AND salon_id=?").get(b.customer_id, S))
        return json(res, 404, { error: "Không thấy khách trong tiệm này." });
      if (b.tech_id && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.tech_id, S))
        return json(res, 404, { error: "Không thấy thợ trong tiệm này." });
      const depositAmt = b.deposit === undefined || b.deposit === "" ? 0 : Number(b.deposit);
      if (!Number.isFinite(depositAmt) || depositAmt < 0 || depositAmt > 100000)
        return json(res, 400, { error: "Tiền cọc phải là số từ 0 đến 100000 USD." });
      const salon = db.prepare("SELECT timezone FROM salons WHERE id=?").get(S);
      const tz = salon?.timezone || "America/Chicago";
      let startsAt = null, endsAt = null, whenText = b.when_text || "";
      if (b.starts_at) {
        startsAt = typeof b.starts_at === "number" ? b.starts_at : Date.parse(b.starts_at);
        if (!Number.isFinite(startsAt)) return json(res, 400, { error: "Thời gian hẹn không đọc được." });
        if (startsAt < Date.now() - 5 * 60000) return json(res, 400, { error: "Không đặt lịch vào quá khứ." });
        endsAt = startsAt + service.mins * 60000;
        whenText = fmtWhen(startsAt, tz);
        if (b.tech_id) {
          const clash = db.prepare(`SELECT id FROM appointments WHERE salon_id=? AND tech_id=? AND status IN ('booked','confirmed')
            AND starts_at IS NOT NULL AND starts_at < ? AND ends_at > ?`).get(S, b.tech_id, endsAt, startsAt);
          if (clash) return json(res, 409, { error: "Thợ này đã có khách trùng giờ đó. Chọn giờ hoặc thợ khác." });
          const shiftCheck = techInShiftAt({ id: S, timezone: tz }, b.tech_id, startsAt, service.mins);
          if (!shiftCheck.ok && !b.override_shift) {
            const techRow = db.prepare("SELECT name FROM techs WHERE id=? AND salon_id=?").get(b.tech_id, S);
            return json(res, 409, { error: `Thợ ${techRow?.name || ""} ${shiftCheck.reason} lúc đó theo giờ làm việc đã khai. Đổi giờ/thợ, hoặc xác nhận ghi đè.`, code: "OUT_OF_SHIFT" });
          }
        }
      }
      const aid = id("appt_");
      db.prepare(`INSERT INTO appointments(id,salon_id,customer_id,walkin_name,service_id,tech_id,when_text,starts_at,ends_at,status,deposit,created_at,deposit_amount,deposit_status)
        VALUES(?,?,?,?,?,?,?,?,?,'booked',?,?,?,?)`).run(aid, S, b.customer_id || "", b.walkin_name || "", b.service_id, b.tech_id || "", whenText, startsAt, endsAt, money2(depositAmt), now(), money2(depositAmt), depositAmt > 0 ? "pending" : "not_required");
      audit(user, "Đặt lịch hẹn", `${b.walkin_name || "khách"} · ${service.name} · ${whenText}`);
      const queued = runReminders();
      return json(res, 201, { id: aid, starts_at: startsAt, ends_at: endsAt, when_text: whenText, reminders_queued: queued });
    }
    m = p.match(/^\/api\/appointments\/([^/]+)$/);
    if (m && req.method === "PATCH") {
      if (!["booked", "confirmed", "done", "noshow", "cancelled"].includes(b.status))
        return json(res, 400, { error: "Trạng thái không hợp lệ." });
      const prev = db.prepare("SELECT * FROM appointments WHERE id=? AND salon_id=?").get(m[1], S);
      if (!prev) return json(res, 404, { error: "Không thấy lịch hẹn." });
      if (user.role === "tech" && prev.tech_id !== (user.tech_id || ""))
        return json(res, 403, { error: "Thợ chỉ đổi trạng thái lịch được giao cho mình." });
      const r = db.prepare("UPDATE appointments SET status=? WHERE id=? AND salon_id=?").run(b.status, m[1], S);
      if (!r.changes) return json(res, 404, { error: "Không thấy lịch hẹn." });
      const depositStatus = applyDepositOnStatus(prev, b.status);
      audit(user, "Đổi trạng thái lịch hẹn", `${b.status}${prev.deposit_amount ? " · cọc " + depositStatus : ""}${b.status === "cancelled" ? " · ảnh mẫu đã xóa" : ""}`);
      let waitlistOffer = null;
      if (["cancelled", "noshow"].includes(b.status) && prev && ["booked", "confirmed"].includes(prev.status)) {
        const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
        waitlistOffer = await offerWaitlistForSlot(salon, prev, requestBase(req));
      }
      return json(res, 200, { ok: true, deposit_status: depositStatus, waitlist_offer: waitlistOffer
        ? { name: waitlistOffer.name, sent: !!waitlistOffer.sent,
            message: waitlistOffer.sent ? "Đã nhắn mời khách " + waitlistOffer.name + " trong danh sách chờ nhận chỗ này (hạn 30 phút)."
              : "Đã xếp tin mời khách " + waitlistOffer.name + " trong danh sách chờ nhận chỗ này (chưa gửi thật vì chưa cấu hình Twilio, hạn 30 phút)." }
        : null });
    }
    if (p === "/api/queue" && req.method === "POST") {
      if (!b.customer_name || !b.service_id) return json(res, 400, { error: "Thiếu tên khách hoặc dịch vụ." });
      if (!db.prepare("SELECT id FROM services WHERE id=? AND salon_id=?").get(b.service_id, S))
        return json(res, 404, { error: "Không thấy dịch vụ trong tiệm này." });
      if (b.request_tech_id && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.request_tech_id, S))
        return json(res, 404, { error: "Không thấy thợ được chỉ định trong tiệm này." });
      const qid = id("q_");
      db.prepare("INSERT INTO queue(id,salon_id,customer_name,service_id,request_tech_id,created_at) VALUES(?,?,?,?,?,?)")
        .run(qid, S, b.customer_name, b.service_id, b.request_tech_id || "", Date.now());
      const s = suggestTech(S, b.service_id, b.request_tech_id || "");
      return json(res, 201, { id: qid, suggested_tech: s ? { id: s.id, name: s.name, turns_today: s.turns_today } : null });
    }
    m = p.match(/^\/api\/queue\/([^/]+)\/assign$/);
    if (m && req.method === "POST") {
      const q = db.prepare("SELECT * FROM queue WHERE id=? AND salon_id=?").get(m[1], S);
      if (!q) return json(res, 404, { error: "Không thấy khách trong hàng chờ." });
      const t = b.tech_id
        ? db.prepare("SELECT * FROM techs WHERE id=? AND salon_id=? AND status='free'").get(b.tech_id, S)
        : suggestTech(S, q.service_id, q.request_tech_id);
      if (!t) return json(res, 409, { error: "Chưa có thợ rảnh trong ca phù hợp để giao turn." });
      const salonRow2 = db.prepare("SELECT id,timezone FROM salons WHERE id=?").get(S);
      const shiftCheck = techInShiftAt(salonRow2, t.id, Date.now());
      if (!shiftCheck.ok && !b.override_shift)
        return json(res, 409, { error: `Thợ ${t.name} đang ${shiftCheck.reason}, không giao turn. Xác nhận ghi đè nếu chủ đồng ý.`, code: "OUT_OF_SHIFT" });
      db.exec("BEGIN");
      try {
        db.prepare("UPDATE techs SET turns_today=turns_today+1, status='busy', status_since=? WHERE id=?").run(Date.now(), t.id);
        db.prepare("DELETE FROM queue WHERE id=?").run(q.id);
        const svcRow = db.prepare("SELECT mins FROM services WHERE id=? AND salon_id=?").get(q.service_id, S);
        db.prepare(`INSERT INTO appointments(id,salon_id,customer_id,walkin_name,service_id,tech_id,when_text,starts_at,ends_at,status,deposit,created_at)
          VALUES(?,?,'',?,?,?,'Walk-in · đang làm',?,?,'confirmed',0,?)`).run(id("appt_"), S, q.customer_name, q.service_id, t.id, Date.now(), Date.now() + (svcRow?.mins || 60) * 60000, now());
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      audit(user, "Giao turn", `${q.customer_name} → ${t.name}`);
      return json(res, 200, { ok: true, tech: { id: t.id, name: t.name } });
    }
    if (p === "/api/tickets" && req.method === "POST") {
      if (!b.customer_name || !b.tech_id || !b.service_id) return json(res, 400, { error: "Thiếu khách, thợ hoặc dịch vụ." });
      const tech = db.prepare("SELECT * FROM techs WHERE id=? AND salon_id=?").get(b.tech_id, S);
      if (!tech) return json(res, 404, { error: "Không thấy thợ trong tiệm này." });
      if (!db.prepare("SELECT id FROM services WHERE id=? AND salon_id=?").get(b.service_id, S))
        return json(res, 404, { error: "Không thấy dịch vụ trong tiệm này." });
      // Không clamp lặng: số tiền sai là báo 400 tiếng Việt để lễ tân nhập lại.
      const amountRaw = typeof b.amount === "string" ? b.amount.trim() : b.amount;
      const tipRaw = b.tip === undefined || b.tip === "" ? 0 : (typeof b.tip === "string" ? b.tip.trim() : b.tip);
      const amountNum = amountRaw === "" || amountRaw === null || amountRaw === undefined ? NaN : Number(amountRaw);
      const tipNum = tipRaw === "" || tipRaw === null ? NaN : Number(tipRaw);
      if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > 100000)
        return json(res, 400, { error: "Tiền dịch vụ phải là số lớn hơn 0 và không quá 100000 USD." });
      if (!Number.isFinite(tipNum) || tipNum < 0 || tipNum > amountNum * 2)
        return json(res, 400, { error: "Tiền tip phải là số từ 0 đến tối đa gấp đôi tiền dịch vụ." });
      const amount = money2(amountNum), tip = money2(tipNum);
      let customer = null;
      if (b.customer_id) {
        customer = db.prepare("SELECT * FROM customers WHERE id=? AND salon_id=?").get(b.customer_id, S);
        if (!customer) return json(res, 404, { error: "Không thấy khách trong hồ sơ tiệm." });
      }
      const tid = id("tkt_");
      db.exec("BEGIN");
      try {
        db.prepare(`INSERT INTO tickets(id,salon_id,customer_name,tech_id,service_id,amount,tip,pay_method,created_at,customer_id)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(tid, S, b.customer_name, b.tech_id, b.service_id,
          amount, tip, b.pay_method === "cash" ? "cash" : "card", now(), customer ? customer.id : "");
        db.prepare("UPDATE techs SET status='free', status_since=? WHERE id=?").run(Date.now(), b.tech_id);
        if (customer) db.prepare(`UPDATE customers SET visits=visits+1, spent=spent+?, last_visit_at=?, last_visit_days=0 WHERE id=?`)
          .run(amount, Date.now(), customer.id);
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      // Tin review/đặt lại CHỈ xếp cho khách có hồ sơ, có số điện thoại và đã đồng ý nhận tin.
      let reviewQueued = false;
      if (customer && customer.sms_opt_in && customer.phone) {
        const first = customer.name.split(" ")[0];
        const reviewUrl = (db.prepare("SELECT google_review_url FROM salons WHERE id=?").get(S)?.google_review_url || "").trim();
        reviewQueued = queueMessage(S, customer.id, customer.name, "review_rebook",
          `Hi ${first}, thanks for visiting ${user.salon_name.replace(" (demo)", "")}! We'd love your honest review${reviewUrl ? ": " + reviewUrl : ""}. We can also hold your next appointment at the same time in a few weeks. Reply STOP to opt out.`,
          `review:${tid}`);
      }
      audit(user, "Checkout", `${b.customer_name} · thợ ${tech.name} · $${amount} + tip $${tip}`);
      return json(res, 201, { id: tid, review_queued: reviewQueued });
    }
    m = p.match(/^\/api\/tickets\/([^/]+)\/void$/);
    if (m && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm hủy được bill." });
      const tkt = db.prepare("SELECT * FROM tickets WHERE id=? AND salon_id=?").get(m[1], S);
      if (!tkt) return json(res, 404, { error: "Không thấy bill." });
      if (tkt.voided_at) return json(res, 409, { error: "Bill này đã hủy rồi." });
      db.exec("BEGIN");
      try {
        db.prepare("UPDATE tickets SET voided_at=?, void_reason=? WHERE id=?").run(now(), String(b.reason || ""), tkt.id);
        if (tkt.customer_id) db.prepare(`UPDATE customers SET visits=MAX(0,visits-1), spent=MAX(0,spent-?) WHERE id=? AND salon_id=?`)
          .run(tkt.amount, tkt.customer_id, S);
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      audit(user, "Hủy bill", `${tkt.customer_name} · $${tkt.amount}${b.reason ? " · " + b.reason : ""}`);
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/winback\/([^/]+)$/);
    if (m && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không gửi tin kéo khách lặn được." });
      const c = db.prepare("SELECT * FROM customers WHERE id=? AND salon_id=?").get(m[1], S);
      if (!c) return json(res, 404, { error: "Không thấy khách." });
      if (!c.sms_opt_in) return json(res, 403, { error: "Khách chưa đồng ý nhận tin marketing — hệ thống chặn gửi." });
      const salonTz = db.prepare("SELECT timezone FROM salons WHERE id=?").get(S)?.timezone || "America/Chicago";
      const todayStr = salonDateStr(salonTz);
      const existing = db.prepare(`SELECT id,created_at FROM messages WHERE salon_id=? AND customer_id=?
        AND kind='winback' ORDER BY created_at DESC`).all(S, c.id)
        .find(x => salonDateStr(salonTz, Date.parse(x.created_at)) === todayStr);
      if (existing) return json(res, 200, { id: existing.id, status: "queued", deduped: true,
        message: "Hôm nay đã xếp tin kéo lại cho khách này rồi, không xếp trùng nữa." });
      const first = c.name.split(" ")[0];
      const mid = id("msg_");
      const r = db.prepare(`INSERT OR IGNORE INTO messages(id,salon_id,customer_id,to_name,kind,body,status,dedupe_key,created_at,phone,direction)
        VALUES(?,?,?,?,'winback',?,'queued',?,?,?,'out')`)
        .run(mid, S, c.id, c.name,
          `Hi ${first}, it's ${user.salon_name.replace(" (demo)", "")}. It's been a while since your last visit. We have openings Mon-Thu this week and saved you $10 off a gel service in those hours. Reply STOP to opt out.`,
          `winback:${S}:${c.id}:${todayStr}`, now(), normPhone(c.phone));
      if (!r.changes) return json(res, 200, { status: "queued", deduped: true,
        message: "Hôm nay đã xếp tin kéo lại cho khách này rồi, không xếp trùng nữa." });
      audit(user, "Xếp tin kéo khách lặn", c.name);
      return json(res, 201, { id: mid, status: "queued" });
    }

    // --- v0.5: sửa/xóa dữ liệu + quản lý dịch vụ (chủ/lễ tân; thợ không sửa được) ---
    const canManage = user.role !== "tech";
    if (p === "/api/services" && req.method === "POST") {
      if (!canManage) return json(res, 403, { error: "Thợ không quản lý được bảng dịch vụ." });
      if (!b.name || !(+b.price >= 0) || !(+b.mins > 0)) return json(res, 400, { error: "Cần tên dịch vụ, giá từ 0 và thời lượng lớn hơn 0 phút." });
      const sid = id("svc_");
      db.prepare("INSERT INTO services(id,salon_id,name,price,mins,cycle_days) VALUES(?,?,?,?,?,?)")
        .run(sid, S, String(b.name).trim(), +b.price, Math.round(+b.mins), Math.max(0, Math.round(+b.cycle_days || 0)));
      audit(user, "Thêm dịch vụ", `${String(b.name).trim()} · $${+b.price}`);
      return json(res, 201, { id: sid });
    }
    m = p.match(/^\/api\/services\/([^/]+)$/);
    if (m && (req.method === "PATCH" || req.method === "DELETE")) {
      if (!canManage) return json(res, 403, { error: "Thợ không quản lý được bảng dịch vụ." });
      const svcRow = db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(m[1], S);
      if (!svcRow) return json(res, 404, { error: "Không thấy dịch vụ." });
      if (req.method === "DELETE") {
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM tickets WHERE service_id=? AND salon_id=?) +
          (SELECT COUNT(*) FROM appointments WHERE service_id=? AND salon_id=?) +
          (SELECT COUNT(*) FROM queue WHERE service_id=? AND salon_id=?) c`).get(m[1], S, m[1], S, m[1], S).c;
        if (used) return json(res, 409, { error: "Dịch vụ đã có bill/lịch hẹn nên không xóa để giữ lịch sử. Anh sửa tên/giá, hoặc để nguyên và không dùng nữa." });
        audit(user, "Xóa dịch vụ", svcRow.name);
        db.prepare("DELETE FROM services WHERE id=? AND salon_id=?").run(m[1], S);
        for (const t of db.prepare("SELECT id,skills FROM techs WHERE salon_id=?").all(S)) {
          const skills = JSON.parse(t.skills).filter(x => x !== m[1]);
          db.prepare("UPDATE techs SET skills=? WHERE id=?").run(JSON.stringify(skills), t.id);
        }
        return json(res, 200, { ok: true });
      }
      const name = b.name !== undefined ? String(b.name).trim() : svcRow.name;
      const price = b.price !== undefined ? +b.price : svcRow.price;
      const mins = b.mins !== undefined ? Math.round(+b.mins) : svcRow.mins;
      const cycle = b.cycle_days !== undefined ? Math.max(0, Math.round(+b.cycle_days || 0)) : svcRow.cycle_days;
      if (!name || !(price >= 0) || !(mins > 0)) return json(res, 400, { error: "Tên không được trống, giá từ 0, thời lượng lớn hơn 0 phút." });
      db.prepare("UPDATE services SET name=?,price=?,mins=?,cycle_days=? WHERE id=? AND salon_id=?").run(name, price, mins, cycle, m[1], S);
      audit(user, "Sửa dịch vụ", `${name} · $${price}`);
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/techs\/([^/]+)$/);
    if (m && (req.method === "PATCH" || req.method === "DELETE")) {
      if (!canManage) return json(res, 403, { error: "Thợ không sửa được hồ sơ thợ." });
      const techRow = db.prepare("SELECT * FROM techs WHERE id=? AND salon_id=?").get(m[1], S);
      if (!techRow) return json(res, 404, { error: "Không thấy thợ." });
      if (req.method === "DELETE") {
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM tickets WHERE tech_id=? AND salon_id=?) +
          (SELECT COUNT(*) FROM appointments WHERE tech_id=? AND salon_id=? AND status IN ('booked','confirmed')) c`).get(m[1], S, m[1], S).c;
        if (used) return json(res, 409, { error: "Thợ đã có bill hoặc lịch sắp tới nên không xóa để giữ lương/lịch sử. Anh chuyển trạng thái sang Nghỉ thay vì xóa." });
        db.prepare("UPDATE customers SET pref_tech_id='' WHERE salon_id=? AND pref_tech_id=?").run(S, m[1]);
        audit(user, "Xóa thợ", techRow.name);
        db.prepare("DELETE FROM techs WHERE id=? AND salon_id=?").run(m[1], S);
        return json(res, 200, { ok: true });
      }
      const name = b.name !== undefined ? String(b.name).trim() : techRow.name;
      const split = b.split_pct !== undefined ? Math.min(90, Math.max(10, Math.round(+b.split_pct))) : techRow.split_pct;
      if (!name || !Number.isFinite(split)) return json(res, 400, { error: "Tên thợ không được trống, ăn chia từ 10 đến 90%." });
      let skills = techRow.skills;
      if (Array.isArray(b.skills)) {
        const valid = new Set(db.prepare("SELECT id FROM services WHERE salon_id=?").all(S).map(x => x.id));
        skills = JSON.stringify(b.skills.filter(x => valid.has(x)));
      }
      db.prepare("UPDATE techs SET name=?,split_pct=?,skills=? WHERE id=? AND salon_id=?").run(name, split, skills, m[1], S);
      audit(user, "Sửa thợ", `${name} · ăn chia ${split}%`);
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/customers\/([^/]+)$/);
    if (m && (req.method === "PATCH" || req.method === "DELETE")) {
      if (!canManage) return json(res, 403, { error: "Thợ không sửa được hồ sơ khách." });
      const custRow = db.prepare("SELECT * FROM customers WHERE id=? AND salon_id=?").get(m[1], S);
      if (!custRow) return json(res, 404, { error: "Không thấy khách." });
      if (req.method === "DELETE") {
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM appointments WHERE customer_id=? AND salon_id=? AND status IN ('booked','confirmed')) c`).get(m[1], S).c;
        if (used) return json(res, 409, { error: "Khách còn lịch hẹn sắp tới. Anh hủy lịch trước rồi mới xóa khách." });
        db.prepare("DELETE FROM messages WHERE salon_id=? AND customer_id=?").run(S, m[1]);
        db.prepare("UPDATE appointments SET customer_id='' WHERE salon_id=? AND customer_id=?").run(S, m[1]);
        audit(user, "Xóa khách", custRow.name);
        db.prepare("DELETE FROM customers WHERE id=? AND salon_id=?").run(m[1], S);
        return json(res, 200, { ok: true });
      }
      const name = b.name !== undefined ? String(b.name).trim() : custRow.name;
      if (!name) return json(res, 400, { error: "Tên khách không được trống." });
      if (b.pref_tech_id && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.pref_tech_id, S))
        return json(res, 404, { error: "Không thấy thợ quen trong tiệm này." });
      db.prepare(`UPDATE customers SET name=?,phone=?,pref_tech_id=?,sms_opt_in=?,note=? WHERE id=? AND salon_id=?`).run(
        name,
        b.phone !== undefined ? String(b.phone) : custRow.phone,
        b.pref_tech_id !== undefined ? String(b.pref_tech_id || "") : custRow.pref_tech_id,
        b.sms_opt_in !== undefined ? (b.sms_opt_in ? 1 : 0) : custRow.sms_opt_in,
        b.note !== undefined ? String(b.note) : custRow.note, m[1], S);
      audit(user, "Sửa khách", name);
      return json(res, 200, { ok: true });
    }

    // --- v1.0: dễ chốt với chủ tiệm ---
    if (p === "/api/leak" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm xem được màn hình Tiền bị rò." });
      return json(res, 200, leakAudit(S));
    }
    if (p === "/api/setup" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được cài đặt tiệm." });
      return json(res, 200, setupStatus(S));
    }
    if (p === "/api/pilot" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm xem được đo pilot." });
      return json(res, 200, pilotCompare(S, url.searchParams.get("days") === "30" ? 30 : 14));
    }
    if (p === "/api/pilot/start" && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm chốt được mốc pilot." });
      const startedAt = typeof b.started_at === "number" ? b.started_at : Date.now();
      if (!Number.isFinite(startedAt) || startedAt > Date.now() + 86400000)
        return json(res, 400, { error: "Mốc bắt đầu pilot không hợp lệ." });
      db.prepare("UPDATE salons SET pilot_started_at=? WHERE id=?").run(startedAt, S);
      audit(user, "Chốt mốc bắt đầu pilot", fmtWhen(startedAt, db.prepare("SELECT timezone FROM salons WHERE id=?").get(S).timezone));
      return json(res, 200, pilotCompare(S, b.days === 30 ? 30 : 14));
    }
    if (p === "/api/qr" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không in được mã QR đặt lịch." });
      const salon = db.prepare("SELECT name,slug FROM salons WHERE id=?").get(S);
      const proto = req.headers["x-forwarded-proto"] || (process.env.VERCEL ? "https" : "http");
      const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
      const bookingUrl = `${proto}://${host}/book/${salon.slug}`;
      return json(res, 200, { salon_name: salon.name.replace(" (demo)", ""), slug: salon.slug,
        booking_url: bookingUrl, svg: qrSvg(bookingUrl, 360) });
    }
    if (p === "/api/settings/sms" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm xem được cấu hình SMS." });
      const s = db.prepare("SELECT twilio_account_sid,twilio_from_number,twilio_token_enc FROM salons WHERE id=?").get(S);
      const configured = !!(s.twilio_account_sid && s.twilio_from_number && s.twilio_token_enc);
      return json(res, 200, { configured,
        account_sid_masked: s.twilio_account_sid ? "…" + s.twilio_account_sid.slice(-4) : "",
        from_number: s.twilio_from_number || "",
        note: configured ? "Đã cấu hình Twilio. Token được mã hóa phía máy chủ, không hiển thị lại."
          : "Chưa cấu hình Twilio — tin vẫn nằm hàng đợi, chưa gửi thật. Cần tài khoản Twilio + đăng ký A2P 10DLC bằng EIN của tiệm." });
    }
    if (p === "/api/settings/sms" && req.method === "PUT") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm cấu hình được SMS." });
      const sid = String(b.account_sid || "").trim();
      const from = String(b.from_number || "").trim();
      const token = String(b.auth_token || "").trim();
      if (b.clear) {
        db.prepare("UPDATE salons SET twilio_account_sid='',twilio_from_number='',twilio_token_enc='' WHERE id=?").run(S);
        audit(user, "Xóa cấu hình Twilio", "");
        return json(res, 200, { ok: true, configured: false });
      }
      if (!/^AC[0-9a-fA-F]{20,}$/.test(sid)) return json(res, 400, { error: "Account SID của Twilio phải bắt đầu bằng AC." });
      if (normPhone(from).length < 10) return json(res, 400, { error: "Số gửi (From) chưa hợp lệ. Dùng số Twilio của tiệm, ví dụ +17135550100." });
      const cur = db.prepare("SELECT twilio_token_enc FROM salons WHERE id=?").get(S);
      if (!token && !cur.twilio_token_enc) return json(res, 400, { error: "Cần Auth Token của Twilio lần đầu cấu hình." });
      db.prepare("UPDATE salons SET twilio_account_sid=?,twilio_from_number=?,twilio_token_enc=? WHERE id=?")
        .run(sid, from.startsWith("+") ? from : "+1" + normPhone(from).slice(-10),
          token ? encryptSecret(token) : cur.twilio_token_enc, S);
      audit(user, "Cấu hình Twilio", `số gửi ${from} · SID …${sid.slice(-4)}`);
      return json(res, 200, { ok: true, configured: true });
    }
    if (p === "/api/settings/sms/test" && req.method === "POST") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm gửi thử SMS được." });
      if (!twilioConfig(S)) return json(res, 400, { error: "Chưa cấu hình Twilio — chưa gửi thử được. Nhập Account SID, Auth Token và số gửi trước." });
      try {
        const r = await sendSms(S, b.to_phone, `Test from ${user.salon_name.replace(" (demo)", "")}: your salon texting is connected. Reply STOP to opt out.`);
        audit(user, "Gửi SMS thử", `tới số …${normPhone(b.to_phone).slice(-4)}`);
        return json(res, 200, { ok: true, provider_sid: r.sid, mock: !!r.mock,
          message: r.mock ? "Chế độ test tự động (mock) — chưa gửi SMS thật." : "Đã gửi SMS thử qua Twilio." });
      } catch (e) { return json(res, 502, { error: String(e.message || e) }); }
    }
    if (p === "/api/messages/send-queued" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không gửi tin hàng loạt được." });
      const r = await sendQueuedMessages(S, Math.min(200, Math.max(1, +b.limit || 50)));
      if (r.configured) audit(user, "Gửi tin trong hàng đợi", `gửi ${r.sent} · lỗi ${r.failed} · bỏ qua ${r.skipped}`);
      return json(res, r.configured ? 200 : 400, r);
    }
    if (p === "/api/import/customers-template.csv" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không nhập dữ liệu được." });
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=mau-nhap-khach.csv" });
      return res.end(toCSV([["name", "phone", "sms_opt_in", "note"],
        ["Sarah Miller", "(713) 555-0142", "yes", "Thich almond, mau nude"],
        ["Jessica Tran", "(832) 555-0198", "no", ""]]));
    }
    if (p === "/api/import/services-template.csv" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không nhập dữ liệu được." });
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=mau-nhap-dich-vu.csv" });
      return res.end(toCSV([["name", "price", "mins", "cycle_days"],
        ["Gel manicure", 48, 60, 28], ["Deluxe pedicure", 58, 60, 42]]));
    }
    if ((p === "/api/import/customers" || p === "/api/import/services") && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không nhập dữ liệu được." });
      const rows = parseCSV(b.csv || "");
      if (rows.length < 2) return json(res, 400, { error: "File CSV cần dòng tiêu đề và ít nhất một dòng dữ liệu. Tải file mẫu để điền đúng cột." });
      const header = rows[0].map(h => String(h).trim().toLowerCase());
      const col = (names) => names.map(n => header.indexOf(n)).find(i => i >= 0);
      const errors = []; let imported = 0, skipped = 0;
      if (p.endsWith("customers")) {
        const iName = col(["name", "ten", "tên", "customer"]), iPhone = col(["phone", "sdt", "so_dien_thoai", "điện thoại"]),
          iOpt = col(["sms_opt_in", "opt_in", "nhan_tin"]), iNote = col(["note", "ghi_chu", "ghi chú"]);
        if (iName === undefined) return json(res, 400, { error: "CSV khách cần cột name. Tải file mẫu để điền đúng." });
        const existing = new Set(db.prepare("SELECT phone FROM customers WHERE salon_id=?").all(S)
          .map(c => normPhone(c.phone)).filter(Boolean));
        rows.slice(1).forEach((r, idx) => {
          const line = idx + 2;
          const name = String(r[iName] || "").trim();
          const phone = iPhone !== undefined ? String(r[iPhone] || "").trim() : "";
          if (!name) { errors.push({ line, error: "Thiếu tên khách" }); skipped++; return; }
          if (phone && normPhone(phone).length < 7) { errors.push({ line, error: "Số điện thoại không hợp lệ: " + phone }); skipped++; return; }
          if (phone && existing.has(normPhone(phone))) { errors.push({ line, error: "Trùng số điện thoại với khách đã có, bỏ qua" }); skipped++; return; }
          const optRaw = iOpt !== undefined ? String(r[iOpt] || "").trim().toLowerCase() : "";
          db.prepare(`INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note)
            VALUES(?,?,?,?,?,0,0,0,?,?)`).run(id("cus_"), S, name, phone, "",
            ["yes", "y", "1", "true", "co", "có"].includes(optRaw) ? 1 : 0,
            iNote !== undefined ? String(r[iNote] || "") : "");
          if (phone) existing.add(normPhone(phone));
          imported++;
        });
        audit(user, "Nhập khách từ CSV", `thêm ${imported} · bỏ qua ${skipped}`);
      } else {
        const iName = col(["name", "ten", "tên", "service"]), iPrice = col(["price", "gia", "giá"]),
          iMins = col(["mins", "minutes", "thoi_luong", "thời lượng"]), iCycle = col(["cycle_days", "chu_ky", "chu kỳ"]);
        if (iName === undefined || iPrice === undefined)
          return json(res, 400, { error: "CSV dịch vụ cần cột name và price. Tải file mẫu để điền đúng." });
        const existing = new Set(db.prepare("SELECT name FROM services WHERE salon_id=?").all(S)
          .map(x => x.name.toLowerCase()));
        rows.slice(1).forEach((r, idx) => {
          const line = idx + 2;
          const name = String(r[iName] || "").trim();
          const price = parseFloat(String(r[iPrice] || "").replace(/[$,]/g, ""));
          const mins = iMins !== undefined ? parseInt(r[iMins], 10) : 60;
          const cycle = iCycle !== undefined ? parseInt(r[iCycle], 10) : 21;
          if (!name) { errors.push({ line, error: "Thiếu tên dịch vụ" }); skipped++; return; }
          if (!(price >= 0)) { errors.push({ line, error: "Giá không hợp lệ: " + r[iPrice] }); skipped++; return; }
          if (!(mins > 0)) { errors.push({ line, error: "Thời lượng phải lớn hơn 0 phút" }); skipped++; return; }
          if (existing.has(name.toLowerCase())) { errors.push({ line, error: "Trùng tên dịch vụ đã có, bỏ qua" }); skipped++; return; }
          db.prepare("INSERT INTO services(id,salon_id,name,price,mins,cycle_days) VALUES(?,?,?,?,?,?)")
            .run(id("svc_"), S, name, price, mins, Math.max(0, cycle || 0));
          existing.add(name.toLowerCase());
          imported++;
        });
        audit(user, "Nhập dịch vụ từ CSV", `thêm ${imported} · bỏ qua ${skipped}`);
      }
      return json(res, 200, { ok: true, imported, skipped, errors });
    }
    if (p === "/api/export/payroll.csv" || p === "/api/export/revenue.csv") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xuất được báo cáo lương/doanh thu." });
      const daysParam = url.searchParams.get("days");
      if (daysParam !== null && !["7", "30"].includes(daysParam))
        return json(res, 400, { error: "Kỳ báo cáo chỉ là 7 hoặc 30 ngày." });
      const days = daysParam === "30" ? 30 : 7;
      const cutoffIso = new Date(Date.now() - days * 86400000).toISOString();
      const tickets = db.prepare(`SELECT * FROM tickets WHERE salon_id=? AND created_at>=? AND voided_at IS NULL
        ORDER BY created_at ASC`).all(S, cutoffIso);
      let csv, filename;
      if (p.endsWith("payroll.csv")) {
        const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? ORDER BY name").all(S);
        const rows = [["tech", "split_pct", "bills", "sales_usd", "tip_usd", "commission_usd", "pay_usd", "period_days"]];
        for (const t of techs) {
          const mine = tickets.filter(k => k.tech_id === t.id);
          const sales = mine.reduce((a, k) => a + k.amount, 0), tip = mine.reduce((a, k) => a + k.tip, 0);
          const commission = sales * t.split_pct / 100;
          rows.push([t.name, t.split_pct, mine.length, sales.toFixed(2), tip.toFixed(2),
            commission.toFixed(2), (commission + tip).toFixed(2), days]);
        }
        csv = toCSV(rows); filename = `luong-tho-${days}-ngay.csv`;
      } else {
        const svcName = Object.fromEntries(db.prepare("SELECT id,name FROM services WHERE salon_id=?").all(S).map(x => [x.id, x.name]));
        const techName = Object.fromEntries(db.prepare("SELECT id,name FROM techs WHERE salon_id=?").all(S).map(x => [x.id, x.name]));
        csv = toCSV([["created_at", "customer", "tech", "service", "amount_usd", "tip_usd", "pay_method"]]
          .concat(tickets.map(k => [k.created_at, k.customer_name, techName[k.tech_id] || "", svcName[k.service_id] || "",
            k.amount.toFixed(2), k.tip.toFixed(2), k.pay_method])));
        filename = `doanh-thu-${days}-ngay.csv`;
      }
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename=${filename}` });
      return res.end(csv);
    }
    if (p === "/api/export/customers.csv") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xuất được dữ liệu khách." });
      const rows = db.prepare("SELECT * FROM customers WHERE salon_id=?").all(S);
      const csv = [["name", "phone", "days_since_last_visit", "visits", "total_spent_usd", "sms_opt_in", "note"]]
        .concat(rows.map(c => [c.name, c.phone, lastVisitDays(c), c.visits, c.spent, c.sms_opt_in ? "yes" : "no", c.note]))
        .map(r => r.map(x => '"' + String(x ?? "").replace(/"/g, '""') + '"').join(",")).join("\n");
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff", "Content-Disposition": "attachment; filename=customers.csv" });
      return res.end(csv);
    }

    // --- v1.1: gọi nhỡ nhắn lại + hộp thư 2 chiều + danh sách chờ ---
    const salonRowFull = () => db.prepare("SELECT * FROM salons WHERE id=?").get(S);
    if (p === "/api/settings/missed-call" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được cài đặt gọi nhỡ." });
      const salon = salonRowFull();
      const base = requestBase(req);
      return json(res, 200, {
        enabled: !!salon.missed_call_enabled, dedupe: !!salon.missed_call_dedupe,
        template: salon.missed_call_template || DEFAULT_MISSED_TEMPLATE,
        quiet_start_min: salon.quiet_start_min ?? 1260, quiet_end_min: salon.quiet_end_min ?? 480,
        open_min: salon.open_min ?? 540, close_min: salon.close_min ?? 1140,
        salon_phone: salon.salon_phone || "", sms_configured: !!twilioConfig(S),
        voice_webhook_url: base + "/api/webhooks/twilio-voice/" + salon.slug,
        sms_webhook_url: base + "/api/webhooks/twilio/" + salon.slug,
        booking_link: bookingLink(salon, base),
        note: twilioConfig(S) ? "Twilio đã cấu hình: gọi nhỡ sẽ nhắn lại thật. Trỏ webhook Voice + SMS của số Twilio về 2 link dưới."
          : "Chưa cấu hình Twilio: dùng nút mô phỏng để demo, tin vào hộp thư nhưng chưa gửi thật. Cấu hình Twilio ở tab Cài đặt 15 phút.",
      });
    }
    if (p === "/api/settings/missed-call" && req.method === "PATCH") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm đổi được cài đặt gọi nhỡ." });
      const cur = salonRowFull();
      const mins = (v, fallback) => Number.isFinite(+v) && v !== undefined ? Math.min(1439, Math.max(0, Math.round(+v))) : fallback;
      const template = b.template !== undefined ? String(b.template).trim().slice(0, 480) : cur.missed_call_template;
      if (b.template !== undefined && template && !template.includes("{booking_link}"))
        return json(res, 400, { error: "Mẫu tin cần có {booking_link} để khách bấm đặt lịch." });
      db.prepare(`UPDATE salons SET missed_call_enabled=?,missed_call_dedupe=?,missed_call_template=?,
        quiet_start_min=?,quiet_end_min=?,open_min=?,close_min=?,salon_phone=? WHERE id=?`).run(
        b.enabled !== undefined ? (b.enabled ? 1 : 0) : cur.missed_call_enabled,
        b.dedupe !== undefined ? (b.dedupe ? 1 : 0) : cur.missed_call_dedupe,
        template,
        mins(b.quiet_start_min, cur.quiet_start_min ?? 1260), mins(b.quiet_end_min, cur.quiet_end_min ?? 480),
        mins(b.open_min, cur.open_min ?? 540), mins(b.close_min, cur.close_min ?? 1140),
        b.salon_phone !== undefined ? String(b.salon_phone).trim() : (cur.salon_phone || ""), S);
      audit(user, "Đổi cài đặt gọi nhỡ nhắn lại", b.enabled === false ? "tắt" : "bật");
      return json(res, 200, { ok: true });
    }
    if (p === "/api/missed-call/simulate" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không mô phỏng gọi nhỡ được." });
      const phone = normPhone(b.phone || "");
      if (phone.length < 10) return json(res, 400, { error: "Nhập số điện thoại của khách gọi nhỡ (10 số) để mô phỏng." });
      const r = await handleMissedCall(salonRowFull(), phone, { simulated: true, base: requestBase(req) });
      return json(res, 201, { ok: true, ...r,
        message: r.status === "simulated" ? "Mô phỏng xong: tin nhắn lại đã vào hộp thư (chưa gửi SMS thật)."
          : r.status === "skipped_dedupe" ? "Số này vừa được nhắn lại trong 4 giờ qua nên hệ thống chống nhắn trùng. Tắt chống trùng trong cài đặt nếu muốn thử lại."
          : r.status === "skipped_optout" ? "Số này đã nhắn STOP nên hệ thống không nhắn lại."
          : r.status === "skipped_disabled" ? "Tính năng gọi nhỡ nhắn lại đang tắt. Bật trong cài đặt phía trên."
          : "Mô phỏng: " + r.status });
    }
    if (p === "/api/inbox" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được hộp thư tin nhắn của tiệm." });
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
      const rows = db.prepare(`SELECT * FROM messages WHERE salon_id=? AND phone<>''
        ORDER BY created_at DESC LIMIT 500`).all(S);
      const byPhone = new Map();
      for (const msg of rows) {
        const key = normPhone(msg.phone);
        if (!key) continue;
        if (!byPhone.has(key)) byPhone.set(key, { phone: key, messages: [], unread: 0 });
        const conv = byPhone.get(key);
        conv.messages.push(msg);
        if (msg.direction === "in" && !msg.read_at) conv.unread++;
      }
      let conversations = [...byPhone.values()].map(conv => {
        const cust = customerByPhone(S, conv.phone);
        const last = conv.messages[0];
        return { phone: conv.phone, name: cust?.name || last.to_name || ("+" + conv.phone),
          customer_id: cust?.id || "", sms_opt_in: cust ? !!cust.sms_opt_in : null,
          opted_out: isOptedOut(S, conv.phone), unread: conv.unread,
          last_body: last.body, last_kind: last.kind, last_direction: last.direction,
          last_at: last.created_at, simulated: !!last.simulated };
      }).sort((a, z) => String(z.last_at).localeCompare(String(a.last_at)));
      if (q) conversations = conversations.filter(c =>
        c.name.toLowerCase().includes(q) || c.phone.includes(q.replace(/\D/g, "")));
      return json(res, 200, { conversations, sms_configured: !!twilioConfig(S),
        missed_calls: db.prepare("SELECT * FROM missed_calls WHERE salon_id=? ORDER BY created_at DESC LIMIT 20").all(S),
        metrics: v11Metrics(S) });
    }
    m = p.match(/^\/api\/inbox\/(\d{7,15})(\/reply|\/read)?$/);
    if (m) {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được hộp thư tin nhắn của tiệm." });
      const phone = normPhone(m[1]);
      if (!m[2] && req.method === "GET") {
        const cust = customerByPhone(S, phone);
        return json(res, 200, { phone, name: cust?.name || ("+" + phone), customer_id: cust?.id || "",
          sms_opt_in: cust ? !!cust.sms_opt_in : null, opted_out: isOptedOut(S, phone),
          sms_configured: !!twilioConfig(S),
          messages: db.prepare(`SELECT * FROM messages WHERE salon_id=? AND phone=?
            ORDER BY created_at ASC LIMIT 200`).all(S, phone) });
      }
      if (m[2] === "/read" && req.method === "POST") {
        const r = db.prepare("UPDATE messages SET read_at=? WHERE salon_id=? AND phone=? AND direction='in' AND read_at IS NULL")
          .run(Date.now(), S, phone);
        return json(res, 200, { ok: true, marked: r.changes });
      }
      if (m[2] === "/reply" && req.method === "POST") {
        const body = String(b.body || "").trim();
        if (!body) return json(res, 400, { error: "Nhập nội dung trả lời trước." });
        if (isOptedOut(S, phone))
          return json(res, 403, { error: "Khách đã nhắn STOP — hệ thống chặn nhắn tiếp. Chỉ nhắn lại khi khách nhắn START." });
        const cust = customerByPhone(S, phone);
        const msgId = id("msg_");
        db.prepare(`INSERT INTO messages(id,salon_id,customer_id,to_name,kind,body,status,created_at,phone,direction)
          VALUES(?,?,?,?,'inbox_reply',?,'queued',?,?,'out')`)
          .run(msgId, S, cust?.id || "", cust?.name || ("+" + phone), body, now(), phone);
        let status = "queued", note = "Chưa cấu hình Twilio — tin trả lời nằm hàng đợi, chưa gửi thật.";
        if (twilioConfig(S)) {
          try {
            const r = await sendSms(S, phone, body);
            db.prepare("UPDATE messages SET status='sent',sent_at=?,provider_sid=? WHERE id=?").run(now(), r.sid, msgId);
            status = "sent"; note = "Đã gửi SMS qua Twilio.";
          } catch (e) {
            db.prepare("UPDATE messages SET status='failed',send_error=? WHERE id=?").run(String(e.message || e).slice(0, 300), msgId);
            status = "failed"; note = "Twilio từ chối gửi: " + String(e.message || e);
          }
        }
        audit(user, "Trả lời tin nhắn khách", `số …${phone.slice(-4)} · ${status}`);
        return json(res, 201, { ok: true, id: msgId, status, message: note });
      }
      return json(res, 404, { error: "Không có đường dẫn này." });
    }
    if (p === "/api/waitlist" && req.method === "GET") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được danh sách chờ." });
      await expireWaitlistOffers(Date.now(), requestBase(req));
      const entries = db.prepare("SELECT * FROM waitlist WHERE salon_id=? ORDER BY created_at DESC LIMIT 100").all(S)
        .map(w => ({ ...w,
          service_name: db.prepare("SELECT name FROM services WHERE id=? AND salon_id=?").get(w.service_id, S)?.name || "Bất kỳ",
          tech_name: w.tech_id ? (db.prepare("SELECT name FROM techs WHERE id=? AND salon_id=?").get(w.tech_id, S)?.name || "") : "Ai cũng được",
          offer: db.prepare(`SELECT id,status,starts_at,expires_at,accepted_at FROM waitlist_offers
            WHERE waitlist_id=? ORDER BY created_at DESC`).get(w.id) || null }));
      return json(res, 200, { waitlist: entries, metrics: v11Metrics(S), sms_configured: !!twilioConfig(S) });
    }
    if (p === "/api/waitlist" && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không thêm được khách vào danh sách chờ." });
      let name = String(b.name || "").trim(), phone = String(b.phone || "").trim(), customerId = b.customer_id || "";
      if (customerId) {
        const cust = db.prepare("SELECT * FROM customers WHERE id=? AND salon_id=?").get(customerId, S);
        if (!cust) return json(res, 404, { error: "Không thấy khách trong hồ sơ tiệm." });
        name = name || cust.name; phone = phone || cust.phone;
        if (b.sms_opt_in === undefined && !cust.sms_opt_in)
          return json(res, 403, { error: "Khách chưa đồng ý nhận tin — không nhắn mời chỗ được. Hỏi khách đồng ý rồi bật Nhận tin trong hồ sơ." });
      }
      if (!name) return json(res, 400, { error: "Thiếu tên khách chờ." });
      if (normPhone(phone).length < 10) return json(res, 400, { error: "Cần số điện thoại 10 số để nhắn mời khi có chỗ trống." });
      if (b.sms_opt_in === false) return json(res, 403, { error: "Chỉ khách đã đồng ý nhận tin mới vào danh sách chờ nhắn mời được." });
      if (b.service_id && !db.prepare("SELECT id FROM services WHERE id=? AND salon_id=?").get(b.service_id, S))
        return json(res, 404, { error: "Không thấy dịch vụ." });
      if (b.tech_id && !db.prepare("SELECT id FROM techs WHERE id=? AND salon_id=?").get(b.tech_id, S))
        return json(res, 404, { error: "Không thấy thợ." });
      if (b.date_str && !validDateStr(b.date_str)) return json(res, 400, { error: "Ngày mong muốn không hợp lệ." });
      const wid = id("wl_");
      const minsOrNull = (v) => v === undefined || v === "" || v === null || !Number.isFinite(+v) ? null : Math.min(1439, Math.max(0, Math.round(+v)));
      db.prepare(`INSERT INTO waitlist(id,salon_id,customer_id,name,phone,service_id,tech_id,date_str,window_start_min,window_end_min,status,source,sms_opt_in,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'waiting','internal',1,?)`)
        .run(wid, S, customerId, name, phone, b.service_id || "", b.tech_id || "",
          b.date_str || "",
          minsOrNull(b.window_start_min), minsOrNull(b.window_end_min), Date.now());
      audit(user, "Thêm khách danh sách chờ", name);
      return json(res, 201, { id: wid });
    }
    m = p.match(/^\/api\/waitlist\/offers\/([^/]+)\/expire$/);
    if (m && req.method === "POST") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xử lý được lời mời danh sách chờ." });
      const offer = db.prepare("SELECT * FROM waitlist_offers WHERE id=? AND salon_id=?").get(m[1], S);
      if (!offer) return json(res, 404, { error: "Không thấy lời mời." });
      if (offer.status !== "offered") return json(res, 409, { error: "Lời mời này không còn hiệu lực." });
      db.prepare("UPDATE waitlist_offers SET status='expired',expires_at=? WHERE id=?").run(Date.now(), offer.id);
      db.prepare("UPDATE waitlist SET status='waiting' WHERE id=? AND status='offered'").run(offer.waitlist_id);
      const freed = db.prepare("SELECT * FROM appointments WHERE id=?").get(offer.appointment_id);
      const next = freed ? await offerWaitlistForSlot(salonRowFull(), freed, requestBase(req)) : null;
      audit(user, "Hết hạn lời mời danh sách chờ", next ? "đã mời tiếp " + next.name : "chưa có khách chờ phù hợp tiếp theo");
      return json(res, 200, { ok: true, next_offer: next ? { name: next.name, sent: !!next.sent } : null,
        message: next ? "Đã hết hạn lời mời cũ và mời tiếp khách " + next.name + "." : "Đã hết hạn lời mời. Chưa có khách chờ phù hợp tiếp theo." });
    }
    m = p.match(/^\/api\/waitlist\/([^/]+)$/);
    if (m && (req.method === "PATCH" || req.method === "DELETE")) {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không sửa được danh sách chờ." });
      const w = db.prepare("SELECT * FROM waitlist WHERE id=? AND salon_id=?").get(m[1], S);
      if (!w) return json(res, 404, { error: "Không thấy khách trong danh sách chờ." });
      if (w.status === "booked") return json(res, 409, { error: "Khách này đã nhận chỗ rồi, không hủy khỏi danh sách chờ được." });
      db.prepare("UPDATE waitlist SET status='cancelled' WHERE id=?").run(w.id);
      db.prepare("UPDATE waitlist_offers SET status='expired' WHERE waitlist_id=? AND status='offered'").run(w.id);
      audit(user, "Hủy khách danh sách chờ", w.name);
      return json(res, 200, { ok: true });
    }
    // --- v1.2: module Marketing (chủ/lễ tân, thợ không xem) ---
    if (p === "/api/marketing" || p.startsWith("/api/marketing/")) {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xem được module Marketing của tiệm." });
      const salon = db.prepare("SELECT * FROM salons WHERE id=?").get(S);
      const base = requestBase(req);
      const postView = (r) => ({ ...r, when_text: fmtWhen(r.scheduled_at, salon.timezone) });
      if (p === "/api/marketing" && req.method === "GET") {
        let posts = db.prepare("SELECT * FROM marketing_posts WHERE salon_id=? ORDER BY scheduled_at ASC LIMIT 120").all(S);
        if (!posts.length) {
          generateMarketingPosts(salon, base, { weeks: 4 });
          audit(user, "Sinh lịch đăng bài marketing", "4 tuần mẫu theo mùa/giờ thấp điểm");
          posts = db.prepare("SELECT * FROM marketing_posts WHERE salon_id=? ORDER BY scheduled_at ASC LIMIT 120").all(S);
        }
        return json(res, 200, {
          posts: posts.map(postView),
          reviews: db.prepare("SELECT * FROM marketing_reviews WHERE salon_id=? ORDER BY created_at DESC LIMIT 80").all(S),
          templates: BANNER_TEMPLATES, ad_ideas: adIdeas(salon, base), metrics: marketingMetrics(S),
          booking_link: bookingLink(salon, base),
          note: "Chưa nối API Facebook/Instagram/Google: bài đã duyệt thì bấm Copy rồi đăng tay lên fanpage/Google. Hệ thống không tự đăng thay.",
          review_rules: "Luật sạch: không review giả, không lọc review, không thưởng đổi review. Trả lời mọi review bằng giọng lịch sự, review xấu mời khách liên hệ riêng với chủ.",
        });
      }
      if (p === "/api/marketing/posts/generate" && req.method === "POST") {
        const created = generateMarketingPosts(salon, base, { weeks: b.weeks, include_tet: !!b.include_tet });
        audit(user, "Sinh lịch đăng bài marketing", `thêm ${created} bài${b.include_tet ? " · có Tết" : ""}`);
        return json(res, 201, { ok: true, created,
          message: created ? `Đã sinh thêm ${created} bài chờ duyệt.` : "Lịch đã có đủ bài mẫu trong khoảng này, không sinh trùng." });
      }
      if (p === "/api/marketing/posts" && req.method === "POST") {
        const content = String(b.content || "").trim();
        if (!content) return json(res, 400, { error: "Nhập nội dung bài đăng trước." });
        const channel = MKT_CHANNELS.includes(b.channel) ? b.channel : "facebook";
        const scheduled = Number.isFinite(+b.scheduled_at) && +b.scheduled_at > 0 ? Math.round(+b.scheduled_at) : Date.now() + 86400000;
        const pid = id("mkt_");
        db.prepare(`INSERT INTO marketing_posts(id,salon_id,channel,title,content,scheduled_at,status,template_key,date_str,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'pending','manual',?,?,?)`)
          .run(pid, S, channel, String(b.title || "Bài tự soạn").trim().slice(0, 120), content.slice(0, 4000),
            scheduled, salonDateStr(salon.timezone, scheduled), now(), now());
        audit(user, "Thêm bài marketing", `${channel} · ${fmtWhen(scheduled, salon.timezone)}`);
        return json(res, 201, { ok: true, id: pid });
      }
      m = p.match(/^\/api\/marketing\/posts\/([^/]+)$/);
      if (m && (req.method === "PATCH" || req.method === "DELETE")) {
        const post = db.prepare("SELECT * FROM marketing_posts WHERE id=? AND salon_id=?").get(m[1], S);
        if (!post) return json(res, 404, { error: "Không thấy bài đăng này trong tiệm." });
        if (req.method === "DELETE") {
          db.prepare("DELETE FROM marketing_posts WHERE id=?").run(post.id);
          audit(user, "Xóa bài marketing", post.title || post.channel);
          return json(res, 200, { ok: true });
        }
        const status = b.status !== undefined ? String(b.status) : post.status;
        if (!MKT_POST_STATUSES.includes(status))
          return json(res, 400, { error: "Trạng thái bài không hợp lệ: draft, pending, approved, posted hoặc rejected." });
        const content = b.content !== undefined ? String(b.content).trim() : post.content;
        if (!content) return json(res, 400, { error: "Nội dung bài không được trống." });
        const channel = b.channel !== undefined
          ? (MKT_CHANNELS.includes(b.channel) ? b.channel : null) : post.channel;
        if (!channel) return json(res, 400, { error: "Kênh đăng chỉ là facebook, instagram hoặc google." });
        const scheduled = b.scheduled_at !== undefined && Number.isFinite(+b.scheduled_at)
          ? Math.round(+b.scheduled_at) : post.scheduled_at;
        db.prepare("UPDATE marketing_posts SET content=?,channel=?,scheduled_at=?,status=?,posted_at=?,updated_at=? WHERE id=?")
          .run(content.slice(0, 4000), channel, scheduled, status,
            status === "posted" ? (post.posted_at || Date.now()) : post.posted_at, now(), post.id);
        if (status !== post.status)
          audit(user, status === "approved" ? "Duyệt bài marketing"
            : status === "rejected" ? "Từ chối bài marketing"
            : status === "posted" ? "Đánh dấu đã đăng bài marketing" : "Đổi trạng thái bài marketing",
            `${post.title || channel} · ${channel}`);
        else audit(user, "Sửa bài marketing", post.title || channel);
        return json(res, 200, { ok: true, id: post.id, status });
      }
      if (p === "/api/marketing/reviews" && req.method === "POST") {
        const stars = Math.round(+b.stars);
        if (!(stars >= 1 && stars <= 5)) return json(res, 400, { error: "Số sao phải từ 1 đến 5." });
        const source = MKT_REVIEW_SOURCES.includes(b.source) ? b.source : "google";
        const author = String(b.author || "").trim().slice(0, 80);
        const rid = id("rev_");
        const draft = reviewReplyDraft(salon, stars, author);
        db.prepare(`INSERT INTO marketing_reviews(id,salon_id,source,stars,author,body,reply_draft,status,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,'draft',?,?)`)
          .run(rid, S, source, stars, author, String(b.body || "").trim().slice(0, 2000), draft, now(), now());
        audit(user, "Nhập review khách", `${stars} sao · ${source}${author ? " · " + author : ""}`);
        return json(res, 201, { ok: true, id: rid, reply_draft: draft,
          warning: stars <= 2 ? "Review xấu 1–2 sao: trả lời xin lỗi lịch sự, mời khách liên hệ riêng với chủ, không tranh cãi công khai." : "" });
      }
      m = p.match(/^\/api\/marketing\/reviews\/([^/]+)$/);
      if (m && (req.method === "PATCH" || req.method === "DELETE")) {
        const review = db.prepare("SELECT * FROM marketing_reviews WHERE id=? AND salon_id=?").get(m[1], S);
        if (!review) return json(res, 404, { error: "Không thấy review này trong tiệm." });
        if (req.method === "DELETE") {
          db.prepare("DELETE FROM marketing_reviews WHERE id=?").run(review.id);
          audit(user, "Xóa review đã nhập", `${review.stars} sao · ${review.author || review.source}`);
          return json(res, 200, { ok: true });
        }
        const status = b.status !== undefined ? String(b.status) : review.status;
        if (!["draft", "approved", "posted"].includes(status))
          return json(res, 400, { error: "Trạng thái review chỉ là draft, approved hoặc posted." });
        const draft = b.reply_draft !== undefined ? String(b.reply_draft).trim() : review.reply_draft;
        if (!draft) return json(res, 400, { error: "Câu trả lời review không được trống." });
        db.prepare("UPDATE marketing_reviews SET reply_draft=?,status=?,replied_at=?,updated_at=? WHERE id=?")
          .run(draft.slice(0, 2000), status,
            status === "posted" ? (review.replied_at || Date.now()) : review.replied_at, now(), review.id);
        audit(user, status === "posted" ? "Đánh dấu đã trả lời review"
          : status === "approved" ? "Duyệt câu trả lời review" : "Sửa câu trả lời review",
          `${review.stars} sao · ${review.author || review.source}`);
        return json(res, 200, { ok: true, id: review.id, status });
      }
      if (p === "/api/marketing/banner.png" && req.method === "POST") {
        const png = bannerPng(salon, base, b);
        audit(user, "Tải banner marketing PNG", String(b.template_id || "weekday"));
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "Cache-Control": "private, no-store",
          "Content-Disposition": `attachment; filename="banner-${String(b.template_id || "weekday").replace(/[^a-z0-9-]/gi, "")}.png"`,
          "X-Content-Type-Options": "nosniff" });
        return res.end(png);
      }
      return json(res, 404, { error: "Không có đường dẫn marketing này." });
    }
    return json(res, 404, { error: "Không có đường dẫn này." });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "Lỗi máy chủ." });
  }
};
const server = http.createServer(handler);
module.exports = handler;
if (require.main === module) server.listen(PORT, () => console.log(`TiệmNail CRM backend: http://localhost:${PORT}  DB: ${DB_PATH}  env: ${process.env.NODE_ENV || "development"}  demo-seed: ${SEED_DEMO}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => {
  console.log(sig + " — đóng máy chủ, chốt dữ liệu SQLite...");
  server.close(() => { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
});
