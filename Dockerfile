# r3-whitelabel-server: one Node process, no npm dependencies.
FROM node:20-alpine

LABEL org.opencontainers.image.title="r3-whitelabel-server" \
      org.opencontainers.image.description="Self-hosted receiver for projects delivered from R3" \
      org.opencontainers.image.source="https://github.com/r3js-official/r3-whitelabel-server" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY package.json LICENSE README.md CHANGELOG.md ./
COPY src ./src

# `r3-whitelabel <command>` on the PATH; /data owned by the unprivileged user the server runs as.
RUN printf '#!/bin/sh\nexec node /app/src/cli.js "$@"\n' > /usr/local/bin/r3-whitelabel \
 && chmod 755 /usr/local/bin/r3-whitelabel \
 && mkdir -p /data \
 && chown 10001:10001 /data

USER 10001:10001
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/_r3/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["r3-whitelabel"]
CMD ["serve"]
