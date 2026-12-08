/**
 * The re-post path (today's record line already exists) prices a qAI book the
 * same way the daily mark does: the top-500 pull, then the two AI category
 * pulls for names below the top-500 cut, then CoinPaprika when a category
 * pull is unreachable, and cash at a constant 1.0. Before 2026-12-08 the
 * re-post path read the top-500 pull only, so a held name below the cut (AKE
 * on 2026-12-08) had no price and every re-posted qAI mark was deferred.
 *
 * The helpers are lifted out of paper-index.mjs's source text (it runs main()
 * on import), as keeper/test/missing-price-freeze.test.mjs does, with the
 * network calls replaced by fixtures. Nothing is fetched or written.
 *
 *   node --test keeper/test/qai-repost-prices.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KEEPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(KEEPER, 'paper-index.mjs'), 'utf8');

function source(name) {
  let start = SRC.indexOf(`\nasync function ${name}(`);
  if (start < 0) start = SRC.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `paper-index.mjs has no function ${name}`);
  const end = SRC.indexOf('\n}\n', start);
  return SRC.slice(start + 1, end + 2);
}
const CASH_SYM = '__CASH__';
const CATS = ['artificial-intelligence', 'ai-agents'];

/** repostPrices with its collaborators replaced: `top500` and `categories`
 *  are row arrays; a category given as an Error is unreachable. */
function repost({ index = 'qai', top500, categories, paprika = [] }) {
  const calls = { categories: [], paprika: 0 };
  const deps = {
    INDEX: index,
    RULEBOOK: { universe: { coingeckoCategories: CATS } },
    CASH_SYM,
    categorySources: {},
    console: { warn() {}, log() {} },
    fetchCoinGeckoMarketsTop500: async () => top500,
    fetchCoinGeckoCategoryLive: async (cat) => {
      calls.categories.push(cat);
      const rows = categories[cat] ?? [];
      if (rows instanceof Error) throw rows;
      return rows;
    },
    fetchCoinPaprikaRows: async () => {
      calls.paprika++;
      return paprika;
    },
  };
  const body = [source('bySymbol'), source('overlayQaiCategoryPrices'), source('repostPrices'), 'return repostPrices;'].join('\n');
  const fn = new Function(...Object.keys(deps), body)(...Object.values(deps));
  return { run: (date) => fn(date), calls };
}
const unpricedMembers = new Function(`${source('unpricedMembers')}\nreturn unpricedMembers;`)();
const row = (symbol, price, marketCap = 1e9) => ({ id: symbol.toLowerCase(), symbol, price, marketCap });

const BOOK = ['NEAR', 'TAO', 'AKE', CASH_SYM];
const TOP500 = [row('NEAR', 2.5), row('TAO', 400)];

test('re-post, qAI: a held name below the top-500 cut is priced from the category pull', async () => {
  const { run, calls } = repost({
    top500: TOP500,
    categories: { 'artificial-intelligence': [row('AKE', 0.0004, 12.7e6), row('NEAR', 9.99)], 'ai-agents': [] },
  });
  const px = await run('2099-12-08');
  assert.equal(px.AKE, 0.0004);
  assert.equal(px.NEAR, 2.5, 'the top-500 price wins a collision');
  assert.equal(px[CASH_SYM], 1);
  assert.deepEqual(unpricedMembers(BOOK, px), []);
  assert.deepEqual(calls.categories, CATS);
  assert.equal(calls.paprika, 0);
});

test('re-post, qAI: a held name in neither the top 500 nor a category stays unpriced, so the marks defer', async () => {
  const { run } = repost({ top500: TOP500, categories: { 'artificial-intelligence': [row('FET', 0.5)], 'ai-agents': [] } });
  const px = await run('2099-12-08');
  assert.deepEqual(unpricedMembers(BOOK, px), ['AKE']);
});

test('re-post, qAI: collisions inside the category pulls — first row with a usable price wins, rulebook category order', async () => {
  const { run } = repost({
    top500: [row('NEAR', 2.5), row('ZED', null)],
    categories: {
      'artificial-intelligence': [row('AKE', 0), row('AKE', 0.0004), row('AKE', 7)],
      'ai-agents': [row('AKE', 5), row('ZED', 3)],
    },
  });
  const px = await run('2099-12-08');
  assert.equal(px.AKE, 0.0004);
  assert.equal(px.ZED, 3, 'a top-500 row without a usable price is filled from a category');
});

test('re-post, qAI: an unreachable category falls back to CoinPaprika prices, as the daily mark does', async () => {
  const { run, calls } = repost({
    top500: TOP500,
    categories: { 'artificial-intelligence': new Error('HTTP 429'), 'ai-agents': [] },
    paprika: [row('AKE', 0.00041)],
  });
  const px = await run('2099-12-08');
  assert.equal(px.AKE, 0.00041);
  assert.equal(calls.paprika, 1);
  const none = repost({ top500: TOP500, categories: { 'artificial-intelligence': new Error('HTTP 429'), 'ai-agents': [] }, paprika: [] });
  assert.deepEqual(unpricedMembers(BOOK, await none.run('2099-12-08')), ['AKE'], 'still fail-closed');
});

test('re-post, other indexes: top-500 prices only, no category pull, no cash position', async () => {
  const { run, calls } = repost({ index: 'qdefi', top500: TOP500, categories: { 'artificial-intelligence': [row('AKE', 1)] } });
  const px = await run('2099-12-08');
  assert.deepEqual(px, { NEAR: 2.5, TAO: 400 });
  assert.deepEqual(calls.categories, []);
});

test('the re-post path and the daily qAI mark both use the shared overlay', () => {
  const start = SRC.indexOf('already exists (append-only — not rewritten)', SRC.indexOf('\nasync function main('));
  const repostBlock = SRC.slice(start, SRC.indexOf('\n    return;\n  }\n', start));
  assert.match(repostBlock, /await repostPrices\(dateStr\)/);
  assert.doesNotMatch(repostBlock, /fetchCoinGeckoMarketsTop500/);
  const daily = SRC.slice(SRC.indexOf("if (INDEX === 'qai') {", start));
  assert.match(daily.slice(0, 200), /overlayQaiCategoryPrices\(dateStr, priceNow, marketsBySym\)/);
});
