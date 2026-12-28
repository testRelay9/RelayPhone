FROM node:22-bookworm-slim
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json .
RUN npm install && npx playwright install --with-deps chromium
COPY server.js .
USER node
CMD ["node", "server.js"]
