import { createZodDto, ZodDto } from 'nestjs-zod';
import {
  NoteGrepRequestSchema,
  NotePatchRequestSchema,
  NoteReadRequestSchema,
  NoteSemanticEditRequestSchema,
  NoteViewRequestSchema,
} from '../../../application/services/note-ai/request-schemas';

const NoteReadRequestDtoBase: ZodDto<typeof NoteReadRequestSchema, false> =
  createZodDto(NoteReadRequestSchema);

const NotePatchRequestDtoBase: ZodDto<typeof NotePatchRequestSchema, false> =
  createZodDto(NotePatchRequestSchema);

const NoteViewRequestDtoBase: ZodDto<typeof NoteViewRequestSchema, false> =
  createZodDto(NoteViewRequestSchema);

const NoteGrepRequestDtoBase: ZodDto<typeof NoteGrepRequestSchema, false> =
  createZodDto(NoteGrepRequestSchema);

const NoteSemanticEditRequestDtoBase: ZodDto<typeof NoteSemanticEditRequestSchema, false> =
  createZodDto(NoteSemanticEditRequestSchema);

export class NoteReadRequestDto extends NoteReadRequestDtoBase {}

export class NotePatchRequestDto extends NotePatchRequestDtoBase {}

export class NoteViewRequestDto extends NoteViewRequestDtoBase {}

export class NoteGrepRequestDto extends NoteGrepRequestDtoBase {}

export class NoteSemanticEditRequestDto extends NoteSemanticEditRequestDtoBase {}
