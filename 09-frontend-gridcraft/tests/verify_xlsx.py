#!/usr/bin/env python3
"""用 Python 标准库（zipfile + XML 解析）独立校验 GridCraft 导出的 XLSX 结构是否合法。
用法：python3 -I tests/verify_xlsx.py 文件.xlsx  —— 成功时打印 JSON 摘要并以 0 退出。"""
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
      'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
      'p': 'http://schemas.openxmlformats.org/package/2006/relationships',
      'c': 'http://schemas.openxmlformats.org/package/2006/content-types'}
CELL = re.compile(r'^([A-Z]{1,3})([1-9][0-9]{0,6})$')
# CT_Worksheet 子元素的规定顺序（只列出本项目会写出的那些）
ORDER = ['sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'autoFilter', 'mergeCells', 'pageMargins', 'pageSetup']


def col_index(s):
    n = 0
    for ch in s:
        n = n * 26 + ord(ch) - 64
    return n


def fail(msg):
    print('INVALID: ' + msg)
    sys.exit(1)


def main(path):
    z = zipfile.ZipFile(path)
    bad = z.testzip()
    if bad:
        fail('CRC 校验失败: ' + bad)
    names = set(z.namelist())
    for need in ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/sharedStrings.xml']:
        if need not in names:
            fail('缺少部件 ' + need)
    roots = {}
    for n in names:
        try:
            roots[n] = ET.fromstring(z.read(n))
        except ET.ParseError as e:
            fail('%s 不是合法 XML: %s' % (n, e))
    # 内容类型：每个部件都必须有 Default 或 Override
    ct = roots['[Content_Types].xml']
    defaults = {e.get('Extension') for e in ct.findall('c:Default', NS)}
    overrides = {e.get('PartName') for e in ct.findall('c:Override', NS)}
    for n in names:
        if n == '[Content_Types].xml':
            continue
        if '/' + n not in overrides and n.rsplit('.', 1)[-1] not in defaults:
            fail('部件没有内容类型: ' + n)
    for o in overrides:
        if o.lstrip('/') not in names:
            fail('Override 指向不存在的部件: ' + o)
    # 根关系 → workbook
    root_rel = roots['_rels/.rels'].find('p:Relationship', NS)
    if root_rel is None or root_rel.get('Target') != 'xl/workbook.xml':
        fail('根关系未指向 xl/workbook.xml')
    rels = {e.get('Id'): e.get('Target') for e in roots['xl/_rels/workbook.xml.rels'].findall('p:Relationship', NS)}
    for t in rels.values():
        if 'xl/' + t not in names:
            fail('关系目标不存在: ' + t)
    wb = roots['xl/workbook.xml']
    sheets = wb.findall('m:sheets/m:sheet', NS)
    if not sheets:
        fail('工作簿没有工作表')
    seen = set()
    for s in sheets:
        name = s.get('name')
        if not name or len(name) > 31 or re.search(r'[\\/?*\[\]:]', name) or name.lower() in seen:
            fail('非法或重复的工作表名: %r' % name)
        seen.add(name.lower())
        if s.get('{%s}id' % NS['r']) not in rels:
            fail('工作表关系 id 无效')
    styles = roots['xl/styles.xml']
    n_xf = len(styles.findall('m:cellXfs/m:xf', NS))
    n_font = len(styles.findall('m:fonts/m:font', NS))
    n_fill = len(styles.findall('m:fills/m:fill', NS))
    n_border = len(styles.findall('m:borders/m:border', NS))
    custom = {int(e.get('numFmtId')) for e in styles.findall('m:numFmts/m:numFmt', NS)}
    if n_xf < 1 or n_font < 1 or n_fill < 2 or n_border < 1:
        fail('样式表不完整')
    for xf in styles.findall('m:cellXfs/m:xf', NS):
        if int(xf.get('fontId')) >= n_font or int(xf.get('fillId')) >= n_fill or int(xf.get('borderId')) >= n_border:
            fail('xf 引用了不存在的字体/填充/边框')
        fid = int(xf.get('numFmtId'))
        if fid >= 164 and fid not in custom:
            fail('xf 引用了未定义的数字格式 %d' % fid)
    sst = roots['xl/sharedStrings.xml']
    n_sst = len(sst.findall('m:si', NS))
    if int(sst.get('uniqueCount', n_sst)) != n_sst:
        fail('sharedStrings 的 uniqueCount 与实际不符')
    summary = {'sheets': [], 'sharedStrings': n_sst, 'cellXfs': n_xf}
    for s in sheets:
        part = 'xl/' + rels[s.get('{%s}id' % NS['r'])]
        ws = roots[part]
        tags = [c.tag.split('}')[1] for c in ws]
        idx = [ORDER.index(t) for t in tags if t in ORDER]
        if idx != sorted(idx) or any(t not in ORDER for t in tags):
            fail('%s 的子元素顺序不符合规范: %s' % (part, tags))
        cells = formulas = 0
        last_row = 0
        for row in ws.findall('m:sheetData/m:row', NS):
            r = int(row.get('r'))
            if r <= last_row or r > 1048576:
                fail('%s 行号未递增或越界: %d' % (part, r))
            last_row = r
            last_col = 0
            for c in row.findall('m:c', NS):
                m = CELL.match(c.get('r', ''))
                if not m or int(m.group(2)) != r:
                    fail('%s 单元格地址非法: %r' % (part, c.get('r')))
                ci = col_index(m.group(1))
                if ci <= last_col or ci > 16384:
                    fail('%s 列未递增或越界: %s' % (part, c.get('r')))
                last_col = ci
                cells += 1
                if c.get('s') is not None and int(c.get('s')) >= n_xf:
                    fail('%s 样式下标越界: %s' % (part, c.get('r')))
                t = c.get('t', 'n')
                v = c.find('m:v', NS)
                if c.find('m:f', NS) is not None:
                    formulas += 1
                    if (c.find('m:f', NS).text or '').startswith('='):
                        fail('%s 公式不应带前导 =: %s' % (part, c.get('r')))
                if t == 's':
                    if v is None or not (0 <= int(v.text) < n_sst):
                        fail('%s 共享字符串下标越界: %s' % (part, c.get('r')))
                elif t == 'n' and v is not None:
                    float(v.text)
                elif t == 'b' and v is not None and v.text not in ('0', '1'):
                    fail('%s 布尔值非法: %s' % (part, c.get('r')))
                elif t not in ('s', 'n', 'b', 'e', 'str'):
                    fail('%s 未知的单元格类型 %s' % (part, t))
        merges = [m.get('ref') for m in ws.findall('m:mergeCells/m:mergeCell', NS)]
        for ref in merges:
            a, b = ref.split(':')
            if not CELL.match(a) or not CELL.match(b):
                fail('%s 合并区域非法: %s' % (part, ref))
        mc = ws.find('m:mergeCells', NS)
        if mc is not None and int(mc.get('count')) != len(merges):
            fail('%s mergeCells 的 count 不符' % part)
        summary['sheets'].append({'name': s.get('name'), 'cells': cells, 'formulas': formulas, 'merges': len(merges)})
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == '__main__':
    if len(sys.argv) != 2:
        print('usage: verify_xlsx.py file.xlsx')
        sys.exit(2)
    main(sys.argv[1])
