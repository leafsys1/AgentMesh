"""Check explicit NPU driver/firmware assignments against local original records."""
import json
from pathlib import Path
import re


LABELS = {
    "NPU 驱动": r"(?:NPU|Ascend|昇腾)[ _-]*(?:驱动(?:程序)?|driver)",
    "NPU 固件": r"(?:NPU|Ascend|昇腾)[ _-]*(?:固件|firmware)",
}
SUFFIX = r"(?:[ _-]*(?:版本(?:号)?|version)|版)?"
FIELD = re.compile("|".join(f"(?P<f{i}>{expr}{SUFFIX})" for i, expr in enumerate(LABELS.values())), re.I)
VERSION = r"[vV]?\d[0-9a-zA-Z_.+~-]*"
VALUE = re.compile(rf"\s*(?:(?:实际)?(?:为|是)|[:：=])?\s*[`'\"“]?({VERSION})")
CITE = re.compile(r"^[`'\"”]?\s*〔源\s+([^〕\n]+)〕")
PAIR = re.compile(r"""^\s*["']?([^=:"'：]+?)["']?\s*[:=：]\s*["']?([^\s,"']+)["']?\s*,?\s*$""")
IMAGE_REF = re.compile(r"^(?:(?:vllm(?:-ascend)?\s*)?(?:镜像|image)\s*(?:标签|版本|tag)?\s*[:：=]?\s*"
                       r"|(?:docker://)?(?:[\w.-]+(?::\d+)?/)*[\w.-]+(?::[\w.-]+|@sha256:[0-9a-f]+))", re.I)
SHORT_FIELD = re.compile(r"(?:^|[；;，,、。]\s*)(驱动|固件|driver|firmware)" + SUFFIX, re.I)
COMBINED = {"驱动与固件", "NPU 驱动与固件", "NPU驱动与固件"}
NON_RUNTIME = {"image", "images", "labels", "requirements", "compatibility", "recommended",
               "expected", "planned", "example", "examples"}
PLANNED = re.compile(r"(?:最低|推荐|所需|计划|预期|目标|示例|要求的?)\s*$")
VALUE_COLUMN = re.compile(r"实际|当前|版本|填写内容|^(?:值|内容|基线|候选|本轮|本次)")
NON_VALUE_COLUMN = re.compile(r"^(?:目标|最低|推荐|计划|预期|示例|配套|依据|来源|时间|日期|编号|必须记录)")


def kind(match):
    return tuple(LABELS)[int(match.lastgroup[1:])]


def evidence_value(ref, expected, root, document):
    """Accept only an explicitly typed original key. Never fetch or run document content."""
    filename, sep, selector = ref.rpartition("#")
    if not sep or not filename or not selector:
        raise ValueError("来源须定位到原件行号或 JSON Pointer")
    if root is None:
        raise ValueError("用 --evidence-root 指定本次已核对的原件目录")
    relative = Path(filename)
    path = (root / relative).resolve()
    if relative.is_absolute() or not path.is_relative_to(root) or path == document or not path.is_file():
        raise ValueError("来源不在指定原件目录内、是成稿自身，或文件不可读")
    if re.fullmatch(r"L[1-9]\d*", selector):
        if path.suffix.lower() == ".json":
            raise ValueError("JSON 原件请定位到完整字段路径，以保留所属对象")
        number = int(selector[1:])
        with path.open(encoding="utf-8-sig") as f:
            line = next((s for i, s in enumerate(f, 1) if i == number), "")
        pair = PAIR.fullmatch(line.strip())
        if not pair:
            raise ValueError("所引行没有可识别的独立组件键值")
        field, value = pair.groups()
    elif selector.startswith("/"):
        tokens = [t.replace("~1", "/").replace("~0", "~") for t in selector[1:].split("/")]
        if any(t.lower() in NON_RUNTIME for t in tokens[:-1]):
            raise ValueError("定位指向镜像元数据、配套要求或示例，需核对运行节点原件")
        with path.open(encoding="utf-8-sig") as f:
            value = json.load(f)
        for token in tokens:
            if isinstance(value, list) and re.fullmatch(r"0|[1-9]\d*", token):
                value = value[int(token)]
            elif isinstance(value, dict):
                value = value[token]
            else:
                raise ValueError("JSON 定位不对应原始字段")
        field = tokens[-1]
        if field.lower() in ("version", "版本", "版本号") and len(tokens) >= 2:
            field = tokens[-2] + "_" + field
    else:
        raise ValueError("来源须使用 #L行号 或 #/JSON/字段")
    if not re.fullmatch(LABELS[expected] + SUFFIX, field.strip(), re.I):
        raise ValueError(f"原件键为 {field!r}，无法证明{expected}版本")
    if not isinstance(value, str) or not re.fullmatch(VERSION, value):
        raise ValueError("原字段不是可直接对照的版本字符串，请复核原件")
    return value


