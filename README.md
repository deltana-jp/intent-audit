# intent-audit

Git の差分と `git blame`（元コミットの意図・Issue 参照）を決定論的に抽出し、**「開発者や AI の自己申告」と「実際の変更・削除・契約変化」のズレ**だけを監査する CLI です（Node.js 20+・外部依存ゼロ）。

コードスタイルやリファクタ提案は行わず、意思決定の確認が必要な変化・死角・確認質問（最大3問）だけを返します。

## 動作要件

- Node.js 20 以上、`git`
- ローカル実行（API キー不要）: `claude` CLI（既定）または `codex` CLI
- GitHub PR / Issue 連携を使う場合: `gh` CLI（認証済み）
- `--runner api` を使う場合: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` のいずれか

## よく使うコマンド

```bash
# 直近1コミットを監査（既定: HEAD~1..HEAD / --runner claude）
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo

# 特定のコミット1本を監査
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo abc1234^..abc1234

# PR や開発ブランチ全体を監査（PR 比較は三点指定 base...head を推奨）
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo main...HEAD

# リリース前監査（前回タグ〜HEAD）に自己申告を添える
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo v1.0.0..HEAD --claim "v1.1.0 リリース"

# GitHub の PR を番号指定で監査（PR タイトル・本文・範囲を自動取得。対象コミットは事前に fetch 済みであること）
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo --gh-pr 35

# 元コミットが参照する過去 Issue / PR の背景まで自動取得して監査
node /path/to/intent-audit/bin/intent-audit.mjs --repo /path/to/repo --gh-pr 35 --resolve-issues
```

毎回パスを書きたくない場合は alias を張ると便利です：

```bash
alias intent-audit='node /path/to/intent-audit/bin/intent-audit.mjs'
```

## ランナーの切り替え

```bash
# Claude CLI（既定・API キー不要・PdM/意思決定目線に強い）
intent-audit --repo /path/to/repo --gh-pr 35 --runner claude

# Codex CLI（API キー不要・高速で技術エッジケースに強い）
intent-audit --repo /path/to/repo --gh-pr 35 --runner codex

# 決定論 JSON のみ出力（LLM 呼び出しなし・開発や中身確認用）
intent-audit --repo /path/to/repo --gh-pr 35 --runner json | jq .

# LLM へ渡すプロンプト全文を出力
intent-audit --repo /path/to/repo --gh-pr 35 --runner prompt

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
