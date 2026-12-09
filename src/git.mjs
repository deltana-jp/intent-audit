// git の呼び出しと出力の解析。
import { execFileSync } from 'node:child_process';

const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

/**
 * repo で git を実行して stdout を返す。失敗したら「git <サブコマンド>: <stderr の1行目>」のエラーにする
 * （stderr が空ならエラーメッセージの1行目）。
 * --literal-pathspecs はパスを glob として解釈させないため、LC_ALL=C はメッセージの言語を固定するため。
 */
function git(repo, ...args) {
  try {
    return execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args], {
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (error) {
    const detail = error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
    throw new Error(`git ${args[0]}: ${detail}`, { cause: error });
  }
}

export function repositoryRoot(repo) {
  return git(repo, 'rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
}

/** ancestor が descendant の祖先（同じコミットを含む）なら true。 */
export function isAncestor(repo, ancestor, descendant) {
  try {
    git(repo, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
    return true;
  } catch (error) {
    // 終了コード 1 は「祖先ではない」。それ以外は本当の失敗。
    if (error.cause?.status === 1) return false;
    throw error;
  }
}

function resolveCommit(repo, ref) {
  try {
    return git(repo, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
  } catch (error) {
    const message = `cannot resolve commit ${ref} locally; check the ref or fetch the relevant branch`;
    throw new Error(message, { cause: error });
  }
}

/**
 * "<base>..<head>" か "<base>...<head>" をコミットに解決する。三点のときの base は head との merge-base。
 * diffExpr は以降の git diff / git log に渡す "<base>..<head>"。
 */
export function resolveRange(repo, rangeSpec) {
  const match = /^(.+?)(\.{2,3})(.+)$/.exec(rangeSpec);
  if (!match || match[1].endsWith('.') || match[3].startsWith('.')) {
    throw new Error('range must be <base>..<head> or <base>...<head>');
  }

  const [, baseRef, operator, headRef] = match;
  let base = resolveCommit(repo, baseRef);
  const head = resolveCommit(repo, headRef);
  if (operator === '...') base = git(repo, 'merge-base', base, head).trim();
  return { base, head, diffExpr: `${base}..${head}` };
}

// 外部 diff・textconv・色・差分アルゴリズム・インデントの扱い・サブモジュールの表示を、
// 利用者の git 設定によらず固定する。
const diffOptions = [
  '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color',
  '--diff-algorithm=myers', '--no-indent-heuristic', '--submodule=short',
];

/** 変更ファイルの一覧 [{ status, path }]。リネーム（R）とコピー（C）は old_path も持つ。 */
export function diffNameStatus(repo, diffExpr) {
  // -z の出力は「状態 NUL パス NUL」。リネームとコピーは「状態 NUL 旧パス NUL 新パス NUL」。
  const fields = git(repo, 'diff', ...diffOptions, '--name-status', '-z', diffExpr, '--').split('\0');
  fields.pop();
  const files = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const firstPath = fields[index++];
    if (/^[RC]/.test(status)) {
      files.push({ status, old_path: firstPath, path: fields[index++] });
    } else {
      files.push({ status, path: firstPath });
    }
  }
  return files;
}

/** パスごとの追加・削除行数 Map<path, { added, removed, binary }>。バイナリの行数は 0。 */
export function diffNumstat(repo, diffExpr) {
  // -z の出力は「追加 TAB 削除 TAB パス NUL」。リネームはパスが空で、続けて「旧パス NUL 新パス NUL」。
  // バイナリの行数は "-"。
  const fields = git(repo, 'diff', ...diffOptions, '--numstat', '-z', diffExpr, '--').split('\0');
  fields.pop();
  const stats = new Map();
  for (let index = 0; index < fields.length;) {
    const [, added, removed, file] = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(fields[index++]);
    if (!file) index += 1; // リネームは旧パスを飛ばし、新パスで登録する
    const path = file || fields[index++];
    const binary = added === '-' || removed === '-';
    stats.set(path, { added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
  }
  return stats;
}

/** file の差分（リネームなら oldFile との差分）を、前後の文脈行なしで返す。 */
export function diffFile(repo, diffExpr, file, oldFile = file) {
  const paths = oldFile === file ? [file] : [oldFile, file];
  // 行頭の記号も利用者の設定に左右されないよう固定する。
  return git(repo, 'diff', ...diffOptions, '--patch', '--unified=0', '--inter-hunk-context=0',
    '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ',
    diffExpr, '--', ...paths);
}

/**
 * rev 時点の file の中身。blob でなければ（存在しない・ディレクトリ・サブモジュール）null。
 * シンボリックリンクは blob なので、リンク先のパスが返る。
 */
export function showFile(repo, rev, file) {
  const entry = git(repo, 'ls-tree', '--full-tree', '-z', rev, '--', file);
  const blob = /^\d+ blob ([a-f0-9]+)\t/.exec(entry);
  return blob ? git(repo, 'show', '--no-textconv', blob[1]) : null;
}

/** 範囲内のコミット [{ sha, summary, body }]（新しい順）。 */
export function logCommits(repo, diffExpr) {
  const fields = git(repo, 'log', '--no-show-signature', '--no-notes', '--no-decorate',
    '--format=%H%x00%s%x00%b', '-z', diffExpr, '--').split('\0');
  const commits = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [sha, summary, body] = fields.slice(index, index + 3);
    commits.push({ sha, summary, body: body.trim() });
  }
  return commits;
}

export function commitBody(repo, sha) {
  return git(repo, 'show', '-s', '--no-show-signature', '--format=%b', sha, '--').trim();
}

/**
 * rev 時点の file を blame し、行を書いたコミットごとに { commit: { sha, date, summary }, lines: 行数 } を返す
 * （初出順）。date は author の日付（UTC の YYYY-MM-DD）。rangeArgs は -L などの範囲指定。
 * --ignore-revs-file '' は、利用者の blame.ignoreRevsFile 設定で除外されるコミットを元に戻す。
 */
function blameCommits(repo, rev, file, rangeArgs = []) {
  // rev がオプションとして読まれないよう、- で始まる値は弾く。
  if (rev.startsWith('-')) throw new Error('invalid blame revision');
  const output = git(repo, 'blame', '--no-textconv', '--line-porcelain', '--ignore-revs-file', '', ...rangeArgs,
    rev, '--', file);
  const commits = new Map();
  let commit;
  let authorTime;
  // --line-porcelain は1行ごとに、見出し「SHA 元の行番号 今の行番号」（同じコミットが続く先頭の行では、
  // その後ろに続く行数）、author-time や summary などの属性の行、TAB で始まる本文の行を出す。
  for (const line of output.split('\n')) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ \d+(?: \d+)?$/.exec(line);
    if (header) {
      commit = { sha: header[1], date: '', summary: '' };
      authorTime = undefined;
    } else if (line.startsWith('author-time ')) {
      authorTime = Number(line.slice('author-time '.length));
    } else if (line.startsWith('summary ')) {
      commit.summary = line.slice('summary '.length);
    } else if (line.startsWith('\t')) {
      const previous = commits.get(commit.sha);
      if (previous) {
        previous.lines += 1;
      } else {
        const date = new Date(authorTime * 1000);
        commit.date = Number.isNaN(date.getTime()) ? '' : date.toISOString().split('T')[0];
        commits.set(commit.sha, { commit, lines: 1 });
      }
    }
  }
  return [...commits.values()];
}

/** rev 時点の file の start 行目から count 行を書いたコミット（初出順）。 */
export function blameRange(repo, rev, file, start, count) {
  if (count <= 0) return [];
  return blameCommits(repo, rev, file, ['-L', `${start},+${count}`]).map(({ commit }) => commit);
}

/** rev 時点の file を書いた行数の多い順に、maxCommits 件のコミット。 */
export function blameFileTopCommits(repo, rev, file, maxCommits) {
  return blameCommits(repo, rev, file)
    .sort((left, right) => right.lines - left.lines)
    .slice(0, maxCommits)
    .map(({ commit }) => commit);
}
