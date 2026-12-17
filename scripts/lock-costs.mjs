// lock-monitor 购入均价：增量扫描 pPOLY Transfer，用交易收据判断每笔转入是认购、买入还是无法定价。
// 基准取「线上已部署的 costs.json」和「仓库种子 lock-monitor/costs.json」里 block 较大的一份；
// 种子是 2026-12-17 用 BscScan 逐地址回填 47 个锁仓地址全部历史得到的（公共 RPC 不再提供老区块 getLogs）。
// 每个地址记 [认购量, 买入量, 买入花费(稳定币), 无法定价量]：
//   认购 = 来自分发合约 0x4e1c… 的转入，按发行价 $15.5 计；
//   买入 = 同一笔交易里该地址付出了稳定币，价格 = 付出稳定币 / 净收到 pPOLY；
//   无法定价 = 别的地址转入、LP 撤出等，不计入均价。
// 另记 inc：首轮回购资格截止（12/01 08:00 北京，区块 CUT_BLOCK）之后各地址转进锁仓合约的 pPOLY（加仓），
// 页面用「当前锁仓量 − inc」得到满 30 天的锁仓量（公共节点没有历史状态，不能直接查截止时的 getLock）。
// 种子里的 inc 是 12/17 从 BscScan 查到的截止后加仓（只有 0xa12d：12/01 后加了 1,400）。换下一轮时要改 CUT_BLOCK 并清空 inc。
// 另记 unl：提前解锁记录 [时间, 地址, 锁类型, 锁仓量, 罚没, 徽章 tokenId, 交易哈希, 锁仓时间]，来自锁仓合约的提前解锁事件（罚 5%，徽章随之销毁）；
// 种子里的 4 条是 12/17 从 BscScan 的已销毁徽章（#18 #21 #22 #36）及其 Break Lock / Create Lock 交易查到的。
// 用法：node scripts/lock-costs.mjs <输出路径>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const OUT = process.argv[2] || '_site/lock-monitor/costs.json';
const REPO = 'lock-monitor/costs.json';
const LIVE = 'https://juiceless.cn/ppoly-lock-monitor/lock-monitor/costs.json';
const RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'];

const PPOLY = '0x1d80392d12caaaf9e333bb0bb7f021eacf297fe6';
const CLAIM = '0x4e1c45383d2bf75a726d6644b5afc578925c61f5';
const STAKING = '0xde4da55b45c4634517111d3e4fd8f3a39c643bf9';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// 锁仓合约提前解锁事件 (owner, tokenId; lockType, amount, penalty, returned, …)，事件签名未公开，按 12/11 的解锁交易取 topic
const EARLY_UNLOCK = '0xd537899c';
// USDT, USDC, BUSD, FDUSD, USD1, U —— BSC 上均为 18 位小数
const STABLES = new Set(['0x55d398326f99059ff775485246999027b3197955', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409',
  '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d', '0xce24439f2d9c6a2289f741120fe202248b666666']);
// 池子 / Vault / 头寸管理合约等基础设施：它们收到 pPOLY 不算“购入”
const INFRA = new Set([STAKING, CLAIM, '0x0000000000000000000000000000000000000000',
  '0x238a358808379702088667322f80ac48bad5e6c4', '0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b', '0x55f4c8aba71a1e923edc303eb4feff14608cc226',
  '0xb2c8244fbeee2da006b5d9cf09908081f807c649', '0xc626fce3cf3781c56fe7d31f87250a8da3540a34', '0xa91250260525ac59a23a46bd657616eb5697c8d9',
  '0x87d7c289e6981cd0774024cb2fcb3656c5c36d21', '0xb300000b72deaeb607a12d5f54773d1c19c7028d', '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364', '0x7b8a01b39d58278b5de7e48c8449c9f4f5170613']);
