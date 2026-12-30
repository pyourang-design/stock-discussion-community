// POST /api/sihwang → 주식 시황 초안 (예약 실행 Claude Code 루틴 전용)
// 헤더 X-Draft-Key: SIHWANG_DRAFT_KEY 시크릿과 같아야 함 — 이 열쇠로는 데이터 받기·초안 저장·사진 올리기(/api/image)만 됨 (글 등록·수정·삭제 불가)
// 본문 { op: 'data', market? }             시황 데이터 — market 'kr'(기본, 국내 장 마감 api/_sihwangData.js) | 'us'(미국 장 마감 api/_usData.js), 휴장일이면 { tradingDay: false }
//      { op: 'save', title, content, market? }  초안 저장 (Redis sihwang:draft · sihwang:draft:us · sihwang:draft:weekly, 7일) → 관리자 모드 주식 시황 탭 맨 위 초안 카드
//   market 'weekly'(2026-11-18~): 주간 시황 리뷰 — op 'data'는 최근 7일 일간 시황 글 전문(봉 차트 줄 제외)과 지난 주간 리뷰 제목을 돌려줌 (토요일 아침 루틴)
// (functions/api/[name].js 보다 이 파일이 우선 적용됨)
import { redis, dbReady } from '../../api/_redis.js';
import { sihwangData } from '../../api/_sihwangData.js';
import { usData } from '../../api/_usData.js';
import { renderRich, richTextLength } from '../../api/_rich.js';
import { stockCandidates, stockDetail, usStockCandidates, usStockDetail, isUsBoardStock, usBoardStockName, isBoardStock, boardStockName, STOCK_DRAFTS, STOCK_DRAFT_HIST, STOCK_COOLDOWN_DAYS, stockCoolKey } from '../../api/_stockDraftData.js';
//   market 'stock'(2026-12-02~): 종목 게시판 운영자 글 초안 (평일 저녁 루틴, 하루 2~5개)
//      { op:'data', market:'stock' }                후보 종목(시총 순) + 핫이슈 조건 + 최근 초안 기록
//      { op:'data', market:'stock', code }          한 종목 상세 (시세·지표·일봉·수급·공시·뉴스·최근 운영자 글)
//      { op:'save', market:'stock', code, title?, summary, content, format, angle }  종목 초안 저장 (Redis stockdrafts, 종목마다 하나) → 관리자 모드 그 종목 게시판 맨 위 초안 카드
const STOCK_PENDING_MAX = 20;  // 안 올린 종목 초안이 이만큼 쌓이면 더 저장하지 않음

const DRAFT_KEYS = { kr: 'sihwang:draft', us: 'sihwang:draft:us', weekly: 'sihwang:draft:weekly' };  // api/posts.js SIHWANG_DRAFT_KEYS와 같음
const TITLE_MAX = 100, CONTENT_MAX = 3000, RAW_MAX = 12000;  // api/posts.js checkTitle · SIHWANG_MAX · SIHWANG_RAW_MAX와 같음 (CONTENT_MAX는 표·그래프 블록을 뺀 글자 수)
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// 주간 리뷰 재료: 최근 7일 일간 시황 글(국내·미국) 전문 — 40거래일 봉 차트 줄은 빼서 크기를 줄임, 주간 리뷰 글 자신은 제외
const WEEKLY_RE = /주간 시황 리뷰/;
async function weeklyData(now) {
  const [ids] = await redis([['LRANGE', 'posts:COLNEWS', 0, 119]]);
  if (!ids?.length) return { posts: [], weekly: [], lastWeekly: null };
  const [raws] = await redis([['MGET', ...ids.map(id => `post:${id}`)]]);
  const all = (raws || []).filter(Boolean).map(r => JSON.parse(r)).filter(p => !p.blind);
  const strip = c => {  // [봉:…] 줄부터 [/봉] 줄까지(40거래일 일봉)를 한 줄로
    const out = []; let skip = false;
    for (const line of String(c).split('\n')) {
      if (!skip && /^\[봉(:|\])/.test(line)) { skip = true; out.push('[봉 차트 생략]'); continue; }
      if (skip) { if (line.startsWith('[/봉]')) skip = false; continue; }
      out.push(line);
    }
    return out.join('\n');
  };
  const posts = all.filter(p => !WEEKLY_RE.test(p.title || '') && p.ts >= now - 7 * 86400000).sort((a, b) => a.ts - b.ts).map(p => ({ id: p.id, title: p.title, ts: p.ts, content: strip(p.content) }));
  const weeklies = all.filter(p => WEEKLY_RE.test(p.title || '')).sort((a, b) => b.ts - a.ts);
  const weekly = weeklies.slice(0, 4).map(p => p.title);  // 지난 주간 리뷰 제목들 (틀·형식이 겹치지 않게 보라는 용도)
  const lastWeekly = weeklies[0] ? { id: weeklies[0].id, title: weeklies[0].title, content: strip(weeklies[0].content) } : null;  // 바로 지난 리뷰 전문 — 그때의 전망을 이번 주 실제와 대조하는 용도
  return { posts, weekly, lastWeekly, note: '국내 시황은 MM/DD 국내 시황, 미국 시황은 MM/DD 미국 시황(미국 거래일 날짜). 이 주의 월~금 거래일 글만 사용' };
}


