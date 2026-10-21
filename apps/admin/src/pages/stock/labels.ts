/** Human label for an adjustment_type ('ceo_override' → "CEO Override"). */
export function adjustmentTypeLabel(type: string): string {
  return type === "ceo_override" ? "CEO Override" : type.replace(/_/g, " ");
}
