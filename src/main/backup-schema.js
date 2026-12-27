const { z } = require('zod');
const { TOOL_TABLES } = require('../application/tools-data-port');

const dateValue = z.union([z.string().min(1), z.number()])
  .refine(value => !Number.isNaN(new Date(value).getTime()), '日期无效');
const optionalDate = dateValue.nullish();
const optionalText = z.string().nullish();
const objectValue = z.record(z.string(), z.unknown());

const taskSchema = z.object({
  id: z.string().min(1),
  content: z.string(),
  createdAt: dateValue,
  updatedAt: optionalDate,
  reminderTime: optionalDate,
  startedAt: optionalDate,
  completedAt: optionalDate,
  scheduledStartAt: optionalDate,
  scheduledEndAt: optionalDate,
  status: optionalText,
  completed: z.union([z.boolean(), z.literal(0), z.literal(1)]).nullish(),
  totalDuration: z.number().nullish(),
  listId: z.number().int().nullish(),
  metadata: objectValue.nullish(),
  recurrence: objectValue.nullish(),
  reminderPolicy: objectValue.nullish(),
  seriesId: optionalText,
  occurrenceDate: optionalText,
  dueDate: optionalText,
  dueTime: optionalText
});

const listSchema = z.object({
  id: z.number().int(),
  name: z.string().min(1),
  createdAt: dateValue,
  updatedAt: optionalDate,
  color: optionalText,
  icon: optionalText,
  isDefault: z.union([z.boolean(), z.literal(0), z.literal(1)]).nullish(),
  sortOrder: z.number().nullish()
});

const toolRow = z.record(
  z.string().regex(/^[a-z_]+$/),
  z.union([z.string(), z.number(), z.null()])
);
const toolTables = z.object(Object.fromEntries(
  TOOL_TABLES.map(table => [table, z.array(toolRow).optional()])
));

const backupSchema = z.object({
  version: optionalText,
  exportDate: optionalDate,
  tasks: z.array(taskSchema),
  lists: z.array(listSchema).nullish(),
  config: objectValue.nullish(),
  tools: z.object({
    version: optionalText,
    schemaVersion: z.number().int().nullish(),
    catalogVersion: optionalText,
    tables: toolTables
  }).nullish()
});

function validateBackup(data) {
  const result = backupSchema.safeParse(data);
  if (result.success) return;

  const issue = result.error.issues[0];
  const field = issue.path.reduce(
    (path, part) => typeof part === 'number' ? `${path}[${part}]` : [path, part].filter(Boolean).join('.'),
    ''
  );
  throw new Error(`备份字段 ${field || '根对象'} 无效，请检查字段类型或格式`);
}

module.exports = { validateBackup };
