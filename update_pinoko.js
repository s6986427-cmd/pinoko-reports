#!/usr/bin/env node
/**
 * 皮諾可 UShow 報表自動更新腳本
 *
 * node update_pinoko.js full   → 全量更新（凌晨 1:00）
 * node update_pinoko.js today  → 只更新今日銷售（13:00~01:00 每小時）
 */

const IS_CLOUD = !!process.env.GITHUB_ACTIONS;
const { chromium } = IS_CLOUD
  ? require('playwright')
  : require('/Users/chun/Library/Mobile Documents/com~apple~CloudDocs/下載項目/chun/stock-screener/node_modules/playwright');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const BASE_DIR = IS_CLOUD ? __dirname : '/Users/chun/Desktop/台南浪漫';
const PINOKO_WEB_DIR = IS_CLOUD ? __dirname : '/Users/chun/Desktop/pinoko-web';
const MODE = process.argv[2] || 'today';

// ── 時間工具 ──────────────────────────────────────────────────────────────────

function getTaipeiNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
}
function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function dayBeginStr(d) {
  // UShow DayBegin/DayEnd 格式：YYYY-M-D（不補零）
  return `${d.getFullYear()}-${d.getMonth()+1}-${d.getDate()}`;
}
function displayTime(d) {
  const h = d.getHours(), m = String(d.getMinutes()).padStart(2,'0');
  return `${d.getFullYear()}/${d.getMonth()+1}/${d.getDate()} ${h<12?'上午':'下午'}${h%12||12}:${m}`;
}
function getBusinessDate(now) {
  // 凌晨 6 點前視為前一個業務日
  if (now.getHours() < 6) {
    const prev = new Date(now.getTime());
    prev.setDate(prev.getDate() - 1);
    return prev;
  }
  return now;
}

// ── 路徑工具 ──────────────────────────────────────────────────────────────────

function monthDir(year, month) {
  return path.join(BASE_DIR, String(year), `${month}月`);
}
function ensureDir(year, month) {
  if (IS_CLOUD) return PINOKO_WEB_DIR;
  const d = monthDir(year, month);
  if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); console.log('建立資料夾:', d); }
  return d;
}

// ── 天氣（台南，Open-Meteo，免金鑰）──────────────────────────────────────────────

const WEATHER_CODE_MAP = {
  0: '晴天', 1: '大致晴朗', 2: '多雲', 3: '陰天',
  45: '起霧', 48: '霧淞',
  51: '毛毛雨（弱）', 53: '毛毛雨（中）', 55: '毛毛雨（強）',
  56: '凍雨（弱）', 57: '凍雨（強）',
  61: '小雨', 63: '中雨', 65: '大雨',
  66: '凍雨（弱）', 67: '凍雨（強）',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '短暫陣雨（弱）', 81: '短暫陣雨（中）', 82: '短暫陣雨（強）',
  85: '陣雪（弱）', 86: '陣雪（強）',
  95: '雷雨', 96: '雷雨挾冰雹（弱）', 99: '雷雨挾冰雹（強）',
};

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let d = ''; res.on('data', c => d+=c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } });
    }).on('error', reject);
  });
}

async function fetchTodayWeather() {
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=22.99&longitude=120.21&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weathercode&timezone=Asia%2FTaipei&forecast_days=1';
    const r = await httpsGetJson(url);
    const d = r.daily;
    if (!d || !d.time || !d.time.length) return null;
    return {
      tempMax: d.temperature_2m_max[0],
      tempMin: d.temperature_2m_min[0],
      precipitation: d.precipitation_sum[0],
      code: d.weathercode[0],
      description: WEATHER_CODE_MAP[d.weathercode[0]] || '未知',
    };
  } catch (e) {
    console.log('⚠️ 天氣資料抓取失敗：', e.message.slice(0,80));
    return null;
  }
}

function saveWeatherToPnl(dir, dateLabel, weather) {
  if (!weather) return;
  try {
    const pnlPath = path.join(dir, 'pnl_data.json');
    let pnl = {};
    try { pnl = JSON.parse(fs.readFileSync(pnlPath, 'utf8')); } catch {}
    pnl.days = pnl.days || [];
    let entry = pnl.days.find(d => d.date === dateLabel);
    if (!entry) { entry = { date: dateLabel }; pnl.days.push(entry); }
    entry.weather = weather;
    fs.writeFileSync(pnlPath, JSON.stringify(pnl, null, 2), 'utf8');
    console.log(`✅ ${dateLabel} 天氣已記錄：${weather.description} ${weather.tempMin}~${weather.tempMax}°C`);
  } catch (e) {
    console.log('⚠️ 天氣寫入 pnl_data.json 失敗：', e.message.slice(0,80));
  }
}

// ── API 工具 ──────────────────────────────────────────────────────────────────

function httpGet(apiPath, token) {
  return new Promise((resolve, reject) => {
    https.get({ hostname: 'api.ushowpos.com', path: apiPath, headers: { 'Authorization': `Bearer ${token}` } }, res => {
      let d = ''; res.on('data', c => d+=c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve([]); } });
    }).on('error', reject);
  });
}

function postApi(endpoint, body, token) {
  return new Promise((resolve, reject) => {
    const pd = JSON.stringify(body);
    const req = https.request({
      hostname: 'api.ushowpos.com', path: `/api/reports/${endpoint}`, method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pd) }
    }, res => {
      let d = ''; res.on('data', c => d+=c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error(d.substring(0,200))); } });
    });
    req.on('error', reject); req.write(pd); req.end();
  });
}

function postDirect(path, body, token) {
  return new Promise((resolve, reject) => {
    const pd = JSON.stringify(body);
    const req = https.request({
      hostname: 'api.ushowpos.com', path, method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pd) }
    }, res => {
      let d = ''; res.on('data', c => d+=c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({}); } });
    });
    req.on('error', reject); req.write(pd); req.end();
  });
}

async function fetchProductCatalog(token) {
  const all = []; let page = 1;
  while (true) {
    const r = await postDirect('/api/foods/pages', { showMainFood: true, IsShowOffSale: true, page, pagesize: 200, sortName: null }, token);
    const datas = r.Datas || r.datas || [];
    if (!datas.length) break;
    all.push(...datas);
    if (!r.Pagination?.HasNext) break;
    page++;
  }
  return all;
}

// DayBegin/DayEnd 格式（品牌、商品、代支）
function dayBody(begin, end, page=1, size=200) {
  return { DayBegin: begin, DayEnd: end, Page: page, PageSize: size, ReportType: null, IsReturn: false, SortName: null, IsDesc: 0 };
}

