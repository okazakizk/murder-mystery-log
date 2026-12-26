#!/usr/bin/env node
// double-check: 他AIによるダブルチェック（実装・デザイン レビュー）
// Node.js標準機能のみ。依存ゼロ。
//
// 使い方:
//   node review.js --git <repo-path> [--range <rev>]   git diff をレビュー
//   node review.js --diff <file>                        差分ファイルをレビュー
//   node review.js --files file1,file2                  ファイル内容をレビュー
// オプション:
//   --local            Ollama（ローカルLLM）を使う。成人向けに触れる場合はこれ
//   --model <name>     モデル名（明示時はそのモデル単独。既定: Groqは複数モデルへ分散 / Ollama=qwen3:8b）
//   --rules <file>     プロジェクト固有ルール（Markdown）を追加注入
//   --test-summary <file> テスト実行結果の要約ファイルを証拠として添付（任意）
//   --no-cache         差分キャッシュを使わない
//   --cache-dir <dir>  キャッシュ保存先（既定 .double-check-cache/、gitignore前提）
//   --force            秘密情報・成人向け警告が出ても送信する
//   --dry-run          APIを呼ばず、送信予定プロンプトを表示して終了
//
// 効率化（第1段階）:
//   - 証拠添付: 差分範囲から定義・export・importの実在表を機械抽出して添付し、
//     「定義が見えない」系の誤検出を防ぐ。抽出できないものは未確認と明記する
//   - 注入選択: スキルをタグで選び関係分だけ注入。判定不能時は全部入れる
//   - 差分キャッシュ: 分割差分＋注入＋証拠＋モデルのハッシュで前回結果を再利用。
//     --local（成人向け経路）と素材・秘密情報ガード該当時はキャッシュしない
//
// 環境変数:
//   GROQ_API_KEY       Groq APIキー（.env ファイルからも読む）
//   GROQ_REVIEW_MODELS Groq分散先モデル（カンマ区切り、先頭が主モデル。
//                      既定: openai/gpt-oss-120b,openai/gpt-oss-20b）
//   OLLAMA_URL         Ollama のURL（既定 http://127.0.0.1:11434）

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const CHUNK_LIMIT = 60000; // ローカル（Ollama）時の1回あたりの差分文字数の目安
// Groq無料枠のTPM上限は8,000トークン/分。1リクエストの推定入力を
// 6,500トークン以下に抑え、出力と見積もり誤差の余裕を残す。
// 連続リクエストは分間合計も上限内に収まるよう間隔を空ける。
const GROQ_TPM_LIMIT = 8000;
const GROQ_REQUEST_TOKEN_BUDGET = GROQ_TPM_LIMIT - 1500;
const GROQ_PACING_TOKEN_BUDGET = GROQ_TPM_LIMIT - 500;

// --- Groq内モデル分散 ---
// Groq無料枠はモデルごとに別枠（2026-12-25コンソール実測: 主副とも
// 10RPM / 100RPD / 8K TPM / 200K TPD、キャッシュ入力も日次上限に数える）。
// 全分割を120bへ送ると大きい差分1回で日次上限に当たるため（-65 #22、
// 26分割で429待機が数十分〜数時間）、分割を複数モデルへ振り分ける。
// 既定に入れるのはAPIで実際に呼べることを確認できたモデルだけにする。
// コンソールの上限一覧に載っていてもAPIで404になるモデルがある
// （qwen/qwen3.6-27b、2026-12-26 #23で全体停止。台帳F-20261226-01）。
// 既定の2モデルは実CIで動作確認済み（120b: マダミス#2、20b: image-gen#23）。
const GROQ_DAILY_TOKEN_LIMIT = 200000;
// 主モデル（120b）の1レビューあたり想定消費の上限。日次上限の半分に
// 抑え、同日の別レビューやチャットボット等の共用消費と、推定誤差
// （キャッシュ入力が実消費に数えられる分）の余裕を残す。
const GROQ_PRIMARY_DAILY_BUDGET = Math.floor(GROQ_DAILY_TOKEN_LIMIT / 2);
const DEFAULT_GROQ_REVIEW_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
];

// そのモデル自体が使えないエラーか（404 model_not_found 等）。
// 認証エラー（401）や通常の400はモデルを変えても直らないため含めない。
// 判定できたら別モデルへ切り替え、その実行中は再試行しない。
function isModelUnavailableError(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.status === 404) return true;
  const code = String(e.code || '');
  if (code === 'model_not_found' || code === 'model_not_available') return true;
  const message = String(e.message || '');
  return /model_not_found|model_not_available/.test(message)
    || /model[^\n]{0,80}(does not exist|not found|do not have access|not available)/i.test(message)
    || /do not have access to (it|the model)/i.test(message);
}

// 一時的な不調か（空応答・5xx・ネットワークエラー）。モデルを変えれば
// 通る可能性が高いため、別モデルへ切り替えて全体を止めない
// （2026-12-26 #24: 空応答で4分割中3分割完了後に全体停止。台帳F-20261226-02）。
// 401等の認証エラー・400の恒常的エラー・429・413は含めない
// （それぞれ原因が別で、既存の扱いを壊さないため）。
function isTransientApiError(e) {
  if (!e || typeof e !== 'object') return false;
  const code = String(e.code || '');
  if (code === 'empty_response' || code === 'network_error') return true;
  if (Number.isFinite(e.status) && e.status >= 500 && e.status <= 599) return true;
  const message = String(e.message || '');
  return /空の応答/.test(message)
    || /接続に失敗|ネットワークを確認|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(message);
}

// GROQ_REVIEW_MODELS（カンマ区切り、先頭が主モデル）を解釈する。
// 空・重複・空白は落とし、使えるものが無ければ空配列を返す。
function parseGroqReviewModels(value) {
  const models = [];
  for (const part of String(value || '').split(',')) {
    const name = part.trim();
    if (name && !models.includes(name)) models.push(name);
  }
  return models;
}

// 使うモデル群を決める。--local は従来どおり単一モデルで分散しない
// （成人向け差分をローカルに閉じる仕様は不変）。--model 明示時も
// 指定モデル単独で実行し、勝手に分散しない。
function resolveReviewModels(args, env = process.env) {
  if (args.local) return [args.model || 'qwen3:8b'];
  if (args.model) return [args.model];
  const fromEnv = parseGroqReviewModels(env && env.GROQ_REVIEW_MODELS);
  return fromEnv.length ? fromEnv : [...DEFAULT_GROQ_REVIEW_MODELS];
}

// 分割に含まれるファイルパスを取り出す（判定は決定的に行う）。
function chunkFilePaths(chunk) {
  const files = [];
  for (const line of String(chunk).split(/\r?\n/)) {
    const gitHeader = line.match(/^diff --git a\/.+? b\/(.+)$/);
    if (gitHeader) { files.push(gitHeader[1].trim()); continue; }
    const plusHeader = line.match(/^\+\+\+ b\/(.+)$/);
    if (plusHeader && plusHeader[1].trim() !== '/dev/null') files.push(plusHeader[1].trim());
  }
  return [...new Set(files)];
}

// テスト・ドキュメント中心のファイルか。副モデル（精度は主より落ちる）へ
// 回してよいのは、壊れても実害の小さいこの範囲だけにする。
function isSecondaryFile(file) {
  const normalized = String(file || '').replace(/\\/g, '/');
  if (/(^|\/)(test|tests|__tests__|e2e|docs|doc)(\/|$)/i.test(normalized)) return true;
  if (/\.(test|spec)\.[a-z]+$/i.test(normalized)) return true;
  if (/(^|\/)(README|UPDATE-NOTES|CHANGELOG|LICENSE)[^/]*$/i.test(normalized)) return true;
  if (/\.(md|markdown|txt|rst)$/i.test(normalized)) return true;
  return false;
}

// 分割の種別。ファイルが取れない分割（細分化の後半等）や、本体コードを
// 1つでも含む分割は 'core' として主モデル優先にする（安全側）。
function classifyChunk(chunk) {
  const files = chunkFilePaths(chunk);
  if (!files.length) return 'core';
  return files.every(isSecondaryFile) ? 'secondary' : 'core';
}

// 分割ごとのモデル割当を決める。
// - テスト・ドキュメント分割: 副モデルへ（推定トークンが最も少ない副から）
// - 本体コード分割: 主モデル優先。ただし主の想定消費が
//   GROQ_PRIMARY_DAILY_BUDGET を超える分は副モデルへ逃がす
// estimateChunkTokens は分割ごとの推定入力トークンを返す関数。
function assignChunkModels(chunks, models, estimateChunkTokens) {
  const modelList = [...new Set((models || []).filter(Boolean))];
  const primary = modelList[0];
  const secondaries = modelList.slice(1);
  const loads = new Map(modelList.map((m) => [m, 0]));
  const leastLoaded = (candidates) => candidates.reduce(
    (best, m) => (loads.get(m) < loads.get(best) ? m : best), candidates[0]);
  return chunks.map((chunk) => {
    const kind = classifyChunk(chunk);
    const estimatedTokens = Math.max(0, Math.floor(Number(estimateChunkTokens(chunk)) || 0));
    let model = primary;
    if (secondaries.length && kind === 'secondary') {
      model = leastLoaded(secondaries);
    } else if (secondaries.length && loads.get(primary) > 0
      && loads.get(primary) + estimatedTokens > GROQ_PRIMARY_DAILY_BUDGET) {
      model = leastLoaded(secondaries);
    }
    loads.set(model, loads.get(model) + estimatedTokens);
    return { model, kind, estimatedTokens };
  });
}

