/* OKAI 矿池每日 0 点结算（GitHub Actions 常驻版）
   ①抓 OKX 实时 OKB 价 ②dailySettle 写入当日价并一次性结算当天收益 ③OKAI 每日通缩燃烧 ④奖池余额体检
   私钥只从环境变量 OKAI_KEEPER_KEY 读取（GitHub Secret），绝不写进仓库、绝不打印。 */
import { ethers } from 'ethers';

const POOL = '0x521c3480a6b1ee623c33c358ac21f0863762781b'; // 矿池 V2
const OKAI = '0x6C378f026f8fd1a99E25D8495280396854485918'; // OKAI 代币
const RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com', 'https://xlayer.drpc.org'];
const LOW_BAL = 0.05; // 奖池低于该值告警（OKB）

const KEY = process.env.OKAI_KEEPER_KEY;
const DRY = process.env.DRY_RUN === '1'; // 演练模式：只抓价和体检，不发交易
if (!KEY) { console.error('缺少 OKAI_KEEPER_KEY'); process.exit(1); }

const poolIface = new ethers.Interface([
  'function dailySettle(uint256 price)',
  'function lastSettleTime() view returns (uint256)',
  'function dayCount() view returns (uint256)'
]);
const okaiIface = new ethers.Interface(['function dailyBurn()']);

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

for (const rpc of RPCS) {
  try {
    const provider = new ethers.JsonRpcProvider(rpc);
    const wallet = new ethers.Wallet(KEY, provider);
    const pool = new ethers.Contract(POOL, poolIface, wallet);

    const last = Number(await pool.lastSettleTime());
    const now = Math.floor(Date.now() / 1000);
    if (last > 0 && now - last < 86400) {
      console.log(`距上次结算未满 24 小时（还差约 ${Math.ceil((last + 86400 - now) / 60)} 分钟），本次跳过`);
      process.exit(0);
    }

    const bal = await provider.getBalance(wallet.address);
    if (bal < ethers.parseEther('0.0005')) {
      console.error(`部署钱包 OKB 不足：${ethers.formatEther(bal)}`);
      process.exit(1);
    }

    if (DRY) {
      console.log('演练模式：跳过发送 dailySettle');
      console.log(`奖池 OKB 余额：${parseFloat(ethers.formatEther(await provider.getBalance(POOL)))}`);
      process.exit(0);
    }

    const tx = await pool.dailySettle(price);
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

    console.log('今日 0 点结算完成');
    process.exit(0);
  } catch (e) {
    console.log(`${rpc} 失败：${e.shortMessage || e.message}`);
  }
}
console.error('所有节点都失败，本次未结算');
process.exit(1);
