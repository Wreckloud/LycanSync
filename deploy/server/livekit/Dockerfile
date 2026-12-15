FROM public.ecr.aws/docker/library/alpine:3.24.3@sha256:c6b073f8e9e58d881f6ffba6ebf3b9ebd60b9e7d6e8337018c0e68bb5c356873
COPY livekit-server /livekit-server
COPY LICENSE provenance.json /usr/share/livekit/
RUN echo '765d76a3a103503a03bc288c127754e528b97f61121830faf1a0f82323c71e78  /livekit-server' | sha256sum -c - && chmod 755 /livekit-server
ENTRYPOINT ["/livekit-server"]