// {モデル名: 分割数} を「モデル名: n分割 / ...」の表示にする。
function summarizeModelUsage(usage) {
  const entries = Object.entries(usage || {}).filter(([, n]) => n > 0);
  if (!entries.length) return 'なし';
  return entries.map(([model, n]) => `${model}: ${n}分割`).join(' / ');
}

function countAssignments(assignments) {
  const counts = {};
  for (const a of assignments || []) {
    if (a && a.model) counts[a.model] = (counts[a.model] || 0) + 1;
  }
  return counts;
}

function parseArgs(argv) {
  const args = { local: false, force: false, dryRun: false, noCache: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} の値がありません`);
      return argv[++i];
    };
    if (a === '--git') args.git = next();
    else if (a === '--range') args.range = next();
    else if (a === '--diff') args.diff = next();
    else if (a === '--files') args.files = next();
    else if (a === '--model') args.model = next();
    else if (a === '--rules') args.rules = next();
    else if (a === '--test-summary') args.testSummary = next();
    else if (a === '--cache-dir') args.cacheDir = next();
    else if (a === '--no-cache') args.noCache = true;
    else if (a === '--local') args.local = true;
    else if (a === '--force') args.force = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else fail(`不明なオプション: ${a}（--help で使い方を表示）`);
  }
  return args;
}

function printHelp() {
  console.log([
    '使い方:',
    '  node review.js --git <repo-path> [--range <rev>]',
    '  node review.js --diff <file>',
    '  node review.js --files file1,file2',
    'オプション: --local / --model <name> / --rules <file> / --test-summary <file> / --no-cache / --cache-dir <dir> / --force / --dry-run',
  ].join('\n'));
}

function fail(message) {
  console.error(`エラー: ${message}`);
  process.exit(1);
}

// .env を読む（環境変数が優先）。値は表示しない。
function loadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

function collectDiff(args) {
  if (args.git) {
    const gitArgs = ['-C', args.git, 'diff'];
    if (args.range) gitArgs.push(args.range);
    else gitArgs.push('HEAD');
    try {
      return execFileSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (e) {
      fail(`git diff に失敗しました（${args.git}）。リポジトリのパスと範囲を確認してください: ${e.message}`);
    }
  }
  if (args.diff) {
    if (!fs.existsSync(args.diff)) fail(`差分ファイルが見つかりません: ${args.diff}`);
    return fs.readFileSync(args.diff, 'utf8');
  }
  if (args.files) {
    const parts = [];
    for (const file of args.files.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!fs.existsSync(file)) fail(`ファイルが見つかりません: ${file}`);
      parts.push(`diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n` +
        fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => '+' + l).join('\n'));
    }
    return parts.join('\n');
  }
  fail('入力が指定されていません。--git / --diff / --files のいずれかを指定してください（--help で使い方を表示）');
}

// --- ガード ---
const SECRET_PATTERNS = [
  { name: 'Groq APIキーらしき文字列', re: /gsk_[A-Za-z0-9]{20,}/g },
  { name: 'APIキーらしき文字列', re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { name: 'Bearerトークン', re: /Bearer\s+[A-Za-z0-9._-]{16,}/g },
  { name: '秘密鍵', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  // .env形式（行頭の大文字環境変数名への代入）だけを対象にする。
  // 小文字の変数名への代入（const secret = ... 等）は通常コードであり対象外。
  { name: '.env の実値らしき行', re: /^[+-]\s*(export\s+)?(const\s+|let\s+|var\s+)?[A-Z][A-Z0-9_]*(API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*['"]?\S{8,}/gm },
  { name: 'wrangler.toml の実値らしき行', re: /^[+-].*(account_id|namespace_id|id)\s*=\s*"[0-9a-f]{16,}"/gim },
];
// 既知のテスト用ダミー（連番の偽文字列で実値ではない）だけは対象外にする。
// -48でガード回帰テストのフィクスチャとして差分に現れ、削除行として
// 再び差分に現れるため。完全一致のみで、1文字でも違うキーらしき文字列は
// 従来どおり検出する。ソース上にパターンそのものを書かないよう分割する。
const KNOWN_TEST_DUMMY = ['gsk', '_1234', '567890', 'abcdefghij'].join('');
// 成人向けガード: 目的は「成人向け素材（文章・絵・キャプション等の実データ）を
// クラウドへ送らない」こと。コード内の識別子・UI文言・設定キー・説明文にある
// adult/nsfw/成人向け 等の語そのものでは止めない（画像生成アプリの通常の差分が
// 毎回止まってしまうため）。素材らしい内容・区別できない内容は安全側で止める。
const ADULT_LABEL_WORDS = /(adult|nsfw|成人向け|18禁|r-?18)/i;
// 素材の本文・キャプション・プロンプト実データに現れる露骨な語。
// コードのタグ辞書やモザイク検出クラス名に現れた場合も安全側で止め、
// その差分は --local（Ollama）でレビューする。
const EXPLICIT_TERMS = /\b(nude|naked|topless|breasts?|nipples?|genitalia|penis|vagina|pussy|cock|cum|orgasm|masturbat\w*|intercourse|fellatio|cunnilingus|paizuri|ahegao|bukkake|creampie|hentai|porn\w*|erotic)\b|全裸|乳首|乳房|性器|陰茎|膣|射精|オナニー|自慰|性交|フェラ|クンニ|パイズリ|アヘ顔|中出し|ぶっかけ|喘ぎ|エロ/i;
// 実データが置かれる場所。ここへのテキスト系ファイルの変更は素材として扱う。
const DATA_PATH = /(^|\/)(data|dataset|datasets|caption|captions|output|outputs)(\/|$)/i;
const DATA_EXT = /\.(txt|md|json|jsonl|csv|ya?ml)$/i;
// 画像・モデル等のバイナリ変更は素材（絵）の可能性があるため止める。
const BINARY_EXT = /\.(png|jpe?g|webp|gif|bmp|mp4|mov|safetensors|ckpt|pt|pth|bin|onnx)$/i;
const BASE64_BLOB = /[A-Za-z0-9+/]{240,}={0,2}/;
// ガード自身の定義・回帰テストのフィクスチャだけは対象外にする（狭い例外）。
// それ以外のファイルに露骨な語があれば止める。
function isGuardOwnLine(file, line) {
  const base = path.posix.basename(file || '');
  if (base === 'review-guard.test.js') return true;
  return base === 'review.js' && /(EXPLICIT_TERMS|ADULT_LABEL_WORDS|DATA_PATH|DATA_EXT|BINARY_EXT|BASE64_BLOB|SECRET_PATTERNS|isGuardOwnLine|classifyMaterial)/.test(line);
}

// 差分から成人向け素材らしい箇所を探す。戻り値は {file, category} の一覧で、
// 素材そのもの（行の内容）は含めない（ログへ素材を出さないため）。
function classifyMaterial(diff) {
  const hits = [];
  const seen = new Set();
  const add = (file, category) => {
    const key = `${file}\n${category}`;
    if (!seen.has(key)) { seen.add(key); hits.push({ file: file || '(不明なファイル)', category }); }
  };
  let file = '';
  for (const rawLine of String(diff).split(/\r?\n/)) {
    const gitHeader = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHeader) {
      file = gitHeader[2];
      if (BINARY_EXT.test(file)) add(file, '画像・モデル等のバイナリファイルの変更');
      continue;
    }
    const plusHeader = rawLine.match(/^\+\+\+ b\/(.+)$/);
    if (plusHeader) { file = plusHeader[1]; continue; }
    if (/^Binary files .* differ$/.test(rawLine)) { add(file, 'バイナリファイルの変更'); continue; }
    // 追加・削除行だけを見る（文脈行・ヘッダは対象外。削除行も送信されるため対象）
    if (!/^[+-]/.test(rawLine) || /^(---|\+\+\+)/.test(rawLine)) continue;
    const line = rawLine.slice(1);
    if (isGuardOwnLine(file, line)) continue;
    if (DATA_PATH.test(file) && DATA_EXT.test(file) && line.trim()) {
      add(file, '実データ置き場（data/dataset/caption/output等）のテキスト変更');
      continue;
    }
    if (BASE64_BLOB.test(line)) { add(file, '長いBase64らしき塊（画像等の埋め込みの可能性）'); continue; }
    if (EXPLICIT_TERMS.test(line)) { add(file, '露骨な語を含む行（素材の本文・キャプション・プロンプトの可能性）'); continue; }
    if (ADULT_LABEL_WORDS.test(line)) {
      // ラベル語だけなら識別子・UI文言・説明として通す。ただし素材らしい形は止める。
      const commaCount = (line.match(/,/g) || []).length;
      if (commaCount >= 8) { add(file, 'タグ列挙らしい行に成人向けラベル（キャプション実データの可能性）'); continue; }
      if (/(caption|prompt|body|text|content|story)\w*\s*[:=]\s*['"`].{80,}/i.test(line)) {
        add(file, '本文・キャプション・プロンプトらしい長い文字列に成人向けラベル');
        continue;
      }
      if (line.length > 400) { add(file, '成人向けラベルを含む長い行（本文の可能性を区別できない）'); continue; }
    }
  }
  return hits;
}

