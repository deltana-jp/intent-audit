// 変更ファイル1件を、種類に応じて監査 JSON の欄（テスト・文書とその他・契約・コード）に記録する。
import { classify, isGenerated, isImportantDocument } from './classify.mjs';
import { diffGradle, diffManifest, diffPackageManifest, diffStringResources, diffWorkflow } from './contracts.mjs';
import { blameFileTopCommits, blameRange, diffFile, showFile } from './git.mjs';
import { fileLines, parseHunks, wholeFileDiff } from './hunks.mjs';

// original_commits に載せるコミットの上限（削除ファイルと契約ファイル）
const MAX_ORIGINAL_COMMITS = 5;
// 削除された生成物の本文として残す上限。巨大な vendor・minified ファイル1本で予算を使い切らないため。
const DELETED_GENERATED_MAX_LINES = 200;
const DELETED_GENERATED_MAX_CHARS = 16_000;

/**
 * 契約ファイルの種類ごとの、data.contracts のキーと契約の差分の取り方。
 * before / after は変更前後のファイルの中身（ない側は null）、diff はその unified diff。
 */
const contractTypes = {
  manifest: { key: 'manifest', diff: ({ before, after, diff }) => diffManifest(before, after, diff) },
  gradle: { key: 'gradle', diff: ({ path, before, after, diff }) => diffGradle(path, before, after, diff) },
  strings: { key: 'strings', diff: ({ before, after, diff }) => diffStringResources(before, after, diff) },
  package_manifest: {
    key: 'package_manifest', diff: ({ before, after, diff }) => diffPackageManifest(before, after, diff),
  },
  workflow: { key: 'workflows', diff: ({ diff }) => diffWorkflow(diff) },
};

/** data.contracts のキー。JSON にはこの順で並ぶ。 */
export const contractKeys = Object.values(contractTypes).map(({ key }) => key);

