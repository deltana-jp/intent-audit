import assert from 'node:assert/strict';
import test from 'node:test';
import { diffGradle, diffManifest, diffPackageManifest, diffStringResources, diffStrings, diffWorkflow } from '../src/contracts.mjs';

function patch(before, after) {
  const removed = before.split('\n');
  const added = after.split('\n');
  return [
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map(line => '-' + line), ...added.map(line => '+' + line),
  ].join('\n');
}

test('Android strings report keys and decode multiline XML values', () => {
  const old = `<resources>
    <!-- <string name="comment">hidden</string> -->
    <string name="drop">removed</string>
    <string name='greeting'>Hi &amp; goodbye
&lt;now&gt;</string>
    <string name="same">&#x1F642;</string>
  </resources>`;
  const next = `<resources>
    <string translatable="false" name="add&#x65;d" />
    <string name="greeting">Hello &#33;
<![CDATA[<raw> &amp;]]></string>
    <string name="same">🙂</string>
  </resources>`;
  assert.deepEqual(diffStrings(old, next), [
    { name: 'added[translatable=false]', status: 'added', old: null, new: '' },
    { name: 'drop', status: 'removed', old: 'removed', new: null },
    { name: 'greeting', status: 'changed', old: 'Hi & goodbye\n<now>', new: 'Hello !\n<raw> &amp;' },
  ]);
});

test('string variants stay distinct and unparsed resources on the same line are preserved', () => {
  const old = `<string name="title">Phone</string>
<string name="title" product="tablet">Old</string><plurals name="items" />
<string formatted="false" product="tv" name="title">TV</string>`;
  const next = `<string name="title">Phone</string>
<string name="title" product="tablet">New</string><plurals name="newItems" />
<string product="tv" name="title" formatted="false">Television</string>`;
  const data = diffStringResources(old, next, patch(old, next));
  assert.deepEqual(data.changes, [
    { name: 'title[formatted=false][product=tv]', status: 'changed', old: 'TV', new: 'Television' },
    { name: 'title[product=tablet]', status: 'changed', old: 'Old', new: 'New' },
  ]);
  for (const [side, contents] of [['removed', old], ['added', next]]) {
    assert.ok(data.other_changes[side].includes(contents.split('\n')[1]));
    assert.ok(!data.other_changes[side].includes(contents.split('\n')[2]));
  }
});

test('Android manifest tracks permission elements including remove directives and multiline components', () => {
  const old = `<manifest>
<uses-permission android:name="android.permission.CAMERA" />
<uses-permission android:name="android.permission.INTERNET" />
<application>
  <activity
    android:name=".Main"
    android:exported="false" />
  <meta-data android:name="oldFlag" />
</application>
</manifest>`;
  const next = `<manifest>
<uses-permission
    tools:node="remove"
    android:name="android.permission.CAMERA" />
<permission android:name="example.PRIVATE" />
<application>
  <service
    android:name=".Main"
    android:exported="true" />
  <meta-data
    android:name="newFlag"
    android:value="enabled" />
</application>
</manifest>`;
  const changes = diffManifest(old, next, patch(old, next));
  assert.deepEqual(changes.permissions, {
    added: [
      { element: 'permission', name: 'example.PRIVATE', tools_node: null },
      { element: 'uses-permission', name: 'android.permission.CAMERA', tools_node: 'remove' },
    ],
    removed: [
      { element: 'uses-permission', name: 'android.permission.CAMERA', tools_node: null },
      { element: 'uses-permission', name: 'android.permission.INTERNET', tools_node: null },
    ],
  });
  assert.ok(changes.added.includes('    android:exported="true" />'));
  assert.ok(changes.added.includes('    android:value="enabled" />'));
  assert.ok(changes.removed.includes('  <activity'));
  assert.ok(changes.removed.includes('  <meta-data android:name="oldFlag" />'));
  assert.ok(!changes.added.includes('<manifest>'));
});

test('Android manifest captures permission attributes, features, queries, shared user IDs and unparsed lines', () => {
  const old = `<manifest android:sharedUserId="old">
  <uses-permission android:name="camera" android:maxSdkVersion="29" />
  <permission android:name="private" android:protectionLevel="normal" />
  <uses-feature android:name="camera" android:required="true" />
  <queries>
    <package android:name="old.pkg" />
    <provider android:authorities="old.provider" />
  </queries>
  <uses-library android:name="old.lib" />
</manifest>`;
  const next = old.replaceAll('old', 'new').replace('29', '31').replace('normal', 'signature').replace('true', 'false');
  const data = diffManifest(old, next, patch(old, next));
  assert.equal(data.permissions.removed.find(item => item.name === 'camera').maxSdkVersion, '29');
  assert.equal(data.permissions.added.find(item => item.name === 'camera').maxSdkVersion, '31');
  assert.equal(data.permissions.removed.find(item => item.name === 'private').protectionLevel, 'normal');
  assert.equal(data.permissions.added.find(item => item.name === 'private').protectionLevel, 'signature');
  for (const marker of ['sharedUserId="new"', 'android:required="false"', 'new.pkg', 'new.provider']) {
    assert.ok(data.added.some(line => line.includes(marker)), marker);
  }
  assert.ok(data.other_changes.added.includes('  <uses-library android:name="new.lib" />'));
  assert.ok(data.other_changes.removed.includes('  <uses-library android:name="old.lib" />'));
  assert.ok(!data.other_changes.added.some(line => line.includes('maxSdkVersion')));
});

