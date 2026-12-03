// مُلّاك على الكمبيوتر: نفس دفتر الحساب (Firestore) اللي يستخدمه التطبيق.
//
// الشكل نفسه حق التطبيق: ledgers/{دفتر}/records/{عنصر} = { t: النوع، f: الخانات، d: محذوف، by، byName، dev، updatedAt }
// - أول تحميل: استعلام REST بخانات مختارة بس (بدون الصور والملفات، عشان يكون خفيف)
// - الصور والمستندات: تنزل بس لما تفتحها. الجديدة من خادم الملفات (Cloudflare R2)، والقديمة من Firestore نفسه
// - بعده: مستمع حي (Firestore SDK) على اللي تغيّر بعد آخر تحديث، فتعديلات الجوال تطلع خلال ثانية
// - الكتابة: نفس طريقة التطبيق (commit + updatedAt من السيرفر)، والجوال يسحبها خلال ثواني
// - تعديل عنصر موجود: نجيبه كامل أول (عشان ما نضيّع صورته أو خاناته الثانية) ونرجّعه كامل
// قوانين Firestore هي اللي تقرر مين يقرا ومين يكتب («يشوف بس» ما يقدر يكتب حتى لو حاول).

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, signInWithPopup,
  GoogleAuthProvider, OAuthProvider, sendPasswordResetEmail, signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, query, where, onSnapshot, Timestamp, Bytes,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { FIREBASE } from "./config.js";

const app = initializeApp(FIREBASE);
const auth = getAuth(app);
const db = getFirestore(app);
const ROOT = `projects/${FIREBASE.projectId}/databases/(default)/documents`;
const DOCS = `https://firestore.googleapis.com/v1/${ROOT}`;
const GRACE_DAYS = 5;
const APP_STORE = "https://apps.apple.com/sa/app/id6834990794";

// ───────────── اللغة ─────────────
let lang = "ar";
try { lang = localStorage.getItem("mullak.lang") || "ar"; } catch {}
if (lang !== "en") lang = "ar";
const tr = (ar, en) => (lang === "en" ? en : ar);
document.documentElement.lang = lang;
document.documentElement.dir = lang === "en" ? "ltr" : "rtl";
document.title = tr("مُلّاك على الكمبيوتر", "Mullak on your computer");

// ───────────── الحالة ─────────────
const S = {
  user: null, ledger: null, role: null, plan: 0, ownerName: "",
  recs: new Map(), cursor: null, live: false, unsub: null,
  view: "home", payFilter: "open", search: "", tenFilter: "all", expOffset: 0, payProp: "", mtFilter: "open", meterKind: "all",
  team: 1, syncAt: null,
  loaded: false, error: null,
};
let DEV = "web";
try {
  DEV = localStorage.getItem("mullak.dev") || "web-" + crypto.randomUUID().slice(0, 8);
  localStorage.setItem("mullak.dev", DEV);
} catch { DEV = "web-" + Math.random().toString(36).slice(2, 10); }
try { const v = localStorage.getItem("mullak.view"); if (v) S.view = v; } catch {}

const $app = document.getElementById("app");
const $dlg = document.getElementById("dialog");
const $toast = document.getElementById("toast");

