# Live 검증 기록 · 2026-09-06

- 환경: Windows, Python 3.11, PyTorch 2.1.2 CUDA 12.1, RTX 3070 Ti Laptop 8GB.
- `node --test live/*.test.mjs`: 12개 통과. 방 수명주기·권한·두 수신자·오디오 프레임·무음 분할·순서 처리·중지 후 결과 취소·편집 보존·자동 송출 전환 포함.
- `node scripts/validate-data.mjs`: 기존 두 언어 데이터 통과. Live JS 문법 검사와 Python 컴파일 검사 통과.
- `offline_smoke.py recordings/offline-test.wav`: 소켓 연결을 차단하고 실제 모델 로딩·번역·음성 인식 수행. 네트워크 연결 시도 0회.
- Windows Heami로 로컬 생성한 짧은 한국어 테스트 WAV의 원문: “안녕하세요. 오늘 여러분을 만나서 반갑습니다.” 인식 결과 일치.
- 음성 번역 결과: “Selamat siang, saya senang bertemu dengan Anda hari ini.”
- GPU 모델 로딩 후 이 샘플의 음성→번역은 약 1.3초, 서버 경유 첫 요청은 약 2.3초. 이는 짧은 합성 음성의 결과이며 마이크 발화 수집 대기 시간은 포함하지 않음.
- `node live/smoke-client.mjs recordings/offline-test.wav`: 실제 Python 엔진을 거친 번역문을 두 SSE 수신 연결에서 확인.
- 브라우저에서 GPU 준비 표시, 수동 원문→로컬 번역→검토→송출→LAN 주소 수신 화면의 번역문 표시 확인.
- 모델 약 2.25GiB, `.venv-live`, 합성 테스트 WAV는 Git 제외 확인. 자동 녹음 저장 없음.

실제 마이크 권한 허용·연속 발화, 실물 휴대폰의 QR 스캔, 다중 휴대폰 Wi-Fi 부하, 설교 용어의 번역 품질은 현장 확인이 필요합니다. 마이크 음성을 임의로 수집하지 않고 합성 WAV와 오디오 처리 단위 테스트로 검증했습니다.