test('Gradle and catalog changes keep SDK, plugin, and multiline dependency definitions', () => {
  const old = `android { minSdk = 23 }
plugins {
  id("com.example") version "1"
}
dependencies {
  implementation(
    "group:dependency:1"
  )
}
val dependencyVersion = "1"
println("irrelevant")`;
  const next = old.replace('23', '24').replace('version "1"', 'version "2"')
    .replace('dependency:1', 'dependency:2').replace('dependencyVersion = "1"', 'dependencyVersion = "2"');
  const gradle = diffGradle('app/build.gradle.kts', old, next, patch(old, next));
  assert.ok(gradle.added.includes('android { minSdk = 24 }'));
  assert.ok(gradle.added.includes('  id("com.example") version "2"'));
  assert.ok(gradle.added.includes('val dependencyVersion = "2"'));
  assert.ok(gradle.removed.includes('    "group:dependency:1"'));
  assert.ok(!gradle.added.includes('println("irrelevant")'));
  const catalog = '[versions]\nandroid = "1"\n[libraries]\nlib = { module = "g:n", version.ref = "android" }';
  assert.ok(diffGradle('gradle/libs.versions.toml', '', catalog, patch('', catalog)).added.includes('android = "1"'));
});

test('Gradle captures Android build configuration and preserves other Gradle and catalog changes', () => {
  const old = `applicationId = "com.old"
namespace = "com.old"
isMinifyEnabled = false
signingConfig = signingConfigs.getByName("old")
buildConfigField(
  "String", "CHANNEL", "old"
)
println("old")`;
  const next = old.replaceAll('old', 'new').replace('false', 'true');
  const changes = diffGradle('app/build.gradle.kts', old, next, patch(old, next));
  assert.deepEqual(changes.added, next.split('\n').slice(0, -1));
  assert.deepEqual(changes.other_changes, {
    removed: ['println("old")'], added: ['println("new")'],
  });
  const oldCatalog = '# old\n[versions]\nandroid = "1"';
  const newCatalog = '# new\n[versions]\nandroid = "2"';
  const catalog = diffGradle('gradle/libs.versions.toml', oldCatalog, newCatalog, patch(oldCatalog, newCatalog));
  assert.ok(catalog.added.includes('android = "2"'));
  assert.deepEqual(catalog.other_changes, { removed: ['# old'], added: ['# new'] });
});

test('JSON contracts compare selected fields and fall back for invalid JSON', () => {
  const old = JSON.stringify({
    version: '1', permissions: ['tabs', 'storage'], host_permissions: ['https://old.example/*'],
    dependencies: { a: '1' }, devDependencies: { b: '2' }, scripts: { test: 'old' }, ignored: 'a',
  });
  const next = JSON.stringify({
    version: '2', permissions: ['storage', 'scripting'], host_permissions: [],
    dependencies: { a: '2', c: '1' }, scripts: { test: 'new' }, ignored: 'b',
  });
  assert.deepEqual(diffPackageManifest(old, next), {
    version: { old: '1', new: '2' },
    permissions: { added: ['scripting'], removed: ['tabs'] },
    host_permissions: { added: [], removed: ['https://old.example/*'] },
    dependencies: [
      { name: 'a', status: 'changed', old: '1', new: '2' },
      { name: 'c', status: 'added', old: null, new: '1' },
    ],
    devDependencies: [{ name: 'b', status: 'removed', old: '2', new: null }],
    scripts: [{ name: 'test', status: 'changed', old: 'old', new: 'new' }],
  });
  assert.deepEqual(diffPackageManifest(null, '{"permissions": ["storage"]}'), {
    permissions: { added: ['storage'], removed: [] },
  });
  assert.deepEqual(diffPackageManifest('{"permissions":["a","b"]}', '{"permissions":["b","a"]}'), {});
  assert.deepEqual(diffPackageManifest(old, '{', 'raw patch'), { raw_diff: 'raw patch' });
});

test('JSON captures package and extension contracts while retaining lines outside changed fields', () => {
  const fields = {
    peerDependencies: { framework: 'new' },
    overrides: { library: 'new' },
    engines: { node: 'new' },
    exports: { '.': './new.js' },
    bin: { command: './new.js' },
    optional_permissions: ['new'],
    content_scripts: [{ js: ['new.js'] }],
    content_security_policy: { extension_pages: 'new' },
    background: { service_worker: 'new.js' },
  };
  const next = JSON.stringify({ ...fields, description: 'new' }, null, 2);
  const old = next.replaceAll('new', 'old');
  const changes = diffPackageManifest(old, next, patch(old, next));
  assert.deepEqual(changes.peerDependencies, [{ name: 'framework', status: 'changed', old: 'old', new: 'new' }]);
  assert.deepEqual(changes.optional_permissions, { added: ['new'], removed: ['old'] });
  for (const key of Object.keys(fields).filter(key => !['peerDependencies', 'optional_permissions'].includes(key))) {
    assert.deepEqual(changes[key].new, fields[key], key);
  }
  assert.ok(changes.other_changes.added.includes('  "description": "new"'));
  assert.ok(!changes.other_changes.added.some(line => line.includes('service_worker')));
  const oneLine = '{"version":"2","name":"new"}';
  const prior = '{"version":"1","name":"old"}';
  assert.deepEqual(diffPackageManifest(prior, oneLine, patch(prior, oneLine)).other_changes,
    { removed: [prior], added: [oneLine] });
  assert.deepEqual(diffPackageManifest(prior, '{', patch(prior, '{')).other_changes,
    { removed: [prior], added: ['{'] });
});

test('workflows preserve changed lines and their indentation', () => {
  const diff = '@@ -4 +4,2 @@ jobs:\n-    run: npm test\n+    run: npm ci\n+    timeout-minutes: 5';
  assert.deepEqual(diffWorkflow(diff), {
    added: ['    run: npm ci', '    timeout-minutes: 5'], removed: ['    run: npm test'],
  });
});
