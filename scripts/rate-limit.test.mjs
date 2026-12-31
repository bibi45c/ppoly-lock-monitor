// 限流和漏数据的回归测试，全部用假节点，不联网。用法：node --test scripts/rate-limit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const word = (x) => '0x' + BigInt(x).toString(16).padStart(64, '0');

// ---------- 页面 batch() ----------
const html = readFileSync('lock-monitor/index.html', 'utf8');
const src = html.match(/async function batch\(calls\) \{[\s\S]*?\r?\n\}/)[0];
const pageBatch = (fetch) => new Function('RPCS', 'fetch', 'setTimeout', `${src}; return batch;`)(['a', 'b'], fetch, (f) => f());
const full = (body) => body.map((q) => ({ id: q.id, result: word(q.id + 1) }));

test('page batch(): a rate-limited partial reply is retried, not silently dropped', async () => {
  let n = 0;
  const batch = pageBatch(async (url, o) => { const b = JSON.parse(o.body); n++; return { json: async () => (n === 1 ? full(b).slice(0, 1) : full(b)) }; });
  const out = await batch(Array.from({ length: 40 }, () => ({})));
  assert.equal(n, 2);
  assert.deepEqual([...out], Array.from({ length: 40 }, (_, i) => word(i + 1)));
});

test('page batch(): throws when every reply is partial', async () => {
  const batch = pageBatch(async (url, o) => ({ json: async () => full(JSON.parse(o.body)).slice(0, 1) }));
  await assert.rejects(batch(Array.from({ length: 40 }, () => ({}))));
});

