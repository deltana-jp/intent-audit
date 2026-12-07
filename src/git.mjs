import { execFileSync } from 'node:child_process';

function git(repo, ...args) {
  try {
    return execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args], {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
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

function gh(repo, args) {
  const timeout = Number(process.env.INTENT_AUDIT_GH_TIMEOUT_MS);
  return execFileSync('gh', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 10_000,
  });
}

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
    const detail = error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
    throw new Error(`gh pr view ${number}: ${detail}`, { cause: error });
  }

  const metadata = JSON.parse(output);
  const { title, body, baseRefOid, headRefOid } = metadata;
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  const range = oid.test(baseRefOid) && oid.test(headRefOid) ? `${baseRefOid}...${headRefOid}` : undefined;
  return { title, body, range };
}

export function issueOrPullRequest(repo, number) {
  const failures = [];
  for (const kind of ['issue', 'pr']) {
    try {
      const output = gh(repo, [kind, 'view', String(number), '--json', 'number,title,body,state,url']);
      const item = JSON.parse(output);
      return { ...item, kind: item.url?.includes('/pull/') ? 'pr' : kind };
    } catch (error) {
      const detail = error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
      failures.push(`gh ${kind} view: ${detail}`);
    }
  }
  throw new Error(failures.join(' / '));
}

export function isAncestor(repo, ancestor, descendant) {
  try {
    git(repo, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
    return true;
  } catch (error) {
    if (error.cause?.status === 1) return false;
    throw error;
  }
}

function resolveCommit(repo, ref) {
  try {
    return git(repo, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
  } catch (error) {
    throw new Error(`cannot resolve commit ${ref} locally; check the ref or fetch the relevant branch`, { cause: error });
  }
}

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

const diffOptions = [
  '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color',
  '--diff-algorithm=myers', '--no-indent-heuristic', '--submodule=short',
];

export function diffNameStatus(repo, diffExpr) {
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

export function diffNumstat(repo, diffExpr) {
  const fields = git(repo, 'diff', ...diffOptions, '--numstat', '-z', diffExpr, '--').split('\0');
  fields.pop();
  const stats = new Map();
  for (let index = 0; index < fields.length;) {
    const [, added, removed, file] = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(fields[index++]);
    if (!file) index += 1;
    const path = file || fields[index++];
    const binary = added === '-' || removed === '-';
    stats.set(path, { added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
  }
  return stats;
}

export function diffFile(repo, diffExpr, file, oldFile = file) {
  const paths = oldFile === file ? [file] : [oldFile, file];
  return git(repo, 'diff', ...diffOptions, '--patch', '--unified=0', '--inter-hunk-context=0',
    '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ',
    diffExpr, '--', ...paths);
}

export function showFile(repo, rev, file) {
  const entry = git(repo, 'ls-tree', '--full-tree', '-z', rev, '--', file);
  const blob = /^\d+ blob ([a-f0-9]+)\t/.exec(entry);
  return blob ? git(repo, 'show', '--no-textconv', blob[1]) : null;
}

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

function blameCommits(repo, rev, file, lines = []) {
  if (rev.startsWith('-')) throw new Error('invalid blame revision');
  const output = git(repo, 'blame', '--no-textconv', '--line-porcelain', '--ignore-revs-file', '', ...lines,
    rev, '--', file);
  const commits = new Map();
  let commit;
  let authorTime;
  for (const line of output.split('\n')) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ \d+(?: \d+)?$/.exec(line);
    if (header) {
      commit = { sha: header[1], date: '', summary: '' };
      authorTime = undefined;
    } else if (line.startsWith('author-time ')) {
      authorTime = Number(line.slice(12));
    } else if (line.startsWith('summary ')) {
      commit.summary = line.slice(8);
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

export function blameRange(repo, rev, file, start, count) {
  if (count <= 0) return [];
  return blameCommits(repo, rev, file, ['-L', `${start},+${count}`]).map(({ commit }) => commit);
}

export function blameFileTopCommits(repo, rev, file, maxCommits) {
  return blameCommits(repo, rev, file)
    .sort((left, right) => right.lines - left.lines)
    .slice(0, maxCommits)
    .map(({ commit }) => commit);
}

export function parseHunks(diff) {
  const hunks = [];
  let hunk;
  for (const line of diff.split('\n')) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      hunk = {
        header: line,
        oldStart: Number(header[1]),
        oldCount: Number(header[2] ?? 1),
        newStart: Number(header[3]),
        removed: [],
        added: [],
      };
      hunks.push(hunk);
    } else if (line.startsWith('diff --git ')) {
      hunk = undefined;
    } else if (hunk && line.startsWith('-')) {
      hunk.removed.push(line.slice(1));
    } else if (hunk && line.startsWith('+')) {
      hunk.added.push(line.slice(1));
    }
  }
  return hunks;
}
