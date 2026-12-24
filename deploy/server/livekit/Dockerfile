FROM public.ecr.aws/docker/library/alpine:3.24.3@sha256:c6b073f8e9e58d881f6ffba6ebf3b9ebd60b9e7d6e8337018c0e68bb5c356873
COPY livekit-server /livekit-server
COPY LICENSE provenance.json /usr/share/livekit/
RUN echo '6beaebb003bd580c00a01a2315efce4632c843ff5a0b0f2d6e841290ebbaf82f  /livekit-server' | sha256sum -c - && chmod 755 /livekit-server
ENTRYPOINT ["/livekit-server"]
