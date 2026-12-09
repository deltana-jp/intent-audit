import { readFileSync } from 'node:fs';
import { basename, relative, resolve, sep } from 'node:path';
import { diffGradle, diffManifest, diffPackageManifest, diffStringResources, diffWorkflow } from './contracts.mjs';
import {
  blameFileTopCommits, blameRange, commitBody, diffFile, diffNameStatus, diffNumstat,
  isAncestor, issueOrPullRequest, logCommits, parseHunks, repositoryRoot, resolveRange, showFile,
} from './git.mjs';

const kinds = ['manifest', 'gradle', 'strings', 'package_manifest', 'workflow', 'main_code', 'test_code', 'docs', 'other'];
const contractKeys = {
  manifest: 'manifest', gradle: 'gradle', strings: 'strings',
  package_manifest: 'package_manifest', workflow: 'workflows',
};
const sourceFile = /\.(?:[cm]?[jt]sx?|kt|kts|java|groovy|scala|xml|aidl|swift|m|mm|h|hpp|c|cc|cpp|cs|go|rs|py|rb|php|sh|bash|sql|vue|svelte|css|scss|html|dart|lua)$/i;
const rulesPath = '.intent-audit.md';
const ruleNames = new Set(['AGENTS.md', 'CLAUDE.md']);
const importantDocumentNames = new Set([...ruleNames, 'README.md', 'SPEC.md']);

function isImportantDocument(path) {
  const name = basename(path);
  return importantDocumentNames.has(name) || /privacy/i.test(name);
}

function classify(path) {
  const name = basename(path);
  if (name === 'AndroidManifest.xml') return 'manifest';
  if (/\.gradle(?:\.kts)?$/.test(name) || name === 'libs.versions.toml') return 'gradle';
  if (name === 'strings.xml') return 'strings';
  if (name === 'package.json' || name === 'manifest.json') return 'package_manifest';
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return 'workflow';
  if (!sourceFile.test(name) && (/(?:^|\/)(?:docs|documentation)\//i.test(path) ||
      /\.(?:md|markdown|rst|adoc)$/i.test(name) ||
      /^(?:readme|license|changelog|contributing|notice)(?:\.|$)/i.test(name))) return 'docs';
  if (/(?:^|\/)(?:__tests__|tests?|specs?|androidTest|testFixtures|commonTest|jvmTest|integrationTest|e2e)\//i.test(path) ||
      /(?:[._-](?:test|spec)|Tests?|Spec)\.[^.]+$/.test(name) ||
      /^test_[^/]+\.[^.]+$/i.test(name)) return 'test_code';
  return sourceFile.test(name) ? 'main_code' : 'other';
}

function readRules(repo, base, rulesFile) {
  const contents = rulesFile === undefined ? showFile(repo, base, rulesPath) : readFileSync(rulesFile, 'utf8');
  return contents === null ? null : Array.from(contents).slice(0, 4000).join('');
}

const hintPattern = /@(Provides|Binds(?:OptionalOf|Instance)?|Inject|Module|Component|Subcomponent|InstallIn)\b|\b(?:Class\.forName|getDeclaredField(?:s)?|getDeclaredMethod(?:s)?|getDeclaredConstructor(?:s)?|loadClass)\b/g;

function reflectionHints(lines) {
  const hints = new Set();
  for (const line of lines) {
    for (const [hint] of line.matchAll(hintPattern)) hints.add(hint);
  }
  return [...hints].sort();
}

