# 发布流程（CI 制品 → GitHub Release / GHCR）

> 最后更新：2026-12-09（`ci.yml` 一次构建，发布只复用制品）
> 相关文件：`.github/workflows/ci.yml`、`.github/workflows/publish-binaries.yml`、
> `.github/workflows/publish-docker-image.yml`、`.github/scripts/resolve-ci-run.mjs`。

## 1. 模型

全部可发布制品只在 `ci.yml` 中构建一次并完成验证，发布 workflow 只下载、校验并上传同一批
制品，**不安装依赖、不重新编译、不重建镜像**。因此一次发布的可信边界是「某个 main 提交上的
一次成功 CI run」，而不是发布时的工作区状态。

| 阶段 | workflow | 触发 | 产物 |
| --- | --- | --- | --- |
| 构建与验证 | `ci.yml` | main 推送、所有 PR、手动 | 7 平台二进制、`web/`、标准/CJK 双架构 OCI |
| 发布 Release | `publish-binaries.yml` | `v*` tag、手动 | 7 个平台压缩包 |
| 发布镜像 | `publish-docker-image.yml` | `v*` tag、手动 | GHCR 四个 tag |

CI 制品的保留期为 90 天；超过保留期后无法补发，只能对同一提交重新运行 `ci.yml` 再发布。

## 2. 制品清单

| 制品名 | 内容 |
| --- | --- |
| `duckai-cpa-windows-x64` | `duckai-cpa.exe`、`RUN-README.txt`、`build-metadata.json` |
| `duckai-cpa-linux-x64` | glibc x64 二进制与元数据 |
| `duckai-cpa-linux-x64-musl` | musl x64 二进制与元数据（镜像来源） |
| `duckai-cpa-linux-arm64` | glibc arm64 二进制与元数据 |
| `duckai-cpa-linux-arm64-musl` | musl arm64 二进制与元数据（镜像来源） |
| `duckai-cpa-darwin-x64` | macOS Intel 二进制与元数据 |
| `duckai-cpa-darwin-arm64` | macOS Apple Silicon 二进制与元数据 |
| `duckai-cpa-web` | 管理后台构建产物（各平台二进制共用） |
| `duckai-cpa-image-oci` | 标准镜像 OCI 归档与 `build-metadata-standard.json` |
| `duckai-cpa-image-oci-cjk` | CJK 镜像 OCI 归档与 `build-metadata-cjk.json` |

每个 `build-metadata.json` 记录 `commit`、`run_id`、`run_attempt`、`platform`、`binary_sha256`、
`web_dist_sha256` 与 `workflow`。发布 workflow 用它做三重校验：二进制 SHA256 与记录一致、
`commit`/`run_id` 与解析出的 CI run 一致、7 个平台的 `web_dist_sha256` 完全相同。镜像元数据额外
校验 `platforms` 必须为 `["linux/amd64", "linux/arm64"]`，并用 `skopeo inspect --raw` 复核索引。

## 3. 版本与 tag 规则

- tag 形如 `v0.1.0`、`v0.1.0-beta.12`；字符集为字母、数字、`_`、`.`、`-`，首字符为字母/数字/`_`。
- **tag 必须指向 main 上已经完成且成功的 `ci` push run**。`ci.yml` 不在 tag 上运行；
  tag 推送只启动发布，发布再用 `.github/scripts/resolve-ci-run.mjs` 反查该提交的 CI run。
- 解析只做一次：提交没有 CI run、run 仍在运行、run 失败、run 属于其他分支/其他 workflow/其他提交，
  都立即失败，不轮询等待、不改用其他 run。
- 版本不可覆盖：Release 已存在、GHCR 的 `<version>` 或 `<version>-cjk` 已存在时发布失败。
  `latest` 与 `latest-cjk` 是滚动标签，tag 触发发布会一并更新。
- 不提供 draft 入口。tag 触发一律创建正式 Release（beta/rc 名称也按正式 Release 处理，
  需要 prerelease 标记时走手动触发）。

## 4. 标准发布步骤

```bash
# 1. 确认本地 main 与远端一致，且该提交的 CI 已全绿
git fetch origin
git rev-parse HEAD
git rev-parse origin/main
gh run list --workflow ci.yml --branch main --limit 5

# 2. 打 annotated tag 并推送（不要复用已有 tag）
git tag -a v0.1.0-beta.12 -m "v0.1.0-beta.12"
git push origin v0.1.0-beta.12

# 3. 观察两个发布 workflow
gh run list --limit 5
gh run watch <run-id>
```

推送 tag 后 `publish-binaries` 与 `publish-docker-image` 会并行启动。任一失败时先读日志定位原因；
失败通常意味着 CI 制品与 tag 提交不匹配、制品过期或目标版本已存在，**不得**通过重建制品、
改写 tag 或删除远端版本来绕过。

## 5. 手动补发

