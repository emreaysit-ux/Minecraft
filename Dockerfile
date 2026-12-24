FROM node:22-alpine
WORKDIR /app
COPY package*.json ./package.json
RUN npm install --omit=dev
COPY index*.html ./index.html
COPY server*.js ./server.js
CMD ["node", "server.js"]
