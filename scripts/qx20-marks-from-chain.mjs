// qX20 keeper marks, read back from GIWA Sepolia — every setNav(uint256,uint256)
// transaction the keeper sent to the index vaults, decoded, and reduced to one
// close per UTC day (the day's last mark). This is the qX20 record: the level
// the keeper posted from the public methodology, on chain, since 2026-07-21.
//   node scripts/qx20-marks-from-chain.mjs   → keeper/qx20-daily.jsonl (rewritten, sorted)
// Source: the explorer's transaction list for each vault (Blockscout API); no key.
// A close whose transaction is on a keeper/nav-marks.jsonl line
// that carries members also gets that line's members and priceSource
// (keeper/qx20-members.mjs); the others are written exactly as before. The
// ledger is a tracked file: missing or unparsable, the rebuild stops rather than
// write closes without the members they should carry.
import fs from 'node:fs';
import { dailyCloses } from '../keeper/qx20-members.mjs';
const VAULTS = [
  '0x1d1115b961832dd921be78cf1362a531b69bcaa0', // 2026-07-21 → 2026-09-14 (superseded; marks stay on chain)
  '0x2A165501ddA6e430fF98E82682f53CA8465Bb21f', // 2026-09-14 → 2026-10-21 (superseded; marks stay on chain)
  '0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c', // 2026-10-21 → 2026-12-08 (superseded; marks stay on chain)
  '0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1', // 2026-12-08 → (current)
];
const SETNAV = '0xec75710f'; // setNav(uint256 newNavPerShare, uint256 indexLevel)
const EXPLORER = 'https://sepolia-explorer.giwa.io/api';
const marks = [];
for (const vault of VAULTS) {
  let page = 1;
  for (;;) {
    const url = `${EXPLORER}?module=account&action=txlist&address=${vault}&sort=asc&page=${page}&offset=1000`;
    const res = await fetch(url, { headers: { 'user-agent': 'quadrix-record/1.0' } });
    const body = await res.json();
    const rows = Array.isArray(body.result) ? body.result : [];
    for (const t of rows) {
      if (t.isError !== '0' || !t.input.startsWith(SETNAV) || t.to.toLowerCase() !== vault.toLowerCase()) continue;
      const nav = Number(BigInt('0x' + t.input.slice(10, 74))) / 1e6;
      const level = Number(BigInt('0x' + t.input.slice(74, 138))) / 1e6;
      const ts = Number(t.timeStamp);
      marks.push({ date: new Date(ts * 1000).toISOString().slice(0, 10), ts, vault: vault.toLowerCase(), block: Number(t.blockNumber), tx: t.hash, nav, level });
    }
    if (rows.length < 1000) break;
    page += 1;
  }
}
const ledger = fs.readFileSync('keeper/nav-marks.jsonl', 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const lines = dailyCloses(marks, ledger).map((l) => JSON.stringify(l));
fs.writeFileSync('keeper/qx20-daily.jsonl', lines.join('\n') + '\n');
console.log(`${marks.length} marks on chain → ${lines.length} daily closes, ${lines[0] ? JSON.parse(lines[0]).date : '—'} → ${lines.length ? JSON.parse(lines[lines.length - 1]).date : '—'}`);
