'use strict';
/* トレカ買取申込サイト (standalone) — Node 標準ライブラリのみで動作する。
   2段階認証（メールコード方式）は廃止済み。ログインはパスワードのみ。 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
/* 本人確認書類の画像は公開URL（/uploads/）では配信せず、専用ディレクトリに保管して
   管理者認証付きエンドポイント経由でのみ返す（個人番号等の機微情報を含むため） */
const ID_DOC_DIR = path.join(DATA_DIR, 'id-docs');
fs.mkdirSync(ID_DOC_DIR, { recursive: true });
const ID_DOC_TYPES = ['運転免許証', 'マイナンバーカード', 'パスポート', 'その他'];
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

/* 会員ランクは 2〜10 段階まで店舗が自由に増減できる。先頭が基本ランク
   （条件 0件／¥0・買取アップ率 0% 固定で削除不可）。新規インストール・複製・
   譲渡リセット（全消去）時の初期値は下の5段階。既存DBに保存済みのランクは
   そのまま保持し、初期値で上書き・追加・改名はしない */
const RANK_TIER_MIN = 2;
const RANK_TIER_MAX = 10;
const RANK_MIN_COUNT_MAX = 100000;
const RANK_MIN_AMOUNT_MAX = 1000000000;
const RANK_BONUS_MAX = 100;
const DEFAULT_RANK_TIERS = [
  { id: 'regular', name: 'ノーマル', minCount: 0, minAmount: 0, bonusPercent: 0, perks: '通常買取', icon: '' },
  { id: 'bronze', name: 'ブロンズ', minCount: 3, minAmount: 30000, bonusPercent: 3, perks: '買取金額 +3%', icon: '' },
  { id: 'silver', name: 'シルバー', minCount: 10, minAmount: 150000, bonusPercent: 5, perks: '買取金額 +5%', icon: '' },
  { id: 'gold', name: 'ゴールド', minCount: 25, minAmount: 500000, bonusPercent: 10, perks: '買取金額 +10%', icon: '' },
  { id: 'secret', name: 'シークレット', minCount: 50, minAmount: 1000000, bonusPercent: 15, perks: '買取金額 +15%', icon: '' },
];
/* 保存済みランク設定の正規化：旧データ（icon無し）・不正値を安全な形にそろえる。
   保存済みリストが 2〜10 件の配列なら、件数・ID・名前・条件・アップ率・特典・
   アイコンをそのまま保持する（デフォルトを位置＝indexで補完しない。5件目以降や
   独自ランクが初期値に化けないため）。欠けた項目だけ中立な値（ランクN・0・空文字）
   で補い、重複IDは後ろのものに連番を付けて一意にする。
   リスト自体が無い／配列でない／件数が範囲外のときだけ初期値5段階に戻す。
   icon は /uploads/ の画像URLのみ有効で、それ以外は ''（未設定＝ランク名のみ表示） */
function normalizeRankTiers(input) {
  if (!Array.isArray(input) || input.length < RANK_TIER_MIN || input.length > RANK_TIER_MAX) {
    return JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS));
  }
  const usedIds = new Set();
  return input.map((t, i) => {
    const src = (t && typeof t === 'object') ? t : {};
    let id = (typeof src.id === 'string' && src.id.trim()) ? src.id.trim() : ('tier' + (i + 1));
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(id + '-' + n)) n++;
      id = id + '-' + n;
    }
    usedIds.add(id);
    const bonus = Number(src.bonusPercent);
    return {
      id,
      name: (typeof src.name === 'string' && src.name.trim()) ? src.name.trim().slice(0, 20) : ('ランク' + (i + 1)),
      minCount: Math.min(RANK_MIN_COUNT_MAX, Math.max(0, parseInt(src.minCount, 10) || 0)),
      minAmount: Math.min(RANK_MIN_AMOUNT_MAX, Math.max(0, parseInt(src.minAmount, 10) || 0)),
      bonusPercent: Number.isFinite(bonus) ? Math.min(RANK_BONUS_MAX, Math.max(0, bonus)) : 0,
      perks: typeof src.perks === 'string' ? src.perks.slice(0, 200) : '',
      icon: (typeof src.icon === 'string' && src.icon.startsWith('/uploads/')) ? src.icon : '',
    };
  });
}
function rankTiersView() { return normalizeRankTiers(db.rankTiers); }
const BADGES = ['店頭買取限定', '郵送買取限定', '強化買取中', '期間限定', '新着'];
/* 買取の種類（価格区分）：カード1件が種類ごとの店頭／郵送価格を持ち、価格が未設定（null）の種類は受付なし。
   raw（素体）は storePrice/mailPrice（数値）を使い、それ以外の種類は専用フィールドで未設定=null とする。
   bulkStoreField/bulkMailField は一括登録APIで受け取る項目名（PSA10だけ旧来の psaStorePrice/psaMailPrice） */
const KINDS = [
  { key: 'raw', label: '素体', storeField: 'storePrice', mailField: 'mailPrice', bulkStoreField: 'storePrice', bulkMailField: 'mailPrice' },
  { key: 'psa10', label: 'PSA10', storeField: 'psaStorePrice', mailField: 'psaMailPrice', bulkStoreField: 'psaStorePrice', bulkMailField: 'psaMailPrice' },
  { key: 'psa9', label: 'PSA9', storeField: 'psa9StorePrice', mailField: 'psa9MailPrice', bulkStoreField: 'psa9StorePrice', bulkMailField: 'psa9MailPrice' },
  { key: 'psa8', label: 'PSA8以下', storeField: 'psa8StorePrice', mailField: 'psa8MailPrice', bulkStoreField: 'psa8StorePrice', bulkMailField: 'psa8MailPrice' },
  { key: 'box', label: 'BOX', storeField: 'boxStorePrice', mailField: 'boxMailPrice', bulkStoreField: 'boxStorePrice', bulkMailField: 'boxMailPrice' },
  { key: 'pack', label: 'パック', storeField: 'packStorePrice', mailField: 'packMailPrice', bulkStoreField: 'packStorePrice', bulkMailField: 'packMailPrice' },
  { key: 'sealed', label: '未開封', storeField: 'sealedStorePrice', mailField: 'sealedMailPrice', bulkStoreField: 'sealedStorePrice', bulkMailField: 'sealedMailPrice' },
];
const KIND_KEYS = KINDS.map((k) => k.key);
/* 素体以外の種類別価格フィールド一覧（マイグレーション・登録・編集で共通に使う） */
const KIND_PRICE_FIELDS = KINDS.filter((k) => k.key !== 'raw').flatMap((k) => [k.storeField, k.mailField]);
function kindDef(key) { return KINDS.find((k) => k.key === key) || KINDS[0]; }
/* 種類×方法の掲載価格。素体は常に数値、それ以外の未設定は null（受付なし）を返す */
function kindPrice(card, kind, method) {
  const d = kindDef(kind);
  const v = method === 'store' ? card[d.storeField] : card[d.mailField];
  return d.key === 'raw' ? yen(v) : (v == null ? null : yen(v));
}
const STATUSES = ['受付済み', '査定中', '査定額提示済み', '承諾済み', '成立・振込待ち', '振込手続き中', '支払い完了', '辞退（返送）', 'キャンセル', '返送済み'];
const INQUIRY_STATUSES = ['未対応', '対応中', '完了'];
/* お問い合わせ／店舗発信メッセージの文字数上限（件名・本文）。
   お客様発・店舗発・返信のすべてに同じ上限をかけ、巨大な投稿でDBが膨らむのを防ぐ */
const MESSAGE_SUBJECT_MAX = 100;
const MESSAGE_BODY_MAX = 2000;
const INACTIVE = ['辞退（返送）', 'キャンセル', '返送済み'];

/* 会員番号：M + 6桁ゼロ埋めの連番（例 M000001。999999 を超えたら桁が増える）。
   店頭で会員証バーコード（Code 128）を読み取って会員を特定するための番号であり、
   ログイン認証には絶対に使わない（番号だけでは本人確認にならない）。
   発行済み番号は退会後も再利用しない（settings.memberSeq は減らさない）。 */
function formatMemberNumber(seq) { return 'M' + String(seq).padStart(6, '0'); }
/* 保存済み会員番号が正規形式（M000001 形式）かどうかを判定し、連番を返す。不正なら null */
function parseMemberNumber(v) {
  if (typeof v !== 'string') return null;
  const m = /^M(\d{6,})$/.exec(v);
  if (!m) return null;
  const seq = parseInt(m[1], 10);
  if (!seq || formatMemberNumber(seq) !== v) return null;
  return seq;
}
/* 店舗側の入力（バーコード読み取り・手入力）を正規形式にそろえる。
   小文字・ハイフン・空白・Mなしの数字（000001 / 1）も受け付ける。不正なら null */
function normalizeMemberNumberInput(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase().replace(/[\s-]/g, '');
  const m = /^M?(\d+)$/.exec(s);
  if (!m) return null;
  const seq = parseInt(m[1], 10);
  if (!seq) return null;
  return formatMemberNumber(seq);
}
/* 次の会員番号を発行する。既存会員（退会済み含む）と重ならない番号まで進める */
function nextMemberNumber() {
  if (!Number.isInteger(db.settings.memberSeq) || db.settings.memberSeq < 0) db.settings.memberSeq = 0;
  let candidate;
  do {
    db.settings.memberSeq += 1;
    candidate = formatMemberNumber(db.settings.memberSeq);
  } while (db.members.some((m) => m.memberNumber === candidate));
  return candidate;
}

/* 商品（カード）バーコード番号：C + 6桁ゼロ埋め連番 + チェックデジット1桁（例 C0000019）。
   会員番号（M始まり）と先頭文字で区別でき、読み取り時に会員／商品へ振り分けられる。
   チェックデジットは連番の各桁に右端から 1,3,1,3… を掛けた合計から求める（手入力ミスの検出用）。
   発行後は固定し、再発行はしない（印刷済みラベルと食い違わないため）。お客様画面・公開APIには出さない */
function cardBarcodeCheckDigit(seqDigits) {
  let sum = 0;
  const s = String(seqDigits);
  for (let i = 0; i < s.length; i++) {
    const digit = Number(s[s.length - 1 - i]);
    sum += digit * (i % 2 === 0 ? 1 : 3);
  }
  return String((10 - (sum % 10)) % 10);
}
function formatCardBarcodeNumber(seq) {
  const digits = String(seq).padStart(6, '0');
  return 'C' + digits + cardBarcodeCheckDigit(digits);
}
/* 保存済み商品バーコード番号が正規形式かどうかを判定し、連番を返す。不正なら null */
function parseCardBarcodeNumber(v) {
  if (typeof v !== 'string') return null;
  const m = /^C(\d{6,})(\d)$/.exec(v);
  if (!m) return null;
  const seq = parseInt(m[1], 10);
  if (!seq || formatCardBarcodeNumber(seq) !== v) return null;
  return seq;
}
/* 店舗側の入力を正規形式にそろえる。チェックデジット付き（C0000019）のほか、
   連番だけ（C000001）でも受け付ける。チェックデジットが合わない場合は 'check' を返す */
function normalizeCardBarcodeInput(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase().replace(/[\s-]/g, '');
  const m = /^C(\d+)$/.exec(s);
  if (!m) return null;
  const digits = m[1];
  if (digits.length <= 6) {
    const seq = parseInt(digits, 10);
    return seq ? formatCardBarcodeNumber(seq) : null;
  }
  const seq = parseInt(digits.slice(0, -1), 10);
  if (!seq) return null;
  const full = formatCardBarcodeNumber(seq);
  return full === 'C' + digits ? full : 'check';
}
/* 次の商品バーコード番号を発行する。既存カードと重ならない番号まで進める */
function nextCardBarcodeNumber() {
  if (!Number.isInteger(db.settings.cardBarcodeSeq) || db.settings.cardBarcodeSeq < 0) db.settings.cardBarcodeSeq = 0;
  let candidate;
  do {
    db.settings.cardBarcodeSeq += 1;
    candidate = formatCardBarcodeNumber(db.settings.cardBarcodeSeq);
  } while (db.cards.some((c) => c.barcodeNumber === candidate));
  return candidate;
}

/* エーワン72295ラベル調整（上下・左右ずらしmm／印刷開始位置1〜95）。
   店舗管理専用設定。公開API・お客様画面には出さない */
function normalizeLabel72295(v) {
  const o = (v && typeof v === 'object') ? v : {};
  const off = (x) => { const n = Number(x); return Number.isFinite(n) ? Math.max(-10, Math.min(10, Math.round(n * 10) / 10)) : 0; };
  const st = parseInt(o.start, 10);
  return { offsetX: off(o.offsetX), offsetY: off(o.offsetY), start: Number.isInteger(st) ? Math.min(95, Math.max(1, st)) : 1 };
}
function defaultDB() {
  return {
    settings: {
      shopName: 'カードショップ', shopIcon: '', headerDisplay: 'logo', /* ヘッダー表示 logo/logoName/name、初期値ロゴのみ */ taxMode: 'incl', address: '', hours: '', permitNumber: '', shippingAddress: '',
      adminPassHash: null, appSeq: 0, inquirySeq: 0, memberSeq: 0, cardBarcodeSeq: 0,
      adminEmail: '', mailAuthEnabled: false,
      // Star CloudPRNT（レシート／ラベルプリンター連携）。トークンは店舗管理だけに表示し、公開APIには絶対に含めない
      cloudPrnt: {
        receipt: { enabled: false, token: '', lastPollAt: null, mac: '', model: '', statusCode: '' },
        label: { enabled: false, token: '', lastPollAt: null, mac: '', model: '', statusCode: '' },
      },
      printJobSeq: 0,
      link: { peerUrl: '', secret: '', inventoryEnabled: false, memberEnabled: false, markupPercent: 130, buybackPointsEnabled: false, buybackPointEarnAmount: 100, buybackPointEarnPoints: 1, lastSyncAt: null, lastError: '', peerName: '' }, // 販売サイト連携（初期値は無効・未設定）
       label72295: { offsetX: 0, offsetY: 0, start: 1}, // エーワン72295ラベル調整（ずらしmm・開始位置）
 email: null, // メール通知（Resend）設定。normalizeEmailSettings で補完する（APIキーはサーバー側のみ）
 emailVerifyOnRegister: true, // 会員登録時のメール認証（初期値ON。Resend未設定・無効の間は自動バイパス）
 rankingEnabled: true, // お客様向けランキング表示（初期値ON。OFFでメニュー・ページ・APIを隠す）
    },
    rankTiers: JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS)),
    cards: [], applications: [], members: [], sessions: [], mailCodes: [], inquiries: [], notices: [], printJobs: [],
    favorites: [], // 会員のいいね（お気に入り）: [{memberId, cardId, createdAt}]。ゲストのいいねは端末内（localStorage）のみでサーバーには保存しない
    pointLedger: [], linkOutbox: [], linkInboxIds: [], linkSentIds: [], linkActivity: [], linkStockMirror: [], linkSsoTokens: [], // 会員統合SSOのワンタイムトークン（ハッシュのみ・60秒）
    labelHistory: [], // ラベル印刷記録の変更履歴（「一つ戻る」用・直近20件。店舗管理のみ）
 emailLog: [], // メール通知の送信ログ（直近20件。店舗管理のみ）
 pendingRegistrations: [], // 会員登録の仮登録（認証コード待ち。パスワードはハッシュのみ・30分で失効）
  };
}
let db;
function loadDB() {
  // DBファイルが壊れていても初期化で上書きしない。まずバックアップ（db.json.bak）からの
  // 復旧を試み、それも駄目なら壊れたファイルを退避してから初期状態で起動する。
  // 以前は読み込み失敗時に defaultDB をそのまま保存していたため、ファイル破損が
  // 全データ（会員・セッション・カード・管理パスワード）の消失につながっていた。
  let loaded = null;
  try { loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch (e) {
    console.error('DB読み込みに失敗しました。バックアップからの復旧を試みます:', e.message);
    try { loaded = JSON.parse(fs.readFileSync(DB_FILE + '.bak', 'utf8')); console.error('バックアップからDBを復旧しました'); }
    catch { loaded = null; }
    if (!loaded) {
      try { if (fs.existsSync(DB_FILE)) fs.renameSync(DB_FILE, DB_FILE + '.corrupt-' + Date.now()); } catch {}
    }
  }
  if (!loaded) { db = defaultDB(); saveDB(); return; }
  db = loaded;
  try {
    // 旧データに無い設定項目（2段階認証など）をデフォルトで補完する
    db.settings = Object.assign(defaultDB().settings, db.settings);
    ensureLink();
    // 店舗アイコンは後から追加した項目。旧データには無いので空文字（未設定＝店名のみ表示）で補完する
    if (typeof db.settings.shopIcon !== 'string' || (db.settings.shopIcon && !db.settings.shopIcon.startsWith('/uploads/'))) db.settings.shopIcon = '';
    // 価格表示（消費税込み／別）は後から追加した項目。旧データ・不正値はデフォルトの税込みにする
    if (!['incl', 'excl'].includes(db.settings.taxMode)) db.settings.taxMode = 'incl';
    db.settings.label72295 = normalizeLabel72295(db.settings.label72295);
    // 2段階認証は廃止したため、旧データで有効になっていても起動時に強制的に無効化し、
    // パスワードのみでログインできる状態に戻す（ロックアウト防止）。旧項目も除去する
    let migrated = false;
    if (db.settings.mailAuthEnabled) { db.settings.mailAuthEnabled = false; migrated = true; }
    if (db.settings.totpEnabled || db.settings.totpSecret || db.settings.totpPendingSecret) migrated = true;
    delete db.settings.totpSecret; delete db.settings.totpPendingSecret; delete db.settings.totpEnabled;
    if (typeof db.settings.adminEmail !== 'string') db.settings.adminEmail = '';
    // 発行済みの認証コードと、2段階認証用の仮セッションはすべて破棄する
    if (Array.isArray(db.mailCodes) && db.mailCodes.length) migrated = true;
    db.mailCodes = [];
    // 会員登録時のメール認証は後から追加した項目。旧データ・不正値は初期値（有効）にする。
    // Resend未設定・無効の間は自動バイパスされるため、既存サイトの登録は止まらない
    if (typeof db.settings.emailVerifyOnRegister !== 'boolean') db.settings.emailVerifyOnRegister = true;
    // ランキング表示は後から追加した項目。旧データ・不正値は初期値（表示する）にする
    if (typeof db.settings.rankingEnabled !== 'boolean') db.settings.rankingEnabled = true;
    // ヘッダー表示は後から追加した項目。旧データ・不正値は初期値（ロゴのみ）にする
    if (!['logo', 'logoName', 'name'].includes(db.settings.headerDisplay)) db.settings.headerDisplay = 'logo';
    ensurePendingRegistrations(); // 仮登録（認証コード待ち）の正規化・期限切れ破棄
    if (!Array.isArray(db.sessions)) db.sessions = [];
    const sessionsBefore = db.sessions.length;
    db.sessions = db.sessions.filter((s) => s.kind !== 'admin-pending' && s.kind !== 'member-pending');
    if (db.sessions.length !== sessionsBefore) migrated = true;
    // セッション有効期限（30日）：期限が無い旧セッションは作成時刻＋30日で補完し、期限切れは破棄する
    const nowMs = Date.now();
    for (const s of db.sessions) if (!s.expiresAt) { s.expiresAt = (s.createdAt || nowMs) + SESSION_TTL_MS; migrated = true; }
    const sessLenBefore = db.sessions.length;
    db.sessions = db.sessions.filter((s) => s.expiresAt > nowMs);
    if (db.sessions.length !== sessLenBefore) migrated = true;
    if (!Array.isArray(db.members)) db.members = [];
    for (const m of db.members) {
      // 会員側も同様に強制無効化し、旧項目を除去する
      if (m.mailAuthEnabled) { m.mailAuthEnabled = false; migrated = true; }
      if (m.totpEnabled || m.totpSecret || m.totpPendingSecret) migrated = true;
      delete m.totpSecret; delete m.totpPendingSecret; delete m.totpEnabled;
      // 住所・振込先は後から追加したプロフィール項目。旧データには無いので空文字で補完する
      if (typeof m.address !== 'string') m.address = '';
      if (typeof m.bank !== 'string') m.bank = '';
      // 項目別の口座情報と本人確認ステータスは後から追加した項目。旧データには無いのでデフォルトで補完する
      if (!m.bankDetail || typeof m.bankDetail !== 'object') { m.bankDetail = defaultBankDetail(); migrated = true; }
      else for (const k of ['name', 'branch', 'type', 'number', 'holder']) if (typeof m.bankDetail[k] !== 'string') m.bankDetail[k] = '';
      if (!m.idVerify || typeof m.idVerify !== 'object') { m.idVerify = defaultIdVerify(); migrated = true; }
      else {
        const dv = defaultIdVerify();
        for (const k of Object.keys(dv)) if (typeof m.idVerify[k] !== 'string') m.idVerify[k] = dv[k];
        if (!['none', 'pending', 'verified', 'rejected'].includes(m.idVerify.status)) m.idVerify.status = 'none';
      }
      if (typeof m.idImage !== 'string') m.idImage = '';
      // メール認証日時は後から追加した項目。既存会員は未認証表示（遡って認証は求めない）
      if (typeof m.emailVerifiedAt !== 'string') m.emailVerifiedAt = null;
      // ニックネーム（ランキング表示名・任意）とランキング非表示設定は後から追加した項目。
      // 旧会員は未設定（氏名マスク表示）・表示する（opt-outなし）で補完する
      if (typeof m.nickname !== 'string') m.nickname = '';
      if (typeof m.rankingOptOut !== 'boolean') m.rankingOptOut = false;
      // ランク実績の繰り越し（複製用リセット）は後から追加した項目。旧会員・不正値は0で補完する
      if (m.rankCarryCount !== rankCarryValue(m.rankCarryCount)) { m.rankCarryCount = rankCarryValue(m.rankCarryCount); migrated = true; }
      if (m.rankCarryAmount !== rankCarryValue(m.rankCarryAmount)) { m.rankCarryAmount = rankCarryValue(m.rankCarryAmount); migrated = true; }
    }
    // いいね（お気に入り）は後から追加したコレクション。旧データには無いので空で補完し、
    // 形の不正・重複・存在しない／退会済み会員の分は落とす。カードが消えた分はここでは落とさない
    // （複製用リセットの会員引き継ぎONではカード消去後も会員のいいねを保持する仕様のため。
    //  表示・件数集計では存在するカードの分だけが効く）
    if (!Array.isArray(db.favorites)) { db.favorites = []; migrated = true; }
    {
      const liveMemberIds = new Set(db.members.filter((m) => !m.withdrawn).map((m) => m.id));
      const seenFav = new Set();
      const beforeFav = db.favorites.length;
      db.favorites = db.favorites.filter((f) => {
        if (!f || typeof f.memberId !== 'string' || typeof f.cardId !== 'string' || !f.cardId) return false;
        if (!liveMemberIds.has(f.memberId)) return false;
        const key = f.memberId + '\u0000' + f.cardId;
        if (seenFav.has(key)) return false;
        seenFav.add(key);
        if (typeof f.createdAt !== 'string') f.createdAt = '';
        return true;
      });
      if (db.favorites.length !== beforeFav) migrated = true;
    }
    // 会員番号は後から追加した項目。旧会員には起動時に連番で補完する。
    // 正規形式で重複していない既存番号はそのまま保持し（再起動しても変わらない）、
    // 番号が無い・不正・重複している会員（退会済み含む）には、登録日時の古い順に
    // 既存の最大連番より後ろから新しい番号を割り当てる。memberSeq は発行済み最大値以上に保ち、
    // 退会した会員の番号が再利用されることはない
    if (!Number.isInteger(db.settings.memberSeq) || db.settings.memberSeq < 0) { db.settings.memberSeq = 0; migrated = true; }
    {
      const kept = new Set();
      let maxSeq = db.settings.memberSeq;
      for (const m of db.members) {
        const seq = parseMemberNumber(m.memberNumber);
        // 正規形式で、まだ他の会員が保持していない番号だけをそのまま残す。
        // 無い・不正形式・重複（後ろの会員）の場合は補完対象に戻す
        if (seq && !kept.has(m.memberNumber)) {
          kept.add(m.memberNumber);
          if (seq > maxSeq) maxSeq = seq;
        } else {
          if (m.memberNumber) migrated = true;
          m.memberNumber = '';
        }
      }
      if (db.settings.memberSeq < maxSeq) { db.settings.memberSeq = maxSeq; migrated = true; }
      const missing = db.members.filter((m) => !m.memberNumber)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      for (const m of missing) { m.memberNumber = nextMemberNumber(); migrated = true; }
    }
    // お知らせは後から追加したコレクション。旧データには無いので補完する
    if (!Array.isArray(db.notices)) { db.notices = []; migrated = true; }
    for (const n of db.notices) {
      if (typeof n.title !== 'string') n.title = '';
      if (typeof n.body !== 'string') n.body = '';
      if (typeof n.published !== 'boolean') n.published = !!n.published;
      if (typeof n.createdAt !== 'string') n.createdAt = '';
      if (typeof n.updatedAt !== 'string') n.updatedAt = n.createdAt;
    }
    // お問い合わせ（チケット）は後から追加したコレクション。旧データには無いので補完する
    if (!Array.isArray(db.inquiries)) { db.inquiries = []; migrated = true; }
    if (typeof db.settings.inquirySeq !== 'number') db.settings.inquirySeq = 0;
    for (const t of db.inquiries) {
      if (!INQUIRY_STATUSES.includes(t.status)) t.status = '未対応';
      if (!Array.isArray(t.messages)) t.messages = [];
      if (t.adminUnread === undefined) t.adminUnread = t.status === '未対応';
      if (t.customerUnread === undefined) t.customerUnread = false;
      // 店舗発信メッセージは後から追加した項目。旧スレッドは全てお客様発（customer）・
      // 申込紐付けなしとして補完し、既存のお問い合わせの見え方・動作は変えない
      if (!['customer', 'admin'].includes(t.origin)) { t.origin = 'customer'; migrated = true; }
      if (t.applicationId === undefined) { t.applicationId = null; migrated = true; }
      if (typeof t.applicationNumber !== 'string') { t.applicationNumber = ''; migrated = true; }
      if (typeof t.subject !== 'string') t.subject = '';
      if (typeof t.name !== 'string') t.name = '';
      if (typeof t.phone !== 'string') t.phone = '';
      if (typeof t.email !== 'string') t.email = '';
      if (typeof t.createdAt !== 'string') t.createdAt = '';
      if (typeof t.updatedAt !== 'string') t.updatedAt = t.createdAt;
      if (!Array.isArray(t.mergedNumbers)) { t.mergedNumbers = []; migrated = true; }
    }
    // 申込番号ごとのメッセージ統合：同じ申込に紐づくスレッド（お問い合わせ・店舗発信）が
    // 複数あれば1つにまとめ、会員宛ての一般メッセージ（申込紐付けなし・店舗発信）も
    // 会員ごとに1つにまとめる。起動のたびに実行しても結果が変わらない（冪等）
    if (mergeDuplicateThreads() > 0) migrated = true;
    // ラベル印刷記録の履歴（「一つ戻る」用）は後から追加した項目。旧データ・不正値は空にする
    if (!Array.isArray(db.labelHistory)) { db.labelHistory = []; migrated = true; }
    db.labelHistory = db.labelHistory.filter((h) => h && ['print', 'reset'].includes(h.type) && Array.isArray(h.items)).slice(-20);
    if (!Array.isArray(db.cards)) db.cards = [];
    for (const c of db.cards) {
      // 種類別価格（PSA10／PSA9／PSA8以下／BOX／パック／未開封）は後から追加した項目。旧データには無いので
      // 「未設定＝その種類は受付なし(null)」で補完する。既存の storePrice/mailPrice は素体価格、
      // 既存の psaStorePrice/psaMailPrice はPSA10価格としてそのまま引き継ぐ
      for (const f of KIND_PRICE_FIELDS) if (c[f] === undefined) { c[f] = null; migrated = true; }
      // カードごとの消費税区分（''=全体設定に従う／'incl'=税込み／'excl'=税別）は後から追加した項目。
      // 旧データ・不正値は ''（全体設定に従う＝従来どおり店舗全体の設定で扱う）で補完する
      if (!['', 'incl', 'excl'].includes(c.taxMode)) { c.taxMode = ''; migrated = true; }
      // ラベル印刷記録は後から追加した項目。旧カードは印刷履歴不明のため「未印刷」(null)で補完する
      if (c.labelPrintedAt !== null && typeof c.labelPrintedAt !== 'string') { c.labelPrintedAt = null; migrated = true; }
      if (c.labelPrintedPrice !== null && !(Number.isInteger(c.labelPrintedPrice) && c.labelPrintedPrice >= 0)) { c.labelPrintedPrice = null; migrated = true; }
      // 「新着」バッジの3日期限：旧カードは登録日時が無いため、移行時点を起点にして3日表示する
      if (c.badge === '新着' && !c.newBadgeAt) { c.newBadgeAt = new Date().toISOString(); migrated = true; }
    }
    // 商品バーコード番号は後から追加した項目。旧カードには起動時に連番で補完する。
    // 正規形式で重複していない既存番号はそのまま保持し（印刷済みラベルと食い違わない）、
    // 無い・不正・重複しているカードには既存の最大連番より後ろから割り当てる
    if (!Number.isInteger(db.settings.cardBarcodeSeq) || db.settings.cardBarcodeSeq < 0) { db.settings.cardBarcodeSeq = 0; migrated = true; }
    {
      const kept = new Set();
      let maxSeq = db.settings.cardBarcodeSeq;
      for (const c of db.cards) {
        const seq = parseCardBarcodeNumber(c.barcodeNumber);
        if (seq && !kept.has(c.barcodeNumber)) {
          kept.add(c.barcodeNumber);
          if (seq > maxSeq) maxSeq = seq;
        } else {
          if (c.barcodeNumber) migrated = true;
          c.barcodeNumber = '';
        }
      }
      if (db.settings.cardBarcodeSeq < maxSeq) { db.settings.cardBarcodeSeq = maxSeq; migrated = true; }
      for (const c of db.cards) if (!c.barcodeNumber) { c.barcodeNumber = nextCardBarcodeNumber(); migrated = true; }
    }
    if (!Array.isArray(db.applications)) db.applications = [];
    for (const a of db.applications) {
      // 受付経路は後から追加した項目（online=お客様のオンライン申込／admin-store=店舗が店頭で作成）。
      // 旧申込は全てオンライン申込だったため online で補完する
      if (!['online', 'admin-store'].includes(a.channel)) { a.channel = 'online'; migrated = true; }
      if (a.signature === undefined) a.signature = null;
      if (a.acceptedAt === undefined) a.acceptedAt = null;
      // 未成年フラグ（申込時に「18歳未満ですか？」で申告。保護者同意書の要確認表示用）。旧申込は false
      if (typeof a.minor !== 'boolean') { a.minor = false; migrated = true; }
      // 取引記録の印刷済み日時（管理画面の一括印刷で記録）。旧申込は未印刷
      if (a.recordPrintedAt === undefined) { a.recordPrintedAt = null; migrated = true; }
      if (!Array.isArray(a.paymentPhotos)) a.paymentPhotos = [];
      if (a.paidAt === undefined) a.paidAt = null;
      if (a.paymentAmountMemo === undefined) a.paymentAmountMemo = null;
      if (a.paidAmount === undefined) a.paidAmount = null;
      // ランク買取アップ率のスナップショットは後から追加した項目。旧申込は 0% として
      // 扱い、過去の査定・支払い額を遡って変えない（査定を保存し直した申込から適用）
      if (typeof a.rankBonusPercent !== 'number' || !Number.isFinite(a.rankBonusPercent)) { a.rankBonusPercent = 0; migrated = true; }
      if (a.rankTierId === undefined) { a.rankTierId = null; migrated = true; }
      if (typeof a.rankTierName !== 'string') { a.rankTierName = ''; migrated = true; }
      // 消費税の記録は後から追加した項目。旧申込は税込み・税額0として扱い、金額は変えない。
      // カードごとの税区分導入後の申込は taxMode='mixed'（税別と税込が混在）もあり得る。
      // 明細（items）に税区分スナップショットが無い旧申込は、申込全体の taxMode で従来どおり計算する
      if (!['incl', 'excl', 'mixed'].includes(a.taxMode)) a.taxMode = 'incl';
      if (a.taxAmount === undefined) a.taxAmount = 0;
      if (typeof a.taxableBase !== 'number') {
        // 課税対象額（税別カード分の査定合計・返送分を除く）のスナップショットを補完する。
        // 明細スナップショットが無い旧申込は全体の taxMode（excl なら全額課税）で求める
        const items = Array.isArray(a.items) ? a.items : [];
        const rows = Array.isArray(a.assessmentItems) ? a.assessmentItems : [];
        a.taxableBase = rows.length
          ? rows.reduce((sum, x) => {
              if (x.returnStatus) return sum;
              const it = items[x.itemIndex];
              const mode = (it && (it.taxMode === 'incl' || it.taxMode === 'excl')) ? it.taxMode : a.taxMode;
              return sum + (mode === 'excl' ? (Number(x.price) || 0) : 0);
            }, 0)
          : (a.taxMode === 'excl' ? (Number(a.totalAmount) || 0) : 0);
      }
      if (!Array.isArray(a.assessmentItems)) a.assessmentItems = [];
      // 明細ごとの返送ステータス（null=買取対象 / 返送待ち / 返送済み）を補完する。
      // 旧データで辞退・返送済みの申込は、全明細が返送対象だったものとして扱う
      for (const x of a.assessmentItems) {
        if (x.returnStatus === undefined) {
          x.returnStatus = a.status === '返送済み' ? '返送済み' : (a.status === '辞退（返送）' ? '返送待ち' : null);
          migrated = true;
        }
      }
    }
    // ランクアイコンは後から追加した項目。旧データは icon='' で補完し、表示は従来どおり
    {
      const before = JSON.stringify(db.rankTiers);
      db.rankTiers = normalizeRankTiers(db.rankTiers);
      if (JSON.stringify(db.rankTiers) !== before) migrated = true;
    }
    if (migrated) saveDB();
  } catch (e) {
    // マイグレーションで失敗しても、読み込めたデータ自体は保持して起動する（初期化しない）
    console.error('DBマイグレーションでエラーが発生しました（データは保持します）:', e);
  }
}
/* セッションの有効期限：ログイン状態は30日間維持される */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let saveTimer = null;
/* DBの書き込みは必ず「一時ファイル→リネーム」の原子的書き込みで行い、
   直近の正常な内容を db.json.bak にも残す（書き込み中断でファイルが壊れても復旧できるように）。
   以前の saveNow は DB_FILE へ直接書いていたため、デプロイ停止と重なるとファイルが
   途中で切れ、次回起動時の読み込み失敗→全データ初期化につながるおそれがあった */
function writeDBFile() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, DB_FILE);
  try { fs.copyFileSync(DB_FILE, DB_FILE + '.bak'); } catch {}
}
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { writeDBFile(); } catch (e) { console.error('DB保存に失敗しました:', e); } }, 30);
}
function saveNow() { clearTimeout(saveTimer); saveTimer = null; writeDBFile(); }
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
  const now = Date.now();
  db.sessions.push({ tokenHash: sha256(token), kind, ownerId, createdAt: now, expiresAt: now + SESSION_TTL_MS });
  saveDB();
  return token;
}
function getSession(req, kind) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const s = db.sessions.find((x) => x.tokenHash === sha256(token) && x.kind === kind);
  if (!s) return null;
  // 有効期限（30日）を過ぎたセッションは無効。期限が無い旧セッションは作成時刻＋30日で判定する
  const exp = s.expiresAt || ((s.createdAt || 0) + SESSION_TTL_MS);
  if (exp <= Date.now()) return null;
  return s;
}

/* ---- 在庫（買取上限）集計・ランク計算 ---- */
function appliedCount(cardId) {
  let n = 0;
  for (const a of db.applications) {
    if (INACTIVE.includes(a.status)) continue;
    // 返送対象になった明細（1枚単位）は買取しないため、上限枠から差し引く（枠に戻す）
    const returnedByItem = {};
    for (const x of a.assessmentItems || []) {
      if (x.returnStatus) returnedByItem[x.itemIndex] = (returnedByItem[x.itemIndex] || 0) + 1;
    }
    (a.items || []).forEach((it, idx) => {
      if (it.cardId === cardId) n += Math.max(0, it.qty - (returnedByItem[idx] || 0));
    });
  }
  return n;
}
/* 査定明細1枚分の税区分：申込明細（items）のスナップショット（'incl'／'excl'）を正とする。
   スナップショットが無い旧申込は、申込全体の taxMode（'incl'／'excl'）で従来どおり扱う */
