# 카카오톡 채널 챗봇 서버 — 만들고, 무료로 올리고, 매주 쓰는 방법

매장 카카오톡 채널의 **1:1 채팅**에 손님이 말을 걸면 답해 주는 챗봇입니다.
이 폴더의 코드는 그대로 서버에 올리면 되고, **매주 바뀌는 행사·오픈채팅방 링크는 `data/store-info.json` 파일만 고치면** 됩니다. 코드는 건드릴 필요가 없습니다.

- 정해진 질문(이번 주 행사 / 사전예약 / 영업시간 / 위치 / 자주 묻는 질문) → **AI 없이 즉시** 카드·버튼으로 답변 (빠르고 공짜)
- 그 밖의 자유 질문 → **Gemini**(기본, Google AI Studio 무료 티어) 또는 **OpenAI**(선택)가 `store-info.json` 내용을 근거로 답변 (없는 정보는 지어내지 않게 프롬프트에 명시)
- 손님이 먼저 말을 걸 때만 답합니다. **친구톡·알림톡 같은 푸시 발송은 하지 않습니다.**

---

## 0. 30초 요약

| 단계 | 하는 일 | 걸리는 시간 |
|---|---|---|
| 1 | **Gemini API 키 발급** (Google AI Studio, 카드 등록 없이 무료) | 5분 |
| 2 | (선택) 내 컴퓨터에서 `npm test`로 미리 점검 | 5분 |
| 3 | 이 폴더를 GitHub에 올리기 | 10분 |
| 4 | Render 무료 플랜에 배포 → `https://내서버.onrender.com` 주소 확보 | 10분 |
| 5 | 카카오톡 채널 만들기 → 챗봇 관리자센터에서 봇 만들고 스킬 연결 → 배포 | 30~60분 |
| 6 | 매주 `store-info.json`만 고쳐서 행사·예약 링크 교체 | 5분/주 |

---

## 1. 폴더 구조

```
kakao-channel-bot/
├── server.js               서버 본체 (헬스체크 + 카카오 스킬 + AI 답변 + 콜백)
├── package.json            실행/배포 설정 (의존성은 express 하나)
├── .env.example            환경변수 예시 (복사해서 .env 로 사용)
├── .gitignore              .env, node_modules 는 GitHub에 안 올라가게
├── data/
│   └── store-info.json     ★ 매주 고치는 파일 (가게 정보·행사·사전예약·FAQ)
└── test/
    └── local-test.js       자체 점검 스크립트 (npm test)
```

서버가 제공하는 주소는 두 개입니다.

| 주소 | 용도 |
|---|---|
| `GET /health` | 헬스체크. 무료 서버가 잠들지 않게 주기적으로 찔러 주는 주소이기도 합니다. |
| `POST /kakao/skill` | 카카오 봇 시스템이 호출하는 스킬 엔드포인트. 챗봇 관리자센터에 등록할 주소. |

---

## 2. 동작 흐름

```
손님: "이번 주 행사 뭐 있어요?"
   │
   ▼
카카오 봇 시스템 ──POST──▶ /kakao/skill
   │                        │
   │                        ├─ ① 정해진 질문인가?
   │                        │   (행사/사전예약/영업시간/위치/FAQ)
   │                        │   → data/store-info.json 만으로 즉시 카드·버튼 응답 (0.01초, AI 비용 0원)
   │                        │
   │                        └─ ② 자유 질문인가?
   │                            ├─ 블록에 '콜백'이 켜져 있음(callbackUrl 있음)
   │                            │   → 곧바로 "확인해서 알려드릴게요" 응답
   │                            │   → 백그라운드에서 AI 호출 (Gemini 기본 / OpenAI 선택)
   │                            │   → 완성된 답변을 callbackUrl 로 POST (손님에게 마지막 말풍선)
   │                            └─ 콜백이 꺼져 있음
   │                                → 4.3초 안에 AI 답변을 만들어 바로 응답
   ▼
손님: 카드/텍스트 + [이번 주 행사] [사전예약] [영업시간] [위치·주차] 버튼
```

### 왜 콜백이 필요한가

카카오 스킬은 **응답을 5초 안에** 돌려줘야 하고 이 시간은 바꿀 수 없습니다. AI 답변은 보통 2~10초가 걸려서, 그냥 기다렸다 주면 간헐적으로 답이 사라집니다. 콜백을 켜면

1. 서버가 즉시 `{"version":"2.0","useCallback":true}` 로 "기다려 주세요"를 보내고,
2. 답이 완성되면 요청에 실려 온 `callbackUrl` 로 최종 말풍선을 POST 합니다.

`callbackUrl` 은 **5분간 유효하고 딱 한 번만** 쓸 수 있습니다(진행 상황을 여러 번 보내는 스트리밍은 불가). 그래서 서버는 답변을 한 번에 완성해서 보냅니다.

> 이 서버는 **정해진 질문에는 콜백을 쓰지 않고 바로 답합니다.** 콜백을 켠 블록이어도 마찬가지입니다(카카오는 콜백을 "필요할 때 쓰는 옵션"으로 두고, 바로 응답해도 그대로 받아 줍니다). 그래서 메뉴 버튼을 누르면 "기다려 주세요" 없이 즉시 카드가 뜹니다.

---

## 3. 준비물

| 준비물 | 설명 | 비용 |
|---|---|---|
| 카카오 계정 + 카카오비즈니스 가입 | 챗봇 관리자센터를 쓰기 위한 기본 | 무료 |
| 카카오톡 채널 | 손님이 1:1 채팅을 거는 그 채널 | 무료 |
| GitHub 계정 | 코드를 올려 두면 호스팅이 자동으로 가져갑니다 | 무료 |
| **Gemini API 키** | 자유 질문 답변용. Google AI Studio에서 **카드 등록 없이 무료** 발급. 무료 티어 한도 안에서 비용 0원 | 무료 |
| (선택) OpenAI API 키 | Gemini 대신 OpenAI를 쓰고 싶을 때만. ChatGPT Plus와 별개이고, 선불 크레딧을 충전해야 합니다(최소 $5) | 사용한 만큼 |
| Render 계정 | 무료 웹 서비스. **카드 등록 없이** 가입 가능 | 무료 |
| (대안) Cloudtype 계정 | 국내 서비스. 무료지만 **카드 등록이 필요**하고 **매일 1회 서버가 멈춥니다** | 무료 |

