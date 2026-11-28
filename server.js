'use strict';
/* トレカ買取申込サイト (standalone) — 本体は Node 標準ライブラリのみ。
   メール送信（2段階認証コード）だけ nodemailer を使用する（未インストールでも
   メール機能が無効になるだけでサイト自体は起動する）。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { nodemailer = null; }

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_RANK_TIERS = [
  { id: 'regular', name: 'レギュラー', minCount: 0, minAmount: 0, bonusPercent: 0, perks: '通常買取' },
  { id: 'bronze', name: 'ブロンズ', minCount: 3, minAmount: 30000, bonusPercent: 3, perks: '買取金額 +3%' },
  { id: 'silver', name: 'シルバー', minCount: 10, minAmount: 150000, bonusPercent: 5, perks: '買取金額 +5%' },
  { id: 'gold', name: 'ゴールド', minCount: 25, minAmount: 500000, bonusPercent: 10, perks: '買取金額 +10%' },
];
const BADGES = ['店頭買取限定', '郵送買取限定', '強化買取中', '期間限定', '新着'];
const STATUSES = ['受付済み', '査定中', '査定額提示済み', '承諾済み', '成立・振込待ち', '振込手続き中', '支払い完了', '辞退（返送）', 'キャンセル', '返送済み'];
const INACTIVE = ['辞退（返送）', 'キャンセル', '返送済み'];

function defaultDB() {
  return {
    settings: {
      shopName: 'カードショップ', address: '', hours: '', permitNumber: '', shippingAddress: '',
      adminPassHash: null, appSeq: 0,
      adminEmail: '', mailAuthEnabled: false,
    },
    rankTiers: JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS)),
    cards: [], applications: [], members: [], sessions: [], mailCodes: [],
  };
}
let db;
function loadDB() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    // 旧データに無い設定項目（2段階認証など）をデフォルトで補完する
    db.settings = Object.assign(defaultDB().settings, db.settings);
    // 旧 TOTP（認証アプリ）方式の2段階認証はメール方式へ移行できないため、移行時に無効化し旧項目を除去する
    if (db.settings.totpEnabled || db.settings.totpSecret || db.settings.totpPendingSecret) db.settings.mailAuthEnabled = false;
    delete db.settings.totpSecret; delete db.settings.totpPendingSecret; delete db.settings.totpEnabled;
    if (typeof db.settings.adminEmail !== 'string') db.settings.adminEmail = '';
    if (db.settings.mailAuthEnabled === undefined) db.settings.mailAuthEnabled = false;
    if (!Array.isArray(db.mailCodes)) db.mailCodes = [];
    if (!Array.isArray(db.members)) db.members = [];
    for (const m of db.members) {
      // 会員側も同様に、旧 TOTP 方式は無効化して旧項目を除去する
      if (m.totpEnabled || m.totpSecret || m.totpPendingSecret) m.mailAuthEnabled = false;
      delete m.totpSecret; delete m.totpPendingSecret; delete m.totpEnabled;
      if (m.mailAuthEnabled === undefined) m.mailAuthEnabled = false;
      // 住所・振込先は後から追加したプロフィール項目。旧データには無いので空文字で補完する
      if (typeof m.address !== 'string') m.address = '';
      if (typeof m.bank !== 'string') m.bank = '';
    }
    if (!Array.isArray(db.applications)) db.applications = [];
    for (const a of db.applications) {
      if (a.signature === undefined) a.signature = null;
      if (a.acceptedAt === undefined) a.acceptedAt = null;
      if (!Array.isArray(a.paymentPhotos)) a.paymentPhotos = [];
      if (a.paidAt === undefined) a.paidAt = null;
      if (a.paymentAmountMemo === undefined) a.paymentAmountMemo = null;
    }
  }
  catch { db = defaultDB(); saveDB(); }
}
let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  }, 30);
}
function saveNow() { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 1)); }
loadDB();

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const calc = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(calc, 'hex'));
}
const newToken = () => crypto.randomBytes(32).toString('hex');
const uid = () => crypto.randomBytes(8).toString('hex');

function createSession(kind, ownerId) {
  const token = newToken();
  db.sessions.push({ tokenHash: sha256(token), kind, ownerId, createdAt: Date.now() });
  saveDB();
  return token;
}
function getSession(req, kind) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const s = db.sessions.find((x) => x.tokenHash === sha256(token) && x.kind === kind);
  return s || null;
}

/* ---- メール送信（SMTP / nodemailer） ----
   環境変数 SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / MAIL_FROM で設定する。
   未設定の場合はメール送信不可として扱い、2段階認証は有効化できない。
   ローカル検証用に MAIL_TRANSPORT=json を指定すると、実送信せず送信内容を
   標準出力へ出す json トランスポートを使う。 */
