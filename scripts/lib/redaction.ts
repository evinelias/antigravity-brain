export const MAX_CUSTOM_REDACTION_PATTERNS = 32;
export const MAX_REDACTION_PATTERN_LENGTH = 256;

export interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

export const DEFAULT_REDACTION_PATTERNS: readonly RedactionRule[] = [
  {
    name: "pem-private-key",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: "[REDACTED]",
  },
  {
    name: "db-connection-string",
    pattern: /(\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/)([^/\s:@]*:[^/\s@]+)@/gi,
    replacement: "$1[REDACTED]@",
  },
  {
    name: "authorization-header",
    pattern: /(\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[^\s"',;]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    name: "bearer-token-standalone",
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    name: "cookie-header",
    pattern: /(\b(?:Set-Cookie|Cookie)\s*:\s*)[^\r\n]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    name: "provider-token-sk",
    pattern: /\b(?:sk|omni)-?[A-Za-z0-9_-]{12,}/g,
    replacement: "[REDACTED]",
  },
  {
    name: "provider-token-github",
    pattern: /\b(?:gh[po]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g,
    replacement: "[REDACTED]",
  },
  {
    name: "provider-token-google",
    pattern: /\bAIza[0-9A-Za-z_-]{20,}/g,
    replacement: "[REDACTED]",
  },
  {
    name: "provider-token-aws",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED]",
  },
  {
    name: "provider-token-slack",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    replacement: "[REDACTED]",
  },
  {
    name: "secret-assignment-quoted",
    pattern:
      /((?:["'])?[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|cookie|private[_-]?key)[A-Za-z0-9_.-]*(?:["'])?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\\r\n])+\2/gi,
    replacement: "$1$2[REDACTED]$2",
  },
  {
    name: "secret-assignment-unquoted",
    pattern:
      /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|cookie|private[_-]?key)[A-Za-z0-9_.-]*\s*[:=]\s*)(?!["'])(?!\[REDACTED\])[^\s,;'"`{}\[\]]+/gi,
    replacement: "$1[REDACTED]",
  },
];

function isSafeRedactionRegex(pattern: string): boolean {
  // Reject nested quantifiers such as (a+)+, (\w*)*, (?:a+){2,} that can cause catastrophic backtracking
  return (
    !/\([^)]*(?:\+|\*|\{\d+,\d*\})[^)]*\)\s*(?:\+|\*|\?|\{\d+)/.test(pattern) &&
    !/\([^)]*\|[^)]*\)\s*(?:\+|\*|\?|\{\d+)/.test(pattern) &&
    !/\\[1-9]/.test(pattern)
  );
}

export function compileRedactionPatterns(customPatterns?: readonly string[]): RegExp[] {
  if (!Array.isArray(customPatterns) || customPatterns.length === 0) {
    return [];
  }

  const compiled: RegExp[] = [];
  const seen = new Set<string>();

  for (const raw of customPatterns) {
    if (compiled.length >= MAX_CUSTOM_REDACTION_PATTERNS) {
      break;
    }
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_REDACTION_PATTERN_LENGTH ||
      seen.has(trimmed) ||
      !isSafeRedactionRegex(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);

    try {
      const re = new RegExp(trimmed, "g");
      const matchesEmpty = re.test("");
      re.lastIndex = 0;
      if (matchesEmpty) {
        continue;
      }
      compiled.push(re);
    } catch {
      continue;
    }
  }

  return compiled;
}

export function redactSensitiveOutput(
  input: string,
  customPatterns?: readonly string[]
): string {
  if (!input || typeof input !== "string") {
    return "";
  }

  let output = input;

  for (const rule of DEFAULT_REDACTION_PATTERNS) {
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, rule.replacement);
    rule.pattern.lastIndex = 0;
  }

  const customRegexes = compileRedactionPatterns(customPatterns);
  for (const re of customRegexes) {
    re.lastIndex = 0;
    output = output.replace(re, (match) => (match.length === 0 ? match : "[REDACTED]"));
    re.lastIndex = 0;
  }

  return output;
}

export interface PrepareExternalPromptInput {
  system: string;
  user: string;
  maxChars?: number;
  customPatterns?: readonly string[];
}

export interface PreparedExternalPrompt {
  system: string;
  user: string;
  redacted: boolean;
  truncated: boolean;
  totalChars: number;
}

function sliceSafeUtf16(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateWithMarker(text: string, maxLen: number, label: string): string {
  const limit = Math.max(0, Math.floor(maxLen));
  if (limit === 0) return "";
  if (text.length <= limit) return text;
  const buildMarker = (omitted: number) =>
    `\n[... ${label} truncated (${omitted} chars omitted) ...]`;
  let keep = Math.max(0, limit - buildMarker(text.length).length);
  let sliced = sliceSafeUtf16(text, keep);
  let marker = buildMarker(Math.max(1, text.length - sliced.length));
  if (sliced.length + marker.length > limit) {
    keep = Math.max(0, limit - marker.length);
    sliced = sliceSafeUtf16(text, keep);
    marker = buildMarker(Math.max(1, text.length - sliced.length));
  }
  const combined = `${sliced}${marker}`;
  return combined.length <= limit ? combined : sliceSafeUtf16(combined, limit);
}

export function prepareExternalPrompt(
  input: PrepareExternalPromptInput
): PreparedExternalPrompt {
  const rawSystem = typeof input.system === "string" ? input.system : "";
  const rawUser = typeof input.user === "string" ? input.user : "";

  const redactedSystem = redactSensitiveOutput(rawSystem, input.customPatterns);
  const redactedUser = redactSensitiveOutput(rawUser, input.customPatterns);
  const redacted = redactedSystem !== rawSystem || redactedUser !== rawUser;

  if (typeof input.maxChars !== "number" || !Number.isFinite(input.maxChars)) {
    return {
      system: redactedSystem,
      user: redactedUser,
      redacted,
      truncated: false,
      totalChars: redactedSystem.length + redactedUser.length,
    };
  }

  const limit = Math.max(0, Math.floor(input.maxChars));
  if (redactedSystem.length + redactedUser.length <= limit) {
    return {
      system: redactedSystem,
      user: redactedUser,
      redacted,
      truncated: false,
      totalChars: redactedSystem.length + redactedUser.length,
    };
  }

  let finalSystem: string;
  let finalUser: string;
  if (redactedSystem.length > limit) {
    finalSystem = truncateWithMarker(redactedSystem, limit, "system");
    finalUser = "";
  } else {
    finalSystem = redactedSystem;
    const remainingForUser = Math.max(0, limit - finalSystem.length);
    finalUser = truncateWithMarker(redactedUser, remainingForUser, "user");
  }

  return {
    system: finalSystem,
    user: finalUser,
    redacted,
    truncated: true,
    totalChars: finalSystem.length + finalUser.length,
  };
}
