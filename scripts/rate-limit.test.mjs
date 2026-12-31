// 限流和漏数据的回归测试，全部用假节点，不联网。用法：node --test scripts/rate-limit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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
// 假链：基准区块 1,000,000，最新 1,030,020；买家在 1,001,500 用 160 USDT 买 10 pPOLY，1,002,500 锁仓，1,025,000 提前解锁
function fakeNode(mode) {
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', EU = '0xd537899c199f0331117bf0981cac4cc63538cb2d8ad54415955ca3a16fbff9af';
  const P = '0x1d80392d12caaaf9e333bb0bb7f021eacf297fe6', ST = '0xde4da55b45c4634517111d3e4fd8f3a39c643bf9', VAULT = '0x238a358808379702088667322f80ac48bad5e6c4', USDT = '0x55d398326f99059ff775485246999027b3197955';
  const ME = '0x' + '11'.repeat(20), w = (x) => BigInt(x).toString(16).padStart(64, '0'), E18 = 10n ** 18n, hx = (x) => '0x' + x.toString(16);
  const tr = (block, tx, token, f, to, v) => ({ address: token, topics: [T, '0x' + w(f), '0x' + w(to)], data: '0x' + w(v), blockNumber: hx(block), transactionHash: tx });
  const chain = [
    tr(1001500, '0xb1', P, VAULT, ME, 10n * E18), tr(1001500, '0xb1', USDT, ME, VAULT, 160n * E18),
    tr(1002500, '0xb2', P, ME, ST, 10n * E18),
    { address: ST, topics: [EU, '0x' + w(ME), '0x' + w(77)], data: '0x' + [1n, 10n * E18, E18 / 2n].map(w).join(''), blockNumber: hx(1025000), transactionHash: '0xb3' },
    tr(1025000, '0xb3', P, ST, ME, 95n * E18 / 10n),
  ];
  const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms, 1), ...a);
  let part = 0;
  const one = (url, q) => {
    const ok = (result) => ({ id: q.id, result }), bad = (message) => ({ id: q.id, error: { message } }), p = q.params;
    if (q.method === 'eth_blockNumber') return ok(hx(1030020));
    if (q.method === 'eth_getBlockByNumber') return ok({ timestamp: hx(1700000000 + parseInt(p[0], 16)) });
    if (q.method === 'eth_getTransactionReceipt') return ok({ logs: chain.filter((l) => l.transactionHash === p[0]) });
    if (q.method === 'eth_getLogs') {
      const f = parseInt(p[0].fromBlock, 16), t = parseInt(p[0].toBlock, 16);
      if (url.includes('publicnode') && f < 1030020 - 10000) return bad('Archive requests require a personal token');
      if (mode === 'no-archive' && !url.includes('publicnode')) return bad('Rate limit exceeded');
      if (mode === 'stops-midway' && !url.includes('publicnode') && t > 1010000) return bad('Rate limit exceeded');
      if (mode === 'missing-logs' && f <= 1002500 && t >= 1002500) return ok([]);
      return ok(chain.filter((l) => p[0].address.includes(l.address) && p[0].topics[0].includes(l.topics[0]) && parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t));
    }
    if (q.method === 'eth_call') {
      const blk = parseInt(p[1], 16);
      if (p[0].to === ST) return ok('0x' + [10n * E18, 0n, 0n, 77n, 1700000001n, 0n, 0n, 0n, 1n].map(w).join('')); // getLock
      const a = '0x' + p[0].data.slice(-40); let v = 1000n * E18;
      for (const l of chain) if (l.address === P && parseInt(l.blockNumber, 16) <= blk) { if (l.topics[2].endsWith(a.slice(2))) v += BigInt(l.data); if (l.topics[1].endsWith(a.slice(2))) v -= BigInt(l.data); }
      return ok('0x' + w(v));
    }
    return bad('unexpected ' + q.method);
  };
  globalThis.fetch = async (url, o) => {
    if (url.includes('costs.json')) return { ok: true, json: async () => ({ v: 1, block: 1000000, t: 5, a: {}, unl: [], inc: {}, gaps: [] }) };
    if (url.includes('snapshot.json')) return { ok: false };
    const b = JSON.parse(o.body);
    let r = Array.isArray(b) ? b.map((q) => one(url, q)) : one(url, b);
    // 每种批量请求第一次只回一条，模拟限流
    if (mode === 'partial-first' && Array.isArray(b) && b.length > 1 && part++ % 2 === 0) r = r.slice(0, 1);
    return { json: async () => r };
  };
}
function run(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'lock-costs-')), out = join(dir, 'costs.json');
  try {
    const mock = 'data:text/javascript,' + encodeURIComponent(`(${fakeNode})(${JSON.stringify(mode)})`);
    const p = spawnSync(process.execPath, ['--import', mock, pathToFileURL(resolve('scripts/lock-costs.mjs')).pathname.replace(/^\/([A-Za-z]:)/, '$1'), out], { cwd: dir, encoding: 'utf8' });
    return { code: p.status, log: p.stdout + p.stderr, j: JSON.parse(readFileSync(out, 'utf8')) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const ME = '0x' + '11'.repeat(20);

for (const mode of ['normal', 'partial-first']) test(`lock-costs: reaches head across an old gap (${mode})`, () => {
  const { code, log, j } = run(mode);
  assert.equal(code, 0, log);
  assert.equal(j.block, 1030000);
  assert.deepEqual(j.a[ME], [0, 10, 160, 0]);
  assert.deepEqual(j.unl, [[1701025000, ME, 1, 10, 0.5, 77, '0xb3', 1700000001]]);
  assert.deepEqual(j.gaps, []);
});

test('lock-costs: archive nodes refuse -> base kept, exit 1', () => {
  const { code, log, j } = run('no-archive');
  assert.equal(code, 1); assert.match(log, /::error/); assert.equal(j.block, 1000000); assert.deepEqual(j.a, {});
});

test('lock-costs: archive stops midway -> verified progress kept, exit 1', () => {
  const { code, log, j } = run('stops-midway');
  assert.equal(code, 1); assert.match(log, /::error/);
  assert.ok(j.block > 1002500 && j.block <= 1010000, String(j.block));
  assert.deepEqual(j.a[ME], [0, 10, 160, 0]);
});

test('lock-costs: node silently drops logs -> balances disagree, base kept, exit 1', () => {
  const { code, log, j } = run('missing-logs');
  assert.equal(code, 1); assert.match(log, /logs incomplete/); assert.equal(j.block, 1000000);
});
