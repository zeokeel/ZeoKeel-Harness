# 技能优先：提示词路由段与工具错误纠正

## 背景

2026-12-01 的现场会话里，技能已安装、`skill({name})` 也能成功加载，但整份会话日志
（27 条用户消息）**没有一条**技能目录消息。上游 `dsh-tool-skill` 只在
`ctx.skills.snapshot()` 报 `complete === true` 时发布 `<available_skills>`；发现不完整
（watcher 启动失败等）时静默不发布。模型因此从来不知道有哪些技能，只能直接命中每轮
都在工具表里的 MCP 工具；`policy.read` 再回一句「暂不支持抽取 .png 格式的正文」，模型
把这句能力边界当成结论复述出去。

上一轮尝试只在技能描述上做文章（改 description / 填 whenToUse），解决不了这个问题：
目录根本没到模型手里。

## 决定

1. **宿主侧新增 `desktop-skill-routing` 行**（`dsh-plugin-desktop/skill-routing`），把发现到的
   技能摘要渲染成系统提示里的路由段：
   - **不以 `complete` 为门槛**，只从摘要渲染；同时把 incomplete 记成一条 warning，
     让上游的静默失败可观测；
   - 每条 hint 优先 `whenToUse`（上游目录故意不带这个字段），缺省用 description；
   - 规则可执行：命中用途先 `skill` 再取数；工具报「不支持/无正文/空结果」不是结论；
     单数字可直接取；表只是索引，正文必须加载；
   - `interpolate: false`：技能描述里的 `{{…}}` 不能把整次提示词组装弄挂。
2. **MCP 工具错误现场追加纠正**：`mcp__*` + `isError` 时在结果末尾追加一条固定文案，
   并按工具名 token 最多点名 2 个"可能相关"技能；成功结果、非 MCP 工具、关闭开关时不动。
3. **服务端文案同步**（RBAC `mcpdocsrv`）：`policy.read` 等工具的描述与错误文本明确写出
   「这不是文档不可读的结论，应转本地提取或请用户提供可读格式」。

### 2026-12-07 追加决定（现场反馈：只给目录仍然不跑技能）

v2.11.9 上线后复测：目录消息与路由段都在，但默认模型（flash + reasoningEffort=off）仍然
直接调用 MCP 数据工具，整份会话没有一次 `skill` 调用。结论是"提示词里写规则"对这类模型
不够，必须把技能送到模型面前、并让跳过技能变成一次可纠正的失败。追加三条：

4. **业务人格覆盖**：桌面组合把上游 `system-prompt.personaPrefix`（"You are a coding
   agent …"）覆盖为企业工作助手，并把"业务问题先加载技能再取数"写进第一段。公开仓写
   产品名，渠道/OEM 品牌由私有身份插件在组装阶段替换。
5. **命中即自动加载**：按技能 `whenToUse` 的 `触发词：…` 约定匹配最新用户请求，命中时
   由宿主在 `agent/pre-step` 直接注入 `<skill_content>`（`skill-invocation` 用户消息）；
   每会话每技能一次、历史去重，模型不需要自己决定加载。
6. **有界 deny-once**：命中但本回合尚未加载时，`tools/pre-execute` 拦下第一个 `mcp__*`
   调用并返回"先 `skill({name})` 再重试"的可执行纠正；每回合最多 1 次（`maxDenials`
   可调、`require` 可放宽），超限放行，不会把会话卡死。`autoLoad`/`enforce` 均可配置
   关闭，`enabled: false` 整体回退。

## 不采用的方案

- **只在技能描述上继续加词**：模型看不到目录时无效；目录存在时也只能提升概率。
- **无界工具调用前硬 deny**：需要工具→技能的映射表、误伤面大，且会卡死空转模型。
  2026-12-07 改为**有界**版本：只在触发词命中且未加载时拦 1 次/回合，纠正后放行；
  映射表只用于 `require` 模式（默认关闭）。
- **无匹配也 deny**：只问一个现成数字的请求不该被拦；默认 `enforce: deny-once` 只在
  请求本身命中技能时生效。
- **改 pinned 上游子模块**：`complete` 门槛属上游代码，本仓不改。
- **修改 `dsh-tool-skill` 自身**：同上；本实现是并行的、不依赖目录存在的路由来源。

## 边界

- 技能摘要来自管理员安装的文件，只当数据渲染（转义、限长、限条数），不是指令。
- 发现不完整时表可能少几个 provider 的技能；按名加载不受影响，且 warning 会点名计数。
- 预热最多 1.5s；超时走空表，不拖慢建会话。
- `enabled: false` 或删除该行即整体回退；无数据/协议迁移。

## 验收

- 定向 vitest：`render`（whenToUse/转义/预算/locale/过滤）、`prompt`（complete:false 仍出表、
  工具不可见不出表、关闭不出表、`{{…}}` 不炸）、`nudge`（只对失败的 MCP 结果追加且幂等）。
- 变异：把 `if (!snapshot.complete) return` 加回实现，`complete:false` 用例必须变红。
- 桌面单包门禁与 mcpdocsrv 全量 Go 测试见 `changes/2026-12-03-skill-routing.json`。
- 行为验收（2026-12-07 收紧）：主会话 12 条真实业务问法 >=10 条首动作是 `skill`，
  且每个 MCP 数据工具调用之前对应技能必须已加载（发布后人工记录，见
  `changes/2026-12-07-skill-first-enforcement.json`）。
