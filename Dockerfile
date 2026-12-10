FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data

RUN apt-get update \
    && apt-get install -y --no-install-recommends docker.io tar \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY auth.js btrfs-store.js modrinth.js server.js validation.js ./
COPY public/ ./public/
COPY installer/ ./installer/

EXPOSE 3000

CMD ["npm", "start"]
