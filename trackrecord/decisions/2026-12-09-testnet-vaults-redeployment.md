# Testnet vaults — second redeployment to new addresses, 2026-12-08

**Decided:** 2026-12-08. **Written:** 2026-12-09 — the ledger's `effectiveFrom` is the date in the
file name. **Effective on chain:** 2026-12-08 06:50 UTC, the block of the last deployment below
(43,367,522). **Applies to:** the ten testnet vaults listed under "Old and new
addresses", on GIWA Sepolia (chainId 91342). No index rule, weight, threshold or schedule changes;
the baskets get one new contract value, the day band (below). The paper series and their anchors
continue unchanged.

## Why

The vault contracts were changed after the redeployment of 2026-10-21, and a deployed contract
cannot be changed, so each vault is deployed again at a new address. The comparison throughout this
document is with the code at the old addresses (the build pinned in decision
`2026-10-21-testnet-vaults-redeployment`), not with any intermediate build. In one sentence each:

- **A day band on reference prices.** Every reference price the keeper posts on a basket must stay
  within that basket's day band of the asset's day anchor, the price in force before that UTC
  day's first post. The band is fixed per vault at deployment (table below) and cannot be changed.
  The per-post band of 15% stays.
- **Auction losses are measured at yesterday's start price.** The loss of a fill, and the value
  that bounds a day's losses, are measured at a price fixed by an earlier UTC day's posts, not at
  the price the keeper posted last. That price must come from a post made no more than three UTC
  days before the fill. A held asset whose reference is stale, or that has no such price, counts
  as zero in the day's budget value, so the budget can only get smaller.
- **The guardian is always a separate address.** The contract refuses a guardian that is zero, the
  owner or the keeper, at deployment and in every later change of guardian, keeper or owner. On
  2026-10-21 only the deployment script checked this.
- **Value reads refuse to answer in the middle of a call.** The views that report a vault's value
  revert while a state-changing call into the same vault is in flight.
- **Index vaults stay closed to deposits after a keeper is appointed, until that keeper's first
  mark.**
- **A day's reference prices can be posted in one transaction** (`setRefPrices`).
- **Balance reads in the two valuations are isolated.** A constituent whose balance cannot be read
  counts as zero there, instead of making the valuation revert. Creation, redemption and removal
  still read balances directly.
- **A genesis creation clears the day's fixed supply**, so the next fill fixes a fresh budget.
- **The lock keeps its state in transient storage instead of storage**, and three loops over a
  basket's assets read each asset once. Against that, a basket now writes two price records per
  asset on each UTC day's first post, and a fill reads them. Gas per call has not been measured
  against the code at the old addresses.
- **A newer compiler.** solc 0.8.24 → 0.8.38. The Solidity project's published list of known
  compiler bugs, as read on 2026-12-09, lists 8 for 0.8.24 and 3 for 0.8.38
  (`ABIDecodeStaticArrayMemoryAliasing`, `OverlappingRecursiveStorageStructCopyCorruption`,
  `OverlappingRecursiveStorageStructCopyCorruptionViaIR`). None of the three applies to these
  contracts: the first concerns ABI coder v1, and these contracts use the default coder v2; the
  other two concern the storage copy of a recursive struct, and these contracts declare two flat
  structs (`Auction`, `RefAnchor`) and no recursive one.

## Old and new addresses

| Vault | Old address | New address | Creation tx | Block |
| --- | --- | --- | --- | --- |
| qX20 basket | `0xF532A8EF63216C6DB40dB0d620535f69364b698b` | `0x2B5A56986c23E09b01353b348e0AED06Bb07E173` | `0xc5e95f2a53bf1966faf8dd764e8f0c71bbf7e4ea5b722643867af9bf76621169` | 43,366,365 |
| qAI basket | `0xE65eaD3BBA5aD982B71186A5Dd5B72e12Ad26aF0` | `0x80aD2B159b4Fc6aba1FA78B54B4DeB7B15A679F5` | `0x09a04d1e12629e425e79806358f00efa1f773a48a1004e095cd86235fcbeea58` | 43,366,569 |
| qDEFI basket | `0x62737ed46a5cd950B8e41EC2782833C00aa383A0` | `0x78B870dDa8e3B4F26945Ab16AE5C788C9e1d5Dc5` | `0xe416533b6475548034d66c94d59ba0e4d62f3630c4008d623751a9c12f4e61b0` | 43,366,743 |
| qREV basket | `0x6591b7C12c736B9cF49949b44188730660E18Cd0` | `0x14255723AFaC6E2A228A666ADda0DBEC7D2Fe10b` | `0xfc1b352bc7e84cd2c499980ff4c8599fa5eba76b34fc35e62f6c0142f087ff65` | 43,366,931 |
| Triens basket | `0xa2cD3CEF22F26E5ad130d1D6Db01ebc0CEaa4F9C` | `0xf2d0cE8ea9d56d9dEDFCaeEED540228f3901C9eC` | `0x784e9153bab6d23691c3256051fe34de0a5f02bdaf264a4d783771c5c2463326` | 43,367,113 |
| Barbell basket | `0xa4DBAFfFbcbcFEaF5938640487Ddcb1Eff963162` | `0xe57F60dD9b77EF6590125254130b43D5258D7c3b` | `0x261fb488962de4269bd45f8daeff2705b63e4475e05ceaa6ff9b3a21059fdb2a` | 43,367,261 |
| qX20 tracking vault | `0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c` | `0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1` | `0xcd0d41486f2a0947caf9ae3cb50506e688a63ded6426e1118505f7ff11ea1edc` | 43,367,358 |
| qBTC2X mark vault | `0x8b0200B7e920a7fB06e94890d5Efb6aB7d2C1378` | `0x5BF317236845D11F6ADF88a8D052988718ea3eDC` | `0xffcd8cf29db3821cfdbb6d04833341ad7ff4c6784dbf5191760d076cf3e857b5` | 43,367,414 |
| qETH1.5X mark vault | `0x5F1FE9E18a2beeE8Bb4Ec6f15571d6ba4BbC19F6` | `0x6EE5da8535E224d2c0b5A2327F37Fb6414f4224C` | `0x273d3e0f4eb4f0d153eaa6e2b256e2df454e9f50a7b49f612d8b2df24aabf470` | 43,367,468 |
| qVOL display vault | `0xE927e645f139c240EFaa4b55F889CABF73508Bdc` | `0x0e9A12908FdAea2Aeb5e9953aCA2DEc3E6B66dBB` | `0x81170305c249917108c35bfbe63e78823df9264537a942a1e79d4c6ae5636ba7` | 43,367,522 |

