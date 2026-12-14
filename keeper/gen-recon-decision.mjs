/**
 * Renders a DRAFT decision document for one basket's registry reconstitution
 * from its plan file (keeper/basket-plan.mjs) and that day's record row.
 *
 * The announcement on chain carries the sha256 of an anchored decision
 * document; this script writes the text a person then reads, corrects and
 * anchors (anchor-decision workflow). It anchors nothing, appends nothing to
 * trackrecord/decisions.jsonl, and refuses to overwrite an existing file
 * unless --force. The first line of the output is a DRAFT marker — delete it
 * before anchoring (the sha256 the announcement carries is the anchored
 * file's, read back from decisions.jsonl; never this draft's).
 *
 * Two dates, kept apart: the RECONSTITUTION date is the day the index (the
 * keeper's book) changed — the work order's date, keeper/pending-registry-
 * {index}.json — and names the record row the document cites; the DOCUMENT
 * date is the plan's date, which names the file and becomes `effectiveFrom`
 * in trackrecord/decisions.jsonl when it is anchored. The live record line
 * of a day carries every decision effective on or before that day, so a
 * document must be anchored on the UTC day in its file name, never later
 * (scripts/anchor-decision.mjs refuses a back-dated file).
 *
 * When the vault's owner is a timelock (--owner-delay-hours N, the
 * timelock's getMinDelay in hours), the announcement is scheduled on the
 * timelock and lands N hours later at the earliest; the sentences about the
 * day of the announcement and the execution date say so.
 *
 * When the vault has a day band (--day-band: its code dispatches
 * refDayBandBps and setRefPrices, the keeper's dayBandShape), fill() books
 * lossAtRef at yesterday's start prices rather than at the current
 * reference; the sentences about our own fills and about open bidding say
 * so. Without the flag the text is the one for a vault without a day band.
 *
 * Usage:
 *   node keeper/gen-recon-decision.mjs --index qrev [--date YYYY-MM-DD | --plan p] [--recon-date YYYY-MM-DD] [--owner-delay-hours N] [--day-band] [--out p] [--force]
 *
 * Default output: trackrecord/decisions/{plan date}-{index}-basket-reconstitution.md
 * (the path the plan names).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INDEXES, TICKER, loadPlan, latestPlan, planPath, recordRow, sha256 } from './basket-plan.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d; };
const INDEX = opt('--index', null);
if (!INDEXES.includes(INDEX)) {
  console.error(`usage: node keeper/gen-recon-decision.mjs --index ${INDEXES.join('|')} [--date YYYY-MM-DD | --plan p] [--recon-date YYYY-MM-DD] [--owner-delay-hours N] [--day-band] [--out p] [--force]`);
  process.exit(2);
}
// The owner's timelock delay in hours (null: the owner is a key and announces directly).
const OWNER_DELAY_H = opt('--owner-delay-hours', null) == null ? null : Number(opt('--owner-delay-hours'));
if (OWNER_DELAY_H != null && !(Number.isInteger(OWNER_DELAY_H) && OWNER_DELAY_H > 0)) {
  console.error('--owner-delay-hours must be a positive whole number of hours (the timelock\'s getMinDelay / 3600)');
  process.exit(2);
}
// The vault has a day band: lossAtRef is measured at yesterday's start prices.
const DAY_BAND = flag('--day-band');
const planFile = opt('--plan', null) ?? (opt('--date', null) ? planPath(INDEX, opt('--date')) : latestPlan(INDEX));
if (!planFile || !fs.existsSync(planFile)) {
  console.error(`no plan file for ${INDEX}${opt('--date', null) ? ` on ${opt('--date')}` : ''} — run keeper/basket-plan.mjs first`);
  process.exit(1);
}
const plan = loadPlan(planFile);
const T = TICKER[INDEX];
// The reconstitution date: --recon-date, else the work order's date, else
// the plan's (a plan made on the reconstitution day itself).
const workOrderPath = plan.sources?.pending ? path.join(ROOT, plan.sources.pending) : null;
const workOrder = workOrderPath && fs.existsSync(workOrderPath) ? JSON.parse(fs.readFileSync(workOrderPath, 'utf8')) : null;
const RECON_DATE = opt('--recon-date', null) ?? workOrder?.date ?? plan.date;
if (!/^\d{4}-\d{2}-\d{2}$/.test(RECON_DATE) || RECON_DATE > plan.date) {
  console.error(`reconstitution date ${RECON_DATE} is not a date on or before the plan's ${plan.date}`);
  process.exit(1);
}
const row = recordRow(INDEX, RECON_DATE);
const out = opt('--out', path.join(ROOT, plan.decisionFile));
if (fs.existsSync(out) && !flag('--force')) {
  console.error(`${path.relative(ROOT, out)} exists — pass --force to overwrite the draft`);
  process.exit(1);
}

const pct = (x) => `${(Number(x) * 100).toFixed(2)}%`;
const pt = (x) => `${Number(x) >= 0 ? '+' : ''}${Number(x).toFixed(1)} pt`;

// The plan's own arithmetic must agree with itself before any of it is
// printed for anchoring: the weights it expects after its fills
// (expectedPostTradeWeights) are what the auctions are sized to reach
// (tradeTargetWeight, which the executor verifies against). A removal split
// over two buys is where they can diverge; more than half a point apart on
// any traded name is a planner defect, not a rounding.
const CROSS_CHECK_TOL = 0.005;
const crossCheck = plan.expectedPostTradeWeights
  .map((w) => ({ ...w, target: plan.targets.find((t) => t.symbol === w.symbol) }))
  .filter((w) => w.target?.traded)
  .map((w) => ({ ...w, gap: Math.abs(Number(w.weight) - Number(w.target.tradeTargetWeight)) }));
const off = crossCheck.filter((w) => w.weight < -1e-9 || w.gap > CROSS_CHECK_TOL);
if (off.length) {
  console.error(`plan arithmetic disagrees with itself — not rendering a document to anchor: ${off.map((w) => `${w.symbol} expected ${pct(w.weight)} after fills vs trade target ${pct(w.target.tradeTargetWeight)}`).join('; ')} (keeper/basket-plan.mjs computeTrades)`);
  process.exit(1);
}
const short = (a) => (a ? `\`${a}\`` : '_to be deployed_');
const days = Number(plan.vaultState.registryDelay ?? 604800) / 86400;
const eta = plan.announce?.etaIso ? plan.announce.etaIso.slice(0, 10) : OWNER_DELAY_H != null ? `the timelock's execution of the announcement + ${days} days` : `announce + ${days} days`;
// Where the first reference price is fixed: the day of the announcement, or
// — owner = timelock — the day the announcement is scheduled on it.
const announceDay = OWNER_DELAY_H != null ? `the day the announcement is scheduled on the owner's timelock` : 'the day of the announcement';
const owner = plan.vaultState.owner;
const keeper = plan.vaultState.keeper;
const rolesCollapsed = owner.toLowerCase() === keeper.toLowerCase();
const bidder = plan.fills?.find((f) => !f.external)?.bidder ?? null; // our bidder, not another bidder's fill
const bookWeight = (sym) => plan.targets.find((t) => t.symbol === sym)?.targetWeight;
const rowWeight = (sym) => row?.members?.find((m) => m.symbol === sym)?.weight;
// qX20 has no record series: its day is the keeper book and the NAV mark.
const navMark = INDEX === 'qx20' && fs.existsSync(path.join(ROOT, 'keeper', 'nav-marks.jsonl'))
  ? fs.readFileSync(path.join(ROOT, 'keeper', 'nav-marks.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => String(m.postedAt).slice(0, 10) === RECON_DATE)[0] ?? null
  : null;
const qx20State = INDEX === 'qx20' && fs.existsSync(path.join(ROOT, 'keeper', 'state.json')) ? JSON.parse(fs.readFileSync(path.join(ROOT, 'keeper', 'state.json'), 'utf8')) : null;
const unfunded = plan.adds.filter((a) => !plan.trades.some((t) => t.buy === a.symbol));

const lines = [];
lines.push(`<!-- DRAFT — generated ${new Date().toISOString()} by keeper/gen-recon-decision.mjs from ${path.relative(ROOT, planFile)}. Review every number, delete this line, then anchor with the anchor-decision workflow. The generator anchors nothing. -->`);
// What is still open, as a comment outside the document body (deleted with
// the DRAFT line before anchoring).
const toFill = [];
if (plan.adds.some((a) => !a.address)) toFill.push(`mock addresses of ${plan.adds.filter((a) => !a.address).map((a) => a.symbol).join(', ')}: deploy them (basket-recon-setup, task deploy-mocks), re-run the plan stage with mocks=keeper/mocks/${RECON_DATE}.json (the file is named by the work order's date), then regenerate this draft with --force — the address and decimals columns and the Pinned table come from that plan`);
if (INDEX !== 'qx20' && !row) toFill.push(`the record row of ${RECON_DATE} (seq, hash): none was present when this draft was generated`);
if (INDEX !== 'qx20' && row && row.reconstituted !== true) toFill.push(`the record row of ${RECON_DATE} is NOT a reconstitution row (reconstituted ${row.reconstituted}) — pass --recon-date with the day the index reconstituted`);
if (INDEX === 'qx20' && !navMark) toFill.push(`the qX20 NAV mark of ${RECON_DATE} (keeper/nav-marks.jsonl): none was present`);
if (INDEX === 'qx20' && plan.removes.length) toFill.push(`qX20 keeps no ranking ledger: add a "Membership" section saying why each removed name left the book (ranked beyond 23, or cut by the 20-seat limit while still inside 23) and from which snapshot that is read — the anchored 2026-09-23-qx20-exclusion-list says "leave only below 23" and does not mention the 20-seat cut, so a name removed inside rank 23 must be stated here`);
if (plan.removes.length) toFill.push(`the two sentences on finalizing a removal (under "What leaves" and the exception under "Auction policy in force") describe option K of the 2026-10-01 review; they stand only if that option is the one chosen for this session — otherwise delete both`);
toFill.push(`anchor this file on ${plan.date} UTC, the date in its name (it becomes effectiveFrom in the ledger, and the live record line of a day carries every decision effective by then); if that day has passed, regenerate the plan and this draft on the day of anchoring`);
toFill.push(`after anchoring: trackrecord/decisions.jsonl gives this document's id and sha256 (the plan stage's decision input) and the anchor tx — none of them goes into this document, which is anchored before the announcement exists; the announce tx and the ETA are written to keeper/plans/${INDEX}/<date>.json by the announce stage`);
lines.push(`<!-- TO FILL / CHECK BEFORE ANCHORING (delete with the line above): ${toFill.map((x, i) => `(${i + 1}) ${x}`).join(' ')} -->`);
lines.push(`# ${T} basket — registry reconstitution of ${RECON_DATE}`);
lines.push('');
const seriesLine = INDEX === 'qx20'
  ? `the qX20 keeper book (\`keeper/state.json\`${qx20State?.reconstitutedIn ? `, reconstituted for ${qx20State.reconstitutedIn}` : ''}) and its NAV marks (\`keeper/nav-marks.jsonl\`)${navMark ? `; the first mark of ${RECON_DATE}, which carried the reconstitution: level ${navMark.level}, tx \`${navMark.txHash}\`${navMark.vault ? ` on the qX20 NAV vault \`${navMark.vault}\`` : ''}` : ''}`
  : `\`trackrecord/record-${INDEX}.jsonl\`${row ? `, row seq ${row.seq} of ${row.date} (hash \`${row.hash}\`, reconstituted ${row.reconstituted === true})` : ''}`;
// The registry grows by the adds at execute; a removal leaves it only at finalizeRemoval.
const countAfterExecute = plan.vaultState.assetCount + plan.adds.length;
const countFinal = plan.vaultState.assetCount + plan.adds.length - plan.removes.length;
lines.push(`**Decided:** ${plan.date}, on the keeper's reconstitution of ${RECON_DATE === plan.date ? 'the same day' : RECON_DATE}. **Effective on chain:** ${plan.announce ? `announced ${plan.announce.at.slice(0, 10)} (tx \`${plan.announce.txHash}\`)` : (OWNER_DELAY_H != null ? `scheduled on the owner's timelock after this document is anchored, and announced when the timelock executes it, no earlier than ${OWNER_DELAY_H} hours later (the announcement carries its sha256)` : 'announced after this document is anchored (the announcement carries its sha256)')}; executable from ${eta} — \`REGISTRY_DELAY\` is ${days} days and is not shortened. **Series:** ${seriesLine}. **Vault:** \`${plan.vault}\` (GIWA Sepolia, chain ${plan.chainId}), \`assetCount\` ${plan.vaultState.assetCount} at block ${plan.block.number}; ${countAfterExecute} once the change is executed${plan.removes.length ? `, ${countFinal} once every removal is finalized` : ''}.`);
lines.push('');
lines.push('## What enters');
lines.push('');
if (plan.adds.length === 0) lines.push('Nothing enters the registry in this change.');
else {
  lines.push(`| Name | Mock (GIWA Sepolia) | Decimals | Book weight | First reference price on ${plan.date} (USD × 1e18 per base unit) | Source A | Source B | Apart |`);
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const a of plan.adds) {
    lines.push(`| ${a.symbol} | ${short(a.address)} | ${a.decimals} (${a.decimalsSource.startsWith('onchain') ? 'read from the mock' : 'by the price rule; re-read from the mock before posting'}) | ${pct(bookWeight(a.symbol))} | \`${a.firstRefPrice}\` | ${a.priceA} | ${a.priceB ?? '—'} | ${a.disagreementBps ?? '—'} bp |`);
  }
  lines.push('');
  if (plan.vaultAbi === 'priced-adds') {
    // A vault built from the hardened source takes each entering name's first
    // reference price in the announcement itself (addRefPrices).
    lines.push(`The announcement commits the first reference price of each new asset: \`announceRegistryChange\` takes the price with the address and writes it on chain at once, so holders can read it for the whole notice. Only a new announcement, which restarts the ${days} days, can change it before execution. Policy: the keeper commits a price only when two independent sources agree within ${pct(plan.policy.firstPriceTolBps / 10_000)} and the mock's \`decimals()\` on chain equals the value above (a wrong decimal is a 10× price), and only from a plan made on ${announceDay}. The prices above are those of ${plan.date}. The price committed on chain is read from the same two sources on ${announceDay}, by the same rule, and can differ from the table.${OWNER_DELAY_H != null ? ` The timelock holds the call for at least ${OWNER_DELAY_H} hours, so the committed price is at least ${OWNER_DELAY_H} hours old when the announcement lands; it is checked against both sources again before the timelock call is executed, and before the change is executed.` : ''} The committed price is the one in the \`RegistryChangeAnnounced\` event (\`addRefPrices\`) and in \`refPrice(asset)\` while the change is pending. On the execution day the keeper's first post must lie within ±15% of the committed price, as every later post must lie within ±15% of the one before it.`);
  } else {
    lines.push(`The first reference price of a new asset is band-free by construction (\`setRefPrice\` applies the ±15% band only from the second post), so it is the one number in this change that nothing on chain bounds. Policy: it is posted only when two independent sources agree within ${pct(plan.policy.firstPriceTolBps / 10_000)} and the mock's \`decimals()\` on chain equals the value above; a wrong decimal is a 10× price and the band then needs about fifteen steps to walk it back. The price posted is taken from the two sources on the execution day, when the plan is regenerated; the prices above are those of ${plan.date}.`);
  }
}
lines.push('');
lines.push('## What leaves');
lines.push('');
if (plan.removes.length === 0) lines.push('Nothing leaves the registry in this change.');
else {
  lines.push('| Name | Mock | Vault balance at planning | Already in removal |');
  lines.push('| --- | --- | --- | --- |');
  for (const r of plan.removes) lines.push(`| ${r.symbol} | \`${r.address}\` | ${r.balance} | ${r.inRemoval ? 'yes' : 'no'} |`);
  lines.push('');
  lines.push('A leaving asset stays in every redemption payout until auctions drain its balance to exactly zero; only then does `finalizeRemoval` drop it, by swap-and-pop, which changes the on-chain order of the remaining assets. The site\'s creation vector must follow `assets(i)`, not the manifest.');
  lines.push('');
  lines.push(`\`finalizeRemoval\` is called right after the auction that drains the asset. Anything that reaches the vault in between — a transfer from anyone, or the pro-rata slice a creation pays in — is drained again at once (a remainder under $1 is filled at the start of the curve, at most 2% above reference), up to five times; after that the asset is recorded as pending in the session's plan file (\`keeper/plans/${INDEX}/\`) and drained again in a later session. A pending remainder stays in redemption payouts and does not change the record.`);
}
lines.push('');
lines.push('## Target weights and the vault today');
lines.push('');
// Where the session's threshold comes from: the rulebook's reconstitution
// tolerance (qREV, qDEFI, qAI, Triens), or — qX20, whose rulebook has no
// such tolerance and whose book re-weights every name when membership
// changes — the width of its drift band, used here as the threshold.
// A reconstitution row of the ranked paper indexes written before the
// record carried book weights prints the rule's target in `weight` (no
// `targetWeight` field beside it); the sleeve indexes always printed the book.
const rowPrintsTargets = !!row && !plan.policy.sleeve && row.reconstituted === true && !row.members?.some((m) => m.targetWeight != null);
const thresholdSource = INDEX === 'qx20'
  ? `the width of the qX20 drift band, used here as this session's threshold; the qX20 book itself re-weighted every name to its target on ${RECON_DATE}, because its membership changed`
  : `the rulebook's reconstitution tolerance, applied here to the vault's weights`;
const blockName = plan.policy.sleeve ? 'the Quality sleeve (every name, when the sleeves reset)' : 'the whole basket';
lines.push(`"Target (book)" is the keeper's book after the reconstitution and "vault" the vault's holdings, both valued at the reference prices the plan sizes its auctions with: each held name's reference on chain when the plan was made, an entering name's first reference.${row ? ` "Record row" is the weight the record row of ${RECON_DATE} prints, at that row's prices.${rowPrintsTargets ? ' On that row the weight column is the rule\'s target weight; the book keeps a name inside the tolerance at its drifted unit count and then scales every holding by one factor, so the two columns differ.' : ''}` : ''} What this session trades: a name is marked when it enters or leaves the registry, when its vault weight is ${plan.policy.tolerancePoints} points or more away from its book target (${thresholdSource})${plan.policy.capMaxWeight ? `, or when it is above the ${pct(plan.policy.capMaxWeight)} cap while its book weight is not` : ''}${plan.policy.sleeve ? '; every name is marked if any sleeve is that far from its target (every sleeve then resets)' : ''}. A marked name trades its whole block — ${blockName} — to the book's weights, because the book re-weights every name of the block when it trades any of them. A block with no marked name is not auctioned.`);
lines.push('');
lines.push(`| Name |${plan.policy.sleeve ? ' Sleeve |' : ''} Target (book) |${row ? ' Record row |' : ''} Vault | Drift | Action | Auctions aim at |`);
lines.push(`| --- |${plan.policy.sleeve ? ' --- |' : ''} --- |${row ? ' --- |' : ''} --- | --- | --- | --- |`);
for (const t of [...plan.targets].sort((a, b) => b.targetWeight - a.targetWeight)) {
  lines.push(`| ${t.symbol} |${plan.policy.sleeve ? ` ${t.sleeve ?? ''} |` : ''} ${pct(t.targetWeight)} |${row ? ` ${rowWeight(t.symbol) != null ? pct(rowWeight(t.symbol)) : '—'} |` : ''} ${pct(t.currentWeight)} | ${pt(t.driftPoints)} | ${t.traded ? `trade (${t.reason})` : 'hold'} | ${t.traded ? pct(t.tradeTargetWeight ?? t.targetWeight) : '—'} |`);
}
lines.push('');
// What the session leaves open against the book, stated as a fact: with the
// block rule the entering names are bought to the book (keeper/basket-plan.mjs
// computeTrades); a difference is printed only if the plan still leaves one.
const addGaps = plan.adds.map((a) => ({ symbol: a.symbol, book: Number(bookWeight(a.symbol) ?? 0), aim: Number(plan.targets.find((t) => t.symbol === a.symbol)?.tradeTargetWeight ?? 0) }));
const addShortfall = addGaps.reduce((t, g) => t + (g.book - g.aim), 0);
// The names the session does not trade keep today's weight; their excess over the book.
const heldExcess = plan.targets.filter((t) => !t.traded).reduce((t, x) => t + (Number(x.currentWeight) - Number(x.targetWeight)), 0);
const bookDid = INDEX === 'qx20'
  ? 're-weighted every name to its target'
  : plan.policy.sleeve
    ? 'bought the entering name at its target inside its sleeve and scaled every holding of that sleeve by one factor'
    : 'set each traded name, the entering ones included, to its target and then scaled every holding by one factor';
// Printed only when it shows at the two decimals the table prints.
const shortfallShown = addGaps.length > 0 && addShortfall > 0 && (addShortfall * 100).toFixed(2) !== '0.00';
lines.push(`"Auctions aim at" is what this session's trades reach: the names marked "trade" share the value they hold today in proportion to their book targets${addGaps.length ? `, so held names are sold to pay for the entering ones, as the book did on ${RECON_DATE} (it ${bookDid})` : ''}.${plan.policy.sleeve ? ' Names outside the traded block keep their balances; a difference between the sleeves inside the tolerance stays, as it does in the book.' : ''}${shortfallShown ? ` This plan still leaves ${(addShortfall * 100).toFixed(2)} points of the entering names unbought (${addGaps.map((g) => `${g.symbol} ${pct(g.aim)} against ${pct(g.book)}`).join(', ')}) and ${(heldExcess * 100).toFixed(2)} points more of the names it does not trade; the difference stays until a later session trades them.` : ''}`);
lines.push('');
lines.push('## The seven-day lag');
lines.push('');
lines.push(`${INDEX === 'qx20' ? `The qX20 book reconstituted on ${RECON_DATE}; the keeper book carries the new membership and weights from that day` : `The paper index reconstituted on ${RECON_DATE}; the record row of that day carries the new membership and weights`}. The vault cannot: \`announceRegistryChange\` fixes the tuple (adds, removes, this document's sha256) and \`executeRegistryChange\` accepts exactly that tuple only after ${days} days — from ${eta}.${OWNER_DELAY_H != null ? ` The vault's owner is a timelock, so the announcement itself is scheduled first and lands no earlier than ${OWNER_DELAY_H} hours later; the lag runs from the day of the reconstitution to the execution, ${OWNER_DELAY_H} hours plus ${days} days at the least.` : ''} Between the two the vault holds the old shape, \`navPerShare\` keeps tracking the index, and redemptions pay the old shape. Only one change can be pending per vault and announcing again restarts the clock, so the tuple above is not to be amended by a second announcement. Over the lag the vault's holdings are on chain and the index is in ${INDEX === 'qx20' ? 'the keeper book' : 'the record'}, so the difference between the two can be computed by anyone.`);
lines.push('');
lines.push('## Auction policy in force');
lines.push('');
lines.push(`- Every weight change goes through the vault's bounded dutch auctions (keeper opens \`openAuction(sell, buy, amount, ${plan.policy.duration} s)\`; the curve runs from +${Number(plan.vaultState.premiumBps) / 100}% to −${Number(plan.vaultState.maxFillLossBps) / 100}% of the reference over the duration; per-fill floor ${Number(plan.vaultState.maxFillLossBps)} bp and daily budget ${Number(plan.vaultState.dailyLossBudgetBps)} bp are the contract's and are not changed).`);
// Open bidding (biddingOpen true on chain when the plan was made): any address
// may fill anywhere on the curve, so the sentence about share value covers
// only our own fills and the open case is stated beside it. The curve's ends
// are the contract's, read from the plan's vault state, never typed here.
// Wording of this sentence and of the share-value sentence below: decided 2026-10-19.
// Day-band vault: the event's lossAtRef is measured at yesterday's start
// prices (the daily budget's measure), not at the current reference; the
// two sentences say so, with the floor and the budget read from the plan's
// vault state. Wording: the anchored 2026-12-14 qX20 decision.
const biddingOpenNote = plan.vaultState.biddingOpen === true && DAY_BAND
  ? ` Bidding on this vault is open: any address may fill these auctions anywhere on the contract's curve (+${Number(plan.vaultState.premiumBps) / 100}% to −${Number(plan.vaultState.maxFillLossBps) / 100}% of the reference), so a fill by another bidder can raise or lower share value at reference prices. The contract bounds this from below twice: no fill is priced more than ${Number(plan.vaultState.maxFillLossBps)} bp under the current reference (the per-fill floor, the end of the curve), and the losses booked in one UTC day, measured at yesterday's start prices, cannot exceed ${Number(plan.vaultState.dailyLossBudgetBps)} bp of the vault's value at those prices (the daily budget). Each such fill is recorded with its bidder and factor.`
  : plan.vaultState.biddingOpen === true
  ? ` Bidding on this vault is open: any address may fill these auctions anywhere on the contract's curve (+${Number(plan.vaultState.premiumBps) / 100}% to −${Number(plan.vaultState.maxFillLossBps) / 100}% of the reference), so a fill by another bidder can raise or lower share value at reference prices — below the reference by at most the per-fill floor and the daily budget; each such fill is recorded with its bidder and factor.`
  : '';
const ourFillsSentence = DAY_BAND
  ? `Fills by our own bidder are taken at the curve's fair point (\`fill\` policy \`${plan.policy.fill}\`: factor 10,000 to 10,010 bp of the current reference), so our own fills leave share value at current reference prices unchanged and give no gift either way. The loss a fill books against the daily budget (\`lossAtRef\` in the \`AuctionFilled\` event) is measured at yesterday's start price, not at the current reference, so a fair fill books a loss when the pair has moved against the vault since then.`
  : `Fills by our own bidder are taken at the curve's fair point (\`fill\` policy \`${plan.policy.fill}\`: factor 10,000 to 10,010 bp, \`lossAtRef\` 0), so our own fills leave share value at reference prices unchanged and give no gift either way.`;
lines.push(`- ${ourFillsSentence}${plan.removes.length ? ' The one exception is a remainder under $1 of a leaving asset, filled at the start of the curve (at most 2% above reference) so that the removal can be finalized at once.' : ''}${bidder ? ` Bidder: \`${bidder}\`.` : ''}${biddingOpenNote}`);
lines.push(`- During a session a reference price is re-posted only at the value already on chain (to refresh the v3.1 staleness clock, \`maxRefAge\` ${Number(plan.vaultState.maxRefAge)} s); a session never moves a reference, and it refuses to start while any reference is more than ${pct(plan.policy.refDriftTolBps / 10_000)} away from the day's market price or is no longer the reference the plan sized its auctions with.`);
lines.push(`- Roles as deployed: owner \`${owner}\`, keeper \`${keeper}\`${rolesCollapsed ? ' — the same key, which is also whitelisted to create and to bid. This is the testnet shape and not the mainnet one; the contract cannot bound a keeper that both marks and fills, so every safety of this reconstitution rests on the script guards stated here.' : '.'} ${fs.existsSync(path.join(ROOT, 'keeper', 'bidder-log.jsonl')) ? 'Fills are signed by a whitelisted bidder; `setBidder` emits no event, so each whitelisting transaction is listed in `keeper/bidder-log.jsonl`.' : `Fills are signed by ${rolesCollapsed ? 'that same key' : 'the keeper key'} (\`isBidder\` is true for it on this vault); no separate bidder key is used in this session.`}`);
lines.push('');
lines.push('## Planned auctions');
lines.push('');
if (plan.trades.length === 0) {
  lines.push(unfunded.length
    ? `None. No name of ${plan.policy.sleeve ? 'the sleeve' : 'the basket'} holds value this session can sell for ${unfunded.map((a) => a.symbol).join(', ')}, which ${unfunded.length > 1 ? 'enter' : 'enters'} the registry with a zero balance. The book holds ${unfunded.map((a) => `${pct(bookWeight(a.symbol))}`).join(', ')} of ${unfunded.length > 1 ? 'them' : 'it'}; the vault holds 0% until a later session trades this block.`
    : 'None — the registry change alone; no name is marked for trading.');
}
else {
  lines.push('| # | Sell | Buy | Sell amount (base units) | ≈ USD at the plan\'s references (testnet mocks, no market value) | Duration | Note |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const t of plan.trades) lines.push(`| ${t.seq} | ${t.sell} | ${t.buy} | ${t.sellAmount} | ${Math.round(t.sellValueUsd).toLocaleString('en-US')} | ${t.duration} s | ${t.drain ? 'drains the removal to zero' : t.reason} |`);
  lines.push('');
  const aims = plan.targets.filter((t) => t.traded && !plan.removes.some((r) => r.symbol === t.symbol));
  const worstGap = crossCheck.reduce((m, w) => Math.max(m, w.gap), 0);
  lines.push(`The amounts and weights here are those of the plan of ${plan.date}. On the execution day the plan is regenerated with that day's references and balances under the same rules, and the session follows that plan; a removal's last slice sells whatever balance remains. The auctions aim at, and the executor verifies against (within what fills inside the fair window and the $1 trade minimum allow), these weights of the traded names: ` + aims.map((t) => `${t.symbol} ${pct(t.tradeTargetWeight)}`).join(', ') + `${plan.removes.length ? `; ${plan.removes.map((r) => r.symbol).join(', ')} drained to zero` : ''}. The plan's own projection of the weights after these fills at its references agrees with those targets within ${(worstGap * 100).toFixed(2)} pt (generator tolerance ${CROSS_CHECK_TOL * 100} pt).`);
}
lines.push('');
lines.push('## Pinned');
lines.push('');
lines.push(`| Item | Value |`);
lines.push(`| --- | --- |`);
lines.push(`| Plan file | \`${path.relative(ROOT, planFile)}\` as generated ${plan.generatedAt}, sha256 \`${sha256(fs.readFileSync(planFile))}\`. Later stages rewrite this path (the plan stage adds the decision id, the announce stage the announce transaction), so the hash is of that earlier version, which stays in the repository history |`);
lines.push(`| Rulebook | \`${plan.sources.rulebook.path}\` sha256 \`${plan.sources.rulebook.sha256}\` |`);
lines.push(`| Book | \`${plan.sources.book}\` |`);
lines.push(`| Prices | A: ${plan.sources.priceA}; B: ${plan.sources.priceB} |`);
if (row) lines.push(`| Record row | ${row.date} seq ${row.seq}, \`${row.hash}\` |`);
if (plan.keeperRun) lines.push(`| Plan run | ${plan.keeperRun.workflow ?? ''} ${plan.keeperRun.id} |`);
lines.push(`| Chain read | block ${plan.block.number} (${new Date(Number(plan.block.timestamp) * 1000).toISOString()}) |`);
lines.push('');

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`wrote DRAFT ${path.relative(ROOT, out)} (${lines.length} lines; draft sha256 ${sha256(fs.readFileSync(out))} — changes when the marker line is removed; anchor nothing from here)`);
