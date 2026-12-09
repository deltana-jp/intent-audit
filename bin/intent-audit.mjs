#!/usr/bin/env node
// CLI の入口。引数を検証し、監査 JSON を抽出して、--runner に応じた形（JSON・プロンプト・LLM の監査結果）で書き出す。
import { writeFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { extractAuditData } from '../src/extract.mjs';
import { repositoryRoot } from '../src/git.mjs';
import { pullRequest } from '../src/github.mjs';
import { buildPrompt } from '../src/prompt.mjs';
import { llmRunners, providerNames, runAudit } from '../src/runners.mjs';

const help = `Usage: intent-audit [range] [options]

  [range]                     <base>..<head> or <base>...<head> (default: HEAD~1..HEAD)
                              Use base...head (three dots) when comparing a PR.
  --repo <dir>                Git repository (default: current directory)
  --runner <name>             json, prompt, claude, codex, or api (default: claude)
  --model <name>              Model for the selected runner
  --provider <name>           anthropic, openai, or gemini (default: detect API key)
  --claim <text>              Developer's statement of intent
  --gh-pr <number>            Get the PR title, description, and range from GitHub CLI
  --resolve-issues             Look up up to five referenced GitHub issues or PRs (default: off)
  --pr-title <text>           Pull request title
  --pr-body <text>            Pull request description
  --rules <file>              Project rules (default: .intent-audit.md from the resolved base)
  --max-json-bytes <n>        JSON budget (default: 150000)
  --out <file>                Write result to a file
  --help                      Show this help
`;

const DEFAULT_RANGE = 'HEAD~1..HEAD';
// LLM を呼ばずに、監査 JSON かプロンプトをそのまま出すランナー
const outputRunners = ['json', 'prompt'];
// 決定論メモに並べる切り詰めファイルの数
const LISTED_TRUNCATED_FILES = 5;

function assertPositiveInteger(value, flag) {
  if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
    throw new Error(`${flag} must be a positive integer`);
  }
}

/** 引数を読んで検証する。--help があれば、parseArgs による構文の検査だけで返す。 */
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: process.cwd() },
      runner: { type: 'string', default: 'claude' },
      model: { type: 'string' },
      provider: { type: 'string' },
      claim: { type: 'string' },
      'gh-pr': { type: 'string' },
      'resolve-issues': { type: 'boolean', default: false },
      'pr-title': { type: 'string' },
      'pr-body': { type: 'string' },
      rules: { type: 'string' },
      'max-json-bytes': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return values;
  if (positionals.length > 1) throw new Error('expected at most one range');
  if (![...outputRunners, ...llmRunners].includes(values.runner)) throw new Error(`unknown runner: ${values.runner}`);
  if (values.provider !== undefined && !providerNames.includes(values.provider)) {
    throw new Error(`unknown provider: ${values.provider}`);
  }
  assertPositiveInteger(values['max-json-bytes'], '--max-json-bytes');
  assertPositiveInteger(values['gh-pr'], '--gh-pr');
  return { ...values, range: positionals[0] };
}

/**
 * extractAuditData に渡す監査対象を決める。--gh-pr があれば、PR のタイトル・本文・比較範囲を gh から取る。
 * 明示した範囲・--pr-title・--pr-body は PR の情報より優先する。
 */
function auditTarget(values) {
  const prNumber = values['gh-pr'];
  // --gh-pr のときは、gh をリポジトリのルートで実行する。
  const repo = prNumber === undefined ? values.repo : repositoryRoot(values.repo);
  const pr = prNumber === undefined ? undefined : pullRequest(repo, Number(prNumber));
  const range = values.range ?? (pr ? pr.range : DEFAULT_RANGE);
  if (range === undefined) throw new Error(`gh pr view ${prNumber}: missing or invalid base/head commit IDs`);
  const budget = values['max-json-bytes'];
  return {
    repo,
    range,
    claim: values.claim,
    prTitle: values['pr-title'] ?? pr?.title,
    prBody: values['pr-body'] ?? pr?.body,
    rulesFile: values.rules,
    maxJsonBytes: budget === undefined ? undefined : Number(budget),
    resolveIssues: values['resolve-issues'],
  };
}

/** --runner に応じた出力を作る。差分が空なら LLM を呼ばない。 */
async function renderResult(data, { runner, model, provider }) {
  if (runner === 'json') return JSON.stringify(data);
  if (runner === 'prompt') return buildPrompt(data);
  if (data.blind_spots.empty_diff) return emptyDiffResult(data);
  const result = await runAudit({ prompt: buildPrompt(data), runner, model, provider });
  return appendAuditNotes(result, data);
}

function emptyDiffResult(data) {
  let result = `base: ${data.resolved_base}\nhead: ${data.resolved_head}\n差分が空のため未監査（LLM 未実行）\n`;
  if (data.blind_spots.reversed_range) result += '比較範囲が逆向きです（head が base の祖先）。\n';
  return result;
}

/** LLM の監査結果の後ろに、監査の前提にかかわる事実（切り詰め・逆向きの範囲・ルール変更など）を書き足す。 */
function appendAuditNotes(result, data) {
  const {
    truncated_files: truncated, budget_exceeded, reversed_range, rules_modified, modified_rule_files,
    issue_lookup_failures,
  } = data.blind_spots;
  const notes = [];
  if (truncated.length) {
    const paths = truncated.slice(0, LISTED_TRUNCATED_FILES).map(path => JSON.stringify(path)).join('、');
    notes.push(`- 差分の一部を省略したファイルは ${truncated.length} 件です`
      + `（先頭${LISTED_TRUNCATED_FILES}件までを表示）。${paths}。`
      + '詳細を含めるには --max-json-bytes を増やしてください。');
  }
  if (budget_exceeded) {
    notes.push('- 切り詰め後も JSON が上限を超えています。必要に応じて --max-json-bytes を増やしてください。');
  }
  if (reversed_range) {
    notes.push('- head は base の祖先です。比較範囲が逆向きの可能性があります。');
  }
  if (rules_modified) {
    const paths = modified_rule_files.map(path => JSON.stringify(path)).join('、');
    notes.push(`- 比較範囲内でルールが変更されたファイルは ${paths} です。`);
  }
  if (issue_lookup_failures?.length) {
    const refs = issue_lookup_failures.map(({ number }) => `#${number}`).join('、');
    notes.push(`- Issue/PR の取得に失敗しました（${refs}）。`);
  }
  if (!notes.length) return result;
  return `${result.trimEnd()}\n\n---\n[intent-audit 決定論メモ]\n${notes.join('\n')}\n`;
}

/** --out があればファイルへ、なければ stdout へ書く。端末に出すときは末尾の改行を補う。 */
function writeResult(result, out) {
  if (out !== undefined) {
    writeFileSync(out, result);
    return;
  }
  writeFileSync(1, result);
  if (process.stdout.isTTY && !result.endsWith('\n')) writeSync(1, '\n');
}

async function main() {
  const values = parseOptions();
  if (values.help) {
    writeSync(1, help);
    return;
  }
  const data = extractAuditData(auditTarget(values));
  writeResult(await renderResult(data, values), values.out);
}

try {
  await main();
} catch (error) {
  writeSync(2, `intent-audit: ${error.message.split('\n')[0]}\n`);
  process.exitCode = 1;
}
