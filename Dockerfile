FROM --platform=$BUILDPLATFORM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-alpine
ARG SUPERGATEWAY_VERSION=4.1.0
RUN npm install -g --omit=dev supergateway@${SUPERGATEWAY_VERSION} \
    && npm cache clean --force \
    && mkdir /data && chown node:node /data && chmod 700 /data
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

ENV ROHLIK_CACHE_DIR=/data
USER node
EXPOSE 8000

# supergateway serves the stdio server as streamable HTTP
CMD ["supergateway", \
     "--stdio", "node /app/dist/index.js", \
     "--outputTransport", "streamableHttp", \
     "--port", "8000", \
     "--streamableHttpPath", "/mcp", \
     "--healthEndpoint", "/healthz"]
