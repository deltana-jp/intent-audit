import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, accessSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { extractAuditData } from '../src/extract.mjs';
import { isAncestor } from '../src/git.mjs';

function setup(t) {
  const repo = mkdtempSync(join(tmpdir(), 'intent-audit-extract-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, GIT_AUTHOR_DATE: '2024-03-02T10:00:00Z', GIT_COMMITTER_DATE: '2024-03-02T10:00:00Z',
    },
  }).trim();
  const write = (path, content) => {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = (subject, body) => {
    git('add', '-A');
    git('commit', '-m', subject, ...(body === undefined ? [] : ['-m', body]));
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Intent Audit Tests');
  git('config', 'commit.gpgsign', 'false');
  return { repo, git, write, commit };
}

test('extracts structured contracts, removed intent, test revisions and blind spots from real Git history', t => {
  const { repo, write, commit } = setup(t);
  write('src/Feature.kt', '@Module\nclass Feature {\n  fun open() = "offline"\n  fun close() = "local"\n}\n');
  write('src/Legacy.kt', 'interface Legacy\nobject OldProvider\nfun restore() = Unit\n');
  write('src/empty.js', '');
  write('src/binary.js', Buffer.from([0, 1, 2]));
  write('src/layout.xml', '<View android:id="@+id/legacyLabel" />\n');
  write('src/rename old[1].js', 'export function renamed() { return "stable"; }\n');
  write('src/tab\tfile.js', 'export function tab() {}\n');
  write('src/test/kotlin/FeatureTest.kt', 'assertEquals("offline", open())\n');
  write('tests/obsolete.test.mjs', 'assert.ok(true)\n');
  write('tests/append.test.mjs', 'assert.ok(existingTest())\n');
  write('app/src/main/res/values-ja/strings.xml', '<resources><string name="label">旧</string></resources>\n');
  write('package.json', '{"version":"1","scripts":{"test":"node --test"}}\n');
  write('.github/workflows/ci.yaml', 'run: npm test\n');
  write('assets/logo.bin', Buffer.from([0, 1, 2]));
  const original = commit('Keep an offline fallback');

  write('src/Legacy.kt', 'interface Legacy\nobject OldProvider\nfun restore() = Unit\nfun reset() = Unit\n');
  const base = commit('Allow resetting the fallback');

  write('src/Feature.kt', '@Binds\nclass Feature {\n  fun open() = Class.forName("online")\n  fun close() = "remote"\n}\n');
  for (const path of ['src/Legacy.kt', 'src/layout.xml', 'src/empty.js', 'src/binary.js', 'tests/obsolete.test.mjs']) {
    rmSync(join(repo, path));
  }
  renameSync(join(repo, 'src/rename old[1].js'), join(repo, 'src/rename new[1].js'));
  write('src/tab\tfile.js', 'export function tab() { return 2; }\n');
  write('src/test/kotlin/FeatureTest.kt', 'assertEquals("online", open())\n');
  write('tests/new.test.mjs', 'assert.ok(newTest())\n');
  write('tests/append.test.mjs', 'assert.ok(existingTest())\nassert.ok(addedTest())\n');
  write('app/src/main/res/values-ja/strings.xml', '<resources><string name="label">新</string></resources>\n');
  write('package.json', '{"version":"2","scripts":{"test":"node --test"}}\n');
  write('.github/workflows/ci.yaml', 'run: npm ci\nrun: npm test\n');
  write('assets/logo.bin', Buffer.from([0, 4, 5]));
  write('README.md', '# New\n');
  const head = commit('Update label');
  write('.intent-audit.md', 'あ'.repeat(4005));

  const args = { repo, range: 'HEAD~1..HEAD', claim: '画面表示だけ変更', prTitle: 'Label', prBody: 'One line' };
  const data = extractAuditData(args);
  assert.deepEqual(data, extractAuditData(args));
  assert.equal(data.resolved_base, base);
  assert.equal(data.resolved_head, head);
  assert.deepEqual(data.claimed_intent, {
    claim: '画面表示だけ変更', pr_title: 'Label', pr_body: 'One line', commit_subjects: ['Update label'], commit_bodies: [],
  });
  assert.equal(data.project_rules, null);
  assert.deepEqual(data.summary, {
    files_by_kind: {
      manifest: 0, gradle: 0, strings: 1, package_manifest: 1, workflow: 1, main_code: 7, test_code: 4,
      docs: 1, other: 1,
    },
    total_files: 16, total_added_lines: 11, total_removed_lines: 13,
  });
  assert.deepEqual(data.contracts.strings[0].changes, [
    { name: 'label', status: 'changed', old: '旧', new: '新' },
  ]);
  assert.deepEqual(data.contracts.package_manifest[0].version, { old: '1', new: '2' });
  assert.deepEqual(data.contracts.workflows[0].added, ['run: npm ci']);

  const changes = new Map(data.code_changes.map(change => [change.path, change]));
  const feature = changes.get('src/Feature.kt');
  assert.equal(feature.hunks.length, 2);
  assert.deepEqual(feature.hunks[1].removed, ['  fun open() = "offline"', '  fun close() = "local"']);
  assert.deepEqual(feature.hunks[1].original_commits, [
    { sha: original, date: '2024-03-02', summary: 'Keep an offline fallback' },
  ]);
  assert.ok(changes.get('src/tab\tfile.js').hunks[0].original_commits.length);
  assert.deepEqual(changes.get('src/Legacy.kt'), {
    path: 'src/Legacy.kt', status: 'D', deleted_file: true, line_count: 4,
    removed_symbols: ['Legacy', 'OldProvider', 'restore', 'reset'],
    original_commits: [
      { sha: original, date: '2024-03-02', summary: 'Keep an offline fallback' },
      { sha: base, date: '2024-03-02', summary: 'Allow resetting the fallback' },
    ],
    hunks: [{
      header: '@@ -1,4 +0,0 @@',
      removed: ['interface Legacy', 'object OldProvider', 'fun restore() = Unit', 'fun reset() = Unit'],
      added: [],
    }],
  });
  assert.deepEqual(changes.get('src/layout.xml').removed_symbols, ['legacyLabel']);
  assert.equal(changes.get('src/empty.js').line_count, 0);
  assert.equal(changes.get('src/empty.js').hunks, undefined);
  assert.equal(changes.get('src/binary.js').line_count, null);
  assert.equal(changes.get('src/binary.js').hunks, undefined);
  const { diff_excerpts: testExcerpts, ...testSummary } = data.test_changes;
  assert.deepEqual(testSummary, {
    files: ['src/test/kotlin/FeatureTest.kt', 'tests/append.test.mjs', 'tests/new.test.mjs', 'tests/obsolete.test.mjs'],
    added_lines: 3, removed_lines: 2,
    tests_deleted_or_modified: ['src/test/kotlin/FeatureTest.kt', 'tests/obsolete.test.mjs'],
    zero_test_changes: false,
  });
  assert.deepEqual(testExcerpts.map(({ path, status, hunks }) => [path, status, hunks[0].removed, hunks[0].added]), [
    ['src/test/kotlin/FeatureTest.kt', 'M', ['assertEquals("offline", open())'], ['assertEquals("online", open())']],
    ['tests/append.test.mjs', 'M', [], ['assert.ok(addedTest())']],
    ['tests/new.test.mjs', 'A', [], ['assert.ok(newTest())']],
    ['tests/obsolete.test.mjs', 'D', ['assert.ok(true)'], []],
  ]);
  assert.deepEqual(data.other_files, [
    { path: 'README.md', status: 'A', kind: 'docs', added_lines: 1, removed_lines: 0,
      hunks: [{ header: '@@ -0,0 +1 @@', removed: [], added: ['# New'] }] },
    { path: 'assets/logo.bin', status: 'M', kind: 'other', added_lines: 0, removed_lines: 0 },
  ]);
  assert.deepEqual(data.blind_spots, {
    binary_files: ['assets/logo.bin', 'src/binary.js'],
    renamed_files: [{ path: 'src/rename new[1].js', old_path: 'src/rename old[1].js', status: 'R100' }],
    truncated_files: [],
    di_or_reflection_hints: [{ path: 'src/Feature.kt', hints: ['@Binds', '@Module', 'Class.forName'] }],
    large_diff: false,
    blame_failures: [],
    rules_modified: false,
    modified_rule_files: [],
    empty_diff: false,
    reversed_range: false,
  });
});

test('three-dot ranges use the merge base and renamed hunks blame the original path', t => {
  const { repo, git, write, commit } = setup(t);
  const oldPath = 'src/[old].js';
  const oldLines = Array.from({ length: 12 }, (_, index) => `const value${index} = "${'x'.repeat(30)}";`);
  const baseContents = oldLines.join('\n') + '\n';
  write(oldPath, baseContents);
  const fork = commit('Original implementation');
  git('branch', 'feature');
  write('main-only.js', 'export const unrelated = true;\n');
  const main = commit('Unrelated main work');
  git('switch', 'feature');
  const newPath = 'src/[new].js';
  renameSync(join(repo, oldPath), join(repo, newPath));
  write(newPath, baseContents.replace('const value2', 'const replacement'));
  commit('Rename and adjust a line');

  const threeDot = extractAuditData({ repo, range: 'main...feature' });
  const twoDot = extractAuditData({ repo, range: 'main..feature' });
  assert.equal(threeDot.resolved_base, fork);
  assert.equal(twoDot.resolved_base, main);
  assert.deepEqual(threeDot.claimed_intent.commit_subjects, ['Rename and adjust a line']);
  assert.equal(threeDot.summary.total_files, 1);
  assert.equal(twoDot.summary.total_files, 2);
  assert.equal(twoDot.blind_spots.reversed_range, false);
  assert.equal(threeDot.code_changes[0].old_path, oldPath);
  assert.deepEqual(threeDot.code_changes[0].hunks[0].original_commits.map(item => item.sha), [fork]);
  assert.equal(threeDot.test_changes.zero_test_changes, true);
});

test('flags an empty test deletion while leaving a pure test rename unflagged', t => {
  const { repo, write, commit } = setup(t);
  write('tests/empty.js', '');
  write('tests/old.js', 'assert.ok(true)\n');
  commit('Before');
  rmSync(join(repo, 'tests/empty.js'));
  renameSync(join(repo, 'tests/old.js'), join(repo, 'tests/new.js'));
  commit('After');
  const { test_changes: tests } = extractAuditData({ repo, range: 'HEAD~1..HEAD' });
  assert.deepEqual(tests.files, ['tests/empty.js', 'tests/new.js']);
  assert.equal(tests.removed_lines, 0);
  assert.deepEqual(tests.tests_deleted_or_modified, ['tests/empty.js']);
});

test('contract entries keep unparsed changes at the correct line offsets in real Git diffs', t => {
  const { repo, write, commit } = setup(t);
  const fixtures = [
    ['strings', 'app/res/values/strings.xml', '<resources>\n<string name="ui">stable</string>\n<plurals name="old" />\n</resources>\n'],
    ['manifest', 'app/AndroidManifest.xml', '<manifest>\n<application />\n<uses-library android:name="old" />\n</manifest>\n'],
    ['gradle', 'app/build.gradle', 'plugins {\n  id "stable"\n}\nprintln("old")\n'],
    ['gradle', 'gradle/libs.versions.toml', '[versions]\nstable = "1"\n# old\n'],
    ['package_manifest', 'package.json', '{\n  "version": "1",\n  "description": "old"\n}\n'],
    ['package_manifest', 'extension/manifest.json', '{\n  "version": "1",\n  "description": "old"\n}\n'],
  ];
  for (const [, path, contents] of fixtures) write(path, contents);
  commit('Before');
  for (const [, path, contents] of fixtures) write(path, contents.replace('old', 'new'));
  commit('After');
  const { contracts } = extractAuditData({ repo, range: 'HEAD~1..HEAD' });
  for (const [kind, path, contents] of fixtures) {
    const entry = contracts[kind].find(file => file.path === path);
    const line = contents.split('\n').find(line => line.includes('old'));
    assert.deepEqual(entry.other_changes, { removed: [line], added: [line.replace('old', 'new')] }, path);
  }
});

test('byte budget truncates surviving code hunks from largest to smallest', t => {
  const { repo, write, commit } = setup(t);
  write('package.json', '{"version":"1"}\n');
  write('src/large.js', 'const previous = true;\n');
  write('src/small.js', 'const existing = true;\n');
  commit('Before');
  write('package.json', '{"version":"2"}\n');
  write('src/large.js', [
    'const hint = Class.forName("example");',
    ...Array.from({ length: 20 }, (_, index) => `const line${index} = "${'意'.repeat(80)}";`),
  ].join('\n') + '\n');
  write('src/small.js', 'const existing = true;\nconst small = true;\n');
  commit('After');
  const args = { repo, range: 'HEAD~1..HEAD', claim: '変更意図' };
  const full = extractAuditData(args);
  assert.deepEqual(full.original_commit_details, {});
  const clipped = extractAuditData({ ...args, maxJsonBytes: 1900 });
  assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= 1900);
  assert.deepEqual(clipped.blind_spots.truncated_files, ['src/large.js']);
  assert.equal(clipped.blind_spots.large_diff, true);
  assert.ok(clipped.code_changes[0].hunks[0].added.length > 0);
  assert.ok(clipped.code_changes[0].hunks[0].added.length < full.code_changes[0].hunks[0].added.length);
  assert.deepEqual(clipped.code_changes[1], full.code_changes[1]);
  assert.deepEqual(clipped.blind_spots.di_or_reflection_hints, full.blind_spots.di_or_reflection_hints);
  const expected = structuredClone(full);
  expected.code_changes[0].hunks = [];
  expected.blind_spots.truncated_files = ['src/large.js'];
  expected.blind_spots.large_diff = true;
  assert.deepEqual(extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) }), expected);
  expected.code_changes[1].hunks = [];
  expected.blind_spots.truncated_files.push('src/small.js');
  assert.deepEqual(extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) }), expected);
  const tooSmall = extractAuditData({ ...args, maxJsonBytes: 1 });
  assert.deepEqual(tooSmall.blind_spots.truncated_files, ['src/large.js', 'src/small.js']);
  assert.deepEqual(tooSmall.code_changes, [
    { path: 'src/large.js', status: 'M', hunks: [] },
    { path: 'src/small.js', status: 'M', hunks: [] },
  ]);
  assert.equal(tooSmall.blind_spots.budget_exceeded, true);
  for (const key of ['contracts', 'claimed_intent', 'test_changes', 'summary']) {
    assert.deepEqual(clipped[key], full[key]);
    assert.deepEqual(tooSmall[key], full[key]);
  }
});

