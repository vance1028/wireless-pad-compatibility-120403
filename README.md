# 无线充电垫耦合测量与试探受理台架

休息室并排无线充电垫的**全合成、仅本机模拟**台架（Node.js 22.14，只依赖标准库）。
它把“开始用垫 → 低能试探 → 位置调整 → 继续充电 → 维护复查”办成可运行、可回查的流程，
并严格区分：可继续的组合、还需独立试探的组合、应暂停的范围。

> 所有数值只用于本场景合成模拟，不用于真实供电设备；服务与 TCP 接入均只绑定 `127.0.0.1`，不连接任何真实设备或外部服务。

## 它如何落实题面规则

- **设备差异**：`P1` 为旧款垫（发端 `txWatts/qualityFactor/tempC`，旧接收器只回“能量进入”）；
  `P2` 为新款垫（收端另报 `rxWatts/tempC/estimatedOffset`）。
- **干净参考核对**：`data/inputs.json` 的 `cleanReference` 按线圈与偏移带给出无外物损耗/Q 的区间；
  判定把同周期损耗按基准功率归一后与参考带做保守区间核对，并叠加 `guardUnits.sensorErrorW`。
- **三分类（`src/domain.mjs:classifyWitness`）**：
  - `continue`：线圈+位置+本次实测与参考包络及公开上限（`probeMaximumW=1.4`、`lossLimitW=0.82`、`maximumTempC=42`）一致；
  - `probe`：无参考曲线（如 C22）、偏移超出参考覆盖、位置档位不唯一、或见证被相邻垫互扰窗口污染——**禁止升档**，安排低档独立试探/换线圈/请旅客重新摆放；
  - `halt`：温度越限、同周期损耗超过公开异常上限（资料中 cycle16 损耗 `1.34−0.39=0.95W > 0.82W`），
    或已确认位置上的多通道证据无法被干净曲线解释（充电壳/金属物/线圈异常）→ 闭环停止该线圈。
- **周期归属**：收端报告与发端测量按 `cycle + receiver episode + rxAt` 关联，**不按到达时间归属**。
  资料中 R1 的 cycle15 功率在 t=62 才到达（其 episode E1 已于 t=51 结束、R4 已于 t=53 换上），
  台架把它归档给旧区间 E1/R1，绝不记到外观相同的替换接收器 R4 名下；无法归属的报告进入隔离区。
- **一次试探只对一次绑定有效**：每次判定都快照 `{pad, coil, receiver, episode, 偏移, 干扰物, placementRev}`；
  实际移动偏移或放置/移除干扰物会使旧办理单失效，必须重新办理。
- **相邻垫冲突窗口**：`conflicts` 给出 C11↔C21（窗口 [40,88]）、C12↔C22（[52,83]）。
  `ConflictScheduler` 拒绝重叠的并发试探（如 P2/C21 窗口 [61,75] 内申请 P1/C11），
  并建议同垫无互扰关系的替代线圈（C12）；测量区间若与对侧试探重叠，则该见证 `independent=false`，不能作为继续/禁止的独立依据。
  cycle16 的功率施加区间 [58,59] 早于 C21 窗口起点 61，因此它是有效的独立禁止见证。
- **控制消息不是输出证明**：`steps` 中 `limit.requested` 只是请求意图；`stopped.actual` 才是停档事实
  （资料中 requested=64 < actual=74，延迟如实保留）。旅客视图的“正在供能”只来自真实 `txWatts` 实测/有效 probe·charge 窗口与停档事实；
  仅 App/链路连接（`receiver linked`）一律显示“已连接，未供能”。
- **影响范围隔离**：暂停只作用于被判 HALT 的线圈/绑定；确认无干扰的其他线圈（如 P1/C12、P2/C22）保持可用。
- **可新接设备并改变物理事实**：HTTP/REPL/TCP 均可接入新模拟接收器，实际修改偏移或放置 `case/metal` 干扰体后重新办理；
  模拟器物理模型（`src/simulator.mjs`）让测量数值随偏移/外物真实变化。
- **两类现场视图**：
  - 旅客看板/`status`：是否真在供能、最近实测、可执行的位置调整向量（如 `x−6,y−2mm`）、移除异物/等待窗口/换线圈提示；
  - 维护复查 `/api/review`、`review`：每条禁止记录保存导致升档禁止的完整测量组（tx/rx/cycle/损耗/上限/独立性）、
    请求→实际停止链、以及**下一次允许的测试范围**（测试档阶梯、允许偏移带、首选中心带、冲突约束、重试前置）。

