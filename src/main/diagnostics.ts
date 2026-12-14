import type { Diagnostic, LogLine } from "../shared/types";
const rules: Array<{
  id: string;
  pattern: RegExp;
  title: string;
  explanation: string;
  suggestion: string;
  confidence: "high" | "medium";
  fix?: Diagnostic["fix"];
}> = [
  {
    id: "eula",
    pattern: /agree to the EULA|eula\.txt|EULA.*not.*accepted/i,
    title: "Minecraft EULA needs acceptance",
    explanation:
      "The server will not start until you review and accept the Minecraft EULA.",
    suggestion: "Use Review EULA in the server controls.",
    confidence: "high",
    fix: "eula",
  },
  {
    id: "java",
    pattern:
      /UnsupportedClassVersionError|class file version|requires Java \d+/i,
    title: "Java version mismatch",
    explanation: "The installed Java version cannot load this server or mod.",
    suggestion:
      "Install the required managed Java version. Check the reported class-file version (61 = Java 17, 65 = Java 21, 69 = Java 25).",
    confidence: "high",
    fix: "java",
  },
  {
    id: "port",
    pattern: /FAILED TO BIND TO PORT|Address already in use|BindException/i,
    title: "Server port is occupied",
    explanation: "Another program is already listening on the configured port.",
    suggestion:
      "Stop the other server or choose a different port in Server Settings.",
    confidence: "high",
    fix: "port",
  },
  {
    id: "memory",
    pattern:
      /OutOfMemoryError|Could not reserve enough space|insufficient memory|Native memory allocation.*failed/i,
    title: "Not enough memory",
    explanation:
      "The JVM exhausted its heap or could not reserve the requested memory.",
    suggestion:
      "Close other applications and review maximum RAM in Settings. Leave memory available for Windows.",
    confidence: "high",
  },
  {
    id: "client",
    pattern:
      /Attempted to load class.*for invalid dist DEDICATED_SERVER|Cannot load class.*environment type SERVER|NoClassDefFoundError.*net\/minecraft\/client/i,
    title: "A client mod reached the server",
    explanation:
      "A mod is trying to use classes that exist only in the Minecraft client.",
    suggestion:
      "Inspect the named mod and remove its server installation. Keep it in the client pack if needed.",
    confidence: "high",
  },
  {
    id: "dependency",
    pattern:
      /Missing.*dependenc|requires.*which is missing|mandatory dependencies|Incompatible mod set|Mod resolution encountered/i,
    title: "Mod dependencies could not be resolved",
    explanation: "The loader found missing or incompatible dependencies.",
    suggestion:
      "Review the named dependency and version in the log; install its compatible version in Mods.",
    confidence: "high",
  },
  {
    id: "duplicate",
    pattern: /DuplicateModsFoundException|Duplicate mod|duplicate.*mod id/i,
    title: "Duplicate mod IDs",
    explanation: "More than one loaded JAR declares the same mod.",
    suggestion: "Disable the duplicate version in Mods, then restart.",
    confidence: "high",
  },
  {
    id: "mixin",
    pattern: /MixinApplyError|MixinTransformerError|mixin.*failed/i,
    title: "A mod transformation failed",
    explanation:
      "A mod could not apply its runtime code changes. A version mismatch or conflict is possible.",
    suggestion:
      "Review the first named mixin/mod and the latest mod changes. Restore a pre-modification backup if necessary.",
    confidence: "medium",
  },
  {
    id: "jar",
    pattern:
      /Invalid or corrupt jarfile|ZipException|Unable to access jarfile/i,
    title: "Missing or damaged server file",
    explanation: "Java could not read a required archive.",
    suggestion:
      "Retry a new installation to download and verify official files. Preserve your world backup.",
    confidence: "high",
  },
  {
    id: "jvm",
    pattern:
      /Unrecognized VM option|Unrecognized option|Could not create the Java Virtual Machine/i,
    title: "Java arguments are unsupported",
    explanation: "The selected runtime rejected a startup option.",
    suggestion:
      "Remove custom JVM arguments and retry with the managed defaults.",
    confidence: "high",
  },
  {
    id: "disk",
    pattern:
      /No space left on device|not enough space on the disk|disk is full/i,
    title: "Storage is full",
    explanation: "The server could not write necessary files.",
    suggestion:
      "Free disk space before restarting. Keep your newest working backup.",
    confidence: "high",
  },
  {
    id: "config",
    pattern:
      /Failed to (?:load|parse).*config|ParsingException|Invalid.*configuration/i,
    title: "A configuration could not be loaded",
    explanation:
      "A configuration file may contain invalid syntax or unsupported values.",
    suggestion:
      "Use Files to inspect the named configuration, or restore its previous backup.",
    confidence: "medium",
  },
];
export function diagnose(logs: LogLine[] | string[]): Diagnostic[] {
  const lines = logs.map((line) =>
    typeof line === "string" ? line : line.text,
  );
  return rules.flatMap(({ pattern, ...rule }) => {
    const evidence = lines.find((line) => pattern.test(line));
    return evidence ? [{ ...rule, evidence: evidence.slice(0, 2000) }] : [];
  });
}
