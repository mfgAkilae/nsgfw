FROM node:24-bookworm-slim AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm fetch --frozen-lockfile
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm build
RUN pnpm --filter @nsgfw/server --prod deploy --legacy /runtime/apps/server

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /runtime/apps/server ./apps/server
COPY --from=build /workspace/apps/web/dist ./apps/web/dist
COPY LICENSE ./
USER node
EXPOSE 8080 8081
ENTRYPOINT ["node", "apps/server/dist/index.js"]
CMD ["--role", "all"]