// ───────────── أدوات ─────────────
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (h) => (Math.round(h) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });
const sar = (h) => `${money(h)} ${tr("ر.س", "SAR")}`;
const pad = (n) => String(n).padStart(2, "0");
const fmtDate = (d) => (d ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}` : "");
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const daysBetween = (a, b) => Math.round((dayStart(b) - dayStart(a)) / 86400000);
const uuid = () => crypto.randomUUID().toUpperCase();
const canEdit = () => S.role === "owner" || S.role === "editor";

function toast(text, ms = 2600) {
  $toast.textContent = text;
  $toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => ($toast.hidden = true), ms);
}

// ───────────── REST ─────────────
async function rest(method, url, body) {
  const token = await auth.currentUser.getIdToken();
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(tr("ما فيه اتصال بالإنترنت. جرّب مرة ثانية.", "You're offline. Try again."));
  }
  if (res.status === 404) { const e = new Error("notFound"); e.code = 404; throw e; }
  if (res.status === 401 || res.status === 403) {
    const e = new Error(tr("ما عندك صلاحية على هذا.", "You don't have permission for this.")); e.code = 403; throw e;
  }
  if (!res.ok) throw new Error(tr("صار خطأ في الحفظ. جرّب مرة ثانية.", "Couldn't save. Try again."));
  return res.json();
}

// قيم Firestore (REST) ← قيم عادية
function dv(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return new Date(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(dv);
  if ("mapValue" in v) return decodeMap(v.mapValue.fields || {});
  if ("bytesValue" in v) return { inline: true }; // ملف محفوظ داخل الوثيقة (ينزل لما تفتحه)
  return null;
}
function decodeMap(fields) {
  const out = {};
  for (const k in fields) out[k] = dv(fields[k]);
  return out;
}
// قيم SDK (المستمع الحي) ← قيم عادية
function sv(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Timestamp) return v.toDate();
  if (v instanceof Bytes) return { inline: true };
  if (Array.isArray(v)) return v.map(sv);
  if (typeof v === "object") { const o = {}; for (const k in v) o[k] = sv(v[k]); return o; }
  return v;
}
// قيم عادية ← Firestore (REST) بنوع ثابت (نفس اللي يكتبه التطبيق)
const V = {
  s: (x) => ({ stringValue: String(x ?? "") }),
  i: (x) => ({ integerValue: String(Math.round(x || 0)) }),
  f: (x) => ({ doubleValue: Number(x || 0) }),
  b: (x) => ({ booleanValue: !!x }),
  d: (x) => (x ? { timestampValue: x.toISOString() } : { nullValue: null }),
  r: (x) => (x ? { stringValue: x } : { nullValue: null }),
};

// ───────────── الدفتر ─────────────
const FIELDS = [
  "name", "kindRaw", "city", "district", "notes", "fullName", "phone", "nationalId", "floor", "sortOrder",
  "propertyRef", "startDate", "endDate", "annualRentHalalas", "frequencyRaw", "statusRaw", "unitRef", "tenantRef",
  "depositHalalas", "dueDate", "amountHalalas", "vatHalalas", "isCancelled", "lateFeeHalalas", "lateFeeWaived",
  "creditHalalas", "leaseRef", "sequence", "date", "categoryRaw", "note", "methodRaw", "installmentRef", "createdAt",
  "title", "fileExtension",
  // الصيانة والعدادات
  "details", "urgent", "reportedAt", "startedAt", "doneAt", "technicianName", "technicianPhone",
  "intervalMonths", "nextDue", "lastDoneAt", "lastCostHalalas", "remindDays", "isPaused", "value", "occasionRaw",
];
// الملفات: بصمة الملف اللي على R2 بس (الملف القديم داخل الوثيقة ما ينسحب هنا، ثقيل)
const FILE_REFS = ["data.file", "receipt.file", "photo.file"];

// meta: مين عدّل ومن وين (by, byName, dev) لـ«آخر التحديثات»
function applyDoc(name, t, deleted, f, stamp, meta = {}) {
  if (stamp && (!S.cursor || stamp > S.cursor)) S.cursor = stamp;
  if (deleted) S.recs.delete(name);
  else S.recs.set(name, { t, f: f || {}, at: stamp || null, by: meta.by || "", byName: meta.byName || "", dev: meta.dev || "" });
}

async function loadAll() {
  S.recs.clear();
  S.cursor = null;
  for (;;) {
    const q = {
      from: [{ collectionId: "records" }],
      orderBy: [{ field: { fieldPath: "updatedAt" }, direction: "ASCENDING" }],
      limit: 400,
      select: { fields: ["t", "d", "updatedAt", "by", "byName", "dev", ...[...FIELDS, ...FILE_REFS].map((k) => "f." + k)].map((fieldPath) => ({ fieldPath })) },
    };
    if (S.cursor) {
      q.where = { fieldFilter: { field: { fieldPath: "updatedAt" }, op: "GREATER_THAN", value: { timestampValue: S.cursor.toISOString() } } };
    }
    const rows = await rest("POST", `${DOCS}/ledgers/${S.ledger}:runQuery`, { structuredQuery: q });
    const docs = rows.filter((r) => r.document).map((r) => r.document);
    for (const doc of docs) {
      const name = doc.name.split("/").pop();
      const f = doc.fields || {};
      applyDoc(name, dv(f.t), dv(f.d) === true, f.f ? decodeMap(f.f.mapValue.fields || {}) : {}, dv(f.updatedAt), { by: dv(f.by), byName: dv(f.byName), dev: dv(f.dev) });
    }
    if (docs.length < 400) break;
  }
  findOldFiles();
}

// الإيصالات والصور المحفوظة داخل الوثيقة (قبل R2): نعرف بس إنها موجودة، والملف نفسه ينزل لما تفتحه.
// قراءة وحدة لكل عنصر عنده ملف قديم، مرة وحدة لكل فتحة
async function findOldFiles() {
  let found = false;
  for (const key of ["receipt", "photo"]) {
    try {
      const rows = await rest("POST", `${DOCS}/ledgers/${S.ledger}:runQuery`, { structuredQuery: {
        from: [{ collectionId: "records" }],
        where: { unaryFilter: { op: "IS_NOT_NULL", field: { fieldPath: "f." + key } } },
        select: { fields: [{ fieldPath: "t" }] },
      } });
      for (const r of rows) {
        const rec = r.document && S.recs.get(r.document.name.split("/").pop());
        if (rec && !rec.f[key]) { rec.f[key] = { inline: true }; found = true; }
      }
    } catch (e) { console.log(key, "files:", e.message); }
  }
  if (found) render();
}

function listen() {
  S.unsub?.();
  const since = Timestamp.fromDate(new Date((S.cursor ? S.cursor.getTime() : 0) - 1000));
  const q = query(collection(db, "ledgers", S.ledger, "records"), where("updatedAt", ">", since));
  let first = true;
  S.unsub = onSnapshot(q, (snap) => {
    S.live = true;
    S.syncAt = new Date();
    let changed = false;
    const incoming = [];
    for (const ch of snap.docChanges()) {
      if (ch.type === "removed") continue; // خرج من الاستعلام بس، ما انحذف
      const data = ch.doc.data({ serverTimestamps: "estimate" });
      applyDoc(ch.doc.id, data.t, data.d === true, sv(data.f || {}), sv(data.updatedAt), data);
      changed = true;
      if (!first && !ch.doc.metadata.hasPendingWrites && data.dev !== DEV && data.d !== true && FEED_KINDS.has(data.t)) incoming.push(ch.doc.id);
    }
    first = false;
    if (changed) render();
    else renderLive();
    notifyChanges(incoming);
  }, (err) => {
    S.live = false;
    renderLive();
    if (err.code === "permission-denied") {
      S.error = tr("ما عاد عندك وصول لهالدفتر. يمكن صاحبه شالك من الفريق.", "You no longer have access to this ledger.");
      render();
    } else {
      // وصلنا حد Firebase اليومي: نستنى ٥ دقايق بدل ما نعيد كل ٥ ثواني
      setTimeout(listen, err.code === "resource-exhausted" ? 300000 : 5000);
    }
  });
}

async function openLedger() {
  S.loaded = false; S.error = null;
  render();
  const uid = S.user.uid;
  let ledger = uid;
  try {
    const me = await rest("GET", `${DOCS}/users/${uid}`);
    const active = dv(me.fields?.activeLedger);
    if (active) ledger = active;
  } catch {}
  let doc;
  try {
    doc = await rest("GET", `${DOCS}/ledgers/${ledger}`);
  } catch (e) {
    if (ledger !== uid) { ledger = uid; try { doc = await rest("GET", `${DOCS}/ledgers/${uid}`); } catch {} }
    if (!doc) {
      S.error = tr("هذا الحساب ما عليه دفتر للحين. افتح مُلّاك على جوالك، وادخل من «الإعدادات ← حسابك» بنفس الطريقة اللي دخلت فيها هنا (Apple أو Google أو الإيميل). أول ما تدخل هناك، بياناتك تطلع هنا تلقائي.",
                   "This account has no ledger yet. Open Mullak on your phone and sign in from Settings ▸ Account the same way you signed in here (Apple, Google or email). Once you do, your data shows up here automatically.");
      S.loaded = true; render(); return;
    }
  }
  const f = decodeMap(doc.fields || {});
  S.ledger = ledger;
  S.role = (f.members || {})[uid] || (ledger === uid ? "owner" : null);
  S.plan = Number(f.plan || 0);
  S.team = Object.keys(f.members || {}).length || 1;
  S.ownerName = (f.names || {})[f.owner] || f.ownerEmail || "";
  if (S.plan < 2) { S.loaded = true; render(); return; }
  try {
    await loadAll();
  } catch (e) {
    S.error = e.message; S.loaded = true; render(); return;
  }
  S.loaded = true;
  S.syncAt = new Date();
  render();
  listen();
}

// ───────────── الحساب من السجلات ─────────────
function model() {
  const by = {};
  for (const [id, r] of S.recs) (by[r.t] ||= []).push({ id, ...r.f });
  const list = (t) => by[t] || [];
  const props = list("Property").sort((a, b) => (a.name || "").localeCompare(b.name || "", "ar"));
  const units = list("RentalUnit");
  const tenants = list("Tenant");
  const leases = list("Lease");
  const insts = list("Installment");
  const pays = list("Payment");
  const exps = list("Expense");
  const docs = list("TenantDocument").sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const reqs = list("MaintenanceRequest");
  const scheds = list("MaintenanceSchedule");
  const readings = list("MeterReading");
  const P = Object.fromEntries(props.map((x) => [x.id, x]));
  const U = Object.fromEntries(units.map((x) => [x.id, x]));
  const T = Object.fromEntries(tenants.map((x) => [x.id, x]));
  const L = Object.fromEntries(leases.map((x) => [x.id, x]));
  const I = Object.fromEntries(insts.map((x) => [x.id, x]));
  for (const p of props) p.units = [];
  for (const u of units) { u.leases = []; P[u.propertyRef]?.units.push(u); }
  for (const p of props) p.units.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || (a.name || "").localeCompare(b.name || "", "ar", { numeric: true }));
  for (const l of leases) { l.insts = []; l.unit = U[l.unitRef]; l.tenant = T[l.tenantRef]; l.unit?.leases.push(l); }
  for (const u of units) {
    u.active = u.leases.filter((l) => (l.statusRaw || "active") === "active").sort((a, b) => b.startDate - a.startDate)[0] || null;
    u.property = P[u.propertyRef];
  }
  for (const i of insts) { i.pays = []; i.lease = L[i.leaseRef]; i.lease?.insts.push(i); }
  for (const p of pays) { p.inst = I[p.installmentRef]; p.inst?.pays.push(p); }
  const today = new Date();
  for (const i of insts) {
    i.paid = i.pays.reduce((s, p) => s + (p.amountHalalas || 0), 0);
    i.total = (i.amountHalalas || 0) + (i.lateFeeHalalas || 0);
    i.remaining = Math.max(0, i.total - i.paid);
    const days = i.dueDate ? daysBetween(today, i.dueDate) : 0;
    i.days = days;
    i.status = i.isCancelled ? "cancelled" : i.remaining === 0 ? "paid" : days < -GRACE_DAYS ? "overdue"
      : i.paid > 0 ? "partial" : days <= 7 ? "dueSoon" : "upcoming";
    i.tenant = i.lease?.tenant;
    i.unit = i.lease?.unit;
    i.property = i.unit?.property;
  }
  for (const e of exps) { e.property = P[e.propertyRef]; e.unit = U[e.unitRef]; }
  for (const r of reqs) { r.unit = U[r.unitRef]; r.status = r.statusRaw || "open"; }
  for (const x of scheds) {
    x.unit = U[x.unitRef]; x.property = P[x.propertyRef] || x.unit?.property;
    x.days = x.nextDue ? daysBetween(today, x.nextDue) : 9999;
  }
  for (const r of readings) r.unit = U[r.unitRef];
  return { props, units, tenants, leases, insts, pays, exps, docs, reqs, scheds, readings, P, U, T, L, I };
}

const STATUS = {
  paid: () => tr("مدفوعة", "Paid"), partial: () => tr("مدفوعة جزئياً", "Partly paid"), overdue: () => tr("متأخرة", "Overdue"),
  dueSoon: () => tr("مستحقة قريب", "Due soon"), upcoming: () => tr("قادمة", "Upcoming"), cancelled: () => tr("ملغاة", "Cancelled"),
};
const PROPERTY_KINDS = {
  building: ["عمارة", "Building"], mixed: ["عمارة سكني تجاري", "Mixed-use building"], villa: ["فيلا", "Villa"],
  compound: ["مجمّع سكني", "Compound"], shops: ["محلات تجارية", "Shops"], other: ["أخرى", "Other"],
};
const UNIT_KINDS = {
  apartment: ["شقة", "Apartment"], villa: ["فيلا", "Villa"], floor: ["دور", "Floor"], annex: ["ملحق", "Annex"],
  shop: ["محل", "Shop"], office: ["مكتب", "Office"], other: ["وحدة", "Unit"],
};
const METHODS = {
  transfer: ["تحويل بنكي", "Bank transfer"], cash: ["كاش", "Cash"], ejar: ["عن طريق منصة إيجار", "Through Ejar"],
  other: ["أخرى", "Other"], deposit: ["خصم من التأمين", "From deposit"],
};
const CATEGORIES = {
  maintenance: ["صيانة", "Maintenance"], cleaning: ["نظافة", "Cleaning"], utilities: ["فواتير كهرباء ومياه", "Utilities"],
  fees: ["رسوم حكومية", "Government fees"], commission: ["عمولة مكتب عقار", "Agent commission"],
  insurance: ["تأمين المبنى", "Building insurance"], other: ["أخرى", "Other"],
};
const DOC_KINDS = {
  nationalID: ["هوية / إقامة", "ID / Iqama"], contract: ["عقد موقّع", "Signed contract"], receipt: ["إيصال / سند", "Receipt"],
  handover: ["محضر استلام وتسليم", "Handover report"], other: ["مستند آخر", "Other document"],
};
const MAINT_KINDS = {
  ac: ["تكييف", "AC"], plumbing: ["سباكة", "Plumbing"], electric: ["كهرباء", "Electrical"], leak: ["تسريب مويه", "Water leak"],
  appliance: ["أجهزة", "Appliances"], doors: ["أبواب وأقفال", "Doors & locks"], paint: ["دهان وتشطيب", "Paint & finish"], other: ["أخرى", "Other"],
};
const MAINT_STATUS = { open: ["جديد", "New", "dueSoon"], inProgress: ["جاري", "In progress", "upcoming"], done: ["انتهى", "Done", "paid"] };
const METER_KINDS = { electricity: ["الكهرباء", "Electricity", "كيلوواط", "kWh"], water: ["المياه", "Water", "م³", "m³"] };
const OCCASIONS = { moveIn: ["دخول مستأجر", "Move-in"], moveOut: ["خروج مستأجر", "Move-out"], regular: ["قراءة عادية", "Regular"], other: ["قراءة عادية", "Regular"] };
const label = (map, key) => { const v = map[key] || map.other; return lang === "en" ? v[1] : v[0]; };
const unitName = (u) => (u ? `${u.property?.name ? u.property.name + " · " : ""}${u.name || label(UNIT_KINDS, u.kindRaw)}` : "");
const chip = (status) => `<span class="chip ${status}">${STATUS[status]()}</span>`;

// ───────────── العرض ─────────────
// التصميم من «Mullak Web UX Canvas»: كل شاشة تبدأ باللي يحتاج شغل، والباقي هادي
const VIEWS = [
  ["home", "الرئيسية", "Home"], ["payments", "الدفعات", "Payments"], ["properties", "العقارات", "Properties"],
  ["tenants", "المستأجرين", "Tenants"], ["expenses", "المصاريف", "Expenses"],
  ["maintenance", "الصيانة", "Maintenance"], ["meters", "العدادات", "Meters"],
];
const ICONS = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  payments: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/>',
  properties: '<path d="M4 21V5l8-3v19M12 8l8 3v10M8 8h.01M8 12h.01M8 16h.01M16 14h.01M16 18h.01"/>',
  tenants: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c1.8.7 3 2.4 3.5 5.2"/>',
  expenses: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>',
  maintenance: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L3.5 17.3a1.8 1.8 0 0 0 2.5 2.5l5.8-5.8a4 4 0 0 0 5.2-5.4l-2.4 2.4-2.3-.4-.4-2.3z"/>',
  meters: '<path d="M4.5 17a8.5 8.5 0 1 1 15 0M12 13l3.5-4"/><circle cx="12" cy="13.5" r="1.2"/>',
  photo: '<rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M21 17l-5-5-8 8"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
  chat: '<path d="M21 12a9 9 0 0 1-13.5 7.8L3 21l1.3-4.4A9 9 0 1 1 21 12z"/>',
  chevron: '<path d="M15 6l-6 6 6 6"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  clip: '<path d="M20.5 11.5l-8.3 8.3a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"/>',
  doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
};
const icon = (k, size = 18, cls = "") => `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k]}</svg>`;
const arrow = () => (lang === "en" ? "→" : "←");
const MONTHS_AR = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (d) => `${(lang === "en" ? MONTHS_EN : MONTHS_AR)[d.getMonth()]} ${d.getFullYear()}`;
const monthShort = (d) => (d ? `${pad(d.getMonth() + 1)}/${d.getFullYear()}` : "");
const sameMonth = (d, ref) => !!d && d.getMonth() === ref.getMonth() && d.getFullYear() === ref.getFullYear();
const sum = (xs, f) => xs.reduce((s, x) => s + (f(x) || 0), 0);
const plain = (h) => String(Math.round(h) / 100);
// العدد بالعربي: 1 «عقار واحد»، 2 «عقارين»، 3-10 «3 عقارات»، 11+ «11 عقار»
function cnt(n, [one, two, few, many], [enOne, enMany]) {
  if (lang === "en") return `${n} ${n === 1 ? enOne : enMany}`;
  if (n === 1) return one;
  if (n === 2) return two;
  return `${n} ${n >= 3 && n <= 10 ? few : many}`;
}
const W = {
  payment: [["دفعة وحدة", "دفعتين", "دفعات", "دفعة"], ["payment", "payments"]],
  day: [["يوم واحد", "يومين", "أيام", "يوم"], ["day", "days"]],
  minute: [["دقيقة", "دقيقتين", "دقايق", "دقيقة"], ["minute", "minutes"]],
  hour: [["ساعة", "ساعتين", "ساعات", "ساعة"], ["hour", "hours"]],
  property: [["عقار واحد", "عقارين", "عقارات", "عقار"], ["property", "properties"]],
  unit: [["وحدة واحدة", "وحدتين", "وحدات", "وحدة"], ["unit", "units"]],
  tenant: [["مستأجر واحد", "مستأجرين", "مستأجرين", "مستأجر"], ["tenant", "tenants"]],
  expense: [["مصروف واحد", "مصروفين", "مصاريف", "مصروف"], ["expense", "expenses"]],
  member: [["شخص واحد", "شخصين", "أشخاص", "شخص"], ["person", "people"]],
  change: [["تعديل واحد", "تعديلين", "تعديلات", "تعديل"], ["change", "changes"]],
  request: [["طلب واحد", "طلبين", "طلبات", "طلب"], ["request", "requests"]],
  reading: [["قراءة وحدة", "قراءتين", "قراءات", "قراءة"], ["reading", "readings"]],
};
const c = (n, w) => cnt(n, W[w][0], W[w][1]);
// إيميل «إخفاء بريدي» من Apple طويل وعشوائي: ما نعرضه
const isRelay = (e) => /@privaterelay\.appleid\.com$/i.test(e || "");
const shownName = (n) => (n && !n.includes("@") ? n : "");
function accountLabel() {
  const e = S.user?.email || "";
  if (!e || isRelay(e)) return S.user?.displayName || tr("حساب Apple", "Apple account");
  return e;
}
function ago(d) {
  if (!d) return "";
  const s = Math.max(0, (Date.now() - d) / 1000);
  if (s < 60) return tr("قبل ثواني", "seconds ago");
  if (s < 3600) return tr(`قبل ${c(Math.round(s / 60), "minute")}`, `${c(Math.round(s / 60), "minute")} ago`);
  if (s < 86400) return tr(`قبل ${c(Math.round(s / 3600), "hour")}`, `${c(Math.round(s / 3600), "hour")} ago`);
  const n = Math.round(s / 86400);
  if (n === 1) return tr("أمس", "yesterday");
  if (n < 30) return tr(`قبل ${c(n, "day")}`, `${c(n, "day")} ago`);
  return fmtDate(d);
}
function whenText(i) {
  if (i.status === "paid") return tr("انسدّت", "Paid");
  if (i.days < 0) return tr(`متأخرة ${c(-i.days, "day")}`, `${c(-i.days, "day")} late`);
  if (i.days === 0) return tr("اليوم", "Today");
  return tr(`بعد ${c(i.days, "day")}`, `In ${c(i.days, "day")}`);
}
const tone = (i) => (i.status === "overdue" ? "red" : i.status === "dueSoon" || i.status === "partial" ? "amber" : "");
const initial = (name) => esc((String(name || "؟").trim()[0] || "؟").toUpperCase());
const role = () => ({ owner: tr("مالك", "Owner"), editor: tr("يعدّل", "Can edit"), viewer: tr("يشوف بس", "View only") }[S.role] || "");

function render() {
  if (!S.user) return renderSignIn();
  if (!S.loaded) { $app.innerHTML = `<div class="center muted">${tr("نجهّز دفترك…", "Loading your ledger…")}</div>`; return; }
  if (S.error) return renderMessage(S.error);
  if (S.plan < 2) return renderUpgrade();
  const m = model();
  const late = m.insts.filter((i) => i.status === "overdue").length;
  $app.innerHTML = `
  <div class="shell">
    <aside class="side">
      <div class="logo">${tr("مُلّاك", "Mullak")}</div>
      <nav aria-label="${tr("الأقسام", "Sections")}">${VIEWS.map(([id, ar, en]) => `<button data-view="${id}" ${S.view === id ? 'aria-current="page"' : ""}>${icon(id)}<span>${tr(ar, en)}</span>${id === "payments" && late ? `<em class="badge" aria-label="${tr("متأخرة", "overdue")}">${late}</em>` : ""}</button>`).join("")}</nav>
      <div class="who">
        ${S.ledger === S.user.uid
          ? `<b>${tr("دفترك", "Your ledger")}</b>`
          : `<span>${tr("دفتر", "Ledger of")} <b>${esc(shownName(S.ownerName) || tr("صاحب الفريق", "the team owner"))}</b></span>`}
        <span>${esc(role())}${S.team > 1 ? " · " + tr(`${c(S.team, "member")} في الفريق`, `team of ${S.team}`) : ""}</span>
        <span class="mail" title="${esc(S.user.email || "")}">${esc(accountLabel())}</span>
        <div class="who-btns"><button data-act="lang">${lang === "en" ? "العربية" : "English"}</button><button data-act="signout">${tr("سجّل خروج", "Sign out")}</button></div>
      </div>
    </aside>
    <main class="content">${view(m)}</main>
  </div>`;
  renderLive();
}

function renderLive() {
  const el = document.getElementById("live");
  if (!el) return;
  el.className = "live" + (S.live ? "" : " off");
  el.innerHTML = `<i></i>${S.live
    ? tr("يتحدّث مباشرة مع جوالك", "Live with your phone") + (S.syncAt ? ` · ${tr("آخر تحديث", "updated")} ${ago(S.syncAt)}` : "")
    : tr("نحاول نتصل…", "Reconnecting…")}${"Notification" in window && Notification.permission === "default"
    ? ` · <button type="button" class="link" data-act="notify">${tr("فعّل التنبيهات", "Turn on alerts")}</button>` : ""}`;
}
setInterval(renderLive, 30000);

function header(title, actions = "", sub = "") {
  return `<header class="head"><div class="titles"><h1>${title}</h1>${sub ? `<span class="muted">${sub}</span>` : ""}<span id="live" class="live"></span></div><div class="actions">${actions}</div></header>`;
}
const payBtn = (cls = "main") => (canEdit() ? `<button class="btn ${cls}" data-act="quick-pay">+ ${tr("سجّل سداد", "Record payment")}</button>` : "");

function view(m) {
  switch (S.view) {
    case "payments": return paymentsView(m);
    case "properties": return propertiesView(m);
    case "tenants": return tenantsView(m);
    case "expenses": return expensesView(m);
    case "maintenance": return maintenanceView(m);
    case "meters": return metersView(m);
    default: return homeView(m);
  }
}

// ── الرئيسية ──
function homeView(m) {
  const now = new Date();
  const open = m.insts.filter((i) => !i.isCancelled && i.remaining > 0);
  const overdue = open.filter((i) => i.status === "overdue").sort((a, b) => a.dueDate - b.dueDate);
  const soon = open.filter((i) => i.status !== "overdue" && i.days <= 30);
  const expected = sum(m.insts.filter((i) => !i.isCancelled && sameMonth(i.dueDate, now)), (i) => i.total);
  const collected = sum(m.pays.filter((p) => sameMonth(p.date, now)), (p) => p.amountHalalas);
  const pct = expected ? Math.min(100, Math.round((collected * 100) / expected)) : 0;
  const rented = m.units.filter((u) => u.active).length;
  const occ = m.units.length ? Math.round((rented * 100) / m.units.length) : 0;
  const attention = open.filter((i) => i.status === "overdue" || i.days <= 14).sort((a, b) => a.dueDate - b.dueDate);
  const first = (S.user.displayName || "").trim().split(/\s+/)[0];
  const hello = now.getHours() < 12 ? tr("صباح الخير", "Good morning") : tr("مساء الخير", "Good evening");
  const sar0 = `<em>${tr("ر.س", "SAR")}</em>`;
  return `
  ${header(first ? `${hello}، ${esc(first)}` : hello,
    `<button class="gsearch" data-act="search">${icon("search", 16)}<span>${tr("ابحث عن مستأجر، وحدة أو عقار", "Find a tenant, unit or property")}</span><kbd>Ctrl K</kbd></button>${payBtn()}`)}
  <section class="stats" aria-label="${tr("الأرقام", "Numbers")}">
    <div class="stat"><small>${tr("محصّل هالشهر", "Collected this month")}</small><b>${money(collected)} ${sar0}</b>
      ${expected ? `<div class="bar green"><i style="width:${pct}%"></i></div><span class="sub">${tr(`من ${money(expected)} متوقعة · ${pct}٪`, `of ${money(expected)} expected · ${pct}%`)}</span>`
        : `<span class="sub">${tr("ما فيه دفعات مستحقة هالشهر", "Nothing due this month")}</span>`}</div>
    <button class="stat" data-go="payments:overdue"><small>${tr("المتأخر", "Overdue")}</small><b class="${overdue.length ? "red" : ""}">${money(sum(overdue, (i) => i.remaining))} ${sar0}</b>
      <span class="sub">${overdue.length ? `${c(overdue.length, "payment")} · ${tr(`أقدمها من ${c(-overdue[0].days, "day")}`, `oldest ${c(-overdue[0].days, "day")} ago`)} ${arrow()}` : tr("ما فيه متأخرات", "Nothing overdue")}</span></button>
    <button class="stat" data-go="payments:soon"><small>${tr("مستحق خلال 30 يوم", "Due in 30 days")}</small><b>${money(sum(soon, (i) => i.remaining))} ${sar0}</b><span class="sub">${soon.length ? `${c(soon.length, "payment")} ${arrow()}` : tr("ما فيه دفعات قريبة", "Nothing due soon")}</span></button>
    <button class="stat" data-go="properties"><small>${tr("الإشغال", "Occupancy")}</small><b>${rented} <em>${tr(`من ${c(m.units.length, "unit")}`, `of ${c(m.units.length, "unit")}`)}</em></b>
      <div class="bar"><i style="width:${occ}%"></i></div><span class="sub">${m.units.length - rented ? tr(`${c(m.units.length - rented, "unit")} فاضية`, `${m.units.length - rented} vacant`) : m.units.length ? tr("كلها مؤجرة", "All rented") : tr("ما فيه وحدات للحين", "No units yet")} ${arrow()}</span></button>
  </section>
  <div class="cols">
    <section class="box wide">
      <h2>${tr("يحتاج انتباهك", "Needs your attention")}<small>${tr("المتأخر واللي خلال أسبوعين", "Overdue and the next two weeks")}</small></h2>
      ${attention.length ? `
      <div class="grid-row att th"><span>${tr("المستأجر", "Tenant")}</span><span>${tr("الاستحقاق", "Due")}</span><span>${tr("الباقي", "Left")}</span><span>${tr("الحالة", "Status")}</span><span></span></div>
      ${attention.slice(0, 8).map((i) => `<div class="grid-row att" data-inst="${i.id}" tabindex="0">
        <span class="stack"><b>${esc(i.tenant?.fullName || "—")}</b><small>${esc(unitName(i.unit))}</small></span>
        <span class="stack"><span class="num">${fmtDate(i.dueDate)}</span><small class="${tone(i)}">${whenText(i)}</small></span>
        <b class="num ${i.status === "overdue" ? "red" : ""}">${money(i.remaining)}</b>
        <span>${chip(i.status)}</span>
        <span class="cell-end">${canEdit() ? `<button class="btn small" data-pay="${i.id}">${tr("سجّل سداد", "Record payment")}</button>` : ""}</span>
      </div>`).join("")}` : `<div class="empty">${tr("ما فيه شي متأخر ولا مستحق قريب. الله يبارك لك.", "Nothing overdue or due soon.")}</div>`}
      <button class="box-foot" data-go="payments:open">${tr("كل الدفعات", "All payments")} ${arrow()}</button>
    </section>
    <div class="narrow">
      <section class="box pad">
        <h2 style="margin:0;font-size:17px">${tr("العقارات", "Properties")}</h2>
        ${m.props.length ? m.props.map((p) => {
          const r = p.units.filter((u) => u.active).length;
          const pc = p.units.length ? Math.round((r * 100) / p.units.length) : 0;
          return `<button class="mini-prop" data-go="properties"><span><b>${esc(p.name)}</b><span class="muted">${tr(`${r} من ${p.units.length}`, `${r} of ${p.units.length}`)}</span></span><div class="bar" style="width:100%"><i style="width:${pc}%"></i></div></button>`;
        }).join("") : `<span class="muted">${tr("ما فيه عقارات للحين.", "No properties yet.")}</span>`}
      </section>
      <section class="box pad">
        <h2 style="margin:0;font-size:17px">${tr("آخر التحديثات", "Recent changes")}</h2>
        ${feedHTML(m)}
      </section>
    </div>
  </div>`;
}

const FEED_KINDS = new Set(["Payment", "Expense", "Tenant", "Lease", "Property", "RentalUnit"]);
// وصف تعديل واحد: مين، وش سوّى، ومن وين
function describeChange(m, r) {
  const me = r.by === S.user.uid;
  const who = me ? tr("أنت", "You") : (r.byName || tr("عضو في الفريق", "A team member"));
  const v = (you, other, en) => (lang === "en" ? en : me ? you : other);
  let what = "";
  if (r.t === "Payment") { const p = m.pays.find((x) => x.id === r.id); what = `${v("سجّلت", "سجّل", "recorded")} ${tr("سداد", "a payment of")} ${money(p?.amountHalalas || 0)} ${tr("ر.س", "SAR")}${p?.inst?.tenant ? ` ${tr("من", "from")} ${p.inst.tenant.fullName}` : ""}`; }
  else if (r.t === "Expense") { const e = m.exps.find((x) => x.id === r.id); const cat = !e?.categoryRaw || e.categoryRaw === "other" ? "" : label(CATEGORIES, e.categoryRaw); what = `${v("أضفت", "أضاف", "added")} ${tr(`مصروف ${cat}`, `a ${cat} expense of`).replace(/\s+/g, " ").trim()} ${money(e?.amountHalalas || 0)} ${tr("ر.س", "SAR")}`; }
  else if (r.t === "Tenant") what = `${v("حدّثت", "حدّث", "updated")} ${tr("بيانات", "")} ${m.T[r.id]?.fullName || ""}`;
  else if (r.t === "Lease") what = `${v("حدّثت", "حدّث", "updated")} ${tr("عقد", "the lease of")} ${m.L[r.id]?.tenant?.fullName || ""}`;
  else if (r.t === "Property") what = `${v("حدّثت", "حدّث", "updated")} ${m.P[r.id]?.name || ""}`;
  else what = `${v("حدّثت", "حدّث", "updated")} ${unitName(m.U[r.id])}`;
  const where = String(r.dev || "").startsWith("web") ? tr("من الموقع", "on the web") : tr("من الجوال", "on the phone");
  return { me, who, what: what.trim(), where };
}

function feedHTML(m) {
  const items = [];
  for (const [id, r] of S.recs) if (FEED_KINDS.has(r.t) && r.at && r.by) items.push({ id, ...r });
  items.sort((a, b) => b.at - a.at);
  if (!items.length) return `<span class="muted" style="font-size:14px">${tr("التعديلات اللي تصير من الجوال أو الموقع تطلع هنا.", "Changes made on the phone or the web show up here.")}</span>`;
  return items.slice(0, 6).map((r) => {
    const d = describeChange(m, r);
    return `<div class="feed"><span class="avatar dark">${initial(shownName(d.me ? S.user.displayName || r.byName : r.byName) || d.who)}</span>
      <span class="stack"><span>${esc(d.who)} ${esc(d.what)}</span><small>${d.where} · ${ago(r.at)}</small></span></div>`;
  }).join("");
}

// ── تنبيه بالتعديلات اللي توصل من جهاز ثاني ──
function notifyChanges(ids) {
  if (!ids.length) return;
  const m = model();
  const lines = ids.map((id) => ({ id, ...S.recs.get(id) })).filter((r) => r.t).map((r) => describeChange(m, r));
  if (!lines.length) return;
  const first = lines[0];
  const text = `${first.where}: ${first.who} ${first.what}`;
  const more = lines.length > 1 ? tr(` · و${c(lines.length - 1, "change")} غيره`, ` · and ${lines.length - 1} more`) : "";
  toast(text + more, 5000);
  try {
    if (document.hidden && "Notification" in window && Notification.permission === "granted") {
      const n = new Notification(tr("مُلّاك", "Mullak"), {
        body: lines.slice(0, 3).map((d) => `${d.where}: ${d.who} ${d.what}`).join("\n") + more,
        tag: "mullak-change", renotify: true,
      });
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch {}
}

// ── الدفعات ──
function paymentsView(m) {
  const f = S.payFilter;
  const q = S.search.trim().toLowerCase();
  let base = m.insts;
  if (S.payProp) base = base.filter((i) => i.property?.id === S.payProp);
  if (q) base = base.filter((i) => `${i.tenant?.fullName || ""} ${unitName(i.unit)} ${i.tenant?.phone || ""}`.toLowerCase().includes(q));
  const live = base.filter((i) => !i.isCancelled);
  const sets = {
    overdue: live.filter((i) => i.status === "overdue"),
    soon: live.filter((i) => i.remaining > 0 && i.status !== "overdue" && i.days <= 30),
    open: live.filter((i) => i.remaining > 0),
    paid: live.filter((i) => i.status === "paid"),
    all: base,
  };
  const tabs = [["overdue", "متأخرة", "Overdue", (i) => i.remaining], ["soon", "خلال 30 يوم", "Next 30 days", (i) => i.remaining],
    ["open", "كل اللي ما انسدّ", "All unpaid", (i) => i.remaining], ["paid", "مدفوعة", "Paid", (i) => i.paid], ["all", "الكل", "All", (i) => i.total]];
  const list = [...(sets[f] || sets.open)].sort((a, b) => (f === "paid" ? b.dueDate - a.dueDate : a.dueDate - b.dueDate));
  const groups = [];
  for (const i of list.slice(0, 600)) {
    const k = i.dueDate ? `${i.dueDate.getFullYear()}-${i.dueDate.getMonth()}` : "-";
    if (!groups.length || groups[groups.length - 1].k !== k) groups.push({ k, d: i.dueDate, rows: [] });
    groups[groups.length - 1].rows.push(i);
  }
  const menu = `<details class="menu"><summary class="btn">${tr("تصدير", "Export")} ▾</summary><div class="menu-list">
    <button data-act="csv-payments">${tr("صدّر Excel", "Export to Excel")}</button><button data-act="print">${tr("اطبع", "Print")}</button></div></details>`;
  return `
  ${header(tr("الدفعات", "Payments"), menu + payBtn())}
  <div class="tabs" role="tablist" aria-label="${tr("فلتر الدفعات", "Payment filter")}">
    ${tabs.map(([id, ar, en, fn]) => `<button role="tab" data-filter="${id}" aria-selected="${f === id}"><span><b>${tr(ar, en)}</b> · ${sets[id].length}</span><small>${money(sum(sets[id], fn))} ${tr("ر.س", "SAR")}</small></button>`).join("")}
  </div>
  <section class="box">
    <div class="toolbar">
      <label class="field-search">${icon("search", 15)}<input type="search" id="search" aria-label="${tr("بحث", "Search")}" placeholder="${tr("ابحث باسم المستأجر أو الوحدة", "Search tenant or unit")}" value="${esc(S.search)}"></label>
      ${m.props.length > 1 ? `<label class="inline-label">${tr("العقار", "Property")}<select id="payprop"><option value="">${tr("الكل", "All")}</option>${m.props.map((p) => `<option value="${p.id}" ${S.payProp === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>` : ""}
    </div>
    ${list.length ? `<div class="tbl">
      <div class="grid-row prow th"><span>${tr("المستأجر", "Tenant")}</span><span>${tr("الوحدة", "Unit")}</span><span>${tr("الاستحقاق", "Due")}</span><span>${tr("المبلغ", "Amount")}</span><span>${tr("الباقي", "Left")}</span><span>${tr("الحالة", "Status")}</span><span></span></div>
      ${groups.map((g) => `
        <div class="grp"><b>${g.d ? monthName(g.d) : "—"}</b><span class="muted num">${tr("باقي", "Left")} ${money(sum(g.rows, (i) => i.remaining))} ${tr("من", "of")} ${money(sum(g.rows, (i) => i.total))}</span></div>
        ${g.rows.map((i) => `<div class="grid-row prow ${i.status === "paid" || i.isCancelled ? "done" : ""}" data-inst="${i.id}" tabindex="0">
          <b>${esc(i.tenant?.fullName || "—")}</b>
          <span class="muted">${esc(unitName(i.unit))}</span>
          <span class="stack"><span class="num">${fmtDate(i.dueDate)}</span><small class="${tone(i)}">${i.isCancelled ? "" : whenText(i)}</small></span>
          <span class="num">${money(i.total)}</span>
          <b class="num ${tone(i)}">${money(i.remaining)}</b>
          <span>${chip(i.status)}</span>
          <span class="cell-end no-print">${canEdit() && i.remaining > 0 && !i.isCancelled
            ? `<button class="btn main small" data-pay="${i.id}">${tr("سجّل سداد", "Record payment")}</button>`
            : `<span class="link">${tr("التفاصيل", "Details")}</span>`}</span>
        </div>`).join("")}`).join("")}
    </div>` : `<div class="empty">${tr("ما فيه دفعات هنا.", "No payments here.")}</div>`}
  </section>`;
}

// ── العقارات ──
function propertiesView(m) {
  const edit = canEdit();
  const lateBy = {};
  for (const i of m.insts) if (i.status === "overdue" && i.unit) lateBy[i.unit.id] = (lateBy[i.unit.id] || 0) + i.remaining;
  const rentedAll = m.units.filter((u) => u.active).length;
  const sub = `${c(m.props.length, "property")} · ${c(m.units.length, "unit")} · ${tr(`${rentedAll} مؤجرة`, `${rentedAll} rented`)}`;
  return `
  ${header(tr("العقارات", "Properties"), edit ? `<button class="btn main" data-act="new-property">+ ${tr("أضف عقار", "Add property")}</button>` : "", sub)}
  <div class="key"><span><i style="background:color-mix(in srgb,var(--green) 12%,var(--card));border:1.5px solid var(--green)"></i>${tr("مؤجرة", "Rented")}</span>
    <span><i style="border:1.5px dashed var(--amber)"></i>${tr("فاضية", "Vacant")}</span>
    <span><i style="background:color-mix(in srgb,var(--red) 12%,var(--card));border:1.5px solid var(--red)"></i>${tr("عليها متأخر", "Has overdue")}</span></div>
  ${m.props.length ? m.props.map((p) => {
    const rented = p.units.filter((u) => u.active).length;
    const rent = p.units.reduce((s, u) => s + (u.active?.annualRentHalalas || 0), 0);
    const pc = p.units.length ? Math.round((rented * 100) / p.units.length) : 0;
    const place = [p.city, p.district].filter(Boolean).map(esc).join("، ");
    return `<section class="box pcard">
      <div class="phead">
        <span class="picon">${icon("properties", 22)}</span>
        <div class="stack"><h2>${esc(p.name)}</h2><span class="muted">${esc(label(PROPERTY_KINDS, p.kindRaw))}${place ? " · " + place : ""}</span></div>
        <div class="pnums"><span>${tr("الإشغال", "Occupancy")}<b>${tr(`${rented} من ${p.units.length}`, `${rented} of ${p.units.length}`)}</b></span>
          <span>${tr("الإيجار السنوي", "Annual rent")}<b>${money(rent)} ${tr("ر.س", "SAR")}</b></span></div>
        ${edit ? `<button class="btn small" data-edit-property="${p.id}">${tr("عدّل", "Edit")}</button>` : ""}
      </div>
      <div class="bar"><i style="width:${pc}%"></i></div>
      <div class="tiles">
        ${p.units.map((u) => {
          const name = esc(u.name || label(UNIT_KINDS, u.kindRaw));
          if (!u.active) return `<button class="tile vacant" data-unit="${u.id}" ${edit ? "" : "disabled"}><b>${name}</b><span>${tr("فاضية", "Vacant")}</span><small>${tr("أضف عقد من التطبيق", "Add a lease in the app")}</small></button>`;
          const late = lateBy[u.id];
          return `<button class="tile ${late ? "late" : "rented"}" data-unit="${u.id}"><b>${name}</b><span>${esc(u.active.tenant?.fullName || "—")}</span>
            <small>${late ? tr(`متأخر ${money(late)}`, `${money(late)} overdue`) : tr(`ينتهي ${monthShort(u.active.endDate)}`, `Ends ${monthShort(u.active.endDate)}`)}</small></button>`;
        }).join("")}
        ${edit ? `<button class="tile add" data-new-unit="${p.id}">+ ${tr("أضف وحدة", "Add unit")}</button>` : ""}
      </div>
    </section>`;
  }).join("") : `<section class="box"><div class="empty">${tr("ما فيه عقارات للحين.", "No properties yet.")}</div></section>`}
  <p class="muted" style="margin:0;font-size:13px">${tr("العقود الجديدة وجدول دفعاتها تنضاف من التطبيق، وتطلع هنا على طول.", "New leases and their payment schedules are added in the app and show up here right away.")}</p>`;
}

// ── المستأجرين ──
function tenantRows(m) {
  const now = new Date();
  return m.tenants.map((t) => {
    const leases = m.leases.filter((l) => l.tenantRef === t.id);
    const active = leases.filter((l) => (l.statusRaw || "active") === "active").sort((a, b) => b.startDate - a.startDate);
    const owed = sum(m.insts.filter((i) => i.lease?.tenantRef === t.id && i.status === "overdue"), (i) => i.remaining);
    const end = active[0]?.endDate;
    const left = end ? daysBetween(now, end) : null;
    return { t, active, owed, end, ending: left !== null && left >= 0 && left <= 60 };
  });
}
function tenantsView(m) {
  const q = S.search.trim().toLowerCase();
  const all = tenantRows(m);
  const sets = { all, late: all.filter((r) => r.owed > 0), ending: all.filter((r) => r.ending) };
  const rows = (sets[S.tenFilter] || all).filter(({ t }) => !q || `${t.fullName} ${t.phone}`.toLowerCase().includes(q))
    .sort((a, b) => b.owed - a.owed || (b.active.length ? 1 : 0) - (a.active.length ? 1 : 0) || (a.t.fullName || "").localeCompare(b.t.fullName || "", "ar"));
  const withLease = all.filter((r) => r.active.length).length;
  const segs = [["all", "الكل", "All"], ["late", "عليه متأخر", "Overdue"], ["ending", "ينتهي قريب", "Ending soon"]];
  return `
  ${header(tr("المستأجرين", "Tenants"), `<button class="btn" data-act="csv-tenants">${tr("صدّر Excel", "Export to Excel")}</button>`,
    `${c(all.length, "tenant")} · ${tr(`${withLease} بعقد ساري`, `${withLease} with an active lease`)}`)}
  <section class="box">
    <div class="toolbar">
      <label class="field-search">${icon("search", 15)}<input type="search" id="search" aria-label="${tr("بحث", "Search")}" placeholder="${tr("ابحث بالاسم أو الجوال", "Search name or phone")}" value="${esc(S.search)}"></label>
      <div class="seg">${segs.map(([id, ar, en]) => `<button data-tfilter="${id}" aria-pressed="${(S.tenFilter || "all") === id}">${tr(ar, en)}${id !== "all" ? ` · ${sets[id].length}` : ""}</button>`).join("")}</div>
    </div>
    ${rows.length ? `<div class="tbl">
      <div class="grid-row trow th"><span>${tr("المستأجر", "Tenant")}</span><span>${tr("الجوال", "Phone")}</span><span>${tr("الوحدة", "Unit")}</span><span>${tr("العقد", "Lease")}</span><span>${tr("متأخر عليه", "Overdue")}</span><span></span></div>
      ${rows.map(({ t, active, owed, end, ending }) => `<div class="grid-row trow" data-tenant="${t.id}" tabindex="0">
        <span class="who-cell"><span class="avatar">${initial(t.fullName)}</span><b>${esc(t.fullName)}</b></span>
        <span class="ltr num muted">${esc(t.phone || "")}</span>
        <span class="muted">${active.map((l) => esc(unitName(l.unit))).join("، ") || "—"}</span>
        <span class="stack">${end ? `<span>${tr("ينتهي", "Ends")} ${monthShort(end)}</span>${ending ? `<span><span class="chip ending">${tr("ينتهي قريب", "Ending soon")}</span></span>` : ""}` : `<span class="muted">${tr("بدون عقد ساري", "No active lease")}</span>`}</span>
        <b class="num ${owed ? "red" : "muted"}">${owed ? money(owed) : "—"}</b>
        ${icon("chevron", 16, "flip muted")}
      </div>`).join("")}
    </div>` : `<div class="empty">${tr("ما فيه مستأجرين.", "No tenants.")}</div>`}
  </section>`;
}

// ── المصاريف ──
function expensesView(m) {
  const now = new Date();
  const ref = new Date(now.getFullYear(), now.getMonth() + (S.expOffset || 0), 1);
  const prev = new Date(ref.getFullYear(), ref.getMonth() - 1, 1);
  const list = m.exps.filter((e) => sameMonth(e.date, ref)).sort((a, b) => b.date - a.date);
  const total = sum(list, (e) => e.amountHalalas);
  const prevTotal = sum(m.exps.filter((e) => sameMonth(e.date, prev)), (e) => e.amountHalalas);
  const collected = sum(m.pays.filter((p) => sameMonth(p.date, ref)), (p) => p.amountHalalas);
  const diff = total - prevTotal;
  const prevName = (lang === "en" ? MONTHS_EN : MONTHS_AR)[prev.getMonth()];
  const byCat = {};
  for (const e of list) byCat[e.categoryRaw || "other"] = (byCat[e.categoryRaw || "other"] || 0) + (e.amountHalalas || 0);
  let cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  if (cats.length > 4) cats = [...cats.slice(0, 3), ["__rest", sum(cats.slice(3), (x) => x[1])]];
  const colors = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)"];
  const pctOf = (v) => (total ? Math.round((v * 100) / total) : 0);
  const catName = (k) => (k === "__rest" ? tr("غيرها", "Other") : label(CATEGORIES, k));
  const edit = canEdit();
  const sar0 = `<em>${tr("ر.س", "SAR")}</em>`;
  const defDate = sameMonth(now, ref) ? now : ref;
  return `
  ${header(tr("المصاريف", "Expenses"), `<button class="btn" data-act="csv-expenses">${tr("صدّر Excel", "Export to Excel")}</button>`)}
  <div class="stepper" style="align-self:flex-start">
    <button data-month="-1" aria-label="${tr("الشهر اللي قبل", "Previous month")}"><span class="flip" style="display:inline-block">›</span></button>
    <b>${monthName(ref)}</b>
    <button data-month="1" aria-label="${tr("الشهر اللي بعد", "Next month")}" ${S.expOffset >= 0 ? "disabled" : ""}><span class="flip" style="display:inline-block">‹</span></button>
  </div>
  <section class="stats">
    <div class="stat"><small>${tr("مصاريف الشهر", "Expenses this month")}</small><b>${money(total)} ${sar0}</b>
      <span class="sub">${c(list.length, "expense")}${prevTotal && diff ? ` · ${diff < 0 ? tr(`أقل من ${prevName} بـ ${money(-diff)}`, `${money(-diff)} less than ${prevName}`) : tr(`أكثر من ${prevName} بـ ${money(diff)}`, `${money(diff)} more than ${prevName}`)}` : ""}</span></div>
    <div class="stat"><small>${tr("المحصّل", "Collected")}</small><b>${money(collected)} ${sar0}</b></div>
    <div class="stat navy"><small>${tr("الصافي", "Net")}</small><b>${money(collected - total)} ${sar0}</b></div>
    <div class="stat"><small>${tr("وين راحت", "Where it went")}</small>
      ${cats.length ? `<div class="split">${cats.map(([k, v], n) => `<i style="width:${pctOf(v)}%;background:${colors[n]}" title="${esc(catName(k))}"></i>`).join("")}</div>
      <div class="legend">${cats.map(([k, v], n) => `<span><i class="dot" style="background:${colors[n]}"></i>${esc(catName(k))} ${pctOf(v)}${tr("٪", "%")}</span>`).join("")}</div>`
        : `<span class="sub">${tr("ما فيه مصاريف هالشهر", "No expenses this month")}</span>`}
    </div>
  </section>
  <section class="box">
    <h2>${tr(`مصاريف ${(lang === "en" ? MONTHS_EN : MONTHS_AR)[ref.getMonth()]}`, `${MONTHS_EN[ref.getMonth()]} expenses`)}</h2>
    <div class="tbl">
      <div class="grid-row erow th"><span>${tr("التاريخ", "Date")}</span><span>${tr("النوع", "Category")}</span><span>${tr("العقار", "Property")}</span><span>${tr("ملاحظة", "Note")}</span><span>${tr("المبلغ", "Amount")}</span><span></span></div>
      ${edit && m.props.length ? `<form class="grid-row erow qadd no-print" id="quickexp" aria-label="${tr("مصروف جديد", "New expense")}" novalidate>
        <input type="date" id="qdate" aria-label="${tr("التاريخ", "Date")}" value="${isoDay(defDate)}">
        <select id="qcat" aria-label="${tr("النوع", "Category")}">${options(CATEGORIES, "maintenance")}</select>
        <select id="qprop" aria-label="${tr("العقار", "Property")}">${m.props.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select>
        <input class="input" id="qnote" aria-label="${tr("ملاحظة", "Note")}" placeholder="${tr("ملاحظة (اختياري)", "Note (optional)")}">
        <input class="input num" id="qamount" inputmode="decimal" aria-label="${tr("المبلغ", "Amount")}" placeholder="0 ${tr("ر.س", "SAR")}">
        <button type="submit" class="plus" aria-label="${tr("أضف المصروف", "Add expense")}">+</button>
      </form>` : ""}
      ${list.slice(0, 500).map((e) => `<div class="grid-row erow">
        <span class="num muted">${fmtDate(e.date)}</span>
        <span style="display:inline-flex;align-items:center;gap:8px"><i class="dot" style="background:${colors[Math.max(0, cats.findIndex(([k]) => k === (e.categoryRaw || "other")))] || colors[3]}"></i>${esc(label(CATEGORIES, e.categoryRaw))}</span>
        <span>${esc(e.unit ? unitName(e.unit) : e.property?.name || "—")}</span>
        <span class="muted">${esc(e.note || "")}</span>
        <b class="num">${money(e.amountHalalas || 0)}</b>
        <span class="no-print row-acts">${e.receipt ? `<button class="ghost" data-receipt="${e.id}" aria-label="${tr("الإيصال", "Receipt")}" title="${tr("الإيصال", "Receipt")}">${icon("clip", 16)}</button>` : ""}${edit ? `<button class="ghost" data-del-expense="${e.id}" aria-label="${tr("احذف", "Delete")}" title="${tr("احذف", "Delete")}">${icon("trash", 16)}</button>` : ""}</span>
      </div>`).join("")}
    </div>
    ${list.length ? "" : `<div class="empty">${tr("ما فيه مصاريف في هالشهر.", "No expenses this month.")}</div>`}
  </section>`;
}

// ── الصيانة ──
const phoneLink = (name, phone) => {
  const digits = String(phone || "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/\D/g, "");
  if (!name && !digits) return `<span class="muted">—</span>`;
  return `<span class="stack"><span>${esc(name || "")}</span>${digits ? `<a class="ltr num" href="tel:${esc(digits)}">${esc(phone)}</a>` : ""}</span>`;
};
const placeName = (unit, prop) => esc(unit ? unitName(unit) : prop?.name || "—");
const everyText = (n) => {
  n = n || 6;
  if (lang === "en") return n === 1 ? "Every month" : n === 12 ? "Every year" : n === 24 ? "Every 2 years" : `Every ${n} months`;
  return { 1: "كل شهر", 2: "كل شهرين", 12: "كل سنة", 24: "كل سنتين" }[n] || `كل ${n} ${n <= 10 ? "أشهر" : "شهر"}`;
};
const photoBtn = (x, title) => (x.photo ? `<button class="ghost" data-photo="${x.id}" data-title="${esc(title)}" aria-label="${tr("الصورة", "Photo")}" title="${tr("الصورة", "Photo")}">${icon("photo", 16)}</button>` : "");

function maintenanceView(m) {
  const edit = canEdit();
  const active = m.reqs.filter((r) => r.status !== "done");
  const sets = {
    open: active.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || (a.reportedAt || 0) - (b.reportedAt || 0)),
    done: m.reqs.filter((r) => r.status === "done").sort((a, b) => (b.doneAt || b.reportedAt || 0) - (a.doneAt || a.reportedAt || 0)),
    all: [...m.reqs].sort((a, b) => (b.reportedAt || 0) - (a.reportedAt || 0)),
  };
  const rows = sets[S.mtFilter] || sets.open;
  const segs = [["open", "المفتوحة", "Open"], ["done", "المنتهية", "Done"], ["all", "الكل", "All"]];
  const urgent = active.filter((r) => r.urgent).length;
  const scheds = m.scheds.filter((x) => !x.isPaused).sort((a, b) => a.days - b.days).concat(m.scheds.filter((x) => x.isPaused));
  const late = scheds.filter((x) => !x.isPaused && x.days < 0).length;
  const reqTitle = (r) => r.title || label(MAINT_KINDS, r.kindRaw);
  return `
  ${header(tr("الصيانة", "Maintenance"), "",
    `${active.length ? tr(`${c(active.length, "request")} ${active.length === 1 ? "مفتوح" : "مفتوحة"}`, `${c(active.length, "request")} open`) : tr("ما فيه طلبات مفتوحة", "No open requests")}${urgent ? ` · <span class="red">${tr(`${urgent} عاجل`, `${urgent} urgent`)}</span>` : ""}`)}
  <section class="box">
    <div class="toolbar"><h2 style="margin:0;flex:1">${tr("طلبات الصيانة", "Maintenance requests")}</h2>
      <div class="seg">${segs.map(([id, ar, en]) => `<button data-mfilter="${id}" aria-pressed="${(S.mtFilter || "open") === id}">${tr(ar, en)} · ${sets[id].length}</button>`).join("")}</div>
    </div>
    ${rows.length ? `<div class="tbl">
      <div class="grid-row mrow th"><span>${tr("الطلب", "Request")}</span><span>${tr("الوحدة", "Unit")}</span><span>${tr("التاريخ", "Date")}</span><span>${tr("الفني", "Technician")}</span><span>${tr("الحالة", "Status")}</span><span></span></div>
      ${rows.slice(0, 500).map((r) => `<div class="grid-row mrow">
        <span class="stack"><b>${esc(reqTitle(r))}${r.urgent && r.status !== "done" ? ` <span class="chip overdue">${tr("عاجل", "Urgent")}</span>` : ""}</b>
          <span class="muted clip">${esc(r.title ? label(MAINT_KINDS, r.kindRaw) + (r.details ? " · " : "") : "")}${esc(r.details || "")}</span></span>
        <span>${placeName(r.unit)}</span>
        <span class="stack"><span class="num">${fmtDate(r.reportedAt)}</span>${r.status === "done" && r.doneAt ? `<span class="muted">${tr("انتهى", "Done")} ${fmtDate(r.doneAt)}</span>` : ""}</span>
        ${phoneLink(r.technicianName, r.technicianPhone)}
        <span><span class="chip ${MAINT_STATUS[r.status]?.[2] || "upcoming"}">${tr(...(MAINT_STATUS[r.status] || MAINT_STATUS.open).slice(0, 2))}</span></span>
        <span class="no-print row-acts">${photoBtn(r, reqTitle(r))}${edit && r.status === "open" ? `<button class="btn small" data-mstart="${r.id}">${tr("بدأ", "Start")}</button>` : ""}${edit && r.status === "inProgress" ? `<button class="btn small" data-mdone="${r.id}">${tr("انتهى", "Done")}</button>` : ""}</span>
      </div>`).join("")}
    </div>` : `<div class="empty">${S.mtFilter === "done" ? tr("ما فيه طلبات منتهية.", "No finished requests.") : tr("ما فيه طلبات صيانة مفتوحة.", "No open maintenance requests.")}</div>`}
  </section>
  <section class="box">
    <div class="toolbar"><h2 style="margin:0;flex:1">${tr("الصيانة الدورية", "Routine maintenance")}</h2>${late ? `<span class="chip overdue">${tr(`${late} متأخرة`, `${late} overdue`)}</span>` : ""}</div>
    ${scheds.length ? `<div class="tbl">
      <div class="grid-row srow th"><span>${tr("العمل", "Task")}</span><span>${tr("المكان", "Place")}</span><span>${tr("كل", "Every")}</span><span>${tr("الموعد الجاي", "Next due")}</span><span>${tr("آخر مرة", "Last done")}</span><span>${tr("الفني", "Technician")}</span></div>
      ${scheds.map((x) => `<div class="grid-row srow">
        <b>${esc(x.title || label(MAINT_KINDS, x.kindRaw))}</b>
        <span>${placeName(x.unit, x.property)}</span>
        <span class="muted">${everyText(x.intervalMonths)}</span>
        <span class="stack"><span class="num">${fmtDate(x.nextDue)}</span>${x.isPaused ? `<span><span class="chip cancelled">${tr("موقوفة", "Paused")}</span></span>`
          : x.days < 0 ? `<span><span class="chip overdue">${tr(`متأخرة ${c(-x.days, "day")}`, `${c(-x.days, "day")} overdue`)}</span></span>`
          : x.days <= (x.remindDays ?? 7) ? `<span><span class="chip dueSoon">${x.days === 0 ? tr("اليوم", "Today") : tr(`بعد ${c(x.days, "day")}`, `in ${c(x.days, "day")}`)}</span></span>` : ""}</span>
        <span class="stack"><span class="num muted">${x.lastDoneAt ? fmtDate(x.lastDoneAt) : "—"}</span>${x.lastCostHalalas ? `<span class="muted num">${sar(x.lastCostHalalas)}</span>` : ""}</span>
        ${phoneLink(x.technicianName, x.technicianPhone)}
      </div>`).join("")}
    </div>` : `<div class="empty">${tr("ما فيه صيانة دورية. تضيفها من التطبيق (الصيانة ▸ الدورية).", "No routine maintenance yet. Add it in the app.")}</div>`}
  </section>`;
}

// ── العدادات ──
function metersView(m) {
  const kind = S.meterKind || "all";
  const all = [...m.readings].sort((a, b) => (b.date || 0) - (a.date || 0));
  // الاستهلاك: الفرق عن القراءة اللي قبلها لنفس الوحدة ونفس العداد
  const prev = new Map();
  for (const r of [...all].reverse()) {
    const k = `${r.unitRef}|${r.kindRaw}`;
    const before = prev.get(k);
    r.used = before && r.value >= before.value ? r.value - before.value : null;
    prev.set(k, r);
  }
  const rows = all.filter((r) => kind === "all" || (r.kindRaw || "electricity") === kind);
  const unitsWith = new Set(all.map((r) => r.unitRef)).size;
  const mk = (r) => METER_KINDS[r.kindRaw] || METER_KINDS.electricity;
  const num = (v) => Number(v || 0).toLocaleString(lang === "en" ? "en-US" : "ar-SA-u-nu-latn", { maximumFractionDigits: 2 });
  const segs = [["all", "الكل", "All"], ["electricity", "الكهرباء", "Electricity"], ["water", "المياه", "Water"]];
  return `
  ${header(tr("العدادات", "Meters"), "", all.length ? `${c(all.length, "reading")} · ${c(unitsWith, "unit")}` : "")}
  <section class="box">
    <div class="toolbar"><h2 style="margin:0;flex:1">${tr("قراءات العدادات", "Meter readings")}</h2>
      <div class="seg">${segs.map(([id, ar, en]) => `<button data-mkind="${id}" aria-pressed="${kind === id}">${tr(ar, en)}</button>`).join("")}</div>
    </div>
    ${rows.length ? `<div class="tbl">
      <div class="grid-row rrow th"><span>${tr("التاريخ", "Date")}</span><span>${tr("الوحدة", "Unit")}</span><span>${tr("العداد", "Meter")}</span><span>${tr("القراءة", "Reading")}</span><span>${tr("المناسبة", "Occasion")}</span><span>${tr("ملاحظة", "Note")}</span><span></span></div>
      ${rows.slice(0, 500).map((r) => `<div class="grid-row rrow">
        <span class="num muted">${fmtDate(r.date)}</span>
        <span>${placeName(r.unit)}</span>
        <span>${tr(mk(r)[0], mk(r)[1])}</span>
        <span class="stack"><b class="num">${num(r.value)} <em class="muted" style="font-style:normal;font-weight:400">${tr(mk(r)[2], mk(r)[3])}</em></b>${r.used !== null ? `<span class="muted num">+${num(r.used)} ${tr("عن اللي قبلها", "since last")}</span>` : ""}</span>
        <span class="muted">${esc(label(OCCASIONS, r.occasionRaw || "regular"))}</span>
        <span class="muted clip">${esc(r.note || "")}</span>
        <span class="no-print row-acts">${photoBtn(r, `${tr(mk(r)[0], mk(r)[1])} · ${r.unit ? unitName(r.unit) : ""} ${fmtDate(r.date)}`)}</span>
      </div>`).join("")}
    </div>` : `<div class="empty">${tr("ما فيه قراءات. تسجّلها من التطبيق في صفحة الوحدة (العدادات).", "No readings yet. Record them in the app from the unit page.")}</div>`}
  </section>`;
}

// ── الدخول والترقية والرسائل ──
const APPLE_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.4 12.6c0-2.4 2-3.6 2.1-3.7-1.2-1.7-3-1.9-3.6-2-1.5-.2-3 .9-3.8.9-.8 0-2-.9-3.3-.9-1.7 0-3.3 1-4.2 2.5-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8s2 .8 3.3.8c1.4 0 2.3-1.3 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9 0 0-2.8-1-2.8-4.2zM14 5.3c.7-.8 1.2-2 1-3.1-1 0-2.2.7-2.9 1.5-.6.7-1.2 1.9-1 3 1.1.1 2.2-.6 2.9-1.4z"/></svg>';
const GOOGLE_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.6a4.8 4.8 0 0 1-2.1 3.1v2.6h3.4c2-1.8 3.1-4.5 3.1-7.5z"/><path fill="#34A853" d="M12 22c2.8 0 5.2-.9 6.9-2.5l-3.4-2.6c-.9.6-2.1 1-3.5 1-2.7 0-5-1.8-5.8-4.3H2.7v2.7A10 10 0 0 0 12 22z"/><path fill="#FBBC05" d="M6.2 13.6a6 6 0 0 1 0-3.8V7.1H2.7a10 10 0 0 0 0 9z"/><path fill="#EA4335" d="M12 6c1.5 0 2.9.5 4 1.5l3-3A10 10 0 0 0 2.7 7.1l3.5 2.7C7 7.8 9.3 6 12 6z"/></svg>';

function renderSignIn(errorText = "", infoText = "") {
  const email = document.getElementById("email")?.value || "";
  const feat = (ic, title, text) => `<li><span class="feat-icon">${icon(ic, 20)}</span><span class="stack"><b>${title}</b><small>${text}</small></span></li>`;
  $app.innerHTML = `<div class="signin">
    <section class="brand-side">
      <div class="logo-lg">${tr("مُلّاك", "Mullak")}</div>
      <div class="brand-body">
        <h1>${tr("دفترك نفسه، على شاشة أكبر", "Your same ledger, on a bigger screen")}</h1>
        <ul class="feats">
          ${feat("home", tr("نفس بيانات جوالك", "Same data as your phone"), tr("أي تعديل يوصل للثاني خلال ثواني", "Changes reach the other in seconds"))}
          ${feat("payments", tr("جداول أوسع", "Wider tables"), tr("تصدير Excel وطباعة كشوفات", "Excel export and printable statements"))}
          ${feat("tenants", tr("فريقك معك", "Your team with you"), tr("كل واحد بصلاحياته", "Each with their own permissions"))}
        </ul>
        <div class="peek" aria-hidden="true">
          <div class="peek-top"><span>${tr("المحصّل هالشهر", "Collected this month")}</span><b>${tr("٤٨٬٥٠٠ ر.س", "SAR 48,500")}</b></div>
          <div class="peek-bar"><i style="width:82%"></i></div>
          <div class="peek-row"><span class="peek-av">ف</span><span class="peek-name">${tr("شقة ٤ · فيصل", "Unit 4 · Faisal")}</span><span class="chip-ok">${tr("مدفوع", "Paid")}</span></div>
          <div class="peek-row"><span class="peek-av">س</span><span class="peek-name">${tr("محل ٢ · سارة", "Shop 2 · Sara")}</span><span class="chip-late">${tr("متأخر ٥ أيام", "5 days late")}</span></div>
          <div class="peek-row"><span class="peek-av">خ</span><span class="peek-name">${tr("شقة ٧ · خالد", "Unit 7 · Khalid")}</span><span class="chip-ok">${tr("مدفوع", "Paid")}</span></div>
        </div>
      </div>
      <p class="brand-foot">${tr("الباقة الاحترافية وباقة المكاتب", "Pro and Offices plans")}</p>
    </section>
    <section class="form-side">
      <button type="button" class="lang-switch" data-act="lang">${lang === "en" ? "العربية" : "English"}</button>
      <form class="auth-form" id="signin" novalidate>
        <div class="auth-title">
          <h2>${tr("سجّل دخول", "Sign in")}</h2>
          <p class="muted">${tr("ادخل بنفس حسابك اللي في تطبيق مُلّاك.", "Use the same account as in the Mullak app.")}</p>
        </div>
        <button type="button" class="sso apple" data-act="apple">${APPLE_SVG}${tr("المتابعة بحساب Apple", "Continue with Apple")}</button>
        <button type="button" class="sso google" data-act="google">${GOOGLE_SVG}${tr("المتابعة بحساب Google", "Continue with Google")}</button>
        <div class="or">${tr("أو بالإيميل", "or with email")}</div>
        <label class="fld">${tr("الإيميل", "Email")}<input class="input" id="email" type="email" dir="ltr" autocomplete="username" placeholder="name@example.com" value="${esc(email)}" required></label>
        <div class="fld">
          <div class="fld-top"><label for="password">${tr("كلمة المرور", "Password")}</label><button type="button" class="link" data-act="reset">${tr("نسيت كلمة المرور؟", "Forgot password?")}</button></div>
          <input class="input" id="password" type="password" dir="ltr" autocomplete="current-password" required>
        </div>
        ${errorText ? `<p class="note-bad" role="alert">${esc(errorText)}</p>` : ""}
        ${infoText ? `<p class="note-ok" role="status">${esc(infoText)}</p>` : ""}
        <button class="btn main wide" type="submit">${tr("دخول", "Sign in")}</button>
        <p class="auth-note">${tr("ما عندك حساب؟ سوّه من تطبيق مُلّاك على جوالك.", "No account yet? Create one in the Mullak app.")}</p>
      </form>
    </section>
  </div>`;
}

function gateTop() {
  return `<div class="gate-top"><span class="logo">${tr("مُلّاك", "Mullak")}</span>
    <span class="muted" style="font-size:14px">${tr("داخل باسم", "Signed in as")} <b style="color:var(--ink)">${esc(accountLabel())}</b> · <button class="link" data-act="signout">${tr("سجّل خروج", "Sign out")}</button></span></div>`;
}

function renderUpgrade() {
  const owner = S.role === "owner";
  $app.innerHTML = `<div class="gate"><div class="gate-in">${gateTop()}
    <div class="gate-card">
      <div>
        <span class="pill-tag">${tr("الاحترافية والمكاتب", "Pro and Offices")}</span>
        <h1>${tr("مُلّاك على الكمبيوتر يحتاج الباقة الاحترافية", "Mullak on your computer needs the Pro plan")}</h1>
        <p>${tr("لما ترقّي، يفتح لك هنا نفس دفترك ويتحدث مع جوالك على طول.", "Once you upgrade, your same ledger opens here and stays in sync with your phone.")}</p>
        <ul class="checks">
          <li>${tr("كل الدفعات والعقارات في جداول واسعة", "All payments and properties in wide tables")}</li>
          <li>${tr("تصدير Excel وطباعة كشوفات", "Excel export and printable statements")}</li>
          <li>${tr("تسجيل سداد ومصاريف من المكتب", "Record payments and expenses from the office")}</li>
          <li>${tr("فريق: شخصين في الاحترافية، وحتى 10 في المكاتب", "Team: 2 people on Pro, up to 10 on Offices")}</li>
        </ul>
      </div>
      <div>
        ${owner ? `<h2>${tr("كيف ترقّي", "How to upgrade")}</h2>
        <ol class="steps">
          <li>${tr("افتح مُلّاك على جوالك", "Open Mullak on your phone")}</li>
          <li>${tr("الإعدادات ← باقتك، واختر الاحترافية أو المكاتب", "Settings → Your plan, then pick Pro or Offices")}</li>
          <li>${tr("ارجع هنا واضغط «حدّث»", "Come back here and press Refresh")}</li>
        </ol>` : `<h2>${tr("الباقة من صاحب الدفتر", "The plan comes from the ledger owner")}</h2>
        <p>${tr(`أنت عضو في دفتر ${shownName(S.ownerName) || "صاحب الفريق"}. لما يرقّي صاحب الدفتر للاحترافية أو المكاتب، يفتح لك هنا على طول.`, `You're a member of ${shownName(S.ownerName) || "this"} ledger. When the owner upgrades to Pro or Offices, it opens here for you too.`)}</p>`}
        <button class="btn main wide" data-act="reload" style="margin-top:auto">${owner ? tr("رقّيت؟ حدّث الصفحة", "Upgraded? Refresh") : tr("حدّث الصفحة", "Refresh")}</button>
        ${owner ? `<a class="btn wide" href="${APP_STORE}" target="_blank" rel="noopener">${tr("افتح مُلّاك في App Store", "Open Mullak in the App Store")}</a>` : ""}
      </div>
    </div>
  </div></div>`;
}

function renderMessage(text) {
  $app.innerHTML = `<div class="gate"><div class="gate-in" style="max-width:520px">${gateTop()}
    <div class="gate-card"><div><h1 style="font-size:22px">${tr("ما قدرنا نفتح دفترك", "We couldn't open your ledger")}</h1><p>${esc(text)}</p>
    <button class="btn main wide" data-act="reload">${tr("حدّث", "Refresh")}</button></div></div>
  </div></div>`;
}

const authError = (e) => {
  const c = e?.code || ""; if (c) console.warn("auth:", c);
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found")) return tr("الإيميل أو كلمة المرور غلط.", "Wrong email or password.");
  if (c.includes("too-many-requests")) return tr("محاولات كثيرة. انتظر شوي وجرّب.", "Too many attempts. Wait a bit and try again.");
  if (c.includes("popup-closed") || c.includes("cancelled-popup")) return "";
  if (c.includes("popup-blocked")) return tr("المتصفح منع النافذة. اسمح بالنوافذ المنبثقة لهالموقع وجرّب.", "Your browser blocked the popup. Allow popups for this site and try again.");
  if (c.includes("unauthorized-domain") || c.includes("operation-not-allowed")) return tr("طريقة الدخول هذي للحين ما تشتغل على الموقع. ادخل بالإيميل.", "This sign-in method isn't available on the website yet. Use email.");
  if (c.includes("network")) return tr("ما فيه اتصال بالإنترنت.", "You're offline.");
  return tr("ما قدرنا ندخّلك. جرّب مرة ثانية.", "Couldn't sign you in. Try again.");
};

// ───────────── النوافذ ─────────────
function openDialog(html, onSubmit, cls = "") {
  $dlg.className = cls;
  $dlg.innerHTML = `<form class="dlg" method="dialog" novalidate>${html}<p class="error" id="dlg-error" hidden></p></form>`;
  const form = $dlg.querySelector("form");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const err = form.querySelector("#dlg-error");
    const btn = form.querySelector("button[type=submit]");
    err.hidden = true;
    try {
      if (btn) btn.disabled = true;
      const done = await onSubmit(form, ev.submitter);
      if (done !== false) $dlg.close();
    } catch (e) {
      err.textContent = e.message; err.hidden = false;
    } finally { if (btn) btn.disabled = false; }
  });
  form.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => $dlg.close()));
  $dlg.showModal();
  form.querySelector("input,select,textarea")?.focus();
}
const val = (form, id) => form.querySelector("#" + id)?.value ?? "";
const halalas = (text) => {
  const n = Number(String(text).replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[,،\s]/g, ""));
  if (!isFinite(n) || n <= 0) throw new Error(tr("اكتب مبلغ صحيح.", "Enter a valid amount."));
  return Math.round(n * 100);
};
const options = (map, sel) => Object.entries(map).map(([k, v]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${lang === "en" ? v[1] : v[0]}</option>`).join("");
const cancelBtn = () => `<button type="button" class="btn" data-close>${tr("إلغاء", "Cancel")}</button>`;

// ───────────── الكتابة ─────────────
function recWrite(name, fields) {
  return {
    update: {
      name: `${ROOT}/ledgers/${S.ledger}/records/${name}`,
      fields: { ...fields, by: V.s(S.user.uid), byName: V.s(S.user.displayName || S.user.email || ""), dev: V.s(DEV) },
    },
    updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
  };
}
async function commit(writes) {
  await rest("POST", `${DOCS}:commit`, { writes });
}
async function create(type, f) {
  await commit([recWrite(uuid(), { t: V.s(type), d: V.b(false), f: { mapValue: { fields: f } } })]);
}
async function update(name, changes) {
  const full = await rest("GET", `${DOCS}/ledgers/${S.ledger}/records/${name}`);
  const f = { ...(full.fields?.f?.mapValue?.fields || {}), ...changes };
  await commit([recWrite(name, { t: full.fields.t, d: V.b(false), f: { mapValue: { fields: f } } })]);
}
async function remove(name, type) {
  await commit([recWrite(name, { t: V.s(type), d: V.b(true) })]);
}
const saved = () => toast(tr("انحفظ. يوصل لجوالك خلال ثواني.", "Saved. It reaches your phone in seconds."));

function payDialog(m, id) {
  const i = m.I[id];
  if (!i) return;
  const pays = [...i.pays].sort((a, b) => b.date - a.date);
  const edit = canEdit();
  const canPay = edit && i.remaining > 0 && !i.isCancelled;
  const rem = i.remaining;
  const half = Math.round(rem / 200) * 100;
  openDialog(`
    <div class="dlg-head">
      <div><h2>${canPay ? tr("سجّل سداد", "Record payment") : esc(i.tenant?.fullName || tr("دفعة", "Payment"))}</h2>
        <p>${canPay ? esc(i.tenant?.fullName || "") + " · " : ""}${esc(unitName(i.unit))} · ${tr("الاستحقاق", "Due")} <span class="num">${fmtDate(i.dueDate)}</span> ${chip(i.status)}</p></div>
      <button type="button" class="icon-btn" data-close aria-label="${tr("سكّر", "Close")}">${icon("close", 18)}</button>
    </div>
    <div class="sumbox">
      <span>${tr("الدفعة", "Amount")}<b>${money(i.total)}</b></span>
      <span>${tr("انسدّ منها", "Paid so far")}<b class="green">${money(i.paid)}</b></span>
      <span>${tr("الباقي", "Left")}<b class="${rem ? "red" : "green"}">${money(rem)}</b></span>
    </div>
    ${pays.length ? `<div class="list">${pays.map((p) => `<div><span class="num">${fmtDate(p.date)} · ${sar(p.amountHalalas)} · ${esc(label(METHODS, p.methodRaw))}${p.note ? " · " + esc(p.note) : ""}</span>
      ${edit ? `<button type="button" class="btn danger small" data-del-pay="${p.id}">${tr("احذف", "Delete")}</button>` : ""}</div>`).join("")}</div>` : ""}
    ${canPay ? `
    <label>${tr("المبلغ (ر.س)", "Amount (SAR)")}<input class="input big" id="amount" inputmode="decimal" value="${plain(rem)}"></label>
    <div class="pills">
      <button type="button" class="pill" data-amt="${plain(rem)}" aria-pressed="true">${tr("الباقي كامل", "All that's left")} · ${money(rem)}</button>
      ${half > 0 && half < rem ? `<button type="button" class="pill" data-amt="${plain(half)}" aria-pressed="false">${tr("نصفه", "Half")} · ${money(half)}</button>` : ""}
    </div>
    <div class="row">
      <label>${tr("التاريخ", "Date")}<input class="input" id="date" type="date" value="${isoDay(new Date())}"></label>
      <label>${tr("ملاحظة", "Note")}<input class="input" id="note" placeholder="${tr("اختياري", "Optional")}"></label>
    </div>
    <fieldset><legend>${tr("طريقة الدفع", "Method")}</legend>
      <div class="mgrid">${Object.keys(METHODS).map((k) => `<label class="mopt"><input type="radio" name="method" value="${k}" ${k === "transfer" ? "checked" : ""}><span>${esc(label(METHODS, k))}</span></label>`).join("")}</div>
    </fieldset>
    <p class="preview" id="preview" aria-live="polite"></p>
    <div class="actions"><button class="btn main grow" type="submit">${tr("سجّل السداد", "Record payment")}</button>${cancelBtn()}</div>`
    : `<div class="actions">${cancelBtn()}</div>`}`,
    async (form) => {
      const amount = halalas(val(form, "amount"));
      const date = val(form, "date") ? new Date(val(form, "date") + "T12:00:00") : new Date();
      const method = form.querySelector("input[name=method]:checked")?.value || "transfer";
      await create("Payment", {
        date: V.d(date), amountHalalas: V.i(amount), methodRaw: V.s(method),
        note: V.s(val(form, "note").trim()), createdAt: V.d(new Date()), installmentRef: V.r(i.id),
      });
      saved();
    });
  $dlg.querySelectorAll("[data-del-pay]").forEach((b) => b.addEventListener("click", async () => {
    if (b.dataset.confirm !== "1") { b.dataset.confirm = "1"; b.textContent = tr("أكّد الحذف", "Confirm delete"); return; }
    try { await remove(b.dataset.delPay, "Payment"); $dlg.close(); toast(tr("انحذف السداد.", "Payment deleted.")); }
    catch (e) { const er = $dlg.querySelector("#dlg-error"); er.textContent = e.message; er.hidden = false; }
  }));
  const amountEl = $dlg.querySelector("#amount");
  if (!amountEl) return;
  const preview = $dlg.querySelector("#preview");
  const pills = [...$dlg.querySelectorAll("[data-amt]")];
  const update = () => {
    let a = null;
    try { a = halalas(amountEl.value); } catch {}
    pills.forEach((p) => p.setAttribute("aria-pressed", String(a !== null && Math.round(Number(p.dataset.amt) * 100) === a)));
    preview.className = "preview";
    if (a === null) { preview.textContent = tr("اكتب المبلغ.", "Enter the amount."); return; }
    const after = rem - a;
    if (after === 0) { preview.textContent = tr("يصير الباقي 0 وتنقفل الدفعة ✓", "Nothing left after this; the payment closes ✓"); preview.className = "preview ok"; }
    else if (after > 0) preview.textContent = tr(`يصير الباقي ${sar(after)}، وتصير الدفعة «مدفوعة جزئياً»`, `${sar(after)} will be left; the payment becomes «Partly paid»`);
    else preview.textContent = tr(`المبلغ أكثر من الباقي بـ ${sar(-after)}`, `That's ${sar(-after)} more than what's left`);
  };
  amountEl.addEventListener("input", update);
  pills.forEach((p) => p.addEventListener("click", () => { amountEl.value = p.dataset.amt; update(); }));
  update();
  amountEl.select();
}

// «+ سجّل سداد» من فوق: تختار الدفعة أول (المتأخرة والأقرب)
function quickPayDialog(m) {
  const open = m.insts.filter((i) => !i.isCancelled && i.remaining > 0).sort((a, b) => a.dueDate - b.dueDate);
  openDialog(`
    <div class="dlg-head"><div><h2>${tr("سجّل سداد", "Record payment")}</h2><p>${tr("اختر الدفعة", "Pick the payment")}</p></div>
      <button type="button" class="icon-btn" data-close aria-label="${tr("سكّر", "Close")}">${icon("close", 18)}</button></div>
    <label class="field-search" style="flex:none">${icon("search", 15)}<input id="pickq" type="search" placeholder="${tr("ابحث باسم المستأجر أو الوحدة", "Search tenant or unit")}" autocomplete="off"></label>
    <div class="list" style="max-height:52vh">${open.length ? open.slice(0, 200).map((i) => `<button type="button" data-pick="${i.id}" data-q="${esc(`${i.tenant?.fullName || ""} ${unitName(i.unit)} ${i.tenant?.phone || ""}`.toLowerCase())}">
      <span class="stack"><b>${esc(i.tenant?.fullName || "—")}</b><small>${esc(unitName(i.unit))} · ${fmtDate(i.dueDate)} · <span class="${tone(i)}">${whenText(i)}</span></small></span>
      <b class="num ${tone(i)}">${money(i.remaining)}</b></button>`).join("") : `<div class="empty">${tr("ما فيه دفعات مفتوحة.", "No open payments.")}</div>`}</div>`,
    async (form) => { form.querySelector("[data-pick]:not([hidden])")?.click(); return false; });
  const q = $dlg.querySelector("#pickq");
  q.addEventListener("input", () => {
    const t = q.value.trim().toLowerCase();
    $dlg.querySelectorAll("[data-pick]").forEach((b) => { b.hidden = !!t && !b.dataset.q.includes(t); });
  });
  $dlg.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => { $dlg.close(); payDialog(model(), b.dataset.pick); }));
  q.focus();
}

// المستأجر: لوح جانبي، والقائمة تبقى وراه
function tenantDrawer(m, id) {
  const t = m.T[id];
  if (!t) return;
  const leases = m.leases.filter((l) => l.tenantRef === t.id).sort((a, b) => b.startDate - a.startDate);
  const lease = leases.find((l) => (l.statusRaw || "active") === "active") || leases[0];
  const insts = (lease?.insts || []).filter((i) => !i.isCancelled).sort((a, b) => a.dueDate - b.dueDate);
  const owed = sum(m.insts.filter((i) => i.lease?.tenantRef === t.id && i.status === "overdue"), (i) => i.remaining);
  const next = insts.find((i) => i.remaining > 0);
  const edit = canEdit();
  const digits = String(t.phone || "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/\D/g, "");
  const intl = digits.startsWith("05") ? "966" + digits.slice(1) : digits.length === 9 && digits.startsWith("5") ? "966" + digits : digits;
  const rec = S.recs.get(t.id);
  const active = lease && (lease.statusRaw || "active") === "active";
  const docs = m.docs.filter((x) => x.tenantRef === t.id);
  const docName = (x) => x.title || label(DOC_KINDS, x.kindRaw);
  openDialog(`
    <div class="dlg-head" style="align-items:center">
      <span class="big-avatar">${initial(t.fullName)}</span>
      <div><h2 style="font-size:21px">${esc(t.fullName)}</h2><p>${lease ? esc(unitName(lease.unit)) : tr("بدون عقد ساري", "No active lease")}</p></div>
      <button type="button" class="icon-btn" data-close aria-label="${tr("سكّر", "Close")}">${icon("close", 18)}</button>
    </div>
    <div class="dlg-actions">
      ${digits ? `<a class="btn" href="tel:${esc(digits)}">${icon("phone", 16)}${tr("اتصال", "Call")}</a>
      <a class="btn" href="https://wa.me/${esc(intl)}" target="_blank" rel="noopener">${icon("chat", 16)}${tr("واتساب", "WhatsApp")}</a>` : ""}
      ${edit && next ? `<button type="button" class="btn main" data-dpay="${next.id}">${tr("سجّل سداد", "Record payment")}</button>` : ""}
    </div>
    ${lease ? `<div class="sumbox">
      <span>${tr("العقد", "Lease")}<b style="font-size:14px">${monthShort(lease.startDate)} ${arrow()} ${monthShort(lease.endDate)}</b></span>
      <span>${tr("الإيجار السنوي", "Annual rent")}<b style="font-size:14px">${sar(lease.annualRentHalalas || 0)}</b></span>
      <span>${tr("متأخر عليه", "Overdue")}<b style="font-size:14px" class="${owed ? "red" : ""}">${owed ? sar(owed) : "—"}</b></span>
    </div>` : ""}
    ${!active && lease ? `<p class="muted" style="margin:0;font-size:13px">${tr("هذا آخر عقد له، وما هو ساري.", "This is the last lease; it's not active.")}</p>` : ""}
    <fieldset ${edit ? "" : "disabled"}><legend style="font-size:15px;color:var(--ink);font-weight:700">${tr("البيانات", "Details")}</legend>
      <div style="display:flex;flex-direction:column;gap:10px">
        <div class="row">
          <label>${tr("الاسم", "Name")}<input class="input" id="name" value="${esc(t.fullName)}" required></label>
          <label>${tr("الجوال", "Phone")}<input class="input num" id="phone" dir="ltr" value="${esc(t.phone || "")}" inputmode="tel"></label>
        </div>
        <label>${tr("رقم الهوية", "National ID")}<input class="input num" id="nid" dir="ltr" value="${esc(t.nationalId || "")}"></label>
        <label>${tr("ملاحظات", "Notes")}<textarea class="input" id="notes" rows="2">${esc(t.notes || "")}</textarea></label>
      </div>
    </fieldset>
    ${docs.length ? `<h3>${tr("المستندات", "Documents")}</h3>
    <div class="doc-grid">${docs.map((x) => `<button type="button" class="doc-tile" data-doc="${x.id}" title="${esc(docName(x))}">
      <span class="thumb">${icon("doc", 22)}</span><span class="doc-name">${esc(docName(x))}</span></button>`).join("")}</div>` : ""}
    ${insts.length ? `<h3>${tr("الدفعات", "Payments")}</h3>
    <div class="list" style="max-height:none">${insts.map((i) => `<button type="button" data-dinst="${i.id}">
      <span class="num" style="flex:1">${fmtDate(i.dueDate)}</span><b class="num">${money(i.total)}</b>
      ${i.status !== "paid" && i.paid > 0 ? `<span class="chip ${i.status === "overdue" ? "overdue" : "partial"}">${tr(`باقي ${money(i.remaining)}`, `${money(i.remaining)} left`)}</span>` : chip(i.status)}</button>`).join("")}</div>` : ""}
    <div class="foot">
      ${edit ? `<button class="btn main" type="submit">${tr("احفظ", "Save")}</button>` : ""}
      ${rec?.byName && rec.at ? `<span>${tr("آخر تعديل:", "Last change:")} ${esc(rec.by === S.user.uid ? tr("أنت", "you") : rec.byName)}، ${ago(rec.at)} ${String(rec.dev || "").startsWith("web") ? tr("من الموقع", "on the web") : tr("من الجوال", "on the phone")}</span>` : ""}
    </div>`,
    async (form) => {
      if (!edit) return;
      const name = val(form, "name").trim();
      if (!name) throw new Error(tr("اكتب الاسم.", "Enter a name."));
      await update(t.id, { fullName: V.s(name), phone: V.s(val(form, "phone").trim()), nationalId: V.s(val(form, "nid").trim()), notes: V.s(val(form, "notes").trim()) });
      saved();
    }, "drawer");
  $dlg.querySelectorAll("[data-dinst],[data-dpay]").forEach((b) => b.addEventListener("click", () => {
    $dlg.close(); payDialog(model(), b.dataset.dinst || b.dataset.dpay);
  }));
  // المستندات: نعرض الصور مصغّرة أول ما تنفتح الصفحة، والضغطة تكبّرها
  for (const x of docs) {
    const tile = $dlg.querySelector(`[data-doc="${x.id}"]`);
    tile.addEventListener("click", () => showFile(x.id, "data", x.data, docName(x)));
    loadFile(x.id, "data", x.data).then((file) => {
      const thumb = tile.querySelector(".thumb");
      if (file.type.startsWith("image/")) thumb.innerHTML = `<img src="${file.url}" alt="">`;
      else if (file.type === "application/pdf") thumb.innerHTML = `${icon("doc", 22)}<small>PDF</small>`;
    }).catch(() => tile.classList.add("failed"));
  }
}

// ───────────── الصور والمستندات ─────────────
const FILES_URL = "https://mullak-push.mullak.workers.dev/files";
const fileCache = new Map();

function fileType(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf";
  if (String.fromCharCode(...b.slice(4, 11)) === "ftyphei") return "image/heic";
  return "application/octet-stream";
}

// ملف عنصر (data أو receipt): من R2 لو عنده بصمة، وإلا من الوثيقة نفسها (قراءة وحدة). ينحفظ طول ما الصفحة مفتوحة
function loadFile(id, key, ref) {
  const cacheKey = ref?.file || `${id}.${key}`;
  if (!fileCache.has(cacheKey)) {
    fileCache.set(cacheKey, (async () => {
      let hash = ref?.file, bytes;
      if (!hash) {
        const doc = await rest("GET", `${DOCS}/ledgers/${S.ledger}/records/${id}?mask.fieldPaths=f.${key}`);
        const v = doc.fields?.f?.mapValue?.fields?.[key] || {};
        if (v.bytesValue) bytes = Uint8Array.from(atob(v.bytesValue), (ch) => ch.charCodeAt(0));
        else hash = v.mapValue?.fields?.file?.stringValue;
        if (!bytes && !hash) throw new Error(tr("ما لقينا الملف.", "File not found."));
      }
      if (!bytes) {
        const token = await auth.currentUser.getIdToken();
        let res;
        try {
          res = await fetch(`${FILES_URL}/${S.ledger}/${hash}`, { headers: { Authorization: `Bearer ${token}` } });
        } catch { throw new Error(tr("ما فيه اتصال بالإنترنت. جرّب مرة ثانية.", "You're offline. Try again.")); }
        if (res.status === 404) throw new Error(tr("ما لقينا الملف.", "File not found."));
        if (!res.ok) throw new Error(tr("ما قدرنا نجيب الملف الحين. جرّب بعد شوي.", "Couldn't load the file right now. Try again later."));
        bytes = new Uint8Array(await res.arrayBuffer());
      }
      const type = fileType(bytes);
      return { url: URL.createObjectURL(new Blob([bytes], { type })), type };
    })().catch((e) => { fileCache.delete(cacheKey); throw e; }));
  }
  return fileCache.get(cacheKey);
}

// عارض فوق كل شي (حتى فوق صفحة المستأجر): صورة، أو PDF، أو زر تنزيل للي ما يعرضه المتصفح
let $viewer;
async function showFile(id, key, ref, title) {
  if (!$viewer) {
    $viewer = document.createElement("dialog");
    $viewer.className = "viewer";
    document.body.append($viewer);
    $viewer.addEventListener("click", (ev) => { if (ev.target === $viewer || ev.target.closest("[data-vclose]")) $viewer.close(); });
  }
  const head = (extra = "") => `<div class="viewer-head"><b>${esc(title || "")}</b>${extra}
    <button type="button" class="icon-btn" data-vclose aria-label="${tr("سكّر", "Close")}">${icon("close", 18)}</button></div>`;
  $viewer.innerHTML = `${head()}<div class="viewer-body"><p class="muted">${tr("يحمّل…", "Loading…")}</p></div>`;
  if (!$viewer.open) $viewer.showModal();
  try {
    const file = await loadFile(id, key, ref);
    if (!$viewer.open) return;
    const ext = { "image/jpeg": "jpg", "image/png": "png", "application/pdf": "pdf", "image/heic": "heic" }[file.type] || "bin";
    const save = `<a class="btn small" href="${file.url}" download="${esc((title || "file").replace(/[\\/:*?"<>|·]+/g, " ").trim())}.${ext}">${icon("download", 15)}${tr("نزّله", "Download")}</a>`;
    const body = file.type === "application/pdf" ? `<iframe src="${file.url}" title="${esc(title || "")}"></iframe>`
      : file.type.startsWith("image/") ? `<img src="${file.url}" alt="${esc(title || "")}">`
      : `<p class="muted">${tr("المتصفح ما يعرض هالنوع من الملفات. نزّله وافتحه.", "Your browser can't show this file. Download it to open.")}</p>`;
    $viewer.innerHTML = `${head(save)}<div class="viewer-body">${body}</div>`;
    $viewer.querySelector(".viewer-body img")?.addEventListener("error", () => {
      $viewer.querySelector(".viewer-body").innerHTML = `<p class="muted">${tr("المتصفح ما يعرض هالصورة (صيغة HEIC). نزّلها وافتحها.", "Your browser can't show this photo (HEIC). Download it to open.")}</p>`;
    });
  } catch (e) {
    if ($viewer.open) $viewer.querySelector(".viewer-body").innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

// البحث العام (Ctrl K)
function searchDialog(m) {
  openDialog(`<div class="sbox">${icon("search", 20)}<input id="gq" type="search" aria-label="${tr("بحث", "Search")}" placeholder="${tr("ابحث عن مستأجر، جوال، وحدة أو عقار", "Find a tenant, phone, unit or property")}" autocomplete="off"><kbd>Esc</kbd></div>
    <div class="sresults" id="gres"></div>`,
    async (form) => { form.querySelector(".sres")?.click(); return false; }, "search");
  const q = $dlg.querySelector("#gq"), out = $dlg.querySelector("#gres");
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    if (!t) { out.innerHTML = `<div class="shint">${tr("اكتب اسم مستأجر، رقم جوال، وحدة أو عقار.", "Type a tenant name, phone, unit or property.")}</div>`; return; }
    const res = [];
    for (const x of m.tenants) if (`${x.fullName} ${x.phone}`.toLowerCase().includes(t)) res.push(["t", x.id, x.fullName, x.phone || "", tr("مستأجر", "Tenant")]);
    for (const u of m.units) if (unitName(u).toLowerCase().includes(t)) res.push(["u", u.id, unitName(u), u.active?.tenant?.fullName || tr("فاضية", "Vacant"), tr("وحدة", "Unit")]);
    for (const p of m.props) if (`${p.name} ${p.city || ""} ${p.district || ""}`.toLowerCase().includes(t)) res.push(["p", p.id, p.name, label(PROPERTY_KINDS, p.kindRaw), tr("عقار", "Property")]);
    out.innerHTML = res.length ? res.slice(0, 14).map(([k, id, a, b, kind]) => `<button type="button" class="sres" data-k="${k}" data-id="${id}">
      <span class="avatar">${initial(a)}</span><span class="stack"><b>${esc(a)}</b><small>${esc(b)}</small></span><span class="kind">${kind}</span></button>`).join("")
      : `<div class="shint">${tr("ما لقينا شي.", "Nothing found.")}</div>`;
    out.querySelectorAll(".sres").forEach((b) => b.addEventListener("click", () => {
      $dlg.close();
      const mm = model();
      if (b.dataset.k === "t") tenantDrawer(mm, b.dataset.id);
      else if (b.dataset.k === "u" && mm.U[b.dataset.id]?.active?.tenant) tenantDrawer(mm, mm.U[b.dataset.id].active.tenant.id);
      else { S.view = "properties"; S.search = ""; render(); }
    }));
  };
  q.addEventListener("input", draw);
  draw();
  q.focus();
}