const CHUNK = 5000;          // publicnode getLogs 单次区块跨度
const MAX_GAP = 150000;      // publicnode 只保留约一天的日志；断档超过这个就跳过并记入 gaps
const V = 1;
const CUT_BLOCK = 136706449; // 2026-12-01 00:00:00 UTC 之前的最后一个区块

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(body, { rpcs = RPCS, tries = 6 } = {}) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(rpcs[i % rpcs.length], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      const j = await r.json();
      if (Array.isArray(body)) {
        if (!Array.isArray(j)) throw new Error('batch: ' + JSON.stringify(j).slice(0, 120));
        const out = new Array(body.length);
        for (const x of j) { if (x.error || !x.result) throw new Error(x.error ? x.error.message : 'null result'); out[x.id] = x.result; }
        if (out.some((x) => x === undefined)) throw new Error('missing results');
        return out;
      }
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) { err = e; await sleep(800 * (i + 1)); }
  }
  throw err;
}
const req = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const addr = (topic) => '0x' + topic.slice(26).toLowerCase();
const amt = (data) => (data && data !== '0x' ? Number(BigInt(data) / 10n ** 12n) / 1e6 : 0);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

async function loadBase() {
  const cands = [];
  try {
    const r = await fetch(LIVE + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) });
    if (r.ok) { const j = await r.json(); if (j.v === V) cands.push(['live', j]); }
  } catch (e) { console.log('costs base: live unavailable:', e.message); }
  if (existsSync(REPO)) { const j = JSON.parse(readFileSync(REPO, 'utf8')); if (j.v === V) cands.push(['repo', j]); }
  cands.sort((a, b) => b[1].block - a[1].block);
  if (!cands.length) throw new Error('no costs base');
  // 仓库种子里补录的提前解锁记录并入基准（按徽章 tokenId 去重），这样补录不必等线上文件重建
  const repo = cands.find((c) => c[0] === 'repo');
  if (repo && cands[0][0] !== 'repo') {
    const b = cands[0][1], byTok = new Map((repo[1].unl || []).map((u) => [u[5], u]));
    // 同一徽章两边都有时取字段多的一份（种子补录了交易哈希和锁仓时间）
    b.unl = (b.unl || []).map((u) => (byTok.get(u[5]) || []).length > u.length ? byTok.get(u[5]) : u);
    const have = new Set(b.unl.map((u) => u[5]));
    b.unl = b.unl.concat([...byTok.values()].filter((u) => !have.has(u[5]))).sort((x, y) => x[0] - y[0]);
  }
  console.log(`costs base: ${cands[0][0]} @block ${cands[0][1].block}`);
  return cands[0][1];
}

// 一笔交易里，对每个收到 pPOLY 的地址分类
function classify(rc, a) {
  let pin = 0, pout = 0, sout = 0, sin = 0, cl = 0, sk = 0;
  for (const l of rc.logs) {
    if (l.topics[0] !== TRANSFER || l.topics.length < 3) continue;
    const t = l.address.toLowerCase(), f = addr(l.topics[1]), to = addr(l.topics[2]), v = amt(l.data);
    if (t === PPOLY) { if (to === a) { pin += v; if (f === CLAIM) cl += v; if (f === STAKING) sk += v; } if (f === a) pout += v; }
    else if (STABLES.has(t)) { if (f === a) sout += v; if (to === a) sin += v; }
  }
  const d = [cl, 0, 0, 0];
  const rest = pin - cl - sk;
  if (rest > 1e-6) {
    if (sout > 0 && pin > pout) { d[1] = pin - pout; d[2] = sout - sin; } else d[3] = rest;
  }
  return d;
}

function write(j) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(j));
  console.log(`wrote ${OUT}: ${Object.keys(j.a).length} addrs @block ${j.block}${j.gaps && j.gaps.length ? ', gaps ' + JSON.stringify(j.gaps) : ''}`);
}

