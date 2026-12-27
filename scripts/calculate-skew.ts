/**
 * 公演IDでDBを分割したとき、一番混むDBに集まる負荷の割合を計算する。DBは使わない。
 * 100公演のうち、公演0に申し込みの半分が集まり、残りの99公演は同じ人気と仮定する。
 */
const EVENTS = 100;
const POPULAR_SHARE = 0.5;
const DATABASE_COUNTS = [1, 2, 4, 8, 16, 32];
/** 緩和策で、人気公演の席をいくつの区画に分けるか。 */
const BLOCKS = 16;

function shareOf(eventId: number): number {
  return eventId === 0 ? POPULAR_SHARE : (1 - POPULAR_SHARE) / (EVENTS - 1);
}

/** 分割した単位ごとの負荷を、番号順にDBへ割り当て、一番混むDBの割合を返す。 */
function busiestShare(loads: number[], databases: number): number {
  const totals = Array.from({ length: databases }, () => 0);
  loads.forEach((load, i) => (totals[i % databases]! += load));
  return Math.max(...totals);
}

const byEvent = Array.from({ length: EVENTS }, (_, eventId) => shareOf(eventId));
const popularInBlocks = [
  ...Array.from({ length: BLOCKS }, () => POPULAR_SHARE / BLOCKS),
  ...byEvent.slice(1),
];

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
console.table(
  DATABASE_COUNTS.map((databases) => {
    const share = busiestShare(byEvent, databases);
    return {
      DBの数: databases,
      均等なら: percent(1 / databases),
      '公演IDで分割: 一番混むDB': percent(share),
      '全体で処理できる量（1台の何倍か）': (1 / share).toFixed(2),
      '人気公演を16区画に分けた場合: 一番混むDB': percent(busiestShare(popularInBlocks, databases)),
    };
  }),
);
