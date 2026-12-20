# 循迹 · Callgraph Review

**调用图引导的 Java Git Diff 审查工具** —— 把 diff 放回调用链里，按影响半径决定先看什么。

纯本地静态分析 · 不联网 · 不调用 LLM · 支持 Windows 桌面版（便携 exe）、本地 Web 与 CLI

![审查视图](docs/screenshots/graph.png)

## 它解决什么问题

普通的 diff 只告诉你「哪几行变了」，却不容易回答审查时最关心的问题：**这个改动会影响谁、谁会调用它、它又依赖了哪些没改但必须一起看的方法？**

循迹针对 Java 仓库：读取 `base` 与 `changed` 两个分支之间的变更，用 tree-sitter 解析变更前后的源码并构建方法级调用图，然后从每个变更方法出发反向追溯上游调用方（默认 2 跳）、保留它调用的下游方法，把节点、边和代码差异组织成一张可交互的调用图，让审查者沿着调用链逐层查看。

- **不需要**编译工程、配置 classpath 或安装 Java 工具链；只需要 Git 仓库和源码。
- **不修改**工作区文件；只写入 `<仓库>/.review-graph/bundle.json` 与 `<仓库>/.git/rgraph-cache` 快照缓存。
- 分析结果确定、可复现：canonical JSON + `inputHash` / `configHash`。

## 核心能力

| 能力 | 说明 |
|---|---|
| 变更感知的调用图 | 节点 = 变更集 ∪ 上游调用方反向闭包（默认 2 跳）；共享汇合点只绘制一次，调用环与「仅并集出现的叠加环」分开标注 |
| 折叠与渐进展开 | 上游入口默认按计数折叠（K=2），点击计数桶展开；「全部入口」一键展开；可见节点超预算（260）自动降折叠深度并提示 |
| 调用解析置信度 | 每条边标注 `EXTRACTED`（源码可直接确定）/ `INFERRED`（按注册表、类型线索推断）/ `AMBIGUOUS`（多候选动态分发），悬停可看解析策略 |
| 可解释的诊断 | 不建边的情况写入诊断（未解析调用点、字段初始化器内调用、语法错误等），顶栏徽标展开可定位到具体调用点与原因 |
| 三种 Diff 视图 | Unified / Before / After；整行底色表示行级变化，行内 token 级 `<del>` / `<ins>` 标出真正改动的片段 |
| 上下文节点源码 | 未变更的上游/下游节点也能在抽屉里查看只读源码（来自快照缓存，校验文件哈希） |
| 排除规则与影响预估 | `asUpstream` / `asChanged` 两个独立开关 + glob 模式；配置抽屉支持增删改、实时预估「会隐藏哪些调用方 / 变更对象」，应用后立即重算 |
| 会话级临时展开 | 被排除的上游调用方、变更对象可在本次会话临时显示，不改配置文件；「临时显示 / 临时展开」与生效配置明确区分 |
| 孤立变更区 | 没有图内调用关系的变更方法单独列出并说明原因，不混进调用图 |
| 多种形态 | Windows 便携 exe（Electron，启动后选择仓库与 base / changed 分支再分析）、本地 Web、CLI |

## 界面预览

| 选择仓库与分支（桌面版） | 变更抽屉：Unified diff 与行内高亮 |
|---|---|
| ![启动页](docs/screenshots/launcher.png) | ![变更抽屉](docs/screenshots/change-diff.png) |
| **排除规则与影响预估** | **调用图** |
| ![排除规则](docs/screenshots/config-rules.png) | ![调用图](docs/screenshots/graph.png) |

## 快速开始

### 方式一：Windows 便携版（推荐）

