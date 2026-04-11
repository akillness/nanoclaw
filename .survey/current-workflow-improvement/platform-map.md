# Platform Map

## Settings

- `current_tasks.json`
- `status-events/latest.json`
- `groups/nanoclaw_pd/artifacts/`
- `group/*.md`

현재 workflow visibility는 위 4개 surface에 분산되어 있다.

## Rules

1. active lane은 artifact 또는 status-event 중 하나는 남겨야 한다.
2. `PR open`은 종료가 아니라 merge 전 상태다.
3. `done`인데 다음 owner가 안 열리면 continuation watch가 이어야 한다.
4. 뉴스 artifact가 반복 누락되면 AI fallback으로 전환한다.

## Hooks

- `pd-lane-audit-15m`
- `pd-idle-enforcement-15m`
- `pd-priority-transition-watch-30m`
- `pd-pr-merge-watch-15m`
- `pd-workflow-continuation-watch-15m`
- `pd-artifact-gap-watch-20m`
- `pd-worker-activation-burst`
- `pd-parent-request-rollup-20m`
- `pd-news-fallback-watch-30m`
- `ai-brief-synthesis-watch-30m`
- `ai-morning-ops-brief`

## Platform Gaps

1. PD schedule 수가 많아질수록 ownership 해석 비용이 다시 생긴다.
2. 뉴스 lane은 status surface가 약해 계속 fallback이 필요하다.
3. “active but quiet” 상태를 더 빨리 눈에 띄게 하는 단일 summary surface가 아직 없다.

