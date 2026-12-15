# 프로젝트 단위 YAML 연결

프로젝트의 공통 연결은 저장소 기본 브랜치의 `.cloud-pm/project.yaml`에 한 번 선언한다. 태스크마다 온톨로지 연결을 반복하지 않는다. 해당 프로젝트의 기존·신규·하위 태스크가 같은 온톨로지 프로젝트 범위를 사용한다.

```yaml
version: 1
workspace: main
project: customer-platform
ontology:
  topicId: 11111111-1111-4111-8111-111111111111
```

`workspace`와 `project`에는 Cloud PM의 내부 ID, `topicId`에는 온톨로지 프로젝트 UUID를 넣는다. 이 파일은 기존 프로젝트에 연결된 저장소 안에서만 적용된다. 파일을 추가해도 프로젝트·태스크·권한을 자동 생성하거나 저장소를 추가하지 않는다. 정책·용어의 본문을 YAML에 복제하지 않는다.

2026-12-14 결정에 따라 온톨로지에 연결하는 프로젝트는 Cloud PM 서버에 온톨로지 프로젝트 UUID를 저장하고, 프로젝트 YAML의 `ontology.topicId`에도 같은 값을 명시한다. 개발자가 YAML 변경을 머지하며 태스크는 프로젝트 연결을 상속한다. 현재는 기본 브랜치 YAML 색인까지 구현했으며 서버에 프로젝트 연결을 저장하고 두 값을 대조하는 기능은 후속 개발 대상이다.

## 선택적인 태스크 완료 조건

PR 자동 완료가 필요한 작업만 프로젝트 파일의 `tasks` 배열에 추가한다. `version`, `workspace`, `project`는 상위 값을 사용한다. `feature`는 기존 기능 구분이 필요한 경우에만 지정한다. 이 목록에 없는 태스크도 프로젝트의 온톨로지 연결을 사용하며 직접 완료할 수 있다.

```yaml
tasks:
  - task: TASK-123
    completion:
      all:
        - pull_request:
            repository: soldoc-kr/backend
            number: 142
            state: merged
            target_branch: main
```

기존 `.cloud-pm/tasks/*.yaml`도 계속 지원한다. 개별 파일에서는 `project`와 `version`을 지정하며 `workspace`는 선택 사항이다. 프로젝트 파일과 개별 파일, 또는 여러 저장소에 같은 워크스페이스·프로젝트·태스크의 완료 조건이 겹치면 자동 완료에서 제외한다. 우선순위로 임의 덮어쓰지 않는다. 기존 파일의 `workspace` 생략은 종전 호환 동작을 유지하므로 새 파일은 명시를 권장한다.

## 동기화와 조회 계약

GitHub 동기화 또는 기본 브랜치 push 웹훅이 동일 커밋의 프로젝트 파일과 개별 파일을 색인한다. 기존 태스크 전용 색인은 워커 시작 시 한 번 갱신한다. 파일당 최대 64 KiB, 프로젝트 파일의 완료 조건은 최대 500개다. 중복 키·별칭·알 수 없는 필드·잘못된 UUID는 거부한다. 프로젝트 파일은 `.yaml`만 지원한다.

- `GET /api/projects/configuration?project=<ID>`: 프로젝트 공통 연결과 파일별 출처.
- `GET /api/tasks/configuration?task=<ID>`: 프로젝트에서 상속한 연결과 해당 태스크 완료 조건.
- MCP: `get_project_configuration`, `get_task_configuration`. 읽기 권한으로 사용하며 웹과 같은 서비스를 호출한다.

응답은 `workspace`, `project`, 선택적 `task`, `configuration`(status, sources, errors), `ontology`를 반환한다. 태스크 조회에는 `inheritedFrom`과 `completion`이 추가된다. `configuration.status`는 `unconfigured`, `configured`, `conflict`, `invalid`다. 온톨로지 연결이 서로 다르면 `conflict`, 연결 저장소의 프로젝트 파일 검증 오류는 `invalid`이며 `ontology`를 반환하지 않는다. 출처에는 저장소·경로·브랜치·커밋 SHA·마지막 색인 시각·선언된 topicId를 포함하며, 오류에는 저장소·경로·메시지를 제공한다. `completion`은 유일하고 현재 프로젝트 저장소 범위 안인 조건만 반환한다.

모든 응답은 `Cache-Control: no-store`이며 미인증 401, 잘못된 입력 400, 없는 항목·접근 불가 404다. 다른 워크스페이스의 설정은 제외한다. 읽기 요청은 외부 API나 업무 데이터를 수정하지 않는다.

이 단계는 **연결 설정·상속·완료 조건 통합**을 구현한다. `ontology.availability=not_checked`는 문서 API를 아직 조회하지 않았다는 뜻이다. 정책·용어 실제 수집·검색과 기존 데이터 이관은 온톨로지 서비스 API 계약·접속 설정을 연결하는 다음 단계이며, 현재 로컬 정책을 원격 정본으로 표시하지 않는다.

## 검증

`npm test`, `npm run typecheck`, `npm run build`로 공통 서비스·HTTP·MCP와 기존 기능을 확인한다. GitHub HTTP 모의 검사는 아래 명령으로 실행한다. 실제 자격 증명 없이 합성 데이터만 사용하며 온톨로지 실서비스는 호출하지 않는다.

```bash
postman simulation run postman/simulations/github-project-configuration.sim.yaml --proxy --no-history --lift 'node --use-env-proxy --import tsx tests/project-configuration-simulation.ts'
```

2026-12-11 로컬 작업 트리에서 전체 테스트 247개·타입 검사·프로덕션 빌드가 통과했다. HTTP 모의 요청 24개, 실제 외부 전달 0개를 확인했다. MCP는 SDK 클라이언트의 연결·도구 호출·오류 응답으로 검증했으며 Claude 계정의 실제 연결 확인은 포함하지 않는다. 변경 파일 포맷 검사는 통과했고 전체 lint에는 도구 캐시 `.impeccable/hook.cache.json`의 포맷 1건이 남아 있다.
