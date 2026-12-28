# LUNA NOTE

院内ネットワーク向けの連絡用チャットWebアプリです。HTTPで動作し、ID・パスワード認証、管理者承認、1対1・複数人チャンネル、履歴、バイナリファイル共有に対応します。

## 起動

```sh
ADMIN_PASSWORD='安全な初期パスワード' docker compose up --build
```

ブラウザで `http://localhost:3000` を開きます。初期管理者IDは `admin` です。管理者IDや表示名を変える場合は `ADMIN_ID`、`ADMIN_DISPLAY_NAME` を指定してください。

永続化データはDocker volumeの `luna-note-data` に保存されます。サーバーコンテナのルートファイルシステムは読み取り専用です。

## 開発

```sh
npm test
npm start
```

添付ファイルは最大20MB、メッセージは最大5000文字です。Docker build前に `df -h /` と `docker system df` で空き容量を確認してください。
