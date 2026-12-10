import { describe, it, expect } from "vitest";
import { isParameterVisible, visibleParameters } from "../parameterVisibility";
import { openAIGptImageParameters } from "../openaiImages";
import type { ModelParameter } from "../types";

describe("parameter visibility", () => {
  const schema: ModelParameter[] = [
    { name: "mode", type: "string", enum: ["a", "b"], default: "a" },
    { name: "only_b", type: "integer", visibleWhen: { param: "mode", in: ["b"] } },
    { name: "a_or_c", type: "integer", visibleWhen: { param: "mode", in: ["a", "c"] } },
    { name: "always", type: "string" },
  ];

  it("shows unconditional parameters always, conditional ones by the controlling value", () => {
    expect(visibleParameters(schema, { mode: "b" }).map(p => p.name)).toEqual(["mode", "only_b", "always"]);
    expect(visibleParameters(schema, { mode: "c" }).map(p => p.name)).toEqual(["mode", "a_or_c", "always"]);
  });

  it("reads an unset controlling value as its default", () => {
    expect(visibleParameters(schema, {}).map(p => p.name)).toEqual(["mode", "a_or_c", "always"]);
    expect(isParameterVisible(schema[1], {}, schema)).toBe(false);
  });

  it("drives the OpenAI settings panel", () => {
    const shown = (output_format?: string) => visibleParameters(openAIGptImageParameters("gpt-image-2.6-flare"), output_format ? { output_format } : {}).map(p => p.name);
    expect(shown()).toEqual(["size", "quality", "background", "output_format", "complexity"]);
    expect(shown("jpeg")).toContain("output_compression");
    expect(shown("webp")).toContain("output_compression");
    expect(shown("gif")).toEqual(["size", "quality", "background", "output_format", "frame_count", "frame_duration_ms", "complexity"]);
    expect(shown("svg")).toEqual(["size", "quality", "background", "output_format", "svg_model", "svg_reasoning_effort", "complexity"]);
  });
});
