import { readFileSync } from 'node:fs';
import { basename, relative, resolve, sep } from 'node:path';
import { diffGradle, diffManifest, diffPackageManifest, diffStringResources, diffWorkflow } from './contracts.mjs';
import {
  blameFileTopCommits, blameRange, diffFile, diffNameStatus, diffNumstat,
  logSubjects, parseHunks, repositoryRoot, resolveRange, showFile,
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

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function keepHunkLines(hunks, lineCount) {
  const result = [];
  for (const hunk of hunks) {
    if (!lineCount) break;
    const removed = hunk.removed.slice(0, lineCount);
    lineCount -= removed.length;
    const added = hunk.added.slice(0, lineCount);
    lineCount -= added.length;
    result.push({ ...hunk, removed, added });
  }
  return result;
}

function fitChange(change, availableBytes) {
  if (!change.hunks) return null;
  let best = { ...change, hunks: [] };
  if (jsonBytes(best) > availableBytes) return null;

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

function limitChanges(data, maxBytes) {
  let bytes = jsonBytes(data);
  if (bytes <= maxBytes) return;
  const blind = data.blind_spots;
  const truncated = new Set();
  const groups = [
    { owner: data, key: 'code_changes', canOmit: true },
    { owner: data, key: 'other_files' },
    { owner: data.test_changes, key: 'diff_excerpts' },
  ];
  const entries = groups.flatMap(group => {
    const changes = group.owner[group.key];
    group.remaining = changes.length;
    return changes.map((change, index) => ({ group, index, change, bytes: jsonBytes(change) }));
  });

  for (const entry of entries.sort((left, right) => right.bytes - left.bytes)) {
    if (bytes <= maxBytes) break;
    const { group, index, change } = entry;
    let minimum;
    let hasDetails = true;
    if (change.deleted_file) {
      const { removed_symbols, ...metadata } = change;
      minimum = metadata;
      hasDetails = removed_symbols.length > 0;
    } else if (!group.canOmit) {
      if (!change.hunks) continue;
      const { hunks, ...metadata } = change;
      minimum = metadata;
      hasDetails = hunks.length > 0;
    }

    if (hasDetails && !truncated.has(change.path)) {
      bytes += jsonBytes(change.path) + (truncated.size ? 1 : 0);
      truncated.add(change.path);
    }
    if (hasDetails && !blind.large_diff) {
      blind.large_diff = true;
      bytes -= 1;
    }
    const separator = group.remaining > 1 ? 1 : 0;
    const available = maxBytes - bytes + entry.bytes;
    const fitted = fitChange(change, available);
    const replacement = fitted?.hunks.length ? fitted : (minimum ?? fitted);
    if (replacement) {
      bytes += jsonBytes(replacement) - entry.bytes;
    } else {
      bytes -= entry.bytes + separator;
      group.remaining -= 1;
    }
    group.owner[group.key][index] = replacement;
  }

  for (const { owner, key } of groups) owner[key] = owner[key].filter(Boolean);
  blind.truncated_files = [...truncated];
  if (jsonBytes(data) > maxBytes) blind.budget_exceeded = true;
}

function fileExcerpt(file, diff, stats, blamed) {
  const { added, removed, binary } = stats;
  const excerpt = { ...file, added_lines: added, removed_lines: removed };
  if (!binary) excerpt.hunks = blamed ?? parseHunks(diff).map(({ header, added, removed }) => ({ header, added, removed }));
  return excerpt;
}

export function extractAuditData({ repo, range, claim, prTitle, prBody, rulesFile, maxJsonBytes = 45000 }) {
  if (!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < 1) throw new Error('maxJsonBytes must be a positive integer');

  const root = repositoryRoot(repo);
  const { base, head, diffExpr } = resolveRange(root, range);
  const files = diffNameStatus(root, diffExpr);
  const stats = diffNumstat(root, diffExpr);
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
      commit_subjects: logSubjects(root, diffExpr),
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
  limitChanges(data, maxJsonBytes);
  return data;
}
