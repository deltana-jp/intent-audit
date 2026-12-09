// GitHub CLI（gh）の呼び出し。--gh-pr と --resolve-issues のときだけ使う。
import { execFileSync } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function gh(repo, args) {
  // INTENT_AUDIT_GH_TIMEOUT_MS が 1〜2147483647 の整数でなければ、既定の10秒を使う。
  const timeout = Number(process.env.INTENT_AUDIT_GH_TIMEOUT_MS);
  return execFileSync('gh', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Number.isInteger(timeout) && timeout > 0 && timeout <= MAX_TIMEOUT_MS ? timeout : DEFAULT_TIMEOUT_MS,
  });
}

/** 失敗した gh の stderr の1行目（なければエラーメッセージの1行目）。 */
function failureDetail(error) {
  return error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
}

/**
 * PR のタイトル・本文と、比較範囲 "<base>...<head>" を取得する。
 * base / head のコミット ID が欠けているか不正なら、range は undefined になる。
 */
export function pullRequest(repo, number) {
  let output;
  try {
    output = gh(repo, ['pr', 'view', String(number), '--json', 'title,body,baseRefOid,headRefOid']);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('--gh-pr requires GitHub CLI (gh) on PATH', { cause: error });
    }
    if (error.status === 4) {
      throw new Error('--gh-pr requires GitHub CLI authentication; run gh auth login', { cause: error });
    }
    throw new Error(`gh pr view ${number}: ${failureDetail(error)}`, { cause: error });
  }

  const metadata = JSON.parse(output);
  const { title, body, baseRefOid, headRefOid } = metadata;
  const range = commitId.test(baseRefOid) && commitId.test(headRefOid) ? `${baseRefOid}...${headRefOid}` : undefined;
  return { title, body, range };
}

/**
 * 番号から Issue か PR を取得する。Issue として引けなければ PR として引く。
 * Issue として引けた場合も、URL が /pull/ を含めば kind は 'pr' にする。
 */
export function issueOrPullRequest(repo, number) {
  const failures = [];
  for (const kind of ['issue', 'pr']) {
    try {
      const output = gh(repo, [kind, 'view', String(number), '--json', 'number,title,body,state,url']);
      const item = JSON.parse(output);
      return { ...item, kind: item.url?.includes('/pull/') ? 'pr' : kind };
    } catch (error) {
      failures.push(`gh ${kind} view: ${failureDetail(error)}`);
    }
  }
  throw new Error(failures.join(' / '));
}
