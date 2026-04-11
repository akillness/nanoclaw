# Current Workflow Improvement Spec

작성 시각: 2026-03-27 08:30 KST
작성: nanoclaw_pd
입력 survey: `.survey/current-workflow-improvement/`

## Overview

현재 nanoclaw workflow는 기능적으로는 충분히 진화했지만, 운영자가 느끼는 실제 병목은 여전히 `진행 가시성`과 `flow continuation`이다. 이 문서는 지금 상태에서 가장 실효성이 높은 개선만 좁혀서 다음 실행 기준으로 전달한다.

## Problem Statement

현재 구조의 문제는 “작업을 못 한다”가 아니라 아래 3가지다.

1. PM이 여러 surface를 다시 합쳐야 현재 상태를 알 수 있다.
2. 뉴스 lane의 artifact/status surface가 약해 fallback이 반복된다.
3. schedule가 많아져서 다음 owner 개시를 놓치는 순간이 생긴다.

## Goals

- `active lane -> visible artifact/status -> next owner` 체인을 더 안정화한다.
- 뉴스 lane의 monitor visibility 공백을 줄인다.
- PD의 scheduler overload를 더 키우지 않고 visibility를 높인다.

## Non-Goals

- 새 팀 역할 추가
- 새로운 외부 도구 도입
- 기존 scheduler 전면 교체

## Solution Design

### 1. Single Summary Surface

다음 개선 타깃은 “하나의 요약 surface”다.

요구:
- active lane
- latest artifact
- latest status-event
- stale 여부
- next owner 유무

출력:
- `group/current-workflow-state-*.md` 또는 동등한 single summary artifact

### 2. News Fallback Normalization

뉴스 artifact가 2회 연속 비면 자동 fallback이 열리도록 유지한다.

요구:
- fallback open
- ownership 판단
- 복귀 조건 명시

현재 기준:
- `news-fallback-improvement-20260325.md`
- `news-fallback-status-20260325.md`

### 3. AI Synthesis as Default Support Layer

PD는 감시/판단에 집중하고, AI는 다음을 기본으로 맡는다.

- brief tightening
- blocker compression
- acceptance note
- next owner 메모

현재 기준:
- `ai-workload-rebalance-20260325.md`

## Immediate Execution Plan

### Phase 1

- 현재 스케줄 유지
- single summary surface 설계 메모 1개 작성

### Phase 2

- single summary surface를 한 파일 또는 한 command로 구현
- artifact gap / news fallback / next owner 누락을 한 번에 보게 만들기

### Phase 3

- 기존 스케줄 중 중복되는 것을 줄여 PD active scheduler 수를 낮춘다

## Monitoring and Alerting

- 뉴스 artifact 2회 연속 누락 시 fallback
- done + next owner 없음 시 continuation
- PR mergeable 시 merge watch
- artifact 있음 + status-event 약함 시 artifact gap watch

## Open Questions

1. single summary surface를 파일로 남길지 명령형으로 둘지
2. PD active scheduler를 몇 개까지 허용할지
3. 뉴스 fallback을 AI 고정으로 둘지, 상황 따라 PD/AI가 번갈아 받을지

## One-line Decision

지금 nanoclaw workflow의 다음 개선은 “새 workflow 추가”가 아니라, `single summary surface`를 만들어 PM이 현재 상태와 다음 owner를 한 번에 보게 하는 것이다.
