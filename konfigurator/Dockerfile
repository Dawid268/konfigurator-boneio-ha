# The official ESPHome image already contains the toolchain needed to validate and compile firmware.
ARG BUILD_FROM=ghcr.io/esphome/esphome:2026.11.2
FROM ${BUILD_FROM}

RUN pip3 install --no-cache-dir "aiohttp>=3.9" "pyyaml>=6"

WORKDIR /opt/konfigurator
COPY app ./app

ENV PYTHONUNBUFFERED=1 PLATFORMIO_CORE_DIR=/data/platformio KS_DATA_DIR=/data
ENTRYPOINT []
CMD ["python3", "-m", "app.server"]