function itemTaxModeOf(app, x) {
  const it = (app.items || [])[x.itemIndex];
  if (it && (it.taxMode === 'incl' || it.taxMode === 'excl')) return it.taxMode;
  return app.taxMode === 'excl' ? 'excl' : 'incl';
}
/* 会員ランクの買取アップ率（%）：査定を保存した時点の会員の現在ランクを申込へ
   スナップショットする（rankBonusPercent／rankTierId／rankTierName）。
   後からランク条件や会員のランクが変わっても、提示済みの申込の金額は変わらない。
   旧申込（スナップショット無し）は 0% で、過去の金額は遡って変わらない */
function rankBonusPercentOf(app) {
  const p = Number(app && app.rankBonusPercent);
  return Number.isFinite(p) ? Math.min(RANK_BONUS_MAX, Math.max(0, p)) : 0;
}
/* お支払い対象の内訳：返送分を除く査定合計（税込分／税別分）と、ランクアップ額。
   アップ額は税区分ごとに切り捨てて求め、税別カード分のアップ額は課税対象にも含める
   （税別価格への上乗せ分にも消費税がかかるため）。返送対象の明細にはアップも付かない */
function payableBreakdown(app) {
  const pct = rankBonusPercentOf(app);
  let inclBase = 0, exclBase = 0;
  if (app.assessmentItems && app.assessmentItems.length) {
    for (const x of app.assessmentItems) {
      if (x.returnStatus) continue;
      if (itemTaxModeOf(app, x) === 'excl') exclBase += x.price || 0;
      else inclBase += x.price || 0;
    }
  } else {
    // 査定明細が無い旧申込は査定合計（totalAmount）を土台にする
    const total = app.totalAmount || 0;
    if (app.taxMode === 'excl') exclBase = total;
    else if (app.taxMode === 'mixed') {
      // taxableBase スナップショットはアップ込みの課税対象額のため、ここでは再計算せずそのまま使う
      const taxable = typeof app.taxableBase === 'number' ? app.taxableBase : 0;
      const uplift = Math.floor(Math.max(0, total) * pct / 100);
      return { base: total, uplift, taxableBase: taxable, payableBase: total + uplift };
    } else inclBase = total;
  }
  const upliftIncl = Math.floor(Math.max(0, inclBase) * pct / 100);
  const upliftExcl = Math.floor(Math.max(0, exclBase) * pct / 100);
  return {
    base: inclBase + exclBase,
    uplift: upliftIncl + upliftExcl,
    taxableBase: exclBase + upliftExcl,
    payableBase: inclBase + exclBase + upliftIncl + upliftExcl,
  };
}
/* 返送分を除く査定合計＋ランクアップ額（消費税を加える前のお支払い土台） */
function payableBaseAmount(app) { return payableBreakdown(app).payableBase; }
/* ランクアップ額だけを取り出す（表示・レシート用） */
function rankUpliftAmount(app) { return payableBreakdown(app).uplift; }
/* 課税対象額：返送対象でない税別（excl）カード分の査定額＋その分のランクアップ額。
   税込カード分には消費税を加えない（混在申込では税別分だけが課税対象になる） */
function taxableBaseAmount(app) { return payableBreakdown(app).taxableBase; }
/* お支払い額（振込金額）：返送分を除く査定合計に、課税対象額（税別カード分）の消費税10%（切り捨て）を加えた税込額。
   申込時点の税区分スナップショットで計算するため、後から設定を変えても過去の申込は変わらない */
function payableAmount(app) {
  return payableBaseAmount(app) + Math.floor(Math.max(0, taxableBaseAmount(app)) / 10);
}
/* 申込レコードの課税対象額・税額スナップショットを現在のお支払い対象に合わせて更新する（査定保存・返送切替・振込完了時） */
function refreshAppTax(app) {
  app.taxableBase = taxableBaseAmount(app);
  app.taxAmount = Math.floor(Math.max(0, app.taxableBase) / 10);
}
/* カード情報の表現。商品バーコード番号は店舗管理だけに含め、お客様向け（公開API）には絶対に含めない */
/* ラベルに印字される価格（店頭買取価格・素体） */
function labelPriceOf(c) { return Number.isInteger(c.storePrice) ? c.storePrice : Math.max(0, Math.floor(Number(c.storePrice) || 0)); }
/* ラベル印刷済みとして記録する（印刷日時＋その時点の店頭買取価格スナップショット）。保存は呼び出し側 */
function markLabelPrinted(card) {
  card.labelPrintedAt = new Date().toISOString();
  card.labelPrintedPrice = labelPriceOf(card);
}
/* ラベル印刷記録の変更履歴（「一つ戻る」用）。変更前の状態を直近20件までサーバーに保持する。
   type: 'print'（印刷済み記録）／'reset'（リセット）。items: [{id, at, price}]（変更前） */
function labelSnapshotOf(card) { return { id: card.id, at: card.labelPrintedAt || null, price: Number.isInteger(card.labelPrintedPrice) ? card.labelPrintedPrice : null }; }
function pushLabelHistory(type, beforeItems) {
  if (!beforeItems.length) return;
  if (!Array.isArray(db.labelHistory)) db.labelHistory = [];
  db.labelHistory.push({ type, at: new Date().toISOString(), items: beforeItems });
  if (db.labelHistory.length > 20) db.labelHistory = db.labelHistory.slice(-20);
}
function labelUndoView() {
  const h = Array.isArray(db.labelHistory) && db.labelHistory.length ? db.labelHistory[db.labelHistory.length - 1] : null;
  if (!h) return { canUndo: false, label: '' };
  return { canUndo: true, label: (h.type === 'reset' ? '直前のリセット' : '直前の印刷記録') + h.items.length + '件' };
}
/* 「新着」バッジは付けた日時（newBadgeAt）から3日で自動的に消える（販売サイトと共通） */
const NEW_BADGE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
function newBadgeEffective(c, nowMs = Date.now()) {
  if (c.badge !== '新着') return false;
  const t = Date.parse(c.newBadgeAt || '');
  return Number.isFinite(t) && t > 0 && nowMs < t + NEW_BADGE_TTL_MS;
}
function newBadgeExpiresAt(c) {
  const t = Date.parse(c.newBadgeAt || '');
  return c.badge === '新着' && Number.isFinite(t) && t > 0 ? new Date(t + NEW_BADGE_TTL_MS).toISOString() : null;
}
/* いいね（お気に入り）：会員分だけをサーバーに保存する（db.favorites）。
   件数は集計値だけを公開し、誰がいいねしたかは公開API・管理画面のどちらにも出さない。
   退会・会員削除時はその会員のいいねを消すため、ここでは単純に数えればよい */
function ensureFavorites() { if (!Array.isArray(db.favorites)) db.favorites = []; return db.favorites; }
function likeCountOf(cardId) { return ensureFavorites().filter((f) => f.cardId === cardId).length; }
function memberFavoriteIds(memberId) {
  return ensureFavorites().filter((f) => f.memberId === memberId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map((f) => f.cardId);
}
function pruneFavoritesForCards(cardIds) {
  const ids = cardIds instanceof Set ? cardIds : new Set(cardIds || []);
  if (ids.size) db.favorites = ensureFavorites().filter((f) => !ids.has(f.cardId));
}
function pruneFavoritesForMember(memberId) {
  db.favorites = ensureFavorites().filter((f) => f.memberId !== memberId);
}
function publicCard(c, forAdmin) {
  const applied = appliedCount(c.id);
  const limit = c.limitQuantity || 0;
  const remaining = limit > 0 ? Math.max(0, limit - applied) : null;
  const out = { ...c, taxMode: cardTaxModeOf(c.taxMode), appliedCount: applied, remainingCount: remaining, soldOut: remaining === 0, likeCount: likeCountOf(c.id),
    badge: c.badge === '新着' && !newBadgeEffective(c) ? '' : (c.badge || ''),
    newBadgeExpiresAt: newBadgeExpiresAt(c) };
  if (!forAdmin) { delete out.barcodeNumber; delete out.labelPrintedAt; delete out.labelPrintedPrice; }
  return out;
}
const adminCard = (c) => publicCard(c, true);
/* ランク実績の繰り越し：複製用リセット（会員引き継ぎON）で申込履歴を消去する代わりに、
   消去時点のランク判定の土台（支払い完了件数・累計金額）を会員レコードの
   rankCarryCount／rankCarryAmount に残し、ランク判定（memberStats／rankFor）だけに
   加算してランクを維持する。ランキング（computeRanking）と集計ダッシュボードは
   申込履歴だけを集計し、繰り越しは含めない（過去実績で順位・集計を膨らませない）。
   選択削除・通常の履歴削除では繰り越しを作らず・変えない（履歴を消せばその分ランク
   実績は下がる従来どおり）。退会時は匿名化と一緒に0に戻す */
function rankCarryValue(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }
function rankCarryOf(member) {
  if (!member || member.withdrawn) return { count: 0, amount: 0 };
  return { count: rankCarryValue(member.rankCarryCount), amount: rankCarryValue(member.rankCarryAmount) };
}
/* 当サイトの申込履歴だけのランク実績：ステータス「支払い完了」の申込だけを数え
   （辞退（返送）・返送済み・キャンセル・進行中は数えない）、金額は実際に支払った額
   paidAmount（振込完了時に記録した返送分を除くお支払い額。金額メモがあればその額。
   支払い完了後に返送切替しても paidAmount は書き換わらないため保存値をそのまま使う）、
   paidAmount が無い旧申込は査定合計 totalAmount で代用する（従来の memberStats と同じ） */
function localPaidStats(memberId) {
  let count = 0, amount = 0;
  for (const a of db.applications) {
    // 累計買取金額は実際に支払った額（返送分を除く）で数える
    if (a.memberId === memberId && a.status === '支払い完了') { count++; amount += a.paidAmount != null ? a.paidAmount : (a.totalAmount || 0); }
  }
  return { count, amount };
}
function memberStats(memberId) {
  const member = db.members.find((m) => m.id === memberId);
  const local = localPaidStats(memberId);
  const carry = rankCarryOf(member);
  let count = local.count + carry.count, amount = local.amount + carry.amount;
  // 連携時は販売サイトの実績（メール一致）も合算する
  if (member && linkSettings().memberEnabled) {
    const peer = linkPeerActivity(member.email);
    count += peer.count; amount += peer.amount;
  }
  return { count, amount, carryCount: carry.count, carryAmount: carry.amount };
}
/* 現在ランクと次のランク：ランク数（2〜10）によらず、条件（支払い完了件数と
   累計金額の両方）を満たす一番上のランクが現在ランク、その次が次のランク。
   条件が同じランク同士は設定順で後ろのものを上位として扱う */
function rankFor(memberId) {
  const st = memberStats(memberId);
  const tiers = rankTiersView().map((t, i) => ({ t, i }))
    .sort((a, b) => a.t.minCount - b.t.minCount || a.t.minAmount - b.t.minAmount || a.i - b.i)
    .map((x) => x.t);
  let cur = tiers[0], next = null;
  for (const t of tiers) {
    if (st.count >= t.minCount && st.amount >= t.minAmount) cur = t; else { next = t; break; }
  }
  return { tier: cur, nextTier: next, ...st };
}

/* 項目別の口座情報（マイページで項目ごとに登録する） */
function defaultBankDetail() { return { name: '', branch: '', type: '', number: '', holder: '' }; }
/* 本人確認ステータス（none=未提出 / pending=確認待ち / verified=確認済み / rejected=却下） */
function defaultIdVerify() { return { status: 'none', docType: '', submittedAt: '', verifiedAt: '', method: '', rejectNote: '' }; }
/* 項目別口座情報から従来の bank 文字列（空白区切り）を合成する。
   申込フォームの自動入力や管理画面の表示など、bank を使う既存箇所を無改造で動かすため */
function composeBank(bd) {
  const d = bd || defaultBankDetail();
  return [d.name, d.branch, d.type, d.number, d.holder].map((v) => String(v || '').trim()).filter(Boolean).join(' ');
}
/* お知らせ（店舗からの告知）。お客様には公開分のみ・新しい順で返す */
function sortNotices(list) { return [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))); }
function publicNotice(n) { return { id: n.id, title: n.title, body: n.body, createdAt: n.createdAt, updatedAt: n.updatedAt }; }
function adminNotice(n) { return { id: n.id, title: n.title, body: n.body, published: !!n.published, createdAt: n.createdAt, updatedAt: n.updatedAt }; }

/* 本人確認書類の画像ファイルを削除する（却下・退会・差し替え時） */
function deleteIdImage(m) {
  if (!m || !m.idImage) return;
  try { fs.unlinkSync(path.join(ID_DOC_DIR, path.basename(m.idImage))); } catch {}
  m.idImage = '';
}

/* ---- ランキング（お客様向け） ----
   種別は4つ。全て会員（退会済みを除く）の申込だけを集計し、ゲスト申込・
   削除済み会員の申込は含めない。表示名は販売サイトのオークションと同じで、
   ニックネーム設定時はニックネーム、未設定時は氏名の先頭1文字＋「***」。
   実名・メール・会員ID・会員番号はランキングAPIに一切含めない。
   - amount（買取金額）: 「支払い完了」申込の支払額の合計。支払額は
     paidAmount（振込完了時に記録した実際に支払った額。金額メモがあれば
     その額、無ければ返送分を除くお支払い額）。paidAmount が無い旧申込は
     totalAmount（査定合計）で代用する（ランク実績 memberStats と同じ）。
     一部返送・返送切替は、支払い完了後に切り替えても paidAmount は自動で
     書き換わらないため、保存されている最終の paidAmount をそのまま使う。
   - count（買取回数）: 「支払い完了」申込の件数。
   - applications（申込回数）: ステータスを問わない全申込の件数。進行中の
     申込だけでなく、キャンセル・辞退（返送）・返送済みも「申し込んだ事実」
     として数える（支払い完了かどうかは問わない）。
   - maxAmount（最高買取額）: 「支払い完了」申込1件あたりの支払額
     （amount と同じ paidAmount 基準）の最大値。
   期間は全期間（all）と今月（month、日本時間の当月）の切替。今月の判定日は
   amount／count／maxAmount が支払い完了日時（paidAt、無い旧申込は申込日時
   createdAt）、applications が申込日時（createdAt）。
   並び順は値の降順、同値は直近の対象申込日時が新しい順、それも同値なら
   会員登録日時が古い順。順位は同値同順位（1位・2位・2位・4位方式）。
   「ランキングに表示しない」（rankingOptOut）の会員は公開リストから除き、
   公開リストの順位は除いた後の並びで付け直す（欠番で非表示会員の存在が
   分からないようにするため）。本人の順位だけは、表示中の会員に自分を
   入れた場合の順位として本人にだけ返す。値が0の会員は順位なし（null）。
   公開リストは上位20件まで（20位境界の同値は20件で打ち切る） */
const RANKING_TYPES = {
  amount: { unit: '円' },
  count: { unit: '回' },
  applications: { unit: '回' },
  maxAmount: { unit: '円' },
};
function rankingEnabled() { return !db.settings || db.settings.rankingEnabled !== false; }
function headerDisplay() { const v = db && db.settings && db.settings.headerDisplay; return ['logo', 'logoName', 'name'].includes(v) ? v : 'logo'; }
/* 表示名のマスク（先頭1文字＋伏せ字）。販売サイトのオークションと同じ表現 */
function maskName(name) {
  const s = String(name || '');
  return s ? [...s][0] + '***' : '';
}
/* ニックネーム検証：任意・前後空白除去・20文字以内（コードポイント数）・制御文字不可。
   空文字は未設定。販売サイトと同じ検証 */
function validateNickname(v) {
  if (v === undefined) return { value: undefined };
  const s = String(v == null ? '' : v).trim();
  if (/[\u0000-\u001F\u007F]/.test(s)) return { error: 'ニックネームに使えない文字が含まれています' };
  if ([...s].length > 20) return { error: 'ニックネームは20文字以内で入力してください' };
  return { value: s };
}
function rankingDisplayName(m) {
  return (!m.withdrawn && m.nickname) ? m.nickname : maskName(m.name);
}
/* 日本時間での年月（YYYY-MM）。判定できない日時は null */
function rankingJstMonth(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  return new Date(t + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
}
/* 申込1件の支払額（ランキング・ランク実績共通の基準。上のコメント参照） */
function rankingPaidAmountOf(a) {
  return yen(a.paidAmount != null ? a.paidAmount : (a.totalAmount || 0));
}
function computeRanking(type, period) {
  const thisMonth = rankingJstMonth(new Date().toISOString());
  const byMember = new Map();
  for (const a of db.applications) {
    if (!a.memberId) continue;
    let dateIso;
    if (type === 'applications') {
      dateIso = a.createdAt; // 全ステータスを申込日時で数える
    } else {
      if (a.status !== '支払い完了') continue;
      dateIso = a.paidAt || a.createdAt;
    }
    if (period === 'month' && rankingJstMonth(dateIso) !== thisMonth) continue;
    let e = byMember.get(a.memberId);
    if (!e) { e = { memberId: a.memberId, value: 0, latestAt: '' }; byMember.set(a.memberId, e); }
    if (type === 'amount') e.value += rankingPaidAmountOf(a);
    else if (type === 'maxAmount') e.value = Math.max(e.value, rankingPaidAmountOf(a));
    else e.value += 1; // count / applications
    if (String(dateIso || '') > e.latestAt) e.latestAt = String(dateIso || '');
  }
  const rows = [];
  for (const e of byMember.values()) {
    const m = db.members.find((x) => x.id === e.memberId);
    if (!m || m.withdrawn || !(e.value > 0)) continue;
    rows.push({ member: m, value: e.value, latestAt: e.latestAt });
  }
  rows.sort((x, y) => y.value - x.value
    || String(y.latestAt).localeCompare(String(x.latestAt))
    || String(x.member.createdAt || '').localeCompare(String(y.member.createdAt || ''))
    || String(x.member.id).localeCompare(String(y.member.id)));
  return rows;
}
/* 公開リスト（opt-out除外・上位20件・同値同順位）と、ログイン中本人の順位を組み立てる。
   本人の順位は「表示中の会員＋自分」の中での順位（自分がopt-outでも本人にだけ返す） */
function rankingView(type, period, me) {
  const rows = computeRanking(type, period);
  const shown = rows.filter((r) => !r.member.rankingOptOut);
  const entries = [];
  let prevValue = null, prevRank = 0;
  shown.slice(0, 20).forEach((r, i) => {
    const rank = (prevValue !== null && r.value === prevValue) ? prevRank : i + 1;
    prevValue = r.value; prevRank = rank;
    entries.push({ rank, name: rankingDisplayName(r.member), value: r.value, isMe: !!(me && r.member.id === me.id) });
  });
  let meView = null;
  if (me) {
    const mine = rows.find((r) => r.member.id === me.id);
    const value = mine ? mine.value : 0;
    meView = {
      rank: value > 0 ? 1 + shown.filter((r) => r.member.id !== me.id && r.value > value).length : null,
      name: rankingDisplayName(me),
      value,
      optOut: !!me.rankingOptOut,
      inTop20: entries.some((e) => e.isMe),
    };
  }
  return { entries, me: meView };
}

/* 会員情報の公開用表現（パスワードハッシュは含めない）。
   idVerify はステータス等の最小限だけを含め、書類画像のファイル名（idImage）は絶対に含めない */
function memberPublic(m) {
  const iv = m.idVerify || defaultIdVerify();
  return {
    // 会員番号は本人（マイページの会員証）と店舗管理だけに返す。公開APIには含めない
    id: m.id, memberNumber: m.memberNumber || '', name: m.name, nickname: m.nickname || '', rankingOptOut: !!m.rankingOptOut, email: m.email, phone: m.phone, address: m.address || '', bank: m.bank || '',
    bankDetail: { ...(m.bankDetail || defaultBankDetail()) },
    idVerify: { status: iv.status || 'none', docType: iv.docType || '', submittedAt: iv.submittedAt || '', verifiedAt: iv.verifiedAt || '', rejectNote: iv.rejectNote || '' },
    pointBalance: pointBalanceOf(m.id),
    emailVerified: !!m.emailVerifiedAt, emailVerifiedAt: m.emailVerifiedAt || null,
  };
}
function needMember(req, res) {
  const s = getSession(req, 'member');
  if (!s) { send(res, 401, { ok: false, error: 'ログインが必要です' }); return null; }
  const m = db.members.find((x) => x.id === s.ownerId);
  // 退会済み会員はログイン中扱いにしない（退会時にセッションも破棄しているが、二重の防御として）
  if (!m || m.withdrawn) { send(res, 401, { ok: false, error: 'ログインが必要です' }); return null; }
  return m;
}

/* ---- HTTP helpers ---- */
/* gzip 圧縮（HTML / JSON のみ。画像などバイナリは対象外）。
   Accept-Encoding: gzip（q=0 は除く）で 1KB 以上のときだけ圧縮し、
   既に Content-Encoding が付いた応答は二重圧縮しない */
const GZIP_MIN_BYTES = 1024;
function acceptsGzip(req) {
  const ae = String((req && req.headers && req.headers['accept-encoding']) || '');
  return ae.split(',').some((part) => {
    const segs = part.trim().split(';');
    if (segs[0].trim().toLowerCase() !== 'gzip') return false;
    const q = segs.slice(1).map((s) => s.trim()).find((s) => s.startsWith('q='));
    return !q || parseFloat(q.slice(2)) > 0;
  });
}
function sendBody(req, res, code, headers, body) {
  const outHeaders = { ...headers, Vary: 'Accept-Encoding' };
  let out = body;
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(req) && !outHeaders['Content-Encoding']) {
    out = zlib.gzipSync(body, { level: 6 });
    outHeaders['Content-Encoding'] = 'gzip';
  }
  outHeaders['Content-Length'] = out.length;
  res.writeHead(code, outHeaders);
  res.end(req && req.method === 'HEAD' ? undefined : out);
}
/* 弱い ETag（gzip / 無圧縮で同じ値を使える）。If-None-Match との照合用 */
function weakEtag(size, mtimeMs) {
  return 'W/"' + size.toString(16) + '-' + Math.floor(mtimeMs).toString(16) + '"';
}
function ifNoneMatch(req, etag) {
  const inm = req && req.headers && req.headers['if-none-match'];
  if (!inm) return false;
  return String(inm).split(',').some((t) => {
    const v = t.trim().replace(/^W\//, '');
    return v === '*' || v === etag.replace(/^W\//, '');
  });
}
function send(res, code, obj) {
  /* API 応答は会員・管理データを含むため公開キャッシュ禁止（no-store） */
  sendBody(res.req, res, code,
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    Buffer.from(JSON.stringify(obj), 'utf8'));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let tooLarge = false;
    // 上限超過時はソケットを切断せず、受信を捨てながら最後まで読み、413 で理由を返す
    // （切断するとクライアント側は「通信エラー」で失敗し、原因が伝わらないため）
    req.on('data', (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) { tooLarge = true; chunks.length = 0; }
      else if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('送信データが大きすぎます。写真の枚数を減らして再度お試しください'), { status: 413 }));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('リクエスト形式が不正です')); }
    });
    req.on('error', reject);
  });
}
const yen = (n) => Number(n) || 0;
/* 価格表示（消費税）：'incl'=消費税込み（デフォルト・従来どおり）／'excl'=消費税別。
   税別では登録価格を税抜として扱い、合計に消費税10%（課税対象額に対して1回だけ・切り捨て）を加える */
const TAX_MODES = ['incl', 'excl'];
const taxModeOf = (v) => (v === 'excl' ? 'excl' : 'incl');
const taxAmountFor = (base, mode) => (taxModeOf(mode) === 'excl' ? Math.floor(Math.max(0, yen(base)) / 10) : 0);
/* カードごとの消費税区分：''=全体設定（settings.taxMode）に従う（デフォルト）／'incl'=税込み／'excl'=税別。
   カードに区分が設定されていれば全体設定より優先する（税込カードと税別カードの混在可） */
const CARD_TAX_MODES = ['', 'incl', 'excl'];
const cardTaxModeOf = (v) => (CARD_TAX_MODES.includes(v) ? v : '');
const effectiveCardTaxMode = (card) => cardTaxModeOf(card && card.taxMode) || taxModeOf(db.settings.taxMode);
/* 種類別価格の解釈：未指定・null・空欄は「その種類は受付なし(null)」。数値が来たらその金額にする */
const optPriceOrNull = (v) => (v === undefined || v === null || v === '') ? null : yen(v);
/* アップロード済み画像URLだけを許可（それ以外は空文字） */
const imageUrlOrEmpty = (v) => (typeof v === 'string' && v.startsWith('/uploads/')) ? v : '';
function deleteUploadFile(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch {}
}
/* 画像URLから画像を取得して uploads に保存し、そのURL（/uploads/...）を返す。
   安全策：http/httpsのみ、タイムアウト10秒、リダイレクトは3回まで、
   Content-Type が JPEG/PNG/WebP のものだけ、サイズは10MBまで。失敗時は理由つきで throw する */
function fetchImageToUploads(rawUrl, prefix, redirects = 0) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(String(rawUrl || '').trim()); } catch { return reject(new Error('画像URLの形式が不正です')); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(new Error('画像URLは http/https のみ対応しています'));
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; buyback-site/1.0)' }, timeout: 10000 }, (resp) => {
      if ([301, 302, 303, 307, 308].includes(resp.statusCode)) {
        resp.resume();
        if (redirects >= 3) return reject(new Error('画像URLのリダイレクトが多すぎます'));
        if (!resp.headers.location) return reject(new Error('画像を取得できませんでした'));
        try { return resolve(fetchImageToUploads(new URL(resp.headers.location, url).toString(), prefix, redirects + 1)); }
        catch { return reject(new Error('画像URLのリダイレクト先が不正です')); }
      }
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error(`画像を取得できませんでした（HTTP ${resp.statusCode}）`)); }
      const ct = String(resp.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[ct];
      if (!ext) { resp.resume(); return reject(new Error('画像ではないURLです（JPEG/PNG/WebPのみ対応）')); }
      const chunks = []; let size = 0; let settled = false;
      resp.on('data', (c) => {
        if (settled) return;
        size += c.length;
        if (size > 10 * 1024 * 1024) { settled = true; req.destroy(); reject(new Error('画像サイズが大きすぎます（10MBまで）')); return; }
        chunks.push(c);
      });
      resp.on('end', () => {
        if (settled) return;
        settled = true;
        const fname = `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
        try { fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.concat(chunks)); } catch { return reject(new Error('画像の保存に失敗しました')); }
        resolve('/uploads/' + fname);
      });
      resp.on('error', () => { if (!settled) { settled = true; reject(new Error('画像の取得に失敗しました')); } });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('画像の取得がタイムアウトしました（10秒）')); });
    req.on('error', () => reject(new Error('画像の取得に失敗しました')));
  });
}

function validateApplicationItems(method, items) {
  if (!Array.isArray(items) || !items.length) return '申込カードがありません';
  for (const it of items) {
    const card = db.cards.find((c) => c.id === it.cardId);
    if (!card) return 'リストにないカードが含まれています';
    if (!card.active) return `「${card.name}」は現在受付を停止しています`;
    const qty = parseInt(it.qty, 10);
    if (!qty || qty < 1) return `「${card.name}」の枚数が不正です`;
    // 区分（種類）：価格が未設定の種類での申込は拒否する（改ざん対策）。素体は常に対象
    const kd = kindDef(it.kind);
    if (kd.key !== 'raw' && kindPrice(card, kd.key, method) == null) {
      return `「${card.name}」は${kd.label}の買取を受け付けていません`;
    }
    if (method === 'mail' && card.badge === '店頭買取限定') return `「${card.name}」は店頭買取限定のため郵送では申込できません`;
    if (method === 'store' && card.badge === '郵送買取限定') return `「${card.name}」は郵送買取限定のため店頭では申込できません`;
    if (card.limitQuantity > 0) {
      const remaining = card.limitQuantity - appliedCount(card.id);
      if (qty > remaining) return `「${card.name}」は買取上限に達しています（残り受付 ${Math.max(0, remaining)} 枚）`;
    }
  }
  return null;
}

/* 申込レコードの作成（オンライン申込と、店舗が店頭で作成する店頭査定で共通）。
   channel: 'online'（お客様のオンライン申込）／'admin-store'（店舗管理から店頭で作成）。
   どちらも同じ申込として扱い、査定・サイン承諾・振込・返送・上限・消費税の仕組みをそのまま使う */
function buildApplication(body, memberId, channel) {
  const method = body.method === 'store' ? 'store' : 'mail';
  const listedItems = Array.isArray(body.items) ? body.items : [];
  const hasFreeItems = Array.isArray(body.freeItems) && body.freeItems.some((f) => f && String(f.name || '').trim());
  // リスト外（自由記入）だけの申込も受け付ける（店頭でリストにないカードを持ち込まれた場合など）。
  // リスト内カードがある場合は従来どおり上限・種類・限定バッジを検証する
  if (listedItems.length) {
    const err = validateApplicationItems(method, listedItems);
    if (err) return { error: err };
  } else if (!hasFreeItems) {
    return { error: '申込カードがありません' };
  }
  const cust = body.customer || {};
  if (!cust.name || !cust.phone) return { error: 'お名前と電話番号は必須です' };
  const items = listedItems.map((it) => {
    const card = db.cards.find((c) => c.id === it.cardId);
    // 区分（種類）ごとに価格を取り分ける：種類×方法の専用価格フィールドから取得する
    const kind = KIND_KEYS.includes(it.kind) ? it.kind : 'raw';
    const unitPrice = kindPrice(card, kind, method);
    return {
      cardId: card.id, name: card.name, category: card.category || '', qty: parseInt(it.qty, 10), kind,
      unitListPrice: yen(unitPrice), badge: card.badge || '', bonusPercent: yen(card.bonusPercent),
      image: card.image || '',
      // 申込時点の実効税区分（カード設定があればそれ、無ければ全体設定）のスナップショット
      taxMode: effectiveCardTaxMode(card),
    };
  });
  for (const f of body.freeItems || []) {
    // リスト外（自由記入）はカード設定が無いため、従来どおり全体設定の税区分で扱う
    if (f && f.name) items.push({ cardId: null, name: String(f.name), category: 'リスト外', qty: Math.max(1, parseInt(f.qty, 10) || 1), unitListPrice: 0, badge: '', bonusPercent: 0, taxMode: taxModeOf(db.settings.taxMode) });
  }
  if (!items.length) return { error: '申込カードがありません' };
  db.settings.appSeq += 1;
  const number = 'KB-' + String(db.settings.appSeq).padStart(6, '0');
  // 1枚ごとに査定できるよう、数量分に展開した査定行を用意
  const assessmentItems = [];
  items.forEach((it, idx) => {
    for (let u = 0; u < it.qty; u++) assessmentItems.push({ itemIndex: idx, unitIndex: u, name: it.name, grade: '', price: null, note: '', photos: [], returnStatus: null });
  });
  const app = {
    id: uid(), number, method, channel: channel === 'admin-store' ? 'admin-store' : 'online', memberId: memberId || null,
    customer: { name: cust.name, phone: cust.phone, email: cust.email || '', address: cust.address || '', bank: cust.bank || '', note: cust.note || '' },
    items, assessmentItems, status: '受付済み', totalAmount: null, createdAt: new Date().toISOString(),
    // 未成年（18歳未満）申告：保護者同意書の同封・持参が必要な申込として管理画面で要確認表示する
    minor: body.minor === true,
    // 取引記録（保存用A4）の印刷済み日時。印刷完了を確認してから管理APIで記録する
    recordPrintedAt: null,
    // 申込時点の税区分をスナップショットとして保存する（明細ごとの taxMode が正）。
    // 申込全体の taxMode は要約：全て税別='excl'／税別なし='incl'／混在='mixed'。
    // 課税対象額（taxableBase）と税額は査定確定後・返送切替時に更新される
    taxMode: items.every((i) => i.taxMode === 'excl') ? 'excl' : (items.some((i) => i.taxMode === 'excl') ? 'mixed' : 'incl'),
    taxableBase: 0, taxAmount: 0,
    // ランク買取アップ率は査定保存時に会員の現在ランクで確定する（申込時点では未確定）
    rankTierId: null, rankTierName: '', rankBonusPercent: 0,
    signature: null, acceptedAt: null,
    paymentPhotos: [], paidAt: null, paymentAmountMemo: null, paidAmount: null,
  };
  db.applications.push(app);
  saveDB();
  return { app };
}

/* 査定への承諾（手書きサイン必須）：お客様のマイページからの承諾と、店頭でお客様ご本人に
   店舗の端末へサインしていただく承諾で共通に使う。成功したら null、失敗したらエラー文を返す。
   呼び出し側で「査定額提示済み」であることを確認してから使うこと */
function applySignatureAccept(app, signature) {
  const m2 = /^data:image\/(jpeg|png);base64,(.+)$/.exec(signature || '');
  if (!m2) return '承諾にはサインが必要です。サイン欄にサインを描いてから承諾してください';
  const ext = m2[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `sign-${app.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), Buffer.from(m2[2], 'base64'));
  deleteUploadFile(app.signature);
  app.signature = '/uploads/' + fname;
  app.acceptedAt = new Date().toISOString();
  app.status = '成立・振込待ち';
  return null;
}
/* 査定への辞退：全明細を「返送待ち」にし、管理側の返送一覧で返送作業を追えるようにする */
function applyDecline(app) {
  app.status = '辞退（返送）';
  for (const x of app.assessmentItems || []) if (!x.returnStatus) x.returnStatus = '返送待ち';
}

const routes = [];
function route(method, pattern, handler) {
const keys = [];
const re = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)';}) + '$');
routes.push({ method, re, keys, handler});
}

