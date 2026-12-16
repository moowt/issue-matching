# Prompt Bench

同一のシステムプロンプト・ユーザープロンプト・パラメータを固定してN回繰り返し実行し、出力のばらつきを検証するツールです。ビルド不要の静的ページ(`index.html` + `bench-core.js`)で、GitHub Pages上でそのまま動作します。サーバーは使わず、ブラウザから直接OpenAI互換APIを叩きます。

画面で定義した内容は「実行プラン」(JSON)として保存でき、同じプランをClaude Code等からCLI(`cli.js`)でN回実行することもできます。

| ファイル | 役割 |
|---|---|
| `index.html` | 画面 |
| `bench-core.js` | リクエスト・集計・レポート生成の共通ロジック(画面とCLIで共用) |
| `cli.js` | CLI(Node.js 18以上、依存パッケージなし) |
| `plans/` | 実行プランの例 |

## 使い方

### 0. 実行プランの保存・読み込み
- ページ上部の「実行プラン」から、画面の設定内容(接続先・モデル・プロンプト・パラメータ・推論設定・評価オプション)をJSONファイルとして保存/読み込みできます。**APIキーは保存されません**
- 「JSONエクスポート」した結果ファイルを読み込んだ場合も、その実行に使ったプランが復元されます(旧形式のエクスポートにも対応)
- 保存したプランはそのまま下記のCLIに渡せます。「CLIコマンドをコピー」で実行コマンドの雛形をコピーできます

### 1. 接続設定
- 「プロバイダプリセット」でOpenRouter(既定) / Groq / Together AI / Alibaba Cloud Model Studio(Qwen公式) / カスタムを選択すると、Base URL・候補モデル・推論の送信形式が自動設定されます。「OpenAI互換API」はリクエスト形式が同じという意味で、APIキーはプロバイダ間で共通ではないため、各プロバイダのサイトで個別に発行してください
- 「API キー」は必須項目です。入力するまで「モデル一覧を取得」「実行」ボタンは押せません。ブラウザのJS変数上にのみ保持され、localStorage等への保存は行いません
- 「モデル一覧を取得」を押すと、そのアカウントが実際に使えるモデルIDを取得できます

### 2. プロンプト
- システムプロンプト(任意)とユーザープロンプトを入力します

### 3. パラメータ
- **temperature**(既定値`0`=決定論的)が主に調整するパラメータで、それ以外は基本的に触らなくてよい設計です
- 繰り返し回数(1〜30)・同時実行数(1〜10、レート制限を考慮し既定は1)
- **ストリーミングで受信する**: 有効にすると生成中の出力をリアルタイムに表示します。出力が大きい場合、非ストリーミングだと1回の巨大なレスポンスを待つ間にプロバイダ/経路側のタイムアウトで途中までしか受信できないことがありますが、ストリーミングはデータが継続的に流れるためこの問題を避けやすくなります
- **推論(reasoning / thinking)**: 下記「推論の設定」を参照
- **+ 詳細パラメータ**(top_p / max_tokens / Structured Output): それぞれチェックを入れたときだけリクエストに含まれます。未指定のままならモデル/プロバイダ側の既定値が使われます
  - `max_tokens`を未指定のままにすると、プロバイダによっては1リクエストあたりのレート制限判定(例: Groqの分単位トークン上限)にモデルの既定最大出力が使われ、常に「リクエストが大きすぎる」扱いになることがあります。無料枠などタイトなレート制限に当たる場合は、小さめの値を明示的に指定してみてください
  - Structured Output: JSONモード(`json_object`)またはJSON Schema(`json_schema`・厳密)を指定できます。スキーマ入力欄には例とツールチップがあります

#### 推論の設定
推論は次の2つの概念に分けて指定します。

| 概念 | 選択肢 |
|---|---|
| 推論するか | 指定しない(何も送らずモデル既定) / ON / OFF |
| ONのときの思考量(effort) | 指定しない / low / medium / high / xhigh |

プロバイダによってこれを表すリクエストのフィールドが異なるため、「送信形式」で変換方法を選びます(プリセット選択で自動切替。実際の送信内容は画面にプレビュー表示されます)。

