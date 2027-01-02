import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSourceFile, sourceLanguageFamily } from "../src/ast-engine.js";
import {
  addGuardClause,
  addOptionalParam,
  buildPacket,
  clearPacketSessionCache,
  encodeCodeToIR,
  expandFanoutOps,
  extractFailureSlice,
  runTransform,
  trySynthesizeDeterministicOps,
} from "../src/v5/index.js";

async function withTmp(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "gf-all-lang-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await withTmp(async (dir) => {
    // 1. C / C++
    mkdirSync(join(dir, "cpp"), { recursive: true });
    const cppCode = [
      "#include <string>",
      "int helper(int a) {",
      "  int x = a + 1;",
      "  int y = x * 2;",
      "  int z = y - 1;",
      "  return z;",
      "}",
      "std::string greet(const std::string& name) {",
      '  return "hi " + name;',
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "cpp/svc.cpp"), cppCode, "utf8");
    assert.equal(sourceLanguageFamily("cpp/svc.cpp"), "c");
    const cppIr = encodeCodeToIR(cppCode, "cpp/svc.cpp", undefined, { focusSymbol: "greet", useDict: false });
    assert.ok(cppIr.ir.includes("{ ... }") && cppIr.ir.includes("greet"), `C++ IR failed: ${cppIr.ir}`);
    assert.equal(addOptionalParam(dir, { file: "cpp/svc.cpp", symbol: "greet", paramName: "loud", paramType: "bool", defaultValue: "false" }).ok, true);
    assert.equal(addGuardClause(dir, { file: "cpp/svc.cpp", symbol: "greet", condition: "name.empty()", returnExpr: '""' }).ok, true);
    const cppAfter = readFileSync(join(dir, "cpp/svc.cpp"), "utf8");
    assert.ok(cppAfter.includes("bool loud = false"), `bad C++ optParam: ${cppAfter}`);
    assert.ok(cppAfter.includes('if (name.empty()) { return ""; }'), `bad C++ guard: ${cppAfter}`);

    // 2. C#
    mkdirSync(join(dir, "cs"), { recursive: true });
    const csCode = [
      "using System;",
      "namespace Demo;",
      "public class Greeter {",
      "  public static int Helper(int a) {",
      "    var x = a + 1;",
      "    var y = x * 2;",
      "    var z = y - 1;",
      "    return z;",
      "  }",
      "  public static string Greet(string name) {",
      '    return "hi " + name;',
      "  }",
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "cs/Greeter.cs"), csCode, "utf8");
    assert.equal(sourceLanguageFamily("cs/Greeter.cs"), "csharp");
    const csIr = encodeCodeToIR(csCode, "cs/Greeter.cs", undefined, { focusSymbol: "Greet", useDict: false });
    assert.ok(csIr.ir.includes("{ ... }") && csIr.ir.includes("Greet"), `C# IR failed: ${csIr.ir}`);
    assert.equal(addOptionalParam(dir, { file: "cs/Greeter.cs", symbol: "Greet", paramName: "loud", paramType: "bool", defaultValue: "false" }).ok, true);
    assert.equal(addGuardClause(dir, { file: "cs/Greeter.cs", symbol: "Greet", condition: "string.IsNullOrEmpty(name)", returnExpr: '""' }).ok, true);
    const csAfter = readFileSync(join(dir, "cs/Greeter.cs"), "utf8");
    assert.ok(csAfter.includes("bool loud = false"), `bad C# optParam: ${csAfter}`);
    assert.ok(csAfter.includes('if (string.IsNullOrEmpty(name)) { return ""; }'), `bad C# guard: ${csAfter}`);

    // 3. Android: Java
    mkdirSync(join(dir, "android_java"), { recursive: true });
    const javaCode = [
      "import java.util.Objects;",
      "public class Greeter {",
      "  public static int helper(int a) {",
      "    int x = a + 1;",
      "    int y = x * 2;",
      "    int z = y - 1;",
      "    return z;",
      "  }",
      "  public static String greet(String name) {",
      '    return "hi " + name;',
      "  }",
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "android_java/Greeter.java"), javaCode, "utf8");
    assert.equal(sourceLanguageFamily("android_java/Greeter.java"), "java");
    const javaAst = analyzeSourceFile("android_java/Greeter.java", javaCode);
    assert.equal(javaAst.backend, "java-ast");
    assert.ok(javaAst.symbols.some((s) => s.name === "Greeter" && s.kind === "class"));
    assert.ok(javaAst.symbols.some((s) => s.name === "greet" && s.kind === "method" && s.parentClass === "Greeter"));
    const javaIr = encodeCodeToIR(javaCode, "android_java/Greeter.java", undefined, { focusSymbol: "greet", useDict: false });
    assert.ok(javaIr.ir.includes("{ ... }") && javaIr.ir.includes("greet"), `Java IR failed: ${javaIr.ir}`);
    assert.equal(addOptionalParam(dir, { file: "android_java/Greeter.java", symbol: "greet", paramName: "loud", paramType: "boolean" }).ok, true);
    assert.equal(addGuardClause(dir, { file: "android_java/Greeter.java", symbol: "greet", condition: "name == null || name.isEmpty()", returnExpr: '""' }).ok, true);
    const javaAfter = readFileSync(join(dir, "android_java/Greeter.java"), "utf8");
    assert.ok(javaAfter.includes("boolean loud"), `bad Java param: ${javaAfter}`);
    assert.ok(javaAfter.includes('if (name == null || name.isEmpty()) { return ""; }'), `bad Java guard: ${javaAfter}`);

    // 4. Android: Kotlin
    mkdirSync(join(dir, "android_kt"), { recursive: true });
    const ktCode = [
      "import kotlin.math.max",
      "class Greeter {",
      "  fun helper(a: Int): Int {",
      "    val x = a + 1",
      "    val y = x * 2",
      "    val z = y - 1",
      "    return z",
      "  }",
      "  fun greet(name: String): String {",
      '    return "hi $name"',
      "  }",
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "android_kt/Greeter.kt"), ktCode, "utf8");
    assert.equal(sourceLanguageFamily("android_kt/Greeter.kt"), "kotlin");
    const ktAst = analyzeSourceFile("android_kt/Greeter.kt", ktCode);
    assert.equal(ktAst.backend, "kotlin-ast");
    assert.ok(ktAst.symbols.some((s) => s.name === "Greeter" && s.kind === "class"));
    assert.ok(ktAst.symbols.some((s) => s.name === "greet" && s.kind === "method" && s.parentClass === "Greeter"));
    const ktIr = encodeCodeToIR(ktCode, "android_kt/Greeter.kt", undefined, { focusSymbol: "greet", useDict: false });
    assert.ok(ktIr.ir.includes("{ ... }") && ktIr.ir.includes("greet"), `Kotlin IR failed: ${ktIr.ir}`);
    assert.equal(addOptionalParam(dir, { file: "android_kt/Greeter.kt", symbol: "greet", paramName: "loud", paramType: "Boolean", defaultValue: "false" }).ok, true);
    assert.equal(addGuardClause(dir, { file: "android_kt/Greeter.kt", symbol: "greet", condition: "name.isEmpty()", returnExpr: '""' }).ok, true);
    const ktAfter = readFileSync(join(dir, "android_kt/Greeter.kt"), "utf8");
    assert.ok(ktAfter.includes("loud: Boolean = false"), `bad Kotlin optParam: ${ktAfter}`);
    assert.ok(ktAfter.includes('if (name.isEmpty()) return ""'), `bad Kotlin guard: ${ktAfter}`);

    // 5. Apple: Swift
    mkdirSync(join(dir, "apple_swift"), { recursive: true });
    const swiftCode = [
      "import Foundation",
      "public struct Greeter {",
      "  public func helper(a: Int) -> Int {",
      "    let x = a + 1",
      "    let y = x * 2",
      "    let z = y - 1",
      "    return z",
      "  }",
      "  public func greet(name: String) -> String {",
      '    return "hi \\(name)"',
      "  }",
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "apple_swift/Greeter.swift"), swiftCode, "utf8");
    assert.equal(sourceLanguageFamily("apple_swift/Greeter.swift"), "swift");
    const swiftAst = analyzeSourceFile("apple_swift/Greeter.swift", swiftCode);
    assert.equal(swiftAst.backend, "swift-ast");
    assert.ok(swiftAst.symbols.some((s) => s.name === "Greeter" && s.kind === "struct"));
    assert.ok(swiftAst.symbols.some((s) => s.name === "greet" && s.kind === "method" && s.parentClass === "Greeter"));
    const swiftIr = encodeCodeToIR(swiftCode, "apple_swift/Greeter.swift", undefined, { focusSymbol: "greet", useDict: false });
    assert.ok(swiftIr.ir.includes("{ ... }") && swiftIr.ir.includes("greet"), `Swift IR failed: ${swiftIr.ir}`);
    assert.equal(addOptionalParam(dir, { file: "apple_swift/Greeter.swift", symbol: "greet", paramName: "loud", paramType: "Bool", defaultValue: "false" }).ok, true);
    assert.equal(addGuardClause(dir, { file: "apple_swift/Greeter.swift", symbol: "greet", condition: "name.isEmpty", returnExpr: '""' }).ok, true);
    const swiftAfter = readFileSync(join(dir, "apple_swift/Greeter.swift"), "utf8");
    assert.ok(swiftAfter.includes("loud: Bool = false"), `bad Swift optParam: ${swiftAfter}`);
    assert.ok(swiftAfter.includes('if name.isEmpty { return "" }'), `bad Swift guard: ${swiftAfter}`);

    // 6. Apple: Objective-C
    mkdirSync(join(dir, "apple_objc"), { recursive: true });
    const objcCode = [
      "#import <Foundation/Foundation.h>",
      "@implementation Greeter",
      "- (NSString *)greet:(NSString *)name {",
      '  return name;',
      "}",
      "@end",
    ].join("\n") + "\n";
    writeFileSync(join(dir, "apple_objc/Greeter.m"), objcCode, "utf8");
    assert.equal(sourceLanguageFamily("apple_objc/Greeter.m"), "objc");
    const objcAst = analyzeSourceFile("apple_objc/Greeter.m", objcCode);
    assert.equal(objcAst.backend, "objc-ast");
    assert.ok(objcAst.symbols.some((s) => s.name === "Greeter" && s.kind === "class"));
    assert.ok(objcAst.symbols.some((s) => s.name === "greet" && s.kind === "method" && s.parentClass === "Greeter"));
    assert.equal(addGuardClause(dir, { file: "apple_objc/Greeter.m", symbol: "greet", condition: "name == nil", returnExpr: '@""' }).ok, true);
    assert.ok(readFileSync(join(dir, "apple_objc/Greeter.m"), "utf8").includes('if (name == nil) { return @""; }'));

    // 7. Fanout skips test files across all new ecosystems + verify diagnostic slices
    mkdirSync(join(dir, "fan_java"), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(dir, `fan_java/H${i}.java`), `public class H${i} {\n  public String run(String s) {\n    return s;\n  }\n}\n`, "utf8");
    }
    writeFileSync(join(dir, "fan_java/H1Test.java"), "public class H1Test {\n  public void testRun() {}\n}\n", "utf8");
    const expanded = expandFanoutOps(dir, [{ op: "ADD_GUARD_CLAUSE", file: "fan_java/H1.java", symbol: "run", condition: "s == null", returnExpr: '""', fanoutGlob: "fan_java/*.java" }]);
    assert.equal(expanded.length, 3, `fanout must exclude H1Test.java, got ${expanded.map((e) => e.file).join(",")}`);
    const fanRes = await runTransform(dir, expanded);
    assert.equal(fanRes.ok, true, fanRes.errorSlice ?? fanRes.summaryLine);

    // 8. Failure slices for C++, C#, Java, Kotlin, Swift
    assert.ok(extractFailureSlice("svc.cpp:12:5: error: expected ';'", 200).includes("error:"));
    assert.ok(extractFailureSlice("Program.cs(10,3): error CS0103: name missing", 200).includes("CS0103"));
    assert.ok(extractFailureSlice("e: file:///Main.kt:4:1 Unresolved reference", 200).includes("Unresolved reference"));
    assert.ok(extractFailureSlice("Test Case '-[FooTests testBar]' failed (0.01 seconds).", 200).includes("failed"));

    // 9. buildPacket works cleanly on Kotlin & Swift + 5-char *.swift L0 batch glob
    clearPacketSessionCache();
    assert.ok(buildPacket(dir, "update greet in android_kt/Greeter.kt", { target: "android_kt/Greeter.kt#greet" }).irPacket.includes("greet"));
    clearPacketSessionCache();
    assert.ok(buildPacket(dir, "update greet in apple_swift/Greeter.swift", { target: "apple_swift/Greeter.swift#greet" }).irPacket.includes("greet"));
    mkdirSync(join(dir, "swift_fan"), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(dir, `swift_fan/S0${i}.swift`), `public func serve0${i}(req: String) -> String {\n    return "s0${i}:\\(req)"\n}\n`, "utf8");
    }
    writeFileSync(join(dir, "swift_fan/S01Tests.swift"), "func testServe() {}\n", "utf8");
    const swiftL0 = trySynthesizeDeterministicOps(dir, 'add guard clause if (req.isEmpty) return "" across all swift_fan/*.swift', { targetFile: "swift_fan/S01.swift", targetSymbol: "serve01" });
    assert.ok(swiftL0 && (swiftL0[0] as { fanoutGlob?: string }).fanoutGlob === "swift_fan/*.swift", `5-char *.swift glob failed: ${JSON.stringify(swiftL0)}`);
    const swiftExpanded = expandFanoutOps(dir, swiftL0!);
    assert.equal(swiftExpanded.length, 3, `Swift fanout must exclude S01Tests.swift, got ${swiftExpanded.map((e) => e.file).join(",")}`);
    assert.equal((await runTransform(dir, swiftExpanded)).ok, true);

    // 10. Free C++ function fanout symbol adaptation + non-JS ADD_TEST_CASE (no JS wrapper leak)
    mkdirSync(join(dir, "cpp_fan"), { recursive: true });
    for (let i = 1; i <= 3; i++) {
      writeFileSync(
        join(dir, `cpp_fan/s0${i}.cpp`),
        `#include <string>\nstd::string serve_0${i}(const std::string& req) {\n    return std::string("s0${i}:") + req;\n}\n`,
        "utf8"
      );
    }
    writeFileSync(join(dir, "cpp_fan/s01_test.cpp"), "// excluded test helper\n", "utf8");
    const cppL0 = trySynthesizeDeterministicOps(
      dir,
      'add guard clause if (req.empty()) return "" across all cpp_fan/*.cpp',
      { targetFile: "cpp_fan/s01.cpp", targetSymbol: "serve_01" }
    );
    assert.ok(cppL0 && cppL0.length === 1, `C++ L0 failed: ${JSON.stringify(cppL0)}`);
    const cppExpanded = expandFanoutOps(dir, cppL0!);
    assert.equal(cppExpanded.length, 3, `C++ fanout must exclude s01_test.cpp, got ${cppExpanded.map((e) => e.file).join(",")}`);
    assert.deepEqual(
      cppExpanded.map((e) => (e as { symbol?: string }).symbol),
      ["serve_01", "serve_02", "serve_03"],
      `C++ fanout must adapt free function names per file`
    );
    const cppFanRes = await runTransform(dir, cppExpanded);
    assert.equal(cppFanRes.ok, true, cppFanRes.errorSlice ?? cppFanRes.summaryLine);
    assert.ok(!readFileSync(join(dir, "cpp_fan/s01_test.cpp"), "utf8").includes("req.empty()"));

    const cppTestRes = await runTransform(dir, [
      {
        op: "ADD_TEST_CASE",
        file: "cpp_fan/s01_test.cpp",
        testName: "empty request returns empty",
        code: "void check_empty() { /* raw cpp test */ }",
      },
    ]);
    assert.equal(cppTestRes.ok, true, cppTestRes.errorSlice ?? cppTestRes.summaryLine);
    const cppTestAfter = readFileSync(join(dir, "cpp_fan/s01_test.cpp"), "utf8");
    assert.ok(cppTestAfter.includes("void check_empty()"), `raw C++ test missing: ${cppTestAfter}`);
    assert.ok(!cppTestAfter.includes('test("empty request'), `JS test wrapper leaked into .cpp: ${cppTestAfter}`);
  });

  console.log("PASS all-languages-parity: C/C++, C#, Android (Java/Kotlin), Apple (Swift/ObjC) AST + IR + v5 primitives + fanout + test exclusion + diagnostics");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
