# dsh-time-sense

DeepSeek Harness（DSH）的本地时间插件（Host 插件 + `time` skill）。默认在对话开始时注入一次两行以内的时间上下文（默认从 HTTPS 官方授时网站获取时间，不依赖本机时钟），并在调用联网搜索/网页工具后追加一次时间确认；同时提供确定性的时间计算工具，在同一步中去掉 DSH 内置 `time-context` 的时间提醒，避免重复输出。

仓库：https://github.com/xh422/dsh-time-sense

## 功能

- **对话开始时间上下文**（追加在消息尾部，不改动系统提示词前缀，默认每个对话只注入一次）：当前本地时间、IANA 时区、UTC 偏移、星期；对话已持续时间、距最近用户消息时长、距上一步活动时长。当前时间来自官方授时（或配置的来源）；「已过多久」按时钟差计算，即使设备绝对时间不准也不会被放大。
- **联网搜索时间确认**：调用 `web_search`、`web_fetch` 或 `browser_*` 工具后追加一条时间确认（同一模型步内只追加一次），联网搜索时不会沿用过期时间；可通过 `confirmOnWeb: false` 关闭或用 `webSearchTools` 自定义工具名单。
- **官方授时（1.1.0 新增）**：默认 `timeSource: official`，从 HTTPS 官方授时网站（默认国家授时中心 `https://www.ntsc.ac.cn/`，可配置多个 URL）读取时间，不依赖本机时钟。优先解析响应体 JSON/纯文本中的时间，其次使用 HTTP `Date` 响应头。结果缓存 `cacheTtlMs`（默认 10 分钟），缓存有效期内用单调时钟推进；失败后退避重试，并发刷新合并为一次。`fallbackMode: strict`（默认）在拿不到官方时间时明确报错、拒绝回退本机时间；`downgrade` 降级为本机时间并标注「本机时钟（未校准）」；`timeSource: device` 直接使用本机时间并标注未校准。
- **确定性工具**：
  - `time_now(timeZone?)`
  - `time_convert(time, fromTimeZone, toTimeZone)`
  - `time_diff(start, end, timeZone?)`
  - `date_add(base, amount, unit, timeZone?)`
  - `time_parse(text, timeZone?)`（支持今天/明天/后天/昨天/前天、本周/下周/下下周+星期X、N天/小时/分钟/秒后或前、上午/下午/晚上 N点(半|N分)、HH:mm、ISO 8601）
  - 以上工具中，`time_now` 与 `time_parse` 的相对时间来自官方授时（或配置的来源），结果含 `timeSource`、`calibrated`、`syncedAt`、`sourceUrl`、`warning` 等字段。
- **状态持久化**：通过 `sessionProjections`（key `dshTimeSense`）从会话日志重建，重启/恢复会话后对话开始时间与最近用户消息时间仍正确。
- **去重**：默认过滤内置 `time-context` 消息（`dedupeBuiltin: true`）。若你停用了内置去重，可与内置时间提醒并存但会重复显示时间。
- **配套 skill**：插件加载时通过 `skills` 服务注册 `time` skill（无需手工复制到 `~/.dsh/skills`）。

## 配置

在 `C:\Users\admin\.dsh\profiles\desktop\cordis.patch.yml` 中按 `id: dsh-time-sense` 覆盖：

```yaml
- id: dsh-time-sense
  name: '@local/dsh-time-sense'
  config:
    timeZone: Asia/Shanghai       # 任意 IANA 时区名
    contextMode: once             # once=每个对话只注入一次；every-step=每个模型步；interval=按 refreshIntervalMs 间隔
    confirmOnWeb: true            # 调用联网搜索/浏览器工具后追加一次时间确认
    webSearchTools:               # 会触发时间确认的工具名
      - web_search
      - web_fetch
    refreshIntervalMs: 600000     # 仅 contextMode: interval 时生效
    use24Hour: true              # 24 小时制
    chineseWeekday: true         # 中文星期（false 为英文星期）
    showElapsed: true            # 是否显示时长行
    dedupeBuiltin: true          # 去掉同一步内置 time-context 提醒
    refreshOnNewUserMessage: false # 仅 every-step / interval 模式有效
    refreshOnMinuteBoundary: false # true 时分钟边界也重新采样
    timeSource: official        # official=官方授时；device=只用本机时间（会标注未校准）
    officialTimeUrls:
      - https://www.ntsc.ac.cn/  # 可配置多个 HTTPS 授时地址，按顺序尝试
    officialTimeoutMs: 3000     # 单个地址超时（毫秒）
    cacheTtlMs: 600000          # 官方授时缓存有效期，默认 10 分钟
    fallbackMode: strict        # strict=拿不到官方时间就报错；downgrade=降级本机时间并标注未校准
```

配置保存在 profile 的用户补丁层，插件/DSH 更新不会覆盖。

## 安装（本地开发包）

在 DSH 中通过 `plugin_manager` 以绝对路径安装本目录（bundle 包），或使用 DSH CLI：

```bash
dsh plugin --profile desktop add /absolute/path/to/time-sense
```

安装后由插件管理器加载生效（若未生效，重启 DSH 窗口）。已安装后也可在 DSH 的插件管理界面查看 `@local/dsh-time-sense`。

## 测试

```bash
node --test test/*.test.mjs
```

## 已知限制

- 工具输出为 JSON 文本；`time_parse` 覆盖常见中文时间表达，未覆盖所有自然语言或农历/节假日。
- `business_days_between` 与节假日/调休、提醒/定时是设计文档中的二期功能，未包含在本版本。
- 时长按宿主墙钟（事件时间与当前宿主时钟之差）计算，系统时钟跳变会影响结果；不支持跨时区农历。
- 官方授时依赖网络可达性与系统 CA 证书；HTTP `Date` 响应头精度为秒级，未补偿网络往返时延。授时网站的响应格式可能变化；`strict` 模式下全部来源不可用会报错（不会静默使用本机时间）。
- 模型必须被提示（`time` skill）才会主动调用工具；时间上下文默认对话开始时注入一次，联网搜索后追加一次确认，可用 `contextMode` 调整。
