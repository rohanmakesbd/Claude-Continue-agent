FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY shared ./shared
COPY public ./public
COPY migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