The demo basket and the managed demo vault do not move.

**This supersedes** the vault addresses stated in decision `2026-10-21-testnet-vaults-redeployment`
(`trackrecord/decisions.jsonl`; sha256 `840ddcde969a2a9c573c1ce7b651f817e5dcf02799b233aec526678382b6feb5`,
anchored in tx `0x7b8987edc3d968315cedaac1082fbddde9aaabaa80dd8c2063dee2c48443c44a`) and in decision
`2026-10-22-qeth15-mark-vault` (sha256 `86dcad7cc30cf5e8d3c3ed5e8083b6eeb90069906a385c714e5b6f1e90da05e3`,
anchored in tx `0xd41930982a4080a5866e15dc0dc612a8b36f7c19b435ffd450e846e476af278e`). The note
`2026-10-23-qeth15-handover-date-note` stays true of the old qETH1.5X mark vault. This decision also
supersedes, in decision `2026-11-05-qvol-inception` (sha256
`e5700a74b757c3037d8c8b4a96090e79541488007a3cca474be16653805363e4`, anchored in tx
`0x11c49f82591c1ac73bf5e7624b1ab6a5d690dd82cefb490ad0a4cc5440e07887`), the statement that the qVOL
display vault runs the contract of 2026-10-21 with the runtime code hash of the qBTC2X mark vault
`0x8b0200B7e920a7fB06e94890d5Efb6aB7d2C1378`: from 2026-12-08 the four index vaults run the contract
pinned below, which is new code. That decision fixes the qVOL vault's parameters, not its address;
the new qVOL vault has the same test dollar `0xf70B2b744eE604728D661b7D07460843DBD1be76`, name, symbol
and deposit cap 0, and its guardian is set in the constructor instead of in a second transaction.
The series, their rulebooks and their index rules are unchanged; the vault addresses in the
keeper's settings change (below).

Decision `2026-11-13-qbtc2x-management-fee` states that the qBTC2X mark vault
`0x8b0200B7e920a7fB06e94890d5Efb6aB7d2C1378` runs a contract with no fee function. The new qBTC2X
mark vault also has no function or event that charges, accrues or pays a fee. The artifact the
mark-vault tool deploys from, `keeper/artifacts/QuadrixIndexVault.json`, now holds the new index
vault code (sha256 `ec17da412489b11cd40cccc42853906f0bd0b8dffb62090d4ce819a67788f351`, commit
`f8b446bde05d83ce644f3c12ed8b2fb4626736bc`); the sha256 pinned in that decision stays true of the
file at the commit that decision names.

## Order on the day

1. Deploy the ten vaults, 06:31 to 06:50 UTC, in one run; each transaction is sent only after the
   previous one succeeded. The guardian is set in each constructor. Bidding is opened on every
   new basket in its deployment run (a separate `openBidding()` transaction after the creation,
   before the genesis creation), as on the old ones. The qBTC2X and qETH1.5X mark vaults, whose old
   vaults had deposits open, are deployed with deposit cap 0.
