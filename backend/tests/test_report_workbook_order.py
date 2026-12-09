"""Workbook checks using in-memory report data only."""
from io import BytesIO
from unittest import TestCase
from xml.etree import ElementTree
from zipfile import ZipFile

from app.services.report_exports import ReportOrderChanged, ReportWorkbookLimit, xlsx


class ReportWorkbookOrderTest(TestCase):
    def setUp(self):
        self.data = {
            "generatedAt": "2026-12-09", "timezone": "Asia/Kolkata", "filters": {}, "notes": [],
            "advances": [{"id": str(i), "candidate": f"Candidate {i}", "amount": str(i)} for i in range(17)],
            "advanceTotals": [{"currency": "INR", "amount": "136"}],
            "advanceMonths": [{"month": m, "currency": "INR", "amount": "68"} for m in ["2026-11", "2026-12"]],
        }

    def test_each_sheet_keeps_its_order_across_pages(self):
        order = {"advances": [str(i) for i in reversed(range(17))], "advanceMonths": ["2026-12:INR", "2026-11:INR"]}
        with ZipFile(BytesIO(xlsx("advance", self.data, order))) as book:
            def rows(number):
                sheet = ElementTree.fromstring(book.read(f"xl/worksheets/sheet{number}.xml"))
                return [["".join(cell.itertext()) for cell in row] for row in sheet.findall(".//{*}row")]
            self.assertEqual(rows(1)[0], ["Report", "Advance collections"])
            self.assertEqual(rows(2)[0][:2], ["S.No", "Candidate"])
            self.assertEqual([row[:2] for row in rows(2)[1:]], [[str(i + 1), f"Candidate {16 - i}"] for i in range(17)])
            self.assertEqual(rows(3)[1], ["1", "INR", "136"])
            self.assertEqual([row[:2] for row in rows(4)[1:]], [["1", "2026-12"], ["2", "2026-11"]])
        self.assertEqual(self.data["advances"][0]["id"], "0")

    def test_stale_incomplete_or_repeated_keys_refuse_the_workbook(self):
        keys = [r["id"] for r in self.data["advances"]]
        for order in ({"advances": keys[:-1]}, {"advances": [*keys[:-1], "foreign"]},
                      {"advances": [*keys[:-1], keys[0]]}, {"orders": []}):
            with self.subTest(order=order), self.assertRaises(ReportOrderChanged):
                xlsx("advance", self.data, order)

    def test_oversize_excel_cells_and_sheets_are_refused(self):
        self.data["notes"] = [chr(0x1f600) * 16384]
        with self.assertRaises(ReportWorkbookLimit):
            xlsx("advance", self.data)
        self.data["advances"] = range(1_048_576)
        with self.assertRaises(ReportWorkbookLimit):
            xlsx("advance", self.data)
