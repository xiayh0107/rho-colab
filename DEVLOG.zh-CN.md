# 开发一个「真正融入 Rho 生态」的第三方插件：`rho-colab` 实战开发心得

> [English version: DEVLOG.md](DEVLOG.md)

这篇心得记录了我们从零开发独立第三方插件 **`rho-colab`**（`colab.runtime`，基于官方 `google-colab-cli` 接入 Google Colab CPU/GPU/TPU），在真机 Tesla T4 上实测，并在看到第一版 Studio 截图后**推翻重来**的完整过程。

如果你正准备为 Rho 开发自己的独立插件（无论是接 Slurm、Modal、DuckDB、Snakemake 还是团队内部工具），希望这些真实踩过的坑能帮你直接绕开弯路。

---

## 一、最大的弯路：为什么 v0.1.0 看起来像「iframe 里的孤岛玩具」

`v0.1.0` 做完时，单元测试全绿、真机 Tesla T4 跑通、matplotlib 图表也抓回来了，Chrome 零报错。但打开 Studio 截图看了一眼，问题立刻暴露无遗：

1. **自建了 `<textarea>` 代码框**：放着官方 `Documents`（`rho.editor@0.2.0`，CodeMirror + 多视图共享缓冲区 + 独立 Undo + 代码行便签）不用，在 iframe 里造了个简陋文本框；
2. **只把结果展示成文件路径和简陋表格**：放着官方 `Files`（`resource.register`）→ `Tables`（AG Grid + `data.compare`）→ `Charts`（`rho.scatter`）→ `Media`（`rho.media`）这条完整管线不用；
3. **自绘了底部便签输入框**：放着 Rho 原生的代码行、表格行列、图片区域空间便签不用；
4. **单视图霸占了整个 Studio**：从视觉到交互，看起来就是一个硬塞进壳子里的普通独立小网页。

**最核心的一条心得：**
> 在 Rho 里写第三方插件，最该克制的是「不要做迷你 IDE」。**只做官方插件没有的那一块不可替代能力，其余一切尽量委托回 Rho 生态，让插件之间互帮互助。**

---

## 二、v0.2.0 重构：把 `colab.runtime` 真正接进 Rho 的四条协作链

重构时，我们直接砍掉了 `view.html` 里的代码框和自建便签框，把界面瘦身为一块适合放进 Studio 窄分屏的 **Colab Compute Deck（算力控制面板）**，新增 [rho-bridge.mjs](rho-bridge.mjs) 打通了四条官方插件连线：

### 1. 借力 `Documents`：不再让用户复制代码或手敲路径
* `workspace-context` 通过 `composition.read` + `document.read` 自动发现当前 Studio 里正在用 `rho.editor` 编辑的 `.py` / `.ipynb` 文件及其未保存状态；
* `exec` / `run-ephemeral` 在提交远程执行前调用 `document.open`，如果编辑器里有未保存修改（`dirty === true`），直接拦截提醒，避免静默跑了磁盘上的旧代码。

### 2. 借力 `Files` → 自动白嫖 `Tables`、`Charts`、`Media`
* Colab 抓回的 `.png`/`.svg`/`.pdf` 与拉回的 `.csv`/JSON 行数组，由 `host.mjs` 算完 SHA-256 后自动委托 `resource.register` 登记成 Rho 不可变资源快照（自动推断 CSV 列类型与主键列 `key`）；
* **插件本身一行表格代码、一行画图代码都没写**，远程 GPU 算完的指标立刻就能在官方 `rho.table`（AG Grid）里排序筛选、做 `data.compare` 跨轮次对比、在 `rho.scatter` 里联动散点、在 `rho.media` 里缩放看图并贴区域便签。

### 3. 反向消费 `Tables` / `Charts` 的选区：形成真正闭环
* 人在官方 AG Grid 表格里勾选了两条效果最好的实验（`trial_03`、`trial_05`），或者在 `rho.scatter` 里框选了异常点；
* `colab.runtime` 通过 `interaction.selection.read` 读取 Rho 的跨视图共享选区通道，再执行脚本时自动通过 `--env RHO_SELECTED_ENTITIES=trial_03,trial_05` 注入远端 Colab 内核——让远端 Tesla T4 精准重跑人刚选出来的子集。

### 4. 非破坏性编排 Studio 分屏（`composition.apply`）
* `open-in-studio` 总是先 `composition.read` 读当前布局版本，再用条件式 `composition.apply`（`expectedVersion` + `context.changeId()`）在旁边分屏打开官方 `rho.editor` / `rho.table` / `rho.media` / `rho.scatter`，绝不粗暴顶掉用户已有的标签页和分屏。

最终在真实 Chrome Studio 里跑出来的画面彻底变了味儿：
**左屏 `rho.editor` 改 `sweep_t4.py`（带原生代码行便签）｜右上 `Colab Compute Deck` 看 T4 算力与当前选区｜右下 `rho.table` / `rho.media` / `rho.scatter` 实时展示 T4 产出且三屏联动。**

![v0.2.0 协同架构实景：左 rho.editor、右上 Colab Compute Deck、右下 AG Grid 与选区联动](docs/assets/studio-overview-light.png)