function maskSecrets(text) {
  // 既知ダミーは伏せ字化してから走査する（.env実値らしい行の判定にも
  // 引っかからないよう短い置換にする）
  let masked = String(text).split(KNOWN_TEST_DUMMY).join('x');
  const hits = [];
  for (const { name, re } of SECRET_PATTERNS) {
    masked = masked.replace(re, (match) => {
      hits.push(name);
      return match.slice(0, 4) + '***（伏せ字）';
    });
  }
  return { masked, hits: [...new Set(hits)] };
}

function runGuardsDetailed(diff, args) {
  const { masked, hits } = maskSecrets(diff);
  // --local はローカルに閉じるため素材ガードは不要。秘密情報ガードは従来どおり。
  const materialHits = args.local ? [] : classifyMaterial(diff);
  if (hits.length > 0) {
    console.error(`警告: 秘密情報らしきものが差分に含まれています: ${hits.join('、')}`);
    console.error('該当箇所は伏せ字にしました。実値が含まれている場合は、送信前に差分から取り除いてください。');
  }
  if (materialHits.length > 0) {
    console.error('警告: 差分に成人向け素材らしい内容が含まれています（コードの識別子・UI文言だけでは止めていません）。');
    for (const hit of materialHits) console.error(`  - ${hit.file}: ${hit.category}`);
    console.error('成人向け素材に触れるレビューは --local（Ollama）でローカルに閉じてください。');
  }
  if ((hits.length > 0 || materialHits.length > 0) && !args.force) {
    console.error('送信前に停止しました。内容を確認のうえ、問題なければ --force を付けて再実行してください。');
    process.exit(2);
  }
  return { masked, secretHits: hits, materialHits };
}

function runGuards(diff, args) {
  return runGuardsDetailed(diff, args).masked;
}

// キャッシュ可否。成人向け経路（--local）、素材ガード該当、秘密情報
// ガード該当、--no-cache のいずれかならキャッシュに残さない。
// 成人向け差分のレビュー結果をディスクへ残さないための安全側判定。
function isCacheEnabled(args, guardInfo) {
  if (!args || args.local || args.noCache) return false;
  if (guardInfo && ((guardInfo.materialHits || []).length > 0
    || (guardInfo.secretHits || []).length > 0)) return false;
  return true;
}

// --- プロンプト組み立て ---
// トークン数の保守的な見積もり: CJK文字は1文字=1トークン、
// その他は3文字=1トークンとして数え、10%の余裕を足す。
// 実測（-49差分で要求12,946トークン）より安全側に倒すための概算で、
// 正確なトークナイザ計算ではない。413時は細分化して再試行する。
function estimateTokens(text) {
  const str = String(text || '');
  let cjk = 0;
  for (const ch of str) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
  }
  const other = str.length - cjk;
  return Math.ceil((cjk + other / 3) * 1.1);
}

// スキル全文を毎回注入すると、それだけでTPM上限を超える。
// レビューの姿勢（review-stance）だけ全文を入れ、他は見出しと
// 箇条書きの見出し行だけに圧縮する。差分に関係するスキルだけ選ぶ。
function compactSkillText(name, text) {
  if (name === 'review-stance.md') return text;
  const lines = [];
  let bulletCount = 0;
  let skipSection = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      // テストケースの型は共通項目と重複するため注入しない
      skipSection = name === 'failure-checklist.md' && line.includes('テストケースの型');
    }
    if (skipSection) continue;
    if (/^#{1,3}\s/.test(line)) lines.push(line);
    else if (/^- /.test(line)) {
      bulletCount += 1;
      if (name !== 'failure-checklist.md' && bulletCount > 14) continue;
      // 箇条書きは見出し部分（コロンや括弧の前）だけ残す
      const head = line.split(/[:：(（]/)[0].trim();
      lines.push(head.length > 2 ? head : line.trim());
    }
  }
  return lines.join('\n');
}

// --- 注入選択 ---
// スキルごとのタグ。差分のファイル種類・リスク経路からタグを判定し、
// 関係するスキルだけ注入する。判定できない場合（ファイルが取れない、
// 未知の拡張子だけ等）は安全側で全スキルを入れる（従来動作）。
const SKILL_TAGS = {
  'review-stance.md': ['always'],
  'failure-checklist.md': ['code', 'test', 'risk-path'],
  'defect-verification.md': ['code', 'test', 'risk-path'],
  'knowledge-sharing.md': ['knowledge', 'process'],
  'design-review.md': ['ui'],
  'usability-rules.md': ['ui'],
  'mobile-webkit-test.md': ['ui', 'mobile'],
};
const ALL_SKILL_NAMES = Object.keys(SKILL_TAGS);
// 壊れると致命的な経路に触れる差分の兆候（保存・同期・合言葉・入口等）
const RISK_PATH_RE = /(localStorage|sessionStorage|indexedDB|passphrase|password|合言葉|同期|sync|保存|save|persist|auth|login|入口|entry|migration|backup|restore)/i;
const CODE_EXT_RE = /\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|php|sh|bat|ps1|ya?ml|toml|json)$/i;
const UI_PATH_RE = /(^|\/)(public|cloud|ui|components|pages|views)\/|\.(html|css|scss|tsx|jsx)$/i;
const DOC_EXT_RE = /\.(md|markdown|txt|rst)$/i;
const KNOWLEDGE_PATH_RE = /(^|\/)(knowledge|failures|templates)(\/|$)|change-brief|ledger|checklist|SKILL\.md$/i;

function diffTags(diff) {
  const files = chunkFilePaths(diff);
  const tags = new Set();
  if (!files.length) return { files, tags, unknown: true };
  let unknown = false;
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    if (isSecondaryFile(normalized) && /(^|\/)(test|tests|__tests__|e2e)(\/|$)|\.(test|spec)\.[a-z]+$/i.test(normalized)) tags.add('test');
    else if (DOC_EXT_RE.test(normalized) || /(^|\/)(README|UPDATE-NOTES|CHANGELOG|LICENSE)[^/]*$/i.test(normalized)) tags.add('docs');
    else if (CODE_EXT_RE.test(normalized)) tags.add('code');
    else if (/(^|\/)\.(gitignore|gitattributes|editorconfig|env\.example)$/i.test(normalized)) tags.add('code');
    else unknown = true;
    if (UI_PATH_RE.test(normalized)) { tags.add('ui'); tags.add('mobile'); }
    if (KNOWLEDGE_PATH_RE.test(normalized)) { tags.add('knowledge'); tags.add('process'); }
  }
  // リスク経路の語が差分本文にあれば、ドキュメントだけでも
  // 失敗チェックリスト等の観点を入れる（安全側）。
  if (RISK_PATH_RE.test(String(diff))) tags.add('risk-path');
  // 判定できたタグが何も無い（未知拡張子だけ）場合は判定不能とする
  if (!tags.size) unknown = true;
  return { files, tags, unknown };
}

// 注入するスキルを選ぶ。戻り値: {names, skipped, tags, fallback}
// fallback=true のときは全スキル（従来の常時注入相当＋UI系も含む）。
function selectSkillNames(diff) {
  const { tags, unknown } = diffTags(diff);
  if (unknown) {
    return { names: [...ALL_SKILL_NAMES], skipped: [], tags: [...tags], fallback: true };
  }
  const names = ALL_SKILL_NAMES.filter((name) =>
    SKILL_TAGS[name].some((t) => t === 'always' || tags.has(t)));
  const skipped = ALL_SKILL_NAMES.filter((n) => !names.includes(n));
  return { names, skipped, tags: [...tags], fallback: false };
}

function relevantSkillNames(diff) {
  return selectSkillNames(diff).names;
}