---

## 4. 1단계 — Google AI Studio에서 무료 Gemini API 키 발급

Gemini는 Google의 AI이고, **Google AI Studio**에서 API 키를 **카드 등록 없이 무료**로 받을 수 있습니다. 챗봇의 자유 질문 답변은 이 키 하나로 동작합니다.

### 4-1. 키 발급 (5분)

1. <https://aistudio.google.com/apikey> 에 접속해 Google 계정으로 로그인합니다. (일반 Gmail 계정이면 됩니다)
2. **API 키 만들기**(Create API key) → 프로젝트를 고르거나 새로 만듭니다. (처음이면 자동으로 하나 만들어집니다)
3. 만들어진 키(`AIza...` 로 시작)를 복사합니다.
   - 이 화면은 나중에 다시 열 수 있으니, 키를 잃어버리면 같은 곳에서 새로 만들면 됩니다.
4. `.env`(로컬) 또는 호스팅의 환경변수에 넣습니다.

   ```
   GEMINI_API_KEY=AIza...
   GEMINI_MODEL=gemini-3-flash-preview
   ```

> **카드 등록이 필요 없습니다.** 무료 티어는 결제 수단을 넣지 않아도 바로 호출됩니다. (유료로 올리려면 나중에 Google Cloud에 결제 계정을 연결하면 됩니다)

### 4-2. 무료 티어 한도 — 어디까지 공짜인가

무료 티어는 **모델별로 분당(RPM)·분당 입력 토큰(TPM)·하루(RPD) 한도**가 있고, 하나라도 넘으면 `429 RESOURCE_EXHAUSTED` 오류가 납니다. 하루 한도는 **태평양 시간 자정**에 초기화됩니다.

무료 티어 한도는 Google이 공식 표로 고정해 두지 않고 **프로젝트의 AI Studio 화면(Rate limits)에 표시되는 값**이 기준입니다. 아래 표의 숫자는 2026년 11월 무료 프로젝트에서 확인된 예시입니다.

| 모델 | 분당 요청 | 분당 입력 토큰 | 하루 요청 | 이 챗봇에 맞는 경우 |
|---|---|---|---|---|
| `gemini-3-flash-preview` (기본) | 5회 수준 | 250,000 | **20회** 수준 | 답변 품질 우선, 하루 자유 질문 20건 이하 |
| `gemini-3.5-flash-lite` | 10~15회 수준 | 250,000 | **500회** 수준 | 질문이 많은 매장, 한도가 넉넉해야 할 때 |

- 한도는 **프로젝트 단위**입니다. 같은 프로젝트에서 키를 여러 개 만들어도 하루 한도를 나눠 씁니다.
- 이 챗봇의 자유 질문 1건은 입력 약 2,000토큰이라, 분당 토큰 한도에는 거의 걸리지 않습니다. 실제로 걸리는 것은 **분당 요청 수·하루 요청 수**입니다.
- 정해진 질문(행사·사전예약·영업시간·위치·FAQ)은 AI를 쓰지 않으므로 **한도와 무관**합니다.
- 한도에 자주 걸리면 `.env` 의 `GEMINI_MODEL` 을 `gemini-3.5-flash-lite` 로 바꾸세요.
- ⚠️ `gemini-3.8-flash` 는 2026-12-19 실호출에서 503(과부하)·시간 초과로 응답하지 않아 **기본값에서 뺐습니다**. 기본값은 실호출 200 OK를 확인한 `gemini-3-flash-preview` 입니다.
- 내 프로젝트의 실제 한도는 <https://aistudio.google.com> 의 Rate limits 화면에서 확인합니다. 공식 안내: <https://ai.google.dev/gemini-api/docs/rate-limits>

### 4-3. 무료 티어는 입력 내용이 Google 제품 개선에 쓰입니다

무료 티어(Unpaid Services)로 보낸 **질문과 답변, 시스템 프롬프트(가게 정보)** 는 Google이 제품·머신러닝 개선에 사용할 수 있고, 품질 확인을 위해 **사람 검토자가 읽을 수** 있습니다. (Google 계정·API 키와 분리해서 처리한다고 안내합니다)

- 이 챗봇이 보내는 것은 **가게 정보(행사·가격·영업시간)** 와 **손님이 친 문장**뿐입니다. 이름·전화번호·주민번호 같은 개인정보는 보내지 않습니다.
- 손님에게 "AI가 답변을 만든다"는 점을 채널 소개 등에 적어 두면 더 투명합니다.
- **개인정보·민감정보가 오가면 안 되는 경우**에는 무료 티어 대신 유료(Paid) 티어를 쓰세요. 유료 티어는 입력·출력을 제품 개선에 쓰지 않습니다.
- 자세한 약관: <https://ai.google.dev/gemini-api/terms>

### 4-4. 모델 바꾸기

`.env`(또는 호스팅 환경변수)의 `GEMINI_MODEL` 만 고치면 됩니다.

- `gemini-3-flash-preview` — 기본값. 2026-12-19 이 계정에서 실호출(HTTP 200) 확인. 한도는 AI Studio Rate limits 화면 확인.
- `gemini-3.5-flash-lite` — 가벼운 대안. 2026-12-19 실호출(HTTP 200) 확인. 질문이 많은 매장에 권장.
- `gemini-3.8-flash` — 모델 목록에는 있으나 2026-12-19 호출에서 503·시간 초과로 실패해 기본값에서 뺐습니다.
- 모델 목록과 요금: <https://ai.google.dev/gemini-api/docs/pricing>

### 4-5. OpenAI를 쓰고 싶다면 (대안)

Gemini 대신 OpenAI를 쓰고 싶을 때만 아래를 진행합니다. **둘 다 설정하면 Gemini가 우선**이고, `LLM_PROVIDER=openai` 로 바꾸면 OpenAI를 씁니다.

