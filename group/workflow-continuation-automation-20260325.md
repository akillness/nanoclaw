# Workflow Continuation Automation

작성 시각: 2026-03-25 08:20 KST
작성: nanoclaw_pd

## 목적

작업이 `analysis -> implementation -> verification -> PR -> merge -> landed -> next step` 흐름 중간에서 멈추지 않도록, 상태 감시를 넘어서 _다음 액션을 자동으로 이어붙이는_ 스케줄을 추가한다.

## 현재 문제

기존 스케줄은 아래 역할에 강하다.

- lane 상태 분류
- stale lane 재촉
- priority 전환

하지만 아래는 자동으로 닫지 못했다.

1. PR이 열렸는데 mergeable 상태로 오래 남는 경우
2. artifact가 생겼는데 next owner handoff가 안 이어지는 경우
3. blocker가 고정됐는데 더 좁은 follow-up work item이 안 열리는 경우

## 추가할 자동화

### 1. PR Merge Watch

- cron: `6,21,36,51 * * * *`
- 역할:
  - 우선순위 레인의 open PR 조회
  - mergeable / clean PR이면 자동 merge
  - merge 후 landed 확인
  - merge 안 되면 blocker owner만 짧게 보고

### 2. Workflow Continuation Watch

- cron: `14,29,44,59 * * * *`
- 역할:
  - 최신 `status-event` + artifact + open PR 상태를 함께 본다
  - `done`인데 next action이 안 열린 레인은 다음 work item을 자동 handoff
  - `blocker`인 레인은 더 좁은 unblock task를 자동 생성
  - artifact는 있는데 status-event가 약한 경우도 다음 owner를 열어 chain을 유지

## 우선순위 규칙

1. VARCO가 열려 있으면 VARCO 먼저
2. SSULORE는 VARCO가 막히지 않는 범위에서만 병렬
3. `PR open`은 우선순위 레인 종료가 아니다
4. `merge + landed 확인` 후에만 다음 lane을 연다

## 기대 효과

1. “PR까지만 가고 멈춤” 감소
2. “artifact는 있는데 다음 owner 없음” 감소
3. PM이 매번 수동으로 다음 레인을 열어야 하는 빈도 감소

## 한 줄 규칙

이제 스케줄은 상태만 보는 게 아니라, _작업이 끊기면 다음 액션을 자동으로 잇는_ 방향으로 동작해야 한다.
