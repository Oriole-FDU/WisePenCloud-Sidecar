/**
 * Markdown 导入的应用服务
 *
 * 导入分为准备和应用两个阶段
 * 准备阶段解析 Markdown 并构造尚未挂载的完整 Yjs 块树
 * 应用阶段将准备结果完整替换到目标 Room 的正文
 */
import { Room } from '../../yjs/types';
import { ServiceError, CommonError } from '../../../../shared/errors';
import { NoteBlockDraft, NoteMarkdownParseError, parseNoteMarkdown } from '../markdown/note-markdown-parser';
import {
  buildNoteDocumentGroup,
  replaceNoteDocument,
} from '../yjs/note-ydoc-document-writer';
import { DetachedBlockNoteDocument } from './note-markdown-import-types';

/**
 * 将 Markdown 转换为尚未挂载的 BlockNote 文档结构
 */
export function convertMarkdownToBlockNoteDocument(
  markdown: string,
): DetachedBlockNoteDocument {
  let drafts: NoteBlockDraft[];
  try {
    drafts = parseNoteMarkdown(markdown);
  } catch (error) {
    if (error instanceof NoteMarkdownParseError) {
      // 内部接口把不支持或无法转换的 Markdown 视为调用方请求错误
      throw new ServiceError(CommonError.REQUEST_PARAM_INVALID, error.message);
    }
    throw error;
  }
  return { rootGroup: buildNoteDocumentGroup(drafts) };
}

/**
 * 用转换完成的 BlockNote 文档完整替换目标 Room 正文
 */
export function replaceRoomBlockNoteDocument(
  room: Room,
  document: DetachedBlockNoteDocument,
): void {
  replaceNoteDocument(room.yDoc, document.rootGroup, {
    operationType: 'MARKDOWN_IMPORT',
    source: 'note-service',
  });
}
