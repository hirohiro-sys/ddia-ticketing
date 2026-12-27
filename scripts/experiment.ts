import { holdDoubleSaleProtected } from '../src/hold/double-sale-protected.ts';
import { holdProtected } from '../src/hold/protected.ts';
import { holdUnprotected } from '../src/hold/unprotected.ts';
import {
  holdSameSeatBy200Buyers,
  holdTenSeatsByOneBuyer,
  countStatus,
  startTestApi,
} from '../test/support.ts';

const RUNS = 10;

const holds = {
  対策なし: holdUnprotected,
  二重販売の対策だけ: holdDoubleSaleProtected,
  両方の対策あり: holdProtected,
};

const scenarios = {
  '200人が同じ1席に申し込んだときの成功人数': holdSameSeatBy200Buyers,
  '1人が別々の10席に申し込んだときの成功席数': holdTenSeatsByOneBuyer,
};

for (const [scenarioName, run] of Object.entries(scenarios)) {
  console.log(`\n${scenarioName}（${RUNS}回）`);
  for (const [holdName, hold] of Object.entries(holds)) {
    const api = await startTestApi(hold);
    const successes: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      await api.reset();
      const responses = await run(api);
      const unexpected = responses.filter(({ status }) => status !== 201 && status !== 409);
      if (unexpected.length > 0) throw new Error(`想定外の応答: ${JSON.stringify(unexpected[0])}`);
      successes.push(countStatus(responses, 201));
    }
    await api.close();
    console.log(`  ${holdName}: ${successes.join(', ')}`);
  }
}