2. The keeper posts the first reference prices and marks on the six baskets and steps the three
   index vaults that start at par to their levels, 07:34 to 07:36 UTC, each mark within the
   contract's 25% bound: the qX20 tracking vault 1.000000 → 0.760000 → 0.736246 (two marks),
   qBTC2X to 0.312074 (five marks), qETH1.5X to 0.439582 (three marks). The keeper's scheduled
   daily run marks the qVOL display vault from 11:02 to 11:03 UTC, in twenty steps of at most 25%,
   to 83.489763, the value of the line with seq 32 (last step tx
   `0xc262d00651ddd7f30c13efae777ec57bedfb31b0235f6ce8b84b802a74ffbf7c`, block 43,382,711). A
   person checks the first marks against the record and against each old vault's last mark before
   deposits open.
3. Deposits open on the qBTC2X and qETH1.5X mark vaults: the deposit cap goes from 0 to the old
   vaults' cap, 1,000,000 test dollars each (not a tested value), at 12:45:55 UTC (tx
   `0x2fbc383006475131a5145ebdd8682c81d894040aaf7b984476003f546f30afc6`, block 43,388,839) and
   12:46:49 UTC (tx `0xaaa95f8294c8c10bb793b143be11ee408a29e570bb3744568828c5f7751a6e60`, block
   43,388,893). The qVOL display vault's cap stays 0. The qX20 tracking vault stays paused, as the
   old one. Basket creation is in kind and reads no price, so it follows the old vault's setting
   from deployment.
4. Ownership of every new vault moves to the timelock: step one on 2026-12-08, 13:01 to 13:12 UTC,
   before this decision is anchored — the owner names the timelock as pending owner, and the
   timelock's proposer schedules the acceptance. In the same sitting the proposer schedules one
   batch on the timelock that closes the old vaults (next section). The timelock accepts no earlier
   than 72 hours after each scheduling transaction (2026-12-11 13:07:09 to 13:12:04 UTC).
5. The keeper's settings point to the new addresses (commit below). The site points to them from
   its deployment of 2026-12-09 05:49 UTC.

**This decision does not record the acceptances or the execution of the closing batch.** On the day
it is anchored, neither has happened. A note that follows this decision records them, with their
transactions and times.

## What stays with the old addresses

The old vaults stay on chain. **Redemption needs no key and is never closed.**

The owner of every old vault is the timelock, so closing them takes 72 hours as well. One batch,
scheduled on the timelock on 2026-12-08 13:20:36 UTC (tx
`0xfba2735879ebffd0ff7181d33274ad7f092ecff502ae6e73856ac697049567d2`, block 43,390,920, operation id
`0x1de2eda10c162cbcdfdbd6a434d11e33f96e56b16866a74e5696a359d156553a`), can be executed by anyone
from 2026-12-11 13:20:36 UTC. Its sixteen calls switch creation off (`setOpenCreation(false)`) and
set the per-transaction cap to 0 (`setPerTxCreateCap(0)`) on each of the six old baskets, and pause
deposits (`setDepositsPaused(true)`) on each of the four old index vaults. It does not touch
redemption.

**Until the batch is executed, the old vaults behave as before:** creation on the six old baskets
stays open to any address (per-transaction cap 10,000 shares), and deposits stay open on the old
qBTC2X and qETH1.5X mark vaults (cap 1,000,000 test dollars each), for a caller that goes to the
contract directly. The old qX20 tracking vault is already paused, and the old qVOL display vault's
cap is already 0.

**The marks of the old vaults stop at their last posted navPerShare:** qX20 0.627625, qAI 0.462964,
qDEFI 0.723307, qREV 0.782386, Triens 0.782535, Barbell 0.733275, the qX20 tracking vault 0.733048,
qBTC2X 0.312074, qETH1.5X 0.439582, qVOL 83.489763. The keeper's runs that started before its
settings changed posted these on 2026-12-08, between 07:14 and 07:17 UTC (the qX20 tracking vault at
02:15 UTC). A deposit made at an old mark vault after that is priced at that last mark, and so is
its redemption.

Nothing is moved for holders: a holder redeems in kind from the old basket and, if they choose,
creates in the new one with the same assets — one new share for each old share, less the creation
fee. Approvals given to an old address do not carry over.

**The record of the old vaults stays as it is.** Their marks are on chain and in this repository,
and they are not recomputed. `keeper/marks-qbtc2x.jsonl`, `keeper/marks-qeth15.jsonl` and
`keeper/marks-qvol.jsonl` each hold one line dated 2026-12-08 that marks the old vault (blocks
43,369,058, 43,369,067 and 43,369,082), followed by the lines of the same date that mark the new
one. `scripts/qx20-marks-from-chain.mjs` keeps the old qX20 tracking vault in its list, marked
superseded. The site's qX20 record page states: "The vault was redeployed on 2026-12-08 under the
redeployment decision of 2026-12-08."

## State of each new vault at deployment

