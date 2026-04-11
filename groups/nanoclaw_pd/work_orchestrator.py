#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from runtime_paths import GROUP_DIR, PROJECT_DIR


ROOT = PROJECT_DIR if (PROJECT_DIR / "data" / "ipc").exists() else GROUP_DIR.parents[1]
IPC_BASE = ROOT / "data" / "ipc"
MESSAGES_DB = ROOT / "store" / "messages.db"
DISPATCH_TRACKER = IPC_BASE / "nanoclaw_pd" / "dispatch-tracker.json"
BRIDGE = GROUP_DIR / "agent-bridge.py"
DEFAULT_TIMEZONE = ZoneInfo("Asia/Seoul")


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def save_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def visible_groups() -> dict[str, dict]:
    result = subprocess.run(
        ["python3", str(BRIDGE), "list", "--source-group", "nanoclaw_pd"],
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(result.stdout)
    groups = payload.get("groups", [])
    return {group["jid"]: group for group in groups}


def visible_groups_by_folder() -> dict[str, dict]:
    resolved: dict[str, dict] = {}
    for group in visible_groups().values():
        folder = group.get("folder")
        jid = group.get("jid", "")
        if not folder and "::" in jid:
            folder = jid.split("::", 1)[1]
        if folder:
            resolved[folder] = {**group, "folder": folder}
    return resolved


def slugify(value: str) -> str:
    normalized = re.sub(r"[^a-zA-Z0-9]+", "-", value.strip().lower())
    return normalized.strip("-") or "request"


def now_stamp() -> str:
    return datetime.now(DEFAULT_TIMEZONE).strftime("%Y%m%d-%H%M%S")


def compact_goal(text: str, max_len: int = 72) -> str:
    clean = " ".join(text.split())
    return clean if len(clean) <= max_len else f"{clean[: max_len - 3].rstrip()}..."


def default_artifact_path(lane: str, parent_request_id: str, index: int) -> str:
    artifacts_dir = GROUP_DIR / "artifacts"
    filename = f"{parent_request_id}-{index:02d}-{lane}.md"
    return str(artifacts_dir / filename)


def status_event_hint(item: dict) -> str:
    work_item_id = item.get("work_item_id") or ""
    parent_request_id = item.get("parent_request_id") or ""
    artifact_path = item.get("artifact_path") or ""
    sender = item.get("owner") or item.get("target_jid") or "worker"
    return (
        "\n\nReporting requirements:\n"
        "- Immediately send an ack status event when work starts.\n"
        "- The ack must explicitly say the work was received and include the first plan/approach in 1-2 lines.\n"
        "- Send a milestone status event when you hit a meaningful checkpoint.\n"
        "- Send a blocker status event if blocked.\n"
        "- Send a done status event when the artifact is ready.\n"
        "Use this command format exactly:\n"
        f"python3 {BRIDGE} status-event "
        f"--source-group {sender} "
        f"--work-item-id {work_item_id} "
        f"--parent-request-id {parent_request_id} "
        "--state ack|milestone|blocker|done "
        "--summary '<short text>' "
        f"--artifact-path '{artifact_path}' "
        "--next-action '<short text>'\n"
        "Ack summary format:\n"
        "- received: <work item received>\n"
        "- plan: <first step or immediate approach>\n"
    )


def infer_lanes(request_text: str) -> list[dict]:
    normalized = request_text.lower()
    lanes: list[dict] = []

    def add_lane(folder: str, owner: str, goal: str, instruction: str) -> None:
        lanes.append(
            {
                "folder": folder,
                "owner": owner,
                "goal": goal,
                "text": instruction,
            }
        )

    analysis_terms = [
        "research", "analy", "spec", "document", "doc", "plan", "prd",
        "audit", "workflow", "progress", "workload", "bottleneck", "healthcheck", "improve",
        "정리", "분석", "기획", "문서", "요약", "설계", "점검", "감사", "병목", "워크플로", "진행",
    ]
    engine_terms = [
        "implement", "build", "fix", "debug", "test", "deploy", "refactor",
        "api", "code", "integration", "성능", "개발", "구현", "수정", "테스트", "배포",
    ]
    news_terms = [
        "survey", "trend", "competitor", "news", "gmail", "email", "mail",
        "calendar", "monitor", "outreach", "report", "서베이", "트렌드", "뉴스", "메일",
        "지메일", "캘린더", "모니터", "대외", "리서치",
    ]

    wants_analysis = any(term in normalized for term in analysis_terms)
    wants_engine = any(term in normalized for term in engine_terms)
    wants_news = any(term in normalized for term in news_terms)

    if wants_analysis or (not wants_engine and not wants_news):
        add_lane(
            "nanoclaw_ai",
            "nanoclaw_ai",
            "Research, analysis, or structured specification support",
            (
                "Handle the analysis/specification lane for this request. "
                "Produce a concise artifact with assumptions, findings, and next actions.\n\n"
                f"Request:\n{request_text}"
            ),
        )
    if wants_engine or "ship" in normalized or "release" in normalized:
        add_lane(
            "nanoclaw_engine",
            "nanoclaw_engine",
            "Implementation, debugging, or validation work",
            (
                "Handle the implementation/verification lane for this request. "
                "Focus on concrete code or system changes, validation, and blockers.\n\n"
                f"Request:\n{request_text}"
            ),
        )
    if wants_news or "follow up" in normalized or "external" in normalized:
        add_lane(
            "nanoclaw_news",
            "nanoclaw_news",
            "Survey, monitoring, inbox, or external communication support",
            (
                "Handle the survey/monitoring/communication lane for this request. "
                "Focus on external signals, inbox, outreach, or monitoring deliverables.\n\n"
                f"Request:\n{request_text}"
            ),
        )

    unique: list[dict] = []
    seen: set[str] = set()
    for lane in lanes:
        folder = lane["folder"]
        if folder in seen:
            continue
        seen.add(folder)
        unique.append(lane)
    return unique


def build_auto_spec(
    request_text: str,
    parent_request_id: str | None,
    deadline: str | None,
) -> dict:
    parent_id = parent_request_id or f"pd-auto-{now_stamp()}-{slugify(request_text)[:24]}"
    groups_by_folder = visible_groups_by_folder()
    items = []

    for index, lane in enumerate(infer_lanes(request_text), start=1):
        group = groups_by_folder.get(lane["folder"])
        if not group:
            continue
        work_item_id = f"{parent_id}-{lane['folder'].replace('nanoclaw_', '')}"
        items.append(
            {
                "work_item_id": work_item_id,
                "parent_request_id": parent_id,
                "target_jid": group["jid"],
                "owner": lane["owner"],
                "goal": lane["goal"],
                "artifact_path": default_artifact_path(lane["folder"], parent_id, index),
                "deadline": deadline,
                "report_contract": "ack,milestone,blocker,done",
                "notes": "Dispatched automatically by nanoclaw_pd work orchestrator.",
                "text": lane["text"],
            }
        )

    return {
        "parent_request_id": parent_id,
        "request_text": request_text,
        "items": items,
    }


def dispatch_work_item(item: dict) -> dict:
    handoff_text = f"{item['text']}{status_event_hint(item)}"
    cmd = [
        "python3",
        str(BRIDGE),
        "handoff",
        "--source-group",
        "nanoclaw_pd",
        "--target-jid",
        item["target_jid"],
        "--text",
        handoff_text,
        "--sender",
        "nanoclaw_pd",
        "--work-item-id",
        item["work_item_id"],
    ]

    optional_args = {
        "--parent-request-id": item.get("parent_request_id"),
        "--owner": item.get("owner"),
        "--goal": item.get("goal"),
        "--artifact-path": item.get("artifact_path"),
        "--deadline": item.get("deadline"),
        "--report-contract": item.get("report_contract"),
        "--notes": item.get("notes"),
    }

    for flag, value in optional_args.items():
        if value:
            cmd.extend([flag, value])

    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode == 0:
        remember_dispatch(item)
    return {
        "work_item_id": item["work_item_id"],
        "target_jid": item["target_jid"],
        "ok": result.returncode == 0,
        "stdout": result.stdout.strip(),
        "stderr": result.stderr.strip(),
    }


def remember_dispatch(item: dict) -> None:
    payload = {}
    if DISPATCH_TRACKER.exists():
        try:
            payload = load_json(DISPATCH_TRACKER)
        except Exception:
            payload = {}

    payload[item["work_item_id"]] = {
        "work_item_id": item.get("work_item_id"),
        "parent_request_id": item.get("parent_request_id"),
        "target_jid": item.get("target_jid"),
        "owner": item.get("owner"),
        "artifact_path": item.get("artifact_path"),
        "dispatched_at": datetime.now(DEFAULT_TIMEZONE).isoformat(),
        "summary": "dispatched to worker, waiting for first status event",
        "next_action": "wait for worker ack or milestone",
    }
    save_json(DISPATCH_TRACKER, payload)


def cmd_fanout(args: argparse.Namespace) -> int:
    spec = load_json(Path(args.spec))
    parent_request_id = spec.get("parent_request_id")
    items = spec.get("items", [])
    if not isinstance(items, list) or not items:
        print("spec.items must be a non-empty array", file=sys.stderr)
        return 1

    known_groups = visible_groups()
    results = []
    for item in items:
        target_jid = item.get("target_jid")
        if not target_jid or target_jid not in known_groups:
            results.append(
                {
                    "work_item_id": item.get("work_item_id"),
                    "target_jid": target_jid,
                    "ok": False,
                    "stderr": "target_jid is missing or not visible to nanoclaw_pd",
                }
            )
            continue

        if parent_request_id and not item.get("parent_request_id"):
            item["parent_request_id"] = parent_request_id
        if not item.get("report_contract"):
            item["report_contract"] = "ack,milestone,blocker,done"

        results.append(dispatch_work_item(item))

    payload = {
        "parent_request_id": parent_request_id,
        "results": results,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if all(r.get("ok") for r in results) else 1


def latest_statuses() -> dict[str, list[dict]]:
    summary: dict[str, list[dict]] = {}
    for group_dir in IPC_BASE.iterdir():
        if not group_dir.is_dir():
            continue
        latest_file = group_dir / "status-events" / "latest.json"
        if not latest_file.exists():
            continue
        latest_payload = load_json(latest_file)
        summary[group_dir.name] = list(latest_payload.values())
    return summary


def missing_status_groups() -> list[str]:
    missing: list[str] = []
    for folder in visible_groups_by_folder():
        latest_file = IPC_BASE / folder / "status-events" / "latest.json"
        if not latest_file.exists():
            missing.append(folder)
    return sorted(missing)


def artifact_fallbacks(parent_request_id: str | None, work_item_prefix: str | None) -> list[dict]:
    if not GROUP_DIR.exists():
        return []
    artifacts_dir = GROUP_DIR / "artifacts"
    if not artifacts_dir.exists():
        return []

    results = []
    for path in sorted(artifacts_dir.glob("*.md")):
        name = path.name
        if parent_request_id and not name.startswith(parent_request_id):
            continue
        if work_item_prefix and not name.startswith(work_item_prefix):
            continue
        stats = path.stat()
        results.append(
            {
                "group": "artifact_fallback",
                "work_item_id": None,
                "state": "artifact_only",
                "summary": f"Artifact exists without structured status event: {name}",
                "artifact_path": str(path),
                "blocker": None,
                "next_action": "Backfill status-event usage for this lane",
                "recorded_at": datetime.fromtimestamp(stats.st_mtime, tz=DEFAULT_TIMEZONE).isoformat(),
            }
        )
    return results


def dispatch_fallbacks(parent_request_id: str | None, work_item_prefix: str | None) -> list[dict]:
    if not DISPATCH_TRACKER.exists():
        return []

    try:
        tracked = load_json(DISPATCH_TRACKER)
    except Exception:
        return []

    results = []
    for item in tracked.values():
        work_item_id = item.get("work_item_id")
        if parent_request_id:
            matches_parent = item.get("parent_request_id") == parent_request_id
            matches_prefix = bool(work_item_id and str(work_item_id).startswith(f"{parent_request_id}-"))
            if not matches_parent and not matches_prefix:
                continue
        if work_item_prefix and (not work_item_id or not str(work_item_id).startswith(work_item_prefix)):
            continue

        results.append(
            {
                "group": "dispatch_fallback",
                "work_item_id": work_item_id,
                "state": "dispatched_waiting_ack",
                "summary": item.get("summary"),
                "artifact_path": item.get("artifact_path"),
                "artifact_exists": artifact_exists(item.get("artifact_path")),
                "blocker": None,
                "next_action": item.get("next_action"),
                "recorded_at": item.get("dispatched_at"),
                "age_minutes": age_minutes(item.get("dispatched_at")),
                "stale": stale_flag("ack", age_minutes(item.get("dispatched_at"))),
            }
        )
    return results


def artifact_exists(path: str | None) -> bool | None:
    if not path:
        return None
    return Path(path).exists()


def parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        normalized = value.replace("Z", "+00:00")
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=DEFAULT_TIMEZONE)
        return dt.astimezone(DEFAULT_TIMEZONE)
    except Exception:
        return None


def age_minutes(recorded_at: str | None) -> float | None:
    dt = parse_iso(recorded_at)
    if dt is None:
        return None
    return round((datetime.now(DEFAULT_TIMEZONE) - dt).total_seconds() / 60, 1)


def stale_flag(state: str | None, age_min: float | None) -> bool:
    if age_min is None or state in {"done", "blocker", "artifact_only"}:
        return False
    if state == "ack" and age_min >= 30:
        return True
    if state == "milestone" and age_min >= 60:
        return True
    return False


def schedule_alerts() -> list[dict]:
    if not MESSAGES_DB.exists():
        return []

    import sqlite3

    now = datetime.now(DEFAULT_TIMEZONE)
    con = sqlite3.connect(MESSAGES_DB)
    con.row_factory = sqlite3.Row
    cur = con.cursor()
    rows = cur.execute(
        """
        SELECT id, group_folder, schedule_type, schedule_value, next_run, last_run, context_mode
        FROM scheduled_tasks
        WHERE status='active'
        ORDER BY created_at DESC
        """
    ).fetchall()
    alerts: list[dict] = []
    for row in rows:
        next_run = parse_iso(row["next_run"])
        last_run = parse_iso(row["last_run"])
        overdue = bool(next_run and next_run <= now)
        long_stale = bool(last_run and (now - last_run).total_seconds() >= 12 * 3600)
        never_ran = last_run is None
        missing_next_run = next_run is None

        # Do not alert on future schedules that simply have not fired yet.
        should_alert = overdue or long_stale or (never_ran and missing_next_run)
        if should_alert:
            alerts.append(
                {
                    "id": row["id"],
                    "group_folder": row["group_folder"],
                    "schedule_type": row["schedule_type"],
                    "schedule_value": row["schedule_value"],
                    "next_run": row["next_run"],
                    "last_run": row["last_run"],
                    "context_mode": row["context_mode"],
                    "overdue": overdue,
                    "never_ran": never_ran,
                    "stale_last_run": long_stale,
                }
            )
    con.close()
    return alerts


def cmd_summary(args: argparse.Namespace) -> int:
    parent_request_id = args.parent_request_id
    work_item_prefix = args.work_item_prefix
    results = []

    for group_name, events in latest_statuses().items():
        for event in events:
            work_item_id = event.get("workItemId")
            event_parent_request_id = event.get("parentRequestId")
            if parent_request_id:
                matches_parent_id = event_parent_request_id == parent_request_id
                matches_work_item_prefix = bool(
                    work_item_id and str(work_item_id).startswith(f"{parent_request_id}-")
                )
                if not matches_parent_id and not matches_work_item_prefix:
                    continue
            if work_item_prefix and (not work_item_id or not str(work_item_id).startswith(work_item_prefix)):
                continue
            results.append(
                {
                    "group": group_name,
                    "work_item_id": work_item_id,
                    "state": event.get("state"),
                    "summary": event.get("summary"),
                    "artifact_path": event.get("artifactPath"),
                    "artifact_exists": artifact_exists(event.get("artifactPath")),
                    "blocker": event.get("blocker"),
                    "next_action": event.get("nextAction"),
                    "recorded_at": event.get("recordedAt"),
                    "age_minutes": age_minutes(event.get("recordedAt")),
                    "stale": stale_flag(event.get("state"), age_minutes(event.get("recordedAt"))),
                }
            )

    if parent_request_id or work_item_prefix:
        known_work_items = {item.get("work_item_id") for item in results if item.get("work_item_id")}
        known_artifacts = {item.get("artifact_path") for item in results if item.get("artifact_path")}
        for fallback in dispatch_fallbacks(parent_request_id, work_item_prefix):
            if fallback["work_item_id"] in known_work_items:
                continue
            results.append(fallback)
        for fallback in artifact_fallbacks(parent_request_id, work_item_prefix):
            if fallback["artifact_path"] in known_artifacts:
                continue
            results.append(fallback)

    results.sort(key=lambda item: (item.get("work_item_id") or "", item.get("recorded_at") or ""))
    print(
        json.dumps(
            {
                "results": results,
                "missing_status_groups": missing_status_groups(),
                "schedule_alerts": schedule_alerts(),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def cmd_auto(args: argparse.Namespace) -> int:
    spec = build_auto_spec(
        request_text=args.request,
        parent_request_id=args.parent_request_id,
        deadline=args.deadline,
    )
    items = spec.get("items", [])
    if not items:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "No visible worker lanes available for automatic fanout",
                    "parent_request_id": spec["parent_request_id"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 1

    results = []
    for item in items:
        results.append(dispatch_work_item(item))

    payload = {
        "ok": all(result.get("ok") for result in results),
        "parent_request_id": spec["parent_request_id"],
        "request_summary": compact_goal(args.request),
        "work_item_count": len(items),
        "items": items,
        "results": results,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if payload["ok"] else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="nanoclaw_pd parallel work orchestrator")
    subparsers = parser.add_subparsers(dest="command", required=True)

    fanout = subparsers.add_parser("fanout", help="dispatch multiple work items in parallel")
    fanout.add_argument("--spec", required=True, help="Path to JSON spec file")
    fanout.set_defaults(func=cmd_fanout)

    summary = subparsers.add_parser("summary", help="summarize structured status events")
    summary.add_argument("--parent-request-id")
    summary.add_argument("--work-item-prefix")
    summary.set_defaults(func=cmd_summary)

    auto = subparsers.add_parser(
        "auto",
        help="infer worker lanes from a PD request and dispatch parallel work items",
    )
    auto.add_argument("--request", required=True, help="Original PD request text")
    auto.add_argument("--parent-request-id")
    auto.add_argument("--deadline")
    auto.set_defaults(func=cmd_auto)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
