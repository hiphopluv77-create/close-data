// 모든 종목의 종가를 한 파일로 만든다. 앱이 아니라 서버(또는 하루 한 번 도는 자동 작업)에서 돌린다.
//   DATA_GO_KR_SERVICE_KEY=… node 도구/종가/make-close.js <만들 파일.json>
// 인증키는 환경변수로만 받는다. 파일에도 화면에도 적지 않는다. 하나라도 이상하면 전에 만든 파일을 그대로 두고 1로 끝난다.
'use strict';
const fs = require('fs');
const KEY_NAME = 'DATA_GO_KR_SERVICE_KEY', HOST = 'https://apis.data.go.kr/1160100/';
const DAY = 864e5, SEOUL = 9 * 36e5, PAGE = 1000, BACK = 20; // BACK: 설·추석 연휴가 길어도 넘어갈 만큼 거슬러 올라간다
// least: 이보다 적게 오면 덜 받은 것으로 본다(2026년 상장: 주식 약 2,800, ETF 약 1,000)
const SETS = [
  { path: 'GetStockSecuritiesInfoService_V3/getStockPriceInfo_V3', name: '주식', least: 2000 },
  { path: 'GetSecuritiesProductInfoService_V3/getETFPriceInfo_V3', name: 'ETF', least: 500 },
  { path: 'GetSecuritiesProductInfoService_V3/getETNPriceInfo_V3', name: 'ETN', least: 50 }
];

const basDt = t => { const d = new Date(t + SEOUL); return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0'); };
const weekend = t => [0, 6].includes(new Date(t + SEOUL).getUTCDay());
const wait = ms => new Promise(r => setTimeout(r, ms));

// 답 하나에서 줄과 전체 개수를 꺼낸다. 오류 글에는 주소를 넣지 않는다(주소에 인증키가 있다)
function openAnswer(text) {
  let d;
  try { d = JSON.parse(text); } catch (e) {
    const m = String(text).match(/<(?:returnAuthMsg|errMsg)>([^<]{1,80})</);
    throw Error('JSON이 아닌 답' + (m ? ': ' + m[1] : ''));
  }
  const no = d.OpenAPI_ServiceResponse && d.OpenAPI_ServiceResponse.cmmMsgHeader;
  if (no) { const e = Error(no.returnReasonCode + ' ' + no.errMsg + ' ' + no.returnAuthMsg); e.final = /^(12|20|22|30|31|32)$/.test(no.returnReasonCode); throw e; }
  const r = d.response || d, code = r.header && r.header.resultCode;
  if (code !== '00') throw Error('결과코드 ' + code + ' ' + ((r.header && r.header.resultMsg) || ''));
  const b = r.body || {}, it = b.items && b.items.item;
  return { total: Number(b.totalCount) || 0, items: Array.isArray(it) ? it : it ? [it] : [] };
}
// [종목 번호, 이름, 종가]. 번호는 6자리(영문이 섞인 새 번호도 있음)
function toRow(x) {
  const code = String(x.srtnCd || '').trim().replace(/^[AQ](?=[0-9A-Z]{6}$)/, ''), name = String(x.itmsNm || '').trim(), price = Number(String(x.clpr).replace(/,/g, ''));
  return /^[0-9A-Z]{6}$/.test(code) && name && Number.isInteger(price) && price > 0 && price < 1e9 ? [code, name, price] : null;
}

async function ask(set, day, page, size, opt) {
  // 포털은 인증키를 두 가지로 준다. %가 있으면 이미 바꿔 적은 키다
  const q = 'serviceKey=' + (/%[0-9A-F]{2}/i.test(opt.key) ? opt.key : encodeURIComponent(opt.key)) + '&resultType=json&numOfRows=' + size + '&pageNo=' + page + '&basDt=' + day;
  for (let n = 1; ; n++) {
    try {
      const r = await opt.fetch(HOST + set.path + '?' + q, { signal: AbortSignal.timeout(30000) });
      return openAnswer(await r.text());
    } catch (e) {
      if (n >= 3 || e.final) throw Error(set.name + ' ' + day + ': ' + String(e.message).split(opt.key).join('***').split(encodeURIComponent(opt.key)).join('***'));
      await wait(opt.pause * n);
    }
  }
}
// 오늘부터 거슬러 올라가 값이 있는 첫 날의 모든 종목. 주말과 공휴일에는 이렇게 직전 영업일이 된다
async function latest(set, opt) {
  for (let i = 0; i < BACK; i++) {
    const t = opt.now - i * DAY, day = basDt(t);
    if (weekend(t)) continue;
    const total = (await ask(set, day, 1, 1, opt)).total;
    if (!total) continue;
    const rows = new Map(), clash = new Set(); let got = 0;
    for (let page = 1; (page - 1) * PAGE < total; page++) {
      const items = (await ask(set, day, page, PAGE, opt)).items;
      got += items.length;
      items.forEach(x => {
        if (String(x.basDt) !== day) throw Error(set.name + ': 물어본 날(' + day + ')과 다른 날의 값이 섞임');
        const r = toRow(x); if (!r) return;
        if (rows.has(r[0]) && rows.get(r[0])[2] !== r[2]) clash.add(r[0]); else rows.set(r[0], r);
      });
    }
    clash.forEach(c => rows.delete(c)); // 같은 번호에 다른 가격이면 어느 쪽도 쓰지 않는다
    if (got < total || rows.size < (opt.least == null ? set.least : opt.least)) throw Error(set.name + ' ' + day + ': ' + total + '개 가운데 ' + rows.size + '개만 받음');
    return { d: day, rows: [...rows.values()].sort((a, b) => a[0] < b[0] ? -1 : 1) };
  }
  throw Error(set.name + ': ' + BACK + '일 안에 값이 없음');
}
async function build(opt) {
  const o = Object.assign({ fetch: globalThis.fetch, now: Date.now(), pause: 2000 }, opt);
  if (!o.key) throw Error('환경변수 ' + KEY_NAME + '가 비어 있음');
  const sets = [];
  for (const s of SETS) sets.push(await latest(s, o)); // 한 번에 하나씩: 포털에 몰아서 묻지 않는다
  return { v: 1, made: o.now, src: '금융위원회(공공데이터포털)', sets };
}
// 새 파일이 전보다 옛날 값이면 바꾸지 않는다. 다 쓴 뒤에 이름을 바꿔서, 쓰다 만 파일을 앱이 받는 일이 없게 한다
function save(file, data) {
  let old = null;
  try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 처음이거나 망가진 파일 */ }
  if (old && Array.isArray(old.sets) && old.sets.some((s, i) => data.sets[i] && s.d > data.sets[i].d)) throw Error('전에 만든 파일이 더 새로움');
  fs.mkdirSync(require('path').dirname(file), { recursive: true }); // 처음 돌릴 때는 폴더가 없다
  fs.writeFileSync(file + '.tmp', JSON.stringify(data)); fs.renameSync(file + '.tmp', file);
}

module.exports = { KEY_NAME, SETS, build, save, openAnswer, toRow };
if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('만들 파일 이름을 적어 주세요: node make-close.js close.json'); process.exit(1); }
  build({ key: (process.env[KEY_NAME] || '').trim() }).then(d => {
    save(file, d);
    console.log(d.sets.map((s, i) => SETS[i].name + ' ' + s.d + ' ' + s.rows.length + '개').join(' · '));
  }).catch(e => { console.error('만들지 못함(전에 만든 파일은 그대로): ' + e.message); process.exit(1); });
}
