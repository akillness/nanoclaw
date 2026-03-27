# Context

## Workflow Context

현재 nanoclaw workflow는 다음 구조를 가진다.

- PD: lane audit, idle enforcement, priority transition, merge watch, continuation watch
- AI: brief synthesis, doc sync, daily design
- Engine: 구현/검증
- News: monitor / heartbeat

즉, 기본 구조는 맞지만 운영 중 실제 병목은 다음에서 반복된다.

1. `nanoclaw_news` artifact 누락
2. `status-event`가 없거나 늦어 PM summary가 뒤늦게 보이는 문제
3. PD active schedule 수 증가
4. `PR -> merge -> landed -> next owner` 사이 단계가 사람 판단에 다시 의존하는 구간

## Affected Users

- `nanoclaw_pd`: 상태 판단, 재촉, 다음 owner 개시에 과부하가 걸린다.
- `nanoclaw_ai`: brief는 잘 쓰지만 어떤 lane을 먼저 받아야 하는지 더 명확한 synthesis ownership이 필요하다.
- `nanoclaw_engine`: 구현은 진행되지만 “어디까지 닫혔는지”를 브라우저/로그 증거로 남기는 기준이 자주 흔들린다.
- `nanoclaw_news`: 실제 monitor 실행보다 visible artifact와 status surface가 약해 PM visibility hole을 만든다.

## Current Workarounds

- artifact fallback으로 status-event 부재를 보완한다.
- 뉴스가재가 조용하면 AI fallback brief가 monitor 역할을 임시로 메운다.
- stale lane은 짧은 handoff로 계속 재촉한다.
- mergeable PR은 별도 merge watch가 닫는다.

## Adjacent Problems

- active schedule이 많아질수록 PD가 “어떤 스케줄이 무엇을 담당하는지”를 다시 해석해야 한다.
- 일부 work item은 `parent_request_id` 정합성이 약해 rollup이 늦었다.
- browser evidence가 partial이면 close 기준이 흔들린다.

## User Voices

- “왜 진행되는걸 체크하지 못하는거 같지”
- “모니터링을 강화해야겠는데”
- “모두 진행시키고 진행하는 플로우와 모니터링해서 재촉하는 플로우를 강화”
- “편중된 업무를 ai가재와 나눠서 진행하자”

즉, 핵심 불만은 생산성 자체보다 `진행 가시성`과 `flow continuation`이다.

