"""Check materialized tuning inputs and compare independent per-point summaries offline."""
import argparse
import hashlib
import json
import math
import re
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path

INPUTS = ("source", "environment", "model", "launch", "effective", "workload",
          "initial_state", "schedule", "scorer", "criteria")
RECEIPTS = ("requests", "official", "quality")
RECORDS = ("instructions", "timeline") + RECEIPTS


def require(ok, message):
    if not ok:
        raise ValueError(message)


def unique(pairs):
    result = {}
    for k, v in pairs:
        require(k not in result, f"重复键 {k}")
        result[k] = v
    return result


def load(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique,
                      parse_float=Decimal)


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1048576), b""):
            h.update(block)
    return h.hexdigest()


def checked_file(root, row):
    name = row["path"]
    require(isinstance(name, str) and name.strip() and not Path(name).is_absolute(), "路径无效")
    p = root / name
    require(p.resolve().is_relative_to(root) and p.is_file() and p.stat().st_size > 0,
            f"文件缺失、为空或越界 {name}")
    require(sha(p) == row["sha256"], f"文件摘要不匹配 {name}")
    return p


def number(x):
    if type(x) is int:
        return x >= 0
    if not isinstance(x, Decimal) or not x.is_finite() or x < 0:
        return False
    return x.is_zero() or 0 < float(x) < math.inf


def json_decimal(value):
    # Keep ordinary metrics numeric without rounding a very small excess back to the limit.
    numeric = float(value)
    return numeric if Decimal(str(numeric)) == value else str(value)


def label(x):
    return isinstance(x, str) and bool(x.strip()) and x.strip().lower() not in {
        "unknown", "todo", "tbd", "未验证", "未取得", "待定"}


def check(path):
    root = path.resolve().parent
    data = load(path)
    require(type(data["schema"]) is int and data["schema"] == 1 and label(data["run_id"]),
            "版本或运行标识缺失")
    require(re.fullmatch(r"[0-9a-f]{40}", data["implementation"]), "需要固定实现提交")
    files = data["files"]
    require(set(INPUTS + RECORDS) <= files.keys(), "缺少必要材料")
    paths = {key: checked_file(root, row) for key, row in files.items()}
    # Treat custom files as dependencies unless explicitly identified as per-run records.
    dependencies = set(INPUTS)
    for key, row in files.items():
        kind = row.get("kind", "record" if key in RECORDS else "input")
        require(label(key) and kind in ("input", "record"), f"文件类别无效 {key}")
        if key in INPUTS + RECORDS:
            require((kind == "input") == (key in INPUTS), f"不能更改固定字段类别 {key}")
        if kind == "input":
            dependencies.add(key)
    state = load(paths["initial_state"])
    require(state["mode"] in ("empty", "seeded", "rebuilt"), "初态未声明")
    require(label(state["procedure"]), "初态恢复方法缺失")
    assets = state["assets"]
    require(isinstance(assets, list) and bool(assets) == (state["mode"] != "empty"),
            "缓存状态与文件清单冲突")
    require(all(label(k) and k in dependencies and k not in INPUTS for k in assets),
            "缺少缓存包或重建材料")
    criteria = load(paths["criteria"])
    points = data["points"]
    require(isinstance(points, dict) and points and points.keys() == criteria.keys(), "测试点覆盖不同")
    for name, pt in points.items():
        require(label(name) and type(pt["successful"]) is int and pt["successful"] > 0 and
                type(pt["failed"]) is int and pt["failed"] == 0, f"{name} 请求未全部成功")
        require(pt["quality_passed"] is True, f"{name} 正确性未通过")
        rule = criteria[name]
        require(type(rule["requests"]) is int and pt["successful"] == rule["requests"],
                f"{name} 请求数量不同")
        require(pt["metrics"] and pt["metrics"].keys() == rule["absolute_tolerance"].keys(),
                f"{name} 指标集不完整")
        for metric, value in pt["metrics"].items():
            require(label(metric) and number(value) and number(rule["absolute_tolerance"][metric]),
                    f"{name} {metric} 实测值或容差无效")
    return data, criteria, dependencies


def compare(original, replay):
    a, rules, inputs = check(original)
    b, _, replay_inputs = check(replay)
    require(a["run_id"] != b["run_id"], "运行标识重复")
    require(a["implementation"] == b["implementation"], "实现版本不同")
    require(inputs == replay_inputs, f"两次依赖清单不同 {sorted(inputs ^ replay_inputs)}")
    for k in sorted(inputs):
        require(a["files"][k]["sha256"] == b["files"][k]["sha256"], f"条件不同 {k}")
    original_receipts = {a["files"][k]["sha256"] for k in RECEIPTS}
    for k in RECEIPTS:
        require(b["files"][k]["sha256"] not in original_receipts,
                f"复测 {k} 复用了原测回执，独立性待核")
    differences = []
    for point, row in a["points"].items():
        for metric, before in row["metrics"].items():
            after = b["points"][point]["metrics"][metric]
            limit = rules[point]["absolute_tolerance"][metric]
            # Compare exact JSON values, including decimals beyond the default context precision.
            if abs(Fraction(after) - Fraction(before)) > Fraction(limit):
                differences.append({"point": point, "metric": metric, "original": before,
                                    "replay": after, "absolute_tolerance": limit})
    return differences


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("original", type=Path)
    ap.add_argument("--replay", type=Path)
    args = ap.parse_args()
    try:
        if args.replay:
            diff = compare(args.original, args.replay)
            status = "outside_tolerance" if diff else "summary_within_tolerance"
        else:
            check(args.original)
            status, diff = "files_checked", []
        print(json.dumps({"status": status, "differences": diff, "offline_only": True},
                         ensure_ascii=False, default=json_decimal))
        return int(bool(diff))
    except (OSError, KeyError, ValueError, AttributeError, TypeError, OverflowError, InvalidOperation) as error:
        print(json.dumps({"status": "incomplete_or_mismatch", "reason": str(error),
                          "offline_only": True}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