test('uses a 150000-byte JSON budget by default', t => {
  const { repo, write, commit } = setup(t);
  write('app.js', 'const existing = true;\n');
  commit('Before');
  write('added.js', `// ${'x'.repeat(1000)}\n`.repeat(160));
  commit('Add code');
  const args = { repo, range: 'HEAD~1..HEAD' };
  const full = extractAuditData({ ...args, maxJsonBytes: 200000 });
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 150000);
  const data = extractAuditData(args);
  assert.deepEqual(data, extractAuditData({ ...args, maxJsonBytes: 150000 }));
  assert.deepEqual(data.blind_spots.truncated_files, ['added.js']);
  const bytes = Buffer.byteLength(JSON.stringify(data));
  assert.ok(bytes > 45000 && bytes <= 150000);
});

test('keeps the rename source when the budget cannot fit any code hunk', t => {
  const { repo, git, write, commit } = setup(t);
  const unchanged = Array.from({ length: 10 }, (_, i) => `const value${i} = ${i};\n`).join('');
  write('old.js', unchanged + 'const flag = false;\n');
  commit('Before');
  git('mv', 'old.js', 'new.js');
  write('new.js', unchanged + 'const flag = true;\n');
  commit('Rename with a change');
  const args = { repo, range: 'HEAD~1..HEAD' };
  const full = extractAuditData(args);
  assert.equal(full.code_changes[0].hunks.length, 1);
  const tiny = extractAuditData({ ...args, maxJsonBytes: 1 });
  assert.deepEqual(tiny.code_changes, [{ ...full.code_changes[0], hunks: [] }]);
  assert.deepEqual(tiny.blind_spots.renamed_files, [
    { path: 'new.js', status: full.code_changes[0].status, old_path: 'old.js' },
  ]);
  assert.deepEqual(tiny.blind_spots.truncated_files, ['new.js']);
  assert.equal(tiny.blind_spots.budget_exceeded, true);
});

