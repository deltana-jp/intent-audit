// ファイルのパスから種類（契約ファイル・コード・テスト・文書など）を決める。git は使わない。
import { basename } from 'node:path';

/** ファイルの種類。summary.files_by_kind はこの順に並ぶ。 */
export const fileKinds = [
  'manifest', 'gradle', 'strings', 'package_manifest', 'workflow', 'main_code', 'test_code', 'docs', 'other',
];

/** プロジェクトルールを書く既定のファイル（リポジトリのルートからのパス）。 */
export const defaultRulesPath = '.intent-audit.md';
/** .intent-audit.md がないときにルールとして読むファイル。この順につなげる。 */
export const ruleFileNames = ['AGENTS.md', 'CLAUDE.md'];

const importantDocumentNames = new Set([...ruleFileNames, 'README.md', 'SPEC.md']);

// ソースコードの拡張子（正規表現の断片。[cm]?[jt]sx? は js・ts・jsx・tsx と、それに c か m が付いたもの）
const sourceExtensions = [
  '[cm]?[jt]sx?', 'kt', 'kts', 'java', 'groovy', 'scala', 'xml', 'aidl', 'swift', 'm', 'mm', 'h', 'hpp', 'c', 'cc',
  'cpp', 'cs', 'go', 'rs', 'py', 'rb', 'php', 'sh', 'bash', 'sql', 'vue', 'svelte', 'css', 'scss', 'html', 'dart',
  'lua',
];
const sourceFile = new RegExp(String.raw`\.(?:${sourceExtensions.join('|')})$`, 'i');

// 文書: docs/ の下、文書の拡張子、README などの決まった名前
const docsDirectory = /(?:^|\/)(?:docs|documentation)\//i;
const documentExtension = /\.(?:md|markdown|rst|adoc)$/i;
const projectDocument = /^(?:readme|license|changelog|contributing|notice)(?:\.|$)/i;

// テスト: テスト用のディレクトリの下、foo.test.js や FooTest.kt の形の名前、test_foo.py の形の名前
const testDirectories = [
  '__tests__', 'tests?', 'specs?', 'androidTest', 'test[-_]?fixtures', 'fixtures', '__fixtures__', '__mocks__',
  '__snapshots__', 'testdata', 'commonTest', 'jvmTest', 'integrationTest', 'e2e',
];
const testDirectory = new RegExp(String.raw`(?:^|\/)(?:${testDirectories.join('|')})\/`, 'i');
const testFileSuffix = /(?:[._-](?:test|spec)|Tests?|Spec)\.[^.]+$/;
const testFilePrefix = /^test_[^/]+\.[^.]+$/i;

// 生成物: vendor・node_modules・dist などの下、minified、ソースマップ、スナップショット、lock ファイル
const generatedDirectory = /(?:^|\/)(?:vendor|node_modules|third[-_]party|dist|generated|__generated__)\//i;
const generatedFileName = /\.min\.(?:js|css|mjs)$|\.(?:map|snap)$/i;
const lockFile = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|gradle\.lockfile)$/i;

/** path の種類（fileKinds のどれか）。上の判定ほど優先する。 */
export function classify(path) {
  const name = basename(path);
  if (name === 'AndroidManifest.xml') return 'manifest';
  if (/\.gradle(?:\.kts)?$/.test(name) || name === 'libs.versions.toml') return 'gradle';
  if (name === 'strings.xml') return 'strings';
  if (name === 'package.json' || name === 'manifest.json') return 'package_manifest';
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return 'workflow';
  // ソースコードの拡張子を持つファイルは、docs/ の下にあっても文書にしない。
  const isSource = sourceFile.test(name);
  if (!isSource && (docsDirectory.test(path) || documentExtension.test(name) || projectDocument.test(name))) {
    return 'docs';
  }
  if (testDirectory.test(path) || testFileSuffix.test(name) || testFilePrefix.test(name)) return 'test_code';
  return isSource ? 'main_code' : 'other';
}

/** 生成物（vendor・node_modules・dist・minified・ソースマップ・スナップショット・lock ファイルなど）か。 */
export function isGenerated(path) {
  return generatedDirectory.test(path) || generatedFileName.test(path) || lockFile.test(path);
}

/**
 * 行が消えたときに、消えた行を書いたコミットまで調べる文書か。AGENTS.md・CLAUDE.md・README.md・SPEC.md と、
 * 名前に privacy を含むもの。
 */
export function isImportantDocument(path) {
  const name = basename(path);
  return importantDocumentNames.has(name) || /privacy/i.test(name);
}

/**
 * path がプロジェクトルールのファイルか。explicitRulesPath は --rules で指定したファイルの、
 * リポジトリのルートからのパス。AGENTS.md と CLAUDE.md はどの階層にあってもルールとみなす。
 */
export function isRuleFile(path, explicitRulesPath) {
  return path === defaultRulesPath || path === explicitRulesPath || ruleFileNames.includes(basename(path));
}