function propertyDialog(m, id) {
  const p = id ? m.P[id] : null;
  openDialog(`
    <h2>${p ? tr("عدّل العقار", "Edit property") : tr("عقار جديد", "New property")}</h2>
    <label>${tr("اسم العقار", "Property name")}<input class="input" id="name" value="${esc(p?.name || "")}" placeholder="${tr("برج الياسمين", "Yasmin Tower")}" required></label>
    <div class="row">
      <label>${tr("النوع", "Type")}<select id="kind">${options(PROPERTY_KINDS, p?.kindRaw || "building")}</select></label>
      <label>${tr("المدينة", "City")}<input class="input" id="city" value="${esc(p?.city || "")}"></label>
    </div>
    <label>${tr("الحي", "District")}<input class="input" id="district" value="${esc(p?.district || "")}"></label>
    <div class="actions"><button class="btn main" type="submit">${tr("احفظ", "Save")}</button>${cancelBtn()}</div>`,
    async (form) => {
      const name = val(form, "name").trim();
      if (!name) throw new Error(tr("اكتب اسم العقار.", "Enter a property name."));
      const f = { name: V.s(name), kindRaw: V.s(val(form, "kind")), city: V.s(val(form, "city").trim()), district: V.s(val(form, "district").trim()) };
      if (p) await update(p.id, f);
      else await create("Property", { ...f, notes: V.s(""), createdAt: V.d(new Date()), purchasePriceHalalas: V.i(0), marketValueHalalas: V.i(0), loanMonthlyHalalas: V.i(0), loanEndDate: V.d(null) });
      saved();
    });
}

function unitDialog(m, { id, propertyId }) {
  const u = id ? m.U[id] : null;
  const p = u ? u.property : m.P[propertyId];
  openDialog(`
    <h2>${u ? tr("عدّل الوحدة", "Edit unit") : tr("وحدة جديدة", "New unit")}</h2>
    <p class="muted" style="margin:0">${esc(p?.name || "")}</p>
    <div class="row">
      <label>${tr("اسم الوحدة", "Unit name")}<input class="input" id="name" value="${esc(u?.name || "")}" placeholder="${tr("شقة 5", "Apt 5")}" required></label>
      <label>${tr("النوع", "Type")}<select id="kind">${options(UNIT_KINDS, u?.kindRaw || "apartment")}</select></label>
    </div>
    <div class="row">
      <label>${tr("الدور", "Floor")}<input class="input" id="floor" value="${esc(u?.floor || "")}"></label>
      <label>${tr("ملاحظات", "Notes")}<input class="input" id="notes" value="${esc(u?.notes || "")}"></label>
    </div>
    <div class="actions"><button class="btn main" type="submit">${tr("احفظ", "Save")}</button>${cancelBtn()}</div>`,
    async (form) => {
      const name = val(form, "name").trim();
      if (!name) throw new Error(tr("اكتب اسم الوحدة.", "Enter a unit name."));
      const kind = val(form, "kind");
      const f = { name: V.s(name), kindRaw: V.s(kind), floor: V.s(val(form, "floor").trim()), notes: V.s(val(form, "notes").trim()) };
      if (u) await update(u.id, f);
      else {
        await create("RentalUnit", {
          ...f, rooms: V.i(0), areaM2: V.i(0), isCommercial: V.b(kind === "shop" || kind === "office"),
          electricityMeter: V.s(""), waterMeter: V.s(""), sortOrder: V.i((p?.units?.length || 0)), createdAt: V.d(new Date()),
          bathrooms: V.i(0), adRentHalalas: V.i(0), adFeaturesRaw: V.s(""), adPaymentsRaw: V.s(""), adAudienceRaw: V.s(""), adNote: V.s(""),
          propertyRef: V.r(p?.id),
        });
      }
      saved();
    });
}

