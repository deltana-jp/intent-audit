// 契約ファイル（AndroidManifest.xml・strings.xml・Gradle・package.json と manifest.json・GitHub Actions の
// ワークフロー）の変更を読み、監査 JSON の contracts の各項目を作る。git は呼ばない。
import { isDeepStrictEqual } from 'node:util';
import { parseHunks } from './hunks.mjs';

// ---- 種類によらない部品 ----

/**
 * before と after（キー → 値の Map）を比べ、キーの順に [{ [label]: キー, status, old, new }] を返す。
 * status は added・removed・changed。値が同じキーは含めない。
 */
function keyedChanges(before, after, label) {
  const changes = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const hasOld = before.has(key);
    const hasNew = after.has(key);
    const old = hasOld ? before.get(key) : null;
    const next = hasNew ? after.get(key) : null;
    if (hasOld && hasNew && isDeepStrictEqual(old, next)) continue;
    const status = hasOld ? (hasNew ? 'changed' : 'removed') : 'added';
    changes.push({ [label]: key, status, old, new: next });
  }
  return changes;
}

/**
 * diff の削除行と追加行のうち、filter に当てはまるものを { added, removed } に集める。
 * filter(行, 行番号) の行番号は、hunk の開始行に、hunk の中での位置（0 始まり）を足したもの。文脈行のない diff
 * （git から取る diff は --unified=0）なら、削除行は変更前の、追加行は変更後のファイルでの行番号になる。
 */
function excerpts(diff, oldFilter = () => true, newFilter = oldFilter) {
  const lines = { added: [], removed: [] };
  for (const hunk of parseHunks(diff)) {
    lines.removed.push(...hunk.removed.filter((line, index) => oldFilter(line, hunk.oldStart + index)));
    lines.added.push(...hunk.added.filter((line, index) => newFilter(line, hunk.newStart + index)));
  }
  return lines;
}

/** lines（excerpts の結果）に行があれば、result.other_changes に入れる。 */
function withOtherChanges(result, lines) {
  if (lines.removed.length || lines.added.length) result.other_changes = lines;
  return result;
}

/**
 * excerpts に渡す filter。構造化した差分で表しきれた行だけを除く。spans は contents の中で
 * 構造化した差分が表す文字の範囲 [{ start, end }]。その範囲に触れる行でも、範囲の外に remainder に
 * 当たる文字があれば残す。
 */
function uncoveredLines(contents, spans, remainder = /\S/) {
  const parts = [];
  let offset = 0;
  for (const { start, end } of spans) {
    parts.push(contents.slice(offset, start), contents.slice(start, end).replace(/[^\n]/g, '\0'));
    offset = end;
  }
  parts.push(contents?.slice(offset) ?? '');
  const masked = parts.join('').split('\n');
  return (_, line) => {
    const text = masked[line - 1];
    return !text?.includes('\0') || remainder.test(text.replaceAll('\0', ''));
  };
}

// ---- XML ----

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML の文字参照（&amp; などの5つの名前と、&#…; の数値）を文字に戻す。それ以外の参照と、文字にならない数値は残す。 */
function decodeXml(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (reference, entity) => {
    if (entity in entities) return entities[entity];
    if (!entity.startsWith('#')) return reference;
    const hexadecimal = entity[1]?.toLowerCase() === 'x';
    const value = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    // Unicode の範囲外とサロゲートは文字にできない。
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return reference;
    return String.fromCodePoint(value);
  });
}