function removedSymbols(lines) {
  const symbols = new Set();
  const declaration = /(?:^|[\s;{])(?:class|interface|object|fun|function|enum|struct|record|trait|type)\s+([$\p{ID_Start}][$\p{ID_Continue}]*)|\bandroid:id\s*=\s*['"]@\+?id\/([\w.]+)['"]/gu;
  for (const line of lines) {
    for (const [, name, androidId] of line.matchAll(declaration)) symbols.add(name ?? androidId);
  }
  return [...symbols];
}

function fileLines(contents) {
  if (!contents) return [];
  const lines = contents.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function recordBlame(failures, path, blame) {
  try {
    return blame();
  } catch (error) {
    if (!failures.some(failure => failure.path === path && failure.reason === error.message)) {
      failures.push({ path, reason: error.message });
    }
    return [];
  }
}

function blamedHunks(repo, base, file, diff, blameFailures) {
  const basePath = file.old_path ?? file.path;
  let oldIsBlob;
  return parseHunks(diff).map(({ header, removed, added, oldStart, oldCount }) => {
    if (oldCount && oldIsBlob === undefined) {
      oldIsBlob = !/^Subproject commit [a-f0-9]+(?:-dirty)?$/.test(removed[0]) ||
        showFile(repo, base, basePath) !== null;
    }
    return {
      header, removed, added,
      original_commits: oldCount && oldIsBlob
        ? recordBlame(blameFailures, basePath, () => blameRange(repo, base, basePath, oldStart, oldCount))
        : [],
    };
  });
}

function codeChange(repo, base, file, diff, binary, blameFailures) {
  const { status, path } = file;
  if (status === 'D') {
    const contents = binary ? null : showFile(repo, base, path);
    const lines = fileLines(contents);
    return {
      change: {
        path, status, deleted_file: true, line_count: binary ? null : lines.length,
        removed_symbols: removedSymbols(lines),
        original_commits: lines.length
          ? recordBlame(blameFailures, path, () => blameFileTopCommits(repo, base, path, 5)) : [],
        ...(lines.length ? { hunks: [{ header: `@@ -1,${lines.length} +0,0 @@`, removed: lines, added: [] }] } : {}),
      },
      hints: reflectionHints(lines),
    };
  }

  const hunks = blamedHunks(repo, base, file, diff, blameFailures);
  return {
    change: { ...file, hunks },
    hints: reflectionHints(hunks.flatMap(({ removed, added }) => [...removed, ...added])),
  };
}

function sideDiff(before, after) {
  const removed = fileLines(before);
  const added = fileLines(after);
  return [
    `@@ -${removed.length ? 1 : 0},${removed.length} +${added.length ? 1 : 0},${added.length} @@`,
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
  ].join('\n');
}

function contractChange(kind, file, before, after, diff) {
  switch (kind) {
    case 'manifest': return diffManifest(before, after, diff);
    case 'gradle': return diffGradle(file, before, after, diff);
    case 'strings': return diffStringResources(before, after, diff);
    case 'package_manifest': return diffPackageManifest(before, after, diff);
    case 'workflow': return diffWorkflow(diff);
  }
}

function excerpt(text, limit) {
  return Array.from(text).slice(0, limit).join('');
}

const issueReference = /(?<![A-Za-z0-9])(?:#\d+\b|[A-Z][A-Z0-9]{1,9}-\d+\b)/g;
const technicalReferences = new Set([
  'UTF-8', 'UTF-16', 'UTF-32', 'SHA-1', 'SHA-2', 'SHA-3', 'SHA-224', 'SHA-256', 'SHA-384', 'SHA-512',
  'MD-5', 'HTTP-1', 'HTTP-2', 'HTTP-3', 'TLS-1', 'SSL-2', 'SSL-3', 'ISO-8601',
]);

function collectOriginalCommitDetails(data) {
  const seen = new Set();
  const details = {};
  for (const file of [...data.code_changes, ...data.other_files]) {
    for (const { original_commits: commits = [] } of [file, ...(file.hunks ?? [])]) {
      for (const { sha, date, summary } of commits) {
        if (seen.has(sha)) continue;
        seen.add(sha);
        const body = commitBody(data.repo, sha);
        const matches = `${summary}\n${body}`.match(issueReference) ?? [];
        const issueRefs = [...new Set(matches.filter(ref => !technicalReferences.has(ref)))];
        if (!body && !issueRefs.length) continue;
        details[sha] = { date, summary };
        if (body) details[sha].body = excerpt(body, 240);
        if (issueRefs.length) details[sha].issue_refs = issueRefs;
      }
    }
  }
  return details;
}

function resolveOriginalIssues(data) {
  const numbers = new Set();
  for (const { issue_refs: refs = [] } of Object.values(data.original_commit_details)) {
    for (const ref of refs) {
      const match = /^(?:#|GH-)(\d+)$/.exec(ref);
      if (!match) continue;
      const number = Number(match[1]);
      if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
      if (numbers.size === 5) break;
    }
    if (numbers.size === 5) break;
  }
  data.resolved_issues = [];
  for (const number of numbers) {
    try {
      const { kind, title, state, body, url } = issueOrPullRequest(data.repo, number);
      data.resolved_issues.push({ number, kind, title, state, body_excerpt: excerpt(body ?? '', 400), url });
    } catch (error) {
      (data.blind_spots.issue_lookup_failures ??= []).push({ number, reason: error.message });
    }
  }
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function keepHunkLines(hunks, lineCount) {
  const result = [];
  for (const hunk of hunks) {
    if (!lineCount) break;
    const half = Math.floor(lineCount / 2);
    const removedCount = Math.min(hunk.removed.length, Math.max(lineCount - half, lineCount - hunk.added.length));
    const removed = hunk.removed.slice(0, removedCount);
    const added = hunk.added.slice(0, lineCount - removed.length);
    lineCount -= removed.length + added.length;
    result.push({ ...hunk, removed, added });
  }
  return result;
}

function fitChange(change, availableBytes) {
  let best = { ...change, hunks: [] };
  if (jsonBytes(best) > availableBytes) return best;

  let low = 1;
  let high = change.hunks.reduce((sum, hunk) => sum + hunk.removed.length + hunk.added.length, 0);
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = { ...change, hunks: keepHunkLines(change.hunks, count) };
    if (jsonBytes(candidate) <= availableBytes) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best;
}

function fitToBudget(data, maxBytes) {
  let bytes = jsonBytes(data);
  if (bytes <= maxBytes) return;
  const blind = data.blind_spots;
  const truncated = new Set();
  const recordTruncation = path => {
    if (!truncated.has(path)) {
      bytes += jsonBytes(path) + (truncated.size ? 1 : 0);
      truncated.add(path);
    }
    if (!blind.large_diff) {
      blind.large_diff = true;
      bytes -= 1;
    }
  };

  const trimHunks = (changes, keepEmptyHunks, include) => {
    if (bytes <= maxBytes) return;
    const entries = changes
      .map((change, index) => ({ change, index, size: jsonBytes(change.hunks ?? []) }))
      .filter(({ change }) => change.hunks?.length > 0 && include(change))
      .sort((left, right) => right.size - left.size);
    for (const { change, index } of entries) {
      if (bytes <= maxBytes) break;
      const previousBytes = jsonBytes(change);
      recordTruncation(change.path);
      const fitted = fitChange(change, maxBytes - bytes + previousBytes);
      if (!keepEmptyHunks && !fitted.hunks.length) delete fitted.hunks;
      bytes += jsonBytes(fitted) - previousBytes;
      changes[index] = fitted;
    }
  };

  const ruleFiles = new Set(blind.modified_rule_files);
  const isRuleFile = file => ruleFiles.has(file.path) || (file.old_path !== undefined && ruleFiles.has(file.old_path));
  trimHunks(data.code_changes, true, change => change.status === 'A');

  const bodies = [
    ...Object.values(data.original_commit_details).map(entry => ({ entry, key: 'body' })),
    ...(data.resolved_issues ?? []).map(entry => ({ entry, key: 'body_excerpt' })),
  ].filter(({ entry, key }) => key in entry)
    .map(({ entry, key }) => ({ entry, key, size: jsonBytes({ [key]: entry[key] }) - 1 }))
    .sort((left, right) => right.size - left.size);
  for (const { entry, key, size } of bodies) {
    if (bytes <= maxBytes) break;
    delete entry[key];
    bytes -= size;
  }

  trimHunks(data.other_files, false, file => !isRuleFile(file));
  const modifiedTests = new Set(data.test_changes.tests_deleted_or_modified);
  const isModifiedTest = file => modifiedTests.has(file.old_path ?? file.path);
  trimHunks(data.test_changes.diff_excerpts, false, file => !isModifiedTest(file));
  trimHunks(data.test_changes.diff_excerpts, false, isModifiedTest);
  trimHunks(data.code_changes, false, change => change.deleted_file);
  if (bytes > maxBytes) {
    const deleted = data.code_changes.filter(change => change.deleted_file);
    for (const [key, keep] of [['removed_symbols', 0], ['original_commits', 2]]) {
      const entries = deleted.filter(change => change[key].length > keep)
        .map(change => ({ change, size: jsonBytes(change[key]) }))
        .sort((left, right) => right.size - left.size);
      for (const { change } of entries) {
        if (bytes <= maxBytes) break;
        const previousBytes = jsonBytes(change);
        recordTruncation(change.path);
        if (keep) change[key] = change[key].slice(0, keep);
        else delete change[key];
        bytes += jsonBytes(change) - previousBytes;
      }
    }
  }
  trimHunks(data.code_changes, true, change => !change.deleted_file && change.status !== 'A');
  trimHunks(data.other_files, false, isRuleFile);
  blind.truncated_files = [...truncated];
  if (jsonBytes(data) > maxBytes) blind.budget_exceeded = true;
}

function fileExcerpt(file, diff, stats, blamed) {
  const { added, removed, binary } = stats;
  const excerpt = { ...file, added_lines: added, removed_lines: removed };
  if (!binary) excerpt.hunks = blamed ?? parseHunks(diff).map(({ header, added, removed }) => ({ header, added, removed }));
  return excerpt;
}

export function extractAuditData({
  repo, range, claim, prTitle, prBody, rulesFile, maxJsonBytes = 150000, resolveIssues = false,
}) {
  if (!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < 1) throw new Error('maxJsonBytes must be a positive integer');

  const root = repositoryRoot(repo);
  const { base, head, diffExpr } = resolveRange(root, range);
  const files = diffNameStatus(root, diffExpr);
  const stats = diffNumstat(root, diffExpr);
  const commits = logCommits(root, diffExpr);
  const explicitRulesPath = rulesFile === undefined ? undefined : relative(root, resolve(rulesFile)).split(sep).join('/');
  const modifiedRuleFiles = [...new Set(files.flatMap(({ path, old_path: oldPath }) =>
    [path, oldPath].filter(candidate => candidate !== undefined &&
      (candidate === rulesPath || candidate === explicitRulesPath || ruleNames.has(basename(candidate)))),
  ))];
  const data = {
    repo: root,
    range,
    resolved_base: base,
    resolved_head: head,
    claimed_intent: {
      pr_title: prTitle ?? null, pr_body: prBody ?? null, claim: claim ?? null,
      commit_subjects: commits.map(({ summary }) => summary),
      commit_bodies: commits.filter(({ body }) => body).slice(0, 10)
        .map(commit => ({ ...commit, body: excerpt(commit.body, 400) })),
    },
    project_rules: readRules(root, base, rulesFile),
    summary: {
      files_by_kind: Object.fromEntries(kinds.map(kind => [kind, 0])),
      total_files: files.length, total_added_lines: 0, total_removed_lines: 0,
    },
    contracts: Object.fromEntries(Object.values(contractKeys).map(key => [key, []])),
    code_changes: [],
    other_files: [],
    test_changes: {
      files: [], added_lines: 0, removed_lines: 0, tests_deleted_or_modified: [], zero_test_changes: true, diff_excerpts: [],
    },
    blind_spots: {
      binary_files: [], renamed_files: [], truncated_files: [], di_or_reflection_hints: [], large_diff: false,
      blame_failures: [], rules_modified: modifiedRuleFiles.length > 0, modified_rule_files: modifiedRuleFiles,
      empty_diff: files.length === 0, reversed_range: base !== head && isAncestor(root, head, base),
    },
  };
  const { summary, contracts, code_changes: codeChanges, test_changes: tests, blind_spots: blind } = data;
  for (const file of files) {
    const { path, old_path: oldPath, status } = file;
    const kind = classify(path);
    const oldKind = status === 'A' ? null : classify(oldPath ?? path);
    const newKind = status === 'D' ? null : kind;
    const stat = stats.get(path);
    const { added, removed, binary } = stat;
    summary.files_by_kind[kind] += 1;
    summary.total_added_lines += added;
    summary.total_removed_lines += removed;
    if (binary) blind.binary_files.push(path);
    if (status.startsWith('R')) blind.renamed_files.push(file);

    const hasTests = kind === 'test_code' || oldKind === 'test_code';
    const otherKind = [kind, oldKind].find(candidate => candidate === 'docs' || candidate === 'other');
    const contractKinds = [...new Set([oldKind, newKind])].filter(candidate => contractKeys[candidate]);
    const hasCode = kind === 'main_code' || oldKind === 'main_code';
    const diff = !binary && (contractKinds.length || hasTests || otherKind || (hasCode && status !== 'D'))
      ? diffFile(root, diffExpr, path, oldPath)
      : '';

    if (hasTests) {
      tests.files.push(path);
      tests.diff_excerpts.push(fileExcerpt(file, diff, stat));
      tests.added_lines += added;
      tests.removed_lines += removed;
      const testDisabledInAdded = diff && /^\+.*(?:@Ignore\b|@Disabled\b|\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\()/m.test(diff);
      if (oldKind === 'test_code' && (status === 'D' || newKind !== 'test_code' || binary || removed > 0 || testDisabledInAdded)) {
        tests.tests_deleted_or_modified.push(oldPath ?? path);
      }
    }

    if (otherKind) {
      const blame = removed > 0 && (isImportantDocument(path) || isImportantDocument(oldPath ?? path));
      const hunks = blame ? blamedHunks(root, base, file, diff, blind.blame_failures) : undefined;
      data.other_files.push({ ...fileExcerpt(file, diff, stat, hunks), kind: otherKind });
    }

    for (const contractKind of contractKinds) {
      if (binary) continue;
      const before = oldKind === contractKind ? showFile(root, base, oldPath ?? path) : null;
      const after = newKind === contractKind ? showFile(root, head, path) : null;
      const contractPath = newKind === contractKind ? path : (oldPath ?? path);
      const contractDiff = oldPath && oldKind !== newKind ? sideDiff(before, after) : diff;
      contracts[contractKeys[contractKind]].push({
        ...file, ...contractChange(contractKind, contractPath, before, after, contractDiff),
      });
    }

    if (hasCode) {
      const { change, hints } = codeChange(root, base, file, diff, binary, blind.blame_failures);
      codeChanges.push(change);
      if (hints.length) blind.di_or_reflection_hints.push({ path, hints });
    }
  }
  tests.zero_test_changes = tests.files.length === 0;
  blind.large_diff = files.length >= 50 || summary.total_added_lines + summary.total_removed_lines >= 1000;
  data.original_commit_details = collectOriginalCommitDetails(data);
  if (resolveIssues) resolveOriginalIssues(data);
  fitToBudget(data, maxJsonBytes);
  return data;
}
