# Preop Copilot 공개 시연

신경외과 수술 전 평가 과정을 가상 환자 5명으로 연습합니다. 사용자가 요청하면 GPT-5.4 nano가 예시 병력과 자가약에서 의학 용어와 원문 근거를 찾습니다. 챗봇에서는 환자별 판정과 질문에 관련된 기록을 바탕으로 설명합니다. 실제 환자 정보는 입력하지 마세요.

## 운영자 설정

1. Cloudflare의 `playground` Worker에서 **Settings → Variables and Secrets → Production**을 엽니다. OpenAI 프로젝트 API 키를 `GPT_API_KEY`라는 이름의 **Secret**으로 등록합니다. GitHub, HTML, 채팅에 키를 적지 마세요.
2. GitHub Pages의 `/playground/preop/` 화면은 `https://playground.hannah-ko-2019.workers.dev`의 API를 사용합니다. Worker 자체 화면은 같은 출처의 API를 사용합니다. GitHub의 main 브랜치에서 두 배포가 모두 끝났는지 확인합니다.
3. Worker의 `/api/status`에서 `model`이 `gpt-5.4-nano`, `reasoning_effort`가 `none`, `configured`가 true인지 확인합니다. 이 조회는 OpenAI를 호출하지 않으며 키가 등록됐는지만 확인합니다. [OpenAI SDK에 공지된 GPT-5.4 nano 종료 예정일](https://github.com/openai/openai-python/blob/f8be693bd1fc2c8e4f2e2e8d4270f7b26f93ccb8/src/openai/types/shared/chat_model.py#L103-L111)은 2027년 4월 1일입니다. 그 전에 모델과 지원 설정을 재검토하세요.
4. 홈페이지에서 **신경외과 → 김환자 → 확인할 것 → AI로 한 번 더 보기**를 선택합니다. **다시 분석**을 누르면 새로 요청합니다.

## 공개판의 범위와 비용

- 공개 방문자는 횟수 제한 없이 분석을 요청할 수 있습니다. 분석할 때마다 API 비용이 발생할 수 있습니다. OpenAI 결제 설정에서 자동 충전 여부를 확인하세요. 잔액이 소진돼도 정산 지연으로 초과 요금이 발생할 수 있습니다. API 호출을 중지하려면 Worker의 `GPT_API_KEY`를 삭제하세요. 키가 노출됐다면 발급처에서 즉시 폐기하세요.
- **AI로 한 번 더 보기**는 가상 사례 코드만 보냅니다. 서버가 보유한 합성 병력·자가약과 표준 용어로 요청을 구성합니다.
- **GPT에 묻기**는 기본 가상 사례에서 질문(최대 500자), 후속 질문에 필요한 직전 질문(최대 300자), 관련 가상 기록·판정·규칙(최대 3,600자)을 Worker를 통해 OpenAI에 전송합니다. 등록된 이름과 번호는 가립니다. 모든 식별정보를 자동으로 탐지할 수는 없습니다. 직접 추가한 사례나 원자료를 수정한 사례에서는 GPT 채팅을 사용하지 않습니다.
- 답변에 근거에 없는 숫자가 있거나 일부 판정 모순이 감지되면 기본 답변을 표시합니다. 모든 오류를 탐지할 수 없으므로 의료진이 최종 확인합니다.
- 채팅은 병력 검토와 별도로 매번 새로 요청합니다. Worker는 채팅을 저장하지 않으며 요청의 모델, 지시문과 출력 길이를 서버에서 고정합니다. 공개 API의 Origin 검사와 입력 크기 제한은 사용자 인증이나 비용 상한을 제공하지 않습니다.
- GPT 응답은 정해진 용어와 원문 근거를 대조한 뒤 표시합니다. 검토 목록에 추가하려면 의료진이 직접 선택합니다. 협진 및 검사 판정은 기존 규칙이 맡습니다.
- 병력 검토에서 같은 사례의 동시 요청은 하나로 합칩니다. 서버는 분석 응답을 저장하지 않습니다. 최근 상태와 오류 분류, 재시도 대기 시각만 보존합니다. 이전 Qwen 기록은 분리됩니다. OpenAI 요청에는 `store: false`를 사용합니다.
- 서버가 재시도 시간을 지정하면 기다립니다. 일시적인 속도 제한에 별도 시간이 없으면 30초 대기합니다. 자동 재시도는 없습니다. 화면에서 분석 보기를 중단해도 이미 전송된 요청에는 요금이 발생할 수 있습니다.

## 연결 오류 확인

- `GET /api/status/demo`는 다섯 사례의 최근 병력 검토 상태를 함께 보여 줍니다. 개별 상태는 `GET /api/status/a`부터 `GET /api/status/e`에서 확인합니다. 상태 조회는 OpenAI를 호출하지 않습니다.
- `GET /api/connection`은 OpenAI에서 GPT-5.4 nano의 모델 정보만 조회합니다(`check` 값은 `metadata_only`). 분석 요청을 보내지 않습니다. 점검은 서버 전체에서 분당 1회, UTC 기준 하루 최대 12회입니다. `modelAccess`가 `ok`여도 실제 생성 권한과 결제 상태는 별도입니다. 제한된 키는 모델 정보 조회 권한이 없을 수 있습니다.
- `state`는 미사용(`unused`), 진행 중(`running`), 완료(`completed`), 실패(`failed`) 중 하나입니다. `retryAfter`는 재시도까지 남은 초입니다. `cause`에는 모델을 찾을 수 없음(`model`), 지원 종료(`retired`), 그 밖의 404(`endpoint`), 인증(`auth`), 권한(`permission`), 결제(`billing`), 잔액 또는 한도(`quota`), 속도 제한(`rate`) 등 고정된 분류만 표시합니다. 키와 오류 원문은 반환하지 않습니다.

## 개발 확인

worker 디렉터리에서 `npm ci`, `npm test`, `npm run build` 순으로 모의 요청과 배포 구성을 검증합니다. 수동 배포 명령은 `npm run deploy`입니다. 로컬 개발용 비밀값은 Git에서 제외한 .dev.vars에만 보관합니다.
