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
  { key: 'psa8', label: 'PSA8', storeField: 'psa8StorePrice', mailField: 'psa8MailPrice', bulkStoreField: 'psa8StorePrice', bulkMailField: 'psa8MailPrice' },
  { key: 'psa7', label: 'PSA7', storeField: 'psa7StorePrice', mailField: 'psa7MailPrice', bulkStoreField: 'psa7StorePrice', bulkMailField: 'psa7MailPrice' },
  { key: 'psa6', label: 'PSA6', storeField: 'psa6StorePrice', mailField: 'psa6MailPrice', bulkStoreField: 'psa6StorePrice', bulkMailField: 'psa6MailPrice' },
  { key: 'psa5', label: 'PSA5', storeField: 'psa5StorePrice', mailField: 'psa5MailPrice', bulkStoreField: 'psa5StorePrice', bulkMailField: 'psa5MailPrice' },
  { key: 'psa4', label: 'PSA4', storeField: 'psa4StorePrice', mailField: 'psa4MailPrice', bulkStoreField: 'psa4StorePrice', bulkMailField: 'psa4MailPrice' },
  { key: 'psa3', label: 'PSA3', storeField: 'psa3StorePrice', mailField: 'psa3MailPrice', bulkStoreField: 'psa3StorePrice', bulkMailField: 'psa3MailPrice' },
  { key: 'psa2', label: 'PSA2', storeField: 'psa2StorePrice', mailField: 'psa2MailPrice', bulkStoreField: 'psa2StorePrice', bulkMailField: 'psa2MailPrice' },
  { key: 'psa1', label: 'PSA1', storeField: 'psa1StorePrice', mailField: 'psa1MailPrice', bulkStoreField: 'psa1StorePrice', bulkMailField: 'psa1MailPrice' },
  { key: 'box', label: 'BOX', storeField: 'boxStorePrice', mailField: 'boxMailPrice', bulkStoreField: 'boxStorePrice', bulkMailField: 'boxMailPrice' },
  { key: 'pack', label: 'パック', storeField: 'packStorePrice', mailField: 'packMailPrice', bulkStoreField: 'packStorePrice', bulkMailField: 'packMailPrice' },
  { key: 'sealed', label: '未開封', storeField: 'sealedStorePrice', mailField: 'sealedMailPrice', bulkStoreField: 'sealedStorePrice', bulkMailField: 'sealedMailPrice' },
  { key: 'supply', label: 'サプライ', storeField: 'supplyStorePrice', mailField: 'supplyMailPrice', bulkStoreField: 'supplyStorePrice', bulkMailField: 'supplyMailPrice' },
  { key: 'other', label: 'その他', storeField: 'otherStorePrice', mailField: 'otherMailPrice', bulkStoreField: 'otherStorePrice', bulkMailField: 'otherMailPrice' },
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

/* §276 保証価格と、メルカリで売れた価格から自動で入れる買取価格。
   保証は候補を開く前に「保証」欄から選べ、保証だけの買取表にも使える。
   PSAは10・9・8・7・6・5・4・3・2・1を分ける。PSA8以下保証として
   指定された800円は、分け直したPSA8〜1の初期値にも同じく入れておき、
   店内価格画面で1つずつ変更できる形にする */
const GUARANTEE_PRICE_DEFS = [
  { key: 'ar', label: 'AR保証', kind: 'raw', price: 150 },
  { key: 'chr', label: 'CHR保証', kind: 'raw', price: 120 },
  { key: 'sr', label: 'SR保証', kind: 'raw', price: 150 },
  { key: 'csr', label: 'CSR保証', kind: 'raw', price: 120 },
  { key: 'sar', label: 'SAR保証', kind: 'raw', price: 300 },
  { key: 'pack', label: 'パック保証', kind: 'pack', price: 50 },
  { key: 'box', label: 'BOX保証', kind: 'box', price: 5000 },
  { key: 'psa10', label: 'PSA10保証', kind: 'psa10', price: 3500 },
  { key: 'psa9', label: 'PSA9保証', kind: 'psa9', price: 1500 },
  { key: 'psa8', label: 'PSA8保証', kind: 'psa8', price: 800 },
  { key: 'psa7', label: 'PSA7保証', kind: 'psa7', price: 800 },
  { key: 'psa6', label: 'PSA6保証', kind: 'psa6', price: 800 },
  { key: 'psa5', label: 'PSA5保証', kind: 'psa5', price: 800 },
  { key: 'psa4', label: 'PSA4保証', kind: 'psa4', price: 800 },
  { key: 'psa3', label: 'PSA3保証', kind: 'psa3', price: 800 },
  { key: 'psa2', label: 'PSA2保証', kind: 'psa2', price: 800 },
  { key: 'psa1', label: 'PSA1保証', kind: 'psa1', price: 800 },
  { key: 'supply', label: 'サプライ保証', kind: 'supply', price: 50 },
  { key: 'other', label: 'その他保証', kind: 'other', price: 50 },
];
const DEFAULT_AUTO_PRICE_SETTINGS = {
  enabled: true,
  goodSales7Min: 1, goodSales30Min: 3,
  goodLowThreshold: 1000, goodLowDiscountPercent: 20, goodLowMinusYen: 200,
  goodMidDiscountPercent: 30, goodHighThreshold: 10000, goodHighDiscountPercent: 25,
  poorLowThreshold: 1000, poorLowFixedYen: 50,
  poorMidDiscountPercent: 70, poorHighThreshold: 10000, poorHighDiscountPercent: 40,
  roundingYen: 10, minimumYen: 50,
  mailDiscountPercent: 15, /* §284 郵送買取は店頭買取の15%引き（変更可） */
  /* §281 状態ごとの％（自動価格・登録カード価格に掛ける。状態未選択はA扱い） */
  gradePercentPristine: 105, gradePercentA: 100, gradePercentB: 70,
  gradePercentC: 30, gradePercentD: 10,
  /* §288 BOXは20%引いた後1000円引き、パックは50%を参考価格にする（変更可） */
  boxReferenceDiscountPercent: 20, boxReferenceMinusYen: 1000, packReferencePercent: 50,
};
const GRADE_PERCENT_KEYS = {
  '極美品': 'gradePercentPristine', A: 'gradePercentA', B: 'gradePercentB',
  C: 'gradePercentC', D: 'gradePercentD',
};
function gradePercentOf(settings, grade) {
  const st = settings || DEFAULT_AUTO_PRICE_SETTINGS;
  const key = GRADE_PERCENT_KEYS[grade] || 'gradePercentA'; /* §281 未選択はA扱い */
  const n = Number(st[key]);
  return Number.isFinite(n) ? n : DEFAULT_AUTO_PRICE_SETTINGS[key];
}
function guaranteePricesOf(value) {
  const src = Array.isArray(value) ? value : [];
  return GUARANTEE_PRICE_DEFS.map((d) => {
    const hit = src.find((x) => x && x.key === d.key);
    const n = hit ? Number(hit.price) : NaN;
    return { ...d, price: Number.isFinite(n) && n >= 0 && n <= 100000000 ? Math.floor(n) : d.price };
  });
}
function autoPriceSettingsOf(value) {
  const src = (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
  const out = { ...DEFAULT_AUTO_PRICE_SETTINGS, enabled: src.enabled !== false };
  const limits = {
    goodSales7Min: [0, 10000], goodSales30Min: [0, 10000],
    goodLowThreshold: [0, 100000000], goodLowDiscountPercent: [0, 100], goodLowMinusYen: [0, 100000000],
    goodMidDiscountPercent: [0, 100], goodHighThreshold: [0, 100000000], goodHighDiscountPercent: [0, 100],
    poorLowThreshold: [0, 100000000], poorLowFixedYen: [0, 100000000],
    poorMidDiscountPercent: [0, 100], poorHighThreshold: [0, 100000000], poorHighDiscountPercent: [0, 100],
    roundingYen: [1, 100000], minimumYen: [0, 100000000], mailDiscountPercent: [0, 100], /* §284 */
    gradePercentPristine: [0, 1000], gradePercentA: [0, 1000], gradePercentB: [0, 1000],
    gradePercentC: [0, 1000], gradePercentD: [0, 1000], /* §281 */
    boxReferenceDiscountPercent: [0, 100], boxReferenceMinusYen: [0, 100000000],
    packReferencePercent: [0, 100], /* §288 */
  };
  for (const [k, [lo, hi]] of Object.entries(limits)) {
    const n = Number(src[k]);
    if (Number.isFinite(n)) out[k] = Math.min(hi, Math.max(lo, Math.floor(n)));
  }
  return out;
}
function guaranteePricesView() { return guaranteePricesOf(db.settings && db.settings.guaranteePrices); }
function autoPriceSettingsView() { return autoPriceSettingsOf(db.settings && db.settings.autoPriceSettings); }
/* §292 PSAなどを選んで、候補・自動価格が保証より安ければ保証を優先する。
   素体は名前のレアリティ（SAR等）、未開封はBOX／パックと分かる物だけを見る。
   保証価格は店頭価格で、郵送は店頭保証から郵送割引を引く（§284） */
function guaranteeFloorOf(kind, name) {
  const k = KIND_KEYS.includes(kind) ? kind : 'raw';
  const n = String(name || '').replace(/[Ａ-Ｚａ-ｚ０-９]/g,
    (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).toUpperCase();
  let key = '';
  if (k === 'raw') {
    const m = n.match(/(?:^|[^A-Z])(SAR|CSR|CHR|SR|AR)(?=$|[^A-Z])/);
    key = m ? m[1].toLowerCase() : '';
  } else if (k === 'sealed') {
    if (/BOX|ボックス|デッキ/.test(n)) key = 'box';
    else if (/パック|PACK/.test(n)) key = 'pack';
  } else key = k;
  if (!key) return null;
  const hit = guaranteePricesView().find((x) => x.key === key);
  return hit && hit.price > 0 ? hit : null;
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
/* 店頭番号札の日次連番（§101）：番号札の大きな数字は受付番号（KB-…）の末尾ではなく、
   日本時間（Asia/Tokyo）の日付ごとに1番から振り直す。申込に ticketDate（YYYY-MM-DD）と
   ticketDailyNo を保存し、バーコード・照合は従来どおり受付番号（KB-…）のままにする
   （日が変わって同じ「1番」がいても、バーコードで申込を特定できる）。
   連番の現在値は settings.storeTicketDaily（{date, seq}）に持ち、申込を削除しても
   その日の番号は再利用しない。郵送申込には番号札番号を付けない（null） */
function jstDateKey(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const g = (t) => (parts.find((x) => x.type === t) || {}).value || '';
  return `${g('year')}-${g('month')}-${g('day')}`;
}
function isTicketDateKey(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function normalizeStoreTicketDaily(v) {
  const o = (v && typeof v === 'object') ? v : {};
  const seq = Number(o.seq);
  return {
    date: isTicketDateKey(o.date) ? o.date : '',
    seq: Number.isInteger(seq) && seq > 0 ? seq : 0,
  };
}
/* 既存の店頭申込へ日次番号を補完し、連番の現在値を実データ以上にそろえる。
   既に付いている正しい番号（その日で重複していないもの）は印刷済みの札と
   食い違わないようそのまま残し、無い・不正・重複している申込には、その日の
   最大番号の後ろから受付順に割り当てる。旧申込の日付は申込日時の日本時間の日付。
   変更があれば true（マイグレーション保存判定用） */
function ensureStoreTicketNumbers(now) {
  let changed = false;
  const before = JSON.stringify(db.settings.storeTicketDaily || null);
  db.settings.storeTicketDaily = normalizeStoreTicketDaily(db.settings.storeTicketDaily);
  if (JSON.stringify(db.settings.storeTicketDaily) !== before) changed = true;
  if (!Array.isArray(db.applications)) db.applications = [];
  const storeApps = db.applications.filter((a) => a && a.method === 'store')
    .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || ''))
      || String(x.number || '').localeCompare(String(y.number || '')));
  const usedByDate = new Map(); // date -> Set(番号)
  const maxByDate = new Map(); // date -> 最大番号
  const noteUsed = (date, no) => {
    if (!usedByDate.has(date)) usedByDate.set(date, new Set());
    usedByDate.get(date).add(no);
    if (no > (maxByDate.get(date) || 0)) maxByDate.set(date, no);
  };
  for (const a of storeApps) {
    const date = isTicketDateKey(a.ticketDate) ? a.ticketDate : jstDateKey(a.createdAt);
    const no = Number(a.ticketDailyNo);
    if (date && Number.isInteger(no) && no > 0 && !(usedByDate.get(date) || new Set()).has(no)) {
      if (a.ticketDate !== date) { a.ticketDate = date; changed = true; }
      noteUsed(date, no);
    } else {
      // 補完対象：一旦外して後段でその日の最大番号の後ろから割り当てる
      a._ticketDatePending = date || jstDateKey(now || new Date());
      if (a.ticketDate !== null || a.ticketDailyNo !== null) changed = true;
      a.ticketDate = null; a.ticketDailyNo = null;
    }
  }
  for (const a of storeApps) {
    if (!a._ticketDatePending) continue;
    const date = a._ticketDatePending;
    delete a._ticketDatePending;
    const no = (maxByDate.get(date) || 0) + 1;
    a.ticketDate = date; a.ticketDailyNo = no;
    noteUsed(date, no);
    changed = true;
  }
  for (const a of db.applications) {
    if (a && a.method !== 'store' && (a.ticketDate !== null || a.ticketDailyNo !== null)) {
      a.ticketDate = null; a.ticketDailyNo = null; changed = true;
    }
  }
  // 連番の現在値：今日の分は既存申込の最大番号と保存済み連番（削除済み申込の分を含む）の
  // 大きい方にそろえる。日が変わっていたら今日の最大番号（無ければ0）から始める
  const today = jstDateKey(now || new Date());
  const todayMax = maxByDate.get(today) || 0;
  const keptSeq = db.settings.storeTicketDaily.date === today ? db.settings.storeTicketDaily.seq : 0;
  const next = { date: today, seq: Math.max(todayMax, keptSeq) };
  if (JSON.stringify(db.settings.storeTicketDaily) !== JSON.stringify(next)) {
    db.settings.storeTicketDaily = next; changed = true;
  }
  return changed;
}
/* 新しい店頭申込へ今日（日本時間）の次の番号を付ける。日が変われば1番に戻る */
function assignStoreTicketNumber(app, now) {
  if (!app || app.method !== 'store') {
    if (app) { app.ticketDate = null; app.ticketDailyNo = null; }
    return app;
  }
  ensureStoreTicketNumbers(now);
  const today = jstDateKey(now || new Date());
  if (db.settings.storeTicketDaily.date !== today) db.settings.storeTicketDaily = { date: today, seq: 0 };
  db.settings.storeTicketDaily.seq += 1;
  app.ticketDate = today;
  app.ticketDailyNo = db.settings.storeTicketDaily.seq;
  return app;
}
/* 番号札の大きな数字：日次番号があればそれ、無ければ従来どおり受付番号の末尾数字 */
function ticketBigNumber(app) {
  const no = Number(app && app.ticketDailyNo);
  if (Number.isInteger(no) && no > 0) return String(no);
  const digits = String((app && app.number) || '').replace(/\D/g, '');
  return digits ? String(parseInt(digits, 10)) : '';
}
function ticketDateLabel(app) {
  return app && isTicketDateKey(app.ticketDate) ? app.ticketDate.replace(/-/g, '/') : '';
}
/* お客様向け査定待ち表示（§105）：査定が終わる前（受付済み・査定中）も、
   番号札と待ち順が分かるようにする。待ち順は管理画面の店頭査定待ちキュー
   （店頭・受付済み／査定中・査定合計未提示を受付順）とまったく同じ定義で数え、
   本人の申込にだけ「何番目か・前に何件か・待ち全体で何件か」を付ける。
   他のお客様の名前・受付番号は返さない。郵送・査定提示後は待ち順なし（null） */
function storeAssessmentQueue() {
  return (db.applications || [])
    .filter((a) => a && a.method === 'store' && (a.status === '受付済み' || a.status === '査定中') && a.totalAmount == null)
    .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || ''))
      || String(x.number || '').localeCompare(String(y.number || '')));
}
function customerQueueInfo(app, queue) {
  const none = { queuePosition: null, queueAhead: null, queueTotal: null };
  if (!app || app.method !== 'store') return none;
  if (!['受付済み', '査定中'].includes(app.status) || app.totalAmount != null) return none;
  const list = Array.isArray(queue) ? queue : storeAssessmentQueue();
  const i = list.findIndex((a) => a.id === app.id);
  if (i < 0) return none;
  return { queuePosition: i + 1, queueAhead: i, queueTotal: list.length };
}
function defaultDB() {
  return {
    settings: {
      shopName: 'カードショップ', shopIcon: '', shopIconSquare: '', shopIconSquareAdmin: '', headerDisplay: 'logo', /* ヘッダー表示 logo/logoName/name、初期値ロゴのみ */ taxMode: 'incl', address: '', hours: '', permitNumber: '', shippingAddress: '', invoiceNumber: '', quickSheetShopName: true, // §239 ちょっとだけ買取の明細・確定票にショップ名を出すか（初期は出す）
      // 店舗のインボイス登録番号（§182・任意。設定時のみ査定明細・査定結果票に「店舗登録番号」として表示。お客様側の適格事業者申告§144とは別）
      adminPassHash: null, appSeq: 0, inquirySeq: 0, memberSeq: 0, cardBarcodeSeq: 0, couponBarcodeSeq: 0, // クーポンバーコード（K…）連番（§163）
      storeTicketDaily: { date: '', seq: 0 }, // 店頭番号札の日次連番（日本時間の日付ごとに1番から）
      adminEmail: '', mailAuthEnabled: false,
      // Star CloudPRNT（レシート／ラベルプリンター連携）。トークンは店舗管理だけに表示し、公開APIには絶対に含めない
      cloudPrnt: {
        drawerKickOnCashBuyback: true, // 現金買取完了でレジ（ドロア）を開く（初期値ON）
        receipt: { enabled: false, token: '', lastPollAt: null, mac: '', model: '', statusCode: '' },
        label: { enabled: false, token: '', lastPollAt: null, mac: '', model: '', statusCode: '' },
      },
      printJobSeq: 0,
      cashRegister: { denominationPromptOnCashBuyback: false }, // 現金買取完了後に金種入力画面を出すか（初期値OFF・§129）
      link: { peerUrl: '', secret: '', inventoryEnabled: false, memberEnabled: false, markupPercent: 130, buybackPointsEnabled: false, buybackPointEarnAmount: 100, buybackPointEarnPoints: 1, lastSyncAt: null, lastError: '', peerName: '' }, // 販売サイト連携（初期値は無効・未設定）
       label72295: { offsetX: 0, offsetY: 0, start: 1}, // エーワン72295ラベル調整（ずらしmm・開始位置）
 email: null, // メール通知（Resend）設定。normalizeEmailSettings で補完する（APIキーはサーバー側のみ）
 emailVerifyOnRegister: true, // 会員登録時のメール認証（初期値ON。Resend未設定・無効の間は自動バイパス）
 rankingEnabled: true, // お客様向けランキング表示（初期値ON。OFFでメニュー・ページ・APIを隠す）
      shelfBarcodeSeq: 0, // §277 棚バーコード（SHELF-…）連番（販売サイトと共通の番号。削除しても戻さない）
      salesLabelSameKindEnabled: false, // §274 販売バーコードを同じ種類でも発行できるか（初期OFF＝1種類1枚だけ。ONで明細ごとに買取点数分まで）
      priceAnswerStaffIds: [], // §275 価格を聞かれたときに答えられるスタッフ（オーナー以外。オーナーが設定）
      guaranteePrices: guaranteePricesOf(null), // §276 保証価格（候補の保証欄・保証だけの買取表。変更可）
      autoPriceSettings: autoPriceSettingsOf(null), // §276 メルカリで売れた価格から自動で入れる価格の決め方（変更可）
    },
    rankTiers: JSON.parse(JSON.stringify(DEFAULT_RANK_TIERS)),
    cards: [], applications: [], members: [], sessions: [], mailCodes: [], inquiries: [], notices: [], printJobs: [],
    coupons: [], couponUsages: [], // クーポン（バーコードK…）と使用履歴（§163。公開APIには出さない）
    favorites: [], // 会員のいいね（お気に入り）: [{memberId, cardId, createdAt}]。ゲストのいいねは端末内（localStorage）のみでサーバーには保存しない
    pointLedger: [], linkOutbox: [], linkInboxIds: [], linkSentIds: [], linkActivity: [], linkStockMirror: [], linkSsoTokens: [], // 会員統合SSOのワンタイムトークン（ハッシュのみ・60秒）
    labelHistory: [], // ラベル印刷記録の変更履歴（「一つ戻る」用・直近20件。店舗管理のみ）
    cashEntries: [], // レジ現金の記録（買取支払い・補充・引き出しの金種。店舗管理のみ・§129）
 emailLog: [], // メール通知の送信ログ（直近20件。店舗管理のみ）
 pendingRegistrations: [], // 会員登録の仮登録（認証コード待ち。パスワードはハッシュのみ・30分で失効）
    shelves: [], // 棚（買取在庫の保管場所。店舗管理のみ・公開APIには出さない）
    shelfStockItems: [], // §277 棚へ手入力で追加した在庫（サイト外で買い取った物等。管理APIだけ）
    payroll: { rates: {}, shifts: [], paidMonths: {}, staffRoles: {}, holidays: { added: [], removed: [] }, nightPremium: { enabled: false, percent: 25 } }, // スタッフ給料・勤務記録（オーナーのみ。roles は初回に初期候補を投入）
    shiftSchedule: [], // シフト予定表（ログイン済み全員閲覧可・給料額は含めない）
    internalPrices: [], // §275 店内価格（表に出さない裏の価格表。管理APIだけ）
    priceAsks: [], // §275 スタッフが価格を聞く依頼（管理APIだけ）
  };
}

/* ---- 住所の分割（§121） ----
   会員・申込のお客様住所は 郵便番号／都道府県／市区町村／番地／建物名 に分けて持ち、
   従来の address 文字列は表示・印刷・連携用の合成結果として常に同期する。
   販売サイト（EC）は postal／prefecture／address（都道府県より後ろ）の形のため、
   連携では address に市区町村以降を送り、郵便番号・都道府県は個別フィールドで送る */
const PREFECTURES = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県',
  '岐阜県', '静岡県', '愛知県', '三重県',
  '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県',
  '徳島県', '香川県', '愛媛県', '高知県',
  '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県',
  '沖縄県',
];
const ADDRESS_FIELDS = ['postal', 'prefecture', 'city', 'addressLine', 'building'];
function normalizePostal(v) {
  const d = String(v == null ? '' : v).replace(/[^0-9]/g, '');
  return d.length === 7 ? d.slice(0, 3) + '-' + d.slice(3) : String(v == null ? '' : v).trim().slice(0, 20);
}
function addressDetailOf(src) {
  const o = (src && typeof src === 'object') ? src : {};
  const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  return {
    postal: normalizePostal(o.postal),
    prefecture: PREFECTURES.includes(clean(o.prefecture, 20)) ? clean(o.prefecture, 20) : '',
    city: clean(o.city, 100), addressLine: clean(o.addressLine, 200), building: clean(o.building, 200),
  };
}
function composeAddress(d) {
  const a = addressDetailOf(d);
  const rest = (a.prefecture + a.city + a.addressLine).trim();
  return [(a.postal ? '〒' + a.postal : ''), rest, a.building].filter(Boolean).join(' ');
}
function addressRestOf(d) { /* 販売サイト連携用：都道府県より後ろ */
  const a = addressDetailOf(d);
  return [a.city + a.addressLine, a.building].filter(Boolean).join(' ');
}
/* 旧・1文字列住所を分割へ寄せる（郵便番号・都道府県・市区町村を推定し、残りは番地欄へ。
   推定できない分は番地欄に残るので、お客様がマイページで市区町村へ分け直せる） */
function parseLegacyAddress(address, base) {
  const d = addressDetailOf(base);
  let rest = String(address || '').trim();
  if (!rest) return d;
  const pm = rest.match(/〒?\s*(\d{3})-?(\d{4})/);
  if (pm) { if (!d.postal) d.postal = pm[1] + '-' + pm[2]; rest = rest.replace(pm[0], ' ').trim(); }
  if (!d.prefecture) {
    const pref = PREFECTURES.find((x) => rest.startsWith(x));
    if (pref) { d.prefecture = pref; rest = rest.slice(pref.length).trim(); }
  } else if (rest.startsWith(d.prefecture)) rest = rest.slice(d.prefecture.length).trim();
  if (!d.city && rest) {
    const cm = rest.match(/^(.+?郡.+?[町村]|.+?[市区町村])(.*)$/);
    if (cm && cm[1].length <= 20) { d.city = cm[1]; rest = cm[2].trim(); }
  }
  if (!d.addressLine && rest) d.addressLine = rest.slice(0, 200);
  return d;
}
/* 会員レコードの住所分割を正規化し、address 文字列を合成し直す */
function ensureMemberAddress(m) {
  if (!m || typeof m !== 'object') return m;
  const hasSplit = ADDRESS_FIELDS.some((k) => typeof m[k] === 'string' && m[k].trim());
  const d = hasSplit ? addressDetailOf(m) : parseLegacyAddress(m.address, m);
  for (const k of ADDRESS_FIELDS) m[k] = d[k];
  const composed = composeAddress(d);
  if (composed) m.address = composed;
  else if (typeof m.address !== 'string') m.address = '';
  return m;
}
/* 入力（フォーム・連携）から住所分割を対象へ反映する。
   分割フィールドが1つでも来たらそちらを正とし、address 文字列だけ来たら分割へ寄せる */
function applyAddressInput(target, src) {
  if (!target || !src || typeof src !== 'object') return target;
  const hasSplit = ADDRESS_FIELDS.some((k) => src[k] !== undefined && String(src[k]).trim())
    || (src.address === undefined && ADDRESS_FIELDS.some((k) => src[k] !== undefined));
  if (hasSplit) {
    const merged = { ...addressDetailOf(target) };
    for (const k of ADDRESS_FIELDS) if (src[k] !== undefined) merged[k] = src[k];
    const d = addressDetailOf(merged);
    for (const k of ADDRESS_FIELDS) target[k] = d[k];
    target.address = composeAddress(d);
  } else if (src.address !== undefined) {
    const d = parseLegacyAddress(src.address, target);
    for (const k of ADDRESS_FIELDS) target[k] = d[k];
    target.address = composeAddress(d) || String(src.address || '').trim().slice(0, 300);
  }
  return target;
}
/* 買取申込の必須条件（§121・§171）：氏名・分割住所・職業・生年月日。
   本人確認書類の画像提出は郵送買取だけ必須。店頭買取は原本の目視確認で進めるため
   画像提出を求めない（目視確認の記録は申込ごとに idVisualCheck へ残す）。
   足りない項目の表示名一覧を返す（空なら申込可）。建物名は任意 */
function buybackMissingRequirements(member, cust, method) {
  const missing = [];
  const name = String((cust && cust.name) || (member && member.name) || '').trim();
  if (!name) missing.push('氏名');
  const st = member && member.idVerify ? member.idVerify.status : 'none';
  if (method !== 'store' && !['pending', 'verified'].includes(st)) missing.push('本人確認書類の提出');
  const base = addressDetailOf(member || {});
  const d = { ...base };
  if (cust) for (const k of ADDRESS_FIELDS) if (cust[k] !== undefined && String(cust[k]).trim()) d[k] = cust[k];
  const a = addressDetailOf(d);
  if (a.postal.replace(/[^0-9]/g, '').length !== 7) missing.push('郵便番号');
  if (!a.prefecture) missing.push('都道府県');
  if (!a.city) missing.push('市区町村');
  if (!a.addressLine) missing.push('番地');
  // 職業・生年月日（§158）：古物商の帳簿項目のため申込・店頭受付で必須。
  // 申込フォームの入力（cust）があればそちらを優先し、無ければ会員情報で判定する
  const ledgerSrc = {
    occupation: (cust && String(cust.occupation || '').trim()) ? cust.occupation : (member && member.occupation),
    birthDate: (cust && String(cust.birthDate || '').trim()) ? cust.birthDate : (member && member.birthDate),
  };
  for (const k of ledgerMissingOf(ledgerSrc)) missing.push(k);
  // 振込先（§232）：郵送買取は必須。申込フォームの項目別入力を優先し、無ければ会員登録分で判定する。
  // 旧形式の自由記述（bank 文字列）だけでは項目が分かれていないため、項目別入力を求める
  if (method !== 'store') {
    const bdSrc = (cust && cust.bankDetail && typeof cust.bankDetail === 'object' && Object.values(cust.bankDetail).some((v) => String(v || '').trim()))
      ? cust.bankDetail : (member && member.bankDetail);
    const parsed = parseBankDetail(bdSrc);
    if (parsed.error) missing.push('振込先（' + parsed.error + '）');
    else for (const k of bankDetailMissing(parsed.value)) missing.push('振込先の' + k);
  }
  return missing;
}
function buybackRequirementError(member, cust, method) {
  const missing = buybackMissingRequirements(member, cust, method);
  if (!missing.length) return null;
  return {
    missing,
    error: '買取申込には、' + missing.join('・') + 'が必要です。マイページで登録・提出してからお申し込みください',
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
    if (typeof db.settings.shopIconSquare !== 'string' || (db.settings.shopIconSquare && !db.settings.shopIconSquare.startsWith('/uploads/'))) db.settings.shopIconSquare = '';
    if (typeof db.settings.shopIconSquareAdmin !== 'string' || (db.settings.shopIconSquareAdmin && !db.settings.shopIconSquareAdmin.startsWith('/uploads/'))) db.settings.shopIconSquareAdmin = '';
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
    // §274 販売バーコード「同じ種類も発行できる」は後から追加。旧データ・不正値は初期値（OFF＝1種類1枚だけ）
    if (typeof db.settings.salesLabelSameKindEnabled !== 'boolean') db.settings.salesLabelSameKindEnabled = false;
    // §275 店内価格・価格を聞く依頼は後から追加。旧データには無いので空で補完する
    if (!Array.isArray(db.settings.priceAnswerStaffIds)) { db.settings.priceAnswerStaffIds = []; migrated = true; }
    db.settings.priceAnswerStaffIds = [...new Set(db.settings.priceAnswerStaffIds.filter((x) => typeof x === 'string' && x))];
    db.settings.guaranteePrices = guaranteePricesOf(db.settings.guaranteePrices); // §276 旧データは初期値で補完
    db.settings.autoPriceSettings = autoPriceSettingsOf(db.settings.autoPriceSettings);
    if (!Array.isArray(db.internalPrices)) { db.internalPrices = []; migrated = true; }
    if (!Array.isArray(db.priceAsks)) { db.priceAsks = []; migrated = true; }
    for (const x of db.internalPrices) {
      if (!x || typeof x !== 'object') continue;
      if (typeof x.name !== 'string') x.name = '';
      if (!KIND_KEYS.includes(x.kind)) x.kind = 'raw';
      if (!['', '極美品', 'A', 'B', 'C', 'D'].includes(x.grade)) x.grade = '';
      x.price = Math.max(0, Math.floor(Number(x.price) || 0));
      if (typeof x.image !== 'string') x.image = '';
      if (typeof x.note !== 'string') x.note = '';
    }
    db.internalPrices = db.internalPrices.filter((x) => x && typeof x.id === 'string' && x.id && x.name.trim());
    for (const x of db.priceAsks) {
      if (!x || typeof x !== 'object') continue;
      if (typeof x.name !== 'string') x.name = '';
      if (!KIND_KEYS.includes(x.kind)) x.kind = 'raw';
      if (!['', '極美品', 'A', 'B', 'C', 'D'].includes(x.grade)) x.grade = '';
      if (!['pending', 'answered', 'closed'].includes(x.status)) x.status = 'pending';
    }
    db.priceAsks = db.priceAsks.filter((x) => x && typeof x.id === 'string' && x.id && x.name.trim());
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
      ensureMemberAddress(m); // 住所分割（§121）：旧1文字列住所を郵便番号・都道府県・市区町村・番地へ寄せる
      if (typeof m.bank !== 'string') m.bank = '';
      // 項目別の口座情報と本人確認ステータスは後から追加した項目。旧データには無いのでデフォルトで補完する
      if (!m.bankDetail || typeof m.bankDetail !== 'object') { m.bankDetail = defaultBankDetail(); migrated = true; }
      else for (const k of ['code', 'name', 'branchCode', 'branch', 'type', 'number', 'holder']) if (typeof m.bankDetail[k] !== 'string') m.bankDetail[k] = '';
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
      // 職業・生年月日（§158）は後から追加した項目。旧会員は未記録（空欄）で補完し、
      // 次回申込時・店頭受付時に入力を促す。不正な生年月日は空欄に戻す
      if (typeof m.occupation !== 'string') { m.occupation = ''; migrated = true; }
      if (typeof m.birthDate !== 'string' || (m.birthDate && !normalizeBirthDate(m.birthDate))) { m.birthDate = ''; migrated = true; }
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
    // 棚・給料管理は後から追加したコレクション。旧データには無いので補完する（形の不正は空に戻す）
    if (!Array.isArray(db.shelves)) { db.shelves = []; migrated = true; }
    db.shelves = db.shelves.filter((x) => x && typeof x.id === 'string' && x.id);
    for (const sh of db.shelves) {
      if (typeof sh.name !== 'string') sh.name = '';
      if (typeof sh.category !== 'string') sh.category = '';
      if (typeof sh.note !== 'string') sh.note = '';
      if (typeof sh.createdAt !== 'string') sh.createdAt = '';
      if (typeof sh.updatedAt !== 'string') sh.updatedAt = sh.createdAt;
    }
    /* §277 棚バーコード：既存の棚にも SHELF-… を発行する（販売サイトの棚バーコードと
       同じ形式・同じ番号を連携で共有する）。正規形式で重複していない既存番号は保持し、
       無い・不正・重複している棚には既存の最大連番より後ろから割り当てる */
    if (!Number.isInteger(db.settings.shelfBarcodeSeq) || db.settings.shelfBarcodeSeq < 0) { db.settings.shelfBarcodeSeq = 0; migrated = true; }
    {
      const kept = new Set();
      let maxSeq = db.settings.shelfBarcodeSeq;
      for (const sh of db.shelves) {
        const seq = parseShelfBarcode(sh.barcode);
        if (seq && !kept.has(sh.barcode)) {
          kept.add(sh.barcode);
          if (seq > maxSeq) maxSeq = seq;
        } else {
          if (sh.barcode) migrated = true;
          sh.barcode = '';
        }
      }
      if (db.settings.shelfBarcodeSeq < maxSeq) { db.settings.shelfBarcodeSeq = maxSeq; migrated = true; }
      const missing = db.shelves.filter((sh) => !sh.barcode)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      for (const sh of missing) { sh.barcode = nextShelfBarcode(); migrated = true; }
    }
    /* §277 棚へ手入力で追加した在庫は後から追加したコレクション */
    if (!Array.isArray(db.shelfStockItems)) { db.shelfStockItems = []; migrated = true; }
    db.shelfStockItems = db.shelfStockItems.filter((x) => x && typeof x.id === 'string' && x.id && typeof x.name === 'string' && x.name.trim());
    for (const x of db.shelfStockItems) {
      if (!KIND_KEYS.includes(x.kind)) x.kind = 'raw';
      if (!['', '極美品', 'A', 'B', 'C', 'D'].includes(x.grade)) x.grade = '';
      x.qty = Math.max(1, Math.min(9999, Math.floor(Number(x.qty) || 1)));
      x.buyPrice = Math.max(0, Math.floor(Number(x.buyPrice) || 0));
      if (typeof x.note !== 'string') x.note = '';
      if (typeof x.image !== 'string') x.image = '';
      if (typeof x.shelfId !== 'string') x.shelfId = '';
      if (typeof x.shelfName !== 'string') x.shelfName = '';
      if (typeof x.shelfCategory !== 'string') x.shelfCategory = '';
      if (typeof x.createdAt !== 'string') x.createdAt = '';
      if (typeof x.updatedAt !== 'string') x.updatedAt = x.createdAt;
    }
    if (!db.payroll || typeof db.payroll !== 'object' || Array.isArray(db.payroll)) { db.payroll = { rates: {}, shifts: [], paidMonths: {} }; migrated = true; }
    if (!db.payroll.rates || typeof db.payroll.rates !== 'object' || Array.isArray(db.payroll.rates)) { db.payroll.rates = {}; migrated = true; }
    if (!Array.isArray(db.payroll.shifts)) { db.payroll.shifts = []; migrated = true; }
    if (!db.payroll.paidMonths || typeof db.payroll.paidMonths !== 'object' || Array.isArray(db.payroll.paidMonths)) { db.payroll.paidMonths = {}; migrated = true; }
    if (!Array.isArray(db.shiftSchedule)) { db.shiftSchedule = []; migrated = true; }
    // ラベル印刷記録の履歴（「一つ戻る」用）は後から追加した項目。旧データ・不正値は空にする
    if (!Array.isArray(db.labelHistory)) { db.labelHistory = []; migrated = true; }
    db.labelHistory = db.labelHistory.filter((h) => h && ['print', 'reset'].includes(h.type) && Array.isArray(h.items)).slice(-20);
    if (!Array.isArray(db.cards)) db.cards = [];
    for (const c of db.cards) {
      // 種類別価格（PSA10〜1／BOX／パック／未開封）は後から追加した項目。旧データには無いので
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
      if (a.paperSignedAt === undefined) a.paperSignedAt = null;
      if (a.tabletSignedAt === undefined) a.tabletSignedAt = null;
      if (a.paperCopyChoice === undefined) a.paperCopyChoice = null;
      // 店頭で買取する物が無い場合の身分証確認・返却完了（§103）。旧申込は未確認
      if (a.idCheckedAt === undefined) a.idCheckedAt = null;
      if (a.idVisualCheck === undefined) { a.idVisualCheck = null; migrated = true; } // §171 店頭の目視確認記録
      if (a.returnedCompletedAt === undefined) a.returnedCompletedAt = null;
      // 支払い方法（店頭承諾時に現金／振込を選択。旧申込は未選択）
      if (!['cash', 'bank'].includes(a.paymentMethod)) { a.paymentMethod = null; migrated = true; }
      // 未成年フラグ（申込時に「18歳未満ですか？」で申告。保護者同意書の要確認表示用）。旧申込は false
      if (typeof a.minor !== 'boolean') { a.minor = false; migrated = true; }
      // 職業・生年月日のスナップショット（§158）。旧申込は空欄のまま壊さず、
      // スタッフが後から入力できる。保護者同意書の確認日時も後から追加した項目
      if (!a.customer || typeof a.customer !== 'object') a.customer = {};
      if (typeof a.customer.occupation !== 'string') { a.customer.occupation = ''; migrated = true; }
      if (typeof a.customer.birthDate !== 'string' || (a.customer.birthDate && !normalizeBirthDate(a.customer.birthDate))) { a.customer.birthDate = ''; migrated = true; }
      if (a.guardianConsentCheckedAt === undefined) { a.guardianConsentCheckedAt = null; migrated = true; }
      // 適格請求書発行事業者の申告（§144）。旧申込は未確認（null）で、
      // 「ではありません」（false）とは区別する。登録番号は「です」のときだけ持つ
      if (![true, false, null].includes(a.invoiceIssuer)) { a.invoiceIssuer = null; migrated = true; }
      if (typeof a.invoiceRegNumber !== 'string') { a.invoiceRegNumber = ''; migrated = true; }
      if (a.invoiceIssuer !== true && a.invoiceRegNumber) { a.invoiceRegNumber = ''; migrated = true; }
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
              const it = items[x.itemIndex];
              const mode = (it && (it.taxMode === 'incl' || it.taxMode === 'excl')) ? it.taxMode : a.taxMode;
              return sum + (mode === 'excl' ? assessBuyTotal(x) : 0);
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
        // 一部辞退の枚数（§117）。旧明細は全枚数辞退／辞退なしとして補完する
        const dq = assessDeclineQty(x);
        if (x.declineQty !== dq) { x.declineQty = dq; migrated = true; }
        if (dq <= 0 && x.returnStatus) { x.returnStatus = null; migrated = true; }
      }
    }
    // 店頭番号札の日次連番（§101）は後から追加した項目。既存の店頭申込には
    // 申込日時の日本時間の日付ごとに受付順で1番から補完し、連番の現在値をそろえる
    if (ensureStoreTicketNumbers()) migrated = true;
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
/* ---- 認証失敗のレート制限（セキュリティ点検） ----
   管理・会員ログイン、受付番号＋電話番号の照会、クーポン番号の事前確認は
   総当たりされると個人情報・管理権限に直結するため、失敗回数で止める。
   識別子（メール／スタッフID／受付番号）ごとに10分で20回、IPごとに10分で100回。
   成功したら識別子側の記録は消す（正しい利用者を締め出さない）。
   IPはプロキシ（Render）が末尾に付ける X-Forwarded-For の最後の値を優先する
   （先頭はクライアントが偽装できるため使わない） */
function clientIpOf(req) {
  const fwd = String((req && req.headers && req.headers['x-forwarded-for']) || '')
    .split(',').map((x) => x.trim()).filter(Boolean);
  if (fwd.length) return fwd[fwd.length - 1];
  return String((req && req.socket && req.socket.remoteAddress) || 'unknown');
}
const AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;
const authFailLog = new Map();
function authFailKeys(req, scope, identifier) {
  return ['id:' + scope + ':' + String(identifier || '').slice(0, 200),
    'ip:' + scope + ':' + clientIpOf(req)];
}
function authRateLimited(req, res, scope, identifier) {
  const now = Date.now();
  const [idKey, ipKey] = authFailKeys(req, scope, identifier);
  const count = (k) => (authFailLog.get(k) || []).filter((t) => now - t < AUTH_FAIL_WINDOW_MS).length;
  if (count(idKey) >= 20 || count(ipKey) >= 100) {
    send(res, 429, { ok: false, error: '試行回数が上限に達しました。10分ほど待ってから再度お試しください' });
    return true;
  }
  return false;
}
function authFailRecord(req, scope, identifier) {
  const now = Date.now();
  for (const k of authFailKeys(req, scope, identifier)) {
    const arr = (authFailLog.get(k) || []).filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
    arr.push(now);
    authFailLog.set(k, arr);
  }
  if (authFailLog.size > 10000) {
    for (const [k, v] of authFailLog) {
      if (!v.some((t) => now - t < AUTH_FAIL_WINDOW_MS)) authFailLog.delete(k);
    }
  }
}
function authFailClear(req, scope, identifier) {
  authFailLog.delete(authFailKeys(req, scope, identifier)[0]);
}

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

/* ---- スタッフ管理ログイン（§140） ----
   オーナーは従来の管理パスワード（settings.adminPassHash）のまま。
   スタッフは名前＋パスワード（ハッシュのみ保存）で、設定変更・キー・データ削除は不可。
   セッション ownerId は 'owner'（旧 'admin' も互換）かスタッフID。無効化したスタッフの
   セッションは即座に無効になる。操作ログは管理APIの変更系（POST/PUT/DELETE）と
   ログイン・拒否を、本文（パスワード・キー等）を残さずに記録する（直近500件、超えた分は古いものから消える） */
function ensureStaffAccounts(){
  if(!Array.isArray(db.staffAccounts)) db.staffAccounts=[];
  if(!Array.isArray(db.adminOperationLog)) db.adminOperationLog=[];
  return db.staffAccounts;
}
const STAFF_PERMISSIONS=[
  {key:'assess',label:'受付・査定'},
  {key:'finalize',label:'確定・支払い'},
  {key:'returns',label:'返却・返送'},
  {key:'cards',label:'カード登録・編集・価格変更'},
  {key:'pricesheet',label:'買取表作成'},
  {key:'records',label:'取引記録・履歴印刷'},
  {key:'messages',label:'メッセージ・問い合わせ対応'},
  {key:'idcheck',label:'本人確認の承認・却下'},
  {key:'register',label:'レジ・現金'},
  {key:'print',label:'ラベル・プリンター印刷'},
  {key:'notices',label:'お知らせ編集'},
  {key:'analytics',label:'買取集計の閲覧'},
  {key:'stockReduce',label:'連携在庫を減らす'},
  {key:'coupons',label:'クーポン管理'},
];
/* 既存スタッフ（permissions未設定）は今までの日常業務どおり全部可。
   連携在庫減算だけは今までオーナーのみだったので既定OFF */
const STAFF_DEFAULT_PERMISSIONS=STAFF_PERMISSIONS.map(p=>p.key).filter(k=>k!=='stockReduce');
function staffPermissionsOf(st){
  if(!st||!Array.isArray(st.permissions)) return STAFF_DEFAULT_PERMISSIONS.slice();
  const valid=new Set(STAFF_PERMISSIONS.map(p=>p.key));
  return st.permissions.filter(k=>valid.has(k));
}
function actorHasPerm(actor,key){
  if(!actor) return false;
  if(actor.role==='owner') return true;
  return Array.isArray(actor.permissions)&&actor.permissions.includes(key);
}
/* 管理API→必要な権限。nullは権限チェックなし（閲覧系・共通操作）。
   設定変更・キー・削除等のオーナー専用は staffForbidden 側で従来どおり止める */
function permissionForAdminApi(method,path){
  if(method==='GET'){
    if(/^\/api\/admin\/analytics(\/|$)/.test(path)) return 'analytics';
    if(/^\/api\/admin\/id-verifications(\/|$)/.test(path)) return 'idcheck';
    /* 閲覧系も権限に合わせる（セキュリティ点検）：画面で隠れている一覧が
       API直接では読めてしまう状態をなくす。overview は管理画面の土台のため
       ここでは止めず、中身を権限別に絞る（§209） */
    if(/^\/api\/admin\/inquiries(\/|$)/.test(path)) return 'messages';
    if(/^\/api\/admin\/coupons(\/|$)/.test(path)) return 'coupons';
    if(/^\/api\/admin\/notices(\/|$)/.test(path)) return 'notices';
    if(/^\/api\/admin\/cash-register(\/|$)/.test(path)) return 'register';
    return null;
  }
  if(/^\/api\/admin\/link\/stock-reduce$/.test(path)) return 'stockReduce';
  if(/^\/api\/admin\/applications\/[^/]+\/(accept-paper|accept-signature|accept-tablet|complete-payment|status)$/.test(path)) return 'finalize';
  if(path==='/api/admin/market-price') return 'cards'; /* §247 相場参考（スニダン・メルカリ） */
  if(path==='/api/admin/quick-buyback') return 'finalize'; /* ちょっとだけ買取（§222）：現金で完了まで行くため確定・支払い権限 */
  if(/^\/api\/admin\/applications\/[^/]+\/(decline|return-item|complete-return)$/.test(path)) return 'returns';
  if(/^\/api\/admin\/applications\/record-printed$/.test(path)) return 'records';
  if(/^\/api\/admin\/(applications|members)\/[^/]+\/messages$/.test(path)) return 'messages';
  if(/^\/api\/admin\/inquiries\/[^/]+\/(reply|status)$/.test(path)) return 'messages';
  if(/^\/api\/admin\/id-verifications\/[^/]+\/(approve|reject)$/.test(path)) return 'idcheck';
  if(/^\/api\/admin\/cards(\/|$)/.test(path)) return 'cards';
  if(/^\/api\/admin\/notices(\/|$)/.test(path)) return 'notices';
  if(/^\/api\/admin\/coupons(\/|$)/.test(path)) return 'coupons';
  if(/^\/api\/admin\/cash-register\/(entries|payout|sale)$/.test(path)) return 'register';
  if(/^\/api\/admin\/cloudprnt\/open-drawer$/.test(path)) return 'register';
  if(/^\/api\/admin\/cloudprnt\/(print-[a-z-]+|jobs\/[^/]+\/(cancel|reprint))$/.test(path)) return 'print';
  if(/^\/api\/admin\/labels\/(mark-printed|undo)$/.test(path)) return 'print';
  if(/^\/api\/admin\/(applications|members)(\/|$)/.test(path)) return 'assess';
  return null;
}
/* §237 退職対応：退職日（この日からログイン・打刻・バーコード切替不可。
   給料は退職日の前日まで。記録・名前・操作ログは消さない。退職日を消せば復帰） */
function staffTodayJst(){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
function staffValidDateKey(v){if(!/^\d{4}-\d{2}-\d{2}$/.test(String(v||'')))return false;const dt=new Date(String(v)+'T00:00:00Z');return !Number.isNaN(dt.getTime())&&dt.toISOString().slice(0,10)===v;}
function staffRetirementDate(st){return st&&staffValidDateKey(st.retirementDate)?st.retirementDate:null;}
function staffRetired(st,date){const r=staffRetirementDate(st);return !!r&&(date||staffTodayJst())>=r;}
function staffRetirementPayTiming(st){if(st&&st.retirementPayTiming==='normal')return 'normal';if(st&&(st.retirementPayTiming==='nextDay'||st.retirementPayTiming==='retirementMonth'||staffRetirementDate(st)))return 'nextDay';return 'normal';}
function staffRetirementDateOf(staffId){const st=ensureStaffAccounts().find(x=>x.id===staffId);return staffRetirementDate(st);}
function payrollShiftAfterRetirement(sh){const r=staffRetirementDateOf(sh&&sh.staffId);return !!r&&String((sh&&sh.date)||'')>=r;}
/* 月給の日割り：期間のうち退職日の前日までの日数分（退職が期間外なら満額/0） */
function payrollMonthlyProrated(staffId,amount,periodStart,periodEnd){
  const r=staffRetirementDateOf(staffId); amount=Math.max(0,Math.floor(Number(amount)||0));
  if(!r||r>periodEnd)return amount;
  if(r<=periodStart)return 0;
  const totalDays=Math.round((Date.parse(periodEnd+'T00:00:00Z')-Date.parse(periodStart+'T00:00:00Z'))/86400000)+1;
  const workedDays=Math.round((Date.parse(r+'T00:00:00Z')-Date.parse(periodStart+'T00:00:00Z'))/86400000);
  return Math.round(amount*Math.max(0,workedDays)/Math.max(1,totalDays));
}
function staffView(s){return {id:s.id,name:s.name,enabled:s.enabled!==false,createdAt:s.createdAt||'',lastLoginAt:s.lastLoginAt||null,permissions:staffPermissionsOf(s),retirementDate:staffRetirementDate(s),retired:staffRetired(s),retirementPayTiming:staffRetirementPayTiming(s),barcodeIssued:!!s.barcodeCode,barcodeCode:s.barcodeCode||null,barcodeIssuedAt:s.barcodeIssuedAt||null};}
function adminActorOf(req){
  const s=getSession(req,'admin'); if(!s) return null;
  if(!s.ownerId||s.ownerId==='admin'||s.ownerId==='owner') return {role:'owner',id:'owner',name:'オーナー'};
  const st=ensureStaffAccounts().find(x=>x.id===s.ownerId);
  if(!st||st.enabled===false||staffRetired(st)) return null;
  return {role:'staff',id:st.id,name:st.name,permissions:staffPermissionsOf(st)};
}
/* ---- 店員バーコード（§204） ----
   スタッフ・オーナーごとに推測困難なバーコード（STF-XXXX-XXXX-XXXX-XXXX）を発行し、
   管理ログイン済みの端末で読み取ると、その人の権限へ切り替わる。バーコードだけでは
   新規ログインできない（写真を撮られても管理画面には入れない）。コードは名札・ラベルを
   再印刷できるよう保存するが、APIではオーナーにだけ返す（スタッフ・公開APIには出さない）。切り替え時にパスワード入力を
   必須にする設定も選べる（初期はバーコードのみ）。無効化・削除したスタッフの
   バーコードは使えない。譲渡・複製リセットではオーナーのバーコードも消す */
const STAFF_BARCODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; /* 紛らわしい I・O・0・1 を除く32文字 */
function normalizeStaffBarcode(raw) {
  const s = String(raw == null ? '' : raw).trim().toUpperCase().replace(/[\s-]/g, '');
  return /^STF[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{16}$/.test(s) ? s : null;
}
function newStaffBarcode() {
  for (;;) {
    const bytes = crypto.randomBytes(16);
    let body = '';
    for (let i = 0; i < 16; i++) body += STAFF_BARCODE_ALPHABET[bytes[i] % 32];
    const code = 'STF' + body;
    const taken = (db.settings && normalizeStaffBarcode(db.settings.ownerBarcodeCode) === code)
      || ensureStaffAccounts().some((x) => normalizeStaffBarcode(x.barcodeCode) === code);
    if (!taken) return 'STF-' + body.slice(0, 4) + '-' + body.slice(4, 8) + '-' + body.slice(8, 12) + '-' + body.slice(12, 16);
  }
}
function staffBarcodePasswordRequired() {
  return !!(db.settings && db.settings.staffBarcodePasswordRequired === true);
}
function staffBarcodeStateView() {
  return {
    ownerBarcodeIssued: !!(db.settings && db.settings.ownerBarcodeCode),
    ownerBarcodeCode: (db.settings && db.settings.ownerBarcodeCode) || null,
    ownerBarcodeIssuedAt: (db.settings && db.settings.ownerBarcodeIssuedAt) || null,
    staffBarcodePasswordRequired: staffBarcodePasswordRequired(),
  };
}
function findStaffBarcodeTarget(code) {
  if (db.settings && db.settings.ownerBarcodeCode && normalizeStaffBarcode(db.settings.ownerBarcodeCode) === code) {
    return { role: 'owner', id: 'owner', name: 'オーナー', passHash: db.settings.adminPassHash || null, staff: null };
  }
  const st = ensureStaffAccounts().find((x) => x.barcodeCode && normalizeStaffBarcode(x.barcodeCode) === code);
  if (!st) return null;
  return { role: 'staff', id: st.id, name: st.name, passHash: st.passHash || null, staff: st };
}
/* レジ担当の確認トークン：店員バーコードを読み取った端末・その人だけが、
   その後の会計1回分を「担当」として記録できる。名前はクライアントから受け取らず、
   サーバーが認証済みの担当者から決める。読み取り忘れ（トークンなし）は
   会計を止めず「担当者未記録」になる。メモリ上のみ・60分で失効 */
const staffBarcodeHandlerTokens = new Map();
function issueStaffBarcodeHandlerToken(actor, sessionTokenHash) {
  const now = Date.now();
  for (const [k, v] of staffBarcodeHandlerTokens) if (v.expiresAt <= now) staffBarcodeHandlerTokens.delete(k);
  const token = newToken();
  staffBarcodeHandlerTokens.set(sha256('staff-handler:' + token), {
    role: actor.role, id: actor.id, name: actor.name,
    sessionTokenHash: sessionTokenHash || '', issuedAt: new Date(now).toISOString(),
    expiresAt: now + 60 * 60 * 1000,
  });
  return token;
}
function staffBarcodeHandlerFromToken(raw, actor, req) {
  const token = String(raw || '').trim();
  if (!token || !actor) return null;
  const key = sha256('staff-handler:' + token);
  const rec = staffBarcodeHandlerTokens.get(key);
  if (!rec || rec.expiresAt <= Date.now()) { staffBarcodeHandlerTokens.delete(key); return null; }
  const session = getSession(req, 'admin');
  if (!session || session.tokenHash !== rec.sessionTokenHash) return null;
  if (rec.role !== actor.role || rec.id !== actor.id) return null;
  return { role: rec.role, id: rec.id, name: rec.name, confirmedAt: rec.issuedAt, _tokenKey: key };
}
function consumeStaffBarcodeHandler(handler) {
  if (handler && handler._tokenKey) staffBarcodeHandlerTokens.delete(handler._tokenKey);
}

function logAdminOperation(actor,method,path,status,note){
  try{
    ensureStaffAccounts();
    db.adminOperationLog.unshift({id:uid(),at:new Date().toISOString(),
      actorRole:actor?actor.role:'unknown',actorId:actor?actor.id:'',actorName:actor?actor.name:'',
      method:String(method||''),path:String(path||'').slice(0,200),status:Number(status)||0,note:String(note||'').slice(0,100)});
    if(db.adminOperationLog.length>500) db.adminOperationLog.length=500; /* 上限500件、超えた分は古いものから消える（重くしないため増やさない。§150） */
    saveDB();
  }catch{}
}

/* ---- 新しい端末での管理ログイン通知（§151） ----
   端末判定はブラウザの localStorage に保存する端末ID（ログイン時に送信）で行い、
   サーバーにはハッシュだけを保存する。オーナーの初回端末は基準として記録するだけ
   （通知なし）。スタッフの初回端末と、それ以外の新しい端末は未確認通知として残し、
   管理画面上部のバナーでオーナーが気づけるようにする（確認したら消える）。
   メールは店舗宛て通知先＋Resend設定がある場合だけ補助で送る。重くしないため
   記録済み端末は1アカウント20件、未確認通知は直近50件まで */
function ensureAdminDevices(){
  if(!Array.isArray(db.adminKnownDevices)) db.adminKnownDevices=[];
  if(!Array.isArray(db.adminDeviceAlerts)) db.adminDeviceAlerts=[];
}
function adminUaSummary(ua){
  const s=String(ua||'');
  if(!s) return '端末情報なし';
  const os=/iPhone/.test(s)?'iPhone':/iPad/.test(s)?'iPad':/Android/.test(s)?'Android':/Macintosh|Mac OS/.test(s)?'Mac':/Windows/.test(s)?'Windows':/Linux/.test(s)?'Linux':'その他';
  const br=/Edg\//.test(s)?'Edge':/CriOS|Chrome\//.test(s)?'Chrome':/FxiOS|Firefox\//.test(s)?'Firefox':/Safari\//.test(s)?'Safari':'ブラウザ不明';
  return os+' / '+br;
}
function deviceNotifyStatus(){
  try{
    const s=normalizeEmailSettings();
    return {destinationSet:!!s.adminEmail, emailEnabled:!!(s.enabled&&s.apiKey&&s.fromAddress),
      ready:!!(s.enabled&&s.apiKey&&s.fromAddress&&s.adminEmail)};
  }catch{ return {destinationSet:false,emailEnabled:false,ready:false}; }
}
/* ログイン成功時に呼ぶ。戻り値 note は操作ログに残す文言 */
function checkAdminDeviceLogin(req,actor,deviceIdRaw){
  try{
    ensureAdminDevices();
    const actorKey=actor.role==='owner'?'owner':actor.id;
    const ua=String((req.headers&&req.headers['user-agent'])||'').slice(0,300);
    const now=new Date().toISOString();
    const raw=typeof deviceIdRaw==='string'?deviceIdRaw.trim():'';
    const valid=/^[A-Za-z0-9_-]{16,80}$/.test(raw);
    const mine=db.adminKnownDevices.filter(d=>d.actorKey===actorKey);
    if(valid){
      const hash=sha256('admin-device:'+raw);
      const known=mine.find(d=>d.deviceHash===hash);
      if(known){ known.lastSeenAt=now; known.ua=ua; known.actorName=actor.name; saveDB(); return {note:'ログイン'}; }
      db.adminKnownDevices.push({id:uid(),actorKey,actorRole:actor.role,actorName:actor.name,deviceHash:hash,ua,firstSeenAt:now,lastSeenAt:now});
      const over=db.adminKnownDevices.filter(d=>d.actorKey===actorKey)
        .sort((a,b)=>String(a.lastSeenAt).localeCompare(String(b.lastSeenAt)));
      while(over.length>20){ const old=over.shift(); db.adminKnownDevices=db.adminKnownDevices.filter(d=>d.id!==old.id); }
      if(actor.role==='owner'&&mine.length===0){ saveDB(); return {note:'ログイン（初回端末を基準として記録）'}; }
    }else if(actor.role==='owner'&&mine.length===0){
      return {note:'ログイン（端末IDなし・基準未記録）'};
    }
    /* 新しい端末（または端末IDなし）→ 未確認通知＋補助メール */
    const alert={id:uid(),at:now,actorRole:actor.role,actorId:actor.id,actorName:actor.name,
      ua,uaSummary:adminUaSummary(ua),deviceIdMissing:!valid,readAt:null,emailed:false};
    db.adminDeviceAlerts.unshift(alert);
    if(db.adminDeviceAlerts.length>50) db.adminDeviceAlerts.length=50;
    saveDB();
    try{
      const st=deviceNotifyStatus();
      if(st.ready){
        const s=normalizeEmailSettings();
        const when=new Date(now).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});
        alert.emailed=queueEmail({event:'adminNewDeviceLogin',to:s.adminEmail,
          subject:'【'+'買取サイト'+'】新しい端末で管理ログインがありました',
          text:'新しい端末で管理ログインがありました。心当たりがない場合は、管理パスワードの変更とスタッフの無効化を検討してください。\n\n'
            +'誰：'+actor.name+'（'+(actor.role==='owner'?'オーナー':'スタッフ')+'）\n'
            +'いつ：'+when+'\nサイト：'+'買取サイト'+'（'+((db.settings&&db.settings.shopName)||'')+'）\n'
            +'端末：'+alert.uaSummary+(valid?'':'（端末IDなし）')+'\n'
            +'詳細（User-Agent）：'+(ua||'なし')+'\n\n'
            +'管理画面を開くと上部に未確認通知が表示されます。確認したら「確認しました」で消えます。'});
        if(alert.emailed) saveDB();
      }
    }catch{}
    return {note:'ログイン（新しい端末・オーナーへ通知）'};
  }catch{ return {note:'ログイン'}; }
}
function adminDeviceAlertsView(){
  ensureAdminDevices();
  return db.adminDeviceAlerts.slice(0,50).map(a=>({id:a.id,at:a.at,actorRole:a.actorRole,actorName:a.actorName,
    uaSummary:a.uaSummary||adminUaSummary(a.ua),deviceIdMissing:!!a.deviceIdMissing,readAt:a.readAt||null,emailed:!!a.emailed}));
}
function adminKnownDevicesView(){
  ensureAdminDevices();
  return db.adminKnownDevices.slice().sort((a,b)=>String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)))
    .map(d=>({actorRole:d.actorRole,actorName:d.actorName,uaSummary:adminUaSummary(d.ua),firstSeenAt:d.firstSeenAt,lastSeenAt:d.lastSeenAt}));
}
/* スタッフに禁止する操作：設定変更・キー・データ削除・スタッフ管理・リセット類 */
function staffForbidden(method,path,actor){
  /* 給料管理はオーナーのみ（本人にも見せない）。打刻・その取消だけは
     ログイン済みスタッフも可（打刻専用画面から店員バーコードで打つ） */
  if(/^\/api\/admin\/payroll(\/|$)/.test(path)){
    if(path==='/api/admin/payroll/punch'||path==='/api/admin/payroll/punch/undo') return false;
    return true;
  }
  /* 棚：削除はオーナーのみ。閲覧・作成・編集・割当は受付・査定か確定・支払いのどちらか */
  if(path==='/api/admin/sales-labels/settings') return true; /* §274 同じ種類も発行できる設定の変更はオーナーのみ */
  /* §275 店内価格・価格を聞く依頼：権限は各APIで判定する（答えられるスタッフは編集・回答可、
     設定変更だけオーナー。削除もPOSTの形にして答えられるスタッフが使えるようにする） */
  if(/^\/api\/admin\/(internal-prices|price-asks)(\/|$)/.test(path)) return false;
  if(/^\/api\/admin\/sales-labels(\/|$)/.test(path)) return !(actorHasPerm(actor,'assess')||actorHasPerm(actor,'finalize'));
  if(path==='/api/admin/shelves/delete') return true;
  if(/^\/api\/admin\/shelves(\/|$)/.test(path)) return !(actorHasPerm(actor,'assess')||actorHasPerm(actor,'finalize'));
  if(method==='DELETE') return true;
  if(/^\/api\/admin\/(owner-barcode|staff-barcode\/settings)$/.test(path)) return true; /* §204 発行・設定はオーナーのみ（切替だけ全員可） */ /* 削除系はすべてオーナーのみ */
  if(/^\/api\/admin\/(staff|change-password|transfer-reset|duplicate-reset|clone-reset|selective-delete|maintenance|security)(\/|$)/.test(path)) return true;
  if(/^\/(api\/admin)\/(settings|rank-tiers|shop-icon)(\/|$)/.test(path)&&method!=='GET') return true;
  if(/^\/api\/admin\/(email|link|stripe|cloudprnt|cash-register)(\/|$)/.test(path)){
    /* 日常業務（印刷・レジ開く・金種記録・連携在庫の公開切替）は可、設定・キーは不可 */
    if(method==='GET'){
      if(/^\/api\/admin\/(email|link|stripe)(\/|$)/.test(path)) return true;
      /* レジ残高・金種記録の閲覧はレジ権限があるスタッフだけ（セキュリティ点検）。
         CloudPRNT状態はトークンを伏せた形で返すため閲覧可 */
      if(/^\/api\/admin\/cash-register(\/|$)/.test(path)) return !actorHasPerm(actor,'register');
      return false;
    }
    /* §170 バグ点検：日常業務でもスタッフ権限（印刷／レジ）が無ければ止める。
       以前はここで無条件に通していたため、権限を外したスタッフでも
       API直接で印刷・ドロワー開放・金種記録ができてしまった */
    if(/^\/api\/admin\/cloudprnt\/open-drawer$/.test(path)) return !actorHasPerm(actor,'register');
    if(/^\/api\/admin\/cloudprnt\/print-[a-z-]+$/.test(path)) return !actorHasPerm(actor,'print');
    if(/^\/api\/admin\/cash-register\/(entries|payout|sale)$/.test(path)) return !actorHasPerm(actor,'register');
    if(/^\/api\/admin\/link\/products\/[^/]+\/(publish|unpublish)$/.test(path)) return false;
    if(/^\/api\/admin\/link\/stock-reduce$/.test(path)) return !actorHasPerm(actor,'stockReduce');
    return true;
  }
  if(/^\/api\/admin\/(delivery-methods)(\/|$)/.test(path)&&method!=='GET') return true;
  if(/bulk-delete$/.test(path)) return true;
  if(/^\/api\/admin\/labels\/reset$/.test(path)) return true;
  /* 会員番号照会は振込先・職業・生年月日まで返すため査定（受付）権限が要る。
     商品バーコード照会は査定かカード管理のどちらか（セキュリティ点検） */
  if(method==='GET'&&path==='/api/admin/members/lookup') return !actorHasPerm(actor,'assess');
  if(method==='GET'&&path==='/api/admin/cards/lookup') return !(actorHasPerm(actor,'assess')||actorHasPerm(actor,'cards'));
  /* スタッフごとの権限（§160）：必要な権限が無ければ止める */
  const needPerm=permissionForAdminApi(method,path);
  if(needPerm&&!actorHasPerm(actor,needPerm)) return true;
  return false;
}
function needOwner(req,res){
  const a=adminActorOf(req);
  if(!a){send(res,401,{ok:false,error:'管理ログインが必要です'});return null;}
  if(a.role!=='owner'){send(res,403,{ok:false,error:'この操作はオーナーのみできます'});return null;}
  req.adminActor=a; return a;
}
/* ---- メンテナンス停止（§162）：オーナーがすぐサイトを止められる ----
   止めている間：お客様画面はメンテナンス中表示、申込・注文・登録等の
   書き込みは503で止める。管理画面はオーナーだけ入れて解除できる
   （スタッフはログインも管理APIも不可）。データは消えない */
/* §274 海斗「メンテナンス以外に緊急のなんかがあったときは？」「自分で文かけないじゃん」：
   見出しも本文もオーナーが自分で書ける形にする（メンテナンス中とは限らない）。
   停止したまま文言だけ更新もできる（since は最初の停止時刻のまま） */
function maintenanceState(){
  const m=(db.settings&&db.settings.maintenance)||{};
  return {enabled:m.enabled===true,
    title:String(m.title||'メンテナンス中').trim().slice(0,60)||'メンテナンス中',
    message:String(m.message||'ただいまメンテナンス中です。しばらくお待ちください。').slice(0,1000),
    since:m.since||null};
}
function setMaintenance(enabled,message,title){
  const cur=maintenanceState();
  db.settings.maintenance={enabled:!!enabled,
    title:String(title||cur.title||'メンテナンス中').trim().slice(0,60)||'メンテナンス中',
    message:String(message||'ただいまメンテナンス中です。しばらくお待ちください。').slice(0,1000),
    since:enabled?(cur.enabled&&cur.since?cur.since:new Date().toISOString()):null};
  saveDB();
  return maintenanceState();
}


/* 査定明細の数量（§107）：明細は枚数分に増やさず1行で持ち、qty が枚数、
   price は1枚分の査定額。行の金額は price × qty。
   qty が無い旧明細（1枚ごとに展開済み）は1枚として扱い、過去の金額は変えない */
function assessQty(x) {
  const q = parseInt(x && x.qty, 10);
  return Number.isFinite(q) && q > 0 ? Math.min(999, q) : 1;
}
function assessLineTotal(x) { return (Number(x && x.price) || 0) * assessQty(x); }
/* 一部辞退（§117）：×N枚のうち何枚辞めるかを declineQty に持つ。
   returnStatus は辞める分の状態（返送待ち／返送済み）。declineQty が無い旧明細で
   returnStatus があるものは全枚数辞退として扱う（従来どおり）。 */
function assessDeclineQty(x) {
  if (!x || !x.returnStatus) return 0;
  const q = parseInt(x.declineQty, 10);
  return Number.isFinite(q) ? Math.min(assessQty(x), Math.max(0, q)) : assessQty(x);
}
function assessBuyQty(x) { return assessQty(x) - assessDeclineQty(x); }
function assessBuyTotal(x) { return (Number(x && x.price) || 0) * assessBuyQty(x); }
function assessDeclineTotal(x) { return (Number(x && x.price) || 0) * assessDeclineQty(x); }
function assessItemAllDeclined(x) { return assessQty(x) > 0 && assessDeclineQty(x) >= assessQty(x); }
/* 査定明細の写真・備考の正規化（§108）：写真は自サイトのアップロードURLだけ・最大6枚、
   備考は文字列500字まで。追加・保存・申込作成の全経路で同じ形にそろえる */
function assessPhotosOf(src) {
  return [...new Set((Array.isArray(src) ? src : [])
    .filter((u) => typeof u === 'string' && /^\/uploads\/[A-Za-z0-9._-]+$/.test(u)))].slice(0, 6);
}
function assessNoteOf(src) { return typeof src === 'string' ? src.slice(0, 500) : ''; }

/* ---- 在庫（買取上限）集計・ランク計算 ---- */
function appliedCount(cardId) {
  let n = 0;
  for (const a of db.applications) {
    if (INACTIVE.includes(a.status)) continue;
    // 返送対象になった明細（×枚数分）は買取しないため、上限枠から差し引く（枠に戻す）
    const returnedByItem = {};
    for (const x of a.assessmentItems || []) {
      if (assessDeclineQty(x) > 0) returnedByItem[x.itemIndex] = (returnedByItem[x.itemIndex] || 0) + assessDeclineQty(x);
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

/* ---- クーポン（§163）：バーコード（K＋6桁連番＋チェックデジット）で使う買取アップ ----
   名刺・チラシに印刷して店頭査定で見せる／スキャンするのが主で、郵送申込では
   バーコード番号の入力でも使える。アップは対象明細の査定合計（返送分を除く）に
   ランクアップを加えた額に対して％、または固定額。税別分へのアップには消費税が付く。
   使用は申込への紐付け時に確保し、キャンセル・辞退・返送済みの申込分は数えない */
function ensureCoupons() {
  if (!Array.isArray(db.coupons)) db.coupons = [];
  if (!Array.isArray(db.couponUsages)) db.couponUsages = [];
  if (!Number.isInteger(db.settings.couponBarcodeSeq) || db.settings.couponBarcodeSeq < 0) db.settings.couponBarcodeSeq = 0;
  return db.coupons;
}
function formatCouponBarcode(seq) {
  const digits = String(seq).padStart(6, '0');
  return 'K' + digits + cardBarcodeCheckDigit(digits);
}
function nextCouponBarcode() {
  ensureCoupons();
  let num;
  do {
    db.settings.couponBarcodeSeq += 1;
    num = formatCouponBarcode(db.settings.couponBarcodeSeq);
  } while (db.coupons.some((c) => c.barcode === num));
  return num;
}
function normalizeCouponBarcodeInput(v) {
  const t = String(v == null ? '' : v).trim().toUpperCase().replace(/[\s-]/g, '');
  return t || '';
}
function findCouponByBarcode(raw) {
  ensureCoupons();
  const code = normalizeCouponBarcodeInput(raw);
  if (!code) return null;
  return db.coupons.find((c) => c.barcode === code) || null;
}
/* 使用回数：取消済み使用と、キャンセル・辞退・返送済み申込の使用は数えない */
function couponUsageCount(couponId, memberId, excludeAppId) {
  ensureCoupons();
  return db.couponUsages.filter((u) => {
    if (u.couponId !== couponId || u.status !== 'used') return false;
    if (memberId !== undefined && u.memberId !== memberId) return false;
    if (excludeAppId && u.applicationId === excludeAppId) return false;
    const app = db.applications.find((a) => a.id === u.applicationId);
    if (app && INACTIVE.includes(app.status)) return false;
    return true;
  }).length;
}
function couponUpliftLabel(c) {
  return c.discountType === 'percent' ? '買取' + c.discountValue + '%アップ'
    : '買取' + yen(c.discountValue).toLocaleString('ja-JP') + '円アップ';
}
function couponAudienceLabel(c) {
  if (c.audience === 'member') return '会員のみ';
  if (c.audience === 'rankMin' || c.audience === 'rankOnly') {
    const t = rankTiersView().find((x) => x.id === c.rankTierId);
    const name = t ? (t.name.endsWith('会員') ? t.name : t.name + '会員') : '指定ランク';
    return c.audience === 'rankMin' ? name + '以上' : name + 'のみ';
  }
  return '全員';
}
function couponTargetLabel(c) {
  if (c.targetType === 'category') return 'カテゴリ「' + (c.targetCategory || '') + '」のカード';
  if (c.targetType === 'product') {
    const names = (c.targetProductIds || []).map((id) => {
      const card = db.cards.find((x) => x.id === id);
      return card ? card.name : null;
    }).filter(Boolean);
    return names.length ? '対象カード（' + names.join('・') + '）' : '対象カード';
  }
  return '全カード';
}
/* §219 会員別の使用回数（紙クーポンでも会員コードで数える）。
   取消・辞退・返送済み申込の使用は数えない（couponUsageCount と同じ判定） */
function couponMemberUsageSummary(couponId) {
  ensureCoupons();
  const byMember = new Map();
  for (const u of db.couponUsages) {
    if (u.couponId !== couponId || u.status !== 'used' || !u.memberId) continue;
    const app = db.applications.find((a) => a.id === u.applicationId);
    if (app && INACTIVE.includes(app.status)) continue;
    const cur = byMember.get(u.memberId) || { memberId: u.memberId, memberNumber: u.memberNumber || '',
      customerName: u.customerName || u.memberName || '', count: 0, lastUsedAt: '' };
    cur.count += 1;
    if (!cur.customerName && (u.customerName || u.memberName)) cur.customerName = u.customerName || u.memberName;
    if (!cur.memberNumber && u.memberNumber) cur.memberNumber = u.memberNumber;
    if (String(u.usedAt || '') > cur.lastUsedAt) cur.lastUsedAt = u.usedAt || '';
    byMember.set(u.memberId, cur);
  }
  return [...byMember.values()].sort((a, b) => b.count - a.count
    || String(b.lastUsedAt).localeCompare(String(a.lastUsedAt)));
}
function couponAdminView(c) {
  ensureCoupons();
  return { ...c, usedCount: couponUsageCount(c.id),
    discountLabel: couponUpliftLabel(c), audienceLabel: couponAudienceLabel(c), targetLabel: couponTargetLabel(c),
    memberUsageSummary: couponMemberUsageSummary(c.id),
    usages: db.couponUsages.filter((u) => u.couponId === c.id)
      .slice().sort((a, b) => String(b.usedAt).localeCompare(String(a.usedAt))).slice(0, 200) };
}
function parseCouponBody(b, base) {
  const pick = (k, dflt) => (b[k] !== undefined ? b[k] : (base ? base[k] : dflt));
  const name = String(pick('name', '') || '').trim().slice(0, 60);
  if (!name) return { error: 'クーポン名を入力してください（例：オープン記念買取10%アップ）' };
  const discountType = pick('discountType', 'amount') === 'percent' ? 'percent' : 'amount';
  const discountValue = Number(pick('discountValue', 0));
  if (!Number.isInteger(discountValue) || discountValue < 1
    || (discountType === 'percent' && discountValue > 100) || discountValue > 9999999) {
    return { error: discountType === 'percent' ? 'アップ率は1〜100%の整数で入力してください' : 'アップ額は1円以上の整数で入力してください' };
  }
  const intOr0 = (k, max) => {
    const v = pick(k, 0);
    if (v === '' || v === null || v === undefined) return 0;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : -1;
  };
  const maxDiscount = intOr0('maxDiscount', 9999999);
  const usageLimitTotal = intOr0('usageLimitTotal', 999999);
  const usageLimitPerMember = intOr0('usageLimitPerMember', 9999);
  const minSubtotal = intOr0('minSubtotal', 99999999);
  if (maxDiscount < 0 || usageLimitTotal < 0 || usageLimitPerMember < 0 || minSubtotal < 0) {
    return { error: '上限・最低査定金額は0以上の整数で入力してください（0＝制限なし）' };
  }
  const dateOrEmpty = (k) => {
    const v = String(pick(k, '') || '').trim();
    if (!v) return '';
    return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00+09:00')) ? v : null;
  };
  const startsAt = dateOrEmpty('startsAt'), expiresAt = dateOrEmpty('expiresAt');
  if (startsAt === null || expiresAt === null) return { error: '有効期間の日付が不正です' };
  if (startsAt && expiresAt && startsAt > expiresAt) return { error: '有効期間の開始日が終了日より後になっています' };
  const audience = ['all', 'member', 'rankMin', 'rankOnly'].includes(pick('audience', 'all')) ? pick('audience', 'all') : 'all';
  let rankTierId = String(pick('rankTierId', '') || '');
  if (audience === 'rankMin' || audience === 'rankOnly') {
    if (!rankTiersView().some((t) => t.id === rankTierId)) return { error: '対象ランクを選んでください' };
  } else rankTierId = '';
  const targetType = ['all', 'category', 'product'].includes(pick('targetType', 'all')) ? pick('targetType', 'all') : 'all';
  const targetCategory = targetType === 'category' ? String(pick('targetCategory', '') || '').trim().slice(0, 60) : '';
  if (targetType === 'category' && !targetCategory) return { error: '対象カテゴリを入力してください' };
  let targetProductIds = [];
  if (targetType === 'product') {
    const raw = pick('targetProductIds', []);
    if (!Array.isArray(raw) || !raw.length) return { error: '対象カードを選んでください' };
    targetProductIds = [...new Set(raw.filter((id) => typeof id === 'string' && db.cards.some((x) => x.id === id)))].slice(0, 200);
    if (!targetProductIds.length) return { error: '対象カードが見つかりません' };
  }
  const channels = ['both', 'online', 'store'].includes(pick('channels', 'both')) ? pick('channels', 'both') : 'both';
  /* 配布方法（§163）：紙・画像かアプリ配信か一方だけ。作成後変更不可（排他） */
  const distribution = base ? (base.distribution === 'app' ? 'app' : 'paper')
    : (pick('distribution', 'paper') === 'app' ? 'app' : 'paper');
  return { fields: { name, discountType, discountValue, maxDiscount, startsAt, expiresAt,
    usageLimitTotal, usageLimitPerMember, minSubtotal, audience, rankTierId,
    targetType, targetCategory, targetProductIds, channels, distribution,
    active: pick('active', true) !== false } };
}
/* 紐付け可否（期限・対象の人・回数・使える場所）。査定額が未確定でも判定できる分だけ。
   ctx: {member, channel:'online'|'store', excludeAppId}。最低査定金額・対象明細は査定時に判定 */
function couponAttachError(c, ctx) {
  if (!c) return 'このクーポンバーコードは見つかりませんでした';
  if (c.active === false) return 'このクーポンは現在使えません（停止中）';
  const todayJst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (c.startsAt && todayJst < c.startsAt) return 'このクーポンは ' + c.startsAt + ' から使えます';
  if (c.expiresAt && todayJst > c.expiresAt) return 'このクーポンは期限切れです（' + c.expiresAt + ' まで）';
  if (c.channels && c.channels !== 'both' && c.channels !== ctx.channel) {
    return c.channels === 'store' ? 'このクーポンは店頭買取でのみ使えます' : 'このクーポンは郵送申込でのみ使えます';
  }
  const member = ctx.member && !ctx.member.withdrawn ? ctx.member : null;
  if (c.audience === 'member' && !member) return 'このクーポンは会員のみ使えます';
  if (c.audience === 'rankMin' || c.audience === 'rankOnly') {
    const tiers = rankTiersView();
    const needIdx = tiers.findIndex((t) => t.id === c.rankTierId);
    const needName = needIdx >= 0 ? tiers[needIdx].name : '指定ランク';
    if (!member) return 'このクーポンは' + needName + (c.audience === 'rankMin' ? '以上' : 'のみ') + '使えます';
    const curTier = rankFor(member.id).tier;
    const level = tiers.findIndex((t) => t.id === curTier.id);
    if (c.audience === 'rankMin' && needIdx >= 0 && level < needIdx) {
      return 'このクーポンは' + needName + '以上が対象です（現在のランク：' + curTier.name + '）';
    }
    if (c.audience === 'rankOnly' && level !== needIdx) {
      return 'このクーポンは' + needName + 'のみが対象です（現在のランク：' + curTier.name + '）';
    }
  }
  if (c.usageLimitTotal > 0 && couponUsageCount(c.id, undefined, ctx.excludeAppId) >= c.usageLimitTotal) {
    return 'このクーポンは使用上限（' + c.usageLimitTotal + '回）に達しています';
  }
  if (c.usageLimitPerMember > 0) {
    if (!member) return 'このクーポンはお一人様 ' + c.usageLimitPerMember + ' 回までのため、'
      + (ctx.channel === 'store'
        ? '会員証を読み取って受付した申込でだけ使えます（誰が何回使ったか数えるため）'
        : 'ログインしてからの申込でだけ使えます');
    const mine = couponUsageCount(c.id, member.id, ctx.excludeAppId);
    if (mine >= c.usageLimitPerMember) {
      return 'このクーポンはお一人様 ' + c.usageLimitPerMember + ' 回までです（すでに ' + mine + ' 回使っています）';
    }
  }
  return null;
}
function couponSnapshot(c) {
  return { id: c.id, barcode: c.barcode, name: c.name, discountType: c.discountType,
    discountValue: c.discountValue, maxDiscount: c.maxDiscount || 0, minSubtotal: c.minSubtotal || 0,
    targetType: c.targetType, targetCategory: c.targetCategory || '',
    targetProductIds: [...(c.targetProductIds || [])], distribution: c.distribution === 'app' ? 'app' : 'paper' };
}
function recordCouponUsage(c, app, member, channel) {
  ensureCoupons();
  const u = { id: uid(), couponId: c.id, barcode: c.barcode, couponName: c.name,
    applicationId: app.id, applicationNumber: app.number,
    memberId: member ? member.id : null, memberNumber: member ? (member.memberNumber || '') : '',
    memberName: member ? (member.name || '') : '', distribution: c.distribution || 'paper',
    customerName: (app.customer && app.customer.name) || (member ? (member.name || '') : ''),
    uplift: 0, channel, status: 'used', usedAt: new Date().toISOString(), cancelledAt: null };
  db.couponUsages.push(u);
  return u;
}
function releaseCouponUsage(app) {
  ensureCoupons();
  let n = 0;
  for (const u of db.couponUsages) {
    if (u.applicationId === app.id && u.status === 'used') {
      u.status = 'cancelled'; u.cancelledAt = new Date().toISOString(); n++;
    }
  }
  return n;
}
/* 申込のクーポンアップ額（税込分／税別分）。対象明細の査定合計（返送分除く）に
   ランクアップを加えた額へ％、または固定額。最低査定金額・対象なしは0円 */
function couponUpliftBreakdown(app, inclBase, exclBase, rankPct) {
  const c = app && app.coupon;
  if (!c) return { uplift: 0, upliftIncl: 0, upliftExcl: 0, eligibleBase: 0 };
  let eligIncl = 0, eligExcl = 0;
  if (app.assessmentItems && app.assessmentItems.length) {
    for (const x of app.assessmentItems) {
      const it = (app.items || [])[x.itemIndex] || {};
      if (c.targetType === 'category' && (it.category || '') !== c.targetCategory) continue;
      if (c.targetType === 'product' && !(c.targetProductIds || []).includes(it.cardId)) continue;
      if (itemTaxModeOf(app, x) === 'excl') eligExcl += assessBuyTotal(x);
      else eligIncl += assessBuyTotal(x);
    }
  } else { eligIncl = inclBase; eligExcl = exclBase; }
  const eligibleBase = eligIncl + eligExcl;
  if (eligibleBase <= 0) return { uplift: 0, upliftIncl: 0, upliftExcl: 0, eligibleBase };
  if (c.minSubtotal > 0 && eligibleBase < c.minSubtotal) {
    return { uplift: 0, upliftIncl: 0, upliftExcl: 0, eligibleBase };
  }
  const withRank = (v) => v + Math.floor(Math.max(0, v) * rankPct / 100);
  let upliftIncl, upliftExcl;
  if (c.discountType === 'percent') {
    upliftIncl = Math.floor(withRank(eligIncl) * c.discountValue / 100);
    upliftExcl = Math.floor(withRank(eligExcl) * c.discountValue / 100);
  } else {
    const totalAmt = Math.min(yen(c.discountValue), eligibleBase);
    upliftExcl = eligibleBase > 0 ? Math.round(totalAmt * eligExcl / eligibleBase) : 0;
    upliftIncl = totalAmt - upliftExcl;
  }
  let uplift = upliftIncl + upliftExcl;
  if (c.maxDiscount > 0 && uplift > c.maxDiscount) {
    const ratio = c.maxDiscount / uplift;
    upliftExcl = Math.floor(upliftExcl * ratio);
    upliftIncl = c.maxDiscount - upliftExcl;
    uplift = c.maxDiscount;
  }
  return { uplift, upliftIncl, upliftExcl, eligibleBase };
}
function couponUpliftAmount(app) { return payableBreakdown(app).couponUplift || 0; }

/* お支払い対象の内訳：返送分を除く査定合計（税込分／税別分）と、ランクアップ額。
   アップ額は税区分ごとに切り捨てて求め、税別カード分のアップ額は課税対象にも含める
   （税別価格への上乗せ分にも消費税がかかるため）。返送対象の明細にはアップも付かない */
function payableBreakdown(app) {
  const pct = rankBonusPercentOf(app);
  let inclBase = 0, exclBase = 0;
  if (app.assessmentItems && app.assessmentItems.length) {
    for (const x of app.assessmentItems) {
      if (itemTaxModeOf(app, x) === 'excl') exclBase += assessBuyTotal(x);
      else inclBase += assessBuyTotal(x);
    }
  } else {
    // 査定明細が無い旧申込は査定合計（totalAmount）を土台にする
    const total = app.totalAmount || 0;
    if (app.taxMode === 'excl') exclBase = total;
    else if (app.taxMode === 'mixed') {
      // taxableBase スナップショットはアップ込みの課税対象額のため、ここでは再計算せずそのまま使う
      const taxable = typeof app.taxableBase === 'number' ? app.taxableBase : 0;
      const uplift = Math.floor(Math.max(0, total) * pct / 100);
      const cu = couponUpliftBreakdown(app, 0, total, pct);
      return { base: total, uplift, couponUplift: cu.uplift, couponEligibleBase: cu.eligibleBase,
        taxableBase: taxable, payableBase: total + uplift + cu.uplift };
    } else inclBase = total;
  }
  const upliftIncl = Math.floor(Math.max(0, inclBase) * pct / 100);
  const upliftExcl = Math.floor(Math.max(0, exclBase) * pct / 100);
  const cu = couponUpliftBreakdown(app, inclBase, exclBase, pct);
  return {
    base: inclBase + exclBase,
    uplift: upliftIncl + upliftExcl,
    couponUplift: cu.uplift,
    couponEligibleBase: cu.eligibleBase,
    taxableBase: exclBase + upliftExcl + cu.upliftExcl,
    payableBase: inclBase + exclBase + upliftIncl + upliftExcl + cu.uplift,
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
/* お客様向け申込表示（§109）：査定待ち（受付済み・査定中／査定合計未提示）の間は、
   入力途中の査定額・状態・備考・写真をお客様（マイページ・状況確認）に返さない。
   管理側は従来どおり全部見える。査定提示後（totalAmount が入った後）はそのまま返す */
function customerApplicationView(app) {
  /* 待ち中＝受付済み・査定中で査定合計未提示のときだけ隠す（§110）。
     提示後・支払い完了・履歴は、旧データで totalAmount が無くても明細・写真・備考を出す */
  const waiting = ['受付済み', '査定中'].includes(app.status) && app.totalAmount == null;
  // 職業・生年月日（§158）は帳簿用の個人情報のため、お客様向け表示（マイページ・
  // 状況確認）には含めない。本人はマイページの登録情報で確認・変更できる
  const cust = { ...(app.customer || {}) };
  delete cust.occupation; delete cust.birthDate;
  if (!waiting) {
    /* 棚の割当（保管場所）は店舗管理だけの情報。お客様向け表示には含めない */
    const items = (app.assessmentItems || []).map((x) => { const y = { ...x }; delete y.shelfId; delete y.shelfName; delete y.shelfCategory; delete y.salesLabelPrintedQty; delete y.salesLabelPrintedAt; return y; });
    return { ...app, customer: cust, assessmentItems: items, payableAmount: payableAmount(app) };
  }
  return {
    ...app, customer: cust,
    payableAmount: null,
    /* 品名も出さない（§110）：査定待ちのお客様には番号札・受付番号だけ。
       提示したら名前・枚数・状態・査定額・備考・写真の全部が見える */
    items: (app.items || []).map((it) => ({ ...it, cardId: null, name: '', image: '', category: '', badge: '', bonusPercent: 0, unitListPrice: 0 })),
    assessmentItems: (app.assessmentItems || []).map((x) => ({
      itemIndex: x.itemIndex, unitIndex: x.unitIndex, qty: assessQty(x), name: '',
      grade: '', price: null, note: '', photos: [], returnStatus: null, declineQty: 0,
    })),
  };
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
  if (!forAdmin) { delete out.barcodeNumber; delete out.labelPrintedAt; delete out.labelPrintedPrice; delete out.snkrdunkUrl; delete out.marketKeyword; } /* §247 相場の紐づけは管理画面だけ */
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
function defaultBankDetail() { return { code: '', name: '', branchCode: '', branch: '', type: '', number: '', holder: '' }; }
/* 振込先の項目別入力（§232）：銀行コード・銀行名・支店番号・支店名・口座種別・口座番号・名義。
   郵送買取では必須（支店名も必須）。店頭・登録時は任意だが、入力する場合は支店名を含め全項目必須（§234） */
function parseBankDetail(src) {
  const o = (src && typeof src === 'object') ? src : {};
  const clean = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 100);
  const digits = (v) => clean(v).replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
  const bd = { code: digits(o.code), name: clean(o.name), branchCode: digits(o.branchCode), branch: clean(o.branch),
    type: clean(o.type), number: digits(o.number), holder: clean(o.holder) };
  if (bd.code && !/^\d{4}$/.test(bd.code)) return { error: '銀行コードは4桁の数字で入力してください' };
  if (bd.branchCode && !/^\d{3}$/.test(bd.branchCode)) return { error: '支店番号は3桁の数字で入力してください' };
  if (bd.type && !['普通', '当座', '貯蓄'].includes(bd.type)) return { error: '口座種別は普通・当座・貯蓄から選んでください' };
  if (bd.number && !/^\d{1,8}$/.test(bd.number)) return { error: '口座番号は数字で入力してください' };
  return { value: bd };
}
function bankDetailMissing(bd) {
  const d = bd || {};
  const missing = [];
  if (!d.code && !d.name) missing.push('銀行');
  else if (!/^\d{4}$/.test(d.code || '')) missing.push('銀行コード（4桁）');
  if (!/^\d{3}$/.test(d.branchCode || '')) missing.push('支店番号（3桁）');
  if (!String(d.branch || '').trim()) missing.push('支店名');
  if (!d.type) missing.push('口座種別');
  if (!d.number) missing.push('口座番号');
  if (!d.holder) missing.push('口座名義');
  return missing;
}
/* 振込先が任意の場面（会員登録・マイページ）でも、入力する場合は支店名を含め全項目必須（§234）。
   全て空欄なら未入力として通す。成功時は {value}、失敗時は {error} */
function validateOptionalBankDetail(src) {
  const parsed = parseBankDetail(src);
  if (parsed.error) return parsed;
  if (Object.values(parsed.value).some((v) => String(v || '').trim())) {
    const missing = bankDetailMissing(parsed.value);
    if (missing.length) return { error: '振込先の' + missing.join('・') + 'を入力してください（振込先を入力する場合は全項目必須です）' };
  }
  return parsed;
}
/* 本人確認ステータス（none=未提出 / pending=確認待ち / verified=確認済み / rejected=却下） */
function defaultIdVerify() { return { status: 'none', docType: '', submittedAt: '', verifiedAt: '', method: '', rejectNote: '' }; }
/* 項目別口座情報から従来の bank 文字列（空白区切り）を合成する。
   申込フォームの自動入力や管理画面の表示など、bank を使う既存箇所を無改造で動かすため */
function composeBank(bd) {
  const d = bd || defaultBankDetail();
  const bankPart = [d.name, d.code ? '（銀行コード' + d.code + '）' : ''].join('');
  const branchPart = [d.branch, d.branchCode ? '（支店番号' + d.branchCode + '）' : ''].join('');
  return [bankPart, branchPart, d.type, d.number, d.holder].map((v) => String(v || '').trim()).filter(Boolean).join(' ');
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
    id: m.id, memberNumber: m.memberNumber || '', name: m.name, nickname: m.nickname || '', rankingOptOut: !!m.rankingOptOut, email: m.email, phone: m.phone, address: m.address || '', ...addressDetailOf(m), bank: m.bank || '',
    // 職業・生年月日（§158）は本人のマイページ登録情報にだけ返す（公開API・連携には含めない）
    occupation: m.occupation || '', birthDate: m.birthDate || '',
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
  const outHeaders = { ...headers, Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN' };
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
/* アップロード済み画像URLだけを許可（それ以外は空文字）。
   引用符等を含む値を許すと画面の src 属性を破ってスクリプトを注入できるため、
   ファイル名の文字種まで厳密に絞る（セキュリティ点検） */
const imageUrlOrEmpty = (v) => (typeof v === 'string' && /^\/uploads\/[A-Za-z0-9._-]+$/.test(v)) ? v : '';
/* dataURL画像の検証（セキュリティ点検）：宣言された種類（JPEG/PNG）と
   実際の先頭バイトが一致するものだけを受け付け、サイズ上限もかける。
   以前は中身がHTMLでも .png として保存され、認証なしURLで配信されていた */
function parseImageData(data, maxBytes) {
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(data || ''));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch { return null; }
  if (!buf.length || buf.length > maxBytes) return null;
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (m[1] === 'png' && !isPng) return null;
  if (m[1] === 'jpeg' && !isJpeg) return null;
  return { buf, ext: m[1] === 'jpeg' ? 'jpg' : 'png' };
}
/* 画像URL取得のSSRF対策（セキュリティ点検）：localhost・プライベートIP・
   リンクローカル等、サーバー自身や内部ネットワークへの取得を止める。
   公開ホスト名が内部IPへ解決される場合（DNSリバインディング）は防げないため、
   取得先は画像として返るものだけに限る既存の制限と併用する */
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') && h.includes(':') || h.startsWith('fd') && h.includes(':')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return true;
  }
  return false;
}
function deleteUploadFile(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch {}
}
/* §272 過去の買取候補の画像（自サイトの /uploads/ 画像）を新しい記録用に複製する。
   同じファイルを共有すると片方を消したときに消えてしまうため、複製して別URLにする。
   ファイルが無い・形式が違う場合は null（買取自体は止めない） */
function copyUploadImage(url, prefix) {
  if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) return null;
  const base = path.basename(url.split(/[?#]/)[0]);
  const ext = (base.match(/\.(jpe?g|png|webp)$/i) || [])[1];
  if (!ext || base !== url.slice('/uploads/'.length).split(/[?#]/)[0]) return null;
  const src = path.join(UPLOAD_DIR, base);
  try {
    if (!fs.statSync(src).isFile()) return null;
    const fname = `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext.toLowerCase().replace('jpeg', 'jpg')}`;
    fs.copyFileSync(src, path.join(UPLOAD_DIR, fname));
    return '/uploads/' + fname;
  } catch { return null; }
}
/* 画像URLから画像を取得して uploads に保存し、そのURL（/uploads/...）を返す。
   安全策：http/httpsのみ、タイムアウト10秒、リダイレクトは3回まで、
   Content-Type が JPEG/PNG/WebP のものだけ、サイズは10MBまで。失敗時は理由つきで throw する */
function fetchImageToUploads(rawUrl, prefix, redirects = 0) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(String(rawUrl || '').trim()); } catch { return reject(new Error('画像URLの形式が不正です')); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(new Error('画像URLは http/https のみ対応しています'));
    if (isPrivateHost(url.hostname)) return reject(new Error('その画像URLは取得できません'));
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
        const bufAll = Buffer.concat(chunks);
        const magicOk = ext === 'png'
          ? (bufAll.length > 8 && bufAll[0] === 0x89 && bufAll[1] === 0x50 && bufAll[2] === 0x4e && bufAll[3] === 0x47)
          : ext === 'jpg'
            ? (bufAll.length > 3 && bufAll[0] === 0xff && bufAll[1] === 0xd8 && bufAll[2] === 0xff)
            : (bufAll.length > 12 && bufAll.toString('ascii', 0, 4) === 'RIFF' && bufAll.toString('ascii', 8, 12) === 'WEBP');
        if (!magicOk) return reject(new Error('画像ではないURLです（JPEG/PNG/WebPのみ対応）'));
        const fname = `${prefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
        try { fs.writeFileSync(path.join(UPLOAD_DIR, fname), bufAll); } catch { return reject(new Error('画像の保存に失敗しました')); }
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

/* 職業・生年月日（§158・古物商の帳簿項目）：相手方の住所・氏名・職業・年齢を
   確認して取引記録（帳簿）に残すため、会員情報と申込スナップショットの両方に持つ。
   申込・店頭受付では必須（未入力では先に進めない）。既存申込は空欄のまま表示でき、
   スタッフが後から管理画面で入力できる。公開API・会員連携には含めない */
function normalizeBirthDate(v) {
  const raw = String(v == null ? '' : v).trim().replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  if (!raw) return '';
  const m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/.exec(raw);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  if (y < 1900) return null;
  const todayJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const todayStr = todayJst.toISOString().slice(0, 10);
  const norm = y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  if (norm > todayStr) return null; // 未来の生年月日は不正
  if (ageAtDate(norm, todayStr) > 150) return null;
  return norm;
}
/* 取引日時点の満年齢（日本時間の日付で数える）。不正・未入力は null */
function ageAtDate(birthDate, dateLike) {
  // normalizeBirthDate からも呼ばれるため、ここでは再帰せず形式だけ確認する
  const b = (typeof birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(birthDate)) ? birthDate : '';
  if (!b) return null;
  let on = '';
  if (typeof dateLike === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateLike)) on = dateLike;
  else {
    const t = dateLike ? Date.parse(dateLike) : Date.now();
    if (!Number.isFinite(t)) return null;
    on = new Date(t + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  const [by, bm, bd] = b.split('-').map(Number);
  const [oy, om, od] = on.split('-').map(Number);
  let age = oy - by;
  if (om < bm || (om === bm && od < bd)) age -= 1;
  return age >= 0 ? age : null;
}
/* 職業・生年月日の入力検証。required=true では未入力をエラーにする。
   戻り値 {occupation, birthDate} または {error} */
function parseLedgerInfo(src, required) {
  const o = (src && typeof src === 'object') ? src : {};
  const occupation = String(o.occupation == null ? '' : o.occupation)
    .replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 50);
  const birthDate = normalizeBirthDate(o.birthDate);
  if (birthDate === null) return { error: '生年月日は正しい日付で入力してください（例：1990-01-01）' };
  if (occupation === 'その他') return { error: '職業が「その他」の場合は、具体的な職業を入力してください（古物商の帳簿に必要な項目です）', missing: ['職業'] };
  if (required && !occupation) return { error: '職業を選択してください（古物商の帳簿に必要な項目です）', missing: ['職業'] };
  if (required && !birthDate) return { error: '生年月日を入力してください（古物商の帳簿に必要な項目です）', missing: ['生年月日'] };
  return { occupation, birthDate };
}
function ledgerMissingOf(src) {
  const o = (src && typeof src === 'object') ? src : {};
  const missing = [];
  const _occ = String(o.occupation || '').trim();
  if (!_occ || _occ === 'その他') missing.push('職業');
  if (!normalizeBirthDate(o.birthDate)) missing.push('生年月日');
  return missing;
}
/* 申込の職業・生年月日が揃っているか（スナップショット優先、無ければ会員情報）。
   既存申込の完了ゲート用：未入力なら完了に進めず、スタッフの後入力を促す */
function applicationLedgerMissing(app) {
  const cust = (app && app.customer) || {};
  if (!ledgerMissingOf(cust).length) return [];
  const mem = app && app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  return ledgerMissingOf(mem || cust);
}
/* 本人確認の措置が記録されているか（§171）：店頭は目視確認の記録、または
   提出済み書類（確認待ち・確認済み）で進める。郵送は提出済み書類が必須。
   査定自体は進められるが、承諾・完了・支払いには記録が必要 */
function idMeasureRecorded(app) {
  if (app && app.method === 'store' && app.idVisualCheck && app.idVisualCheck.checkedAt) return true;
  const mem = app && app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  const st = mem && mem.idVerify ? mem.idVerify.status : 'none';
  return ['pending', 'verified'].includes(st);
}
/* §253 税抜1万円以上の買取は古物商の帳簿項目を全て揃えないと完了できない。
   税抜額は通常申込は税区分内訳（taxBreakdown10）、ちょっとだけ買取は保存値。
   買取する物が無い（全て辞める分）場合は買取取引ではないため対象外 */
function appTaxExcluded(app) {
  if (!app) return 0;
  if (app.quickBuyback && Number.isFinite(app.quickTaxExcluded)) return app.quickTaxExcluded;
  return taxBreakdown10(app).taxExcluded;
}
function ledgerInfoRequired(app) {
  if (!app) return false;
  const buyQty = (app.assessmentItems || []).reduce((n, x) => n + assessBuyQty(x), 0);
  return buyQty > 0 && appTaxExcluded(app) >= 10000;
}
/* 帳簿項目の不足一覧（§253・§265）：氏名・住所（郵便番号〜番地）・職業・生年月日・適格請求書発行事業者かどうか・
   本人確認（店頭は目視確認の書類種別＋記録、郵送は身分証画像の提出）・
   買取物の内容（品名・個数・金額）・未成年は保護者同意。
   申込スナップショットを優先し、空欄は会員情報で補う。取引日時は完了時に記録される */
function ledgerMissingAll(app, visualOverride) {
  const missing = [];
  if (!app) return missing;
  const cust = app.customer || {};
  const mem = app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  const memOk = mem && !mem.withdrawn ? mem : null;
  const name = String(cust.name || (memOk && memOk.name) || '').trim();
  if (!name) missing.push('氏名');
  const addrSrc = { ...addressDetailOf(memOk || {}) };
  for (const k of ADDRESS_FIELDS) if (cust[k] !== undefined && String(cust[k]).trim()) addrSrc[k] = cust[k];
  const addr = addressDetailOf(addrSrc);
  if (addr.postal.replace(/[^0-9]/g, '').length !== 7) missing.push('郵便番号');
  if (!addr.prefecture) missing.push('都道府県');
  if (!addr.city) missing.push('市区町村');
  if (!addr.addressLine) missing.push('番地');
  const ledgerSrc = {
    occupation: String(cust.occupation || '').trim() ? cust.occupation : (memOk && memOk.occupation),
    birthDate: String(cust.birthDate || '').trim() ? cust.birthDate : (memOk && memOk.birthDate),
  };
  for (const k of ledgerMissingOf(ledgerSrc)) missing.push(k);
  const idStatus = memOk && memOk.idVerify ? memOk.idVerify.status : 'none';
  if (app.method === 'store') {
    const visualOk = visualOverride || (app.idVisualCheck && app.idVisualCheck.checkedAt && ID_DOC_TYPES.includes(app.idVisualCheck.docType));
    if (!visualOk && !['pending', 'verified'].includes(idStatus)) missing.push('本人確認（身分証の目視確認と書類の種類）');
  } else if (!['pending', 'verified'].includes(idStatus)) {
    missing.push('本人確認書類の画像提出');
  }
  const buyLines = (app.assessmentItems || []).filter((x) => assessBuyQty(x) > 0);
  if (!buyLines.length) missing.push('買取物の内容');
  else if (buyLines.some((x) => !String(x.name || '').trim() || x.price == null || !Number.isFinite(Number(x.price))))
    missing.push('買取物の品名・金額');
  if (!(payableAmount(app) > 0)) missing.push('買取金額');
  /* §265 税抜1万円以上は適格請求書発行事業者かどうかの申告も必須（ですなら登録番号も） */
  if (app.invoiceIssuer === null || app.invoiceIssuer === undefined) missing.push('適格請求書発行事業者かどうか（です／違います）');
  else if (app.invoiceIssuer === true && !/^T\d{13}$/.test(String(app.invoiceRegNumber || '')))
    missing.push('適格請求書発行事業者の登録番号（T＋13桁）');
  const age = ageAtDate(normalizeBirthDate(ledgerSrc.birthDate) || '', app.paidAt || app.acceptedAt || app.createdAt);
  if ((app.minor || (age != null && age < 18)) && !app.guardianConsentCheckedAt) missing.push('保護者同意書の確認');
  return missing;
}
function ledgerGateError(app, visualOverride) {
  /* §253 税抜1万円以上は不足項目を全部まとめて示し、揃うまで完了できない。
     §257 目視確認を完了時に一緒に送る場合は visualOverride で判定する */
  if (ledgerInfoRequired(app)) {
    const missing = ledgerMissingAll(app, visualOverride);
    if (missing.length)
      return '合計が税抜1万円以上のため、古物商の帳簿に必要な項目が揃うまで完了できません（不足：' + missing.join('・') + '）。管理画面で入力・記録してから完了してください';
    return null;
  }
  if (!visualOverride && !idMeasureRecorded(app)) {
    return app && app.method === 'store'
      ? '本人確認の目視確認が未記録です。身分証の原本を見て、管理画面で「目視で確認した」を記録してから完了してください（画像提出は不要です）'
      : '本人確認書類の提出が確認できません。郵送買取は本人確認書類の画像提出が必要です';
  }
  const missing = applicationLedgerMissing(app);
  if (missing.length) return '職業・生年月日が未記録です（不足：' + missing.join('・') + '）。古物商の帳簿に必要なため、管理画面で入力してから完了してください';
  if (app.minor && !app.guardianConsentCheckedAt) return '未成年の申込です。保護者同意書を確認して、管理画面で「保護者同意書を確認済み」にしてから完了してください';
  return null;
}

/* 適格請求書発行事業者の申告（§144）：お客様が申込時に
   「私は適格請求書発行事業者ではありません／です」を申告し、「です」の場合は
   登録番号（T＋13桁）を必須にする。全角・ハイフン・空白は整えて保存する。
   未申告（店頭受付でまだ聞いていない等）は null で、「ではありません」と区別する */
function parseInvoiceIssuer(body) {
  const v = body ? body.invoiceIssuer : undefined;
  if (v === undefined || v === null || v === '') return { value: null, regNumber: '' };
  if (v === false || v === 'no') return { value: false, regNumber: '' };
  if (v !== true && v !== 'yes') return { error: '適格請求書発行事業者かどうかを選択してください' };
  const raw = String((body && body.invoiceRegNumber) || '')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[Ｔｔ]/g, 'T').replace(/[\s\-ー]/g, '').toUpperCase();
  if (!/^T?\d{13}$/.test(raw)) return { error: '適格請求書発行事業者の登録番号は T＋13桁の数字で入力してください' };
  return { value: true, regNumber: 'T' + raw.replace(/^T/, '') };
}
/* 税率区分ごとの内訳（§144）：買取品は標準税率10%対象として、
   税込合計・うち消費税額・税抜合計を求める。税別分は従来どおり課税対象額の
   10%（切り捨て）を加算済み、税込分は内税として 10/110（切り捨て）で分解する。
   お支払い額そのものは変えない（表示・記録用） */
function taxBreakdown10(app) {
  const payable = payableAmount(app);
  const bd = payableBreakdown(app);
  const exclBase = Math.max(0, taxableBaseAmount(app));
  const inclBase = Math.max(0, bd.base + bd.uplift + (bd.couponUplift || 0) - exclBase); // クーポンアップ分も含める（表示と計算を一致させる・§172）
  const tax = Math.floor(exclBase / 10) + Math.floor(inclBase * 10 / 110);
  return { rate: 10, taxIncluded: payable, taxAmount: tax, taxExcluded: payable - tax };
}
function invoiceIssuerText(app) {
  if (app.invoiceIssuer === true) return '適格請求書発行事業者です（登録番号：' + (app.invoiceRegNumber || '') + '）';
  if (app.invoiceIssuer === false) return '適格請求書発行事業者ではありません';
  return '適格請求書発行事業者：未確認';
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
  } else if (!hasFreeItems && channel !== 'admin-store') {
    return { error: '申込カードがありません' };
  }
  // 店頭査定（admin-store）は明細0件でも開始できる（先に番号札を出して明細は後から追加する流れ）。
  // オンライン申込は従来どおりカード必須
  const cust = body.customer || {};
  if (!cust.name || !cust.phone) return { error: 'お名前と電話番号は必須です' };
  // 適格請求書発行事業者の申告（§144）：オンライン申込は必須。
  // 店頭受付（admin-store）は会員証スキャンで即受付するため未確認でも受け付け、
  // 後から管理画面で聞いて記録できる（申告が来ていれば検証して保存する）
  const invoice = parseInvoiceIssuer(body);
  if (invoice.error) return { error: invoice.error };
  if (channel !== 'admin-store' && invoice.value === null) {
    return { error: '適格請求書発行事業者かどうかを選択してください' };
  }
  // 職業・生年月日（§158）：古物商の帳簿項目のため、オンライン申込・店頭受付とも必須。
  // 店頭受付は会員情報（または受付時のスタッフ入力）からスナップショットする
  const ledger = parseLedgerInfo(cust, true);
  if (ledger.error) return { error: ledger.error, missing: ledger.missing || [] };
  /* クーポン（§163）：バーコード番号で指定。ここで対象・期限・回数を判定し、
     申込作成と同時に使用を確保する（印刷・コピーだけでは使用にならない） */
  let couponObj = null;
  const couponBarcodeIn = String(body.couponBarcode || '').trim();
  if (couponBarcodeIn) {
    couponObj = findCouponByBarcode(couponBarcodeIn);
    if (!couponObj) return { error: 'このクーポンバーコードは見つかりませんでした。番号をご確認ください' };
    const memberObj = memberId ? db.members.find((m) => m.id === memberId) : null;
    const cErr = couponAttachError(couponObj, { member: memberObj, channel: method === 'store' ? 'store' : 'online' });
    if (cErr) return { error: cErr };
  }
  const items = listedItems.map((it) => {
    const card = db.cards.find((c) => c.id === it.cardId);
    // 区分（種類）ごとに価格を取り分ける：種類×方法の専用価格フィールドから取得する
    const kind = KIND_KEYS.includes(it.kind) ? it.kind : 'raw';
    const unitPrice = kindPrice(card, kind, method);
    return {
      cardId: card.id, name: card.name, category: card.category || '', qty: Math.min(999, parseInt(it.qty, 10)), kind,
      unitListPrice: yen(unitPrice), badge: card.badge || '', bonusPercent: yen(card.bonusPercent),
      image: card.image || '',
      // 申込時点の実効税区分（カード設定があればそれ、無ければ全体設定）のスナップショット
      taxMode: effectiveCardTaxMode(card),
    };
  });
  for (const f of body.freeItems || []) {
    // リスト外（自由記入）はカード設定が無いため、従来どおり全体設定の税区分で扱う
    if (f && f.name) items.push({ cardId: null, name: String(f.name), category: 'リスト外', qty: Math.min(999, Math.max(1, parseInt(f.qty, 10) || 1)), kind: KIND_KEYS.includes(f.kind) ? f.kind : 'raw', unitListPrice: 0, badge: '', bonusPercent: 0, taxMode: taxModeOf(db.settings.taxMode) }); /* §275 リスト外も種類を持つ */
  }
  if (!items.length && channel !== 'admin-store') return { error: '申込カードがありません' };
  db.settings.appSeq += 1;
  const number = 'KB-' + String(db.settings.appSeq).padStart(6, '0');
  // 査定行は枚数分に増やさず1行（§107）。qty が枚数、price は1枚分の査定額。
  // 店頭受付（admin-store）で明細と一緒に状態・査定額・備考・写真が来たらそのまま持つ（§108）。
  // オンライン申込ではお客様側から査定欄は受け付けない（空で作る）
  const srcItems = [...listedItems, ...(body.freeItems || []).filter((f) => f && f.name)];
  const assessmentItems = items.map((it, idx) => {
    const src = channel === 'admin-store' ? (srcItems[idx] || {}) : {};
    return { itemIndex: idx, unitIndex: 0, qty: it.qty, name: it.name,
      grade: ['極美品', 'A', 'B', 'C', 'D'].includes(src.grade) ? src.grade : '',
      price: src.price !== null && src.price !== '' && src.price !== undefined && Number.isFinite(Number(src.price)) ? yen(src.price) : null,
      note: assessNoteOf(src.note), photos: assessPhotosOf(src.photos), returnStatus: null, declineQty: 0 };
  });
  const now = new Date();
  const app = {
    id: uid(), number, method, channel: channel === 'admin-store' ? 'admin-store' : 'online', memberId: memberId || null,
    // 店頭番号札の日次番号（§101。assignStoreTicketNumber で付ける。郵送は null）
    ticketDate: null, ticketDailyNo: null,
    customer: { name: cust.name, phone: cust.phone, email: cust.email || '', address: composeAddress(cust) || cust.address || '', ...addressDetailOf(cust), bank: composeBank(cust.bankDetail) || cust.bank || '', bankDetail: parseBankDetail(cust.bankDetail).value || defaultBankDetail(), note: cust.note || '', occupation: ledger.occupation, birthDate: ledger.birthDate },
    items, assessmentItems, status: '受付済み', totalAmount: null, createdAt: now.toISOString(),
    // 未成年（18歳未満）申告：保護者同意書の同封・持参が必要な申込として管理画面で要確認表示する
    minor: body.minor === true,
    // 保護者同意書の確認日時（§158・未成年のみ）。スタッフが同意書を確認して記録する
    guardianConsentCheckedAt: null,
    // 適格請求書発行事業者の申告（§144）：true=です（登録番号あり）／false=ではありません／null=未確認
    invoiceIssuer: invoice.value, invoiceRegNumber: invoice.regNumber,
    // 取引記録（保存用A4）の印刷済み日時。印刷完了を確認してから管理APIで記録する
    recordPrintedAt: null,
    // 申込時点の税区分をスナップショットとして保存する（明細ごとの taxMode が正）。
    // 申込全体の taxMode は要約：全て税別='excl'／税別なし='incl'／混在='mixed'。
    // 課税対象額（taxableBase）と税額は査定確定後・返送切替時に更新される
    taxMode: items.length && items.every((i) => i.taxMode === 'excl') ? 'excl' : (items.some((i) => i.taxMode === 'excl') ? 'mixed' : 'incl'),
    taxableBase: 0, taxAmount: 0,
    // ランク買取アップ率は査定保存時に会員の現在ランクで確定する（申込時点では未確定）
    rankTierId: null, rankTierName: '', rankBonusPercent: 0,
    coupon: couponObj ? couponSnapshot(couponObj) : null, couponNote: '',
    signature: null, acceptedAt: null, paperSignedAt: null, tabletSignedAt: null, paperCopyChoice: null, paymentMethod: null,
    idCheckedAt: null, idVisualCheck: null, returnedCompletedAt: null,
    paymentPhotos: [], paidAt: null, paymentAmountMemo: null, paidAmount: null, assessRev: 0,
  };
  assignStoreTicketNumber(app, now); // 店頭は日本時間の日付ごとに1番から（郵送は付けない）
  db.applications.push(app);
  if (couponObj) {
    const memberObj = memberId ? db.members.find((m) => m.id === memberId) : null;
    recordCouponUsage(couponObj, app, memberObj, method === 'store' ? 'store' : 'online');
  }
  saveDB();
  return { app };
}

/* 査定への承諾（手書きサイン必須）：お客様のマイページからの承諾と、店頭でお客様ご本人に
   店舗の端末へサインしていただく承諾で共通に使う。成功したら null、失敗したらエラー文を返す。
   呼び出し側で「査定額提示済み」であることを確認してから使うこと */
/* 承諾時の支払い方法（§86）：店頭は現金（その場で支払い完了）／振込（成立・振込待ち→
   後で振込写真で支払い完了）を選べる。郵送は振込のみ。未指定は従来どおり
   （店頭の紙サイン＝現金、それ以外＝振込）。不正値はエラー文を返す */
function resolvePaymentMethod(app, value, defaultMethod) {
  if (value === undefined || value === null || value === '') return { method: app.method === 'store' ? defaultMethod : 'bank' };
  if (!['cash', 'bank'].includes(value)) return { error: '支払い方法は現金または振込で指定してください' };
  if (app.method !== 'store' && value === 'cash') return { error: '郵送買取の支払いは振込のみです' };
  return { method: value };
}
/* 振込で承諾するとき（§98）：申込の customer.bank は受付時点のスナップショットなので、
   受付後に会員がマイページで登録した口座を申込側へ取り込む（振込待ち一覧で見えるように）。
   申込側に既に入っている場合は上書きしない。未登録のままでも止めない（従来どおり振込待ち） */
function importMemberBankForTransfer(app, paymentMethod) {
  if (paymentMethod !== 'bank' || !app.customer) return;
  const mem = app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  if (!mem) return;
  const memDetail = parseBankDetail(mem.bankDetail).value || defaultBankDetail();
  const appDetail = parseBankDetail(app.customer.bankDetail).value || defaultBankDetail();
  if (!Object.values(appDetail).some((v) => String(v || '').trim()) && Object.values(memDetail).some((v) => String(v || '').trim()))
    app.customer.bankDetail = memDetail;
  if (String(app.customer.bank || '').trim()) return;
  const bank = String(mem.bank || '').trim() || composeBank(memDetail);
  if (bank) app.customer.bank = bank;
}
/* 店頭タブレットで振込を選んだとき（§233）：その場で入力してもらった振込先
   （項目別）を受け取り、申込と会員プロフィールの両方へ保存する。
   入力が無い場合は登録済み（申込スナップショット／会員）の振込先を使い、
   どちらにも無ければ振込待ちに進めない。現金のときは何もしない。
   成功したら null、失敗したらエラー文を返す。承諾を記録する前に呼ぶこと
   （エラー時にサインだけ保存される状態を作らない） */
function applyTabletBankDetail(app, paymentMethod, src) {
  if (paymentMethod !== 'bank' || !app.customer) return null;
  const hasInput = src && typeof src === 'object' && Object.values(src).some((v) => String(v == null ? '' : v).trim());
  if (hasInput) {
    const parsed = parseBankDetail(src);
    if (parsed.error) return parsed.error;
    const missing = bankDetailMissing(parsed.value);
    if (missing.length) return '振込先の' + missing.join('・') + 'を入力してください';
    app.customer.bankDetail = parsed.value;
    app.customer.bank = composeBank(parsed.value);
    const mem = app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
    if (mem) { mem.bankDetail = { ...parsed.value }; mem.bank = app.customer.bank; }
    return null;
  }
  importMemberBankForTransfer(app, paymentMethod);
  const regDetail = parseBankDetail(app.customer.bankDetail).value || defaultBankDetail();
  if (Object.values(regDetail).some((v) => String(v || '').trim())) {
    const regMissing = bankDetailMissing(regDetail);
    if (regMissing.length) return '振込先の' + regMissing.join('・') + 'を入力してください';
    return null;
  }
  if (String(app.customer.bank || '').trim()) return null;
  return '振込先が未登録です。タブレット画面でお客様に振込先を入力してもらってください';
}
/* 承諾後の状態を支払い方法で決める。現金＝その場で支払い完了（振込写真不要）、
   振込＝成立・振込待ち（後で振込写真で完了）。全明細が辞める分なら返送済みで終了。
   呼び出し側で辞める分の返却確認（現金時）と saveDB・メール送信を行うこと */
function applyAcceptedPayment(app, paymentMethod, now) {
  app.paymentMethod = paymentMethod;
  const allReturned = app.assessmentItems.length > 0 && app.assessmentItems.every((x) => assessItemAllDeclined(x));
  if (allReturned) {
    /* 郵送で返送待ちが残っている間は「返送済み」にしない（§172）。
       返送前に完了扱いになると返送一覧から消え、お客様にも返送済みと出てしまう。
       全部返送済みにしたら return-item 側で「返送済み」へ進む */
    app.status = (app.method !== 'store' && app.assessmentItems.some((x) => x.returnStatus === '返送待ち'))
      ? '辞退（返送）' : '返送済み';
  } else if (paymentMethod === 'cash' || payableAmount(app) <= 0) {
    /* 振込額0円（全て辞める分・0円買取等）は振込する分が無いので
       振込待ちにせず、その場で支払い完了にする（§114） */
    refreshAppTax(app);
    app.paidAt = now;
    app.paidAmount = payableAmount(app);
    app.status = '支払い完了';
    linkApplicationPaid(app);
  } else {
    app.status = '成立・振込待ち';
  }
}
/* 買取する物が無い状態（§103）：査定明細が全て辞める分、または明細自体が無い。
   店頭では紙サイン・支払いはせず、身分証で本人確認して返却完了にする */
function assessmentAllDeclined(app) {
  const rows = app.assessmentItems || [];
  return rows.length > 0 && rows.every((x) => assessItemAllDeclined(x));
}
function hasNothingToBuy(app) {
  return assessmentAllDeclined(app)
    || (!(app.items || []).length && !(app.assessmentItems || []).length);
}
function applySignatureAccept(app, signature, paymentMethod) {
  const parsedSig = parseImageData(signature, 5 * 1024 * 1024);
  if (!parsedSig) return '承諾にはサインが必要です。サイン欄にサインを描いてから承諾してください';
  const buf = parsedSig.buf;
  const ext = parsedSig.ext;
  /* サイン画像はURLを知る者だけが開ける形のため、推測できない名前にする */
  const fname = `sign-${app.id}-${crypto.randomBytes(16).toString('hex')}.${ext}`;
  try {
    fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
    if (fs.statSync(path.join(UPLOAD_DIR, fname)).size !== buf.length) throw new Error('size mismatch');
  } catch (e) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, fname)); } catch {}
    return 'サインの保存に失敗しました。通信を確認して、もう一度「サインして承諾する」を押してください';
  }
  deleteUploadFile(app.signature);
  app.signature = '/uploads/' + fname;
  const now = new Date().toISOString();
  app.acceptedAt = now;
  applyAcceptedPayment(app, paymentMethod || 'bank', now);
  return null;
}
/* 査定への辞退：全明細を「返送待ち」にし、管理側の返送一覧で返送作業を追えるようにする */
/* 同時編集対策（§155）：申込ごとの査定リビジョン。査定保存・明細追加・備考/写真・
   辞める枚数の変更で増え、古い画面からの査定保存（baseRev不一致）は409で止める。
   単一プロセス前提（Render 1台）では、本文読み込み後の再判定＋同期処理で
   状態遷移の二重実行も防げる */
function assessRevOf(app){ return Number.isInteger(app && app.assessRev) ? app.assessRev : 0; }
function bumpAssessRev(app){ app.assessRev = assessRevOf(app) + 1; return app.assessRev; }
/* 担当者ロック（§155）：同じお客様の申込を2人が同時に査定しないための担当表示。
   メモリ上のみ（再起動で消える＝詰まらない）。ハートビートが途絶えたら自動解放。
   オーナーは強制解除でき、操作自体もロックで止められない */
const ASSESS_LOCK_TTL_MS = Math.max(1000, parseInt(process.env.ASSESS_LOCK_TTL_MS, 10) || 90000);
const assessLocks = new Map(); // appId -> {actorKey, actorId, actorName, role, since, lastSeen}
function assessLockOf(appId) {
  const l = assessLocks.get(appId);
  if (!l) return null;
  if (Date.now() - l.lastSeen > ASSESS_LOCK_TTL_MS) { assessLocks.delete(appId); return null; }
  return l;
}
function assessLockView(appId, actor) {
  const l = assessLockOf(appId);
  if (!l) return null;
  return { name: l.actorName, role: l.role, since: new Date(l.since).toISOString(),
    mine: !!actor && l.actorKey === actor.role + ':' + actor.id };
}
/* 他のスタッフが担当中の申込への変更操作を止める。担当なし・自分・オーナーは通す */
function checkAssessLock(req, res, app) {
  const actor = req.adminActor || adminActorOf(req);
  if (!actor || actor.role === 'owner') return true;
  const l = assessLockOf(app.id);
  if (!l || l.actorKey === actor.role + ':' + actor.id) return true;
  send(res, 409, { ok: false, code: 'assess-locked', lock: assessLockView(app.id, actor),
    error: l.actorName + 'がこの申込を査定中です。同じお客様を2人で査定しないよう、終わるまで待ってください' });
  return false;
}
function applyDecline(app) {
  app.status = '辞退（返送）';
  for (const x of app.assessmentItems || []) { x.returnStatus = '返送待ち'; x.declineQty = assessQty(x); }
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
+ (app.method === 'mail' ? '\n\n【送料について】郵送買取の送料はお客様のご負担です。元払いでお送りください（着払いはお受けできません）。査定額・お支払い額から送料を差し引くことはありません。辞退された場合や買取できないカードがある場合の返送料もお客様のご負担で、着払いで返送いたします（当店の責めに帰すべき事由による場合を除きます）。\n\nお品物をお送りの際は、受付票を印刷して、段ボールの外側に貼ってください。受付票はマイページの申込詳細（受付番号＋電話番号の状況確認でも可）の「受付票を印刷」ボタンから印刷できます。受付票が貼られていない場合、確認に時間がかかり査定が遅れる場合があります。印刷できない場合は受付番号「' + app.number + '」を大きく書いて貼ってください。' : '')
+ (app.minor ? (app.method === 'mail'
  ? '\n\n【18歳未満の方】保護者同意書を印刷して保護者の方に記入・署名してもらい、梱包時にお品物へ同封してください（未成年者本人と保護者の本人確認書類のコピーも同封）。同意書はマイページの申込詳細の「保護者同意書を印刷」ボタンから印刷できます。確認できない場合、買取をお断りすることがあります。'
  : '\n\n【18歳未満の方】保護者が一緒に来店すれば、その場で同意書に記入・署名できます（未成年者本人と保護者の本人確認書類の原本をお持ちください）。確認できない場合、買取をお断りすることがあります。') : '')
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
+ (app.method === 'store'
  ? '\n\n店頭買取のため、サイトでのサインは不要です。内容をご確認のうえ、店頭で確定票（店用）に紙でサインをお願いいたします。買取する物が無い場合は、身分証で本人確認のうえお品物を返却いたします。'
  : '\n\n内容をご確認のうえ、サイトのマイページ（または受付番号＋電話番号の状況確認）からサインして承諾、または辞退のお手続きをお願いいたします。'
    + ((app.assessmentItems || []).some((x) => assessDeclineQty(x) > 0)
      ? '\n\n買取対象外のカードは、ご登録の住所へ着払いで返送いたします（返送料はお客様のご負担です。お支払い額から差し引くことはありません）。' : '')
    + '\n辞退された場合も、返送料はお客様のご負担で着払い返送となります（当店の責めに帰すべき事由による場合を除きます）。'),
});
}
function emailApplicationPaid(app) {
const shop = db.settings.shopName || 'カードショップ';
queueEmail({
event: 'applicationPaid', to: applicationCustomerEmail(app),
subject: '\u3010' + shop + '\u3011お振込完了のお知らせ（' + app.number + '）',
text: '買取金額のお振込が完了しました。\n\n受付番号：' + app.number
+ '\nお振込金額：' + emailYen(app.paidAmount!= null? app.paidAmount: payableAmount(app))
+ (app.method === 'mail' && (app.assessmentItems || []).some((x) => assessDeclineQty(x) > 0 && x.returnStatus === '返送待ち')
  ? '\n\n買取対象外のカードは、ご登録の住所へ着払いで返送いたします（返送料はお客様のご負担です。お振込金額から差し引いてはおりません）。' : '')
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
const LINK_INVENTORY_TYPES = ['inventory-in', 'inventory-reversal', 'inventory-reduce', 'stock-update', 'inventory-shelf'];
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
   住所は分割（§121）で持ち、連携では郵便番号・都道府県を個別フィールド、
   address には市区町村以降（販売サイトの住所欄と同じ意味）を送る。
   市区町村・番地・建物名も送るが、旧バージョンの相手は未知フィールドを無視する。
   本人確認（idVerify/idImage）・口座（bank/bankDetail）は
   送信ペイロードに含めず、受信側でも一切触らない。 */
const LINK_PASSHASH_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/i; // salt16バイトhex + ':' + scrypt64バイトhex（hashPassword と同形式）
function linkMemberPayload(member, reason) {
  const carry = rankCarryOf(member);
  return {
    email: member.email, passHash: member.passHash,
    name: member.name || '', phone: member.phone || '', address: addressRestOf(member), ...addressDetailOf(member),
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
      email: emailRaw, phone: cap(p.phone, 50), address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '',
      bank: '', bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '',
      rankCarryCount: inCarryCount || 0, rankCarryAmount: inCarryAmount || 0,
      passHash: p.passHash, createdAt: now, agreedAt: now,
      emailVerifiedAt: p.emailVerified === true ? now : null,
      linkCreated: true, linkUpdatedAt: updatedAt || now, linkSyncHash: p.passHash,
    };
    applyAddressInput(created, p);
    db.members.push(created);
    return { applied: true, created: true, member: created };
  }
  if (updatedAt && member.linkUpdatedAt && updatedAt < member.linkUpdatedAt) {
    return { applied: false, reason: 'stale', member };
  }
  if (p.name !== undefined && String(p.name).trim()) member.name = cap(p.name, 100);
  if (p.phone !== undefined && String(p.phone).trim()) member.phone = cap(p.phone, 50);
  if (p.address !== undefined || ADDRESS_FIELDS.some((k) => p[k] !== undefined)) applyAddressInput(member, p);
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
    if (payload.address !== undefined || ADDRESS_FIELDS.some((k) => payload[k] !== undefined)) applyAddressInput(member, payload);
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
/* 連携在庫の手動減算（§150）：買取管理の「販売サイトの連携在庫」一覧から、
   買取して販売サイトへ連携された在庫の数量だけを少し減らす。
   買取の申込・取引記録・支払い記録、販売商品自体は消さない（全部減らすと在庫0）。
   アウトボックスではなく同期送信し、結果が分かるまで待つ。イベントIDで冪等なので、
   応答が途中で切れた場合は同じIDで1回だけ確認し、二重に減らさない。
   §160以降は「連携在庫を減らす」権限を持つスタッフも可（既定はオーナーのみ）。
   操作は adminOperationLog に誰が・いつ・何を何点減らしたか残る（販売側にも残る） */
route('POST', '/api/admin/link/stock-reduce', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const linkKey = String(b.linkKey || '').slice(0, 200);
  const qty = Number(b.qty);
  const L = linkSettings();
  if (!linkConfigured() || !L.inventoryEnabled) {
    return send(res, 400, { ok: false, error: '在庫連携が無効・未接続のため操作できません。在庫は変更されていません' });
  }
  const base = linkPeerUrlValid(L.peerUrl);
  if (!base) return send(res, 400, { ok: false, error: '相手サイトURLが不正です。在庫は変更されていません' });
  ensureLink();
  const row = db.linkStockMirror.find((r) => r.linkKey === linkKey);
  if (!linkKey || !row) return send(res, 404, { ok: false, error: '連携在庫にその商品が見つかりません。在庫は変更されていません' });
  if (!Number.isInteger(qty) || qty < 1 || qty > 9999) {
    return send(res, 400, { ok: false, error: '減らす数量は1以上の整数で入力してください。在庫は変更されていません' });
  }
  if (qty > row.stock) {
    return send(res, 400, { ok: false, error: '在庫が足りません（現在 ' + row.stock + ' 点）。在庫は変更されていません' });
  }
  const actor = req.adminActor || adminActorOf(req) || { role: 'owner', id: 'owner', name: 'オーナー' };
  const eventId = 'buyback-inventory-reduce-' + uid();
  const payload = { linkKey, qty, actorRole: actor.role, actorName: actor.name };
  let r = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2 && !r; attempt++) {
    try {
      r = await linkHttpPost(base + '/api/link/event', L.secret, { eventId, type: 'inventory-reduce', payload, source: LINK_SITE });
    } catch (e) {
      lastErr = e;
      /* 相手がエラーを返した（在庫不足・連携無効等）場合は変更されていないことが確定。
         接続自体の失敗だけ、同じイベントIDで1回確認する（二重減算は冪等で防ぐ） */
      if (/在庫|連携|不正|見つかりません|トークン/.test(String(e && e.message || ''))) break;
    }
  }
  if (!r) {
    const msg = String(lastErr && lastErr.message || '接続できませんでした').slice(0, 300);
    req.adminLogNote = '連携在庫減算に失敗「' + (row.name || linkKey) + '」-' + qty + '点：' + msg;
    L.lastError = msg; saveDB();
    return send(res, 502, { ok: false, error: '在庫を減らせませんでした：' + msg, link: linkAdminView() });
  }
  if (r.duplicate) {
    /* 1回目で適用済みだった場合。正確な残数は販売側からの在庫状況（stock-update）で届くため、
       ここではミラーを推測で書き換えず、再取得を促す */
    req.adminLogNote = '連携在庫減算「' + (row.name || linkKey) + '」-' + qty + '点（適用済みを確認）';
    L.lastSyncAt = new Date().toISOString(); L.lastError = ''; saveDB();
    return send(res, 200, { ok: true, duplicate: true, reduced: qty, link: linkAdminView() });
  }
  row.stock = Math.max(0, Math.floor(Number(r.stock) || 0));
  row.updatedAt = new Date().toISOString();
  req.adminLogNote = '連携在庫減算「' + (row.name || linkKey) + '」' + r.before + '点→' + r.stock + '点（-' + qty + '）';
  L.lastSyncAt = new Date().toISOString(); L.lastError = '';
  saveDB();
  send(res, 200, { ok: true, before: r.before, reduced: qty, stock: r.stock, link: linkAdminView() });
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
        const fname = `rank-icon-${t.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${dl.ext}`;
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
function linkInventoryPayload(app, x, qtyOverride) {
  const item = (app.items || [])[x.itemIndex] || {};
  const card = item.cardId ? db.cards.find((c) => c.id === item.cardId) : null;
  return {
    linkKey: linkKeyForLine(app, x),
    name: x.name || item.name || '',
    kind: item.kind || 'raw', kindLabel: kindDef(item.kind || 'raw').label,
    grade: x.grade || '', qty: qtyOverride != null ? qtyOverride : assessBuyQty(x),
    assessedPrice: Math.max(0, Math.floor(Number(x.price) || 0)),
    barcode: card ? (card.barcodeNumber || '') : '',
    shelfName: x.shelfName || '', shelfCategory: x.shelfCategory || '', // 棚割当（保管場所。販売側で反映）
    shelfBarcode: shelfBarcodeOfId(x.shelfId), // §277 棚バーコードは両サイトで同じ番号にする
    applicationNumber: app.number,
    // 画像（カード画像・査定写真）は意図的に含めない。販売側で店舗が設定する
  };
}
function linkApplicationPaid(app) {
  try {
    if (!app || app.status !== '支払い完了') return;
    (app.assessmentItems || []).forEach((x, idx) => {
      if (assessBuyQty(x) <= 0) return;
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
      if (assessBuyQty(x) <= 0) return;
      enqueueLinkEvent('inventory-reversal', { linkKey: linkKeyForLine(app, x), qty: assessBuyQty(x), applicationNumber: app.number },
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
    ok: true, maintenance: maintenanceState(),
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
  const m = { id: uid(), memberNumber: nextMemberNumber(), name: profile.name, nickname: profile.nickname || '', rankingOptOut: false, email: profile.email, phone: profile.phone, address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '', bank: profile.bank || '', occupation: profile.occupation || '', birthDate: profile.birthDate || '', bankDetail: profile.bankDetail || defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '', rankCarryCount: 0, rankCarryAmount: 0, passHash: profile.passHash, createdAt: new Date().toISOString(), agreedAt: profile.agreedAt || new Date().toISOString(), emailVerifiedAt: emailVerifiedAt || null };
  applyAddressInput(m, profile);
  db.members.push(m); saveDB();
  emailMemberRegistered(m); // 登録完了メール（認証コード確認後・認証なし登録の両方。相手サイト自動作成では通らない）
  linkEnqueueMemberUpsert(m, 'register'); // 会員統合：相手サイトにも同じ会員を作成／更新する
  return m;
}
route('POST', '/api/member/register', async (req, res) => {
  const b = await readBody(req);
  if (!b.name || !b.email || !b.phone || !b.password || String(b.password).length < 8) return send(res, 400, { ok: false, error: '名前・メール・電話・8文字以上のパスワードが必要です' });
  // 利用規約・プライバシーポリシーへの同意は必須（クライアント側のチェックだけに頼らずサーバーでも検証する）
  if (b.agreed !== true) return send(res, 400, { ok: false, error: '利用規約とプライバシーポリシーへの同意が必要です' });
  const email = String(b.email).trim();
  if (memberEmailTaken(email)) return send(res, 400, { ok: false, error: 'そのメールアドレスは登録済みです' });
  // ニックネームは任意（ランキング等の表示名。未設定なら氏名マスク表示）
  const nick = validateNickname(b.nickname);
  if (nick.error) return send(res, 400, { ok: false, error: nick.error });
  // 職業・生年月日（§158）は登録時は任意（買取申込時に必須）。入力があれば検証する
  const ledger = parseLedgerInfo(b, false);
  if (ledger.error) return send(res, 400, { ok: false, error: ledger.error });
  const regBank = validateOptionalBankDetail(b.bankDetail);
  if (regBank.error) return send(res, 400, { ok: false, error: regBank.error });
  // 住所・振込先は登録時は任意（買取申込時に必須。登録後マイページから登録・変更できる）。
  // パスワードは仮登録の時点ですぐハッシュ化し、平文は保持・送信・記録しない
  const profile = {
    name: String(b.name).trim().slice(0, 100), nickname: nick.value || '', email, phone: String(b.phone).trim().slice(0, 30),
    address: typeof b.address === 'string' ? b.address.trim() : '',
    ...addressDetailOf(b),
    bank: composeBank(regBank.value) || (typeof b.bank === 'string' ? b.bank.trim() : ''),
    bankDetail: regBank.value,
    occupation: ledger.occupation, birthDate: ledger.birthDate,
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
  /* 全項目を先に検証してから反映する（セキュリティ点検：途中でエラーになると
     先に書き換えた項目だけが残り、次の保存で確定してしまうため） */
  let newName, newPhone, newLedger = null;
  if (b.name !== undefined) {
    newName = String(b.name).trim().slice(0, 100);
    if (!newName) return send(res, 400, { ok: false, error: '氏名は必須です' });
  }
  if (b.phone !== undefined) {
    newPhone = String(b.phone).trim().slice(0, 30);
    if (!newPhone) return send(res, 400, { ok: false, error: '電話番号は必須です' });
  }
  // 職業・生年月日（§158）：送られたら検証して保存する（空欄に戻すことも可。
  // 空欄のままでは買取申込・店頭受付に進めない）
  if (b.occupation !== undefined || b.birthDate !== undefined) {
    newLedger = parseLedgerInfo({
      occupation: b.occupation !== undefined ? b.occupation : m.occupation,
      birthDate: b.birthDate !== undefined ? b.birthDate : m.birthDate,
    }, false);
    if (newLedger.error) return send(res, 400, { ok: false, error: newLedger.error });
  }
  let newBankDetail = null;
  if (b.bankDetail !== undefined) {
    const parsedBd = validateOptionalBankDetail(b.bankDetail);
    if (parsedBd.error) return send(res, 400, { ok: false, error: parsedBd.error });
    newBankDetail = parsedBd.value;
  }
  if (nick.value !== undefined) m.nickname = nick.value;
  if (b.rankingOptOut !== undefined) m.rankingOptOut = b.rankingOptOut;
  if (newName !== undefined) m.name = newName;
  if (newPhone !== undefined) m.phone = newPhone;
  if (newLedger) { m.occupation = newLedger.occupation; m.birthDate = newLedger.birthDate; }
  if (b.address !== undefined || ADDRESS_FIELDS.some((k) => b[k] !== undefined)) applyAddressInput(m, b);
  // 項目別の口座情報が送られたらそちらを正とし、従来の bank 文字列も合成して同期する
  if (newBankDetail !== null) {
    m.bankDetail = newBankDetail;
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
  const parsedId = parseImageData(b.data, 10 * 1024 * 1024);
  if (!parsedId) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です（10MBまで）' });
  const fname = `id-${m.id}-${crypto.randomBytes(16).toString('hex')}.${parsedId.ext}`;
  // 旧画像がある場合は削除して差し替える（確認待ちの再提出・確認済みからの再提出のどちらでも）
  deleteIdImage(m);
  fs.writeFileSync(path.join(ID_DOC_DIR, fname), parsedId.buf);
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
    a.customer = { name: WITHDRAWN_NAME, phone: '', email: '', address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '', bank: '', note: '', occupation: '', birthDate: '' };
    if (a.signature) { deleteUploadFile(a.signature); a.signature = null; }
    a.invoiceIssuer = null; a.invoiceRegNumber = ''; // 適格事業者の登録番号も個人情報として消す（§144）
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
  m.phone = ''; m.address = ''; m.bank = ''; m.occupation = ''; m.birthDate = ''; // 職業・生年月日も退会で消す（§158）
  for (const k of ADDRESS_FIELDS) m[k] = '';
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
  if (authRateLimited(req, res, 'member-login', String(b.email || '').trim().toLowerCase())) return;
  const m = db.members.find((x) => x.email === b.email && !x.withdrawn);
  if (!m || !verifyPassword(b.password || '', m.passHash)) {
    authFailRecord(req, 'member-login', String(b.email || '').trim().toLowerCase());
    return send(res, 401, { ok: false, error: 'メールアドレスまたはパスワードが違います' });
  }
  authFailClear(req, 'member-login', String(b.email || '').trim().toLowerCase());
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

/* §177 クーポンが無いお客様には入口・欄を出さないための表示可否。
   アプリ配信で使えるもの、または紙・画像で配布中（有効期間内・停止中でない・
   使用上限に達していない）のものがあるときだけ true。ログイン中は対象ランク・
   1人回数も本人基準で判定し、未ログインはログイン後に使える可能性で判定する。
   バーコード・クーポン名は返さない */
function couponAvailabilityFor(member) {
  ensureCoupons();
  const todayJst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const tiers = rankTiersView();
  const level = member ? tiers.findIndex((t) => t.id === rankFor(member.id).tier.id) : -1;
  const potentiallyUsable = (c, channel) => {
    if (c.active === false) return false;
    if (c.startsAt && todayJst < c.startsAt) return false;
    if (c.expiresAt && todayJst > c.expiresAt) return false;
    if (channel && c.channels && c.channels !== 'both' && c.channels !== channel) return false;
    if (c.usageLimitTotal > 0 && couponUsageCount(c.id) >= c.usageLimitTotal) return false;
    if (member) {
      if (c.audience === 'rankMin' || c.audience === 'rankOnly') {
        const needIdx = tiers.findIndex((t) => t.id === c.rankTierId);
        if (c.audience === 'rankMin' && needIdx >= 0 && level < needIdx) return false;
        if (c.audience === 'rankOnly' && level !== needIdx) return false;
      }
      if (c.usageLimitPerMember > 0 && couponUsageCount(c.id, member.id) >= c.usageLimitPerMember) return false;
    }
    return true;
  };
  const summarize = (channel) => {
    const app = db.coupons.filter((c) => c.distribution === 'app' && potentiallyUsable(c, channel));
    const paper = db.coupons.filter((c) => c.distribution !== 'app' && potentiallyUsable(c, channel));
    return { hasCoupon: app.length > 0 || paper.length > 0,
      appUsableCount: member ? app.length : 0, paperActive: paper.length > 0 };
  };
  return { ...summarize(null), channels: { store: summarize('store'), online: summarize('online') } };
}
route('GET', '/api/coupons/availability', async (req, res) => {
  const s = getSession(req, 'member');
  const m = s ? db.members.find((x) => x.id === s.ownerId && !x.withdrawn) : null;
  send(res, 200, { ok: true, ...couponAvailabilityFor(m || null) });
});

/* アプリ配信クーポン（§163）：マイページに出るのは distribution='app' のものだけ（紙・画像と排他） */
route('GET', '/api/member/coupons', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  ensureCoupons();
  const todayJst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const tiers = rankTiersView();
  const level = tiers.findIndex((t) => t.id === rankFor(m.id).tier.id);
  const list = db.coupons.filter((c) => c.distribution === 'app').map((c) => {
    let reason = '';
    if (c.active === false) reason = '現在使えません（停止中）';
    else if (c.startsAt && todayJst < c.startsAt) reason = c.startsAt + ' から使えます';
    else if (c.expiresAt && todayJst > c.expiresAt) reason = '期限切れです（' + c.expiresAt + ' まで）';
    else if (c.audience === 'rankMin' || c.audience === 'rankOnly') {
      const needIdx = tiers.findIndex((t) => t.id === c.rankTierId);
      if (c.audience === 'rankMin' && needIdx >= 0 && level < needIdx) reason = '対象ランクではありません';
      if (c.audience === 'rankOnly' && level !== needIdx) reason = '対象ランクではありません';
    }
    const mine = couponUsageCount(c.id, m.id);
    if (!reason && c.usageLimitTotal > 0 && couponUsageCount(c.id) >= c.usageLimitTotal) reason = '使用上限に達しています';
    if (!reason && c.usageLimitPerMember > 0 && mine >= c.usageLimitPerMember) reason = 'お一人様の使用上限に達しています';
    return { id: c.id, barcode: c.barcode, name: c.name, discountLabel: couponUpliftLabel(c),
      audienceLabel: couponAudienceLabel(c), targetLabel: couponTargetLabel(c),
      minSubtotal: c.minSubtotal || 0, startsAt: c.startsAt || '', expiresAt: c.expiresAt || '',
      channels: c.channels || 'both', myUsedCount: mine,
      remainingPerMember: c.usageLimitPerMember > 0 ? Math.max(0, c.usageLimitPerMember - mine) : null,
      usable: !reason, reason };
  }).filter((c) => c.reason !== '対象ランクではありません');
  send(res, 200, { ok: true, coupons: list });
});
route('GET', '/api/member/me', async (req, res) => {
  const s = getSession(req, 'member');
  if (!s) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  const m = db.members.find((x) => x.id === s.ownerId);
  if (!m || m.withdrawn) return send(res, 401, { ok: false, error: 'ログインが必要です' });
  // 申込履歴は終了したものも含め全件を時系列（新しい順）で返す。件数制限・自動削除はしない
  // 振込写真は管理側の記録用なのでお客様側には含めない（状態と完了日時のみ返す）
  const queue = storeAssessmentQueue(); /* 査定待ちの待ち順（§105。本人の分だけ付ける） */
  const apps = db.applications.filter((a) => a.memberId === m.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => {
      const c = { ...customerApplicationView(a), ...customerQueueInfo(a, queue) };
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

/* クーポンの事前確認（会員用）：バーコード番号で使えるか・アップ内容を返す。
   ここでは使用回数を消費しない（確定は申込・店頭適用時） */
route('POST', '/api/coupons/preview', async (req, res) => {
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  /* クーポン番号は連番のため、会員による番号の総当たり確認を止める */
  if (authRateLimited(req, res, 'coupon-preview', m.id)) return;
  const cpn = findCouponByBarcode(b.couponBarcode || '');
  if (!cpn) { authFailRecord(req, 'coupon-preview', m.id); return send(res, 400, { ok: false, error: 'このクーポンバーコードは見つかりませんでした。番号をご確認ください' }); }
  const channel = b.method === 'store' ? 'store' : 'online';
  const err = couponAttachError(cpn, { member: m, channel });
  if (err) return send(res, 400, { ok: false, error: err });
  send(res, 200, { ok: true, coupon: { barcode: cpn.barcode, name: cpn.name,
    discountLabel: couponUpliftLabel(cpn), audienceLabel: couponAudienceLabel(cpn),
    targetLabel: couponTargetLabel(cpn), minSubtotal: cpn.minSubtotal || 0, expiresAt: cpn.expiresAt || '' } });
});
route('POST', '/api/applications', async (req, res) => {
  // 買取申込は会員ログイン必須
  const m = needMember(req, res);
  if (!m) return;
  const b = await readBody(req);
  // お客様情報は会員情報を土台に、申込フォームの入力で上書きする（スナップショットとして申込に保存）
  const form = b.customer || {};
  const formAddr = { ...addressDetailOf(m) };
  for (const k of ADDRESS_FIELDS) if (form[k] !== undefined && String(form[k]).trim()) formAddr[k] = form[k];
  if (!ADDRESS_FIELDS.some((k) => form[k] !== undefined && String(form[k]).trim()) && form.address) {
    Object.assign(formAddr, parseLegacyAddress(form.address, formAddr));
  }
  b.customer = {
    name: form.name || m.name,
    phone: form.phone || m.phone,
    email: form.email || m.email,
    address: composeAddress(formAddr),
    ...addressDetailOf(formAddr),
    bank: form.bank || m.bank || '',
    bankDetail: (form.bankDetail && Object.values(form.bankDetail).some((v) => String(v || '').trim())) ? form.bankDetail : (m.bankDetail || defaultBankDetail()),
    note: form.note || '',
    // 職業・生年月日（§158）：申込フォームの入力を優先し、無ければ会員情報を使う。
    // どちらも無ければ必須エラーで申込に進めない（既存会員への入力促し）
    occupation: String(form.occupation || '').trim() || m.occupation || '',
    birthDate: String(form.birthDate || '').trim() || m.birthDate || '',
  };
  // 買取申込の必須条件（§121・§171）：郵送は本人確認書類の提出も必須。
  // 店頭は画像提出なしで申し込め、来店時に原本を目視確認する
  const reqErr = buybackRequirementError(m, b.customer, b.method === 'store' ? 'store' : 'mail');
  if (reqErr) return send(res, 400, { ok: false, error: reqErr.error, missing: reqErr.missing, code: 'buyback-requirements' });
   const { app, error} = buildApplication(b, m.id);
if (error) return send(res, 400, { ok: false, error});
emailApplicationReceived(app); // メール通知（申込受付。失敗しても申込は成立する）
  // 申込フォームで住所・振込先がプロフィールと違う内容で送られたら、次回から新しい方で
  // 自動入力されるようプロフィール側も自動更新する
  let profileChanged = false;
  if (app.customer.address && app.customer.address !== (m.address || '')) { applyAddressInput(m, app.customer); profileChanged = true; }
  if (app.customer.bank && app.customer.bank !== (m.bank || '')) {
    m.bank = app.customer.bank;
    if (app.customer.bankDetail && Object.values(app.customer.bankDetail).some((v) => String(v || '').trim())) m.bankDetail = app.customer.bankDetail;
    else if (composeBank(m.bankDetail) !== app.customer.bank) m.bankDetail = defaultBankDetail();
    profileChanged = true;
  }
  // 職業・生年月日も申込フォームの内容でプロフィールを更新する（次回自動入力用。連携には含めない）
  if (app.customer.occupation && app.customer.occupation !== (m.occupation || '')) { m.occupation = app.customer.occupation; profileChanged = true; }
  if (app.customer.birthDate && app.customer.birthDate !== (m.birthDate || '')) { m.birthDate = app.customer.birthDate; profileChanged = true; }
  if (profileChanged) { saveDB(); linkEnqueueMemberUpsert(m, 'profile'); }
  send(res, 200, { ok: true, number: app.number, application: customerApplicationView(app) });
});
route('POST', '/api/lookup', async (req, res) => {
  const b = await readBody(req);
  if (authRateLimited(req, res, 'lookup', String(b.number || ''))) return;
  // 電話番号が空の照会は受け付けない（退会で匿名化された申込が番号だけで引けてしまうのを防ぐ）
  if (!b.number || !String(b.phone || '').trim()) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const app = db.applications.find((a) => a.number === b.number && a.customer.phone === b.phone);
  if (!app) { authFailRecord(req, 'lookup', String(b.number || '')); return send(res, 404, { ok: false, error: '申込が見つかりません' }); }
  authFailClear(req, 'lookup', String(b.number || ''));
  // 状況確認にはサイン画像・振込写真を含めない（サインは本人のマイページと管理画面でのみ、振込写真は管理画面でのみ表示）
  const pub = { ...customerApplicationView(app), ...customerQueueInfo(app) };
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
  if (authRateLimited(req, res, 'lookup', String(b.number || ''))) return;
  if (!b.number || !String(b.phone || '').trim()) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const app = db.applications.find((a) => a.number === b.number && a.customer.phone === b.phone);
  const t = app ? db.inquiries.find((x) => x.id === p.id && x.applicationId === app.id) : null;
  if (!t) { authFailRecord(req, 'lookup', String(b.number || '')); return send(res, 404, { ok: false, error: 'メッセージが見つかりません' }); }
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
  if (app.status !== '査定額提示済み') return send(res, 409, { ok: false, code: 'conflict', error: 'この申込は既に処理されています（状態：' + app.status + '）。画面を更新して確認してください' });
  if (b.action === 'accept') {
    const gate = ledgerGateError(app);
    if (gate) return send(res, 400, { ok: false, code: 'ledger-required', error: gate, missing: ledgerInfoRequired(app) ? ledgerMissingAll(app) : [], taxExcluded: appTaxExcluded(app) });
    // 店頭買取はお客様の画面でサインしない（§103）。確定票（店用）への紙サインのみ。
    // デジタルサインは郵送買取だけ。古い画面から送られてもサーバーで止める
    if (app.method === 'store') return send(res, 400, { ok: false, error: '店頭買取はサイトでサインしません。店頭で確定票（店用）に紙でサインしてください' });
    // 承諾は手書きサインが必須。サイン画像を保存し、承諾日時とともに「成立・振込待ち」へ進める（ここから振込手続き開始）
    const err = applySignatureAccept(app, b.signature);
    if (err) return send(res, 400, { ok: false, error: err });
  } else {
    applyDecline(app);
  }
  saveNow(); // サインが「届いていない」状態を避けるため、応答前にDBへ確実に書く
  /* お客様向け表示で返す（職業・生年月日・振込写真を含めない） */
  const respondView = customerApplicationView(app);
  delete respondView.paymentPhotos;
  send(res, 200, { ok: true, application: respondView });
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
  /* ゲスト送信の連投対策（セキュリティ点検）：同じ電話番号・IPからは
     10分で20件まで（通常のお問い合わせでは届かない回数） */
  if (authRateLimited(req, res, 'inquiry-create', String(b.phone || ''))) return;
  authFailRecord(req, 'inquiry-create', String(b.phone || ''));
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
  if (authRateLimited(req, res, 'inquiry-lookup', String(b.number || ''))) return;
  const t = findInquiryByNumberPhone(b.number, b.phone);
  if (!t) { authFailRecord(req, 'inquiry-lookup', String(b.number || '')); return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません。受付番号と電話番号をご確認ください' }); }
  authFailClear(req, 'inquiry-lookup', String(b.number || ''));
  t.customerUnread = false; saveDB();
  send(res, 200, { ok: true, inquiry: inquiryView(t) });
});
route('POST', '/api/inquiries/lookup/reply', async (req, res) => {
  const b = await readBody(req);
  if (authRateLimited(req, res, 'inquiry-lookup', String(b.number || ''))) return;
  const t = findInquiryByNumberPhone(b.number, b.phone);
  if (!t) { authFailRecord(req, 'inquiry-lookup', String(b.number || '')); return send(res, 404, { ok: false, error: 'お問い合わせが見つかりません' }); }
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
  send(res, 200, { ok: true, passwordSet: !!db.settings.adminPassHash,
    staff: ensureStaffAccounts().filter((x) => x.enabled !== false && !staffRetired(x)).map((x) => ({ id: x.id, name: x.name })) });
});
route('POST', '/api/admin/setup', async (req, res) => {
  if (db.settings.adminPassHash) return send(res, 400, { ok: false, error: 'パスワードは設定済みです' });
  const b = await readBody(req);
  if (!b.password || String(b.password).length < 8) return send(res, 400, { ok: false, error: '8文字以上のパスワードを設定してください' });
  db.settings.adminPassHash = hashPassword(b.password); saveDB();
  checkAdminDeviceLogin(req, { role: 'owner', id: 'owner', name: 'オーナー' }, b.deviceId);
  send(res, 200, { ok: true, token: createSession('admin', 'owner') });
});
route('POST', '/api/admin/login', async (req, res) => {
  const b = await readBody(req);
  const loginId = b.staffId ? 'staff:' + String(b.staffId) : 'owner';
  if (authRateLimited(req, res, 'admin-login', loginId)) return;
  if (b.staffId && maintenanceState().enabled) {
    return send(res, 503, { ok: false, maintenance: true, error: 'メンテナンス中のため、スタッフはログインできません（オーナーのみ）' });
  }
  if (b.staffId) {
    const st = ensureStaffAccounts().find((x) => x.id === b.staffId);
    if (!st || st.enabled === false || staffRetired(st) || !verifyPassword(b.password || '', st.passHash)) {
      authFailRecord(req, 'admin-login', loginId);
      logAdminOperation(st ? { role: 'staff', id: st.id, name: st.name } : null, 'POST', '/api/admin/login', 401, 'スタッフログイン失敗');
      return send(res, 401, { ok: false, error: '名前かパスワードが違います' });
    }
    authFailClear(req, 'admin-login', loginId);
    st.lastLoginAt = new Date().toISOString(); saveDB();
    const actor = { role: 'staff', id: st.id, name: st.name, permissions: staffPermissionsOf(st) };
    const dev = checkAdminDeviceLogin(req, actor, b.deviceId);
    logAdminOperation(actor, 'POST', '/api/admin/login', 200, dev.note);
    return send(res, 200, { ok: true, token: createSession('admin', st.id), actor });
  }
  if (!verifyPassword(b.password || '', db.settings.adminPassHash)) {
    authFailRecord(req, 'admin-login', loginId);
    logAdminOperation({ role: 'owner', id: 'owner', name: 'オーナー' }, 'POST', '/api/admin/login', 401, 'ログイン失敗');
    return send(res, 401, { ok: false, error: 'パスワードが違います' });
  }
  authFailClear(req, 'admin-login', loginId);
  const actor = { role: 'owner', id: 'owner', name: 'オーナー' };
  const dev = checkAdminDeviceLogin(req, actor, b.deviceId);
  logAdminOperation(actor, 'POST', '/api/admin/login', 200, dev.note);
  send(res, 200, { ok: true, token: createSession('admin', 'owner'), actor });
});
/* スタッフ管理（オーナーのみ）：追加・有効/無効・パスワード再設定・操作ログ */
route('GET', '/api/admin/staff', async (req, res) => {
  if (!needOwner(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const logLimit = Math.min(500, Math.max(1, parseInt(q.get('logLimit'), 10) || 100));
  const log = db.adminOperationLog || [];
  send(res, 200, { ok: true, staff: ensureStaffAccounts().map(staffView), log: log.slice(0, logLimit), logTotal: log.length, logLimit,
    deviceAlerts: adminDeviceAlertsView(), knownDevices: adminKnownDevicesView(), deviceNotify: deviceNotifyStatus(), permissionDefs: STAFF_PERMISSIONS, ...staffBarcodeStateView() });
});
/* 新しい端末ログインの未確認通知を確認済みにする／記録済み端末リセット（オーナーのみ、§151） */
route('POST', '/api/admin/device-alerts/read', async (req, res) => {
  if (!needOwner(req, res)) return;
  ensureAdminDevices();
  const now = new Date().toISOString();
  let n = 0;
  for (const a of db.adminDeviceAlerts) if (!a.readAt) { a.readAt = now; n++; }
  req.adminLogNote = '新しい端末ログイン通知を確認（' + n + '件）';
  saveDB();
  send(res, 200, { ok: true, read: n });
});
route('DELETE', '/api/admin/known-devices', async (req, res) => {
  if (!needOwner(req, res)) return;
  ensureAdminDevices();
  const n = db.adminKnownDevices.length;
  db.adminKnownDevices = [];
  req.adminLogNote = '記録済み端末をリセット（' + n + '件）';
  saveDB();
  send(res, 200, { ok: true, cleared: n });
});
route('POST', '/api/admin/staff', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const name = String(b.name || '').trim().slice(0, 30);
  if (!name) return send(res, 400, { ok: false, error: 'スタッフ名を入力してください' });
  if (!b.password || String(b.password).length < 8) return send(res, 400, { ok: false, error: 'パスワードは8文字以上で設定してください' });
  if (ensureStaffAccounts().some((x) => x.name === name)) return send(res, 400, { ok: false, error: '同じ名前のスタッフがいます' });
  const st = { id: uid(), name, passHash: hashPassword(b.password), enabled: true, createdAt: new Date().toISOString(), lastLoginAt: null,
    permissions: Array.isArray(b.permissions) ? staffPermissionsOf({ permissions: b.permissions }) : STAFF_DEFAULT_PERMISSIONS.slice() };
  db.staffAccounts.push(st); saveDB();
  send(res, 200, { ok: true, staff: staffView(st) });
});
route('POST', '/api/admin/staff/:id', async (req, res, p) => {
  if (!needOwner(req, res)) return;
  const st = ensureStaffAccounts().find((x) => x.id === p.id);
  if (!st) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  const b = await readBody(req);
  if (b.enabled !== undefined) {
    st.enabled = b.enabled === true;
    if (!st.enabled) db.sessions = db.sessions.filter((x) => !(x.kind === 'admin' && x.ownerId === st.id));
  }
  if (b.password !== undefined) {
    if (!b.password || String(b.password).length < 8) return send(res, 400, { ok: false, error: 'パスワードは8文字以上で設定してください' });
    st.passHash = hashPassword(b.password);
    db.sessions = db.sessions.filter((x) => !(x.kind === 'admin' && x.ownerId === st.id));
  }
  if (b.name !== undefined) {
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) return send(res, 400, { ok: false, error: 'スタッフ名を入力してください' });
    if (ensureStaffAccounts().some((x) => x.id !== st.id && x.name === name)) return send(res, 400, { ok: false, error: '同じ名前のスタッフがいます' });
    st.name = name;
  }
  if (b.permissions !== undefined) {
    if (!Array.isArray(b.permissions)) return send(res, 400, { ok: false, error: '権限の指定が不正です' });
    st.permissions = staffPermissionsOf({ permissions: b.permissions });
    const labels = STAFF_PERMISSIONS.filter((x) => st.permissions.includes(x.key)).map((x) => x.label);
    req.adminLogNote = 'スタッフ権限変更「' + st.name + '」可：' + (labels.join('、') || 'なし');
  }
  if (b.retirementDate !== undefined || b.retirementPayTiming !== undefined) {
    if (b.retirementDate !== undefined) {
      const rd = b.retirementDate === null ? '' : String(b.retirementDate || '').trim();
      if (rd && !staffValidDateKey(rd)) return send(res, 400, { ok: false, error: '退職日を正しい日付で入力してください' });
      st.retirementDate = rd || null;
    }
    if (b.retirementPayTiming !== undefined) {
      if (!['normal', 'nextDay', 'retirementMonth'].includes(b.retirementPayTiming)) return send(res, 400, { ok: false, error: '退職時の給料支払い時期の指定が不正です' });
      st.retirementPayTiming = b.retirementPayTiming === 'retirementMonth' ? 'nextDay' : b.retirementPayTiming;
    }
    if (staffRetired(st)) db.sessions = db.sessions.filter((x) => !(x.kind === 'admin' && x.ownerId === st.id));
    req.adminLogNote = st.retirementDate
      ? '退職日を設定「' + st.name + '」' + st.retirementDate + '（給料支払い：' + (staffRetirementPayTiming(st) === 'nextDay' ? '退職日の翌日に全て精算して払う' : '通常通り翌月25日') + '）'
      : '退職日を解除「' + st.name + '」';
  }
  saveDB();
  send(res, 200, { ok: true, staff: staffView(st) });
});

/* 店員バーコード（§204）：発行・再発行・無効化はオーナーのみ。
   コードはオーナーにだけ返し、名札・ラベルはいつでも再印刷できる。
   名札・ラベルの印刷は画面側でこのコードを使って行う */
route('POST', '/api/admin/staff/:id/barcode', async (req, res, p) => {
  if (!needOwner(req, res)) return;
  const st = ensureStaffAccounts().find((x) => x.id === p.id);
  if (!st) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  const b = await readBody(req);
  if (b.action === 'disable') {
    st.barcodeCode = null; st.barcodeIssuedAt = null; saveDB();
    req.adminLogNote = '店員バーコード無効化「' + st.name + '」';
    return send(res, 200, { ok: true, staff: staffView(st) });
  }
  if (b.action !== 'issue') return send(res, 400, { ok: false, error: '操作を指定してください' });
  if (st.enabled === false) return send(res, 400, { ok: false, error: '無効になっているスタッフには発行できません。先に有効にしてください' });
  const reissue = !!st.barcodeCode;
  const code = newStaffBarcode();
  st.barcodeCode = code;
  st.barcodeIssuedAt = new Date().toISOString();
  saveDB();
  req.adminLogNote = '店員バーコード' + (reissue ? '再発行' : '発行') + '「' + st.name + '」' + (reissue ? '（前のバーコードは使えなくなります）' : '');
  send(res, 200, { ok: true, code, staff: staffView(st) });
});
route('POST', '/api/admin/owner-barcode', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  if (b.action === 'disable') {
    db.settings.ownerBarcodeCode = null; db.settings.ownerBarcodeIssuedAt = null; saveDB();
    req.adminLogNote = 'オーナーの店員バーコード無効化';
    return send(res, 200, { ok: true, ...staffBarcodeStateView() });
  }
  if (b.action !== 'issue') return send(res, 400, { ok: false, error: '操作を指定してください' });
  const reissue = !!db.settings.ownerBarcodeCode;
  const code = newStaffBarcode();
  db.settings.ownerBarcodeCode = code;
  db.settings.ownerBarcodeIssuedAt = new Date().toISOString();
  saveDB();
  req.adminLogNote = 'オーナーの店員バーコード' + (reissue ? '再発行' : '発行') + (reissue ? '（前のバーコードは使えなくなります）' : '');
  send(res, 200, { ok: true, code, ...staffBarcodeStateView() });
});
route('POST', '/api/admin/staff-barcode/settings', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  if (typeof b.passwordRequired !== 'boolean') return send(res, 400, { ok: false, error: '設定を指定してください' });
  db.settings.staffBarcodePasswordRequired = b.passwordRequired;
  saveDB();
  req.adminLogNote = '店員バーコード切り替えのパスワード入力を' + (b.passwordRequired ? '必須に変更' : '不要に変更');
  send(res, 200, { ok: true, ...staffBarcodeStateView() });
});
/* 店員バーコードで担当を切り替える（§204）。管理ログイン済みの端末でのみ使える。
   未ログインでは管理画面に入れない。切り替えると新しいセッションを発行し、
   前のセッションは無効にする（権限がその人のものに切り替わる）。
   同じ人のバーコードは切り替えなしで担当確認として扱う（レジ担当の記録用） */
route('POST', '/api/admin/staff-barcode/switch', async (req, res) => {
  const current = adminActorOf(req);
  if (!current) {
    logAdminOperation(null, 'POST', '/api/admin/staff-barcode/switch', 401, '店員バーコード切替を拒否（管理ログインなし）');
    return send(res, 401, { ok: false, code: 'admin-login-required', error: '店員バーコードだけでは管理画面に入れません。先に管理ログインしてください' });
  }
  req.adminActor = current;
  const b = await readBody(req);
  const identifier = 'switch:' + current.id;
  if (authRateLimited(req, res, 'staff-barcode-switch', identifier)) return;
  const code = normalizeStaffBarcode(b.code);
  const target = code ? findStaffBarcodeTarget(code) : null;
  if (!target || (target.role === 'staff' && (target.staff.enabled === false || staffRetired(target.staff)))) {
    authFailRecord(req, 'staff-barcode-switch', identifier);
    req.adminLogNote = '店員バーコード切替を拒否（使えないバーコード）';
    return send(res, 403, { ok: false, code: 'staff-barcode-unusable', error: 'この店員バーコードは使えません（無効化・再発行・削除済みの可能性があります）' });
  }
  if (maintenanceState().enabled && target.role === 'staff') {
    req.adminLogNote = '店員バーコード切替を拒否（メンテナンス中）';
    return send(res, 503, { ok: false, error: 'メンテナンス停止中はスタッフへ切り替えできません。解除はオーナーが行います' });
  }
  if (staffBarcodePasswordRequired()) {
    if (!b.password) {
      return send(res, 401, { ok: false, code: 'staff-barcode-password-required', targetName: target.name, error: '「' + target.name + '」のパスワードを入力してください' });
    }
    if (!verifyPassword(b.password, target.passHash || DUMMY_PASS_HASH) || !target.passHash) {
      authFailRecord(req, 'staff-barcode-switch', identifier);
      req.adminLogNote = '店員バーコード切替を拒否（パスワード不一致・「' + target.name + '」）';
      return send(res, 401, { ok: false, code: 'staff-barcode-password-invalid', targetName: target.name, error: 'パスワードが違います' });
    }
  }
  authFailClear(req, 'staff-barcode-switch', identifier);
  const actor = target.role === 'owner'
    ? { role: 'owner', id: 'owner', name: 'オーナー' }
    : { role: 'staff', id: target.id, name: target.name, permissions: staffPermissionsOf(target.staff) };
  const same = current.role === actor.role && current.id === actor.id;
  let token = null;
  let sessionTokenHash = '';
  if (same) {
    const session = getSession(req, 'admin');
    sessionTokenHash = session ? session.tokenHash : '';
    req.adminLogNote = '店員バーコード確認「' + actor.name + '」（同じ担当）';
  } else {
    const old = getSession(req, 'admin');
    token = createSession('admin', actor.role === 'owner' ? 'owner' : actor.id);
    sessionTokenHash = sha256(token);
    if (old) db.sessions = db.sessions.filter((x) => x.tokenHash !== old.tokenHash);
    saveDB();
    req.adminLogNote = '担当切替「' + current.name + '」→「' + actor.name + '」（店員バーコード）';
  }
  send(res, 200, {
    ok: true, token, actor, previousActor: current, switched: !same,
    handlerToken: issueStaffBarcodeHandlerToken(actor, sessionTokenHash),
  });
});

/* メンテナンス停止・解除と緊急の強制ログアウト（オーナーのみ、§162） */
route('GET', '/api/admin/maintenance', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, maintenance: maintenanceState() });
});
route('POST', '/api/admin/maintenance', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const wasEnabled = maintenanceState().enabled;
  const st = setMaintenance(b.enabled === true, b.message, b.title);
  req.adminLogNote = st.enabled
    ? (wasEnabled ? '緊急停止の文言を更新（' : 'サイトを緊急停止（') + st.title + '：' + st.message.slice(0, 40) + '）'
    : '緊急停止を解除';
  send(res, 200, { ok: true, maintenance: st });
});
route('POST', '/api/admin/security/force-logout', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const target = ['staff', 'members', 'all'].includes(b.target) ? b.target : null;
  if (!target) return send(res, 400, { ok: false, error: '対象を指定してください' });
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => {
    if ((target === 'staff' || target === 'all') && s.kind === 'admin' && s.ownerId && s.ownerId !== 'owner' && s.ownerId !== 'admin') return false;
    if ((target === 'members' || target === 'all') && (s.kind === 'member' || s.kind === 'member-pending')) return false;
    return true;
  });
  const n = before - db.sessions.length;
  req.adminLogNote = '強制ログアウト（' + (target === 'staff' ? '全スタッフ' : target === 'members' ? '全会員' : 'スタッフ＋会員') + '・' + n + 'セッション）';
  saveDB();
  send(res, 200, { ok: true, target, cleared: n });
});
/* スタッフ削除（オーナーのみ、§150）：辞めたスタッフ用。アカウントとセッションは即無効になるが、
   操作ログ（adminOperationLog）は消さず、名前もログに残る。無効化は従来どおり別に残す */
route('DELETE', '/api/admin/staff/:id', async (req, res, p) => {
  if (!needOwner(req, res)) return;
  const st = ensureStaffAccounts().find((x) => x.id === p.id);
  if (!st) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  db.staffAccounts = db.staffAccounts.filter((x) => x.id !== st.id);
  if (db.settings && Array.isArray(db.settings.priceAnswerStaffIds)) db.settings.priceAnswerStaffIds = db.settings.priceAnswerStaffIds.filter((id) => id !== st.id); /* §275 */
  ensureAdminDevices(); db.adminKnownDevices = db.adminKnownDevices.filter((d) => d.actorKey !== st.id);
  db.sessions = db.sessions.filter((x) => !(x.kind === 'admin' && x.ownerId === st.id));
  req.adminLogNote = 'スタッフ削除「' + st.name + '」（操作ログは保持）';
  saveDB();
  send(res, 200, { ok: true, deleted: { id: st.id, name: st.name } });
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
  if (!b.newPassword || String(b.newPassword).length < 8) return send(res, 400, { ok: false, error: '新しいパスワードは8文字以上で設定してください' });
  db.settings.adminPassHash = hashPassword(b.newPassword);
  /* パスワード変更時は現在のセッション以外を無効化する（漏れたトークン対策） */
  const curAuth = String(req.headers.authorization || '');
  const curHash = curAuth.startsWith('Bearer ') ? sha256(curAuth.slice(7)) : '';
  db.sessions = db.sessions.filter((x) => x.kind !== 'admin' || x.tokenHash === curHash);
  saveDB();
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
  db.settings.adminPassHash = null; db.settings.ownerBarcodeCode = null; db.settings.ownerBarcodeIssuedAt = null; db.settings.staffBarcodePasswordRequired = false; db.staffAccounts = []; if (db.settings) db.settings.maintenance = { enabled: false, message: '', since: null }; db.adminOperationLog = []; db.adminKnownDevices = []; db.adminDeviceAlerts = [];
  // 2段階認証設定と管理用メールアドレスも初期化する（買い手が一から設定できるように）
  db.settings.mailAuthEnabled = false;
  db.settings.adminEmail = '';
  db.mailCodes = [];
  deleteUploadFile(db.settings.shopIcon); db.settings.shopIcon = ''; deleteUploadFile(db.settings.shopIconSquare); db.settings.shopIconSquare = ''; deleteUploadFile(db.settings.shopIconSquareAdmin); db.settings.shopIconSquareAdmin = '';
  db.settings.shopName = 'カードショップ'; db.settings.quickSheetShopName = true;
  db.settings.address = ''; db.settings.hours = ''; db.settings.permitNumber = ''; db.settings.shippingAddress = ''; db.settings.invoiceNumber = '';
  db.settings.salesLabelSameKindEnabled = false; // §274 販売バーコードも初期値（1種類1枚だけ）に戻す
  db.internalPrices = []; db.priceAsks = []; db.settings.priceAnswerStaffIds = []; // §275 店内価格・価格の依頼も次の所有者に残さない
  db.settings.guaranteePrices = guaranteePricesOf(null); db.settings.autoPriceSettings = autoPriceSettingsOf(null); // §276 保証・自動価格も初期値に戻す
  db.settings.taxMode = 'incl'; // 価格表示もデフォルト（消費税込み）に戻す
  db.settings.headerDisplay = 'logo'; // ヘッダー表示も初期値（ロゴのみ）に戻す（複製用リセットでは設定として残す）
  db.settings.rankingEnabled = true; // ランキング表示も初期値（表示する）に戻す。会員のニックネーム・非表示設定は会員データと一緒に扱う（全消去で消え、データ保持では残る）
  // CloudPRNTのトークン・印刷ジョブも必ず消去する（データ保持／全消去のどちらのモードでも。
  // 譲渡先が旧URLでプリンター接続できたり、旧ジョブ（お客様情報入り明細）が印刷されたりしないように）
  resetCloudPrnt();
  db.cashEntries = []; // レジ現金の記録も次の所有者に残さない
  db.shelves = []; db.shelfStockItems = []; db.settings.shelfBarcodeSeq = 0; db.payroll = { rates: {}, shifts: [], paidMonths: {}, staffRoles: {}, holidays: { added: [], removed: [] }, nightPremium: { enabled: false, percent: 25 } }; db.shiftSchedule = []; // 棚・給料・シフト記録も次の所有者に残さない
  for (const a of db.applications) for (const x of a.assessmentItems || []) { delete x.shelfId; delete x.shelfName; delete x.shelfCategory; delete x.salesLabelPrintedQty; delete x.salesLabelPrintedAt; }
  db.settings.cashRegister = { denominationPromptOnCashBuyback: false }; // 金種入力も初期値（OFF）に戻す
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
    db.settings.appSeq = 0; db.settings.inquirySeq = 0; db.settings.memberSeq = 0; db.settings.cardBarcodeSeq = 0; db.settings.couponBarcodeSeq = 0; db.coupons = []; db.couponUsages = [];
    db.settings.storeTicketDaily = { date: '', seq: 0 }; // 番号札の日次連番も最初に戻す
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
  db.settings.salesLabelSameKindEnabled = db.settings.salesLabelSameKindEnabled === true; // §274 型になる設定として残す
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
  db.settings.adminPassHash = null; db.settings.ownerBarcodeCode = null; db.settings.ownerBarcodeIssuedAt = null; db.settings.staffBarcodePasswordRequired = false; db.staffAccounts = []; if (db.settings) db.settings.maintenance = { enabled: false, message: '', since: null }; db.adminOperationLog = []; db.adminKnownDevices = []; db.adminDeviceAlerts = []; // 次に管理画面を開いた方が新規設定する（譲渡用リセットと同じ）
  db.settings.mailAuthEnabled = false;
  db.settings.adminEmail = '';
  db.mailCodes = [];
  deleteUploadFile(db.settings.shopIcon); db.settings.shopIcon = ''; deleteUploadFile(db.settings.shopIconSquare); db.settings.shopIconSquare = ''; deleteUploadFile(db.settings.shopIconSquareAdmin); db.settings.shopIconSquareAdmin = '';
  db.settings.shopName = 'カードショップ'; db.settings.quickSheetShopName = true;
  db.settings.address = ''; db.settings.hours = ''; db.settings.permitNumber = ''; db.settings.shippingAddress = ''; db.settings.invoiceNumber = '';
  resetCloudPrnt(); // CloudPRNT登録・トークン・印刷ジョブ・連番を初期化
  db.emailLog = []; emailQueue.length = 0;
  db.linkOutbox = []; db.linkInboxIds = []; db.linkSentIds = [];
  db.linkActivity = []; db.linkStockMirror = []; db.linkSsoTokens = [];
  // ---- 個人・取引データの消去 ----
  db.cards = []; db.applications = []; db.inquiries = []; db.notices = [];
  db.cashEntries = []; // レジ現金の記録は店舗固有のため消去（金種入力のON/OFF設定は型として残す）
  db.shelves = []; db.shelfStockItems = []; db.settings.shelfBarcodeSeq = 0; db.payroll = { rates: {}, shifts: [], paidMonths: {}, staffRoles: {}, holidays: { added: [], removed: [] }, nightPremium: { enabled: false, percent: 25 } }; db.shiftSchedule = []; // 棚・給料・シフト記録も店舗固有のため消去（申込も消えるので割当も一緒に消える）
  db.internalPrices = []; db.priceAsks = []; db.settings.priceAnswerStaffIds = []; // §275 店内価格は店舗固有のため複製先へ残さない
  db.labelHistory = []; // ラベル印刷履歴（カード側の印刷記録もカード消去で消える）
  db.pendingRegistrations = [];
  db.sessions = []; // 管理・会員とも全セッション無効化
  db.settings.appSeq = 0; db.settings.inquirySeq = 0; db.settings.cardBarcodeSeq = 0; db.settings.couponBarcodeSeq = 0; db.coupons = []; db.couponUsages = [];
  db.settings.storeTicketDaily = { date: '', seq: 0 }; // 番号札の日次連番も最初に戻す
  // ---- 会員 ----
  let membersKept = 0;
  if (inheritMembers) {
    const carryover = [];
    db.members = db.members.map((m) => {
      if (m.withdrawn) {
        // 退会済みは退会済みのまま（個人情報は持たせない。会員番号だけ廃番として残す）
        return {
          id: m.id, memberNumber: m.memberNumber || '', name: WITHDRAWN_NAME, nickname: '', rankingOptOut: false,
          email: `withdrawn-${m.id}@withdrawn.invalid`, phone: '', address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '', bank: '',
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
        rankingOptOut: !!m.rankingOptOut, email: m.email || '', phone: m.phone || '', address: m.address || '', ...addressDetailOf(m),
        bank: '', bankDetail: defaultBankDetail(), idVerify: defaultIdVerify(), idImage: '',
        occupation: '', birthDate: '', // 職業・生年月日は引き継がない（§158・身分証/口座と同じ）
        rankCarryCount: carry.count, rankCarryAmount: carry.amount, // ランク維持のための繰り越し実績
        passHash: m.passHash || null, createdAt: m.createdAt || now, agreedAt: m.agreedAt || m.createdAt || now,
        emailVerifiedAt: m.emailVerifiedAt || null, mailAuthEnabled: false,
      };
      // 住所分割も引き継ぐ（本人確認画像は消えるため、複製後は再提出が必要）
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
    { key: 'cashEntries', label: 'レジ現金の記録', note: '買取支払い・補充・引き出しの金種記録を消します（残高は0に戻ります。設定は残ります）', count: (db.cashEntries || []).length },
    { key: 'internalPrices', label: '店内価格・価格の依頼', note: '表に出ない店内価格と、価格を聞く依頼を消します（答えられるスタッフの設定は残ります）', count: (db.internalPrices || []).length + (db.priceAsks || []).length },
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
  const order = ['labelHistory', 'recordPrintHistory', 'cardsInactive', 'cardsAll', 'applicationsFinished', 'applicationsAll', 'idImages', 'messages', 'notices', 'emailLog', 'cashEntries', 'internalPrices', 'members'];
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
    } else if (key === 'cashEntries') {
      deleted[key] = (db.cashEntries || []).length;
      db.cashEntries = [];
    } else if (key === 'internalPrices') {
      deleted[key] = (db.internalPrices || []).length + (db.priceAsks || []).length;
      db.internalPrices = []; db.priceAsks = [];
    } else if (key === 'members') {
      /* 退会処理と同じ匿名化を、残る申込・メッセージへ適用してから会員を消す。
         セッション・仮登録・本人確認画像・口座情報・ポイント台帳も一緒に消す */
      const memberIds = new Set(db.members.map((m) => m.id));
      const emails = new Set(db.members.map((m) => linkEmailKey(m.email)).filter(Boolean));
      const urls = [];
      for (const a of db.applications) {
        if (!memberIds.has(a.memberId)) continue;
        a.customer = { name: WITHDRAWN_NAME, phone: '', email: '', address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '', bank: '', note: '', occupation: '', birthDate: '' };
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
/* ---- 棚管理（買取在庫の保管場所）§220・§277 ----
   棚ごとに専用区分（PSA／素体／パック／BOX／未開封／サプライ／その他＋自由入力）と
   棚バーコード（SHELF-000001…。販売サイトの棚バーコードと同形式で、連携時は
   同じ番号を共有する）を持つ。棚バーコードを読み取るとその棚の中身（在庫）が開き、
   棚未定・他の棚の物を選択して入れる／移動する、手入力で買い取った値段などを
   入れて追加する、まとめて棚移動する、ができる。
   支払い完了した申込の明細ごとに棚を割り当て、割当は明細に shelfId/shelfName/
   shelfCategory を保存する（棚を削除しても明細側の棚名は残る）。
   手入力在庫（db.shelfStockItems）はサイト外で買い取った物等を棚へ直接入れる分で、
   在庫連携が有効なら販売側在庫へも入る（同じ品名・種類・状態は同じ商品にまとまる）。
   閲覧・作成・編集・割当・手入力は受付・査定か確定・支払いのどちらかの権限がある
   スタッフとオーナー。棚の削除はオーナーのみ（staffForbidden 側でも止める）。
   公開API・お客様画面・overview には出さない */
const SHELF_CATEGORIES = ['PSA', '素体', 'パック', 'BOX', '未開封', 'サプライ', 'その他']; /* §276 */
function ensureShelves() { if (!Array.isArray(db.shelves)) db.shelves = []; return db.shelves; }
function ensureShelfStockItems() { if (!Array.isArray(db.shelfStockItems)) db.shelfStockItems = []; return db.shelfStockItems; }
/* §277 棚バーコード。販売サイトと同じ SHELF-000001 形式 */
function parseShelfBarcode(code) {
  const m = String(code == null ? '' : code).trim().toUpperCase().replace(/[\s-]/g, '').match(/^SHELF(\d+)$/);
  if (!m) return null;
  const seq = parseInt(m[1], 10);
  return Number.isInteger(seq) && seq > 0 ? seq : null;
}
function formatShelfBarcode(code) {
  const seq = parseShelfBarcode(code);
  return seq ? 'SHELF-' + String(seq).padStart(6, '0') : '';
}
function nextShelfBarcode() {
  if (!Number.isInteger(db.settings.shelfBarcodeSeq) || db.settings.shelfBarcodeSeq < 0) db.settings.shelfBarcodeSeq = 0;
  let num;
  do {
    db.settings.shelfBarcodeSeq += 1;
    num = 'SHELF-' + String(db.settings.shelfBarcodeSeq).padStart(6, '0');
  } while (ensureShelves().some((x) => x.barcode === num));
  return num;
}
function ensureShelfBarcodes() {
  let changed = false;
  for (const sh of ensureShelves()) {
    const formatted = formatShelfBarcode(sh.barcode);
    if (!formatted || ensureShelves().some((x) => x !== sh && x.barcode === formatted)) {
      sh.barcode = nextShelfBarcode(); changed = true;
    } else if (sh.barcode !== formatted) { sh.barcode = formatted; changed = true; }
  }
  return changed;
}
function shelfBarcodeOfId(id) {
  const sh = ensureShelves().find((x) => x.id === id);
  return sh ? (sh.barcode || '') : '';
}
function findShelfByBarcode(code) {
  const formatted = formatShelfBarcode(code);
  if (!formatted) return null;
  ensureShelfBarcodes();
  return ensureShelves().find((x) => x.barcode === formatted) || null;
}
function shelfPermOk(actor) { return !!actor && (actor.role === 'owner' || actorHasPerm(actor, 'assess') || actorHasPerm(actor, 'finalize')); }
function needShelfPerm(req, res) {
  const a = adminActorOf(req);
  if (!a) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return null; }
  if (!shelfPermOk(a)) { send(res, 403, { ok: false, error: '棚の操作は受付・査定か確定・支払いの権限が必要です' }); return null; }
  req.adminActor = a; return a;
}
/* 明細の種類→専用区分。kind が無い自由明細は名前の語から推定し、無理なら ''（区分なし） */
function shelfCategoryOfKind(kind, name) {
  if (kind && kind.startsWith('psa')) return 'PSA';
  if (kind === 'raw') return '素体';
  if (kind === 'pack') return 'パック';
  if (kind === 'box') return 'BOX';
  if (kind === 'sealed') return '未開封';
  if (kind === 'supply') return 'サプライ';
  if (kind === 'other') return 'その他';
  /* §291 PSAは【PSA10】等の括弧内・ＰＳＡ１０の書き方でもPSA。デッキはBOX */
  const flat = String(name || '').replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const n = flat.replace(/\[[^\]]*\]/g, ' ').replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/(拡張パック|ハイクラスパック|強化拡張パック|ブースターパック|パック|デッキ|BOX|ボックス)(収録|から|開封|封入)/gi, ' '); /* §286 収録元は種類ではない */
  if (/PSA[\s\-:：/／・]*(10|[1-9])(?!\d)/i.test(flat) && !/(狙い|相当|級|未鑑定|素体)/.test(flat)) return 'PSA';
  if (/(スリーブ|デッキケース|デッキシールド|プレイマット|ストレージボックス|デッキボックス|バインダー|カードファイル|ローダー)/i.test(n)) return 'サプライ'; /* §286 */
  if (/(素体|未鑑定)/.test(n)) return '素体'; /* §286 素体の物はパック・未開封扱いにしない */
  const singleLike = /\d{1,3}\/\d{1,3}/.test(n)
    || /(^|[\s　])(SAR|SR|AR|CHR|CSR|UR|HR|RRR|RR|ACE)([\s　]|$)/.test(n);
  const deckPhrase = /(スタートデッキ|構築済みデッキ|デッキセット|マスターデッキ|バトルマスターデッキ|ストラクチャーデッキ)/i.test(n);
  if ((deckPhrase || (/デッキ/i.test(n) && !singleLike))
    && !/(デッキビルドパック|デッキ改造パック|ボーナスパック)/i.test(n)) return 'BOX'; /* §291 デッキはBOX（未開封と書いてあっても） */
  if (/未開封|シュリンク/.test(n) && !/(シュリンク(なし|無し|無)|未開封(ではない|じゃない))/.test(n)) return '未開封';
  if (/BOX|ボックス/i.test(n)) return 'BOX';
  if (/パック/.test(n) && !/(確定|封入|当たり)/.test(n) && singleLike) return '素体'; /* §286 */
  if (/(スペシャルセット|プレミアムセット|スターターセット|コレクションセット|トレーナーセット|プレミアムカードコレクション)/i.test(n)) return '未開封'; /* §290 セット製品は未開封 */
  if (/パック/i.test(n)) return 'パック';
  return '';
}
function shelfCategoryOfItem(app, x) {
  const item = (app.items || [])[x.itemIndex] || {};
  return shelfCategoryOfKind(item.kind || x.kind || '', x.name || item.name || '');
}
/* 販売側在庫ミラー（連携時）：同じ商品の販売在庫・販売バーコード・販売価格 */
function shelfSalesMirror(linkKey) {
  const row = (db.linkStockMirror || []).find((r) => r.linkKey === linkKey);
  if (!row) return { salesStock: null, salesBarcode: '', salesPrice: null };
  return { salesStock: Math.max(0, Math.floor(Number(row.stock) || 0)),
    salesBarcode: row.barcode || '', salesPrice: row.price == null ? null : Math.max(0, Math.floor(Number(row.price) || 0)) };
}
function shelfItemView(app, x, idx) {
  const item = (app.items || [])[x.itemIndex] || {};
  const kind = item.kind || x.kind || '';
  return {
    source: 'buyback', applicationId: app.id, applicationNumber: app.number, itemIndex: idx,
    name: x.name || item.name || '', kind, kindLabel: kind ? kindDef(kind).label : '',
    grade: x.grade || '', category: shelfCategoryOfItem(app, x),
    qty: assessBuyQty(x), price: Number(x.price) || 0, amount: assessBuyTotal(x),
    note: x.note || '', image: (x.photos || [])[0] || item.image || '',
    paidAt: app.paidAt || null,
    shelfId: x.shelfId || '', shelfName: x.shelfName || '', shelfCategory: x.shelfCategory || '',
    ...shelfSalesMirror(linkKeyForLine(app, x)),
  };
}
/* §277 手入力在庫の連携キー：自由明細と同じ決め方（品名・種類・状態）で、
   同じ種類の商品は販売側で1商品にまとまる */
function shelfStockLinkKey(x) {
  const kind = KIND_KEYS.includes(x.kind) ? x.kind : 'raw';
  return 'free:' + sha256(String(x.name || '') + '|' + kind + '|' + (x.grade || '')).slice(0, 16) + ':' + kind + ':' + (x.grade || '');
}
function shelfStockItemView(x) {
  return {
    source: 'manual', manualId: x.id, applicationId: '', applicationNumber: '手入力', itemIndex: -1,
    name: x.name || '', kind: x.kind || 'raw', kindLabel: kindDef(x.kind || 'raw').label,
    grade: x.grade || '', category: shelfCategoryOfKind(x.kind || 'raw', x.name),
    qty: Math.max(0, Math.floor(Number(x.qty) || 0)),
    price: Math.max(0, Math.floor(Number(x.buyPrice) || 0)),
    amount: Math.max(0, Math.floor(Number(x.buyPrice) || 0)) * Math.max(0, Math.floor(Number(x.qty) || 0)),
    note: x.note || '', image: x.image || '', paidAt: x.createdAt || null,
    shelfId: x.shelfId || '', shelfName: x.shelfName || '', shelfCategory: x.shelfCategory || '',
    ...shelfSalesMirror(shelfStockLinkKey(x)),
  };
}
function shelfCounts() {
  const map = new Map();
  const add = (shelfId, qty) => {
    if (!shelfId || qty <= 0) return;
    const c = map.get(shelfId) || { itemCount: 0, qtyTotal: 0, amountTotal: 0 };
    c.itemCount += 1; c.qtyTotal += qty;
    map.set(shelfId, c);
  };
  for (const app of db.applications) {
    if (app.status !== '支払い完了') continue;
    for (const x of app.assessmentItems || []) {
      add(x.shelfId, assessBuyQty(x));
      if (x.shelfId && assessBuyQty(x) > 0) map.get(x.shelfId).amountTotal += assessBuyTotal(x);
    }
  }
  for (const x of ensureShelfStockItems()) {
    add(x.shelfId, Math.max(0, Math.floor(Number(x.qty) || 0)));
    if (x.shelfId && Number(x.qty) > 0) map.get(x.shelfId).amountTotal += (Number(x.buyPrice) || 0) * (Number(x.qty) || 0);
  }
  return map;
}
function shelfView(sh, counts) {
  const c = (counts || shelfCounts()).get(sh.id) || { itemCount: 0, qtyTotal: 0, amountTotal: 0 };
  return { id: sh.id, name: sh.name || '', barcode: sh.barcode || '', category: sh.category || '', note: sh.note || '',
    itemCount: c.itemCount, qtyTotal: c.qtyTotal, amountTotal: c.amountTotal || 0,
    createdAt: sh.createdAt || '', updatedAt: sh.updatedAt || '' };
}
function shelfListView() {
  ensureShelfBarcodes();
  const counts = shelfCounts();
  return ensureShelves().map((sh) => shelfView(sh, counts));
}
/* 棚の中身・棚未定・他の棚の物（選択して追加／移動の候補）をまとめて集める */
function collectShelfItems() {
  const items = [];
  for (const app of db.applications) {
    if (app.status !== '支払い完了') continue;
    (app.assessmentItems || []).forEach((x, idx) => {
      if (assessBuyQty(x) > 0) items.push(shelfItemView(app, x, idx));
    });
  }
  for (const x of ensureShelfStockItems()) {
    if (Math.floor(Number(x.qty) || 0) > 0) items.push(shelfStockItemView(x));
  }
  return items;
}
function sortShelfItems(items) {
  return items.sort((a, b) => String(b.paidAt || '').localeCompare(String(a.paidAt || ''))
    || String(a.applicationNumber).localeCompare(String(b.applicationNumber)) || a.itemIndex - b.itemIndex);
}
route('GET', '/api/admin/shelves', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  send(res, 200, { ok: true, shelves: shelfListView(), categories: SHELF_CATEGORIES });
});
/* §277 棚バーコード／棚IDでその棚の中身を開く。候補（棚未定＋他の棚の物）も一緒に返す */
route('GET', '/api/admin/shelves/detail', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const code = q.get('code') || '';
  const shelfId = q.get('shelfId') || '';
  ensureShelfBarcodes();
  const sh = code ? findShelfByBarcode(code) : ensureShelves().find((x) => x.id === shelfId);
  if (!sh) {
    return send(res, 404, { ok: false, code: 'shelf-not-found', barcode: formatShelfBarcode(code),
      error: code ? '棚バーコード「' + (formatShelfBarcode(code) || code) + '」の棚は買取サイトに登録されていません'
        : '棚が見つかりません' });
  }
  const all = collectShelfItems();
  const items = sortShelfItems(all.filter((it) => it.shelfId === sh.id));
  const candidates = sortShelfItems(all.filter((it) => it.shelfId !== sh.id))
    .sort((a, b) => (a.shelfId ? 1 : 0) - (b.shelfId ? 1 : 0));
  send(res, 200, { ok: true, shelf: shelfView(sh), shelves: shelfListView(),
    items, candidates: candidates.slice(0, 500), candidateTotal: candidates.length,
    categories: SHELF_CATEGORIES });
});
route('POST', '/api/admin/shelves', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const b = await readBody(req);
  const name = String(b.name || '').trim().slice(0, 50);
  if (!name) return send(res, 400, { ok: false, error: '棚の名前を入力してください' });
  const category = String(b.category || '').trim().slice(0, 30);
  const note = String(b.note || '').trim().slice(0, 200);
  const now = new Date().toISOString();
  ensureShelfBarcodes();
  if (b.id) {
    const sh = ensureShelves().find((x) => x.id === b.id);
    if (!sh) return send(res, 404, { ok: false, error: '棚が見つかりません' });
    sh.name = name; sh.category = category; sh.note = note; sh.updatedAt = now;
    /* 割当済み明細・手入力在庫の棚名・区分も追随させる（削除時は残す仕様と区別する） */
    for (const app of db.applications) for (const x of app.assessmentItems || []) {
      if (x.shelfId === sh.id) { x.shelfName = name; x.shelfCategory = category; }
    }
    for (const x of ensureShelfStockItems()) {
      if (x.shelfId === sh.id) { x.shelfName = name; x.shelfCategory = category; }
    }
    req.adminLogNote = '棚を編集「' + name + '」' + (category ? '（' + category + '専用）' : '');
    saveDB();
    return send(res, 200, { ok: true, shelf: shelfView(sh) });
  }
  /* §277 読み取った棚バーコードで登録する（販売サイトで発行済みのラベルをそのまま使う）。
     同じ名前の棚が既にあれば、その棚のバーコードを読み取った番号に合わせる */
  let barcode = '';
  if (b.barcode) {
    barcode = formatShelfBarcode(b.barcode);
    if (!barcode) return send(res, 400, { ok: false, error: '棚バーコードの形式が正しくありません（例：SHELF-000001）' });
    const used = ensureShelves().find((x) => x.barcode === barcode);
    if (used) return send(res, 409, { ok: false, code: 'shelf-barcode-used', shelf: shelfView(used),
      error: '棚バーコード「' + barcode + '」は棚「' + used.name + '」で使われています' });
  }
  const sameName = ensureShelves().find((x) => x.name === name);
  if (barcode && sameName) {
    const oldBarcode = sameName.barcode;
    sameName.barcode = barcode;
    if (category) sameName.category = category;
    if (note) sameName.note = note;
    sameName.updatedAt = now;
    const seq = parseShelfBarcode(barcode);
    if (seq && db.settings.shelfBarcodeSeq < seq) db.settings.shelfBarcodeSeq = seq;
    req.adminLogNote = '棚バーコードを合わせる「' + name + '」' + oldBarcode + '→' + barcode;
    saveDB();
    return send(res, 200, { ok: true, shelf: shelfView(sameName), adopted: true });
  }
  const sh = { id: uid(), name, barcode: barcode || nextShelfBarcode(), category, note, createdAt: now, updatedAt: now };
  const seq = parseShelfBarcode(sh.barcode);
  if (seq && db.settings.shelfBarcodeSeq < seq) db.settings.shelfBarcodeSeq = seq;
  ensureShelves().push(sh);
  req.adminLogNote = '棚を作成「' + name + '」（' + sh.barcode + '）' + (category ? '（' + category + '専用）' : '');
  saveDB();
  send(res, 200, { ok: true, shelf: shelfView(sh) });
});
route('POST', '/api/admin/shelves/delete', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const sh = ensureShelves().find((x) => x.id === b.id);
  if (!sh) return send(res, 404, { ok: false, error: '棚が見つかりません' });
  const c = shelfCounts().get(sh.id) || { itemCount: 0, qtyTotal: 0 };
  if (c.itemCount > 0 && b.force !== true) {
    return send(res, 409, { ok: false, code: 'shelf-not-empty', itemCount: c.itemCount, qtyTotal: c.qtyTotal,
      error: 'この棚には' + c.itemCount + '件（' + c.qtyTotal + '点）入っています。削除すると明細の棚名は残ったまま、棚未定一覧に戻ります。削除してよいですか？' });
  }
  db.shelves = ensureShelves().filter((x) => x.id !== sh.id);
  /* 明細・手入力在庫側の shelfId は外すが shelfName/shelfCategory は履歴として残す */
  for (const app of db.applications) for (const x of app.assessmentItems || []) {
    if (x.shelfId === sh.id) x.shelfId = '';
  }
  for (const x of ensureShelfStockItems()) {
    if (x.shelfId === sh.id) x.shelfId = '';
  }
  req.adminLogNote = '棚を削除「' + sh.name + '」（' + (sh.barcode || '') + '）' + (c.itemCount ? '（入っていた' + c.itemCount + '件の棚名は明細に保持）' : '');
  saveDB();
  send(res, 200, { ok: true, deleted: { id: sh.id, name: sh.name, barcode: sh.barcode || '' } });
});
/* 棚への割当・棚移動（買取明細／手入力在庫共通）。販売側の保管場所へも反映する */
function assignShelfToPaidItem(app, x, idx, sh) {
  x.shelfId = sh ? sh.id : '';
  x.shelfName = sh ? sh.name : '';
  x.shelfCategory = sh ? (sh.category || '') : '';
  enqueueLinkEvent('inventory-shelf',
    { linkKey: linkKeyForLine(app, x), shelfName: x.shelfName, shelfCategory: x.shelfCategory,
      shelfBarcode: sh ? sh.barcode : '', applicationNumber: app.number });
  return shelfItemView(app, x, idx);
}
function assignShelfToStockItem(item, sh) {
  item.shelfId = sh ? sh.id : '';
  item.shelfName = sh ? sh.name : '';
  item.shelfCategory = sh ? (sh.category || '') : '';
  item.updatedAt = new Date().toISOString();
  enqueueLinkEvent('inventory-shelf',
    { linkKey: shelfStockLinkKey(item), shelfName: item.shelfName, shelfCategory: item.shelfCategory,
      shelfBarcode: sh ? sh.barcode : '', applicationNumber: '手入力' });
  return shelfStockItemView(item);
}
function resolveShelfTarget(b) {
  const shelfId = String((b && b.shelfId) || '').trim();
  if (!shelfId) return { sh: null };
  ensureShelfBarcodes();
  const sh = ensureShelves().find((s2) => s2.id === shelfId);
  return sh ? { sh } : { error: '棚が見つかりません', status: 404 };
}
function resolveShelfItemRef(ref) {
  if (ref && ref.manualId) {
    const item = ensureShelfStockItems().find((x) => x.id === ref.manualId);
    if (!item) return { error: '手入力在庫が見つかりません', status: 404 };
    return { manual: item };
  }
  const app = db.applications.find((a) => a.id === (ref && ref.applicationId));
  if (!app) return { error: '申込が見つかりません', status: 404 };
  const idx = parseInt(ref && ref.itemIndex, 10);
  const x = Number.isInteger(idx) ? (app.assessmentItems || [])[idx] : null;
  if (!x) return { error: '明細が見つかりません', status: 404 };
  if (app.status !== '支払い完了') return { error: '棚に入れられるのは支払い完了した申込の明細だけです', status: 400 };
  if (assessBuyQty(x) <= 0) return { error: '買取していない明細（返却・辞退分）は棚に入れられません', status: 400 };
  return { app, x, idx };
}
route('POST', '/api/admin/shelves/assign', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const b = await readBody(req);
  const target = resolveShelfTarget(b);
  if (target.error) return send(res, target.status, { ok: false, error: target.error });
  const ref = resolveShelfItemRef(b);
  if (ref.error) return send(res, ref.status, { ok: false, error: ref.error });
  const sh = target.sh;
  const item = ref.manual ? assignShelfToStockItem(ref.manual, sh)
    : assignShelfToPaidItem(ref.app, ref.x, ref.idx, sh);
  req.adminLogNote = sh
    ? '棚入れ「' + item.name + '」→「' + sh.name + '」（' + item.applicationNumber + '）'
    : '棚を未定に戻す「' + item.name + '」（' + item.applicationNumber + '）';
  saveDB();
  send(res, 200, { ok: true, item });
});
/* §277 選択した物をまとめて棚へ入れる／棚移動する（棚未定に戻すこともできる） */
route('POST', '/api/admin/shelves/assign-bulk', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const b = await readBody(req);
  const target = resolveShelfTarget(b);
  if (target.error) return send(res, target.status, { ok: false, error: target.error });
  const refs = Array.isArray(b.items) ? b.items : [];
  if (!refs.length) return send(res, 400, { ok: false, error: '移動する物を選んでください' });
  if (refs.length > 200) return send(res, 400, { ok: false, error: '一度に移動できるのは200件までです' });
  const resolved = [];
  for (const ref of refs) {
    const r = resolveShelfItemRef(ref);
    if (r.error) return send(res, r.status, { ok: false, error: r.error });
    resolved.push(r);
  }
  const sh = target.sh;
  const items = resolved.map((r) => r.manual ? assignShelfToStockItem(r.manual, sh)
    : assignShelfToPaidItem(r.app, r.x, r.idx, sh));
  req.adminLogNote = sh
    ? '棚移動 ' + items.length + '件→「' + sh.name + '」'
    : '棚を未定に戻す ' + items.length + '件';
  saveDB();
  send(res, 200, { ok: true, items, moved: items.length });
});
route('GET', '/api/admin/shelves/unassigned', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const items = sortShelfItems(collectShelfItems().filter((it) => !it.shelfId))
    .sort((a, b2) => String(a.paidAt || '').localeCompare(String(b2.paidAt || '')));
  send(res, 200, { ok: true, items });
});
route('GET', '/api/admin/shelves/items', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const shelfId = new URL(req.url, 'http://localhost').searchParams.get('shelfId') || '';
  const items = sortShelfItems(collectShelfItems().filter((it) => shelfId ? it.shelfId === shelfId : !!it.shelfId));
  send(res, 200, { ok: true, items });
});
/* §277 棚へ手入力で追加する在庫（普通に買い取った値段などを入れて追加）。
   サイトで買取完了した物は「選択して追加」で入れるため、ここはサイト外で
   買い取った物・前からある在庫用。在庫連携が有効なら販売側在庫へも入る */
function shelfStockLinkPayload(item, qty) {
  const sh = ensureShelves().find((x) => x.id === item.shelfId) || null;
  return {
    linkKey: shelfStockLinkKey(item), name: item.name,
    kind: item.kind || 'raw', kindLabel: kindDef(item.kind || 'raw').label,
    grade: item.grade || '', qty,
    assessedPrice: Math.max(0, Math.floor(Number(item.buyPrice) || 0)),
    barcode: '', shelfName: item.shelfName || '', shelfCategory: item.shelfCategory || '',
    shelfBarcode: sh ? sh.barcode : '', applicationNumber: '手入力',
  };
}
route('POST', '/api/admin/shelves/stock', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const b = await readBody(req);
  const name = String(b.name || '').trim().slice(0, 200);
  if (!name) return send(res, 400, { ok: false, error: '品名を入力してください' });
  const kind = KIND_KEYS.includes(b.kind) ? b.kind : 'raw';
  const grade = ['', '極美品', 'A', 'B', 'C', 'D'].includes(b.grade) ? b.grade : '';
  const qty = Number(b.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 9999) return send(res, 400, { ok: false, error: '個数は1〜9999の整数で入力してください' });
  const buyPrice = Number(b.buyPrice);
  if (!Number.isInteger(buyPrice) || buyPrice < 0 || buyPrice > 100000000) {
    return send(res, 400, { ok: false, error: '買い取った値段は0円以上の整数で入力してください（分からない場合は0）' });
  }
  const note = String(b.note || '').trim().slice(0, 500);
  const image = String(b.image || '').trim().slice(0, 1000);
  if (image && !image.startsWith('/uploads/') && !/^https:\/\//i.test(image)) {
    return send(res, 400, { ok: false, error: '画像の指定が正しくありません' });
  }
  const target = resolveShelfTarget(b);
  if (target.error) return send(res, target.status, { ok: false, error: target.error });
  const sh = target.sh;
  const now = new Date().toISOString();
  let item = b.id ? ensureShelfStockItems().find((x) => x.id === b.id) : null;
  if (b.id && !item) return send(res, 404, { ok: false, error: '手入力在庫が見つかりません' });
  if (!item) {
    item = { id: uid(), name, kind, grade, qty, buyPrice, note, image,
      shelfId: sh ? sh.id : '', shelfName: sh ? sh.name : '', shelfCategory: sh ? (sh.category || '') : '',
      createdAt: now, updatedAt: now };
    ensureShelfStockItems().push(item);
    enqueueLinkEvent('inventory-in', shelfStockLinkPayload(item, qty));
    req.adminLogNote = '棚へ手入力で追加「' + name + '」×' + qty + '点・買取 ' + buyPrice + '円'
      + (sh ? '→「' + sh.name + '」' : '（棚未定）');
  } else {
    const before = { ...item };
    const oldKey = shelfStockLinkKey(before);
    item.name = name; item.kind = kind; item.grade = grade; item.qty = qty;
    item.buyPrice = buyPrice; item.note = note; item.image = image; item.updatedAt = now;
    const newKey = shelfStockLinkKey(item);
    if (oldKey !== newKey) {
      enqueueLinkEvent('inventory-reversal',
        { linkKey: oldKey, qty: Math.max(0, Math.floor(Number(before.qty) || 0)), applicationNumber: '手入力' });
      item.shelfId = sh ? sh.id : ''; item.shelfName = sh ? sh.name : '';
      item.shelfCategory = sh ? (sh.category || '') : '';
      enqueueLinkEvent('inventory-in', shelfStockLinkPayload(item, qty));
    } else {
      const diff = qty - Math.max(0, Math.floor(Number(before.qty) || 0));
      if (diff > 0) enqueueLinkEvent('inventory-in', shelfStockLinkPayload(item, diff));
      else if (diff < 0) enqueueLinkEvent('inventory-reversal',
        { linkKey: newKey, qty: -diff, applicationNumber: '手入力' });
      if ((before.shelfId || '') !== (sh ? sh.id : '')) assignShelfToStockItem(item, sh);
    }
    req.adminLogNote = '棚の手入力在庫を編集「' + name + '」×' + qty + '点・買取 ' + buyPrice + '円';
  }
  saveDB();
  send(res, 200, { ok: true, item: shelfStockItemView(item) });
});
route('POST', '/api/admin/shelves/stock/delete', async (req, res) => {
  if (!needShelfPerm(req, res)) return;
  const b = await readBody(req);
  const item = ensureShelfStockItems().find((x) => x.id === b.id);
  if (!item) return send(res, 404, { ok: false, error: '手入力在庫が見つかりません' });
  db.shelfStockItems = ensureShelfStockItems().filter((x) => x.id !== item.id);
  enqueueLinkEvent('inventory-reversal',
    { linkKey: shelfStockLinkKey(item), qty: Math.max(0, Math.floor(Number(item.qty) || 0)), applicationNumber: '手入力' });
  req.adminLogNote = '棚の手入力在庫を削除「' + item.name + '」×' + item.qty + '点';
  saveDB();
  send(res, 200, { ok: true, deleted: { id: item.id, name: item.name } });
});

/* ---- 販売バーコードラベル（§249・§271） ----
   §271 海斗「販売バーコードは一個の種類の商品で一つのバーコードがいい。
   前に買い取りしたので同じ種類のがあったら販売済みじゃなかったらバーコードはいらない。
   販売済みならバーコード発行」。
   同じカード／品名・種類・状態は販売側で1商品・1バーコードにまとまる（linkKey）。
   ラベルも点数分ではなく、その種類で1枚だけ発行する。
   前に買い取った同じ種類がまだ売れ残っている間は、新しく買い取っても発行しない。
   前の分が販売済み（在庫0）になってから買い取ったときだけ、もう1枚発行する。
   バーコード番号自体は販売側の同じ商品の番号をそのまま使う（番号は増えない）。
   お客様画面・公開APIには出さない */
function salesLabelPrintedQty(x) {
  return Math.max(0, Math.floor(Number(x && x.salesLabelPrintedQty) || 0));
}
/* §274 海斗「同じ種類のバーコードも発行できる設定も追加しておいて」。
   初期OFF＝§271のまま1種類1枚だけ。ONにすると同じ種類でも明細ごとに、
   買取点数分まで発行できる（前に買い取った同じ種類が売れ残っていても出す）。
   バーコード番号自体は販売側の同じ商品の番号のまま（番号は増えない） */
function salesLabelSameKindEnabled() {
  return !!(db.settings && db.settings.salesLabelSameKindEnabled === true);
}
function salesLabelPaidLines(linkKey) {
  const out = [];
  for (const app of db.applications) {
    if (app.status !== '支払い完了') continue;
    (app.assessmentItems || []).forEach((x, idx) => {
      if (assessBuyQty(x) <= 0) return;
      if (linkKeyForLine(app, x) !== linkKey) return;
      out.push({ app, x, idx, qty: assessBuyQty(x),
        at: String(app.paidAt || app.createdAt || ''), number: String(app.number || '') });
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)
    || a.number.localeCompare(b.number) || String(a.app.id).localeCompare(String(b.app.id)) || a.idx - b.idx);
}
/* その明細について、今ラベル発行が必要かどうか。
   reason: issue（発行が必要）／waiting（バーコード未着）／existing-stock（同じ種類の在庫が残っている）／
           issued（この在庫分は発行済み）／sold-out（販売済みで今は不要）
   §273 海斗「バーコード印刷で印刷してないやつが発行必要にならない」。
   印刷してない種類は、必ずどこか1明細が「発行が必要」になる形にする
   （1種類で1枚だけは不変。同じ種類の未印刷が複数あっても発行が必要は1明細だけ）。
   在庫数が買取履歴より多い（販売側で手入力した在庫・連携前の在庫等）場合や、
   在庫0（販売済み・在庫反映前）でも、まだ1枚も印刷していなければ発行必要に出す。
   印刷済みの1枚が現在の在庫分に残っている間だけ発行不要にする */
function salesLabelNeedOf(app, x, idx) {
  ensureLink();
  const linkKey = linkKeyForLine(app, x);
  const mirror = db.linkStockMirror.find((r) => r.linkKey === linkKey) || null;
  if (!mirror || !mirror.barcode) return { needed: true, reason: 'waiting', mirror, linkKey };
  if (salesLabelSameKindEnabled()) {
    /* §274 ON：この明細の未印刷分（買取点数−印刷済み）がそのまま発行が必要。
       同じ種類の在庫が残っているか・販売済みかでは止めない */
    const restQty = Math.max(0, assessBuyQty(x) - salesLabelPrintedQty(x));
    return restQty > 0
      ? { needed: true, reason: 'issue', mirror, linkKey }
      : { needed: false, reason: 'issued', mirror, linkKey };
  }
  const lines = salesLabelPaidLines(linkKey);
  const stock = Math.max(0, Math.floor(Number(mirror.stock) || 0));
  const designatedOf = (o) => (o ? { applicationId: o.app.id, number: o.number || '' } : null);
  if (stock <= 0) {
    /* 在庫0でも、最新の買取分がまだ印刷されてなければ発行必要に出す
       （在庫反映前・販売済みでも未印刷は残さない）。
       最新分が印刷済みなら販売済みとして発行不要。
       古い未印刷分は、後の買取分（発行が必要な分）で1枚出すので重ねて出さない */
    const latest = lines[lines.length - 1];
    if (latest && salesLabelPrintedQty(latest.x) <= 0) {
      if (latest.app.id === app.id && latest.idx === idx) {
        return { needed: true, reason: 'issue', mirror, linkKey, designated: designatedOf(latest) };
      }
      return { needed: false, reason: 'existing-stock', mirror, linkKey, designated: designatedOf(latest) };
    }
    return { needed: false, reason: 'sold-out', mirror, linkKey };
  }
  /* 現在の在庫を作っている買取分（新しい順に在庫数まで）を現在の在庫分とする。
     前の在庫が残っている買取はここに前の分も含まれるため、新しい買取分では発行しない。
     在庫が買取履歴より多くても（rest>0）、現在の在庫分が未印刷なら発行必要に出す（§273。
     前はここで発行不要にしていたため、印刷してない物が発行必要にならなかった） */
  const contributors = [];
  let rest = stock;
  for (let i = lines.length - 1; i >= 0 && rest > 0; i--) {
    contributors.unshift(lines[i]);
    rest -= lines[i].qty;
  }
  if (contributors.some((o) => salesLabelPrintedQty(o.x) > 0)) {
    return { needed: false, reason: 'issued', mirror, linkKey };
  }
  /* まだ1枚も出ていないときは、現在の在庫分の中で一番古い買取分にだけ発行を出す
     （同じ種類で何枚も出さない・新しい買取の完了画面には出さない） */
  const designated = contributors[0] || lines[lines.length - 1];
  if (designated && designated.app.id === app.id && designated.idx === idx) {
    return { needed: true, reason: 'issue', mirror, linkKey, designated: designatedOf(designated) };
  }
  return { needed: false, reason: 'existing-stock', mirror, linkKey, designated: designatedOf(designated) };
}
function salesLabelLineView(app, x, idx) {
  const item = (app.items || [])[x.itemIndex] || {};
  const need = salesLabelNeedOf(app, x, idx);
  const mirror = need.mirror;
  const qty = assessBuyQty(x);
  const grade = x.grade || '';
  const kindLabel = item.kind ? kindDef(item.kind).label : '';
  const baseName = x.name || item.name || '';
  return {
    itemIndex: idx, name: baseName, kind: item.kind || '', kindLabel, grade,
    labelName: (mirror && mirror.name) || (baseName + (kindLabel && kindLabel !== '素体' ? ' ' + kindLabel : '') + (grade ? ' 状態' + grade : '')),
    qty, printedQty: salesLabelPrintedQty(x),
    /* §271 OFFは1種類で1枚だけ。§274 ONはこの明細の未印刷分（買取点数−印刷済み） */
    remainingQty: salesLabelSameKindEnabled()
      ? Math.max(0, qty - salesLabelPrintedQty(x))
      : (need.needed ? 1 : 0),
    labelNeeded: need.needed, labelReason: need.reason,
    labelDesignatedNumber: need.designated ? need.designated.number : '', /* §273 発行が必要な分が別の買取にあるとき、その買取番号 */
    printedAt: x.salesLabelPrintedAt || null,
    barcode: mirror ? String(mirror.barcode || '') : '',
    ready: !!(mirror && mirror.barcode),
    price: mirror && mirror.price != null ? mirror.price : null,
    draft: mirror ? !!mirror.draft : true,
    active: mirror ? !!mirror.active : false,
    stock: mirror ? mirror.stock : null,
  };
}
function salesLabelApplicationView(app) {
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const lines = (app.assessmentItems || [])
    .map((x, idx) => ({ x, idx })).filter((o) => assessBuyQty(o.x) > 0)
    .map((o) => salesLabelLineView(app, o.x, o.idx));
  const totalQty = lines.reduce((n, l) => n + l.qty, 0);
  const printedQty = lines.reduce((n, l) => n + l.printedQty, 0);
  return {
    applicationId: app.id, applicationNumber: app.number,
    customerName: (member && member.name) || (app.customer && app.customer.name) || '',
    memberNumber: (member && member.memberNumber) || app.memberNumber || '',
    method: app.method || '', channel: app.channel || '', quickBuyback: !!app.quickBuyback,
    paidAt: app.paidAt || null, createdAt: app.createdAt || null,
    totalQty, printedQty,
    remainingQty: lines.reduce((n, l) => n + l.remainingQty, 0), /* §271 発行が必要な種類数（§274 ONでは枚数） */
    readyQty: lines.filter((l) => l.ready && l.labelNeeded).length,
    lines,
  };
}
function needSalesLabelPerm(req, res) {
  const a = adminActorOf(req);
  if (!a) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return null; }
  if (!shelfPermOk(a)) { send(res, 403, { ok: false, error: '販売バーコードは受付・査定か確定・支払いの権限が必要です' }); return null; }
  req.adminActor = a; return a;
}
/* 選択（items:[{itemIndex,qty}]）の検証。§271 初期OFFは1種類で1枚だけなので qty は1だけ、
   同じ種類（同じバーコード）を2明細分選ぶこともできない。
   §274 ONでは同じ種類でも明細ごとに買取点数分まで選べる。
   発行不要の種類も、ラベルを無くしたときの再発行として明示的に選べば出せる
   （初期選択には入らない）。エラー時は {error}、成功時は [{x,idx,qty,line}] */
function parseSalesLabelSelection(app, items) {
  if (!app) return { error: '申込が見つかりません' };
  if (app.status !== '支払い完了') return { error: '販売バーコードを出せるのは支払い完了した買取だけです' };
  if (!Array.isArray(items) || !items.length) return { error: '出す物を選んでください' };
  const seen = new Set();
  const seenBarcode = new Set();
  const out = [];
  for (const it of items) {
    const idx = parseInt(it && it.itemIndex, 10);
    const qty = Number(it && it.qty);
    const x = Number.isInteger(idx) ? (app.assessmentItems || [])[idx] : null;
    if (!x || assessBuyQty(x) <= 0) return { error: '買取していない明細が含まれています' };
    if (seen.has(idx)) return { error: '同じ明細が重複しています' };
    seen.add(idx);
    const sameKind = salesLabelSameKindEnabled();
    if (!Number.isInteger(qty) || qty < 1) {
      return { error: '販売バーコードの枚数が不正です（' + (x.name || '') + '）' };
    }
    if (!sameKind && qty !== 1) {
      return { error: '販売バーコードは1つの種類で1枚だけです（' + (x.name || '') + '）' };
    }
    if (sameKind && qty > assessBuyQty(x)) {
      return { error: '販売バーコードは買取点数（' + assessBuyQty(x) + '点）までです（' + (x.name || '') + '）' };
    }
    const line = salesLabelLineView(app, x, idx);
    if (!line.ready) return { error: '「' + line.labelName + '」の販売バーコードがまだ届いていません（在庫連携の反映待ちです）' };
    if (!sameKind && seenBarcode.has(line.barcode)) return { error: '同じ種類の販売バーコードが重複しています（1つの種類で1枚だけです）' };
    seenBarcode.add(line.barcode);
    out.push({ x, idx, qty, line });
  }
  const total = out.reduce((n, o) => n + o.qty, 0);
  if (total > 200) return { error: '一度に出せるラベルは200枚までです（分けて出してください）' };
  return { selection: out, total };
}
function markSalesLabelsPrinted(app, selection) {
  const now = new Date().toISOString();
  for (const o of selection) {
    o.x.salesLabelPrintedQty = salesLabelPrintedQty(o.x) + Math.max(1, Math.floor(Number(o.qty) || 1)); /* §274 出した枚数分を積む */
    o.x.salesLabelPrintedAt = now;
  }
}
route('GET', '/api/admin/sales-labels', async (req, res) => {
  const actor = needSalesLabelPerm(req, res);
  if (!actor) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const applicationId = q.get('applicationId') || '';
  const L = linkSettings();
  const linkReady = !!(linkConfigured() && L.inventoryEnabled);
  if (applicationId) {
    const app = db.applications.find((a) => a.id === applicationId);
    if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
    return send(res, 200, { ok: true, linkReady, sameKindEnabled: salesLabelSameKindEnabled(), canChangeSetting: actor.role === 'owner', application: salesLabelApplicationView(app) });
  }
  const views = db.applications
    .filter((a) => a.status === '支払い完了' && (a.assessmentItems || []).some((x) => assessBuyQty(x) > 0))
    .sort((a, b) => String(b.paidAt || b.createdAt || '').localeCompare(String(a.paidAt || a.createdAt || '')))
    .map(salesLabelApplicationView);
  /* 直近100件に加え、発行が必要なまま残っている古い分も落とさない（§271） */
  const apps = views.slice(0, 100);
  for (const v of views.slice(100)) if (v.remainingQty > 0) apps.push(v);
  send(res, 200, { ok: true, linkReady, sameKindEnabled: salesLabelSameKindEnabled(), canChangeSetting: actor.role === 'owner', applications: apps });
});
/* §274 同じ種類も発行できる設定（オーナーのみ。販売バーコード画面の上部と店舗情報の両方から変えられる） */
route('POST', '/api/admin/sales-labels/settings', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  if (typeof b.sameKindEnabled !== 'boolean') return send(res, 400, { ok: false, error: '設定の指定が不正です' });
  db.settings.salesLabelSameKindEnabled = b.sameKindEnabled;
  req.adminLogNote = '販売バーコード「同じ種類も発行できる」を' + (b.sameKindEnabled ? 'ON' : 'OFF（1種類1枚だけ）') + 'にした';
  saveDB();
  send(res, 200, { ok: true, sameKindEnabled: salesLabelSameKindEnabled() });
});
route('POST', '/api/admin/sales-labels/mark-printed', async (req, res) => {
  if (!needSalesLabelPerm(req, res)) return;
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  const parsed = parseSalesLabelSelection(app, b.items);
  if (parsed.error) return send(res, app ? 400 : 404, { ok: false, error: parsed.error });
  markSalesLabelsPrinted(app, parsed.selection);
  req.adminLogNote = '販売バーコードラベル印刷 ' + app.number + ' ' + parsed.total + '枚';
  saveDB();
  send(res, 200, { ok: true, printed: parsed.total, application: salesLabelApplicationView(app) });
});

/* ---- スタッフ給料管理＋打刻 ----
   給料はオーナーのみ閲覧・変更（本人にも見せない。staffForbidden 側でも止める）。
   打刻・その取消だけはログイン済み端末で店員バーコード（§204）を使って全員可。
   税金・社会保険・手取りの計算はしない（画面にも明記する） */
const PAYROLL_DEFAULT_ROLES = ['店長', '副店長', '社員', 'アルバイト', 'パート', '研修中'];
function ensurePayroll() {
  if (!db.payroll || typeof db.payroll !== 'object' || Array.isArray(db.payroll)) db.payroll = {};
  const p = db.payroll;
  if (!p.rates || typeof p.rates !== 'object' || Array.isArray(p.rates)) p.rates = {};
  if (!Array.isArray(p.shifts)) p.shifts = [];
  if (!p.paidMonths || typeof p.paidMonths !== 'object' || Array.isArray(p.paidMonths)) p.paidMonths = {};
  if (!p.staffRoles || typeof p.staffRoles !== 'object' || Array.isArray(p.staffRoles)) p.staffRoles = {};
  if (!p.holidays || typeof p.holidays !== 'object' || Array.isArray(p.holidays)) p.holidays = { added: [], removed: [] };
  if (!Array.isArray(p.holidays.added)) p.holidays.added = [];
  if (!Array.isArray(p.holidays.removed)) p.holidays.removed = [];
  if (!p.nightPremium || typeof p.nightPremium !== 'object') p.nightPremium = { enabled: false, percent: 25 };
  if (typeof p.nightPremium.enabled !== 'boolean') p.nightPremium.enabled = false;
  if (!Number.isFinite(Number(p.nightPremium.percent))) p.nightPremium.percent = 25;
  if (!p.bankAccounts || typeof p.bankAccounts !== 'object' || Array.isArray(p.bankAccounts)) p.bankAccounts = {};
  if (!Array.isArray(p.bonuses)) p.bonuses = [];
  /* 給料日：初期値は月末締め・翌月25日払い */
  if (!p.payday || typeof p.payday !== 'object') p.payday = { closingDay: 0, payDay: 25, payMonthOffset: 1 };
  if (!Number.isInteger(p.payday.closingDay) || p.payday.closingDay < 0 || p.payday.closingDay > 28) p.payday.closingDay = 0;
  if (!Number.isInteger(p.payday.payDay) || p.payday.payDay < 0 || p.payday.payDay > 28) p.payday.payDay = 25;
  if (![0, 1].includes(p.payday.payMonthOffset)) p.payday.payMonthOffset = 1;
  /* 役職の初期候補：初めて開いたとき（roles が未設定）だけ6役職を時給0円で投入する。
     一度全部消したら（roles=[]）勝手に復活させない */
  if (!Array.isArray(p.roles)) {
    p.roles = PAYROLL_DEFAULT_ROLES.map((name) => ({ id: uid(), name, weekday: 0, weekend: 0, holiday: 0 }));
  }
  return p;
}
function surnameOf(name) { return String(name || '').split(/[\s　]+/)[0] || ''; }
function payrollStaffList() {
  return [{ id: 'owner', name: 'オーナー', surname: 'オーナー', enabled: true },
    ...ensureStaffAccounts().map((s) => ({ id: s.id, name: s.name, surname: surnameOf(s.name), enabled: s.enabled !== false, retirementDate: staffRetirementDate(s), retired: staffRetired(s), retirementPayTiming: staffRetirementPayTiming(s) }))];
}
function payrollStaffName(staffId) {
  if (staffId === 'owner') return 'オーナー';
  const st = ensureStaffAccounts().find((x) => x.id === staffId);
  return st ? st.name : '';
}
function isDateKey(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isMonthKey(v) { return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v); }
function isTimeKey(v) { return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v); }
function timeToMin(t) { const m = /^(\d{2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
function dateKeyAdd(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function dowOf(dateKey) { const [y, m, d] = dateKey.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
/* 日本の祝日（法定）。固定・ハッピーマンデー・春分/秋分（近似式）・振替休日・国民の休日 */
function japanHolidaysOfYear(year) {
  const map = new Map(); // dateKey -> 名前
  const put = (m, d, name) => map.set(year + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0'), name);
  const nthMonday = (m, n) => { const first = new Date(Date.UTC(year, m - 1, 1)).getUTCDay(); return 1 + ((8 - first) % 7) + (n - 1) * 7; };
  put(1, 1, '元日');
  put(1, nthMonday(1, 2), '成人の日');
  put(2, 11, '建国記念の日');
  put(2, 23, '天皇誕生日');
  /* 春分・秋分（1980〜2099 の近似式） */
  put(3, Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4)), '春分の日');
  put(4, 29, '昭和の日');
  put(5, 3, '憲法記念日'); put(5, 4, 'みどりの日'); put(5, 5, 'こどもの日');
  put(7, nthMonday(7, 3), '海の日');
  put(8, 11, '山の日');
  put(9, nthMonday(9, 3), '敬老の日');
  put(9, Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4)), '秋分の日');
  put(10, nthMonday(10, 2), 'スポーツの日');
  put(11, 3, '文化の日'); put(11, 23, '勤労感謝の日');
  /* 振替休日：祝日が日曜なら、その後の平日（祝日でない日）を休日にする */
  for (const dateKey of [...map.keys()].sort()) {
    if (dowOf(dateKey) !== 0) continue;
    let d = dateKeyAdd(dateKey, 1);
    while (map.has(d)) d = dateKeyAdd(d, 1);
    if (d.startsWith(String(year))) map.set(d, '振替休日');
  }
  /* 国民の休日：前後が祝日の平日（例：敬老の日と秋分の日に挟まれた日） */
  const start = year + '-01-01';
  for (let i = 1; i < 365; i++) {
    const d = dateKeyAdd(start, i);
    if (!d.startsWith(String(year))) break;
    if (map.has(d) || dowOf(d) === 0) continue;
    if (map.has(dateKeyAdd(d, -1)) && map.has(dateKeyAdd(d, 1))) map.set(d, '国民の休日');
  }
  return map;
}
const japanHolidayCache = new Map();
function japanHolidayName(dateKey) {
  const year = Number(String(dateKey).slice(0, 4));
  if (!japanHolidayCache.has(year)) japanHolidayCache.set(year, japanHolidaysOfYear(year));
  return japanHolidayCache.get(year).get(dateKey) || '';
}
function isHolidayDate(dateKey) {
  const p = ensurePayroll();
  if ((p.holidays.removed || []).includes(dateKey)) return false;
  if ((p.holidays.added || []).includes(dateKey)) return true;
  return !!japanHolidayName(dateKey);
}
/* 日付区分：祝日＞土日（休日）＞平日。祝日が土日でも祝日単価 */
function payrollDayType(dateKey) {
  if (isHolidayDate(dateKey)) return 'holiday';
  const dow = dowOf(dateKey);
  return (dow === 0 || dow === 6) ? 'weekend' : 'weekday';
}
const PAYROLL_DAY_LABEL = { weekday: '平日', weekend: '土日', holiday: '祝日' };
/* 時給決定：個人上書き＞役職表＞未設定（0円）。旧 {type:'hourly',amount} は全区分 amount */
function payrollHourlyRate(staffId, dayType) {
  const p = ensurePayroll();
  const r = p.rates[staffId];
  if (r && r.type === 'hourly') {
    if (r[dayType] != null) return Math.max(0, Math.floor(Number(r[dayType]) || 0));
    if (r.amount != null) return Math.max(0, Math.floor(Number(r.amount) || 0));
    return 0;
  }
  if (r && r.type === 'monthly') return null; /* 月給は時給計算しない */
  const role = (p.roles || []).find((x) => x.id === p.staffRoles[staffId]);
  if (role) return Math.max(0, Math.floor(Number(role[dayType]) || 0));
  return 0;
}
function payrollIsMonthly(staffId) {
  const r = ensurePayroll().rates[staffId];
  return !!(r && r.type === 'monthly');
}
/* 勤務分：終了-開始-休憩分（終了<開始は翌日扱い、勤務中 end='' は0分） */
function shiftWorkMinutes(sh) {
  const s = timeToMin(sh.start), e0 = timeToMin(sh.end);
  if (s == null || e0 == null) return 0;
  let e = e0; if (e < s) e += 24 * 60;
  return Math.max(0, e - s - Math.max(0, Math.floor(Number(sh.breakMinutes) || 0)));
}
/* 深夜（22:00-5:00）の勤務分。休憩の時刻記録があればその分を引く。
   時刻記録が無い手入力休憩分は、深夜帯にかかる割合で近似して引く */
function shiftNightMinutes(sh) {
  const s = timeToMin(sh.start), e0 = timeToMin(sh.end);
  if (s == null || e0 == null) return 0;
  let e = e0; if (e < s) e += 24 * 60;
  const nightOverlap = (a, b) => {
    let total = 0;
    for (const [ns, ne] of [[0, 5 * 60], [22 * 60, 29 * 60]]) {
      total += Math.max(0, Math.min(b, ne) - Math.max(a, ns));
    }
    return total;
  };
  let night = nightOverlap(s, e);
  const breaks = Array.isArray(sh.breaks) ? sh.breaks : [];
  let recorded = 0;
  for (const br of breaks) {
    const bs = timeToMin(br && br.start), be0 = timeToMin(br && br.end);
    if (bs == null || be0 == null) continue;
    let bStart = bs; if (bStart < s) bStart += 24 * 60;
    let bEnd = be0; if (bEnd < bs) bEnd += 24 * 60; if (bEnd < bStart) bEnd += 24 * 60;
    recorded += Math.max(0, bEnd - bStart);
    night -= nightOverlap(bStart, bEnd);
  }
  const manualBreak = Math.max(0, Math.floor(Number(sh.breakMinutes) || 0) - recorded);
  const span = e - s;
  if (manualBreak > 0 && span > 0) night -= manualBreak * (nightOverlap(s, e) / span);
  return Math.max(0, Math.min(shiftWorkMinutes(sh), Math.round(night)));
}
function shiftPayOf(sh) {
  const minutes = shiftWorkMinutes(sh);
  const dayType = payrollDayType(sh.date);
  const rate = payrollHourlyRate(sh.staffId, dayType);
  const base = rate == null ? 0 : Math.round(rate * minutes / 60);
  const p = ensurePayroll();
  let nightPremium = 0, nightMinutes = 0;
  if (p.nightPremium.enabled && rate) {
    nightMinutes = shiftNightMinutes(sh);
    nightPremium = Math.round(rate * nightMinutes / 60 * (Number(p.nightPremium.percent) || 0) / 100);
  }
  return { minutes, dayType, rate, base, nightMinutes, nightPremium, pay: base + nightPremium };
}
function payrollMonthSummary(month) {
  const p = ensurePayroll();
  const shifts = p.shifts.filter((sh) => String(sh.date || '').startsWith(month))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start).localeCompare(String(b.start)));
  const bonuses = (p.bonuses || []).filter((bn) => bn.month === month);
  const staffIds = new Set([...payrollStaffList().map((s) => s.id), ...shifts.map((sh) => sh.staffId), ...bonuses.map((bn) => bn.staffId)]);
  const summary = [...staffIds].map((staffId) => {
    const mineAll = shifts.filter((sh) => sh.staffId === staffId);
    const mine = mineAll.filter((sh) => !payrollShiftAfterRetirement(sh));
    const monthly = payrollIsMonthly(staffId);
    const rate = p.rates[staffId] || null;
    let basePay = 0, nightPremiumTotal = 0;
    const byDayType = { weekday: { minutes: 0, pay: 0, days: 0, workMinutes: 0, basePay: 0 },
      weekend: { minutes: 0, pay: 0, days: 0, workMinutes: 0, basePay: 0 },
      holiday: { minutes: 0, pay: 0, days: 0, workMinutes: 0, basePay: 0 } };
    for (const sh of mine) {
      const calc = shiftPayOf(sh);
      byDayType[calc.dayType].minutes += calc.minutes;
      byDayType[calc.dayType].pay += calc.base;
      byDayType[calc.dayType].workMinutes += calc.minutes;
      byDayType[calc.dayType].basePay += calc.base;
      nightPremiumTotal += calc.nightPremium;
      if (!monthly) basePay += calc.base + calc.nightPremium;
    }
    if (monthly && mine.length) basePay = payrollMonthlyProrated(staffId, rate.amount, month + '-01', month + '-' + String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0'));
    const bonusTotal = bonuses.filter((bn) => bn.staffId === staffId)
      .reduce((n, bn) => n + Math.floor(Number(bn.amount) || 0), 0);
    const allowanceTotal = mine.reduce((n, sh) => n + (Math.floor(Number(sh.allowance) || 0)), 0);
    const deductionTotal = mine.reduce((n, sh) => n + (Math.floor(Number(sh.deduction) || 0)), 0);
    const role = (p.roles || []).find((x) => x.id === p.staffRoles[staffId]) || null;
    const hourlyUnset = !monthly && !role && !(rate && rate.type === 'hourly');
    for (const t of ['weekday', 'weekend', 'holiday']) {
      byDayType[t].days = new Set(mine.filter((sh) => payrollDayType(sh.date) === t).map((sh) => sh.date)).size;
    }
    const staffInfo = payrollStaffList().find((x) => x.id === staffId);
    return {
      staffId, staffName: payrollStaffName(staffId) || (mine[0] && mine[0].staffName) || '',
      surname: surnameOf(payrollStaffName(staffId) || (mine[0] && mine[0].staffName) || ''),
      enabled: staffInfo ? staffInfo.enabled !== false : false,
      days: new Set(mine.map((sh) => sh.date)).size,
      workingCount: mine.filter((sh) => !sh.end).length,
      roleId: role ? role.id : '', roleName: role ? role.name : '',
      rateType: monthly ? 'monthly' : 'hourly', hourlyUnset,
      workDays: new Set(mine.map((sh) => sh.date)).size,
      workMinutes: mine.reduce((n, sh) => n + shiftWorkMinutes(sh), 0),
      basePay, nightPremiumTotal, byDayType, allowanceTotal, deductionTotal, bonusTotal,
      total: basePay + allowanceTotal - deductionTotal + bonusTotal,
      paid: p.paidMonths[staffId + ':' + month] === true,
      retirementDate: staffInfo ? (staffInfo.retirementDate || null) : staffRetirementDateOf(staffId),
      retired: staffInfo ? !!staffInfo.retired : false,
      retirementPayTiming: staffInfo ? (staffInfo.retirementPayTiming || 'normal') : 'normal',
      excludedAfterRetirementCount: mineAll.length - mine.length,
    };
  }).filter((x) => x.staffName || x.workDays > 0);
  payrollLegalEnrich(month, summary, shifts);
  return { shifts, summary, bonuses };
}
function payrollShiftView(sh) {
  const calc = shiftPayOf(sh);
  return { ...sh, workMinutes: calc.minutes, dayType: calc.dayType, dayTypeLabel: PAYROLL_DAY_LABEL[calc.dayType],
    hourlyRate: calc.rate, basePay: calc.base, nightMinutes: calc.nightMinutes, nightPremium: calc.nightPremium,
    nightPremiumPay: calc.nightPremium, holidayName: calc.dayType === 'holiday' ? japanHolidayName(sh.date) : '',
    onBreak: (sh.breaks || []).some((br) => br && br.start && !br.end) };
}
function payrollMonthHolidays(month) {
  const year = Number(month.slice(0, 4));
  const out = [];
  for (const [dateKey, name] of japanHolidaysOfYear(year)) {
    if (dateKey.startsWith(month)) out.push({ date: dateKey, name, removed: ensurePayroll().holidays.removed.includes(dateKey) });
  }
  for (const d of ensurePayroll().holidays.added) {
    if (String(d).startsWith(month) && !out.some((x) => x.date === d)) out.push({ date: d, name: '手動追加', removed: false, added: true });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
route('GET', '/api/admin/payroll', async (req, res) => {
  if (!needOwner(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const month = isMonthKey(q.get('month')) ? q.get('month') : jstDateKey(new Date()).slice(0, 7);
  const p = ensurePayroll();
  const { shifts, summary, bonuses } = payrollMonthSummary(month);
  const ratesView = {};
  for (const [k, v] of Object.entries(p.rates || {})) {
    ratesView[k] = v && v.type === 'hourly' && v.weekday == null && v.amount != null
      ? { type: 'hourly', weekday: v.amount, weekend: v.amount, holiday: v.amount, amount: v.amount } : v;
  }
  send(res, 200, { ok: true, month, staff: payrollStaffList(), rates: ratesView, bonuses,
    roles: p.roles, staffRoles: p.staffRoles,
    holidays: { added: p.holidays.added, removed: p.holidays.removed, monthHolidays: payrollMonthHolidays(month) },
    monthHolidays: payrollMonthHolidays(month),
    nightPremium: p.nightPremium, payday: p.payday, bankAccounts: p.bankAccounts,
    shifts: shifts.map(payrollShiftView), summary, summaries: summary,
    grandTotal: summary.reduce((n, x) => n + x.total, 0), grossGrandTotal: summary.reduce((n, x) => n + (x.grossTotal || 0), 0), ...payrollLegalMeta(month), banner: payrollBannerData() });
});
route('POST', '/api/admin/payroll/rate', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const staffId = String(b.staffId || '');
  if (!payrollStaffName(staffId)) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  const p = ensurePayroll();
  if (b.type === 'none' || b.clear === true) {
    delete p.rates[staffId];
    req.adminLogNote = '給料の個人設定を解除「' + payrollStaffName(staffId) + '」';
    saveDB();
    return send(res, 200, { ok: true, rates: p.rates });
  }
  if (b.type === 'monthly') {
    const amount = Math.floor(Number(b.amount));
    if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) return send(res, 400, { ok: false, error: '月給額を入力してください' });
    p.rates[staffId] = { type: 'monthly', amount };
  } else if (b.type === 'hourly') {
    const num = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= 1000000 ? n : null; };
    if (b.weekday == null && b.weekend == null && b.holiday == null && b.amount != null) {
      const amount = num(b.amount);
      if (amount == null) return send(res, 400, { ok: false, error: '時給を入力してください' });
      p.rates[staffId] = { type: 'hourly', amount };
    } else {
      const weekday = num(b.weekday), weekend = num(b.weekend), holiday = num(b.holiday);
      if (weekday == null || weekend == null || holiday == null) return send(res, 400, { ok: false, error: '平日・土日・祝日の時給を入力してください' });
      p.rates[staffId] = { type: 'hourly', weekday, weekend, holiday };
    }
  } else return send(res, 400, { ok: false, error: '時給か月給を指定してください' });
  req.adminLogNote = '給料設定「' + payrollStaffName(staffId) + '」' + (p.rates[staffId].type === 'monthly' ? '月給' : '時給（個人上書き）');
  saveDB();
  send(res, 200, { ok: true, rates: p.rates });
});
/* 役職時給表・スタッフ役職割当・深夜割増・祝日手動調整（オーナーのみ） */
route('POST', '/api/admin/payroll/roles', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = ensurePayroll();
  const num = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= 1000000 ? n : null; };
  if (Array.isArray(b.roles)) {
    if (b.roles.length > 50) return send(res, 400, { ok: false, error: '役職は50件までです' });
    const roles = [];
    for (const r of b.roles) {
      const name = String((r && r.name) || '').trim().slice(0, 30);
      if (!name) return send(res, 400, { ok: false, error: '役職名を入力してください' });
      const weekday = num(r.weekday), weekend = num(r.weekend), holiday = num(r.holiday);
      if (weekday == null || weekend == null || holiday == null) return send(res, 400, { ok: false, error: '役職「' + name + '」の平日・土日・祝日の時給を入力してください' });
      roles.push({ id: typeof r.id === 'string' && r.id ? r.id : uid(), name, weekday, weekend, holiday });
    }
    p.roles = roles;
    /* 消えた役職が付いていたスタッフは未設定に戻す（計算を壊さない） */
    const ids = new Set(roles.map((r) => r.id));
    for (const k of Object.keys(p.staffRoles)) if (!ids.has(p.staffRoles[k])) delete p.staffRoles[k];
    req.adminLogNote = '役職時給表を保存（' + roles.length + '役職）';
  }
  if (b.staffRoles && typeof b.staffRoles === 'object' && !Array.isArray(b.staffRoles)) {
    const ids = new Set((p.roles || []).map((r) => r.id));
    for (const [staffId, roleId] of Object.entries(b.staffRoles)) {
      if (!payrollStaffName(staffId)) continue;
      if (!roleId) delete p.staffRoles[staffId];
      else if (ids.has(roleId)) p.staffRoles[staffId] = roleId;
      else return send(res, 400, { ok: false, error: '役職が見つかりません' });
    }
    req.adminLogNote = 'スタッフの役職割当を保存';
  }
  if (b.nightPremium && typeof b.nightPremium === 'object') {
    const percent = Math.floor(Number(b.nightPremium.percent));
    if (!Number.isFinite(percent) || percent < 0 || percent > 200) return send(res, 400, { ok: false, error: '深夜割増の％は0〜200で入力してください' });
    p.nightPremium = { enabled: b.nightPremium.enabled === true, percent };
    req.adminLogNote = '深夜割増を' + (p.nightPremium.enabled ? '有効（' + percent + '%）' : '無効') + 'に設定';
  }
  if (b.holidays && typeof b.holidays === 'object') {
    const clean = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter(isDateKey))].sort().slice(0, 500);
    p.holidays = { added: clean(b.holidays.added), removed: clean(b.holidays.removed) };
    req.adminLogNote = '祝日の手動調整を保存';
  }
  if (b.payday && typeof b.payday === 'object') {
    const closingDay = Math.floor(Number(b.payday.closingDay));
    const payDay = Math.floor(Number(b.payday.payDay));
    const payMonthOffset = Math.floor(Number(b.payday.payMonthOffset));
    if (!Number.isInteger(closingDay) || closingDay < 0 || closingDay > 28
      || !Number.isInteger(payDay) || payDay < 0 || payDay > 28
      || ![0, 1].includes(payMonthOffset)) {
      return send(res, 400, { ok: false, error: '締め日・給料日の指定が不正です（0＝月末、1〜28日）' });
    }
    p.payday = { closingDay, payDay, payMonthOffset };
    req.adminLogNote = '給料日の設定を保存';
  }
  saveDB();
  send(res, 200, { ok: true, roles: p.roles, staffRoles: p.staffRoles, nightPremium: p.nightPremium, holidays: p.holidays, payday: p.payday });
});
function parsePayrollShiftInput(b, existing) {
  const staffId = String(b.staffId || (existing && existing.staffId) || '');
  if (!payrollStaffName(staffId)) return { error: 'スタッフを指定してください' };
  const date = String(b.date || (existing && existing.date) || '');
  if (!isDateKey(date)) return { error: '日付を指定してください' };
  const start = String(b.start != null ? b.start : (existing ? existing.start : ''));
  const end = String(b.end != null ? b.end : (existing ? existing.end : ''));
  if (!isTimeKey(start)) return { error: '開始時刻を入力してください' };
  if (end && !isTimeKey(end)) return { error: '終了時刻が不正です' };
  const intIn = (v, max) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= max ? n : null; };
  const breakMinutes = intIn(b.breakMinutes != null ? b.breakMinutes : (existing ? existing.breakMinutes : 0), 24 * 60);
  const allowance = intIn(b.allowance != null ? b.allowance : (existing ? existing.allowance : 0), 100000000);
  const deduction = intIn(b.deduction != null ? b.deduction : (existing ? existing.deduction : 0), 100000000);
  if (breakMinutes == null || allowance == null || deduction == null) return { error: '休憩分・手当・控除は0以上の数字で入力してください' };
  return { value: {
    staffId, staffName: payrollStaffName(staffId), date, start, end, breakMinutes,
    allowance, allowanceNote: String(b.allowanceNote != null ? b.allowanceNote : (existing ? existing.allowanceNote : '') || '').slice(0, 100),
    deduction, deductionNote: String(b.deductionNote != null ? b.deductionNote : (existing ? existing.deductionNote : '') || '').slice(0, 100),
    note: String(b.note != null ? b.note : (existing ? existing.note : '') || '').slice(0, 200),
  } };
}
route('POST', '/api/admin/payroll/shift', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = ensurePayroll();
  const now = new Date().toISOString();
  if (b.id) {
    const sh = p.shifts.find((x) => x.id === b.id);
    if (!sh) return send(res, 404, { ok: false, error: '勤務記録が見つかりません' });
    const parsed = parsePayrollShiftInput(b, sh);
    if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
    Object.assign(sh, parsed.value, { updatedAt: now });
    req.adminLogNote = '勤務記録を編集「' + sh.staffName + '」' + sh.date;
    saveDB();
    return send(res, 200, { ok: true, shift: payrollShiftView(sh) });
  }
  const parsed = parsePayrollShiftInput(b, null);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  const sh = { id: uid(), ...parsed.value, breaks: [], source: 'manual', lastPunchAt: null, createdAt: now, updatedAt: now };
  p.shifts.push(sh);
  req.adminLogNote = '勤務記録を追加「' + sh.staffName + '」' + sh.date;
  saveDB();
  send(res, 200, { ok: true, shift: payrollShiftView(sh) });
});
route('POST', '/api/admin/payroll/shift/delete', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = ensurePayroll();
  const sh = p.shifts.find((x) => x.id === b.id);
  if (!sh) return send(res, 404, { ok: false, error: '勤務記録が見つかりません' });
  p.shifts = p.shifts.filter((x) => x.id !== sh.id);
  req.adminLogNote = '勤務記録を削除「' + sh.staffName + '」' + sh.date;
  saveDB();
  send(res, 200, { ok: true, deleted: { id: sh.id } });
});
route('POST', '/api/admin/payroll/paid', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const staffId = String(b.staffId || '');
  if (!payrollStaffName(staffId)) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  if (!isMonthKey(b.month)) return send(res, 400, { ok: false, error: '月を指定してください' });
  const p = ensurePayroll();
  const key = staffId + ':' + b.month;
  if (b.paid === true) p.paidMonths[key] = true; else delete p.paidMonths[key];
  req.adminLogNote = '給料支払い' + (b.paid === true ? '済みに記録' : '済みを取り消し') + '「' + payrollStaffName(staffId) + '」' + b.month;
  saveDB();
  send(res, 200, { ok: true, paid: b.paid === true });
});

/* §238 アダプタ（買取） */
function payrollLegalPeople(){return payrollStaffList();}
function payrollLegalPersonName(id){return payrollStaffName(id);}
function payrollLegalRateOf(id){const r=ensurePayroll().rates[id];return r?{...r}:null;}
function payrollLegalHourlyRate(id,t){return payrollHourlyRate(id,t);}
function payrollLegalDayType(d){return payrollDayType(d);}
function payrollLegalWorkMinutes(sh){return shiftWorkMinutes(sh);}
function payrollLegalNightMinutes(sh){return shiftNightMinutes(sh);}
function payrollLegalToday(){return jstDateKey(new Date());}
function payrollLegalMonthSummaries(month){return payrollMonthSummary(month).summary;}
function payrollLegalMonthShifts(month){return ensurePayroll().shifts.filter(sh=>String(sh.date||'').slice(0,7)===month&&!payrollShiftAfterRetirement(sh));}
/* ---- §238 給料の法律対応（残業・有給・源泉徴収・住民税・社会保険・書面） ----
   オーナーのみ。税額表・料率は年度で変わるため設定で直せる形にし、
   画面・書面に「最新の税額表・料率を確認」と明記する。
   未設定・計算できない項目は推測で埋めず「未記録」と出す。 */
const PAYROLL_LEGAL_DEFAULTS = {
  overtimePercent: 25, nightPercent: 25, holidayPercent: 35,
  statutoryHolidayDow: 0, weekStartDow: 0,
  healthRateEmployee: 5.0, healthRateEmployer: 5.0,
  pensionRateEmployee: 9.15, pensionRateEmployer: 9.15,
  careRateEmployee: 0.795, careRateEmployer: 0.795,
  employmentRateEmployee: 0.55, employmentRateEmployer: 0.9,
  basicDeductionMonthly: 48334, dependentDeductionMonthly: 31667,
  basicDeductionAnnual: 580000, dependentDeductionAnnual: 380000, spouseDeductionAnnual: 380000,
};
function payrollLegalEnsure() {
  const p = ensurePayroll();
  if (!p.profiles || typeof p.profiles !== 'object' || Array.isArray(p.profiles)) p.profiles = {};
  if (!Array.isArray(p.paidLeave)) p.paidLeave = [];
  if (!p.printedDocuments || typeof p.printedDocuments !== 'object' || Array.isArray(p.printedDocuments)) p.printedDocuments = {};
  if (!p.legal || typeof p.legal !== 'object' || Array.isArray(p.legal)) p.legal = {};
  for (const [k, v] of Object.entries(PAYROLL_LEGAL_DEFAULTS)) {
    if (!Number.isFinite(Number(p.legal[k]))) p.legal[k] = v;
  }
  return p;
}
function payrollLegalSettings() { return { ...payrollLegalEnsure().legal }; }
function payrollProfileOf(staffId) {
  const p = payrollLegalEnsure();
  const raw = (p.profiles && p.profiles[staffId]) || {};
  const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
  return {
    hireDate: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.hireDate || '')) ? raw.hireDate : '',
    dependents: Math.max(0, Math.min(20, Math.floor(num(raw.dependents, 0)))),
    spouseDeduction: raw.spouseDeduction === true,
    taxColumn: raw.taxColumn === 'otsu' ? 'otsu' : 'kou',
    residentTaxMonthly: Math.max(0, Math.floor(num(raw.residentTaxMonthly, 0))),
    residentTaxStartMonth: /^\d{4}-(0[1-9]|1[0-2])$/.test(String(raw.residentTaxStartMonth || '')) ? raw.residentTaxStartMonth : '',
    healthInsurance: raw.healthInsurance === true,
    pensionInsurance: raw.pensionInsurance === true,
    careInsurance: raw.careInsurance === true,
    employmentInsurance: raw.employmentInsurance === true,
    standardMonthlyRemuneration: Math.max(0, Math.floor(num(raw.standardMonthlyRemuneration, 0))),
    weeklyDays: Math.max(0, Math.min(7, num(raw.weeklyDays, 5))),
    weeklyHours: Math.max(0, Math.min(80, num(raw.weeklyHours, 40))),
    scheduledDailyHours: Math.max(0, Math.min(24, num(raw.scheduledDailyHours, 8))),
    scheduledMonthlyHours: Math.max(0, Math.min(400, num(raw.scheduledMonthlyHours, 0))),
    attendanceRateOk: raw.attendanceRateOk !== false,
    annualOtherDeductions: Math.max(0, Math.floor(num(raw.annualOtherDeductions, 0))),
    jobDescription: String(raw.jobDescription || '').slice(0, 200),
    workPlace: String(raw.workPlace || '').slice(0, 200),
    contractType: String(raw.contractType || '').slice(0, 100),
  };
}
function payrollLegalDow(date) { return new Date(String(date) + 'T00:00:00Z').getUTCDay(); }
function payrollLegalAddMonths(date, months) {
  const [y, m, d] = String(date).split('-').map(Number);
  const idx = y * 12 + (m - 1) + months;
  const ny = Math.floor(idx / 12), nm = (idx % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return ny + '-' + String(nm).padStart(2, '0') + '-' + String(Math.min(d, last)).padStart(2, '0');
}
function payrollLegalAddDays(date, days) {
  const dt = new Date(String(date) + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}
const PAYROLL_PAID_LEAVE_NORMAL = [10, 11, 12, 14, 16, 18, 20];
const PAYROLL_PAID_LEAVE_PROPORTIONAL = {
  4: [7, 8, 9, 10, 12, 13, 15], 3: [5, 6, 6, 8, 9, 10, 11],
  2: [3, 4, 4, 5, 6, 6, 7], 1: [1, 2, 2, 2, 3, 3, 3],
};
function payrollPaidLeaveGrantDays(profile, step) {
  const i = Math.min(step, 6);
  if (profile.weeklyDays >= 5 || profile.weeklyHours >= 30) return PAYROLL_PAID_LEAVE_NORMAL[i];
  const table = PAYROLL_PAID_LEAVE_PROPORTIONAL[Math.max(1, Math.min(4, Math.floor(profile.weeklyDays) || 1))];
  return table[i];
}
function payrollPaidLeaveBalance(staffId, asOf) {
  const p = payrollLegalEnsure();
  const profile = payrollProfileOf(staffId);
  const today = asOf || payrollLegalToday();
  if (!profile.hireDate) return { hireDate: '', grantedTotal: null, takenTotal: 0, balance: null, nextGrantDate: null, nextGrantDays: null, lots: [], unrecorded: true };
  const lots = [];
  for (let step = 0; step < 60; step++) {
    const grantDate = payrollLegalAddMonths(profile.hireDate, 6 + step * 12);
    if (grantDate > today) {
      return finishPaidLeave(p, staffId, lots, today, grantDate, profile.attendanceRateOk ? payrollPaidLeaveGrantDays(profile, step) : 0);
    }
    lots.push({ grantDate, days: profile.attendanceRateOk ? payrollPaidLeaveGrantDays(profile, step) : 0,
      expiresDate: payrollLegalAddMonths(grantDate, 24) });
  }
  return finishPaidLeave(p, staffId, lots, today, null, null);
}
function finishPaidLeave(p, staffId, lots, today, nextGrantDate, nextGrantDays) {
  const taken = (p.paidLeave || []).filter((x) => x.staffId === staffId && String(x.date || '') <= today)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const lotState = lots.map((lot) => ({ ...lot, remaining: lot.days }));
  let takenTotal = 0;
  for (const rec of taken) {
    let rest = Math.max(0, Number(rec.days) || 0);
    takenTotal += rest;
    for (const lot of lotState) {
      if (rest <= 0) break;
      if (lot.grantDate > rec.date || lot.expiresDate <= rec.date) continue;
      const use = Math.min(lot.remaining, rest);
      lot.remaining -= use; rest -= use;
    }
  }
  const balance = lotState.filter((lot) => lot.expiresDate > today).reduce((a, lot) => a + lot.remaining, 0);
  return { hireDate: payrollProfileOf(staffId).hireDate,
    grantedTotal: lots.reduce((a, lot) => a + lot.days, 0), takenTotal,
    balance: Math.round(balance * 10) / 10, nextGrantDate, nextGrantDays,
    lots: lotState, unrecorded: false };
}
function payrollLegalHourlyBase(staffId, shift) {
  const rate = payrollLegalRateOf(staffId);
  if (rate && rate.type === 'monthly') {
    const hours = payrollProfileOf(staffId).scheduledMonthlyHours;
    return hours > 0 ? rate.amount / hours : null;
  }
  const r = payrollLegalHourlyRate(staffId, payrollLegalDayType(shift.date));
  return r == null ? null : r;
}
function payrollLegalPremium(staffId, shifts) {
  const legal = payrollLegalSettings();
  const sorted = [...shifts].sort((a, b) => String(a.date).localeCompare(String(b.date))
    || String(a.start || '').localeCompare(String(b.start || '')));
  const items = sorted.map((sh) => ({ sh, work: payrollLegalWorkMinutes(sh),
    rate: payrollLegalHourlyBase(staffId, sh),
    holiday: payrollLegalDow(sh.date) === Number(legal.statutoryHolidayDow),
    dailyOt: 0, weeklyOt: 0, holidayMin: 0, nightMin: 0 }));
  for (const it of items) if (it.holiday) it.holidayMin = it.work;
  const byDate = {};
  for (const it of items) if (!it.holiday) (byDate[it.sh.date] = byDate[it.sh.date] || []).push(it);
  for (const list of Object.values(byDate)) {
    let excess = Math.max(0, list.reduce((a, x) => a + x.work, 0) - 480);
    for (let i = list.length - 1; i >= 0 && excess > 0; i--) {
      const use = Math.min(list[i].work, excess);
      list[i].dailyOt = use; excess -= use;
    }
  }
  const byWeek = {};
  for (const it of items) {
    if (it.holiday) continue;
    const diff = (payrollLegalDow(it.sh.date) - Number(legal.weekStartDow) + 7) % 7;
    const key = payrollLegalAddDays(it.sh.date, -diff);
    (byWeek[key] = byWeek[key] || []).push(it);
  }
  for (const list of Object.values(byWeek)) {
    let cumulative = 0;
    for (const it of list) {
      const counted = it.work - it.dailyOt;
      const over = Math.max(0, cumulative + counted - 2400);
      it.weeklyOt = Math.min(counted, over);
      cumulative += counted;
    }
  }
  const nightAlready = ensurePayroll().nightPremium && ensurePayroll().nightPremium.enabled;
  let overtimeMinutes = 0, holidayMinutes = 0, nightMinutes = 0;
  let overtimePay = 0, holidayPay = 0, nightPay = 0, rateUnrecorded = false;
  for (const it of items) {
    const ot = it.dailyOt + it.weeklyOt;
    overtimeMinutes += ot; holidayMinutes += it.holidayMin;
    if (!nightAlready) it.nightMin = payrollLegalNightMinutes(it.sh);
    nightMinutes += it.nightMin;
    if ((ot > 0 || it.holidayMin > 0 || it.nightMin > 0) && !(it.rate > 0)) rateUnrecorded = true;
    if (it.rate > 0) {
      overtimePay += it.rate * ot / 60 * Number(legal.overtimePercent) / 100;
      holidayPay += it.rate * it.holidayMin / 60 * Number(legal.holidayPercent) / 100;
      nightPay += it.rate * it.nightMin / 60 * Number(legal.nightPercent) / 100;
    }
  }
  return { overtimeMinutes, holidayMinutes, nightMinutes,
    overtimePay: Math.round(overtimePay), holidayPay: Math.round(holidayPay),
    nightPay: Math.round(nightPay), rateUnrecorded };
}
function payrollEmploymentDeductionMonthly(a) {
  if (a <= 158333) return 54167;
  if (a <= 299999) return Math.ceil(a * 0.30 + 6667);
  if (a <= 549999) return Math.ceil(a * 0.20 + 36667);
  if (a <= 708330) return Math.ceil(a * 0.10 + 91667);
  return 162500;
}
function payrollTaxBracketMonthly(b) {
  if (b <= 0) return 0;
  if (b <= 162500) return b * 0.05105;
  if (b <= 275000) return b * 0.10210 - 8296;
  if (b <= 579166) return b * 0.20420 - 36374;
  if (b <= 750000) return b * 0.23483 - 54113;
  if (b <= 1500000) return b * 0.33693 - 130688;
  if (b <= 3333333) return b * 0.40840 - 237893;
  return b * 0.45945 - 408061;
}
function payrollWithholdingKou(taxableAfterSocial, profile) {
  const legal = payrollLegalSettings();
  const a = Math.max(0, taxableAfterSocial);
  const deductions = payrollEmploymentDeductionMonthly(a)
    + Number(legal.basicDeductionMonthly)
    + Number(legal.dependentDeductionMonthly) * (profile.dependents + (profile.spouseDeduction ? 1 : 0));
  const b = Math.max(0, a - deductions);
  return Math.max(0, Math.round(payrollTaxBracketMonthly(b) / 10) * 10);
}
function payrollWithholdingOtsu(taxableAfterSocial, profile) {
  const a = Math.max(0, taxableAfterSocial);
  let tax;
  if (a < 105000) tax = Math.floor(a * 0.03063);
  else if (a > 740000) {
    tax = a < 1710000
      ? Math.floor(259200 + (a - 740000) * 0.4084)
      : Math.floor(655400 + (a - 1710000) * 0.45945);
  } else {
    const step = a <= 220999 ? 2000 : 3000;
    const min = a <= 220999 ? 105000 : 221000;
    const base = a === 740000 ? 740000 : a - ((a - min) % step);
    const legal = payrollLegalSettings();
    const calc = (x) => {
      const income = Math.max(0, x - payrollEmploymentDeductionMonthly(x) - Number(legal.basicDeductionMonthly));
      if (income <= 162500) return Math.floor(income * 0.05);
      if (income <= 275000) return Math.floor(income * 0.10 - 8125);
      if (income <= 579166) return Math.floor(income * 0.20 - 35625);
      if (income <= 750000) return Math.floor(income * 0.23 - 53000);
      if (income <= 1500000) return Math.floor(income * 0.33 - 128000);
      return Math.floor(income * 0.40 - 233000);
    };
    const round100 = (v) => Math.round(v / 100) * 100;
    tax = round100(round100(calc(base * 2.5) - calc(base * 1.5)) * 1.021);
  }
  return Math.max(0, tax - 1610 * profile.dependents);
}
function payrollResidentTaxForMonth(profile, month) {
  if (!profile.residentTaxMonthly) return 0;
  if (!profile.residentTaxStartMonth) return profile.residentTaxMonthly;
  const idx = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
  const diff = idx(month) - idx(profile.residentTaxStartMonth);
  return diff >= 0 && diff < 12 ? profile.residentTaxMonthly : 0;
}
function payrollLegalEnrich(month, summaries, allShifts) {
  const p = payrollLegalEnsure();
  const legal = payrollLegalSettings();
  for (const sum of summaries) {
    const profile = payrollProfileOf(sum.staffId);
    sum.profile = profile;
    sum.paidLeave = payrollPaidLeaveBalance(sum.staffId, payrollLegalAddDays(payrollLegalAddMonths(month + '-01', 1), -1));
    if (sum.staffId === 'owner') {
      sum.grossTotal = sum.total; sum.netTotal = sum.total;
      sum.legal = { ownerExcluded: true, overtimeMinutes: 0, overtimePay: 0, holidayMinutes: 0, holidayPay: 0,
        nightMinutes: 0, nightPay: 0, paidLeaveDays: 0, paidLeavePay: 0,
        insuranceEmployee: 0, insuranceEmployer: 0, insuranceBreakdown: {},
        residentTax: 0, incomeTax: 0, deductionsTotal: 0 };
      continue;
    }
    const mine = (allShifts || []).filter((sh) => sh.staffId === sum.staffId && !payrollShiftAfterRetirement(sh));
    const premium = payrollLegalPremium(sum.staffId, mine);
    const leaveRecords = (p.paidLeave || []).filter((x) => x.staffId === sum.staffId && String(x.date || '').slice(0, 7) === month);
    const paidLeaveDays = leaveRecords.reduce((a, x) => a + Math.max(0, Number(x.days) || 0), 0);
    let paidLeavePay = 0, paidLeaveRateUnrecorded = false;
    const rate = payrollLegalRateOf(sum.staffId);
    if (paidLeaveDays > 0 && !(rate && rate.type === 'monthly')) {
      const hourly = payrollLegalHourlyRate(sum.staffId, 'weekday');
      if (hourly > 0 && profile.scheduledDailyHours > 0) {
        paidLeavePay = Math.round(hourly * profile.scheduledDailyHours * paidLeaveDays);
      } else paidLeaveRateUnrecorded = true;
    }
    const grossTotal = sum.total + premium.overtimePay + premium.holidayPay + premium.nightPay + paidLeavePay;
    const insuranceBase = profile.standardMonthlyRemuneration > 0 ? profile.standardMonthlyRemuneration : Math.max(0, grossTotal);
    const breakdown = {};
    const addInsurance = (key, enrolled, employeeRate, employerRate, base) => {
      breakdown[key] = enrolled
        ? { employee: Math.round(base * Number(employeeRate) / 100), employer: Math.round(base * Number(employerRate) / 100) }
        : { employee: 0, employer: 0 };
    };
    addInsurance('health', profile.healthInsurance, legal.healthRateEmployee, legal.healthRateEmployer, insuranceBase);
    addInsurance('pension', profile.pensionInsurance, legal.pensionRateEmployee, legal.pensionRateEmployer, insuranceBase);
    addInsurance('care', profile.careInsurance, legal.careRateEmployee, legal.careRateEmployer, insuranceBase);
    addInsurance('employment', profile.employmentInsurance, legal.employmentRateEmployee, legal.employmentRateEmployer, Math.max(0, grossTotal));
    const insuranceEmployee = Object.values(breakdown).reduce((a, x) => a + x.employee, 0);
    const insuranceEmployer = Object.values(breakdown).reduce((a, x) => a + x.employer, 0);
    const residentTax = payrollResidentTaxForMonth(profile, month);
    const taxableAfterSocial = Math.max(0, grossTotal - insuranceEmployee);
    const incomeTax = grossTotal > 0
      ? (profile.taxColumn === 'otsu' ? payrollWithholdingOtsu(taxableAfterSocial, profile)
        : payrollWithholdingKou(taxableAfterSocial, profile)) : 0;
    const deductionsTotal = insuranceEmployee + residentTax + incomeTax;
    sum.grossTotal = grossTotal;
    sum.netTotal = grossTotal - deductionsTotal;
    sum.total = sum.netTotal;
    sum.legal = { ...premium, paidLeaveDays, paidLeavePay, paidLeaveRateUnrecorded,
      insuranceBase, insuranceBaseIsStandard: profile.standardMonthlyRemuneration > 0,
      insuranceBreakdown: breakdown, insuranceEmployee, insuranceEmployer,
      residentTax, incomeTax, taxableAfterSocial, deductionsTotal };
  }
  return summaries;
}
function payrollLegalStaffCount() {
  return ensureStaffAccounts().filter((s) => s.enabled !== false && !staffRetired(s)).length;
}
function payrollLegalMeta(month) {
  const p = payrollLegalEnsure();
  const count = payrollLegalStaffCount();
  return { legalSettings: payrollLegalSettings(),
    profiles: Object.fromEntries(payrollLegalPeople().map((person) => [person.id, payrollProfileOf(person.id)])),
    paidLeaveRecords: [...(p.paidLeave || [])].sort((a, b) => String(b.date).localeCompare(String(a.date))),
    staffCount: count,
    workRulesWarning: count >= 10
      ? 'スタッフが10人以上います。就業規則を作成し、労働基準監督署へ届け出る必要があります。'
      : count >= 8 ? 'スタッフが10人に近づいています（現在' + count + '人）。10人以上になると就業規則の作成・届け出が必要です。' : '',
    unprintedDocuments: payrollUnprintedDocuments(),
    unprintedDocumentCount: payrollUnprintedDocuments().length,
    legalNote: '税額表・保険料率は年度で変わります。最新の税額表・料率を確認し、設定で直してください。' };
}
function payrollEmploymentDeductionAnnual(a) {
  if (a <= 1900000) return Math.min(a, 650000);
  if (a <= 3600000) return Math.ceil(a * 0.30 + 80000);
  if (a <= 6600000) return Math.ceil(a * 0.20 + 440000);
  if (a <= 8500000) return Math.ceil(a * 0.10 + 1100000);
  return 1950000;
}
function payrollAnnualTax(taxable) {
  const b = Math.max(0, Math.floor(taxable / 1000) * 1000);
  let tax;
  if (b <= 1950000) tax = b * 0.05;
  else if (b <= 3300000) tax = b * 0.10 - 97500;
  else if (b <= 6950000) tax = b * 0.20 - 427500;
  else if (b <= 9000000) tax = b * 0.23 - 636000;
  else if (b <= 18000000) tax = b * 0.33 - 1536000;
  else if (b <= 40000000) tax = b * 0.40 - 2796000;
  else tax = b * 0.45 - 4796000;
  return Math.max(0, Math.floor(Math.max(0, tax) * 1.021 / 100) * 100);
}
function payrollYearEnd(year, staffId) {
  const legal = payrollLegalSettings();
  const profile = payrollProfileOf(staffId);
  let gross = 0, socialEmployee = 0, socialEmployer = 0, withheld = 0, resident = 0, net = 0;
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const month = year + '-' + String(m).padStart(2, '0');
    const sum = payrollLegalMonthSummaries(month).find((x) => x.staffId === staffId);
    if (!sum) continue;
    months.push({ month, gross: sum.grossTotal || 0, incomeTax: (sum.legal || {}).incomeTax || 0,
      socialEmployee: (sum.legal || {}).insuranceEmployee || 0, net: sum.netTotal || 0 });
    gross += sum.grossTotal || 0;
    socialEmployee += (sum.legal || {}).insuranceEmployee || 0;
    socialEmployer += (sum.legal || {}).insuranceEmployer || 0;
    withheld += (sum.legal || {}).incomeTax || 0;
    resident += (sum.legal || {}).residentTax || 0;
    net += sum.netTotal || 0;
  }
  const employmentDeduction = payrollEmploymentDeductionAnnual(gross);
  const deductions = employmentDeduction + socialEmployee + Number(legal.basicDeductionAnnual)
    + Number(legal.dependentDeductionAnnual) * profile.dependents
    + (profile.spouseDeduction ? Number(legal.spouseDeductionAnnual) : 0)
    + profile.annualOtherDeductions;
  const taxable = Math.max(0, gross - deductions);
  const annualTax = payrollAnnualTax(taxable);
  return { year, staffId, staffName: payrollLegalPersonName(staffId), profile, months,
    gross, employmentDeduction, socialEmployee, socialEmployer, withheld, resident, net,
    basicDeduction: Number(legal.basicDeductionAnnual),
    dependentDeduction: Number(legal.dependentDeductionAnnual) * profile.dependents,
    spouseDeduction: profile.spouseDeduction ? Number(legal.spouseDeductionAnnual) : 0,
    otherDeductions: profile.annualOtherDeductions,
    taxable, annualTax, difference: withheld - annualTax };
}
function payrollLegalYen(v) { return '¥' + Math.round(Number(v) || 0).toLocaleString('ja-JP'); }
function payrollLegalHm(min) { return Math.floor(min / 60) + '時間' + String(Math.round(min % 60)).padStart(2, '0') + '分'; }
function payrollLegalDocument(kind, month, staffId, year) {
  const shopName = (db.settings && db.settings.shopName) || '未記録';
  const summaries = payrollLegalMonthSummaries(month);
  const targets = staffId ? summaries.filter((x) => x.staffId === staffId) : summaries;
  const lines = [];
  const note = '※税額表・保険料率は年度で変わります。最新の税額表・料率を確認してください。未設定の項目は「未記録」と表示しています。';
  if (kind === 'payslip') {
    lines.push(month + ' 給与明細（' + shopName + '）', note);
    for (const s of targets) {
      const l = s.legal || {};
      lines.push('', '■ ' + s.staffName + ' 様',
        '【支給】基本給 ' + payrollLegalYen(s.basePay)
        + '／残業割増 ' + payrollLegalYen(l.overtimePay) + '（' + payrollLegalHm(l.overtimeMinutes || 0) + '）'
        + '／法定休日割増 ' + payrollLegalYen(l.holidayPay)
        + '／深夜割増 ' + payrollLegalYen((s.nightPremiumTotal || 0) + (l.nightPay || 0))
        + '／有給 ' + payrollLegalYen(l.paidLeavePay) + '（' + (l.paidLeaveDays || 0) + '日）'
        + '／手当 ' + payrollLegalYen(s.allowanceTotal)
        + '／ボーナス ' + payrollLegalYen(s.bonusTotal)
        + '／その他控除（勤務記録） ' + payrollLegalYen(s.deductionTotal),
        '支給合計（総支給額） ' + payrollLegalYen(s.grossTotal),
        '【控除】健康保険 ' + payrollLegalYen(((l.insuranceBreakdown || {}).health || {}).employee)
        + '／厚生年金 ' + payrollLegalYen(((l.insuranceBreakdown || {}).pension || {}).employee)
        + '／介護保険 ' + payrollLegalYen(((l.insuranceBreakdown || {}).care || {}).employee)
        + '／雇用保険 ' + payrollLegalYen(((l.insuranceBreakdown || {}).employment || {}).employee)
        + '／所得税（源泉徴収） ' + payrollLegalYen(l.incomeTax)
        + '／住民税 ' + payrollLegalYen(l.residentTax),
        '控除合計 ' + payrollLegalYen(l.deductionsTotal),
        '差引支給額 ' + payrollLegalYen(s.netTotal),
        '勤務 ' + s.days + '日・' + payrollLegalHm(s.workMinutes)
        + '／有給残 ' + (s.paidLeave && s.paidLeave.balance != null ? s.paidLeave.balance + '日' : '未記録（入社日未登録）'));
    }
  } else if (kind === 'attendance') {
    lines.push(month + ' 出勤簿（' + shopName + '）', '保存期間：労働関係書類は原則5年（当面3年）保存してください。', note);
    for (const s of targets) {
      lines.push('', '■ ' + s.staffName + '（入社日 ' + (s.profile.hireDate || '未記録') + '）');
      const mine = payrollLegalMonthShifts(month).filter((sh) => sh.staffId === s.staffId);
      if (!mine.length) lines.push('　勤務記録なし');
      for (const sh of mine) {
        lines.push('　' + sh.date + ' ' + (sh.start || '未記録') + '〜' + (sh.end || '勤務中')
          + ' 休憩' + (sh.breakMinutes || 0) + '分 勤務' + payrollLegalHm(payrollLegalWorkMinutes(sh))
          + (sh.note ? ' ' + sh.note : ''));
      }
      const leave = (payrollLegalEnsure().paidLeave || []).filter((x) => x.staffId === s.staffId && String(x.date).slice(0, 7) === month);
      for (const x of leave) lines.push('　' + x.date + ' 年次有給休暇 ' + x.days + '日' + (x.note ? ' ' + x.note : ''));
      lines.push('　合計 勤務' + s.days + '日・' + payrollLegalHm(s.workMinutes)
        + '／残業' + payrollLegalHm((s.legal || {}).overtimeMinutes || 0)
        + '／有給残 ' + (s.paidLeave && s.paidLeave.balance != null ? s.paidLeave.balance + '日' : '未記録'));
    }
  } else if (kind === 'ledger') {
    lines.push(month + ' 賃金台帳（' + shopName + '）', '保存期間：賃金台帳は原則5年（当面3年）保存してください。', note);
    for (const s of targets) {
      const l = s.legal || {};
      lines.push('', '■ ' + s.staffName + '（入社日 ' + (s.profile.hireDate || '未記録') + '）',
        '　勤務日数 ' + s.days + '日／勤務時間 ' + payrollLegalHm(s.workMinutes)
        + '／残業時間 ' + payrollLegalHm(l.overtimeMinutes || 0)
        + '／法定休日労働 ' + payrollLegalHm(l.holidayMinutes || 0)
        + '／深夜労働 ' + payrollLegalHm((s.nightMinutes || 0) + (l.nightMinutes || 0)),
        '　基本給 ' + payrollLegalYen(s.basePay) + '／残業割増 ' + payrollLegalYen(l.overtimePay)
        + '／法定休日割増 ' + payrollLegalYen(l.holidayPay)
        + '／深夜割増 ' + payrollLegalYen((s.nightPremiumTotal || 0) + (l.nightPay || 0))
        + '／有給 ' + payrollLegalYen(l.paidLeavePay)
        + '／手当 ' + payrollLegalYen(s.allowanceTotal) + '／ボーナス ' + payrollLegalYen(s.bonusTotal),
        '　総支給額 ' + payrollLegalYen(s.grossTotal)
        + '／社会保険料（本人） ' + payrollLegalYen(l.insuranceEmployee)
        + '／所得税 ' + payrollLegalYen(l.incomeTax) + '／住民税 ' + payrollLegalYen(l.residentTax)
        + '／控除合計 ' + payrollLegalYen(l.deductionsTotal)
        + '／差引支給額 ' + payrollLegalYen(s.netTotal));
    }
  } else if (kind === 'contract') {
    const s = targets[0];
    if (!s) return '対象のスタッフが見つかりません。';
    const p = s.profile, legal = payrollLegalSettings();
    const rate = payrollLegalRateOf(s.staffId);
    const wage = rate && rate.type === 'monthly' ? '月給 ' + payrollLegalYen(rate.amount)
      : '時給 平日' + payrollLegalYen(payrollLegalHourlyRate(s.staffId, 'weekday'))
        + '／土日' + payrollLegalYen(payrollLegalHourlyRate(s.staffId, 'weekend'))
        + '／祝日' + payrollLegalYen(payrollLegalHourlyRate(s.staffId, 'holiday'));
    lines.push('労働条件通知書', '',
      '事業場名：' + shopName,
      '氏名：' + s.staffName + ' 様',
      '入社日：' + (p.hireDate || '未記録'),
      '雇用形態：' + (p.contractType || '未記録'),
      '業務内容：' + (p.jobDescription || '未記録'),
      '就業場所：' + (p.workPlace || '未記録'),
      '所定労働日数：週' + p.weeklyDays + '日（週' + p.weeklyHours + '時間）',
      '所定労働時間：1日' + p.scheduledDailyHours + '時間',
      '休憩時間：労働時間が6時間を超える場合は45分以上、8時間を超える場合は1時間以上',
      '休日：法定休日は' + ['日', '月', '火', '水', '木', '金', '土'][Number(legal.statutoryHolidayDow)] + '曜日、その他シフトによる',
      '賃金：' + wage,
      '割増賃金：時間外労働 ' + legal.overtimePercent + '%増し／深夜労働 ' + legal.nightPercent + '%増し／法定休日労働 ' + legal.holidayPercent + '%増し',
      '賃金締切日・支払日：締め日 ' + (ensurePayroll().payday.closingDay === 0 ? '月末' : ensurePayroll().payday.closingDay + '日')
        + '／支払日 ' + (ensurePayroll().payday.payMonthOffset ? '翌月' : '当月')
        + (ensurePayroll().payday.payDay === 0 ? '月末' : ensurePayroll().payday.payDay + '日'),
      '年次有給休暇：入社日から6か月継続勤務し、全労働日の8割以上出勤した場合に法定日数を付与します（週の勤務日数・時間により比例付与の場合があります）。',
      '社会保険・雇用保険：健康保険' + (p.healthInsurance ? '加入' : '未加入')
        + '／厚生年金' + (p.pensionInsurance ? '加入' : '未加入')
        + '／介護保険' + (p.careInsurance ? '加入' : '未加入')
        + '／雇用保険' + (p.employmentInsurance ? '加入' : '未加入'),
      '退職・解雇：退職を希望する場合は原則として14日前までに申し出てください。解雇は労働基準法その他の法令に従います。',
      '', '上記の労働条件を確認しました。', '', '事業主署名：＿＿＿＿＿＿＿＿＿＿　　労働者署名：＿＿＿＿＿＿＿＿＿＿',
      '', note, '※雇入れ時にこの書面を渡し、控えを保存してください。未記録の項目は入れてから渡してください。');
  } else if (kind === 'rules') {
    const legal = payrollLegalSettings();
    lines.push(shopName + ' 就業規則（雛形）', '',
      '第1条（目的）この規則は、' + shopName + '（以下「事業場」）の労働者の労働条件、服務規律その他の就業に関する事項を定める。',
      '第2条（適用範囲）この規則は、事業場に雇用されるすべての労働者に適用する。',
      '第3条（労働時間・休憩）所定労働時間は原則として1日8時間以内、1週40時間以内とし、休憩は労働時間が6時間を超える場合は45分以上、8時間を超える場合は1時間以上とする。始業・終業時刻はシフト表により定める。',
      '第4条（休日）法定休日は' + ['日', '月', '火', '水', '木', '金', '土'][Number(legal.statutoryHolidayDow)] + '曜日とし、その他の休日はシフト表により定める。',
      '第5条（時間外・休日・深夜労働）業務上必要な場合は、労働基準法第36条の協定の範囲内で時間外労働・休日労働を命じることがある。割増賃金は時間外' + legal.overtimePercent + '%、深夜' + legal.nightPercent + '%、法定休日' + legal.holidayPercent + '%とする。',
      '第6条（年次有給休暇）入社日から6か月継続勤務し、全労働日の8割以上出勤した労働者に、法定の年次有給休暇を付与する。週の勤務日数・時間により比例付与となる場合がある。',
      '第7条（賃金）賃金は時給制又は月給制とし、金額は労働条件通知書に定める。締切日・支払日は労働条件通知書に定める。',
      '第8条（服務規律）労働者は、業務上の指示に従い、職場の秩序を守り、顧客情報・個人情報を外部に漏らしてはならない。',
      '第9条（退職・解雇）退職を希望する場合は原則14日前までに申し出る。解雇は労働基準法その他の法令に従う。',
      '第10条（その他）この規則に定めのない事項は、労働基準法その他の法令による。',
      '', '附則：この規則は　　年　　月　　日から施行する。',
      '', '【労働者代表の意見書】',
      '就業規則の作成・変更について、労働者の過半数を代表する者として意見を述べます。',
      '意見：＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿',
      '＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿＿',
      '労働者代表氏名：＿＿＿＿＿＿＿＿＿＿　選出方法：＿＿＿＿＿＿＿＿＿＿',
      '事業主氏名：＿＿＿＿＿＿＿＿＿＿',
      '', '※常時10人以上の労働者を使用する場合は、労働者代表の意見を聴き、意見書を添えて労働基準監督署へ届け出てください。雛形のため、実態に合わせて直し、最新の法令を確認してください。');
  } else if (kind === 'withholding') {
    const ids = staffId ? [staffId] : payrollLegalPeople().filter((x) => x.id !== 'owner').map((x) => x.id);
    lines.push(year + '年分 年末調整・源泉徴収票（' + shopName + '）', note);
    for (const id of ids) {
      const y = payrollYearEnd(year, id);
      lines.push('', '■ ' + y.staffName + ' 様',
        '支払金額（総支給額） ' + payrollLegalYen(y.gross),
        '給与所得控除 ' + payrollLegalYen(y.employmentDeduction),
        '社会保険料控除 ' + payrollLegalYen(y.socialEmployee),
        '基礎控除 ' + payrollLegalYen(y.basicDeduction)
        + '／扶養控除 ' + payrollLegalYen(y.dependentDeduction)
        + '／配偶者控除 ' + payrollLegalYen(y.spouseDeduction)
        + '／その他の控除 ' + payrollLegalYen(y.otherDeductions),
        '課税所得 ' + payrollLegalYen(y.taxable),
        '年税額 ' + payrollLegalYen(y.annualTax),
        '源泉徴収済み額 ' + payrollLegalYen(y.withheld),
        y.difference >= 0 ? '年末調整による還付額 ' + payrollLegalYen(y.difference)
          : '年末調整による追加徴収額 ' + payrollLegalYen(-y.difference),
        '住民税（特別徴収・年合計） ' + payrollLegalYen(y.resident),
        '【源泉徴収票の記載】支払金額 ' + payrollLegalYen(y.gross)
        + '／給与所得控除後の金額 ' + payrollLegalYen(Math.max(0, y.gross - y.employmentDeduction))
        + '／所得控除の額の合計額 ' + payrollLegalYen(y.socialEmployee + y.basicDeduction + y.dependentDeduction + y.spouseDeduction + y.otherDeductions)
        + '／源泉徴収税額 ' + payrollLegalYen(y.annualTax),
        '住所・生年月日・マイナンバー：未記録（源泉徴収票の正式様式へ転記する際に入力してください）');
    }
  } else {
    return '書面の種類を指定してください。';
  }
  return lines.join('\n');
}

const PAYROLL_PRINT_KINDS = { payslip: '給与明細', attendance: '出勤簿', ledger: '賃金台帳' };
function payrollDocumentMonths() {
  const p = payrollLegalEnsure();
  const months = new Set();
  for (const sh of p.shifts || []) if (/^\d{4}-\d{2}/.test(String(sh.date || ''))) months.add(String(sh.date).slice(0, 7));
  for (const bn of p.bonuses || []) if (/^\d{4}-\d{2}$/.test(String(bn.month || ''))) months.add(bn.month);
  for (const x of p.paidLeave || []) if (/^\d{4}-\d{2}/.test(String(x.date || ''))) months.add(String(x.date).slice(0, 7));
  const current = payrollLegalToday().slice(0, 7);
  return [...months].filter((m) => m <= current).sort();
}
function payrollUnprintedDocuments() {
  const p = payrollLegalEnsure();
  const out = [];
  for (const month of payrollDocumentMonths()) {
    for (const kind of Object.keys(PAYROLL_PRINT_KINDS)) {
      if (!p.printedDocuments[kind + ':' + month]) out.push({ kind, kindLabel: PAYROLL_PRINT_KINDS[kind], month });
    }
  }
  return out;
}
function payrollDocumentTextScoped(kind, month, staffId, year, scope) {
  if (!PAYROLL_PRINT_KINDS[kind] || scope === 'month' || !scope) {
    return { text: payrollLegalDocument(kind, month, staffId, year),
      items: PAYROLL_PRINT_KINDS[kind] && !staffId ? [{ kind, month }] : [] };
  }
  let months = payrollDocumentMonths();
  if (scope === 'unprinted') {
    const unprinted = new Set(payrollUnprintedDocuments().filter((x) => x.kind === kind).map((x) => x.month));
    months = months.filter((m) => unprinted.has(m));
  }
  if (!months.length) return { text: PAYROLL_PRINT_KINDS[kind] + '：印刷する分はありません。', items: [] };
  return { text: months.map((m) => payrollLegalDocument(kind, m, staffId, year)).join('\n\n----------------\n\n'),
    items: staffId ? [] : months.map((m) => ({ kind, month: m })) };
}

route('GET', '/api/admin/payroll/document', async (req, res) => {
  if (!needOwner(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const kind = String(q.get('kind') || '');
  if (!['payslip', 'attendance', 'ledger', 'contract', 'rules', 'withholding'].includes(kind)) {
    return send(res, 400, { ok: false, error: '書面の種類を指定してください' });
  }
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.get('month') || ''))
    ? q.get('month') : payrollLegalToday().slice(0, 7);
  const yearRaw = parseInt(q.get('year'), 10);
  const year = yearRaw >= 2000 && yearRaw <= 2100 ? yearRaw : Number(month.slice(0, 4));
  const staffId = String(q.get('staffId') || '');
  if (staffId && !payrollLegalPeople().some((x) => x.id === staffId)) {
    return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  }
  const scope = ['month', 'unprinted', 'all'].includes(String(q.get('scope') || '')) ? String(q.get('scope')) : 'month';
  const scoped = payrollDocumentTextScoped(kind, month, staffId, year, scope);
  send(res, 200, { ok: true, kind, month, year, staffId, scope,
    printItems: scoped.items, text: scoped.text });
});
route('POST', '/api/admin/payroll/profile', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const staffId = String(b.staffId || '');
  if (!payrollLegalPeople().some((x) => x.id === staffId) || staffId === 'owner') {
    return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  }
  if (b.hireDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.hireDate))) {
    return send(res, 400, { ok: false, error: '入社日を正しく入力してください' });
  }
  const p = payrollLegalEnsure();
  p.profiles[staffId] = {
    hireDate: String(b.hireDate || ''), dependents: Math.max(0, Math.min(20, Math.floor(Number(b.dependents) || 0))),
    spouseDeduction: b.spouseDeduction === true, taxColumn: b.taxColumn === 'otsu' ? 'otsu' : 'kou',
    residentTaxMonthly: Math.max(0, Math.floor(Number(b.residentTaxMonthly) || 0)),
    residentTaxStartMonth: /^\d{4}-(0[1-9]|1[0-2])$/.test(String(b.residentTaxStartMonth || '')) ? b.residentTaxStartMonth : '',
    healthInsurance: b.healthInsurance === true, pensionInsurance: b.pensionInsurance === true,
    careInsurance: b.careInsurance === true, employmentInsurance: b.employmentInsurance === true,
    standardMonthlyRemuneration: Math.max(0, Math.floor(Number(b.standardMonthlyRemuneration) || 0)),
    weeklyDays: Math.max(0, Math.min(7, Number(b.weeklyDays) || 0)),
    weeklyHours: Math.max(0, Math.min(80, Number(b.weeklyHours) || 0)),
    scheduledDailyHours: Math.max(0, Math.min(24, Number(b.scheduledDailyHours) || 0)),
    scheduledMonthlyHours: Math.max(0, Math.min(400, Number(b.scheduledMonthlyHours) || 0)),
    attendanceRateOk: b.attendanceRateOk !== false,
    annualOtherDeductions: Math.max(0, Math.floor(Number(b.annualOtherDeductions) || 0)),
    jobDescription: String(b.jobDescription || '').slice(0, 200),
    workPlace: String(b.workPlace || '').slice(0, 200),
    contractType: String(b.contractType || '').slice(0, 100),
  };
  saveDB();
  req.adminLogNote = '給料の法律対応情報を保存「' + payrollLegalPersonName(staffId) + '」';
  send(res, 200, { ok: true, staffId, profile: payrollProfileOf(staffId) });
});
route('POST', '/api/admin/payroll/legal-settings', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = payrollLegalEnsure();
  for (const k of Object.keys(PAYROLL_LEGAL_DEFAULTS)) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || v < 0 || v > 10000000) {
      return send(res, 400, { ok: false, error: '料率・控除額の指定が不正です' });
    }
    p.legal[k] = (k === 'statutoryHolidayDow' || k === 'weekStartDow')
      ? Math.max(0, Math.min(6, Math.floor(v))) : v;
  }
  saveDB();
  req.adminLogNote = '給料の割増率・保険料率・控除額の設定を保存';
  send(res, 200, { ok: true, legalSettings: payrollLegalSettings() });
});
route('POST', '/api/admin/payroll/paid-leave', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const staffId = String(b.staffId || '');
  if (!payrollLegalPeople().some((x) => x.id === staffId) || staffId === 'owner') {
    return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ''))) {
    return send(res, 400, { ok: false, error: '有給取得日を入力してください' });
  }
  const days = Number(b.days);
  if (!Number.isFinite(days) || days <= 0 || days > 31) {
    return send(res, 400, { ok: false, error: '有給日数を入力してください' });
  }
  const p = payrollLegalEnsure();
  const record = { id: uid(), staffId, staffName: payrollLegalPersonName(staffId),
    date: String(b.date), days, note: String(b.note || '').slice(0, 200), createdAt: new Date().toISOString() };
  p.paidLeave.push(record);
  saveDB();
  req.adminLogNote = '有給取得を記録「' + record.staffName + '」' + record.date + ' ' + days + '日';
  send(res, 200, { ok: true, record, balance: payrollPaidLeaveBalance(staffId) });
});
route('POST', '/api/admin/payroll/paid-leave/delete', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = payrollLegalEnsure();
  const idx = p.paidLeave.findIndex((x) => x.id === b.id);
  if (idx < 0) return send(res, 404, { ok: false, error: '有給記録が見つかりません' });
  const [removed] = p.paidLeave.splice(idx, 1);
  saveDB();
  req.adminLogNote = '有給記録を削除「' + (removed.staffName || '') + '」' + removed.date;
  send(res, 200, { ok: true, deleted: { id: removed.id } });
});

route('POST', '/api/admin/payroll/document/printed', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const items = Array.isArray(b.items) ? b.items : [{ kind: b.kind, month: b.month }];
  const p = payrollLegalEnsure();
  let count = 0;
  for (const item of items) {
    const kind = String((item && item.kind) || ''), month = String((item && item.month) || '');
    if (!PAYROLL_PRINT_KINDS[kind] || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return send(res, 400, { ok: false, error: '印刷済みにする書面・月を指定してください' });
    }
    p.printedDocuments[kind + ':' + month] = new Date().toISOString();
    count++;
  }
  saveDB();
  req.adminLogNote = '給料書面を印刷済みに記録（' + count + '件）';
  send(res, 200, { ok: true, count, unprintedDocumentCount: payrollUnprintedDocuments().length,
    unprintedDocuments: payrollUnprintedDocuments() });
});

function payrollCopyText(month) {
  const { shifts, summary, bonuses } = payrollMonthSummary(month);
  const hm = (min) => Math.floor(min / 60) + '時間' + String(min % 60).padStart(2, '0') + '分';
  const lines = ['給料一覧 ' + month.replace('-', '年') + '月', '※残業割増・有給・社会保険・所得税・住民税を計算し、合計は差引支給額です。税額表・料率は最新のものを確認してください。'];
  for (const s of summary) {
    if (!s.workDays && !s.total && !s.bonusTotal) continue;
    lines.push('');
    lines.push('■ ' + s.staffName + (s.retirementDate ? '【退職者・退職日 ' + s.retirementDate + '】' : '') + (s.roleName ? '（' + s.roleName + '）' : '') + (s.hourlyUnset ? ' ※時給未設定' : '')
      + ' 勤務' + s.workDays + '日 ' + hm(s.workMinutes)
      + ' 基本給 ¥' + s.basePay.toLocaleString('ja-JP')
      + (s.nightPremiumTotal ? '（うち深夜割増 ¥' + s.nightPremiumTotal.toLocaleString('ja-JP') + '）' : '')
      + (s.bonusTotal ? ' ボーナス ¥' + s.bonusTotal.toLocaleString('ja-JP') : '')
      + ' 手当 ¥' + s.allowanceTotal.toLocaleString('ja-JP')
      + ' 控除 ¥' + s.deductionTotal.toLocaleString('ja-JP')
      + ' 合計 ¥' + s.total.toLocaleString('ja-JP') + (s.paid ? '（支払い済み）' : ''));
    if (s.legal && !s.legal.ownerExcluded) lines.push('　残業割増 ¥' + s.legal.overtimePay.toLocaleString('ja-JP') + '／法定休日割増 ¥' + s.legal.holidayPay.toLocaleString('ja-JP') + '／有給 ¥' + s.legal.paidLeavePay.toLocaleString('ja-JP') + '／総支給額 ¥' + s.grossTotal.toLocaleString('ja-JP') + '／社会保険 ¥' + s.legal.insuranceEmployee.toLocaleString('ja-JP') + '／所得税 ¥' + s.legal.incomeTax.toLocaleString('ja-JP') + '／住民税 ¥' + s.legal.residentTax.toLocaleString('ja-JP') + '／差引支給額 ¥' + s.netTotal.toLocaleString('ja-JP'));
    const bank = (ensurePayroll().bankAccounts || {})[s.staffId];
    lines.push('　振込口座：' + (bank && bank.number ? bank.bank + ' ' + bank.branch + ' ' + bank.type + ' ' + bank.number + ' ' + bank.holder : '口座未登録'));
    lines.push('　平日 ' + hm(s.byDayType.weekday.minutes) + ' ¥' + s.byDayType.weekday.pay.toLocaleString('ja-JP')
      + '／土日 ' + hm(s.byDayType.weekend.minutes) + ' ¥' + s.byDayType.weekend.pay.toLocaleString('ja-JP')
      + '／祝日 ' + hm(s.byDayType.holiday.minutes) + ' ¥' + s.byDayType.holiday.pay.toLocaleString('ja-JP'));
    for (const bn of bonuses.filter((x) => x.staffId === s.staffId)) {
      lines.push('　ボーナス ¥' + Number(bn.amount).toLocaleString('ja-JP') + (bn.note ? '（' + bn.note + '）' : ''));
    }
    for (const sh of shifts.filter((x) => x.staffId === s.staffId)) {
      const calc = shiftPayOf(sh);
      lines.push('　' + sh.date + '（' + PAYROLL_DAY_LABEL[calc.dayType] + '） ' + sh.start + '〜' + (sh.end || '勤務中')
        + ' 休憩' + (sh.breakMinutes || 0) + '分 勤務' + hm(calc.minutes)
        + (s.rateType === 'monthly' ? '' : ' ¥' + (calc.base + calc.nightPremium).toLocaleString('ja-JP')
          + (calc.nightPremium ? '（深夜割増 ¥' + calc.nightPremium.toLocaleString('ja-JP') + '）' : ''))
        + (sh.allowance ? ' 手当¥' + Number(sh.allowance).toLocaleString('ja-JP') + (sh.allowanceNote ? '（' + sh.allowanceNote + '）' : '') : '')
        + (sh.deduction ? ' 控除¥' + Number(sh.deduction).toLocaleString('ja-JP') + (sh.deductionNote ? '（' + sh.deductionNote + '）' : '') : '')
        + (sh.note ? ' ' + sh.note : ''));
    }
  }
  return lines.join('\n');
}
route('GET', '/api/admin/payroll/copy', async (req, res) => {
  if (!needOwner(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const month = isMonthKey(q.get('month')) ? q.get('month') : jstDateKey(new Date()).slice(0, 7);
  send(res, 200, { ok: true, month, text: payrollCopyText(month) });
});


/* ボーナス（支給月で集計に含める。オーナーのみ） */
route('POST', '/api/admin/payroll/bonus', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = ensurePayroll();
  const now = new Date().toISOString();
  const existing = b.id ? (p.bonuses || []).find((x) => x.id === b.id) : null;
  if (b.id && !existing) return send(res, 404, { ok: false, error: 'ボーナスが見つかりません' });
  const staffId = String(b.staffId || (existing && existing.staffId) || '');
  if (!payrollStaffName(staffId)) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  const month = String(b.month || (existing && existing.month) || '');
  if (!isMonthKey(month)) return send(res, 400, { ok: false, error: '支給月を指定してください' });
  const amount = Math.floor(Number(b.amount != null ? b.amount : (existing && existing.amount)));
  if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) return send(res, 400, { ok: false, error: 'ボーナス額を入力してください' });
  const note = String(b.note != null ? b.note : (existing ? existing.note : '') || '').slice(0, 200);
  if (existing) {
    Object.assign(existing, { staffId, staffName: payrollStaffName(staffId), month, amount, note, updatedAt: now });
    req.adminLogNote = 'ボーナスを編集「' + existing.staffName + '」' + month;
    saveDB();
    return send(res, 200, { ok: true, bonus: existing });
  }
  const bonus = { id: uid(), staffId, staffName: payrollStaffName(staffId), month, amount, note, createdAt: now, updatedAt: now };
  p.bonuses.push(bonus);
  req.adminLogNote = 'ボーナスを登録「' + bonus.staffName + '」' + month;
  saveDB();
  send(res, 200, { ok: true, bonus });
});
route('POST', '/api/admin/payroll/bonus/delete', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const p = ensurePayroll();
  const bonus = (p.bonuses || []).find((x) => x.id === b.id);
  if (!bonus) return send(res, 404, { ok: false, error: 'ボーナスが見つかりません' });
  p.bonuses = p.bonuses.filter((x) => x.id !== bonus.id);
  req.adminLogNote = 'ボーナスを削除「' + bonus.staffName + '」' + bonus.month;
  saveDB();
  send(res, 200, { ok: true, deleted: { id: bonus.id } });
});
/* 振込口座（オーナーのみ。操作ログに口座番号は残さない） */
route('POST', '/api/admin/payroll/bank-account', async (req, res) => {
  if (!needOwner(req, res)) return;
  const b = await readBody(req);
  const staffId = String(b.staffId || '');
  if (!payrollStaffName(staffId)) return send(res, 404, { ok: false, error: 'スタッフが見つかりません' });
  const type = ['普通', '当座'].includes(b.type) ? b.type : '普通';
  const number = String(b.number || '').trim().slice(0, 20);
  if (number && !/^[0-9-]+$/.test(number)) return send(res, 400, { ok: false, error: '口座番号は数字とハイフンで入力してください' });
  const p = ensurePayroll();
  p.bankAccounts[staffId] = {
    bank: String(b.bank || '').trim().slice(0, 50), branch: String(b.branch || '').trim().slice(0, 50),
    type, number, holder: String(b.holder || '').trim().slice(0, 50),
  };
  req.adminLogNote = '振込口座を保存「' + payrollStaffName(staffId) + '」';
  saveDB();
  send(res, 200, { ok: true, bankAccounts: p.bankAccounts });
});
/* 給料日バナー（オーナーだけ）：次の給料日・対象期間・合計。
   当日は確定（実績合計）、それより前は予想（実績＋残りのシフト予定） */
function payrollPeriodTotals(periodStart, periodEnd, forecastFrom) {
  const p = ensurePayroll();
  const inPeriod = (d) => d >= periodStart && d <= periodEnd;
  const shifts = p.shifts.filter((sh) => inPeriod(String(sh.date || '')) && !payrollShiftAfterRetirement(sh));
  const staffIds = new Set(shifts.map((sh) => sh.staffId));
  let scheduled = [];
  if (forecastFrom) {
    scheduled = ensureShiftSchedule().filter((e) => e.type === 'work' && inPeriod(String(e.date || ''))
      && !(staffRetirementDateOf(e.staffId) && e.date >= staffRetirementDateOf(e.staffId))
      && e.date >= forecastFrom
      && !shifts.some((sh) => sh.staffId === e.staffId && sh.date === e.date));
    for (const e of scheduled) staffIds.add(e.staffId);
  }
  let total = 0;
  const perStaff = {};
  for (const staffId of staffIds) {
    const mine = shifts.filter((sh) => sh.staffId === staffId);
    const mySched = scheduled.filter((e) => e.staffId === staffId);
    let sum = 0;
    if (payrollIsMonthly(staffId)) {
      if (mine.length || mySched.length) sum += payrollMonthlyProrated(staffId, (p.rates[staffId] || {}).amount, periodStart, periodEnd);
    } else {
      for (const sh of mine) { const c = shiftPayOf(sh); sum += c.base + c.nightPremium; }
      for (const e of mySched) {
        const pseudo = { staffId, date: e.date, start: e.start, end: e.end, breakMinutes: e.breakMinutes || 0, breaks: [] };
        const c = shiftPayOf(pseudo); sum += c.base + c.nightPremium;
      }
    }
    sum += mine.reduce((n, sh) => n + Math.floor(Number(sh.allowance) || 0) - Math.floor(Number(sh.deduction) || 0), 0);
    perStaff[staffId] = { total: sum, workDays: new Set(mine.map((sh) => sh.date)).size };
    total += sum;
  }
  return { total, perStaff };
}
/* §237 退職日の翌日に全て精算して払う人の未払い（退職日の翌日が支払い期限）。オーナー向けAPIにだけ含める */
function payrollRetirementDues(today) {
  const p = ensurePayroll();
  const dues = [];
  for (const st of ensureStaffAccounts()) {
    const r = staffRetirementDate(st);
    if (!r || staffRetirementPayTiming(st) !== 'nextDay') continue;
    const months = [];
    let total = 0;
    const endIdx = Number(r.slice(0, 4)) * 12 + Number(r.slice(5, 7)) - 1;
    for (let i = endIdx - 23; i <= endIdx; i++) {
      const month = Math.floor(i / 12) + '-' + String((i % 12) + 1).padStart(2, '0');
      if (p.paidMonths[st.id + ':' + month] === true) continue;
      const sum = payrollMonthSummary(month).summary.find((x) => x.staffId === st.id);
      if (sum && sum.total > 0) { months.push({ month, total: sum.total }); total += sum.total; }
    }
    if (total <= 0) continue;
    const dueDate = new Date(Date.parse(r + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
    const daysUntil = Math.round((Date.parse(dueDate + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
    dues.push({ staffId: st.id, staffName: st.name, retirementDate: r, dueDate, daysUntil,
      dueSoon: daysUntil <= 7, total, months,
      bankAccount: (p.bankAccounts || {})[st.id] || null });
  }
  return dues;
}
function payrollBannerData() {
  const p = ensurePayroll();
  const today = jstDateKey(new Date());
  const dayOf = (y, m, d) => {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return y + '-' + String(m).padStart(2, '0') + '-' + String(d === 0 ? last : Math.min(d, last)).padStart(2, '0');
  };
  const [ty, tm] = today.split('-').map(Number);
  let found = null;
  for (let k = -2; k <= 3 && !found; k++) {
    const base = new Date(Date.UTC(ty, tm - 1 + k, 1));
    const cy = base.getUTCFullYear(), cm = base.getUTCMonth() + 1;
    const closing = dayOf(cy, cm, p.payday.closingDay);
    const payBase = new Date(Date.UTC(cy, cm - 1 + p.payday.payMonthOffset, 1));
    const payday = dayOf(payBase.getUTCFullYear(), payBase.getUTCMonth() + 1, p.payday.payDay);
    if (payday < today) continue;
    const prevBase = new Date(Date.UTC(cy, cm - 2, 1));
    const prevClosing = dayOf(prevBase.getUTCFullYear(), prevBase.getUTCMonth() + 1, p.payday.closingDay);
    found = { payday, periodStart: dateKeyAdd(prevClosing, 1), periodEnd: closing,
      closingMonth: cy + '-' + String(cm).padStart(2, '0') };
  }
  const daysLeft = Math.round((Date.parse(found.payday) - Date.parse(today)) / 86400000);
  const actual = payrollPeriodTotals(found.periodStart, found.periodEnd, null);
  const isForecast = today < found.payday;
  const forecast = isForecast ? payrollPeriodTotals(found.periodStart, found.periodEnd, today) : actual;
  const bonusTotal = (p.bonuses || []).filter((bn) => bn.month === found.payday.slice(0, 7))
    .reduce((n, bn) => n + Math.floor(Number(bn.amount) || 0), 0);
  actual.total += bonusTotal; forecast.total += bonusTotal;
  const unpaidCount = Object.entries(actual.perStaff)
    .filter(([staffId, v]) => v.workDays > 0 && p.paidMonths[staffId + ':' + found.closingMonth] !== true).length;
  const hasFutureSchedule = ensureShiftSchedule().some((e) => e.type === 'work'
    && e.date >= today && e.date >= found.periodStart && e.date <= found.periodEnd);
  /* §236 支払日（翌月25日等）を過ぎても支払い済み未チェックなら通知を残す */
  let overdueUnpaidCount = 0;
  for (let k = -12; k <= -1; k++) {
    const base = new Date(Date.UTC(ty, tm - 1 + k, 1));
    const cy = base.getUTCFullYear(), cm = base.getUTCMonth() + 1;
    const closingMonth = cy + '-' + String(cm).padStart(2, '0');
    if (closingMonth >= found.closingMonth) continue;
    const closing = dayOf(cy, cm, p.payday.closingDay);
    const payBase = new Date(Date.UTC(cy, cm - 1 + p.payday.payMonthOffset, 1));
    const payday = dayOf(payBase.getUTCFullYear(), payBase.getUTCMonth() + 1, p.payday.payDay);
    if (payday >= today) continue;
    const prevBase = new Date(Date.UTC(cy, cm - 2, 1));
    const prevClosing = dayOf(prevBase.getUTCFullYear(), prevBase.getUTCMonth() + 1, p.payday.closingDay);
    const past = payrollPeriodTotals(dateKeyAdd(prevClosing, 1), closing, null);
    overdueUnpaidCount += Object.entries(past.perStaff)
      .filter(([staffId, v]) => v.workDays > 0 && p.paidMonths[staffId + ':' + closingMonth] !== true).length;
  }
  const retirementDues = payrollRetirementDues(today);
  const retirementDueSoonCount = retirementDues.filter((d) => d.dueSoon).length;
  const unprintedDocumentCount = payrollUnprintedDocuments().length;
  const badgeUnpaidCount = (daysLeft <= 7 ? unpaidCount : 0) + overdueUnpaidCount + retirementDueSoonCount + unprintedDocumentCount;
  return { payday: found.payday, daysLeft, daysUntil: daysLeft, show: daysLeft <= 7 || overdueUnpaidCount > 0 || retirementDueSoonCount > 0,
    overdueUnpaidCount, badgeUnpaidCount, unprintedDocumentCount, retirementDues, retirementDueSoonCount,
    periodStart: found.periodStart, periodEnd: found.periodEnd, closingMonth: found.closingMonth,
    isForecast, actualTotal: actual.total, forecastTotal: forecast.total, hasFutureSchedule,
    total: isForecast ? forecast.total : actual.total, bonusTotal, unpaidCount, paydaySetting: p.payday };
}
route('GET', '/api/admin/payroll/banner', async (req, res) => {
  if (!needOwner(req, res)) return;
  const banner = payrollBannerData();
  send(res, 200, { ok: true, banner, ...banner });
});
/* 打刻：専用画面で店員バーコードを読み取ると本人＋状態＋選べる操作を返し、
   大きな選択肢（出勤する／休憩に入る／休憩から戻る／退勤する）を押して確定する。
   他画面の店員バーコードは従来どおり操作者切替（§204）だけで打刻にならない。
   応答に給料額・時給は含めない。バーコードだけではログインできない方針は維持 */
function jstTimeKey(d) {
  const parts = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  const g = (t) => (parts.find((x) => x.type === t) || {}).value || '00';
  return String(Number(g('hour')) % 24).padStart(2, '0') + ':' + g('minute');
}
function openShiftOf(staffId) {
  const p = ensurePayroll();
  return p.shifts.filter((sh) => sh.staffId === staffId && !sh.end)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.start).localeCompare(String(a.start)))[0] || null;
}
function punchStateOf(staffId) {
  const open = openShiftOf(staffId);
  if (!open) return { state: 'off', stateLabel: '未出勤', shift: null, actions: ['clock-in'] };
  const onBreak = (open.breaks || []).some((br) => br && br.start && !br.end);
  if (onBreak) return { state: 'break', stateLabel: '休憩中（' + open.start + '〜勤務中）', shift: open, actions: ['break-end', 'clock-out'] };
  return { state: 'working', stateLabel: '出勤中（' + open.start + '〜）', shift: open, actions: ['break-start', 'clock-out'] };
}
const PUNCH_ACTION_LABEL = { 'clock-in': '出勤', 'clock-out': '退勤', 'break-start': '休憩開始', 'break-end': '休憩終了' };
const PUNCH_DONE_LABEL = { 'clock-in': '出勤しました', 'clock-out': '退勤しました', 'break-start': '休憩に入りました', 'break-end': '休憩から戻りました' };
route('POST', '/api/admin/payroll/punch', async (req, res) => {
  const actor = adminActorOf(req);
  if (!actor) {
    logAdminOperation(null, 'POST', '/api/admin/payroll/punch', 401, '打刻を拒否（管理ログインなし）');
    return send(res, 401, { ok: false, code: 'admin-login-required', error: '店員バーコードだけでは打刻できません。先に管理ログインしてください' });
  }
  req.adminActor = actor;
  const b = await readBody(req);
  const code = normalizeStaffBarcode(b.code);
  const target = code ? findStaffBarcodeTarget(code) : null;
  if (!target || (target.role === 'staff' && (target.staff.enabled === false || staffRetired(target.staff)))) {
    req.adminLogNote = '打刻を拒否（使えないバーコード）';
    return send(res, 403, { ok: false, code: 'staff-barcode-unusable', error: 'この店員バーコードは使えません（無効化・再発行・削除済みの可能性があります）' });
  }
  const staffId = target.role === 'owner' ? 'owner' : target.id;
  const staffName = target.name;
  const now = new Date();
  const today = jstDateKey(now);
  const time = jstTimeKey(now);
  const st = punchStateOf(staffId);
  if (!b.action) {
    /* 1段階目：本人特定＋状態＋選べる操作だけ返す（打刻はまだしない） */
    req.adminLogNote = '打刻画面で本人確認「' + staffName + '」（' + st.stateLabel + '）';
    const openBreak = st.shift ? (st.shift.breaks || []).find((br) => br && br.start && !br.end) : null;
    return send(res, 200, { ok: true, staffId, staffName, surname: surnameOf(staffName),
      state: st.state === 'break' ? 'on-break' : st.state, stateLabel: st.stateLabel,
      actions: st.actions.map((a) => ({ action: a, label: { 'clock-in': '出勤する', 'clock-out': '退勤する', 'break-start': '休憩に入る', 'break-end': '休憩から戻る' }[a] })),
      actionKeys: st.actions, time, date: today, shiftId: st.shift ? st.shift.id : null,
      shiftStart: st.shift ? st.shift.start : '', shiftDate: st.shift ? st.shift.date : '',
      breakStart: openBreak ? openBreak.start : '' });
  }
  const action = String(b.action);
  if (!PUNCH_ACTION_LABEL[action]) return send(res, 400, { ok: false, error: '操作を指定してください' });
  const p = ensurePayroll();
  /* 二重打刻防止：同じ人の同じ操作を60秒以内に再実行したら duplicate（打刻済み） */
  const recent = p.shifts.filter((sh) => sh.staffId === staffId && sh.lastPunchAction === action && sh.lastPunchAt
    && now.getTime() - Date.parse(sh.lastPunchAt) < 60 * 1000)
    .sort((a, b2) => String(b2.lastPunchAt).localeCompare(String(a.lastPunchAt)))[0];
  if (recent) {
    req.adminLogNote = '打刻の重複を防止「' + staffName + '」' + PUNCH_ACTION_LABEL[action];
    const dupUndo = now.getTime() - Date.parse(recent.lastPunchAt) < 2 * 60 * 1000;
    return send(res, 200, { ok: true, duplicate: true, staffId, staffName, surname: surnameOf(staffName), action,
      message: '打刻済みです（' + PUNCH_DONE_LABEL[action] + '）', time: recent.lastPunchTime || time, date: recent.date,
      shiftId: recent.id, canUndo: dupUndo, undoable: dupUndo, undoShiftId: dupUndo ? recent.id : null });
  }
  if (!st.actions.includes(action)) {
    return send(res, 400, { ok: false, error: '今の状態（' + st.stateLabel + '）では「' + PUNCH_ACTION_LABEL[action] + '」はできません。もう一度バーコードを読み取ってください' });
  }
  const nowIso = now.toISOString();
  let shift = st.shift;
  if (action === 'clock-in') {
    shift = { id: uid(), staffId, staffName, date: today, start: time, end: '', breakMinutes: 0, breaks: [],
      allowance: 0, allowanceNote: '', deduction: 0, deductionNote: '', note: '', source: 'punch',
      lastPunchAt: nowIso, lastPunchAction: action, lastPunchTime: time, createdAt: nowIso, updatedAt: nowIso };
    p.shifts.push(shift);
  } else if (action === 'break-start') {
    shift.breaks = Array.isArray(shift.breaks) ? shift.breaks : [];
    shift.breaks.push({ start: time, end: '' });
    shift.lastPunchAt = nowIso; shift.lastPunchAction = action; shift.lastPunchTime = time; shift.updatedAt = nowIso;
  } else if (action === 'break-end' || action === 'clock-out') {
    const openBreak = (shift.breaks || []).find((br) => br && br.start && !br.end);
    if (openBreak) {
      openBreak.end = time;
      if (action === 'clock-out') openBreak.closedByClockOut = true;
      const bs = timeToMin(openBreak.start), be = timeToMin(time);
      let mins = be - bs; if (mins < 0) mins += 24 * 60;
      shift.breakMinutes = Math.max(0, Math.floor(Number(shift.breakMinutes) || 0)) + Math.max(0, mins);
    }
    if (action === 'clock-out') shift.end = time;
    shift.lastPunchAt = nowIso; shift.lastPunchAction = action; shift.lastPunchTime = time; shift.updatedAt = nowIso;
  }
  req.adminLogNote = '打刻「' + staffName + '」' + PUNCH_ACTION_LABEL[action] + ' ' + time;
  saveDB();
  const after = punchStateOf(staffId);
  send(res, 200, { ok: true, staffId, staffName, surname: surnameOf(staffName), action, message: PUNCH_DONE_LABEL[action],
    state: after.state === 'break' ? 'on-break' : after.state, stateLabel: after.stateLabel, time, date: shift.date,
    shiftId: shift.id, canUndo: true, undoable: true, undoShiftId: shift.id });
});
route('POST', '/api/admin/payroll/punch/undo', async (req, res) => {
  const actor = adminActorOf(req);
  if (!actor) return send(res, 401, { ok: false, code: 'admin-login-required', error: '管理ログインが必要です' });
  req.adminActor = actor;
  const b = await readBody(req);
  const p = ensurePayroll();
  const shift = p.shifts.find((sh) => sh.id === b.shiftId);
  if (!shift || !shift.lastPunchAt || !shift.lastPunchAction) return send(res, 404, { ok: false, error: '取り消せる打刻が見つかりません' });
  if (Date.now() - Date.parse(shift.lastPunchAt) >= 2 * 60 * 1000) {
    return send(res, 400, { ok: false, error: '打刻から2分を過ぎたため、その場では取り消せません。オーナーが勤務記録を手で直してください' });
  }
  const action = shift.lastPunchAction;
  const staffName = shift.staffName;
  if (action === 'clock-in') {
    p.shifts = p.shifts.filter((sh) => sh.id !== shift.id);
  } else if (action === 'break-start') {
    const i = (shift.breaks || []).map((br, n) => (br && br.start && !br.end ? n : -1)).filter((n) => n >= 0).pop();
    if (i != null) shift.breaks.splice(i, 1);
    shift.lastPunchAt = null; shift.lastPunchAction = null; shift.lastPunchTime = null; shift.updatedAt = new Date().toISOString();
  } else if (action === 'break-end' || action === 'clock-out') {
    /* 直前の休憩終了を取り消して休憩中へ戻す（退勤取消も休憩中だった場合は同じ） */
    const closed = (shift.breaks || []).filter((br) => br && br.start && br.end);
    const last = closed[closed.length - 1];
    if (last && last.end === shift.lastPunchTime && (action === 'break-end' || last.closedByClockOut)) {
      delete last.closedByClockOut;
      const bs = timeToMin(last.start), be = timeToMin(last.end);
      let mins = be - bs; if (mins < 0) mins += 24 * 60;
      shift.breakMinutes = Math.max(0, Math.floor(Number(shift.breakMinutes) || 0) - Math.max(0, mins));
      last.end = '';
    }
    if (action === 'clock-out') shift.end = '';
    shift.lastPunchAt = null; shift.lastPunchAction = null; shift.lastPunchTime = null; shift.updatedAt = new Date().toISOString();
  }
  req.adminLogNote = '打刻取消「' + staffName + '」' + (PUNCH_ACTION_LABEL[action] || action);
  saveDB();
  const after = punchStateOf(shift.staffId);
  send(res, 200, { ok: true, staffId: shift.staffId, staffName, surname: surnameOf(staffName), undoneAction: action,
    message: '取り消しました', state: after.state, stateLabel: after.stateLabel, shiftId: shift.id });
});

/* ---- シフト管理（予定表） ----
   予定はログイン済み全員が見える（全体の予定＋打刻実績の時刻だけ。給料額・時給は含めない）。
   作成・編集・削除はオーナーのみ。ただしスタッフは自分の希望休とメモだけ扱える */
function ensureShiftSchedule() { if (!Array.isArray(db.shiftSchedule)) db.shiftSchedule = []; return db.shiftSchedule; }
function shiftScheduleActuals(month) {
  return ensurePayroll().shifts.filter((sh) => String(sh.date || '').startsWith(month))
    .map((sh) => ({ id: sh.id, staffId: sh.staffId, staffName: sh.staffName, date: sh.date,
      start: sh.start, end: sh.end || '', breakMinutes: Math.floor(Number(sh.breakMinutes) || 0) }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start).localeCompare(String(b.start)));
}
route('GET', '/api/admin/shift-schedule', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const month = isMonthKey(q.get('month')) ? q.get('month') : jstDateKey(new Date()).slice(0, 7);
  const entries = ensureShiftSchedule().filter((e) => String(e.date || '').startsWith(month))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start || '').localeCompare(String(b.start || '')));
  const actuals = shiftScheduleActuals(month);
  const comparisons = entries.filter((e) => e.type === 'work').map((e) => {
    const act = actuals.find((a) => a.date === e.date && a.staffId === e.staffId);
    if (!act) return { entryId: e.id, status: 'no-actual', actualStart: '', actualEnd: '', lateMinutes: 0, endDiffMinutes: 0 };
    let ae = act.end ? timeToMin(act.end) : null, ee = timeToMin(e.end);
    if (ae != null && ae < timeToMin(act.start)) ae += 24 * 60;
    if (ee < timeToMin(e.start)) ee += 24 * 60;
    return { entryId: e.id, status: act.end ? 'done' : 'working', actualStart: act.start, actualEnd: act.end || '',
      lateMinutes: Math.max(0, timeToMin(act.start) - timeToMin(e.start)),
      endDiffMinutes: ae == null ? 0 : ae - ee };
  });
  const unscheduledActuals = actuals.filter((a) => !entries.some((e) => e.date === a.date && e.staffId === a.staffId));
  send(res, 200, { ok: true, month, staff: payrollStaffList(), actor: req.adminActor,
    entries, actuals, comparisons, unscheduledActuals });
});
function parseShiftScheduleInput(b, existing) {
  const staffId = String(b.staffId || (existing && existing.staffId) || '');
  if (!payrollStaffName(staffId)) return { error: 'スタッフを指定してください' };
  const date = String(b.date || (existing && existing.date) || '');
  if (!isDateKey(date)) return { error: '日付を指定してください' };
  const type = b.type != null ? String(b.type) : (existing ? existing.type : 'work');
  if (!['work', 'off'].includes(type)) return { error: '勤務予定か希望休を指定してください' };
  const start = type === 'off' ? '' : String(b.start != null ? b.start : (existing ? existing.start : ''));
  const end = type === 'off' ? '' : String(b.end != null ? b.end : (existing ? existing.end : ''));
  if (type === 'work' && (!isTimeKey(start) || !isTimeKey(end))) return { error: '開始・終了時刻を入力してください' };
  const bm = Math.floor(Number(b.breakMinutes != null ? b.breakMinutes : (existing ? existing.breakMinutes : 0)));
  if (!Number.isFinite(bm) || bm < 0 || bm > 24 * 60) return { error: '休憩分は0以上の数字で入力してください' };
  return { value: { staffId, staffName: payrollStaffName(staffId), date, start, end,
    breakMinutes: type === 'off' ? 0 : bm, type,
    note: String(b.note != null ? b.note : (existing ? existing.note : '') || '').slice(0, 200) } };
}
route('POST', '/api/admin/shift-schedule', async (req, res) => {
  const actor = adminActorOf(req);
  if (!actor) return send(res, 401, { ok: false, error: '管理ログインが必要です' });
  req.adminActor = actor;
  const b = await readBody(req);
  const list = ensureShiftSchedule();
  const now = new Date().toISOString();
  const existing = b.id ? list.find((e) => e.id === b.id) : null;
  if (b.id && !existing) return send(res, 404, { ok: false, error: 'シフト予定が見つかりません' });
  const parsed = parseShiftScheduleInput(b, existing);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  if (actor.role !== 'owner') {
    /* スタッフは自分の希望休（type:'off'）とメモだけ。他人の分・勤務予定は403 */
    const ownOff = parsed.value.staffId === actor.id && parsed.value.type === 'off'
      && (!existing || (existing.staffId === actor.id && existing.type === 'off'));
    if (!ownOff) return send(res, 403, { ok: false, error: 'スタッフが入れられるのは自分の希望休だけです。勤務予定はオーナーが入れます' });
  }
  if (existing) {
    Object.assign(existing, parsed.value, { updatedAt: now });
    req.adminLogNote = 'シフト予定を編集「' + existing.staffName + '」' + existing.date + (existing.type === 'off' ? '（希望休）' : '');
    saveDB();
    return send(res, 200, { ok: true, entry: existing });
  }
  const entry = { id: uid(), ...parsed.value, createdAt: now, updatedAt: now };
  list.push(entry);
  req.adminLogNote = 'シフト予定を追加「' + entry.staffName + '」' + entry.date + (entry.type === 'off' ? '（希望休）' : ' ' + entry.start + '〜' + entry.end);
  saveDB();
  send(res, 200, { ok: true, entry });
});
route('POST', '/api/admin/shift-schedule/delete', async (req, res) => {
  const actor = adminActorOf(req);
  if (!actor) return send(res, 401, { ok: false, error: '管理ログインが必要です' });
  req.adminActor = actor;
  const b = await readBody(req);
  const list = ensureShiftSchedule();
  const entry = list.find((e) => e.id === b.id);
  if (!entry) return send(res, 404, { ok: false, error: 'シフト予定が見つかりません' });
  if (actor.role !== 'owner' && !(entry.staffId === actor.id && entry.type === 'off')) {
    return send(res, 403, { ok: false, error: 'スタッフが消せるのは自分の希望休だけです' });
  }
  db.shiftSchedule = list.filter((e) => e.id !== entry.id);
  req.adminLogNote = 'シフト予定を削除「' + entry.staffName + '」' + entry.date;
  saveDB();
  send(res, 200, { ok: true, deleted: { id: entry.id } });
});
route('GET', '/api/admin/shift-schedule/copy', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const month = isMonthKey(q.get('month')) ? q.get('month') : jstDateKey(new Date()).slice(0, 7);
  const entries = ensureShiftSchedule().filter((e) => String(e.date || '').startsWith(month))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start || '').localeCompare(String(b.start || '')));
  const actuals = shiftScheduleActuals(month);
  const dowLabel = ['日', '月', '火', '水', '木', '金', '土'];
  const lines = ['シフト表 ' + month.replace('-', '年') + '月'];
  const dates = [...new Set([...entries.map((e) => e.date), ...actuals.map((a) => a.date)])].sort();
  for (const date of dates) {
    lines.push('');
    lines.push('■ ' + date + '（' + dowLabel[dowOf(date)] + '）' + (japanHolidayName(date) ? ' ' + japanHolidayName(date) : ''));
    for (const e of entries.filter((x) => x.date === date)) {
      const act = actuals.find((a) => a.date === date && a.staffId === e.staffId);
      let diff = '';
      if (e.type === 'work') {
        if (!act) diff = ' 実績なし';
        else {
          const late = timeToMin(act.start) - timeToMin(e.start);
          if (late > 0) diff += ' 遅刻' + late + '分';
          if (act.end) {
            let ae = timeToMin(act.end), ee = timeToMin(e.end);
            if (ae < timeToMin(act.start)) ae += 24 * 60;
            if (ee < timeToMin(e.start)) ee += 24 * 60;
            const d = ae - ee;
            if (d > 0) diff += ' 残業' + d + '分';
            else if (d < 0) diff += ' 早上がり' + (-d) + '分';
          }
        }
      }
      lines.push('　' + e.staffName + ' ' + (e.type === 'off' ? '希望休' : '予定 ' + e.start + '〜' + e.end + '（休憩' + (e.breakMinutes || 0) + '分）')
        + (act ? ' 実績 ' + act.start + '〜' + (act.end || '勤務中') + '（休憩' + act.breakMinutes + '分）' : '')
        + diff + (e.note ? ' ' + e.note : ''));
    }
    for (const a of actuals.filter((x) => x.date === date && !entries.some((e) => e.date === date && e.staffId === x.staffId))) {
      lines.push('　' + a.staffName + ' 予定なし出勤 実績 ' + a.start + '〜' + (a.end || '勤務中') + '（休憩' + a.breakMinutes + '分）');
    }
  }
  if (!dates.length) lines.push('（この月のシフト予定・実績はありません）');
  send(res, 200, { ok: true, month, text: lines.join('\n') });
});

function needAdmin(req, res) {
  const a = adminActorOf(req);
  if (!a) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return false; }
  req.adminActor = a;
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

/* ---- 店内価格（裏の価格表）と価格を聞く依頼（§275） ----
   海斗「表には出ないで、店の裏だけでこれは何円って決めれるようにしたい。
   その同じ商品を押したら値段がそれになる。かぶってるやつはその商品の
   値段をつける時になんか出る。スタッフがこのカードの価格分からないと
   なった場合オーナーに何円にしたらいいかボタンひとつで聞けて、オーナーは
   何円か書けるように。オーナー以外も設定で増やせるように」
   店内価格は管理APIだけに置き、公開API・お客様画面・買取表・登録カードの
   公開価格には一切出さない。使うのは買取の入力（ちょっとだけ買取・査定・
   連続撮影）の候補で、押したらその金額が査定額に入る。
   かぶり判定：名前（かな・濁点・記号の違いを無視）＋種類が同じで、状態が
   同じか、どちらかが状態指定なしのとき「かぶっている」とする。
   価格を決められるのはオーナーと、設定で増やしたスタッフだけ。
   使う（見る・候補で入れる・聞く）のは受付・査定／確定・支払い／
   カード管理／買取表作成のどれかがあるスタッフと、答えられるスタッフ */
const PRICE_GRADES = ['', '極美品', 'A', 'B', 'C', 'D'];
function priceNameNorm(v) {
  return String(v == null ? '' : v).normalize('NFKC').toLowerCase()
    .replace(/[ぁ-ん]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60))
    .normalize('NFD').replace(/[\u3099\u309a]/g, '').normalize('NFC')
    .replace(/ー/g, 'ウ')
    .replace(/[ァィゥェォッャュョヮヵヶ]/g, (ch) => 'アイウエオツヤユヨワカケ'['ァィゥェォッャュョヮヵヶ'.indexOf(ch)])
    .replace(/[^\p{L}\p{N}]/gu, '');
}
function ensureInternalPrices() {
  if (!Array.isArray(db.internalPrices)) db.internalPrices = [];
  if (!Array.isArray(db.priceAsks)) db.priceAsks = [];
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!Array.isArray(db.settings.priceAnswerStaffIds)) db.settings.priceAnswerStaffIds = [];
  return db.internalPrices;
}
function priceAnswerStaffIds() {
  ensureInternalPrices();
  const live = new Set(ensureStaffAccounts()
    .filter((x) => x.enabled !== false && !staffRetired(x)).map((x) => x.id));
  return [...new Set(db.settings.priceAnswerStaffIds.filter((id) => live.has(id)))];
}
function canDecidePrice(actor) {
  if (!actor) return false;
  if (actor.role === 'owner') return true;
  return priceAnswerStaffIds().includes(actor.id);
}
function canUseInternalPrice(actor) {
  if (!actor) return false;
  if (canDecidePrice(actor)) return true;
  return ['assess', 'finalize', 'cards', 'pricesheet'].some((k) => actorHasPerm(actor, k));
}
function priceRespondersView() {
  const ids = new Set(priceAnswerStaffIds());
  return [{ id: 'owner', name: 'オーナー' },
    ...ensureStaffAccounts().filter((x) => ids.has(x.id)).map((x) => ({ id: x.id, name: x.name }))];
}
function internalPriceImage(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^\/uploads\/[A-Za-z0-9._-]+$/.test(s)) return s;
  if (/^https:\/\/(cdn\.snkrdunk\.com|static\.mercdn\.net)\//.test(s)) return s; /* §247 候補の画像 */
  return '';
}
function parseInternalPriceInput(b) {
  const o = (b && typeof b === 'object') ? b : {};
  const name = String(o.name || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 200);
  if (!name) return { error: '商品名を入力してください' };
  const kind = KIND_KEYS.includes(o.kind) ? o.kind : 'raw';
  const grade = PRICE_GRADES.includes(o.grade) ? o.grade : '';
  const priceRaw = String(o.price == null ? '' : o.price).replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[,，円\s]/g, '');
  if (!/^\d+$/.test(priceRaw)) return { error: '価格は0円以上の整数で入力してください' };
  const price = Math.floor(Number(priceRaw));
  if (!Number.isFinite(price) || price < 0 || price > 100000000) return { error: '価格が大きすぎます' };
  return { value: { name, kind, grade, price, image: internalPriceImage(o.image),
    note: String(o.note || '').trim().slice(0, 300) } };
}
function internalPriceOverlap(a, b) {
  if (!a || !b) return false;
  if (priceNameNorm(a.name) !== priceNameNorm(b.name)) return false;
  if ((a.kind || 'raw') !== (b.kind || 'raw')) return false;
  const ga = a.grade || '', gb = b.grade || '';
  return ga === gb || !ga || !gb;
}
function internalPriceExact(a, b) {
  return !!a && !!b && priceNameNorm(a.name) === priceNameNorm(b.name)
    && (a.kind || 'raw') === (b.kind || 'raw') && (a.grade || '') === (b.grade || '');
}
function internalPriceDuplicates(value, excludeId) {
  return ensureInternalPrices()
    .filter((x) => x.id !== excludeId && internalPriceOverlap(x, value))
    .map(internalPriceView);
}
function internalPriceView(x) {
  const dupCount = ensureInternalPrices()
    .filter((y) => y.id !== x.id && internalPriceOverlap(x, y)).length;
  return { id: x.id, name: x.name, kind: x.kind || 'raw', grade: x.grade || '',
    price: Math.max(0, Math.floor(Number(x.price) || 0)), image: x.image || '', note: x.note || '',
    duplicateCount: dupCount,
    createdByName: x.createdByName || '', updatedByName: x.updatedByName || '',
    createdAt: x.createdAt || '', updatedAt: x.updatedAt || '' };
}
function priceAskView(x) {
  return { id: x.id, name: x.name, kind: x.kind || 'raw', grade: x.grade || '',
    image: x.image || '', note: x.note || '', context: x.context || '',
    status: x.status, askedById: x.askedById || '', askedByName: x.askedByName || '',
    askedAt: x.askedAt || '', answerPrice: x.answerPrice == null ? null : x.answerPrice,
    answerNote: x.answerNote || '', answeredByName: x.answeredByName || '',
    answeredAt: x.answeredAt || '', internalPriceId: x.internalPriceId || '',
    seenByAskerAt: x.seenByAskerAt || null, closedAt: x.closedAt || null };
}
function internalPriceStateView(actor) {
  const canUse = canUseInternalPrice(actor);
  const decider = canDecidePrice(actor);
  const asks = ensureInternalPrices() && db.priceAsks
    .slice().sort((a, b) => String(b.askedAt || '').localeCompare(String(a.askedAt || '')));
  const pending = asks.filter((x) => x.status === 'pending');
  const visibleAsks = !canUse ? [] : asks.filter((x) => x.status === 'pending'
    || x.askedById === actor.id || decider).slice(0, 100);
  /* 未回答は古い順に出す（待たせている順） */
  visibleAsks.sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1)
    || (a.status === 'pending'
      ? String(a.askedAt || '').localeCompare(String(b.askedAt || ''))
      : String(b.askedAt || '').localeCompare(String(a.askedAt || ''))));
  const myAnsweredUnseen = asks.filter((x) => x.status === 'answered'
    && x.askedById === actor.id && !x.seenByAskerAt).length;
  return {
    canUse, canDecide: decider, isOwner: actor.role === 'owner',
    internalPrices: canUse ? ensureInternalPrices().map(internalPriceView)
      .sort((a, b) => priceNameNorm(a.name).localeCompare(priceNameNorm(b.name), 'ja')
        || String(a.kind).localeCompare(String(b.kind))) : [],
    priceAsks: visibleAsks.map(priceAskView),
    pendingAskCount: decider ? pending.length : 0,
    myPendingAskCount: pending.filter((x) => x.askedById === actor.id).length,
    myAnsweredUnseenCount: myAnsweredUnseen,
    responders: canUse ? priceRespondersView() : [],
    guaranteePrices: canUse ? guaranteePricesView() : [], /* §276 */
    autoPriceSettings: canUse ? autoPriceSettingsView() : null,
    priceAnswerStaffIds: actor.role === 'owner' ? priceAnswerStaffIds() : [],
    staffOptions: actor.role === 'owner'
      ? ensureStaffAccounts().map((x) => ({ id: x.id, name: x.name,
          enabled: x.enabled !== false, retired: staffRetired(x) })) : [],
  };
}
function needInternalPriceUse(req, res) {
  const a = adminActorOf(req);
  if (!a) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return null; }
  if (!canUseInternalPrice(a)) {
    send(res, 403, { ok: false, error: '店内価格は受付・査定／確定・支払い／カード管理／買取表作成の権限か、価格を答えられる設定が必要です' });
    return null;
  }
  req.adminActor = a; return a;
}
function needPriceDecider(req, res) {
  const a = adminActorOf(req);
  if (!a) { send(res, 401, { ok: false, error: '管理ログインが必要です' }); return null; }
  if (!canDecidePrice(a)) {
    send(res, 403, { ok: false, error: '価格を決められるのはオーナーと、設定で増やしたスタッフだけです' });
    return null;
  }
  req.adminActor = a; return a;
}
route('GET', '/api/admin/internal-prices', async (req, res) => {
  const actor = needInternalPriceUse(req, res);
  if (!actor) return;
  send(res, 200, { ok: true, ...internalPriceStateView(actor) });
});
/* 答えられるスタッフの設定（オーナーのみ。オーナーは常に入る） */
route('POST', '/api/admin/internal-prices/settings', async (req, res) => {
  const actor = needOwner(req, res);
  if (!actor) return;
  const b = await readBody(req);
  if (!Array.isArray(b.priceAnswerStaffIds)) return send(res, 400, { ok: false, error: '設定の指定が不正です' });
  const live = new Map(ensureStaffAccounts()
    .filter((x) => x.enabled !== false && !staffRetired(x)).map((x) => [x.id, x]));
  const ids = [...new Set(b.priceAnswerStaffIds.map((x) => String(x || '')))];
  const unknown = ids.filter((id) => !live.has(id));
  if (unknown.length) return send(res, 400, { ok: false, error: '答えられるスタッフにできない人が含まれています（無効・退職・削除済み）' });
  ensureInternalPrices();
  db.settings.priceAnswerStaffIds = ids;
  req.adminLogNote = '価格を答えられるスタッフを設定（オーナー' + (ids.length
    ? '＋' + ids.map((id) => live.get(id).name).join('・') : 'だけ') + '）';
  saveDB();
  send(res, 200, { ok: true, ...internalPriceStateView(actor) });
});
/* §276 保証価格・自動価格の決め方（価格を決められる人だけ変更可） */
route('POST', '/api/admin/internal-prices/price-settings', async (req, res) => {
  const actor = needPriceDecider(req, res);
  if (!actor) return;
  const b = await readBody(req);
  if (!Array.isArray(b.guaranteePrices) || !b.autoPriceSettings || typeof b.autoPriceSettings !== 'object') {
    return send(res, 400, { ok: false, error: '保証価格・自動価格の設定が不正です' });
  }
  for (const x of b.guaranteePrices) {
    if (!x || !GUARANTEE_PRICE_DEFS.some((d) => d.key === x.key)
      || !Number.isInteger(Number(x.price)) || Number(x.price) < 0 || Number(x.price) > 100000000) {
      return send(res, 400, { ok: false, error: '保証価格は0円以上の整数で入力してください' });
    }
  }
  for (const key of Object.values(GRADE_PERCENT_KEYS)) { /* §281 状態ごとの％ */
    if (b.autoPriceSettings[key] !== undefined
      && (!Number.isInteger(Number(b.autoPriceSettings[key]))
        || Number(b.autoPriceSettings[key]) < 0 || Number(b.autoPriceSettings[key]) > 1000)) {
      return send(res, 400, { ok: false, error: '状態ごとの％は0〜1000の整数で入力してください' });
    }
  }
  ensureInternalPrices();
  db.settings.guaranteePrices = guaranteePricesOf(b.guaranteePrices);
  db.settings.autoPriceSettings = autoPriceSettingsOf(b.autoPriceSettings);
  req.adminLogNote = '保証価格・自動価格の設定を変更';
  saveDB();
  send(res, 200, { ok: true, ...internalPriceStateView(actor) });
});
route('POST', '/api/admin/internal-prices', async (req, res) => {
  const actor = needPriceDecider(req, res);
  if (!actor) return;
  const b = await readBody(req);
  const parsed = parseInternalPriceInput(b);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  const v = parsed.value;
  const dups = internalPriceDuplicates(v, '');
  const exact = dups.find((x) => internalPriceExact(x, v));
  if (exact && b.updateExisting !== true) {
    return send(res, 409, { ok: false, code: 'internal-price-duplicate',
      error: '同じ商品の店内価格が既にあります（' + exact.name + '／' + exact.price + '円）。その価格を書き換えますか？',
      duplicates: dups, exact });
  }
  if (dups.length && !exact && b.force !== true) {
    return send(res, 409, { ok: false, code: 'internal-price-overlap',
      error: 'かぶっている店内価格があります。状態の指定が重なるため、候補で両方出ます。このまま追加しますか？',
      duplicates: dups });
  }
  const now = new Date().toISOString();
  let rec;
  if (exact) {
    rec = ensureInternalPrices().find((x) => x.id === exact.id);
    Object.assign(rec, v, { updatedById: actor.id, updatedByName: actor.name, updatedAt: now });
    req.adminLogNote = '店内価格を変更「' + v.name + '」' + v.price + '円';
  } else {
    rec = { id: uid(), ...v, createdById: actor.id, createdByName: actor.name,
      updatedById: actor.id, updatedByName: actor.name, createdAt: now, updatedAt: now };
    ensureInternalPrices().push(rec);
    req.adminLogNote = '店内価格を追加「' + v.name + '」' + v.price + '円';
  }
  saveDB();
  send(res, 200, { ok: true, internalPrice: internalPriceView(rec), duplicates: dups,
    ...internalPriceStateView(actor) });
});
route('POST', '/api/admin/internal-prices/:id/delete', async (req, res, p) => {
  const actor = needPriceDecider(req, res);
  if (!actor) return;
  const rec = ensureInternalPrices().find((x) => x.id === p.id);
  if (!rec) return send(res, 404, { ok: false, error: '店内価格が見つかりません' });
  db.internalPrices = db.internalPrices.filter((x) => x.id !== rec.id);
  req.adminLogNote = '店内価格を削除「' + rec.name + '」' + rec.price + '円';
  saveDB();
  send(res, 200, { ok: true, ...internalPriceStateView(actor) });
});
route('POST', '/api/admin/internal-prices/:id', async (req, res, p) => {
  const actor = needPriceDecider(req, res);
  if (!actor) return;
  const rec = ensureInternalPrices().find((x) => x.id === p.id);
  if (!rec) return send(res, 404, { ok: false, error: '店内価格が見つかりません' });
  const b = await readBody(req);
  const parsed = parseInternalPriceInput(b);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  const v = parsed.value;
  const dups = internalPriceDuplicates(v, rec.id);
  if (dups.length && b.force !== true) {
    const exact = dups.find((x) => internalPriceExact(x, v));
    return send(res, 409, { ok: false, code: exact ? 'internal-price-duplicate' : 'internal-price-overlap',
      error: exact
        ? '同じ商品の店内価格が既にあります（' + exact.name + '／' + exact.price + '円）。かぶったまま保存しますか？'
        : 'かぶっている店内価格があります。状態の指定が重なるため、候補で両方出ます。このまま保存しますか？',
      duplicates: dups, exact: exact || null });
  }
  Object.assign(rec, v, { updatedById: actor.id, updatedByName: actor.name,
    updatedAt: new Date().toISOString() });
  req.adminLogNote = '店内価格を変更「' + v.name + '」' + v.price + '円';
  saveDB();
  send(res, 200, { ok: true, internalPrice: internalPriceView(rec), duplicates: dups,
    ...internalPriceStateView(actor) });
});
/* スタッフがボタンひとつで聞く。同じ人が同じ商品を聞き直したら新しい依頼を作らない。
   既に店内価格がある商品は、その価格を返して聞かずに済む形にする */
route('POST', '/api/admin/price-asks', async (req, res) => {
  const actor = needInternalPriceUse(req, res);
  if (!actor) return;
  const b = await readBody(req);
  const name = String(b.name || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 200);
  if (!name) return send(res, 400, { ok: false, error: '商品名を入力してから聞いてください' });
  const kind = KIND_KEYS.includes(b.kind) ? b.kind : 'raw';
  const grade = PRICE_GRADES.includes(b.grade) ? b.grade : '';
  const probe = { name, kind, grade };
  const existing = ensureInternalPrices().find((x) => internalPriceExact(x, probe))
    || ensureInternalPrices().find((x) => internalPriceOverlap(x, probe) && !(x.grade || ''));
  if (existing && b.force !== true) {
    return send(res, 200, { ok: true, alreadyPriced: true,
      internalPrice: internalPriceView(existing), ...internalPriceStateView(actor) });
  }
  const dupAsk = db.priceAsks.find((x) => x.status === 'pending'
    && x.askedById === actor.id && internalPriceExact(x, probe));
  if (dupAsk) {
    return send(res, 200, { ok: true, duplicate: true, priceAsk: priceAskView(dupAsk),
      ...internalPriceStateView(actor) });
  }
  const now = new Date().toISOString();
  const ask = { id: uid(), name, kind, grade, image: internalPriceImage(b.image),
    note: String(b.note || '').trim().slice(0, 300),
    context: String(b.context || '').trim().slice(0, 60),
    status: 'pending', askedById: actor.id, askedByName: actor.name, askedAt: now,
    answerPrice: null, answerNote: '', answeredById: '', answeredByName: '',
    answeredAt: '', internalPriceId: '', seenByAskerAt: null, closedAt: null };
  db.priceAsks.push(ask);
  if (db.priceAsks.length > 500) {
    /* 未回答は落とさず、終わった古い分だけ落とす */
    const keep = db.priceAsks.filter((x) => x.status === 'pending');
    const done = db.priceAsks.filter((x) => x.status !== 'pending')
      .sort((a, b2) => String(b2.askedAt || '').localeCompare(String(a.askedAt || '')))
      .slice(0, Math.max(0, 500 - keep.length));
    db.priceAsks = [...keep, ...done];
  }
  req.adminLogNote = '価格を聞いた「' + name + '」';
  saveDB();
  send(res, 200, { ok: true, priceAsk: priceAskView(ask), ...internalPriceStateView(actor) });
});
route('POST', '/api/admin/price-asks/:id/answer', async (req, res, p) => {
  const actor = needPriceDecider(req, res);
  if (!actor) return;
  ensureInternalPrices();
  const ask = db.priceAsks.find((x) => x.id === p.id);
  if (!ask) return send(res, 404, { ok: false, error: '価格の依頼が見つかりません' });
  if (ask.status !== 'pending') return send(res, 400, { ok: false, error: 'この依頼は既に終わっています' });
  const b = await readBody(req);
  const parsed = parseInternalPriceInput({ name: ask.name, kind: ask.kind, grade: ask.grade,
    price: b.price, image: ask.image, note: b.note });
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  const v = parsed.value;
  const now = new Date().toISOString();
  let rec = null;
  if (b.saveToInternal !== false) {
    rec = ensureInternalPrices().find((x) => internalPriceExact(x, v)) || null;
    if (rec) {
      Object.assign(rec, v, { image: v.image || rec.image || '',
        updatedById: actor.id, updatedByName: actor.name, updatedAt: now });
    } else {
      rec = { id: uid(), ...v, createdById: actor.id, createdByName: actor.name,
        updatedById: actor.id, updatedByName: actor.name, createdAt: now, updatedAt: now };
      db.internalPrices.push(rec);
    }
  }
  ask.status = 'answered'; ask.answerPrice = v.price;
  ask.answerNote = String(b.note || '').trim().slice(0, 300);
  ask.answeredById = actor.id; ask.answeredByName = actor.name; ask.answeredAt = now;
  ask.internalPriceId = rec ? rec.id : '';
  if (ask.askedById === actor.id) ask.seenByAskerAt = now;
  req.adminLogNote = '価格に答えた「' + ask.name + '」' + v.price + '円（聞いた人：' + ask.askedByName + '）';
  saveDB();
  send(res, 200, { ok: true, priceAsk: priceAskView(ask),
    internalPrice: rec ? internalPriceView(rec) : null, ...internalPriceStateView(actor) });
});
route('POST', '/api/admin/price-asks/:id/close', async (req, res, p) => {
  const actor = needInternalPriceUse(req, res);
  if (!actor) return;
  ensureInternalPrices();
  const ask = db.priceAsks.find((x) => x.id === p.id);
  if (!ask) return send(res, 404, { ok: false, error: '価格の依頼が見つかりません' });
  if (ask.askedById !== actor.id && !canDecidePrice(actor)) {
    return send(res, 403, { ok: false, error: 'この依頼を閉じられるのは聞いた本人と、価格を答えられる人だけです' });
  }
  const now = new Date().toISOString();
  if (ask.status === 'answered' && ask.askedById === actor.id) ask.seenByAskerAt = now;
  if (ask.status === 'pending') { ask.status = 'closed'; ask.closedAt = now; }
  req.adminLogNote = '価格の依頼を閉じた「' + ask.name + '」';
  saveDB();
  send(res, 200, { ok: true, priceAsk: priceAskView(ask), ...internalPriceStateView(actor) });
});

route('GET', '/api/admin/overview', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const adminActor = req.adminActor;
  /* §209 申込・会員の個人情報は業務に必要な権限があるスタッフだけに返す
     （販売サイトの overview 絞り込みと同じ考え方）。
     assess=受付・査定／finalize=確定・支払い（振込先）／returns=返却・返送（住所）／
     records=取引記録・履歴印刷（帳簿項目）。メッセージ・本人確認は専用APIが
     権限別に必要分だけ返すため、ここでは渡さない。どれも無いスタッフには
     空配列で返し、管理画面の土台（カード・設定・ランク等）は保つ */
  const canSeeAppsMembers = ['assess', 'finalize', 'returns', 'records']
    .some((k) => actorHasPerm(adminActor, k));
  /* 商品バーコード番号・ラベル印刷記録は査定・カード管理・印刷のどれかがある
     スタッフだけ（買取表作成・お知らせ等だけのスタッフには公開情報と同じ形） */
  const canSeeCardBarcodes = ['assess', 'cards', 'print']
    .some((k) => actorHasPerm(adminActor, k));
  send(res, 200, {
    ok: true, actor: adminActor, maintenance: maintenanceState(),
    cards: db.cards.map((c) => {
      const out = adminCard(c);
      if (!canSeeCardBarcodes) { delete out.barcodeNumber; delete out.labelPrintedAt; delete out.labelPrintedPrice; }
      return out;
    }),
    labelUndo: labelUndoView(),
    applications: !canSeeAppsMembers ? [] : [...db.applications].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((a) => {
        const mem = a.memberId ? db.members.find((x) => x.id === a.memberId) : null;
        return {
          ...a, payableAmount: payableAmount(a),
          /* §253 税抜1万円以上の帳簿項目の不足（管理画面で完了前に分かるように） */
          ledgerTaxExcluded: appTaxExcluded(a), ledgerInfoRequired: ledgerInfoRequired(a),
          ledgerMissing: ledgerInfoRequired(a) ? ledgerMissingAll(a) : [],
          // 申込に紐付いたメッセージの要約（店舗管理のみ。申込詳細で未読・履歴が分かるように）
          messageThreads: threadsForApplication(a).map(inquirySummary),
          // 会員番号は店舗管理だけに含める（退会済み会員の申込では出さない）
          memberNumber: mem && !mem.withdrawn ? (mem.memberNumber || '') : '',
          memberRank: mem && !mem.withdrawn ? rankFor(a.memberId).tier.name : null,
          memberRankIcon: mem && !mem.withdrawn ? (rankFor(a.memberId).tier.icon || '') : '',
          memberRankBonusPercent: mem && !mem.withdrawn ? rankFor(a.memberId).tier.bonusPercent : 0,
          // 申込時点の照合用：申込した会員の本人確認ステータス（退会済み・ゲストは null）
          memberIdVerifyStatus: mem && !mem.withdrawn ? ((mem.idVerify && mem.idVerify.status) || 'none') : null,
          assessLock: assessLockView(a.id, adminActor),
        };
      }),
    members: !canSeeAppsMembers ? [] : db.members.map((m) => {
      const st = memberStats(m.id);
      return {
        // 会員番号は退会済みでも廃番として表示する（店頭で古い会員証を読み取ったときの照合用）
        id: m.id, memberNumber: m.memberNumber || '', name: m.name, nickname: m.nickname || '', rankingOptOut: !!m.rankingOptOut, email: m.email, phone: m.phone, address: m.address || '', ...addressDetailOf(m), buybackMissing: buybackMissingRequirements(m, null, 'store'), buybackMissingMail: buybackMissingRequirements(m, null, 'mail'), bank: m.bank || '', occupation: m.withdrawn ? '' : (m.occupation || ''), birthDate: m.withdrawn ? '' : (m.birthDate || ''), createdAt: m.createdAt || '',
        idVerifyStatus: (m.idVerify && m.idVerify.status) || 'none',
        emailVerified: !!m.emailVerifiedAt, emailVerifiedAt: m.emailVerifiedAt || null,
        withdrawn: !!m.withdrawn, withdrawnAt: m.withdrawnAt || '',
        rank: rankFor(m.id), pointBalance: pointBalanceOf(m.id),
        appCount: db.applications.filter((a) => a.memberId === m.id).length,
        paidCount: st.count, totalAmount: st.amount,
        rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount,
      };
    }),
    settings: { shopName: db.settings.shopName, shopIcon: imageUrlOrEmpty(db.settings.shopIcon), shopIconSquare: imageUrlOrEmpty(db.settings.shopIconSquare), shopIconSquareAdmin: imageUrlOrEmpty(db.settings.shopIconSquareAdmin), headerDisplay: headerDisplay(), taxMode: taxModeOf(db.settings.taxMode), address: db.settings.address, hours: db.settings.hours, permitNumber: db.settings.permitNumber, shippingAddress: db.settings.shippingAddress, invoiceNumber: db.settings.invoiceNumber || '', quickSheetShopName: db.settings.quickSheetShopName !== false, salesLabelSameKindEnabled: salesLabelSameKindEnabled(), label72295: normalizeLabel72295(db.settings.label72295), rankingEnabled: rankingEnabled() },
    rankTiers: rankTiersView(), badges: BADGES, statuses: STATUSES,
    internalPriceState: internalPriceStateView(adminActor), /* §275 店内価格は管理画面だけ */
  });
});
/* 会員詳細（店舗管理のみ）：会員証バーコード／会員番号を読み取ったときに開く画面のデータ。
   登録情報・振込先の登録状況・本人確認ステータス・ランク・申込履歴の要約（直近20件）を返す。
   退会済み会員は個人情報を返さず、廃番であることだけを返す */
function adminMemberDetail(m) {
  const st = memberStats(m.id);
  const apps = db.applications.filter((a) => a.memberId === m.id)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const summarizeApp = (a) => ({
    id: a.id, number: a.number, method: a.method, channel: a.channel || 'online', status: a.status,
    ticketDate: a.ticketDate || null, ticketDailyNo: a.ticketDailyNo != null ? a.ticketDailyNo : null,
    createdAt: a.createdAt, totalAmount: a.totalAmount, payableAmount: payableAmount(a),
    rankTierId: a.rankTierId || null, rankTierName: a.rankTierName || '', rankBonusPercent: rankBonusPercentOf(a),
    taxMode: a.taxMode, taxAmount: a.taxAmount || 0, paidAt: a.paidAt || null, paidAmount: a.paidAmount != null ? a.paidAmount : null,
    acceptedAt: a.acceptedAt || null, paperSignedAt: a.paperSignedAt || null, hasSignature: !!a.signature, paymentMethod: a.paymentMethod || null,
    idCheckedAt: a.idCheckedAt || null, returnedCompletedAt: a.returnedCompletedAt || null,
    assessmentItems: (a.assessmentItems || []).map((x) => ({ itemIndex: x.itemIndex, unitIndex: x.unitIndex, qty: assessQty(x), name: x.name, grade: x.grade || '', price: x.price, note: x.note || '', photos: assessPhotosOf(x.photos), returnStatus: x.returnStatus || null, declineQty: assessDeclineQty(x) })), /* 写真・備考も会員詳細へ（§108：要約で落とさない） */
    returnCount: (a.assessmentItems || []).reduce((n, x) => n + assessDeclineQty(x), 0),
    items: (a.items || []).map((i) => ({ cardId: i.cardId || null, name: i.name, kind: i.kind || 'raw', qty: i.qty, unitListPrice: i.unitListPrice, taxMode: i.taxMode || 'incl' })),
  });
  const summary = apps.slice(0, 20).map(summarizeApp);
  /* §230 店頭で会員証を読み取ったときの申込選択用：未完了の店頭申込を
     直近20件の要約とは別に全件返す（古い未完了申込が要約から漏れて
     選択できず、新しい受付を重複して作る事故を防ぐ）。完了の定義は
     画面側 appIsFinished と同じ（辞退でも返却が残っていれば未完了） */
  const openStoreApplications = apps
    .filter((a) => a.method === 'store'
      && !(['支払い完了', '返送済み', 'キャンセル'].includes(a.status)
        || (a.status === '辞退（返送）'
          && !(a.assessmentItems || []).some((x) => assessDeclineQty(x) > 0 && x.returnStatus !== '返送済み'))))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || String(a.number || '').localeCompare(String(b.number || '')))
    .map(summarizeApp);
  if (m.withdrawn) {
    return {
      id: m.id, memberNumber: m.memberNumber || '', withdrawn: true, withdrawnAt: m.withdrawnAt || '',
      appCount: apps.length, paidCount: st.count, totalAmount: st.amount,
      rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount, applications: summary,
      openStoreApplications,
    };
  }
  const iv = m.idVerify || defaultIdVerify();
  const bd = { ...(m.bankDetail || defaultBankDetail()) };
  return {
    id: m.id, memberNumber: m.memberNumber || '', withdrawn: false,
    name: m.name, email: m.email, phone: m.phone, address: m.address || '', ...addressDetailOf(m), buybackMissing: buybackMissingRequirements(m, null, 'store'), buybackMissingMail: buybackMissingRequirements(m, null, 'mail'),
    bank: m.bank || '', bankDetail: bd, occupation: m.occupation || '', birthDate: m.birthDate || '',
    bankRegistered: !!(bd.name || bd.branch || bd.type || bd.number || bd.holder || m.bank),
    idVerify: { status: iv.status || 'none', docType: iv.docType || '', submittedAt: iv.submittedAt || '', verifiedAt: iv.verifiedAt || '', method: iv.method || '', rejectNote: iv.rejectNote || '' },
    hasIdImage: !!m.idImage,
    emailVerified: !!m.emailVerifiedAt, emailVerifiedAt: m.emailVerifiedAt || null,
    rank: rankFor(m.id), createdAt: m.createdAt || '',
    appCount: apps.length, paidCount: st.count, totalAmount: st.amount,
    // うち複製引き継ぎで繰り越したランク実績（paidCount／totalAmount とランク判定に含む。
    // 申込履歴・ランキングには含まれない）。管理画面の会員詳細で内訳として表示する
    rankCarryCount: st.carryCount, rankCarryAmount: st.carryAmount, applications: summary,
    openStoreApplications,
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
  // 会員証の連続読み取り等で同じお客様を二重受付しない（§99）。
  // 明細なしの受付作成で、同じ会員の店頭申込が受付〜査定額提示の途中なら既存を返す。
  // 承諾後（振込待ち等）や明細付き作成は従来どおり新規作成できる。
  const reqItems = Array.isArray(b.items) ? b.items : [];
  const reqFreeItems = Array.isArray(b.freeItems) ? b.freeItems : [];
  if (!reqItems.length && !reqFreeItems.length) {
    const existing = db.applications
      .filter((a) => a.memberId === m.id && a.method === 'store'
        && ['受付済み', '査定中', '査定額提示済み'].includes(a.status))
      .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')))[0];
    if (existing) {
      return send(res, 200, {
        ok: true, duplicate: true, number: existing.number,
        application: { ...existing, payableAmount: payableAmount(existing), memberNumber: m.memberNumber || '' },
      });
    }
  }
  const note = String(b.note != null ? b.note : ((b.customer && b.customer.note) || '')).trim();
  // 職業・生年月日（§158）：店頭受付でも必須。受付時にスタッフが聞いて入力した分
  // （b.occupation / b.birthDate）があれば会員情報へ保存してから受付する。
  // 必須条件の判定より先に取り込む（スタッフ入力で不足が解消するため）
  const ledgerIn = {
    occupation: b.occupation !== undefined ? b.occupation : m.occupation,
    birthDate: b.birthDate !== undefined ? b.birthDate : m.birthDate,
  };
  const ledger = parseLedgerInfo(ledgerIn, true);
  if (ledger.error) return send(res, 400, { ok: false, error: ledger.error, missing: ledger.missing || [], code: 'ledger-required' });
  if (ledger.occupation !== (m.occupation || '') || ledger.birthDate !== (m.birthDate || '')) {
    m.occupation = ledger.occupation; m.birthDate = ledger.birthDate; saveDB();
  }
  // 店頭受付の必須条件（§121・§171）：本人確認書類の画像提出は不要（原本の目視確認で進める）。
  // 氏名・住所・職業・生年月日の不足分は管理画面でそのまま案内できるよう一覧で返す
  const reqErr = buybackRequirementError(m, null, 'store');
  if (reqErr) return send(res, 400, { ok: false, error: reqErr.error, missing: reqErr.missing, code: 'buyback-requirements' });
  const { app, error } = buildApplication({
    method: 'store',
    invoiceIssuer: b.invoiceIssuer, invoiceRegNumber: b.invoiceRegNumber,
    items: Array.isArray(b.items) ? b.items : [],
    freeItems: Array.isArray(b.freeItems) ? b.freeItems : [],
    customer: { name: m.name, phone: m.phone, email: m.email, address: m.address || '', ...addressDetailOf(m), bank: m.bank || '', bankDetail: m.bankDetail || defaultBankDetail(), note, occupation: ledger.occupation, birthDate: ledger.birthDate },
  }, m.id, 'admin-store');
  if (error) return send(res, 400, { ok: false, error });
  send(res, 200, { ok: true, number: app.number, application: { ...app, payableAmount: payableAmount(app), memberNumber: m.memberNumber || '' } });
});
/* 担当者ロックの取得・ハートビート・解放（§155）。開いたスタッフが担当になり、
   他のスタッフが同じ申込を開こうとすると409で止まる。離れて90秒で自動解放。
   オーナーは force-release で解除できる */
route('POST', '/api/admin/applications/:id/lock', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const actor = req.adminActor;
  const b = await readBody(req);
  const action = String(b.action || 'acquire');
  const cur = assessLockOf(app.id);
  const mine = cur && cur.actorKey === actor.role + ':' + actor.id;
  if (action === 'release') {
    if (cur && (mine || actor.role === 'owner')) assessLocks.delete(app.id);
    return send(res, 200, { ok: true, lock: assessLockView(app.id, actor) });
  }
  if (action === 'force-release') {
    if (actor.role !== 'owner') return send(res, 403, { ok: false, error: '担当の強制解除はオーナーのみできます' });
    assessLocks.delete(app.id);
    return send(res, 200, { ok: true, lock: null });
  }
  if (cur && !mine) {
    return send(res, 409, { ok: false, code: 'assess-locked', lock: assessLockView(app.id, actor),
      error: cur.actorName + 'がこの申込を査定中です。同じお客様を2人で査定しないよう、終わるまで待ってください' });
  }
  const now = Date.now();
  assessLocks.set(app.id, { actorKey: actor.role + ':' + actor.id, actorId: actor.id,
    actorName: actor.name, role: actor.role, since: cur ? cur.since : now, lastSeen: now });
  send(res, 200, { ok: true, lock: assessLockView(app.id, actor) });
});
/* 適格請求書発行事業者の申告を管理画面で記録・修正する（§144）。
   店頭受付はスキャン即受付で未確認のまま作られるため、店頭で聞いてここで入れる。
   オンライン申込の申告ミスの修正にも使う。未確認（null）へ戻すこともできる */
route('POST', '/api/admin/applications/:id/invoice-issuer', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  const invoice = parseInvoiceIssuer(b);
  if (invoice.error) return send(res, 400, { ok: false, error: invoice.error });
  app.invoiceIssuer = invoice.value;
  app.invoiceRegNumber = invoice.regNumber;
  saveDB();
  send(res, 200, { ok: true, invoiceIssuer: app.invoiceIssuer, invoiceRegNumber: app.invoiceRegNumber });
});
/* 職業・生年月日を管理画面で記録・修正する（§158）。店頭受付時に聞いて入れるほか、
   既存申込（空欄）の後入力にも使う。申込スナップショットと会員情報の両方を更新する */
route('POST', '/api/admin/applications/:id/ledger', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  const ledger = parseLedgerInfo(b, true);
  if (ledger.error) return send(res, 400, { ok: false, error: ledger.error, missing: ledger.missing || [] });
  if (!app.customer || typeof app.customer !== 'object') app.customer = {};
  app.customer.occupation = ledger.occupation;
  app.customer.birthDate = ledger.birthDate;
  const mem = app.memberId ? db.members.find((x) => x.id === app.memberId) : null;
  if (mem && !mem.withdrawn) { mem.occupation = ledger.occupation; mem.birthDate = ledger.birthDate; }
  saveDB();
  req.adminLogNote = '職業・生年月日を記録（' + app.number + '）';
  send(res, 200, { ok: true, occupation: ledger.occupation, birthDate: ledger.birthDate, age: ageAtDate(ledger.birthDate, app.paidAt || app.acceptedAt || app.createdAt) });
});
/* 会員の職業・生年月日を管理画面で記録・修正する（§158・店頭受付時）。
   空欄だった申込スナップショットにも補完する（記録済みの申込は上書きしない） */
route('POST', '/api/admin/members/:memberId/ledger', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const m = db.members.find((x) => x.id === p.memberId);
  if (!m) return send(res, 404, { ok: false, error: '会員が見つかりません' });
  if (m.withdrawn) return send(res, 400, { ok: false, error: '退会済みの会員には記録できません' });
  const b = await readBody(req);
  const ledger = parseLedgerInfo(b, true);
  if (ledger.error) return send(res, 400, { ok: false, error: ledger.error, missing: ledger.missing || [] });
  m.occupation = ledger.occupation; m.birthDate = ledger.birthDate;
  let filled = 0;
  for (const a of db.applications) {
    if (a.memberId !== m.id || !a.customer) continue;
    if (!String(a.customer.occupation || '').trim()) { a.customer.occupation = ledger.occupation; filled++; }
    if (!normalizeBirthDate(a.customer.birthDate)) a.customer.birthDate = ledger.birthDate;
  }
  saveDB();
  req.adminLogNote = '会員の職業・生年月日を記録（' + (m.memberNumber || '') + '）';
  send(res, 200, { ok: true, occupation: m.occupation, birthDate: m.birthDate, age: ageAtDate(m.birthDate, null), filledApplications: filled, member: adminMemberDetail(m) });
});
/* 店頭の本人確認・目視確認の記録（§171）：画像提出の代わりに、スタッフが身分証の
   原本を見て確認したことを書類種別・日時・担当者で記録する。店頭申込のみ。
   取り消し（checked=false）もできる。取引記録に「店頭で目視確認（書類種別）」と出る */
route('POST', '/api/admin/applications/:id/id-visual-check', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.method !== 'store') return send(res, 400, { ok: false, error: '目視確認の記録は店頭買取のみです。郵送買取は本人確認書類の画像提出が必要です' });
  const b = await readBody(req);
  if (b.checked === true) {
    if (!ID_DOC_TYPES.includes(b.docType)) return send(res, 400, { ok: false, error: '確認した書類の種類を選んでください' });
    app.idVisualCheck = { docType: b.docType, checkedAt: new Date().toISOString(),
      checkedBy: (req.adminActor && req.adminActor.name) || '' };
    req.adminLogNote = '本人確認を目視で確認（' + b.docType + '／' + app.number + '）';
  } else {
    app.idVisualCheck = null;
    req.adminLogNote = '本人確認の目視確認記録を取り消し（' + app.number + '）';
  }
  saveDB();
  send(res, 200, { ok: true, idVisualCheck: app.idVisualCheck });
});
/* 保護者同意書の確認記録（§158・未成年の申込のみ）。確認済みにしないと完了に進めない */
route('POST', '/api/admin/applications/:id/guardian-consent', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  app.guardianConsentCheckedAt = b.checked === true ? new Date().toISOString() : null;
  saveDB();
  req.adminLogNote = '保護者同意書の確認' + (b.checked === true ? '済みに記録' : 'を取り消し') + '（' + app.number + '）';
  send(res, 200, { ok: true, guardianConsentCheckedAt: app.guardianConsentCheckedAt });
});
/* 店頭でのサイン承諾（店舗管理のみ）：査定額を提示した後、お客様ご本人に店舗の端末へ
   サインしていただいて承諾を記録する。お客様が自分のマイページでサインする従来の方法もそのまま使える */
route('POST', '/api/admin/applications/:id/accept-signature', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  // 店頭のデジタルサインはタブレット完結フロー専用エンドポイント（§156）から受け付ける
  if (app.method === 'store') return send(res, 400, { ok: false, error: '店頭買取のサインはタブレット完結フロー（または紙サイン）で記録してください' });
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ承諾できます' });
  { const gate = ledgerGateError(app); if (gate) return send(res, 400, { ok: false, code: 'ledger-required', error: gate, missing: ledgerInfoRequired(app) ? ledgerMissingAll(app) : [], taxExcluded: appTaxExcluded(app) }); }
  const b = await readBody(req);
  if (app.status !== '査定額提示済み') return send(res, 409, { ok: false, code: 'conflict', error: '他のスタッフが先に処理しました（状態：' + app.status + '）。画面を更新して確認してください' });
  const pm = resolvePaymentMethod(app, b.paymentMethod, 'bank');
  if (pm.error) return send(res, 400, { ok: false, error: pm.error });
  // 現金でその場完了する場合は、辞める分を返した確認が全て揃っていること（紙サインと同じ）
  if (pm.method === 'cash') {
    const confirmed = new Set((Array.isArray(b.returnedIndexes) ? b.returnedIndexes : []).map((x) => parseInt(x, 10)));
    const declined = (app.assessmentItems || []).map((x, i) => ({ x, i })).filter(({ x }) => x.returnStatus);
    const unconfirmed = declined.filter(({ x, i }) => x.returnStatus !== '返送済み' && !confirmed.has(i));
    if (unconfirmed.length) return send(res, 400, { ok: false, error: `辞めるカードを返したか確認してください（未確認 ${unconfirmed.reduce((n, { x }) => n + assessDeclineQty(x), 0)} 枚）` });
    for (const { x } of declined) x.returnStatus = '返送済み';
  }
  const err = applySignatureAccept(app, b.signature, pm.method);
  if (err) return send(res, 400, { ok: false, error: err });
  importMemberBankForTransfer(app, pm.method);
  saveNow(); // サイン・紙サイン完了は応答前にDBへ確実に書く
  if (app.status === '支払い完了') { assessLocks.delete(app.id); emailApplicationPaid(app); }
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* タブレット完結フローでのサイン承諾（§156・店頭のみ）：査定結果→辞める選択→確認→
   紙いる/いらない選択→タブレット画面にサイン、の最後に呼ばれる。サイン画像は
   郵送と同じ app.signature に保存され取引記録（帳簿）に残る。紙の選択
   （paperNeeded=true=お客様用＋店用の2枚／false=店用1枚）も記録する。
   辞める分は店頭で返すため、支払い方法によらず返却確認済みであることを検証する。
   現金＝その場で支払い完了（レジ・金種入力は紙サインと同じ）、振込＝振込待ち */
route('POST', '/api/admin/applications/:id/accept-tablet', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (app.method !== 'store') return send(res, 400, { ok: false, error: 'タブレット完結フローは店頭買取のみです。郵送買取はお客様のサイン承諾を使ってください' });
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみタブレットで承諾できます' });
  if (hasNothingToBuy(app)) return send(res, 400, { ok: false, error: '買取する物が無いためサインは不要です。身分証で本人確認して「身分証を確認して返却完了にする」を押してください' });
  const b = await readBody(req);
  /* §257 目視確認はサイン後の最後にチェックして、完了と一緒に送る */
  const visualNow = b.idVisualChecked === true && ID_DOC_TYPES.includes(b.idDocType);
  { const gate = ledgerGateError(app, visualNow); if (gate) return send(res, 400, { ok: false, code: 'ledger-required', error: gate, missing: ledgerInfoRequired(app) ? ledgerMissingAll(app, visualNow) : [], taxExcluded: appTaxExcluded(app) }); }
  if (app.status !== '査定額提示済み') return send(res, 409, { ok: false, code: 'conflict', error: '他のスタッフが先に処理しました（状態：' + app.status + '）。二重に完了はしていません。画面を更新して確認してください' });
  if (!checkAssessLock(req, res, app)) return;
  const pm = resolvePaymentMethod(app, b.paymentMethod, 'cash');
  if (pm.error) return send(res, 400, { ok: false, error: pm.error });
  if (typeof b.paperNeeded !== 'boolean')
    return send(res, 400, { ok: false, error: '明細の紙がいるかどうかを選んでください' });
  const confirmed = new Set((Array.isArray(b.returnedIndexes) ? b.returnedIndexes : []).map((x) => parseInt(x, 10)));
  const declined = (app.assessmentItems || []).map((x, i) => ({ x, i })).filter(({ x }) => x.returnStatus);
  const unconfirmed = declined.filter(({ x, i }) => x.returnStatus !== '返送済み' && !confirmed.has(i));
  if (unconfirmed.length) return send(res, 400, { ok: false, error: `辞めるカードを返したか確認してください（未確認 ${unconfirmed.reduce((n, { x }) => n + assessDeclineQty(x), 0)} 枚）` });
  const bankErr = applyTabletBankDetail(app, pm.method, b.bankDetail);
  if (bankErr) return send(res, 400, { ok: false, error: bankErr });
  const err = applySignatureAccept(app, b.signature, pm.method);
  if (err) return send(res, 400, { ok: false, error: err });
  if (visualNow) app.idVisualCheck = { docType: b.idDocType, checkedAt: new Date().toISOString(),
    checkedBy: (req.adminActor && req.adminActor.name) || '' };
  for (const { x } of declined) x.returnStatus = '返送済み';
  app.tabletSignedAt = app.acceptedAt;
  app.paperCopyChoice = b.paperNeeded ? 'customer-and-shop' : 'shop-only';
  importMemberBankForTransfer(app, pm.method);
  saveNow(); // サイン完了は応答前にDBへ確実に書く
  if (app.status === '支払い完了' || app.status === '返送済み') assessLocks.delete(app.id);
  if (app.status === '支払い完了') emailApplicationPaid(app);
  const drawerJob = maybeKickDrawerForCashBuyback(app);
  ensureCashRegister();
  const cashPayoutAmount = app.paidAmount != null ? app.paidAmount : payableAmount(app);
  const cashDenominationPrompt = !!db.settings.cashRegister.denominationPromptOnCashBuyback
    && app.method === 'store' && app.paymentMethod === 'cash' && app.status === '支払い完了'
    && !hasNothingToBuy(app) && cashPayoutAmount > 0
    && !db.cashEntries.some((e) => e.type === 'buyback-payout' && e.applicationId === app.id);
  req.adminLogNote = 'タブレットサイン承諾（紙：' + (b.paperNeeded ? 'お客様用＋店用2枚' : '店用1枚') + '／' + (pm.method === 'cash' ? '現金' : '振込') + '）';
  send(res, 200, { ok: true, drawerKickQueued: !!drawerJob, cashDenominationPrompt, cashPayoutAmount, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 紙サイン済み・完了（店舗管理のみ）：確定・サイン用A4の店用に手書きサインをもらった場合、
   サイトでデジタルサインを書かなくてよい。辞める分がある場合は「返した」確認済みの明細
   （returnedIndexes）が全て揃っていることをサーバーでも確認し、返送済みにする。
   店頭は支払い方法を選べる（§86）：現金＝その場で支払い完了（振込写真不要）、
   振込＝成立・振込待ち（後で振込写真で支払い完了）。郵送は振込のみ。
   全明細が辞める分なら返送済みで終了する */
route('POST', '/api/admin/applications/:id/accept-paper', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ紙サインで完了できます' });
  // 買取する物が無い場合は紙サインも不要（§103）。身分証確認＋返却完了へ誘導する
  if (app.method === 'store' && hasNothingToBuy(app)) return send(res, 400, { ok: false, error: '買取する物が無いため紙サインは不要です。身分証で本人確認して「身分証を確認して返却完了にする」を押してください' });
  { const gate = ledgerGateError(app); if (gate) return send(res, 400, { ok: false, code: 'ledger-required', error: gate, missing: ledgerInfoRequired(app) ? ledgerMissingAll(app) : [], taxExcluded: appTaxExcluded(app) }); }
  const b = await readBody(req);
  if (app.status !== '査定額提示済み') return send(res, 409, { ok: false, code: 'conflict', error: '他のスタッフが先に処理しました（状態：' + app.status + '）。二重に完了はしていません。画面を更新して確認してください' });
  const pm = resolvePaymentMethod(app, b.paymentMethod, 'cash');
  if (pm.error) return send(res, 400, { ok: false, error: pm.error });
  const confirmed = new Set((Array.isArray(b.returnedIndexes) ? b.returnedIndexes : []).map((x) => parseInt(x, 10)));
  const declined = (app.assessmentItems || []).map((x, i) => ({ x, i })).filter(({ x }) => x.returnStatus);
  const unconfirmed = declined.filter(({ x, i }) => x.returnStatus !== '返送済み' && !confirmed.has(i));
  if (unconfirmed.length) return send(res, 400, { ok: false, error: `辞めるカードを返したか確認してください（未確認 ${unconfirmed.reduce((n, { x }) => n + assessDeclineQty(x), 0)} 枚）` });
  for (const { x } of declined) x.returnStatus = '返送済み';
  const now = new Date().toISOString();
  app.paperSignedAt = now;
  app.acceptedAt = now;
  applyAcceptedPayment(app, pm.method, now);
  importMemberBankForTransfer(app, pm.method);
  saveNow(); // サイン・紙サイン完了は応答前にDBへ確実に書く
  if (app.status === '支払い完了' || app.status === '返送済み') assessLocks.delete(app.id);
  if (app.status === '支払い完了') emailApplicationPaid(app);
  const drawerJob = maybeKickDrawerForCashBuyback(app); // 現金完了でレジを開く（失敗しても完了は止めない）
  // 金種入力画面（§129）：設定ON・店頭現金・支払い完了・お支払い額>0・買取ありのときだけ出す。
  // 振込・郵送・0円・買取なしでは出さない。初期値OFFなので設定でONにした店舗だけ
  ensureCashRegister();
  const cashPayoutAmount = app.paidAmount != null ? app.paidAmount : payableAmount(app);
  const cashDenominationPrompt = !!db.settings.cashRegister.denominationPromptOnCashBuyback
    && app.method === 'store' && app.paymentMethod === 'cash' && app.status === '支払い完了'
    && !hasNothingToBuy(app) && cashPayoutAmount > 0
    && !db.cashEntries.some((e) => e.type === 'buyback-payout' && e.applicationId === app.id);
  send(res, 200, { ok: true, drawerKickQueued: !!drawerJob, cashDenominationPrompt, cashPayoutAmount, application: { ...app, payableAmount: payableAmount(app) } });
});
/* ちょっとだけ買取（クイック買取・§222・店舗管理のみ）：
   会員バーコード・会員登録なしで、物と金額だけ入れて現金でその場で完了する。
   番号札・受付・査定待ちの手順は踏まない。完了後は通常の買取記録（申込）として
   残り、取引記録印刷・在庫連携・棚入れ（§220）にそのままつながる。
   法令対応：合計が税抜1万円以上のときだけ、氏名・住所・職業・生年月日と
   身分証の目視確認を必須にする（会員登録は不要）。税抜1万円未満は本人確認・
   帳簿記録が免除されるため、物と金額だけで完了でき、個人情報は保存しない。
   金額はお客様へ渡す現金の額（税込）として扱い、税抜額は内税10/110で出す */
route('POST', '/api/admin/quick-buyback', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (!rawItems.length || rawItems.length > 50)
    return send(res, 400, { ok: false, error: '買取する物を1〜50行で入力してください' });
  const items = [];
  for (const raw of rawItems) {
    const o = (raw && typeof raw === 'object') ? raw : {};
    const name = String(o.name == null ? '' : o.name).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 200);
    if (!name) return send(res, 400, { ok: false, error: '物の名前を入力してください' });
    const qty = Number(o.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999)
      return send(res, 400, { ok: false, error: '「' + name + '」の個数は1〜999の整数で入力してください' });
    const price = Number(o.price);
    if (!Number.isInteger(price) || price < 0 || price > 100000000)
      return send(res, 400, { ok: false, error: '「' + name + '」の金額は0円以上の整数で入力してください（1点分の金額です）' });
    const rawPhotos = Array.isArray(o.photos) ? o.photos : [];
    if (rawPhotos.length > 6)
      return send(res, 400, { ok: false, error: '「' + name + '」の写真は6枚までです' });
    const photos = [];
    for (const ph of rawPhotos) {
      /* §247 候補で選んだスニダン・メルカリの写真URLは、サーバーで取得して通常の写真として保存する */
      if (typeof ph === 'string' && /^https:\/\/(cdn\.snkrdunk\.com|static\.mercdn\.net)\//.test(ph)) {
        try { photos.push({ url: await fetchImageToUploads(ph, 'quick-market') }); continue; }
        catch (e) { return send(res, 400, { ok: false, error: '「' + name + '」の候補写真が読み込めませんでした' }); }
      }
      /* §272 過去の買取候補の画像（自サイトの画像）は複製して通常の写真として保存する */
      if (typeof ph === 'string' && ph.startsWith('/uploads/')) {
        const copied = copyUploadImage(ph, 'quick-past');
        if (copied) photos.push({ url: copied });
        continue;
      }
      const parsed = parseImageData(ph, 10 * 1024 * 1024);
      if (!parsed) return send(res, 400, { ok: false, error: '「' + name + '」の写真はJPEG/PNG画像で入れてください（1枚10MBまで）' });
      photos.push(parsed);
    }
    items.push({ name, qty, kind: KINDS.some((k) => k.key === o.kind) ? o.kind : 'raw', grade: ['極美品', 'A', 'B', 'C', 'D'].includes(o.grade) ? o.grade : '', price, note: assessNoteOf(o.note), photos }); /* §248 状態（任意）／§270 種類（素体・PSA10〜1・BOX・パック・未開封） */
  }
  const total = items.reduce((n, x) => n + x.price * x.qty, 0);
  if (!(total > 0)) return send(res, 400, { ok: false, error: '合計が0円のため買取できません。金額を入力してください' });
  const taxExcluded = total - Math.floor(total * 10 / 110);
  const infoRequired = taxExcluded >= 10000;
  /* §257 税抜1万円超はサイン後に現金／振込を選べる。振込は口座入力必須で振込待ちになる */
  const paymentMethod = b.paymentMethod === 'bank' ? 'bank' : 'cash';
  if (paymentMethod === 'bank' && !infoRequired)
    return send(res, 400, { ok: false, error: '振込は税抜1万円以上のときに選べます' });
  let bankDetail = defaultBankDetail();
  if (paymentMethod === 'bank') {
    const parsed = parseBankDetail(b.bankDetail);
    if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
    const miss = bankDetailMissing(parsed.value);
    if (miss.length) return send(res, 400, { ok: false, error: '振込先の' + miss.join('・') + 'を入力してください', missing: miss });
    bankDetail = parsed.value;
  }
  let customer = { name: '', nameKana: '', phone: '', email: '', address: '', postal: '', prefecture: '', city: '', addressLine: '', building: '', bank: '', note: '', occupation: '', birthDate: '' };
  /* §241 税抜1万円未満でも名前などは任意で入れられる（必須にはしない）。
     入力した分だけ記録と紙に出る。入力しなければ今まで通り空白 */
  const optCust = (b.customer && typeof b.customer === 'object') ? b.customer : {};
  const optClean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max);
  const optionalInfo = { name: optClean(optCust.name, 100), nameKana: optClean(optCust.nameKana, 100), phone: optClean(optCust.phone, 30), note: optClean(optCust.note, 500) }; /* §266 カナ */
  let idVisualCheck = null;
  const invoice = parseInvoiceIssuer(b); /* §265 手順4のチェック */
  let minor = false;
  let guardianConsentCheckedAt = null;
  if (infoRequired) {
    const cust = (b.customer && typeof b.customer === 'object') ? b.customer : {};
    const name = String(cust.name == null ? '' : cust.name).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 100);
    const addr = addressDetailOf(cust);
    /* §253 不足項目は全部まとめて示す（1つ直すたびに次が出る形にしない） */
    const missing = [];
    if (!name) missing.push('氏名');
    if (!optionalInfo.nameKana) missing.push('氏名（カナ）'); /* §266 */
    if (invoice.error) missing.push(invoice.error.includes('登録番号') ? '適格請求書発行事業者の登録番号（T＋13桁）' : '適格請求書発行事業者かどうか（です／違います）');
    else if (invoice.value === null) missing.push('適格請求書発行事業者かどうか（です／違います）');
    if (addr.postal.replace(/[^0-9]/g, '').length !== 7) missing.push('郵便番号');
    if (!addr.prefecture) missing.push('都道府県');
    if (!addr.city) missing.push('市区町村');
    if (!addr.addressLine) missing.push('番地');
    const ledger = parseLedgerInfo(cust, true);
    for (const k of ledgerMissingOf(cust)) if (!missing.includes(k)) missing.push(k);
    if (!ID_DOC_TYPES.includes(b.idDocType) || b.idVisualChecked !== true) missing.push('本人確認（身分証の目視確認と書類の種類）');
    const age = ledger.error ? null : ageAtDate(ledger.birthDate, new Date().toISOString());
    minor = age != null && age < 18;
    if (minor && b.guardianConsentChecked !== true) missing.push('保護者同意書の確認');
    if (missing.length)
      return send(res, 400, { ok: false, code: 'quick-info-required', taxExcluded, infoRequired: true,
        error: '合計が税抜1万円以上のため、古物商の帳簿に必要な項目が揃うまで完了できません（不足：' + missing.join('・') + '。会員登録は不要です）', missing });
    if (minor) guardianConsentCheckedAt = new Date().toISOString();
    customer = { name, nameKana: optionalInfo.nameKana, phone: optionalInfo.phone, email: '', address: composeAddress(addr), ...addr, bank: composeBank(bankDetail), bankDetail, note: optionalInfo.note, occupation: ledger.occupation, birthDate: ledger.birthDate };
    idVisualCheck = { docType: b.idDocType, checkedAt: new Date().toISOString(),
      checkedBy: (req.adminActor && req.adminActor.name) || '' };
  }
  if (!infoRequired) {
    if (invoice.error) return send(res, 400, { ok: false, error: invoice.error });
    customer = { ...customer, ...optionalInfo };
  }
  /* 承諾書・サインは任意（海斗「買取承諾書などもいらない？」）：無くても完了できる。
     タブレットでサインをもらった場合だけ送られてきて、記録に残る */
  let signatureParsed = null;
  if (b.signature !== undefined && b.signature !== null && b.signature !== '') {
    signatureParsed = parseImageData(b.signature, 5 * 1024 * 1024);
    if (!signatureParsed) return send(res, 400, { ok: false, error: 'サイン画像が読み取れませんでした。サインを書き直すか、サインなしで完了してください' });
  }
  /* 検証が全部通ってから写真を保存する（失敗時に孤立ファイルを作らない） */
  const appId = uid();
  const written = [];
  try {
    for (const x of items) {
      x.photoUrls = x.photos.map((parsed) => {
        if (parsed.url) return parsed.url; /* §247 候補写真（取得済み） */
        const fname = `${appId}-${crypto.randomBytes(16).toString('hex')}.${parsed.ext}`;
        fs.writeFileSync(path.join(UPLOAD_DIR, fname), parsed.buf);
        if (fs.statSync(path.join(UPLOAD_DIR, fname)).size !== parsed.buf.length) throw new Error('size mismatch');
        written.push(fname);
        return '/uploads/' + fname;
      });
      delete x.photos;
    }
    if (signatureParsed) {
      const fname = `sign-${appId}-${crypto.randomBytes(16).toString('hex')}.${signatureParsed.ext}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, fname), signatureParsed.buf);
      if (fs.statSync(path.join(UPLOAD_DIR, fname)).size !== signatureParsed.buf.length) throw new Error('size mismatch');
      written.push(fname);
      signatureParsed = '/uploads/' + fname;
    }
  } catch (e) {
    for (const f of written) { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch {} }
    return send(res, 500, { ok: false, error: '写真の保存に失敗しました。通信を確認して、もう一度完了を押してください' });
  }
  db.settings.appSeq += 1;
  const number = 'KB-' + String(db.settings.appSeq).padStart(6, '0');
  const now = new Date().toISOString();
  const actor = req.adminActor || {};
  const app = {
    id: appId, number, method: 'store', channel: 'quick', memberId: null,
    ticketDate: null, ticketDailyNo: null, // 番号札は出さない
    customer,
    items: items.map((x) => ({ cardId: null, name: x.name, category: 'リスト外', qty: x.qty, kind: x.kind,
      unitListPrice: 0, badge: '', bonusPercent: 0, image: '', taxMode: 'incl' })),
    assessmentItems: items.map((x, idx) => ({ itemIndex: idx, unitIndex: 0, qty: x.qty, name: x.name, kind: x.kind,
      grade: ['極美品', 'A', 'B', 'C', 'D'].includes(x.grade) ? x.grade : '', price: x.price, note: x.note, photos: x.photoUrls, returnStatus: null, declineQty: 0 })),
    status: '受付済み', totalAmount: total, createdAt: now,
    minor, guardianConsentCheckedAt,
    invoiceIssuer: invoice.value, invoiceRegNumber: invoice.regNumber, /* §265 */
    recordPrintedAt: null,
    taxMode: 'incl', taxableBase: 0, taxAmount: 0,
    rankTierId: null, rankTierName: '', rankBonusPercent: 0,
    coupon: null, couponNote: '',
    signature: signatureParsed || null, acceptedAt: now, paperSignedAt: null,
    tabletSignedAt: signatureParsed ? now : null, paperCopyChoice: null, paymentMethod: null,
    idCheckedAt: null, idVisualCheck, returnedCompletedAt: null,
    paymentPhotos: [], paidAt: null, paymentAmountMemo: null, paidAmount: null, assessRev: 0,
    /* ちょっとだけ買取の記録：担当スタッフと、情報入力の要否（税抜1万円の線引き） */
    quickBuyback: true, quickTaxExcluded: taxExcluded, quickInfoRequired: infoRequired,
    completedBy: { role: actor.role || '', id: actor.id || '', name: actor.name || '' },
  };
  db.applications.push(app);
  applyAcceptedPayment(app, paymentMethod, now); // 現金＝支払い完了＋在庫連携／振込＝振込待ち（§257）
  saveNow(); // 完了は応答前にDBへ確実に書く
  const drawerJob = maybeKickDrawerForCashBuyback(app);
  ensureCashRegister();
  const cashPayoutAmount = app.paidAmount != null ? app.paidAmount : payableAmount(app);
  const cashDenominationPrompt = paymentMethod === 'cash' && !!db.settings.cashRegister.denominationPromptOnCashBuyback
    && cashPayoutAmount > 0
    && !db.cashEntries.some((e) => e.type === 'buyback-payout' && e.applicationId === app.id);
  req.adminLogNote = 'ちょっとだけ買取完了（' + number + '／合計' + total.toLocaleString('ja-JP') + '円／' + (paymentMethod === 'bank' ? '振込待ち／' : '現金／')
    + (infoRequired ? '税抜1万円以上・本人確認記録あり' : (optionalInfo.name || optionalInfo.phone || optionalInfo.note) ? '税抜1万円未満・任意入力あり' : '税抜1万円未満・情報なし') + '）';
  send(res, 200, { ok: true, drawerKickQueued: !!drawerJob, cashDenominationPrompt, cashPayoutAmount,
    taxExcluded, infoRequired, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 店頭での辞退（店舗管理のみ）：お客様が査定に同意しない場合に、その場で辞退として記録する */
route('POST', '/api/admin/applications/:id/decline', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (app.status !== '査定額提示済み') return send(res, 400, { ok: false, error: '査定額の提示後にのみ辞退できます' });
  applyDecline(app);
  assessLocks.delete(app.id);
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 店頭で買取する物が無い場合の返却完了（§103・店舗管理のみ）：
   全明細が辞める分、または明細自体が無い店頭申込は、紙サイン・支払いをせず、
   身分証を見て本人であることを確認し、辞める分を全部返したら完了にする。
   身分証確認チェック（idChecked）と返却確認（returnedIndexes）の両方をサーバーでも検証する */
route('POST', '/api/admin/applications/:id/complete-return', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (app.method !== 'store') return send(res, 400, { ok: false, error: '郵送買取は返送一覧から返送作業を行ってください' });
  if (!['受付済み', '査定中', '査定額提示済み', '辞退（返送）'].includes(app.status))
    return send(res, 400, { ok: false, error: 'この申込は返却完了にできません（状態：' + app.status + '）' });
  if (!hasNothingToBuy(app))
    return send(res, 400, { ok: false, error: '買取する物が残っています。辞める分を全部選んでから返却完了にしてください' });
  const b = await readBody(req);
  if (!['受付済み', '査定中', '査定額提示済み', '辞退（返送）'].includes(app.status) || !hasNothingToBuy(app))
    return send(res, 409, { ok: false, code: 'conflict', error: '他のスタッフが先に処理しました（状態：' + app.status + '）。画面を更新して確認してください' });
  if (b.idChecked !== true)
    return send(res, 400, { ok: false, error: '身分証を見て本人であることを確認し、チェックを付けてください' });
  if (b.idDocType !== undefined && b.idDocType !== '' && !ID_DOC_TYPES.includes(b.idDocType))
    return send(res, 400, { ok: false, error: '確認した書類の種類を選んでください' });
  const confirmed = new Set((Array.isArray(b.returnedIndexes) ? b.returnedIndexes : []).map((x) => parseInt(x, 10)));
  const declined = (app.assessmentItems || []).map((x, i) => ({ x, i })).filter(({ x }) => x.returnStatus);
  const unconfirmed = declined.filter(({ x, i }) => x.returnStatus !== '返送済み' && !confirmed.has(i));
  if (unconfirmed.length) return send(res, 400, { ok: false, error: `辞めるカードを返したか確認してください（未確認 ${unconfirmed.reduce((n, { x }) => n + assessDeclineQty(x), 0)} 枚）` });
  for (const { x } of declined) x.returnStatus = '返送済み';
  const now = new Date().toISOString();
  app.idCheckedAt = now;
  // 買取なし返却の目視確認も取引記録に残す（§171。書類種別が来ていれば記録する）
  if (ID_DOC_TYPES.includes(b.idDocType)) {
    app.idVisualCheck = { docType: b.idDocType, checkedAt: now,
      checkedBy: (req.adminActor && req.adminActor.name) || '' };
  }
  app.returnedCompletedAt = now;
  app.status = '返送済み';
  assessLocks.delete(app.id);
  saveNow();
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
  const view = (m) => {
    /* §223 本人確認書類コピーを別のファイルで保管しても取引と照合できるよう、
       その会員の買取申込番号（取引ID）を直近10件＋総件数で返す（管理画面の印刷用のみ） */
    const apps = (db.applications || []).filter((a) => a.memberId === m.id)
      .sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
    return {
      id: m.id, memberNumber: m.memberNumber || '', name: m.name, phone: m.phone, email: m.email,
      docType: (m.idVerify && m.idVerify.docType) || '', submittedAt: (m.idVerify && m.idVerify.submittedAt) || '',
      verifiedAt: (m.idVerify && m.idVerify.verifiedAt) || '', method: (m.idVerify && m.idVerify.method) || '',
      hasImage: !!m.idImage,
      applicationNumbers: apps.slice(0, 10).map((a) => a.number),
      applicationCount: apps.length,
    };
  };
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
  res.writeHead(200, { 'Content-Type': path.extname(f).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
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

/* クーポン管理（§163）：一覧・作成・編集・削除。バーコードは作成時に自動発行し固定。
   削除はオーナーのみ（削除系の既存ルール）。スタッフは coupons 権限で作成・編集可。
   印刷・画像コピーでは使用済みにならない（使用は申込への適用時だけ数える） */
route('GET', '/api/admin/coupons', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCoupons();
  send(res, 200, { ok: true, coupons: db.coupons.map(couponAdminView),
    categories: [...new Set(db.cards.map((x) => x.category).filter(Boolean))],
    products: db.cards.map((x) => ({ id: x.id, name: x.name, category: x.category || '' })),
    rankTiers: rankTiersView() });
});
route('POST', '/api/admin/coupons/preview', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const cpn = findCouponByBarcode(b.couponBarcode || '');
  if (!cpn) return send(res, 404, { ok: false, error: 'このクーポンバーコードは見つかりませんでした' });
  const app = b.applicationId ? db.applications.find((a) => a.id === b.applicationId) : null;
  const member = app && app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const err = couponAttachError(cpn, { member, channel: app && app.method === 'store' ? 'store' : 'online', excludeAppId: app ? app.id : '' });
  if (err) return send(res, 400, { ok: false, error: err });
  /* §219 この申込の会員の使用回数（紙クーポンでも会計前に分かるように） */
  const memberCouponUsage = member ? { memberNumber: member.memberNumber || '',
    usedCount: couponUsageCount(cpn.id, member.id, app ? app.id : ''),
    limitPerMember: cpn.usageLimitPerMember || 0 } : null;
  send(res, 200, { ok: true, coupon: couponAdminView(cpn), memberCouponUsage });
});
route('POST', '/api/admin/coupons', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const parsed = parseCouponBody(b, null);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  const now = new Date().toISOString();
  const cpn = { id: uid(), barcode: nextCouponBarcode(), ...parsed.fields, createdAt: now, updatedAt: now };
  db.coupons.push(cpn);
  saveDB();
  send(res, 200, { ok: true, coupon: couponAdminView(cpn) });
});
route('PUT', '/api/admin/coupons/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCoupons();
  const cpn = db.coupons.find((x) => x.id === p.id);
  if (!cpn) return send(res, 404, { ok: false, error: 'クーポンが見つかりません' });
  const b = await readBody(req);
  const parsed = parseCouponBody(b, cpn);
  if (parsed.error) return send(res, 400, { ok: false, error: parsed.error });
  Object.assign(cpn, parsed.fields, { updatedAt: new Date().toISOString() });
  saveDB();
  send(res, 200, { ok: true, coupon: couponAdminView(cpn) });
});
route('DELETE', '/api/admin/coupons/:id', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  ensureCoupons();
  const idx = db.coupons.findIndex((x) => x.id === p.id);
  if (idx < 0) return send(res, 404, { ok: false, error: 'クーポンが見つかりません' });
  const [removed] = db.coupons.splice(idx, 1);
  db.couponUsages = db.couponUsages.filter((u) => u.couponId !== removed.id);
  saveDB();
  send(res, 200, { ok: true });
});
/* 店頭査定へのクーポン適用・取り外し：バーコードをスキャンして申込に紐付ける。
   承諾・支払い前だけ付け外しでき、付けた時点で使用を確保する */
route('POST', '/api/admin/applications/:id/coupon', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (!['受付済み', '査定中', '査定額提示済み'].includes(app.status)) {
    return send(res, 400, { ok: false, error: 'この申込は「' + app.status + '」のため、クーポンを付け外しできません' });
  }
  const b = await readBody(req);
  const code = String(b.couponBarcode || '').trim();
  if (!code) {
    releaseCouponUsage(app);
    app.coupon = null; app.couponNote = '';
    refreshAppTax(app); bumpAssessRev(app); saveDB();
    return send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app), couponUplift: 0 } });
  }
  const cpn = findCouponByBarcode(code);
  if (!cpn) return send(res, 404, { ok: false, error: 'このクーポンバーコードは見つかりませんでした' });
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const err = couponAttachError(cpn, { member, channel: app.method === 'store' ? 'store' : 'online', excludeAppId: app.id });
  if (err) return send(res, 400, { ok: false, error: err });
  releaseCouponUsage(app); // 付け替え時は前の使用を戻す
  app.coupon = couponSnapshot(cpn); app.couponNote = '';
  recordCouponUsage(cpn, app, member, app.method === 'store' ? 'store' : 'online');
  refreshAppTax(app); bumpAssessRev(app); saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app), couponUplift: couponUpliftAmount(app) } });
});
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

/* ---- §247 相場参考（スニダン・メルカリ、試作） ----
   公式APIが無いため、公開ページ／検索の応答を手動ボタンで読みに行く参考表示のみ。
   買取価格・販売価格を自動では書き換えない。同じ内容は6時間キャッシュし、
   相手へのアクセスは手動操作のときだけ・控えめにする。管理画面（カード管理権限）だけ。
   スニダン：カードに紐づけた商品URL（snkrdunk.com/apparels/数字）の
   構造化データ（lowPrice=最安値・offerCount=出品数）を読む。
   メルカリ：検索キーワードで売れた出品（直近30件）の価格の最安・中央・最高と、
   販売中の最安を読む。キーワード次第で別カード・まとめ売りが混ざるため参考値。 */
function marketSnkrdunkUrlOf(v){
  const s=String(v||'').trim();
  const m=s.match(/^https:\/\/snkrdunk\.com\/apparels\/(\d+)\/?(?:[?#].*)?$/);
  return m?('https://snkrdunk.com/apparels/'+m[1]):'';
}
const marketCache=new Map(); /* key -> {at, data} */
const MARKET_CACHE_MS=6*60*60*1000;
function marketStats(prices){
  const a=prices.filter(n=>Number.isFinite(n)&&n>0).sort((x,y)=>x-y);
  if(!a.length) return null;
  const mid=a.length%2?a[(a.length-1)/2]:Math.round((a[a.length/2-1]+a[a.length/2])/2);
  return {count:a.length,min:a[0],median:mid,max:a[a.length-1]};
}
async function marketFetchText(url,opts){
  const ctrl=new AbortController(); const t=setTimeout(()=>ctrl.abort(),12000);
  try{
    /* §252 本番（海外IP）でも日本語ページを返してもらえるよう言語・UAを明示する */
    const r=await fetch(url,{...(opts||{}),signal:ctrl.signal,headers:{
      'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Accept-Language':'ja-JP,ja;q=0.9','Accept':'text/html,application/json;q=0.9,*/*;q=0.8',
      ...((opts&&opts.headers)||{})}});
    const text=await r.text();
    if(!r.ok) throw new Error('HTTP '+r.status);
    return text;
  }finally{ clearTimeout(t); }
}
/* §252 検索キーワードの寄せ：ひらがな→カタカナ（「ぴか」だとスニダンで当たらないため）、
   全角英数→半角、空白の整理。カード名はカタカナ表記が基本 */
function marketKeywordOf(v){
  return String(v||'').trim().slice(0,100)
    .replace(/[ぁ-ゖ]/g,c=>String.fromCharCode(c.charCodeAt(0)+0x60))
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0))
    /* §256 「カイリユウ」「ピカチユウ」のような大きいヤユヨ入力でも当たるよう、
       拗音になりやすい並びだけ小さいャュョに寄せる */
    .replace(/([キシチニヒミリギジヂビピ])([ヤユヨ])/g,(m,a,b)=>a+({ヤ:'ャ',ユ:'ュ',ヨ:'ョ'}[b]))
    .replace(/\s+/g,' ');
}
async function marketSnkrdunk(url){
  const html=await marketFetchText(url);
  const m=html.match(/"@type":"Product"[\s\S]*?"lowPrice":(\d+)[\s\S]*?"offerCount":(\d+)/);
  if(!m) throw new Error('価格が読み取れませんでした');
  const nameM=html.match(/<title>([^<]+)<\/title>/);
  return {lowPrice:Number(m[1]),offerCount:Number(m[2]),url,
    title:nameM?nameM[1].replace(/通販・買取・相場｜スニダン$/,'') : ''};
}
function marketMercariDpop(url){
  const {publicKey,privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'});
  const jwk=publicKey.export({format:'jwk'});
  const b64=(o)=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const data=b64({typ:'dpop+jwt',alg:'ES256',jwk:{kty:jwk.kty,crv:jwk.crv,x:jwk.x,y:jwk.y}})
    +'.'+b64({iat:Math.floor(Date.now()/1000),jti:crypto.randomUUID(),htu:url,htm:'POST'});
  const sig=crypto.sign('sha256',Buffer.from(data),{key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
  return data+'.'+sig;
}
/* §253 候補はカードだけ／§254 候補の写真もカード画像だけ、だったが
   §256 海斗「出てこないカードかなりある」「そこまで厳しくしないで」により緩めた。
   カード以外が少し混ざっても、出てくるカードが多い方を優先する。
   §271 海斗「パックやBOXが表示されない」：スニダンはシングルカード（6/33）だけでなく
   トレカ（ボックス・パック）（6/26）も別に検索し、パック・BOXが候補に必ず混ざる形にした
   （シングルだけの検索ではパック・BOXは出てこなかった）。
   メルカリはトレーディングカードのカテゴリで検索し（実測：ポケモン1289／遊戯王1152／
   デュエマ1290／ヴァイス1293／ワンピース1409／ドラゴンボール系7243・7251・7252・10861／
   コナン10864 等）、明らかなグッズ・まとめ売りだけ除く。パック・BOXの出品も候補に混ぜる */
const MARKET_GOODS_WORDS = /(ぬいぐるみ|フィギュア|マスコット|キーホルダー|アクスタ|アクリルスタンド|缶バッジ|ステッカー|ポストカード|チェキ|カレンダー|タオル|Tシャツ|パーカー|リュック|スニーカー|シューズ|キャップ|スマホケース|クリアファイル|下敷き|文房具|DVD|Blu-ray|ゲームソフト|空箱|まとめ売り|大量|引退品|オリパ|福袋|一番くじ|プライズ|デッキシールド|スリーブ|プレイマット|デッキケース|ストレージボックス|バインダー|カードファイル)/i;
function marketMainTitle(name){
  return String(name||'').split(/[\[【(（]/)[0];
}
function marketIsCardName(name){
  const n=String(name||'');
  return !!n && !MARKET_GOODS_WORDS.test(n);
}
const MARKET_MERCARI_CARD_CATEGORIES = new Set(['1152','1289','1290','1293','1409','7243','7251','7252','10861','10864']);
function marketMercariPhotoIsCard(it){
  const n=String((it&&it.name)||'');
  if(!n || MARKET_GOODS_WORDS.test(n)) return false;
  if(MARKET_MERCARI_CARD_CATEGORIES.has(String(it.categoryId||''))) return true;
  if(/\b\d{1,3}\/\d{1,3}\b/.test(n) || /\b[A-Za-z]{1,6}\d{0,3}-[A-Za-z0-9]{2,}\b/.test(n)) return true;
  return /(ポケモンカード|ポケカ|ワンピースカード|遊戯王|デュエル・マスターズ|ヴァイスシュヴァルツ|カードゲーム|PSA\s*10)/i.test(n);
}
function marketMercariIsCard(it){ return marketMercariPhotoIsCard(it); }
/* §271 パック・BOXそのものの候補かどうか。シングルカード名の括弧の中にある
   収録パック名（例：ピカチュウex SAR（拡張パック「…」））はパック扱いにしない。
   §286 海斗「未開封となってるものがパック扱いになってる」「素体のやつも」：
   未開封・シュリンクと書いてある物はパックではなく未開封、素体と書いてある物や
   型番のあるシングルはパックにしない。ブースターはポケモンの名前でもあるため、
   ブースターパックと書いてあるときだけパックにする。
   §290 海斗「まだデッキなどが未開封になってない」：デッキ製品とセット製品は
   パックにしない。§291 海斗「PSAがBOXやパックになる時がある。デッキはBOX」：
   デッキ製品は未開封ではなくBOXにする（セット製品は未開封のまま）。
   デッキビルドBOX等のBOX製品はBOXのまま、デッキビルドパック等の
   パック製品はパックのまま。PSAは【PSA10】・[PSA10]・（PSA10）のように
   括弧の中に書いてある物や、ＰＳＡ１０・PSA-10の書き方でもPSAにする
   （括弧を消してから判定していたため、名前にBOX・パックの語があると
   PSAがBOX・パックになっていた）。
   判定の優先順位は PSA等級 → サプライ → 素体明記 → デッキ（BOX） → 未開封 → BOX → セット（未開封） → パック → 素体 */
function marketKindInfoOf(name){
  const rawName=String(name||'');
  /* §291 全角の英数字を半角にそろえる（ＰＳＡ１０・ＢＯＸ等） */
  const flat=rawName.replace(/[Ａ-Ｚａ-ｚ０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0));
  const n=flat.replace(/\[[^\]]*\]/g,' ').replace(/[（(][^）)]*[）)]/g,' ')
    .replace(/(拡張パック|ハイクラスパック|強化拡張パック|ブースターパック|パック|デッキ|BOX|ボックス)(収録|から|開封|封入)/gi,' ')
    .replace(/収録(パック|デッキ)/gi,' ');
  /* §291 PSAだけは括弧を消す前の名前で見る（【PSA10】等を落とさない） */
  const psa=flat.match(/PSA[\s\-:：/／・]*(10|[1-9])(?!\d)/i);
  if(psa&&!/(PSA[\s\-:：/／・]*(?:10|[1-9])\s*(狙い|相当|級)|未鑑定|素体)/i.test(flat))
    return {kind:'psa'+psa[1],explicit:true,kinds:['psa'+psa[1]]};
  if(/(PSA|BGS|CGC|ARS|鑑定|スラブ)/i.test(flat)&&!/(素体|未鑑定|狙い|相当|級)/i.test(flat))
    return {kind:'',explicit:true,kinds:[]}; /* 他の鑑定品は素体・PSAの価格に混ぜない */
  if(/(スリーブ|デッキケース|デッキシールド|プレイマット|ストレージボックス|デッキボックス|バインダー|カードファイル|ローダー|トップローダー|マグネットローダー)/i.test(n))
    return {kind:'supply',explicit:true,kinds:['supply']};
  if(/(素体|未鑑定|PSA[\s\-:：/／・]*(?:10|[1-9])\s*(狙い|相当|級))/i.test(flat))
    return {kind:'raw',explicit:true,kinds:['raw']};
  const sealed=/(未開封|シュリンク)/i.test(n)&&!/(シュリンク(なし|無し|無)|未開封(ではない|じゃない))/.test(n);
  const box=/(BOX|ボックス)/i.test(n);
  const pack=/パック/i.test(n);
  /* §291 デッキ製品はBOX、セット製品は未開封。デッキビルドパック／
     デッキ改造パックは名前にデッキが入っていてもパック製品なので除く */
  const deckPhrase=/(スタートデッキ|構築済みデッキ|デッキセット|マスターデッキ|バトルマスターデッキ|ストラクチャーデッキ)/i.test(n);
  const setPhrase=/(スペシャルセット|プレミアムセット|スターターセット|コレクションセット|トレーナーセット|プレミアムカードコレクション)/i.test(n);
  const deckProduct=(deckPhrase||/デッキ/i.test(n))
    &&!/(デッキビルドパック|デッキ改造パック|ボーナスパック)/i.test(n); /* ボーナスパックはパック製品 */
  const singleLike=/\d{1,3}\/\d{1,3}/.test(n)
    ||/(^|[\s　])(SAR|SR|AR|CHR|CSR|UR|HR|RRR|RR|ACE)([\s　]|$)/.test(n);
  /* 型番・レアリティのあるシングルに「デッキ用」等と付いているだけの物は素体。
     デッキ製品の名前（スタートデッキ等）で書いてある物はBOX（§291） */
  const isDeck=deckProduct&&(deckPhrase||!singleLike);
  if(isDeck)return {kind:'box',explicit:true,kinds:['box']}; /* 未開封と書いてあってもデッキはBOX */
  if(sealed){
    /* 売れた価格の集計では、未開封BOXはBOXにも、未開封パックはパックにも数える
       （種類をBOX・パックで選んだときも自動価格が出るように）。候補の種類は未開封 */
    const kinds=['sealed']; if(box)kinds.push('box'); else if(pack&&!setPhrase)kinds.push('pack');
    return {kind:'sealed',explicit:true,kinds};
  }
  if(box)return {kind:'box',explicit:true,kinds:['box']};
  if(setPhrase)return {kind:'sealed',explicit:true,kinds:['sealed']}; /* §290 セット製品は未開封 */
  if(deckProduct)return {kind:'raw',explicit:true,kinds:['raw']}; /* デッキ用シングル */
  /* §286 型番・レアリティのあるシングルは、収録パック名が書いてあっても素体
     （例：ブースターex SAR スカーレット&バイオレット ハイクラスパック …） */
  if(pack&&/パック/.test(n)&&!/(確定|封入|当たり)/.test(n)
    &&(/\d{1,3}\/\d{1,3}/.test(n)||/(^|[\s　])(SAR|SR|AR|CHR|CSR|UR|HR|RRR|RR|ACE)([\s　]|$)/.test(n)))
    return {kind:'raw',explicit:true,kinds:['raw']};
  if(pack)return {kind:'pack',explicit:true,kinds:['pack']};
  /* 型番のある物はシングル（素体）。何も書いていない物も素体が初期値だが、
     スニダンのボックス・パックのカテゴリで出た物だけは呼び出し側でパックにできる */
  return {kind:'raw',explicit:/\d{1,3}\/\d{1,3}/.test(n),kinds:['raw']};
}
function marketSealedBoxPackKindOf(name){
  const k=marketKindInfoOf(name).kind;
  return ['sealed','box','pack'].includes(k)?k:'';
}
function marketKeywordWantsPackBox(keyword,kind){
  if(['box','pack','sealed','unopened'].includes(String(kind||'')))return true; /* §286 未開封も */
  return /(BOX|ボックス|パック|デッキ|未開封|シュリンク)/i.test(String(keyword||''));
}

/* §253 入力と関係ない候補を出さない（「あ」でルギアが出た報告）。
   1文字は名前の先頭がその文字（濁点・半濁点違い可）のものだけ、
   2文字以上は名前にその文字列を含むものだけ。関係ない候補への落とし込みはしない */
function marketNameKey(v){
  return marketKeywordOf(v).toLowerCase()
    .replace(/[ァィゥェォッャュョヮヵヶ]/g,c=>({ァ:'ア',ィ:'イ',ゥ:'ウ',ェ:'エ',ォ:'オ',ッ:'ツ',ャ:'ヤ',ュ:'ユ',ョ:'ヨ',ヮ:'ワ',ヵ:'カ',ヶ:'ケ'}[c]))
    .replace(/ユウ/g,'ユ').replace(/ヨウ/g,'ヨ').replace(/オウ/g,'オ')
    .replace(/[\s　・:：\[\]【】()（）「」『』_\-ー]/g,'')
    .normalize('NFD').replace(/[\u3099\u309a]/g,'').normalize('NFC');
}
function marketNameMatchesKeyword(name,keyword){
  const rawTokens=String(keyword||'').trim().split(/[\s　]+/).filter(Boolean);
  const tokens=(rawTokens.length?rawTokens:[keyword]).map(marketNameKey).filter(Boolean);
  if(!tokens.length)return false;
  const nameKey=marketNameKey(name);
  /* §256 「ピカチュウ SAR」のように語が離れていても当たるよう、語ごとに含むかを見る。
     1文字の語だけは単語の先頭（「あ」でルギアを出さない） */
  return tokens.every(k=>{
    if(k.length>=2)return nameKey.includes(k);
    const segments=marketMainTitle(name).split(/[\s　・:：\[\]【】()（）「」『』_\/-]+/).filter(Boolean);
    return segments.some(seg=>marketNameKey(seg).startsWith(k));
  });
}
async function marketMercariSearchPage(keyword,status,sort,pageToken){
  const url='https://api.mercari.jp/v2/entities:search';
  const body={userId:'',pageSize:100,pageToken:pageToken||'',searchSessionId:crypto.randomUUID(),
    indexRouting:'INDEX_ROUTING_UNSPECIFIED',thumbnailTypes:[],
    searchCondition:{keyword,sort:sort||'SORT_SCORE',order:'ORDER_DESC',status:[status],excludeKeyword:'',
      categoryId:[...MARKET_MERCARI_CARD_CATEGORIES].map(Number),brandId:[],sellerId:[],priceMin:0,priceMax:0,itemConditionId:[],shippingPayerId:[],
      shippingFromArea:[],shippingMethod:[],colorId:[],hasCoupon:false,attributes:[],itemTypes:[],skuIds:[],shopIds:[]},
    defaultDatasets:['DATASET_TYPE_MERCARI'],serviceFrom:'suruga'};
  const text=await marketFetchText(url,{method:'POST',
    headers:{'Content-Type':'application/json','X-Platform':'web','DPoP':marketMercariDpop(url),
      'Origin':'https://jp.mercari.com','Referer':'https://jp.mercari.com/'}, /* §252 */
    body:JSON.stringify(body)});
  const j=JSON.parse(text);
  const items=(j.items||[]).map(it=>({name:String(it.name||''),price:Number(it.price)||0,categoryId:String(it.categoryId||''),image:String((it.thumbnails&&it.thumbnails[0])||''),
    created:Number(it.created)||0,updated:Number(it.updated)||0,
    url:'https://jp.mercari.com/item/'+String(it.id||'')}));
  const nextPageToken=String((j.meta&&j.meta.nextPageToken)||j.nextPageToken||'');
  return {items,nextPageToken};
}
async function marketMercariSearch(keyword,status,sort){
  return (await marketMercariSearchPage(keyword,status,sort,'')).items;
}
/* §256 素体とPSA10の「一番最新の売れた価格」（直近1件。平均・中央値ではない）。
   前の売れた価格の1.5倍以上かつ500円以上高いときは警告（入力・完了は止めない） */
function marketMedianOfPrices(prices){
  const a=(prices||[]).map(Number).filter(n=>n>0).sort((x,y)=>x-y);
  if(!a.length)return null;
  const mid=Math.floor(a.length/2);
  return a.length%2?a[mid]:Math.round((a[mid-1]+a[mid])/2);
}
function marketAutoBaseOf(recent){
  /* §289 自動価格の元は一番最近の1件ではなく、直近5件の真ん中（中央値）。
     ただし真ん中から2倍以上／半分以下で、500円以上離れた価格は、
     まとめ売り・送料込み・状態違い等に引っ張られないよう除いてから
     残りの真ん中を使う。除いた残りが少なすぎるほど価格がばらつくときは、
     一部の価格だけを信じず、直近5件そのものの真ん中を使う */
  const prices=(recent||[]).map(x=>Math.floor(Number(x&&x.price)||0)).filter(n=>n>0);
  if(!prices.length)return null;
  const median=marketMedianOfPrices(prices);
  const kept=prices.filter(price=>!((price>=median*2||price<=median/2)
    &&Math.abs(price-median)>=500));
  const enoughKept=prices.length>=5?kept.length>=3:kept.length>prices.length/2;
  if(!enoughKept||kept.length===prices.length){
    return {price:median,count:prices.length,usedCount:prices.length,
      excludedCount:0,recentPrices:prices,usedPrices:prices};
  }
  return {price:marketMedianOfPrices(kept),count:prices.length,
    usedCount:kept.length,excludedCount:prices.length-kept.length,
    recentPrices:prices,usedPrices:kept};
}
function marketLatestOf(list,unit){
  /* §270 渡された順番を信用せず、売れた日時の新しい順に並べ直して
     一番最近とひとつ前を取る。同じ取引の重複は除く。
     売れ行き用に直近7日・30日の取引件数も数える */
  const seen=new Set();
  const a=(list||[]).filter(x=>x&&Number(x.price)>0).filter(x=>{
    const key=[x.url||'',x.date||'',x.price,x.name||''].join('|');
    if(seen.has(key))return false; seen.add(key); return true;
  }).sort((x,y)=>String(y.date||'').localeCompare(String(x.date||'')));
  if(!a.length)return null;
  const latest=a[0], prev=a[1]||null;
  const autoBase=marketAutoBaseOf(a.slice(0,5)); /* §289 直近5件の真ん中 */
  const ratio=prev&&prev.price>0?latest.price/prev.price:null;
  const now=Date.now();
  const within=days=>a.filter(x=>{const t=Date.parse(x.date||'');return Number.isFinite(t)&&t<=now+86400000&&now-t<=days*86400000;}).length;
  return {price:latest.price,date:latest.date||'',name:latest.name||'',url:latest.url||'',
    packQty:latest.packQty||0,originalPrice:latest.originalPrice||null, /* §288 100パック売り */
    prevPackQty:prev?(prev.packQty||0):0,prevOriginalPrice:prev?(prev.originalPrice||null):null,
    prevPrice:prev?prev.price:null,prevDate:prev?(prev.date||''):'',
    basePrice:autoBase?autoBase.price:latest.price, /* §289 自動価格の元 */
    baseCount:autoBase?autoBase.count:1,
    baseUsedCount:autoBase?autoBase.usedCount:1,
    baseExcludedCount:autoBase?autoBase.excludedCount:0,
    baseRecentPrices:autoBase?autoBase.recentPrices:[latest.price],
    baseUsedPrices:autoBase?autoBase.usedPrices:[latest.price],
    ratio:ratio?Math.round(ratio*100)/100:null,
    warning:!!(prev&&ratio>=1.5&&latest.price-prev.price>=500),
    sales7:within(7),sales30:within(30),salesUnit:unit||'count'};
}
function marketSoldKeywordOf(name){
  /* 候補名から検索語を作る：収録パック名（括弧の中）を落とし、型番は残す */
  return marketKeywordOf(String(name||'')
    .replace(/\((?:拡張パック|ハイクラスパック|強化拡張パック|プロモーションカード|ブースターパック)[^)]*\)/g,' ')
    .replace(/[\[\]【】]/g,' ').replace(/\s+/g,' ')).slice(0,80);
}
/* §280 売れ行きの件数が合わない修正。候補名の語を全部含む出品だけ数えていたため、
   同じカードでも候補名の書き方で件数が大きく変わっていた（実測 2027-01-02：
   ピカチュウex SAR M6a 127/103 は素体 直近7日7件・30日29件、メルカリ出品名
   「ポケモンカード ピカチュウex SAR 127/103 M6a 30th」からだと7日1件・30日4件）。
   型番（127/103）があるときは「名前＋型番」で同じカードとみなし、レアリティ・
   セット記号（M6a等）・ポケモンカード等の語は出品名に無くても数える。
   型番が無いときはレアリティ等も含めて従来通り絞る（別レアリティを混ぜない） */
const MARKET_SOLD_GENERIC_TOKENS=/^(ポケモンカード|ポケカ|ワンピースカード|遊戯王|トレカ|シングルカード|カード|PSA(10|[1-9])|BGS(10|[1-9](\.[05])?)?|CGC(10|[1-9])?|ARS(10\+?|[1-9])?|鑑定品?|状態[A-D]|美品|極美品|訳あり|訳アリ|プロモ|30th|30周年|周年|拡張パック|ハイクラスパック|強化拡張パック|ブースターパック|シングル|未使用|新品|中古)$/i;
function marketSoldSpecOf(name,kind){
  const kw=marketSoldKeywordOf(name);
  const model=(kw.match(/\d{1,3}\/\d{1,3}/)||[])[0]||'';
  let tokens=kw.split(/[\s　]+/).filter(Boolean)
    .filter(t=>t!==model&&!MARKET_SOLD_GENERIC_TOKENS.test(t));
  if(model){
    /* セット記号（M6a・SV3等）とレアリティは型番で特定できるため落とす */
    tokens=tokens.filter(t=>!/^[A-Za-z]{1,4}\d+[A-Za-z]?$/.test(t)
      &&!/^(SAR|SR|AR|CHR|CSR|UR|HR|RRR|RR|R|U|C|ACE|K|TR|PR|SSR|SP|SEC|L|P)$/i.test(t));
  }
  const core=tokens[0]||'';
  let searchKeyword=(model&&core?(core+' '+model):(tokens.join(' ')||kw)).slice(0,80);
  /* §288 BOX・パックはめちゃくちゃ売れているのに「売れていない」となっていた。
     候補名は「ポケモンカードゲームMEGA 拡張パック「30th CELEBRATION」ボックス」のように長く、
     メルカリ出品名と語が合わず全部外れていた。シリーズ名（「」の中）＋種類で探し直す */
  const hintKind=KIND_KEYS.includes(kind)?kind:marketKindInfoOf(name).kind;
  let boxPackTitle='', boxPackKind='';
  if(['box','pack','sealed'].includes(hintKind)){
    const quoted=String(name||'').match(/[「『]([^」』]+)[」』]/);
    boxPackTitle=quoted?quoted[1].trim():'';
    boxPackKind=hintKind;
    if(boxPackTitle){
      /* §291 デッキはBOXだが、BOXと書いていない出品が多いためデッキで探す */
      const term=hintKind==='pack'?'100パック'
        :hintKind==='box'?(/デッキ/.test(String(name||''))&&!/BOX|ボックス/i.test(String(name||''))?'デッキ':'BOX')
        :'未開封';
      searchKeyword=(boxPackTitle+' '+term).slice(0,80);
    }
  }
  return {keyword:kw,model,core,tokens,searchKeyword,boxPackTitle,boxPackKind};
}
function marketSoldNameMatches(itemName,spec){
  if(!spec)return false;
  if(spec.boxPackTitle){
    const titleKey=marketNameKey(spec.boxPackTitle);
    const itemKey=marketNameKey(itemName);
    const titleTokens=spec.boxPackTitle.split(/[\s　]+/).filter(Boolean);
    const titleOk=(titleKey&&itemKey.includes(titleKey))
      ||titleTokens.every(t=>itemKey.includes(marketNameKey(t)));
    if(!titleOk)return false;
    const kinds=marketKindInfoOf(itemName).kinds||[];
    if(spec.boxPackKind==='pack')return kinds.includes('pack')||marketPackQuantityOf(itemName)===100;
    return kinds.includes(spec.boxPackKind);
  }
  if(spec.model&&spec.core){
    return marketNameMatchesKeyword(itemName,spec.core)
      && marketNameKey(itemName).includes(marketNameKey(spec.model));
  }
  return marketNameMatchesKeyword(itemName,spec.tokens.join(' ')||spec.keyword);
}
/* §280 まとめ売り・セット・専用出品は1枚の価格ではないため売れた価格・件数に入れない */
const MARKET_SOLD_BUNDLE_WORDS=/(\d+\s*枚\s*(セット|まとめ)|連番|専用|まとめ売り|複数枚|大量|一式|引退|オリパ|福袋|^\S{1,12}様[\s　])/;
/* §288 パックは100パックで売れている物を参考にし、1パックあたりを出す */
function marketPackQuantityOf(name){
  const n=String(name||'').replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0));
  const m=n.match(/(?:^|[^0-9])(\d{1,3})\s*(?:パック|pack|P)(?![A-Za-z0-9])/i);
  return m?Number(m[1]):0;
}
function marketBoxQuantityOf(name){
  const n=String(name||'').replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0));
  const m=n.match(/(?:^|[^0-9])(\d{1,2})\s*(?:BOX|ボックス|箱)(?![A-Za-z0-9])/i);
  return m?Number(m[1]):0;
}
function marketMercariSoldKind(name){
  /* §276 PSAは10・9・8・7・6・5・4・3・2・1を分ける。§286 未開封・素体の判定も統一 */
  return marketKindInfoOf(name).kind;
}
function marketMercariSoldKinds(name){
  /* §286 未開封BOX・未開封パックは未開封とBOX／パックの両方に数える */
  return marketKindInfoOf(name).kinds;
}
/* §295 売れ行きの良さ（◎3・○2・△1・×0）。画面の売れ行き表示と同じ基準で、
   メルカリ（件数）とスニダン（取引があった日数）を比べる */
function marketVelocityRankOf(x) {
  if (!x || !(Number(x.price) > 0)) return -1;
  const s7 = Number(x.sales7) || 0, s30 = Number(x.sales30) || 0;
  if (x.salesUnit === 'days') {
    if (s7 >= 4 || s30 >= 15) return 3;
    if (s7 >= 2 || s30 >= 8) return 2;
    return s30 >= 1 ? 1 : 0;
  }
  if (s7 >= 3 || s30 >= 10) return 3;
  if (s7 >= 1 || s30 >= 3) return 2;
  return s30 >= 1 ? 1 : 0;
}
/* §276 通常の自動で入れる価格：売れた直近5件の真ん中を元に、
   売れ行きがいい／良くないで決め方を変える。境界は「1000円以下」
   「1000円より上」「10000円以上」。金額は設定の単位で切り捨て、
   最低金額を下回らない。決め方は店内価格画面で変更できる */
function autoPriceFromMercariLatest(latest, kind, snkLatest, grade, method, name, guaranteeOff) { /* §281 状態％／§284 郵送は店頭の何%引き／§292 保証を優先／§294 保証外は元の値段 */
  const st = autoPriceSettingsView();
  const k = KIND_KEYS.includes(kind) ? kind : 'raw';
  const mercariX = latest && (latest[k] || (['supply','other'].includes(k) ? latest.raw : null)); /* §276 サプライ・その他は素体の売れた価格でも計算 */
  /* §295 売れ行きいい方の価格を参考にする。スニダンの価格は種類が合う欄だけ
     （素体は状態A、PSA10はPSA10欄、BOX・パック・未開封は商品全体。
     PSA9〜1・サプライ・その他はスニダンの別種類の価格で代用しない）。
     売れ行きが同じときは従来通りメルカリ（パックは100パック売りの1パックあたり等） */
  const snkPriceX = snkLatest && (k === 'psa10' ? snkLatest.psa10
    : (k === 'raw' ? snkLatest.raw
      : (['box','pack','sealed'].includes(k) ? snkLatest.product : null)));
  const mercariRank = marketVelocityRankOf(mercariX);
  const snkRank = marketVelocityRankOf(snkPriceX);
  let x = mercariX, baseSource = 'mercari', baseChoiceReason = '';
  if (snkPriceX && Number(snkPriceX.price) > 0
    && (!mercariX || !(Number(mercariX.price) > 0) || snkRank > mercariRank)) {
    x = snkPriceX; baseSource = 'snkrdunk';
    if (mercariX && Number(mercariX.price) > 0)
      baseChoiceReason = 'スニダンの方が売れ行きがいいためスニダンの価格を参考';
  } else if (mercariX && Number(mercariX.price) > 0
    && snkPriceX && Number(snkPriceX.price) > 0 && mercariRank > snkRank) {
    baseChoiceReason = 'メルカリの方が売れ行きがいいためメルカリの価格を参考';
  }
  if (!st.enabled || !x || !(Number(x.price) > 0)) return null;
  /* §289 一番最近の1件ではなく、直近5件から離れすぎた価格を除いた真ん中 */
  const base = Math.floor(Number(x.basePrice) > 0 ? Number(x.basePrice) : Number(x.price));
  const sales7 = Number(x.sales7) || 0, sales30 = Number(x.sales30) || 0;
  /* §280 売れ行きがいいのに悪い価格で決まる修正：メルカリの件数だけで判定していたため、
     スニダンでよく売れている物でもメルカリ側の件数が少ないと悪い方になっていた。
     どちらかで売れ行きが良ければ良い方で計算する（スニダンは取引があった日数で判定） */
  /* §284 PSA9〜1はスニダンの素体取引で売れ行きを代用しない（PSA10だけPSA10欄） */
  const snkX = snkLatest && (k === 'psa10' ? snkLatest.psa10
    : (k.startsWith('psa') ? null
      : (['box','pack','sealed'].includes(k) ? (snkLatest.product || snkLatest.raw) : snkLatest.raw))); /* §288 */
  const snkGood = !!(snkX && (snkX.salesUnit === 'days'
    ? (Number(snkX.sales7) >= 4 || Number(snkX.sales30) >= 15)
    : (Number(snkX.sales7) >= st.goodSales7Min || Number(snkX.sales30) >= st.goodSales30Min)));
  const mercariGood = !!(mercariX && (Number(mercariX.sales7) >= st.goodSales7Min
    || Number(mercariX.sales30) >= st.goodSales30Min));
  const good = mercariGood || snkGood;
  let raw, rule;
  if (k === 'box') {
    /* §288 BOXは20%引いた後1000円引いた価格を参考にする */
    raw = base * (100 - st.boxReferenceDiscountPercent) / 100 - st.boxReferenceMinusYen;
    rule = 'BOX参考：' + st.boxReferenceDiscountPercent + '%引きの後' + st.boxReferenceMinusYen + '円引き';
  } else if (k === 'pack') {
    /* §288 パックは50%の価格を参考にする（100パック売りは1パックあたりから） */
    raw = base * st.packReferencePercent / 100;
    rule = 'パック参考：' + st.packReferencePercent + '%の価格'
      + (x.packQty === 100
        ? (Number(x.baseCount) > 1
          ? '（100パック売りの1パックあたりの真ん中から）'
          : '（100パック売り ' + x.originalPrice + '円÷100の1パックあたりから）')
        : ''); /* §289 */
  } else if (good) {
    if (base <= st.goodLowThreshold) {
      raw = base * (100 - st.goodLowDiscountPercent) / 100 - st.goodLowMinusYen;
      rule = '売れ行きがいい・' + st.goodLowThreshold + '円以下：' + st.goodLowDiscountPercent + '%引きから' + st.goodLowMinusYen + '円引き';
    } else if (base >= st.goodHighThreshold) {
      raw = base * (100 - st.goodHighDiscountPercent) / 100;
      rule = '売れ行きがいい・' + st.goodHighThreshold + '円以上：' + st.goodHighDiscountPercent + '%引き';
    } else {
      raw = base * (100 - st.goodMidDiscountPercent) / 100;
      rule = '売れ行きがいい：' + st.goodMidDiscountPercent + '%引き';
    }
  } else if (base <= st.poorLowThreshold) {
    raw = st.poorLowFixedYen;
    rule = '売れ行きが良くない・' + st.poorLowThreshold + '円以下：全て' + st.poorLowFixedYen + '円';
  } else if (base >= st.poorHighThreshold) {
    raw = base * (100 - st.poorHighDiscountPercent) / 100;
    rule = '売れ行きが良くない・' + st.poorHighThreshold + '円以上：' + st.poorHighDiscountPercent + '%引き';
  } else {
    raw = base * (100 - st.poorMidDiscountPercent) / 100;
    rule = '売れ行きが良くない：' + st.poorMidDiscountPercent + '%引き';
  }
  if (baseChoiceReason) rule += '、' + baseChoiceReason; /* §295 */
  /* §281 状態ごとの％：極美品105・A100・B70・C30・D10（初期値・変更可）。
     状態未選択はA扱い。切り捨て・最低金額は％を掛けた後に当てる */
  const g = ['極美品', 'A', 'B', 'C', 'D'].includes(grade) ? grade : '';
  const gradePercent = gradePercentOf(st, g);
  const rawBeforeGrade = raw;
  raw = raw * gradePercent / 100;
  if (g || gradePercent !== 100) {
    rule += '、状態' + (g || '未選択（A扱い）') + 'は' + gradePercent + '%';
  }
  const unit = Math.max(1, st.roundingYen || 1);
  const storePriceBeforeGuarantee = Math.max(st.minimumYen, Math.floor(raw / unit) * unit);
  /* §292 選んだPSAなどの自動価格が保証より安ければ、保証価格を優先する。
     §294 「保証外」ボタンを押した物は保証を当てず、元の値段のままにする */
  const guarantee = guaranteeFloorOf(k, name || x.name || '');
  const guaranteeWouldApply = !!(guarantee && storePriceBeforeGuarantee < guarantee.price);
  const guaranteeApplied = !!(guaranteeWouldApply && !guaranteeOff);
  const storePrice = guaranteeApplied ? guarantee.price : storePriceBeforeGuarantee;
  if (guaranteeApplied) {
    rule += '、' + guarantee.label + ' ' + guarantee.price + '円より安いため保証価格を優先';
  } else if (guaranteeOff && guaranteeWouldApply) {
    rule += '、保証外のため元の値段';
  }
  const priceBeforeGrade = Math.max(st.minimumYen, Math.floor(rawBeforeGrade / unit) * unit);
  /* §284 郵送買取は店頭買取価格から設定の%を引く（初期15%引き・変更可） */
  const mailDiscountPercent = Math.min(100, Math.max(0, Number(st.mailDiscountPercent) || 0));
  const isMail = method === 'mail';
  const price = isMail ? Math.floor(storePrice * (100 - mailDiscountPercent) / 100 / unit) * unit : storePrice;
  if (isMail) rule += '、郵送買取は店頭買取 ' + storePrice + '円の' + mailDiscountPercent + '%引き';
  return { price, storePrice, method: isMail ? 'mail' : 'store', mailDiscountPercent,
    priceBeforeGrade, grade: g, gradePercent,
    guaranteePrice: guarantee ? guarantee.price : null,
    guaranteeLabel: guarantee ? guarantee.label : '',
    guaranteeApplied, guaranteeWouldApply, guaranteeOff: !!guaranteeOff, storePriceBeforeGuarantee,
    basePrice: base, baseDate: x.date || '', kind: k, baseSource,
    latestPrice: Math.floor(Number(x.price) || 0), /* §289 一番最近は表示用に残す */
    baseCount: Number(x.baseCount) || 1,
    baseUsedCount: Number(x.baseUsedCount) || Number(x.baseCount) || 1,
    baseExcludedCount: Number(x.baseExcludedCount) || 0,
    baseUnit: x.salesUnit || 'count', /* §289 */
    baseRecentPrices: Array.isArray(x.baseRecentPrices) ? x.baseRecentPrices : [Math.floor(Number(x.price) || 0)],
    baseUsedPrices: Array.isArray(x.baseUsedPrices) ? x.baseUsedPrices : [base],
    packQty: x.packQty || 0, originalPrice: x.originalPrice || null,
    kindLabel: kindDef(k).label, good, sales7, sales30,
    salesUnit: x.salesUnit || 'count', /* §295 選んだ方の売れ行き */
    mercariVelocityRank: mercariRank, snkrdunkVelocityRank: snkRank, rule };
}
async function marketMercariLatest(keyword, kind){
  const spec=marketSoldSpecOf(keyword, kind); /* §280 名前＋型番／§288 BOX・パックはシリーズ名＋種類 */
  /* §284 買取表でPSAを選んでも自動価格が出ない修正：PSAの等級を検索語に入れて、
     その等級の売れた出品を先に集める（名前＋型番だけでは素体に埋もれて
     PSA9〜1・PSA10の売れた価格が取れないことがあった） */
  const psaLabel = /^psa(10|[1-9])$/.test(String(kind || '')) ? ('PSA' + String(kind).slice(3)) : '';
  const kw = (spec.searchKeyword + (psaLabel && !new RegExp(psaLabel, 'i').test(spec.searchKeyword) ? ' ' + psaLabel : '')).slice(0, 80);
  /* §270 メルカリ検索は出品日時順しかないため、先頭100件だけでは
     「前から出ていて最近売れた物」を取りこぼす。最大5ページ（500件）読み、
     更新日時（売れた頃）の新しい順に並べ直して一番最近とひとつ前を取る。
     §280 1ページが100件未満でも次のページがある（実測94件＋続きあり）ため、
     件数では止めず次ページの有無だけで続ける */
  const found=[]; const seenUrl=new Set(); let pageToken=''; let truncated=false;
  for(let page=0;page<5;page++){
    const r=await marketMercariSearchPage(kw,'STATUS_SOLD_OUT','SORT_CREATED_TIME',pageToken);
    for(const it of r.items){if(it.url&&!seenUrl.has(it.url)){seenUrl.add(it.url);found.push(it);}}
    if(!r.nextPageToken)break;
    if(page===4)truncated=true;
    pageToken=r.nextPageToken;
  }
  const items=found
    .filter(it=>marketMercariPhotoIsCard(it)&&marketSoldNameMatches(it.name,spec))
    .filter(it=>!MARKET_SOLD_BUNDLE_WORDS.test(it.name)) /* §276 BOX・パック・未開封も種類別に数える */
    .sort((a,b)=>((b.updated||b.created)-(a.updated||a.created))||(b.created-a.created));
  const byKind=Object.fromEntries(KIND_KEYS.map(k=>[k,[]])); /* §276 素体・PSA10〜1・BOX・パック・未開封 */
  const pack100=[], packSingle=[];
  for(const it of items){
    const date=new Date((it.updated||it.created)*1000).toISOString();
    const packQty=marketPackQuantityOf(it.name);
    if(packQty===100){
      /* §288 100パック売りを参考にし、1パックあたりを出す */
      pack100.push({price:Math.round(it.price/100),name:it.name,url:it.url,date,
        packQty:100,originalPrice:it.price});
    }
    for(const kind of marketMercariSoldKinds(it.name)){ /* §286 未開封BOX等は両方へ */
      if(!byKind[kind])continue;
      if(kind==='pack'){
        if(packQty>1)continue; /* 100パックは上で1パックあたり、他のまとめ売りは混ぜない */
        packSingle.push({price:it.price,name:it.name,url:it.url,date});
        continue;
      }
      if(kind==='box'&&marketBoxQuantityOf(it.name)>1)continue; /* 複数BOXの価格を1BOXに混ぜない */
      byKind[kind].push({price:it.price,name:it.name,url:it.url,date});
    }
  }
  byKind.pack=pack100.length?pack100:packSingle; /* §288 100パック売りがあればそれを参考にする */
  /* §270 売れ行きの材料として現在の出品数も数える（先頭100件まで・素体／PSA10別） */
  let listing=null;
  try{
    const onSale=(await marketMercariSearch(kw,'STATUS_ON_SALE','SORT_CREATED_TIME'))
      .filter(it=>marketMercariPhotoIsCard(it)&&marketSoldNameMatches(it.name,spec))
      .filter(it=>!MARKET_SOLD_BUNDLE_WORDS.test(it.name)) /* §276 BOX・パック・未開封も種類別に数える */;
    listing={};
    for(const k of KIND_KEYS){listing[k]=0;listing[k+'Capped']=false;}
    for(const it of onSale){for(const kind of marketMercariSoldKinds(it.name)){if(listing[kind]!=null)listing[kind]++;}} /* §286 */
    if(onSale.length>=100)for(const k of KIND_KEYS)listing[k+'Capped']=listing[k]>=100;
  }catch(e){listing=null;}
  const out=Object.fromEntries(KIND_KEYS.map(k=>[k,marketLatestOf(byKind[k])]));
  /* §280 5ページ読み切っても続きがあるときは件数が下限になるため、その旨を付ける */
  if(truncated)for(const k of KIND_KEYS)if(out[k])out[k].salesCapped=true;
  return {...out,listing};
}
function marketSnkrdunkChartLatestOf(json,url){
  const points=(json&&Array.isArray(json.points)?json.points:[])
    .map(pt=>{
      if(Array.isArray(pt))return {price:Math.round(Number(pt[1])),date:new Date(Number(pt[0])).toISOString(),url};
      if(pt&&typeof pt==='object')return {price:Math.round(Number(pt.price)),
        date:new Date(Number(pt.timestamp_ms||pt.timestamp||pt.date)).toISOString(),url};
      return null;
    })
    .filter(pt=>pt&&pt.price>0&&!Number.isNaN(Date.parse(pt.date)));
  return marketLatestOf(points,'days');
}
function marketSnkrdunkHistoryOf(html,url){
  /* §270 日次チャートの点ではなく、売買履歴の個別取引から一番最近とひとつ前を取る。
     状態A（素体）と状態PSA10の欄だけを読む。読めなければ null でチャートに落とす */
  const text=String(html||'')
    .replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ')
    .replace(/<[^>]+>/g,' ')
    .replace(/&quot;/g,'"').replace(/&#x27;|&#39;/g,"'").replace(/&amp;/g,'&').replace(/&nbsp;/g,' ')
    .replace(/\s+/g,' ');
  const section=(label)=>{
    const start=text.indexOf('状態'+label+'の売買履歴');
    if(start<0)return null;
    let end=text.length;
    for(const marker of ['状態'+label+'の売買相場','他鑑定品の売買履歴','商品情報']){
      const p=text.indexOf(marker,start+1); if(p>start&&p<end)end=p;
    }
    const next=text.indexOf('の売買履歴',start+('状態'+label+'の売買履歴').length);
    if(next>start){const secStart=text.lastIndexOf('状態',next); if(secStart>start&&secStart<end)end=secStart;}
    const body=text.slice(start,end);
    if(/まだこの商品は取引がありません/.test(body))return [];
    const rows=[];
    const re=/(20\d{2})\/(\d{1,2})\/(\d{1,2})\s+(?:A|PSA10)\s+([\d,]+)/g;
    let mm;
    while((mm=re.exec(body))&&rows.length<50){
      const price=Number(String(mm[4]).replace(/,/g,''));
      if(!(price>0))continue;
      const date=new Date(Date.UTC(Number(mm[1]),Number(mm[2])-1,Number(mm[3]),12,0,0)).toISOString();
      rows.push({price,date,url});
    }
    return rows.length?rows:null;
  };
  const rawRows=section('A'), psaRows=section('PSA10');
  /* §288 BOX・パック等は状態A／PSA10の欄が無く、売れているのに「売れていない」となっていた。
     売買履歴の行そのもの（日付・価格）も拾って商品全体の取引にする */
  const allRows=[];
  const allRe=/(20\d{2})\/(\d{1,2})\/(\d{1,2})\s+(?:[^0-9]{0,24}?)\s*([\d,]{3,})(?=\s|$)/g;
  let am;
  while((am=allRe.exec(text))&&allRows.length<100){
    const price=Number(String(am[4]).replace(/,/g,''));
    if(!(price>0))continue;
    allRows.push({price,url,
      date:new Date(Date.UTC(Number(am[1]),Number(am[2])-1,Number(am[3]),12,0,0)).toISOString()});
  }
  const product=marketLatestOf(allRows);
  if(rawRows===null&&psaRows===null&&!product)return null;
  return {raw:marketLatestOf(rawRows||[]),psa10:marketLatestOf(psaRows||[]),product};
}
async function marketSnkrdunkLatest(url){
  const m=String(url||'').match(/\/apparels\/(\d+)/);
  if(!m)return null;
  const id=m[1];
  let offerCount=null;
  try{const info=await marketSnkrdunk(url);offerCount=info.offerCount;}catch(e){/* 出品数は取れなくても価格は出す */}
  let hist=null;
  try{
    const histHtml=await marketFetchText('https://snkrdunk.com/apparels/'+id+'/sales-histories');
    hist=marketSnkrdunkHistoryOf(histHtml,url);
    if(hist&&hist.raw&&hist.psa10)return {...hist,offerCount};
  }catch(e){/* 履歴が読めなければ日次チャートで代用する */}
  const fetchChart=async(path)=>{
    const text=await marketFetchText('https://snkrdunk.com/v1/apparels/'+id+'/sales-chart/'+path);
    return marketSnkrdunkChartLatestOf(JSON.parse(text),url);
  };
  /* 素体は状態A（18）、PSA10は22。
     §288 BOX・パック・未開封は新品側（new）と全状態（-1）も見る。
     状態Aだけ見ていたため、めちゃくちゃ売れているBOX・パックが
     「売れていない」になっていた */
  const [raw,psa10,newAll,newPlain,newRange,usedAll]=await Promise.allSettled([
    fetchChart('used?salesChartOptionId=18'),
    fetchChart('used?salesChartOptionId=22'),
    fetchChart('new?salesChartOptionId=-1'),
    fetchChart('new'),
    fetchChart('new?range=all'),
    fetchChart('used?salesChartOptionId=-1'),
  ]);
  const val=x=>x.status==='fulfilled'?x.value:null;
  const product=(hist&&hist.product)||val(newAll)||val(newPlain)||val(newRange)||val(usedAll)||val(raw);
  return {raw:(hist&&hist.raw)||val(raw),psa10:(hist&&hist.psa10)||val(psa10),
    product,offerCount};
}
/* §287 カード管理でPSAの価格が勝手に入らない修正：素体の候補を選んでも
   PSA10・PSA9の売れた価格をその等級で取り直して一緒に返す。
   素体の検索だけではPSAの売れた出品が埋もれて取れないことがあった（§284と同じ理由） */
async function marketMercariLatestWithKinds(keyword, mainKind, kinds){
  const main=await marketMercariLatest(keyword, mainKind||'raw');
  const extra=[...new Set((Array.isArray(kinds)?kinds:[])
    .filter(k=>KIND_KEYS.includes(k)&&k!==(mainKind||'raw')))].slice(0,4);
  if(extra.length){
    const results=await Promise.all(extra.map(k=>marketMercariLatest(keyword,k).catch(()=>null)));
    results.forEach((r,i)=>{
      if(!r)return; const k=extra[i];
      if(r[k])main[k]=r[k];
      if(main.listing&&r.listing){main.listing[k]=r.listing[k];main.listing[k+'Capped']=r.listing[k+'Capped'];}
    });
  }
  return main;
}
function autoPricesOf(mercariLatest, kinds, snkLatest, grade, method, name, guaranteeOff){ /* §294 */
  const out={};
  for(const k of [...new Set(kinds||[])])
    if(KIND_KEYS.includes(k))out[k]=autoPriceFromMercariLatest(mercariLatest,k,snkLatest,grade||'',method||'store',name||'',!!guaranteeOff); /* §292・§294 */
  return out;
}
async function marketMercari(keyword, kind, kinds){
  /* §253 相場もカードだけ（グッズ・まとめ売りを混ぜない） */
  const sold=(await marketMercariSearch(keyword,'STATUS_SOLD_OUT')).filter(marketMercariIsCard);
  const onSale=(await marketMercariSearch(keyword,'STATUS_ON_SALE')).filter(marketMercariIsCard);
  let latest=null; try{ latest=await marketMercariLatestWithKinds(keyword, kind, kinds); }catch(e){ latest=null; } /* §284・§287 PSA等級で絞る */
  return {keyword,sold:marketStats(sold.map(x=>x.price)),latest,
    onSaleMin:onSale.length?Math.min(...onSale.map(x=>x.price).filter(n=>n>0)):null,
    soldSamples:sold.filter(marketMercariPhotoIsCard).slice(0,5),
    searchUrl:'https://jp.mercari.com/search?keyword='+encodeURIComponent(keyword)+'&status=sold_out'};
}
route('POST', '/api/admin/market-price', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const snkUrl = marketSnkrdunkUrlOf(b.snkrdunkUrl);
  const keyword = marketKeywordOf(b.keyword); /* §252 */
  if (!snkUrl && !keyword) return send(res, 400, { ok: false, error: 'スニダンの商品URLか、メルカリの検索キーワードを入れてください' });
  /* §270 一番最近の売れた価格を古いまま出さないため、相場ボタンはキャッシュを使わない */
  const data = { snkrdunk: null, snkrdunkError: '', mercari: null, mercariError: '', latest: null };
  let useSnkUrl = snkUrl;
  if (!useSnkUrl && keyword) {
    try { const found = (await marketSnkrdunkSearch(keyword)).filter(c => marketNameMatchesKeyword(c.name, keyword)); if (found.length) useSnkUrl = found[0].url; } catch (e) { /* 相場はメルカリだけでも出す */ }
  }
  if (useSnkUrl) { try { data.snkrdunk = await marketSnkrdunk(useSnkUrl); } catch (e) { data.snkrdunkError = e.message; } }
  if (keyword) { try { data.mercari = await marketMercari(keyword, b.kind || 'raw', b.kinds); } catch (e) { data.mercariError = e.message; } } /* §284・§287 */
  /* §256 素体・PSA10の一番最新の売れた価格（スニダン／メルカリ） */
  data.latest = { snkrdunk: null, mercari: data.mercari ? data.mercari.latest : null };
  if (useSnkUrl) { try { data.latest.snkrdunk = await marketSnkrdunkLatest(useSnkUrl); } catch (e) { data.latest.snkrdunk = null; } }
  data.autoPrice = autoPriceFromMercariLatest(data.latest.mercari, b.kind || 'raw', data.latest.snkrdunk, b.grade || '', b.method || 'store', keyword, b.guaranteeOff === true); /* §276・§280・§281・§284・§292・§294 */
  data.autoPrices = autoPricesOf(data.latest.mercari, [b.kind || 'raw', ...(Array.isArray(b.kinds) ? b.kinds : [])], data.latest.snkrdunk, b.grade || '', b.method || 'store', keyword, b.guaranteeOff === true); /* §287 PSA10・PSA9も／§292・§294 */
  if ((snkUrl && !data.snkrdunk) && (keyword && !data.mercari)) {
    return send(res, 502, { ok: false, error: '相場が取れませんでした（スニダン：' + (data.snkrdunkError || '-') + '／メルカリ：' + (data.mercariError || '-') + '）' });
  }
  send(res, 200, { ok: true, cached: false, fetchedAt: new Date().toISOString(), ...data });
});
/* §247 候補検索：カード名を打つとスニダン商品（名前・写真・最安値）と
   メルカリ出品（名前・写真・出品価格）を候補として返す。管理画面だけ。
   入力のたびに叩かないよう画面側で間隔を空け、同じキーワードは1時間キャッシュ。 */
async function marketSnkrdunkSearchCategory(keyword,categoryId,productKind,want,filterKind){ /* §288 種類ボタン */
  const clean=s=>String(s||'').replace(/&quot;/g,'"').replace(/&#x27;|&#39;/g,"'").replace(/&amp;/g,'&').trim();
  const out=[]; const seen=new Set();
  for(const page of [1,2]){
    const url='https://snkrdunk.com/search?keywords='+encodeURIComponent(keyword)
      +'&searchCategoryIds='+encodeURIComponent(categoryId)+'&page='+page;
    let html;
    try{ html=await marketFetchText(url); }catch(e){ if(page>1)break; throw e; }
    const re=/<a href="(?:https:\/\/snkrdunk\.com)?\/apparels\/(\d+)"[^>]*aria-label="([^"]+?) - [¥￥]([\d,]+)"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while((m=re.exec(html))&&out.length<80){
      const id=m[1], name=clean(m[2]);
      /* §288 サプライボタンだけは、普段グッズとして除くスリーブ等も候補にする */
      if(!id||seen.has(id)||(!marketIsCardName(name)
        &&!(filterKind==='supply'&&marketKindInfoOf(name).kind==='supply')))continue;
      /* §256 写真は同じ商品リンクの中のものを優先するが、alt不一致・写真なしでも候補に出す */
      const imgTags=(m[4].match(/<img\b[^>]*>/g)||[]).filter(tag=>/\bsrc="https:\/\/cdn\.snkrdunk\.com\//.test(tag));
      const imgTag=imgTags.find(tag=>{const alt=tag.match(/\balt="([^"]*)"/);return alt&&clean(alt[1])===name;})||imgTags[0];
      const image=imgTag?clean((imgTag.match(/\bsrc="([^"]+)"/)||[])[1]):'';
      seen.add(id);
      /* §286 未開封は未開封、素体・型番のあるシングルは素体。ボックス・パックの
         カテゴリで出ても、名前から種類が分かる物はその種類にする。
         名前から何も分からない物だけ、カテゴリ通りパックにする */
      const info=marketKindInfoOf(name);
      const kindHint=(productKind==='boxpack'&&!info.explicit)?'pack':info.kind;
      const kindHints=kindHint==='pack'&&!info.explicit?['pack']:(info.kinds||[]);
      const rawPrice=Number(String(m[3]||'').replace(/,/g,''))||0;
      const packQty=marketPackQuantityOf(name);
      out.push({source:'snkrdunk',name,
        price:packQty===100?Math.round(rawPrice/100):rawPrice, /* §288 1パックあたり */
        packQty:packQty===100?100:0,originalPrice:packQty===100?rawPrice:null,
        image,url:'https://snkrdunk.com/apparels/'+id,
        productKind:['sealed','box','pack'].includes(kindHint)?'boxpack':'single',kindHint,kindHints}); /* §276・§288 未開封BOX等は両方の種類に持たせる */
    }
    if(out.filter(c=>marketNameMatchesKeyword(c.name,keyword)).length>=want)break;
  }
  return out;
}
async function marketSnkrdunkSearch(keyword,filterKind){
  /* §256 シングルカードのカテゴリ（6/33）で検索する。グッズ・サプライに埋もれず、
     「ミモザ」のような名前でもカードが出る。足りなければ2ページ目も見る。
     §271 トレカ（ボックス・パック）（6/26）も別に検索する。シングルだけでは
     パック・BOXが候補に出てこなかった。片方が取れなくてももう片方は出す。
     §288 種類ボタンを押したときは、その種類に合うカテゴリだけを探す */
  const fk=KIND_KEYS.includes(filterKind)?filterKind:'';
  const searches=[];
  if(!fk||fk==='raw'||/^psa(10|[1-9])$/.test(fk)||fk==='supply')
    searches.push(marketSnkrdunkSearchCategory(keyword,'6/33','single',fk?40:24,fk)); /* §293 もっと見る分まで取る */
  if(!fk||['box','pack','sealed','supply'].includes(fk))
    searches.push(marketSnkrdunkSearchCategory(keyword,'6/26','boxpack',fk?40:16,fk)); /* §272・§293 */
  if(fk==='supply') /* サプライはカテゴリ外にもあるため、全体検索も見る */
    searches.push(marketSnkrdunkSearchCategory(keyword,'','single',40,fk)); /* §293 */
  const settled=await Promise.allSettled(searches);
  if(settled.every(x=>x.status==='rejected'))throw settled[0].reason;
  const seen=new Set(), out=[];
  for(const x of settled){
    if(x.status!=='fulfilled')continue;
    for(const c of x.value){if(seen.has(c.url))continue;seen.add(c.url);out.push(c);}
  }
  if(fk)return out;
  /* 相場の商品特定では、BOX・パックと書いていない限りシングルを先にする */
  const singles=out.filter(c=>c.productKind!=='boxpack');
  const packs=out.filter(c=>c.productKind==='boxpack');
  return marketKeywordWantsPackBox(keyword)?[...packs,...singles]:[...singles,...packs];
}
/* §288 種類ボタン：名前があるときは名前＋種類の語でスニダンを探し、
   名前が空のときは種類の語だけで探す（押したら候補が出る形） */
function marketKindButtonSearchKeyword(keyword,filterKind){
  const term=filterKind==='box'?'BOX':filterKind==='pack'?'パック'
    :filterKind==='sealed'?'未開封':filterKind==='supply'?'スリーブ':'';
  if(!keyword){
    if(filterKind==='pack')return '拡張パック';
    if(filterKind==='supply')return 'スリーブ';
    if(filterKind==='raw'||/^psa(10|[1-9])$/.test(filterKind))return 'ポケモンカード';
    return term;
  }
  /* PSAはスニダンの商品名に付かない（状態で分かれる）ため、名前だけで探す */
  if(filterKind==='raw'||/^psa(10|[1-9])$/.test(filterKind))return keyword;
  return keyword+' '+term;
}
function marketKindButtonMatches(candidate,filterKind){
  const hints=candidate.kindHints||[candidate.kindHint];
  const name=String(candidate.name||'');
  /* PSAボタンはシングルカード候補を出し、選んだ等級で入れる */
  if(/^psa(10|[1-9])$/.test(filterKind))return hints.includes(filterKind)||hints.includes('raw');
  if(!hints.includes(filterKind))return false;
  /* カテゴリ由来でパック扱いになった物を、パックボタンに混ぜない */
  if(filterKind==='pack')return /パック|pack/i.test(name);
  /* §291 デッキはBOX。BOXと書いていなくてもBOXボタンに出す */
  if(filterKind==='box')return /BOX|ボックス|箱|デッキ/i.test(name);
  /* §290 セット製品は未開封と書いていなくても未開封ボタンに出す（デッキはBOXへ） */
  if(filterKind==='sealed')return /未開封|シュリンク|スペシャルセット|プレミアムセット|スターターセット|コレクションセット|トレーナーセット|プレミアムカードコレクション/.test(name);
  return true;
}
/* §256 候補を選んだ時に、素体・PSA10の一番最新の売れた価格を出す */
route('POST', '/api/admin/market-latest', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const actor = adminActorOf(req);
  if (actor && actor.role === 'staff' && !['cards','finalize','assess','pricesheet'].some(k => actorHasPerm(actor, k))) {
    return send(res, 403, { ok: false, error: 'この操作の権限がありません' });
  }
  const b = await readBody(req);
  const keyword = marketKeywordOf(b.keyword || b.name || '');
  let snkUrl = marketSnkrdunkUrlOf(b.snkrdunkUrl || b.url || '');
  if (!snkUrl && !keyword) return send(res, 400, { ok: false, error: 'カード名が必要です' });
  /* §270 一番最近とひとつ前は毎回取り直す（最大1時間古い価格を出していた） */
  const data = { snkrdunk: null, snkrdunkError: '', mercari: null, mercariError: '', autoPrice: null, autoPrices: {} }; /* §287 */
  if (!snkUrl && keyword) {
    try { const found = (await marketSnkrdunkSearch(keyword)).filter(c => marketNameMatchesKeyword(c.name, keyword)); if (found.length) snkUrl = found[0].url; } catch (e) { data.snkrdunkError = e.message; }
  }
  if (snkUrl) { try { data.snkrdunk = await marketSnkrdunkLatest(snkUrl); } catch (e) { data.snkrdunkError = e.message; } }
  if (keyword) { try { data.mercari = await marketMercariLatestWithKinds(keyword, b.kind || 'raw', b.kinds); } catch (e) { data.mercariError = e.message; } } /* §284・§287 PSA等級で絞る */
  data.autoPrice = autoPriceFromMercariLatest(data.mercari, b.kind || 'raw', data.snkrdunk, b.grade || '', b.method || 'store', keyword, b.guaranteeOff === true); /* §276・§280・§281・§284・§292・§294 */
  data.autoPrices = autoPricesOf(data.mercari, [b.kind || 'raw', ...(Array.isArray(b.kinds) ? b.kinds : [])], data.snkrdunk, b.grade || '', b.method || 'store', keyword, b.guaranteeOff === true); /* §287 PSA10・PSA9も／§292・§294 */
  send(res, 200, { ok: true, cached: false, fetchedAt: new Date().toISOString(), ...data });
});
route('POST', '/api/admin/market-search', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const actor = adminActorOf(req);
  if (actor && actor.role === 'staff' && !['cards','finalize','assess','pricesheet'].some(k => actorHasPerm(actor, k))) {
    return send(res, 403, { ok: false, error: 'この操作の権限がありません' });
  }
  const b = await readBody(req);
  const keyword = marketKeywordOf(b.keyword); /* §252 ひらがな→カタカナ等 */
  const filterKind = KIND_KEYS.includes(String(b.filterKind || '')) ? String(b.filterKind) : ''; /* §288 種類ボタン */
  const snkOnly = !!filterKind || b.source === 'snkrdunk'; /* §288 ボタンはスニダン候補だけ */
  if (!keyword && !filterKind) return send(res, 400, { ok: false, error: 'カード名を入れてください' });
  const kind = String(b.kind || '');
  const wantsPackBox = marketKeywordWantsPackBox(keyword, kind); /* §271 */
  const key = 'search293|' + keyword + '|' + kind + '|' + filterKind + '|' + (snkOnly ? 'snk' : 'all'); /* §293 もっと見る分まで入った候補を使う */ /* §270 候補価格も10分で取り直す */
  const cached = marketCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
    return send(res, 200, { ok: true, cached: true, ...cached.data });
  }
  const data = { snkrdunk: [], snkrdunkError: '', mercari: [], mercariError: '', filterKind, source: snkOnly ? 'snkrdunk' : '' };
  try {
    /* §291 BOXボタンは、BOXと書いていないデッキ製品も出すため
       「BOX」と「デッキ」の両方で探して合わせる */
    let snk;
    if (filterKind === 'box') {
      const deckKeyword = keyword ? (keyword + ' デッキ') : 'スタートデッキ';
      const settled = await Promise.allSettled([
        marketSnkrdunkSearch(marketKindButtonSearchKeyword(keyword, filterKind), filterKind),
        marketSnkrdunkSearch(deckKeyword, filterKind),
      ]);
      if (settled.every(x => x.status === 'rejected')) throw settled[0].reason;
      const seenUrl = new Set(); snk = [];
      for (const x of settled) {
        if (x.status !== 'fulfilled') continue;
        for (const c of x.value) { if (seenUrl.has(c.url)) continue; seenUrl.add(c.url); snk.push(c); }
      }
    } else {
      snk = await marketSnkrdunkSearch(
        filterKind ? marketKindButtonSearchKeyword(keyword, filterKind) : keyword, filterKind); /* §288 */
    }
    /* §253 入力に関係する候補だけ（関係ない候補は出さない）。
       §254 名前が入力で始まるカードを先に出し、カード画像付きを優先する。
       §272 海斗「できるだけパックとBOXを最初に持ってきて」：
       パック・BOXを常に先に並べ、枠も広げる（通常は最大12件のうちパック・BOXを最大8件、
       シングルも最低4件は残す。BOX・パック指定時はパック・BOXで埋めてよい） */
    const kwKey = marketNameKey(keyword);
    const ranked = snk
      /* §288 名前が空の種類ボタンは種類だけで出す。名前があるときは関係ない候補を出さない */
      .filter(c => !keyword || marketNameMatchesKeyword(c.name, keyword))
      .filter(c => !filterKind || marketKindButtonMatches(c, filterKind)) /* §288 */
      .map((c, i) => ({ c, i, head: keyword && marketNameKey(c.name).startsWith(kwKey) ? 0 : 1, img: c.image ? 0 : 1 }))
      .sort((a, b2) => a.head - b2.head || a.img - b2.img || a.i - b2.i).map(x => x.c);
    if (filterKind === 'box') {
      /* §291・§293 BOXの候補だけで40件埋まってデッキが落ちないよう、
         デッキ候補を最大10件は残す（画面では「もっと見る」で出す） */
      const decks = ranked.filter(c => /デッキ/.test(c.name) && c.kindHint === 'box');
      const rest = ranked.filter(c => !decks.includes(c));
      data.snkrdunk = [...rest.slice(0, 40 - Math.min(10, decks.length)), ...decks.slice(0, 10)].slice(0, 40);
    } else if (filterKind) {
      data.snkrdunk = ranked.slice(0, 40); /* §288・§293 押した種類のスニダン候補だけ、もっと見る分まで */
    } else {
      const packs = ranked.filter(c => c.productKind === 'boxpack');
      const singles = ranked.filter(c => c.productKind !== 'boxpack');
      /* §293 画面の「もっと見る」で出せるよう、通常検索も多めに返す */
      data.snkrdunk = wantsPackBox
        ? [...packs, ...singles].slice(0, 30)
        : [...packs.slice(0, Math.max(0, 30 - Math.min(10, singles.length))), ...singles].slice(0, 30);
    }
  } catch (e) { data.snkrdunkError = e.message; }
  if (!snkOnly) try { /* §288 種類ボタンではメルカリを混ぜない */
    /* §271 メルカリもパック・BOXを混ぜる。通常検索に加え、BOX・パック寄りの検索も並行して読む。
       §272 種類でBOX・パックを選んでいるときも、名前にBOX・パックが無ければ寄せた検索を読む */
    const searches = [marketMercariSearch(keyword, 'STATUS_ON_SALE')];
    if (!/(BOX|ボックス|パック|ブースター|デッキ|未開封|シュリンク)/i.test(keyword))
      searches.push(marketMercariSearch(keyword + ' BOX パック', 'STATUS_ON_SALE').catch(() => []));
    const found = (await Promise.all(searches)).flat().filter(marketMercariPhotoIsCard);
    const use = found.filter(it => marketNameMatchesKeyword(it.name, keyword));
    const seenM = new Set(); const dedup = [];
    for (const it of use) {
      const k = marketNameKey(it.name) + '|' + it.price;
      if (seenM.has(k)) continue;
      seenM.add(k);
      const kindHint = marketMercariSoldKind(it.name); /* §276 PSA10〜1も。§286 未開封・素体も */
      const packQty = marketPackQuantityOf(it.name);
      dedup.push({ source: 'mercari', name: it.name,
        price: packQty === 100 ? Math.round(it.price / 100) : it.price, /* §288 1パックあたり */
        packQty: packQty === 100 ? 100 : 0, originalPrice: packQty === 100 ? it.price : null,
        image: it.image || '', url: it.url,
        productKind: ['sealed','box','pack'].includes(kindHint) ? 'boxpack' : 'single', kindHint,
        kindHints: marketMercariSoldKinds(it.name) }); /* §288 */
    }
    const packs = dedup.filter(c => c.productKind === 'boxpack');
    const singles = dedup.filter(c => c.productKind !== 'boxpack');
    /* §272・§293 パック・BOXを最初に。画面の「もっと見る」で出せるよう最大20件返す
       （シングルも最低6件残す） */
    data.mercari = wantsPackBox
      ? [...packs, ...singles].slice(0, 20)
      : [...packs.slice(0, Math.max(0, 20 - Math.min(6, singles.length))), ...singles].slice(0, 20);
  } catch (e) { data.mercariError = e.message; }
  /* §252 取れなかった結果はキャッシュしない（1時間ずっと出ない状態にしない） */
  if (data.snkrdunk.length || data.mercari.length) marketCache.set(key, { at: Date.now(), data });
  send(res, 200, { ok: true, cached: false, ...data });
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
    snkrdunkUrl: marketSnkrdunkUrlOf(b.snkrdunkUrl), marketKeyword: String(b.marketKeyword||'').trim().slice(0,100), /* §247 相場参考の紐づけ（管理のみ） */
  };
  // 種類別価格（PSA10〜1／BOX／パック／未開封）：未指定・空欄は受付なし(null)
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
    // 8列目以降（任意）：種類別価格（PSA10〜1／BOX／パック／未開封）。空欄は「その種類は受付なし(null)」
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
  // 種類別価格（PSA10〜1／BOX／パック／未開封）：送られた項目だけ更新する。空欄は受付なし(null)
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
  if (b.snkrdunkUrl !== undefined) card.snkrdunkUrl = marketSnkrdunkUrlOf(b.snkrdunkUrl); /* §247 */
  if (b.marketKeyword !== undefined) card.marketKeyword = String(b.marketKeyword||'').trim().slice(0,100);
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
  const parsedCard = parseImageData(b.data, 10 * 1024 * 1024);
  if (!parsedCard) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です（10MBまで）' });
  const fname = `card-${card.id}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${parsedCard.ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), parsedCard.buf);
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
  if (!checkAssessLock(req, res, app)) return;
  const b = await readBody(req);
  if (!STATUSES.includes(b.status)) return send(res, 400, { ok: false, error: '不正なステータスです' });
  // 支払い完了へは通常のステータス変更からは進めない（振込写真なしの完了を防ぐため、専用操作からのみ）
  if (b.status === '支払い完了') return send(res, 400, { ok: false, error: '支払い完了は「振込待ち一覧」から振込写真を添付して完了してください' });
  if (b.status === '査定額提示済み' && app.totalAmount == null) return send(res, 400, { ok: false, error: '先に査定を入力してください' });
   const wasPaid = app.status === '支払い完了';
  // 支払い完了後に古い画面から査定前へ戻さない（辞退・キャンセル・返送済みへの取消は従来どおり可）
  if (wasPaid && ['受付済み', '査定中', '査定額提示済み', '承諾済み', '成立・振込待ち', '振込手続き中'].includes(b.status))
    return send(res, 409, { ok: false, code: 'conflict', error: 'この申込は支払い完了済みです。査定前の状態には戻せません。画面を更新して確認してください' });
const prevAppStatus = app.status;
if (INACTIVE.includes(prevAppStatus) && !INACTIVE.includes(b.status) && app.coupon) {
  const cpn = db.coupons.find((x) => x.id === app.coupon.id);
  if (cpn && ((cpn.usageLimitTotal > 0 && couponUsageCount(cpn.id, undefined, app.id) >= cpn.usageLimitTotal)
    || (cpn.usageLimitPerMember > 0 && app.memberId && couponUsageCount(cpn.id, app.memberId, app.id) >= cpn.usageLimitPerMember))) {
    return send(res, 400, { ok: false, error: 'クーポンの使用上限に達しているため、この申込を戻せません' });
  }
}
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
  if (!checkAssessLock(req, res, app)) return;
  if (!['成立・振込待ち', '振込手続き中', '承諾済み'].includes(app.status)) return send(res, 400, { ok: false, error: '振込待ちの申込のみ振込完了にできます' });
  { const gate = ledgerGateError(app); if (gate) return send(res, 400, { ok: false, code: 'ledger-required', error: gate, missing: ledgerInfoRequired(app) ? ledgerMissingAll(app) : [], taxExcluded: appTaxExcluded(app) }); }
  // 全明細が返送対象の申込は支払い対象が無いので振込完了できない（返送手続きを進めること）
  if (app.assessmentItems.length && app.assessmentItems.every((x) => assessItemAllDeclined(x))) return send(res, 400, { ok: false, error: '全てのカードが返送対象のため、振込完了はできません' });
  const b = await readBody(req);
  if (!['成立・振込待ち', '振込手続き中', '承諾済み'].includes(app.status))
    return send(res, 409, { ok: false, code: 'conflict', error: '他のスタッフが先に処理しました（状態：' + app.status + '）。二重に振込完了にはしていません。画面を更新して確認してください' });
  const photos = Array.isArray(b.photos) ? b.photos.map(imageUrlOrEmpty).filter(Boolean).slice(0, 6) : [];
  if (!photos.length) return send(res, 400, { ok: false, error: '振込完了には振込明細などの写真が必須です' });
  app.paymentPhotos = photos;
  app.paymentMethod = 'bank';
  app.paidAt = new Date().toISOString();
  if (b.amount !== undefined && b.amount !== '' && b.amount !== null) app.paymentAmountMemo = yen(b.amount);
  refreshAppTax(app);
  // 実際に支払った額を記録する（金額メモがあればそれ、無ければ返送分を除いたお支払い額＝税別申込では税込額）
  app.paidAmount = app.paymentAmountMemo != null ? app.paymentAmountMemo : payableAmount(app);
   app.status = '支払い完了';
linkApplicationPaid(app);
assessLocks.delete(app.id);
saveDB();
emailApplicationPaid(app); // メール通知（支払い完了）
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 一部返送・一部辞退（§117）：×N枚の明細は「何枚辞めるか」（declineQty 0〜N）を
   選べる。残りは買取対象のまま。returnStatus は辞める分の状態
   （返送待ち／返送済み、辞める分が無ければ null）。
   declineQty 未指定の旧画面は従来どおり全枚数辞退／買取に戻すとして扱う。
   辞める分は買取上限の枠に戻り、お支払い額（payableAmount）からも外れる */
route('POST', '/api/admin/applications/:id/return-item', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (app.status === 'キャンセル') return send(res, 400, { ok: false, error: 'キャンセル済みの申込は変更できません' });
  const b = await readBody(req);
  const idx = parseInt(b.index, 10);
  if (!Number.isInteger(idx) || !app.assessmentItems[idx]) return send(res, 400, { ok: false, error: '明細が見つかりません' });
  const x = app.assessmentItems[idx];
  const qty = assessQty(x);
  let st = b.returnStatus;
  if (st !== undefined && st !== null && st !== '返送待ち' && st !== '返送済み')
    return send(res, 400, { ok: false, error: '不正な返送ステータスです' });
  let declineQty;
  if (b.declineQty !== undefined) {
    declineQty = Number(b.declineQty);
    if (!Number.isInteger(declineQty) || declineQty < 0 || declineQty > qty)
      return send(res, 400, { ok: false, error: `辞める枚数は0〜${qty}枚で指定してください` });
  } else if (!st) {
    declineQty = 0;
  } else if (assessDeclineQty(x) > 0) {
    /* 枚数未指定で状態だけ変える操作（返却チェックの返送済み等）は、
       選んだ辞める枚数をそのまま保つ（§117：1枚だけ辞める分を返したら
       全枚数辞退に化けない） */
    declineQty = assessDeclineQty(x);
  } else {
    declineQty = qty; /* 旧画面の「辞める」は従来どおり全枚数 */
  }
  if (declineQty <= 0) st = null;
  else if (!st) st = x.returnStatus || '返送待ち';
  const prevDeclineQty = assessDeclineQty(x);
  x.declineQty = declineQty;
  x.returnStatus = st;
  // 支払い完了後の辞める枚数の増減は販売在庫へ差分だけ反映する
  if (app.status === '支払い完了' && prevDeclineQty !== declineQty) {
    x.linkSeq = (x.linkSeq || 0) + 1;
    if (declineQty > prevDeclineQty) {
      enqueueLinkEvent('inventory-reversal', { linkKey: linkKeyForLine(app, x), qty: declineQty - prevDeclineQty, applicationNumber: app.number },
        'buyback-invrev-' + app.id + '-' + idx + '-' + x.linkSeq);
    } else {
      enqueueLinkEvent('inventory-in', linkInventoryPayload(app, x, prevDeclineQty - declineQty),
        'buyback-inv-' + app.id + '-' + idx + '-re' + x.linkSeq);
    }
  }
  // 辞退（全返送）の申込は、全明細の辞める分が返送済みになったら申込ステータスも「返送済み」に進める
  const allDeclinedReturned = app.assessmentItems.length
    && app.assessmentItems.every((y) => assessItemAllDeclined(y) && y.returnStatus === '返送済み');
  /* 店頭は身分証確認＋返却完了（complete-return）でだけ完了にする（§172）。
     返送一覧や明細ボタンから返却済みにしただけでは完了扱いにしない */
  if (app.status === '辞退（返送）' && allDeclinedReturned && app.method !== 'store') app.status = '返送済み';
  else if (app.status === '返送済み' && !allDeclinedReturned) app.status = '辞退（返送）';
  refreshAppTax(app); // 辞める分の増減で課税対象額が変わるため税額も合わせる
  /* 振込待ちでも、返却確認後に振込額が0円／全て辞める分になったら
     振込する分は無いので完了にする（振込待ち一覧へ進ませない・§114） */
  if (['成立・振込待ち', '振込手続き中', '承諾済み'].includes(app.status)
      && app.paymentMethod !== 'cash' && !app.paidAt && payableAmount(app) <= 0
      && !(app.assessmentItems || []).some((y) => assessDeclineQty(y) > 0 && y.returnStatus === '返送待ち')) {
    if (assessmentAllDeclined(app)) {
      app.status = '返送済み';
    } else {
      app.paidAt = new Date().toISOString();
      app.paidAmount = 0;
      app.status = '支払い完了';
      linkApplicationPaid(app);
    }
  }
  bumpAssessRev(app);
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
route('POST', '/api/admin/applications/:id/photo', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const b = await readBody(req);
  const parsedPhoto = parseImageData(b.data, 10 * 1024 * 1024);
  if (!parsedPhoto) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です（10MBまで）' });
  /* 査定・振込写真はURLを知る者だけが開ける形のため、推測できない名前にする
     （以前は日時＋3バイト乱数で、申込IDとおおよその時刻から総当たりできた） */
  const fname = `${app.id}-${crypto.randomBytes(16).toString('hex')}.${parsedPhoto.ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), parsedPhoto.buf);
  send(res, 200, { ok: true, url: '/uploads/' + fname });
});
/* 明細の後追加（店舗管理のみ）：明細0件で開始した店頭査定や査定途中に、リスト内カード／
   リスト外カードを追加する。査定保存後に追加した場合は査定を未提示に戻す（再保存が必要）。
   承諾後・支払い完了・キャンセル・辞退後は追加できない */
route('POST', '/api/admin/applications/:id/items', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  if (!['受付済み', '査定額提示済み'].includes(app.status)) {
    return send(res, 400, { ok: false, error: `状態「${app.status}」の申込には明細を追加できません` });
  }
  const b = await readBody(req);
  if (!['受付済み', '査定額提示済み'].includes(app.status)) {
    return send(res, 409, { ok: false, code: 'conflict', error: `他のスタッフが先に処理しました（状態：${app.status}）。明細は追加していません。画面を更新して確認してください` });
  }
  const listedItems = Array.isArray(b.items) ? b.items : [];
  const freeItems = (Array.isArray(b.freeItems) ? b.freeItems : []).filter((f) => f && String(f.name || '').trim());
  if (!listedItems.length && !freeItems.length) return send(res, 400, { ok: false, error: '追加するカードがありません' });
  if (listedItems.length) {
    const err = validateApplicationItems(app.method, listedItems);
    if (err) return send(res, 400, { ok: false, error: err });
  }
  const assessOf = (src) => ({
    grade: ['極美品', 'A', 'B', 'C', 'D'].includes(src && src.grade) ? src.grade : '',
    price: src && src.price !== null && src.price !== '' && src.price !== undefined && Number.isFinite(Number(src.price)) ? yen(src.price) : null,
    note: assessNoteOf(src && src.note),
    /* 連続撮影モード（§97）：撮った写真を明細追加と同時に紐付ける。
       自サイトのアップロードURLだけ受け付ける（外部URL・dataURLは弾く） */
    photos: assessPhotosOf(src && src.photos),
  });
  const newItems = listedItems.map((it) => {
    const card = db.cards.find((c) => c.id === it.cardId);
    const kind = KIND_KEYS.includes(it.kind) ? it.kind : 'raw';
    return {
      cardId: card.id, name: card.name, category: card.category || '', qty: Math.min(999, parseInt(it.qty, 10)), kind,
      unitListPrice: yen(kindPrice(card, kind, app.method)), badge: card.badge || '', bonusPercent: yen(card.bonusPercent),
      image: card.image || '', taxMode: effectiveCardTaxMode(card), _assess: assessOf(it),
    };
  });
  for (const f of freeItems) {
    const assess = assessOf(f);
    /* §247 候補で選んだスニダン・メルカリの写真はサーバーで取得して査定写真として保存する */
    if (typeof f.marketImage === 'string' && /^https:\/\/(cdn\.snkrdunk\.com|static\.mercdn\.net)\//.test(f.marketImage)) {
      try { assess.photos = [...assess.photos, await fetchImageToUploads(f.marketImage, 'assess-market')].slice(0, 6); } catch (e) { /* 写真だけ失敗しても明細追加は止めない */ }
    }
    newItems.push({ cardId: null, name: String(f.name).trim(), category: 'リスト外', qty: Math.min(999, Math.max(1, parseInt(f.qty, 10) || 1)), kind: KIND_KEYS.includes(f.kind) ? f.kind : 'raw', unitListPrice: 0, badge: '', bonusPercent: 0, taxMode: taxModeOf(db.settings.taxMode), _assess: assess }); /* §275 リスト外も種類を持つ */
  }
  const baseIndex = app.items.length;
  newItems.forEach((it, n) => {
    const assess = it._assess || { grade: '', price: null, note: '', photos: [] };
    delete it._assess;
    app.items.push(it);
    /* 査定行は枚数分に増やさず1行（§107）。qty が枚数、price は1枚分の査定額。写真もその行に付く */
    app.assessmentItems.push({ itemIndex: baseIndex + n, unitIndex: 0, qty: it.qty, name: it.name, kind: it.kind || 'raw', grade: assess.grade, price: assess.price, note: assess.note || '', photos: assess.photos || [], returnStatus: null, declineQty: 0 });
  });
  app.taxMode = app.items.length && app.items.every((i) => i.taxMode === 'excl') ? 'excl'
    : (app.items.some((i) => i.taxMode === 'excl') ? 'mixed' : 'incl');
  if (app.totalAmount != null) {
    // 査定提示後に明細が増えたら、合計が合わなくなるため未提示に戻して再査定してもらう
    app.totalAmount = null; app.taxableBase = 0; app.taxAmount = 0;
    app.rankTierId = null; app.rankTierName = ''; app.rankBonusPercent = 0;
    app.status = '受付済み';
  }
  bumpAssessRev(app);
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
route('POST', '/api/admin/applications/:id/assessment', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  const b = await readBody(req);
  // 承諾・支払い・辞退・返送が済んだ申込は査定保存で巻き戻さない（古い画面対策）
  if (!['受付済み', '査定中', '査定額提示済み'].includes(app.status))
    return send(res, 409, { ok: false, code: 'conflict', error: 'この申込は既に「' + app.status + '」のため、査定は保存していません。画面を更新して確認してください' });
  // 同じ申込を別のスタッフが先に更新していたら、古い画面の査定額・状態で上書きしない
  if (b.baseRev !== undefined && b.baseRev !== null && Number(b.baseRev) !== assessRevOf(app))
    return send(res, 409, { ok: false, code: 'assess-conflict', assessRev: assessRevOf(app), error: '他のスタッフがこの申込を更新しました。最新の内容を確認してから、もう一度保存してください（入力は画面に残しています）' });
  if (!Array.isArray(b.items) || b.items.length !== app.assessmentItems.length) return send(res, 400, { ok: false, error: '査定明細の件数が一致しません（明細ごとに必要です）' });
  let total = 0;
  app.assessmentItems = b.items.map((it, i) => {
    const grade = ['極美品', 'A', 'B', 'C', 'D'].includes(it.grade) ? it.grade : '';
    const price = it.price === null || it.price === '' || it.price === undefined ? null : yen(it.price);
    if (price) total += price * assessQty(app.assessmentItems[i]); // price は1枚分（§107）
    /* 備考・写真は「空で送られてきた」だけでは消さない（§110）。
       申込一覧と会員詳細の2つの査定フォームが同時に画面にあり、写真・備考を入れる前に
       描かれた古い方のフォームから保存すると空文字・空配列が送られてきて、
       入っていた備考・写真が消えていた（KB-000006）。消すのは明示フラグ
       （noteCleared／photosCleared）のときだけ。写真は古い画面が一部しか持っていない
       場合に備えて既存と合体する（明示削除は photosExact／photosCleared） */
    const prev = app.assessmentItems[i];
    const inNote = it.note === undefined ? null : assessNoteOf(it.note);
    const inPhotos = it.photos === undefined ? null : assessPhotosOf(it.photos);
    return { ...prev, grade, price,
      note: it.noteCleared === true ? '' : (inNote ? inNote : (prev.note || '')),
      photos: it.photosCleared === true ? []
        : inPhotos === null ? (prev.photos || [])
        : it.photosExact === true ? inPhotos
        : assessPhotosOf([...(prev.photos || []), ...inPhotos]) };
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
  /* クーポン（§163）：査定確定時点で最低査定金額・対象明細を判定する。
     条件を満たさなければアップ0円で使用回数を戻す（お客様へは理由を表示） */
  if (app.coupon) {
    const bd = payableBreakdown(app);
    if (bd.couponUplift > 0) {
      app.couponNote = '';
      for (const u of db.couponUsages) if (u.applicationId === app.id && u.status === 'used') u.uplift = bd.couponUplift;
    } else {
      releaseCouponUsage(app);
      app.couponNote = bd.couponEligibleBase > 0 && app.coupon.minSubtotal > 0
        ? 'クーポン「' + app.coupon.name + '」は対象査定額が最低金額（' + yen(app.coupon.minSubtotal).toLocaleString('ja-JP') + '円）に届かなかったため適用されませんでした'
        : 'クーポン「' + app.coupon.name + '」は対象カードがなかったため適用されませんでした';
      app.coupon = null;
      refreshAppTax(app);
    }
  }
app.status = '査定額提示済み';
bumpAssessRev(app);
saveDB();
emailAssessmentReady(app); // メール通知（査定結果）
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 査定明細の備考・写真だけをその場で保存する（§110）：査定入力フォームで写真を撮った／
   備考を入れた時点でサーバーへ残す。以前は「査定を保存して提示する」を押すまで
   画面の中（メモリ）にしか無く、再読み込み・反映（再起動）・画面切替で消えていた。
   状態・査定額・合計・ステータスは変えない。photosMode='union' は既存写真を残して足す
   （写真追加時）、'exact' は送られた一覧そのまま（✕で明示的に消したとき） */
route('POST', '/api/admin/applications/:id/assessment-item', async (req, res, p) => {
  if (!needAdmin(req, res)) return;
  const app = db.applications.find((a) => a.id === p.id);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (!checkAssessLock(req, res, app)) return;
  const b = await readBody(req);
  const idx = parseInt(b.index, 10);
  if (!Number.isInteger(idx) || !app.assessmentItems[idx]) return send(res, 400, { ok: false, error: '明細が見つかりません' });
  const x = app.assessmentItems[idx];
  if (b.note !== undefined) x.note = assessNoteOf(b.note);
  if (b.photos !== undefined) {
    const inPhotos = assessPhotosOf(b.photos);
    x.photos = b.photosMode === 'exact' ? inPhotos : assessPhotosOf([...(x.photos || []), ...inPhotos]);
  }
  bumpAssessRev(app);
  saveDB();
  send(res, 200, { ok: true, application: { ...app, payableAmount: payableAmount(app) } });
});
/* 店舗アイコン（店名の横に表示する画像）：管理画面から設定・差し替え・削除できる。
   未設定（空文字）のときはお客様画面に何も表示しない（従来どおり店名のみ） */
route('POST', '/api/admin/shop-icon', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const parsedIcon = parseImageData(b.data, 5 * 1024 * 1024);
  if (!parsedIcon) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です（5MBまで）' });
  const buf = parsedIcon.buf;
  const ext = parsedIcon.ext;
  const fname = `shop-icon-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
  deleteUploadFile(db.settings.shopIcon);
  db.settings.shopIcon = '/uploads/' + fname;
  /* ホーム画面用正方形版（白背景512×512PNG、管理画面が生成）。不正・未送信なら正方形版なし */
  deleteUploadFile(db.settings.shopIconSquare); db.settings.shopIconSquare = '';
  const sm = parseImageData(b.squareData, 5 * 1024 * 1024);
  if (sm && sm.ext === 'png') {
    const sbuf = sm.buf;
    {
      const sfname = `shop-icon-square-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.png`;
      fs.writeFileSync(path.join(UPLOAD_DIR, sfname), sbuf);
      db.settings.shopIconSquare = '/uploads/' + sfname;
    }
  }
  /* 管理画面ホーム画面用正方形版（ロゴ＋下部「管理」帯、管理画面が生成） */
  deleteUploadFile(db.settings.shopIconSquareAdmin); db.settings.shopIconSquareAdmin = '';
  const am = parseImageData(b.squareAdminData, 5 * 1024 * 1024);
  if (am && am.ext === 'png') {
    const abuf = am.buf;
    {
      const afname = `shop-icon-square-admin-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.png`;
      fs.writeFileSync(path.join(UPLOAD_DIR, afname), abuf);
      db.settings.shopIconSquareAdmin = '/uploads/' + afname;
    }
  }
  saveDB();
  send(res, 200, { ok: true, url: db.settings.shopIcon });
});
/* §270 既存ロゴから正方形版・管理用正方形版（前のアイコン）だけを作り直す。
   ロゴ本体は変えない。管理画面を開いたときに不足していれば自動で呼ばれる */
route('POST', '/api/admin/shop-icon-square', async (req, res) => {
  if (!needAdmin(req, res)) return;
  if (!db.settings.shopIcon) return send(res, 400, { ok: false, error: '店舗アイコンが未設定です' });
  const b = await readBody(req);
  const square = parseImageData(b.squareData, 5 * 1024 * 1024);
  const squareAdmin = parseImageData(b.squareAdminData, 5 * 1024 * 1024);
  if (!square || square.ext !== 'png' || !squareAdmin || squareAdmin.ext !== 'png')
    return send(res, 400, { ok: false, error: '正方形アイコン画像が必要です' });
  const sfname = `shop-icon-square-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.png`;
  fs.writeFileSync(path.join(UPLOAD_DIR, sfname), square.buf);
  deleteUploadFile(db.settings.shopIconSquare);
  db.settings.shopIconSquare = '/uploads/' + sfname;
  const afname = `shop-icon-square-admin-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.png`;
  fs.writeFileSync(path.join(UPLOAD_DIR, afname), squareAdmin.buf);
  deleteUploadFile(db.settings.shopIconSquareAdmin);
  db.settings.shopIconSquareAdmin = '/uploads/' + afname;
  saveDB();
  send(res, 200, { ok: true, shopIconSquare: db.settings.shopIconSquare, shopIconSquareAdmin: db.settings.shopIconSquareAdmin });
});
route('DELETE', '/api/admin/shop-icon', async (req, res) => {
  if (!needAdmin(req, res)) return;
  deleteUploadFile(db.settings.shopIcon); db.settings.shopIcon = '';
  deleteUploadFile(db.settings.shopIconSquare); db.settings.shopIconSquare = '';
  deleteUploadFile(db.settings.shopIconSquareAdmin); db.settings.shopIconSquareAdmin = '';
  saveDB();
  send(res, 200, { ok: true, url: '' });
});
/* §182 店舗のインボイス登録番号：空欄＝未登録（印字しない）。
   入力は T＋13桁（13桁だけでも受け付けて T を補う。空白・ハイフンは除く） */
function normalizeShopInvoiceNumber(v) {
  const raw = String(v == null ? '' : v).replace(/[\s\-ー]/g, '').toUpperCase();
  if (!raw) return '';
  if (/^\d{13}$/.test(raw)) return 'T' + raw;
  if (/^T\d{13}$/.test(raw)) return raw;
  return null;
}
route('PUT', '/api/admin/settings', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  let invoiceNumberNorm;
  if (b.invoiceNumber !== undefined) {
    invoiceNumberNorm = normalizeShopInvoiceNumber(b.invoiceNumber);
    if (invoiceNumberNorm === null) return send(res, 400, { ok: false, error: 'インボイス登録番号は T＋13桁の数字で入力してください（未登録の場合は空欄）' });
  }
  if (b.headerDisplay !== undefined && !['logo', 'logoName', 'name'].includes(b.headerDisplay)) return send(res, 400, { ok: false, error: 'ヘッダー表示の設定が不正です' });
  if (b.headerDisplay !== undefined) db.settings.headerDisplay = b.headerDisplay;
  for (const k of ['shopName', 'address', 'hours', 'permitNumber', 'shippingAddress']) if (b[k] !== undefined) db.settings[k] = b[k];
  if (b.invoiceNumber !== undefined) db.settings.invoiceNumber = invoiceNumberNorm;
  if (typeof db.settings.shopName === 'string') db.settings.shopName = db.settings.shopName.trim();
  if (b.taxMode !== undefined) {
    if (!TAX_MODES.includes(b.taxMode)) return send(res, 400, { ok: false, error: '価格表示（消費税）の設定が不正です' });
    db.settings.taxMode = b.taxMode;
  }
  if (b.label72295 !== undefined) db.settings.label72295 = normalizeLabel72295(b.label72295);
  if (b.quickSheetShopName !== undefined) {
    if (typeof b.quickSheetShopName !== 'boolean') return send(res, 400, { ok: false, error: 'ちょっとだけ買取の紙のショップ名表示設定が不正です' });
    db.settings.quickSheetShopName = b.quickSheetShopName;
  }
  if (b.rankingEnabled !== undefined) {
    if (typeof b.rankingEnabled !== 'boolean') return send(res, 400, { ok: false, error: 'ランキング表示設定が不正です' });
    db.settings.rankingEnabled = b.rankingEnabled;
  }
  if (b.salesLabelSameKindEnabled !== undefined) {
    if (typeof b.salesLabelSameKindEnabled !== 'boolean') return send(res, 400, { ok: false, error: '販売バーコードの設定が不正です' });
    db.settings.salesLabelSameKindEnabled = b.salesLabelSameKindEnabled; /* §274 */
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
  const parsedRank = parseImageData(b.data, 5 * 1024 * 1024);
  if (!parsedRank) return send(res, 400, { ok: false, error: 'JPEG/PNG画像が必要です（5MBまで）' });
  const buf = parsedRank.buf;
  const ext = parsedRank.ext;
  const fname = `rank-icon-${String(tier.id).replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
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
    db.settings.cloudPrnt = { drawerKickOnCashBuyback: true, receipt: defaultCloudPrntRole(), label: defaultCloudPrntRole() };
    changed = true;
  }
  if (typeof db.settings.cloudPrnt.drawerKickOnCashBuyback !== 'boolean') { db.settings.cloudPrnt.drawerKickOnCashBuyback = true; changed = true; }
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
  db.settings.cloudPrnt = { drawerKickOnCashBuyback: true, receipt: defaultCloudPrntRole(), label: defaultCloudPrntRole() };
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
    createdAt: j.createdAt, sentAt: j.sentAt || null,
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

/* レジ（キャッシュドロア）を開くジョブ（§126）：レシートプリンターのDK端子に繋いだ
   ドロアへ StarPRNT の外部機器駆動コマンド ESC BEL 11 55 BEL（1B 07 0B 37 07、駆動回路1）を送る。
   紙は出さない（カット・改行なし） */
function buildDrawerKick() {
  return { buf: Buffer.concat([cpInit(), cpBytes(CP_ESC, 0x07, 0x0B, 0x37, 0x07)]), preview: '[レジを開く]' };
}
function enqueueDrawerKick(title) {
  ensureCloudPrnt();
  if (!db.settings.cloudPrnt.receipt.enabled) return null;
  const { buf, preview } = buildDrawerKick();
  return enqueuePrintJob('receipt', 'drawer', title || 'レジを開く（ドロア）', buf, preview);
}
/* 現金買取の完了でレジを開く（§126）。店頭・現金・支払い完了・お支払い額>0 のときだけ。
   振込・郵送・0円・買取なし（全て辞める分／明細なし）では開けない。
   失敗しても買取完了を止めない（例外を握って null を返す） */
function maybeKickDrawerForCashBuyback(app) {
  try {
    ensureCloudPrnt();
    if (!db.settings.cloudPrnt.drawerKickOnCashBuyback) return null;
    if (!app || app.method !== 'store' || app.paymentMethod !== 'cash' || app.status !== '支払い完了') return null;
    if (hasNothingToBuy(app) || payableAmount(app) <= 0) return null;
    return enqueueDrawerKick(`レジを開く（現金買取 ${app.number}）`);
  } catch { return null; }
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
    ...(db.settings.invoiceNumber ? [{ bold: false }, { text: `店舗登録番号：${db.settings.invoiceNumber}` }, { bold: true }] : []),
    { text: '査定明細' }, { bold: false },
    { align: 0 }, { text: '-'.repeat(48) },
    { text: `日時：${cpJstDateTime(new Date())}` },
    { text: `受付番号：${app.number}（${app.method === 'store' ? '店頭買取' : '郵送買取'}${app.channel === 'admin-store' ? '・店頭受付' : ''}）` },
    ...(memberName ? [{ text: `お名前：${memberName} 様` }] : []),
    ...(memberNumber ? [{ text: `会員番号：${memberNumber}` }] : []),
    { text: `状態：${app.status}` },
    { text: invoiceIssuerText(app) },
    { text: '-'.repeat(48) },
  ];
  for (const x of app.assessmentItems || []) {
    const it = (app.items || [])[x.itemIndex];
    const name = (it && it.name) || x.name || 'カード';
    const kind = it && it.cardId ? `（${kindDef(it.kind).label}）` : '';
    const q = assessQty(x);
    parts.push({ lines: cpWrap(`${name}${kind}${q > 1 ? ` × ${q}枚` : ''}`, 48) });
    const priceText = assessBuyQty(x) <= 0 ? (app.method === 'store' ? '返却対象' : '返送対象')
      : x.price != null ? cpYen(assessBuyTotal(x)) + (itemTaxModeOf(app, x) === 'excl' ? '（税別）' : '') : '-';
    parts.push({ lines: cpLineLR(`  状態：${x.grade || '-'}${q > 1 && x.price != null ? `／1枚分 ${cpYen(x.price)}` : ''}`, priceText, 48) });
    if (x.note) parts.push({ lines: cpWrap(`  備考：${x.note}`, 48) });
  }
  parts.push({ text: '-'.repeat(48) });
  parts.push({ lines: cpLineLR('査定合計', cpYen(app.totalAmount) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  const bd = payableBreakdown(app);
  if (hasRet) parts.push({ lines: cpLineLR(app.method === 'store' ? '返却分を除く小計' : '返送分を除く小計', cpYen(bd.base) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  if (bd.uplift > 0) parts.push({ lines: cpLineLR(`ランクアップ（${app.rankTierName || ''} +${rankBonusPercentOf(app)}%）`, cpYen(bd.uplift), 48) });
  // クーポンアップ（§163・§172）：お支払い額に含まれるため明細行を必ず出す（合計が合わなくならないように）
  if (app.coupon && bd.couponUplift > 0) parts.push({ lines: cpLineLR(`クーポン「${app.coupon.name}」アップ`, cpYen(bd.couponUplift), 48) });
  if (app.taxMode === 'mixed') parts.push({ lines: cpLineLR('うち税別カード分（課税対象）', cpYen(taxableBaseAmount(app)) + '（税別）', 48) });
  if (hasTax) parts.push({ lines: cpLineLR('消費税（10%）', cpYen(tax), 48) });
  // 税率区分の内訳（§144）：10%対象の税込合計とうち消費税額（税込価格でも内税で出す）
  if (payable > 0) { const tb = taxBreakdown10(app); parts.push({ lines: cpLineLR('10%対象（税込）', cpYen(tb.taxIncluded), 48) }); parts.push({ lines: cpLineLR('うち消費税（10%）', cpYen(tb.taxAmount), 48) }); }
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
/* 査定結果票スリップ（レシートプリンター用・幅48文字）。A4版と同じ内容：
   返却・辞退分は価格も示して別枠にまとめ、お支払い予定額を出す。
   §262 印刷する紙にサイン欄・サイン画像は出さない */
function buildAssessmentSheetSlip(app) {
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const memberName = (member && !member.withdrawn && member.name) || (app.customer && app.customer.name) || '';
  const memberNumber = member && !member.withdrawn ? (member.memberNumber || '') : '';
  const payable = payableAmount(app);
  const tax = Math.floor(Math.max(0, taxableBaseAmount(app)) / 10);
  const hasTax = app.taxMode === 'excl' || app.taxMode === 'mixed';
  const retItems = (app.assessmentItems || []).filter((x) => assessDeclineQty(x) > 0);
  const retSum = retItems.reduce((n, x) => n + assessDeclineTotal(x), 0);
  const retQty = retItems.reduce((n, x) => n + assessDeclineQty(x), 0);
  const paid = app.status === '支払い完了';
  const parts = [
    { align: 1 }, { bold: true }, { text: db.settings.shopName || 'カードショップ' },
    ...(db.settings.invoiceNumber ? [{ bold: false }, { text: `店舗登録番号：${db.settings.invoiceNumber}` }, { bold: true }] : []),
    { text: '査定結果票' }, { bold: false },
    { align: 0 }, { text: '-'.repeat(48) },
    { text: `受付番号：${app.number}（${app.method === 'store' ? '店頭買取' : '郵送買取'}${app.channel === 'admin-store' ? '・店頭受付' : ''}）` },
    ...(memberName ? [{ text: `お名前：${memberName} 様` }] : []),
    ...(memberNumber ? [{ text: `会員番号：${memberNumber}` }] : []),
    { text: `状態：${app.status}` },
    { text: `申込日時：${app.createdAt ? cpJstDateTime(new Date(app.createdAt)) : ''}` },
    { text: `印刷日時：${cpJstDateTime(new Date())}` },
    { text: invoiceIssuerText(app) },
    { text: '-'.repeat(48) },
  ];
  (app.assessmentItems || []).forEach((x, i) => {
    const it = (app.items || [])[x.itemIndex];
    const name = (it && it.name) || x.name || 'カード';
    const kind = it && it.cardId ? `（${kindDef(it.kind).label}）` : '';
    const q = assessQty(x);
    parts.push({ lines: cpWrap(`${i + 1}. ${name}${kind}${q > 1 ? ` × ${q}枚` : ''}`, 48) });
    const priceText = x.price != null ? cpYen(assessBuyQty(x) > 0 ? assessBuyTotal(x) : assessLineTotal(x)) + (itemTaxModeOf(app, x) === 'excl' ? '（税別）' : '') : '未査定';
    parts.push({ lines: cpLineLR(`  状態：${x.grade || '―'}${q > 1 && x.price != null ? `／1枚分 ${cpYen(x.price)}` : ''}`, priceText, 48) });
    if (x.note) parts.push({ lines: cpWrap(`  備考：${x.note}`, 48) });
    if (assessDeclineQty(x) > 0) parts.push({ text: `  返却・辞退 ${assessDeclineQty(x)}枚（${x.returnStatus}）${assessBuyQty(x) > 0 ? `／買取 ${assessBuyQty(x)}枚` : ''}` });
  });
  if (retItems.length) {
    parts.push({ text: '-'.repeat(48) });
    parts.push({ bold: true }, { text: '返却・辞退分（お支払い額に含まれません）' }, { bold: false });
    for (const x of retItems) {
      const it = (app.items || [])[x.itemIndex];
      const name = (it && it.name) || x.name || 'カード';
      const kind = it && it.cardId ? `（${kindDef(it.kind).label}）` : '';
      const q = assessDeclineQty(x);
      parts.push({ lines: cpWrap(`${name}${kind}${q > 1 ? ` × ${q}枚` : ''}（状態：${x.grade || '―'}・${x.returnStatus}）`, 48) });
      parts.push({ lines: cpLineLR(q > 1 && x.price != null ? `  1枚分 ${cpYen(x.price)}` : '', x.price != null ? cpYen(assessDeclineTotal(x)) : '未査定', 48) });
    }
    parts.push({ lines: cpLineLR(`返却・辞退分 合計（${retQty}枚）`, '-' + cpYen(retSum), 48) });
  }
  parts.push({ text: '-'.repeat(48) });
  parts.push({ lines: cpLineLR('査定合計', cpYen(app.totalAmount) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  const bd = payableBreakdown(app);
  if (retItems.length) parts.push({ lines: cpLineLR('返却分を除く小計', cpYen(bd.base) + (app.taxMode === 'excl' ? '（税別）' : ''), 48) });
  if (bd.uplift > 0) parts.push({ lines: cpLineLR(`ランクアップ（${app.rankTierName || ''} +${rankBonusPercentOf(app)}%）`, cpYen(bd.uplift), 48) });
  if (app.coupon && bd.couponUplift > 0) parts.push({ lines: cpLineLR(`クーポン「${app.coupon.name}」アップ`, cpYen(bd.couponUplift), 48) });
  if (app.taxMode === 'mixed') parts.push({ lines: cpLineLR('うち税別カード分（課税対象）', cpYen(taxableBaseAmount(app)) + '（税別）', 48) });
  if (hasTax) parts.push({ lines: cpLineLR('消費税（10%）', cpYen(tax), 48) });
  // 税率区分の内訳（§144）：10%対象の税込合計とうち消費税額（税込価格でも内税で出す）
  if (payable > 0) { const tb = taxBreakdown10(app); parts.push({ lines: cpLineLR('10%対象（税込）', cpYen(tb.taxIncluded), 48) }); parts.push({ lines: cpLineLR('うち消費税（10%）', cpYen(tb.taxAmount), 48) }); }
  parts.push({ bold: true });
  parts.push({ lines: cpLineLR(paid ? 'お支払い額' : 'お支払い予定額', cpYen(payable) + (hasTax ? '（税込）' : ''), 48) });
  if (app.method !== 'store' && retItems.length) parts.push({ text: '返却・辞退分は着払いで返送いたします（返送料はお客様のご負担です。お支払い額から差し引いてはおりません）。' });
  parts.push({ bold: false });
  if (paid && app.paidAt) parts.push({ text: `支払い完了日時：${cpJstDateTime(new Date(app.paidAt))}` });
  parts.push({ text: '査定額はカードの状態により変わります。返却・辞退分はお支払い額に含まれません。' });
  if (app.acceptedAt) parts.push({ text: `承諾日時：${cpJstDateTime(new Date(app.acceptedAt))}（サイン承諾済み）` });
  parts.push({ align: 1 }, { feed: 1 }, { barcode: app.number }, { text: app.number });
  parts.push({ text: 'ありがとうございました' });
  return buildStarPrnt(parts);
}
/* 番号札スリップ（レシートプリンター用）：店名・「番号札」・お客様用/店用・
   日次番号（大きく。日本時間の日付ごとに1番から）・番号札の日付・受付番号・
   バーコード（受付番号KB-…のまま照合用）・お名前・枚数。金額は載せない */
function buildNumberTicketSlip(app, copyLabel) {
  const member = app.memberId ? db.members.find((m) => m.id === app.memberId) : null;
  const memberName = (member && !member.withdrawn && member.name) || (app.customer && app.customer.name) || '';
  const qty = (app.items || []).reduce((n, i) => n + Number(i.qty || 0), 0);
  const big = ticketBigNumber(app);
  const ticketDate = ticketDateLabel(app);
  return buildStarPrnt([
    { align: 1 }, { bold: true }, { text: db.settings.shopName || 'カードショップ' },
    { text: `番号札（${copyLabel}）` }, { bold: false },
    { align: 0 }, { text: '-'.repeat(48) },
    ...(big ? [{ align: 1 }, { bold: true }, { text: big.split('').join(' ') }, { bold: false }] : []),
    { align: 1 }, { bold: true }, { text: `受付番号：${app.number}` }, { bold: false },
    { barcode: app.number }, { text: app.number },
    { align: 0 },
    // 日付は番号札の日付（再印刷が翌日でも、その日の1番と分かるように）。無ければ印刷日時
    { text: `日付：${ticketDate || cpJstDateTime(new Date())}` },
    { text: `申込日時：${app.createdAt ? cpJstDateTime(new Date(app.createdAt)) : ''}` },
    { text: `区分：${app.method === 'store' ? '店頭買取' : '郵送買取'}${app.channel === 'admin-store' ? '（店頭受付）' : ''}` },
    ...(memberName ? [{ text: `お名前：${memberName} 様` }] : []),
    ...(qty ? [{ text: `枚数：合計 ${qty} 枚` }] : []),
    { text: '-'.repeat(48) },
    { align: 1 },
    { text: copyLabel === 'お客様用' ? '査定が終わるまでこの番号札をお持ちください。番号でお呼びします。バーコードはお客様用・店用どちらも読み取れます。' : 'お品物と一緒に保管し、番号で照合してください。バーコードを読み取ると査定画面が開きます。' },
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

/* ---- レジ現金の金種記録（§129・店舗管理のみ） ----
   ドロア自体は開くだけで記録しないため、サイト側で金種を記録する。
   現金買取の支払い（申込に紐付け）・補充（入れる）・引き出し（出す）を
   金種ごとの枚数で残し、残高と金種別残高を出す。
   現金買取完了後の金種入力画面は設定でON/OFFでき、初期値はOFF
   （海斗「初期は出さないで」）。振込・郵送・0円・買取なしでは出さない */
const CASH_DENOMINATIONS = [10000, 5000, 1000, 500, 100, 50, 10, 5, 1];
function ensureCashRegister() {
  let changed = false;
  if (!db.settings || typeof db.settings !== 'object') { db.settings = {}; changed = true; }
  if (!db.settings.cashRegister || typeof db.settings.cashRegister !== 'object') {
    db.settings.cashRegister = { denominationPromptOnCashBuyback: false }; changed = true;
  }
  if (typeof db.settings.cashRegister.denominationPromptOnCashBuyback !== 'boolean') {
    db.settings.cashRegister.denominationPromptOnCashBuyback = false; changed = true;
  }
  if (!Array.isArray(db.cashEntries)) { db.cashEntries = []; changed = true; }
  return changed;
}
function normalizeDenominations(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: '金種の枚数が不正です' };
  const denominations = {};
  let total = 0;
  for (const d of CASH_DENOMINATIONS) {
    const raw = v[d] != null ? v[d] : v[String(d)];
    const n = raw == null || raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 9999) return { error: `${d}円の枚数が不正です（0〜9999の整数で入力してください）` };
    denominations[d] = n;
    total += d * n;
  }
  if (total <= 0) return { error: '金種を1枚以上入力してください' };
  return { denominations, total };
}
function cashRegisterState() {
  ensureCashRegister();
  const denominationBalance = {};
  for (const d of CASH_DENOMINATIONS) denominationBalance[d] = 0;
  let balance = 0;
  for (const e of db.cashEntries) {
    const sign = e.direction === 'out' ? -1 : 1;
    balance += sign * (Number(e.amount) || 0);
    for (const d of CASH_DENOMINATIONS) denominationBalance[d] += sign * (Number(e.denominations && e.denominations[d]) || 0);
  }
  const entries = [...db.cashEntries]
    .sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')))
    .slice(0, 100);
  return {
    denominationPromptOnCashBuyback: !!db.settings.cashRegister.denominationPromptOnCashBuyback,
    denominations: CASH_DENOMINATIONS,
    balance, denominationBalance, entries,
  };
}
route('GET', '/api/admin/cash-register', async (req, res) => {
  if (!needAdmin(req, res)) return;
  if (ensureCashRegister()) saveDB();
  send(res, 200, { ok: true, ...cashRegisterState() });
});
route('PUT', '/api/admin/cash-register', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCashRegister();
  const b = await readBody(req);
  if (typeof b.denominationPromptOnCashBuyback !== 'boolean') return send(res, 400, { ok: false, error: '金種入力画面のON/OFFが不正です' });
  db.settings.cashRegister.denominationPromptOnCashBuyback = b.denominationPromptOnCashBuyback;
  saveDB();
  send(res, 200, { ok: true, ...cashRegisterState() });
});
/* 補充（入れる）・引き出し（出す）の手入力。開店時の釣り銭は補充で入れる */
route('POST', '/api/admin/cash-register/entries', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCashRegister();
  const b = await readBody(req);
  if (!['deposit', 'withdrawal'].includes(b.type)) return send(res, 400, { ok: false, error: '補充／引き出しの指定が不正です' });
  const norm = normalizeDenominations(b.denominations);
  if (norm.error) return send(res, 400, { ok: false, error: norm.error });
  const entry = {
    id: uid(), createdAt: new Date().toISOString(), type: b.type,
    direction: b.type === 'deposit' ? 'in' : 'out',
    amount: norm.total, denominations: norm.denominations,
    applicationId: null, applicationNumber: '',
    note: String(b.note || '').trim().slice(0, 200),
  };
  db.cashEntries.push(entry);
  saveDB();
  send(res, 200, { ok: true, entry, ...cashRegisterState() });
});
/* 現金買取の支払い金種（申込に紐付け・1申込1件）。合計がお支払い額と
   合わない場合は記録せず、差額を返して入力し直してもらう */
route('POST', '/api/admin/cash-register/payout', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCashRegister();
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.method !== 'store' || app.paymentMethod !== 'cash' || app.status !== '支払い完了' || hasNothingToBuy(app)) {
    return send(res, 400, { ok: false, error: '現金で買取完了した申込だけ金種を記録できます' });
  }
  const payoutAmount = app.paidAmount != null ? app.paidAmount : payableAmount(app);
  if (!(payoutAmount > 0)) return send(res, 400, { ok: false, error: 'お支払い額が0円のため金種の記録は不要です' });
  if (db.cashEntries.some((e) => e.type === 'buyback-payout' && e.applicationId === app.id)) {
    return send(res, 409, { ok: false, error: 'この申込の金種は記録済みです' });
  }
  const norm = normalizeDenominations(b.denominations);
  if (norm.error) return send(res, 400, { ok: false, error: norm.error });
  if (norm.total !== payoutAmount) {
    return send(res, 400, { ok: false, error: `金種の合計 ${norm.total.toLocaleString('ja-JP')}円 がお支払い額 ${payoutAmount.toLocaleString('ja-JP')}円 と合いません（差額 ${(norm.total - payoutAmount).toLocaleString('ja-JP')}円）`, payoutAmount, total: norm.total });
  }
  const entry = {
    id: uid(), createdAt: new Date().toISOString(), type: 'buyback-payout', direction: 'out',
    amount: norm.total, denominations: norm.denominations,
    applicationId: app.id, applicationNumber: app.number || '',
    note: String(b.note || '').trim().slice(0, 200),
  };
  db.cashEntries.push(entry);
  saveDB();
  send(res, 200, { ok: true, entry, ...cashRegisterState() });
});

/* ---- CloudPRNT 店舗管理API（管理ログイン必須） ---- */
function cloudPrntAdminState(actor) {
  ensureCloudPrnt();
  if (expirePrintJobs()) saveDB();
  /* プリンターURLのトークンはキーと同じ扱いでオーナーのみ表示する
     （セキュリティ点検：以前は権限なしスタッフでも取得でき、印刷ジョブの
     取得・完了偽装ができた）。スタッフには有効状態と待機件数だけ返す */
  const ownerView = !actor || actor.role === 'owner';
  const roles = {};
  for (const role of CLOUDPRNT_ROLES) {
    const cfg = db.settings.cloudPrnt[role];
    roles[role] = {
      enabled: !!cfg.enabled,
      token: ownerView ? (cfg.token || '') : '',
      tokenSet: !!cfg.token,
      urlPath: ownerView && cfg.token ? `/cloudprnt/${role}/${cfg.token}` : '',
      lastPollAt: cfg.lastPollAt || null,
      mac: ownerView ? (cfg.mac || '') : '', model: cfg.model || '', statusCode: cfg.statusCode || '',
      pending: db.printJobs.filter((j) => j.role === role && (j.status === 'queued' || j.status === 'sent')).length,
    };
  }
  const jobs = [...db.printJobs].sort((a, b) => b.seq - a.seq).slice(0, 50).map(publicPrintJob);
  return { roles, jobs, drawerKickOnCashBuyback: db.settings.cloudPrnt.drawerKickOnCashBuyback !== false };
}
route('GET', '/api/admin/cloudprnt', async (req, res) => {
  if (!needAdmin(req, res)) return;
  send(res, 200, { ok: true, ...cloudPrntAdminState(req.adminActor) });
});
route('PUT', '/api/admin/cloudprnt', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  const b = await readBody(req);
  if (typeof b.drawerKickOnCashBuyback === 'boolean') db.settings.cloudPrnt.drawerKickOnCashBuyback = b.drawerKickOnCashBuyback;
  if (b.role === undefined && typeof b.drawerKickOnCashBuyback === 'boolean') { saveDB(); return send(res, 200, { ok: true, ...cloudPrntAdminState() }); }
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
/* レジを開く（テスト／手動）：レシートプリンターに繋いだドロアへ駆動コマンドを送る */
route('POST', '/api/admin/cloudprnt/open-drawer', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  if (!db.settings.cloudPrnt.receipt.enabled) return send(res, 400, { ok: false, error: 'レシートプリンターが有効になっていません。先に有効化してください' });
  const job = enqueueDrawerKick('レジを開く（手動）');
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
/* 査定結果票をレシートプリンターへ送る（査定入力済み＝totalAmount がある申込のみ） */
route('POST', '/api/admin/cloudprnt/print-assessment-sheet', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  if (app.totalAmount == null || !(app.assessmentItems || []).length) return send(res, 400, { ok: false, error: '先に査定を入力してください' });
  const { buf, preview } = buildAssessmentSheetSlip(app);
  const job = enqueuePrintJob('receipt', 'assessment-sheet', `査定結果票 ${app.number}`, buf, preview);
  send(res, 200, { ok: true, job: publicPrintJob(job), queued: 1 });
});
/* 番号札をレシートプリンターへ送る（お客様用＋店用の2ジョブ。査定前・明細0件でも送れる） */
route('POST', '/api/admin/cloudprnt/print-number-ticket', async (req, res) => {
  if (!needAdmin(req, res)) return;
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  if (!app) return send(res, 404, { ok: false, error: '申込が見つかりません' });
  const jobs = ['お客様用', '店用'].map((label) => {
    const { buf, preview } = buildNumberTicketSlip(app, label);
    const daily = ticketBigNumber(app);
    return enqueuePrintJob('receipt', 'number-ticket', `番号札 ${daily ? daily + '番 ' : ''}${app.number}（${label}）`, buf, preview);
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
/* 販売バーコードラベル1枚分（ラベルプリンター用）：商品名・販売価格・バーコード・番号。
   価格未設定の下書きは「価格未設定」と印字する（買取価格は印字しない） */
function buildSalesLabel(line) {
  return buildStarPrnt([
    { align: 1 }, { bold: true },
    { lines: cpWrap(cpClean(line.labelName), 32) },
    { text: line.price != null ? cpYen(line.price) : '価格未設定', width: 32 },
    { bold: false },
    { barcode: line.barcode || '' },
    { text: line.barcode || '', width: 32 },
  ], 1);
}
/* 買い取った人ごとの販売バーコードラベルをラベルプリンターへ送る（§249）。
   選択した明細の数量分、1点1枚・最大200枚。送信成功時点で印刷済みに記録 */
route('POST', '/api/admin/cloudprnt/print-sales-labels', async (req, res) => {
  if (!needAdmin(req, res)) return;
  ensureCloudPrnt();
  if (!db.settings.cloudPrnt.label.enabled) return send(res, 400, { ok: false, error: 'ラベルプリンターが無効です。CloudPRNT設定で有効にしてください（送信失敗時は印刷済みに記録されません）' });
  const b = await readBody(req);
  const app = db.applications.find((a) => a.id === b.applicationId);
  const parsed = parseSalesLabelSelection(app, b.items);
  if (parsed.error) return send(res, app ? 400 : 404, { ok: false, error: parsed.error });
  const jobs = [];
  for (const o of parsed.selection) {
    for (let i = 0; i < o.qty; i++) {
      const { buf, preview } = buildSalesLabel(o.line);
      const job = enqueuePrintJob('label', 'sales-label', `販売ラベル ${o.line.labelName}`, buf, preview);
      if (job) jobs.push(job);
    }
  }
  if (jobs.length) {
    markSalesLabelsPrinted(app, parsed.selection);
    req.adminLogNote = '販売バーコードラベルをプリンターへ送信 ' + app.number + ' ' + jobs.length + '枚';
  }
  saveDB();
  send(res, 200, { ok: true, queued: jobs.length, requested: parsed.total, capped: false, jobs: jobs.map(publicPrintJob), application: salesLabelApplicationView(app) });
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
   種類別・カテゴリ別は返送分を除く査定明細（1枚分の査定額×枚数）の合計で、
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
        if (assessBuyQty(x) <= 0) continue; // 辞める分は買取していないため数えない
        const it = (a.items || [])[x.itemIndex] || {};
        kpi.copies += assessBuyQty(x);
        addBreakdown(kindMap, kindDef(it.kind || 'raw').label, assessBuyTotal(x), assessBuyQty(x));
        addBreakdown(categoryMap, it.category || '未分類', assessBuyTotal(x), assessBuyQty(x));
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
/* /shop-admin 用HTML：管理フラグとmanifest/アイコン/themeを静的HTMLの時点で管理用に差し替える（§79）。
   iOSのホーム画面追加はJSで差し替える前の通常manifest（start_url=/）を読むことがあり、
   その場合アイコンを押してもお客様画面が開いてしまうため、サーバー配信時点で確定させる */
function adminIndexBody(body) {
  return Buffer.from(body.toString('utf8')
    .replace('window.__SHOP_ADMIN__=false', 'window.__SHOP_ADMIN__=true')
    .replace('href="/icon-512.png?v=270"', 'href="/shop-admin/icon-512.png?v=270"')
    .replace('href="/apple-touch-icon.png?v=270"', 'href="/shop-admin/apple-touch-icon.png?v=270"')
    .replace('href="/manifest.json?v=270"', 'href="/shop-admin/manifest.webmanifest?v=270"')
    .replace('content="トレカ買取" id="appleTitleMeta"', 'content="トレカ買取管理" id="appleTitleMeta"')
    .replace('<title>トレカ買取</title>', '<title>トレカ買取管理</title>')
    .replace('<meta name="theme-color" content="#c8102e">', '<meta name="theme-color" content="#222222">'), 'utf8');
}
function getIndex() {
  const f = path.join(PUBLIC_DIR, 'index.html');
  const st = fs.statSync(f);
  if (indexCache && indexCache.mtimeMs === st.mtimeMs && indexCache.size === st.size) return indexCache;
  const body = fs.readFileSync(f);
  const adminBody = adminIndexBody(body);
  indexCache = {
    mtimeMs: st.mtimeMs, size: st.size, body, adminBody,
    gzip: zlib.gzipSync(body, { level: 9 }),
    adminGzip: zlib.gzipSync(adminBody, { level: 9 }),
    etag: weakEtag(st.size, st.mtimeMs),
    adminEtag: weakEtag(adminBody.length, st.mtimeMs).replace(/"$/, '-admin"'),
  };
  return indexCache;
}
function serveIndex(req, res, admin) {
  const idx = getIndex();
  const etag = admin ? idx.adminEtag : idx.etag;
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  };
  if (ifNoneMatch(req, etag)) { res.writeHead(304, headers); res.end(); return; }
  const gz = acceptsGzip(req);
  const out = gz ? (admin ? idx.adminGzip : idx.gzip) : (admin ? idx.adminBody : idx.body);
  if (gz) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = out.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : out);
}

/* HOME-ICON-START ホーム画面アイコン（favicon / apple-touch-icon / manifest）。
   iPhoneの「ホーム画面に追加」は追加した時点の apple-touch-icon を読むため、
   head の静的リンク先（/apple-touch-icon.png 等）で店舗ロゴを配信する。
   正方形版（shopIconSquare、管理画面アップロード時に白背景512×512で生成）を優先し、
   無ければ元のロゴ、それも無ければ組み込みの青いKRX TCG買取ロゴ（白背景正方形、管理用は下部に「管理」帯）を返す。
   URLは固定で中身が変わるため no-cache＋ETag（immutableにしない）。 */
const HOME_ICON_FALLBACK_PNG = Buffer.from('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MLfNo2Ox0XQ3ph+JeRCQor9M25pah6lXigbYQwls6BvTq4SNPXjgxmu5C2OYHhm6HfWaQ731V6tMCugwhx3eWD8sREtnBM1r0HsLT1IWHkwAAgmAEQIFEFiL0Jma84mW4lY9Wr9qzNQMpBnEP0cAY5o4kAAB7Y6wWvnXCCA3sP4cAdBPEgD6NG2Ni8da1JeoTTva4fXwU8EImz5TwbCxG9oO/bkDYEih2jhiPGwDG0ZwmbwB1TEJrjIOOMETTCqBRajGNKE0NsBUeKtlBz0CRIDGMxbZK/GQE2gAQ2gOm5pDvfOFwTnG2FhHT0BTtxrBIoSYuvhNi54YJm6YC82xabQKGBFuKHcEMXmkFJUa4hJa8SdGWpYUZPmg1WmqUjuuxc5YgKPejfZHxRoJgLGZADB5FEwATMyNvoEEID8iwA9bTUwEUEzWnyKAWt/0UwTAwQQg2HjEjppxNY0l/f+NAMZqXd/LN6SHg2vm5OvEE2pJlaEhApzQaWjp0g8mwz+Yo6KGjMV4e6J3YuuFJ8b+L6KXu6smOCGGCiR15JdpkAaIa2vhUK3AMaBXReLCCQkAFqkyYOFnCIC1PRDW1Jmm5YJFElRLd2yvkZEAgUOXjyMA1jfdf4MAxEgArLO6bQLwcrE2CaBrR6xNBSdwygsx+3wwaWEoYjSfPgAbMYKzh9hkVKrFlXp/Kjb0uxqDkSrxNKMuKAqFg3IJxpk6SC/Dd5tnTMfIE+MGgUHTw0naw3WGB4RS4ZRkYu6UlPZ6dwJoIskm2cShMaa5obBdDIzCUnUQBtNgTRk0DCt79M4l8HmOGcejFGrBJiVCjk0nB7XgYX2rMXoHJKCyzredSNtFoSiQAIQY8z7G2JGRAKTXKTpIqBaxHmoOGtKk16FpDgMhZi37kwQAGaIfEgBjcOI3bCEzdPDE44AAKIgASo7YEF+EBqzEqDaOjMFKL5WhFUlppjZqZWMdp97GQgw9cPoeb2jKwdBu75I+OBszGPG1vHtAq8ksIYFulzFKoXopSrMCGEQBQsp6rJ+SP5FIHFOAqRaCaCYzNg5tJHplUTsjYpSlQmBVlzy+VytJUrYv4KEQ/QQMOGqfGL1PODNL/9zONCmXGYneOJw0AecImevc1NyGanxqdagmcwQYrxi6f2rRZzwht2AQYxk4luefwZnFRI+HwHjir7eG9RIwpEDpz3XHcmtZLG2R6asJBw0SAZkBY5+rrte1MmoXid7eXmI0saGJGDTd2p18qfS5gWxkhJgnt8HQtrFShH8bJ/FeUwGE8ukjQZHTH41xb3tSpIWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhcUv4/8DP8iSfJMRDzcAAAAASUVORK5CYII=', 'base64');
const HOME_ICON_PATHS = new Set(['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/favicon.ico', '/icon-192.png', '/icon-512.png']);
/* 管理画面用（#shop-admin からホーム画面に追加したとき用）：ロゴ＋「管理」帯の正方形版 */
const HOME_ICON_ADMIN_FALLBACK_PNG = Buffer.from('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', 'base64');
const HOME_ICON_ADMIN_PATHS = new Set(['/apple-touch-icon-admin.png', '/apple-touch-icon-admin-precomposed.png', '/favicon-admin.ico', '/icon-admin-192.png', '/icon-admin-512.png', '/shop-admin/apple-touch-icon.png', '/shop-admin/apple-touch-icon-precomposed.png', '/shop-admin/favicon.ico', '/shop-admin/icon-192.png', '/shop-admin/icon-512.png']);
function serveHomeIcon(req, res, admin) {
  /* §267 正方形版だけを返す。横長ロゴ(shopIcon)を返すとmanifestのsizesと実寸が違い、iOSがホーム画面追加に使えないことがある。正方形が無い店舗は組み込み正方形を返す */
  for (const key of (admin ? ['shopIconSquareAdmin', 'shopIconSquare', 'shopIcon'] : ['shopIconSquare', 'shopIcon'])) { /* §270 前と同じ店舗ロゴを返す（正方形版は管理画面で自動生成） */
    const url = db.settings && db.settings[key];
    if (typeof url !== 'string' || !url.startsWith('/uploads/')) continue;
    const file = path.join(UPLOAD_DIR, path.basename(url));
    let st = null;
    try { st = fs.statSync(file); } catch {}
    if (!st || !st.isFile()) continue;
    const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'image/png', 'Cache-Control': 'no-cache', ETag: etag };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
    return;
  }
  const fallback = admin ? HOME_ICON_ADMIN_FALLBACK_PNG : HOME_ICON_FALLBACK_PNG;
  const headers = { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache', 'Content-Length': fallback.length };
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : fallback);
}
function serveManifest(req, res, admin) {
  const baseName = (db.settings && db.settings.shopName && String(db.settings.shopName).trim()) || 'トレカ買取';
  const name = admin ? baseName + '管理' : baseName;
  const body = Buffer.from(JSON.stringify({
    /* §251 id/scopeも分ける。scopeが両方 '/' だとiOSが同じアプリとして扱い、
       お客様用のstart_urlで開いてしまうことがある */
    id: admin ? 'shop-admin' : 'shop', name, short_name: name,
    start_url: admin ? '/shop-admin/?home=admin' : '/', scope: admin ? '/shop-admin/' : '/', display: 'standalone',
    background_color: '#ffffff', theme_color: admin ? '#222222' : '#c8102e',
    icons: admin ? [
      { src: '/shop-admin/icon-512.png?v=270', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ] : [
      { src: '/icon-512.png?v=270', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  }), 'utf8');
  res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}
/* HOME-ICON-END */
const server = http.createServer(async (req, res) => {
  try {
    emailCaptureOrigin(req);
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && HOME_ICON_PATHS.has(pathname)) return serveHomeIcon(req, res, false);
    if ((req.method === 'GET' || req.method === 'HEAD') && HOME_ICON_ADMIN_PATHS.has(pathname)) return serveHomeIcon(req, res, true);
    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/manifest.json' || pathname === '/manifest.webmanifest')) return serveManifest(req, res, false);
    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/manifest-admin.json' || pathname === '/manifest-admin.webmanifest' || pathname === '/shop-admin/manifest.json' || pathname === '/shop-admin/manifest.webmanifest')) return serveManifest(req, res, true);
    /* 管理画面パス：iOSホーム画面アイコンは #shop-admin を落とすため /shop-admin でも開ける */
    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/shop-admin' || pathname === '/shop-admin/')) return serveIndex(req, res, true);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) { const params = {}; r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
        /* メンテナンス停止中（§162）：書き込みはオーナーの管理操作だけ通す。
           スタッフの管理APIは閲覧も含め止める。初回設定（パスワード未設定）は通す */
        if (maintenanceState().enabled && pathname.startsWith('/api/')) {
          const mActor = adminActorOf(req);
          const ownerOk = mActor && mActor.role === 'owner';
          const loginOk = pathname === '/api/admin/login' || pathname === '/api/admin/state'
            || (pathname === '/api/admin/setup' && !db.settings.adminPassHash);
          if (!ownerOk && !loginOk && (req.method !== 'GET' || (mActor && mActor.role === 'staff' && pathname.startsWith('/api/admin/')))) {
            if (mActor) logAdminOperation(mActor, req.method, pathname, 503, 'メンテナンス停止中のため拒否');
            return send(res, 503, { ok: false, maintenance: true, error: maintenanceState().message });
          }
        }
        if (pathname.startsWith('/api/admin/') && pathname !== '/api/admin/login' && pathname !== '/api/admin/setup' && pathname !== '/api/admin/state') {
          const actor = adminActorOf(req);
          if (actor && actor.role === 'staff' && staffForbidden(req.method, pathname, actor)) {
            logAdminOperation(actor, req.method, pathname, 403, 'スタッフ権限外のため拒否');
            return send(res, 403, { ok: false, error: 'この操作はあなたの権限ではできません（オーナーに確認してください）' });
          }
          if (actor && req.method !== 'GET') res.on('finish', () => logAdminOperation(actor, req.method, pathname, res.statusCode, req.adminLogNote || ''));
        }
        await r.handler(req, res, params); return; }
    }
    /* §170 バグ点検：存在しないAPIにSPAのHTMLを200で返すと、画面側が
       成功したように見えて無反応になる。APIはJSONの404で返す */
    if (pathname.startsWith('/api/')) return send(res, 404, { ok: false, error: 'この操作は見つかりませんでした（画面を再読み込みしてください）' });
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
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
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
    if ((f === PUBLIC_DIR || f.startsWith(PUBLIC_DIR + path.sep)) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      if (rel === 'index.html') { serveIndex(req, res); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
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
