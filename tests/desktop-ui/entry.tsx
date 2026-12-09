// Only the surrounding router is a fixture. The connection and screen are the
// actual product components; their noVNC traffic reaches a real remote Chromium.
import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { DirectBrowserDesktopConnection } from "../../src/components/direct-browser-desktop-connection";

const router = { bfcacheId: "desktop-fixture", refresh() {}, back() {}, forward() {}, push() {}, replace() {}, prefetch() {}, hmrRefresh() {} };
createRoot(document.getElementById("root")!).render(
  <AppRouterContext.Provider value={router}>
    <DirectBrowserDesktopConnection directConnected />
  </AppRouterContext.Provider>,
);
