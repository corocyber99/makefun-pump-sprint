// Entrypoint the grader runs as `node main.ts`: speak agent-fun/replay/v2 on
// stdin/stdout (hello, then one reply of orders per batch, until done) using
// the vendored SDK shim, with the strategy in strategy.ts deciding the orders.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
