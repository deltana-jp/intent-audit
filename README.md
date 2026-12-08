# intent-audit

Git の差分と `git blame`（元コミットの意図・Issue 参照）を決定論的に抽出し、**「開発者や AI の自己申告」と「実際の変更・削除・契約変化」のズレ**だけを監査する CLI です（Node.js 20+・外部依存ゼロ）。

コードスタイルやリファクタ提案は行わず、確認が必要な判断（変化・影響・確認質問・根拠）と確認の死角だけを返します。

## 最短で試す（API キー不要）

ログイン済みの `claude` CLI または `codex` CLI があれば、API キーなしですぐ実行できます。監査したいリポジトリ内で実行してください。

```bash
# 直近1コミットを監査（既定: HEAD~1..HEAD / --runner claude）
npx github:deltana-jp/intent-audit

# PR や開発ブランチ全体を監査（PR 比較は三点指定 base...head を推奨）
npx github:deltana-jp/intent-audit main...HEAD

# GitHub の PR を番号指定で監査（PR タイトル・本文・範囲を自動取得。認証済みの gh CLI が必要。対象コミットは事前に fetch 済みであること）
npx github:deltana-jp/intent-audit --gh-pr <PR番号>
```

`codex` CLI を使う場合は `--runner codex` を付けます。npm 12 以降で `EALLOWGIT` エラーが出る場合は `npx --allow-git=all github:deltana-jp/intent-audit` を使うか、`git clone` して `node /path/to/intent-audit/bin/intent-audit.mjs` で実行してください。

> [!NOTE]
> `claude` / `codex` / `api` ランナーを実行すると、差分の抜粋（削除ファイルの本文を含む）・コミット本文・PR 情報・ルール・リポジトリパスを含む監査用プロンプトが、選択した LLM サービスへ渡ります。送信前に内容を確認したい場合は、LLM を呼ばない `--runner prompt`（または `--runner json`）を使ってください。

## 出力例

このリポジトリ自身のコミットを監査した実際の出力です。

```bash
npx github:deltana-jp/intent-audit bfaf425..bea761b --claim "プロンプト簡潔化と --gh-pr 追加"
```

---

### 🚨 確認が必要な判断

**1. 「strict」という説明に反し、既存テスト変更の検出範囲が狭くなっている**
- **何が起きたか（説明に反する変化）**: 以前は、既存テストファイルに変更があれば、すべて `tests_deleted_or_modified` に記録していました。変更後は、削除、テスト以外への変更、バイナリ、行削除あり、特定の無効化記法の追加のいずれかに限られます。
- **影響・懸念**: 追記だけの変更と純粋なリネームは記録されなくなります。無効化の判定対象は `@Ignore`、`@Disabled`、`.skip(`、`xit`/`xtest`/`xdescribe` だけです。`.only(`、`{ skip: true }`、早期 `return` などを追記してテストを弱めても、このフィールドには出ません。
- **確認したい判断**: 「追記のみの変更は原則として報告しない」という仕様変更は意図したものですか。列挙外の記法による無効化を見逃すことも許容しますか。
- **根拠**: `src/extract.mjs` `@@ -291 +308,4 @@`、コミット件名の `strict test-disable check`。元コミットは `bfaf425`「feat: implement intent-audit v0.1 CLI…」

**2. 根拠不足の明示と、当時の意図の説明がプロンプトの必須要件から外れた**
- **何が起きたか（未説明の影響が大きい変化）**: 「根拠が足りない場合は『JSON からは断定不可』と明記」と「original_commits から読み取れる当時の意図を明記」の2つの指示が削除されました。元コミットについて求めるのは、SHA と要約の1行だけです。「断定不可」を検証するアサーションも削除されています。
- **影響・懸念**: 推測の禁止は残っていますが、根拠不足で判断できなかったのか、問題がなかったのかを出力から区別しにくくなります。過去の意思決定と比べた説明も省かれる可能性があります。「簡潔化」という説明からは、出力要件の削除までは読み取れません。
- **確認したい判断**: 定型文だけでなく、重要な指摘での「断定不可」の明示と当時の意図の説明も不要にする判断でしたか。
- **根拠**: `src/prompt.mjs` `@@ -5 +5 @@`、`@@ -14 +15 @@`、`tests/cli.test.mjs` `@@ -81,3 +88,9 @@`。元コミットは `bfaf425`「feat: implement intent-audit v0.1 CLI…」

