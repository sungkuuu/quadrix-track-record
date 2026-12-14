# Testnet vaults — the ten acceptances and the closing batch of the 2026-12-08 redeployment, executed on 2026-12-14

**Written:** 2026-12-14. **Effective:** 2026-12-14 — the ledger's `effectiveFrom` is the date in the file name; nothing
in any vault changes on that date or because of this document. **Records:** the eleven timelock transactions executed on 2026-12-14
between 06:06:48 and 06:09:07 UTC, and, for the time before them, what the chain shows on the twenty vaults, on GIWA
Sepolia (chainId 91342). All dates and times are UTC.

## What this document records

Decision `2026-12-09-testnet-vaults-redeployment` (`trackrecord/decisions.jsonl`; sha256
`54a24f39ee23a5e93738d2512661f464851dd733ece40a93d949c1ac9f7386b7`) states, under "Order on the day", after step 5: "This
decision does not record the acceptances or the execution of the closing batch. … A note that follows this decision
records them, with their transactions and times." This document is that note. It records:

1. the ten timelock acceptances that complete step 4 of that decision for the ten new vaults;
2. the execution of the closing batch on the ten old vaults;
3. that both were executed later than the earliest time the timelock allowed, and what the chain shows for the time
   between;
4. the state of the new and old vaults after both.

The decision file is unchanged. Anchored documents are not edited; this note is anchored beside it.

## 1. The ten acceptances

Each transaction calls `execute` on the timelock `0xC387f483A4a38C58c746b476340Be7F52b69090A` with target the vault,
value 0, payload `acceptOwnership()` (`0x79ba5097`) and predecessor 0. Each has receipt status 1 and emits one
`CallExecuted` with the operation id below. All ten were sent by the keeper key
`0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902`; execution on the timelock is open to any address. "Executable from" is
the block time of the scheduling transaction named in the decision plus the delay of 259,200 s.

