# 变更记录

## [0.4.0] - 2026-12-02

### 新增

- `read_image` 的可见性恢复按模型互斥，但与 0.2.3 的实现方式不同：不再用按 agent 的静态 `tools.restrict`（事件驱动，插件加载前已存在/重启后重放的老会话会产生陈旧状态），而是**在 agent 作用域注册 `read_image` 的遮蔽副本并带 `when` 条件**——内核 `tools.resolve` 每个 step 用该步的 `modelSelection` 对 `when` 求值，纯文本模型的工具表不含 `read_image`，多模态模型照常可见。状态无关、无陈旧状态；老会话在插件加载时由 `agents.list()` 清扫一次性修好。
- 执行期 guard 兜底：对"判定为纯文本后、执行前切换模型"窗口内的残留 `read_image` 调用拒绝执行（多模态判定永不拒绝）。
- 新增 `lib/read-image-visibility.js` 与 `test/read-image-visibility.test.js`（13 项）。

### 变更

- `read_image` 的判定与 `ask_image_for_llm` 共用同一 `isTextOnlyRoute` + 路由能力缓存（`lib/visibility.js` 现导出 `normaliseRoute`），两侧对同一路由永远不可能给出相反的可见性。
- 0.3.0 声称"内核路由门会拒绝纯文本模型调用 `read_image`"的假设被实测推翻（`gcai-guirdc` 目录上 `deepseek-v4-flash-0731-w8a8` 的 `read_image` 调用未被拒绝，图片照常进入会话），因此本版本不再依赖该假设。

### 修复

- `lib/read-image-visibility.js` 的延迟重试早退判断用 `WeakSet.size`（恒为 `undefined`，判断永不生效）：改为 `pendingCount` 计数器，`llm/adapters-updated` 无待装 agent 时直接跳过清扫遍历。

## [0.3.0] - 2026-12-02

### 变更

- 工具对外名称从 `ask_image` 改为 `ask_image_for_llm`，让纯文本模型从名字就能看出这是"替文本模型看图"的通道，与内核的 `read_image` 区分。
- `read_image` 不做任何调整，回到内核默认行为：删除此前按 agent 的 `tools.restrict` 隐藏逻辑（`lib/restrict.js` 与其测试一并移除）。`read_image` 是内核全局工具，可用性由内核自己决定——其路由门拒绝不声明图片输入的模型调用，提示准入也拒绝这类模型的图片消息，纯文本模型通过它本来就读不到图。
- `SECTION_TEXT` 提示段与工具描述进一步强化：明确说明当前模型没有 `read_image` 可用、调用会被内核拒绝并浪费一步，读图唯一入口是 `ask_image_for_llm`。

### 修复

- 修复了此前 `restrict` 按 agent 隐藏 `read_image` 时以 agent 创建期路由判定、重启后 `model/selection` 事件重放缺失导致的残留/误隐藏边界。现在不再由插件维护这层镜像，彻底消除该状态。

## [0.2.3] - 2026-11-30

### 修复

- `ask_image` 的可见性改由内核 `when` 条件按步判定：之前靠 `system-prompt/assemble` 瀑布里过滤 `assembly.tools`，但内核在瀑布返回后用自己的工具表覆盖该字段，过滤实际是空操作，导致模型切换后 `ask_image` 残留（多模态模型仍能看到并调用它）。
- 修复后 `ask_image` 只在纯文本模型上出现（工具表跟随模型切换），多模态模型不再残留；切换瞬间仍由 guard 兜底拒绝。

### 新增

- `read_image` 的按 agent 限制：内核全局注册的 `read_image` 无法挂 `when` 条件，改为监听 `agent/created` 与 `model/selection` 事件，在纯文本模型上动态 `restrict` 隐藏它，多模态时恢复。`ask_image` 与 `read_image` 现在对同一模型严格互斥。
- `SECTION_TEXT` 提示段与 `ask_image` 工具描述明确声明 `read_image` 对纯文本模型不可用、读图唯一入口是 `ask_image`，减少模型按旧习惯误调 `read_image` 撞 `UNKNOWN_TOOL`。

### 变更

- 版本号从 0.2.2 提到 0.2.3。

## [0.2.2] - 2026-11-24

### 修复

- 纯文本模型被误判成"能看图"、`ask_image` 调用被拒（`ask_image only applies to models that cannot see images`）：装配期的能力判定改用 `llm.prepareCall(...).inputModalities`，与请求构造时投影图片所用的数据源一致，也不再经过准入桥。
- 准入桥的原函数同时记在包装函数自身（`Symbol.for('@szleaves/dsh-image-to-text.admission-bridge.original')`）；卸载时若方法已被别的插件包住，保留服务上的槽位，避免 `originalResolveModelInfo` 回退到被包装的方法而读到伪造的 `image` 模态。
- 装配里 `assembly.tools` 不是数组时不再静默跳过，改为写一条 warn（内核会把该值原样交给请求构造）。
- `ask_image` 的 guard 拒绝文案带上当步路由（`provider/model`），从报错就能看出判定的是哪个模型。