// テストを無効にする記述（@Ignore・@Disabled・.skip(・xit( など）を含む追加行
const testDisabledInAdded = /^\+.*(?:@Ignore\b|@Disabled\b|\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\()/m;
// DI のアノテーション（@Inject・@Provides など）と、リフレクションの呼び出し（Class.forName など）
const diAnnotation = /@(Provides|Binds(?:OptionalOf|Instance)?|Inject|Module|Component|Subcomponent|InstallIn)\b/g;
const reflectionCall =
  /\b(?:Class\.forName|getDeclaredField(?:s)?|getDeclaredMethod(?:s)?|getDeclaredConstructor(?:s)?|loadClass)\b/g;
// 宣言のキーワードに続く名前と、android:id の値（1行の中で出てくる順に拾うため、1つの正規表現にする）
const declarationKeywords = [
  'class', 'interface', 'object', 'fun', 'function', 'enum', 'struct', 'record', 'trait', 'type',
];
const declaration = new RegExp(
  String.raw`(?:^|[\s;{])(?:${declarationKeywords.join('|')})\s+([$\p{ID_Start}][$\p{ID_Continue}]*)`
  + String.raw`|\bandroid:id\s*=\s*['"]@\+?id\/([\w.]+)['"]`,
  'gu');

/**
 * file（diffNameStatus の1件）を data の該当する欄に加え、summary と blind_spots も更新する。
 * 1つのファイルが複数の欄に入ることがある（例: テストからコードへのリネームは test_changes と code_changes）。
 * target は監査対象 { root, base, head, diffExpr }、stat は diffNumstat のこのファイルの行数。
 */
export function addChangedFile(data, target, file, stat) {
  const { path, old_path: oldPath, status } = file;
  // リネームで種類が変わることがあるので、変更前と変更後の種類を分けて持つ（追加なら変更前、削除なら変更後はない）。
  const kind = classify(path);
  const oldKind = status === 'A' ? null : classify(oldPath ?? path);
  const newKind = status === 'D' ? null : kind;
  const { added, removed, binary } = stat;
  const { summary, blind_spots: blind } = data;
  summary.files_by_kind[kind] += 1;
  summary.total_added_lines += added;
  summary.total_removed_lines += removed;
  if (binary) blind.binary_files.push(path);
  if (status.startsWith('R')) blind.renamed_files.push(file);

  const isTest = kind === 'test_code' || oldKind === 'test_code';
  const otherKind = [kind, oldKind].find(candidate => candidate === 'docs' || candidate === 'other');
  const contractKinds = [...new Set([oldKind, newKind])].filter(candidate => contractTypes[candidate]);
  const isCode = kind === 'main_code' || oldKind === 'main_code';
  // 削除されたコードは変更前の本文を読むので、diff は要らない。
  const needsDiff = contractKinds.length || isTest || otherKind || (isCode && status !== 'D');
  const diff = !binary && needsDiff ? diffFile(target.root, target.diffExpr, path, oldPath) : '';
  // 変更前の行を書いたコミット（blame）はどの欄でも同じなので、最初に要ったときに1回だけ求める。
  let blamed;
  const blame = () => blamed ??= blamedHunks(target, file, diff, blind.blame_failures);

  if (isTest) addTestChange(data.test_changes, file, stat, { oldKind, newKind, diff, blame });
  if (otherKind) {
    // 重要な文書から行が消えたときだけ、消えた行を書いたコミットを調べる。
    const important = removed > 0 && (isImportantDocument(path) || isImportantDocument(oldPath ?? path));
    data.other_files.push({ ...fileExcerpt(file, diff, stat, important ? blame() : undefined), kind: otherKind });
  }
  if (!binary) {
    for (const contractKind of contractKinds) {
      data.contracts[contractTypes[contractKind].key]
        .push(contractChange(target, file, contractKind, { oldKind, newKind, diff, removed, blame }));
    }
  }
  if (isCode) addCodeChange(data, target, file, binary, blame);
}

/**
 * テストの変更を test_changes に加える。既存のテストが、削除・テスト以外の種類へのリネーム・バイナリの変更・
 * 行の削除・無効化の記述（@Ignore など）の追加のどれかに当たれば、tests_deleted_or_modified にも変更前のパスを載せる。
 */
function addTestChange(tests, file, stat, { oldKind, newKind, diff, blame }) {
  const { path, old_path: oldPath, status } = file;
  const { added, removed, binary } = stat;
  tests.files.push(path);
  tests.diff_excerpts.push(fileExcerpt(file, diff, stat, removed > 0 ? blame() : undefined));
  tests.added_lines += added;
  tests.removed_lines += removed;
  const disablesTest = diff && testDisabledInAdded.test(diff);
  if (oldKind === 'test_code' && (status === 'D' || newKind !== 'test_code' || binary || removed > 0 || disablesTest)) {
    tests.tests_deleted_or_modified.push(oldPath ?? path);
  }
}

/**
 * テストと文書・その他のファイルの欄に入れる記録（ファイルの情報・行数・hunks）。blamed があればそれを hunks にする。
 * blame しない hunk のキーは { header, added, removed } の順
 * （blame したものは { header, removed, added, original_commits }）。
 */
function fileExcerpt(file, diff, stats, blamed) {
  const { added, removed, binary } = stats;
  const excerpt = { ...file, added_lines: added, removed_lines: removed };
  if (!binary) {
    excerpt.hunks = blamed ?? parseHunks(diff).map(({ header, added, removed }) => ({ header, added, removed }));
  }
  return excerpt;
}

/** 契約ファイルの変更の記録。contracts.mjs で取った契約の差分に、変更前の行を書いたコミット（あれば）を添える。 */
function contractChange(target, file, contractKind, { oldKind, newKind, diff, removed, blame }) {
  const { path, old_path: oldPath } = file;
  const before = oldKind === contractKind ? showFile(target.root, target.base, oldPath ?? path) : null;
  const after = newKind === contractKind ? showFile(target.root, target.head, path) : null;
  const contractPath = newKind === contractKind ? path : (oldPath ?? path);
  // 種類をまたぐリネームでは、git の diff は別の種類のファイルとの差分になるので、この種類の側の中身だけで作り直す。
  const contractDiff = oldPath && oldKind !== newKind ? wholeFileDiff(before, after) : diff;
  const originalCommits = removed > 0 ? uniqueCommits(blame()) : [];
  return {
    ...file, ...contractTypes[contractKind].diff({ path: contractPath, before, after, diff: contractDiff }),
    ...(originalCommits.length ? { original_commits: originalCommits } : {}),
  };
}

/** コードの変更を code_changes に加え、DI・リフレクションの手がかりと本文の省略を blind_spots に記録する。 */
function addCodeChange(data, target, file, binary, blame) {
  const blind = data.blind_spots;
  const { change, lines, truncated } = file.status === 'D'
    ? deletedCodeChange(target, file, binary, blind.blame_failures)
    : modifiedCodeChange(file, blame());
  data.code_changes.push(change);
  const hints = reflectionHints(lines);
  if (hints.length) blind.di_or_reflection_hints.push({ path: file.path, hints });
  if (truncated) blind.truncated_files.push(file.path);
}

function modifiedCodeChange(file, hunks) {
  const lines = hunks.flatMap(({ removed, added }) => [...removed, ...added]);
  return { change: { ...file, hunks }, lines, truncated: false };
}

/**
 * 削除されたコードの記録。diff の代わりに変更前の本文を hunk 1つに入れ（残す行がなければ hunks のキーなし）、
 * ファイル全体で書いた行の多いコミットを original_commits に載せる。生成物は本文の先頭だけ残す（truncated）。
 */
function deletedCodeChange({ root, base }, file, binary, blameFailures) {
  const { path, status } = file;
  const lines = binary ? [] : fileLines(showFile(root, base, path));
  const kept = isGenerated(path)
    ? leadingLines(lines, DELETED_GENERATED_MAX_LINES, DELETED_GENERATED_MAX_CHARS)
    : lines;
  const change = {
    path, status, deleted_file: true, line_count: binary ? null : lines.length,
    removed_symbols: removedSymbols(lines),
    original_commits: lines.length
      ? recordBlame(blameFailures, path, () => blameFileTopCommits(root, base, path, MAX_ORIGINAL_COMMITS))
      : [],
    ...(kept.length ? { hunks: [{ header: `@@ -1,${lines.length} +0,0 @@`, removed: kept, added: [] }] } : {}),
  };
  return { change, lines, truncated: kept.length < lines.length };
}

/** lines の先頭から、maxLines 行以内かつ合計 maxChars 文字以内に収まるだけの行。全部収まれば lines そのもの。 */
function leadingLines(lines, maxLines, maxChars) {
  let chars = 0;
  let count = 0;
  while (count < lines.length && count < maxLines && chars + lines[count].length <= maxChars) {
    chars += lines[count].length;
    count += 1;
  }
  return count === lines.length ? lines : lines.slice(0, count);
}

/**
 * diff の hunk ごとに、削除・変更された行を変更前（base）で blame し、
 * その行を書いたコミットを original_commits に入れる。
 * blame に失敗した hunk は original_commits を空にし、blame_failures に記録する。
 */
function blamedHunks(target, file, diff, blameFailures) {
  const basePath = file.old_path ?? file.path;
  let oldIsBlob;
  return parseHunks(diff).map(({ header, removed, added, oldStart, oldCount }) => {
    // 変更前がサブモジュールなら blame できない。削除行が "Subproject commit …" のときだけ実際に確かめる。
    if (oldCount && oldIsBlob === undefined) {
      oldIsBlob = !/^Subproject commit [a-f0-9]+(?:-dirty)?$/.test(removed[0]) ||
        showFile(target.root, target.base, basePath) !== null;
    }
    return {
      header, removed, added,
      original_commits: oldCount && oldIsBlob
        ? recordBlame(blameFailures, basePath, () => blameRange(target.root, target.base, basePath, oldStart, oldCount))
        : [],
    };
  });
}

/** blame() を実行する。失敗したら、同じ path と理由の組を1回だけ failures に記録して空配列を返す。 */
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

/** hunks の original_commits を、重複を除いて出てきた順に5件まで。 */
function uniqueCommits(hunks) {
  const commits = new Map();
  for (const { original_commits: list = [] } of hunks) {
    for (const commit of list) if (!commits.has(commit.sha)) commits.set(commit.sha, commit);
  }
  return [...commits.values()].slice(0, MAX_ORIGINAL_COMMITS);
}

/** lines に出てくる DI・リフレクションの手がかり（重複なし、文字コード順）。 */
function reflectionHints(lines) {
  const hints = new Set();
  for (const line of lines) {
    for (const pattern of [diAnnotation, reflectionCall]) {
      for (const [hint] of line.matchAll(pattern)) hints.add(hint);
    }
  }
  return [...hints].sort();
}

/**
 * lines の中の、class・fun・function などのキーワードに続く名前と android:id の値
 * （コメント中のものも含む。出てきた順、重複なし）。
 */
function removedSymbols(lines) {
  const symbols = new Set();
  for (const line of lines) {
    for (const [, name, androidId] of line.matchAll(declaration)) symbols.add(name ?? androidId);
  }
  return [...symbols];
}
