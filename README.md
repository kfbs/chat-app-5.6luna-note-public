# LUNA NOTE

院内ネットワーク向けの連絡用チャットWebアプリです。HTTPで動作し、ID・パスワード認証、管理者承認、1対1・複数人チャンネル、履歴、バイナリファイル共有に対応します。

## 起動

```sh
ADMIN_PASSWORD='安全な初期パスワード' docker compose up --build
```

`ADMIN_PASSWORD` は必須です。本番起動では12文字未満のパスワードと既定の管理者パスワードを使用できません。ブラウザで `http://localhost:3001` を開きます。初期管理者IDは `admin` です。管理者IDや表示名を変える場合は `ADMIN_ID`、`ADMIN_DISPLAY_NAME` を指定してください。

Dockerのホスト側待受アドレスは`LUNA_NOTE_BIND_ADDRESS`で指定できます。スマートフォンなど同一ネットワークの端末から確認する既定値は`0.0.0.0`です。同一PCからだけアクセスさせる場合は、PowerShellで`$env:LUNA_NOTE_BIND_ADDRESS='127.0.0.1'; $env:ADMIN_PASSWORD='安全な初期パスワード'; docker compose up --build`のように指定してください。

永続化データはDocker volumeの `luna-note-data` に保存されます。サーバーコンテナのルートファイルシステムは読み取り専用です。

## 開発

```sh
npm test
npm run verify
npm run verify:docker
npm run security:audit
npm start
```

`npm run verify` は、機能テスト、Node.js の構文チェック、差分チェック、Compose 設定検証をまとめて実行します。`npm run verify:docker` はこれに加えて Docker build、コンテナ起動、healthcheck、`http://127.0.0.1:3001/api/health` の HTTP 確認まで実行します。Docker 検証後もコンテナは起動状態のまま残ります。

`npm run security:audit`はnpmレジストリへ接続してproduction依存関係のHigh以上の既知脆弱性を確認します。ネットワーク接続が必要なため、通常の`npm run verify`とは分離しています。

添付ファイルは最大20MB、メッセージは最大5000文字です。Docker build前に `df -h /` と `docker system df` で空き容量を確認してください。
