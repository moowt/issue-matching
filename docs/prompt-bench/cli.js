#!/usr/bin/env node
// Prompt Bench CLI — runs a saved plan (the JSON from the page's 「プランを保存」)
// N times from the terminal / Claude Code, with exactly the same request
// logic as the page (bench-core.js). Node 18+, no dependencies.
'use strict';

const fs = require('fs');
const path = require('path');
const PB = require('./bench-core.js');

const HELP = `Prompt Bench CLI — 画面で保存した実行プランをN回実行する

使い方:
  node docs/prompt-bench/cli.js --plan <plan.json> [オプション]

プラン:
  --plan <file>            実行プラン（画面の「プランを保存」で作ったJSON、または結果のJSONエクスポート）。
                           複数指定すると順番に実行します

上書きオプション（プランの値をこの実行だけ置き換え）:
  --n <回数>               繰り返し回数（CLIの上限は500）
  --concurrency <数>       同時実行数（1〜10）
  --model <id>             モデル
  --provider <key>         groq / openrouter / together / dashscope / custom（Base URLと推論の送信形式も切替）
  --base-url <url>         Base URL
  --temperature <値>
  --max-tokens <値>        max_tokens を指定（"none" で未指定に戻す）
  --reasoning <mode>       default / on / off
  --effort <level>         low / medium / high / xhigh / none（none = effort未指定。Qwen3.8/4系は xhigh/medium/low）
  --reasoning-format <f>   openrouter / reasoning_effort / enable_thinking / chat_template_kwargs
  --stream / --no-stream   ストリーミング受信の有無
  --set <key=value>        任意のプラン項目を上書き（例: --set judge.enabled=true, --set userPrompt=@prompt.txt）
                           値はJSONとして解釈し、失敗したら文字列。@file でファイル内容を読み込み

APIキー（画面と同様、プランには保存されません）:
  --api-key-env <NAME>     APIキーを読む環境変数名
                           省略時: PROMPT_BENCH_API_KEY → プロバイダ別（OPENROUTER_API_KEY / GROQ_API_KEY /
                           TOGETHER_API_KEY / DASHSCOPE_API_KEY）の順に探します
  --emb-api-key-env <NAME> Embedding用（省略時: PROMPT_BENCH_EMB_API_KEY → OPENAI_API_KEY）

出力:
  --out <path>             出力先のパス（拡張子なし）。<path>.json（結果。画面で読み込むとプランを復元）と
                           <path>.md（Markdownレポート）を書き出します
                           省略時: ./prompt-bench-results/<プラン名>-<日時>
  --no-files               ファイルを書き出さない
  --json                   標準出力にサマリーをJSONで出す（Claude Codeからの機械処理向け）
  --print-outputs          各実行の出力本文も標準出力に表示する
  --dry-run                APIを呼ばず、送信するリクエストボディ（APIキー除く）を表示して終了
  -q, --quiet              進捗表示を抑制
  -h, --help               このヘルプ

例:
  OPENROUTER_API_KEY=sk-or-... node docs/prompt-bench/cli.js --plan plans/qwen.json --n 10
  node docs/prompt-bench/cli.js --plan plans/qwen.json --reasoning off --dry-run
  for e in low medium high; do node docs/prompt-bench/cli.js --plan p.json --reasoning on --effort $e --out results/qwen-$e; done
`;

