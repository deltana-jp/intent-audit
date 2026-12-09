// unified diff（git diff --unified=0 の出力）を hunk ごとに読む。git を呼ばない純関数。

/**
 * diff を hunk の配列にする。各 hunk は見出し行（header）、変更前の開始行と行数（oldStart, oldCount）、
 * 変更後の開始行（newStart）、行頭の記号を除いた削除行（removed）と追加行（added）を持つ。
 */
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
      // 次のファイルの見出し（--- a/… や +++ b/…）を削除行・追加行と取り違えない。
      hunk = undefined;
    } else if (hunk && line.startsWith('-')) {
      hunk.removed.push(line.slice(1));
    } else if (hunk && line.startsWith('+')) {
      hunk.added.push(line.slice(1));
    }
  }
  return hunks;
}
