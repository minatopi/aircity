# AIRCITY

巨大な尖塔のある中央広場から、透明な管を通って浮遊ドームへ移動する 3D 仮想都市です。WASD とマウスで探索し、Space でジャンプ、Shift でダッシュ、E でドーム設定を開きます。中央広場の北口（X 0 / Z −66）から自分のドームへ移動できます。招待リンクを開いた参加者は入場すると招待先への管に乗ります。

公開するフロントエンドは `public/index.html` の1ファイルです。JavaScript、CSS、Three.js を内蔵しています。Cloudflare Workers が HTML と API を配信し、D1 がアカウント、設定、オブジェクト、招待、画像 URL を保存します。WebRTC の接続情報は Durable Objects が中継します。背景透過 PNG の実体は ImgBB に保存します。画像 URL を知っている人は画像を閲覧できます。

## Cloudflare に公開する

PowerShell から次のコマンドを実行します。

```powershell
npm install
npx wrangler login
npx wrangler d1 create aircity
```

作成時に表示される ID を `wrangler.jsonc` の `database_id` に設定してから、次を実行します。

```powershell
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put IMGBB_API_KEY
npm run deploy
```

参加者には Worker の公開 URL を共有します。ルームを分ける場合は URL に `?room=example` を付けます。必要に応じて TURN リレーの `TURN_URL`、`TURN_USERNAME`、`TURN_CREDENTIAL` を Worker のシークレットに設定できます。

## ローカルで確認する

```powershell
npm install
npx wrangler d1 migrations apply DB --local
npm run dev
```

画像アップロードも試す場合は `.dev.vars` に `IMGBB_API_KEY=...` を設定します。ローカル開発中に使う D1 と Durable Objects は Wrangler のエミュレーションです。画像アップロードは実際の ImgBB を使用します。
