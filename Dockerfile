FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
RUN ln -s /app/bin/muse-notify.js /usr/local/bin/muse-notify && mkdir /data && chown node:node /data
USER node
ENV MUSE_NOTIFY_DATA=/data
VOLUME /data
EXPOSE 4665
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO /dev/null http://127.0.0.1:4665/health || exit 1
ENTRYPOINT ["muse-notify"]
CMD ["serve", "--host", "0.0.0.0"]
