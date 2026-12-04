// 종목 게시판 운영자 글 초안용 데이터 (functions/api/sihwang.js market 'stock' — 예약 실행 Claude Code 루틴이 이 숫자로 초안을 씀, 2026-12-02~)
//   candidates: 시가총액 큰 순(코스피 60·코스닥 20, 사이트 업종 탭에 있는 종목만) + 오늘 등락률·거래대금 + 핫이슈 조건(장 마감 계산) + 최근 운영자 글·초안 날짜
//   detail(code): 시세·지표(PER·PBR·컨센서스), 최근 40거래일 일봉 + 기술적 지표, 투자자별 매매 10일, 공시 15건, 뉴스 제목 20건, 이 게시판 최근 운영자 글
// Cloudflare 무료 요금제는 요청 하나에 외부 호출 50번까지라 종목 상세는 한 종목씩 따로 부름
import { redis } from './_redis.js';
import { STOCKS, SECTORS } from './_stocks.js';
import { isTradingDay } from './_aiMarket.js';
import { candlesAndTa } from './_ta.js';

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36', Referer: 'https://m.stock.naver.com/', Accept: 'application/json' };
const getJson = async url => { const r = await fetch(url, { headers: HEADERS }); if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`); return r.json(); };
const num = v => { const n = Number(String(v ?? '').replace(/[,+%배원]/g, '')); return Number.isFinite(n) ? n : null; };
const kstYmd = ts => new Date(ts + 9 * 3600e3).toISOString().slice(0, 10);
const strip = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const settle = p => p.then(v => v, e => ({ error: String(e.message || e) }));

export const STOCK_DRAFTS = 'stockdrafts';       // hash 종목코드 → 초안 JSON { code, name, summary, content, format, angle, ts } (api/posts.js stockDrafts·create도 씀)
export const STOCK_COOLDOWN_DAYS = 30;  // 국장 종목은 한 번 쓰면 30일간 다시 쓰지 않음 (2026-12-04 사용자 요청)
export const stockCoolKey = code => `stockcool:${code}`;
export const STOCK_DRAFT_HIST = 'stockdraft:hist'; // 최근 초안 기록 (JSON 목록, 60개) — 같은 종목·같은 형식이 겹치지 않게
export const STOCK_DRAFT_TTL = 4 * 86400e3;       // 4일 지난 초안은 목록에서 지움
const BOARD = new Map(STOCKS.filter(s => /^[0-9][0-9A-Z]{5}$/.test(s.code)).map(s => [s.code, s]));  // 사이트 업종 탭 국내 종목 (게시판으로 들어갈 수 있는 종목)
export const isBoardStock = code => BOARD.has(code);
export const boardStockName = code => BOARD.get(code)?.name || code;
const SECTOR_NAME = new Map(SECTORS.map(x => [x.key, x.name]));
const sectorOf = code => Object.keys(BOARD.get(code)?.sectors || {}).map(k => SECTOR_NAME.get(k)).filter(Boolean).join('·') || null;  // 사이트 업종 탭 이름

async function capTop(market, size) {
  const j = await getJson(`https://m.stock.naver.com/api/stocks/marketValue/${market}?page=1&pageSize=${size}`);
  return (j.stocks || []).filter(s => s.stockEndType === 'stock').map((s, i) => ({ rank: i + 1, market, code: s.itemCode, name: s.stockName, price: num(s.closePrice), rate: num(s.fluctuationsRatio), value: s.accumulatedTradingValueKrwHangeul, cap: s.marketValueHangeul }));
}

// 오늘 등락률 순위(up/down) 중 사이트 종목 게시판에 있는 보통주만 — 상승·하락 기본 글 대상
async function movers(dir, market) {
  const j = await getJson(`https://m.stock.naver.com/api/stocks/${dir}/${market}?page=1&pageSize=100`);
  return (j.stocks || []).filter(s => s.stockEndType === 'stock' && BOARD.has(s.itemCode)).map(s => ({ market, code: s.itemCode, name: s.stockName, price: num(s.closePrice), rate: num(s.fluctuationsRatio), value: s.accumulatedTradingValueKrwHangeul, cap: s.marketValueHangeul }));
}

