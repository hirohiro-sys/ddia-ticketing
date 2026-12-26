# ddia-ticketing

『データ指向アプリケーションデザイン 第2版』の内容をもとに作る、ライブチケット販売システムです。

次の2つを、同時に申し込みが来ても守ります。

- **R1:** 1つの席を、同時に2人以上へ割り当てない
- **R2:** 1人が1公演で持てる席は4枚まで

## 起動

Docker Composeが必要です。

```sh
docker compose up -d --build --wait
docker compose exec api npm run db:reset   # 表を作り直し、初期データを入れる（既存のデータは消える）
```

初期データは、1公演（ID 1）と100席（席番号1〜100）です。

```sh
curl -X POST http://localhost:3000/purchases \
  -H 'content-type: application/json' \
  -d '{"eventId": 1, "buyerId": "alice", "seatNumbers": [1, 2]}'
```

| 応答 | 意味 |
|---|---|
| 201 | 購入できた |
| 400 | 申し込みの形式が正しくない（5席以上、席の重複を含む） |
| 404 | 公演がない |
| 409 `limit_exceeded` | 購入済みの席と合わせて4枚を超える |
| 409 `seat_unavailable` | 取れない席が含まれている。ほかの席も取らない |

## テストと実験

```sh
docker compose exec api npm test
docker compose exec api npm run experiment   # 下の表の数字を測る
```

どちらもテスト用のデータベース（`ticketing_test`）を使い、毎回初期状態に戻します。起動中のAPIのデータには影響しません。

## 対策前後の結果

APIのDB接続数は10本に固定し、それぞれ10回測りました。

| 購入処理 | 200人が同じ1席に申し込む（正しくは1人） | 1人が別々の10席に申し込む（正しくは4席） |
|---|---|---|
| [対策なし](src/purchase/unprotected.ts) | 6〜10人が成功 | 毎回10席 |
| [二重販売の対策だけ](src/purchase/double-sale-protected.ts) | 毎回1人 | 毎回10席 |
| [両方の対策あり](src/purchase/protected.ts) | 毎回1人 | 毎回4席 |

APIが使うのは「両方の対策あり」です。ほかの2つは比較用で、テストと実験だけが使います。

予想との違いと設計の理由は[docs/log.md](docs/log.md)にあります。