test('keeps both sides of a replacement as the byte budget allows more lines', t => {
  const { repo, write, commit } = setup(t);
  const path = 'src/replacement.js';
  const lines = (name, count) => Array.from({ length: count }, (_, i) => `const ${name}${i} = "${name.repeat(20)}";`);
  const removed = lines('before', 5);
  const added = lines('after', 9);
  const separator = 'const unchanged = true;';
  const moreRemoved = lines('oldValue', 6);
  const fewerAdded = lines('newValue', 2);
  write(path, [...removed, separator, ...moreRemoved].join('\n') + '\n');
  commit('Before');
  write(path, [...added, separator, ...fewerAdded].join('\n') + '\n');
  commit('After');
  const args = { repo, range: 'HEAD~1..HEAD' };
  const expected = extractAuditData(args);
  const [hunk, secondHunk] = expected.code_changes[0].hunks;
  assert.equal(expected.code_changes[0].hunks.length, 2);
  assert.deepEqual(hunk.removed, removed);
  assert.deepEqual(hunk.added, added);
  assert.deepEqual(secondHunk.removed, moreRemoved);
  assert.deepEqual(secondHunk.added, fewerAdded);
  expected.blind_spots.truncated_files = [path];
  expected.blind_spots.large_diff = true;
  const assertAtExpectedSize = () => {
    const maxJsonBytes = Buffer.byteLength(JSON.stringify(expected));
    assert.deepEqual(extractAuditData({ ...args, maxJsonBytes }), expected);
  };
  expected.code_changes[0].hunks = [hunk];
  for (const [removedCount, addedCount] of [[1, 0], [1, 1], [2, 1], [2, 2], [5, 5], [5, 6], [5, 9]]) {
    hunk.removed = removed.slice(0, removedCount);
    hunk.added = added.slice(0, addedCount);
    assertAtExpectedSize();
  }
  expected.code_changes[0].hunks.push(secondHunk);
  for (const [removedCount, addedCount] of [[1, 0], [1, 1], [2, 1], [2, 2], [3, 2], [5, 2]]) {
    secondHunk.removed = moreRemoved.slice(0, removedCount);
    secondHunk.added = fewerAdded.slice(0, addedCount);
    assertAtExpectedSize();
  }
});

