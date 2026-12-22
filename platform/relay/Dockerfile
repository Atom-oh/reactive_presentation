# Remarp phone remote relay: one Node.js process behind the internal ALB.
# Built by CDK (ContainerImage.fromAsset) with platform/ as the context; see platform/.dockerignore.
# The digest is the multi-arch index of 2026-12-21, so a rollback builds the same image. Update it on purpose.
FROM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY api/src api/src
# The page imports its HTML and script as text (?raw), as in the RemotePage Lambda bundle.
RUN npx esbuild api/src/relay-main.ts --bundle --platform=node --target=node22 --format=esm \
      --legal-comments=none --outfile=/out/relay.mjs \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

FROM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /out/relay.mjs ./relay.mjs
USER node
EXPOSE 8080
CMD ["node", "relay.mjs"]
