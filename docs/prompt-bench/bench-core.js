// Prompt Bench core — shared by the browser UI (index.html) and the Node CLI
// (cli.js) so that a plan executed from Claude Code behaves exactly like one
// executed from the page. No dependencies; needs fetch / AbortController /
// TextDecoder / performance (browsers, Node 18+).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PromptBench = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const IS_BROWSER = typeof window !== 'undefined' && typeof document !== 'undefined';

  // ─── Utilities ─────────────────────────────────────────────────────────────

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (!signal) return;
      if (signal.aborted) { clearTimeout(t); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); return; }
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
  }

  function cosSim(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const d = Math.sqrt(na) * Math.sqrt(nb);
    return d === 0 ? 0 : dot / d;
  }

  function mean(arr) { return arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0; }
  function stdDev(arr) { const m = mean(arr); return Math.sqrt(mean(arr.map(v => (v - m) ** 2))); }
  function normalizeBase(url) { return String(url || '').trim().replace(/\/+$/, ''); }
  function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function clampInt(v, lo, hi, fallback) {
    const n = parseInt(v, 10);
    return Math.max(lo, Math.min(hi, isNaN(n) ? fallback : n));
  }

  function describeError(e) {
    if (e instanceof TypeError) {
      if (IS_BROWSER) {
        return `${e.message}（CORSブロックまたはネットワークエラーの可能性があります。プロバイダがブラウザからの直接リクエストを許可していない場合、プロキシ経由での呼び出しが必要です）`;
      }
      const cause = e.cause && (e.cause.code || e.cause.message);
      return `${e.message}${cause ? ` (${cause})` : ''}（ネットワークエラー。Base URL・ネットワーク到達性・プロキシ設定を確認してください）`;
    }
    return (e && e.message) || String(e);
  }

  // ─── Provider presets ──────────────────────────────────────────────────────
  // reasoningFormat: how the provider expects the reasoning ON/OFF + effort
  // settings to be expressed in the request body (see REASONING_FORMATS).

  const PROVIDER_PRESETS = {
    groq: {
      label: 'Groq（低コスト）',
      baseUrl: 'https://api.groq.com/openai/v1',
      models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3-32b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
      defaultModel: 'openai/gpt-oss-120b',
      reasoningFormat: 'reasoning_effort',
      apiKeyEnv: 'GROQ_API_KEY',
      note: 'APIキーは console.groq.com で取得（無料・カード登録不要）。無料枠は全モデル利用可能だが、リクエスト数（分単位・日単位）とトークン数（分単位）の両方に上限があり、モデルごとに異なる（最新値は console.groq.com/docs/rate-limits を参照）。従量課金にするとこの上限が大きく緩和され、gpt-oss-120bは $0.15 / $0.60 per 1M tok（入力/出力）と低コスト。',
    },
    openrouter: {
      label: 'OpenRouter（推奨）',
      baseUrl: 'https://openrouter.ai/api/v1',
      models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-flash', 'qwen/qwen3-235b-a22b', 'qwen/qwen3-32b'],
      defaultModel: 'openai/gpt-oss-120b',
      reasoningFormat: 'openrouter',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      note: 'APIキーは openrouter.ai で取得。":free" サフィックスの無料枠モデルは提供停止・強いレート制限などで実用にならないことが多いため、既定では従量課金のモデルIDのみを候補にしています。',
    },
    together: {
      label: 'Together AI',
      baseUrl: 'https://api.together.xyz/v1',
      models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
      defaultModel: 'openai/gpt-oss-120b',
      reasoningFormat: 'reasoning_effort',
      apiKeyEnv: 'TOGETHER_API_KEY',
      note: 'APIキーは api.together.ai で取得。',
    },
    dashscope: {
      label: 'Alibaba Cloud Model Studio（Qwen公式）',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      models: ['qwen3.8-flash', 'qwen4-max', 'qwen-plus', 'qwen-flash'],
      defaultModel: 'qwen3.8-flash',
      reasoningFormat: 'enable_thinking',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      note: 'Qwen公式のOpenAI互換エンドポイント（国際版）。推論のON/OFFは enable_thinking、思考量は reasoning_effort（Qwen3.8 / Qwen4系は xhigh / medium / low）で指定します。モデルによっては推論ON時にストリーミングが必須のことがあります（エラーになる場合は「ストリーミングで受信する」を有効にしてください）。ブラウザからはCORSで失敗する可能性があり、その場合はCLI（cli.js）から実行してください。モデルIDは「モデル一覧を取得」で最新を確認してください。',
    },
    custom: {
      label: 'カスタム（手動入力）',
      baseUrl: '',
      models: [],
      defaultModel: '',
      reasoningFormat: 'reasoning_effort',
      apiKeyEnv: null,
      note: 'Base URL・モデルIDを直接入力してください。APIキーは接続先プロバイダで発行したものを使用します。vLLM/SGLang/llama.cpp等でセルフホストしたQwen（Qwen3.8-27B、Qwen4-35B-A3B等）なら、推論の送信形式は「chat_template_kwargs」を選んでください。',
    },
  };

  // ─── Reasoning (thinking) settings ─────────────────────────────────────────
  // Two independent concepts:
  //   mode   : 'default' (send nothing) | 'on' | 'off'
  //   effort : '' (unspecified) | 'low' | 'medium' | 'high' | 'xhigh'  — only meaningful when mode=on
  // and a `format` that maps them to the provider-specific request fields.

  const REASONING_FORMATS = {
    openrouter: {
      label: 'OpenRouter形式（reasoning: {enabled, effort}）',
      supportsEffort: true,
      note: 'OpenRouterの統一パラメータ。OFFは reasoning.enabled=false、ON+effortは reasoning.effort を送ります。推論を無効化できないモデル（gpt-oss等）でOFFにするとエラーまたは無視される場合があります。',
    },
    reasoning_effort: {
      label: 'reasoning_effort（OpenAI / Groq / Together / vLLM(gpt-oss)）',
      supportsEffort: true,
      note: 'ON+effortは reasoning_effort=<effort>、OFFは reasoning_effort="none" を送ります（Groqのqwen3-32b・OpenAIの一部モデル等が対応）。ONでeffort未指定の場合は何も送らずモデル既定の推論動作に委ねます。Groqのqwen3-32bは "none" / "default" のみ対応のため、low/medium/highはエラーになります。',
    },
    enable_thinking: {
      label: 'enable_thinking + reasoning_effort（Qwen公式API / Alibaba Cloud Model Studio）',
      supportsEffort: true,
      note: 'enable_thinking=true/false を送り、ON+effortのときは reasoning_effort=<effort> も送ります（Qwen Cloudではどちらもトップレベル）。Qwen3.8 / Qwen4系のeffortは xhigh / medium / low（既定xhigh）。Qwen3以前のモデルはeffortに対応しません。'
    },
    chat_template_kwargs: {
      label: 'chat_template_kwargs（vLLM / SGLang / llama.cpp等でセルフホストしたQwen）',
      supportsEffort: true,
      note: 'chat_template_kwargs={"enable_thinking": true/false} を送り、ON+effortのときは同じ中に "reasoning_effort" も入れます。Qwen3.8 / Qwen4のテンプレートは xhigh / medium / low のみ受け付け、それ以外（highなど）はサーバーエラーになることがあります。Qwen3以前のテンプレートはeffortを無視します。',
    },
  };
  const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  // Qwen3.8 / Qwen4 family: effort levels are xhigh / medium / low (default
  // xhigh) — there is no "high", which some chat templates reject outright.
  const QWEN_XHIGH_FAMILY_RE = /qwen[-_]?(3\.8|4)(?![0-9])/i;

  // Returns { extra, warnings } — `extra` is merged into the request body.
  function buildReasoningExtra(reasoning, model) {
    const r = reasoning || {};
    const mode = r.mode || 'default';
    const effort = mode === 'on' && REASONING_EFFORTS.includes(r.effort) ? r.effort : null;
    const fmt = REASONING_FORMATS[r.format] ? r.format : 'openrouter';
    const warnings = [];
    if (mode !== 'on' && mode !== 'off') return { extra: {}, warnings };
    const on = mode === 'on';
    if (effort && !REASONING_FORMATS[fmt].supportsEffort) {
      warnings.push(`送信形式「${fmt}」にはeffortの概念がないため、effort=${effort} は送信されません`);
    }
    if (model && QWEN_XHIGH_FAMILY_RE.test(model)) {
      if (effort === 'high') warnings.push('Qwen3.8 / Qwen4系のeffortは xhigh / medium / low です（highはありません）。high はエラーになるか、プロバイダ側で読み替えられる可能性があります');
      if (on && !effort) warnings.push('Qwen3.8 / Qwen4系はeffort未指定だと既定の xhigh になり、思考トークンが非常に多くなりがちです。max_tokens にも注意してください');
    } else if (effort === 'xhigh') {
      warnings.push('xhigh に対応するのは一部のモデル（Qwen3.8 / Qwen4系、OpenAIの一部など）です。非対応モデルではエラーになる場合があります');
    }
    switch (fmt) {
      case 'openrouter':
        return { extra: { reasoning: on ? (effort ? { enabled: true, effort } : { enabled: true }) : { enabled: false } }, warnings };
      case 'reasoning_effort':
        if (!on) return { extra: { reasoning_effort: 'none' }, warnings };
        if (!effort) warnings.push('この送信形式ではON（effort未指定）を表すフィールドがないため何も送信しません。モデル既定の推論動作に委ねます');
        return { extra: effort ? { reasoning_effort: effort } : {}, warnings };
      case 'enable_thinking':
        return { extra: { enable_thinking: on, ...(effort ? { reasoning_effort: effort } : {}) }, warnings };
      case 'chat_template_kwargs':
        return { extra: { chat_template_kwargs: { enable_thinking: on, ...(effort ? { reasoning_effort: effort } : {}) } }, warnings };
    }
    return { extra: {}, warnings };
  }

  function describeReasoning(reasoning) {
    const r = reasoning || {};
    if (!r.mode || r.mode === 'default') return '(未指定・モデル既定)';
    if (r.mode === 'off') return `OFF [${r.format}]`;
    return `ON${r.effort ? ` / effort=${r.effort}` : ''} [${r.format}]`;
  }

  // ─── Plan (the saved/loaded run definition) ────────────────────────────────

  const PLAN_KIND = 'prompt-bench-plan';
  const PLAN_VERSION = 1;
  const DEFAULT_RUBRIC = '指示への忠実さ、JSON構造としての論理的整合性を基準に1〜10点で採点してください。簡潔さは評価対象外です。';

  function defaultPlan() {
    return {
      kind: PLAN_KIND,
      version: PLAN_VERSION,
      name: '',
      provider: 'openrouter',
      baseUrl: PROVIDER_PRESETS.openrouter.baseUrl,
      model: PROVIDER_PRESETS.openrouter.defaultModel,
      systemPrompt: '',
      userPrompt: '',
      temperature: 0,
      repeatN: 5,
      concurrency: 1,
      streaming: false,
      warmup: false,
      topP: { enabled: false, value: 1 },
      maxTokens: { enabled: false, value: 80000 },
      reasoning: { mode: 'default', effort: '', format: PROVIDER_PRESETS.openrouter.reasoningFormat },
      structuredOutput: { enabled: false, mode: 'json_object', schemaName: 'output', strict: true, schema: null },
      judge: { enabled: false, rubric: DEFAULT_RUBRIC, model: '' },
      embedding: { enabled: false, baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' },
      trend: { enabled: false, model: '' },
      jsonCheck: false,
    };
  }

  // "enabled-able" option groups: a hand-written `"judge": {"rubric": "..."}`
  // without an explicit `enabled` is taken to mean enabled.
  const TOGGLE_GROUPS = ['structuredOutput', 'judge', 'embedding', 'trend'];

  // Accepts: a saved plan, a results export ({plan}), a legacy results export
  // ({config}) or a hand-written partial plan with shorthand values.
  function normalizePlan(input) {
    if (!isPlainObject(input)) throw new Error('プランはJSONオブジェクトである必要があります');
    if (isPlainObject(input.plan)) return normalizePlan(input.plan);
    if (isPlainObject(input.config) && input.kind !== PLAN_KIND) return normalizePlan(fromLegacyConfig(input.config));
    if (input.kind && input.kind !== PLAN_KIND) throw new Error(`未知のファイル種別です: ${input.kind}`);

    const p = defaultPlan();
    for (const key of Object.keys(input)) {
      if (key === 'kind' || key === 'version') continue;
      const v = input[key];
      if (v === undefined) continue;
      if (key === 'topP' || key === 'maxTokens') {
        if (typeof v === 'number') p[key] = { enabled: true, value: v };
        else if (v === null || v === false) p[key] = { ...p[key], enabled: false };
        else if (isPlainObject(v)) p[key] = { ...p[key], enabled: v.enabled !== undefined ? !!v.enabled : true, ...(v.value !== undefined ? { value: Number(v.value) } : {}) };
        continue;
      }
      if (key === 'reasoning') {
        if (typeof v === 'string') p.reasoning = { ...p.reasoning, mode: v };
        else if (isPlainObject(v)) p.reasoning = { ...p.reasoning, ...v };
        continue;
      }
      if (TOGGLE_GROUPS.includes(key)) {
        if (v === null || v === false) p[key] = { ...p[key], enabled: false };
        else if (v === true) p[key] = { ...p[key], enabled: true };
        else if (isPlainObject(v)) p[key] = { ...p[key], ...v, enabled: v.enabled !== undefined ? !!v.enabled : true };
        continue;
      }
      p[key] = v;
    }
    // A provider given without baseUrl (hand-written plans) resolves from the preset.
    if (input.provider && !input.baseUrl && PROVIDER_PRESETS[input.provider]) p.baseUrl = PROVIDER_PRESETS[input.provider].baseUrl;
    if (input.provider && !(isPlainObject(input.reasoning) && input.reasoning.format) && PROVIDER_PRESETS[input.provider]) {
      p.reasoning.format = PROVIDER_PRESETS[input.provider].reasoningFormat;
    }
    if (!PROVIDER_PRESETS[p.provider]) p.provider = 'custom';
    if (!['default', 'on', 'off'].includes(p.reasoning.mode)) throw new Error(`reasoning.mode は default / on / off のいずれかです: ${p.reasoning.mode}`);
    if (p.reasoning.effort && !REASONING_EFFORTS.includes(p.reasoning.effort)) throw new Error(`reasoning.effort は ${REASONING_EFFORTS.join(' / ')} のいずれかです: ${p.reasoning.effort}`);
    if (!p.reasoning.effort) p.reasoning.effort = '';
    if (!REASONING_FORMATS[p.reasoning.format]) throw new Error(`reasoning.format は ${Object.keys(REASONING_FORMATS).join(' / ')} のいずれかです: ${p.reasoning.format}`);
    p.temperature = Number(p.temperature);
    p.repeatN = parseInt(p.repeatN, 10) || 1;
    p.concurrency = parseInt(p.concurrency, 10) || 1;
    p.streaming = !!p.streaming;
    p.warmup = !!p.warmup;
    p.jsonCheck = !!p.jsonCheck;
    return p;
  }

  function fromLegacyConfig(c) {
    return {
      baseUrl: c.baseUrl, model: c.model, systemPrompt: c.systemPrompt, userPrompt: c.userPrompt,
      temperature: c.temperature, repeatN: c.repeatN, concurrency: c.concurrency,
      streaming: c.streamingEnabled,
      topP: c.topP != null ? { enabled: true, value: c.topP } : { enabled: false },
      maxTokens: c.maxTokens != null ? { enabled: true, value: c.maxTokens } : { enabled: false },
      reasoning: c.reasoningEffort ? { mode: 'on', effort: c.reasoningEffort, format: 'reasoning_effort' } : { mode: 'default' },
      structuredOutput: {
        enabled: !!c.structuredOutputEnabled, mode: c.structuredOutputMode || 'json_object',
        schemaName: c.jsonSchemaName || 'output', strict: c.jsonSchemaStrict !== false, schema: c.jsonSchemaText || null,
      },
      judge: { enabled: !!c.judgeEnabled, rubric: c.rubric || DEFAULT_RUBRIC, model: '' },
      embedding: { enabled: !!c.embEnabled, model: c.embModel || 'text-embedding-3-small' },
      trend: { enabled: !!c.trendEnabled, model: c.trendModel || '' },
      jsonCheck: !!c.jsonCheckEnabled,
    };
  }

  // Validates a normalized plan and builds everything needed to run it.
  // Returns { error } or { messages, executionExtra, reasoningWarnings, n, concurrency }.
  function preparePlan(plan, opts) {
    const o = Object.assign({ apiKey: '', embApiKey: '', maxRepeat: 30 }, opts || {});
    if (!o.apiKey) return { error: 'APIキーを入力してください' };
    if (!normalizeBase(plan.baseUrl)) return { error: 'Base URLを指定してください' };
    if (!plan.model) return { error: 'モデルを指定してください' };
    if (!String(plan.userPrompt || '').trim()) return { error: 'ユーザープロンプトを入力してください' };
    if (isNaN(plan.temperature)) return { error: 'temperatureが数値ではありません' };
    if (plan.judge.enabled && !String(plan.judge.rubric || '').trim()) return { error: 'LLM-as-Judgeを有効にする場合は採点基準を入力してください' };
    if (plan.embedding.enabled && (!o.embApiKey || !plan.embedding.model)) return { error: 'Embeddingを有効にする場合はEmbedding APIキーとモデルを入力してください' };
    if (plan.warmup && !String(plan.systemPrompt || '').trim()) return { error: 'ウォームアップを有効にする場合はシステムプロンプトを入力してください' };

    const executionExtra = {};
    const so = plan.structuredOutput;
    if (so.enabled) {
      if (so.mode === 'json_object') {
        executionExtra.response_format = { type: 'json_object' };
      } else if (so.mode === 'json_schema') {
        let schemaObj = so.schema;
        if (typeof schemaObj === 'string') {
          if (!schemaObj.trim()) schemaObj = null;
          else {
            try { schemaObj = JSON.parse(schemaObj); }
            catch (e) { return { error: `JSON Schemaの構文が不正です: ${e.message}` }; }
          }
        }
        if (!isPlainObject(schemaObj)) return { error: 'Structured OutputでJSON Schemaモードを使う場合はスキーマを入力してください' };
        executionExtra.response_format = { type: 'json_schema', json_schema: { name: so.schemaName || 'output', strict: so.strict !== false, schema: schemaObj } };
      } else {
        return { error: `structuredOutput.mode は json_object / json_schema のいずれかです: ${so.mode}` };
      }
    }
    const { extra: reasoningExtra, warnings: reasoningWarnings } = buildReasoningExtra(plan.reasoning, plan.model);
    Object.assign(executionExtra, reasoningExtra);

    const messages = [];
    if (String(plan.systemPrompt || '').trim()) messages.push({ role: 'system', content: plan.systemPrompt });
    messages.push({ role: 'user', content: String(plan.userPrompt).trim() });

    return {
      messages,
      executionExtra,
      reasoningWarnings,
      params: {
        temperature: plan.temperature,
        topP: plan.topP.enabled ? Number(plan.topP.value) : undefined,
        maxTokens: plan.maxTokens.enabled ? parseInt(plan.maxTokens.value, 10) : undefined,
      },
      n: clampInt(plan.repeatN, 1, o.maxRepeat, 1),
      concurrency: clampInt(plan.concurrency, 1, 10, 1),
    };
  }

  // The exact chat/completions body a main run sends (API key excluded) — used
  // for previews and the CLI's --dry-run.
  function buildRequestBody(plan, prepared) {
    const p = prepared.params;
    return JSON.parse(JSON.stringify({
      model: plan.model, messages: prepared.messages,
      temperature: p.temperature, top_p: p.topP, max_tokens: p.maxTokens,
      ...(plan.streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...prepared.executionExtra,
    }));
  }

  // ─── API calls ─────────────────────────────────────────────────────────────

  async function chatCompletion(baseUrl, apiKey, model, messages, params, signal, extra = {}, onRetry, onChunk) {
    // 429 (rate limit) is retried until it succeeds, the caller aborts (Stop
    // button), or the safety ceiling below is hit — a low fixed retry count
    // gives up long before a tight per-minute token budget actually resets.
    const maxRetries = 100;
    const maxFallbackWaitMs = 60000;
    const streaming = !!onChunk;
    let attempt = 0;
    while (true) {
      const start = performance.now();
      let r;
      try {
        r = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({
            model, messages, temperature: params.temperature, top_p: params.topP, max_tokens: params.maxTokens,
            ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
            ...extra,
          }),
          signal,
        });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw new TypeError(e.message, { cause: e.cause });
      }
      if (r.status === 429 && attempt < maxRetries) {
        const retryAfter = parseFloat(r.headers.get('retry-after'));
        const waitMs = !isNaN(retryAfter) ? retryAfter * 1000 : Math.min(2000 * Math.pow(2, attempt), maxFallbackWaitMs);
        attempt++;
        if (onRetry) onRetry(waitMs, attempt);
        await sleep(waitMs, signal);
        continue;
      }
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        const message = (e.error && e.error.message) || e.message || r.statusText;
        // OpenRouter reserves credits for every in-flight request (sized by the
        // maximum possible output) and answers 402 when the reservations exceed
        // the balance. That clears as other requests finish, so it is retried
        // like a rate limit rather than failing the run.
        if (r.status === 402 && /in-flight/i.test(message) && attempt < maxRetries) {
          const waitMs = Math.min(5000 * Math.pow(1.5, attempt), maxFallbackWaitMs);
          attempt++;
          if (onRetry) onRetry(waitMs, attempt);
          await sleep(waitMs, signal);
          continue;
        }
        throw new Error(`API ${r.status}: ${message}`);
      }
      const remainingTokens = parseInt(r.headers.get('x-ratelimit-remaining-tokens'), 10);
      const rateLimit = !isNaN(remainingTokens) ? {
        remainingTokens,
        resetTokens: r.headers.get('x-ratelimit-reset-tokens'),
      } : null;

      if (!streaming) {
        const latencyMs = performance.now() - start;
        const data = await r.json();
        const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
        return {
          content: msg.content ?? '',
          // OpenRouter / Groq use `reasoning`; DashScope / vLLM / DeepSeek use `reasoning_content`.
          reasoning: msg.reasoning || msg.reasoning_content || null,
          finishReason: (data.choices && data.choices[0] && data.choices[0].finish_reason) ?? null,
          usage: data.usage ?? null,
          latencyMs,
          rateLimit,
        };
      }

      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let reasoning = '';
      let finishReason = null;
      let usage = null;
      let firstTokenAt = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          let chunk;
          try { chunk = JSON.parse(payload); } catch { continue; }
          const choice = chunk.choices && chunk.choices[0];
          const delta = (choice && choice.delta) || {};
          const rDelta = delta.reasoning || delta.reasoning_content;
          if (delta.content || rDelta) {
            if (firstTokenAt === null) firstTokenAt = performance.now();
            if (delta.content) content += delta.content;
            if (rDelta) reasoning += rDelta;
            onChunk(content, reasoning);
          }
          if (choice && choice.finish_reason) finishReason = choice.finish_reason;
          if (chunk.usage) usage = chunk.usage;
        }
      }
      return {
        content, reasoning: reasoning || null, finishReason, usage, rateLimit,
        latencyMs: performance.now() - start,
        firstTokenLatencyMs: firstTokenAt !== null ? firstTokenAt - start : null,
      };
    }
  }

  async function fetchModelIds(baseUrl, apiKey) {
    const r = await fetch(`${normalizeBase(baseUrl)}/models`, { headers: { 'Authorization': `Bearer ${apiKey}` } });
    if (!r.ok) throw new Error(`API ${r.status}: ${r.statusText}`);
    const data = await r.json();
    return (data.data || []).map(m => m.id).sort();
  }

  async function embedTexts(baseUrl, apiKey, model, texts, signal) {
    const r = await fetch(`${normalizeBase(baseUrl)}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({ model, input: texts }),
      signal,
    });
    if (!r.ok) {
      const e = await r.json().catch(() => ({}));
      throw new Error(`API ${r.status}: ${(e.error && e.error.message) || r.statusText}`);
    }
    const data = await r.json();
    return data.data.sort((a, b) => a.index - b.index).map(d => d.embedding);
  }

  // ─── JSON helpers ──────────────────────────────────────────────────────────

  function extractFirstJsonObject(text) {
    const start = text.indexOf('{');
    if (start === -1) return null;
    let depth = 0, inString = false, escape = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') { inString = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  function parseJudgeJson(text) {
    if (!text) return null;
    let t = text.trim();
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) t = fence[1].trim();
    try { return JSON.parse(t); } catch {}
    // Model sometimes appends trailing prose or a second JSON blob after the
    // real answer — a naive "first { to last }" match breaks on those, so scan
    // for the first *balanced* object instead.
    const obj = extractFirstJsonObject(t);
    if (obj) { try { return JSON.parse(obj); } catch {} }
    return null;
  }

  // ─── Strict JSON validator ─────────────────────────────────────────────────
  // JSON.parse silently accepts duplicate keys (last one wins) and gives no
  // structured info about truncation, so a small hand-rolled parser is used to
  // surface both instead of just "valid" / "invalid".

  function stripCodeFence(text) {
    // Self-hosted Qwen3 without a reasoning parser emits the thinking inline as
    // a leading <think>…</think> block; that is not part of the answer.
    const t = text.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '');
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    return fence ? fence[1].trim() : t;
  }

  function validateJsonStrict(rawText) {
    const text = stripCodeFence(rawText ?? '');
    if (!text || !/^[\[{]/.test(text)) {
      return { looksLikeJson: false, valid: false, truncated: false, duplicateKeys: [], error: null };
    }

    let i = 0;
    const n = text.length;
    const duplicateKeys = [];
    const atEnd = () => i >= n;
    const fail = (msg) => { throw new Error(msg); };
    const skipWs = () => { while (i < n && /\s/.test(text[i])) i++; };

    function parseValue() {
      skipWs();
      if (atEnd()) fail('unexpected end of input');
      const c = text[i];
      if (c === '{') return parseObject();
      if (c === '[') return parseArray();
      if (c === '"') return parseString();
      if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
      if (text.startsWith('true', i)) { i += 4; return; }
      if (text.startsWith('false', i)) { i += 5; return; }
      if (text.startsWith('null', i)) { i += 4; return; }
      fail(`unexpected token "${c}" at position ${i}`);
    }

    function parseObject() {
      i++;
      const seen = new Set();
      skipWs();
      if (!atEnd() && text[i] === '}') { i++; return; }
      while (true) {
        skipWs();
        if (atEnd()) fail('unexpected end of input');
        if (text[i] !== '"') fail(`expected string key at position ${i}`);
        const key = parseString();
        if (seen.has(key)) duplicateKeys.push(key);
        seen.add(key);
        skipWs();
        if (atEnd()) fail('unexpected end of input');
        if (text[i] !== ':') fail(`expected ":" at position ${i}`);
        i++;
        parseValue();
        skipWs();
        if (atEnd()) fail('unexpected end of input');
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; break; }
        fail(`expected "," or "}" at position ${i}`);
      }
    }

    function parseArray() {
      i++;
      skipWs();
      if (!atEnd() && text[i] === ']') { i++; return; }
      while (true) {
        parseValue();
        skipWs();
        if (atEnd()) fail('unexpected end of input');
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; break; }
        fail(`expected "," or "]" at position ${i}`);
      }
    }

    function parseString() {
      i++;
      let s = '';
      while (true) {
        if (atEnd()) fail('unexpected end of input');
        const c = text[i];
        if (c === '"') { i++; return s; }
        if (c === '\\') {
          i++;
          if (atEnd()) fail('unexpected end of input');
          const e = text[i];
          if (e === 'u') {
            if (i + 5 > n) fail('unexpected end of input');
            s += text.slice(i - 1, i + 5);
            i += 5;
          } else { s += e; i++; }
        } else { s += c; i++; }
      }
    }

    function parseNumber() {
      const start = i;
      if (text[i] === '-') i++;
      while (i < n && text[i] >= '0' && text[i] <= '9') i++;
      if (text[i] === '.') { i++; while (i < n && text[i] >= '0' && text[i] <= '9') i++; }
      if (text[i] === 'e' || text[i] === 'E') {
        i++;
        if (text[i] === '+' || text[i] === '-') i++;
        while (i < n && text[i] >= '0' && text[i] <= '9') i++;
      }
      if (i === start) fail(`invalid number at position ${i}`);
    }

    let error = null;
    try {
      parseValue();
      skipWs();
      if (!atEnd()) fail(`unexpected trailing content at position ${i}`);
    } catch (e) {
      error = e.message;
    }

    return {
      looksLikeJson: true,
      valid: error === null && duplicateKeys.length === 0,
      truncated: error != null && /unexpected end of input/.test(error),
      duplicateKeys: [...new Set(duplicateKeys)],
      error,
    };
  }

  // ─── Judge / trend analysis ────────────────────────────────────────────────

  const REASONING_MODEL_RE = /^openai\/gpt-oss/i;

  async function judgeRun(baseUrl, apiKey, model, rubric, systemPrompt, userPrompt, output, signal) {
    const judgeMessages = [
      { role: 'system', content: 'あなたは公平で厳格な評価者です。与えられた採点基準に従い出力を1〜10点の整数で採点し、必ず次のJSON形式のみで回答してください。他のテキストは含めないでください。評価対象の出力がどの言語（中国語・英語など）であっても、それに引きずられず、reasonは必ず日本語で記述してください。\n{"score": <1-10の整数>, "reason": "<日本語で60字程度の理由>"}' },
      { role: 'user', content: `【採点基準】\n${rubric}\n\n【元のシステムプロンプト】\n${systemPrompt || '(なし)'}\n\n【元のユーザープロンプト】\n${userPrompt}\n\n【評価対象の出力】\n${output}` },
    ];
    const judgeParams = { temperature: 0, topP: 1, maxTokens: undefined };
    const extra = { response_format: { type: 'json_object' } };
    if (REASONING_MODEL_RE.test(model)) extra.reasoning_effort = 'low';

    let res;
    try {
      res = await chatCompletion(baseUrl, apiKey, model, judgeMessages, judgeParams, signal, extra);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // Some providers reject response_format/reasoning_effort; retry once without them.
      res = await chatCompletion(baseUrl, apiKey, model, judgeMessages, judgeParams, signal, {});
    }

    const parsed = parseJudgeJson(res.content);
    // response_format:json_object only guarantees valid JSON syntax, not field
    // types — models frequently return the score as a numeric string ("8")
    // rather than a number, which used to be rejected as a "parse failure".
    const score = parsed ? Number(parsed.score) : NaN;
    if (!parsed || isNaN(score)) {
      const reasonHint = !res.content
        ? '（出力が空でした。max_tokens不足で打ち切られた可能性があります）'
        : res.finishReason === 'length'
          ? '（出力がmax_tokens上限で打ち切られた可能性があります）'
          : '';
      return { score: null, reason: null, raw: res.content, error: `JSON解析に失敗しました${reasonHint}` };
    }
    return { score, reason: parsed.reason ?? '', raw: res.content };
  }

  async function analyzeTrend(baseUrl, apiKey, model, systemPrompt, userPrompt, outputs, signal) {
    const outputsBlock = outputs.map((o, i) => `### 実行 #${i + 1}\n${o}`).join('\n\n');
    const trendMessages = [
      { role: 'system', content: 'あなたはソフトウェアテスターの分析作業を支援するアシスタントです。同一の条件で複数回実行したLLMの出力群を読み、次の3点を日本語で簡潔にまとめてください。\n1. 共通している内容・一貫している点\n2. 出力間で分岐している内容と、その内訳（何パターンに分かれ、それぞれ何回か）\n3. その分岐が表現・言い回しの違いに過ぎないのか、結論や事実関係が変わるような実質的な違いなのか\nテスターがこの結果を見て「再現性に問題があるか」を判断できるように書いてください。' },
      { role: 'user', content: `【元のシステムプロンプト】\n${systemPrompt || '(なし)'}\n\n【元のユーザープロンプト】\n${userPrompt}\n\n【各実行の出力】\n${outputsBlock}` },
    ];
    const trendParams = { temperature: 0, topP: 1, maxTokens: undefined };
    const extra = {};
    if (REASONING_MODEL_RE.test(model)) extra.reasoning_effort = 'low';

    let res;
    try {
      res = await chatCompletion(baseUrl, apiKey, model, trendMessages, trendParams, signal, extra);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      res = await chatCompletion(baseUrl, apiKey, model, trendMessages, trendParams, signal, {});
    }
    if (!res.content) {
      return { text: null, error: '分析結果が空でした' };
    }
    return { text: res.content, error: null };
  }

  // ─── Concurrency-limited pool ──────────────────────────────────────────────

  async function runPool(n, worker, concurrency, isStopped) {
    let idx = 0;
    async function next() {
      while (idx < n && !isStopped()) {
        const i = idx++;
        await worker(i);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, n) }, next));
  }

  // ─── Bench execution ───────────────────────────────────────────────────────

  const PHASE_LABEL = { warmup: 'キャッシュウォームアップ', main: '本体の実行', judge: 'LLM-as-Judge採点', embedding: 'Embedding計算', trend: '傾向分析' };

  // ctx: {
  //   apiKey, embApiKey, prepared (from preparePlan),
  //   controllers: Map (key -> AbortController; the caller may abort any of them),
  //   isStopped(): boolean,
  //   onStart(session), onRun(i, session), onPhase(phaseKey, done, total, suffix, phases), onMessage(text, type)
  // }
  async function executeBench(plan, ctx) {
    const { apiKey, embApiKey, prepared } = ctx;
    const controllers = ctx.controllers || new Map();
    const isStopped = ctx.isStopped || (() => false);
    const noop = () => {};
    const onRun = ctx.onRun || noop, onPhase = ctx.onPhase || noop, onMessage = ctx.onMessage || noop;
    const baseUrl = normalizeBase(plan.baseUrl);
    const model = plan.model;
    const { n, concurrency, messages, params, executionExtra } = prepared;
    const judgeModel = plan.judge.model || model;
    const trendModel = plan.trend.model || model;

    const session = {
      plan,
      runAt: new Date(),
      runs: Array.from({ length: n }, (_, i) => ({ index: i, output: null, reasoning: null, error: null, latencyMs: null, usage: null, judge: null, jsonCheck: null })),
      trendResult: null,
      stopped: false,
    };
    const runs = session.runs;

    // Each stage gets its own labeled slice of the progress bar instead of
    // being blended into one ambiguous percentage.
    const phases = [];
    if (plan.warmup) phases.push('warmup');
    phases.push('main');
    if (plan.judge.enabled) phases.push('judge');
    if (plan.embedding.enabled) phases.push('embedding');
    if (plan.trend.enabled) phases.push('trend');
    session.phases = phases;
    const phase = (key, done, total, suffix) => onPhase(key, done, total, suffix, phases);

    if (ctx.onStart) ctx.onStart(session);

    if (plan.warmup && !isStopped()) {
      phase('warmup', 0, 1, '実行中…');
      const warmupMessages = [
        { role: 'system', content: plan.systemPrompt },
        { role: 'user', content: '(warmup)' },
      ];
      const controller = new AbortController();
      controllers.set('warmup', controller);
      try {
        await chatCompletion(baseUrl, apiKey, model, warmupMessages, { temperature: 0, topP: undefined, maxTokens: 1 }, controller.signal, {},
          (waitMs, attempt) => phase('warmup', 0, 1, `レート制限中… ${Math.ceil(waitMs / 1000)}秒後に再試行（${attempt}回目）`));
        phase('warmup', 1, 1);
      } catch (e) {
        if (e.name !== 'AbortError') onMessage(`ウォームアップに失敗しました（本体の実行は続行します）: ${describeError(e)}`, 'warn');
      }
      controllers.delete('warmup');
    }

    let mainCompleted = 0;
    await runPool(n, async (i) => {
      const controller = new AbortController();
      controllers.set(i, controller);
      try {
        const onChunk = plan.streaming ? (partial, partialReasoning) => {
          runs[i].output = partial;
          runs[i].reasoning = partialReasoning || null;
          runs[i].streaming = true;
          onRun(i, session);
        } : undefined;
        const res = await chatCompletion(baseUrl, apiKey, model, messages, params, controller.signal, executionExtra,
          (waitMs, attempt) => phase('main', mainCompleted, n, `実行${i + 1}/${n}: レート制限中… ${Math.ceil(waitMs / 1000)}秒後に再試行（${attempt}回目、「停止」でキャンセル可）`),
          onChunk);
        runs[i].output = res.content;
        runs[i].reasoning = res.reasoning;
        runs[i].finishReason = res.finishReason;
        runs[i].latencyMs = res.latencyMs;
        runs[i].usage = res.usage;
        runs[i].rateLimit = res.rateLimit;
        runs[i].firstTokenLatencyMs = res.firstTokenLatencyMs;
        if (plan.jsonCheck) runs[i].jsonCheck = validateJsonStrict(res.content);
      } catch (e) {
        runs[i].output = null;
        runs[i].error = e.name === 'AbortError' ? '中断されました' : describeError(e);
      }
      runs[i].streaming = false;
      controllers.delete(i);
      mainCompleted++;
      phase('main', mainCompleted, n);
      onRun(i, session);
    }, concurrency, isStopped);

    if (plan.judge.enabled && !isStopped()) {
      let judged = 0;
      const toJudge = runs.filter(r => r.output != null).length;
      await runPool(n, async (i) => {
        if (isStopped() || runs[i].output == null) return;
        const controller = new AbortController();
        controllers.set(i, controller);
        try {
          runs[i].judge = await judgeRun(baseUrl, apiKey, judgeModel, plan.judge.rubric, plan.systemPrompt, plan.userPrompt, runs[i].output, controller.signal);
        } catch (e) {
          runs[i].judge = { score: null, reason: null, error: e.name === 'AbortError' ? '中断されました' : describeError(e) };
        }
        controllers.delete(i);
        judged++;
        phase('judge', judged, toJudge);
        onRun(i, session);
      }, concurrency, isStopped);
    }

    if (plan.embedding.enabled && !isStopped()) {
      const successfulRuns = runs.filter(r => r.output != null);
      if (successfulRuns.length >= 2) {
        phase('embedding', 0, 1, '計算中…');
        const controller = new AbortController();
        controllers.set('embedding', controller);
        try {
          const vecs = await embedTexts(plan.embedding.baseUrl, embApiKey, plan.embedding.model, successfulRuns.map(r => r.output), controller.signal);
          successfulRuns.forEach((r, k) => { r.embVec = vecs[k]; });
          phase('embedding', 1, 1);
        } catch (e) {
          if (e.name !== 'AbortError') onMessage(`Embedding計算エラー: ${describeError(e)}`, 'error');
        }
        controllers.delete('embedding');
      }
    }

    if (plan.trend.enabled && !isStopped()) {
      const successfulOutputs = runs.filter(r => r.output != null).map(r => r.output);
      if (successfulOutputs.length >= 2) {
        phase('trend', 0, 1, '分析中…');
        const controller = new AbortController();
        controllers.set('trend', controller);
        try {
          session.trendResult = await analyzeTrend(baseUrl, apiKey, trendModel, plan.systemPrompt, plan.userPrompt, successfulOutputs, controller.signal);
          phase('trend', 1, 1);
        } catch (e) {
          session.trendResult = { text: null, error: e.name === 'AbortError' ? '中断されました' : describeError(e) };
        }
        controllers.delete('trend');
      } else {
        session.trendResult = { text: null, error: '傾向分析には成功した実行が2件以上必要です' };
      }
    }

    session.stopped = isStopped();
    session.finishedAt = new Date();
    return session;
  }

  // ─── Summary / report / export ─────────────────────────────────────────────

  function runHasReasoning(r) {
    return !!(r.reasoning && String(r.reasoning).trim()) || !!(r.usage && r.usage.completion_tokens_details && r.usage.completion_tokens_details.reasoning_tokens);
  }

  function summarize(session) {
    const { runs, plan } = session;
    const ok = runs.filter(r => r.output != null);
    const latencies = ok.map(r => r.latencyMs).filter(v => v != null);
    const completionTokens = ok.map(r => r.usage && r.usage.completion_tokens).filter(v => v != null);
    const reasoningTokens = ok.map(r => r.usage && r.usage.completion_tokens_details && r.usage.completion_tokens_details.reasoning_tokens).filter(v => v != null);
    const scores = ok.map(r => r.judge && r.judge.score).filter(v => typeof v === 'number');
    const vecs = ok.map(r => r.embVec).filter(Boolean);
    let embSimMean = null;
    if (vecs.length >= 2) {
      const sims = [];
      for (let i = 0; i < vecs.length; i++) for (let j = i + 1; j < vecs.length; j++) sims.push(cosSim(vecs[i], vecs[j]));
      embSimMean = mean(sims);
    }
    const distinctOutputs = new Set(ok.map(r => r.output)).size;
    return {
      total: runs.length,
      succeeded: ok.length,
      failed: runs.filter(r => r.error).length,
      distinctOutputs,
      latencyMeanMs: latencies.length ? mean(latencies) : null,
      latencyStdMs: latencies.length ? stdDev(latencies) : null,
      completionTokensMean: completionTokens.length ? mean(completionTokens) : null,
      reasoningTokensMean: reasoningTokens.length ? mean(reasoningTokens) : null,
      withReasoning: ok.filter(runHasReasoning).length,
      judgeScoreMean: scores.length ? mean(scores) : null,
      judgeScoreStd: scores.length ? stdDev(scores) : null,
      embeddingSimilarityMean: embSimMean,
      jsonValid: plan.jsonCheck ? ok.filter(r => r.jsonCheck && r.jsonCheck.valid).length : null,
    };
  }

  function generateMarkdownReport(session) {
    const { plan, runs, trendResult, runAt } = session;
    const s = summarize(session);
    const topP = plan.topP.enabled ? plan.topP.value : '(未指定・既定値)';
    const maxTokens = plan.maxTokens.enabled ? plan.maxTokens.value : '(未指定・既定値)';
    const reasoningSent = buildReasoningExtra(plan.reasoning, plan.model).extra;

    const lines = [];
    lines.push('# Prompt Bench 実行結果', '');
    lines.push(`実行日時: ${runAt ? new Date(runAt).toLocaleString('ja-JP') : '(不明)'}`, '');
    if (plan.name) lines.push(`プラン: ${plan.name}`, '');

    lines.push('## 設定', '');
    lines.push('| 項目 | 値 |', '|---|---|');
    lines.push(`| Base URL | ${plan.baseUrl} |`);
    lines.push(`| モデル | ${plan.model} |`);
    lines.push(`| temperature | ${plan.temperature} |`);
    lines.push(`| top_p | ${topP} |`);
    lines.push(`| max_tokens | ${maxTokens} |`);
    lines.push(`| 推論 (reasoning) | ${describeReasoning(plan.reasoning)} |`);
    if (Object.keys(reasoningSent).length) lines.push(`| 推論の送信内容 | \`${JSON.stringify(reasoningSent)}\` |`);
    lines.push(`| ストリーミング | ${plan.streaming ? '有効' : '無効'} |`);
    lines.push(`| 繰り返し回数 | ${runs.length} |`);
    if (plan.structuredOutput.enabled) lines.push(`| Structured Output | ${plan.structuredOutput.mode} |`);
    lines.push('');
    lines.push('### システムプロンプト', '', '```', plan.systemPrompt || '(なし)', '```', '');
    lines.push('### ユーザープロンプト', '', '```', plan.userPrompt, '```', '');

    lines.push('## サマリー', '');
    lines.push('| 指標 | 値 |', '|---|---|');
    lines.push(`| 成功 / 総実行数 | ${s.succeeded}/${s.total} |`);
    lines.push(`| 異なる出力の種類数 | ${s.distinctOutputs} |`);
    if (s.latencyMeanMs != null) lines.push(`| 平均レイテンシ | ${Math.round(s.latencyMeanMs)} ms |`);
    if (s.completionTokensMean != null) lines.push(`| 平均出力トークン数 | ${Math.round(s.completionTokensMean)} |`);
    if (plan.reasoning.mode !== 'default' || s.withReasoning) lines.push(`| 思考あり実行数 | ${s.withReasoning}/${s.succeeded} |`);
    if (s.reasoningTokensMean != null) lines.push(`| 平均思考トークン数 | ${Math.round(s.reasoningTokensMean)} |`);
    if (plan.judge.enabled && s.judgeScoreMean != null) lines.push(`| Judge平均スコア | ${s.judgeScoreMean.toFixed(2)} |`);
    if (plan.embedding.enabled && s.embeddingSimilarityMean != null) lines.push(`| Embedding平均類似度 | ${s.embeddingSimilarityMean.toFixed(4)} |`);
    if (plan.jsonCheck && s.succeeded) lines.push(`| JSON妥当率 | ${s.jsonValid}/${s.succeeded} |`);
    lines.push('');

    lines.push('## 各実行の結果', '');
    runs.forEach((r, i) => {
      lines.push(`### 実行 #${i + 1}`, '');
      if (r.error) {
        lines.push(`エラー: ${r.error}`, '');
        return;
      }
      const u = r.usage || {};
      lines.push(`- レイテンシ: ${r.latencyMs != null ? Math.round(r.latencyMs) + ' ms' : '-'}`);
      if (r.firstTokenLatencyMs != null) lines.push(`- 初回トークンまで: ${Math.round(r.firstTokenLatencyMs)} ms`);
      lines.push(`- トークン数: prompt ${u.prompt_tokens ?? '-'} / completion ${u.completion_tokens ?? '-'} / total ${u.total_tokens ?? '-'}`);
      const rt = u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens;
      if (rt) lines.push(`- completion内訳: 思考 ${rt} / 出力 ${u.completion_tokens - rt}`);
      if (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) lines.push(`- キャッシュヒット: ${u.prompt_tokens_details.cached_tokens} tokens`);
      if (r.finishReason) lines.push(`- finish_reason: ${r.finishReason}`);
      if (r.judge) {
        if (r.judge.error) lines.push(`- Judge: エラー（${r.judge.error}）`);
        else if (r.judge.score != null) lines.push(`- Judgeスコア: ${r.judge.score}/10 — ${r.judge.reason || ''}`);
      }
      if (r.jsonCheck) {
        if (!r.jsonCheck.looksLikeJson) lines.push(`- JSON検証: 対象外（JSON形式ではない出力）`);
        else if (r.jsonCheck.valid) lines.push(`- JSON検証: OK`);
        else {
          const reasons = [];
          if (r.jsonCheck.error) reasons.push(r.jsonCheck.error);
          if (r.jsonCheck.duplicateKeys.length) reasons.push(`重複キー: ${r.jsonCheck.duplicateKeys.join(', ')}`);
          lines.push(`- JSON検証: 不正（${reasons.join('、')}）`);
        }
      }
      if (r.reasoning) {
        lines.push('', '<details><summary>思考内容</summary>', '', '```', r.reasoning, '```', '', '</details>');
      }
      lines.push('', '```', r.output ?? '', '```', '');
    });

    if (plan.trend.enabled && trendResult) {
      lines.push('## 傾向分析（テスター向け）', '');
      if (trendResult.error) lines.push(`エラー: ${trendResult.error}`, '');
      else lines.push(trendResult.text, '');
    }

    return lines.join('\n');
  }

  function buildExportPayload(session) {
    const { plan, runs, trendResult, runAt } = session;
    return {
      kind: 'prompt-bench-result',
      exportedAt: new Date().toISOString(),
      runAt: runAt ? new Date(runAt).toISOString() : null,
      plan,
      summary: summarize(session),
      runs: runs.map(r => ({
        index: r.index, output: r.output, reasoning: r.reasoning, error: r.error, latencyMs: r.latencyMs,
        firstTokenLatencyMs: r.firstTokenLatencyMs,
        usage: r.usage, finishReason: r.finishReason, judge: r.judge, jsonCheck: r.jsonCheck,
      })),
      trendAnalysis: plan.trend.enabled ? trendResult : null,
    };
  }

  return {
    IS_BROWSER,
    sleep, cosSim, mean, stdDev, normalizeBase, describeError,
    PROVIDER_PRESETS, REASONING_FORMATS, REASONING_EFFORTS, buildReasoningExtra, describeReasoning,
    PLAN_KIND, PLAN_VERSION, defaultPlan, normalizePlan, preparePlan, buildRequestBody,
    chatCompletion, fetchModelIds, embedTexts,
    parseJudgeJson, validateJsonStrict, judgeRun, analyzeTrend,
    PHASE_LABEL, executeBench, runHasReasoning, summarize, generateMarkdownReport, buildExportPayload,
  };
});
