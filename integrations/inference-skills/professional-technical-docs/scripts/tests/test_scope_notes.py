"""Regression checks for compact notes. Run with python3 -m unittest discover -s scripts/tests."""
from pathlib import Path
import re
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_v2 import BASE, check, table_has_detail


def replace_table(html, table_id, replacement):
    pattern = rf"<p>表 {table_id} [^<]*</p>\s*<table>.*?</table>"
    changed, count = re.subn(pattern, lambda _: replacement, html, flags=re.S)
    assert count == 1, table_id
    return changed


class ScopeNotes(unittest.TestCase):
    def audit(self, number, html):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "document.html"
            path.write_text(html, encoding="utf-8")
            return check(number, path, layout_only=True)

    def test_same_section_and_explicit_reason(self):
        html = (BASE / "04.html").read_text(encoding="utf-8")
        html = replace_table(replace_table(html, "04-3", ""), "04-4", "")
        note = "<p>本版本仅提供命令行，网络 API 不适用（表 04-3、表 04-4）。</p>"
        heading = "<h2>3 API 参考</h2>"
        self.assertFalse(self.audit("04", html.replace(heading, heading + note)))
        self.assertTrue(self.audit("04", html + note))
        for reason in ("不适用", "资料缺失", "尚无法确定 API 是否不适用"):
            bad = note.replace("本版本仅提供命令行，网络 API 不适用", reason)
            self.assertTrue(self.audit("04", html.replace(heading, heading + bad)))

    def test_one_note_for_timings_and_events_only(self):
        html = (BASE / "11.html").read_text(encoding="utf-8")
        note = "<p>只保留了端到端延迟，未采集阶段耗时与算子事件，归因仍待验证（表 11-9、表 11-10）。</p>"
        html = replace_table(replace_table(html, "11-9", note), "11-10", "")
        self.assertFalse(self.audit("11", html))
        for tid in ("11-12", "11-16", "11-24"):
            with self.subTest(tid=tid):
                bad = replace_table(html, tid, f"<p>运行记录未采集（表 {tid}）。</p>")
                self.assertTrue(self.audit("11", bad))

    def test_missing_source_is_distinct_from_a_measurement_not_taken(self):
        base = (BASE / "11.html").read_text(encoding="utf-8")
        def with_note(text):
            note = f"<p>{text}（表 11-9、表 11-10）。</p>"
            return replace_table(replace_table(base, "11-9", note), "11-10", "")
        self.assertFalse(self.audit("11", with_note("原件未提供阶段耗时和算子事件，只能判断端到端变化")))
        for text in ("材料未提供", "可能未提供阶段耗时", "尚不清楚是否未提供采样文件"):
            self.assertTrue(self.audit("11", with_note(text)))

    def test_unchanged_labels_cannot_mask_an_empty_results_column(self):
        source = [["对象", "必须记录的信息", "实测"], ["主机", "型号、核心数", "【填写】"]]
        empty = [source[0], ["主机", "型号、核心数", "缺失"]]
        self.assertFalse(table_has_detail(empty, source))
        self.assertTrue(table_has_detail([source[0], ["主机", "型号、核心数", "16 核"]], source))

    def test_joint_row_keeps_each_conditional_field_named(self):
        html = (BASE / "11.html").read_text(encoding="utf-8")
        html, pd = re.subn(r"<tr><td>PD分离</td>[^\n]+</tr>", "", html, count=1)
        both = "<tr><td>PD分离 / MoE与专家并行</td><td>角色及通信</td><td>稠密模型单进程执行，两项均不适用。</td></tr>"
        html, moe = re.subn(r"<tr><td>MoE与专家并行</td>[^\n]+</tr>", both, html, count=1)
        self.assertEqual((pd, moe), (1, 1))
        self.assertFalse(self.audit("11", html))
        self.assertTrue(self.audit("11", html.replace("PD分离 / MoE与专家并行", "MoE与专家并行")))
        self.assertTrue(self.audit("11", html.replace("两项均不适用", "两项均未核实")))


if __name__ == "__main__":
    unittest.main()
