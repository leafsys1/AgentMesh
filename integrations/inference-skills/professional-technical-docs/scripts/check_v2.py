"""Check a standalone MD, HTML or DOCX against the selected V2.0 template."""
import argparse
from collections import defaultdict
from html.parser import HTMLParser
from pathlib import Path
import re
import sys
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

from version_evidence import version_issues

BASE = Path(__file__).resolve().parents[1] / "assets/templates/v2"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
CAPTION = re.compile(r"^表\s*(\d{1,2}-\d+)\s+(.+)")
SLOT = re.compile(r"【[^】\n]+】")
HEADING = re.compile(r"h([1-6])$")
# Section-local scope notes are allowed only where the standard makes the
# underlying data conditional, or explicitly accepts uncollected timings.
SCOPE_STATUS = {
    "04-3": ("不适用",), "04-4": ("不适用",), "04-5": ("不适用",), "04-6": ("不适用",),
    "10-4": ("无需操作", "无须操作", "不适用"),
    "11-6": ("不适用",), "11-9": ("未采集", "未提供"), "11-10": ("不适用", "未采集", "未提供"),
    "11-13": ("不适用",),
}
TABLE_NOTE = re.compile(r"[（(](表\s*\d{1,2}-\d+(?:\s*[、，,]\s*表\s*\d{1,2}-\d+)*)[）)]\s*[。.]?$")
UNCERTAIN_STATUS = re.compile(r"(?:是否|并非|不一定|可能|不能视为|不代表)\s*(?:不适用|未采集|未提供|无[需须]操作)"
                              r"|(?:不适用|未采集|未提供|无[需须]操作)(?:与否|吗|[，、 ]*(?:尚|仍)?待确认)")
BARE_STATUS = re.compile(r"(?:本(?:章|节|项|表|轮|次)|以上|均|全部|原件|材料|资料|数据|信息|"
                         r"缺失|待补全?|未提供|未记录|未采集|待核实|未执行|未测量?|未知|暂无|不适用|无须操作|无需操作|"
                         r"N/A|TBD|[\s/、，,：:。.;；—–-])+", re.I)


def plain(value):
    return " ".join(value.split())


class HtmlBlocks(HTMLParser):
    """Read visible headings, paragraphs, table captions and editable table cells."""

    def __init__(self):
        super().__init__()
        self.blocks = []
        self.tag = ""
        self.words = []
        self.table = None
        self.row = None
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("nav", "script", "style", "template"):
            self.hidden += 1
        if self.hidden:
            return
        if tag == "table":
            self.table = []
        elif tag == "tr" and self.table is not None:
            self.row = []
        elif tag == "br":
            self.words.append(" ")
        elif tag in ("th", "td", "caption") or (self.table is None and (tag == "p" or HEADING.fullmatch(tag))):
            self.tag, self.words = tag, []

    def handle_data(self, data):
        if self.tag and not self.hidden:
            self.words.append(data)

    def handle_endtag(self, tag):
        if tag in ("nav", "script", "style", "template") and self.hidden:
            self.hidden -= 1
            return
        if self.hidden:
            return
        if tag == self.tag:
            value = plain("".join(self.words))
            if tag in ("th", "td") and self.row is not None:
                self.row.append(value)
            else:
                self.blocks.append(("p" if tag == "caption" else tag, value))
            self.tag, self.words = "", []
        elif tag == "tr" and self.table is not None and self.row is not None:
            self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            self.blocks.append(("table", self.table))
            self.table = None


def word_text(node):
    return plain("".join(n.text or "" if n.tag == W + "t" else " "
                         for n in node.iter() if n.tag in (W + "t", W + "br", W + "tab")))


def style_value(node, path):
    child = node.find(path)
    return child.get(W + "val", "") if child is not None else ""


def word_blocks(path):
    with ZipFile(path) as archive:
        body = ET.fromstring(archive.read("word/document.xml")).find(W + "body")
        style_root = ET.fromstring(archive.read("word/styles.xml"))
    styles = {s.get(W + "styleId"): s for s in style_root.findall(W + "style")}
    blocks = []
    for node in body:
        if node.tag == W + "tbl":
            rows = [[word_text(cell) for cell in row.findall(W + "tc")] for row in node.findall(W + "tr")]
            blocks.append(("table", rows))
        elif node.tag == W + "p":
            level = style_value(node, W+"pPr/"+W+"outlineLvl")
            sid = style_value(node, W+"pPr/"+W+"pStyle")
            title = sid in styles and style_value(styles[sid], W+"name").lower() in ("title", "标题")
            seen = set()
            while not level and sid in styles and sid not in seen:
                seen.add(sid)
                style = styles[sid]
                name = style_value(style, W+"name")
                heading = re.fullmatch(r"(?:heading|标题)\s*([1-6])", name, re.I)
                level = str(int(heading[1])-1) if heading else style_value(style, W+"pPr/"+W+"outlineLvl")
                sid = style_value(style, W+"basedOn")
            kind = "h" + str(int(level)+1) if level.isdigit() and int(level) < 6 else "p"
            blocks.append(("title" if title else kind, word_text(node)))
    return blocks


