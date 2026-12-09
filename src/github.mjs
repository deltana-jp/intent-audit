// GitHub CLI（gh）の呼び出し。--gh-pr と --resolve-issues のときだけ使う。
import { execFileSync } from 'node:child_process';

// gh 1回の待ち時間の既定値（ミリ秒）。CLI では INTENT_AUDIT_GH_TIMEOUT_MS で変えられる。
const DEFAULT_TIMEOUT_MS = 10_000;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function gh(repo, args, timeout = DEFAULT_TIMEOUT_MS) {
  return execFileSync('gh', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
}

/** 失敗した gh の stderr の1行目（なければエラーメッセージの1行目）。 */
function failureDetail(error) {
  return error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
}

/** gh が出力した JSON のオブジェクトを読む。JSON として読めないか、オブジェクトでなければエラーにする。 */
function parseObject(output) {
  let value;
  try {
    value = JSON.parse(output);
  } catch {
    // 読めなければ、下でオブジェクトでないものと同じエラーにする。
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('output is not a JSON object');
  }
  return value;
}

/**
 * PR のタイトル・本文と、比較範囲 "<base>...<head>" を取得する。
 * base / head のコミット ID が欠けているか不正なら、range は undefined になる。
 * timeout は gh の待ち時間（ミリ秒、省略時は既定値）。
 */
export function pullRequest(repo, number, timeout) {
  let metadata;
  try {
    const output = gh(repo, ['pr', 'view', String(number), '--json', 'title,body,baseRefOid,headRefOid'], timeout);
    metadata = parseObject(output);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('--gh-pr requires GitHub CLI (gh) on PATH', { cause: error });
    }
    if (error.status === 4) {
      throw new Error('--gh-pr requires GitHub CLI authentication; run gh auth login', { cause: error });
    }
    throw new Error(`gh pr view ${number}: ${failureDetail(error)}`, { cause: error });
  }

  const { title, body, baseRefOid, headRefOid } = metadata;
  const range = commitId.test(baseRefOid) && commitId.test(headRefOid) ? `${baseRefOid}...${headRefOid}` : undefined;
  return { title, body, range };
}

/**
 * 番号から Issue か PR を取得する。Issue として引けなければ PR として引く。
 * Issue として引けた場合も、URL が /pull/ を含めば kind は 'pr' にする。
 * timeout は gh 1回の待ち時間（ミリ秒、省略時は既定値）。
 */
export function issueOrPullRequest(repo, number, timeout) {
  const failures = [];
  for (const kind of ['issue', 'pr']) {
    try {
      const output = gh(repo, [kind, 'view', String(number), '--json', 'number,title,body,state,url'], timeout);
      const item = parseObject(output);
      return { ...item, kind: item.url?.includes('/pull/') ? 'pr' : kind };
    } catch (error) {
      failures.push(`gh ${kind} view: ${failureDetail(error)}`);
    }
  }
  throw new Error(failures.join(' / '));
}
