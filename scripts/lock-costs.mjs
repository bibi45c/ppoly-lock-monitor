// lock-monitor 购入均价：增量扫描 pPOLY Transfer，用交易收据判断每笔转入是认购、买入还是无法定价。
// 基准取「线上已部署的 costs.json」和「仓库种子 lock-monitor/costs.json」里 block 较大的一份；
// 种子是 2026-12-17 用 BscScan 逐地址回填 47 个锁仓地址全部历史得到的，2026-12-31 用本脚本补到区块 142505328。
// 每个地址记 [认购量, 买入量, 买入花费(稳定币), 无法定价量]：
//   认购 = 来自分发合约 0x4e1c… 的转入，按发行价 $15.5 计；
//   买入 = 同一笔交易里该地址付出了稳定币，价格 = 付出稳定币 / 净收到 pPOLY；
//   无法定价 = 别的地址转入、LP 撤出等，不计入均价。
// 另记 inc：首轮回购资格截止（12/01 08:00 北京，区块 CUT_BLOCK）之后各地址转进锁仓合约的 pPOLY（加仓），
// 页面用「当前锁仓量 − inc」得到满 30 天的锁仓量（公共节点没有历史状态，不能直接查截止时的 getLock）。
// 种子里的 inc 是 12/17 从 BscScan 查到的截止后加仓（只有 0xa12d：12/01 后加了 1,400）。换下一轮时要改 CUT_BLOCK 并清空 inc。
// 另记 unl：提前解锁记录 [时间, 地址, 锁类型, 锁仓量, 罚没, 徽章 tokenId, 交易哈希, 锁仓时间]，来自锁仓合约的提前解锁事件（罚 5%，徽章随之销毁）；
// 种子里的 4 条是 12/17 从 BscScan 的已销毁徽章（#18 #21 #22 #36）及其 Break Lock / Create Lock 交易查到的。
// 没扫到最新区块、对账不符或读链失败时退出码为 1：已核对的进度照样写出，工作流最后的检查步骤据此报红。
// 用法：node scripts/lock-costs.mjs <输出路径>（COSTS_BUDGET_S 为开始新一段的时限，默认 480 秒；本地补大段缺口时调大）
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
const EARLY_UNLOCK = '0xd537899c199f0331117bf0981cac4cc63538cb2d8ad54415955ca3a16fbff9af';
const ZERO = '0x' + '0'.repeat(40);
const GET_LOCK = '0x6b9db4e6', BALANCE_OF = '0x70a08231';
// USDT, USDC, BUSD, FDUSD, USD1, U —— BSC 上均为 18 位小数
const STABLES = new Set(['0x55d398326f99059ff775485246999027b3197955', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409',
  '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d', '0xce24439f2d9c6a2289f741120fe202248b666666']);
// 池子 / Vault / 头寸管理合约等基础设施：它们收到 pPOLY 不算“购入”
const INFRA = new Set([STAKING, CLAIM, '0x0000000000000000000000000000000000000000',
  '0x238a358808379702088667322f80ac48bad5e6c4', '0xa0ffb9c1ce1fe56963b0321b32e7a0302114058b', '0x55f4c8aba71a1e923edc303eb4feff14608cc226',
  '0xb2c8244fbeee2da006b5d9cf09908081f807c649', '0xc626fce3cf3781c56fe7d31f87250a8da3540a34', '0xa91250260525ac59a23a46bd657616eb5697c8d9',
  '0x87d7c289e6981cd0774024cb2fcb3656c5c36d21', '0xb300000b72deaeb607a12d5f54773d1c19c7028d', '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364', '0x7b8a01b39d58278b5de7e48c8449c9f4f5170613']);
