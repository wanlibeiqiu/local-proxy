<div align="center">

# ⚡ Local Proxy

**本地大模型 API 转发代理 · 抓包排查面板**

把 Cursor、Trae、Claude Code、ZCode 等 AI 编程工具的请求转发到任意 OpenAI 兼容上游，
并**完整录制每一笔请求与响应（含流式）** —— 缓存有没有命中、协议转换对不对、
工具调用兼容不兼容，一眼看穿。

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.5-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![npm 依赖](https://img.shields.io/badge/npm%20依赖-0-brightgreen)](#-快速开始)
[![协议](https://img.shields.io/badge/%E5%8D%8F%E8%AE%AE-OpenAI%20%7C%20Anthropic%20%7C%20Responses-blue)](#-工作原理)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[快速开始](#-快速开始) · [客户端接入](#-客户端接入) · [工作原理](#-工作原理) · [排查四件套](#-排查四件套) · [常见问题](#-常见问题)

<img src="docs/screenshots/dashboard.png" alt="Local Proxy 控制台 · 统计仪表盘" width="100%">

</div>

---

## ✨ 特性

- **双协议接入**
  OpenAI 兼容透传；Anthropic Messages 自动转换（system、`input_schema` ↔ `parameters`、
  `tool_result` ↔ `role:tool`、流式 `message_start / content_block_delta / message_stop` 全套事件），
  Claude Code / ZCode 可直连任意 OpenAI 兼容上游。
- **透明转发**
  SSE 流式逐 chunk 透传 / 增量转换，不破坏打字机效果；base_url 与 `/v1` 路径自动去重；
  还支持 Chat Completions ⇄ Responses API 双向转换（号池模式）。
- **全量捕获（双端记录）**
  客户端请求与响应、**转换后发往上游的请求体、上游原始返回**（Anthropic 请求两边都有，转换问题一目了然）、
  SSE 原始事件、拼装后的完整回答、思考过程、工具调用参数。
- **用量与缓存**
  tokens 用量统计，`cached_tokens`（prompt 缓存命中）单独标出 —— 上游缓存有没有生效，不用猜。
- **模型映射**
  客户端请求 `gpt-4o` → 转发到指定上游的真实模型（如 `deepseek-v5`），按模型路由到不同上游。
- **本地密钥体系**
  客户端只拿 `lpk-` 开头的本地 key（`Authorization: Bearer` 或 `x-api-key` 均可），
  真实上游 key 只存在代理里，可生成 / 吊销多把。
- **统计仪表盘**
  24h 请求趋势（错误标红）、模型用量、缓存命中率、客户端分布（7 天）。
- **零依赖**
  只用 Node.js 内置模块（含 `node:sqlite`），无 `npm install`，无构建步骤，克隆即用。

## 🚀 快速开始

> 要求 Node.js ≥ 22.5（`node:sqlite` 为内置模块）

```bash
git clone https://github.com/wanlibeiqiu/local-proxy.git
cd local-proxy
npm start        # 即 node server.js
```

| 服务 | 地址 | 用途 |
|---|---|---|
| 转发端口 | `http://127.0.0.1:8818` | 填进 AI 工具的 API 地址 |
| 控制台 | `http://127.0.0.1:8819` | 浏览器打开，查看请求与配置 |

首次使用三步走：

1. 打开控制台 → **设置** → 配置「上游 API」（真实 OpenAI 兼容地址 + key）
2. 复制页面上的 **API 地址**（`http://127.0.0.1:8818/v1`）和 **本地密钥**（`lpk-…`）
3. 填进你的 AI 工具，开始使用 —— 每一笔请求都会出现在控制台里

## 🔌 客户端接入

| 工具 | 配置位置 | 填法 |
|---|---|---|
| Cursor | 设置 → Models → OpenAI | API Key 填本地密钥；勾选 Override OpenAI Base URL，填 `http://127.0.0.1:8818/v1`；关闭默认模型，只启用自定义模型 |
| Trae | 模型 → 添加模型 → OpenAI 兼容 | 地址与密钥同上 |
| Claude Code / ZCode | 环境变量 | `ANTHROPIC_BASE_URL=http://127.0.0.1:8818`<br>`ANTHROPIC_AUTH_TOKEN=<本地密钥>` |

Claude Code / ZCode 走 Anthropic Messages 协议时，代理会自动转换成 OpenAI 兼容格式
（含流式与工具调用）；也可以直接按 OpenAI 兼容接入。

> ⚠️ Cursor 的 Tab 补全走其私有协议，无法代理；Chat / Composer 类请求均可。

## 🧠 工作原理

```mermaid
flowchart LR
    subgraph clients["AI 工具（本机）"]
        C1["Cursor / Trae<br>（OpenAI 协议）"]
        C2["Claude Code / ZCode<br>（Anthropic 协议）"]
    end

    subgraph lp["Local Proxy · 127.0.0.1"]
        P["转发端口 :8818<br>鉴权 · 协议转换 · 模型映射"]
        W["控制台 :8819"]
        DB[("SQLite<br>data/proxy.db")]
    end

    U["OpenAI 兼容上游<br>（你的真实 API）"]
    B["浏览器"]

    C1 -- "Bearer lpk-…" --> P
    C2 -- "x-api-key lpk-…" --> P
    P -- "真实 key · 透传或转换" --> U
    P -- "全量录制（双端）" --> DB
    DB --- W
    B --- W
```

| 模块 | 职责 |
|---|---|
| `server.js` | 入口：转发（8818）+ 控制台（8819）双服务、日志保留清理 |
| `lib/proxy.js` | 转发核心：本地 key 鉴权、协议识别、模型路由、双端捕获 |
| `lib/anthropic.js` | Anthropic Messages ⇄ OpenAI 兼容双向转换（含流式增量 Transform） |
| `lib/chat2resp.js` | OpenAI Chat Completions ⇄ Responses API 双向转换（号池模式） |
| `lib/sse.js` | SSE 解析拼装：内容 / 思考 / 工具调用 / usage |
| `lib/db.js` | SQLite（WAL）、选项、模型映射路由、按天清理 |
| `lib/web.js` | 控制台 API：记录 / 统计 / 重放 / 诊断 / 导出 / 配置 |
| `ui/` | 零构建前端（原生 JS，浅色主题） |

## 🔎 排查四件套

每条请求记录都支持：

| 操作 | 用途 |
|---|---|
| 📋 **复制为 curl** | 用本地 key 在终端原样复现这条请求 |
| 📦 **导出诊断包 (.md)** | 一键导出完整上下文，喂给任意 AI 帮你分析 |
| 🤖 **AI 诊断** | 直接用你配置的上游模型分析这条请求：结论 / 问题 / 修复建议 |
| 🔁 **重放** | 用录制时的上游请求体原样重发，生成「重放」记录方便对比 |

<img src="docs/screenshots/detail.png" alt="请求详情：双端记录与协议转换标记" width="100%">

请求列表支持按状态 / 模型 / 客户端筛选与全文搜索，错误一眼可见：

<img src="docs/screenshots/list.png" alt="请求列表" width="100%">

## ⚙️ 配置

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PROXY_PORT` | `8818` | 转发监听端口 |
| `WEB_PORT` | `8819` | 控制台端口 |
| `BIND` | `127.0.0.1` | 仅本机；WSL2 下 Windows 客户端连不上时可改 `0.0.0.0`（注意防火墙） |
| `DATA_DIR` | `./data/` | SQLite 存放目录 |

### 捕获选项（控制台 → 设置）

| 选项 | 默认 | 说明 |
|---|---|---|
| 启用捕获 | 开 | 关闭后仅转发不落库 |
| 强制本地 key | 开 | 客户端必须携带本地密钥 |
| 单侧记录上限 | 512KB | 请求 / 响应超出截断标记 |
| 日志保留天数 | 30 | 0 = 永久 |
| 跳过路径 | `/v1/models` | 命中且成功的路径不记录（失败仍记录） |
| AI 诊断模型 | 空 | 留空用请求里的模型 |

## 🧪 本地联调

```bash
node test/mock-upstream.js 9101   # 模拟上游（流式 / 工具调用 / 缓存命中）
# 控制台把上游指向 http://127.0.0.1:9101/v1，key 随便填 mock-xxx
```

## ❓ 常见问题

<details>
<summary><b>我的请求和 key 会被上传吗？</b></summary>
不会。所有数据只存在本机 <code>data/proxy.db</code>，项目本身没有任何上报逻辑；
真实上游 key 只存在本地数据库里，客户端全程只见 <code>lpk-</code> 本地密钥。
</details>

<details>
<summary><b>为什么 Cursor 的 Tab 补全没被代理？</b></summary>
Tab 补全走 Cursor 私有协议，无法代理；Chat / Composer 类请求均可正常录制。
</details>

<details>
<summary><b>WSL2 里跑，Windows 侧的客户端连不上？</b></summary>
设置 <code>BIND=0.0.0.0</code> 后重启（注意放行防火墙端口）。
</details>

<details>
<summary><b>端口被占用？</b></summary>
<code>PROXY_PORT=8828 WEB_PORT=8829 npm start</code> 换端口即可。
</details>

## 📄 License

[MIT](LICENSE) © 2026 wanlibeiqiu
