import { createZodDto, ZodDto } from 'nestjs-zod';
import { NoteMarkdownImportRequestSchema } from '../../../application/services/note/import/note-markdown-import-types';

const NoteMarkdownImportRequestDtoBase: ZodDto<
  typeof NoteMarkdownImportRequestSchema,
  false
> = createZodDto(NoteMarkdownImportRequestSchema);

export class NoteMarkdownImportRequestDto extends NoteMarkdownImportRequestDtoBase {}
