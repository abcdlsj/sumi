import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CodeBlock, detectCodeLanguage, languageFromPath, normalizeCodeLanguage } from "./CodeHighlight";

describe("CodeHighlight helpers", () => {
  it("normalizes common language aliases and file paths", () => {
    expect(normalizeCodeLanguage("protobuf")).toBe("proto");
    expect(normalizeCodeLanguage("proto3")).toBe("proto");
    expect(normalizeCodeLanguage("c#")).toBe("csharp");
    expect(normalizeCodeLanguage("ps1")).toBe("powershell");
    expect(normalizeCodeLanguage("golang")).toBe("go");
    expect(normalizeCodeLanguage("patch")).toBe("diff");
    expect(languageFromPath("api/v4/live_card.proto")).toBe("proto");
    expect(languageFromPath("Makefile")).toBe("makefile");
    expect(languageFromPath("CMakeLists.txt")).toBe("cmake");
    expect(languageFromPath(".env.local")).toBe("ini");
    expect(languageFromPath("Dockerfile.prod")).toBe("docker");
    expect(languageFromPath("tsconfig.jsonc")).toBe("jsonc");
  });

  it("conservatively detects unmistakable unlabelled languages without misclassifying logs", () => {
    expect(detectCodeLanguage('syntax = "proto3";\nmessage LiveCard { string title = 1; }')).toBe("proto");
    expect(detectCodeLanguage("message ProgramBar {\n  string name = 1;\n}")).toBe("proto");
    expect(detectCodeLanguage('{\n  "ok": true,\n  "count": 3\n}')).toBe("json");
    expect(detectCodeLanguage("diff --git a/foo.go b/foo.go\n--- a/foo.go\n+++ b/foo.go\n@@ -1 +1 @@\n-old\n+new")).toBe("diff");
    expect(detectCodeLanguage("#!/usr/bin/env bash\necho hi")).toBe("bash");
    expect(detectCodeLanguage("package main\n\nfunc main() {}")).toBe("go");
    // Plain logs and ASCII trees stay unhighlighted
    expect(detectCodeLanguage("├── web/\n└── internal/")).toBe("");
    expect(detectCodeLanguage("INFO server started on :8087")).toBe("");
  });
});

describe("CodeBlock syntax highlighting", () => {
  it("highlights protobuf and jsonc code blocks with shiki token colors", async () => {
    const { container } = render(
      <>
        <CodeBlock language="protobuf" code={'message LiveCard {\n  string title = 1;\n}'} />
        <CodeBlock language="jsonc" code={'{\n  // comment\n  "enabled": true\n}'} />
      </>,
    );

    await waitFor(
      () => {
        const colored = container.querySelectorAll('code span[style*="color"]');
        expect(colored.length).toBeGreaterThanOrEqual(8);
      },
      { timeout: 5000 },
    );
  });

  it("auto-highlights unlabelled protobuf and JSON fenced blocks", async () => {
    const { container } = render(
      <CodeBlock>{<code className="">{'message ProgramBar {\n  string title = 1;\n}'}</code>}</CodeBlock>,
    );

    await waitFor(
      () => {
        const colored = container.querySelectorAll('code span[style*="color"]');
        expect(colored.length).toBeGreaterThanOrEqual(4);
      },
      { timeout: 5000 },
    );
  });
});
