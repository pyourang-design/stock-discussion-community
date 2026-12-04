// 종목 페이지(api/page.js)가 쓰는 토론글 요약 캐시 (Upstash 한도 대응, 2026-12-04)
//   hash pgsnap:{코드}  필드 '1','2',… = 그 쪽 번호의 { list, total, ai } JSON,  필드 'idx' = 검색 노출 기준 통과 여부('1'/'0')
//   읽기 1명령(HGET). 그 종목 글이 생기거나 고쳐지거나 지워지거나 가려질 때 DEL로 비움 (posts.js·_ai.js·functions/api/sihwang.js).
//   글을 DB에 직접 쓰는 스크립트가 지우지 못해도 TTL이 지나면 새로 만들어짐.
export const SNAP_KEY = code => `pgsnap:${code}`;
export const SNAP_TTL = 6 * 3600;
