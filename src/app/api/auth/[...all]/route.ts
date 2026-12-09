import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "@/server/auth";
import { loginConfigured } from "@/server/config";

export const runtime = "nodejs";

function unavailable() { return Response.json({ message: "Вход временно недоступен" }, { status: 503 }); }

export async function GET(request: Request) {
  if (!loginConfigured()) return unavailable();
  return toNextJsHandler(getAuth()).GET(request);
}
export async function POST(request: Request) {
  if (!loginConfigured()) return unavailable();
  return toNextJsHandler(getAuth()).POST(request);
}
