# Remarp phone remote relay: one Node.js process behind the internal ALB.
# Built by CDK. The context is this file and relay.mjs, the bundle of api/src/relay-main.ts that
# lib/relay-image.ts makes during synthesis, so the image changes only when one of the two does.
# The digest is the multi-arch index of 2026-12-21, so a rollback builds the same image. Update it on purpose.
FROM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY relay.mjs ./
# Readable by the node user whatever the umask of the machine that built the bundle.
RUN chmod a+r relay.mjs
USER node
EXPOSE 8080
CMD ["node", "relay.mjs"]
