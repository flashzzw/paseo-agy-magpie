import { describe, expect, it } from "vitest";
import {
  COMPACT_LAST_TEXT,
  CONTINUE_TEXT,
  DEFAULT,
  generationModel,
  rewriteGeminiRequest,
  sanitizeGeminiContents,
} from "../gemini.ts";

describe("adapter/gemini", () => {
  it("parses generation model IDs across streamGenerateContent and generateContent paths", () => {
    expect(generationModel("/v1beta/models/gemini%2F2.5-pro:streamGenerateContent?alt=sse")).toBe("gemini/2.5-pro");
    expect(generationModel("/v1beta/models/gemini-pro:generateContent")).toBe("gemini-pro");
    expect(generationModel("/v1beta/models/gemini-pro:countTokens")).toBe("");
    expect(generationModel("/v1/models")).toBe("");
  });

  it("repairs model functionResponse turns, splits mixed user turns, merges adjacent same-role turns, and appends trailing user turn", () => {
    const emptyReq: Record<string, unknown> = { contents: [] };
    expect(sanitizeGeminiContents(emptyReq)).toBe(false);

    const mixedModel: Record<string, unknown> = {
      contents: [
        { role: "user", parts: [{ text: "run tool" }] },
        {
          role: "model",
          parts: [
            { functionCall: { name: "read" } },
            { functionResponse: { name: "read", response: { ok: true } } },
            { text: "done" },
          ],
        },
      ],
    };
    expect(sanitizeGeminiContents(mixedModel)).toBe(true);
    expect(mixedModel.contents).toEqual([
      { role: "user", parts: [{ text: "run tool" }] },
      { role: "model", parts: [{ functionCall: { name: "read" } }] },
      { role: "user", parts: [{ functionResponse: { name: "read", response: { ok: true } } }] },
      { role: "model", parts: [{ text: "done" }] },
      { role: "user", parts: [{ text: CONTINUE_TEXT }] },
    ]);

    const compactReq: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: "You are a context summarization agent." }] },
      contents: [
        { role: "user", parts: [{ text: "part 1" }] },
        { role: "user", parts: [{ text: "part 2" }] },
        { role: "model", parts: [{ text: "assistant reply" }] },
      ],
    };
    expect(sanitizeGeminiContents(compactReq)).toBe(true);
    expect(compactReq.contents).toEqual([
      { role: "user", parts: [{ text: "part 1" }, { text: "part 2" }] },
      { role: "model", parts: [{ text: "assistant reply" }] },
      { role: "user", parts: [{ text: COMPACT_LAST_TEXT }] },
    ]);

    const mixedUser: Record<string, unknown> = {
      contents: [
        {
          role: "user",
          parts: [{ functionResponse: { name: "search" } }, { text: "follow up" }],
        },
      ],
    };
    expect(sanitizeGeminiContents(mixedUser)).toBe(true);
    expect(mixedUser.contents).toEqual([
      { role: "user", parts: [{ functionResponse: { name: "search" } }] },
      { role: "user", parts: [{ text: "follow up" }] },
    ]);
  });

  it("rewrites thinkingLevel (uppercase) on :streamGenerateContent and preserves original thinkingConfig on :generateContent", () => {
    const streamPayload = Buffer.from(
      JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        generationConfig: {
          temperature: 0.2,
          thinkingConfig: { thinkingLevel: "LOW", thinkingBudget: 1024, includeThoughts: true },
        },
      }),
    );

    const highRewritten = JSON.parse(
      rewriteGeminiRequest("/v1beta/models/m%2Fone:streamGenerateContent?alt=sse", streamPayload, () => "high").toString(
        "utf8",
      ),
    );
    expect(highRewritten.generationConfig).toEqual({
      temperature: 0.2,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    });

    const defaultRewritten = JSON.parse(
      rewriteGeminiRequest("/v1beta/models/m%2Fone:streamGenerateContent", streamPayload, () => DEFAULT).toString(
        "utf8",
      ),
    );
    expect(defaultRewritten.generationConfig).toEqual({
      temperature: 0.2,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
    });

    // Unary :generateContent preserves original thinkingConfig while still sanitizing contents.
    const unaryPayload = Buffer.from(
      JSON.stringify({
        contents: [{ role: "model", parts: [{ text: "orphan" }] }],
        generationConfig: { thinkingConfig: { thinkingBudget: 512 } },
      }),
    );
    const unaryRewritten = JSON.parse(
      rewriteGeminiRequest("/v1beta/models/m%2Fone:generateContent", unaryPayload, () => "high").toString("utf8"),
    );
    expect(unaryRewritten.generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 512 } });
    expect(unaryRewritten.contents).toHaveLength(2);
    expect(unaryRewritten.contents[1]).toEqual({ role: "user", parts: [{ text: CONTINUE_TEXT }] });
  });
});
