#!/usr/bin/env node
import { writeFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { extractAuditData } from '../src/extract.mjs';
import { pullRequest, repositoryRoot } from '../src/git.mjs';
import { buildPrompt } from '../src/prompt.mjs';
import { runAudit } from '../src/runners.mjs';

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

function appendAuditNotes(result, data) {
  const {
    truncated_files: truncated, budget_exceeded, reversed_range, rules_modified, modified_rule_files,
    issue_lookup_failures,
  } = data.blind_spots;
  const notes = [];
  if (truncated.length) {
    const paths = truncated.slice(0, 5).map(path => JSON.stringify(path)).join('、');
    notes.push(`- 差分の一部を省略したファイルは ${truncated.length} 件です（先頭5件までを表示）。${paths}。詳細を含めるには --max-json-bytes を増やしてください。`);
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

async function main() {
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
  if (values.help) {
    writeSync(1, help);
    return;
  }
  if (positionals.length > 1) throw new Error('expected at most one range');
  if (!['json', 'prompt', 'claude', 'codex', 'api'].includes(values.runner)) {
    throw new Error(`unknown runner: ${values.runner}`);
  }
  if (values.provider !== undefined && !['anthropic', 'openai', 'gemini'].includes(values.provider)) {
    throw new Error(`unknown provider: ${values.provider}`);
  }
  const budget = values['max-json-bytes'];
  if (budget !== undefined && (!/^\d+$/.test(budget) || !Number.isSafeInteger(Number(budget)) || Number(budget) < 1)) {
    throw new Error('--max-json-bytes must be a positive integer');
  }
  const prNumber = values['gh-pr'];
  if (prNumber !== undefined && (!/^\d+$/.test(prNumber) || !Number.isSafeInteger(Number(prNumber)) || Number(prNumber) < 1)) {
    throw new Error('--gh-pr must be a positive integer');
  }

  const repo = prNumber === undefined ? values.repo : repositoryRoot(values.repo);
  const pr = prNumber === undefined ? undefined : pullRequest(repo, Number(prNumber));
  const range = positionals[0] ?? (pr ? pr.range : 'HEAD~1..HEAD');
  if (range === undefined) throw new Error(`gh pr view ${prNumber}: missing or invalid base/head commit IDs`);
  const { runner } = values;
  const usesLlm = ['claude', 'codex', 'api'].includes(runner);
  const data = extractAuditData({
    repo,
    range,
    claim: values.claim,
    prTitle: values['pr-title'] ?? pr?.title,
    prBody: values['pr-body'] ?? pr?.body,
    rulesFile: values.rules,
    maxJsonBytes: budget === undefined ? undefined : Number(budget),
    resolveIssues: values['resolve-issues'],
  });
  let result;
  if (usesLlm && data.blind_spots.empty_diff) {
    result = `base: ${data.resolved_base}\nhead: ${data.resolved_head}\n差分が空のため未監査（LLM 未実行）\n`;
    if (data.blind_spots.reversed_range) result += '比較範囲が逆向きです（head が base の祖先）。\n';
  } else {
    result = await runAudit({
      data,
      prompt: runner === 'json' ? undefined : buildPrompt(data),
      runner,
      model: values.model,
      provider: values.provider,
    });
    if (usesLlm) result = appendAuditNotes(result, data);
  }
  if (values.out !== undefined) {
    writeFileSync(values.out, result);
  } else {
    writeFileSync(1, result);
    if (process.stdout.isTTY && !result.endsWith('\n')) writeSync(1, '\n');
  }
}

try {
  await main();
} catch (error) {
  writeSync(2, `intent-audit: ${error.message.split('\n')[0]}\n`);
  process.exitCode = 1;
}
