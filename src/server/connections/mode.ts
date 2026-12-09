export function directConnectionMode(): "api" | "legacy" {
  return process.env.DIRECT_CONNECTION_MODE === "legacy" ? "legacy" : "api";
}
