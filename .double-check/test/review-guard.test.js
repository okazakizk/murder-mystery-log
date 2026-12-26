'use strict';
// review.js ガードの回帰テスト
// 実行: node test/review-guard.test.js
// 目的: コードの識別子・UI文言（adult/nsfw/成人向け）だけの差分は通り、
// 成人向け素材らしい差分と秘密情報は止まることを固定する。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyMaterial, maskSecrets, estimateTokens, isPathInsideDirectory, loadSkills, loadSkillsWithReport, selectSkillNames, buildEvidence, formatEvidenceForChunk, cacheKeyFor, createReviewCache, isCacheEnabled, splitDiffByBudget, prepareGroqReview, reviewChunks, normalizeRateLimitRetries, parseGroqReviewModels, resolveReviewModels, classifyChunk, assignChunkModels, summarizeModelUsage, countAssignments, isModelUnavailableError, isTransientApiError, DEFAULT_GROQ_REVIEW_MODELS, GROQ_PRIMARY_DAILY_BUDGET, GROQ_TPM_LIMIT, GROQ_REQUEST_TOKEN_BUDGET, GROQ_PACING_TOKEN_BUDGET } = require('../review.js');

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  PASS ${name}`);
  else { failures++; console.log(`  FAIL ${name}`); }
}
const diffOf = (file, lines) => [
  `diff --git a/${file} b/${file}`,
  `--- a/${file}`,
  `+++ b/${file}`,
  '@@ -1,1 +1,1 @@',
  ...lines,
].join('\n');

// --- 通るべき差分（識別子・UI文言・説明のみ） ---
check('識別子 adultMode / rating adult は通る',
  classifyMaterial(diffOf('lib/modes.js', [
    "+const adultMode = rating === 'adult';",
    "+  nsfw: { label: '成人向け' },",
  ])).length === 0);
check('UI文言・説明文の成人向けは通る',
  classifyMaterial(diffOf('public/index.html', [
    '+<label>成人向けモード</label>',
    '+<!-- 成人向け素材はクラウドへ送らない -->',
  ])).length === 0);
check('READMEの説明（成人向け・nsfw）は通る',
  classifyMaterial(diffOf('README.md', [
    '+成人向け（nsfw）の作品はPC内だけに保存し、同期しません。',
  ])).length === 0);
check('文脈行（変更なし）の語は対象外',
  classifyMaterial(diffOf('lib/modes.js', [
    " const adultMode = rating === 'adult';",
  ])).length === 0);

// --- 止まるべき差分（素材らしい内容） ---
check('露骨な語を含む本文らしい行は止まる',
  classifyMaterial(diffOf('lib/story.js', [
    '+const scene = "彼女は全裸で湯船に浸かっていた";',
  ])).length > 0);
check('キャプション実データ置き場の変更は止まる',
  classifyMaterial(diffOf('data/training/char/dataset/img/10_char/001.txt', [
    '+1girl, solo, long hair, smile',
  ])).length > 0);
check('タグ列挙＋成人向けラベルは止まる',
  classifyMaterial(diffOf('notes.txt', [
    '+adult, 1girl, solo, long hair, blue eyes, smile, school uniform, classroom, window, sunlight',
  ])).length > 0);
check('本文らしい長い文字列＋成人向けラベルは止まる',
  classifyMaterial(diffOf('lib/seed.js', [
    `+const body = "adult ${'あ'.repeat(90)}";`,
  ])).length > 0);
check('成人向けラベルを含む長い行は区別できないため止まる',
  classifyMaterial(diffOf('docs/note.md', [
    `+成人向け ${'説'.repeat(420)}`,
  ])).length > 0);
check('画像ファイルの変更は止まる',
  classifyMaterial(diffOf('outputs/sample.png', [
    'Binary files a/outputs/sample.png and b/outputs/sample.png differ',
  ])).length > 0);
check('長いBase64塊は止まる',
  classifyMaterial(diffOf('lib/seed.js', [
    `+const img = "${'A'.repeat(260)}";`,
  ])).length > 0);
check('削除行の素材も止まる（削除差分も送信されるため）',
  classifyMaterial(diffOf('lib/story.js', [
    '-const scene = "nude portrait";',
  ])).length > 0);

// --- 秘密情報ガードは従来どおり ---
// フィクスチャはソース上に秘密情報パターンそのものが現れないよう、
// 文字列を分割して実行時に組み立てる（差分として送られる際に
// 秘密情報ガード自身に引っかからないため）。
const dummyKey = ['gsk', '_9876', '543210', 'zyxwvutsrq'].join('');
const envName = ['GROQ', 'API', 'KEY'].join('_');
const secret = maskSecrets(diffOf('.env', [`+${envName}=${dummyKey}`]));
check('秘密情報らしき文字列は検出され伏せ字になる',
  secret.hits.length > 0 && !secret.masked.includes(dummyKey));
// -48で使った既知ダミーは削除行として差分に現れても止まらない
// （完全一致のみの例外。上の検出テストは別の文字列で強さを固定する）
const knownDummy = ['gsk', '_1234', '567890', 'abcdefghij'].join('');
const removed = maskSecrets(diffOf('.double-check/test/review-guard.test.js', [
  `-${envName}=${knownDummy}`,
]));
check('既知テストダミーの削除行は秘密情報として検出されない',
  removed.hits.length === 0 && !removed.masked.includes(knownDummy));
const cleanVar = maskSecrets(diffOf('lib/a.js', ['+const secret = maskSecrets(diff);']));
check('小文字変数名への代入は.env実値として検出されない', cleanVar.hits.length === 0);
const clean = maskSecrets(diffOf('lib/a.js', ['+const x = 1;']));
check('通常コードは秘密情報として検出されない', clean.hits.length === 0);

// --- 送信サイズ制御（TPM上限対策） ---
const uiSystem = loadSkills({ local: false }, diffOf('public/app.js', ['+const x = 1;']));
check('注入量: UI差分でもシステム推定が上限を圧迫しない（3,500トークン以下）',
  estimateTokens(uiSystem) <= 3500);
const libSystem = loadSkills({ local: false }, diffOf('lib/a.js', ['+const x = 1;']));
check('注入量: 通常差分ではUI系スキルを注入しない',
  estimateTokens(libSystem) < estimateTokens(uiSystem));

const makeBigDiff = (files = 6, lines = 120) => Array.from({ length: files }, (_, f) => diffOf(`lib/file${f}.js`,
  Array.from({ length: lines }, (_, i) => `+const value${f}_${i} = ${i}; // コメント行です`))).join('\n');