const MAIL_JSON = process.env.MAIL_TRANSPORT === 'json';
function mailConfigured() {
  if (!nodemailer) return false;
  if (MAIL_JSON) return true;
  return !!(process.env.SMTP_HOST && (process.env.MAIL_FROM || process.env.SMTP_USER));
}
let mailTransporter = null;
function getMailTransporter() {
  if (!mailConfigured()) return null;
  if (mailTransporter) return mailTransporter;
  if (MAIL_JSON) {
    mailTransporter = nodemailer.createTransport({ jsonTransport: true });
  } else {
    const port = Number(process.env.SMTP_PORT || 587);
    mailTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
    });
  }
  return mailTransporter;
}
async function sendMail(to, subject, text) {
  const t = getMailTransporter();
  if (!t) throw new Error('メール送信が未設定です');
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  const info = await t.sendMail({ from, to, subject, text });
  if (MAIL_JSON) console.log('[mail:json]', info.message);
  return info;
}
/* 送信先メールのマスク表示（例：ri***@icloud.com） */
function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at < 1) return s;
  const local = s.slice(0, at);
  const head = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return head + '***@' + s.slice(at + 1);
}

/* ---- 2段階認証（メールで届く6桁コード） ----
   コードは6桁数字・有効期限10分・再送は60秒間隔・試行5回で無効化。
   DBには平文で残さず SHA-256 ハッシュのみ保存する。 */
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_RESEND_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
function findMailCode(purpose, ownerId) {
  return db.mailCodes.find((c) => c.purpose === purpose && c.ownerId === ownerId) || null;
}
/* コードを発行してメール送信する。成功時は { maskedEmail }、再送間隔内の場合は
   { error, retryAfterSec } を返す。送信自体に失敗した場合は throw する。 */
