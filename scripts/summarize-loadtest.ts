import { text } from 'node:stream/consumers';

/** 負荷テストの結果（1行に1回分のJSON）を標準入力から読み、条件ごとの中央値を表にする。 */
type Counts = Record<string, number>;
type Times = { med: number; 'p(95)': number; 'p(99)': number; max: number } | null;
type Result = {
  pattern: 'spread' | 'popular';
  connections: number;
  holdsPerSecond: number;
  holds: Counts;
  payments: Counts;
  holdMs: Times;
  answerMs: Times;
  paymentMs: Times;
};

const PATTERN_NAMES = { spread: '分散', popular: '集中' };

const results = (await text(process.stdin))
  .trim()
  .split('\n')
  .map((line): Result => JSON.parse(line));

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 混雑で断った分を除いた申し込みのうち、keyの結果になった割合（%）。 */
function rate(counts: Counts, key: string): number {
  const answered = Object.values(counts).reduce((sum, n) => sum + n, 0) - counts.busy!;
  return answered === 0 ? 0 : (counts[key]! / answered) * 100;
}

const conditions = Map.groupBy(results, (r) => `${r.pattern} ${r.connections}`);
console.table(
  [...conditions.values()].map((runs) => {
    const of = (pick: (run: Result) => number) => Math.round(median(runs.map(pick)) * 10) / 10;
    return {
      席: PATTERN_NAMES[runs[0]!.pattern],
      同時接続: runs[0]!.connections,
      '申し込み/秒': of((r) => r.holdsPerSecond),
      '1回の応答p95(ms)': of((r) => r.holdMs?.['p(95)'] ?? 0),
      'やり直しを含むp95(ms)': of((r) => r.answerMs?.['p(95)'] ?? 0),
      '支払いp95(ms)': of((r) => r.paymentMs?.['p(95)'] ?? 0),
      取れた数: of((r) => r.holds.held!),
      '売り切れ(%)': of((r) => rate(r.holds, 'sold_out')),
      '枚数制限(%)': of((r) => rate(r.holds, 'limit_exceeded')),
      '混雑で拒否(件)': of((r) => r.holds.busy!),
      '支払いを拒否(件)': of((r) => r.payments.busy!),
      '想定外(件)': of((r) => r.holds.unexpected! + r.payments.unexpected!),
    };
  }),
);
