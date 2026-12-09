// 変更の意図を読む材料を集める。PR とコミットが述べる意図、プロジェクトルール、
// 変更された行を書いた過去のコミット（original_commits）の本文と、そこから参照される Issue/PR。
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { defaultRulesPath, isRuleFile, ruleFileNames } from './classify.mjs';
import { commitBody, showFile } from './git.mjs';
import { issueOrPullRequest } from './github.mjs';

// 文字数の上限はコードポイント単位
const MAX_RULES_CHARS = 4000;
const MAX_COMMIT_BODIES = 10;
const COMMIT_BODY_CHARS = 400;
const ORIGINAL_COMMIT_BODY_CHARS = 240;
const MAX_RESOLVED_ISSUES = 5;
const ISSUE_BODY_CHARS = 400;

// "#123" や "ABC-123" の形の Issue の参照（英数字の直後に続くものは除く）
const issueReference = /(?<![A-Za-z0-9])(?:#\d+\b|[A-Z][A-Z0-9]{1,9}-\d+\b)/g;
// Issue の参照と同じ形をした技術用語
const technicalReferences = new Set([
  'UTF-8', 'UTF-16', 'UTF-32', 'SHA-1', 'SHA-2', 'SHA-3', 'SHA-224', 'SHA-256', 'SHA-384', 'SHA-512',
  'MD-5', 'HTTP-1', 'HTTP-2', 'HTTP-3', 'TLS-1', 'SSL-2', 'SSL-3', 'ISO-8601',
]);

/** text の先頭 limit 文字（コードポイント単位なので、サロゲートペアを分断しない）。 */
function excerpt(text, limit) {
  return Array.from(text).slice(0, limit).join('');
}

/** PR とコミットが述べる意図（claimed_intent）。本文のあるコミットは先頭10件まで、本文は400文字まで載せる。 */
export function claimedIntent({ prTitle, prBody, claim, commits }) {
  return {
    pr_title: prTitle ?? null, pr_body: prBody ?? null, claim: claim ?? null,
    commit_subjects: commits.map(({ summary }) => summary),
    commit_bodies: commits.filter(({ body }) => body).slice(0, MAX_COMMIT_BODIES)
      .map(commit => ({ ...commit, body: excerpt(commit.body, COMMIT_BODY_CHARS) })),
  };
}

/**
 * プロジェクトルールの本文（先頭4000文字）。rulesFile があればそのファイル、なければ比較元（base）の
 * .intent-audit.md、それもなければ比較元の AGENTS.md と CLAUDE.md をつなげたもの。どれもなければ null。
 * 既定では比較元から読むので、比較範囲内でルールを書き換えても監査の基準は変わらない。
 */
export function readProjectRules(repo, base, rulesFile) {
  let contents = rulesFile === undefined ? showFile(repo, base, defaultRulesPath) : readFileSync(rulesFile, 'utf8');
  if (contents === null) {
    const sections = ruleFileNames.map(name => [name, showFile(repo, base, name)])
      .filter(([, text]) => text !== null).map(([name, text]) => `# ${name}\n${text}`);
    contents = sections.length ? sections.join('\n') : null;
  }
  return contents === null ? null : excerpt(contents, MAX_RULES_CHARS);
}

/** files（diffNameStatus の結果）のうち、変更前か変更後のパスがルールのファイルであるもののパス（重複なし）。 */
export function modifiedRuleFiles(root, files, rulesFile) {
  // --rules のファイルは、リポジトリのルートからの / 区切りのパスにして比べる。
  const explicitRulesPath = rulesFile === undefined
    ? undefined
    : relative(root, resolve(rulesFile)).split(sep).join('/');
  return [...new Set(files.flatMap(({ path, old_path: oldPath }) =>
    [path, oldPath].filter(candidate => candidate !== undefined && isRuleFile(candidate, explicitRulesPath)),
  ))];
}

/**
 * original_commits に出てくるコミットのうち、本文か Issue の参照があるものの詳細
 * { [sha]: { date, summary, body?, issue_refs? } }。code_changes・contracts・テスト・その他のファイルの順に、
 * ファイル自身と各 hunk の original_commits を見て、初めて出てきた順に並べる。
 */
export function collectOriginalCommitDetails(data) {
  const seen = new Set();
  const details = {};
  const files = [
    ...data.code_changes, ...Object.values(data.contracts).flat(),
    ...data.test_changes.diff_excerpts, ...data.other_files,
  ];
  for (const file of files) {
    for (const { original_commits: commits = [] } of [file, ...(file.hunks ?? [])]) {
      for (const { sha, date, summary } of commits) {
        if (seen.has(sha)) continue;
        seen.add(sha);
        const body = commitBody(data.repo, sha);
        const matches = `${summary}\n${body}`.match(issueReference) ?? [];
        const issueRefs = [...new Set(matches.filter(ref => !technicalReferences.has(ref)))];
        if (!body && !issueRefs.length) continue;
        details[sha] = { date, summary };
        if (body) details[sha].body = excerpt(body, ORIGINAL_COMMIT_BODY_CHARS);
        if (issueRefs.length) details[sha].issue_refs = issueRefs;
      }
    }
  }
  return details;
}

/**
 * original_commit_details が参照する GitHub の Issue/PR（"#123" か "GH-123"）を、出てきた順に5件まで gh で引き、
 * data.resolved_issues に入れる。引けなかったものは blind_spots.issue_lookup_failures に記録する。
 * ghTimeout は gh の待ち時間（ミリ秒、省略時は既定値）。
 */
export function resolveOriginalIssues(data, ghTimeout) {
  const numbers = new Set();
  for (const { issue_refs: refs = [] } of Object.values(data.original_commit_details)) {
    for (const ref of refs) {
      const match = /^(?:#|GH-)(\d+)$/.exec(ref);
      if (!match) continue;
      const number = Number(match[1]);
      if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
    }
  }
  data.resolved_issues = [];
  for (const number of [...numbers].slice(0, MAX_RESOLVED_ISSUES)) {
    try {
      const { kind, title, state, body, url } = issueOrPullRequest(data.repo, number, ghTimeout);
      const bodyExcerpt = excerpt(body ?? '', ISSUE_BODY_CHARS);
      data.resolved_issues.push({ number, kind, title, state, body_excerpt: bodyExcerpt, url });
    } catch (error) {
      (data.blind_spots.issue_lookup_failures ??= []).push({ number, reason: error.message });
    }
  }
}
