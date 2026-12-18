# Paper Mail bridge for a Linux server that can reach the printer over
# Bluetooth (or USB). Ubuntu's own Python is used because it is built with
# Bluetooth socket support; the official python images are not.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip bluez ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt
COPY bridge.py .
ENV PAPER_MAIL_BRIDGE_DIR=/data PAPER_MAIL_IN_DOCKER=1 PYTHONUNBUFFERED=1
VOLUME /data
ENTRYPOINT ["python3", "/app/bridge.py"]
CMD ["run"]