| Vault | New address | Operation id | Executable from | Execution tx | Block | Executed |
| --- | --- | --- | --- | --- | --- | --- |
| qX20 basket | `0x2B5A56986c23E09b01353b348e0AED06Bb07E173` | `0xcedd273ba7442dbea8ba0f7288d7c6f348af9c3dcd88c7c61bf467409bd439af` | 2026-12-11 13:07:09 | `0x7a412b80bc2dbb6205850b7a69cd245e52eeed3d1fc3c571c722e9944ebf4a9f` | 43,883,372 | 2026-12-14 06:08:08 |
| qAI basket | `0x80aD2B159b4Fc6aba1FA78B54B4DeB7B15A679F5` | `0xb27ccfdb8cc9b7394652afd6554f3ba28d33407ce87cc69c038ef7e7e0129dc6` | 2026-12-11 13:07:35 | `0x8fa66218ebec49ad2ab12042c1a0e771607ed8a1273acebd334f268524ab9578` | 43,883,383 | 2026-12-14 06:08:19 |
| qDEFI basket | `0x78B870dDa8e3B4F26945Ab16AE5C788C9e1d5Dc5` | `0x9d3c76484385f433fdfc4e64531c9d047b78655be6bf7c03e6af72526b41b316` | 2026-12-11 13:08:07 | `0x88f24bbf5f1d9a1ac002daf3bc26a1c95eceaf4656c9377d033583941bda8785` | 43,883,388 | 2026-12-14 06:08:24 |
| qREV basket | `0x14255723AFaC6E2A228A666ADda0DBEC7D2Fe10b` | `0x70dc69cae97a32985cbb92521911a0685e65cf63c1230fc4d2ed0cb86b3ae166` | 2026-12-11 13:09:17 | `0x63fcadcbc437e45ce921d3830932cd4b9f5fcdbe92ef028eb761a099b3cc0530` | 43,883,395 | 2026-12-14 06:08:31 |
| Triens basket | `0xf2d0cE8ea9d56d9dEDFCaeEED540228f3901C9eC` | `0x21b3e2e1edc0fc9f0824b4abf411d692b5c8b608bd8d5bd3b5cf815bb3eabed8` | 2026-12-11 13:09:51 | `0x1f79e0aa96ba98085adff632e00be9751367eb97ccb73a3e3d7cd24b5380d423` | 43,883,400 | 2026-12-14 06:08:36 |
| Barbell basket | `0xe57F60dD9b77EF6590125254130b43D5258D7c3b` | `0xc7d1230d8e69a10cccf09342a2e9c314d92a409dda128e2232f858d8e88bac44` | 2026-12-11 13:10:20 | `0x8c31b2a82bfa9f5449012750cf87cf5f556994ca41ee064b96e1eae7bce385be` | 43,883,404 | 2026-12-14 06:08:40 |
| qX20 tracking vault | `0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1` | `0xf93fbc8f77c4d4dcd050c3c1fec72bc74f29b87fdb760806c2c2ba733a64ce75` | 2026-12-11 13:10:50 | `0x66acbe019ad4f25f08b086fb2667f66dfbd21dea65a7ca3146f8368c0d951b6d` | 43,883,412 | 2026-12-14 06:08:48 |
| qBTC2X mark vault | `0x5BF317236845D11F6ADF88a8D052988718ea3eDC` | `0x53bd8ba10d6cde10be2e42ff3a5309bcce4398590065764c7cb1edb5394440eb` | 2026-12-11 13:11:19 | `0xd7733eb99bbce53d3f13eed332e616f9bb607a9e44b14ebb9866b438578d1f81` | 43,883,418 | 2026-12-14 06:08:54 |
| qETH1.5X mark vault | `0x6EE5da8535E224d2c0b5A2327F37Fb6414f4224C` | `0x2cea803db4bd4c28371eb58ceac85686622ca822fb104da3ff6b871ed142f6ce` | 2026-12-11 13:11:40 | `0x6537ac50017fb6789a5203943d343556e592ceb4ef5f47f9e68c735bc5489b61` | 43,883,425 | 2026-12-14 06:09:01 |
| qVOL display vault | `0x0e9A12908FdAea2Aeb5e9953aCA2DEc3E6B66dBB` | `0x86c6377d48e44f88aaa86a06d8bd2f653f693866df63202279aa6360dd22a799` | 2026-12-11 13:12:04 | `0x81cc7a435fb1ff4418376d5aa4c0a64be7d25fb3e06fa675562b4e2d1eb76054` | 43,883,431 | 2026-12-14 06:09:07 |

With these ten transactions, step 4 of the decision is complete: the timelock itself executed each acceptance.

## 2. The closing batch

- Operation id `0x1de2eda10c162cbcdfdbd6a434d11e33f96e56b16866a74e5696a359d156553a`, scheduled in
  `0xfba2735879ebffd0ff7181d33274ad7f092ecff502ae6e73856ac697049567d2` (block 43,390,920, 2026-12-08 13:20:36),
  executable from 2026-12-11 13:20:36.
- Executed by `executeBatch` on the timelock in `0xb30931bb9129f27cb7fe1a73399007c8a01d8ba96ed595810824be551658ae49`
  (block 43,883,292, 2026-12-14 06:06:48), sent by the keeper key `0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902`.
  Receipt status 1; 16 `CallExecuted` events, all with the operation id above.
- The sixteen calls, as decoded from the transaction input, each with value 0: `setOpenCreation(false)` and
  `setPerTxCreateCap(0)` on each of the six old baskets, and `setDepositsPaused(true)` on each of the four old index
  vaults. No call touches redemption.

The ten old vaults after the batch (read at block 43,885,871, 2026-12-14 06:49:47; the values are the same at block
43,883,293):

