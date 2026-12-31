/* OKAI 矿池每日结算（合约 V5 · GitHub Actions 兜底版）
   V4 合约按「自然日（UTC+8）」判断是否已结算，所以本脚本可以高频跑：
   ①读链上 lastSettleDay ②今天还没结算 → 抓 OKX/Gate 实时 OKB 价 + 按定价模型算当日 OKAI 价 → dailySettle
   ③落后多天 → 先 settleBackfill 把漏掉的历史天补录 ④OKAI 每日通缩燃烧 ⑤奖池余额体检
   私钥只从环境变量 OKAI_KEEPER_KEY 读取（GitHub Secret），绝不写进仓库、绝不打印。 */
import { ethers } from 'ethers';

const POOL = process.env.POOL_ADDR || '0x7a60d41614AE4dd496176e1EF4f0B2701B32Cf20'; // 矿池合约 V5（U 计价 + 3 倍算力）
const OKAI = process.env.OKAI_ADDR || '0x6C378f026f8fd1a99E25D8495280396854485918'; // OKAI 代币
const RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com', 'https://xlayer.drpc.org'];
const LOW_BAL = 0.05;      // 奖池低于该值告警（OKB）
const MAX_BACKFILL = 60;   // 单次最多补录天数（与合约 MAX_DAYS_SETTLE 一致）
const TZ = 8 * 3600;       // UTC+8

/* OKAI 定价模型（未上 DEX 前由项目方定价）：第 d 天价 = 初始价 × ∏(1 + 第 i 天涨幅)
   与云函数 keeper、前端 K 线同一套公式；上 DEX 后改成抓真实市场价即可 */
const OKAI_BASE = parseFloat(process.env.OKAI_BASE_PRICE || '0.0001');
const OKAI_GAIN_MIN = 0.01, OKAI_GAIN_MAX = 0.015;
const frac = x => x - Math.floor(x);
const okaiGain = i => OKAI_GAIN_MIN + frac(Math.sin(i * 127.1) * 43758.5453) * (OKAI_GAIN_MAX - OKAI_GAIN_MIN);
function okaiPriceAt(d) {
  let p = OKAI_BASE;
  for (let i = 0; i < d; i++) p *= (1 + okaiGain(i));
  return BigInt(Math.round(p * 1e18));   // 18 位计价 U/枚
}

const KEY = process.env.OKAI_KEEPER_KEY;
const DRY = process.env.DRY_RUN === '1'; // 演练模式：只抓价和体检，不发交易
if (!KEY) { console.error('缺少 OKAI_KEEPER_KEY'); process.exit(1); }

const poolIface = new ethers.Interface([
  'function dailySettle(uint256 price, uint256 okaiPrice)',
  'function settleBackfill(uint256[] prices, uint256[] okaiPrices)',
  'function lastSettleDay() view returns (uint256)',
  'function lastSettleTime() view returns (uint256)',
  'function dayCount() view returns (uint256)',
  'function userCount() view returns (uint256)',
  'function currentPrice() view returns (uint256)',
  'function currentOkaiPrice() view returns (uint256)'
]);
const okaiIface = new ethers.Interface(['function dailyBurn()']);

const dayNumber = ts => Math.floor((ts + TZ) / 86400);

async function fetchPrice() {
  try {
    const r = await fetch('https://www.okx.com/api/v5/market/ticker?instId=OKB-USDT', { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const v = parseFloat(j?.data?.[0]?.last);
    if (v > 0) return Math.round(v * 1e6);
  } catch (e) { console.log('OKX 抓价失败：' + e.message); }
  try {
    const r = await fetch('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=OKB_USDT', { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const v = parseFloat(j?.[0]?.last);
    if (v > 0) return Math.round(v * 1e6);
  } catch (e) { console.log('Gate.io 抓价失败：' + e.message); }
  return 0;
}

const price = await fetchPrice();
if (!price || price < 1e6) {
  console.error('两个数据源都抓不到有效价格，本次不结算（避免按 1 OKB = 1 U 错算）');
  process.exit(1);
}
console.log(`OKB 实时价：${price / 1e6} U`);

const now = Math.floor(Date.now() / 1000);
const today = dayNumber(now);
console.log(`当前自然日编号：${today}`);

for (const rpc of RPCS) {
  try {
    const provider = new ethers.JsonRpcProvider(rpc);
    const wallet = new ethers.Wallet(KEY, provider);
    const pool = new ethers.Contract(POOL, poolIface, wallet);

    const dayCount = Number(await pool.dayCount());
    const lastDay = Number(await pool.lastSettleDay());
    console.log(`链上已结算 ${dayCount} 天，上次结算日编号 ${lastDay}`);

    // 今天已经结算过 → 跳过（合约也会拒绝，重复跑无副作用）
    if (dayCount > 0 && today <= lastDay) {
      console.log('今日已结算，本次跳过');
      process.exit(0);
    }

    const bal = await provider.getBalance(wallet.address);
    if (bal < ethers.parseEther('0.0005')) {
      console.error(`部署钱包 OKB 不足：${ethers.formatEther(bal)}`);
      process.exit(1);
    }

    if (DRY) {
      console.log('演练模式：跳过发送交易');
      console.log(`奖池 OKB 余额：${parseFloat(ethers.formatEther(await provider.getBalance(POOL)))}`);
      process.exit(0);
    }

    // 落后多天：先补录缺失的历史天（用当前价，历史价无法可靠回溯）
    const missing = dayCount > 0 ? today - lastDay - 1 : 0;
    let next = dayCount;                                   // 下一次写入合约的天序号
    if (missing > 0) {
      const n = Math.min(missing, MAX_BACKFILL);
      console.log(`漏结算 ${missing} 天，本次补录 ${n} 天`);
      const prices = new Array(n).fill(price);
      const okaiPrices = [];
      for (let i = 0; i < n; i++) okaiPrices.push(okaiPriceAt(next++));
      const btx = await pool.settleBackfill(prices, okaiPrices);
      console.log('settleBackfill 已提交：' + btx.hash);
      const brc = await btx.wait();
      if (brc.status !== 1) throw new Error('settleBackfill 执行失败');
      if (missing > n) console.log(`::warning::仍落后 ${missing - n} 天，下次运行继续补录`);
    }

    // 今日结算：同时写入 OKB 价与当日 OKAI 价
    const okaiPrice = okaiPriceAt(next);
    console.log(`当日 OKAI 价：${Number(okaiPrice) / 1e18} U`);
    const tx = await pool.dailySettle(price, okaiPrice);
    console.log('dailySettle 已提交：' + tx.hash);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error('dailySettle 执行失败');
    console.log(`dailySettle 成功，已结算天数：${Number(await pool.dayCount())}`);

    try {
      const burnTx = await wallet.sendTransaction({ to: OKAI, data: okaiIface.encodeFunctionData('dailyBurn') });
      await burnTx.wait();
      console.log('OKAI dailyBurn 成功：' + burnTx.hash);
    } catch (e) { console.log('dailyBurn 跳过：' + (e.shortMessage || e.message)); }

    const poolBal = parseFloat(ethers.formatEther(await provider.getBalance(POOL)));
    console.log(`奖池 OKB 余额：${poolBal}`);
    if (poolBal < LOW_BAL) {
      console.log(`::warning::奖池余额低于 ${LOW_BAL} OKB，用户领取会失败，请尽快注资到 ${POOL}`);
    }

    console.log('今日结算完成');
    process.exit(0);
  } catch (e) {
    console.log(`${rpc} 失败：${e.shortMessage || e.message}`);
  }
}
console.error('所有节点都失败，本次未结算');
process.exit(1);
