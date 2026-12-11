# dsh-claude-bridge-sync

DeepSeek Harness 的 Claude Code 桥接插件——**同步重写版**。

直接读 `~/.claude`，不复制、不软链、不迁移：

| 内容 | 来源路径 |
|---|---|
| 记忆 | `~/.claude/projects/<项目>/memory/*.md` |
| 技能目录 | `~/.claude/skills/<名字>/SKILL.md` |
| 全局规则 | `~/.claude/CLAUDE.md` |

> 项目级 `CLAUDE.md` / `AGENTS.md` **不需要这个插件**——dsh 自带的
> `@deepseek-ai/dsh-agent-instructions` 原生就认，上限 64 KB。

---

## 为什么要有这个 fork

上游 [`dsh-plugin-claude-bridge@0.1.1`](https://github.com/YYTbit/dsh-plugin-claude-bridge)
最后更新于 2026-08-14，只测到 dsh `0.1.0-rc.6`。在 0.2.x 上有两个 bug。

### Bug 1：异步 provider 导致崩溃

上游把 prompt provider 写成了 `async` 函数：

```js
text: async () => { ... }   // 返回 Promise
```

而 dsh 0.2.x 的类型是：

```ts
readonly text: string | ((context: AssembleContext) => string);
//                              ↑ 同步返回 string
```

Promise 被当成字符串交给装配器，第一次 `.indexOf()` 就炸：

```
dsh: UNKNOWN: text.indexOf is not a function
```

本包把三个 provider 全部改成同步。读盘本来就是毫秒级，没有异步的必要。

### Bug 2：项目路径编码差一个连字符

上游先删掉冒号、再替换分隔符，`C:\dev\app` 会变成 `C-dev-app`。

但 Claude Code 的真实规则是 **每个非字母数字字符各换一个连字符**：

```
C:\dev\app  →  C--dev-app
              ↑ 冒号和每个反斜杠各自算一个
```

差这一个连字符，记忆目录永远找不到——**而且不报错，静默返回空**。
这是最坑的地方：插件看起来在工作，只是什么都不记得。

### Bug 3（新增修复）：所有记忆被识别成同一种类型

`metadata` 是嵌套 YAML，扁平化后长这样：

```
node_type: memory type: user originSessionId: ...
```

上游的正则 `/type:\s*(\w+)/` 会先匹配到 **`node_type: memory`** 里的 `type: memory`。
结果所有记忆的 `type` 都是 `memory`，排序完全失效，退化成按文件名的字母顺序。

本包加了边界锚定 `/(?:^|\s)type:\s*(\w+)/`，`node_type` 里的 `type` 不再误命中。

### 改进：分层注入，别让工具笔记挤掉身份描述

一个扁平的字数上限，饿死的总是排在后面的条目。真实场景里，
`user` 类型的身份画像排在最后，第一个被截掉——agent 表现得像个陌生人。

现在按两层渲染：

| 层 | 类型 | 处理 |
|---|---|---|
| 核心层 | `user`、`feedback` | **全文注入，永不截断** |
| 索引层 | `project`、`reference`、其他 | 只给 `name` + `description` 一行 |

完整记忆仍在磁盘上，agent 需要时可以自己读文件。

排序优先级也相应改成 `user > feedback > project > reference`——
**先记住用户是谁，再记住怎么跟他说话，最后才是项目细节。**

---

## 安装

### 方式一：从 GitHub 克隆后按本地路径添加

```bash
git clone https://github.com/gehuhu/dsh-claude-bridge-sync.git
```

然后在 dsh 里添加这个目录的绝对路径：

```bash
# 命令行
dsh plugin --profile <profile> add "/绝对/路径/dsh-claude-bridge-sync"

# 桌面版
# 侧边栏「插件」→「添加插件」→ 粘贴上面的本地绝对路径
```

### 方式二：如果 dsh 支持 git 源

```bash
dsh plugin --profile <profile> add "github:gehuhu/dsh-claude-bridge-sync"
```

（取决于你的 dsh 版本是否实现了 git 协议支持；不支持就用方式一。）

---

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: claude-bridge-sync
  config:
    maxMemoryBytes: 32000   # 索引层的字符预算，按字符算
    maxSkills: 30           # 技能目录最多列多少条
    projectKey: my-project  # 一般不用写，默认按 cwd 推算
    enableMemory: true
    enableSkills: true
    enableGlobalInstructions: true
```

### `maxMemoryBytes` 怎么算

- **只限制索引层**，核心层（`user` + `feedback`）不受此限制
- 按**字符**计，不按字节
- 中文大约 1 字符 ≈ 0.7 token

参考量级：48 条记忆（核心 23 条 + 索引 25 条）总渲染约 21000 字符，
`32000` 有充足余量。如果记忆条数涨到几百，可以降到 `12000` 左右，
只保留核心层全文 + 最重要的索引行。

### 项目路径不用手填

`projectKey` 默认由 `process.cwd()` 按 Claude Code 的规则推算。
只有 dsh 的工作目录和 Claude Code 里不一致时才需要手动指定。

---

## 验证是否生效

在 dsh 里问一个只有记忆里才有答案的问题，比如：

> 我的记忆库里最喜欢用什么颜色？

如果答得出来，说明注入正常。答不出来，按顺序查：

1. `~/.claude/projects/<编码后的项目路径>/memory/` 目录存不存在
2. 目录里是不是有 `.md` 文件（空目录也是静默失败）
3. `projectKey` 编码对不对——两个连续字符之间必须各占一个连字符

---

## 注意

- 记忆**每次请求都重新读**，改了 md 下一轮就生效
- 内容越大，每轮输入 token 越多
- 插件代码以你的完整用户权限运行，装之前先读一遍 `index.js`
- 这是本地插件，不会自动更新。上游或 dsh 更新后可能需要跟进

---

## License

MIT