| Old vault | Address | Value read |
| --- | --- | --- |
| qX20 basket | `0xF532A8EF63216C6DB40dB0d620535f69364b698b` | `openCreation()` false, `perTxCreateCap()` 0 |
| qAI basket | `0xE65eaD3BBA5aD982B71186A5Dd5B72e12Ad26aF0` | `openCreation()` false, `perTxCreateCap()` 0 |
| qDEFI basket | `0x62737ed46a5cd950B8e41EC2782833C00aa383A0` | `openCreation()` false, `perTxCreateCap()` 0 |
| qREV basket | `0x6591b7C12c736B9cF49949b44188730660E18Cd0` | `openCreation()` false, `perTxCreateCap()` 0 |
| Triens basket | `0xa2cD3CEF22F26E5ad130d1D6Db01ebc0CEaa4F9C` | `openCreation()` false, `perTxCreateCap()` 0 |
| Barbell basket | `0xa4DBAFfFbcbcFEaF5938640487Ddcb1Eff963162` | `openCreation()` false, `perTxCreateCap()` 0 |
| qX20 tracking vault | `0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c` | `depositsPaused()` true (it was already true before the batch), `depositCap()` 1,000,000 test dollars |
| qBTC2X mark vault | `0x8b0200B7e920a7fB06e94890d5Efb6aB7d2C1378` | `depositsPaused()` true, `depositCap()` 1,000,000 test dollars |
| qETH1.5X mark vault | `0x5F1FE9E18a2beeE8Bb4Ec6f15571d6ba4BbC19F6` | `depositsPaused()` true, `depositCap()` 1,000,000 test dollars |
| qVOL display vault | `0xE927e645f139c240EFaa4b55F889CABF73508Bdc` | `depositsPaused()` true, `depositCap()` 0 |

The owner of each old vault is still the timelock `0xC387f483A4a38C58c746b476340Be7F52b69090A`.

## 3. Later than the earliest time

The acceptances could be executed from 2026-12-11 13:07:09 to 13:12:04, and the closing batch from 2026-12-11
13:20:36. They were executed on 2026-12-14: the closing batch at 06:06:48, the acceptances from 06:08:08 to 06:09:07.
The closing batch was executed 2 days 16 hours 46 minutes 12 seconds after its earliest time; each acceptance between
2 days 16 hours 57 minutes 3 seconds and 2 days 17 hours 0 minutes 59 seconds after its earliest time.

In that time, as the decision describes for the period before the batch:

- **New vaults.** The owner of each of the ten new vaults was the keeper key `0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902`
  and its pending owner the timelock: `owner()` and `pendingOwner()` read so at blocks 43,649,312 and 43,883,291 on
  all ten.
- **Old vaults.** Creation stayed open on the six old baskets (per-transaction cap 10,000 shares) and deposits stayed
  open on the old qBTC2X and qETH1.5X mark vaults (`depositsPaused()` false, cap 1,000,000 test dollars each), as the
  decision states under "Until the batch is executed, the old vaults behave as before". `openCreation()` true and
  `perTxCreateCap()` 10,000 shares on the six, and `depositsPaused()` false on the two, read so at block 43,883,194
  (2026-12-14 06:05:10); on the old Barbell basket and the two old mark vaults also at block 43,649,312,
  before that time began.

What the chain shows for that time. The logs of the ten old vaults and of the ten new vaults were read with
`eth_getLogs` over block ranges of at most 10,000 blocks:

- **Old vaults, blocks 43,650,120 (2026-12-11 13:20:36) to 43,883,292 (the closing batch).**
  - The four old index vaults: no `Deposit` event and no event of any kind other than the `DepositsPaused(true)` of
    the closing batch.
  - Five old baskets (qX20, qAI, qDEFI, qREV, Triens): no `Created` event and no event of any kind other than the
    `OpenCreationSet(false)` of the closing batch.
  - The old Barbell basket: 20 `Created` events, on 2026-12-13 between 03:49:26 and 04:16:15, from 20 different
    addresses, none of them the keeper key, the guardian, the timelock's proposer or the whitelisted bidder. Each
    creation was in kind, of about 8.05 shares after the creation fee. Each of the 20 addresses redeemed in kind the same number of shares
    it had received, between 03:49:30 and 04:16:21 the same day (20 `Redeemed` events). These 40 transactions also emit the `ManagementFeeAccrued` and `Transfer`
    events of each creation and redemption; the old Barbell basket has no other event in the range except the
    `OpenCreationSet(false)` of the closing batch. At block 43,883,292 the
    old Barbell balance of each of the 20 addresses is 0. The 40 transactions are listed below.
