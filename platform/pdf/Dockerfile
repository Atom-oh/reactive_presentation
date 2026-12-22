# Renders published decks to PDF with Chromium. Built by CDK (lib/deck-pdf.ts) with this folder as the context.
# The base is pinned by digest; system packages are whatever that Amazon Linux release offers at build time.
FROM public.ecr.aws/lambda/nodejs:22-arm64@sha256:5fcf63a5195091d4063cc29705432d803e6674484c802407072a4aab2fb8f955
# Libraries chrome-headless-shell links to, and fonts for decks that name none or cannot reach their web font.
RUN dnf install -y --setopt=install_weak_deps=0 --nodocs \
      alsa-lib at-spi2-core atk dbus-libs expat glib2 libX11 libXcomposite libXdamage libXext libXfixes libXrandr \
      libdrm libxcb libxkbcommon mesa-libgbm nspr nss systemd-libs \
      fontconfig google-noto-sans-cjk-kr-fonts google-noto-emoji-color-fonts dejavu-sans-mono-fonts \
    && dnf clean all && fc-cache -f
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npx playwright-core install --only-shell chromium && chmod -R a+rX /opt/browsers
COPY render.mjs handler.mjs ./
# Lambda runs as an unprivileged user, and COPY keeps the modes of the machine that built the image.
RUN chmod a+r render.mjs handler.mjs package.json
CMD ["handler.handler"]
