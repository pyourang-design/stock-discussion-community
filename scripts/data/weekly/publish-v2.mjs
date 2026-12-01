// 11/16~11/27 주간 시황 리뷰(W5·W6, v2 형식)를 주식 시황 게시판 맨 위(최신 쪽)에 등록 — 사용: node scripts/data/weekly/publish-v2.mjs W5,W6 [--apply]  (순서대로 LPUSH: W5 먼저)
import fs from 'node:fs';
import { richTextLength } from 'file:///D:/claude/homepage/api/_rich.js';
const apply = process.argv.includes('--apply');
const weeks = (process.argv[2] || '').split(',').filter(Boolean);
const R = 'D:/claude/homepage/scripts/data/weekly/';
const env = Object.fromEntries(fs.readFileSync('D:/claude/homepage/.dev.vars', 'utf8').split(/\r?\n/).filter(l => l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }));
const r = async c => (await fetch(env.KV_REST_API_URL + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + env.KV_REST_API_TOKEN }, body: JSON.stringify(c) })).json();
for (const w of weeks) {
  const title = fs.readFileSync(R + w + '.v2.title.txt', 'utf8').trim();
  const content = fs.readFileSync(R + w + '.v2.body.txt', 'utf8').replace(/\r\n/g, '\n').trim();
  const errs = [];
  if (!title || title.length > 100 || /국내 시황/.test(title) || !/주간 시황 리뷰/.test(title)) errs.push('제목');
  const n = richTextLength(content);
  if (n > 3000 || n < 1500) errs.push('본문 길이 ' + n);
  if (content.length > 12000) errs.push('전체 길이');
  if (!/복기형 글/.test(content) || !/그 뒤 실제/.test(content)) errs.push('복기형/그 뒤 실제');
  if (/사라(?![지졌진])|팔라(?![가-힣])|매수하세요|매도하세요|비중을 (늘려|줄여)/.test(content)) errs.push('행동 지시 의심');
  if (/\[봉|\[선/.test(content)) errs.push('봉/선');
  const lines = content.split('\n');
  for (const t of ['표', '막대']) { const o = lines.filter(l => l === `[${t}]` || (l.startsWith(`[${t}:`) && l.endsWith(']'))).length, c = lines.filter(l => l === `[/${t}]`).length; if (o !== c) errs.push('블록 짝 ' + t); }
  console.log(w, title.slice(0, 40), 'text', n, errs.length ? 'ERR ' + errs.join('; ') : 'ok');
  if (errs.length || !apply) continue;
  const [dv] = await r([['HVALS', 'colmeta:COLNEWS']]);
  if ((dv.result || []).some(m => JSON.parse(m).title === title)) { console.log('  이미 등록됨, 건너뜀'); continue; }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const post = { id, code: 'COLNEWS', nick: '운영자', title, content, sentiment: 'neutral', ts: Date.now(), official: true };
  const res = await r([['SET', 'post:' + id, JSON.stringify(post)], ['HSET', 'colmeta:COLNEWS', id, JSON.stringify({ id, title, ts: post.ts })], ['LPUSH', 'posts:COLNEWS', id], ['LPUSH', 'author:운영자', id], ['HINCRBY', 'postcount', 'COLNEWS', 1]]);
  console.log('  등록', id, res.map(x => x.error).filter(Boolean));
}
