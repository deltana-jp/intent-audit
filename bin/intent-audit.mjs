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
  --pr-title <text>           Pull request title
  --pr-body <text>            Pull request description
  --rules <file>              Project rules (default: .intent-audit.md from the resolved base)
  --max-json-bytes <n>        JSON budget (default: 45000)
  --out <file>                Write result to a file
  --help                      Show this help
`;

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
  const data = extractAuditData({
    repo,
    range,
    claim: values.claim,
    prTitle: values['pr-title'] ?? pr?.title,
    prBody: values['pr-body'] ?? pr?.body,
    rulesFile: values.rules,
    maxJsonBytes: budget === undefined ? undefined : Number(budget),
  });
  const result = await runAudit({
    data,
    prompt: values.runner === 'json' ? undefined : buildPrompt(data),
    runner: values.runner,
    model: values.model,
    provider: values.provider,
  });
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