- **Baskets**: the registry is the registry in force on the old vault at the deployer's redemption
  (table below), in the same order, with the same asset contracts. No registry change was pending
  and no auction was open on any old basket; the deployment refuses either. Genesis: 1,000,000
  shares to the deployer, backed by what 1,000,000 old shares held when the run read the old vault,
  just before the redemption (each asset rounded down), so **one new share holds what one old share
  held**. `navBase` is unchanged; the first mark continues the old vault's navPerShare, in steps of
  at most 15%. Reference prices are the old vault's and are not stamped. **No auction can fill on a
  new basket until the keeper has posted every asset's reference price on two UTC days**: the price
  a loss is measured at does not exist before then. The first posts were made on 2026-12-08, so no
  fill is possible before 2026-12-10 00:00 UTC. Creation and redemption do not wait for it. No
  auction, no pending registry change; the fee accrues from genesis.

  | Basket | Old shares redeemed by the deployer (tx) | Redemption block | Day band |
  | --- | --- | --- | --- |
  | qX20 | 998,148.823176967995198600 (`0xbd657cb97a800ece4dc6963a045afc96e14c45bc39976cbfb9f2020b311c3a7a`) | 43,366,362 | 20% |
  | qAI | 999,292.181406113715067161 (`0x5e53af337f95e1fdf8b63f29be430a5940486908b3196d1163f0eddcec1a8add`) | 43,366,566 | 25% |
  | qDEFI | 998,854.001761004222444619 (`0xf0e2e6ee3286498d1b8797f41282d03f0b6217ba904884b8ba70382d87ba4306`) | 43,366,740 | 25% |
  | qREV | 999,044.625820009019011955 (`0x00edaa45da40e12e3d3641db96445d1499bed9f5a5d75ea952b07e831d78fbe7`) | 43,366,928 | 25% |
  | Triens | 999,322.013106328063667590 (`0x3fdc543410f7ee056cebdcf4b02dde991986374afafbd0304a6ba42a0f287e0d`) | 43,367,110 | 20% |
  | Barbell | 999,448.634207136029673128 (`0xd884f369278d02279acb8cc066520079bf42a3f8acca1771f4667eb121175b93`) | 43,367,258 | 10% |

  The deployer redeemed its own old shares in kind in each basket to supply the new genesis,
  together with assets the deployer already held; no other holder's shares were touched.

- **New in this deployment — the day band.** It is a limit set by the owner on 2026-11-09, after a
  measurement of one year of daily moves of each basket's constituents. It is not a tested value.
  It bounds how far the keeper's reference prices can move in one UTC day, and it cannot be changed
  after deployment.
- **The December change of the qX20 registry** (one constituent out, one in) was not announced on
  the old qX20 basket. It will be announced on the new qX20 basket, under the seven-day registry
  delay, and is not part of this decision. On the day this decision is written, no registry change
  is pending on the new qX20 basket.
- **Carried over unchanged from each old vault** (every value re-read at the read-back block below):
  management fee qX20 0.50%, qAI 1.00%, qDEFI 1.00%, qREV 1.00%, Triens 1.00%, Barbell 0.50% a year
  (a ceiling: it can only go down; a price, not a tested value); per-transaction creation cap 10,000
  shares (not a tested value); creation open to any address (testnet); creation fee 0.10% (a price,
  not a tested value); per-fill loss limit 1%, daily loss budget 3%, reference age limit 3,600 s
  (none of the three a tested value). Both fee recipients are the keeper key, as on the old vaults.
- **Index vaults**: each starts at par 1.000000 and steps to its level (step 2). Deposit caps: the
  qX20 tracking vault 1,000,000 test dollars, paused; qBTC2X and qETH1.5X 0 until step 3; qVOL 0.

## Roles

Every role is held by the same address as in decision `2026-10-21-testnet-vaults-redeployment` (the
owner: after the acceptance).

| Role | Address | Who holds it | What it can do |
| --- | --- | --- | --- |
| Owner | the deployer key (the keeper key) until the timelock accepts; then timelock `0xC387f483A4a38C58c746b476340Be7F52b69090A`, the timelock that owns the old vaults | `TimelockController`, delay 72 hours, proposer `0xBd5AE28E60Cb8023c8F27546823b0b41eC4263e2` (a hardware key held by the owner, distinct from the keeper key and from the guardian key), execution open to anyone, no admin other than the timelock itself; any role change passes the same 72-hour delay | every setter, registry announcements, keeper and guardian appointment |
| Keeper | `0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902` | the keeper key (as on the old vaults) | marks, reference prices, auctions |
| Guardian | `0xE20FcC34cA4d20F6aD1b7dcbf4229eF5C36634A3` | a hardware key held by the owner | `disableKeeper` only |
| Fee recipient | `0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902` (carried over from the old vault, for both the management fee and the creation fee) | the keeper key | receives fee shares |
| Bidder | any address (one address, `0x3E54DC59A8fBC35983adAf273851dc2EdedD2439`, is also on the whitelist; the whitelist has no effect once bidding is open) | anyone | fills auctions (bidding open from the deployment run) |

