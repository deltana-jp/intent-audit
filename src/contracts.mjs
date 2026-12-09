import { isDeepStrictEqual } from 'node:util';
import { parseHunks } from './hunks.mjs';

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (reference, entity) => {
    if (entity in entities) return entities[entity];
    if (!entity.startsWith('#')) return reference;
    const hexadecimal = entity[1]?.toLowerCase() === 'x';
    const value = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return reference;
    return String.fromCodePoint(value);
  });
}

function* xmlTokens(xml) {
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^"'[>]|"[^"]*"|'[^']*')*(?:\[[\s\S]*?\]\s*)?>|<\/?[\w:.-]+(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
  yield* xml.matchAll(token);
}

function attributes(tag) {
  const pairs = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  return new Map([...tag.matchAll(pairs)].map(([, name, double, single]) => [name, decodeXml(double ?? single)]));
}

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

export function diffStrings(before, after) {
  return stringChanges(stringEntries(before ?? ''), stringEntries(after ?? ''));
}

function stringChanges(previous, next) {
  const values = entries => new Map(entries.map(({ key, value }) => [key, value]));
  return keyedChanges(values(previous), values(next), 'name');
}

export function diffStringResources(before, after, diff) {
  const previous = stringEntries(before ?? '');
  const next = stringEntries(after ?? '');
  const changes = stringChanges(previous, next);
  const changed = new Set(changes.map(({ name }) => name));
  const spans = entries => entries.filter(({ key, hasComment }) => changed.has(key) && !hasComment);
  return withOtherChanges({ changes }, excerpts(diff,
    uncoveredLines(before, spans(previous)), uncoveredLines(after, spans(next))));
}

function manifestDetails(xml) {
  const permissions = new Map();
  const permissionSpans = [];
  const relatedLines = new Set();
  const permissionAttributes = ['android:name', 'tools:node', 'android:maxSdkVersion', 'android:protectionLevel'];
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
    if (/^(?:uses-permission(?:-sdk-(?:23|m))?|permission)$/.test(element) && attrs.has('android:name')) {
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
    if (inQueries || attrs.has('android:exported') || attrs.has('android:sharedUserId') ||
        /^(?:application|activity(?:-alias)?|service|receiver|provider|meta-data|intent-filter|action|category|data|uses-feature|queries)$/.test(element)) {
      for (let number = start; number <= line; number += 1) relatedLines.add(number);
    }
    if (element === 'queries') inQueries = !tag.startsWith('</') && !tag.endsWith('/>');
  }
  return { permissions, permissionSpans, relatedLines };
}

function excerpts(diff, oldFilter = () => true, newFilter = oldFilter) {
  const lines = { added: [], removed: [] };
  for (const hunk of parseHunks(diff)) {
    lines.removed.push(...hunk.removed.filter((line, index) => oldFilter(line, hunk.oldStart + index)));
    lines.added.push(...hunk.added.filter((line, index) => newFilter(line, hunk.newStart + index)));
  }
  return lines;
}

function withOtherChanges(result, lines) {
  if (lines.removed.length || lines.added.length) result.other_changes = lines;
  return result;
}

// Only suppress source lines fully represented by structured changes.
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

const gradleSetting = /\b(?:minSdk(?:Version)?|targetSdk(?:Version)?|compileSdk(?:Version)?|versionCode|versionName|applicationId|namespace|isMinifyEnabled|minifyEnabled|signingConfig|buildConfigField)\b/;
const gradleDefinition = /^\s*(?:[\w]*(?:implementation|api|compileOnly|runtimeOnly|annotationProcessor|kapt|ksp|classpath)|id|alias|apply|includeBuild|include|version|versionCatalogs)\b/i;
const gradleBlock = /\b(?:dependencies|plugins|pluginManagement|dependencyResolutionManagement|versionCatalogs|signingConfigs|ext)\s*\{/;
const gradleVersion = /\b(?:libs\.versions|ext\.)\w+|\b\w*version\w*\s*=/i;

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
    const syntax = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/g, '');
    const inBlock = blockDepth > 0 || gradleBlock.test(syntax);
    if (inBlock) {
      blockDepth = Math.max(0, blockDepth + (syntax.match(/\{/g)?.length ?? 0) - (syntax.match(/\}/g)?.length ?? 0));
    }
    if (inBlock || callDepth || continuedAssignment ||
        gradleSetting.test(syntax) || gradleDefinition.test(syntax) || gradleVersion.test(syntax)) {
      relevant.add(index + 1);
      callDepth = Math.max(0, callDepth + (syntax.match(/\(/g)?.length ?? 0) - (syntax.match(/\)/g)?.length ?? 0));
      continuedAssignment = /=\s*(?:\/\/.*)?$/.test(line) || (continuedAssignment && /^\s*(?:\/\/.*)?$/.test(line));
    }
  }
  return relevant;
}

export function diffGradle(file, before, after, diff) {
  const previous = gradleLines(file, before);
  const next = gradleLines(file, after);
  return withOtherChanges(excerpts(diff, (_, line) => previous.has(line), (_, line) => next.has(line)),
    excerpts(diff, (_, line) => !previous.has(line), (_, line) => !next.has(line)));
}

const packageMaps = ['dependencies', 'devDependencies', 'peerDependencies', 'scripts'];
const packageFields = [
  'version', 'permissions', 'host_permissions', ...packageMaps,
  'overrides', 'engines', 'exports', 'bin', 'optional_permissions', 'content_scripts',
  'content_security_policy', 'background',
];

function parseManifest(contents) {
  if (contents === null) return {};
  const value = JSON.parse(contents);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  return value;
}

// JSON.parse validates the document. Track top-level field spans in its original text.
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
    } else if (packageMaps.includes(field) &&
        [old, value].every(entry => entry === undefined || (entry && typeof entry === 'object' && !Array.isArray(entry)))) {
      const changes = keyedChanges(new Map(Object.entries(old ?? {})), new Map(Object.entries(value ?? {})), 'name');
      if (changes.length) result[field] = changes;
    } else if (!isDeepStrictEqual(old, value)) {
      result[field] = { old: old ?? null, new: value ?? null };
    }
  }
  return withOtherChanges(result, excerpts(diff,
    uncoveredLines(before, jsonFieldSpans(before, result), /[^\s{},]/),
    uncoveredLines(after, jsonFieldSpans(after, result), /[^\s{},]/)));
}

export function diffWorkflow(diff) {
  return excerpts(diff);
}