手动触发适用于 tag 已存在但发布失败、或需要显式标记 prerelease 的情况。两个 workflow 都必须
填写 `version` 与 `ci_run_id`，其中 `ci_run_id` 必须是该 tag 提交上成功的 `ci` push run。

```bash
# 查该提交的 ci run
gh run list --workflow ci.yml --branch main --commit <sha> --limit 5

gh workflow run publish-binaries.yml \
  -f version=v0.1.0-beta.12 \
  -f ci_run_id=<run-id> \
  -f prerelease=false

gh workflow run publish-docker-image.yml \
  -f version=v0.1.0-beta.12 \
  -f ci_run_id=<run-id> \
  -f also_latest=true
```

手动触发同样不允许覆盖已存在的 Release 或版本镜像。若 tag 尚未推送，先推送 tag：解析器要求
远端存在该 tag，且 tag 指向的提交与 CI run 的 `head_sha` 相同。

## 6. 发布结果

GitHub Release 附件固定为 7 个压缩包，不含 `SHA256SUMS.txt`：

```text
duckai-cpa-windows-x64.zip
duckai-cpa-linux-x64.tar.gz
duckai-cpa-linux-x64-musl.tar.gz
duckai-cpa-linux-arm64.tar.gz
duckai-cpa-linux-arm64-musl.tar.gz
duckai-cpa-darwin-x64.tar.gz
duckai-cpa-darwin-arm64.tar.gz
```

GHCR 镜像为 `ghcr.io/landminehq/duckai-cpa` 的四个 tag：

| tag | 内容 |
| --- | --- |
| `<version>` | 标准镜像（Alpine + CA + libstdc++ + musl 二进制） |
| `<version>-cjk` | 标准镜像 + 单字体 TTF（`DUCKAI_PDF_FONT` 指向它） |
| `latest` | 最近一次 tag 发布的标准镜像 |
| `latest-cjk` | 最近一次 tag 发布的 CJK 镜像 |

四个 tag 均为 `linux/amd64` 与 `linux/arm64` 的多架构索引。

## 7. 核验

```bash
# Release：非 draft、非 prerelease、7 个附件、指向被 CI 验证过的提交
gh release view v0.1.0-beta.12 \
  --json isDraft,isPrerelease,tagName,targetCommitish,assets

# 镜像 tag 与平台
skopeo inspect --raw docker://ghcr.io/landminehq/duckai-cpa:v0.1.0-beta.12 \
  | jq -r '.manifests[] | "\(.platform.os)/\(.platform.architecture)"'
skopeo inspect --raw docker://ghcr.io/landminehq/duckai-cpa:v0.1.0-beta.12-cjk \
  | jq -r '.manifests[] | "\(.platform.os)/\(.platform.architecture)"'
```

无 `skopeo` 的机器可通过 GHCR Registry API 读取同一份索引：

```bash
IMAGE=landminehq/duckai-cpa
TOKEN=$(curl -fsS "https://ghcr.io/token?service=ghcr.io&scope=repository:${IMAGE}:pull" | jq -r .token)
curl -fsS -H "Authorization: Bearer ${TOKEN}" \
  -H 'Accept: application/vnd.oci.image.index.v1+json' \
  "https://ghcr.io/v2/${IMAGE}/manifests/v0.1.0-beta.12" \
  | jq -r '.manifests[] | "\(.platform.os)/\(.platform.architecture)"'
```

容器运行验证由 `ci.yml` 的 `images` job 完成：`skopeo copy` 把 amd64 镜像加载进 Docker，
标准与 CJK 变体各自断言 `/healthz`、`/admin/`、`/admin/api/overview`、`/v1/models`，CJK 额外
断言 `DUCKAI_PDF_FONT` 存在且字体文件非空。该过程不访问真实 duck.ai。

## 8. 常见失败

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `commit ... has no ci push run on 'main'` | tag 指向的提交没有 main CI | 先让该提交在 main 上跑完 `ci.yml` |
| `is still running` | CI 尚未结束 | 等待 CI 完成，发布不做轮询 |
| `concluded 'failure'` | CI 失败 | 修复后重新提交、等新 CI 全绿，再对新提交打 tag |
| `release ... already exists` | 版本已发布 | 换新版本号；不得覆盖或删除既有 Release |
| `GHCR tag ... already exists` | 版本镜像已存在 | 换新版本号；`latest`/`latest-cjk` 除外 |
| `archive sha256 mismatch` | 制品被替换或下载不完整 | 重新触发发布；仍失败则重跑 `ci.yml` |
| `was built from a different web bundle` | 各平台前端产物不一致 | 视作 CI 缺陷，修复后重新构建 |

## 9. 与文档站的关系

`deploy-docs.yml` 独立于发布流程：`docs-site/**` 变更推送到 main 即构建并部署 GitHub Pages，
不需要 tag，也不消费 CI 制品。
