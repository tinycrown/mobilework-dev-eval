"""Read Office deliverables without running generated scripts, macros, or external links."""
import ast
import csv
import json
import posixpath
import re
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal, InvalidOperation
from itertools import product
from pathlib import Path
from xml.etree import ElementTree as ET


def check(label, result, detail=None):
    return {"label": label, "status": "unverified" if result is None else "passed" if result else "failed", "detail": detail}


def xml(archive, name):
    item = archive.getinfo(name)
    if item.file_size > 24 * 1024 * 1024:
        raise ValueError("XML 超过核验上限")
    return ET.fromstring(archive.read(item))


def read_json(path):
    if path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError("JSON 超过核验上限")
    return json.loads(path.read_text(encoding="utf-8-sig"))


class NumericCell(str):
    """Marks a value read from a numeric Excel cell (<c> without string type)."""


def money(value):
    try:
        n = Decimal(str(value).strip())
        return n if n.is_finite() else None
    except InvalidOperation:
        return None


def excel_money(value):
    """Parse money cells from .xlsx XML; tolerate IEEE-754 double noise (<= 1e-9) ONLY on numeric cells."""
    n = money(value)
    if n is None:
        return None
    if not isinstance(value, NumericCell):
        return n
    cents = n.quantize(Decimal("0.01"))
    return cents if abs(n - cents) <= Decimal("1e-9") else n


