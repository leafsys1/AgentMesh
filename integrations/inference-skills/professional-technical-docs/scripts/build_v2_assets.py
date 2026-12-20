"""Rebuild the installed V2.0 templates from the two approved Word originals.

Maintenance only. Requires python-docx. The normal writing flow uses the built files.
"""
from collections import OrderedDict
from copy import deepcopy
from html import escape
from pathlib import Path
import re

from docx import Document
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.hyperlink import Hyperlink
from docx.text.paragraph import Paragraph

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "assets/sources/v2"
TEMPLATES = ROOT / "assets/templates/v2"
GUIDES = ROOT / "references/v2"


def linked_text(p):
    parts = []
    for item in p.iter_inner_content():
        if isinstance(item, Hyperlink) and item.address:
            label = escape(item.text).replace("[", "&#91;").replace("]", "&#93;")
            parts.append(f"[{label}](<{item.url}>)")
        else:
            parts.append(item.text)
    return "".join(parts)


def read_sections(path):
    doc = Document(path)
    sections = OrderedDict()
    section = []
    for node in doc.element.body:
        if node.tag == qn("w:tbl"):
            table = Table(node, doc)
            rows = [["\n".join(linked_text(p) for p in cell.paragraphs) for cell in row.cells] for row in table.rows]
            section.append(("table", rows))
        elif node.tag == qn("w:p"):
            p = Paragraph(node, doc)
            value = linked_text(p).strip("\n")
            style = p.style.name.lower()
            if style == "heading 1":
                section = sections[value] = []
            elif value.strip():
                if style.startswith("heading "):
                    kind = "h" + style.split()[-1]
                elif p._p.xpath('./w:pPr/w:shd[@w:fill="F5F5F5"]'):
                    kind = "code"
                else:
                    kind = "p"
                section.append((kind, value))
            elif p._p.xpath(".//w:drawing"):
                section.append(("image", "图 0-1 双副本逻辑部署关系"))
    return sections


def md_cell(value):
    return value.replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def markdown(blocks):
    parts = []
    for kind, value in blocks:
        if kind == "table":
            rows = [[md_cell(c) for c in row] for row in value]
            rows.insert(1, ["---"] * len(rows[0]))
            parts.append("\n".join("| " + " | ".join(row) + " |" for row in rows))
        elif kind.startswith("h"):
            parts.append("#" * int(kind[1:]) + " " + value)
        elif kind == "code":
            parts.append("```text\n" + value + "\n```")
        elif kind == "image":
            parts.append(f"![{value}](topology.png)")
        else:
            parts.append(value)
    return "\n\n".join(parts) + "\n"


def html_template(blocks):
    parts = ['<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
             '<title>' + escape(blocks[0][1]) + '</title>',
             '<meta name="viewport" content="width=device-width,initial-scale=1">',
             '<style>body{font:1rem/1.65 sans-serif;max-width:74rem;margin:auto;padding:2rem}'
             'table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}td,th{border:1px solid #888;'
             'padding:.4rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#eee}'
             'h2{margin-top:2rem}@media print{thead{display:table-header-group}h2{break-after:avoid}}</style>',
             '</head><body><main>']
    for kind, value in blocks:
        if kind == "table":
            parts.append("<table><thead>")
            for i, row in enumerate(value):
                tag = "td" if i else "th"
                parts.append("<tr>" + "".join(f"<{tag}>{escape(cell)}</{tag}>" for cell in row) + "</tr>")
                if not i:
                    parts.append("</thead><tbody>")
            parts.append("</tbody></table>")
        else:
            parts.append(f"<{kind}>{escape(value)}</{kind}>")
    return "\n".join(parts) + "\n</main></body></html>\n"


def word_template(source, number, title, opening, destination):
    # Keep the approved table geometry, heading styles and page setup intact.
    doc = Document(source)
    body = doc.element.body
    selected = []
    front = []
    within_type = in_front = False
    for node in list(body):
        if node.tag == qn("w:p"):
            paragraph = Paragraph(node, doc)
            text = paragraph.text
            if paragraph.style.name.lower() == "heading 1":
                within_type = text.startswith(number + " ")
            if text.startswith(("表 0-2 ", "表 0-3 ")):
                in_front = True
        if within_type and node.tag in (qn("w:p"), qn("w:tbl")):
            selected.append(deepcopy(node))
        if in_front:
            front.append(deepcopy(node))
            if node.tag == qn("w:tbl"):
                in_front = False
    body.clear_content()
    # Use a document title at the front, independent of the manual's chapter breaks.
    doc.add_paragraph(title, style="Title")
    doc.add_paragraph(opening)
    for node in front + selected[1:]:
        body.insert_element_before(node, "w:sectPr")
    for sec in doc.sections:
        for hdr in sec.header.paragraphs:
            hdr.text = ""
        for foot in sec.footer.paragraphs:
            foot.text = ""
    props = doc.core_properties
    props.title, props.subject = title, "V2.0 固定模板"
    props.author = props.last_modified_by = ""
    doc.save(destination)


def write_text(path, value):
    path.write_text(value, encoding="utf-8")


def main():
    from zipfile import ZipFile
    for path in (TEMPLATES, GUIDES / "examples"):
        path.mkdir(parents=True, exist_ok=True)
    source = SOURCES / "standard.docx"
    spec = read_sections(source)
    examples = read_sections(SOURCES / "examples.docx")
    common = spec["使用说明与编写规范"]
    selection_table = next(rows for kind, rows in common
                           if kind == "table" and rows[0][:2] == ["类型", "必须回答的问题"])
    questions = {name: question for name, question, _ in selection_table[1:]}
    write_text(GUIDES / "common.md", markdown([("h1", "使用说明与编写规范")] + common))
    front = []
    for i, (kind, value) in enumerate(common):
        if kind == "p" and value.startswith(("表 0-2 ", "表 0-3 ")):
            assert common[i + 1][0] == "table"
            front.extend(common[i:i + 2])
    assert len(front) == 4
    for title, blocks in spec.items():
        if not re.match(r"^(0[1-9]|1[01]) ", title):
            continue
        number = title[:2]
        opening = f"【首页导语可选。{questions[title]}用本项目的结论、动作或适用条件直接回答。标题或首页摘要已答清时删去此提示。】"
        standalone = [("h1", title), ("p", opening)] + front + blocks
        write_text(TEMPLATES / f"{number}.md", markdown(standalone))
        write_text(TEMPLATES / f"{number}.html", html_template(standalone))
        word_template(source, number, title, opening, TEMPLATES / f"{number}.docx")
    for title, blocks in examples.items():
        if re.match(r"^\d{2} ", title):
            name = title[:2]
        elif title.startswith("附录 "):
            name = "appendix-" + title[3].lower()
        else:
            name = "context"
        write_text(GUIDES / "examples" / (name + ".md"), markdown([("h1", title)] + blocks))
    with ZipFile(SOURCES / "examples.docx") as archive:
        (GUIDES / "examples/topology.png").write_bytes(archive.read("word/media/image1.png"))


if __name__ == "__main__":
    main()
