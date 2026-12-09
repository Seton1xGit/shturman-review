import { betterAuth } from "better-auth";
import { genericOAuth, yandex } from "better-auth/plugins/generic-oauth";
import { authConfiguration } from "../config";
import { getPool } from "../db";

function createAuth() {
  const config = authConfiguration();
  return betterAuth({
    appName: "Рекламный штурман",
    database: getPool(),
    baseURL: config.APP_URL,
    secret: config.AUTH_SECRET,
    trustedOrigins: [config.APP_URL],
    emailAndPassword: { enabled: false },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    account: { encryptOAuthTokens: true },
    plugins: [genericOAuth({ config: [yandex({
      clientId: config.YANDEX_LOGIN_CLIENT_ID,
      clientSecret: config.YANDEX_LOGIN_CLIENT_SECRET,
      scopes: ["login:info", "login:email"],
    })] })],
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
export function getAuth() { return instance ??= createAuth(); }
