FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node service.mjs engine.mjs ./
ARG RELEASE_ID=stable
ENV RELEASE_IN_CONTAINER=1 RELEASE_ID=${RELEASE_ID}
LABEL dev.release-recovery-lab.release=${RELEASE_ID}
USER node
EXPOSE 3000
CMD ["node", "service.mjs"]