// getLogs 来源（2026-12-31 实测）。publicnode 免 key 只能回查 1 万个区块（约 75 分钟），而 GitHub 定时任务常隔 3–8 小时才跑一次，
// 更早的区块改用两个免 key、有完整历史的公共节点，前一个失败就换另一个。span = 单段区块数上限，n = 一次请求批量几段
const RECENT = { url: RPCS[0], span: 5000, n: 1, back: 9000 };
const ARCHIVE = [{ url: 'https://rpc.sentio.xyz/bsc', span: 100, n: 5 }, { url: 'https://56.rpc.thirdweb.com', span: 1000, n: 1 }];
const HEAD_LAG = 20;         // 只扫到最新区块往前 20 个，避开重组和节点间高度差
const SEG = 5000;            // 每段区块数：一段读完、对账、写盘后才开始下一段
const BUDGET_S = Number(process.env.COSTS_BUDGET_S) || 480; // 过了这个时间不再开始新的一段，没扫完的下次接着扫
const HARD_S = BUDGET_S + 120; // 过了这个时间所有请求立即失败；要小于工作流里的 timeout-minutes
const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const V = 2;                 // 2 = 连续扫描并对过账。线上 v1 是旧脚本写的，可能跳过区块，不能当基准
const CUT_BLOCK = 136706449; // 2026-12-01 00:00:00 UTC 之前的最后一个区块

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const elapsed = () => performance.now() / 1000;
async function rpc(body, { rpcs = RPCS, tries = 6, checkBatch } = {}) {
  let err;
  for (let i = 0; i < tries; i++) {
    const left = HARD_S - elapsed();
    if (left <= 0) throw new Error(`hard limit ${HARD_S}s reached` + (err ? ': ' + err.message : ''));
    try {
      const r = await fetch(rpcs[i % rpcs.length], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.ceil(Math.min(30, left) * 1000)) });
      const j = await r.json();
      if (Array.isArray(body)) {
        if (!Array.isArray(j)) throw new Error('batch: ' + JSON.stringify(j).slice(0, 120));
        const out = new Array(body.length);
        for (const x of j) { if (x.error || !x.result) throw new Error(x.error ? x.error.message : 'null result'); out[x.id] = x.result; }
        if ([...out].some((x) => x === undefined)) throw new Error('missing results');
        checkBatch?.(out);
        return out;
      }
      if (j.error) throw new Error(j.error.message);
      if (j.result == null) throw new Error(`HTTP ${r.status}: no result`); // 有的限流回应既没有 error 也没有 result
      return j.result;
    } catch (e) { err = e; await sleep(800 * (i + 1)); }
  }
  throw err;
}
const req = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const addr = (topic) => '0x' + topic.slice(26).toLowerCase();
const amt = (data) => (data && data !== '0x' ? Number(BigInt(data) / 10n ** 12n) / 1e6 : 0);
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const hex = (x) => '0x' + x.toString(16);
const pad = (a) => a.slice(2).padStart(64, '0');

// 从区块 b 起读一批 pPOLY 转账和提前解锁日志，返回 [日志, 读到的区块]
async function readLogs(b, end, head) {
  let err;
  for (let i = 0; i < 8; i++) {
    const s = i === 0 && head - b <= RECENT.back ? RECENT : ARCHIVE[i % ARCHIVE.length];
    const rs = [];
    for (let f = b; f <= end && rs.length < s.n; f += s.span) rs.push([f, Math.min(f + s.span - 1, end)]);
    try {
      const out = await rpc(rs.map(([f, e], id) => req('eth_getLogs', [{ address: [PPOLY, STAKING], topics: [[TRANSFER, EARLY_UNLOCK]], fromBlock: hex(f), toBlock: hex(e) }], id)), { rpcs: [s.url], tries: 1 });
      return [out.flat(), rs[rs.length - 1][1]];
    } catch (e) { err = e; await sleep(1000 * i); }
  }
  throw err;
}

// 用 Multicall3 一次读出多个地址在某个历史区块的 pPOLY 余额
async function balances(as, blk) {
  const w = (x) => x.toString(16).padStart(64, '0');
  const data = '0x82ad56cb' + w(32) + w(as.length) + as.map((_, i) => w(as.length * 32 + i * 192)).join('')
    + as.map((a) => pad(PPOLY) + w(0) + w(96) + w(36) + (BALANCE_OF.slice(2) + pad(a)).padEnd(128, '0')).join('');
  const x = (await rpc(req('eth_call', [{ to: MULTICALL, data }, hex(blk)]), { rpcs: ARCHIVE.map((s) => s.url) })).slice(2).match(/.{64}/g) || [];
  if (x.length !== 2 + as.length * 5) throw new Error('bad multicall result');
  return as.map((_, i) => BigInt('0x' + x[2 + as.length + i * 4 + 3]));
}

