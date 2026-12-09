// 監査プロンプトを LLM に渡し、監査結果の文字列を受け取る。手元の claude / codex CLI か、各社の API を使う。
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** LLM を呼ぶ --runner の名前。 */
export const llmRunners = ['claude', 'codex', 'api'];

// LLM の応答を待つ時間の既定値（ミリ秒）。CLI では INTENT_AUDIT_TIMEOUT_MS で変えられる。
const DEFAULT_TIMEOUT_MS = 180_000;
// --runner api で待てる時間の上限（ミリ秒）。Node.js の fetch は応答ヘッダーを 300 秒までしか待たず、
// AbortSignal ではそれを延ばせない。
export const MAX_API_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** command に input を標準入力で渡して stdout を返す。timeout ミリ秒を過ぎたら SIGKILL で止める。 */
function execRunner(command, args, input, cwd, timeout) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd,
      timeout,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout);
        return;
      }
      const detail = error.killed && error.signal === 'SIGKILL' ? `timed out after ${timeout} ms`
        : error.code === 'ENOENT' ? 'command not found'
        : stderr.trim().split('\n')[0] || `process failed (${error.code ?? error.signal ?? 'unknown'})`;
      reject(new Error(`${command}: ${detail}`, { cause: error }));
    });
    // 子プロセスが入力を読み切らずに終わっても、書き込みエラーで落ちないようにする。
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') reject(error);
    });
    child.stdin.end(input);
  });
}

/** 空の一時ディレクトリを作業ディレクトリにして command を実行し、終わったら消す。 */
async function runCommand(command, args, input, timeout) {
  const cwd = mkdtempSync(join(tmpdir(), 'intent-audit-runner-'));
  try {
    return await execRunner(command, args, input, cwd, timeout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * --runner api のプロバイダごとの設定。キーを読む環境変数、既定モデル、リクエストの組み立て、
 * 応答の読み方（拒否されたか・途中で切れた理由・本文）。
 */
const providers = {
  anthropic: {
    env: 'ANTHROPIC_API_KEY',
    model: 'claude-opus-5-5',
    request: (model, prompt, key) => ({
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: {
        model, max_tokens: 16384, messages: [{ role: 'user', content: prompt }],
        // effort に対応しないモデルもあるため、既定モデルのときだけ明示する。
        ...(model === 'claude-opus-5-5' ? { output_config: { effort: 'high' } } : {}),
      },
    }),
    refused: result => result.stop_reason === 'refusal',
    incompleteReason: result => result.stop_reason === 'max_tokens' ? result.stop_reason : null,
    output: result => result.content?.filter(part => part.type === 'text').map(part => part.text),
  },
  openai: {
    env: 'OPENAI_API_KEY',
    model: 'gpt-5.4-mini',
    request: (model, prompt, key) => ({
      url: 'https://api.openai.com/v1/responses',
      headers: { Authorization: `Bearer ${key}` },
      body: { model, input: prompt, store: false },
    }),
    incompleteReason: result => result.status === 'incomplete'
      ? (result.incomplete_details?.reason ?? result.status) : null,
    output: result => result.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content.filter(part => part.type === 'output_text').map(part => part.text)),
  },
  gemini: {
    env: 'GEMINI_API_KEY',
    model: 'gemini-3.5-flash-lite',
    request: (model, prompt, key) => ({
      url: 'https://generativelanguage.googleapis.com/v1beta/models/'
        + `${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`,
      headers: { 'x-goog-api-key': key },
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
    }),
    incompleteReason: result => result.candidates?.[0]?.finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : null,
    output: result => result.candidates?.[0]?.content?.parts?.filter(part => !part.thought).map(part => part.text),
  },
};

/** --provider に指定できる名前。--provider がないときは、この順に API キーがあるものを使う。 */
export const providerNames = Object.keys(providers);

async function runApi(prompt, model, provider, timeout) {
  const name = provider ?? providerNames.find(candidate => process.env[providers[candidate].env]);
  if (!name) throw new Error('set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY for the api runner');
  if (!Object.hasOwn(providers, name)) throw new Error(`unknown provider: ${name}`);

  const config = providers[name];
  const key = process.env[config.env];
  if (!key) throw new Error(`set ${config.env} for the ${name} provider`);
  const { url, headers, body } = config.request(model ?? config.model, prompt, key);
  // 応答の本文を読み終えるまでを、1つの待ち時間に収める。
  const signal = AbortSignal.timeout(timeout);
  const timedOut = `timed out after ${timeout} ms`;
  let response;
  let result;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
    if (response.ok) result = await response.json();
  } catch (error) {
    throw new Error(`${name} API: ${signal.aborted ? timedOut : error.message}`, { cause: error });
  }
  if (!response.ok) {
    // 本文が読めなくても状態コードは報告する。読む途中で待ち時間が切れたときだけ、時間切れとして報告する。
    const text = await response.text().catch(error => {
      if (signal.aborted) throw new Error(`${name} API: ${timedOut} (HTTP ${response.status})`, { cause: error });
      return '';
    });
    const detail = text.slice(0, 400).replace(/\s+/g, ' ').trim();
    throw new Error(`${name} API: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  if (config.refused?.(result)) throw new Error(`${name} API: the model refused to complete the audit`);
  const incomplete = config.incompleteReason(result);
  if (incomplete !== null) throw new Error(`${name} API: incomplete response (${incomplete})`);
  const output = config.output(result)?.join('');
  if (!output?.trim()) throw new Error(`${name} API: response contained no audit text`);
  return output;
}

/** prompt を runner（claude / codex / api）に渡し、監査結果の文字列を返す。timeout は応答を待つ時間（ミリ秒）。 */
export async function runAudit({ prompt, runner, model, provider, timeout = DEFAULT_TIMEOUT_MS }) {
  switch (runner) {
    case 'claude': {
      // 組み込みツールと MCP サーバーを使わせず、許可を求めず（許可のないツールは拒否）、セッションを保存しない。
      const args = [
        '-p', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config',
      ];
      if (model) args.push('--model', model);
      return runCommand('claude', args, prompt, timeout);
    }
    case 'codex': {
      // 読み取り専用のサンドボックスで、セッションを保存せずに実行する。--skip-git-repo-check は、作業ディレクトリが
      // git リポジトリでなくても実行する指定。最後の - はプロンプトを標準入力から読む指定。
      const args = ['exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check'];
      if (model) args.push('-m', model);
      return runCommand('codex', [...args, '-'], prompt, timeout);
    }
    case 'api': return runApi(prompt, model, provider, timeout);
    default: throw new Error(`unknown runner: ${runner}`);
  }
}
