# LUNA NOTE 開発引き継ぎ

## 現在地

- 対象リポジトリ: `kfbs/chat-app-5.6luna-note`
- 要件定義書: `/workspace/attachments/44db0ad2-a053-45b5-aa0f-342dd67c288b/要件定義書.md`
- ブランチ: `work`
- 最新の実装コミット: `ff31a17 Audit registration requests`
- レビュー提出先: `https://github.com/kfbs/chat-app-5.6luna-note-public`
- 公開済みレビュータグ: `v0.1.15`（公開リポジトリの`main`と同一コミット）
- ユーザーの指示により、公開リポジトリの`main`とレビュー用タグをpush済み。以後のレビュー対象更新は、新しいタグを付けて公開リポジトリへ反映する。
- 旧環境の未push 77コミット（`43cd9ab`を含む）は新環境へ移行できなかったため、`243b6ef`を基点に要件定義書から実装を再構築した。
- 自動開発タイマー「LUNA NOTE 開発継続」はこのスレッドで継続中。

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

- パスワードをNode.js `scrypt`でハッシュ化し、セッションに有効期限を設定。
- 状態ファイルを一時ファイル経由で置換し、ファイル権限を`0600`に設定。
- 添付ファイルのサイズ上限、チャンネル参加者の認可、ダウンロード時の通常ファイル検証を実装。
- Docker実行ユーザー、healthcheck、read-only filesystem、capability drop、no-new-privilegesを設定。

## 検証状況（2026-12-31）

- `npm test`: 44件成功。
- `npm run verify`: 成功（テスト、Node構文、差分、Docker静的検査、Compose設定を含む）。
- `npm run verify:docker`: 昇格権限で実行し、Docker build、コンテナ起動、healthcheck、HTTP health endpointに成功。
- `npm run security:audit`: production依存関係について`found 0 vulnerabilities`を確認（昇格権限で実行）。
- ブラウザによる過去の動作確認結果は、実行環境の再現性を別途確認する必要がある。
- ユーザー承認なしに未使用イメージ、永続ボリューム、Git履歴を削除しない。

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

1. 本番配置時に`ADMIN_PASSWORD`を安全な値へ変更し、永続データ領域を設定する。
2. 必要に応じてバックアップ・保持期間など運用面を決める。ただし要件外の認証方式やHTTPS必須化は追加しない。

## 削除候補の調査結果

- `/workspace` は約4.1MB、プロジェクトは約3.9MBで、大容量の生成物は見つからなかった。
- `/tmp` は約620KB、`/workspace/.cache` は約192KBで、削除しても32GBの逼迫は解消しない。
- `/tmp/node-compile-cache`（約440KB）の削除を試みたが、権限拒否で削除できなかった。
- `/opt/codex`（約4GB）や`/opt/slicer`（約1.7GB）はシステム領域のため削除しない。
- 旧環境ではDockerデーモンが停止しており、Dockerの実データ領域は通常のDocker pruneで操作できなかった。
- Git履歴、アプリデータ、Dockerイメージ、システム領域の削除は行っていない。

## 再開時の確認

`git status --short --branch`、`df -h /`、`docker info`、`npm test`を確認し、未完了の検証だけを進める。要件定義からの逸脱を伴う回避策は採用しない。公開リポジトリへ反映する場合は、利用者が指定したレビュー用タグを付ける。
