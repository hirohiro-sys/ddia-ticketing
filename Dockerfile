FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# npmを挟むと、停止の合図（SIGTERM）がNode.jsに届かず、後片付けをせずに終わる
CMD ["node", "src/server.ts"]