| Vault | Transfer tx (`transferOwnership`) | Block | Scheduling tx | Block | Acceptance executable from (UTC) |
| --- | --- | --- | --- | --- | --- |
| qX20 basket | `0x91fe69f1748958db73b970473f3470a42944df19339464d72aedc5d9f8f116ec` | 43,389,797 | `0xd1728ceef97b9d591dcf9991c30fb22d041f0279253ccf1a89822f3df02b9457` | 43,390,113 | 2026-12-11 13:07:09 |
| qAI basket | `0xd5bb8272e7b16edfcb227dd425b776dfa446c9f25dd48d88d9e33290d6934402` | 43,389,806 | `0x94f2350b7c828ca17a9231662bbe7efc1832974651afc5cb6c3672934cfedaea` | 43,390,139 | 2026-12-11 13:07:35 |
| qDEFI basket | `0x473a5770f64bc3a51d2c014655c7ee5dd39474bf5136f101e06c1c4d71d7f477` | 43,389,815 | `0xf65dcde2eeb7562382e7baeb996132a3b0b90e8f382b19209073d79a510a8eac` | 43,390,171 | 2026-12-11 13:08:07 |
| qREV basket | `0x36dc5b0b52c95575866a253547ebe67a40fd9c6439629498ab19428f3586dbb4` | 43,389,822 | `0x76f6918effc824f6b38a66242810cbf7349f64cc6833bcd7ec47b127d84b3fee` | 43,390,241 | 2026-12-11 13:09:17 |
| Triens basket | `0xb93ac6a9ad41854ffd027295893da54f76b77b21b76459fb4677520b66e1fe29` | 43,389,830 | `0x196c07af13bcf447641ab289313a43f2131a215ae284b9ca98e5ab4abec23f0f` | 43,390,275 | 2026-12-11 13:09:51 |
| Barbell basket | `0xcc3199154a2392f6961dd9e2cf442f1cd961bd76da5b1bea9be81d1a1028f7d1` | 43,389,838 | `0x7c05370fc435998ea985ed8b7b11d977252bc4acfce84ca8153d12f4867792bf` | 43,390,304 | 2026-12-11 13:10:20 |
| qX20 tracking vault | `0x8672503943c7d9f9ad308d1893b05761ec617a5de29b22b97dfe8469b177124e` | 43,389,845 | `0x917065c61297abe6f811e377646e32648f9615458275011f31dc4e0466c2c052` | 43,390,334 | 2026-12-11 13:10:50 |
| qBTC2X mark vault | `0xcd6953a72bd50f161e8309bd99b6abbacfa9141e236a9c0e85f3ebf724420207` | 43,389,851 | `0x221256cef7290a8b2140c5c62509b1476dfc16aa78b4da2bf63bcc14c0afd85a` | 43,390,363 | 2026-12-11 13:11:19 |
| qETH1.5X mark vault | `0xe34a2a7d732d6d820c46bd4b14cfc9c8dd04d7c4a7b6bbcb08089989319867b6` | 43,389,858 | `0xfa489af7a5ef3dd0b263983c9e0dd56166a23f35111c9e7c3317bedcb74b2dcf` | 43,390,384 | 2026-12-11 13:11:40 |
| qVOL display vault | `0xa18bf9deefa4a27c97adcf168b153e44bf663ecf5e233a8015d9d76a4eead5b9` | 43,389,865 | `0x2dac2c12c87733d638b7f6e9bf985da72874273fb1de48359ebe92f940add7db` | 43,390,408 | 2026-12-11 13:12:04 |
| Closing batch (ten old vaults) | — | — | `0xfba2735879ebffd0ff7181d33274ad7f092ecff502ae6e73856ac697049567d2` | 43,390,920 | 2026-12-11 13:20:36 |

Operation ids, in the same order: `0xcedd273ba7442dbea8ba0f7288d7c6f348af9c3dcd88c7c61bf467409bd439af`,
`0xb27ccfdb8cc9b7394652afd6554f3ba28d33407ce87cc69c038ef7e7e0129dc6`,
`0x9d3c76484385f433fdfc4e64531c9d047b78655be6bf7c03e6af72526b41b316`,
`0x70dc69cae97a32985cbb92521911a0685e65cf63c1230fc4d2ed0cb86b3ae166`,
`0x21b3e2e1edc0fc9f0824b4abf411d692b5c8b608bd8d5bd3b5cf815bb3eabed8`,
`0xc7d1230d8e69a10cccf09342a2e9c314d92a409dda128e2232f858d8e88bac44`,
`0xf93fbc8f77c4d4dcd050c3c1fec72bc74f29b87fdb760806c2c2ba733a64ce75`,
`0x53bd8ba10d6cde10be2e42ff3a5309bcce4398590065764c7cb1edb5394440eb`,
`0x2cea803db4bd4c28371eb58ceac85686622ca822fb104da3ff6b871ed142f6ce`,
`0x86c6377d48e44f88aaa86a06d8bd2f653f693866df63202279aa6360dd22a799`, and for the closing batch
`0x1de2eda10c162cbcdfdbd6a434d11e33f96e56b16866a74e5696a359d156553a`. Each acceptance calls
`acceptOwnership()` on its vault with value 0; every scheduling uses the delay 259,200 s.

