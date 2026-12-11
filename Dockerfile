FROM node:24-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY tsconfig.json ./
COPY src ./src
COPY prompts ./prompts
COPY public ./public
RUN npm install --no-save typescript @types/node && npx tsc && npm prune --omit=dev

ENV MEMORY_HOST=0.0.0.0
ENV MEMORY_PORT=2433
ENV MEMORY_DATA_DIR=/data
ENV MEMORY_STATE_DIR=/state

VOLUME ["/data", "/state"]
EXPOSE 2433

CMD ["node", "dist/cli.js", "serve"]
