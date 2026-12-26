import { purchaseDoubleSaleProtected } from '../src/purchase/double-sale-protected.ts';
import { purchaseProtected } from '../src/purchase/protected.ts';
import { purchaseUnprotected } from '../src/purchase/unprotected.ts';
import {
  buySameSeatBy200Buyers,
  buyTenSeatsByOneBuyer,
  countStatus,
  startTestApi,
} from '../test/support.ts';

const RUNS = 10;

const purchases = {
  対策なし: purchaseUnprotected,
  二重販売の対策だけ: purchaseDoubleSaleProtected,
  両方の対策あり: purchaseProtected,
};

const scenarios = {
  '200人が同じ1席に申し込んだときの成功人数': buySameSeatBy200Buyers,
  '1人が別々の10席に申し込んだときの成功席数': buyTenSeatsByOneBuyer,
};

for (const [scenarioName, run] of Object.entries(scenarios)) {
  console.log(`\n${scenarioName}（${RUNS}回）`);
  for (const [purchaseName, purchase] of Object.entries(purchases)) {
    const api = await startTestApi(purchase);
    const successes: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      await api.reset();
      const responses = await run(api);
      const unexpected = responses.filter(({ status }) => status !== 201 && status !== 409);
      if (unexpected.length > 0) throw new Error(`想定外の応答: ${JSON.stringify(unexpected[0])}`);
      successes.push(countStatus(responses, 201));
    }
    await api.close();
    console.log(`  ${purchaseName}: ${successes.join(', ')}`);
  }
}