## 目录

```
data/inputs.json          同版本合成资料（垫/参考曲线/冲突/就位区间/tx/rx/steps/公开上限）
scripts/catalog.mjs       资料条数浏览（npm run inspect）
scripts/send-device.mjs   独立 TCP 设备发送示例（可极端分片）
src/domain.mjs            纯领域核心：参考核对、三分类、周期归属、冲突调度、事件溯源 Bench、视图/复查
src/simulator.mjs         本机设备物理模拟器（旧/新接收器、偏移、充电壳、金属物、迟达）
src/replay.mjs            inputs.json 时序回放
src/lab.mjs               模拟器 ↔ Bench 编排与办理流程（含 HALT 闭环停档、实时 tick）
src/transport.mjs         JSONL 增量重组 + 127.0.0.1 TCP 接入/分片客户端
src/server.mjs            HTTP JSON API + SSE + 静态看板
web/index.html            旅客/维护一体看板（零外部依赖，原生 JS）
src/cli.mjs               replay / scenario / serve / repl
src/scenario.mjs          两幕引导剧本与 25 项自检
test/*.test.mjs           31 个 node:test 用例（含原有资料/TCP 用例）
```

## 环境与校验

Node.js 22.14.0，运行依赖仅 Node.js 标准库（`package.json` 无 dependencies）。

```bash
npm ci --offline --ignore-scripts --no-audit   # 核对锁文件（无第三方依赖）
npm run build                                   # 语法检查全部 src 与 scripts
npm test                                        # node --test：31 个用例
```

固定版本容器：

```bash
docker build -t wireless-pad-compatibility .
docker run --rm --network none wireless-pad-compatibility   # 容器内执行 npm test
```

## 三种使用方式

### 1. 回查给定交接记录（确定性）

```bash
npm run replay                 # 等价 node src/cli.mjs replay data/inputs.json
node src/cli.mjs replay /path/to/another.json --json
```

输出判定时间线、旅客现场视图与维护复查报告（D2：P1/C11 cycle16 因 0.95W>0.82W 被禁止升档，
停止请求 t=64→实际 t=74，下次首选 C11 中心带 [0,3]mm、≤1.4W、避开 C21[40,88]）。

### 2. 引导剧本 + 自检

```bash
npm run demo                   # node src/cli.mjs scenario
```

- 第一幕回放 `inputs.json` 的“换物 + 迟来功率 + 邻垫试探重叠”；
- 第二幕在进程内模拟器上完成：新接收器 R9 偏心 6.3mm → 提示向 (−6,−2) 调整 →
  移动到 (2,1) 重新试探通过 → 充电实测 rx≈1.09W → 放置金属物 → 低能试探 HALT（Q≈10、损耗超参考包络）→
  自动记录停止链与下次允许范围；期间演示 C11 并发试探被冲突调度拒绝并改用 C12，P1/C12 全程可用。
- 末尾打印 `25/25 通过`；任一自检失败进程退出码为 1。

### 3. 启动台架看板与 TCP 接入

```bash
npm start                      # http://127.0.0.1:8787/ ，TCP JSONL 在 127.0.0.1:8788
npm run serve -- --http-port 9000 --tcp-port 9001
npm run serve -- --no-tcp
```

浏览器打开 `http://127.0.0.1:8787/`：

- 左侧旅客视图：每张垫/每个线圈的状态徽标、发端输入/Q/温度、收端功率与损耗、中文调整建议、
  每线圈的「低能试探 / 继续充电 / 停止送能」；
- 模拟现场操作：接入新接收器（可选旧款/新款、初始 x/y、干扰物）、实际移动偏移、放置/移除充电壳或金属物、
  选择测试档（0.5/0.9/1.2/1.4W）后重新办理；
- 右侧维护复查：实时禁止记录（测量组证据、停止链、下一次允许范围）、「回查 data/inputs.json 交接记录」按钮、
  近 80 条审计流；页面经 SSE 实时刷新并带 2.5s 轮询兜底。

独立模拟设备可用 TCP JSON 行推送事件（支持任意分片，读取端按换行重组）：

```bash
node scripts/send-device.mjs --port 8788 --chunk 7 --http 8787
```