**The timelock delay, 72 hours, is an owner decision, not a tested value** (as stated on
2026-10-21). The value was chosen to cover a weekend. This handover runs from Tuesday to Friday; it
does not span a weekend. Until step 4 completes the owner of each new vault is the deployer key;
step 4 completes only when the timelock itself executes the acceptance.

Read back after deployment at block 43,366,443 (qX20), 43,366,621 (qAI), 43,366,802 (qDEFI),
43,366,992 (qREV), 43,367,167 (Triens), 43,367,292 (Barbell), 43,367,360 (qX20 tracking vault),
43,367,414 (qBTC2X), 43,367,468 (qETH1.5X) and 43,367,522 (qVOL): `owner()`, `pendingOwner()`,
`keeper()`, `guardian()` (≠ 0, ≠ keeper, ≠ owner), `getMinDelay()` = 259,200, caps, `biddingOpen()`
true and `refDayBandBps()` on every basket, registry length and order, reference prices, runtime
code hash.

## What behaves differently

1. **Reference posts on a basket can be refused for the day band** (`RefDriftTooLarge`), in
   addition to the per-post band.
2. **A fill is refused while either of its two assets has no start-of-yesterday price**
   (`StaleAnchor`): on a new vault until the keeper has posted on two UTC days, and later whenever
   that price comes from a post more than three UTC days old. The keeper's daily run posts every
   registry asset, also at an unchanged price.
3. **Losses are counted at yesterday's start price**, so a market move since then counts as loss
   even for a fill at today's price: a trade of 20% of the vault's value after a 5% move uses one
   percentage point of the 3% daily budget.
4. **The day's budget leaves out** every held asset whose reference is older than the reference
   age limit or that has no start-of-yesterday price.
5. **`portfolioValueAtRef()` and `curveFactorBps()` on a basket, `totalAssets()` and
   `pricePerShare()` on an index vault revert while a call into the vault is in flight.**
6. **A guardian that is zero, the owner or the keeper is refused** (`GuardianNotDistinct`) by the
   constructor and by `setGuardian`, `setKeeper`, `transferOwnership` and `acceptOwnership`.
7. **Index vaults refuse deposits from `setKeeper` until that keeper's first mark**
   (`KeeperDisabled`). Redemption continues at the last mark.
8. **A genesis creation (supply 0) clears the day's fixed supply**, so the next fill fixes a fresh
   budget.
9. The lock's state does not outlive the transaction.

The keeper's basket code was changed before the deployment for the day band (commit
`b1b1d436490351cedbd4dc16318ac6499b636647`, 2026-12-07): each UTC day it posts every registry
asset's reference price in one transaction, and it posts a price outside the day's window at the
band's edge, the rest on the next UTC day's run. On the day, commit
`728e8b74a58098bd5a1cfa5d64f80308a0d4b7ce` made a re-posted qAI mark priced like the daily one.
Neither changes an index rule.

## Public interface changes

- Basket: new `setRefPrices(address[],uint256[])`, `refDayBandBps()`, `refAnchor(address)`,
  `refAnchorPrev(address)`; errors `GuardianNotDistinct`, `RefDriftTooLarge`,
  `RefDayBandOutOfRange`, `StaleAnchor(address)`, `DuplicateAsset(address)`. The constructor now
  takes the guardian (after the keeper) and the day band (last). The constructor arguments of each
  vault are in its creation transaction.
- Index vault: new `awaitingFirstMark()`; error `GuardianNotDistinct`. The constructor now takes
  the guardian (last).
- Nothing else is added, removed or changed. For the index vault this is a comparison of the
  build's ABI with the ABI of the old artifact (`keeper/test/fixtures/deploy-mark-vault/QuadrixIndexVault-before-2026-12-08.json`
  in this repository, sha256 `c32bb1b1ff3ec7858cce1a6ababc073290b58ede04c17292a9b2fff56666edeb`).
  For the basket it is a comparison of the build's ABI with the declarations in the old source. No
  separate ABI diff file is published with this decision.

## Build