// baseDir配下（サブディレクトリ含む）かどうか。baseDir自体は配下に含めない。
// リンク作成不可環境でも判定自体を単体テストできるよう純粋関数にする。
function isPathInsideDirectory(baseDir, targetPath) {
  const relative = path.relative(baseDir, targetPath);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function loadSkillsWithReport(args, diff = '') {
  const skillsDir = path.resolve(args.skillsDir || path.join(ROOT, 'skills'));
  const parts = [];
  // ローカルは上限が緩いため全文・全スキル注入のまま（成人向け経路の
  // 精度を落とさない）。注入選択はGroq経路だけに適用する。
  const selection = args.local
    ? { names: null, skipped: [], tags: [], fallback: false }
    : selectSkillNames(diff);
  let selected = [];
  let skipped = [];
  let savedTokens = 0;
  if (fs.existsSync(skillsDir)) {
    if (!fs.statSync(skillsDir).isDirectory()) throw new Error(`スキルフォルダではありません: ${skillsDir}`);
    const realSkillsDir = fs.realpathSync(skillsDir);
    const available = new Set(fs.readdirSync(skillsDir).filter((n) => n.endsWith('.md')));
    const names = args.local
      ? [...available].sort()
      : selection.names.filter((n) => available.has(n));
    selected = names;
    skipped = args.local ? [] : selection.skipped.filter((n) => available.has(n));
    const readSkill = (name) => {
      // リンク先の実パスがフォルダ配下にある場合だけ読み込む。
      const filePath = fs.realpathSync(path.join(skillsDir, name));
      if (!isPathInsideDirectory(realSkillsDir, filePath)) {
        throw new Error(`スキルファイルがフォルダ外を指しています: ${name}`);
      }
      return fs.readFileSync(filePath, 'utf8');
    };
    for (const name of names) {
      const text = readSkill(name);
      parts.push(args.local ? text : compactSkillText(name, text));
    }
    // 削減量は従来動作（基本4スキル常時＋UI差分でUI系3スキル）との差で推定する。
    // 全スキルとの差で数えると、もともと入れていなかった分まで削減に見えるため。
    const previousNames = new Set([
      'review-stance.md', 'failure-checklist.md', 'defect-verification.md', 'knowledge-sharing.md',
      ...(selection.tags.includes('ui')
        ? ['design-review.md', 'usability-rules.md', 'mobile-webkit-test.md'] : []),
    ]);
    for (const name of skipped) {
      if (previousNames.has(name)) {
        savedTokens += estimateTokens(compactSkillText(name, readSkill(name)));
      }
    }
  }
  if (args.rules) {
    if (!fs.existsSync(args.rules)) fail(`ルールファイルが見つかりません: ${args.rules}`);
    const rules = fs.readFileSync(args.rules, 'utf8');
    const injected = !args.local && estimateTokens(rules) > 800
      ? compactSkillText('review-rules.md', rules)
      : rules;
    parts.push('# プロジェクト固有ルール\n\n' + injected);
  }
  return {
    text: parts.join('\n\n---\n\n'),
    selected,
    skipped,
    tags: selection.tags,
    fallback: selection.fallback,
    savedTokensPerChunk: savedTokens,
  };
}

function loadSkills(args, diff = '') {
  return loadSkillsWithReport(args, diff).text;
}

// 差分をファイル単位で分け、予算を超えるファイルは行単位で分ける。
// 分割しても全行がどこかのチャンクに入る（網羅性を落とさない）。
function splitDiffByBudget(diff, budgetTokens) {
  // 予算が極端に小さい場合も例外でレビューを止めず、最小予算で細分化する
  budgetTokens = Number.isFinite(budgetTokens) ? Math.max(50, Math.floor(budgetTokens)) : 50;
  const files = String(diff).split(/(?=^diff --git )/m).filter((x) => x.trim());
  const units = [];
  for (const file of files.length ? files : [String(diff)]) {
    if (estimateTokens(file) <= budgetTokens) { units.push(file); continue; }
    const lines = file.split('\n');
    const header = lines.slice(0, 4).join('\n') + '\n';
    let current = header;
    for (const line of lines.slice(4)) {
      const piece = line + '\n';
      if (estimateTokens(current + piece) > budgetTokens && current !== header) {
        units.push(current);
        current = header + piece;
      } else {
        current += piece;
      }
      // 1行自体が予算を超える場合は文字単位で割る
      while (estimateTokens(current) > budgetTokens) {
        const cut = Math.max(1, Math.floor(current.length * budgetTokens / estimateTokens(current)));
        units.push(current.slice(0, cut));
        current = header + current.slice(cut);
      }
    }
    if (current.trim() && current !== header) units.push(current);
  }
  const chunks = [];
  let current = '';
  for (const unit of units) {
    if (current && estimateTokens(current + unit) > budgetTokens) {
      chunks.push(current);
      current = unit;
    } else {
      current += unit;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [String(diff)];
}

// 注入を最小化しても落としてはいけない安全・品質ルール（単体配布のため定数で保持）。
const ESSENTIAL_REVIEW_RULES = [
  '# レビュー姿勢（最小注入）',
  '- 秘密情報（APIキー、合言葉、実値入り設定）の混入と、ログ・外部URL等への漏洩経路を指摘する。',
  '- 成人向け素材（文章・絵・キャプション等の実データ）のクラウド送信や、ローカルで閉じる前提を崩す変更を指摘する。',
  '- 破壊的操作、規約抵触、プライバシー問題、勝手な外部連携・自動送信・出所不明の依存取り込みを指摘する。',
  '- 既存機能のデグレ、入口・同期・合言葉・保存など致命的経路の破壊、実行時にだけ落ちる不具合を根拠付きで指摘する。',
  '- 指摘は致命的／要修正／提案に分け、該当箇所と理由を示す。問題が無ければ「問題なし」とする。',
].join('\n');

// システム注入だけで予算を圧迫する場合は、姿勢スキルも含めて要約し直す。
// それでも差分用の予算が残らなければ、送信前に理由付きで止める
// （下限で無理に分割して上限超過リクエストを作らない）。
function prepareGroqReview(system, diff, reserveTokens = 120) {
  // reserveTokens: ユーザープロンプト側（指示文＋証拠添付）の予約分。
  // 証拠が増えた分だけ差分予算を削り、リクエスト上限を超えないようにする。
  const reserve = Math.max(120, Math.floor(Number(reserveTokens) || 120));
  let preparedSystem = system;
  let diffBudget = GROQ_REQUEST_TOKEN_BUDGET - estimateTokens(preparedSystem) - reserve;
  if (diffBudget < 300) {
    // 要約で重要ルールが落ちないよう、最小ルールを先頭に残して要約を足す
    const compacted = compactSkillText('compact-all.md', preparedSystem);
    preparedSystem = compacted ? `${ESSENTIAL_REVIEW_RULES}\n\n${compacted}` : ESSENTIAL_REVIEW_RULES;
    diffBudget = GROQ_REQUEST_TOKEN_BUDGET - estimateTokens(preparedSystem) - reserve;
  }
  if (diffBudget < 300) {
    // 注入を最小限へ落としてでもレビュー自体は実行する（無言で止めない）
    preparedSystem = ESSENTIAL_REVIEW_RULES;
    diffBudget = GROQ_REQUEST_TOKEN_BUDGET - estimateTokens(preparedSystem) - reserve;
  }
  return { system: preparedSystem, chunks: splitDiffByBudget(diff, diffBudget), diffBudget };
}

function splitDiff(diff) {
  if (diff.length <= CHUNK_LIMIT) return [diff];
  const files = diff.split(/(?=^diff --git )/m).filter((s) => s.trim());
  const chunks = [];
  let current = '';
  for (const file of files) {
    if (file.length > CHUNK_LIMIT) {
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < file.length; i += CHUNK_LIMIT) {
        chunks.push(file.slice(i, i + CHUNK_LIMIT));
      }
    } else if (current.length + file.length > CHUNK_LIMIT) {
      chunks.push(current);
      current = file;
    } else {
      current += file;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [diff];
}

// チャンクを半分に割る（413時の細分化再試行用）。行境界で割る。
function halveChunk(chunk) {
  const lines = String(chunk).split('\n');
  if (lines.length < 4) {
    const mid = Math.floor(chunk.length / 2);
    if (mid <= 0) return null;
    return [chunk.slice(0, mid), chunk.slice(mid)];
  }
  const mid = Math.floor(lines.length / 2);
  return [lines.slice(0, mid).join('\n'), lines.slice(mid).join('\n')];
}

// --- 証拠添付（静的抽出） ---
// 差分範囲（追加行＋文脈行）から定義・export・importを機械的に抽出し、
// 追加行で使われている識別子の実在表を作る。目的は「分割差分の中で
// 定義が見えない」ことによる未定義誤検出の防止。差分範囲で確認
// できないものは「未確認」と書き、実在するとも未定義とも断定しない。
// 削除行だけにある定義は実在扱いにしない（消えた定義を守らない）。
const EVIDENCE_CODE_EXT_RE = /\.(js|mjs|cjs|ts|tsx|jsx)$/i;
const EVIDENCE_MAX_IDENTIFIERS = 40;
const EVIDENCE_MAX_CHARS = 2000;
const JS_KEYWORDS = new Set(('if for while return const let var function new typeof await async delete void in of instanceof switch case catch throw else do yield class extends super this true false null undefined try finally break continue default import export from require module exports process console Math JSON Object Array String Number Boolean Promise Error Date RegExp Map Set WeakMap WeakSet Symbol parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent encodeURI decodeURI setTimeout setInterval clearTimeout clearInterval fetch URL URLSearchParams Buffer __dirname __filename globalThis window document localStorage sessionStorage navigator location history alert confirm prompt requestAnimationFrame getComputedStyle HTMLElement Element Node Event CustomEvent FormData Blob File FileReader Image Audio').split(' '));

// 文字列・コメントを落として識別子抽出のノイズを減らす（簡易処理）。
// テンプレートリテラル内の ${} も落とすため、そこだけの使用は拾えない
// （未確認側に倒れるだけで、実在の誤断定にはならない）。
function stripStringsAndComments(line) {
  return String(line)
    .replace(/\/\/.*$/, '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function addEvidenceName(map, name, file, kind) {
  if (!name || JS_KEYWORDS.has(name)) return;
  if (!map.has(name)) map.set(name, []);
  const entry = `${file}（${kind}）`;
  if (!map.get(name).includes(entry)) map.get(name).push(entry);
}

// 1行から定義・export・importを抽出して各Mapへ入れる。
function extractEvidenceFromLine(rawLine, file, evidence) {
  const line = stripStringsAndComments(rawLine);
  let m;
  if ((m = line.match(/\b(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/))) {
    addEvidenceName(evidence.defined, m[1], file, 'function定義');
    if (/^\s*export\b/.test(line)) addEvidenceName(evidence.exported, m[1], file, 'export');
  }
  if ((m = line.match(/\b(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/))) {
    addEvidenceName(evidence.defined, m[1], file, 'class定義');
    if (/^\s*export\b/.test(line)) addEvidenceName(evidence.exported, m[1], file, 'export');
  }
  if ((m = line.match(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/))) {
    // require代入はimport扱い、それ以外は定義扱い
    if (/=\s*require\s*\(/.test(line)) addEvidenceName(evidence.imported, m[1], file, 'require');
    else addEvidenceName(evidence.defined, m[1], file, '変数・関数定義');
    if (/^\s*export\b/.test(line)) addEvidenceName(evidence.exported, m[1], file, 'export');
  }
  // 分割代入: const { a, b: c } = require(...) / = something
  if ((m = line.match(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(require\s*\()?/))) {
    const target = m[2] ? evidence.imported : evidence.defined;
    const kind = m[2] ? 'require分割代入' : '分割代入定義';
    for (const part of m[1].split(',')) {
      const name = part.split(':').pop().trim().split('=')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) addEvidenceName(target, name, file, kind);
    }
  }
  if ((m = line.match(/\bexports\.([A-Za-z_$][\w$]*)\s*=/))) {
    addEvidenceName(evidence.exported, m[1], file, 'exports代入');
    addEvidenceName(evidence.defined, m[1], file, 'exports代入');
  }
  if ((m = line.match(/\bmodule\.exports\s*=\s*\{([^}]*)\}/))) {
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) {
        addEvidenceName(evidence.exported, name, file, 'module.exports');
        addEvidenceName(evidence.defined, name, file, 'module.exports');
      }
    }
  }
  if ((m = line.match(/^\s*export\s*\{([^}]*)\}/))) {
    for (const part of m[1].split(',')) {
      const name = part.split(/\s+as\s+/).pop().trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) addEvidenceName(evidence.exported, name, file, 'export');
    }
  }
  // import文（文字列は落としてあるので from の後ろは空でも形で判定）
  if ((m = line.match(/^\s*import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|from\b)/))) {
    addEvidenceName(evidence.imported, m[1], file, 'import');
  }
  if ((m = line.match(/^\s*import\s+(?:type\s+)?\{([^}]*)\}/))) {
    for (const part of m[1].split(',')) {
      const name = part.split(/\s+as\s+/).pop().trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) addEvidenceName(evidence.imported, name, file, 'import');
    }
  }
  if ((m = line.match(/^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)/))) {
    addEvidenceName(evidence.imported, m[1], file, 'import');
  }
  // オブジェクトメソッド・クラスメソッド: name(args) { （制御構文は除外）
  if ((m = line.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/))
    && !JS_KEYWORDS.has(m[1])) {
    addEvidenceName(evidence.defined, m[1], file, 'メソッド定義');
  }
  if ((m = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function\b|\()/))) {
    addEvidenceName(evidence.defined, m[1], file, 'プロパティ関数定義');
  }
  // 関数・メソッド・アロー関数の引数も定義として扱う
  const paramLists = [];
  if ((m = line.match(/\bfunction\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/))) paramLists.push(m[1]);
  if ((m = line.match(/\(([^()]*)\)\s*=>/))) paramLists.push(m[1]);
  if ((m = line.match(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/))) paramLists.push(m[1]);
  for (const params of paramLists) {
    for (const part of params.split(',')) {
      const name = part.trim().replace(/^\.\.\./, '').split('=')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) addEvidenceName(evidence.defined, name, file, '引数');
      // 分割代入引数 {a, b: c} / [a, b]
      for (const inner of part.matchAll(/[A-Za-z_$][\w$]*/g)) {
        if (/[{[]/.test(part)) addEvidenceName(evidence.defined, inner[0], file, '引数');
      }
    }
  }
}

