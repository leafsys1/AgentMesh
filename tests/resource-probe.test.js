import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCard, parseNpuSmi, summarizeCards } from '../packages/domain/resource-probe.js';

// 现场采集的真实输出（武清 910B1，8 卡，8 个 VLLMWorker_TP 进程，AICore 空闲）。
const SAMPLE = `+------------------------------------------------------------------------------------------------------------------+
| npu-smi 26.1.1                              Version: 26.1.1                                                      |
+---------------------------+---------------+----------------------------------------------------------------------+
| NPU   Name                | Health        | Power(W)             Temp(C)                 Hugepages-Usage(page)   |
| Chip                      | Bus-Id        | AICore(%)            Memory-Usage(MB)        HBM-Usage(MB)           |
+===========================+===============+======================================================================+
| 0     910B1               | OK            | 98.1                 36                      0    / 0                |
| 0                         | 0000:C1:00.0  | 0                    0    / 0                64931/ 65536            |
+===========================+===============+======================================================================+
| 3     910B1               | Warning       | 91.0                 37                      0    / 0                |
| 0                         | 0000:02:00.0  | 87                   0    / 0                64923/ 65536            |
+===========================+===============+======================================================================+
+---------------------------+---------------+----------------------------------------------------------------------+
| NPU     Chip              | Process id    | Process name       | Process memory(MB)    | Process id in container |
+===========================+===============+======================================================================+
| 0       0                 | 3085849       | VLLMWorker_TP      | 61498                 | NA                      |
+===========================+===============+======================================================================+
`;

test('npu-smi 输出按设备行、芯片行、进程行三种形状解析', () => {
  const parsed = parseNpuSmi(SAMPLE);
  assert.equal(parsed.cards.length, 2);
  assert.deepEqual(parsed.cards.map(card => card.card), ['0', '3']);
  assert.equal(parsed.cards[0].name, '910B1');
  assert.equal(parsed.cards[0].health, 'OK');
  assert.equal(parsed.cards[0].aicore, 0);
  assert.equal(parsed.cards[0].hbm_used_mb, 64931);
  assert.equal(parsed.cards[0].hbm_total_mb, 65536);
  assert.equal(parsed.cards[1].aicore, 87);
  assert.equal(parsed.processes.length, 1);
  assert.deepEqual(parsed.processes[0], { npu: '0', chip: '0', pid: '3085849', name: 'VLLMWorker_TP', memory_mb: 61498 });
});

test('有进程且 AICore 低判为占用未计算，AICore 高判为计算中，健康异常优先', () => {
  const parsed = parseNpuSmi(SAMPLE);
  const cards = summarizeCards(parsed.cards, parsed.processes);
  assert.equal(cards[0].state, 'allocated');
  assert.equal(cards[0].processes.length, 1);
  assert.equal(cards[1].state, 'unhealthy');
  assert.equal(classifyCard({ health: 'OK', aicore: 64, chips: [{}] }, []), 'computing');
  assert.equal(classifyCard({ health: 'OK', aicore: 0, chips: [{}] }, []), 'idle');
  assert.equal(classifyCard({ health: 'OK', aicore: 0, chips: [] }, []), 'unknown');
});

test('无法解析的输出不抛异常，交由上层记为采集异常', () => {
  assert.deepEqual(parseNpuSmi('command not found'), { cards: [], processes: [] });
  assert.deepEqual(parseNpuSmi(''), { cards: [], processes: [] });
});

// 现场采集的真实输出（BAAI-103，昇腾 910C，一卡双 die：设备表头按 die 重复，第二行 Health 为 "-"，
// 芯片行第一列是「Chip Phy-ID」，Phy-ID 才是 0-15 的逻辑卡号）。
const DUAL_DIE = `+------------------------------------------------------------------------------------------------+
| npu-smi 25.5.0                   Version: 25.5.0                                               |
+---------------------------+---------------+----------------------------------------------------+
| NPU   Name                | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip  Phy-ID              | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+===========================+===============+====================================================+
| 0     Ascend910           | OK            | 167.4       41                0    / 0             |
| 0     0                   | 0000:9D:00.0  | 0           0    / 0          3175 / 65536         |
+------------------------------------------------------------------------------------------------+
| 0     Ascend910           | -             | -           41                0    / 0             |
| 1     1                   | 0000:9F:00.0  | 0           0    / 0          2896 / 65536         |
+===========================+===============+====================================================+
| 1     Ascend910           | OK            | 163.1       40                0    / 0             |
| 0     2                   | 0000:99:00.0  | 0           0    / 0          3183 / 65536         |
+------------------------------------------------------------------------------------------------+
| 1     Ascend910           | -             | -           41                0    / 0             |
| 1     3                   | 0000:9B:00.0  | 64          0    / 0          2885 / 65536         |
+===========================+===============+====================================================+
| NPU     Chip              | Process id    | Process name       | Process memory(MB)    |
+===========================+===============+====================================================+
| 0       1                 | 4711          | VLLMWorker_TP      | 2048                  |
+===========================+===============+====================================================+
`;

test('一卡双 die 的 910C 按 Phy-ID 拆成逻辑卡，健康值沿用设备表头', () => {
  const parsed = parseNpuSmi(DUAL_DIE);
  assert.deepEqual(parsed.cards.map(card => card.card), ['0', '1', '2', '3']);
  assert.deepEqual(parsed.cards.map(card => card.npu), ['0', '0', '1', '1']);
  assert.deepEqual(parsed.cards.map(card => card.chip), ['0', '1', '0', '1']);
  assert.equal(parsed.cards.every(card => card.health === 'OK'), true);
  assert.deepEqual(parsed.cards.map(card => card.hbm_used_mb), [3175, 2896, 3183, 2885]);
  assert.equal(parsed.cards.every(card => card.hbm_total_mb === 65536), true);
});

test('die 级状态按各自 AICore 判定，进程按 NPU 芯片归属到对应 die', () => {
  const parsed = parseNpuSmi(DUAL_DIE);
  const cards = summarizeCards(parsed.cards, parsed.processes);
  assert.deepEqual(cards.map(card => card.state), ['idle', 'allocated', 'idle', 'computing']);
  assert.equal(cards[1].processes.length, 1);
  assert.equal(cards[1].processes[0].pid, '4711');
  assert.equal(cards[2].processes.length, 0);
});