| 送信形式 | ON | OFF | effort |
|---|---|---|---|
| OpenRouter形式(OpenRouter) | `reasoning: {enabled: true, effort}` | `reasoning: {enabled: false}` | 送信 |
| `reasoning_effort`(OpenAI / Groq / Together / vLLMのgpt-oss) | `reasoning_effort: <effort>`(effort未指定なら何も送らない) | `reasoning_effort: "none"` | 送信 |
| `enable_thinking`(Qwen公式API / Alibaba Cloud Model Studio) | `enable_thinking: true` (+ `reasoning_effort: <effort>`) | `enable_thinking: false` | 送信 |
| `chat_template_kwargs`(vLLM / SGLang / llama.cpp等でセルフホストしたQwen) | `chat_template_kwargs: {enable_thinking: true, reasoning_effort: <effort>}` | `chat_template_kwargs: {enable_thinking: false}` | 送信 |

- **Qwen3.8 / Qwen4系(qwen3.8-27b、qwen3.8-flash、qwen4-max、Qwen4-35B-A3B等)のeffortは xhigh / medium / low の3段階で、highはありません**。既定はxhighで思考トークンが非常に多くなりがちなので、明示的に指定するのがおすすめです。モデル名からQwen3.8 / Qwen4系と判断できる場合、highを選ぶと警告を表示します
- Qwen3以前(qwen3-32b等)はeffortに対応していません(ON/OFFのみ)

- 推論をOFFにできないモデル(gpt-oss等)でOFFを指定すると、エラーまたは無視されることがあります。Groqの`qwen/qwen3-32b`は`reasoning_effort`に`none`/`default`しか受け付けないため、low/medium/highはエラーになります
- 応答に含まれる思考内容(`reasoning` / `reasoning_content`)は各実行カードの「思考内容」に表示され、サマリーの「思考あり実行数」で実際に推論がON/OFFになったかを確認できます
- JSON検証では、セルフホストのQwen3が本文先頭に出力する`<think>…</think>`ブロックを除外して判定します

### 4. 評価オプション(任意)
- **LLM-as-Judge**: 採点基準(rubric)を書くと、各出力を1〜10点で自動採点します。本文の実行が全件終わってから採点フェーズに入るため、本文の結果は採点を待たずに順次表示されます
- **Embedding類似度**: 出力同士のコサイン類似度でばらつきを定量化します。Groqはembeddingsエンドポイントを提供していないため、別途OpenAI等のBase URL・APIキー・モデルを指定してください
- **傾向分析**: N個の出力すべてを1回のLLM呼び出しでまとめて読ませ、「共通する内容」「分岐している内容とその内訳」「分岐が表現の違いか、結論が変わる実質的な違いか」を文章で要約させます。テスターが再現性の問題を判断する補助として使えます
- **出力のJSON形式を検証する**: LLM呼び出しなしで、各出力をその場でパースし、「途中で切れていないか」「同じキーが複数出現していないか」(JSON.parseは重複キーを無言で上書きするため専用パーサーで検出)をチェックします

### 5. 実行・結果確認
- 「実行」で開始、「停止」でいつでも中断できます(レート制限で待機中でも即座に中断されます)
- 429(レート制限)は自動的にリトライされ、諦めずに待ち続けます(Stopボタンでのみキャンセル可能)。429と混同しやすい413(Request too large)は待っても解決しないエラーで、`max_tokens`を明示的に小さくするなどリクエスト自体を縮める必要があります
- 実行結果は完了したものから順次カードに表示されます(全件・Judge・Embedding・傾向分析がすべて終わるまで待つ必要はありません)
- 各実行カードのバッジ(ⓘアイコンで説明表示): 合計レイテンシ / (ストリーミング時のみ)初回トークンまでの時間 / prompt・completion・totalトークン数 / プロンプトキャッシュヒット数(対応プロバイダのみ) / finish_reason / 残TPM(対応プロバイダのみ) / JSON検証結果
- サマリーには成功数・異なる出力の種類数・平均レイテンシ・平均トークン数・思考あり実行数・Judge平均スコア・Embedding平均類似度・JSON妥当率と、推移グラフ・類似度ヒートマップが表示されます
- 「結果をコピー」でMarkdownレポートをクリップボードにコピー、「JSONエクスポート」で生データをファイル保存できます

## Claude Code / CLIから実行する

画面で保存した実行プランを、ターミナルやClaude Codeから同じ内容でN回実行できます。リクエストの組み立て・集計・レポートは画面と同じコード(`bench-core.js`)を使います。リポジトリにはClaude Code用のスキル(`.claude/skills/prompt-bench/SKILL.md`)も含まれているので、Claude Codeに「このプランを推論ON/OFFで10回ずつ実行して比較して」のように頼めます。

