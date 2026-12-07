import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/intent-audit.mjs', import.meta.url));

function setup(t) {
  const repo = mkdtempSync(join(tmpdir(), 'intent-audit-cli-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Intent Audit Tests');
  git('config', 'commit.gpgsign', 'false');
  for (const value of ['old', 'new']) {
    writeFileSync(join(repo, 'app.js'), `export const value = "${value}";\n`);
    git('add', '--', 'app.js');
    git('commit', '-m', `Save ${value} value`);
  }
  return repo;
}

function run(args, options = {}, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
  if (result.error) throw result.error;
  return result;
}

test('CLI prints help without consulting a repository and reports invalid input', () => {
  const help = run(['--help', '--repo', '/no-such-repo']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: intent-audit \[range\]/);
  assert.match(help.stdout, /Use base\.\.\.head \(three dots\) when comparing a PR/);
  assert.match(help.stdout, /--gh-pr <number>/);
  for (const [args, message] of [
    [['--runner', 'invalid'], /unknown runner/],
    [['--provider', 'invalid'], /unknown provider/],
    [['--claim'], /argument missing/i],
    [['--max-json-bytes', '0'], /positive integer/],
    [['--max-json-bytes', '1e3'], /positive integer/],
    [['--gh-pr', '0'], /--gh-pr must be a positive integer/],
    [['--gh-pr=-1'], /--gh-pr must be a positive integer/],
    [['--gh-pr', '1.5'], /--gh-pr must be a positive integer/],
    [['--gh-pr', '9007199254740992'], /--gh-pr must be a positive integer/],
    [['HEAD', 'HEAD'], /at most one range/],
    [['--repo', '/no-such-repo', '--runner', 'json'], /git rev-parse/],
  ]) {
    const result = run(args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
});

test('CLI reads claims and rules, writes JSON, and produces the fixed Japanese prompt', t => {
  const repo = setup(t);
  const rules = join(repo, 'project-rules');
  const output = join(repo, 'audit.json');
  writeFileSync(rules, '表示文字列と内部値を区別する');
  const audit = run([
    'HEAD~1..HEAD', '--repo', repo, '--runner', 'json', '--claim', '表示の変更',
    '--pr-title', '表示修正', '--pr-body', '変更の根拠\n2行目', '--rules', rules, '--out', output,
  ]);
  assert.equal(audit.status, 0, audit.stderr);
  assert.equal(audit.stdout, '');
  const data = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(data.repo, repo);
  assert.equal(data.project_rules, '表示文字列と内部値を区別する');
  assert.deepEqual(data.claimed_intent, {
    claim: '表示の変更', pr_title: '表示修正', pr_body: '変更の根拠\n2行目', commit_subjects: ['Save new value'],
  });
  const prompt = run(['--runner', 'prompt', '--claim', '表示の変更'], { cwd: repo });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.deepEqual(prompt.stdout.match(/^### .*$/gm), [
    '### 🚨 意思決定・意図の確認が必要な変化',
    '### ⚠️ テスト・確認の死角',
    '### 💬 確認質問',
  ]);
  const [instructions, json] = prompt.stdout.split('監査 JSON\n');
  assert.match(instructions, /30秒.*25〜40行/);
  assert.match(instructions, /申告どおりの変化\*\*\n.*1〜3行の箇条書き/);
  assert.match(instructions, /申告にない変化・見落としやすい点\*\*\n.*意思決定、仕様、約束、削除、.*矛盾.*original_commits がある場合に限り、SHA と要約を1行/);
  assert.match(instructions, /pr_title、pr_body、claim、project_rules が null.*original_commits がない.*blind_spots の空項目.*書かない/);
  assert.match(instructions, /「特になし」の1行/);
  assert.match(instructions, /最大3問、各1〜2文/);
  assert.match(instructions, /通常のコードスタイルレビューやリファクタリング提案は禁止/);
  const embedded = JSON.parse(json);
  assert.equal(embedded.range, 'HEAD~1..HEAD');
  assert.equal(embedded.code_changes[0].hunks[0].original_commits[0].summary, 'Save old value');
  assert.equal(run(['HEAD', '--runner', 'json'], { cwd: repo }).status, 1);
});

test('CLI uses GitHub PR metadata and a three-dot range unless explicitly overridden', t => {
  const repo = setup(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const base = git('rev-parse', 'main');
  const fork = git('rev-parse', 'main~1');
  git('switch', '-c', 'feature', fork);
  writeFileSync(join(repo, 'feature.js'), 'export const feature = true;\n');
  git('add', 'feature.js');
  git('commit', '-m', 'Add feature');
  const head = git('rev-parse', 'HEAD');

  const realGit = process.env.PATH.split(delimiter).map(dir => join(dir, 'git')).find(candidate => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(realGit);
  const dir = join(repo, 'cli-stubs');
  mkdirSync(dir);
  symlinkSync(realGit, join(dir, 'git'));
  const metadata = { title: 'Feature PR', body: 'Feature description\nSecond line', baseRefOid: base, headRefOid: head };
  const args = ['--gh-pr', '42', '--repo', repo, '--runner', 'json'];
  const env = { ...process.env, PATH: dir, AUDIT_TEST_PR: JSON.stringify(metadata) };
  const missingGh = run(args, { env });
  assert.equal(missingGh.status, 1);
  assert.equal(missingGh.stdout, '');
  assert.match(missingGh.stderr, /^intent-audit: --gh-pr requires GitHub CLI \(gh\) on PATH\n$/);

  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
    const assert = require('node:assert/strict');
    const { writeSync } = require('node:fs');
    assert.equal(process.cwd(), ${JSON.stringify(repo)});
    assert.deepEqual(process.argv.slice(2), ['pr', 'view', '42', '--json', 'title,body,baseRefOid,headRefOid']);
    if (process.env.AUDIT_TEST_GH_UNAUTHENTICATED) {
      writeSync(2, 'GitHub CLI is not authenticated\\nRun gh auth login\\n');
      process.exitCode = 4;
    } else {
      writeSync(1, process.env.AUDIT_TEST_PR);
    }
  `, { mode: 0o755 });
  const result = run(args, { env });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.range, `${base}...${head}`);
  assert.equal(data.resolved_base, fork);
  assert.equal(data.resolved_head, head);
  assert.deepEqual(data.code_changes.map(file => file.path), ['feature.js']);
  assert.deepEqual(data.claimed_intent, {
    claim: null, pr_title: metadata.title, pr_body: metadata.body, commit_subjects: ['Add feature'],
  });
  for (const [flag, field, otherField, otherValue] of [
    ['--pr-title', 'pr_title', 'pr_body', metadata.body],
    ['--pr-body', 'pr_body', 'pr_title', metadata.title],
  ]) {
    const overridden = run([...args, `${flag}=`], { env });
    assert.equal(overridden.status, 0, overridden.stderr);
    const { claimed_intent: intent } = JSON.parse(overridden.stdout);
    assert.equal(intent[field], '');
    assert.equal(intent[otherField], otherValue);
  }
  const missingCommit = '1'.repeat(40);
  const missingRefEnv = { ...env, AUDIT_TEST_PR: JSON.stringify({ ...metadata, headRefOid: missingCommit }) };
  const explicitRange = run(['main~1..main', ...args], { env: missingRefEnv });
  assert.equal(explicitRange.status, 0, explicitRange.stderr);
  const explicit = JSON.parse(explicitRange.stdout);
  assert.equal(explicit.range, 'main~1..main');
  assert.equal(explicit.resolved_head, base);
  assert.equal(explicit.claimed_intent.pr_title, metadata.title);

  for (const [failureEnv, message] of [
    [missingRefEnv, /cannot resolve commit 1{40} locally.*fetch/],
    [{ ...env, AUDIT_TEST_GH_UNAUTHENTICATED: '1' }, /GitHub CLI authentication.*gh auth login/],
  ]) {
    const failed = run(args, { env: failureEnv });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(failed.stderr, message);
    assert.equal(failed.stderr.trim().split('\n').length, 1);
  }
});

test('CLI pipes the prompt to Claude and Codex with the requested arguments', t => {
  const repo = setup(t);
  writeFileSync(join(repo, 'CLAUDE.md'), 'Repository instructions');
  writeFileSync(join(repo, 'AGENTS.md'), 'Repository instructions');
  const dir = join(repo, 'cli-stubs');
  mkdirSync(dir);
  for (const name of ['claude', 'codex']) {
    writeFileSync(join(dir, name), `#!${process.execPath}
      const fs = require('node:fs');
      const prompt = fs.readFileSync(0, 'utf8');
      const cwd = process.cwd();
      const files = fs.readdirSync(cwd);
      fs.writeFileSync('runner-output', 'cleanup must remove this');
      fs.writeFileSync(1, JSON.stringify({ args: process.argv.slice(2), prompt, cwd, files }));
    `, { mode: 0o755 });
  }
  const options = { cwd: repo, env: { ...process.env, PATH: dir + delimiter + process.env.PATH } };
  for (const [args, expected] of [
    [[], ['-p', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config']],
    [['--runner', 'claude', '--model', 'test-claude'],
      ['-p', '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config', '--model', 'test-claude']],
    [['--runner', 'codex', '--model', 'test-codex'],
      ['exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check', '-m', 'test-codex', '-']],
  ]) {
    const result = run(args, options);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.args, expected);
    assert.match(output.prompt, /Save new value/);
    assert.deepEqual(output.files, []);
    assert.notEqual(output.cwd, repo);
    assert.equal(existsSync(output.cwd), false);
  }
});

test('CLI times out both runners and cleans temporary directories even when the runner fails', t => {
  const repo = setup(t);
  const dir = join(repo, 'cli-stubs');
  const cwdLog = join(repo, 'runner-cwd');
  mkdirSync(dir);
  for (const name of ['claude', 'codex']) {
    writeFileSync(join(dir, name), `#!${process.execPath}
      const fs = require('node:fs');
      fs.writeFileSync(process.env.AUDIT_TEST_CWD_LOG, process.cwd());
      fs.writeFileSync('temporary', 'remove this');
      if (process.env.AUDIT_TEST_RUNNER_FAIL) {
        fs.writeSync(2, 'runner fixture failed\\n');
        process.exit(3);
      }
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `, { mode: 0o755 });
  }
  const env = {
    ...process.env, PATH: dir + delimiter + process.env.PATH,
    AUDIT_TEST_CWD_LOG: cwdLog, INTENT_AUDIT_TIMEOUT_MS: '450',
  };
  for (const name of ['claude', 'codex']) {
    for (const [fail, message] of [['', /timed out after 450 ms/], ['yes', /runner fixture failed/]]) {
      const result = run(['--runner', name], {
        cwd: repo, timeout: 5000, env: { ...env, AUDIT_TEST_RUNNER_FAIL: fail },
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, message);
      assert.equal(existsSync(readFileSync(cwdLog, 'utf8')), false);
      rmSync(cwdLog);
    }
  }
});

test('CLI sends API requests with the selected provider and detects API keys', t => {
  const repo = setup(t);
  const preload = join(repo, 'fetch-stub.mjs');
  writeFileSync(preload, `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, options) => {
      const { headers } = options;
      const body = JSON.parse(options.body);
      assert.equal(options.method, 'POST');
      if (process.env.AUDIT_TEST_HTTP_ERROR) return new Response('rate\\nlimit ' + 'x'.repeat(500) + ' secret-tail', { status: 429 });
      const truncated = process.env.AUDIT_TEST_TRUNCATED;
      if (url === 'https://api.anthropic.com/v1/messages') {
        assert.equal(headers['x-api-key'], 'anthropic-test');
        assert.equal(body.model, 'anthropic-model');
        assert.equal(body.max_tokens, 8192);
        assert.match(body.messages[0].content, /確認質問/);
        return Response.json({
          stop_reason: truncated ? 'max_tokens' : 'end_turn',
          content: [{ type: 'text', text: 'anthropic audit' }],
        });
      }
      if (url === 'https://api.openai.com/v1/responses') {
        assert.equal(headers.Authorization, 'Bearer openai-test');
        assert.equal(body.store, false);
        assert.match(body.input, /確認質問/);
        return Response.json({
          status: truncated ? 'incomplete' : 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'openai audit' }] }],
        });
      }
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-model:generateContent');
      assert.equal(headers['x-goog-api-key'], 'gemini-test');
      assert.match(body.contents[0].parts[0].text, /確認質問/);
      return Response.json({ candidates: [{
        finishReason: truncated ? 'MAX_TOKENS' : 'STOP',
        content: { parts: [{ text: 'gemini audit' }] },
      }] });
    };
  `);
  const env = { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '' };
  for (const [args, keys, provider, reason] of [
    [['--provider', 'anthropic', '--model', 'anthropic-model'],
      { ANTHROPIC_API_KEY: 'anthropic-test' }, 'anthropic', 'max_tokens'],
    [[], { OPENAI_API_KEY: 'openai-test' }, 'openai', 'incomplete'],
    [['--provider', 'gemini', '--model', 'models/gemini-model'],
      { OPENAI_API_KEY: 'unused', GEMINI_API_KEY: 'gemini-test' }, 'gemini', 'MAX_TOKENS'],
  ]) {
    const result = run(['--runner', 'api', ...args], { cwd: repo, env: { ...env, ...keys } }, ['--import', preload]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${provider} audit`);
    const partial = run(['--runner', 'api', ...args], {
      cwd: repo, env: { ...env, ...keys, AUDIT_TEST_TRUNCATED: 'yes' },
    }, ['--import', preload]);
    assert.equal(partial.status, 1);
    assert.equal(partial.stdout, '');
    assert.ok(partial.stderr.includes(`${provider} API: incomplete response (${reason})`), partial.stderr);
  }
  const missing = run(['--runner', 'api'], { cwd: repo, env }, ['--import', preload]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /set ANTHROPIC_API_KEY/);
  const rejected = run(['--runner', 'api'], {
    cwd: repo, env: { ...env, OPENAI_API_KEY: 'openai-test', AUDIT_TEST_HTTP_ERROR: 'yes' },
  }, ['--import', preload]);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stderr, `intent-audit: openai API: HTTP 429: rate limit ${'x'.repeat(389)}\n`);
});
