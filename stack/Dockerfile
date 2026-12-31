# The API's dependencies only. compose.yml mounts the source, so edits on the
# host reload the running API. Keep the version in step with .nvmrc.
FROM node:24.11.0-slim
# Nest's watch mode finds the old process to stop with `ps`, which slim lacks.
RUN apt-get update && apt-get install -y --no-install-recommends procps \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
