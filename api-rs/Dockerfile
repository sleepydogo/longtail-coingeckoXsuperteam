# syntax=docker/dockerfile:1
FROM rust:1-slim-trixie AS build
WORKDIR /src
# Cache dependencies: build a stub crate first.
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src/bin && touch src/lib.rs \
 && for b in api record anchor backfill oracle memes; do echo 'fn main() {}' > src/bin/$b.rs; done \
 && cargo build --release --locked && rm -rf src
COPY src ./src
RUN touch src/lib.rs src/bin/*.rs && cargo build --release --locked --bins

FROM debian:trixie-slim
# python3: /community reads the Stocktwits stream with the same urllib request the former Node API used
# (Stocktwits answers 403 to other HTTP clients).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/api /src/target/release/record /src/target/release/anchor /src/target/release/backfill /src/target/release/oracle /src/target/release/memes /usr/local/bin/
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
EXPOSE 8787
CMD ["api"]
