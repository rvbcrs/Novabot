# ── Stage 1: Build (TypeScript compilatie) ────────────────────────────────────
FROM node:20-slim AS build

# Build tools for native modules (bcrypt, better-sqlite3)
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# onnxruntime-node's install script fetches the CUDA binaries from NuGet on
# linux/x64. The terrain model runs on the CPU build bundled in the package, so
# that download is never used; skipping it keeps the amd64 image lean and the
# build free of a network step that can time out.
ENV ONNXRUNTIME_NODE_INSTALL=skip

# Install server dependencies first (cache layer)
COPY server/package.json server/package-lock.json* server/
RUN cd server && npm ci

# Install dashboard dependencies
COPY dashboard/package.json dashboard/package-lock.json* dashboard/
RUN cd dashboard && npm ci

# Copy source and build server
COPY server/src server/src
COPY server/tsconfig.json server/
RUN cd server && npm run build

# Copy source and build dashboard
COPY dashboard/src dashboard/src
COPY dashboard/tsconfig.json dashboard/tsconfig.app.json dashboard/tsconfig.node.json dashboard/
COPY dashboard/vite.config.ts dashboard/
COPY dashboard/index.html dashboard/
COPY dashboard/public dashboard/public
RUN cd dashboard && npm run build


# ── Stage 2: Production dependencies (lean) ──────────────────────────────────
FROM node:20-slim AS deps

# Same as the build stage: no CUDA download for onnxruntime-node (CPU only).
ENV ONNXRUNTIME_NODE_INSTALL=skip

# Logs en de ldconfig-cache verschillen per run; alles verder is identiek.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/* /var/log/* /var/cache/ldconfig/aux-cache

WORKDIR /app

COPY server/package.json server/package-lock.json* server/

# Install production deps only (no typescript, tsx, @types, etc.)
# Reproduceerbaar: de laag die iedere gebruiker bij elke release binnenhaalt.
# Twee installs uit dezelfde lockfile verschilden in precies zeven bestanden
# (testfixtures van help-me, een node-gyp-Makefile van node-pty) plus npm's
# eigen cache en logs. Opruimen moet in DEZE RUN: een latere rm verandert de
# digest van een eerdere laag niet. Samen met rewrite-timestamp in release.sh
# is de laag byte-identiek, ook als npm ci opnieuw draait. Bewezen 15-09-2026:
# twee builds vanaf nul, dezelfde digest.
RUN cd server && npm ci --omit=dev && \
    rm -rf node_modules/help-me/fixture /root/.npm && \
    find node_modules -path '*/build/*' \( -name Makefile -o -name '*.mk' -o -name config.gypi \) -delete

# Remove packages not needed in Docker:
# - @stoprocent/noble + usb + @serialport = BLE (no adapter in Docker)
# - ssh2 + cpu-features = SSH to mower (dev-only feature)
# All imports are dynamic — server runs fine without them.
RUN cd server && \
    rm -rf node_modules/@stoprocent \
           node_modules/noble \
           node_modules/usb \
           node_modules/@serialport \
           node_modules/serialport \
           node_modules/ssh2 \
           node_modules/cpu-features \
           node_modules/@noble

# Strip better-sqlite3: remove build artifacts not needed at runtime
# The .node binary in build/Release is needed; deps/ and src/ are not.
RUN cd server/node_modules/better-sqlite3 && \
    rm -rf deps src build/deps build/test_extension* build/*.mk build/Makefile \
           build/config.gypi build/gyp-mac-tool build/binding.Makefile 2>/dev/null; true


# ── Stage 3: Runtime ──────────────────────────────────────────────────────────
FROM node:20-slim

# `zip` EN `unzip`: de server shellt naar beide (ZIP maken in mapConverter/
# mapSync, uitpakken van maaier-uploads in map.ts/mapConverter/mapSync). unzip
# ontbrak sinds de eerste beta, waardoor ELKE kaart-upload van de maaier in
# Docker stil faalde ("unzip: not found") — de outlines vulden de DB toch, dus
# niemand merkte het. Bewaakt door dockerEntrypoint.test.ts.
RUN apt-get update && apt-get install -y --no-install-recommends dnsmasq nginx openssl tzdata zip unzip sqlite3 sshpass openssh-client bash ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# LAAG-VOLGORDE = PULL-GROOTTE (les 2026-07-22): alles ná een gewijzigde laag
# krijgt een nieuwe digest en wordt bij elke update opnieuw geüpload én door
# elke gebruiker opnieuw gedownload. De 353MB node_modules-laag stond ná de
# code en kwam daardoor bij ELKE release opnieuw binnen. Daarom: groot en
# stabiel EERST, de per-release veranderende dist-lagen als LAATSTE.

# Stabiel: production dependencies (verandert alleen met de lockfile)
COPY --from=deps /app/server/node_modules server/node_modules
COPY --from=deps /app/server/package.json server/

# Stabiel: factory device database (SN → MAC lookup for BLE provisioning)
COPY server/cloud_devices_anonymous.json server/cloud_devices_anonymous.json

# Stabiel: entrypoint + datadirs
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh
RUN mkdir -p /data/storage /data/firmware

# Semi-stabiel: statische assets
COPY server/public server/public

# Stabiel: yolov8n (patrouillefoto's, GH #165), ~12 MB, geëxporteerd uit de officiële yolov8n.pt
COPY server/models server/models

# Verandert per release: release notes voor de dashboard-popup
COPY server/release-notes.json server/

# Verandert per release: gecompileerde dashboard + server — LAATSTE
COPY --from=build /app/dashboard/dist dashboard/dist
COPY --from=build /app/server/dist server/dist

# Ports: DNS, HTTP, HTTPS (app), MQTT, API+Dashboard
EXPOSE 53/udp 53/tcp 80 443 1883 3000

ENTRYPOINT ["/app/docker-entrypoint.sh"]
