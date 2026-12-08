# intent-audit

Git の差分と `git blame`（元コミットの意図・Issue 参照）を決定論的に抽出し、**「開発者や AI の自己申告」と「実際の変更・削除・契約変化」のズレ**だけを監査する CLI です（Node.js 20+・外部依存ゼロ）。

コードスタイルやリファクタ提案は行わず、意思決定の確認が必要な変化・死角・確認質問（最大3問）だけを返します。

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

`codex` CLI を使う場合は `--runner codex` を付けます。

> [!NOTE]
> `claude` / `codex` / `api` ランナーを実行すると、差分の抜粋・コミット本文・PR 情報・ルール・リポジトリパスを含む監査用プロンプトが、選択した LLM サービスへ渡ります。送信前に内容を確認したい場合は、LLM を呼ばない `--runner prompt`（または `--runner json`）を使ってください。

## 出力例

このリポジトリ自身のコミットを監査した実際の出力です。

```bash
npx github:deltana-jp/intent-audit bfaf425..bea761b --claim "プロンプト簡潔化と --gh-pr 追加"
```

---

### 🚨 意思決定・意図の確認が必要な変化
**申告どおりの変化**
- `src/prompt.mjs`: 30秒・25〜40行の目安、「特になし」の1行終了、定型文の抑制が入り、簡潔化の申告と一致します。
- `bin/intent-audit.mjs`、`src/git.mjs`: `--gh-pr` が追加され、PR のタイトル・本文・範囲を取得します。明示した範囲や `--pr-title` / `--pr-body` は優先されます。

**申告にない変化・見落としやすい点**

以下の変更前の行は、いずれも `bfaf425`「feat: implement intent-audit v0.1 CLI with deterministic diff/blame extraction」に由来します。

- **既存テスト変更の検出条件が狭まった**（`src/extract.mjs` `@@ -291`）
  - 変更前は、既存テストに差分があれば `tests_deleted_or_modified` に入りました。
  - 変更後は、削除、テスト以外への移動、バイナリ、行削除あり、無効化パターンの追加に限られます。追記だけの変更と純粋なリネームは載りません。
  - コミット件名は "strict test-disable check" ですが、全体としては検出の緩和です。早期 `return` の追記など、正規表現にない無効化は漏れます。
- **根拠不足と当時の意図を明示する義務がなくなった**（`src/prompt.mjs` `@@ -5`、`@@ -14`）
  - 「JSON からは断定不可」の明記と、`original_commits` から読み取れる当時の意図の明記が、どちらも削除されました。
  - 残るのは推測の禁止と、SHA・要約の1行だけです。文量だけでなく、監査出力の約束も変わっています。
- **`rules_modified` の意味が広がった**（`src/extract.mjs` `@@ -261`）
  - 変更前の対象は `.intent-audit.md` だけでした。変更後は、任意の階層の `AGENTS.md` / `CLAUDE.md` と、明示指定したルールファイルも含みます。
  - コミット件名には "rule detection" とありますが、claim にはありません。
- **重要文書にも blame が付くようになった**（`src/extract.mjs` `@@ -294`）
  - README、SPEC、privacy 系などで行削除がある場合、`other_files` の hunk に `original_commits` が加わります。
  - 件名の "doc blame" に当たりますが、これも claim にはありません。

### ⚠️ テスト・確認の死角
- `tests/cli.test.mjs` では「JSON からは断定不可」を確認する assertion が削除されました。この約束の消失は、テストでは検知できません。
- `tests/extract.test.mjs` の追加分は、追記のみ、空テストの削除、純粋なリネームを扱います。一方、`@Ignore`、`@Disabled`、`.skip(`、`xit` などの追記を検出するケースは、今回のテスト差分にありません。

### 💬 確認質問
1. 追記だけの既存テスト変更と純粋なリネームを `tests_deleted_or_modified` から外したのは、意図した仕様変更ですか。正規表現にない無効化の追記が漏れることも許容していますか。
2. 「JSON からは断定不可」と「当時の意図」の明記をやめたのは、簡潔化のために監査の約束を変える判断ですか。根拠が不足する指摘は、今後どう表現させる想定ですか。
3. `@Ignore` や `.skip(` を追記しただけの差分が検出されることは、どのテストで確認していますか。なければ追加する予定はありますか。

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