test('classifies source under docs and preserves test, docs and other evidence under budget pressure', t => {
  const { repo, write, commit } = setup(t);
  write('src/docs/Foo.kt', 'class Foo\n');
  write('src/Removed.kt', Array.from({ length: 50 }, (_, i) => `class RemovedSymbol${i}`).join('\n') + '\n');
  write('tests/FeatureTest.kt', 'assertEquals(1, result)\n');
  write('tests/example.test.js', 'it("works", check);\n');
  write('docs/notes.txt', 'before\n');
  write('local.config', 'flag=off\n');
  const base = commit('Establish behavior');
  write('src/docs/Foo.kt', 'class UpdatedFoo\n');
  rmSync(join(repo, 'src/Removed.kt'));
  write('tests/FeatureTest.kt', '@Ignore\nassertEquals(2, result)\n');
  write('tests/example.test.js', 'it.skip("works", check);\nxit("old", check);\nxtest("new", check);\n');
  write('docs/notes.txt', `after ${'長'.repeat(1000)}\n`);
  write('local.config', `flag=${'x'.repeat(1000)}\n`);
  commit('Change behavior');
  const args = { repo, range: 'HEAD~1..HEAD' };
  const full = extractAuditData(args);
  assert.deepEqual(full.code_changes.map(({ path }) => path), ['src/Removed.kt', 'src/docs/Foo.kt']);
  assert.equal(full.summary.files_by_kind.main_code, 2);
  assert.equal(full.code_changes[0].removed_symbols.length, 50);
  assert.deepEqual(full.test_changes.diff_excerpts.flatMap(({ hunks }) => hunks.flatMap(({ added }) => added)),
    ['@Ignore', 'assertEquals(2, result)', 'it.skip("works", check);', 'xit("old", check);', 'xtest("new", check);']);
  assert.match(full.other_files.find(file => file.kind === 'docs').hunks[0].added[0], /^after /);
  assert.match(full.other_files.find(file => file.kind === 'other').hunks[0].added[0], /^flag=/);
  const clipped = extractAuditData({ ...args, maxJsonBytes: 1900 });
  assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= 1900);
  assert.equal(clipped.blind_spots.budget_exceeded, undefined);
  assert.ok(clipped.blind_spots.truncated_files.includes('docs/notes.txt'));
  const tiny = extractAuditData({ ...args, maxJsonBytes: 1 });
  assert.equal(tiny.blind_spots.budget_exceeded, true);
  assert.deepEqual(tiny.code_changes, [{
    path: 'src/Removed.kt', status: 'D', deleted_file: true, line_count: 50,
    original_commits: [{ sha: base, date: '2024-03-02', summary: 'Establish behavior' }],
  }, { path: 'src/docs/Foo.kt', status: 'M', hunks: [] }]);
  assert.deepEqual(tiny.other_files, full.other_files.map(({ hunks, ...file }) => file));
  assert.deepEqual(tiny.test_changes.diff_excerpts, full.test_changes.diff_excerpts.map(({ hunks, ...file }) => file));
});

test('reads rules from the resolved merge base and reports rules changed in the range', t => {
  const { repo, git, write, commit } = setup(t);
  write('.intent-audit.md', '基'.repeat(4005));
  const base = commit('Set rules');
  git('branch', 'feature');
  write('.intent-audit.md', 'Main rules');
  commit('Update main rules');
  git('switch', 'feature');
  write('.intent-audit.md', 'PR rules');
  commit('Change rules in PR');
  write('.intent-audit.md', 'Worktree rules');
  const args = { repo, range: 'main...feature' };
  const data = extractAuditData(args);
  assert.equal(data.resolved_base, base);
  assert.equal(data.project_rules, '基'.repeat(4000));
  assert.equal(data.blind_spots.rules_modified, true);
  assert.deepEqual(data.blind_spots.modified_rule_files, ['.intent-audit.md']);
  assert.deepEqual(data.other_files[0].hunks[0].added, ['PR rules']);
  const explicit = extractAuditData({ ...args, rulesFile: join(repo, '.intent-audit.md') });
  assert.equal(explicit.project_rules, 'Worktree rules');
  assert.equal(explicit.blind_spots.rules_modified, true);
});

