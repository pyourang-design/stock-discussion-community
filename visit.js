// 종목·칼럼 페이지(api/page.js 서버 렌더링) 조회수 집계 — CSP 때문에 인라인 스크립트 대신 파일
try {
  let id = localStorage.getItem('cid');
  if (!id) { id = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2); localStorage.setItem('cid', id); }
  // 2026-12-04 Upstash 월 한도 대응: 서버가 30분에 1회만 세므로 브라우저도 30분 안에는 다시 보내지 않음 (페이지를 넘길 때마다 DB 3~9명령)
  const last = Number(localStorage.getItem('vlast')) || 0;
  if (Date.now() - last < 25 * 60e3) throw 0;
  localStorage.setItem('vlast', String(Date.now()));
  fetch('/api/posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'visit', cid: id, ref: document.referrer.slice(0, 300) }) });
} catch (e) {}
