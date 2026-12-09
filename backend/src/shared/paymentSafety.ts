import { z } from 'zod';

/**
 * PCI-safe payment metadata guard.
 * Strictly blocks full card numbers (13-19 digits, contiguous or space/hyphen separated)
 * and labeled CVV/CVC/CID/PIN patterns.
 */
const PAN_SEQUENCE_REGEX = /[0-9]{13,19}/;
const CVV_PATTERN_REGEX = /\b(cvv|cvc|cid|cvv2|security\s*code|card\s*pin)\s*[:=#-]?\s*[0-9]{3,4}\b/i;

export function containsSensitivePaymentData(value: string): boolean {
  if (!value) return false;
  const compactDigits = value.replace(/[\s-]+/g, '');
  if (PAN_SEQUENCE_REGEX.test(compactDigits)) {
    return true;
  }
  if (CVV_PATTERN_REGEX.test(value)) {
    return true;
  }
  return false;
}

export const safePaymentTextSchema = (fieldName: string, maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((val) => !containsSensitivePaymentData(val), {
      message: `${fieldName} must not contain full card numbers (PAN), CVV/CVC codes, or sensitive payment credentials. Store only safe references or last 4 digits.`,
    });

export const safeLast4Schema = z
  .string()
  .regex(/^[0-9]{4}$/, 'last4 must be exactly 4 numeric digits')
  .optional()
  .nullable();

export const paymentMethodInputSchema = z.object({
  name: safePaymentTextSchema('name', 120).refine((v) => v.trim().length > 0, {
    message: 'name is required',
  }),
  type: z.enum(['Credit Card', 'Debit Card', 'PayPal', 'Bank Transfer', 'Other']),
  reference: safePaymentTextSchema('reference', 120).refine((v) => v.trim().length > 0, {
    message: 'reference is required',
  }),
  last4: safeLast4Schema,
  cardBrand: z.enum(['Visa', 'Mastercard', 'Amex', 'Mada', 'Discover', 'Other']).optional().nullable(),
  currency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']),
  expiryHint: z
    .string()
    .max(16)
    .regex(/^(0[1-9]|1[0-2])\/[0-9]{2,4}$/, 'expiryHint must use MM/YY or MM/YYYY format')
    .optional()
    .nullable(),
  notes: safePaymentTextSchema('notes', 2000).default(''),
  isDefault: z.boolean().default(false),
});
