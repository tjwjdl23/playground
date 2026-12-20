# Preop Copilot 공개 시연

신경외과 수술 전 평가 과정을 가상 환자 5명으로 확인하는 웹 앱입니다. 기존 규칙으로 먼저 판정하고, 사용자가 요청하면 Qwen3.5-Flash가 예시 병력과 자가약에서 의학 용어와 원문 근거를 찾습니다. 실제 환자 정보는 입력하지 마세요.

[Cloudflare에서 시연판 배포하기](https://deploy.workers.cloudflare.com/?url=https://github.com/tjwjdl23/playground/tree/preop-qwen/worker)

## 운영자 설정

1. Cloudflare에서 GitHub 계정을 연결하고 배포할 프로젝트 이름을 정합니다. 이 과정에서 Cloudflare가 템플릿을 새 저장소로 복사합니다.
2. Cloudflare의 **Secrets**에서 `QWEN_API_KEY`에 Alibaba Cloud Model Studio의 Singapore 일반 API 키를 입력합니다. 이 값은 GitHub, HTML, 저장소 파일, 채팅에 적지 마세요. 입력란이 보이지 않으면 배포 후 Worker → Settings → Variables and Secrets → Add → Secret에서 설정할 수 있습니다.
3. 배포 후 생성된 `workers.dev` 주소를 엽니다. 주소 뒤에 `/api/status`를 붙이면 모델 호출 없이 키 설정 여부를 확인할 수 있습니다. `configured`가 true이면 키가 입력된 상태입니다. 키 유효성, 모델 이용 권한과 남은 금액은 실제 호출 전에는 확인되지 않습니다.
4. 신경외과 → 김환자 → 확인할 것 → Qwen3.5-Flash → AI로 한 번 더 보기에서 결과를 확인합니다. 미리 준비한 응답이 없을 때만 Qwen을 호출합니다. 배포 후 공개 방문자도 버튼을 누를 수 있습니다.

## 공개판의 범위

- 브라우저는 기본 가상 사례를 가리키는 한 글자 코드만 전송합니다. 서버가 보유한 합성 병력·자가약과 영문 표준 용어 목록으로 요청을 구성합니다. 브라우저의 질문 원문, 직접 입력한 값, 실제 환자 자료는 Qwen에 보내지 않습니다.
- 모델의 후보 중 예시 원문과 근거를 대조할 수 있는 항목만 표시합니다. 검토 목록에 추가하려면 의료진이 직접 선택합니다. 협진 및 검사 판정은 계속 기존 규칙이 맡습니다. 자유 대화 전체를 원격 모델에 보내는 기능은 없습니다.
- 같은 저장소에서 사례별 성공 결과는 재사용합니다. 오류를 포함해 사례당 최대 3번, 전체 5개 사례에 최대 15번까지 API 호출을 시도합니다. 별도 배포, 저장소 초기화, 다른 키 사용처와 호스팅 비용은 이 한도에 포함되지 않습니다. 새로 복사한 배포본은 별도 한도를 갖습니다.
- 앱이 실행되는 동안 과금을 중지하려면 Cloudflare Worker에서 QWEN_API_KEY를 삭제하세요. 키가 노출됐다면 발급처에서 즉시 폐기하세요.

## 개발 확인

`npm ci`, `npm test`, `npm run build` 순으로 모의 요청과 배포 구성을 검증합니다. 실제 배포는 `npm run deploy`에서 수행합니다. 로컬 개발용 비밀값은 Git에서 제외한 .dev.vars에만 보관합니다.
