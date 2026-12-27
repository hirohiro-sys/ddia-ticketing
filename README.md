# ddia-ticketing

『データ指向アプリケーションデザイン 第2版』の内容をもとに作る、ライブチケット販売システムです。

次の5つを守ります。

- **R1:** 1つの席を、同時に2人以上へ割り当てない
- **R2:** 1人が1公演で持てる席は4枚まで
- **R3:** 同じ申し込みや決済通知が何度届いても、結果は1回分になる
- **R4:** 支払われなかった仮押さえの席は、再び購入できるようになる
- **R5:** 空席数と売上のビューは、最終的に注文データと一致する

## 起動

Docker Composeが必要です。

```sh
docker compose up -d --build --wait
docker compose exec api npm run db:reset   # 表を作り直し、初期データを入れる（既存のデータとKafkaのイベントは消える）
```

初期データは、1公演（ID 1）と100席（席番号1〜100）です。表を作るまでの間、解放プロセス（`releaser`）と送信プロセス（`publisher`）のログには失敗と出ますが、作った後は自動で動き始めます。

## 購入の流れ

| 仮押さえからの時間 | 起きること |
|---|---|
| 0分 | 席を仮押さえする |
| 10分 | 支払いの期限。これより後に完了した支払いは返金扱いになる |
| 15分 | 席を空ける時刻。支払われていない席は、ほかの人が取れるようになる |

期限から5分の猶予を置くのは、期限内に支払った人の決済通知が遅れて届くことがあるためです。長さは環境変数で変えられます。

| 環境変数 | 初期値 | 意味 |
|---|---|---|
| `PAYMENT_SECONDS` | 600 | 仮押さえから支払いの期限まで（秒） |
| `GRACE_SECONDS` | 300 | 支払いの期限から席を空けるまで（秒） |
| `RELEASE_INTERVAL_SECONDS` | 5 | 解放プロセスが動く間隔（秒） |
| `PUBLISH_INTERVAL_SECONDS` | 1 | 送信プロセスが動く間隔（秒） |

### 1. 仮押さえ

```sh
curl -X POST http://localhost:3000/holds \
  -H 'content-type: application/json' \
  -d '{"requestKey": "alice-1", "eventId": 1, "buyerId": "alice", "seatNumbers": [1, 2]}'
```

`requestKey`は、申し込みごとに一意のキーです。送り直すときは同じキーを使います。

| 応答 | 意味 |
|---|---|
| 201 | 仮押さえできた |
| 200 | 同じ申し込みを処理済み。最初の注文を返す |
| 400 | 申し込みの形式が正しくない（5席以上、席の重複を含む） |
| 404 | 公演がない |
| 409 `limit_exceeded` | 仮押さえ中と購入済みの席を合わせて4枚を超える |
| 409 `seat_unavailable` | 取れない席が含まれている。ほかの席も取らない |
| 409 `request_key_reused` | 同じキーで、中身の違う申し込みが届いた |

409の`limit_exceeded`と`seat_unavailable`は記録しないので、同じキーでもう一度試せます。

### 2. 決済通知

実際の決済会社とはつながず、通知を受け取るAPIだけがあります。返金は注文の状態として記録するだけです。

```sh
curl -X POST http://localhost:3000/payment-notifications \
  -H 'content-type: application/json' \
  -d "{\"notificationId\": \"payment-1\", \"orderId\": \"1\", \"paidAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"
```

| 応答 | 意味 |
|---|---|
| 200 `confirmed` | 購入が確定した |
| 200 `refunded` | 返金扱いになった |
| 400 | 通知の形式が正しくない |
| 404 | 注文がない |
| 409 `notification_id_reused` | 同じ通知IDで、中身の違う通知が届いた |

購入者の認証と、決済通知の送り主の確認は対象外です。

## 空席数と売上のビュー

公演ごとの空席数（`available_seat_counts`）と売上（`sales_totals`）を、注文データとは別の表に集計しておきます。

```mermaid
flowchart LR
  A[API・解放プロセス] -->|席・注文の変更とイベントを<br>同じトランザクションで保存| B[(outbox)]
  B -->|未送信のイベントを読む| C[送信プロセス<br>publisher]
  C --> D[[Kafka<br>seat-changes]]
  D --> E[ビュー更新プロセス<br>view-updater]
  E -->|処理済みの記録とビューの更新を<br>同じトランザクションで保存| F[(空席数・売上ビュー)]
```

