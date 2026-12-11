// Six-Hour Tail — a net-PnL paper bot for the Pump.fun 6h Paper Sprint.
// The strategy lives in strategy.ts; the wire shim is vendored in vendor/.
// The grader runs `node main.ts` on Node 22: hello, then one batch per
// slot, and the bot answers each batch with one reply line of orders.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