// 差分全体から証拠（定義・export・import・追加行での使用識別子）を作る。
function buildEvidence(diff) {
  const evidence = {
    defined: new Map(), exported: new Map(), imported: new Map(),
    used: new Map(), // 識別子 -> 使われているファイル集合
    codeFiles: new Set(),
  };
  let file = '';
  for (const rawLine of String(diff).split(/\r?\n/)) {
    const gitHeader = rawLine.match(/^diff --git a\/.+? b\/(.+)$/);
    if (gitHeader) { file = gitHeader[1].trim(); continue; }
    const plusHeader = rawLine.match(/^\+\+\+ b\/(.+)$/);
    if (plusHeader) { file = plusHeader[1].trim(); continue; }
    if (!file || !EVIDENCE_CODE_EXT_RE.test(file)) continue;
    if (/^(---|\+\+\+|@@|diff |index |new file|deleted file|rename |similarity |Binary )/.test(rawLine)) continue;
    const isAdded = rawLine.startsWith('+');
    const isRemoved = rawLine.startsWith('-');
    const content = (isAdded || isRemoved || rawLine.startsWith(' ')) ? rawLine.slice(1) : rawLine;
    evidence.codeFiles.add(file);
    if (!isRemoved) extractEvidenceFromLine(content, file, evidence);
    if (isAdded) {
      const stripped = stripStringsAndComments(content);
      // 呼び出し・参照されている識別子（プロパティ名は除く）
      for (const match of stripped.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?!\s*:)/g)) {
        const name = match[1];
        if (name.length < 3 || JS_KEYWORDS.has(name)) continue;
        if (!evidence.used.has(name)) evidence.used.set(name, new Set());
        evidence.used.get(name).add(file);
      }
    }
  }
  return evidence;
}

function evidenceStatus(evidence, name) {
  const parts = [];
  if (evidence.defined.has(name)) parts.push(`定義確認: ${evidence.defined.get(name).slice(0, 2).join(', ')}`);
  if (evidence.imported.has(name)) parts.push(`import確認: ${evidence.imported.get(name).slice(0, 2).join(', ')}`);
  if (evidence.exported.has(name)) parts.push(`export確認: ${evidence.exported.get(name).slice(0, 2).join(', ')}`);
  return parts.length ? parts.join(' / ') : null;
}

// 分割（chunk）に現れる識別子だけの証拠表を作る。コードファイルが
// 無い分割では空文字を返し、トークンを消費しない。
// testSummary は任意のテスト結果要約（呼び出し側で伏せ字・上限済み）。
function formatEvidenceForChunk(chunk, evidence, testSummary = '') {
  const files = chunkFilePaths(chunk).filter((f) => EVIDENCE_CODE_EXT_RE.test(f));
  const lines = [];
  if (files.length && evidence && evidence.used.size) {
    const chunkText = String(chunk);
    const names = [...evidence.used.keys()]
      .filter((name) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(chunkText));
    // 確認できたものを先に（誤検出防止の主目的）、未確認は後ろに
    const confirmed = [];
    const unconfirmed = [];
    for (const name of names) {
      const status = evidenceStatus(evidence, name);
      if (status) confirmed.push(`- ${name}: ${status}`);
      else unconfirmed.push(name);
    }
    if (confirmed.length || unconfirmed.length) {
      lines.push('# 証拠（差分範囲から機械抽出）');
      lines.push('定義・import・export確認済みを未定義と指摘しない。「未確認」は差分外に存在する可能性があり、未定義と断定しない。');
      lines.push(...confirmed.slice(0, EVIDENCE_MAX_IDENTIFIERS));
      if (confirmed.length > EVIDENCE_MAX_IDENTIFIERS) {
        lines.push(`- （定義確認済み識別子は他に ${confirmed.length - EVIDENCE_MAX_IDENTIFIERS} 件、省略）`);
      }
      if (unconfirmed.length) {
        const shown = unconfirmed.slice(0, EVIDENCE_MAX_IDENTIFIERS);
        lines.push(`- 未確認（差分範囲では定義・importを確認できない）: ${shown.join(', ')}${unconfirmed.length > shown.length ? ` 他${unconfirmed.length - shown.length}件` : ''}`);
      }
    }
  }
  if (testSummary) {
    lines.push('# テスト実行結果（添付要約）');
    lines.push(testSummary);
  }
  let text = lines.join('\n');
  if (text.length > EVIDENCE_MAX_CHARS + (testSummary ? testSummary.length : 0)) {
    text = text.slice(0, EVIDENCE_MAX_CHARS + (testSummary ? testSummary.length : 0)) + '\n（証拠表は上限のため省略あり）';
  }
  return text;
}

