import { z } from "zod";

export const MAX_MESSAGE_LENGTH = 2000;
export const HISTORY_LIMIT = 100;

// Control characters except tab (\x09) and newline (\x0A); also bidi overrides and zero-width joiners
// that are commonly abused to spoof text direction.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0B-\x1F\x7F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Normalises user text: NFC, CRLF → LF, control characters removed, at most 2 consecutive blank lines. */
export function sanitizeText(input: string): string {
  return input
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL, "")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

/** Lower-case slug used as the room id. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

export const displayNameSchema = z
  .string({ error: "Name is required" })
  .transform((s) => sanitizeText(s).replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(1, "Name is required")
      .max(32, "Name must be at most 32 characters")
      .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u, "Name may contain letters, digits, spaces and . _ ' -"),
  );

export const roomNameSchema = z
  .string({ error: "Room name is required" })
  .transform((s) => s.trim().replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(2, "Room name must be at least 2 characters")
      .max(40, "Room name must be at most 40 characters")
      .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]*$/, "Room name may contain letters, digits, spaces, - and _"),
  )
  .refine((s) => slugify(s).length >= 2, "Room name must contain at least 2 letters or digits");

export const roomIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, "Unknown room");

export const messageTextSchema = z
  .string({ error: "Message is required" })
  .max(MAX_MESSAGE_LENGTH * 2, `Message must be at most ${MAX_MESSAGE_LENGTH} characters`)
  .transform(sanitizeText)
  .pipe(
    z
      .string()
      .min(1, "Message is empty")
      .max(MAX_MESSAGE_LENGTH, `Message must be at most ${MAX_MESSAGE_LENGTH} characters`),
  );

export const joinSchema = z.object({ roomId: roomIdSchema }).strict();
export const sendSchema = z.object({ roomId: roomIdSchema, text: messageTextSchema }).strict();
export const typingSchema = z.object({ roomId: roomIdSchema, typing: z.boolean() }).strict();
export const createRoomSchema = z.object({ name: roomNameSchema }).strict();
export const setNameSchema = z.object({ name: displayNameSchema }).strict();

/** First validation message of a failed zod parse. */
export function firstError(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Invalid input";
}
