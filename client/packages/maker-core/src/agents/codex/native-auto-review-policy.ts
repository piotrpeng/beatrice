// Modified by the Kwork project.
import policy0145 from "./native-auto-review-policy-0.145.0.md?raw";
import policy0153 from "./native-auto-review-policy-0.153.4.md?raw";
import policy0158 from "./native-auto-review-policy-0.158.0.md?raw";
import { AUTO_REVIEW_CONTINUATION_POLICY } from "../shared/continuation-policy.js";

/** Complete default policies captured from stock Codex reviewer requests /
 * runtime binaries (0.158.0 is the AWB execution-node runtime). Only those exact
 * stable runtimes are covered: a new native version must be checked against its
 * own full policy before adding support.
 * Native built-in evidence/risk/output instructions remain owned by Codex.
 * auto_review.policy is inline Markdown, NOT a filename. Managed requirements
 * retain native precedence; an existing user/project override is never replaced.
 */
const STOCK_POLICIES: Readonly<Record<string, string>> = {
  "0.145.0": policy0145,
  "0.153.4": policy0153,
  "0.158.0": policy0158,
};

export function nativeAutoReviewContinuationConfig(
  userAgent: string | undefined,
  effectiveConfig: Record<string, unknown>,
): Record<string, unknown> {
  const version = /\/(\d+\.\d+\.\d+)(?:[ )]|$)/.exec(userAgent ?? "")?.[1];
  const policy = version ? STOCK_POLICIES[version] : undefined;
  if (!policy) return {};
  const autoReview = effectiveConfig.auto_review;
  if (
    autoReview !== undefined &&
    (typeof autoReview !== "object" ||
      autoReview === null ||
      Array.isArray(autoReview))
  )
    return {};
  if (autoReview && Object.hasOwn(autoReview, "policy")) return {};
  if (
    Object.hasOwn(effectiveConfig, "auto_review.policy") ||
    Object.hasOwn(effectiveConfig, "guardian_policy_config")
  )
    return {};
  return {
    "auto_review.policy": `${policy.trim()}\n\n## Scoped continuation of authorized work\n${AUTO_REVIEW_CONTINUATION_POLICY}`,
  };
}
