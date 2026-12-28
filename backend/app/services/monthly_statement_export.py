"""Reports > Monthly statement as an Excel file: a Summary sheet with one line per employee, then one detail sheet per employee.

Built from `monthly_statement.build` with the same writer and helpers as the Attendance Excel (`attendance_month_export`, `lead_xlsx`).

Summary: the attendance and pay-basis figures, then the sheet the MD fills in: a yellow "Monthly salary" cell per person and three REAL Excel
formulas beside it, so typing a salary shows the amount to pay:
    Per-day amount = salary / days in the month
    Deduction      = days to deduct x per-day amount        (rounded to 2 decimals)
    Payable salary = salary - deduction
With the salary cell blank the three formulas show nothing. The work-done figures and a notes column follow, and the definitions are the footnote.
Detail sheets: the day-by-day attendance (status, in, out, late minutes, hours) and the work completed in the month.
"""
from __future__ import annotations

from datetime import date, datetime
from math import ceil

from app.services import lead_xlsx
from app.services.attendance_month_export import _cell, _hours
from app.services.lead_xlsx import BOLD, HEADER, INPUT, MONEY, NUMBER2, SECTION, TITLE, WRAP, Formula, column_name

SUMMARY_SHEET = "Summary"
SALARY_HEADERS = ("Monthly salary", "Per-day amount", "Deduction", "Payable salary")
ATTENDANCE_HEADERS = ("Employee", "Role", "Days in month", "Working days", "Present days", "Late days", "Absent days", "Paid leave days", "Unpaid leave days",
                      "Weekly offs and holidays", "Missed check-outs", "Hours worked", "Short time (hours)", "Days to deduct", "Payable days")
WORK_HEADERS = ("Candidates added", "Candidates assigned", "Leads contacted", "Stages completed", "Prescreened", "Forwarded to client", "Shortlisted",
                "Interviews", "Offers", "Visas", "Travelled", "To-dos total", "To-dos done", "To-dos pending", "Day reports submitted", "Day reports expected", "Notes")
# The Custom report work (read in every statement): after the salary, before the work counts and the notes.
CUSTOM_HEADERS = ("Custom report days done", "Custom report days missed", "Custom report entries completed", "Custom report entries pending")
SUMMARY_COLUMNS = ATTENDANCE_HEADERS + SALARY_HEADERS + CUSTOM_HEADERS + WORK_HEADERS
BASE_WIDTHS = [26, 11, 10, 10, 10, 8, 9, 10, 10, 13, 12, 10, 11, 10, 10, 16, 14, 13, 16]
CUSTOM_WIDTHS = [13, 13, 14, 13]
WIDTHS = BASE_WIDTHS + CUSTOM_WIDTHS + [11, 12, 10, 11, 11, 12, 11, 10, 8, 8, 10, 9, 9, 10, 12, 12, 52]
DETAIL_WIDTHS = [20, 16, 30, 26, 40, 14, 12, 16]
# Column letters the formulas refer to.
SALARY, PER_DAY, DEDUCTION, PAYABLE = (column_name(len(ATTENDANCE_HEADERS) + i) for i in range(4))
DAYS_IN_MONTH, DAYS_TO_DEDUCT = column_name(2), column_name(13)


def export_name(year: int, month: int) -> str:
    return f"monthly-statement-{year}-{month:02d}.xlsx"


def salary_formulas(row: int) -> tuple[Formula, Formula, Formula]:
    """The three formula cells of a Summary row (1-based sheet row): per-day amount, deduction and payable salary."""
    return (Formula(f'IF({SALARY}{row}="","",{SALARY}{row}/{DAYS_IN_MONTH}{row})'),
            Formula(f'IF({SALARY}{row}="","",ROUND({DAYS_TO_DEDUCT}{row}*{PER_DAY}{row},2))'),
            Formula(f'IF({SALARY}{row}="","",{SALARY}{row}-{DEDUCTION}{row})'))


def _count(value):
    return "" if value is None else value


def summary_row(person: dict, row: int) -> list:
    a, p = person["attendance"], person["pay"]
    attendance = [_cell(person["name"]), person["role"], p["calendarDays"], a["workingDays"], a["presentDays"], a["lateDays"], a["absentDays"], a["paidLeaveDays"],
            a["unpaidLeaveDays"], a["offDays"], a["missedCheckOuts"], _hours(a["workedMinutes"]), _hours(p["shortMinutes"]), p["daysToDeduct"], p["payableDays"],
            None, *salary_formulas(row)]
    c = person.get("customReport") or {}
    attendance += [c.get("daysWithEntries", 0), c.get("daysMissed", 0), c.get("completed", 0), c.get("pending", 0)]
    w = person.get("work")
    notes = _cell(" ".join(person["notes"]))
    if w is None:
        return [*attendance, notes]
    return [*attendance, w["candidatesAdded"], w["candidatesAssigned"], w["leadsContacted"], w["stagesCompleted"], w["prescreened"], w["forwarded"], w["shortlisted"],
            w["interviews"], w["offers"], w["visas"], w["travelled"], w["todosDue"], w["todosDone"], w["todosPending"], w["dayReportsSubmitted"],
            _count(w["dayReportsExpected"]), notes]


def _lines(text: str, width: int = 170) -> int:
    return max(1, ceil(len(text) / width))