### 4. 命令行办理（REPL，也接受管道输入）

```bash
npm run repl
```

```
attach P2 R9 new 6 2        # 新接一台新款接收器，实际偏心 (6,2)mm
probe P2 C21 0.9            # 低能试探（冲突时会被拒绝并给出替代线圈）
move R9 2 1                 # 旅客按提示实际移动
probe P2 C21 0.9            # 重新办理 → continue
charge P2 C21 1.3            # 继续充电（以后每 tick 产生实测）
object R9 metal              # 放置金属小物件
probe P2 C21 0.9            # 重新办理 → halt 并自动记录停止事实
review                       # 维护复查：原因测量组 + 下一次允许范围
status / audit 20 / replay / scenario / quit
```

管道方式同样可用，例如：

```bash
printf 'attach P1 R7 old 0 0\nprobe P1 C12 0.9\nreview\nquit\n' | node src/cli.mjs repl
```

## HTTP API（仅回环）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康与模式 |
| `GET /api/state` | 完整快照：`traveler`（旅客视图）、`review`（维护复查）、`audit` |
| `GET /api/traveler` | 旅客视图 |
| `GET /api/review` | 维护复查报告 |
| `GET /api/events` | SSE：`audit` / `decision` / `change` 事件 |
| `POST /api/command` | `{cmd:'attach'|'move'|'object'|'probe'|'charge'|'stop', ...}`；调度/办理失败返回 409 |
| `POST /api/replay` | 独立回放 `data/inputs.json`，返回 `{review, traveler}`，不影响实时台架 |

`POST /api/command` 示例：

```bash
curl -s -X POST http://127.0.0.1:8787/api/command \
  -H 'content-type: application/json' \
  -d '{"cmd":"attach","padId":"P2","receiverId":"R9","kind":"new","x":6,"y":2}'
curl -s -X POST http://127.0.0.1:8787/api/command \
  -H 'content-type: application/json' \
  -d '{"cmd":"probe","padId":"P2","coilId":"C21","levelW":0.9}'
```

## TCP JSONL 事件格式

每行一个 JSON 事件（`\n` 分隔，可分片），字段与 `data/inputs.json` 记录同构并带 `kind`：

```jsonl
{"kind":"receiver","t":200,"receiver":{"id":"TCP-R1","kind":"new","boot":"gt1","linked":true}}
{"kind":"episode-start","t":200,"episode":{"id":"TCP-E1","pad":"P2","receiver":"TCP-R1","start":200}}
{"kind":"position","t":200,"receiver":"TCP-R1","offset":{"x":1,"y":0.2},"offsetMm":1.02,"object":"none","confirmed":true}
{"kind":"step","t":201,"step":{"pad":"P2","coil":"C21","action":"probe","start":201,"end":207}}
{"kind":"tx","t":202,"tx":{"pad":"P2","coil":"C21","boot":"b5","cycle":501,"txWatts":1.28,"qualityFactor":25,"tempC":33,"at":202}}
{"kind":"rx","t":204,"rx":{"receiver":"TCP-R1","boot":"gt1","cycle":501,"rxWatts":1.1,"rxAt":203,"arrived":204,"estimatedOffset":{"x":1.1,"y":0.2,"mm":1.12}}}
```

支持的 `kind`：`pad`、`episode-start`/`episode-end`、`receiver`、`position`、`tx`、`rx`、`step`（`probe/limit/stopped/charge`）、`reservation`、`note`；
也接受 `{"events":[ ... ]}` 批量行。

## 测试覆盖

- `test/fixtures.test.mjs`、`test/loopback.test.mjs`：保留的合成资料关键事实与原始分片 TCP 回环；
- `test/domain.test.mjs`：参考带匹配、三分类、温度/损耗上限、互扰降级、周期归属、冲突调度、隔离与连接≠供能；
- `test/bench-replay.test.mjs`：`inputs.json` 回放的全部关键结论与可序列化快照；
- `test/lab-workflow.test.mjs`：模拟器物理校准、完整办理链、冲突替代线圈、金属暂停与影响隔离、绑定失效、错误路径；
- `test/transport.test.mjs`：1 字节极端分片重组与 TCP 全事件流判定；
- `test/server.test.mjs`：HTTP API、命令闭环、400/409、SSE hello；
- `test/scenario.test.mjs`：引导剧本 25 项自检全绿。