1. <https://platform.openai.com> 로그인(또는 가입) → **API keys** → **Create new secret key** → 키(`sk-...`)를 복사합니다. (창을 닫으면 다시 볼 수 없습니다)
2. **Billing** 에서 결제 수단을 등록하고 크레딧을 충전합니다(최소 $5). API는 ChatGPT 구독과 별도로 **선불 크레딧**에서 차감됩니다.
3. **Limits** 에서 월 지출 한도를 걸어 둡니다. (예: $5)
4. 환경변수에 넣습니다.

   ```
   OPENAI_API_KEY=sk-...
   OPENAI_MODEL=gpt-4o-mini
   LLM_PROVIDER=openai
   ```

   - ⚠️ OpenAI가 **2027-01-14에 `gpt-4o-mini`, `gpt-4.1-mini` 서비스를 종료**한다고 공지했습니다. 그 이후에는 후속 모델(예: `gpt-6-luna`)로 바꿔 주세요.
   - 모델별 요금은 <https://platform.openai.com/docs/pricing> 에서 확인하세요.

---

## 5. 2단계 — 내 컴퓨터에서 먼저 확인하기 (선택이지만 권장)

Node.js 18 이상이 필요합니다(`node -v` 로 확인).

```bash
cd kakao-channel-bot
npm install

cp .env.example .env      # 윈도우는 copy .env.example .env
# .env 를 열어 GEMINI_API_KEY=AIza... 를 채웁니다 (OpenAI를 쓸 때는 OPENAI_API_KEY)

npm start
# [boot] kakao-channel-bot listening on :3000
```

다른 터미널에서:

```bash
# 1) 헬스체크
curl http://localhost:3000/health

# 2) 행사 안내 (AI 없이 즉시 카드 응답)
curl -X POST http://localhost:3000/kakao/skill \
  -H "Content-Type: application/json" \
  -d '{"userRequest":{"utterance":"이번 주 행사","user":{"id":"test-user"}}}'

# 3) 자유 질문 (AI 응답, 콜백 없이 동기)
curl -X POST http://localhost:3000/kakao/skill \
  -H "Content-Type: application/json" \
  -d '{"userRequest":{"utterance":"크림 떡볶이 맛은 어때요?","user":{"id":"test-user"}}}'
```

자동 점검은 이렇게 돌립니다. **실제 AI 키 없이도** 가짜 Gemini·OpenAI 서버와 가짜 콜백 수신기로 전체 흐름을 확인합니다.

```bash
npm test
# 결과: 145개 통과, 0개 실패
```

점검 항목: 헬스체크(provider·model 표시), 행사 카드, 사전예약 링크 버튼, FAQ 매칭, 콜백 없이 즉시 응답, `useCallback` + `callbackUrl` 최종 답변, 대화 기억(user/model 역할 포함), AI 오류 시 안내문, 잘못된 JSON 처리, `store-info.json` 문법 오류 시 복원력, **Gemini 요청 포맷(`x-goog-api-key`·`systemInstruction`·`contents`)**, **Gemini/OpenAI 우선순위(`LLM_PROVIDER`)**.

확인이 끝나면 `Ctrl+C` 로 서버를 끕니다. (배포에는 `.env` 가 올라가지 않으므로, 호스팅 화면에서 환경변수로 다시 넣어야 합니다.)

---

## 6. 3단계 — GitHub에 올리기

호스팅은 GitHub 저장소를 보고 배포합니다.

**방법 A — 웹에서 바로 (git을 몰라도 됨)**

1. <https://github.com/new> → Repository name `kakao-channel-bot` → **Private** 선택 → Create repository.
2. **uploading an existing file** 링크 → 이 폴더의 파일을 끌어다 놓습니다.
   - 올릴 것: `server.js`, `package.json`, `.env.example`, `.gitignore`, `data/store-info.json`, `test/local-test.js`, `GUIDE.md`
   - **올리면 안 되는 것: `.env`(API 키), `node_modules/`** — `.gitignore` 가 막아 주지만, 끌어다 놓을 때 폴더째 넣지 않도록 주의하세요.
3. Commit changes.

**방법 B — 터미널에서**

```bash
cd kakao-channel-bot
git init
git add .
git commit -m "카카오 채널 챗봇 서버"
git branch -M main
git remote add origin https://github.com/<내계정>/kakao-channel-bot.git
git push -u origin main
```

> 나중에 행사를 바꿀 때도 이 저장소의 `data/store-info.json` 만 수정해서 commit 하면 됩니다(4단계에서 자동 배포를 켭니다).

---

## 7. 4단계 — 무료 배포 (권장: Render)

### 왜 Render를 먼저 권하는가

| | Render 무료 | Cloudtype 무료 |
|---|---|---|
| 카드 등록 | **불필요** | 필요 |
| 잠들 때 | 15분 무접속 시 잠들고, **요청이 오면 자동으로 깨어남**(약 1분) | **매일 1회 자동 중지 → 대시보드에서 직접 다시 시작해야 함** |
| 시간 제한 | 월 750 인스턴스 시간(한 서비스면 한 달 내내 가능) | 1GB 메모리, 서비스 4개, 트래픽 10GB/월 |
| HTTPS 주소 | 자동 발급 (`https://이름.onrender.com`) | 자동 발급 |

챗봇은 손님이 언제 말을 걸지 모르기 때문에, **스스로 깨어나는 Render**가 운영에 훨씬 편합니다. Cloudtype은 무료 플랜이 매일 멈춰서, 아침에 직접 다시 켜야 합니다(아래 7-B 참고).

### 7-A. Render 배포 순서

1. <https://render.com> 가입 (GitHub 계정으로 로그인하면 편합니다).
2. 대시보드에서 **New +** → **Web Service**.
3. **Connect a repository** → 방금 만든 `kakao-channel-bot` 저장소 선택 → **Connect**.
4. 아래처럼 설정합니다.

   | 항목 | 값 |
   |---|---|
   | Name | `kakao-channel-bot` (주소가 `https://kakao-channel-bot.onrender.com` 처럼 됩니다) |
   | Region | **Singapore** (한국에서 가장 가깝습니다) |
   | Branch | `main` |
   | Root Directory | (비워 둠 — 저장소 루트에 `package.json` 이 있음) |
   | Runtime | `Node` |
   | Build Command | `npm install` |
   | Start Command | `npm start` |
   | Instance Type | **Free** |
   | Health Check Path | `/health` |

