# Official Cobalt image: /app is the workdir, and its normal command is
# ["node", "src/cobalt"]. The wrapper prepares runtime-only secrets first.
FROM ghcr.io/imputnet/cobalt:11
USER root
RUN apk add --no-cache python3 py3-pip ffmpeg ca-certificates \
    && python3 -m venv /opt/youtube \
    && /opt/youtube/bin/pip install --no-cache-dir 'yt-dlp[default]==2026.11.23' yt-dlp-ejs==0.8.0
USER node
COPY --chown=node:node start.mjs /app/eclipse-render-start.mjs
COPY --chown=node:node youtube.mjs /app/youtube.mjs
CMD ["node", "/app/eclipse-render-start.mjs"]
