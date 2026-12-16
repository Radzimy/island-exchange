// Request schemas shared by the agency routes.

export const text = { type: "string", maxLength: 300 };
export const nullableText = { type: ["string", "null"], maxLength: 300 };

export const requiredText = (field: string) => ({
  type: "object",
  required: [field],
  properties: { [field]: text },
});

/** Body of an approval: ApprovalDecision in services/agencyCommon.ts. */
export const approvalSchema = {
  type: "object",
  required: ["officerId"],
  properties: {
    officerId: text,
    abisSearchRef: nullableText,
    matchedUin: nullableText,
    notDuplicateOf: { type: "array", maxItems: 100, items: text },
  },
};