def read_blocks(path):
    suffix = path.suffix.lower()
    if suffix == ".docx":
        return word_blocks(path)
    source = path.read_text(encoding="utf-8-sig")
    if suffix in (".md", ".markdown"):
        from markdown_it import MarkdownIt
        source = MarkdownIt("commonmark", {"html": True}).enable("table").render(source)
    elif suffix not in (".html", ".htm"):
        raise ValueError("支持的格式为 .md、.html、.docx")
    parser = HtmlBlocks()
    parser.feed(source)
    parser.close()
    return parser.blocks


def has_detail(text):
    return bool(text.strip()) and not BARE_STATUS.fullmatch(text.strip())


def table_has_detail(rows, reference_rows):
    # Printed labels and unchanged field descriptions do not count as an answer.
    printed = {r[0]: dict(zip(reference_rows[0], r)) for r in reference_rows[1:]}
    for row in rows[1:]:
        if row:
            fixed = printed.get(row[0], {})
            if any(has_detail(value) and fixed.get(column) != value
                   for column, value in zip(rows[0], row)):
                return True
    return False


def scope_tables(text, section, allowed_sections):
    match = TABLE_NOTE.search(text)
    if not match:
        return []
    explanation = text[:match.start()].strip()
    if not has_detail(explanation) or UNCERTAIN_STATUS.search(explanation):
        return []
    ids = re.findall(r"\d{1,2}-\d+", match[1])
    if any(allowed_sections.get(tid) != section for tid in ids):
        return []
    shared_states = set.intersection(*(set(SCOPE_STATUS[tid]) for tid in ids))
    return ids if any(state in explanation for state in shared_states) else []


def outline(blocks, level=2, allowed_sections=None):
    chapters, prose, tables = [], defaultdict(list), []
    section = ""
    caption = None
    for kind, value in blocks:
        if HEADING.fullmatch(kind) and int(kind[1]) == level:
            if not chapters and value == "目录":
                continue
            section = value
            chapters.append(value)
            caption = None
        elif kind == "table":
            if caption and value:
                tables.append((section, caption[1], caption[2], value))
        elif kind == "p":
            if value:
                prose[section].append(value)
                caption = CAPTION.fullmatch(value)
                if allowed_sections and not caption:
                    for tid in scope_tables(value, section, allowed_sections):
                        # A note occupies the conditional table's original position.
                        tables.append((section, tid, None, []))
    return chapters, prose, tables


