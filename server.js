// TiệmNail CRM backend — Node >=22, zero external dependencies.
// Storage: SQLite via node:sqlite. Auth: scrypt password hash + bearer session token.
// Multi-tenant: every row carries salon_id; every query is scoped by the session's salon.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 8787;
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
  db.prepare("INSERT INTO salons(id,name,timezone,created_at) VALUES(?,?,?,?)").run(salonId, "Lotus Nail Spa (demo)", "America/Chicago", now());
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
  const t1 = Date.now() + 23 * 3600 * 1000, t2 = Date.now() + 49 * 3600 * 1000;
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
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = ""; req.on("data", c => { data += c; if (data.length > 1024 * 1024) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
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
  const r = db.prepare(`INSERT OR IGNORE INTO messages(id,salon_id,customer_id,to_name,kind,body,status,dedupe_key,created_at)
    VALUES(?,?,?,?,?,?,'queued',?,?)`).run(id("msg_"), salonId, customerId || "", toName, kind, body, dedupeKey || null, now());
  return r.changes > 0;
}
// Reminder engine: confirmation on booking, then 48h and 24h reminders.
// Runs every minute; dedupe_key guarantees each reminder is queued exactly once,
// even across restarts or overlapping runs. Only customers who opted in get texts.
function runReminders(nowMs = Date.now()) {
  const rows = db.prepare(`SELECT a.*, s.name salon_name, s.timezone tz, c.name customer_name, c.sms_opt_in,
      sv.name service_name, t.name tech_name
    FROM appointments a JOIN salons s ON s.id=a.salon_id
    LEFT JOIN customers c ON c.id=a.customer_id
    LEFT JOIN services sv ON sv.id=a.service_id
    LEFT JOIN techs t ON t.id=a.tech_id
    WHERE a.starts_at IS NOT NULL AND a.starts_at > ? AND a.status IN ('booked','confirmed')`).all(nowMs);
  let queued = 0;
  for (const a of rows) {
    if (!a.customer_id || !a.sms_opt_in) continue;
    const first = String(a.customer_name || "").split(" ")[0];
    const salon = a.salon_name.replace(" (demo)", "");
    const when = fmtWhen(a.starts_at, a.tz);
    const detail = `${a.service_name || "appointment"}${a.tech_name ? " with " + a.tech_name : ""} on ${when}`;
    if (queueMessage(a.salon_id, a.customer_id, a.customer_name, "confirmation",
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

function salonState(salonId, role) {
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
  const tickets = q("SELECT * FROM tickets WHERE salon_id=? ORDER BY created_at DESC");
  const liveTickets = tickets.filter(k => !k.voided_at);
  const salonRow = db.prepare("SELECT timezone FROM salons WHERE id=?").get(salonId);
  const todayTickets = liveTickets.filter(k => salonDateStr(salonRow?.timezone, Date.parse(k.created_at)) === todayStr);
  const messages = q("SELECT * FROM messages WHERE salon_id=? ORDER BY created_at DESC LIMIT 50");
  const payroll = techs.map(t => {
    const mine = liveTickets.filter(k => k.tech_id === t.id);
    const sales = mine.reduce((a, k) => a + k.amount, 0);
    const tip = mine.reduce((a, k) => a + k.tip, 0);
    const commission = sales * t.split_pct / 100;
    return { tech_id: t.id, name: t.name, split_pct: t.split_pct, bills: mine.length, sales, tip, commission, pay: commission + tip };
  });
  const state = { services, techs, customers, appointments, queue, tickets, messages,
    dashboard: {
      revenue: todayTickets.reduce((a, k) => a + k.amount, 0),
      tips: todayTickets.reduce((a, k) => a + k.tip, 0),
      bills: todayTickets.length, waiting: queue.length,
      lapsed: customers.filter(c => c.last_visit_days >= 45).length,
      upcoming: appointments.filter(a => ["booked", "confirmed"].includes(a.status)).length,
    } };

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
    const commission = sales*t.split_pct/100;
    return { tech_id:t.id, name:t.name, split_pct:t.split_pct, bills:mine.length, sales, tip, commission, pay:commission+tip }; });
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
  if (freeTechs.length && !queue.length) alerts.push({ level:"green", tab:"queue",
    text: freeTechs.length + " thợ đang rảnh, chưa có khách chờ — ghế trống giờ thấp điểm" });
  state.owner_home = {
    today: { ...today, avg_ticket: today.bills ? today.revenue/today.bills : 0 },
    yesterday, same_weekday_last_week: sameWeekday,
    chairs: { busy: busyTechs.length, free: freeTechs.length, off: techs.length-activeTechs.length,
      busy_pct: activeTechs.length ? Math.round(busyTechs.length/activeTechs.length*100) : 0 },
    waiting: queue.length, longest_wait_mins: queue.length ? Math.max(...queue.map(q=>q.wait_mins)) : 0,
    today_appointments: todayAppts.length, unconfirmed: unconfirmed.length, noshow_7d: noshow7,
    lapsed: state.dashboard.lapsed, queued_messages: queuedMsgs,
    free_techs: freeTechs, rebook_due: rebookDue, alerts,
    popular_service_ids: popularServiceIds,
    payroll_today: payrollOf(todayTickets), payroll_week: payrollOf(weekTickets),
    sample_note: liveTickets.length < 10 ? "Dữ liệu còn ít ("+liveTickets.length+" bill) — số so sánh chỉ để tham khảo." : "",
  };
  if (role === "tech") { delete state.owner_home; } else state.payroll = payroll; // thợ không xem lương người khác
  return state;
}
function suggestTech(salonId, serviceId, requestTechId) {
  ensureTurnDay(salonId);
  const techs = db.prepare("SELECT * FROM techs WHERE salon_id=? AND status='free'").all(salonId)
    .map(t => ({ ...t, skills: JSON.parse(t.skills) }));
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
const handler = async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
      return res.end(fs.readFileSync(path.join(__dirname, "public", "index.html")));
    }
    if (p === "/api/health") return json(res, 200, { ok: true, service: "tiemnail-crm", version: "0.8.0" });

    if (p === "/api/register" && req.method === "POST") {
      const b = await readBody(req);
      if (!b.salonName || !b.email || !b.password || b.password.length < 8)
        return json(res, 400, { error: "Cần tên tiệm, email và mật khẩu từ 8 ký tự." });
      if (db.prepare("SELECT id FROM users WHERE email=?").get(b.email.toLowerCase()))
        return json(res, 409, { error: "Email đã có tài khoản." });
      const salonId = id("sal_"), userId = id("usr_");
      db.prepare("INSERT INTO salons(id,name,timezone,created_at) VALUES(?,?,?,?)").run(salonId, b.salonName, validTimezone(b.timezone) ? b.timezone : "America/Chicago", now());
      db.prepare("INSERT INTO users(id,salon_id,name,email,pass_hash,role,created_at) VALUES(?,?,?,?,?,?,?)").run(userId, salonId, b.name || "Chủ tiệm", b.email.toLowerCase(), hashPass(b.password), "owner", now());
      seedSalon(salonId);
      return json(res, 201, { token: newSession(userId), salonName: b.salonName, role: "owner" });
    }
    if (p === "/api/login" && req.method === "POST") {
      const b = await readBody(req);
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
      const u = db.prepare("SELECT id, active FROM users WHERE email=?").get(String(b.email || "").toLowerCase());
      if (u && u.active) makeResetToken(u.id);
      // Token chỉ gửi qua email khi SMTP đã cấu hình trên VPS; API công khai không bao giờ trả token.
      // Trên demo chưa có SMTP: nhân viên nhờ chủ tiệm đặt lại trong tab Nhân viên.
      return json(res, 200, { ok: true, message: "Nếu email có tài khoản, mã đặt lại mật khẩu sẽ được gửi qua email khi hệ thống email đã cấu hình. Trên bản demo, nhờ chủ tiệm đặt lại giúp trong tab Nhân viên." });
    }
    if (p === "/api/reset-password" && req.method === "POST") {
      const b = await readBody(req);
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

    const user = authUser(req);
    if (!user) return json(res, 401, { error: "Chưa đăng nhập." });
    const S = user.salon_id;
    const b = req.method === "GET" ? {} : await readBody(req);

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
    if (p === "/api/me") { const salon = db.prepare("SELECT timezone FROM salons WHERE id=?").get(S);
      return json(res, 200, { name: user.name, email: user.email, role: user.role, salonName: user.salon_name, timezone: salon?.timezone || "America/Chicago" }); }
    if (p === "/api/salon" && req.method === "PATCH") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm đổi được múi giờ." });
      if (!validTimezone(b.timezone)) return json(res, 400, { error: "Múi giờ không hợp lệ. Ví dụ: America/Chicago, America/New_York, America/Los_Angeles." });
      db.prepare("UPDATE salons SET timezone=? WHERE id=?").run(b.timezone, S);
      return json(res, 200, { ok: true, timezone: b.timezone });
    }
    if (p === "/api/reminders/run" && req.method === "POST") {
      return json(res, 200, { ok: true, queued: runReminders() });
    }
    if (p === "/api/state") return json(res, 200, salonState(S, user.role));
    let m;
    // --- v0.6: tài khoản nhân viên (chỉ chủ), báo cáo, nhật ký, tìm khách ---
    if (p === "/api/staff" && req.method === "GET") {
      if (user.role !== "owner") return json(res, 403, { error: "Chỉ chủ tiệm quản lý được tài khoản nhân viên." });
      return json(res, 200, { staff: db.prepare(
        "SELECT id,name,email,role,active,created_at FROM users WHERE salon_id=? ORDER BY created_at").all(S) });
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
      const uid = id("usr_");
      db.prepare("INSERT INTO users(id,salon_id,name,email,pass_hash,role,created_at,active) VALUES(?,?,?,?,?,?,?,1)")
        .run(uid, S, String(b.name).trim(), email, hashPass(b.password), b.role, now());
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
      const days = url.searchParams.get("days") === "30" ? 30 : 7;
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
        const commission = sales * t.split_pct / 100;
        return { tech_id: t.id, name: t.name, split_pct: t.split_pct, bills: mine.length, sales, tip, commission, pay: commission + tip };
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
      return json(res, 200, { days, revenue, tips, bills: tickets.length,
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
      return json(res, 200, { customers: db.prepare(
        "SELECT * FROM customers WHERE salon_id=? AND (name LIKE ? OR phone LIKE ?)").all(S, q, q)
        .map(c => ({ ...c, last_visit_days: lastVisitDays(c) })).sort((a, b) => b.last_visit_days - a.last_visit_days) });
    }


    if (p === "/api/techs" && req.method === "POST") {
      if (!b.name) return json(res, 400, { error: "Thiếu tên thợ." });
      const tid = id("tech_");
      db.prepare("INSERT INTO techs(id,salon_id,name,skills,split_pct,turns_today,status) VALUES(?,?,?,?,?,0,'free')")
        .run(tid, S, b.name, JSON.stringify(b.skills || []), Math.min(90, Math.max(10, +b.split_pct || 60)));
      audit(user, "Thêm thợ", b.name);
      return json(res, 201, { id: tid });
    }
    m = p.match(/^\/api\/techs\/([^/]+)\/status$/);
    if (m && req.method === "PATCH") {
      if (!["free", "busy", "off"].includes(b.status)) return json(res, 400, { error: "Trạng thái không hợp lệ." });
      const r = db.prepare("UPDATE techs SET status=?, status_since=? WHERE id=? AND salon_id=?").run(b.status, Date.now(), m[1], S);
      return r.changes ? json(res, 200, { ok: true }) : json(res, 404, { error: "Không thấy thợ." });
    }
    if (p === "/api/customers" && req.method === "POST") {
      if (!b.name) return json(res, 400, { error: "Thiếu tên khách." });
      const cid = id("cus_");
      db.prepare(`INSERT INTO customers(id,salon_id,name,phone,pref_tech_id,last_visit_days,visits,spent,sms_opt_in,note)
        VALUES(?,?,?,?,?,0,0,0,?,?)`).run(cid, S, b.name, b.phone || "", b.pref_tech_id || "", b.sms_opt_in ? 1 : 0, b.note || "");
      audit(user, "Thêm khách", b.name);
      return json(res, 201, { id: cid });
    }
    if (p === "/api/appointments" && req.method === "POST") {
      if (!b.service_id || (!b.starts_at && !b.when_text)) return json(res, 400, { error: "Thiếu dịch vụ hoặc thời gian hẹn." });
      const service = db.prepare("SELECT * FROM services WHERE id=? AND salon_id=?").get(b.service_id, S);
      if (!service) return json(res, 404, { error: "Không thấy dịch vụ." });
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
        }
      }
      const aid = id("appt_");
      db.prepare(`INSERT INTO appointments(id,salon_id,customer_id,walkin_name,service_id,tech_id,when_text,starts_at,ends_at,status,deposit,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,'booked',?,?)`).run(aid, S, b.customer_id || "", b.walkin_name || "", b.service_id, b.tech_id || "", whenText, startsAt, endsAt, +b.deposit || 0, now());
      audit(user, "Đặt lịch hẹn", `${b.walkin_name || "khách"} · ${service.name} · ${whenText}`);
      const queued = runReminders();
      return json(res, 201, { id: aid, starts_at: startsAt, ends_at: endsAt, when_text: whenText, reminders_queued: queued });
    }
    m = p.match(/^\/api\/appointments\/([^/]+)$/);
    if (m && req.method === "PATCH") {
      if (!["booked", "confirmed", "done", "noshow", "cancelled"].includes(b.status))
        return json(res, 400, { error: "Trạng thái không hợp lệ." });
      const r = db.prepare("UPDATE appointments SET status=? WHERE id=? AND salon_id=?").run(b.status, m[1], S);
      if (r.changes) audit(user, "Đổi trạng thái lịch hẹn", b.status);
      return r.changes ? json(res, 200, { ok: true }) : json(res, 404, { error: "Không thấy lịch hẹn." });
    }
    if (p === "/api/queue" && req.method === "POST") {
      if (!b.customer_name || !b.service_id) return json(res, 400, { error: "Thiếu tên khách hoặc dịch vụ." });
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
      if (!t) return json(res, 409, { error: "Chưa có thợ rảnh phù hợp để giao turn." });
      db.exec("BEGIN");
      try {
        db.prepare("UPDATE techs SET turns_today=turns_today+1, status='busy', status_since=? WHERE id=?").run(Date.now(), t.id);
        db.prepare("DELETE FROM queue WHERE id=?").run(q.id);
        const svcRow = db.prepare("SELECT mins FROM services WHERE id=?").get(q.service_id);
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
      if (!tech) return json(res, 404, { error: "Không thấy thợ." });
      const amount = Math.max(0, +b.amount || 0), tip = Math.max(0, +b.tip || 0);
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
        reviewQueued = queueMessage(S, customer.id, customer.name, "review_rebook",
          `Hi ${first}, thanks for visiting ${user.salon_name.replace(" (demo)", "")}! We'd love your honest review, and we can hold your next appointment at the same time in a few weeks. Reply STOP to opt out.`,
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
      const c = db.prepare("SELECT * FROM customers WHERE id=? AND salon_id=?").get(m[1], S);
      if (!c) return json(res, 404, { error: "Không thấy khách." });
      if (!c.sms_opt_in) return json(res, 403, { error: "Khách chưa đồng ý nhận tin marketing — hệ thống chặn gửi." });
      const first = c.name.split(" ")[0];
      const mid = id("msg_");
      db.prepare("INSERT INTO messages(id,salon_id,customer_id,to_name,kind,body,status,created_at) VALUES(?,?,?,?,'winback',?,'queued',?)")
        .run(mid, S, c.id, c.name,
          `Hi ${first}, it's ${user.salon_name.replace(" (demo)", "")}. It's been a while since your last visit. We have openings Mon-Thu this week and saved you $10 off a gel service in those hours. Reply STOP to opt out.`, now());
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
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM tickets WHERE service_id=?) +
          (SELECT COUNT(*) FROM appointments WHERE service_id=?) +
          (SELECT COUNT(*) FROM queue WHERE service_id=?) c`).get(m[1], m[1], m[1]).c;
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
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM tickets WHERE tech_id=?) +
          (SELECT COUNT(*) FROM appointments WHERE tech_id=? AND status IN ('booked','confirmed')) c`).get(m[1], m[1]).c;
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
        const used = db.prepare(`SELECT (SELECT COUNT(*) FROM appointments WHERE customer_id=? AND status IN ('booked','confirmed')) c`).get(m[1]).c;
        if (used) return json(res, 409, { error: "Khách còn lịch hẹn sắp tới. Anh hủy lịch trước rồi mới xóa khách." });
        db.prepare("DELETE FROM messages WHERE salon_id=? AND customer_id=?").run(S, m[1]);
        db.prepare("UPDATE appointments SET customer_id='' WHERE salon_id=? AND customer_id=?").run(S, m[1]);
        audit(user, "Xóa khách", custRow.name);
        db.prepare("DELETE FROM customers WHERE id=? AND salon_id=?").run(m[1], S);
        return json(res, 200, { ok: true });
      }
      const name = b.name !== undefined ? String(b.name).trim() : custRow.name;
      if (!name) return json(res, 400, { error: "Tên khách không được trống." });
      db.prepare(`UPDATE customers SET name=?,phone=?,pref_tech_id=?,sms_opt_in=?,note=? WHERE id=? AND salon_id=?`).run(
        name,
        b.phone !== undefined ? String(b.phone) : custRow.phone,
        b.pref_tech_id !== undefined ? String(b.pref_tech_id || "") : custRow.pref_tech_id,
        b.sms_opt_in !== undefined ? (b.sms_opt_in ? 1 : 0) : custRow.sms_opt_in,
        b.note !== undefined ? String(b.note) : custRow.note, m[1], S);
      audit(user, "Sửa khách", name);
      return json(res, 200, { ok: true });
    }

    if (p === "/api/export/customers.csv") {
      if (user.role === "tech") return json(res, 403, { error: "Thợ không xuất được dữ liệu khách." });
      const rows = db.prepare("SELECT * FROM customers WHERE salon_id=?").all(S);
      const csv = [["name", "phone", "days_since_last_visit", "visits", "total_spent_usd", "sms_opt_in", "note"]]
        .concat(rows.map(c => [c.name, c.phone, lastVisitDays(c), c.visits, c.spent, c.sms_opt_in ? "yes" : "no", c.note]))
        .map(r => r.map(x => '"' + String(x ?? "").replace(/"/g, '""') + '"').join(",")).join("\n");
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=customers.csv" });
      return res.end(csv);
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
