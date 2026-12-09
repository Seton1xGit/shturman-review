import { z } from "zod";
import { browserInteractionSchema } from "./browser-interaction";

const entry = z.object({ id: z.uuid(), status: z.enum(["pending", "connected", "revoked", "expired"]), expiresAt: z.iso.datetime() }).strict();
export const browserConnectionState = z.object({ configured: z.boolean(), verificationAvailable: z.boolean(), current: entry.nullable(), history: z.array(entry).max(20) }).strict();
export const browserConnectionStatus = z.union([
  z.object({ attemptId: z.uuid(), state: z.literal("pending"), manualInputAvailable: z.boolean(), verificationAvailable: z.boolean(), identityVerificationAvailable: z.boolean().optional() }).strict(),
  z.object({ attemptId: z.uuid(), state: z.literal("connected"), verified: z.literal(true), manualInputAvailable: z.literal(false), verificationAvailable: z.literal(true), expiresAt: z.iso.datetime() }).strict(),
]);
export const browserConnectionFrame = z.object({ attemptId: z.uuid(), frameId: z.uuid(), mimeType: z.literal("image/png"),
  data: z.string().max(1398104).regex(/^[A-Za-z0-9+/]+={0,2}$/), width: z.number().int().min(1).max(2048), height: z.number().int().min(1).max(2048),
  expiresAt: z.number().int().positive(), manualInputAvailable: z.boolean(), verificationAvailable: z.boolean(), interaction: browserInteractionSchema.optional() }).strict();
export const browserConnectionCancelled = z.object({ attemptId: z.uuid(), localRevoked: z.literal(true), browserClosed: z.boolean(), verificationAvailable: z.boolean() }).strict();
export type BrowserConnectionFrame = z.infer<typeof browserConnectionFrame>;
export type BrowserConnectionStatus = z.infer<typeof browserConnectionStatus>;
