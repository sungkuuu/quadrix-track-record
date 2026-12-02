# Day-band keeper fork rehearsal

작성 2026-11-29 · **최종 갱신 2026-11-29**

Anvil fork of GIWA Sepolia at block 42,576,881 (GitHub Actions run 46219314210 in the contracts repo, temporary workflow keeper-dayband-fork.yml). Keeper code: this repository at 021a3de (keeper/basket-mark.mjs, keeper/rehearse-day-band.mjs). New-code baskets deployed on the fork with DeployIndexBasket from the contracts repo main; the deployed (old-code) Barbell and qDEFI vaults marked with their keeper impersonated. Nothing was sent to the chain. Result: 4/4 scenarios PASS, 0 FAIL.

---
<!-- new-barbell-btc11 -->
# Day-band mark rehearsal — BTC +11.0%

- chain 91342 · anvil/v1.8.3 · block 42576885
- vault 0x67d269191c92Caf3cD7723F116c85e6E9bf55933 · 2 assets · day-band vault, refDayBandBps 1000 · keeper = the vault's keeper(), unlocked
- BTC: reference 8644200000 → target 9595062000

## Day 1 (UTC 2026-11-29, chain day 20786)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS BTC reference 9508620000 = the band's edge (anchor 8644200000 ± 1000 bp) 9508620000
- PASS refPriceUpdatedAt of all 2 assets is today
- PASS 1 reference transaction(s) for 1 step round(s) — setRefPrices, all assets in each
- RefPricePosted events: 2
  - tx 0x7f73a4fdfff4c4c6ab75876d9b9a55d0dd8508e1d0d6ac7ed0576bcf988837d7 block 42576886 gasUsed 63481 status success

## Day 2 (UTC 2026-11-30, chain day 20787)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS BTC reference 9595062000 = the target 9595062000
- PASS refPriceUpdatedAt of all 2 assets is today
- PASS 1 reference transaction(s) for 1 step round(s) — setRefPrices, all assets in each
- RefPricePosted events: 2
  - tx 0x66114ce3e5d95fd471cdef9fe70ac8713265b1edd4d1a4154e9f84c7b05787e5 block 42576888 gasUsed 162455 status success

- PASS BTC at the target 9595062000 by the last day

**PASS: every check held**
---
<!-- new-qdefi-uni30 -->
# Day-band mark rehearsal — UNI +30.0%

- chain 91342 · anvil/v1.8.3 · block 42576888
- vault 0xcbEAF3BDe82155F56486Fb5a1072cb8baAf547cc · 15 assets · day-band vault, refDayBandBps 2500 · keeper = the vault's keeper(), unlocked
- UNI: reference 6310000000 → target 8203000000

## Day 1 (UTC 2026-11-30, chain day 20787)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS UNI reference 7887500000 = the band's edge (anchor 6310000000 ± 2500 bp) 7887500000
- PASS refPriceUpdatedAt of all 15 assets is today
- PASS 2 reference transaction(s) for 2 step round(s) — setRefPrices, all assets in each
- RefPricePosted events: 16
  - tx 0x5041cea7169f8d1b4f5901853e6ed8962423cb4ff4e2561da5fed4f38026c7bf block 42576889 gasUsed 1067525 status success
  - tx 0xb3eabb49259091a69f14d534c833eaf6ff5ba810b4943127895ca2afa7db6520 block 42576890 gasUsed 45470 status success

## Day 2 (UTC 2026-12-01, chain day 20788)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS UNI reference 8203000000 = the target 8203000000
- PASS refPriceUpdatedAt of all 15 assets is today
- PASS 1 reference transaction(s) for 1 step round(s) — setRefPrices, all assets in each
- RefPricePosted events: 15
  - tx 0x0b2078cf0d3f57afb78679b380ebd530287ba8b0ba056aa82118095744821ba0 block 42576892 gasUsed 515325 status success

- PASS UNI at the target 8203000000 by the last day

**PASS: every check held**
---
<!-- old-barbell-btc11 -->
# Day-band mark rehearsal — BTC +11.0%

- chain 91342 · anvil/v1.8.3 · block 42576892
- vault 0xa4DBAFfFbcbcFEaF5938640487Ddcb1Eff963162 · 2 assets · deployed vault (no day band) · keeper = the vault's keeper(), unlocked
- BTC: reference 5980100000 → target 6637911000