// ───────────── التصدير ─────────────
function downloadCSV(name, rows) {
  const text = "﻿" + rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = `${name}-${isoDay(new Date())}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCSV(kind) {
  const m = model();
  if (kind === "payments") {
    downloadCSV("mullak-payments", [[tr("المستأجر", "Tenant"), tr("الوحدة", "Unit"), tr("الاستحقاق", "Due"), tr("المبلغ", "Amount"), tr("المدفوع", "Paid"), tr("الباقي", "Remaining"), tr("الحالة", "Status")],
      ...m.insts.filter((i) => !i.isCancelled).sort((a, b) => a.dueDate - b.dueDate).map((i) => [i.tenant?.fullName, unitName(i.unit), fmtDate(i.dueDate), i.total / 100, i.paid / 100, i.remaining / 100, STATUS[i.status]()])]);
  } else if (kind === "tenants") {
    downloadCSV("mullak-tenants", [[tr("الاسم", "Name"), tr("الجوال", "Phone"), tr("رقم الهوية", "National ID"), tr("ملاحظات", "Notes")],
      ...m.tenants.map((t) => [t.fullName, t.phone, t.nationalId, t.notes])]);
  } else if (kind === "expenses") {
    downloadCSV("mullak-expenses", [[tr("التاريخ", "Date"), tr("النوع", "Category"), tr("العقار", "Property"), tr("الوحدة", "Unit"), tr("ملاحظة", "Note"), tr("المبلغ", "Amount")],
      ...m.exps.sort((a, b) => b.date - a.date).map((e) => [fmtDate(e.date), label(CATEGORIES, e.categoryRaw), e.property?.name, e.unit?.name, e.note, (e.amountHalalas || 0) / 100])]);
  }
}

// ───────────── الأحداث ─────────────
const setView = (v) => { S.view = v; S.search = ""; try { localStorage.setItem("mullak.view", v); } catch {} };

document.addEventListener("click", async (ev) => {
  if (!ev.target.closest("details.menu")) document.querySelectorAll("details.menu[open]").forEach((d) => d.removeAttribute("open"));
  const el = ev.target.closest("button, [data-inst], [data-tenant]");
  if (!el || $dlg.contains(el)) return;
  const d = el.dataset;
  el.closest("details")?.removeAttribute("open");
  if (d.view) { setView(d.view); render(); window.scrollTo(0, 0); return; }
  if (d.go) { const [v, f] = d.go.split(":"); setView(v); if (f) S.payFilter = f; render(); window.scrollTo(0, 0); return; }
  if (d.filter) { S.payFilter = d.filter; render(); return; }
  if (d.tfilter) { S.tenFilter = d.tfilter; render(); return; }
  if (d.month) { S.expOffset = Math.min(0, (S.expOffset || 0) + Number(d.month)); render(); return; }
  if (d.pay) { ev.stopPropagation(); payDialog(model(), d.pay); return; }
  if (d.inst) { payDialog(model(), d.inst); return; }
  if (d.tenant) { tenantDrawer(model(), d.tenant); return; }
  if (d.unit) {
    const m = model(), u = m.U[d.unit];
    if (u?.active?.tenant) tenantDrawer(m, u.active.tenant.id);
    else if (canEdit()) unitDialog(m, { id: d.unit });
    return;
  }
  if (d.mfilter) { S.mtFilter = d.mfilter; render(); return; }
  if (d.mkind) { S.meterKind = d.mkind; render(); return; }
  if (d.photo) { showFile(d.photo, "photo", S.recs.get(d.photo)?.f.photo, d.title); return; }
  if (d.mstart || d.mdone) {
    el.disabled = true;
    try {
      await update(d.mstart || d.mdone, d.mstart ? { statusRaw: V.s("inProgress"), startedAt: V.d(new Date()) }
                                                : { statusRaw: V.s("done"), doneAt: V.d(new Date()) });
      saved();
    } catch (e) { toast(e.message); el.disabled = false; }
    return;
  }
  if (d.receipt) {
    const e = S.recs.get(d.receipt);
    showFile(d.receipt, "receipt", e?.f.receipt, `${tr("إيصال", "Receipt")} · ${label(CATEGORIES, e?.f.categoryRaw)} ${fmtDate(e?.f.date)}`);
    return;
  }
  if (d.delExpense) {
    if (d.confirm !== "1") {
      el.dataset.confirm = "1"; el.classList.add("btn", "danger", "small"); el.textContent = tr("أكّد الحذف", "Confirm delete");
      return;
    }
    try { await remove(d.delExpense, "Expense"); toast(tr("انحذف المصروف.", "Expense deleted.")); } catch (e) { toast(e.message); }
    return;
  }
  if (d.editProperty) { propertyDialog(model(), d.editProperty); return; }
  if (d.newUnit) { unitDialog(model(), { propertyId: d.newUnit }); return; }
  switch (d.act) {
    case "quick-pay": quickPayDialog(model()); break;
    case "search": searchDialog(model()); break;
    case "new-property": propertyDialog(model()); break;
    case "csv-payments": exportCSV("payments"); break;
    case "csv-tenants": exportCSV("tenants"); break;
    case "csv-expenses": exportCSV("expenses"); break;
    case "print": window.print(); break;
    case "notify":
      try {
        const p = await Notification.requestPermission();
        toast(p === "granted" ? tr("تمام، بيجيك تنبيه لما يتغيّر شي من الجوال.", "Done: you'll get an alert when something changes on the phone.")
                              : tr("التنبيهات مقفلة من المتصفح. تقدر تفتحها من إعدادات الموقع في المتصفح.", "Alerts are blocked in the browser settings."), 4000);
      } catch {}
      renderLive(); break;
    case "reload": location.reload(); break;
    case "lang":
      try { localStorage.setItem("mullak.lang", lang === "en" ? "ar" : "en"); } catch {}
      location.reload(); break;
    case "signout": S.unsub?.(); await signOut(auth); break;
    case "google":
      try { await signInWithPopup(auth, new GoogleAuthProvider()); } catch (e) { const t = authError(e); if (t) renderSignIn(t); }
      break;
    case "apple": {
      const p = new OAuthProvider("apple.com"); p.addScope("email"); p.addScope("name");
      try { await signInWithPopup(auth, p); } catch (e) { const t = authError(e); if (t) renderSignIn(t); }
      break;
    }
    case "reset": {
      const email = document.getElementById("email")?.value.trim();
      if (!email) { renderSignIn(tr("اكتب إيميلك أول، وبعدها اضغط «نسيت كلمة المرور».", "Enter your email first.")); break; }
      try { await sendPasswordResetEmail(auth, email); renderSignIn("", tr("أرسلنا لك رابط تغيير كلمة المرور على إيميلك.", "We sent you a password reset link.")); }
      catch (e) { renderSignIn(authError(e)); }
      break;
    }
  }
});

document.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k" && S.user && S.loaded && S.plan >= 2 && !S.error) {
    ev.preventDefault();
    if ($dlg.open) $dlg.close();
    searchDialog(model());
    return;
  }
  if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches?.("[data-inst][tabindex], [data-tenant][tabindex]")) {
    ev.preventDefault();
    ev.target.click();
  }
});

document.addEventListener("change", (ev) => {
  if (ev.target.id === "payprop") { S.payProp = ev.target.value; render(); }
});

document.addEventListener("submit", async (ev) => {
  if (ev.target.id === "quickexp") {
    ev.preventDefault();
    const form = ev.target, btn = form.querySelector("button[type=submit]");
    try {
      const amount = halalas(val(form, "qamount"));
      const day = val(form, "qdate");
      btn.disabled = true;
      await create("Expense", {
        date: V.d(day ? new Date(day + "T12:00:00") : new Date()), amountHalalas: V.i(amount), categoryRaw: V.s(val(form, "qcat")),
        note: V.s(val(form, "qnote").trim()), createdAt: V.d(new Date()), receipt: { nullValue: null },
        propertyRef: V.r(val(form, "qprop")), unitRef: V.r(null), recurringRef: V.r(null), maintenanceRef: V.r(null),
      });
      form.querySelector("#qamount").value = ""; form.querySelector("#qnote").value = "";
      saved();
    } catch (e) { toast(e.message); } finally { btn.disabled = false; }
    return;
  }
  if (ev.target.id !== "signin") return;
  ev.preventDefault();
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value;
  if (!email || !password) { renderSignIn(tr("اكتب الإيميل وكلمة المرور.", "Enter your email and password.")); return; }
  try { await signInWithEmailAndPassword(auth, email, password); } catch (e) { renderSignIn(authError(e)); }
});

document.addEventListener("input", (ev) => {
  if (ev.target.id !== "search") return;
  S.search = ev.target.value;
  clearTimeout(S.searchT);
  S.searchT = setTimeout(() => {
    const pos = ev.target.selectionStart;
    render();
    const s = document.getElementById("search");
    if (s) { s.focus(); s.setSelectionRange(pos, pos); }
  }, 200);
});

// للتجربة على الجهاز بس: http://localhost:5173/app/#demo يعرض ملف .demo.json بدون دخول (والكتابة ما تشتغل)
if (location.hostname === "localhost" && location.hash === "#demo") {
  fetch(".demo.json").then((r) => r.json()).then((docs) => {
    S.user = { uid: "demo", email: "demo@mullak", displayName: "تجربة" };
    S.ledger = "demo"; S.role = "owner"; S.plan = 2; S.ownerName = "تجربة"; S.team = 3;
    for (const doc of docs) {
      const f = doc.fields || {};
      // الملف التجريبي ما فيه «مين عدّل»، فنعطيه أسماء تجريبية
      const n = docs.indexOf(doc);
      applyDoc(doc.name, dv(f.t), dv(f.d) === true, f.f ? decodeMap(f.f.mapValue.fields || {}) : {}, new Date(Date.now() - n * 3.7e6),
        { by: n % 3 ? "demo" : "other", byName: n % 3 ? "تجربة" : "فيصل", dev: n % 2 ? "web-demo" : "ios" });
    }
    S.loaded = true; S.live = true; S.syncAt = new Date();
    render();
  });
} else onAuthStateChanged(auth, (user) => {
  S.user = user;
  S.unsub?.(); S.unsub = null; S.live = false;
  if (!user) { S.loaded = false; renderSignIn(); return; }
  openLedger();
});