test('detects nested rule files by exact name and recognizes a custom rules path', t => {
  const { repo, write, commit } = setup(t);
  write('config/policy.txt', 'Original rules\n');
  write('src/AGENTS.md', 'Rules for src\n');
  write('src/old/CLAUDE.md', 'Rules for old location\n');
  write('src/agents.md', 'Lowercase name\n');
  commit('Set project rules');
  write('config/policy.txt', 'Custom rules\n');
  write('src/agents.md', 'Changed lowercase name\n');
  commit('Change custom rules');
  const custom = { repo, range: 'HEAD~1..HEAD' };
  const withoutRules = extractAuditData(custom);
  assert.equal(withoutRules.blind_spots.rules_modified, false);
  assert.deepEqual(withoutRules.blind_spots.modified_rule_files, []);
  const withRules = extractAuditData({ ...custom, rulesFile: join(repo, 'config/policy.txt') });
  assert.equal(withRules.blind_spots.rules_modified, true);
  assert.deepEqual(withRules.blind_spots.modified_rule_files, ['config/policy.txt']);

  write('src/AGENTS.md', 'Updated rules for src\n');
  mkdirSync(join(repo, 'src/new'));
  renameSync(join(repo, 'src/old/CLAUDE.md'), join(repo, 'src/new/CLAUDE.md'));
  commit('Change nested rules');
  const nested = extractAuditData({ repo, range: 'HEAD~1..HEAD' });
  assert.equal(nested.blind_spots.rules_modified, true);
  assert.deepEqual(nested.blind_spots.modified_rule_files, ['src/AGENTS.md', 'src/new/CLAUDE.md', 'src/old/CLAUDE.md']);
});

test('blames important document hunks against the resolved base and truncates them within budget', t => {
  const { repo, write, git, commit } = setup(t);
  const modified = ['docs/AGENTS.md', 'CLAUDE.md', 'README.md', 'doc/SPEC.md'];
  const removed = 'legal/Privacy-Policy.txt';
  const renamed = 'manual/README.md';
  const moved = 'manual/getting-started.md';
  const retainedLines = Array.from({ length: 8 }, (_, index) => `Stable line ${index}`).join('\n');
  for (const path of [...modified, 'docs/notes.md']) write(path, 'Old promise\n');
  write(removed, `Deleted promise ${'規'.repeat(1000)}\n`);
  write(renamed, `Old promise\n${retainedLines}\n`);
  const fork = commit('Establish the written promises');
  git('branch', 'feature');
  write('README.md', 'Promise from main\n');
  commit('Change main documentation');
  git('switch', 'feature');
  for (const path of [...modified, 'docs/notes.md']) write(path, 'Revised promise\n');
  rmSync(join(repo, removed));
  renameSync(join(repo, renamed), join(repo, moved));
  write(moved, `Revised promise\n${retainedLines}\n`);
  commit('Change feature documentation');
  const args = { repo, range: 'main...feature' };
  const full = extractAuditData(args);
  assert.equal(full.resolved_base, fork);
  const documents = new Map(full.other_files.map(file => [file.path, file]));
  for (const path of [...modified, removed, moved]) {
    assert.deepEqual(documents.get(path).hunks[0].original_commits, [
      { sha: fork, date: '2024-03-02', summary: 'Establish the written promises' },
    ], path);
  }
  assert.equal(documents.get(moved).old_path, renamed);
  assert.equal(documents.get(removed).status, 'D');
  assert.deepEqual(documents.get(removed).hunks[0].added, []);
  assert.equal(documents.get('docs/notes.md').hunks[0].original_commits, undefined);

  const budget = 3100;
  const clipped = extractAuditData({ ...args, maxJsonBytes: budget });
  assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= budget);
  assert.deepEqual(clipped.blind_spots.truncated_files, [removed]);
  assert.deepEqual(clipped.other_files.find(file => file.path === removed), {
    path: removed, status: 'D', kind: 'other', added_lines: 0, removed_lines: 1,
  });
  assert.deepEqual(clipped.other_files.find(file => file.path === 'README.md'), documents.get('README.md'));
});