## Day 1 (UTC 2026-12-01, chain day 20788)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS BTC reference 6637911000 = the target 6637911000
- PASS refPriceUpdatedAt of all 2 assets is today
- 2 setRefPrice transaction(s) (deployed vault: one per asset per step)
- RefPricePosted events: 2
  - tx 0xf56d263db47fe7797f244e6f674f88cb049e5f2dddc7d6ff33f54135acf4c03f block 42576893 gasUsed 41009 status success
  - tx 0x8742b1adb98346dea4a3eab9499a23adfa1b77c465899dbfbe0e031b9d06a252 block 42576894 gasUsed 38197 status success

(BTC at target — stopping after day 1)
- PASS BTC at the target 6637911000 by the last day

**PASS: every check held**
---
<!-- old-qdefi-uni30 -->
# Day-band mark rehearsal — UNI +30.0%

- chain 91342 · anvil/v1.8.3 · block 42576894
- vault 0x62737ed46a5cd950B8e41EC2782833C00aa383A0 · 15 assets · deployed vault (no day band) · keeper = the vault's keeper(), unlocked
- UNI: reference 4700000000 → target 6110000000

## Day 1 (UTC 2026-12-01, chain day 20788)

- PASS markBasket finished without throwing
- PASS nothing refused
- PASS UNI reference 6110000000 = the target 6110000000
- PASS refPriceUpdatedAt of all 15 assets is today
- 16 setRefPrice transaction(s) (deployed vault: one per asset per step)
- RefPricePosted events: 16
  - tx 0x86d4226af8b0ded3b4b4d8d75ddfdeb7c29114d9def51c2d86cb0453ef05234b block 42576895 gasUsed 38197 status success
  - tx 0xac5c237eebd8fb47b48ffe4953643067a67e99d08da8e7043262500dccf4b962 block 42576896 gasUsed 38197 status success
  - tx 0x0fa8c9b76796fa9c57ec6ef176eb966ed5e39c4b1b8bb8a6984fc8310d111d69 block 42576897 gasUsed 40997 status success
  - tx 0x5d920d7b5c0e251d8b02a0be1ac4b9689ba99a1c68154848b9fd452a88948dc5 block 42576898 gasUsed 40997 status success
  - tx 0x945a8f121061f1be6523de88bf40e9e459887eb1727d799f686ad468661d8bf8 block 42576899 gasUsed 38197 status success
  - tx 0x1e60ed12a98cf786b309f5176c19e23f108350adc1a4c10d2f2d37516d7d767e block 42576900 gasUsed 38197 status success
  - tx 0x8aa2c7ff707ab569d06abdc9e34a6f99c6eb06461d8be2a718423288420b6f5a block 42576901 gasUsed 38185 status success
  - tx 0x6c4f1ee4a557f0d3108be2dfe4c31e7ba945d2e70e2656e0eb2364492f92ea3c block 42576902 gasUsed 38209 status success
  - tx 0x9db482bbee48ba40a8bd7dc10d2b38032f6af707a4f6427873b47af17296c76e block 42576903 gasUsed 38197 status success
  - tx 0x23fc812eb02137d7425df2e8a6c401f1adfc8d7c138d031e13a48affb87d2df1 block 42576904 gasUsed 38185 status success
  - tx 0x451c35172038c6cba1f15dbe481dab0cca5c72fe164a9d683eceb689a73688ba block 42576905 gasUsed 38197 status success
  - tx 0xefcd1196b7918e51aac28bc987d9dd673b57211e3690e81fd1bbf0a9e640c481 block 42576906 gasUsed 38185 status success
  - tx 0x8824caee08591e97161212d130515cb9688c16092d9e5797d412003248f3de28 block 42576907 gasUsed 38209 status success
  - tx 0x63fa2c71c8300e9bebc2bbb7dde17aa767f392b0e6334cf53b79d97152c5ccc9 block 42576908 gasUsed 38197 status success
  - tx 0xb799f2e1aeca8e3e6433ae454a36baad6b9477f8c0f46eb61ff6ae89b7336e08 block 42576909 gasUsed 38209 status success
  - tx 0xb8aa5a261171e20d32dd3738255e7056c1ce0ed542cc726e56cddb062aba8743 block 42576910 gasUsed 38209 status success

(UNI at target — stopping after day 1)
- PASS UNI at the target 6110000000 by the last day

**PASS: every check held**
with:
