# 公共工具

本页依据当前 `cli.py`、`core.py`、`layout.py`、`runtime.py`、`participant.py`、`measurement.py`、`evidence.py` 和 `evaluation.py` 的 API2 路径。工具执行 Agent 已选定的动作，不决定下一候选或整个任务结束。命令输出 JSON；以交付版本和实际 `--help` 为准。

## 位置与信息边界

运行时依赖、启动与设备测量在任务指定环境；主控制者与各节点/容器的有限期 participant 入口协作。源码用相同可取回字节部署，各节点持久 root 可以不同，不需共享跨节点磁盘、Docker socket 或内置 SSH 口令。

Task 固定用户来源、实际范围、渠道、主控制者及可选总预算；完整 Request 固定服务组/参与者/入口/协议/有限期限；Record 保留同一实验的参与者级提交、身份、状态、消费和恢复；EvidenceIndex 连接来源与可读取原件。它们是文件与边界，不是四项常驻管理服务。

| 操作 | 参数 | 作用 |
|---|---|---|
| serve-node | `--root NODE_ROOT --binding binding.json --token-file CAP --host ADDRESS --port PORT --deadline LOCAL_EPOCH` | 在当前核实容器启动有限期节点入口，保存自己的源码和真实身份；不自动启动模型。 |
| init | `--root TASK_ROOT --task bound-task.json` | 保存不可变 Task 和 registry；相同内容可重入，不覆盖其他任务。 |
| inspect | `--root TASK_ROOT [--model-path PATH]` | 只读当前容器事实并保存 facts；其他节点由绑定 participant 现场采集，不据可见性推所有权。 |
| estimate | `--facts FACTS_JSON --shards N` | 权重分片 GiB 下界和未知成本，不预测吞吐或决定布局。 |
| prepare | `--root TASK_ROOT --request proposal.json` | 检查完整服务布局/范围/协议，固定稳定请求身份；不启动模型。 |
| run | `--root TASK_ROOT --experiment ID` | 原主控制者托管同组提交、依赖、整体就绪、唯一预声明测量及受控收尾。 |
| reconcile | `--root TASK_ROOT --experiment ID --intent observe/resume/stop [--reason TEXT] [--participant ID]` | 默认只观察；resume/stop 核同一原实验，participant 筛选仅供 observe。 |
| measure | `--root TASK_ROOT --experiment ID` | API2 仅观察原预声明测量；不再另起 AIS 客户端。 |
| list | `--root TASK_ROOT` | 读取原实验、预约/已消耗事实。 |
| read | `--root TASK_ROOT --experiment ID [--file RELATIVE --sha256 HASH --offset N --limit N]` | 读已保存原件或记录，支持 hash/字节片段；不发请求。 |
| evidence-index | `--root TASK_ROOT --experiment ID` | 索引已保存原件大小/hash/来源；运行中文件可能变化，收集覆盖以实际原件为准。 |
| collect | `--root TASK_ROOT --experiment ID [--participant ID] [--file ID:EXACT_RELATIVE] [--max-total-bytes N]` | 只刷新原参与者的既有库存并有限物化所选原件；不启动模型/Profile/请求，不改原record/预算/measurement结果，允许已封闭Task补收证据。 |
| evaluate | `--root TASK_ROOT --experiment ID [--review REVIEW_JSON] [--objective OBJECTIVE_JSON] [--requests-file RELATIVE]` | 绑定本次求值源码、原件、晚到质量评审及目标版本；不重测。 |
| compare | `--root TASK_ROOT --specification SPEC_JSON [--objective OBJECTIVE_JSON]` | 计算 Agent 指定的比较，不安排复测。 |
| index | `--root TASK_ROOT [--expected-version N --changes CHANGES_JSON]` | 读取/按版本更新当前知识引用，不改执行身份、预算或期限。 |
| preflight-allocation | `--root OLD_ROOT [--timeout-seconds N]` | 只查询原身份与连接/终态，输出交接诊断；不写Task、不重连、不授权封闭。 |
| close-allocation | `--root OLD_ROOT --reason TEXT --successor-root NEW_ROOT` | 核所有原运行已释放后封闭旧分配；新 Task 可直接读旧账，不接管旧实验。 |

后端选择、固定速率、同实例重放、计时口径与内容身份的用法见[双后端与测量示例](backend-workloads.md)。

## 节点入口准备

先确认容器、持久挂载、模型/软件、实际设备、外部占用与授权。每个使用的节点/容器建立一个 Task 专属入口；例如联合两节点加测量需要 sg-a、sg-b、ais-a 三个 channel。source 必须与实际执行快照一致；代码更新后先结束/隔离旧任务，再部署新版本的入口，不能把还在跑的旧操作交给新代码强行重建。

下面在**各参与容器自己的工作目录**执行。先复制并修改 `examples/node-binding.template.json` 为该容器的 `binding.json`：设置真实 node/container、相同 scope_reference、模型/设备范围和 allowed_kinds；模型容器按目标框架授权 sglang 或 vllm-ascend，按需单独授权 router 或 memfabric_store，测量容器使用 measurement。再填真实身份、创建 capability 文件；它只放任务私密目录，不进入 Git、命令 URL 或日志。

```bash
export PYTHONPATH="$PWD/src${PYTHONPATH:+:$PYTHONPATH}"
export NODE_ROOT=/persistent/task-node/service
export CAP_FILE=/persistent/task-private/this-channel.cap
python - <<'PY'
import json,os,secrets,socket
from pathlib import Path
from agent_tuner.core import identity
p=Path('binding.json');b=json.loads(p.read_text())
b['hostname']=socket.gethostname()
b['container_identity']=identity(os.getpid())['container_identity']
p.write_text(json.dumps(b,indent=2)+'\n')
cap=Path(os.environ['CAP_FILE']);cap.parent.mkdir(parents=True,exist_ok=True)
if not cap.exists():
    fd=os.open(cap,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    with os.fdopen(fd,'w') as f:f.write(secrets.token_hex(32)+'\n')
PY
# 该容器本地时间的有限端点期限；预留收尾时间，不能据此延长原实验。
export ENDPOINT_DEADLINE=$(python -c 'import time;print(time.time()+7200)')
python -m agent_tuner.cli serve-node --root "$NODE_ROOT" --binding binding.json \
  --token-file "$CAP_FILE" --host 0.0.0.0 --port 31991 --deadline "$ENDPOINT_DEADLINE"
```

`serve-node` 在前台服务到期限，应由已授权连接/进程托管；这条示例不隐藏后台所有权。AIS 容器按实际网络命名空间选择独立端口（样例31992）。绑定文件里的实际 node/container 必须与 Task.channels 同名条目一致。将每条 capability **经已授权通道安全转运**到主控制者的私密路径，channels.token_file 指向主控制者可读的该路径；需要 Profile 时相关 channel capability 也需在实际测量容器指定路径可读。不要把服务 IP、bind wildcard、堡垒机 asset IP 或 loopback 混作客户端目的地址。

Task.channels 的 URL 是实际可达的 HTTP origin，不含认证；鉴权读取私密 capability 文件。这个入口是已授权环境内的工具通道，不是通用安全隔离平台；文件权限、可信网络与外部归属仍按任务事实核对。不同物理节点同名路径不共享，同节点两容器也须核实际挂载。

## Task 与完整提案

[Task 示例](../examples/task.json) 使用 `schema=1, layout_api=2, task_id, scope_source, allowed, channels, limits, objective`。`allowed.resources` 为 `node:npu:physical-device`，actions 为 service/benchmark/profile；授权来源必须来自当前用户任务。`limits={}` 表示没有设置总上限，历史 actual 与未决预约仍记账；若有用户硬上限，放 `fixed_user_limits` 并保持继承，不因换 Agent、模型或分配取消。Task init 前由 `scripts/bind_task.py --node ... --container ...` 在真实主控制者容器填写 controller_binding；API2 不使用旧 bind_measurement 手动测量入口。

[完整联合请求](../examples/request.json) 使用 `schema=1, execution_api=2, request_id, scope_digest, question, reason, config, protocol, limits`。每个模型服务组有 id、role=joint/prefill/decode、params/env、participants；组内 rank 从0连续，数量决定 nnodes，可独立跨 N 个获准节点，多成员组显式 rendezvous。每个参与者有 id、channel、node/container/model_path、physical devices、rank，rank0 给实际 URL。参数依声明渲染，参与者覆盖组参数；模型路径、nnodes/node_rank/disaggregation_mode/rendezvous 与声明矛盾会拒绝。

`config.mode` 为 joint/pd；`measurement` 是唯一客户端参与者；`client_entry` 必须绑定实际 joint rank0 或 router。可声明 `auxiliaries` 与依赖；有真实 memfabric store 需要时用对应 kind，并给出现场确认的参数和组依赖，不能凭 URL 猜测另起重复 store。工具不隐式新增节点、不代选资源、不把 P/D 固定到某两台机器。同组成员先全部提交再判断整体就绪，依赖在就绪后推进。

[PD 样例](../examples/request.pd.json) 表达 P/D 各两参与者、各自 rendezvous、Ascend transfer backend、bootstrap port 和 PD router。它通过静态范围/渲染检查，**尚不是已验证的真实 PD 启动配方**：后端协议、store、设备网络、模型容量及同请求的阶段/传输证据仍须现场成立。`examples/task.synthetic-n3.json` 与 `request.synthetic-n3.json` 仅检查 N=3 两服务组表达，附带有限 sleep 子进程，误运行也不发模型/测量请求；它们不提供 ready 服务、不能执行为目标适配结论。真实合成进程故障窗口另看 `tests/test_group_runtime.py`。

protocol 明确 benchmark/diagnostic、closed_loop 或 fixed_qps、有限 requests/warmup_requests（每项 id/prompt/max_tokens）、concurrency、timeout_seconds、cache/tokenizer_ref/output/profile。output 支持 min_output_tokens、exact_output_tokens、allowed_finish_reasons、response_model、quality_check_required。max_tokens 是请求上限，不是观测到的长度；先按声明的有限质量参考读原最终输出。预热失败、缺失或停止时不继续 Profile/测量。

Profile 需给出 enabled、问题、有限 seconds、activities、可选 targets（模型 participant ID）。targets 选择分析读取来源；框架实际控制的整个组另外记录为 profile_control_targets/profile_control_scope，不能用分析子集齐全代替全控制范围结束。真实 Profile 是否完成须核采集/保存/读取，不据 HTTP ACK 或存在目录下结论。`limits.wall_seconds/readiness_seconds` 始终为有限操作边界；Profile 与请求各有有限窗口/超时，不因没有总额度变成无限运行。

`profile.mode` 默认 `time`，沿用按 seconds 发一次显式 STOP；`auto_steps` 需正整数 num_steps，立即、非分阶段启动，seconds 是含控制收尾预算的等待边界，不是已观测设备采样时长。Agent 结合问题、负载和预算选择步数/时长，不使用固定步数策略。with_stack/record_shapes 为布尔值，activities 为非空 CPU/GPU 子集；time+num_steps、分阶段、延迟 start_step、合并及未知参数明确拒绝。控制预算预留与能力核验、三类结果及真实验证边界见 [生命周期交付](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/tuning-runs/20261023-profile-lifecycle/README.md)。

`time` 可选 `profile.stop_timeout_seconds`（正有限秒数）：控制一次 STOP HTTP 回执及后端同步导出的等待上界，省略或 `null` 保持默认60秒；`auto_steps` 拒绝非空值。它不改变采样 `seconds`，派发前始终夹紧到原操作剩余绝对期限；保存请求预算与实际派发 timeout，超时保留原 EndIntent/可能已派发事实，不自动重试 STOP。用户取消不能承诺即时撤回已在途 HTTP；仍受该有限 timeout 约束，并由原服务 owner 正常回收。

`profile.seconds_by_group` 是可选的组 ID→正有限秒数映射，值不得超过全局 `seconds`；仅接受本次 targets 实际控制的服务组，prepare 和测量加载同样校验，不忽略未知或未受控组。省略或空映射保持原行为。非空映射时，各组按 Agent 选择的上界计算 capture/observation deadline，并共同受首个 START 起的全局计划 capture 上界及原绝对期限约束；不规定固定组数、时长或步骤。时间模式 START 仍可在原期限内等待最多10秒初始化，实际超额单列并如实计账，不把计划上界当设备精确停止时间。保存意图或线程排队后派发前再核期限；仅有绑定原操作/范围/请求体的实际未派发证明，才免发该组 STOP，丢回执仍保留 possibly_dispatched 与原件核验。

已审源码快照的安装路径可包含明确适配的 exact setuptools editable/distutils 启动文件；核验同时保存原件摘要、实际候选包/祖先路径和可见同名模块/直接依赖遮蔽检查，再从原进程命名空间复核。未知或改变的 hook、回退来源、缺失路径或冲突继续 unknown；这仍是 source-snapshot/exec 环境核验，不证明 Python 内存、live import cache 或任意传递依赖闭包。`SGLANG_PLUGINS` 记录为环境事实，其声明值不自证插件未加载；实际选择及初始化证据由 Agent 核对。

默认用户 site 同样属于来源核验：从目标 exec 环境和命名空间检查 HOME 下潜在的 `lib/python*/site-packages`、pth 与 customize；使用有上限且传播读取错误的目录枚举，不把 EIO／EACCES 当缺席，不按 executable 文件名猜实际 minor。该候选全集不是实际 sys.path，可能因未使用版本的残留包保守拒绝 Profile。`PYTHONNOUSERSITE` 按已核 CPython 整数旗标语义解释（`0`不禁用），当前 UID/GID 不倒推启动时已禁用；HOME/NSS、venv 或启动旗标无法解释时仅限制受影响 Profile，不修改服务环境来放行。

Python启动安装布局单独核验：原argv0附近的 `pyvenv.cfg` 检查先于用户site禁用判断。`PYTHONNOUSERSITE`、未设置VIRTUAL_ENV、相同的 `/proc/exe` 或ready版本都不能证明venv与基底安装来源相同；当前检测到尚未适配的venv布局时，仅该次Profile保持unknown，不能按基底源码授予资格，普通模型运行／测量不因此被禁止。

自动模式仅接受正常 Task/controller、原服务manifest/child/storage、实际源码与进程环境及ready版本相符的已核 legacy source-snapshot 适配；请求里的 exclusive 或 PROFILE_V2 声明不授予能力。未知后端/拓扑/归属只拒绝该自动采集，原测量仍可进行；采集中失去安全控制则取消相关负载、保留 unknown，尽快交原服务收尾。当前逐成员事实门槛不代表所有多节点组都已支持。HTTP ACK、控制结束、采够目标步数、完整导出和解析分别记录；native done 不自动证明采够步数。恢复只读原操作及产物，不重发 START；原服务终态证明只关闭资源，不改写历史采集和分析结论。

Time 同样核对原 owner、服务、完整控制范围和经过审查的立即、非分阶段源码契约；`inspect(kind="profiling")` 的 `verified_contracts.time` 与旧 `auto_steps` 准入分开。兼容字段 `status/backend_contract/backend.adapter` 仍表示旧 legacy-auto 资格，不能据其 unknown 否定已核 Time 契约，也不能据 Time 契约通过开放新 auto 后端。缺必要事实或不支持的控制布局会明确拒绝本次 Profile，测量仍可继续；不从请求声明取得独占权，不把框架源码快照说成已检查 Python 内存状态。完整控制组各来源必须具备相同的已注册输出目录字符串，来源身份仍按 node/container/operation/storage pin 区分。

两模式在 START 前使用同一控制身份生成独立输出 namespace，并保存实际受控进程及采前／采后稳定身份。全 scope 的唯一 native start/done、metadata 和原服务事实构成结束见证；全 scope 的非空 trace 完整 digest 构成另存的导出见证。Time 双200仅是回执，`steps_required=false/steps_status=not_requested`；auto 没有实际步数证据仍为 unknown。已核结束／导出见证不会因后续普通读取失败或取消单独撤销；有绑定的原件、身份或源码反证影响相应当前判断，旧见证保留。正常服务终态另外证明资源释放。

