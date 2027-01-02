'use strict';

/**
 * 로컬 자체 점검 스크립트 (외부 패키지 없음)
 *
 *   npm test    (= node test/local-test.js)
 *
 * 하는 일
 *   - 가짜 OpenAI 서버 · 가짜 Gemini 서버 · 가짜 카카오 콜백 수신 서버를 띄운다.
 *   - 진짜 server.js 를 임시 가게 정보 파일로 띄운다.
 *   - /health, 동기 응답, 콜백(useCallback) 응답, LLM 오류 처리, 잘못된 JSON 등을 확인한다.
 *   - Gemini(기본) · OpenAI(대안) · LLM_PROVIDER 선택까지 각각 확인한다.
 *   - 실제 AI 키 없이도 전부 돌아간다.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ORIGINAL_DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'store-info.json'), 'utf8'));

// --- 가짜 OpenAI -----------------------------------------------------------

const mockOpenAI = {
  calls: [],
  fail: false,
};

const openaiServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end('not found');
      return;
    }
    if (mockOpenAI.fail) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock failure' } }));
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 무시
    }
    mockOpenAI.calls.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '네, 크림 떡볶이는 이번 주 수요일부터 일요일까지 매일 11시에 시작합니다.',
            },
          },
        ],
      }),
    );
  });
});

// --- 가짜 Gemini -----------------------------------------------------------

const mockGemini = {
  calls: [],
  fail: false,
};

const GEMINI_TEST_KEY = 'gemini-test-key-not-real';
const GEMINI_ANSWER = '네, 크림 떡볶이는 이번 주 수요일부터 일요일까지 매일 11시에 시작합니다.';

const geminiServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const url = req.url || '';
    if (!/^\/v1beta\/models\/[^/:]+:generateContent$/.test(url)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }));
      return;
    }
    if (req.headers['x-goog-api-key'] !== GEMINI_TEST_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 401, message: 'API key not valid', status: 'UNAUTHENTICATED' } }));
      return;
    }
    if (mockGemini.fail) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: 'mock failure', status: 'INTERNAL' } }));
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 무시
    }
    mockGemini.calls.push({ url, headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: GEMINI_ANSWER }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 1234, candidatesTokenCount: 45, totalTokenCount: 1279 },
      }),
    );
  });
});

// --- 가짜 카카오 콜백 수신기 ------------------------------------------------

const callbackBodies = [];
const callbackWaiters = [];

const callbackServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { parseError: true, raw };
    }
    callbackBodies.push({ url: req.url, body });
    while (callbackWaiters.length) callbackWaiters.shift()(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ taskId: 'test-task', status: 'SUCCESS', message: 'ok', timestamp: Date.now() }));
  });
});

function nextCallback(timeoutMs = 4000) {
  if (callbackBodies.length) {
    const item = callbackBodies.shift();
    return Promise.resolve(item.body);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('콜백이 오지 않았습니다 (timeout)')), timeoutMs);
    callbackWaiters.push((body) => {
      clearTimeout(timer);
      callbackBodies.shift();
      resolve(body);
    });
  });
}

// --- 확인 도구 --------------------------------------------------------------

let passed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

const isTemplate = (body) =>
  body && body.version === '2.0' && body.template && Array.isArray(body.template.outputs) && body.template.outputs.length > 0;

const hasQuickRepliesOk = (body) => {
  const replies = body?.template?.quickReplies;
  if (replies === undefined) return true;
  return Array.isArray(replies) && replies.length <= 10 && replies.every((r) => r.label && r.action);
};

function firstOutputType(body) {
  const output = body?.template?.outputs?.[0];
  if (!output) return 'none';
  return Object.keys(output)[0];
}

// --- 실행 -------------------------------------------------------------------

async function main() {
  await listen(openaiServer, 0);
  await listen(geminiServer, 0);
  await listen(callbackServer, 0);

  const openaiPort = openaiServer.address().port;
  const geminiPort = geminiServer.address().port;
  const callbackPort = callbackServer.address().port;

  // 테스트용 가게 정보: 실제 오픈채팅 URL 을 넣어 카드/버튼 경로까지 확인한다.
  // 행사 내용은 실제 data 파일과 무관하게 고정 fixture 를 써서, 사용자가 매주 행사를
  // 바꿔 넣어도 테스트가 흔들리지 않게 한다.
  const TEST_EVENT = {
    id: 'test-week',
    weekLabel: '12월 1주차',
    title: '테스트 단독 행사',
    dateRange: '12월 2일(수) ~ 12월 7일(일)',
    time: '매일 11:00 ~ 18:00',
    summary: '테스트용 행사 안내 문구입니다.',
    price: '테스트 상품 1개 3,900원',
    perks: ['테스트 혜택 안내'],
    notes: '',
    imageUrl: '',
    isActive: true,
  };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kakao-bot-test-'));
  const tempDataFile = path.join(tempDir, 'store-info.json');
  const testData = JSON.parse(JSON.stringify(ORIGINAL_DATA));
  testData.reservation.openChatUrl = 'https://open.kakao.com/o/testRoomA1';
  testData.events = [TEST_EVENT];
  fs.writeFileSync(tempDataFile, JSON.stringify(testData, null, 2));

  const baseEnv = {
    STORE_INFO_FILE: tempDataFile,
    LLM_TIMEOUT_MS: '3000',
    SYNC_LLM_TIMEOUT_MS: '3000',
    RATE_LIMIT_PER_MIN: '100',
    OPENAI_BASE_URL: `http://127.0.0.1:${openaiPort}/v1`,
    GEMINI_BASE_URL: `http://127.0.0.1:${geminiPort}/v1beta`,
  };

  // 기본 인스턴스 — OpenAI 키만 둔 기존 구성 (OpenAI 테스트 전체가 이 인스턴스를 쓴다)
  const openaiApp = loadServerWith({
    ...baseEnv,
    OPENAI_API_KEY: 'sk-test-key-not-real',
    OPENAI_MODEL: 'gpt-4o-mini',
  });
  const { buildLocalTemplate, buildSystemPrompt } = openaiApp;

  const server = http.createServer(openaiApp.app);
  await listen(server, 0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const extraServers = [];

  const post = (body, { raw = false } = {}) =>
    fetch(`${base}/kakao/skill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw ? body : JSON.stringify(body),
    });

  const postTo = (target, body, { raw = false } = {}) =>
    fetch(`${target}/kakao/skill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw ? body : JSON.stringify(body),
    });

  /** 새 환경변수로 server.js 를 다시 불러와 별도 인스턴스로 띄운다. */
  const startInstance = async (env) => {
    const mod = loadServerWith({ ...baseEnv, ...env });
    const instance = http.createServer(mod.app);
    await listen(instance, 0);
    extraServers.push(instance);
    return { mod, base: `http://127.0.0.1:${instance.address().port}` };
  };

  try {
    // ---------------------------------------------------------------- /health
    section('1. 헬스체크 (GET /health)');
    {
      const res = await fetch(`${base}/health`);
      const body = await res.json();
      check('HTTP 200', res.status === 200, `status=${res.status}`);
      check('status=ok', body.status === 'ok');
      check('LLM 설정 표시', body.llm?.configured === true && body.llm?.model === 'gpt-4o-mini');
      check('LLM 제공자 표시', body.llm?.provider === 'openai', `provider=${body.llm?.provider}`);
      check('활성 행사 수 1개', body.activeEvents === 1, `activeEvents=${body.activeEvents}`);
      check('가게 이름 표시', body.store === testData.store.name, `store=${body.store}`);
    }

    // ------------------------------------------------------------ 동기: 행사
    section('2. 동기 응답 — "이번 주 행사" (LLM 미사용)');
    {
      const before = mockOpenAI.calls.length;
      const res = await post({
        userRequest: {
          utterance: '이번 주 행사',
          user: { id: 'user-sync-event', type: 'botUserKey', properties: { botUserKey: 'user-sync-event' } },
          block: { id: 'b1', name: '폴백 블록' },
          lang: 'ko',
          timezone: 'Asia/Seoul',
        },
      });
      const body = await res.json();
      check('HTTP 200', res.status === 200);
      check('v2.0 template 응답', isTemplate(body));
      check('useCallback 없음(즉시 응답)', body.useCallback === undefined);
      check(
        '카드형 말풍선 포함',
        body.template.outputs.some((output) => ['textCard', 'basicCard', 'listCard'].includes(Object.keys(output)[0])),
        body.template.outputs.map((output) => Object.keys(output)[0]).join(','),
      );
      check('빠른 메뉴 버튼 포함', hasQuickRepliesOk(body) && body.template.quickReplies?.length > 0);
      check('OpenAI 호출 없음', mockOpenAI.calls.length === before, `calls=${mockOpenAI.calls.length - before}`);
      const text = JSON.stringify(body);
      check('행사 날짜 포함', text.includes(TEST_EVENT.dateRange));
      check('행사 가격 포함', text.includes(TEST_EVENT.price));
      check('사전예약 링크 버튼 포함', text.includes('https://open.kakao.com/o/testRoomA1'));
    }

    // ------------------------------------------------------- 동기: 사전예약
    section('3. 동기 응답 — "사전예약" (텍스트 카드 + 링크 버튼)');
    {
      const res = await post({ userRequest: { utterance: '사전예약 할 수 있어요?', user: { id: 'user-sync-reserve' } } });
      const body = await res.json();
      const card = body?.template?.outputs?.find((o) => o.textCard)?.textCard;
      check('HTTP 200 · v2.0', res.status === 200 && isTemplate(body));
      check('textCard 사용', Boolean(card), firstOutputType(body));
      check('webLink 버튼에 오픈채팅 URL', card?.buttons?.some((b) => b.action === 'webLink' && b.webLinkUrl.includes('open.kakao.com')));
      check('예약 절차 안내 포함', JSON.stringify(body).includes('오픈채팅방에 입장'));
    }

    // ------------------------------------------------- 동기: 영업시간 / FAQ
    section('4. 동기 응답 — 영업시간 · FAQ');
    {
      const hours = await (await post({ userRequest: { utterance: '몇 시에 문 열어요?', user: { id: 'u-hours' } } })).json();
      check('영업시간 안내', JSON.stringify(hours).includes(testData.store.hours));
      check('영업시간 응답에 가게 이름', JSON.stringify(hours).includes(testData.store.name));

      const faqItem = (testData.faq || []).find((item) => (item.keywords || []).includes('품절'));
      const faq = await (await post({ userRequest: { utterance: '품절되면 어떻게 되나요?', user: { id: 'u-faq' } } })).json();
      check('FAQ 항목 존재(품절)', Boolean(faqItem) && Boolean(faqItem.a));
      check('FAQ 매칭 응답', Boolean(faqItem) && JSON.stringify(faq).includes(faqItem.a.slice(0, 20)));
      check('FAQ 는 LLM 없이 응답', isTemplate(faq) && firstOutputType(faq) === 'simpleText');
    }

    // ------------------------------------- 콜백 있어도 정해진 질문은 즉시 응답
    section('5. 콜백(callbackUrl)이 있어도 빠른 메뉴는 즉시 응답');
    {
      const res = await post({
        userRequest: { utterance: '위치가 어디예요?', user: { id: 'u-cb-local' }, callbackUrl: `http://127.0.0.1:${callbackPort}/cb` },
      });
      const body = await res.json();
      check('useCallback 없이 바로 응답', body.useCallback === undefined && isTemplate(body));
      check('주소 포함', JSON.stringify(body).includes(testData.store.address));
    }

    // ------------------------------------------------- 자유 질문 + 콜백 흐름
    section('6. 자유 질문 + 콜백 — 즉시 useCallback, 이후 callbackUrl 로 최종 답변');
    {
      const before = mockOpenAI.calls.length;
      const res = await post({
        userRequest: {
          utterance: '요즘 인기 있는 메뉴가 뭐예요?',
          user: { id: 'u-cb-llm' },
          callbackUrl: `http://127.0.0.1:${callbackPort}/callback/abc123`,
        },
      });
      const body = await res.json();
      check('즉시 응답이 useCallback:true', body.version === '2.0' && body.useCallback === true);
      check('대기 문구를 data.text 로 전달', typeof body.data?.text === 'string' && body.data.text.length > 0);
      check('즉시 응답에는 template 없음', body.template === undefined);

      const callback = await nextCallback();
      check('콜백 도착', Boolean(callback) && !callback.parseError);
      check('콜백도 v2.0 template 규격', isTemplate(callback));
      check('콜백 first output = simpleText', firstOutputType(callback) === 'simpleText', firstOutputType(callback));
      check('콜백에 LLM 답변 포함', JSON.stringify(callback).includes('크림 떡볶이'));
      check('콜백에 빠른 메뉴 포함', hasQuickRepliesOk(callback) && callback.template.quickReplies?.length > 0);
      check('OpenAI 1회 호출', mockOpenAI.calls.length === before + 1);
      check('모델명 전달', mockOpenAI.calls.at(-1)?.model === 'gpt-4o-mini');
      check('시스템 프롬프트에 가게 정보 포함', JSON.stringify(mockOpenAI.calls.at(-1)?.messages?.[0]).includes(testData.store.name));
    }

    // ------------------------------------- 같은 손님의 대화 기억이 다음 요청에
    section('7. 대화 기억 — 같은 손님의 이전 질문이 다음 요청에 포함');
    {
      const lastCall = mockOpenAI.calls.at(-1);
      const res = await post({ userRequest: { utterance: '그럼 양이 많아요?', user: { id: 'u-cb-llm' }, callbackUrl: `http://127.0.0.1:${callbackPort}/cb` } });
      const body = await res.json();
      check('useCallback 응답', body.useCallback === true);
      const callback = await nextCallback();
      check('콜백 정상', isTemplate(callback));
      const messages = mockOpenAI.calls.at(-1)?.messages || [];
      check('이전 질문이 대화에 남아 있음', JSON.stringify(messages).includes('요즘 인기 있는 메뉴'));
      check('이전 답변도 기억', JSON.stringify(messages).includes('11시에 시작'));
      check('이번 질문이 마지막 메시지', messages.at(-1)?.content === '그럼 양이 많아요?');
      check('첫 호출보다 메시지가 많음', messages.length > (lastCall?.messages?.length || 0));
    }

    // ------------------------------------------- 콜백 없는 자유 질문(동기 LLM)
    section('8. 콜백 없는 자유 질문 — 5초 안에 동기 응답');
    {
      const res = await post({ userRequest: { utterance: '매운 게 싫은데 괜찮은 메뉴 있을까요?', user: { id: 'u-sync-llm' } } });
      const body = await res.json();
      check('HTTP 200 · v2.0', res.status === 200 && isTemplate(body));
      check('simpleText 답변', firstOutputType(body) === 'simpleText');
      check('LLM 답변 포함', JSON.stringify(body).includes('크림 떡볶이'));
    }

    // ------------------------------------------------------ LLM 실패 시 콜백
    section('9. AI 오류 시 — 콜백으로 안내문 전송');
    {
      mockOpenAI.fail = true;
      const res = await post({
        userRequest: { utterance: '오늘 재고 있나요?', user: { id: 'u-llm-fail' }, callbackUrl: `http://127.0.0.1:${callbackPort}/cb` },
      });
      const body = await res.json();
      check('즉시 useCallback 응답', body.useCallback === true);
      const callback = await nextCallback();
      check('오류 안내 콜백 도착', isTemplate(callback));
      check('안내문 + 매장 전화번호', JSON.stringify(callback).includes(testData.store.phone));
      mockOpenAI.fail = false;
    }

    // ------------------------------------------------ 잘못된 JSON / 없는 경로
    section('10. 예외 처리');
    {
      const bad = await post('{ this is not json', { raw: true });
      const badBody = await bad.json();
      check('잘못된 JSON → 400 + v2.0 형식', bad.status === 400 && badBody.version === '2.0');

      const notFound = await fetch(`${base}/nope`);
      check('없는 경로 → 404', notFound.status === 404);
    }

    // -------------------------------- JSON 문법 오류가 나도 마지막 정상 정보로 응답
    section('11. store-info.json 문법 오류 복원력');
    {
      fs.writeFileSync(tempDataFile, '{ "store": { "name": '); // 일부러 깨뜨림
      await new Promise((resolve) => setTimeout(resolve, 20)); // mtime 갱신 여유
      const res = await post({ userRequest: { utterance: '영업시간', user: { id: 'u-broken-data' } } });
      const body = await res.json();
      check('깨진 JSON 이어도 200 응답', res.status === 200 && isTemplate(body));
      check('직전 정상 정보 사용', JSON.stringify(body).includes(testData.store.hours));
      fs.writeFileSync(tempDataFile, JSON.stringify(testData, null, 2)); // 복구
    }

    // --------------------------------------- 예시 URL 이 남아 있으면 안내문으로
    section('12. 예시 URL(REPLACE_) 동작 — 예약 링크 미설정 안내');
    {
      const exampleData = JSON.parse(JSON.stringify(ORIGINAL_DATA));
      exampleData.reservation.openChatUrl = 'https://open.kakao.com/o/REPLACE_WITH_YOUR_OPENCHAT_URL';
      const template = buildLocalTemplate(exampleData, '사전예약');
      const text = JSON.stringify(template);
      check('예시 URL(REPLACE_)은 링크로 쓰지 않음', !text.includes('REPLACE_WITH_YOUR_OPENCHAT_URL'));
      check('링크 미설정 안내 문구', text.includes('사전예약 링크가 열려 있지 않아요'));

      const real = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '사전예약'));
      check(
        '실제 data 파일의 오픈채팅 URL 이 버튼으로 나감',
        real.includes(ORIGINAL_DATA.reservation.openChatUrl) && !real.includes('링크가 열려 있지 않아요'),
      );
    }

    // ------------------------------------------- 실제 data 파일의 점포 정보 점검
    section('13. data/store-info.json 실제 점포 정보 점검');
    {
      const store = ORIGINAL_DATA.store || {};
      check('점포명 반영', store.name === 'GS더프레시 잠실파크리오점', `name=${store.name}`);
      check('사전예약 오픈채팅 URL 반영', ORIGINAL_DATA.reservation?.openChatUrl === 'https://open.kakao.com/o/gNIVL5lh');
      check('주소 채워짐', Boolean(store.address) && store.address.includes('올림픽로35길 10'), `address=${store.address}`);
      check('영업시간 채워짐', Boolean(store.hours), `hours=${store.hours}`);
      check('영업시간 10:00 ~ 22:00 반영', store.hours === '매일 10:00 ~ 22:00', `hours=${store.hours}`);
      check('대표 전화번호 채워짐', /^0\d{1,2}-\d{3,4}-\d{4}$/.test(String(store.phone || '')), `phone=${store.phone}`);
      check('지도 링크 https', /^https:\/\//.test(String(store.mapUrl || '')), `mapUrl=${store.mapUrl}`);
      check(
        '예시 점포명(행복김밥) 잔여 없음',
        !JSON.stringify(ORIGINAL_DATA).includes('행복김밥'),
      );
      check(
        '이번 주 행사 항목 1건',
        Array.isArray(ORIGINAL_DATA.events) && ORIGINAL_DATA.events.length === 1,
        `events=${(ORIGINAL_DATA.events || []).length}`,
      );
      check(
        '행사 항목에 채울 자리(dateRange·price) 존재',
        ORIGINAL_DATA.events?.[0] && 'dateRange' in ORIGINAL_DATA.events[0] && 'price' in ORIGINAL_DATA.events[0],
      );
    }

    // ------------------------- 실제 data: 잠실파크리오점 단독행사 (12/30~1/5 전단 9품목 + 장바구니 증정)
    section('14. 실제 행사 데이터 — 잠실파크리오점 단독행사 2026.12.30~2027.01.05 9품목 + 장바구니 증정');
    {
      const event = (ORIGINAL_DATA.events || [])[0] || {};
      const items = Array.isArray(event.items) ? event.items : [];

      check('행사 id 2026-12-30-jamsil-parkrio', event.id === '2026-12-30-jamsil-parkrio', `id=${event.id}`);
      check('행사 제목', event.title === '잠실파크리오점 단독행사', `title=${event.title}`);
      check('행사 기간 2026.12.30 ~ 2027.01.05', event.dateRange === '2026.12.30 ~ 2027.01.05', `dateRange=${event.dateRange}`);
      check('요일 표기 없이 기간만', !/[월화수목금토일]/.test(event.dateRange || ''), `dateRange=${event.dateRange}`);
      check('전단 품목 9개', items.length === 9, `items=${items.length}`);
      check('전단 품목 이름 중복 없음', new Set(items.map((item) => item.name)).size === items.length);
      check(
        '카테고리별 4·4·1개 (과일·축산·수산)',
        ['과일', '축산', '수산'].map((category) => items.filter((item) => item.category === category).length).join(',') === '4,4,1',
        items.map((item) => item.category).join(','),
      );
      check(
        '행사 요약에 9개 품목·장바구니 증정·조기품절 안내',
        /9개/.test(event.summary || '') && /장바구니 증정/.test(event.summary || '') && /조기품절/.test(event.summary || ''),
        `summary=${event.summary}`,
      );
      check('GSPay/팝카드 결제 조건', /GSPay\/팝카드/.test(event.payment?.card || ''), `card=${event.payment?.card}`);
      check(
        '딸기 결제 조건 — 삼성/신한/농협/롯데/팝/GS Pay 결제 시 (bc카드 제외)',
        /삼성\/신한\/농협\/롯데\/팝\/GS Pay 결제 시/.test(event.payment?.card || '') &&
          /bc카드 제외/.test(event.payment?.card || '') &&
          (event.perks || []).some((perk) => /삼성\/신한\/농협\/롯데\/팝\/GS Pay 결제 시/.test(perk) && /bc카드 제외/.test(perk)),
        `card=${event.payment?.card}`,
      );
      check('GS ALL 멤버십 적립 조건', /GS ALL 멤버십/.test(event.payment?.membership || ''), `membership=${event.payment?.membership}`);
      check(
        '유의사항 조기품절·장바구니 증정',
        /조기 ?품절/.test(event.notes || '') && /장바구니 증정/.test(event.notes || ''),
        `notes=${event.notes}`,
      );
      check(
        'perks에 장바구니 증정(1/1~1/3·3만원) 안내',
        Array.isArray(event.perks) &&
          event.perks.some((perk) => /장바구니 증정/.test(perk) && /3만원/.test(perk)) &&
          event.perks.some((perk) => /(01\.01|1\/1)/.test(perk) && /(01\.03|1\/3)/.test(perk)),
        JSON.stringify(event.perks),
      );
      check(
        'extraPromo — GS Pay. 3만원 이상 장바구니 증정 · 2027.01.01~01.03',
        event.extraPromo?.title === 'GS Pay.로 3만원 이상 결제 시 장바구니 증정' &&
          /2027\.01\.01/.test(event.extraPromo?.period || '') &&
          /01\.03/.test(event.extraPromo?.period || ''),
        JSON.stringify(event.extraPromo?.period),
      );
      check(
        'extraPromo 유의사항 — GS ALL 회원·1일 1인 1회·양곡/종량제봉투/담배/사전예약 제외·오프라인',
        ['GS ALL 멤버십 회원', '일 1인 1회', '양곡', '종량제봉투', '담배', '사전예약 제외', '오프라인'].every((word) =>
          JSON.stringify(event.extraPromo || {}).includes(word),
        ),
        JSON.stringify(event.extraPromo?.notice),
      );
      check(
        '지난 12/23~12/29 품목 잔여 없음 (이번 주 행사 데이터 기준)',
        !/강원도감자|청송사과|척아이롤|부채살|손질오징어|이력제 생굴|보랏빛블루베리/.test(JSON.stringify(ORIGINAL_DATA.events)),
      );

      const incomplete = items.filter(
        (item) => !item.category || !item.name || !item.spec || !item.originalPrice || !item.salePrice || !item.condition,
      );
      check('품목마다 이름·규격·정가·행사가·결제조건', incomplete.length === 0, incomplete.map((item) => item.name).join(','));
      check(
        '품목마다 검색용 별칭(aliases) 2개 이상',
        items.every((item) => Array.isArray(item.aliases) && item.aliases.length >= 2),
        items.filter((item) => !Array.isArray(item.aliases) || item.aliases.length < 2).map((item) => item.name).join(','),
      );

      // 전단에 적힌 값 그대로인지 (이름|규격|정가|행사가|결제조건|추가 표기|적용 기간)
      const priceTable = items
        .map(
          (item) =>
            `${item.name}|${item.spec}|${item.originalPrice}|${item.salePrice}|${item.condition}|${item.note || ''}|${item.period || ''}`,
        )
        .join('\n');
      const expectedTable = [
        '국산 안동사과|2kg/봉|11,900원|8,900원|GSPay/팝카드 결제 시||',
        '농가돕기 큰사과|8개|15,760원|9,900원|GSPay/팝카드 결제 시||',
        '제주감귤|3kg/박스|12,900원|11,800원|행사 특가||',
        '국산 신선특별시) 특별한 딸기|500g/팩|12,900원|10,900원|삼성/신한/농협/롯데/팝/GS Pay 결제 시 (bc카드 제외)||',
        '한돈 삼겹살 구이용|500g|15,400원|11,000원|GSPay/팝카드 결제 시||',
        '한돈 오겹살 구이용|500g|15,400원|11,000원|GSPay/팝카드 결제 시||',
        '한돈 목심 구이용|500g|15,400원|11,000원|GSPay/팝카드 결제 시||',
        '우월한우 국거리 1++등급|250g|14,200원|9,900원|GS ALL 멤버십 적립 시||',
        '노르웨이 생연어 필렛|200g|11,900원|7,900원|GS ALL 멤버십 적립 시||',
      ].join('\n');
      check('전단 9품목 규격·가격·결제조건 일치', priceTable === expectedTable, priceTable);

      // "이번 주 행사" 응답 — 카드(400자) + 품목 전체 말풍선(950자)
      const template = buildLocalTemplate(ORIGINAL_DATA, '이번 주 행사');
      const card =
        template.outputs.find((output) => output.textCard)?.textCard ||
        template.outputs.find((output) => output.basicCard)?.basicCard;
      const description = card?.description || '';
      check('이번 주 행사 카드 존재', Boolean(card));
      check('카드 제목 규격(50자)', (card?.title || '').length <= 50, `len=${(card?.title || '').length}`);
      check('카드 설명 400자 이내', description.length <= 400, `len=${description.length}`);
      check('카드 설명 잘리지 않음', !description.includes('…'));
      check('카드에 행사 기간', description.includes('2026.12.30 ~ 2027.01.05'));
      check('카드에 장바구니 증정 안내', description.includes('장바구니 증정'), description);
      check('카드에 최대 할인 안내', description.includes('5,860원'));

      const listText =
        template.outputs
          .filter((output) => output.simpleText)
          .map((output) => output.simpleText.text)
          .find((text) => text.includes('품목 9개')) || '';
      check('품목 전체 말풍선 포함', listText.includes('품목 9개'), `outputs=${template.outputs.length}`);
      check('품목 말풍선 950자 이내', listText.length <= 950, `len=${listText.length}`);
      check(
        '9개 품목 이름 모두 포함',
        items.every((item) => listText.includes(item.name)),
        items.filter((item) => !listText.includes(item.name)).map((item) => item.name).join(','),
      );
      check(
        '9개 행사가 모두 포함',
        items.every((item) => listText.includes(item.salePrice)),
        items.filter((item) => !listText.includes(item.salePrice)).map((item) => item.name).join(','),
      );
      check('품목 말풍선에 결제 조건', listText.includes('GSPay/팝카드 결제 시') && listText.includes('GS ALL 멤버십 적립 시'));
      check(
        '품목 말풍선에 딸기 결제 조건(bc카드 제외)',
        listText.includes('삼성/신한/농협/롯데/팝/GS Pay 결제 시 (bc카드 제외)'),
      );
      check('품목 말풍선에 장바구니 증정 안내', listText.includes('장바구니 증정') && listText.includes('3만원'));
      check('품목 말풍선 잘리지 않음', !listText.includes('…'));

      // 품목을 콕 집은 질문 — 정가·행사가·결제 조건·기간
      const apple = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '안동사과 얼마야?'));
      check('"안동사과" → 11,900원 → 8,900원', apple.includes('11,900원') && apple.includes('8,900원'));
      check('"안동사과" → GSPay/팝카드 결제 조건', apple.includes('GSPay/팝카드 결제 시'));
      check('"안동사과" → 행사 기간 2026.12.30 ~ 2027.01.05', apple.includes('2026.12.30 ~ 2027.01.05'));

      const bigApple = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '큰사과 얼마야?'));
      check(
        '"큰사과" → 농가돕기 큰사과 15,760원 → 9,900원',
        bigApple.includes('농가돕기 큰사과') && bigApple.includes('15,760원') && bigApple.includes('9,900원'),
      );

      const tangerine = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '감귤 얼마야?'));
      check(
        '"감귤" → 제주감귤 12,900원 → 11,800원 · 행사 특가',
        tangerine.includes('제주감귤') && tangerine.includes('12,900원') && tangerine.includes('11,800원') && tangerine.includes('행사 특가'),
      );

      const berry = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '딸기 얼마야?'));
      check('"딸기" → 12,900원 → 10,900원', berry.includes('12,900원') && berry.includes('10,900원'));
      check(
        '"딸기" → 삼성/신한/농협/롯데/팝/GS Pay 결제 시 (bc카드 제외)',
        berry.includes('삼성/신한/농협/롯데/팝/GS Pay 결제 시 (bc카드 제외)'),
      );
      check('"딸기" → 옛 GSPay/팝카드 결제 조건 표기 없음', !berry.includes('GSPay/팝카드 결제 시'));
      check('"딸기" → 지난 전단 가격(16,900원) 표기 없음', !berry.includes('16,900원'));

      const porkBelly = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '삼겹살 얼마야?'));
      check(
        '"삼겹살" → 한돈 삼겹살 구이용 15,400원 → 11,000원',
        porkBelly.includes('한돈 삼겹살 구이용') && porkBelly.includes('15,400원') && porkBelly.includes('11,000원'),
      );

      const porkOverbelly = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '오겹살 얼마야?'));
      check(
        '"오겹살" → 한돈 오겹살 구이용 15,400원 → 11,000원',
        porkOverbelly.includes('한돈 오겹살 구이용') && porkOverbelly.includes('15,400원') && porkOverbelly.includes('11,000원'),
      );

      const porkNeck = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '목심 얼마야?'));
      check(
        '"목심" → 한돈 목심 구이용 15,400원 → 11,000원',
        porkNeck.includes('한돈 목심 구이용') && porkNeck.includes('15,400원') && porkNeck.includes('11,000원'),
      );

      const hanwoo = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '국거리 얼마야?'));
      check(
        '"국거리" → 우월한우 국거리 1++등급 14,200원 → 9,900원 · GS ALL 멤버십',
        hanwoo.includes('우월한우 국거리 1++등급') &&
          hanwoo.includes('14,200원') &&
          hanwoo.includes('9,900원') &&
          hanwoo.includes('GS ALL 멤버십 적립 시'),
      );

      const salmon = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '연어 얼마예요?'));
      check(
        '"연어" → 노르웨이 생연어 필렛 11,900원 → 7,900원 · GS ALL 멤버십',
        salmon.includes('노르웨이 생연어 필렛') &&
          salmon.includes('11,900원') &&
          salmon.includes('7,900원') &&
          salmon.includes('GS ALL 멤버십 적립 시'),
      );

      const itemList = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '행사 품목'));
      check('"행사 품목" → 전체 목록', itemList.includes('품목 9개') && itemList.includes('생연어 필렛'));

      // 장바구니 증정 — FAQ 로 즉시 안내 (LLM 없이)
      const bag = buildLocalTemplate(ORIGINAL_DATA, '장바구니 증정');
      const bagText = bag?.outputs?.[0]?.simpleText?.text || '';
      check('"장바구니 증정" → FAQ 즉시 응답(simpleText)', bagText.length > 0 && bagText.includes('장바구니'));
      check(
        '"장바구니 증정" → 1월 1일~3일 · 3만원 · GS Pay',
        bagText.includes('1월 1일') && bagText.includes('1월 3일') && bagText.includes('3만원') && bagText.includes('GS Pay'),
      );
      check(
        '"장바구니 증정" → GS ALL 회원·일 1인 1회·제외 품목',
        bagText.includes('GS ALL 멤버십') && bagText.includes('일 1인 1회') && bagText.includes('양곡') && bagText.includes('사전예약'),
      );

      // AI 프롬프트 — 품목 전체의 가격·결제 조건이 근거로 들어가는지
      const prompt = buildSystemPrompt(ORIGINAL_DATA);
      check(
        'AI 프롬프트에 9개 행사가',
        items.every((item) => prompt.includes(item.salePrice)),
        items.filter((item) => !prompt.includes(item.salePrice)).map((item) => item.name).join(','),
      );
      check(
        'AI 프롬프트에 품목별 결제 조건',
        items.every((item) => prompt.includes(item.condition)),
        items.filter((item) => !prompt.includes(item.condition)).map((item) => item.name).join(','),
      );
      check('AI 프롬프트에 12/30~1/5 행사 기간', prompt.includes('2026.12.30 ~ 2027.01.05'));
      check('AI 프롬프트에 장바구니 증정 안내', prompt.includes('장바구니 증정') && prompt.includes('3만원'));
    }

    // ------------------------- 실제 data: 사전예약 — 토요 사전예약 6종(1/9 수령) + 화요 사전예약 6종(1/5 수령, additional)
    section('15. 실제 사전예약 데이터 — 토요 사전예약 6종 (1/9 토 수령) + 화요 사전예약 6종 (1/5 화 수령)');
    {
      const reservation = ORIGINAL_DATA.reservation || {};
      const products = Array.isArray(reservation.products) ? reservation.products : [];
      const previousList = Array.isArray(reservation.previous)
        ? reservation.previous
        : reservation.previous
          ? [reservation.previous]
          : [];

      check('사전예약 id·제목 — 토요 사전예약 6종 (1/9 토 수령)', reservation.id === 'saturday-2027-01-09' && reservation.title === '토요 사전예약 6종 (1/9 토 수령)', `${reservation.id} / ${reservation.title}`);
      check('사전예약 짧은 제목 — 토요 사전예약', reservation.shortTitle === '토요 사전예약', `shortTitle=${reservation.shortTitle}`);
      check('사전예약 상품 6종', products.length === 6, `products=${products.length}`);
      check(
        '접수 마감 ~ 2027.01.06(수) 15시까지',
        reservation.orderPeriod === '~ 2027.01.06(수) 15시까지',
        `period=${reservation.orderPeriod}`,
      );
      check('수령일 2027.01.09(토)', reservation.pickupDate === '2027.01.09(토)', `pickup=${reservation.pickupDate}`);
      check('오픈채팅 URL 유지', reservation.openChatUrl === 'https://open.kakao.com/o/gNIVL5lh', `url=${reservation.openChatUrl}`);
      check('오픈채팅방 버튼 이름 유지', reservation.buttonLabel === '오픈채팅방 입장', `label=${reservation.buttonLabel}`);
      check('참여코드 0507 반영', JSON.stringify(reservation).includes('0507'));
      check(
        '조건 — 오픈채팅방을 통해서만 참여 가능 · 참여코드 0507 · 일부 품목 GS ALL 멤버십 적립 시 · 상록수쌀 할인적용카드 결제 시',
        /오픈채팅방을 통해서만 참여 가능/.test(reservation.condition || '') &&
          /참여코드 0507/.test(reservation.condition || '') &&
          /일부 품목 GS ALL 멤버십 적립 시/.test(reservation.condition || '') &&
          /상록수쌀 할인적용카드\(삼성\/신한\/농협\/롯데\/국민\/팝\/GS Pay\) 결제 시/.test(reservation.condition || ''),
        `condition=${reservation.condition}`,
      );
      check(
        '안내문 — 1/9(토) 수령 · 토요 특별전 · 오픈채팅방 전용(0507)',
        reservation.description ===
          '1/9(토) 수령! 오픈채팅방 회원님만을 위한 토요 특별전 · 오픈채팅방을 통해서만 참여 가능(참여코드 0507)',
        `description=${reservation.description}`,
      );
      check(
        '오픈채팅방을 통해서만 참여 가능 안내',
        /오픈채팅방을 통해서만/.test(reservation.description || '') &&
          (Array.isArray(reservation.notice) ? reservation.notice : []).some((line) => /오픈채팅방을 통해서만/.test(line)),
      );
      const additional = Array.isArray(reservation.additional) ? reservation.additional : [];
      const tuesday = additional[0] || {};
      const tuesdayProducts = Array.isArray(tuesday.products) ? tuesday.products : [];
      check('진행 중인 추가 사전예약 1건(화요 사전예약 6종)', additional.length === 1, `additional=${additional.length}`);
      check(
        '화요 사전예약 id·제목 — 화요 사전예약 6종 (1/5 화 수령)',
        tuesday.id === 'tuesday-2027-01-05' &&
          tuesday.title === '화요 사전예약 6종 (1/5 화 수령)' &&
          tuesday.shortTitle === '화요 사전예약',
        `${tuesday.id} / ${tuesday.title} / ${tuesday.shortTitle}`,
      );
      check(
        '화요 사전예약 접수 2026.12.29(화) ~ 2027.01.03(일) · 수령 2027.01.05(화)',
        tuesday.orderPeriod === '2026.12.29(화) ~ 2027.01.03(일)' && tuesday.pickupDate === '2027.01.05(화)',
        `${tuesday.orderPeriod} / ${tuesday.pickupDate}`,
      );
      check(
        '화요 사전예약 조건 — 오픈채팅방 전용 · 참여코드 0507 · 별도 멤버십 조건 없음',
        /오픈채팅방을 통해서만 참여 가능/.test(tuesday.condition || '') &&
          /참여코드 0507/.test(tuesday.condition || '') &&
          !/멤버십/.test(tuesday.condition || ''),
        `condition=${tuesday.condition}`,
      );
      check(
        '화요 사전예약 오픈채팅방을 통해서만 참여 가능 안내',
        /오픈채팅방을 통해서만/.test(tuesday.description || '') &&
          (Array.isArray(tuesday.notice) ? tuesday.notice : []).some((line) => /오픈채팅방을 통해서만/.test(line)),
      );
      check('화요 사전예약 상품 6종', tuesdayProducts.length === 6, `products=${tuesdayProducts.length}`);
      const tuesdayPriceTable = tuesdayProducts.map((product) => `${product.category}|${product.name}|${product.price}`).join('\n');
      const expectedTuesdayActiveTable = [
        '수산|유동 자연산 골뱅이 300g (1캔)|7,980원',
        '냉동|UNO 후랑크 핫도그 375g (2개 구성)|9,000원',
        '생활용품|퍼실 딥클린 겸용 2.5L (1개)|12,900원',
        '가공식품|농심) 알쿠니아 황도 200g×3입 (3묶음 / 총 9캔)|9,900원',
        '가공식품|자몽청 (950g/병) (1병)|7,900원',
        '냉동|미국) 냉동블루베리 (900g/봉) (1봉)|11,800원',
      ].join('\n');
      check('화요 전단 6종 이름·가격·순서 일치', tuesdayPriceTable === expectedTuesdayActiveTable, tuesdayPriceTable);
      check(
        '화요 6종 모두 조건 표기 없는 사전예약가(멤버십 조건 없음)',
        tuesdayProducts.every((product) => /^[0-9,]+원$/.test(product.price || '') && !/멤버십/.test(product.price || '')),
        tuesdayProducts.map((product) => product.price).join(','),
      );
      check(
        '화요 상품마다 검색용 별칭(aliases) 2개 이상',
        tuesdayProducts.every((product) => Array.isArray(product.aliases) && product.aliases.length >= 2),
        tuesdayProducts.filter((product) => !Array.isArray(product.aliases) || product.aliases.length < 2).map((product) => product.name).join(','),
      );
      check(
        '상품마다 이름·가격',
        products.every((product) => product.name && /원/.test(product.price || '')),
        products.filter((product) => !product.name || !/원/.test(product.price || '')).map((product) => product.name).join(','),
      );
      const priceTable = products.map((product) => `${product.category}|${product.name}|${product.price}`).join('\n');
      const expectedTable = [
        '축산|한상가득 족발 세트 (족발 250g)|9,900원',
        '축산|한상가득 편육 세트 (편육 250g)|9,900원',
        '축산|우월한우) 차돌박이 구이/샤브용 (300g)|15,920원 (GS ALL 멤버십 적립 시)',
        '축산|자유방목) 호주 청정우 부채살 스테이크 (200g)|5,900원 (GS ALL 멤버십 적립 시)',
        '축산|자유방목) 척아이롤 스테이크 (200g)|5,900원 (GS ALL 멤버십 적립 시)',
        '양곡|상록수쌀 (20kg)|53,800원 (할인적용카드 결제 시)',
      ].join('\n');
      check('전단 6종 이름·가격·순서 일치', priceTable === expectedTable, priceTable);
      check(
        '앞 2종은 조건 표기 없는 9,900원, 3~5번은 GS ALL 멤버십 적립 시 가격, 상록수쌀은 할인적용카드 결제 시 53,800원',
        products.slice(0, 2).every((product) => product.price === '9,900원') &&
          products.slice(2, 5).every((product) => /GS ALL 멤버십 적립 시/.test(product.price || '')) &&
          products[5].price === '53,800원 (할인적용카드 결제 시)',
      );
      check(
        '상품마다 검색용 별칭(aliases) 2개 이상',
        products.every((product) => Array.isArray(product.aliases) && product.aliases.length >= 2),
        products.filter((product) => !Array.isArray(product.aliases) || product.aliases.length < 2).map((product) => product.name).join(','),
      );

      const template = buildLocalTemplate(ORIGINAL_DATA, '사전예약');
      const cards = template.outputs.filter((output) => output.textCard).map((output) => output.textCard);
      const card = cards[0];
      const description = card?.description || '';
      const tueCard = cards[1];
      const tueDescription = tueCard?.description || '';
      check('사전예약 카드 존재', Boolean(card) && Boolean(tueCard));
      check(
        '사전예약 응답은 카드 2장(토요·화요) + 안내 1개(3 outputs)',
        template.outputs.length === 3 && cards.length === 2,
        `outputs=${template.outputs.length} cards=${cards.length}`,
      );
      check(
        '사전예약 카드 순서 — 토요 사전예약 → 화요 사전예약',
        /토요 사전예약 6종/.test(card?.title || '') && /화요 사전예약 6종/.test(tueCard?.title || ''),
        cards.map((c) => c.title).join(' / '),
      );
      check('사전예약 카드 제목 50자 이내', (card?.title || '').length <= 50 && (tueCard?.title || '').length <= 50);
      check(
        '사전예약 카드 설명 400자 이내',
        description.length <= 400 && tueDescription.length <= 400,
        `len=${description.length}/${tueDescription.length}`,
      );
      check('사전예약 카드 잘리지 않음', !description.includes('…') && !tueDescription.includes('…'));
      check(
        '카드에 접수·수령 일정',
        description.includes('~ 2027.01.06(수) 15시까지') && description.includes('2027.01.09(토)'),
      );
      check(
        '카드에 6종 상품명',
        products.every((product) => description.includes(product.name)),
        products.filter((product) => !description.includes(product.name)).map((product) => product.name).join(','),
      );
      check(
        '카드에 6종 가격',
        ['9,900원', '15,920원', '5,900원', '53,800원'].every((price) => description.includes(price)) &&
          (description.match(/GS ALL 멤버십 적립 시/g) || []).length >= 3,
      );
      check('카드에 상록수쌀 할인적용카드 조건 표기', description.includes('상록수쌀 (20kg) 53,800원 (할인적용카드 결제 시)'));
      check('카드에 참여코드 0507·오픈채팅방 전용', description.includes('0507') && /오픈채팅방을 통해서만/.test(description));
      check(
        '카드에 지난 회차 상품 없음',
        !description.includes('하남오징어') &&
          !description.includes('소불고기') &&
          !description.includes('우월한우 등심') &&
          !description.includes('훈제오리') &&
          !description.includes('샤인머스켓') &&
          !description.includes('한라봉'),
      );
      check(
        '화요 카드에 접수·수령 일정',
        tueDescription.includes('2026.12.29(화) ~ 2027.01.03(일)') && tueDescription.includes('2027.01.05(화)'),
      );
      check(
        '화요 카드에 6종 상품명',
        tuesdayProducts.every((product) => tueDescription.includes(product.name)),
        tuesdayProducts.filter((product) => !tueDescription.includes(product.name)).map((product) => product.name).join(','),
      );
      check(
        '화요 카드에 6종 가격',
        ['7,980원', '9,000원', '12,900원', '9,900원', '7,900원', '11,800원'].every((price) => tueDescription.includes(price)),
      );
      check('화요 카드에 참여코드 0507·오픈채팅방 전용', tueDescription.includes('0507') && /오픈채팅방을 통해서만/.test(tueDescription));
      check('화요 카드에 멤버십 조건 표기 없음', !/멤버십/.test(tueDescription));
      check(
        '오픈채팅방 링크 버튼',
        card?.buttons?.some((button) => button.action === 'webLink' && button.webLinkUrl === reservation.openChatUrl) &&
          tueCard?.buttons?.some((button) => button.action === 'webLink' && button.webLinkUrl === reservation.openChatUrl),
      );

      const guideText = template.outputs.find((output) => output.simpleText)?.simpleText?.text || '';
      check(
        '예약 방법·유의사항 말풍선(토요)',
        guideText.includes('[토요 사전예약] 예약 방법') && guideText.includes('오픈채팅방에 입장') && guideText.includes('접수 마감 2027.01.06(수) 15시까지'),
      );
      check(
        '말풍선에 상록수쌀 할인적용카드 목록 안내',
        guideText.includes('상록수쌀은 할인적용카드(삼성/신한/농협/롯데/국민/팝/GS Pay) 결제 시 53,800원입니다.'),
      );
      check(
        '예약 방법·유의사항 말풍선(화요)',
        guideText.includes('[화요 사전예약] 예약 방법') && guideText.includes('2026.12.29(화)~2027.01.03(일)') && guideText.includes('2027.01.05(화)'),
      );
      check('말풍선에 참여코드 0507', guideText.includes('0507'));
      check('말풍선 잘리지 않음 · 950자 이내', guideText.length <= 950 && !guideText.includes('…'), `len=${guideText.length}`);

      const prompt = buildSystemPrompt(ORIGINAL_DATA);
      check(
        'AI 프롬프트에 6종 상품',
        products.every((product) => prompt.includes(product.name)),
        products.filter((product) => !prompt.includes(product.name)).map((product) => product.name).join(','),
      );
      check(
        'AI 프롬프트에 접수·수령 일정',
        prompt.includes(reservation.orderPeriod) && prompt.includes(reservation.pickupDate),
      );
      check('AI 프롬프트에 참여 조건', prompt.includes(reservation.condition));
      check('AI 프롬프트에 참여코드 0507', prompt.includes('0507'));
      check(
        'AI 프롬프트에 화요 사전예약 6종 포함',
        tuesdayProducts.every((product) => prompt.includes(product.name)) &&
          prompt.includes(tuesday.orderPeriod) &&
          prompt.includes(tuesday.pickupDate),
        tuesdayProducts.filter((product) => !prompt.includes(product.name)).map((product) => product.name).join(','),
      );
      check(
        'AI 프롬프트에 지난 회차 사전예약 상품 미포함',
        !prompt.includes('하남오징어') &&
          !prompt.includes('보리먹인 냉장목살') &&
          !prompt.includes('훈제오리') &&
          !prompt.includes('샤인머스켓') &&
          !prompt.includes('우월한우 등심') &&
          !prompt.includes('우월한우 불고기'),
      );

      // 상품 이름을 콕 집은 질문 — 사전예약가·조건·일정을 정확히 안내한다
      const productCases = [
        ['족발 얼마야?', '한상가득 족발 세트 (족발 250g)', '9,900원'],
        ['편육 얼마야?', '한상가득 편육 세트 (편육 250g)', '9,900원'],
        ['차돌박이 얼마야?', '우월한우) 차돌박이 구이/샤브용 (300g)', '15,920원'],
        ['부채살 얼마야?', '자유방목) 호주 청정우 부채살 스테이크 (200g)', '5,900원'],
        ['척아이롤 얼마야?', '자유방목) 척아이롤 스테이크 (200g)', '5,900원'],
        ['상록수쌀 얼마야?', '상록수쌀 (20kg)', '53,800원'],
      ];
      for (const [utterance, name, price] of productCases) {
        const answer = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, utterance));
        check(
          `"${utterance}" → ${name} ${price} · 1.06 마감 · 1.09 수령 · 0507`,
          answer.includes(name) &&
            answer.includes(price) &&
            answer.includes('2027.01.06') &&
            answer.includes('2027.01.09') &&
            answer.includes('0507') &&
            answer.includes('오픈채팅방을 통해서만'),
          answer.slice(0, 220),
        );
      }
      // 화요 사전예약 6종 — 개별 품목 질문은 화요 회차의 접수·수령일과 가격으로 답한다
      const tuesdayProductCases = [
        ['골뱅이 얼마야?', '유동 자연산 골뱅이 300g (1캔)', '7,980원'],
        ['핫도그 얼마야?', 'UNO 후랑크 핫도그 375g (2개 구성)', '9,000원'],
        ['퍼실', '퍼실 딥클린 겸용 2.5L (1개)', '12,900원'],
        ['황도 얼마야?', '농심) 알쿠니아 황도 200g×3입 (3묶음 / 총 9캔)', '9,900원'],
        ['자몽청 얼마야?', '자몽청 (950g/병) (1병)', '7,900원'],
        ['냉동블루베리 얼마야?', '미국) 냉동블루베리 (900g/봉) (1봉)', '11,800원'],
      ];
      for (const [utterance, name, price] of tuesdayProductCases) {
        const answer = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, utterance));
        check(
          `"${utterance}" → ${name} ${price} · 12.29 접수 · 1.05 수령 · 0507`,
          answer.includes(name) &&
            answer.includes(price) &&
            answer.includes('2026.12.29') &&
            answer.includes('2027.01.05') &&
            answer.includes('0507') &&
            answer.includes('오픈채팅방을 통해서만') &&
            !answer.includes('GS ALL 멤버십'),
          answer.slice(0, 240),
        );
      }
      const frozenBlueberry = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '냉동블루베리 얼마야?'));
      check(
        '"냉동블루베리" → 화요 사전예약 냉동블루베리(11,800원) 안내',
        frozenBlueberry.includes('11,800원') && frozenBlueberry.includes('2027.01.05') && !frozenBlueberry.includes('보랏빛블루베리'),
      );
      // 새 토요 사전예약 6종 — 줄여 부른 이름도 사전예약 상품으로 정확히 잡는다
      const chadol = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '차돌박이 얼마야?'));
      check(
        '"차돌박이" → 사전예약 우월한우) 차돌박이(15,920원 · GS ALL 멤버십 적립 시), 행사 우월한우 국거리 아님',
        chadol.includes('우월한우) 차돌박이 구이/샤브용 (300g)') &&
          chadol.includes('15,920원') &&
          chadol.includes('GS ALL 멤버십 적립 시') &&
          !chadol.includes('우월한우 국거리'),
      );
      const rice = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '상록수쌀 얼마야?'));
      check(
        '"상록수쌀" → 사전예약 상록수쌀(53,800원 · 할인적용카드 목록 안내)',
        rice.includes('상록수쌀 (20kg)') && rice.includes('53,800원') && rice.includes('삼성/신한/농협/롯데/국민/팝/GS Pay'),
      );
      const rice20 = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '쌀 20kg 얼마야?'));
      check('"쌀 20kg" → 상록수쌀(53,800원)', rice20.includes('상록수쌀') && rice20.includes('53,800원'));
      const beefEvent = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '한우 국거리 얼마야?'));
      check(
        '"한우 국거리" → 이번 주 행사 우월한우 국거리(9,900원) 유지',
        beefEvent.includes('우월한우 국거리') && beefEvent.includes('9,900원') && !beefEvent.includes('차돌박이'),
      );
      const bellyEvent = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '삼겹살 얼마야?'));
      check(
        '"삼겹살" → 이번 주 행사 한돈 삼겹살 구이용(11,000원) 안내',
        bellyEvent.includes('한돈 삼겹살 구이용') && bellyEvent.includes('11,000원'),
      );
      const jokbal = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '족발 얼마야?'));
      check('"족발" → 사전예약 한상가득 족발 세트(9,900원)', jokbal.includes('한상가득 족발 세트 (족발 250g)') && jokbal.includes('9,900원'));
      const pyeonyuk = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '편육 얼마야?'));
      check('"편육" → 사전예약 한상가득 편육 세트(9,900원)', pyeonyuk.includes('한상가득 편육 세트 (편육 250g)') && pyeonyuk.includes('9,900원'));

      // 토요·화요 사전예약 질문은 해당 회차 카드 1장으로 응답한다
      const saturday = buildLocalTemplate(ORIGINAL_DATA, '토요 사전예약');
      const saturdayCards = saturday.outputs.filter((output) => output.textCard).map((output) => output.textCard);
      check(
        '"토요 사전예약" → 토요 사전예약 카드 1장 (1/9 토 수령)',
        saturdayCards.length === 1 &&
          /토요 사전예약 6종 \(1\/9 토 수령\)/.test(saturdayCards[0].title || '') &&
          JSON.stringify(saturday).includes('15,920원') &&
          JSON.stringify(saturday).includes('53,800원') &&
          JSON.stringify(saturday).includes('2027.01.09') &&
          !JSON.stringify(saturday).includes('퍼실') &&
          !JSON.stringify(saturday).includes('하남오징어'),
        saturdayCards.map((c) => c.title).join(' / '),
      );
      const tuesdayOnly = buildLocalTemplate(ORIGINAL_DATA, '화요 사전예약');
      const tuesdayOnlyCards = tuesdayOnly.outputs.filter((output) => output.textCard).map((output) => output.textCard);
      check(
        '"화요 사전예약" → 화요 사전예약 카드 1장',
        tuesdayOnlyCards.length === 1 &&
          /화요 사전예약 6종/.test(tuesdayOnlyCards[0].title || '') &&
          JSON.stringify(tuesdayOnly).includes('7,980원') &&
          JSON.stringify(tuesdayOnly).includes('2027.01.05') &&
          !JSON.stringify(tuesdayOnly).includes('하남오징어'),
        tuesdayOnlyCards.map((c) => c.title).join(' / '),
      );
      check('"화요 사전예약" → 지난 화요 상품(훈제오리) 미포함', !JSON.stringify(tuesdayOnly).includes('훈제오리'));

      // 끝난 회차 상품은 가격을 안내하지 않는다
      const shine = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '샤인머스켓 사전예약 얼마야?'));
      check('"샤인머스켓" → 옛 사전예약 상품 안내 안 함', !shine.includes('샤인머스켓') && !shine.includes('한라봉'));
      check('"샤인머스켓" → 이번 회차 사전예약 카드로 응답', shine.includes('토요 사전예약 6종') && shine.includes('0507'));
      const oldHanwoo = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '우월한우 등심 얼마야?'));
      check(
        '"우월한우 등심" → 끝난 한우 상품·가격(27,930원) 안내 안 하고 진행 중 토요·화요 사전예약 카드로 응답',
        !oldHanwoo.includes('우월한우 등심') &&
          !oldHanwoo.includes('27,930원') &&
          oldHanwoo.includes('토요 사전예약 6종 (1/9 토 수령)') &&
          oldHanwoo.includes('화요 사전예약 6종 (1/5 화 수령)'),
      );

      const sorry = buildLocalTemplate(ORIGINAL_DATA, '불편을 드려 사과드립니다');
      check('사과(사죄) 표현을 품목으로 오인하지 않음', sorry === null);
    }

    // ------------------------- 실제 data: previous — 지난 사전예약 5회차(최신순 보존)
    section('15-2. 지난 사전예약 기록(previous) — 1/2 토요·화요·한우·12/22·12/08 최신순 보존');
    {
      const reservation = ORIGINAL_DATA.reservation || {};
      const previous = Array.isArray(reservation.previous) ? reservation.previous : [];
      const [pSat0102, pTuesday, pHanwoo, p1222, p1208] = previous;
      const satOldProducts = Array.isArray(pSat0102?.products) ? pSat0102.products : [];
      const tuesdayProducts = Array.isArray(pTuesday?.products) ? pTuesday.products : [];
      const hanwooProducts = Array.isArray(pHanwoo?.products) ? pHanwoo.products : [];
      const olderProducts = Array.isArray(p1222?.products) ? p1222.products : [];
      const oldestProducts = Array.isArray(p1208?.products) ? p1208.products : [];

      check('previous 기록 5회차(최신순)', previous.length === 5, `previous=${previous.length}`);
      check(
        '[0] 토요 사전예약 6종 (접수 2026.12.28~12.31 오전 · 수령 2027.01.02)',
        pSat0102?.id === 'saturday-2027-01-02' &&
          /토요 사전예약 6종 \(1\/2 토 수령\)/.test(pSat0102?.title || '') &&
          pSat0102?.orderPeriod === '2026.12.28(월) ~ 12.31(목) 오전까지' &&
          pSat0102?.pickupDate === '2027.01.02(토)',
        `${pSat0102?.id} / ${pSat0102?.title} / ${pSat0102?.orderPeriod} / ${pSat0102?.pickupDate}`,
      );
      const satOldTable = satOldProducts.map((product) => `${product.category}|${product.name}|${product.price}`).join('\n');
      const expectedSatOldTable = [
        '수산|하남오징어(보통매운맛) (350g)|6,380원 (GS ALL 멤버십 적립 시)',
        '축산|오늘저녁은? 소불고기 (450g)|7,900원 (GS ALL 멤버십 적립 시)',
        '축산|한돈 항정살 구이용 (300g)|14,900원 (GS ALL 멤버십 적립 시)',
        '축산|한돈 등갈비 구이용 (600g)|14,900원 (GS ALL 멤버십 적립 시)',
        '축산|보리먹인 냉장목살 (500g)|7,900원',
        '축산|보리먹인 냉장삼겹살 (500g)|7,900원',
      ].join('\n');
      check('지난 토요 사전예약 6종 이름·가격 기록 일치', satOldTable === expectedSatOldTable, satOldTable);
      check(
        '[1] 화요 사전예약 6종 (접수 12/22~27 · 수령 12/29)',
        /화요 사전예약/.test(pTuesday?.title || '') &&
          pTuesday?.orderPeriod === '2026.12.22(화) ~ 12.27(일)' &&
          pTuesday?.pickupDate === '2026.12.29(화)',
        `${pTuesday?.title} / ${pTuesday?.orderPeriod} / ${pTuesday?.pickupDate}`,
      );
      check('화요 사전예약 상품 6종 기록', tuesdayProducts.length === 6, `products=${tuesdayProducts.length}`);
      const tuesdayTable = tuesdayProducts.map((product) => `${product.category}|${product.name}|${product.price}`).join('\n');
      const expectedTuesdayTable = [
        '축산|사조원)나주배로숙성한훈제오리 (2개)|12,000원',
        '냉동|빙그레)부드러운빵또아 180ml (10개)|9,000원',
        '냉동|동원)샤오롱바오 510g (2개)|9,900원',
        '가공식품|HBAF)추억의땅콩믹스 300g (3봉)|9,000원',
        '과일|제주감귤(5kg/박스)(L)|9,900원',
        '과일|칠레)달콤한체리 (300g/팩)|8,800원',
      ].join('\n');
      check('화요 사전예약 6종 이름·가격 기록 일치', tuesdayTable === expectedTuesdayTable, tuesdayTable);

      check(
        '[2] 토스 페이스페이 30% 할인 한우 6종 (접수 12/23~24 15시 · 수령 12/25~26)',
        /토스 페이스페이/.test(pHanwoo?.title || '') &&
          /한우/.test(pHanwoo?.title || '') &&
          /12\.23\(수\)\s*오후 3시 마감\(금 수령\)/.test(pHanwoo?.orderPeriod || '') &&
          /12\.24\(목\)\s*오후 3시 마감\(토 수령\)/.test(pHanwoo?.orderPeriod || '') &&
          /12\.25\(금\)/.test(pHanwoo?.pickupDate || '') &&
          /12\.26\(토\)/.test(pHanwoo?.pickupDate || ''),
        `${pHanwoo?.orderPeriod} / ${pHanwoo?.pickupDate}`,
      );
      check('한우 사전예약 상품 6종 기록', hanwooProducts.length === 6, `products=${hanwooProducts.length}`);
      const hanwooTable = hanwooProducts
        .map((product) => `${product.category}|${product.name}|${product.price}|${product.originalPrice}`)
        .join('\n');
      const expectedHanwooTable = [
        '축산|우월한우 등심 1++등급 (200g)|27,930원|39,900원',
        '축산|우월한우 등심구이 1등급 (300g)|29,330원|41,900원',
        '축산|우월한우 등심리테일팩 2등급 (500g)|34,930원|49,900원',
        '축산|우월한우 불고기 1등급 (300g)|15,330원|21,900원',
        '축산|우월한우 국거리 1등급 (300g)|14,630원|20,900원',
        '축산|우월한우 덩어리양지국거리 1등급 (300g)|20,930원|29,900원',
      ].join('\n');
      check('한우 6종 이름·할인가·정상가 기록 일치', hanwooTable === expectedHanwooTable, hanwooTable);

      check(
        '[3] 12/15~12/20 접수·12/22 수령 6종 기록 보존',
        /12\.15/.test(p1222?.orderPeriod || '') &&
          /12\.20/.test(p1222?.orderPeriod || '') &&
          /12\.22/.test(p1222?.pickupDate || '') &&
          olderProducts.length === 6 &&
          olderProducts.some((product) => /샤인머스켓/.test(product.name || '')) &&
          olderProducts.some((product) => /한라봉/.test(product.name || '')),
        `${p1222?.orderPeriod} / ${p1222?.pickupDate} / products=${olderProducts.length}`,
      );
      check(
        '[4] 12/02~12/06 접수·12/08 수령 4종 기록 보존',
        /12\.02/.test(p1208?.orderPeriod || '') &&
          /12\.06/.test(p1208?.orderPeriod || '') &&
          /12\.08/.test(p1208?.pickupDate || '') &&
          oldestProducts.length === 4,
        `${p1208?.orderPeriod} / ${p1208?.pickupDate} / products=${oldestProducts.length}`,
      );

      // 끝난 회차를 콕 집어도 지금 진행 중인 사전예약(토요·화요)만 안내한다
      const oldTuesday = JSON.stringify(buildLocalTemplate(ORIGINAL_DATA, '화요 사전예약'));
      check('"화요 사전예약" → 지난 화요 상품(훈제오리·빵또아·체리 등) 미포함', !oldTuesday.includes('훈제오리') && !oldTuesday.includes('빵또아') && !oldTuesday.includes('체리'));

      const onlyHanwoo = buildLocalTemplate(ORIGINAL_DATA, '한우 사전예약');
      const onlyHanwooCards = onlyHanwoo.outputs.filter((output) => output.textCard).map((output) => output.textCard);
      check(
        '"한우 사전예약" → 끝난 한우 상품 대신 진행 중인 토요·화요 사전예약 카드 2장',
        onlyHanwooCards.length === 2 &&
          /토요 사전예약/.test(onlyHanwooCards[0].title || '') &&
          /화요 사전예약/.test(onlyHanwooCards[1].title || ''),
        onlyHanwooCards.map((card) => card.title).join(' / '),
      );
      check(
        '"한우 사전예약" → 끝난 한우 사전예약 상품(등심·불고기 등) 미포함',
        !JSON.stringify(onlyHanwoo).includes('우월한우 등심') &&
          !JSON.stringify(onlyHanwoo).includes('우월한우 불고기') &&
          !JSON.stringify(onlyHanwoo).includes('27,930원'),
      );

      const prompt = buildSystemPrompt(ORIGINAL_DATA);
      check(
        'AI 프롬프트에 지난 회차 사전예약 상품 미포함',
        !prompt.includes('샤인머스켓') &&
          !prompt.includes('하남오징어') &&
          !prompt.includes('보리먹인 냉장목살') &&
          !prompt.includes('보리먹인 냉장삼겹살 (500g)') &&
          !prompt.includes('프레지덩') &&
          !prompt.includes('훈제오리') &&
          !prompt.includes('우월한우 등심') &&
          !prompt.includes('우월한우 불고기'),
      );
      check(
        'AI 프롬프트에 토요 사전예약 6종 포함',
        ['한상가득 족발 세트 (족발 250g)', '한상가득 편육 세트 (편육 250g)', '우월한우) 차돌박이 구이/샤브용 (300g)', '자유방목) 호주 청정우 부채살 스테이크 (200g)', '자유방목) 척아이롤 스테이크 (200g)', '상록수쌀 (20kg)'].every(
          (name) => prompt.includes(name),
        ),
      );
      check(
        'AI 프롬프트에 화요 사전예약 6종 포함',
        ['유동 자연산 골뱅이 300g (1캔)', 'UNO 후랑크 핫도그 375g (2개 구성)', '퍼실 딥클린 겸용 2.5L (1개)', '농심) 알쿠니아 황도 200g×3입 (3묶음 / 총 9캔)', '자몽청 (950g/병) (1병)', '미국) 냉동블루베리 (900g/봉) (1봉)'].every(
          (name) => prompt.includes(name),
        ),
      );
    }

    // ---------------------------------------------------------------- Gemini
    let geminiBase = '';

    section('16. Gemini 기본 — 키가 둘 다 있으면 Gemini 우선 · /health 표시 · 요청 포맷');
    {
      // GEMINI_MODEL 을 비워 두어 기본값(gemini-3-flash-preview)을 확인한다.
      const gemini = await startInstance({
        GEMINI_API_KEY: GEMINI_TEST_KEY,
        OPENAI_API_KEY: 'sk-test-key-not-real',
        OPENAI_MODEL: 'gpt-4o-mini',
      });
      geminiBase = gemini.base;

      const health = await (await fetch(`${gemini.base}/health`)).json();
      check('llm.configured=true', health.llm?.configured === true);
      check(
        'LLM_PROVIDER 미지정 + 키 둘 다 → provider=gemini',
        health.llm?.provider === 'gemini',
        `provider=${health.llm?.provider}`,
      );
      check('기본 모델 gemini-3-flash-preview', health.llm?.model === 'gemini-3-flash-preview', `model=${health.llm?.model}`);

      const openaiBefore = mockOpenAI.calls.length;
      const geminiBefore = mockGemini.calls.length;

      const res = await postTo(gemini.base, {
        userRequest: {
          utterance: '요즘 인기 있는 메뉴가 뭐예요?',
          user: { id: 'u-gemini-cb' },
          callbackUrl: `http://127.0.0.1:${callbackPort}/callback/gemini1`,
        },
      });
      const body = await res.json();
      check('즉시 useCallback 응답', body.version === '2.0' && body.useCallback === true);
      check('대기 문구를 data.text 로 전달', typeof body.data?.text === 'string' && body.data.text.length > 0);

      const callback = await nextCallback();
      check('콜백 도착', Boolean(callback) && !callback.parseError);
      check('콜백도 v2.0 template 규격', isTemplate(callback));
      check('콜백에 Gemini 답변 포함', JSON.stringify(callback).includes('크림 떡볶이'));

      check('Gemini 1회 호출', mockGemini.calls.length === geminiBefore + 1, `calls=${mockGemini.calls.length - geminiBefore}`);
      check('OpenAI 는 호출하지 않음', mockOpenAI.calls.length === openaiBefore, `calls=${mockOpenAI.calls.length - openaiBefore}`);

      const call = mockGemini.calls.at(-1) || {};
      check(
        '모델 경로 /v1beta/models/gemini-3-flash-preview:generateContent',
        call.url === '/v1beta/models/gemini-3-flash-preview:generateContent',
        `url=${call.url}`,
      );
      check('x-goog-api-key 헤더로 키 전달', call.headers?.['x-goog-api-key'] === GEMINI_TEST_KEY);
      check(
        'systemInstruction 에 가게 정보',
        Array.isArray(call.body?.systemInstruction?.parts) &&
          call.body.systemInstruction.parts[0].text.includes(testData.store.name),
      );
      const contents = call.body?.contents || [];
      check(
        'contents 는 user/model 역할만',
        contents.length > 0 && contents.every((c) => c.role === 'user' || c.role === 'model'),
        contents.map((c) => c.role).join(','),
      );
      check(
        '마지막 turn = 이번 질문(user)',
        contents.at(-1)?.role === 'user' && contents.at(-1)?.parts?.[0]?.text === '요즘 인기 있는 메뉴가 뭐예요?',
      );
      check('generationConfig 포함', call.body?.generationConfig?.temperature === 0.3);
      check(
        'maxOutputTokens 여유 있게(4096) — Gemini 3 생각 토큰 포함해도 안 잘리게',
        call.body?.generationConfig?.maxOutputTokens >= 2048,
        `maxOutputTokens=${call.body?.generationConfig?.maxOutputTokens}`,
      );
    }

    section('17. Gemini 대화 기억 — 이전 질문·답변을 user/model 로 전달');
    {
      const before = mockGemini.calls.length;
      const res = await postTo(geminiBase, {
        userRequest: {
          utterance: '그럼 양이 많아요?',
          user: { id: 'u-gemini-cb' },
          callbackUrl: `http://127.0.0.1:${callbackPort}/cb`,
        },
      });
      const body = await res.json();
      check('useCallback 응답', body.useCallback === true);
      const callback = await nextCallback();
      check('콜백 정상', isTemplate(callback));
      check('Gemini 1회 추가 호출', mockGemini.calls.length === before + 1);

      const contents = mockGemini.calls.at(-1)?.body?.contents || [];
      check('이전 질문이 대화에 남아 있음', JSON.stringify(contents).includes('요즘 인기 있는 메뉴'));
      check(
        '이전 답변이 model 역할로 포함',
        contents.some((c) => c.role === 'model' && JSON.stringify(c).includes('11시에 시작')),
        contents.map((c) => c.role).join(','),
      );
      check('첫 turn 은 user', contents[0]?.role === 'user', `first=${contents[0]?.role}`);
      check('마지막 turn 은 이번 질문', contents.at(-1)?.parts?.[0]?.text === '그럼 양이 많아요?');
    }

    section('18. Gemini 동기 응답 — 콜백 없이 5초 안에 답변');
    {
      const res = await postTo(geminiBase, {
        userRequest: { utterance: '매운 게 싫은데 괜찮은 메뉴 있을까요?', user: { id: 'u-gemini-sync' } },
      });
      const body = await res.json();
      check('HTTP 200 · v2.0', res.status === 200 && isTemplate(body));
      check('simpleText 답변', firstOutputType(body) === 'simpleText', firstOutputType(body));
      check('Gemini 답변 포함', JSON.stringify(body).includes('크림 떡볶이'));
    }

    section('19. Gemini 오류 시 — 콜백으로 안내문 전송');
    {
      mockGemini.fail = true;
      const res = await postTo(geminiBase, {
        userRequest: { utterance: '오늘 재고 있나요?', user: { id: 'u-gemini-fail' }, callbackUrl: `http://127.0.0.1:${callbackPort}/cb` },
      });
      const body = await res.json();
      check('즉시 useCallback 응답', body.useCallback === true);
      const callback = await nextCallback();
      check('오류 안내 콜백 도착', isTemplate(callback));
      check('안내문 + 매장 전화번호', JSON.stringify(callback).includes(testData.store.phone));
      mockGemini.fail = false;
    }

    section('20. LLM_PROVIDER 선택 · 모델 변경 · 키 없음 처리');
    {
      const forced = await startInstance({
        LLM_PROVIDER: 'openai',
        GEMINI_API_KEY: GEMINI_TEST_KEY,
        OPENAI_API_KEY: 'sk-test-key-not-real',
        OPENAI_MODEL: 'gpt-4o-mini',
      });
      const forcedHealth = await (await fetch(`${forced.base}/health`)).json();
      check(
        'LLM_PROVIDER=openai 이면 OpenAI 선택',
        forcedHealth.llm?.provider === 'openai' && forcedHealth.llm?.model === 'gpt-4o-mini',
        `${forcedHealth.llm?.provider}/${forcedHealth.llm?.model}`,
      );

      const openaiBefore = mockOpenAI.calls.length;
      const geminiBefore = mockGemini.calls.length;
      const forcedBody = await (
        await postTo(forced.base, { userRequest: { utterance: '그럼 양이 많아요?', user: { id: 'u-forced-openai' } } })
      ).json();
      check('OpenAI 로 응답', JSON.stringify(forcedBody).includes('크림 떡볶이'));
      check(
        'OpenAI 1회 · Gemini 0회 호출',
        mockOpenAI.calls.length === openaiBefore + 1 && mockGemini.calls.length === geminiBefore,
        `openai=${mockOpenAI.calls.length - openaiBefore} gemini=${mockGemini.calls.length - geminiBefore}`,
      );

      const lite = await startInstance({ GEMINI_API_KEY: GEMINI_TEST_KEY, GEMINI_MODEL: 'gemini-3.5-flash-lite' });
      const liteHealth = await (await fetch(`${lite.base}/health`)).json();
      check(
        'GEMINI_MODEL 변경이 /health 에 반영',
        liteHealth.llm?.provider === 'gemini' && liteHealth.llm?.model === 'gemini-3.5-flash-lite',
        `${liteHealth.llm?.provider}/${liteHealth.llm?.model}`,
      );
      await postTo(lite.base, { userRequest: { utterance: '오늘 날씨 어때요?', user: { id: 'u-lite' } } });
      check(
        '변경한 모델 경로로 호출',
        mockGemini.calls.at(-1)?.url === '/v1beta/models/gemini-3.5-flash-lite:generateContent',
        `url=${mockGemini.calls.at(-1)?.url}`,
      );

      const missing = await startInstance({ LLM_PROVIDER: 'gemini', OPENAI_API_KEY: 'sk-test-key-not-real' });
      const missingHealth = await (await fetch(`${missing.base}/health`)).json();
      check(
        'LLM_PROVIDER=gemini + 키 없음 → configured=false · provider=gemini',
        missingHealth.llm?.configured === false && missingHealth.llm?.provider === 'gemini',
        JSON.stringify(missingHealth.llm),
      );
      const callsBefore = mockGemini.calls.length + mockOpenAI.calls.length;
      const missingBody = await (
        await postTo(missing.base, { userRequest: { utterance: '오늘 날씨 어때요?', user: { id: 'u-nokey' } } })
      ).json();
      check('키가 없으면 안내문 응답', JSON.stringify(missingBody).includes('AI 답변 기능이 아직 설정되지 않아'));
      check('LLM 호출 없음', mockGemini.calls.length + mockOpenAI.calls.length === callsBefore);
    }
  } finally {
    await close(server);
    for (const extra of extraServers) await close(extra);
    await close(openaiServer);
    await close(geminiServer);
    await close(callbackServer);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log(`\n결과: ${passed}개 통과, ${failures.length}개 실패`);
  if (failures.length) {
    for (const failure of failures) console.log(`  - ${failure.name}${failure.detail ? `: ${failure.detail}` : ''}`);
    process.exitCode = 1;
  }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 서버가 읽는 환경변수 — 인스턴스를 바꿔 가며 시험할 때 먼저 지운다.
const SERVER_ENV_KEYS = [
  'LLM_PROVIDER',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GEMINI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENAI_BASE_URL',
  'STORE_INFO_FILE',
  'LLM_TIMEOUT_MS',
  'SYNC_LLM_TIMEOUT_MS',
  'RATE_LIMIT_PER_MIN',
];

/** 환경변수를 갈아끼우고 server.js 를 새로 불러온다. (설정별 인스턴스 시험용) */
function loadServerWith(env) {
  for (const key of SERVER_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const resolved = require.resolve('../server.js');
  delete require.cache[resolved];
  return require(resolved);
}

main().catch((err) => {
  console.error('\n테스트 실행 중 오류:', err);
  process.exitCode = 1;
});