Source: site repository (private), commit `5c0dfc8a0d4dace197617ca6f5561e034228d8a9`; basket vault
source sha256 `224fb7854eefdce172d1bfa3bb344620bf37da56cc3cc99412e3837fdabbcd02`, index vault source
sha256 `ccce57a4f0d5cd50df06536ae6f9e8c42476767061b188a2b6c5d4a6f8256359`. Compiler solc 0.8.38,
OpenZeppelin Contracts 5.6.1, optimizer 200 runs, EVM cancun. Runtime size: basket 18,632 B, index
vault 6,433 B. Deployed runtime code hash per vault: the day band is an immutable of the basket, so
baskets with different bands have different hashes — qX20 and Triens (20%)
`0x40734ee1abd31c8b8190648cb2d2db1fcab62d06561fdd0320893e832467966a`, qAI, qDEFI and qREV (25%)
`0x0fdd75b06f64906bcfd340c60b473867325aa5e1374dc2dc3200836f2d6433ec`, Barbell (10%)
`0x3bd13c5e3ae70e086d7e94a377c6c80001bef622d941ea8d662e923574365a26`; the four index vaults
`0x0b6fe705a7dfa03980018d1313d0c3e2aad3442597e9f84da22644e216740347`. Each is equal to the build
byte for byte, immutables included. The code at the old addresses has the hashes pinned in decision
`2026-10-21-testnet-vaults-redeployment` (basket
`0x7b8a1bc7afbfbd883f9f0469bf00592816821826c7d3d6b0a27d412690d92656`, index vault
`0x4d17aa8972b680808e9d371b4e3caba9603145bca7017278f6186bfe392b3b17`), also for the qETH1.5X and
qVOL vaults deployed later. Deployment script sha256
`e82c15648ed34e02ebde82a95b949056e5b9d404475225260b55f1c43cb8cd92`; it reads each old vault and
asserts the new one in simulation, before anything is sent, and the chain state is read back after
each run. Closing batch script sha256
`c90fd488cac8ff060635297107e9fd5dca9185e6144599f3747494bffc5058c6`; the batch is fixed by its list
of targets, so the operation id that is scheduled is the one that is executed. On 2026-12-09 the
contract sources, the deployment and closing batch scripts and the build settings on the site
repository's main branch were the same as at this commit.

## Rulebooks and verifier

The vault address is part of five basket rulebooks and the qX20 rulebook, and of the keeper's mark
vault registry, so their files change; nothing else in them does.

| File | sha256 before this change (record repository commit `cf647428ae612dd4dd3445d6b1055412ec59e733`) | New sha256 (commit `143ef6b03314f4a84a2b061b2a155b8571d3eab8`) | Keys changed |
| --- | --- | --- | --- |
| `keeper/rulebooks/qx20.json` | `ad805c9828eb8e05b15a8a37bac8783c6b575f90a266f09052a27d6ff870e988` | `7dfd518d5a2bff937d0530cbd162b729199813d4b674eb3b4f8e9bf83a1d519e` | `basket.vault`, `marking.navTracker.vault` |
| `keeper/rulebooks/qai.json` | `9ffde9c0bd0a6d8136e134740ea8ffefe5236f01536aae5cded5e02e8634d809` | `fda4c4faff66c05dc7363655b5121c49228459f71030c2c3cdc6cd297908eaab` | `basket.vault` |
| `keeper/rulebooks/qdefi.json` | `eb5431c3595f8ac22dd7cd65c6b10f708151668b648e9ed6a3ea5259f9d4ae06` | `38f07aca79fa661cd917139cd620b8557461e564e082d5083c96821849720d92` | `basket.vault` |
| `keeper/rulebooks/qrev.json` | `3a4a785c9b3300307781e41cc204cbd57f357f6d2cbc42845f6fc56aff971a21` | `0903fff2af2a6b35cd8c5dab51ccdf5dc7a41331be0afed9e0113eddf6103a33` | `basket.vault` |
| `keeper/rulebooks/triens.json` | `78af0c79b71d12166d7f89a91ec0caac908c38ecdcabb5ef37d40459d7b81877` | `6fdae9ecbf930cce987c757f8f22b935e77af423f4e17ecae18469e8c11c1b9b` | `basket.vault` |
| `keeper/rulebooks/barbell.json` | `725fb195e940767473984343948d7d74ed8fdff87285e4d2969d78d4936ff203` | `f0ae918d5789a6707a7a7d725c5e41fa456e584cc9e01b15fb5aa0869edb9295` | `basket.vault` |
| `keeper/leverage-vaults.json` | `1b645afae25552d5420aa821d4f0983b0ecdce6d2fe04ed4cf31cc6ae9c77b3b` | `c7fdd8077cf15395b8a8d8344d5b23fb3bff22cc63570b652d90714717aaa53c` | `address`, `deployTx`, `block` of `qbtc2x`, `qeth15`, `qvol` |
| `keeper/update-nav.mjs` | `e5744d0d0b80bb64fdaa9fea0ed10594437b3e6b9daa9421d6d86a4195ebf96e` | `cc0c3278baa65db91a957b4c89dad16db2e633cb61e4f3870291fafcec0edff6` | `VAULT` |
| `scripts/qx20-marks-from-chain.mjs` | `83e35038efa3e1be596e931c157c6cf3070c5472d4275ed004488693c9c31593` | `7afa052e8e968fcbeefa5be5f0d8b40e834a4211e4a7f5719a2a44262ee812ee` | `VAULTS` (old tracking vault marked superseded, new one added) |
| `scripts/verify.mjs` | `3b20cb71dffa61cc3f9e3a99b933606ee2bd1b316039673889cbd233521ccfa0` | `bdf0175cc255f5bc2b3c0405b604731d61f37bc45a89689f0b6c570b8cbe1a02` | `QX20_VAULTS` (new tracking vault added) |

The six rulebook values before this change are the new values pinned in decision
`2026-10-21-testnet-vaults-redeployment`. The other four files were changed by other commits after
that decision; the values it pins stay true of those files at the commit it names, and the same
holds for every earlier decision that pins one of these files at a named commit.

