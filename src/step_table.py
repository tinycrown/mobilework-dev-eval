"""Decode a local export into cell values only. Never resolve links or run formulas."""
import csv
import html
import json
import re
import sys
from pathlib import Path


def clean(cell):
    value = "" if cell is None else str(cell)
    return html.unescape(re.sub(r"<br\s*/?>", "\n", value, flags=re.I)).strip()


def read_rows(source, sheet):
    ext = source.suffix.lower()
    if ext == ".xlsx":
        from openpyxl import load_workbook

        book = load_workbook(source, read_only=True, data_only=False, keep_links=False)
        try:
            ws = book[sheet] if sheet else book.worksheets[0]
            for number, row in enumerate(ws.iter_rows(), 1):
                cells = [clean(c.value) if c.data_type != "f" else "[未执行公式]" for c in row]
                if any(cells):
                    yield [ws.title, number, cells]
        finally:
            book.close()
        return
    if sheet:
        raise ValueError("--sheet 仅支持 xlsx")
    with source.open("r", encoding="utf-8-sig", newline="") as stream:
        if ext in (".csv", ".tsv"):
            reader = csv.reader(stream, delimiter="," if ext == ".csv" else "\t", strict=True)
            for row in reader:
                if any(row):
                    yield [None, reader.line_num, [clean(cell) for cell in row]]
        elif ext in (".md", ".markdown"):
            for number, line in enumerate(stream, 1):
                if "|" not in line:
                    continue
                row = [clean(c.replace(r"\|", "|")) for c in
                       re.split(r"(?<!\\)\|", line.strip().removeprefix("|").removesuffix("|"))]
                if not all(re.fullmatch(r":?-{2,}:?", c) for c in row):
                    yield [None, number, row]
        else:
            raise ValueError("仅支持 .xlsx、.csv、.tsv、.md 或 .markdown")


if __name__ == "__main__":
    try:
        for record in read_rows(Path(sys.argv[1]), sys.argv[2] or None):
            print(json.dumps(record, ensure_ascii=False))
    except ModuleNotFoundError as exc:
        sys.exit("读取 Excel 需要安装 openpyxl，或另存为 UTF-8 CSV。缺少 " + exc.name)
    except Exception as exc:
        sys.exit("读取用例文件失败 " + str(exc))
