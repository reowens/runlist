FROM ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git openssh-client build-essential pkg-config python3 \
    libwebkit2gtk-4.1-dev libssl-dev libxdo-dev \
    libayatana-appindicator3-dev librsvg2-dev patchelf file libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Use the same checksum-pinned Node runtime as the Linux desktop payload.
COPY runtime-lock.json /opt/runlist/runtime-lock.json
RUN python3 -c 'import json; p=json.load(open("/opt/runlist/runtime-lock.json")); n=p["platforms"]["linux"]["x64"]; print(p["version"],n["file"],n["sha256"])' > /tmp/node-pin \
    && read node_version node_file node_sha < /tmp/node-pin \
    && curl -fsSL "https://nodejs.org/dist/$node_version/$node_file" -o /tmp/node.tar.gz \
    && printf '%s  /tmp/node.tar.gz\n' "$node_sha" | sha256sum -c - \
    && mkdir /opt/node && tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1 \
    && rm /tmp/node.tar.gz /tmp/node-pin
ENV PATH=/opt/node/bin:/opt/cargo/bin:$PATH \
    RUSTUP_HOME=/opt/rustup RUSTUP_TOOLCHAIN=1.100.1
RUN curl -fsSL https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-unknown-linux-gnu/rustup-init -o /tmp/rustup-init \
    && echo 'b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55  /tmp/rustup-init' | sha256sum -c - \
    && chmod +x /tmp/rustup-init \
    && CARGO_HOME=/opt/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.100.1 \
    && rm /tmp/rustup-init \
    && chmod -R a+rX /opt/cargo /opt/rustup

COPY validate.sh /opt/runlist/validate.sh
ARG BUILD_UID=1000
ARG BUILD_GID=1000
RUN groupadd --gid "$BUILD_GID" runlist \
    && useradd --uid "$BUILD_UID" --gid "$BUILD_GID" --home-dir /tmp/runlist-home --no-create-home runlist
ENV HOME=/tmp/runlist-home CARGO_HOME=/cache/cargo \
    XDG_CACHE_HOME=/cache/xdg npm_config_cache=/cache/npm \
    CARGO_BUILD_JOBS=2 APPIMAGE_EXTRACT_AND_RUN=1
WORKDIR /tmp
# The runner overrides this with the calling user's numeric UID/GID.
USER runlist
ENTRYPOINT ["bash", "/opt/runlist/validate.sh"]
