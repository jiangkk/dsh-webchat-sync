# dsh-webchat-sync 协作指南

这个 DSH 插件把 DeepSeek 网页对话同步到指定工作区。宿主下载全量导出、比对台账并准备过滤包。打开的 DSH 页面把包交给官方导入器，再把结果回报给宿主。排查“同步了但看不到会话”时，先确认流程走到了备包、导入还是记账。

## 行为约束

- 在已授权范围内，自行完成局部、可逆的修改和验证。维护者要求先讨论、先看草案或逐节审阅时，停在约定阶段。
- 改变导入语义、兼容承诺或扩大任务范围前，说明用户会看到什么变化，请维护者决定。例如，把已更新的网页对话再次导入，会在 DSH 中创建第二个会话。
- 按改动选择验证。语法检查只读取入口文件，烟雾测试使用本地样例和模拟响应。DSH 中的“立即同步”会访问真实账号，可能创建工作区、导入会话并写入台账。交付时分别说明本地检查结果和实机观察，标明未验证的环节。
- 运行时台账和归档缓存放在源码目录之外。删除台账会使已有会话重新成为导入候选，工作区里的旧会话仍会保留。排查重复导入时，先查看台账和导入回报。

## 沟通约定

- 先用一两句话给出建议和主要理由。有实质取舍时，说明各选项对会话、工作区或用户操作的影响，以及什么条件会改变建议。
- 诊断时区分已确认的事实、推断和待验证之处。引用具体代码位置、失败断言或可复现的操作步骤。例如，面板出现 `pending` 只能确认宿主已备包；验证导入成功还要看导入器结果，并在目标工作区打开会话。
- 简单问题用文字。需要对照宿主、页面和官方导入器的调用先后时，用时序图标出请求与回报；需要解释状态变化或模块依赖时，再选状态图或组件图。本机可选用 `$excalidraw-vault` 提供可编辑图。

## 修改落点

| 要改的行为 | 从哪里入手 |
| --- | --- |
| 宿主挂载、配置、HTTP 路由、调度器生命周期 | `cordis.patch.yml` 注册宿主插件，`index.js` 定义配置并接入宿主。宿主服务通过 `ctx.get(...)` 获取；保留设置 schema 的可选加载，使缺少该依赖的 profile 仍能挂载插件。 |
| 导出查询、下载或令牌轮换 | `src/host/web.js` 处理网页 API 和错误映射。`src/host/token.js` 每次同步从 DSH 凭证库读取 `DEEPSEEK_CHAT_WEB_TOKEN`，使换令牌后无需重启。 |
| 去重、批次选择、过滤包 | `src/host/ledger.js` 决定选哪些会话；`src/host/sync.js` 的 `buildFilteredArchive` 决定包里放什么；ZIP 条目的读取、复制和写入在 `src/host/zip.js`。 |
| 同步协调、台账持久化和路径 | `src/host/sync.js` 管理待导入批次并处理回报。`src/host/state.js` 通过同目录临时文件和重命名保存台账。默认路径及配置覆盖集中在 `src/host/paths.js`。 |
| 侧栏、面板和页面代传 | 修改 `client.js`。DSH 页面加载器按模块 ID 解析依赖，浏览器代码保持单文件。面板文案同步更新其中的 `EN` 和 `ZH` 字典；插件元数据翻译在 `locale/`，插件图标是 `icon.svg`。 |

## 同步与记账