const base = await loadBase();
try {
  const head = parseInt(await rpc(req('eth_blockNumber', []), { rpcs: [RPCS[0]] }), 16);
  const j = { v: V, block: base.block, t: Math.floor(Date.now() / 1000), a: structuredClone(base.a), unl: (base.unl || []).slice(), inc: { ...(base.inc || {}) }, gaps: (base.gaps || []).slice() };
  let from = base.block + 1;
  if (head - from > MAX_GAP) { j.gaps.push([from, head - MAX_GAP - 1]); from = head - MAX_GAP; }
  // 只有 publicnode 提供近一天的 getLogs；它对过老区块会静默返回空，所以跨度要控制在 MAX_GAP 内
  const logs = [];
  for (let b = from; b <= head; b += CHUNK) {
    const e = Math.min(b + CHUNK - 1, head);
    logs.push(...await rpc(req('eth_getLogs', [{ address: PPOLY, topics: [TRANSFER], fromBlock: '0x' + b.toString(16), toBlock: '0x' + e.toString(16) }]), { rpcs: [RPCS[0]] }));
  }
  // 提前解锁事件；锁仓时间取解锁前的线上快照（解锁后链上 getLock 已清空），取不到记 0
  let snapLocks = [];
  try { const r = await fetch(LIVE.replace('costs.json', 'snapshot.json') + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) }); if (r.ok) snapLocks = (await r.json()).locks || []; }
  catch (e) { console.log('snapshot for unlock createdAt unavailable:', e.message); }
  const seenTok = new Set(j.unl.map((u) => u[5]));
  for (let b = from; b <= head; b += CHUNK) {
    const e = Math.min(b + CHUNK - 1, head);
    const ev = await rpc(req('eth_getLogs', [{ address: STAKING, fromBlock: '0x' + b.toString(16), toBlock: '0x' + e.toString(16) }]), { rpcs: [RPCS[0]] });
    for (const l of ev) {
      if (!l.topics[0].startsWith(EARLY_UNLOCK) || l.topics.length < 3) continue;
      const tok = Number(BigInt(l.topics[2]));
      if (seenTok.has(tok)) continue;
      const w = l.data.slice(2).match(/.{64}/g).map((x) => BigInt('0x' + x));
      const blk = await rpc(req('eth_getBlockByNumber', [l.blockNumber, false]));
      const own = addr(l.topics[1]), prev = snapLocks.find((x) => x[1].toLowerCase() === own);
      j.unl.push([parseInt(blk.timestamp, 16), own, Number(w[0]), r4(amt('0x' + w[1].toString(16))), r4(amt('0x' + w[2].toString(16))), tok,
        l.transactionHash, prev ? prev[5] : 0]);
      seenTok.add(tok);
    }
  }
  const byTx = new Map();
  for (const l of logs) {
    const to = addr(l.topics[2]);
    if (to === STAKING && parseInt(l.blockNumber, 16) > CUT_BLOCK) {
      const f = addr(l.topics[1]);
      j.inc[f] = r4((j.inc[f] || 0) + amt(l.data));
    }
    if (INFRA.has(to)) continue;
    if (!byTx.has(l.transactionHash)) byTx.set(l.transactionHash, new Set());
    byTx.get(l.transactionHash).add(to);
  }
  const txs = [...byTx.keys()];
  for (let i = 0; i < txs.length; i += 40) {
    const part = txs.slice(i, i + 40);
    const rcs = await rpc(part.map((h, id) => req('eth_getTransactionReceipt', [h], id)));
    part.forEach((h, k) => {
      for (const a of byTx.get(h)) {
        const d = classify(rcs[k], a);
        if (!d.some((x) => x > 0)) continue;
        const g = j.a[a] || [0, 0, 0, 0];
        j.a[a] = g.map((x, n) => r4(x + d[n]));
      }
    });
  }
  j.block = head;
  console.log(`costs: scanned ${from}..${head}, ${logs.length} transfers, ${txs.length} txs`);
  write(j);
} catch (e) {
  // 失败时原样写出基准，下次从同一区块接着扫
  console.log('costs error:', e.message);
  write(base);
}