5. **Environment Variables** 에서 추가:

   | Key | Value |
   |---|---|
   | `GEMINI_API_KEY` | `AIza...` (4단계에서 만든 키) |
   | `GEMINI_MODEL` | `gemini-3-flash-preview` (또는 `gemini-3.5-flash-lite`) |
   | `LLM_PROVIDER` | (비워 둠 = Gemini 자동 선택, OpenAI를 쓸 때만 `openai`) |

   - OpenAI를 쓸 때는 `GEMINI_API_KEY` 대신 `OPENAI_API_KEY`·`OPENAI_MODEL`·`LLM_PROVIDER=openai` 를 넣습니다. **둘 다 넣으면 Gemini가 우선**합니다.
   - `PORT` 는 Render가 자동으로 넣어 줍니다. **넣지 마세요.** (코드는 `process.env.PORT` 를 그대로 씁니다)
6. **Deploy Web Service** → 로그에서 `[boot] kakao-channel-bot listening on :10000` 과 `[boot] llm=gemini/gemini-3-flash-preview` 같은 줄이 보이면 성공입니다.
7. 발급된 주소로 확인:
   - `https://내서버.onrender.com/health` → `{"status":"ok", "llm":{"configured":true, "provider":"gemini", "model":"gemini-3-flash-preview"}}`
   - `llm.configured` 가 `false` 면 키가 안 들어간 것입니다. `llm.provider`·`llm.model` 로 어느 AI를 쓰는지, 어떤 모델인지 확인할 수 있습니다. Environment → 고친 뒤 **Manual Deploy → Deploy latest commit**.

> **스킬 주소는 `https://내서버.onrender.com/kakao/skill` 입니다.** (끝에 `/kakao/skill` 을 꼭 붙입니다)

### 무료 플랜의 함정 — 잠들면 첫 손님이 답을 못 받습니다

- Render 무료 웹 서비스는 **15분 동안 요청이 없으면 잠들고**, 다음 요청이 오면 **약 1분** 뒤에 깨어납니다.
- 그런데 카카오 스킬은 **5초** 안에 응답이 없으면 실패 처리합니다. 즉 **잠든 서버에 첫 메시지가 오면 그 손님은 답을 못 받습니다.** (콜백을 켜도 소용없습니다. 5초 안에 "기다려 주세요"조차 못 보내기 때문입니다.)
- 해결: **10분마다 `/health` 를 찔러 주는 무료 핑 서비스**를 붙입니다.
  - 예: <https://cron-job.org> 가입 → Create cronjob → URL `https://내서버.onrender.com/health` → 매 10분 → 저장.
  - UptimeRobot 같은 무료 모니터도 같은 방식으로 쓸 수 있습니다.
  - 핑을 10분마다 하면 한 서비스가 한 달 내내 깨어 있어도 월 750시간 안에 들어옵니다(한 달은 약 744시간). 다만 다른 서비스를 같이 쓰면 시간이 모자랄 수 있으니, Render 대시보드의 **Billing → Monthly Included Usage** 를 가끔 확인하세요.
  - 그래도 Render는 무료 서비스를 **예고 없이 재시작할 수 있습니다.** 잠깐의 끊김은 감수하는 것이 무료 플랜입니다.

### 7-B. 대안 — Cloudtype 배포 (국내 리전, 카드 등록 필요)

1. <https://cloudtype.io> 가입 → 카드 등록(무료 플랜도 카드 등록이 필요합니다).
2. 프로젝트 생성 → **+** → **GitHub 리포지토리 배포** → `kakao-channel-bot` 선택.
3. 언어/프레임워크: **Node.js**, 버전 **20** (코드는 18 이상이면 됩니다).
4. 설정:

   | 항목 | 값 |
   |---|---|
   | Port | `3000` (`PORT` 환경변수를 넣었다면 같은 값) |
   | Install Command | `npm install` |
   | Build Command | (비워 둠) |
   | Start Command | `npm start` |
   | Healthz | `/health` |
   | 리소스 유형 | **프리티어** |
   | 환경변수 | `GEMINI_API_KEY`, `GEMINI_MODEL` (OpenAI를 쓸 때는 `OPENAI_API_KEY`, `OPENAI_MODEL`, `LLM_PROVIDER=openai`) |

5. 배포 후 발급되는 `https://....cloudtype.app` 주소 + `/kakao/skill` 을 스킬 URL로 씁니다.

**Cloudtype 무료 플랜 주의점**

- **매일 1회 서비스가 자동 중지됩니다.** 다시 켜려면 대시보드에서 서비스의 **재생(▶) 버튼**을 눌러 직접 시작해야 합니다. 즉 **아침마다 직접 켜야 그날 챗봇이 동작합니다.** (자동 재시작이 없습니다)
- HTTP 타임아웃이 **1분**입니다. AI 답변이 1분을 넘길 일은 거의 없지만, 콜백 유효시간(5분)보다 짧다는 점은 기억해 두세요.
- 임시 디스크라 재시작하면 파일이 초기화됩니다. 이 서버는 파일에 쓰지 않으므로 문제 없습니다.
- 무료 트래픽 10GB/월, 네트워크 5Mbps 수준입니다.

> 그 밖의 선택지(Fly.io, Railway, Vercel 등)도 있지만 무료 정책은 자주 바뀝니다. 새로 알아볼 때는 "무료 플랜 + 상시 구동 + HTTPS + Node 18+" 세 가지를 꼭 확인하세요.

---

## 8. 5단계 — 카카오톡 채널과 챗봇 연결

여기서부터는 카카오 화면 작업입니다. 순서만 지키면 어렵지 않습니다.

### 8-1. 카카오톡 채널 만들기 (이미 있으면 건너뜀)

1. <https://center-pf.kakao.com> 접속 → 카카오 계정 로그인 → **새 채널 만들기**.
2. 프로필 정보(채널 이름, 검색용 ID, 카테고리, 소개, 프로필 사진)를 입력하고 저장합니다.
   - 검색용 ID가 `@행복김밥성수` 같은 채널 주소가 됩니다.
