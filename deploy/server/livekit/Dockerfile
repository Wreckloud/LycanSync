FROM public.ecr.aws/docker/library/alpine:3.24.3@sha256:c6b073f8e9e58d881f6ffba6ebf3b9ebd60b9e7d6e8337018c0e68bb5c356873
COPY livekit-server /livekit-server
COPY LICENSE provenance.json /usr/share/livekit/
RUN echo 'e1033600f2ee941e2bfab2eb57b253461883425dd00971b65600467170827c48  /livekit-server' | sha256sum -c - && chmod 755 /livekit-server
ENTRYPOINT ["/livekit-server"]
