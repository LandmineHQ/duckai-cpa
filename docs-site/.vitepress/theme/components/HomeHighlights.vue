<template>
  <div class="vp-doc docs-home-extra">
    <section class="hero-figure" aria-label="DuckAI CPA 总览">
      <ThemedSvg
        name="hero-gateway"
        alt="左侧为任意 OpenAI 客户端，中间是含联网搜索、生图与发送按钮的对话框，右侧经身份、会话与协议层接入 duck.ai"
        caption="任意 OpenAI 客户端 → 网关对话框（联网搜索 / 生图 / 发送）→ 身份、会话与协议层 → duck.ai"
        eager
      />
    </section>

    <section class="stats-strip" aria-label="项目概览">
      <div class="stat">
        <strong>OpenAI</strong>
        <span>兼容 API</span>
      </div>
      <div class="stat">
        <strong>1</strong>
        <span>单文件 / 容器</span>
      </div>
      <div class="stat">
        <strong>多身份</strong>
        <span>池化与路由</span>
      </div>
      <div class="stat">
        <strong>SQLite</strong>
        <span>会话与历史</span>
      </div>
    </section>

    <section class="feature-gallery" aria-label="核心能力">
      <article class="feature-card">
        <ThemedSvg
          name="feature-openai-bridge"
          alt="OpenAI 兼容端点汇入协议转换桥，输出流式增量、搜索引用、图片上下文与客户端工具调用"
        />
        <h3>一套接口，接入所有客户端</h3>
        <p>
          Chat Completions、Responses、Images、Compact 与 Models 全部遵循 OpenAI 形状；
          流式增量、搜索引用、图片上下文和客户端工具调用由同一个转换层输出。
        </p>
        <a href="./guide/features">查看协议细节 →</a>
      </article>

      <article class="feature-card">
        <ThemedSvg
          name="feature-identity-pool"
          alt="会话按免费池与付费池分流：匿名身份、订阅身份、额度冷却跳过与 token 自动续期"
        />
        <h3>多身份池与双池路由</h3>
        <p>
          免费模型走匿名身份、付费模型走订阅身份；会话只绑定一次，冷却身份自动跳过，
          refresh token 到期前自动续期并同步到绑定身份。
        </p>
        <a href="./guide/subscriptions">了解订阅机制 →</a>
      </article>

      <article class="feature-card">
        <ThemedSvg
          name="feature-session-pdf"
          alt="输入超过 20k 字符后，旧对话渲染为 conversation-context.pdf，工具协议渲染为 client-tools.pdf"
        />
        <h3>网关是会话的唯一所有者</h3>
        <p>
          超过 20k 字符时，旧上下文与客户端工具协议分别渲染为
          <code>conversation-context.pdf</code> 与 <code>client-tools.pdf</code>，
          当前轮次保留文本；前缀逐字节稳定，跨轮不重复压缩。
        </p>
        <a href="./reference/architecture">了解会话模型 →</a>
      </article>

      <article class="feature-card">
        <ThemedSvg
          name="feature-admin-console"
          alt="极简管理控制台：上游健康与队列、token 用量、含 PDF 与工具条目的会话历史、脱敏出口地址"
        />
        <h3>不只是 API，还有完整控制台</h3>
        <p>
          上游健康、队列与 RPS、身份池、订阅续期、会话历史、请求日志、用量统计、
          模型配置与连接测试都在同一个后台完成。
        </p>
        <a href="./guide/admin-console">浏览控制台功能 →</a>
      </article>
    </section>

    <section class="quick-panel">
      <div>
        <span class="eyebrow">30 秒运行</span>
        <h2>用 Docker Compose 启动</h2>
        <p>推荐使用预构建的最小镜像；数据保存在 named volume 中。</p>
      </div>
      <pre><code>services:
  duckai-cpa:
    image: ghcr.io/landminehq/duckai-cpa:latest
    ports: ["8787:8787"]
    volumes:
      - duckai-cpa-data:/data
volumes:
  duckai-cpa-data:</code></pre>
      <a class="cta" href="./guide/installation">查看完整安装指南 →</a>
    </section>
  </div>
</template>

<style scoped>
.hero-figure {
  margin: 8px 0 16px;
}

.stats-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin: 24px 0 40px;
  padding: 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-soft);
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 10px;
  border-left: 2px solid var(--vp-c-brand-1);
}

.stat strong {
  font-size: 1.1rem;
  color: var(--vp-c-text-1);
}

.stat span {
  color: var(--vp-c-text-2);
  font-size: 0.86rem;
}

.feature-gallery {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  margin: 32px 0 40px;
}

.feature-card {
  padding: 18px 18px 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-soft);
  transition: border-color 0.2s ease, transform 0.2s ease;
}

.feature-card:hover {
  border-color: var(--vp-c-brand-soft);
  transform: translateY(-2px);
}

.feature-card :deep(.themed-svg-figure) {
  margin: 0 0 14px;
}

.feature-card h3 {
  margin: 0 0 8px;
  padding: 0;
  border: 0;
  font-size: 1.02rem;
}

.feature-card p {
  margin: 0 0 14px;
  color: var(--vp-c-text-2);
  font-size: 0.92rem;
}

.feature-card a,
.quick-panel a {
  color: var(--vp-c-brand-1);
  font-weight: 600;
  text-decoration: none;
}

.quick-panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(320px, 0.9fr);
  gap: 24px;
  align-items: center;
  margin: 44px 0;
  padding: 28px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 20px;
  background: linear-gradient(135deg, var(--vp-c-bg-soft), var(--vp-c-bg));
}

.quick-panel h2 {
  margin: 6px 0 8px;
  font-size: 1.5rem;
}

.quick-panel p {
  color: var(--vp-c-text-2);
}

.quick-panel pre {
  margin: 0;
  padding: 16px;
  overflow: auto;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-code-block-bg);
  color: var(--vp-code-block-color);
  font-size: 0.82rem;
}

.quick-panel .cta {
  grid-column: 1 / -1;
}

.eyebrow {
  color: var(--vp-c-brand-1);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

@media (max-width: 900px) {
  .feature-gallery {
    gap: 16px;
  }

  .feature-card {
    padding: 14px 14px 16px;
  }
}

@media (max-width: 860px) {
  .stats-strip,
  .feature-gallery,
  .quick-panel {
    grid-template-columns: 1fr;
  }

  .quick-panel .cta {
    grid-column: auto;
  }
}
</style>