3. 채널 관리자센터 → **채널 홈** 에서 **1:1 채팅** 기능이 켜져 있는지 확인합니다. (손님이 이 채팅으로 봇과 대화합니다)

> 오픈채팅방 사전예약 링크가 없다면: 카카오톡 앱 → 오픈채팅 → 방 만들기 → 방 설정에서 **링크 복사** → `https://open.kakao.com/o/...` 주소를 `store-info.json` 의 `reservation.openChatUrl` 에 넣습니다.

### 8-2. 챗봇 관리자센터 준비

1. <https://chatbot.kakao.com> 접속 (예전 주소 `i.kakao.com/openbuilder` 도 같은 화면으로 이동합니다. 문서상 이름은 **챗봇 관리자센터**입니다).
2. 처음이라면 **카카오비즈니스 가입** → 챗봇 관리자센터 회원 가입 절차를 진행합니다(무료).
3. **봇 만들기** → **카카오톡 챗봇** 선택 → 봇 이름 입력(예: `행복김밥 성수점`) → 생성.

### 8-3. 스킬 등록

1. 왼쪽 메뉴 **스킬** → **생성**.
2. 입력:

   | 항목 | 값 |
   |---|---|
   | 스킬명 | `행사안내_AI답변` |
   | 설명 | 매장 행사/예약 안내 및 자유 질문 응답 |
   | URL | `https://내서버.onrender.com/kakao/skill` |
   | Test URL | (비워 둠) |
   | 헤더값 | (비워 둠 — 이 서버는 인증 헤더를 쓰지 않습니다) |

3. 저장 후 **스킬 테스트** 로 확인할 수 있습니다. 파라미터 표에 `utterance` 비슷한 값을 넣고 **스킬 서버로 전송** → 응답 미리보기에 카드/텍스트가 보이면 성공입니다.
   - 여기서 400/500이 나오면 서버 로그(Render → Logs)와 주소 철자를 확인하세요.
   - **로컬(localhost) 주소는 등록할 수 없습니다.** 공인 HTTPS 주소만 됩니다.

### 8-4. 폴백 블록에 스킬 붙이기 (가장 중요한 단계)

손님이 무엇을 물어도 이 블록으로 흘러오게 만듭니다.

1. **시나리오** 화면 → 상단 **시나리오 설정**(또는 기본 시나리오) → **폴백 블록** 을 엽니다.
2. 블록 오른쪽 **파라미터 설정** → **스킬** 목록에서 방금 만든 `행사안내_AI답변` 선택.
3. **응답 설정** 에서 기본 말풍선 대신 **`스킬데이터로 사용`** 을 선택합니다. (스킬이 보내 준 JSON이 그대로 말풍선이 됩니다)
4. 블록 상세 오른쪽 위 **더보기(⋯)** → **Callback 설정**:
   - **활성화** 로 켭니다.
   - **응답 대기 메시지** 를 씁니다. 예: `네, 확인해서 바로 알려드릴게요. 잠시만 기다려 주세요 🙏`
   - (이 문구는 AI가 답을 만드는 동안 먼저 보이는 말풍선입니다. 정해진 메뉴 질문은 이 문구 없이 바로 답합니다.)
5. 저장.

> 폴백 블록은 "어떤 블록과도 매칭되지 않는 발화"를 받는 기본 블록입니다. 여기에 스킬을 달면 **손님이 무슨 말을 하든** 우리 서버가 받아서, 정해진 질문이면 즉시 카드로, 아니면 AI로 답합니다.

### 8-5. 웰컴 블록 (첫 인사)

1. **시나리오 설정 → 웰컴 블록** → 사용 **ON**.
2. 응답에 인사말과 안내 버튼을 넣습니다. 예:

   ```
   안녕하세요, 행복김밥 성수점입니다 🙌
   이번 주 단독 행사와 오픈채팅방 사전예약을 안내해 드려요.
   ```

   버튼(또는 바로가기 응답) 3개를 추가:
   - `이번 주 행사` → **메시지 전송** `이번 주 행사`
   - `사전예약` → **메시지 전송** `사전예약`
   - `영업시간` → **메시지 전송** `영업시간`

   이 문구들은 서버가 알아보는 말이라, **따로 블록을 만들지 않아도** 폴백 → 우리 스킬로 흘러가 정확히 답합니다.
3. 웰컴 블록은 손님에게 **최초 1회만** 보입니다. (재입장 때마다 보여 주고 싶으면 일반 블록으로 같은 내용을 만들면 됩니다)

### 8-6. 채널 연결과 배포

1. **설정 → 기본 정보** 에서 **운영 채널 연결** 에 8-1에서 만든 채널을 선택합니다.
   - 문서 기준: **봇을 한 번이라도 배포해야 채널과 실제로 연결됩니다.**
   - 테스트용 채널을 따로 만들었다면 **개발 채널 연결** 에 넣으면, 배포 전에도 그 채널에서 시험할 수 있습니다.
2. 상단 **배포** → **전체 배포** → 배포 내용을 적고 실행합니다.
   - 발화/블록 수에 따라 **최대 30분** 걸릴 수 있고, 시작하면 중지할 수 없습니다.
3. 카카오톡에서 내 채널을 열고 **1:1 채팅**으로 말을 걸어 봅니다.
   - `이번 주 행사` → 카드 + 버튼
   - `사전예약` → 오픈채팅방 입장 버튼
   - `주차 되나요?` → AI 답변 (또는 위치 안내)
   - `화장실 있어요?` → AI가 "확인하지 못했어요 + 전화번호" 안내

> ⚠️ **봇테스트(웹 미리보기)에서는 콜백 응답을 확인할 수 없습니다.** 카카오 문서에 "테스트 환경(봇테스트, 채널 커스텀 유효성 테스트)의 callback token은 사용할 수 없다"고 적혀 있습니다. AI 답변은 **실제 채널(또는 개발 채널)의 1:1 채팅**에서 확인하세요. 정해진 메뉴 답변은 콜백을 쓰지 않으므로 봇테스트에서도 그대로 보입니다.

---