// 节点可能不报错却漏日志：已记录的、本段出现过的和 INFRA 里的每个地址，段内净转入都必须等于首尾余额差，对不上就报错、这一段作废。
async function verify(logs, known, from, to) {
  const net = new Map([...INFRA, ...known].map((a) => [a, 0n]));
  for (const l of logs) {
    const f = addr(l.topics[1]), t = addr(l.topics[2]), v = BigInt(l.data);
    net.set(f, (net.get(f) || 0n) - v); net.set(t, (net.get(t) || 0n) + v);
  }
  net.delete(ZERO);
  const as = [...net.keys()], before = await balances(as, from - 1), after = await balances(as, to);
  as.forEach((a, k) => {
    const off = after[k] - before[k] - net.get(a);
    if (off !== 0n) throw new Error(`logs incomplete: ${a} balance off by ${Number(off) / 1e18} pPOLY in ${from}..${to}`);
  });
}

const blockTime = async (b) => parseInt((await rpc(req('eth_getBlockByNumber', [hex(b), false]))).timestamp, 16);

// 解锁后 getLock 已清空：锁仓时间先按徽章 tokenId 从线上快照取，取不到再向历史节点查解锁前一个区块的 getLock，还不行记 0
let snapLocks = null;
async function lockedAt(l, own, tok) {
  if (!snapLocks) {
    snapLocks = [];
    try { const r = await fetch(LIVE.replace('costs.json', 'snapshot.json') + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) }); if (r.ok) snapLocks = (await r.json()).locks || []; }
    catch (e) { console.log('snapshot for unlock createdAt unavailable:', e.message); }
  }
  const prev = snapLocks.find((x) => x[0] === tok);
  if (prev) return prev[5];
  try {
    const g = await rpc(req('eth_call', [{ to: STAKING, data: GET_LOCK + pad(own) }, hex(parseInt(l.blockNumber, 16) - 1)]), { rpcs: ARCHIVE.map((s) => s.url) });
    const w = g.slice(2).match(/.{64}/g).map((x) => Number(BigInt('0x' + x)));
    return w[3] === tok ? w[4] : 0;
  } catch (e) { console.log(`lock time of badge #${tok} unavailable:`, e.message); return 0; }
}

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

function receiptHasLogs(rc, hash, logs) {
  if (!Array.isArray(rc.logs)) return false;
  const indices = new Set(rc.logs.filter((l) => l.transactionHash?.toLowerCase() === hash).map((l) => Number(l.logIndex ?? NaN)));
  return logs.every((l) => {
    const index = Number(l.logIndex ?? NaN);
    return Number.isSafeInteger(index) && indices.has(index);
  });
}

// ::error 会显示在 Actions 运行页；退出码 1 由工作流的 check 任务报红
function fail(msg, block) {
  console.log(`::error title=lock-costs::${msg} (costs.json stays at block ${block})`);
  process.exitCode = 1;
}

function write(j) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT + '.tmp', JSON.stringify(j));
  renameSync(OUT + '.tmp', OUT); // 中途被终止也不会留下半个文件
}

