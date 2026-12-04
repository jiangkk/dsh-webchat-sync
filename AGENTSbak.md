# dsh-webchat-sync 开发笔记

写给以后改这个插件的人（包括我自己）。**动手之前先读这一页**，下面每一条都是踩过坑才写下来的。

## 这个仓库是什么

一个把 chat.deepseek.com 的历史对话定时同步进 DSH 工作区的插件，外加一个全屏浏览面板。

它分成两半，互不依赖：

- **host 半边**（`index.js` + `src/host/`）：查导出状态、下载、去重、过滤、记账、暴露 HTTP 路由。
- **client 半边**（`client.js`）：侧边栏按钮、全屏面板、把过滤包代传给官方导入接口。

## 硬约束（违反会静默失败或直接坏）

### 1. 纯 JavaScript，没有构建步骤

`node --check` 就是语法门，测试用 `node:test`。不要引入打包器、TypeScript 或测试框架。

### 2. 不能 import `@deepseek-ai/*`

插件是 `link:` 安装的，Node 从仓库真实路径往上找依赖，而官方包在 `app.asar` 里。**静态 import 和运行时 `import()` 都会 `ERR_MODULE_NOT_FOUND`**，`schemastery` 也一样；`.ts` 源码还会被类型擦除拒绝（`node_modules` 下不支持）。

所以：**永远不要在这个包里写裸 `@deepseek-ai/...` 的 import**，需要宿主能力就用 `ctx.get('服务名')`。

（唯一的例外是 `client.js` 里对 `dsh-client-ui-primitives` 的 `require`，见第 6 条。）

### 3. 官方转换器拿不到，所以导入走页面

`importDeepseekChatExport` **没有**从 `@deepseek-ai/dsh-deepseek-chat-import` 的包根导出（根导出只有三个错误类和服务类），内部模块又解析不到。复制源码也绕不过第 2 条。

因此导入是**接力**，不是本插件直接调用：

1. host 过滤出小包，写进缓存，发布 `status.pending`
2. host 用 `GET /plugins/dsh-webchat-sync/api/pending/archive` 把字节给页面
3. 页面以 owner 身份 POST 给官方路由：

   ```
   POST api/deepseek-chat-import/archive?workspaceId=<id>
   content-type: application/octet-stream
   body: <zip 字节>
   ```

4. 官方返回 `application/x-ndjson`：若干 `{type:'progress',done,total}`，最后一行 `{type:'outcome',outcome:{ok,value|error}}`
5. 页面把 `{id, ok, skipped[]}` 回报到 `POST /plugins/dsh-webchat-sync/api/complete`，host 推进台账

**代价**：导入需要页面开着。所以 `sidebar.session.action` 那个常驻按钮每 5 分钟排空一次待导入包。

### 4. `schemastery` 必须懒加载

它在某些 profile 里能解析、某些不能。静态失败会让整个 row 静默不挂载（日志只有一行 warning，界面毫无反应）。现在用 `await import()` 包在 try 里，失败只是没有设置项。

### 5. 运行时绝不往插件目录写文件

这个包是 `link:` 到源码仓库的：写进去会脏 `git status`、升级被覆盖、`files` 字段对 linked 目录还不生效。所有运行时数据都在 `~/.dsh` 下（见下表）。

### 6. client 端可以用宿主 primitives，但必须带降级

图标手绘过一版，在 14px 下糊成一条断线。现在用宿主的 `IconRefreshOutlineRegular`，但整个 `require` 包在 try 里、取不到就退回内联 SVG——**图标缺失可以，抛异常会白掉整个槽位**。

### 7. 所有可见文案走 locale

`client.js` 里的 `ZH` / `EN` 是基线，其余语言用 `{...EN}` 再覆盖关键条目。少一个 key 就会把原始 key 显示给用户。

### 8. `dsh.client.inject` 只能列真实存在的包名

`dsh-client-ui-slots`、`dsh-client-store` 是虚拟模块，没有独立包，写进 inject 会解析失败。

## 数据落点

| 内容 | 位置 | 由谁维护 |
|---|---|---|
| 同步台账 | `<harness home>/dsh-webchat-sync/state.json` | `src/host/state.js` |
| 归档缓存 | `<harness home>/dsh-webchat-sync/cache/` | `src/host/paths.js` |
| 网页令牌 | DSH 凭证库的 `DEEPSEEK_CHAT_WEB_TOKEN` | `src/host/token.js` |
| 导入的会话 | 配置的工作区目录 | `src/host/sync.js` |

台账是**普通 JSON 文件**，不是 `ctx.storageDomain`：域是一张通过宿主服务打开的记录表，而这里只有一个整体 blob，写文件更简单也没有额外依赖。删掉 `state.json` 就等于强制全量重来。

## 关键数字与节奏

- 单次导出：约 55 MB / 1500 条目 / 服务端耗时约 4 分钟
- 过滤后：200 个会话约 12–13 MB（含图片）
- 同步间隔：6 小时；启动后 8 秒跑第一次
- 页面排空间隔：挂载后 5 秒一次，之后每 5 分钟
- 面板状态轮询：20 秒
- 缓存保留：每类文件最新 2 个
- 待导入包有效期：1 小时，过期后下次 tick 重新生成

## 已知短板

**一个导出包只吃一批。** `markSynced` 无条件推进 `exportStamp`，于是同一份导出里剩下的会话要等网页下次重建导出（约每周）才能继续。结果是最多每周推进 `maxSessions` 个。

正确做法：导入完一批后，如果缓存里那份导出还有没吃掉的会话，直接读缓存继续 stage 下一批，全部吃完才推进 `exportStamp`。

## 测试

`npm test` 跑 `tests/smoke.mjs`。覆盖：台账 diff 规则、zip 读写往返、过滤包构造、路径默认值、API 客户端的错误码映射。

集成部分（真的写会话、真的建工作区）只能对着运行中的应用验证，不要在这套测试里 mock 出一个假的 DSH。