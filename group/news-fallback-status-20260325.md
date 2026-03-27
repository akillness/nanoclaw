# News Fallback Status

작성 시각: 2026-03-25
work_item_id: `news-fallback-ai-20260325`
parent_request_id: `news-fallback-20260325`

## current monitor health

- `nanoclaw_news` 는 현재 `status-events/latest.json` surface 가 없다.
- `pd-progress-heartbeat-20260320` 는 `last_run=2026-03-22` 이후 stale 상태로 보인다.
- 즉 지금 문제는 _뉴스 신호 부재_ 보다 _뉴스 monitor visibility 부재_ 쪽이 더 크다.

## 오늘 필요한 monitor action 1개

- `nanoclaw_news` 가 오늘 안에 최소 1회
  - 실제 monitor run 성공
  - 또는 동등한 structured `status-event`
  를 남겨 `latest.json` surface 를 복구한다.

## ownership 제안

- `nanoclaw_news` 재활성화 전까지는
  - AI/PD fallback 이 monitor brief 를 임시로 메운다.
- 재활성화 기준:
  - `nanoclaw_news/status-events/latest.json` 생성
  - monitor 관련 artifact 1개 확인
  - stale schedule 1개 이상 재가동 확인
- 그 시점부터 ownership 을 다시 `nanoclaw_news` 로 돌리는 것이 맞다.