### 变更

- 版本号从 0.2.1 提到 0.2.2。

## [0.2.1] - 2026-11-24

### 修复

- 配置页的两条只读路由先经宿主 `connection.requestRejection` 判权：未受信请求返回 401/403，`connection` 服务缺失时返回 503，不再无鉴权返回模型清单与决策记录。
- 工具的内核截止时间改为固定上界 `3615s`，`timeoutSeconds` 每次读图时读取；改超时不再需要重载插件。
- 配置页保存提示改为"已保存"；`bridgeAdmission` 旁注明保存后需重新加载插件才生效（该项仍在 `apply` 时读取）。
- 插件卸载时清空模块级的路由缓存与决策记录，重载后不再带出旧实例的数据。

### 变更

- `package.json` 加回 `private: true` 并保留 `publishConfig.access: "public"`（防误发）；发行方式以 GitHub 仓库和本地 tarball 为准，不依赖 npm 发布。
- 两份 README 去掉 npm 徽章，安装说明改为从 GitHub 仓库克隆，或指向本地打出的 tarball。
- 去掉 `dsh.client.immediately`：普通客户端插件不需要占用启动第一阶段。
- 声明 `dsh.manifestVersion: 1`；移除非标准的 `dsh.compatibility` 字段（验证范围改记在 README）。
- `engines.node` 由 `>=20` 提到 `>=22`（代码使用 `AbortSignal.any`，且与 DSH 实际运行环境一致）。
- `locale/*.json` 只保留宿主读取的 `meta`（标题与描述）；设置页文案以 `client.js` 的内联词典为唯一来源，不再两处维护。
- 版本号从 0.2.0 提到 0.2.1。

## [0.2.0] - 2026-11-24

### 新增

- `ask_image` 支持 `path` 参数：直接读磁盘上的图片文件（例如模型自己渲染出来的幻灯片截图），一次调用完成"读文件 → 存附件 → 读图"，不再需要先用内置 `read_image` 把图片导入会话。
- 配置项 `pathImport`（默认 `true`）：关闭后 `ask_image` 只接受会话里已有的图片。
- 新增模块 `lib/import.js`：扩展名与文件签名识别、按部署的字节/像素上限读文件、把附件服务的拒绝码翻成模型可读的句子。
- 新增测试 `test/import.test.js`（22 项），`test/tool.test.js` 补 6 项、`test/config.test.js` 补 1 项；全量 138 项。

### 变更

- `ask_image` 的描述与系统提示段补上"磁盘图片用 `path`"这条路径。
- 读文件走宿主的 `fs` 服务、存附件走 `attachments`，两者在工具执行时惰性获取，不写进插件的 `inject`；缺服务时返回一句可读错误，其它功能不受影响。

## [0.1.1] - 2026-11-23

### 新增

- 只读诊断接口 `GET /plugins/image-to-text/status`：最近 50 次系统提示装配的模型判定（agent、来源、路由、是否纯文本）。

### 修复

- 纯文本子 agent 的首次装配把模型判错（落到部署默认模型）。判定链在"请求头"与"部署默认"之间加入 `agent.options`。
- 装配判定的时机从 `next()` 之前改到之后，优先读内核写进 `assembly.variables` 的当步 `provider/model`。

## [0.1.0] - 2026-11-23

### 新增

- 准入桥：包装 `llm.resolveModelInfo`，给显式纯文本模型补上 `image`，使带图提示能通过准入进入会话。
- `ask_image` 工具：按 `sha256:` 前 8 位或 1 基序号选择会话里的图片，调用已注册的、声明支持图片输入的模型读图并返回文字；`purpose` 参数携带"这一步想知道什么"。
- 系统提示段：仅在当步模型是纯文本时填入，能看图时保持为空。
- 可见性过滤：纯文本路由保留 `ask_image`、隐藏内置 `read_image`；能看图的路由反过来；`tools.guard` 兜底拒绝切模型瞬间的残留调用。
- 配置页：`plugins.row.config`（key `dsh-image-to-text#image-to-text`），含读图模型下拉，选项来自只读接口 `GET /plugins/image-to-text/models`。
- 读图结果缓存（按会话 + 图 + 模型 + purpose + 上限 + 提示词摘要），失败与超时会话内提示，不影响会话继续。
