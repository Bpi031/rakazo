import * as z from "zod";

const corpId = z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,63}$/u);
const attributeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u);
const revision = z.int32().nonnegative();

const WardDoctorSchema = z.strictObject({
  corpId,
  name: z.string().trim().min(1).max(160),
});

const WardAttributeSchema = z.strictObject({
  id: attributeId,
  label: z.string().trim().min(1).max(80),
  type: z.enum(["text", "single-select", "whole-number", "decimal", "date", "time", "boolean"]),
  period: z.enum(["monthly", "per-doctor"]),
  choices: z.array(z.string().min(1).max(1000)).max(500).optional(),
  onWorksheet: z.boolean(),
  checkOnUpload: z.boolean(),
});

const WardAttributeValueSchema = z.strictObject({
  corpId,
  attributeId,
  month: z
    .string()
    .regex(/^20\d{2}-(0[1-9]|1[0-2])$/u)
    .optional(),
  value: z.string().max(32767),
});

export const WardDirectoryDataSchema = z
  .strictObject({
    doctors: z.array(WardDoctorSchema).max(10000),
    attributes: z.array(WardAttributeSchema).max(500),
    attributeValues: z.array(WardAttributeValueSchema).max(100000),
  })
  .superRefine(({ doctors, attributes, attributeValues }, context) => {
    const doctorIds = new Set(doctors.map((doctor) => doctor.corpId));
    const attributeIds = new Set(attributes.map((attribute) => attribute.id));
    if (doctorIds.size !== doctors.length) {
      context.addIssue({
        code: "custom",
        path: ["doctors"],
        message: "Doctor IDs must be unique.",
      });
    }
    if (attributeIds.size !== attributes.length) {
      context.addIssue({
        code: "custom",
        path: ["attributes"],
        message: "Attribute IDs must be unique.",
      });
    }
    const values = new Set<string>();
    for (const entry of attributeValues) {
      if (!doctorIds.has(entry.corpId) || !attributeIds.has(entry.attributeId)) {
        context.addIssue({
          code: "custom",
          path: ["attributeValues"],
          message: "Each value must reference a doctor and an attribute in the contact list.",
        });
        break;
      }
      const key = JSON.stringify([entry.corpId, entry.attributeId, entry.month]);
      if (values.has(key)) {
        context.addIssue({
          code: "custom",
          path: ["attributeValues"],
          message: "An attribute can have only one value for a doctor and month.",
        });
        break;
      }
      values.add(key);
    }
  });

export const WardDirectorySnapshotSchema = WardDirectoryDataSchema.safeExtend({ revision });
export type WardDirectorySnapshot = z.infer<typeof WardDirectorySnapshotSchema>;

export const SaveWardDirectorySchema = WardDirectorySnapshotSchema.safeExtend({
  revision: revision.max(2_147_483_646),
});
