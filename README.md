# ddia-ticketing

『データ指向アプリケーションデザイン 第2版』の内容をもとに作る、ライブチケット販売システムです。

次の4つを守ります。

- **R1:** 1つの席を、同時に2人以上へ割り当てない
- **R2:** 1人が1公演で持てる席は4枚まで
- **R3:** 同じ申し込みや決済通知が何度届いても、結果は1回分になる
- **R4:** 支払われなかった仮押さえの席は、再び購入できるようになる

## 起動

Docker Composeが必要です。

```sh
docker compose up -d --build --wait
docker compose exec api npm run db:reset   # 表を作り直し、初期データを入れる（既存のデータは消える）
```

初期データは、1公演（ID 1）と100席（席番号1〜100）です。表を作るまでの間、解放プロセス（`releaser`）のログには「解放に失敗しました」と出ますが、作った後は自動で動き始めます。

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

## テストと実験

```sh
docker compose exec api npm test
docker compose exec api npm run experiment        # 下のR1とR2の数字を測る
docker compose exec api npm run experiment:day2   # 下のR3とR4の数字を測る
```

どれもテスト用のデータベース（`ticketing_test`）を使い、毎回初期状態に戻します。起動中のAPIのデータには影響しません。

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

APIが使うのは「対策あり」の処理だけです。ほかは比較用で、テストと実験だけが使います。

予想との違いと設計の理由は[docs/log.md](docs/log.md)にあります。
