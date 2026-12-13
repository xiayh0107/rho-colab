# `rho-colab` 用户使用指南：5 分钟把 Google Colab GPU 接进你的 Rho Studio

> [English User Guide: GUIDE.md](GUIDE.md) · [插件开发心得: DEVLOG.zh-CN.md](DEVLOG.zh-CN.md)

这份指南写给**第一次在 Rho 里使用 Google Colab 远程算力**的用户。你不需要从头啃完协议说明——直接按你手头的目标选一条路径，跟着每个步骤后面的「**验证一下**」边做边确认，5 分钟内就能在本地 Rho Studio 里跑通第一张 Colab GPU 卡。

![rho-colab 在 Rho Studio 中的多插件联动演示动图](docs/assets/colab-studio-tour.gif)

*5 分钟后你将拥有的同屏体验：左屏官方 `rho.editor` 改脚本（带原生便签）、右上 `Colab Compute Deck` 控卡与感知表格选区、右下官方 `rho.table` / `rho.media` / `rho.scatter` 实时展示远程 Tesla T4 产出。*

---

## 一、先选你的起点（按你现在的场景跳转）

| 我现在的目标 | 直接看这里 |
| --- | --- |
| 我刚装好 Rho，想把 Colab GPU 接进来跑脚本 | [二、3 个心智模型](#二先对齐-3-个核心心智模型避免踩最常见的坑) → [三、安装与配置](#三安装与配置按你的网络和账号场景选一条) |
| 我已经装好了，想体验一遍「改脚本 → 跑 T4 → 看表看图 → 选行重跑」 | [四、第一个完整工作流（10 分钟实操）](#四第一个完整工作流在-rho-studio-里跑通多插件协同) |
| 我主要用 Claude Code / Codex 等 AI Agent 帮我跑实验 | [五、让 AI Agent 和你共用同一台 Colab GPU](#五让-ai-agent-和你安全共用同一台-colab-gpu) |
| 我卡在了登录、401/403、代理、抓不到图或担心扣费 | [六、常见现象与自助排查](#六常见现象与自助排查遇到问题怎么判断) |

---

## 二、先对齐 3 个核心心智模型（避免踩最常见的坑）

如果你以前在浏览器里用过 Google Colab，也用过 Rho 的编辑器和表格，只需要建立下面 3 个对应关系，后面所有操作都会非常自然：

1. **`colab.runtime` 是「算力桥」，不是第二个 IDE**
   * 你**继续在 Rho 官方编辑器（`rho.editor`）写 Python 脚本**，在官方 **AG Grid（`rho.table`）看指标表**，在官方 **`rho.media` 看图**，在官方 **`rho.scatter` 看散点**，用 Rho 原生空间便签做记录；
   * **Colab Compute Deck** 只负责你本机做不到的那件事：管理远程 Colab CPU/GPU/TPU 会话、把你在 Rho 里改好的脚本和选中的表格行送去云端跑，再把远程产物自动登记回 Rho。
2. **一个 Colab 会话 = 一台云端持续存活的 Jupyter 内核**
   * 同一个会话名（例如 `gpu-1`）下的多次执行**共享内存里的变量、已导入库和 GPU 显存**，不需要每次重新 `import torch` 或重新加载数据；
   * 只有点击 **Restart**（重置内核但保留机器）或 **Stop VM**（彻底销毁机器、停止消耗 Compute Units）才会清空状态。
3. **最容易混淆的坑：`colab auth` 不是用来登录 CLI 的！**
   * `colab auth` 是给**远端虚拟机内部**注入 GCP 凭据（用于挂载 Drive / BigQuery）的交互命令；
   * 你本机让 `colab` CLI 能够连上自己 Google 账号的方式只有两种：**交互式 OAuth2（终端跑一次 `colab sessions`）**，或 **GCP ADC（`gcloud auth application-default login`）**。下面第 3 节会带你 1 分钟配好。

---

## 三、安装与配置（按你的网络和账号场景选一条）

整个准备过程分 3 小步，每一步都可以用一条命令立刻验证。

### 第 1 步：安装官方 `google-colab-cli`

推荐用 `uv` 安装（独立虚拟环境，不污染系统 Python）：

```sh
uv tool install google-colab-cli
```

如果没有 `uv`，也可以直接用 `pip`：

```sh
pip install google-colab-cli
```

> **验证一下**：终端运行 `colab version`（注意是子命令 `version`，不是 `--version`），看到类似 `Version: 0.8.1` 即成功。
>
> *macOS / Linux 提示*：如果终端提示 `command not found: colab`，说明 `~/.local/bin` 还没加进 `PATH`；即使如此，本插件也会自动探测 `~/.local/bin/colab`。

### 第 2 步：在本机终端完成一次 Google 账号授权

**重要**：登录操作涉及浏览器授权，请始终在你自己的终端里完成，**不要**让 AI Agent 替你跑交互式登录。根据你的使用习惯二选一：

#### 路径 A：日常个人使用最快 —— OAuth2（浏览器点一下）
在终端运行：
```sh
colab sessions
```
终端会打印一个 Google 授权链接。用浏览器打开并同意后，把页面返回的授权码粘贴回终端回车，凭据会保存在系统钥匙串（OS keyring）里。

> **验证一下**：再次运行 `colab whoami`，看到你的邮箱和 `colaboratory` scope 即成功。

#### 路径 B：重度配合 Claude Code / Codex 或无头环境 —— GCP ADC（最稳）
如果你机器装了 `gcloud` CLI，强烈推荐用 ADC 方式（无需反复走浏览器粘贴码）：
```sh
gcloud auth application-default login \
  --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
```
> 为什么必须带齐这 4 个 scope？`colaboratory` 和 `userinfo.email` 是 Colab 后端强制校验的（缺一就会报 401），`openid` 与 `cloud-platform` 是 `gcloud` 本身强制要求的。

> **验证一下**：运行 `colab --auth=adc whoami` 和 `colab --auth=adc usage`。看到你的邮箱和 `Current balance: ... compute units` 就说明完全通了！

*(插件默认采用 `auth: "auto"`，会自动并行检测 OAuth2 和 ADC，哪种已登录就自动用哪种。)*

#### 校园网 / 公司代理 / Windows 用户须知
* 如果你访问 Google 需要代理（如 `HTTPS_PROXY=http://127.0.0.1:7890`），请确保启动 Rho 服务的终端环境设置了 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`；
* **Rho `>= 0.5.17`** 已支持将标准代理环境变量与 XDG/Windows 配置目录安全透传给第三方插件 worker（同时继续隔离 Rho 密钥与其他 API Key）。

### 第 3 步：把 `colab.runtime` 安装进 Rho

你可以用 **浏览器点选** 或 **命令行** 任一种方式安装：

#### 方式 1：在 Rho 界面里通过插件市场安装（推荐）
1. 在 Rho 中打开任意项目，进入左侧或顶部 **Plugins → Third-party plugins → Plugin markets**；
2. 粘贴市场地址并添加：
   ```text
   https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
   ```
3. 在列表中找到 **Google Colab Runtime (`0.2.0`)**，点击 **Install**；
4. 安装完成后，在插件卡片里点击 **Open in Studio**，就会把 **Colab Compute Deck** 打开到你的 Studio 工作区。

#### 方式 2：在终端通过 `rho plugin` 命令安装
```sh
# 方式 2A：通过第三方插件市场安装（自动校验版本与锁定提交）
rho plugin market add https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
rho plugin market list
rho plugin market install <上一步返回的 MARKET_ID> colab.runtime

# 方式 2B：直接从固定提交安装
rho plugin add 'git+https://github.com/xiayh0107/rho-colab.git#446b06ebf7de50ec67ebdbc1f3fc8cd7f1192826'
```

> **验证一下**：安装完成后，你会在 **Plugins → Third-party plugins** 看到如下卡片，点右下角 **Open in Studio** 即可打开 **Colab Compute Deck**；顶栏出现绿色的 **邮箱 + 认证方式胶囊** 与 **Compute Units 余额胶囊**（如 `120.50 CU · 0.00/hr`）即说明 100% 就绪——而且此时**还没花 1 分钱算力**。

![在 Rho Plugins 页面通过独立市场安装 Google Colab Runtime](docs/assets/plugins-install-card.png)

---

## 四、第一个完整工作流：在 Rho Studio 里跑通多插件协同

下面用一个小实验带你完整走一遍 `rho-colab` 最核心的体验：**不离开 Rho Studio，让编辑器、Colab GPU、表格、图表和选区互相联动。**

### 1. 在官方 `rho.editor` 里准备一个最小脚本
在项目根目录新建 `sweep_demo.py`（或在 Colab Compute Deck 顶部 `Connected to Rho Studio` 栏输入 `sweep_demo.py` 点 **Open in Editor**，让插件自动在左侧分屏拉起官方 `rho.editor`）：

```python
import csv, os
import torch
import matplotlib.pyplot as plt

selected = [s for s in os.environ.get("RHO_SELECTED_ENTITIES", "").split(",") if s]
device = "cuda" if torch.cuda.is_available() else "cpu"
gpu = torch.cuda.get_device_name(0) if device == "cuda" else "CPU"
print(f"Running on {gpu} | selected={selected}")

trials = [
    ("trial_01", 32, 0.003, 0.48, 0.81),
    ("trial_02", 64, 0.001, 0.29, 0.91),
    ("trial_03", 64, 0.0005, 0.22, 0.95),
    ("trial_04", 128, 0.0003, 0.20, 0.96),
]
rows = [
    {"trial_id": t, "batch": b, "lr": lr, "val_loss": loss, "accuracy": acc}
    for t, b, lr, loss, acc in trials
    if not selected or t in selected
]

with open("/content/sweep_metrics.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader()
    w.writerows(rows)

fig, ax = plt.subplots(figsize=(5, 3))
ax.plot([r["val_loss"] for r in rows], [r["accuracy"] for r in rows], "o-")
ax.set_title(f"Colab {gpu} ({len(rows)} trials)")
ax.set_xlabel("val_loss")
ax.set_ylabel("accuracy")
plt.tight_layout()
plt.show()
```

保存文件（`⌘S` / `Ctrl+S`）。此时看一眼右侧 **Colab Compute Deck**，点击 **Sync**，`Connected to Rho Studio` 栏会自动显示：`sweep_demo.py · v1 · saved`。

### 2. 拉起一张 Colab 运行时并执行
1. 在 **Colab Runtimes** 栏填个好记的名字（如 `gpu-1`），选硬件（普通账号可先选 `CPU` 或 `GPU · T4`，Pro/Pro+ 可选 `L4`/`A100`/`H100`），点 **Start runtime**；
2. 看到绿色卡片 `gpu-1 · T4` 出现后，点顶部的 **Run on Colab**；
3. 几秒后，下方日志会打印 `Running on Tesla T4`，同时生成的 matplotlib 图表会自动抓回本地 `colab-runs/<runId>/plot.png` 并**自动登记进 Rho Files**。

### 3. 把远程结果直接送进官方 `rho.media`、`rho.table` 和 `rho.scatter`
1. 在 **Runs & Rho Artifacts** 里找到刚登记好的 `plot.png`，点 **Open in Rho Media**——右侧下方会自动分屏打开官方 **`rho.media`** 展示这张真卡画出来的图，你可以直接缩放或贴区域便签；
2. 切到 **Remote /content** 标签页，点 **List /content**，找到 `sweep_metrics.csv` 点 **Pull & Register**；
3. 拉回并自动登记完成后，切回 **Runs & Rho Artifacts**，点 **Open in Rho Table** 和 **Plot (batch vs lr)**（或用 Agent/操作指定 `val_loss` vs `accuracy`）——此时你的 Studio 画面会变成：
   * **左屏**：官方 `rho.editor` 正在编辑 `sweep_demo.py`；
   * **右上**：**Colab Compute Deck** 实时显示 GPU 状态与 Compute Units 消耗速率；
   * **右下**：官方 **`rho.table`（AG Grid）**、**`rho.media`**、**`rho.scatter`** 同屏切换。

### 4. 体验最酷的「选行回传重跑」闭环
1. 在右下角的官方 AG Grid（`rho.table`）里，勾选 `trial_03` 和 `trial_04` 两行；
2. 在右上角 **Colab Compute Deck** 点一下 **Sync**，你会立刻看到新出现一行：
   > `Live selection from Rho Tables / Charts: 2 selected in sweep_metrics.csv: trial_03, trial_04`  
   > `☑ Pass via RHO_SELECTED_ENTITIES`
3. 再点一次 **Run on Colab**——远端 Tesla T4 会直接打印 `selected=['trial_03', 'trial_04']`，只针对你刚在表格里圈出来的两条实验重跑！

![浅色模式多插件同屏：左 rho.editor、右上 Colab Deck 感知 2 条选区、右下 AG Grid 勾选行](docs/assets/studio-overview-light.png)

*上：勾选 AG Grid 中的 `trial_03` 与 `trial_05` 后，Colab Compute Deck 立刻亮起 `2 selected`，勾选即可透传至远端 GPU 内核。*

| 暗色模式 · 官方 `rho.media` 查看真卡 T4 绘图 | 暗色模式 · 官方 `rho.scatter` 联动高亮选中点 |
| --- | --- |
| ![暗色模式官方 rho.media 查看 Tesla T4 图表](docs/assets/studio-media-dark.png) | ![暗色模式官方 rho.scatter 联动高亮选中点](docs/assets/studio-scatter-dark.png) |

### 5. 养成习惯：做完立刻停卡
在 **Colab Runtimes** 卡片上点击 **Stop VM** → 再次点击 **Confirm stop**，确认右上角消耗速率回到 `0.00/hr`。

---

## 五、让 AI Agent 和你安全共用同一台 Colab GPU

`colab.runtime` 内置了完整的 [SKILL.md](SKILL.md)。当你把 Claude Code、Codex 或其他 MCP Agent 接到同一个 Rho 项目时，可以直接对它说：

* *「先用 `colab.runtime` 的 `workspace-context` 和 `sessions` 看看我当前 Studio 打开的脚本、表格里选中的行以及有没有活跃的 Colab GPU。」*
* *「帮我把我在 `sweep_metrics.csv` 里选中的这两组超参放到现有 `gpu-1` 上重跑，拉回新的 `metrics_v2.csv`，然后用 Rho 的 `data.compare` 对比两轮结果。」*
* *「把这次 `gpu-1` 的完整执行历史导出成 `colab-runs/exports/gpu-1.ipynb` 并在 Editor 里打开，最后把 VM 停掉。」*

### 为什么这套机制对 Agent 很安全？
1. **绝不静默丢改动**：如果脚本在你的 `rho.editor` 里还有没保存的修改，Agent 调 `exec` 时会被 `document.open` 拦截并提醒先保存；
2. **断联重试绝不多开一张付费卡**：`provision` 与 `exec` 都走 Rho 的幂等 `changeId` 持久化回执；超时或网络抖动后，Agent 会用 `extension.read` / `read-run` 观测原任务，而不是重发一次开卡；
3. **文件边界严格受限**：所有上传、下载、导出路径都严格限制在当前 Rho 项目目录内，拒绝 `..`、绝对路径、符号链接逃逸以及 `.git` / `.rho` 目录；
4. **凭据不进对话也不落盘**：OAuth / ADC 凭据留在你的系统钥匙串或 `gcloud` 目录中，永远不会写进 Rho 回执或 `colab-runs/`。

---

## 六、常见现象与自助排查（遇到问题怎么判断）

| 你看到的现象 | 背后的原因（心智模型） | 下一步怎么做 |
| --- | --- | --- |
| 顶栏显示红色 `CLI not installed` | `colab` 没装，或不在 `PATH` / `~/.local/bin` | 在终端运行 `uv tool install google-colab-cli`，确认 `colab version` 有输出后点 **Sync** |
| 顶栏显示黄色 `Sign in required` | 本机还没完成 OAuth2 或 ADC 授权 | 在本地终端跑 `colab sessions`（OAuth2）或第 3 节的 `gcloud` 命令（ADC），不要在 Agent 里跑登录 |
| 报错 `401` / `403` | ADC 缺少 `colaboratory` 或 `userinfo.email` scope，或 token 过期 | 终端跑 `colab --auth=adc whoami` 检查 scope；按第 3 节重新运行带 4 个 scope 的 `gcloud auth application-default login` |
| 开卡选 `A100` / `H100` / `TPU` 报错 `400` | 当前 Google Colab 订阅档位或区域暂无该卡配额 | 改选 `GPU · T4` 或 `CPU` 重试（插件会严格校验枚举名，不会像裸 CLI 那样把拼错的型号静默变成 A100） |
| 运行脚本提示 `has unsaved edits in Rho` | 你在 `rho.editor` 里改了代码还没按保存，插件防止静默跑旧磁盘文件 | 在 `rho.editor` 按 `⌘S`/`Ctrl+S` 保存后重跑；如确需跑磁盘旧版，再勾选 `Allow unsaved buffer` |
| 脚本画了图但没生成 `plot.png` | 脚本里写了 `matplotlib.use('Agg')`，屏蔽了 IPython inline 图像输出 | 删掉 `matplotlib.use('Agg')`，保持默认 inline 后端并调用 `plt.show()` |
| 网络断开或超时，状态变成 `unknown` | 远端或本地后台 runner 结果未确认，Rho 拒绝自动重放以防重复计费 | 点击 **Runs & Rho Artifacts** 下的历史 `run` 胶囊调用 `read-run` 查看真实状态，并点 **Sync** 确认活跃 VM |
| 点了 `Stop local client` 但 CU 还在扣费 | `stop-run` 只停止本地等待日志的 CLI 进程，**不会销毁远端 Colab 虚拟机** | 务必在 **Colab Runtimes** 卡片点击 **Stop VM → Confirm stop**，或点 **Restart** 重置远端内核 |

---

## 七、上手之后，推荐在自己项目里继续试的 4 件事

* **跨轮次对比实验结果**：把两轮 Colab GPU 拉回并登记好的 `metrics_v1.csv`、`metrics_v2.csv` 交给 Rho 官方的 `data.compare`，直接在表格层定位退化样本；
* **一键跳到 Colab 网页版共享同一台卡**：在会话卡片点 **URL**，把打印出的链接贴进浏览器，就可以在不新开卡的前提下用 Colab Web 界面直接连到这台正在跑的机器；
* **把探索过程沉淀成可复现 Notebook**：在 **Packages & Export** 标签页点 **Export & open in Editor**，把整段远程会话导出为标准 `.ipynb` 或 `.md` 放进 Git；
* **把这套模式迁移到你自己的算力集群**：如果你用的是 Slurm、Modal、RunPod 或内部集群，可以直接看 [DEVLOG.zh-CN.md](DEVLOG.zh-CN.md) 与 [rho-bridge.mjs](rho-bridge.mjs)，把 `colab-cli.mjs` 替换成你自己的 CLI 包装器，就能复刻出一套同样融入 Rho 生态的第三方插件。
