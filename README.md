# HelloWorld

한국어 사용자를 위한 인도네시아어·베트남어 현장 회화 정적 PWA입니다. 별도 빌드 과정 없이 GitHub Pages에서 실행됩니다.

## 로컬 실행

GitHub Pages 배포와 정적 서버 실행을 권장합니다.

```sh
python -m http.server 8000
```

그다음 `http://localhost:8000`을 엽니다.

HTML 파일을 직접 열어도 자동 생성된 호환 번들을 통해 실행됩니다. 소스 또는 JSON을 수정한 뒤에는 다음 명령으로 호환 번들을 갱신합니다.

```sh
node scripts/build-file-bundle.mjs
```

## HelloWorld Live · 로컬 음성 인식 + Gemini 번역

Node.js 22 이상. `npm install` 후 `.env.example`을 `.env`로 복사하고 `GEMINI_API_KEY`를 로컬 편집기로 입력합니다. 키는 채팅이나 Git에 올리지 마세요. `GEMINI_MODEL=gemini-3.6-flash`가 기본이며 변경 가능합니다. `node live/server.mjs` 또는 `start-live.cmd`로 실행합니다. 키 설정 변경 후 서버를 다시 시작하세요.

진행자는 http://localhost:8080/live/ 에서 언어 선택 → 방 만들기 → 송출 시작을 누릅니다. 수신자는 같은 Wi-Fi에서 QR로 접속합니다. 노트북은 번역을 위해 인터넷 연결이 필요합니다. 음성 파일은 로컬 Whisper로 처리하고, 인식 원문과 같은 방향의 최근 송출 원문 최대 5개를 Google Gemini API에 전송합니다. 입력 문장을 번역하는 기능은 음성 인식 모델 없이도 사용할 수 있습니다. Gemini 키 설정 완료는 실제 연결/권한/결제 검증 완료를 의미하지 않습니다.

마이크 번역은 자동 송출 ON이 기본입니다. 스위치를 OFF로 바꾸면 검토 후 송출하며, 입력한 원문 번역은 항상 검토 후 송출합니다. 정지·재개 시 스위치 선택은 유지됩니다. 요청 제한·연결 오류·차단·불완전 응답은 안내하고 송출하지 않습니다. 온라인 장애 시 로컬 번역으로 자동 전환하지 않습니다. 30초 API 시간 제한과 전체 최대 4개 처리 제한을 적용합니다. 방향 변경·일시정지·종료 시 진행 중 번역을 취소합니다.

### 로컬 음성 인식 설치

```powershell
python -m venv --system-site-packages .venv-live
.\.venv-live\Scripts\python.exe -m pip install -r live/requirements.txt
.\.venv-live\Scripts\python.exe live/download_models.py
```

CUDA PyTorch를 별도로 준비해야 합니다. 현재 환경은 기존 CUDA PyTorch 2.1.2를 재사용합니다. Whisper small만 다운로드하며 M2M100·Transformers·SentencePiece는 번역 런타임에서 사용하지 않습니다. protobuf, onnxruntime, CTranslate2는 음성 인식/VAD에 필요합니다. CPU 실행은 `LIVE_DEVICE=cpu`, Python 경로는 `LIVE_PYTHON`으로 지정합니다.

### 자막과 언어

100개 언어 선택 항목과 84개 마이크 입력 항목을 유지합니다. 이는 앱의 선택 목록이며 Gemini의 모든 언어 조합 품질을 검증한 것은 아닙니다. 나머지 입력 언어는 텍스트 전용입니다. 데스크톱은 한국어를 왼쪽에 더 크게 표시하며, 모바일 수신 화면은 번역문을 위에 크게·원문을 아래에 작게 표시합니다. 새 자막 따라가기는 목록 하단 우측에서 조절합니다. 최근 500개 자막을 복원하며 서버 종료 시 삭제됩니다. 방향 적용 시 일시정지하고 기록은 유지됩니다. 진행자 새로고침 시 제어권 복구는 아직 지원하지 않습니다.

공유기 기기 격리를 해제한 같은 Wi-Fi에서 사용합니다. 필요하면 `LIVE_PUBLIC_URL=http://노트북주소:8080`을 지정하세요. 신뢰하는 로컬 네트워크용이며 공개 인터넷 배포용 인증·HTTPS는 포함하지 않습니다.

### 번역 제공자 확장

`live/translation-provider.mjs`의 계약은 `getStatus()`와 `translate({text, sourceLang, targetLang, context, signal})`입니다. 결과는 `{original, translated, sourceLang, targetLang, provider}`입니다. `createTranslationEngine({speech, provider})`로 주입할 수 있습니다.

향후 TranslateGemma 4B 양자화 어댑터를 별도 로컬 프로세스/서버에 연결하고 `createTranslationProvider` 팩토리에 등록하면 송출·UI·음성 인식 코드를 바꿀 필요가 없습니다. 해당 모델의 전용 템플릿과 토큰 한도에 맞게 context를 처리하고 AbortSignal 취소를 지원해야 합니다. 현재 로컬 번역 어댑터와 자동 fallback은 구현되지 않았습니다. 대체 제공자 또는 fallback을 구성할 때 지원 언어·실패 조건·사용한 제공자 표시를 명시적으로 관리하세요.

검증: `npm test`. 음성 단독 검증: `.\.venv-live\Scripts\python.exe live/offline_smoke.py recordings/offline-test.wav`. 실제 Gemini 검증: `.env` 설정 후 `node live/gemini-smoke.mjs` (짧은 예시 문장을 Google로 보내며 사용량이 발생할 수 있음).

공식 근거: [Gemini REST API](https://ai.google.dev/api/generate-content), [모델 목록](https://ai.google.dev/gemini-api/docs/models).

## 파일 구조

```text
app.html                 공통 앱 셸
js/app.js                공통 UI와 상태 관리
js/config.js             언어별 메타데이터
js/services/             데이터·번역·기록 서비스
data/*.json              언어 콘텐츠의 단일 원본
indonesia/, vietnam/     기존 URL 호환 진입점
scripts/validate-data.mjs 데이터 스키마 검증
sw.js                    PWA 오프라인 캐시
```

## 데이터 검증

```sh
node scripts/validate-data.mjs
```

GitHub Actions에서도 모든 push와 pull request에 같은 검증을 실행합니다.

## 언어 추가

1. 기존 JSON과 같은 스키마의 `data/<language>.json`을 추가합니다.
2. `js/config.js`의 `LANGUAGES`에 언어 설정을 등록합니다.
3. 국가별 고정 URL이 필요하면 해당 디렉터리에 `app.html?lang=<code>`로 연결하는 진입점을 추가합니다.
4. `sw.js`의 사전 캐시 목록과 캐시 버전을 갱신합니다.
5. 데이터 검증을 실행합니다.