const bigDiff = makeBigDiff();

check('TPM予算: リクエスト・ペーシング予算はTPM上限から導かれる',
  GROQ_REQUEST_TOKEN_BUDGET < GROQ_PACING_TOKEN_BUDGET && GROQ_PACING_TOKEN_BUDGET < GROQ_TPM_LIMIT);
{
  const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'double-check-skills-'));
  try {
    fs.writeFileSync(path.join(tmpSkills, 'review-stance.md'), '# 姿勢\n- 確認する: 根拠を見る\n');
    fs.writeFileSync(path.join(tmpSkills, 'failure-checklist.md'), '# チェック\n- 既知: 確認する\n## テストケースの型\n- 除外される型\n');
    const injected = loadSkills({ local: false, skillsDir: tmpSkills }, diffOf('lib/a.js', ['+const x = 1;']));
    check('loadSkills: 注入元を差し替えて外部ファイル依存なしに検証できる',
      injected.includes('姿勢') && injected.includes('既知') && !injected.includes('除外される型'));
  } finally {
    fs.rmSync(tmpSkills, { recursive: true, force: true });
  }
}
check('loadSkills: 配下判定は直下・深いサブ配下を通す',
  isPathInsideDirectory('/tmp/skills', '/tmp/skills/review-stance.md')
  && isPathInsideDirectory('/tmp/skills', '/tmp/skills/subdir/deep/stance.md'));
check('loadSkills: 配下判定は同一・外部・同名接頭辞・親参照を止める',
  !isPathInsideDirectory('/tmp/skills', '/tmp/skills')
  && !isPathInsideDirectory('/tmp/skills', '/tmp/outside.md')
  && !isPathInsideDirectory('/tmp/skills', '/tmp/skills2/stance.md')
  && !isPathInsideDirectory('/tmp/skills', '/tmp/skills/../outside.md'));
{
  const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'double-check-skills-link-'));
  const outside = path.join(os.tmpdir(), `double-check-outside-${process.pid}.md`);
  try {
    fs.writeFileSync(outside, '# 外部\n');
    let linkCreated = true;
    try { fs.symlinkSync(outside, path.join(tmpSkills, 'review-stance.md')); } catch (_) { linkCreated = false; }
    if (!linkCreated) {
      // Windows等でシンボリックリンク作成権限が無い環境ではスキップする
      check('loadSkills: フォルダ外リンク実物確認は作成不可環境では代替の配下判定で検証済み', true);
    } else {
      let linkError = null;
      try { loadSkills({ local: false, skillsDir: tmpSkills }, diffOf('lib/a.js', ['+const x = 1;'])); } catch (e) { linkError = e; }
      check('loadSkills: フォルダ外を指すスキルは読み込まない', Boolean(linkError));
    }
  } finally {
    fs.rmSync(tmpSkills, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
}
{
  const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'double-check-skills-subdir-'));
  try {
    fs.mkdirSync(path.join(tmpSkills, 'subdir'));
    fs.writeFileSync(path.join(tmpSkills, 'subdir', 'stance-real.md'), '# サブ配下の姿勢\n- 確認する: 配下でも読める\n');
    let linkCreated = true;
    try { fs.symlinkSync(path.join(tmpSkills, 'subdir', 'stance-real.md'), path.join(tmpSkills, 'review-stance.md')); } catch (_) { linkCreated = false; }
    if (!linkCreated) {
      check('loadSkills: サブ配下リンク実物確認は作成不可環境では代替の配下判定で検証済み', true);
    } else {
      const injected = loadSkills({ local: false, skillsDir: tmpSkills }, diffOf('lib/a.js', ['+const x = 1;']));
      check('loadSkills: サブディレクトリ配下の正当なスキルは読み込める', injected.includes('サブ配下の姿勢'));
    }
  } finally {
    fs.rmSync(tmpSkills, { recursive: true, force: true });
  }
}
{
  const prepared = prepareGroqReview('あ'.repeat(9000), bigDiff);
  check('予算計算: 注入が大きすぎる場合は要約し直して上限内リクエストにする',
    prepared.diffBudget >= 300
    && prepared.chunks.every((c) => estimateTokens(prepared.system) + estimateTokens(c) + 120 <= GROQ_REQUEST_TOKEN_BUDGET));
  const tinyChunks = splitDiffByBudget(bigDiff, 10);
  check('予算計算: 小さすぎる分割予算でも例外にせず最小予算で細分化する',
    tinyChunks.length > 1 && tinyChunks.join('').length >= bigDiff.length);
  const fallback = prepareGroqReview('あ'.repeat(20000), bigDiff);
  check('予算計算: 注入が極端に大きくても最小注入へ落としてレビュー可能にする',
    fallback.diffBudget >= 300 && estimateTokens(fallback.system) < 300);
  check('予算計算: 最小注入でも秘密情報・成人向け素材の重要ルールを残す',
    fallback.system.includes('秘密情報') && fallback.system.includes('成人向け素材')
    && fallback.system.includes('クラウド送信'));
}
const budget = GROQ_REQUEST_TOKEN_BUDGET - estimateTokens(libSystem) - 120;
const chunks = splitDiffByBudget(bigDiff, budget);
check('分割: 大きな差分は複数リクエストに分割される', chunks.length > 1);
check('分割: 各リクエスト推定が予算内',
  chunks.every((c) => estimateTokens(libSystem) + estimateTokens(c) + 120 <= GROQ_REQUEST_TOKEN_BUDGET));