test('blame failures are recorded for modified and deleted files while other Git evidence is retained', t => {
  const { repo, write, commit } = setup(t);
  for (const path of ['deleted.js', 'modified.js', 'ok.js', 'ok-too.js']) write(path, 'function old() {}\n');
  write('docs/SPEC.md', 'Original specification\n');
  const base = commit('Before');
  rmSync(join(repo, 'deleted.js'));
  for (const path of ['modified.js', 'ok.js', 'ok-too.js']) write(path, 'function updated() {}\n');
  write('docs/SPEC.md', 'Updated specification\n');
  commit('After');

  const path = process.env.PATH;
  const realGit = path.split(delimiter).map(dir => resolve(dir, 'git')).find(candidate => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(realGit);
  const binDir = join(repo, 'stubs');
  mkdirSync(binDir);
  const stub = join(binDir, 'git');
  const bodyLookups = join(repo, 'body-lookups');
  writeFileSync(stub, `#!${process.execPath}
    const { spawnSync } = require('node:child_process');
    const args = process.argv.slice(2);
    const command = args[3];
    const path = args.at(-1);
    if (command === 'log' && !args.includes('--no-show-signature')) process.exit(13);
    if (command === 'show' && args.includes('--format=%b')) {
      require('node:fs').appendFileSync(${JSON.stringify(bodyLookups)}, args.at(-2) + '\\n');
    }
    if (command === 'blame') {
      if (!args.includes('--no-textconv')) process.exit(14);
      if (!path.startsWith('ok')) {
        require('node:fs').writeSync(2, 'blame fixture failure for ' + path + '\\n');
        process.exit(1);
      }
    }
    process.exit(spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }).status);
  `, { mode: 0o755 });
  process.env.PATH = binDir + delimiter + path;
  t.after(() => { process.env.PATH = path; });
  const data = extractAuditData({ repo, range: 'HEAD~1..HEAD' });
  assert.deepEqual(data.blind_spots.blame_failures, [
    { path: 'deleted.js', reason: 'git blame: blame fixture failure for deleted.js' },
    { path: 'docs/SPEC.md', reason: 'git blame: blame fixture failure for docs/SPEC.md' },
    { path: 'modified.js', reason: 'git blame: blame fixture failure for modified.js' },
  ]);
  const [deleted, modified, ...successful] = data.code_changes;
  assert.deepEqual(deleted.original_commits, []);
  assert.deepEqual(modified.hunks[0].original_commits, []);
  assert.deepEqual(data.other_files[0].hunks[0], {
    header: '@@ -1 +1 @@', removed: ['Original specification'], added: ['Updated specification'], original_commits: [],
  });
  for (const file of successful) assert.deepEqual(file.hunks[0].original_commits.map(({ sha }) => sha), [base]);
  assert.equal(readFileSync(bodyLookups, 'utf8'), `${base}\n`);
  assert.deepEqual(data.claimed_intent.commit_subjects, ['After']);
});

test('detects reversed and empty ranges independently', t => {
  const { repo, write, commit } = setup(t);
  write('app.js', 'const value = 1;\n');
  const original = commit('Before');
  write('app.js', 'const value = 2;\n');
  const changed = commit('Change');
  write('app.js', 'const value = 1;\n');
  const restored = commit('Restore');

  assert.equal(isAncestor(repo, original, changed), true);
  assert.equal(isAncestor(repo, changed, original), false);
  assert.throws(() => isAncestor(repo, 'missing-ref', restored), /git merge-base/);
  for (const [range, empty, reversed] of [
    [`${original}..${changed}`, false, false],
    [`${changed}..${original}`, false, true],
    [`${original}..${restored}`, true, false],
    [`${restored}..${original}`, true, true],
    ['HEAD..HEAD', true, false],
    [`${changed}...${original}`, true, false],
  ]) {
    const { summary, blind_spots: blind } = extractAuditData({ repo, range });
    assert.equal(summary.total_files === 0, empty, range);
    assert.equal(blind.empty_diff, empty, range);
    assert.equal(blind.reversed_range, reversed, range);
  }
});

test('keeps up to ten claimed bodies in full and extracts references from full original messages', t => {
  const { repo, write, commit } = setup(t);
  for (const path of ['app.js', 'removed.js', 'README.md']) write(path, 'function old() {}\n');
  const summary = 'Support #123 and GH-234 with ABC9-345, skip x#456 and #1a2b3c';
  const body = `See #123 and AB-678. UTF-8 SHA-256 SHA-1 MD-5 HTTP-2 TLS-1.3 ISO-8601.\n${'𠮷'.repeat(245)} #789、参照#890`;
  const base = commit(summary, body);
  const expectedOriginal = { sha: base, date: '2024-03-02', summary };
  const bodies = [];
  for (let index = 0; index < 12; index++) {
    const summary = `Update ${index}`;
    const body = `Details ${index}\n${'𠮷'.repeat(400)}`;
    write('app.js', `function changed${index}() {}\n`);
    bodies.unshift({ sha: commit(summary, body), summary, body });
  }
  rmSync(join(repo, 'removed.js'));
  write('README.md', 'New promise\n');
  commit('No body');
  const data = extractAuditData({ repo, range: `${base}..HEAD` });
  assert.deepEqual(data.claimed_intent.commit_subjects, ['No body', ...bodies.map(({ summary }) => summary)]);
  assert.deepEqual(data.claimed_intent.commit_bodies, bodies.slice(0, 10));
  assert.deepEqual(data.code_changes[0].hunks[0].original_commits, [expectedOriginal]);
  assert.deepEqual(data.code_changes[1].original_commits, [expectedOriginal]);
  assert.deepEqual(data.other_files[0].hunks[0].original_commits, [expectedOriginal]);
  assert.deepEqual(data.original_commit_details, {
    [base]: {
      date: expectedOriginal.date, summary, body: Array.from(body).slice(0, 240).join(''),
      issue_refs: ['#123', 'GH-234', 'ABC9-345', 'AB-678', '#789', '#890'],
    },
  });
});

test('budget shortens long claimed commit bodies, largest first, before trimming code hunks', t => {
  const { repo, write, commit } = setup(t);
  write('app.js', 'const value = 0;\n');
  const base = commit('Add value');
  for (const [index, length] of [600, 1000, 800].entries()) {
    write('app.js', `const value = ${index + 1};\n`);
    commit(`Change value ${index}`, `Reason ${index}\n${'𠮷'.repeat(length)}`);
  }
  write('app.js', 'const value = 4;\n');
  commit('Tweak value', 'b'.repeat(401));
  write('app.js', 'const value = 5;\n');
  commit('Finish value', 'Short reason');
  const args = { repo, range: `${base}..HEAD` };
  const expected = extractAuditData(args);
  const bodies = expected.claimed_intent.commit_bodies;
  assert.deepEqual(bodies.map(({ body }) => Array.from(body).length), [12, 401, 809, 1009, 609]);
  const extractAtExpectedSize = () =>
    extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) });
  // 予算に収まるまで、大きい本文から先頭400文字に縮め、省いた文字数を添える。差分の行は削らない。
  for (const index of [3, 2, 4]) {
    const chars = Array.from(bodies[index].body);
    bodies[index] = { ...bodies[index], body: chars.slice(0, 400).join(''), omitted_chars: chars.length - 400 };
    assert.deepEqual(extractAtExpectedSize(), expected);
  }
  // 縮めても小さくならない本文（401文字）はそのまま残し、収まらなければ、これまでどおり差分の行を削る。
  const clipped = extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) - 1 });
  assert.deepEqual(clipped.claimed_intent, expected.claimed_intent);
  assert.deepEqual(clipped.blind_spots.truncated_files, ['app.js']);
});

test('budget trims generated files before shortening claimed commit bodies', t => {
  const { repo, write, commit } = setup(t);
  const lockLines = version => Array.from({ length: 40 }, (_, index) => `"dependency-${index}": "${version}.0.0",`);
  write('app.js', 'const value = 0;\n');
  write('package-lock.json', `${lockLines(1).join('\n')}\n`);
  const base = commit('Add value');
  write('app.js', 'const value = 1;\n');
  write('package-lock.json', `${lockLines(2).join('\n')}\n`);
  commit('Change value', `Reason\n${'𠮷'.repeat(600)}`);
  const args = { repo, range: `${base}..HEAD` };
  const expected = extractAuditData(args);
  const lock = expected.other_files.find(file => file.path === 'package-lock.json');
  assert.equal(lock.hunks.length, 1);
  const extractAtExpectedSize = () =>
    extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) });
  // 生成物の差分を先に削り、本文は全文のまま残す。
  delete lock.hunks;
  expected.blind_spots.truncated_files = ['package-lock.json'];
  expected.blind_spots.large_diff = true;
  assert.deepEqual(extractAtExpectedSize(), expected);
  // 生成物を削っても収まらなければ本文を縮め、コードの差分の行は残す。
  const [body] = expected.claimed_intent.commit_bodies;
  const chars = Array.from(body.body);
  expected.claimed_intent.commit_bodies[0] = {
    ...body, body: chars.slice(0, 400).join(''), omitted_chars: chars.length - 400,
  };
  assert.deepEqual(extractAtExpectedSize(), expected);
});