// 종목 게시판에 운영자 글로 바로 등록 (api/posts.js create asOperator와 같은 형태). 하루 상한으로 폭주 방지
const PUBLISH_DAILY_MAX = 12;
async function publishStock(b, code, us, summary, content, chars) {
  if (content.startsWith('[운영자 종목 체크포인트]')) return { error: "'[운영자 종목 체크포인트]'로 시작하는 글은 올릴 수 없음" };
  const now = Date.now(), date = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
  if (!us) {  // 국장 종목은 한 번 올리면 30일간 다시 올리지 않음 (2026-12-04 사용자 요청)
    const [cool] = await redis([['GET', stockCoolKey(code)]]);
    if (cool) return { error: `이 종목은 ${cool}에 이미 올려서 ${STOCK_COOLDOWN_DAYS}일 안에는 다시 올리지 않음` };
  }
  const [n] = await redis([['INCR', `stockpub:${date}`], ['EXPIRE', `stockpub:${date}`, 172800]]);
  if (Number(n) > PUBLISH_DAILY_MAX) return { error: `오늘 바로 올린 글이 ${PUBLISH_DAILY_MAX}개를 넘어 더 올리지 않음` };
  const name = us ? usBoardStockName(code) : boardStockName(code);
  const format = String(b.format ?? '').slice(0, 40), angle = String(b.angle ?? '').slice(0, 80);
  const id = now.toString(36) + Math.random().toString(36).slice(2, 8);
  const title = String(b.title ?? '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);  // 목록 제목 (없으면 사이트가 본문 첫 줄을 씀)
  const post = { id, code, nick: '운영자', ...(title ? { title } : {}), content, sentiment: 'neutral', ts: now, official: true };
  await redis([
    ['SET', `post:${id}`, JSON.stringify(post)],
    ['LPUSH', `posts:${code}`, id],
    ['LPUSH', 'author:운영자', id],
    ['HINCRBY', 'postcount', code, 1],
    ['DEL', `pgsnap:${code}`],  // 종목 페이지 요약 캐시 비움 (api/_snap.js)
    ['HDEL', STOCK_DRAFTS, code],
    ['LPUSH', STOCK_DRAFT_HIST, JSON.stringify({ date, code, name, format, angle })],
    ['LTRIM', STOCK_DRAFT_HIST, 0, 59],
    ...(us ? [] : [['SET', stockCoolKey(code), date, 'EX', STOCK_COOLDOWN_DAYS * 86400]]),
  ]);
  return { published: true, id, code, name, chars, rawChars: content.length, summary, html: renderRich(content) };
}


// 주식 시황(COLNEWS) 게시판에 운영자 글로 바로 등록 (api/posts.js create asOperator와 같은 형태)
const SIHWANG_AUTO_PUBLISH = true;
const SIHWANG_BOARD = 'COLNEWS';
async function publishSihwang(market, title, content) {
  const now = Date.now(), date = new Date(now + 9 * 3600e3).toISOString().slice(0, 10), key = `sihwangpub:${market}:${date}`;
  const [prevId] = await redis([['GET', key]]);
  if (prevId) {
    const [raw] = await redis([['GET', `post:${prevId}`]]);
    if (raw) {  // 같은 날 다시 저장 → 올라간 글을 고침
      const post = { ...JSON.parse(raw), title, content };
      await redis([['SET', `post:${prevId}`, JSON.stringify(post)], ['HSET', `colmeta:${SIHWANG_BOARD}`, prevId, JSON.stringify({ id: prevId, title, ts: post.ts })]]);
      return { id: prevId, updated: true };
    }
  }
  const id = now.toString(36) + Math.random().toString(36).slice(2, 8);
  const post = { id, code: SIHWANG_BOARD, nick: '운영자', title, content, sentiment: 'neutral', ts: now, official: true };
  await redis([
    ['SET', `post:${id}`, JSON.stringify(post)],
    ['LPUSH', `posts:${SIHWANG_BOARD}`, id],
    ['LPUSH', 'author:운영자', id],
    ['HINCRBY', 'postcount', SIHWANG_BOARD, 1],
    ['HSET', `colmeta:${SIHWANG_BOARD}`, id, JSON.stringify({ id, title, ts: now })],
    ['DEL', DRAFT_KEYS[market]],
    ['SET', key, id, 'EX', 3 * 86400],
  ]);
  return { id, updated: false };
}

// 월별 주요 일정 체크포인트 (2026-12-14~, 매월 루틴): market 'monthly' — op 'data'는 이번 달·다음 달 정보와 지난 글 제목, op 'save'는 board 'market'(주식 시장 경제 게시판 SECMKT, 국내+미국 일정) | 'us'(미국 주식 게시판 SECUSA, 미국 일정)에 바로 등록. 매월 말일 10:00 KST 루틴
// 업종 게시판(semi 반도체·bio 바이오·battery 2차전지·로봇)은 같은 방식으로 분기마다 (2026-12-30, 3·6·9·12월 말일 11:00 KST 루틴, month = 분기 첫 달)
const MONTHLY_BOARDS = { market: 'SECMKT', us: 'SECUSA', semi: 'SECSEM', bio: 'SECBIO', battery: 'SECBAT' };
async function monthlyData(now) {
  const kst = new Date(now + 9 * 3600e3), y = kst.getUTCFullYear(), m = kst.getUTCMonth();
  const ym = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const cur = new Date(Date.UTC(y, m, 1)), next = new Date(Date.UTC(y, m + 1, 1));
  const recentTitles = {};  // 게시판별 지난 월별 글 제목 (형식·표현이 겹치지 않게 보라는 용도)
  for (const [b, code] of Object.entries(MONTHLY_BOARDS)) {
    const [ids] = await redis([['LRANGE', `posts:${code}`, 0, 59]]);
    const raws = ids?.length ? (await redis([['MGET', ...ids.map(id => `post:${id}`)]]))[0] : [];
    recentTitles[b] = (raws || []).filter(Boolean).map(r => JSON.parse(r)).filter(p => p.official && /주요 일정 체크포인트/.test(p.title || '')).slice(0, 4).map(p => p.title);
  }
  const done = {};
  for (const b of Object.keys(MONTHLY_BOARDS)) { const [v] = await redis([['GET', `monthlypub:${b}:${ym(next)}`]]); done[b] = v || null; }
  const isLastDay = new Date(now + 9 * 3600e3 + 86400e3).getUTCDate() === 1;
  return { today: kst.toISOString().slice(0, 10), isLastDayOfMonth: isLastDay, thisMonth: ym(cur), nextMonth: ym(next), alreadyPublishedForNextMonth: done, recentTitles };
}
async function publishMonthly(b) {
  const board = String(b.board ?? 'market');
  if (!Object.hasOwn(MONTHLY_BOARDS, board)) return { error: `board는 ${Object.keys(MONTHLY_BOARDS).join(' | ')}` };
  const code = MONTHLY_BOARDS[board];
  const title = String(b.title ?? '').replace(/\s+/g, ' ').trim(), content = String(b.content ?? '').replace(/\r\n/g, '\n').trim();
  const month = String(b.month ?? '');
  if (!/^\d{4}-\d{2}$/.test(month)) return { error: "month는 'YYYY-MM' 형식" };
  if (!title || title.length > TITLE_MAX) return { error: `제목은 1~${TITLE_MAX}자` };
  const chars = richTextLength(content);
  if (!chars || chars > CONTENT_MAX) return { error: `표·그래프를 뺀 본문은 1~${CONTENT_MAX}자 (지금 ${chars}자)` };
  if (content.length > RAW_MAX) return { error: `표·그래프까지 합친 본문은 ${RAW_MAX}자까지 (지금 ${content.length}자)` };
  const key = `monthlypub:${board}:${month}`, now = Date.now();
  const [prevId] = await redis([['GET', key]]);
  if (prevId) {
    const [raw] = await redis([['GET', `post:${prevId}`]]);
    if (raw) {  // 같은 달·같은 게시판을 다시 저장 → 올라간 글을 고침
      const post = { ...JSON.parse(raw), title, content };
      await redis([['SET', `post:${prevId}`, JSON.stringify(post)], ['DEL', `pgsnap:${code}`]]);
      return { saved: true, published: true, id: prevId, updated: true, board: code, chars, html: renderRich(content) };
    }
  }
  const id = now.toString(36) + Math.random().toString(36).slice(2, 8);
  const post = { id, code, nick: '운영자', title, content, sentiment: 'neutral', ts: now, official: true };
  await redis([
    ['SET', `post:${id}`, JSON.stringify(post)],
    ['LPUSH', `posts:${code}`, id],
    ['LPUSH', 'author:운영자', id],
    ['HINCRBY', 'postcount', code, 1],
    ['DEL', `pgsnap:${code}`],
    ['SET', key, id, 'EX', 70 * 86400],
  ]);
  return { saved: true, published: true, id, updated: false, board: code, chars, html: renderRich(content) };
}

// 종목 초안: 데이터 받기·저장 (응답은 객체, 잘못된 요청은 { error })
async function stockOp(b, request) {
  const now = Date.now();
  const us = b.market === 'usstock';  // 미국 종목 (사이트 '미국 주식' 탭의 개별주) — 저장은 같은 초안 보관함을 씀
  if (b.op === 'data') return us ? (b.code ? usStockDetail(String(b.code), now) : usStockCandidates(now)) : (b.code ? stockDetail(String(b.code), now) : stockCandidates(now, new URL(request.url).origin));
  if (b.op !== 'save') return { error: 'unknown op' };
  const code = String(b.code ?? '');
  if (!(us ? isUsBoardStock(code) : isBoardStock(code))) return { error: '사이트 종목 게시판에 없는 종목코드' };
  if (b.publishDraft === true) {  // 저장돼 있는 초안을 그대로 올리기
    const [raw] = await redis([['HGET', STOCK_DRAFTS, code]]);
    if (!raw) return { error: '그 종목 초안이 없음' };
    const d = JSON.parse(raw);
    return publishStock({ format: d.format, angle: d.angle, title: d.title }, code, us, d.summary, d.content, richTextLength(d.content));
  }
  const summary = String(b.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const content = String(b.content ?? '').replace(/\r\n/g, '\n').trim();
  const chars = richTextLength(content);
  if (!chars || chars > CONTENT_MAX) return { error: `표·그래프를 뺀 본문은 1~${CONTENT_MAX}자 (지금 ${chars}자)` };
  if (content.length > RAW_MAX) return { error: `표·그래프까지 합친 본문은 ${RAW_MAX}자까지 (지금 ${content.length}자)` };
  if (b.publish === true) return publishStock(b, code, us, summary, content, chars);  // 바로 올리기 (2026-12-04 사용자 요청: 검토 없이 운영자 글로 등록)
  const [pending, exists] = await redis([['HLEN', STOCK_DRAFTS], ['HEXISTS', STOCK_DRAFTS, code]]);
  if (!Number(exists) && Number(pending) >= STOCK_PENDING_MAX) return { error: `안 올린 종목 초안이 ${STOCK_PENDING_MAX}개 쌓여 있어 저장하지 않음` };
  const name = us ? usBoardStockName(code) : boardStockName(code);
  const format = String(b.format ?? '').slice(0, 40), angle = String(b.angle ?? '').slice(0, 80);
  const title = String(b.title ?? '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const draft = { code, name, ...(title ? { title } : {}), summary, content, format, angle, ts: now };
  const date = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
  await redis([
    ['HSET', STOCK_DRAFTS, code, JSON.stringify(draft)],
    ['LPUSH', STOCK_DRAFT_HIST, JSON.stringify({ date, code, name, format, angle })],
    ['LTRIM', STOCK_DRAFT_HIST, 0, 59],
  ]);
  return { saved: true, code, name, chars, rawChars: content.length, html: renderRich(content) };
}

export async function onRequestPost({ request, env }) {
  for (const [k, v] of Object.entries(env || {})) if (typeof v === 'string') process.env[k] = v;
  if (!sameKey(request.headers.get('X-Draft-Key') || '', env.SIHWANG_DRAFT_KEY || '')) return json({ error: 'forbidden' }, 403);
  if (!dbReady()) return json({ error: 'DB 연결 없음' }, 503);
  try {
    const b = await request.json().catch(() => ({}));
    if (b.market === 'stock' || b.market === 'usstock') return json(await stockOp(b, request));
    if (b.market === 'monthly') { const r = b.op === 'data' ? await monthlyData(Date.now()) : b.op === 'save' ? await publishMonthly(b) : { error: 'unknown op' }; return json(r, r.error ? 400 : 200); }
    const market = b.market === 'us' ? 'us' : b.market === 'weekly' ? 'weekly' : 'kr';
    if (b.op === 'data' && market === 'weekly') return json(await weeklyData(Date.now()));
    if (b.op === 'data') return json(await (market === 'us' ? usData : sihwangData)(Date.now(), new URL(request.url).origin));
    if (b.op === 'save') {
      const title = String(b.title ?? '').trim(), content = String(b.content ?? '').replace(/\r\n/g, '\n').trim();
      if (!title || title.length > TITLE_MAX) return json({ error: `제목은 1~${TITLE_MAX}자` }, 400);
      const chars = richTextLength(content);
      if (!chars || chars > CONTENT_MAX) return json({ error: `표·그래프를 뺀 본문은 1~${CONTENT_MAX}자 (지금 ${chars}자)` }, 400);
      if (content.length > RAW_MAX) return json({ error: `표·그래프까지 합친 본문은 ${RAW_MAX}자까지 (지금 ${content.length}자)` }, 400);
      if (SIHWANG_AUTO_PUBLISH) {  // 2026-12-04 사용자 요청: 시황도 검토 없이 바로 등록 (같은 날 같은 종류를 다시 저장하면 새 글을 만들지 않고 그 글을 고침)
        const r = await publishSihwang(market, title, content);
        return json({ saved: true, published: true, id: r.id, updated: r.updated, chars, rawChars: content.length, html: renderRich(content) });
      }
      const draft = { title, content, ts: Date.now() };
      await redis([['SET', DRAFT_KEYS[market], JSON.stringify(draft), 'EX', 7 * 86400]]);
      // 저장한 그대로의 화면용 HTML을 돌려줌 (표·그래프 문법이 제대로 그려졌는지 루틴이 확인)
      return json({ saved: true, chars, rawChars: content.length, html: renderRich(content) });
    }
    return json({ error: 'unknown op' }, 400);
  } catch (err) {
    console.error('sihwang', err);
    return json({ error: String(err.message || err) }, 500);
  }
}

export const onRequest = () => json({ error: 'Method Not Allowed' }, 405);