- **New vaults, blocks 43,649,313 (2026-12-11 13:07:09) to 43,883,431 (the last acceptance).**
  - No event of a function that only the owner can call: no `OpenCreationSet`, `MgmtFeeLowered`, `MaxRefAgeSet`,
    `BiddingOpened`, `KeeperSet`, `KeeperUpdated`, `GuardianSet`, `DepositCapUpdated`, `DepositsPaused`,
    `RegistryChangeAnnounced`, `OwnershipTransferStarted`. The only ownership events are the ten
    `OwnershipTransferred` of the acceptances in section 1.
  - On the six new baskets, the owner-only values that change without an event — `perTxCreateCap`, `feeRecipient`,
    `creationFeeBps`, `creationFeeRecipient`, `maxFillLossBps`, `dailyLossBudgetBps` — and `mgmtFeeBps` read the
    same at blocks 43,649,312 and 43,883,431 (after the last acceptance). Two owner-only lists, `isAP` and `isBidder`, are mappings that change
    without an event; they were not read.

Creations and redemptions on the old Barbell basket `0xa4DBAFfFbcbcFEaF5938640487Ddcb1Eff963162`, 2026-12-13 (shares
created = shares redeemed, in each row):

| # | Creation tx | Block | Time | Redemption tx | Block | Time | Shares |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `0x79e35224e5952dea075789e9ad9564eb1af71d36656f4b62016d486177493db9` | 43,788,650 | 03:49:26 | `0x4897530be7997d8bc765d83a0f0604fde0391a9b0ecaf01c1aa2b30abc5b6cc3` | 43,788,654 | 03:49:30 | 8.052394481415373989 |
| 2 | `0x3f3adfe4071271622ce9ce1521359828c32ecba472047d38b34b26060d48eed4` | 43,789,128 | 03:57:24 | `0x8e8c8145572ad81a6fe51f1e05114e1af21a16e8a3904b5ca294b60143c02292` | 43,789,498 | 04:03:34 | 8.052395091677184764 |
| 3 | `0x664209ead0075c90298aa12b663ed63fbc1d3a3c2bc5a7e95d13601764477acd` | 43,789,175 | 03:58:11 | `0x41e1e5cb2ffd657461a32a09136c0ee798c4ea63c696543ccf348aa99fafff93` | 43,789,180 | 03:58:16 | 8.052395151682032879 |
| 4 | `0xe7ffaaf2493fc2f0699ef851ccc7ddab89d1029f799c0001ac1458cfa296d713` | 43,789,273 | 03:59:49 | `0x5ec32bea5df75643c40dd3883868e47e34a5af7b6fd8fd48382a1da6e521605f` | 43,789,278 | 03:59:54 | 8.052395276798428611 |
| 5 | `0xe900984f3fb971f1c3b64bb070483a2d4e0a42a5dd0d8b3d1ed88e9a0a978375` | 43,789,303 | 04:00:19 | `0x619ab271a25c436231e544047e5b76ec29eabeccd0123a39625dadd93fc29726` | 43,789,308 | 04:00:24 | 8.052395315099365091 |
| 6 | `0xed998716b07e2b1dacc210b3925236acac117c1de7f1801d78d7e911d84b6642` | 43,789,358 | 04:01:14 | `0xb34c9907eb35db06a70c5c421d8319f96ef3c433872e8ad7286b485af8443106` | 43,789,823 | 04:08:59 | 8.05239538531770043 |
| 7 | `0x9974119e76aac90857e3a890525c41bc0a99c41281c32f2ecd214e1bd246f515` | 43,789,406 | 04:02:02 | `0x9961e3093a26ab6ead8dedf4cbb83abcb7cd0c411c8d13ec438b7859cd25813d` | 43,789,411 | 04:02:07 | 8.052395446599254654 |
| 8 | `0x744ee96d825e90706d4d223cdd6b2531e90c00d6c554b9d2d2bbed72c8836012` | 43,789,515 | 04:03:51 | `0xfe6625867cfa5056c6fa1ef48a3ca6fe6fffcc955281e8e45249efd62b630c73` | 43,789,520 | 04:03:56 | 8.052395585759293064 |
| 9 | `0xdf2ce912ac0c92ba91655db4706813dd687e36e5c5b33af0f6426e1efbdfb8c5` | 43,789,640 | 04:05:56 | `0x8c3096bee2035a4958f24ae9fb9f5e736d3beb76df3b0000d5c720feb3503b1e` | 43,789,644 | 04:06:00 | 8.052395745346615965 |
| 10 | `0xcd53f70caa6e2f30a20af400079d8451699968fb14d337a69f8337ce2be35b4a` | 43,789,662 | 04:06:18 | `0x921cae21e616c7ce468f5ffbb5dbad94936522e46022fe7f8295460a2d7fe11e` | 43,789,670 | 04:06:26 | 8.052395773433723828 |
| 11 | `0x59e712ffd349f74cf17a195518db6de6f65dab7ef70fb9d53f88ce73273e5a8f` | 43,789,687 | 04:06:43 | `0x26c24fcb3d707ae4a5050d956ddae5c32ce79fd11b667799db264ab842fe107f` | 43,789,692 | 04:06:48 | 8.052395805351023393 |
| 12 | `0xe1d819d1415c3c68f02664683015d41cbab30ba8887b7f79a6fe7578a7cdb54e` | 43,789,808 | 04:08:44 | `0xdb8aec03f1bd659f6d8a5024daf82fc413bb35d2059381dabe8897f0ff67fa8d` | 43,789,813 | 04:08:49 | 8.052395959831541254 |
| 13 | `0xf65b9e89300f290b887b9cb8fae09286670bfda4611a37bb0401fe4b3c694b0d` | 43,789,842 | 04:09:18 | `0x4d3dac8e606f040347e1a43520e434e463de6f11c34643868e8f02ea7d3cfde7` | 43,789,848 | 04:09:24 | 8.052396003238968706 |
| 14 | `0xb52c9257e84930c5915532257f41a6a54faccecd0e8976bcfa73b240db6305b8` | 43,789,978 | 04:11:34 | `0x04568bb4e4ff5045dfb709f3df38baed1daa5a1da244fa0604a75a0f2f700fc9` | 43,789,984 | 04:11:40 | 8.052396176869821237 |
| 15 | `0x60aa9dd996a8436ca00d8efc7e2e6a40398c20a6dcc454ce2139f544cf4e2fc4` | 43,790,005 | 04:12:01 | `0x750838092d1a1c16595f933febbc8c0b821fce40be9b92bb0d96318e2f416601` | 43,790,011 | 04:12:07 | 8.052396211340474333 |
| 16 | `0x64e27cfab2f78d66f6936c4cc50d41dd4be1e24d3c7a57eff4bfe633919fa1e8` | 43,790,037 | 04:12:33 | `0x21601d2d942606edbf403e203d4c39a5f6de0f5d9ebda580776f275097efec64` | 43,790,042 | 04:12:38 | 8.052396252194688197 |
| 17 | `0x53c4ef41408c899049463311e80459575412f25b0bd78505226a05f1619408f4` | 43,790,092 | 04:13:28 | `0xddfbe497301c5522e5751657b0501febb49e4af276122fc3e975b06d4e77f738` | 43,790,100 | 04:13:36 | 8.052396322413038825 |
| 18 | `0x12e0d7ebddcd1604d492fbec54167027c8491be75a1dbeb714de5a2be119911f` | 43,790,148 | 04:14:24 | `0x34f16e0859594b0a42171c30763f71c6adc15254ac93b384438fdf3a357d3696` | 43,790,157 | 04:14:33 | 8.052396393907966961 |
| 19 | `0xf9b2927e7e494665508f30fed6252cc43d9f8f1c7e7d2a3bbef25bfef0e5e455` | 43,790,210 | 04:15:26 | `0xf787bf389eb0dbed662af4a9fec689db7867c30d5ba0f1103ff09fa8780da334` | 43,790,215 | 04:15:31 | 8.052396473063232829 |
| 20 | `0xce9d4ac205d59bfc99b1b14fe40a765bcee357a9ce62a83e577eaa447529044d` | 43,790,259 | 04:16:15 | `0xfaca0c45be0c2dfd0d818f5fc0f5c4296c0970e4bfa23f455248692932ffc06c` | 43,790,265 | 04:16:21 | 8.052396535621447109 |

