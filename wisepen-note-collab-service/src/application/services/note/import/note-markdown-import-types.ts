import type * as Y from 'yjs';
import { z } from 'zod';

const nonEmptyString = (field: string) =>
  z.string().refine((value) => value.trim().length > 0, `${field} 必须是非空字符串`);

export const NoteMarkdownImportRequestSchema = z.strictObject({
  resourceId: nonEmptyString('resourceId'),
  markdown: nonEmptyString('markdown'),
});

export type NoteMarkdownImportRequest = z.infer<typeof NoteMarkdownImportRequestSchema>;

/** 尚未挂载到 Y.Doc 的完整 BlockNote 文档结构 */
export interface DetachedBlockNoteDocument {
  rootGroup: Y.XmlElement;
}
