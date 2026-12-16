---
name: prompt-bench
description: Prompt Bench の実行プラン（docs/prompt-bench の画面で保存したJSON）を CLI で N 回実行し、出力のばらつき・推論(reasoning) ON/OFF・effort の違いを検証する。「プロンプトをN回実行」「再現性を検証」「prompt bench」「qwenの推論ON/OFFを比較」などの依頼で使う。
---

# Prompt Bench CLI

画面（`docs/prompt-bench/index.html`）と同じロジック（`docs/prompt-bench/bench-core.js`）で、実行プランを N 回実行する。Node 18+、依存なし。

## 基本

```bash
node docs/prompt-bench/cli.js --plan <plan.json> [--n 10] [--out results/xxx]
```

- プランは画面の「プランを保存」で作った JSON。結果の JSON エクスポート（`prompt-bench-result`）を渡しても、その時のプランで再実行できる
- API キーは環境変数から読む（プランには含まれない）: `PROMPT_BENCH_API_KEY` → プロバイダ別（`OPENROUTER_API_KEY` / `GROQ_API_KEY` / `TOGETHER_API_KEY` / `DASHSCOPE_API_KEY`）。別名なら `--api-key-env NAME`。キーが無ければユーザーに設定を依頼し、値をチャットに貼らせない
- 結果は `<out>.json`（画面で読み込むとプランを復元できる）と `<out>.md`（Markdownレポート）。既定は `./prompt-bench-results/<プラン名>-<日時>`
- 機械処理したいときは `--json`（標準出力にサマリーJSON）、本文も見たいときは `--print-outputs`
- まず `--dry-run` で実際に送るリクエストボディ（API キー除く）を確認するとよい。特に推論設定の変換結果

## 推論（reasoning）の指定

推論は2つの概念に分かれる:

| 概念 | 値 | CLI |
|---|---|---|
| 推論するか | `default`（何も送らない）/ `on` / `off` | `--reasoning on` |
| ONのときの思考量 | なし / `low` / `medium` / `high` / `xhigh` | `--effort medium`（`none` で未指定） |

プロバイダごとの送信形式（`--reasoning-format`、`--provider` を指定すると自動で切替）:

| format | ON | OFF | effort |
|---|---|---|---|
| `openrouter` | `reasoning:{enabled:true, effort}` | `reasoning:{enabled:false}` | 送る |
| `reasoning_effort`（OpenAI/Groq/Together） | `reasoning_effort:<effort>`（effort無しなら何も送らない） | `reasoning_effort:"none"` | 送る |
| `enable_thinking`（Qwen公式/Model Studio） | `enable_thinking:true` + `reasoning_effort` | `enable_thinking:false` | 送る |
| `chat_template_kwargs`（vLLM/SGLang/llama.cppのQwen） | `chat_template_kwargs:{enable_thinking:true, reasoning_effort}` | `...{enable_thinking:false}` | 送る |

Qwen3.8 / Qwen4系（qwen3.8-27b、qwen3.8-flash、qwen4-max 等）の effort は **xhigh / medium / low**（high なし、既定 xhigh）。Qwen3以前は ON/OFF のみ。
Qwen3.8/4 の effort 比較は `for e in low medium xhigh` で回す。

## よく使う形

```bash
# 推論 OFF / ON(low|medium|high) を同じプランで比較
node docs/prompt-bench/cli.js --plan p.json --reasoning off --out results/off
for e in low medium xhigh; do   # Qwen3.8/4系。gpt-oss等なら low medium high
  node docs/prompt-bench/cli.js --plan p.json --reasoning on --effort $e --out results/on-$e
done

# 任意の項目を上書き（値はJSON解釈、@file でファイル内容）
node docs/prompt-bench/cli.js --plan p.json --set userPrompt=@prompt.txt --set judge.enabled=true --set temperature=0.7
```

プランを新規に手書きする場合は最小限でよい（不足分は既定値で補われる）:

```json
{ "provider": "openrouter", "model": "qwen/qwen3-32b", "userPrompt": "...", "repeatN": 5,
  "reasoning": { "mode": "on", "effort": "high" }, "maxTokens": 8000, "jsonCheck": true }
```

完全な例: `docs/prompt-bench/plans/example-qwen-reasoning.json`。全オプションは `node docs/prompt-bench/cli.js --help`。

## 結果の読み方

サマリーの「異なる出力の種類数」「思考あり実行数（推論が実際にON/OFFになったかの確認）」「平均思考トークン」「JSON妥当」「Judge平均」を見る。推論OFFを指定したのに思考ありが0でない場合は、そのモデル/プロバイダがOFFに対応していない可能性がある。
