// 監査 JSON を --max-json-bytes 以内に収める。意図を読む手がかりとして価値の低いものから削る。まず生成物の
// 差分の行（hunks）、次に開発者のコミット本文の後半、そのあとほかの差分の行・元コミットと Issue の本文・
// 削除ファイルの付帯情報を、fitToBudget の番号の順に削る。
import { isGenerated } from './classify.mjs';

// 予算に収まらないときに、開発者のコミット本文（claimed_intent.commit_bodies）を縮める長さ（コードポイント単位）
const CLAIMED_BODY_CHARS = 400;
// 削除ファイルの original_commits を減らすときに残す件数
const KEPT_DELETED_FILE_COMMITS = 2;
// 移設先の判定。前後の空白を除いて8文字以上の行だけを比べる。削除・変更された行と一致する追加行（重複を除く）が
// 3行以上あり、それが追加行（同じく8文字以上・重複を除く）の3分の1以上か20行以上なら、
// その新規ファイルを移設先とみなす。
const MOVED_LINE_MIN_LENGTH = 8;
const MOVED_LINES_MIN = 3;
const MOVED_LINES_ENOUGH = 20;

/**
 * data が maxBytes を超えていたら、次の順に削って収める（その場で書き換える）。縮めたコミット本文には、
 * 省いた文字数を omitted_chars として添える。削ったファイルは blind_spots.truncated_files に載せ、
 * large_diff を立てる。それでも収まらなければ budget_exceeded を立てる。
 */
export function fitToBudget(data, maxBytes) {
  const budget = new Budget(data, maxBytes);
  if (budget.fits()) return;

  const { code_changes: code, other_files: others } = data;
  const tests = data.test_changes.diff_excerpts;
  const generated = file => isGenerated(file.path);
  const ruleFiles = new Set(data.blind_spots.modified_rule_files);
  const isRule = file => ruleFiles.has(file.path) || (file.old_path !== undefined && ruleFiles.has(file.old_path));
  const moveDestinations = moveDestinationPaths(data);
  const isPureNew = file => file.status === 'A' && !moveDestinations.has(file.path);
  const modifiedTests = new Set(data.test_changes.tests_deleted_or_modified);
  const isModifiedTest = file => modifiedTests.has(file.old_path ?? file.path);
  const keepEmpty = { keepEmptyHunks: true };

  // 1. 生成物
  budget.trimHunks(code, change => generated(change) && !change.deleted_file, keepEmpty);
  budget.trimHunks(code, change => generated(change) && change.deleted_file);
  budget.trimHunks(others, file => generated(file) && !isRule(file));
  budget.trimHunks(tests, generated);
  // 2. 開発者のコミット本文（大きいものから、先頭 CLAIMED_BODY_CHARS 文字に縮める）
  budget.shortenBodies(data.claimed_intent.commit_bodies, CLAIMED_BODY_CHARS);
  // 3. 新規ファイル（移設先を除く）
  budget.trimHunks(code, isPureNew, keepEmpty);
  budget.trimHunks(others, file => isPureNew(file) && !isRule(file));
  // 4. 文書・その他のファイル（既存のもの、次に移設先）
  budget.trimHunks(others, file => file.status !== 'A' && !isRule(file));
  budget.trimHunks(others, file => moveDestinations.has(file.path) && !isRule(file));
  // 5. 元コミットと Issue の本文
  budget.dropFields([
    ...Object.values(data.original_commit_details).map(entry => ({ entry, key: 'body' })),
    ...(data.resolved_issues ?? []).map(entry => ({ entry, key: 'body_excerpt' })),
  ]);
  // 6. テスト（tests_deleted_or_modified にないもの、次にあるもの）
  budget.trimHunks(tests, file => !isModifiedTest(file));
  budget.trimHunks(tests, isModifiedTest);
  // 7. 削除されたコード（本文、次に removed_symbols、最後に original_commits を2件に）
  budget.trimHunks(code, change => change.deleted_file);
  const deletedCode = code.filter(change => change.deleted_file);
  budget.trimLists(deletedCode, 'removed_symbols', 0);
  budget.trimLists(deletedCode, 'original_commits', KEPT_DELETED_FILE_COMMITS);
  // 8. 削除されていないコード（移設先の新規ファイルを含む）
  budget.trimHunks(code, change => !change.deleted_file, keepEmpty);
  // 9. ルールのファイル
  budget.trimHunks(others, isRule);

  // 削る前から truncated_files に同じパスが重複していれば（UTF-8 として不正なバイトを含む別々のパスが、
  // 読み込みで同じ文字列になった場合など）、ここで1つにまとめる。
  data.blind_spots.truncated_files = [...new Set(data.blind_spots.truncated_files)];
  // 差分で追ってきたバイト数ではなく、全体を測り直して判定する。
  if (jsonBytes(data) > maxBytes) data.blind_spots.budget_exceeded = true;
}

