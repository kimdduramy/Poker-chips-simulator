# 포커 베팅 시뮬레이터

**칩은 폰으로, 카드는 테이블에서.** 친구들이랑 실제 카드로 홀덤을 칠 때, 칩 대신 각자 폰으로 베팅·콜·레이즈하고 팟을 나눠 갖는 실시간 칩 관리 앱이에요.

**바로 쓰기:** `https://<Firebase 프로젝트 ID>.web.app`

<p>
  <img src="docs/ko-your-turn.png" width="200" alt="내 차례: 아래쪽이 노랗게 바뀌고 폴드, 콜, 레이즈 버튼이 나온 화면" />
  <img src="docs/ko-waiting.png" width="200" alt="다른 사람 차례: 팟 옆에 플레이어별 콜 금액과 직전 베팅 표" />
  <img src="docs/ko-showdown.png" width="200" alt="쇼다운: 방장이 승자를 고르는 화면" />
  <img src="docs/ko-log.png" width="200" alt="메뉴의 기록 화면: 핸드별로 누가 무엇을 했는지 최신순 목록" />
</p>

## 쓰는 법

1. 한 명이 **테이블 만들기**를 누르고 4글자 코드, QR, 링크 중 하나로 친구들을 불러요. 계정 없이 이름만 넣으면 돼요.
2. 방을 만든 사람이 **방장**이에요. 방장이 핸드를 시작하면 블라인드와 순서는 자동이에요.
3. 각자 자기 차례에 폴드 / 체크·콜 / 레이즈를 눌러요. 카드는 실제로 돌려요.
4. 쇼다운에서 카드를 깐 뒤 방장이 **승자를 고르면** 팟이 지급돼요. 여러 명을 고르면 나눠 가져요.

## 주요 기능

- **노리밋 홀덤 규칙**: 블라인드 자동, 순서 강제, 최소 레이즈, 짧은 올인, 사이드 팟까지 계산해요.
- **베팅 현황표**: 팟 옆에 [플레이어 | 콜 금액 | 직전 베팅]이 보여요.
- **도움말·용어·족보**: 메인 화면의 도움말 버튼으로 진행 방법, 용어, 족보를 창으로 볼 수 있어요. 게임 중에는 상단바에서 용어 설명과 누르고 있는 동안만 보이는 족보 그림표를 열 수 있어요.
- **방장 전용 조작**: 승자 지정, 다음 핸드, 되돌리기 / 다시 하기는 방장만 할 수 있어요. 되돌리기는 꾹 눌러야 돼서 실수로 눌리지 않아요.
- **폰 없는 사람 자리**: 메뉴에서 자리를 추가하고 다른 사람이 대신 눌러줄 수 있어요.
- **기록**: 메뉴 → 기록에서 핸드별로 누가 언제 무엇을 했는지 최근 100개까지 볼 수 있어요.
- **카드 모드 (실험)**: 테이블을 만들 때 **앱 카드**를 고르면 앱이 카드를 섞어 각자 폰에 2장씩 나눠주고, 보드를 스트리트마다 펼치고, 쇼다운에서 족보로 승자를 정해 팟을 자동으로 지급해요. 내 카드는 서버가 나한테만 보내요. 카드 모드에서는 이전 핸드로 되돌릴 수 없어요.
- **테스트 판**: `/test`로 들어가면 봇 1~7명이 앉은 판이 바로 차려져요. 봇 차례에는 봇의 버튼이 바로 떠서 혼자서도 끝까지 돌려볼 수 있어요.
- **정산**: 바이인·리바이·최종 손익과 최소 송금 횟수를 계산해요.
- **큰 화면 모드**: 아이패드나 노트북을 테이블 가운데 두고 팟, 차례, 스택을 크게 보여줘요.

## 원작에서 바뀐 점