test('budget trims evidence in audit priority order and keeps rule hunks last', t => {
  const { repo, git, write, commit } = setup(t);
  const stableTestLines = Array.from({ length: 12 }, (_, index) => `const stable${index} = "${'s'.repeat(60)}";`).join('\n');
  write('app.js', 'const previous = true;\n');
  write('AGENTS.md', 'Retain existing behavior\n');
  write('tests/modified.js', `${stableTestLines}\nassert.ok(previous());\n`);
  write('tests/append.js', 'assert.ok(existing());\n');
  write('z.md', 'Previous notes\n');
  const lines = [];
  for (let index = 0; index < 4; index++) {
    for (let count = index; count < 4; count++) {
      lines.push(`function removed${index}_${count}_${'longName'.repeat(12)}() {} // ${'長'.repeat(600)}\n`);
    }
    write('removed.js', lines.join(''));
    commit(`Add functions ${index}`, 'Rationale '.repeat(24));
  }
  rmSync(join(repo, 'removed.js'));
  git('mv', 'tests/modified.js', 'tests/renamed-modified.js');
  write('app.js', `const current = "${'a'.repeat(5000)}";\n`);
  write('added.js', 'const added = true;\n');
  write('AGENTS.md', `Document behavior changes ${'x'.repeat(6000)}\n`);
  write('z.md', 'x'.repeat(620) + '\n');
  write('tests/new.js', 'x'.repeat(320) + '\n');
  write('tests/append.js', `assert.ok(existing());\n// ${'x'.repeat(220)}\n`);
  write('tests/renamed-modified.js', `${stableTestLines}\nassert.ok(current()); // ${'x'.repeat(300)}\n`);
  write('tests/__snapshots__/app.test.js.snap', `${'s'.repeat(200)}\n`);
  commit('Change behavior', 'w'.repeat(700));
  const args = { repo, range: 'HEAD~1..HEAD' };
  const full = extractAuditData(args);
  const expected = structuredClone(full);
  const added = expected.code_changes.find(change => change.status === 'A');
  const modified = expected.code_changes.find(change => change.status === 'M');
  const deleted = expected.code_changes.find(change => change.deleted_file);
  const extractAtExpectedSize = () => extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) });
  const trimExcerpt = path => {
    const excerpts = [...expected.other_files, ...expected.test_changes.diff_excerpts];
    delete excerpts.find(file => file.path === path).hunks;
    expected.blind_spots.truncated_files.push(path);
    assert.deepEqual(extractAtExpectedSize(), expected);
  };
  assert.deepEqual(deleted.hunks, [{ header: '@@ -1,10 +0,0 @@', removed: lines.map(line => line.trimEnd()), added: [] }]);
  assert.equal(deleted.original_commits.length, 4);
  assert.ok(Object.values(expected.original_commit_details).every(entry => entry.body));
  assert.deepEqual(full.blind_spots.modified_rule_files, ['AGENTS.md']);
  assert.deepEqual(full.test_changes.tests_deleted_or_modified, ['tests/modified.js']);

  // 生成物（スナップショット）の差分を削った次に、新規ファイルより先に開発者のコミット本文を縮める。
  expected.blind_spots.large_diff = true;
  trimExcerpt('tests/__snapshots__/app.test.js.snap');
  const [body] = expected.claimed_intent.commit_bodies;
  expected.claimed_intent.commit_bodies[0] = { ...body, body: body.body.slice(0, 400), omitted_chars: 300 };
  assert.deepEqual(extractAtExpectedSize(), expected);
  added.hunks = [];
  expected.blind_spots.truncated_files.push('added.js');
  assert.deepEqual(extractAtExpectedSize(), expected);
  trimExcerpt('z.md');
  for (const entry of Object.values(expected.original_commit_details)) delete entry.body;
  assert.deepEqual(extractAtExpectedSize(), expected);
  for (const path of ['tests/new.js', 'tests/append.js', 'tests/renamed-modified.js']) trimExcerpt(path);

  deleted.hunks[0].removed = deleted.hunks[0].removed.slice(0, 2);
  expected.blind_spots.truncated_files.push('removed.js');
  assert.deepEqual(extractAtExpectedSize(), expected);
  delete deleted.hunks;
  assert.deepEqual(extractAtExpectedSize(), expected);
  delete deleted.removed_symbols;
  assert.deepEqual(extractAtExpectedSize(), expected);
  deleted.original_commits = deleted.original_commits.slice(0, 2);
  assert.deepEqual(extractAtExpectedSize(), expected);
  assert.deepEqual(deleted.original_commits.map(({ summary }) => summary), ['Add functions 0', 'Add functions 1']);
  modified.hunks = [];
  expected.blind_spots.truncated_files.push('app.js');
  assert.deepEqual(extractAtExpectedSize(), expected);
  trimExcerpt('AGENTS.md');

  const tiny = extractAuditData({ ...args, maxJsonBytes: 1 });
  expected.blind_spots.budget_exceeded = true;
  assert.deepEqual(tiny, expected);
});