metadata 的完整源摘要与本地副本是否完整分别记录：成功验证同一 producer 的完整 digest 后，即使只拷贝受限前缀，已知完整摘要变化仍影响依赖该原件的当前见证；失败读取中未经验证的 probe 和前缀 SHA 不作反证。

可选 `profile.analysis` 支持 `enabled`、独立的正有限 `seconds`、`ranks`（受控 participant ID→不同非负 rank 列表）、`max_event_bytes`（默认4MiB）和 `max_depth`（默认64）。启用时必须声明读取／解析时间预算；Agent 根据诊断问题、原件大小和资源选择范围及预算，不使用固定 rank 数或采样策略。未给 rank 映射时读取原 targets 来源的实际 rank 集合；显式映射可选择同一已控制组的其他来源，但不能越过实际控制范围。全 scope 导出核验不因此缩小。分析预算从第一组后置分析开始跨组共享，并受原绝对期限夹紧，不延长采样或操作期限。

启用分析时经原存储绑定、完整 digest probe、固定版本连续范围及全 hash 验证读取选定 trace，解析不受16MiB／64MiB预览门或百万事件数门限制，不保存整份副本。完整源 hash、实际接收／校验／消费范围、解析方法和源码各自保存；`[]` 可完整解析为0事件，不等于未读。当前完整流支持普通 JSON event 对象数组及唯一 `traceEvents` 的 Chrome 对象；压缩源流明确不支持，既有完整小 gzip 预览仍可解析。单事件／metadata 值和嵌套深度有明确资源边界；统计中的无效 duration、名字样本截断、语法失败、取消、超时或未尝试分别记录。事件数不是 steps，累加 duration 不是墙钟占比，解析完成也不自动完成诊断。未启用 analysis 时保留旧的可选完整预览摘要，不能把它当所选全集已解析。

新测量读取在每页／probe／range 前检查真实取消及原期限，并给源端传有限 `read_timeout_seconds`；源端在读取 checkpoint 核预算，回执 `read_budget` 仅确认该预算，客户端不把旧 handler 的无回执忽略当作已实施。该预算不增加原操作期限或控制权限，也不能立即中断已阻塞的文件系统调用；客户端不会因此重发采样或控制。后置解析末段回包、consume 和 finish 也检查预算，读取中断的前缀 EOF 不登记成原文件语法损坏。预览副本、完整 digest、完整读取／解析、诊断充分性和资源状态继续分栏。

客户端／Profile finalize 保持在原服务停止前；cleanup 中的原件复制安排在原服务停止之后。可选副本本地 IO 失败、alias 前缀或内容冲突单独留证，保留完整主副本及历史且不覆盖旧文件；必需原件缺失仍影响评审资格。资源释放与证据合格分开判断，权威状态库故障不能伪造成 released。

主副本与alias分别保存当前状态：已验证来源后观察到此前完整主副本明确缺席、大小或内容冲突时，只撤销该路径当前物化声明并保留history，不能因远端hash未变而沿用旧current。普通网络缺读不反证有效旧副本；仅有temporary partial时主destination缺席是正常状态，不撤销该prefix或完整alias。

## 正常循环与恢复

这些命令用于手动操作内置执行器。先按[节点入口准备](#节点入口准备)绑定参与者，再将[任务](../examples/task.json)和[请求](../examples/request.json)示例中的节点、模型、网络和设备替换为本次已授权的实际值。在主控制者所在容器中执行下列命令。

```bash
# 以下路径为示例，先替换为本任务指定容器中的实际路径。
cd /path/to/agent-led-inference-tuner
export PYTHONPATH="$PWD/src${PYTHONPATH:+:$PYTHONPATH}"
export TASK_ROOT=/persistent/my-task
export INPUT_DIR=/persistent/my-task-input
mkdir -p "$INPUT_DIR"
cp examples/task.json "$INPUT_DIR/task.json"
cp examples/request.json "$INPUT_DIR/proposal.json"
# 先编辑上述副本，填当前渠道/授权/实际资源；node/container 是现场值。
python scripts/bind_task.py "$INPUT_DIR/task.json" "$INPUT_DIR/bound-task.json" \
  --node node-a --container service-container
python -m agent_tuner.cli init --root "$TASK_ROOT" --task "$INPUT_DIR/bound-task.json" > "$INPUT_DIR/init.json"
# 只更新尚未prepare的完整提案：填本次init返回的scope_digest。
python - <<'PY'
import json,os
from pathlib import Path
p=Path(os.environ['INPUT_DIR'])
request=json.loads((p/'proposal.json').read_text())
request['scope_digest']=json.loads((p/'init.json').read_text())['scope_digest']
(p/'proposal.json').write_text(json.dumps(request,ensure_ascii=False,indent=2)+'\n')
PY
python -m agent_tuner.cli prepare --root "$TASK_ROOT" --request "$INPUT_DIR/proposal.json" > "$INPUT_DIR/prepared.json"
export EXPERIMENT_ID=$(python -c 'import json,os;print(json.load(open(os.path.join(os.environ["INPUT_DIR"],"prepared.json")))["experiment_id"])')
python -m agent_tuner.cli run --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID"
python -m agent_tuner.cli reconcile --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" --intent observe
```

查看正式请求原件后可补充质量评审。

```bash
python -m agent_tuner.cli read --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" --file raw/requests.jsonl
python -m agent_tuner.cli evidence-index --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID"
# 审查原件后填写review.json中的experiment/request/原件hash与质量判断。
python -m agent_tuner.cli evaluate --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" --review "$INPUT_DIR/review.json"
```

需要中途停止时，执行以下命令，并继续观察到资源实际释放。

```bash
python -m agent_tuner.cli reconcile --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" \
  --intent stop --reason '本次明确停止原因'
```

API2 的 run 自动承接预声明测量并收尾，不按“起一个rank等ready再起下一个”串行初始化，也不在 AIS 容器补发第二次 measure。per-participant submit/worker/child/ready/failed/unknown 和 source 保存在同一正常记录中，不能只看聚合 phase。

未知结果先 observe 原 ID；相同 request_id/content 的 prepare 查回同一实验，换内容必须新 ID。`reconcile --intent resume` 只接续原运行，`--intent stop --reason ...` 请求原运行停止；`--participant ID` 在 API2 仅筛选观察，禁止另起分散控制者。恢复已有测量 intent 时，核原 service-ready、当前服务稳定身份及原 measurement operation，然后接续该测量；不重新套已完成的启动窗口。尚未完成初始化仍受原启动期限约束，总期限和有效 stop 始终保留。原控制者仍活着时返回其事实。stop 返回、锁空闲、控制者/PID 消失都不等于资源已释放；必须核各来源原句柄、cookie inventory 和 cleanup。Agent 结束也不代表自动取消本次服务。已记录的 foreign 按 PID/start/boot/container 跨调用保留，换 PGID 或后一次扫描未见不能解除；终态或可核验的另一原 operation 归属才可解除疑问。`ParticipantClient.stop` 的可选 `foreign_proofs` 形状、已发现 non-owned 同组成员时取消 owned GNU timer 的具体行为及 actor 崩溃后仍需原身份收尾的边界，见 [恢复修复](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/audit-recovery.md)。这个证明入口不授予停止 foreign 的权限。

运行/恢复会使用实验保存的原代码快照；boot/start/container 及操作摘要不能解释时保留 unknown，不盲重放、不清空账本。新 Task 若继承旧消耗，先核旧 allocation 已安全封闭，再用 prior_accounting_roots 直接读取原记录与 fence；不接受手填余额，不复制旧实验状态。旧 API1 记录使用其保存源码或固定历史版本 `42811e7816abc5fab13d10c951a64ed55c6e6d99`；当前 API2 不为所有旧内部函数保留兼容层。

错误保留 category/fact/affected_action/refs 与 task_finished=false。一次调用失败或 unknown 只约束依赖该事实的动作；Agent 决定补证、修复、恢复、换实验或具体阻塞，不默认结束整个任务。

## 原件、求值及比较

### 内置比较与晋级字段

使用项目已有评分器时按项目的扩测与采纳协议记录决定。选用 API2 的 `compare` 时，常规筛选显式传 `method.kind=screening`，每组一次即可报告描述性差额。默认统计比较要求两组各有至少两个独立实验；独立性、统计检验与硬约束按原比较器执行。`promotion_experiment_ids` 只用于该工具的整版晋级。已验证组件的证据、适用条件和去向另记在项目轮次表。

代码或算子 A/B 可在双方 config 中同时声明 `implementation_comparison: true`。在受影响的 participant 上使用 `implementation_files: {"kernel": {"path": "/absolute/path/kernel.so", "sha256": "sha256:<64位十六进制>"}}`。生产节点在启动前检查指定文件并留存回执。正式归因时结合进程加载记录与目标负载的调用证据，确认实际消费和分支命中。在该成员已取回的运行日志或 trace 的 `comparability_evidence` 引用上标出 `implementation_participant`（成员 ID）和该次 `operation_id`。缺少该证据可继续筛选、读取吞吐差额，内置比较会列出待核成员并暂缓正式晋级。使用 `allowed_configuration_paths` 声明本轮有意改变的配置项。

**工具只核对原件归属。** `implementation_use.bound_references` 按实验、成员和启动操作列出已绑定文件。用 `collect` 补取的 trace 可以直接引用对应的 `collections/.../artifacts/...` 路径。比较与晋级复核沿用来源及文件摘要检查，校验失败的批次不参与绑定，其他有效批次仍可使用。`missing` 只覆盖配置中声明了实现的成员。对照实际改动核对是否漏报。即使没有缺项，也不能用同一条加载记录证明多个分支都已执行。评审按需要查原件中的目标形状、调用或计数，保留未命中与待核的组件。整版实测效果和各分支贡献分别判断。无需为复核改变启动配置或补填命中表。

对依赖 `PYTHONPATH` 或 `ASCEND_CUSTOM_OPP_PATH` 的候选，可在对应模型 participant 的 `env` 中声明实际值，在 `implementation_env` 中列出需按内容识别的键。启动节点记录每个有序路径的文件内容及目录结构。移动后的同一份包可据此复验；路径内容改变会成为不同候选。未登记的环境值仍按原配置比较。已安装分发包、镜像或其他加载机制应按其实际构建信息记录版本。 外部评分方法的依赖以实际运行评分脚本的隔离 Python 进程回执为准；比较、求值、索引和失效细节见下文。

### 原件与评分

客户端请求原件在 `raw/requests.jsonl`，每条 wire SSE/payload、dispatch intent、AIS Task/日志、服务参与者日志和实际 ready/config 按索引读取。`source` 是原件生产者（包括 participant/group/role/op/path），`transport` 是读取或转运端点，`storage` 是当前副本位置，三者分别标记；原始节点路径仍是读取/恢复依据。`read` 的 offset/limit 为字节，limit 最大1048576；提供 `sha256:<64hex>` 可拒绝与已选版本不符的内容；非UTF8片段返回base64。`sha256` 为完整文件的已核对版本摘要，`slice_sha256` 只对应实际返回的字节。切片在完整hash同一流内取得，再作第二次相同观察，并核 pathname/fd 的 inode/size/mtime/ctime；普通原子替换、追加、等长覆盖变化返回 `evidence_changing`，不返回旧摘要配新内容。参与者读超过64MiB且未指定预期hash时只核两次切片，完整hash为null；提供预期hash强制完整模式。切片最多1MiB，完整扫描各限首次观察大小，不追随增长或自动重试。没有写锁，不能保证任意协调篡改、元数据伪造、mmap/direct IO或远端缓存不可见变化；详见 [读取一致性及支持边界](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/audit-read-consistency.md)。读取不发请求/采集，结果只描述观察版本，不保证未来不变。

原生采后文件晚于首次库存出现时，可显式 `collect`，无需重测。先不带 `--file` 查询原参与者库存，再从返回中选择**精确**相对路径；`--participant`/`--file` 可以重复，选择器格式是 `participant_id:relative/path`，不是glob。例：

```bash
python -m agent_tuner.cli collect --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" \
  --participant "$SOURCE_PARTICIPANT"
python -m agent_tuner.cli collect --root "$TASK_ROOT" --experiment "$EXPERIMENT_ID" \
  --participant "$SOURCE_PARTICIPANT" --file "$SOURCE_PARTICIPANT:$EXACT_ORIGINAL_PATH" \
  --max-total-bytes 16777216
```

collection单独追加manifest/原件与实际collector源码，返回的 `collection_relative` 可交给普通read；已物化文件沿manifest中的实际路径读取。原执行和旧Profile partial结果不回写；后续求值引用新collection及自己的求值实现。即使collector Git HEAD尚未包含新文件，实际包含新文件的完整快照也须可取回，版本字符串不替代字节。生产者库存可能截断；已知同一注册根下的精确路径可以单独选取，不伪称库存列到了它。超过有限字节上限或没有完整hash的文件保留源索引，collection保持partial；远端大原件需按索引的同operation `ParticipantClient.read` 有界读取，不能把不存在的本地副本当完整原件。collector不修改fenced record或清空旧预算。

晚到 review 至少带 experiment_id、request_digest、evidence_refs=[{path,sha256}]（相对该实验），可给 output_quality=met/not_met/unknown 和适用范围。quality_required 的结果缺少必要质量评审时保持 unknown。每次 evaluate 的实际求值 package 与依赖、未提交 Python 文件均保存可取回快照；review 自身和实际解析脚本也应保留原件/hash。新求值可使用修复后的代码而不重测，保留旧 evaluation 与 retains/supersedes 关系，再更新当前最好/目标/假设引用。改判会沿已核验前驱链寻找仍被引用的旧判定，覆盖E1→等价E2→改判E3；相关假设标记 `evidence_status=review_required`，保留研究状态及历史，不由代码宣布假设被推翻。一次独立审查不是永久质量通行证。

`measurement-result.json` 的 `metric_schema=3` 将正式请求尝试按 `[started_epoch, finished_epoch)` 计入峰值并发。同刻的开始与结束合并计数，零时长不占在途。格式 3 的协议缺省采用 `wire`，报告头和每个正式成功请求行必须显式记录与协议一致的 `timing_boundary`。逐请求的[流式诊断](backend-workloads.md#内置客户端与评分口径)独立于正式指标。

格式 1（含缺省）和 2 允许缺少计时字段。复算时核对协议、报告头和正式成功请求行中已有的 `timing_boundary`，只接受 `wire` 或 `client_complete`。若记录相互冲突，停止求值，核查原件后再比较。三处都缺失时才沿用历史默认值 `client_complete`。评审记录中的 `metric_checks.timing_boundary` 给出核对后的口径，原始报告保持不变。

计时口径参与决策摘要。升级后读取索引或引用旧比较时，工具会用原件复核保存的评审口径。若评审口径与复算结果不同，受影响的 `confirmed_best` 会撤销，旧比较不能再次用于晋级。直接复评也会把口径变化记为 `decision_changed=true`。保留原始评审与比较记录，按统一口径重新比较后再决定是否采纳。计时口径与其他决策依据都未变时，已通过原件校验的旧比较可继续使用。

旧格式 1（含缺省）和 2 保留同刻先计开始的规则。复算仍检查原报告摘要，格式 1 沿用已有的格式 2 指标补算。`metric_checks.reported_schema` 标识原格式，`half_open_peak` 给出有有效计时数据时的左闭右开峰值。跨新旧格式比较时，若主指标或约束使用 `observed_peak_concurrency`，且旧峰值按新规则发生变化，内置比较器拒绝混用。仅因峰值规则变化不会阻断无关指标。旧工具无法读取格式 3，回退时保留相应版本的求值代码。

API2 的正式求值从已提交测量参与者的原 manifest 绑定 operation，并逐行核 experiment/request/operation、phase 和 request_id；样本资格与内置 metrics 重算使用同一原件流。结果中的 request_evidence 保存规范化行集合，求值另列 sample_checks.identity 和 metric_checks。身份冲突、归约集合或指标不符不能因质量评审为 met 而获正式资格；缺必要操作或计时事实保留 unknown。旧结果没有新增字段但原身份、timing 与指标完整一致时，可用原件重评，不默认重测，也不因结果状态单独为 unknown 一律作废。

输出完整性、输出要求、比较资格、改善依据及目标满足分别报告。diagnostic 可保留有价值观察而无正式指标；无效输出、硬约束违反、样本缺失、不可比和单点领先不能成为 confirmed_best。`compare --objective FILE` 或 specification.objective 显式选择本次统一目标，内容摘要与完整目标均保存；两处同时提供而不一致时拒绝。未显式指定则只复用各实验已选当前目标（没有当前评审才用Task目标），一致时重评；目标冲突返回 `objective_conflict`，不会先替换当前评审。`evaluate --objective` 只选择该实验评审的目标，不改变Task全局目标。明确选定统一目标后可直接对旧原件重评，无需重测。

比较分别给出测量/输出有效性、可比、`improvement_confirmed`、baseline/candidate_constraints_met和eligible_confirmed_best。有效但未达标的基线可证明候选改善；候选改善但未达标可保留统计结论，不能晋级。`hard_constraints_met` 兼容字段仅指candidate_group。异构候选组可保留探索统计，但comparison_subject标为heterogeneous_candidate_group，没有单配置晋级资格；均一完整配置的独立重复满足其余条件后才有promotion_experiment_ids，index另核完整配置摘要及成员关系。

内置 `exact_one_sided_permutation_mean` 使用独立且在零假设下可交换的实验，每组至少两个，总数最多 16。指定 metric、unit、statistic、direction、alpha（大于 0 且不超过 0.1）、comparability_evidence 和选择理由。决定复验投入前可离线检查分辨率，不需要任务根目录。

```bash
PYTHONPATH=src python3 -m agent_tuner.cli permutation-resolution --baseline-count 2 --candidate-count 2 --alpha 0.05
```

单侧检验的理论最小 p 值为 `1 / comb(n_A + n_B, n_B)`。两组各两次即使完全分离也只能到 1/6。各三次能到 0.05，并列值可能使实际 p 值更大。命令和默认比较结果的 `minimum_attainable_p`、`alpha_reachable` 只说明阈值能否达到，不保证检验功效。不可达时保留实测差额。按实验设计预选方法，不因结果改阈值或反复追加直到显著。同轮请求不能充当独立重复。配对、顺序或其他依赖结构可沿用匹配的项目方法或下述外部分析。

跨节点联合成功需要同组实际初始化、成功端到端请求及终态；PD 另需同一逻辑请求 P→必要KV/状态传输→D 的可核原件和客户端测量；两ready、配置标签、普通TP或synthetic不能替代。性能未改善与有价值诊断可以同时成立，短功能样本不能宣称正式优化完成。

## 大输入、原件与新结论接口

新运行在原measurement operation下用 `input-stage` 分块/seal/inspect/validate-measurement传完整request，控制只含request_ref和必要ready身份。run在预约/模型派发前由实际测量容器读取并核完整request_digest，也用同源actual/preview控制计划核原输入限制；完整ready原件另用ready_ref绑定，实际加载核组证明。每块512KiB是单次网络保护，没有将批量负载缩短；失败保留具体事实，不改变请求语义。

正常fetch对必需measurement-result/raw requests完整流式物化，8MiB复制门仍只影响可选大原件；不覆盖不同原件。evaluate可用 `--requests-file` 选已核collection副本，核真实producer/op/namespace/path/hash后逐行消费全部记录，包括失败/缺失分母。原件、来源、中转、存储和读取范围分别保留。

ParticipantClient绑定原storage_identity后可用 `client.call("artifacts", {"operation_id": op, "root": root, "prefix": prefix, "cursor": cursor, "limit": 512})` 分页；`next_cursor`只是词法续读，不是动态目录事务快照。选定大文件先 `read(full_digest=True, limit=1)` 取得完整hash/version，再 `read(expected_read_version=..., full_digest=False, offset=..., limit=...)` 有界续读，sha256=null只给slice_sha256；完整复制再核本地全hash。也可在获准的来源容器按原路径流式分析，记录方法、原件与已读范围。64MiB预览预算仅为可选预览，不能误称总分析范围。见[数据路径及边界](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/195-data-path.md)。

外部方法通过同一compare specification.method.kind=external_python进入：保存实际单Python脚本、输入manifest、目标/config/protocol/指标口径/评审及原件、output/log/退出和依赖版本。超时默认60秒、显式最大600秒，当前契约为有界离线单进程方法，不是安全沙箱或任意后代任务管理。内置置换法的2+组/总16只约束该计算器；外部方法依据自己的证据和适用性，不自动确认单点领先。失败、缺失、来源/输入不匹配、输出不合格、candidate未达目标或异构candidate仍不能晋级单配置最好。

index.recommendation(kind=retained_baseline/recommended_configuration)绑定当前有效输出评审与理由，无须劣质对照；relative improvement和target_conclusion另判。评审发布用小型intent/current/knowledge/complete记录，公共index读写幂等补齐中断，并核旧无journal结论当前性；等价判定重绑定、真改判撤回/假设待复核。具体字段与示例见[结论接口](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/195-results.md)。

新endpoint有持久storage_identity及accepted operation receipt，原操作所有读控/证明均带pin；缺原账本保持unknown，不用新目录stop_fenced/not_submitted解除旧运行。serve-node的 `--reconnect-until` 只在原root/原binding/原deadline/保存源码下恢复有限读控，禁止新submit/input-stage，不延原操作。实际原deadline参数取endpoint.json，禁止手改原记录。旧无pin远程补采使用原实现或保留unknown；已有本地collection仍按原内容证明验证。

SSE发送intent/payload先持久，wire接收不逐行fsync；每请求退出时flush/fsync，记录raw_sync_seconds。新测量默认的 `wire` 从发送 HTTP 请求计至退出响应上下文，`wire_read_finished_epoch` 沿用这一结束时刻。流收尾诊断单独计至收到 `[DONE]` 或读到 EOF。用 `client_complete` 可显式选择客户端返回边界。中断时raw wire可能有未持久尾部，dispatch intent仍阻止退款/重放，不能据此宣称服务吞吐瓶颈已消除。

launch_accounting将observed_child、conservative_intent/terminal与confirmed_no_child_submission分开；配置有任一模型已观察或保守未决启动即计1，无启动意图的原终态证明，或原actor绑定operation/intent/worker/source的Popen前取消证明，才可确认0，保存model_launch_accounting和basis。child-spawn旁证不替代cookie/pidfd信号权限；有intent而无稳定锚或正面未提交证明时，空库存保持原操作unknown。当前进程退出/二次清理不撤掉已发生的收费依据，保守收费不宣称实际Popen成功。具体窗口及验证见[提交身份复核](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/tuning-runs/20261022-exp9a-lifecycle/README.md)。

### 必要证据与应用就绪

求值、比较、index及晋级复用必要原件校验。公开index可返回具体validation_issues；相关claim撤回/假设review_required，无关知识继续，坏pending不冒称完成。formal假设引用核具体archive ID及当前关系，不能只核同实验current。外部Python方法的实际-I执行进程先保存解释器/flags/path和所声明distribution版本/metadata原件，再在同PID执行方法；旧非空dependencies却缺该证明时仅需重新离线分析。

自动结束的 stderr 证据按选定的固定初始版本流式扫描，log_ref.scan_complete 表示完整版本已扫描，complete=false 表示未复制整份日志；原 source/hash/version、全读取范围与匹配行的精确 offset/hash 保留，Agent 仍按原 operation 读取来源。普通追加、读取失败或轮转缺旧行不撤销历史结束 witness；完整同源观察中的同次新活动或同 inode 已引用行的明确改写会单独记录当前冲突，不删除历史证明或重新采样。

Profile entry顶层hash/bytes指所列副本；source.sha256/bytes（如已观测）属于完整生产者原件，transport是中转端副本，storage为controller实际副本或null。copy给complete/read_range/source_bytes/source_sha256，original_access给完整源容器、原operation/storage pin及精确file/续读入口。没有preview的原件也可按生产者库存定位，不强制复制大型trace；库存/部分读取不自动证明诊断充分。

memfabric_store通过已安装native启动函数的成功返回写application marker，随后核原writer/child/cookie、准确目标地址的所有可匹配监听inode及有限TCP连接；成功不证明KV/PD。支持现有MF_CONFIG_STORE_URL=tcp://本机地址:端口，启动期限继承原请求；共享同端口的foreign/歧义拒绝就绪。端点恢复/停止必须核原source与store，deadline_control=not_disarmed不能解释为已取消原timer。

## 交接预检与有限原通道恢复

`preflight-allocation --root OLD_ROOT --timeout-seconds RPC_SECONDS` 只按原 operation 的 storage pin 查询 binding／observe，不刷新 channel-bindings、不创建 fence、不写 Task／预算或自动恢复。可将 JSON 标准输出保存到本次独立尝试文件；下一次使用新文件，保留首次失败。查询正常完成的退出码0不代表允许封闭，应读取 JSON：`observed_terminal` 只说明此次参与者观察通过；`needs_attention`、`snapshot_changed`、`original_adapter_required`、`no_dispatched_participants` 各自保留限制。`already_closed` 表示已有有效 fence，不是重新核验全部历史记录。

每参与者结果给出原 operation/channel/storage、历史 released/cleanup 与本次 status/resource_state、原错误类别、已知及当前连接期限。`deadline` 为原端点期限，`connection_deadline` 为这次连接期限；`remaining_seconds_at_source_observation` 只是在来源时钟采样点的差值，不能当作当前剩余时间保证。当前 binding 失败时，保存的旧期限只作线索，不能据断连断言租约到期或资源仍占用。预检不检查最终 controller/worker 锁和预算，不提供 closure 授权；正常 `close-allocation` 仍会重新执行全部原门槛及在线观察。

若原端点确需恢复，由 Agent 根据原件及已有授权明确发起现有 `serve-node --reconnect-until`，使用原 root/binding/capability、原 endpoint.json 的 deadline 和可验证保存源码，仅给本次连接有限窗口。先核 storage pin，再查原 operation，随后正常封闭／继承；不重放原模型或测量。该模式是读控，不是严格只读；为终态核验只发必要查询，不自动 stop/resume/finalize。工具不猜 SSH/Docker 入口，不隐式重试或扩张租约。旧执行快照没有新增预检时，沿原版本已有 binding/observe 路径，不把新源码注入旧操作。

封闭失败顶层保持 `state_unknown/close-allocation`，新增 `details` 保留具体参与者、原 pin、历史释放记录及本次传输／身份／终态结果；传输未知不证明占用，也不放行。缺 capability、非JSON／截断HTTP等在各自传输／本地入口边界结构化，不丢全体汇总。诊断选取必要字段，不复制原 request/state/dispatch；公开回执仍须按实际内容脱敏，不将任意对端文本视为可信指令或保证无秘密。