```bash
# APIキーは環境変数から(プランには含まれない)
export OPENROUTER_API_KEY=sk-or-...
node docs/prompt-bench/cli.js --plan my-plan.json            # プランどおりに実行
node docs/prompt-bench/cli.js --plan my-plan.json --n 20     # 回数だけ変える
node docs/prompt-bench/cli.js --plan my-plan.json --reasoning off --dry-run   # 送信内容だけ確認

# 推論 OFF / ON(effort別) の比較
node docs/prompt-bench/cli.js --plan my-plan.json --reasoning off --out results/off
for e in low medium xhigh; do   # Qwen3.8/4系の場合（gpt-oss等なら low medium high）
  node docs/prompt-bench/cli.js --plan my-plan.json --reasoning on --effort $e --out results/on-$e
done
```

- APIキーの探索順: `--api-key-env`で指定した変数 → `PROMPT_BENCH_API_KEY` → プロバイダ別(`OPENROUTER_API_KEY` / `GROQ_API_KEY` / `TOGETHER_API_KEY` / `DASHSCOPE_API_KEY`)。Embedding用は `PROMPT_BENCH_EMB_API_KEY` → `OPENAI_API_KEY`
- 出力: `<out>.json`(画面の「JSONエクスポート」と同形式。画面で読み込むとプランを復元)と `<out>.md`(「結果をコピー」と同じMarkdownレポート)。`--out`省略時は `./prompt-bench-results/<プラン名>-<日時>`
- 主なオプション: `--n` `--concurrency` `--model` `--provider` `--base-url` `--temperature` `--max-tokens` `--reasoning` `--effort` `--reasoning-format` `--stream/--no-stream` `--set key=value`(任意項目の上書き。`@file`でファイル内容) `--json`(サマリーをJSONで標準出力) `--print-outputs` `--dry-run`。詳細は `node docs/prompt-bench/cli.js --help`
- 繰り返し回数の上限は画面30回、CLI500回です
- Ctrl-Cで中断すると、それまでの結果を保存して終了します
- 社内プロキシ経由の環境では、Node.js 22.21以上/24以上で `NODE_USE_ENV_PROXY=1` を付けると `HTTPS_PROXY` が使われます

### 実行プランのJSON形式

画面の「プランを保存」で作るのが基本ですが、手書きする場合は必要な項目だけでも構いません(不足分は既定値で補われます)。

```json
{
  "kind": "prompt-bench-plan", "version": 1,
  "name": "qwen3-32b 推論ON/high",
  "provider": "openrouter", "baseUrl": "https://openrouter.ai/api/v1", "model": "qwen/qwen3-32b",
  "systemPrompt": "...", "userPrompt": "...",
  "temperature": 0, "repeatN": 5, "concurrency": 1, "streaming": true, "warmup": false,
  "topP": { "enabled": false, "value": 1 },
  "maxTokens": { "enabled": true, "value": 8000 },
  "reasoning": { "mode": "on", "effort": "high", "format": "openrouter" },
  "structuredOutput": { "enabled": false, "mode": "json_object", "schemaName": "output", "strict": true, "schema": null },
  "judge": { "enabled": false, "rubric": "...", "model": "" },
  "embedding": { "enabled": false, "baseUrl": "https://api.openai.com/v1", "model": "text-embedding-3-small" },
  "trend": { "enabled": false, "model": "" },
  "jsonCheck": true
}
```

- `reasoning.mode`: `default` / `on` / `off`、`reasoning.effort`: `""` / `low` / `medium` / `high` / `xhigh`、`reasoning.format`: `openrouter` / `reasoning_effort` / `enable_thinking` / `chat_template_kwargs`
- 省略記法: `"reasoning": "off"`、`"maxTokens": 8000`、`"topP": 0.9`、`"judge": {"rubric": "..."}`(`enabled`省略時は有効扱い)。`provider`だけ書くと`baseUrl`と`reasoning.format`はプリセットから補われます
- 例: `plans/example-qwen-reasoning.json`

## 既知の制約
- ブラウザから直接プロバイダのAPIへリクエストするため、Origin制限のあるプロバイダでは失敗する場合があります(その場合はプロキシ経由での呼び出しが必要です)
- APIキーはページを閉じると消去されます(実行プランにも保存されません)
- このツール自体はリクエストにタイムアウトを設けていません。長時間かかったり途中で切れたりする場合は、プロバイダ/経路側の制限が原因である可能性が高く、ストリーミングを有効にすると回避しやすくなります
- プロンプトキャッシュ(同一プレフィックスの再利用)はGroq等のプロバイダ側で自動的に行われるものです。本ツールから明示的に有効化する設定はありません(ヒットした場合はキャッシュ:Nバッジで確認できます)
