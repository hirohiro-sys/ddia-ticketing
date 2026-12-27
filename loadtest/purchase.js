// 購入者1万人が、席の申し込みから支払いまでを行う負荷テスト。
// 起動方法と条件は scripts/experiment-day6.sh を参照。
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://api:3000';
const CONNECTIONS = Number(__ENV.CONNECTIONS || 50);
const BUYERS = Number(__ENV.BUYERS || 10000);
const EVENT_ID = 2;
// 申し込みは隣り合う2席。1万席を5,000組に分け、分散なら全体から、集中なら前方の50組（100席）から選ぶ
const PAIRS = { spread: 5000, popular: 50 }[__ENV.PATTERN || 'spread'];

export const options = {
  scenarios: {
    purchase: {
      executor: 'shared-iterations',
      vus: CONNECTIONS,
      iterations: BUYERS,
      maxDuration: '10m',
    },
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
};

const HOLD_RESULTS = ['held', 'sold_out', 'limit_exceeded', 'busy', 'unexpected'];
const PAYMENT_RESULTS = ['confirmed', 'busy', 'unexpected'];
const holdCounts = Object.fromEntries(HOLD_RESULTS.map((r) => [r, new Counter(`hold_${r}`)]));
const paymentCounts = Object.fromEntries(
  PAYMENT_RESULTS.map((r) => [r, new Counter(`payment_${r}`)]),
);
const answerDuration = new Trend('answer_duration', true);
const holdDuration = new Trend('hold_duration', true);
const paymentDuration = new Trend('payment_duration', true);

/** 何回測っても同じ人が同じ席を選ぶよう、乱数の代わりに番号から決める。 */
function pickPair(buyer, tab) {
  let x = (buyer * 3 + tab + 1) | 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((x ^ (x >>> 16)) >>> 0) % PAIRS;
}

function post(path, body) {
  const params = { headers: { 'content-type': 'application/json' }, timeout: '60s' };
  return ['POST', `${BASE_URL}${path}`, JSON.stringify(body), params];
}

function errorOf(response) {
  try {
    return response.json('error');
  } catch {
    return undefined;
  }
}

function classifyHold(response) {
  if (response.status === 201) return 'held';
  if (response.status === 503) return 'busy';
  if (response.status === 409) {
    if (errorOf(response) === 'seat_unavailable') return 'sold_out';
    if (errorOf(response) === 'limit_exceeded') return 'limit_exceeded';
  }
  return 'unexpected';
}

function classifyPayment(response) {
  if (response.status === 503) return 'busy';
  return response.status === 200 && response.json('result') === 'confirmed'
    ? 'confirmed'
    : 'unexpected';
}

function reportUnexpected(response) {
  console.error(`想定外の応答: ${response.status} ${response.error} ${response.body}`);
}

/** タブごとに申し込み、混雑で断られたら1秒後に同じ申し込みをやり直す。取れた申し込みの応答を返す。 */
function submitUntilAnswered(buyer, tabs) {
  const started = Date.now();
  const held = [];
  let waiting = tabs;
  while (waiting.length > 0) {
    const responses = http.batch(
      waiting.map((tab) => {
        const pair = pickPair(buyer, tab);
        return post('/holds', {
          requestKey: `buyer-${buyer}-${tab}`,
          eventId: EVENT_ID,
          buyerId: `buyer-${buyer}`,
          seatNumbers: [pair * 2 + 1, pair * 2 + 2],
        });
      }),
    );
    const results = responses.map(classifyHold);
    responses.forEach((response, i) => {
      const result = results[i];
      holdCounts[result].add(1);
      holdDuration.add(response.timings.duration);
      if (result === 'unexpected') reportUnexpected(response);
      if (result !== 'busy') answerDuration.add(Date.now() - started);
      if (result === 'held') held.push(response);
    });
    waiting = waiting.filter((_, i) => results[i] === 'busy');
    if (waiting.length > 0) sleep(1);
  }
  return held;
}

export default function () {
  const buyer = exec.scenario.iterationInTest;
  // 1割の人は、3つのタブから同時に2席ずつ（合わせて6席）申し込む
  const tabs = buyer % 10 === 0 ? [0, 1, 2] : [0];
  for (const hold of submitUntilAnswered(buyer, tabs)) {
    const orderId = hold.json('orderId');
    const payment = http.request(
      ...post('/payment-notifications', {
        notificationId: `payment-${orderId}`,
        orderId,
        paidAt: new Date().toISOString(),
      }),
    );
    const result = classifyPayment(payment);
    paymentCounts[result].add(1);
    paymentDuration.add(payment.timings.duration);
    if (result === 'unexpected') reportUnexpected(payment);
  }
}

/** 結果を1行のJSONで出す。 */
export function handleSummary({ metrics, state }) {
  const count = (name) => metrics[name]?.values.count ?? 0;
  const times = (name) => {
    const values = metrics[name]?.values;
    if (!values) return null;
    return Object.fromEntries(
      ['med', 'p(95)', 'p(99)', 'max'].map((key) => [key, Math.round(values[key] * 10) / 10]),
    );
  };
  const seconds = state.testRunDurationMs / 1000;
  const holds = Object.fromEntries(HOLD_RESULTS.map((r) => [r, count(`hold_${r}`)]));
  const payments = Object.fromEntries(PAYMENT_RESULTS.map((r) => [r, count(`payment_${r}`)]));
  const total = (counts) => Object.values(counts).reduce((sum, n) => sum + n, 0);
  const result = {
    pattern: __ENV.PATTERN || 'spread',
    connections: CONNECTIONS,
    seconds: Math.round(seconds * 10) / 10,
    // 混雑で断った分は、処理した件数に含めない
    holdsPerSecond: Math.round((total(holds) - holds.busy) / seconds),
    holds,
    payments,
    holdMs: times('hold_duration'),
    // 最初に申し込んでから、混雑以外の返事をもらうまで。やり直しの待ち時間を含む
    answerMs: times('answer_duration'),
    paymentMs: times('payment_duration'),
  };
  return { stdout: `${JSON.stringify(result)}\n` };
}