function parseArgs(argv) {
  const a = { plans: [], sets: [], stream: undefined };
  const takesValue = new Set(['--plan', '--n', '--concurrency', '--model', '--provider', '--base-url', '--temperature', '--max-tokens',
    '--reasoning', '--effort', '--reasoning-format', '--set', '--api-key-env', '--emb-api-key-env', '--out']);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let val;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0 && takesValue.has(arg.slice(0, eq))) { val = arg.slice(eq + 1); arg = arg.slice(0, eq); }
    if (takesValue.has(arg) && val === undefined) {
      val = argv[++i];
      if (val === undefined) throw new Error(`${arg} には値が必要です`);
    }
    switch (arg) {
      case '-h': case '--help': a.help = true; break;
      case '--plan': a.plans.push(val); break;
      case '--set': a.sets.push(val); break;
      case '--n': a.n = val; break;
      case '--concurrency': a.concurrency = val; break;
      case '--model': a.model = val; break;
      case '--provider': a.provider = val; break;
      case '--base-url': a.baseUrl = val; break;
      case '--temperature': a.temperature = val; break;
      case '--max-tokens': a.maxTokens = val; break;
      case '--reasoning': a.reasoning = val; break;
      case '--effort': a.effort = val; break;
      case '--reasoning-format': a.reasoningFormat = val; break;
      case '--stream': a.stream = true; break;
      case '--no-stream': a.stream = false; break;
      case '--api-key-env': a.apiKeyEnv = val; break;
      case '--emb-api-key-env': a.embApiKeyEnv = val; break;
      case '--out': a.out = val; break;
      case '--no-files': a.noFiles = true; break;
      case '--json': a.json = true; break;
      case '--print-outputs': a.printOutputs = true; break;
      case '--dry-run': a.dryRun = true; break;
      case '-q': case '--quiet': a.quiet = true; break;
      default:
        if (!arg.startsWith('-') && !a.plans.length) { a.plans.push(arg); break; }
        throw new Error(`不明な引数です: ${arg}（--help で使い方を表示）`);
    }
  }
  return a;
}

function parseSetValue(raw, baseDir) {
  if (raw.startsWith('@')) return fs.readFileSync(path.resolve(baseDir, raw.slice(1)), 'utf8');
  try { return JSON.parse(raw); } catch { return raw; }
}

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] === null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}

function applyOverrides(raw, a) {
  // Work on the normalized plan so that shorthand / partial plans are expanded
  // before individual fields are overridden.
  const plan = PB.normalizePlan(raw);
  if (a.provider) {
    const preset = PB.PROVIDER_PRESETS[a.provider];
    if (!preset) throw new Error(`--provider は ${Object.keys(PB.PROVIDER_PRESETS).join(' / ')} のいずれかです`);
    plan.provider = a.provider;
    if (preset.baseUrl) plan.baseUrl = preset.baseUrl;
    plan.reasoning.format = preset.reasoningFormat;
    if (!a.model && preset.defaultModel) plan.model = preset.defaultModel;
  }
  if (a.n !== undefined) plan.repeatN = parseInt(a.n, 10);
  if (a.concurrency !== undefined) plan.concurrency = parseInt(a.concurrency, 10);
  if (a.model) plan.model = a.model;
  if (a.baseUrl) plan.baseUrl = a.baseUrl;
  if (a.temperature !== undefined) plan.temperature = parseFloat(a.temperature);
  if (a.maxTokens !== undefined) plan.maxTokens = a.maxTokens === 'none' ? { ...plan.maxTokens, enabled: false } : { enabled: true, value: parseInt(a.maxTokens, 10) };
  if (a.reasoning) plan.reasoning.mode = a.reasoning;
  if (a.effort) plan.reasoning.effort = a.effort === 'none' ? '' : a.effort;
  if (a.reasoningFormat) plan.reasoning.format = a.reasoningFormat;
  if (a.stream !== undefined) plan.streaming = a.stream;
  for (const s of a.sets) {
    const eq = s.indexOf('=');
    if (eq <= 0) throw new Error(`--set は key=value 形式で指定してください: ${s}`);
    setPath(plan, s.slice(0, eq), parseSetValue(s.slice(eq + 1), process.cwd()));
  }
  return PB.normalizePlan(plan); // re-validate after overrides
}

function resolveKey(explicitEnv, candidates) {
  if (explicitEnv) {
    const v = process.env[explicitEnv];
    return v ? { key: v.trim(), from: explicitEnv } : { key: '', from: explicitEnv };
  }
  for (const name of candidates.filter(Boolean)) {
    if (process.env[name]) return { key: process.env[name].trim(), from: name };
  }
  return { key: '', from: null };
}

function timestamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function slug(s) {
  return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}

function fmtMs(v) { return v == null ? '-' : `${Math.round(v)}ms`; }

