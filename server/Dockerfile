# The relay plus the web pages it serves. Build from the repo root:
#   docker build -f server/Dockerfile -t thermal-print-relay .
FROM node:22-alpine
WORKDIR /app/server
COPY server/package.json ./
RUN npm install --omit=dev
COPY server/server.js server/people.js ./
COPY web /app/web
ENV PORT=8377 PEOPLE_FILE=/data/people.json QUEUE_FILE=/data/queue.json
VOLUME /data
EXPOSE 8377
CMD ["node", "server.js"]
