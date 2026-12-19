# 카카오톡 채널 챗봇 (행사 안내 · 오픈채팅 사전예약 · 자유 질문)

매장 카카오톡 채널 1:1 채팅용 챗봇 서버입니다. 손님이 먼저 말을 걸면 답하고, **먼저 보내는 푸시(친구톡/알림톡)는 하지 않습니다.**

- 정해진 질문(이번 주 행사 / 사전예약 / 영업시간 / 위치 / FAQ)은 AI 없이 즉시 카드로 응답
- 그 밖의 질문은 Gemini(기본, 무료 티어) 또는 OpenAI가 `data/store-info.json` 내용만 근거로 답변
- 카카오 스킬 5초 제한은 **콜백(useCallback)** 으로 회피

## 빠른 시작

```bash
npm install
cp .env.example .env     # GEMINI_API_KEY 입력 (무료 발급, 카드 등록 불필요)
npm start                # http://localhost:3000
npm test                 # 실제 키 없이 전체 흐름 자체 점검
```

## 매주 할 일

`data/store-info.json` 의 `events`(행사)와 `reservation.openChatUrl`(오픈채팅 링크)만 수정 → GitHub에 commit → 자동 배포. 코드는 건드리지 않습니다.

**자세한 설치·배포·카카오 설정 방법은 [GUIDE.md](GUIDE.md) 를 보세요.**
