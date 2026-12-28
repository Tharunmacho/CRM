"""Monthly payroll attendance workbook and shared display helpers for the monthly statement."""
from __future__ import annotations

from datetime import date, datetime
from zoneinfo import ZoneInfo

from app.services import lead_xlsx

HIDDEN_ROLES = ("manager",)   # the MD is never in the attendance workbook; the Admin is (see staff_activity.attendance_report_member)
SUMMARY_SHEET = "Month overview"
DAILY_SHEET = "Daily record"
SUMMARY_COLUMNS = ("Employee", "Scheduled days", "Attended days", "Paid leave days", "Unpaid leave days",
                   "Absent days", "Punches to review (days)", "OT offset (min)", "Net unpaid (min)")
DAILY_COLUMNS = ("Employee", "Date", "Status", "Punch review", "Login", "Logout", "Covered minutes", "Unpaid minutes before OT")
STATUS_WORDS = {"P": "Present", "LT": "Late", "EE": "Early exit", "PP": "Paid permission", "OD": "Official duty", "WFH": "Work from home",
                "PL": "Paid leave", "UL": "Unpaid leave", "A": "Absent", "MP": "Missed check-in or out", "WO": "Weekly off", "H": "Holiday"}
MARK_WORDS = {"P": "Present", "LT": "Late", "M": "Missed check-out", "A": "Absent", "L": "Leave", "WO": "Weekly off", "H": "Holiday", "N": "Not yet"}
_PRESENT_CODES = {"P", "LT", "EE", "PP", "OD", "WFH"}
_NO_LATE = {"OD", "WFH"}   # working away from the office has no arrival time to be late for


def _stamp(value) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    return None


def late_minutes(day: dict, zone: ZoneInfo) -> int:
    """Minutes the first login came after the shift start (whole minutes; 0 when on time, when there is no login, or on duty away)."""
    at = _stamp(day.get("checkIn"))
    if at is None or day.get("status") in _NO_LATE:
        return 0
    start = str((day.get("shift") or {}).get("start") or "10:00")[:5]
    try:
        hours, minutes = (int(part) for part in start.split(":"))
    except ValueError:
        hours, minutes = 10, 0
    local = at.astimezone(zone)
    return max(0, int(day.get("lateMinutes") or 0), local.hour * 60 + local.minute - (hours * 60 + minutes))


def day_mark(day: dict, today: str, zone: ZoneInfo) -> str:
    """P, LT, M, A, L, WO, H or N (a day with nothing to say yet: today before the first login)."""
    status = day.get("status")
    when = str(day.get("date"))[:10]
    if status in ("WO", "H"):
        return status
    if status in ("PL", "UL"):
        return "L"
    has_in = _stamp(day.get("checkIn")) is not None
    if status == "A":
        # The policy turns a half-punched day into "absent" once its fix-up window has closed; the person was there, so it stays a missed check-out
        return "M" if has_in and _stamp(day.get("checkOut")) is None else "A"
    if status == "MP":
        if not has_in:
            return "A" if when < today else "N"
        return "P" if when >= today and _stamp(day.get("checkOut")) is None else "M"
    if status == "LT" or (status in _PRESENT_CODES and late_minutes(day, zone) > 0):
        return "LT"
    return "P" if status in _PRESENT_CODES else "N"


def summarize(days: list[dict], today: str, zone: ZoneInfo) -> dict:
    marks = [day_mark(day, today, zone) for day in days]
    minutes = [max(0, int(day.get("workedMinutes") or 0)) for day in days]
    worked_days = sum(1 for value in minutes if value > 0)
    total = sum(minutes)
    return {"present": sum(m in ("P", "LT", "M") for m in marks), "late": marks.count("LT"), "absent": marks.count("A"), "leave": marks.count("L"),
            "missed": marks.count("M"), "off": marks.count("WO") + marks.count("H"), "totalMinutes": total,
            "averageMinutes": round(total / worked_days) if worked_days else 0}


def status_word(mark: str, day: dict) -> str:
    """Present days keep the policy's finer words (Official duty, Paid permission...), leave says paid or unpaid, the rest is the mark's."""
    if mark in ("P", "L"):
        return STATUS_WORDS.get(day.get("status"), MARK_WORDS[mark])
    return MARK_WORDS.get(mark, "")


def _cell(value):
    """Keep a spreadsheet from running text that starts like a formula (and drop control characters that corrupt the sheet's XML)."""
    if isinstance(value, str):
        value = "".join(ch for ch in value if ord(ch) >= 32)
        if value[:1] in ("=", "+", "-", "@", "\t", "\r"):
            return "'" + value
    return value


def _hours(minutes: int) -> float:
    return round(minutes / 60, 2)


def _clock(value, zone: ZoneInfo) -> str:
    at = _stamp(value)
    return at.astimezone(zone).strftime("%H:%M") if at else ""


def export_name(year: int, month: int) -> str:
    return f"attendance-{year}-{month:02d}.xlsx"


def _needs_punch_review(day: dict) -> bool:
    return day["status"] == "MP" or bool(day.get("checkIn")) != bool(day.get("checkOut"))


def xlsx_bytes(report: dict, today: date) -> bytes:
    """The workbook for `attendance_hr.month_report`'s answer; `today` is the agency's current day."""
    zone = ZoneInfo(report.get("timezone") or "UTC")
    day_text = today.isoformat()
    people = [person for person in report["staff"] if str(person.get("role")) not in HIDDEN_ROLES]
    summary, daily = [list(SUMMARY_COLUMNS)], [list(DAILY_COLUMNS)]
    for person in sorted(people, key=lambda p: (str(p["name"]).lower(), p["userId"])):
        # month_report limits both the rows and the policy totals to the agency's current day.
        days = sorted((d for d in person["days"] if str(d["date"])[:10] <= day_text), key=lambda d: str(d["date"]))
        totals = person["summary"]
        summary.append([_cell(v) for v in (
            person["name"], totals.get("scheduledDays"), totals.get("attendedDays"), totals.get("paidLeaveDays"),
            totals.get("unpaidLeaveDays"), totals.get("absentDays"), sum(_needs_punch_review(day) for day in days),
            totals.get("otOffsetMinutes"), totals.get("unpaidMinutes"))])
        for day in days:
            work_date = date.fromisoformat(str(day["date"])[:10])
            incomplete = _needs_punch_review(day)
            review = ""
            if incomplete:
                if day.get("checkOut"):
                    review = "Missing check-in"
                elif day.get("checkIn"):
                    review = "Open shift" if work_date == today else "Missing check-out"
                else:
                    review = "Awaiting punches" if work_date == today else "No punches"
            daily.append([_cell(v) for v in (
                person["name"], work_date, STATUS_WORDS.get(day["status"], day["status"]), review,
                _clock(day.get("checkIn"), zone), _clock(day.get("checkOut"), zone),
                None if incomplete else day.get("workedMinutes"), day.get("unpaidMinutes"))])
    return lead_xlsx.build_workbook([
        {"name": name, "rows": rows, "widths": widths,
         "header": True, "freeze": True, "filter": True}
        for name, rows, widths in ((SUMMARY_SHEET, summary, [26, 18, 17, 18, 20, 15, 27, 19, 20]),
                                   (DAILY_SHEET, daily, [26, 15, 24, 21, 10, 10, 19, 28]))])