// --test-summary ファイルを読む。秘密情報は伏せ字にし、長さに上限を付ける。
// ファイルが無ければ実行はせず空を返す（無理にテストを回さない）。
function loadTestSummary(args) {
  if (!args.testSummary) return '';
  if (!fs.existsSync(args.testSummary)) fail(`テスト要約ファイルが見つかりません: ${args.testSummary}`);
  const raw = fs.readFileSync(args.testSummary, 'utf8');
  const { masked } = maskSecrets(raw);
  const capped = masked.trim().slice(0, 1200);
  return capped ? capped + (masked.trim().length > 1200 ? '\n（要約は1200文字で省略）' : '') : '';
}

// --- 差分キャッシュ ---
// キー = 分割差分＋システム注入＋証拠＋モデル名のSHA-256。
// 保存するのはキーとレビュー結果（伏せ字済み）だけで、差分本文は残さない。
// 保存先は既定で review.js と同じ場所の .double-check-cache/（gitignore前提）。
// CIでは actions/cache でこのフォルダを持ち越す前提（雛形参照）。
const CACHE_VERSION = 1;
function cacheKeyFor({ chunk, system, evidenceText = '', model = '' }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([CACHE_VERSION, model || '', system || '', evidenceText || '', chunk || '']))
    .digest('hex');
}

function createReviewCache({ dir, enabled = true } = {}) {
  const cacheDir = dir || path.join(ROOT, '.double-check-cache');
  return {
    dir: cacheDir,
    enabled: Boolean(enabled),
    get(key) {
      if (!enabled || !/^[0-9a-f]{64}$/.test(key || '')) return null;
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(cacheDir, `${key}.json`), 'utf8'));
        if (entry && entry.version === CACHE_VERSION && Array.isArray(entry.results)
          && entry.results.length && entry.results.every((r) => typeof r === 'string')) {
          return entry.results;
        }
      } catch (_) { /* 無い・壊れている場合はミス扱い */ }
      return null;
    },
    set(key, results, model = '') {
      if (!enabled || !/^[0-9a-f]{64}$/.test(key || '')) return false;
      const list = (Array.isArray(results) ? results : [results])
        .filter((r) => typeof r === 'string' && r);
      if (!list.length) return false;
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        // 結果に秘密情報らしきものが引用されていても残らないよう伏せ字にする
        const safe = list.map((r) => maskSecrets(r).masked);
        fs.writeFileSync(path.join(cacheDir, `${key}.json`), JSON.stringify({
          version: CACHE_VERSION,
          model: model || '',
          createdAt: new Date().toISOString(),
          results: safe,
        }));
        return true;
      } catch (_) {
        return false; // キャッシュ書込失敗でレビューを止めない
      }
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 429再試行上限を正規化する。未指定・NaN・Infinity・文字列などの
// 不正値は既定2回にし、有限の数値は0以上の整数へ丸める。
// Infinityのまま比較すると無限再試行になるため、必ず有限値にする。
function normalizeRateLimitRetries(value) {
  if (value === undefined || value === null) return 2;
  const n = Number(value);
  if (!Number.isFinite(n)) return 2;
  return Math.max(0, Math.floor(n));
}

// TPM（分間トークン上限）ペーシング付きでチャンクを順にレビューする。
// ペーシングと429フォールバックはモデル別枠に合わせてモデルごとに管理する。
// 413（サイズ超過）の場合はチャンクを半分に割って再試行し、
// 全差分をレビューし切る。call / sleep / now はテストで差し替え可能。
// 429のRetry-Afterがこれを超えたら、ジョブ内で待ち続けずに打ち切る。
// 数十分の待機は分間上限ではなく日次上限の兆候で、待っても回復しない
// ことが多い（2026-12-25 #22: 2274秒待機の末に失敗し、完了済み分割も
// 結果ファイル未生成で失われた）。完了分は部分結果として保存する。
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60 * 1000;

async function reviewChunks({ chunks, system, makeUserPrompt, call, sleepFn = sleep, nowFn = Date.now, pacingBudget = GROQ_PACING_TOKEN_BUDGET, maxRateLimitRetries = 2, maxRateLimitWaitMs = MAX_RATE_LIMIT_WAIT_MS, onProgress = null, models = [], assignments = null, onModelUse = null, log = console.log, cache = null, cacheKeyForChunk = null, onCacheHit = null }) {
  // cache / cacheKeyForChunk: 差分キャッシュ用。cacheKeyForChunk(chunk, model)
  // がキーを返し、cache.get(key) が結果配列を返したらAPIを呼ばず再利用する。
  // 413細分化した結果もまとめて1件として保存する。
  // maxRateLimitRetries: 全モデル429時の待機再試行上限（既定2回、0で
  // 待機再試行なし。不正値は normalizeRateLimitRetries で正規化する）。
  // models / assignments: Groq内モデル分散用。assignments[i] は
  // {model, kind} かモデル名文字列。未指定なら models[0]（無ければ
  // undefined）で従来どおり単一モデル実行になる。
  const retryLimit = normalizeRateLimitRetries(maxRateLimitRetries);
  const modelList = [...new Set((models || []).filter(Boolean))];
  const sentByModel = new Map(); // モデル名 -> [{at, tokens}]（TPMはモデル別枠）
  const unavailableModels = new Set(); // 404等で使えないと判明したモデル（実行中は再試行しない）
  let lastUnavailableError = null;
  const results = [];
  const firstAvailableModel = (exclude) => modelList.find(
    (m) => !unavailableModels.has(m) && !(exclude && exclude.has(m)));
  const allUnavailableError = () => {
    const detail = lastUnavailableError ? lastUnavailableError.message : '';
    const err = new Error(`使えるモデルがありません（全モデルが404等のモデル起因エラー: ${[...unavailableModels].join(', ') || modelList.join(', ')}）。GROQ_REVIEW_MODELS のモデル名がAPIで実際に使えるか確認してください。詳細: ${detail}`);
    err.status = (lastUnavailableError && lastUnavailableError.status) || 404;
    err.code = 'all_models_unavailable';
    return err;
  };
  async function pacedCall(user, model) {
    const tokens = estimateTokens(system) + estimateTokens(user);
    const sent = sentByModel.get(model) || [];
    sentByModel.set(model, sent);
    for (;;) {
      const now = nowFn();
      while (sent.length && now - sent[0].at >= 60000) sent.shift();
      const used = sent.reduce((sum, x) => sum + x.tokens, 0);
      if (!sent.length || used + tokens <= pacingBudget) break;
      const waitMs = 60000 - (now - sent[0].at) + 500;
      log(`TPM上限に近づいたため ${Math.ceil(waitMs / 1000)} 秒待ってから続けます（${model || '単一モデル'}、分間推定 ${used}+${tokens} トークン）`);
      await sleepFn(waitMs);
    }
    sent.push({ at: nowFn(), tokens });
    return call(system, user, model);
  }
  async function reviewOne(chunk, label, depth, assignedModel, model, triedModels, waitRetries, transientRetries = 0) {
    if (!model && modelList.length && !firstAvailableModel(null)) throw allUnavailableError();
    if (model && unavailableModels.has(model)) {
      // 割当済み分割・413細分化の後半など、使えないモデルへ振られていた分は
      // 呼び直さずに使えるモデルへ振り直す。全滅なら理由付きで失敗する。
      const nextModel = firstAvailableModel(null);
      if (!nextModel) throw allUnavailableError();
      log(`使えないモデル（${model}）への割当を別モデルへ振り直します: ${label}（${model} → ${nextModel}）`);
      return reviewOne(chunk, label, depth, assignedModel, nextModel,
        new Set([...triedModels, nextModel]), waitRetries, transientRetries);
    }
    try {
      const text = await pacedCall(makeUserPrompt(chunk, label), model);
      if (!text || !String(text).trim()) {
        const err = new Error(`空の応答が返りました（モデル: ${model || '単一モデル'}）。`);
        err.code = 'empty_response';
        err.model = model;
        throw err;
      }
      if (onModelUse) onModelUse(model, label);
      return [text];
    } catch (e) {
      if (modelList.length && isModelUnavailableError(e)) {
        // モデル起因エラーは待っても直らない。そのモデルをこの実行では
        // 外し、同じ分割を別モデルで即再試行して全体を止めない。
        if (model) unavailableModels.add(model);
        lastUnavailableError = e;
        const nextModel = firstAvailableModel(triedModels);
        if (nextModel) {
          log(`モデルが使えないため別モデルへ切り替えて再試行します: ${label}（${model} → ${nextModel}、理由: ${e.message}）`);
          return reviewOne(chunk, label, depth, assignedModel, nextModel,
            new Set([...triedModels, nextModel]), waitRetries, transientRetries);
        }
        throw allUnavailableError();
      }
      if (isTransientApiError(e)) {
        // 空応答・5xx・ネットワークエラーは一時的不調として、まず未使用の
        // 別モデルで同じ分割を試す。全モデルで不調なら、最初のモデルで
        // 1回だけ再試行し、それでも駄目なら部分結果付きで理由付き失敗。
        const nextModel = firstAvailableModel(triedModels);
        if (nextModel) {
          log(`一時的な不調のため別モデルへ切り替えて再試行します: ${label}（${model} → ${nextModel}、理由: ${e.message}）`);
          return reviewOne(chunk, label, depth, assignedModel, nextModel,
            new Set([...triedModels, nextModel]), waitRetries, transientRetries);
        }
        if (transientRetries < 1) {
          const restartModel = firstAvailableModel(null) || model;
          log(`一時的な不調のため1回だけ再試行します: ${label}（モデル: ${restartModel}、理由: ${e.message}）`);
          return reviewOne(chunk, label, depth, assignedModel, restartModel,
            new Set(modelList.length ? modelList : [restartModel]), waitRetries, transientRetries + 1);
        }
        const err = new Error(`全モデルで一時的な不調（空応答・5xx・ネットワークエラー）が続いたため打ち切ります。時間をおいて再実行してください。詳細: ${e.message}`);
        err.code = 'all_models_transient_error';
        err.status = e.status;
        throw err;
      }
      if (e && e.status === 429) {
        // 長い待機に入る前に、未使用の別モデル（別枠）で同じ分割を試す。
        const nextModel = firstAvailableModel(triedModels);
        if (nextModel) {
          log(`レート上限（429）のため別モデルへ切り替えて再試行します: ${label}（${model} → ${nextModel}）`);
          return reviewOne(chunk, label, depth, assignedModel, nextModel,
            new Set([...triedModels, nextModel]), waitRetries, transientRetries);
        }
        if (waitRetries < retryLimit) {
          const waitMs = Number.isFinite(e.retryAfterMs) && e.retryAfterMs > 0 ? e.retryAfterMs : 60000;
          if (waitMs > maxRateLimitWaitMs) {
            const err = new Error(`Groqの上限回復まで約${Math.ceil(waitMs / 60000)}分かかります（429、全モデルで上限）。分間上限ではなく日次上限の可能性が高いため、ジョブ内で待たずに打ち切ります。枠のリセット後に再実行するか、差分を小さく分けてpushしてください。詳細: ${e.message}`);
            err.status = 429;
            err.retryAfterMs = waitMs;
            throw err;
          }
          log(`レート上限（429、全モデル）のため ${Math.ceil(waitMs / 1000)} 秒待って再試行します: ${label}`);
          await sleepFn(waitMs);
          const restartModel = unavailableModels.has(assignedModel)
            ? firstAvailableModel(null) : assignedModel;
          if (modelList.length && !restartModel) throw allUnavailableError();
          return reviewOne(chunk, label, depth, assignedModel, restartModel,
            new Set([restartModel]), waitRetries + 1, transientRetries);
        }
      }
      if (e && e.status === 413 && depth < 8) {
        const halves = halveChunk(chunk);
        if (halves) {
          log(`サイズ超過（413）のため分割を細かくして再試行します: ${label}`);
          const left = await reviewOne(halves[0], `${label}-前半`, depth + 1, model, model, new Set([model]), 0);
          const right = await reviewOne(halves[1], `${label}-後半`, depth + 1, model, model, new Set([model]), 0);
          return [...left, ...right];
        }
      }
      throw e;
    }
  }
  for (let i = 0; i < chunks.length; i++) {
    const assignment = assignments ? assignments[i] : null;
    const plannedModel = (assignment && assignment.model) || assignment || modelList[0];
    // 使えないと判明済みのモデルへ割当済みの分割は、使えるモデルへ振り直す
    const assignedModel = (plannedModel && unavailableModels.has(plannedModel))
      ? firstAvailableModel(null) : plannedModel;
    const kind = assignment && assignment.kind;
    const cacheKey = (cache && cache.enabled && cacheKeyForChunk)
      ? cacheKeyForChunk(chunks[i], assignedModel) : null;
    const cached = cacheKey ? cache.get(cacheKey) : null;
    if (cached) {
      log(`キャッシュ再利用: (${i + 1}/${chunks.length}) 前回と同じ差分・注入・モデルのため送信しません`);
      results.push(...cached);
      if (onCacheHit) onCacheHit(chunks[i], assignedModel);
      if (onProgress) onProgress(results.slice(), i + 1, chunks.length);
      continue;
    }
    log(`レビュー中... (${i + 1}/${chunks.length})${assignedModel ? ` モデル: ${assignedModel}` : ''}${kind ? `（${kind === 'core' ? '本体コード' : 'テスト・ドキュメント'}）` : ''}`);
    try {
      if (plannedModel && !assignedModel) throw allUnavailableError();
      const chunkResults = await reviewOne(chunks[i], `${i + 1}/${chunks.length}`, 0,
        assignedModel, assignedModel, new Set([assignedModel]), 0);
      results.push(...chunkResults);
      if (cacheKey) cache.set(cacheKey, chunkResults, assignedModel);
    } catch (e) {
      // 途中で失敗しても完了済み分割を失わないよう、部分結果を添えて投げる
      if (e && typeof e === 'object') {
        e.partialResults = results.slice();
        e.completedChunks = i;
        e.totalChunks = chunks.length;
      }
      throw e;
    }
    if (onProgress) onProgress(results.slice(), i + 1, chunks.length);
  }
  return results;
}

