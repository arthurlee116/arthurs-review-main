# Slow-changing foundation for the app image. Published to GHCR as
#   ghcr.io/<repo>:base-runtime-<hash>  (what production runs on)
#   ghcr.io/<repo>:base-build-<hash>    (runtime + compilers for pnpm install)
# where <hash> is derived from this file's contents (see scripts/image-tags.sh),
# so CI only rebuilds it when this file changes. Never edit a published tag.

# sharp's prebuilt libvips can never decode iPhone HEIC: HEVC is patent-encumbered,
# so lovell/sharp-libvips only bundles royalty-free decoders (aom/AV1 → AVIF only).
# This holds for sharp 0.35.5 / sharp-libvips 1.3.4 (libvips 8.18.7, libheif 1.23.5
# without libde265). We therefore build libvips against Alpine edge's libheif, which
# links libde265 + dav1d, and swap it into sharp's vendored directory in the app
# image. The rsvg loader stays enabled: next/og rasterizes its SVG through sharp,
# and without rsvg every OG render fails with "unsupported image format".
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS libvips
WORKDIR /build
ENV VIPS_VERSION=8.19.0
# Checksum-pinned source; ADD lets BuildKit fetch it (and retry) outside the RUN.
ADD --checksum=sha256:a2eb91459bd12bbe25c5a76e186efb410f56291bec4b8939a40f80228c153464 \
    https://github.com/libvips/libvips/releases/download/v8.19.0/vips-8.19.0.tar.xz /build/vips.tar.xz
RUN apk add --no-cache \
      glib libjpeg-turbo libpng libwebp libwebpmux libwebpdemux cgif libexif lcms2 fftw tiff highway expat librsvg \
      build-base meson ninja pkgconf \
      glib-dev libjpeg-turbo-dev libpng-dev libwebp-dev cgif-dev libexif-dev \
      lcms2-dev fftw-dev tiff-dev highway-dev expat-dev librsvg-dev \
  && apk add --no-cache \
      --repository=https://dl-cdn.alpinelinux.org/alpine/edge/community \
      libheif libheif-dev \
  && tar xJf /build/vips.tar.xz -C /build \
  && meson setup /build/out "/build/vips-${VIPS_VERSION}" \
      --prefix /usr --buildtype release \
      -Ddeprecated=false -Dexamples=false -Dcplusplus=true -Ddocs=false \
      -Dmodules=disabled -Dintrospection=disabled -Dvapi=false \
      -Dcfitsio=disabled -Dcgif=enabled -Dexif=enabled -Dfftw=enabled \
      -Dfontconfig=disabled -Darchive=disabled -Dheif=enabled -Dheif-module=disabled \
      -Dimagequant=disabled -Djpeg=enabled -Djpeg-xl=disabled -Djpeg-xl-module=disabled \
      -Dlcms=enabled -Dmagick=disabled -Dmatio=disabled -Dnifti=disabled \
      -Dopenexr=disabled -Dopenjpeg=disabled -Dopenslide=disabled -Dorc=disabled \
      -Dpangocairo=disabled -Dpdfium=disabled -Dpng=enabled -Dpoppler=disabled \
      -Dpoppler-module=disabled -Dquantizr=disabled -Drsvg=enabled -Dspng=disabled \
      -Dtiff=enabled -Dwebp=enabled -Dzlib=enabled \
      -Dnsgif=false -Dppm=false -Danalyze=false -Dradiance=false \
  && meson compile -C /build/out \
  && meson install -C /build/out --strip

# OpenTimestamps CLI in its own venv; only python3 is needed to run it later.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS ots
COPY requirements.txt /tmp/requirements.txt
RUN apk add --no-cache python3 py3-pip make g++ \
  && python3 -m venv /opt/opentimestamps \
  && /opt/opentimestamps/bin/pip install --no-cache-dir -r /tmp/requirements.txt

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
# Keep pnpm outside /root: the app runs as the unprivileged `node` user, and with
# COREPACK_ENABLE_NETWORK=0 a cache it cannot read means pnpm cannot start at all.
ENV COREPACK_HOME=/usr/local/share/corepack
# No compilers here: native modules are built in the `build` target and copied in.
# `pnpm --version` warms pnpm 12's `pnpm-native` binary so `USER node` runs offline.
RUN apk add --no-cache python3 ffmpeg \
      glib libjpeg-turbo libpng libwebp libwebpmux libwebpdemux cgif libexif lcms2 fftw tiff highway expat librsvg \
  && apk add --no-cache \
      --repository=https://dl-cdn.alpinelinux.org/alpine/edge/community \
      libheif \
  && npm install --global corepack@0.37.0 \
  && corepack enable \
  && corepack install --global pnpm@12.30.1 \
  && pnpm --version
COPY --from=ots /opt/opentimestamps /opt/opentimestamps
COPY --from=libvips /usr/lib/libvips.so.42* /usr/lib/
COPY --from=libvips /usr/lib/libvips-cpp.so.42* /usr/lib/
COPY --from=libvips /usr/bin/vips* /usr/bin/

FROM runtime AS build
RUN apk add --no-cache make g++