イベントには、変化した内容だけを書きます。順番は公演ごとに守り、保存期間は無期限です。

| イベント | 意味 | ビューの変化 |
|---|---|---|
| `seats_registered` | 公演の席を登録した | 空席数を増やす |
| `seats_taken` | 席が埋まった | 空席数を減らす |
| `seats_released` | 席が空いた | 空席数を増やす |
| `order_confirmed` | 購入が確定した | 売上を増やす |

### 「空席」の定義

猶予が終わった席は、解放プロセスが空席に戻す前でも、ほかの人が取れます。この間の数え方は、使う場所で違います。

| 使う場所 | 猶予が終わり、まだ解放されていない席 |
|---|---|
| 空席表示（選べる席の一覧。未実装） | 空席に数える |
| 空席数ビュー、照合SQL | 空席に数えない |

解放プロセスが動いていれば、違いは通常5秒ほどでなくなります。

### 照合

```sh
docker compose exec api npm run db:reconcile
```

ビューの数字を、[照合SQL](db/reconcile.sql)で席と注文から数え直した数字と比べます。イベントが届くまでの間は、一致しないことがあります。

## テストと実験

```sh
docker compose exec api npm test
docker compose exec api npm run experiment        # 下のR1とR2の数字を測る
docker compose exec api npm run experiment:day2   # 下のR3とR4の数字を測る
docker compose exec api npm run experiment:day3   # 下のR5の数字を測る
```

どれもテスト用のデータベース（`ticketing_test`）を使い、毎回初期状態に戻します。Kafkaには専用のトピックを作り、終わったら消します。起動中のAPIのデータには影響しません。

## 対策前後の結果

APIのDB接続数は10本に固定しています。

### R1、R2: 二重販売と枚数制限破り（それぞれ10回）

| 仮押さえ処理 | 200人が同じ1席に申し込む（正しくは1人） | 1人が別々の10席に申し込む（正しくは4席） |
|---|---|---|
| [対策なし](src/hold/unprotected.ts) | 6〜10人が成功 | 毎回10席 |
| [二重販売の対策だけ](src/hold/double-sale-protected.ts) | 毎回1人 | 毎回10席 |
| [両方の対策あり](src/hold/protected.ts) | 毎回1人 | 毎回4席 |

### R3: 同じ申し込みを10件同時に送る（10回）

| 仮押さえ処理 | 注文 | 応答 |
|---|---|---|
| [要求キーなし](src/hold/without-request-key.ts) | 毎回1件 | 成功1件、`seat_unavailable`が9件 |
| [要求キーあり](src/hold/protected.ts) | 毎回1件 | 10件とも同じ注文 |

### R4: 席を空ける時刻に、決済通知と解放が重なる（1,000回）

| 処理 | 注文は確定、席は購入済み | 注文は返金、席は空席 | **注文は確定、席は空席** |
|---|---|---|---|
| 対策なし（[決済](src/payment/unprotected.ts)、[解放](src/release/unprotected.ts)） | 713回 | 3回 | **284回** |
| 対策あり（[決済](src/payment/protected.ts)、[解放](src/release/release.ts)） | 1,000回 | 0回 | 0回 |

### R5: 空席数と売上のビュー

仮押さえを続けるプロセスを途中で強制終了し、届いたイベントをすべて反映した後に比べた結果です（それぞれ30回）。

| イベントの送り方 | ビューが注文データとずれた回数 |
|---|---|
| [DBに保存した後、Kafkaへ直接送る](scripts/hold-until-killed.ts) | **13回**（どれも1席） |
| [outboxに保存し、後から送る](src/outbox/publish.ts) | 0回 |

8,000円の購入確定イベントが2回届いた後の売上です。

| 反映処理 | 売上ビュー | 実際の売上 |
|---|---|---|
| [重複対策なし](src/view/without-dedup.ts) | **16,000円** | 8,000円 |
| [重複対策あり](src/view/apply.ts) | 8,000円 | 8,000円 |

APIと各プロセスが使うのは「対策あり」の処理だけです。ほかは比較用で、テストと実験だけが使います。

予想との違いと設計の理由は[docs/log.md](docs/log.md)にあります。
