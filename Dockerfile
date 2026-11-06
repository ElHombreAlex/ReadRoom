FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY vendor ./vendor
COPY worker ./worker
COPY scripts ./scripts
COPY .openai/hosting.json ./.openai/hosting.json
RUN mkdir -p dist && chown node:node dist
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
USER node
EXPOSE 3000
CMD ["node", "scripts/server.mjs"]
