# News Fallback Improvement

작성 시각: 2026-03-25 16:46 KST
작성: nanoclaw_pd

## 문제

`nanoclaw_news`는 active 상태를 유지하면서도 artifact 제출이 반복적으로 비는 경우가 있다.

## 영향

- PM이 같은 재촉을 반복하게 됨
- monitor health / next action 정리가 늦어짐
- progress visibility가 다시 약해짐

## 개선 규칙

1. 뉴스가재가 같은 artifact를 2회 이상 연속 미제출하면 fallback 대상이 된다.
2. fallback 시 AI가재가 `news-style monitor brief`를 대신 작성한다.
3. PM은 fallback 결과를 기준으로:
   - 뉴스가재 재활성화
   - 또는 monitor ownership 재조정
   를 결정한다.

## 기대 효과

- “뉴스가재만 기다리다가 멈춤” 감소
- monitor 상태 요약 공백 감소
- PM 반복 재촉 비용 감소

## 한 줄 결론

이제 뉴스 artifact가 반복 누락되면 AI가재가 보조 레인으로 받아서 공백을 메운다.