![v0.2.0 暗色模式：官方 rho.scatter 实时高亮与表格同步选中的实验点](docs/assets/studio-scatter-dark.png)

---

## 三、六个真机实测才踩出来的硬核坑（避坑清单）

1. **30 秒 Worker 超时与 `console.run` 权限边界**
   * Rho 第三方插件 worker 默认 `extensions.timeoutMs` 为 `30 s`，但拉起 Colab GPU 或跑训练动辄几分钟；同时 `console.run` 仅限 `browser:local`，Agent 调用无法委托。
   * **解法**：用独立 detached 进程 [runner.mjs](runner.mjs) 跑外部 CLI，把状态、有界日志和 SHA-256 产物落盘到普通项目目录 `colab-runs/<runId>/`，`host.mjs` 最多同步等 `18 s` 即返回 `runId` 句柄，由 `read-run` 冷轮询。
   * **顺手抓到的竞态 Bug**：不要在 `spawn()` 之前把 `pid: null` 写进 `run.json`！否则首次轮询在子进程刚启动前读到 `pid: null`，会误判进程已死直接标 `unknown`。正确顺序是先写 `spec.json` → `spawn()` 拿到真实 `child.pid` → 用 `{ flag: 'wx' }` 写入初始 `run.json`。

2. **外部 CLI 的交互式登录提示会卡死无头 Worker**
   * 未登录 OAuth2 时，哪怕跑只读的 `colab sessions` 也会打印授权链接并卡在 `Enter the authorization code:` 直到 30 秒超时。
   * **解法**：调用外部 CLI 一律关闭 stdin（`stdio: ['ignore', 'pipe', 'pipe']`），让交互提示立刻失败退出；同时在 `auth: "auto"` 下用 `Promise.all` 并行探测 `oauth2` 与 `adc`，把延迟砍半。

3. **三个「不跑真机绝对猜不到」的协议细节**
   * **跨视图选区通道截断规则**：Rho 的 `interaction.selection.set` 限制 `scope.id` 最长 128 字符，直接拼两个 64 位 SHA-256（`linked:<64>@<64>` = 136 字符）会报 schema 错！Rho 前端真实规则是两段各截断前 40 字符（`linked:${part(id)}@${part(version)}`）。
   * **`annotation.list` 返回顶层数组**，而 **`resource.list` 专用于查询某次 Core `operationId` 的产物**——要列出项目全部已登记资源应读 `observation.snapshot`。
   * **`matplotlib.use('Agg')` 会吃掉 `colab exec --output-image`**：`colab exec` 靠拦截 IPython inline 后端的 `display_data` 抓图，显式切 `Agg` 会导致抓不到任何图片；保持默认 inline 后端即可自动落盘 PNG。

4. **Worker 环境变量与 `rho plugin check` 干跑约定**
   * 实际开发 `rho-colab` 时，顺手帮 Rho 本体发现了两个真实的第三方 DX 缺口（已在 Rho 提交 `8108c822` 修复）：
     * Worker 原本只透传 `PATH`/`HOME`/`SystemRoot`，会剥离访问云服务必需的 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 和 `XDG_CONFIG_HOME` / Windows `USERPROFILE`/`APPDATA`（同时仍严格隔离 Rho token 和任意自定义密钥变量）；
     * `rho plugin check` 会实际执行每个 operation；Rho 现已向 `context` 注入显式 `context.check: true` 并在采样时优先使用 schema 的 `default` 与 `examples[0]`。插件侧同时兼容 `context.check || context.invocationId.startsWith('rho-plugin-check:')` 即可通吃新旧版本 Rho 与 GitHub Actions CI。

5. **千万不要只看测试全绿，一定要自己看真实 Chrome 截图**
   * 单元测试全过，但我们看截图一眼抓出三个界面缺陷：`.field { display: flex }` 覆盖了原生 `[hidden]` 导致隐藏框常显；网格布局里的空状态卡片缩在单列里（加 `grid-column: 1 / -1` 才拉满）；窄分屏下过高的表单会裁切底部操作栏。

6. **诚实的计费与状态边界**
   * 开卡与执行声明 `effect: "native"`，靠 Rho 的 `changeId` 持久化回执保证断联重试绝不多开一张付费 GPU；`stop-run` 明确声明只停本地 CLI 客户端、不释放远端 Colab VM，避免给用户制造「以为已经停卡不扣费」的错觉。

---

## 四、给其他 Rho 插件开发者的 5 条自检清单

发版前对照这 5 个问题自查一遍，插件气质会完全不同：

1. **我是不是重造了 Rho 已有的轮子**（编辑器、表格、散点图、看图器、便签）？能委托就删掉自绘 UI。
2. **我产出的文件能不能被官方插件直接消费？** 图片/PDF 用 `resource.register` 登成 `media`，CSV/JSON 行登成带 `key` 的 `table`。
3. **我能不能读到用户在官方插件里的当前意图？** 读 `composition.read`、`document.read`、`interaction.selection.read`。
4. **超过 10 秒的外部任务有没有走异步句柄 + 普通项目文件 + `changeId` 幂等恢复？**
5. **我有没有在真机 Chrome 里看过它和官方插件「同屏并排」的明/暗主题截图？**