## 9. 6단계 — 매주 행사·사전예약 링크 바꾸기

**코드는 그대로 두고 `data/store-info.json` 만 고칩니다.** 저장해서 GitHub에 올리면 Render가 자동으로 다시 배포합니다(1~3분).

### 9-1. 이번 주 행사 바꾸기

```json
{
  "id": "2026-w50",
  "weekLabel": "12월 2주차",
  "title": "연말 한정 수제 어묵탕 단독 행사",
  "dateRange": "12월 9일(수) ~ 12월 14일(일)",
  "time": "매일 11:00 ~ 18:00",
  "summary": "이번 주 성수점에서만 맛볼 수 있는 수제 어묵탕을 하루 40인분 한정으로 준비했어요.",
  "price": "어묵탕 1인 8,900원",
  "perks": ["오픈채팅방 예약 시 음료 1잔 무료", "선착순 40명에게 어묵 1개 추가"],
  "notes": "준비 수량이 소진되면 조기 종료됩니다.",
  "imageUrl": "",
  "isActive": true
}
```

새 주가 시작되면:

1. 지난 행사의 `"isActive"` 를 `false` 로 바꿉니다. (지우지 않아도 안내에서 빠집니다)
2. 새 행사를 `events` 배열 **맨 위**에 추가합니다. (`isActive: true`)
3. `reservation.openChatUrl` 이 이번 주 오픈채팅방 링크인지 확인합니다. (매주 새 방을 만든다면 여기만 교체)

`events` 에 `isActive: true` 인 행사가 여러 개면 **리스트 카드**로 최대 5개까지 한 번에 보여 줍니다.

### 9-2. 사전예약 링크 바꾸기

```json
"reservation": {
  "title": "오픈채팅방 사전예약",
  "openChatUrl": "https://open.kakao.com/o/새로운방코드",
  ...
}
```

- `openChatUrl` 이 비어 있거나 예시 값(`REPLACE_...`)이면, 챗봇이 **"지금은 사전예약 링크가 열려 있지 않아요 + 전화번호"** 로 안내합니다.
- **접수가 끝난 회차 처리**: `products` 를 `[]` 로 비우고 `orderPeriod`·`pickupDate` 도 빈 값으로 두세요(지난 상품은 `previous` 에 옮겨 두면 기록이 남습니다). 그러면 챗봇이 끝난 상품을 예약 가능한 것처럼 안내하지 않고, `description`·`notice` 에 적은 대로 "새 사전예약 상품 준비 중" 안내를 보여 줍니다. 새 회차 상품을 받으면 `products` 와 일정을 다시 채우면 됩니다.
- 행사 이미지를 쓰고 싶으면 `imageUrl` 에 공개 이미지 주소(https, 2:1 또는 1:1)를 넣으세요. 넣으면 **사진 카드(basicCard)**, 비우면 **글 카드(textCard)** 로 나갑니다.

### 9-3. 자주 묻는 질문 늘리기

```json
{
  "q": "주차 가능한가요?",
  "a": "가게 앞 1대, 건물 뒤편 공영주차장(30분 무료)을 이용하실 수 있어요.",
  "keywords": ["주차", "차 가지고", "주차장"]
}
```

- `keywords` 는 손님이 실제로 칠 법한 말입니다. **2글자 이상**, 3~5개가 적당합니다.
- 키워드가 겹치면 점수가 높은 항목이 선택됩니다. (`keywords` 에 들어 있는 말이 발화에 그대로 있으면 매칭)
- FAQ는 AI보다 우선합니다. 자주 받는 질문은 FAQ로 넣어 두면 **AI 비용 없이 정확하게** 답합니다.

### 9-4. 반영 확인

1. GitHub에 commit (Render면 자동 배포, Cloudtype면 서비스 설정에서 **배포하기** 다시 실행).
2. `https://내서버.onrender.com/health` → `activeEvents` 숫자가 바뀌었는지 확인.
3. 카카오톡에서 `이번 주 행사` 를 눌러 확인.
4. JSON 문법이 틀려도 서버는 **직전에 읽은 정상 정보로 계속 응답**하고, 로그에 오류를 남깁니다. 문법이 의심되면 <https://jsonlint.com> 에 붙여 넣어 확인하세요.

> 로컬에서 실행 중이라면 서버를 껐다 켤 필요가 없습니다. 파일 저장 시각이 바뀌면 다음 요청부터 새 내용을 읽습니다.

---

## 10. `store-info.json` 필드 설명

| 필드 | 설명 |
|---|---|
| `store.name` | 점포명. 인사말·카드 제목에 쓰입니다. |
| `store.tagline` | 한 줄 소개 (인사말에 표시) |
| `store.hours` | 영업시간 (예: `매일 09:30 ~ 20:30 (15:00 ~ 16:00 브레이크타임)`) |
| `store.closedDays` | 정기 휴무 |
| `store.holidayNote` | 공휴일·재료 소진 등 덧붙일 말 |
| `store.address` / `addressHint` | 주소 / 찾아오는 길 |
| `store.parking` | 주차 안내 |
| `store.phone` | 전화번호. AI가 모를 때 안내하는 번호이기도 합니다. **꼭 채우세요.** |
| `store.mapUrl` | 지도 링크(카카오맵·네이버지도). 있으면 `지도로 보기` 버튼이 생깁니다. |
| `store.kakaoChannel` | 채널 ID (연락처 안내에 표시) |
| `events[]` | 주차별 행사 배열. `isActive:false` 는 안내에서 제외. |
| `events[].weekLabel` | `12월 1주차` 처럼 표시용 이름 |
| `events[].dateRange` / `time` | 행사 기간 / 운영 시간 |
| `events[].summary` / `price` / `perks[]` / `notes` | 카드 본문에 줄바꿈으로 들어갑니다 |
| `events[].payment` | `card`(행사카드 조건) / `membership`(GS ALL 멤버십 조건). 품목 안내와 AI 답변에 함께 쓰입니다 |
| `events[].items[]` | 행사 품목. `category·name·shortName·spec·originalPrice·salePrice·condition·period·note·aliases`. 넣으면 카드는 카테고리 요약, 이어지는 말풍선은 품목 전체, "삼겹살 얼마야?" 질문은 정확한 가격·결제 조건을 안내합니다 |
| `events[].imageUrl` | 있으면 사진 카드, 없으면 글 카드 |
| `reservation.title` / `description` | 사전예약 카드 제목 / 설명 |
| `reservation.openChatUrl` | **오픈채팅방 링크 (핵심)** |
| `reservation.buttonLabel` | 버튼 이름 (기본 `오픈채팅방 입장`) |
| `reservation.orderPeriod` / `pickupDate` | 접수 기간 / 수령일 (카드 상단과 AI 답변에 표시) |
| `reservation.products[]` | 사전예약 상품. `name·price·category·aliases`. 카드 본문과 AI 답변에 함께 들어갑니다 |
| `reservation.steps[]` | 예약 절차 (번호로 표시) |
| `reservation.notice[]` | 유의사항 (· 로 표시) |
| `faq[]` | `q`, `a`, `keywords[]` |
| `fallback.unknownAnswer` | AI도 모를 때 첫 문장 |
| `fallback.noEvent` | 이번 주 행사가 없을 때 문구 |

