# LUNA NOTE 開発引き継ぎ

## 現在地

- 対象リポジトリ: `kfbs/chat-app-5.6luna-note`
- 要件定義書: `/workspace/attachments/44db0ad2-a053-45b5-aa0f-342dd67c288b/要件定義書.md`
- ブランチ: `main`
- 最新ローカルコミット: `86b9c0c Fix admin dialog action buttons`
- 旧環境の未push 77コミット（`43cd9ab`を含む）は新環境へ移行できなかったため、`243b6ef`を基点に要件定義書から実装を再構築した。
- 自動開発タイマー「開発を続ける」は停止済み（Automation ID: `Automation_2716f1c8fd048191a3c02e0555319e6a`）。

## 要件遵守

本アプリは院内ネットワークで病院職員がスマートフォンブラウザから使う院内チャットである。Docker実行、ID/パスワード認証、登録申請と管理者承認、ログイン/ログアウト、管理者管理画面、1対1・複数人チャンネル、履歴、任意バイナリのアップロード・共有・ダウンロードを要件とする。

要件定義書は通信プロトコルとしてHTTPを明記し、HTTPS設定は必須としていない。実装自由とされている部分（リアルタイム更新方式、表示名、パスワード長、ファイルサイズ等）を除き、要件から逸脱しない。MFA、SSO、E2EE、HTTPS必須化など、要件にない仕様は追加しない。

## 再構築済みの実装

- Node.js標準HTTPサーバー、JSON永続化、スマートフォン向け静的UIを実装。
- ID/パスワード認証、登録申請、管理者承認・却下、ログアウトを実装。
- 1対1・複数人チャンネル、メンバー招待、メッセージ履歴を実装。
- 画像・音声を含む任意バイナリのアップロード、共有、ダウンロードを実装（20MB上限）。
- Dockerfile、Compose、healthcheck、read-only root filesystem、capability dropを実装。

## 実装済みの主な hardening

- 永続化状態の型・構造・チャンネルメンバー・監査ログ上限を検証。
- 管理者状態、旧管理者資格情報、孤立セッション、壊れたパスワード記録を安全に処理。
- 添付ファイルのサイズ整合性を検証し、ファイル読み取りでsymlink追跡を防止。
- backup、retention、key rotationのファイル読み取りを強化。
- Docker実行ユーザー、healthcheck、read-only filesystem、capability drop、no-new-privilegesを静的テストで確認。

## 検証状況（2026-12-28）

- `npm test`: 8件成功。
- `node --check`、`git diff --check`、Compose設定検証: 成功。
- Docker build: 成功（`luna-note:rebuild-1`）。
- コンテナ起動、`/api/health`、healthcheck: 成功。
- ブラウザでログイン後の管理者画面表示、チャンネル作成、メッセージ送信: 確認済み。
- 旧環境ではoverlay filesystemが32GB中100%使用、空き容量0GBだった。
- 旧環境ではDockerソケットが存在せず、Dockerデーモンも起動していなかった。
- Docker builder pruneは実行済みだが、回収量は約37.72KBに留まった。ユーザー承認なしに未使用イメージや履歴用イメージを削除しない。

## 新環境

Cloud Environmentに保存済みの新環境:

- 表示名: `chat-app-5.6luna-note`
- config ID: `7a5ad172-815e-46ff-820d-bc607010098c~asenvcfg_6e81bd213de481918cfe350285152b0c`
- repository ID: `github-1512058059`
- ref: `main`
- mount path: `chat-app-5.6luna-note`

新環境をこのスレッドに割り当てた後、まず次を確認する:

```sh
df -h
docker info
git status --short --branch
npm test
```

Dockerが利用可能で空き容量が十分なら、Docker build、コンテナ起動、healthcheck、HTTPでのブラウザ最終確認を進める。Dockerや容量が再び利用できない場合は、その環境状態を記録し、要件変更や無断の広範な削除は行わない。

## 今後の優先順位

1. ブラウザで登録申請から管理者承認までのUIスモークテストを追加する。
2. 必要に応じてバックアップ・保持期間など運用面を追加する。ただし要件外の認証方式やHTTPS必須化は追加しない。

## 削除候補の調査結果

- `/workspace` は約4.1MB、プロジェクトは約3.9MBで、大容量の生成物は見つからなかった。
- `/tmp` は約620KB、`/workspace/.cache` は約192KBで、削除しても32GBの逼迫は解消しない。
- `/tmp/node-compile-cache`（約440KB）の削除を試みたが、権限拒否で削除できなかった。
- `/opt/codex`（約4GB）や`/opt/slicer`（約1.7GB）はシステム領域のため削除しない。
- Dockerデーモンが停止しており、Dockerの実データ領域は通常のDocker pruneで操作できない。
- Git履歴、アプリデータ、Dockerイメージ、システム領域の削除は行っていない。

## 再開時の優先順位

1. 新環境が実際に割り当てられていること、リポジトリがmainの最新状態であることを確認。
2. npm testを再実行。
3. Docker buildとhealthcheckを実行できる場合だけ実行し、結果を記録。
4. 失敗時は原因を切り分け、要件定義からの逸脱を伴う回避策を採用しない。