def summary_sheet(statement: dict) -> dict:
    attendance_only = statement.get("attendanceOnly", False)
    headers = [*ATTENDANCE_HEADERS, *SALARY_HEADERS, *CUSTOM_HEADERS, "Notes"] if attendance_only else list(SUMMARY_COLUMNS)
    custom = statement.get("customPeriod", False)
    if custom:
        headers[headers.index("Days in month")] = "Days in period"
        headers[headers.index("Monthly salary")] = "Salary for period"
    rows = [headers]
    styles: dict[tuple[int, int], int] = {}
    salary_at = len(ATTENDANCE_HEADERS)
    for person in statement["people"]:
        rows.append(summary_row(person, len(rows) + 1))
        styles[(len(rows) - 1, salary_at)] = INPUT
        styles[(len(rows) - 1, salary_at + 1)] = MONEY
        styles[(len(rows) - 1, salary_at + 2)] = MONEY
        styles[(len(rows) - 1, salary_at + 3)] = MONEY
        styles[(len(rows) - 1, 11)] = NUMBER2
        styles[(len(rows) - 1, 12)] = NUMBER2
        styles[(len(rows) - 1, 13)] = NUMBER2
        styles[(len(rows) - 1, 14)] = NUMBER2
    if len(rows) == 1:
        rows.append(["No employees to list."])
    period = "selected period" if custom else "month"
    salary = "salary for the selected period" if custom else "monthly salary"
    notes = ["Monthly statement, " + statement["label"] + (" (month in progress: figures are provisional)" if not statement["monthComplete"] else ""),
             f"Type each person's {salary} in the yellow column ({SALARY}); {PER_DAY}, {DEDUCTION} and {PAYABLE} are formulas and fill in by themselves. "
             f"Per-day amount = salary / days in the {period}; Deduction = days to deduct x per-day amount; Payable salary = salary - deduction.",
             *statement["definitions"]]
    rows.append([])
    merges, heights = [], {}
    for index, line in enumerate(notes):
        rows.append([line])
        number = len(rows)
        merges.append(f"A{number}:L{number}")
        heights[number] = 15 * _lines(line) + 4
        styles[(number - 1, 0)] = BOLD if index == 0 else WRAP
    return {"name": SUMMARY_SHEET, "rows": rows, "widths": [*BASE_WIDTHS, *CUSTOM_WIDTHS, WIDTHS[-1]] if attendance_only else WIDTHS, "header": True, "freeze": True, "filter": False,
            "cell_styles": styles, "merges": merges, "heights": heights}


def detail_sheet(statement: dict, person: dict) -> dict:
    a, p = person["attendance"], person["pay"]
    rows: list[list] = [[_cell(f"{person['name']} - {statement['label']}")]]
    styles: dict[tuple[int, int], int] = {(0, 0): TITLE}
    merges, heights = ["A1:H1"], {1: 26}
    c = person.get("customReport") or {}
    line = (f"{person['role']}. Present {a['presentDays']}, late {a['lateDays']}, absent {a['absentDays']}, paid leave {a['paidLeaveDays']}, unpaid leave "
            f"{a['unpaidLeaveDays']}, weekly offs and holidays {a['offDays']}, missed check-outs {a['missedCheckOuts']}. Days to deduct {p['daysToDeduct']}, payable days "
            f"{p['payableDays']} of {p['calendarDays']}. Custom report: done on {c.get('daysWithEntries', 0)} days, missed {c.get('daysMissed', 0)}, "
            f"{c.get('completed', 0)} entries completed, {c.get('pending', 0)} pending." + ("  " + " ".join(person["notes"]) if person["notes"] else ""))
    rows.append([_cell(line)])
    styles[(1, 0)] = WRAP
    merges.append("A2:H2")
    heights[2] = 15 * _lines(line, 120) + 4
    rows.append([])

    def heading(texts):
        rows.append(list(texts))
        for column in range(len(texts)):
            styles[(len(rows) - 1, column)] = HEADER

    heading(("Date", "Day", "Status", "In", "Out", "Late (minutes)", "Hours worked", "Custom report"))
    for day in person["days"]:
        when = date.fromisoformat(day["date"])
        present = day.get("mark") in ("P", "LT", "M")
        entries = int(day.get("customEntries") or 0)
        custom = f"{entries} {'entry' if entries == 1 else 'entries'}" if entries else ("Not done" if present and day["date"] < statement["asOf"] else "")
        rows.append([when, when.strftime("%a"), _cell(day["status"]), day["checkIn"], day["checkOut"], day["lateMinutes"] or "",
                     _hours(day["workedMinutes"]) if day["checkIn"] or day["workedMinutes"] else "", custom])
    if not person["days"]:
        rows.append(["No attendance record for this month."])
    if not statement.get("attendanceOnly"):
        w = person["work"]
        rows.append([])
        rows.append([_cell(f"Work completed in {statement['label']}: {w['stagesCompleted']} stages, {w['candidatesAdded']} candidates added")])
        styles[(len(rows) - 1, 0)] = SECTION
        merges.append(f"A{len(rows)}:G{len(rows)}")
        heading(("When", "Type", "Item", "Order", "Detail"))
        for item in person["items"]:
            at: datetime = item["at"]
            rows.append([at, item["kind"], _cell(item["item"] or ""), _cell(item["order"] or ""), _cell(item["detail"])])
        if not person["items"]:
            rows.append(["No completed work recorded for this month."])
    return {"name": person["name"], "rows": rows, "widths": DETAIL_WIDTHS, "header": False, "freeze": False, "filter": False,
            "cell_styles": styles, "merges": merges, "heights": heights}


def xlsx_bytes(statement: dict) -> bytes:
    return lead_xlsx.build_workbook([summary_sheet(statement), *(detail_sheet(statement, person) for person in statement["people"])])