## 4. State after both

Read at block 43,885,819 (2026-12-14 06:48:55):

- **The ten new vaults:** `owner()` is the timelock `0xC387f483A4a38C58c746b476340Be7F52b69090A` and
  `pendingOwner()` is `0x0000000000000000000000000000000000000000` on each; `isOperationDone` on the timelock is true
  for each of the ten operation ids in section 1. From the acceptances on, every owner action on a new vault passes
  the timelock's delay of 72 hours (`getMinDelay()` 259200).
- **The ten old vaults:** closed to creation and to deposits as in section 2; `isOperationDone` is true for the
  closing batch. **Redemption needs no key and is not closed:** none of the sixteen calls touches it.
  `navPerShare()` on each of the ten old vaults, read at this block, is the last value the decision lists.

## What this document does not change

No index rule, weight, threshold, schedule, fee, cap or other parameter; no vault address; no line of any series or
record chain; no statement of decision `2026-12-09-testnet-vaults-redeployment` other than completing what it said
a note would record. The timelock delay stays 72 hours.

## How to verify

With `cast` against `https://sepolia-rpc.giwa.io` (GIWA Sepolia, chainId 91342), timelock
`0xC387f483A4a38C58c746b476340Be7F52b69090A`:

1. The eleven transactions in sections 1 and 2: `cast receipt <tx>` (status 1, block as above, `from` the keeper key)
   and `cast block <block> --field timestamp` for the time.
