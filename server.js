'use strict';

/**
 * 카카오톡 채널 1:1 챗봇 스킬 서버 (챗봇 관리자센터 = 예전 '카카오 i 오픈빌더', 스킬 응답 v2.0)
 *
 * 하는 일
 *   GET  /health        헬스체크 (무료 호스팅의 슬립 깨우기 / 상태 확인용)
 *   POST /kakao/skill   카카오 봇 시스템이 호출하는 스킬 엔드포인트
 *
 * 응답 전략
 *   1) "이번 주 행사", "사전예약", "영업시간", "위치", FAQ 같은 정해진 질문
 *      → LLM 없이 data/store-info.json 만으로 즉시 카드/버튼 응답 (빠르고 무료)
 *   2) 그 밖의 자유 질문 → Gemini(기본 · 무료 티어) 또는 OpenAI Chat Completions 로 답변
 *      - 요청에 userRequest.callbackUrl 이 있으면(블록에서 콜백 켬)
 *        곧바로 { version: "2.0", useCallback: true } 를 돌려주고,
 *        답이 완성되면 callbackUrl 로 최종 말풍선을 POST (카카오 5초 제한 회피)
 *      - callbackUrl 이 없으면 4.3초 안에 동기 응답 (5초 제한 안에서)
 *
 * 데이터는 요청마다 data/store-info.json 을 읽습니다(수정 시각 기준 캐시).
 * 파일을 고치고 저장하기만 하면 서버를 재시작하지 않아도 다음 질문부터 반영됩니다.
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

// ---------------------------------------------------------------------------
// 1. 설정
// ---------------------------------------------------------------------------

loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);

// Gemini (권장 · 무료 티어) — https://aistudio.google.com/apikey 에서 카드 등록 없이 발급
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
// 기본 모델: gemini-3-flash-preview (2026-12-19 이 계정의 GEMINI_API_KEY 로 실호출 200 OK 확인)
// gemini-3.8-flash 는 모델 목록에는 있으나 같은 날 호출에서 503 UNAVAILABLE·시간 초과가 나 기본값에서 뺐다.
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3-flash-preview').trim();
const GEMINI_BASE_URL = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');

// OpenAI (선택 · 대안)
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY || '').trim();
// 기본값은 gpt-4o-mini. (2027-01-14 서비스 종료 예정이라 그 이후에는 후속 모델로 교체)
const OPENAI_MODEL = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

// 어느 AI 를 쓸지 정한다.
//   LLM_PROVIDER=gemini|openai 를 주면 그쪽을 쓴다(키가 없으면 configured=false).
//   지정하지 않으면 키가 있는 쪽을 자동 선택하고, 둘 다 있으면 Gemini 를 쓴다.
function resolveLLMConfig() {
  const requested = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  const hasGemini = Boolean(GEMINI_API_KEY);
  const hasOpenAI = Boolean(OPENAI_API_KEY);

  const pick = (provider) =>
    provider === 'gemini'
      ? { provider: 'gemini', model: GEMINI_MODEL, configured: hasGemini }
      : { provider: 'openai', model: OPENAI_MODEL, configured: hasOpenAI };

  if (requested === 'gemini' || requested === 'openai') return pick(requested);
  if (hasGemini) return pick('gemini');
  if (hasOpenAI) return pick('openai');
  return { provider: null, model: null, configured: false };
}

const LLM = resolveLLMConfig();

// 시간 제한
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 15000); // 콜백 사용 시
const SYNC_LLM_TIMEOUT_MS = Number(process.env.SYNC_LLM_TIMEOUT_MS || 4300); // 콜백 미사용 시 (카카오 5초)
const CALLBACK_TIMEOUT_MS = Number(process.env.CALLBACK_TIMEOUT_MS || 10000);

// 말투 / 한도
const WAIT_TEXT =
  process.env.WAIT_TEXT || '네, 확인해서 바로 알려드릴게요. 잠시만 기다려 주세요 🙏';
const ERROR_TEXT =
  process.env.ERROR_TEXT ||
  '지금은 답변을 준비하지 못했어요. 잠시 후 다시 말씀해 주시거나 매장으로 문의해 주세요.';
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 12);
const MEMORY_TURNS = 4; // 손님별로 기억할 최근 대화 수(질문+답변 쌍)
const MEMORY_MAX_USERS = 500; // 메모리에 유지할 최대 손님 수

// 기본은 data/store-info.json. 테스트나 운영 분리를 위해 STORE_INFO_FILE 로 바꿀 수 있다.
const DATA_FILE = process.env.STORE_INFO_FILE
  ? path.resolve(process.env.STORE_INFO_FILE)
  : path.join(__dirname, 'data', 'store-info.json');

// 어떤 답변에도 항상 붙는 기본 메뉴 버튼 (버튼을 누르면 같은 문장이 발화로 전송됨)
const DEFAULT_MENU = [
  { label: '이번 주 행사', action: 'message', messageText: '이번 주 행사' },
  { label: '사전예약', action: 'message', messageText: '사전예약' },
  { label: '영업시간', action: 'message', messageText: '영업시간' },
  { label: '위치·주차', action: 'message', messageText: '위치' },
];

// ---------------------------------------------------------------------------
// 2. 작은 도구들
// ---------------------------------------------------------------------------

/** .env 파일을 외부 패키지 없이 읽어 process.env 에 채운다. (이미 있는 값은 건드리지 않음) */
function loadDotEnv(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return; // .env 가 없으면 호스팅의 환경변수를 그대로 쓴다
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

/** 글자 수 제한(카카오 말풍선 규격). 넘치면 말줄임. */
function clamp(value, max) {
  const text = String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** 쓸 수 있는 URL 인지 (예시 값 REPLACE_... 를 걸러내기 위함) */
function usableUrl(url) {
  const value = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(value)) return false;
  if (/REPLACE|YOUR_|TODO|붙여넣기/i.test(value)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 3. 가게 정보 (data/store-info.json)
// ---------------------------------------------------------------------------

let dataCache = { mtimeMs: 0, data: null };

function getStoreInfo() {
  let stat;
  try {
    stat = fs.statSync(DATA_FILE);
  } catch {
    throw new Error(`가게 정보 파일을 찾을 수 없습니다: ${DATA_FILE}`);
  }

  if (dataCache.data && stat.mtimeMs === dataCache.mtimeMs) return dataCache.data;

  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  try {
    const parsed = JSON.parse(raw);
    dataCache = { mtimeMs: stat.mtimeMs, data: parsed };
    return parsed;
  } catch (err) {
    // 문법 오류가 있어도 서비스가 멈추지 않도록, 직전에 읽은 정상 정보로 계속 응답한다.
    if (dataCache.data) {
      console.error('[data] store-info.json 문법 오류 — 이전 정보로 응답합니다:', err.message);
      return dataCache.data;
    }
    throw err;
  }
}

function activeEvents(data) {
  const list = Array.isArray(data.events) ? data.events : [];
  return list.filter((event) => event && event.isActive !== false);
}

function menuOf() {
  return DEFAULT_MENU;
}

function openChatUrl(data) {
  const url = data?.reservation?.openChatUrl;
  return usableUrl(url) ? url : '';
}

// ---------------------------------------------------------------------------
// 3-1. 행사 품목(items) · 사전예약 상품(products) 도구
// ---------------------------------------------------------------------------

/** 행사에 담긴 품목 목록 (없으면 빈 배열) */
function eventItems(event) {
  if (!Array.isArray(event?.items)) return [];
  return event.items.filter((item) => item && item.name);
}

function itemPriceText(item) {
  if (item.originalPrice && item.salePrice) return `${item.originalPrice} → ${item.salePrice}`;
  return item.salePrice || item.originalPrice || '';
}

/** 품목 한 줄 — "국산 애호박 1개 1,490원 → 890원 · 행사카드 결제 (12.04~12.06 한정)" */
function itemLine(item) {
  const head = [item.name, item.spec].filter(Boolean).join(' ');
  const price = itemPriceText(item);
  const condition = item.condition ? ` · ${item.condition}` : '';
  const period = item.period ? ` (${item.period})` : '';
  const note = item.note ? ` (${item.note})` : '';
  return `${head} ${price}${condition}${period}${note}`.replace(/\s+/g, ' ').trim();
}

/** 카테고리 순서를 유지한 묶음 */
function groupItems(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.category || '기타';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

/** 카드 본문용 요약 — 카테고리별로 몇 개, 대표 가격 몇 개만 */
function categoryHighlights(items, perCategory = 2) {
  const lines = [];
  for (const [category, list] of groupItems(items)) {
    const shown = list
      .slice(0, perCategory)
      .map((item) => `${item.shortName || item.name} ${item.salePrice || itemPriceText(item)}`.trim())
      .join(', ');
    const rest = list.length - Math.min(list.length, perCategory);
    lines.push(`· ${category} ${list.length}개: ${shown}${rest > 0 ? ` 외 ${rest}개` : ''}`);
  }
  return lines;
}

function paymentLines(event) {
  const payment = event.payment || {};
  const lines = [];
  if (payment.card) lines.push(`💳 행사카드: ${payment.card}`);
  if (payment.membership) lines.push(`🎫 ${payment.membership}`);
  return lines;
}

/** 행사 품목 전체를 한 말풍선(950자) 안에 담는다. */
function eventItemsText(event) {
  const items = eventItems(event);
  if (!items.length) return '';

  const lines = [`📋 ${event.title || '이번 주 행사'} 품목 ${items.length}개`];
  if (event.dateRange) lines.push(`📅 ${event.dateRange}`);
  for (const [category, list] of groupItems(items)) {
    lines.push('');
    lines.push(`[${category}]`);
    for (const item of list) lines.push(`· ${itemLine(item)}`);
  }

  const payment = paymentLines(event);
  if (payment.length) {
    lines.push('');
    lines.push(...payment);
  }
  if (event.notes) lines.push(`※ ${event.notes}`);
  return lines.join('\n');
}

/** 사전예약 상품 목록 — "· 우월한우 차돌박이 … 30,000원" */
function reservationProducts(reservation) {
  if (!Array.isArray(reservation?.products)) return [];
  return reservation.products.filter((product) => product && product.name);
}

function reservationProductsText(reservation) {
  return reservationProducts(reservation)
    .map((product) => `· ${product.name} ${product.price || ''}`.trim())
    .join('\n');
}

/**
 * 진행 중인 사전예약 묶음 목록.
 * reservation(한우 등 대표 사전예약) + reservation.additional(같은 기간에 함께 진행하는 사전예약).
 */
function reservationOffers(data) {
  const reservation = data?.reservation || {};
  const offers = [];
  const mainProducts = reservationProducts(reservation);
  if (reservation.title || mainProducts.length) {
    offers.push({
      key: reservation.id || 'main',
      shortTitle: reservation.shortTitle || reservation.title || '사전예약',
      title: reservation.title || '오픈채팅방 사전예약',
      condition: reservation.condition,
      description: reservation.description,
      orderPeriod: reservation.orderPeriod,
      pickupDate: reservation.pickupDate,
      products: mainProducts,
      steps: reservation.steps,
      notice: reservation.notice,
      openChatUrl: reservation.openChatUrl,
      buttonLabel: reservation.buttonLabel,
    });
  }
  const additional = Array.isArray(reservation.additional) ? reservation.additional : [];
  for (const extra of additional) {
    if (!extra || (!extra.title && !reservationProducts(extra).length)) continue;
    offers.push({
      key: extra.id || `extra-${offers.length}`,
      shortTitle: extra.shortTitle || extra.title || '사전예약',
      title: extra.title || '오픈채팅방 사전예약',
      condition: extra.condition,
      description: extra.description,
      orderPeriod: extra.orderPeriod,
      pickupDate: extra.pickupDate,
      products: reservationProducts(extra),
      steps: extra.steps,
      notice: extra.notice,
      openChatUrl: extra.openChatUrl || reservation.openChatUrl,
      buttonLabel: extra.buttonLabel || reservation.buttonLabel,
    });
  }
  return offers;
}

/** 손님이 특정 사전예약을 콕 집었으면(예: "토요", "화요", "한우") 그 묶음만 고른다. */
function selectReservationOffers(offers, utterance) {
  if (offers.length <= 1) return offers;
  const text = compact(utterance || '');
  const patterns = [/토요/, /화요/, /(한우|토스|페이스페이)/];
  const mentioned = patterns.filter((pattern) => pattern.test(text));
  if (mentioned.length !== 1) return offers;
  const picked = offers.filter((offer) => mentioned[0].test(`${offer.shortTitle} ${offer.title}`));
  return picked.length ? picked : offers;
}

// ---------------------------------------------------------------------------
// 4. 말풍선(template) 만들기 — 카카오 스킬 응답 v2.0 규격
// ---------------------------------------------------------------------------

function simpleText(text, quickReplies = menuOf()) {
  return {
    outputs: [{ simpleText: { text: clamp(text, 950) } }],
    ...(quickReplies && quickReplies.length ? { quickReplies } : {}),
  };
}

function greetingTemplate(data) {
  const store = data.store || {};
  const lines = [];
  lines.push(`안녕하세요, ${store.name || '매장'}입니다 🙌`);
  if (store.tagline) lines.push(store.tagline);
  lines.push('');
  lines.push('이번 주 행사, 오픈채팅방 사전예약, 영업시간·위치 등 궁금한 점을 편하게 물어봐 주세요.');
  return simpleText(lines.join('\n'));
}

function eventDescription(event) {
  const items = eventItems(event);
  const lines = [];
  if (event.dateRange) {
    lines.push(`📅 ${event.dateRange}${event.time ? ` (${event.time})` : ''}`);
  }
  if (event.summary) lines.push(event.summary);

  if (items.length) {
    // 품목이 있으면 카드에는 카테고리별 요약만. 전체 목록은 뒤따르는 말풍선이 맡는다.
    lines.push(...categoryHighlights(items));
    if (event.price) lines.push(`💰 ${event.price}`);
    lines.push('아래 말풍선에서 품목별 가격·결제 조건을 모두 확인하세요.');
    return lines.join('\n');
  }

  if (event.price) lines.push(`💰 ${event.price}`);
  if (Array.isArray(event.perks)) {
    for (const perk of event.perks) {
      if (perk) lines.push(`· ${perk}`);
    }
  }
  if (event.notes) lines.push(`※ ${event.notes}`);
  return lines.join('\n');
}

function eventButtons(data) {
  const buttons = [];
  const url = openChatUrl(data);
  if (url) {
    buttons.push({
      action: 'webLink',
      label: data.reservation?.buttonLabel || '오픈채팅 사전예약',
      webLinkUrl: url,
    });
  }
  buttons.push({ action: 'message', label: '영업시간', messageText: '영업시간' });
  return buttons.slice(0, 2); // 가로 정렬 기준 최대 2개
}

/** 행사 1개 → 카드 1장 (이미지가 있으면 basicCard, 없으면 textCard) */
function eventCardOutput(event, data) {
  const title = clamp(event.title || '이번 주 행사', 50);
  const buttons = eventButtons(data);

  if (usableUrl(event.imageUrl)) {
    return {
      basicCard: {
        title,
        description: clamp(eventDescription(event), 230),
        thumbnail: { imageUrl: String(event.imageUrl).trim() },
        buttons,
        buttonLayout: 'vertical',
      },
    };
  }
  return {
    textCard: {
      title,
      description: clamp(eventDescription(event), 400),
      buttons,
      buttonLayout: 'vertical',
    },
  };
}

/** 행사 여러 개 → 리스트 카드 1장 (최대 5개) */
function eventListOutput(events, data) {
  const store = data.store || {};
  const url = openChatUrl(data);
  return {
    listCard: {
      header: { title: clamp(`${store.name || '매장'} 이번 주 행사`, 40) },
      items: events.slice(0, 5).map((event) => {
        const item = {
          title: clamp(event.title || '행사', 24),
          description: clamp(
            [event.dateRange, event.summary].filter(Boolean).join(' · '),
            60,
          ),
        };
        if (url) {
          item.link = { web: url };
        } else {
          item.action = 'message';
          item.messageText = '사전예약';
        }
        return item;
      }),
    },
  };
}

function eventTemplate(data) {
  const events = activeEvents(data);
  if (!events.length) {
    const message =
      data.fallback?.noEvent ||
      '이번 주는 따로 준비된 단독 행사가 없어요. 다음 행사가 정해지면 가장 먼저 알려드릴게요.';
    return simpleText(message);
  }

  const outputs =
    events.length === 1
      ? [eventCardOutput(events[0], data)]
      : [eventListOutput(events, data)];

  // 카드에 요약만 담기므로, 품목 전체는 이어지는 말풍선으로 한 번 더 안내한다.
  if (events.length === 1) {
    const itemsText = eventItemsText(events[0]);
    if (itemsText) outputs.push({ simpleText: { text: clamp(itemsText, 950) } });
  }

  const lines = [];
  if (events.length > 1) {
    lines.push('이번 주는 행사가 여러 개 준비되어 있어요. 아래에서 골라 보세요.');
  } else if (events[0].weekLabel) {
    lines.push(`${events[0].weekLabel} 단독 행사 안내드려요.`);
  }
  if (openChatUrl(data)) {
    lines.push('오픈채팅방에서 미리 예약하면 대기 없이 받아 가실 수 있어요.');
  }

  const outputsWithIntro = lines.length
    ? [{ simpleText: { text: clamp(lines.join('\n'), 500) } }, ...outputs]
    : outputs;

  return { outputs: outputsWithIntro.slice(0, 3), quickReplies: menuOf() };
}

function reservationTemplate(data, utterance) {
  const reservation = data.reservation || {};
  const url = openChatUrl(data);
  const offers = selectReservationOffers(reservationOffers(data), utterance);
  const title = reservation.title || '오픈채팅방 사전예약';

  if (!url) {
    const lines = [`${title} 안내`, '', '지금은 사전예약 링크가 열려 있지 않아요.'];
    for (const offer of offers) {
      const productsText = reservationProductsText(offer);
      if (productsText) {
        lines.push('', `🎁 ${offer.shortTitle || offer.title}`, productsText);
      }
    }
    if (data.store?.phone) lines.push(`예약 문의: ${data.store.phone}`);
    return simpleText(lines.join('\n'));
  }

  // 사전예약마다 카드 1장(일정·상품, 400자)을 만들고, 예약 방법·유의사항은 이어지는 말풍선에 둔다.
  const cards = offers.map((offer) => {
    const cardLines = [];
    const schedule = [];
    if (offer.orderPeriod) schedule.push(`접수 ${offer.orderPeriod}`);
    if (offer.pickupDate) schedule.push(`수령 ${offer.pickupDate}`);
    if (schedule.length) cardLines.push(`📅 ${schedule.join(' · ')}`);
    if (offer.description) cardLines.push(offer.description);

    const productsText = reservationProductsText(offer);
    if (productsText) {
      cardLines.push('');
      cardLines.push('🎁 사전예약 상품');
      cardLines.push(productsText);
    }

    return {
      textCard: {
        title: clamp(offer.title || title, 50),
        description: clamp(cardLines.join('\n'), 400),
        buttons: [
          {
            action: 'webLink',
            label: offer.buttonLabel || reservation.buttonLabel || '오픈채팅방 입장',
            webLinkUrl: url,
          },
          { action: 'message', label: '이번 주 행사', messageText: '이번 주 행사' },
        ],
        buttonLayout: 'vertical',
      },
    };
  });

  const guideParts = offers
    .map((offer) => {
      const lines = [];
      if (Array.isArray(offer.steps) && offer.steps.length) {
        lines.push(`[${offer.shortTitle || offer.title}] 예약 방법`);
        offer.steps.forEach((step, index) => {
          if (step) lines.push(`${index + 1}. ${step}`);
        });
      }
      if (Array.isArray(offer.notice) && offer.notice.length) {
        if (lines.length) lines.push('');
        for (const notice of offer.notice) {
          if (notice) lines.push(`· ${notice}`);
        }
      }
      return lines.join('\n');
    })
    .filter(Boolean);

  // 카카오 템플릿 outputs 는 최대 3개 — 카드 2장 + 안내 말풍선 1개.
  const outputs = cards.slice(0, 2);
  if (guideParts.length) outputs.push({ simpleText: { text: clamp(guideParts.join('\n\n'), 950) } });

  return { outputs, quickReplies: menuOf() };
}

function hoursTemplate(data) {
  const store = data.store || {};
  const lines = [`${store.name || '매장'} 영업시간 안내`, ''];
  if (store.hours) lines.push(`· 영업시간: ${store.hours}`);
  if (store.closedDays) lines.push(`· 정기 휴무: ${store.closedDays}`);
  if (store.holidayNote) lines.push(`· ${store.holidayNote}`);
  if (!store.hours && !store.closedDays) {
    lines.push('영업시간 정보가 아직 등록되지 않았어요.');
    if (store.phone) lines.push(`문의: ${store.phone}`);
  }
  return simpleText(lines.join('\n'));
}

function locationTemplate(data) {
  const store = data.store || {};
  const lines = [`${store.name || '매장'} 위치 안내`, ''];
  if (store.address) lines.push(`· 주소: ${store.address}`);
  if (store.addressHint) lines.push(`· 찾아오는 길: ${store.addressHint}`);
  if (store.parking) lines.push(`· 주차: ${store.parking}`);

  if (!store.address && !store.addressHint) {
    lines.push('위치 정보가 아직 등록되지 않았어요.');
    if (store.phone) lines.push(`문의: ${store.phone}`);
    return simpleText(lines.join('\n'));
  }

  const buttons = [];
  if (usableUrl(store.mapUrl)) {
    buttons.push({ action: 'webLink', label: '지도로 보기', webLinkUrl: String(store.mapUrl).trim() });
  }
  if (store.phone) {
    buttons.push({ action: 'phone', label: '전화하기', phoneNumber: String(store.phone) });
  }

  if (!buttons.length) return simpleText(lines.join('\n'));

  return {
    outputs: [
      {
        textCard: {
          title: clamp(`${store.name || '매장'} 위치`, 50),
          description: clamp(lines.slice(2).join('\n'), 400),
          buttons: buttons.slice(0, 2),
          buttonLayout: 'vertical',
        },
      },
    ],
    quickReplies: menuOf(),
  };
}

function contactTemplate(data) {
  const store = data.store || {};
  if (!store.phone) {
    return simpleText('전화번호가 아직 등록되지 않았어요. 가게 정보에 phone 을 채워 주세요.');
  }
  return simpleText(
    [`${store.name || '매장'} 연락처`, '', `· 전화: ${store.phone}`, store.kakaoChannel ? `· 카카오톡 채널: ${store.kakaoChannel}` : '']
      .filter(Boolean)
      .join('\n'),
  );
}

function faqTemplate(item) {
  const lines = [item.q ? `Q. ${item.q}` : '자주 묻는 질문'];
  lines.push('');
  lines.push(item.a || '');
  return simpleText(lines.join('\n'));
}

/** 띄어쓰기·대소문자 무시한 비교용 문자열 */
function compact(text) {
  return normalize(text).replace(/\s+/g, '');
}

/**
 * 문장에 나온 행사 품목을 찾는다. (긴 이름이 걸린 품목이 앞에 온다)
 * 예: "삼겹살 얼마야?" → 한돈 삼겹살/오겹살/목심, 보리먹인 냉장삼겹살/목살
 */
function findEventItems(data, utterance) {
  const text = compact(utterance);
  if (!text) return [];
  // "사과드립니다" 같은 사과(사죄) 표현은 품목 '사과'로 잡지 않는다.
  if (/사과(드|하|해|좀|를|의)/.test(text)) return [];

  const found = [];
  for (const event of activeEvents(data)) {
    for (const item of eventItems(event)) {
      const keys = [item.name, item.shortName, ...(Array.isArray(item.aliases) ? item.aliases : [])]
        .filter(Boolean)
        .map(compact)
        .filter((key) => key.length >= 2);

      let score = 0;
      for (const key of keys) {
        if (text.includes(key)) score = Math.max(score, key.length);
      }
      if (score > 0) found.push({ event, item, score });
    }
  }

  return found.sort((a, b) => b.score - a.score).slice(0, 3);
}

/** 사전예약 상품(products) 이름을 콕 집은 질문을 찾는다. (한우 + 추가 사전예약 모두) */
function findReservationProducts(data, utterance) {
  const text = compact(utterance);
  if (!text) return [];

  const found = [];
  for (const offer of reservationOffers(data)) {
    for (const product of reservationProducts(offer)) {
      const keys = [product.name, ...(Array.isArray(product.aliases) ? product.aliases : [])]
        .filter(Boolean)
        .map(compact)
        .filter((key) => key.length >= 2);

      let score = 0;
      for (const key of keys) {
        if (text.includes(key)) score = Math.max(score, key.length);
      }
      if (score > 0) found.push({ product, offer, score });
    }
  }

  return found.sort((a, b) => b.score - a.score).slice(0, 2);
}

function reservationProductAnswerTemplate(data, matches) {
  const blocks = matches.map(({ product, offer }) => {
    const lines = [`🎁 ${product.name}`];
    const original = product.originalPrice ? ` (정상가 ${product.originalPrice})` : '';
    lines.push(`· 사전예약가: ${product.price || '매장 문의'}${original}`);
    if (offer.condition) lines.push(`· ${offer.condition}`);

    const schedule = [];
    if (offer.orderPeriod) schedule.push(`접수 ${offer.orderPeriod}`);
    if (offer.pickupDate) schedule.push(`수령 ${offer.pickupDate}`);
    if (schedule.length) {
      lines.push('');
      lines.push(`📅 ${schedule.join(' · ')}`);
    }
    lines.push('오픈채팅방에서 사전예약하시면 됩니다.');
    return lines.join('\n');
  });
  return simpleText(blocks.join('\n\n'));
}

function itemAnswerBlock(event, item) {
  const lines = [`${item.name}${item.spec ? ` (${item.spec})` : ''}`];
  if (item.originalPrice && item.salePrice) {
    lines.push(`· 정가 ${item.originalPrice} → 행사가 ${item.salePrice}`);
  } else if (itemPriceText(item)) {
    lines.push(`· ${itemPriceText(item)}`);
  }
  if (item.condition) {
    lines.push(`· 결제 조건: ${item.condition}`);
    if (/행사카드/.test(item.condition) && event.payment?.card) {
      lines.push(`  · ${event.payment.card}`);
    } else if (/멤버십/.test(item.condition) && event.payment?.membership) {
      lines.push(`  · ${event.payment.membership}`);
    }
  }
  if (item.period) lines.push(`· 적용 기간: ${item.period}`);
  if (item.note) lines.push(`· ${item.note}`);
  return lines.join('\n');
}

/** 품목을 콕 집은 질문 — 가격·결제 조건을 데이터 그대로 답한다. */
function itemAnswerTemplate(data, matches) {
  const blocks = matches.map(({ event, item }) => itemAnswerBlock(event, item));
  const dates = [...new Set(matches.map(({ event }) => event.dateRange).filter(Boolean))];
  if (dates.length) blocks.push(`📅 행사 기간: ${dates.join(' / ')}`);
  return simpleText(blocks.join('\n\n'));
}

/** "행사 품목" — 품목 전체 목록 */
function eventItemsTemplate(data) {
  const events = activeEvents(data).filter((event) => eventItems(event).length);
  if (!events.length) return eventTemplate(data);

  const text = events.map(eventItemsText).filter(Boolean).join('\n\n');
  return simpleText(clamp(text, 950));
}

// ---------------------------------------------------------------------------
// 5. 질문 분류 (LLM 없이 답할 수 있는 것 먼저)
// ---------------------------------------------------------------------------

function detectIntent(utterance) {
  const text = normalize(utterance);
  if (!text) return 'greeting';
  if (/^(안녕|하이|헬로|반가|hi|hello|ㅎㅇ|어떻게|처음)/.test(text)) return 'greeting';
  if (/(품목|품목 ?목록|상품 ?목록|전체 ?(품목|상품)|행사 ?상품|뭐 ?팔|뭘 ?팔)/.test(text)) return 'items';
  // 토요·화요 사전예약처럼 행사 단어가 없어도 행사/할인 표현에 섞이지 않게 먼저 본다.
  if (/(토스 ?페이스페이|한우|화요 ?사전 ?예약|화요 ?특가|화요 ?특별전|토요 ?사전 ?예약|토요 ?특가|토요 ?특별전)/.test(text)) return 'reservation';
  if (/(이번 ?주|금주|행사|이벤트|특가|할인|신메뉴|팝업|단독)/.test(text)) return 'event';
  if (/(사전 ?예약|예약|오픈 ?채팅|오픈톡|오픈카톡|줄 ?서|대기)/.test(text)) return 'reservation';
  if (/(영업|몇 ?시|오픈 ?시간|닫|마감|휴무|브레이크|쉬는 ?날)/.test(text)) return 'hours';
  if (/(위치|주소|어디|오시는|찾아|주차|역|지도)/.test(text)) return 'location';
  if (/(전화|연락|번호|문의처)/.test(text)) return 'contact';
  return null;
}

function matchFaq(data, utterance) {
  const text = normalize(utterance);
  const tokens = text.split(/[^0-9a-z가-힣]+/).filter(Boolean);
  const list = Array.isArray(data.faq) ? data.faq : [];
  let best = null;
  let bestScore = 0;

  for (const item of list) {
    if (!item) continue;
    const keys = [...(Array.isArray(item.keywords) ? item.keywords : []), item.q]
      .filter(Boolean)
      .map((key) => normalize(key))
      .filter(Boolean);

    let score = 0;
    for (const key of keys) {
      if (key.length < 2 || !text.includes(key)) continue;
      score += key.length >= 4 ? 2 : 1;
      // 낱말 단위로 딱 맞으면 가산 (예: "아이" 가 "아이스" 에 걸리는 것을 줄인다)
      if (tokens.includes(key)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return bestScore >= 2 ? best : null;
}

/**
 * LLM 없이 만들 수 있는 응답이면 template 을, 아니면 null 을 돌려준다.
 */
function buildLocalTemplate(data, utterance) {
  // 품목 이름을 콕 집은 질문은 가격·결제 조건을 정확히 답한다. ("삼겹살 얼마야?", "딸기 할인카드 뭐야?")
  const itemMatches = findEventItems(data, utterance);
  // 사전예약 상품 이름을 콕 집은 질문도 가격·수령일을 정확히 답한다. ("차돌박이 얼마야?", "하남오징어 얼마야?")
  const productMatches = findReservationProducts(data, utterance);

  // 행사 품목과 사전예약 상품이 짧은 이름을 함께 가질 때(예: 행사 '손질오징어'의 별칭 '오징어' vs 사전예약 '하남오징어')는
  // 손님이 더 길게 정확히 부른 쪽을 고른다. 길이가 같으면 기존처럼 행사 품목을 먼저 답한다.
  if (itemMatches.length && productMatches.length) {
    const itemScore = itemMatches[0].score || 0;
    const productScore = productMatches[0].score || 0;
    if (productScore > itemScore) return reservationProductAnswerTemplate(data, productMatches);
    return itemAnswerTemplate(data, itemMatches);
  }
  if (itemMatches.length) return itemAnswerTemplate(data, itemMatches);
  if (productMatches.length) return reservationProductAnswerTemplate(data, productMatches);

  const intent = detectIntent(utterance);
  if (intent === 'greeting') return greetingTemplate(data);
  if (intent === 'items') return eventItemsTemplate(data);
  if (intent === 'event') return eventTemplate(data);
  if (intent === 'reservation') return reservationTemplate(data, utterance);
  if (intent === 'hours') return hoursTemplate(data);
  if (intent === 'location') return locationTemplate(data);
  if (intent === 'contact') return contactTemplate(data);

  const faq = matchFaq(data, utterance);
  if (faq) return faqTemplate(faq);

  return null;
}

// ---------------------------------------------------------------------------
// 6. 자유 질문 → Gemini(기본) 또는 OpenAI
// ---------------------------------------------------------------------------

const memory = new Map(); // userKey -> [{ role, content }]

function historyOf(userKey) {
  return memory.get(userKey) || [];
}

function remember(userKey, role, content) {
  const turns = historyOf(userKey).slice();
  turns.push({ role, content: clamp(content, 600) });
  while (turns.length > MEMORY_TURNS * 2) turns.shift();
  memory.set(userKey, turns);

  // 오래된 손님부터 정리
  while (memory.size > MEMORY_MAX_USERS) {
    const oldest = memory.keys().next().value;
    memory.delete(oldest);
  }
}

function buildSystemPrompt(data) {
  const store = data.store || {};
  const info = {
    store,
    events: activeEvents(data),
    reservation: {
      title: data.reservation?.title,
      condition: data.reservation?.condition,
      description: data.reservation?.description,
      openChatUrl: openChatUrl(data) || '(아직 등록되지 않음)',
      orderPeriod: data.reservation?.orderPeriod,
      pickupDate: data.reservation?.pickupDate,
      products: data.reservation?.products,
      additional: data.reservation?.additional,
      steps: data.reservation?.steps,
      notice: data.reservation?.notice,
    },
    faq: data.faq,
  };

  return [
    `너는 "${store.name || '매장'}" 카카오톡 채널의 상담 도우미다.`,
    '아래 [가게 정보]에 적힌 내용만 근거로 답한다.',
    '',
    '규칙:',
    '1. 가게 정보에 없는 내용은 절대 지어내지 않는다. 모르면 "그 부분은 제가 확인하지 못했어요"라고 말하고 매장 전화번호로 문의를 안내한다.',
    '2. 가격, 날짜, 시간, 주소, 링크는 적힌 그대로만 말한다. 추측해서 바꾸거나 만들어 내지 않는다.',
    '3. 행사 안내는 [가게 정보]의 events 중 isActive 가 true 인 것만 말한다.',
    '4. 답변은 3~5문장의 정중한 존댓말. 이모지는 최대 1개. 마크다운(**, ##, 목록 기호) 없이 카카오톡 말풍선에 어울리게 쓴다.',
    '5. 오픈채팅 링크는 "오픈채팅방에서 예약할 수 있다"고 안내만 하고 URL을 길게 나열하지 않는다. (말풍선 아래 버튼으로 안내된다)',
    '6. 손님이 인사만 하면 짧게 인사하고 무엇을 도와드릴지 묻는다.',
    '7. 손님이 화를 내거나 항의하면 사과하고, 매장 전화번호로 연결해 드린다고 안내한다.',
    '8. 행사 품목 가격·결제 조건을 물으면 events[].items 에서 그 품목을 찾아 정가(originalPrice)와 행사가(salePrice)를 함께 말하고, 결제 조건(condition)과 적용 기간(period)을 반드시 밝힌다. 예: 행사카드 결제 / GS ALL 멤버십 20% 할인.',
    '9. 같은 이름의 품목이 여러 개면(예: 한돈 삼겹살 500g 행사카드 / 보리먹인 냉장삼겹살 1kg GS ALL 멤버십) 규격과 결제 조건을 구분해 함께 안내한다.',
    '10. 사전예약 상품을 물으면 reservation.products(또는 reservation.additional[].products)의 이름·가격과 그 사전예약의 접수 기간(orderPeriod)·수령일(pickupDate)·참여 조건(condition)을 그대로 안내한다.',
    '',
    '[가게 정보]',
    JSON.stringify(info, null, 1),
  ].join('\n');
}

async function askOpenAI(data, userKey, utterance, timeoutMs) {
  if (!OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY 가 설정되지 않았습니다');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const body = {
    model: OPENAI_MODEL,
    temperature: 0.3,
    messages: [
      { role: 'system', content: buildSystemPrompt(data) },
      ...historyOf(userKey),
      { role: 'user', content: utterance },
    ],
  };

  try {
    const response = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`OpenAI ${response.status}: ${clamp(detail, 300)}`);
    }

    const json = await response.json();
    const answer = json?.choices?.[0]?.message?.content;
    if (typeof answer !== 'string' || !answer.trim()) {
      throw new Error('OpenAI 응답에 답변 텍스트가 없습니다');
    }
    return answer.trim();
  } finally {
    clearTimeout(timer);
  }
}

/** 대화 기록 → Gemini contents (user/model 교대, 같은 역할은 한 턴으로 합침) */
function geminiContents(userKey, utterance) {
  const turns = historyOf(userKey)
    .map((turn) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      text: String(turn.content || '').trim(),
    }))
    .filter((turn) => turn.text);
  turns.push({ role: 'user', text: String(utterance || '').trim() });

  const contents = [];
  for (const turn of turns) {
    const last = contents[contents.length - 1];
    if (last && last.role === turn.role) {
      last.parts[0].text += `\n${turn.text}`;
    } else {
      contents.push({ role: turn.role, parts: [{ text: turn.text }] });
    }
  }
  // Gemini 는 첫 턴이 user 여야 한다. (기억을 오래된 것부터 잘라내면 model 이 맨 앞에 올 수 있음)
  while (contents.length && contents[0].role !== 'user') contents.shift();
  return contents;
}

/** Gemini REST — systemInstruction + contents(user/model) + generationConfig */
async function askGemini(data, userKey, utterance, timeoutMs) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY 가 설정되지 않았습니다');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt(data) }] },
    contents: geminiContents(userKey, utterance),
    generationConfig: {
      temperature: 0.3,
      // Gemini 3 계열은 생각(thought) 토큰도 maxOutputTokens 에서 함께 쓴다.
      // 1024 로 두면 질문 1건(가게 정보 약 4,000토큰)에서 생각이 950토큰가량을
      // 써 버려 답변이 문장 중간에 잘린다(finishReason MAX_TOKENS). 여유를 두고 4096.
      maxOutputTokens: 4096,
    },
  };

  try {
    const response = await fetch(
      `${GEMINI_BASE_URL}/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Gemini ${response.status}: ${clamp(detail, 300)}`);
    }

    const json = await response.json();
    const blockReason = json?.promptFeedback?.blockReason;
    if (blockReason) throw new Error(`Gemini 응답이 차단되었습니다 (${blockReason})`);

    const parts = json?.candidates?.[0]?.content?.parts || [];
    const answer = parts
      .filter((part) => part && part.thought !== true && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
    if (!answer) throw new Error('Gemini 응답에 답변 텍스트가 없습니다');
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

async function askLLM(data, userKey, utterance, timeoutMs) {
  if (LLM.provider === 'gemini') return askGemini(data, userKey, utterance, timeoutMs);
  if (LLM.provider === 'openai') return askOpenAI(data, userKey, utterance, timeoutMs);
  throw new Error('AI 키가 설정되지 않았습니다 (GEMINI_API_KEY 또는 OPENAI_API_KEY)');
}

/** 자유 질문 → 말풍선 template (대화 기억도 여기서 남긴다) */
async function answerWithLLM(data, userKey, utterance, timeoutMs) {
  const answer = await askLLM(data, userKey, utterance, timeoutMs);
  remember(userKey, 'user', utterance);
  remember(userKey, 'assistant', answer);
  console.log(`[llm] ${LLM.provider}/${LLM.model} ok (${answer.length}자) ← "${clamp(utterance, 60)}"`);
  return simpleText(answer);
}

/** AI 를 쓸 수 없을 때(키 없음 / 오류)의 안내 말풍선 */
function unknownTemplate(data, reason) {
  const store = data.store || {};
  const lines = [
    data.fallback?.unknownAnswer ||
      '말씀하신 내용은 제가 확인하지 못했어요. 편하게 다시 물어봐 주세요.',
  ];
  if (reason === 'no-key') {
    lines.push('');
    lines.push('(AI 답변 기능이 아직 설정되지 않아 자주 묻는 질문 위주로 안내하고 있어요.)');
  }
  if (store.phone) lines.push(`자세한 내용은 매장(${store.phone})으로 문의해 주세요.`);
  return simpleText(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// 7. 콜백 전송 (카카오 5초 제한 회피)
// ---------------------------------------------------------------------------

async function sendCallback(callbackUrl, template) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALLBACK_TIMEOUT_MS);
  try {
    const response = await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '2.0', template }),
      signal: controller.signal,
    });
    const text = await response.text().catch(() => '');
    let info = {};
    try {
      info = JSON.parse(text);
    } catch {
      // 응답이 JSON 이 아니어도 상태 코드는 남긴다
    }
    console.log(
      `[callback] HTTP ${response.status} status=${info.status || '-'} taskId=${info.taskId || '-'} ${info.message || ''}`.trim(),
    );
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 8. 간단한 사용량 제한 (한 사람이 몰아서 보내 AI 비용·무료 한도가 새는 것 방지)
// ---------------------------------------------------------------------------

const rateWindows = new Map(); // userKey -> { start, count }

function allowRequest(userKey) {
  const now = Date.now();
  const window = rateWindows.get(userKey);

  if (!window || now - window.start > 60_000) {
    rateWindows.set(userKey, { start: now, count: 1 });
    cleanupRateWindows(now);
    return true;
  }

  window.count += 1;
  return window.count <= RATE_LIMIT_PER_MIN;
}

function cleanupRateWindows(now) {
  if (rateWindows.size < 1000) return;
  for (const [key, window] of rateWindows) {
    if (now - window.start > 60_000) rateWindows.delete(key);
  }
}

// ---------------------------------------------------------------------------
// 9. HTTP 서버
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// 헬스체크: 무료 호스팅 잠들기 방지용으로 이 주소를 주기적으로 호출하면 된다.
app.get('/health', (_req, res) => {
  let data = null;
  try {
    data = getStoreInfo();
  } catch {
    // 데이터 문제와 무관하게 프로세스 상태는 알려 준다
  }
  res.json({
    status: 'ok',
    service: 'kakao-channel-bot',
    store: data?.store?.name || null,
    llm: {
      configured: LLM.configured,
      provider: LLM.provider,
      model: LLM.model,
    },
    activeEvents: data ? activeEvents(data).length : null,
    uptimeSec: Math.round(process.uptime()),
    now: new Date().toISOString(),
  });
});

app.get('/', (_req, res) => {
  res
    .type('text/plain; charset=utf-8')
    .send(
      [
        '카카오톡 채널 챗봇 스킬 서버',
        '',
        'GET  /health       상태 확인',
        'POST /kakao/skill  카카오 스킬 엔드포인트',
      ].join('\n'),
    );
});

// 카카오 스킬 엔드포인트
app.post('/kakao/skill', async (req, res) => {
  const startedAt = Date.now();
  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const userRequest = payload.userRequest || {};
  const utterance = typeof userRequest.utterance === 'string' ? userRequest.utterance : '';
  const userKey = String(userRequest.user?.id || 'unknown').slice(0, 70);
  const callbackUrl = usableUrl(userRequest.callbackUrl) ? userRequest.callbackUrl.trim() : '';

  let data;
  try {
    data = getStoreInfo();
  } catch (err) {
    console.error('[data]', err.message);
    res.json({
      version: '2.0',
      template: simpleText('가게 정보를 불러오지 못했어요. 매장으로 문의해 주세요.'),
    });
    return;
  }

  if (!allowRequest(userKey)) {
    console.log(`[skill] rate limited user=${userKey.slice(0, 12)}…`);
    res.json({
      version: '2.0',
      template: simpleText('메시지가 너무 빠르게 이어지고 있어요. 잠시 후 다시 말씀해 주세요.'),
    });
    return;
  }

  // 1) 정해진 질문은 LLM 없이 즉시 응답 (콜백을 켠 블록에서도 바로 답한다)
  const localTemplate = buildLocalTemplate(data, utterance);
  if (localTemplate) {
    console.log(`[skill] local "${clamp(utterance, 40)}" ${Date.now() - startedAt}ms`);
    res.json({ version: '2.0', template: localTemplate });
    return;
  }

  // 2) AI 키가 없으면 자유 질문에는 안내문으로 응답
  if (!LLM.configured) {
    console.log(`[skill] no-key fallback "${clamp(utterance, 40)}"`);
    res.json({ version: '2.0', template: unknownTemplate(data, 'no-key') });
    return;
  }

  // 3) 콜백이 있으면 즉시 useCallback 응답 후 백그라운드에서 답변 → callbackUrl 로 전송
  if (callbackUrl) {
    res.json({ version: '2.0', useCallback: true, data: { text: WAIT_TEXT } });

    answerWithLLM(data, userKey, utterance, LLM_TIMEOUT_MS)
      .then((template) => sendCallback(callbackUrl, template))
      .catch(async (err) => {
        console.error('[skill] AI 답변 실패:', err.message);
        const fallback = unknownTemplate(data, 'error');
        await sendCallback(callbackUrl, fallback).catch((callbackError) =>
          console.error('[callback] 전송 실패:', callbackError.message),
        );
      });

    console.log(`[skill] callback accepted "${clamp(utterance, 40)}" ${Date.now() - startedAt}ms`);
    return;
  }

  // 4) 콜백이 없으면 5초 안에 동기 응답 (제한을 넘기면 안내문으로 대체)
  try {
    const template = await answerWithLLM(data, userKey, utterance, SYNC_LLM_TIMEOUT_MS);
    console.log(`[skill] sync llm "${clamp(utterance, 40)}" ${Date.now() - startedAt}ms`);
    res.json({ version: '2.0', template });
  } catch (err) {
    console.error('[skill] 동기 AI 답변 실패:', err.message);
    res.json({ version: '2.0', template: unknownTemplate(data, 'error') });
  }
});

// 없는 경로
app.use((_req, res) => {
  res.status(404).json({ ok: false, error: 'not_found' });
});

// 잘못된 JSON 등 → 카카오가 읽을 수 있는 형태로 응답
app.use((err, _req, res, _next) => {
  console.error('[http]', err.message);
  if (res.headersSent) return;
  res.status(400).json({
    version: '2.0',
    template: simpleText('요청을 이해하지 못했어요. 잠시 후 다시 말씀해 주세요.'),
  });
});

// ---------------------------------------------------------------------------
// 10. 실행
// ---------------------------------------------------------------------------

let server = null;

if (require.main === module) {
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[boot] kakao-channel-bot listening on :${PORT}`);
    console.log(`[boot] llm=${LLM.configured ? `${LLM.provider}/${LLM.model}` : 'off(키 없음)'}`);
    if (!LLM.configured) {
      console.log(
        '[boot] GEMINI_API_KEY(권장·무료) 또는 OPENAI_API_KEY 가 없어 자유 질문은 안내문으로 응답합니다. .env 를 확인하세요.',
      );
    }
  });

  const shutdown = (signal) => {
    console.log(`[boot] ${signal} 수신 — 서버를 정리합니다`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  app,
  // 테스트에서 쓰는 내부 함수들
  buildLocalTemplate,
  buildSystemPrompt,
  detectIntent,
  matchFaq,
  getStoreInfo,
};