---

## 11. 비용과 한도

| 항목 | 내용 |
|---|---|
| Render 무료 | 웹 서비스 1개, 월 750 인스턴스 시간, 대역폭/빌드 시간은 워크스페이스 한도 안에서 |
| Cloudtype 무료 | 1GB 메모리, 서비스 4개, 트래픽 10GB/월, **매일 1회 중지** |
| 카카오 채널·챗봇 | 무료 (친구톡·알림톡·이벤트 API 같은 **먼저 보내는 메시지**는 별도 과금 대상이지만, 이 챗봇은 쓰지 않습니다) |
| Gemini (무료 티어) | **0원**. 기본 `gemini-3-flash-preview`, 대안 `gemini-3.5-flash-lite` — 한도는 모델·프로젝트마다 다름(초과 시 다음 날 태평양 자정에 초기화) |
| (대안) OpenAI | 사용한 토큰만큼. `gpt-4o-mini` 기준 입력 $0.15 / 출력 $0.60 per 1M 토큰 |

대략적인 계산(질문 1건 = 가게 정보 프롬프트 약 2,000토큰 + 답변 약 150토큰):

- **Gemini 무료 티어: 1건 0원.** 하루 자유 질문이 무료 한도(AI Studio Rate limits 화면에서 확인) 이내면 한 달 내내 0원입니다.
- 정해진 메뉴(행사·예약·영업시간·위치·FAQ)는 AI를 안 쓰므로 **한도와 무관하게 0원**입니다.
- 한도를 넘기면 그날의 자유 질문만 안내문으로 바뀝니다. (정해진 메뉴는 계속 동작)
- (OpenAI를 쓸 때) 1건 ≈ **$0.0004** (약 0.5원), **1,000건 ≈ $0.4**

> 무료 한도가 부족하면 ① 모델을 `gemini-3.5-flash-lite` 로 바꾸거나(하루 500회) ② Google Cloud에 결제 계정을 연결해 유료 티어로 올리면 됩니다. 유료로 올리면 한도가 크게 늘고 **입력 내용이 제품 개선에 쓰이지 않습니다.**
> OpenAI의 `gpt-4o-mini`는 2027-01-14에 종료되므로, 그 전에 `OPENAI_MODEL` 을 후속 모델로 바꾸는 것을 잊지 마세요.

---

## 12. 문제 해결

| 증상 | 원인 / 해결 |
|---|---|
| 채널에서 봇이 아무 답도 안 함 | ① 배포를 안 했을 수 있습니다(배포 최대 30분). ② 운영 채널 연결이 안 됐을 수 있습니다(설정 → 기본 정보). ③ 서버가 잠들었을 수 있습니다(브라우저로 `/health` 를 먼저 열어 깨우고, 핑 서비스를 붙이세요). |
| 메뉴 답변은 되는데 AI 답변만 안 옴 | 콜백 설정이 꺼져 있거나, 서버에 `GEMINI_API_KEY`(또는 `OPENAI_API_KEY`)가 없거나, 한도·크레딧이 끝났습니다. `/health` 의 `llm` 값과 Render → Logs 의 `[skill] AI 답변 실패` 줄을 확인하세요. |
| AI가 "확인하지 못했어요"만 반복 | 키가 없거나(`llm.configured:false`), 응답 시간이 5초를 넘어 폴백된 경우입니다. 콜백을 켜면 해결됩니다. |
| 봇테스트에서 AI 답변이 안 보임 | 정상입니다. 테스트 환경에서는 콜백 토큰을 쓸 수 없습니다. 실제 채널 1:1 채팅에서 확인하세요. |
| 카드가 안 뜨고 에러 말풍선 | `store-info.json` 문법 오류일 수 있습니다. `/health` 는 정상인데 카드만 깨지면 JSON을 검사하세요. 서버 로그에 `store-info.json 문법 오류` 가 남습니다. |
| 스킬 테스트에서 400 | 요청 JSON이 아닌 다른 형식이거나, URL 끝에 `/kakao/skill` 이 빠진 경우입니다. |
| `Server not found` / 502 | Render 배포가 실패했거나 서비스가 중지 상태입니다. Logs → `[boot]` 줄 확인. |
| 첫 메시지가 느림 | 무료 서버 콜드 스타트(약 1분)입니다. 핑 서비스로 예방하세요. |
| `Invalid callback token` | 콜백 URL은 **5분·1회용**입니다. 이미 썼거나 만료된 URL로 다시 보낸 경우입니다(서버가 재시도하지 않도록 만들어져 있습니다). |
| 배포했는데 이전 내용이 보임 | Render 배포가 끝났는지 확인하고, 카카오톡 채팅방을 나갔다 다시 들어와 보세요(말풍선 캐시). |
| Gemini `429 RESOURCE_EXHAUSTED` | 무료 티어 한도(분당·하루 요청 수)를 넘었습니다. `GEMINI_MODEL` 을 `gemini-3.5-flash-lite` 로 바꾸거나 다음 날(태평양 자정)까지 기다리거나 유료 티어로 올립니다. 그날의 자유 질문만 안내문으로 바뀌고 정해진 메뉴는 계속 동작합니다. |
| Gemini `API key not valid` / 403 | `GEMINI_API_KEY` 값이 틀렸거나 지워졌습니다. AI Studio에서 새 키를 만들어 환경변수를 고치세요. |
| Gemini `404 model not found` | `GEMINI_MODEL` 이름이 틀렸습니다. `gemini-3-flash-preview` 또는 `gemini-3.5-flash-lite` 로 맞추세요. |
| `/health` 의 `provider` 가 생각과 다름 | 둘 다 키가 있으면 Gemini가 우선합니다. OpenAI를 쓰려면 `LLM_PROVIDER=openai` 를 넣으세요. |
| 무료 크레딧 소진(429) — OpenAI | OpenAI Billing 에서 충전하거나 사용 한도를 올립니다. |