이 저장소는 [KarthikSubramanian07/Piss-Poker](https://github.com/KarthikSubramanian07/Piss-Poker)를 포크해서 고친 버전이에요.

- 전체 한국어화 (한국 홀덤 용어 기준)
- 방장이 나가면 테이블이 닫히도록 수정 (예전 방에 친구가 방장으로 남던 문제)
- 베팅 현황표, 용어 설명, 족보 그림표 추가
- 승자 지정·되돌리기·다음 핸드를 방장 전용으로, 꾹 누르는 되돌리기 / 다시 하기 버튼 추가
- 테스트 판(`/test`), 기록 화면 추가

## 개발

```bash
npm install
npm run dev          # 서버(:8787, 메모리 저장) + Vite(:5173), /api는 프록시
```

`http://localhost:5173`을 창 두 개(일반 + 시크릿)로 열면 혼자서 두 명으로 칠 수 있어요. 혼자 여러 명을 테스트하려면 `http://localhost:5173/test`를 쓰면 돼요.

```bash
npm run typecheck    # 타입 검사
npm run test         # 단위 테스트 + 서버 테스트
npm run test:firestore # 서버 테스트를 Firestore 에뮬레이터로 (firebase-tools, Java 25 필요)
npx playwright test  # 폰 여러 대를 흉내 낸 e2e 테스트
npm run shots        # 모든 화면 스크린샷 (/tmp/pp-shots)
```

## 배포

**`main`에 머지하면 GitHub Actions가 테스트한 뒤 Firebase로 자동 배포해요.** (`.github/workflows/ci.yml`)

- **사이트**: Firebase Hosting. `/api` 요청은 서버로 넘겨줘요.
- **서버 `chip-poker-api`**: 같은 프로젝트의 Cloud Run (도쿄). Hosting은 WebSocket을 넘겨주지 못해서 게임 화면은 서버에 바로 연결해요.
- **방 상태**: Firestore의 `rooms`. 12시간 동안 안 쓰면 지워져요. 서버만 읽고 쓸 수 있어요.

변경은 브랜치에서 작업하고 PR로 올린 뒤 Merge해요.

### 처음 한 번만 하는 설정

1. [Firebase 콘솔](https://console.firebase.google.com)에서 프로젝트를 만들고, **Blaze 요금제**로 바꾸고, **Hosting → 시작하기**를 눌러요.
   Blaze는 카드 등록이 필요해요. 무료 사용량이 있지만, 넘으면 요금이 나와요. **예산 알림**도 같이 걸어 두세요.
2. [Google Cloud Shell](https://shell.cloud.google.com)에서 실행해요.
   ```bash
   git clone https://github.com/kimdduramy/Poker-chips-simulator && cd Poker-chips-simulator
   bash scripts/setup-firebase.sh <프로젝트 ID>
   ```
3. 마지막에 나오는 두 값을 GitHub **Settings → Secrets and variables → Actions → Variables**에 넣어요.
4. GitHub **Actions → CI → Run workflow**를 눌러 첫 배포를 해요. 다음부터는 머지할 때마다 자동이에요.

내 도메인을 쓰면 Variables에 `SITE_ORIGIN`(예: `https://poker.example.com`)도 넣어요. 안 넣으면 서버가 그 주소의 연결을 거절해요.

## 기술 스택

React 19, Vite, TypeScript, Firebase Hosting, Cloud Run (Node.js, WebSocket), Firestore, Vitest, Playwright.

## 효과음

`public/sounds/`의 칩·카드 소리는 [Pixabay](https://pixabay.com/sound-effects/) 무료 효과음(OxidVideos, freesound_community)을 잘라서 쓴 거예요. Pixabay 콘텐츠 라이선스라 출처 표기 없이 쓸 수 있어요. 팟을 가져갈 때 나는 동전 소리(`win.mp3`)는 [Mixkit](https://mixkit.co/free-sound-effects/casino/) 무료 효과음(Clinking coins)이에요. 체크 소리는 코드로 합성해요.

## 라이선스

[MIT](LICENSE). 원작 © Karthik Subramanian. 원작의 저작권 표시는 [LICENSE](LICENSE)에 그대로 유지해요.