2. The calls: `cast calldata-decode "execute(address,uint256,bytes,bytes32,bytes32)" $(cast tx <tx> input)` for each
   acceptance (target the vault, value 0, payload `0x79ba5097`), and
   `cast calldata-decode "executeBatch(address[],uint256[],bytes[],bytes32,bytes32)" $(cast tx <tx> input)` for the
   closing batch (sixteen targets, payloads `0xe41d3558…00` = `setOpenCreation(false)`, `0x339be5d7…00` =
   `setPerTxCreateCap(0)`, `0x1c481e2d…01` = `setDepositsPaused(true)`).
3. The operation ids: the `CallExecuted` events in each receipt (topic 1); `isOperationDone(bytes32)` on the timelock.
4. The earliest times: the block time of each scheduling transaction named in the decision, plus 259,200 s.
5. The vaults: `owner()` and `pendingOwner()` on the new vaults at blocks 43,649,312, 43,883,291 and after 43,883,431;
   `openCreation()` and `perTxCreateCap()` on the old baskets and `depositsPaused()` and `depositCap()` on the old
   index vaults at blocks 43,883,194 (before the batch) and 43,883,293 (after it); `perTxCreateCap()`, `feeRecipient()`,
   `creationFeeBps()`, `creationFeeRecipient()`, `maxFillLossBps()`, `dailyLossBudgetBps()` and `mgmtFeeBps()` on the six
   new baskets at blocks 43,649,312 and 43,883,431; `balanceOf` on the old Barbell basket at block 43,883,292 for the
   creating address of each creation in section 3.
6. The logs: `eth_getLogs` for the ten old addresses over blocks 43,650,120 to 43,883,292, and for the ten new
   addresses over blocks 43,649,313 to 43,883,431, in ranges of at most 10,000 blocks (the public endpoint's limit).
   Event topics: `Created(address,address,uint256,uint256)` `0x7b5c62c6…e066`,
   `Redeemed(address,address,uint256,uint256[])` `0xc7fcc6bd…ab29`, `Deposit(address,address,uint256,uint256)`
   `0xdcbc1c05…09d7`, `OwnershipTransferred(address,address)` `0x8be0079c…57e0`.

## Pinned

| File | Commit / sha256 |
| --- | --- |
| `2026-12-09-testnet-vaults-redeployment` (`trackrecord/decisions.jsonl`) | sha256 `54a24f39ee23a5e93738d2512661f464851dd733ece40a93d949c1ac9f7386b7`, tx `0xab828d4817e37dbdd08ca65919b93446df5ebf73d7f9355682eb71652d733f74`, block 43,458,298, anchored 2026-12-09T08:03:34Z |
| quadrix-track-record, written against main | `dd11eb5` |