/* ---- メール通知（Resend） ----
注文・申込・メッセージ等の出来事をお客様（と任意で店舗）へメールで知らせる。
送信は Resend API（https://api.resend.com/emails）のみ。SMTPは使わない
（追加の依存パッケージを持ち込まないため）。
APIキーは Stripe キーと同じ扱い：サーバー側（DB）にのみ保存し、管理画面には
設定済みかどうかと末尾4文字だけを返す。公開API・お客様画面には一切出さず、
譲渡用リセットで必ず消去する。
送信は非同期キュー＋再試行（最大3回）で、失敗しても注文・申込・メッセージ等の
本処理は止めない。結果は送信ログ（直近20件）に残し管理画面で確認できる。
テスト用に RESEND_API_BASE_URL で送信先ベースURLを差し替えられる */
const EMAIL_EVENTS = [
{ key: 'applicationReceived', label: '申込受付'},
{ key: 'assessmentReady', label: '査定結果'},
{ key: 'shopMessage', label: '店舗からのメッセージ'},
{ key: 'applicationPaid', label: '支払い完了（振込完了）'},
{ key: 'memberRegistered', label: '会員登録完了'},
];
const EMAIL_EVENT_KEYS = EMAIL_EVENTS.map((e) => e.key);
function defaultEmailSettings() {
const events = {};
for (const k of EMAIL_EVENT_KEYS) events[k] = true; // 有効化した時点で全イベント初期ON
return {
enabled: false, apiKey: '', fromName: '', fromAddress: '',
adminEmail: '', // 店舗宛て新着通知の宛先（任意。空なら店舗宛ては送らない）
siteUrl: '', // メール内のリンク用サイトURL（空ならアクセス時のオリジンを自動で使う）
events,
};
}
function normalizeEmailSettings() {
if (!db.settings || typeof db.settings!== 'object') db.settings = {};
const cur = (db.settings.email && typeof db.settings.email === 'object')? db.settings.email: {};
const s = Object.assign(defaultEmailSettings(), cur);
s.enabled = s.enabled === true;
for (const k of ['apiKey', 'fromName', 'fromAddress', 'adminEmail', 'siteUrl']) {
s[k] = typeof s[k] === 'string'? s[k]: '';
}
const ev = (cur.events && typeof cur.events === 'object')? cur.events: {};
s.events = {};
for (const k of EMAIL_EVENT_KEYS) s.events[k] = ev[k]!== false;
db.settings.email = s;
if (!Array.isArray(db.emailLog)) db.emailLog = [];
return s;
}
function emailSettingsView() {
const s = normalizeEmailSettings();
return {
enabled: s.enabled,
configured:!!s.apiKey,
last4: s.apiKey? s.apiKey.slice(-4): null,
fromName: s.fromName, fromAddress: s.fromAddress,
adminEmail: s.adminEmail, siteUrl: s.siteUrl,
events: {...s.events},
eventDefs: EMAIL_EVENTS,
log: (db.emailLog || []).slice(0, 20),
registerVerifyEnabled: regVerifySettingEnabled(), // 会員登録時のメール認証の設定
registerVerifyActive: regVerifyActive(), // 実際に認証コードを送る状態か
registerVerifyBypassed: regVerifyBypassed(), // ONだがメール未設定で認証なし登録になっている状態
};
}
function resetEmailSettings() {
db.settings.email = defaultEmailSettings();
db.emailLog = [];
emailQueue.length = 0;
// 会員登録の仮登録と認証設定も所有者に紐付くため、譲渡用リセットで消去・初期値に戻す
db.pendingRegistrations = [];
db.settings.emailVerifyOnRegister = true;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailAddrOk = (v) => typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v.trim());
let emailLastOrigin = '';
function emailCaptureOrigin(req) {
try {
const host = req && req.headers && req.headers.host;
if (!host) return;
const proto = String((req.headers['x-forwarded-proto'] || 'http')).split(',')[0].trim() || 'http';
emailLastOrigin = proto + '://' + host;
} catch {}
}
function emailSiteUrl() {
const s = normalizeEmailSettings();
const u = (s.siteUrl || '').trim().replace(/\/+$/, '');
if (/^https?:\/\/[^\s]+$/.test(u)) return u;
return emailLastOrigin || '';
}
function emailEsc(s) {
return String(s == null? '': s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}
/* Resend へ1通送る。成功したら {id}、失敗したら例外（理由付き） */
function resendSendOnce(payload) {
return new Promise((resolve, reject) => {
const s = normalizeEmailSettings();
const base = (process.env.RESEND_API_BASE_URL || 'https://api.resend.com').replace(/\/+$/, '');
let url;
try { url = new URL(base + '/emails');} catch { return reject(new Error('送信先URLが不正です'));}
const body = JSON.stringify(payload);
const lib = url.protocol === 'http:'? http: https;
const req = lib.request({
method: 'POST', hostname: url.hostname, port: url.port || (url.protocol === 'http:'? 80: 443),
path: url.pathname + url.search, timeout: 15000,
headers: {
'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
Authorization: 'Bearer ' + s.apiKey,
},
}, (resp) => {
let data = '';
resp.on('data', (c) => { data += c; if (data.length > 100000) req.destroy();});
resp.on('end', () => {
let j = null;
try { j = JSON.parse(data);} catch {}
if (resp.statusCode >= 200 && resp.statusCode < 300) return resolve({ id: (j && j.id) || ''});
const reason = (j && (j.message || j.name)) || data.slice(0, 200) || ('HTTP ' + resp.statusCode);
reject(new Error('Resendエラー（HTTP ' + resp.statusCode + '）：' + reason));
});
});
req.on('timeout', () => req.destroy(new Error('送信がタイムアウトしました')));
req.on('error', reject);
req.end(body);
});
}
const emailQueue = [];
let emailSending = false;
let emailSentWindow = []; // 直近1分の送信数（暴走防止のレートガード）
function emailLogPush(entry) {
if (!Array.isArray(db.emailLog)) db.emailLog = [];
db.emailLog.unshift(entry);
db.emailLog = db.emailLog.slice(0, 20);
try { saveDB();} catch {}
}
async function emailProcessQueue() {
if (emailSending) return;
emailSending = true;
try {
while (emailQueue.length) {
const job = emailQueue.shift();
// レートガード：1分に60通を超えたら少し待つ（Resendのレート制限対策）
const nowMs = Date.now();
emailSentWindow = emailSentWindow.filter((t) => nowMs - t < 60000);
if (emailSentWindow.length >= 60) {
await new Promise((r) => setTimeout(r, 5000));
emailSentWindow = emailSentWindow.filter((t) => Date.now() - t < 60000);
}
let lastErr = null;
let sentId = '';
for (let attempt = 1; attempt <= 3; attempt++) {
try {
const r = await resendSendOnce(job.payload);
sentId = r.id; lastErr = null; break;
} catch (e) {
lastErr = e;
if (attempt < 3) {
const wait = Number(process.env.EMAIL_RETRY_DELAY_MS) >= 0 && process.env.EMAIL_RETRY_DELAY_MS!== undefined
? Number(process.env.EMAIL_RETRY_DELAY_MS) * attempt: 1000 * attempt;
await new Promise((r) => setTimeout(r, wait));
}
}
}
emailSentWindow.push(Date.now());
emailLogPush({
at: new Date().toISOString(), event: job.event, to: job.to, subject: job.subject,
ok:!lastErr, id: sentId || '', error: lastErr? String(lastErr.message || lastErr): '',
});
if (job.onDone) { try { job.onDone(!lastErr, lastErr);} catch {}}
}
} finally { emailSending = false;}
}
/* メール1通をキューへ入れる。無効・イベントOFF・宛先不正・未設定なら何もしない。
本処理を止めないため、呼び出し側は戻り値を待たない（テスト送信だけ onDone で結果を受ける） */
function queueEmail({ event, to, subject, text, force, onDone}) {
try {
const s = normalizeEmailSettings();
if (!force) {
if (!s.enabled ||!s.apiKey ||!s.fromAddress) return false;
if (event && s.events[event] === false) return false;
}
const dest = String(to || '').trim();
if (!emailAddrOk(dest)) return false;
const shop = (db.settings && db.settings.shopName) || 'カードショップ';
const fromName = (s.fromName || shop).replace(/[<>"\r\n]/g, '').trim() || shop;
const siteUrl = emailSiteUrl();
const fullText = String(text || '') + (siteUrl? '\n\nサイトはこちら：' + siteUrl + '\n': '\n')
+ '\n――\n' + shop + (siteUrl? '\n' + siteUrl: '') + '\n※このメールは送信専用です。返信はサイト内のメッセージからお願いいたします。\n';
const html = '<div style="font-family:sans-serif;line-height:1.7;color:#222">'
+ emailEsc(fullText).replace(/\n/g, '<br>') + '</div>';
emailQueue.push({
event: event || 'test', to: dest, subject: String(subject || ''),
payload: { from: fromName + ' <' + s.fromAddress.trim() + '>', to: [dest], subject: String(subject || ''), text: fullText, html},
onDone: onDone || null,
});
setImmediate(() => { emailProcessQueue().catch(() => {});});
return true;
} catch { return false;}
}
/* 店舗宛て新着通知（adminEmail 設定時のみ。イベントのON/OFFはお客様宛てと共通） */
function queueAdminEmail(event, subject, text) {
const s = normalizeEmailSettings();
if (!s.adminEmail) return false;
return queueEmail({ event, to: s.adminEmail, subject: '\u3010\u5e97\u8217\u901a\u77e5\u3011' + subject, text});
}

/* ---- 会員登録時のメール認証コード ----
登録フォーム送信時に6桁コードをメールで送り、正しいコード入力で初めて会員を作成する。
設定「会員登録時のメール認証」（settings.emailVerifyOnRegister、初期値ON）がONでも、
Resendが未設定／無効／送信元未設定の間は自動でバイパスし、従来どおり認証なしで
登録できる（複製先でメール設定が無いまま登録が止まらないため）。その状態は管理画面の
メール通知カードに注意表示する。ログイン時のコード（2段階認証）は従来どおり無し。
コードはハッシュのみ保存し、メール本文・送信ログ・公開API・管理画面には出さない。
仮登録（pendingRegistrations）はパスワードをハッシュ化した状態で30分だけ保持する */
function regVerifySettingEnabled() {
return!(db && db.settings) || db.settings.emailVerifyOnRegister!== false;
}
function regVerifyActive() {
if (!regVerifySettingEnabled()) return false;
const s = normalizeEmailSettings();
return!!(s.enabled && s.apiKey && s.fromAddress);
}
function regVerifyBypassed() {
return regVerifySettingEnabled() &&!regVerifyActive();
}
function regVerifyCodeTtlMs() {
const v = Number(process.env.REG_VERIFY_CODE_TTL_MS);
return Number.isFinite(v) && v > 0? v: 10 * 60 * 1000; // コード有効期限10分（環境変数はテスト用）
}
function regVerifyPendingTtlMs() {
const v = Number(process.env.REG_VERIFY_PENDING_TTL_MS);
return Number.isFinite(v) && v > 0? v: 30 * 60 * 1000; // 仮登録の保持30分（環境変数はテスト用）
}
function regVerifyResendCooldownMs() {
const v = Number(process.env.REG_VERIFY_RESEND_COOLDOWN_MS);
return Number.isFinite(v) && v >= 0 && process.env.REG_VERIFY_RESEND_COOLDOWN_MS!== undefined? v: 60 * 1000; // 再送は60秒間隔（環境変数はテスト用）
}
const REG_VERIFY_MAX_ATTEMPTS = 5; // コード入力は5回まで
const REG_VERIFY_MAX_SENDS = 5; // 1つの仮登録への送信は5通まで
function ensurePendingRegistrations() {
if (!Array.isArray(db.pendingRegistrations)) db.pendingRegistrations = [];
const now = Date.now();
db.pendingRegistrations = db.pendingRegistrations.filter((p) =>
p && typeof p === 'object' && typeof p.id === 'string' && typeof p.email === 'string'
&& p.profile && typeof p.profile === 'object' && typeof p.profile.passHash === 'string'
&& typeof p.codeHash === 'string' && Number(p.expiresAt) > now);
return db.pendingRegistrations;
}
function regVerifyCodeHash(pendingId, code) {
return crypto.createHash('sha256').update(String(pendingId) + ':' + String(code)).digest('hex');
}
/* コード送信のレート制限（メールアドレスごと1時間5通／IPごと1時間20通）。
記録はメモリ上のみで、コード自体は記録しない */
const regVerifySendLog = new Map();
function regVerifyRateLimited(req, email) {
const now = Date.now();
const fwd = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
const ip = fwd || String((req && req.socket && req.socket.remoteAddress) || 'unknown');
const keys = [['mail:' + String(email).toLowerCase(), 5], ['ip:' + ip, 20]];
for (const [key, limit] of keys) {
const arr = (regVerifySendLog.get(key) || []).filter((t) => now - t < 60 * 60 * 1000);
regVerifySendLog.set(key, arr);
if (arr.length >= limit) return true;
}
for (const [key] of keys) regVerifySendLog.get(key).push(now);
return false;
}
/* 認証コードを1通送る。結果をその場で返し、失敗したら登録を進めない。
送信ログには宛先・件名・成否だけを残し、コードは絶対に入れない */
async function sendRegisterVerifyCode(email, code) {
const s = normalizeEmailSettings();
const shop = (db.settings && db.settings.shopName) || 'カードショップ';
const fromName = (s.fromName || shop).replace(/[<>"\r\n]/g, '').trim() || shop;
const minutes = Math.max(1, Math.round(regVerifyCodeTtlMs() / 60000));
const subject = '会員登録の認証コード';
const text = shop + ' の会員登録ありがとうございます。\n\n'
+ '認証コード：' + code + '\n\n'
+ 'サイトの登録画面にこの6桁のコードを入力してください。\n'
+ 'コードの有効期限は' + minutes + '分です。期限を過ぎた場合は、登録画面の「コードを再送する」から新しいコードを受け取ってください。\n\n'
+ '※このメールに心当たりがない場合は、無視してください。登録は完了しません。\n'
+ '※認証コードを他の人に教えないでください。\n\n――\n' + shop + '\n※このメールは送信専用です。\n';
const html = '<div style="font-family:sans-serif;line-height:1.7;color:#222">'
+ emailEsc(text).replace(/\n/g, '<br>') + '</div>';
try {
const r = await resendSendOnce({
from: fromName + ' <' + s.fromAddress.trim() + '>', to: [email], subject, text, html,
});
emailLogPush({ at: new Date().toISOString(), event: 'registerVerify', to: email, subject, ok: true, id: r.id || '', error: ''});
return { ok: true};
} catch (e) {
const error = String((e && e.message) || e);
emailLogPush({ at: new Date().toISOString(), event: 'registerVerify', to: email, subject, ok: false, id: '', error});
return { ok: false, error};
}
}
/* 仮登録へ新しいコードを発行して送る。送信できたときだけコード・送信回数を確定する */
async function issueRegisterVerifyCode(req, pending) {
if (regVerifyRateLimited(req, pending.email)) {
return { ok: false, status: 429, error: '認証コードの送信回数が上限に達しました。時間をおいて再度お試しください'};
}
const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const sent = await sendRegisterVerifyCode(pending.email, code);
if (!sent.ok) {
return { ok: false, status: 502, error: '認証コードの送信に失敗しました。メールアドレスをご確認のうえ、再度お試しください'};
}
pending.codeHash = regVerifyCodeHash(pending.id, code);
pending.codeExpiresAt = Date.now() + regVerifyCodeTtlMs();
pending.lastSentAt = Date.now();
pending.sendCount = (Number(pending.sendCount) || 0) + 1;
pending.attempts = 0;
return { ok: true};
}
function regVerifyWaitSeconds(pending) {
const wait = Math.ceil((Number(pending.lastSentAt || 0) + regVerifyResendCooldownMs() - Date.now()) / 1000);
return wait > 0? wait: 0;
}
/* 登録の開始：認証が有効なら仮登録を作ってコードを送り、無効・バイパス時はその場で登録する */
async function startRegistration(req, res, profile) {
if (!regVerifyActive()) {
const m = completeRegistration(profile, null);
return send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m)});
}
if (!emailAddrOk(profile.email)) {
return send(res, 400, { ok: false, error: 'メールアドレスの形式が正しくありません'});
}
const pendings = ensurePendingRegistrations();
let pending = pendings.find((p) => p.email === profile.email) || null;
if (pending) {
const wait = regVerifyWaitSeconds(pending);
if (wait > 0) {
return send(res, 429, { ok: false, error: '認証コードを送信済みです。' + wait + '秒ほど待ってから再送してください', verificationRequired: true, email: profile.email, retryAfterSeconds: wait});
}
if ((Number(pending.sendCount) || 0) >= REG_VERIFY_MAX_SENDS) {
return send(res, 429, { ok: false, error: '認証コードの送信回数が上限に達しました。時間をおいて最初から登録し直してください'});
}
pending.profile = profile; // 入力し直した内容で仮登録を更新する
pending.expiresAt = Date.now() + regVerifyPendingTtlMs();
} else {
pending = {
id: uid(), email: profile.email, profile, codeHash: '', codeExpiresAt: 0,
attempts: 0, sendCount: 0, lastSentAt: 0,
createdAt: new Date().toISOString(), expiresAt: Date.now() + regVerifyPendingTtlMs(),
};
pendings.push(pending);
}
const issued = await issueRegisterVerifyCode(req, pending);
if (!issued.ok) {
// 送れなかった仮登録は残さない（再送で使える既存の仮登録は、旧コードのまま残す）
if (!pending.sendCount) db.pendingRegistrations = pendings.filter((p) => p!== pending);
saveDB();
return send(res, issued.status, { ok: false, error: issued.error});
}
saveDB();
return send(res, 200, {
ok: true, verificationRequired: true, email: profile.email,
codeExpiresInMinutes: Math.max(1, Math.round(regVerifyCodeTtlMs() / 60000)),
resendAfterSeconds: Math.round(regVerifyResendCooldownMs() / 1000),
});
}
route('POST', '/api/member/register/verify', async (req, res) => {
const b = await readBody(req);
const email = String(b.email || '').trim();
const code = String(b.code || '').trim();
const pendings = ensurePendingRegistrations();
const pending = pendings.find((p) => p.email === email) || null;
if (!pending) {
saveDB();
return send(res, 400, { ok: false, error: '登録手続きが見つかりません（有効期限切れの可能性があります）。最初から登録し直してください'});
}
if (!/^\d{6}$/.test(code)) return send(res, 400, { ok: false, error: '6桁の認証コードを入力してください'});
if (Date.now() > Number(pending.codeExpiresAt || 0)) {
return send(res, 400, { ok: false, error: '認証コードの有効期限が切れています。「コードを再送する」から新しいコードを受け取ってください'});
}
const expected = Buffer.from(pending.codeHash, 'hex');
const actual = Buffer.from(regVerifyCodeHash(pending.id, code), 'hex');
const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
if (!match) {
pending.attempts = (Number(pending.attempts) || 0) + 1;
if (pending.attempts >= REG_VERIFY_MAX_ATTEMPTS) {
db.pendingRegistrations = pendings.filter((p) => p!== pending);
saveDB();
return send(res, 400, { ok: false, error: '認証コードの入力回数が上限に達しました。最初から登録し直してください'});
}
saveDB();
return send(res, 400, { ok: false, error: '認証コードが違います。あと' + (REG_VERIFY_MAX_ATTEMPTS - pending.attempts) + '回入力できます'});
}
if (memberEmailTaken(pending.email)) {
db.pendingRegistrations = pendings.filter((p) => p!== pending);
saveDB();
return send(res, 400, { ok: false, error: 'そのメールアドレスは登録済みです'});
}
const profile = pending.profile;
db.pendingRegistrations = pendings.filter((p) => p!== pending); // コードは1回だけ使える
const m = completeRegistration(profile, new Date().toISOString());
send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m)});
});
route('POST', '/api/member/register/resend', async (req, res) => {
const b = await readBody(req);
const email = String(b.email || '').trim();
const pendings = ensurePendingRegistrations();
const pending = pendings.find((p) => p.email === email) || null;
if (!pending) {
saveDB();
return send(res, 400, { ok: false, error: '登録手続きが見つかりません（有効期限切れの可能性があります）。最初から登録し直してください'});
}
const wait = regVerifyWaitSeconds(pending);
if (wait > 0) {
return send(res, 429, { ok: false, error: '再送は' + wait + '秒後にできます', retryAfterSeconds: wait});
}
if ((Number(pending.sendCount) || 0) >= REG_VERIFY_MAX_SENDS) {
return send(res, 429, { ok: false, error: '認証コードの送信回数が上限に達しました。時間をおいて最初から登録し直してください'});
}
pending.expiresAt = Date.now() + regVerifyPendingTtlMs();
const issued = await issueRegisterVerifyCode(req, pending);
if (!issued.ok) { saveDB(); return send(res, issued.status, { ok: false, error: issued.error});}
saveDB();
send(res, 200, {
ok: true, verificationRequired: true, email,
codeExpiresInMinutes: Math.max(1, Math.round(regVerifyCodeTtlMs() / 60000)),
resendAfterSeconds: Math.round(regVerifyResendCooldownMs() / 1000),
});
});

const emailYen = (n) => '¥' + yen(n).toLocaleString('ja-JP');

/* メール通知設定 API（店舗管理のみ）。キーは再表示しない */
route('GET', '/api/admin/email', async (req, res) => {
if (!needAdmin(req, res)) return;
send(res, 200, { ok: true, email: emailSettingsView()});
});
route('PUT', '/api/admin/email', async (req, res) => {
if (!needAdmin(req, res)) return;
const b = await readBody(req);
const s = normalizeEmailSettings();
if (b.clearKey === true) s.apiKey = '';
else if (b.apiKey!== undefined && String(b.apiKey).trim()!== '') {
const key = String(b.apiKey).trim();
if (!/^re_[A-Za-z0-9_-]+$/.test(key)) return send(res, 400, { ok: false, error: 'ResendのAPIキー（re_…）を入力してください'});
s.apiKey = key;
}
if (b.enabled!== undefined) s.enabled =!!b.enabled;
if (b.registerVerifyEnabled!== undefined) db.settings.emailVerifyOnRegister =!!b.registerVerifyEnabled; // 会員登録時のメール認証
if (b.fromName!== undefined) s.fromName = String(b.fromName).replace(/[<>"\r\n]/g, '').trim().slice(0, 60);
if (b.fromAddress!== undefined) {
const v = String(b.fromAddress).trim();
if (v &&!emailAddrOk(v)) return send(res, 400, { ok: false, error: '送信元メールアドレスの形式が正しくありません'});
s.fromAddress = v;
}
if (b.adminEmail!== undefined) {
const v = String(b.adminEmail).trim();
if (v &&!emailAddrOk(v)) return send(res, 400, { ok: false, error: '店舗宛て通知先メールアドレスの形式が正しくありません'});
s.adminEmail = v;
}
if (b.siteUrl!== undefined) {
const v = String(b.siteUrl).trim().replace(/\/+$/, '');
if (v &&!/^https?:\/\/[^\s]+$/.test(v)) return send(res, 400, { ok: false, error: 'サイトURLは https:// から始まるURLで入力してください'});
s.siteUrl = v;
}
if (b.events!== undefined) {
if (!b.events || typeof b.events!== 'object') return send(res, 400, { ok: false, error: 'イベント設定が不正です'});
for (const k of EMAIL_EVENT_KEYS) if (b.events[k]!== undefined) s.events[k] =!!b.events[k];
}
if (s.enabled && (!s.apiKey ||!s.fromAddress)) {
return send(res, 400, { ok: false, error: '有効にするには、ResendのAPIキーと送信元メールアドレスの設定が必要です'});
}
saveDB();
send(res, 200, { ok: true, email: emailSettingsView()});
});
/* テスト送信：保存済み設定で指定アドレスへ1通送り、結果をその場で返す（無効中でも送れる） */
route('POST', '/api/admin/email/test', async (req, res) => {
if (!needAdmin(req, res)) return;
const b = await readBody(req);
const s = normalizeEmailSettings();
const to = String(b.to || s.adminEmail || '').trim();
if (!emailAddrOk(to)) return send(res, 400, { ok: false, error: 'テスト送信先のメールアドレスを入力してください'});
if (!s.apiKey) return send(res, 400, { ok: false, error: '先にResendのAPIキーを保存してください'});
if (!s.fromAddress) return send(res, 400, { ok: false, error: '先に送信元メールアドレスを保存してください'});
const shop = (db.settings && db.settings.shopName) || 'カードショップ';
const result = await new Promise((resolve) => {
const queued = queueEmail({
event: 'test', to, force: true,
subject: '\u3010' + shop + '\u3011メール通知のテスト送信',
text: shop + ' のメール通知テストです。\nこのメールが届いていれば、送信設定は正しくできています。',
onDone: (ok, err) => resolve({ ok, error: err? String(err.message || err): ''}),
});
if (!queued) resolve({ ok: false, error: '送信キューに入れられませんでした'});
});
if (!result.ok) return send(res, 400, { ok: false, sent: false, error: 'テスト送信に失敗しました：' + result.error, email: emailSettingsView()});
send(res, 200, { ok: true, sent: true, email: emailSettingsView()});
});

/* ---- メール通知：買取サイトのイベント ---- */
function applicationCustomerEmail(app) {
const member = app && app.memberId? db.members.find((x) => x.id === app.memberId): null;
if (member) return member.withdrawn? '': String(member.email || '');
return String((app && app.customer && app.customer.email) || '');
}
function applicationItemsText(app) {
return (app.items || []).map((it) => '・' + it.name + ' ×' + it.qty).join('\n');
}
/* 会員登録完了（登録ありがとう）メール。completeRegistration 経由の本登録のみで送り、
相手サイトからの自動作成（会員同期）では送らない（二重送信防止）。
パスワード・本人確認・口座等の機密情報は含めない。サイトURLは queueEmail のフッターで付く */
function emailMemberRegistered(member) {
const shop = db.settings.shopName || 'カードショップ';
queueEmail({
event: 'memberRegistered', to: member.email,
subject: '会員登録ありがとうございます（' + shop + '）',
text: (member.name ? member.name + ' 様\n\n' : '') + '会員登録ありがとうございます。登録が完了しました。\n\n'
+ '会員番号：' + (member.memberNumber || '') + '\n'
+ '\n買取のお申し込みはサイトからいつでも受け付けています。査定結果やお支払いの状況はマイページからご確認いただけます。'
+ '\n買取実績に応じてランクが上がり、査定額のアップなどの特典があります。'
+ '\n\n今後ともよろしくお願いいたします。',
});
}
function emailApplicationReceived(app) {
const shop = db.settings.shopName || 'カードショップ';
queueEmail({
event: 'applicationReceived', to: applicationCustomerEmail(app),
subject: '\u3010' + shop + '\u3011買取申込を受け付けました（' + app.number + '）',
text: '買取申込ありがとうございます。\n\n受付番号：' + app.number + '\n'
+ applicationItemsText(app)
+ (app.method === 'mail' ? '\n\nお品物をお送りの際は、受付票を印刷して、段ボールの外側に貼ってください。受付票はマイページの申込詳細（受付番号＋電話番号の状況確認でも可）の「受付票を印刷」ボタンから印刷できます。受付票が貼られていない場合、確認に時間がかかり査定が遅れる場合があります。印刷できない場合は受付番号「' + app.number + '」を大きく書いて貼ってください。' : '')
+ (app.minor ? (app.method === 'mail'
  ? '\n\n【18歳未満の方】保護者同意書を印刷して保護者の方に記入・署名してもらい、梱包時にお品物へ同封してください（未成年者本人と保護者の本人確認書類のコピーも同封）。同意書はマイページの申込詳細の「保護者同意書を印刷」ボタンから印刷できます。確認できない場合、買取をお断りすることがあります。'
  : '\n\n【18歳未満の方】保護者同意書を印刷して保護者の方に記入・署名してもらい、ご来店時に持参してください（未成年者本人と保護者の本人確認書類の原本も持参）。同意書はマイページの申込詳細の「保護者同意書を印刷」ボタンから印刷できます。確認できない場合、買取をお断りすることがあります。') : '')
+ '\n\n査定が終わりましたら、あらためてお知らせいたします。申込状況はサイトのマイページ、または受付番号＋電話番号の状況確認からご確認いただけます。',
});
queueAdminEmail('applicationReceived', '新しい買取申込 ' + app.number,
'新しい買取申込が入りました。\n\n受付番号：' + app.number + (app.minor ? '（未成年・保護者同意書要確認）' : '') + '\nお客様：' + ((app.customer && app.customer.name) || '') + ' 様\n'
+ applicationItemsText(app) + '\n管理画面でご確認ください。');
}
function emailAssessmentReady(app) {
const shop = db.settings.shopName || 'カードショップ';
queueEmail({
event: 'assessmentReady', to: applicationCustomerEmail(app),
subject: '\u3010' + shop + '\u3011査定結果のお知らせ（' + app.number + '）',
text: '査定が完了しました。\n\n受付番号：' + app.number
+ '\n査定合計：' + emailYen(app.totalAmount)
+ '\nお支払い額：' + emailYen(payableAmount(app))
+ '\n\n内容をご確認のうえ、サイトのマイページ（または受付番号＋電話番号の状況確認）から承諾・辞退のお手続きをお願いいたします。',
});
}
function emailApplicationPaid(app) {
const shop = db.settings.shopName || 'カードショップ';
queueEmail({
event: 'applicationPaid', to: applicationCustomerEmail(app),
subject: '\u3010' + shop + '\u3011お振込完了のお知らせ（' + app.number + '）',
text: '買取金額のお振込が完了しました。\n\n受付番号：' + app.number
+ '\nお振込金額：' + emailYen(app.paidAmount!= null? app.paidAmount: payableAmount(app))
+ '\n\nこのたびはご利用ありがとうございました。またのご利用をお待ちしております。',
});
}
function emailShopMessage(thread, body) {
const shop = db.settings.shopName || 'カードショップ';
const member = thread.memberId? db.members.find((x) => x.id === thread.memberId): null;
const to = member? (member.withdrawn? '': member.email): thread.email;
queueEmail({
event: 'shopMessage', to,
subject: '\u3010' + shop + '\u3011' + (thread.subject || '店舗からのメッセージ'),
text: shop + ' からメッセージが届いています。\n\n' + String(body || '')
+ '\n\n返信はサイト内のメッセージ（マイページ、または受付番号＋電話番号の状況確認）からお願いいたします。',
});
}



/* ---- サイト連携（買取⇔販売：在庫・会員ランク・ポイント） ----
   相手サイトと共有秘密トークンで認証し、イベントを送り合う。
   送信は永続アウトボックス経由で、相手が落ちていても業務（会計・査定・支払い）は止まらず、
   復旧後に自動再送される。受信はイベントIDで冪等化し、二重在庫・二重ポイント・二重実績を防ぐ。
   会員連携（memberEnabled）有効時は会員統合のためパスワードハッシュ（平文ではない）も
   アウトボックス／SSO発行リクエスト内だけで相手サイトへ送る。本人確認書類・口座情報は
   絶対に同期しない（買取側では会員ごとに別途提出・登録が必要）。 */
const LINK_SITE = 'buyback';
function defaultLinkSettings() {
  return {
    peerUrl: '', secret: '', inventoryEnabled: false, memberEnabled: false,
    markupPercent: 130, // EC: 買取原価に対する推奨販売価格の倍率（%）
    buybackPointsEnabled: false, buybackPointEarnAmount: 100, buybackPointEarnPoints: 1, // 買取: 支払い完了時のポイント付与
    lastSyncAt: null, lastError: '', peerName: '',
  };
}
function ensureLink() {
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  const cur = (db.settings.link && typeof db.settings.link === 'object') ? db.settings.link : {};
  db.settings.link = Object.assign(defaultLinkSettings(), cur);
  const L = db.settings.link;
  if (typeof L.peerUrl !== 'string') L.peerUrl = '';
  if (typeof L.secret !== 'string') L.secret = '';
  L.inventoryEnabled = L.inventoryEnabled === true;
  L.memberEnabled = L.memberEnabled === true;
  if (!Number.isInteger(L.markupPercent) || L.markupPercent < 1 || L.markupPercent > 10000) L.markupPercent = 130;
  L.buybackPointsEnabled = L.buybackPointsEnabled === true;
  if (!Number.isInteger(L.buybackPointEarnAmount) || L.buybackPointEarnAmount < 1) L.buybackPointEarnAmount = 100;
  if (!Number.isInteger(L.buybackPointEarnPoints) || L.buybackPointEarnPoints < 1) L.buybackPointEarnPoints = 1;
  if (!Array.isArray(db.linkOutbox)) db.linkOutbox = [];
  if (!Array.isArray(db.linkInboxIds)) db.linkInboxIds = [];
  if (!Array.isArray(db.linkSentIds)) db.linkSentIds = [];
  if (!Array.isArray(db.linkActivity)) db.linkActivity = [];
  if (!Array.isArray(db.linkStockMirror)) db.linkStockMirror = [];
  if (!Array.isArray(db.linkSsoTokens)) db.linkSsoTokens = [];
  if (!Array.isArray(db.pointLedger)) db.pointLedger = [];
  return L;
}
function linkSettings() { return ensureLink(); }
function linkConfigured() { const L = linkSettings(); return !!(L.peerUrl && L.secret); }
function linkPeerUrlValid(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
    if (u.username || u.password) return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch { return null; }
}
function linkAdminView() {
  const L = linkSettings();
  return {
    site: LINK_SITE, peerUrl: L.peerUrl, secretSet: !!L.secret,
    secretLast4: L.secret ? L.secret.slice(-4) : '',
    inventoryEnabled: L.inventoryEnabled, memberEnabled: L.memberEnabled,
    markupPercent: L.markupPercent,
    buybackPointsEnabled: L.buybackPointsEnabled,
    buybackPointEarnAmount: L.buybackPointEarnAmount, buybackPointEarnPoints: L.buybackPointEarnPoints,
    lastSyncAt: L.lastSyncAt, lastError: L.lastError, peerName: L.peerName,
    pending: db.linkOutbox.length,
    pendingEvents: db.linkOutbox.slice(0, 50).map((e) => ({ eventId: e.eventId, type: e.type, attempts: e.attempts, lastError: e.lastError || '', createdAt: e.createdAt })),
    stockMirror: LINK_SITE === 'buyback' ? db.linkStockMirror : undefined,
  };
}
const LINK_MEMBER_TYPES = ['activity', 'points', 'profile', 'withdrawn', 'member-upsert'];
const LINK_INVENTORY_TYPES = ['inventory-in', 'inventory-reversal', 'stock-update'];
function linkTypeEnabled(type) {
  const L = linkSettings();
  if (LINK_MEMBER_TYPES.includes(type)) return L.memberEnabled;
  if (LINK_INVENTORY_TYPES.includes(type)) return L.inventoryEnabled;
  return false;
}
function enqueueLinkEvent(type, payload, eventId) {
  try {
    ensureLink();
    if (!linkConfigured() || !linkTypeEnabled(type)) return null;
    const id = String(eventId || (LINK_SITE + '-' + type + '-' + uid()));
    if (db.linkSentIds.includes(id)) return null;
    if (db.linkOutbox.some((e) => e.eventId === id)) return null;
    const ev = { eventId: id, type, payload: payload || {}, attempts: 0, nextRetryAt: 0, lastError: '', createdAt: new Date().toISOString() };
    db.linkOutbox.push(ev);
    saveDB();
    setImmediate(() => { processLinkOutbox().catch(() => {}); });
    return ev;
  } catch (e) { console.error('連携イベントのキュー投入に失敗しました:', e); return null; }
}
function linkHttpPost(urlStr, secret, bodyObj) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const body = JSON.stringify(bodyObj);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname, port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST', timeout: 8000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'x-link-secret': secret },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 200000) req.destroy(); });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300 && parsed && parsed.ok) resolve(parsed);
        else reject(new Error((parsed && parsed.error) || ('相手サイトがエラー（' + res.statusCode + '）を返しました')));
      });
    });
    req.on('timeout', () => req.destroy(new Error('相手サイトへの接続がタイムアウトしました')));
    req.on('error', reject);
    req.end(body);
  });
}
let linkProcessing = false;
async function processLinkOutbox(force) {
  if (linkProcessing) return;
  ensureLink();
  if (!linkConfigured()) return;
  linkProcessing = true;
  try {
    const L = linkSettings();
    const base = linkPeerUrlValid(L.peerUrl);
    if (!base) { L.lastError = '相手サイトURLが不正です（httpsのみ。localhostのみhttp可）'; saveDB(); return; }
    for (const ev of [...db.linkOutbox]) {
      if (!force && ev.nextRetryAt && ev.nextRetryAt > Date.now()) continue;
      try {
        await linkHttpPost(base + '/api/link/event', L.secret, { eventId: ev.eventId, type: ev.type, payload: ev.payload, source: LINK_SITE });
        db.linkOutbox = db.linkOutbox.filter((e) => e.eventId !== ev.eventId);
        db.linkSentIds.push(ev.eventId);
        if (db.linkSentIds.length > 2000) db.linkSentIds = db.linkSentIds.slice(-2000);
        L.lastSyncAt = new Date().toISOString(); L.lastError = '';
      } catch (e) {
        ev.attempts = (ev.attempts || 0) + 1;
        ev.lastError = String(e && e.message || e).slice(0, 300);
        ev.nextRetryAt = Date.now() + Math.min(300, 5 * Math.pow(2, Math.min(ev.attempts, 6))) * 1000;
        L.lastError = ev.lastError;
      }
      saveDB();
    }
  } finally { linkProcessing = false; }
}
const linkTimer = setInterval(() => { processLinkOutbox().catch(() => {}); }, 15000);
if (linkTimer.unref) linkTimer.unref();
const linkRate = new Map();
function linkAuth(req, res) {
  ensureLink();
  const ip = String(req.socket && req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const bucket = linkRate.get(ip) || { start: now, count: 0, fails: 0 };
  if (now - bucket.start > 60000) { bucket.start = now; bucket.count = 0; bucket.fails = 0; }
  bucket.count += 1;
  linkRate.set(ip, bucket);
  if (bucket.count > 600 || bucket.fails > 60) { send(res, 429, { ok: false, error: '連携リクエストが多すぎます' }); return false; }
  const secret = linkSettings().secret;
  const given = String(req.headers['x-link-secret'] || '');
  const ok = !!secret && !!given && crypto.timingSafeEqual(
    crypto.createHash('sha256').update(given).digest(),
    crypto.createHash('sha256').update(secret).digest());
  if (!ok) { bucket.fails += 1; send(res, 401, { ok: false, error: '連携トークンが正しくありません' }); return false; }
  return true;
}
function linkEmailKey(email) { return String(email || '').trim().toLowerCase(); }
function linkPeerActivity(email) {
  ensureLink();
  const key = linkEmailKey(email);
  let count = 0, amount = 0;
  if (!key) return { count, amount };
  for (const a of db.linkActivity) {
    if (linkEmailKey(a.email) === key) { count += Number(a.countDelta) || 0; amount += Number(a.amountDelta) || 0; }
  }
  return { count: Math.max(0, count), amount: Math.max(0, amount) };
}
function linkEnqueueActivity(member, countDelta, amountDelta, refId) {
  if (!member || !member.email) return;
  enqueueLinkEvent('activity', { email: member.email, countDelta, amountDelta, source: LINK_SITE, refId },
    LINK_SITE + '-activity-' + refId + (countDelta < 0 ? '-reversal' : ''));
}
/* 旧 profile イベントの送信は member-upsert（下記）に統合した。受信側の profile 処理は
   旧バージョンから送られたイベント互換のため残している */
function linkEnqueueWithdrawn(email) {
  if (!email) return;
  enqueueLinkEvent('withdrawn', { email }, LINK_SITE + '-withdrawn-' + sha256(linkEmailKey(email)).slice(0, 24) + '-' + Date.now());
}
/* ---- 会員統合（member-upsert / SSO） ----
   買取側の会員レコードには郵便番号・都道府県の個別フィールドが無く住所は1文字列のため、
   送信ペイロードにも含めない（相手側の郵便番号・都道府県を空文字で消さないため）。
   受信時も郵便番号・都道府県は保存しない。本人確認（idVerify/idImage）・口座（bank/bankDetail）は
   送信ペイロードに含めず、受信側でも一切触らない。 */
const LINK_PASSHASH_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/i; // salt16バイトhex + ':' + scrypt64バイトhex（hashPassword と同形式）
function linkMemberPayload(member, reason) {
  const carry = rankCarryOf(member);
  return {
    email: member.email, passHash: member.passHash,
    name: member.name || '', phone: member.phone || '', address: member.address || '',
    nickname: member.nickname || '', emailVerified: true,
    // ランク実績の繰り越し（複製引き継ぎ分）も同期する。受信側は項目ごとに大きい方を
    // 採る（max）ため、小さい値で相手の繰り越しを下げることはない
    rankCarryCount: carry.count, rankCarryAmount: carry.amount,
    reason, updatedAt: new Date().toISOString(),
  };
}
function linkEnqueueMemberUpsert(member, reason) {
  if (!member || member.withdrawn || !member.email || !member.passHash) return null;
  if (!linkConfigured() || !linkSettings().memberEnabled) return null;
  const ev = enqueueLinkEvent('member-upsert', linkMemberPayload(member, reason),
    LINK_SITE + '-member-upsert-' + member.id + '-' + Date.now() + '-' + uid());
  if (ev) { member.linkSyncHash = member.passHash; saveDB(); }
  return ev;
}
function linkActiveMemberByEmail(email) {
  const key = linkEmailKey(email);
  return db.members.find((m) => !m.withdrawn && linkEmailKey(m.email) === key) || null;
}
/* 退会済み会員の痕跡（tombstone）：退会時に元のメールは匿名化されるため、
   元メールのハッシュで照合して「退会後の遅延upsert／SSOで会員が復活」しないようにする。
   同じメールで再登録した有効な会員がいる場合はそちらが優先される（upsert受信側で判定） */
function linkWithdrawnTombstone(email) {
  const key = linkEmailKey(email);
  if (!key) return null;
  const hash = sha256(key);
  return db.members.find((m) => m.withdrawn
    && (linkEmailKey(m.email) === key || m.linkWithdrawnEmailHash === hash)) || null;
}
function linkPruneSsoTokens() {
  ensureLink();
  const now = Date.now();
  db.linkSsoTokens = db.linkSsoTokens.filter((t) => t && typeof t.tokenHash === 'string' && Number(t.expiresAt) > now);
  return db.linkSsoTokens;
}
function linkDeleteSsoTokensForEmail(email) {
  ensureLink();
  const key = linkEmailKey(email);
  db.linkSsoTokens = db.linkSsoTokens.filter((t) => linkEmailKey(t && t.email) !== key);
}
/* member-upsert 受信（SSO発行でも共用）。本人確認・口座情報には一切触らない。
   戻り値 {applied, created?, reason?}。不正なメール／パスワードハッシュは例外（400） */
function linkApplyMemberUpsert(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const emailRaw = String(p.email || '').trim();
  const email = linkEmailKey(emailRaw);
  if (!email || email.length > 200 || !emailAddrOk(emailRaw)) throw new Error('メールアドレスが不正です');
  if (typeof p.passHash !== 'string' || !LINK_PASSHASH_RE.test(p.passHash)) throw new Error('会員連携データが不正です');
  const updatedAt = (typeof p.updatedAt === 'string' && Number.isFinite(Date.parse(p.updatedAt))) ? p.updatedAt : null;
  const cap = (v, n) => String(v == null ? '' : v).slice(0, n);
  const nick = [...cap(p.nickname, 100).replace(/[\u0000-\u001F\u007F]/g, '').trim()].slice(0, 20).join('');
  // ランク繰り越しの受信値：整数・範囲内のときだけ採用し、不正・欠落は「無し」として
  // 既存値を変えない（旧バージョンの相手から届いても繰り越しが消えない）
  const carryIn = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max) ? v : null;
  const inCarryCount = carryIn(p.rankCarryCount, 10000000);
  const inCarryAmount = carryIn(p.rankCarryAmount, 1000000000000000);
  const member = linkActiveMemberByEmail(email);
  if (!member) {
    if (linkWithdrawnTombstone(email)) return { applied: false, reason: 'withdrawn' };
    const now = new Date().toISOString();
    const created = {
      id: uid(), memberNumber: nextMemberNumber(),
      name: cap(p.name, 100), nickname: nick, rankingOptOut: false,
      email: emailRaw, phone: cap(p.phone, 50), address: cap(p.address, 300),
      bank: '', bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '',
      rankCarryCount: inCarryCount || 0, rankCarryAmount: inCarryAmount || 0,
      passHash: p.passHash, createdAt: now, agreedAt: now,
      emailVerifiedAt: p.emailVerified === true ? now : null,
      linkCreated: true, linkUpdatedAt: updatedAt || now, linkSyncHash: p.passHash,
    };
    db.members.push(created);
    return { applied: true, created: true, member: created };
  }
  if (updatedAt && member.linkUpdatedAt && updatedAt < member.linkUpdatedAt) {
    return { applied: false, reason: 'stale', member };
  }
  if (p.name !== undefined && String(p.name).trim()) member.name = cap(p.name, 100);
  if (p.phone !== undefined && String(p.phone).trim()) member.phone = cap(p.phone, 50);
  if (p.address !== undefined) member.address = cap(p.address, 300);
  if (p.nickname !== undefined) member.nickname = nick;
  if (p.emailVerified === true && !member.emailVerifiedAt) member.emailVerifiedAt = new Date().toISOString();
  /* 一括同期（keepExistingPassword=true）では相手に既にある会員のパスワードを
     上書きしない（プロフィールだけ更新し、相手側の現行パスワードを保持する）。
     通常のログイン同期・パスワード変更同期は従来どおり上書きして統一する */
  if (p.keepExistingPassword !== true) member.passHash = p.passHash;
  // ランク繰り越しは項目ごとに大きい方を採る（max）。相手の小さい値でこちらの
  // 繰り越しを下げず、複製先で積み上がった分は一括同期・ログイン同期で伝わる
  if (inCarryCount !== null) member.rankCarryCount = Math.max(rankCarryOf(member).count, inCarryCount);
  if (inCarryAmount !== null) member.rankCarryAmount = Math.max(rankCarryOf(member).amount, inCarryAmount);
  member.linkUpdatedAt = updatedAt || new Date().toISOString();
  member.linkSyncHash = member.passHash;
  return { applied: true, created: false, member };
}
function linkApplyMemberEvent(type, payload) {
  const email = linkEmailKey(payload && payload.email);
  if (!email || email.length > 200) throw new Error('メールアドレスが不正です');
  const member = db.members.find((m) => !m.withdrawn && linkEmailKey(m.email) === email);
  if (type === 'activity') {
    const countDelta = Number(payload.countDelta), amountDelta = Number(payload.amountDelta);
    if (!Number.isInteger(countDelta) || Math.abs(countDelta) > 1000 || !Number.isInteger(amountDelta) || Math.abs(amountDelta) > 1000000000) throw new Error('実績データが不正です');
    db.linkActivity.push({ email, countDelta, amountDelta, source: String(payload.source || '').slice(0, 20), refId: String(payload.refId || '').slice(0, 100), createdAt: new Date().toISOString() });
    return { applied: true };
  }
  if (type === 'points') {
    const points = Number(payload.points);
    if (!Number.isInteger(points) || points === 0 || Math.abs(points) > 10000000) throw new Error('ポイントデータが不正です');
    const entry = {
      id: uid(), memberId: member ? member.id : null, email,
      memberNumber: member ? (member.memberNumber || '') : '',
      type: ['grant', 'use', 'adjust', 'void'].includes(payload.pointType) ? payload.pointType : 'adjust',
      points, purchaseAmount: payload.purchaseAmount == null ? null : Number(payload.purchaseAmount),
      earnAmount: null, earnPoints: null,
      memo: String(payload.memo || '連携ポイント').slice(0, 200),
      balanceAfter: 0, createdAt: new Date().toISOString(),
      linkOrigin: String(payload.source || 'peer'), linkEventId: String(payload.refEventId || ''),
    };
    db.pointLedger.push(entry);
    entry.balanceAfter = member ? pointBalanceOf(member.id) : db.pointLedger.filter((e) => linkEmailKey(e.email) === email).reduce((s, e) => s + (Number(e.points) || 0), 0);
    return { applied: true, balance: entry.balanceAfter };
  }
  if (type === 'profile') {
    if (!member) return { applied: false, reason: '相手サイトに同じメールの会員がいません' };
    if (payload.name) member.name = String(payload.name).slice(0, 100);
    if (payload.phone) member.phone = String(payload.phone).slice(0, 50);
    if (payload.address !== undefined) member.address = String(payload.address || '').slice(0, 300);
    if (payload.postal !== undefined && 'postal' in member) member.postal = String(payload.postal || '').slice(0, 20);
    if (payload.prefecture !== undefined && 'prefecture' in member) member.prefecture = String(payload.prefecture || '').slice(0, 20);
    return { applied: true };
  }
  if (type === 'member-upsert') {
    const r = linkApplyMemberUpsert(payload);
    return { applied: r.applied, created: !!r.created, ...(r.reason ? { reason: r.reason } : {}) };
  }
  if (type === 'withdrawn') {
    // 相手サイトで退会したらこちらも同じ匿名化を適用する（申込・メッセージ履歴の匿名化、
    // 本人確認画像の削除、口座情報の消去、セッション無効化、SSOトークン削除を含む）。
    // 進行中の申込がある場合の退会ブロックは本人の退会手続き側だけの判定で、連携受信では適用しない
    linkDeleteSsoTokensForEmail(email);
    if (!member) return { applied: false };
    member.linkWithdrawnPeer = true; member.linkWithdrawnPeerAt = new Date().toISOString();
    anonymizeWithdrawnMember(member, email);
    return { applied: true };
  }
  throw new Error('不明な連携イベントです');
}
route('POST', '/api/link/ping', async (req, res) => {
  if (!linkAuth(req, res)) return;
  send(res, 200, { ok: true, site: LINK_SITE, shopName: db.settings.shopName || '' });
});
route('POST', '/api/link/event', async (req, res) => {
  if (!linkAuth(req, res)) return;
  const b = await readBody(req);
  const eventId = String(b.eventId || '').slice(0, 200);
  const type = String(b.type || '');
  if (!eventId || ![...LINK_MEMBER_TYPES, ...LINK_INVENTORY_TYPES].includes(type)) {
    return send(res, 400, { ok: false, error: '連携イベントが不正です' });
  }
  ensureLink();
  if (db.linkInboxIds.includes(eventId)) return send(res, 200, { ok: true, duplicate: true });
  if (!linkTypeEnabled(type)) return send(res, 400, { ok: false, error: 'この連携は相手サイトで無効です（在庫連携／会員連携を有効にしてください）' });
  try {
    const result = LINK_MEMBER_TYPES.includes(type)
      ? linkApplyMemberEvent(type, b.payload || {})
      : handleLinkInventoryEvent(type, b.payload || {});
    db.linkInboxIds.push(eventId);
    if (db.linkInboxIds.length > 5000) db.linkInboxIds = db.linkInboxIds.slice(-5000);
    const L = linkSettings();
    L.lastSyncAt = new Date().toISOString(); L.lastError = '';
    saveDB();
    send(res, 200, { ok: true, ...result });
  } catch (e) {
    send(res, 400, { ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
});
/* 会員統合SSO：相手サイトからの一回限りトークン発行（連携認証必須）。
   本体は member-upsert と同じ会員ペイロード。会員が無ければ作成し、退会済みなら発行しない */
route('POST', '/api/link/sso-issue', async (req, res) => {
  if (!linkAuth(req, res)) return;
  if (!linkSettings().memberEnabled) return send(res, 400, { ok: false, error: '会員連携が無効です' });
  const b = await readBody(req);
  let r;
  try { r = linkApplyMemberUpsert(b || {}); }
  catch (e) { return send(res, 400, { ok: false, error: String(e && e.message || e).slice(0, 300) }); }
  if (!r.member || r.member.withdrawn || r.reason === 'withdrawn') {
    return send(res, 400, { ok: false, error: 'この会員では自動ログインできません' });
  }
  linkPruneSsoTokens();
  const token = crypto.randomBytes(32).toString('hex');
  db.linkSsoTokens.push({ tokenHash: sha256(token), email: linkEmailKey(r.member.email), expiresAt: Date.now() + 60000, used: false });
  if (db.linkSsoTokens.length > 1000) db.linkSsoTokens = db.linkSsoTokens.slice(-1000);
  saveDB();
  send(res, 200, { ok: true, token });
});
/* 会員統合SSO：ログイン中の会員が相手サイトへの自動ログインURLを受け取る。
   相手サイトに接続できない場合は502を返し、画面側は通常の切替リンクへフォールバックする */
route('POST', '/api/member/sso-link', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const L = linkSettings();
  if (!linkConfigured() || !L.memberEnabled) return send(res, 400, { ok: false, error: '会員連携が無効です' });
  const base = linkPeerUrlValid(L.peerUrl);
  if (!base) return send(res, 502, { ok: false, error: '相手サイトURLが不正です' });
  try {
    const r = await linkHttpPost(base + '/api/link/sso-issue', L.secret, linkMemberPayload(m, 'sso'));
    if (!r || !/^[0-9a-f]{64}$/.test(String(r.token || ''))) throw new Error('相手サイトの応答が不正です');
    m.linkSyncHash = m.passHash; saveDB();
    send(res, 200, { ok: true, url: base + '/#sso=' + r.token });
  } catch (e) {
    send(res, 502, { ok: false, error: '相手サイトへ接続できませんでした：' + String(e && e.message || e).slice(0, 200) });
  }
});
/* 会員統合SSO：ワンタイムトークンでログインする。失敗理由は会員有無を漏らさないよう一律にする */
const ssoLoginRate = new Map();
route('POST', '/api/member/sso-login', async (req, res) => {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || String(req.socket && req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const bucket = ssoLoginRate.get(ip) || { start: now, count: 0 };
  if (now - bucket.start > 60000) { bucket.start = now; bucket.count = 0; }
  bucket.count += 1; ssoLoginRate.set(ip, bucket);
  if (bucket.count > 30) return send(res, 429, { ok: false, error: 'リクエストが多すぎます。時間をおいて再度お試しください' });
  const fail = () => send(res, 401, { ok: false, error: '自動ログインできませんでした' });
  if (!linkConfigured() || !linkSettings().memberEnabled) return fail();
  const b = await readBody(req);
  const token = String(b.token || '');
  if (!/^[0-9a-f]{64}$/.test(token)) return fail();
  linkPruneSsoTokens();
  const given = Buffer.from(sha256(token), 'hex');
  let rec = null;
  for (const t of db.linkSsoTokens) {
    const stored = Buffer.from(String(t.tokenHash || ''), 'hex');
    if (stored.length === given.length && crypto.timingSafeEqual(stored, given)) { rec = t; break; }
  }
  if (!rec || rec.used || Number(rec.expiresAt) <= Date.now()) return fail();
  rec.used = true; // セッション発行より前に使用済みにする（後の失敗でも再利用不可）
  saveDB();
  const m = linkActiveMemberByEmail(rec.email);
  if (!m) return fail();
  send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m) });
});
/* ランク設定の手動取り込み（自動同期はしない）：相手サイトへ共通項目だけを返す。
   会員連携（memberEnabled）が有効なときだけ使える。買取固有の bonusPercent/perks は含めない */