1. **按网页会话版本去重。** `selectFresh` 用会话 `id` 查台账，用网页 `updated_at` 判断版本。默认 `skip` 跳过已导入会话的更新；`reimport` 允许更新版本作为第二个会话导入。记账时保存该版本的 `updated_at`，以便下次比较。
2. **让过滤索引与包内容一致。** 保留 `manifest.json`，重建 `chat_session_index.json`，随选中会话复制会话文件和附件。源包中没有任何匹配条目的 ID 应列入 `missing`，从过滤索引和待导入名单中剔除。
3. **按导入器的最终结果记账。** 页面通过 `drainPending` 获取待导入包，以 owner 身份向官方接口提交，并从 NDJSON 读取最终 `outcome`。宿主收到 `/complete` 后先核对批次 ID。成功时只记录该批次中未列入 `skipped` 的会话；整批失败时保留待导入包；批次 ID 已失效时忽略回报。面板和后台检查共用同一个进行中的代传，避免同一页面重复提交。
4. **区分会话版本和整包进度，续批不能退回单批。** `maxSessions` 按更新时间从新到旧截取一批；一批导完后 `completeImport` 会调 `stageNextFromCache`，从缓存里的 `export-<stamp>.zip` 接着备下一批，**不重新下载**。`exportStamp` 只在整份导出的新会话全部导完时才推进，推进早了剩余会话就会被永久挡住。三处配套约束缺一不可：`performTick` 在「服务器没有更新的导出包」时也要检查缓存（否则页面丢失、插件重载或批次上限都会造成死锁）；已有待导入包时直接返回 `alreadyStaged`，不重复下载；包里缺条目的会话记为已见，否则每批都会重新选中它。`tests/smoke.mjs` 的 `one archive is consumed in batches…` 与 `a staged package is not replaced…` 锁住这些行为。

## 开发与验证

项目声明支持 Node.js 20+、DSH 0.2.0+，直接运行 JavaScript。沿用两空格缩进、单引号和分号，函数名用 camelCase，常量名用 UPPER_SNAKE_CASE。宿主侧相对 ES import 写明 `.js` 扩展名。仓库没有配置 formatter、linter 或覆盖率门槛。

在仓库根目录执行：

| 检查 | 用途与完成依据 |
| --- | --- |
| `npm run check` | 用 `node --check` 检查 `index.js` 和 `client.js` 的语法。 |
| `npm test` | 用 `node:test` 运行 `tests/smoke.mjs`，覆盖台账选择、ZIP 与过滤包、路径默认值及网页 API 响应。改动相关行为时补对应断言，例如同时检查跳过的会话 ID、过滤后的索引或附件字节。 |
| DSH 实机验证 | 通过 Plugin Manager 添加本目录，配置 `DEEPSEEK_CHAT_WEB_TOKEN`，保持页面打开。在面板点“立即同步”，确认预期会话出现在目标工作区并能打开。涉及附件时，选带附件的会话核对。 |

## 发布与上架

1. **发布 npm**：`private` 已移除，`publishConfig.access` 是 `public`。改完版本号后 `npm publish`（需要先 `npm login`）。市场索引的 `source` 是 `{type:'npm'}`，没上 npm 就不会出现在 Discover 里。
2. **市场收录**：仓库根目录的 `market-entry.yml` 是给 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的条目。复制成对方的 `data/plugins/jiangkk__dsh-webchat-sync.yml`，PR 只提交这一个文件；官方 Discover 索引和 dsh-market 都由这份列表生成。拷贝时去掉文件里的注释——提交的 YAML 就是数据，注释会跟着进去。
3. **展示素材**：`assets/icon-180.png` 是市场卡片用的位图（市场不收 SVG，且要求 GitHub 托管，所以条目里用 raw 链接）；`icon.svg` 仍是插件自身的矢量图标。两者是同一个标记，改一个就要同步另一个。
4. **详情页**：`docs/DETAIL.md` 与 `docs/DETAIL.zh.md` 各自只有一行图片，正文写在 `locale/*.json` 的 `meta.description` 里，别在详情文档里另起章节。`docs/preview.svg` 必须自包含：不能有 `<text>`、`<script>`、`<style>`、远程资源，明暗主题下都要能看。

## 文档与提交

- 安装、凭证、配置和已知限制见 [README.md](README.md)。英文流程说明见 [docs/DETAIL.md](docs/DETAIL.md)。行为变更时同步更新受影响的章节，包括英文说明里关于批次上限和续批的描述。
- 当前检出没有可用的 Git 历史。提交标题用祈使句概括行为变化，例如 `Preserve attachments in filtered archives`。PR 写明行为变化、验证结果并关联已有 issue；面板有可见变化时附截图。