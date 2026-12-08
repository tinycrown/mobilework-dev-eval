import io
from pathlib import Path
import runpy
import unittest
import zipfile


read_sheets = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "src" / "office_audit.py")
)["read_sheets"]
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


if __name__ == "__main__":
    unittest.main()
