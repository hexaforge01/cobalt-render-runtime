# Official Cobalt image: /app is the workdir, and its normal command is
# ["node", "src/cobalt"]. The wrapper prepares runtime-only secrets first.
FROM ghcr.io/imputnet/cobalt:11
COPY --chown=node:node start.mjs /app/eclipse-render-start.mjs
CMD ["node", "/app/eclipse-render-start.mjs"]
