# Live Now

ツイキャスの新着ライブを公式プレイヤーで視聴するローカル向けアプリです。HTML・CSS・JavaScript は実行ファイルに内蔵しています。

## 起動

ツイキャス API の Client ID と Client Secret を環境変数に設定してから起動します。

```sh
export TWITCASTING_CLIENT_ID='your-client-id'
export TWITCASTING_CLIENT_SECRET='your-client-secret'
cargo run --locked
```

認証情報をシェル形式の `.env` に保存している場合は、`set -a; source ./.env; set +a` で環境変数に読み込んでから起動してください。

ブラウザで <http://127.0.0.1:3000> を開きます。待受アドレスは `LIVE_NOW_BIND` で変更できます。認証情報が未設定または空の場合、アプリは理由を表示して終了します。

`cargo build --release --locked` で配布用バイナリをビルドできます。`target/release/live-now` を、認証情報を設定した環境で実行してください。

## 視聴

最初のライブは受信後すぐにミュートで自動再生します。進行バーが満タンになると新着一覧の先頭に切り替えます。初期設定は30秒で、10・30・60・180秒から選択できます。自動切替の停止・再開や「最新ライブへ」での手動切替もできます。同じライブIDではプレイヤーを再読み込みしません。

新着ライブは一覧をスクロールして確認でき、項目を押すとその配信者の埋め込みプレイヤーを開きます。「気になる」または一覧の星を押すと、配信が「気になる」一覧に追加されます。保存先はブラウザの localStorage です。

自動再生がブロックされた場合はプレイヤー内の再生ボタンを押してください。配信終了や埋め込み制限などで再生できない場合は「ツイキャスで開く」を利用できます。画面の接続表示はブラウザとアプリ間の更新接続を表します。

## 受信と配信

- ツイキャスの `wss://realtime.twitcasting.tv/lives` に Basic 認証で接続します。失敗・切断時は1秒から最大60秒まで待機時間を倍増させ、安定した接続が続いた後は1秒に戻します。
- 接続時の `hello` と `movies` を区別し、公開ライブを受信バッチごとに `created` の降順で一覧の先頭に追加します。配信IDの重複を除き、直近100件を `tokio::sync::watch` でメモリに保持します。プロセスを再起動すると新着一覧は空になります。
- `GET /api/latest` は最新ライブの JSON を返します。未受信時は `null` です。
- `GET /api/events` は接続直後と更新時に、最新1件を SSE の `latest` イベント、一覧全体を `history` イベントで返します。ブラウザは切断時に再接続します。
- `GET /healthz` は HTTP サーバーの生存確認用です。
- 公式埋め込みプレイヤーのライブ用 URL `/{screen_id}/embeddedplayer/live` に `auto_play=true&default_mute=true` を指定しています。これは配信者の現在のライブを表示する URL です。同じ配信者が次の枠を開始するなど、受信と再生の間に枠が変わると表示内容が変わる場合があります。

[ツイキャス Realtime API](https://apiv2-doc.twitcasting.tv/#lives) · [ツイキャス公式の埋め込み案内](https://twitcasting.tv/twitcastinglive/communityshow/6557098)

## 検証

```sh
cargo fmt --all
cargo check --all-targets
cargo clippy --all-targets --all-features -- -D warnings
cargo test
```

テストは外部APIに接続せず、`tests/fixtures/live_events.anonymized.jsonl` を使用します。実際の受信データから、挨拶、バッチ構造、使用するフィールドを残し、配信者・配信ID・タイトル・時刻などを架空の値に置き換えています。元の `tests/fixtures/live_events.jsonl` は Git の除外対象です。
