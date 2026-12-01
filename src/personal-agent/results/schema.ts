import { z } from 'zod';

// Components are data only. No HTML, executable expressions or external URLs.
const text = (max: number) => z.string().min(1).max(max);
const id = z.uuid();
const textComponent = z
  .object({ type: z.literal('text'), text: text(16_000) })
  .strict();
const tableComponent = z
  .object({
    type: z.literal('table'),
    columns: z.array(text(120)).min(1).max(12),
    rows: z.array(z.array(z.string().max(2000)).max(12)).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.rows.some((row) => row.length !== value.columns.length))
      ctx.addIssue({
        code: 'custom',
        message: 'Each row must match the column count',
      });
  });
const chartComponent = z
  .object({
    type: z.literal('chart'),
    title: text(200),
    labels: z.array(text(120)).min(1).max(50),
    series: z
      .array(
        z
          .object({
            name: text(120),
            values: z
              .array(z.number().finite().min(-1e12).max(1e12))
              .min(1)
              .max(50),
          })
          .strict(),
      )
      .min(1)
      .max(6),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.series.some(
        (series) => series.values.length !== value.labels.length,
      )
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Each series must match the label count',
      });
  });
const referenceComponent = z
  .object({
    type: z.literal('reference'),
    label: text(200),
    excerpt: text(4000),
    artifactId: id.optional(),
  })
  .strict();
const attachmentComponent = z
  .object({ type: z.literal('attachment'), label: text(200), artifactId: id })
  .strict();
export const ResultComponentSchema = z.union([
  textComponent,
  tableComponent,
  chartComponent,
  referenceComponent,
  attachmentComponent,
]);
export const StructuredResultSchema = z
  .object({
    version: z.literal(1),
    title: text(200),
    audience: z.literal('private'),
    components: z.array(ResultComponentSchema).min(1).max(40),
  })
  .strict();
export type StructuredResult = z.infer<typeof StructuredResultSchema>;
export function parseStructuredResult(value: unknown): StructuredResult {
  const parsed = StructuredResultSchema.parse(value);
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > 65_536)
    throw new Error('Structured result exceeds the size limit');
  return parsed;
}
export function referencedArtifacts(value: StructuredResult): string[] {
  return [
    ...new Set(
      value.components.flatMap((component) =>
        'artifactId' in component && component.artifactId
          ? [component.artifactId]
          : [],
      ),
    ),
  ];
}
