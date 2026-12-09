FROM shturman-browser-desktop:0.1.0
USER root
RUN mkdir -p /app/node_modules && cp -a /app/browser-worker/node_modules/ws /app/node_modules/ws
COPY scripts/app-gateway.mjs /app/scripts/app-gateway.mjs
COPY browser-worker/test-fixtures/desktop-native-proof.mjs /app/browser-worker/test-fixtures/desktop-native-proof.mjs
COPY .next/desktop-ui-bundle/ /app/react-proof/
COPY tests/desktop-ui/client.mjs /app/browser-worker/react-client.mjs
ENV DESKTOP_REACT_UI=true
USER 10001:10001
CMD ["node","test-fixtures/desktop-native-proof.mjs"]