1. 从 [Releases](https://github.com/muyistarsky/xunji/releases/latest) 下载 `XuJi-Callgraph-Review-<版本>.exe`（或按下方「开发与构建」自行打包）。
2. 双击启动，进入「选择仓库，开始审查」页。
3. 选择仓库（输入路径或点「选择文件夹…」），工具会读取分支列表并给出默认选择：`changed` 为当前分支，`base` 优先 `main` / `master` / `develop` 等主干；可以随时在下拉框里改选或点中间按钮对调。
4. 点击「开始分析」，完成后自动进入审查视图。顶栏的「切换仓库」可随时回到选择页；「最近分析」会记住历史仓库与分支组合。

> 便携版无需安装，运行时会解压到系统临时目录；需要机器上有 `git` 命令（用于读取对象与分支）。首次分析大仓库可能需要数秒到数十秒，期间可取消。

### 方式二：从源码运行（Web 视图）

环境要求：**Node.js >= 22**、**Git**（`git` 在 PATH 中）。

```bash
npm install
npm run build

# 生成演示仓库 → 分析 → 启动本地视图
npm run demo:repo
npm run demo:analyze
npm run demo:serve
# 浏览器打开 http://127.0.0.1:4173
```

`demo:repo` 会在 `.tmp/checkout-api` 生成演示仓库 `acme/checkout-api`：`main` 为基线、`feat/coupon-stack` 为变更分支，覆盖方法修改 / 新增 / 删除、调用环、孤立变更、动态分发推断、排除规则生效等场景。

### 方式三：桌面版开发模式

```bash
npm run desktop:dev   # 构建后以 Electron 启动
```

前端单独调试：`npm run dev:web`（Vite 开发服务器，代理到 4173 端口的本地服务）。

## 使用 CLI

```bash
# 分析两个分支（A...B 表示以 merge-base 为 base，适合 PR / 特性分支审查；A..B 表示直接比较两个提交）
npx rgraph analyze --repo <仓库目录> --range main...feat/coupon-stack --out <bundle.json>

# 打开审查视图
npx rgraph serve --bundle <bundle.json> --port 4173
```

`analyze` 选项：

| 选项 | 说明 |
|---|---|
| `--repo <dir>` | 必填，Git 仓库目录 |
| `--range <range>` | 必填，`A...B`（三点，merge-base）或 `A..B`（两点） |
| `--config <path>` | 配置文件路径（相对仓库根，默认 `.review-graph.yml`；不存在时使用默认空配置） |
| `--out <path>` | bundle 输出路径，默认 `.review-graph/bundle.json`；`-` 表示写到 stdout |
| `--exclude-upstream-glob <glob>` | 追加到 `exclude.asUpstream`，可重复 |
| `--exclude-changed-glob <glob>` | 追加到 `exclude.asChanged`，可重复 |
| `--no-progress` | 不输出阶段进度 |

`serve` 选项：`--bundle <path>`（必填）、`--port`（默认 4173）、`--host`（默认 127.0.0.1）、`--repo <dir>`（快照缓存所在仓库，默认从 bundle 位置推断）。

## 审查视图怎么读

**节点**：修改 = 琥珀色，新增 = 绿色，删除 = 红色虚线，上下文（未变更）= 灰白。右上角标签区分「入口」「汇合点」「调用环」「临时展开」；新增节点在右上角显示 `+新增`。

**边**：实线表示已有调用，绿色为新增调用，红色虚线为已删除调用；标签如 `+ 新增`、`− 已删除`，并叠加 `推断`（紫色点线，INFERRED）、`多候选`（AMBIGUOUS）、`↻`（环上边）。悬停可看完整说明（含解析策略）。

**折叠与边界**：

- `⋯ N 个上游入口`：被折叠的入口组，点击展开。
- `排除 N 个上游 · 展开` / `N 个上游被排除 · 展开`：被 `asUpstream` 规则挡住的调用方，点击在本次会话临时展开为入口。
- 展开后出现 `收起 N 个入口`，可回到计数桶形态。

**侧栏三个页签**：

| 页签 | 内容 |
|---|---|
| 变更 | 图内变更方法，按文件分组；`asChanged` 排除的对象单独成卡，可「临时显示」 |
| 入口 | 已展开 / 折叠中 / 被排除的上游调用方；点被排除项可直接临时展开 |
| 孤立 | 没有图内调用方的变更方法与非方法变更，按文件分组；临时显示的排除对象也列在这里 |

**抽屉**：

- 点变更节点或变更条目：查看方法签名、调用方统计、三视图 diff、上下游关系（可跳转到相邻节点）。
- 点上下文节点：查看该节点未变更的源码（只读）。
- 点入口节点：高亮从入口到变更方法的完整路径，底部高亮条显示路径上的变更数与边数。
- 顶栏「排除规则」：编辑草稿并实时查看影响预估；「复制 YAML」把草稿导出到剪贴板，持久化请写入仓库的 `.review-graph.yml`，界面上的修改不会自动改写仓库文件。
- 顶栏诊断徽标：按严重级别列出诊断及具体调用点。

## 配置文件 `.review-graph.yml`

```yaml
version: 1
exclude:
  # 命中这些文件的上游方法，不再作为入口向上追溯（若它本身是变更方法，仍作为变更对象出现）
  asUpstream:
    enabled: true
    patterns:
      - src/test/**
      - "**/*Test.java"
  # 命中这些文件的变更对象不进入方法图（侧栏「被排除」卡片里可临时显示）
  asChanged:
    enabled: true
    patterns:
      - "**/generated/**"
view:
  upstreamDepth: 2   # 上游追溯深度：1–3，默认 2
```

- 模式是相对仓库根的 POSIX 路径 glob，大小写敏感；`*` 不跨目录，`**` 匹配任意层；不支持 `!` 否定。
- 一个 `enabled: false` 的规则组等价于该组没有模式。
- 未知键、空模式、非法深度、YAML 语法错误都会报带行号的配置错误；配置文件不存在时使用默认空配置。

## 工作原理

```
git 范围解析 (base...changed)
   ↓  变更文件 / hunks；读取 base、head 两棵 Java 源码快照
tree-sitter 解析 Java
   ↓  类型、方法、字段、调用点
调用解析（作用域查找、重载消解、继承/接口分派、字段与局部变量类型、注册表推断…）
   ↓  边 + 置信度 + 策略标签 + 诊断
跨快照方法匹配（重命名、重载、参数变化仍为同一节点）
   ↓
图构建：节点 = 变更集 C ∪ 上游反向闭包 R；孤立变更 C_iso；真实环 / 叠加环
   ↓
视图模型：排除规则、折叠桶、会话展开、预算控制、变更列表、统计与诊断汇总
   ↓
本地只读 HTTP API（/api/bundle /api/view /api/preview /api/source）+ React 界面
```

- **桌面版**：Electron 主进程启动本地只读服务并打开窗口；用户选仓库与 `base` / `changed` 后，以子进程运行分析工作进程，完成后把 bundle 热载入服务，页面自动进入审查视图。
- **折叠预算**：默认折叠深度 K=2；当可见节点预计超过 260 时自动降为 K=1 并在图上提示。
- **合并环**：`base` 或 `head` 单侧快照里存在的环标记为环成员；只在两侧并集里成立的环标注为「叠加环」。

## 项目结构

```text
review-graph/
├─ src/
│  ├─ core/                 # 与分析无关界面的核心库
│  │  ├─ java/              # tree-sitter Java 解析、类型/方法索引、调用解析与置信度
│  │  ├─ git.ts             # Git 对象读取、变更文件、hunks、快照缓存
│  │  ├─ diff.ts tokens.ts  # 行级 diff、行内 token 级差异、Java 语法着色
│  │  ├─ matcher.ts         # 跨快照方法匹配（重命名 / 重载 / 签名变化）
│  │  ├─ scc.ts             # Tarjan 强连通分量、成环检测
│  │  ├─ glob.ts config.ts  # glob 校验、.review-graph.yml 解析 / 校验 / 序列化
│  │  ├─ analyze.ts         # 分析流水线：bundle 组装、缓存、进度
│  │  ├─ view.ts            # 视图模型：排除规则、折叠、环、孤立、影响预估
│  │  ├─ canonical.ts       # 规范化 JSON 与稳定哈希
│  │  └─ types.ts           # 数据契约（bundle / view model 等）
│  ├─ cli.ts                # rgraph analyze / serve
│  ├─ server.ts             # 本地只读 HTTP 服务与静态资源托管
│  ├─ electron/             # 桌面壳：主进程、preload、分析工作进程、共享类型
│  └─ web/                  # React 19 界面：App、布局算法、画布、三类抽屉、启动页
├─ tests/                   # vitest 单元测试（6 个文件）
├─ scripts/make-demo-repo.mjs  # 演示仓库生成器
├─ build/                   # 应用图标（packaging 资源）
├─ docs/screenshots/        # README 截图
├─ 设计方案.html / 交互原型.html  # 方案设计与可交互原型
└─ package.json             # 脚本、依赖与 electron-builder 配置
```

## 开发与构建

```bash
npm run typecheck     # tsc --noEmit
npm test              # vitest（6 个测试文件 / 88 项）
npm run build         # 编译 core / cli / server / electron + 构建前端到 dist/
npm run desktop:dev   # 构建并以 Electron 启动
npm run dist:win      # 打包 Windows x64 便携 exe 到 release/
```

- 单元测试覆盖：Java 解析与调用解析、diff 与行内 token、glob 与配置校验、方法匹配 / SCC / canonical 哈希、视图模型（折叠、排除、临时展开、环、孤立、预算、影响预估）、服务端 API（含 `/api/source` 哈希校验与错误处理）。
- 打包使用 electron-builder（portable 目标），原生模块 `tree-sitter` 与 `tree-sitter-java` 通过 `asarUnpack` 解包随包分发。
- 界面截图可用任意 Playwright/截图工具从演示仓库生成。

## 已知边界

- **仅 Java**：解析基于 `tree-sitter-java`；纯静态分析，不调用 `javac`、不读 classpath 或字节码。JDK 与第三方库的调用不建边，也不产生诊断噪音。
- **动态调用不建边**：反射、动态代理、`ServiceLoader`、`var` 无法推断类型的接收者等，会记录到 `unresolved-call-sites` 诊断并注明原因。
- **调用点不在方法内**：字段初始化器里的调用记为 `call-site-outside-method`（没有宿主方法，不建边）。
- **多候选分派**：接口/抽象类的多个实现共享调用点时标记为 `AMBIGUOUS`；局部变量或字段类型只有唯一实现时可确定为 `EXTRACTED`。
- **Record**：只抽取显式声明的方法（含紧凑构造器）；嵌套空 record 不合成隐式构造器。
- **历史不相关 / 浅克隆**：无法计算 merge-base 时会提示 `git fetch --unshallow` 或改用两点范围。
- **平台**：桌面版目前只配置了 Windows x64 便携 exe，其它平台可沿用 Electron 代码在 `package.json` 的 `build` 中扩展。
- **规模**：可见节点超过 260 时自动把折叠深度降到 1；超大仓库首次分析耗时取决于 Java 文件数量。

## 设计文档

仓库根目录保留了两份前期设计文档，可直接用浏览器打开：

- `设计方案.html`：问题定义、数据模型、分析算法、视图规则与接口设计。
- `交互原型.html`：界面与交互原型（可交互）。

## 许可证

当前尚未添加开源许可证文件；如需开源发布，请先补充 `LICENSE`。