The new values are those of commit `143ef6b03314f4a84a2b061b2a155b8571d3eab8`, made on the record
repository's working branch after the deployments were read back. That commit reached the main
branch unchanged, by a fast-forward with no merge commit, before this decision was committed. Later
commits do not change these ten files. The work order for the December qX20 registry change,
`keeper/pending-registry-qx20.json`, was pointed at the new qX20 basket by commit
`963fe527a5e2da8439dc77b728f92fed47b8d279`.

`basket.navBase` does not change (one new share holds what one old share held).

## Tested, and not tested

- Tests: 545 run, 0 failed, including 26 tests of the deployment script, 9 of the closing batch and
  10 of the handover, in the site repository's CI on commit
  `8d0f6bc622a75ed34c378c2b008513f5c40fbd61`, whose contract sources, contract scripts, tests and
  build settings are identical to those of the commit above.
- Rehearsals on forks of GIWA Sepolia, each with the same contract sources and scripts as the
  commit above: 2026-11-28, at block 42,531,358, and 2026-12-07, at block 43,275,384 — the ten
  deployments and their read-backs, step one of the handover, the scheduling of the closing batch,
  the refusal of an early execution, and, 72 hours later on the fork, the ten acceptances and the
  closing batch. 2026-12-07, at block 43,276,896: the scripts that build the handover and closing
  transactions, with the signing keys impersonated on the fork. On 2026-12-08, 04:45 to 04:51 UTC,
  a simulation of the ten deployments against the live chain state, with nothing sent. The keeper's
  day-band code was rehearsed on a fork on 2026-11-29 (`docs/rehearsals/keeper-dayband-fork-2026-11-29.md`
  in this repository). Not rehearsed on a fork: the first marks, the deposit opening, the
  hardware-key signatures and the site change.
- Not tested, new in this deployment: the day band of each basket (10%, 20% or 25%) — a limit set
  by the owner (above); the range a day band may take, 1 to 5,000 bps; and the age limit of the
  price a loss is measured at, three UTC days.
- Not tested, in force before this document and unchanged by it: the per-fill loss limit of 1% and
  the daily loss budget of 3% (what they are measured at changes, above; their values do not), the
  reference age limit of 3,600 s, the per-post band of 15% on basket marks and reference prices,
  the index vaults' bound of 25% per mark, the seven-day registry delay, the per-transaction
  creation cap of 10,000 shares, the deposit caps of the index vaults (1,000,000 test dollars on
  the qX20 tracking, qBTC2X and qETH1.5X vaults; 0 on qVOL), the limit of 32 assets per registry
  and the ceiling on any reference price, 10^30 (USD × 1e18 per base unit). The management fees
  and the 0.10% creation fee are prices, not tested values; the 72-hour timelock delay is an owner
  decision (above).
- **Not closed by this change** (stated so that nobody relies on it):
  - A wrong first reference price that the keeper then posts in band on two UTC days becomes the
    price losses are measured at, and an auction can then drain at that price with no loss counted.
  - The day band resets each UTC day: a walk of reference prices that the guardian has not stopped
    within 24 hours moves up to one day band a day, and after the stop the walked price stays the
    loss price until two UTC midnights after the reference is back at market.
  - A UTC midnight lets two daily budgets be spent close together (at most about twice the daily
    budget in total). A rolling budget has no code specification yet.
  - Read-only re-entrancy is narrowed, not closed: the four value views above revert inside a call;
    other reads, such as stored marks and balances, still answer.
  - Index vaults: after the guardian stops the keeper, redemptions continue at the stopped mark; a
    keeper that simply stops posting leaves deposits open at the last mark.
  - For the 72 hours before the closing batch can be executed, the old vaults accept creation and
    deposits from a caller that goes to the contract directly (above).
  - Creator side: `create` takes no minimum of shares out, no deadline and no registry hash, so a
    creator's only bound is the amounts it sends and approves.
  - Bidder side:
    - `fill` takes no maximum payment and no deadline, so a bidder's only bound is the allowance it
      gives; give an allowance equal to the quote for each fill.
    - A quote is not frozen while an auction is open: a keeper reference post or an owner policy
      change moves the price of an open auction.
    - An auction opened before an asset's removal that buys that asset stays fillable until the
      keeper cancels it.
    - After a sequencer halt, a re-mark held back by the per-post band or the day band is fresh but
      wrong, and a bidder can take the gap to the market price.
  - Reference price unit: unchanged (USD × 1e18 per base unit).
- No external audit. Testnet only; the vaults hold test assets.

## Pinned

| Repository | Commit pinned |
| --- | --- |
| quadrix-track-record (keeper settings for the new addresses) | `143ef6b03314f4a84a2b061b2a155b8571d3eab8` |
| quadrix (site, private — contract source, deployment script, closing batch script and tests) | `5c0dfc8a0d4dace197617ca6f5561e034228d8a9` |