// --- API呼び出し ---
async function callGroq(model, system, user) {
  const key = process.env.GROQ_API_KEY;
  if (!key) {
    throw new Error('GROQ_API_KEY が設定されていません。.env ファイルに GROQ_API_KEY=<キー> を書くか、環境変数で渡してください（README参照）。');
  }
  let res;
  try {
    res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.2,
      }),
    });
  } catch (e) {
    const err = new Error(`Groqへの接続に失敗しました。ネットワークを確認してください: ${e.message}`);
    err.code = 'network_error';
    err.model = model;
    throw err;
  }
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(
      res.status === 429
        ? `Groqの無料枠上限に達しました（429）。枠のリセットを待つか、--local でOllamaを使ってください。詳細: ${body.slice(0, 300)}`
        : res.status === 413
          ? `Groq APIエラー（413: リクエストが大きすぎます）。詳細: ${body.slice(0, 300)}`
          : `Groq APIエラー（${res.status}）。モデル名とキーを確認してください。詳細: ${body.slice(0, 300)}`,
    );
    err.status = res.status;
    err.model = model;
    try {
      const parsed = JSON.parse(body);
      if (parsed && parsed.error && parsed.error.code) err.code = String(parsed.error.code);
    } catch (_) { /* JSONでない本文はcodeなしで扱う（statusと本文で判定） */ }
    const retryAfter = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      err.retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now());
    }
    throw err;
  }
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text || !String(text).trim()) {
    const err = new Error('Groqから空の応答が返りました。');
    err.code = 'empty_response';
    err.model = model;
    throw err;
  }
  return text;
}

async function callOllama(model, system, user) {
  const base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
  let res;
  try {
    res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        options: { temperature: 0.2 },
      }),
    });
  } catch (e) {
    throw new Error(`Ollama（${base}）に接続できません。Ollamaが起動しているか確認してください: ${e.message}`);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Ollamaエラー（${res.status}）。モデル ${model} が取得済みか確認してください（ollama pull ${model}）。詳細: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data.message && data.message.content;
  if (!text || !String(text).trim()) {
    const err = new Error('Ollamaから空の応答が返りました。');
    err.code = 'empty_response';
    err.model = model;
    throw err;
  }
  return text;
}