def version_issues(blocks, path, evidence_root=None):
    errors = []
    root = Path(evidence_root).resolve() if evidence_root is not None else None
    document = Path(path).resolve()
    cache = {}

    def verify(field, text, location):
        match = VALUE.match(text)
        if not match:
            candidate = re.sub(r"^\s*(?:[:：=]|为|是)?\s*[`'\"“]?", "", text)
            if IMAGE_REF.match(candidate):
                errors.append(f"{location}：镜像引用不能作为{field}的实测版本")
            return
        version = match[1].rstrip(".")
        cite = CITE.match(text[match.end():])
        if not cite:
            errors.append(f"{location}：{field} {version} 缺少紧邻的同组件原件定位")
            return
        ref = cite[1].strip()
        key = (field, ref)
        if key not in cache:
            try:
                cache[key] = (evidence_value(ref, field, root, document), "")
            except (OSError, ValueError, KeyError, IndexError, RuntimeError) as exc:
                cache[key] = (None, str(exc))
        actual, error = cache[key]
        if error or actual != version:
            detail = error or f"原件值为 {actual!r}，请核对当次运行"
            errors.append(f"{location}：{field} {version}（{ref}）：{detail}")

    def assignments(text, location, combined=False):
        for field in FIELD.finditer(text):
            if not PLANNED.search(text[:field.start()]):
                verify(kind(field), text[field.end():], location)
        if combined:
            # In the fixed combined row, even an unqualified '驱动' has a target field.
            for field in SHORT_FIELD.finditer(text):
                k = "NPU 驱动" if field[1].lower() in ("驱动", "driver") else "NPU 固件"
                verify(k, text[field.end():], location)

    section = "正文"
    for tag, text in blocks:
        if tag.startswith("h"):
            section = text
        if tag != "table":
            if tag == "p":
                assignments(text, section)
            continue
        rows = text
        if not rows:
            continue
        headers = rows[0]
        for row in rows[1:]:
            if not row:
                continue
            label = row[0]
            location = f"{section} / {label[:35]}"
            field = FIELD.fullmatch(label)
            for index, cell in enumerate(row):
                header = headers[index] if index < len(headers) else ""
                column = FIELD.fullmatch(header)
                combined = label in COMBINED and index == len(row) - 1
                value_cell = (field and index > 0 and not NON_VALUE_COLUMN.match(header)
                              and (index == 1 or VALUE_COLUMN.search(header)))
                assignments(cell, location, combined)
                # A labelled column may contain a version in its first cell, too.
                if column or value_cell:
                    verify(kind(column or field), cell, location)
                if combined and VALUE.match(cell):
                    errors.append(f"{location}：裸版本号 {cell} 未说明属于驱动还是固件")
                if (combined or column or value_cell) and IMAGE_REF.match(cell.lstrip("`")):
                    errors.append(f"{location}：镜像引用不能作为驱动或固件的实测版本")
    return list(dict.fromkeys(errors))