route('POST', '/api/link/rank-settings', async (req, res) => {
  if (!linkAuth(req, res)) return;
  if (!linkConfigured() || !linkSettings().memberEnabled) return send(res, 400, { ok: false, error: '会員連携が無効です' });
  await readBody(req);
  send(res, 200, {
    ok: true, site: LINK_SITE,
    tiers: rankTiersView().map((t) => ({ id: t.id, name: t.name, minCount: t.minCount, minAmount: t.minAmount, icon: t.icon || '' })),
  });
});
/* 相手サイトのランクアイコンをダウンロードする（JPEG/PNG・5MBまで・8秒）。
   アイコンパスは /uploads/ 配下のファイル名のみ許可し、相手サイト以外へは接続しない */
function linkDownloadRankIcon(base, iconPath) {
  return new Promise((resolve, reject) => {
    if (!/^\/uploads\/[A-Za-z0-9._-]+$/.test(String(iconPath || ''))) return reject(new Error('アイコンのパスが不正です'));
    let u;
    try { u = new URL(base + iconPath); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: 8000 }, (resp) => {
      if (resp.statusCode !== 200) { resp.resume(); return reject(new Error('アイコンを取得できませんでした（' + resp.statusCode + '）')); }
      const chunks = []; let size = 0;
      resp.on('data', (c) => {
        size += c.length;
        if (size > 5 * 1024 * 1024) { req.destroy(new Error('アイコン画像が大きすぎます（5MBまで）')); return; }
        chunks.push(c);
      });
      resp.on('end', () => {
        const buf = Buffer.concat(chunks);
        const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        if (!isPng && !isJpeg) return reject(new Error('アイコンはJPEG/PNG画像のみ対応しています'));
        resolve({ buf, ext: isPng ? 'png' : 'jpg' });
      });
    });
    req.on('timeout', () => req.destroy(new Error('アイコン取得がタイムアウトしました')));
    req.on('error', reject);
  });
}
route('GET', '/api/admin/link', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, link: linkAdminView() });
});
route('PUT', '/api/admin/link', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const L = linkSettings();
  if (b.peerUrl !== undefined) {
    const raw = String(b.peerUrl || '').trim();
    if (raw && !linkPeerUrlValid(raw)) return send(res, 400, { ok: false, error: '相手サイトURLは https:// で始まるURLを入力してください（localhostのみ http 可）' });
    L.peerUrl = raw ? linkPeerUrlValid(raw) : '';
  }
  if (b.secret !== undefined && String(b.secret).trim()) {
    const secret = String(b.secret).trim();
    if (secret.length < 16 || secret.length > 200) return send(res, 400, { ok: false, error: '連携トークンは16〜200文字で入力してください' });
    L.secret = secret;
  }
  if (b.inventoryEnabled !== undefined) L.inventoryEnabled = b.inventoryEnabled === true;
  if (b.memberEnabled !== undefined) L.memberEnabled = b.memberEnabled === true;
  if (b.markupPercent !== undefined) {
    const v = Number(b.markupPercent);
    if (!Number.isInteger(v) || v < 1 || v > 10000) return send(res, 400, { ok: false, error: '推奨価格の倍率は1〜10000%の整数で入力してください' });
    L.markupPercent = v;
  }
  if (b.buybackPointsEnabled !== undefined) L.buybackPointsEnabled = b.buybackPointsEnabled === true;
  if (b.buybackPointEarnAmount !== undefined) {
    const v = Number(b.buybackPointEarnAmount);
    if (!Number.isInteger(v) || v < 1) return send(res, 400, { ok: false, error: 'ポイント付与の金額は1円以上の整数で入力してください' });
    L.buybackPointEarnAmount = v;
  }
  if (b.buybackPointEarnPoints !== undefined) {
    const v = Number(b.buybackPointEarnPoints);
    if (!Number.isInteger(v) || v < 1) return send(res, 400, { ok: false, error: '付与ポイントは1以上の整数で入力してください' });
    L.buybackPointEarnPoints = v;
  }
  saveDB();
  setImmediate(() => { processLinkOutbox().catch(() => {}); });
  send(res, 200, { ok: true, link: linkAdminView() });
});
route('POST', '/api/admin/link/generate-secret', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const L = linkSettings();
  L.secret = crypto.randomBytes(24).toString('hex');
  saveDB();
  // 生成直後の1回だけ平文を返す（相手サイトへ貼り付けるため）。以降は末尾4文字のみ表示
  send(res, 200, { ok: true, secret: L.secret, link: linkAdminView() });
});
route('POST', '/api/admin/link/test', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const L = linkSettings();
  const base = linkPeerUrlValid(L.peerUrl);
  if (!base || !L.secret) return send(res, 400, { ok: false, error: '相手サイトURLと連携トークンを設定してください' });
  try {
    const r = await linkHttpPost(base + '/api/link/ping', L.secret, { source: LINK_SITE });
    L.peerName = String(r.shopName || ''); L.lastSyncAt = new Date().toISOString(); L.lastError = '';
    saveDB();
    send(res, 200, { ok: true, peerSite: r.site, peerName: L.peerName, link: linkAdminView() });
  } catch (e) {
    L.lastError = String(e && e.message || e).slice(0, 300); saveDB();
    send(res, 502, { ok: false, error: '接続できませんでした：' + L.lastError, link: linkAdminView() });
  }
});
route('POST', '/api/admin/link/retry', async (req, res) => {
  if (!needAdmin(req, res)) return;
  for (const ev of db.linkOutbox) ev.nextRetryAt = 0;
  saveDB();
  await processLinkOutbox(true);
  send(res, 200, { ok: true, link: linkAdminView() });
});
/* 既存会員を今すぐ同期（一括同期）：ログインしない既存会員は通常のログイン同期では
   相手サイトに作られないため、管理画面から全会員（退会済みを除く）を一括送信する。
   既存の member-upsert イベントを1会員ずつ同期送信し（アウトボックスには積まず、
   その場で作成／更新／失敗を数える）、ペイロードに keepExistingPassword=true を付ける。
   相手に無い会員はパスワードハッシュ・プロフィール・ニックネーム・メール認証状態で
   作成され、相手に既にある会員はプロフィールだけ更新されてパスワードは上書きされない。
   部分失敗でも残りを継続し、失敗理由を返す。会員連携が無効・未設定なら拒否する */
route('POST', '/api/admin/link/sync-members', async (req, res) => {
  if (!needAdmin(req, res)) return;
  await readBody(req);
  const L = linkSettings();
  if (!linkConfigured() || !L.memberEnabled) {
    return send(res, 400, { ok: false, error: '既存会員の一括同期は、相手サイトURL・連携トークンを設定し、会員連携を有効にすると使えます' });
  }
  const base = linkPeerUrlValid(L.peerUrl);
  if (!base) return send(res, 400, { ok: false, error: '相手サイトURLが不正です（httpsのみ。localhostのみhttp可）' });
  const targets = db.members.filter((m) => !m.withdrawn);
  let created = 0, updated = 0;
  const failures = [];
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const m = targets[cursor++];
      if (!m.email || !m.passHash) {
        failures.push({ email: m.email || '', error: 'メールアドレスまたはパスワードが未設定のため送信できません' });
        continue;
      }
      const payload = {
        ...linkMemberPayload(m, 'bulk-sync'),
        emailVerified: !!m.emailVerifiedAt, // 実際の認証状態を送る（通常同期の固定値trueとは変える）
        keepExistingPassword: true,
      };
      try {
        const r = await linkHttpPost(base + '/api/link/event', L.secret, {
          eventId: LINK_SITE + '-member-bulk-sync-' + m.id + '-' + Date.now() + '-' + uid(),
          type: 'member-upsert', payload, source: LINK_SITE,
        });
        if (r && r.applied === false) {
          failures.push({ email: m.email, error: r.reason === 'withdrawn' ? '相手サイトで退会済みのため同期されませんでした' : '相手サイトで同期されませんでした（' + String(r.reason || '理由不明') + '）' });
          continue;
        }
        if (r && r.created) created++; else updated++;
        // 同期済みとして記録し、次回ログイン時の自動同期で相手のパスワードを上書きしないようにする
        m.linkSyncHash = m.passHash;
      } catch (e) {
        failures.push({ email: m.email, error: String(e && e.message || e).slice(0, 300) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, targets.length) }, () => worker()));
  if (created || updated) { L.lastSyncAt = new Date().toISOString(); L.lastError = ''; }
  else if (failures.length) L.lastError = failures[0].error;
  saveDB();
  send(res, 200, {
    ok: true, total: targets.length, created, updated,
    failed: failures.length, failures: failures.slice(0, 50),
  });
});
/* ランク設定の手動取り込み：相手サイトの段数・名前・条件（共通項目）へ合わせる。
   買取固有の bonusPercent/perks は既存値を保持する（同じIDの段を優先し、無ければ同じ段位置、
   どちらも無ければ bonus 0 / perks ''。先頭段のアップ率は通常保存と同じく0%固定）。
   買取側には商品の最低ランク等の参照が無く、申込のランクは査定時点のスナップショット
   （rankTierId/rankTierName/rankBonusPercent）のため、段の削除で壊れる参照は無い。
   検証や相手接続に失敗した場合は現在のランク設定を一切変更しない */