async function issueMailCode(purpose, ownerId, email, purposeLabel) {
  const now = Date.now();
  const prev = findMailCode(purpose, ownerId);
  if (prev && now - prev.lastSentAt < CODE_RESEND_MS) {
    return { error: 'コードの再送は60秒以上あけてください', retryAfterSec: Math.ceil((CODE_RESEND_MS - (now - prev.lastSentAt)) / 1000) };
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const rec = { id: uid(), purpose, ownerId, email, codeHash: sha256(code), createdAt: now, lastSentAt: now, expiresAt: now + CODE_TTL_MS, attempts: 0 };
  db.mailCodes = db.mailCodes.filter((c) => !(c.purpose === purpose && c.ownerId === ownerId) && c.expiresAt > now);
  db.mailCodes.push(rec);
  saveDB();
  try {
    await sendMail(email, `【トレカ買取】2段階認証コード（${purposeLabel}）`,
      `2段階認証コードは ${code} です。\n有効期限は10分です。\n心当たりがない場合は、このメールを無視してください。`);
  } catch (e) {
    db.mailCodes = db.mailCodes.filter((c) => c !== rec);
    saveDB();
    throw e;
  }
  return { maskedEmail: maskEmail(email) };
}
/* コード検証。成功したらそのコードは消費（削除）される。失敗が5回に達したら無効化する */
function verifyMailCode(purpose, ownerId, code) {
  const rec = findMailCode(purpose, ownerId);
  if (!rec) return false;
  if (rec.expiresAt < Date.now()) { db.mailCodes = db.mailCodes.filter((c) => c !== rec); saveDB(); return false; }
  const c = String(code == null ? '' : code).replace(/\D/g, '');
  const ok = c.length === 6 && crypto.timingSafeEqual(Buffer.from(rec.codeHash), Buffer.from(sha256(c)));
  if (ok) { db.mailCodes = db.mailCodes.filter((x) => x !== rec); saveDB(); return true; }
  rec.attempts = (rec.attempts || 0) + 1;
  if (rec.attempts >= CODE_MAX_ATTEMPTS) db.mailCodes = db.mailCodes.filter((x) => x !== rec);
  saveDB();
  return false;
}
function clearMailCodes(purpose, ownerId) {
  db.mailCodes = db.mailCodes.filter((c) => !(c.purpose === purpose && c.ownerId === ownerId));
}

/* 2段階認証用の仮トークン：短命（10分＝コードの有効期限に合わせる）。管理用・会員用で共用 */
const PENDING_TTL_MS = 10 * 60 * 1000;
function createPendingToken(kind, ownerId) {
  db.sessions = db.sessions.filter((s) => s.kind !== kind || s.expiresAt > Date.now());
  const token = newToken();
  db.sessions.push({ tokenHash: sha256(token), kind, ownerId, createdAt: Date.now(), expiresAt: Date.now() + PENDING_TTL_MS, attempts: 0 });
  saveDB();
  return token;
}
function getPendingSession(token, kind) {
  if (!token) return null;
  const s = db.sessions.find((x) => x.tokenHash === sha256(token) && x.kind === kind);
  if (!s) return null;
  if (!s.expiresAt || s.expiresAt < Date.now()) { db.sessions = db.sessions.filter((x) => x !== s); saveDB(); return null; }
  return s;
}


/* ---- 在庫（買取上限）集計・ランク計算 ---- */
function appliedCount(cardId) {
  let n = 0;
  for (const a of db.applications) {
    if (INACTIVE.includes(a.status)) continue;
    for (const it of a.items) if (it.cardId === cardId) n += it.qty;
  }
  return n;
}
function publicCard(c) {
  const applied = appliedCount(c.id);
  const limit = c.limitQuantity || 0;
  const remaining = limit > 0 ? Math.max(0, limit - applied) : null;
  return { ...c, appliedCount: applied, remainingCount: remaining, soldOut: remaining === 0 };
}
function memberStats(memberId) {
  let count = 0, amount = 0;
  for (const a of db.applications) {
    if (a.memberId === memberId && a.status === '支払い完了') { count++; amount += a.totalAmount || 0; }
  }
  return { count, amount };
}
function rankFor(memberId) {
  const st = memberStats(memberId);
  const tiers = [...db.rankTiers].sort((a, b) => a.minCount - b.minCount || a.minAmount - b.minAmount);
  let cur = tiers[0], next = null;
  for (const t of tiers) {
    if (st.count >= t.minCount && st.amount >= t.minAmount) cur = t; else { next = t; break; }
  }
  return { tier: cur, nextTier: next, ...st };
}

/* 会員情報の公開用表現（パスワードハッシュは含めない） */
function memberPublic(m) {
  return { id: m.id, name: m.name, email: m.email, phone: m.phone, address: m.address || '', bank: m.bank || '', mailAuthEnabled: !!m.mailAuthEnabled };
}
function needMember(req, res) {
  const s = getSession(req, 'member');
  if (!s) { send(res, 401, { ok: false, error: 'ログインが必要です' }); return null; }
  const m = db.members.find((x) => x.id === s.ownerId);
  if (!m) { send(res, 401, { ok: false, error: 'ログインが必要です' }); return null; }
  return m;
}

/* ---- HTTP helpers ---- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 12 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
const yen = (n) => Number(n) || 0;
/* アップロード済み画像URLだけを許可（それ以外は空文字） */
const imageUrlOrEmpty = (v) => (typeof v === 'string' && v.startsWith('/uploads/')) ? v : '';
function deleteUploadFile(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch {}
}

function validateApplicationItems(method, items) {
  if (!Array.isArray(items) || !items.length) return '申込カードがありません';
  for (const it of items) {
    const card = db.cards.find((c) => c.id === it.cardId);
    if (!card) return 'リストにないカードが含まれています';
    if (!card.active) return `「${card.name}」は現在受付を停止しています`;
    const qty = parseInt(it.qty, 10);
    if (!qty || qty < 1) return `「${card.name}」の枚数が不正です`;
    if (method === 'mail' && card.badge === '店頭買取限定') return `「${card.name}」は店頭買取限定のため郵送では申込できません`;
    if (method === 'store' && card.badge === '郵送買取限定') return `「${card.name}」は郵送買取限定のため店頭では申込できません`;
    if (card.limitQuantity > 0) {
      const remaining = card.limitQuantity - appliedCount(card.id);
      if (qty > remaining) return `「${card.name}」は買取上限に達しています（残り受付 ${Math.max(0, remaining)} 枚）`;
    }
  }
  return null;
}

function buildApplication(body, memberId) {
  const method = body.method === 'store' ? 'store' : 'mail';
  const err = validateApplicationItems(method, body.items || []);
  if (err) return { error: err };
  const cust = body.customer || {};
  if (!cust.name || !cust.phone) return { error: 'お名前と電話番号は必須です' };
  const items = body.items.map((it) => {
    const card = db.cards.find((c) => c.id === it.cardId);
    const unitPrice = method === 'store' ? card.storePrice : card.mailPrice;
    return {
      cardId: card.id, name: card.name, category: card.category || '', qty: parseInt(it.qty, 10),
      unitListPrice: yen(unitPrice), badge: card.badge || '', bonusPercent: yen(card.bonusPercent),
      image: card.image || '',
    };
  });
  for (const f of body.freeItems || []) {
    if (f && f.name) items.push({ cardId: null, name: String(f.name), category: 'リスト外', qty: Math.max(1, parseInt(f.qty, 10) || 1), unitListPrice: 0, badge: '', bonusPercent: 0 });
  }
  if (!items.length) return { error: '申込カードがありません' };
  db.settings.appSeq += 1;
  const number = 'KB-' + String(db.settings.appSeq).padStart(6, '0');
  // 1枚ごとに査定できるよう、数量分に展開した査定行を用意
  const assessmentItems = [];
  items.forEach((it, idx) => {
    for (let u = 0; u < it.qty; u++) assessmentItems.push({ itemIndex: idx, unitIndex: u, name: it.name, grade: '', price: null, note: '', photos: [] });
  });
  const app = {
    id: uid(), number, method, memberId: memberId || null,
    customer: { name: cust.name, phone: cust.phone, email: cust.email || '', address: cust.address || '', bank: cust.bank || '', note: cust.note || '' },
    items, assessmentItems, status: '受付済み', totalAmount: null, createdAt: new Date().toISOString(),
    signature: null, acceptedAt: null,
    paymentPhotos: [], paidAt: null, paymentAmountMemo: null,
  };
  db.applications.push(app);
  saveDB();
  return { app };
}

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
}

