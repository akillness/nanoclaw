# AI Workload Rebalance

작성 시각: 2026-03-25 08:47 KST
작성: nanoclaw_pd

## 목적

PD에 몰린 `정리/요약/brief drafting` 부담을 AI가재로 넘기고, PD는 `우선순위 결정 / merge / stale 대응`에 더 집중한다.

## PD가 계속 맡을 것

- 우선순위 잠금
- merge watch
- idle enforcement
- priority transition
- blocker escalation

## AI가재로 넘길 것

- active lane 상태 요약
- blocker compression
- 다음 brief / acceptance note 작성
- implementation 전 spec tightening
- summary용 한 줄 next action 정리

## 운영 원칙

1. PD는 감시와 의사결정 중심
2. AI는 문서형 follow-through 중심
3. 엔진은 구현/검증
4. 뉴스는 monitor / 외부 변화

## 적용 방법

### 1. AI Brief Synthesis Watch

- active lane artifact / status를 읽고
- blocker가 있으면 더 좁은 brief를 쓴다
- 구현 직전이면 acceptance / smoke test 기준을 적는다

### 2. AI Morning Ops Brief

- 아침마다 current lane 요약
- 필요한 spec/review 문서 1개 추천

## 한 줄 결론

PD는 `보는 사람`, AI는 `정리해주는 사람` 쪽으로 더 분리한다.

## 현재 active lane 우선순위

### 1. VARCO

- 현재 상태:
  - `text2sound endpoint/auth mismatch` 는 정리됨
  - `image-to-3d contract alignment` 가 현재 1순위 brief 축
  - gameplay 쪽은 엔진 레인이 진행 중이므로 AI는 contract / acceptance / smoke 기준 정리에 집중
- AI가 우선 남길 것:
  - `group/varco-image3d-brief-20260324.md` 기준 구현 전/후 delta note
  - real API smoke 결과가 생기면 success/failure 해석 brief
  - merge 전 acceptance checklist

### 2. SSULORE

- 현재 상태:
  - `verification recovery` 레인은 이미 잠김
  - `Gemini runtime-path update` 는 문서 + smoke helper 까지 전진
  - 남은 것은 `runtime secret 주입 후 1회 실 smoke` 와 `dirty worktree 정리`
- AI가 우선 남길 것:
  - blocker compression note
  - runtime-path summary
  - next owner / next action 한 줄 close note

## AI가 active lane에서 바로 맡을 산출물

1. lane summary
   - 지금 상태 / 최근 전진 / blocker / 다음 한 줄 액션
2. brief
   - 구현 직전 contract 정리
   - must / should / acceptance / smoke test 고정
3. acceptance delta
   - 구현 후 문서 기준 어디까지 닫혔는지 판정
4. close note
   - lane 종료 또는 blocker 고정 시 owner/action 을 명확히 남김

## 오늘 우선 출력

1. VARCO 쪽
   - image-to-3d implementation delta / acceptance note
2. SSULORE 쪽
   - Gemini lane close note + runtime smoke next action