route('POST', '/api/admin/link/import-ranks', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (b.confirm !== true) return send(res, 400, { ok: false, error: '取り込みの確認が必要です' });
  const L = linkSettings();
  if (!linkConfigured() || !L.memberEnabled) return send(res, 400, { ok: false, error: 'ランク設定の取り込みは、相手サイトURL・連携トークンを設定し、会員連携を有効にすると使えます' });
  const base = linkPeerUrlValid(L.peerUrl);
  if (!base) return send(res, 400, { ok: false, error: '相手サイトURLが不正です（httpsのみ。localhostのみhttp可）' });
  let peer;
  try {
    peer = await linkHttpPost(base + '/api/link/rank-settings', L.secret, { source: LINK_SITE });
  } catch (e) {
    L.lastError = String(e && e.message || e).slice(0, 300); saveDB();
    return send(res, 502, { ok: false, error: '相手サイトからランク設定を取得できませんでした：' + L.lastError });
  }
  const src = peer && peer.tiers;
  const invalid = (msg) => send(res, 400, { ok: false, error: '相手サイトのランク設定が不正です：' + msg });
  if (!Array.isArray(src) || src.length < RANK_TIER_MIN || src.length > RANK_TIER_MAX) {
    return invalid(`ランクは${RANK_TIER_MIN}〜${RANK_TIER_MAX}段階である必要があります`);
  }
  const seenIds = new Set();
  const validated = [];
  for (let i = 0; i < src.length; i++) {
    const t = (src[i] && typeof src[i] === 'object') ? src[i] : {};
    const id = typeof t.id === 'string' ? t.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return invalid('ランクIDの形式が不正です');
    if (seenIds.has(id)) return invalid('ランクIDが重複しています');
    seenIds.add(id);
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name || name.length > 20) return invalid('ランク名は1〜20文字である必要があります');
    let minCount = 0, minAmount = 0; // 先頭段は通常保存と同じく 0件／¥0 に固定する
    if (i > 0) {
      if (!Number.isInteger(t.minCount) || t.minCount < 0 || t.minCount > RANK_MIN_COUNT_MAX) return invalid(`「${name}」の条件（件数）が不正です`);
      if (!Number.isInteger(t.minAmount) || t.minAmount < 0 || t.minAmount > RANK_MIN_AMOUNT_MAX) return invalid(`「${name}」の条件（累計金額）が不正です`);
      minCount = t.minCount; minAmount = t.minAmount;
      const prev = validated[i - 1];
      if (minCount < prev.minCount || minAmount < prev.minAmount) return invalid(`「${name}」の条件が下のランク未満です`);
    }
    validated.push({ id, name, minCount, minAmount, icon: typeof t.icon === 'string' ? t.icon : '' });
  }
  const curTiers = normalizeRankTiers(db.rankTiers);
  const warnings = [];
  const iconCache = new Map(); // 同じアイコンパスは1回だけ取得し、段ごとに別ファイルで保存する
  const tiers = [];
  for (let i = 0; i < validated.length; i++) {
    const t = validated[i];
    const keep = curTiers.find((x) => x.id === t.id) || curTiers[i] || null;
    let icon = '';
    if (t.icon) {
      try {
        if (!iconCache.has(t.icon)) iconCache.set(t.icon, await linkDownloadRankIcon(base, t.icon));
        const dl = iconCache.get(t.icon);
        const fname = `rank-icon-${t.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${dl.ext}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, fname), dl.buf);
        icon = '/uploads/' + fname;
      } catch (e) {
        icon = keep ? (keep.icon || '') : '';
        warnings.push(`ランク「${t.name}」のアイコンを取り込めませんでした（${String(e && e.message || e).slice(0, 120)}）。${icon ? '既存のアイコンを保持しました' : 'アイコンなしで取り込みました'}`);
      }
    }
    tiers.push({
      id: t.id, name: t.name, minCount: t.minCount, minAmount: t.minAmount,
      bonusPercent: i === 0 ? 0 : (keep ? keep.bonusPercent : 0),
      perks: keep ? keep.perks : '',
      icon,
    });
  }
  // 使われなくなった旧アイコン画像を掃除する（保持・再利用されたものは消さない）
  const reusedIcons = new Set(tiers.map((t) => t.icon).filter(Boolean));
  for (const t of curTiers) if (t.icon && !reusedIcons.has(t.icon)) deleteUploadFile(t.icon);
  db.rankTiers = tiers;
  L.lastSyncAt = new Date().toISOString(); L.lastError = '';
  saveDB();
  send(res, 200, { ok: true, rankTiers: rankTiersView(), warnings });
});
function resetLinkSettings() {
  ensureLink();
  db.settings.link = defaultLinkSettings();
  db.linkOutbox = []; db.linkInboxIds = []; db.linkSentIds = [];
  db.linkActivity = []; db.linkStockMirror = []; db.linkSsoTokens = [];
}


/* 買取側の在庫連携：支払い完了した申込の明細を販売サイトへ送り、
   販売サイトからの在庫状況（ミラー）を受け取る。画像は送らない。 */
function handleLinkInventoryEvent(type, payload) {
  if (type !== 'stock-update') throw new Error('買取サイトは在庫入出庫の受信に対応していません');
  const linkKey = String(payload.linkKey || '').slice(0, 200);
  if (!linkKey) throw new Error('在庫連携データが不正です');
  let row = db.linkStockMirror.find((r) => r.linkKey === linkKey);
  if (!row) { row = { linkKey }; db.linkStockMirror.push(row); }
  row.name = String(payload.name || '').slice(0, 200);
  row.stock = Math.max(0, Math.floor(Number(payload.stock) || 0));
  row.active = payload.active === true;
  row.draft = payload.draft === true;
  row.price = payload.price == null ? null : Math.max(0, Math.floor(Number(payload.price) || 0));
  row.barcode = String(payload.barcode || '').slice(0, 50);
  row.updatedAt = new Date().toISOString();
  return { applied: true };
}
function linkKeyForLine(app, x) {
  const item = (app.items || [])[x.itemIndex] || {};
  const kind = item.kind || 'raw';
  const grade = x.grade || '';
  if (item.cardId) return 'card:' + item.cardId + ':' + kind + ':' + grade;
  return 'free:' + sha256(String(x.name || item.name || '') + '|' + kind + '|' + grade).slice(0, 16) + ':' + kind + ':' + grade;
}
function linkInventoryPayload(app, x) {
  const item = (app.items || [])[x.itemIndex] || {};
  const card = item.cardId ? db.cards.find((c) => c.id === item.cardId) : null;
  return {
    linkKey: linkKeyForLine(app, x),
    name: x.name || item.name || '',
    kind: item.kind || 'raw', kindLabel: kindDef(item.kind || 'raw').label,
    grade: x.grade || '', qty: 1,
    assessedPrice: Math.max(0, Math.floor(Number(x.price) || 0)),
    barcode: card ? (card.barcodeNumber || '') : '',
    applicationNumber: app.number,
    // 画像（カード画像・査定写真）は意図的に含めない。販売側で店舗が設定する
  };
}
function linkApplicationPaid(app) {
  try {
    if (!app || app.status !== '支払い完了') return;
    (app.assessmentItems || []).forEach((x, idx) => {
      if (x.returnStatus) return;
      enqueueLinkEvent('inventory-in', linkInventoryPayload(app, x), 'buyback-inv-' + app.id + '-' + idx);
    });
    const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
    if (member && !member.withdrawn) {
      linkEnqueueActivity(member, 1, yen(app.paidAmount != null ? app.paidAmount : payableAmount(app)), app.id);
      const L = linkSettings();
      if (L.memberEnabled && L.buybackPointsEnabled && !app.linkPointsGranted) {
        const amount = yen(app.paidAmount != null ? app.paidAmount : payableAmount(app));
        const pts = Math.floor(amount / L.buybackPointEarnAmount) * L.buybackPointEarnPoints;
        if (pts >= 1) {
          addPointEntry(member, 'grant', pts, amount, '買取成立 ' + app.number,
            { earnAmount: L.buybackPointEarnAmount, earnPoints: L.buybackPointEarnPoints });
          app.linkPointsGranted = pts;
        }
      }
    }
  } catch (e) { console.error('連携送信の準備に失敗しました:', e); }
}
function linkApplicationReversed(app) {
  try {
    if (!app || app.linkReversed) return;
    app.linkReversed = true;
    (app.assessmentItems || []).forEach((x, idx) => {
      if (x.returnStatus) return;
      enqueueLinkEvent('inventory-reversal', { linkKey: linkKeyForLine(app, x), qty: 1, applicationNumber: app.number },
        'buyback-invrev-' + app.id + '-' + idx);
    });
    const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
    if (member) {
      linkEnqueueActivity(member, -1, -yen(app.paidAmount != null ? app.paidAmount : payableAmount(app)), app.id);
      if (app.linkPointsGranted > 0 && !member.withdrawn) {
        addPointEntry(member, 'adjust', -app.linkPointsGranted, null, '買取取消 ' + app.number, null);
        app.linkPointsGranted = 0;
      }
    }
  } catch (e) { console.error('連携取消の送信準備に失敗しました:', e); }
}
/* 買取側ポイント台帳（販売サイトと共有。残高は台帳合計、メール一致でも数える） */
function pointBalanceOf(memberId) {
  ensureLink();
  const member = db.members.find((m) => m.id === memberId);
  const email = member ? linkEmailKey(member.email) : '';
  return db.pointLedger.reduce((sum, e) =>
    sum + ((e.memberId === memberId || (!e.memberId && email && linkEmailKey(e.email) === email)) ? (Number(e.points) || 0) : 0), 0);
}
function pointHistoryOf(memberId) {
  ensureLink();
  const member = db.members.find((m) => m.id === memberId);
  const email = member ? linkEmailKey(member.email) : '';
  return db.pointLedger.map((e, i) => ({ e, i }))
    .filter((x) => x.e.memberId === memberId || (!x.e.memberId && email && linkEmailKey(x.e.email) === email))
    .sort((a, b) => String(b.e.createdAt).localeCompare(String(a.e.createdAt)) || b.i - a.i).map((x) => x.e)
    .map((e) => ({
      id: e.id, type: e.type, points: Number(e.points) || 0,
      purchaseAmount: e.purchaseAmount == null ? null : Number(e.purchaseAmount),
      memo: e.memo || '', balanceAfter: Number(e.balanceAfter) || 0, createdAt: e.createdAt,
    }));
}
function addPointEntry(member, type, points, purchaseAmount, memo, rate) {
  ensureLink();
  const entry = {
    id: uid(), memberId: member.id, email: member.email || '', memberNumber: member.memberNumber || '',
    type, points, purchaseAmount: purchaseAmount == null ? null : purchaseAmount,
    earnAmount: rate ? rate.earnAmount : null, earnPoints: rate ? rate.earnPoints : null,
    memo: String(memo || '').slice(0, 200),
    balanceAfter: pointBalanceOf(member.id) + points,
    createdAt: new Date().toISOString(),
  };
  db.pointLedger.push(entry);
  enqueueLinkEvent('points', {
    email: member.email, points, pointType: type, purchaseAmount: entry.purchaseAmount,
    memo: entry.memo, source: 'buyback', refEventId: entry.id,
  }, 'buyback-points-' + entry.id);
  return entry;
}

/* ---- 公開・会員 API ---- */
route('GET', '/api/public', async (req, res) => {
  const s = db.settings;
  send(res, 200, {
    ok: true,
    shop: { name: s.shopName, icon: imageUrlOrEmpty(s.shopIcon), headerDisplay: headerDisplay(), taxMode: taxModeOf(s.taxMode), address: s.address, hours: s.hours, permitNumber: s.permitNumber, shippingAddress: s.shippingAddress, sisterSiteUrl: linkSettings().peerUrl || '', memberLinkEnabled: linkConfigured() && linkSettings().memberEnabled, rankingEnabled: rankingEnabled() },
    cards: db.cards.filter((c) => c.active).map((c) => publicCard(c)),
    notices: sortNotices(db.notices.filter((n) => n.published)).map(publicNotice),
    categories: [...new Set(db.cards.map((c) => c.category).filter(Boolean))],
    rankTiers: rankTiersView(), badges: BADGES,
    memberRegisterEmailVerify: regVerifyActive(), // 会員登録時に認証コードを送るか（登録画面の案内表示用）
  });
});
/* ランキングAPI：管理設定でOFFのときは404（メニュー・ページも隠す）。
   ログイン中会員がいれば本人の順位・値を me に含める（未ログイン・無効トークンは
   ゲスト扱いで公開リストだけ返す）。実名・メール・会員IDは含めない */
route('GET', '/api/ranking', async (req, res) => {
  if (!rankingEnabled()) return send(res, 404, { ok: false, error: 'ランキングは現在表示されていません', rankingEnabled: false });
  const q = new URL(req.url, 'http://localhost').searchParams;
  const type = q.get('type') || 'amount';
  const period = q.get('period') || 'all';
  if (!RANKING_TYPES[type]) return send(res, 400, { ok: false, error: 'ランキングの種類が不正です' });
  if (!['all', 'month'].includes(period)) return send(res, 400, { ok: false, error: 'ランキングの期間が不正です' });
  const s = getSession(req, 'member');
  const me = s ? db.members.find((x) => x.id === s.ownerId && !x.withdrawn) : null;
  const view = rankingView(type, period, me || null);
  send(res, 200, { ok: true, type, period, unit: RANKING_TYPES[type].unit, entries: view.entries, me: view.me });
});
function memberEmailTaken(email) {
  return db.members.some((m) => m.email === email);
}
/* 会員レコードを作成する（認証コード確認後、または認証バイパス時の登録確定）。
   emailVerifiedAt は認証コードを確認できた場合のみ入り、それ以外は null（未認証） */
function completeRegistration(profile, emailVerifiedAt) {
  const m = { id: uid(), memberNumber: nextMemberNumber(), name: profile.name, nickname: profile.nickname || '', rankingOptOut: false, email: profile.email, phone: profile.phone, address: profile.address || '', bank: profile.bank || '', bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '', rankCarryCount: 0, rankCarryAmount: 0, passHash: profile.passHash, createdAt: new Date().toISOString(), agreedAt: profile.agreedAt || new Date().toISOString(), emailVerifiedAt: emailVerifiedAt || null };
  db.members.push(m); saveDB();
  emailMemberRegistered(m); // 登録完了メール（認証コード確認後・認証なし登録の両方。相手サイト自動作成では通らない）
  linkEnqueueMemberUpsert(m, 'register'); // 会員統合：相手サイトにも同じ会員を作成／更新する
  return m;
}
route('POST', '/api/member/register', async (req, res) => {
  const b = await readBody(req);
  if (!b.name || !b.email || !b.phone || !b.password || String(b.password).length < 4) return send(res, 400, { ok: false, error: '名前・メール・電話・4文字以上のパスワードが必要です' });
  // 利用規約・プライバシーポリシーへの同意は必須（クライアント側のチェックだけに頼らずサーバーでも検証する）
  if (b.agreed !== true) return send(res, 400, { ok: false, error: '利用規約とプライバシーポリシーへの同意が必要です' });
  const email = String(b.email).trim();
  if (memberEmailTaken(email)) return send(res, 400, { ok: false, error: 'そのメールアドレスは登録済みです' });
  // ニックネームは任意（ランキング等の表示名。未設定なら氏名マスク表示）
  const nick = validateNickname(b.nickname);
  if (nick.error) return send(res, 400, { ok: false, error: nick.error });
  // 住所・振込先は任意（登録後でもマイページから登録・変更できる）。
  // パスワードは仮登録の時点ですぐハッシュ化し、平文は保持・送信・記録しない
  const profile = {
    name: b.name, nickname: nick.value || '', email, phone: b.phone,
    address: typeof b.address === 'string' ? b.address.trim() : '',
    bank: typeof b.bank === 'string' ? b.bank.trim() : '',
    passHash: hashPassword(b.password), agreedAt: new Date().toISOString(),
  };
  await startRegistration(req, res, profile);
});
/* 会員プロフィールの編集：ログイン中の会員本人だけが、自分の氏名・ニックネーム・ランキング表示設定・電話・住所・振込先を変更できる（メールは変更対象外） */
route('PUT', '/api/member/profile', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  // ニックネーム・ランキング非表示は先に検証し、不正なら何も変更しない
  const nick = validateNickname(b.nickname);
  if (nick.error) return send(res, 400, { ok: false, error: nick.error });
  if (b.rankingOptOut !== undefined && typeof b.rankingOptOut !== 'boolean') return send(res, 400, { ok: false, error: 'ランキング表示設定が不正です' });
  if (nick.value !== undefined) m.nickname = nick.value;
  if (b.rankingOptOut !== undefined) m.rankingOptOut = b.rankingOptOut;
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
  // 項目別の口座情報が送られたらそちらを正とし、従来の bank 文字列も合成して同期する
  if (b.bankDetail !== undefined) {
    const bd = (b.bankDetail && typeof b.bankDetail === 'object') ? b.bankDetail : {};
    const clean = (v) => String(v == null ? '' : v).trim().slice(0, 100);
    m.bankDetail = { name: clean(bd.name), branch: clean(bd.branch), type: clean(bd.type), number: clean(bd.number), holder: clean(bd.holder) };
    m.bank = composeBank(m.bankDetail);
  } else if (b.bank !== undefined) {
    m.bank = String(b.bank).trim();
  }
  saveDB();
  linkEnqueueMemberUpsert(m, 'profile'); // 口座情報はペイロードに含めない
  send(res, 200, { ok: true, member: memberPublic(m) });
});
/* 本人確認書類の提出：会員本人が書類画像をアップロードする。
   画像は公開URLではなく専用ディレクトリ（id-docs）に推測不可能なファイル名で保存し、
   管理者だけが認証付きエンドポイントから閲覧できる。提出すると店舗の確認待ち（pending）になる。
   マイナンバーカードの裏面（個人番号）は扱わない前提で、UI側で表面のみと明記している */
route('POST', '/api/member/id-verify', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  if (!ID_DOC_TYPES.includes(b.docType)) return send(res, 400, { ok: false, error: '書類の種類を選んでください' });
  const mm = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.data || '');
  if (!mm) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です' });
  const ext = mm[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `id-${m.id}-${crypto.randomBytes(16).toString('hex')}.${ext}`;
  // 旧画像がある場合は削除して差し替える（確認待ちの再提出・確認済みからの再提出のどちらでも）
  deleteIdImage(m);
  fs.writeFileSync(path.join(ID_DOC_DIR, fname), Buffer.from(mm[2], 'base64'));
  m.idImage = fname;
  // 再提出の場合は確認済み状態をリセットし、店舗の再確認待ちに戻す
  m.idVerify = { status: 'pending', docType: b.docType, submittedAt: new Date().toISOString(), verifiedAt: '', method: '', rejectNote: '' };
  saveDB();
  send(res, 200, { ok: true, member: memberPublic(m) });
});
/* 退会（アカウント削除）：会員本人が現在のパスワードを再入力した場合のみ実行する。
   進行中（未完了）の買取申込がある会員は退会できない。
   退会時は会員レコードの個人情報を削除／匿名化し、パスワードハッシュも破棄してログイン不可にする。
   過去の申込履歴は店舗の記録として残すが、お客様情報スナップショットと承諾サインは匿名化・削除し、
   管理画面にも個人情報が残らないようにする。退会したメールアドレスでは再登録できる。 */
const WITHDRAWN_NAME = '退会済みのお客様';
const FINISHED_STATUSES = ['支払い完了', '辞退（返送）', 'キャンセル', '返送済み'];
/* 退会時の匿名化（本人の退会手続きと、相手サイトからの withdrawn 連携受信で共用）。
   申込・メッセージ履歴の連絡先匿名化、本人確認画像の削除、口座情報・パスワードハッシュの消去、
   セッション無効化まで行う。会員統合の痕跡として元メールのハッシュだけ残し、
   遅れて届いた member-upsert／SSO で退会済み会員が復活しないようにする。
   未送信の member-upsert／profile（パスワードハッシュ入り）・SSOトークン・仮登録も破棄する */
function anonymizeWithdrawnMember(m, originalEmail) {
  const emailKey = linkEmailKey(originalEmail || m.email);
  for (const a of db.applications) {
    if (a.memberId !== m.id) continue;
    a.customer = { name: WITHDRAWN_NAME, phone: '', email: '', address: '', bank: '', note: '' };
    if (a.signature) { deleteUploadFile(a.signature); a.signature = null; }
  }
  for (const t of db.inquiries) {
    if (t.memberId !== m.id) continue;
    t.name = WITHDRAWN_NAME; t.email = ''; t.phone = '';
    t.customerUnread = false; t.adminUnread = false;
  }
  m.name = WITHDRAWN_NAME;
  m.nickname = ''; m.rankingOptOut = false;
  m.rankCarryCount = 0; m.rankCarryAmount = 0; // ランク繰り越しも個人の実績のため退会で消す
  pruneFavoritesForMember(m.id); // いいねも個人の嗜好情報のため退会で消す（件数にも残らない）
  m.email = `withdrawn-${m.id}@withdrawn.invalid`;
  m.phone = ''; m.address = ''; m.bank = '';
  if ('postal' in m) m.postal = '';
  if ('prefecture' in m) m.prefecture = '';
  m.emailVerifiedAt = null;
  m.bankDetail = defaultBankDetail();
  deleteIdImage(m);
  m.idVerify = defaultIdVerify();
  m.passHash = null;
  m.linkSyncHash = ''; m.linkUpdatedAt = '';
  m.linkWithdrawnEmailHash = emailKey ? sha256(emailKey) : '';
  m.withdrawn = true;
  m.withdrawnAt = new Date().toISOString();
  db.sessions = db.sessions.filter((x) => !(x.kind === 'member' && x.ownerId === m.id));
  ensureLink();
  linkDeleteSsoTokensForEmail(emailKey);
  if (Array.isArray(db.pendingRegistrations)) {
    db.pendingRegistrations = db.pendingRegistrations.filter((x) => linkEmailKey(x && x.email) !== emailKey);
  }
  db.linkOutbox = db.linkOutbox.filter((e) => !((e.type === 'member-upsert' || e.type === 'profile')
    && e.payload && linkEmailKey(e.payload.email) === emailKey));
}
route('POST', '/api/member/withdraw', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const withdrawEmail = m.email;
  const b = await readBody(req);
  if (!verifyPassword(b.password || '', m.passHash)) return send(res, 401, { ok: false, error: 'パスワードが違います' });
  // 進行中の申込が残っている間は退会できない（完了・辞退・キャンセル・返送済みのみの場合は可）
  const active = db.applications.filter((a) => a.memberId === m.id && !FINISHED_STATUSES.includes(a.status));
  if (active.length) return send(res, 400, { ok: false, error: '進行中の買取申込があるため退会できません。完了後に再度お試しください' });
  // 匿名化は連携受信（相手サイトでの退会）と共用の anonymizeWithdrawnMember で行う。
  // 会員番号は廃番としてレコードに残す（再利用しない）
  anonymizeWithdrawnMember(m, withdrawEmail);
  saveNow();
  linkEnqueueWithdrawn(withdrawEmail);
  send(res, 200, { ok: true });
});
route('POST', '/api/member/login', async (req, res) => {
  const b = await readBody(req);
  const m = db.members.find((x) => x.email === b.email && !x.withdrawn);
  if (!m || !verifyPassword(b.password || '', m.passHash)) return send(res, 401, { ok: false, error: 'メールアドレスまたはパスワードが違います' });
  // 会員統合：連携開始前の会員・相手とパスワードが違う会員は、最後にログイン成功した側へ寄せる
  if (m.linkSyncHash !== m.passHash) linkEnqueueMemberUpsert(m, 'login');
  // 2段階認証は廃止済み。ログインはパスワードのみで完了する
  send(res, 200, { ok: true, token: createSession('member', m.id), member: memberPublic(m) });
});
/* 2段階認証（メールコード方式）は廃止済み。旧エンドポイントは 410 で拒否する */
const mailAuthGone = (req, res) => send(res, 410, { ok: false, error: '2段階認証は廃止されました' });
route('POST', '/api/member/login/verify', mailAuthGone);
route('POST', '/api/member/login/resend', mailAuthGone);
route('POST', '/api/member/mail-auth/enable-request', mailAuthGone);
route('POST', '/api/member/mail-auth/enable-confirm', mailAuthGone);
route('POST', '/api/member/mail-auth/disable-request', mailAuthGone);
route('POST', '/api/member/mail-auth/disable', mailAuthGone);
route('GET', '/api/member/me', async (req, res) => {
  const s = getSession(req, 'member');
  if (!s) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  const m = db.members.find((x) => x.id === s.ownerId);
  if (!m || m.withdrawn) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  // 申込履歴は終了したものも含め全件を時系列（新しい順）で返す。件数制限・自動削除はしない
  // 振込写真は管理側の記録用なのでお客様側には含めない（状態と完了日時のみ返す）
  const apps = db.applications.filter((a) => a.memberId === m.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => {
      const c = { ...a, payableAmount: payableAmount(a) };
      delete c.paymentPhotos;
      // 申込に紐付いた店舗発信メッセージ等を申込詳細にそのまま出す（本人の申込のみ）。
      // ここでは既読にしない：マイページを開いただけでは読んだことにならず、
      // スレッドを開いたとき（会員スレッド取得／既読API）に初めて既読になる
      c.messages = threadsForApplication(a).map(inquiryView);
      return c;
    });
  send(res, 200, { ok: true, member: memberPublic(m), rank: rankFor(m.id), applications: apps, unreadMessageCount: db.inquiries.filter((t) => t.memberId === m.id && t.customerUnread).length, points: { balance: pointBalanceOf(m.id), history: pointHistoryOf(m.id) }, favoriteCardIds: memberFavoriteIds(m.id) });
});
/* いいね（お気に入り）API：会員本人の分だけを読み書きする。
   一覧は公開中カードの表示情報＋ID一覧（新しい順）。停止中・削除済みカードのIDは
   一覧のカードには出さないが、ID自体は保持し再公開されれば戻る */
route('GET', '/api/member/favorites', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const ids = memberFavoriteIds(m.id);
  const byId = new Map(db.cards.filter((c) => c.active).map((c) => [c.id, c]));
  send(res, 200, { ok: true, favoriteCardIds: ids, cards: ids.filter((id) => byId.has(id)).map((id) => publicCard(byId.get(id))) });
});
/* いいねの付け外し：{cardId, liked} の冪等な設定（連打・再送でも二重に数えない）。
   付ける場合は公開中カードだけを対象にし、外す場合はカードが消えていても受け付ける（掃除用） */
route('POST', '/api/member/favorites', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  const cardId = typeof b.cardId === 'string' ? b.cardId : '';
  if (!cardId || typeof b.liked !== 'boolean') return send(res, 400, { ok: false, error: 'cardId と liked が必要です' });
  if (b.liked) {
    const card = db.cards.find((c) => c.id === cardId && c.active);
    if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
    if (!ensureFavorites().some((f) => f.memberId === m.id && f.cardId === cardId)) {
      db.favorites.push({ memberId: m.id, cardId, createdAt: new Date().toISOString() });
      saveDB();
    }
  } else {
    const before = ensureFavorites().length;
    db.favorites = db.favorites.filter((f) => !(f.memberId === m.id && f.cardId === cardId));
    if (db.favorites.length !== before) saveDB();
  }
  send(res, 200, { ok: true, cardId, liked: b.liked, likeCount: likeCountOf(cardId), favoriteCardIds: memberFavoriteIds(m.id) });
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
   const { app, error} = buildApplication(b, m.id);
if (error) return send(res, 400, { ok: false, error});
emailApplicationReceived(app); // メール通知（申込受付。失敗しても申込は成立する）
  // 申込フォームで住所・振込先がプロフィールと違う内容で送られたら、次回から新しい方で
  // 自動入力されるようプロフィール側も自動更新する
  let profileChanged = false;
  if (app.customer.address && app.customer.address !== (m.address || '')) { m.address = app.customer.address; profileChanged = true; }
  if (app.customer.bank && app.customer.bank !== (m.bank || '')) {
    m.bank = app.customer.bank;
    // 申込フォーム（自由記述）の振込先が項目別登録の合成結果と違う場合は、項目別登録をリセットして
    // bankDetail と bank が食い違わないようにする（次回マイページで項目別に登録し直せる）
    if (composeBank(m.bankDetail) !== app.customer.bank) m.bankDetail = defaultBankDetail();
    profileChanged = true;
  }
  if (profileChanged) { saveDB(); linkEnqueueMemberUpsert(m, 'profile'); }
  send(res, 200, { ok: true, number: app.number, application: app });
});
route('POST', '/api/lookup', async (req, res) => {
  const b = await readBody(req);
  // 電話番号が空の照会は受け付けない（退会で匿名化された申込が番号だけで引けてしまうのを防ぐ）
  if (!b.number || !String(b.phone || '').trim()) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const app = db.applications.find((a) => a.number === b.number && a.customer.phone === b.phone);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  // 状況確認にはサイン画像・振込写真を含めない（サインは本人のマイページと管理画面でのみ、振込写真は管理画面でのみ表示）
  const pub = { ...app, payableAmount: payableAmount(app) };
  delete pub.signature;
  delete pub.paymentPhotos;
  // 申込に紐付いたメッセージも申込詳細に出す。受付番号＋電話番号で本人が開いた時点で
  // 表示されるため、そのスレッドは既読にする（他人の申込・電話番号違いではここへ来ない）
  const threads = threadsForApplication(app);
  let readChanged = false;
  for (const t of threads) if (t.customerUnread) { t.customerUnread = false; readChanged = true; }
  if (readChanged) saveDB();
  pub.messages = threads.map(inquiryView);
  send(res, 200, { ok: true, application: pub });
});
/* 非ログインのお客様：受付番号（KB-）＋電話番号で開いた申込に紐付くスレッドへ返信する。
   申込とスレッドの紐付けが一致する場合のみ許可し、電話番号違い・他人の申込では返信できない */
route('POST', '/api/lookup/messages/:id/reply', async (req, res, p) => {
  const b = await readBody(req);
  if (!b.number || !String(b.phone || '').trim()) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const app = db.applications.find((a) => a.number === b.number && a.customer.phone === b.phone);
  const t = app ? db.inquiries.find((x) => x.id === p.id && x.applicationId === app.id) : null;
  if (!t) return send(res, 404, { ok: false, error: 'メッセージが見つかりません' });
  const body = cleanMessageBody(b);
  if (!body) return send(res, 400, { ok: false, error: '返信内容を入力してください' });
  if (body.length > MESSAGE_BODY_MAX) return send(res, 400, { ok: false, error: `返信は${MESSAGE_BODY_MAX}文字以内で入力してください` });
  customerPosted(t, body);
  t.customerUnread = false;
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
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
    const err = applySignatureAccept(app, b.signature);
    if (err) return send(res, 400, { ok: false, error: err });
  } else {
    applyDecline(app);
  }
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});

/* ---- お問い合わせ・店舗発信メッセージ（サイト内メッセージ。メールは使わない） ----
   お客様発のお問い合わせと、店舗が会員詳細・申込詳細から送る店舗発信メッセージは
   同じスレッド（db.inquiries）に保存し、未読・返信・ステータスの仕組みを共有する。
   origin='admin' が店舗発信、applicationId/applicationNumber が申込紐付け（任意）。
   公開APIには一切含めず、本人（会員ログイン／受付番号＋電話番号）と店舗管理だけが見られる */
function inquiryView(t) {
  return {
    id: t.id, number: t.number, memberId: t.memberId || null,
    origin: t.origin === 'admin' ? 'admin' : 'customer',
    applicationId: t.applicationId || null, applicationNumber: t.applicationNumber || '',
    name: t.name, email: t.email || '', phone: t.phone, subject: t.subject || '',
    status: t.status, messages: t.messages, createdAt: t.createdAt, updatedAt: t.updatedAt,
    adminUnread: !!t.adminUnread, customerUnread: !!t.customerUnread,
    hasNewReply: !!t.customerUnread, // お客様側：店舗からの新着返信／メッセージがあるか
    hasNewMessage: !!t.adminUnread,  // 管理側：お客様からの新着があるか
  };
}
/* 本文の取り出し（body / message どちらの項目名でも受ける既存互換）と文字数チェック用 */
function cleanMessageBody(b) {
  return String((b && b.body !== undefined) ? b.body : ((b && b.message) || '')).trim();
}
function messageBodyError(body) {
  if (!body) return 'メッセージ内容を入力してください';
  if (body.length > MESSAGE_BODY_MAX) return `メッセージは${MESSAGE_BODY_MAX}文字以内で入力してください`;
  return null;
}
function messageSubjectError(subject) {
  if (subject.length > MESSAGE_SUBJECT_MAX) return `件名は${MESSAGE_SUBJECT_MAX}文字以内で入力してください`;
  return null;
}
/* ---- 申込番号ごとのメッセージ統合 ----
   ルール：申込に紐づくやり取り（お問い合わせ・申込詳細／会員詳細からの店舗メッセージ）は
   申込番号ごとに1つのスレッドにまとめる。申込紐付けのない会員宛て一般メッセージ
   （店舗発信）も会員ごとに1つ。申込紐付けのないお客様発のお問い合わせは1件ごとに分ける */
function findApplicationThread(applicationId) {
  if (!applicationId) return null;
  return db.inquiries.find((t) => t.applicationId === applicationId) || null;
}
function findMemberGeneralThread(memberId) {
  if (!memberId) return null;
  return db.inquiries.find((t) => t.memberId === memberId && !t.applicationId && t.origin === 'admin') || null;
}
/* 店舗メッセージを既存スレッドへ追記する（保存は呼び出し側） */
function appendAdminMessage(t, body) {
  const now = new Date().toISOString();
  t.messages.push({ from: 'admin', body, at: now });
  t.updatedAt = now;
  t.customerUnread = true;
  t.adminUnread = false;
  t.status = '対応中';
  return t;
}
/* 同じ申込（または同じ会員の一般メッセージ）に紐づく重複スレッドを1つに統合する。
   メッセージは時系列に並べ替え、未読はどちらか未読なら残し、ステータスは未読の
   お客様メッセージがあれば未対応、無ければ最新スレッドのものを採る。
   統合で消える受付番号は mergedNumbers に残し、照会でも開けるようにする */
function mergeDuplicateThreads() {
  if (!Array.isArray(db.inquiries)) return 0;
  const groups = new Map();
  for (const t of db.inquiries) {
    const key = t.applicationId ? 'application:' + t.applicationId
      : (t.memberId && t.origin === 'admin' ? 'member-general:' + t.memberId : null);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  let merged = 0;
  const removed = new Set();
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const byCreated = [...list].sort((a, b) =>
      String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
    const base = byCreated[0];
    const byUpdated = [...list].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const latest = byUpdated[0];
    const all = [];
    for (const t of byCreated) for (const mm of (t.messages || [])) all.push(mm);
    base.messages = all.map((mm, i) => ({ mm, i }))
      .sort((a, b) => String(a.mm.at).localeCompare(String(b.mm.at)) || a.i - b.i)
      .map((x) => x.mm);
    const numbers = [];
    for (const t of byCreated) {
      if (t.number && !numbers.includes(t.number)) numbers.push(t.number);
      for (const n of (t.mergedNumbers || [])) if (!numbers.includes(n)) numbers.push(n);
    }
    base.number = numbers.length ? numbers[0] : base.number;
    base.mergedNumbers = numbers.slice(1);
    if (list.some((t) => t.origin === 'customer')) base.origin = 'customer';
    if (!base.memberId) base.memberId = (list.find((t) => t.memberId) || {}).memberId || null;
    if (!base.applicationNumber) base.applicationNumber = (list.find((t) => t.applicationNumber) || {}).applicationNumber || '';
    for (const f of ['name', 'email', 'phone']) {
      const v = byUpdated.map((t) => t[f]).find((x) => x);
      if (v) base[f] = v;
    }
    base.subject = key.startsWith('application:') && base.applicationNumber
      ? `申込 ${base.applicationNumber} について`
      : (byCreated.map((t) => t.subject).find((x) => x) || base.subject || '');
    base.adminUnread = list.some((t) => t.adminUnread);
    base.customerUnread = list.some((t) => t.customerUnread);
    base.status = base.adminUnread ? '未対応' : latest.status;
    base.updatedAt = latest.updatedAt;
    for (const t of list) if (t !== base) { removed.add(t.id); merged += 1; }
  }
  if (!removed.size) return 0;
  db.inquiries = db.inquiries.filter((t) => !removed.has(t.id));
  return merged;
}
/* 申込に紐付いたスレッド（新しい順）。申込詳細への埋め込み表示で使う */
function threadsForApplication(app) {
  if (!app) return [];
  return db.inquiries.filter((t) => t.applicationId === app.id)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
/* 店舗発信メッセージのスレッドを新規作成する。宛先の氏名・電話・メールは送信時点の
   スナップショットを残し（お客様発スレッドと同じ形）、お客様側を未読にする。
   ステータスは店舗が対応を始めた状態として「対応中」から始める（未対応＝お客様発の未着手と区別） */
function createAdminMessage({ memberId, name, phone, email, subject, body, application }) {
  // 申込番号ごとにスレッドは1つ：既存スレッドがあれば新規作成せず追記する
  // （会員宛ての一般メッセージも会員ごとに1つ）。メール通知は1通だけ送る
  const existing = application ? findApplicationThread(application.id)
    : (memberId ? findMemberGeneralThread(memberId) : null);
  if (existing) {
    appendAdminMessage(existing, body);
    if (!existing.memberId && memberId) existing.memberId = memberId;
    if (!existing.name && name) existing.name = name;
    if (!existing.phone && phone) existing.phone = phone;
    if (!existing.email && email) existing.email = email;
    if (application && !existing.applicationNumber) existing.applicationNumber = application.number;
    saveDB();
    emailShopMessage(existing, body); // メール通知（店舗からのメッセージ）
    return existing;
  }
  db.settings.inquirySeq = (db.settings.inquirySeq || 0) + 1;
  const now = new Date().toISOString();
  const t = {
    id: uid(), number: 'TO-' + String(db.settings.inquirySeq).padStart(6, '0'),
    origin: 'admin',
    memberId: memberId || null, name: name || '', email: email || '', phone: phone || '',
    applicationId: application ? application.id : null,
    applicationNumber: application ? application.number : '',
    subject: subject || (application ? `申込 ${application.number} について` : '店舗からのお知らせ'),
    status: '対応中',
    messages: [{ from: 'admin', body, at: now }],
    adminUnread: false, customerUnread: true, mergedNumbers: [],
    createdAt: now, updatedAt: now,
  };
   db.inquiries.push(t); saveDB();
emailShopMessage(t, body); // メール通知（店舗からのメッセージ）
return t;
}
function inquirySummary(t) {
  const last = t.messages[t.messages.length - 1];
  const v = inquiryView(t);
  delete v.messages;
  return { ...v, lastFrom: last ? last.from : null, lastMessage: last ? String(last.body).slice(0, 80) : '' };
}
function findInquiryByNumberPhone(number, phone) {
  // 受付番号・電話番号のどちらかが空の照会は受け付けない（退会で匿名化されたスレッドが番号だけで引けるのを防ぐ）
  if (!String(number || '').trim() || !String(phone || '').trim()) return undefined;
  const num = String(number || '').trim();
  const digits = (v) => String(v || '').replace(/\D/g, '');
  return db.inquiries.find((t) => (t.number === num || (t.mergedNumbers || []).includes(num))
    && digits(t.phone) && digits(t.phone) === digits(phone));
}
/* お客様がメッセージを追加したときの共通処理：未読化し、完了済みなら再オープンする */
function customerPosted(t, body) {
  const now = new Date().toISOString();
  t.messages.push({ from: 'customer', body, at: now });
  t.updatedAt = now;
  t.adminUnread = true;
  if (t.status === '完了') t.status = '対応中'; // 完了したチケットへの再返信は再オープン
  saveDB();
}
route('POST', '/api/inquiries', async (req, res) => {
  const b = await readBody(req);
  // ログイン中なら会員に紐付ける（任意。ゲストでも送信できる）
  const s = getSession(req, 'member');
  const m = s ? db.members.find((x) => x.id === s.ownerId) : null;
  const name = String(b.name || (m && m.name) || '').trim();
  const phone = String(b.phone || (m && m.phone) || '').trim();
  const email = String(b.email || (m && m.email) || '').trim();
  const body = cleanMessageBody(b);
  if (!name || !phone || !body) return send(res, 400, { ok: false, error: 'お名前・電話番号・お問い合わせ内容は必須です' });
  if (name.length > 100 || phone.length > 30 || email.length > 254) return send(res, 400, { ok: false, error: 'お名前・電話番号・メールアドレスが長すぎます' });
  const bodyErr = messageBodyError(body); if (bodyErr) return send(res, 400, { ok: false, error: bodyErr });
  const subject = String(b.subject || '').trim();
  const subjectErr = messageSubjectError(subject); if (subjectErr) return send(res, 400, { ok: false, error: subjectErr });
  /* 申込番号（または申込ID）が指定されたお問い合わせは、その申込のスレッドにまとめる。
     本人確認は会員本人（ログイン）か、申込の電話番号との一致。他人の申込には紐付けない */
  let application = null;
  const appRef = String(b.applicationNumber || b.applicationId || '').trim();
  if (appRef) {
    application = db.applications.find((a) => a.number === appRef || a.id === appRef) || null;
    const phoneDigits = (v) => String(v || '').replace(/\D/g, '');
    const mine = application && ((m && application.memberId === m.id)
      || (phoneDigits(application.customer && application.customer.phone) && phoneDigits(application.customer.phone) === phoneDigits(phone)));
    if (!application || !mine) {
      return send(res, 404, { ok: false, error: '指定された申込が見つかりません。申込番号と電話番号をご確認ください' });
    }
    const existing = findApplicationThread(application.id);
    if (existing) {
      if (!existing.memberId && m) existing.memberId = m.id;
      if (!existing.name) existing.name = name;
      if (!existing.phone) existing.phone = phone;
      if (!existing.email && email) existing.email = email;
      if (!existing.applicationNumber) existing.applicationNumber = application.number;
      existing.origin = 'customer';
      customerPosted(existing, body);
      existing.customerUnread = false;
      saveDB();
      return send(res, 200, { ok: true, number: existing.number, inquiry: inquiryView(existing) });
    }
  }
  db.settings.inquirySeq = (db.settings.inquirySeq || 0) + 1;
  const now = new Date().toISOString();
  const t = {
    id: uid(), number: 'TO-' + String(db.settings.inquirySeq).padStart(6, '0'),
    origin: 'customer',
    applicationId: application ? application.id : null,
    applicationNumber: application ? application.number : '',
    memberId: m ? m.id : null, name, email, phone,
    subject: subject || (application ? `申込 ${application.number} について` : ''),
    status: '未対応',
    messages: [{ from: 'customer', body, at: now }],
    adminUnread: true, customerUnread: false, mergedNumbers: [],
    createdAt: now, updatedAt: now,
  };
  db.inquiries.push(t); saveDB();
  send(res, 200, { ok: true, number: t.number, inquiry: inquiryView(t) });
});
/* 非ログインのお客様：受付番号＋電話番号で自分のスレッドを開く（申込の状況確認と同じ要領） */
route('POST', '/api/inquiries/lookup', async (req, res) => {
  const b = await readBody(req);
  const t = findInquiryByNumberPhone(b.number, b.phone);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません。受付番号と電話番号をご確認ください' });
  t.customerUnread = false; saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
route('POST', '/api/inquiries/lookup/reply', async (req, res) => {
  const b = await readBody(req);
  const t = findInquiryByNumberPhone(b.number, b.phone);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  const body = cleanMessageBody(b);
  if (!body) return send(res, 400, { ok: false, error: '返信内容を入力してください' });
  if (body.length > MESSAGE_BODY_MAX) return send(res, 400, { ok: false, error: `返信は${MESSAGE_BODY_MAX}文字以内で入力してください` });
  customerPosted(t, body);
  t.customerUnread = false;
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
/* 会員：自分のお問い合わせ一覧とスレッド（他人のものは読めない） */
route('GET', '/api/member/inquiries', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const list = db.inquiries.filter((t) => t.memberId === m.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(inquirySummary);
  send(res, 200, { ok: true, inquiries: list, unreadCount: list.filter((t) => t.customerUnread).length });
});
route('GET', '/api/member/inquiries/:id', async (req, res, p) => {
  const m = needMember(req, res);
  if (!m) return;
  const t = db.inquiries.find((x) => x.id === p.id && x.memberId === m.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  t.customerUnread = false; saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
/* 会員：申込詳細でスレッドを開いたときの既読化（本人のスレッドのみ） */
route('POST', '/api/member/inquiries/:id/read', async (req, res, p) => {
  const m = needMember(req, res);
  if (!m) return;
  const t = db.inquiries.find((x) => x.id === p.id && x.memberId === m.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  t.customerUnread = false; saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
route('POST', '/api/member/inquiries/:id/reply', async (req, res, p) => {
  const m = needMember(req, res);
  if (!m) return;
  const t = db.inquiries.find((x) => x.id === p.id && x.memberId === m.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  const b = await readBody(req);
  const body = cleanMessageBody(b);
  if (!body) return send(res, 400, { ok: false, error: '返信内容を入力してください' });
  if (body.length > MESSAGE_BODY_MAX) return send(res, 400, { ok: false, error: `返信は${MESSAGE_BODY_MAX}文字以内で入力してください` });
  customerPosted(t, body);
  t.customerUnread = false;
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});

/* ---- 店舗管理 API ---- */
route('GET', '/api/admin/state', async (req, res) => {
  send(res, 200, { ok: true, passwordSet: !!db.settings.adminPassHash });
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
  // 2段階認証は廃止済み。ログインはパスワードのみで完了する
  send(res, 200, { ok: true, token: createSession('admin', 'admin') });
});
/* 2段階認証（メールコード方式）は廃止済み。旧エンドポイントは 410 で拒否する */
route('POST', '/api/admin/login/verify', mailAuthGone);
route('POST', '/api/admin/login/resend', mailAuthGone);
route('POST', '/api/admin/mail-auth/set-email', mailAuthGone);
route('POST', '/api/admin/mail-auth/enable-request', mailAuthGone);
route('POST', '/api/admin/mail-auth/enable-confirm', mailAuthGone);
route('POST', '/api/admin/mail-auth/disable', mailAuthGone);
/* パスワード変更：管理ログイン＋現在のパスワード再確認が必須 */
route('POST', '/api/admin/change-password', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  if (!b.newPassword || String(b.newPassword).length < 4) return send(res, 400, { ok: false, error: '新しいパスワードは4文字以上で設定してください' });
  db.settings.adminPassHash = hashPassword(b.newPassword); saveDB();
  send(res, 200, { ok: true });
});
/* 壊れたDBの退避ファイル（db.json.corrupt-*）は全データの写しのため、
   譲渡用リセット・複製用リセットのどちらでも必ず削除する（残すと個人情報が漏れる） */
function deleteCorruptDbFiles() {
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (/^db\.json\.corrupt-/.test(f)) { try { fs.unlinkSync(path.join(DATA_DIR, f)); } catch {} }
    }
  } catch {}
}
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
  deleteUploadFile(db.settings.shopIcon); db.settings.shopIcon = '';
  db.settings.shopName = 'カードショップ';
  db.settings.address = ''; db.settings.hours = ''; db.settings.permitNumber = ''; db.settings.shippingAddress = '';
  db.settings.taxMode = 'incl'; // 価格表示もデフォルト（消費税込み）に戻す
  db.settings.headerDisplay = 'logo'; // ヘッダー表示も初期値（ロゴのみ）に戻す（複製用リセットでは設定として残す）
  db.settings.rankingEnabled = true; // ランキング表示も初期値（表示する）に戻す。会員のニックネーム・非表示設定は会員データと一緒に扱う（全消去で消え、データ保持では残る）
  // CloudPRNTのトークン・印刷ジョブも必ず消去する（データ保持／全消去のどちらのモードでも。
  // 譲渡先が旧URLでプリンター接続できたり、旧ジョブ（お客様情報入り明細）が印刷されたりしないように）
  resetCloudPrnt();
 resetEmailSettings(); // メール通知のAPIキー・設定・送信ログも所有者に紐付くため必ず消去する
  resetLinkSettings(); // サイト連携の秘密・キューも必ず消去する
  db.labelHistory = []; // ラベル印刷記録の履歴も次の所有者に残さない
  db.settings.label72295 = { offsetX: 0, offsetY: 0, start: 1 }; // ラベル調整も初期値に戻す
  // 会員の2段階認証設定も無効化する（データ保持モードでも、買い手・会員が一から設定し直せるように）
  for (const m of db.members) { m.mailAuthEnabled = false; }
  db.sessions = db.sessions.filter((s) => s.kind !== 'member-pending');
  // ランクアイコンは店舗のブランディングのため、データ保持モードでも画像と設定を必ず消去する。
  // データ保持モードではランクの段階数・名前・条件・アップ率・特典はそのまま残し、
  // 全消去モードでは初期値5段階（ノーマル〜シークレット、アイコンなし）に戻す
  for (const t of normalizeRankTiers(db.rankTiers)) deleteUploadFile(t.icon);
  db.rankTiers = normalizeRankTiers(db.rankTiers).map((t) => ({ ...t, icon: '' }));
  if (wipe) {
    // お問い合わせ・店舗発信メッセージ（db.inquiries）も全消去する（譲渡先にお客様とのやり取りを渡さない）
    db.cards = []; db.applications = []; db.members = []; db.inquiries = []; db.notices = []; db.pointLedger = []; db.linkActivity = []; db.linkStockMirror = []; db.favorites = []; // いいねも会員・カードと一緒に全消去（データ保持モードでは会員・カードと一緒に残る）
    db.rankTiers = JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS));
    // 会員・カードも全消去されるため、会員番号・商品バーコードの連番も最初に戻す
    // （データ保持モードでは番号・連番とも保持する）
    db.settings.appSeq = 0; db.settings.inquirySeq = 0; db.settings.memberSeq = 0; db.settings.cardBarcodeSeq = 0;
    db.sessions = [];
    for (const f of fs.readdirSync(UPLOAD_DIR)) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} }
    // 本人確認書類の画像も個人情報のため、全消去時は一緒に削除する
    try { for (const f of fs.readdirSync(ID_DOC_DIR)) { try { fs.unlinkSync(path.join(ID_DOC_DIR, f)); } catch {} } } catch {}
  } else {
    db.sessions = db.sessions.filter((s) => s.kind !== 'admin' && s.kind !== 'admin-pending');
  }
  deleteCorruptDbFiles(); // 壊れたDBの退避ファイル（全データの写し）も残さない
  saveNow();
  send(res, 200, { ok: true, wiped: wipe });
});
/* ---- 複製用リセット（設定を残して個人・店舗データを消去） ----
   サイトを複製して別の店舗へ渡す前に実行する。店舗設定のうち「型」になるもの
   （ランク設定＋アイコン、ポイント付与設定、推奨価格の倍率、税表示、ランキング表示、
   メール通知のイベントON/OFFと登録時メール認証ON/OFF、ラベル72295調整）は残し、
   個人データ・店舗固有情報・秘密情報は必ず消去する。利用規約等の固定文はHTML側の
   定型文でDBに無いためそのまま残る。カテゴリはカード由来の派生値で独立した設定が
   無いため、カード消去に伴い空になる。
   会員引き継ぎ（inheritMembers=true、既定OFF）のときだけ会員アカウントを残す：
   氏名・メール・電話・住所・ニックネーム・パスワードハッシュ・会員番号とポイント
   残高（引き継ぎ残高1件に集約）を保持し、申込・メッセージ・本人確認画像・口座情報・
   ポイント履歴は消去する。ランクは維持する：消去時点のランク実績の土台（旧繰り越し
   ＋当サイトの支払い完了履歴＋会員連携有効時は相手サイト実績）を会員ごとの
   rankCarryCount／rankCarryAmount に繰り越し、複製後の申込実績がその上に積み上がる。
   繰り返し実行しても旧繰り越しに新しい履歴分だけが加わり二重計上しない。
   ランキングには繰り越し分を含めない。退会済み会員は退会済みのまま残す。
   安全策は譲渡用リセットと同等：管理ログイン＋現在のパスワード再入力が必須で、
   実行後は管理パスワードが初期化され、次に管理画面を開いた方が新規設定する。 */
route('POST', '/api/admin/duplicate-reset', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  if (b.inheritMembers !== undefined && typeof b.inheritMembers !== 'boolean') {
    return send(res, 400, { ok: false, error: '会員引き継ぎの指定が不正です' });
  }
  const inheritMembers = b.inheritMembers === true;
  const now = new Date().toISOString();
  // ポイント残高は台帳を消す前に会員ごとに確定させる（メール一致の台帳分も含む）
  const balances = new Map();
  // ランク繰り越しも申込履歴・連携実績を消す前に会員ごとに確定させる：
  // 新しい繰り越し ＝ 旧繰り越し ＋ 当サイトの支払い完了履歴（localPaidStats）
  // ＋ 会員連携が有効なら相手サイト実績（linkActivity はこの後消去され連携もOFFに
  // なるため、含めないと連携分だけランクが下がる。消去後は相手実績が二重に
  // 数えられることはなく、繰り返し実行時は新しい履歴・連携分だけが積み上がる）
  const rankCarries = new Map();
  if (inheritMembers) {
    const peerEnabled = linkSettings().memberEnabled;
    for (const m of db.members) {
      if (m.withdrawn) continue;
      balances.set(m.id, pointBalanceOf(m.id));
      const old = rankCarryOf(m);
      const local = localPaidStats(m.id);
      let c = old.count + local.count, amt = old.amount + local.amount;
      if (peerEnabled) {
        const peer = linkPeerActivity(m.email);
        c += peer.count; amt += peer.amount;
      }
      rankCarries.set(m.id, { count: rankCarryValue(c), amount: rankCarryValue(amt) });
    }
  }
  // ---- 残す設定 ----
  db.rankTiers = normalizeRankTiers(db.rankTiers); // 段階・名前・条件・アップ率・特典・アイコンを保持
  db.settings.taxMode = taxModeOf(db.settings.taxMode);
  db.settings.rankingEnabled = db.settings.rankingEnabled !== false;
  db.settings.label72295 = normalizeLabel72295(db.settings.label72295);
  db.settings.emailVerifyOnRegister = db.settings.emailVerifyOnRegister !== false;
  const emailBefore = normalizeEmailSettings();
  // メールはイベントON/OFFと有効/無効だけ残し、APIキー・送信元・店舗宛て通知先・サイトURLは消す
  db.settings.email = { ...defaultEmailSettings(), enabled: emailBefore.enabled, events: { ...emailBefore.events } };
  const linkBefore = ensureLink();
  // 連携はポイント付与設定と推奨価格の倍率だけ残し、相手URL・トークン・有効化は消す（会員連携もOFF）
  db.settings.link = {
    ...defaultLinkSettings(),
    markupPercent: linkBefore.markupPercent,
    buybackPointsEnabled: linkBefore.buybackPointsEnabled,
    buybackPointEarnAmount: linkBefore.buybackPointEarnAmount,
    buybackPointEarnPoints: linkBefore.buybackPointEarnPoints,
  };
  // ---- 店舗固有情報・秘密情報の消去 ----
  db.settings.adminPassHash = null; // 次に管理画面を開いた方が新規設定する（譲渡用リセットと同じ）
  db.settings.mailAuthEnabled = false;
  db.settings.adminEmail = '';
  db.mailCodes = [];
  deleteUploadFile(db.settings.shopIcon); db.settings.shopIcon = '';
  db.settings.shopName = 'カードショップ';
  db.settings.address = ''; db.settings.hours = ''; db.settings.permitNumber = ''; db.settings.shippingAddress = '';
  resetCloudPrnt(); // CloudPRNT登録・トークン・印刷ジョブ・連番を初期化
  db.emailLog = []; emailQueue.length = 0;
  db.linkOutbox = []; db.linkInboxIds = []; db.linkSentIds = [];
  db.linkActivity = []; db.linkStockMirror = []; db.linkSsoTokens = [];
  // ---- 個人・取引データの消去 ----
  db.cards = []; db.applications = []; db.inquiries = []; db.notices = [];
  db.labelHistory = []; // ラベル印刷履歴（カード側の印刷記録もカード消去で消える）
  db.pendingRegistrations = [];
  db.sessions = []; // 管理・会員とも全セッション無効化
  db.settings.appSeq = 0; db.settings.inquirySeq = 0; db.settings.cardBarcodeSeq = 0;
  // ---- 会員 ----
  let membersKept = 0;
  if (inheritMembers) {
    const carryover = [];
    db.members = db.members.map((m) => {
      if (m.withdrawn) {
        // 退会済みは退会済みのまま（個人情報は持たせない。会員番号だけ廃番として残す）
        return {
          id: m.id, memberNumber: m.memberNumber || '', name: WITHDRAWN_NAME, nickname: '', rankingOptOut: false,
          email: `withdrawn-${m.id}@withdrawn.invalid`, phone: '', address: '', bank: '',
          bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '',
          rankCarryCount: 0, rankCarryAmount: 0,
          passHash: null, createdAt: m.createdAt || now, agreedAt: m.agreedAt || m.createdAt || now,
          emailVerifiedAt: null, withdrawn: true, withdrawnAt: m.withdrawnAt || now,
        };
      }
      membersKept++;
      const balance = balances.get(m.id) || 0;
      if (balance !== 0) {
        carryover.push({
          id: uid(), memberId: m.id, email: m.email || '', memberNumber: m.memberNumber || '',
          type: 'adjust', points: balance, purchaseAmount: null, earnAmount: null, earnPoints: null,
          memo: '複製時の引き継ぎ残高', balanceAfter: balance, createdAt: now,
        });
      }
      const carry = rankCarries.get(m.id) || { count: 0, amount: 0 };
      const kept = {
        id: m.id, memberNumber: m.memberNumber || '', name: m.name || '', nickname: m.nickname || '',
        rankingOptOut: !!m.rankingOptOut, email: m.email || '', phone: m.phone || '', address: m.address || '',
        bank: '', bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '',
        rankCarryCount: carry.count, rankCarryAmount: carry.amount, // ランク維持のための繰り越し実績
        passHash: m.passHash || null, createdAt: m.createdAt || now, agreedAt: m.agreedAt || m.createdAt || now,
        emailVerifiedAt: m.emailVerifiedAt || null, mailAuthEnabled: false,
      };
      if ('postal' in m) kept.postal = typeof m.postal === 'string' ? m.postal : '';
      if ('prefecture' in m) kept.prefecture = typeof m.prefecture === 'string' ? m.prefecture : '';
      return kept;
    });
    // いいねは引き継ぐ会員の分を保持する（カードは消去されるため表示・件数には出ないが、
    // 会員データの一部として引き継ぐ。退会済み会員の分は残さない）
    {
      const keptIds = new Set(db.members.filter((m) => !m.withdrawn).map((m) => m.id));
      db.favorites = ensureFavorites().filter((f) => keptIds.has(f.memberId));
    }
    db.pointLedger = carryover; // ポイント履歴は消し、残高だけ引き継ぎ1件に集約
    // 会員番号は保持するため連番も戻さない（番号の再利用防止）
    const maxSeq = db.members.reduce((mx, m) => Math.max(mx, parseMemberNumber(m.memberNumber) || 0), 0);
    if (!Number.isInteger(db.settings.memberSeq) || db.settings.memberSeq < maxSeq) db.settings.memberSeq = maxSeq;
  } else {
    db.members = [];
    db.favorites = []; // 会員を引き継がない場合はいいねも全て消去する
    db.pointLedger = [];
    db.settings.memberSeq = 0;
  }
  // ---- アップロード画像：ランクアイコンだけ残し、他は全て消す ----
  const keepUploads = new Set(db.rankTiers.map((t) => t.icon).filter(Boolean).map((u) => path.basename(u)));
  try {
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      if (!keepUploads.has(f)) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} }
    }
  } catch {}
  // 本人確認書類の画像は引き継ぎの有無によらず全て消す
  try { for (const f of fs.readdirSync(ID_DOC_DIR)) { try { fs.unlinkSync(path.join(ID_DOC_DIR, f)); } catch {} } } catch {}
  deleteCorruptDbFiles();
  saveNow(); // db.json.bak も消去後の内容で上書きされる
  send(res, 200, { ok: true, inheritMembers, membersKept });
});
/* ---- データを選択して削除（選択削除） ----
   店舗情報・メール設定・ランク設定・その他の店舗設定には一切触れず、選んだ
   カテゴリだけを削除する。譲渡用リセット（全消去）とは別機能で、そちらは無変更。
   安全策は譲渡用リセットと同等：管理ログイン＋現在のパスワード再入力が必須で、
   画面側でも同意チェック＋対象と件数の確認ダイアログを挟む。
   連番（申込番号・会員番号・商品バーコード等）は戻さない（番号の再利用防止）。 */
function selectiveDeleteCounts() {
  const finished = db.applications.filter((a) => FINISHED_STATUSES.includes(a.status)).length;
  const inactiveCards = db.cards.filter((c) => !c.active || (c.limitQuantity > 0 && appliedCount(c.id) >= c.limitQuantity)).length;
  return [
    { key: 'applicationsFinished', label: '申込履歴（完了した申込だけ）', note: '支払い完了・辞退（返送）・キャンセル・返送済みの申込。メッセージは残ります', count: finished },
    { key: 'applicationsAll', label: '申込履歴（全申込）', note: '進行中の申込も含む全ての申込。メッセージは残ります', count: db.applications.length },
    { key: 'cardsInactive', label: 'カード（受付終了・停止中だけ）', note: '公開停止中、または買取上限に達したカード', count: inactiveCards },
    { key: 'cardsAll', label: 'カード（全カード）', note: '公開中のカードも含む全てのカード', count: db.cards.length },
    { key: 'idImages', label: '本人確認画像', note: '画像のある会員は本人確認が未確認に戻ります（会員自体は残ります）', count: db.members.filter((m) => m.idImage).length },
    { key: 'messages', label: 'メッセージ・問い合わせ', note: 'お問い合わせと店舗発信メッセージの全スレッド', count: db.inquiries.length },
    { key: 'labelHistory', label: 'ラベル印刷履歴', note: '印刷済み記録のあるカードを未印刷に戻し、「一つ戻る」の履歴も消します', count: db.cards.filter((c) => c.labelPrintedAt).length },
    { key: 'recordPrintHistory', label: '取引記録の印刷履歴', note: '印刷済み記録のある申込を未印刷に戻します（申込自体は残ります）', count: db.applications.filter((a) => a.recordPrintedAt).length },
    { key: 'notices', label: 'お知らせ', note: '公開中・下書きを含む全てのお知らせ', count: db.notices.length },
    { key: 'emailLog', label: 'メール送信ログ', note: '送信ログだけを消します（メール設定は残ります）', count: (db.emailLog || []).length },
    { key: 'members', label: '会員（お客様）', note: '退会済み記録・仮登録・ポイント台帳・いいねも含みます。残る申込・メッセージの連絡先は匿名化されます', count: db.members.length },
  ];
}
/* 削除対象レコードが参照していたアップロード画像のうち、残りのデータのどこからも
   参照されなくなったファイルだけを消す（申込明細の画像スナップショット等で
   まだ使われている画像を消さないため）。参照判定はDB全体のJSONにURLが残るかで行う */
function deleteUnreferencedUploads(urls) {
  const uniq = [...new Set((urls || []).filter((u) => typeof u === 'string' && u.startsWith('/uploads/')))];
  if (!uniq.length) return;
  const rest = JSON.stringify(db);
  for (const u of uniq) if (!rest.includes(u)) deleteUploadFile(u);
}
function applicationUploadUrls(a) {
  const urls = [a.signature, ...(a.paymentPhotos || [])];
  for (const x of a.assessmentItems || []) urls.push(...(x.photos || []));
  return urls;
}
route('GET', '/api/admin/selective-delete', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, categories: selectiveDeleteCounts() });
});
route('POST', '/api/admin/selective-delete', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!verifyPassword(b.currentPassword || '', db.settings.adminPassHash)) return send(res, 401, { ok: false, error: '現在のパスワードが違います' });
  const defs = selectiveDeleteCounts();
  const known = new Set(defs.map((d) => d.key));
  if (!Array.isArray(b.categories) || !b.categories.length) return send(res, 400, { ok: false, error: '削除する項目を1つ以上選んでください' });
  const selected = [...new Set(b.categories)];
  const unknown = selected.filter((k) => typeof k !== 'string' || !known.has(k));
  if (unknown.length) return send(res, 400, { ok: false, error: '不正な削除項目が含まれています：' + unknown.join('、') });
  const deleted = {};
  /* 実行順：ラベル履歴→カード→申込→本人確認画像→メッセージ→お知らせ→メールログ→会員。
     カードの受付終了判定は申込の上限集計に依存するため申込より先に、
     会員は申込・メッセージの匿名化対象を確定させるため最後に処理する */
  const order = ['labelHistory', 'recordPrintHistory', 'cardsInactive', 'cardsAll', 'applicationsFinished', 'applicationsAll', 'idImages', 'messages', 'notices', 'emailLog', 'members'];
  for (const key of order) {
    if (!selected.includes(key)) continue;
    if (key === 'labelHistory') {
      let n = 0;
      for (const c of db.cards) if (c.labelPrintedAt || c.labelPrintedPrice != null) { c.labelPrintedAt = null; c.labelPrintedPrice = null; n++; }
      db.labelHistory = [];
      deleted[key] = n;
    } else if (key === 'recordPrintHistory') {
      let n = 0;
      for (const a of db.applications) if (a.recordPrintedAt) { a.recordPrintedAt = null; n++; }
      deleted[key] = n;
    } else if (key === 'cardsInactive' || key === 'cardsAll') {
      const targets = key === 'cardsAll' ? db.cards
        : db.cards.filter((c) => !c.active || (c.limitQuantity > 0 && appliedCount(c.id) >= c.limitQuantity));
      const ids = new Set(targets.map((c) => c.id));
      const urls = targets.map((c) => c.image);
      db.cards = db.cards.filter((c) => !ids.has(c.id));
      pruneFavoritesForCards(ids); // 消えたカードへのいいねも一緒に消す
      // ラベル「一つ戻る」履歴に消えたカードの記録が残らないようにする
      if (Array.isArray(db.labelHistory)) {
        db.labelHistory = db.labelHistory
          .map((h) => ({ ...h, items: (h.items || []).filter((it) => !ids.has(it.id)) }))
          .filter((h) => h.items.length);
      }
      deleteUnreferencedUploads(urls);
      deleted[key] = targets.length;
    } else if (key === 'applicationsFinished' || key === 'applicationsAll') {
      const targets = key === 'applicationsAll' ? db.applications
        : db.applications.filter((a) => FINISHED_STATUSES.includes(a.status));
      const ids = new Set(targets.map((a) => a.id));
      const urls = targets.flatMap(applicationUploadUrls);
      db.applications = db.applications.filter((a) => !ids.has(a.id));
      deleteUnreferencedUploads(urls);
      deleted[key] = targets.length;
    } else if (key === 'idImages') {
      let n = 0;
      for (const m of db.members) {
        if (!m.idImage) continue;
        deleteIdImage(m);
        m.idVerify = defaultIdVerify(); // 画像を消したら確認ステータスも未確認に戻す
        n++;
      }
      deleted[key] = n;
    } else if (key === 'messages') {
      deleted[key] = db.inquiries.length;
      db.inquiries = [];
    } else if (key === 'notices') {
      deleted[key] = db.notices.length;
      db.notices = [];
    } else if (key === 'emailLog') {
      deleted[key] = (db.emailLog || []).length;
      db.emailLog = [];
    } else if (key === 'members') {
      /* 退会処理と同じ匿名化を、残る申込・メッセージへ適用してから会員を消す。
         セッション・仮登録・本人確認画像・口座情報・ポイント台帳も一緒に消す */
      const memberIds = new Set(db.members.map((m) => m.id));
      const emails = new Set(db.members.map((m) => linkEmailKey(m.email)).filter(Boolean));
      const urls = [];
      for (const a of db.applications) {
        if (!memberIds.has(a.memberId)) continue;
        a.customer = { name: WITHDRAWN_NAME, phone: '', email: '', address: '', bank: '', note: '' };
        if (a.signature) { urls.push(a.signature); a.signature = null; }
      }
      for (const t of db.inquiries) {
        if (!memberIds.has(t.memberId)) continue;
        t.name = WITHDRAWN_NAME; t.email = ''; t.phone = '';
        t.customerUnread = false; t.adminUnread = false;
      }
      for (const m of db.members) deleteIdImage(m);
      deleted[key] = db.members.length;
      db.members = [];
      db.favorites = []; // 会員を消す場合はいいねも全て消す
      db.linkSsoTokens = [];
      db.sessions = db.sessions.filter((s) => s.kind !== 'member');
      db.pendingRegistrations = [];
      if (Array.isArray(db.pointLedger)) db.pointLedger = db.pointLedger.filter((e) => !memberIds.has(e.memberId) && !emails.has(linkEmailKey(e.email)));
      if (Array.isArray(db.linkActivity)) db.linkActivity = db.linkActivity.filter((e) => !emails.has(linkEmailKey(e.email)));
      deleteUnreferencedUploads(urls);
    }
  }
  saveNow();
  // 結果は画面の表示順（定義順）で返す
  const results = defs.filter((d) => selected.includes(d.key)).map((d) => ({ key: d.key, label: d.label, deleted: deleted[d.key] || 0 }));
  send(res, 200, { ok: true, results, categories: selectiveDeleteCounts() });
});
function needAdmin(req, res) {
  if (!getSession(req, 'admin')) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return false; }
  return true;
}
/* お問い合わせ管理：管理画面に届き、回答もサイト内で完結する（メールは使わない） */
route('GET', '/api/admin/inquiries', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const list = [...db.inquiries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(inquirySummary);
  send(res, 200, { ok: true, inquiries: list, unreadCount: db.inquiries.filter((t) => t.adminUnread).length });
});
route('GET', '/api/admin/inquiries/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const t = db.inquiries.find((x) => x.id === p.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  t.adminUnread = false; saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
route('POST', '/api/admin/inquiries/:id/reply', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const t = db.inquiries.find((x) => x.id === p.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  const b = await readBody(req);
  const body = cleanMessageBody(b);
  if (!body) return send(res, 400, { ok: false, error: '返信内容を入力してください' });
  if (body.length > MESSAGE_BODY_MAX) return send(res, 400, { ok: false, error: `返信は${MESSAGE_BODY_MAX}文字以内で入力してください` });
  const now = new Date().toISOString();
  t.messages.push({ from: 'admin', body, at: now });
  t.updatedAt = now;
   t.customerUnread = true; // お客様側で「新着返信あり」と分かるようにする
t.adminUnread = false;
if (t.status!== '対応中') t.status = '対応中'; // 店舗が返信したら対応中にする
saveDB();
emailShopMessage(t, body); // メール通知（店舗からのメッセージ）
send(res, 200, { ok: true, inquiry: inquiryView(t)});
});
route('POST', '/api/admin/inquiries/:id/status', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const t = db.inquiries.find((x) => x.id === p.id);
  if (!t) return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' });
  const b = await readBody(req);
  if (!INQUIRY_STATUSES.includes(b.status)) return send(res, 400, { ok: false, error: '不正なステータスです' });
  t.status = b.status;
  t.updatedAt = new Date().toISOString();
  saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
/* 店舗発信メッセージ（会員詳細から）：その会員宛てに新規スレッドを作る。
   applicationId を指定した場合は、その会員の申込であることを確認して申込に紐付ける
   （他人の申込には紐付けられない）。退会済み会員には送れない。
   メールは送らず、お客様がサイト（マイページ等）を見たときに表示される */
route('POST', '/api/admin/members/:memberId/messages', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m) return send(res, 404, { ok: false, error: '会員が見つかりません' });
  if (m.withdrawn) return send(res, 400, { ok: false, error: '退会済みの会員にはメッセージを送れません' });
  const b = await readBody(req);
  const body = cleanMessageBody(b);
  const bodyErr = messageBodyError(body); if (bodyErr) return send(res, 400, { ok: false, error: bodyErr });
  const subject = String(b.subject || '').trim();
  const subjectErr = messageSubjectError(subject); if (subjectErr) return send(res, 400, { ok: false, error: subjectErr });
  let application = null;
  if (b.applicationId) {
    application = db.applications.find((a) => a.id === b.applicationId && a.memberId === m.id) || null;
    if (!application) return send(res, 404, { ok: false, error: '申込が見つかりません（この会員の申込ではありません）' });
  }
  const t = createAdminMessage({ memberId: m.id, name: m.name, phone: m.phone, email: m.email, subject, body, application });
  send(res, 200, { ok: true, number: t.number, inquiry: inquiryView(t) });
});
/* 店舗発信メッセージ（申込詳細から）：その申込のお客様宛てに、申込紐付けで新規スレッドを作る。
   会員申込ならマイページに、非ログインでも受付番号（KB-）＋電話番号の状況確認に表示される。
   退会済み（連絡先が匿名化済み）の申込には送れない */
route('POST', '/api/admin/applications/:id/messages', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const mem = app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  if (mem && mem.withdrawn) return send(res, 400, { ok: false, error: '退会済みのお客様にはメッセージを送れません' });
  if (!app.customer || !String(app.customer.phone || '').trim()) return send(res, 400, { ok: false, error: 'お客様の電話番号がないためメッセージを送れません' });
  const b = await readBody(req);
  const body = cleanMessageBody(b);
  const bodyErr = messageBodyError(body); if (bodyErr) return send(res, 400, { ok: false, error: bodyErr });
  const subject = String(b.subject || '').trim();
  const subjectErr = messageSubjectError(subject); if (subjectErr) return send(res, 400, { ok: false, error: subjectErr });
  const t = createAdminMessage({
    memberId: app.memberId || null,
    name: app.customer.name || '', phone: app.customer.phone || '', email: app.customer.email || '',
    subject, body, application: app,
  });
  send(res, 200, { ok: true, number: t.number, inquiry: inquiryView(t) });
});
route('GET', '/api/admin/overview', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, {
    ok: true,
    cards: db.cards.map(adminCard),
    labelUndo: labelUndoView(),
    applications: [...db.applications].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((a) => {
        const mem = a.memberId ? db.members.find((x) => x.id === a.memberId) : null;
        return {
          ...a, payableAmount: payableAmount(a),
          // 申込に紐付いたメッセージの要約（店舗管理のみ。申込詳細で未読・履歴が分かるように）
          messageThreads: threadsForApplication(a).map(inquirySummary),
          // 会員番号は店舗管理だけに含める（退会済み会員の申込では出さない）
          memberNumber: mem && !mem.withdrawn ? (mem.memberNumber || '') : '',
          memberRank: mem && !mem.withdrawn ? rankFor(a.memberId).tier.name : null,
          memberRankIcon: mem && !mem.withdrawn ? (rankFor(a.memberId).tier.icon || '') : '',
          memberRankBonusPercent: mem && !mem.withdrawn ? rankFor(a.memberId).tier.bonusPercent : 0,
          // 申込時点の照合用：申込した会員の本人確認ステータス（退会済み・ゲストは null）
          memberIdVerifyStatus: mem && !mem.withdrawn ? ((mem.idVerify && mem.idVerify.status) || 'none') : null,
        };
      }),
    members: db.members.map((m) => {
      const st = memberStats(m.id);
      return {
        // 会員番号は退会済みでも廃番として表示する（店頭で古い会員証を読み取ったときの照合用）
        id: m.id, memberNumber: m.memberNumber || '', name: m.name, nickname: m.nickname || '', rankingOptOut: !!m.rankingOptOut, email: m.email, phone: m.phone, address: m.address || '', bank: m.bank || '', createdAt: m.createdAt || '',
        idVerifyStatus: (m.idVerify && m.idVerify.status) || 'none',
        emailVerified: !!m.emailVerifiedAt, emailVerifiedAt: m.emailVerifiedAt || null,
        withdrawn: !!m.withdrawn, withdrawnAt: m.withdrawnAt || '',
        rank: rankFor(m.id), pointBalance: pointBalanceOf(m.id),
        appCount: db.applications.filter((a) => a.memberId === m.id).length,
        paidCount: st.count, totalAmount: st.amount,
        rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount,
      };
    }),
    settings: { shopName: db.settings.shopName, shopIcon: imageUrlOrEmpty(db.settings.shopIcon), headerDisplay: headerDisplay(), taxMode: taxModeOf(db.settings.taxMode), address: db.settings.address, hours: db.settings.hours, permitNumber: db.settings.permitNumber, shippingAddress: db.settings.shippingAddress, label72295: normalizeLabel72295(db.settings.label72295), rankingEnabled: rankingEnabled() },
    rankTiers: rankTiersView(), badges: BADGES, statuses: STATUSES,
  });
});
/* 会員詳細（店舗管理のみ）：会員証バーコード／会員番号を読み取ったときに開く画面のデータ。
   登録情報・振込先の登録状況・本人確認ステータス・ランク・申込履歴の要約（直近20件）を返す。
   退会済み会員は個人情報を返さず、廃番であることだけを返す */
function adminMemberDetail(m) {
  const st = memberStats(m.id);
  const apps = db.applications.filter((a) => a.memberId === m.id)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const summary = apps.slice(0, 20).map((a) => ({
    id: a.id, number: a.number, method: a.method, channel: a.channel || 'online', status: a.status,
    createdAt: a.createdAt, totalAmount: a.totalAmount, payableAmount: payableAmount(a),
    rankTierId: a.rankTierId || null, rankTierName: a.rankTierName || '', rankBonusPercent: rankBonusPercentOf(a),
    taxMode: a.taxMode, taxAmount: a.taxAmount || 0, paidAt: a.paidAt || null, paidAmount: a.paidAmount != null ? a.paidAmount : null,
    acceptedAt: a.acceptedAt || null, hasSignature: !!a.signature,
    returnCount: (a.assessmentItems || []).filter((x) => x.returnStatus).length,
    items: (a.items || []).map((i) => ({ name: i.name, kind: i.kind || 'raw', qty: i.qty, unitListPrice: i.unitListPrice, taxMode: i.taxMode || 'incl' })),
  }));
  if (m.withdrawn) {
    return {
      id: m.id, memberNumber: m.memberNumber || '', withdrawn: true, withdrawnAt: m.withdrawnAt || '',
      appCount: apps.length, paidCount: st.count, totalAmount: st.amount,
      rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount, applications: summary,
    };
  }
  const iv = m.idVerify || defaultIdVerify();
  const bd = { ...(m.bankDetail || defaultBankDetail()) };
  return {
    id: m.id, memberNumber: m.memberNumber || '', withdrawn: false,
    name: m.name, email: m.email, phone: m.phone, address: m.address || '',
    bank: m.bank || '', bankDetail: bd,
    bankRegistered: !!(bd.name || bd.branch || bd.type || bd.number || bd.holder || m.bank),
    idVerify: { status: iv.status || 'none', docType: iv.docType || '', submittedAt: iv.submittedAt || '', verifiedAt: iv.verifiedAt || '', method: iv.method || '', rejectNote: iv.rejectNote || '' },
    hasIdImage: !!m.idImage,
    emailVerified: !!m.emailVerifiedAt, emailVerifiedAt: m.emailVerifiedAt || null,
    rank: rankFor(m.id), createdAt: m.createdAt || '',
    appCount: apps.length, paidCount: st.count, totalAmount: st.amount,
    // うち複製引き継ぎで繰り越したランク実績（paidCount／totalAmount とランク判定に含む。
    // 申込履歴・ランキングには含まれない）。管理画面の会員詳細で内訳として表示する
    rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount, applications: summary,
    // この会員とのメッセージ・お問い合わせの要約（直近20件・店舗管理のみ）
    messages: db.inquiries.filter((t) => t.memberId === m.id)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 20).map(inquirySummary),
  };
}
/* 会員番号での会員照会（店舗管理のみ）：バーコードリーダー（キーボード入力）／手入力の会員番号で
   会員詳細を開く。会員番号は認証情報ではないため、管理ログインなしでは絶対に返さない。
   見つからない場合は 404、退会済みの場合は withdrawn:true で返す（店頭でその旨を案内できるように） */
route('GET', '/api/admin/members/lookup', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const raw = new URL(req.url, 'http://localhost').searchParams.get('number') || '';
  const number = normalizeMemberNumberInput(raw);
  if (!number) return send(res, 400, { ok: false, error: '会員番号の形式が正しくありません（例：M000001）' });
  const m = db.members.find((x) => x.memberNumber === number);
  if (!m) return send(res, 404, { ok: false, error: `会員番号 ${number} の会員は見つかりませんでした` });
  send(res, 200, { ok: true, member: adminMemberDetail(m) });
});
/* 店頭査定の開始（店舗管理のみ）：読み取った会員の申込を店舗側で作成する。
   お客様のオンライン申込と同じ申込レコード（method=店頭、channel=admin-store）を作るため、
   査定入力（状態A〜D・査定額・満額・写真・備考・一部返送）・サイン承諾・振込待ち／振込写真・
   買取上限・消費税区分は既存の仕組みがそのまま効き、お客様のマイページ履歴にも通常の申込として表示される。
   お客様情報は会員登録情報をスナップショットとして保存する */
route('POST', '/api/admin/members/:memberId/applications', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m) return send(res, 404, { ok: false, error: '会員が見つかりません' });
  if (m.withdrawn) return send(res, 400, { ok: false, error: `会員番号 ${m.memberNumber || ''} は退会済みのため、店頭査定を開始できません` });
  const b = await readBody(req);
  const note = String(b.note != null ? b.note : ((b.customer && b.customer.note) || '')).trim();
  const { app, error } = buildApplication({
    method: 'store',
    items: Array.isArray(b.items) ? b.items : [],
    freeItems: Array.isArray(b.freeItems) ? b.freeItems : [],
    customer: { name: m.name, phone: m.phone, email: m.email, address: m.address || '', bank: m.bank || '', note },
  }, m.id, 'admin-store');
  if (error) return send(res, 400, { ok: false, error });
  send(res, 200, { ok: true, number: app.number, application: { ...app, payableAmount: payableAmount(app), memberNumber: m.memberNumber || '' } });
});
/* 店頭でのサイン承諾（店舗管理のみ）：査定額を提示した後、お客様ご本人に店舗の端末へ
   サインしていただいて承諾を記録する。お客様が自分のマイページでサインする従来の方法もそのまま使える */
route('POST', '/api/admin/applications/:id/accept-signature', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ承諾できます' });
  const b = await readBody(req);
  const err = applySignatureAccept(app, b.signature);
  if (err) return send(res, 400, { ok: false, error: err });
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 店頭での辞退（店舗管理のみ）：お客様が査定に同意しない場合に、その場で辞退として記録する */
route('POST', '/api/admin/applications/:id/decline', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ辞退できます' });
  applyDecline(app);
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 取引記録の印刷済み記録（管理画面のみ）：印刷完了を確認してから呼ばれる想定で、
   対象申込に recordPrintedAt を記録する。再印刷時は日時が更新される */
route('POST', '/api/admin/applications/record-printed', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x) => typeof x === 'string'))] : [];
  if (!ids.length || ids.length > 100) return send(res, 400, { ok: false, error: '対象の申込を1〜100件で指定してください' });
  const now = new Date().toISOString();
  const updated = [];
  for (const id of ids) {
    const app = db.applications.find((a) => a.id === id);
    if (!app) continue;
    app.recordPrintedAt = now;
    updated.push({ id: app.id, number: app.number, recordPrintedAt: now });
  }
  if (!updated.length) return send(res, 404, { ok: false, error: '対象の申込が見つかりません' });
  saveDB();
  send(res, 200, { ok: true, updated });
});
/* 本人確認の管理：確認待ち／確認済みの一覧（画像自体は含めない。画像は専用エンドポイントで返す） */
route('GET', '/api/admin/id-verifications', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const view = (m) => ({
    id: m.id, memberNumber: m.memberNumber || '', name: m.name, phone: m.phone, email: m.email,
    docType: (m.idVerify && m.idVerify.docType) || '', submittedAt: (m.idVerify && m.idVerify.submittedAt) || '',
    verifiedAt: (m.idVerify && m.idVerify.verifiedAt) || '', method: (m.idVerify && m.idVerify.method) || '',
    hasImage: !!m.idImage,
  });
  send(res, 200, {
    ok: true,
    pending: db.members.filter((m) => !m.withdrawn && m.idVerify && m.idVerify.status === 'pending').map(view),
    verified: db.members.filter((m) => !m.withdrawn && m.idVerify && m.idVerify.status === 'verified').map(view),
  });
});
/* 本人確認書類の画像：管理者認証でのみ返す（公開URLでは配信しない）。印刷（A4コピー）にもこの経路を使う */
route('GET', '/api/admin/id-verifications/:memberId/image', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m || !m.idImage) return send(res, 404, { ok: false, error: '本人確認書類の画像がありません' });
  const f = path.join(ID_DOC_DIR, path.basename(m.idImage));
  if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: '本人確認書類の画像がありません' });
  res.writeHead(200, { 'Content-Type': path.extname(f).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
/* 本人確認の承認：確認記録（確認日時・確認方法）を保存する。書類画像は店舗の取引記録として保持し、削除しない */
route('POST', '/api/admin/id-verifications/:memberId/approve', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m || !m.idVerify || m.idVerify.status !== 'pending') return send(res, 404, { ok: false, error: '確認待ちの本人確認が見つかりません' });
  const b = await readBody(req);
  m.idVerify.status = 'verified';
  m.idVerify.verifiedAt = new Date().toISOString();
  m.idVerify.method = String(b.method || '').trim().slice(0, 100) || '書類画像の確認';
  m.idVerify.rejectNote = '';
  saveDB();
  send(res, 200, { ok: true, member: memberPublic(m) });
});
/* 本人確認の却下：理由を記録し、書類画像は保持せず削除する（お客様は再提出できる） */
route('POST', '/api/admin/id-verifications/:memberId/reject', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m || !m.idVerify || m.idVerify.status !== 'pending') return send(res, 404, { ok: false, error: '確認待ちの本人確認が見つかりません' });
  const b = await readBody(req);
  m.idVerify.status = 'rejected';
  m.idVerify.rejectNote = String(b.note || '').trim().slice(0, 500);
  m.idVerify.verifiedAt = '';
  m.idVerify.method = '';
  deleteIdImage(m);
  saveDB();
  send(res, 200, { ok: true, member: memberPublic(m) });
});
/* お知らせ管理：店舗がお客様画面トップに表示する告知を作成・編集・削除する。
   タイトル・本文はプレーンテキストとして保存し、表示側で必ずエスケープする（XSS対策） */
route('GET', '/api/admin/notices', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, notices: sortNotices(db.notices).map(adminNotice) });
});
route('POST', '/api/admin/notices', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const title = String(b.title || '').trim().slice(0, 200);
  const body = String(b.body || '').trim().slice(0, 5000);
  if (!title) return send(res, 400, { ok: false, error: 'タイトルを入力してください' });
  const now = new Date().toISOString();
  const n = { id: uid(), title, body, published: b.published !== false, createdAt: now, updatedAt: now };
  db.notices.push(n); saveDB();
  send(res, 200, { ok: true, notice: adminNotice(n) });
});
route('PUT', '/api/admin/notices/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) return send(res, 404, { ok: false, error: 'お知らせが見つかりません' });
  const b = await readBody(req);
  if (b.title !== undefined) {
    const t = String(b.title).trim().slice(0, 200);
    if (!t) return send(res, 400, { ok: false, error: 'タイトルを入力してください' });
    n.title = t;
  }
  if (b.body !== undefined) n.body = String(b.body).trim().slice(0, 5000);
  if (b.published !== undefined) n.published = !!b.published;
  n.updatedAt = new Date().toISOString();
  saveDB();
  send(res, 200, { ok: true, notice: adminNotice(n) });
});
route('DELETE', '/api/admin/notices/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const i = db.notices.findIndex((x) => x.id === p.id);
  if (i < 0) return send(res, 404, { ok: false, error: 'お知らせが見つかりません' });
  db.notices.splice(i, 1); saveDB();
  send(res, 200, { ok: true });
});
/* 商品バーコードでのカード照会（店舗管理のみ）：ラベルのバーコードを読み取ると、そのカードの
   編集・価格・上限確認へ進める。お客様向けには公開しない */
route('GET', '/api/admin/cards/lookup', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const raw = new URL(req.url, 'http://localhost').searchParams.get('number') || '';
  const number = normalizeCardBarcodeInput(raw);
  if (!number) return send(res, 400, { ok: false, error: '商品バーコード番号の形式が正しくありません（例：C0000019）' });
  if (number === 'check') return send(res, 400, { ok: false, error: '商品バーコード番号のチェックデジットが合っていません。番号をご確認ください' });
  const card = db.cards.find((c) => c.barcodeNumber === number);
  if (!card) return send(res, 404, { ok: false, error: `商品バーコード ${number} のカードは見つかりませんでした` });
  send(res, 200, { ok: true, card: adminCard(card) });
});
route('POST', '/api/admin/cards', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!b.name) return send(res, 400, { ok: false, error: 'カード名が必要です' });
  // カードごとの消費税区分：未指定は ''（全体設定に従う）。指定された場合は許可リストのみ
  if (b.taxMode !== undefined && !CARD_TAX_MODES.includes(b.taxMode)) return send(res, 400, { ok: false, error: '消費税区分が不正です' });
  const card = {
    id: uid(), name: b.name, category: b.category || '', storePrice: yen(b.storePrice), mailPrice: yen(b.mailPrice),
    bonusPercent: yen(b.bonusPercent), badge: BADGES.includes(b.badge) ? b.badge : '', newBadgeAt: b.badge === '新着' ? new Date().toISOString() : null, limitQuantity: Math.max(0, parseInt(b.limitQuantity, 10) || 0),
    active: b.active !== false, image: imageUrlOrEmpty(b.image), taxMode: cardTaxModeOf(b.taxMode), createdAt: new Date().toISOString(), // 関連カードの新着順判定用
  };
  // 種類別価格（PSA10／PSA9／PSA8以下／BOX／パック／未開封）：未指定・空欄は受付なし(null)
  for (const f of KIND_PRICE_FIELDS) card[f] = optPriceOrNull(b[f]);
  // 画像URLが指定された場合は、その画像を取得してカード画像として設定する（ファイルアップロードより優先）
  if (b.imageUrl) {
    try { card.image = await fetchImageToUploads(b.imageUrl, 'card-' + card.id); }
    catch (e) { return send(res, 400, { ok: false, error: '画像URLから読み込めませんでした：' + e.message }); }
  }
  // 商品バーコード番号を自動発行する（発行後は固定。再発行はしない）
  card.barcodeNumber = nextCardBarcodeNumber();
  db.cards.push(card); saveDB();
  send(res, 200, { ok: true, card: adminCard(card) });
});
/* カード一括登録：配列を1件ずつ検証して登録する。1件のエラーで全体は止めず、
   登録できた件数と、スキップした行（行番号と理由）を返す */
const BULK_MAX = 500;
/* 数値欄の表記ゆれ（全角数字・カンマ・¥・円・空白）を吸収してから解釈する。空欄は null */
function parseBulkNumber(v) {
  if (v === undefined || v === null) return { value: null };
  const s = String(v).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,，¥円\s]/g, '');
  if (s === '') return { value: null };
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return { error: true };
  return { value: n };
}
route('POST', '/api/admin/cards/bulk', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!Array.isArray(b.cards)) return send(res, 400, { ok: false, error: 'cards の配列が必要です' });
  if (b.cards.length > BULK_MAX) return send(res, 400, { ok: false, error: `一括登録は1回につき${BULK_MAX}件までです（${b.cards.length}件が送られました）` });
  const created = [];
  const skipped = [];
  const pendingImages = []; // 画像URL付きの行：カード登録後に画像取得を試みる
  const knownNames = new Set(db.cards.map((c) => String(c.name).trim()));
  b.cards.forEach((raw, i) => {
    const row = Number.isInteger(raw && raw.row) ? raw.row : i + 1;
    const item = raw || {};
    const name = String(item.name || '').trim();
    if (!name) { skipped.push({ row, reason: 'カード名がありません' }); return; }
    if (knownNames.has(name)) { skipped.push({ row, reason: `「${name}」は既に登録されています` }); return; }
    const store = parseBulkNumber(item.storePrice);
    if (store.error) { skipped.push({ row, reason: '店頭価格が数値ではありません' }); return; }
    const mail = parseBulkNumber(item.mailPrice);
    if (mail.error) { skipped.push({ row, reason: '郵送価格が数値ではありません' }); return; }
    const bonus = parseBulkNumber(item.bonusPercent);
    if (bonus.error) { skipped.push({ row, reason: 'アップ率が数値ではありません' }); return; }
    const limit = parseBulkNumber(item.limitQuantity);
    if (limit.error) { skipped.push({ row, reason: '買取上限枚数が数値ではありません' }); return; }
    // 8列目以降（任意）：種類別価格（PSA10／PSA9／PSA8以下／BOX／パック／未開封）。空欄は「その種類は受付なし(null)」
    const kindPrices = {};
    for (const k of KINDS) {
      if (k.key === 'raw') continue;
      const ks = parseBulkNumber(item[k.bulkStoreField]);
      if (ks.error) { skipped.push({ row, reason: `${k.label}店頭価格が数値ではありません` }); return; }
      const km = parseBulkNumber(item[k.bulkMailField]);
      if (km.error) { skipped.push({ row, reason: `${k.label}郵送価格が数値ではありません` }); return; }
      kindPrices[k.storeField] = ks.value;
      kindPrices[k.mailField] = km.value;
    }
    const badge = String(item.badge || '').trim();
    if (badge && !BADGES.includes(badge)) { skipped.push({ row, reason: `バッジ「${badge}」が不正です` }); return; }
    // 消費税区分（任意列）：未指定・空欄は ''（全体設定に従う＝従来のCSVのまま）。指定時は許可リストのみ
    if (item.taxMode !== undefined && item.taxMode !== null && !CARD_TAX_MODES.includes(item.taxMode)) { skipped.push({ row, reason: '消費税区分が不正です' }); return; }
    const card = {
      id: uid(), name, category: String(item.category || '').trim(),
      storePrice: store.value || 0, mailPrice: mail.value || 0,
      ...kindPrices,
      bonusPercent: bonus.value || 0, badge, newBadgeAt: badge === '新着' ? new Date().toISOString() : null,
      limitQuantity: limit.value ? Math.floor(limit.value) : 0,
      active: item.active !== false, image: '', taxMode: cardTaxModeOf(item.taxMode), createdAt: new Date().toISOString(),
      // 一括登録でも商品バーコード番号を1件ずつ自動発行する
      barcodeNumber: nextCardBarcodeNumber(),
    };
    db.cards.push(card);
    knownNames.add(name);
    created.push(card);
    // 10列目（任意）：画像URL。取得はカード登録後に行い、失敗してもカード自体は登録する
    const imageUrl = String(item.imageUrl || '').trim();
    if (imageUrl) pendingImages.push({ card, row, url: imageUrl });
  });
  // 画像URLの取得：失敗した行は画像なしで登録し、警告として行番号と理由を報告する（全体は止めない）
  const warnings = [];
  for (const p of pendingImages) {
    try { p.card.image = await fetchImageToUploads(p.url, 'card-' + p.card.id); }
    catch (e) { warnings.push({ row: p.row, reason: '画像取得失敗：' + e.message + '（カードは画像なしで登録しました）' }); }
  }
  if (created.length) saveDB();
  send(res, 200, { ok: true, created: created.length, skipped, warnings, cards: created.map(adminCard) });
});
route('PUT', '/api/admin/cards/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  const b = await readBody(req);
  // カードごとの消費税区分：指定された場合は許可リストのみ（不正なら他の項目も変更せずに拒否する）
  if (b.taxMode !== undefined && !CARD_TAX_MODES.includes(b.taxMode)) return send(res, 400, { ok: false, error: '消費税区分が不正です' });
  // 商品バーコード番号（barcodeNumber）は発行後固定のため、送られてきても変更しない
  if (b.name !== undefined) card.name = b.name;
  if (b.category !== undefined) card.category = b.category;
  if (b.storePrice !== undefined) card.storePrice = yen(b.storePrice);
  if (b.mailPrice !== undefined) card.mailPrice = yen(b.mailPrice);
  // 種類別価格（PSA10／PSA9／PSA8以下／BOX／パック／未開封）：送られた項目だけ更新する。空欄は受付なし(null)
  for (const f of KIND_PRICE_FIELDS) if (b[f] !== undefined) card[f] = optPriceOrNull(b[f]);
  if (b.bonusPercent !== undefined) card.bonusPercent = yen(b.bonusPercent);
  if (b.badge !== undefined) {
    const nextBadge = BADGES.includes(b.badge) ? b.badge : '';
    if (nextBadge !== '新着') card.newBadgeAt = null;
    else if (!newBadgeEffective(card)) card.newBadgeAt = new Date().toISOString(); // 付け直し・期限切れからの再設定で3日を更新
    card.badge = nextBadge;
  }
  if (b.limitQuantity !== undefined) card.limitQuantity = Math.max(0, parseInt(b.limitQuantity, 10) || 0);
  if (b.active !== undefined) card.active = !!b.active;
  if (b.taxMode !== undefined) card.taxMode = b.taxMode;
  if (b.image !== undefined) { const v = imageUrlOrEmpty(b.image); if (card.image && card.image !== v) deleteUploadFile(card.image); card.image = v; }
  // 画像URLが指定された場合は、その画像を取得して現在の画像と差し替える（ファイルアップロードより優先）
  if (b.imageUrl) {
    try {
      const v = await fetchImageToUploads(b.imageUrl, 'card-' + card.id);
      if (card.image && card.image !== v) deleteUploadFile(card.image);
      card.image = v;
    } catch (e) { return send(res, 400, { ok: false, error: '画像URLから読み込めませんでした：' + e.message }); }
  }
  saveDB();
  send(res, 200, { ok: true, card: adminCard(card) });
});
route('DELETE', '/api/admin/cards/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (card) deleteUploadFile(card.image);
  db.cards = db.cards.filter((c) => c.id !== p.id);
  pruneFavoritesForCards([p.id]); // 消えたカードへのいいねも一緒に消す
  saveDB();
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
  send(res, 200, { ok: true, url: card.image, card: adminCard(card) });
});
route('DELETE', '/api/admin/cards/:id/image', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const card = db.cards.find((c) => c.id === p.id);
  if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  deleteUploadFile(card.image);
  card.image = '';
  saveDB();
  send(res, 200, { ok: true, card: adminCard(card) });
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
   const wasPaid = app.status === '支払い完了';
const prevAppStatus = app.status;
app.status = b.status;
if (wasPaid && INACTIVE.includes(b.status)) linkApplicationReversed(app);
saveDB();
if (b.status === '査定額提示済み' && prevAppStatus!== '査定額提示済み') emailAssessmentReady(app); // メール通知（査定結果）
  send(res, 200, { ok: true, application: app });
});
/* 振込完了：振込証跡写真（必須・最大6枚）と振込完了日時・振込金額メモを保存して「支払い完了」にする専用操作 */
route('POST', '/api/admin/applications/:id/complete-payment', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!['成立・振込待ち', '振込手続き中', '承諾済み'].includes(app.status)) return send(res, 400, { ok: false, error: '振込待ちの申込のみ振込完了にできます' });
  // 全明細が返送対象の申込は支払い対象が無いので振込完了できない（返送手続きを進めること）
  const retCount = (app.assessmentItems || []).filter((x) => x.returnStatus).length;
  if (app.assessmentItems.length && retCount === app.assessmentItems.length) return send(res, 400, { ok: false, error: '全てのカードが返送対象のため、振込完了はできません' });
  const b = await readBody(req);
  const photos = Array.isArray(b.photos) ? b.photos.map(imageUrlOrEmpty).filter(Boolean).slice(0, 6) : [];
  if (!photos.length) return send(res, 400, { ok: false, error: '振込完了には振込明細などの写真が必須です' });
  app.paymentPhotos = photos;
  app.paidAt = new Date().toISOString();
  if (b.amount !== undefined && b.amount !== '' && b.amount !== null) app.paymentAmountMemo = yen(b.amount);
  refreshAppTax(app);
  // 実際に支払った額を記録する（金額メモがあればそれ、無ければ返送分を除いたお支払い額＝税別申込では税込額）
  app.paidAmount = app.paymentAmountMemo != null ? app.paymentAmountMemo : payableAmount(app);
   app.status = '支払い完了';
linkApplicationPaid(app);
saveDB();
emailApplicationPaid(app); // メール通知（支払い完了）
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 一部返送：明細（1枚）ごとに「返送対象にする（返送待ち）／返送済みにする／買取に戻す」を切り替える。
   返送対象になった明細は買取上限の枠に戻り、お支払い額（payableAmount）からも外れる */
route('POST', '/api/admin/applications/:id/return-item', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.status === 'キャンセル') return send(res, 400, { ok: false, error: 'キャンセル済みの申込は変更できません' });
  const b = await readBody(req);
  const idx = parseInt(b.index, 10);
  if (!Number.isInteger(idx) || !app.assessmentItems[idx]) return send(res, 400, { ok: false, error: '明細が見つかりません' });
  const st = b.returnStatus;
  if (st !== null && st !== '返送待ち' && st !== '返送済み') return send(res, 400, { ok: false, error: '不正な返送ステータスです' });
  const prevReturn = app.assessmentItems[idx].returnStatus;
  app.assessmentItems[idx].returnStatus = st;
  // 支払い完了後の返送切替は販売在庫へ反映する（返送→減算／買取に戻す→再加算）
  if (app.status === '支払い完了' && prevReturn !== st) {
    const x = app.assessmentItems[idx];
    x.linkSeq = (x.linkSeq || 0) + 1;
    if (!prevReturn && st) {
      enqueueLinkEvent('inventory-reversal', { linkKey: linkKeyForLine(app, x), qty: 1, applicationNumber: app.number },
        'buyback-invrev-' + app.id + '-' + idx + '-' + x.linkSeq);
    } else if (prevReturn && !st) {
      enqueueLinkEvent('inventory-in', linkInventoryPayload(app, x),
        'buyback-inv-' + app.id + '-' + idx + '-re' + x.linkSeq);
    }
  }
  // 辞退（全返送）の申込は、全明細が返送済みになったら申込ステータスも「返送済み」に進める（戻した場合は辞退へ戻す）
  if (app.status === '辞退（返送）' && app.assessmentItems.length && app.assessmentItems.every((x) => x.returnStatus === '返送済み')) app.status = '返送済み';
  else if (app.status === '返送済み' && app.assessmentItems.some((x) => x.returnStatus !== '返送済み')) app.status = '辞退（返送）';
  refreshAppTax(app); // 返送対象の増減で課税対象額が変わるため税額も合わせる
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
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
  // ランク買取アップ率は査定提示時点で会員の現在ランクを確定させる。
  // 査定額（1枚ごとの入力額）はアップ前の金額として扱い、お支払い額へ自動加算する
  // （管理が手で上乗せする必要はない）。退会済み・会員なしは 0%
  const mem = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  if (mem && !mem.withdrawn) {
    const tier = rankFor(mem.id).tier;
    app.rankTierId = tier.id; app.rankTierName = tier.name; app.rankBonusPercent = tier.bonusPercent;
  } else {
    app.rankTierId = null; app.rankTierName = ''; app.rankBonusPercent = 0;
  }
   refreshAppTax(app);
app.status = '査定額提示済み';
saveDB();
emailAssessmentReady(app); // メール通知（査定結果）
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 店舗アイコン（店名の横に表示する画像）：管理画面から設定・差し替え・削除できる。
   未設定（空文字）のときはお客様画面に何も表示しない（従来どおり店名のみ） */
route('POST', '/api/admin/shop-icon', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.data || '');
  if (!m) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 5 * 1024 * 1024) return send(res, 400, { ok: false, error: '画像サイズが大きすぎます（5MBまで）' });
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `shop-icon-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
  deleteUploadFile(db.settings.shopIcon);
  db.settings.shopIcon = '/uploads/' + fname;
  saveDB();
  send(res, 200, { ok: true, url: db.settings.shopIcon });
});
route('DELETE', '/api/admin/shop-icon', async (req, res) => {
  if (!needAdmin(req, res)) return;
  deleteUploadFile(db.settings.shopIcon);
  db.settings.shopIcon = '';
  saveDB();
  send(res, 200, { ok: true, url: '' });
});
route('PUT', '/api/admin/settings', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (b.headerDisplay !== undefined && !['logo', 'logoName', 'name'].includes(b.headerDisplay)) return send(res, 400, { ok: false, error: 'ヘッダー表示の設定が不正です' });
  if (b.headerDisplay !== undefined) db.settings.headerDisplay = b.headerDisplay;
  for (const k of ['shopName', 'address', 'hours', 'permitNumber', 'shippingAddress']) if (b[k] !== undefined) db.settings[k] = b[k];
  if (typeof db.settings.shopName === 'string') db.settings.shopName = db.settings.shopName.trim();
  if (b.taxMode !== undefined) {
    if (!TAX_MODES.includes(b.taxMode)) return send(res, 400, { ok: false, error: '価格表示（消費税）の設定が不正です' });
    db.settings.taxMode = b.taxMode;
  }
  if (b.label72295 !== undefined) db.settings.label72295 = normalizeLabel72295(b.label72295);
  if (b.rankingEnabled !== undefined) {
    if (typeof b.rankingEnabled !== 'boolean') return send(res, 400, { ok: false, error: 'ランキング表示設定が不正です' });
    db.settings.rankingEnabled = b.rankingEnabled;
  }
  saveDB();
  send(res, 200, { ok: true });
});
/* 会員ランク条件の保存：2〜10段階。先頭（基本ランク）は条件0件／¥0・
   買取アップ率0%に固定し、2段目以降は件数・累計金額とも下のランク以上
   （単調非減少）でなければならない。買取アップ率の単調性は強制しない
   （特典中心の上位ランクなど、店舗の自由な設計を妨げないため）。
   アイコンは専用APIでのみ変更し、保存では既存アイコンをIDで引き継ぐ。
   削除されたランクのアイコン画像ファイルは保存成功時に削除する */
