# Snapshot + Refs 工作流

ma-browser 使用紧凑的元素引用（ref），大幅减少 AI Agent 的上下文消耗。

## 工作原理

### 传统方式的问题

```
完整 DOM/HTML 发送给 AI → AI 解析 → 生成 CSS 选择器 → 执行操作
每次交互 ~3000-5000 tokens
```

### ma-browser 的方案

```
紧凑快照 → 分配 @ref → 直接用 ref 操作
每次交互 ~200-400 tokens
```

## Snapshot 命令

```bash
# 完整快照（显示页面结构）
ma-browser snapshot

# 只显示可交互元素（推荐）
ma-browser snapshot -i

# JSON 格式输出
ma-browser snapshot -i --json
```

## 快照输出格式

输出包在 `<untrusted-page-content>` 里，先是标题和 URL，再是元素。`snapshot -i`（只列可交互元素）：

```
标题: Example Site - 首页
URL: https://example.com/login

textbox [ref=0] "邮箱"
textbox [ref=1] "密码"
checkbox [ref=2]
label [ref=3] "记住我"
combobox [ref=4] "中文 English"
button [ref=5] [file accept=".pdf"]
button [ref=6] "登录"
link [ref=7] "隐私政策"
```

`snapshot -i -c`（精简）把 ref 写在前面：

```
@0 textbox "邮箱"
@6 button "登录"
```

`snapshot`（不加 `-i`）输出缩进的完整树，每行是 `- 角色 [ref=N] "名字" <标签>`，没有 ref 的结构节点也在里面。命令里都写 `@N`，比如 `[ref=6]` 写成 `ma-browser click @6`。ref 从 0 开始编号。

`--json` 的 `data.snapshotData` 有 `snapshot`（上面的文本）和 `refs`（ref 到元素的对应表）。

## 使用 Ref

有了 ref 后直接操作：

```bash
# 填写邮箱
ma-browser fill @0 "user@example.com"

# 点击登录
ma-browser click @6
```

## Ref 生命周期

**重要**：页面变化后 ref 会失效！

```bash
# 获取初始快照
ma-browser snapshot -i
# button [ref=1] "下一页"

# 点击触发页面变化
ma-browser click @1

# 必须重新获取快照！
ma-browser snapshot -i
# 新页面的 ref 重新编号；用旧 ref 会报 stale_ref，不会点到别的元素
```

### Ref 失效的场景

1. **页面导航**：点击链接、表单提交后跳转
2. **动态加载**：AJAX 加载新内容
3. **DOM 变化**：JavaScript 修改页面结构
4. **弹窗/下拉**：打开模态框、展开菜单

## 最佳实践

### 1. 操作前先 Snapshot

```bash
# 正确
ma-browser open https://example.com
ma-browser snapshot -i          # 先获取 ref
ma-browser click @1             # 再使用

# 错误
ma-browser open https://example.com
ma-browser click @1             # ref 不存在！
```

### 2. 导航后重新 Snapshot

```bash
ma-browser click @5             # 导航到新页面
ma-browser snapshot -i          # 获取新页面的 ref
ma-browser click @1             # 使用新的 ref
```

### 3. 动态变化后重新 Snapshot

```bash
ma-browser click @1             # 打开下拉菜单
ma-browser snapshot -i          # 获取菜单项的 ref
ma-browser click @7             # 选择菜单项
```

### 4. 等待加载完成

```bash
ma-browser click @3             # 触发 AJAX 加载
ma-browser wait 1000            # 等待加载
ma-browser snapshot -i          # 获取新内容的 ref
```

## Ref 格式说明

```
button [ref=6] "登录"
│       │       └─ 名字（可见文本、aria-label 或 placeholder，长的会截短）
│       └─ ref，命令里写 @6
└─ 角色（button、link、textbox、checkbox、combobox、label…）
```

file input 多一个标记：`button [ref=5] [file accept=".pdf" multiple]`。

## 常见问题

### `stale_ref` / `unknown_ref` 错误

`stale_ref`：页面跳转或重新渲染，ref 失效了。`unknown_ref`：ref 不在你最近一次的 snapshot 里（别的会话的 ref 也用不了）。两种都没有执行任何操作：

```bash
# 重新获取快照
ma-browser snapshot -i
```

### 元素不在快照中

可能需要滚动或等待：

```bash
# 滚动到底部
ma-browser scroll down
ma-browser snapshot -i

# 或等待动态内容
ma-browser wait 2000
ma-browser snapshot -i
```

### 快照太长

使用 `-i` 只显示可交互元素：

```bash
# 完整快照可能很长
ma-browser snapshot

# 只显示可交互元素（推荐）
ma-browser snapshot -i
```

### 需要操作不可交互元素

使用 `eval` 直接执行 JavaScript：

```bash
ma-browser eval "document.querySelector('.hidden-element').click()"
```

## 调试技巧

```bash
# 查看完整页面结构
ma-browser snapshot

# 只看可交互元素
ma-browser snapshot -i

# JSON 格式便于解析
ma-browser snapshot -i --json

# 获取特定元素的文本
ma-browser get text @5
```