const xmlToken = new RegExp([
  /<!--[\s\S]*?-->/.source, // コメント
  /<!\[CDATA\[[\s\S]*?\]\]>/.source,
  /<\?[\s\S]*?\?>/.source, // 処理命令
  /<!DOCTYPE(?:[^"'[>]|"[^"]*"|'[^']*')*(?:\[[\s\S]*?\]\s*)?>/.source,
  /<\/?[\w:.-]+(?:[^"'<>]|"[^"]*"|'[^']*')*>/.source, // タグ（引用符で囲んだ属性値の中の > は読み飛ばす）
].join('|'), 'g');

/** xml のコメント・CDATA・処理命令・DOCTYPE・タグを、出てくる順に正規表現の一致として返す（テキストは返さない）。 */
function* xmlTokens(xml) {
  yield* xml.matchAll(xmlToken);
}

/** タグの属性（名前 → 値。値は文字参照を戻したもの）。 */
function attributes(tag) {
  const pairs = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  return new Map([...tag.matchAll(pairs)].map(([, name, double, single]) => [name, decodeXml(double ?? single)]));
}

// ---- strings.xml ----

/**
 * strings.xml の <string> 要素 [{ key, value, start, end, hasComment }]（空要素 <string … /> は hasComment なし）。
 * key は name 属性の値に、ほかの属性を名前順に [名前=値] の形で足したもの（値の中の %・[・] は % で符号化する）。
 * value は中身のコメントを除き、CDATA の外の文字参照を戻し、CDATA を中身に置き換えたもの
 * （内側のタグは残るが、その属性値の文字参照も戻る）。hasComment は中身が "<!--" を含むか。
 * start と end は要素の文字の範囲。
 */
function stringEntries(xml) {
  const entries = [];
  let current;
  for (const match of xmlTokens(xml)) {
    const [tag] = match;
    if (/^<string(?=\s|\/?>)/.test(tag)) {
      const attrs = attributes(tag);
      const name = attrs.get('name');
      if (name === undefined) continue;
      attrs.delete('name');
      const key = name + [...attrs.keys()].sort()
        .map(attr => `[${attr}=${attrs.get(attr).replace(/[%\[\]]/g, encodeURIComponent)}]`).join('');
      const end = match.index + tag.length;
      if (tag.endsWith('/>')) entries.push({ key, value: '', start: match.index, end });
      else current = { key, start: match.index, innerStart: end };
    } else if (current && /^<\/string\s*>$/.test(tag)) {
      const inner = xml.slice(current.innerStart, match.index);
      const value = inner.replace(/<!--(?:[\s\S]*?)-->|<!\[CDATA\[([\s\S]*?)\]\]>|&(?:#x[\da-f]+|#\d+|\w+);/gi,
        (token, cdata) => cdata ?? (token.startsWith('<!--') ? '' : decodeXml(token)));
      entries.push({ ...current, value, end: match.index + tag.length, hasComment: inner.includes('<!--') });
      current = undefined;
    }
  }
  return entries;
}

function stringChanges(previous, next) {
  const values = entries => new Map(entries.map(({ key, value }) => [key, value]));
  return keyedChanges(values(previous), values(next), 'name');
}

/** strings.xml の文字列の変更 [{ name, status, old, new }]。before / after はファイルの中身（ない側は null）。 */
export function diffStrings(before, after) {
  return stringChanges(stringEntries(before ?? ''), stringEntries(after ?? ''));
}

/**
 * strings.xml の変更。changes は文字列ごとの変更、other_changes はそれで表しきれない行
 * （変更された要素だけでできた行は除く。中にコメントがある要素の行は除かない）。
 */
export function diffStringResources(before, after, diff) {
  const previous = stringEntries(before ?? '');
  const next = stringEntries(after ?? '');
  const changes = stringChanges(previous, next);
  const changed = new Set(changes.map(({ name }) => name));
  const spans = entries => entries.filter(({ key, hasComment }) => changed.has(key) && !hasComment);
  return withOtherChanges({ changes }, excerpts(diff,
    uncoveredLines(before, spans(previous)), uncoveredLines(after, spans(next))));
}

// ---- AndroidManifest.xml ----

const permissionElements = new Set([
  'uses-permission', 'uses-permission-sdk-23', 'uses-permission-sdk-m', 'permission',
]);
// 構造化した権限の変更で表しきれる属性。ほかの属性も持つ権限のタグは、表しきれたとはみなさない
// （permissionSpans に入れない）。
const permissionAttributes = ['android:name', 'tools:node', 'android:maxSdkVersion', 'android:protectionLevel'];
// 変更があれば、そのタグの行を added / removed に入れる要素（コンポーネント・intent-filter など）
const relatedElements = new Set([
  'application', 'activity', 'activity-alias', 'service', 'receiver', 'provider', 'meta-data',
  'intent-filter', 'action', 'category', 'data', 'uses-feature', 'queries',
]);

/**
 * AndroidManifest.xml から取り出す3つのもの。
 * permissions: android:name を持つ権限の要素
 *   （キー → { element, name, tools_node, maxSdkVersion?, protectionLevel? }）
 * permissionSpans: android:name を持ち、permissionAttributes 以外の属性を持たない権限のタグの文字の範囲
 * relatedLines: 関係する要素（<queries> の中・android:exported か android:sharedUserId を持つ・relatedElements）
 *   のタグがかかる行番号
 */
function manifestDetails(xml) {
  const permissions = new Map();
  const permissionSpans = [];
  const relatedLines = new Set();
  let inQueries = false;
  let line = 1;
  let offset = 0;
  for (const match of xmlTokens(xml)) {
    const [tag] = match;
    line += xml.slice(offset, match.index).split('\n').length - 1;
    const start = line;
    line += tag.split('\n').length - 1;
    offset = match.index + tag.length;
    const element = /^<\/?([\w:.-]+)/.exec(tag)?.[1];
    if (!element) continue;
    const attrs = attributes(tag);
    if (permissionElements.has(element) && attrs.has('android:name')) {
      const name = attrs.get('android:name');
      const action = attrs.get('tools:node') ?? null;
      const permission = { element, name, tools_node: action };
      for (const attr of ['maxSdkVersion', 'protectionLevel']) {
        if (attrs.has(`android:${attr}`)) permission[attr] = attrs.get(`android:${attr}`);
      }
      const key = JSON.stringify([element, name, action, permission.maxSdkVersion, permission.protectionLevel]);
      permissions.set(key, permission);
      if ([...attrs.keys()].every(attr => permissionAttributes.includes(attr))) {
        permissionSpans.push({ key, start: match.index, end: offset });
      }
    }
    const related = inQueries || attrs.has('android:exported') || attrs.has('android:sharedUserId')
      || relatedElements.has(element);
    if (related) {
      for (let number = start; number <= line; number += 1) relatedLines.add(number);
    }
    if (element === 'queries') inQueries = !tag.startsWith('</') && !tag.endsWith('/>');
  }
  return { permissions, permissionSpans, relatedLines };
}

/**
 * AndroidManifest.xml の変更。permissions は追加・削除された権限、added / removed は関係する要素の行、
 * other_changes はそれ以外の行（構造化した権限の変更で表しきれたタグの行は除く）。
 */
export function diffManifest(before, after, diff = '') {
  const previous = manifestDetails(before ?? '');
  const next = manifestDetails(after ?? '');
  const changes = keyedChanges(previous.permissions, next.permissions, 'key');
  const changed = new Set(changes.map(({ key }) => key));
  const uncovered = (contents, details) => {
    const outside = uncoveredLines(contents, details.permissionSpans.filter(({ key }) => changed.has(key)));
    return (text, line) => !details.relatedLines.has(line) && outside(text, line);
  };
  return withOtherChanges({
    permissions: {
      added: changes.filter(({ status }) => status === 'added').map(({ new: permission }) => permission),
      removed: changes.filter(({ status }) => status === 'removed').map(({ old }) => old),
    },
    ...excerpts(diff, (_, line) => previous.relatedLines.has(line), (_, line) => next.relatedLines.has(line)),
  }, excerpts(diff, uncovered(before, previous), uncovered(after, next)));
}

// ---- Gradle（*.gradle・*.gradle.kts・libs.versions.toml）----

// SDK・バージョン・アプリ ID・名前空間・難読化・署名・BuildConfig の設定
const gradleSettings = [
  'minSdk(?:Version)?', 'targetSdk(?:Version)?', 'compileSdk(?:Version)?', 'versionCode', 'versionName',
  'applicationId', 'namespace', 'isMinifyEnabled', 'minifyEnabled', 'signingConfig', 'buildConfigField',
];
const gradleSetting = new RegExp(String.raw`\b(?:${gradleSettings.join('|')})\b`);
// 依存の設定（testImplementation のような接頭辞つきも含む）と、プラグイン・ビルド・バージョンの宣言で始まる行
const dependencyConfigurations = [
  'implementation', 'api', 'compileOnly', 'runtimeOnly', 'annotationProcessor', 'kapt', 'ksp', 'classpath',
];
const gradleDeclarations = ['id', 'alias', 'apply', 'includeBuild', 'include', 'version', 'versionCatalogs'];
const gradleDefinition = new RegExp(
  String.raw`^\s*(?:[\w]*(?:${dependencyConfigurations.join('|')})|${gradleDeclarations.join('|')})\b`, 'i');
// 中の行をすべて関係する行とみなすブロック
const gradleBlocks = [
  'dependencies', 'plugins', 'pluginManagement', 'dependencyResolutionManagement', 'versionCatalogs', 'signingConfigs',
  'ext',
];
const gradleBlock = new RegExp(String.raw`\b(?:${gradleBlocks.join('|')})\s*\{`);
const gradleVersion = /\b(?:libs\.versions|ext\.)\w+|\b\w*version\w*\s*=/i;

/**
 * Gradle のファイルのうち、依存・プラグイン・SDK やバージョンの設定にかかわる行の行番号（1 始まり）。
 * libs.versions.toml なら、[versions]・[libraries]・[bundles]・[plugins] の見出しと、その中の空行・コメント以外の行。
 */
function gradleLines(file, contents) {
  const relevant = new Set();
  let blockDepth = 0;
  let callDepth = 0;
  let continuedAssignment = false;
  let catalogSection = false;
  for (const [index, line] of (contents ?? '').split('\n').entries()) {
    if (file.endsWith('libs.versions.toml')) {
      if (/^\s*\[/.test(line)) catalogSection = /^\s*\[(?:versions|libraries|bundles|plugins)\]/.test(line);
      if (catalogSection && /^\s*(?:\[|[^#\s])/.test(line)) relevant.add(index + 1);
      continue;
    }
    // 文字列と // のコメントを除いてから、括弧の数やキーワードを見る（/* */ のコメントは除かない）。
    const syntax = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/g, '');
    const inBlock = blockDepth > 0 || gradleBlock.test(syntax);
    if (inBlock) {
      blockDepth = Math.max(0, blockDepth + (syntax.match(/\{/g)?.length ?? 0) - (syntax.match(/\}/g)?.length ?? 0));
    }
    // 関係する行が複数行の呼び出し（開き括弧が残る）や、= で終わる代入なら、続く行も関係する行とみなす。
    if (inBlock || callDepth || continuedAssignment ||
        gradleSetting.test(syntax) || gradleDefinition.test(syntax) || gradleVersion.test(syntax)) {
      relevant.add(index + 1);
      callDepth = Math.max(0, callDepth + (syntax.match(/\(/g)?.length ?? 0) - (syntax.match(/\)/g)?.length ?? 0));
      continuedAssignment = /=\s*(?:\/\/.*)?$/.test(line) || (continuedAssignment && /^\s*(?:\/\/.*)?$/.test(line));
    }
  }
  return relevant;
}

/** Gradle のファイルの変更。added / removed は gradleLines の行、other_changes はそれ以外の行。 */
export function diffGradle(file, before, after, diff) {
  const previous = gradleLines(file, before);
  const next = gradleLines(file, after);
  return withOtherChanges(excerpts(diff, (_, line) => previous.has(line), (_, line) => next.has(line)),
    excerpts(diff, (_, line) => !previous.has(line), (_, line) => !next.has(line)));
}

// ---- package.json（npm）と manifest.json（ブラウザ拡張）----

// 両側がオブジェクトか未定義なら、キーごとに比べるフィールド
const packageMaps = ['dependencies', 'devDependencies', 'peerDependencies', 'scripts'];
// 比べるトップレベルのフィールド。結果はこの順に並ぶ。
const packageFields = [
  'version', 'permissions', 'host_permissions', ...packageMaps,
  'overrides', 'engines', 'exports', 'bin', 'optional_permissions', 'content_scripts',
  'content_security_policy', 'background',
];

/** undefined か、配列でないオブジェクト（キーごとに比べられる値）か。 */
function isObjectOrMissing(entry) {
  return entry === undefined || (entry && typeof entry === 'object' && !Array.isArray(entry));
}

/** contents を JSON のオブジェクトとして読む。null なら空のオブジェクト。オブジェクトでなければ例外。 */
function parseManifest(contents) {
  if (contents === null) return {};
  const value = JSON.parse(contents);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  return value;
}

/**
 * contents（JSON として読めることは確かめ済み）の元の文字列で、changed にあるトップレベルのフィールドが占める
 * 文字の範囲 [{ start, end }]。同じキーが2回出てくるフィールドの範囲は返さない。
 */
function jsonFieldSpans(contents, changed) {
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
  const fields = new Map();
  let depth = 0;
  let expectKey = false;
  let key;
  let start;
  for (const { 0: token, index } of (contents ?? '').matchAll(tokens)) {
    if (depth === 1 && (token === ',' || token === '}')) {
      if (start !== undefined) fields.set(key, fields.has(key) ? null : { start, end: index });
      start = undefined;
      expectKey = token === ',';
    } else if (expectKey && depth === 1) {
      key = JSON.parse(token);
      if (Object.hasOwn(changed, key)) start = index;
      expectKey = false;
    }
    if (depth === 0 && token === '{') expectKey = true;
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
  }
  return [...fields.values()].filter(Boolean);
}

/**
 * package.json と manifest.json の変更。packageFields の各フィールドの差分と、それで表しきれない行（other_changes）。
 * 名前が permissions で終わるフィールドは、両側が配列か未定義なら added / removed。packageMaps は、両側が
 * オブジェクトか未定義ならキーごと。それ以外は old / new。
 * どちらかが JSON のオブジェクトとして読めなければ、raw_diff に diff をそのまま入れる。
 */
export function diffPackageManifest(before, after, diff = '') {
  let previous;
  let next;
  try {
    previous = parseManifest(before);
    next = parseManifest(after);
  } catch {
    return withOtherChanges({ raw_diff: diff }, excerpts(diff));
  }
  const result = {};
  for (const field of packageFields) {
    const old = previous[field];
    const value = next[field];
    if (field.endsWith('permissions') && (Array.isArray(old) || Array.isArray(value)) &&
        (old === undefined || Array.isArray(old)) && (value === undefined || Array.isArray(value))) {
      const added = (value ?? []).filter(item => !(old ?? []).some(entry => isDeepStrictEqual(entry, item)));
      const removed = (old ?? []).filter(item => !(value ?? []).some(entry => isDeepStrictEqual(entry, item)));
      if (added.length || removed.length) result[field] = { added, removed };
    } else if (packageMaps.includes(field) && [old, value].every(isObjectOrMissing)) {
      const changes = keyedChanges(new Map(Object.entries(old ?? {})), new Map(Object.entries(value ?? {})), 'name');
      if (changes.length) result[field] = changes;
    } else if (!isDeepStrictEqual(old, value)) {
      result[field] = { old: old ?? null, new: value ?? null };
    }
  }
  // 変更したフィールドの範囲にかかる行のうち、範囲の外に空白・{ }・カンマしか残らない行は、
  // フィールドの変更で表しきれたとみなす。
  return withOtherChanges(result, excerpts(diff,
    uncoveredLines(before, jsonFieldSpans(before, result), /[^\s{},]/),
    uncoveredLines(after, jsonFieldSpans(after, result), /[^\s{},]/)));
}

// ---- GitHub Actions のワークフロー ----

/** ワークフローの変更。構造化せず、diff の削除行と追加行をすべて removed / added に入れる。 */
export function diffWorkflow(diff) {
  return excerpts(diff);
}