route('PUT', '/api/admin/rank-tiers', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  if (!Array.isArray(b.tiers) || b.tiers.length < RANK_TIER_MIN || b.tiers.length > RANK_TIER_MAX) {
    return send(res, 400, { ok: false, error: `ランクは${RANK_TIER_MIN}〜${RANK_TIER_MAX}段階で設定してください` });
  }
  const curTiers = normalizeRankTiers(db.rankTiers);
  const curIcons = {};
  for (const t of curTiers) curIcons[t.id] = t.icon;
  // 整数項目の検証：数値文字列（管理画面の入力値）も受け付けるが、小数・負数・空欄は拒否する
  const parseIntField = (v) => {
    if (typeof v === 'number') return Number.isInteger(v) ? v : null;
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
    return null;
  };
  const tiers = [];
  const seenIds = new Set();
  for (let i = 0; i < b.tiers.length; i++) {
    const t = (b.tiers[i] && typeof b.tiers[i] === 'object') ? b.tiers[i] : {};
    let id = typeof t.id === 'string' ? t.id.trim() : '';
    if (!id) {
      // ID未指定の新規ランクには一意で安定したIDを発行する（アイコン紐付け用）
      do { id = 'tier-' + crypto.randomBytes(6).toString('hex'); } while (seenIds.has(id) || curIcons[id] !== undefined);
    } else if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return send(res, 400, { ok: false, error: 'ランクIDの形式が不正です' });
    }
    if (seenIds.has(id)) return send(res, 400, { ok: false, error: 'ランクIDが重複しています' });
    seenIds.add(id);
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name || name.length > 20) return send(res, 400, { ok: false, error: 'ランク名は1〜20文字で入力してください' });
    let minCount = 0, minAmount = 0, bonusPercent = 0;
    if (i > 0) {
      minCount = parseIntField(t.minCount);
      minAmount = parseIntField(t.minAmount);
      if (minCount === null || minCount < 0 || minCount > RANK_MIN_COUNT_MAX) {
        return send(res, 400, { ok: false, error: `「${name}」の条件（件数）は0〜${RANK_MIN_COUNT_MAX}の整数で入力してください` });
      }
      if (minAmount === null || minAmount < 0 || minAmount > RANK_MIN_AMOUNT_MAX) {
        return send(res, 400, { ok: false, error: `「${name}」の条件（累計金額）は0〜${RANK_MIN_AMOUNT_MAX}の整数で入力してください` });
      }
      const bonus = (typeof t.bonusPercent === 'string' && t.bonusPercent.trim() === '') ? NaN : Number(t.bonusPercent);
      if (!Number.isFinite(bonus) || bonus < 0 || bonus > RANK_BONUS_MAX) {
        return send(res, 400, { ok: false, error: `「${name}」の買取アップ率は0〜${RANK_BONUS_MAX}%で入力してください` });
      }
      bonusPercent = bonus;
      const prev = tiers[i - 1];
      if (minCount < prev.minCount || minAmount < prev.minAmount) {
        return send(res, 400, { ok: false, error: `「${name}」の条件は下のランク「${prev.name}」以上にしてください（件数・累計金額とも）` });
      }
    }
    // 先頭（基本ランク）は入力値によらず 0件／¥0・アップ率0% に固定する
    tiers.push({
      id, name, minCount, minAmount, bonusPercent,
      perks: typeof t.perks === 'string' ? t.perks.slice(0, 200) : '',
      icon: curIcons[id] || '',
    });
  }
  // 削除されたランクのアイコン画像を掃除する（残るランクのアイコンはIDで引き継ぎ済み）
  for (const t of curTiers) if (!seenIds.has(t.id)) deleteUploadFile(t.icon);
  db.rankTiers = tiers;
  saveDB();
  send(res, 200, { ok: true, rankTiers: rankTiersView() });
});
/* ランクアイコン（ランク名の横に表示する画像）：ランクごとに設定・差し替え・削除できる。
   未設定（空文字）のときはランク名のみの従来表示。店舗アイコンと同じ保存方式 */
