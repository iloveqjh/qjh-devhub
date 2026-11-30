"""Evaluate the structure and identity of supplied project acceptance records.

Evidence authenticity, authorization, and publishing remain separate decisions.
"""

import argparse
import json
from pathlib import Path


IDENTITY_FIELDS = (
    "task_id",
    "task_revision",
    "candidate_ref",
    "profile_version",
    "run_id",
)
RESULT_STATUSES = {"passed", "failed", "not_run", "skipped"}


class ReportError(ValueError):
    """The report does not satisfy the input contract."""


def unique_object(pairs):
    record = {}
    for key, value in pairs:
        if key in record:
            raise ReportError(f"A JSON object contains the duplicate key {key!r}.")
        record[key] = value
    return record


def require_object(value, location):
    if not isinstance(value, dict):
        raise ReportError(f"{location} must be an object.")
    return value


def require_text(record, field, location):
    value = record.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ReportError(f"{location}.{field} must be a non-empty string.")
    return value


def validate_identity(record, location):
    for field in IDENTITY_FIELDS:
        if field == "task_revision":
            revision = record.get(field)
            if type(revision) is not int or revision < 1:
                raise ReportError(f"{location}.task_revision must be a positive integer.")
        else:
            require_text(record, field, location)


def index_checks(records):
    checks = {}
    for index, value in enumerate(records):
        location = f"checks[{index}]"
        check = require_object(value, location)
        check_id = require_text(check, "id", location)
        if type(check.get("required")) is not bool:
            raise ReportError(f"{location}.required must be a boolean.")
        require_text(check, "source", location)
        require_text(check, "environment", location)
        if check_id in checks:
            raise ReportError(f"{location}.id duplicates check {check_id!r}.")
        checks[check_id] = check

    if not any(check["required"] for check in checks.values()):
        raise ReportError("checks must include at least one required check.")
    return checks


def index_results(records, current, checks):
    current_results = {}
    historical_check_ids = set()
    for index, value in enumerate(records):
        location = f"results[{index}]"
        result = require_object(value, location)
        check_id = require_text(result, "check_id", location)
        if check_id not in checks:
            raise ReportError(f"{location}.check_id references unknown check {check_id!r}.")

        validate_identity(result, location)
        require_text(result, "source", location)
        require_text(result, "environment", location)
        status = require_text(result, "status", location)
        if status not in RESULT_STATUSES:
            raise ReportError(f"{location}.status must be passed, failed, not_run, or skipped.")

        for field in ("observed", "evidence_ref", "reason"):
            if field in result:
                require_text(result, field, location)
        if status in {"passed", "failed"}:
            require_text(result, "observed", location)
            require_text(result, "evidence_ref", location)
        if status == "skipped":
            require_text(result, "reason", location)

        if any(result[field] != current[field] for field in IDENTITY_FIELDS):
            historical_check_ids.add(check_id)
            continue
        if check_id in current_results:
            raise ReportError(f"{location} duplicates the current result for check {check_id!r}.")
        current_results[check_id] = result

    return current_results, historical_check_ids


def assess_check(check, result, has_history):
    summary = {"id": check["id"], "required": check["required"]}
    if result is None:
        if has_history:
            return dict(summary, status="stale", reason="Only historical results are available.")
        return dict(summary, status="not_run", reason="No result was supplied for this check.")

    mismatches = []
    for field in ("source", "environment"):
        if result[field] != check[field]:
            mismatches.append(f"{field} expected {check[field]!r}, received {result[field]!r}")
    if mismatches:
        reason = "Current result has a mismatch: " + ", ".join(mismatches) + "."
        return dict(summary, status="not_run", reason=reason)

    summary["status"] = result["status"]
    if "reason" in result:
        summary["reason"] = result["reason"]
    elif result["status"] == "failed":
        summary["reason"] = result["observed"]
    elif result["status"] == "not_run":
        summary["reason"] = "The current result was recorded as not run."
    return summary


def evaluate(report):
    require_object(report, "report")
    current = require_object(report.get("current"), "current")
    validate_identity(current, "current")
    for field in ("checks", "results"):
        if not isinstance(report.get(field), list):
            raise ReportError(f"{field} must be an array.")

    checks = index_checks(report["checks"])
    current_results, historical_check_ids = index_results(report["results"], current, checks)
    summaries = [
        assess_check(check, current_results.get(check_id), check_id in historical_check_ids)
        for check_id, check in checks.items()
    ]
    blockers = [check["id"] for check in summaries if check["required"] and check["status"] != "passed"]
    return {
        "current": {field: current[field] for field in IDENTITY_FIELDS},
        "ready_for_owner_review": not blockers,
        "checks": summaries,
        "blocking_check_ids": blockers,
    }


def main():
    parser = argparse.ArgumentParser(
        description="Check supplied acceptance records for readiness for owner review.",
        epilog="This checks record structure and associations. Evidence authenticity, authorization, "
        "and publishing are separate decisions. Exit codes: 0 ready, 1 blocked, 2 invalid input.",
    )
    parser.add_argument("report", type=Path, help="path to the JSON report")
    args = parser.parse_args()

    try:
        with args.report.open(encoding="utf-8-sig") as file:
            report = json.load(file, object_pairs_hook=unique_object)
        outcome = evaluate(report)
    except (OSError, UnicodeError, json.JSONDecodeError, ReportError) as error:
        print(json.dumps({"error": str(error)}, indent=2))
        return 2

    print(json.dumps(outcome, indent=2))
    return 0 if outcome["ready_for_owner_review"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