/* ---- 公開・会員 API ---- */
route('GET', '/api/public', async (req, res) => {
  const s = db.settings;
  send(res, 200, {
    ok: true,
    shop: { name: s.shopName, address: s.address, hours: s.hours, permitNumber: s.permitNumber, shippingAddress: s.shippingAddress },
    cards: db.cards.filter((c) => c.active).map(publicCard),
    categories: [...new Set(db.cards.map((c) => c.category).filter(Boolean))],
    rankTiers: db.rankTiers, badges: BADGES,
  });
});
route('POST', '/api/member/register', async (req, res) => {
  const b = await readBody(req);
  if (!b.name || !b.email || !b.phone || !b.password || String(b.password).length < 4) return send(res, 400, { ok: false, error: '名前・メール・電話・4文字以上のパスワードが必要です' });
  // 利用規約・プライバシーポリシーへの同意は必須（クライアント側のチェックだけに頼らずサーバーでも検証する）
  if (b.agreed !== true) return send(res, 400, { ok: false, error: '利用規約とプライバシーポリシーへの同意が必要です' });
  if (db.members.some((m) => m.email === b.email)) return send(res, 400, { ok: false, error: 'そのメールアドレスは登録済みです' });
  // 住所・振込先は任意（登録後でもマイページから登録・変更できる）
  const m = { id: uid(), name: b.name, email: b.email, phone: b.phone, address: typeof b.address === 'string' ? b.address.trim() : '', bank: typeof b.bank === 'string' ? b.bank.trim() : '', passHash: hashPassword(b.password), createdAt: new Date().toISOString(), mailAuthEnabled: false, agreedAt: new Date().toISOString() };
  db.members.push(m); saveDB();
  send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m) });
});
/* 会員プロフィールの編集：ログイン中の会員本人だけが、自分の氏名・電話・住所・振込先を変更できる（メールは変更対象外） */
route('PUT', '/api/member/profile', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  if (b.name !== undefined) {
    const v = String(b.name).trim();
    if (!v) return send(res, 400, { ok: false, error: '氏名は必須です' });
    m.name = v;
  }
  if (b.phone !== undefined) {
    const v = String(b.phone).trim();
    if (!v) return send(res, 400, { ok: false, error: '電話番号は必須です' });
    m.phone = v;
  }
  if (b.address !== undefined) m.address = String(b.address).trim();
  if (b.bank !== undefined) m.bank = String(b.bank).trim();
  saveDB();
  send(res, 200, { ok: true, member: memberPublic(m) });
});
route('POST', '/api/member/login', async (req, res) => {
  const b = await readBody(req);
  const m = db.members.find((x) => x.email === b.email);
  if (!m || !verifyPassword(b.password || '', m.passHash)) return send(res, 401, { ok: false, error: 'メールアドレスまたはパスワードが違います' });
  // 2段階認証が有効な場合はセッションを即発行せず、登録メールへコードを送って仮トークン＋コード入力へ進む
  if (m.mailAuthEnabled) {
    if (!mailConfigured()) return send(res, 500, { ok: false, error: 'メール送信が未設定のため、2段階認証コードを送信できません' });
    const pendingToken = createPendingToken('member-pending', m.id);
    try {
      const r = await issueMailCode('member-login', m.id, m.email, 'ログイン');
      // 再送間隔内の再ログインでも、先に送ったコードがそのまま使えるためコード入力へ進める
      return send(res, 200, { ok: true, codeRequired: true, pendingToken, maskedEmail: maskEmail(m.email) });
    } catch (e) {
      db.sessions = db.sessions.filter((s) => s.tokenHash !== sha256(pendingToken));
      saveDB();
      return send(res, 500, { ok: false, error: 'コードの送信に失敗しました' });
    }
  }
  send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m) });
});
/* 会員ログインの2段階認証：仮トークン＋メールに届いた6桁コードが正しければ会員セッションを発行 */
route('POST', '/api/member/login/verify', async (req, res) => {
  const b = await readBody(req);
  const s = getPendingSession(b.pendingToken, 'member-pending');
  if (!s) return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' });
  const m = db.members.find((x) => x.id === s.ownerId);
  if (!m) { db.sessions = db.sessions.filter((x) => x !== s); saveDB(); return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' }); }
  if (!verifyMailCode('member-login', m.id, b.code)) {
    return send(res, 401, { ok: false, error: 'コードが違います' });
  }
  db.sessions = db.sessions.filter((x) => x !== s);
  send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m) });
});
/* 会員ログインの2段階認証コードの再送（60秒間隔） */
route('POST', '/api/member/login/resend', async (req, res) => {
  const b = await readBody(req);
  const s = getPendingSession(b.pendingToken, 'member-pending');
  if (!s) return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' });
  const m = db.members.find((x) => x.id === s.ownerId);
  if (!m) return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' });
  try {
    const r = await issueMailCode('member-login', m.id, m.email, 'ログイン');
    if (r.error) return send(res, 429, { ok: false, error: r.error, retryAfterSec: r.retryAfterSec });
    send(res, 200, { ok: true, maskedEmail: r.maskedEmail });
  } catch (e) { send(res, 500, { ok: false, error: 'コードの送信に失敗しました' }); }
});
/* 会員の2段階認証の有効化リクエスト：登録メールへ確認コードを送る */
route('POST', '/api/member/mail-auth/enable-request', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  if (m.mailAuthEnabled) return send(res, 400, { ok: false, error: '2段階認証はすでに有効です' });
  if (!mailConfigured()) return send(res, 400, { ok: false, error: 'メール送信が未設定のため有効化できません' });
  try {
    const r = await issueMailCode('member-enable', m.id, m.email, '2段階認証の有効化');
    if (r.error) return send(res, 429, { ok: false, error: r.error, retryAfterSec: r.retryAfterSec });
    send(res, 200, { ok: true, maskedEmail: r.maskedEmail });
  } catch (e) { send(res, 500, { ok: false, error: 'コードの送信に失敗しました' }); }
});
/* 会員の2段階認証の有効化確定：メールに届いたコードで確認できたら有効化する */
route('POST', '/api/member/mail-auth/enable-confirm', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  if (!verifyMailCode('member-enable', m.id, b.code)) return send(res, 401, { ok: false, error: 'コードが違います。メールに届いたコードを確認してください' });
  m.mailAuthEnabled = true;
  saveDB();
  send(res, 200, { ok: true });
});
/* 会員の2段階認証の無効化リクエスト：登録メールへ確認コードを送る */
route('POST', '/api/member/mail-auth/disable-request', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  if (!m.mailAuthEnabled) return send(res, 400, { ok: false, error: '2段階認証は有効になっていません' });
  if (!mailConfigured()) return send(res, 400, { ok: false, error: 'メール送信が未設定のため、無効化用のコードを送信できません' });
  try {
    const r = await issueMailCode('member-disable', m.id, m.email, '2段階認証の無効化');
    if (r.error) return send(res, 429, { ok: false, error: r.error, retryAfterSec: r.retryAfterSec });
    send(res, 200, { ok: true, maskedEmail: r.maskedEmail });
  } catch (e) { send(res, 500, { ok: false, error: 'コードの送信に失敗しました' }); }
});
/* 会員の2段階認証の無効化：会員ログイン＋会員パスワード＋コードの確認が必須 */
route('POST', '/api/member/mail-auth/disable', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  if (!verifyPassword(b.password || '', m.passHash)) return send(res, 401, { ok: false, error: 'パスワードが違います' });
  if (!verifyMailCode('member-disable', m.id, b.code)) return send(res, 401, { ok: false, error: 'コードが違います' });
  m.mailAuthEnabled = false;
  saveDB();
  send(res, 200, { ok: true });
});
route('GET', '/api/member/me', async (req, res) => {
  const s = getSession(req, 'member');
  if (!s) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  const m = db.members.find((x) => x.id === s.ownerId);
  // 申込履歴は終了したものも含め全件を時系列（新しい順）で返す。件数制限・自動削除はしない
  // 振込写真は管理側の記録用なのでお客様側には含めない（状態と完了日時のみ返す）
  const apps = db.applications.filter((a) => a.memberId === m.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => { const c = { ...a }; delete c.paymentPhotos; return c; });
  send(res, 200, { ok: true, member: memberPublic(m), rank: rankFor(m.id), applications: apps });
});
route('POST', '/api/applications', async (req, res) => {
  // 買取申込は会員ログイン必須
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  // お客様情報は会員情報を土台に、申込フォームの入力で上書きする（スナップショットとして申込に保存）
  const form = b.customer || {};
  b.customer = {
    name: form.name || m.name,
    phone: form.phone || m.phone,
    email: form.email || m.email,
    address: form.address || m.address || '',
    bank: form.bank || m.bank || '',
    note: form.note || '',
  };
  const { app, error } = buildApplication(b, m.id);
  if (error) return send(res, 400, { ok: false, error });
  // 申込フォームで住所・振込先がプロフィールと違う内容で送られたら、次回から新しい方で
  // 自動入力されるようプロフィール側も自動更新する
  let profileChanged = false;
  if (app.customer.address && app.customer.address !== (m.address || '')) { m.address = app.customer.address; profileChanged = true; }
  if (app.customer.bank && app.customer.bank !== (m.bank || '')) { m.bank = app.customer.bank; profileChanged = true; }
  if (profileChanged) saveDB();
  send(res, 200, { ok: true, number: app.number, application: app });
});
route('POST', '/api/lookup', async (req, res) => {
  const b = await readBody(req);
  const app = db.applications.find((a) => a.number === b.number && a.customer.phone === b.phone);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  // 状況確認にはサイン画像・振込写真を含めない（サインは本人のマイページと管理画面でのみ、振込写真は管理画面でのみ表示）
  const pub = { ...app };
  delete pub.signature;
  delete pub.paymentPhotos;
  send(res, 200, { ok: true, application: pub });
});
route('POST', '/api/member/applications/:id/respond', async (req, res, p) => {
  const s = getSession(req, 'member');
  if (!s) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  const app = db.applications.find((a) => a.id === p.id && a.memberId === s.ownerId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ応答できます' });
  const b = await readBody(req);
  if (b.action === 'accept') {
    // 承諾は手書きサインが必須。サイン画像を保存し、承諾日時とともに「成立・振込待ち」へ進める（ここから振込手続き開始）
    const m2 = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.signature || '');
    if (!m2) return send(res, 400, { ok: false, error: '承諾にはサインが必要です。サイン欄にサインを描いてから承諾してください' });
    const ext = m2[1] === 'jpeg' ? 'jpg' : 'png';
    const fname = `sign-${app.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.from(m2[2], 'base64'));
    deleteUploadFile(app.signature);
    app.signature = '/uploads/' + fname;
    app.acceptedAt = new Date().toISOString();
    app.status = '成立・振込待ち';
  } else {
    app.status = '辞退（返送）';
  }
  saveDB();
  send(res, 200, { ok: true, application: app });
});

/* ---- 店舗管理 API ---- */
route('GET', '/api/admin/state', async (req, res) => {
  // 2段階認証が有効かどうかだけを返す（コード等の機密は含めない）
  send(res, 200, { ok: true, passwordSet: !!db.settings.adminPassHash, mailAuthEnabled: !!db.settings.mailAuthEnabled });
});
route('POST', '/api/admin/setup', async (req, res) => {
  if (db.settings.adminPassHash) return send(res, 400, { ok: false, error: 'パスワードは設定済みです' });
  const b = await readBody(req);
  if (!b.password || String(b.password).length < 4) return send(res, 400, { ok: false, error: '4文字以上のパスワードを設定してください' });
  db.settings.adminPassHash = hashPassword(b.password); saveDB();
  send(res, 200, { ok: true, token: createSession('admin', 'admin') });
});
route('POST', '/api/admin/login', async (req, res) => {
  const b = await readBody(req);
  if (!verifyPassword(b.password || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: 'パスワードが違います' });
  // 2段階認証が有効な場合はセッションを即発行せず、管理用メールへコードを送って仮トークン＋コード入力へ進む
  if (db.settings.mailAuthEnabled) {
    if (!db.settings.adminEmail) return send(res, 500, { ok: false, error: '管理用メールアドレスが未設定のため、2段階認証コードを送信できません' });
    if (!mailConfigured()) return send(res, 500, { ok: false, error: 'メール送信が未設定のため、2段階認証コードを送信できません' });
    const pendingToken = createPendingToken('admin-pending', 'admin');
    try {
      await issueMailCode('admin-login', 'admin', db.settings.adminEmail, '管理ログイン');
      // 再送間隔内の再ログインでも、先に送ったコードがそのまま使えるためコード入力へ進める
      return send(res, 200, { ok: true, codeRequired: true, pendingToken, maskedEmail: maskEmail(db.settings.adminEmail) });
    } catch (e) {
      db.sessions = db.sessions.filter((s) => s.tokenHash !== sha256(pendingToken));
      saveDB();
      return send(res, 500, { ok: false, error: 'コードの送信に失敗しました' });
    }
  }
  send(res, 200, { ok: true, token: createSession('admin', 'admin') });
});
/* 2段階認証のコード確認：仮トークン＋メールに届いた6桁コードが正しければ通常の管理セッションを発行 */
route('POST', '/api/admin/login/verify', async (req, res) => {
  const b = await readBody(req);
  const s = getPendingSession(b.pendingToken, 'admin-pending');
  if (!s) return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' });
  if (!verifyMailCode('admin-login', 'admin', b.code)) {
    return send(res, 401, { ok: false, error: 'コードが違います' });
  }
  db.sessions = db.sessions.filter((x) => x !== s);
  send(res, 200, { ok: true, token: createSession('admin', 'admin') });
});
/* 2段階認証コードの再送（60秒間隔） */
route('POST', '/api/admin/login/resend', async (req, res) => {
  const b = await readBody(req);
  const s = getPendingSession(b.pendingToken, 'admin-pending');
  if (!s) return send(res, 401, { ok: false, error: '認証の有効期限が切れました。もう一度ログインしてください' });
  try {
    const r = await issueMailCode('admin-login', 'admin', db.settings.adminEmail, '管理ログイン');
    if (r.error) return send(res, 429, { ok: false, error: r.error, retryAfterSec: r.retryAfterSec });
    send(res, 200, { ok: true, maskedEmail: r.maskedEmail });
  } catch (e) { send(res, 500, { ok: false, error: 'コードの送信に失敗しました' }); }
});
/* 管理用メールアドレスの設定：管理ログイン＋現在のパスワード確認が必須 */
route('POST', '/api/admin/mail-auth/set-email', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  const email = String(b.email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, error: 'メールアドレスの形式が正しくありません' });
  db.settings.adminEmail = email;
  saveDB();
  send(res, 200, { ok: true, adminEmail: email });
});
/* 2段階認証の有効化リクエスト：管理用メールへ確認コードを送る */
route('POST', '/api/admin/mail-auth/enable-request', async (req, res) => {
  if (!needAdmin(req, res)) return;
  if (db.settings.mailAuthEnabled) return send(res, 400, { ok: false, error: '2段階認証はすでに有効です' });
  if (!db.settings.adminEmail) return send(res, 400, { ok: false, error: '先に管理用メールアドレスを設定してください' });
  if (!mailConfigured()) return send(res, 400, { ok: false, error: 'メール送信が未設定のため有効化できません' });
  try {
    const r = await issueMailCode('admin-enable', 'admin', db.settings.adminEmail, '2段階認証の有効化');
    if (r.error) return send(res, 429, { ok: false, error: r.error, retryAfterSec: r.retryAfterSec });
    send(res, 200, { ok: true, maskedEmail: r.maskedEmail });
  } catch (e) { send(res, 500, { ok: false, error: 'コードの送信に失敗しました' }); }
});
/* 2段階認証の有効化確定：メールに届いたコードで確認できたら有効化する */
route('POST', '/api/admin/mail-auth/enable-confirm', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyMailCode('admin-enable', 'admin', b.code)) return send(res, 401, { ok: false, error: 'コードが違います。メールに届いたコードを確認してください' });
  db.settings.mailAuthEnabled = true;
  saveDB();
  send(res, 200, { ok: true });
});
/* 2段階認証の無効化：管理ログイン＋現在のパスワード確認が必須 */
route('POST', '/api/admin/mail-auth/disable', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  db.settings.mailAuthEnabled = false;
  clearMailCodes('admin-login', 'admin');
  clearMailCodes('admin-enable', 'admin');
  saveDB();
  send(res, 200, { ok: true });
});
/* パスワード変更：管理ログイン＋現在のパスワード再確認が必須 */
route('POST', '/api/admin/change-password', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  if (!b.newPassword || String(b.newPassword).length < 4) return send(res, 400, { ok: false, error: '新しいパスワードは4文字以上で設定してください' });
  db.settings.adminPassHash = hashPassword(b.newPassword); saveDB();
  send(res, 200, { ok: true });
});
/* 譲渡用リセット：管理ログイン＋現在のパスワード再入力でのみ実行可能。
   管理パスワードと店舗情報を初期化し、買い手が初回設定できる状態に戻す。
   wipeData=true の場合はカード・申込・会員・アップロード画像も全消去する。 */
route('POST', '/api/admin/transfer-reset', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  const wipe = b.wipeData === true;
  db.settings.adminPassHash = null;
  // 2段階認証設定と管理用メールアドレスも初期化する（買い手が一から設定できるように）
  db.settings.mailAuthEnabled = false;
  db.settings.adminEmail = '';
  db.mailCodes = [];
  db.settings.shopName = 'カードショップ';
  db.settings.address = ''; db.settings.hours = ''; db.settings.permitNumber = ''; db.settings.shippingAddress = '';
  // 会員の2段階認証設定も無効化する（データ保持モードでも、買い手・会員が一から設定し直せるように）
  for (const m of db.members) { m.mailAuthEnabled = false; }
  db.sessions = db.sessions.filter((s) => s.kind !== 'member-pending');
  if (wipe) {
    db.cards = []; db.applications = []; db.members = [];
    db.rankTiers = JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS));
    db.settings.appSeq = 0;
    db.sessions = [];
    for (const f of fs.readdirSync(UPLOAD_DIR)) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} }
  } else {
    db.sessions = db.sessions.filter((s) => s.kind !== 'admin' && s.kind !== 'admin-pending');
  }
  saveNow();
  send(res, 200, { ok: true, wiped: wipe });
});
function needAdmin(req, res) {
  if (!getSession(req, 'admin')) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return false; }
  return true;
}
route('GET', '/api/admin/overview', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, {
    ok: true,
    cards: db.cards.map(publicCard),
    applications: [...db.applications].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((a) => ({ ...a, memberRank: a.memberId ? rankFor(a.memberId).tier.name : null })),
    members: db.members.map((m) => {
      const st = memberStats(m.id);
      return {
        id: m.id, name: m.name, email: m.email, phone: m.phone, address: m.address || '', bank: m.bank || '', createdAt: m.createdAt || '',
        rank: rankFor(m.id),
        appCount: db.applications.filter((a) => a.memberId === m.id).length,
        paidCount: st.count, totalAmount: st.amount,
        mailAuthEnabled: !!m.mailAuthEnabled,
      };
    }),
    settings: { shopName: db.settings.shopName, address: db.settings.address, hours: db.settings.hours, permitNumber: db.settings.permitNumber, shippingAddress: db.settings.shippingAddress, adminEmail: db.settings.adminEmail || '' },
    mailAuthEnabled: !!db.settings.mailAuthEnabled,
    mailConfigured: mailConfigured(),
    rankTiers: db.rankTiers, badges: BADGES, statuses: STATUSES,
  });
});
route('POST', '/api/admin/cards', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!b.name) return send(res, 400, { ok: false, error: 'カード名が必要です' });
  const card = {
    id: uid(), name: b.name, category: b.category || '', storePrice: yen(b.storePrice), mailPrice: yen(b.mailPrice),
    bonusPercent: yen(b.bonusPercent), badge: BADGES.includes(b.badge) ? b.badge : '', limitQuantity: Math.max(0, parseInt(b.limitQuantity, 10) || 0),
    active: b.active !== false, image: imageUrlOrEmpty(b.image),
  };
  db.cards.push(card); saveDB();
  send(res, 200, { ok: true, card: publicCard(card) });
});
route('PUT', '/api/admin/cards/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  const b = await readBody(req);
  if (b.name !== undefined) card.name = b.name;
  if (b.category !== undefined) card.category = b.category;
  if (b.storePrice !== undefined) card.storePrice = yen(b.storePrice);
  if (b.mailPrice !== undefined) card.mailPrice = yen(b.mailPrice);
  if (b.bonusPercent !== undefined) card.bonusPercent = yen(b.bonusPercent);
  if (b.badge !== undefined) card.badge = BADGES.includes(b.badge) ? b.badge : '';
  if (b.limitQuantity !== undefined) card.limitQuantity = Math.max(0, parseInt(b.limitQuantity, 10) || 0);
  if (b.active !== undefined) card.active = !!b.active;
  if (b.image !== undefined) { const v = imageUrlOrEmpty(b.image); if (card.image && card.image !== v) deleteUploadFile(card.image); card.image = v; }
  saveDB();
  send(res, 200, { ok: true, card: publicCard(card) });
});
route('DELETE', '/api/admin/cards/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (card) deleteUploadFile(card.image);
  db.cards = db.cards.filter((c) => c.id !== p.id); saveDB();
  send(res, 200, { ok: true });
});
/* カード画像のアップロード（査定写真と同じ base64 方式） */
route('POST', '/api/admin/cards/:id/image', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  const b = await readBody(req);
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.data || '');
  if (!m) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です' });
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `card-${card.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.from(m[2], 'base64'));
  deleteUploadFile(card.image);
  card.image = '/uploads/' + fname;
  saveDB();
  send(res, 200, { ok: true, url: card.image, card: publicCard(card) });
});
route('DELETE', '/api/admin/cards/:id/image', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  deleteUploadFile(card.image);
  card.image = '';
  saveDB();
  send(res, 200, { ok: true, card: publicCard(card) });
});
route('POST', '/api/admin/applications/:id/status', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  if (!STATUSES.includes(b.status)) return send(res, 400, { ok: false, error: '不正なステータスです' });
  // 支払い完了へは通常のステータス変更からは進めない（振込写真なしの完了を防ぐため、専用操作からのみ）
  if (b.status === '支払い完了') return send(res, 400, { ok: false, error: '支払い完了は「振込待ち一覧」から振込写真を添付して完了してください' });
  if (b.status === '査定額提示済み' && app.totalAmount == null) return send(res, 400, { ok: false, error: '先に査定を入力してください' });
  app.status = b.status; saveDB();
  send(res, 200, { ok: true, application: app });
});
/* 振込完了：振込証跡写真（必須・最大6枚）と振込完了日時・振込金額メモを保存して「支払い完了」にする専用操作 */
route('POST', '/api/admin/applications/:id/complete-payment', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!['成立・振込待ち', '振込手続き中', '承諾済み'].includes(app.status)) return send(res, 400, { ok: false, error: '振込待ちの申込のみ振込完了にできます' });
  const b = await readBody(req);
  const photos = Array.isArray(b.photos) ? b.photos.map(imageUrlOrEmpty).filter(Boolean).slice(0, 6) : [];
  if (!photos.length) return send(res, 400, { ok: false, error: '振込完了には振込明細などの写真が必須です' });
  app.paymentPhotos = photos;
  app.paidAt = new Date().toISOString();
  if (b.amount !== undefined && b.amount !== '' && b.amount !== null) app.paymentAmountMemo = yen(b.amount);
  app.status = '支払い完了';
  saveDB();
  send(res, 200, { ok: true, application: app });
});
route('POST', '/api/admin/applications/:id/photo', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.data || '');
  if (!m) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です' });
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `${app.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.from(m[2], 'base64'));
  send(res, 200, { ok: true, url: '/uploads/' + fname });
});
route('POST', '/api/admin/applications/:id/assessment', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  if (!Array.isArray(b.items) || b.items.length !== app.assessmentItems.length) return send(res, 400, { ok: false, error: '査定明細の件数が一致しません（1枚ごとに必要です）' });
  let total = 0;
  app.assessmentItems = b.items.map((it, i) => {
    const grade = ['A', 'B', 'C', 'D'].includes(it.grade) ? it.grade : '';
    const price = it.price === null || it.price === '' || it.price === undefined ? null : yen(it.price);
    if (price) total += price;
    return { ...app.assessmentItems[i], grade, price, note: it.note || '', photos: Array.isArray(it.photos) ? it.photos.slice(0, 6) : [] };
  });
  app.totalAmount = total;
  app.status = '査定額提示済み';
  saveDB();
  send(res, 200, { ok: true, application: app });
});
route('PUT', '/api/admin/settings', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  for (const k of ['shopName', 'address', 'hours', 'permitNumber', 'shippingAddress']) if (b[k] !== undefined) db.settings[k] = b[k];
  saveDB();
  send(res, 200, { ok: true });
});
route('PUT', '/api/admin/rank-tiers', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!Array.isArray(b.tiers) || !b.tiers.length) return send(res, 400, { ok: false, error: 'ランク設定が必要です' });
  db.rankTiers = b.tiers.map((t, i) => ({
    id: t.id || ('tier' + i), name: t.name || ('ランク' + (i + 1)),
    minCount: Math.max(0, parseInt(t.minCount, 10) || 0), minAmount: Math.max(0, parseInt(t.minAmount, 10) || 0),
    bonusPercent: yen(t.bonusPercent), perks: t.perks || '',
  }));
  saveDB();
  send(res, 200, { ok: true, rankTiers: db.rankTiers });
});

/* ---- 静的配信・アップロード ---- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) { const params = {}; r.keys.forEach((k, i) => { params[k] = m[i + 1]; }); await r.handler(req, res, params); return; }
    }
    if (pathname.startsWith('/uploads/')) {
      const f = path.join(UPLOAD_DIR, path.basename(pathname));
      if (fs.existsSync(f)) { res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res); return; }
      return send(res, 404, { ok: false, error: 'not found' });
    }
    let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const f = path.join(PUBLIC_DIR, rel);
    if (f.startsWith(PUBLIC_DIR) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res); return;
    }
    // SPA フォールバック
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(PUBLIC_DIR, 'index.html')).pipe(res);
  } catch (e) {
    send(res, 500, { ok: false, error: String(e && e.message || e) });
  }
});
server.listen(PORT, () => console.log(`buyback site listening on ${PORT}, data: ${DATA_DIR}`));
process.on('SIGTERM', () => { saveNow(); process.exit(0); });
