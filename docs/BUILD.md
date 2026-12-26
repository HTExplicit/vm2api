# 版本与构建

git 里只有源码。`bin/`、`web/dist`、`share/crag`、`share/os` 与 `share/wrap-cli` 里的 ELF / glibc / 客体系统资产都不进 git：

- `web/dist`、Rust 二进制（控制面 `kin-gateway`、出口代理 `kin-proxy`，Rust 1.98.0）由源码编译（镜像构建内或本机），不随 `deploy/payload.json` 分发。仓库已无 Go 模块。
- 来源可核验的 linux amd64 kernel / helper、`cli-node`、完整签名加密 CRAG 包（`6.0.47`）、glibc shim 与 `crag-debian13`（`1.1.0`）客体资产由 [`deploy/payload.json`](../deploy/payload.json) 按大小和 SHA-256 钉住。清单的 `release` 指向已公开、不可变的 payload Release（可为独立 prerelease），不是必须自指应用版本；`npm run fetch:payload`（默认含 OS 资产，传 `--skip-os` 可跳过 409 MiB `share/os/crag-debian13`，传 `--crag-debian13` 仅拉取 OS 资产）与镜像构建使用同一份清单，校验失败即停止。来源与完整性校验不等于生产运行验收。CRAGGemini 载荷不再公开分发，仅通过 `--gemini-payload-source DIR` 使用本地签名载荷；`deploy/payload.json` 仅保留其验签公钥摘要 `geminiPublicKeyPin`。

## 完整应用交付

发版先取得最新 `origin/main` 和应用正式版；若正式版包含尚未进入 `main` 的提交，先保留历史地合入。上游更新固定到审阅过的正式 Release，不自动跟随上游 `main`。

1. 下载并校验目标正式版清单引用的完整资产集，只更新来源可核验的成员，不从未提交的本地 `bin/` 取出厂文件。`--pin` 会重算全部本地文件，仅用于已完整核验的隔离 staging；再以 `--check` 校验、`--stage <目录>` 导出同名资产。
2. 保持载荷下载源与应用版本分离。清单只引用已经公开下载的不可变发行；CRAG 的 `crag_release` 指定独立安装包版本，完整归档由 `dist/crag-v2-licensed-amd64.tar.gz` 清单项交付，并与同包九个出厂成员核验签名和字节一致。
3. 镜像出厂包使用清单 `crag_release` 指定的 standard 版本；宿主首次缺少工厂时预装，已有工厂、自定义来源及下载选择保留。常规版本列表只展示标准包，历史 legacy 包保留显式完整标签下载；它们不进入默认载荷、standard 工厂或 22 个发行附件。迁移保持原授权材料和现有槽选择；预装不激活授权或切换内核。提交清单、构建来源、应用 `VERSION` 与 `CHANGELOG.md`，通过 PR CI 后合并。tag 落在包含这些改动的云端合并结果，不能重打历史 tag。
4. 推送 tag 后先建草稿 Release，再构建并推送 linux/amd64 控制面版本镜像。`scripts/release-assets.mjs` 从该最终镜像的精确 digest 提取 21 个上游固定资产（含 `kin-egress`），按清单逐项核对官方附件及 CRAG 归档签名后生成 `build-provenance.json`，共 22 个附件。
5. 核对附件与镜像，并确认 GHCR 匿名可读取后，工作流才移动 `latest` 并公开 Release。当前不构建 ARM64 helper、ARM64 控制面镜像或多架构 manifest；不另附 `payload.json` 或 `SHA256SUMS`。
6. 发布后按目标版本部署并核验控制面与运行中进程。包下载和出厂文件更新不代表槽内进程已更新；安装、升级与恢复保持现有启停、人工调度及内核选择。CRAG 原生交接只按运行中内核声明的能力启用。

## Codex 共享内核独立维护

管理员可在「内核管理」检查、安装或回退本机 Linux x64 共享内核。Rust 网关检查时读取上游 main 的 `config/codex-kernel-updates.json`，目录尚未发布（404）时使用随包清单。维护者验证目标组合后，按控制器 VERSION、随包二进制 SHA-256、平台和 ABI 添加条目。无需修改应用代码。下载只使用本仓库 Release 的 `kin-codex-kernel`，安装时重新核对目录、大小、摘要，并在独立 Unix socket 上验证健康状态与 ABI 2 多账号能力。

候选文件保存在数据目录的 `codex-kernels/`。验证失败不改变当前选择。切换和回退在没有其他在途请求时按需生效，持续繁忙时可能需要等待。运行异常可离线回退上一版，再回到随包版。控制器版本或随包摘要变化时自动使用随包版。蓝绿交接期间暂停维护。逐槽模式、远端槽镜像和自定义路径继续使用原配置。

