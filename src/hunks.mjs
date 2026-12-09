// unified diff の解析と、ファイルの中身からの diff の組み立て。git は呼ばない。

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

/** ファイルの中身を行の配列にする。末尾の改行の後ろの空行は含めない。中身がない（null・空文字列）なら空配列。 */
export function fileLines(contents) {
  if (!contents) return [];
  const lines = contents.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** before の全行を削除し after の全行を追加する、hunk 1つの diff（parseHunks で読める形）。 */
export function wholeFileDiff(before, after) {
  const removed = fileLines(before);
  const added = fileLines(after);
  return [
    `@@ -${removed.length ? 1 : 0},${removed.length} +${added.length ? 1 : 0},${added.length} @@`,
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
  ].join('\n');
}