### ⚠️ 確認の死角
- **無効化検出のテストがない**: 差分にあるのは、追記のみ、空ファイルの削除、純粋なリネームのケースです。`@Ignore` や `.skip(` の追加だけで検出されることを確かめるテストは見当たりません。
- **既存テストの期待値も変更されている**: `tests/cli.test.mjs` と `tests/extract.test.mjs` は実装と同時に書き換えられています。そのため、テストが通っても v0.1 の挙動が維持されている証拠にはなりません。
- **プロンプトの効果は検証されていない**: テストが確認しているのは指示文の文言だけです。実際の監査結果が短くなるか、重要な指摘が抜けないかは、この差分からは確認できません。

---

## 動作要件

- Node.js 20 以上、`git`
- ローカル実行（API キー不要）: `claude` CLI（既定）または `codex` CLI
- GitHub PR / Issue 連携を使う場合: `gh` CLI（認証済み）
- `--runner api` を使う場合: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` のいずれか

## その他の使い方

以降の例は、次の alias を設定した前提です。

```bash
alias intent-audit='npx github:deltana-jp/intent-audit'
```

```bash
# 別の場所にあるリポジトリを監査
intent-audit --repo /path/to/repo

# 特定のコミット1本を監査
intent-audit abc1234^..abc1234

# リリース前監査（前回タグ〜HEAD）に自己申告を添える
intent-audit v1.0.0..HEAD --claim "v1.1.0 リリース"

# 元コミットが参照する過去 Issue / PR の背景まで自動取得して監査
intent-audit --gh-pr <PR番号> --resolve-issues
```

## ランナーの切り替え

```bash
# Claude CLI（既定・API キー不要・PdM/意思決定目線に強い）
intent-audit --repo /path/to/repo --gh-pr <PR番号> --runner claude

# Codex CLI（API キー不要・高速で技術エッジケースに強い）
intent-audit --repo /path/to/repo --gh-pr <PR番号> --runner codex

# 決定論 JSON のみ出力（LLM 呼び出しなし・開発や中身確認用）
intent-audit --repo /path/to/repo --gh-pr <PR番号> --runner json | jq .

# LLM へ渡すプロンプト全文を出力
intent-audit --repo /path/to/repo --gh-pr <PR番号> --runner prompt

# Direct API（GitHub Actions 等。未指定時は Anthropic → OpenAI → Gemini 順でキー自動判定）
GEMINI_API_KEY=... intent-audit --repo /path/to/repo main...HEAD --runner api --provider gemini
```

## 主なオプション

全一覧は `--help` を参照してください。

| オプション | 内容 |
| :--- | :--- |
| `[range]` | `<base>..<head>` または `<base>...<head>`（既定: `HEAD~1..HEAD`） |
| `--repo <dir>` | 対象 Git リポジトリ（既定: カレントディレクトリ） |
| `--gh-pr <number>` | `gh` から PR タイトル・本文・比較範囲を自動取得 |
| `--resolve-issues` | 元コミットが参照する GitHub Issue / PR の背景を自動取得（既定: オフ） |
| `--claim <text>` | 開発者の自己申告を手動で補記 |
| `--pr-title` / `--pr-body` | PR タイトル・本文を手動指定（`--gh-pr` より優先） |
| `--runner <name>` | `claude`（既定） / `codex` / `api` / `json` / `prompt` |
| `--model <name>` | 使用モデルの上書き |
| `--provider <name>` | `--runner api` 時のプロバイダ指定（`anthropic` / `openai` / `gemini`） |
| `--rules <file>` | プロジェクト固有の判断基準ファイル（未指定時は比較元コミットの `.intent-audit.md` を参照） |
| `--max-json-bytes <n>` | 決定論 JSON の切り詰め目標バイト数（省略が多い場合に拡大。必須情報だけで超える場合は `budget_exceeded` を記録） |
| `--out <file>` | 結果をファイルへ書き出し |

## プロジェクト固有ルールの置き方（任意）

対象リポジトリのルートに `.intent-audit.md` を置いておくと、監査の判断基準として自動参照されます。PR 内での改ざんを防ぐため比較元コミットから読み込み、差分内で `.intent-audit.md` / `AGENTS.md` / `CLAUDE.md` が変更された場合は決定論メモで警告します。

## テスト

```bash
npm test
```

## ライセンス

[Apache-2.0](LICENSE)
