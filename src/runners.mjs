import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const defaultTimeout = 180_000;

function execRunner(command, args, input, cwd, timeout) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd,
      timeout,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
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
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') reject(error);
    });
    child.stdin.end(input);
  });
}

async function runCommand(command, args, input) {
  const configured = process.env.INTENT_AUDIT_TIMEOUT_MS;
  const timeout = configured === undefined ? defaultTimeout : Number(configured);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('INTENT_AUDIT_TIMEOUT_MS must be an integer from 1 to 2147483647');
  }
  const cwd = mkdtempSync(join(tmpdir(), 'intent-audit-runner-'));
  try {
    return await execRunner(command, args, input, cwd, timeout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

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
    truncated: result => result.stop_reason === 'max_tokens' ? result.stop_reason : null,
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
    truncated: result => result.status === 'incomplete' ? (result.incomplete_details?.reason ?? result.status) : null,
    output: result => result.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content.filter(part => part.type === 'output_text').map(part => part.text)),
  },
  gemini: {
    env: 'GEMINI_API_KEY',
    model: 'gemini-3.5-flash-lite',
    request: (model, prompt, key) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`,
      headers: { 'x-goog-api-key': key },
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
    }),
    truncated: result => result.candidates?.[0]?.finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : null,
    output: result => result.candidates?.[0]?.content?.parts?.filter(part => !part.thought).map(part => part.text),
  },
};

async function runApi(prompt, model, provider) {
  const name = provider ?? Object.keys(providers).find(candidate => process.env[providers[candidate].env]);
  if (!name) throw new Error('set ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY for the api runner');
  if (!Object.hasOwn(providers, name)) throw new Error(`unknown provider: ${name}`);

  const config = providers[name];
  const key = process.env[config.env];
  if (!key) throw new Error(`set ${config.env} for the ${name} provider`);
  const { url, headers, body } = config.request(model ?? config.model, prompt, key);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(defaultTimeout),
    });
  } catch (error) {
    throw new Error(`${name} API: ${error.message}`, { cause: error });
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 400).replace(/\s+/g, ' ').trim();
    throw new Error(`${name} API: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const result = await response.json();
  if (config.refused?.(result)) throw new Error(`${name} API: the model refused to complete the audit`);
  const truncated = config.truncated(result);
  if (truncated !== null) throw new Error(`${name} API: incomplete response (${truncated})`);
  const output = config.output(result)?.join('');
  if (!output?.trim()) throw new Error(`${name} API: response contained no audit text`);
  return output;
}

export async function runAudit({ data, prompt, runner, model, provider }) {
  switch (runner) {
    case 'json': return JSON.stringify(data);
    case 'prompt': return prompt;
    case 'claude': {
      const args = ['-p', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config'];
      if (model) args.push('--model', model);
      return runCommand('claude', args, prompt);
    }
    case 'codex': {
      const args = ['exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check'];
      if (model) args.push('-m', model);
      return runCommand('codex', [...args, '-'], prompt);
    }
    case 'api': return runApi(prompt, model, provider);
    default: throw new Error(`unknown runner: ${runner}`);
  }
}