check('分割: 全差分行がどこかのチャンクに含まれる（網羅性）',
  bigDiff.split('\n').filter((l) => l.startsWith('+const')).every((l) => chunks.some((c) => c.includes(l))));

check('429再試行上限: 不正値は既定2回へ正規化される',
  normalizeRateLimitRetries(undefined) === 2 && normalizeRateLimitRetries(null) === 2
  && normalizeRateLimitRetries(NaN) === 2 && normalizeRateLimitRetries(Infinity) === 2
  && normalizeRateLimitRetries('x') === 2 && normalizeRateLimitRetries(-1) === 0
  && normalizeRateLimitRetries(2.9) === 2 && normalizeRateLimitRetries(0) === 0);

(async () => {
  // 413時は細分化して再試行し、全部分をレビューし切る
  let calls = 0;
  const seen = [];
  const results413 = await reviewChunks({
    chunks: [bigDiff],
    system: libSystem,
    makeUserPrompt: (chunk) => chunk,
    call: async (sys, user) => {
      calls += 1;
      if (estimateTokens(user) > 2500) {
        const err = new Error('too large');
        err.status = 413;
        throw err;
      }
      seen.push(user);
      return 'ok';
    },
    sleepFn: async () => {},
    pacingBudget: 1000000000,
    log: () => {},
  });
  check('413回復: 細分化して再試行し全部分がレビューされる',
    results413.length > 1 && calls > results413.length
    && bigDiff.split('\n').filter((l) => l.startsWith('+const')).every((l) => seen.some((u) => u.includes(l))));


  // 429時はRetry-After相当の待機後に再試行する
  {
    let attempts = 0;
    const waits429 = [];
    const results429 = await reviewChunks({
      chunks: ['diff'],
      system: 'system',
      makeUserPrompt: (chunk) => chunk,
      call: async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('rate limited');
          err.status = 429;
          err.retryAfterMs = 1234;
          throw err;
        }
        return 'ok-after-429';
      },
      sleepFn: async (ms) => { waits429.push(ms); },
      pacingBudget: 1000000000,
      log: () => {},
    });
    check('429回復: 待機して再試行し結果が返る',
      attempts === 2 && waits429.includes(1234) && results429[0] === 'ok-after-429');
    let attemptsOmitted = 0; let errorOmitted = null;
    try {
      await reviewChunks({
        chunks: ['diff'], system: 'system', makeUserPrompt: (chunk) => chunk,
        call: async () => { attemptsOmitted += 1; const err = new Error('rate limited'); err.status = 429; err.retryAfterMs = 1; throw err; },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
      });
    } catch (e) { errorOmitted = e; }
    check('429回復: 上限省略時は既定2回まで再試行する',
      attemptsOmitted === 3 && Boolean(errorOmitted));
    let attempts0 = 0; let error0 = null;
    try {
      await reviewChunks({
        chunks: ['diff'], system: 'system', makeUserPrompt: (chunk) => chunk,
        call: async () => { attempts0 += 1; const err = new Error('rate limited'); err.status = 429; throw err; },
        sleepFn: async () => {}, pacingBudget: 1000000000, maxRateLimitRetries: 0, log: () => {},
      });
    } catch (e) { error0 = e; }
    check('429回復: 再試行上限は設定でき0なら即時失敗する', attempts0 === 1 && Boolean(error0));
    let attemptsInf = 0; let errorInf = null;
    const withTimeout = (promise, ms) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms)),
    ]);
    try {
      await withTimeout(reviewChunks({
        chunks: ['diff'], system: 'system', makeUserPrompt: (chunk) => chunk,
        call: async () => { attemptsInf += 1; const err = new Error('rate limited'); err.status = 429; err.retryAfterMs = 1; throw err; },
        sleepFn: async () => {}, pacingBudget: 1000000000, maxRateLimitRetries: Infinity, log: () => {},
      }), 1000);
    } catch (e) { errorInf = e; }
    check('429回復: 上限Infinityでも無限再試行せず既定2回で止まる（タイムアウト付き）',
      attemptsInf === 3 && Boolean(errorInf) && !String(errorInf.message).startsWith('timeout'));
  }

  // TPMペーシング: 分間予算を超える場合は待ってから送る
  let now = 0;
  const waits = [];
  await reviewChunks({
    chunks: ['あ'.repeat(3000), 'い'.repeat(3000), 'う'.repeat(3000)],
    system: 'あ'.repeat(1000),
    makeUserPrompt: (chunk) => chunk,
    call: async () => 'ok',
    sleepFn: async (ms) => { waits.push(ms); now += ms; },
    nowFn: () => now,
    pacingBudget: 7500,
    log: () => {},
  });
  check('TPMペーシング: 分間予算超過時は待機する', waits.length >= 1 && waits.every((ms) => ms > 0));

  // 429の回復待ちが長すぎる場合（日次上限の兆候）は待ち続けず打ち切り、
  // 完了済み分割を部分結果として残す（2026-12-25 #22の再現）
  {
    const progress = [];
    const sleeps = [];
    let err = null;
    try {
      await reviewChunks({
        chunks: ['a', 'b', 'c'], system: 'system', makeUserPrompt: (chunk) => chunk,
        call: async (sys, user) => {
          if (user === 'b') {
            const e = new Error('rate limited'); e.status = 429; e.retryAfterMs = 2274 * 1000; throw e;
          }
          return `ok-${user}`;
        },
        sleepFn: async (ms) => { sleeps.push(ms); },
        pacingBudget: 1000000000, log: () => {},
        onProgress: (soFar, done, total) => progress.push([soFar.length, done, total]),
      });
    } catch (e) { err = e; }
    check('429長時間待ち: 待たずに打ち切り部分結果が残る',
      Boolean(err) && sleeps.length === 0
      && JSON.stringify(err.partialResults) === JSON.stringify(['ok-a'])
      && err.completedChunks === 1 && err.totalChunks === 3
      && /日次上限/.test(err.message));
    check('進捗通知: 分割完了ごとに部分結果が渡る',
      JSON.stringify(progress) === JSON.stringify([[1, 1, 3]]));
  }

  // 通常の失敗でも完了済み分割が部分結果として添付される
  {
    let err = null;
    try {
      await reviewChunks({
        chunks: ['a', 'b'], system: 'system', makeUserPrompt: (chunk) => chunk,
        call: async (sys, user) => {
          if (user === 'b') throw new Error('boom');
          return 'ok-a';
        },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
      });
    } catch (e) { err = e; }
    check('途中失敗: 部分結果と完了数が添付される',
      Boolean(err) && JSON.stringify(err.partialResults) === JSON.stringify(['ok-a'])
      && err.completedChunks === 1 && err.totalChunks === 2);
  }


  // --- Groq内モデル分散 ---
  check('モデル分散: 既定は実CI確認済みの120b主・20b副のみでqwenを含まず、環境変数で差し替えられる',
    JSON.stringify(DEFAULT_GROQ_REVIEW_MODELS) === JSON.stringify(['openai/gpt-oss-120b', 'openai/gpt-oss-20b'])
    && !DEFAULT_GROQ_REVIEW_MODELS.some((m) => m.includes('qwen'))
    && JSON.stringify(resolveReviewModels({}, {})) === JSON.stringify(DEFAULT_GROQ_REVIEW_MODELS)
    && JSON.stringify(resolveReviewModels({}, { GROQ_REVIEW_MODELS: ' m1 , m2,m1, ' })) === JSON.stringify(['m1', 'm2'])
    && JSON.stringify(parseGroqReviewModels('')) === '[]');
  check('モデル分散: --localと--model明示時は分散しない（成人向け経路不変）',
    JSON.stringify(resolveReviewModels({ local: true }, { GROQ_REVIEW_MODELS: 'm1,m2' })) === JSON.stringify(['qwen3:8b'])
    && JSON.stringify(resolveReviewModels({ local: true, model: 'qwen3:8b' }, {})) === JSON.stringify(['qwen3:8b'])
    && JSON.stringify(resolveReviewModels({ model: 'only-this' }, { GROQ_REVIEW_MODELS: 'm1,m2' })) === JSON.stringify(['only-this']));
  check('モデル分散: 本体コード分割はcore、テスト・ドキュメント分割はsecondary',
    classifyChunk(diffOf('lib/training.js', ['+const x = 1;'])) === 'core'
    && classifyChunk(diffOf('server.js', ['+const x = 1;'])) === 'core'
    && classifyChunk(diffOf('public/app.js', ['+const x = 1;'])) === 'core'
    && classifyChunk(diffOf('test/training.test.js', ['+check();'])) === 'secondary'
    && classifyChunk(diffOf('README.md', ['+説明'])) === 'secondary'
    && classifyChunk(diffOf('UPDATE-NOTES.txt', ['+更新'])) === 'secondary');
  check('モデル分散: 本体とテスト混在・ヘッダ無し分割は安全側でcore',
    classifyChunk(diffOf('lib/a.js', ['+const x = 1;']) + '\n' + diffOf('test/a.test.js', ['+check();'])) === 'core'
    && classifyChunk('+const x = 1;') === 'core');
  {
    const coreChunk = diffOf('lib/a.js', ['+const x = 1;']);
    const testChunk = diffOf('test/a.test.js', ['+check();']);
    const docChunk = diffOf('README.md', ['+説明']);
    const mixed = assignChunkModels([coreChunk, testChunk, docChunk, coreChunk],
      DEFAULT_GROQ_REVIEW_MODELS, () => 6000);
    check('モデル分散: 本体は120b、テスト・ドキュメントは副モデル20bへ振る（2モデル構成）',
      mixed[0].model === 'openai/gpt-oss-120b' && mixed[3].model === 'openai/gpt-oss-120b'
      && mixed[1].model === 'openai/gpt-oss-20b' && mixed[2].model === 'openai/gpt-oss-20b');
    // 26分割×約6K=約156Kは日次上限200Kに迫るため、主の想定上限100Kを
    // 超える分（17分割目以降）は本体コードでも副モデルへ逃がす
    const big = assignChunkModels(Array.from({ length: 26 }, () => coreChunk),
      DEFAULT_GROQ_REVIEW_MODELS, () => 6000);
    const counts = countAssignments(big);
    check('モデル分散: 大きい差分では主モデルの想定消費を上限内に抑えて副へ逃がす',
      counts['openai/gpt-oss-120b'] === 16
      && counts['openai/gpt-oss-20b'] === 10
      && big.filter((a) => a.model === 'openai/gpt-oss-120b')
        .reduce((sum, a) => sum + a.estimatedTokens, 0) <= GROQ_PRIMARY_DAILY_BUDGET);
    check('モデル分散: 単一モデル指定時は全分割そのモデル',
      assignChunkModels([coreChunk, testChunk], ['only-this'], () => 6000)
        .every((a) => a.model === 'only-this'));
    check('モデル分散: 使用モデル別分割数の表示',
      summarizeModelUsage(counts).includes('openai/gpt-oss-120b: 16分割')
      && summarizeModelUsage({}) === 'なし');
  }
  // 429時は長い待機に入る前に別モデルで同じ分割を再試行する
  {
    const models = ['model-a', 'model-b'];
    const calls = [];
    const sleeps = [];
    const usage = {};
    const results = await reviewChunks({
      chunks: [diffOf('lib/a.js', ['+const x = 1;'])],
      system: 'system', makeUserPrompt: (chunk) => chunk,
      models,
      assignments: [{ model: 'model-a', kind: 'core' }],
      onModelUse: (m) => { usage[m] = (usage[m] || 0) + 1; },
      call: async (sys, user, model) => {
        calls.push(model);
        if (model === 'model-a') {
          const e = new Error('rate limited'); e.status = 429; e.retryAfterMs = 2274 * 1000; throw e;
        }
        return 'ok-by-b';
      },
      sleepFn: async (ms) => { sleeps.push(ms); },
      pacingBudget: 1000000000, log: () => {},
    });
    check('429フォールバック: 待たずに別モデルで成功し使用モデルが記録される',
      JSON.stringify(calls) === JSON.stringify(['model-a', 'model-b'])
      && sleeps.length === 0 && results[0] === 'ok-by-b'
      && JSON.stringify(usage) === JSON.stringify({ 'model-b': 1 }));
  }
  // 全モデル429の場合のみ従来の待機再試行に落とす
  {
    const calls = [];
    const sleeps = [];
    let attempts = 0;
    const results = await reviewChunks({
      chunks: ['diff'], system: 'system', makeUserPrompt: (chunk) => chunk,
      models: ['model-a', 'model-b'],
      assignments: [{ model: 'model-a', kind: 'core' }],
      call: async (sys, user, model) => {
        calls.push(model);
        attempts += 1;
        if (attempts <= 2) {
          const e = new Error('rate limited'); e.status = 429; e.retryAfterMs = 1000; throw e;
        }
        return 'ok-after-wait';
      },
      sleepFn: async (ms) => { sleeps.push(ms); },
      pacingBudget: 1000000000, log: () => {},
    });
    check('429フォールバック: 全モデル429なら待機して割当モデルから再試行する',
      JSON.stringify(calls) === JSON.stringify(['model-a', 'model-b', 'model-a'])
      && JSON.stringify(sleeps) === JSON.stringify([1000])
      && results[0] === 'ok-after-wait');
  }
  // 全モデル429で回復待ちが長い場合は、別モデルを試し切ってから打ち切る
  {
    const calls = [];
    const sleeps = [];
    let err = null;
    try {
      await reviewChunks({
        chunks: ['diff'], system: 'system', makeUserPrompt: (chunk) => chunk,
        models: ['model-a', 'model-b'],
        assignments: [{ model: 'model-a', kind: 'core' }],
        maxRateLimitWaitMs: 10 * 60 * 1000,
        call: async (sys, user, model) => {
          calls.push(model);
          const e = new Error('rate limited'); e.status = 429; e.retryAfterMs = 2274 * 1000; throw e;
        },
        sleepFn: async (ms) => { sleeps.push(ms); },
        pacingBudget: 1000000000, log: () => {},
      });
    } catch (e) { err = e; }
    check('429フォールバック: 全モデル長時間待ちは試し切ってから待たずに打ち切る',
      JSON.stringify(calls) === JSON.stringify(['model-a', 'model-b'])
      && sleeps.length === 0 && Boolean(err) && /全モデル/.test(err.message));
  }

  // 404 model_not_found（2026-12-26 #23再現）: 別モデルへ即切替して完走し、
  // 使えないモデルは割当済み分割でも再試行しない
  {
    const calls = [];
    const results = await reviewChunks({
      chunks: ['c1', 'c2', 'c3'],
      system: 'system', makeUserPrompt: (chunk) => chunk,
      models: ['bad-model', 'good-model'],
      assignments: [
        { model: 'bad-model', kind: 'secondary' },
        { model: 'bad-model', kind: 'secondary' },
        { model: 'good-model', kind: 'core' },
      ],
      call: async (sys, user, model) => {
        calls.push(model);
        if (model === 'bad-model') {
          const e = new Error('Groq APIエラー（404）。詳細: {"error":{"message":"The model bad-model does not exist or you do not have access to it.","code":"model_not_found"}}');
          e.status = 404; e.code = 'model_not_found'; throw e;
        }
        return `ok-${user}`;
      },
      sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
    });
    check('404フォールバック: 別モデルへ切替して完走し、使えないモデルを再試行しない',
      JSON.stringify(calls) === JSON.stringify(['bad-model', 'good-model', 'good-model', 'good-model'])
      && JSON.stringify(results) === JSON.stringify(['ok-c1', 'ok-c2', 'ok-c3']));
  }
  // 全モデルが使えない場合のみ、部分結果付きで理由付き失敗する
  {
    const calls = [];
    let err = null;
    try {
      await reviewChunks({
        chunks: ['a', 'b'],
        system: 'system', makeUserPrompt: (chunk) => chunk,
        models: ['model-a', 'model-b'],
        assignments: [{ model: 'model-a', kind: 'core' }, { model: 'model-b', kind: 'core' }],
        call: async (sys, user, model) => {
          calls.push(model);
          if (user === 'a') return 'ok-a';
          const e = new Error('model_not_found'); e.status = 404; e.code = 'model_not_found'; throw e;
        },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
      });
    } catch (e) { err = e; }
    check('404フォールバック: 全モデル不可なら部分結果と理由付きで失敗する',
      JSON.stringify(calls) === JSON.stringify(['model-a', 'model-b', 'model-a'])
      && Boolean(err) && /使えるモデルがありません/.test(err.message)
      && JSON.stringify(err.partialResults) === JSON.stringify(['ok-a'])
      && err.completedChunks === 1 && err.totalChunks === 2);
  }
  check('モデル使用不可判定: 404/model_not_foundだけを対象にし401・429は含めない',
    isModelUnavailableError(Object.assign(new Error('x'), { status: 404 }))
    && isModelUnavailableError(Object.assign(new Error('x'), { status: 400, code: 'model_not_found' }))
    && !isModelUnavailableError(Object.assign(new Error('unauthorized'), { status: 401 }))
    && !isModelUnavailableError(Object.assign(new Error('rate limited'), { status: 429 }))
    && !isModelUnavailableError(new Error('boom')));
  // 空応答（2026-12-26 #24再現）: 別モデルへ即切替して完走する
  {
    const calls = [];
    const results = await reviewChunks({
      chunks: ['c1', 'c2'],
      system: 'system', makeUserPrompt: (chunk) => chunk,
      models: ['model-a', 'model-b'],
      assignments: [{ model: 'model-a', kind: 'secondary' }, { model: 'model-a', kind: 'secondary' }],
      call: async (sys, user, model) => {
        calls.push(`${model}:${user}`);
        if (model === 'model-a' && user === 'c1') return '   ';
        return `ok-${user}`;
      },
      sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
    });
    check('空応答フォールバック: 別モデルへ切替して完走する',
      JSON.stringify(calls) === JSON.stringify(['model-a:c1', 'model-b:c1', 'model-a:c2'])
      && JSON.stringify(results) === JSON.stringify(['ok-c1', 'ok-c2']));
  }
  // 全モデル空応答: 1回だけ再試行してから部分結果付きで理由付き失敗
  {
    const calls = [];
    let err = null;
    try {
      await reviewChunks({
        chunks: ['a', 'b'],
        system: 'system', makeUserPrompt: (chunk) => chunk,
        models: ['model-a', 'model-b'],
        assignments: [{ model: 'model-a', kind: 'core' }, { model: 'model-a', kind: 'core' }],
        call: async (sys, user, model) => {
          calls.push(`${model}:${user}`);
          if (user === 'a') return 'ok-a';
          const e = new Error('Groqから空の応答が返りました。');
          e.code = 'empty_response'; throw e;
        },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
      });
    } catch (e) { err = e; }
    check('空応答フォールバック: 全モデル空応答なら再試行1回で部分結果と理由付き失敗',
      JSON.stringify(calls) === JSON.stringify(['model-a:a', 'model-a:b', 'model-b:b', 'model-a:b'])
      && Boolean(err) && /全モデルで一時的な不調/.test(err.message)
      && JSON.stringify(err.partialResults) === JSON.stringify(['ok-a'])
      && err.completedChunks === 1 && err.totalChunks === 2);
  }
  // 5xx・ネットワークエラーも別モデルへ切替。401は切替対象外
  {
    const calls = [];
    const results = await reviewChunks({
      chunks: ['c1'],
      system: 'system', makeUserPrompt: (chunk) => chunk,
      models: ['model-a', 'model-b'],
      assignments: [{ model: 'model-a', kind: 'core' }],
      call: async (sys, user, model) => {
        calls.push(model);
        if (model === 'model-a') { const e = new Error('Groq APIエラー（503）'); e.status = 503; throw e; }
        return 'ok';
      },
      sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
    });
    check('一時エラー判定: 空応答・5xx・ネットワークは対象、401・400・429・413は対象外',
      JSON.stringify(calls) === JSON.stringify(['model-a', 'model-b'])
      && JSON.stringify(results) === JSON.stringify(['ok'])
      && isTransientApiError(Object.assign(new Error('x'), { code: 'empty_response' }))
      && isTransientApiError(Object.assign(new Error('x'), { code: 'network_error' }))
      && isTransientApiError(Object.assign(new Error('x'), { status: 500 }))
      && !isTransientApiError(Object.assign(new Error('unauthorized'), { status: 401 }))
      && !isTransientApiError(Object.assign(new Error('bad request'), { status: 400 }))
      && !isTransientApiError(Object.assign(new Error('rate limited'), { status: 429 }))
      && !isTransientApiError(Object.assign(new Error('too large'), { status: 413 })));
  }
  // TPMペーシングはモデル別: 別モデルなら分間予算を共有しない
  {
    let now2 = 0;
    const waits2 = [];
    await reviewChunks({
      chunks: ['あ'.repeat(3000), 'い'.repeat(3000)],
      system: 'あ'.repeat(1000),
      makeUserPrompt: (chunk) => chunk,
      models: ['model-a', 'model-b'],
      assignments: [{ model: 'model-a', kind: 'core' }, { model: 'model-b', kind: 'core' }],
      call: async () => 'ok',
      sleepFn: async (ms) => { waits2.push(ms); now2 += ms; },
      nowFn: () => now2,
      pacingBudget: 7500,
      log: () => {},
    });
    check('TPMペーシング: 別モデル同士は分間予算を共有せず待機しない', waits2.length === 0);
  }

  // --- 証拠添付（静的抽出） ---
  {
    const evidenceDiff = diffOf('lib/training-queue.js', [
      "+const { isTrainingActive } = require('./training');",
      '+function createTrainingQueue(store) {',
      '+  let trainingQueueTimer = null;',
      '+  if (isTrainingActive()) trainingQueueTimer = setTimeout(() => runGenerationRequest(store), 100);',
      '+  return createTrainingQueue;',
      '+}',
      '+module.exports = { createTrainingQueue };',
    ]);
    const evidence = buildEvidence(evidenceDiff);
    const table = formatEvidenceForChunk(evidenceDiff, evidence);
    check('証拠: function定義・変数定義・引数が定義確認になる',
      table.includes('createTrainingQueue: 定義確認')
      && table.includes('trainingQueueTimer: 定義確認')
      && table.includes('store: 定義確認'));
    check('証拠: require分割代入がimport確認、module.exportsがexport確認になる',
      table.includes('isTrainingActive: import確認')
      && table.includes('export確認'));
    check('証拠: 差分範囲で確認できない識別子は未確認で、実在とも未定義とも断定しない',
      /未確認（差分範囲では定義・importを確認できない）: [^\n]*runGenerationRequest/.test(table)
      && !table.includes('runGenerationRequest: 定義確認')
      && table.includes('未定義と断定しない'));
    // 削除行だけにある定義は実在扱いにしない
    const removedDiff = diffOf('lib/a.js', [
      '-function removedHelper() {}',
      '+removedHelper();',
    ]);
    const removedTable = formatEvidenceForChunk(removedDiff, buildEvidence(removedDiff));
    check('証拠: 削除行だけの定義は定義確認にならず未確認になる',
      !removedTable.includes('removedHelper: 定義確認')
      && /未確認[^\n]*removedHelper/.test(removedTable));
    // 文脈行の定義は実在として拾う
    const contextDiff = diffOf('lib/a.js', [
      ' function existingHelper() {}',
      '+existingHelper();',
    ]);
    check('証拠: 文脈行の定義は定義確認になる',
      formatEvidenceForChunk(contextDiff, buildEvidence(contextDiff))
        .includes('existingHelper: 定義確認'));
    // コードでない分割には証拠を付けずトークンを消費しない
    const docDiff = diffOf('README.md', ['+説明文です']);
    check('証拠: ドキュメントだけの分割には証拠表を付けない',
      formatEvidenceForChunk(docDiff, buildEvidence(docDiff)) === '');
    check('証拠: テスト要約があれば添付される',
      formatEvidenceForChunk(docDiff, buildEvidence(docDiff), 'unit: 53件パス')
        .includes('テスト実行結果') && formatEvidenceForChunk(docDiff, buildEvidence(docDiff), 'unit: 53件パス').includes('53件パス'));
  }

  // --- 注入選択 ---
  {
    const libSel = selectSkillNames(diffOf('lib/a.js', ['+const x = 1;']));
    check('注入選択: 本体コード差分では知識共有・UI系を外し、姿勢・チェックリスト・検証は残す',
      libSel.names.includes('review-stance.md')
      && libSel.names.includes('failure-checklist.md')
      && libSel.names.includes('defect-verification.md')
      && libSel.skipped.includes('knowledge-sharing.md')
      && libSel.skipped.includes('design-review.md')
      && !libSel.fallback);
    const uiSel = selectSkillNames(diffOf('public/app.js', ['+const x = 1;']));
    check('注入選択: UI差分ではデザイン・操作性・WebKitを入れる',
      uiSel.names.includes('design-review.md')
      && uiSel.names.includes('usability-rules.md')
      && uiSel.names.includes('mobile-webkit-test.md'));
    const docSel = selectSkillNames(diffOf('README.md', ['+説明の追加です']));
    check('注入選択: ドキュメントだけの差分では姿勢のみに絞る',
      JSON.stringify(docSel.names) === JSON.stringify(['review-stance.md']));
    const riskDocSel = selectSkillNames(diffOf('README.md', ['+合言葉と同期の仕様を変更する']));
    check('注入選択: リスク経路の語があるドキュメントではチェックリスト等も入れる（安全側）',
      riskDocSel.names.includes('failure-checklist.md')
      && riskDocSel.names.includes('defect-verification.md'));
    const knowledgeSel = selectSkillNames(diffOf('knowledge/cards/foo.md', ['+知見']));
    check('注入選択: ナレッジ配下の差分では知識共有を入れる',
      knowledgeSel.names.includes('knowledge-sharing.md'));
    const unknownSel = selectSkillNames('+const x = 1;');
    check('注入選択: ファイルが判定できない差分は全スキル注入にフォールバックする',
      unknownSel.fallback && unknownSel.names.length === 7 && unknownSel.skipped.length === 0);
    const unknownExtSel = selectSkillNames(diffOf('assets/model.bin', ['+binary']));
    check('注入選択: 未知拡張子だけの差分も全スキル注入にフォールバックする',
      unknownExtSel.fallback && unknownExtSel.names.length === 7);
    const report = loadSkillsWithReport({ local: false }, diffOf('lib/a.js', ['+const x = 1;']));
    check('注入選択: 削減量は従来動作との差で推定され正の値になる',
      report.savedTokensPerChunk > 0 && report.skipped.includes('knowledge-sharing.md'));
    const localReport = loadSkillsWithReport({ local: true }, diffOf('lib/a.js', ['+const x = 1;']));
    check('注入選択: ローカル経路は選択せず全スキル全文のまま',
      localReport.skipped.length === 0 && localReport.savedTokensPerChunk === 0
      && estimateTokens(localReport.text) > estimateTokens(report.text));
  }

  // --- 差分キャッシュ ---
  {
    check('キャッシュ可否: 通常は有効、--local/--no-cache/素材・秘密情報該当は無効',
      isCacheEnabled({}, { materialHits: [], secretHits: [] }) === true
      && isCacheEnabled({ local: true }, { materialHits: [], secretHits: [] }) === false
      && isCacheEnabled({ noCache: true }, { materialHits: [], secretHits: [] }) === false
      && isCacheEnabled({}, { materialHits: [{ file: 'x', category: 'y' }], secretHits: [] }) === false
      && isCacheEnabled({}, { materialHits: [], secretHits: ['APIキー'] }) === false);
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'double-check-cache-'));
    try {
      const cache = createReviewCache({ dir: tmpCache, enabled: true });
      const key = cacheKeyFor({ chunk: 'diff-a', system: 'sys', evidenceText: 'ev', model: 'm1' });
      check('キャッシュ: 未保存キーはミスになる', cache.get(key) === null);
      cache.set(key, ['レビュー結果'], 'm1');
      check('キャッシュ: 同じ差分・注入・証拠・モデルでヒットする',
        JSON.stringify(cache.get(key)) === JSON.stringify(['レビュー結果']));
      check('キャッシュ: 差分・注入・モデルが変われば別キーでミスになる',
        cache.get(cacheKeyFor({ chunk: 'diff-b', system: 'sys', evidenceText: 'ev', model: 'm1' })) === null
        && cache.get(cacheKeyFor({ chunk: 'diff-a', system: 'sys2', evidenceText: 'ev', model: 'm1' })) === null
        && cache.get(cacheKeyFor({ chunk: 'diff-a', system: 'sys', evidenceText: 'ev', model: 'm2' })) === null
        && cache.get(cacheKeyFor({ chunk: 'diff-a', system: 'sys', evidenceText: 'ev2', model: 'm1' })) === null);
      // 秘密情報らしき引用は伏せ字で保存される
      const secretKey = cacheKeyFor({ chunk: 'diff-secret', system: 'sys', model: 'm1' });
      cache.set(secretKey, [`引用: ${dummyKey}`], 'm1');
      const storedRaw = fs.readFileSync(path.join(tmpCache, `${secretKey}.json`), 'utf8');
      check('キャッシュ: 結果内の秘密情報らしき文字列は伏せ字で保存される',
        !storedRaw.includes(dummyKey));
      check('キャッシュ: 差分本文は保存されない',
        !storedRaw.includes('diff-secret'));
      // 無効キャッシュは書かず読まない（成人向け経路の代替確認）
      const disabled = createReviewCache({ dir: tmpCache, enabled: false });
      const disabledKey = cacheKeyFor({ chunk: 'diff-adult-path', system: 'sys', model: 'local' });
      disabled.set(disabledKey, ['結果'], 'local');
      check('キャッシュ: 無効時は保存も再利用もしない',
        disabled.get(disabledKey) === null
        && !fs.existsSync(path.join(tmpCache, `${disabledKey}.json`))
        && disabled.get(key) === null);
      // reviewChunks統合: ヒット時はAPIを呼ばない
      let callCount = 0;
      const hitResults = await reviewChunks({
        chunks: ['diff-a'], system: 'sys', makeUserPrompt: (c) => c,
        call: async () => { callCount += 1; return '新規結果'; },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
        models: ['m1'], assignments: [{ model: 'm1', kind: 'core' }],
        cache,
        cacheKeyForChunk: (chunk, model) => cacheKeyFor({ chunk, system: 'sys', evidenceText: 'ev', model }),
      });
      check('キャッシュ: ヒットした分割は送信せず前回結果を返す',
        callCount === 0 && JSON.stringify(hitResults) === JSON.stringify(['レビュー結果']));
      // ミス時は送信して保存し、次回ヒットする
      let missCalls = 0;
      const missOptions = {
        chunks: ['diff-new'], system: 'sys', makeUserPrompt: (c) => c,
        call: async () => { missCalls += 1; return '新規レビュー'; },
        sleepFn: async () => {}, pacingBudget: 1000000000, log: () => {},
        models: ['m1'], assignments: [{ model: 'm1', kind: 'core' }],
        cache,
        cacheKeyForChunk: (chunk, model) => cacheKeyFor({ chunk, system: 'sys', evidenceText: 'ev', model }),
      };
      const firstRun = await reviewChunks(missOptions);
      const secondRun = await reviewChunks(missOptions);
      check('キャッシュ: ミス時は送信・保存し、同じ分割の次回は再送しない',
        missCalls === 1 && firstRun[0] === '新規レビュー' && secondRun[0] === '新規レビュー');
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  }

  assert.strictEqual(failures, 0, `${failures}件失敗`);
  console.log('review-guard: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
