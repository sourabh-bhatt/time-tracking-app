# Dashboard image for the Ubuntu/Docker host.
#
# Only the Next.js web app is packaged here. The Electron tracker still ships
# to employees as a desktop build, and LiteLLM runs from its upstream image in
# docker-compose.prod.yml.
#
# Build from the repository root:
#   docker build -t tracker-app:latest .
# The final image runs `node server.js` from the Next standalone output and
# reads every setting from environment variables at runtime.

# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build itself never calls S3 or Google: every data page is
# `export const dynamic = "force-dynamic"`, so no secrets are needed here.
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
RUN groupadd --system --gid 1001 nodejs \
    && useradd --system --uid 1001 --gid nodejs nextjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
USER nextjs
EXPOSE 3000
# Charts/report downloads are generated on demand; keep the default config.
CMD ["node", "server.js"]
