# Converts an uploaded PPTX (worker/task.py), one job in one Fargate task. CDK builds it with this folder as the context (.dockerignore).
# The base is pinned by digest; Debian packages are whatever trixie offers at build time, security fixes included.
# Only the fonts named here: `playwright install --with-deps` would add others with licences of their own.
# Debian: Amazon Linux 2023 has no LibreOffice.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && apt-get install -y --no-install-recommends \
      libreoffice-impress libreoffice-calc poppler-utils fontconfig ca-certificates \
      python3 python3-venv python3-boto3 python3-defusedxml python3-numpy python3-pil python3-seccomp \
      libasound2t64 libatk1.0-0t64 libatspi2.0-0t64 libdbus-1-3 libdrm2 libexpat1 libgbm1 libglib2.0-0t64 libnspr4 libnss3 \
      libudev1 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
      fonts-noto-cjk fonts-nanum fonts-crosextra-carlito fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt /opt/
RUN python3 -m venv --system-site-packages /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --require-hashes --only-binary :all: -r /opt/requirements.txt \
    && /opt/venv/bin/playwright install --only-shell chromium && chmod -R a+rX /opt
COPY fonts.conf /etc/fonts/local.conf
WORKDIR /var/task
COPY converter converter
COPY worker worker
# It runs as an unprivileged user, and COPY keeps the modes of the machine that built the image.
RUN chmod -R a+rX . /etc/fonts/local.conf && fc-cache -f
# The process that holds the credentials runs from a copy that its user may execute but not read. The kernel then keeps
# every other process of that user out of its memory and environment (worker/jail.py, check).
RUN cp --remove-destination "$(readlink -f /opt/venv/bin/python)" /opt/venv/bin/python-parent && chmod 0111 /opt/venv/bin/python-parent
# The only writable folder (lib/pptx-import.ts). As a volume of the image it keeps the mode that lets this user write.
VOLUME /tmp
USER 10001:10001
ENTRYPOINT ["/opt/venv/bin/python-parent", "-m", "worker.task"]
