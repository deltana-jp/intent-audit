# intent-audit

Git の差分と `git blame`（元コミットの意図・Issue 参照）を決定論的に抽出し、**「開発者や AI の自己申告」と「実際の変更・削除・契約変化」のズレ**だけを監査する CLI です（Node.js 20+・外部依存ゼロ）。

コードスタイルやリファクタ提案は行わず、判断が必要な点（変化・影響・質問・根拠）と確認できていない点だけを返します。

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

### 判断が必要な点

**1. 既存テスト改変の検出条件が、「strict」という説明に反して狭くなっている**
- **変化（説明に反する変化）**: 以前は、既存テストに変更があれば `tests_deleted_or_modified` に記録していました。今回から、削除、テスト以外への移動、バイナリ、削除行あり、特定の無効化記法の追加のいずれかに限られます。追記だけの変更と単純なリネームは記録されません。
- **影響**: 検出対象の記法は `@Ignore`、`@Disabled`、`.skip(`、`xit(`、`xtest(`、`xdescribe(` だけです。`.only(`、`.todo(`、`{ skip: true }`、早期 `return` などを追記だけで加えた場合、以前は記録された弱体化が漏れます。
- **質問**: 追記だけの変更を記録対象から外したのは、誤検知を減らすための意図的な緩和ですか？ `.only(` や `{ skip: true }` の追加による弱体化を見逃すことは許容しますか？
- **根拠**: `src/extract.mjs` `@@ -291 +308,4 @@`、コミット件名の「strict test-disable check」。元コミット `bfaf425`「feat: implement intent-audit v0.1 CLI with deterministic diff/blame extraction」

**2. プロンプトから、根拠不足と当時の意図を明記する義務がなくなった**
- **変化（未説明の影響が大きい変化）**: 根拠不足なら「JSON からは断定不可」と明記する指示と、`original_commits` から読み取れる当時の意図を明記する指示が削除されました。SHA と要約は、指摘に関係する場合に1行添えるだけです。推測の禁止は残っています。
- **影響**: 説明は「簡潔化」ですが、出力の長さだけでなく監査内容も変わります。「問題なし」と「根拠不足で判断できない」を読み手が区別しにくくなり、過去の意図との衝突も説明されにくくなります。
- **質問**: 「断定不可」の明記と当時の意図の説明は、廃止してよい要件ですか？ 根拠不足で判断できない重要な論点は、今後どこに出力する想定ですか？
- **根拠**: `src/prompt.mjs` `@@ -5 +5 @@`、`@@ -14 +15 @@`。`tests/cli.test.mjs` `@@ -81,3 +88,9 @@` では `/JSON からは断定不可/` の検証も削除。元コミット `bfaf425`（同上）

### 確認できていない点
- **無効化記法の検出**: `@Ignore` や `.skip(` などを追記だけで加え、記録されることを確かめるテストは差分にありません。追加されたのは、通常の追記、空テストの削除、単純なリネームのケースです。
- **既存テストの改変**: `tests/cli.test.mjs` と `tests/extract.test.mjs` の期待値は新仕様に合わせて変更されています。テストが通っても、旧仕様が維持されている証拠にはなりません。
- **実際の GitHub CLI との連携**: `--gh-pr` のテストは `gh` のスタブを使っており、実際の応答や認証エラーの挙動は確認できません。base/head の ID が欠落・不正な場合のテストも差分にありません。
- **プロンプトの効果**: テストは指示文の文言だけを検証しています。実際の出力が25〜40行に収まるか、重要な指摘が減らないかは確認できません。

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

# Direct API（GitHub Actions 等。未指定時は Anthropic → OpenAI → Gemini 順で自動判定。Anthropic 既定: claude-opus-5-5、--model で上書き可）
ANTHROPIC_API_KEY=... intent-audit --repo /path/to/repo main...HEAD --runner api --model claude-sonnet-5-5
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

待ち時間の上限は環境変数で変えられます（ミリ秒。1〜2147483647 の整数。未設定か空なら既定値）。

| 環境変数 | 内容 |
| :--- | :--- |
| `INTENT_AUDIT_TIMEOUT_MS` | LLM の応答（`claude` / `codex` / `api`。既定: 180000。`api` は 300000 まで） |
| `INTENT_AUDIT_GH_TIMEOUT_MS` | `gh` の呼び出し1回（既定: 10000） |

## プロジェクト固有ルールの置き方（任意）

対象リポジトリのルートに `.intent-audit.md` を置いておくと、監査の判断基準として自動参照されます。PR 内での改ざんを防ぐため比較元コミットから読み込み、差分内で `.intent-audit.md` / `AGENTS.md` / `CLAUDE.md` が変更された場合は決定論メモで警告します。

## Agent Skill として使う

Claude Code や Codex などのコーディングエージェント上で使う場合は、CLI を使わずエージェント自身に `git diff` / `git blame` と周辺コード確認を行わせる Agent Skill（[`skills/intent-audit/SKILL.md`](skills/intent-audit/SKILL.md)）もこのリポジトリに収録しています。

```bash
# skills CLI で導入（Node.js 22.20 以上が必要）
npx skills add deltana-jp/intent-audit
```

外部コマンドを使わずに導入したい場合は、このリポジトリの `skills/intent-audit/` をエージェントのスキルディレクトリ（例: `~/.agents/skills/intent-audit`）へそのまま配置してください。

- **CLI**: CI（GitHub Actions）や 1 ショットで手早く確認したいとき（約 30 秒・差分の内側を高速監査）
- **Agent Skill**: 手元の実装・PR 作成前に、差分の外の呼び出し元・既存テスト・副作用まで深く裏取りしたいとき（約 40 秒〜1 分半）

## テスト

```bash
npm test
```

## ライセンス

[Apache-2.0](LICENSE)
