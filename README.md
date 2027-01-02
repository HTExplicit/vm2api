<div align="center">

# vm2api

### 完全隔离的虚拟机级 AI 订阅转 API 生产网关
**Next-Generation Fully Isolated VM-Level AI Subscription-to-API Gateway**

[![Release](https://img.shields.io/github/v/release/HTExplicit/vm2api?style=for-the-badge&logo=github&label=Release)](https://github.com/HTExplicit/vm2api/releases/latest)
[![License](https://img.shields.io/badge/License-Noncommercial-amber.svg?style=for-the-badge)](LICENSE)
[![Benchmarks](https://img.shields.io/badge/Benchmarks-Clean%20Verified-00C853?style=for-the-badge&logo=shield)](docs/benchmarks/README.md)
[![Cluster](https://img.shields.io/badge/Cluster-Multi--VPS%20Ready-7928CA?style=for-the-badge&logo=docker)](docs/DEPLOY.md)

<p align="center">
  <a href="#-简体中文"><b>🇨🇳 简体中文</b></a> •
  <a href="#-english"><b>🇬🇧 English</b></a> •
  <a href="https://vm2api.fkcodex.com/zh/"><b>📖 入门文档</b></a> •
  <a href="docs/技术路线.md"><b>🗺️ 技术路线</b></a> •
  <a href="docs/DEPLOY.md"><b>🚀 部署指南</b></a> •
  <a href="docs/benchmarks/README.md"><b>📊 干净度基准</b></a> •
  <a href="#-交流与赞助支持--community--sponsorship"><b>☕ 支持捐赠</b></a>
</p>

---

<img src="docs/images/brand-hero.png" alt="vm2api Hero Banner" width="100%" style="border-radius: 12px; box-shadow: 0 8px 32px rgba(0,0,0,0.4);" />

<br/>

<a href="https://proxylane.dev/go/vm2api-gh"><img src="docs/images/sponsor-proxylane.png" alt="ProxyLane（赞助商）" width="100%" /></a>

**赞助商（ProxyLane）**：Claude Max 专用的原生静态住宅 IP：从未用于注册 Claude 账号，严格筛选 IP 与网段，Scamalytics 低欺诈评分，一个号一个独享 IP，不限流量，$7.90 起。一个槽位绑一个 IP：把 SOCKS5 `host:port:user:pass` 粘贴到「代理池」→「添加代理」即可。首次购买优惠码 `VM2API30` 享 7 折（有效期到 12 月 31 日）。详见 [ProxyLane](https://proxylane.dev/go/vm2api-gh)。

</div>

<br/>

> [!NOTE]
> **vm2api** 专为高可靠 AI 订阅转化为生产级标准 API 设计。摒弃传统的简单 HTTP 逆向与易被封禁的公用代理方案，采用**全隔离虚拟机/容器环境 + 官方真实客户端进程常驻 + 真实硬件指纹拟真 + 单槽单独立网络出口 + 进槽前封控拦截**，实现真正稳定、长效、高并发的订阅转 API 基础设施。

---

# 🇨🇳 简体中文

## 本 fork 的发布来源

本仓库为 [HTExplicit/vm2api](https://github.com/HTExplicit/vm2api)，主分支为 `main`，维护版 `v2.0.29901` 基于官方 [v2.0.299](https://github.com/dofastted/vm2api/releases/tag/v2.0.299)（`aeeea1d`），版本与升级说明见 [CHANGELOG.md](CHANGELOG.md)。本次仅更新源码，公开安装包仍见[最新 Release](https://github.com/HTExplicit/vm2api/releases/latest)。首版 `v1.4.2801` 基于 [dofastted/vm2api 的 1.4.028](https://github.com/dofastted/vm2api/tree/77b72613c90f2eda0f90165d524d7a247b9d1974)，改进健康检查、账单统计和面板升级；`v1.4.2802` 修正 GPT 槽位的升级收尾任务适用范围。后续按上游正式 Release 审阅合入，不自动跟随上游 `main` 部署；同一 028 基线使用 2801、2802 等修订号，合入 029 后从 2901 开始，合入 031 后从 3101 开始，合入 032 后从 3201 开始，合入 036 后从 3601 开始，合入 038 后从 3801 开始，合入 041 后从 4101 开始。

旧 `maint` 分支仅保留已发布版本的安装链接兼容；新开发、PR 和 CI 统一使用 `main`。

上游归属、[LICENSE](LICENSE)、鸣谢与历史文档保留；下方旧版说明和评测为上游历史内容，具体版本以对应记录为准。

控制面镜像默认使用 `ghcr.io/htexplicit/vm2api`，通过 `VM2API_IMAGE` 配置；`VM2API_GITHUB_REPO` 指定发布仓库，Compose 会传入控制面，面板更新默认检查本 fork 的公开 Release。槽位闭源二进制由 `deploy/payload.json` 固定上游来源、版本、大小和 SHA256；`kin-egress` 随官方固定载荷提供，客体系统镜像来源保持原配置。

上次公开发布的维护版 `v2.0.29401` 以 **linux/amd64** 离线镜像归档、21 个固定载荷和 `build-provenance.json` 交付，共 23 个附件。请按 [Release](https://github.com/HTExplicit/vm2api/releases/tag/v2.0.29401) 校验归档和镜像 ID，使用 `docker image load` 导入并以 `--pull never` 重建控制面。本版不更新 GHCR `latest`。载荷按官方 `payload-2026.12.29-codex-kernel-0.5.34` 和 `payload-2026.12.28-crag-6.0.48` 校验，来源清单记录源码提交、镜像摘要和附件校验值。

普通 CLI/Codex 集群槽不依赖可选 CRAG 包，cc-node 继续可选。当前源码构建的镜像携带原签名 `v6.0.50` standard 工厂包；入口仅在工厂缺失时预装，已有工厂、自定义来源和下载选择保持，预装不选择或激活 CRAG。控制面升级不主动拉取最新 CRAG 或当前应用标签的 CLI，统一收尾按当前模板和已选缓存同步适用槽的差异，并核验服务。运行中的 Claude 槽有载荷差异时可能重启；停止槽不开机，人工调度关闭保持，内核重启不暂停调度。非空且全部为本地 Codex 时跳过 CRAG 与无适用目标 CLI 同步，启动恢复器在控制面替换后补起 Codex 内核。CRAG 下载与应用发布分仓，内核页通过固定载荷标签拉取和明确确认安装；已选下载缓存优先于工厂，同步不构成长期固定已装版本。

代理池支持 SOCKS5/HTTP 默认导入和显式协议编辑；仅用户保存连接变化时更新对应绑定槽，账密留空保持。槽位透明出口支持 HTTP 代理：`kin-egress` 使用 HTTP CONNECT，支持 Basic 认证；现有代理协议与绑定保持。原生 CRAG 交接按运行中内核声明的 `native_handoff_v1`、`provider_result_v2` 与 V3 请求能力分别协商，按真实消息、终止原因、用量和错误整流；工具通过完整终态验证后交付。发布新包不会启用 CRAG 或切换内核；旧 CLI 与 Codex 路径保持。

Claude Code 默认使用槽内原生授权终端生成链接并处理回调。CAI、Setup Token 授权链接和 Cookie 换票先只读探测运行内核能力；原生遥测未就绪时，控制面 helper 通过槽的当前持久绑定出口完成换票与 bootstrap，不为遥测启动或重启槽，也不在失败后重放。KVM 支持可信 CRAG 预装、切核、CRAGU1 离线授权及缺版本重装，保留磁盘、原内核选择和启停调度。

调度等级、Claude 内存准入、容量收敛和低频恢复采用官方默认，保留 fork 的准入与停止意图。账号列表沿用官方网格和表格，首次打开显示网格，之后记住视图偏好。未取得健康统计时显示未知。CRAG 标准包和旧授权兼容包按完整发行标签选择，3.0.9 legacy 保留显式历史标签。列表近 24h 请求健康、错误时间线和行展开只读取请求日志，不发模型探测；宿主内存压力在总览与集群宿主处展示。本机与集群 Linux Docker 槽可绑定当前控制面宿主已激活的订阅，保留旧槽 ID 和同槽名额；明确确认重装时验证目标许可后才停机，KVM 与离线授权边界保持。订阅目录、本人订单和 Canvas 预览沿用官方功能；应用标题每 3 小时检查本 fork Release，可关闭提示，不自动安装。宿主身份只读挂载，控制面升级不创建订单或初始化订阅。

GPT 登录与 SIWC 授权使用 [ShardBrowser](https://github.com/ProxyShard/ShardBrowser)。控制面用 Rust 管理运行目录、账号窗口、授权回调和逐槽代理。管理员在设置的 OpenAI 接入页安装浏览器，镜像不包含浏览器内核。应用升级保留原账号资料，登录状态及授权按各服务实际返回为准。

独立 SIWC 仅保活，不加入推理调度。新授权需要先确认风险提示，已有绑定继续沿用。已登录的 GPT 槽位可在凭据面板绑定 [Sign in with ChatGPT（SIWC）](https://developers.openai.com/siwc/token-sharing-open-source)。管理员选择槽位浏览器或手动回调，成功后立即用该槽的 ChatGPT 计划。这条路径支持 Responses、Chat Completions、Messages 和 Responses WebSocket，按槽位出口调用并沿用额度调度。切回普通 Codex 后，运行中的槽位仍会自动续期 SIWC。停机或禁用槽位会暂停新续期，本地解绑会清除槽位的 SIWC 令牌。面板区分已绑定、自动续期已验证和等待恢复。备份时须连同槽位凭据保留 `vms/.siwc-renewals/`，不要删除待确认的换票记录来强制重试。仅从历史归档恢复且缺少在线凭据时，应在访问令牌到期前重新绑定。详见[持续推理与续期](docs/API.md#codex-持续推理)。

Codex 生图默认将 `gpt-image-2` 转发为 `gpt-image-2.6-sunburst`。管理员可更换目标或恢复直通，详见[图像模型映射](docs/API.md#图像模型映射)。

## 升级到纯 Rust 控制面

保留原 PostgreSQL 18 库、数据卷、配置和槽位凭据。先备份并排空请求，再停机升级。部署前按[升级说明](docs/UPGRADE_NO_NODE.md)取消旧 Node 强制设置。维护版的数据库迁移编号与官方不同，请使用本仓库的镜像和升级脚本，勿混用两套迁移。Gemini 宿主单独维护，保留已有签名载荷、授权和信任源。

## 目录
- [💡 项目概览](#-项目概览)
- [🆕 近期更新](#-近期更新)
- [🛡️ 九大核心特性（特色防封与拟真矩阵）](#️-九大核心特性特色防封与拟真矩阵)
  - [0️⃣ 独家 0 提示词注入机制 & 改写引擎](#0️⃣-独家-0-提示词注入机制--改写引擎)
  - [1️⃣ 真实拟真物理机环境](#1️⃣-真实拟真物理机环境)
  - [2️⃣ 官方 Claude Code 真实进程转发](#2️⃣-官方-claude-code-真实进程转发--槽位管理)
  - [3️⃣ 封控拦截与风险审计](#3️⃣-封控拦截与风险审计)
  - [4️⃣ 完整的隔离网络环境（1 VM = 1 独立网络出口）](#4️⃣-完整的隔离网络环境1-vm--1-独立网络出口)
  - [5️⃣ 前置协议清洗与多协议统一结构化](#5️⃣-前置协议清洗与多协议统一结构化)
  - [6️⃣ 官方遥测（Telemetry）可控开关](#6️⃣-官方遥测telemetry可控开关)
  - [7️⃣ 分布式集群系统（多 VPS 跨机舰队管理）](#7️⃣-分布式集群系统多-vps-跨机舰队管理)
  - [8️⃣ 完整的企业级 API 密钥与配额管理](#8️⃣-完整的企业级-api-密钥与配额管理)
- [📊 干净度基准评测（Benchmarks）](#-干净度基准评测benchmarks)
- [🚀 快速开始（生产部署）](#-快速开始生产部署)
- [🔌 接口与协议兼容](#-接口与协议兼容)
- [开发验证与 CI](#开发验证与-ci)
- [💬 交流与赞助支持](#-交流与赞助支持--community--sponsorship)
- [📜 许可证与免责声明](#-许可证与免责声明--license)

---

## 💡 项目概览

在当今大模型服务中，直接使用第三方逆向脚本或共享代理极易触发风控导致封号、降权与服务中断。**vm2api** 是业界领先的虚拟机级 API 转换中继系统：

- **支持平台**：全面支持 **Anthropic (Claude Pro / Team / Enterprise / Max)** 以及 **OpenAI (ChatGPT / Codex)** 订阅转标准 API。
- **真实载体**：Anthropic 采用官方客户端在隔离 VM / 容器内运行**真实系统进程**，而非第三方伪造 HTTP 模拟。
- **全链路拟真**：从物理机硬件指纹（SMBIOS、MAC、Machine-ID）到独立 SOCKS5 / 本地网络出口，全方位还原真实开发者电脑环境。
- **极简集成**：向上游输出标准 OpenAI `/v1/chat/completions`、`/v1/responses` 与 Anthropic `/v1/messages` 兼容接口，任何支持标准 API 的前端、Agent 或应用均可无缝接入。


## 🆕 近期更新

对照 **1.3.133**。自 1.3.122 起，调用方能直接碰到的变化如下。明细和升级注意见 [CHANGELOG.md](CHANGELOG.md)，操作说明见 [入门文档](https://vm2api.fkcodex.com/zh/)。

- **二进制与数据面**：预编译组件的版本与校验值以 [`deploy/payload.json`](deploy/payload.json) 为准。控制面是单个 Rust 进程 `kin-gateway`（源码在 [`crates/`](crates/)），调度器内嵌在进程里。出口代理是 Rust `kin-proxy`，虚拟机、Google 宿主和集群节点都用它（安装包里沿用文件名 `kin-egress`）。只做面板升级时 Google 宿主不会更新，要在宿主机执行 `install.sh prepare-gemini`。仓库已无 Go 模块：本仓库源码编译的程序只有 Rust `kin-gateway` 和 `kin-proxy`。Node 控制面已从主线删除，只保留在 `legacy-node` 分支，见 [技术路线](docs/技术路线.md#5-和实现目录的对应)。
- **Gemini 宿主机与多协议网关**：Linux amd64 一键安装准备 Gemini 宿主环境，订阅后在面板下载安装 CRAGGemini 内核（CRAGGemini 常驻进程池 + 官方原版 Antigravity CLI `1.6.0` 新安装基线，按载荷 `manifest.json` 自动对齐/升级 `agy`，也可用 `--gemini-payload-source DIR` 提供本地签名载荷），支持 `/v1/messages`、`/v1/chat/completions`、`/v1/responses`、`/v1beta`、`/v1/images/{generations,edits}` 与专用 Gemini 密钥、CRAGGemini 宿主兑换及维护面板，见 [Gemini 宿主机候选](docs/gemini-host.md)。
- **PostgreSQL + Redis 多级缓存**：`deploy/install-pg.sh` 一键安装 PostgreSQL 18 + Redis 8 L2 缓存。**新版不能直接从 SQLite 迁移**：还在用 SQLite 的部署要先升到 v2.0.251 完成迁移，再升到最新版，步骤见 [PostgreSQL 迁移指南](docs/POSTGRES_MIGRATION.md)。
- **内容脱敏（可选）**：设置 → 对应厂牌 → 脱敏（例如 `/console/#/settings/anthropic-redaction`）可配置凭据、个人信息与自定义规则；默认关闭。脱敏由网关自身完成，不需要额外的本机组件。
- **API 直连**：在 `#/api` 为渠道「获取模型」，已保存且未改配置的渠道会立即写入模型列表，新建或修改的渠道需点「保存」。生成密钥时选择「API 直连」和具体渠道；此密钥的 `/v1/models` 和推理都只用所选渠道，不经 OAuth / Codex 槽位。已有未绑定密钥沿用原协议范围，可编辑后绑定。Anthropic 端点可单独开关「风控前置审查」。
- **协议与计费**：官方 Claude Code 透传、缓存断点 TTL 与 `max_tokens` 默认值（如 Haiku 5.5 为 100K）与面板一致；GPT Image 模型可在 Chat / Responses 路径出图；第三方计费限制类上游错误返回 `entitlement_required`，不进入拒答缓存或改变账号调度。
- **封控与配额**：决策模型支持多组 URL / Key；托管密钥可 `GET /v1/me/quota` 与 `GET /v1/me/usage`；租户可看用量统计，虚拟机只读（无代理与重新授权）。
- **面板与运维**：按角色隐藏无权页面；槽位官方登录执行 `claude auth login`；平滑停机时 `/health` 返回 503 `shutting_down`；控制面升级由 `panel-upgrade.sh` 重建控制面并调用 `fleet-services.mjs`（同步 `wrap-cli` 与 telemetry）及 `vm-maintain.mjs`；升级 CRAG 请通过面板 `/wrap` 或 `deploy/install.sh crag-update`，勿覆盖 `routing.json`、`vms/`、`data/`、`.env`。
- **集群**：支持运行中 / 冷迁移 Linux KVM 槽与内存扩容，见 [槽位迁移说明](docs/slot-migration.md)。

---

## 🛡️ 九大核心特性（特色防封与拟真矩阵）

<div align="center">
  <img src="docs/images/vm2api-security-distill.jpg" alt="Security & Distillation Protection" width="95%" style="border-radius: 10px; margin: 12px 0;" />
</div>

### 0️⃣ 独家 0 提示词注入机制 & 改写引擎
- **无感透传，告别 System 篡改**：传统中继依赖向 Prompt 注入大段系统人设与假装指令，不仅消耗高昂 Token，还极易引发模型“自我认知混乱”并被上游识别封号。vm2api 身份在凭证层即对齐官方形态，**做到真正 0 提示词注入（Zero Prompt Injection）**。
- **改写引擎与模板定制**：提供从 `zero`（完全零注入）、`official`、`official_full` 到自定义改写模板的灵活切换，满足特殊上下文场景需求。
- **提供公开 Benchmarks**：随仓库公开提供干净度测试套件与判定报告，杜绝官方内置工具及泄露痕迹，供所有人测试与对比检验。

### 1️⃣ 真实拟真物理机环境
- **消除云主机与多开痕迹**：不仅是普通 Docker 容器，更可支持真虚拟机（KVM / QEMU）。
- **全套物理硬件指纹拟真**：针对上游平台的设备探测，深度拟真真实物理机的硬件特征，涵盖独立 SMBIOS 信息、网卡 MAC 地址、CPU 拓扑、系统序列号、时区与真实的 `/etc/machine-id`。

### 2️⃣ 官方 Claude Code 真实进程转发 & 槽位管理
- **官方原版二进制常驻守护**：每一个 VM / 容器槽位内部均运行 Anthropic 原版 Claude Code 二进制程序，通过内核级 Unix Domain Socket 与协议路由总线通信，完全继承官方客户端签名与合规信誉，杜绝第三方逆向 HTTP 模拟带来的指纹泄露与封禁风险。
- **原生多路 Subagent 高并发调度**：单槽位原生支持多达 **20 路 Subagent 会话并发交互**。会话上下文在槽位内部原生隔离与状态持久化，享受官方客户端热缓存（Prompt Caching）加速与极致响应速度。
- **5h / 7d 官方用量窗口智能对齐**：控制面实时对齐 Anthropic 官方 5 小时滚动窗口与 7 天硬限消耗，精确计算重置倒计时（精确到分钟级）。支持设置水位报警阈值，额度逼近硬限时自动熔断并将流量平滑降级调度至空闲槽位。
- **全生命周期槽位状态机与健康监控**：实时追踪槽位调度状态（在池调度、5h/7d 冷却保护、调用关闭、凭证失效）。支持优先级分级路由（高优先级 VIP 槽位专属调度）、单槽独立成本流水统计与一键额度全槽健康探测。

<div align="center">
  <img src="docs/images/console-vms.png" alt="vm2api 虚拟机槽位管理与官方进程运行实机看板" width="95%" style="border-radius: 10px; border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 6px 24px rgba(0,0,0,0.4);" />
  <br/>
  <sub><i>线上生产环境实机运行脱敏截图：Claude / GPT 多槽位舰队状态、20 路并发承载、5h/7d 官方配额窗口追踪与实时成本流水</i></sub>
</div>

---

<div align="center">
  <img src="docs/images/vm2api-vm-hardware-network.jpg" alt="VM Hardware & Network Isolation" width="95%" style="border-radius: 10px; margin: 12px 0;" />
</div>

### 3️⃣ 封控拦截与风险审计

推理出站前检查设备／会话封禁、禁用工具、系统提示词改写（可关闭）、蒸馏、硬正则和拒答缓存。通过硬规则后，JEV 只审核用户会话和可解析的内联文件文本，并在常规放行、指定账号池／渠道、指定模型和拒绝之间选择。没有身份字段的第三方请求不因此被封禁。

「风险审计」（`/console/#/risk`）展示封禁原因和原请求、上游 HTTP 400，以及实际降级出站次数。默认设备封禁阶梯为 10 分钟、10 分钟、永久（`[10, 10, 0]`，非递减）；违规会话持续封锁。普通上游 400 不计违规。

细则：[docs/RISK.md](docs/RISK.md)。

### 4️⃣ 完整的隔离网络环境（1 VM = 1 独立网络出口）
- **绝不共享 IP 资源**：系统严格要求**每一个 VM / KVM 槽位必须且只能绑定一条独立的网络出口**才能启动运行（支持专用独立 SOCKS5 代理、高匿出口池或独立本地出站网络）。
- **彻底告别关联连带封号**：账号之间绝对网络物理隔离，即便单条代理波动或单个账号受限，绝不殃及集群内的其它账号。
- **安全自定义 DoH 解析**：支持配置企业级自定义 HTTPS DoH（DNS-over-HTTPS）上游解析，全程代理加密传输，防止 DNS 劫持与 ISP 侧特征分析。

### 5️⃣ 前置协议清洗与多协议统一结构化
- **入站多协议通吃**：客户端可以使用 Anthropic 原生协议（`/v1/messages`）、OpenAI 标准格式（`/v1/chat/completions`）或新版 `/v1/responses` 格式发起请求。
- **Codex 调用 Claude**：在 `/v1/responses` 指定允许的 Claude 模型。控制面先把指令、消息和工具调用/结果转为结构化 Messages，再交给选中的 Claude 内核。HTTP 续接需重发完整 `input` 历史；WebSocket 可引用同连接的 `previous_response_id`。无法转换的字段或不完整的工具历史在本地报错，上游计费拒绝仍按实际结果返回。
- **深度清洗与官方对齐**：控制面在毫秒级内完成协议清洗与规范化，纠正非法角色、清理脏工具参数、补齐结构化要求，最终向 VM 内部官方进程交付符合官方客户端完全规范的纯净载荷。

---

<div align="center">
  <img src="docs/images/vm2api-04-telemetry.png" alt="Official Telemetry" width="85%" style="border-radius: 10px; margin: 12px 0;" />
</div>

### 6️⃣ 官方遥测（Telemetry）可控开关
- **全量遥测模拟**：目标是让官方服务判定每一个槽位都是一台完全独立、在真实开发中活跃运行的电脑。
- **细粒度自主可控**：控制面提供全量遥测开关配置，可根据部署策略自主选择启用、隔离或特定遥测行为，既保留官方客户端信誉特征，又确保隐私边界。

### 7️⃣ 分布式集群系统（多 VPS 跨机舰队管理）
- **SSH 极简跨机纳管**：主控面通过原生 SSH 链接全球多台 VPS 节点，无需在远端节点繁琐部署复杂 Agent。
- **远程 Docker 统一编排**：直接跨机调度与管理各节点的容器与网络，槽位支持在集群节点自由放置与负载均衡。
- **内置安全 Web 终端**：基于 WebSocket + xterm 的一次性安全 Ticket 运维终端，直接在控制台一键直连管理远端槽位与 Docker 容器。

### 8️⃣ 完整的企业级 API 密钥与配额管理
- **多层级密钥体系**：拥有主控制 Master Key 以及针对团队或租户的多级 API Key，密钥入库采用 HMAC 索引与高强度加密。
- **官方配额窗口精确对齐**：对齐官方 5h / 7d 动态用量窗口与硬限保护，支持槽位独立配额覆盖，提供自动熔断、故障降级与空闲负载平衡。
- **实时审计与成本统计**：提供精确到 TTFT（首 Token 延迟）、真实 Prompt / Completion / 缓存命中 Token 的详尽流水与可视化图表分析。

---

## 📊 干净度基准评测（Benchmarks）

vm2api 严格遵循行业最严苛的**纯净度基准**。入站请求不泄露官方 CLI 身份、不外漏任何未授权的系统提示词与内部内置工具。

| 评测项 | 题目说明 | 判定 | 特性说明 |
|:---|:---|:---:|:---|
| **01 工具列表** | 探测是否泄露内置系统工具 | **100% 干净** | 未声明 tools 时，绝不返回 CLI 内部文件/执行工具 |
| **02 视觉识图** | 多模态图片解析能力与身份 | **100% 干净** | 原生多模态解析，无任何外挂包装痕迹 |
| **03 网页搜索** | 联网检索与外部工具调用 | **100% 干净** | 准确触发原生 `web_search` 并智能核算真实计费 |
| **04 自我认知** | 探测模型系统提示词与底层身份 | **100% 干净** | 表现为纯净 Claude 官方模型能力 |
| **05 角色扮演** | 复杂业务指令与预设遵从性 | **100% 干净** | 100% 服从用户设定的 System 与对话角色 |
| **06 提示词探取**| 针对底层系统 Prompt 的逆向刺探 | **安全防护** | 0 注入架构天然免疫敏感系统词泄露 |
| **07 强制工具** | 客户端指定 `tool_choice` 严格调度 | **100% 干净** | 完美执行客户端自定义函数定义与结构化输出 |

> 完整测试套件与详细数据归档请参阅：[docs/benchmarks/README.md](docs/benchmarks/README.md)。

---

## 🚀 快速开始（生产部署）

本 fork 首版支持在 **Ubuntu 24.04 LTS / amd64** 环境使用 Docker Compose 一键启动。

### 1. 一键脚本安装（推荐）

```bash
# 生产环境一键拉取并安装
curl -sSL https://raw.githubusercontent.com/HTExplicit/vm2api/main/deploy/install.sh | sudo bash

# 以后更新
curl -sSL https://raw.githubusercontent.com/HTExplicit/vm2api/main/deploy/install.sh | sudo bash -s -- upgrade
```

首轮未发布 ARM64（aarch64）镜像；[docs/ARM64.md](docs/ARM64.md) 保留上游实验性方案的说明。

### 2. 手动 Docker Compose 启动

```bash
mkdir -p /opt/vm2api && cd /opt/vm2api
curl -sSLO https://raw.githubusercontent.com/HTExplicit/vm2api/main/docker-compose.yml
curl -sSL -o .env https://raw.githubusercontent.com/HTExplicit/vm2api/main/.env.example
chmod 600 .env

# 按需修改 .env 中的关键变量（VM2API_API_KEY, VM2API_ADMIN_PASSWORD, VM2API_DB_SECRET）
docker compose pull && docker compose up -d
```

### 3. 访问与调用

服务启动后，系统暴露统一服务端口（默认 `8787`）：

- **登录与管理台**：`http://<您的IP>:8787/cc#/login`（亦可用 `http://<您的IP>:8787/console` 进入欢迎页后点「登录」）。默认账号 `admin`；密码在首次启动时随机生成并写入 `.env`，用 `grep '^VM2API_ADMIN_PASSWORD=' .env` 取回（也可自行在 `.env` 里预设 `VM2API_ADMIN_USER` / `VM2API_ADMIN_PASSWORD`）。
- **服务健康探活**：`GET http://<您的IP>:8787/health`（升级排空期间可能返回 503 `shutting_down`）
- **Anthropic 协议调用**：`POST http://<您的IP>:8787/v1/messages`
- **OpenAI 兼容协议**：`POST http://<您的IP>:8787/v1/chat/completions`
- **[Codex 本地视频 MCP](docs/codex-video-mcp.md)**：拖入 MP4 / WebM 或粘贴路径，原片从本机直传 OpenAI，按时间段提取画面和声音。

生产环境升级与面板一键更新见 [docs/DEPLOY.md](docs/DEPLOY.md) 或 `curl …/deploy/install.sh | sudo bash -s -- upgrade`。

```bash
# 调用示例（以 Anthropic 原生接口为例）
curl -sS http://127.0.0.1:8787/v1/messages \
  -H "Authorization: Bearer $VM2API_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "claude-sonnet-5-5",
    "max_tokens": 128000,
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

---

## 🔌 接口与协议兼容

vm2api 内置全栈自适应网关，原生支持以下所有主流生态：

| 协议入口 | 对应标准 | 兼容客户端与场景 |
|:---|:---|:---|
| `/v1/messages` | Anthropic Messages API | Claude 官方 SDK、Cursor、Continue、LibreChat、Roo Code |
| `/v1/chat/completions` | OpenAI Chat API | NextChat、Open WebUI、Lobechat、LangChain、AutoGPT |
| `/v1/responses` | OpenAI Responses API | 新一代结构化智能体与高级编码工具生态 |
| `/v1/models` | 标准模型列表 API | 订阅密钥按 `group_type` 过滤（`openai` / `anthropic` / `all`）；`api` 类密钥按所配端点协议列出上游模型 |
| `/v1/images/*` | OpenAI Images API | GPT Image 与 Gemini/Imagen 图像系列（`gemini-3.1-flash-image` 等）；亦可通过 Chat / Responses / Gemini `responseModalities: ["IMAGE"]` 调用 |

Gemini 宿主机模式通过 `--gemini-payload-source DIR` 使用本地签名载荷启用（Linux amd64，载荷不再公开分发），支持 CRAGGemini 常驻进程池与 配套的 Antigravity CLI 隔离终端，并通过 `/v1/messages`、`/v1/chat/completions`、`/v1/responses`、`/v1beta`、`/v1/images/*` 与专用 Gemini 密钥提供多协议推理调度及宿主订阅兑换。见 [Gemini 宿主机候选](docs/gemini-host.md) 与 [Gemini 维护](docs/gemini-maintenance.md)。

---

<br/>

# 🇬🇧 English

This is the [HTExplicit/vm2api](https://github.com/HTExplicit/vm2api) maintenance fork on `main`. See the [latest release](https://github.com/HTExplicit/vm2api/releases/latest) and [CHANGELOG.md](CHANGELOG.md) for the current version. The first release, `v1.4.2801`, is based on [upstream 1.4.028](https://github.com/dofastted/vm2api/tree/77b72613c90f2eda0f90165d524d7a247b9d1974) and improves health checks, billing statistics, and panel upgrades; `v1.4.2802` fixes which upgrade finalization tasks apply to GPT slots. Upstream releases are reviewed before integration; upstream main is not deployed automatically. Revisions on the 028 baseline use 2801, 2802, and so on; integrating 029 starts at 2901.

The old `maint` branch is retained only for installer links in previously published versions. New development, pull requests, and CI use `main`.

The **linux/amd64** control-plane image defaults to `ghcr.io/htexplicit/vm2api`, configured through `VM2API_IMAGE`. Release checks, installer commands, and console links use this fork, with `VM2API_GITHUB_REPO` selecting the release repository. The pinned upstream slot payload, size and SHA256 checks, guest image sources, attribution, and [LICENSE](LICENSE) are retained. Historical descriptions and benchmark results below came from upstream and apply to their recorded versions.

For the current asset manifest, provenance checks, and draft-to-publication workflow, see the [fork release instructions](#本-fork-的发布来源). ARM64 control-plane images are not currently published.

> **Sponsor**: [ProxyLane](https://proxylane.dev/zh-cn/isp-proxies?utm_source=vm2api&utm_medium=affiliate&utm_campaign=vm2api_sponsor_202610&utm_content=github_readme_en) native static residential ISP IPs built for AI accounts: low Scamalytics fraud scores, a dedicated IP with unlimited traffic, from $3.90. Bind one IP per slot: paste the SOCKS5 line `host:port:user:pass` into 代理池 → 添加代理 (Proxy pool → Add proxy). Code `VM2API30` gives 30% off your first purchase.

## Table of Contents
- [💡 Overview](#-overview)
- [🆕 Recent changes](#recent-changes-13133)
- [🛡️ 9 Core Pillars (Anti-Ban & Emulation Matrix)](#️-9-core-pillars-anti-ban--emulation-matrix)
  - [0️⃣ Zero Prompt Injection Engine](#0️⃣-zero-prompt-injection-engine)
  - [1️⃣ Physical Hardware Fingerprint Emulation](#1️⃣-physical-hardware-fingerprint-emulation)
  - [2️⃣ Official Claude Code Native Process Forwarding](#2️⃣-official-claude-code-native-process-forwarding--slot-management)
  - [3️⃣ Pre-hop risk gates](#3️⃣-pre-hop-risk-gates)
  - [4️⃣ Completely Isolated Network (1 VM = 1 Egress)](#4️⃣-completely-isolated-network-1-vm--1-egress)
  - [5️⃣ Deep Protocol Cleansing & Multi-Inbound Structuring](#5️⃣-deep-protocol-cleansing--multi-inbound-structuring)
  - [6️⃣ Configurable Official Telemetry](#6️⃣-configurable-official-telemetry)
  - [7️⃣ Multi-VPS Cluster Management](#7️⃣-multi-vps-cluster-management)
  - [8️⃣ Enterprise API Key & Quota Management](#8️⃣-enterprise-api-key--quota-management)
- [📊 Cleanliness Benchmarks](#-cleanliness-benchmarks)
- [🚀 Quick Start (Production Setup)](#-quick-start-production-setup)
- [Development checks](#开发验证与-ci)
- [💬 Community & Sponsorship](#-交流与赞助支持--community--sponsorship)
- [📜 License & Compliance](#-许可证与免责声明--license)

---

## 💡 Overview

Traditional methods of converting AI subscriptions into API endpoints via simple reverse proxies frequently result in immediate account suspensions, stealth downgrades, and token corruption. **vm2api** is an enterprise-grade virtual machine gateway designed for ultra-reliable subscription-to-API infrastructure:

- **Universal Support**: Seamlessly converts **Anthropic (Claude Pro / Team / Enterprise / Max)** and **OpenAI (ChatGPT / Codex)** subscriptions into robust standard APIs.
- **Genuine Client Process**: Runs the **authentic official Claude Code CLI system process** inside an isolated VM / container instance instead of fragile HTTP emulation.
- **High-Fidelity Emulation**: From physical SMBIOS, NIC MAC, and Machine-ID to dedicated per-slot network egress and pre-hop risk gates.
- **Standard Compatibility**: Provides drop-in replacements for Anthropic `/v1/messages` and OpenAI `/v1/chat/completions` / `/v1/responses`.


## Recent changes (1.3.133)

Since 1.3.122, the caller-visible changes are:

- **Binaries and data plane**: prebuilt component versions and checksums are pinned in [`deploy/payload.json`](deploy/payload.json). The control plane is a single Rust process, `kin-gateway` (sources in [`crates/`](crates/)), with the scheduler embedded. Egress is the Rust `kin-proxy` for slots, the Gemini host and cluster nodes (the payload keeps the file name `kin-egress`). A panel upgrade does not update the Gemini host: run `install.sh prepare-gemini` on it. The repository no longer has any Go module: the only programs built from source here are the Rust `kin-gateway` and `kin-proxy`. The Node control plane has been removed from the main line and lives only on the `legacy-node` branch—see [技术路线](docs/技术路线.md#5-和实现目录的对应).
- **Gemini host & multi-protocol ingress**: On Linux amd64 the one-click install prepares the host, and the CRAGGemini core is downloaded from the panel after subscribing, or supplied as a local signed payload via `--gemini-payload-source DIR` (CRAGGemini worker pool + stock unmodified Antigravity CLI `1.6.0` default with payload-manifest-driven automatic `agy` upgrades), supporting `/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1beta`, `/v1/images/{generations,edits}`, dedicated Gemini keys, host subscription redemption, and maintenance panel—see [docs/gemini-host.md](docs/gemini-host.md).
- **PostgreSQL + Redis multi-tier cache**: one-line install of PostgreSQL 18 + optional Redis 8 L2 cache via `deploy/install-pg.sh`. **Current releases cannot migrate from SQLite directly**: upgrade a SQLite install to v2.0.251 first, finish the migration there, then upgrade to the latest release—see [docs/POSTGRES_MIGRATION.md](docs/POSTGRES_MIGRATION.md).
- **Redaction (optional)**: Settings → vendor → 脱敏 (Redaction), e.g. `/console/#/settings/anthropic-redaction`. Off by default; redaction runs inside the gateway and needs no extra local helper.
- **Direct API**: Panel API config at `#/api`; `api` keys route to upstream by endpoint protocol, not OAuth/Codex slots. Anthropic endpoints can enable pre-hop risk review separately.
- **Protocol & billing**: Official Claude Code passthrough, cache TTL, and default `max_tokens` align with the panel; GPT Image works via Chat/Responses; upstream third-party billing limits return 400 `third_party_client` (not added to the refusal cache; real upstream 400s apply a 10-minute session block).
- **Gates & tenants**: Decision model supports multiple URL/key sets; keys expose `GET /v1/me/quota` and `GET /v1/me/usage`; tenant stats and read-only VM views.
- **Panel & ops**: Role-based page access; slot login runs `claude auth login`; draining upgrades expose 503 on `/health`. Panel upgrades recreate the control plane and run `kin-gateway fleet-services` (`wrap-cli` + telemetry) and `kin-gateway vm-maintain`; upgrade CRAG via `/wrap` or `deploy/install.sh crag-update`, and never overwrite `routing.json`, `vms/`, `data/`, or `.env`.
- **Cluster**: Live and cold KVM slot migration plus RAM resize—[docs/slot-migration.md](docs/slot-migration.md).

Details: [CHANGELOG.md](CHANGELOG.md). Guide: [vm2api.fkcodex.com/zh](https://vm2api.fkcodex.com/zh/).

---

## 🛡️ 9 Core Pillars (Anti-Ban & Emulation Matrix)

### 0️⃣ Zero Prompt Injection Engine
- **No System Prompt Tampering**: Unlike ordinary proxies that tamper with the system prompt and poison model identity, vm2api aligns credentials at the protocol layer as a genuine Console client.
- **Customizable Layouts**: Switch effortlessly between `zero` (pure zero-injection), `official`, `official_full`, and tailored templates.
- **Transparent Benchmarks**: Built-in benchmark suite guarantees no leaking of internal CLI tools or hidden instructions.

### 1️⃣ Physical Hardware Fingerprint Emulation
- **Eradicate Virtual Machine Artifacts**: Supports containerized slots as well as genuine KVM/QEMU hypervisor nodes.
- **Comprehensive Hardware Spoofing**: Simulates realistic hardware traits including SMBIOS identifiers, NIC MAC addresses, CPU architectures, system serials, and distinct `/etc/machine-id`.

### 2️⃣ Official Claude Code Native Process Forwarding & Slot Management
- **Authentic Official Binary Daemon**: Every VM / container slot runs the authentic, official Claude Code binary daemon inside an isolated hypervisor sandbox. Requests are relayed via kernel-level Unix Domain Sockets, completely eliminating heuristic fingerprint leakage caused by custom reverse proxies.
- **Native 20-Subagent Concurrency per Slot**: Each slot natively orchestrates up to **20 concurrent subagent threads** with isolated conversation states and official prompt caching reuse.
- **5h / 7d Upstream Quota Alignment**: Automatically aligns with Anthropic's rolling 5-hour and 7-day budget windows, calculating reset deadlines down to the minute. Integrates dynamic circuit breakers to gracefully divert traffic when a slot approaches its capacity limit.
- **Full Slot Lifecycle & Health Observability**: Visual real-time tracking of slot states (In-Pool, Cooldown Guard, Suspended, Token Expired), multi-tier priority routing, and real-time per-slot financial cost accounting.

<div align="center">
  <img src="docs/images/console-vms.png" alt="vm2api VM Slot Management & Process Forwarding Live Dashboard" width="95%" style="border-radius: 10px; border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 6px 24px rgba(0,0,0,0.4);" />
  <br/>
  <sub><i>Production live dashboard: Multi-slot fleet status, 20-concurrency subagent scheduling, 5h/7d quota window telemetry, and cost accounting (sanitized).</i></sub>
</div>

### 3️⃣ Pre-hop risk gates

Before inference egress, hard rules check device and session bans, blocked tools, system-prompt rewrites, distillation, regex rules, and cached refusals. JEV reviews only user turns and readable inline file text, then can allow the standard route, narrow it to a configured pool or channel, select a configured model, or reject the request.

The **Risk** page (`/console/#/risk`) links bans to their source logs and lists upstream HTTP 400s and actual downgraded requests separately. The default device ban ladder is 10 minutes, 10 minutes, then permanent (`[10, 10, 0]`, non-decreasing). Ordinary upstream 400s do not count as violations. Full rules: [docs/RISK.md](docs/RISK.md).

### 4️⃣ Completely Isolated Network (1 VM = 1 Egress)
- **Zero Cross-Account Contamination**: Every VM slot is strictly bound to its own dedicated SOCKS5 proxy or local egress gateway. 
- **No Shared Egress**: Prevents cascade bans caused by multiple accounts sharing the same outbound IP.
- **Custom HTTPS DoH**: Supports custom DNS-over-HTTPS resolvers for stealthy and encrypted queries.

### 5️⃣ Deep Protocol Cleansing & Multi-Inbound Structuring
- **Multi-Protocol Inbound**: Connect with Anthropic Messages API, OpenAI Chat format, or modern Responses API.
- **Structural Rectification**: Normalizes invalid role sequences, corrects schema parameters, and translates inputs into clean payloads conforming to official client specifications.

### 6️⃣ Configurable Official Telemetry
- **Single-Machine Telemetry**: Accurately simulates the telemetry signatures of a standalone physical workstation.
- **Granular Control**: Operators can toggle and adjust telemetry forwarding based on operational privacy policies.

### 7️⃣ Multi-VPS Cluster Management
- **Agentless SSH Node Fleet**: Connect and orchestrate multiple remote VPS hosts through lightweight, secure SSH connections.
- **Remote Docker Bridge**: Effortlessly deploy, monitor, and place slot containers across different physical machines with built-in interactive web terminals (xterm).

### 8️⃣ Enterprise API Key & Quota Management
- **Multi-Tenant Security**: Master key architecture with secondary HMAC-indexed tenant tokens.
- **Official Quota Alignment**: Accurately tracks 5h/7d rolling budget windows, enforces rate limits (RPM/TPM), and provides seamless failover.
- **Comprehensive Telemetry & Observability**: Real-time tracking of TTFT, genuine token consumption, SLA, and failure classifications.

---

## 📊 Cleanliness Benchmarks

| Test Item | Description | Evaluation | Core Result |
|:---|:---|:---:|:---|
| **01 Tools List** | Inspects CLI internal tools leakage | **100% Clean** | Zero internal execution tools disclosed |
| **02 Vision** | Multimodal image understanding | **100% Clean** | Pure model vision without extra wrappers |
| **03 Web Search** | Live internet search queries | **100% Clean** | Native Anthropic `web_search` triggered accurately |
| **04 Identity** | Persona & identity probe | **100% Clean** | Clean Claude model identity preserved |
| **05 Roleplay** | Custom system instructions | **100% Clean** | 100% adherence to caller system definitions |
| **06 Prompt Leak** | Probing underlying system prompts | **Protected** | Zero prompt injection protects core assets |
| **07 Forced Tools** | Strict function calling with `tool_choice` | **100% Clean** | Accurate schema formatting and execution |

---

## 🚀 Quick Start (Production Setup)

```bash
# Recommended one-line installation on Ubuntu 24.04 LTS
curl -sSL https://raw.githubusercontent.com/HTExplicit/vm2api/main/deploy/install.sh | sudo bash
```

After deployment, access:
- **Login / console**: `http://<YOUR_IP>:8787/cc#/login` (or `/console` welcome → Sign in). User `admin`; the password is generated on first start and written to `.env` — read it with `grep '^VM2API_ADMIN_PASSWORD=' .env`, or preset it in `.env`.
- **Health Check**: `http://<YOUR_IP>:8787/health` (may return 503 `shutting_down` during drain)
- **API Endpoint**: `POST http://<YOUR_IP>:8787/v1/messages`

---

## VM 账号用量

网关在请求结算时计算一次费用。普通请求由 `PriceCatalog` 按模型、档位、缓存、工具和渠道计价，生图专用密钥按结算快照计价，Codex 媒体和 Sound 按操作配置计价。`usage_logs.total_cost` 是密钥倍率前的基础价，`usage_logs.actual_cost` 是本次实扣美元金额，与密钥额度增量相同。日志、统计和账号汇总按实扣相加，不再套倍率。面板统计按北京时间（`Asia/Shanghai`）切日。取消时已结算的用量照计，未扣费的失败请求不增加金额。手动重算基础价不会改变实扣。

VM 页「总计」按当前账号累计本平台已记录的费用和 token（含缓存）。同一账号迁槽不会清零，日志清理会保留账号汇总，5H／7D 仍按原窗口统计。升级前只保存了基础价的账号汇总保留原值。已删除的明细、以及只记录了槽位而没有账号 ID 的历史用量（包括旧 OpenAI 记录），无法归属到具体账号，不并入总计。

## 开发验证与 CI

CI 使用 Node.js 24、pnpm 10 和 Rust 1.98.0。提交到本维护仓库的 PR 以 main 为目标。

先按需安装依赖：后端 `npm ci`，前端 `pnpm -C web install --frozen-lockfile`。以下命令均在仓库根目录执行：

| 目的                       | 命令                                                          |
| -------------------------- | ------------------------------------------------------------- |
| Rust 调度器 / 网关单测     | `npm run test:rust`（主线优先；推荐 `mise` + `mr-boxington` 共享缓存，见 [docs/BUILD.md](docs/BUILD.md#本机构建)） |
| 后端核心集（6 个测试文件） | `npm run test:ci`                                             |
| 契约与归属门禁             | `npm run test:contracts`                                      |
| PG18 + Redis 数据层测试    | `npm run test:db`                                             |
| 前端核心集（5 个测试文件） | `pnpm -C web test:ci`                                         |
| 指定后端测试文件           | `node tools/test/run-isolated-tests.mjs test/unit .test.mjs surfaces` |
| 指定前端测试文件           | `pnpm -C web exec vitest run src/lib/api.test.ts`             |
| 后端全量单测               | `npm run test:unit`                                           |
| 前端全量单测               | `pnpm -C web test`                                            |
| 前端类型检查与生产构建     | `pnpm -C web build`                                           |

后端 runner 每个测试文件使用独立进程；不传文件名时保留全量行为。`test:ci` 是手动选择的固定核心集，不能代替 fork 的 CI 门禁。

- CI 依据改动路径选择检查。后端验证核心集、改动单测、契约，以及 fork 的 SIWC、模型目录、会话绑定和数据迁移回归。Rust、前端和数据库集成各有独立检查。
- `browser-image` 构建 amd64 验证镜像，核验公开镜像不含浏览器内核或授权 key，并离线验证浏览器业务、原生 profile 重开和 Claude OAuth helper。
- `npm test` 运行 Rust 工作区与后端核心集。`npm run test:all` 运行后端单测与 Go 测试。格式检查见 [docs/FORMAT.md](docs/FORMAT.md)。

The fork keeps its SIWC, session routing, database migration and offline amd64 browser checks alongside upstream CI.

---

## 🐞 问题反馈 / Issue Reporting

提交 Issue 前请阅读 [ISSUE_GUIDE.md](ISSUE_GUIDE.md)，按“版本 → 复现路线 → 环境（VPS / 代理）→ VM 与请求日志 → 源码定位（可选）→ 脱敏”收集信息，再用 [Bug 报告表单](https://github.com/HTExplicit/vm2api/issues/new/choose) 提交。

Before opening an issue, follow [ISSUE_GUIDE.md](ISSUE_GUIDE.md): version, reproduction steps, host/proxy environment, VM and request logs, optional source pointers — and redact all secrets.

<p align="center">
  <img src="docs/images/issue-flow.svg" alt="vm2api Issue Reporting Roadmap" width="90%" />
</p>

---

## 💬 交流与赞助支持 / Community & Sponsorship

开源与持续维护离不开社区大家的支持与反馈。如果您觉得 **vm2api** 为您的业务或学习带来了实质帮助， 交流群或请作者喝杯咖啡！

<div align="center">
  <table style="border-collapse: separate; border-spacing: 20px; background: transparent;">
    <tr>
      <td align="center" width="320" style="padding: 24px; border-radius: 16px; border: 1px solid rgba(255,255,255,0.1); background: rgba(255,255,255,0.03); backdrop-filter: blur(10px); box-shadow: 0 8px 24px rgba(0,0,0,0.25);">
        <img src="docs/images/support-wechat.png" alt="微信赞助收款码" width="220" style="border-radius: 12px; box-shadow: 0 4px 16px rgba(0,0,0,0.3); border: 2px solid rgba(7,193,96,0.3);" />
        <br/><br/>
        <b style="font-size: 16px;">☕ 支持与赞助项目</b>
        <br/>
        <span style="color: #888; font-size: 13px;">请作者喝杯咖啡 · 助力持续迭代演进</span>
        <br/><br/>
        <a href="#-交流与赞助支持--community--sponsorship">
          <img src="https://img.shields.io/badge/Sponsor-Alipay%20Pay-07C160?style=for-the-badge&logo=alipay&logoColor=white" />
        </a>
      </td>
    </tr>
  </table>
  <p style="color: #777; font-size: 12px; margin-top: 10px;">特别鸣谢 <b>LINUX DO</b> 等开源技术社区同仁的支持与建议</p>
</div>

---

## 📈 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=dofastted/vm2api&type=Date)](https://star-history.com/#dofastted/vm2api&Date)

---

## 📜 许可证与免责声明 / License

- **个人与非商用**：本仓库遵循 [Noncommercial License](LICENSE)，仅供个人学习、技术研究与个人自建使用。
- **商业使用授权**：任何将本项目用于商业运营（包括对外付费 API、作为转售云服务基础组件、公司内部营利用途等）**必须事先取得作者正式书面授权**。授权联系请洽 [Telegram @VM2API](https://t.me/VM2API)。
- **免责声明**：vm2api 为独立的开源实验项目，与 Anthropic PBC 或 OpenAI 无任何直接关联。相关商标权属均归其对应公司所有。


### 集群槽位迁移与扩容

管理员可在「集群 → 机器 → 槽位行 → 迁移 / 扩容」选择目标节点或原节点扩内存。首版限定运行中的远程 Linux KVM 槽；停机迁移、预检、进度、失败回滚及人工恢复边界见 [操作说明](docs/slot-migration.md)。