// 扫一段 from..to，返回并入这一段之后的新数据；任何一步出错都不影响已写出的进度
async function scan(base, from, to, head) {
  const j = structuredClone(base), logs = [];
  const known = new Set([...Object.keys(j.a), ...Object.keys(j.inc), ...j.unl.map((u) => u[1])].map((a) => a.toLowerCase()));
  for (let b = from; b <= to;) { const [ls, e] = await readLogs(b, to, head); logs.push(...ls); b = e + 1; }
  const byTx = new Map(), transfers = [];
  for (const l of logs) {
    const h = l.transactionHash.toLowerCase(), token = l.address.toLowerCase();
    if (!byTx.has(h)) byTx.set(h, { logs: [], recipients: new Set(), needsReceipt: false });
    const tx = byTx.get(h);
    tx.logs.push(l);
    if (token === STAKING && l.topics[0] === EARLY_UNLOCK) tx.needsReceipt = true;
    if (token !== PPOLY || l.topics[0] !== TRANSFER) continue;
    transfers.push(l);
    const f = addr(l.topics[1]), t = addr(l.topics[2]);
    if (t === STAKING && parseInt(l.blockNumber, 16) > CUT_BLOCK) j.inc[f] = r4((j.inc[f] || 0) + amt(l.data));
    if (!INFRA.has(t) || f === STAKING) tx.needsReceipt = true;
    if (!INFRA.has(t)) tx.recipients.add(t);
  }
  await verify(transfers, known, from, to);
  const txs = [...byTx.keys()].filter((h) => byTx.get(h).needsReceipt), seenTok = new Set(j.unl.map((u) => u[5]));
  for (let i = 0; i < txs.length; i += 40) {
    const part = txs.slice(i, i + 40), receipts = new Map();
    // 不完整的收据随批次换节点重取，保留已核对的收据。
    await rpc(part.map((h, id) => req('eth_getTransactionReceipt', [h], id)), { checkBatch: (out) => {
      for (const [k, h] of part.entries()) {
        if (!receipts.has(h) && receiptHasLogs(out[k], h, byTx.get(h).logs)) receipts.set(h, out[k]);
      }
      const missing = part.find((h) => !receipts.has(h));
      if (missing) throw new Error(`receipt incomplete: ${missing}`);
    } });
    for (const h of part) {
      const rc = receipts.get(h);
      for (const a of byTx.get(h).recipients) {
        const d = classify(rc, a);
        if (!d.some((x) => x > 0)) continue;
        const g = j.a[a] || [0, 0, 0, 0];
        j.a[a] = g.map((x, n) => r4(x + d[n]));
      }
      // 收据里补上扫链日志漏掉的提前解锁事件，按徽章去重。
      for (const l of rc.logs) {
        if (l.address.toLowerCase() !== STAKING || l.topics[0] !== EARLY_UNLOCK || l.topics.length < 3) continue;
        const tok = Number(BigInt(l.topics[2]));
        if (seenTok.has(tok)) continue;
        const w = l.data.slice(2).match(/.{64}/g).map((x) => BigInt('0x' + x));
        const own = addr(l.topics[1]);
        j.unl.push([await blockTime(parseInt(l.blockNumber, 16)), own, Number(w[0]), r4(amt('0x' + w[1].toString(16))), r4(amt('0x' + w[2].toString(16))), tok,
          l.transactionHash, await lockedAt(l, own, tok)]);
        seenTok.add(tok);
      }
    }
  }
  j.block = to;
  j.t = await blockTime(to);
  console.log(`costs: scanned ${from}..${to} (head ${head}), ${transfers.length} transfers, ${txs.length} txs`);
  return j;
}

const base = await loadBase();
let cur = { v: V, block: base.block, t: base.t, a: base.a, unl: base.unl || [], inc: base.inc || {}, gaps: base.gaps || [] };
write(cur); // 先写出基准：即使后面被工作流强行终止，发布的也不会退回仓库种子
try {
  const head = parseInt(await rpc(req('eth_blockNumber', []), { rpcs: [RPCS[0]] }), 16) - HEAD_LAG;
  // 从基准往后连续扫，出错或到时限就停在上一段末尾，下次接着扫；不跳过任何区块
  while (cur.block < head) {
    if (elapsed() > BUDGET_S) throw new Error(`time budget ${BUDGET_S}s used up, ${head - cur.block} blocks left`);
    cur = await scan(cur, cur.block + 1, Math.min(cur.block + SEG, head), head);
    write(cur);
  }
  if (Date.now() / 1000 - cur.t > 1800) throw new Error('node head is more than 30 minutes old');
} catch (e) { fail(e.message, cur.block); }
console.log(`wrote ${OUT}: ${Object.keys(cur.a).length} addrs @block ${cur.block}${cur.gaps.length ? ', gaps ' + JSON.stringify(cur.gaps) : ''}`);
