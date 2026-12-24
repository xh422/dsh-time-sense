---
name: time
description: 涉及当前时间、日期计算、工作日/时长、时区换算或“下周三下午三点”这类时间解析时使用；必须调用 dsh-time-sense 提供的时间工具，不要靠心算或猜测。
---

# Time skill

当前会话由 `@local/dsh-time-sense` 插件在对话开始时提供一次时间上下文，并在调用联网搜索/网页工具后追加一次时间确认（默认时区 `Asia/Shanghai`，可在插件配置中修改）。

## 时间来源

- 默认时间来自 HTTPS 官方授时（默认国家授时中心，缓存 10 分钟）；`time_now` 与 `time_parse` 的相对时间基于该来源，工具结果包含 `timeSource`、`calibrated`、`syncedAt`、`sourceUrl`、`warning`。
- 若 `calibrated: false`、上下文标注「本机时钟（未校准）」，或出现「官方授时不可用」提示：回答时应说明当前时间不是可信官方时间；严格模式下不要假装知道当前时间或用本机时间补齐。
- `time_convert`、`time_diff`、`date_add` 是纯计算，不依赖授时来源。

## 何时使用工具

- 需要“现在几点/今天星期几/现在日期” → `time_now(timeZone?)`
- 时区换算 → `time_convert(time, fromTimeZone, toTimeZone)`
- 两个时间相隔多久 / 哪个更早 → `time_diff(start, end, timeZone?)`
- 几天后、几周后、几个月后 → `date_add(base, amount, unit, timeZone?)`
- 用户说“下周三下午三点”“明天上午9点半”“3天后”等自然语言 → `time_parse(text, timeZone?)`
- 联网搜索/网页抓取需要确认当前日期或时间 → 使用插件追加的时间确认，或调用 `time_now(timeZone?)`

**不要**在脑内做日期加减、时区偏移、星期推算或跨年/跨月计算；一律调用上述工具。

## 规则

1. 用户给的时间没有带时区时，按插件配置的默认时区理解（未配置时 `Asia/Shanghai`）。
2. 如果用户消息自带了时区、UTC 偏移或明确说明在别的时区，以用户说明为准。
3. 不要把易变的时间戳写死进长期记忆或长期文档；需要时重新调用 `time_now`。
4. 时间工具返回 `local`、`iso`、`utcOffset`、`weekday`、`epochMs` 等字段；回答时用 `local` 展示，必要时附上时区和偏移。
5. 工具结果与系统提供的时间上下文冲突时，以刚调用工具的结果或最新的时间上下文为准。
6. 这不是提醒/定时系统：不要承诺自动定时唤醒用户（当前版本不支持）。
