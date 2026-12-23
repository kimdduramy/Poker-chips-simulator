# Cloud Run에 올리는 서버. 저장소 루트에서 빌드해요: docker build -f server/Dockerfile .
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY shared ./shared
COPY server ./server
RUN npm run build:server && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server-dist ./server-dist
USER node
CMD ["node", "server-dist/main.js"]
