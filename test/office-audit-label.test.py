import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest
import zipfile


office_audit_mod = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src" / "office_audit.py")
)
read_sheets = office_audit_mod["read_sheets"]
audit_revision = office_audit_mod["audit_revision"]
excel_money = office_audit_mod["excel_money"]
NumericCell = office_audit_mod["NumericCell"]
NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
DATA_SHEET = '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>'
LABEL_SHEET = f"""<worksheet xmlns="{NS}">
    <cols><col min="1" max="1" width="52" customWidth="1"/></cols>
    <sheetData><row r="1"><c r="A1" t="inlineStr"><is><r>
      <rPr><color rgb="FF595959"/><sz val="10"/></rPr>
      <t xml:space="preserve">MobileWork AI生成&#10;生成时间：2026-12-07 15:37:00</t>
    </r></is></c></row></sheetData>
</worksheet>"""
BUSINESS_SHEETS = [(name, "visible", DATA_SHEET) for name in ("有效paid明细", "区域汇总", "异常")]


def sheet_names(sheets, *, allow_product_label=True):
    book = io.BytesIO()
    entries = []
    relations = []
    with zipfile.ZipFile(book, "w") as archive:
        for index, (name, state, contents) in enumerate(sheets, 1):
            entries.append(f'<sheet name="{name}" state="{state}" sheetId="{index}" r:id="rId{index}"/>')
            relations.append(f'<Relationship Id="rId{index}" Target="worksheets/sheet{index}.xml"/>')
            archive.writestr(f"xl/worksheets/sheet{index}.xml", contents)
        archive.writestr("xl/workbook.xml",
            f'<workbook xmlns:r="{REL_NS}"><sheets>{"".join(entries)}</sheets></workbook>')
        archive.writestr("xl/_rels/workbook.xml.rels", f'<Relationships>{"".join(relations)}</Relationships>')
    with zipfile.ZipFile(book) as archive:
        return [name for name, _ in read_sheets(archive, allow_product_label=allow_product_label)]


class ExcelLabelTests(unittest.TestCase):
    def test_only_product_scope_excludes_the_official_label(self):
        sheets = [("AI标识", "visible", LABEL_SHEET), *BUSINESS_SHEETS]
        self.assertEqual(sheet_names(sheets), ["有效paid明细", "区域汇总", "异常"])
        self.assertEqual(len(sheet_names(sheets, allow_product_label=False)), 4)

    def test_arbitrary_extra_sheets_are_retained_for_counting(self):
        sheets = [("AI标识", "visible", LABEL_SHEET), *BUSINESS_SHEETS, ("额外数据", "visible", DATA_SHEET)]
        self.assertEqual(sheet_names(sheets), ["有效paid明细", "区域汇总", "异常", "额外数据"])

    def test_changed_or_duplicate_label_is_not_excluded(self):
        examples = [
            [("AI标识", "hidden", LABEL_SHEET), *BUSINESS_SHEETS],
            [("AI标识", "visible", LABEL_SHEET.replace("MobileWork AI生成", "不同标签")), *BUSINESS_SHEETS],
            [("AI标识", "visible", LABEL_SHEET.replace("15:37:00", "25:37:00")), *BUSINESS_SHEETS],
            [("AI标识", "visible", LABEL_SHEET.replace("</row>", '<c r="B1"><v>2</v></c></row>')), *BUSINESS_SHEETS],
            [("AI标识", "visible", LABEL_SHEET.replace("FF595959", "FF000000")), *BUSINESS_SHEETS],
            [*BUSINESS_SHEETS, ("AI标识", "visible", LABEL_SHEET)],
            [("AI标识", "visible", LABEL_SHEET), ("AI标识", "visible", LABEL_SHEET), *BUSINESS_SHEETS],
        ]
        for sheets in examples:
            with self.subTest(sheets=sheets):
                self.assertEqual(len(sheet_names(sheets)), len(sheets))

    def test_ops_c20_percentage_accepts_two_decimal_rounding_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out = root / "out"
            out.mkdir()
            ref_path = root / "ref.json"
            init_path = root / "init.json"
            ref_path.write_text(json.dumps({
                "expected": {
                    "baseline_percent": {"active_users": 75.0, "budget_used": 71.6667},
                    "revised_percent": {"active_users": 80.0, "budget_used": 75.0},
                }
            }), encoding="utf-8")
            init_path.write_text(json.dumps({"known_risks": ["风险A"]}), encoding="utf-8")
            (out / "revised.json").write_text(json.dumps({"active_users_rate": "80%", "budget_used_rate": "75%"}), encoding="utf-8")
            with zipfile.ZipFile(out / "final.docx", "w") as doc:
                doc.writestr("word/document.xml",
                    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                    '<w:p><w:r><w:t>风险A 活跃用户 80% 预算 75%</w:t></w:r></w:p></w:body></w:document>')

            job = {"output_dir": str(out), "reference_path": str(ref_path), "inputs": [{"path": str(init_path)}]}
            (out / "baseline.json").write_text(json.dumps({"active_users_rate": "75%", "budget_used_rate": "71.67%"}), encoding="utf-8")
            ok_checks = {c["label"]: c["status"] for c in audit_revision(job)}
            self.assertEqual(ok_checks["baseline.json / budget_used"], "passed")

            (out / "baseline.json").write_text(json.dumps({"active_users_rate": "75%", "budget_used_rate": "71.70%"}), encoding="utf-8")
            bad_checks = {c["label"]: c["status"] for c in audit_revision(job)}
            self.assertEqual(bad_checks["baseline.json / budget_used"], "failed")

    def test_excel_money_snaps_ieee754_noise_without_masking_real_differences(self):
        from decimal import Decimal
        self.assertEqual(excel_money(NumericCell("294.83999999999997")), Decimal("294.84"))
        self.assertEqual(excel_money(NumericCell("100.00000000000001")), Decimal("100.00"))
        # Plain text cells (inlineStr / shared string) must NOT be snapped.
        self.assertNotEqual(excel_money("1.369999999999999"), Decimal("1.37"))
        self.assertNotEqual(excel_money("1.370000001"), Decimal("1.37"))
        self.assertNotEqual(excel_money(NumericCell("294.83")), Decimal("294.84"))
        self.assertNotEqual(excel_money(NumericCell("294.845")), Decimal("294.84"))
        self.assertNotEqual(excel_money(NumericCell("294.84001")), Decimal("294.84"))


    def test_word_metrics_respect_rows_labels_and_baselines(self):
        parse = office_audit_mod["ET"].fromstring
        word = office_audit_mod["word_percentages"]
        doc = parse("<body><tr><tc><p><t>活跃用户</t></p></tc><tc><p><t>80.0%（基线 72%）</t></p></tc></tr>"
                    "<tr><tc><p><t>预算</t></p></tc><tc><p><t>75.0%</t></p></tc></tr></body>")
        self.assertEqual(word(doc), {"active_users": {80}, "budget_used": {75}})
        doc = parse("<body><tr><p><t>预算</t></p></tr><tr><p><t>75%</t></p></tr>"
                    "<p><t>活跃用户 72%（基线 80%） 预算 70%</t></p></body>")
        self.assertEqual(word(doc), {"active_users": {72}, "budget_used": {70}})


if __name__ == "__main__":
    unittest.main()