로그 보는 곳: **Render** → 서비스 → **Logs**, **Cloudtype** → 서비스 → 아이콘 → 실행 로그.
카카오 스킬 오류 이력: 챗봇 관리자센터 → **스킬** → **스킬 오류 내역**.

---

## 13. 운영 팁 (선택)

- **개인정보 최소 수집**: 이 서버는 손님의 `botUserKey`(익명 식별자)만 받고, 이름·전화번호를 저장하지 않습니다. 대화 기억은 서버 메모리에만 최근 4쌍까지 두며 재시작하면 사라집니다.
- **비용 폭주 방지**: 같은 손님이 1분에 12건을 넘기면 잠시 안내문만 보냅니다(`RATE_LIMIT_PER_MIN`). 무료 티어는 분당 한도도 있으니 이 값을 12 이하로 두세요. OpenAI를 쓴다면 대시보드의 월 지출 한도도 함께 걸어 두세요.
- **키 보안**: `GEMINI_API_KEY`·`OPENAI_API_KEY` 는 `.env`(로컬)와 호스팅 환경변수에만 둡니다. GitHub에 올라가면 즉시 폐기하고 새 키를 발급하세요.
- **무료 티어 데이터**: 무료 Gemini는 입력이 제품 개선에 쓰일 수 있습니다. 손님 개인정보를 프롬프트에 넣지 말고, 필요하면 유료 티어로 올리세요. (4-3 참고)
- **문의 전환**: AI가 모르는 질문에는 매장 전화번호를 안내합니다. 채널 관리자센터의 **1:1 채팅**에서 직접 답할 수도 있습니다.
- **문구 바꾸기**: 대기 문구·오류 문구는 환경변수 `WAIT_TEXT`, `ERROR_TEXT` 로 바꿀 수 있습니다.
- **업데이트 자동화**: Render는 기본으로 push 시 자동 배포합니다. 꺼 두었다면 Settings → **Auto-Deploy** 를 켜세요.

---

## 14. 부록 — 서버가 주고받는 JSON

**카카오 → 서버 (요청, 요약)**

```json
{
  "userRequest": {
    "utterance": "이번 주 행사 뭐예요?",
    "user": { "id": "botUserKey...", "type": "botUserKey" },
    "callbackUrl": "https://bot-api.kakao.com/callback/..." 
  }
}
```

**서버 → 카카오 (즉시 응답, 콜백 사용)**

```json
{ "version": "2.0", "useCallback": true, "data": { "text": "네, 확인해서 바로 알려드릴게요. 잠시만 기다려 주세요 🙏" } }
```

**서버 → callbackUrl (최종 답변)**

```json
{
  "version": "2.0",
  "template": {
    "outputs": [{ "simpleText": { "text": "크림 떡볶이는 매일 11시부터 18시까지 판매합니다." } }],
    "quickReplies": [{ "label": "이번 주 행사", "action": "message", "messageText": "이번 주 행사" }]
  }
}
```

**서버 → 카카오 (즉시 응답, 카드)**

```json
{
  "version": "2.0",
  "template": {
    "outputs": [{
      "textCard": {
        "title": "겨울 한정 크림 떡볶이 단독 행사",
        "description": "📅 12월 2일(수) ~ 12월 7일(일) ...",
        "buttons": [
          { "action": "webLink", "label": "오픈채팅 사전예약", "webLinkUrl": "https://open.kakao.com/o/..." },
          { "action": "message", "label": "영업시간", "messageText": "영업시간" }
        ],
        "buttonLayout": "vertical"
      }
    }],
    "quickReplies": [{ "label": "사전예약", "action": "message", "messageText": "사전예약" }]
  }
}
```

**규격 메모**

- `simpleText` 최대 1,000자(500자 넘으면 "전체 보기"), `textCard` 제목 50자·설명 400자, `basicCard` 설명 230자
- `outputs` 1~3개, `quickReplies` 10개 이하
- `quickReplies` 는 `message` / `block` 두 가지만 됩니다. **링크 열기는 카드 버튼(`webLink`)으로** 넣어야 합니다.
- `basicCard` 는 `thumbnail` 이 필수입니다. 이미지가 없으면 `textCard` 를 씁니다.

---

## 15. 참고 링크

- Gemini API 키 발급: <https://aistudio.google.com/apikey>
- Gemini API 요금·무료 티어: <https://ai.google.dev/gemini-api/docs/pricing>
- Gemini API 호출 한도: <https://ai.google.dev/gemini-api/docs/rate-limits>
- Gemini API 약관(무료 티어 데이터 사용): <https://ai.google.dev/gemini-api/terms>
- 카카오 콜백 개발 가이드: <https://kakaobusiness.gitbook.io/main/tool/chatbot/skill_guide/ai_chatbot_callback_guide>
- 응답 타입별 JSON 포맷: <https://kakaobusiness.gitbook.io/main/tool/chatbot/skill_guide/answer_json_format>
- 스킬 만들기 / 블록에 스킬 적용하기: <https://kakaobusiness.gitbook.io/main/tool/chatbot/skill_guide/make_skill>
- Render 무료 플랜 안내: <https://render.com/docs/free>
- Cloudtype 요금/플랜: <https://cloudtype.io/ko/pricing>
- OpenAI 가격: <https://platform.openai.com/docs/pricing>