// ---------- lock-costs.mjs ----------
// 假链：基准区块 1,000,000，最新 1,030,020；买家在 1,001,500 用 160 USDT 买 10 pPOLY，1,002,500 锁仓，1,025,000 提前解锁；
// 老用户 OLD（基准里已有记录）在 1,012,000 从一个没登记的池子用 30 USDT 买 2 pPOLY
const SCRIPT = resolve(process.env.LOCK_COSTS || 'scripts/lock-costs.mjs');
const V = Number(readFileSync(SCRIPT, 'utf8').match(/^const V = (\d+)/m)[1]);
function fakeNode(mode, V) {
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', EU = '0xd537899c199f0331117bf0981cac4cc63538cb2d8ad54415955ca3a16fbff9af';
  const P = '0x1d80392d12caaaf9e333bb0bb7f021eacf297fe6', ST = '0xde4da55b45c4634517111d3e4fd8f3a39c643bf9', VAULT = '0x238a358808379702088667322f80ac48bad5e6c4', USDT = '0x55d398326f99059ff775485246999027b3197955';
  const ME = '0x' + '11'.repeat(20), OLD = '0x' + '2a'.repeat(20), POOL = '0x' + '33'.repeat(20), w = (x) => BigInt(x).toString(16).padStart(64, '0'), E18 = 10n ** 18n, hx = (x) => '0x' + x.toString(16);
  const tr = (block, tx, token, f, to, v) => ({ address: token, topics: [T, '0x' + w(f), '0x' + w(to)], data: '0x' + w(v), blockNumber: hx(block), transactionHash: tx });
  const chain = [
    tr(1001500, '0xb1', P, VAULT, ME, 10n * E18), tr(1001500, '0xb1', USDT, ME, VAULT, 160n * E18),
    tr(1002500, '0xb2', P, ME, ST, 10n * E18),
    tr(1012000, '0xb4', P, POOL, OLD, 2n * E18), tr(1012000, '0xb4', USDT, OLD, POOL, 30n * E18),
    { address: ST, topics: [EU, '0x' + w(ME), '0x' + w(77)], data: '0x' + [1n, 10n * E18, E18 / 2n].map(w).join(''), blockNumber: hx(1025000), transactionHash: '0xb3' },
    tr(1025000, '0xb3', P, ST, ME, 95n * E18 / 10n),
  ].filter((l) => !(mode === 'event-only' && l.transactionHash === '0xb3' && l.address === P))
    .map((l, i) => ({ ...l, logIndex: hx(i) }));
  const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms, 1), ...a);
  Date.now = () => (1700000000 + 1030020 + (mode === 'stale-head' ? 7200 : 0)) * 1000;
  const balance = (a, blk) => {
    let v = 1000n * E18;
    for (const l of chain) if (l.address === P && parseInt(l.blockNumber, 16) <= blk) { if (l.topics[2].endsWith(a)) v += BigInt(l.data); if (l.topics[1].endsWith(a)) v -= BigInt(l.data); }
    return v;
  };
  let part = 0, unlockReceipts = 0;
  const one = (url, q) => {
    const ok = (result) => ({ id: q.id, result }), bad = (message) => ({ id: q.id, error: { message } }), p = q.params;
    if (q.method === 'eth_blockNumber') return mode === 'head-429' ? { message: 'Too many requests' } : ok(hx(1030020));
    if (q.method === 'eth_getBlockByNumber') return ok({ timestamp: hx(1700000000 + parseInt(p[0], 16)) });
    if (q.method === 'eth_getTransactionReceipt') {
      let omittedTopic;
      if (p[0] === '0xb3') {
        if (mode === 'missing-receipt-transfer') omittedTopic = T;
        if (mode === 'missing-receipt-event') omittedTopic = EU;
        if (mode === 'partial-receipt-first') {
          console.log(`fake unlock receipt: ${url}`);
          if (unlockReceipts++ === 0) omittedTopic = EU;
        }
      }
      const logs = chain.filter((l) => l.transactionHash === p[0] && l.topics[0] !== omittedTopic)
        .map((l) => ({ ...l, logIndex: '0x0' + l.logIndex.slice(2) })); // 两个来源的下标写法不同，数值相同
      return ok({ logs });
    }
    if (q.method === 'eth_getLogs') {
      const { address, topics, fromBlock, toBlock } = p[0], f = parseInt(fromBlock, 16), t = parseInt(toBlock, 16);
      if (!Array.isArray(address) || !Array.isArray(topics[0])) return bad('expected one filter for transfers and unlocks');
      if (url.includes('publicnode') && f < 1030020 - 10000) return bad('Archive requests require a personal token');
      if (mode === 'no-archive' && !url.includes('publicnode')) return bad('Rate limit exceeded');
      if (mode === 'stops-midway' && !url.includes('publicnode') && t > 1010000) return bad('Rate limit exceeded');
      if (mode === 'missing-logs' && f <= 1002500 && t >= 1002500) return ok([]);
      if (mode.startsWith('missing-buy') && f <= 1012000 && t >= 1012000) return ok([]);
      return ok(chain.filter((l) => !(mode === 'missing-event' && l.topics[0] === EU) && address.includes(l.address) && topics[0].includes(l.topics[0]) && parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t));
    }
    if (q.method === 'eth_call') {
      const blk = parseInt(p[1], 16);
      if (p[0].to === ST) return ok('0x' + [10n * E18, 0n, 0n, 77n, 1700000001n, 0n, 0n, 0n, 1n].map(w).join('')); // getLock
      if (p[0].to === P) return ok('0x' + w(balance(p[0].data.slice(-40), blk)));
      const as = p[0].data.slice(10).split('70a08231').slice(1).map((x) => x.slice(24, 64)); // Multicall3 aggregate3(balanceOf…)
      return ok('0x' + [32, as.length, ...as.map((_, i) => as.length * 32 + i * 128), ...as.flatMap((a) => [1, 64, 32, balance(a, blk)])].map(w).join(''));
    }
    return bad('unexpected ' + q.method);
  };
  globalThis.fetch = async (url, o) => {
    if (url.includes('costs.json')) {
      // old-live：线上是旧脚本写的 v1，区块比种子新，但跳过了种子里补回的记录
      const base = mode === 'old-live' ? { v: 1, block: 1010000, t: 6, a: {}, unl: [], inc: {}, gaps: [[1000001, 1009000]] }
        : { v: V, block: 1000000, t: 5, a: { [OLD]: [0, 5, 50, 0] }, unl: [], inc: {}, gaps: [] };
      const owner = '0x' + OLD.slice(2).toUpperCase();
      if (mode === 'missing-buy-inc') { delete base.a[OLD]; base.inc[owner] = 2; }
      if (mode === 'missing-buy-unl') { delete base.a[OLD]; base.unl.push([1700000000, owner, 1, 2, 0.1, 76, '0xb0', 1699990000]); }
      return { ok: true, json: async () => base };
    }
    if (url.includes('snapshot.json')) return { ok: false };
    const b = JSON.parse(o.body);
    if (mode === 'hang' && Array.isArray(b)) return new Promise(() => real(() => {}, 60000));
    let r = Array.isArray(b) ? b.map((q) => one(url, q)) : one(url, b);
    // 每种批量请求第一次只回一条，模拟限流
    if (mode === 'partial-first' && Array.isArray(b) && b.length > 1 && part++ % 2 === 0) r = r.slice(0, 1);
    return { json: async () => r };
  };
}
function run(mode, { timeout } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lock-costs-')), out = join(dir, 'costs.json');
  try {
    // 仓库种子：比线上旧，内容为空；old-live 时种子才是对的
    mkdirSync(join(dir, 'lock-monitor'));
    writeFileSync(join(dir, 'lock-monitor/costs.json'), JSON.stringify(mode === 'old-live' ? { v: V, block: 1000000, t: 5, a: { [OLD]: [0, 5, 50, 0] }, unl: [], inc: {}, gaps: [] }
      : { v: V, block: 900000, t: 1, a: {}, unl: [], inc: {}, gaps: [] }));
    writeFileSync(out, readFileSync(join(dir, 'lock-monitor/costs.json'))); // 工作流里 build.mjs 先把种子复制过去
    const mock = 'data:text/javascript,' + encodeURIComponent(`(${fakeNode})(${JSON.stringify(mode)}, ${V})`);
    const p = spawnSync(process.execPath, ['--import', mock, SCRIPT, out], { cwd: dir, encoding: 'utf8', timeout });
    return { code: p.status, log: p.stdout + p.stderr, j: JSON.parse(readFileSync(out, 'utf8')) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const ME = '0x' + '11'.repeat(20), OLD = '0x' + '2a'.repeat(20);

for (const mode of ['normal', 'partial-first', 'missing-event', 'event-only', 'partial-receipt-first', 'old-live']) test(`lock-costs: reaches head with every record (${mode})`, () => {
  const { code, log, j } = run(mode);
  assert.equal(code, 0, log);
  assert.equal(j.block, 1030000);
  assert.deepEqual(j.a, { [OLD]: [0, 7, 80, 0], [ME]: [0, 10, 160, 0] });
  assert.deepEqual(j.unl, [[1701025000, ME, 1, 10, 0.5, 77, '0xb3', 1700000001]]);
  assert.deepEqual(j.gaps, []);
  if (mode === 'partial-receipt-first') {
    const nodes = [...log.matchAll(/^fake unlock receipt: (.+)$/gm)].map((m) => m[1]);
    assert.equal(nodes.length, 2);
    assert.notEqual(nodes[0], nodes[1]);
  }
});

test('lock-costs: archive nodes refuse -> base kept, exit 1', () => {
  const { code, log, j } = run('no-archive');
  assert.equal(code, 1); assert.match(log, /::error/); assert.equal(j.block, 1000000); assert.deepEqual(j.a, { [OLD]: [0, 5, 50, 0] });
});

test('lock-costs: archive stops midway -> verified progress kept, exit 1', () => {
  const { code, log, j } = run('stops-midway');
  assert.equal(code, 1); assert.match(log, /::error/);
  assert.ok(j.block > 1002500 && j.block <= 1010000, String(j.block));
  assert.deepEqual(j.a[ME], [0, 10, 160, 0]);
});

test('lock-costs: node silently drops a lock -> base kept, exit 1', () => {
  const { code, log, j } = run('missing-logs');
  assert.equal(code, 1); assert.match(log, /logs incomplete/); assert.equal(j.block, 1000000);
});

test('lock-costs: node silently drops a buy from an unlisted pool -> stops before it, exit 1', () => {
  const { code, log, j } = run('missing-buy');
  assert.equal(code, 1); assert.match(log, /logs incomplete/); assert.equal(j.block, 1010000); assert.deepEqual(j.a[OLD], [0, 5, 50, 0]);
});

for (const field of ['inc', 'unl']) test(`lock-costs: node drops a buy for an address only in ${field} -> stops before it, exit 1`, () => {
  const { code, log, j } = run(`missing-buy-${field}`);
  assert.equal(code, 1);
  assert.match(log, /logs incomplete/);
  assert.equal(j.block, 1010000);
  assert.deepEqual(j.a, { [ME]: [0, 10, 160, 0] });
});

for (const kind of ['event', 'transfer']) test(`lock-costs: all receipts miss an unlock transaction ${kind} -> stops before it, exit 1`, () => {
  const { code, log, j } = run(`missing-receipt-${kind}`);
  assert.equal(code, 1);
  assert.match(log, /receipt incomplete/);
  assert.equal(j.block, 1020000);
  assert.deepEqual(j.unl, []);
});

test('lock-costs: killed by the workflow timeout -> live base already written, not the older seed', () => {
  const { j } = run('hang', { timeout: 4000 });
  assert.equal(j.block, 1000000); assert.deepEqual(j.a, { [OLD]: [0, 5, 50, 0] });
});

for (const mode of ['head-429', 'stale-head']) test(`lock-costs: no usable chain head -> exit 1 (${mode})`, () => {
  const { code, log } = run(mode);
  assert.equal(code, 1); assert.match(log, /::error/);
});