/**
 * 削りながら data の JSON のバイト数を追う。削るたびに data 全体を JSON にすると遅いので、
 * 変わった部分のバイト数の差だけを足し引きする。
 */
class Budget {
  #data;
  #maxBytes;
  #bytes;
  // truncated_files にあるパス。削るファイルが多いと、配列を毎回探すのは遅い。
  #truncatedPaths;

  constructor(data, maxBytes) {
    this.#data = data;
    this.#maxBytes = maxBytes;
    this.#bytes = jsonBytes(data);
    this.#truncatedPaths = new Set(data.blind_spots.truncated_files);
  }

  fits() {
    return this.#bytes <= this.#maxBytes;
  }

  /**
   * commits の各要素を、body の大きい順に収まるまで、body を先頭 limit 文字（コードポイント単位）に縮めて
   * 省いた文字数を omitted_chars として添えた新しい要素に置き換える。limit 文字以下の本文と、縮めても
   * JSON が小さくならない本文は、そのまま残す。
   */
  shortenBodies(commits, limit) {
    if (this.fits()) return;
    const entries = commits.map((commit, index) => ({ commit, index }))
      .filter(({ commit }) => commit.body.length > limit)
      .map(entry => ({ ...entry, size: jsonBytes(entry.commit.body) }))
      .sort((left, right) => right.size - left.size);
    for (const { commit, index } of entries) {
      if (this.fits()) break;
      const { head, rest } = headAndRest(commit.body, limit);
      if (!rest) continue;
      const shortened = { ...commit, body: head, omitted_chars: rest };
      const saved = jsonBytes(commit) - jsonBytes(shortened);
      // 本文が limit をわずかに超えるだけなら、omitted_chars を足すぶんかえって大きくなる。そのときは縮めない。
      if (saved <= 0) continue;
      commits[index] = shortened;
      this.#bytes -= saved;
    }
  }