async function fetchDayPages(endpoint, begin, end, token) {
  const all = [];
  let page = 1;
  while (true) {
    const r = await postApi(endpoint, dayBody(begin, end, page, 200), token);
    if (!r.Datas?.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all;
}

async function fetchTimeStatistic(begin, end, token) {
  const all = [];
  let page = 1;
  while (true) {
    const r = await postApi('timestatistic', {
      DayBegin: begin, DayEnd: end, Page: page, PageSize: 25,
      ReportType: 'statistic', IsReturn: false, SortName: null, IsDesc: 0
    }, token);
    if (!r.Datas?.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all.sort((a, b) => parseInt(a.Time) - parseInt(b.Time));
}

// BeginDate/EndDate 格式（sale 每日彙總）
function saleBody(begin, end, page=1, size=200) {
  return { BeginDate: begin, EndDate: end, PageSize: size, CurrentPage: page };
}

async function fetchSalePages(begin, end, token) {
  const all = [];
  let page = 1;
  while (true) {
    const r = await postApi('sale', saleBody(begin, end, page, 200), token);
    if (!r.Datas?.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all;
}

// ── 登入 ──────────────────────────────────────────────────────────────────────

async function getTokenOnce() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.goto('https://cloud-v2.ushowpos.com/login');
    await page.waitForLoadState('networkidle');
    await page.fill('input[type="text"]', process.env.USHOW_ACCOUNT || '00427000');
    await page.fill('input[type="password"]', process.env.USHOW_PASSWORD || 'abc00427000');
    await page.click('button:has-text("登入")');
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2000);
    const token = await page.evaluate(() => localStorage.getItem('token'));
    if (!token) throw new Error('找不到 token');
    return token;
  } finally { await browser.close(); }
}

async function getToken() {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await getTokenOnce();
    } catch (err) {
      if (attempt === MAX_ATTEMPTS) throw err;
      console.log(`登入失敗（第 ${attempt} 次）：${err.message}，10 秒後重試...`);
      await new Promise(r => setTimeout(r, 10000));
    }
  }
}

// ── 商品種類 → 品牌對照表 ─────────────────────────────────────────────────────

const BRAND_MAP_ID = {
  '61bf5fda-b382-4bc6-8385-ded7da326085': '1000',
  'a60ec942-7ddd-4f70-8d92-21e2440f9740': '2000',
  'e8ee982c-3fbb-47f0-917b-98063a721220': '3000',
  'add0e1e4-1e8f-4081-af55-f5fd9aa9d450': '4000',
  'f8bda084-1f4a-4e88-be1f-9ef5ed56827b': '5000',
  '6053ff05-b3a4-4ed6-afe5-f88c1ea9e55e': '6000', // 台灣朝聖之路（2026/8/23 新增）
  '96327c2c-dffe-4e07-8905-69cdc5f76103': '2001', // 美好城市系列/高雄美好事物（2026/8/23 新增）
  '5307b77c-9352-4489-8625-9895b5d50b90': '7000', // 笨道策展/浪人聯名T系列（2026/9/30 新增）
};

async function buildKindBrandMap(token) {
  const kinds = await httpGet('/api/foodkinds/names', token);
  const map = {};
  (Array.isArray(kinds) ? kinds : []).forEach(k => {
    const brand = BRAND_MAP_ID[k.FoodMajorKindId];
    if (brand) map[k.FoodKindNumber] = brand;
  });
  return map; // FoodKindNumber → brand code (1000/2000/3000/4000)
}

// ── 品牌設定 ──────────────────────────────────────────────────────────────────

const BRANDS = [
  { code: '1000', name: '皮諾可',          color: '#5B8FF9', emoji: '🧋' },
  { code: '2000', name: '台南美好事物放送局', color: '#5AD8A6', emoji: '🛍️' },
  { code: '3000', name: '世界漂亮在台協會',  color: '#F6BD16', emoji: '🌏' },
  { code: '5000', name: '懶獸',            color: '#FF9457', emoji: '🦥' },
  { code: '6000', name: '台灣朝聖之路',      color: '#D4A017', emoji: '⛩️' },
  { code: '2001', name: '美好城市系列', color: '#E8590C', emoji: '🏙️' },
  { code: '7000', name: '笨道策展', color: '#9254DE', emoji: '🎪' },
];
const SKIP_KIND = new Set(['折扣','折讓','招待','貼紙促銷','訂金','自訂商品','朝聖護照單件優惠100']);

// ── 衣服款式總數排名：跨品牌、同款同色各尺寸加總，點擊展開看各尺寸（2026/10/12）──
// 原本各品牌商品排名不動（每個尺寸一行），這張是另外加的
// 這兩個函式會用 .toString() 注入桌面互動版的瀏覽器端，所以只用 ES5 寫法、不用反引號
function clothesRankHtml(brands, productsByBrand) {
  var ORDER = ['XS','S','M','L','XL','2XL','XXL','3XL','XXXL','4XL','5XL'];
  var re = /^(.+)-(XS|S|M|L|XL|2XL|XXL|3XL|XXXL|4XL|5XL)$/i;
  var map = {}, list = [];
  brands.forEach(function (b) {
    (productsByBrand[b.code] || []).forEach(function (p) {
      var m = String(p.FoodName).match(re);
      if (!m) return;
      var key = b.code + '|' + m[1];
      var g = map[key];
      if (!g) { g = map[key] = { name: m[1], brand: b, Qty: 0, Total: 0, sizes: [] }; list.push(g); }
      g.Qty += p.Qty || 0; g.Total += p.Total || 0;
      g.sizes.push({ size: m[2].toUpperCase(), Qty: p.Qty || 0, Total: p.Total || 0 });
    });
  });
  if (!list.length) return '';
  list.sort(function (a, b) { return b.Qty - a.Qty || b.Total - a.Total; });
  var totalQty = list.reduce(function (s, g) { return s + g.Qty; }, 0);
  var rows = list.map(function (g, i) {
    g.sizes.sort(function (a, b) { return ORDER.indexOf(a.size) - ORDER.indexOf(b.size); });
    var medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : '<span style="color:#aaa">#' + (i + 1) + '</span>';
    var head = '<tr class="grp" onclick="tgSz(this)" style="cursor:pointer"><td style="text-align:center;font-size:13px;padding:8px 10px">' + medal + '</td><td style="padding:8px 10px"><span class="caret" style="display:inline-block;width:14px;color:#aaa;font-size:10px">▶</span>' + g.name + ' <span style="font-size:11px;color:#aaa">' + g.sizes.length + ' 個尺寸</span></td><td style="padding:8px 10px"><span style="display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;color:white;background:' + g.brand.color + '">' + g.brand.name + '</span></td><td style="text-align:right;padding:8px 10px;font-weight:600">' + g.Qty + '</td><td style="text-align:right;padding:8px 10px">$' + g.Total.toLocaleString() + '</td></tr>';
    var subs = g.sizes.map(function (s) {
      return '<tr class="sz" style="display:none;background:#fafafa;font-size:12px"><td></td><td style="padding:6px 10px 6px 30px;color:#666">' + s.size + '</td><td></td><td style="text-align:right;padding:6px 10px;font-weight:600;color:#555">' + s.Qty + '</td><td style="text-align:right;padding:6px 10px;color:#777">$' + s.Total.toLocaleString() + '</td></tr>';
    }).join('');
    return head + subs;
  }).join('');
  return '<div class="chart-card"><h2 style="margin-bottom:4px">👕 衣服款式總數排名</h2><div class="sub-note">同款同色各尺寸加總，共 ' + list.length + ' 款 ' + totalQty + ' 件｜點一下可展開各尺寸</div><table class="ranking-table clothes-table"><thead><tr><th style="width:42px">排名</th><th>款式</th><th>品牌</th><th style="text-align:right">總件數</th><th style="text-align:right">銷售額</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}

function tgSz(tr) {
  var open = tr.classList.toggle('open');
  tr.querySelector('.caret').textContent = open ? '▼' : '▶';
  var n = tr.nextElementSibling;
  while (n && n.classList.contains('sz')) { n.style.display = open ? '' : 'none'; n = n.nextElementSibling; }
}

// ── 今日銷售 HTML ─────────────────────────────────────────────────────────────

function buildTodayHtml(data, updatedAt, dateLabel) {
  const { todayTotal, brandToday, todayExpense, todaySheets, productsByBrand, hourlyToday, weather } = data;
  const net = todayTotal - todayExpense;

  const weatherCard = weather ? `<div class="stat-card"><div class="label">☀️ 台南天氣</div><div class="value" style="font-size:16px">${weather.description}</div><div class="sub">🌡${weather.tempMin}~${weather.tempMax}°C・💧${weather.precipitation}mm</div></div>` : '';

  const statsCards = BRANDS.map(b => {
    const v = brandToday[b.code]||0, pct = todayTotal>0?(v/todayTotal*100).toFixed(1):'0.0';
    return `<div class="stat-card"><div class="label">${b.name}</div><div class="value" style="color:${b.color}">$${v.toLocaleString()}</div><div class="sub">${pct}%</div></div>`;
  }).join('');

  const tables = BRANDS.map(b => {
    const prods = productsByBrand[b.code]||[];
    if (!prods.length) return '';
    const rows = prods.map((p,i) => {
      const medal = i===0?'🥇':i===1?'🥈':i===2?'🥉':`<span style="color:#aaa">#${i+1}</span>`;
      const pct = todaySheets>0?(p.Times/todaySheets*100).toFixed(1):0;
      const bar = todaySheets>0?Math.min(p.Times/todaySheets*300,100).toFixed(1):0;
      return `<tr><td style="text-align:center;font-size:13px;padding:8px 10px">${medal}</td><td style="padding:8px 10px">${p.FoodName}</td><td style="text-align:right;padding:8px 10px;font-weight:600">${p.Qty}</td><td style="text-align:right;padding:8px 10px">$${(p.Total||0).toLocaleString()}</td><td style="padding:8px 10px"><div style="display:flex;align-items:center;gap:6px"><div style="flex:1;height:7px;background:#eee;border-radius:4px;overflow:hidden;min-width:60px"><div style="height:100%;background:${b.color};width:${bar}%;border-radius:4px"></div></div><span style="min-width:40px;font-size:12px;color:${b.color};font-weight:600">${pct}%</span></div></td></tr>`;
    }).join('');
    return `<div class="chart-card"><div class="brand-header"><span style="font-size:20px">${b.emoji}</span><h2 style="margin-bottom:0">${b.name}｜今日商品銷量排名</h2><span class="brand-badge" style="background:${b.color}">${prods.length} 項</span></div><div class="sub-note">點擊率 = 含此商品訂單數 ÷ 今日總筆數（${todaySheets} 筆）</div><div style="display:grid;grid-template-columns:1fr 1fr;gap:24px"><table class="ranking-table"><thead><tr><th style="width:42px">排名</th><th>商品</th><th style="text-align:right">銷量</th><th style="text-align:right">銷售額</th><th style="min-width:140px">點擊率</th></tr></thead><tbody>${rows}</tbody></table><div><canvas id="chart_today_rank_${b.code}" style="max-height:400px"></canvas></div></div></div>`;
  }).join('');

  const tableCharts = BRANDS.map(b => {
    const prods = productsByBrand[b.code]||[];
    if (!prods.length) return '';
    const top15 = prods.slice(0,15);
    return `new Chart(document.getElementById('chart_today_rank_${b.code}'),{type:'bar',data:{labels:${JSON.stringify(top15.map(p=>p.FoodName))},datasets:[{data:${JSON.stringify(top15.map(p=>p.Qty))},backgroundColor:'${b.color}cc',borderColor:'${b.color}',borderWidth:1,borderRadius:4}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' '+ctx.parsed.x+' 件'}}},scales:{x:{grid:{color:'#f0f0f0'}},y:{grid:{display:false},ticks:{font:{size:11}}}}}});`;
  }).filter(Boolean).join('\n');

  const catJs = JSON.stringify(BRANDS.map(b=>({label:b.name,value:brandToday[b.code]||0,color:b.color})));

  const hourlyHtml = hourlyToday && hourlyToday.length ? `
  <div class="chart-card">
    <h2>⏱ 今日各時段業績分布</h2>
    <div class="chart-wrap" style="height:200px"><canvas id="chart_hourly"></canvas></div>
  </div>` : '';
  const hourlyJs = hourlyToday && hourlyToday.length ? `
const H_LABELS=${JSON.stringify(hourlyToday.map(h=>h.Time+':00'))};
const H_TOTALS=${JSON.stringify(hourlyToday.map(h=>h.Total))};
const H_COUNTS=${JSON.stringify(hourlyToday.map(h=>h.Count))};
new Chart(document.getElementById('chart_hourly'),{type:'bar',data:{labels:H_LABELS,datasets:[{data:H_TOTALS,backgroundColor:'rgba(240,147,251,0.6)',borderColor:'#f5576c',borderWidth:1,borderRadius:5}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{title:i=>i[0].label+' 時段',label:ctx=>' $'+ctx.parsed.y.toLocaleString(),afterLabel:ctx=>H_COUNTS[ctx.dataIndex]+' 筆'}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}});` : '';

  return `<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>皮諾可 今日銷售狀況 ${dateLabel}</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,'Noto Sans TC',sans-serif;background:#f5f6fa;color:#333}
    .header{background:linear-gradient(135deg,#f093fb 0%,#f5576c 100%);color:white;padding:24px 32px}
    .header h1{font-size:22px;font-weight:700;margin-bottom:4px}.header p{font-size:13px;opacity:.8}
    .stats-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:16px;padding:20px 32px}
    .stat-card{background:white;border-radius:12px;padding:20px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .stat-card .label{font-size:12px;color:#888;margin-bottom:6px}.stat-card .value{font-size:22px;font-weight:700}.stat-card .sub{font-size:12px;color:#aaa;margin-top:4px}
    .charts{padding:0 32px 32px;display:grid;gap:24px}.chart-card{background:white;border-radius:12px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .chart-card h2{font-size:15px;font-weight:600;color:#555;margin-bottom:16px}.chart-wrap{position:relative}
    .updated{text-align:right;padding:8px 32px;font-size:11px;color:#bbb}.two-col{display:grid;grid-template-columns:1fr 1fr;gap:24px}
    .ranking-table{width:100%;border-collapse:collapse;font-size:13px}
    .ranking-table th{background:#f8f9fa;padding:8px 10px;text-align:left;font-weight:600;color:#555;border-bottom:2px solid #eee;font-size:12px}
    .ranking-table td{border-bottom:1px solid #f0f0f0;vertical-align:middle}.ranking-table tr:last-child td{border-bottom:none}
    .brand-header{display:flex;align-items:center;gap:10px;margin-bottom:4px}
    .brand-badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:11px;font-weight:700;color:white}
    .sub-note{font-size:11px;color:#aaa;margin-bottom:16px}
    @media(max-width:900px){.stats-grid{grid-template-columns:1fr 1fr}.two-col{grid-template-columns:1fr}}
    @media(max-width:560px){.header{padding:16px}.header h1{font-size:17px}.stats-grid{grid-template-columns:1fr 1fr;padding:12px 16px;gap:10px}.stat-card{padding:14px 12px}.stat-card .value{font-size:18px}.charts{padding:0 16px 24px}.chart-card{padding:16px}.updated{padding:8px 16px}}
    @media(max-width:380px){.stats-grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
<div class="header">
  <h1>皮諾可泡沫紅茶 台南門市｜今日銷售狀況 ${dateLabel}</h1>
  <p>資料來源：UShow POS｜更新時間：${updatedAt}</p>
</div>
<div class="stats-grid">
  <div class="stat-card"><div class="label">今日總營業額</div><div class="value" style="color:#27ae60">$${todayTotal.toLocaleString()}</div><div class="sub">含折讓</div></div>
  ${statsCards}
  <div class="stat-card"><div class="label">今日代支合計</div><div class="value" style="color:#e67e22">$${todayExpense.toLocaleString()}</div><div class="sub">代收代支記錄</div></div>
  <div class="stat-card"><div class="label">今日淨業績</div><div class="value" style="color:#e74c3c">$${net.toLocaleString()}</div><div class="sub">共 ${todaySheets} 筆</div></div>
  ${weatherCard}
</div>
<div class="charts">
  <div class="chart-card">
    <h2>📊 今日各品牌業績拆分</h2>
    <div class="two-col" style="align-items:center">
      <div class="chart-wrap" style="height:220px"><canvas id="chart_pie"></canvas></div>
      <div class="chart-wrap" style="height:160px"><canvas id="chart_bar"></canvas></div>
    </div>
  </div>
  ${hourlyHtml}
  ${clothesRankHtml(BRANDS, productsByBrand)}
  ${tables}
</div>
<div class="updated">此報表由腳本自動生成，顯示前一日業績｜每天 13:00~24:00 每小時更新</div>
<script>
const CATS=${catJs};const total=${todayTotal};
new Chart(document.getElementById('chart_pie'),{type:'doughnut',data:{labels:CATS.map(c=>c.label),datasets:[{data:CATS.map(c=>c.value),backgroundColor:CATS.map(c=>c.color),borderWidth:0}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom',labels:{boxWidth:12,font:{size:11}}},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.toLocaleString()+' ('+(total>0?(ctx.parsed/total*100).toFixed(1):0)+'%)'}}}}});
new Chart(document.getElementById('chart_bar'),{type:'bar',data:{labels:CATS.map(c=>c.label),datasets:[{data:CATS.map(c=>c.value),backgroundColor:CATS.map(c=>c.color+'cc'),borderColor:CATS.map(c=>c.color),borderWidth:1,borderRadius:6}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.y.toLocaleString()}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}});
${tableCharts}
${hourlyJs}
${tgSz.toString()}
</script>
</body></html>`;
}

// ── 今日銷售 HTML（桌面互動版：日期選擇器 + 即時查詢，僅本機）────────────────────

function buildTodayHtmlDesktop(data, updatedAt, dateLabel, year, month, token, kindMap) {
  const { todayTotal, brandToday, todayExpense, todaySheets, productsByBrand, hourlyToday, weather } = data;
  const daysInMonth = new Date(year, month, 0).getDate();
  const pad = n => String(n).padStart(2,'0');
  const monthStartIso = `${year}-${pad(month)}-01`;
  const monthEndIso = `${year}-${pad(month)}-${pad(daysInMonth)}`;
  const todayIsoVal = `${year}-${pad(month)}-${pad(parseInt(dateLabel.split('/')[1],10))}`;
  const weatherBadge = weather ? `<div class="weather-badge">☀️ ${dateLabel} 台南天氣：${weather.description}・🌡${weather.tempMin}~${weather.tempMax}°C・💧${weather.precipitation}mm</div>` : '';

  return `<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>皮諾可 今日銷售狀況（桌面版）${dateLabel}</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,'Noto Sans TC',sans-serif;background:#f5f6fa;color:#333}
    .header{background:linear-gradient(135deg,#f093fb 0%,#f5576c 100%);color:white;padding:24px 32px}
    .header h1{font-size:22px;font-weight:700;margin-bottom:4px}.header p{font-size:13px;opacity:.8}
    .query-bar{display:flex;align-items:center;gap:12px;padding:16px 32px;background:white;border-bottom:1px solid #eee;flex-wrap:wrap}
    .query-bar label{font-size:13px;color:#888}
    .query-bar input[type=date]{border:1px solid #ddd;border-radius:8px;padding:6px 10px;font-size:14px;color:#333;outline:none}
    .query-bar input[type=date]:focus{border-color:#f5576c}
    .btn{background:linear-gradient(135deg,#f093fb,#f5576c);color:white;border:none;border-radius:8px;padding:8px 24px;font-size:14px;font-weight:600;cursor:pointer}
    .btn:hover{opacity:.9}.btn:active{opacity:.8}
    .viewing{padding:10px 32px 0;font-size:13px;color:#888}
    .weather-badge{margin:10px 32px 0;padding:8px 16px;background:#eef7ff;border-radius:8px;font-size:12px;color:#555;display:inline-block}
    .error{margin:16px 32px;padding:16px;background:#fdecea;border-radius:8px;color:#e74c3c;font-size:13px;line-height:1.8}
    .stats-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:16px;padding:20px 32px}
    .stat-card{background:white;border-radius:12px;padding:20px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .stat-card .label{font-size:12px;color:#888;margin-bottom:6px}.stat-card .value{font-size:22px;font-weight:700}.stat-card .sub{font-size:12px;color:#aaa;margin-top:4px}
    .charts{padding:0 32px 32px;display:grid;gap:24px}.chart-card{background:white;border-radius:12px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .chart-card h2{font-size:15px;font-weight:600;color:#555;margin-bottom:16px}.chart-wrap{position:relative}
    .updated{text-align:right;padding:8px 32px;font-size:11px;color:#bbb}.two-col{display:grid;grid-template-columns:1fr 1fr;gap:24px}
    .ranking-table{width:100%;border-collapse:collapse;font-size:13px}
    .ranking-table th{background:#f8f9fa;padding:8px 10px;text-align:left;font-weight:600;color:#555;border-bottom:2px solid #eee;font-size:12px}
    .ranking-table td{border-bottom:1px solid #f0f0f0;vertical-align:middle}.ranking-table tr:last-child td{border-bottom:none}
    .brand-header{display:flex;align-items:center;gap:10px;margin-bottom:4px}
    .brand-badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:11px;font-weight:700;color:white}
    .sub-note{font-size:11px;color:#aaa;margin-bottom:16px}
    @media(max-width:900px){.stats-grid{grid-template-columns:1fr 1fr}.two-col{grid-template-columns:1fr}}
    @media(max-width:560px){.header{padding:16px}.header h1{font-size:17px}.query-bar{padding:12px 16px}.viewing{padding:10px 16px 0}.weather-badge{margin:10px 16px 0}.stats-grid{grid-template-columns:1fr 1fr;padding:12px 16px;gap:10px}.stat-card{padding:14px 12px}.stat-card .value{font-size:18px}.charts{padding:0 16px 24px}.chart-card{padding:16px}.updated{padding:8px 16px}}
    @media(max-width:380px){.stats-grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
<div class="header">
  <h1>皮諾可泡沫紅茶 台南門市｜今日銷售狀況（桌面互動版）</h1>
  <p>資料來源：UShow POS｜Token 更新時間：${updatedAt}</p>
</div>
<div class="query-bar">
  <label>查詢日期（僅限本月）</label>
  <input type="date" id="dateInput" value="${todayIsoVal}" min="${monthStartIso}" max="${monthEndIso}">
  <button class="btn" onclick="queryDate(document.getElementById('dateInput').value)">查詢</button>
  <span id="queryStatus" style="font-size:12px;color:#aaa"></span>
</div>
<div class="viewing" id="viewingLabel">目前顯示：${dateLabel}</div>
${weatherBadge}
<div class="error" id="errorBox" style="display:none"></div>
<div class="stats-grid" id="statsGrid"></div>
<div class="charts">
  <div class="chart-card">
    <h2>📊 各品牌業績拆分</h2>
    <div class="two-col" style="align-items:center">
      <div class="chart-wrap" style="height:220px"><canvas id="chart_pie"></canvas></div>
      <div class="chart-wrap" style="height:160px"><canvas id="chart_bar"></canvas></div>
    </div>
  </div>
  <div class="chart-card" id="hourlyCard">
    <h2>⏱ 各時段業績分布</h2>
    <div class="chart-wrap" style="height:200px"><canvas id="chart_hourly"></canvas></div>
  </div>
  <div id="rankingTables"></div>
</div>
<div class="updated">桌面互動版，可查詢當月任一天｜資料即時查詢 UShow POS（token 隨排程每次更新自動換新，若顯示查詢失敗代表 token 過期，等下次自動更新或手動執行 update_pinoko.js）</div>
<script>
const TOKEN='${token}';
const KIND_MAP=${JSON.stringify(kindMap)};
const BRANDS=${JSON.stringify(BRANDS)};
const SKIP_KIND=new Set(${JSON.stringify([...SKIP_KIND])});
let charts=[];

async function postReport(endpoint, body){
  const r = await fetch('https://api.ushowpos.com/api/reports/'+endpoint, {
    method:'POST', headers:{'Authorization':'Bearer '+TOKEN,'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  if (!r.ok) throw new Error('Token 已過期（HTTP '+r.status+'），請等下一次自動更新或手動執行 update_pinoko.js');
  return r.json();
}
async function fetchDayPages(endpoint, begin, end){
  const all=[]; let page=1;
  while(true){
    const r = await postReport(endpoint, {DayBegin:begin,DayEnd:end,Page:page,PageSize:200,ReportType:null,IsReturn:false,SortName:null,IsDesc:0});
    if (!r.Datas || !r.Datas.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all;
}
async function fetchTimeStatistic(begin, end){
  const all=[]; let page=1;
  while(true){
    const r = await postReport('timestatistic', {DayBegin:begin,DayEnd:end,Page:page,PageSize:25,ReportType:'statistic',IsReturn:false,SortName:null,IsDesc:0});
    if (!r.Datas || !r.Datas.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all.sort((a,b)=>parseInt(a.Time)-parseInt(b.Time));
}
async function fetchSalePages(beginIso, endIso){
  const all=[]; let page=1;
  while(true){
    const r = await postReport('sale', {BeginDate:beginIso,EndDate:endIso,PageSize:200,CurrentPage:page});
    if (!r.Datas || !r.Datas.length) break;
    all.push(...r.Datas);
    if (all.length >= r.Pagination.Counts) break;
    page++;
  }
  return all;
}

${clothesRankHtml.toString()}
${tgSz.toString()}
function medalFor(i){ return i===0?'🥇':i===1?'🥈':i===2?'🥉':'<span style="color:#aaa">#'+(i+1)+'</span>'; }

function buildBrandBlock(b, prods, sheets){
  if (!prods.length) return '';
  const rows = prods.map((p,i)=>{
    const medal = medalFor(i);
    const pct = sheets>0 ? (p.Times/sheets*100).toFixed(1) : 0;
    const bar = sheets>0 ? Math.min(p.Times/sheets*300,100).toFixed(1) : 0;
    return '<tr><td style="text-align:center;font-size:13px;padding:8px 10px">'+medal+'</td><td style="padding:8px 10px">'+p.FoodName+'</td><td style="text-align:right;padding:8px 10px;font-weight:600">'+p.Qty+'</td><td style="text-align:right;padding:8px 10px">$'+(p.Total||0).toLocaleString()+'</td><td style="padding:8px 10px"><div style="display:flex;align-items:center;gap:6px"><div style="flex:1;height:7px;background:#eee;border-radius:4px;overflow:hidden;min-width:60px"><div style="height:100%;background:'+b.color+';width:'+bar+'%;border-radius:4px"></div></div><span style="min-width:40px;font-size:12px;color:'+b.color+';font-weight:600">'+pct+'%</span></div></td></tr>';
  }).join('');
  return '<div class="chart-card"><div class="brand-header"><span style="font-size:20px">'+b.emoji+'</span><h2 style="margin-bottom:0">'+b.name+'｜商品銷量排名</h2><span class="brand-badge" style="background:'+b.color+'">'+prods.length+' 項</span></div><div class="sub-note">點擊率 = 含此商品訂單數 ÷ 總筆數（'+sheets+' 筆）</div><div style="display:grid;grid-template-columns:1fr 1fr;gap:24px"><table class="ranking-table"><thead><tr><th style="width:42px">排名</th><th>商品</th><th style="text-align:right">銷量</th><th style="text-align:right">銷售額</th><th style="min-width:140px">點擊率</th></tr></thead><tbody>'+rows+'</tbody></table><div><canvas id="chart_rank_'+b.code+'" style="max-height:400px"></canvas></div></div></div>';
}

function render(data, dateLabel){
  document.getElementById('viewingLabel').textContent = '目前顯示：'+dateLabel;
  const net = data.todayTotal - data.todayExpense;
  let statsHtml = '<div class="stat-card"><div class="label">總營業額</div><div class="value" style="color:#27ae60">$'+data.todayTotal.toLocaleString()+'</div><div class="sub">含折讓</div></div>';
  BRANDS.forEach(b=>{
    const v = data.brandToday[b.code]||0;
    const pct = data.todayTotal>0 ? (v/data.todayTotal*100).toFixed(1) : '0.0';
    statsHtml += '<div class="stat-card"><div class="label">'+b.name+'</div><div class="value" style="color:'+b.color+'">$'+v.toLocaleString()+'</div><div class="sub">'+pct+'%</div></div>';
  });
  statsHtml += '<div class="stat-card"><div class="label">代支合計</div><div class="value" style="color:#e67e22">$'+data.todayExpense.toLocaleString()+'</div><div class="sub">代收代支記錄</div></div>';
  statsHtml += '<div class="stat-card"><div class="label">淨業績</div><div class="value" style="color:#e74c3c">$'+net.toLocaleString()+'</div><div class="sub">共 '+data.todaySheets+' 筆</div></div>';
  document.getElementById('statsGrid').innerHTML = statsHtml;

  charts.forEach(c=>c.destroy());
  charts = [];

  const CATS = BRANDS.map(b=>({label:b.name,value:data.brandToday[b.code]||0,color:b.color}));
  const total = data.todayTotal;
  charts.push(new Chart(document.getElementById('chart_pie'),{type:'doughnut',data:{labels:CATS.map(c=>c.label),datasets:[{data:CATS.map(c=>c.value),backgroundColor:CATS.map(c=>c.color),borderWidth:0}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom',labels:{boxWidth:12,font:{size:11}}},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.toLocaleString()+' ('+(total>0?(ctx.parsed/total*100).toFixed(1):0)+'%)'}}}}}));
  charts.push(new Chart(document.getElementById('chart_bar'),{type:'bar',data:{labels:CATS.map(c=>c.label),datasets:[{data:CATS.map(c=>c.value),backgroundColor:CATS.map(c=>c.color+'cc'),borderColor:CATS.map(c=>c.color),borderWidth:1,borderRadius:6}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.y.toLocaleString()}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}}));

  const hourlyCard = document.getElementById('hourlyCard');
  if (data.hourlyToday && data.hourlyToday.length){
    hourlyCard.style.display = '';
    const H_LABELS = data.hourlyToday.map(h=>h.Time+':00');
    const H_TOTALS = data.hourlyToday.map(h=>h.Total);
    const H_COUNTS = data.hourlyToday.map(h=>h.Count);
    charts.push(new Chart(document.getElementById('chart_hourly'),{type:'bar',data:{labels:H_LABELS,datasets:[{data:H_TOTALS,backgroundColor:'rgba(240,147,251,0.6)',borderColor:'#f5576c',borderWidth:1,borderRadius:5}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{title:i=>i[0].label+' 時段',label:ctx=>' $'+ctx.parsed.y.toLocaleString(),afterLabel:ctx=>H_COUNTS[ctx.dataIndex]+' 筆'}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}}));
  } else {
    hourlyCard.style.display = 'none';
  }

  let tablesHtml = '';
  BRANDS.forEach(b=>{ tablesHtml += buildBrandBlock(b, data.productsByBrand[b.code]||[], data.todaySheets); });
  const clothesHtml = clothesRankHtml(BRANDS, data.productsByBrand);
  document.getElementById('rankingTables').innerHTML = (clothesHtml ? '<div style="margin-bottom:24px">'+clothesHtml+'</div>' : '') + tablesHtml;
  BRANDS.forEach(b=>{
    const prods = data.productsByBrand[b.code]||[];
    if (!prods.length) return;
    const top15 = prods.slice(0,15);
    const canvas = document.getElementById('chart_rank_'+b.code);
    if (!canvas) return;
    charts.push(new Chart(canvas,{type:'bar',data:{labels:top15.map(p=>p.FoodName),datasets:[{data:top15.map(p=>p.Qty),backgroundColor:b.color+'cc',borderColor:b.color,borderWidth:1,borderRadius:4}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' '+ctx.parsed.x+' 件'}}},scales:{x:{grid:{color:'#f0f0f0'}},y:{grid:{display:false},ticks:{font:{size:11}}}}}}));
  });
}

async function queryDate(dateVal){
  if (!dateVal) return;
  const statusEl = document.getElementById('queryStatus');
  const errBox = document.getElementById('errorBox');
  errBox.style.display = 'none';
  statusEl.textContent = '查詢中...';
  const [y,m,d] = dateVal.split('-').map(Number);
  const dayStr = y+'-'+m+'-'+d;
  const label = m+'/'+d;
  try {
    const [brandRaw, saleAll, prodRaw, cpRaw, hourly] = await Promise.all([
      fetchDayPages('foodmajorkindstatistic', dayStr, dayStr),
      fetchSalePages(dateVal, dateVal),
      fetchDayPages('foodsalestatistic', dayStr, dayStr),
      fetchDayPages('collectionpayment', dayStr, dayStr),
      fetchTimeStatistic(dayStr, dayStr),
    ]);
    const brandToday = {};
    let total = 0;
    brandRaw.forEach(x=>{ brandToday[x.FoodMajorKindNumber]=x.Total; total += x.Total; });
    const saleRow = saleAll.find(r=>r.BusinessDay===dateVal);
    const sheets = saleRow ? (saleRow.Sheets||0) : 0;
    if (total===0 && saleRow) total = saleRow.Total || 0;
    const productsByBrand = {};
    BRANDS.forEach(b=>productsByBrand[b.code]=[]);
    prodRaw.filter(p=>p.Qty>0 && !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName)).forEach(p=>{
      const brand = KIND_MAP[p.FoodKindNumber];
      if (brand && productsByBrand[brand]) productsByBrand[brand].push(p);
    });
    BRANDS.forEach(b=>productsByBrand[b.code].sort((a,b)=>b.Qty-a.Qty));
    const expense = cpRaw.filter(x=>x.CollectionPaymentType==='代支').reduce((s,x)=>s+(x.Price||0),0);
    render({todayTotal:total, brandToday, todayExpense:expense, todaySheets:sheets, productsByBrand, hourlyToday:hourly}, label);
    statusEl.textContent = '';
  } catch(e) {
    statusEl.textContent = '';
    errBox.textContent = '查詢失敗：'+e.message;
    errBox.style.display = 'block';
  }
}

const INITIAL_DATA = {todayTotal:${todayTotal}, brandToday:${JSON.stringify(brandToday)}, todayExpense:${todayExpense}, todaySheets:${todaySheets}, productsByBrand:${JSON.stringify(productsByBrand)}, hourlyToday:${JSON.stringify(hourlyToday)}};
render(INITIAL_DATA, '${dateLabel}');
</script>
</body></html>`;
}

// ── 上個月桌面互動版 token 換新（月初跨月後，讓上個月也能繼續查）──────────────────

async function refreshPrevMonthDesktop(token, kindMap, year, month) {
  if (IS_CLOUD) return;
  let py = year, pm = month - 1;
  if (pm < 1) { pm = 12; py--; }
  const prevDir = monthDir(py, pm);
  const prevFile = path.join(prevDir, '皮諾可_今日銷售狀況.html');
  if (!fs.existsSync(prevFile)) return; // 上個月沒有這份報表就跳過

  try {
    const daysInPrevMonth = new Date(py, pm, 0).getDate();
    const dayStr = `${py}-${pm}-${daysInPrevMonth}`;
    const isoStr = `${py}-${String(pm).padStart(2,'0')}-${String(daysInPrevMonth).padStart(2,'0')}`;
    const dateLabel = `${pm}/${daysInPrevMonth}`;

    const brandRaw = await fetchDayPages('foodmajorkindstatistic', dayStr, dayStr, token);
    const brandToday = {};
    let todayTotal = 0;
    brandRaw.forEach(d => { brandToday[d.FoodMajorKindNumber] = d.Total; todayTotal += d.Total; });

    const saleAll = await fetchSalePages(isoStr, isoStr, token);
    const saleRow = saleAll.find(d => d.BusinessDay === isoStr);
    const todaySheets = saleRow?.Sheets || 0;
    if (todayTotal === 0 && saleRow) todayTotal = saleRow.Total || 0;

    const prodRaw = await fetchDayPages('foodsalestatistic', dayStr, dayStr, token);
    const productsByBrand = {};
    BRANDS.forEach(b => productsByBrand[b.code] = []);
    prodRaw
      .filter(p => p.Qty > 0 && !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName))
      .forEach(p => {
        const brand = kindMap[p.FoodKindNumber];
        if (brand && productsByBrand[brand]) productsByBrand[brand].push(p);
      });
    BRANDS.forEach(b => productsByBrand[b.code].sort((a,b)=>b.Qty-a.Qty));

    const cpRaw = await fetchDayPages('collectionpayment', dayStr, dayStr, token);
    const todayExpense = cpRaw.filter(d => d.CollectionPaymentType === '代支').reduce((s,d)=>s+(d.Price||0), 0);

    const hourlyToday = await fetchTimeStatistic(dayStr, dayStr, token);

    const updatedAt = displayTime(getTaipeiNow());
    const html = buildTodayHtmlDesktop(
      { todayTotal, brandToday, todayExpense, todaySheets, productsByBrand, hourlyToday },
      updatedAt, dateLabel, py, pm, token, kindMap
    );
    fs.writeFileSync(prevFile, html, 'utf8');
    console.log(`✅ ${pm}月（上個月）桌面互動版 token 已換新`);
  } catch (e) {
    console.log('⚠️ 上個月桌面互動版換新失敗：', e.message.slice(0, 80));
  }
}

// ── 月業績圖表 HTML ───────────────────────────────────────────────────────────

function buildMonthlyHtml(data, updatedAt, year, month) {
  const { dailySales, monthTotal, monthExpense, brandMonth, monthProductsByBrand, hourlyMonth } = data;
  const net = monthTotal - monthExpense;
  const workDays = dailySales.filter(d=>d.Total>0).length;
  const avg = workDays>0 ? Math.round(monthTotal/workDays) : 0;
  const monthSheets = dailySales.reduce((s,d)=>s+(d.Sheets||0), 0);

  const brandRows = BRANDS.map(b => {
    const v=brandMonth[b.code]||0, pct=monthTotal>0?(v/monthTotal*100).toFixed(1):'0.0';
    return `<tr><td style="padding:8px 10px"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${b.color};margin-right:6px"></span>${b.name}</td><td style="text-align:right;padding:8px 10px;font-weight:600">$${v.toLocaleString()}</td><td style="text-align:right;padding:8px 10px;color:#888">${pct}%</td></tr>`;
  }).join('');

  const DOW_ZH = ['日','一','二','三','四','五','六'];
  const labelsWithDow = dailySales.map(d => {
    const [y,m,dd] = d.date.split('-').map(Number);
    return [d.label, DOW_ZH[new Date(y, m-1, dd).getDay()]];
  });

  const rankingHtml = BRANDS.map(b => {
    const prods = (monthProductsByBrand && monthProductsByBrand[b.code]) || [];
    if (!prods.length) return '';
    const rows = prods.map((p,i) => {
      const medal = i===0?'🥇':i===1?'🥈':i===2?'🥉':`<span style="color:#aaa">#${i+1}</span>`;
      const pct = monthSheets>0?(p.Times/monthSheets*100).toFixed(1):0;
      const bar = prods[0].Times>0?Math.min(p.Times/prods[0].Times*100,100).toFixed(1):0;
      return `<tr><td style="text-align:center;font-size:13px;padding:8px 10px">${medal}</td><td style="padding:8px 10px">${p.FoodName}</td><td style="text-align:right;padding:8px 10px;font-weight:600">${p.Qty}</td><td style="text-align:right;padding:8px 10px">$${(p.Total||0).toLocaleString()}</td><td style="padding:8px 10px"><div style="display:flex;align-items:center;gap:6px"><div style="flex:1;height:7px;background:#eee;border-radius:4px;overflow:hidden;min-width:60px"><div style="height:100%;background:${b.color};width:${bar}%;border-radius:4px"></div></div><span style="min-width:40px;font-size:12px;color:${b.color};font-weight:600">${pct}%</span></div></td></tr>`;
    }).join('');
    const top15 = prods.slice(0,15);
    return `<div class="chart-card"><div class="brand-header"><span style="font-size:20px">${b.emoji}</span><h2 style="margin-bottom:0">${b.name}｜商品銷量排名</h2><span class="brand-badge" style="background:${b.color}">${prods.length} 項商品</span></div><div class="sub-note">點擊率 = 含此商品訂單數 ÷ 本月總筆數（${monthSheets} 筆）</div><div style="display:grid;grid-template-columns:1fr 1fr;gap:24px"><table class="ranking-table"><thead><tr><th style="width:42px">排名</th><th>商品</th><th style="text-align:right">銷量</th><th style="text-align:right">銷售額</th><th style="min-width:140px">點擊率</th></tr></thead><tbody>${rows}</tbody></table><div><canvas id="chart_rank_${b.code}" style="max-height:400px"></canvas></div></div></div>`;
  }).join('');

  const rankingCharts = BRANDS.map(b => {
    const prods = (monthProductsByBrand && monthProductsByBrand[b.code]) || [];
    if (!prods.length) return '';
    const top15 = prods.slice(0,15);
    return `new Chart(document.getElementById('chart_rank_${b.code}'),{type:'bar',data:{labels:${JSON.stringify(top15.map(p=>p.FoodName))},datasets:[{data:${JSON.stringify(top15.map(p=>p.Qty))},backgroundColor:'${b.color}cc',borderColor:'${b.color}',borderWidth:1,borderRadius:4}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' '+ctx.parsed.x+' 件'}}},scales:{x:{grid:{color:'#f0f0f0'}},y:{grid:{display:false},ticks:{font:{size:11}}}}}});`;
  }).filter(Boolean).join('\n');

  const hourlyMonthHtml = hourlyMonth && hourlyMonth.length ? `
  <div class="chart-card">
    <h2>⏱ 本月各時段平均業績</h2>
    <div class="sub-note" style="margin:-8px 0 12px">各時段業績總額 ÷ ${workDays} 個營業日</div>
    <div class="chart-wrap" style="height:200px"><canvas id="chart_hourly_month"></canvas></div>
  </div>` : '';
  const hourlyMonthJs = hourlyMonth && hourlyMonth.length ? `
const MH_LABELS=${JSON.stringify(hourlyMonth.map(h=>h.Time+':00'))};
const MH_AVGS=${JSON.stringify(hourlyMonth.map(h=>workDays>0?Math.round(h.Total/workDays):0))};
const MH_COUNTS=${JSON.stringify(hourlyMonth.map(h=>h.Count))};
new Chart(document.getElementById('chart_hourly_month'),{type:'bar',data:{labels:MH_LABELS,datasets:[{data:MH_AVGS,backgroundColor:'rgba(102,126,234,0.65)',borderColor:'#667eea',borderWidth:1,borderRadius:5}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{title:i=>i[0].label+' 時段',label:ctx=>' 平均 $'+ctx.parsed.y.toLocaleString(),afterLabel:ctx=>MH_COUNTS[ctx.dataIndex]+' 筆（本月累計）'}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}});` : '';

  return `<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>皮諾可 ${year}年${month}月 業績報表</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,'Noto Sans TC',sans-serif;background:#f5f6fa;color:#333}
    .header{background:linear-gradient(135deg,#667eea 0%,#764ba2 100%);color:white;padding:24px 32px}
    .header h1{font-size:22px;font-weight:700;margin-bottom:4px}.header p{font-size:13px;opacity:.8}
    .stats-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;padding:20px 32px}
    .stat-card{background:white;border-radius:12px;padding:20px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .stat-card .label{font-size:12px;color:#888;margin-bottom:6px}.stat-card .value{font-size:24px;font-weight:700}.stat-card .sub{font-size:12px;color:#aaa;margin-top:4px}
    .charts{padding:0 32px 32px;display:grid;gap:24px}.chart-card{background:white;border-radius:12px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,.06)}
    .chart-card h2{font-size:15px;font-weight:600;color:#555;margin-bottom:16px}.chart-wrap{position:relative}
    .updated{text-align:right;padding:8px 32px;font-size:11px;color:#bbb}
    .two-col{display:grid;grid-template-columns:2fr 1fr;gap:24px}
    .brand-table{width:100%;border-collapse:collapse;font-size:13px}
    .brand-table th{background:#f8f9fa;padding:8px 10px;text-align:left;font-weight:600;color:#555;border-bottom:2px solid #eee;font-size:12px}
    .brand-table td{border-bottom:1px solid #f0f0f0}.brand-table tr:last-child td{border-bottom:none}
    .ranking-table{width:100%;border-collapse:collapse;font-size:13px}
    .ranking-table th{background:#f8f9fa;padding:8px 10px;text-align:left;font-weight:600;color:#555;border-bottom:2px solid #eee;font-size:12px}
    .ranking-table td{border-bottom:1px solid #f0f0f0;vertical-align:middle}.ranking-table tr:last-child td{border-bottom:none}
    .brand-header{display:flex;align-items:center;gap:10px;margin-bottom:4px}
    .brand-badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:11px;font-weight:700;color:white}
    .sub-note{font-size:11px;color:#aaa;margin-bottom:16px}
    @media(max-width:900px){.stats-grid{grid-template-columns:1fr 1fr}.two-col{grid-template-columns:1fr}}
    @media(max-width:560px){.header{padding:16px}.header h1{font-size:17px}.stats-grid{grid-template-columns:1fr 1fr;padding:12px 16px;gap:10px}.stat-card{padding:14px 12px}.stat-card .value{font-size:18px}.charts{padding:0 16px 24px}.chart-card{padding:16px}.updated{padding:8px 16px}}
    @media(max-width:380px){.stats-grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
<div class="header">
  <h1>皮諾可泡沫紅茶 台南門市｜${year}年${month}月 業績報表</h1>
  <p>資料來源：UShow POS｜更新時間：${updatedAt}</p>
</div>
<div class="stats-grid">
  <div class="stat-card"><div class="label">本月總營業額</div><div class="value" style="color:#27ae60">$${monthTotal.toLocaleString()}</div><div class="sub">共 ${workDays} 個營業日</div></div>
  <div class="stat-card"><div class="label">日均營業額</div><div class="value" style="color:#2980b9">$${avg.toLocaleString()}</div><div class="sub">含折讓在內</div></div>
  <div class="stat-card"><div class="label">本月代支合計</div><div class="value" style="color:#e67e22">$${monthExpense.toLocaleString()}</div><div class="sub">代收代支記錄</div></div>
  <div class="stat-card"><div class="label">本月淨業績</div><div class="value" style="color:#e74c3c">$${net.toLocaleString()}</div><div class="sub">總營業額 - 代支</div></div>
</div>
<div class="charts">
  <div class="chart-card">
    <h2>📈 每日總營業額趨勢</h2>
    <div class="chart-wrap" style="height:280px"><canvas id="chart_daily"></canvas></div>
  </div>
  <div class="chart-card">
    <h2>💰 每日業績 vs 代支比較</h2>
    <div class="chart-wrap" style="height:240px"><canvas id="chart_vs"></canvas></div>
  </div>
  ${hourlyMonthHtml}
  <div class="chart-card">
    <h2>🍩 本月各大類業績佔比</h2>
    <div class="two-col" style="align-items:center">
      <div class="chart-wrap" style="height:220px"><canvas id="chart_brand"></canvas></div>
      <div><table class="brand-table"><thead><tr><th>品牌</th><th style="text-align:right">業績</th><th style="text-align:right">佔比</th></tr></thead><tbody>${brandRows}</tbody></table></div>
    </div>
  </div>
  ${rankingHtml}
</div>
<div class="updated">此報表由腳本自動生成，每日凌晨 1:00 更新</div>
<script>
const LABELS=${JSON.stringify(labelsWithDow)};
const TOTALS=${JSON.stringify(dailySales.map(d=>d.Total))};
const EXPENSES=${JSON.stringify(dailySales.map(d=>d.Expense||0))};
new Chart(document.getElementById('chart_daily'),{type:'line',data:{labels:LABELS,datasets:[{label:'每日業績',data:TOTALS,borderColor:'#667eea',backgroundColor:'rgba(102,126,234,0.08)',borderWidth:2,pointRadius:3,tension:0.3,fill:true}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.y.toLocaleString()}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}});
new Chart(document.getElementById('chart_vs'),{type:'bar',data:{labels:LABELS,datasets:[{label:'總營業額',data:TOTALS,backgroundColor:'rgba(102,126,234,0.7)',borderRadius:4},{label:'代支合計',data:EXPENSES,backgroundColor:'rgba(231,76,60,0.6)',borderRadius:4}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'top',labels:{boxWidth:12,font:{size:11}}},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.y.toLocaleString()}}},scales:{y:{ticks:{callback:v=>'$'+v.toLocaleString()},grid:{color:'#f0f0f0'}},x:{grid:{display:false}}}}});
const BRANDS_DATA=${JSON.stringify(BRANDS.map(b=>({label:b.name,value:brandMonth[b.code]||0,color:b.color})))};
new Chart(document.getElementById('chart_brand'),{type:'doughnut',data:{labels:BRANDS_DATA.map(b=>b.label),datasets:[{data:BRANDS_DATA.map(b=>b.value),backgroundColor:BRANDS_DATA.map(b=>b.color),borderWidth:0}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom',labels:{boxWidth:12,font:{size:11}}},tooltip:{callbacks:{label:ctx=>' $'+ctx.parsed.toLocaleString()}}}}});
${rankingCharts}
${hourlyMonthJs}
</script>
</body></html>`;
}

// ── 前兩日資料驗證 ────────────────────────────────────────────────────────────

async function verifyPreviousDays(token, year, month, dir, todayIso) {
  const pnlPath = path.join(dir, 'pnl_data.json');
  if (!fs.existsSync(pnlPath)) { console.log('  pnl_data.json 不存在，跳過驗證'); return false; }

  const pnl = JSON.parse(fs.readFileSync(pnlPath, 'utf8'));
  const now = getTaipeiNow();
  let mismatch = false;

  for (let i = 1; i <= 2; i++) {
    const d = new Date(now.getTime());
    d.setDate(d.getDate() - i);
    if (d.getFullYear() !== year || d.getMonth()+1 !== month) continue;

    const dayIso = isoDate(d);
    const dayLabel = `${d.getMonth()+1}/${d.getDate()}`;
    const rows = await fetchSalePages(dayIso, dayIso, token);
    const row = rows.find(r => r.BusinessDay === dayIso);
    const ushowTotal = row?.Total || 0;
    const pnlRow = (pnl.days||[]).find(r => r.date === dayLabel);
    // 用 ushowTotal（UShow 原始值）比對，避免注資等 extra 觸發誤判
    const pnlTotal = pnlRow?.ushowTotal ?? pnlRow?.total ?? 0;

    if (Math.abs(ushowTotal - pnlTotal) > 10) {
      console.log(`  ⚠️ ${dayIso} 不符：記錄 $${pnlTotal} / UShow $${ushowTotal} → 觸發全量更新`);
      mismatch = true;
    } else {
      console.log(`  ✅ ${dayIso} 正確：$${ushowTotal}`);
    }
  }
  return mismatch;
}

// ── 更新 index.html 月份連結 ──────────────────────────────────────────────────

function updateIndexHtml(month) {
  const indexPath = path.join(PINOKO_WEB_DIR, 'index.html');
  if (!fs.existsSync(indexPath)) return;
  let html = fs.readFileSync(indexPath, 'utf8');
  // 替換月業績圖表連結（任何月份 → 當月）
  const updated = html.replace(
    /href="皮諾可_\d+月業績圖表\.html"/,
    `href="皮諾可_${month}月業績圖表.html"`
  );
  if (updated !== html) {
    fs.writeFileSync(indexPath, updated, 'utf8');
    console.log(`✅ index.html 更新為 ${month}月業績圖表`);
  }
}

// ── GitHub Pages 部署 ─────────────────────────────────────────────────────────

function notify(title, body) {
  try {
    execSync(`osascript -e 'display notification "${body.replace(/"/g, '\\"')}" with title "${title.replace(/"/g, '\\"')}"'`);
  } catch {}
}

async function deployToGitHub() {
  if (IS_CLOUD) { console.log('（雲端環境，由 Actions 負責 commit）'); return; }
  console.log('部署到 GitHub Pages...');
  try {
    execSync(`/Users/chun/.nvm/versions/node/v24.16.0/bin/node "/Users/chun/Desktop/pinoko-web/deploy.js"`, { stdio: 'inherit', timeout: 5 * 60 * 1000, killSignal: 'SIGKILL' }); // 最多 5 分鐘，避免卡住後續排程
    console.log('✅ GitHub Pages 更新完成');
  } catch (e) {
    console.error('GitHub Pages 部署失敗:', e.message);
    // 每天最多通知一次，避免每 30 分鐘跳一次
    const marker = `/tmp/pinoko_deploy_fail_notified_${isoDate(getTaipeiNow())}`;
    if (!fs.existsSync(marker)) {
      notify('皮諾可報表：部署失敗', 'GitHub Pages 本機部署失敗，請檢查憑證（pinoko_today.log / pinoko_full.log）');
      fs.writeFileSync(marker, '');
    }
  }
}

// ── 空殼檔案 ──────────────────────────────────────────────────────────────────

function emptyShell(year, month, type) {
  const msg = type==='today'
    ? `${month}月1日起每天 13:00~23:00 每小時自動更新`
    : `${month}月1日起每日凌晨1:00自動更新`;
  const title = type==='today' ? '今日銷售狀況' : `${year}年${month}月 業績報表`;
  return `<!DOCTYPE html><html lang='zh-TW'><head><meta charset='UTF-8'><title>皮諾可 ${title}</title><style>body{font-family:-apple-system,sans-serif;background:#f5f6fa;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}.card{background:white;border-radius:16px;padding:48px;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,.08)}.title{font-size:20px;font-weight:700;color:#333;margin-bottom:12px}.sub{font-size:13px;color:#aaa}</style></head><body><div class='card'><div class='title'>皮諾可泡沫紅茶 台南門市<br>${title}</div><div class='sub'>尚無資料，${msg}</div></div></body></html>`;
}

// ── 下個月空殼建置 ────────────────────────────────────────────────────────────

function prepareNextMonth(year, month) {
  let ny=year, nm=month+1;
  if (nm>12) { nm=1; ny++; }
  const dir = ensureDir(ny, nm);
  const files = [
    [path.join(dir,'皮諾可_今日銷售狀況.html'), emptyShell(ny,nm,'today')],
    [path.join(dir,`皮諾可_${nm}月業績圖表.html`), emptyShell(ny,nm,'monthly')],
    [path.join(dir,'pnl_data.json'), JSON.stringify({days:[],updatedAt:new Date().toISOString()},null,2)],
  ];
  files.forEach(([p,c]) => { if (!fs.existsSync(p)) { fs.writeFileSync(p,c,'utf8'); console.log('建立:', path.basename(p)); } });
  console.log(`下個月空殼就緒: ${ny}年${nm}月`);
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function main() {
  const now = getTaipeiNow();
  const bizDate = getBusinessDate(now); // 凌晨 6 點前用前一天
  const year = bizDate.getFullYear(), month = bizDate.getMonth()+1;
  const todayIso = isoDate(bizDate);
  const todayDay = dayBeginStr(bizDate);
  const monthStartIso = `${year}-${String(month).padStart(2,'0')}-01`;
  const monthStartDay = `${year}-${month}-1`;
  const updatedAt = displayTime(now); // 更新時間仍顯示實際時間
  const dateLabel = `${month}/${bizDate.getDate()}`;

  console.log(`[${updatedAt}] 開始更新 (mode: ${MODE})`);
  const dir = ensureDir(year, month);

  console.log('登入 UShow...');
  const [token, weather] = await Promise.all([getToken(), fetchTodayWeather()]);
  console.log('Token 取得');
  if (weather) console.log(`天氣：${weather.description} ${weather.tempMin}~${weather.tempMax}°C・降雨${weather.precipitation}mm`);

  // ── 今日資料 ──────────────────────────────────────────────────────────────

  console.log('抓取今日品牌拆分...');
  const brandRaw = await fetchDayPages('foodmajorkindstatistic', todayDay, todayDay, token);
  const brandToday = {};
  let todayTotal = 0;
  brandRaw.forEach(d => {
    brandToday[d.FoodMajorKindNumber] = d.Total;
    todayTotal += d.Total; // 包含折讓（4000 為負值）
  });

  console.log('抓取今日銷售筆數...');
  const saleAll = await fetchSalePages(todayIso, todayIso, token);
  const todayRow = saleAll.find(d => d.BusinessDay === todayIso);
  const todaySheets = todayRow?.Sheets || 0;
  if (todayTotal === 0 && todayRow) todayTotal = todayRow.Total || 0;

  console.log('抓取今日商品排名...');
  const [kindMap, prodRaw] = await Promise.all([
    buildKindBrandMap(token),
    fetchDayPages('foodsalestatistic', todayDay, todayDay, token)
  ]);

  const productsByBrand = {};
  BRANDS.forEach(b => productsByBrand[b.code] = []);
  prodRaw
    .filter(p => p.Qty > 0 && !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName))
    .forEach(p => {
      const brand = kindMap[p.FoodKindNumber];
      if (brand && productsByBrand[brand]) productsByBrand[brand].push(p);
    });
  BRANDS.forEach(b => productsByBrand[b.code].sort((a,b)=>b.Qty-a.Qty));

  console.log('抓取今日代支...');
  const cpRaw = await fetchDayPages('collectionpayment', todayDay, todayDay, token);
  const todayExpense = cpRaw
    .filter(d => d.CollectionPaymentType === '代支')
    .reduce((s,d) => s+(d.Price||0), 0);

  console.log('抓取今日時段分布...');
  const hourlyToday = await fetchTimeStatistic(todayDay, todayDay, token);

  // 寫今日銷售 HTML（公開版：靜態、無 token，推到 GitHub Pages）
  const todayData = { todayTotal, brandToday, todayExpense, todaySheets, productsByBrand, hourlyToday, weather };
  const todayHtml = buildTodayHtml(todayData, updatedAt, dateLabel);
  fs.writeFileSync(path.join(PINOKO_WEB_DIR,'皮諾可_今日銷售狀況.html'), todayHtml, 'utf8');

  if (IS_CLOUD) {
    console.log(`✅ 今日銷售狀況（公開版）更新完成`);
  } else {
    // 桌面互動版：內建日期選擇器（僅限當月），即時查詢 UShow API，只存本機不推公開 repo（避免 token 外洩）
    const todayHtmlDesktop = buildTodayHtmlDesktop(todayData, updatedAt, dateLabel, year, month, token, kindMap);
    fs.writeFileSync(path.join(dir,'皮諾可_今日銷售狀況.html'), todayHtmlDesktop, 'utf8');
    console.log(`✅ 今日銷售狀況（公開版 + 桌面互動版）更新完成`);
  }

  saveWeatherToPnl(dir, dateLabel, weather);

  console.log('驗證前兩日資料...');
  const needsFull = await verifyPreviousDays(token, year, month, dir, todayIso);

  if (MODE !== 'full' && !needsFull) {
    await deployToGitHub();
    console.log(`[${displayTime(getTaipeiNow())}] 完成 (today mode)`);
    return;
  }

  if (needsFull) console.log('前兩日有誤，切換全量更新修正...');

  // ── 月資料（full mode）────────────────────────────────────────────────────

  console.log('抓取當月每日趨勢...');
  const saleMonth = await fetchSalePages(monthStartIso, todayIso, token);
  const daysInMonth = new Date(year, month, 0).getDate();
  const dailySales = [];
  for (let d=1; d<=daysInMonth; d++) {
    const ds = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    if (ds > todayIso) break;
    const row = saleMonth.find(r => r.BusinessDay === ds);
    dailySales.push({ label:`${month}/${d}`, date:ds, Total: row?.Total||0, Sheets: row?.Sheets||0 });
  }
  const monthTotal = dailySales.reduce((s,d)=>s+d.Total, 0);

  console.log('抓取當月品牌拆分...');
  const brandMonthRaw = await fetchDayPages('foodmajorkindstatistic', monthStartDay, todayDay, token);
  const brandMonth = {};
  brandMonthRaw.forEach(d => { brandMonth[d.FoodMajorKindNumber] = d.Total; });

  console.log('抓取當月代支...');
  const cpMonthRaw = await fetchDayPages('collectionpayment', monthStartDay, todayDay, token);
  const dailyExpenseMap = {};
  const monthExpense = cpMonthRaw
    .filter(d => d.CollectionPaymentType === '代支')
    .reduce((s,d) => {
      const key = d.BusinessDay || '';
      if (key) dailyExpenseMap[key] = (dailyExpenseMap[key]||0) + (d.Price||0);
      return s + (d.Price||0);
    }, 0);
  dailySales.forEach(d => { d.Expense = dailyExpenseMap[d.date] || 0; });

  console.log('抓取當月商品排名...');
  const [prodMonthRaw, productCatalog] = await Promise.all([
    fetchDayPages('foodsalestatistic', monthStartDay, todayDay, token),
    fetchProductCatalog(token),
  ]);
  const monthProductsByBrand = {};
  BRANDS.forEach(b => monthProductsByBrand[b.code] = []);
  prodMonthRaw
    .filter(p => !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName))
    .forEach(p => {
      const brand = kindMap[p.FoodKindNumber];
      if (brand && monthProductsByBrand[brand]) monthProductsByBrand[brand].push(p);
    });

  // 補充 0 銷量商品（從商品目錄）
  // 用原始銷售資料建集合，避免 kindMap 遺漏或目錄 API 編碼問題（� 取代字元）
  const salesNamesRaw = new Set(
    prodMonthRaw
      .filter(p => !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName))
      .map(p => p.FoodName.replace(/�/g, ''))
  );
  productCatalog
    .filter(p => !SKIP_KIND.has(p.FoodKindName) && !SKIP_KIND.has(p.FoodName))
    .forEach(p => {
      const brand = p.FoodMajorKindNumber;
      if (!monthProductsByBrand[brand]) return;
      const normalizedName = p.FoodName.replace(/�/g, '');
      // 精確匹配或前綴匹配（處理多規格商品，例如衣服的 S/M/L 展開）
      const hasSale = salesNamesRaw.has(normalizedName) ||
        [...salesNamesRaw].some(s => s.startsWith(normalizedName + '-') || s.startsWith(normalizedName + ' '));
      if (!hasSale) {
        monthProductsByBrand[brand].push({
          FoodName: normalizedName, FoodKindName: p.FoodKindName,
          FoodKindNumber: p.FoodKindNumber, Qty: 0, Times: 0, Total: 0,
        });
      }
    });

  BRANDS.forEach(b => monthProductsByBrand[b.code].sort((a,b) => b.Qty - a.Qty));

  console.log('抓取當月時段累計...');
  const hourlyMonth = await fetchTimeStatistic(monthStartDay, todayDay, token);

  // 更新 pnl_data.json（merge：保留 update_pnl.mjs 寫入的 balanceStart/products/catalog 等欄位）
  const pnlPath = path.join(dir, 'pnl_data.json');
  let existingPnl = {};
  try { existingPnl = JSON.parse(fs.readFileSync(pnlPath, 'utf8')); } catch {}
  // days 合併：ushowTotal/ushowExpense 一律用剛抓到的即時資料覆蓋（避免中午跑到的部分數字卡住不再更新），
  // 只保留 update_pnl.mjs 寫入的 extraIncome/extraExpense（轉帳記錄）等人工欄位，並用它們重算 total/expense/net
  const existingDayMap = {};
  for (const e of (existingPnl.days || [])) existingDayMap[e.date] = e;
  const mergedDays = dailySales.map(d => {
    const prev = existingDayMap[d.label] || {};
    const extraIncome = prev.extraIncome || 0;
    const extraExpense = prev.extraExpense || 0;
    const ushowExpense = dailyExpenseMap[d.date] ?? prev.ushowExpense ?? 0;
    const total = d.Total + extraIncome;
    const expense = ushowExpense + extraExpense;
    return {
      ...prev,                // 保留 update_pnl.mjs 的 c1000~c5000 等品牌細項欄位
      date: d.label,
      sheets: d.Sheets,
      ushowTotal: d.Total,
      ushowExpense,
      extraIncome,
      extraExpense,
      total,
      expense,
      net: total - expense,
    };
  });
  const pnl = {
    ...existingPnl,                    // 保留 products, catalog, totalSheets, balanceStart, balanceStartDate
    days: mergedDays,
    brandMonth, monthTotal, monthExpense, hourlyMonth,
    updatedAt: now.toISOString(),
  };
  fs.writeFileSync(pnlPath, JSON.stringify(pnl, null, 2), 'utf8');
  console.log(`✅ pnl_data.json 更新完成`);

  // 月業績圖表：呼叫 generate_chart.mjs（含帳戶餘額），本機限定
  if (!IS_CLOUD) {
    const GENERATE_CHART = '/Users/chun/Library/Mobile Documents/com~apple~CloudDocs/下載項目/chun/stock-screener/generate_chart.mjs';
    const nodePath = '/Users/chun/.nvm/versions/node/v24.16.0/bin/node';
    try {
      execSync(`"${nodePath}" "${GENERATE_CHART}"`, { stdio: 'inherit' });
      console.log(`✅ ${month}月業績圖表 更新完成（僅本機備份）`);
    } catch (e) {
      // fallback：用舊方式生成（不含帳戶餘額）
      console.log('⚠️ generate_chart.mjs 失敗，用內建版本：', e.message.slice(0, 60));
      const monthHtml = buildMonthlyHtml({ dailySales, monthTotal, monthExpense, brandMonth, monthProductsByBrand, hourlyMonth }, updatedAt, year, month);
      fs.writeFileSync(path.join(dir,`皮諾可_${month}月業績圖表.html`), monthHtml, 'utf8');
      console.log(`✅ ${month}月業績圖表 更新完成（fallback 版，無帳戶餘額）`);
    }
  }

  // 上個月桌面互動版 token 換新（讓跨月後上個月的日期選擇器繼續能查）
  if (!IS_CLOUD) {
    await refreshPrevMonthDesktop(token, kindMap, year, month);
  }

  // 月底預建下個月
  if (now.getDate() >= 28) prepareNextMonth(year, month);

  await deployToGitHub();

  // 重新整理商品銷售分析 token（每天自動換新，避免頁面出現 401）
  if (!IS_CLOUD) {
    const nodePath = '/Users/chun/.nvm/versions/node/v24.16.0/bin/node';
    const analysisSrc = '/Users/chun/Desktop/台南浪漫/程式/商品銷售分析.js';
    try {
      execSync(`"${nodePath}" "${analysisSrc}"`, { stdio: 'inherit' });
      console.log('✅ 商品銷售分析 token 已更新');
    } catch (e) {
      console.log('⚠️ 商品銷售分析 token 更新失敗：', e.message.slice(0, 80));
    }
  }

  console.log(`[${displayTime(getTaipeiNow())}] 全量更新完成`);
}

