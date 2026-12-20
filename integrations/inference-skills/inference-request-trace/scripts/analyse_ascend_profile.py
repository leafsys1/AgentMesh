"""Parse a copy of one completed Ascend raw profile in a separate process."""

import argparse
import json
import os
from pathlib import Path
import shutil
import stat
import sys


def ordinary_tree(root):
    pending = [root]
    while pending:
        path = pending.pop()
        details = path.lstat()
        if getattr(details, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("profile directories must not contain reparse points")
        if stat.S_ISDIR(details.st_mode):
            yield path
            pending.extend(path.iterdir())
        elif stat.S_ISREG(details.st_mode):
            yield path
        else:
            raise ValueError("profile directories must contain only ordinary files and directories")


def configure_python_export(cann_root, work, copied):
    profiler_dir = Path("tools/profiler")
    script_entry = Path("profiler_tool/analysis/msprof/msprof.py")
    msprof_python = cann_root / profiler_dir / script_entry
    if not msprof_python.is_file() or not (cann_root / "bin/msprof").is_file():
        raise ValueError("expected the CANN 9.1 Toolkit layout with msprof and msprof.py")
    private_profiler = work / "cann-python" / profiler_dir
    launcher = private_profiler / "bin/msprof"
    launcher.parent.mkdir(parents=True)
    with launcher.open("x", encoding="utf-8", newline="\n") as out:
        out.write(Path(__file__).with_name("msprof_offline_text.sh").read_text(encoding="utf-8"))
    launcher.chmod(0o700)
    # TorchNPU finds msprof.py relative to the selected msprof executable.
    link = private_profiler / script_entry
    link.parent.mkdir(parents=True)
    link.symlink_to(msprof_python)
    os.environ.update(SGLANG_TRACE_CANN_ROOT=str(cann_root), SGLANG_TRACE_CANN_COPY=str(copied),
                      SGLANG_TRACE_CANN_PYTHON=sys.executable,
                      PATH=str(launcher.parent) + os.pathsep + os.environ.get("PATH", ""))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw", type=Path, help="Stopped *_ascend_pt profile directory")
    parser.add_argument("--work", required=True, type=Path, help="New private analysis directory outside the raw profile")
    parser.add_argument("--cann-root", type=Path, help="CANN 9.1 root for the optional offline Python TEXT exporter")
    args = parser.parse_args()
    # Import only in the analysis process. CANN may create or update result files
    # next to its raw input, so analyse a copy and keep the capture intact.
    try:
        raw, work = args.raw.resolve(), args.work.resolve()
        if (not stat.S_ISDIR(args.raw.lstat().st_mode) or args.work.is_symlink()
                or not raw.is_dir() or not raw.name.endswith("_ascend_pt") or work.is_relative_to(raw)):
            raise ValueError("use a completed *_ascend_pt directory and a work directory outside it")
        if any(path.name == "trace_view.json" for path in ordinary_tree(args.raw)):
            raise ValueError("input already has a trace_view.json; pass the stopped raw-only profile")
        work.mkdir(mode=0o700)
        copied = work / raw.name
        # Do not follow a link which appeared between preflight and copying.
        shutil.copytree(raw, copied, symlinks=True)
        for _ in ordinary_tree(copied):
            pass
        if args.cann_root:
            configure_python_export(args.cann_root.resolve(), work, copied)
        from torch_npu.profiler.profiler import analyse

        analyse(profiler_path=str(copied), max_process_number=1, export_type=["text"])
        outputs = []
        for trace in ordinary_tree(copied):
            if trace.name != "trace_view.json" or not trace.is_file():
                continue
            kernels = trace.with_name("kernel_details.csv")
            if trace.stat().st_size and kernels.is_file() and kernels.stat().st_size:
                outputs.append((trace, kernels))
        if len(outputs) != 1:
            raise ValueError("expected one nonempty trace_view.json and kernel_details.csv pair in the analysis copy")
    except (ImportError, OSError, RuntimeError, TypeError, ValueError) as exc:
        parser.exit(2, f"Ascend profile analysis failed: {exc}\n")
    trace, kernels = outputs[0]
    print(json.dumps({"trace_view": str(trace), "kernel_details": str(kernels)}))


if __name__ == "__main__":
    main()