async function runOne(planFile, a, log) {
  const raw = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const plan = applyOverrides(raw, a);
  const preset = PB.PROVIDER_PRESETS[plan.provider] || {};

  const { key: apiKey, from: keyFrom } = resolveKey(a.apiKeyEnv, ['PROMPT_BENCH_API_KEY', preset.apiKeyEnv]);
  const { key: embApiKey } = resolveKey(a.embApiKeyEnv, ['PROMPT_BENCH_EMB_API_KEY', 'OPENAI_API_KEY']);

  const prepared = PB.preparePlan(plan, { apiKey: apiKey || (a.dryRun ? 'dry-run' : ''), embApiKey: embApiKey || (a.dryRun ? 'dry-run' : ''), maxRepeat: 500 });
  if (prepared.error) {
    if (!apiKey && !a.dryRun) {
      const names = a.apiKeyEnv ? [a.apiKeyEnv] : ['PROMPT_BENCH_API_KEY', preset.apiKeyEnv].filter(Boolean);
      throw new Error(`APIキーが見つかりません。環境変数 ${names.join(' または ')} を設定するか、--api-key-env で変数名を指定してください`);
    }
    throw new Error(prepared.error);
  }
  for (const w of prepared.reasoningWarnings) log(`[warn] 推論設定: ${w}`);

  const label = plan.name || path.basename(planFile, '.json');
  if (a.dryRun) {
    const body = PB.buildRequestBody(plan, prepared);
    const info = { plan: label, baseUrl: plan.baseUrl, endpoint: `${PB.normalizeBase(plan.baseUrl)}/chat/completions`, repeatN: prepared.n, concurrency: prepared.concurrency, reasoning: PB.describeReasoning(plan.reasoning), requestBody: body };
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    return { ok: true };
  }

  log(`▶ ${label}: ${plan.model} @ ${plan.baseUrl} × ${prepared.n}回（同時${prepared.concurrency}）  推論: ${PB.describeReasoning(plan.reasoning)}  キー: $${keyFrom}`);

  const controllers = new Map();
  let stopped = false;
  const onSigint = () => {
    if (stopped) process.exit(130);
    stopped = true;
    log('\n中断します（もう一度 Ctrl-C で強制終了）。ここまでの結果を保存します…');
    controllers.forEach(c => c.abort());
  };
  process.on('SIGINT', onSigint);

  let lastPhaseLine = '';
  let mainDone = 0;
  let session;
  try {
    session = await PB.executeBench(plan, {
      apiKey, embApiKey, prepared, controllers,
      isStopped: () => stopped,
      onPhase: (key, done, total, suffix, phases) => {
        const idx = phases.indexOf(key);
        // Per-run lines already show main-phase progress; only surface its rate-limit waits.
        if (key === 'main' && suffix === undefined) { mainDone = done; return; }
        const sfx = suffix ?? (total ? `${done}/${total}` : '');
        const line = `  [${idx + 1}/${phases.length}] ${PB.PHASE_LABEL[key]}${sfx ? ': ' + sfx : ''}`;
        if (line !== lastPhaseLine) { lastPhaseLine = line; log(line); }
      },
      onRun: (i, s) => {
        const r = s.runs[i];
        if (r.streaming) return;
        if (r.judge && !r.error) {
          log(`    #${i + 1} judge: ${r.judge.error ? 'エラー ' + r.judge.error : r.judge.score + '/10'}`);
          return;
        }
        if (r.error) { log(`    #${i + 1} (${mainDone}/${prepared.n})  エラー: ${r.error}`); return; }
        const u = r.usage || {};
        const rt = u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens;
        const bits = [fmtMs(r.latencyMs), `out:${u.completion_tokens ?? '-'}tok`];
        if (rt) bits.push(`思考:${rt}tok`);
        else if (r.reasoning) bits.push(`思考:${r.reasoning.length}文字`);
        if (r.finishReason) bits.push(`finish:${r.finishReason}`);
        if (r.jsonCheck) bits.push(r.jsonCheck.looksLikeJson ? (r.jsonCheck.valid ? 'JSON:OK' : 'JSON:NG') : 'JSON対象外');
        log(`    #${i + 1} (${mainDone}/${prepared.n})  ${bits.join('  ')}`);
      },
      onMessage: (text, type) => log(`[${type}] ${text}`),
    });
  } finally {
    process.removeListener('SIGINT', onSigint);
  }

  const summary = PB.summarize(session);
  let files = null;
  if (!a.noFiles) {
    const outBase = a.out
      ? (a.plans.length > 1 ? `${a.out}-${slug(label)}` : a.out)
      : path.join('prompt-bench-results', `${slug(label) || 'plan'}-${timestamp()}`);
    fs.mkdirSync(path.dirname(path.resolve(outBase)), { recursive: true });
    const jsonPath = `${outBase}.json`;
    const mdPath = `${outBase}.md`;
    fs.writeFileSync(jsonPath, JSON.stringify(PB.buildExportPayload(session), null, 2) + '\n');
    fs.writeFileSync(mdPath, PB.generateMarkdownReport(session) + '\n');
    files = { json: jsonPath, markdown: mdPath };
  }

  if (a.printOutputs) {
    session.runs.forEach((r, i) => {
      process.stdout.write(`\n===== #${i + 1} =====\n`);
      if (r.reasoning) process.stdout.write(`--- 思考 ---\n${r.reasoning}\n--- 出力 ---\n`);
      process.stdout.write((r.error ? `エラー: ${r.error}` : (r.output ?? '')) + '\n');
    });
  }

  if (a.json) {
    process.stdout.write(JSON.stringify({ plan: label, model: plan.model, reasoning: PB.describeReasoning(plan.reasoning), stopped: session.stopped, summary, files, trendAnalysis: session.trendResult }, null, 2) + '\n');
  } else {
    const lines = [
      '',
      `■ ${label}${session.stopped ? '（中断）' : ''}`,
      `  成功: ${summary.succeeded}/${summary.total}   異なる出力: ${summary.distinctOutputs}種類`,
      `  平均レイテンシ: ${fmtMs(summary.latencyMeanMs)}   平均出力トークン: ${summary.completionTokensMean != null ? Math.round(summary.completionTokensMean) : '-'}`,
    ];
    if (plan.reasoning.mode !== 'default' || summary.withReasoning) {
      lines.push(`  思考あり: ${summary.withReasoning}/${summary.succeeded}${summary.reasoningTokensMean != null ? `   平均思考トークン: ${Math.round(summary.reasoningTokensMean)}` : ''}`);
    }
    if (summary.judgeScoreMean != null) lines.push(`  Judge平均: ${summary.judgeScoreMean.toFixed(2)}（σ=${summary.judgeScoreStd.toFixed(2)}）`);
    if (summary.embeddingSimilarityMean != null) lines.push(`  Embedding平均類似度: ${summary.embeddingSimilarityMean.toFixed(4)}`);
    if (summary.jsonValid != null) lines.push(`  JSON妥当: ${summary.jsonValid}/${summary.succeeded}`);
    if (session.trendResult) lines.push('', '  傾向分析:', ...(session.trendResult.error ? [`  エラー: ${session.trendResult.error}`] : session.trendResult.text.split('\n').map(l => '  ' + l)));
    if (files) lines.push('', `  結果: ${files.json}`, `  レポート: ${files.markdown}`);
    process.stdout.write(lines.join('\n') + '\n');
  }
  return { ok: summary.succeeded > 0 && !session.stopped, stopped: session.stopped };
}

async function main() {
  let a;
  try { a = parseArgs(process.argv.slice(2)); }
  catch (e) { process.stderr.write(e.message + '\n'); process.exit(2); }
  if (a.help || !a.plans.length) {
    process.stdout.write(HELP);
    process.exit(a.help ? 0 : 2);
  }
  if (typeof fetch !== 'function') {
    process.stderr.write('Node.js 18以上が必要です（fetchが使えません）\n');
    process.exit(2);
  }
  const log = a.quiet ? () => {} : (msg) => process.stderr.write(msg + '\n');
  let failed = 0;
  for (const planFile of a.plans) {
    try {
      const res = await runOne(planFile, a, log);
      if (!res.ok) failed++;
      if (res.stopped) break;
    } catch (e) {
      failed++;
      process.stderr.write(`✖ ${planFile}: ${PB.describeError(e)}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
