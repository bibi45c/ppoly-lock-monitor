# ppoly-lock-monitor

pPOLY 锁仓看板（非官方）：实时统计 Paimon pPOLY「Unicorn HODLer」锁仓的 BSC 链上数据，包括总锁仓与占比、6 个月锁 / IPO 锁分布、锁仓曲线、单地址锁仓量分布、二级价格、最近锁仓与全部锁仓地址，以及季度回购日程。

线上地址：https://juiceless.cn/ppoly-lock-monitor/lock-monitor/

部署方式沿用 [pages-deploy-template](https://github.com/bibi45c/pages-deploy-template)（`scripts/build.mjs` + `.github/workflows/pages.yml`），推送到 `main` 即自动发布。

## 目录

| 路径 | 说明 |
|---|---|
| `lock-monitor/` | 看板页面（单个 `index.html`，无构建步骤）；`fonts/` 是裁剪过的 IBM Plex，按 OFL 授权改名为 Board Sans / Board Mono，许可证在同目录 |
| `scripts/lock-snapshot.mjs` | 锁仓快照：Pages 构建时运行，输出 `_site/lock-monitor/snapshot.json` |
| `scripts/lock-costs.mjs` | 购入均价：Pages 构建时增量扫链，输出 `_site/lock-monitor/costs.json` |
| `scripts/rate-limit.test.mjs` | 限流和漏日志的回归测试（假节点，不联网） |
| `scripts/build.mjs` | 模板自带的站点构建脚本 |

## 数据来源

- 锁仓合约：`0xde4da55b45c4634517111d3e4fd8f3a39c643bf9`（BSC，代理，实现未验证源码；ABI 取自 Paimon 前端）
  - `getLock(address)` → amount, usdtBase, accruedPoints, tokenId, createdAt, lockStart, lockEnd, lastAccrualTime, lockType（0 = 6 个月，1 = IPO）, convertedAt
  - `totalLockedAmount()`、`activeLockCount()`
- 徽章 NFT：`0x3507b3ef34998dc87157658432bad694b96927ce`，每个锁仓一枚，tokenId 从 1 递增；逐个 `ownerOf` 得到全部锁仓地址（连续 8 个不存在即停止）
- pPOLY：`0x1d80392d12caaaf9e333bb0bb7f021eacf297fe6`，总量 322,580.65
- 链上读取：`bsc-rpc.publicnode.com` 批量 `eth_call`（备用 `bsc-dataseed.bnbchain.org`）
- 二级价格：DexScreener，取 BSC 上 pPOLY/稳定币池中流动性最大的一个

## 快照

页面打开时先读 `snapshot.json` 画首屏，再直接读链刷新，之后每分钟刷新一次。快照由 Pages 工作流每 30 分钟重建（GitHub 定时任务可能延迟），`hist` 字段在上一次线上快照的基础上追加一点（间隔 ≥ 20 分钟），形成总锁仓的历史记录。

快照字段 `locks` 为列式数组：`[tokenId, owner, lockType, amount, usdtBase, createdAt, lockStart, lockEnd, convertedAt, lastAccrualTime, walletBalance]`（`walletBalance` 为该地址钱包内未锁的 pPOLY；末两列为后加，旧快照可能缺）。

## 购入均价

`costs.json` 的 `a` 字段为每个地址 `[认购量, 二级买入量, 买入花费, 无法定价量]`，`block` 为已扫到的区块：

- 认购：来自分发合约 `0x4e1c45383d2bf75a726d6644b5afc578925c61f5` 的转入，按发行价 $15.5 计
- 二级买入：同一笔交易里该地址付出了稳定币（USDT / USDC / BUSD / FDUSD / USD1 / U），价格 = 付出稳定币 ÷ 净收到 pPOLY
- 无法定价：别的地址转入、LP 撤出等，不计入均价，只在悬停提示里列出

历史部分是 2026-12-17 用 BscScan 逐地址回填 47 个锁仓地址得到的（截至区块 139845239），之后由 `scripts/lock-costs.mjs` 扫链累加；仓库里的种子 `lock-monitor/costs.json` 已于 2026-12-31 补到区块 142505328。工作流每次取线上和种子里 `block` 较大的一份，接着扫 pPOLY Transfer 和提前解锁事件，并读收据累加：

- 日志来源：最近约 1 万个区块（约 75 分钟）用 publicnode，它免 key 只能回查这么多（2026-12-31 实测）；更早的用 `rpc.sentio.xyz/bsc`（单段 100 区块、一次 5 段），失败时换 `56.rpc.thirdweb.com`（单次 1000 区块，限流很严），都不用 key
- 对账：每 5000 个区块一段，`a`、`inc`、`unl` 里已有记录的地址、本段 pPOLY 转账涉及的地址和基础设施地址，段内 pPOLY 净转入都必须等于首尾两个区块的余额差；不等说明节点漏了日志，这一段作废。扫链日志和交易收据交叉核对提前解锁事件：取收据时，该交易在扫链返回的转账和解锁事件都必须在收据中找到，缺了就换节点重取；只在收据里的解锁事件也会记录。余额对账查不出买卖双方都不在名单里的转账，也查不出同一地址在同一段内等量转入、转出且节点恰好漏掉这些日志的情况
- 不跳过区块：每段对完账就写盘，读链失败或到时限（480 秒）就停在上一段末尾，下次接着扫。`gaps` 只用来记确定补不回来的区间，目前为空
- `v`：2 表示连续扫描并对过账的数据；`v` 不是 2 的线上文件（旧脚本写的，可能跳过区块）不会当基准
- 失败会报红：没扫到最新、或节点给的最新区块已超过 30 分钟时，脚本退出码为 1，站点照常发布，但工作流最后的 `check` 任务失败，GitHub 会发失败通知

种子之后才首次锁仓、且更早就持有 pPOLY 的地址，更早的买入没有记录，需要再回填。

回购资格按 Paimon 锁仓页 FAQ：到回购日持有徽章满 30 天即可参与，可卖上限为锁仓量，所以截止后的加仓也计入。`inc` 字段（12/01 08:00 北京、区块 136706449 之后各地址的加仓）仍由 `scripts/lock-costs.mjs` 累计，页面目前不使用。

`unl` 字段为提前解锁记录 `[时间, 地址, 锁类型, 锁仓量, 罚没, 徽章 tokenId, 交易哈希, 锁仓时间]`：锁仓合约事件 topic 以 `0xd537899c` 开头，罚 5%，徽章随之销毁。种子里的 4 条（徽章 #18 #21 #22 #36）来自 BscScan，之后由工作流根据扫链日志和交易收据按徽章去重追加；锁仓时间取解锁前的线上 `snapshot.json`，取不到就向历史节点查解锁前一个区块的 `getLock`，还不行记 0。页面「提前解锁明细」卡片用它列出每次解锁（默认 5 条），现钱包余额实时读链。

## 回购轮次

首轮 2026-12-31 13:00（北京）开始，单价 15.5 USDT，额度 1,000 枚全部买完，数据来自回购合约 `0xb6e7246ef8aed47a3eb8a5e04827d4492ffa09d3` 的 `currentRound`（2026-12-31 核对）。下一轮 2027-03-31，3-24 公布价格与额度，日期取自 Paimon 官网代码。

轮次是手工更新的：每轮结束后改 `lock-monitor/index.html` 里的 `LAST`、`ROUND`，给 `DONE` 加一行，再改页面里写着轮次和日期的字（中英文都要改）。

## 中英文

默认中文，`?lang=en` 看英文，页面右上角可切换并记住选择。英文写在 `data-en` / `data-en-title` 属性、脚本的 `L(中文, 英文)` 和 `labels.json` 的 `why_en` 里，改中文时一起改。

页面里 `board-style` 标记之间的样式和图表代码由看板共用样式生成，不要直接改。

页脚浏览量用 blog 的 GoatCounter 站点 `bibi45`：`views.js` 是看板共用脚本，`goatcounter.js` 是官方脚本原样（ISC 许可）。公开数字最多晚 4 小时，读不到或还是 0 时不显示。只在 `juiceless.cn` 上计数，本机预览和 fork 不计。

## 关联地址

`lock-monitor/labels.json` 为人工整理的关联地址分组（2026-12-17，依据 BscScan）：锁仓地址之间的 pPOLY 转账、首笔 gas 来源（Funded By）。交易所热钱包、DEX 路由、池子等共同来源不算关联。新出现的锁仓地址不会自动归组，需要再整理。

页面「锁仓地址」表中，徽章获得时间（`createdAt`）晚于下一轮回购日前 30 天的行置灰，表示赶不上下一轮回购（官方口径：持有徽章满 30 天；快照细则未公布）。

## 本地预览

```bash
node scripts/build.mjs
node scripts/lock-snapshot.mjs _site/lock-monitor/snapshot.json
node scripts/lock-costs.mjs _site/lock-monitor/costs.json
npx serve _site
node --test scripts/rate-limit.test.mjs   # 限流回归测试
```