// --- メイン ---
async function main() {
  const args = parseArgs(process.argv);
  loadDotEnv();

  const rawDiff = collectDiff(args);
  if (!rawDiff.trim()) {
    console.log('差分が空です。レビュー対象がありません。');
    return;
  }
  const guardInfo = runGuardsDetailed(rawDiff, args);
  const diff = guardInfo.masked;
  const injection = loadSkillsWithReport(args, diff);
  const loadedSystem = injection.text;
  const models = resolveReviewModels(args);
  const model = models[0];
  // 証拠添付: 差分全体から抽出し、分割ごとに該当分だけ付ける。
  // 証拠分はユーザープロンプト側の予約として差分予算から差し引く。
  const evidence = buildEvidence(diff);
  const testSummary = loadTestSummary(args);
  const evidenceReserve = Math.min(1000,
    estimateTokens(formatEvidenceForChunk(diff, evidence, testSummary)) + 120);
  const prepared = args.local ? null : prepareGroqReview(loadedSystem, diff, evidenceReserve);
  const system = prepared ? prepared.system : loadedSystem;
  const chunks = prepared ? prepared.chunks : splitDiff(diff);
  const evidenceFor = (chunk) => formatEvidenceForChunk(chunk, evidence, testSummary);

  const userPrompt = (chunk, label) => {
    const evidenceText = evidenceFor(chunk);
    return `以下の差分をレビューしてください。${chunks.length > 1 || String(label).includes('-') ? `（分割 ${label}）` : ''}\n\n`
      + (evidenceText ? `${evidenceText}\n\n` : '')
      + `\`\`\`diff\n${chunk}\n\`\`\``;
  };
  const injectionLog = args.local
    ? '注入選択: ローカル経路のため全スキル全文注入（選択なし）'
    : injection.fallback
      ? `注入選択: 判定できない差分のため全スキル注入（タグ: ${injection.tags.join(', ') || 'なし'}）`
      : `注入選択: ${injection.selected.join(', ') || 'なし'}（タグ: ${injection.tags.join(', ')}）/ 除外: ${injection.skipped.join(', ') || 'なし'} / 推定削減 約${injection.savedTokensPerChunk.toLocaleString('ja-JP')} トークン/分割（全${chunks.length}分割で約${(injection.savedTokensPerChunk * chunks.length).toLocaleString('ja-JP')} トークン）`;
  const cacheEnabled = isCacheEnabled(args, guardInfo);
  const cache = createReviewCache({
    dir: args.cacheDir ? path.resolve(args.cacheDir) : undefined,
    enabled: cacheEnabled,
  });
  const cacheLog = cacheEnabled
    ? `差分キャッシュ: 有効（${cache.dir}、変わっていない分割は再送しません。無効化は --no-cache）`
    : `差分キャッシュ: 無効（${args.local ? 'ローカル/成人向け経路のため残しません' : args.noCache ? '--no-cache 指定' : '素材・秘密情報ガード該当のため残しません'}）`;
  let cacheHits = 0;
  let cacheSavedTokens = 0;

  const assignments = args.local ? null : assignChunkModels(
    chunks, models, (c) => estimateTokens(system) + estimateTokens(userPrompt(c, '1')));
  const modelUsage = {};

  if (args.dryRun) {
    console.log(`[dry-run] レビュー役: ${args.local ? 'Ollama' : 'Groq'} / モデル: ${model} / 分割数: ${chunks.length} / システム推定 ${estimateTokens(system)} トークン / 最大リクエスト推定 ${Math.max(...chunks.map((c) => estimateTokens(system) + estimateTokens(userPrompt(c, '1'))))} トークン`);
    if (!args.local) {
      console.log(`[dry-run] モデル割当: ${summarizeModelUsage(countAssignments(assignments))}（主モデル想定上限 ${GROQ_PRIMARY_DAILY_BUDGET.toLocaleString('ja-JP')} トークン）`);
      assignments.forEach((a, i) => console.log(`[dry-run] 分割 ${i + 1}/${chunks.length}: ${a.model}（${a.kind === 'core' ? '本体コード' : 'テスト・ドキュメント'}、推定 ${a.estimatedTokens.toLocaleString('ja-JP')} トークン）`));
    }
    console.log(`[dry-run] ${injectionLog}`);
    console.log(`[dry-run] ${cacheLog}`);
    console.log(`[dry-run] 証拠添付: 定義${evidence.defined.size}件 / import${evidence.imported.size}件 / export${evidence.exported.size}件 / 使用識別子${evidence.used.size}件${testSummary ? ' / テスト要約添付あり' : ' / テスト要約なし（未添付）'}`);
    console.log('\n===== システムプロンプト（スキルセット注入） =====\n');
    console.log(system);
    console.log('\n===== ユーザープロンプト =====\n');
    console.log(userPrompt(chunks[0], '1'));
    if (chunks.length > 1) console.log(`\n（残り ${chunks.length - 1} 分割は省略）`);
    return;
  }

  const totalEstimate = chunks.reduce(
    (sum, c) => sum + estimateTokens(system) + estimateTokens(userPrompt(c, '1')), 0);
  console.log(`レビュー役: ${args.local ? 'Ollama' : 'Groq'} ${model} / 分割数: ${chunks.length} / 推定入力合計 約${totalEstimate.toLocaleString('ja-JP')} トークン`);
  console.log(injectionLog);
  console.log(cacheLog);
  if (!args.local) {
    console.log(`モデル割当: ${summarizeModelUsage(countAssignments(assignments))}（429・モデル使用不可時は別モデルへ自動で切り替えます）`);
  }
  if (!args.local) {
    // 分散後のモデル別想定消費で判定する（合計ではなく1モデル分が上限に当たる）
    const perModel = {};
    for (const a of assignments) perModel[a.model] = (perModel[a.model] || 0) + a.estimatedTokens;
    const maxPerModel = Math.max(0, ...Object.values(perModel));
    if (maxPerModel > GROQ_PRIMARY_DAILY_BUDGET) {
      console.log(`注意: 1モデルあたりの推定入力が約${maxPerModel.toLocaleString('ja-JP')} トークンと大きく、Groq無料枠の日次上限（${GROQ_DAILY_TOKEN_LIMIT.toLocaleString('ja-JP')}）に当たる可能性があります。同日に大きなレビューを回した直後は、時間を空けるか差分を分けるのが安全です。`);
    }
  }

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const reviewsDir = path.join(ROOT, 'reviews');
  fs.mkdirSync(reviewsDir, { recursive: true });
  const outPath = path.join(reviewsDir, `review-${stamp}.md`);
  // 完了した分割から随時書き出す。途中で失敗・打ち切りになっても
  // 完了分がファイルに残り、未完了であることも明記される。
  const writeResults = (results, note) => {
    const header = [
      `# ダブルチェック結果 ${now.toLocaleString('ja-JP')}${note ? '（未完了）' : ''}`,
      '',
      `- レビュー役: ${args.local ? 'Ollama（ローカル）' : 'Groq'} / ${args.local ? model : `主モデル ${model}（分散先: ${models.join(', ')}）`}`,
      ...(args.local ? [] : [`- 使用モデル別完了分割数: ${summarizeModelUsage(modelUsage)}（413細分化分を含む）`]),
      `- 入力: ${args.git ? `git ${args.git}${args.range ? ' ' + args.range : ''}` : args.diff ? `diff ${args.diff}` : `files ${args.files}`}`,
      `- 分割数: ${chunks.length}`,
      `- ${injectionLog}`,
      `- ${cacheLog}${cacheHits ? ` / 再利用 ${cacheHits}分割（推定 約${cacheSavedTokens.toLocaleString('ja-JP')} トークン分を送信せず）` : ''}`,
      ...(note ? [`- 状態: ${note}`] : []),
      '',
    ].join('\n');
    const body = results.length === 0
      ? '（完了した分割はありません）'
      : results.length === 1 && !note
        ? results[0]
        : results.map((r, i) => `## 分割 ${i + 1}/${chunks.length} の結果\n\n${r}`).join('\n\n');
    fs.writeFileSync(outPath, header + body + '\n');
  };

  let results;
  try {
    results = await reviewChunks({
      chunks,
      system,
      makeUserPrompt: userPrompt,
      call: (sys, user, callModel) => (args.local ? callOllama(model, sys, user) : callGroq(callModel || model, sys, user)),
      models: args.local ? [] : models,
      assignments,
      onModelUse: (usedModel) => { if (usedModel) modelUsage[usedModel] = (modelUsage[usedModel] || 0) + 1; },
      pacingBudget: args.local ? Number.POSITIVE_INFINITY : GROQ_PACING_TOKEN_BUDGET,
      cache,
      cacheKeyForChunk: (chunk, assignedModel) => cacheKeyFor({
        chunk, system, evidenceText: evidenceFor(chunk), model: assignedModel || model,
      }),
      onCacheHit: (chunk) => {
        cacheHits += 1;
        cacheSavedTokens += estimateTokens(system) + estimateTokens(userPrompt(chunk, '1'));
      },
      onProgress: (soFar, done, total) => {
        if (done < total) writeResults(soFar, `${done}/${total} 分割まで完了（実行中）`);
      },
    });
  } catch (e) {
    const partial = (e && e.partialResults) || [];
    writeResults(partial, `${(e && e.completedChunks) || 0}/${chunks.length} 分割まで完了して失敗。残りは未レビューです。理由: ${e.message}`);
    console.error(`部分結果を保存しました: ${outPath}（${partial.length}件）`);
    throw e;
  }
  writeResults(results, null);
  const body = results.length === 1
    ? results[0]
    : results.map((r, i) => `## 分割 ${i + 1}/${results.length} の結果\n\n${r}`).join('\n\n');

  if (cacheHits) {
    console.log(`キャッシュ再利用: ${cacheHits}/${chunks.length} 分割（推定 約${cacheSavedTokens.toLocaleString('ja-JP')} トークン分を送信しませんでした）`);
  }
  console.log(`\n保存しました: ${outPath}\n`);
  console.log(body);
}

if (require.main === module) {
  main().catch((e) => fail(e.message));
}

module.exports = { classifyMaterial, maskSecrets, estimateTokens, compactSkillText, isPathInsideDirectory, loadSkills, loadSkillsWithReport, selectSkillNames, diffTags, relevantSkillNames, SKILL_TAGS, ALL_SKILL_NAMES, buildEvidence, formatEvidenceForChunk, evidenceStatus, loadTestSummary, cacheKeyFor, createReviewCache, isCacheEnabled, runGuardsDetailed, splitDiffByBudget, prepareGroqReview, halveChunk, reviewChunks, normalizeRateLimitRetries, ESSENTIAL_REVIEW_RULES, GROQ_TPM_LIMIT, GROQ_REQUEST_TOKEN_BUDGET, GROQ_PACING_TOKEN_BUDGET, MAX_RATE_LIMIT_WAIT_MS, parseGroqReviewModels, resolveReviewModels, chunkFilePaths, isSecondaryFile, classifyChunk, assignChunkModels, summarizeModelUsage, countAssignments, isModelUnavailableError, isTransientApiError, DEFAULT_GROQ_REVIEW_MODELS, GROQ_DAILY_TOKEN_LIMIT, GROQ_PRIMARY_DAILY_BUDGET };
