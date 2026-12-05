FROM oven/bun:1.4.4
WORKDIR /app
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile --production \
    && mkdir -p /app/data && chown bun:bun /app/data
COPY --chown=bun:bun src ./src
ENV LISTEN_ADDRESS=0.0.0.0 PORT=3000 CONFIG_PATH=/app/config.json DATABASE_PATH=/app/data/dotcordia.sqlite
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=4s --start-period=40s \
  CMD ["bun", "-e", "const r=await fetch(`http://127.0.0.1:${process.env.PORT}/healthz`,{signal:AbortSignal.timeout(3000)});process.exit(r.ok?0:1)"]
CMD ["bun", "src/main.ts"]
