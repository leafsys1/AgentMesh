"""Verify the original key and exact value independently of version-number shapes."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from version_evidence import version_issues


class VersionEvidence(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "inputs"
        self.root.mkdir()
        self.doc = Path(self.tmp.name) / "report.md"
        self.doc.write_text("npu_driver_version=0.32.0RC1")
        self.tag = "0.32.0RC1"
        self.src = self.root / "R17.json"
        self.src.write_text(json.dumps({
            "host": {"npu_driver_version": self.tag, "ascend_firmware_version": "7.2"},
            "container": {"image_tag": self.tag},
            "requirements": {"npu_driver_version": self.tag}
        }))
        (self.root / "node-a.txt").write_text("image_tag=0.32.0RC1\nNPU Driver Version: 0.32.0RC1\n")

    def errors(self, blocks):
        return version_issues(blocks, self.doc, self.root)

    def para(self, text):
        return self.errors([("p", text)])

    def test_image_only_and_raw_combined_row(self):
        for value in (self.tag, self.tag + "（见发布说明）", "vllm:" + self.tag,
                      "驱动：example.invalid/ml/vllm:" + self.tag, "镜像标签 " + self.tag):
            with self.subTest(value=value):
                rows = [["对象", "必须记录的信息", "实际值与材料位置"], ["驱动与固件", "宿主机版本", value]]
                self.assertTrue(self.errors([("table", rows)]))
        self.assertFalse(self.para("镜像标签为 0.32.0RC1，宿主机 NPU 驱动和设备固件待核实。"))

    def test_independent_same_version_and_swapped_fields(self):
        self.assertFalse(self.para("NPU 驱动：0.32.0RC1〔源 R17.json#/host/npu_driver_version〕"))
        for ref in ("R17.json#/container/image_tag", "R17.json#/requirements/npu_driver_version",
                    "R17.json#/host/ascend_firmware_version", "node-a.txt#L1", "R17.json#L1"):
            with self.subTest(ref=ref):
                self.assertTrue(self.para(f"NPU 驱动：0.32.0RC1〔源 {ref}〕"))
        self.assertFalse(self.para("NPU 驱动 0.32.0RC1〔源 node-a.txt#L2〕"))
        self.assertTrue(self.para("NPU 固件：0.32.0RC1〔源 R17.json#/host/npu_driver_version〕"))
        self.assertTrue(self.para("NPU 固件：7.3〔源 R17.json#/host/ascend_firmware_version〕"))

    def test_rows_columns_and_prose(self):
        no_evidence = [
            ("p", "NPU driver version: 0.32.0RC1"),
            ("table", [["组件", "实际值"], ["NPU 驱动", self.tag]]),
            ("table", [["NPU 固件版本", "结果"], [self.tag, "就绪"]]),
            ("table", [["对象", "实际值"], ["驱动与固件", "固件 7.2，驱动：0.32.0RC1"]]),
        ]
        for block in no_evidence:
            with self.subTest(block=block):
                self.assertTrue(self.errors([block]))
        self.assertFalse(self.para("最低 NPU 驱动为 24.1，实际值待核实。"))
        self.assertFalse(self.errors([("table", [["组件", "目标版本", "日期"], ["NPU 固件", "7.2", "2026-12-03"]])]))
        combined = "驱动 0.32.0RC1〔源 node-a.txt#L2〕，固件 7.2〔源 R17.json#/host/ascend_firmware_version〕"
        self.assertFalse(self.errors([("table", [["对象", "实际值"], ["驱动与固件", combined]])]))

    def test_missing_root_file_field_and_escape(self):
        (self.root / "self.txt").symlink_to(self.doc)
        for ref in ("node-a.txt#L9", "../report.md#L1", "self.txt#L1", "missing.json#/npu_driver_version",
                    "https://example.invalid/env.json#/npu_driver_version", "R17.json#/absent"):
            with self.subTest(ref=ref):
                self.assertTrue(self.para(f"NPU 驱动 0.32.0RC1〔源 {ref}〕"))
        self.assertTrue(version_issues([("p", "NPU 驱动 0.32.0RC1〔源 node-a.txt#L2〕")], self.doc))


if __name__ == "__main__":
    unittest.main()
