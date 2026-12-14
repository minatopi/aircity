# AIRCITY

中央の尖塔を囲む円形デッキから、透明な管で浮遊ドームへ移動する3D仮想都市です。WASD とマウスで探索し、Space でジャンプ、Shift でダッシュ、E でドーム設定を開きます。

## Cloudflare API を公開する

Cloudflare Worker はアカウント、ドーム、アバターと WebRTC の API を提供します。D1 にアカウントと設定を保存し、アバターの画像は ImgBB に保存します。公開フロントエンドは GitHub Pages から配信します。

```powershell
npm install
npx wrangler login
```

既存の D1 は `wrangler.jsonc` に設定済みです。別の Cloudflare アカウントを使う場合は、そのアカウントで D1 を作成して `database_id` を差し替えてください。既定では `https://minatopi.github.io` が API に接続できます。GitHub Pages のカスタムドメインを使う場合は `FRONTEND_ORIGINS` にそのオリジンを指定してください。

```powershell
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put IMGBB_API_KEY
npm run deploy
```

## GitHub Pages に公開する

1. デプロイ時に出力された Worker URL を、ルートの `index.html` の `<meta name="aircity-api" content="">` に設定します。URL は `https://<worker>.<subdomain>.workers.dev` の形式です。
2. GitHub の **Settings → Pages** で **Deploy from a branch** を選び、`main` の `/ (root)` を公開元にします。
3. Pages の公開 URL で「新規登録」または「ログイン」を選びます。入場にはログインが必要です。新規登録ではユーザー名は1〜30文字、パスワードは5文字以上にしてください。`aircity-api` が空の場合は、その画面の「サーバー接続先」からブラウザごとに Worker URL を設定できます。

中央広場の北口（X 0 / Z −66）から個人ドームに移動できます。招待リンクを開いた参加者は、入場すると招待先へ向かう管に乗ります。WebRTC のルームを分けたい場合は URL に `?room=example` を付けます。

## ローカルで試す

Worker を `npm run dev` で起動し、別のサーバーから `index.html` を配信します。例えば `npx serve . -l 3000` で配信する場合は、`FRONTEND_ORIGINS` に `http://localhost:3000` を追加し、「サーバー接続先」に Worker のローカル URL を設定します。最初に `npx wrangler d1 migrations apply DB --local` を実行してください。

画像アップロードも試す場合は `.dev.vars` に `IMGBB_API_KEY` を設定します。画像 URL を知っている人は画像を閲覧できます。


## アカウントとアバター

登録時に3Dの初期アバターが生成されます。「アバター」タブで「画像を選んで設定」でアバターがすぐに切り替わります。透過画像1枚なら両面に、2枚なら正面と背面に使い、被写体を中央に寄せて384ピクセル四方に整えます。左右反転もできます。正面画像の上で範囲を囲むと、その範囲の膨らみと向きを調整できます。画像アバターの保存には Worker の `IMGBB_API_KEY` が必要です。

「マイドーム」でドーム名や照明色を変更でき、「ドーム一覧」に全ユーザーのドームが表示されます。他のユーザーのドームに入るには招待リンクを使います。

「アカウント」タブでパスワードを確認してから、アカウントと個人ドームを削除できます。ImgBB にアップロードした画像の削除は ImgBB 側で行います。


## 都市内の操作

- マイドームでは 1〜6 またはホイールでアイテムを選びます。Q で道具のページを切り替えられます。選んだアイテムは右クリックで照準の位置に置き、左クリックで壊します。R で回転し、中クリックで照準先と同じ種類を選べます。
- 塔内の昇降機は X 0 / Z −29 にあります。F で上り、G で下ります。展望階にはガラス床があります。
- E で北口の行き先を選びます。招待が必要なドームに向かうと、管内のゲートで停止して中央広場に戻ります。
- T でチャットを開きます。「近く」のメッセージはアバターの吹き出しに表示されます。「グループ」では同じグループ名で参加した人に、現在地に関わらず届きます。「マイクを入れる」でルーム内の音声通話を始められます。参加者の一覧は右上に表示されます。移動、チャット、アバター画像は WebRTC データチャネルを使い、音声は WebRTC の音声トラックで送ります。画像アップロードに失敗した場合も、そのセッション中はアバターを使用できます。
