# intent-audit

Git の差分と `git blame`（元コミットの意図・Issue 参照）をもとに、**「開発者や AI の自己申告」と「実際の変更・削除・契約変化」のズレ**だけを監査します。

コードスタイルやリファクタ提案は行わず、判断が必要な点（変化・影響・質問・根拠）と確認できていない点だけを返します。

Agent Skill と CLI の 2 つの形で使えます。

| | Agent Skill | CLI |
| :--- | :--- | :--- |
| 調べ方 | エージェント自身が `git diff` / `git blame` を実行し、差分の外の呼び出し元・既存テスト・副作用まで裏取りする | プログラムが差分・削除・テスト改変・契約変化・blame を決定論的に抽出し、LLM にはその JSON を渡して判定させる |
| 向く場面 | コーディングエージェント上での開発（push や PR の前など） | CI（GitHub Actions など）や、再現性・速度を重視した 1 ショット監査 |
| 時間の目安 | 約 40 秒〜1 分半 | 約 30 秒 |

## 出力例

このリポジトリ自身のコミットを CLI で監査した実際の出力から、1 件を抜粋しています。スキルも同じ形式で返します。

```bash
npx github:deltana-jp/intent-audit bfaf425..bea761b --claim "プロンプト簡潔化と --gh-pr 追加"
```

---

### 判断が必要な点

**2. 根拠不足のときに「断定不可」と明記させる規律と、当時の意図を示す要求を削除した**
- 変化: 説明済みの変更（プロンプト簡潔化）だが、v0.1 の監査基準を変えている。「根拠が足りない場合は『JSON からは断定不可』と明記」と「original_commits から当時の意図を明記」の2つを削除した。さらに「断定できない」という定型文を書かないよう指示している。
- 影響: 根拠の薄い指摘が断定調で出力されやすくなる。元コミットの意図との衝突も、SHA と要約1行だけでは読み取りにくくなる。テストでも `JSON からは断定不可` のアサーションを削除している。
- 質問: 定型文の禁止と、個別の指摘で不確実性を示すことは区別する意図でしたか。不確実な指摘をどう表現させる想定か教えてください。
- 根拠: `src/prompt.mjs` の `@@ -5`、`@@ -14`、`tests/cli.test.mjs` の `@@ -81,3 +88,9`
- bfaf425 で導入された文言を置き換えている。当時の理由を示す本文は JSON にない。

### 確認できていない点
- `--gh-pr` のテストは stub の `gh` だけを使っている。実際の `gh` の出力（`body` が空、フォーク PR で head が手元にない、など）での挙動は未検証。
- 既存テストの改変は大半が追記と期待値の更新だが、プロンプト文言に対するアサーション（上記2）は削除されている。

---

## Agent Skill として使う

[`skills/intent-audit/SKILL.md`](skills/intent-audit/SKILL.md) を、Claude Code や Codex などのコーディングエージェントのスキルとして導入します。

```bash
# skills CLI で導入（Node.js 22.20 以上が必要）
npx skills add deltana-jp/intent-audit
```

外部コマンドを使わずに導入したい場合は、このリポジトリの `skills/intent-audit/` をエージェントのスキルディレクトリ（例: `~/.agents/skills/intent-audit`）へそのまま配置してください。

導入後はエージェントに「intent-audit で監査して」と頼みます。比較範囲・PR 番号・補足説明を添えることもできます。

## CLI として使う

CLI は Node.js 20 以上の標準モジュールだけで書かれています（外部依存ゼロ）。LLM に差分をそのまま渡さず、前段の抽出をコードで決定論的に行うのが特徴です。

- 削除ファイル・テスト改変・契約変化・`git blame`・ルール変更を先に機械的に抽出するため、材料集めを LLM 任せにせず抜け漏れを防げます。
- 同じ比較範囲なら毎回同じ JSON が作られるため、監査の前提を再現・検証できます。`--runner json` で「LLM に何を見せたか」をそのまま確認できます。
- `--runner api` では LLM にファイル探索やコマンド実行をさせず、抽出した JSON だけを読ませるため、CI でも安全に実行できます。時間やサイズ上限（`--max-json-bytes`）も制御できます。

### 手元で試す

ログイン済みの `claude` CLI または `codex` CLI があれば、API キーなしですぐ実行できます。監査したいリポジトリ内で実行してください。

```bash
# 直近1コミットを監査（既定: HEAD~1..HEAD / --runner claude）
npx github:deltana-jp/intent-audit

# PR や開発ブランチ全体を監査（PR 比較は三点指定 base...head を推奨）
npx github:deltana-jp/intent-audit main...HEAD

# GitHub の PR を番号指定で監査（PR タイトル・本文・範囲を自動取得。認証済みの gh CLI が必要。対象コミットは事前に fetch 済みであること）
npx github:deltana-jp/intent-audit --gh-pr <PR番号>
```

`codex` CLI を使う場合は `--runner codex` を付けます。`npx` を使わずに実行したい場合（または npm 12 以降で `EALLOWGIT` エラーが出る場合）は、`git clone` して `node /path/to/intent-audit/bin/intent-audit.mjs` を直接実行するか、`npx --allow-git=all github:deltana-jp/intent-audit` を使ってください。

> [!NOTE]
> `claude` / `codex` / `api` ランナーを実行すると、差分の抜粋（削除ファイルの本文を含む）・コミット本文・PR 情報・ルール・リポジトリパスを含む監査用プロンプトが、選択した LLM サービスへ渡ります。送信前に内容を確認したい場合は、LLM を呼ばない `--runner prompt`（または `--runner json`）を使ってください。

### CI / Direct API で実行する

GitHub Actions など API キーで直接実行する場合は `--runner api` を使います（未指定時は `ANTHROPIC_API_KEY` → `OPENAI_API_KEY` → `GEMINI_API_KEY` の順で自動判定）。

```bash
ANTHROPIC_API_KEY=... npx github:deltana-jp/intent-audit main...HEAD --runner api
```

### 動作要件

- Node.js 20 以上、`git`
- ローカル実行（API キー不要）: `claude` CLI（既定）または `codex` CLI
- GitHub PR / Issue 連携を使う場合: `gh` CLI（認証済み）
- `--runner api` を使う場合: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` のいずれか

### その他の使い方

以降の例は次の alias を設定した前提です。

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

### ランナーの切り替え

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

### 主なオプション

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

## プロジェクト固有ルールの置き方

この設定は任意です。対象リポジトリのルートに `.intent-audit.md` を置いておくと、スキルと CLI のどちらでも監査の判断基準として自動参照されます。PR 内での改ざんを防ぐため比較元コミットから読み込み、差分内で `.intent-audit.md` / `AGENTS.md` / `CLAUDE.md` が変更された場合はそのことを報告します。

## テスト

```bash
npm test
```

## ライセンス

[Apache-2.0](LICENSE)
