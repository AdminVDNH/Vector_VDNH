#!/usr/bin/env python3
"""Предпросмотр таблиц Excel для «Вектор ВДНХ».

Выводит JSON: {"sheets": [{"name": "...", "rows": [[...]], "truncated": bool, "totalRows": n}]}
Ограничения: 500 строк и 50 столбцов на лист (как в существующей реализации).
"""
import json
import os
import sys
from datetime import date, datetime, time

MAX_ROWS = 500
MAX_COLS = 50


def cell_value(value):
    if value is None:
        return ""
    if isinstance(value, (datetime, date, time)):
        if isinstance(value, datetime):
            return value.strftime("%d.%m.%Y %H:%M")
        if isinstance(value, date):
            return value.strftime("%d.%m.%Y")
        return value.strftime("%H:%M")
    if isinstance(value, bool):
        return "Да" if value else "Нет"
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return f"{value:.6g}"
    return str(value)


def trim_rows(rows):
    trimmed = []
    for row in rows:
        r = list(row)
        while r and str(r[-1]).strip() == "":
            r.pop()
        trimmed.append(r)
    return trimmed


def read_xlsx(path):
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    sheets = []
    for ws in wb.worksheets:
        if getattr(ws, "sheet_state", "visible") != "visible":
            continue
        rows = []
        total = 0
        for row in ws.iter_rows(max_row=MAX_ROWS + 1, max_col=MAX_COLS, values_only=True):
            total += 1
            if total > MAX_ROWS:
                break
            rows.append([cell_value(v) for v in row])
        while rows and not any(str(c).strip() for c in rows[-1]):
            rows.pop()
        rows = trim_rows(rows)
        sheets.append({
            "name": ws.title,
            "rows": rows,
            "truncated": total > MAX_ROWS,
            "totalRows": ws.max_row or len(rows),
        })
    wb.close()
    return sheets


def read_xls(path):
    import xlrd

    book = xlrd.open_workbook(path)
    sheets = []
    for ws in book.sheets():
        if getattr(ws, "visibility", 0) != 0:
            continue
        rows = []
        n = min(ws.nrows, MAX_ROWS)
        for r in range(n):
            vals = []
            for c in range(min(ws.ncols, MAX_COLS)):
                cell = ws.cell(r, c)
                value = cell.value
                if cell.ctype == xlrd.XL_CELL_DATE:
                    try:
                        value = xlrd.xldate.xldate_as_datetime(value, book.datemode)
                    except Exception:
                        pass
                vals.append(cell_value(value))
            rows.append(vals)
        while rows and not any(str(c).strip() for c in rows[-1]):
            rows.pop()
        rows = trim_rows(rows)
        sheets.append({
            "name": ws.name,
            "rows": rows,
            "truncated": ws.nrows > MAX_ROWS,
            "totalRows": ws.nrows,
        })
    return sheets


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Не передан файл"}))
        return 1
    path = sys.argv[1]
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext in (".xls", ".xcl", ".xclx"):
            try:
                sheets = read_xls(path)
            except Exception:
                sheets = read_xlsx(path)
        else:
            try:
                sheets = read_xlsx(path)
            except Exception:
                sheets = read_xls(path)
        print(json.dumps({"sheets": sheets, "maxRows": MAX_ROWS, "maxCols": MAX_COLS}, ensure_ascii=False))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
