FROM agentmesh-office-preview:1.3.21
RUN apt-get update -o Acquire::Retries=2 \
    && apt-get install -y --no-install-recommends libreoffice-calc \
    && rm -rf /var/lib/apt/lists/*
