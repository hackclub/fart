# syntax=docker/dockerfile:1

FROM docker.io/library/node:24-bookworm-slim AS base

# OpenCascade is built from occt/ (the pinned release plus our patches) and linked statically into step2glb,
# so the runtime image carries no OpenCascade, image or font libraries. This stage only reruns when occt/ or
# vendor/step2glb changes.
FROM base AS occt
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y g++ make cmake curl ca-certificates patch && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives
WORKDIR /app
COPY occt/source.env occt/fetch.sh occt/build.sh occt/
COPY occt/patches occt/patches
RUN occt/fetch.sh && occt/build.sh native && rm -rf occt/work/occt occt/work/native/build occt/.cache
COPY vendor/step2glb vendor/step2glb
COPY vendor/step2mesh vendor/step2mesh
COPY occt/wasm occt/wasm
RUN sh vendor/step2glb/build.sh /usr/local/bin/step2glb && sh vendor/step2mesh/build.sh /usr/local/bin/step2mesh

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY patches patches
RUN npm ci
COPY . .
RUN npm run build

# The KiCad worker (deployed separately with `--target kicad`) runs kicad-cli for the design and electrical
# rules checks. KiCad's image has no libraries; the worker never needs them.
FROM docker.io/kicad/kicad:10.0.9 AS kicad
USER root
RUN apt-get update -qq && \
    apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives
COPY --from=base /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY server/kicad.ts server/http.ts server/cache.ts server/
USER kicad
EXPOSE 3000
CMD ["node", "server/kicad.ts"]

FROM base
# Chromium renders models and drawings for AI agents (/mcp) with FART's own viewers, in software (SwiftShader).
RUN apt-get update -qq && \
    apt-get upgrade -y --no-install-recommends && \
    apt-get install --no-install-recommends -y chromium fonts-dejavu-core && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives
# The server only needs node; the bundled package managers are dead weight with their own CVEs.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production PORT=3000 STEP2MESH_PATH=/usr/local/bin/step2mesh
WORKDIR /app
COPY --from=occt /usr/local/bin/step2glb /usr/local/bin/step2mesh /usr/local/bin/
COPY --from=build /app/package.json ./
COPY --from=build /app/server server
COPY --from=build /app/src/repo.ts /app/src/modelStore.ts src/
COPY --from=build /app/dist dist
COPY --from=build /app/reader reader
USER node
EXPOSE 3000
CMD ["node", "server/index.ts"]
