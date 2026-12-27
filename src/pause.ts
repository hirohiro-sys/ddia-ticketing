/**
 * テスト用の停止点。環境変数PAUSE_ATで選んだ場所に来ると、強制終了されるまでそこで待つ。
 * 自分で終了すると後片付けの処理が走ることがあるので、待つだけにして外から止める。
 */
export type PausePoint =
  /** 送信プロセスが、Kafkaへの送信後、送信済みにする前 */
  | 'after-send'
  /** ビュー更新プロセスが、DBへの保存後、読み取り位置を進める前 */
  | 'after-apply';

export async function pauseIfRequested(point: PausePoint): Promise<void> {
  if (process.env.PAUSE_AT !== point) return;
  console.log(`停止点 ${point} で待っています`);
  await new Promise(() => {});
}
