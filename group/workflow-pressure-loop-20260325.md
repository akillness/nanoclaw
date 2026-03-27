# Workflow Pressure Loop

작성 시각: 2026-03-25 09:41 KST
작성: nanoclaw_pd

## 목적

모든 가재가 현재 레인을 실제로 계속 진행하게 만들고, PM이 중간 진행과 끊김을 더 빨리 잡아낼 수 있게 한다.

## 강화 포인트

### 1. Worker Activation Burst

- 아침 / 점심 / 저녁에 전체 레인 현재 상태를 강제로 다시 묻게 한다.
- 목표:
  - silence 방지
  - “active인데 조용함” 해소

### 2. Parent Request Rollup

- 최근 `parent_request_id` 별 상태를 묶어서 본다.
- 목표:
  - progress가 worker별로 흩어지는 문제 감소
  - 다음 owner가 안 열린 레인 빠르게 발견

### 3. Artifact Gap Watch

- 상태 이벤트나 handoff는 있었는데 artifact가 비어 있는 레인을 별도로 본다
- 목표:
  - “activity는 있었지만 산출물 없음”을 더 빨리 잡기
  - 같은 레인이 2회 연속 artifact 미제출이면 escalation

### 4. Pressure Loop

- stale lane은 한 번만 재촉하지 않는다.
- 같은 이유로 다시 멈추면 더 짧은 unblock task 또는 명시적 escalation으로 넘어간다.

## 운영 규칙

1. worker가 90분 이상 새 artifact / status-event 없이 조용하면 activation 대상
2. done인데 다음 owner가 안 열리면 continuation 대상
3. PR이 clean이면 merge watch가 닫는다
4. merge 뒤 landed 확인이 없으면 close로 보지 않는다

## 한 줄 결론

이제 workflow 감시는 “보는 것”에서 끝나지 않고, 일정 간격으로 다시 움직이게 만드는 방향으로 강화한다.
