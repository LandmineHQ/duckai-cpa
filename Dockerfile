# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# DuckAI CPA — 极简运行时镜像（单文件 musl 二进制 + Alpine）
#
# 同一文件覆盖两种构建来源，final target 明确区分：
#
#   CI / 正式发布（二进制与 web 已由 ci workflow 原生 runner 编译并冒烟，镜像只装配）：
#     docker buildx build --target runtime     --platform linux/amd64,linux/arm64 .
#     docker buildx build --target runtime-cjk --platform linux/amd64,linux/arm64 .
#     要求先有 dist/linux-<arch>-musl/duckai-cpa（scripts/build-exe.mjs 产出）。
#
#   本地源码构建（compose 默认，从源码编译 web + musl 二进制，不需要预生成 dist/）：
#     docker compose up -d --build
#     DUCKAI_CPA_DOCKER_TARGET=runtime-cjk-source docker compose build   # 带中文 PDF 字体
#
# 运行层只有 alpine + ca-certificates + libstdc++（musl 运行时依赖）+ 二进制；
# 不装 Node.js、npm 或 node_modules。CJK target 额外带一个单字体 TTF
# （pdf-lib 不能嵌入 .ttc 集合，故在构建阶段用 pyftsubset 转出单 face）。
# ---------------------------------------------------------------------------

ARG ALPINE_TAG=3.20

# ===========================================================================
# A. 源码构建（仅供本地 compose：一次产出 web/ 与 linux-x64 musl 二进制）
# ===========================================================================
FROM node:24-bookworm-slim AS source-build

WORKDIR /app

# 从官方 Bun 镜像复用可执行文件（要求 Bun >= 1.4.4；--trim / --asset 需要新版）
COPY --from=oven/bun:1.4.4 /usr/local/bin/bun /usr/local/bin/bun

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY webapp ./webapp
COPY config ./config
COPY src ./src
COPY scripts/build-exe.mjs ./scripts/build-exe.mjs
RUN npm run build:web \
 && node scripts/build-exe.mjs --target=bun-linux-x64-musl --skip-web-build

# ===========================================================================
# B. CJK 字体（TTC → pdf-lib 可嵌入的单字体 TTF）
# ===========================================================================
FROM node:24-bookworm-slim AS cjk-font

RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-wqy-zenhei fonttools \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /fonts \
 && pyftsubset /usr/share/fonts/truetype/wqy/wqy-zenhei.ttc \
      --font-number=0 \
      --output-file=/fonts/wqy-zenhei.ttf \
      --unicodes='*' \
      --layout-features='*' \
 && test -s /fonts/wqy-zenhei.ttf

# ===========================================================================
# C. 运行时基座（所有 final target 共用；不含二进制与字体）
# ===========================================================================
FROM alpine:${ALPINE_TAG} AS runtime-base

ARG APP_VERSION=""

ENV DUCKAI_CPA_VERSION=${APP_VERSION} \
    DUCKAI_CPA_HOST=0.0.0.0 \
    DUCKAI_CPA_PORT=8787 \
    DUCKAI_CPA_DATA_DIR=/data \
    NODE_ENV=production

LABEL org.opencontainers.image.title="duckai-cpa" \
      org.opencontainers.image.description="Duck.ai -> OpenAI-compatible gateway with admin dashboard (single-binary image)" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.licenses="MIT"

# ca-certificates: HTTPS 出站必需；libstdc++: Bun musl 运行时依赖。
RUN apk add --no-cache ca-certificates libstdc++ \
 && addgroup -S -g 10001 duckai \
 && adduser -S -D -H -u 10001 -G duckai duckai \
 && mkdir -p /data \
 && chown -R duckai:duckai /data

# 上游异常时 /healthz 仍返回 200（body.upstream.ok=false），这里只检查进程可响应；
# start-period 60s 容忍启动时的挑战预热/身份初始化。
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${DUCKAI_CPA_PORT}/healthz" || exit 1

USER duckai

VOLUME ["/data"]

EXPOSE 8787

# 二进制自身处理 SIGTERM/SIGINT（优雅关闭 SSE 与原子写）
STOPSIGNAL SIGTERM

# ===========================================================================
# D. CI 用 final target：二进制来自构建上下文 dist/（已由 ci 验证）
# ===========================================================================
FROM runtime-base AS runtime

# 装配阶段需要 root：/usr/local/bin 归 root，COPY 进来的临时二进制也归 root，
# 非 root 用户执行 mv 会报 “Operation not permitted”。运行前会切回 duckai。
USER root

ARG TARGETARCH=amd64

# 两个架构的二进制都放进构建上下文；按 TARGETARCH 选一个，缺失直接失败。
COPY dist/linux-x64-musl/duckai-cpa /tmp/duckai-cpa-amd64
COPY dist/linux-arm64-musl/duckai-cpa /tmp/duckai-cpa-arm64
COPY dist/linux-x64-musl/RUN-README.txt /usr/local/share/duckai-cpa/RUN-README.txt

RUN case "${TARGETARCH}" in \
      amd64) mv /tmp/duckai-cpa-amd64 /usr/local/bin/duckai-cpa ;; \
      arm64) mv /tmp/duckai-cpa-arm64 /usr/local/bin/duckai-cpa ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && rm -f /tmp/duckai-cpa-amd64 /tmp/duckai-cpa-arm64 \
 && chmod 0755 /usr/local/bin/duckai-cpa \
 && test -s /usr/local/bin/duckai-cpa

USER duckai

ENTRYPOINT ["/usr/local/bin/duckai-cpa"]

FROM runtime AS runtime-cjk

# 单字体 TTF：pdf-lib 只能嵌入单 face；.ttc 集合会在 embedFont 处失败。
COPY --from=cjk-font --chown=duckai:duckai /fonts/wqy-zenhei.ttf /usr/local/share/duckai-cpa/wqy-zenhei.ttf

ENV DUCKAI_PDF_FONT=/usr/local/share/duckai-cpa/wqy-zenhei.ttf

RUN test -s "$DUCKAI_PDF_FONT"

ENTRYPOINT ["/usr/local/bin/duckai-cpa"]

# ===========================================================================
# E. 本地源码构建用 final target：二进制来自 source-build（仅 x64）
# ===========================================================================
FROM runtime-base AS runtime-source

# 与 runtime 一致：先以 root 装配二进制，再切回运行用户 duckai。
USER root

COPY --from=source-build /app/dist/linux-x64-musl/duckai-cpa /usr/local/bin/duckai-cpa
COPY --from=source-build /app/dist/linux-x64-musl/RUN-README.txt /usr/local/share/duckai-cpa/RUN-README.txt

RUN chmod 0755 /usr/local/bin/duckai-cpa && test -s /usr/local/bin/duckai-cpa

USER duckai

ENTRYPOINT ["/usr/local/bin/duckai-cpa"]

FROM runtime-source AS runtime-cjk-source

COPY --from=cjk-font --chown=duckai:duckai /fonts/wqy-zenhei.ttf /usr/local/share/duckai-cpa/wqy-zenhei.ttf

ENV DUCKAI_PDF_FONT=/usr/local/share/duckai-cpa/wqy-zenhei.ttf

RUN test -s "$DUCKAI_PDF_FONT"

ENTRYPOINT ["/usr/local/bin/duckai-cpa"]