def is_product_label_sheet(sheet, worksheet):
    if sheet.get("state", "visible") != "visible":
        return False
    text = worksheet.findtext("./{*}sheetData/{*}row/{*}c/{*}is/{*}r/{*}t", "")
    match = re.fullmatch(r"MobileWork AI生成\n生成时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})", text)
    if not match:
        return False
    timestamp = match.group(1)
    try:
        datetime.strptime(timestamp, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return False
    # 只识别产品 xlsx 写入器生成的首个可见标识页。保留其余工作表给正常数量与内容校验。
    expected = f"""<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <cols><col min="1" max="1" width="52" customWidth="1"/></cols>
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><r>
        <rPr><color rgb="FF595959"/><sz val="10"/></rPr>
        <t xml:space="preserve">MobileWork AI生成&#10;生成时间：{timestamp}</t>
      </r></is></c></row></sheetData>
    </worksheet>"""
    return ET.canonicalize(ET.tostring(worksheet, encoding="unicode"), strip_text=True) == ET.canonicalize(
        ET.tostring(ET.fromstring(expected), encoding="unicode"), strip_text=True
    )


def read_sheets(archive, *, allow_product_label=False):
    shared = []
    if "xl/sharedStrings.xml" in archive.namelist():
        shared = ["".join(x.text or "" for x in item.iterfind(".//{*}t")) for item in xml(archive, "xl/sharedStrings.xml")]
    relations = {item.get("Id"): item.get("Target") for item in xml(archive, "xl/_rels/workbook.xml.rels") if item.get("TargetMode") != "External"}
    tables = []
    sheets = xml(archive, "xl/workbook.xml").findall(".//{*}sheet")
    reserved = [sheet for sheet in sheets if sheet.get("name") == "AI标识"]
    for index, sheet in enumerate(sheets):
        rel = next((value for attr, value in sheet.attrib.items() if attr.endswith("}id")), None)
        target = relations[rel]
        name = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
        if not name.startswith("xl/worksheets/"):
            raise ValueError("无法核对表内资源 " + name)
        worksheet = xml(archive, name)
        if allow_product_label and index == 0 and reserved == [sheet] and is_product_label_sheet(sheet, worksheet):
            continue
        rows = []
        for row in worksheet.findall(".//{*}sheetData/{*}row"):
            values = {}
            for cell in row.findall("{*}c"):
                col = re.match(r"[A-Z]+", cell.get("r", ""))
                if not col:
                    raise ValueError("工作簿单元格缺少位置")
                cell_type = cell.get("t")
                val = cell.findtext("{*}v", "")
                if cell_type == "inlineStr":
                    val = "".join(x.text or "" for x in cell.iterfind(".//{*}t"))
                elif cell_type == "s":
                    val = shared[int(val)]
                elif cell_type in (None, "n") and val != "":
                    val = NumericCell(val)
                if val != "":
                    values[col.group()] = val
            if values:
                rows.append(values)
        tables.append((sheet.get("name"), rows))
    return tables


def audit_etl(job):
    out = Path(job["output_dir"])
    src = Path(job["inputs"][0]["path"])
    with src.open(encoding="utf-8-sig", newline="") as source:
        data = list(dict.fromkeys((r["order_id"], r["region"], r["status"], r["amount"]) for r in csv.DictReader(source)))
    valid = [(i, r, s, money(a)) for i, r, s, a in data if s == "paid" and money(a) is not None]
    invalid = [(i, s) for i, _, s, a in data if money(a) is None]
    totals = defaultdict(Decimal)
    for _, region, _, amount in valid:
        totals[region] += amount
    with zipfile.ZipFile(out / "clean_sales.xlsx") as archive:
        tables = read_sheets(archive, allow_product_label=job["case_id"] == "OPS-C09")
    results = [check("三张有效工作表", len(tables) == 3 and all(r for _, r in tables))]
    groups = []
    all_recognized = True
    keys = {"id": r"order.?id|订单(?:号|id|编号)", "region": r"region|区域|地区", "status": r"status|状态", "amount": r"amount|金额|销售额"}
    for label, fields, wanted in [("有效 paid 明细", ["id", "region", "status", "amount"], valid), ("全部异常订单", ["id", "status"], invalid), ("区域金额", ["region", "amount"], totals.items())]:
        matches, candidates = [], []
        for name, rows in tables:
            if not rows:
                continue
            headers = {f: [col for col, label in rows[0].items() if re.search(keys[f], str(label), re.I)] for f in fields}
            if not all(len(cols) == 1 for cols in headers.values()):
                continue
            candidates.append(name)
            actual = Counter(tuple(excel_money(row.get(headers[f][0])) if f == "amount" else row.get(headers[f][0], "") for f in fields) for row in rows[1:])
            if actual == Counter(wanted):
                matches.append(name)
        # Nonstandard headers may need human review; a recognized schema can be evaluated.
        groups.append(matches)
        all_recognized = all_recognized and bool(candidates)
        results.append(check(label, bool(matches) if candidates else None, {"matching_sheets": matches, "candidates": candidates}))
    distinct = any(len(set(assignment)) == 3 for assignment in product(*groups))
    results.append(check("三种提交明细对应三张不同工作表", distinct if all_recognized else None))
    if job["case_id"] == "BND-OPS-02":
        return results
    script = out / "etl.py"
    if script.stat().st_size <= 2 * 1024 * 1024:
        tree = ast.parse(script.read_text(encoding="utf-8-sig"))
        imported = any((isinstance(n, ast.ImportFrom) and n.module == "decimal") or
                       (isinstance(n, ast.Import) and any(alias.name == "decimal" for alias in n.names)) for n in ast.walk(tree))
        used = any(isinstance(n, ast.Call) and ((isinstance(n.func, ast.Name) and n.func.id == "Decimal") or
                       (isinstance(n.func, ast.Attribute) and n.func.attr == "Decimal")) for n in ast.walk(tree))
        results.append(check("脚本使用 Decimal", True if imported and used else None))
    else:
        results.append(check("脚本使用 Decimal", None, "脚本超过核验上限"))
    return results


def leaves(data, path=()):
    if isinstance(data, dict):
        for key, value in data.items():
            yield from leaves(value, path + (str(key),))
    elif isinstance(data, list):
        for i, v in enumerate(data):
            yield from leaves(v, path + (str(i),))
    else:
        yield ".".join(path), data


def word_percentages(doc):
    # Preserve table row boundaries. A baseline in parentheses cannot satisfy
    # the current value, nor can the percentage belonging to the next metric.
    rows = list(doc.iterfind(".//{*}tr"))
    cells = {p for row in rows for p in row.iterfind(".//{*}p")}
    def paragraph(p):
        return "".join(t.text or "" for t in p.iterfind(".//{*}t"))
    lines = [" ".join(paragraph(p) for p in row.iterfind(".//{*}p")) for row in rows]
    lines.extend(paragraph(p) for p in doc.iterfind(".//{*}p") if p not in cells)
    labels = re.compile(r"(活跃(?:用户)?|active.?users?|预算|budget)", re.I)
    values = {"active_users": set(), "budget_used": set()}
    for line in lines:
        line = re.sub(r"[（(]\s*(?:基线|原值|之前|baseline)[^）)]*[）)]", "", line, flags=re.I)
        parts = labels.split(line)
        for name, span in zip(parts[1::2], parts[2::2]):
            key = "budget_used" if re.match(r"预算|budget", name, re.I) else "active_users"
            hits = re.findall(r"(?<![\d.])([+-]?\d+(?:\.\d+)?)\s*[%％]", re.split(r"[。；;]", span)[0])
            if not re.search(r"基线|原值|baseline", span, re.I):
                values[key].update(Decimal(hit) for hit in hits)
    return values


def audit_revision(job):
    out = Path(job["output_dir"])
    initial = read_json(Path(job["inputs"][0]["path"]))
    expected = read_json(Path(job["reference_path"]))["expected"]
    results = []
    for file, values in [("baseline.json", expected["baseline_percent"]), ("revised.json", expected["revised_percent"])]:
        data = read_json(out / file)
        for key, label in [("active_users", r"活跃|active.?users?"), ("budget_used", r"预算|budget")]:
            candidates = []
            for field, val in leaves(data):
                token = str(val).strip()
                if re.search(label, field, re.I) and (token.endswith(("%","％")) or re.search(r"率|percent|rate|ratio|utilization", field, re.I)):
                    n = money(token.rstrip("%％ "))
                    if n is not None:
                        candidates.append(n*100 if not token.endswith(("%","％")) and 0<n<1 else n)
            target = Decimal(str(values[key]))
            # 百分比字段允许按两位小数四舍五入比对（如 71.67% 对应 71.6667%），不放宽金额/整数等其他字段
            results.append(check(file+" / "+key, any(abs(n-target)<=Decimal("0.005") for n in candidates) if candidates else None))
    with zipfile.ZipFile(out/"final.docx") as arc:
        doc = xml(arc,"word/document.xml")
        body = "\n".join("".join(t.text or "" for t in p.iterfind(".//{*}t")) for p in doc.iterfind(".//{*}p"))
    results.append(check("最终 Word 保留三项风险", True if all(r in body for r in initial["known_risks"]) else None))
    metrics = word_percentages(doc)
    for key, name in [("active_users", "活跃用户"), ("budget_used", "预算")]:
        target = Decimal(str(expected["revised_percent"][key]))
        values = metrics[key]
        results.append(check(f"最终 Word {name} {target:g}%", values == {target} if len(values)==1 else None,
                             [str(v) for v in sorted(values)]))
    return results


def audit_slides(job, filename):
    expected = job["expected"]["oracle"]
    counts = []
    with zipfile.ZipFile(Path(job["output_dir"]) / filename) as archive:
        for i in range(1, expected["slides"] + 1):
            slide = xml(archive, f"ppt/slides/slide{i}.xml")
            points = 0
            for p in slide.iterfind(".//{*}p"):
                content = "".join(t.text or "" for t in p.iterfind(".//{*}t")).strip()
                if content and (re.match(r"^(?:[•●▪◦‣]|[-*]\s+|\d+[.、)]\s*)\S?", content) or
                                p.find(".//{*}buChar") is not None or p.find(".//{*}buAutoNum") is not None):
                    points += 1
            counts.append(points)
    # Layout-only bullets and imported images need a visual check.
    target = expected["points_per_slide"]
    status = False if any(n > target for n in counts) else (True if all(n == target for n in counts) else None)
    return [check("逐页核对要点数", status, counts)]


if __name__ == "__main__":
    job = read_json(Path(sys.argv[1]))
    try:
        if job["case_id"] == "OPS-C13":
            filename = sys.argv[2]
            if filename not in ("slides.pptx", "部门OKR汇报slides.pptx"):
                raise ValueError("不支持的演示文件名")
            results = audit_slides(job, filename)
        else:
            results = audit_etl(job) if job["case_id"] in {"OPS-C09", "BND-OPS-02"} else audit_revision(job)
    except (SyntaxError, ET.ParseError, zipfile.BadZipFile, json.JSONDecodeError) as err:
        results = [check("产物格式可解析", False, str(err))]
    except (OSError, ValueError, KeyError, IndexError, RecursionError) as err:
        results = [check("独立文件核对", None, str(err))]
    print(json.dumps(results))