def check(number, path, layout_only, evidence_root=None):
    reference = read_blocks(BASE / (number + ".html"))
    first = next(value for kind, value in reference if kind == "h2")
    expected, ref_prose, ref_tables = outline(reference)
    blocks = read_blocks(path)
    errors = []
    word_title = path.suffix.lower() == ".docx" and any(kind == "title" for kind, _ in blocks)
    title_kind = "title" if word_title else "h1"
    titles = [(i, val) for i, (kind, val) in enumerate(blocks) if kind == title_kind]
    start = next((i for i, (kind, val) in enumerate(blocks) if HEADING.fullmatch(kind) and val == first), len(blocks))
    if len(titles) != 1 or not titles[0][1] or titles[0][0] >= start:
        errors.append("正文前须有且仅有一个可识别的文档主标题")
    level = 1 if word_title and ("h1", first) in blocks else 2
    if word_title and level == 2 and any(kind == "h1" and val != "目录" for kind, val in blocks):
        errors.append("Word 文档的正文章级样式不一致")
    allowed_sections = {tid: section for section, tid, _, _ in ref_tables if tid in SCOPE_STATUS}
    actual, prose, tables = outline(blocks, level, allowed_sections)
    physical_ids = {tid for _, tid, title, _ in tables if title is not None}
    tables = [entry for entry in tables if entry[2] is not None or entry[1] not in physical_ids]
    if actual != expected:
        errors.append("固定章名、层级或顺序不符。要求：" + " / ".join(expected) + "；读到：" + " / ".join(actual))
    by_id = defaultdict(list)
    for record in tables:
        by_id[record[1]].append(record)
    optional = set()
    if number == "10" and any(has_detail(TABLE_NOTE.sub("", t)) and not UNCERTAIN_STATUS.search(t)
                              and re.search(r"(?:无需|无须|不需要|不涉及).{0,8}操作", t)
                              for t in prose["4 操作与确认"]):
        optional.add("10-4")
    wanted = [r[1] for r in ref_tables if r[1] not in optional or r[1] in by_id]
    observed = list(dict.fromkeys(r[1] for r in tables if r[1] in wanted))
    if observed != wanted:
        errors.append("核对固定表及顺序。要求：" + ", ".join(wanted) + "；读到：" + ", ".join(observed))
    for section, tid, title, reference_rows in ref_tables:
        header = reference_rows[0]
        keys = [r[0] for r in reference_rows[1:] if r[0] and "【" not in r[0] and not r[0].isdigit()]
        partials = []
        for located, _, caption, rows in by_id[tid]:
            if caption is None:
                continue
            if located != section or not (caption == title or re.match(re.escape(title) + r"[ （(【]", caption)):
                errors.append(f"表 {tid} 的章节或表题与底稿不符：{located} / {caption}")
            if rows[0] != header:
                partials.append(rows)
            for row in rows[1:]:
                if len(row) != len(rows[0]) or any(not cell.strip() for cell in row):
                    errors.append(f"表 {tid} 含空字段或列数不一致")
                    break
            if len(rows) < 2:
                errors.append(f"表 {tid} 缺少数据行或字段状态")
            if rows[0] == header:
                found = {r[0] for r in rows[1:] if r}
                if tid in ("11-6", "11-13"):
                    for row in rows[1:]:
                        if row and " / " in row[0] and "不适用" in row[-1] and has_detail(row[-1]):
                            labels = row[0].split(" / ")
                            if all(label in keys for label in labels):
                                found.update(labels)
                missing = [key for key in keys if key not in found]
                if missing:
                    errors.append(f"表 {tid} 请核对固定行或提供拆行对应关系：" + "、".join(missing))
            if len(rows) > 1 and not layout_only and rows[0] == header and not table_has_detail(rows, reference_rows):
                errors.append(f"表 {tid} 全表只有缺项标记，请说明事实、原因及影响")
        if partials:
            heads = [r[0] for r in partials]
            columns = list(dict.fromkeys(col for h in heads for col in h))
            key_sets = [{r[0] for r in rows[1:] if r} for rows in partials]
            if (len(partials) < 2 or any(not h or h[0] != header[0] for h in heads) or columns != header
                    or any(s != key_sets[0] for s in key_sets) or not set(keys) <= key_sets[0]):
                errors.append(f"表 {tid} 表头或拆表主键不完整，要求：" + " | ".join(header))
    groups = {"05": ["05-5", "05-6"], "11": [f"11-{i}" for i in range(14, 19)]}
    group = groups.get(number)
    if group:
        sequence = [r[1] for r in tables if r[1] in group]
        if sequence != group * sequence.count(group[0]):
            errors.append("每个用例或轮次必须成套填写：" + "、".join(group))
    if not layout_only:
        errors.extend(version_issues(blocks, path, evidence_root))
        slots = {s for kind, val in reference for s in SLOT.findall(str(val))}
        for kind, val in blocks:
            unfilled = slots.intersection(SLOT.findall(str(val)))
            if unfilled:
                errors.append("仍有模板占位：" + sorted(unfilled)[0])
                break
        for chapter in expected:
            guidance = set(ref_prose[chapter])
            has_text = any(t not in guidance and not CAPTION.fullmatch(t) and has_detail(t)
                           for t in prose[chapter])
            if not has_text and not any(r[0] == chapter for r in tables):
                errors.append(f"第 {chapter} 节缺少填写内容")
    return list(dict.fromkeys(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("type_id", choices=[f"{i:02}" for i in range(1,12)])
    parser.add_argument("file", type=Path)
    parser.add_argument("--layout-only", action="store_true", help="校验空白底稿结构，忽略填写状态")
    parser.add_argument("--evidence-root", type=Path, help="NPU 驱动、固件版本引用的已核对原件目录")
    args = parser.parse_args()
    try:
        errors = check(args.type_id, args.file, args.layout_only, args.evidence_root)
    except (OSError, ValueError, KeyError, BadZipFile, ET.ParseError, ImportError) as exc:
        print(f"未完成结构检查：{exc}", file=sys.stderr)
        return 2
    for issue in errors:
        print(issue)
    if not errors:
        print("固定大纲及表格结构已核对。字段含义、证据、重复卡数量和最终版面仍须人工复核。")
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
