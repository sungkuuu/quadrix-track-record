/**
 * Rehearsal of the daily reference mark (keeper/basket-mark.mjs) against one
 * basket on an anvil chain — a GIWA Sepolia fork, or a fresh anvil with a
 * basket deployed by the contracts repo's DeployIndexBasket. Nothing here
 * signs with a key: the keeper is an unlocked account (anvil
 * --auto-impersonate), and the script refuses an RPC that is not anvil.
 *
 * One asset is moved by --move (e.g. 0.11 = +11%) against the vault's
 * current reference; every other asset keeps its current reference. Then:
 *   day 1  markBasket — must finish without throwing; on a day-band vault the
 *          moved asset must stop at the band's edge when the move is outside
 *          the band, every asset must be posted today (refPriceUpdatedAt in
 *          today's UTC day), and the day's posts must be ONE setRefPrices
 *          transaction per step round;
 *   +1 UTC day on the chain clock (evm_increaseTime + a block)
 *   day 2  markBasket again with the same prices — the moved asset must reach
 *          the target (or the next band edge), again with nothing refused.
 * On a deployed vault (no day band) the same run must post every asset in
 * one setRefPrice per step, nothing refused.
 *
 * Usage:
 *   node keeper/rehearse-day-band.mjs --rpc http://127.0.0.1:8545 --vault 0x… \
 *        --symbol BTC --move 0.11 [--rulebook keeper/rulebooks/barbell.json | --manifest …/baskets/barbell.json] \
 *        [--out file.md] [--days 2]
 * Exit 0 when every check holds, 1 otherwise.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, defineChain, parseAbi, getAddress } from 'viem';
import { markBasket, dayBandShape } from './basket-mark.mjs';

const arg = (k, d = null) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const rpc = arg('rpc', 'http://127.0.0.1:8545');
const vault = getAddress(arg('vault'));
const symbol = arg('symbol', 'BTC');
const move = Number(arg('move', '0.11'));
const days = Number(arg('days', '2'));
const out = arg('out');

const VAULT = parseAbi([
  'function keeper() view returns (address)',
  'function navPerShare() view returns (uint256)',
  'function assetCount() view returns (uint256)',
  'function assets(uint256) view returns (address)',
  'function refPrice(address) view returns (uint256)',
  'function refPriceUpdatedAt(address) view returns (uint256)',
  'function refDayBandBps() view returns (uint256)',
  'function refAnchor(address) view returns (uint256 price, uint64 day, uint64 from)',
  'event RefPricePosted(address indexed asset, uint256 price)',
]);
const ERC20 = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

const lines = [];
const say = (s = '') => { lines.push(s); console.log(s); };
const fails = [];
const check = (ok, what) => { say(`- ${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };

const probe = createPublicClient({ transport: http(rpc) });
const ver = await probe.request({ method: 'web3_clientVersion' });
if (!String(ver).startsWith('anvil')) { console.error(`refused: ${rpc} is not anvil (${ver})`); process.exit(2); }
const chainId = await probe.getChainId();
const chain = defineChain({ id: chainId, name: 'rehearsal', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const pc = createPublicClient({ chain, transport: http(rpc) });
const keeper = await pc.readContract({ address: vault, abi: VAULT, functionName: 'keeper' });
await pc.request({ method: 'anvil_impersonateAccount', params: [keeper] });
await pc.request({ method: 'anvil_setBalance', params: [keeper, '0x3635C9ADC5DEA00000'] });
const wallet = createWalletClient({ account: keeper, chain, transport: http(rpc) });

// The basket's assets: the vault's registry, named from the rulebook or the
// deploy manifest (constituents in registry order), decimals from the mock.
const n = Number(await pc.readContract({ address: vault, abi: VAULT, functionName: 'assetCount' }));
const reg = [];
for (let i = 0; i < n; i++) reg.push(getAddress(await pc.readContract({ address: vault, abi: VAULT, functionName: 'assets', args: [BigInt(i)] })));
const names = {};
if (arg('rulebook')) {
  const rb = JSON.parse(fs.readFileSync(arg('rulebook'), 'utf8'));
  for (const [s, v] of Object.entries(rb.basket?.assets ?? {})) names[getAddress(typeof v === 'string' ? v : v.address)] = s;
} else if (arg('manifest')) {
  const m = JSON.parse(fs.readFileSync(arg('manifest'), 'utf8'));
  reg.forEach((a, i) => { if (m.constituents[i]) names[a] = m.constituents[i].symbol; });
}
const assets = {};
for (const a of reg) {
  const decimals = Number(await pc.readContract({ address: a, abi: ERC20, functionName: 'decimals' }));
  const s = names[a] ?? (await pc.readContract({ address: a, abi: ERC20, functionName: 'symbol' }));
  assets[s] = { address: a, decimals };
}
if (!assets[symbol]) { console.error(`${symbol} is not in the basket (${Object.keys(assets).join(', ')})`); process.exit(2); }

const code = await pc.getCode({ address: vault });
const banded = dayBandShape(code);
const band = banded ? Number(await pc.readContract({ address: vault, abi: VAULT, functionName: 'refDayBandBps' })) : null;
const ref = async (a) => pc.readContract({ address: vault, abi: VAULT, functionName: 'refPrice', args: [a] });
const updAt = async (a) => pc.readContract({ address: vault, abi: VAULT, functionName: 'refPriceUpdatedAt', args: [a] });

// Prices: each asset at its current reference, the moved one × (1 + move).
const usd = (refPrice, dec) => (Number(refPrice) * 10 ** dec) / 1e18;
const prices = {};
const start = {};
for (const [s, a] of Object.entries(assets)) {
  start[s] = await ref(a.address);
  prices[s] = usd(start[s], a.decimals) * (s === symbol ? 1 + move : 1);
}
const { toRefPrice } = await import('./basket-mark.mjs');
const target = toRefPrice(prices[symbol], assets[symbol].decimals);

say(`# Day-band mark rehearsal — ${symbol} ${move >= 0 ? '+' : ''}${(move * 100).toFixed(1)}%`);
say();
say(`- chain ${chainId} · ${ver} · block ${await pc.getBlockNumber()}`);
say(`- vault ${vault} · ${n} assets · ${banded ? `day-band vault, refDayBandBps ${band}` : 'deployed vault (no day band)'} · keeper = the vault's keeper(), unlocked`);
say(`- ${symbol}: reference ${start[symbol]} → target ${target}`);
say();

const keeperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dayband-'));
const nav = await pc.readContract({ address: vault, abi: VAULT, functionName: 'navPerShare' });
let prevBtc = start[symbol];
for (let d = 1; d <= days; d++) {
  const blk = await pc.getBlock({ blockTag: 'latest' });
  const today = blk.timestamp / 86_400n;
  const date = new Date(Number(blk.timestamp) * 1000).toISOString().slice(0, 10);
  say(`## Day ${d} (UTC ${date}, chain day ${today})`);
  say();
  const fromBlock = blk.number + 1n;
  let res;
  let threw = null;
  try {
    res = await markBasket({
      index: `rehearsal-${symbol.toLowerCase()}`,
      basket: { vault, assets },
      level: Number(nav) / 1e6, navBase: 1, prices, members: Object.keys(assets), reconstituted: false,
      dryRun: false, keeperDir, date, clients: { publicClient: pc, wallet },
    });
  } catch (e) { threw = e; }
  check(!threw, `markBasket finished without throwing${threw ? ` — ${threw.message}` : ''}`);
  if (threw) break;
  check(res.refused.length === 0, `nothing refused${res.refused.length ? ` — ${JSON.stringify(res.refused)}` : ''}`);
  const now = await ref(assets[symbol].address);
  if (banded) {
    const anchor = d === 1 ? start[symbol] : prevBtc; // today's anchor = the reference before today's first post
    const drift = (anchor * BigInt(band)) / 10_000n;
    const edge = target > anchor + drift ? anchor + drift : target < anchor - drift ? anchor - drift : target;
    check(now === edge, `${symbol} reference ${now} = ${edge === target ? 'the target' : `the band's edge (anchor ${anchor} ± ${band} bp)`} ${edge}`);
  } else {
    check(now === target, `${symbol} reference ${now} = the target ${target}`);
  }
  let allToday = true;
  for (const [s, a] of Object.entries(assets)) {
    const t = await updAt(a.address);
    if (t / 86_400n !== today) { allToday = false; say(`  - ${s} refPriceUpdatedAt ${t} (day ${t / 86_400n})`); }
  }
  check(allToday, `refPriceUpdatedAt of all ${n} assets is today`);
  const hashes = new Set(Object.values(res.posted.ref).flat().map((x) => x.txHash));
  const rounds = Math.max(0, ...Object.values(res.posted.ref).map((x) => x.length));
  if (banded) check(hashes.size === rounds, `${hashes.size} reference transaction(s) for ${rounds} step round(s) — setRefPrices, all assets in each`);
  else say(`- ${hashes.size} setRefPrice transaction(s) (deployed vault: one per asset per step)`);
  const logs = await pc.getContractEvents({ address: vault, abi: VAULT, eventName: 'RefPricePosted', fromBlock });
  say(`- RefPricePosted events: ${logs.length}`);
  for (const h of hashes) {
    const r = await pc.getTransactionReceipt({ hash: h });
    say(`  - tx ${h} block ${r.blockNumber} gasUsed ${r.gasUsed} status ${r.status}`);
  }
  say();
  prevBtc = now;
  if (now === target) { if (d < days) say(`(${symbol} at target — stopping after day ${d})`); break; }
  await pc.request({ method: 'evm_increaseTime', params: [86_400] });
  await pc.request({ method: 'evm_mine', params: [] });
}
const finalRef = await ref(assets[symbol].address);
check(finalRef === target, `${symbol} at the target ${target} by the last day`);
say();
say(fails.length ? `**FAIL: ${fails.length} check(s)**` : '**PASS: every check held**');
if (out) fs.writeFileSync(out, lines.join('\n') + '\n');
process.exit(fails.length ? 1 : 0);