推理 UA 为 auto 时由实际运行内核决定。独立升级不会修改手填 UA、模型目录、价格或账号权限。需要配套控制面变更时仍须升级完整应用。

## Codex 组件版本与历史资产

Codex kernel `0.5.26` 是组件版本（对应 `payload-2026.12.26-codex-kernel-0.5.26`），不是应用版本；随完整应用清单、Release 和镜像交付。私有源码不进入公开 git；早期历史 `codex-kernel-v0.1.1` / `codex-kernel-v0.1.2`（见 [0.1.2 构建记录](releases/codex-kernel-v0.1.2.json)）资产保持不变，作为历史可校验记录，不作为完整应用升级替代方案。正常升级使用应用 `v*` Release；不要把只替换 `bin/kin-codex-kernel` 当作完整部署。VM Analytics 的槽内身份采集、开关和出口边界见 [OpenAI 传输与隐私](PANEL_API.md#openai-传输与隐私)。

## 版本怎么记

| 记号 | 谁写 | 含义 |
|---|---|---|
| 仓库根 `VERSION` | 人改 | 对外 semver，和 tag 对齐 |
| git tag `v*` | 人打 | 触发 Release 工作流 |
| Actions run 的 commit SHA | GitHub | 对照源码与构建；不再单独上传 `VERSION.txt` |

`VERSION` 是唯一应用版本来源；`package.json` / lockfile 不再重复记录版本。发版当天改 `VERSION` 和 [CHANGELOG.md](../CHANGELOG.md)，再打 annotated tag。`Dockerfile` 把这两个文件拷进控制面镜像，面板才能读当前版本。一键脚本 `deploy/install.sh` 按 GitHub Release tag 升级，不改版本文件。

## 打一个 Release

仓库要有 `contents: write`。流程在 `.github/workflows/release.yml`。

```bash
version=$(cat VERSION)
git tag -a "v$version" -m "vm2api v$version"
git push origin "v$version"
```

`v*` tag 触发上述草稿、构建、核验与发布流程。面板按应用 Release 的同名附件下载 kernel / CLI；`kin-egress` 与其他发布附件来自同一最终镜像：

| 文件 | 角色 |
|---|---|
| `kin-kernel` | Claude Code 槽内核（payload，推理必带） |
| `kin-codex-kernel` | Codex 槽内核（payload，`0.5.26`） |
| `kin-oauth-auth` | OAuth / Setup Token 换票服务二进制（payload；源码不随部署上传） |
| `kin-computer` | 槽位计算机身份生成二进制（payload） |
| `kin-egress` | Rust 出口代理 `kin-proxy`，沿用旧文件名（amd64 走 payload；ARM64 控制面镜像里是源码编的同一份拷贝） |
| `kin-proxy-linux-amd64` | Rust 出口代理（从 amd64 控制面镜像里取出后附到 Release） |
| `kin-proxy-linux-arm64` | ARM64 附件 |
| `cli-node` | 槽内标准 wrap CLI（payload） |
| `kin-kernel-crag` / `cc-node` | **已退役**（v1.5 标准安装/升级流程不再使用；仅作历史兼容保留） |

手动重跑正常发行时选择同一不可变 tag。已有草稿可通过 `workflow_dispatch` 的恢复参数复用该 tag 提交对应、CI 成功且摘要匹配的验证镜像；只重填草稿，不改已公开版本附件或历史 tag。
> Rust 二进制 `kin-gateway` / `kin-proxy` 随仓库源码在 Docker 多阶段构建或本机编译，**不进** `deploy/payload.json`。控制面只启动 `kin-gateway`（调度器内嵌在进程里）。节点接入是 amd64 静态 `kin-proxy slot-gate`：控制面每请求一条 TLS 连接直达节点槽位。
>
> 旧版本的 Go 程序 `kin-worker`、`kin-slot-gate` 不再随 payload、镜像和 Release 附件分发。回滚到旧版本（如 `v2.0.268`、`v2.0.257`）时由旧版镜像自带。

当前控制面使用 `Dockerfile` 多阶段构建，仅发布 amd64。镜像包含控制台、从源码编译的 helper 和固定 payload；Shard 浏览器内核在部署端安装，公开镜像不含内核或授权 key。

槽位 OS 镜像由 `.github/workflows/guest-images.yml` 独立发布：main 上 `docker/kin-os/`、`docker/kin-kvm/` 或该 workflow 有变化时触发，也可手动运行。四种系统并行构建，各用独立缓存；普通应用发版不再重复构建槽位 OS / KVM runner 镜像。

KVM runner 镜像（`ghcr.io/dofastted/kin-kvm-{ubuntu,debian,arch,fedora}`）在同一 workflow 的 `kvm` job 构建：单 Dockerfile `docker/kin-kvm/` + `ARG CLOUD_IMAGE_URL`（官方 cloud image URL 见 `scripts/lib/os-catalog.mjs` 的 `kvm.cloud_image`）。本机构建：

```bash
node docker/kin-kvm/build.mjs ubuntu          # 与 kin-os 同语义：--force / --pull / --pull-only / 过滤器
```

装到机器上（Compose 部署可跳过，镜像入口会把镜像内的同名文件写进挂载的 `bin/`）：

```bash
install -m 755 kin-kernel kin-egress kin-codex-kernel kin-oauth-auth /opt/vm2api/bin/
```

然后按 [DEPLOY.md](DEPLOY.md) 指环境变量。槽进程不是 root：权限必须是 `755`，不要 `700`。

控制面镜像：`docker compose -f docker-compose.yml -f docker-compose.build.yml build` 在镜像内编控制台与 Rust 二进制并下载 payload（带 `--skip-os`），构建机需要能访问 GitHub Release（见 [DEPLOY.md](DEPLOY.md#安装)）。槽位 `kin-os/*` 首次启动编 ubuntu，或 `node docker/kin-os/build.mjs`；KVM 槽编 `kin-kvm-*`，或 `node docker/kin-kvm/build.mjs`。

## 本机构建

依赖：Node 24（编前端和跑脚本，控制面运行时不用 Node）、Rust 1.98.0、pnpm 10、python3（官方 CLI PTY 脚本）。OAuth 换票由控制面 spawn `bin/kin-oauth-auth` 完成；本地构建私有产物不上传到公开控制面。槽内 kernel / wrap CLI 用 payload ELF，不要在本机重编 Claude Code。

```bash
npm ci
pnpm -C web install --frozen-lockfile

npm run fetch:payload     # bin/kin-{kernel,codex-kernel,oauth-auth,computer,egress}、share/wrap-cli、share/crag（传 --skip-os 可跳过 share/os/crag-debian13；传 --crag-debian13 仅拉 OS 资产）
npm run build:gateway     # bin/kin-gateway（控制面）
npm run build:proxy       # bin/kin-proxy（出口代理）
npm run build:web         # web/dist
```

> **本地 Rust 共享编译缓存（推荐）**：仓库根的 [`mise.toml`](../mise.toml) 锁定 Rust `1.98.0` 并启用 `mr-boxington`/`mbx` 共享缓存。请勿手动设置 `CARGO_TARGET_DIR` 覆盖托管目录；需要手动清理当前工作区可执行 `mbx clean`，单次绕过用 `MBX_DISABLE=1 cargo ...`。未安装 `mise` 时直接使用 `rustup` 的 `cargo +1.98.0`。


格式：和 CI 同一套，全文 LF。说明见 [FORMAT.md](FORMAT.md)。

```bash
npm run format
npm run format:check
```

## 验证

```bash
npm run test:repo         # test/unit：脚本、契约、镜像与 Python 宿主
npm run test:contracts    # 契约与归属门禁
npm run test:rust         # Rust 工作区单测
pnpm -C web test:ci       # 前端核心单测
npm run test:web          # 前端全量单测（要先 pnpm -C web install）
```

维护仓库的 CI 对 main 的提交与 PR 按改动路径检查 Rust、前端、数据库和发布脚本，支持手动构建隔离的 amd64 验证镜像。

## 升级一台已部署的机

生产环境推荐使用 `deploy/install.sh upgrade`（同时覆盖控制面、Gemini 宿主、CRAG 默认更新 `kin-gateway update-crag` 与 `wrap-cli` 同步）或面板一键更新（`scripts/panel-upgrade.sh` 重建控制面后调用无参 `kin-gateway fleet-services` 同步 `wrap-cli` 与 telemetry 并运行 `kin-gateway vm-maintain`；升级 CRAG 请通过面板 `/wrap` 或 `deploy/install.sh crag-update`）。详细步骤与注意事项见 [DEPLOY.md](DEPLOY.md)。

**Compose（通用）**

```bash
cd /opt/vm2api
git pull
docker compose up -d --build
curl -sS --noproxy '*' http://127.0.0.1:8787/health
```

槽位容器不会被升级脚本无条件 `docker rm`。一键更新不主动拉取最新 CRAG 或当前应用版本的 CLI，收尾仍按当前模板或已选缓存同步适用槽：有字节变化时可能重启运行中的 dataplane，停止槽保持停止；集群槽按内容哈希复用或更新镜像。这不是永久固定槽内版本。仅在明确需要延后时使用 `--no-sync-wrap`。

不用 Docker 直接运行控制面不是受支持的部署方式，见 [DEPLOY.md](DEPLOY.md#不用-docker-跑控制面)。

静态 HTML / `web/dist` 单独更新不必重启。同一轮不要 restart 两次，不要 `stop` 后不拉起。


---

交流见仓库 [README](../README.md)。
