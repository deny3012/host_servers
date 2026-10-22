FROM eclipse-temurin:21-jre-jammy

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/*

COPY start-fabric-installer.sh /usr/local/bin/start-fabric-installer
RUN chmod 0755 /usr/local/bin/start-fabric-installer

ENTRYPOINT ["/usr/local/bin/start-fabric-installer"]
