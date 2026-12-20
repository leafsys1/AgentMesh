"""Check two separately materialized deliveries. No download or execution."""
import argparse
import hashlib
import json
from pathlib import Path


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate manifest key")
    return result


def inspect(path):
    if path.is_symlink():
        raise ValueError("linked manifest")
    # The CLI may use ../ to reach the manifest. Its entries must stay below this root.
    root = path.parent.resolve(strict=True)
    spec = json.loads(path.read_bytes(), object_pairs_hook=unique)
    if not spec.get("case") or not spec.get("files") or not isinstance(spec["files"], dict):
        raise ValueError("missing case or files")
    for name, expected in spec["files"].items():
        relative = Path(name)
        if not name or relative.anchor or ".." in relative.parts:
            raise ValueError("invalid artifact path")
        p = root / relative
        if p.resolve() != p or not p.is_file():
            raise ValueError("missing or linked artifact: " + name)
        h = hashlib.sha256()
        with p.open("rb") as stream:
            for data in iter(lambda: stream.read(1 << 20), b""):
                h.update(data)
        if h.hexdigest() != expected:
            raise ValueError("artifact mismatch: " + name)
    return spec


def check(left, right):
    a_root, b_root = left.parent.resolve(), right.parent.resolve()
    if a_root.is_relative_to(b_root) or b_root.is_relative_to(a_root):
        raise ValueError("use two independent directories")
    a, b = inspect(left), inspect(right)
    if a != b:
        raise ValueError("different manifests")
    return dict(case=a["case"], files=len(a["files"]), scope="listed bytes only")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("left", type=Path)
    parser.add_argument("right", type=Path)
    args = parser.parse_args()
    print(json.dumps(check(args.left, args.right), ensure_ascii=False))
