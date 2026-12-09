FROM public.ecr.aws/docker/library/alpine:3.24.3@sha256:c6b073f8e9e58d881f6ffba6ebf3b9ebd60b9e7d6e8337018c0e68bb5c356873
COPY livekit-server /livekit-server
COPY LICENSE provenance.json /usr/share/livekit/
RUN echo 'e4b8ec20d8163fe345c199d2c7fb8e4e025a1a8266156607affc8701f02f8566  /livekit-server' | sha256sum -c - && chmod 755 /livekit-server
ENTRYPOINT ["/livekit-server"]