// 종목 게시판 운영자 글(AI 글 제외) 최근 것: 코드 → [{ ts, head }]
async function recentOpPosts(codes, per = 20) {
  if (!codes.length) return {};
  const lists = await redis(codes.map(c => ['LRANGE', `posts:${c}`, 0, per - 1]));
  const ids = lists.flatMap(l => l || []);
  const [raws] = ids.length ? await redis([['MGET', ...ids.map(id => `post:${id}`)]]) : [[]];
  const out = {};
  for (const r of raws || []) {
    if (!r) continue;
    const p = JSON.parse(r);
    if (!p.official || p.ai || p.blind) continue;
    (out[p.code] ||= []).push({ id: p.id, ts: p.ts, date: kstYmd(p.ts), head: String(p.content).slice(0, 80) });
  }
  return out;
}

export async function stockCandidates(now, origin) {
  const date = kstYmd(now);
  const [k, q, hot, histRaw, pending, upK, upQ, dnK, dnQ] = await Promise.all([
    settle(capTop('KOSPI', 70)), settle(capTop('KOSDAQ', 25)),
    settle(fetch(new URL('/api/hot?period=d', origin)).then(r => r.json())),
    redis([['LRANGE', STOCK_DRAFT_HIST, 0, 59]]).then(([l]) => (l || []).map(x => JSON.parse(x))),
    redis([['HKEYS', STOCK_DRAFTS]]).then(([l]) => l || []),
    settle(movers('up', 'KOSPI')), settle(movers('up', 'KOSDAQ')), settle(movers('down', 'KOSPI')), settle(movers('down', 'KOSDAQ')),
  ]);
  const top = (a, b, sign) => [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter(s => s.rate != null && s.rate * sign > 0).sort((x, y) => (y.rate - x.rate) * sign).slice(0, 8);
  const hits = new Map((hot?.rows || []).map(r => [r.code, Object.values(r.hits || {}).map(h => h[0])]));
  const list = [...(Array.isArray(k) ? k.slice(0, 60) : []), ...(Array.isArray(q) ? q.slice(0, 20) : [])].filter(s => BOARD.has(s.code));
  const ops = await recentOpPosts(list.map(s => s.code)).catch(() => ({}));
  const lastDraft = new Map();
  for (const h of histRaw) if (!lastDraft.has(h.code)) lastDraft.set(h.code, h.date);
  // 30일 쉬기: 글 올린 기록 키·초안 기록·게시판 운영자 글 중 하나라도 30일 안이면 후보에서 뺀다
  const allCodes = [...new Set([...list.map(s => s.code), ...[upK, upQ, dnK, dnQ].flatMap(a => Array.isArray(a) ? a.map(s => s.code) : [])])];
  const [coolVals] = allCodes.length ? await redis([['MGET', ...allCodes.map(stockCoolKey)]]) : [[]];
  const cooling = new Set(allCodes.filter((c, i) => coolVals?.[i]));
  const cutoff = kstYmd(now - STOCK_COOLDOWN_DAYS * 86400000);
  for (const [c, d] of lastDraft) if (d >= cutoff) cooling.add(c);
  for (const [c, l] of Object.entries(ops)) if (l[0]?.date >= cutoff) cooling.add(c);
  const free = s => !cooling.has(s.code);
  const arr = a => (Array.isArray(a) ? a : []).filter(free);
  return {
    cooldownDays: STOCK_COOLDOWN_DAYS, cooldownExcluded: [...cooling],  // 최근 30일 안에 쓴 종목 (아래 후보에서 이미 뺌)
    tradingDay: isTradingDay(now), date, generatedAt: new Date(now).toISOString(),
    hotAsOf: hot?.asOf?.date || null,  // 핫이슈 장 마감 계산 기준일 (오늘이 아니면 hot은 지난 거래일 기준)
    gainers: top(arr(upK), arr(upQ), 1),  // 오늘 상승률 큰 종목(사이트 종목 게시판에 있는 것만, 최대 8) — 이 중 1~2개는 매일 '왜 올랐나·어떻게 대응' 글
    losers: top(arr(dnK), arr(dnQ), -1),  // 오늘 하락률 큰 종목 — 이 중 1~2개는 매일 '왜 빠졌나·어떻게 대응' 글
    candidates: list.filter(free).map(s => ({
      ...s, sector: sectorOf(s.code),
      hot: hits.get(s.code) || [],                     // 오늘 걸린 핫이슈 조건 (예: '+5.2%', '거래량 3.1배', '외국인 5일 연속 순매수')
      lastOpPost: ops[s.code]?.[0]?.date || null,      // 이 게시판에 마지막으로 올린 운영자 글 날짜
      lastDraft: lastDraft.get(s.code) || null,        // 마지막으로 초안을 쓴 날짜
    })),
    recentDrafts: histRaw.slice(0, 30),  // 최근 초안: { date, code, name, format, angle } — 형식·앵글이 겹치지 않게
    pending,                             // 아직 안 올린(관리자가 불러오지 않은) 초안 종목코드
  };
}

// KRX 정규장 일봉(다음 금융 days API) — 네이버 시세는 대체거래소(넥스트레이드) 시간외가 섞여 정규장 종가와 어긋남. 최근 60거래일, 네이버 dayCandle 모양으로 변환
async function krxDaily(code) {
  const H = { 'User-Agent': HEADERS['User-Agent'], Referer: `https://finance.daum.net/quotes/A${code}`, Accept: 'application/json' };
  const get = async page => { const r = await fetch(`https://finance.daum.net/api/quote/A${code}/days?symbolCode=A${code}&terms=days&adjusted=true&pagePerCount=30&page=${page}`, { headers: H }); if (!r.ok) throw new Error(`HTTP ${r.status} daum days`); return (await r.json()).data || []; };
  const rows = [...await get(1), ...await get(2)].filter(d => Number.isFinite(d.tradePrice));
  return rows.reverse().map(d => ({ localDate: String(d.date).slice(0, 10).replace(/-/g, ''), openPrice: d.openingPrice, highPrice: d.highPrice, lowPrice: d.lowPrice, closePrice: d.tradePrice, accumulatedTradingVolume: d.accumulatedTradingVolume ?? d.accTradeVolume, rate: Math.round(d.changeRate * 10000) / 100 }));
}

export async function stockDetail(code, now) {
  const s = BOARD.get(code);
  if (!s) return { error: '사이트 종목 게시판에 없는 종목' };
  const [integ, basic, chart, disc, news, ops, krx] = await Promise.all([
    settle(getJson(`https://m.stock.naver.com/api/stock/${code}/integration`)),
    settle(getJson(`https://m.stock.naver.com/api/stock/${code}/basic`)),
    settle(getJson(`https://api.stock.naver.com/chart/domestic/item/${code}?periodType=dayCandle`)),
    settle(getJson(`https://m.stock.naver.com/api/stock/${code}/disclosure?pageSize=15&page=1`)),
    settle(getJson(`https://m.stock.naver.com/api/news/stock/${code}?pageSize=20&page=1`)),
    settle(recentOpPosts([code], 30)),
    settle(krxDaily(code)),
  ]);
  const info = Object.fromEntries((integ?.totalInfos || []).map(x => [x.key, x.valueDesc ? `${x.value} (${x.valueDesc})` : x.value]));
  const c = integ?.consensusInfo;
  const lastOps = (ops?.[code] || []).slice(0, 3);
  let lastOpContent = null;
  if (lastOps[0]) { const [r] = await redis([['GET', `post:${lastOps[0].id}`]]); lastOpContent = r ? String(JSON.parse(r).content).slice(0, 1500) : null; }
  const krxOk = Array.isArray(krx) && krx.length >= 2 && krx.at(-1).localDate === kstYmd(now).replace(/-/g, '');  // 오늘 정규장 일봉이 있을 때만 정규장 값으로 교체
  return {
    code, name: integ?.stockName || s.name, sector: sectorOf(code), date: kstYmd(now),
    quote: basic && !basic.error ? { krxClose: krxOk ? krx.at(-1).closePrice : num(basic.closePrice), krxRate: krxOk ? krx.at(-1).rate : num(basic.fluctuationsRatio), krxSource: krxOk ? 'daum(KRX 정규장 일봉)' : 'naver(시간외 섞였을 수 있음)', status: basic.marketStatus, afterHours: basic.overMarketPriceInfo ? { session: basic.overMarketPriceInfo.tradingSessionType, price: num(basic.overMarketPriceInfo.overPrice), rate: num(basic.overMarketPriceInfo.fluctuationsRatio) } : null } : null,
    priceNote: (krxOk ? '정규장(KRX) 종가·등락률·일봉(chart.candles·ta, 최근 60거래일 기준)은 모두 KRX 정규장 값(다음 금융). ' : '오늘 KRX 정규장 일봉을 못 받아 quote·chart가 시간외 섞인 네이버 값일 수 있음. ') + '정규장(KRX) 종가·등락률은 quote.krxClose·krxRate(전일 대비). flows.close는 대체거래소(넥스트레이드) 시간외까지 합친 통합 종가라 정규장 종가와 다를 수 있고, flows.change는 정규장 기준 전일 대비라 close 차이와 안 맞을 수 있음. 글에는 정규장 기준(quote)과 통합 기준을 섞어 계산하지 말고, 어느 쪽 기준인지 밝힐 것',
    info,  // 전일·시가·고가·저가·거래량·대금·시총·외인소진율·52주 최고/최저·PER·EPS·추정PER·PBR·배당수익률 등
    consensus: c ? { targetPrice: c.priceTargetMean ?? null, opinion: c.recommMean ?? null, at: c.createDate ?? null } : null,
    irSchedule: integ?.irScheduleInfo || null,  // 실적 발표·IR 일정 (있으면)
    flows: (integ?.dealTrendInfos || []).slice(0, 10).map(t => ({ date: t.bizdate, close: t.closePrice, change: `${t.compareToPreviousPrice?.name === 'FALLING' ? '-' : ''}${String(t.compareToPreviousClosePrice || '').replace(/^-/, '')}`, foreign: t.foreignerPureBuyQuant, organ: t.organPureBuyQuant, individual: t.individualPureBuyQuant, foreignHold: t.foreignerHoldRatio })),  // 투자자별 순매수 수량(주)
    chart: krxOk ? candlesAndTa(krx) : chart?.priceInfos ? candlesAndTa(chart.priceInfos) : chart,  // candles: 최근 40거래일(date, open, high, low, close, volume), ta: 이동평균·RSI·고점/저점·거래량 비율·교차
    disclosures: Array.isArray(disc) ? disc.map(d => ({ title: strip(d.title), datetime: d.datetime, source: d.author })) : disc,
    news: Array.isArray(news) ? news.flatMap(g => g.items || []).slice(0, 20).map(n => ({ title: strip(n.title), press: n.officeName, datetime: n.datetime, body: strip(n.body).slice(0, 160) })) : news,
    research: (integ?.researches || []).slice(0, 5).map(r => ({ title: strip(r.tit), broker: r.bnm, date: r.wdt })),
    recentOpPosts: lastOps.map(({ date, head }) => ({ date, head })),  // 이 게시판에 최근 올린 운영자 글 (날짜·첫머리)
    lastOpContent,  // 가장 최근 운영자 글 전문 (앞 1500자) — 같은 말·같은 구성 반복 금지, 지난 글의 '확인할 점'을 이어서 점검하는 용도
  };
}

// ── 미국 종목 (market 'usstock'): 사이트 '미국 주식' 탭에 있는 개별 종목(ETF 제외)만 ──
const US = new Map(STOCKS.filter(s => s.us && !s.etf).map(s => [s.code, s]));
export const isUsBoardStock = code => US.has(code);
export const usBoardStockName = code => US.get(code)?.name || code;
const usYmd = at => String(at || '').slice(0, 10);  // localTradedAt '2026-12-03T16:00:00-05:00' → 미국 현지 거래일

export async function usStockCandidates(now) {
  const codes = [...US.keys()];
  const [q, histRaw, pending] = await Promise.all([
    settle(getJson(`https://polling.finance.naver.com/api/realtime/worldstock/stock/${codes.join(',')}`)),
    redis([['LRANGE', STOCK_DRAFT_HIST, 0, 59]]).then(([l]) => (l || []).map(x => JSON.parse(x))),
    redis([['HKEYS', STOCK_DRAFTS]]).then(([l]) => l || []),
  ]);
  const rows = (q?.datas || []).map(d => ({ code: d.reutersCode, name: US.get(d.reutersCode)?.name || d.stockName, ticker: d.symbolCode, price: num(d.closePrice), rate: num(d.fluctuationsRatio), value: d.accumulatedTradingValue, status: d.marketStatus, tradedAt: d.localTradedAt, after: d.overMarketPriceInfo ? { price: num(d.overMarketPriceInfo.overPrice), rate: num(d.overMarketPriceInfo.fluctuationsRatio) } : null })).filter(r => US.has(r.code));
  const ops = await recentOpPosts(rows.map(r => r.code)).catch(() => ({}));
  const lastDraft = new Map();
  for (const h of histRaw) if (!lastDraft.has(h.code)) lastDraft.set(h.code, h.date);
  const list = rows.map(r => ({ ...r, sector: US.get(r.code)?.sectors?.usa ? '미국 주식' : null, lastOpPost: ops[r.code]?.[0]?.date || null, lastDraft: lastDraft.get(r.code) || null }));
  const tradeDate = usYmd(rows.map(r => r.tradedAt).sort().pop());
  return {
    market: 'usstock', tradeDate,  // 미국 현지 최근 거래일 (이 날 장 마감 기준)
    marketOpen: rows.some(r => r.status === 'OPEN'), generatedAt: new Date(now).toISOString(),
    gainers: list.filter(r => r.rate > 0).sort((a, b) => b.rate - a.rate).slice(0, 6),
    losers: list.filter(r => r.rate < 0).sort((a, b) => a.rate - b.rate).slice(0, 6),
    candidates: list.sort((a, b) => Math.abs(b.rate ?? 0) - Math.abs(a.rate ?? 0)),
    recentDrafts: histRaw.slice(0, 30), pending,
  };
}

export async function usStockDetail(code, now) {
  const s = US.get(code);
  if (!s) return { error: '사이트 미국 주식 탭에 없는 종목' };
  const [basic, integ, chart, news, ops] = await Promise.all([
    settle(getJson(`https://api.stock.naver.com/stock/${code}/basic`)),
    settle(getJson(`https://api.stock.naver.com/stock/${code}/integration`)),
    settle(getJson(`https://api.stock.naver.com/chart/foreign/item/${code}?periodType=dayCandle`)),
    settle(getJson(`https://api.stock.naver.com/news/stock/${code}?pageSize=20&page=1`)),
    settle(recentOpPosts([code], 30)),
  ]);
  const info = Object.fromEntries((basic?.stockItemTotalInfos || []).map(x => [x.key, x.valueDesc ? `${x.value} (${x.valueDesc})` : x.value]));
  const c = integ?.consensusInfo;
  const lastOps = (ops?.[code] || []).slice(0, 3);
  let lastOpContent = null;
  if (lastOps[0]) { const [r] = await redis([['GET', `post:${lastOps[0].id}`]]); lastOpContent = r ? String(JSON.parse(r).content).slice(0, 1500) : null; }
  return {
    code, name: s.name, ticker: s.ticker, date: kstYmd(now),
    quote: basic ? { close: num(basic.closePrice), rate: num(basic.fluctuationsRatio), diff: num(basic.compareToPreviousClosePrice), at: basic.localTradedAt, status: basic.marketStatus, afterHours: basic.overMarketPriceInfo ? { price: num(basic.overMarketPriceInfo.overPrice), rate: num(basic.overMarketPriceInfo.fluctuationsRatio) } : null } : basic,
    info,  // 전일·시가·고가·저가·거래량·대금·시총(달러·원)·업종·52주 최고/최저·PER·EPS·PBR·BPS·배당 등 (달러 기준)
    consensus: c ? { targetPrice: c.priceTargetMean ?? null, high: c.priceTargetHigh ?? null, low: c.priceTargetLow ?? null, opinion: c.recommMean ?? null, at: c.createDate ?? null } : null,
    overview: String(integ?.corporateOverview || '').slice(0, 600),  // 회사 소개
    chart: chart?.priceInfos ? candlesAndTa(chart.priceInfos) : chart,
    news: Array.isArray(news) ? news.flatMap(g => g.items || []).slice(0, 20).map(n => ({ title: strip(n.title), press: n.officeName, datetime: n.datetime, body: strip(n.body).slice(0, 160) })) : news,
    recentOpPosts: lastOps.map(({ date, head }) => ({ date, head })),
    lastOpContent,
  };
}