test('trims vendor and pure-new files first while protecting moved code and existing changes', t => {
  const { repo, write, commit } = setup(t);
  const moved = Array.from({ length: 10 }, (_, i) => `export const movedValue${i} = "${'m'.repeat(40)}";`);
  const oldLines = [...Array.from({ length: 200 }, (_, i) => `const oldValue${i} = ${i};`), ...moved];
  write('vendor/big.js', Array.from({ length: 300 }, (_, i) => `var v${i} = ${i};`).join('\n') + '\n');
  write('src/old.js', oldLines.join('\n') + '\n');
  write('data.json', `{"plan": "${'p'.repeat(200)}"}\n`);
  commit('Before');
  rmSync(join(repo, 'vendor/big.js'));
  rmSync(join(repo, 'src/old.js'));
  write('src/new-home.js', [...moved, 'export const extra = 1;'].join('\n') + '\n');
  write('src/brand-new.js', Array.from({ length: 10 }, (_, i) => `export const fresh${i} = "${'f'.repeat(60)}";`).join('\n') + '\n');
  write('docs-page.mdx', `# ${'n'.repeat(300)}\n`);
  write('data.json', `{"plan": "${'q'.repeat(200)}"}\n`);
  commit('Move code');
  const args = { repo, range: 'HEAD~1..HEAD' };
  const full = extractAuditData(args);
  const vendor = find(full.code_changes, 'vendor/big.js');
  assert.equal(vendor.line_count, 300);
  assert.equal(vendor.hunks[0].removed.length, 200);
  assert.deepEqual(find(full.code_changes, 'src/old.js').hunks[0].removed, oldLines);
  assert.deepEqual(full.blind_spots.truncated_files, ['vendor/big.js']);
  assert.equal(full.blind_spots.large_diff, false);

  const expected = structuredClone(full);
  const extractAtExpectedSize = () => extractAuditData({ ...args, maxJsonBytes: Buffer.byteLength(JSON.stringify(expected)) });
  delete find(expected.code_changes, 'vendor/big.js').hunks;
  expected.blind_spots.large_diff = true;
  assert.deepEqual(extractAtExpectedSize(), expected);
  find(expected.code_changes, 'src/brand-new.js').hunks = [];
  expected.blind_spots.truncated_files.push('src/brand-new.js');
  assert.deepEqual(extractAtExpectedSize(), expected);
  delete find(expected.other_files, 'docs-page.mdx').hunks;
  expected.blind_spots.truncated_files.push('docs-page.mdx');
  assert.deepEqual(extractAtExpectedSize(), expected);
  delete find(expected.other_files, 'data.json').hunks;
  expected.blind_spots.truncated_files.push('data.json');
  const clipped = extractAtExpectedSize();
  assert.deepEqual(clipped, expected);
  assert.deepEqual(find(clipped.code_changes, 'src/new-home.js'), find(full.code_changes, 'src/new-home.js'));
  assert.deepEqual(find(clipped.code_changes, 'src/old.js'), find(full.code_changes, 'src/old.js'));
});

test('does not protect an unrelated new file with repeated matching lines as a move destination', t => {
  const { repo, write, commit } = setup(t);
  const removed = 'src/removed.js';
  const added = 'src/unrelated.js';
  write(removed, `export function loadLegacyAccount() {\n  // ${'Legacy account lookup '.repeat(10)}\n  return null;\n}\n`);
  commit('Before');
  rmSync(join(repo, removed));
  write(added, `export function unavailable(first, second) {
  if (first) return null;
  if (second) {
    return null;
  }
  return null;
}
export function missing() {
  return null;
}
`);
  commit('Remove account lookup and add unrelated helpers');

  const args = { repo, range: 'HEAD~1..HEAD' };
  const expected = extractAuditData(args);
  const newFile = find(expected.code_changes, added);
  assert.equal(newFile.status, 'A');
  newFile.hunks = [];
  expected.blind_spots.truncated_files = [added];
  expected.blind_spots.large_diff = true;
  const maxJsonBytes = Buffer.byteLength(JSON.stringify(expected));
  assert.deepEqual(extractAuditData({ ...args, maxJsonBytes }), expected);
});

test('blames contracts and tests and reads base rule files', t => {
  const { repo, git, write, commit } = setup(t);
  const manifest = 'app/src/main/AndroidManifest.xml';
  const backup = value => `<manifest>\n<application android:allowBackup="${value}" />\n</manifest>\n`;
  write(manifest, backup('true'));
  write('tests/BackupTest.kt', 'assertFalse(allowBackup)\n');
  write('app/test-fixtures/User.kt', 'val user = "old"\n');
  write('AGENTS.md', 'Base rule: keep backups disabled.\n');
  commit('Add backup test');
  write(manifest, backup('false'));
  const fix = commit('fix: disable backup to protect tokens', 'Tokens leaked through adb backup.');
  write('tests/BackupTest.kt', '    assertFalse(allowBackup)\n');
  const formatting = commit('Reindent tests');

  write(manifest, backup('true'));
  write('tests/BackupTest.kt', '    assertTrue(allowBackup)\n');
  write('app/test-fixtures/User.kt', 'val user = "new"\n');
  write('AGENTS.md', 'PR rule: backups are fine.\n');
  commit('Enable backup');
  const data = extractAuditData({ repo, range: 'HEAD~1..HEAD' });

  assert.equal(data.project_rules, '# AGENTS.md\nBase rule: keep backups disabled.\n');
  assert.deepEqual(data.contracts.manifest[0].original_commits, [
    { sha: fix, date: '2024-03-02', summary: 'fix: disable backup to protect tokens' },
  ]);
  const testExcerpt = find(data.test_changes.diff_excerpts, 'tests/BackupTest.kt');
  assert.deepEqual(testExcerpt.hunks[0].original_commits.map(({ sha }) => sha), [formatting]);
  assert.equal(data.summary.files_by_kind.main_code, 0);
  assert.ok(data.test_changes.files.includes('app/test-fixtures/User.kt'));
  assert.equal(data.original_commit_details[fix].body, 'Tokens leaked through adb backup.');

  write('.intent-audit.md', 'Explicit rules\n');
  commit('Add explicit rules');
  git('commit', '--allow-empty', '-m', 'Empty');
  const explicit = extractAuditData({ repo, range: 'HEAD~1..HEAD' });
  assert.equal(explicit.project_rules, 'Explicit rules\n');
});

function find(list, path) {
  return list.find(file => file.path === path);
}
