# ---- build ----
# 构建产物（dist/web）与架构无关，固定在构建机的原生架构上跑，
# 多架构发布时只有 runtime 阶段的生产依赖安装需要走 QEMU。
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
RUN npm i -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN pnpm build

# ---- runtime ----
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=192"
# 代码默认 HOST=127.0.0.1、DATABASE_PATH=./data/radar.db，那是给源码运行用的；
# 容器里要监听所有网卡才能被 -p 映射到，库也要落在 VOLUME /data 里，否则删容器就丢数据。
# compose 里同名变量照常覆盖这里。
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/data/radar.db
# curl + ca-certificates：部分源的 Cloudflare 对 Node undici TLS 指纹返回 403，
# RSS/直连采集通过 curl 拿 200，可显著减少对 FlareSolverr 的依赖。
RUN apk add --no-cache curl ca-certificates
COPY package.json pnpm-lock.yaml ./
RUN npm i -g pnpm@10 \
    && pnpm install --frozen-lockfile --prod \
    && npm uninstall -g pnpm \
    && rm -rf /root/.local/share/pnpm /root/.npm /tmp/*
COPY --from=build /app/dist ./dist
COPY src/server ./src/server
# 前端与后端共用的分类口径（src/shared）必须在运行时可见，否则 node 直接 ERR_MODULE_NOT_FOUND
COPY src/shared ./src/shared
COPY tsconfig.json ./
RUN mkdir -p /data
EXPOSE 8788
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8788/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--no-warnings", "src/server/index.ts"]
