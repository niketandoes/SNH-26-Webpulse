FROM node:24-alpine AS base
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/gateway/package.json apps/gateway/
COPY apps/chaos-proxy/package.json apps/chaos-proxy/
COPY apps/client/package.json apps/client/
COPY apps/console/package.json apps/console/
COPY benchmarks/package.json benchmarks/

RUN npm ci

COPY packages ./packages
COPY apps ./apps
COPY benchmarks ./benchmarks

# 1. Adaptive Gateway (:6000) backed by Node 24 built-in node:sqlite
FROM base AS gateway
ENV HOST=0.0.0.0
EXPOSE 6000
CMD ["npm", "run", "start", "--workspace=@webpulse/gateway"]

# 2. Deterministic Multi-Pipe Network Chaos Proxy (:5000-:5003)
FROM base AS chaos-proxy
ENV HOST=0.0.0.0
ENV GATEWAY_HOST=gateway
EXPOSE 5000 5001 5002 5003
CMD ["npm", "run", "start", "--workspace=@webpulse/chaos-proxy"]

# 3. Isolated Client Origin Build (parameterized per tier)
FROM base AS client-build
ARG VITE_CLIENT_TIER=predictive
ARG VITE_PROXY_URL=http://localhost:5003
ARG VITE_GATEWAY_URL=http://localhost:6000
ARG VITE_CHAOS_CONTROL_URL=http://localhost:5000
ENV VITE_CLIENT_TIER=$VITE_CLIENT_TIER
ENV VITE_PROXY_URL=$VITE_PROXY_URL
ENV VITE_GATEWAY_URL=$VITE_GATEWAY_URL
ENV VITE_CHAOS_CONTROL_URL=$VITE_CHAOS_CONTROL_URL
RUN npm run build --workspace=@webpulse/client

FROM node:24-alpine AS client
WORKDIR /app
COPY --from=client-build /app/node_modules ./node_modules
COPY --from=client-build /app/apps/client/package.json ./apps/client/
COPY --from=client-build /app/apps/client/dist ./apps/client/dist
ARG CLIENT_PORT=4003
ENV CLIENT_PORT=$CLIENT_PORT
EXPOSE 4001 4002 4003
CMD ["sh", "-c", "npx --prefix apps/client vite preview --host 0.0.0.0 --port ${CLIENT_PORT} --strictPort"]

# 4. Observability & Split-Screen Race Console (:4000)
FROM base AS console-build
RUN npm run build --workspace=@webpulse/console

FROM node:24-alpine AS console
WORKDIR /app
COPY --from=console-build /app/node_modules ./node_modules
COPY --from=console-build /app/apps/console/package.json ./apps/console/
COPY --from=console-build /app/apps/console/dist ./apps/console/dist
EXPOSE 4000
CMD ["npx", "--prefix", "apps/console", "vite", "preview", "--host", "0.0.0.0", "--port", "4000", "--strictPort"]
