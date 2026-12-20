"""Read-only replay of the archived vLLM integration example, without accelerator dependencies."""
import argparse
import hashlib
import json
from pathlib import Path


def load(path):
    return json.loads(path.read_text())


def need(condition, message):
    if not condition:
        raise ValueError(message)


def check(project):
    evidence = project / "tasks/01-vllm-megakernel/scopes/deepseek-flash/repair/evidence"
    audit = load(evidence / "final-audit.json")
    report = {}
    for mode, total, old, last in (("plain", 52, 52, 5), ("dspark", 74, 72, 6)):
        data = audit[mode]
        trials = data["trials"]
        need(len(trials) == 2, f"{mode}: expected two frozen independent trial runs")
        for label, field, expected in (("native repeat", data["native_repeat"], total),
                                       ("previous Golden", data["historical_vs_reference"], old)):
            need((field["matched"],field["total"]) == (expected,total), f"{mode}: {label}")
        for rid, trial in trials.items():
            for field, expected in (("paired",total), ("historical",old)):
                need((trial[field]["matched"],trial[field]["total"]) == (expected,total), f"{rid}: {field}")
            receipt = trial["receipt"]
            need(receipt["exit"] == 0 and receipt["free_port"], f"{rid}: termination")
            completed = receipt["completed_methods"]
            for i in range(1,last+1):
                need(any(k.startswith(f"_mk_entry{i:02}_") and n==16 for k,n in completed.items()),
                     f"{rid}: missing entry {i} receipt")
        report[mode] = {"same_config": f"{total}/{total}", "previous_golden": f"{old}/{total}",
                        "trial_run_ids": sorted(trials)}
    slices = load(evidence / "prefill-slices.json")
    need(len(slices)==4, "final chunk cohort")
    for rid,requests in slices.items():
        hot = [parts for request,parts in requests.items() if request.startswith("mk01-65536hot-r")]
        need(len(hot)==8 and all(parts==[1920,1920,1920,896] for parts in hot), f"{rid}: 64K hot chunk sequence")
    report["64k_hot"] = [1920,1920,1920,896]
    a = project / "A"
    pages = [p for p in load(a/"validation/results.json")["pages"] if p["task"].startswith("vllm-ascend/")]
    need(len(pages)==6 and len({p["task"] for p in pages})==6,"six vLLM taskbooks")
    for p in pages:
        name = p["task"]
        need(hashlib.sha256((a/name).read_bytes()).hexdigest()==p["sheet_sha256"], f"{name}: changed page")
        need(p["case_ids"]==30 and p["tiers"]==[1,4,8,16] and p["resource_case_plans"]==120, f"{name}: plan")
        need(not p["npu_run"] and not p["candidate_run"], f"{name}: inspect new evidence before updating frozen example")
        folder = a/"validation/vllm-ascend"/Path(name).name[:2]
        single = (folder/"1.txt").read_bytes()
        need(len(single.splitlines())==30 and len({row.split(maxsplit=1)[0] for row in single.splitlines()})==30
             and all((folder/f"{n}.txt").read_bytes()==single for n in (4,8,16)),f"{name}: tier parity")
    report["vllm_draft"] = {"pages":len(pages), "case_rows":sum(p["case_ids"] for p in pages),
                             "enumerated_tier_rows":sum(p["resource_case_plans"] for p in pages),
                             "new_device_results":False}
    return report


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--project",required=True,type=Path)
    args=p.parse_args()
    try:
        report=check(args.project)
    except (OSError,ValueError,KeyError,TypeError) as error:
        p.exit(1,f"Example verification failed: {error}\n")
    print(json.dumps(report,ensure_ascii=False,indent=2))
