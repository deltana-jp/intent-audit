// 比較範囲の差分から監査 JSON を作る。JSON の骨組み（欄とキーの順番）はここで決まる。
import { fitToBudget } from './budget.mjs';
import { addChangedFile, contractKeys } from './changes.mjs';
import { fileKinds } from './classify.mjs';
import { diffNameStatus, diffNumstat, isAncestor, logCommits, repositoryRoot, resolveRange } from './git.mjs';
import {
  claimedIntent, collectOriginalCommitDetails, modifiedRuleFiles, readProjectRules, resolveOriginalIssues,
} from './intent.mjs';

const DEFAULT_MAX_JSON_BYTES = 150000;
// 変更ファイル数か、追加と削除の合計行数がこれ以上なら large_diff
const LARGE_DIFF_FILES = 50;
const LARGE_DIFF_LINES = 1000;

/**
 * repo の range（"<base>..<head>" か "<base>...<head>"）を監査する JSON を作る。
 * rulesFile がなければ、比較元のルールのファイルを読む。resolveIssues なら、original_commits が参照する
 * Issue/PR を gh で引く（ghTimeout は gh の待ち時間のミリ秒で、省略時は既定値）。JSON が maxJsonBytes を
 * 超えたら、意図を読む手がかりとして価値の低いものから削る。
 */
export function extractAuditData({
  repo, range, claim, prTitle, prBody, rulesFile, maxJsonBytes = DEFAULT_MAX_JSON_BYTES, resolveIssues = false,
  ghTimeout,
}) {
  if (!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < 1) {
    throw new Error('maxJsonBytes must be a positive integer');
  }

  const root = repositoryRoot(repo);
  const { base, head, diffExpr } = resolveRange(root, range);
  const files = diffNameStatus(root, diffExpr);
  const stats = diffNumstat(root, diffExpr);
  const commits = logCommits(root, diffExpr);
  const ruleFiles = modifiedRuleFiles(root, files, rulesFile);
  const data = {
    repo: root,
    range,
    resolved_base: base,
    resolved_head: head,
    claimed_intent: claimedIntent({ prTitle, prBody, claim, commits }),
    project_rules: readProjectRules(root, base, rulesFile),
    summary: {
      files_by_kind: Object.fromEntries(fileKinds.map(kind => [kind, 0])),
      total_files: files.length, total_added_lines: 0, total_removed_lines: 0,
    },
    contracts: Object.fromEntries(contractKeys.map(key => [key, []])),
    code_changes: [],
    other_files: [],
    test_changes: {
      files: [], added_lines: 0, removed_lines: 0, tests_deleted_or_modified: [], zero_test_changes: true,
      diff_excerpts: [],
    },
    blind_spots: {
      binary_files: [], renamed_files: [], truncated_files: [], di_or_reflection_hints: [], large_diff: false,
      blame_failures: [], rules_modified: ruleFiles.length > 0, modified_rule_files: ruleFiles,
      empty_diff: files.length === 0, reversed_range: base !== head && isAncestor(root, head, base),
    },
  };

  const target = { root, base, head, diffExpr };
  for (const file of files) addChangedFile(data, target, file, stats.get(file.path));

  const { summary, test_changes: tests, blind_spots: blind } = data;
  tests.zero_test_changes = tests.files.length === 0;
  blind.large_diff = files.length >= LARGE_DIFF_FILES
    || summary.total_added_lines + summary.total_removed_lines >= LARGE_DIFF_LINES;
  data.original_commit_details = collectOriginalCommitDetails(data);
  if (resolveIssues) resolveOriginalIssues(data, ghTimeout);
  fitToBudget(data, maxJsonBytes);
  return data;
}