route('POST', '/api/admin/rank-tiers/:id/icon', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  db.rankTiers = normalizeRankTiers(db.rankTiers);
  const tier = db.rankTiers.find((t) => t.id === p.id);
  if (!tier) return send(res, 404, { ok: false, error: 'ランクが見つかりません' });
  const b = await readBody(req);
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.data || '');
  if (!m) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 5 * 1024 * 1024) return send(res, 400, { ok: false, error: '画像サイズが大きすぎます（5MBまで）' });
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const fname = `rank-icon-${String(tier.id).replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
  deleteUploadFile(tier.icon);
  tier.icon = '/uploads/' + fname;
  saveDB();
  send(res, 200, { ok: true, url: tier.icon, rankTiers: rankTiersView() });
});
route('DELETE', '/api/admin/rank-tiers/:id/icon', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  db.rankTiers = normalizeRankTiers(db.rankTiers);
  const tier = db.rankTiers.find((t) => t.id === p.id);
  if (!tier) return send(res, 404, { ok: false, error: 'ランクが見つかりません' });
  deleteUploadFile(tier.icon);
  tier.icon = '';
  saveDB();
  send(res, 200, { ok: true, url: '', rankTiers: rankTiersView() });
});

/* ---- Star CloudPRNT（レシート／ラベルプリンター連携） ----
   プリンター側が定期的にサーバーへ問い合わせ（ポーリング）し、印刷ジョブがあれば
   取得して印刷する方式（Star CloudPRNT プロトコル）。店舗のネットワークにポート開放は不要。
   - プリンターURL: /cloudprnt/:role/:token（role=receipt|label、token=48桁hexの秘密トークン）
   - POST（ポーリング）: {printerMAC,statusCode,jobToken?} → {jobReady,mediaTypes?,jobToken?}
   - GET ?mac=&type=&token=ジョブID: StarPRNTバイナリを返す
   - DELETE ?mac=&code=200%20OK&token=ジョブID: 印刷完了（codeが200始まり）／失敗の通知
   ジョブ内容は StarPRNT コマンド（初期化・UTF-8有効化・配置・太字・Code128・カット）で組み立てる。
   トークンとジョブ内容は店舗管理APIだけに含め、公開・会員APIには絶対に含めない */
const CLOUDPRNT_ROLES = ['receipt', 'label'];
const CLOUDPRNT_MEDIA_TYPE = 'application/vnd.star.starprnt';
const PRINT_JOB_STATUSES = ['queued', 'sent', 'completed', 'failed', 'cancelled'];
function defaultCloudPrntRole() { return { enabled: false, token: '', lastPollAt: null, mac: '', model: '', statusCode: '' }; }
/* 旧DB（cloudPrnt／printJobs が無い）や壊れた値を安全な形にそろえる。変更があったら true を返す */
function ensureCloudPrnt() {
  let changed = false;
  if (!db.settings || typeof db.settings !== 'object') { db.settings = {}; changed = true; }
  if (!db.settings.cloudPrnt || typeof db.settings.cloudPrnt !== 'object') {
    db.settings.cloudPrnt = { receipt: defaultCloudPrntRole(), label: defaultCloudPrntRole() };
    changed = true;
  }
  for (const role of CLOUDPRNT_ROLES) {
    const cur = db.settings.cloudPrnt[role];
    if (!cur || typeof cur !== 'object') { db.settings.cloudPrnt[role] = defaultCloudPrntRole(); changed = true; continue; }
    if (typeof cur.enabled !== 'boolean') { cur.enabled = !!cur.enabled; changed = true; }
    if (typeof cur.token !== 'string') { cur.token = ''; changed = true; }
    if (cur.lastPollAt !== null && typeof cur.lastPollAt !== 'string') { cur.lastPollAt = null; changed = true; }
    for (const k of ['mac', 'model', 'statusCode']) if (typeof cur[k] !== 'string') { cur[k] = cur[k] == null ? '' : String(cur[k]); changed = true; }
  }
  if (!Array.isArray(db.printJobs)) { db.printJobs = []; changed = true; }
  if (!Number.isInteger(db.settings.printJobSeq) || db.settings.printJobSeq < 0) { db.settings.printJobSeq = 0; changed = true; }
  const maxSeq = db.printJobs.reduce((m, j) => Math.max(m, Number(j && j.seq) || 0), 0);
  if (db.settings.printJobSeq < maxSeq) { db.settings.printJobSeq = maxSeq; changed = true; }
  return changed;
}
/* 譲渡用リセット用：トークン・接続情報・ジョブ・連番をすべて初期化する */
function resetCloudPrnt() {
  db.settings.cloudPrnt = { receipt: defaultCloudPrntRole(), label: defaultCloudPrntRole() };
  db.printJobs = [];
  db.settings.printJobSeq = 0;
}
const newCloudPrntToken = () => crypto.randomBytes(24).toString('hex'); // 48桁hex
/* 期限切れジョブの失敗化：待機中（queued）が24時間、送信済み（sent）が10分を超えたら失敗にする。
   履歴は直近200件まで保持する（待機中・送信済みのジョブは件数調整で消さない） */
function expirePrintJobs(nowMs) {
  ensureCloudPrnt();
  const now = nowMs || Date.now();
  let changed = false;
  for (const j of db.printJobs) {
    if (j.status === 'queued' && now - Date.parse(j.createdAt || 0) > 24 * 60 * 60 * 1000) {
      j.status = 'failed'; j.error = '24時間以内に印刷されなかったため期限切れになりました'; j.completedAt = new Date(now).toISOString(); changed = true;
    } else if (j.status === 'sent' && now - Date.parse(j.sentAt || j.createdAt || 0) > 10 * 60 * 1000) {
      j.status = 'failed'; j.error = '送信後10分以内に完了通知がなかったため失敗になりました'; j.completedAt = new Date(now).toISOString(); changed = true;
    }
  }
  if (db.printJobs.length > 200) {
    let excess = db.printJobs.length - 200;
    db.printJobs = db.printJobs.filter((j) => {
      if (excess > 0 && ['completed', 'failed', 'cancelled'].includes(j.status)) { excess--; changed = true; return false; }
      return true;
    });
  }
  return changed;
}
/* ジョブの管理画面向け表現（印刷バイナリ contentB64 は含めない） */
function publicPrintJob(j) {
  return {
    id: j.id, seq: j.seq, role: j.role, kind: j.kind, title: j.title, status: j.status,
    textPreview: j.textPreview || '', createdAt: j.createdAt, sentAt: j.sentAt || null,
    completedAt: j.completedAt || null, error: j.error || null,
  };
}
function enqueuePrintJob(role, kind, title, buf, preview) {
  ensureCloudPrnt();
  expirePrintJobs();
  db.settings.printJobSeq += 1;
  const job = {
    id: crypto.randomBytes(12).toString('hex'), seq: db.settings.printJobSeq, role, kind,
    title: String(title || ''), status: 'queued',
    contentB64: Buffer.from(buf).toString('base64'), textPreview: String(preview || ''),
    createdAt: new Date().toISOString(), sentAt: null, completedAt: null, error: null,
  };
  db.printJobs.push(job);
  expirePrintJobs(); // 件数調整（直近200件）
  saveDB();
  return job;
}

/* ---- StarPRNT 組み立て（レシート幅48文字・全角=2） ---- */
const CP_ESC = 0x1B, CP_GS = 0x1D;
const cpBytes = (...b) => Buffer.from(b);
const cpInit = () => Buffer.concat([
  cpBytes(CP_ESC, 0x40), // ESC @ 初期化
  cpBytes(CP_ESC, CP_GS, 0x29, 0x55, 0x02, 0x00, 0x30, 0x01), // ESC GS ) U UTF-8有効化
]);
const cpAlign = (n) => cpBytes(CP_ESC, CP_GS, 0x61, n); // ESC GS a n（0=左 1=中央 2=右）
const cpBoldOn = () => cpBytes(CP_ESC, 0x45); // ESC E
const cpBoldOff = () => cpBytes(CP_ESC, 0x46); // ESC F
const cpCut = () => Buffer.concat([Buffer.from('\n\n\n', 'utf8'), cpBytes(CP_ESC, 0x64, 0x03)]); // 紙送り＋ESC d 3 カット
function cpBarcode128(data) {
  const ascii = String(data || '').replace(/[^\x20-\x7E]/g, '');
  if (!ascii) return Buffer.alloc(0);
  return Buffer.concat([cpBytes(CP_ESC, 0x62, 0x06, 0x02, 0x02, 0x50), Buffer.from(ascii, 'ascii'), cpBytes(0x1E)]);
}
const cpClean = (s) => String(s == null ? '' : s).replace(/[\x00-\x1F\x7F]/g, ' ');
/* 文字幅：全角（日本語・全角記号など）は2、それ以外は1 */
function cpCharWidth(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0xA4CF) || (c >= 0xAC00 && c <= 0xD7A3)
    || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFE30 && c <= 0xFE4F) || (c >= 0xFF00 && c <= 0xFF60)
    || (c >= 0xFFE0 && c <= 0xFFE6) ? 2 : 1;
}
const cpWidth = (s) => [...String(s)].reduce((n, ch) => n + cpCharWidth(ch), 0);
/* 幅に合わせて折り返す（全角=2）。改行はそのまま行として分ける */
function cpWrap(s, width) {
  const w = width || 48;
  const out = [];
  for (const rawLine of String(s == null ? '' : s).split('\n')) {
    let line = '', lw = 0;
    for (const ch of rawLine) {
      const cw = cpCharWidth(ch);
      if (lw + cw > w && line) { out.push(line); line = ch === ' ' ? '' : ch; lw = ch === ' ' ? 0 : cw; }
      else { line += ch; lw += cw; }
    }
    out.push(line);
  }
  return out;
}
const cpPadRight = (s, width) => String(s) + ' '.repeat(Math.max(0, (width || 48) - cpWidth(s)));
const cpPadLeft = (s, width) => ' '.repeat(Math.max(0, (width || 48) - cpWidth(s))) + String(s);
/* 左寄せ項目＋右寄せ金額の1行。入りきらなければ項目を折り返して金額を次の行に右寄せする */
function cpLineLR(left, right, width) {
  const w = width || 48;
  const l = String(left), r = String(right);
  if (cpWidth(l) + 1 + cpWidth(r) <= w) return [l + ' '.repeat(w - cpWidth(l) - cpWidth(r)) + r];
  return [...cpWrap(l, w), cpPadLeft(r, w)];
}
const cpYen = (n) => '¥' + (Number(n) || 0).toLocaleString('ja-JP');
/* 日時表示は日本時間（Asia/Tokyo）で固定する（サーバーのタイムゾーンに依存しない） */
function cpJstDateTime(d) {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d || new Date());
  const g = (t) => (parts.find((x) => x.type === t) || {}).value || '';
  return `${g('year')}/${g('month')}/${g('day')} ${g('hour')}:${g('minute')}`;
}
/* テキスト行の配列＋コマンドから StarPRNT バイナリとプレビュー文字列を組み立てるビルダー。
   parts: {align:0|1|2} / {bold:true|false} / {text:'...'} / {lines:[...]} / {barcode:'...'} / {feed:n} */
function buildStarPrnt(parts, cutFeeds) {
  const chunks = [cpInit()];
  const preview = [];
  for (const part of parts) {
    if (part.align !== undefined) chunks.push(cpAlign(part.align));
    else if (part.bold !== undefined) chunks.push(part.bold ? cpBoldOn() : cpBoldOff());
    else if (part.barcode !== undefined) {
      chunks.push(cpBarcode128(part.barcode));
      chunks.push(Buffer.from('\n', 'utf8'));
      preview.push(`[バーコード: ${part.barcode}]`);
    } else if (part.feed !== undefined) {
      chunks.push(Buffer.from('\n'.repeat(part.feed), 'utf8'));
      for (let i = 0; i < part.feed; i++) preview.push('');
    } else {
      const lines = part.lines || cpWrap(cpClean(part.text), part.width || 48);
      for (const line of lines) { chunks.push(Buffer.from(cpClean(line) + '\n', 'utf8')); preview.push(line); }
    }
  }
  if (cutFeeds === undefined) chunks.push(cpCut());
  else chunks.push(Buffer.concat([Buffer.from('\n'.repeat(cutFeeds), 'utf8'), cpBytes(CP_ESC, 0x64, 0x03)]));
  return { buf: Buffer.concat(chunks), preview: preview.join('\n') };
}
/* テスト印刷（レシート／ラベル共通） */
function buildTestPrint(role) {
  const roleLabel = role === 'label' ? 'ラベル' : 'レシート';
  return buildStarPrnt([
    { align: 1 }, { bold: true }, { text: db.settings.shopName || 'カードショップ' }, { bold: false },
    { text: `CloudPRNT テスト印刷（${roleLabel}）` },
    { align: 0 }, { text: '-'.repeat(48) },
    { text: `日時：${cpJstDateTime(new Date())}` },
    { text: 'この紙が印刷されていれば、プリンターとサイトの接続は正常です。' },
    { align: 1 }, { barcode: 'TEST-PRINT' }, { text: 'TEST-PRINT' },
    { text: 'ありがとうございました' },
  ]);
}
/* 査定明細スリップ（レシートプリンター用・幅48文字） */
function buildAssessmentSlip(app) {
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const memberName = (member && !member.withdrawn && member.name) || (app.customer && app.customer.name) || '';
  const memberNumber = member && !member.withdrawn ? (member.memberNumber || '') : '';
  const payable = payableAmount(app);
  const tax = Math.floor(Math.max(0, taxableBaseAmount(app)) / 10);
  const hasTax = app.taxMode === 'excl' || app.taxMode === 'mixed';
  const hasRet = (app.assessmentItems || []).some((x) => x.returnStatus);
  const parts = [
    { align: 1 }, { bold: true }, { text: db.settings.shopName || 'カードショップ' },
    { text: '査定明細' }, { bold: false },
    { align: 0 }, { text: '-'.repeat(48) },
    { text: `日時：${cpJstDateTime(new Date())}` },
    { text: `受付番号：${app.number}（${app.method === 'store' ? '店頭買取' : '郵送買取'}${app.channel === 'admin-store' ? '・店頭受付' : ''}）` },
    ...(memberName ? [{ text: `お名前：${memberName} 様` }] : []),
    ...(memberNumber ? [{ text: `会員番号：${memberNumber}` }] : []),
    { text: `状態：${app.status}` },
    { text: '-'.repeat(48) },
  ];
  for (const x of app.assessmentItems || []) {
    const it = (app.items || [])[x.itemIndex];
    const name = (it && it.name) || x.name || 'カード';
    const kind = it && it.cardId ? `（${kindDef(it.kind).label}）` : '';
    parts.push({ lines: cpWrap(`${name}${kind}`, 48) });
    const priceText = x.returnStatus ? '返送対象'
      : x.price != null ? cpYen(x.price) + (itemTaxModeOf(app, x) === 'excl' ? '（税別）' : '') : '-';
    parts.push({ lines: cpLineLR(`  状態：${x.grade || '-'}`, priceText, 48) });
    if (x.note) parts.push({ lines: cpWrap(`  備考：${x.note}`, 48) });
  }
  parts.push({ text: '-'.repeat(48) });
  parts.push({ lines: cpLineLR('査定合計', cpYen(app.totalAmount) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  const bd = payableBreakdown(app);
  if (hasRet) parts.push({ lines: cpLineLR('返送分を除く小計', cpYen(bd.base) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  if (bd.uplift > 0) parts.push({ lines: cpLineLR(`ランクアップ（${app.rankTierName || ''} +${rankBonusPercentOf(app)}%）`, cpYen(bd.uplift), 48) });
  if (app.taxMode === 'mixed') parts.push({ lines: cpLineLR('うち税別カード分（課税対象）', cpYen(taxableBaseAmount(app)) + '（税別）', 48) });
  if (hasTax) parts.push({ lines: cpLineLR('消費税（10%）', cpYen(tax), 48) });
  parts.push({ bold: true });
  parts.push({ lines: cpLineLR('お支払い額', cpYen(payable) + (hasTax ? '（税込）' : ''), 48) });
  parts.push({ bold: false });
  if (app.acceptedAt) parts.push({ text: `承諾日時：${cpJstDateTime(new Date(app.acceptedAt))}（サイン承諾済み）` });
  if (app.status === '支払い完了' && app.paidAt) parts.push({ text: `振込完了日時：${cpJstDateTime(new Date(app.paidAt))}` });
  parts.push({ align: 1 }, { feed: 1 }, { barcode: app.number }, { text: app.number });
  parts.push({ text: 'ありがとうございました' });
  return buildStarPrnt(parts);
}
/* 受付票スリップ（レシートプリンター用）：店名・受付番号・バーコード（受付番号）・日時・区分・お名前・枚数合計。
   copyLabel は「お客様用」「店用控え」等の表記（空なら表記なし） */
function buildReceptionSlip(app, copyLabel) {
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const memberName = (member && !member.withdrawn && member.name) || (app.customer && app.customer.name) || '';
  const qty = (app.items || []).reduce((n, i) => n + Number(i.qty || 0), 0);
  return buildStarPrnt([
    { align: 1 }, { bold: true }, { text: db.settings.shopName || 'カードショップ' },
    { text: '買取受付票' + (copyLabel ? `（${copyLabel}）` : '') }, { bold: false },
    { align: 0 }, { text: '-'.repeat(48) },
    { text: `受付日時：${cpJstDateTime(app.createdAt ? new Date(app.createdAt) : new Date())}` },
    { text: `区分：${app.method === 'store' ? '店頭買取' : '郵送買取'}${app.channel === 'admin-store' ? '（店頭受付）' : ''}` },
    ...(memberName ? [{ text: `お名前：${memberName} 様` }] : []),
    { text: `枚数：合計 ${qty} 枚` },
    { text: '-'.repeat(48) },
    { align: 1 }, { bold: true }, { text: app.number }, { bold: false },
    { barcode: app.number }, { text: app.number },
    { text: app.method === 'store' ? '査定が終わるまでこの票をお持ちください' : 'この票を荷物に貼るか同封してください' },
  ]);
}
/* 商品バーコードラベル1枚分（ラベルプリンター用）：カード名・店頭買取価格・バーコード・番号 */
function buildCardLabel(card) {
  const taxExcl = effectiveCardTaxMode(card) === 'excl';
  return buildStarPrnt([
    { align: 1 }, { bold: true },
    { lines: cpWrap(cpClean(card.name), 32) },
    { text: `店頭買取 ${cpYen(card.storePrice)}${taxExcl ? '（税別）' : ''}`, width: 32 },
    { bold: false },
    { barcode: card.barcodeNumber || '' },
    { text: card.barcodeNumber || '', width: 32 },
  ], 1);
}

/* ---- CloudPRNT プリンター向けエンドポイント（トークン認証） ---- */
/* レート制限：IPごとに1分あたり全体600回・認証失敗60回を超えたら 429 */
const cloudPrntRate = new Map();
function cloudPrntRateBucket(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  let b = cloudPrntRate.get(ip);
  if (!b || now - b.windowStart >= 60000) { b = { windowStart: now, total: 0, failed: 0 }; cloudPrntRate.set(ip, b); }
  if (cloudPrntRate.size > 10000) { // 古いバケットを掃除してメモリを抑える
    for (const [k, v] of cloudPrntRate) if (now - v.windowStart >= 60000) cloudPrntRate.delete(k);
  }
  return b;
}
/* トークン照合（定数時間比較）。無効・不一致は 404（存在を漏らさない）、レート超過は 429。
   成功したらその役割の設定を、失敗したら null を返す（レスポンスはここで返す） */
function cloudPrntAuth(req, res, role, token) {
  ensureCloudPrnt();
  const bucket = cloudPrntRateBucket(req);
  bucket.total += 1;
  if (bucket.total > 600) { send(res, 429, { ok: false, error: 'too many requests' }); return null; }
  const cfg = CLOUDPRNT_ROLES.includes(role) ? db.settings.cloudPrnt[role] : null;
  let ok = false;
  if (cfg && cfg.enabled && cfg.token && token) {
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(sha256(cfg.token), 'hex');
    ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!ok) {
    bucket.failed += 1;
    if (bucket.failed > 60) send(res, 429, { ok: false, error: 'too many requests' });
    else send(res, 404, { ok: false, error: 'not found' });
    return null;
  }
  return cfg;
}
/* プリンターからの本文をそのまま読む（空・不正JSONでも落とさない） */
function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 1024 * 1024) chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}
/* ポーリング（POST）：接続情報を記録し、待機中の最古ジョブがあれば jobReady を返す */
route('POST', '/cloudprnt/:role/:token', async (req, res, p) => {
  const cfg = cloudPrntAuth(req, res, p.role, p.token);
  if (!cfg) { req.resume(); return; }
  const raw = await readRawBody(req);
  let body = {};
  try { body = JSON.parse(raw.toString('utf8')) || {}; } catch { body = {}; }
  cfg.lastPollAt = new Date().toISOString();
  if (body.printerMAC) cfg.mac = String(body.printerMAC).slice(0, 100);
  if (body.statusCode !== undefined && body.statusCode !== null && body.statusCode !== '') cfg.statusCode = String(body.statusCode).slice(0, 100);
  const ua = String(req.headers['user-agent'] || '').slice(0, 200);
  if (ua) cfg.model = ua;
  expirePrintJobs();
  const job = db.printJobs.filter((j) => j.role === p.role && j.status === 'queued')
    .sort((a, b) => a.seq - b.seq)[0];
  saveDB();
  if (job) return send(res, 200, { jobReady: true, mediaTypes: [CLOUDPRNT_MEDIA_TYPE], jobToken: job.id });
  return send(res, 200, { jobReady: false });
});
/* ジョブ取得（GET）：token=ジョブID（無ければ待機中の最古）。取得済み・完了済みは 410 */
route('GET', '/cloudprnt/:role/:token', async (req, res, p) => {
  const cfg = cloudPrntAuth(req, res, p.role, p.token);
  if (!cfg) return;
  expirePrintJobs();
  const q = new URL(req.url, 'http://localhost').searchParams;
  const jobId = q.get('token') || '';
  let job;
  if (jobId) {
    job = db.printJobs.find((j) => j.id === jobId && j.role === p.role);
    if (!job) { saveDB(); return send(res, 404, { ok: false, error: 'job not found' }); }
    if (job.status !== 'queued') { saveDB(); return send(res, 410, { ok: false, error: 'job already taken' }); }
  } else {
    job = db.printJobs.filter((j) => j.role === p.role && j.status === 'queued').sort((a, b) => a.seq - b.seq)[0];
    if (!job) { saveDB(); return send(res, 404, { ok: false, error: 'no job' }); }
  }
  job.status = 'sent';
  job.sentAt = new Date().toISOString();
  saveDB();
  const buf = Buffer.from(job.contentB64 || '', 'base64');
  res.writeHead(200, { 'Content-Type': CLOUDPRNT_MEDIA_TYPE, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
});
/* 印刷結果通知（DELETE）：code が 200 始まりなら完了、それ以外は失敗。
   不明なジョブでも 200 を返してプリンターの再送を止める */
route('DELETE', '/cloudprnt/:role/:token', async (req, res, p) => {
  const cfg = cloudPrntAuth(req, res, p.role, p.token);
  if (!cfg) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const jobId = q.get('token') || '';
  const code = String(q.get('code') || '');
  const job = jobId ? db.printJobs.find((j) => j.id === jobId && j.role === p.role) : null;
  if (job && (job.status === 'sent' || job.status === 'queued')) {
    if (code.startsWith('200')) {
      job.status = 'completed'; job.completedAt = new Date().toISOString(); job.error = null;
    } else {
      job.status = 'failed'; job.completedAt = new Date().toISOString();
      job.error = code ? `プリンターエラー（code=${code}）` : 'プリンターから失敗が通知されました';
    }
    saveDB();
  }
  send(res, 200, { ok: true });
});

/* ---- CloudPRNT 店舗管理API（管理ログイン必須） ---- */
function cloudPrntAdminState() {
  ensureCloudPrnt();
  if (expirePrintJobs()) saveDB();
  const roles = {};
  for (const role of CLOUDPRNT_ROLES) {
    const cfg = db.settings.cloudPrnt[role];
    roles[role] = {
      enabled: !!cfg.enabled, token: cfg.token || '',
      urlPath: cfg.token ? `/cloudprnt/${role}/${cfg.token}` : '',
      lastPollAt: cfg.lastPollAt || null, mac: cfg.mac || '', model: cfg.model || '', statusCode: cfg.statusCode || '',
      pending: db.printJobs.filter((j) => j.role === role && (j.status === 'queued' || j.status === 'sent')).length,
    };
  }
  const jobs = [...db.printJobs].sort((a, b) => b.seq - a.seq).slice(0, 50).map(publicPrintJob);
  return { roles, jobs };
}
route('GET', '/api/admin/cloudprnt', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, ...cloudPrntAdminState() });
});
route('PUT', '/api/admin/cloudprnt', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  const b = await readBody(req);
  if (!CLOUDPRNT_ROLES.includes(b.role)) return send(res, 400, { ok: false, error: '役割（receipt／label）が不正です' });
  const cfg = db.settings.cloudPrnt[b.role];
  cfg.enabled = b.enabled === true;
  if (cfg.enabled && !cfg.token) cfg.token = newCloudPrntToken(); // 有効化時にURL用トークンを発行する
  saveDB();
  send(res, 200, { ok: true, ...cloudPrntAdminState() });
});
route('POST', '/api/admin/cloudprnt/:role/regenerate-token', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  if (!CLOUDPRNT_ROLES.includes(p.role)) return send(res, 400, { ok: false, error: '役割（receipt／label）が不正です' });
  db.settings.cloudPrnt[p.role].token = newCloudPrntToken(); // 旧URLは即座に無効になる
  saveDB();
  send(res, 200, { ok: true, ...cloudPrntAdminState() });
});
route('POST', '/api/admin/cloudprnt/:role/test-print', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  if (!CLOUDPRNT_ROLES.includes(p.role)) return send(res, 400, { ok: false, error: '役割（receipt／label）が不正です' });
  if (!db.settings.cloudPrnt[p.role].enabled) return send(res, 400, { ok: false, error: 'プリンターが有効になっていません。先に有効化してください' });
  const { buf, preview } = buildTestPrint(p.role);
  const job = enqueuePrintJob(p.role, 'test', `テスト印刷（${p.role === 'label' ? 'ラベル' : 'レシート'}）`, buf, preview);
  send(res, 200, { ok: true, job: publicPrintJob(job), queued: 1 });
});
/* 査定明細をレシートプリンターへ送る（査定入力済み＝totalAmount がある申込のみ） */
route('POST', '/api/admin/cloudprnt/print-assessment', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.totalAmount == null) return send(res, 400, { ok: false, error: '先に査定を入力してください' });
  const { buf, preview } = buildAssessmentSlip(app);
  const job = enqueuePrintJob('receipt', 'assessment', `査定明細 ${app.number}`, buf, preview);
  send(res, 200, { ok: true, job: publicPrintJob(job), queued: 1 });
});
/* 受付票をレシートプリンターへ送る。copies=2 のときはお客様用＋店用控えの2ジョブ */
route('POST', '/api/admin/cloudprnt/print-slip', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const labels = b.copies === 2 ? ['お客様用', '店用控え'] : [''];
  const jobs = labels.map((label) => {
    const { buf, preview } = buildReceptionSlip(app, label);
    return enqueuePrintJob('receipt', 'slip', `受付票 ${app.number}${label ? `（${label}）` : ''}`, buf, preview);
  });
  send(res, 200, { ok: true, queued: jobs.length, jobs: jobs.map(publicPrintJob) });
});
/* 商品バーコードラベルをラベルプリンターへ送る（1カード=1ジョブ・最大200件） */
route('POST', '/api/admin/cloudprnt/print-labels', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  if (!db.settings.cloudPrnt.label.enabled) return send(res, 400, { ok: false, error: 'ラベルプリンターが無効です。CloudPRNT設定で有効にしてください（送信失敗時は印刷済みに記録されません）' });
  const b = await readBody(req);
  let cards;
  if (b.all === true) cards = db.cards.filter((c) => c.active && !(c.limitQuantity > 0 && appliedCount(c.id) >= c.limitQuantity)); // 全カード送信でも受付終了・停止中は対象外
  else if (Array.isArray(b.cardIds)) {
    const ids = [...new Set(b.cardIds.map((x) => String(x)))];
    cards = ids.map((id) => db.cards.find((c) => c.id === id)).filter(Boolean);
    if (ids.length && !cards.length) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
  } else return send(res, 400, { ok: false, error: 'cardIds または all が必要です' });
  if (!cards.length) return send(res, 400, { ok: false, error: '印刷するカードがありません' });
  const requested = cards.length;
  const capped = requested > 200;
  if (capped) cards = cards.slice(0, 200);
  const labelBefore = [];
  const jobs = cards.map((card) => {
    const { buf, preview } = buildCardLabel(card);
    const job = enqueuePrintJob('label', 'label', `ラベル ${card.name}`, buf, preview);
    if (job) { labelBefore.push(labelSnapshotOf(card)); markLabelPrinted(card); } // 送信（キュー投入）成功時点で印刷済みとして記録
    return job;
  }).filter(Boolean);
  pushLabelHistory('print', labelBefore);
  saveDB();
  send(res, 200, { ok: true, queued: jobs.length, requested, capped, jobs: jobs.map(publicPrintJob), labelUndo: labelUndoView() });
});
/* ブラウザ印刷したカードラベルを印刷済みとして記録する（店舗管理のみ・最大200件） */
route('POST', '/api/admin/labels/mark-printed', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const ids = Array.isArray(b.cardIds) ? [...new Set(b.cardIds.map((x) => String(x)))] : [];
  if (!ids.length) return send(res, 400, { ok: false, error: '印刷したカードを指定してください' });
  if (ids.length > 200) return send(res, 400, { ok: false, error: '一度に記録できるラベルは200件までです' });
  const updated = [];
  const labelBefore = [];
  for (const id of ids) {
    const card = db.cards.find((c) => c.id === id);
    if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
    if (!card.barcodeNumber) continue;
    labelBefore.push(labelSnapshotOf(card));
    markLabelPrinted(card);
    updated.push(adminCard(card));
  }
  if (!updated.length) return send(res, 400, { ok: false, error: 'ラベル印刷の対象カードがありません' });
  pushLabelHistory('print', labelBefore);
  saveDB();
  send(res, 200, { ok: true, count: updated.length, cards: updated, labelUndo: labelUndoView() });
});
/* ラベル印刷記録をリセットして「未印刷」に戻す（店舗管理のみ）。
   ids / cardIds のどちらでも受け付ける。受付終了・停止中のカードも対象にできる。
   実際に記録があったカードだけを数え、変更前を履歴に残す（「一つ戻る」で復元できる） */
route('POST', '/api/admin/labels/reset', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const raw = Array.isArray(b.ids) ? b.ids : (Array.isArray(b.cardIds) ? b.cardIds : []);
  const ids = [...new Set(raw.map((x) => String(x)))];
  if (!ids.length) return send(res, 400, { ok: false, error: 'リセットするカードを指定してください' });
  if (ids.length > 1000) return send(res, 400, { ok: false, error: '一度にリセットできるのは1000件までです' });
  const targets = [];
  for (const id of ids) {
    const card = db.cards.find((c) => c.id === id);
    if (!card) return send(res, 404, { ok: false, error: 'カードが見つかりません' });
    targets.push(card);
  }
  const changed = targets.filter((card) => card.labelPrintedAt || card.labelPrintedPrice != null);
  const labelBefore = changed.map(labelSnapshotOf);
  for (const card of changed) { card.labelPrintedAt = null; card.labelPrintedPrice = null; }
  pushLabelHistory('reset', labelBefore);
  saveDB();
  send(res, 200, { ok: true, count: changed.length, cards: targets.map(adminCard), labelUndo: labelUndoView() });
});
/* ラベル印刷記録の直前の変更（印刷記録／リセット）を1つ戻す（店舗管理のみ）。
   戻した操作自体は履歴に積まない（やり直しはしない） */
route('POST', '/api/admin/labels/undo', async (req, res) => {
  if (!needAdmin(req, res)) return;
  await readBody(req);
  if (!Array.isArray(db.labelHistory) || !db.labelHistory.length) return send(res, 400, { ok: false, error: '戻せる操作がありません' });
  const h = db.labelHistory.pop();
  const updated = [];
  for (const it of h.items) {
    const card = db.cards.find((c) => c.id === it.id);
    if (!card) continue;
    card.labelPrintedAt = typeof it.at === 'string' ? it.at : null;
    card.labelPrintedPrice = Number.isInteger(it.price) ? it.price : null;
    updated.push(adminCard(card));
  }
  saveDB();
  send(res, 200, { ok: true, count: updated.length, undoneType: h.type, cards: updated, labelUndo: labelUndoView() });
});
route('POST', '/api/admin/cloudprnt/jobs/:id/cancel', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  const job = db.printJobs.find((j) => j.id === p.id);
  if (!job) return send(res, 404, { ok: false, error: '印刷ジョブが見つかりません' });
  if (job.status !== 'queued') return send(res, 400, { ok: false, error: '待機中のジョブだけキャンセルできます' });
  job.status = 'cancelled'; job.completedAt = new Date().toISOString(); job.error = '店舗管理からキャンセルされました';
  saveDB();
  send(res, 200, { ok: true, job: publicPrintJob(job) });
});
route('POST', '/api/admin/cloudprnt/jobs/:id/reprint', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  const job = db.printJobs.find((j) => j.id === p.id);
  if (!job) return send(res, 404, { ok: false, error: '印刷ジョブが見つかりません' });
  const copy = enqueuePrintJob(job.role, job.kind, job.title, Buffer.from(job.contentB64 || '', 'base64'), job.textPreview);
  send(res, 200, { ok: true, job: publicPrintJob(copy), queued: 1 });
});
/* 起動時に旧DBを補完する（cloudPrnt／printJobs が無い旧データでもそのまま動く） */
if (ensureCloudPrnt()) saveDB();


/* ---- 買取集計（店舗管理のみ・図で集計） ----
   集計は保存済みレコードからその都度計算する（集計用の保存データは持たないため、
   譲渡用リセットの扱いは元データに従う）。公開API・お客様画面には一切出さない。
   対象は「支払い完了」の申込のみ。金額は実際に支払った額（paidAmount、
   無ければ返送分を除くお支払い額 payableAmount）で、ランク実績と同じ数え方。
   日付は支払い日時（paidAt、無い旧申込は申込日時）を日本時間の日付で数える。
   種類別・カテゴリ別は返送分を除く査定明細（1枚ごとの査定額）の合計で、
   ランクアップ額・消費税の加算分は含まない。査定明細が無い旧申込は
   申込明細の掲載価格×数量で代用する */
const ANALYTICS_PERIODS = ['today', 'week', 'month', 'lastMonth', 'year', 'all', 'custom'];
function analyticsJstToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function analyticsJstDate(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return null;
  return new Date(t + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function analyticsAddDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function analyticsValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/* 期間パラメータの解釈。earliest は全期間の開始日（最も古い対象レコードの日付）。
   戻り値 { period, from, to, granularity } または { error }。粒度は92日を超えると月別 */
function analyticsPeriod(params, earliest) {
  const period = ANALYTICS_PERIODS.includes(params.get('period')) ? params.get('period') : 'month';
  const today = analyticsJstToday();
  let from, to;
  if (period === 'today') { from = to = today; }
  else if (period === 'week') {
    const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0=日曜
    from = analyticsAddDays(today, -((dow + 6) % 7)); // 月曜始まり
    to = analyticsAddDays(from, 6);
  } else if (period === 'month') { from = today.slice(0, 8) + '01'; to = analyticsAddDays(analyticsAddDays(from, 32).slice(0, 8) + '01', -1); }
  else if (period === 'lastMonth') {
    const firstThis = today.slice(0, 8) + '01';
    to = analyticsAddDays(firstThis, -1);
    from = to.slice(0, 8) + '01';
  } else if (period === 'year') { from = today.slice(0, 4) + '-01-01'; to = today.slice(0, 4) + '-12-31'; }
  else if (period === 'custom') {
    from = params.get('from') || '';
    to = params.get('to') || '';
    if (!analyticsValidDate(from) || !analyticsValidDate(to)) return { error: '開始日と終了日を YYYY-MM-DD 形式で指定してください' };
    if (from > to) return { error: '開始日は終了日以前の日付にしてください' };
  } else { // all
    from = earliest && analyticsValidDate(earliest) ? earliest : today;
    to = today;
    if (from > to) from = to;
  }
  const days = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
  return { period, from, to, days, granularity: days > 92 ? 'month' : 'day' };
}
/* 推移グラフのバケット（日別／月別）を期間分すべて用意する（買取0の日も出す） */
function analyticsBuckets(range) {
  const buckets = [];
  if (range.granularity === 'month') {
    let cur = range.from.slice(0, 7);
    const last = range.to.slice(0, 7);
    while (cur <= last && buckets.length < 240) {
      buckets.push({ key: cur, label: cur.replace('-', '/') });
      const d = new Date(cur + '-01T00:00:00Z');
      d.setUTCMonth(d.getUTCMonth() + 1);
      cur = d.toISOString().slice(0, 7);
    }
  } else {
    let cur = range.from;
    while (cur <= range.to && buckets.length < 1200) {
      buckets.push({ key: cur, label: Number(cur.slice(5, 7)) + '/' + Number(cur.slice(8, 10)) });
      cur = analyticsAddDays(cur, 1);
    }
  }
  return buckets;
}
const analyticsBucketKey = (range, dateStr) => (range.granularity === 'month' ? dateStr.slice(0, 7) : dateStr);
function buybackAnalytics(params, forceGranularity) {
  const dated = db.applications
    .filter((a) => a.status === '支払い完了')
    .map((a) => ({ a, date: analyticsJstDate(a.paidAt || a.createdAt) }))
    .filter((x) => x.date);
  const earliest = dated.length ? dated.map((x) => x.date).sort()[0] : null;
  const range = analyticsPeriod(params, earliest);
  if (range.error) return range;
  if (forceGranularity) range.granularity = forceGranularity;
  const inRange = dated.filter((x) => x.date >= range.from && x.date <= range.to);
  const series = analyticsBuckets(range).map((b) => ({ ...b, total: 0, count: 0, store: 0, mail: 0 }));
  const byKey = new Map(series.map((b) => [b.key, b]));
  const kpi = { total: 0, count: 0, storeTotal: 0, storeCount: 0, mailTotal: 0, mailCount: 0, copies: 0 };
  const kindMap = new Map();
  const categoryMap = new Map();
  const addBreakdown = (map, label, amount, copies) => {
    const cur = map.get(label) || { label, total: 0, count: 0 };
    cur.total += amount; cur.count += copies;
    map.set(label, cur);
  };
  for (const { a, date } of inRange) {
    const total = yen(a.paidAmount != null ? a.paidAmount : payableAmount(a));
    const store = a.method === 'store';
    kpi.total += total; kpi.count += 1;
    if (store) { kpi.storeTotal += total; kpi.storeCount += 1; }
    else { kpi.mailTotal += total; kpi.mailCount += 1; }
    const bucket = byKey.get(analyticsBucketKey(range, date));
    if (bucket) {
      bucket.total += total; bucket.count += 1;
      if (store) bucket.store += total; else bucket.mail += total;
    }
    if (a.assessmentItems && a.assessmentItems.length) {
      for (const x of a.assessmentItems) {
        if (x.returnStatus) continue; // 返送分は買取していないため数えない
        const it = (a.items || [])[x.itemIndex] || {};
        kpi.copies += 1;
        addBreakdown(kindMap, kindDef(it.kind || 'raw').label, yen(x.price), 1);
        addBreakdown(categoryMap, it.category || '未分類', yen(x.price), 1);
      }
    } else {
      // 査定明細が無い旧申込は申込明細の掲載価格×数量で代用する
      for (const it of a.items || []) {
        const qty = yen(it.qty);
        const amount = yen(it.unitListPrice) * qty;
        kpi.copies += qty;
        addBreakdown(kindMap, kindDef(it.kind || 'raw').label, amount, qty);
        addBreakdown(categoryMap, it.category || '未分類', amount, qty);
      }
    }
  }
  const byTotalDesc = (x, y) => y.total - x.total;
  return {
    ok: true,
    period: range.period, from: range.from, to: range.to, granularity: range.granularity,
    kpi: { ...kpi, average: kpi.count ? Math.round(kpi.total / kpi.count) : 0 },
    series,
    byKind: [...kindMap.values()].sort(byTotalDesc),
    byCategory: [...categoryMap.values()].sort(byTotalDesc).slice(0, 10),
  };
}
route('GET', '/api/admin/analytics/buyback', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const result = buybackAnalytics(new URL(req.url, 'http://localhost').searchParams);
  if (result.error) return send(res, 400, { ok: false, error: result.error });
  send(res, 200, result);
});
/* 期間内の日別集計CSV（帳簿用）。3年を超える期間は月別で出す */
route('GET', '/api/admin/analytics/buyback.csv', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const params = new URL(req.url, 'http://localhost').searchParams;
  const result = buybackAnalytics(params);
  if (result.error) return send(res, 400, { ok: false, error: result.error });
  const days = Math.round((Date.parse(result.to + 'T00:00:00Z') - Date.parse(result.from + 'T00:00:00Z')) / 86400000) + 1;
  const dailyParams = new URLSearchParams({ period: 'custom', from: result.from, to: result.to });
  const daily = days <= 1096 ? buybackAnalytics(dailyParams, 'day') : result;
  const rows = daily.series.map((b) => [b.key, b.total, b.count, b.store, b.mail]);
  const escCsv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const csv = '﻿' + [['日付', '支払い合計', '成立件数', '店頭買取', '郵送買取'], ...rows]
    .map((r) => r.map(escCsv).join(',')).join('\r\n') + '\r\n';
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="buyback-' + result.from + '_' + result.to + '.csv"',
    'Cache-Control': 'no-store',
  });
  res.end(csv);
});


/* ---- 静的配信・アップロード ---- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
/* index.html はメモリに保持し、mtime/size が変わったときだけ読み直す。
   gzip 済み本体も一度だけ作って使い回す（毎リクエスト圧縮しない）。
   配信は Cache-Control: no-cache ＋ ETag で、未変更なら 304 を返す
   （デプロイ後は新しい ETag になるので古い画面が残らない） */
let indexCache = null;
function getIndex() {
  const f = path.join(PUBLIC_DIR, 'index.html');
  const st = fs.statSync(f);
  if (indexCache && indexCache.mtimeMs === st.mtimeMs && indexCache.size === st.size) return indexCache;
  const body = fs.readFileSync(f);
  indexCache = {
    mtimeMs: st.mtimeMs, size: st.size, body,
    gzip: zlib.gzipSync(body, { level: 9 }),
    etag: weakEtag(st.size, st.mtimeMs),
  };
  return indexCache;
}
function serveIndex(req, res) {
  const idx = getIndex();
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: idx.etag,
    Vary: 'Accept-Encoding',
  };
  if (ifNoneMatch(req, idx.etag)) { res.writeHead(304, headers); res.end(); return; }
  const gz = acceptsGzip(req);
  const out = gz ? idx.gzip : idx.body;
  if (gz) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = out.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : out);
}
const server = http.createServer(async (req, res) => {
  try {
    emailCaptureOrigin(req);
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) { const params = {}; r.keys.forEach((k, i) => { params[k] = m[i + 1]; }); await r.handler(req, res, params); return; }
    }
    if (pathname.startsWith('/uploads/')) {
      /* アップロード画像のキャッシュ方針を分ける：
         - 公開画像（カード画像 card-／店舗アイコン shop-icon-／ランクアイコン rank-icon-）は
           ファイル名が毎回一意（日時＋ランダム）で中身が変わらないため1年 immutable キャッシュ可
         - それ以外（署名 sign-、申込ID接頭辞の査定写真・振込証明写真、未知のファイル）は
           お客様に関わる画像として private, no-store（共有キャッシュ・ブラウザ保存禁止）。
           査定・振込写真は保存前にアップロードされるため、DB参照が無くても既定で機密扱いにする。
           公開接頭辞でもDB上で署名・振込写真・査定写真として参照されていれば機密扱いを優先する。
         本人確認書類は専用ディレクトリ＋認証付き配信で、ここには来ない。バイナリなので gzip はしない */
      const f = path.join(UPLOAD_DIR, path.basename(pathname));
      let st = null;
      try { st = fs.statSync(f); } catch {}
      if (st && st.isFile()) {
        const base = path.basename(pathname);
        let isPublic = /^(card-|shop-icon-|rank-icon-)/.test(base);
        if (isPublic) {
          const url = '/uploads/' + base;
          for (const a of db.applications || []) {
            if (a.signature === url || (a.paymentPhotos || []).includes(url) ||
                (a.assessmentItems || []).some((x) => (x.photos || []).includes(url))) { isPublic = false; break; }
          }
        }
        const headers = {
          'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': isPublic ? 'public, max-age=31536000, immutable' : 'private, no-store',
        };
        if (isPublic) {
          const etag = weakEtag(st.size, st.mtimeMs);
          headers.ETag = etag;
          if (ifNoneMatch(req, etag)) { res.writeHead(304, headers); res.end(); return; }
        }
        headers['Content-Length'] = st.size;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(f).pipe(res); return;
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }
    let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const f = path.join(PUBLIC_DIR, rel);
    if (f.startsWith(PUBLIC_DIR) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      if (rel === 'index.html') { serveIndex(req, res); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res); return;
    }
    // SPA フォールバック
    serveIndex(req, res);
  } catch (e) {
    try { send(res, (e && e.status) || 500, { ok: false, error: String(e && e.message || e) }); } catch {}
  }
});
server.listen(PORT, () => console.log(`buyback site listening on ${PORT}, data: ${DATA_DIR}`));
process.on('SIGTERM', () => { try { saveNow(); } catch {} process.exit(0); });
