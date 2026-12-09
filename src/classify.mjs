// ファイルのパスから種類（契約ファイル・コード・テスト・文書など）を決める。git は使わない。
import { basename } from 'node:path';

/** ファイルの種類。summary.files_by_kind はこの順に並ぶ。 */
export const fileKinds = ['manifest', 'gradle', 'strings', 'package_manifest', 'workflow', 'main_code', 'test_code', 'docs', 'other'];

/** プロジェクトルールを書く既定のファイル（リポジトリのルートからのパス）。 */
export const defaultRulesPath = '.intent-audit.md';
/** .intent-audit.md がないときにルールとして読むファイル。この順につなげる。 */
export const ruleFileNames = ['AGENTS.md', 'CLAUDE.md'];

const importantDocumentNames = new Set([...ruleFileNames, 'README.md', 'SPEC.md']);
const sourceFile = /\.(?:[cm]?[jt]sx?|kt|kts|java|groovy|scala|xml|aidl|swift|m|mm|h|hpp|c|cc|cpp|cs|go|rs|py|rb|php|sh|bash|sql|vue|svelte|css|scss|html|dart|lua)$/i;
const generatedPath = /(?:^|\/)(?:vendor|node_modules|third[-_]party|dist|generated|__generated__)\/|\.min\.(?:js|css|mjs)$|\.(?:map|snap)$|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|gradle\.lockfile)$/i;

/** path の種類（fileKinds のどれか）。上の判定ほど優先する。 */
export function classify(path) {
  const name = basename(path);
  if (name === 'AndroidManifest.xml') return 'manifest';
  if (/\.gradle(?:\.kts)?$/.test(name) || name === 'libs.versions.toml') return 'gradle';
  if (name === 'strings.xml') return 'strings';
  if (name === 'package.json' || name === 'manifest.json') return 'package_manifest';
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return 'workflow';
  if (!sourceFile.test(name) && (/(?:^|\/)(?:docs|documentation)\//i.test(path) ||
      /\.(?:md|markdown|rst|adoc)$/i.test(name) ||
      /^(?:readme|license|changelog|contributing|notice)(?:\.|$)/i.test(name))) return 'docs';
  if (/(?:^|\/)(?:__tests__|tests?|specs?|androidTest|test[-_]?fixtures|fixtures|__fixtures__|__mocks__|__snapshots__|testdata|commonTest|jvmTest|integrationTest|e2e)\//i.test(path) ||
      /(?:[._-](?:test|spec)|Tests?|Spec)\.[^.]+$/.test(name) ||
      /^test_[^/]+\.[^.]+$/i.test(name)) return 'test_code';
  return sourceFile.test(name) ? 'main_code' : 'other';
}

/** 生成物（vendor・node_modules・dist・minified・ソースマップ・スナップショット・lock ファイルなど）か。 */
export function isGenerated(path) {
  return generatedPath.test(path);
}

/** 行が消えたときに、消えた行を書いたコミットまで調べる文書（AGENTS.md・CLAUDE.md・README.md・SPEC.md と、名前に privacy を含むもの）か。 */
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