  /**
   * changes のうち include に当てはまり hunks が空でないものを、hunks の大きい順に、収まるまで削る。
   * 1件ごとに、残りの予算に収まるだけの行を先頭から残す。行が1つも残らなかったら、
   * keepEmptyHunks なら hunks: [] を残し、そうでなければ hunks のキーごと消す。
   */
  trimHunks(changes, include, { keepEmptyHunks = false } = {}) {
    if (this.fits()) return;
    const entries = changes.map((change, index) => ({ change, index }))
      .filter(({ change }) => change.hunks?.length > 0 && include(change))
      .map(entry => ({ ...entry, size: jsonBytes(entry.change.hunks) }))
      .sort((left, right) => right.size - left.size);
    for (const { change, index } of entries) {
      if (this.fits()) break;
      const previousBytes = jsonBytes(change);
      this.#recordTruncation(change.path);
      // この1件に使えるのは、上限からこの1件以外の分を引いた残り。
      const fitted = fitChange(change, this.#maxBytes - this.#bytes + previousBytes);
      if (!keepEmptyHunks && !fitted.hunks.length) delete fitted.hunks;
      this.#bytes += jsonBytes(fitted) - previousBytes;
      changes[index] = fitted;
    }
  }

  /**
   * fields の各 entry[key] を、大きい順に収まるまで消す。
   * ファイルを削るのではないので、truncated_files には載せない。
   */
  dropFields(fields) {
    const entries = fields.filter(({ entry, key }) => key in entry)
      // キーを消すと「,"key":値」が減る。{"key":値} より1バイト少ない。
      .map(({ entry, key }) => ({ entry, key, size: jsonBytes({ [key]: entry[key] }) - 1 }))
      .sort((left, right) => right.size - left.size);
    for (const { entry, key, size } of entries) {
      if (this.fits()) break;
      delete entry[key];
      this.#bytes -= size;
    }
  }

  /** changes の各 change[key]（配列）を、大きい順に収まるまで keep 件に減らす。keep が 0 ならキーごと消す。 */
  trimLists(changes, key, keep) {
    if (this.fits()) return;
    const entries = changes.filter(change => change[key].length > keep)
      .map(change => ({ change, size: jsonBytes(change[key]) }))
      .sort((left, right) => right.size - left.size);
    for (const { change } of entries) {
      if (this.fits()) break;
      const previousBytes = jsonBytes(change);
      this.#recordTruncation(change.path);
      if (keep) change[key] = change[key].slice(0, keep);
      else delete change[key];
      this.#bytes += jsonBytes(change) - previousBytes;
    }
  }

  /** path を blind_spots.truncated_files に載せ、large_diff を立てる。それによる JSON の増減も数える。 */
  #recordTruncation(path) {
    const blind = this.#data.blind_spots;
    if (!this.#truncatedPaths.has(path)) {
      // 2件目からは区切りのカンマも増える。
      this.#bytes += jsonBytes(path) + (blind.truncated_files.length ? 1 : 0);
      blind.truncated_files.push(path);
      this.#truncatedPaths.add(path);
    }
    if (!blind.large_diff) {
      // false が true になって1バイト減る。
      blind.large_diff = true;
      this.#bytes -= 1;
    }
  }
}

/**
 * text の先頭 limit 文字（コードポイント単位）と、それより後ろの文字数。大きな本文を文字の配列にすると
 * メモリが足りなくなるので、配列は作らない。
 */
function headAndRest(text, limit) {
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === limit) break;
    end += char.length;
    count += 1;
  }
  let rest = 0;
  for (const _ of text.slice(end)) rest += 1;
  return { head: text.slice(0, end), rest };
}

/**
 * change の hunks を、JSON にした change 全体が availableBytes 以内に収まる最大の行数まで、先頭から残す。
 * hunks を空にしても収まらなければ、空にして返す。
 */
function fitChange(change, availableBytes) {
  let best = { ...change, hunks: [] };
  if (jsonBytes(best) > availableBytes) return best;

  // 残す行数を二分探索する。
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

/**
 * hunks の先頭から合計 lineCount 行を残す。hunk の中では削除行に半分（端数は切り上げ）、追加行に残りを割り当て、
 * どちらかの行が足りなければ、余った分をもう一方に回す。
 */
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

/**
 * 移設先とみなす新規ファイルのパス。削除・変更された行の多くを引き継ぐ新規ファイルは、
 * 純粋な新規ファイルより後まで残す。
 */
function moveDestinationPaths(data) {
  const significant = lines => lines.map(line => line.trim()).filter(line => line.length >= MOVED_LINE_MIN_LENGTH);
  const files = [...data.code_changes, ...data.other_files];
  const removed = new Set(files.filter(file => file.status !== 'A')
    .flatMap(file => significant((file.hunks ?? []).flatMap(hunk => hunk.removed))));
  const paths = new Set();
  for (const file of files) {
    if (file.status !== 'A') continue;
    const added = new Set(significant((file.hunks ?? []).flatMap(hunk => hunk.added)));
    let moved = 0;
    for (const line of added) if (removed.has(line)) moved += 1;
    if (moved >= MOVED_LINES_MIN && (moved * 3 >= added.size || moved >= MOVED_LINES_ENOUGH)) paths.add(file.path);
  }
  return paths;
}

/** value を JSON にしたときのバイト数。 */
function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}
