FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --no-save tsx@4.20.6
COPY tsconfig.json ./
COPY worker/src ./worker/src
COPY config ./config
ENV NODE_ENV=production RECORD_DIR=/data/recordings
CMD ["npx", "tsx", "worker/src/main.ts"]