function notify(title, body) {
  if (IS_CLOUD) return;
  try {
    execSync(`osascript -e 'display notification "${body.replace(/"/g, '\\"')}" with title "${title.replace(/"/g, '\\"')}"'`);
  } catch {}
}

// 探測外網：1.1.1.1 / 8.8.8.8 任一個 443 連得上就算有網路
function isOnline(timeoutMs = 5000) {
  const net = require('net');
  const probe = host => new Promise(resolve => {
    const s = net.connect({ host, port: 443 });
    const done = ok => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  return Promise.all([probe('1.1.1.1'), probe('8.8.8.8')]).then(r => r.some(Boolean));
}

if (require.main === module) {
  main().catch(async err => {
    console.error('更新失敗:', err.message);
    // 斷網造成的失敗不發通知：today 每 30 分鐘會再跑、雲端 Actions 也會照常更新網頁
    if (!IS_CLOUD && !(await isOnline())) {
      console.log('📴 目前沒有網路，略過失敗通知，等網路恢復後下一次排程自動補上');
    } else {
      notify('皮諾可報表 更新失敗', err.message);
    }
    process.exit(1);
  });
}

module.exports = {
  getToken, buildKindBrandMap, fetchDayPages, fetchSalePages, fetchTimeStatistic,
  buildTodayHtmlDesktop, BRANDS, SKIP_KIND, ensureDir, getTaipeiNow, displayTime,
};
