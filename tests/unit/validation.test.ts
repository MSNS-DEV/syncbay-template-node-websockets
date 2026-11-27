import { describe, expect, it } from "vitest";
import {
  createRoomSchema,
  displayNameSchema,
  joinSchema,
  messageTextSchema,
  roomIdSchema,
  sanitizeText,
  sendSchema,
  slugify,
  typingSchema,
} from "../../src/server/validation.ts";

describe("sanitizeText", () => {
  it("removes control and bidi characters but keeps newlines and tabs", () => {
    expect(sanitizeText("a\u0000b\u0007c\td\ne‮f​g")).toBe("abc\td\nefg");
  });
  it("normalises CRLF and collapses long runs of blank lines", () => {
    expect(sanitizeText("a\r\nb\rc\n\n\n\n\n\nd")).toBe("a\nb\nc\n\n\nd");
  });
  it("trims and NFC-normalises", () => {
    expect(sanitizeText("  é  ")).toBe("é");
  });
  it("leaves HTML as plain text (rendering escapes it)", () => {
    expect(sanitizeText("<b>hi</b>")).toBe("<b>hi</b>");
  });
});

describe("slugify", () => {
  it("lower-cases and dashes", () => {
    expect(slugify("  Product Launch_2026 ")).toBe("product-launch-2026");
    expect(slugify("a -- b")).toBe("a-b");
    expect(slugify("-edge-")).toBe("edge");
  });
});

describe("message text", () => {
  it("accepts 1..2000 characters after trimming", () => {
    expect(messageTextSchema.parse("  hello ")).toBe("hello");
    expect(messageTextSchema.parse("x".repeat(2000))).toHaveLength(2000);
  });
  it("rejects empty and too long messages", () => {
    expect(messageTextSchema.safeParse("   ").success).toBe(false);
    expect(messageTextSchema.safeParse("\u0000\u0001").success).toBe(false);
    const long = messageTextSchema.safeParse("x".repeat(2001));
    expect(long.success).toBe(false);
    expect(long.error?.issues[0]?.message).toMatch(/2000/);
  });
  it("rejects non-strings", () => {
    expect(messageTextSchema.safeParse(42).success).toBe(false);
  });
});

describe("display name", () => {
  it("accepts unicode names and collapses whitespace", () => {
    expect(displayNameSchema.parse("  Zoë   O'Brien ")).toBe("Zoë O'Brien");
    expect(displayNameSchema.parse("李雷")).toBe("李雷");
  });
  it("rejects empty, too long and markup", () => {
    expect(displayNameSchema.safeParse("").success).toBe(false);
    expect(displayNameSchema.safeParse("a".repeat(33)).success).toBe(false);
    expect(displayNameSchema.safeParse("<script>").success).toBe(false);
  });
});

describe("room names and ids", () => {
  it("accepts valid names", () => {
    expect(createRoomSchema.parse({ name: " Product   launch " }).name).toBe("Product launch");
  });
  it("rejects invalid names", () => {
    for (const name of ["a", "x".repeat(41), "<b>room</b>", "-dash", "  "]) {
      expect(createRoomSchema.safeParse({ name }).success, name).toBe(false);
    }
  });
  it("rejects unknown keys", () => {
    expect(createRoomSchema.safeParse({ name: "General", admin: true }).success).toBe(false);
  });
  it("validates ids", () => {
    expect(roomIdSchema.safeParse("general").success).toBe(true);
    expect(roomIdSchema.safeParse("product-launch").success).toBe(true);
    for (const id of ["", "General", "a-", "../x", "a".repeat(41), "chat:rooms"]) {
      expect(roomIdSchema.safeParse(id).success, id).toBe(false);
    }
  });
});

describe("socket payloads", () => {
  it("parses join, send and typing", () => {
    expect(joinSchema.parse({ roomId: "general" })).toEqual({ roomId: "general" });
    expect(sendSchema.parse({ roomId: "general", text: " hi " })).toEqual({ roomId: "general", text: "hi" });
    expect(typingSchema.parse({ roomId: "general", typing: true })).toEqual({
      roomId: "general",
      typing: true,
    });
  });
  it("rejects malformed payloads", () => {
    expect(joinSchema.safeParse(null).success).toBe(false);
    expect(sendSchema.safeParse({ roomId: "general" }).success).toBe(false);
    expect(typingSchema.safeParse({ roomId: "general", typing: "yes" }).success).toBe(false);
  });
});
