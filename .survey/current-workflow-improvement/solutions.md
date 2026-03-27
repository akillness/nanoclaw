# Solutions

## Solutions

현재 nanoclaw 내부 상태를 기준으로 실효성이 높은 개선은 4개다.

1. status-event 강제 힌트 삽입
2. artifact fallback summary
3. AI brief synthesis ownership 확대
4. 뉴스 fallback + artifact gap watch

## Frequency Ranking

1. `artifact는 있는데 summary에 늦게 잡힘`
2. `뉴스 monitor artifact 누락`
3. `PD 스케줄 편중`
4. `next owner handoff 누락`

## Categories

### A. Visibility

- `status-event`
- artifact fallback
- latest summary
- schedule health visibility

### B. Continuation

- PR merge watch
- workflow continuation watch
- parent request rollup

### C. Load Distribution

- AI brief synthesis watch
- AI morning ops brief
- news fallback

### D. Escalation

- artifact gap watch
- worker activation burst
- repeat silence escalation

## Key Insight

현재 nanoclaw의 핵심 개선 방향은 새 workflow를 더 만드는 것이 아니라, 이미 만든 workflow가 _중간에 멈췄을 때 자동으로 다음 액션을 여는 것_ 이다. 특히 `뉴스 -> AI fallback`, `artifact gap watch`, `AI synthesis ownership` 세 축이 가장 실효성이 높다.

