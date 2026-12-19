import { Horizon } from "@stellar/stellar-sdk";
import {
  isNotFoundError,
  toMessage,
  retryWithBackoff,
  ok,
  err,
  SorokitErrorCode,
} from "../shared";
import type { SorokitResult } from "../shared";
import { createHorizonServer, createSorobanServer } from "../shared/serverFactory";
import { validatePublicKeyDetailed, type PublicKeyFormat } from "../shared/validation";

export interface DestinationValidationResult {
  valid: boolean;
  formatValid: boolean;
  /** The detected address format, or null when the format itself is invalid. */
  format: PublicKeyFormat | null;
  isSource: boolean;
  exists: boolean | null;
  error?: {
    code: "INVALID_FORMAT" | "SAME_AS_SOURCE" | "ACCOUNT_NOT_FOUND" | "FETCH_FAILED";
    message: string;
  };
}

export interface ValidateDestinationOptions {
  source?: string;
  checkExists?: boolean;
  horizonUrl?: string;
}

/**
 * Validate a destination address before building a transaction.
 *
 * Checks:
 * 1. Valid format — a checksum-verified G-prefixed Ed25519 public key, or a
 *    `name*domain.tld` federation address (#1082). Federation addresses are
 *    accepted by format only; resolving them to an account is out of scope
 *    here and left to the caller.
 * 2. Different from source address (if provided)
 * 3. Account exists on-chain (optional, requires horizonUrl; skipped for
 *    federation addresses, which Horizon cannot look up directly)
 *
 * @param publicKey - The destination public key or federation address to validate.
 * @param options - Optional validation settings.
 * @returns A detailed validation report.
 */
export async function validateDestination(
  publicKey: string,
  options?: ValidateDestinationOptions,
): Promise<SorokitResult<DestinationValidationResult>> {
  // 1. Validate format: checksum-verified G-address or federation address.
  const detailed = validatePublicKeyDetailed(publicKey, { allowFederation: true });
  if (detailed.status === "error") {
    return ok({
      valid: false,
      formatValid: false,
      format: null,
      isSource: false,
      exists: null,
      error: {
        code: "INVALID_FORMAT",
        message: `Destination ${publicKey} is not a valid Stellar public key or federation address format.`,
      },
    });
  }
  const format = detailed.data.format;

  // 2. Check if it is the same as the source
  if (options?.source && publicKey === options.source) {
    return ok({
      valid: false,
      formatValid: true,
      format,
      isSource: true,
      exists: null,
      error: {
        code: "SAME_AS_SOURCE",
        message: "Destination address cannot be the same as the source address.",
      },
    });
  }

  // 3. Optional account existence check — Horizon can only look up G-addresses.
  if (options?.checkExists && format === "ed25519") {
    if (!options.horizonUrl) {
      return err(
        SorokitErrorCode.UNKNOWN,
        "horizonUrl is required when checkExists is true.",
      );
    }

    try {
      await retryWithBackoff(async () => {
        const server = createHorizonServer(options.horizonUrl!);
        return await server.loadAccount(publicKey);
      });

      return ok({
        valid: true,
        formatValid: true,
        format,
        isSource: false,
        exists: true,
      });
    } catch (cause) {
      if (isNotFoundError(cause)) {
        return ok({
          valid: false,
          formatValid: true,
          format,
          isSource: false,
          exists: false,
          error: {
            code: "ACCOUNT_NOT_FOUND",
            message: `Destination account ${publicKey} does not exist.`,
          },
        });
      }

      return ok({
        valid: false,
        formatValid: true,
        format,
        isSource: false,
        exists: null,
        error: {
          code: "FETCH_FAILED",
          message: `Failed to verify destination account existence: ${toMessage(cause)}`,
        },
      });
    }
  }

  // All checks passed (no existence check requested, or format cannot be
  // looked up on Horizon directly, e.g. a federation address)
  return ok({
    valid: true,
    formatValid: true,
    format,
    isSource: false,
    exists: null,
  });
}
