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
//   --model <name>     モデル名（既定: Groq=openai/gpt-oss-120b / Ollama=qwen3:8b）
//   --rules <file>     プロジェクト固有ルール（Markdown）を追加注入
//   --force            秘密情報・成人向け警告が出ても送信する
//   --dry-run          APIを呼ばず、送信予定プロンプトを表示して終了
//
// 環境変数:
//   GROQ_API_KEY       Groq APIキー（.env ファイルからも読む）
//   OLLAMA_URL         Ollama のURL（既定 http://127.0.0.1:11434）

'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const CHUNK_LIMIT = 60000; // 1回あたりの差分文字数の目安

function parseArgs(argv) {
  const args = { local: false, force: false, dryRun: false };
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
    'オプション: --local / --model <name> / --rules <file> / --force / --dry-run',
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
  { name: '.env の実値らしき行', re: /^[+-].*(API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*\S{8,}/gim },
  { name: 'wrangler.toml の実値らしき行', re: /^[+-].*(account_id|namespace_id|id)\s*=\s*"[0-9a-f]{16,}"/gim },
];
const ADULT_WORDS = /(adult|nsfw|成人向け|18禁|r-?18)/i;

function maskSecrets(text) {
  let masked = text;
  const hits = [];
  for (const { name, re } of SECRET_PATTERNS) {
    masked = masked.replace(re, (match) => {
      hits.push(name);
      return match.slice(0, 4) + '***（伏せ字）';
    });
  }
  return { masked, hits: [...new Set(hits)] };
}

function runGuards(diff, args) {
  const { masked, hits } = maskSecrets(diff);
  const adultHit = !args.local && ADULT_WORDS.test(diff);
  if (hits.length > 0) {
    console.error(`警告: 秘密情報らしきものが差分に含まれています: ${hits.join('、')}`);
    console.error('該当箇所は伏せ字にしました。実値が含まれている場合は、送信前に差分から取り除いてください。');
  }
  if (adultHit) {
    console.error('警告: 差分に成人向け素材らしき語（adult/nsfw/成人向け等）が含まれています。');
    console.error('成人向けに触れるレビューは --local（Ollama）でローカルに閉じてください。');
  }
  if ((hits.length > 0 || adultHit) && !args.force) {
    console.error('送信前に停止しました。内容を確認のうえ、問題なければ --force を付けて再実行してください。');
    process.exit(2);
  }
  return masked;
}

// --- プロンプト組み立て ---
function loadSkills(args) {
  const skillsDir = path.join(ROOT, 'skills');
  const parts = [];
  if (fs.existsSync(skillsDir)) {
    for (const name of fs.readdirSync(skillsDir).filter((n) => n.endsWith('.md')).sort()) {
      parts.push(fs.readFileSync(path.join(skillsDir, name), 'utf8'));
    }
  }
  if (args.rules) {
    if (!fs.existsSync(args.rules)) fail(`ルールファイルが見つかりません: ${args.rules}`);
    parts.push('# プロジェクト固有ルール\n\n' + fs.readFileSync(args.rules, 'utf8'));
  }
  return parts.join('\n\n---\n\n');
}

function splitDiff(diff) {
  if (diff.length <= CHUNK_LIMIT) return [diff];
  // ファイル単位（diff --git の区切り）で分割する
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

// --- API呼び出し ---
async function callGroq(model, system, user) {
  const key = process.env.GROQ_API_KEY;
  if (!key) {
    fail('GROQ_API_KEY が設定されていません。.env ファイルに GROQ_API_KEY=<キー> を書くか、環境変数で渡してください（README参照）。');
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
    fail(`Groqへの接続に失敗しました。ネットワークを確認してください: ${e.message}`);
  }
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 429) {
      fail(`Groqの無料枠上限に達しました（429）。枠のリセットを待つか、--local でOllamaを使ってください。詳細: ${body.slice(0, 300)}`);
    }
    fail(`Groq APIエラー（${res.status}）。モデル名とキーを確認してください。詳細: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) fail('Groqから空の応答が返りました。もう一度実行してください。');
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
    fail(`Ollama（${base}）に接続できません。Ollamaが起動しているか確認してください: ${e.message}`);
  }
  if (!res.ok) {
    const body = await res.text();
    fail(`Ollamaエラー（${res.status}）。モデル ${model} が取得済みか確認してください（ollama pull ${model}）。詳細: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data.message && data.message.content;
  if (!text) fail('Ollamaから空の応答が返りました。もう一度実行してください。');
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
  const diff = runGuards(rawDiff, args);
  const system = loadSkills(args);
  const model = args.model || (args.local ? 'qwen3:8b' : 'openai/gpt-oss-120b');
  const chunks = splitDiff(diff);

  const userPrompt = (chunk, index) =>
    `以下の差分をレビューしてください。${chunks.length > 1 ? `（全${chunks.length}分割のうち ${index + 1} 番目）` : ''}\n\n\`\`\`diff\n${chunk}\n\`\`\``;

  if (args.dryRun) {
    console.log(`[dry-run] レビュー役: ${args.local ? 'Ollama' : 'Groq'} / モデル: ${model} / 分割数: ${chunks.length}`);
    console.log('\n===== システムプロンプト（スキルセット注入） =====\n');
    console.log(system);
    console.log('\n===== ユーザープロンプト =====\n');
    console.log(userPrompt(chunks[0], 0));
    if (chunks.length > 1) console.log(`\n（残り ${chunks.length - 1} 分割は省略）`);
    return;
  }

  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    console.log(`レビュー中... (${i + 1}/${chunks.length}) ${args.local ? 'Ollama' : 'Groq'} ${model}`);
    const text = args.local
      ? await callOllama(model, system, userPrompt(chunks[i], i))
      : await callGroq(model, system, userPrompt(chunks[i], i));
    results.push(text);
  }

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const header = [
    `# ダブルチェック結果 ${now.toLocaleString('ja-JP')}`,
    '',
    `- レビュー役: ${args.local ? 'Ollama（ローカル）' : 'Groq'} / ${model}`,
    `- 入力: ${args.git ? `git ${args.git}${args.range ? ' ' + args.range : ''}` : args.diff ? `diff ${args.diff}` : `files ${args.files}`}`,
    `- 分割数: ${chunks.length}`,
    '',
  ].join('\n');
  const body = results.length === 1
    ? results[0]
    : results.map((r, i) => `## 分割 ${i + 1}/${results.length} の結果\n\n${r}`).join('\n\n');

  const reviewsDir = path.join(ROOT, 'reviews');
  fs.mkdirSync(reviewsDir, { recursive: true });
  const outPath = path.join(reviewsDir, `review-${stamp}.md`);
  fs.writeFileSync(outPath, header + body + '\n');

  console.log(`\n保存しました: ${outPath}\n`);
  console.log(body);
}

main().catch((e) => fail(e.message));
